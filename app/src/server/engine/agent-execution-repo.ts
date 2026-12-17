import { canonicalRepoUrl, effectiveGitRepoUrl } from "@/server/git/repo-url";
import { runtimeCommandBodySchema } from "@/server/runtime/protocol";
import { legacyParkSchema } from "@/server/git/verified-repository-owner";
import { purgeRepository, type PurgeRepository } from "@/server/engine/session-purge-owner";
import type { LinkedRepoOwner } from "@/server/task-state/spawn-dispatch-contract";
import { clearResourceUsageOnProcessChange } from "@/server/db/agent-process-resource";
import { resolveCommitEmail } from "@/server/engine/git-identity";
import { insertChatFailureEvent } from "@/server/engine/chat-failure-events";
import { publicFailureReason, type PublicFailureCause } from "@/server/engine/chat-failure-copy";
import {
  lockActiveEffectLeaseForCommit,
  type EffectLeaseRef,
} from "@/server/task-state/effects/lease";
import { NORMAL_RUNTIME_EFFECT_KINDS } from "@/server/task-state/effects/lanes";
import { armAgentAttentionNotice } from "@/server/integrations/outbound/agent-attention";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { endedSpawnReservationValues } from "@/server/engine/spawn-reservation";
import {
  resolveGitCredential,
  verifyGitTransportOwner,
  type GitActor,
} from "@/server/git/credentials";
import {
  assertPinnedRepositoryReady,
  pinnedRepositoryMatchesSnapshot,
  projectHasRepositoryRows,
  readFrozenProjectExecutionRepository,
  readProjectDefaultExecutionRepository,
  readTaskExecutionRepository,
  repositoryFactsSelection,
  taskRepositoryExecutionEnabled,
  TaskRepositoryExecutionHeld,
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
import { rearmEffect } from "@/server/task-state/effects/rearm";
import { and, desc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import { withDbRetry } from "@/server/db/retry";
import {
  agents,
  gitPushRequests,
  events,
  projectLinks,
  projects,
  roles,
  taskEffects,
  taskStates,
  tasks,
  type AgentExecutionRepo,
} from "@/server/db/schema";
import type { GitConfigInput } from "@/server/runtime/commands";
import {
  hasRepo,
  isRepoNotReadyError,
  requireReadyRepo,
  requireRepo,
  projectRepoSelection,
  projectGitRoute,
  gitOwnersMatch,
  type RepoProject,
  type RepoConfig,
} from "@/server/engine/repo";
import {
  collectTaskEventPublication,
  insertTaskEventRow,
  publishInsertedTaskEvent,
} from "@/server/engine/events";
import { runningTimeFor, stoppedAtFor } from "@/server/db/lifecycle";
import { authorityForRuntime } from "@/server/runtime/connection";
import type { AppDbOrTx, SessionAuthority } from "@/server/runtime/session-authority";
import { mutateTaskPresentationInTransaction } from "@/server/task-state/presentation-mutation";
import { serializeProjectionMutationInput } from "@/server/task-state/transition-input";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import { commitOptionalTaskCardMutation } from "@/server/task-state/card-publication";
import {
  productionTaskEntityMutationBoundary,
  publishCommittedTaskMutationWithoutPreImage,
} from "@/server/engine/user-signals";

export const EXECUTION_REPO_INVALIDATED = "execution_repo_invalidated";

interface ExecutionInvalidationCleanup extends PurgeRepository {
  supersedingExecutionGeneration: number;
  worktreePath: string;
  purgeSession: boolean;
  reconciliationWitnessId?: string;
}

export interface ExecutionInvalidationLiveWitness {
  reconciliationId: string;
  snapshotDedupeKey: string;
  runtimeId: string;
  executionGeneration: number;
  spawnIncarnationId: string;
  worktreePath: string;
}

function invalidationCleanupPayload(
  value: typeof taskEffects.$inferSelect.payload,
): ExecutionInvalidationCleanup | null {
  if (typeof value !== "object" || value === null || !("executionInvalidationCleanup" in value)) {
    return null;
  }
  const cleanup = value.executionInvalidationCleanup;
  if (
    typeof cleanup !== "object" ||
    cleanup === null ||
    !("supersedingExecutionGeneration" in cleanup) ||
    typeof cleanup.supersedingExecutionGeneration !== "number" ||
    !("worktreePath" in cleanup) ||
    typeof cleanup.worktreePath !== "string" ||
    !("repoUrl" in cleanup) ||
    (cleanup.repoUrl !== null && typeof cleanup.repoUrl !== "string") ||
    !("purgeSession" in cleanup) ||
    typeof cleanup.purgeSession !== "boolean" ||
    ("reconciliationWitnessId" in cleanup &&
      cleanup.reconciliationWitnessId !== undefined &&
      typeof cleanup.reconciliationWitnessId !== "string")
  ) {
    return null;
  }
  return cleanup as ExecutionInvalidationCleanup;
}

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

/**
 * The invalidated execution cannot be cleaned up with exact incarnation
 * authority, so no retry can succeed until a person removes it by hand.
 */
export class ExecutionTeardownManualError extends ExecutionRepoUnavailableError {
  constructor(message: string) {
    super(message);
    this.name = "ExecutionTeardownManualError";
  }
}

/** The task runtime pin moved after the caller read it; re-read and retry. */
export class TaskRuntimePinChangedError extends Error {
  constructor(message = "The task runtime changed concurrently; retry") {
    super(message);
    this.name = "TaskRuntimePinChangedError";
  }
}

export interface AgentExecutionTarget {
  snapshot: AgentExecutionRepo;
  project: RepoProject;
  pinnedRepository?: PinnedExecutionRepository;
}

function targetForSelection(
  project: RepoProject,
  selection: TaskExecutionRepository,
  readOnly: boolean,
  deliveryCode: "required" | "not_required",
): AgentExecutionTarget {
  if (selection.kind === "legacy")
    return { snapshot: snapshotFor(project, readOnly, deliveryCode), project };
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

function snapshotFor(
  project: RepoProject,
  readOnly: boolean,
  deliveryCode: "required" | "not_required" = "required",
): AgentExecutionRepo {
  if ((!readOnly && deliveryCode === "not_required") || !hasRepo(project))
    return { kind: "scratch", projectId: project.id, readOnly };
  const repo = requireRepo(project);
  const route = projectGitRoute(project);
  if (!route)
    throw new ExecutionRepoUnavailableError("Verified repository identity is unavailable");
  return {
    kind: "git",
    verifiedOwner: route.verifiedOwner,
    effectiveRepoUrl: route.repoUrl,
    projectId: project.id,
    repoUrl: repo.repoUrl,
    defaultBranch: repo.defaultBranch,
    gitProvider: repo.gitProvider,
    readOnly,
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

/** An imported historical owner is independent proof. A current provider
 * identity can corroborate it or veto it, but cannot fill a missing snapshot owner. */
function snapshotMatchesProject(
  snapshot: AgentExecutionRepo,
  project: RepoProject,
  deliveryCode: "required" | "not_required" = "required",
): boolean {
  if (project.id !== snapshot.projectId) return false;
  const git = (snapshot.readOnly || deliveryCode === "required") && hasRepo(project);
  if (snapshot.kind === "scratch") return !git;
  if (!git || !snapshot.verifiedOwner || !snapshot.effectiveRepoUrl) return false;
  const route = projectGitRoute(project, snapshot.verifiedOwner);
  return (
    route?.repoUrl === snapshot.effectiveRepoUrl &&
    project.repoUrl === snapshot.repoUrl &&
    project.gitProvider === snapshot.gitProvider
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
      project: projectRepoSelection(),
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
      if (!taskRepositoryExecutionEnabled()) throw new TaskRepositoryExecutionHeld();
      throw new TaskRepositoryUnavailable();
    }
    selection = { kind: deliveryCode === "not_required" ? "scratch" : "legacy" };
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
  project: RepoProject | null;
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
  if (
    !target.selection &&
    taskRepositoryExecutionEnabled() &&
    (scopeProjectId !== null || target.deliveryCode === "required")
  )
    throw new TaskRepositoryUnavailable();
  return targetForSelection(
    project,
    target.selection ?? { kind: "legacy" },
    scopeProjectId !== null,
    target.deliveryCode,
  );
}

async function assertDirectExecutionLink(
  db: AppDbOrTx,
  hostProjectId: string,
  targetProject: RepoProject,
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

async function readExecutionProject(db: AppDbOrTx, projectId: string): Promise<RepoProject> {
  const [project] = await db
    .select(projectRepoSelection())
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
  return targetForSelection(project, selection, true, "required");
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
  return assertStoredSelection(snapshot, project, selection, "required");
}

// Only a provider-verified token send binds a historical commit to its
// destination. A cached request ID and a URL-only success are insufficient.
function publishedHead(row: typeof gitPushRequests.$inferSelect, pin: PinnedExecutionRepository) {
  const fence = row.credentialFence;
  if (
    row.state !== "succeeded" ||
    !row.completedAt ||
    !row.headSha ||
    !/^[0-9a-f]{40}$/.test(row.headSha) ||
    !row.command ||
    !row.sendAttempts ||
    !row.dispatchInstanceId ||
    row.renewalCommand ||
    row.renewalRequestId ||
    !fence ||
    !("checkout" in fence) ||
    row.gitProvider !== pin.verifiedOwner.provider ||
    row.forgeRepoId !== pin.verifiedOwner.repositoryId ||
    row.repoUrl !== pin.savedUrl ||
    row.projectId !== pin.ref.projectId
  )
    return null;
  const body = { ...row.command };
  delete body.probeAuthority;
  const result = runtimeCommandBodySchema.safeParse(body);
  if (!result.success || result.data.type !== "GitPush") return null;
  const cmd = result.data;
  const exact = cmd.pinned;
  return cmd.pushId === row.id &&
    cmd.agentId === String(row.coordinatorAgentId) &&
    cmd.branch === row.branch &&
    cmd.prePushHookTimeoutSecs === row.timeoutSeconds &&
    (cmd.expectedRemoteHeadSha ?? null) === row.expectedRemoteHeadSha &&
    (cmd.mergeCheckBase ?? null) === row.mergeCheckBase &&
    cmd.repoUrl === pin.repoUrl &&
    cmd.gitToken &&
    gitOwnersMatch(cmd.verifiedOwner, pin.verifiedOwner) &&
    exact?.taskId === row.taskId &&
    exact.worktreePath === fence.checkout.worktreePath &&
    exact.expectedExecutionGeneration === fence.checkout.expectedExecutionGeneration &&
    exact.expectedSpawnIncarnationId === fence.checkout.expectedSpawnIncarnationId &&
    gitOwnersMatch(fence.checkout.verifiedOwner, pin.verifiedOwner) &&
    exact.sourceSha === fence.sourceSha &&
    (!exact.sourceSha || exact.sourceSha === row.headSha)
    ? row.headSha
    : null;
}

/** Called under task and agent locks before rotating the parked incarnation. */
export async function legacyValidatorResume(
  tx: Tx,
  task: typeof tasks.$inferSelect,
  agent: typeof agents.$inferSelect,
  runtimeId: string,
): Promise<AgentExecutionRepo | undefined | null> {
  const old = agent.executionRepo;
  if (
    old?.kind !== "git" ||
    old.readOnly ||
    (old.verifiedOwner && old.effectiveRepoUrl) ||
    !agent.worktreePath ||
    !agent.roleId ||
    !task.remoteId
  )
    return;
  const [role] = await tx
    .select({ validator: roles.isValidator })
    .from(roles)
    .where(
      and(eq(roles.id, agent.roleId), eq(roles.projectId, task.projectId), isNull(roles.deletedAt)),
    );
  if (!role?.validator) return;

  if (
    old.verifiedOwner !== undefined ||
    old.effectiveRepoUrl !== undefined ||
    old.legacyPark ||
    agent.source !== "runtime" ||
    agent.pid !== null ||
    !agent.turnIncarnationId ||
    agent.runtimeId !== runtimeId ||
    task.runtimeId !== runtimeId ||
    agent.taskId !== task.id ||
    agent.executionProjectId !== task.projectId ||
    old.projectId !== task.projectId ||
    agent.workspaceCleanedAt ||
    agent.workspaceCleanClaimId ||
    !agent.branchName ||
    agent.errorType === EXECUTION_REPO_INVALIDATED
  )
    return null;
  const pin = await readTaskExecutionRepository(tx, task);
  if (pin.kind !== "pinned" || pin.verifiedOwner.provider !== old.gitProvider) return null;
  // Remote insertion canonicalizes an explicit HTTPS default port. Keep the
  // literal execution URL for the volume while requiring the exact TLS route.
  try {
    if (
      (pin.savedUrl !== old.repoUrl && pin.savedUrl !== canonicalRepoUrl(old.repoUrl)) ||
      pin.repoUrl !== effectiveGitRepoUrl(old.repoUrl)
    )
      return null;
  } catch {
    return null;
  }
  const parent = agent.worktreePath.slice(0, agent.worktreePath.lastIndexOf("/") + 1);
  if (
    !parent.startsWith("/") ||
    !/\/worktrees\/[^/]+\/$/.test(parent) ||
    parent + String(agent.id) !== agent.worktreePath
  )
    return null;
  const siblings = await tx
    .select({ repo: agents.executionRepo })
    .from(agents)
    .where(
      and(
        eq(agents.runtimeId, runtimeId),
        ne(agents.id, agent.id),
        sql`starts_with(${agents.worktreePath}, ${parent})`,
      ),
    );
  for (const { repo } of siblings) {
    if (
      repo?.kind !== "git" ||
      repo.gitProvider !== old.gitProvider ||
      repo.projectId !== old.projectId
    )
      return null;
    // A v35 sibling has only its literal route. A matched sibling can carry
    // the canonical spelling while occupying the same registered bucket.
    if (repo.verifiedOwner === undefined && repo.effectiveRepoUrl === undefined) {
      if (repo.repoUrl !== old.repoUrl) return null;
    } else if (
      repo.effectiveRepoUrl !== pin.repoUrl ||
      !pinnedRepositoryMatchesSnapshot(pin, repo)
    ) {
      return null;
    }
  }
  const pushes = await tx
    .select()
    .from(gitPushRequests)
    .where(
      or(
        eq(gitPushRequests.taskId, task.id),
        and(
          eq(gitPushRequests.projectId, task.projectId),
          eq(gitPushRequests.forgeRepoId, pin.verifiedOwner.repositoryId),
          eq(gitPushRequests.state, "succeeded"),
        ),
      ),
    );
  let proven = task.codeTarget?.repository.forgeRepoId === pin.verifiedOwner.repositoryId;
  const heads = new Set<string>();
  for (const push of pushes) {
    if (
      push.taskId === task.id &&
      (push.projectId !== task.projectId ||
        (push.repoUrl !== old.repoUrl && push.repoUrl !== pin.savedUrl) ||
        push.gitProvider !== old.gitProvider ||
        (push.forgeRepoId !== null && push.forgeRepoId !== pin.verifiedOwner.repositoryId) ||
        (push.command?.verifiedOwner &&
          !gitOwnersMatch(push.command.verifiedOwner, pin.verifiedOwner)))
    )
      return null;
    const head = publishedHead(push, pin);
    if (head) {
      heads.add(head);
      if (push.taskId === task.id) proven = true;
    }
  }
  if (!proven) return null;
  const park = legacyParkSchema.safeParse({
    frozenRepoUrl: old.repoUrl,
    runtimeId,
    executionGeneration: agent.executionGeneration,
    spawnIncarnationId: agent.turnIncarnationId,
    worktreePath: agent.worktreePath,
    publishedHeads: [...heads].sort(),
  });
  if (!park.success) return null;
  return {
    ...old,
    effectiveRepoUrl: pin.repoUrl,
    verifiedOwner: pin.verifiedOwner,
    legacyPark: park.data,
  };
}

function assertStoredSelection(
  snapshot: AgentExecutionRepo,
  project: RepoProject,
  selection: TaskExecutionRepository,
  deliveryCode: "required" | "not_required",
): AgentExecutionTarget {
  switch (selection.kind) {
    case "pinned":
      if (!pinnedRepositoryMatchesSnapshot(selection, snapshot))
        throw new ExecutionRepoUnavailableError();
      return { snapshot, project, pinnedRepository: selection };
    case "scratch":
      if (snapshot.kind !== "scratch") throw new ExecutionRepoUnavailableError();
      return { snapshot, project };
    case "legacy":
      if (!snapshotMatchesProject(snapshot, project, deliveryCode))
        throw new ExecutionRepoUnavailableError();
      return { snapshot, project };
  }
}

function effectiveDelivery(task: TaskExecutionRepositoryInput) {
  return task.codeTarget === null ? task.deliveryCode : "required";
}

export async function resolveAgentSnapshotTarget(
  db: AppDbOrTx,
  task: TaskExecutionRepositoryInput,
  snapshot: AgentExecutionRepo,
  projectSnapshot?: RepoProject,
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
            .select({ project: projectRepoSelection(), facts: repositoryFactsSelection() })
            .from(projects)
            .where(eq(projects.id, task.projectId))
        )[0];
  if (!current) throw new ExecutionRepoUnavailableError("Agent execution project is unavailable");
  const { project, facts } = current;
  const selection = await readTaskExecutionRepository(db, task, project, facts);
  return assertStoredSelection(snapshot, project, selection, effectiveDelivery(task));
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
      project: projectRepoSelection(),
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
  project: RepoProject,
) {
  if (task.remoteId !== null || task.codeTarget !== null) return false;
  const selection = await readTaskExecutionRepository(db, task, project);
  return selection.kind === "scratch" || (selection.kind === "legacy" && !hasRepo(project));
}

/** Load an agent's immutable target and current credentials; never consult role edits. */
export async function resolveStoredAgentExecutionTarget(
  db: AppDb,
  agent: Pick<
    typeof agents.$inferSelect,
    "id" | "taskId" | "roleId" | "executionRepo" | "errorType" | "executionGeneration"
  >,
  projectSnapshot?: RepoProject,
): Promise<AgentExecutionTarget> {
  if (agent.errorType === EXECUTION_REPO_INVALIDATED) throw new ExecutionRepoUnavailableError();
  const [hostTask] = await db
    .select({ task: tasks, facts: repositoryFactsSelection() })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, agent.taskId))
    .limit(1);
  if (!hostTask) throw new ExecutionRepoUnavailableError("Agent task not found");
  const task = hostTask.task;
  const snapshot = agent.executionRepo;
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
    actor?: GitActor;
    fresh?: boolean;
    renew?: ExecutionFetchCredential;
    retained?: ExecutionFetchCredential;
  },
): Promise<GitConfigInput | null> {
  if (target.snapshot.kind === "scratch") return null;
  const { effectiveRepoUrl, verifiedOwner } = target.snapshot;
  if (!effectiveRepoUrl || !verifiedOwner) throw new ExecutionRepoUnavailableError();
  let repo: RepoConfig;
  let credentials: Pick<
    GitConfigInput,
    "gitToken" | "authScheme" | "expiresAt" | "coverageFence" | "remoteCredential"
  >;
  if (target.pinnedRepository) {
    const pinned = target.pinnedRepository;
    if (
      !pinnedRepositoryMatchesSnapshot(pinned, target.snapshot) ||
      (args.fresh && !args.renew) ||
      (args.renew && args.renew.witness.transportUrl !== effectiveRepoUrl) ||
      (args.retained && args.retained.witness.transportUrl !== effectiveRepoUrl)
    )
      throw new ExecutionRepoUnavailableError();
    await assertPinnedRepositoryReady(db, pinned);
    const credential = args.renew
      ? await renewExecutionFetchCredential(db, pinned, args.renew)
      : (args.retained ??
        (await prepareExecutionFetchCredential(db, pinned, args.actor, effectiveRepoUrl)));
    repo = {
      repoUrl: effectiveRepoUrl,
      gitProvider: verifiedOwner.provider,
      defaultBranch: pinned.baseBranch,
    };
    credentials = {
      gitToken: credential.envelope,
      authScheme: credential.authScheme,
      expiresAt: credential.expiresAt,
      remoteCredential: credential.witness,
    };
  } else {
    if (
      args.renew ||
      args.retained ||
      !snapshotMatchesProject(target.snapshot, target.project) ||
      taskRepositoryExecutionEnabled() ||
      (!target.project.connectionReady && (await projectHasRepositoryRows(db, target.project.id)))
    )
      throw new ExecutionRepoUnavailableError();
    repo = await requireReadyRepo(db, target.project);
    const credential = await resolveGitCredential(
      db,
      {
        projectId: target.project.id,
        op: "fetch",
        actor: args.actor ?? null,
        fresh: args.fresh,
      },
      () => {
        throw new ExecutionRepoUnavailableError();
      },
    );
    await verifyGitTransportOwner(db, {
      accountId: target.project.accountId,
      provider: verifiedOwner.provider,
      repoUrl: effectiveRepoUrl,
      forgeRepoId: verifiedOwner.repositoryId,
      credential,
    });
    credentials = {
      gitToken: credential.envelope,
      authScheme: credential.authScheme,
      coverageFence: credential.coverageFence,
      expiresAt: credential.expiresAt,
    };
  }
  return {
    repoUrl: effectiveRepoUrl,
    verifiedOwner,
    ...credentials,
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

type StopRow = typeof taskEffects.$inferSelect;
export function invalidationProgress(effect: Pick<StopRow, "result">) {
  return effect.result && "invalidation" in effect.result ? effect.result.invalidation : undefined;
}

/** Join the live address to the immutable stop before releasing the snapshot lock. */
export async function joinInvalidationWitness(
  tx: Tx,
  agent: typeof agents.$inferSelect,
  witness: { eventId: string; executionGeneration: number; worktreePath: string },
) {
  const stop = await latestInvalidationStopEffect(tx, agent);
  if (!stop || (stop.state !== "pending" && stop.state !== "leased")) return;
  const cleanup = invalidationCleanupPayload(stop.payload);
  const repo = purgeRepository(agent.executionRepo);
  if (
    !cleanup ||
    cleanup.repoUrl !== repo.repoUrl ||
    (repo.repoUrl !== null && !gitOwnersMatch(cleanup.verifiedOwner, repo.verifiedOwner)) ||
    !agent.turnIncarnationId ||
    agent.turnIncarnationId !== stop.spawnIncarnationId ||
    agent.runtimeId !== stop.runtimeId ||
    stop.target !== String(agent.id) ||
    (stop.executionGeneration !== agent.executionGeneration - 1 &&
      !(
        cleanup.reconciliationWitnessId && stop.executionGeneration === agent.executionGeneration
      )) ||
    (witness.executionGeneration !== stop.executionGeneration &&
      witness.executionGeneration !== agent.executionGeneration) ||
    (agent.worktreePath !== cleanup.worktreePath && agent.worktreePath !== witness.worktreePath)
  )
    return;
  const prior = invalidationProgress(stop)?.witness;
  if (
    prior ||
    (cleanup.worktreePath === witness.worktreePath &&
      stop.executionGeneration === witness.executionGeneration)
  )
    return;
  await storeInvalidationWitness(
    tx,
    stop.id,
    witness,
    invalidationProgress(stop)?.dispatchedWitnessId,
  );
}

async function storeInvalidationWitness(
  tx: AppDbOrTx,
  effectId: string,
  witness: { eventId: string; executionGeneration: number; worktreePath: string },
  dispatchedWitnessId?: string | null,
) {
  // Keep the predecessor's send version, never its acceptance for another address.
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- result evidence inside the ActiveAgents lifecycle transaction.
  await tx
    .update(taskEffects)
    .set({ result: { invalidation: { witness, dispatchedWitnessId } } })
    .where(
      and(
        eq(taskEffects.id, effectId),
        inArray(taskEffects.state, ["pending", "leased"]),
        sql`${taskEffects.result}->'invalidation'->'witness' IS NULL`,
      ),
    );
}

async function latestInvalidationStopEffect(
  db: AppDbOrTx,
  agent: Pick<typeof agents.$inferSelect, "id" | "taskId" | "executionGeneration">,
) {
  const rows = await db
    .select()
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, agent.taskId),
        eq(taskEffects.effectKind, "runtime_stop"),
        eq(taskEffects.agentId, String(agent.id)),
      ),
    )
    .orderBy(desc(taskEffects.createdAt), desc(taskEffects.id))
    .limit(32);
  return rows.find(
    (effect) =>
      invalidationCleanupPayload(effect.payload)?.supersedingExecutionGeneration ===
      agent.executionGeneration,
  );
}

/**
 * Resolve one ordered chain. Only a runtime snapshot can promote the fence
 * generation to a physical owner. Historical addresses authorize terminal
 * claims, but only the newest completed owner proves cleanup.
 */
export async function readInvalidatedSessionOwner(
  db: AppDbOrTx,
  agent: Pick<
    typeof agents.$inferSelect,
    "id" | "taskId" | "runtimeId" | "executionGeneration" | "turnIncarnationId" | "worktreePath"
  >,
) {
  if (agent.runtimeId === null || agent.turnIncarnationId === null) return null;
  const rows = await db
    .select()
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, agent.taskId),
        eq(taskEffects.effectKind, "runtime_stop"),
        eq(taskEffects.target, String(agent.id)),
        eq(taskEffects.agentId, String(agent.id)),
        eq(taskEffects.runtimeId, agent.runtimeId),
        eq(taskEffects.spawnIncarnationId, agent.turnIncarnationId),
        sql`${taskEffects.payload}->'executionInvalidationCleanup'->>'supersedingExecutionGeneration' = ${String(agent.executionGeneration)}`,
      ),
    )
    .orderBy(desc(taskEffects.createdAt), desc(taskEffects.id))
    .limit(33);
  if (rows.length === 33) return null;
  const chain = [];
  for (const effect of rows) {
    const cleanup = invalidationCleanupPayload(effect.payload);
    if (
      !cleanup?.purgeSession ||
      (effect.executionGeneration !== agent.executionGeneration - 1 &&
        !(
          cleanup.reconciliationWitnessId &&
          effect.executionGeneration === agent.executionGeneration
        ))
    )
      return null;
    const witness = invalidationProgress(effect)?.witness;
    if (
      witness &&
      witness.executionGeneration !== agent.executionGeneration &&
      witness.executionGeneration !== effect.executionGeneration
    )
      return null;
    const baseline = {
      agentId: agent.id,
      runtimeId: agent.runtimeId,
      executionGeneration: effect.executionGeneration,
      spawnIncarnationId: agent.turnIncarnationId,
      worktreePath: cleanup.worktreePath,
      repoUrl: cleanup.repoUrl,
      verifiedOwner: cleanup.verifiedOwner,
    };
    const owner = witness
      ? {
          ...baseline,
          executionGeneration: witness.executionGeneration,
          worktreePath: witness.worktreePath,
        }
      : baseline;
    chain.push({ effect, baseline, owner });
  }
  const head = chain[0];
  if (
    !head ||
    chain
      .slice(1)
      .some(
        ({ effect, owner }) =>
          effect.state === "pending" ||
          effect.state === "leased" ||
          owner.repoUrl !== head.owner.repoUrl ||
          ((owner.verifiedOwner ?? head.owner.verifiedOwner) &&
            !gitOwnersMatch(owner.verifiedOwner, head.owner.verifiedOwner)),
      )
  )
    return null;
  // Physical claims survive failed attempts. A successful removal of a shared
  // path covers its older claim, but cannot settle any other checkout.
  const unresolved = new Map<string, typeof head.owner>();
  for (const { effect, baseline, owner } of chain.toReversed()) {
    for (const address of [baseline, owner]) {
      if (!address.worktreePath) continue;
      if (effect.state === "succeeded") unresolved.delete(address.worktreePath);
      else unresolved.set(address.worktreePath, address);
    }
  }
  // Retention must freeze the exact address even when drift prevents dispatch.
  const projectionMatches =
    agent.worktreePath === "" || agent.worktreePath === head.owner.worktreePath;
  return {
    projectionMatches,
    supersedingExecutionGeneration: agent.executionGeneration,
    unresolved,
    settled: projectionMatches && unresolved.size === 0 && head.effect.state === "succeeded",
    owner: head.owner,
    effect: head.effect,
    addresses: chain.flatMap(({ baseline, owner }) => [baseline, owner]),
  };
}

async function armExecutionInvalidationReconciliationStop(
  db: AppDb,
  observed: typeof agents.$inferSelect,
  witness: ExecutionInvalidationLiveWitness,
  authority: SessionAuthority,
): Promise<{ kind: "effect"; id: string } | { kind: "baseline_missing" } | null> {
  if (witness.worktreePath.length === 0) return null;
  const witnessHash = hashTaskStatePayload(witness);
  const commandId = `execution-invalidation-reconcile:${String(observed.id)}:${witnessHash}`;
  const armed = await authority.runFenced(db, async (tx) => {
    const [current] = await tx
      .select()
      .from(agents)
      .where(and(eq(agents.id, observed.id), eq(agents.taskId, observed.taskId)))
      .limit(1)
      .for("update");
    if (
      current?.runtimeId !== witness.runtimeId ||
      current.runtimeId !== authority.runtimeId ||
      current.executionGeneration !== observed.executionGeneration ||
      current.errorType !== EXECUTION_REPO_INVALIDATED ||
      current.turnIncarnationId !== witness.spawnIncarnationId
    ) {
      return null;
    }

    const priorEffects = await tx
      .select()
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.taskId, current.taskId),
          eq(taskEffects.effectKind, "runtime_stop"),
          eq(taskEffects.agentId, String(current.id)),
        ),
      )
      .orderBy(desc(taskEffects.createdAt), desc(taskEffects.id))
      .limit(64);
    const [witnessEvent] = await tx
      .select({ id: events.id, createdAt: events.createdAt })
      .from(events)
      .where(
        and(
          eq(events.taskId, current.taskId),
          eq(events.agentId, current.id),
          eq(events.eventType, "AgentLifecycleReconciled"),
          eq(events.dedupeKey, witness.snapshotDedupeKey),
        ),
      )
      .limit(1);
    if (!witnessEvent) return null;
    const invalidationEffects = priorEffects.filter(
      (effect) => invalidationCleanupPayload(effect.payload) !== null,
    );
    if (invalidationEffects.length === 0) return { kind: "baseline_missing" as const };
    const exactWitnessEffect = priorEffects.find((effect) => {
      const cleanup = invalidationCleanupPayload(effect.payload);
      return (
        (cleanup?.reconciliationWitnessId === witness.reconciliationId ||
          invalidationProgress(effect)?.witness?.eventId === witnessEvent.id) &&
        effect.runtimeId === witness.runtimeId &&
        (invalidationProgress(effect)?.witness?.executionGeneration ??
          effect.executionGeneration) === witness.executionGeneration &&
        effect.spawnIncarnationId === witness.spawnIncarnationId
      );
    });
    if (exactWitnessEffect) {
      return {
        kind: "effect" as const,
        effectId: exactWitnessEffect.id,
        transition: null,
      };
    }

    // A process may report either the generation invalidation superseded or
    // the still-fenced row generation from a spawn that raced the fence. No
    // other generation/incarnation can authorize destructive reconciliation.
    const witnessOwnsFencedExecution =
      witness.executionGeneration === current.executionGeneration ||
      priorEffects.some((effect) => {
        const cleanup = invalidationCleanupPayload(effect.payload);
        return (
          cleanup?.supersedingExecutionGeneration === current.executionGeneration &&
          effect.runtimeId === witness.runtimeId &&
          (invalidationProgress(effect)?.witness?.executionGeneration ??
            effect.executionGeneration) === witness.executionGeneration &&
          effect.spawnIncarnationId === witness.spawnIncarnationId
        );
      });
    if (!witnessOwnsFencedExecution) return null;

    // The outbox lease is the only cleanup owner. A later authoritative
    // witness may replace succeeded, dead, or ambiguous evidence, but it must
    // not arm beside an attempt which can still be claimed or is already held.
    const active = priorEffects.find(
      (effect) =>
        invalidationCleanupPayload(effect.payload) !== null &&
        (effect.state === "pending" || effect.state === "leased"),
    );
    if (active) return { kind: "effect" as const, effectId: active.id, transition: null };

    // A snapshot reconciler can commit its witness and then wait behind a
    // concurrent sweep. If that sweep settles the exact incarnation after the
    // witness was recorded, this witness is stale with respect to the cleanup
    // and cannot authorize another send.
    const settledAfterWitness = priorEffects.find((effect) => {
      const cleanup = invalidationCleanupPayload(effect.payload);
      return (
        cleanup !== null &&
        effect.runtimeId === witness.runtimeId &&
        (invalidationProgress(effect)?.witness?.executionGeneration ??
          effect.executionGeneration) === witness.executionGeneration &&
        effect.spawnIncarnationId === witness.spawnIncarnationId &&
        (invalidationProgress(effect)?.witness?.worktreePath ?? cleanup.worktreePath) ===
          witness.worktreePath &&
        effect.state !== "pending" &&
        effect.state !== "leased" &&
        effect.updatedAt.getTime() >= witnessEvent.createdAt.getTime()
      );
    });
    if (settledAfterWitness) {
      return {
        kind: "effect" as const,
        effectId: settledAfterWitness.id,
        transition: null,
      };
    }

    const chain = await readInvalidatedSessionOwner(tx, current);
    const repo = purgeRepository(current.executionRepo);
    if (
      !chain ||
      chain.owner.repoUrl !== repo.repoUrl ||
      (repo.repoUrl !== null && !gitOwnersMatch(chain.owner.verifiedOwner, repo.verifiedOwner))
    )
      return null;
    const outstanding = [...chain.unresolved.values()].filter(
      (address) => address.worktreePath !== witness.worktreePath,
    );
    // One stop can cover the witnessed checkout and one independent baseline.
    // More addresses or conflicting paths for one execution require intervention.
    const [baseline] = outstanding;
    if (
      outstanding.length > 1 ||
      (baseline &&
        (baseline.executionGeneration !== current.executionGeneration - 1 ||
          witness.executionGeneration !== current.executionGeneration))
    )
      return null;

    const cleanup: ExecutionInvalidationCleanup = {
      supersedingExecutionGeneration: current.executionGeneration,
      worktreePath: baseline?.worktreePath ?? witness.worktreePath,
      ...repo,
      purgeSession: true,
      reconciliationWitnessId: witness.reconciliationId,
    };
    const mutationInput = {
      ownerMutations: [
        {
          ownerKind: "agent" as const,
          ownerId: current.id,
          expected: {
            runtimeId: current.runtimeId,
            executionGeneration: current.executionGeneration,
            turnIncarnationId: current.turnIncarnationId,
            errorType: current.errorType,
            retryNotBefore: current.retryNotBefore,
            retryReason: current.retryReason,
            worktreePath: current.worktreePath,
          },
          changes: {
            runtimeId: current.runtimeId,
            executionGeneration: current.executionGeneration,
            turnIncarnationId: current.turnIncarnationId,
            errorType: EXECUTION_REPO_INVALIDATED,
            // The invalidation fence takes the row over permanently, so any
            // armed retry is dead: the resume pass would re-select this agent
            // every tick and be refused by the runtime-capacity guard every
            // time. Cleared in the same transaction that writes the marker.
            retryNotBefore: null,
            retryReason: null,
            worktreePath: witness.worktreePath,
          },
        },
      ],
      effects: [
        {
          kind: "runtime_stop" as const,
          target: String(current.id),
          payload: {
            reason: "execution scope invalidation reconciliation",
            executionInvalidationCleanup: cleanup,
          },
          runtimeOwner: {
            runtimeId: witness.runtimeId,
            agentId: String(current.id),
            executionGeneration: baseline?.executionGeneration ?? witness.executionGeneration,
            spawnIncarnationId: witness.spawnIncarnationId,
          },
        },
      ],
    };
    const transition = await mutateTaskPresentationInTransaction(
      tx,
      {
        taskId: current.taskId,
        commandId,
        kind: "recompute_projections",
        ingress: "active_agents_reconcile",
        payloadHash: hashTaskStatePayload(mutationInput),
      },
      serializeProjectionMutationInput(mutationInput),
    );
    if (!transition.replayed && current.retryNotBefore !== null)
      await requestTaskDispatch(tx, current.taskId);
    const [effect] = await tx
      .select({ id: taskEffects.id })
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.originKey, transition.originKey),
          eq(taskEffects.effectKind, "runtime_stop"),
          eq(taskEffects.target, String(current.id)),
        ),
      )
      .limit(1);
    if (effect && baseline && !transition.replayed) {
      await storeInvalidationWitness(tx, effect.id, {
        eventId: witnessEvent.id,
        executionGeneration: witness.executionGeneration,
        worktreePath: witness.worktreePath,
      });
    }
    return effect ? { kind: "effect" as const, effectId: effect.id, transition } : null;
  });
  if (!armed) return null;
  if (armed.kind === "baseline_missing") return armed;
  if (armed.transition && !armed.transition.replayed) {
    await publishCommittedTaskMutationWithoutPreImage(db, {
      taskId: armed.transition.taskId,
      signals: [{ tag: "agentChanged" }, { tag: "taskChanged" }],
    });
  }
  return { kind: "effect", id: armed.effectId };
}

async function armExecutionInvalidationStop(
  db: AppDb,
  agent: typeof agents.$inferSelect,
  authority?: SessionAuthority,
  admission?: (tx: Tx) => Promise<void>,
): Promise<string | null> {
  if (agent.errorType === EXECUTION_REPO_INVALIDATED) {
    const existing = await latestInvalidationStopEffect(db, agent);
    if (existing) return existing.id;
    // The superseding row cannot reconstruct a missing original effect.
    return null;
  }

  const now = new Date();
  const runningMs =
    agent.state === "working" && agent.runningSince !== null
      ? agent.runningMs + Math.max(0, now.getTime() - agent.runningSince.getTime())
      : agent.runningMs;
  const supersedingExecutionGeneration = agent.executionGeneration + 1;
  const cleanup: ExecutionInvalidationCleanup = {
    supersedingExecutionGeneration,
    worktreePath: agent.worktreePath,
    ...purgeRepository(agent.executionRepo),
    purgeSession: true,
  };
  const effects =
    agent.runtimeId !== null && agent.turnIncarnationId !== null
      ? [
          {
            kind: "runtime_stop" as const,
            target: String(agent.id),
            payload: {
              reason: "execution scope invalidated",
              executionInvalidationCleanup: cleanup,
            },
            runtimeOwner: {
              runtimeId: agent.runtimeId,
              agentId: String(agent.id),
              executionGeneration: agent.executionGeneration,
              spawnIncarnationId: agent.turnIncarnationId,
            },
          },
        ]
      : [];
  const commandId = `execution-invalidation:${String(agent.id)}:${String(agent.executionGeneration)}:${agent.turnIncarnationId ?? "legacy"}`;
  const mutationInput = {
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
          retryNotBefore: agent.retryNotBefore,
          retryReason: agent.retryReason,
          intentionalStopAt: agent.intentionalStopAt,
          stopReason: agent.stopReason,
          stoppedAt: agent.stoppedAt,
          runningMs: agent.runningMs,
          runningSince: agent.runningSince,
        },
        changes: {
          runtimeId: agent.runtimeId,
          executionGeneration: supersedingExecutionGeneration,
          turnIncarnationId: agent.turnIncarnationId,
          state: "errored" as const,
          pid: null,
          errorType: EXECUTION_REPO_INVALIDATED,
          // Same reason as the fence above: a permanent takeover leaves nothing
          // for the retry pass to resume.
          retryNotBefore: null,
          retryReason: null,
          intentionalStopAt: now,
          stopReason: EXECUTION_REPO_INVALIDATED,
          stoppedAt: now,
          runningMs,
          runningSince: null,
        },
      },
    ],
    effects,
  };
  let transition;
  let event;
  try {
    const command = {
      taskId: agent.taskId,
      commandId,
      kind: "recompute_projections" as const,
      ingress: "effect_callback" as const,
      payloadHash: hashTaskStatePayload(mutationInput),
    };
    const serialized = serializeProjectionMutationInput(mutationInput);
    // Tell a Slack thread its coordinator lost the repository underneath it.
    // The task stays `running`, so no terminal notice fires and the 👀 on the
    // human's message keeps claiming work is happening. `transition.replayed`
    // plus the `expected.state` CAS above are the edge: only the writer that
    // actually flipped the row arms this, and a replay of the same command does
    // not.
    //
    // Armed INSIDE the transaction that flips the row, on both paths. Arming
    // after the commit loses the notice for good if anything between the two
    // throws: every retry then sees `replayed === true` and arms nothing, and
    // the failure mode is silence, which nobody reports.
    //
    const armErrorNotice = async (tx: AppDbOrTx, replayed: boolean): Promise<void> => {
      if (!replayed && agent.retryNotBefore !== null) await requestTaskDispatch(tx, agent.taskId);
      if (replayed || agent.state === "errored") return;
      await armAgentAttentionNotice(tx, {
        taskId: agent.taskId,
        agentId: agent.id,
        errorType: EXECUTION_REPO_INVALIDATED,
        now,
      });
    };
    if (authority) {
      const fenced = await db.transaction(async (tx) => {
        await authority.assertHeld(tx);
        const result = await mutateTaskPresentationInTransaction(tx, command, serialized);
        const inserted = result.replayed
          ? undefined
          : await insertTaskEventRow(tx, {
              taskId: agent.taskId,
              agentId: agent.id,
              eventType: "AgentStateChanged",
              source: "system",
              payload: {
                type: "AgentStateChanged",
                agentId: String(agent.id),
                executionGeneration: supersedingExecutionGeneration,
                state: {
                  newState: "errored",
                  errorType: EXECUTION_REPO_INVALIDATED,
                },
              },
            });
        await armErrorNotice(tx, result.replayed);
        return { transition: result, event: inserted };
      });
      transition = fenced.transition;
      event = fenced.event;
      if (!transition.replayed) {
        await publishCommittedTaskMutationWithoutPreImage(db, {
          taskId: transition.taskId,
          signals: [{ tag: "agentChanged" }, { tag: "taskChanged" }],
        });
      }
    } else {
      // `mutateTaskPresentation` owns its own transaction, so the notice
      // could only be armed after its commit. Its in-transaction twin is the
      // seam the fenced path above already uses; `withDbRetry` keeps the
      // serialization-failure retry it would otherwise give up, and the
      // duplicate-command case lands in the `catch` below, which re-reads the
      // agent and returns the invalidation stop effect the winner recorded.
      transition = await withDbRetry(() =>
        db.transaction(async (tx) => {
          await admission?.(tx);
          const result = await mutateTaskPresentationInTransaction(tx, command, serialized);
          await armErrorNotice(tx, result.replayed);
          await admission?.(tx);
          return result;
        }),
      );
    }
  } catch (error) {
    const [current] = await db.select().from(agents).where(eq(agents.id, agent.id)).limit(1);
    if (current?.errorType === EXECUTION_REPO_INVALIDATED) {
      return (await latestInvalidationStopEffect(db, current))?.id ?? null;
    }
    throw error;
  }

  if (!transition.replayed && !event) {
    event = await insertTaskEventRow(db, {
      taskId: agent.taskId,
      agentId: agent.id,
      eventType: "AgentStateChanged",
      source: "system",
      payload: {
        type: "AgentStateChanged",
        agentId: String(agent.id),
        executionGeneration: supersedingExecutionGeneration,
        state: { newState: "errored", errorType: EXECUTION_REPO_INVALIDATED },
      },
    });
  }
  if (event) await publishInsertedTaskEvent(db, event);
  if (effects.length === 0) return null;
  const [effect] = await db
    .select({ id: taskEffects.id })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.originKey, transition.originKey),
        eq(taskEffects.effectKind, "runtime_stop"),
        eq(taskEffects.target, String(agent.id)),
      ),
    )
    .limit(1);
  return effect?.id ?? null;
}

export type ExecutionInvalidationTeardownStatus = "succeeded" | "retryable" | "manual";

/** Browser Start may drive only the cleanup of its admitted execution. */
export async function invalidatedStartCleanup(db: AppDbOrTx, agent: typeof agents.$inferSelect) {
  const resolved = await readInvalidatedSessionOwner(db, agent);
  if (!resolved?.projectionMatches || (resolved.effect.state === "succeeded" && !resolved.settled))
    return null;
  const { effect: stop, owner } = resolved;
  const repo = purgeRepository(agent.executionRepo);
  if (
    owner.repoUrl !== repo.repoUrl ||
    (repo.repoUrl !== null && !gitOwnersMatch(owner.verifiedOwner, repo.verifiedOwner))
  )
    return null;
  return stop;
}

export async function driveInvalidatedStartCleanup(db: AppDb, agent: typeof agents.$inferSelect) {
  const stop = await invalidatedStartCleanup(db, agent);
  if (stop?.state === "pending") await retryInvalidationStop(db, agent.taskId, stop.id);
}

/** Run one bounded pass of the exact durable teardown captured by invalidation. */
export async function ensureExecutionInvalidationTeardown(
  db: AppDb,
  agent: typeof agents.$inferSelect,
  reconciliation?: {
    witness: ExecutionInvalidationLiveWitness;
    authority: SessionAuthority;
  },
  admission?: (tx: Tx) => Promise<void>,
  workspaceDeletion?: import("./workspace-deletion").InvalidationOwner,
): Promise<ExecutionInvalidationTeardownStatus> {
  let effect;
  if (reconciliation) {
    const armed = await armExecutionInvalidationReconciliationStop(
      db,
      agent,
      reconciliation.witness,
      reconciliation.authority,
    );
    if (armed?.kind === "effect") {
      [effect] = await db.select().from(taskEffects).where(eq(taskEffects.id, armed.id)).limit(1);
    } else if (armed?.kind === "baseline_missing") {
      const baselineId = await armExecutionInvalidationStop(db, agent, reconciliation.authority);
      if (baselineId !== null) {
        [effect] = await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.id, baselineId))
          .limit(1);
      }
    }
  } else {
    effect = await latestInvalidationStopEffect(db, agent);
  }
  if (!effect) {
    if (reconciliation) return "manual";
    const armedId = await armExecutionInvalidationStop(db, agent, undefined, admission);
    if (armedId !== null) {
      [effect] = await db.select().from(taskEffects).where(eq(taskEffects.id, armedId)).limit(1);
    }
  }
  if (!effect) return "manual";
  if (effect.state === "succeeded") return "succeeded";
  if (effect.state === "ambiguous" || effect.state === "dead") return "manual";
  if (effect.state === "leased") return "retryable";
  await retryInvalidationStop(db, agent.taskId, effect.id, admission, workspaceDeletion);
  const [settled] = await db
    .select({ state: taskEffects.state })
    .from(taskEffects)
    .where(eq(taskEffects.id, effect.id))
    .limit(1);
  if (settled?.state === "succeeded") {
    const joined = invalidationProgress(effect)?.witness;
    if (
      joined &&
      reconciliation &&
      joined.worktreePath === reconciliation.witness.worktreePath &&
      joined.executionGeneration === reconciliation.witness.executionGeneration
    )
      return "succeeded";
    const cleanup = invalidationCleanupPayload(effect.payload);
    if (
      reconciliation &&
      (cleanup?.worktreePath !== reconciliation.witness.worktreePath ||
        effect.runtimeId !== reconciliation.witness.runtimeId ||
        effect.executionGeneration !== reconciliation.witness.executionGeneration ||
        effect.spawnIncarnationId !== reconciliation.witness.spawnIncarnationId)
    ) {
      // The baseline retains its captured path. The snapshot owns separate cleanup for its path.
      return ensureExecutionInvalidationTeardown(db, agent, reconciliation);
    }
    return "succeeded";
  }
  if (settled?.state === "pending" || settled?.state === "leased") return "retryable";
  return "manual";
}

async function retryInvalidationStop(
  db: AppDb,
  taskId: string,
  effectId: string,
  admission?: (tx: Tx) => Promise<void>,
  workspaceDeletion?: import("./workspace-deletion").InvalidationOwner,
) {
  // An explicit Start or ActiveAgents reconnect is fresh evidence that the
  // runtime may now accept the exact persisted effect. Do not leave that
  // recovery behind the backoff written by an earlier disconnected attempt.
  // The pending-state predicate keeps concurrent callers from disturbing an
  // active lease; the outbox lease remains the sole dispatch owner.
  const rearmBoundary = productionTaskEntityMutationBoundary(db);
  await rearmBoundary.settle(
    db.transaction(async (tx) => {
      await admission?.(tx);
      return rearmBoundary.mutateInTransaction(tx, taskId, async (ownerTx) => {
        await rearmEffect(ownerTx, effectId, {
          clearRetryGate: true,
          predicate: eq(taskEffects.state, "pending"),
        });
        // Only the backoff clock moves; no entity field or slice reads it.
        return { value: undefined, sources: [] };
      });
    }),
    [taskId],
  );
  await runEffectSweep(db, {
    workspaceDeletion,
    kinds: NORMAL_RUNTIME_EFFECT_KINDS,
    effectIds: [effectId],
    limit: 1,
  });
}

/**
 * The single admission gate for replacing an execution whose repository is no
 * longer valid. The fence stays visible while its durable runtime_stop effect
 * stops the exact old incarnation, removes its worktree, purges its provider
 * session, and clears the matching database projection. Callers may only claim
 * or spawn the replacement after this returns.
 *
 * `agent` may predate the invalidation write. In that case the gate first arms
 * the canonical fence and effect. A concurrent caller which already crossed
 * the gate advances the generation, so this invocation fails as superseded
 * rather than treating the replacement as another respawn candidate.
 */
export async function requireExecutionInvalidationTeardown(
  db: AppDb,
  agent: typeof agents.$inferSelect,
): Promise<typeof agents.$inferSelect> {
  const expectedGeneration =
    agent.errorType === EXECUTION_REPO_INVALIDATED
      ? agent.executionGeneration
      : agent.executionGeneration + 1;
  const teardown = await ensureExecutionInvalidationTeardown(db, agent);
  if (teardown === "retryable") {
    throw new ExecutionRepoUnavailableError(
      "The previous agent execution is still being stopped; reconnect its runtime and retry Start",
    );
  }
  if (teardown === "manual") {
    const location = agent.worktreePath ? ` at ${agent.worktreePath}` : "";
    throw new ExecutionTeardownManualError(
      `The previous agent execution could not be cleaned up with exact incarnation authority. Stop agent ${String(agent.id)}, remove its worktree${location}, and purge its provider session manually before retrying Start`,
    );
  }

  const [current] = await db.select().from(agents).where(eq(agents.id, agent.id)).limit(1);
  if (current === undefined) {
    throw new ExecutionRepoUnavailableError(
      "The invalidated agent execution was already superseded; retry against the current agent state",
    );
  }
  if (
    current.executionGeneration !== expectedGeneration ||
    current.errorType !== EXECUTION_REPO_INVALIDATED
  ) {
    throw new ExecutionRepoUnavailableError(
      "The invalidated agent execution was already superseded; retry against the current agent state",
    );
  }
  if (
    current.worktreePath !== "" ||
    current.sessionId !== null ||
    current.promptSnapshot !== null ||
    current.promptSnapshotFingerprint !== null
  ) {
    throw new ExecutionRepoUnavailableError(
      `The previous agent execution cleanup did not reconcile its worktree and session projection. Remove the worktree for agent ${String(agent.id)} and purge its provider session manually before retrying Start`,
    );
  }
  return current;
}

/** Stop and fence every agent whose immutable target matches the invalidated identity. */
export async function invalidateAgentExecutionTargets(
  db: AppDb,
  input: { executionProjectId: string; hostProjectId?: string; scalarDeletion?: true },
): Promise<void> {
  const conditions = [
    eq(agents.executionProjectId, input.executionProjectId),
    isNull(taskStates.outcome),
  ];
  if (input.hostProjectId) conditions.push(eq(tasks.projectId, input.hostProjectId));
  const rows = await db
    .select({ agent: agents })
    .from(agents)
    .innerJoin(tasks, eq(tasks.id, agents.taskId))
    .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .where(and(...conditions));
  for (const { agent } of rows) {
    const effectId = await armExecutionInvalidationStop(db, agent);
    if (effectId !== null && agent.runtimeId !== null && authorityForRuntime(agent.runtimeId)) {
      const [current] = await db.select().from(agents).where(eq(agents.id, agent.id)).limit(1);
      if (current)
        await ensureExecutionInvalidationTeardown(
          db,
          current,
          undefined,
          undefined,
          input.scalarDeletion ? { scalarProjectId: input.executionProjectId } : undefined,
        );
    }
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
    worktreePath?: string;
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
      project: projectRepoSelection(),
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
      if (error instanceof TaskRepositoryExecutionHeld) return "stale";
      if (
        !(
          error instanceof ExecutionRepoUnavailableError ||
          error instanceof TaskRepositoryUnavailable
        )
      )
        throw error;
    }
  }

  // This verifier cannot compensate a replacement generation or incarnation.
  const [ownedSpawn] = await db
    .select()
    .from(agents)
    .where(
      and(
        eq(agents.id, input.agentId),
        eq(agents.executionGeneration, input.generation),
        eq(agents.runtimeId, input.runtimeId),
        current.turnIncarnationId === null
          ? isNull(agents.turnIncarnationId)
          : eq(agents.turnIncarnationId, current.turnIncarnationId),
      ),
    )
    .limit(1);
  if (ownedSpawn) {
    const effectId = await armExecutionInvalidationStop(db, ownedSpawn, input.authority);
    if (effectId !== null && authorityForRuntime(input.runtimeId)) {
      const [fenced] = await db.select().from(agents).where(eq(agents.id, input.agentId)).limit(1);
      if (fenced) await ensureExecutionInvalidationTeardown(db, fenced);
    }
  }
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
