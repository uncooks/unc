import { requestAgentDataRemoval } from "./agent-data-removal";
import { withNotificationPublicationTransaction } from "@/server/notifications/notifications";
import { collectPostcommitPublication } from "@/server/scheduler/dispatch-collection";
import type { LinkedRepoOwner } from "@/server/task-state/spawn-dispatch-contract";
import { clearResourceUsageOnProcessChange } from "@/server/db/agent-process-resource";
import { resolveCommitEmail } from "@/server/engine/git-identity";
import { insertChatFailureEvent } from "@/server/engine/chat-failure-events";
import { publicFailureReason, type PublicFailureCause } from "@/server/engine/chat-failure-copy";
import {
  lockActiveEffectLeaseForCommit,
  type EffectLeaseRef,
} from "@/server/task-state/effects/lease";
import { armAgentAttentionNotice } from "@/server/integrations/outbound/agent-attention";
import { endedSpawnReservationValues } from "@/server/engine/spawn-reservation";
import {
  assertPinnedRepositoryReady,
  pinnedRepositoryMatchesSnapshot,
  projectHasRepositoryRows,
  readFrozenProjectExecutionRepository,
  readProjectDefaultExecutionRepository,
  readTaskExecutionRepository,
  repositoryFactsSelection,
  taskRepositoryFromRemote,
  TaskRepositoryUnavailable,
  type PinnedExecutionRepository,
  type TaskExecutionRepository,
  type RepositoryFacts,
  type TaskExecutionRepositoryInput,
} from "@/server/git/task-repository";
import {
  prepareExecutionFetchCredential,
  renewExecutionFetchCredential,
  type ExecutionFetchCredential,
} from "@/server/git/remote-credentials";
import { strandedRepairEpisodeValues } from "@/server/scheduler/stranded-retry";
import { requestTaskDispatch } from "@/server/engine/scheduler-dispatch";
import { requestDispatch } from "@/server/scheduler/wakeups";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { lockNormalTaskCreation } from "@/server/db/normal-work-authority";
import { and, eq, isNull, ne, or, sql } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import { withDbRetry } from "@/server/db/retry";
import { describeDbError } from "@/server/db/error";
import { LifecyclePolicyBusyError } from "@/server/db/lifecycle-policy-busy";
import { GitProviderError } from "@/server/git/errors";
import { effectiveGitRepoUrl, sameRepositoryUrl } from "@/server/git/repo-url";
import { savedGitRepoUrlSchema } from "@/server/git/verified-repository-owner";
import {
  agents,
  projectGitRemotes,
  projectLinks,
  projects,
  roles,
  taskStates,
  tasks,
  type AgentExecutionRepo,
} from "@/server/db/schema";
import type { GitConfigInput } from "@/server/runtime/commands";
import { isRepoNotReadyError, gitOwnersMatch, type RepoConfig } from "@/server/engine/repo";
import {
  collectTaskEventPublication,
  insertTaskEventRow,
  publishInsertedTaskEvent,
} from "@/server/engine/events";
import { runningTimeFor, stoppedAtFor } from "@/server/db/lifecycle";
import type { AppDbOrTx, SessionAuthority } from "@/server/runtime/session-authority";
import { mutateTaskPresentationInTransaction } from "@/server/task-state/presentation-mutation";
import { canonicalOwnerMutationDate } from "@/server/task-state/owner-mutations";
import { serializeProjectionMutationInput } from "@/server/task-state/transition-input";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import { commitOptionalTaskCardMutation } from "@/server/task-state/card-publication";
import {
  productionTaskEntityMutationBoundary,
  publishCommittedTaskMutationWithoutPreImage,
} from "@/server/engine/user-signals";

export const EXECUTION_REPO_INVALIDATED = "execution_repo_invalidated";

export class ExecutionRepoUnavailableError extends Error {
  constructor(
    message = "Agent execution scope is invalid or unavailable; use Start to create a fresh execution session",
  ) {
    super(message);
    this.name = "ExecutionRepoUnavailableError";
  }
}

export class ExecutionRepoSupersededError extends ExecutionRepoUnavailableError {
  constructor() {
    super("Agent execution was superseded while resolving its repository");
    this.name = "ExecutionRepoSupersededError";
  }
}

/** The task runtime pin moved after the caller read it; re-read and retry. */
export class TaskRuntimePinChangedError extends Error {
  constructor(message = "The task runtime changed concurrently; retry") {
    super(message);
    this.name = "TaskRuntimePinChangedError";
  }
}

const executionProjectColumns = {
  id: projects.id,
  accountId: projects.accountId,
  slug: projects.slug,
};
type ExecutionProject = Pick<typeof projects.$inferSelect, keyof typeof executionProjectColumns>;

export interface AgentExecutionTarget {
  snapshot: AgentExecutionRepo;
  project: ExecutionProject;
  pinnedRepository?: PinnedExecutionRepository;
}

function targetForSelection(
  project: ExecutionProject,
  selection: TaskExecutionRepository,
  readOnly: boolean,
): AgentExecutionTarget {
  if (selection.kind === "scratch")
    return { snapshot: { kind: "scratch", projectId: project.id, readOnly }, project };
  if (selection.ref.projectId !== project.id || selection.ref.accountId !== project.accountId)
    throw new ExecutionRepoUnavailableError();
  return {
    snapshot: {
      kind: "git",
      projectId: project.id,
      repoUrl: selection.savedUrl,
      effectiveRepoUrl: selection.repoUrl,
      verifiedOwner: selection.verifiedOwner,
      gitProvider: selection.verifiedOwner.provider,
      defaultBranch: selection.baseBranch,
      readOnly,
    },
    pinnedRepository: selection,
    project,
  };
}

/**
 * Writable identity is independent of the current task base. For a detached
 * checkout the saved branch is part of the checkout's authority.
 */
export function snapshotsMatch(left: AgentExecutionRepo, right: AgentExecutionRepo): boolean {
  return (
    left.kind === right.kind &&
    left.projectId === right.projectId &&
    left.readOnly === right.readOnly &&
    (left.kind === "scratch" ||
      (right.kind === "git" &&
        left.repoUrl === right.repoUrl &&
        left.gitProvider === right.gitProvider &&
        (!left.readOnly || left.defaultBranch === right.defaultBranch) &&
        left.effectiveRepoUrl !== undefined &&
        left.effectiveRepoUrl === right.effectiveRepoUrl &&
        gitOwnersMatch(left.verifiedOwner, right.verifiedOwner)))
  );
}

export function assertSpawnGitExecution(
  repo: LinkedRepoOwner,
  snapshot: AgentExecutionRepo | null,
): void {
  if (
    snapshot?.kind !== "git" ||
    snapshot.projectId !== repo.credentialProjectId ||
    snapshot.effectiveRepoUrl !== repo.repoUrl ||
    !gitOwnersMatch(snapshot.verifiedOwner, repo.verifiedOwner)
  )
    throw new ExecutionRepoUnavailableError();
}

/** Resolve current authoring configuration at an agent birth/fresh-reset boundary. */
export async function resolveNewAgentExecutionTarget(
  db: AppDbOrTx,
  hostProjectId: string,
  roleId: string,
  deliveryCode: "required" | "not_required",
  task?: TaskExecutionRepositoryInput,
): Promise<AgentExecutionTarget> {
  const [target] = await db
    .select({
      scopeProjectId: roles.scopeProjectId,
      project: executionProjectColumns,
    })
    .from(roles)
    .leftJoin(projects, eq(projects.id, sql`coalesce(${roles.scopeProjectId}, ${hostProjectId})`))
    .where(eq(roles.id, roleId))
    .limit(1);
  if (!target) throw new ExecutionRepoUnavailableError("Agent role not found");
  if (task && task.projectId !== hostProjectId) throw new ExecutionRepoUnavailableError();
  if (target.scopeProjectId !== null) {
    if (task) await readTaskExecutionRepository(db, task);
    return resolveNewReadOnlyExecutionTarget(db, hostProjectId, target.scopeProjectId);
  }
  if (!target.project) throw new ExecutionRepoUnavailableError();
  let selection: TaskExecutionRepository;
  if (task) selection = await readTaskExecutionRepository(db, task, target.project);
  else {
    // Callers without a task witness cannot authorize writable converted Git.
    if (deliveryCode === "required" && (await projectHasRepositoryRows(db, hostProjectId))) {
      throw new TaskRepositoryUnavailable();
    }
    selection = { kind: "scratch" };
  }
  return resolvePreparedNewAgentExecutionTarget({
    ...target,
    linkId: null,
    deliveryCode,
    selection,
  });
}

/** Configuration only; callers must discover the role, target project and host link together. */
export function resolvePreparedNewAgentExecutionTarget(target: {
  project: ExecutionProject | null;
  scopeProjectId: string | null;
  linkId: string | null;
  deliveryCode: "required" | "not_required";
  selection?: TaskExecutionRepository;
}): AgentExecutionTarget {
  const { project, scopeProjectId, linkId } = target;
  if (!project?.id)
    throw new ExecutionRepoUnavailableError("Agent execution project is unavailable");
  if (scopeProjectId !== null && linkId === null)
    throw new ExecutionRepoUnavailableError("Agent scope link is invalid or unavailable");
  if (!target.selection && (scopeProjectId !== null || target.deliveryCode === "required"))
    throw new TaskRepositoryUnavailable();
  return targetForSelection(
    project,
    target.selection ?? { kind: "scratch" },
    scopeProjectId !== null,
  );
}

async function assertDirectExecutionLink(
  db: AppDbOrTx,
  hostProjectId: string,
  targetProject: ExecutionProject,
) {
  const [link] = await db
    .select({ id: projectLinks.id })
    .from(projectLinks)
    .innerJoin(
      projects,
      and(
        eq(projects.id, projectLinks.sourceProjectId),
        eq(projects.accountId, targetProject.accountId),
      ),
    )
    .where(
      and(
        eq(projectLinks.sourceProjectId, hostProjectId),
        eq(projectLinks.targetProjectId, targetProject.id),
      ),
    )
    .limit(1);
  if (!link) throw new ExecutionRepoUnavailableError("Agent scope link is invalid or unavailable");
}

async function readExecutionProject(db: AppDbOrTx, projectId: string): Promise<ExecutionProject> {
  const [project] = await db
    .select(executionProjectColumns)
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  if (!project) throw new ExecutionRepoUnavailableError("Agent execution project is unavailable");
  return project;
}

export async function resolveNewReadOnlyExecutionTarget(
  db: AppDbOrTx,
  hostProjectId: string,
  targetProjectId: string,
): Promise<AgentExecutionTarget> {
  const project = await readExecutionProject(db, targetProjectId);
  await assertDirectExecutionLink(db, hostProjectId, project);
  const selection = await readProjectDefaultExecutionRepository(db, project);
  return targetForSelection(project, selection, true);
}

export async function resolveStoredReadOnlyExecutionTarget(
  db: AppDbOrTx,
  hostProjectId: string,
  snapshot: AgentExecutionRepo,
): Promise<AgentExecutionTarget> {
  if (!snapshot.readOnly) throw new ExecutionRepoUnavailableError();
  const project = await readExecutionProject(db, snapshot.projectId);
  await assertDirectExecutionLink(db, hostProjectId, project);
  const selection = await readFrozenProjectExecutionRepository(db, project, snapshot);
  return assertStoredSelection(snapshot, project, selection);
}

function assertStoredSelection(
  snapshot: AgentExecutionRepo,
  project: ExecutionProject,
  selection: TaskExecutionRepository,
): AgentExecutionTarget {
  switch (selection.kind) {
    case "pinned":
      if (!pinnedRepositoryMatchesSnapshot(selection, snapshot))
        throw new ExecutionRepoUnavailableError();
      return { snapshot, project, pinnedRepository: selection };
    case "scratch":
      if (snapshot.kind !== "scratch") throw new ExecutionRepoUnavailableError();
      return { snapshot, project };
  }
}

export async function resolveAgentSnapshotTarget(
  db: AppDbOrTx,
  task: TaskExecutionRepositoryInput,
  snapshot: AgentExecutionRepo,
  projectSnapshot?: ExecutionProject,
  freshFacts?: RepositoryFacts,
): Promise<AgentExecutionTarget> {
  if (snapshot.readOnly) {
    // A linked checkout cannot substitute for or bypass admission of the host task pin.
    await readTaskExecutionRepository(db, task);
    return resolveStoredReadOnlyExecutionTarget(db, task.projectId, snapshot);
  }
  if (snapshot.projectId !== task.projectId) throw new ExecutionRepoUnavailableError();
  const current =
    projectSnapshot?.id === task.projectId
      ? { project: projectSnapshot, facts: freshFacts }
      : (
          await db
            .select({ project: executionProjectColumns, facts: repositoryFactsSelection() })
            .from(projects)
            .where(eq(projects.id, task.projectId))
        )[0];
  if (!current) throw new ExecutionRepoUnavailableError("Agent execution project is unavailable");
  const { project, facts } = current;
  const selection = await readTaskExecutionRepository(db, task, project, facts);
  return assertStoredSelection(snapshot, project, selection);
}

/**
 * Only a scratch workspace can recover from a missing execution snapshot
 * here. A Git execution requires its own historical repository evidence.
 */
export async function legacyAgentExecutionSnapshot(
  db: AppDbOrTx,
  taskId: string,
): Promise<AgentExecutionRepo | null> {
  const [host] = await db
    .select({
      project: executionProjectColumns,
      task: tasks,
    })
    .from(projects)
    .innerJoin(tasks, eq(tasks.projectId, projects.id))
    .where(eq(tasks.id, taskId))
    .limit(1);
  if (!host || !(await canRecoverScratchSnapshot(db, host.task, host.project))) return null;
  return { kind: "scratch", projectId: host.project.id, readOnly: false };
}

async function canRecoverScratchSnapshot(
  db: AppDbOrTx,
  task: TaskExecutionRepositoryInput,
  project: ExecutionProject,
) {
  if (task.remoteId !== null || task.codeTarget !== null) return false;
  const selection = await readTaskExecutionRepository(db, task, project);
  return selection.kind === "scratch";
}

/** Check the saved checkout without installing a legacy scratch snapshot. */
export async function readStoredExecutionMismatch(
  tx: Tx,
  task: TaskExecutionRepositoryInput,
  agent: Pick<typeof agents.$inferSelect, "executionRepo">,
): Promise<ExecutionRepoUnavailableError | TaskRepositoryUnavailable | null> {
  try {
    if (agent.executionRepo) await resolveAgentSnapshotTarget(tx, task, agent.executionRepo);
    else if (
      !(await canRecoverScratchSnapshot(tx, task, await readExecutionProject(tx, task.projectId)))
    )
      throw new ExecutionRepoUnavailableError(
        "Historical Git execution has no frozen repository identity",
      );
    return null;
    // oxlint-disable-next-line unc/no-swallowed-tx-catch -- Only domain rejections after successful reads are classified as mismatches; driver errors propagate.
  } catch (error) {
    if (
      error instanceof ExecutionRepoUnavailableError ||
      error instanceof TaskRepositoryUnavailable
    )
      return error;
    throw error;
  }
}

/** A writable checkout saved without the immutable repository identity it was cloned from. */
export function unverifiedWritableCheckout(snapshot: typeof agents.$inferSelect.executionRepo) {
  return snapshot?.kind === "git" && !snapshot.readOnly && snapshot.verifiedOwner === undefined
    ? snapshot
    : null;
}

/** Bind an unverified writable checkout to the task's saved repository, or refuse. */
export async function recoverReopenRepository(
  db: AppDbOrTx,
  task: typeof tasks.$inferSelect,
  agent: typeof agents.$inferSelect,
  project: ExecutionProject,
  locked = false,
): Promise<AgentExecutionTarget> {
  const original = unverifiedWritableCheckout(agent.executionRepo);
  if (!original || agent.errorType === EXECUTION_REPO_INVALIDATED)
    throw new ExecutionRepoUnavailableError("The agent checkout is unavailable or invalidated");
  if (original.projectId !== task.projectId || agent.executionProjectId !== task.projectId)
    throw new ExecutionRepoUnavailableError("The agent checkout belongs to a different project");
  if (!task.remoteId)
    throw new ExecutionRepoUnavailableError("The task has no recorded repository");
  const query = db
    .select()
    .from(projectGitRemotes)
    .where(
      and(
        eq(projectGitRemotes.accountId, project.accountId),
        eq(projectGitRemotes.projectId, task.projectId),
        eq(projectGitRemotes.id, task.remoteId),
      ),
    )
    .limit(1);
  const [remote] = await (locked ? query.for("share", { noWait: true }) : query).catch(
    (error: Error) => {
      if (locked && describeDbError(error)?.code === "55P03") throw new LifecyclePolicyBusyError();
      throw error;
    },
  );
  if (!remote) throw new ExecutionRepoUnavailableError("The task's recorded repository is missing");
  if (remote.state !== "attached")
    throw new ExecutionRepoUnavailableError("The task's recorded repository is not attached");
  if (remote.repositoryConflictRevision !== null || !remote.forgeRepoId)
    throw new ExecutionRepoUnavailableError(
      "The task's recorded repository identity cannot be verified",
    );
  if (remote.gitProvider !== original.gitProvider)
    throw new ExecutionRepoUnavailableError("The agent checkout uses a different Git provider");
  if (
    !savedGitRepoUrlSchema.safeParse(original.repoUrl).success ||
    !savedGitRepoUrlSchema.safeParse(remote.repoUrl).success ||
    !sameRepositoryUrl(original.repoUrl, remote.repoUrl, remote.gitProvider)
  )
    throw new ExecutionRepoUnavailableError(
      "The agent checkout URL does not match the recorded repository",
    );

  const { pinnedRepository, effectiveRepoUrl } = (() => {
    try {
      return {
        pinnedRepository: taskRepositoryFromRemote(task, remote),
        effectiveRepoUrl: effectiveGitRepoUrl(original.repoUrl),
      };
    } catch (error) {
      if (error instanceof TaskRepositoryUnavailable || error instanceof GitProviderError)
        throw new ExecutionRepoUnavailableError(
          "The recorded repository or base branch cannot be verified",
        );
      throw error;
    }
  })();
  const snapshot = { ...original, effectiveRepoUrl, verifiedOwner: pinnedRepository.verifiedOwner };
  if (
    (original.effectiveRepoUrl !== undefined && original.effectiveRepoUrl !== effectiveRepoUrl) ||
    !pinnedRepositoryMatchesSnapshot(pinnedRepository, snapshot)
  )
    throw new ExecutionRepoUnavailableError(
      "The agent checkout has a conflicting repository route",
    );
  return { snapshot, project, pinnedRepository };
}

/**
 * A stopped agent whose checkout is gone and whose repository identity was
 * never saved. Nothing on disk can belong to another repository, so the task's
 * saved repository is sufficient proof.
 */
export function hasUnverifiedRemovedCheckout(
  agent: Pick<typeof agents.$inferSelect, "worktreePath" | "pid" | "errorType" | "executionRepo">,
): boolean {
  return (
    agent.worktreePath === "" &&
    agent.pid === null &&
    agent.errorType !== EXECUTION_REPO_INVALIDATED &&
    unverifiedWritableCheckout(agent.executionRepo) !== null
  );
}

export const REMOVED_CHECKOUT_UNVERIFIED =
  "The agent cannot start: its repository could not be verified";

/** The restored snapshot of an `hasUnverifiedRemovedCheckout` agent, or undefined without proof. */
export async function removedCheckoutSnapshot(
  db: AppDbOrTx,
  task: typeof tasks.$inferSelect,
  agent: typeof agents.$inferSelect,
  locked = false,
): Promise<AgentExecutionRepo | undefined> {
  if (!hasUnverifiedRemovedCheckout(agent)) return undefined;
  const project = await readExecutionProject(db, task.projectId);
  try {
    return (await recoverReopenRepository(db, task, agent, project, locked)).snapshot;
    // oxlint-disable-next-line unc/no-swallowed-tx-catch -- Only a domain refusal after successful reads means no proof; driver errors propagate.
  } catch (error) {
    if (error instanceof ExecutionRepoUnavailableError) return undefined;
    throw error;
  }
}

/** Load an agent's immutable target and current credentials; never consult role edits. */
export async function resolveStoredAgentExecutionTarget(
  db: AppDb,
  agent: Pick<
    typeof agents.$inferSelect,
    "id" | "taskId" | "roleId" | "executionRepo" | "errorType" | "executionGeneration"
  >,
  projectSnapshot?: ExecutionProject,
  pinnedProjection?: {
    task: TaskExecutionRepositoryInput;
    project: ExecutionProject;
    remote: Parameters<typeof taskRepositoryFromRemote>[1];
  },
  signal?: AbortSignal,
): Promise<AgentExecutionTarget> {
  if (agent.errorType === EXECUTION_REPO_INVALIDATED) throw new ExecutionRepoUnavailableError();
  const snapshot = agent.executionRepo;
  // The advisory launch query projects one exact writable attachment. All
  // mutable bindings are checked again by the dispatch owner transaction.
  if (
    pinnedProjection &&
    snapshot?.kind === "git" &&
    !snapshot.readOnly &&
    pinnedProjection.task.id === agent.taskId &&
    pinnedProjection.task.projectId === snapshot.projectId &&
    pinnedProjection.project.id === snapshot.projectId
  ) {
    const { task, project, remote } = pinnedProjection;
    return assertStoredSelection(snapshot, project, taskRepositoryFromRemote(task, remote));
  }
  const [hostTask] = await db
    .select({ task: tasks, facts: repositoryFactsSelection() })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, agent.taskId))
    .limit(1);
  if (!hostTask) throw new ExecutionRepoUnavailableError("Agent task not found");
  const task = hostTask.task;
  if (!snapshot) {
    // Defensive compatibility for a row created before the snapshot migration:
    // it is always pinned to the task's writable HOST. Consulting the role here
    // could silently change a legacy session to the role's current scope.
    const host = await readExecutionProject(db, task.projectId);
    if (!(await canRecoverScratchSnapshot(db, task, host)))
      throw new ExecutionRepoUnavailableError(
        "Historical Git execution has no frozen repository identity",
      );
    const hostSnapshot = { kind: "scratch", projectId: host.id, readOnly: false } as const;
    const legacyBoundary = productionTaskEntityMutationBoundary(db);
    signal?.throwIfAborted();
    await legacyBoundary.settle(
      db.transaction(async (tx) => {
        await lockNormalTaskCreation(tx, task.projectId);
        const [locked] = await tx
          .select()
          .from(tasks)
          .where(eq(tasks.id, task.id))
          .for(TASK_ROW_LOCK)
          .limit(1);
        if (
          !locked ||
          locked.projectId !== host.id ||
          !(await canRecoverScratchSnapshot(tx, locked, await readExecutionProject(tx, host.id)))
        )
          throw new ExecutionRepoUnavailableError();
        return legacyBoundary.mutateInTransaction(tx, agent.taskId, async (ownerTx) => {
          const rows = await ownerTx
            .update(agents)
            .set({
              executionRepo: hostSnapshot,
              executionProjectId: host.id,
            })
            .where(
              and(
                eq(agents.id, agent.id),
                eq(agents.taskId, agent.taskId),
                eq(agents.executionGeneration, agent.executionGeneration),
                isNull(agents.executionRepo),
                or(isNull(agents.errorType), ne(agents.errorType, EXECUTION_REPO_INVALIDATED)),
              ),
            )
            .returning({ id: agents.id });
          if (rows.length === 0) {
            const [current] = await ownerTx
              .select({
                executionGeneration: agents.executionGeneration,
                executionProjectId: agents.executionProjectId,
                executionRepo: agents.executionRepo,
                errorType: agents.errorType,
              })
              .from(agents)
              .where(and(eq(agents.id, agent.id), eq(agents.taskId, agent.taskId)))
              .for("share");
            if (current?.errorType === EXECUTION_REPO_INVALIDATED)
              throw new ExecutionRepoUnavailableError();
            if (!current || current.executionGeneration !== agent.executionGeneration)
              throw new ExecutionRepoSupersededError();
            // Concurrent recovery may capture the identical scratch binding.
            if (
              current.executionProjectId !== host.id ||
              current.executionRepo?.kind !== "scratch" ||
              current.executionRepo.projectId !== host.id ||
              current.executionRepo.readOnly !== hostSnapshot.readOnly
            )
              throw new ExecutionRepoUnavailableError("The recovered scratch repository changed");
          }
          // Backfilling a pre-snapshot row writes the value every reader already
          // derives for it (the task's writable host), so nothing observable
          // changes and this declares no source.
          return { value: undefined, sources: [] };
        });
      }),
      [agent.taskId],
    );
    return { snapshot: hostSnapshot, project: host };
  }
  return resolveAgentSnapshotTarget(db, task, snapshot, projectSnapshot, hostTask.facts);
}

export function executionRepoIsReadOnly(
  agent: Pick<typeof agents.$inferSelect, "executionRepo">,
): boolean {
  return agent.executionRepo?.readOnly === true;
}

export async function buildExecutionSpawnGitConfig(
  db: AppDb,
  target: AgentExecutionTarget,
  args: {
    worktree: (repo: RepoConfig) => GitConfigInput["worktree"];
    user:
      | {
          id: string;
          name: string;
          email: string;
          gitEmail: string | null;
        }
      | undefined;
    wireName: string;
    preloadedOverride?: { projectId: string; gitEmail: string | null };
    fresh?: boolean;
    renew?: ExecutionFetchCredential;
    retained?: ExecutionFetchCredential;
  },
): Promise<GitConfigInput | null> {
  if (target.snapshot.kind === "scratch") return null;
  const { effectiveRepoUrl, verifiedOwner } = target.snapshot;
  if (!effectiveRepoUrl || !verifiedOwner) throw new ExecutionRepoUnavailableError();
  const pinned = target.pinnedRepository;
  if (
    !pinned ||
    !pinnedRepositoryMatchesSnapshot(pinned, target.snapshot) ||
    (args.fresh && !args.renew) ||
    (args.renew && args.renew.witness.transportUrl !== effectiveRepoUrl) ||
    (args.retained && args.retained.witness.transportUrl !== effectiveRepoUrl)
  )
    throw new ExecutionRepoUnavailableError();
  await assertPinnedRepositoryReady(db, pinned);
  const credential = args.renew
    ? await renewExecutionFetchCredential(db, pinned, args.renew)
    : (args.retained ?? (await prepareExecutionFetchCredential(db, pinned, effectiveRepoUrl)));
  const repo = {
    repoUrl: effectiveRepoUrl,
    gitProvider: verifiedOwner.provider,
    defaultBranch: pinned.baseBranch,
  };
  return {
    repoUrl: effectiveRepoUrl,
    verifiedOwner,
    gitToken: credential.envelope,
    authScheme: credential.authScheme,
    expiresAt: credential.expiresAt,
    remoteCredential: credential.witness,
    ...(target.snapshot.legacyPark ? { legacyPark: target.snapshot.legacyPark } : {}),
    credentialProjectId: target.project.id,
    worktree: target.snapshot.readOnly
      ? { type: "Detached", parentBranch: target.snapshot.defaultBranch }
      : args.worktree(repo),
    userName: args.user ? `${args.user.name} [@${args.wireName}]` : undefined,
    userEmail: args.user
      ? await resolveCommitEmail(db, {
          user: args.user,
          projectId: target.project.id,
          preloadedOverride: args.preloadedOverride,
        })
      : undefined,
  };
}

export interface FenceClaim {
  /**
   * The row as it read immediately before the winning UPDATE — i.e. the exact
   * snapshot `invalidated` was classified from, and the one whose runtime
   * handle/generation any follow-up runtime command must use.
   */
  observed: typeof agents.$inferSelect;
  /** Whether that observation carried the durable repository-invalidation fence. */
  invalidated: boolean;
  /** The row written by the winning UPDATE; undefined when no attempt claimed it. */
  updated?: typeof agents.$inferSelect;
}

/** Attempts `claimAgentRowWithFence` makes before giving up on a contended row. */
export const FENCE_CLAIM_ATTEMPTS = 3;

/**
 * Write an agent row whose contents depend on the repository-invalidation
 * fence, claiming the *exact* `(executionGeneration, marker-present?)` pair the
 * values were classified from.
 *
 * Every caller here reads the row, decides "is this agent fenced?", and then
 * writes a state/stopReason/errorType set that is only correct for that answer.
 * A plain `WHERE id` update turns any concurrent change of that answer into a
 * silently corrupt HYBRID row: invalidation landing in the gap leaves
 * `state:"unknown"` next to `errorType: execution_repo_invalidated`; a manual
 * Start landing in the gap leaves `state:"errored"` + `stopReason:
 * execution_repo_invalidated` next to a cleared marker. Nothing re-derives
 * either half afterwards, and `resolveStoredAgentExecutionTarget` /
 * `handleRuntimeSocketClosed` then disagree about whether the agent is fenced.
 *
 * So the predicate carries BOTH halves of the classification:
 *   - the observed generation, which every fence write increments; and
 *   - the observed marker state — present, or (for the not-fenced branch)
 *     "anything that is not this marker", so an unrelated `nudge_loop`
 *     errorType is not mistaken for a concurrent fence.
 *
 * On a miss the row is re-read, re-classified, and retried, because a miss
 * means the answer changed, not that the write is unwanted. Bounded at
 * `FENCE_CLAIM_ATTEMPTS`: this is a race window, not a fight. A caller that
 * gets `updated === undefined` must treat the write as not applied.
 */
export async function claimAgentRowWithFence(
  db: AppDb,
  input: {
    /** Caller's snapshot; used for the first attempt without a re-read. */
    agent: typeof agents.$inferSelect;
    attempts?: number;
    /** Additional admission work under the task lock after the successful claim. */
    onClaimed?: (tx: Tx, claimedAgent: typeof agents.$inferSelect) => Promise<void>;
    /** Values for this classification. Called once per attempt. */
    values: (claim: {
      observed: typeof agents.$inferSelect;
      invalidated: boolean;
    }) => PgUpdateSetSource<typeof agents>;
    /**
     * Runtime switch: classify from the agent row read under its lock (task row
     * first), move the task pin from `expected` to `next` in the same
     * transaction, and throw {@link TaskRuntimePinChangedError} without writing
     * anything when the pin is no longer `expected`. `observed` is then the
     * locked pre-write row, the exact identity a stop of the old incarnation
     * must address.
     */
    taskRuntimePin?: { expected: string | null; next: string | null };
    /** Advance a not-fenced row to the next execution generation in the same write. */
    bumpGeneration?: boolean;
  },
): Promise<FenceClaim> {
  if (input.taskRuntimePin) return claimAgentRowForRuntimeSwitch(db, input, input.taskRuntimePin);
  let observed = input.agent;
  const attempts = input.attempts ?? FENCE_CLAIM_ATTEMPTS;
  const [task] = await db
    .select({ projectId: tasks.projectId })
    .from(tasks)
    .where(eq(tasks.id, observed.taskId))
    .limit(1);
  if (!task)
    return {
      observed,
      invalidated: observed.errorType === EXECUTION_REPO_INVALIDATED,
    };
  for (let attempt = 0; attempt < attempts; attempt++) {
    const invalidated = observed.errorType === EXECUTION_REPO_INVALIDATED;
    const updated = await commitOptionalTaskCardMutation<(typeof agents.$inferSelect)[]>(
      db,
      {
        taskId: observed.taskId,
        projectId: task.projectId,
        writerKind: "agent",
        entitySources: ["agents"],
        signals: [{ tag: "agentChanged" }, { tag: "taskChanged" }],
      },
      async (tx) => {
        const values = input.values({ observed, invalidated });
        const rows = await tx
          .update(agents)
          .set({
            ...values,
            ...strandedRepairEpisodeValues(values),
            ...clearResourceUsageOnProcessChange(values),
            ...(values.pid === null ? endedSpawnReservationValues() : {}),
          })
          .where(
            and(
              eq(agents.id, observed.id),
              eq(agents.executionGeneration, observed.executionGeneration),
              invalidated
                ? eq(agents.errorType, EXECUTION_REPO_INVALIDATED)
                : or(isNull(agents.errorType), ne(agents.errorType, EXECUTION_REPO_INVALIDATED)),
            ),
          )
          .returning();
        if (rows[0]) await input.onClaimed?.(tx, rows[0]);
        return { changed: rows.length > 0, value: rows };
      },
    ).then((settled) => settled.value);
    if (updated[0]) {
      return { observed, invalidated, updated: updated[0] };
    }
    const [fresh] = await db.select().from(agents).where(eq(agents.id, observed.id)).limit(1);
    // Row gone (task deleted mid-flight): nothing left to claim or repair.
    if (!fresh) return { observed, invalidated };
    observed = fresh;
  }
  return {
    observed,
    invalidated: observed.errorType === EXECUTION_REPO_INVALIDATED,
  };
}

async function claimAgentRowForRuntimeSwitch(
  db: AppDb,
  input: Parameters<typeof claimAgentRowWithFence>[1],
  pin: { expected: string | null; next: string | null },
): Promise<FenceClaim> {
  const { taskId } = input.agent;
  const [task] = await db
    .select({ projectId: tasks.projectId })
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .limit(1);
  if (!task)
    return {
      observed: input.agent,
      invalidated: input.agent.errorType === EXECUTION_REPO_INVALIDATED,
    };
  const pinMoves = pin.next !== pin.expected;
  let claim: FenceClaim | undefined;
  await commitOptionalTaskCardMutation(
    db,
    {
      taskId,
      projectId: task.projectId,
      writerKind: "agent",
      entitySources: pinMoves ? ["agents", "tasks"] : ["agents"],
      signals: [{ tag: "agentChanged" }, { tag: "taskChanged" }],
    },
    async (tx) => {
      const [lockedTask] = await tx
        .select({ runtimeId: tasks.runtimeId })
        .from(tasks)
        .where(eq(tasks.id, taskId))
        .for(TASK_ROW_LOCK)
        .limit(1);
      if (!lockedTask) return { changed: false, value: undefined };
      if (lockedTask.runtimeId !== pin.expected) throw new TaskRuntimePinChangedError();
      const [observed] = await tx
        .select()
        .from(agents)
        .where(and(eq(agents.id, input.agent.id), eq(agents.taskId, taskId)))
        .for("update")
        .limit(1);
      if (!observed) return { changed: false, value: undefined };
      const invalidated = observed.errorType === EXECUTION_REPO_INVALIDATED;
      const values = input.values({ observed, invalidated });
      // A fenced row already sits at its superseding generation, which its
      // teardown gate checks exactly.
      const generation =
        input.bumpGeneration && !invalidated
          ? { executionGeneration: observed.executionGeneration + 1 }
          : {};
      const [updated] = await tx
        .update(agents)
        .set({
          ...values,
          ...strandedRepairEpisodeValues(values),
          ...(values.pid === null ? endedSpawnReservationValues() : {}),
          ...generation,
          ...clearResourceUsageOnProcessChange({ ...values, ...generation }),
        })
        .where(
          and(
            eq(agents.id, observed.id),
            eq(agents.executionGeneration, observed.executionGeneration),
          ),
        )
        .returning();
      if (!updated) throw new Error(`agent ${String(observed.id)} changed under its row lock`);
      if (pinMoves) {
        await tx.update(tasks).set({ runtimeId: pin.next }).where(eq(tasks.id, taskId));
        await requestDispatch(tx, [pin.expected, pin.next]);
      }
      claim = { observed, invalidated, updated };
      return { changed: true, value: undefined };
    },
  );
  return (
    claim ?? {
      observed: input.agent,
      invalidated: input.agent.errorType === EXECUTION_REPO_INVALIDATED,
    }
  );
}

/** Permanently fence the already-locked agents and queue one batch of durable removals. */
export async function invalidateLockedAgentExecutionTargets(
  tx: Tx,
  lockedAgents: readonly (typeof agents.$inferSelect)[],
): Promise<void> {
  const removals: { agentId: number; runtimeId: string; scope: "agent" }[] = [];
  const now = new Date();
  for (const agent of lockedAgents) {
    if (agent.errorType === EXECUTION_REPO_INVALIDATED) continue;
    const generation = agent.executionGeneration + 1;
    const runningMs =
      agent.state === "working" && agent.runningSince !== null
        ? agent.runningMs + Math.max(0, now.getTime() - agent.runningSince.getTime())
        : agent.runningMs;
    const input = {
      ownerMutations: [
        {
          ownerKind: "agent" as const,
          ownerId: agent.id,
          expected: {
            runtimeId: agent.runtimeId,
            executionGeneration: agent.executionGeneration,
            turnIncarnationId: agent.turnIncarnationId,
            state: agent.state,
            pid: agent.pid,
            errorType: agent.errorType,
            retryNotBefore: canonicalOwnerMutationDate(agent.retryNotBefore),
            retryReason: agent.retryReason,
            intentionalStopAt: canonicalOwnerMutationDate(agent.intentionalStopAt),
            stopReason: agent.stopReason,
            stoppedAt: canonicalOwnerMutationDate(agent.stoppedAt),
            runningMs: agent.runningMs,
            runningSince: canonicalOwnerMutationDate(agent.runningSince),
          },
          changes: {
            runtimeId: agent.runtimeId,
            executionGeneration: generation,
            turnIncarnationId: agent.turnIncarnationId,
            state: "errored" as const,
            pid: null,
            errorType: EXECUTION_REPO_INVALIDATED,
            retryNotBefore: null,
            retryReason: null,
            intentionalStopAt: canonicalOwnerMutationDate(now),
            stopReason: EXECUTION_REPO_INVALIDATED,
            stoppedAt: canonicalOwnerMutationDate(now),
            runningMs,
            runningSince: null,
          },
        },
      ],
    };
    const transition = await mutateTaskPresentationInTransaction(
      tx,
      {
        taskId: agent.taskId,
        commandId: `execution-invalidation:${String(agent.id)}:${String(agent.executionGeneration)}:${agent.turnIncarnationId ?? "legacy"}`,
        kind: "recompute_projections",
        ingress: "effect_callback",
        payloadHash: hashTaskStatePayload(input),
      },
      serializeProjectionMutationInput(input),
    );
    if (transition.replayed) continue;
    const event = await insertTaskEventRow(tx, {
      taskId: agent.taskId,
      agentId: agent.id,
      eventType: "AgentStateChanged",
      source: "system",
      payload: {
        type: "AgentStateChanged",
        agentId: String(agent.id),
        executionGeneration: generation,
        state: { newState: "errored", errorType: EXECUTION_REPO_INVALIDATED },
      },
    });
    if (event) await collectTaskEventPublication(tx, event);
    collectPostcommitPublication(tx, `execution-invalidation-card:${agent.taskId}`, (root) =>
      publishCommittedTaskMutationWithoutPreImage(root, {
        taskId: agent.taskId,
        signals: [{ tag: "agentChanged" }, { tag: "taskChanged" }],
      }),
    );
    if (agent.retryNotBefore !== null) await requestTaskDispatch(tx, agent.taskId);
    if (agent.state !== "errored") {
      await armAgentAttentionNotice(tx, {
        taskId: agent.taskId,
        agentId: agent.id,
        errorType: EXECUTION_REPO_INVALIDATED,
        now,
      });
    }
    if (agent.runtimeId !== null)
      removals.push({ runtimeId: agent.runtimeId, agentId: agent.id, scope: "agent" });
  }
  await requestAgentDataRemoval(tx, removals);
}

/** Stop and fence every agent whose immutable target matches the invalidated identity. */
export async function invalidateAgentExecutionTargets(
  db: AppDb,
  input: { executionProjectId: string; hostProjectId?: string },
): Promise<void> {
  const affected = await db
    .selectDistinct({ id: agents.taskId })
    .from(agents)
    .innerJoin(tasks, eq(tasks.id, agents.taskId))
    .where(
      and(
        eq(agents.executionProjectId, input.executionProjectId),
        input.hostProjectId === undefined ? undefined : eq(tasks.projectId, input.hostProjectId),
      ),
    );
  for (const { id } of affected) {
    await withDbRetry(() =>
      withNotificationPublicationTransaction(db, async (tx) => {
        const [task] = await tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(
            and(
              eq(tasks.id, id),
              input.hostProjectId === undefined
                ? undefined
                : eq(tasks.projectId, input.hostProjectId),
            ),
          )
          .for(TASK_ROW_LOCK);
        if (!task) return;
        const [state] = await tx
          .select({ outcome: taskStates.outcome })
          .from(taskStates)
          .where(eq(taskStates.taskId, id))
          .for("update");
        if (state?.outcome !== null) return;
        const locked = await tx
          .select()
          .from(agents)
          .where(
            and(eq(agents.taskId, id), eq(agents.executionProjectId, input.executionProjectId)),
          )
          .orderBy(agents.id)
          .for("update");
        await invalidateLockedAgentExecutionTargets(tx, locked);
      }),
    );
  }
}

/** Check the captured execution before dispatch and compensate an invalidated ACK owner. */
export async function verifySpawnExecutionGeneration(
  db: AppDb,
  input: {
    agentId: number;
    runtimeId: string;
    generation: number;
    spawnIncarnationId?: string;
    snapshot: AgentExecutionRepo;
    authority?: SessionAuthority;
  },
): Promise<"valid" | "stale"> {
  const [current] = await db
    .select({
      generation: agents.executionGeneration,
      runtimeId: agents.runtimeId,
      turnIncarnationId: agents.turnIncarnationId,
      errorType: agents.errorType,
      executionRepo: agents.executionRepo,
      executionProjectId: agents.executionProjectId,
      task: tasks,
      project: executionProjectColumns,
      facts: repositoryFactsSelection(),
    })
    .from(agents)
    .innerJoin(tasks, eq(tasks.id, agents.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(agents.id, input.agentId))
    .limit(1);
  if (
    current?.generation !== input.generation ||
    (input.spawnIncarnationId !== undefined &&
      current.turnIncarnationId !== input.spawnIncarnationId)
  )
    return "stale";

  if (
    current.runtimeId === input.runtimeId &&
    current.errorType !== EXECUTION_REPO_INVALIDATED &&
    current.executionProjectId === input.snapshot.projectId &&
    current.executionRepo !== null &&
    snapshotsMatch(current.executionRepo, input.snapshot)
  ) {
    try {
      await resolveAgentSnapshotTarget(
        db,
        current.task,
        input.snapshot,
        current.project,
        current.facts,
      );
      return "valid";
    } catch (error) {
      if (
        !(
          error instanceof ExecutionRepoUnavailableError ||
          error instanceof TaskRepositoryUnavailable
        )
      )
        throw error;
    }
  }

  await withNotificationPublicationTransaction(db, async (tx) => {
    await input.authority?.assertHeld(tx);
    const [task] = await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, current.task.id))
      .for(TASK_ROW_LOCK);
    if (!task) return;
    const [owner] = await tx
      .select()
      .from(agents)
      .where(
        and(
          eq(agents.id, input.agentId),
          eq(agents.taskId, task.id),
          eq(agents.executionGeneration, input.generation),
          eq(agents.runtimeId, input.runtimeId),
          current.turnIncarnationId === null
            ? isNull(agents.turnIncarnationId)
            : eq(agents.turnIncarnationId, current.turnIncarnationId),
        ),
      )
      .for("update");
    if (owner) await invalidateLockedAgentExecutionTargets(tx, [owner]);
  });
  // Whether this call won compensation or another writer advanced the row
  // first, the acknowledged spawn no longer owns the durable execution.
  // Callers must stop here and must not run post-spawn effects.
  return "stale";
}

/** A user-recovery marker a deterministic spawn preparation failure leaves on the agent. */
export interface SpawnFailureMarker {
  errorType: typeof REPO_NOT_READY | "spawn_failed";
  message: string;
}

export const REPO_NOT_READY = "repo_not_ready";

/** Agent columns a spawn failure marker writes onto the errored agent. */
export function spawnFailureMarkerFields(marker: SpawnFailureMarker) {
  return {
    errorType: marker.errorType,
    retryNotBefore: null,
    retryReason: null,
    lastErrorKind: null,
    lastErrorProviderCode: null,
    lastErrorMessage: marker.message,
    lastErrorAt: null,
  };
}

/** The transcript row that shows a marked spawn failure; publish it after commit. */
export function insertSpawnFailureMarkerEvent(
  tx: Parameters<typeof insertTaskEventRow>[0],
  agent: { id: number; taskId: string; executionGeneration: number },
  marker: SpawnFailureMarker,
) {
  return insertTaskEventRow(tx, {
    taskId: agent.taskId,
    agentId: agent.id,
    eventType: "AgentStateChanged",
    source: "system",
    payload: {
      type: "AgentStateChanged",
      agentId: String(agent.id),
      executionGeneration: agent.executionGeneration,
      state: {
        newState: "errored",
        errorType: marker.errorType,
        errorMessage: marker.message,
      },
    },
  });
}

/** The marker for a preparation failure that waits for the user, or null. */
export function spawnFailureMarker(error: Error | null | undefined): SpawnFailureMarker | null {
  return error && isRepoNotReadyError(error)
    ? { errorType: REPO_NOT_READY, message: error.message }
    : null;
}

interface SpawnFailureSettlement {
  lease: EffectLeaseRef;
  chatFailure?: { cause: PublicFailureCause };
}

/**
 * Mark only the spawn generation whose post-claim preparation failed. With a
 * marker the agent keeps `errorType` and the copy until the user recovers it,
 * and the task transcript gets a readable error row.
 */
export function failSpawnExecutionGeneration(
  db: AppDb,
  input: { agentId: number; generation: number; runtimeId?: string; spawnIncarnationId?: string },
  authority: SessionAuthority | null,
  marker: SpawnFailureMarker | null = null,
  settlement?: SpawnFailureSettlement,
): Promise<boolean> {
  return settleUnsentSpawnExecutionGeneration(db, input, authority, "errored", marker, settlement);
}

/** Park only the exact unsent execution while its runtime is unavailable. */
export function parkUnsentSpawnExecutionGeneration(
  db: AppDb,
  input: {
    agentId: number;
    generation: number;
    runtimeId: string;
    spawnIncarnationId: string | null;
  },
  authority: SessionAuthority | null,
): Promise<boolean> {
  return settleUnsentSpawnExecutionGeneration(db, input, authority, "unknown");
}

async function settleUnsentSpawnExecutionGeneration(
  db: AppDb,
  input: {
    agentId: number;
    generation: number;
    runtimeId?: string;
    spawnIncarnationId?: string | null;
  },
  authority: SessionAuthority | null,
  state: "unknown" | "errored",
  marker: SpawnFailureMarker | null = null,
  settlement?: SpawnFailureSettlement,
): Promise<boolean> {
  const [owner] = await db
    .select({ taskId: agents.taskId, projectId: tasks.projectId })
    .from(agents)
    .innerJoin(tasks, eq(tasks.id, agents.taskId))
    .where(eq(agents.id, input.agentId))
    .limit(1);
  if (owner === undefined) return false;
  const markerFields = marker && state === "errored" ? spawnFailureMarkerFields(marker) : {};
  let markerEvent: Awaited<ReturnType<typeof insertTaskEventRow>>;
  const result = await commitOptionalTaskCardMutation<string | null>(
    db,
    {
      taskId: owner.taskId,
      projectId: owner.projectId,
      writerKind: "agent",
      entitySources: ["agents"],
      signals: [{ tag: "agentChanged" }, { tag: "taskChanged" }],
    },
    async (tx) => {
      if (authority) await authority.assertHeld(tx);
      if (settlement) {
        const locked = await lockActiveEffectLeaseForCommit(tx, settlement.lease);
        if (
          locked.outcome !== "applied" ||
          locked.effect.taskId !== owner.taskId ||
          locked.effect.agentId !== String(input.agentId) ||
          locked.effect.runtimeId !== input.runtimeId ||
          locked.effect.executionGeneration !== input.generation ||
          locked.effect.spawnIncarnationId !== input.spawnIncarnationId
        )
          return { changed: false, value: null };
      }
      const rows = await tx
        .update(agents)
        .set({
          ...endedSpawnReservationValues(),
          state,
          pid: null,
          ...stoppedAtFor(state),
          ...runningTimeFor(state),
          ...markerFields,
        })
        .where(
          and(
            eq(agents.id, input.agentId),
            eq(agents.executionGeneration, input.generation),
            isNull(agents.pid),
            ...(state === "unknown" ? [eq(agents.state, "working")] : []),
            ...(input.runtimeId === undefined ? [] : [eq(agents.runtimeId, input.runtimeId)]),
            ...(input.spawnIncarnationId === undefined
              ? []
              : [
                  input.spawnIncarnationId === null
                    ? isNull(agents.turnIncarnationId)
                    : eq(agents.turnIncarnationId, input.spawnIncarnationId),
                ]),
          ),
        )
        .returning();
      const claimed = rows[0];
      if (claimed === undefined) return { changed: false, value: null };
      if (marker && state === "errored")
        markerEvent = await insertSpawnFailureMarkerEvent(tx, claimed, marker);
      else if (settlement?.chatFailure && state === "errored" && input.spawnIncarnationId) {
        const inserted = await insertChatFailureEvent(tx, {
          taskId: claimed.taskId,
          agentId: claimed.id,
          payload: {
            type: "SystemExternalFailed",
            operation: "spawn_preparation",
            reason: publicFailureReason(settlement.chatFailure.cause),
          },
          dedupeKey: `spawn-preparation-failed:${String(claimed.id)}:${String(input.generation)}:${input.spawnIncarnationId}`,
        });
        if (inserted.inserted) await collectTaskEventPublication(tx, inserted.row);
      }
      return { changed: true, value: claimed.taskId };
    },
  ).then((settled) => settled.value);
  if (markerEvent) await publishInsertedTaskEvent(db, markerEvent);
  return result !== null;
}
