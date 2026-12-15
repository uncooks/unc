import { resolveCommitEmail } from "@/server/engine/git-identity";
import { effectiveGitRepoUrl, sameRepositoryUrl } from "@/server/git/repo-url";
import type { GitConfigInput } from "@/server/runtime/commands";
import { eq, getColumns, sql } from "drizzle-orm";
import { projects, type GitProvider } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import {
  resolveGitCredential,
  verifyGitTransportOwner,
  type GitActor,
} from "@/server/git/credentials";
import {
  canonicalVerifiedForgeOrigin,
  verifiedRepositoryOwnerSchema,
  type VerifiedRepositoryOwner,
} from "@/server/git/verified-repository-owner";
import { SECRET_NAMES, secretExistsSql } from "@/server/kbs/secrets-store";
import { NO_CREDENTIAL_PROBLEM, type ConnectionProblem } from "@/lib/connection-label";
import { RepoNotReadyError } from "@/server/git/repo-not-ready";
export { isRepoNotReadyError, RepoNotReadyError } from "@/server/git/repo-not-ready";
import {
  connectionReadySql,
  effectiveForgeRepoIdSql,
  resolveProjectConnections,
} from "@/server/git/connection";

/**
 * Project metadata with PAT presence and connection readiness computed by the
 * database. `connectionReady` is the readiness policy of `git/connection.ts`.
 */
export function projectRepoSelection() {
  return {
    ...getColumns(projects),
    hasGitToken: secretExistsSql("project", sql`projects.id`, SECRET_NAMES.gitToken),
    connectionReady: connectionReadySql(),
    effectiveForgeRepoId: effectiveForgeRepoIdSql(),
  };
}
/** Exactly the `ConnectionProjectInput` columns: connection resolution and repository repair. */
export function connectionProjectSelection() {
  return {
    id: projects.id,
    accountId: projects.accountId,
    repoUrl: projects.repoUrl,
    defaultBranch: projects.defaultBranch,
    gitProvider: projects.gitProvider,
    forgeRepoId: projects.forgeRepoId,
    hasGitToken: secretExistsSql("project", sql`${projects.id}`, SECRET_NAMES.gitToken),
  };
}
export type RepoProject = typeof projects.$inferSelect & {
  hasGitToken: boolean;
  connectionReady: boolean;
  effectiveForgeRepoId: string | null;
};

export function projectGitRoute(
  project: Pick<RepoProject, "repoUrl" | "gitProvider" | "effectiveForgeRepoId">,
  frozenOwner?: VerifiedRepositoryOwner,
): { repoUrl: string; verifiedOwner: VerifiedRepositoryOwner } | null {
  if (!project.repoUrl || !project.gitProvider) return null;
  try {
    const repoUrl = effectiveGitRepoUrl(project.repoUrl);
    const parsed = verifiedRepositoryOwnerSchema.safeParse({
      provider: project.gitProvider,
      forgeOrigin: canonicalVerifiedForgeOrigin(repoUrl, project.gitProvider),
      repositoryId: project.effectiveForgeRepoId ?? frozenOwner?.repositoryId,
    });
    if (!parsed.success) return null;
    if (frozenOwner && !gitOwnersMatch(parsed.data, frozenOwner)) return null;
    return { repoUrl, verifiedOwner: parsed.data };
  } catch {
    return null;
  }
}

export function gitOwnersMatch(
  left: VerifiedRepositoryOwner | undefined,
  right: VerifiedRepositoryOwner | undefined,
): boolean {
  return (
    left !== undefined &&
    right !== undefined &&
    left.provider === right.provider &&
    left.forgeOrigin === right.forgeOrigin &&
    left.repositoryId === right.repositoryId
  );
}

/** Prompt hint only: a ready connection on a repository with a known forge id; tools recheck authority. */
export function isForgeBrowsable(
  project: Pick<RepoProject, "connectionReady" | "effectiveForgeRepoId">,
) {
  return project.connectionReady && Boolean(project.effectiveForgeRepoId?.trim());
}

type ProjectRepositoryIdentity = Pick<RepoProject, "repoUrl" | "gitProvider" | "forgeRepoId">;

/** A discovered forge id refines the identity of an unchanged repository URL. */
export function isSameProjectRepository(
  snapshot: ProjectRepositoryIdentity,
  current: ProjectRepositoryIdentity,
): boolean {
  return (
    current.repoUrl !== null &&
    snapshot.repoUrl !== null &&
    snapshot.gitProvider !== null &&
    sameRepositoryUrl(current.repoUrl, snapshot.repoUrl, snapshot.gitProvider) &&
    current.gitProvider === snapshot.gitProvider &&
    (snapshot.forgeRepoId === null || current.forgeRepoId === snapshot.forgeRepoId)
  );
}

export const taskDeliverableEnum = ["code", "answer"] as const;
export type TaskDeliverable = (typeof taskDeliverableEnum)[number];

/** A project that is known to have a repository. */
export interface RepoConfig {
  repoUrl: string;
  defaultBranch: string;
  gitProvider: GitProvider;
}

/**
 * The metadata and readiness projection accepted by repo checks.
 *
 * The metadata columns, PAT presence and readiness are required on
 * purpose. If `gitProvider` were optional, a caller that selected only the three
 * text columns would still compile and `hasRepo` would answer `false` for a
 * perfectly repo-backed project — silently degrading it to a repo-less spawn.
 * Making it required turns that mistake into a compile error at the select.
 */
export interface MaybeRepoProject {
  id?: string;
  slug?: string;
  repoUrl: string | null;
  hasGitToken: boolean;
  connectionReady: boolean;
  defaultBranch: string | null;
  gitProvider: GitProvider | null;
}

/**
 * Thrown when a repo-requiring operation is attempted on a repo-less project.
 * A distinct class so callers can translate it (tRPC `PRECONDITION_FAILED`,
 * `McpToolError`, …) without string-matching the message.
 */
export class RepoRequiredError extends Error {
  constructor(readonly projectRef: string) {
    super(
      `Project ${projectRef} has no repository configured — this operation needs one ` +
        `(repo-less projects host conversational tasks only).`,
    );
    this.name = "RepoRequiredError";
  }
}

/**
 * True when the repository metadata is populated. Never throws. Credentials
 * do not affect it: a repository project stays a git project while its
 * connection is not ready, and repository operations fail closed instead.
 */
export function hasRepo(
  project: Pick<MaybeRepoProject, "repoUrl" | "defaultBranch" | "gitProvider">,
): boolean {
  return Boolean(project.repoUrl && project.defaultBranch && project.gitProvider);
}

/** The implicit deliverable for task-creation surfaces that do not expose one. */
export function defaultTaskDeliverable(project: MaybeRepoProject): TaskDeliverable {
  return hasRepo(project) ? "code" : "answer";
}

/** Whether a project can host the requested task deliverable now. */
export function supportsTaskDeliverable(
  project: Omit<MaybeRepoProject, "hasGitToken">,
  deliverable: TaskDeliverable,
): boolean {
  return deliverable === "answer" || (hasRepo(project) && project.connectionReady);
}

/** The blocking connection problems of one project, read through the readiness policy. */
export async function loadProjectConnectionProblems(
  db: AppDbOrTx,
  projectId: string,
): Promise<ConnectionProblem[]> {
  const [row] = await db
    .select(projectRepoSelection())
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  if (!row) return [];
  const [connection] = await resolveProjectConnections(db, [row]);
  return connection?.problems ?? [];
}

/**
 * The refusal for a code deliverable on a repository project whose connection
 * is not ready, or null. Creation surfaces throw it so the caller sees the
 * problem copy instead of a "needs a repository" message.
 */
export async function codeDeliverableNotReady(
  db: AppDbOrTx,
  project: Omit<MaybeRepoProject, "hasGitToken"> & { id: string },
  deliverable: TaskDeliverable,
): Promise<RepoNotReadyError | null> {
  if (deliverable !== "code" || !hasRepo(project) || project.connectionReady) return null;
  return new RepoNotReadyError(
    project.slug ?? project.id,
    await loadProjectConnectionProblems(db, project.id),
  );
}

/**
 * Require repository metadata and a ready connection. Throws
 * `RepoRequiredError` for a repo-less project and `RepoNotReadyError` with the
 * blocking problems for a repository project without a usable connection.
 */
export async function requireReadyRepo(
  db: AppDbOrTx,
  project: MaybeRepoProject & { id: string },
): Promise<RepoConfig> {
  const repo = requireRepo(project);
  if (!project.connectionReady)
    throw new RepoNotReadyError(
      project.slug ?? project.id,
      await loadProjectConnectionProblems(db, project.id),
    );
  return repo;
}

/**
 * Readiness for a push with the user's own SSH key. The key is its own
 * credential, so a missing automation credential (`no_credential`) does not
 * block it. Every other blocking problem does, and throws `RepoNotReadyError`
 * with those problems.
 */
export async function requireSshPushRepo(
  db: AppDbOrTx,
  project: MaybeRepoProject & { id: string },
): Promise<RepoConfig> {
  const repo = requireRepo(project);
  if (project.connectionReady) return repo;
  const blocking = (await loadProjectConnectionProblems(db, project.id)).filter(
    (problem) => problem.code !== NO_CREDENTIAL_PROBLEM,
  );
  if (blocking.length > 0) throw new RepoNotReadyError(project.slug ?? project.id, blocking);
  return repo;
}

/**
 * Narrow a project's repo metadata to non-null, or throw `RepoRequiredError`.
 * All three are required together: a clone with no default branch has nothing
 * to cut a worktree from, and no provider means no REST API to open a PR/MR
 * against. They are written together, so narrowing them together makes
 * `hasRepo` a single truth. Credentials are checked by `requireReadyRepo`.
 */
export function requireRepo(
  project: Pick<MaybeRepoProject, "repoUrl" | "defaultBranch" | "gitProvider" | "slug" | "id">,
): RepoConfig {
  const { repoUrl, defaultBranch, gitProvider } = project;
  if (!repoUrl || !defaultBranch || !gitProvider) {
    throw new RepoRequiredError(project.slug ?? project.id ?? "(unknown)");
  }
  return { repoUrl, defaultBranch, gitProvider };
}

/**
 * Build the `gitConfig` payload for a `SpawnAgent`, or `null` for a repo-less
 * project.
 *
 * **`gitConfig: null` is the whole signal** the runtime has for "this agent gets
 * a scratch workspace, no clone, no git". Every spawn site builds its
 * config here so a repo-less agent always receives its own scratch workspace
 * rather than sharing a working directory.
 *
 * `worktree` is a callback rather than a value because it is derived from the
 * repo (`parentBranch` comes from `defaultBranch`/`baseBranch`): with no repo
 * there is no branch to name, so it must not be computed at all.
 */
export async function buildSpawnGitConfig(
  db: AppDbOrTx,
  project: MaybeRepoProject & { id: string },
  args: {
    worktree: (repo: RepoConfig) => GitConfigInput["worktree"];
    /** Task creator (or session user for a manager) — git commit attribution. */
    user: { id: string; name: string; email: string; gitEmail: string | null } | undefined;
    /** The agent's wire name, appended to the committer name as `[@name]`. */
    wireName: string;
    actor?: GitActor;
  },
): Promise<GitConfigInput | null> {
  if (!hasRepo(project)) return null;
  const repo = await requireReadyRepo(db, project);
  const credential = await resolveGitCredential(db, {
    projectId: project.id,
    op: "fetch",
    actor: args.actor ?? null,
  });
  return {
    repoUrl: repo.repoUrl,
    gitToken: credential.envelope,
    authScheme: credential.authScheme,
    coverageFence: credential.coverageFence,
    worktree: args.worktree(repo),
    userName: args.user ? `${args.user.name} [@${args.wireName}]` : undefined,
    userEmail: args.user
      ? await resolveCommitEmail(db, { user: args.user, projectId: project.id })
      : undefined,
  };
}
