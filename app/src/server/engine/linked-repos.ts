import { z } from "zod";
import { verifiedRepositoryOwnerSchema } from "@/server/git/verified-repository-owner";
import { credentialRepoIdentity } from "./credential-expiry";
import {
  resolveGitCredential,
  verifyGitTransportOwner,
  type GitActor,
} from "@/server/git/credentials";
import { projectGitRoute, projectRepoSelection } from "@/server/engine/repo";
/**
 * Linked-repo workspaces: read-only checkouts of directly linked projects'
 * repositories, placed inside a REPO-LESS manager-authority coordinator's scratch workspace.
 *
 * A collab superproject has no repository, so its manager spawns with
 * `gitConfig: null` and lands in an empty scratch directory —
 * it can read memories and descriptions but not a single line of code. When
 * that project has `project_links` to repo-backed projects, this is what puts
 * their code within reach: one detached-HEAD checkout per linked repo, named
 * by the target project's slug.
 *
 * Scope, deliberately narrow:
 *
 * - **Manager-authority coordinators only.** Other agents of a repo-less project keep
 *   the bare scratch workspace. The manager is the agent that decides what work
 *   exists and writes the briefs, so it is the one that needs to read the code.
 * - **Repo-less hosts only.** A repo-BACKED project's manager already stands in
 *   a branch checkout of its own repo; dropping sibling clones inside a real
 *   git worktree would show up as untracked directories in the agent's own repo.
 * - **Direct, same-account links only** — the same directed edge
 *   lookup: reverse and transitive links grant nothing.
 *
 * This module deliberately does NOT name that role column: the tripwire in
 * `tests/security/scope-project-not-authorization.test.ts` keeps an exact
 * inventory of files referencing it so each one stays security-reviewed, and
 * this file neither reads nor writes it — it resolves links from
 * `project_links` alone.
 *
 * Access is read-only in the way that matters: the runtime's bare clone keeps a
 * credential-free `remote.origin.url` and injects the token per fetch, so the
 * agent's shell has nothing to push with.
 */
import { and, asc, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { SessionSupersededError, type AppDbOrTx } from "@/server/runtime/session-authority";
import { projectLinks, projects, tasks } from "@/server/db/schema";
import type { LinkedRepoInput } from "@/server/runtime/commands";
import { hasRepo, requireRepo, type MaybeRepoProject } from "@/server/engine/repo";

/**
 * A resolved linked checkout. Identical to the wire payload on purpose:
 * `dirName` IS the linked project's slug, so the prompt has everything it needs
 * to name the directory without a second field that could drift from it.
 */
export type LinkedRepoWorkspace = LinkedRepoInput;

/**
 * The host project columns this resolver reads. All four repo columns are
 * required (nullable, but present) for the same reason `MaybeRepoProject`
 * requires them: a caller that selected fewer would silently look repo-less.
 */
export type LinkedRepoHostProject = MaybeRepoProject & {
  id: string;
  accountId: string;
};

/**
 * Resolve the read-only checkouts a manager spawn on `runtimeId` should carry.
 *
 * Empty — never a throw — for every case that is not "repo-less host, linked
 * repo-backed targets". This runs on the spawn
 * path of every manager in the system, so it must not be able to take one down.
 */
export async function resolveLinkedRepoWorkspaces(
  db: AppDb,
  opts: {
    hostProject: LinkedRepoHostProject;
    runtimeId: string;
    actor?: GitActor;
    fresh?: boolean;
  },
): Promise<LinkedRepoWorkspace[]> {
  const { hostProject } = opts;
  if (hasRepo(hostProject)) return [];
  const rows = await db
    .select({
      ...projectRepoSelection(),
    })
    .from(projectLinks)
    .innerJoin(projects, eq(projects.id, projectLinks.targetProjectId))
    .where(
      and(
        eq(projectLinks.accountId, hostProject.accountId),
        eq(projectLinks.sourceProjectId, hostProject.id),
        // The link row and the target row must agree on the account. The
        // composite FKs already force this; asserting it here keeps the join
        // honest if a future migration ever loosens them.
        eq(projects.accountId, hostProject.accountId),
      ),
    )
    // Stable order so the prompt, the payload and the manifest all agree.
    .orderBy(asc(projects.slug));

  const result: LinkedRepoWorkspace[] = [];
  for (const row of rows) {
    // A linked collab project has nothing to check out — it is context, not code.
    // A repository without a ready connection cannot be cloned; skip it.
    if (!hasRepo(row) || !row.connectionReady) continue;
    const repo = requireRepo(row);
    const route = projectGitRoute(row);
    if (!route)
      throw new SessionSupersededError("Linked repository verified identity is unavailable");
    const credential = await resolveGitCredential(db, {
      projectId: row.id,
      op: "fetch",
      actor: opts.actor ?? null,
      fresh: opts.fresh,
    });
    await verifyGitTransportOwner(db, {
      accountId: row.accountId,
      provider: route.verifiedOwner.provider,
      repoUrl: route.repoUrl,
      forgeRepoId: route.verifiedOwner.repositoryId,
      credential,
    });
    result.push({
      dirName: row.slug,
      ...route,
      gitToken: credential.envelope,
      authScheme: credential.authScheme,
      defaultBranch: repo.defaultBranch,
      coverageFence: credential.coverageFence,
      expiresAt: credential.expiresAt,
      credentialProjectId: row.id,
    });
  }
  return result;
}

/** Token-free frozen identities retained by a final dispatch policy. */
export const spawnRepoOwnerSchema = z.strictObject({
  credentialProjectId: z.string().optional(),
  repoUrl: z.string().min(1).max(4096),
  verifiedOwner: verifiedRepositoryOwnerSchema.optional(),
});
export type LinkedRepoOwner = z.infer<typeof spawnRepoOwnerSchema>;

export function spawnRepoOwner(repo: LinkedRepoOwner): LinkedRepoOwner {
  return {
    credentialProjectId: repo.credentialProjectId,
    repoUrl: repo.repoUrl,
    verifiedOwner: repo.verifiedOwner,
  };
}

export async function assertSpawnGitProject(
  tx: AppDbOrTx,
  hostProjectId: string,
  repo: LinkedRepoOwner,
): Promise<void> {
  if (!repo.credentialProjectId || !repo.verifiedOwner)
    throw new SessionSupersededError("Spawn repository owner is missing");
  const [project] = await tx
    .select(projectRepoSelection())
    .from(projects)
    .where(eq(projects.id, repo.credentialProjectId))
    .for("share");
  if (!project || projectGitRoute(project, repo.verifiedOwner)?.repoUrl !== repo.repoUrl)
    throw new SessionSupersededError("Spawn project repository owner changed");
  if (repo.credentialProjectId !== hostProjectId) {
    const [link] = await tx
      .select({ id: projectLinks.id })
      .from(projectLinks)
      .where(
        and(
          eq(projectLinks.sourceProjectId, hostProjectId),
          eq(projectLinks.targetProjectId, repo.credentialProjectId),
          eq(projectLinks.accountId, project.accountId),
        ),
      )
      .for("share");
    if (!link) throw new SessionSupersededError("Spawn repository scope link changed");
  }
}

/** Hold direct link and repository ownership through the synchronous socket send. */
export async function assertLinkedRepoWorkspaceOwners(
  tx: AppDbOrTx,
  opts: { taskId: string; runtimeId: string; repos: readonly LinkedRepoOwner[] },
): Promise<void> {
  if (opts.repos.length === 0) return;
  const [host] = await tx
    .select({ id: projects.id, accountId: projects.accountId, repoUrl: projects.repoUrl })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, opts.taskId));
  if (host?.repoUrl !== null)
    throw new SessionSupersededError("Linked repository host no longer has a scratch workspace");
  for (const repo of [...opts.repos].sort((a, b) =>
    (a.credentialProjectId ?? "").localeCompare(b.credentialProjectId ?? ""),
  )) {
    if (!repo.credentialProjectId)
      throw new SessionSupersededError("Linked repository credential owner is missing");
    const [target] = await tx
      .select(projectRepoSelection())
      .from(projects)
      .where(eq(projects.id, repo.credentialProjectId))
      .for("share");
    if (
      target?.accountId !== host.accountId ||
      !repo.verifiedOwner ||
      projectGitRoute(target, repo.verifiedOwner)?.repoUrl !== repo.repoUrl
    )
      throw new SessionSupersededError("Linked repository identity changed");
    const [link] = await tx
      .select({ id: projectLinks.id })
      .from(projectLinks)
      .where(
        and(
          eq(projectLinks.accountId, host.accountId),
          eq(projectLinks.sourceProjectId, host.id),
          eq(projectLinks.targetProjectId, repo.credentialProjectId),
        ),
      )
      .for("share");
    if (!link) throw new SessionSupersededError("Linked repository access changed");
  }
}

/** Refresh one attributed expired envelope without changing frozen checkout identities. */
export async function refreshFrozenLinkedRepoCredentials(
  db: AppDb,
  repos: readonly LinkedRepoWorkspace[],
  expiredRepo: string,
): Promise<LinkedRepoWorkspace[]> {
  let matched = 0;
  const refreshed: LinkedRepoWorkspace[] = [];
  for (const repo of repos) {
    if (credentialRepoIdentity(repo.repoUrl) !== expiredRepo) {
      refreshed.push(repo);
      continue;
    }
    matched++;
    if (!repo.credentialProjectId || !repo.verifiedOwner)
      throw new Error("Frozen checkout credential owner is missing");
    const [target] = await db
      .select(projectRepoSelection())
      .from(projects)
      .where(eq(projects.id, repo.credentialProjectId));
    if (!target || projectGitRoute(target, repo.verifiedOwner)?.repoUrl !== repo.repoUrl)
      throw new Error("Frozen checkout repository changed");
    const credential = await resolveGitCredential(db, {
      projectId: repo.credentialProjectId,
      op: "fetch",
      actor: null,
      fresh: true,
    });
    await verifyGitTransportOwner(db, {
      accountId: target.accountId,
      provider: repo.verifiedOwner.provider,
      repoUrl: repo.repoUrl,
      forgeRepoId: repo.verifiedOwner.repositoryId,
      credential,
    });
    refreshed.push({
      ...repo,
      gitToken: credential.envelope,
      authScheme: credential.authScheme,
      coverageFence: credential.coverageFence,
      expiresAt: credential.expiresAt,
    });
  }
  if (matched !== 1) throw new Error("Expired frozen checkout owner is not unique");
  return refreshed;
}

/**
 * The `[linked repositories]` prompt block, or `""` when there are none.
 *
 * Token-free by construction: it reads only the fields it prints. Paths are
 * relative because the manager's absolute workspace path is a runtime detail
 * the control plane does not know at prompt-render time (the spawn has not
 * happened yet), and relative is what the agent types anyway.
 */
export function formatLinkedRepoPromptBlock(repos: readonly LinkedRepoWorkspace[]): string {
  if (repos.length === 0) return "";
  const lines = repos.map(
    (r) => `- ./${r.dirName} — project ${r.dirName}, ${r.repoUrl}, branch ${r.defaultBranch}`,
  );
  return [
    "[linked repositories]",
    "Projects linked to this one are checked out in your working directory, read-only:",
    ...lines,
    "",
    "Each is a detached-HEAD checkout refreshed when you start, for reading code — " +
      "not a place to commit, branch or push. Code work belongs in a task on the project that owns the repo.",
  ].join("\n");
}
