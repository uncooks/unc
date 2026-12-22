import { TRPCError } from "@trpc/server";
import { eq, desc, sql, and } from "drizzle-orm";
import { isDeepStrictEqual } from "node:util";
import { normalizeBranchName } from "@/lib/git-ref";
import {
  agents,
  taskEffects,
  taskSubscriptions,
  projects,
  projectGitRemotes as remotes,
  type tasks,
} from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { matchesRepositoryRoute } from "./repository-conflict";
import { legacyOriginId, matchesClone } from "./legacy-authority";
import { defaultProjectRemote, readProjectRemote } from "./project-remotes";
import { readRemoteCredentialConnection, type RemoteRef } from "./remote-connection";
import { effectiveGitRepoUrl, sameRepositoryUrl } from "./repo-url";
import { RepoNotReadyError } from "./repo-not-ready";
import {
  canonicalVerifiedForgeOrigin,
  executionGitRepository,
  verifiedRepositoryOwnerSchema,
  type VerifiedRepositoryOwner,
} from "./verified-repository-owner";
import type { AgentExecutionRepo } from "@/server/db/schema";

/** Read under the creation/setup root's project share lock. No rows means no configured repository. */
export async function taskRepositoryMode(tx: Tx, projectId: string) {
  const [row] = await tx
    .select({ state: remotes.state })
    .from(remotes)
    .where(eq(remotes.projectId, projectId))
    .orderBy(desc(eq(remotes.state, "attached")))
    .limit(1);
  return !row ? "empty" : row.state === "attached" ? "attached" : "history";
}

export class TaskRepositoryUnavailable extends TRPCError {
  constructor() {
    super({
      code: "PRECONDITION_FAILED",
      message: "Task repository or base branch is unavailable",
    });
  }
}

export type TaskExecutionRepositoryInput = Pick<
  typeof tasks.$inferSelect,
  "id" | "projectId" | "remoteId" | "baseBranch" | "deliveryCode" | "codeTarget"
>;
type ExecutionProject = Pick<typeof projects.$inferSelect, "id" | "accountId">;

export interface PinnedExecutionRepository {
  kind: "pinned";
  ref: RemoteRef;
  remoteName: string;
  savedUrl: string;
  repoUrl: string;
  verifiedOwner: VerifiedRepositoryOwner;
  baseBranch: string;
  remoteDefaultBranch: string;
  taskWitness?: Pick<TaskExecutionRepositoryInput, "id" | "deliveryCode" | "codeTarget">;
}

export type TaskExecutionRepository = { kind: "scratch" } | PinnedExecutionRepository;

type Remote = Pick<
  typeof remotes.$inferSelect,
  | "id"
  | "accountId"
  | "projectId"
  | "name"
  | "repoUrl"
  | "repoUrlKey"
  | "origin"
  | "gitProvider"
  | "forgeRepoId"
  | "defaultBranch"
  | "state"
>;

export function pinnedRepository(row: Remote, baseBranch: string): PinnedExecutionRepository {
  const parsed = normalizeBranchName(baseBranch);
  const owner = verifiedRepositoryOwnerSchema.safeParse({
    provider: row.gitProvider,
    forgeOrigin: row.origin,
    repositoryId: row.forgeRepoId,
  });
  if (row.state !== "attached" || !owner.success || !parsed.ok || parsed.value !== baseBranch)
    throw new TaskRepositoryUnavailable();
  const repoUrl = effectiveGitRepoUrl(row.repoUrl);
  if (canonicalVerifiedForgeOrigin(repoUrl, owner.data.provider) !== owner.data.forgeOrigin)
    throw new TaskRepositoryUnavailable();
  return {
    kind: "pinned",
    ref: { accountId: row.accountId, projectId: row.projectId, remoteId: row.id },
    remoteName: row.name,
    savedUrl: row.repoUrl,
    repoUrl,
    verifiedOwner: owner.data,
    baseBranch,
    remoteDefaultBranch: row.defaultBranch,
  };
}

/** Capture with a fresh project read, never across an authorization wait. */
export function repositoryFactsSelection() {
  return {
    id: projects.id,
    hasRemotes: sql<boolean>`exists(select 1 from ${remotes} where project_id=projects.id)`,
  };
}

async function repositoryFacts(db: AppDbOrTx, projectId: string) {
  const [facts] = await db
    .select(repositoryFactsSelection())
    .from(projects)
    .where(eq(projects.id, projectId));
  return facts;
}

export type RepositoryFacts = NonNullable<Awaited<ReturnType<typeof repositoryFacts>>>;

export async function projectHasRepositoryRows(db: AppDbOrTx, projectId: string): Promise<boolean> {
  const facts = await repositoryFacts(db, projectId);
  return facts?.hasRemotes ?? false;
}

/** Existing work supplies its own pair. Defaults are never read to repair it. */
export async function readTaskExecutionRepository(
  db: AppDbOrTx,
  task: TaskExecutionRepositoryInput,
  project?: ExecutionProject,
  freshFacts?: RepositoryFacts,
): Promise<TaskExecutionRepository> {
  if (task.remoteId === null) {
    if (task.codeTarget !== null) throw new TaskRepositoryUnavailable();
    if (task.deliveryCode !== "required") return { kind: "scratch" };
    const facts =
      freshFacts?.id === task.projectId ? freshFacts : await repositoryFacts(db, task.projectId);
    // Repository-backed history cannot be repaired with another attachment.
    if (!facts || facts.hasRemotes) throw new TaskRepositoryUnavailable();
    return { kind: "scratch" };
  }
  return readTaskRepositoryIdentity(db, task, project);
}

/** Resolve an exact, attached task pin without granting provider authority. */
export async function readTaskRepositoryIdentity(
  db: AppDbOrTx,
  task: TaskExecutionRepositoryInput,
  project?: ExecutionProject,
): Promise<PinnedExecutionRepository> {
  if (task.remoteId === null) throw new TaskRepositoryUnavailable();
  const owner = project?.id === task.projectId ? project : undefined;
  const row = owner
    ? await readProjectRemote(db, {
        accountId: owner.accountId,
        projectId: owner.id,
        id: task.remoteId,
      })
    : (
        await db
          .select({ remote: remotes })
          .from(projects)
          .innerJoin(
            remotes,
            and(eq(remotes.projectId, projects.id), eq(remotes.accountId, projects.accountId)),
          )
          .where(and(eq(projects.id, task.projectId), eq(remotes.id, task.remoteId)))
          .limit(1)
      )[0]?.remote;
  if (!row) throw new TaskRepositoryUnavailable();
  return taskRepositoryFromRemote(task, row);
}

/** Validate a task pin against an already scoped remote without a second read. */
export function taskRepositoryFromRemote(
  task: TaskExecutionRepositoryInput,
  row: Remote,
): PinnedExecutionRepository {
  const target = task.codeTarget;
  const needsGit = target !== null || task.deliveryCode === "required";
  if (task.remoteId !== row.id || task.projectId !== row.projectId || !needsGit || !task.baseBranch)
    throw new TaskRepositoryUnavailable();
  const selected = pinnedRepository(row, task.baseBranch);
  if (
    target &&
    (target.baseBranch !== task.baseBranch ||
      !matchesClone(row, target.repository.repoUrl, target.repository.provider) ||
      (target.repository.forgeRepoId === null
        ? row.id !== legacyOriginId(ownerForRemote(row))
        : target.repository.forgeRepoId !== selected.verifiedOwner.repositoryId))
  )
    throw new TaskRepositoryUnavailable();
  return {
    ...selected,
    taskWitness: { id: task.id, deliveryCode: task.deliveryCode, codeTarget: task.codeTarget },
  };
}

function ownerForRemote(row: Remote) {
  return { accountId: row.accountId, projectId: row.projectId };
}

/** Pinned execution identity excludes the configured default branch. */
export function taskRepositoryIdentity(selected: TaskExecutionRepository) {
  if (selected.kind !== "pinned") return selected;
  return { ...selected, remoteDefaultBranch: undefined };
}

/** @public Caller already owns project SHARE and the current task row. */
export async function assertLockedTaskExecutionRepository(
  tx: Tx,
  lockedTask: TaskExecutionRepositoryInput,
  prepared: TaskExecutionRepository,
  project?: ExecutionProject,
) {
  const current = await readTaskExecutionRepository(tx, lockedTask, project);
  if (!isDeepStrictEqual(current, prepared))
    throw new TRPCError({ code: "CONFLICT", message: "Task repository changed; reload and retry" });
  return current;
}

/** New advisory checkout only; retained advisory work must use its frozen evidence. */
export async function readProjectDefaultExecutionRepository(
  db: AppDbOrTx,
  project: ExecutionProject,
): Promise<TaskExecutionRepository> {
  const owner = { accountId: project.accountId, projectId: project.id };
  const row = await defaultProjectRemote(db, owner);
  return row ? pinnedRepository(row, row.defaultBranch) : { kind: "scratch" };
}

type CheckoutOwner = Pick<PinnedExecutionRepository, "savedUrl" | "verifiedOwner"> & {
  ref: Pick<RemoteRef, "projectId">;
};

/** The attachment owns the grant and PR; the live runtime owns its exact checkout transport. */
export function pinnedPushCheckoutMatches(
  selected: CheckoutOwner,
  snapshot: AgentExecutionRepo | null,
): snapshot is Extract<AgentExecutionRepo, { kind: "git" }> & { effectiveRepoUrl: string } {
  return (
    snapshot?.kind === "git" &&
    !!snapshot.effectiveRepoUrl &&
    !snapshot.readOnly &&
    pinnedRepositoryMatchesSnapshot(selected, snapshot) &&
    matchesRepositoryRoute(
      {
        repoUrl: selected.savedUrl,
        gitProvider: selected.verifiedOwner.provider,
        origin: selected.verifiedOwner.forgeOrigin,
      },
      snapshot,
    ) &&
    new URL(snapshot.effectiveRepoUrl).origin ===
      new URL(effectiveGitRepoUrl(selected.savedUrl)).origin
  );
}

export function pinnedRepositoryMatchesSnapshot(
  selected: CheckoutOwner,
  snapshot: AgentExecutionRepo,
): boolean {
  const owner = executionGitRepository(snapshot)?.verifiedOwner;
  if (snapshot.kind !== "git" || snapshot.projectId !== selected.ref.projectId || !owner)
    return false;
  return (
    isDeepStrictEqual(owner, selected.verifiedOwner) &&
    sameRepositoryUrl(snapshot.repoUrl, selected.savedUrl, owner.provider) &&
    snapshot.effectiveRepoUrl === effectiveGitRepoUrl(snapshot.repoUrl)
  );
}

/** Find a retained advisory checkout by immutable owner and saved route, never default. */
export async function readFrozenProjectExecutionRepository(
  db: AppDbOrTx,
  project: ExecutionProject,
  snapshot: AgentExecutionRepo,
): Promise<TaskExecutionRepository> {
  if (snapshot.kind === "scratch") return { kind: "scratch" };
  if (!snapshot.readOnly) throw new TaskRepositoryUnavailable();
  const owner = executionGitRepository(snapshot)?.verifiedOwner;
  if (!owner) throw new TaskRepositoryUnavailable();
  const rows = await db
    .select()
    .from(remotes)
    .where(
      and(
        eq(remotes.projectId, project.id),
        eq(remotes.accountId, project.accountId),
        eq(remotes.state, "attached"),
        eq(remotes.gitProvider, owner.provider),
        eq(remotes.origin, owner.forgeOrigin),
        eq(remotes.forgeRepoId, owner.repositoryId),
      ),
    );
  const [row] = rows;
  if (rows.length !== 1 || !row) throw new TaskRepositoryUnavailable();
  const selected = pinnedRepository(row, snapshot.defaultBranch);
  if (!pinnedRepositoryMatchesSnapshot(selected, snapshot)) throw new TaskRepositoryUnavailable();
  return selected;
}

/** Credential readiness only. Signed rules belong to the exact operation branch. */
export function readPinnedRepositoryReadiness(db: AppDbOrTx, target: PinnedExecutionRepository) {
  return readRemoteCredentialConnection(db, target.ref);
}

export async function assertPinnedRepositoryReady(
  db: AppDbOrTx,
  target: PinnedExecutionRepository,
) {
  assertPinnedRepositoryConnection(target, await readPinnedRepositoryReadiness(db, target));
}

export function assertPinnedRepositoryConnection(
  target: PinnedExecutionRepository,
  connection: Awaited<ReturnType<typeof readPinnedRepositoryReadiness>>,
) {
  if (!connection) throw new TaskRepositoryUnavailable();
  if (!connection.ready) throw new RepoNotReadyError(target.ref.projectId, connection.problems);
}

type Selection = Pick<
  typeof tasks.$inferInsert,
  | "projectId"
  | "remoteId"
  | "baseBranch"
  | "deliveryCode"
  | "codeTarget"
  | "goalTaskId"
  | "replacementSourceAttemptId"
>;

/** Selection is task-owned. An advisory checkout never contributes a host repository. */
export async function selectTaskRepository(tx: Tx, task: Selection, requirePin = false) {
  const rows = await tx
    .select({
      id: remotes.id,
      state: remotes.state,
      isDefault: remotes.isDefault,
      defaultBranch: remotes.defaultBranch,
      repoUrl: remotes.repoUrl,
      repoUrlKey: remotes.repoUrlKey,
      origin: remotes.origin,
      gitProvider: remotes.gitProvider,
      forgeRepoId: remotes.forgeRepoId,
    })
    .from(remotes)
    .where(eq(remotes.projectId, task.projectId));
  if (!task.codeTarget && task.deliveryCode !== "required") {
    if (task.remoteId != null) throw new TaskRepositoryUnavailable();
    return { remoteId: null, baseBranch: null };
  }
  const target = task.codeTarget?.repository;
  const row = rows.find(
    (remote) =>
      remote.state === "attached" &&
      (target
        ? remote.forgeRepoId === target.forgeRepoId &&
          matchesClone(remote, target.repoUrl, target.provider)
        : task.remoteId != null
          ? remote.id === task.remoteId
          : remote.isDefault),
  );
  if (
    !row ||
    (task.remoteId != null && task.remoteId !== row.id) ||
    ((requirePin || task.goalTaskId || task.replacementSourceAttemptId) && !task.remoteId)
  )
    throw new TaskRepositoryUnavailable();
  const base = task.codeTarget?.baseBranch ?? task.baseBranch ?? row.defaultBranch;
  const branch = normalizeBranchName(base);
  if (
    !branch.ok ||
    !branch.value ||
    (task.codeTarget && task.baseBranch != null && task.baseBranch !== base)
  )
    throw new TaskRepositoryUnavailable();
  return { remoteId: row.id, baseBranch: branch.value };
}

type Task = typeof tasks.$inferSelect;

/** The caller holds the project and the setup task. Converted edits must name the card read. */
export async function setupRepositoryPatch(
  tx: Tx,
  task: Task,
  input: {
    remoteId?: string;
    baseBranch?: string;
    expectedCardChangeSeq?: number;
  },
  deliveryCode: Task["deliveryCode"],
) {
  const wantsGit = deliveryCode === "required" || task.codeTarget !== null;
  const remoteId = input.remoteId ?? (wantsGit ? task.remoteId : null);
  const switching = task.remoteId !== remoteId || task.deliveryCode !== deliveryCode;
  const baseBranch =
    input.baseBranch === undefined
      ? switching
        ? null
        : task.baseBranch
      : input.baseBranch.trim() || null;
  const pair = await selectTaskRepository(
    tx,
    {
      projectId: task.projectId,
      deliveryCode,
      remoteId,
      baseBranch,
      codeTarget: task.codeTarget,
    },
    task.deliveryCode === "required",
  );
  if (input.expectedCardChangeSeq !== task.cardChangeSeq)
    throw new TRPCError({ code: "CONFLICT", message: "Task setup changed; reload and retry" });
  if (
    (pair.remoteId !== task.remoteId || pair.baseBranch !== task.baseBranch) &&
    (await repositoryFixed(tx, task))
  )
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "This task's repository and base are fixed",
    });
  if (!wantsGit && input.baseBranch?.trim()) throw new TaskRepositoryUnavailable();
  return pair;
}

export async function repositoryFixed(tx: Tx, task: Task) {
  if (
    task.kind === "manager" ||
    task.goalTaskId ||
    task.codeTarget ||
    task.replacementSourceAttemptId ||
    task.autoStartRequestedAt ||
    task.loopRevisionId ||
    task.source === "schedule"
  )
    return true;
  const [claim] = await tx
    .execute<{ claimed: boolean }>(sql`SELECT
    EXISTS (SELECT 1 FROM ${agents} WHERE ${agents.taskId}=${task.id})
    OR EXISTS (SELECT 1 FROM ${taskSubscriptions} WHERE ${taskSubscriptions.taskId}=${task.id})
    OR EXISTS (SELECT 1 FROM ${taskEffects} WHERE ${taskEffects.taskId}=${task.id}
      AND ${taskEffects.effectKind} IN ('base_branch_provision','runtime_spawn','runtime_wake')
      AND ${taskEffects.state} IN ('pending','leased','ambiguous')) AS claimed`)
    .then((result) => result.rows);
  return claim?.claimed ?? false;
}
