import {
  AgentDataRemovalPendingError,
  isAgentDataRemovalPendingError,
  removalPending,
} from "@/server/engine/agent-data-removal";
import { invalidationStopShouldResume } from "./stop-journal";
import { verifiedGitRepositorySchema } from "@/server/git/verified-repository-owner";
import { handlePrCloseEffect } from "@/server/engine/results/pr-cleanup";
import type { ChatFailureNotice, StoredFailureNotice } from "@/server/engine/chat-failure-events";
import { deliverChildStatusNotice } from "@/server/engine/child-status-notice";
import { describeLockContention } from "@/server/db/error";
import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import {
  createSendWitness,
  classifyUnsentContention,
  withUnsentDispatchContention,
  type SendWitness,
} from "./lock-contention";
import { isTaskPauseStopPayload } from "@/server/runtime/task-pause";
import { reconcileAdmittedTaskResumeOwner } from "@/server/engine/task-pause";
import { TaskExecutionPausedBeforeDispatchError } from "@/server/runtime/command-errors";
import { readTaskInputExecutionBlocked } from "@/server/task-state/input-readiness";
import { isTaskExecutionPausedError } from "@/server/runtime/command-errors";
import { recoverForkBatch } from "@/server/engine/plan";
import { activeConversationBranchRolloverSql } from "@/server/engine/results/conversation-branch-rollover-query";
import { handleConversationBranchRollover } from "@/server/engine/results/conversation-branch-rollover";
import type { ExternalFailureReport, ExternalSuccess } from "@/server/external-failure";
import { holdTeardownForClosureReviewDream } from "@/server/engine/closure-review-dream";
import { cascadeGoalTerminalForTask } from "@/server/engine/goal-terminal-cascade";
import {
  parseAgentSpawnRepairTarget,
  recoverAgentSpawn,
  isAgentSpawnRepairKey,
  parseAgentSpawnRepairKey,
  armAgentSpawnRepairInTransaction,
  dispatchAgentSpawnRepair,
  publishArmedAgentSpawnRepair,
} from "@/server/engine/spawn-repair";
import { runReplacementStartFailureRepair } from "@/server/engine/replacement-start-failure-repair";
import {
  recoverManualAgentReplacement,
  settleValidatorRestartLoss,
} from "@/server/engine/manual-agent-replacement";
import { reportGoalAnswerPropagation } from "@/server/engine/goal-answer-propagation";
import { reportParentAnswerPropagation } from "@/server/engine/parent-answer-propagation";
import {
  isDreamWakeRepairKey,
  recoverDreamWake,
  dreamWakeBlocksDelivery,
} from "@/server/engine/dream-wake";
import {
  parseValidationCancellationRepairKey,
  reportValidationCancellation,
} from "@/server/engine/validation-cancellation-notice";
import {
  parseReviewedWorkerRestRepairKey,
  requeueIdleRestInputAfterNoSend,
} from "@/server/engine/idle-agent-park";
import { reconcileReviewedWorkerRest } from "@/server/engine/results/assessment-safety";
import {
  parseRuntimeAgentExitRepairKey,
  runRuntimeAgentExitFollowup,
} from "@/server/runtime/signals";
import {
  isConversationReviveRepairKey,
  isConversationWakeRepairKey,
  recoverConversationRevive,
  recoverDormantConversationWake,
} from "@/server/engine/dormancy-wake";
import {
  parseQuestionMirrorSettlementRepairKey,
  reportQuestionMirrorSettlement,
} from "@/server/engine/question-mirror-settlement";
import {
  isGoalPlanReviewRepairKey,
  parseGoalPlanReviewRepairKey,
  reportGoalPlanReview,
} from "@/server/engine/goal-plan-review";
import {
  parseGoalResultReviewRepairKey,
  reportGoalResultReview,
} from "@/server/engine/goal-result-review";
import {
  isTerminalTeardownBackfillKey,
  parseTerminalTeardownBackfillKey,
  backfillTerminalTeardownEffects,
} from "@/server/engine/terminal-teardown-backfill";
import { runGoalPush, handleGitPushEffect } from "@/server/engine/git-push-requests";
import { dispatchPendingInputsForAgent, McpToolError } from "@/server/engine/delivery";
import {
  releaseApprovedPlan,
  releaseApprovedPlanAttempt,
  recordPlanApproval,
} from "@/server/engine/plan";
import { handleWebhookMergeConflictNotice, handleWebhookCiCompletion } from "./webhook-followups";
import { handleBrowserFollowup } from "./browser-followups";

import { handleRepositoryLineageProbe } from "@/server/engine/results/repository-lineage-probe";
import { handleResultMemberMergeEffect } from "@/server/engine/results/member-merge";
import { handleProviderMergeReconcileEffect } from "@/server/engine/results/provider-merge-reconciliation";
import { handleCommitArtifactReconcileEffect } from "@/server/task-state/effects/commit-artifact-reconcile";
import { handleResultPublishEffect } from "@/server/engine/results/publication";
import { handleTerminalMemoryRepair } from "@/server/engine/memory/terminal-repair";
import { handleRepairCoordinatorObligation } from "@/server/engine/memory/repair-coordinator";
import { handleMemoryConflictMaterialize } from "@/server/engine/memory/conflict-materialization";
import {
  handleMemoryStageDiscard,
  handleMemoryStagePublishDirect,
} from "@/server/engine/memory/stage-effects";
import { handleResultDocumentApplyEffect } from "@/server/engine/results/provider-document-application";
import { handleGoalChildReplacementRetire } from "@/server/engine/goal-child-replacement-retirement";
import { handleValidationBudgetFailure } from "@/server/engine/validation-budget-failure";
import { handleRuntimeProcessingFailure } from "@/server/engine/runtime-processing-failure";
import { handleCoordinatorExhaustionFailure } from "@/server/engine/coordinator-exhaustion";
import {
  parseGoalQuestionNotice,
  reportGoalQuestionNotice,
} from "@/server/engine/goal-question-notice";
import { lockEffectLeaseForSend, lockActiveEffectLeaseForCommit, markDispatched } from "./lease";
import { defineDispatchPolicy } from "@/server/runtime/dispatch-policy";
import { registerRuntimePolicyError } from "@/server/replica/runtime-policy-errors";
import {
  effectDispatchWitnessSchema,
  effectDispatchWitness,
  loadDispatchEffect,
} from "./dispatch-policy";
import type { SessionAuthority } from "@/server/runtime/session-authority";
import { RuntimeCapacityExhaustedError } from "@/server/task-state/runtime-capacity-error";
import { reportPublicFailure, reportRuntimeDispatchFailure } from "@/server/public-error";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import type { SpawnFailureMarker } from "@/server/engine/agent-execution-repo";
import { decryptPushAuth } from "@/server/app-secrets";
import { wireCommandId } from "@/server/runtime/command-id";
import {
  archiveRetirementCleanupSchema,
  dbRepairPayloadSchema,
  EFFECT_INTENT_SPECS,
} from "./intents";
import { effectRoutingSql } from "./lanes";
import { rearmEffect } from "./rearm";
import { isReversibleIdleRest } from "@/server/engine/idle-agent-rest";
import { handleInputInterrupt } from "./replanning-interrupt";
/** Exhaustive routing registry; unconverted Wave 1 entries remain inert. */
import { and, eq } from "drizzle-orm";
import type { TaskEffectKind } from "@/lib/task-state/effects";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import {
  agents,
  plans,
  roles,
  taskEffects,
  taskStates,
  tasks,
  validations,
  users,
  userPushSubscriptions,
} from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import type { TaskEffectRow } from "./claim";
import type { RuntimeOwnerReconciliation, RuntimeOwnerReconciliationProvider } from "./lease";
import type { EffectAmbiguityDetailInput } from "./sanitize";
import { handleRuntimeSpawnEffect, handleRuntimeWakeEffect } from "./runtime-spawn";
import { confirmGoalAcceptanceFreezeFromExit, handleRuntimeStopEffect } from "./runtime-stop";
import { resolveTaskState } from "@/server/task-state/resolve";
import { DEFAULT_NOTIFICATION_PREFS, NOTIFICATION_CATEGORIES } from "@/lib/notification-categories";
import { buildTaskTarget } from "@/server/routing/task-url";
import { getUrlPolicy } from "@/server/routing/url-policy";
import { BlockedDestinationError } from "@/server/network/public-fetch";
import { getWebPush, resolvePushUrl, sendPublicPush } from "@/server/notifications/web-push";
import { z } from "zod";
import {
  CLEANUP_PERMISSION_DENIED_PREFIX,
  cleanupTaskWorktreeEffect,
  purgeTaskDataEffect,
  purgeAgentSessionsEffect,
} from "@/server/engine/worktree-cleanup";
import {
  armMemoryGraphWork,
  recordProjectMemoryGraphDirty,
} from "@/server/scheduler/due-work-producers";
import {
  CommandAckRejectedError,
  exactAgentCommandIdentity,
  sendInputCommand,
  sendRuntimeCommand,
} from "@/server/runtime/commands";
import {
  CommandAckLostError,
  CommandNotDispatchedError,
  authorityForRuntime,
} from "@/server/runtime/connection";
import { settleRuntimeInputRefusal } from "@/server/engine/lost-runtime-commands";
import {
  recheckEffectExecution,
  type EffectExecutionFenceFailure,
  type EffectExecutionFenceField,
} from "./pre-execution";
import { EffectLeaseLostError, type EffectExecutionFence } from "./handler-fence";
import {
  isRuntimeReachableByProject,
  lockRuntimeReachabilityForProject,
} from "@/server/engine/runtime-pinning";
import { SessionSupersededError } from "@/server/runtime/session-authority";
import { settleRoundIfTerminal } from "@/server/engine/validation-rounds";
import {
  armOriginKeyEffects,
  EffectOriginConflictError,
  loadOriginKeyEffectSet,
  preallocateEffectIntents,
  stableTaskEffectOriginKey,
} from "./arm";
import { getRepositoryRoot } from "@/server/trpc/repository-root";

export type EffectHandlerResult =
  | { outcome: "succeeded"; externalSuccess?: ExternalSuccess }
  /** Handler committed its own terminal settlement atomically with its domain mutation. */
  | { outcome: "settled" }
  | { outcome: "failed"; error: string }
  | {
      outcome: "compensated";
      external?: ExternalFailureReport;
      error: string;
      settlementEffect?: TaskEffectRow;
      chatFailure?: ChatFailureNotice;
      reason?: "auto_start_cap" | "spawn_fenced";
      autoStartCount?: number;
      /** A spawn preparation failure that waits for the user. */
      marker?: SpawnFailureMarker | null;
      /** In-process diagnostic; only its safe message is persisted in the spawn result. */
      typedRuntimeFailure?: { message: string; error: Error };
    }
  | { outcome: "ambiguous"; detail: EffectAmbiguityDetailInput }
  | {
      outcome: "retryable";
      error: string;
      external?: ExternalFailureReport;
      chatFailure?: ChatFailureNotice;
      storedFailureNotice?: StoredFailureNotice;
    }
  | { outcome: "contention_waiting"; site: string }
  /** Handler atomically rearmed contention without recording a failed attempt. */
  | { outcome: "contention_deferred"; site: string }
  /** Handler atomically rearmed a dependency wait without recording a failed attempt. */
  | { outcome: "wait_deferred" }
  | {
      outcome: "waiting";
      reason: string;
      provisionWaitUntil?: Date | null;
      /** Diagnostic only, never persisted: what a handler resolved for an effect with no agent or runtime owner. */
      diagnosticOwner?: { agentId: number; runtimeId?: string };
    }
  | { outcome: "capacity_waiting"; reason: string }
  /** Handler atomically returned its lease to pending with its domain failure fact. */
  | { outcome: "retry_scheduled" }
  | { outcome: "lost_lease" }
  /** The handler settled its own parent row in the same transaction as handoff. */
  | { outcome: "already_settled" }
  /** An opted-in handler completed the effect through `context.fence` in its owner transaction. */
  | { outcome: "completed_in_handler" }
  /** An opted-in handler's in-transaction recheck rejected the effect; it wrote nothing. */
  | { outcome: "fence_rejected"; rejection: EffectExecutionFenceFailure }
  | { outcome: "not_implemented_in_wave_1" };

export interface EffectHandlerContext {
  workspaceDeletion?: import("@/server/engine/workspace-deletion").InvalidationOwner;
  sendWitness?: SendWitness;
  db: AppDb;
  now?: Date;
  /** Present when `handlerOwnsExecutionFence(effect)`: the dispatcher ran no recheck or dispatch stamp. */
  fence?: EffectExecutionFence;
  recordEffectSnapshot?: (effect: TaskEffectRow) => void;
  afterRuntimeDispatchMarked?: (effect: TaskEffectRow) => Promise<void>;
}

export type EffectHandler = (
  effect: TaskEffectRow,
  context?: EffectHandlerContext,
) => EffectHandlerResult | Promise<EffectHandlerResult>;
export type EffectHandlerRegistry = Record<TaskEffectKind, EffectHandler>;

function notImplemented(_effect: TaskEffectRow): EffectHandlerResult {
  return { outcome: "not_implemented_in_wave_1" };
}

/** Keep effect failure text safe for status readers and recovery notices. */
function effectHandlerErrorMessage(error: Error | string): string {
  if (error instanceof RuntimeCapacityExhaustedError) return error.message;
  return reportPublicFailure(error, "effect-handler");
}

async function handleWorktreeCleanup(
  effect: TaskEffectRow,
  context?: EffectHandlerContext,
): Promise<EffectHandlerResult> {
  if (context === undefined) return notImplemented(effect);
  const payload = z
    .object({
      worktreePath: z.string(),
      runtimeId: z.string().min(1).nullable(),
      executionGeneration: z.number().int().nonnegative(),
      spawnIncarnationId: z.string().min(1).nullable(),
      repository: verifiedGitRepositorySchema.optional(),
      purgeSessions: z.boolean().optional(),
      deleteAllUploads: z.boolean().optional(),
      archiveRetirement: archiveRetirementCleanupSchema.optional(),
      // Decode-only. Rows armed by a failed close before that stopped happening
      // carry it; nothing mints it any more.
      keepWorktree: z.boolean().optional(),
    })
    .strict()
    .parse(effect.payload);
  // A failed task's directories, uploads and tmp dir are never touched. This
  // row predates that rule — settle it without sending anything. Its agent, if
  // it is somehow still live, is left to the ordinary exit path.
  if (payload.keepWorktree === true) {
    return {
      outcome: "compensated",
      error: "worktree cleanup armed by a failed closure is no longer executed",
    };
  }
  const agentId = Number(effect.target);
  if (!Number.isSafeInteger(agentId) || agentId <= 0 || String(agentId) !== effect.target) {
    return {
      outcome: "compensated",
      error: "worktree cleanup is missing exact owner identity",
    };
  }

  const held = await holdTeardownForClosureReviewDream(context.db, effect);
  if (held !== null) return held;
  try {
    const cleanup = await cleanupTaskWorktreeEffect(context.db, {
      effectId: effect.id,
      taskId: effect.taskId,
      agentId,
      worktreePath: payload.worktreePath,
      runtimeId: payload.runtimeId,
      executionGeneration: payload.executionGeneration,
      spawnIncarnationId: payload.spawnIncarnationId,
      repository: payload.repository,
      purgeSessions: payload.purgeSessions,
      deleteAllUploads: payload.deleteAllUploads,
      mustStop: payload.archiveRetirement?.mustStop,
      originCycle: effect.originCycle,
      lease: effectDispatchWitness(effect),
    });
    if (cleanup.outcome === "unrecoverable") {
      return {
        outcome: "compensated",
        error:
          cleanup.code === "cleanup_permission_denied"
            ? `${CLEANUP_PERMISSION_DENIED_PREFIX}${cleanup.detail}`
            : cleanup.code,
      };
    }
    return { outcome: "succeeded" };
  } catch (error) {
    return {
      outcome: "retryable",
      error: effectHandlerErrorMessage(error instanceof Error ? error : String(error)),
    };
  }
}

async function handleTaskDataPurge(
  effect: TaskEffectRow,
  context?: { db: AppDb },
): Promise<EffectHandlerResult> {
  if (context === undefined) return notImplemented(effect);
  if (effect.target !== effect.taskId) {
    return {
      outcome: "compensated",
      error: "task data purge target does not match its task",
    };
  }
  const payload = EFFECT_INTENT_SPECS.task_data_purge.payloadSchema.parse(effect.payload);
  try {
    await purgeTaskDataEffect(context.db, {
      effectId: effect.id,
      taskId: effect.taskId,
      cycle: effect.originCycle,
      leaseToken: effect.leaseToken ?? "",
      deleteAllUploads: payload.deleteAllUploads,
      sessionOwners: payload.sessionOwners,
    });
    return { outcome: "succeeded" };
  } catch (error) {
    return {
      outcome: "retryable",
      error: effectHandlerErrorMessage(error instanceof Error ? error : String(error)),
    };
  }
}

async function handleGoalCascade(
  effect: TaskEffectRow,
  context?: { db: AppDb },
): Promise<EffectHandlerResult> {
  if (context === undefined) return notImplemented(effect);
  const payload = z
    .object({
      goalId: z.string().min(1),
      reason: z.enum(["cancelled", "completed", "failed"]).optional(),
    })
    .strict()
    .parse(effect.payload);
  if (payload.goalId !== effect.taskId || effect.target !== payload.goalId) {
    return {
      outcome: "compensated",
      error: "goal cascade target does not match its source task",
    };
  }
  const [goal] = await context.db
    .select({ id: tasks.id, projectId: tasks.projectId, kind: tasks.kind })
    .from(tasks)
    .where(eq(tasks.id, payload.goalId))
    .limit(1);
  if (!goal || (goal.kind !== "goal" && goal.kind !== "collab")) return { outcome: "succeeded" };
  const goalState = await resolveTaskState(context.db, payload.goalId);
  const reason =
    goalState?.phase !== "closed"
      ? null
      : goalState.outcome === "success"
        ? "completed"
        : goalState.outcome === "abandoned"
          ? "cancelled"
          : goalState.outcome === "error"
            ? "failed"
            : null;
  if (reason === null) {
    return {
      outcome: "compensated",
      error: "goal cascade source is not terminal",
    };
  }
  if (payload.reason !== undefined && payload.reason !== reason) {
    return {
      outcome: "compensated",
      error: "goal cascade reason does not match source outcome",
    };
  }
  if (effect.leaseToken === null) {
    return {
      outcome: "compensated",
      error: "goal cascade is missing its exact lease owner",
    };
  }
  try {
    await cascadeGoalTerminalForTask(context.db, goal, reason, `effect:${effect.id}`, {
      kind: "effect_callback",
      effectId: effect.id,
      leaseToken: effect.leaseToken,
    });
    return { outcome: "succeeded" };
  } catch (error) {
    return {
      outcome: "retryable",
      error: effectHandlerErrorMessage(error instanceof Error ? error : String(error)),
    };
  }
}

/** Persisted hint compatibility: validate identity and settle without reading queue storage. */
function handleQueueHint(effect: TaskEffectRow): EffectHandlerResult {
  const payload = z
    .object({ queueId: z.string().min(1) })
    .strict()
    .parse(effect.payload);
  if (payload.queueId !== effect.target) {
    return {
      outcome: "compensated",
      error: "queue hint target does not match payload",
    };
  }
  return { outcome: "succeeded" };
}

async function handleAgentSpawnRequest(
  effect: TaskEffectRow,
  context: EffectHandlerContext,
): Promise<EffectHandlerResult> {
  const identity = parseAgentSpawnRepairTarget(effect.target);
  if (identity === null) {
    return {
      outcome: "compensated",
      error: "agent spawn request has an invalid identity",
    };
  }
  try {
    const result = await recoverAgentSpawn(context.db, {
      taskId: effect.taskId,
      identity,
      effect,
      ...(context.fence === undefined ? {} : { fence: context.fence }),
    });
    if (result.outcome === "already_settled") return { outcome: "already_settled" };
    if (result.outcome === "completed_in_handler") return { outcome: "completed_in_handler" };
    if (result.outcome === "fence_rejected") return result;
    if (result.outcome === "wait_deferred" || result.outcome === "lost_lease") return result;
    if (result.outcome === "waiting") return result;
    if (result.outcome === "retryable") return { outcome: "retryable", error: result.reason };
    return { outcome: "compensated", error: result.reason };
  } catch (error) {
    if (error instanceof UnsentDispatchContentionError)
      return { outcome: "contention_waiting", site: error.site };
    if (error instanceof EffectLeaseLostError) return { outcome: "lost_lease" };
    return {
      outcome: "retryable",
      error: effectHandlerErrorMessage(error instanceof Error ? error : String(error)),
    };
  }
}

async function handleDbRepair(
  effect: TaskEffectRow,
  context?: EffectHandlerContext,
): Promise<EffectHandlerResult> {
  if (context === undefined) return notImplemented(effect);
  const payload = dbRepairPayloadSchema.parse(effect.payload);
  const { repairKey } = payload;
  if (repairKey.startsWith("child_status:")) {
    return deliverChildStatusNotice(context.db, effect, repairKey.slice("child_status:".length));
  }
  if (repairKey.startsWith("task_pause_resume:")) {
    const ownerId = payload.taskPauseResume?.resumeOwnerId;
    if (!ownerId || repairKey !== `task_pause_resume:${ownerId}`)
      return { outcome: "compensated", error: "Task resume repair owner mismatch" };
    return reconcileAdmittedTaskResumeOwner(context.db, ownerId);
  }
  const questionNotice = parseGoalQuestionNotice(repairKey);
  if (questionNotice) {
    if (
      questionNotice.childTaskId !== effect.taskId ||
      effect.originKey !== `goal_question_notice:${questionNotice.questionId}`
    )
      return { outcome: "compensated", error: "question notice identity mismatch" };
    await reportGoalQuestionNotice(context.db, { ...questionNotice, goalTaskId: effect.target });
    return { outcome: "succeeded" };
  }

  if (repairKey.startsWith("replacement_start_failure:")) {
    const failure = payload.replacementStartFailure;
    if (
      !failure ||
      repairKey !== `replacement_start_failure:${failure.identity.id}` ||
      effect.target !== effect.taskId
    )
      return { outcome: "compensated", error: "replacement failure repair owner mismatch" };

    return runReplacementStartFailureRepair(context.db, effect, failure);
  }
  if (repairKey.startsWith("manual_replacement:")) {
    return recoverManualAgentReplacement(context.db, effect);
  }
  if (repairKey.startsWith("validator_restart_loss:")) {
    return settleValidatorRestartLoss(context.db, effect);
  }
  if (repairKey.startsWith("goal_answer_propagation:")) {
    const answer = payload.goalAnswerPropagation;
    if (
      !answer ||
      repairKey !== `goal_answer_propagation:${answer.goalieTodoId}` ||
      effect.target !== effect.taskId
    ) {
      return { outcome: "compensated", error: "goal answer propagation owner mismatch" };
    }
    try {
      await reportGoalAnswerPropagation(context.db, effect.taskId, answer);
      return { outcome: "succeeded" };
    } catch (error) {
      return {
        outcome: "retryable",
        error: effectHandlerErrorMessage(error instanceof Error ? error : String(error)),
      };
    }
  }

  if (repairKey.startsWith("parent_answer_propagation:")) {
    const answer = payload.parentAnswerPropagation;
    if (
      !answer ||
      repairKey !== `parent_answer_propagation:${answer.mirrorTodoId}` ||
      effect.target !== effect.taskId
    ) {
      return { outcome: "compensated", error: "parent answer propagation owner mismatch" };
    }
    try {
      await reportParentAnswerPropagation(context.db, effect.taskId, answer);
      return { outcome: "succeeded" };
    } catch (error) {
      return {
        outcome: "retryable",
        error: effectHandlerErrorMessage(error instanceof Error ? error : String(error)),
      };
    }
  }

  if (repairKey.startsWith("fork_batch:")) return recoverForkBatch(context.db, effect);

  if (isDreamWakeRepairKey(repairKey)) return recoverDreamWake(context.db, effect);

  const cancellation = parseValidationCancellationRepairKey(repairKey);
  if (cancellation !== null) {
    if (effect.target !== effect.taskId)
      return { outcome: "compensated", error: "validation cancellation task mismatch" };
    try {
      await reportValidationCancellation(context.db, effect.taskId, cancellation);
      return { outcome: "succeeded" };
    } catch (error) {
      return {
        outcome: "retryable",
        error: effectHandlerErrorMessage(error instanceof Error ? error : String(error)),
      };
    }
  }

  if (parseReviewedWorkerRestRepairKey(repairKey) !== null) {
    const agentId = Number(effect.target);
    if (!Number.isSafeInteger(agentId) || agentId <= 0)
      return { outcome: "compensated", error: "reviewed worker rest target is not an agent" };
    try {
      await reconcileReviewedWorkerRest(context.db, effect.taskId, agentId);
      return { outcome: "succeeded" };
    } catch (error) {
      return {
        outcome: "retryable",
        error: effectHandlerErrorMessage(error instanceof Error ? error : String(error)),
      };
    }
  }

  const exitEventId = parseRuntimeAgentExitRepairKey(repairKey);
  if (exitEventId !== null) {
    try {
      const outcome = await runRuntimeAgentExitFollowup(
        context.db,
        exitEventId,
        effect.target,
        context.fence === undefined
          ? undefined
          : {
              effect,
              fence: context.fence,
              ...(context.recordEffectSnapshot === undefined
                ? {}
                : { recordEffectSnapshot: context.recordEffectSnapshot }),
            },
      );
      if (outcome === "succeeded") return { outcome: "succeeded" };
      if (outcome === "completed_in_handler") return { outcome: "completed_in_handler" };
      if (outcome === "invalid")
        return { outcome: "compensated", error: "runtime exit repair identity is inconsistent" };
      return { outcome: "fence_rejected", rejection: outcome.rejected };
    } catch (error) {
      if (error instanceof EffectLeaseLostError) return { outcome: "lost_lease" };
      return {
        outcome: "retryable",
        error: effectHandlerErrorMessage(error instanceof Error ? error : String(error)),
      };
    }
  }

  if (isConversationReviveRepairKey(repairKey)) {
    const targetAgentId = Number(effect.target);
    if (
      !Number.isSafeInteger(targetAgentId) ||
      targetAgentId <= 0 ||
      String(targetAgentId) !== effect.target
    ) {
      return {
        outcome: "compensated",
        error: "conversation revive repair has an invalid agent",
      };
    }
    try {
      const [routing] = await context.db
        .select({ runtimeId: effectRoutingSql("db_repair") })
        .from(taskEffects)
        .where(eq(taskEffects.id, effect.id))
        .limit(1);
      const revived = await recoverConversationRevive(context.db, {
        taskId: effect.taskId,
        targetAgentId,
        repairKey,
        routingRuntimeId: routing?.runtimeId ?? undefined,
      });
      switch (revived) {
        case "retryable_not_started":
          return {
            outcome: "waiting",
            reason: "conversation revive could not start the agent yet",
            diagnosticOwner: { agentId: targetAgentId, runtimeId: routing?.runtimeId ?? undefined },
          };
        case "revived":
        case "already_converged":
          return { outcome: "succeeded" };
      }
    } catch (error) {
      return {
        outcome: "retryable",
        error: effectHandlerErrorMessage(error instanceof Error ? error : String(error)),
      };
    }
  }
  if (isConversationWakeRepairKey(repairKey)) {
    const targetAgentId = Number(effect.target);
    if (
      !Number.isSafeInteger(targetAgentId) ||
      targetAgentId <= 0 ||
      String(targetAgentId) !== effect.target
    ) {
      return {
        outcome: "compensated",
        error: "conversation wake repair has an invalid agent",
      };
    }
    if (effect.leaseToken === null) return { outcome: "lost_lease" };
    try {
      const recovered = await recoverDormantConversationWake(context.db, {
        taskId: effect.taskId,
        targetAgentId,
        repairKey,
        lease: { id: effect.id, leaseToken: effect.leaseToken },
      });
      if (typeof recovered === "object") {
        if ("refused" in recovered) return { outcome: "compensated", error: recovered.refused };
        const [deferred] = await rearmEffect(context.db, effect.id, {
          availableAt: recovered.waitForRetryAt,
          predicate: and(
            eq(taskEffects.state, "leased"),
            eq(taskEffects.leaseToken, effect.leaseToken),
          ),
          changes: { lastError: "conversation wake waits for the agent retry marker" },
        });
        return deferred ? { outcome: "retry_scheduled" } : { outcome: "lost_lease" };
      }
      switch (recovered) {
        case "waiting_cleanup":
          return {
            outcome: "waiting",
            reason: "Waiting for invalidated execution cleanup",
            diagnosticOwner: { agentId: targetAgentId },
          };
        case "retryable_no_runtime":
          return {
            outcome: "waiting",
            reason: "conversation wake has no eligible connected runtime candidates",
            diagnosticOwner: { agentId: targetAgentId },
          };
        case "retryable_inadmissible":
          return {
            outcome: "retryable",
            error: "eligible runtime candidates became inadmissible during conversation wake",
          };
        case "settled_without_wake":
          return { outcome: "settled" };
        case "lost_lease":
          return { outcome: "lost_lease" };
        case "recovered":
        case "already_converged":
          return { outcome: "succeeded" };
      }
    } catch (error) {
      return {
        outcome: "retryable",
        error: effectHandlerErrorMessage(error instanceof Error ? error : String(error)),
      };
    }
  }

  if (isAgentSpawnRepairKey(repairKey)) {
    const fromKey = parseAgentSpawnRepairKey(repairKey);
    const fromTarget = parseAgentSpawnRepairTarget(effect.target);
    if (
      fromKey === null ||
      fromTarget === null ||
      fromKey.agentId !== fromTarget.agentId ||
      fromKey.executionGeneration !== fromTarget.executionGeneration
    ) {
      // The unique index fences `target`, so a key that disagrees with it would
      // let a second claim exist for one generation. Refuse rather than spawn.
      return {
        outcome: "compensated",
        error: "agent spawn repair identity is inconsistent",
      };
    }
    try {
      const recovered = await recoverAgentSpawn(context.db, {
        taskId: effect.taskId,
        identity: fromKey,
        effect,
      });
      switch (recovered.outcome) {
        case "wait_deferred":
        case "lost_lease":
          return recovered;
        case "already_settled":
          return { outcome: "already_settled" };
        case "retryable":
          return {
            outcome: "retryable",
            error: `agent spawn deferred: ${recovered.reason}`,
          };
        case "refused":
          return { outcome: "compensated", error: recovered.reason };
      }
    } catch (error) {
      if (error instanceof UnsentDispatchContentionError)
        return { outcome: "contention_waiting", site: error.site };
      return {
        outcome: "retryable",
        error: effectHandlerErrorMessage(error instanceof Error ? error : String(error)),
      };
    }
  }

  const mirroredQuestionId = parseQuestionMirrorSettlementRepairKey(repairKey);
  if (mirroredQuestionId !== null) {
    try {
      await reportQuestionMirrorSettlement(context.db, {
        childTaskId: effect.taskId,
        parentTaskId: effect.target,
        questionId: mirroredQuestionId,
      });
      return { outcome: "succeeded" };
    } catch (error) {
      return {
        outcome: "retryable",
        error: effectHandlerErrorMessage(error instanceof Error ? error : String(error)),
      };
    }
  }

  if (isGoalPlanReviewRepairKey(repairKey)) {
    const identity = parseGoalPlanReviewRepairKey(repairKey);
    if (identity === null || identity.childTaskId !== effect.taskId) {
      return { outcome: "compensated", error: "goal plan review identity is inconsistent" };
    }
    try {
      const reported = await reportGoalPlanReview(context.db, {
        childTaskId: identity.childTaskId,
        goalTaskId: effect.target,
        planId: identity.planId,
      });
      // A stale hold is settled: the Plan it describes no longer waits.
      return reported.outcome === "refused"
        ? { outcome: "compensated", error: reported.reason }
        : { outcome: "succeeded" };
    } catch (error) {
      return {
        outcome: "retryable",
        error: effectHandlerErrorMessage(error instanceof Error ? error : String(error)),
      };
    }
  }

  const resultReview = parseGoalResultReviewRepairKey(repairKey);
  if (resultReview !== null) {
    if (resultReview.childTaskId !== effect.taskId) {
      return { outcome: "compensated", error: "goal Result review identity is inconsistent" };
    }
    try {
      const reported = await reportGoalResultReview(
        context.db,
        { ...resultReview, goalTaskId: effect.target },
        context.fence === undefined
          ? undefined
          : {
              fence: context.fence,
              ...(context.recordEffectSnapshot === undefined
                ? {}
                : { recordEffectSnapshot: context.recordEffectSnapshot }),
            },
      );
      if (typeof reported === "object")
        return { outcome: "fence_rejected", rejection: reported.rejected };
      return { outcome: "succeeded" };
    } catch (error) {
      if (error instanceof EffectLeaseLostError) return { outcome: "lost_lease" };
      return {
        outcome: "retryable",
        error: effectHandlerErrorMessage(error instanceof Error ? error : String(error)),
      };
    }
  }

  if (isTerminalTeardownBackfillKey(repairKey)) {
    const taskId = parseTerminalTeardownBackfillKey(repairKey);
    if (taskId === null || taskId !== effect.taskId || effect.target !== effect.taskId) {
      return {
        outcome: "compensated",
        error: "terminal teardown backfill identity is inconsistent",
      };
    }
    try {
      const armed = await backfillTerminalTeardownEffects(context.db, {
        taskId,
        originCycle: effect.originCycle,
        exactStops: payload.exactStops,
      });
      switch (armed.outcome) {
        case "complete":
          return { outcome: "succeeded" };
        case "armed":
          // More owners than one proposal can carry: stay pending so the outbox
          // brings us back for the next chunk.
          return armed.remaining
            ? {
                outcome: "retryable",
                error: `armed ${String(armed.count)} teardown intents, more remain`,
              }
            : { outcome: "succeeded" };
        case "refused":
          return { outcome: "compensated", error: armed.reason };
      }
    } catch (error) {
      return {
        outcome: "retryable",
        error: effectHandlerErrorMessage(error instanceof Error ? error : String(error)),
      };
    }
  }
  const prefix = "chunk_graph:";
  if (!repairKey.startsWith(prefix) || repairKey.length === prefix.length) {
    return {
      outcome: "compensated",
      error: `unknown durable repair key ${repairKey}`,
    };
  }
  try {
    const projectId = repairKey.slice(prefix.length);
    await context.db.transaction((tx) => recordProjectMemoryGraphDirty(tx, projectId));
    await armMemoryGraphWork(context.db, projectId);
    return { outcome: "succeeded" };
  } catch (error) {
    return {
      outcome: "retryable",
      error: effectHandlerErrorMessage(error instanceof Error ? error : String(error)),
    };
  }
}

async function handleValidationRuntimeDeletedNotice(
  effect: TaskEffectRow,
  context?: { db: AppDb },
): Promise<EffectHandlerResult> {
  if (context === undefined) return notImplemented(effect);
  const payload = z
    .object({ validationId: z.string().min(1), runtimeId: z.string().min(1) })
    .strict()
    .parse(effect.payload);
  try {
    await settleRoundIfTerminal(context.db, {
      validationId: payload.validationId,
      status: "unavailable",
      unavailableCode: "runtime_deleted",
      unavailableReason: `Runtime '${payload.runtimeId}' was deleted.`,
    });
    return { outcome: "succeeded" };
  } catch (error) {
    return {
      outcome: "retryable",
      error: effectHandlerErrorMessage(error instanceof Error ? error : String(error)),
    };
  }
}

class RuntimeInputOwnerStaleError extends Error {
  constructor(field: EffectExecutionFenceField) {
    super(`runtime_input lost its exact ${field} owner before dispatch`);
    this.name = "RuntimeInputOwnerStaleError";
  }
}

/** The agent row has no committed process yet; input waits for AgentSpawned. */
class RuntimeInputAwaitingProcessError extends Error {
  constructor() {
    super("runtime_input waits for AgentSpawned process evidence");
    this.name = "RuntimeInputAwaitingProcessError";
  }
}

class RuntimeInputPostMarkerAuthorityError extends Error {
  constructor(cause: Error) {
    super(cause.message);
    this.name = "RuntimeInputPostMarkerAuthorityError";
  }
}

async function runRuntimeInputPolicy(
  db: AppDb,
  authority: SessionAuthority,
  effect: TaskEffectRow,
  projectId: string,
  leaseToken: string,
  dispatch?: () => void,
  onMarked?: (effect: TaskEffectRow) => void,
  afterMarked?: (effect: TaskEffectRow) => Promise<void>,
  witness: SendWitness = createSendWitness(),
): Promise<void> {
  return withUnsentDispatchContention(
    "runtime input fence",
    async (send) => {
      const runtimeId = authority.runtimeId;
      const lockAndRecheckOwner = async (tx: Tx): Promise<void> => {
        if (!(await lockRuntimeReachabilityForProject(tx, runtimeId, projectId))) {
          throw new SessionSupersededError("Runtime is no longer reachable by the task project");
        }
        await tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.id, effect.taskId))
          .for(TASK_ROW_LOCK);
        const [rolloverState] = await tx
          .select({
            taskId: taskStates.taskId,
            rolloverActive: activeConversationBranchRolloverSql(taskStates.taskId),
          })
          .from(taskStates)
          .where(eq(taskStates.taskId, effect.taskId))
          .for("update");
        const [agent] = await tx
          .select()
          .from(agents)
          .where(and(eq(agents.taskId, effect.taskId), eq(agents.id, Number(effect.agentId))))
          .for("update")
          .limit(1);

        if (
          agent &&
          (await readTaskInputExecutionBlocked(tx, { taskId: effect.taskId, agentId: agent.id }))
        )
          throw new TaskExecutionPausedBeforeDispatchError();
        if (agent && (await removalPending(tx, runtimeId, agent.id)))
          throw new AgentDataRemovalPendingError(null);
        if (agent && (await dreamWakeBlocksDelivery(tx, agent.taskId, agent.id)))
          throw new CommandNotDispatchedError(
            "runtime_input waiting for memory review or fork capture",
          );
        if (rolloverState?.rolloverActive) {
          throw new CommandNotDispatchedError("Agent input waits for conversation branch rollover");
        }
        if (agent?.stopReason?.startsWith("manual_replacement:"))
          throw new CommandNotDispatchedError("Agent input waits for its manual replacement");
        if (agent && isReversibleIdleRest(agent))
          throw new CommandNotDispatchedError("Agent input waits for its idle-rest replacement");
        const fence = await recheckEffectExecution(tx, effect);
        if (fence.outcome === "rejected") throw new RuntimeInputOwnerStaleError(fence.field);
        // A launched-but-uncommitted process would act on input while its row
        // still names the previous incarnation. Terminal evidence for the
        // incarnation stamps it, ending the wait.
        if (
          agent?.pid === null &&
          agent.turnIncarnationId !== null &&
          agent.runtimeSpawnTerminalIncarnationId !== agent.turnIncarnationId
        )
          throw new RuntimeInputAwaitingProcessError();
      };
      if (!dispatch) {
        const marked = await authority.runFenced(db, async (tx) => {
          const lockedTx = tx as Tx;
          await lockAndRecheckOwner(lockedTx);
          if (
            (await lockActiveEffectLeaseForCommit(lockedTx, { id: effect.id, leaseToken }))
              .outcome !== "applied"
          )
            throw new CommandNotDispatchedError("runtime_input lease expired before dispatch");
          const mutation = await markDispatched(
            lockedTx,
            { id: effect.id, leaseToken },
            { runtimeId: authority.runtimeId, connectionSeq: authority.activeConnectionSeq },
          );
          return mutation;
        });
        if (marked === undefined || marked.outcome === "lost_lease") {
          throw new Error("runtime_input lease lost before dispatch");
        }
        onMarked?.(marked.effect);
        await afterMarked?.(marked.effect);
      } else {
        try {
          const sent = await authority.runFenced(db, async (tx) => {
            const lockedTx = tx as Tx;
            await lockAndRecheckOwner(lockedTx);
            const lease = await lockEffectLeaseForSend(lockedTx, {
              id: effect.id,
              leaseToken,
              attemptState: "dispatched",
            });
            if (lease.outcome !== "applied")
              throw new CommandNotDispatchedError("runtime_input lease lost before send");
            send?.();
            return true;
          });
          if (sent !== true) {
            throw new SessionSupersededError("Runtime session changed before input dispatch");
          }
        } catch (error) {
          if (error instanceof RuntimeInputOwnerStaleError) throw error;
          if (error instanceof SessionSupersededError) {
            throw new RuntimeInputPostMarkerAuthorityError(error);
          }
          throw error;
        }
      }
    },
    dispatch,
    witness,
  );
}
const runtimeInputPolicy = defineDispatchPolicy(
  "runtime-input",
  effectDispatchWitnessSchema.extend({ projectId: z.string() }),
  async ({ db, authority }, args, dispatch) => {
    return withUnsentDispatchContention(
      "runtime input policy",
      async (dispatch) => {
        await runRuntimeInputPolicy(
          db,
          authority,
          await loadDispatchEffect(db, args),
          args.projectId,
          args.leaseToken,
          dispatch,
        );
      },
      dispatch,
    );
  },
);
registerRuntimePolicyError("RuntimeInputOwnerStaleError", RuntimeInputOwnerStaleError.prototype);
registerRuntimePolicyError(
  "RuntimeInputAwaitingProcessError",
  RuntimeInputAwaitingProcessError.prototype,
);
registerRuntimePolicyError(
  "RuntimeInputPostMarkerAuthorityError",
  RuntimeInputPostMarkerAuthorityError.prototype,
);

async function handleRuntimeInput(
  effect: TaskEffectRow,
  context?: EffectHandlerContext,
): Promise<EffectHandlerResult> {
  const witness = context?.sendWitness ?? createSendWitness();
  try {
    if (context === undefined) return notImplemented(effect);
    if (
      effect.runtimeId === null ||
      effect.agentId === null ||
      effect.executionGeneration === null ||
      effect.leaseToken === null
    ) {
      return { outcome: "compensated", error: "runtime_input is missing exact owner identity" };
    }
    const payload = z
      .object({
        input: z.string().min(1),
        triggeringEventId: z.string().min(1).optional(),
        validationId: z.string().min(1).optional(),
      })
      .strict()
      .parse(effect.payload);
    const runtimeId = effect.runtimeId;
    const [task] = await context.db
      .select({ projectId: tasks.projectId })
      .from(tasks)
      .where(eq(tasks.id, effect.taskId))
      .limit(1);
    if (
      task === undefined ||
      !(await isRuntimeReachableByProject(context.db, runtimeId, task.projectId))
    ) {
      return { outcome: "retryable", error: "Runtime is no longer reachable by the task project" };
    }
    const authority = authorityForRuntime(runtimeId);
    if (authority === null) {
      return {
        outcome: "retryable",
        error: `Runtime not connected before input dispatch: ${effect.runtimeId}`,
      };
    }
    const leaseToken = effect.leaseToken;
    let marked: TaskEffectRow | undefined;

    try {
      try {
        await sendRuntimeCommand(
          runtimeId,
          sendInputCommand(
            effect.agentId,
            payload.input,
            payload.triggeringEventId,
            exactAgentCommandIdentity(effect.executionGeneration, effect.spawnIncarnationId),
          ),
          undefined,
          authority,
          wireCommandId(effect.id),
          Object.assign(
            () =>
              runRuntimeInputPolicy(
                context.db,
                authority,
                effect,
                task.projectId,
                leaseToken,
                undefined,
                context.recordEffectSnapshot,
                context.afterRuntimeDispatchMarked,
                witness,
              ),
            {
              policy: runtimeInputPolicy.descriptor({
                ...effectDispatchWitness(effect),
                projectId: task.projectId,
              }),
            },
          ),
          Object.assign(
            (dispatch: () => void) =>
              runRuntimeInputPolicy(
                context.db,
                authority,
                effect,
                task.projectId,
                leaseToken,
                dispatch,
                undefined,
                undefined,
                witness,
              ),
            {
              policy: runtimeInputPolicy.descriptor({
                ...effectDispatchWitness(effect),
                projectId: task.projectId,
              }),
            },
          ),
        );
        witness.sendStarted = true;
      } finally {
        [marked] = await context.db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.id, effect.id))
          .limit(1);
        if (marked?.dispatchedAt != null) context.recordEffectSnapshot?.(marked);
      }

      return { outcome: "succeeded" };
    } catch (error) {
      if (
        error instanceof Error &&
        classifyUnsentContention(error, { witness, claimedDispatchedAt: effect.dispatchedAt })
      )
        return {
          outcome: "contention_waiting",
          site: describeLockContention(error, "runtime input dispatch"),
        };
      if (isAgentDataRemovalPendingError(error)) {
        if (effect.dispatchedAt !== null)
          return {
            outcome: "ambiguous",
            detail: {
              kind: "dispatch_outcome_unresolved",
              summary: "Agent data removal retains prior input dispatch evidence",
              context: { effectKind: effect.effectKind },
            },
          };
        return { outcome: "waiting", reason: error.message };
      }
      if (error instanceof RuntimeInputAwaitingProcessError)
        return { outcome: "waiting", reason: error.message };
      if (typeof error === "object" && error !== null && isTaskExecutionPausedError(error)) {
        if (effect.dispatchedAt !== null)
          return {
            outcome: "ambiguous",
            detail: {
              kind: "dispatch_outcome_unresolved",
              summary: "Paused execution retains prior dispatch evidence",
              context: { effectKind: effect.effectKind },
            },
          };
        return { outcome: "waiting", reason: "Task paused by user." };
      }
      if (
        error instanceof RuntimeInputOwnerStaleError ||
        error instanceof CommandNotDispatchedError
      ) {
        if (
          await requeueIdleRestInputAfterNoSend(
            context.db,
            effect,
            payload.input,
            payload.triggeringEventId,
          )
        ) {
          return { outcome: "compensated", error: "proven-unsent input moved to pending delivery" };
        }
        if (error instanceof RuntimeInputOwnerStaleError) {
          console.warn("[runtime-input] stale owner", {
            effectId: effect.id,
            reason: error.message,
          });
          return { outcome: "compensated", error: error.message };
        }
        return {
          outcome: "retryable",
          error: reportRuntimeDispatchFailure(error, "runtime-input"),
        };
      }
      if (error instanceof RuntimeInputPostMarkerAuthorityError) {
        return {
          outcome: "ambiguous",
          detail: {
            kind: "dispatch_outcome_unresolved",
            summary: "runtime input lost session authority after its durable send marker",
            context: { effectKind: effect.effectKind },
          },
        };
      }
      if (error instanceof CommandAckLostError) {
        return {
          outcome: "ambiguous",
          detail: {
            kind: "dispatch_outcome_unresolved",
            summary: "runtime input acknowledgement was lost after dispatch",
            context: { effectKind: effect.effectKind },
          },
        };
      }
      // The runtime refuses an input for an agent it holds no record of before
      // enqueueing it, and replays that first ACK for any identical retry: the
      // input was never delivered. `runtime-stop.ts` and `delivery.ts` read the
      // same refusal the same way.
      if (
        error instanceof CommandAckRejectedError &&
        error.ackError === `unknown agent: ${effect.agentId}` &&
        marked?.dispatchedAt != null
      ) {
        return (await settleRuntimeInputRefusal(context.db, marked, leaseToken)) === "recorded"
          ? { outcome: "settled" }
          : { outcome: "lost_lease" };
      }
      if (
        error instanceof SessionSupersededError ||
        (error instanceof Error && error.name === "SessionSupersededError")
      ) {
        return {
          outcome: "retryable",
          error: reportRuntimeDispatchFailure(error, "runtime-input"),
        };
      }
      return {
        outcome: "ambiguous",
        detail: {
          kind: "dispatch_outcome_unresolved",
          summary: effectHandlerErrorMessage(error instanceof Error ? error : String(error)),
          context: { effectKind: effect.effectKind },
        },
      };
    }
  } catch (error) {
    if (
      error instanceof Error &&
      classifyUnsentContention(error, { witness, claimedDispatchedAt: effect.dispatchedAt })
    )
      return {
        outcome: "contention_waiting",
        site: describeLockContention(error, "runtime input preparation"),
      };
    throw error;
  }
}

async function handleGoalReachedPublish(
  effect: TaskEffectRow,
  context: { db: AppDb },
): Promise<EffectHandlerResult> {
  const payload = z
    .object({ goalTaskId: z.string().min(1) })
    .strict()
    .parse(effect.payload);
  const [task] = await context.db
    .select({ kind: tasks.kind, progressPct: tasks.progressPct })
    .from(tasks)
    .where(eq(tasks.id, payload.goalTaskId))
    .limit(1);
  const state = await resolveTaskState(context.db, payload.goalTaskId);
  if (
    effect.taskId !== payload.goalTaskId ||
    task?.kind !== "goal" ||
    task.progressPct !== 100 ||
    state?.phase !== "assess" ||
    state.cycle !== effect.originCycle
  ) {
    return { outcome: "compensated", error: "goal is no longer awaiting reached review" };
  }
  try {
    return await runGoalPush(context.db, effect, payload.goalTaskId);
  } catch (error) {
    if (error instanceof UnsentDispatchContentionError)
      return { outcome: "contention_waiting", site: error.site };
    return {
      outcome: "retryable",
      error: effectHandlerErrorMessage(error instanceof Error ? error : String(error)),
    };
  }
}

async function kickAutomaticValidation(
  effect: TaskEffectRow,
  context?: { db: AppDb },
): Promise<EffectHandlerResult> {
  if (context === undefined) return notImplemented(effect);
  const dispatchRound = async (roundId: string) => {
    const rows = await context.db
      .select({
        agentId: validations.validatorAgentId,
        executionGeneration: validations.validatorExecutionGeneration,
      })
      .from(validations)
      .where(and(eq(validations.roundId, roundId), eq(validations.status, "running")));

    for (const row of rows) {
      if (row.agentId === null) continue;
      const lifecycle = await resolveTaskState(context.db, effect.taskId);
      if (lifecycle === null) continue;
      if (lifecycle.phase === "closed") continue;
      const [target] = await context.db
        .select({ isValidator: roles.isValidator })
        .from(agents)
        .innerJoin(roles, eq(roles.id, agents.roleId))
        .where(and(eq(agents.id, row.agentId), eq(agents.taskId, effect.taskId)))
        .limit(1);
      if (target === undefined) continue;
      if (!target.isValidator) continue;
      const dispatch = await dispatchPendingInputsForAgent(context.db, row.agentId, {
        throwOnDirectFailure: true,
        permitSocketAuthorityFallback: true,
      });
      const delivered = dispatch === "sent";
      // A validator admitted into a round has no process yet, so the drain finds
      // no connected session. Arm the spawn the queued assignment is waiting on.
      if (delivered) continue;
      const armed = await armAgentSpawnRepairInTransaction(context.db, {
        taskId: effect.taskId,
        agentId: row.agentId,
        executionGeneration: row.executionGeneration,
        purpose: "pending_input",
      });
      if (armed === null && dispatch !== "empty") {
        throw new Error(`validator assignment dispatch ${dispatch}`);
      }
      if (armed === null) continue;
      await publishArmedAgentSpawnRepair(context.db, armed);
      await dispatchAgentSpawnRepair(context.db, armed.effectId);
    }
  };
  if (
    typeof effect.payload === "object" &&
    effect.payload !== null &&
    "ownerKind" in effect.payload &&
    effect.payload.ownerKind === "result" &&
    "attemptId" in effect.payload &&
    typeof effect.payload.attemptId === "string"
  ) {
    const state = await resolveTaskState(context.db, effect.taskId);
    if (state?.activeResultValidationRoundId !== null && state?.activeResultValidationRoundId) {
      await dispatchRound(state.activeResultValidationRoundId);
    }
    return { outcome: "succeeded" };
  }
  const planId =
    typeof effect.payload === "object" &&
    effect.payload !== null &&
    "planId" in effect.payload &&
    typeof effect.payload.planId === "string"
      ? effect.payload.planId
      : null;
  if (planId === null) throw new TypeError(`validation kick ${effect.id} has no exact plan id`);
  const state = await resolveTaskState(context.db, effect.taskId);
  if (state?.currentPlanId !== planId || state.cycle !== effect.originCycle) {
    return { outcome: "succeeded" };
  }
  if (state.activePlanValidationRoundId !== null) {
    await dispatchRound(state.activePlanValidationRoundId);
  }
  return { outcome: "succeeded" };
}

async function runAutomaticPlanApproval(
  effect: TaskEffectRow,
  context?: { db: AppDb },
): Promise<EffectHandlerResult> {
  if (context === undefined) return notImplemented(effect);
  const parsed = z
    .object({ planId: z.string().min(1), validationId: z.string().min(1) })
    .safeParse(effect.payload);
  if (!parsed.success) throw new TypeError(`automatic Plan approval ${effect.id} is malformed`);
  const state = await resolveTaskState(context.db, effect.taskId);
  if (
    state?.phase === "execute" &&
    state.currentPlanId === parsed.data.planId &&
    state.cycle === effect.originCycle
  ) {
    await releaseApprovedPlan(context.db, { taskId: effect.taskId });
    return { outcome: "succeeded" };
  }
  if (
    state?.phase !== "plan" ||
    state.currentPlanId !== parsed.data.planId ||
    state.cycle !== effect.originCycle ||
    state.activePlanValidationRoundId !== null ||
    state.planGate !== "awaiting_user"
  ) {
    return { outcome: "succeeded" };
  }
  const [owner] = await context.db
    .select({ approvalStatus: plans.approvalStatus, validationStatus: validations.status })
    .from(plans)
    .leftJoin(
      validations,
      and(
        eq(validations.taskId, effect.taskId),
        eq(validations.id, parsed.data.validationId),
        eq(validations.planId, parsed.data.planId),
      ),
    )
    .where(and(eq(plans.taskId, effect.taskId), eq(plans.id, parsed.data.planId)))
    .limit(1);
  if (owner?.validationStatus !== "completed" || owner.approvalStatus === "rejected") {
    return { outcome: "succeeded" };
  }

  if (owner.approvalStatus === "approved") {
    await releaseApprovedPlan(context.db, { taskId: effect.taskId });
    return { outcome: "succeeded" };
  }
  try {
    await recordPlanApproval(context.db, {
      taskId: effect.taskId,
      planId: parsed.data.planId,
      userId: "",
      commandId: `validation:${parsed.data.validationId}:auto-approve`,
    });
    await releaseApprovedPlan(context.db, { taskId: effect.taskId });
  } catch (error) {
    if (!(error instanceof McpToolError)) throw error;
    const current = await resolveTaskState(context.db, effect.taskId);
    if (
      current?.phase !== "plan" ||
      current.currentPlanId !== parsed.data.planId ||
      current.cycle !== effect.originCycle ||
      current.activePlanValidationRoundId !== null
    ) {
      return { outcome: "succeeded" };
    }
    throw error;
  }
  return { outcome: "succeeded" };
}

async function runApprovedPlanRelease(
  effect: TaskEffectRow,
  context?: { db: AppDb },
): Promise<EffectHandlerResult> {
  if (context === undefined) return notImplemented(effect);
  const parsed = z.object({ planId: z.string().min(1) }).safeParse(effect.payload);
  if (!parsed.success) throw new TypeError(`approved Plan release ${effect.id} is malformed`);
  const state = await resolveTaskState(context.db, effect.taskId);
  if (
    state?.phase === "execute" &&
    state.currentPlanId === parsed.data.planId &&
    state.cycle === effect.originCycle
  ) {
    await releaseApprovedPlan(context.db, { taskId: effect.taskId });
    return { outcome: "succeeded" };
  }
  if (
    state?.phase !== "plan" ||
    state.currentPlanId !== parsed.data.planId ||
    state.cycle !== effect.originCycle ||
    state.planGate !== "approved_release_pending"
  ) {
    return { outcome: "succeeded" };
  }
  const [plan] = await context.db
    .select({ approvalStatus: plans.approvalStatus })
    .from(plans)
    .where(and(eq(plans.taskId, effect.taskId), eq(plans.id, parsed.data.planId)))
    .limit(1);
  if (plan?.approvalStatus !== "approved") return { outcome: "succeeded" };

  try {
    const outcome = await releaseApprovedPlanAttempt(context.db, { taskId: effect.taskId });
    if (outcome === "parked") return { outcome: "waiting", reason: "goal not executing" };
  } catch (error) {
    if (!(error instanceof McpToolError)) throw error;
    const current = await resolveTaskState(context.db, effect.taskId);
    if (
      current?.phase !== "plan" ||
      current.currentPlanId !== parsed.data.planId ||
      current.cycle !== effect.originCycle ||
      current.planGate !== "approved_release_pending"
    ) {
      return { outcome: "succeeded" };
    }
    throw error;
  }
  return { outcome: "succeeded" };
}

const webPushPayloadSchema = z.union([
  z
    .object({
      stage: z.literal("fanout"),
      userId: z.string().min(1),
      category: z.enum(NOTIFICATION_CATEGORIES),
      title: z.string().min(1),
      body: z.string(),
      url: z.string().min(1),
    })
    .strict(),
  z
    .object({
      stage: z.literal("subscription"),
      userId: z.string().min(1),
      subscriptionId: z.string().min(1),
      title: z.string().min(1),
      body: z.string(),
      url: z.string().min(1),
    })
    .strict(),
  z
    .object({
      subscriptionId: z.string().min(1),
      title: z.string().min(1),
      body: z.string(),
    })
    .strict(),
]);

/**
 * Expand one logical user notification into durable, independently leased
 * subscription attempts. The first stable fanout attempt freezes its current
 * subscription set under a child origin derived from the parent effect id.
 * Retries adopt that winner even when subscription membership changes before
 * the parent settles. Legacy transition effects retain their transition
 * identity for idempotent expansion.
 */
async function handleWebPush(
  effect: TaskEffectRow,
  context?: { db: AppDb },
): Promise<EffectHandlerResult> {
  if (context === undefined) return notImplemented(effect);
  const payload = webPushPayloadSchema.parse(effect.payload);
  if ("stage" in payload && payload.stage === "fanout") {
    const derivedOrigin = {
      taskId: effect.taskId,
      originKey: stableTaskEffectOriginKey("web_push_fanout", effect.id),
      originCycle: effect.originCycle,
    };
    const winner = await context.db.transaction((tx) => loadOriginKeyEffectSet(tx, derivedOrigin));
    if (winner !== null) return { outcome: "succeeded" };

    let childIntents: ReturnType<typeof preallocateEffectIntents> = [];
    if (getWebPush() !== null) {
      const [user] = await context.db
        .select({ notificationPrefs: users.notificationPrefs })
        .from(users)
        .where(eq(users.id, payload.userId))
        .limit(1);
      const enabled =
        user !== undefined &&
        ((
          user.notificationPrefs as Partial<
            Record<(typeof NOTIFICATION_CATEGORIES)[number], boolean>
          >
        )[payload.category] ??
          DEFAULT_NOTIFICATION_PREFS[payload.category]);
      if (enabled) {
        const subscriptions = await context.db
          .select({ id: userPushSubscriptions.id })
          .from(userPushSubscriptions)
          .where(eq(userPushSubscriptions.userId, payload.userId));
        childIntents = preallocateEffectIntents(
          subscriptions.map((subscription) => ({
            kind: "web_push" as const,
            target: `subscription:${subscription.id}`,
            payload: {
              stage: "subscription" as const,
              userId: payload.userId,
              subscriptionId: subscription.id,
              title: payload.title,
              body: payload.body,
              url: payload.url,
            },
          })),
        );
      }
    }

    await context.db.transaction(async (tx) => {
      const winner = await loadOriginKeyEffectSet(tx, derivedOrigin);
      if (winner !== null) return;
      try {
        await armOriginKeyEffects(tx, derivedOrigin, childIntents);
      } catch (error) {
        if (!(error instanceof EffectOriginConflictError)) throw error;
        const adopted = await loadOriginKeyEffectSet(tx, derivedOrigin);
        if (adopted === null) throw error;
      }
    });
    return { outcome: "succeeded" };
  }

  const webPush = getWebPush();
  // Push is an optional deployment capability. Treat an unconfigured provider
  // as intentional suppression rather than retaining an unbounded hot outbox.
  if (webPush === null) return { outcome: "succeeded" };
  if (!("stage" in payload)) return { outcome: "succeeded" };

  const [subscription] = await context.db
    .select()
    .from(userPushSubscriptions)
    .where(
      and(
        eq(userPushSubscriptions.id, payload.subscriptionId),
        eq(userPushSubscriptions.userId, payload.userId),
      ),
    )
    .limit(1);
  if (subscription === undefined) return { outcome: "succeeded" };
  const target = getUrlPolicy().subdomains
    ? await buildTaskTarget(context.db, effect.taskId)
    : null;
  try {
    await sendPublicPush(
      webPush,
      {
        endpoint: subscription.endpoint,
        keys: {
          p256dh: subscription.p256dh,
          auth: decryptPushAuth(subscription.endpoint, subscription.auth),
        },
      },
      JSON.stringify({
        title: payload.title,
        body: payload.body,
        url: resolvePushUrl(target, payload.url, subscription.origin),
      }),
    );
    await context.db
      .update(userPushSubscriptions)
      .set({ lastUsedAt: dbNow() })
      .where(
        and(
          eq(userPushSubscriptions.id, subscription.id),
          eq(userPushSubscriptions.userId, payload.userId),
        ),
      );
    return { outcome: "succeeded" };
  } catch (error) {
    const statusCode = (error as { statusCode?: number }).statusCode;
    if (error instanceof BlockedDestinationError || statusCode === 404 || statusCode === 410) {
      await context.db
        .delete(userPushSubscriptions)
        .where(
          and(
            eq(userPushSubscriptions.id, subscription.id),
            eq(userPushSubscriptions.userId, payload.userId),
          ),
        );
      return { outcome: "succeeded" };
    }
    return {
      outcome: "retryable",
      error: effectHandlerErrorMessage(error instanceof Error ? error : String(error)),
    };
  }
}

/** Persisted owner evidence used after an ambiguous runtime dispatch. */
export const reconcileRuntimeEffectOwner: RuntimeOwnerReconciliationProvider = async (
  db,
  effect,
): Promise<RuntimeOwnerReconciliation> => {
  if (effect.effectKind === "runtime_stop" && isTaskPauseStopPayload(effect.payload))
    return { status: "unavailable" };
  if (effect.agentId === null || effect.runtimeId === null || effect.executionGeneration === null) {
    return { status: "unavailable" };
  }
  const id = Number(effect.agentId);
  if (!Number.isSafeInteger(id) || id <= 0) return { status: "unavailable" };
  const [owner] = await db
    .select({
      taskPhase: taskStates.phase,
      runtimeId: agents.runtimeId,
      executionGeneration: agents.executionGeneration,
      turnIncarnationId: agents.turnIncarnationId,
      turnEpoch: agents.turnEpoch,
      pid: agents.pid,
      validatorRecycleToken: agents.validatorRecycleToken,
      validatorRecycleStopConfirmedAt: agents.validatorRecycleStopConfirmedAt,
      goalAcceptanceFreezeToken: agents.goalAcceptanceFreezeToken,
      goalAcceptanceFreezeStopConfirmedAt: agents.goalAcceptanceFreezeStopConfirmedAt,
      errorType: agents.errorType,
      worktreePath: agents.worktreePath,
      sessionId: agents.sessionId,
    })
    .from(agents)
    .innerJoin(taskStates, eq(taskStates.taskId, agents.taskId))
    .where(and(eq(agents.id, id), eq(agents.taskId, effect.taskId)))
    .limit(1);
  const expected = {
    runtimeId: effect.runtimeId,
    agentId: effect.agentId,
    executionGeneration: effect.executionGeneration,
    ...(effect.spawnIncarnationId === null
      ? {}
      : { spawnIncarnationId: effect.spawnIncarnationId }),
    ...(effect.turnEpoch === null ? {} : { turnEpoch: effect.turnEpoch }),
  };
  if (owner === undefined) {
    return {
      status: "owner_changed",
      expected,
      observed: null,
      checkedAgainstPersistedOwner: true,
    };
  }
  const recycleToken =
    effect.effectKind === "runtime_stop" &&
    typeof effect.payload === "object" &&
    effect.payload !== null &&
    "validatorRecycleToken" in effect.payload &&
    typeof effect.payload.validatorRecycleToken === "string"
      ? effect.payload.validatorRecycleToken
      : null;
  const goalFreezeToken =
    effect.effectKind === "runtime_stop" &&
    typeof effect.payload === "object" &&
    effect.payload !== null &&
    "goalAcceptanceFreezeToken" in effect.payload &&
    typeof effect.payload.goalAcceptanceFreezeToken === "string"
      ? effect.payload.goalAcceptanceFreezeToken
      : null;
  const invalidationCleanup =
    effect.effectKind === "runtime_stop" &&
    typeof effect.payload === "object" &&
    effect.payload !== null &&
    "executionInvalidationCleanup" in effect.payload &&
    typeof effect.payload.executionInvalidationCleanup === "object" &&
    effect.payload.executionInvalidationCleanup !== null
      ? effect.payload.executionInvalidationCleanup
      : null;
  const supersedingGeneration =
    invalidationCleanup !== null &&
    "supersedingExecutionGeneration" in invalidationCleanup &&
    typeof invalidationCleanup.supersedingExecutionGeneration === "number"
      ? invalidationCleanup.supersedingExecutionGeneration
      : null;
  // A closed owner's teardown owns the frozen execution even if this recycle
  // lost its lease after send. Supersession needs no recycle continuation.
  if (
    recycleToken !== null &&
    owner.taskPhase === "closed" &&
    effect.target === effect.agentId &&
    owner.runtimeId === effect.runtimeId &&
    owner.validatorRecycleToken === recycleToken &&
    owner.turnIncarnationId === effect.spawnIncarnationId &&
    (owner.executionGeneration === effect.executionGeneration ||
      (owner.validatorRecycleStopConfirmedAt !== null &&
        owner.executionGeneration === effect.executionGeneration + 1))
  ) {
    return {
      status: "confirmed_succeeded",
      expected,
      observed: {
        runtimeId: owner.runtimeId,
        agentId: effect.agentId,
        executionGeneration: owner.executionGeneration,
      },
      checkedAgainstPersistedOwner: true,
    };
  }
  if (
    recycleToken !== null &&
    effect.target === effect.agentId &&
    owner.runtimeId === effect.runtimeId &&
    owner.validatorRecycleToken === recycleToken &&
    owner.validatorRecycleStopConfirmedAt !== null &&
    owner.executionGeneration === effect.executionGeneration + 1 &&
    owner.turnIncarnationId === effect.spawnIncarnationId
  ) {
    return {
      status: "confirmed_continuation",
      expected,
      observed: {
        runtimeId: owner.runtimeId,
        agentId: effect.agentId,
        executionGeneration: owner.executionGeneration,
      },
      checkedAgainstPersistedOwner: true,
    };
  }
  if (
    goalFreezeToken !== null &&
    (await confirmGoalAcceptanceFreezeFromExit(db, {
      taskId: effect.taskId,
      agentId: id,
      runtimeId: effect.runtimeId,
      executionGeneration: effect.executionGeneration,
      spawnIncarnationId: effect.spawnIncarnationId,
      freezeToken: goalFreezeToken,
    }))
  ) {
    return {
      status: "confirmed_succeeded",
      expected,
      observed:
        owner.runtimeId === null
          ? null
          : {
              runtimeId: owner.runtimeId,
              agentId: effect.agentId,
              executionGeneration: effect.executionGeneration,
            },
      checkedAgainstPersistedOwner: true,
    };
  }
  if (goalFreezeToken !== null) return { status: "unavailable" };
  const observed =
    owner.runtimeId === null
      ? null
      : {
          runtimeId: owner.runtimeId,
          agentId: effect.agentId,
          executionGeneration: owner.executionGeneration,
          ...(owner.turnIncarnationId === null
            ? {}
            : { spawnIncarnationId: owner.turnIncarnationId }),
          ...(effect.turnEpoch === null ? {} : { turnEpoch: owner.turnEpoch }),
        };
  if (
    supersedingGeneration !== null &&
    invalidationCleanup !== null &&
    owner.runtimeId === effect.runtimeId &&
    owner.executionGeneration === supersedingGeneration &&
    owner.turnIncarnationId === effect.spawnIncarnationId &&
    owner.errorType === "execution_repo_invalidated"
  ) {
    return (await invalidationStopShouldResume(db, effect.id))
      ? { status: "confirmed_continuation", expected, observed, checkedAgainstPersistedOwner: true }
      : { status: "unavailable" };
  }
  if (
    owner.runtimeId !== effect.runtimeId ||
    owner.executionGeneration !== effect.executionGeneration ||
    ((effect.effectKind === "runtime_stop" || effect.spawnIncarnationId !== null) &&
      owner.turnIncarnationId !== effect.spawnIncarnationId)
  ) {
    return {
      status: "owner_changed",
      expected,
      observed,
      checkedAgainstPersistedOwner: true,
    };
  }
  // A stop proposal deliberately projects the row to unknown before dispatch,
  // so that row can never prove the external stop landed. Only an accepted
  // command completes it; an expired dispatched attempt remains ambiguous.
  const succeeded = effect.effectKind !== "runtime_stop" && owner.pid !== null;
  return succeeded
    ? {
        status: "confirmed_succeeded",
        expected,
        observed,
        checkedAgainstPersistedOwner: true,
      }
    : { status: "unavailable" };
};

export const EFFECT_HANDLERS = {
  webhook_merge_conflict_notice: (effect: TaskEffectRow, context?: { db: AppDb }) =>
    context ? handleWebhookMergeConflictNotice(context.db, effect) : notImplemented(effect),
  webhook_ci_completion: (effect: TaskEffectRow, context?: { db: AppDb }) =>
    context ? handleWebhookCiCompletion(context.db, effect) : notImplemented(effect),

  base_branch_provision: (effect: TaskEffectRow, context?: { db: AppDb }) =>
    context ? handleBrowserFollowup(context.db, effect) : notImplemented(effect),
  chat_mention_route: (effect: TaskEffectRow, context?: { db: AppDb }) =>
    context ? handleBrowserFollowup(context.db, effect) : notImplemented(effect),
  agent_session_purge: (effect: TaskEffectRow, context?: { db: AppDb }) =>
    context ? purgeAgentSessionsEffect(context.db, effect) : notImplemented(effect),
  repository_mergeability_probe: async (effect: TaskEffectRow, context?: { db: AppDb }) => {
    if (!context) return notImplemented(effect);
    return getRepositoryRoot(context.db).machine.probe(effect);
  },
  repository_lineage_probe: (effect: TaskEffectRow, context?: { db: AppDb }) =>
    context ? handleRepositoryLineageProbe(context.db, effect) : notImplemented(effect),
  worktree_cleanup: (effect: TaskEffectRow, context?: EffectHandlerContext) =>
    context ? handleWorktreeCleanup(effect, context) : notImplemented(effect),
  pr_close: (effect: TaskEffectRow, context?: { db: AppDb }) =>
    context ? handlePrCloseEffect(context.db, effect) : notImplemented(effect),
  task_data_purge: (effect: TaskEffectRow, context?: { db: AppDb }) =>
    context ? handleTaskDataPurge(effect, context) : notImplemented(effect),
  goal_cascade: (effect: TaskEffectRow, context?: { db: AppDb }) =>
    context ? handleGoalCascade(effect, context) : notImplemented(effect),
  goal_reached_publish: (effect: TaskEffectRow, context?: { db: AppDb }) =>
    context ? handleGoalReachedPublish(effect, context) : notImplemented(effect),
  validation_runtime_deleted_notice: (effect: TaskEffectRow, context?: { db: AppDb }) =>
    context ? handleValidationRuntimeDeletedNotice(effect, context) : notImplemented(effect),
  queue_hint: (effect: TaskEffectRow, context?: { db: AppDb }) =>
    context ? handleQueueHint(effect) : notImplemented(effect),
  db_repair: (effect: TaskEffectRow, context?: EffectHandlerContext) =>
    context ? handleDbRepair(effect, context) : notImplemented(effect),
  result_member_merge: (effect: TaskEffectRow, context?: { db: AppDb }) =>
    context ? handleResultMemberMergeEffect(context.db, effect) : notImplemented(effect),
  provider_merge_reconcile: (effect: TaskEffectRow, context?: { db: AppDb }) =>
    context ? handleProviderMergeReconcileEffect(context.db, effect) : notImplemented(effect),
  commit_artifact_reconcile: (effect: TaskEffectRow, context?: { db: AppDb }) =>
    context ? handleCommitArtifactReconcileEffect(context.db, effect) : notImplemented(effect),
  git_push: (effect: TaskEffectRow, context?: { db: AppDb }) =>
    context ? handleGitPushEffect(context.db, effect) : notImplemented(effect),
  result_publish: (effect: TaskEffectRow, context?: { db: AppDb }) =>
    context ? handleResultPublishEffect(context.db, effect) : notImplemented(effect),
  terminal_memory_repair: (effect: TaskEffectRow, context?: { db: AppDb }) =>
    context ? handleTerminalMemoryRepair(context.db, effect) : notImplemented(effect),
  memory_repair_coordinator: (effect: TaskEffectRow, context?: { db: AppDb }) =>
    context ? handleRepairCoordinatorObligation(context.db, effect) : notImplemented(effect),
  memory_conflict_materialize: (effect: TaskEffectRow, context?: EffectHandlerContext) =>
    context ? handleMemoryConflictMaterialize(context.db, effect) : notImplemented(effect),
  memory_stage_discard: (effect: TaskEffectRow, context?: { db: AppDb }) =>
    context ? handleMemoryStageDiscard(context.db, effect) : notImplemented(effect),
  memory_stage_publish_direct: (effect: TaskEffectRow, context?: { db: AppDb }) =>
    context ? handleMemoryStagePublishDirect(context.db, effect) : notImplemented(effect),
  result_document_apply: (effect: TaskEffectRow, context?: { db: AppDb }) =>
    context ? handleResultDocumentApplyEffect(context.db, effect) : notImplemented(effect),
  agent_spawn_request: (effect: TaskEffectRow, context?: EffectHandlerContext) =>
    context ? handleAgentSpawnRequest(effect, context) : notImplemented(effect),
  // Wave 2/3 owner: runtime spawn and ActiveAgents reconciliation.
  runtime_spawn: (effect: TaskEffectRow, context?: EffectHandlerContext) =>
    context ? handleRuntimeSpawnEffect(context.db, effect, context) : notImplemented(effect),
  // Wave 2/3 owner: runtime stop and ActiveAgents reconciliation.
  replanning_interrupt: (effect: TaskEffectRow, context?: { db: AppDb }) =>
    context ? handleInputInterrupt(context.db, effect) : notImplemented(effect),
  input_interrupt: (effect: TaskEffectRow, context?: { db: AppDb }) =>
    context ? handleInputInterrupt(context.db, effect) : notImplemented(effect),
  conversation_branch_rollover: (effect: TaskEffectRow, context?: EffectHandlerContext) =>
    context ? handleConversationBranchRollover(context.db, effect) : notImplemented(effect),
  runtime_stop: (effect: TaskEffectRow, context?: EffectHandlerContext) =>
    context ? handleRuntimeStopEffect(context.db, effect, context) : notImplemented(effect),
  runtime_wake: (effect: TaskEffectRow, context?: EffectHandlerContext) =>
    context ? handleRuntimeWakeEffect(context.db, effect, context) : notImplemented(effect),
  runtime_input: (effect: TaskEffectRow, context?: EffectHandlerContext) =>
    context ? handleRuntimeInput(effect, context) : notImplemented(effect),
  // Wave 3 owner: automatic validation dispatch conversion.
  automatic_validation_kick: async (effect: TaskEffectRow, context?: { db: AppDb }) => {
    if (!context) return notImplemented(effect);
    try {
      return await kickAutomaticValidation(effect, context);
    } catch (error) {
      if (!(error instanceof CommandAckRejectedError)) throw error;
      return {
        outcome: "retryable",
        error: effectHandlerErrorMessage(error),
      };
    }
  },
  automatic_plan_approval: (effect: TaskEffectRow, context?: { db: AppDb }) =>
    context ? runAutomaticPlanApproval(effect, context) : notImplemented(effect),
  approved_plan_release: (effect: TaskEffectRow, context?: { db: AppDb }) =>
    context ? runApprovedPlanRelease(effect, context) : notImplemented(effect),
  web_push: (effect: TaskEffectRow, context?: { db: AppDb }) =>
    context ? handleWebPush(effect, context) : notImplemented(effect),
  goal_child_replacement_retire: (effect: TaskEffectRow, context?: { db: AppDb }) =>
    context ? handleGoalChildReplacementRetire(effect, context) : notImplemented(effect),
  validation_budget_failure: (effect: TaskEffectRow, context?: { db: AppDb }) =>
    context ? handleValidationBudgetFailure(effect, context) : notImplemented(effect),
  runtime_processing_failure: (effect: TaskEffectRow, context?: { db: AppDb }) =>
    context ? handleRuntimeProcessingFailure(effect, context) : notImplemented(effect),
  coordinator_exhaustion_failure: (effect: TaskEffectRow, context?: { db: AppDb }) =>
    context ? handleCoordinatorExhaustionFailure(effect, context) : notImplemented(effect),
} satisfies Record<TaskEffectKind, EffectHandler>;
