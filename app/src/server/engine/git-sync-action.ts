import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { ulid } from "ulid";
import { TRPCError } from "@trpc/server";
import { normalizeBranchName } from "@/lib/git-ref";
import type { AppDb } from "@/server/db/client";
import { isRetiredAgent } from "@/server/db/lifecycle";
import { LOCK_TIMEOUT_CONTENTION_RETRY, withDbRetry } from "@/server/db/retry";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { agents, events, projects, tasks } from "@/server/db/schema";
import { taskVisibleToUserSql } from "@/server/db/task-visibility";
import { EXECUTION_REPO_INVALIDATED, executionRepoIsReadOnly } from "./agent-execution-repo";
import { RepoRequiredError, requireRepo } from "./repo";
import { ADVISORY_WRITE_REFUSAL } from "./push";
import { lockProjectRow } from "./project-row-lock";
import { getCoordinatorAgentForTask } from "./coordinator";
import { checkSelectedBaseBranch, lockRuntimeReachabilityForProject } from "./runtime-pinning";
import {
  armCommitArtifactReconcileForBaseChange,
  rearmPartialCommitArtifactReconcilesInTransaction,
} from "@/server/task-state/effects/commit-artifact-reconcile";
import { commitOptionalTaskCardMutation } from "@/server/task-state/card-publication";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import {
  readTaskExecutionRepository,
  taskRepositoryIdentity,
  pinnedRepositoryMatchesSnapshot,
  TaskRepositoryExecutionHeld,
  TaskRepositoryUnavailable,
} from "@/server/git/task-repository";
import { assertBranchRules } from "@/server/git/branch-rules";
import {
  assertExecutionCredentialFences,
  lockExecutionCredentialCoverage,
  prepareExecutionFetchCredential,
} from "@/server/git/remote-credentials";
import { CoverageChangedError } from "@/server/git/coverage-changed-error";
import {
  GitProviderError,
  GithubAppTokenRefusedError,
  ProjectRepositoryMismatchError,
} from "@/server/git/errors";
import { resolveGitCredential, type GitActor } from "@/server/git/credentials";
import { isRepoNotReadyError } from "@/server/git/repo-not-ready";
import {
  executionGitRepository,
  sameVerifiedGitRepository,
} from "@/server/git/verified-repository-owner";
import { defineDispatchOwnerPolicy } from "@/server/runtime/dispatch-policy";
import { CommandAckRejectedError } from "@/server/runtime/commands";
import { fetchRepoResultSchema } from "@/server/runtime/protocol";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { RepoRuntimeTargetError, resolveRepoRuntimeTarget } from "./repo-runtime";
import { sendPinnedTaskFetchRepo, sendTaskFetchRepo } from "./repo-fetch";
import { insertTaskEventRowIfAbsent, publishInsertedTaskEvent } from "./events";
import { insertChatFailureEvent } from "./chat-failure-events";
import {
  forgeFailureDetail,
  forgeFailureReason,
  providerErrorCause,
  publicFailureReason,
  type PublicFailureCause,
} from "./chat-failure-copy";
import { insertPendingAgentInput } from "./pending-input-insert";
import { dispatchQueuedInputAfterCommit } from "./spawn-repair";
import { formatBrowserGitSyncInstruction } from "./messages";
import { recordHumanTaskAction } from "./task-participants";
import { resetCounterForUserActionInTransaction } from "./system-input-counter";

type Task = typeof tasks.$inferSelect;
type Project = typeof projects.$inferSelect;
type Coordinator = typeof agents.$inferSelect;

function taskIdentity(task: Task) {
  return hashTaskStatePayload({
    projectId: task.projectId,
    kind: task.kind,
    runtimeId: task.runtimeId,
    remoteId: task.remoteId,
    baseBranch: task.baseBranch,
    codeTarget: task.codeTarget,
    codeTargetEpoch: task.codeTargetEpoch,
    deliveryCode: task.deliveryCode,
    goalTaskId: task.goalTaskId,
    parentTaskId: task.parentTaskId,
    workflowId: task.workflowId,
  });
}

function coordinatorIdentity(agent: Coordinator) {
  return hashTaskStatePayload({
    id: agent.id,
    runtimeId: agent.runtimeId,
    executionProjectId: agent.executionProjectId,
    executionRepo: agent.executionRepo,
    worktreePath: agent.worktreePath,
    generation: agent.executionGeneration,
    incarnation: agent.turnIncarnationId,
    branch: agent.branchName,
    invalidated: agent.errorType === EXECUTION_REPO_INVALIDATED,
  });
}

function legacyProjectIdentity(project: Project) {
  return hashTaskStatePayload({
    repoUrl: project.repoUrl,
    defaultBranch: project.defaultBranch,
    gitProvider: project.gitProvider,
    forgeRepoId: project.forgeRepoId,
  });
}

const ownerWitnessSchema = z.strictObject({
  taskId: z.string(),
  projectId: z.string(),
  taskIdentity: z.string(),
  agentId: z.number().int(),
  coordinatorIdentity: z.string(),
  repositoryIdentity: z.string(),
  consumedDefault: z.string().optional(),
  legacyProjectIdentity: z.string().nullable(),
  userId: z.string().nullable(),
});
type OwnerWitness = z.infer<typeof ownerWitnessSchema>;

async function readLockedOwner(tx: AppDbOrTx, witness: OwnerWitness, updateAgent: boolean) {
  const [project] = await tx.select().from(projects).where(eq(projects.id, witness.projectId));
  const [task] = await tx
    .select()
    .from(tasks)
    .where(
      and(
        eq(tasks.id, witness.taskId),
        witness.userId === null ? undefined : taskVisibleToUserSql(witness.userId),
      ),
    );
  if (
    !project ||
    !task ||
    taskIdentity(task) !== witness.taskIdentity ||
    (witness.legacyProjectIdentity !== null &&
      legacyProjectIdentity(project) !== witness.legacyProjectIdentity)
  )
    throw new ProjectRepositoryMismatchError();
  const selected = await readTaskExecutionRepository(tx, task, project).catch((error) => {
    if (error instanceof TaskRepositoryUnavailable || error instanceof TaskRepositoryExecutionHeld)
      throw new ProjectRepositoryMismatchError();
    throw error;
  });
  if (
    hashTaskStatePayload(taskRepositoryIdentity(selected)) !== witness.repositoryIdentity ||
    (witness.consumedDefault !== undefined &&
      (selected.kind !== "pinned" || selected.remoteDefaultBranch !== witness.consumedDefault))
  )
    throw new ProjectRepositoryMismatchError();
  const [coord] = await tx
    .select()
    .from(agents)
    .where(
      and(
        eq(agents.id, witness.agentId),
        eq(agents.taskId, task.id),
        eq(agents.wireName, "coordinator"),
      ),
    )
    .for(updateAgent ? "update" : "share");
  if (!coord || coordinatorIdentity(coord) !== witness.coordinatorIdentity)
    throw new ProjectRepositoryMismatchError();
  return { task, coord };
}

const gitSyncOwnerPolicy = defineDispatchOwnerPolicy(
  "git-sync-owner",
  ownerWitnessSchema,
  async (tx, witness) => {
    await readLockedOwner(tx, witness, false);
  },
);

function conflict(cause?: Error) {
  return new TRPCError({
    code: "CONFLICT",
    message: "Task base branch or checkout changed; reload and retry",
    cause,
  });
}

function precondition(message: string, cause?: Error) {
  return new TRPCError({ code: "PRECONDITION_FAILED", message, cause });
}

async function prepare(
  db: AppDb,
  project: Project,
  task: Task,
  userId: string | null,
  requestId: string,
) {
  const coord = await getCoordinatorAgentForTask(db, task.id);
  if (!coord) throw new TRPCError({ code: "NOT_FOUND", message: "No coordinator for this task" });
  if (executionRepoIsReadOnly(coord)) throw precondition(ADVISORY_WRITE_REFUSAL);
  const selected = await readTaskExecutionRepository(db, task, project);
  if (selected.kind === "scratch") throw precondition("This task has no Git repository.");
  let legacyDefault: string | null = null;
  if (selected.kind === "legacy") {
    try {
      legacyDefault = requireRepo(project).defaultBranch;
    } catch (error) {
      if (error instanceof RepoRequiredError) throw precondition(error.message, error);
      throw error;
    }
  }
  const repository = executionGitRepository(coord.executionRepo);
  if (
    !repository ||
    coord.executionRepo?.projectId !== project.id ||
    coord.errorType === EXECUTION_REPO_INVALIDATED ||
    (selected.kind === "pinned" && !pinnedRepositoryMatchesSnapshot(selected, coord.executionRepo))
  )
    throw precondition("The coordinator no longer owns the selected repository checkout.");

  const witness: OwnerWitness = {
    taskId: task.id,
    projectId: project.id,
    agentId: coord.id,
    taskIdentity: taskIdentity(task),
    coordinatorIdentity: coordinatorIdentity(coord),
    repositoryIdentity: hashTaskStatePayload(taskRepositoryIdentity(selected)),
    userId,
    legacyProjectIdentity: selected.kind === "legacy" ? legacyProjectIdentity(project) : null,
  };
  const resolution = await resolveRepoRuntimeTarget(db, task, coord);
  if (resolution.outcome !== "available") {
    if (resolution.outcome === "unreachable")
      throw new TRPCError({ code: "FORBIDDEN", message: resolution.reason });
    await recordFetchNotice(db, { witness }, requestId, "fetch", "runtime_unavailable");
    throw precondition(resolution.reason);
  }
  if (coord.runtimeId !== resolution.target.runtimeId)
    throw precondition("The coordinator checkout is not on the repository runtime.");
  return { selected, legacyDefault, repository, runtime: resolution.target, witness };
}

async function recordFetchNotice(
  db: AppDb,
  target: { witness: OwnerWitness },
  requestId: string,
  operation: "fetch" | "git_setup",
  cause: PublicFailureCause,
) {
  const { witness } = target;
  const row = await db
    .transaction(async (tx) => {
      if (!(await lockProjectRow(tx, witness.projectId, "share"))) return null;
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, witness.taskId))
        .for(TASK_ROW_LOCK);
      await readLockedOwner(tx, witness, false);
      const result = await insertChatFailureEvent(tx, {
        taskId: witness.taskId,
        agentId: witness.agentId,
        payload: { type: "SystemExternalFailed", operation, reason: publicFailureReason(cause) },
        dedupeKey: `fetch-${operation === "fetch" ? "failed" : "warning"}:${witness.taskId}:${requestId}`,
        publication: "caller",
      });
      return result.inserted ? result.row : null;
    })
    .catch((error) => {
      if (error instanceof ProjectRepositoryMismatchError) return null;
      throw error;
    });
  if (row) await publishInsertedTaskEvent(db, row);
}

async function fetchTarget(
  db: AppDb,
  target: Awaited<ReturnType<typeof prepare>>,
  opts: { actor: GitActor; requestId: string; branch?: string; deferReconcile?: boolean },
) {
  const { selected, repository, runtime, witness } = target;
  const lockOwners = gitSyncOwnerPolicy.bind(witness);
  try {
    const request = {
      agentId: String(witness.agentId),
      repository,
      deferReconcile: opts.deferReconcile,
    };
    if (selected.kind === "pinned") {
      const credential = await prepareExecutionFetchCredential(
        db,
        selected,
        opts.actor,
        repository.repoUrl,
      );
      const ack = await sendPinnedTaskFetchRepo(
        db,
        runtime,
        {
          ...request,
          selected,
          credential,
          branch: opts.branch,
        },
        { lockOwners },
      );
      return {
        warning: fetchRepoResultSchema.safeParse(ack.result).data?.warnings?.[0],
        credential,
      };
    }
    const ack = await sendTaskFetchRepo(
      db,
      runtime,
      {
        ...request,
        credential: await resolveGitCredential(db, {
          projectId: witness.projectId,
          op: "fetch",
          actor: opts.actor,
        }),
      },
      { lockOwners },
    );
    return {
      warning: fetchRepoResultSchema.safeParse(ack.result).data?.warnings?.[0],
      credential: null,
    };
  } catch (error) {
    if (error instanceof ProjectRepositoryMismatchError) throw conflict(error);
    if (error instanceof CoverageChangedError)
      throw precondition("Repository access changed; retry the request.", error);
    let cause: PublicFailureCause | null = null;
    if (error instanceof RepoRuntimeTargetError) cause = "runtime_unavailable";
    else if (error instanceof GithubAppTokenRefusedError) cause = "permission_denied";
    else if (error instanceof Error && isRepoNotReadyError(error)) cause = "access_missing";
    else if (error instanceof CommandAckRejectedError)
      cause = error.errorClass === "auth_rejected" ? "access_missing" : "git_command_failed";
    if (cause) await recordFetchNotice(db, target, opts.requestId, "fetch", cause);
    if (error instanceof RepoRuntimeTargetError)
      throw new TRPCError({
        code: error.outcome === "unreachable" ? "FORBIDDEN" : "PRECONDITION_FAILED",
        message: error.message,
      });
    throw error;
  }
}

export async function requestGitFetch(
  db: AppDb,
  opts: { project: Project; task: Task; userId?: string; requestId?: string },
) {
  const requestId = opts.requestId ?? crypto.randomUUID();
  const target = await prepare(db, opts.project, opts.task, opts.userId ?? null, requestId);
  const { warning } = await fetchTarget(db, target, {
    actor: opts.userId ? { userId: opts.userId } : null,
    requestId,
  });
  if (warning) await recordFetchNotice(db, target, requestId, "git_setup", warning.cause);
  if (opts.userId) {
    const userId = opts.userId;
    await commitOptionalTaskCardMutation(
      db,
      {
        taskId: opts.task.id,
        projectId: opts.project.id,
        writerKind: "task",
        entitySources: [],
        signals: [],
      },
      async (tx) => {
        await recordHumanTaskAction(tx, { taskId: opts.task.id, userId });
        return { changed: true, value: undefined };
      },
    );
  }
}

async function replayGitSync(
  db: AppDbOrTx,
  taskId: string,
  key: string,
  userId: string,
  requestHash: string,
) {
  const [row] = await db
    .select({ payload: events.payload })
    .from(events)
    .where(
      and(eq(events.taskId, taskId), eq(events.dedupeKey, key), eq(events.eventType, "UserChat")),
    );
  if (!row) return null;
  if (
    row.payload.type !== "UserChat" ||
    row.payload.userId !== userId ||
    row.payload.gitSync?.requestHash !== requestHash
  )
    throw new TRPCError({ code: "CONFLICT", message: "This Git request ID is already in use." });
  return row.payload.gitSync.baseBranch;
}

interface GitSyncOptions {
  project: Project;
  task: Task;
  userId: string;
  proposedBaseBranch?: string | null;
  requestId?: string;
  mode?: "merge" | "rebase";
}

export async function commitGitSync(db: AppDb, opts: GitSyncOptions) {
  const { task, project, userId, mode = "rebase" } = opts;
  const amend = opts.proposedBaseBranch !== undefined;
  if (amend && (task.kind !== "goal" || task.codeTarget !== null || task.goalTaskId !== null))
    throw precondition("This task cannot change its base branch.");
  const requestId = opts.requestId ?? crypto.randomUUID();
  const key = `git-sync:${task.id}:${requestId}`;
  const requestHash = hashTaskStatePayload({
    mode,
    userId,
    proposedBaseBranch: opts.proposedBaseBranch,
  });
  const replay = await replayGitSync(db, task.id, key, userId, requestHash);
  if (replay !== null) return { task, baseBranch: replay };

  const target = await prepare(db, project, task, userId, requestId);
  // Only a blank amendment selects a new base from the live remote default.
  if (opts.proposedBaseBranch === null && target.selected.kind === "pinned")
    target.witness.consumedDefault = target.selected.remoteDefaultBranch;
  const localGoal = task.codeTarget === null && task.goalTaskId !== null ? task.goalTaskId : null;
  const defaultBranch =
    target.selected.kind === "pinned" ? target.selected.remoteDefaultBranch : target.legacyDefault;
  const baseBranch = amend
    ? (opts.proposedBaseBranch ?? defaultBranch)
    : (task.baseBranch ?? defaultBranch);
  const normalized = normalizeBranchName(baseBranch);
  if (!normalized.ok || normalized.value === null || normalized.value !== baseBranch)
    throw precondition("Invalid base branch.");
  const normalizedBranch = normalized.value;

  try {
    if (!localGoal && target.selected.kind === "pinned") {
      const result = await checkSelectedBaseBranch(db, target.selected, {
        branch: normalizedBranch,
      });
      if (!result.exists)
        throw precondition(
          `Base branch "${normalizedBranch}" does not exist in the selected repository.`,
        );
    } else if (amend) {
      await assertBranchRules(db, project.id, normalizedBranch, { userId });
    }
  } catch (error) {
    if (error instanceof GitProviderError)
      throw precondition(
        error.wireDetail
          ? forgeFailureReason({
              ...forgeFailureDetail(error),
              cause: providerErrorCause(error),
              operation: "check branch rules",
            })
          : error.message,
        error,
      );
    throw error;
  }
  const fetched = localGoal
    ? undefined
    : await fetchTarget(db, target, {
        actor: { userId },
        requestId,
        branch: normalizedBranch,
        deferReconcile: true,
      });
  const warning = fetched?.warning;
  const credentials = fetched?.credential ? [fetched.credential] : [];
  const persistedBase =
    amend && target.selected.kind === "pinned" ? normalizedBranch : opts.proposedBaseBranch;
  const text = formatBrowserGitSyncInstruction(mode, normalizedBranch, localGoal !== null);
  const settle = () =>
    commitOptionalTaskCardMutation<{
      task: Task;
      baseBranch: string;
      event: typeof events.$inferSelect | null;
    }>(
      db,
      {
        taskId: task.id,
        projectId: project.id,
        writerKind: "task",
        entitySources: ["tasks", "agents", "task_effects", "pending_agent_inputs"],
        signals: [{ tag: "taskChanged" }],
        beforeTaskLock: async (tx) => {
          await lockExecutionCredentialCoverage(tx, project.accountId, credentials, async () => {
            await target.runtime.authority.assertHeld(tx);
          });
          if (!(await lockRuntimeReachabilityForProject(tx, target.runtime.runtimeId, project.id)))
            throw conflict();
          if (!(await lockProjectRow(tx, project.id, "share"))) throw conflict();
          if (localGoal) {
            const [goal] = await tx
              .select()
              .from(tasks)
              .where(eq(tasks.id, localGoal))
              .for(TASK_ROW_LOCK);
            const parent = await getCoordinatorAgentForTask(tx, localGoal);
            const [goalie] = parent
              ? await tx.select().from(agents).where(eq(agents.id, parent.id)).for("share")
              : [];
            const parentRepository = executionGitRepository(goalie?.executionRepo ?? null);
            if (
              goal?.kind !== "goal" ||
              goal.projectId !== project.id ||
              goal.remoteId !== task.remoteId ||
              !goalie ||
              isRetiredAgent(goalie) ||
              (goal.runtimeId ?? goalie.runtimeId) !== target.runtime.runtimeId ||
              goalie.runtimeId !== target.runtime.runtimeId ||
              goalie.branchName !== normalizedBranch ||
              goalie.errorType === EXECUTION_REPO_INVALIDATED ||
              !parentRepository ||
              !sameVerifiedGitRepository(parentRepository, target.repository)
            )
              throw precondition("The goal's local base is no longer on this repository runtime.");
          }
        },
      },
      async (tx) => {
        const repeated = await replayGitSync(tx, task.id, key, userId, requestHash);
        if (repeated !== null)
          return { changed: false, value: { task, baseBranch: repeated, event: null } };
        let current;
        try {
          current = await readLockedOwner(tx, target.witness, true);
          await assertExecutionCredentialFences(tx, credentials);
        } catch (error) {
          if (error instanceof ProjectRepositoryMismatchError) throw conflict(error);
          if (error instanceof CoverageChangedError || error instanceof GitProviderError)
            throw precondition("Repository access changed; retry the request.", error);
          throw error;
        }
        const { coord } = current;
        if (isRetiredAgent(coord) || coord.goalAcceptanceFreezeToken)
          throw precondition("Coordinator input refused.");
        const event = await insertTaskEventRowIfAbsent(tx, {
          taskId: task.id,
          agentId: coord.id,
          source: "user",
          eventType: "UserChat",
          dedupeKey: key,
          payload: {
            type: "UserChat",
            userId,
            text,
            gitSync: { requestHash, baseBranch: normalizedBranch },
          },
          publication: "caller",
        });
        if (!event.inserted) throw conflict();
        const input = await insertPendingAgentInput(
          tx,
          {
            id: ulid(),
            taskId: task.id,
            targetAgentId: coord.id,
            payload: text,
            kind: "git_sync_request",
            interruptAfterInput: true,
            notificationId: key,
          },
          { coveredByEventId: event.row.id },
        );
        if (!input.row) throw precondition("Coordinator input refused.");
        let updated = current.task;
        if (persistedBase !== undefined) {
          const [amended] = await tx
            .update(tasks)
            .set({ baseBranch: persistedBase })
            .where(eq(tasks.id, task.id))
            .returning();
          if (!amended) throw conflict();
          updated = amended;
          await armCommitArtifactReconcileForBaseChange(tx, {
            taskId: task.id,
            baseBranch: normalizedBranch,
          });
        }
        // Arm the coordinator's amendment first so fetch repair can reuse that pending walk.
        if (!localGoal) await rearmPartialCommitArtifactReconcilesInTransaction(tx, task.id);
        if (warning)
          await insertChatFailureEvent(tx, {
            taskId: task.id,
            agentId: coord.id,
            payload: {
              type: "SystemExternalFailed",
              operation: "git_setup",
              reason: publicFailureReason(warning.cause),
            },
            dedupeKey: `fetch-warning:${task.id}:${requestId}`,
          });
        await recordHumanTaskAction(tx, { taskId: task.id, userId });
        await resetCounterForUserActionInTransaction(tx, coord, { commandId: key });
        return {
          changed: true,
          value: { task: updated, baseBranch: normalizedBranch, event: event.row },
        };
      },
    );
  // Each attempt reacquires the owners and checks the accepted fetch credential.
  const result = credentials.length
    ? await withDbRetry(settle, {
        extraRetryableCodes: new Set(["55P03"]),
        ...LOCK_TIMEOUT_CONTENTION_RETRY,
      })
    : await settle();
  if (result.value.event) {
    await publishInsertedTaskEvent(db, result.value.event);
    await dispatchQueuedInputAfterCommit(db, { agentId: target.witness.agentId, armed: null });
  }
  return { task: result.value.task, baseBranch: result.value.baseBranch };
}

export async function requestGitRebase(db: AppDb, opts: GitSyncOptions) {
  const { baseBranch } = await commitGitSync(db, opts);
  return { baseBranch };
}
