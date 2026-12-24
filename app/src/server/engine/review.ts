import { beforeTagOwnerChange } from "@/server/integrations/forge/tag-owner";
import { carryMail, recordMailAdoption } from "@/server/integrations/routing/owed-input";
import type { FollowupBase } from "@/server/engine/followup-base";
import { isDeepStrictEqual } from "node:util";
import { loadAgentManagerAuthority } from "@/server/engine/manager-authority";
import { loadScratchManagerLinkedRepos } from "@/server/engine/linked-repos";
import { clearResourceUsageOnProcessChange } from "@/server/db/agent-process-resource";
import { terminalTeardownBackfillKey } from "./terminal-teardown-backfill";
import { isTerminalTeardownBackfillProjectionOrigin } from "@/server/task-state/effects/pre-execution";
import { EFFECT_INTENT_SPECS } from "@/server/task-state/effects/intents";
import { isSpawnFailureFence } from "@/lib/agent-error-kind";
import { settlePendingAcceptanceOnAttemptExit } from "@/server/engine/result-accept-outcome-notice";
import { readTaskExecutionPaused } from "@/server/task-state/pause-policy";
import { recordHumanTaskAction } from "@/server/engine/task-participants";
import { openSoloMemoryReverificationRound } from "@/server/engine/results/validation";
import { openDeferredResultValidationRound } from "@/server/engine/results/deferred-validation";
import {
  terminalMemoryRepairOnlySql,
  terminalMemoryRepairMayReopen,
  adoptTerminalMemoryRepairCycle,
} from "./memory/terminal-repair-owner";
import type { UnsubmittedResultPrecheck } from "./unsubmitted-result-nudge";
import { notReconcileRecordedArtifact } from "@/server/artifacts/reconcile-recorded";
import { OwnerContext } from "@/server/task-state/owner-context";
import { hasDispatchCollection } from "@/server/scheduler/dispatch-collection";
import { requestDispatch } from "@/server/scheduler/wakeups";
import { isTypedRuntimeCommandError, normalizeMcpToolError } from "@/server/mcp/tool-errors";
import { taskLifecycleEventPayloadSchema } from "@/lib/lifecycle-events";
import { prRefLabel } from "@/lib/pr-ref";
import {
  collabReviewRemindersApply,
  hasConversationRetention,
  isProviderConversationTask,
} from "@/lib/task-policy";
import type { CommandIngress } from "@/lib/task-state/commands";
import { canonicalizeAttention } from "@/lib/task-state/sets";
import type { TerminalMemoryRepairAuthority } from "./memory/terminal-repair-contract";
import type { AppDb } from "@/server/db/client";
import { describeDbError, isRetryableDbError } from "@/server/db/error";
import { LifecyclePolicyBusyError } from "@/server/db/lifecycle-policy-busy";
import type { RuntimeAdapterEntry } from "@/server/db/json-types";
import {
  CLEARED_INTENTIONAL_STOP,
  CLEARED_RETRY_MARKER,
  runningTimeFor,
  stoppedAtFor,
} from "@/server/db/lifecycle";
import {
  retryWhileBusy,
  SHARED_CONTENTION_RETRY,
  withLifecyclePolicyRetry,
} from "@/server/db/retry";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import {
  agents,
  artifacts,
  events,
  gitPushRequests,
  pendingAgentInputs,
  plans,
  projectGitRemotes,
  projectLinks,
  projects,
  resultAttempts,
  taskEffects,
  taskFollowupCycleOwners,
  taskResults,
  tasks,
  taskStates,
  users,
  validations,
  validationRounds,
  validationFindings,
  todos,
  workflows,
  type EventSource,
  type FrozenDocumentManifestEntry,
  type PendingAgentInputKind,
} from "@/server/db/schema";
import {
  buildExecutionSpawnGitConfig,
  EXECUTION_REPO_INVALIDATED,
  ExecutionRepoSupersededError,
  ExecutionRepoUnavailableError,
  resolveStoredAgentExecutionTarget,
  resolveAgentSnapshotTarget,
  snapshotsMatch,
  type AgentExecutionTarget,
  spawnFailureMarker,
  spawnFailureMarkerFields,
  verifySpawnExecutionGeneration,
} from "@/server/engine/agent-execution-repo";
import { planAssessResumeWake } from "@/server/engine/assess-resume-wake";
import { getCoordinatorAgentForTask } from "@/server/engine/coordinator";
import { McpToolError, requestPendingInputDrain } from "@/server/engine/delivery";
import {
  advanceTaskDocumentAttachmentsForFollowupInTransaction,
  prepareTaskDocumentAttachmentsForFollowup,
} from "@/server/engine/document-attachment-producers";
import {
  dispatchDocumentAttachmentNotices,
  reserveDocumentAttachmentNoticesInTransaction,
  type DocumentAttachmentNoticeTrigger,
} from "@/server/engine/document-attachments";
import { freezeDocumentAwareInput } from "@/server/engine/document-manifest";
import { executeDurableSpawn } from "@/server/engine/durable-spawn";
import { appendTaskEvent, publishInsertedTaskEvent } from "@/server/engine/events";
import {
  buildCoordinatorInitialPrompt,
  buildInitialPrompt,
  executeStopAgent,
  resolveSpawnEffort,
  initiateCoordinatorDreaming,
} from "@/server/engine/lifecycle";
import { isMcpToolError } from "@/server/engine/mcp-tool-error";
import {
  formatFollowupHeader,
  formatGoalReopenedResultClosedMessage,
  formatResultReviewExitedMessage,
} from "@/server/engine/messages";
import { agentBranchName } from "@/server/engine/branch-names";
import { admitClosedTaskInputsForReopen } from "@/server/engine/closed-task-input-admission";
import {
  EmittedSystemInputs,
  insertPendingAgentInput,
  type EventRow,
  type PendingInputTranscript,
} from "@/server/engine/pending-input-insert";
import { readTaskBinding, matchesTaskPr } from "@/server/git/task-repository-metadata";
import { GitProviderError } from "@/server/git/errors";
import { effectiveGitRepoUrl, sameRepositoryUrl } from "@/server/git/repo-url";
import {
  pinnedRepositoryMatchesSnapshot,
  taskRepositoryFromRemote,
  TaskRepositoryUnavailable,
} from "@/server/git/task-repository";
import { savedGitRepoUrlSchema } from "@/server/git/verified-repository-owner";
import {
  loadResultAssessmentSafetyFacts,
  resultAssessmentSafetyBlocker,
} from "@/server/engine/results/assessment-safety";
import { cancelPriorCycleOpenResultInTransaction } from "@/server/engine/results/cancellation";
import {
  pinTaskRuntime,
  resolveTaskRuntime,
  taskBaseBranch,
} from "@/server/engine/runtime-pinning";
import { requestTaskDispatch } from "@/server/engine/scheduler-dispatch";
import { endedSpawnReservationValues } from "@/server/engine/spawn-reservation";
import { resetCounterForUserActionInTransaction } from "@/server/engine/system-input-counter";
import {
  isDirectExecuteReopen,
  readTaskLifecycleState,
  type TaskLifecycleState,
  taskLifecycleStateFromRow,
} from "@/server/engine/task-lifecycle-state";
import {
  findSuccessfulFollowupClosedOwner,
  readDeliverableReviewOwnerId,
  readLifecycleOwnerIds,
} from "@/server/engine/task-owner-state";
import { publishCommittedTaskMutationWithoutPreImage } from "@/server/engine/user-signals";
import { publishValidationCancellationOwnerTasks } from "@/server/engine/validation-cancellation-publication";
import { runTaskOwnerLifecycleMutation } from "@/server/engine/validation-lifecycle";
import {
  applyLockedValidationCancellation,
  discoverAndLockValidationCancellation,
  prelockValidationCancellationOwners,
  readCurrentResultValidationCancellationRequest,
  ValidationCancellationConflictError,
  type LockedValidationCancellation,
  type ValidationCancellationPrelock,
  type ValidationCancellationRequest,
} from "@/server/engine/validation-rounds";
import { isRepoNotReadyError } from "@/server/git/repo-not-ready";
import { withBrowserCommandAttempt } from "@/server/task-state/browser-command-context";
import { withOutboxRetryBoundary } from "@/server/integrations/outbound/errors";
import { reactivateRoutingClaimsOnReopen } from "@/server/integrations/routing/claim-lifecycle";
import type { IntegrationReopenOptions } from "@/server/integrations/routing/reopen-contract";
import { validateIntegrationReopenEvidence } from "@/server/integrations/routing/reopen-evidence";
import { lockCanvasTaskInTransaction } from "@/server/integrations/slack/canvas-lock";
import { requestCanvasSyncForTasks } from "@/server/integrations/slack/canvas-sync-requests";
import {
  appendAndProjectAgentLifecycle,
  appendAndProjectTaskLifecycle,
  LifecycleDuplicateError,
  loadTaskLifecycleReplay,
} from "@/server/lifecycle/projector";
import { getMcpJwtSecret, signMcpJwt } from "@/server/mcp/auth";
import { formatTaskSessionClaim } from "@/server/mcp/session-claim";
import { withNotificationPublicationTransaction } from "@/server/notifications/notifications";
import { reportPublicFailure } from "@/server/public-error";
import { isRuntimeConnected } from "@/server/runtime/connection";
import { isRuntimeConnectedDb } from "@/server/runtime/presence";
import {
  cancelTaskCardMutation,
  commitOptionalTaskCardMutation,
  lockTaskCardMutation,
  recordTaskCardUpsert,
} from "@/server/task-state/card-publication";
import { armLifecycleEffects, preallocateEffectIntents } from "@/server/task-state/effects/arm";
import { deferPendingInputDrain } from "@/server/task-state/effects/deferred-dispatch";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { StaleTaskStateRevisionError } from "@/server/task-state/errors";
import {
  applyTaskOwnerMutations,
  TaskOwnerMutationConflictError,
} from "@/server/task-state/owner-mutations";
import { taskStateFromRow } from "@/server/task-state/row";
import {
  declineAgentLiveTransition,
  lockRuntimeCapacity,
  transitionAgentToLiveAtomically,
} from "@/server/task-state/runtime-capacity";
import {
  runGuardedReopenCommand,
  type TaskLifecycleCommandResult,
} from "@/server/task-state/terminal-writers";
import type { Tx } from "@/server/task-state/tx";
import { and, desc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import crypto from "node:crypto";
import { ulid } from "ulid";
import {
  CodeTargetRepositoryMismatchError,
  assertCodeTargetRepository,
  codeTargetWorktree,
  freezeCodeTargetLaunch,
  readCodeTargetRecoveryClosedOwner,
  resolveCodeTargetExecutionTarget,
} from "./code-target-launch";
import { prelockHandoffReturn, validateHandoffReturnEvidence } from "./handoff-return-evidence";
import { automaticRestartBudget, publicAgentState } from "./idle-agent-rest";
import { applyPinnedReopenParticipants, prelockReopenParticipants } from "./reopen-participants";
import {
  runtimeIdleEvidenceSql,
  maybeFireWorkerWorkUnintegratedNudge,
  maybeFireWorkersIdleUnstoppedNudge,
  maybeFireUnaddressedValidationFindingsNudge,
  latestRuntimeIdleSince,
  maybeFireGoalPendingDecisionNudge,
  maybeFireGoalIdleNudge,
} from "@/server/engine/quiescence-nudges";
import {
  invalidateResultAttemptForPostSnapshotWork,
  maybeAutoAcceptResultAttempt,
  maybeNotifyGoalieOfResultAttempt,
} from "@/server/engine/results/review";
import { awaitingStartupIdle } from "@/server/engine/dream-wake";
import { invalidateChangedFrozenResultInputs } from "@/server/engine/results/invalidation";
import { maybeFireCiFailureUnfixedNudge } from "@/server/engine/ci-failure-unfixed-nudge";
import { pushCoordinatorIfDirty } from "@/server/engine/push";
import { maybeFireUnsubmittedResultNudge } from "@/server/engine/unsubmitted-result-nudge";

export interface AtomicFollowupInput {
  commit: (
    tx: Tx,
    owner: {
      agent: typeof agents.$inferSelect;
      executionGeneration: number;
      spawnIncarnationId: string;
      branchName: string;
      freezeInput: (payload: string) => Promise<{
        payload: string;
        documentManifest: readonly FrozenDocumentManifestEntry[];
      }>;
      /**
       * Collects any `SystemInput` this closure emits. The reopen publishes it
       * after its own commit; a closure that emits without adding here writes a
       * transcript row no live reader ever receives.
       */
      emitted: EmittedSystemInputs;
    },
  ) => Promise<void>;
}

async function followupClosedOwnerRef(
  db: AppDb | Tx,
  taskId: string,
  eventId: string,
  allowRecovery = false,
) {
  if (allowRecovery) {
    const recovery = await readCodeTargetRecoveryClosedOwner(db, taskId);
    if (recovery?.closedEventId === eventId) return recovery;
  }
  const [event] = await db
    .select({ id: events.id, createdAt: events.createdAt, payload: events.payload })
    .from(events)
    .where(
      and(
        eq(events.id, eventId),
        eq(events.taskId, taskId),
        eq(events.lifecycleSubjectKind, "task"),
        eq(events.eventType, "TaskCompleted"),
      ),
    )
    .limit(1);
  if (!event) return null;
  const payload = taskLifecycleEventPayloadSchema.safeParse(event.payload);
  if (!payload.success || payload.data.type !== "TaskCompleted") return null;
  return {
    closedEventId: event.id,
    closedAt: event.createdAt,
    cycle: payload.data.cycle,
    cause: payload.data.cause,
  };
}

async function followupReopenedOwnerRef(db: AppDb | Tx, taskId: string, eventId: string) {
  const [event] = await db
    .select({ id: events.id, createdAt: events.createdAt, payload: events.payload })
    .from(events)
    .where(
      and(
        eq(events.id, eventId),
        eq(events.taskId, taskId),
        eq(events.lifecycleSubjectKind, "task"),
        eq(events.eventType, "TaskReopened"),
      ),
    )
    .limit(1);
  if (!event) return null;
  const payload = taskLifecycleEventPayloadSchema.safeParse(event.payload);
  if (!payload.success || payload.data.type !== "TaskReopened") return null;
  return {
    reopenedEventId: event.id,
    reopenedAt: event.createdAt,
    previousCycle: payload.data.previousCycle,
    cycle: payload.data.cycle,
  };
}

function reopenedOwnerMatchesState(
  reopened: Awaited<ReturnType<typeof followupReopenedOwnerRef>>,
  state: TaskLifecycleState,
  cycle: number,
) {
  return (
    reopened !== null &&
    state.phase === "execute" &&
    state.cycle === cycle &&
    reopened.cycle === cycle &&
    reopened.previousCycle === cycle - 1 &&
    reopened.reopenedAt.getTime() === state.phaseChangedAt.getTime()
  );
}

async function findErrorRetryOwner(db: AppDb | Tx, taskId: string) {
  const replay = await loadTaskLifecycleReplay(db, taskId);
  const owner = replay.state.terminalOwner;
  if (
    replay.state.phase !== "closed" ||
    replay.state.outcome !== "error" ||
    owner?.type !== "TaskFailed" ||
    owner.eventId === null
  ) {
    return null;
  }
  return {
    eventId: owner.eventId,
    toPhase:
      owner.fromPhase === "setup" || owner.fromPhase === "plan"
        ? owner.fromPhase
        : ("execute" as const),
  };
}

export interface QuiescenceOptions {
  /**
   * Rethrow execution failures from every quiescence branch for durable retries.
   * The goalie notice uses strict delivery, so a failed or dropped send throws.
   * A durable caller sets it so a failed step leaves its effect row retryable.
   */
  propagateErrors?: boolean;
}

function absorbQuiescenceError(options: QuiescenceOptions, label: string): (error: Error) => void;
function absorbQuiescenceError<T>(
  options: QuiescenceOptions,
  label: string,
  fallback: T,
): (error: Error) => T;
function absorbQuiescenceError<T>(options: QuiescenceOptions, label: string, fallback?: T) {
  return (error: Error) => {
    if (options.propagateErrors) throw error;
    console.warn(`[quiescence] ${label}:`, error);
    return fallback;
  };
}

async function reconcileResultAssessmentSafeguards(
  db: AppDb,
  taskId: string,
  attemptId: string,
  options: QuiescenceOptions,
): Promise<boolean> {
  const coordinator = await getCoordinatorAgentForTask(db, taskId);
  if (!coordinator) return false;
  const blocker = await resultAssessmentSafetyBlocker(db, {
    taskId,
    coordinatorAgentId: coordinator.id,
    attemptId,
  });
  if (blocker === "result_snapshot_stale") {
    await invalidateResultAttemptForPostSnapshotWork(db, {
      taskId,
      attemptId,
      coordinatorAgentId: coordinator.id,
      automaticQuiescence: true,
    });
    return false;
  }
  if (blocker === "worker_work_unintegrated") {
    if (publicAgentState(coordinator) === "idle") {
      await maybeFireWorkerWorkUnintegratedNudge(db, taskId, coordinator, options).catch(
        absorbQuiescenceError(options, `worker-unintegrated nudge task ${taskId}`),
      );
    }
    return false;
  }

  if (blocker === "worker_dream_pending") return false;
  if (blocker === "worker_not_stopped") {
    const facts = await loadResultAssessmentSafetyFacts(db, taskId, coordinator.id);
    if (publicAgentState(coordinator) === "idle") {
      await maybeFireWorkersIdleUnstoppedNudge(
        db,
        taskId,
        coordinator,
        facts.idleUnstoppedWorkerCount,
        options,
      ).catch(absorbQuiescenceError(options, `workers-idle-unstopped nudge task ${taskId}`));
    }
    return false;
  }

  if (blocker === "coordinator_dream_pending") {
    if (
      coordinator.dreamingRequestedAt === null &&
      (publicAgentState(coordinator) === "idle" || (await awaitingStartupIdle(db, coordinator)))
    ) {
      await initiateCoordinatorDreaming(db, coordinator).catch(
        absorbQuiescenceError(options, `coordinator dreaming task ${taskId}`),
      );
    }
    return false;
  }

  // A solo attempt submitted while its review dream was owed: the dream is
  // done, so the round opens now and its assignment lists the dream's edits.
  const deferredRoundHandled = await openDeferredResultValidationRound(db, {
    taskId,
    attemptId,
  }).catch(absorbQuiescenceError(options, `deferred Result validation ${taskId}`, true));
  if (deferredRoundHandled) return false;

  // Memory a solo workflow changed after its last reviewed round opened (e.g.
  // a coordinator edit during the running round): its validator re-verifies
  // it before the Result moves on.
  const memoryReverifying = await openSoloMemoryReverificationRound(db, {
    taskId,
    attemptId,
  }).catch(absorbQuiescenceError(options, `solo memory re-verification ${taskId}`, false));
  if (memoryReverifying) return false;

  await maybeAutoAcceptResultAttempt(db, {
    taskId,
    attemptId,
    ingress: "runtime_signal",
  }).catch(absorbQuiescenceError(options, `reconcile automatic Result acceptance ${taskId}`));
  return true;
}

/** Reconcile Result review notification and goal-idle prompting after all agents settle. */
export async function handleTaskQuiescence(
  db: AppDb,
  taskId: string,
  options: QuiescenceOptions = {},
): Promise<void> {
  const [snapshot] = await db
    .select({
      task: tasks,
      state: taskStates,
      coordinator: agents,
      memoryRepairOnly: terminalMemoryRepairOnlySql(db, taskId),
      runtimeIdle: runtimeIdleEvidenceSql(agents.id),
      awaiting: sql<boolean>`exists (select 1 from ${todos} where ${todos.createdByAgentId} = ${agents.id}
        and ${todos.kind} in ('question', 'blocker') and not ${todos.completed})`,
      // Candidate presence only. Nudge writers re-read eligibility after their owner locks.
      validationCandidate: sql<boolean>`exists (select 1 from ${validationRounds} where ${validationRounds.taskId} = ${taskId})
        or exists (select 1 from ${validationFindings} where ${validationFindings.carriedToTaskId} = ${taskId})`,
      workerCommitCandidate: sql<boolean>`exists (select 1 from ${artifacts}
        where ${artifacts.taskId} = ${taskId} and ${artifacts.type} = 'commit'
        and ${artifacts.agentId} <> ${agents.id} and ${notReconcileRecordedArtifact()})`,
    })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .leftJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .leftJoin(
      agents,
      and(
        eq(agents.taskId, tasks.id),
        eq(agents.wireName, "coordinator"),
        isNotNull(tasks.workflowId),
      ),
    )
    .where(eq(tasks.id, taskId))
    .limit(1);
  if (!snapshot?.state || (await readTaskExecutionPaused(db, { taskId }))) return;
  const { task, coordinator } = snapshot;
  const state = taskLifecycleStateFromRow(snapshot.state);
  if (state.phase === "closed") return;
  if (hasConversationRetention(task)) {
    if (!coordinator || !collabReviewRemindersApply(task)) return;
    if (state.phase === "assess" && state.assessMode === "dormant") return;
    const retained = { ...options, retainedReview: true };
    if (
      coordinator.state === "idle" &&
      snapshot.validationCandidate &&
      (await maybeFireUnaddressedValidationFindingsNudge(db, taskId, coordinator, retained).catch(
        absorbQuiescenceError(options, `validation-findings nudge task ${taskId}`, false),
      ))
    )
      return;
    if (
      (state.phase === "execute" ||
        (state.phase === "assess" && state.assessMode === "deliverable")) &&
      snapshot.workerCommitCandidate
    ) {
      await maybeFireWorkerWorkUnintegratedNudge(db, taskId, coordinator, retained).catch(
        absorbQuiescenceError(options, `worker-unintegrated nudge task ${taskId}`, false),
      );
    }
    return;
  }

  if (coordinator?.state === "idle" && snapshot.validationCandidate) {
    const nudged = await maybeFireUnaddressedValidationFindingsNudge(
      db,
      taskId,
      coordinator,
      options,
    ).catch(absorbQuiescenceError(options, `validation-findings nudge task ${taskId}`, false));
    if (nudged) return;
  }
  if (state.phase === "plan") return;

  const reviewOwnerId =
    state.phase === "assess" ? await readDeliverableReviewOwnerId(db, taskId, state.cycle) : null;
  if (state.phase === "assess" && reviewOwnerId !== null) {
    const invalidated = await invalidateChangedFrozenResultInputs(db, {
      taskId,
      attemptId: reviewOwnerId,
      automaticQuiescence: true,
    });
    if (invalidated) return;
    if (!(await reconcileResultAssessmentSafeguards(db, taskId, reviewOwnerId, options))) return;
    // The attempt is under review, so `unsubmitted_result_nudge` has nothing to
    // say. Red CI on the reviewed PR is this reminder's alone.
    if (coordinator) {
      await maybeFireCiFailureUnfixedNudge(db, taskId, coordinator, options).catch(
        absorbQuiescenceError(options, `unfixed-ci nudge task ${taskId}`, false),
      );
    }
    if (task.goalTaskId !== null) {
      await db
        .update(tasks)
        .set({ dirty: false })
        .where(and(eq(tasks.id, taskId), eq(tasks.dirty, true)));
    }
    // A submit deferred by a live worker is resent here once the workers
    // settle. Routing and admission decide whether the parent owns the review.
    if (task.parentTaskId !== null) {
      await maybeNotifyGoalieOfResultAttempt(
        db,
        { taskId, attemptId: reviewOwnerId },
        { strictDelivery: options.propagateErrors === true },
      ).catch(absorbQuiescenceError(options, `reconcile Result notice for child ${taskId}`));
    }
    return;
  }

  // A goal that reported itself reached and then stopped sits here with no
  // attempt to assess. Nothing else speaks to it: `maybeFireGoalIdleNudge`
  // only runs below 100, and the branch above needs a review owner.
  if (state.phase === "assess") {
    if (coordinator)
      await fireUnsubmittedResultNudge(db, taskId, coordinator, "goal_ready", options, snapshot);
    return;
  }

  if (state.phase !== "execute") return;
  if (!coordinator) return;
  if (task.kind !== "goal") {
    const integrationNudged =
      snapshot.workerCommitCandidate &&
      (await maybeFireWorkerWorkUnintegratedNudge(db, taskId, coordinator, options).catch(
        absorbQuiescenceError(options, `worker-unintegrated nudge task ${taskId}`, false),
      ));
    if (integrationNudged) return;
    await fireUnsubmittedResultNudge(db, taskId, coordinator, "ordinary_task", options, snapshot);
    return;
  }
  // The goal branch is the authorized exception to push-on-Result-only: a
  // goalie's merged waves reach origin as it works, while `autoCreatePullRequest`
  // holds the PR shut until the goal is in `assess`. `tasks.dirty` gates it, and
  // the catch is load-bearing: the helper throws for a dev task.
  //
  // Push only while the goalie itself is idle. This function runs on EVERY
  // agent state change, so a worker going idle mid-turn would otherwise push a
  // worktree the goalie is still editing or committing in, sending an
  // intermediate ref to origin. `agents.state` is force-writable, so the
  // runtime's own last word has to agree, the same corroboration the nudges use.
  const goalieIdle =
    coordinator.state === "idle" &&
    (await latestRuntimeIdleSince(db, coordinator.id)
      .then((runtime) => runtime.idle)
      .catch(absorbQuiescenceError(options, `goal branch push idle check task ${taskId}`, false)));
  if (goalieIdle) {
    const binding = await readTaskBinding(db, task);
    if (binding.kind === "pinned") {
      await pushCoordinatorIfDirty(db, taskId).catch(
        absorbQuiescenceError(options, `goal branch push task ${taskId}`),
      );
    }
  }

  // A child blocked on a decision escalated to the goalie keeps the goal-idle
  // nudge silent (the child is live), so this is the only reminder it gets.
  const decisionNudged = await maybeFireGoalPendingDecisionNudge(db, taskId, coordinator).catch(
    absorbQuiescenceError(options, `goal pending-decision nudge task ${taskId}`, false),
  );
  if (decisionNudged) return;
  const goalNudged = await maybeFireGoalIdleNudge(db, taskId, coordinator, options).catch(
    absorbQuiescenceError(options, `goal-idle nudge task ${taskId}`, false),
  );
  // Below 100 the goal-idle nudge owns the idle goalie. At 100 it declines, and
  // a goal back in `execute` on a rejected attempt owes a resubmission.
  if (!goalNudged) {
    await fireUnsubmittedResultNudge(
      db,
      taskId,
      coordinator,
      "goal_needs_reassessment",
      options,
      snapshot,
    );
  }
}

/** Inline callers log reminder failures; durable jobs preserve them for retry. */
async function fireUnsubmittedResultNudge(
  db: AppDb,
  taskId: string,
  coordinator: typeof agents.$inferSelect,
  arm: import("@/server/engine/unsubmitted-result-nudge").UnsubmittedResultArm,
  options: QuiescenceOptions,
  precheck: UnsubmittedResultPrecheck,
): Promise<void> {
  await maybeFireUnsubmittedResultNudge(db, taskId, coordinator, arm, options, precheck).catch(
    absorbQuiescenceError(options, `unsubmitted-result nudge task ${taskId}`, false),
  );
}

export interface AssessmentResumeResult {
  replayed: boolean;
  eventId: string;
  /** The coordinator notice queued when the exit closed a submitted Result attempt. */
  noticeEvent: EventRow | null;
  /** Coordinator that owns `noticeEvent`; its queue drains after commit. */
  noticeAgentId: number | null;
  /** Validator owner tasks a cancelled Result validation round touched. */
  validationOwnerTaskIds: string[];
}

/**
 * The Result validation owners a review exit may cancel, locked before any
 * target-task lock. `request === null` witnesses that no round was running.
 */
export interface ReviewExitValidationPrelock {
  taskId: string;
  request: ValidationCancellationRequest | null;
  prelock: ValidationCancellationPrelock | null;
}

const REVIEW_EXIT_CANCELLATION_REASON =
  "Validation cancelled because the task left Result review before a decision.";

/**
 * Lock the running Result round's cancellation owners for a review exit. Call
 * it first in a transaction opened on a root handle and pass the token to
 * `resumeTaskFromReviewInTransaction`. `noWait` is for a caller whose enclosing
 * transaction may already hold the target task.
 */
export async function prelockReviewExitValidation(
  tx: Tx,
  taskId: string,
  options: { noWait?: boolean } = {},
): Promise<ReviewExitValidationPrelock> {
  const request = await readCurrentResultValidationCancellationRequest(tx, {
    taskId,
    reason: REVIEW_EXIT_CANCELLATION_REASON,
  });
  return {
    taskId,
    request,
    prelock: request ? await prelockValidationCancellationOwners(tx, request, options) : null,
  };
}

/**
 * Run a review-exit transaction, restarting it while its prelocked validation
 * witness went stale, Postgres picked it as a deadlock victim, or a nonwaiting
 * lifecycle fence was busy, under the shared elapsed-time budget. Only a root
 * handle restarts: inside an enclosing transaction the error propagates to the
 * owner of that transaction (the MCP fence retries it whole).
 */
export async function withReviewExitPrelockRetry<T>(
  db: AppDb | Tx,
  run: () => Promise<T>,
): Promise<T> {
  if (!("$client" in db)) return run();
  return withOutboxRetryBoundary(() =>
    retryWhileBusy(() => withBrowserCommandAttempt(run), {
      ...SHARED_CONTENTION_RETRY,
      isBusy: (error) =>
        error instanceof ValidationCancellationConflictError || isRetryableDbError(error),
    }),
  );
}

/** Signals a committed review exit adds to its caller's task publication. */
export const ASSESSMENT_RESUME_SIGNALS = [
  { tag: "taskChanged" },
  { tag: "taskStateChanged" },
  { tag: "validationChanged" },
] as const;

/**
 * Publish the notice and validator owner tasks a committed review exit wrote.
 * The caller publishes the task itself with `ASSESSMENT_RESUME_SIGNALS`.
 */
export async function publishAssessmentResumePostcommit(
  db: AppDb,
  taskId: string,
  resumed: AssessmentResumeResult | null,
  options: { dispatchNotice?: boolean } = {},
): Promise<void> {
  if (resumed === null || resumed.replayed) return;
  if (resumed.noticeEvent) await publishInsertedTaskEvent(db, resumed.noticeEvent);
  await publishValidationCancellationOwnerTasks(db, resumed.validationOwnerTaskIds, [taskId]);
  // Under the MCP fence `db` is the open transaction: the fence drains the
  // coordinator after it commits.
  if (
    options.dispatchNotice === true &&
    resumed.noticeAgentId !== null &&
    !deferPendingInputDrain(resumed.noticeAgentId)
  ) {
    await requestPendingInputDrain(db, resumed.noticeAgentId, { kind: "dispatch" });
  }
}

/**
 * Queue position for the review-exit notice when the triggering input already
 * has an unclaimed pending row for the same coordinator: one millisecond ahead
 * of it, in both `created_at` and the ULID time, so FIFO sends the notice first.
 */
async function noticeSlotBeforeReservedInput(
  tx: Tx,
  taskId: string,
  coordinatorId: number,
  triggeringInput: { targetAgentId: number; notificationId: string } | undefined,
): Promise<Date | null> {
  if (triggeringInput?.targetAgentId !== coordinatorId) return null;
  const [reserved] = await tx
    .select({ createdAt: pendingAgentInputs.createdAt })
    .from(pendingAgentInputs)
    .where(
      and(
        eq(pendingAgentInputs.taskId, taskId),
        eq(pendingAgentInputs.targetAgentId, coordinatorId),
        eq(pendingAgentInputs.notificationId, triggeringInput.notificationId),
        isNull(pendingAgentInputs.dispatchClaimedAt),
      ),
    )
    .limit(1);
  return reserved === undefined ? null : new Date(reserved.createdAt.getTime() - 1);
}

/**
 * Take a task out of deliverable review. A submitted Result attempt that owns
 * the review closes in the same transaction: `ResultInvalidated` moves the task
 * to execute, the attempt's running validation round is cancelled, and the
 * coordinator is told to resubmit unchanged work as-is (the input-triggered
 * default); a goalie's own `goal_reopen` exit asks it to finish the new work
 * before resubmitting. Without a Result owner
 * the exit is a plain `TaskResumed`.
 */
export async function resumeTaskFromReviewInTransaction(
  db: Tx,
  taskId: string,
  opts: {
    userId: string;
    source: EventSource;
    commandId?: string;
    expectedRevision?: number;
    ingress?: CommandIngress;
    /** Owners prelocked by the root transaction; absent means lock them `NOWAIT`. */
    validationPrelock?: ReviewExitValidationPrelock;
    /**
     * The input that caused this exit. A caller may have reserved its pending
     * row before this transaction; the exit notice is then queued ahead of it.
     */
    triggeringInput?: { targetAgentId: number; notificationId: string };
    /** `goal_reopen`: the goalie reopened the goal itself, so no other input explains the exit. */
    exitNotice?: "input" | "goal_reopen";
  },
): Promise<AssessmentResumeResult | null> {
  const hint = await readTaskLifecycleState(db, taskId);
  if (hint?.phase !== "assess" || hint.assessMode !== "deliverable") return null;
  if (opts.validationPrelock !== undefined && opts.validationPrelock.taskId !== taskId) {
    throw new Error("review-exit validation prelock names another task");
  }
  const exitPrelock =
    opts.validationPrelock ?? (await prelockReviewExitValidation(db, taskId, { noWait: true }));
  const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId)).for("share").limit(1);
  if (task === undefined || hasConversationRetention(task)) return null;
  const state = await readTaskLifecycleState(db, taskId);
  if (state?.phase !== "assess" || state.assessMode !== "deliverable") return null;
  if (await readTaskExecutionPaused(db, { taskId, agentId: opts.triggeringInput?.targetAgentId }))
    return null;
  const reviewOwnerId = await readDeliverableReviewOwnerId(db, taskId, state.cycle);
  const commandId =
    opts.commandId ?? `resume-assess:${opts.source}:${taskId}:${String(state.revision)}`;
  const wake = await planAssessResumeWake(db, task, commandId);
  if (wake === null) return null;
  const [owner] =
    reviewOwnerId === null
      ? []
      : await db
          .select({ attempt: resultAttempts, result: taskResults })
          .from(resultAttempts)
          .innerJoin(taskResults, eq(taskResults.id, resultAttempts.resultId))
          .where(eq(resultAttempts.id, reviewOwnerId))
          .limit(1);
  const coordinator =
    owner === undefined
      ? null
      : (owner.attempt.coordinatorAgentId ??
        (await getCoordinatorAgentForTask(db, taskId))?.id ??
        null);
  // Written by the lifecycle callbacks below.
  const written: {
    noticeEvent: EventRow | null;
    validationOwnerTaskIds: string[];
    validationCancellation: LockedValidationCancellation | null;
  } = { noticeEvent: null, validationOwnerTaskIds: [], validationCancellation: null };
  // Opened inside the caller's transaction attempt; a non-collecting handle runs without one.
  const owners = hasDispatchCollection(db) ? OwnerContext.open(db) : undefined;
  try {
    const outcome = await runTaskOwnerLifecycleMutation(db, {
      taskId,
      commandId,
      ...(owners ? { owners } : {}),
      dedupeKey: `assessment-resume:${commandId}`,
      source: opts.source,
      cardWriterKind: "task",
      payload: (current) =>
        owner === undefined
          ? {
              type: "TaskResumed" as const,
              cycle: current.cycle,
              dormantEventId: null,
              phase: "execute" as const,
            }
          : {
              type: "ResultInvalidated" as const,
              cycle: owner.attempt.cycle,
              resultId: owner.result.id,
              attemptId: owner.attempt.id,
            },
      exactAgentIds: [
        ...wake.mutations.flatMap((mutation) =>
          mutation.ownerKind === "agent" ? [mutation.ownerId] : [],
        ),
        ...(coordinator === null ? [] : [coordinator]),
      ],
      effects: wake.effects,
      lockOwners: async (tx, context) => {
        if (owner !== undefined) {
          const currentOwner = context.state.deliverableReviewOwner;
          if (currentOwner?.kind !== "result_attempt" || currentOwner.id !== owner.attempt.id) {
            throw new ReviewExitStaleError("review owner changed before the exit");
          }
          // The task row is held FOR NO KEY UPDATE here and round admission appends
          // under the same lock, so this answer is final. A round the prelock
          // did not witness restarts the transaction with a fresh prelock.
          const live = await readCurrentResultValidationCancellationRequest(tx, {
            taskId,
            reason: REVIEW_EXIT_CANCELLATION_REASON,
          });
          if ((live?.roundId ?? null) !== (exitPrelock.request?.roundId ?? null)) {
            throw new ValidationCancellationConflictError(
              "Result validation round changed during review exit",
            );
          }
          if (live && exitPrelock.prelock) {
            written.validationCancellation = await discoverAndLockValidationCancellation(
              tx,
              live,
              exitPrelock.prelock,
            );
          }
        }
        return {
          snapshot: {
            currentPlanId: context.state.currentPlanId,
            activePlanValidationRoundId: context.state.activePlanValidationRoundId,
            currentResultId: owner === undefined ? null : owner.result.id,
            currentResultAttemptId:
              context.state.deliverableReviewOwner?.kind === "result_attempt"
                ? context.state.deliverableReviewOwner.id
                : null,
            activeResultValidationRoundId: context.state.activeResultValidationRoundId,
            currentRepositoryHead: null,
          },
          locked: context.task,
        };
      },
      onApplied: async (tx, event, context) => {
        await applyTaskOwnerMutations(tx, context.task, [
          {
            ownerKind: "task",
            ownerId: null,
            expected: {
              dormantReleasedAt: task.dormantReleasedAt,
              runtimeId: task.runtimeId,
            },
            changes: {
              dormantReleasedAt: null,
              runtimeId: wake.runtimeId,
            },
          },
          ...wake.mutations,
        ]);
        if (owner !== undefined) {
          const closed = await tx
            .update(resultAttempts)
            .set({ state: "invalidated", updatedAt: new Date() })
            .where(
              and(eq(resultAttempts.id, owner.attempt.id), eq(resultAttempts.state, "submitted")),
            )
            .returning({ id: resultAttempts.id });
          if (closed.length !== 1) {
            throw new ReviewExitStaleError("Result attempt closed before the exit");
          }
          await settlePendingAcceptanceOnAttemptExit(tx, {
            attemptId: owner.attempt.id,
            code: "result_invalidated",
          });
          const locked = written.validationCancellation;
          if (locked) {
            await applyLockedValidationCancellation(tx, locked);
            written.validationOwnerTaskIds = locked.validatorAgents.map((agent) => agent.taskId);
          }
          if (coordinator !== null) {
            const noticeAt = await noticeSlotBeforeReservedInput(
              tx,
              taskId,
              coordinator,
              opts.triggeringInput,
            );
            const queued = await insertPendingAgentInput(
              tx,
              {
                id: noticeAt === null ? ulid() : ulid(noticeAt.getTime()),
                ...(noticeAt === null ? {} : { createdAt: noticeAt }),
                taskId,
                targetAgentId: coordinator,
                payload:
                  opts.exitNotice === "goal_reopen"
                    ? formatGoalReopenedResultClosedMessage()
                    : formatResultReviewExitedMessage({ goal: task.kind === "goal" }),
                kind: "review_notice",
                refId: `result-review-exit:${owner.attempt.id}`,
                triggeringEventId: event.id,
                notificationId: `result-review-exit:${owner.attempt.id}`,
              },
              { emit: { kind: "review_notice" } },
              { ignoreConflict: true, ...(owners ? { owners } : {}) },
            );
            written.noticeEvent = queued.event ?? null;
          }
        }
        return {
          value: undefined,
          compatibilityPatch: {
            deliverableReviewOwner: null,
            attention: canonicalizeAttention(
              context.state.attention.filter((item) => item !== "deliverable_review"),
            ),
          },
        };
      },
    });
    const postcommit = {
      noticeEvent: written.noticeEvent,
      noticeAgentId: written.noticeEvent === null ? null : coordinator,
      validationOwnerTaskIds: written.validationOwnerTaskIds,
    };
    return outcome.replayed
      ? { replayed: true, eventId: outcome.event.id, ...postcommit }
      : { replayed: false, eventId: outcome.lifecycle.event.id, ...postcommit };
  } catch (error) {
    if (error instanceof TaskOwnerMutationConflictError || error instanceof ReviewExitStaleError) {
      return null;
    }
    throw error;
  }
}

/** The review owner moved under the exit's locks; nothing to exit from. */
class ReviewExitStaleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReviewExitStaleError";
  }
}

export async function resumeTaskFromReview(
  db: AppDb,
  taskId: string,
  opts: {
    userId: string;
    source: EventSource;
    commandId?: string;
    expectedRevision?: number;
    ingress?: CommandIngress;
  },
): Promise<boolean> {
  const transition = await withReviewExitPrelockRetry(db, () =>
    withNotificationPublicationTransaction(db, async (tx) =>
      resumeTaskFromReviewInTransaction(tx, taskId, {
        ...opts,
        validationPrelock: await prelockReviewExitValidation(tx, taskId),
      }),
    ),
  );
  if (transition === null || transition.replayed) return false;
  await publishCommittedTaskMutationWithoutPreImage(db, {
    taskId,
    signals: [...ASSESSMENT_RESUME_SIGNALS],
  });
  await publishAssessmentResumePostcommit(db, taskId, transition, { dispatchNotice: true });
  return true;
}

/**
 * Reopen an error closure for explicit human input through the guarded retry
 * command. Browser composer callers and authorized provider-conversation
 * ingress share this transition. Provider ingress rechecks the mapped sender
 * under the task lock before constructing the command.
 *
 * Archived tasks refuse revival. Other terminal outcomes and a replaced retry
 * owner return without a transition. A reopened task emits TaskReopened once.
 */
export type ResumeFromFailedOutcome = "reopened" | "not_applicable" | "archived" | "lost_race";

/** Reopen an error closure inside a transaction that already holds the task row lock. */
export async function reviveFailedTaskInTransaction(
  tx: Tx,
  task: typeof tasks.$inferSelect,
  opts: {
    cardPublication?: import("@/server/task-state/card-cursor").PendingCardCursorReservation;
    userId: string;
    participantUserId?: string;
    source: EventSource;
    commandId?: string;
    expectedRevision?: number;
    /** Recheck transport identity under the task lock before constructing the reopen command. */
    authorize?: (tx: Tx) => Promise<boolean>;
    /** Invalidated by the reopen command; callers re-read state and facts after it. */
    owners?: OwnerContext;
  },
): Promise<ResumeFromFailedOutcome> {
  if (task.errorArchivedAt !== null) return "archived";
  if (opts.source !== "user" && !(opts.source === "system" && isProviderConversationTask(task))) {
    return "not_applicable";
  }
  const state = await readTaskLifecycleState(tx, task.id);
  if (state === null) return "not_applicable";
  if (state.phase !== "closed" || state.outcome !== "error") return "not_applicable";
  const reopen = await findErrorRetryOwner(tx, task.id);
  if (reopen === null) return "not_applicable";
  if (opts.authorize && !(await opts.authorize(tx))) return "not_applicable";
  try {
    const transition = await runGuardedReopenCommand(tx, {
      taskId: task.id,
      ...(opts.cardPublication ? { cardPublication: opts.cardPublication } : {}),
      ...(opts.owners ? { owners: opts.owners } : {}),
      terminalEventId: reopen.eventId,
      commandId: opts.commandId ?? `retry-error:${opts.userId}:${state.transitionId}`,
      ingress: opts.source === "system" ? "slack" : "browser",
      actionOwner: { ownerKind: "task", ownerId: null },
      proposal: { type: "retry_error", toPhase: reopen.toPhase },
      afterOwnerMutations: async (ownerTx) => {
        if (opts.participantUserId)
          await recordHumanTaskAction(ownerTx, { taskId: task.id, userId: opts.participantUserId });
      },
      ownerMutations: [
        {
          ownerKind: "task",
          ownerId: null,
          expected: {
            dormantReleasedAt: task.dormantReleasedAt,
            ciGreenNotifiedAt: task.ciGreenNotifiedAt,
          },
          changes: { dormantReleasedAt: null, ciGreenNotifiedAt: null },
        },
      ],
    });
    if (transition.replayed) return "lost_race";
    if (reopen.toPhase === "setup") {
      await requestDispatch(tx, task.runtimeId);
    }
    return "reopened";
  } catch (error) {
    if (
      error instanceof StaleTaskStateRevisionError ||
      error instanceof TaskOwnerMutationConflictError
    ) {
      return "lost_race";
    }
    throw error;
  }
}

async function resumeTaskFromFailedWithCoordinator(
  db: AppDb,
  taskId: string,
  opts: {
    userId: string;
    participantUserId?: string;
    source: EventSource;
    commandId?: string;
    expectedRevision?: number;
    /** Recheck transport identity under the task lock before constructing the reopen command. */
    authorize?: (tx: Tx) => Promise<boolean>;
  },
  readCoordinator: boolean,
): Promise<{
  transition: ResumeFromFailedOutcome;
  coordinator: typeof agents.$inferSelect | null;
}> {
  const transition = await withLifecyclePolicyRetry(db, () =>
    db.transaction(async (tx) => {
      const [task] = await tx
        .select()
        .from(tasks)
        .where(eq(tasks.id, taskId))
        .for(TASK_ROW_LOCK)
        .limit(1);
      const transition =
        task === undefined
          ? ("not_applicable" as const)
          : await reviveFailedTaskInTransaction(tx, task, opts);
      const coordinator = readCoordinator ? await getCoordinatorAgentForTask(tx, taskId) : null;
      return { transition, coordinator };
    }),
  );
  if (transition.transition !== "reopened") return transition;
  await publishCommittedTaskMutationWithoutPreImage(db, {
    taskId,
    signals: [{ tag: "taskChanged" }, { tag: "taskListChanged" }],
  });
  return transition;
}

/** Reopen and read the next coordinator on the same short DB-only checkout. */
export async function resumeTaskFromFailedAndReadCoordinator(
  db: AppDb,
  taskId: string,
  opts: Parameters<typeof resumeTaskFromFailedWithCoordinator>[2],
): Promise<typeof agents.$inferSelect | null> {
  return (await resumeTaskFromFailedWithCoordinator(db, taskId, opts, true)).coordinator;
}

export async function resumeTaskFromFailed(
  db: AppDb,
  taskId: string,
  opts: Parameters<typeof resumeTaskFromFailedWithCoordinator>[2],
): Promise<ResumeFromFailedOutcome> {
  return (await resumeTaskFromFailedWithCoordinator(db, taskId, opts, false)).transition;
}

/**
 * Reopen a completed task for a specific agent and respawn that agent on a
 * fresh follow-up branch. Preserves `sessionId` so the agent's CLI conversation
 * resumes where it left off (the runtime keys worktrees by agent_id, and
 * cleanupTaskWorktrees leaves sessionId intact).
 *
 * Status flip: only the caller that wins the conditional `WHERE status='completed'`
 * UPDATE emits the UserUpdateTaskStatus event. Callers that arrive after the flip
 * (status already "running") skip the flip+event but still respawn their agent.
 *
 * `cancelled` and `failed` are out of scope — callers should check before calling.
 *
 * Provider conversations are out of scope too, and refused rather than
 * silently mishandled: a conversation must be reopened WITHOUT minting a branch
 * (see {@link reopenConversationalTaskForAgent}, which
 * `maybeReopenCoordinatorForFollowup` routes to). Keeping the two paths disjoint
 * per task also keeps this one's `followupIdx` anchor — a count of
 * `UserUpdateTaskStatus{from:'completed'}` events on the task — well-defined,
 * since the conversational helper emits an identically-shaped event.
 */
async function successfulFollowupDisposition(
  db: AppDb,
  closure: { closedEventId: string; cycle: number },
  task: typeof tasks.$inferSelect,
  agent: typeof agents.$inferSelect,
  recovery: Awaited<ReturnType<typeof readCodeTargetRecoveryClosedOwner>> = null,
): Promise<{
  ready: boolean;
  reuseRetainedScratch: boolean;
}> {
  const taskId = task.id;
  const originKey = `lifecycle:${closure.closedEventId}`;
  const recoveryCycle = recovery?.closedEventId === closure.closedEventId ? recovery.cycle : null;
  const [rows, taskAgents, terminationEvents] = await Promise.all([
    db
      .select({
        taskId: taskEffects.taskId,
        originKey: taskEffects.originKey,
        originCycle: taskEffects.originCycle,
        lastError: taskEffects.lastError,
        target: taskEffects.target,
        effectKind: taskEffects.effectKind,
        state: taskEffects.state,
        runtimeId: taskEffects.runtimeId,
        executionGeneration: taskEffects.executionGeneration,
        spawnIncarnationId: taskEffects.spawnIncarnationId,
        payload: taskEffects.payload,
      })
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.taskId, taskId),
          or(
            and(
              eq(taskEffects.originKey, originKey),
              inArray(taskEffects.effectKind, ["runtime_stop", "worktree_cleanup"]),
            ),
            // Owners past one proposal are cleaned up under the closure's continuation.
            and(
              eq(taskEffects.originCycle, closure.cycle),
              or(
                and(
                  eq(taskEffects.originKey, originKey),
                  eq(taskEffects.effectKind, "db_repair"),
                  eq(taskEffects.target, taskId),
                  sql`${taskEffects.payload}->>'repairKey' = ${terminalTeardownBackfillKey(taskId)}`,
                ),
                eq(taskEffects.effectKind, "worktree_cleanup"),
              ),
            ),
          ),
        ),
      ),
    db.select().from(agents).where(eq(agents.taskId, taskId)),
    db
      .select({ agentId: events.agentId, payload: events.payload })
      .from(events)
      .where(
        and(
          eq(events.taskId, taskId),
          inArray(events.eventType, ["AgentLifecycleExited", "AgentLifecycleSpawnFailed"]),
        ),
      ),
  ]);
  const continuation = rows.find((row) => row.effectKind === "db_repair");
  if (continuation && continuation.state !== "succeeded") {
    return { ready: false, reuseRetainedScratch: false };
  }
  const effects = rows.filter(
    (row) =>
      row.effectKind !== "db_repair" &&
      (row.originKey === originKey ||
        (continuation && isTerminalTeardownBackfillProjectionOrigin(row))),
  );
  const effectsByOwner = new Map<string, typeof effects>();
  const ownersById = new Map(taskAgents.map((owner) => [String(owner.id), owner]));
  for (const effect of effects) {
    const ownerEffects = effectsByOwner.get(effect.target) ?? [];
    ownerEffects.push(effect);
    effectsByOwner.set(effect.target, ownerEffects);
  }
  const resolveRuntimeOwner = (effect: (typeof effects)[number]) => {
    const effectOwner = ownersById.get(effect.target);
    const payload =
      typeof effect.payload === "object" && effect.payload !== null ? effect.payload : null;
    return {
      runtimeId:
        effect.runtimeId ??
        (payload && "runtimeId" in payload && typeof payload.runtimeId === "string"
          ? payload.runtimeId
          : task.runtimeId),
      executionGeneration:
        effect.executionGeneration ??
        (payload &&
        "executionGeneration" in payload &&
        typeof payload.executionGeneration === "number"
          ? payload.executionGeneration
          : (effectOwner?.executionGeneration ?? null)),
      spawnIncarnationId:
        effect.spawnIncarnationId ??
        (payload &&
        "spawnIncarnationId" in payload &&
        typeof payload.spawnIncarnationId === "string"
          ? payload.spawnIncarnationId
          : (effectOwner?.turnIncarnationId ?? null)),
    };
  };
  const ownerNeedsDisposition = (owner: typeof agents.$inferSelect) =>
    owner.runtimeId !== null ||
    owner.worktreePath.length > 0 ||
    owner.pid !== null ||
    (owner.state !== "unknown" && owner.state !== "errored");
  // A deleted runtime cannot supply a removal receipt. Only the witnessed
  // code-target recovery can start fresh after this exact owner retires.
  const settledForFollowup = (effect: (typeof effects)[number]) => {
    if (effect.state === "succeeded") return true;
    if (
      recoveryCycle === null ||
      effect.originCycle !== recoveryCycle ||
      effect.effectKind !== "worktree_cleanup" ||
      effect.state !== "dead" ||
      effect.lastError !== "source_runtime_deleted"
    )
      return false;
    const owner = ownersById.get(effect.target);
    const payload = EFFECT_INTENT_SPECS.worktree_cleanup.payloadSchema.safeParse(effect.payload);
    return (
      owner?.runtimeId === null &&
      owner.state === "unknown" &&
      owner.pid === null &&
      payload.success &&
      owner.worktreePath === payload.data.worktreePath &&
      owner.executionGeneration === payload.data.executionGeneration &&
      owner.turnIncarnationId === payload.data.spawnIncarnationId
    );
  };
  const everyOwnerCovered = taskAgents.every(
    (owner) => effectsByOwner.has(String(owner.id)) || !ownerNeedsDisposition(owner),
  );
  const everyEffectReady = effects.every((effect) => {
    if (!settledForFollowup(effect)) return false;
    if (effect.effectKind !== "runtime_stop") return true;
    const { runtimeId, executionGeneration, spawnIncarnationId } = resolveRuntimeOwner(effect);
    if (runtimeId === null || executionGeneration === null || spawnIncarnationId === null) {
      return true;
    }
    return terminationEvents.some(
      (event) =>
        event.agentId !== null &&
        String(event.agentId) === effect.target &&
        event.payload.type === "AgentLifecycleExited" &&
        event.payload.streamObsoleteReason === undefined &&
        event.payload.runtimeId === runtimeId &&
        event.payload.executionGeneration === executionGeneration &&
        event.payload.spawnIncarnationId === spawnIncarnationId,
    );
  });
  // Cleanup completion can project the coordinator to unknown before the
  // runtime reports process exit. The pinned task runtime plus the agent's
  // generation and incarnation remain the exact identity for that report.
  const coordinator = taskAgents.find((owner) => owner.wireName === "coordinator");
  // A refused target checkout launches no process. Its exact applied spawn
  // failure proves termination without an AgentExited receipt.
  const coordinatorExitReady =
    coordinator === undefined || task.runtimeId === null || coordinator.turnIncarnationId === null
      ? true
      : terminationEvents.some(
          (event) =>
            event.agentId === coordinator.id &&
            (event.payload.type === "AgentLifecycleExited" ||
              (task.codeTarget !== null &&
                coordinator.errorType === "code_target_spawn_refused" &&
                event.payload.type === "AgentLifecycleSpawnFailed")) &&
            event.payload.streamObsoleteReason === undefined &&
            event.payload.runtimeId === task.runtimeId &&
            event.payload.executionGeneration === coordinator.executionGeneration &&
            event.payload.spawnIncarnationId === coordinator.turnIncarnationId,
        );
  if (effects.length === 0) {
    return {
      ready: everyOwnerCovered,
      reuseRetainedScratch: false,
    };
  }
  // A closure can own more than one terminal effect. Code coordinators, for
  // example, stop the process and then remove the worktree. Every effect for
  // this exact owner and closure must settle before a new generation can make
  // the old cleanup stale.
  const ready = everyOwnerCovered && everyEffectReady && coordinatorExitReady;
  const reopenedOwnerEffects = effectsByOwner.get(String(agent.id)) ?? [];
  const cleanupRequired = reopenedOwnerEffects.some(
    (effect) => effect.effectKind === "worktree_cleanup",
  );
  const retainedStop = reopenedOwnerEffects.find((effect) => {
    if (effect.effectKind !== "runtime_stop" || effect.state !== "succeeded") return false;
    const retention =
      typeof effect.payload === "object" &&
      effect.payload !== null &&
      "workspaceRetention" in effect.payload &&
      typeof effect.payload.workspaceRetention === "object" &&
      effect.payload.workspaceRetention !== null
        ? effect.payload.workspaceRetention
        : null;
    const retainedPath =
      retention !== null &&
      "worktreePath" in retention &&
      typeof retention.worktreePath === "string"
        ? retention.worktreePath
        : null;
    return (
      effect.runtimeId === agent.runtimeId &&
      effect.executionGeneration === agent.executionGeneration &&
      effect.spawnIncarnationId === agent.turnIncarnationId &&
      retainedPath === agent.worktreePath
    );
  });
  return {
    ready,
    // A cleanup effect means the scratch path is not a retained owner, even if
    // a preceding stop also recorded retention metadata.
    reuseRetainedScratch: ready && !cleanupRequired && retainedStop !== undefined,
  };
}

export interface FollowupPendingInputReservation {
  id: string;
  notificationId: string;
  triggeringEventId: string;
  /**
   * Who speaks for this delivery in the transcript. The caller knows: a chat
   * composer's `UserChat` covers it, a relayed PR comment does not (it reaches
   * the wire and renders nothing), so a webhook follow-up emits its own row.
   */
  transcript: PendingInputTranscript;
  payload: string | ((newBranch: string) => string);
  kind: PendingAgentInputKind;
  refId?: string | null;
  workerAgentId?: number | null;
}

async function followupReservationOwnsCycle(
  tx: Tx,
  taskId: string,
  reservation: FollowupPendingInputReservation,
  cycle: number,
): Promise<boolean> {
  const [source] = await tx
    .select({ payload: events.payload })
    .from(events)
    .where(and(eq(events.id, reservation.triggeringEventId), eq(events.taskId, taskId)))
    .limit(1);
  return (
    source?.payload.type === "UserChat" &&
    source.payload.followupIntent?.kind === "closed_success_followup" &&
    source.payload.followupIntent.cycle === cycle
  );
}

async function claimFollowupInputEnqueue(
  tx: Tx,
  taskId: string,
  reservation: FollowupPendingInputReservation,
  cycle: number,
): Promise<boolean> {
  const [claimed] = await tx
    .update(events)
    .set({
      followupInputEnqueuedAt: new Date(),
      followupRepairAt: null,
      followupRepairClaimToken: null,
      followupRepairClaimUntil: null,
    })
    .where(
      and(
        eq(events.id, reservation.triggeringEventId),
        eq(events.taskId, taskId),
        isNull(events.followupInputEnqueuedAt),
        sql`${events.payload}->'followupIntent'->>'kind' = 'closed_success_followup'`,
        sql`(${events.payload}->'followupIntent'->>'cycle')::int = ${cycle}`,
      ),
    )
    .returning({ id: events.id });
  return claimed !== undefined;
}

interface AlreadyAuthorizedFollowupInput {
  agent: typeof agents.$inferSelect;
  event: typeof events.$inferSelect | undefined;
  changed: boolean;
  alreadyEnqueued: boolean;
}

/** Insert an input after another request has already won the same follow-up reopen. */
async function insertAlreadyAuthorizedFollowupInput(
  db: AppDb,
  taskId: string,
  reservation: FollowupPendingInputReservation,
  payload: string,
): Promise<AlreadyAuthorizedFollowupInput | null> {
  const [candidate] = await db
    .select({ projectId: tasks.projectId })
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .limit(1);
  if (!candidate) return null;
  const committed = await db.transaction(async (tx) => {
    const card = await lockTaskCardMutation(tx, {
      projectId: candidate.projectId,
      taskId,
      writerKind: "task",
    });
    const [stateRow] = await tx
      .select()
      .from(taskStates)
      .where(eq(taskStates.taskId, taskId))
      .for("update")
      .limit(1);
    if (!stateRow) {
      await cancelTaskCardMutation(tx, card);
      return null;
    }
    const state = taskStateFromRow(stateRow);
    if (
      state.phase !== "execute" ||
      !(await followupReservationOwnsCycle(tx, taskId, reservation, state.cycle - 1))
    ) {
      await cancelTaskCardMutation(tx, card);
      return null;
    }
    const owner = await getFollowupCycleOwner(tx, taskId, state.cycle);
    if (!owner) {
      await cancelTaskCardMutation(tx, card);
      return null;
    }
    const [agent] = await tx
      .select()
      .from(agents)
      .where(and(eq(agents.id, owner.agent.id), eq(agents.taskId, taskId)))
      .for("update")
      .limit(1);
    if (!agent || agent.executionGeneration !== owner.executionGeneration) {
      await cancelTaskCardMutation(tx, card);
      return null;
    }
    const enqueueClaimed = await claimFollowupInputEnqueue(
      tx,
      taskId,
      reservation,
      state.cycle - 1,
    );
    if (!enqueueClaimed) {
      const [existing] = await tx
        .select({ id: pendingAgentInputs.id })
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.notificationId, reservation.notificationId))
        .limit(1);
      await cancelTaskCardMutation(tx, card);
      return {
        agent,
        event: undefined,
        changed: false,
        alreadyEnqueued: existing === undefined,
      };
    }
    const frozen = await freezeDocumentAwareInput(tx, {
      taskId,
      agentId: agent.id,
      agentWireName: agent.wireName,
      payload,
    });
    const inserted = await insertPendingAgentInput(
      tx,
      {
        id: reservation.id,
        taskId,
        targetAgentId: agent.id,
        payload: frozen.payload,
        documentManifest: frozen.documentManifest,
        kind: reservation.kind,
        refId: reservation.refId ?? null,
        triggeringEventId: reservation.triggeringEventId,
        notificationId: reservation.notificationId,
      },
      reservation.transcript,
    );
    if (!inserted.row) throw new Error("authorized follow-up input insert returned no row");
    await recordTaskCardUpsert(tx, card);
    return { agent, event: inserted.event, changed: true, alreadyEnqueued: false };
  });
  if (!committed) return null;
  if (committed.event) await publishInsertedTaskEvent(db, committed.event);
  if (committed.changed) {
    await publishCommittedTaskMutationWithoutPreImage(db, {
      taskId,
      projectId: candidate.projectId,
      signals: [{ tag: "taskChanged" }, { tag: "agentChanged" }],
      slices: ["task", "taskState", "agents"],
    });
  }
  return committed;
}

export type CompletedTaskReopenResult =
  | {
      outcome: "reopened";
      reopened: true;
      newBranch: string;
      ownerAgentId: number;
      spawnFailed?: true;
      documentAttachmentNotices?: readonly DocumentAttachmentNoticeTrigger[];
    }
  | {
      outcome: "already_open";
      reopened: false;
      newBranch: string;
      ownerAgentId: number;
      inputAlreadyEnqueued?: true;
    }
  | {
      outcome: "blocked_pending_disposition";
      reopened: false;
      newBranch?: undefined;
      spawnFailed?: undefined;
    }
  | {
      outcome: "not_reopenable";
      reopened: false;
      newBranch?: undefined;
      spawnFailed?: undefined;
    };

export async function getFollowupCycleOwner(db: AppDb | Tx, taskId: string, cycle: number) {
  const [owner] = await db
    .select({
      agent: agents,
      branchName: taskFollowupCycleOwners.branchName,
      executionGeneration: taskFollowupCycleOwners.executionGeneration,
      reopenedEventId: taskFollowupCycleOwners.reopenedEventId,
    })
    .from(taskFollowupCycleOwners)
    .innerJoin(
      agents,
      and(
        eq(agents.id, taskFollowupCycleOwners.agentId),
        eq(agents.taskId, taskFollowupCycleOwners.taskId),
      ),
    )
    .where(
      and(eq(taskFollowupCycleOwners.taskId, taskId), eq(taskFollowupCycleOwners.cycle, cycle)),
    )
    .limit(1);
  if (!owner?.reopenedEventId) return null;
  const reopened = await followupReopenedOwnerRef(db, taskId, owner.reopenedEventId);
  const state = await readTaskLifecycleState(db, taskId);
  return state && reopenedOwnerMatchesState(reopened, state, cycle) ? owner : null;
}

async function lockReopenProjects(tx: Tx, hostId: string, target: AgentExecutionTarget) {
  const targetId = target.snapshot.projectId;
  const ids = hostId === targetId ? [hostId] : [hostId, targetId];
  const locked = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(and(inArray(projects.id, ids), eq(projects.accountId, target.project.accountId)))
    .orderBy(projects.id)
    .for("share");
  if (locked.length !== ids.length)
    throw new CodeTargetRepositoryMismatchError("The task or checkout project no longer exists");
  if (hostId !== targetId) {
    const [link] = await tx
      .select({ id: projectLinks.id })
      .from(projectLinks)
      .where(
        and(
          eq(projectLinks.accountId, target.project.accountId),
          eq(projectLinks.sourceProjectId, hostId),
          eq(projectLinks.targetProjectId, targetId),
        ),
      )
      .for("share");
    if (!link)
      throw new CodeTargetRepositoryMismatchError(
        "The checkout project link changed before reopen",
      );
  }
}

function unverifiedWritableCheckout(snapshot: typeof agents.$inferSelect.executionRepo) {
  return snapshot?.kind === "git" && !snapshot.readOnly && snapshot.verifiedOwner === undefined
    ? snapshot
    : null;
}

async function recoverReopenRepository(
  db: AppDb | Tx,
  task: typeof tasks.$inferSelect,
  agent: typeof agents.$inferSelect,
  project: AgentExecutionTarget["project"],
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

async function assertLockedReopenRepository(
  tx: Tx,
  expectedTask: typeof tasks.$inferSelect,
  agent: typeof agents.$inferSelect,
  prepared: AgentExecutionTarget,
  lockedTask?: typeof tasks.$inferSelect,
  originalSnapshot?: typeof agents.$inferSelect.executionRepo,
) {
  const task =
    lockedTask ?? (await tx.select().from(tasks).where(eq(tasks.id, expectedTask.id)).limit(1))[0];
  const snapshot = agent.executionRepo;
  if (
    !task ||
    task.projectId !== expectedTask.projectId ||
    !snapshot ||
    (originalSnapshot
      ? !isDeepStrictEqual(originalSnapshot, snapshot)
      : !snapshotsMatch(prepared.snapshot, snapshot)) ||
    agent.executionProjectId !== snapshot.projectId
  ) {
    throw new CodeTargetRepositoryMismatchError("The frozen agent checkout changed before reopen");
  }
  const scopedCodeTarget = agent.wireName === "coordinator";
  if (
    scopedCodeTarget &&
    (!isDeepStrictEqual(task.codeTarget, expectedTask.codeTarget) ||
      task.codeTargetEpoch !== expectedTask.codeTargetEpoch ||
      task.codeTargetRemoteHeadSha !== expectedTask.codeTargetRemoteHeadSha ||
      task.codeTargetAdoptFromSha !== expectedTask.codeTargetAdoptFromSha)
  )
    throw new CodeTargetRepositoryMismatchError("The code target changed before reopen");
  const current = await resolveCodeTargetExecutionTarget(task, () =>
    originalSnapshot
      ? recoverReopenRepository(tx, task, agent, prepared.project, true)
      : resolveAgentSnapshotTarget(tx, task, snapshot),
  );
  if (
    current.pinnedRepository?.ref.remoteId !== prepared.pinnedRepository?.ref.remoteId ||
    current.pinnedRepository?.baseBranch !== prepared.pinnedRepository?.baseBranch ||
    (originalSnapshot &&
      (!snapshotsMatch(prepared.snapshot, current.snapshot) ||
        current.pinnedRepository?.repoUrl !== prepared.pinnedRepository?.repoUrl))
  ) {
    throw new CodeTargetRepositoryMismatchError(
      "The selected repository or branch changed before reopen",
    );
  }
  if (scopedCodeTarget) assertCodeTargetRepository(task, current, freezeCodeTargetLaunch(task));
}

/** Handoff authority joins the shared pre-task reopen resource hook. */
function followupPrelock(
  options: IntegrationReopenOptions,
  taskId: string,
  runtimeId?: string | null,
) {
  return async (tx: Tx) => {
    if (options.authenticatedHandoffReturn) {
      await lockCanvasTaskInTransaction(tx, taskId);
      if (runtimeId) await lockRuntimeCapacity(tx, runtimeId);
      await prelockHandoffReturn(tx, options.authenticatedHandoffReturn);
    }
    await options.beforeTaskLock?.(tx);
  };
}

async function readAlreadyOpenFollowupResult(
  db: AppDb,
  taskId: string,
  pendingInput?: FollowupPendingInputReservation,
  integration?: IntegrationReopenOptions,
): Promise<Extract<CompletedTaskReopenResult, { outcome: "already_open" }> | null> {
  const state = await readTaskLifecycleState(db, taskId);
  if (state?.phase !== "execute") return null;
  const owner = await getFollowupCycleOwner(db, taskId, state.cycle);
  if (!owner) return null;
  if (
    integration &&
    (integration.integrationSettlement || integration.reopenParticipants?.length)
  ) {
    const emitted = new EmittedSystemInputs();
    const settled = await db.transaction(async (tx) => {
      await prelockReopenParticipants(tx, {
        ...integration,
        beforeTaskLock: followupPrelock(integration, taskId, owner.agent.runtimeId),
      });
      const [task] = await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, taskId))
        .for(TASK_ROW_LOCK)
        .limit(1);
      const current = await readTaskLifecycleState(tx, taskId);
      if (!task || current?.phase !== "execute") return false;
      const canonical = await getFollowupCycleOwner(tx, taskId, current.cycle);
      if (!canonical) return false;
      await applyPinnedReopenParticipants(tx, integration);
      await integration.integrationSettlement?.(tx, {
        agent: canonical.agent,
        executionGeneration: canonical.executionGeneration,
        branchName: canonical.branchName,
        emitted,
        reopening: false,
        reopenedEventId: canonical.reopenedEventId,
      });
      return true;
    });
    if (!settled) return null;
    await emitted.publish(db);
  }
  if (pendingInput) {
    const payload =
      typeof pendingInput.payload === "function"
        ? pendingInput.payload(owner.branchName)
        : pendingInput.payload;
    const authorized = await insertAlreadyAuthorizedFollowupInput(
      db,
      taskId,
      pendingInput,
      payload,
    );
    if (!authorized) return null;
    return {
      outcome: "already_open",
      reopened: false,
      newBranch: owner.branchName,
      ownerAgentId: owner.agent.id,
      ...(authorized.alreadyEnqueued ? { inputAlreadyEnqueued: true as const } : {}),
    };
  }
  return {
    outcome: "already_open",
    reopened: false,
    newBranch: owner.branchName,
    ownerAgentId: owner.agent.id,
  };
}

export function reopenCompletedTaskForAgent(
  ...args: Parameters<typeof reopenCompletedTaskForAgentInOutboxBoundary>
): ReturnType<typeof reopenCompletedTaskForAgentInOutboxBoundary> {
  return withLifecyclePolicyRetry(args[0], () =>
    withOutboxRetryBoundary(() => reopenCompletedTaskForAgentInOutboxBoundary(...args)),
  );
}

async function reopenCompletedTaskForAgentInOutboxBoundary(
  db: AppDb,
  taskId: string,
  requestedAgent: typeof agents.$inferSelect,
  opts: IntegrationReopenOptions & {
    userId: string;
    source: EventSource;
    terminalMemoryRepair?: TerminalMemoryRepairAuthority;
    recordedResultDocumentRepair?: {
      eventId: string;
      resultId: string;
      attemptId: string;
      effectId: string;
      leaseToken: string;
    };
    pendingInput?: FollowupPendingInputReservation;
    atomicInput?: AtomicFollowupInput;
  },
): Promise<CompletedTaskReopenResult> {
  // 1. Look up task and project
  const taskRows = await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
  const task = taskRows[0];
  if (!task || requestedAgent.taskId !== taskId) {
    return { outcome: "not_reopenable", reopened: false };
  }
  const agent = await getCoordinatorAgentForTask(db, taskId);
  if (!agent) return { outcome: "not_reopenable", reopened: false };
  // Closed-success follow-ups require human action or authenticated lifecycle ingress.
  // Provider deliveries, document repairs and linked handoff claims each prove their
  // authority under their admission fences; system/runtime identity alone grants none.
  const repairOwner = opts.recordedResultDocumentRepair;
  const [recordedRepair] =
    opts.source === "system" && repairOwner
      ? await db
          .select({ id: events.id })
          .from(events)
          .innerJoin(
            taskEffects,
            and(
              eq(taskEffects.id, repairOwner.effectId),
              eq(taskEffects.taskId, events.taskId),
              eq(taskEffects.target, repairOwner.attemptId),
              eq(taskEffects.effectKind, "result_document_apply"),
              eq(taskEffects.state, "leased"),
              eq(taskEffects.leaseToken, repairOwner.leaseToken),
            ),
          )
          .where(
            and(
              eq(events.id, repairOwner.eventId),
              eq(events.taskId, taskId),
              eq(events.eventType, "ResultDocumentRepairOpened"),
              sql`${events.payload}->>'repairKind' = 'post_merge'`,
              sql`${events.payload}->>'resultId' = ${repairOwner.resultId}`,
              sql`${events.payload}->>'attemptId' = ${repairOwner.attemptId}`,
            ),
          )
          .limit(1)
      : [];
  const terminalRepair =
    opts.source === "system" &&
    opts.terminalMemoryRepair &&
    (await terminalMemoryRepairMayReopen(db, taskId, opts.terminalMemoryRepair));
  if (
    opts.source !== "user" &&
    !recordedRepair &&
    !terminalRepair &&
    !(
      opts.source === "system" &&
      (opts.authenticatedIntegrationDelivery || opts.authenticatedHandoffReturn)
    )
  )
    return { outcome: "not_reopenable", reopened: false };

  // 1b. Code targets use the fenced adopt path for every retention policy.
  // Ordinary conversations use their delivery-aware reopen path instead.
  const initialState = await readTaskLifecycleState(db, taskId);
  if (
    !task.codeTarget &&
    (hasConversationRetention(task) ||
      (initialState?.phase === "closed" && initialState.closure?.cause === "conversation"))
  ) {
    return { outcome: "not_reopenable", reopened: false };
  }
  const alreadyOpen = await readAlreadyOpenFollowupResult(db, taskId, opts.pendingInput, opts);
  if (alreadyOpen !== null) return alreadyOpen;
  const recoveryClosedOwner =
    opts.source === "user" ? await readCodeTargetRecoveryClosedOwner(db, taskId) : null;
  if (
    initialState?.phase !== "closed" ||
    (initialState.outcome !== "success" && !recoveryClosedOwner)
  ) {
    return { outcome: "not_reopenable", reopened: false };
  }
  const closedWitness =
    recoveryClosedOwner ??
    (await findSuccessfulFollowupClosedOwner(db, taskId, {
      cycle: initialState.cycle,
      closureCause: initialState.closure?.cause ?? "",
      phaseChangedAt: initialState.phaseChangedAt,
    }));
  if (
    !closedWitness ||
    closedWitness.cycle !== initialState.cycle ||
    closedWitness.cause !== initialState.closure?.cause ||
    closedWitness.closedAt.getTime() !== initialState.phaseChangedAt.getTime()
  ) {
    return { outcome: "not_reopenable", reopened: false };
  }

  const projectRows = await db
    .select({
      id: projects.id,
      accountId: projects.accountId,
      slug: projects.slug,
      branchNameTemplate: projects.branchNameTemplate,
      autoResumeOnQuota: projects.autoResumeOnQuota,
    })
    .from(projects)
    .where(eq(projects.id, task.projectId))
    .limit(1);
  const project = projectRows[0];
  if (!project) return { outcome: "not_reopenable", reopened: false };
  const originalSnapshot = unverifiedWritableCheckout(agent.executionRepo);
  const executionTarget = await resolveCodeTargetExecutionTarget(task, () =>
    originalSnapshot
      ? recoverReopenRepository(db, task, agent, project)
      : resolveStoredAgentExecutionTarget(db, agent),
  );
  assertCodeTargetRepository(task, executionTarget);
  const disposition = await successfulFollowupDisposition(
    db,
    closedWitness,
    task,
    agent,
    recoveryClosedOwner,
  );
  if (!disposition.ready) {
    return (
      (await readAlreadyOpenFollowupResult(db, taskId, opts.pendingInput, opts)) ?? {
        outcome: "blocked_pending_disposition",
        reopened: false,
      }
    );
  }
  const reuseRetainedScratch =
    executionTarget.snapshot.kind === "scratch" && disposition.reuseRetainedScratch;
  const startFreshScratch = executionTarget.snapshot.kind === "scratch" && !reuseRetainedScratch;
  const [currentGeneration] = await db
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.id, agent.id), eq(agents.executionGeneration, agent.executionGeneration)))
    .limit(1);
  if (!currentGeneration) {
    return (
      (await readAlreadyOpenFollowupResult(db, taskId, opts.pendingInput, opts)) ?? {
        outcome: "not_reopenable",
        reopened: false,
      }
    );
  }

  // 3. Resolve runtime — throws McpToolError if offline; callers translate
  const rt = await resolveTaskRuntime(db, task);

  // 4a. (Fix 4) Validate adapter+model against the resolved runtime before spawning.
  // Mirrors respawnAgent (lifecycle.ts:701-718) so failures surface a clear error.
  let adapterAvailable = false;
  let modelAvailable = false;
  for (const a of rt.availableAdapters as readonly RuntimeAdapterEntry[]) {
    if (a.id === agent.agentConfig.type) {
      adapterAvailable = true;
      if (a.models.some((m) => m.id === agent.agentConfig.model)) modelAvailable = true;
    }
  }
  if (!adapterAvailable) {
    throw new McpToolError(
      `adapter "${agent.agentConfig.type}" is not available on runtime "${rt.name}" — agent "${agent.wireName}" needs to be updated`,
    );
  }
  if (!modelAvailable) {
    throw new McpToolError(
      `model "${agent.agentConfig.model}" is not available for adapter "${agent.agentConfig.type}" on runtime "${rt.name}" — agent "${agent.wireName}" needs to be updated`,
    );
  }

  const preparedAttachmentAdvance = await prepareTaskDocumentAttachmentsForFollowup(db, {
    taskId,
    providerActor:
      opts.source === "user" ? { kind: "user", userId: opts.userId } : { kind: "system" },
  });
  let committedAttachmentNotices: readonly DocumentAttachmentNoticeTrigger[] = [];
  const emitted = new EmittedSystemInputs();

  const followupIdx = Math.max(1, initialState.cycle);

  const newBranch =
    task.codeTarget?.branch ??
    (executionTarget.snapshot.kind === "scratch" || executionTarget.snapshot.readOnly
      ? ""
      : await agentBranchName(
          db,
          task,
          agent.wireName,
          `-followup-${String(followupIdx)}`,
          project.branchNameTemplate,
        ));
  const followupExecutionGeneration = agent.executionGeneration + 1;
  const wakeIncarnationId = crypto.randomUUID();
  const pendingInputPayload =
    typeof opts.pendingInput?.payload === "function"
      ? opts.pendingInput.payload(newBranch)
      : opts.pendingInput?.payload;
  const resetForFollowupInput =
    opts.pendingInput !== undefined ||
    opts.atomicInput !== undefined ||
    opts.integrationSettlement !== undefined;
  const reopenDedupeKey =
    terminalRepair && opts.terminalMemoryRepair
      ? `terminal-memory-repair:${opts.terminalMemoryRepair.effectId}:reopen`
      : opts.authenticatedHandoffReturn
        ? `handoff-return:${opts.authenticatedHandoffReturn.handoffId}:reopen`
        : opts.authenticatedIntegrationDelivery
          ? `integration-followup:${opts.authenticatedIntegrationDelivery.deliveryId}`
          : recordedRepair
            ? `result-document-repair:${recordedRepair.id}:reopen`
            : opts.pendingInput
              ? `successful-followup:input:${opts.pendingInput.triggeringEventId}`
              : `successful-followup:user:${opts.userId}:${closedWitness.closedEventId}`;
  const adoptFromSha = task.codeTarget
    ? (task.codeTargetRemoteHeadSha ?? task.codeTarget.initialHeadSha)
    : null;
  const codeTargetLaunch = task.codeTarget
    ? freezeCodeTargetLaunch({
        ...task,
        codeTargetEpoch: task.codeTargetEpoch + 1,
        codeTargetAdoptFromSha: adoptFromSha,
      })
    : undefined;

  // 7. (Fix 2) Update agent row — mirrors respawnAgent's SET clause.
  // Sets runtimeId and clears stale lifecycle flags. Retained scratch keeps its
  // provider session; fresh scratch clears the snapshot triad before spawn.
  const liveMetadataValues = {
    ...(codeTargetLaunch ? { errorType: null } : {}),
    branchName: newBranch,
    worktreePath: "",
    shutdownRequestedAt: null,
    dreamingRequestedAt: null,
    dreamingQueuedAt: null,
    ...CLEARED_RETRY_MARKER,
    goalAcceptanceFreezeToken: null,
    goalAcceptanceFreezeStopConfirmedAt: null,
    ...CLEARED_INTENTIONAL_STOP,
    ...(startFreshScratch
      ? {
          sessionId: null,
          sessionProvisional: false,
          promptSnapshot: null,
          promptSnapshotFingerprint: null,
        }
      : {}),
  };
  let liveClaim;
  try {
    liveClaim = await transitionAgentToLiveAtomically(
      db,
      {
        runtimeId: rt.id,
        agentId: agent.id,
        expectedExecutionGeneration: agent.executionGeneration,
        expectedSpawnIncarnationId: agent.turnIncarnationId,
        values: {},
        capacity: { kind: "unreserved" },
        deferCapacityToStartEffect: true,
      },
      async ({ tx, agent: snapshot, runtime, taskState: lockedStateRow }) => {
        let lockedAgent: typeof agents.$inferSelect | undefined = snapshot;
        if (opts.source === "user" && opts.userId !== "") {
          await resetCounterForUserActionInTransaction(tx, lockedAgent, {
            commandId: reopenDedupeKey,
          });
          const [current] = await tx
            .select()
            .from(agents)
            .where(eq(agents.id, snapshot.id))
            .limit(1);
          if (!current) return declineAgentLiveTransition("generation_fence_lost");
          lockedAgent = current;
        }
        if (isSpawnFailureFence(lockedAgent.errorType))
          return declineAgentLiveTransition("automatic_recovery_fenced");
        if (!lockedStateRow) return declineAgentLiveTransition("task_not_reopenable");
        const state = taskStateFromRow(lockedStateRow);
        const lifecycleState = await readTaskLifecycleState(tx, taskId);
        if (await isDirectExecuteReopen(tx, taskId, lifecycleState)) {
          return declineAgentLiveTransition("already_open");
        }
        if (
          lifecycleState?.phase !== "closed" ||
          (lifecycleState.outcome !== "success" && !recoveryClosedOwner) ||
          lifecycleState.cycle !== closedWitness.cycle ||
          lifecycleState.closure?.cause !== closedWitness.cause ||
          lifecycleState.phaseChangedAt.getTime() !== closedWitness.closedAt.getTime()
        ) {
          return declineAgentLiveTransition("task_not_reopenable");
        }
        const exactClosedOwner = await followupClosedOwnerRef(
          tx,
          taskId,
          closedWitness.closedEventId,
          recoveryClosedOwner !== null,
        );
        if (
          !exactClosedOwner ||
          exactClosedOwner.cycle !== state.cycle ||
          exactClosedOwner.cause !== lifecycleState.closure.cause ||
          exactClosedOwner.closedAt.getTime() !== state.phaseChangedAt.getTime()
        ) {
          return declineAgentLiveTransition("task_not_reopenable");
        }
        if (
          opts.pendingInput !== undefined &&
          !(await followupReservationOwnsCycle(tx, taskId, opts.pendingInput, state.cycle))
        ) {
          return declineAgentLiveTransition("task_not_reopenable");
        }
        if (opts.authenticatedHandoffReturn)
          await validateHandoffReturnEvidence(tx, taskId, opts.authenticatedHandoffReturn);
        if (opts.authenticatedIntegrationDelivery)
          await validateIntegrationReopenEvidence(
            tx,
            taskId,
            opts.authenticatedIntegrationDelivery,
          );
        await assertLockedReopenRepository(
          tx,
          task,
          lockedAgent,
          executionTarget,
          undefined,
          originalSnapshot,
        );
        if (task.codeTarget) {
          const [activePush] = await tx
            .select({ id: gitPushRequests.id })
            .from(gitPushRequests)
            .where(
              and(
                eq(gitPushRequests.taskId, taskId),
                inArray(gitPushRequests.state, ["dispatching", "awaiting_result", "running"]),
              ),
            )
            .limit(1);
          const [cleanup] = await tx
            .select({ id: taskEffects.id })
            .from(taskEffects)
            .where(
              and(
                eq(taskEffects.taskId, taskId),
                eq(taskEffects.effectKind, "worktree_cleanup"),
                eq(taskEffects.target, String(agent.id)),
                inArray(taskEffects.state, ["pending", "leased", "ambiguous"]),
              ),
            )
            .limit(1);
          if (activePush || cleanup)
            return declineAgentLiveTransition("code_target_reopen_pending_disposition");
        }
        if (
          opts.terminalMemoryRepair &&
          !(await terminalMemoryRepairMayReopen(tx, taskId, opts.terminalMemoryRepair))
        )
          throw new Error("Terminal memory repair authority changed");
        const restartBudget = automaticRestartBudget(lockedAgent);
        const wakeEffects = preallocateEffectIntents([
          {
            kind: "runtime_wake",
            target: String(lockedAgent.id),
            payload: codeTargetLaunch
              ? { reason: "code_target_reopen", restartBudget, codeTargetLaunch }
              : { reason: "successful follow-up", restartBudget, freshBranch: true },
            runtimeOwner: {
              runtimeId: rt.id,
              agentId: String(lockedAgent.id),
              executionGeneration: followupExecutionGeneration,
              spawnIncarnationId: wakeIncarnationId,
            },
          },
        ]);
        // Follow-up inputs below land before TaskReopened projects the new cycle.
        await admitClosedTaskInputsForReopen(tx, taskId);
        const reopened = await appendAndProjectTaskLifecycle(tx, {
          taskId,
          dedupeKey: reopenDedupeKey,
          previousLifecycleEventId: lockedStateRow.lastLifecycleEventId,
          source: opts.source,
          payload: {
            type: "TaskReopened",
            ...(recoveryClosedOwner
              ? { codeTargetRecoveryClosedEventId: recoveryClosedOwner.closedEventId }
              : {}),
            previousCycle: state.cycle,
            cycle: state.cycle + 1,
          },
          lockOwners: (ownerTx) => readLifecycleOwnerIds(ownerTx, taskId, state.cycle),
          onApplied: async (ownerTx, event) => {
            await applyPinnedReopenParticipants(ownerTx, opts);
            if (opts.terminalMemoryRepair)
              await adoptTerminalMemoryRepairCycle(
                ownerTx,
                taskId,
                opts.terminalMemoryRepair,
                state.cycle + 1,
              );
            const attachmentAdvance = await advanceTaskDocumentAttachmentsForFollowupInTransaction(
              ownerTx,
              {
                taskId,
                ...(opts.source === "user" ? { requestingUserId: opts.userId } : {}),
                eventActor:
                  opts.source === "user"
                    ? { kind: "user", id: opts.userId }
                    : { kind: "agent", id: lockedAgent.id },
                prepared: preparedAttachmentAdvance,
              },
            );
            committedAttachmentNotices = attachmentAdvance.notices;
            await requestCanvasSyncForTasks(ownerTx, [taskId]);
            await reserveDocumentAttachmentNoticesInTransaction(
              ownerTx,
              attachmentAdvance.notices,
              emitted,
              {
                agentId: lockedAgent.id,
                executionGeneration: followupExecutionGeneration,
              },
            );
            // The input and the launch share one transaction. Validate the
            // winning delivery against its own push before advancing the epoch.
            await opts.integrationSettlement?.(ownerTx, {
              agent: lockedAgent,
              executionGeneration: followupExecutionGeneration,
              branchName: newBranch,
              emitted,
              reopening: true,
              reopenedEventId: event.id,
            });
            if (codeTargetLaunch && adoptFromSha)
              await recordMailAdoption(
                ownerTx,
                taskId,
                state.cycle,
                codeTargetLaunch.epoch,
                adoptFromSha,
                event.id,
              );
            if (codeTargetLaunch) await beforeTagOwnerChange(ownerTx, [taskId]);
            await ownerTx
              .update(tasks)
              .set({
                dormantReleasedAt: null,
                ciGreenNotifiedAt: null,
                ...(codeTargetLaunch
                  ? {
                      codeTargetEpoch: codeTargetLaunch.epoch,
                      codeTargetAdoptFromSha: adoptFromSha,
                    }
                  : {}),
              })
              .where(eq(tasks.id, taskId));
            await ownerTx
              .update(plans)
              .set({ isCurrent: false })
              .where(and(eq(plans.taskId, taskId), eq(plans.isCurrent, true)));
            await ownerTx
              .update(validations)
              .set({ reservedRuntimeId: null })
              .where(and(eq(validations.taskId, taskId), eq(validations.status, "running")));
            if (opts.atomicInput) {
              await opts.atomicInput.commit(ownerTx, {
                agent: lockedAgent,
                executionGeneration: followupExecutionGeneration,
                spawnIncarnationId: wakeIncarnationId,
                branchName: newBranch,
                freezeInput: (payload) =>
                  freezeDocumentAwareInput(ownerTx, {
                    taskId,
                    agentId: lockedAgent.id,
                    agentWireName: lockedAgent.wireName,
                    payload,
                  }),
                emitted,
              });
            }
            // After a recorded document repair has retired its own Result, so
            // this only meets a Result nothing settled before the reopen.
            await cancelPriorCycleOpenResultInTransaction(ownerTx, {
              taskId,
              reopenedCycle: state.cycle + 1,
            });
            if (opts.pendingInput !== undefined) {
              if (
                !(await claimFollowupInputEnqueue(ownerTx, taskId, opts.pendingInput, state.cycle))
              ) {
                throw new Error("follow-up input enqueue marker already exists");
              }
              const frozen = await freezeDocumentAwareInput(ownerTx, {
                taskId,
                agentId: lockedAgent.id,
                agentWireName: lockedAgent.wireName,
                payload: pendingInputPayload ?? "",
              });
              const reserved = await insertPendingAgentInput(
                ownerTx,
                {
                  id: opts.pendingInput.id,
                  taskId,
                  targetAgentId: lockedAgent.id,
                  payload: frozen.payload,
                  documentManifest: frozen.documentManifest,
                  kind: opts.pendingInput.kind,
                  refId: opts.pendingInput.refId ?? null,
                  triggeringEventId: opts.pendingInput.triggeringEventId,
                  notificationId: opts.pendingInput.notificationId,
                },
                opts.pendingInput.transcript,
              );
              emitted.add(reserved.event);
            }
            await ownerTx.insert(taskFollowupCycleOwners).values({
              taskId,
              cycle: state.cycle + 1,
              agentId: lockedAgent.id,
              executionGeneration: followupExecutionGeneration,
              branchName: newBranch,
              closedEventId: exactClosedOwner.closedEventId,
              reopenedEventId: event.id,
            });
            await reactivateRoutingClaimsOnReopen(ownerTx, taskId);
            await carryMail(ownerTx, taskId, state.cycle);

            await armLifecycleEffects(
              ownerTx,
              {
                taskId,
                lifecycleEventId: event.id,
                originCycle: state.cycle + 1,
              },
              wakeEffects,
            );
            return { value: undefined, taskViewsChanged: true };
          },
        });
        if (!reopened.applied) {
          throw new Error("successful follow-up lifecycle fact did not apply");
        }
        if (!lockedAgent.lastLifecycleEventId) {
          throw new Error("successful follow-up coordinator has no lifecycle owner");
        }
        const spawnRequested = await appendAndProjectAgentLifecycle(tx, {
          taskId,
          agentId: lockedAgent.id,
          dedupeKey: `successful-followup-spawn:${reopened.event.id}:${String(lockedAgent.id)}`,
          previousLifecycleEventId: lockedAgent.lastLifecycleEventId,
          source: "system",
          subjectAlreadyLocked: true,
          payload: {
            type: "AgentLifecycleSpawnRequested",
            agentId: lockedAgent.id,
            runtimeId: runtime.id,
            executionGeneration: followupExecutionGeneration,
            spawnIncarnationId: wakeIncarnationId,
          },
        });
        if (!spawnRequested.applied) {
          throw new Error("successful follow-up process owner did not apply");
        }
        const [claimed] = await tx
          .update(agents)
          .set({
            ...liveMetadataValues,
            ...(originalSnapshot ? { executionRepo: executionTarget.snapshot } : {}),
            restartAttempts: resetForFollowupInput ? 0 : lockedAgent.restartAttempts,
          })
          .where(
            and(
              eq(agents.id, lockedAgent.id),
              eq(agents.taskId, taskId),
              eq(agents.executionGeneration, followupExecutionGeneration),
              eq(agents.turnIncarnationId, wakeIncarnationId),
            ),
          )
          .returning();
        if (!claimed) throw new Error("successful follow-up lost its replacement owner");
        await requestTaskDispatch(tx, taskId);

        await recordTaskCardUpsert(tx, {
          projectId: task.projectId,
          taskId,
          writerKind: "agent",
        });
        return { claimed, reopenedEventId: reopened.event.id };
      },
      {
        lockTaskStateBeforeAgent: true,
        beforeTaskLock: followupPrelock(opts, taskId, rt.id),
        afterRuntimeAuthority: async (tx) => {
          await prelockReopenParticipants(tx, {
            reviewPrelock: opts.reviewPrelock,
            reopenParticipants: opts.reopenParticipants,
          });
          await lockReopenProjects(tx, task.projectId, executionTarget);
        },
      },
    );
  } catch (error) {
    if (error instanceof LifecycleDuplicateError) {
      return (
        (await readAlreadyOpenFollowupResult(db, taskId, opts.pendingInput, opts)) ?? {
          outcome: "not_reopenable",
          reopened: false,
        }
      );
    }
    throw error;
  }
  if (liveClaim.kind !== "committed") {
    if (liveClaim.declineReason === "code_target_reopen_pending_disposition")
      return { outcome: "blocked_pending_disposition", reopened: false };
    return (
      (await readAlreadyOpenFollowupResult(db, taskId, opts.pendingInput, opts)) ?? {
        outcome: "not_reopenable",
        reopened: false,
      }
    );
  }
  await emitted.publish(db);
  await publishCommittedTaskMutationWithoutPreImage(db, {
    taskId,
    projectId: task.projectId,
    signals: [{ tag: "taskChanged" }, { tag: "taskListChanged" }, { tag: "agentChanged" }],
    ...(task.kind === "goal"
      ? {
          entitySources: ["tasks", "agents.live", "agents.detail"] as const,
        }
      : {}),
  });
  await dispatchDocumentAttachmentNotices(db, committedAttachmentNotices);
  return {
    outcome: "reopened",
    reopened: true,
    newBranch,
    ownerAgentId: agent.id,
    ...(committedAttachmentNotices.length > 0
      ? { documentAttachmentNotices: committedAttachmentNotices }
      : {}),
  };
}

/**
 * Reopen a conversation with its retained provider context. Writable Code
 * executions receive a unique fresh branch from base; Other uses scratch and
 * linked roles retain read-only execution. Code targets use fenced adoption.
 * Successful closed owners wait for terminal teardown before replacement.
 * On an open task (plan, execute, assess) a dead agent restarts in place: the
 * task lifecycle is untouched and only the agent records its new incarnation.
 */
export function reopenConversationalTaskForAgent(
  ...args: Parameters<typeof reopenConversationalTaskForAgentInOutboxBoundary>
): ReturnType<typeof reopenConversationalTaskForAgentInOutboxBoundary> {
  return withLifecyclePolicyRetry(args[0], () =>
    withOutboxRetryBoundary(() => reopenConversationalTaskForAgentInOutboxBoundary(...args)),
  );
}

async function reopenConversationalTaskForAgentInOutboxBoundary(
  db: AppDb,
  taskId: string,
  requestedAgent: typeof agents.$inferSelect,
  opts: IntegrationReopenOptions & {
    userId: string;
    source: EventSource;
    routingRuntimeId?: string;
    terminalMemoryRepair?: TerminalMemoryRepairAuthority;
    pendingInput?: FollowupPendingInputReservation;
    atomicInput?: AtomicFollowupInput;
  },
): Promise<{
  reopened: boolean;
  respawned: boolean;
  spawnFailed?: true;
  documentAttachmentNotices?: readonly DocumentAttachmentNoticeTrigger[];
}> {
  // The agent must belong to this task: this function mints an MCP JWT naming
  // `taskId`, and a mis-wired caller (the inbound path resolves its agent by
  // external id, not via `getCoordinatorAgentForTask`) must not be able to point
  // another task's agent at it.
  if (requestedAgent.taskId !== taskId) return { reopened: false, respawned: false };

  const taskRows = await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
  const task = taskRows[0];
  if (!task) return { reopened: false, respawned: false };
  // An archived failure is terminal. The binding check is the task row lock
  // inside `transitionAgentToLiveAtomically`; this one just stops the work
  // early. Duplicating the task is the way out.
  if (task.errorArchivedAt !== null) return { reopened: false, respawned: false };
  const initialState = await readTaskLifecycleState(db, taskId);
  if (
    opts.authenticatedHandoffReturn &&
    (opts.source !== "system" ||
      (initialState?.phase === "closed" && initialState.outcome !== "success"))
  )
    return { reopened: false, respawned: false };
  // A closed target always adopts through the fenced owner, regardless of the
  // caller's retention-based dispatch. System ingress cannot authorize recovery cancellation.
  if (task.codeTarget && initialState?.phase === "closed") {
    const result = await reopenCompletedTaskForAgent(db, taskId, requestedAgent, opts);
    if (result.outcome !== "reopened") return { reopened: false, respawned: false };
    return {
      reopened: true,
      respawned: true,
      ...(result.spawnFailed ? { spawnFailed: true as const } : {}),
      ...(result.documentAttachmentNotices === undefined
        ? {}
        : { documentAttachmentNotices: result.documentAttachmentNotices }),
    };
  }

  if (
    initialState?.phase === "closed" &&
    !hasConversationRetention(task) &&
    !(initialState.outcome === "success" && initialState.closure?.cause === "conversation")
  ) {
    return { reopened: false, respawned: false };
  }
  // Any phase past setup has a lifecycle to resume. Open phases (plan, execute,
  // assess) revive the agent in place; closed ones reopen.
  if (initialState === null || initialState.phase === "setup") {
    return { reopened: false, respawned: false };
  }
  if (await isDirectExecuteReopen(db, taskId, initialState)) {
    if (opts.integrationSettlement || opts.reopenParticipants?.length)
      await readAlreadyOpenFollowupResult(db, taskId, undefined, opts);
    return { reopened: false, respawned: false };
  }
  const agent =
    initialState.phase === "closed" && initialState.outcome === "success"
      ? await getCoordinatorAgentForTask(db, taskId)
      : requestedAgent;
  if (!agent) return { reopened: false, respawned: false };

  const projectRows = await db
    .select({
      id: projects.id,
      accountId: projects.accountId,
      branchNameTemplate: projects.branchNameTemplate,
      autoResumeOnQuota: projects.autoResumeOnQuota,
    })
    .from(projects)
    .where(eq(projects.id, task.projectId))
    .limit(1);
  const project = projectRows[0];
  if (!project) return { reopened: false, respawned: false };
  const codeTargetLaunch =
    agent.wireName === "coordinator" ? freezeCodeTargetLaunch(task) : undefined;
  const resolveExecutionTarget = () => resolveStoredAgentExecutionTarget(db, agent);
  const executionTarget = await (
    codeTargetLaunch
      ? resolveCodeTargetExecutionTarget(task, resolveExecutionTarget)
      : resolveExecutionTarget()
  ).catch((error) => {
    if (error instanceof ExecutionRepoSupersededError) return null;
    throw error;
  });
  if (!executionTarget) return { reopened: false, respawned: false };
  const freshConversationBranch =
    initialState.phase === "closed" &&
    !codeTargetLaunch &&
    executionTarget.snapshot.kind === "git" &&
    !executionTarget.snapshot.readOnly
      ? await agentBranchName(
          db,
          task,
          agent.wireName,
          `-followup-${crypto.randomUUID()}`,
          project.branchNameTemplate,
        )
      : null;
  const conversationBranch =
    codeTargetLaunch?.branch ?? freshConversationBranch ?? agent.branchName;
  const successfulClosed = initialState.phase === "closed" && initialState.outcome === "success";
  const successfulOwner = successfulClosed
    ? await findSuccessfulFollowupClosedOwner(db, taskId, {
        cycle: initialState.cycle,
        closureCause: initialState.closure?.cause ?? "",
        phaseChangedAt: initialState.phaseChangedAt,
      })
    : null;
  const errorOwner =
    initialState.phase === "closed" && initialState.outcome === "error"
      ? await findErrorRetryOwner(db, taskId)
      : null;
  if (successfulClosed && !successfulOwner) {
    return { reopened: false, respawned: false };
  }
  const disposition = successfulClosed
    ? successfulOwner
      ? await successfulFollowupDisposition(db, successfulOwner, task, agent)
      : { ready: false, reuseRetainedScratch: false }
    : { ready: false, reuseRetainedScratch: false };
  if (successfulClosed && !disposition.ready) {
    return { reopened: false, respawned: false };
  }
  const confirmedSuccessfulHandoff = successfulClosed;
  const closedWitness = successfulOwner
    ? { eventId: successfulOwner.closedEventId, toPhase: "execute" as const }
    : errorOwner;
  if (initialState.phase === "closed" && closedWitness === null) {
    return { reopened: false, respawned: false };
  }
  const startFreshScratch =
    confirmedSuccessfulHandoff &&
    executionTarget.snapshot.kind === "scratch" &&
    !disposition.reuseRetainedScratch;
  const followupExecutionGeneration = confirmedSuccessfulHandoff
    ? agent.executionGeneration + 1
    : agent.executionGeneration;
  const wakeIncarnationId = crypto.randomUUID();
  const [currentGeneration] = await db
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.id, agent.id), eq(agents.executionGeneration, agent.executionGeneration)))
    .limit(1);
  if (!currentGeneration) return { reopened: false, respawned: false };

  // The resting → `running` flip, deferred until nothing else can throw — see the
  // ordering note in the doc comment. Two resting statuses: `completed` (the
  // conversation was closed) and `review` (the dormancy sweep parked it).
  // `dormancyStartedAt` is cleared alongside `dormantReleasedAt` so a rest cycle
  // that was mid-flight cannot resume against a woken task.
  const flipIfResting = async (): Promise<boolean> => {
    // Review/dormancy wake is owned by the delivery choke and is not a closed
    // reopen. This helper only performs the explicit completed conversation
    // follow-up; callers reaching it after the choke already observe running.
    if (initialState.phase !== "closed") return false;
    const state = await readTaskLifecycleState(db, taskId);
    if (state?.phase !== "closed" || closedWitness === null) return false;
    try {
      const transition = await runGuardedReopenCommand(db, {
        beforeTaskLock: async (tx) => {
          await prelockReopenParticipants(tx, {
            ...opts,
            beforeTaskLock: followupPrelock(opts, taskId, agent.runtimeId ?? task.runtimeId),
          });
          await lockReopenProjects(tx, task.projectId, executionTarget);
        },
        assertReopenOwners: async (tx, lockedTask) => {
          const [lockedAgent] = await tx
            .select()
            .from(agents)
            .where(and(eq(agents.id, agent.id), eq(agents.taskId, task.id)))
            .for("share");
          if (
            !lockedAgent ||
            lockedAgent.executionGeneration !== agent.executionGeneration ||
            lockedAgent.turnIncarnationId !== agent.turnIncarnationId
          )
            throw new CodeTargetRepositoryMismatchError(
              "Agent execution owner changed before reopen",
            );
          await assertLockedReopenRepository(tx, task, lockedAgent, executionTarget, lockedTask);
        },
        taskId,
        terminalEventId: closedWitness.eventId,
        commandId: `conversation-followup:${closedWitness.eventId}:${String(agent.id)}:${String(agent.executionGeneration)}`,
        ingress: opts.source === "user" ? "browser" : "slack",
        actionOwner: { ownerKind: "task", ownerId: null },
        ...(state.outcome === "success"
          ? {
              proposal: { type: "success_followup", toPhase: "execute" } as const,
              ...(opts.authenticatedIntegrationDelivery || opts.authenticatedHandoffReturn
                ? { ingress: "integration" as const }
                : {}),
              followupOwner: {
                agentId: agent.id,
                executionGeneration: followupExecutionGeneration,
                branchName: conversationBranch,
              },
            }
          : {
              proposal: { type: "retry_error", toPhase: closedWitness.toPhase } as const,
            }),
        ownerMutations: [
          {
            ownerKind: "task",
            ownerId: null,
            expected: {
              dormantReleasedAt: task.dormantReleasedAt,
              dormancyStartedAt: task.dormancyStartedAt,
            },
            changes: { dormantReleasedAt: null, dormancyStartedAt: null },
          },
          {
            ownerKind: "agent",
            ownerId: agent.id,
            expected: { restartAttempts: agent.restartAttempts },
            changes: { restartAttempts: agent.restartAttempts },
          },
        ],
      });
      return !transition.replayed;
    } catch (error) {
      if (
        error instanceof StaleTaskStateRevisionError ||
        error instanceof TaskOwnerMutationConflictError
      ) {
        return false;
      }
      throw error;
    }
  };

  // A live PROCESS → wake the task, but leave the process alone; the caller's
  // message reaches it through the normal delivery path. Two shapes count as
  // live, and both matter:
  //   - a live STATE (anything but `unknown`/`errored`) on a connected runtime —
  //     the canonical "keep-agent-live" definition, deliberately not gated on
  //     `pid != null` so a mid-spawn `working, pid:null` row counts;
  //   - `errored` WITH a live pid on a connected runtime — an adapter can report
  //     `Errored` without its process exiting (a Codex auth failure, a quota
  //     park). `deliverOrQueueToAgent` recovers that shape by writing straight
  //     to the live PTY, and `tryAutoRespawn` refuses it outright. Respawning it
  //     here would kill an in-flight turn and, for a quota park, clear the
  //     `retryNotBefore` marker the scheduler's resume pass keys on — only
  //     an explicit user "Start" (`respawnAgent({manual:true})`) may do that,
  //     and an arriving message is not that.
  const liveState = agent.state !== "unknown" && agent.state !== "errored";
  const liveProcess = agent.state === "errored" && agent.pid != null;
  if (
    !confirmedSuccessfulHandoff &&
    (liveState || liveProcess) &&
    agent.runtimeId &&
    (await isRuntimeConnectedDb(db, agent.runtimeId))
  ) {
    return { reopened: await flipIfResting(), respawned: false };
  }

  // Throws McpToolError when no runtime is available — callers translate. This
  // is the EXPECTED failure for a conversation waking up after a long rest, so
  // it must happen before the flip: a throw leaves the task exactly as it was.
  const rt = opts.routingRuntimeId
    ? await resolveTaskRuntime(db, task, {
        agentId: agent.id,
        explicitRuntimeId: opts.routingRuntimeId,
      })
    : await resolveTaskRuntime(db, task, { agentId: agent.id });

  // Validate adapter+model against the resolved runtime before spawning, so a
  // stale agentConfig surfaces as a clear error instead of a runtime failure.
  let adapterAvailable = false;
  let modelAvailable = false;
  for (const a of rt.availableAdapters as readonly RuntimeAdapterEntry[]) {
    if (a.id === agent.agentConfig.type) {
      adapterAvailable = true;
      if (a.models.some((m) => m.id === agent.agentConfig.model)) modelAvailable = true;
    }
  }
  if (!adapterAvailable) {
    throw new McpToolError(
      `adapter "${agent.agentConfig.type}" is not available on runtime "${rt.name}" — agent "${agent.wireName}" needs to be updated`,
    );
  }
  if (!modelAvailable) {
    throw new McpToolError(
      `model "${agent.agentConfig.model}" is not available for adapter "${agent.agentConfig.type}" on runtime "${rt.name}" — agent "${agent.wireName}" needs to be updated`,
    );
  }

  if (codeTargetLaunch) {
    assertCodeTargetRepository(task, executionTarget, codeTargetLaunch);
  }

  const preparedConversationAttachmentAdvance = confirmedSuccessfulHandoff
    ? await prepareTaskDocumentAttachmentsForFollowup(db, {
        taskId,
        providerActor:
          opts.source === "user" ? { kind: "user", userId: opts.userId } : { kind: "system" },
      })
    : { providerReadyDocumentIds: [] };
  let committedConversationAttachmentNotices: readonly DocumentAttachmentNoticeTrigger[] = [];
  const emitted = new EmittedSystemInputs();

  // Expected configuration failures are behind us. The closed-cycle reopen and
  // live owner claim now share the runtime-capacity transaction below.
  let reopened = false;

  // Stop-first, mirroring `respawnAgent`. Only an `unknown` row with a stale
  // non-null pid reaches this now (a live `errored` process returned above), and
  // for that row the runtime may still be holding a handle that would fail the
  // spawn below with `agent already exists`. Mark the row `unknown` BEFORE
  // stopping so the resulting `AgentExited` skips the coordinator→failed
  // cascade; `sessionId` is left intact so the respawn still resumes the
  // transcript.
  if (agent.pid !== null && agent.runtimeId && isRuntimeConnected(agent.runtimeId)) {
    const stopped = await db.transaction(async (tx) => {
      await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, taskId)).for(TASK_ROW_LOCK);
      await tx
        .select({ id: taskStates.taskId })
        .from(taskStates)
        .where(eq(taskStates.taskId, taskId))
        .for("update");
      const [current] = await tx
        .select()
        .from(agents)
        .where(and(eq(agents.id, agent.id), eq(agents.taskId, taskId)))
        .for("update")
        .limit(1);
      if (
        !current ||
        (isSpawnFailureFence(current.errorType) && (opts.source !== "user" || opts.userId === ""))
      )
        return null;
      const rows = await tx
        .update(agents)
        .set({
          ...endedSpawnReservationValues(),
          state: "unknown",
          pid: null,
          ...stoppedAtFor("unknown"),
          ...clearResourceUsageOnProcessChange({ pid: null }),
          ...runningTimeFor("unknown"),
        })
        .where(
          and(eq(agents.id, agent.id), eq(agents.executionGeneration, agent.executionGeneration)),
        )
        .returning();
      return rows[0] ?? null;
    });
    if (stopped) {
      try {
        await executeStopAgent(stopped);
      } catch (err) {
        console.warn(
          `[review] conversational reopen: stop live process for agent ${String(agent.id)}:`,
          err,
        );
      }
    }
    if (!stopped) return { reopened: false, respawned: false };
  }

  // Scratch conversations leave `branchName` untouched; target coordinators
  // retain their authoritative branch. `agentConfig` and `sessionId` are untouched so
  // the CLI resumes the same conversation. Only human input grants a fresh
  // automatic-start budget.
  const conversationLiveValues = {
    ...endedSpawnReservationValues(),
    executionGeneration: followupExecutionGeneration,
    turnIncarnationId: wakeIncarnationId,
    worktreePath: "",
    branchName: conversationBranch,
    pid: null,
    shutdownRequestedAt: null,
    dreamingRequestedAt: null,
    dreamingQueuedAt: null,
    ...CLEARED_RETRY_MARKER,
    restartAttempts: 0,
    ...(opts.source === "user" && opts.userId !== "" ? { autoStartCount: 0 } : {}),
    resumeNudgePending: false,
    errorType: null,
    ...CLEARED_INTENTIONAL_STOP,
    ...stoppedAtFor("working"),
    ...runningTimeFor("working"),
    ...(startFreshScratch
      ? {
          sessionId: null,
          sessionProvisional: false,
          promptSnapshot: null,
          promptSnapshotFingerprint: null,
        }
      : {}),
  };
  const pendingInputPayload =
    typeof opts.pendingInput?.payload === "function"
      ? opts.pendingInput.payload("")
      : opts.pendingInput?.payload;
  const resetForFollowupInput =
    opts.pendingInput !== undefined ||
    opts.atomicInput !== undefined ||
    opts.integrationSettlement !== undefined;
  const liveClaim = await transitionAgentToLiveAtomically(
    db,
    {
      runtimeId: rt.id,
      agentId: agent.id,
      expectedExecutionGeneration: agent.executionGeneration,
      expectedRuntimeId: agent.runtimeId,
      expectedSpawnIncarnationId: agent.turnIncarnationId,
      values: conversationLiveValues,
      capacity: { kind: "unreserved" },
      deferCapacityToStartEffect: true,
    },
    async ({ tx, runtime, agent: snapshot }) => {
      await assertLockedReopenRepository(tx, task, snapshot, executionTarget);
      let lockedAgent: typeof agents.$inferSelect | undefined = snapshot;
      if (opts.source === "user" && opts.userId !== "") {
        await resetCounterForUserActionInTransaction(tx, lockedAgent, {
          commandId: `conversation-followup-reset:${wakeIncarnationId}`,
        });
        const [current] = await tx.select().from(agents).where(eq(agents.id, snapshot.id)).limit(1);
        if (!current) return declineAgentLiveTransition("generation_fence_lost");
        lockedAgent = current;
      }
      if (isSpawnFailureFence(lockedAgent.errorType))
        return declineAgentLiveTransition("automatic_recovery_fenced");
      // An unsettled launch owns this exact process identity even while the
      // runtime has not yet reported a pid. Preserve it for its dispatcher.
      if (lockedAgent.runtimeId !== null && lockedAgent.turnIncarnationId !== null) {
        const [launch] = await tx
          .select({ id: taskEffects.id })
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, taskId),
              eq(taskEffects.target, String(lockedAgent.id)),
              eq(taskEffects.runtimeId, lockedAgent.runtimeId),
              eq(taskEffects.executionGeneration, lockedAgent.executionGeneration),
              eq(taskEffects.spawnIncarnationId, lockedAgent.turnIncarnationId),
              inArray(taskEffects.effectKind, ["runtime_spawn", "runtime_wake"]),
              inArray(taskEffects.state, ["pending", "leased", "ambiguous"]),
            ),
          )
          .limit(1);
        if (launch) return declineAgentLiveTransition("spawn_already_owned");
      }
      let transition: TaskLifecycleCommandResult | null = null;
      if (initialState.phase === "closed") {
        const state = await readTaskLifecycleState(tx, taskId);
        if (state?.phase !== "closed" || state.cycle !== initialState.cycle) {
          return declineAgentLiveTransition("already_open");
        } else if (closedWitness !== null) {
          if (
            opts.pendingInput !== undefined &&
            !(await followupReservationOwnsCycle(tx, taskId, opts.pendingInput, state.cycle))
          ) {
            return declineAgentLiveTransition("task_not_reopenable");
          }
          const closedOwner = await followupClosedOwnerRef(tx, taskId, closedWitness.eventId);
          if (!closedOwner) return declineAgentLiveTransition("task_not_reopenable");
          // Attachment notices and the atomic input precede the reopen command.
          await admitClosedTaskInputsForReopen(tx, taskId);
          await applyPinnedReopenParticipants(tx, opts);
          if (confirmedSuccessfulHandoff) {
            const attachmentAdvance = await advanceTaskDocumentAttachmentsForFollowupInTransaction(
              tx,
              {
                taskId,
                ...(opts.source === "user" ? { requestingUserId: opts.userId } : {}),
                eventActor:
                  opts.source === "user"
                    ? { kind: "user", id: opts.userId }
                    : { kind: "agent", id: agent.id },
                prepared: preparedConversationAttachmentAdvance,
              },
            );
            committedConversationAttachmentNotices = attachmentAdvance.notices;
            await reserveDocumentAttachmentNoticesInTransaction(
              tx,
              attachmentAdvance.notices,
              emitted,
              { agentId: agent.id, executionGeneration: followupExecutionGeneration },
            );
          }
          let frozenPendingInput:
            | {
                payload: string;
                documentManifest: readonly FrozenDocumentManifestEntry[];
              }
            | undefined;
          if (opts.pendingInput !== undefined) {
            frozenPendingInput = await freezeDocumentAwareInput(tx, {
              taskId,
              agentId: agent.id,
              agentWireName: agent.wireName,
              payload: pendingInputPayload ?? "",
            });
          }
          if (opts.authenticatedIntegrationDelivery)
            await validateIntegrationReopenEvidence(
              tx,
              taskId,
              opts.authenticatedIntegrationDelivery,
            );
          if (opts.atomicInput) {
            await opts.atomicInput.commit(tx, {
              agent,
              executionGeneration: followupExecutionGeneration,
              spawnIncarnationId: wakeIncarnationId,
              branchName: conversationBranch,
              freezeInput: (payload) =>
                freezeDocumentAwareInput(tx, {
                  taskId,
                  agentId: agent.id,
                  agentWireName: agent.wireName,
                  payload,
                }),
              emitted,
            });
          }
          if (
            opts.terminalMemoryRepair &&
            !(await terminalMemoryRepairMayReopen(tx, taskId, opts.terminalMemoryRepair))
          )
            throw new Error("Terminal memory repair authority changed");
          transition = await runGuardedReopenCommand(tx, {
            taskId,
            terminalEventId: closedWitness.eventId,
            commandId: `conversation-followup:${closedWitness.eventId}:${String(agent.id)}:${String(agent.executionGeneration)}`,
            ingress: opts.source === "user" ? "browser" : "slack",
            actionOwner: { ownerKind: "task", ownerId: null },
            ...(state.outcome === "success"
              ? {
                  proposal: { type: "success_followup", toPhase: "execute" } as const,
                  ...(opts.authenticatedIntegrationDelivery || opts.authenticatedHandoffReturn
                    ? { ingress: "integration" as const }
                    : {}),
                  followupOwner: {
                    agentId: agent.id,
                    executionGeneration: followupExecutionGeneration,
                    branchName: conversationBranch,
                  },
                }
              : {
                  proposal: { type: "retry_error", toPhase: closedWitness.toPhase } as const,
                }),
            ownerMutations: [
              {
                ownerKind: "task",
                ownerId: null,
                expected: {
                  dormantReleasedAt: task.dormantReleasedAt,
                  dormancyStartedAt: task.dormancyStartedAt,
                },
                changes: { dormantReleasedAt: null, dormancyStartedAt: null },
              },
              {
                ownerKind: "agent",
                ownerId: agent.id,
                expected: {
                  executionGeneration: agent.executionGeneration,
                  restartAttempts: resetForFollowupInput ? 0 : agent.restartAttempts,
                  runtimeId: agent.runtimeId,
                  turnIncarnationId: agent.turnIncarnationId,
                },
                changes: {
                  executionGeneration: followupExecutionGeneration,
                  restartAttempts: resetForFollowupInput ? 0 : agent.restartAttempts,
                  runtimeId: runtime.id,
                  turnIncarnationId: wakeIncarnationId,
                },
              },
            ],
            ...(opts.authenticatedHandoffReturn
              ? { authenticatedHandoffReturn: opts.authenticatedHandoffReturn }
              : {}),
            afterOwnerMutations: async (ownerTx, reopenedEvent) => {
              await opts.integrationSettlement?.(ownerTx, {
                agent,
                executionGeneration: followupExecutionGeneration,
                branchName: conversationBranch,
                emitted,
                reopening: true,
                reopenedEventId: reopenedEvent.id,
              });
              if (opts.terminalMemoryRepair)
                await adoptTerminalMemoryRepairCycle(
                  ownerTx,
                  taskId,
                  opts.terminalMemoryRepair,
                  state.cycle + 1,
                );
              if (opts.pendingInput === undefined) return;
              if (
                !(await claimFollowupInputEnqueue(ownerTx, taskId, opts.pendingInput, state.cycle))
              ) {
                throw new Error("follow-up input enqueue marker already exists");
              }
              const queued = await insertPendingAgentInput(
                ownerTx,
                {
                  id: opts.pendingInput.id,
                  taskId,
                  targetAgentId: agent.id,
                  payload: frozenPendingInput?.payload ?? pendingInputPayload ?? "",
                  documentManifest: frozenPendingInput?.documentManifest ?? null,
                  kind: opts.pendingInput.kind,
                  refId: opts.pendingInput.refId ?? null,
                  triggeringEventId: opts.pendingInput.triggeringEventId,
                  notificationId: opts.pendingInput.notificationId,
                },
                opts.pendingInput.transcript,
              );
              emitted.add(queued.event);
            },
            effects: [
              {
                kind: "runtime_wake",
                target: String(agent.id),
                payload: {
                  reason: "conversation follow-up",
                  restartBudget: automaticRestartBudget(lockedAgent),
                  ...(freshConversationBranch ? { freshBranch: true as const } : {}),
                },
                runtimeOwner: {
                  runtimeId: runtime.id,
                  agentId: String(agent.id),
                  executionGeneration: followupExecutionGeneration,
                  spawnIncarnationId: wakeIncarnationId,
                },
              },
            ],
          });
        } else return declineAgentLiveTransition("task_not_reopenable");
      }
      // The claim clears the idle-rest marker, so the open-task launch carries
      // the budget of the row it replaces. An idle-rest wake is not a restart:
      // it neither charges nor resets the restart counters.
      const restartBudget = automaticRestartBudget(lockedAgent);
      const [claimed] = await tx
        .update(agents)
        .set({
          ...conversationLiveValues,
          ...clearResourceUsageOnProcessChange(conversationLiveValues),
          ...(initialState.phase !== "closed" && restartBudget === "none"
            ? { restartAttempts: lockedAgent.restartAttempts }
            : {}),
          runtimeId: runtime.id,
          state: "working",
        })
        .where(
          and(eq(agents.id, agent.id), eq(agents.executionGeneration, followupExecutionGeneration)),
        )
        .returning();
      if (claimed) await requestTaskDispatch(tx, taskId);
      return claimed
        ? { claimed, transition, restartBudget }
        : declineAgentLiveTransition("generation_fence_lost");
    },
    {
      beforeTaskLock: followupPrelock(opts, taskId, rt.id),
      afterRuntimeAuthority: async (tx) => {
        await prelockReopenParticipants(tx, {
          reviewPrelock: opts.reviewPrelock,
          reopenParticipants: opts.reopenParticipants,
        });
        await lockReopenProjects(tx, task.projectId, executionTarget);
      },
    },
  );
  if (liveClaim.kind !== "committed") {
    if (opts.integrationSettlement || opts.reopenParticipants?.length)
      await readAlreadyOpenFollowupResult(db, taskId, undefined, opts);
    return { reopened: false, respawned: false };
  }
  // Committed: the attachment notices above are durable, so their transcript
  // rows go out before any of the exits below.
  await emitted.publish(db);
  const claimedAgent = liveClaim.value.claimed;
  reopened = liveClaim.value.transition !== null && !liveClaim.value.transition.replayed;

  if (liveClaim.value.transition !== null) {
    await runEffectSweep(db, {
      kinds: ["runtime_wake"],
      effectIds: liveClaim.value.transition.effectIds,
      limit: 1,
    });
    if (task.runtimeId !== rt.id) await pinTaskRuntime(db, task.id, rt.id);
    await dispatchDocumentAttachmentNotices(db, committedConversationAttachmentNotices);
    return {
      reopened,
      respawned: true,
      ...(committedConversationAttachmentNotices.length > 0
        ? { documentAttachmentNotices: committedConversationAttachmentNotices }
        : {}),
    };
  }

  try {
    let renderInitialPrompt: () => Promise<string>;
    let jwtRole: "coordinator" | "worker";
    const wfRows = task.workflowId
      ? await db.select().from(workflows).where(eq(workflows.id, task.workflowId)).limit(1)
      : [];
    const wf = wfRows[0];
    if (wf && wf.coordinatorRoleId !== agent.roleId && !codeTargetLaunch) {
      jwtRole = "worker";
      renderInitialPrompt = () =>
        buildInitialPrompt(db, {
          taskId: task.id,
          projectId: project.id,
          roleId: agent.roleId,
          adapterType: agent.agentConfig.type,
          model: agent.agentConfig.model,
          executionTarget,
          wireName: agent.wireName,
        });
    } else {
      jwtRole = "coordinator";
      renderInitialPrompt = () =>
        buildCoordinatorInitialPrompt(db, {
          branchName: conversationBranch,
          taskId: task.id,
          projectId: project.id,
          roleId: agent.roleId,
          adapterType: agent.agentConfig.type,
          model: agent.agentConfig.model,
          executionTarget,
        });
    }

    const mcpSessionToken = await signMcpJwt(
      {
        sub: agent.wireName,
        task: formatTaskSessionClaim(task.number),
        projectId: project.id,
        role: jwtRole,
        executionGeneration: claimedAgent.executionGeneration,
      },
      getMcpJwtSecret(),
    );

    const initialPrompt =
      claimedAgent.sessionId !== null && claimedAgent.promptSnapshot !== null
        ? claimedAgent.promptSnapshot
        : await renderInitialPrompt();

    const [taskUser] =
      codeTargetLaunch || executionTarget.snapshot.kind === "git"
        ? await db
            .select({
              id: users.id,
              name: users.name,
              email: users.email,
              gitEmail: users.gitEmail,
            })
            .from(users)
            .where(eq(users.id, task.createdBy))
        : [];

    const linkedRepos =
      executionTarget.snapshot.kind === "scratch" &&
      (await loadAgentManagerAuthority(db, claimedAgent.id))
        ? ((await loadScratchManagerLinkedRepos(db, {
            agent: claimedAgent,
            hostProject: project,
            runtimeId: rt.id,
            actor: { userId: task.createdBy },
            prepareCredentials: true,
          })) ?? [])
        : [];
    await executeDurableSpawn({
      db,
      coordinatorRuntimeId: rt.id,
      workerAgentId: agent.id,
      executionGeneration: claimedAgent.executionGeneration,
      initialPrompt,
      mcpSessionToken,
      adapterType: agent.agentConfig.type,
      model: agent.agentConfig.model,
      effort: resolveSpawnEffort(agent.agentConfig, rt.availableAdapters),
      sessionId: claimedAgent.sessionId ?? undefined,
      codeTargetLaunch,
      linkedRepos,
      gitConfig: codeTargetLaunch
        ? await buildExecutionSpawnGitConfig(db, executionTarget, {
            worktree: (repo) => codeTargetWorktree(codeTargetLaunch, taskBaseBranch(task, repo)),
            user: taskUser,
            actor: { userId: task.createdBy },
            wireName: agent.wireName,
          })
        : executionTarget.snapshot.kind === "git"
          ? await buildExecutionSpawnGitConfig(db, executionTarget, {
              worktree: (repo) =>
                executionTarget.snapshot.readOnly
                  ? { type: "Detached", parentBranch: repo.defaultBranch }
                  : {
                      type: "Branch",
                      parentBranch: taskBaseBranch(task, repo),
                      branch: conversationBranch,
                      localStartPoint: false,
                      preserveExistingBranch: false,
                    },
              user: taskUser,
              actor: { userId: task.createdBy },
              wireName: agent.wireName,
            })
          : null,
      autoResumeOnQuota: project.autoResumeOnQuota,
      restartBudget: liveClaim.value.restartBudget,
    });
    const verification = await verifySpawnExecutionGeneration(db, {
      agentId: agent.id,
      runtimeId: rt.id,
      generation: claimedAgent.executionGeneration,
      snapshot: executionTarget.snapshot,
      worktreePath: agent.worktreePath,
    });
    if (verification === "stale") return { reopened: false, respawned: false };
  } catch (err) {
    // An uncovered repository keeps the reviewer errored until the user acts.
    const marker = err instanceof Error ? spawnFailureMarker(err) : null;
    const { value: failed } = await commitOptionalTaskCardMutation(
      db,
      {
        taskId,
        writerKind: "agent",
        signals: [{ tag: "agentChanged" }, { tag: "taskChanged" }],
      },
      async (tx) => {
        const rows = await tx
          .update(agents)
          .set({
            ...endedSpawnReservationValues(),
            state: "errored",
            pid: null,
            ...stoppedAtFor("errored"),
            ...clearResourceUsageOnProcessChange({ pid: null }),
            ...runningTimeFor("errored"),
            ...(marker ? spawnFailureMarkerFields(marker) : {}),
          })
          .where(
            and(
              eq(agents.id, agent.id),
              eq(agents.executionGeneration, followupExecutionGeneration),
            ),
          )
          .returning();
        return { changed: rows.length > 0, value: rows };
      },
    );
    if (failed.length > 0)
      await appendTaskEvent(db, {
        taskId,
        agentId: agent.id,
        eventType: "SpawnFailed",
        source: "runtime",
        payload: {
          type: "SpawnFailed",
          agentId: String(agent.id),
          error: reportPublicFailure(err, "review-spawn"),
        },
      });
    if (opts.pendingInput !== undefined) {
      await dispatchDocumentAttachmentNotices(db, committedConversationAttachmentNotices);
      return {
        reopened: true,
        respawned: false,
        spawnFailed: true,
        ...(committedConversationAttachmentNotices.length > 0
          ? { documentAttachmentNotices: committedConversationAttachmentNotices }
          : {}),
      };
    }
    if (err instanceof Error && (isRepoNotReadyError(err) || isMcpToolError(err))) throw err;
    if (err instanceof Error && isTypedRuntimeCommandError(err)) throw normalizeMcpToolError(err);
    throw new McpToolError("Spawn failed", {
      cause: err,
      failure: true,
    });
  }

  // Keep the task pin in step with where the agent actually landed, the way
  // `respawnAgent` does — a conversation resuming after a runtime recovery may
  // resolve onto a different runtime than the one the task was pinned to.
  //
  if (task.runtimeId !== rt.id) {
    await pinTaskRuntime(db, task.id, rt.id);
  }

  await dispatchDocumentAttachmentNotices(db, committedConversationAttachmentNotices);
  return {
    reopened,
    respawned: true,
    ...(committedConversationAttachmentNotices.length > 0
      ? { documentAttachmentNotices: committedConversationAttachmentNotices }
      : {}),
  };
}

/**
 * Shared reopen helper for the chat-composer procedures (sendCoordinatorInput,
 * answerUserQuestion, dismissUserQuestion). When the task is completed and the
 * coordinator exists, calls `reopenCompletedTaskForAgent`, re-fetches the agent
 * row (its branch/state/pid were rewritten), and looks up the most-recent PR
 * artifact for the follow-up header.
 *
 * A reserved composer input turns spawn failure into a repairable reopened
 * outcome. Other callers receive `McpToolError`. The explicit result separates
 * a completed handoff, an open-cycle replay, pending disposition, and refusal.
 *
 * A provider conversation uses the same explicit result with an
 * empty branch. Composer callers then deliver the original chat text without a
 * finite-task branch header.
 */
export async function maybeReopenCoordinatorForFollowup(
  db: AppDb,
  task: typeof tasks.$inferSelect,
  _project: Pick<typeof projects.$inferSelect, "id">,
  coord: typeof agents.$inferSelect,
  opts: {
    userId: string;
    source: EventSource;
    pendingUserChat?: FollowupBase & {
      id: string;
      notificationId: string;
      triggeringEventId: string;
      userText: string;
    };
    atomicInput?: AtomicFollowupInput;
  },
): Promise<
  | { outcome: "blocked_pending_disposition" }
  | { outcome: "not_reopenable" }
  | {
      outcome: "reopened" | "already_open";
      newBranch: string;
      prRef: string | undefined;
      prUrl: string | undefined;
      freshCoord: typeof agents.$inferSelect;
      spawnFailed?: true;
      inputAlreadyEnqueued?: true;
      documentAttachmentNotices?: readonly DocumentAttachmentNoticeTrigger[];
    }
> {
  const stateBefore = await readTaskLifecycleState(db, task.id);
  const [candidate] = await db
    .select({ prNumber: artifacts.prNumber, prUrl: artifacts.prUrl, refData: artifacts.refData })
    .from(artifacts)
    .where(and(eq(artifacts.taskId, task.id), eq(artifacts.type, "pr")))
    .orderBy(desc(artifacts.createdAt))
    .limit(1);
  const binding = candidate ? await readTaskBinding(db, task) : null;
  const prArt =
    candidate && binding?.kind === "pinned" && matchesTaskPr(binding, candidate) ? candidate : null;
  const provider = binding?.kind === "pinned" ? binding.verifiedOwner.provider : null;
  const prRef = prArt?.prNumber != null ? prRefLabel(provider, prArt.prNumber) : undefined;
  if (stateBefore?.phase === "execute") {
    const owner = await getFollowupCycleOwner(db, task.id, stateBefore.cycle);
    if (owner) {
      let freshOwner = owner.agent;
      const pendingUserChat = opts.pendingUserChat;
      const deliveryPayload =
        owner.branchName.length === 0 || pendingUserChat === undefined
          ? (pendingUserChat?.userText ?? "")
          : formatFollowupHeader({
              codeTargetBranch: task.codeTarget?.branch,
              prRef,
              prUrl: prArt?.prUrl ?? undefined,
              newBranch: owner.branchName,
              defaultBranch: pendingUserChat.defaultBranch,
              projectRemoteName: pendingUserChat.projectRemoteName,
              localBase: pendingUserChat.localBase,
              userText: pendingUserChat.userText,
            });
      if (pendingUserChat !== undefined) {
        const authorized = await insertAlreadyAuthorizedFollowupInput(
          db,
          task.id,
          {
            kind: "user_chat",
            id: pendingUserChat.id,
            notificationId: pendingUserChat.notificationId,
            triggeringEventId: pendingUserChat.triggeringEventId,
            transcript: { coveredByEventId: pendingUserChat.triggeringEventId },
            payload: deliveryPayload,
          },
          deliveryPayload,
        );
        if (!authorized) return { outcome: "not_reopenable" };
        freshOwner = authorized.agent;
        if (authorized.alreadyEnqueued) {
          return {
            outcome: "already_open",
            newBranch: owner.branchName,
            prRef,
            prUrl: prArt?.prUrl ?? undefined,
            freshCoord: freshOwner,
            inputAlreadyEnqueued: true,
          };
        }
      }
      return {
        outcome: "already_open",
        newBranch: owner.branchName,
        prRef,
        prUrl: prArt?.prUrl ?? undefined,
        freshCoord: freshOwner,
      };
    }
  }
  const recoveryClosedOwner =
    opts.source === "user" ? await readCodeTargetRecoveryClosedOwner(db, task.id) : null;
  if (
    stateBefore?.phase === "closed" &&
    (stateBefore.outcome === "success" || recoveryClosedOwner)
  ) {
    const closedOwner =
      recoveryClosedOwner ??
      (await findSuccessfulFollowupClosedOwner(db, task.id, {
        cycle: stateBefore.cycle,
        closureCause: stateBefore.closure?.cause ?? "",
        phaseChangedAt: stateBefore.phaseChangedAt,
      }));
    if (!closedOwner) return { outcome: "not_reopenable" };
    const disposition = await successfulFollowupDisposition(
      db,
      closedOwner,
      task,
      coord,
      recoveryClosedOwner,
    );
    if (!disposition.ready) {
      const racedOwner = await getFollowupCycleOwner(db, task.id, stateBefore.cycle + 1);
      if (racedOwner === null) {
        return { outcome: "blocked_pending_disposition" };
      }
    }
  }

  // Code targets take the adopt path below before retention-specific routing.
  // Non-target conversations reopen without minting a branch. The empty branch
  // tells composer callers to deliver the original chat text without a header.
  if (
    !task.codeTarget &&
    (stateBefore?.assessMode === "dormant" ||
      hasConversationRetention(task) ||
      (stateBefore?.phase === "closed" &&
        stateBefore.outcome === "success" &&
        stateBefore.closure?.cause === "conversation"))
  ) {
    const result = await reopenConversationalTaskForAgent(db, task.id, coord, {
      ...opts,
      ...(opts.pendingUserChat === undefined
        ? {}
        : {
            pendingInput: {
              kind: "user_chat",
              id: opts.pendingUserChat.id,
              notificationId: opts.pendingUserChat.notificationId,
              triggeringEventId: opts.pendingUserChat.triggeringEventId,
              payload: opts.pendingUserChat.userText,
              // A composer chat is the person's own turn on screen already.
              transcript: { coveredByEventId: opts.pendingUserChat.triggeringEventId },
            },
          }),
    });
    const [freshCoord] = await db.select().from(agents).where(eq(agents.id, coord.id)).limit(1);
    if (result.reopened && freshCoord) {
      return {
        outcome: "reopened",
        newBranch: "",
        prRef: undefined,
        prUrl: undefined,
        freshCoord,
        ...(result.spawnFailed ? { spawnFailed: true as const } : {}),
        ...(result.documentAttachmentNotices === undefined
          ? {}
          : { documentAttachmentNotices: result.documentAttachmentNotices }),
      };
    }
    const currentState = await readTaskLifecycleState(db, task.id);
    if ((await isDirectExecuteReopen(db, task.id, currentState)) && freshCoord) {
      return {
        outcome: "already_open",
        newBranch: "",
        prRef: undefined,
        prUrl: undefined,
        freshCoord,
      };
    }
    return { outcome: "not_reopenable" };
  }

  // May throw McpToolError — callers translate to TRPCError(PRECONDITION_FAILED)
  const reopenResult = await reopenCompletedTaskForAgent(db, task.id, coord, {
    ...opts,
    ...(opts.pendingUserChat === undefined
      ? {}
      : {
          pendingInput: {
            kind: "user_chat",
            id: opts.pendingUserChat.id,
            notificationId: opts.pendingUserChat.notificationId,
            triggeringEventId: opts.pendingUserChat.triggeringEventId,
            // A composer chat is the person's own turn on screen already.
            transcript: { coveredByEventId: opts.pendingUserChat.triggeringEventId },
            payload: (branch: string) =>
              formatFollowupHeader({
                codeTargetBranch: task.codeTarget?.branch,
                prRef,
                prUrl: prArt?.prUrl ?? undefined,
                newBranch: branch,
                defaultBranch: opts.pendingUserChat?.defaultBranch ?? null,
                projectRemoteName: opts.pendingUserChat?.projectRemoteName,
                localBase: opts.pendingUserChat?.localBase,
                userText: opts.pendingUserChat?.userText ?? "",
              }),
          },
        }),
  });
  if (reopenResult.outcome === "blocked_pending_disposition") {
    return { outcome: "blocked_pending_disposition" };
  }
  if (reopenResult.outcome === "not_reopenable") {
    return { outcome: "not_reopenable" };
  }
  if (reopenResult.outcome === "already_open") {
    const currentState = await readTaskLifecycleState(db, task.id);
    const [freshCoord] = await db
      .select()
      .from(agents)
      .where(and(eq(agents.id, reopenResult.ownerAgentId), eq(agents.taskId, task.id)))
      .limit(1);
    const owner =
      currentState?.phase === "execute"
        ? await getFollowupCycleOwner(db, task.id, currentState.cycle)
        : null;
    if (owner?.agent.id === reopenResult.ownerAgentId && freshCoord) {
      const pendingUserChat = opts.pendingUserChat;
      const deliveryPayload =
        pendingUserChat === undefined
          ? ""
          : formatFollowupHeader({
              codeTargetBranch: task.codeTarget?.branch,
              prRef,
              prUrl: prArt?.prUrl ?? undefined,
              newBranch: reopenResult.newBranch,
              defaultBranch: pendingUserChat.defaultBranch,
              projectRemoteName: pendingUserChat.projectRemoteName,
              localBase: pendingUserChat.localBase,
              userText: pendingUserChat.userText,
            });
      if (pendingUserChat !== undefined) {
        const authorized = await insertAlreadyAuthorizedFollowupInput(
          db,
          task.id,
          {
            kind: "user_chat",
            id: pendingUserChat.id,
            notificationId: pendingUserChat.notificationId,
            triggeringEventId: pendingUserChat.triggeringEventId,
            transcript: { coveredByEventId: pendingUserChat.triggeringEventId },
            payload: deliveryPayload,
          },
          deliveryPayload,
        );
        if (!authorized) return { outcome: "not_reopenable" };
        Object.assign(freshCoord, authorized.agent);
        if (authorized.alreadyEnqueued) {
          return {
            outcome: "already_open",
            newBranch: reopenResult.newBranch,
            prRef,
            prUrl: prArt?.prUrl ?? undefined,
            freshCoord,
            inputAlreadyEnqueued: true,
          };
        }
      }
      return {
        outcome: "already_open",
        newBranch: reopenResult.newBranch,
        prRef,
        prUrl: prArt?.prUrl ?? undefined,
        freshCoord,
      };
    }
    return { outcome: "not_reopenable" };
  }
  // Re-fetch coordinator row (branchName/state/pid/runtimeId were updated)
  const freshCoordRows = await db
    .select()
    .from(agents)
    .where(and(eq(agents.id, reopenResult.ownerAgentId), eq(agents.taskId, task.id)))
    .limit(1);
  const freshCoord = freshCoordRows[0];
  if (!freshCoord) return { outcome: "not_reopenable" };

  return {
    outcome: "reopened",
    newBranch: reopenResult.newBranch,
    prRef,
    prUrl: prArt?.prUrl ?? undefined,
    freshCoord,
    ...(reopenResult.spawnFailed ? { spawnFailed: true as const } : {}),
    ...(reopenResult.documentAttachmentNotices === undefined
      ? {}
      : { documentAttachmentNotices: reopenResult.documentAttachmentNotices }),
  };
}
