import { settleRuntimeStopsFromExit } from "@/server/task-state/effects/settle-runtime-stop-exit";
import { settleTransportReceipt } from "@/server/engine/input-transport";
import { LifecycleCorruptionError } from "@/server/lifecycle/reducer";
import type { AgentResourceUsage } from "@/lib/agent-resource-usage";
import { declareTaskEntitySources } from "@/server/task-state/entity-source-declarations";
import { TaskStateReplayConflictError } from "@/server/task-state/errors";
import { TaskLocalRuntimeProcessingError } from "./task-local-processing-error";
import { armRuntimeProcessingFailure } from "./runtime-processing-failure";
import type { ReportedProcessIdentity } from "./runtime-processing-failure-contract";
import { upsertRuntimeSignalRejection } from "./signal-rejection-record";
import { wakeDueWorkJobs } from "@/server/scheduler/due-work-poke";
import { acquireRowLocks } from "@/server/db/row-lock-busy";
import { AUTO_START_MAX } from "@/server/engine/auto-start-budget";
import { finishedReceiptSql, RUNTIME_SIGNAL_RECEIPT_LEASE_MS } from "./signal-receipt-retention";
import { recordToolchainsFinished, recordToolchainsPreparing } from "./toolchains-install-status";
import {
  insertChatFailureEvent,
  recordWorktreeStatusFailure,
} from "@/server/engine/chat-failure-events";
import { publicFailureReason } from "@/server/engine/chat-failure-copy";
import { lockLinkedChildInputsForTask } from "@/server/engine/linked-child-input-authority";
import { withRuntimeFencedFrameRetry } from "./fenced-frame-retry";
import { isTaskPauseStopPayload } from "@/server/runtime/task-pause";
import { readTaskExecutionPaused } from "@/server/task-state/pause-policy";
import {
  findTaskPauseStop,
  rearmObservedTaskPauseStop,
  settleObservedTaskResumeLaunch,
  settleTaskPauseStopEvidence,
} from "@/server/runtime/task-pause";
import { presentedArtifactFailures, type TaskKind } from "@/server/db/schema";
import { completePresentedArtifact } from "@/server/engine/presented-artifact";
import {
  armValidatorRestartLoss,
  confirmManualAgentReplacementStop,
  dispatchValidatorRestartLoss,
  findRetirementLossWitness,
  validatorLossOriginKey,
} from "@/server/engine/manual-agent-replacement";
import { describeAgentErrorState } from "@/lib/agent-error-copy";
import { recordDreamWakeNoSend, continueDreamWakeAfterIdle } from "@/server/engine/dream-wake";
import {
  recordPrePushHookStarted,
  prepareGitPushCredentialRenewal,
  sendGitPushCredentialRenewal,
  sendGitPushSshPermission,
  runOwnerEffects,
  settleGitPush,
} from "@/server/engine/git-push-requests";
import { handleRepoFetchDue } from "@/server/engine/repo-fetch-due";
import * as goalChildReplacementStartFailureModule from "@/server/engine/goal-child-replacement-start-failure";
import * as invalidationModule from "@/server/engine/results/invalidation";
import { FIRST_START_TRANSIENT_RETRY_LIMIT } from "@/server/task-state/effects/first-start-retry-policy";
import { markTaskOwnerAcquisition } from "@/server/task-state/entry-lock-order";
import { acquireGoalChildEntry } from "@/server/engine/goal-child-entry";
import { confirmValidatorRecycleStop } from "@/server/task-state/effects/validator-recycle-confirmation";
import type { LockedLifecycleTaskPrefix } from "@/server/lifecycle/owner-locks";
import { seedTaskOwnerForPublication } from "@/server/task-state/entity-publication";
import {
  lockLifecycleTaskPrefix,
  lockLifecycleTaskPrefixState,
  lifecycleTaskPrefixFromLockedRows,
} from "@/server/lifecycle/owner-locks";
import { codeTargetLaunchSchema } from "@/server/db/json-types";
import {
  createPublicationBatch,
  discardPublicationBatch,
  failPublicationBatch,
  finishPublicationBatch,
  hasPublicationTails,
  runInPublicationBatch,
} from "@/server/replica/publication-batch";
import { getRuntimeSessionAdmission } from "./session-authority";
import {
  usableRuntimeSignalOwners,
  withRuntimeSignalOwnerSavepoint,
  runtimeSignalProjectSelect,
  runtimeSignalTaskSelect,
  type RuntimeSignalOwnerRows,
} from "./signal-owner-rows";
import { armTaskQuiescence, flushTaskDueWork } from "@/server/scheduler/due-work-producers";
import {
  signalExecution,
  acknowledgeRuntimeSignalAtCommit,
  RuntimeCapacityRetryRequired,
  type RuntimeSignalAck,
  type RuntimeSignalOutcome,
} from "./signal-execution";
import { lockRuntimeAuthorityGates } from "./authority-gate";
import { runInBackground } from "@/server/engine/background";
import {
  expiredForkAttempt,
  rearmForkAfterCredentialExpiry,
} from "@/server/engine/fork-spawn-reissue";
import { isSpawnFailureFence } from "@/lib/agent-error-kind";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { ingestExternalMcpCall, ingestMcpStdioExited } from "@/server/mcp/external-call";
import { queueAgentMcpConfig, reconcileRuntimeMcpConfig } from "@/server/mcp/live-config";
import { handleMcpCredentialsStale } from "@/server/engine/mcp-credentials-stale";
import { runtimeKeySetDigest } from "@/server/kbs/runtime-key-set";
import {
  collectCommitEffects,
  hasCommitEffects,
} from "@/server/task-state/effects/deferred-dispatch";
import { stableTaskEffectOriginKey } from "@/server/task-state/effects/arm";
import { storeRuntimeAdapterCatalog } from "@/server/runtime/adapter-catalog";
import { decodeRuntimeResourceSample } from "@/server/runtime/resource-sample";
import { insertPendingAgentInput } from "@/server/engine/pending-input-insert";
import {
  isRuntimeSocketDraining,
  markRuntimeDraining,
  markRuntimeUnready,
} from "@/server/runtime/connection";
import { markReconciledRuntimeReady } from "@/server/runtime/signals/handshake";
import { hasConversationRetention } from "@/lib/task-policy";
import {
  exactIdleRestStop,
  exactIdleRestStopQuery,
  idleRestStopInterrupted,
  recoverIdleRestInterruptedTurn,
  settleIdleRestStopFromExit,
} from "@/server/engine/idle-agent-park";
import { IDLE_TTL_STOP_REASON, isReversibleIdleRest } from "@/server/engine/idle-agent-rest";
import { consumptionRearmsReviewDream } from "@/server/engine/dream-eligibility";
import { requestDispatch } from "@/server/scheduler/wakeups";
import {
  collectPostcommitPublication,
  collectReceiptFinalization,
  hasDispatchCollection,
} from "@/server/scheduler/dispatch-collection";
import { statusAfterConnectionLossSql } from "@/server/runtime/presence";
import { prepareArtifactBlob, type PreparedArtifactBlob } from "@/server/engine/artifact-file";
import { abandonBlob } from "@/server/storage/blobs";
import { classifyPresentedFile } from "@/lib/artifact-view";
import {
  inArray,
  and,
  desc,
  eq,
  exists,
  getColumns,
  isNotNull,
  isNull,
  lte,
  ne,
  notInArray,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { ulid } from "ulid";
import { insertArtifact, reserveArtifactInsert } from "@/server/engine/artifacts";
import {
  armCommitArtifactReconcile,
  previousAssignedBranchHead,
} from "@/server/task-state/effects/commit-artifact-reconcile";
import { lockProjectArtifactSerial } from "@/server/artifacts/project-serial";
import { cancelTaskCardMutation, recordTaskCardUpsert } from "@/server/task-state/card-publication";
import {
  collectTaskEventPublication,
  insertTaskEventRow,
  publishInsertedTaskEvent,
  publishInsertedTaskEventToUi,
} from "@/server/engine/events";
import { publishPtyOutput, publishUiTaskRaw } from "@/server/ui/hub";
import {
  publishForRuntime,
  publishRuntimeUsage,
  publishCommittedTaskMutation,
  publishCommittedTaskMutationWithoutPreImage,
  productionTaskEntityMutationBoundary,
} from "@/server/engine/user-signals";
import {
  dispatchPendingInputsForAgent,
  rearmPendingInputClaimsForAgent,
} from "@/server/engine/delivery";
import { cleanWorkspaceIfRetired } from "@/server/engine/workspace-clean";
import type { RuntimeSignalContext, RuntimeWsDeps } from "@/server/runtime/connection";
import {
  invalidateRuntimeSocketAuthority,
  runtimeAdmissionFingerprint,
  runtimeAdmissionExpired,
  isRuntimeConnected,
} from "@/server/runtime/connection";
import {
  sendRuntimeCommand,
  stopAgentCommand,
  stopPreviewTunnelCommand,
  dropOrphanPtyViewers,
} from "@/server/runtime/commands";
import {
  endActivePollGuardrailEpisode,
  endActivePollGuardrailEpisodeInTransaction,
} from "@/server/engine/poll-guardrails";
import { resolveArtifactWaiter } from "@/server/runtime/artifact-waiter";
import {
  rejectForkContextsForRuntime,
  completeForkContext,
  resolveForkContext,
} from "@/server/runtime/fork-context-waiter";
import { previewCoordinator } from "@/server/preview";
import type { PreviewRecord } from "@/server/preview/state";
import { getCoordinatorAgentForTask } from "@/server/engine/coordinator";
import type { ReplacementStartFailureParentLocks } from "@/server/engine/goal-child-replacement-start-failure";
import { EmittedSystemInputs } from "@/server/engine/pending-input-insert";
import { getAdmissionDb, getDb, type AppDb } from "@/server/db/client";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { rearmEffect } from "@/server/task-state/effects/rearm";
import type { WebSocket } from "ws";
import {
  armErrorOccurrenceFollowups,
  armRetryForError,
  confirmsKeptQuotaReport,
  errorDetailFor,
  errorOccurrenceAt,
  isResumeWarmupQuotaReplay,
  repeatsRecordedError,
  reportedAgentError,
} from "@/server/engine/agent-error-occurrence";
import {
  startContentionRetry,
  withDbRetry,
  withTaskTerminalLeaseRetry,
  type ContentionRetryOptions,
  type DbRetryOptions,
} from "@/server/db/retry";
import { LockContentionBusyError } from "@/server/db/lock-contention-busy";
import { bestEffortInSavepoint } from "@/server/db/best-effort-savepoint";
import { dbNow, dbNowPlus } from "@/server/db/sql-clock";
import { handleTaskQuiescence } from "@/server/engine/review";
import {
  claimNextWorkerDreamInTx,
  dispatchNextWorkerDream,
  dispatchNextWorkerDreamWithRuntimeAuthority,
  dueAbandonedWorkerDreamWhere,
  nextWorkerDreamCandidateQuery,
} from "@/server/engine/lifecycle";
import {
  RUNTIME_AGENT_EXIT_REPAIR_PREFIX,
  type EffectExecutionFence,
} from "@/server/task-state/effects/handler-fence";
import { runEffectOwnerTransaction } from "@/server/task-state/effects/settlement";
import type { EffectExecutionFenceFailure } from "@/server/task-state/effects/pre-execution";
import {
  agents,
  artifacts,
  events,
  pendingAgentInputs,
  projects,
  runtimes,
  runtimeSignalReceiptRetention,
  runtimeSignalReceipts,
  taskStates,
  taskEffects,
  tasks,
  todos,
  validations,
} from "@/server/db/schema";
import { CLEARED_RETRY_MARKER, isRetiredAgent } from "@/server/db/lifecycle";
import { retryMarkerAfterProcessLoss } from "@/server/db/agent-retry";
import {
  EXECUTION_REPO_INVALIDATED,
  ensureExecutionInvalidationTeardown,
  executionRepoIsReadOnly,
  type ExecutionInvalidationLiveWitness,
} from "@/server/engine/agent-execution-repo";
import type { WireSignal } from "@/server/db/json-types";
import type { RuntimeSignal } from "@/server/runtime/protocol";
import type { TerminalCommandEvidence } from "@/lib/task-state/commands";
import { agentLifecycleEventPayloadSchema } from "@/lib/lifecycle-events";
import {
  hasOrderedProjectionStateIdentity,
  RUNTIME_SIGNAL_EXECUTION_IDENTITY,
  RUNTIME_SIGNAL_PROJECTION_STREAM,
} from "@/server/runtime/protocol";
import {
  advanceOrderedStateSignalAfterRuntimeLock,
  commitOrderedStateSignal,
  inspectOrderedStateSignal,
  type OrderedStateAdvanceFailure,
  type StateStreamAdmission,
} from "@/server/runtime/state-stream-order";
import { logStateDecision, type StateDecisionDetail } from "@/server/logging/state-decisions";
import {
  runtimeSignalReceiptIdentity,
  type RuntimeSignalReceiptIdentity,
} from "@/server/runtime/signal-receipt-identity";
import { withSpan, recordError, recordRejection } from "@/server/tracing";
import { usageProbeCommandId } from "@/server/runtime/derived-command-id";
import { maybeNotifyTaskReview } from "@/server/engine/review-notify";
import { handleAdmissionProof, handleHandshakeSignal } from "./signals/handshake";
import { refreshRuntimeConnectionLease, runtimeSessionLiveSql } from "./connection-lease";
import { RuntimeCloseAbortedError, throwIfCloseAborted } from "./close-aborted-error";
import {
  ORDERED_STATE_ATTEMPTS,
  applyFencedAgentProjection,
  applyLiveAgentStateTransition,
  readFencedAgent,
  type OrderedStateApply,
  type OrderedStateIdentity,
} from "./signals/ordered-state-apply";
import {
  appendRuntimeAgentLifecycle,
  appendRuntimeAgentLifecycleWithMutations,
  agentLifecyclePayloadForSignal,
  invalidateCurrentRepositoryResult,
  lockRuntimeRepositoryLifecycleOwners,
  publishRuntimeLifecycleIntents,
  prepareRuntimeLifecyclePublication,
  runtimeLifecyclePayloadIdentity,
  markRuntimeSignalTaskCardChanged,
  newRuntimeSignalTaskCard,
  type RuntimeSignalTaskCard,
} from "./signals/lifecycle";
import {
  isRedundantWorkingReport,
  mapWireStateToDbAgentState,
  maybeNotifyCoordinatorForWorkerSignal,
} from "./signals/agent-state";
import { maybeQueueIncompleteTodosNudge } from "@/server/engine/incomplete-todos-nudge";
import { formatPrePlanChangesNudge } from "@/server/engine/messages";
import { tryIncrementAndMaybeError } from "@/server/engine/system-input-counter";
import { resolveTaskState } from "@/server/task-state/resolve";
import { lockCanvasTaskInTransaction } from "@/server/integrations/slack/canvas-lock";
import { lockRuntimeCapacity } from "@/server/task-state/runtime-capacity";
import { requestTaskDispatch } from "@/server/engine/scheduler-dispatch";
import {
  failRunningValidationsForAgent,
  runningValidationsForAgentWhere,
} from "@/server/engine/validation";
import { releaseTodosForRetiredAgent } from "@/server/engine/agent-retire";
import {
  prelockCancelRoundOwnerTasks,
  prelockValidationCancellationOwners,
  readCurrentResultValidationCancellationRequest,
  type ValidationCancellationPrelock,
  type ValidationCancellationRequest,
} from "@/server/engine/validation-rounds";
import { publishValidationCancellationOwnerTasks } from "@/server/engine/validation-cancellation-publication";
import {
  armAgentSpawnRepairInTransaction,
  dispatchAgentSpawnRepair,
  flushCommitEffects,
  publishArmedAgentSpawnRepair,
  type ArmedAgentSpawnRepair,
} from "@/server/engine/spawn-repair";
import {
  claimTaskCloseTransition,
  dispatchPendingGoalCascadeEffects,
} from "@/server/engine/close-transition";
import { reconcileActiveAgents } from "@/server/task-state/seams/runtime-reconciliation";
import {
  killFailedRuntimeStartEffect,
  lockOpenRuntimeStartEffect,
  readOpenRuntimeStartEffect,
  settleRuntimeSpawnEffectsFromEvidence,
} from "@/server/task-state/effects/runtime-spawn-settlement";
import { firstStartTransientRetries } from "@/server/task-state/effects/runtime-spawn";
import {
  rearmFirstStartAfterTransientFailure,
  expiredSpawnWitness,
  rearmSpawnAfterCredentialExpiry,
  SpawnFailedStartOwnerChangedError,
  spawnFailureRetryPark,
  firstStartRetryAvailableAt,
  shutdownCancelledRetryPark,
  TRANSIENT_SPAWN_PARK_MAX,
} from "@/server/runtime/signals/spawn-failure";
import type { TaskEffectRow } from "@/server/task-state/effects/claim";
import type { TaskEntityDependencySource } from "@/server/task-state/entity-dependencies";
import {
  mutateTaskPresentationInTransaction as mutateRelationalTaskPresentationInTransaction,
  type TaskPresentationMutationResult,
} from "@/server/task-state/presentation-mutation";
import {
  canonicalOwnerMutationDate,
  TaskOwnerMutationConflictError,
} from "@/server/task-state/owner-mutations";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import {
  decodeProjectionMutationInputText,
  serializeProjectionMutationInput,
} from "@/server/task-state/transition-input";
import {
  LifecycleDuplicateError,
  type LifecycleAppendResult,
  type LifecyclePublicationIntent,
} from "@/server/lifecycle/projector";
import {
  LIVE_AGENT_STATES,
  declineAgentLiveTransition,
  type AgentLiveTransitionDecline,
} from "@/server/task-state/runtime-capacity";
import type { Tx } from "@/server/task-state/tx";
import {
  consumeDeliveredInput,
  pendingInputTerminalRemovalIdentity,
  terminallyRemovePendingInput,
  terminallyRemovePendingInputsForAgent,
  unclaimPendingInputsForIncarnation,
  settleExitedIncarnationInputs,
} from "@/server/engine/pending-input-outbox";
import { dreamInputOutstanding } from "@/server/engine/dream-input";
import { isFinalDeliberateStop } from "@/server/engine/agent-input-capability";
import {
  SessionSupersededError,
  type AppDbOrTx,
  type SessionAuthority,
} from "@/server/runtime/session-authority";

// Re-export for consumers that import from this module
export { mapWireStateToDbAgentState } from "./signals/agent-state";

const MIN_PROBE_INTERVAL_MS = 15 * 60 * 1000;
const MIN_PROBE_EVENTS = 50;

function processTerminalEvidence(
  runtimeId: string,
  agentId: number,
  executionGeneration: number,
  spawnIncarnationId: string | undefined,
): Extract<TerminalCommandEvidence, { kind: "runtime_signal"; scope: "process" }> | null {
  if (spawnIncarnationId === undefined) return null;
  return {
    kind: "runtime_signal",
    scope: "process",
    runtimeId,
    agentId: String(agentId),
    executionGeneration,
    spawnIncarnationId,
  };
}

function projectedRuntimeAgentTiming(
  agent: typeof agents.$inferSelect,
  state: typeof agent.state,
  now: Date,
) {
  const wasRunningSince = agent.runningSince?.getTime();
  return {
    stoppedAt: state === "unknown" || state === "errored" ? now : null,
    runningMs:
      state === "working" || wasRunningSince === undefined
        ? agent.runningMs
        : agent.runningMs + Math.max(0, now.getTime() - wasRunningSince),
    runningSince: state === "working" ? (agent.runningSince ?? now) : null,
  };
}

async function publishRuntimeProjectionTransition(
  transition:
    | Awaited<ReturnType<typeof mutateRelationalTaskPresentationInTransaction>>
    | LifecycleAppendResult<void>,
  authority?: SessionAuthority,
  db?: ReturnType<typeof getDb>,
): Promise<void> {
  if ("status" in transition) {
    await publishRuntimeLifecycleIntents(db ?? getDb(), [transition.publicationIntent], authority);
    return;
  }
  if (transition.replayed) return;
  await publishCommittedTaskMutationWithoutPreImage(
    db ?? getDb(),
    {
      taskId: transition.taskId,
      signals: [{ tag: "taskChanged" }, { tag: "agentChanged" }],
    },
    authority,
  );
}

export type RuntimeSignalAuthorityClassification = "fenced" | "no-effect";

/**
 * Compiler forcing function for session-authority review. Every new wire
 * signal must be classified before it can compile; the corpus test separately
 * proves the runtime schema and this object's keys have not drifted at runtime.
 * Handshake is classified as fenced by its authenticated sequence-allocation
 * and takeover CAS; every other entry consumes the accepted session token.
 */
export const RUNTIME_SIGNAL_AUTHORITY_CLASSIFICATION = {
  SpawnProgress: "fenced",
  ExternalMcpCall: "fenced",
  McpStdioExited: "fenced",
  McpCredentialsStale: "fenced",
  AdapterCatalogUpdated: "fenced",
  Handshake: "fenced",
  AgentSpawned: "fenced",
  SpawnFailed: "fenced",
  ForkContextCaptured: "fenced",
  ForkContextFailed: "fenced",
  AgentStateChanged: "fenced",
  InputDeliveryDropped: "fenced",
  InputSent: "fenced",
  AgentExited: "fenced",
  AgentInactivityObserved: "fenced",
  ContextLength: "fenced",
  AgentMessage: "fenced",
  SubagentMessage: "fenced",
  AgentResponseDelta: "fenced",
  WorktreeChanged: "fenced",
  CommitDetected: "fenced",
  AuthRequired: "fenced",
  AuthComplete: "fenced",
  AuthFailed: "fenced",
  ActiveAgents: "fenced",
  RuntimeDraining: "fenced",
  SessionStarted: "fenced",
  SessionResumable: "fenced",
  PtyOutput: "fenced",
  FeedbackRequested: "fenced",
  TokenUsage: "fenced",
  ClaudeUsageReport: "fenced",
  CodexUsageReport: "fenced",
  DevServerStarted: "fenced",
  DevServerStopped: "fenced",
  DevServerFailed: "fenced",
  RuntimeOperationFailed: "fenced",
  ToolchainsInstallStarted: "fenced",
  ToolchainsInstallFinished: "fenced",
  AgentArtifact: "fenced",
  AgentArtifactFailed: "fenced",
  WireframePresented: "fenced",
  PlaywrightSessionsChanged: "fenced",
  BranchStatus: "fenced",
  PrePushHookStarted: "fenced",
  GitPushFinished: "fenced",
  GitPushCredentialRenewalRequested: "fenced",
  GitPushSshPermissionRequested: "fenced",
  RepoFetchDue: "fenced",
} as const satisfies Record<RuntimeSignal["type"], RuntimeSignalAuthorityClassification>;

/**
 * Reassert the durable repository-invalidation fence and tear down any process that survived it.
 *
 * Two DIFFERENT generations are in play and conflating them is silent failure.
 *
 * The durable repair below CASes on the ROW's generation: it is a pure function
 * of the row's own marker, so it must claim exactly the row it read.
 *
 * The teardown commands are fenced on the generation of the process actually
 * ALIVE, which is not always the row's. Invalidation bumps the row to N+1 while
 * a supervisor that spawned at N keeps running and never learns about the bump.
 * Addressing that process as N+1 fails twice over: the runtime rejects the
 * StopAgent outright (`runtime/src/engine/mod.rs:1407`), and the follow-up
 * RemoveWorktree is then refused too, because the agent is still live
 * (`mod.rs:1580`). The row would read repaired while nothing was torn down.
 * `invalidateAgentExecutionTargets` and `verifySpawnExecutionGeneration`
 * (engine/agent-execution-repo.ts) already fence their own teardown on the
 * pre-bump generation for this reason; so does the `ActiveAgents`
 * stale-generation branch below, which uses the snapshot's generation.
 *
 * The default keeps the callers that DO observe the post-bump generation — the
 * `ActiveAgents` present-at-fenced-generation and absent-from-snapshot arms —
 * unchanged.
 */
async function refireExecutionInvalidationFence(
  db: ReturnType<typeof getDb>,
  agent: typeof agents.$inferSelect,
  _worktreePath = agent.worktreePath,
  _teardownGeneration = agent.executionGeneration,
  authority?: SessionAuthority,
  deferRuntimeEffect?: (effect: () => Promise<void>) => void,
  liveWitness?: ExecutionInvalidationLiveWitness,
): Promise<void> {
  if (liveWitness && !authority) return;
  // Fence the durable repair as one short write. Do not hold the authority
  // lock while awaiting runtime commands: dispatch has its own synchronous
  // session fence, and a replacement handshake must remain able to proceed.
  const repairInTransaction = async (writer: Tx) => {
    const [task] = await writer
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, agent.taskId))
      .for(TASK_ROW_LOCK)
      .limit(1);
    const [state] = await writer
      .select({ taskId: taskStates.taskId })
      .from(taskStates)
      .where(eq(taskStates.taskId, agent.taskId))
      .for("update")
      .limit(1);
    const [current] = await writer
      .select()
      .from(agents)
      .where(
        and(
          eq(agents.id, agent.id),
          eq(agents.taskId, agent.taskId),
          eq(agents.errorType, EXECUTION_REPO_INVALIDATED),
          eq(agents.executionGeneration, agent.executionGeneration),
        ),
      )
      .for("update")
      .limit(1);
    if (task === undefined || state === undefined || current === undefined) return undefined;
    const stoppedAt = new Date();
    const transition = await mutateRelationalTaskPresentationInTransaction(
      writer,
      {
        taskId: agent.taskId,
        commandId: `execution-invalidation-refire:${String(agent.id)}:${String(agent.executionGeneration)}`,
        kind: "recompute_projections",
        ingress: "runtime_signal",
        payloadHash: hashTaskStatePayload({
          agentId: agent.id,
          executionGeneration: agent.executionGeneration,
          errorType: EXECUTION_REPO_INVALIDATED,
        }),
      },
      serializeProjectionMutationInput({
        ownerMutations: [
          {
            ownerKind: "agent",
            ownerId: agent.id,
            expected: {
              state: current.state,
              pid: current.pid,
              errorType: EXECUTION_REPO_INVALIDATED,
              executionGeneration: current.executionGeneration,
              intentionalStopAt: current.intentionalStopAt,
              stopReason: current.stopReason,
            },
            changes: {
              state: "errored",
              pid: null,
              errorType: EXECUTION_REPO_INVALIDATED,
              executionGeneration: current.executionGeneration,
              intentionalStopAt: current.intentionalStopAt ?? stoppedAt,
              stopReason: EXECUTION_REPO_INVALIDATED,
            },
          },
        ],
      }),
    );
    const [updated] = await writer
      .select()
      .from(agents)
      .where(
        and(
          eq(agents.id, agent.id),
          eq(agents.errorType, EXECUTION_REPO_INVALIDATED),
          eq(agents.executionGeneration, agent.executionGeneration),
        ),
      )
      .limit(1);
    return updated === undefined ? undefined : { current: updated, transition };
  };
  const repair = (writer: AppDbOrTx) => {
    if ("$client" in writer) return writer.transaction(repairInTransaction);
    return repairInTransaction(writer);
  };
  const fenced = authority ? await authority.runFenced(db, repair) : await repair(db);
  if (!fenced) return;
  const teardown = async () => {
    if (!fenced.transition.replayed) {
      await publishCommittedTaskMutationWithoutPreImage(deferRuntimeEffect ? getDb() : db, {
        taskId: fenced.current.taskId,
        signals: [{ tag: "agentChanged" }, { tag: "taskChanged" }],
      });
    }
    // `db` is the receipt transaction when this repair was classified inside
    // handleRuntimeSignalCore. Deferred effects run only after that transaction
    // commits, so retaining it here produces a closed-transaction handle and
    // strands the durable stop until another sweep. Re-enter through the root
    // database for the post-commit effect pass.
    const reconciliation =
      liveWitness && authority ? { witness: liveWitness, authority } : undefined;
    await ensureExecutionInvalidationTeardown(
      deferRuntimeEffect ? getDb() : db,
      fenced.current,
      reconciliation,
    );
  };
  if (deferRuntimeEffect) {
    deferRuntimeEffect(teardown);
    return;
  }
  await teardown();
}

/**
 * Fire-and-forget: stop the preview tunnel for an agent (if any) and clean up
 * the registry.  Called when DevServerStopped / DevServerFailed signals arrive.
 */
async function teardownPreviewTunnel(
  agentId: string,
  runtimeId: string,
  executionGeneration: number,
  tunnel: PreviewRecord,
  authority?: SessionAuthority,
): Promise<void> {
  await previewCoordinator().remove(tunnel);
  const tunnelId = tunnel.tunnelId;
  if (isRuntimeConnected(runtimeId)) {
    sendRuntimeCommand(
      runtimeId,
      stopPreviewTunnelCommand(agentId, tunnelId, "dev-server", executionGeneration),
      undefined,
      authority,
    ).catch((err) => {
      console.warn(`[signals] stopPreviewTunnel for agent ${agentId}:`, err);
    });
  }
}

export function runtimeAgentExitRepairKey(eventId: string): string {
  return `${RUNTIME_AGENT_EXIT_REPAIR_PREFIX}${eventId}`;
}

export function parseRuntimeAgentExitRepairKey(repairKey: string): string | null {
  if (!repairKey.startsWith(RUNTIME_AGENT_EXIT_REPAIR_PREFIX)) return null;
  const eventId = repairKey.slice(RUNTIME_AGENT_EXIT_REPAIR_PREFIX.length);
  return eventId.length > 0 ? eventId : null;
}

type PersistableRuntimeSignal = Exclude<
  RuntimeSignal,
  { type: "RuntimeOperationFailed" | "ToolchainsInstallStarted" | "ToolchainsInstallFinished" }
>;

function sanitizeWireSignal(signal: PersistableRuntimeSignal): WireSignal {
  if (signal.type === "AgentStateChanged") {
    const presentation = { ...signal };
    delete presentation.rssBytes;
    delete presentation.cpuPercent;
    delete presentation.resourceRefresh;
    return presentation;
  }
  if (signal.type !== "Handshake") return signal;
  return { ...signal, admission: { ...signal.admission, admissionToken: "" } };
}

async function failTaskForUnexpectedCoordinatorLoss(input: {
  db: ReturnType<typeof getDb>;
  taskId: string;
  coordinatorAgentId: number;
  breakerStop?: boolean;
  goalParentPrefix?: LockedLifecycleTaskPrefix;
  commandId: string;
  terminalEvidence: ReturnType<typeof processTerminalEvidence>;
  authority?: SessionAuthority;
  deferRuntimeEffect?: (effect: () => Promise<void>) => void;
  runRuntimeEffect: (effect: () => Promise<void>) => Promise<void>;
}): Promise<void> {
  const { db, taskId, coordinatorAgentId, commandId, terminalEvidence, deferRuntimeEffect } = input;
  const coord = await getCoordinatorAgentForTask(db, taskId);
  if (coord?.id !== coordinatorAgentId) return;

  const taskRows = await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
  const task = taskRows[0];
  const taskState = await resolveTaskState(db, taskId, { repairForProposal: true });
  if (!task || !taskState) return;
  const terminalCommandId = `${commandId}:task-terminal`;
  if (
    taskState.phase !== "closed" &&
    taskState.phase !== "execute" &&
    taskState.phase !== "plan" &&
    !(input.breakerStop && taskState.phase === "assess")
  ) {
    return;
  }

  await claimTaskCloseTransition(db, taskId, {
    status: "failed",
    goalParentPrefix: input.goalParentPrefix,
    cause: "agent_exit",
    commandId: terminalCommandId,
    ingress: terminalEvidence === null ? "scheduler" : "runtime_signal",
    terminalEvidence: terminalEvidence ?? undefined,
    // The lost coordinator's agent state and the failed Result ride the close's group.
    commitPublication: (root) =>
      publishCommittedTaskMutationWithoutPreImage(root, {
        taskId,
        signals: [{ tag: "taskStateChanged" }, { tag: "agentChanged" }],
        slices: ["taskState", "agents", "results"],
      }),
    // Recheck the breaker under the terminal command's owner locks. A user
    // reset racing this followup must roll back the terminal proposal.
    ...(input.breakerStop
      ? {
          ownerMutations: [
            {
              ownerKind: "agent" as const,
              ownerId: coordinatorAgentId,
              expected: { state: "errored" as const, errorType: "nudge_loop" },
              changes: { errorType: "nudge_loop" },
            },
          ],
        }
      : {}),
  });

  if (task.kind === "goal") {
    deferRuntimeEffect?.(() => dispatchPendingGoalCascadeEffects(getDb(), task.id));
  }
}

type AgentExitedPayload = Extract<
  ReturnType<typeof agentLifecycleEventPayloadSchema.parse>,
  { type: "AgentLifecycleExited" }
>;

interface ExitProcessStop {
  id: string;
  payload: (typeof taskEffects.$inferSelect)["payload"];
  originKey: string;
}

/** What the follow-up reads before its first owner write. */
interface ExitFollowupFacts {
  event: typeof events.$inferSelect;
  payload: AgentExitedPayload;
  stoppedOwner: typeof agents.$inferSelect | undefined;
  idleRestExit: boolean;
  exactProcessStops: ExitProcessStop[];
  lossDecided: boolean;
  lossRepairId: string | null;
}

export type RuntimeAgentExitFollowupOutcome =
  | "succeeded"
  | "invalid"
  /** The follow-up completed its effect through the handler-owned fence. */
  | "completed_in_handler"
  | { rejected: EffectExecutionFenceFailure };

/** The exact exited process, or null when the event cannot own this follow-up. */
function exitedPayload(
  event: typeof events.$inferSelect | undefined,
  targetAgentId: string,
): AgentExitedPayload | null {
  if (!event || event.agentId === null || String(event.agentId) !== targetAgentId) return null;
  const parsed = agentLifecycleEventPayloadSchema.safeParse(event.payload);
  if (!parsed.success || parsed.data.type !== "AgentLifecycleExited") return null;
  return parsed.data;
}

function exitLossDecided(payload: (typeof taskEffects.$inferSelect)["payload"]): boolean {
  return (
    payload !== null &&
    typeof payload === "object" &&
    "validatorLossCaptured" in payload &&
    payload.validatorLossCaptured === true
  );
}

function exitLossCaptureWhere(taskId: string, targetAgentId: string, eventId: string) {
  return and(
    eq(taskEffects.taskId, taskId),
    eq(taskEffects.effectKind, "db_repair"),
    eq(taskEffects.target, targetAgentId),
    eq(taskEffects.originKey, validatorLossOriginKey(`exit:${eventId}`)),
  );
}

function exactProcessStopsWhere(taskId: string, payload: AgentExitedPayload) {
  return and(
    eq(taskEffects.taskId, taskId),
    eq(taskEffects.effectKind, "runtime_stop"),
    eq(taskEffects.target, String(payload.agentId)),
    eq(taskEffects.runtimeId, payload.runtimeId),
    eq(taskEffects.executionGeneration, payload.executionGeneration),
    payload.spawnIncarnationId == null
      ? isNull(taskEffects.spawnIncarnationId)
      : eq(taskEffects.spawnIncarnationId, payload.spawnIncarnationId),
    ne(taskEffects.state, "dead"),
  );
}

function spawnOwnerWhere(taskId: string, payload: AgentExitedPayload) {
  return and(
    eq(taskEffects.taskId, taskId),
    eq(taskEffects.target, `${String(payload.agentId)}:${String(payload.executionGeneration)}`),
    sql`${taskEffects.effectKind} IN ('agent_spawn_request', 'db_repair')`,
    sql`${taskEffects.state} IN ('pending', 'leased', 'ambiguous')`,
  );
}

function isManualReplacementStop(stop: ExitProcessStop): boolean {
  return (
    typeof stop.payload === "object" && stop.payload !== null && "manualReplacement" in stop.payload
  );
}

function isBreakerStop(facts: ExitFollowupFacts): boolean {
  const { stoppedOwner, payload, event } = facts;
  return (
    stoppedOwner?.state === "errored" &&
    stoppedOwner.errorType === "nudge_loop" &&
    stoppedOwner.lastLifecycleEventId === event.id &&
    facts.exactProcessStops.some(
      (stop) =>
        (typeof stop.payload === "object" &&
          stop.payload !== null &&
          "purpose" in stop.payload &&
          stop.payload.purpose === "nudge_loop") ||
        stop.originKey ===
          stableTaskEffectOriginKey(
            "nudge_loop",
            `${payload.agentId}:${payload.executionGeneration}`,
          ),
    )
  );
}

function coordinatorLossApplies(facts: ExitFollowupFacts, breakerStop: boolean): boolean {
  const { stoppedOwner, payload } = facts;
  // An `errored` exit is one of two fences. Execution invalidation parks the
  // coordinator for a replacement, which is not a loss; a tripped loop breaker
  // stays `errored` so only a user lifts it, and on a coordinator that is still
  // the loss the cascade exists for.
  const executionFencedExit =
    payload.state === "errored" && stoppedOwner?.errorType !== "nudge_loop";
  return (
    stoppedOwner !== undefined &&
    (breakerStop ||
      (facts.exactProcessStops.length === 0 &&
        !executionFencedExit &&
        payload.priorState !== "unknown" &&
        payload.reason !== "stopped"))
  );
}

class ExitFollowupRollback extends Error {
  constructor(readonly outcome: "invalid" | { rejected: EffectExecutionFenceFailure }) {
    super("runtime exit follow-up wrote nothing");
  }
}

/**
 * The fenced follow-up's owner transaction. A plain exit (no user-stop
 * release, error notice, replacement or breaker stop, running pass,
 * coordinator loss, dream work or spawn owner) ends its guardrail episode,
 * re-arms quiescence and completes its effect here. Any other exit stamps
 * dispatch and returns its facts to the step-by-step follow-up.
 */
async function decideFencedExitFollowup(
  db: AppDb,
  eventId: string,
  targetAgentId: string,
  owned: { effect: typeof taskEffects.$inferSelect; fence: EffectExecutionFence },
): Promise<
  | {
      kind: "completed" | "dispatched";
      facts: ExitFollowupFacts;
      effect: typeof taskEffects.$inferSelect;
    }
  | { kind: "aborted"; outcome: "invalid" | { rejected: EffectExecutionFenceFailure } }
> {
  try {
    return await runEffectOwnerTransaction(db, owned.effect, async (tx) => {
      const fenced = await owned.fence.recheck(tx);
      if (fenced.outcome === "rejected") throw new ExitFollowupRollback({ rejected: fenced });
      const [row] = await tx
        .select({ event: events, owner: agents })
        .from(events)
        .leftJoin(
          agents,
          and(
            eq(agents.taskId, events.taskId),
            sql`${agents.id}::text = ${events.payload}->>'agentId'`,
            sql`${agents.runtimeId} = ${events.payload}->>'runtimeId'`,
            sql`${agents.executionGeneration}::text = ${events.payload}->>'executionGeneration'`,
            sql`${agents.turnIncarnationId} IS NOT DISTINCT FROM ${events.payload}->>'spawnIncarnationId'`,
          ),
        )
        .where(and(eq(events.id, eventId), eq(events.eventType, "AgentLifecycleExited")))
        .limit(1);
      const payload = exitedPayload(row?.event, targetAgentId);
      if (!row || !payload) throw new ExitFollowupRollback("invalid");
      const taskId = row.event.taskId;
      const owner = {
        id: payload.agentId,
        taskId,
        runtimeId: payload.runtimeId,
        executionGeneration: payload.executionGeneration,
        turnIncarnationId: payload.spawnIncarnationId,
      };
      // The claimed follow-up already carries its immutable receipt decision.
      const lossDecided = exitLossDecided(owned.effect.payload);
      const factRows = await tx.execute<{
        idle_rest: boolean;
        stops: ExitProcessStop[];
        loss_repair_id: string | null;
        legacy_running_validations: boolean;
        dream_work: boolean;
        spawn_owner: boolean;
      }>(sql`SELECT
        ${exists(exactIdleRestStopQuery(tx, owner))} AS idle_rest,
        coalesce((
          SELECT json_agg(json_build_object(
            'id', ${taskEffects.id}, 'payload', ${taskEffects.payload}, 'originKey', ${taskEffects.originKey}
          ) ORDER BY ${taskEffects.id})
          FROM ${taskEffects} WHERE ${exactProcessStopsWhere(taskId, payload)}
        ), '[]'::json) AS stops,
        ${
          lossDecided
            ? sql`(SELECT ${taskEffects.id} FROM ${taskEffects} WHERE ${exitLossCaptureWhere(taskId, targetAgentId, eventId)} LIMIT 1)`
            : sql`NULL::text`
        } AS loss_repair_id,
        ${
          lossDecided
            ? sql`false`
            : sql`EXISTS (
              SELECT 1 FROM ${validations}
              WHERE ${runningValidationsForAgentWhere(payload.agentId, payload.executionGeneration)}
            )`
        } AS legacy_running_validations,
        (EXISTS (SELECT 1 FROM ${agents} WHERE ${dueAbandonedWorkerDreamWhere({ taskId, now: new Date() })})
          OR ${exists(nextWorkerDreamCandidateQuery(tx, taskId))}) AS dream_work,
        EXISTS (SELECT 1 FROM ${taskEffects} WHERE ${spawnOwnerWhere(taskId, payload)}) AS spawn_owner`);
      const read = factRows.rows[0];
      if (!read) throw new Error("runtime exit follow-up facts returned no row");
      const facts: ExitFollowupFacts = {
        event: row.event,
        payload,
        stoppedOwner: row.owner ?? undefined,
        idleRestExit: read.idle_rest,
        exactProcessStops: read.stops,
        lossDecided,
        lossRepairId: read.loss_repair_id,
      };
      if (
        facts.exactProcessStops.some((stop) => isTaskPauseStopPayload(stop.payload)) ||
        (await readTaskExecutionPaused(tx, { taskId, agentId: payload.agentId }))
      )
        return { kind: "completed", facts, effect: await owned.fence.complete(tx) };
      await endActivePollGuardrailEpisodeInTransaction(tx, payload.agentId, "agent_stopped");
      const { stoppedOwner, idleRestExit } = facts;
      const manualStops = facts.exactProcessStops.filter(isManualReplacementStop).length;
      const plain =
        !(
          !idleRestExit &&
          stoppedOwner?.intentionalStopAt != null &&
          stoppedOwner.stopReason === "user_stop"
        ) &&
        !(!idleRestExit && payload.state !== "errored" && payload.reason === "error") &&
        manualStops === 0 &&
        facts.lossRepairId === null &&
        !(
          !facts.lossDecided &&
          !idleRestExit &&
          payload.runtimeDraining !== true &&
          (stoppedOwner?.retryNotBefore ?? null) === null &&
          read.legacy_running_validations
        ) &&
        !coordinatorLossApplies(facts, isBreakerStop(facts)) &&
        !read.dream_work &&
        !read.spawn_owner;
      if (!plain) return { kind: "dispatched", facts, effect: await owned.fence.dispatch(tx) };
      // The exit receipt armed quiescence with the exit itself; this re-arm makes
      // sure a durable pass also observes this follow-up, even when the job
      // completed before it ran.
      if (!idleRestExit) await armTaskQuiescence(tx, taskId);
      return { kind: "completed", facts, effect: await owned.fence.complete(tx) };
    });
  } catch (error) {
    if (error instanceof ExitFollowupRollback) return { kind: "aborted", outcome: error.outcome };
    throw error;
  }
}

async function readExitFollowupFacts(
  db: AppDb,
  eventId: string,
  targetAgentId: string,
): Promise<ExitFollowupFacts | null> {
  const [event] = await db
    .select()
    .from(events)
    .where(and(eq(events.id, eventId), eq(events.eventType, "AgentLifecycleExited")))
    .limit(1);
  const payload = exitedPayload(event, targetAgentId);
  if (!event || !payload) return null;
  const idleRestExit = await exactIdleRestStop(db, {
    id: payload.agentId,
    taskId: event.taskId,
    runtimeId: payload.runtimeId,
    executionGeneration: payload.executionGeneration,
    turnIncarnationId: payload.spawnIncarnationId,
  });
  await endActivePollGuardrailEpisode(db, payload.agentId, "agent_stopped");
  const [stoppedOwner] = await db
    .select()
    .from(agents)
    .where(
      and(
        eq(agents.id, payload.agentId),
        eq(agents.taskId, event.taskId),
        eq(agents.runtimeId, payload.runtimeId),
        eq(agents.executionGeneration, payload.executionGeneration),
        payload.spawnIncarnationId === null
          ? isNull(agents.turnIncarnationId)
          : eq(agents.turnIncarnationId, payload.spawnIncarnationId),
      ),
    )
    .limit(1);
  // An exact breaker stop is terminal only after process exit evidence. Other
  // requested stops belong to their replacement or shutdown owner.
  const exactProcessStops = await db
    .select({ id: taskEffects.id, payload: taskEffects.payload, originKey: taskEffects.originKey })
    .from(taskEffects)
    .where(exactProcessStopsWhere(event.taskId, payload));
  const [followup] = await db
    .select({ payload: taskEffects.payload })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, event.taskId),
        eq(taskEffects.effectKind, "db_repair"),
        eq(taskEffects.target, targetAgentId),
        eq(taskEffects.originKey, `lifecycle:${event.id}`),
      ),
    )
    .limit(1);
  const lossDecided = exitLossDecided(followup?.payload ?? null);
  const [capture] = lossDecided
    ? await db
        .select({ id: taskEffects.id })
        .from(taskEffects)
        .where(exitLossCaptureWhere(event.taskId, targetAgentId, event.id))
        .limit(1)
    : [];
  return {
    event,
    payload,
    stoppedOwner,
    idleRestExit: idleRestExit !== undefined,
    exactProcessStops,
    lossDecided,
    lossRepairId: capture?.id ?? null,
  };
}

/**
 * Settle what an exited process leaves behind. With `owned`, the follow-up
 * runs its effect's execution fence in its own owner transaction.
 */
export async function runRuntimeAgentExitFollowup(
  db: ReturnType<typeof getDb>,
  eventId: string,
  targetAgentId: string,
  owned?: {
    effect: typeof taskEffects.$inferSelect;
    fence: EffectExecutionFence;
    recordEffectSnapshot?: (effect: typeof taskEffects.$inferSelect) => void;
  },
): Promise<RuntimeAgentExitFollowupOutcome> {
  let facts: ExitFollowupFacts;
  let completed = false;
  if (owned) {
    const decided = await decideFencedExitFollowup(db, eventId, targetAgentId, owned);
    if (decided.kind === "aborted") return decided.outcome;
    owned.recordEffectSnapshot?.(decided.effect);
    completed = decided.kind === "completed";
    facts = decided.facts;
  } else {
    const read = await readExitFollowupFacts(db, eventId, targetAgentId);
    if (read === null) return "invalid";
    facts = read;
  }
  const {
    event,
    payload,
    stoppedOwner,
    idleRestExit,
    exactProcessStops,
    lossDecided,
    lossRepairId,
  } = facts;
  if (
    exactProcessStops.some((stop) => isTaskPauseStopPayload(stop.payload)) ||
    (await readTaskExecutionPaused(db, { taskId: event.taskId, agentId: payload.agentId }))
  )
    return completed ? "completed_in_handler" : "succeeded";
  let notificationFailure: Error | null = null;
  if (!completed) {
    if (lossRepairId !== null) await dispatchValidatorRestartLoss(db, lossRepairId);
    const signal: Extract<RuntimeSignal, { type: "AgentExited" }> = {
      type: "AgentExited",
      agentId: String(payload.agentId),
      executionGeneration: payload.executionGeneration,
      ...(payload.spawnIncarnationId ? { spawnIncarnationId: payload.spawnIncarnationId } : {}),
      exitCode: payload.exitCode,
      signal: payload.signal,
      exitReason: payload.reason,
    };
    if (
      !idleRestExit &&
      stoppedOwner?.intentionalStopAt !== null &&
      stoppedOwner?.stopReason === "user_stop"
    ) {
      await releaseTodosForRetiredAgent(db, {
        taskId: event.taskId,
        agent: stoppedOwner,
        reason: "worker stopped by user",
        notify: true,
        skipValidationLoss: lossDecided,
      });
    }
    if (!idleRestExit && payload.state !== "errored" && payload.reason === "error") {
      const coordinator = await getCoordinatorAgentForTask(db, event.taskId);
      if (coordinator?.id !== payload.agentId) {
        try {
          const notified = await maybeNotifyCoordinatorForWorkerSignal(signal, undefined, db, {
            notificationId: `runtime-agent-exit:${eventId}`,
            throwOnFailure: true,
          });
          if (!notified) throw new Error("worker exit notification was not durably delivered");
        } catch (error) {
          notificationFailure = error instanceof Error ? error : new Error(String(error));
        }
      }
    }
    const manualReplacementStops = exactProcessStops.filter(isManualReplacementStop);
    // Historical receipts without a frozen loss decision use the legacy
    // generation scan. New receipts own their exact pass set independently.
    if (
      !lossDecided &&
      !idleRestExit &&
      payload.runtimeDraining !== true &&
      manualReplacementStops.length === 0 &&
      (stoppedOwner?.retryNotBefore ?? null) === null
    )
      await failRunningValidationsForAgent(db, payload.agentId, payload.executionGeneration);
    for (const stop of manualReplacementStops) {
      const [effect] = await db.select().from(taskEffects).where(eq(taskEffects.id, stop.id));
      if (effect) await confirmManualAgentReplacementStop(db, effect, { exitEventId: event.id });
    }
    const breakerStop = isBreakerStop(facts);
    if (coordinatorLossApplies(facts, breakerStop)) {
      const terminalEvidence = processTerminalEvidence(
        payload.runtimeId,
        payload.agentId,
        payload.executionGeneration,
        payload.spawnIncarnationId ?? undefined,
      );
      await failTaskForUnexpectedCoordinatorLoss({
        db,
        taskId: event.taskId,
        coordinatorAgentId: payload.agentId,
        commandId: `${eventId}:coordinator-exit`,
        breakerStop,
        terminalEvidence,
        runRuntimeEffect: async (effect) => effect(),
      });
    }
    await dispatchNextWorkerDreamWithRuntimeAuthority(db, event.taskId);
    // The exit receipt armed quiescence with the exit itself; this re-arm makes
    // sure a durable pass also observes the mutations above, even when the job
    // completed before this follow-up ran.
    if (!idleRestExit) await armTaskQuiescence(db, event.taskId);
    const [spawnOwner] = await db
      .select({ id: taskEffects.id })
      .from(taskEffects)
      .where(spawnOwnerWhere(event.taskId, payload))
      .limit(1);
    if (spawnOwner) await dispatchAgentSpawnRepair(db, spawnOwner.id);
  }
  // Every writer above publishes its own change in its own commit.
  if (notificationFailure !== null) throw notificationFailure;
  return completed ? "completed_in_handler" : "succeeded";
}

async function taskIdForAgent(db: ReturnType<typeof getDb>, agentId: number) {
  const rows = await db
    .select({ taskId: agents.taskId })
    .from(agents)
    .where(eq(agents.id, agentId))
    .limit(1);
  return rows[0]?.taskId ?? null;
}

function updateRuntimeUsageRow<Row extends { id: string }>(
  tx: AppDbOrTx,
  runtimeId: string,
  update: (predicate: SQL) => PromiseLike<Row[]>,
  options?: { nonWaiting?: boolean },
): PromiseLike<Row[]> {
  const predicate = eq(runtimes.id, runtimeId);
  if (!options?.nonWaiting) return update(predicate);
  return acquireRowLocks(tx, {
    site: "runtime usage row",
    ids: [runtimeId],
    lock: () =>
      update(
        sql`${predicate} AND ${runtimes.id} = ${tx
          .select({ id: runtimes.id })
          .from(runtimes)
          .where(predicate)
          .for("no key update", { skipLocked: true })}`,
      ),
    idOf: (row) => row.id,
    existing: async () =>
      (await tx.select({ id: runtimes.id }).from(runtimes).where(predicate)).map((row) => row.id),
  });
}

const usageWriteRetry = { extraRetryableCodes: new Set(["55P03"]) };
const usageTriggers = new WeakMap<SessionAuthority, Promise<void>>();

export async function triggerClaudeUsageProbe(
  db: ReturnType<typeof getDb>,
  agentRow: Pick<typeof agents.$inferSelect, "agentConfig" | "runtimeId">,
  taskId: string | null,
  authority?: SessionAuthority,
): Promise<void> {
  if (agentRow.agentConfig.type !== "claude" || !agentRow.runtimeId || !taskId) return;
  const runtimeId = agentRow.runtimeId;
  const inFlight = authority ? usageTriggers.get(authority) : undefined;
  if (inFlight) return inFlight;
  const work = (async () => {
    const write = async (tx: AppDbOrTx) => {
      // A blocked runtime keeps no due intent, so nothing is woken for it.
      const values = {
        usageProbeDueAt: sql`CASE WHEN ${runtimes.usageProbeBlockedAt} IS NULL THEN least(coalesce(${runtimes.usageProbeDueAt}, date_trunc('milliseconds', now())), date_trunc('milliseconds', now())) END`,
        usageProbeTaskId: taskId,
        usageProbeSeq: sql`${runtimes.usageProbeSeq} + 1`,
      };
      const written = { id: runtimes.id, blockedAt: runtimes.usageProbeBlockedAt };
      const rows = authority
        ? await updateRuntimeUsageRow(
            tx,
            runtimeId,
            (predicate) => tx.update(runtimes).set(values).where(predicate).returning(written),
            { nonWaiting: true },
          )
        : await tx
            .update(runtimes)
            .set(values)
            .where(eq(runtimes.id, runtimeId))
            .returning(written);
      if (rows[0]?.blockedAt === null) await requestDispatch(tx, runtimeId);
    };
    if (authority) await withDbRetry(() => authority.runFenced(db, write), usageWriteRetry);
    else await db.transaction(write);
  })();
  if (authority) usageTriggers.set(authority, work);
  try {
    await work;
  } finally {
    if (authority) usageTriggers.delete(authority);
  }
}

/**
 * Lift the usage-probe block for a reply from an exact Claude owner. The owner
 * is rechecked inside the write: an agent replaced since the caller's read
 * leaves the block set. The recheck sits in SET because the non-waiting row
 * lock reads an unmatched row as contention.
 */
async function clearUsageProbeBlock(
  db: ReturnType<typeof getDb>,
  runtimeId: string,
  agentId: number,
  generation: number,
  incarnation: string | undefined,
  authority?: SessionAuthority,
): Promise<void> {
  const unblock = async (tx: AppDbOrTx) => {
    const exactOwner = exists(
      tx
        .select({ id: agents.id })
        .from(agents)
        .where(
          and(
            eq(agents.id, agentId),
            eq(agents.runtimeId, runtimeId),
            eq(agents.executionGeneration, generation),
            incarnation === undefined ? undefined : eq(agents.turnIncarnationId, incarnation),
            sql`${agents.agentConfig}->>'type' = 'claude'`,
          ),
        ),
    );
    return await updateRuntimeUsageRow(
      tx,
      runtimeId,
      (predicate) =>
        tx
          .update(runtimes)
          .set({
            usageProbeBlockedAt: sql`CASE WHEN ${exactOwner} THEN NULL ELSE ${runtimes.usageProbeBlockedAt} END`,
          })
          .where(predicate)
          .returning({ id: runtimes.id }),
      { nonWaiting: authority !== undefined },
    );
  };
  if (authority) await withDbRetry(() => authority.runFenced(db, unblock), usageWriteRetry);
  else await db.transaction(unblock);
}

/**
 * Opportunistically probe Claude `/usage` based on a 15-min cooldown and a
 * 50-event volume threshold. Fire-and-forget from the signal pipeline.
 */
interface UsageProbeVolume {
  pending: number;
  baseline: number;
  lastProbeAt: Date | null;
  lastTriggerAt: number;
  flushing: boolean;
  triggering: boolean;
  initialized?: Promise<void>;
}
const usageVolumeByAuthority = new WeakMap<SessionAuthority, UsageProbeVolume>();
const unfencedUsageVolumes = new WeakMap<AppDb, Map<string, UsageProbeVolume>>();

export async function maybeProbeClaudeUsage(
  db: ReturnType<typeof getDb>,
  runtimeId: string,
  agentId: number,
  signal: RuntimeSignal,
  authority?: SessionAuthority,
): Promise<void> {
  const [agentRow] = await db
    .select({
      agentConfig: agents.agentConfig,
      runtimeId: agents.runtimeId,
      taskId: agents.taskId,
      count: runtimes.eventsSinceLastUsageProbe,
      lastProbeAt: runtimes.lastUsageProbeAt,
      blockedAt: runtimes.usageProbeBlockedAt,
      executionGeneration: agents.executionGeneration,
      turnIncarnationId: agents.turnIncarnationId,
    })
    .from(agents)
    .leftJoin(runtimes, eq(runtimes.id, agents.runtimeId))
    .where(eq(agents.id, agentId))
    .limit(1);
  if (agentRow?.agentConfig.type !== "claude" || agentRow.runtimeId !== runtimeId) return;
  if (agentRow.blockedAt) {
    // Only a model reply from the current Claude incarnation lifts the block
    // a probe without quota access set; nothing else counts toward a probe.
    if (signal.type !== "AgentMessage" && signal.type !== "SubagentMessage") return;
    const generation = signal.executionGeneration ?? 0;
    const incarnation = "spawnIncarnationId" in signal ? signal.spawnIncarnationId : undefined;
    if (
      agentRow.executionGeneration !== generation ||
      (incarnation !== undefined && agentRow.turnIncarnationId !== incarnation)
    )
      return;
    await clearUsageProbeBlock(db, runtimeId, agentId, generation, incarnation, authority);
  }
  let unfenced = unfencedUsageVolumes.get(db);
  if (!authority && !unfenced) {
    unfenced = new Map();
    unfencedUsageVolumes.set(db, unfenced);
  }
  const volume =
    (authority ? usageVolumeByAuthority.get(authority) : unfenced?.get(runtimeId)) ??
    ({
      pending: 0,
      baseline: 0,
      lastProbeAt: null,
      lastTriggerAt: 0,
      flushing: false,
      triggering: false,
    } satisfies UsageProbeVolume);
  if (authority) usageVolumeByAuthority.set(authority, volume);
  else unfenced?.set(runtimeId, volume);
  volume.initialized ??= Promise.resolve().then(() => {
    volume.baseline = agentRow.count ?? 0;
    volume.lastProbeAt = agentRow.lastProbeAt;
  });
  await volume.initialized;
  volume.pending += 1;
  if (volume.pending >= 10 && !volume.flushing) {
    volume.flushing = true;
    try {
      // A crash may lose the in-flight batch and events counted during a blocked flush.
      while (volume.pending >= 10) {
        const n = volume.pending;
        volume.pending = 0;
        try {
          const increment = async (tx: AppDbOrTx) =>
            updateRuntimeUsageRow(
              tx,
              runtimeId,
              (predicate) =>
                tx
                  .update(runtimes)
                  .set({
                    eventsSinceLastUsageProbe: sql`${runtimes.eventsSinceLastUsageProbe} + ${n}`,
                  })
                  .where(predicate)
                  .returning({
                    id: runtimes.id,
                    count: runtimes.eventsSinceLastUsageProbe,
                    lastProbeAt: runtimes.lastUsageProbeAt,
                  }),
              { nonWaiting: authority !== undefined },
            );
          const rows = authority
            ? await withDbRetry(() => authority.runFenced(db, increment), usageWriteRetry)
            : await db.transaction(increment);
          if (rows?.[0]) {
            volume.baseline = rows[0].count;
            volume.lastProbeAt = rows[0].lastProbeAt;
          }
        } catch (error) {
          volume.pending += n;
          throw error;
        }
      }
    } finally {
      volume.flushing = false;
    }
  }
  const cooldownElapsed =
    volume.lastProbeAt === null ||
    Date.now() - volume.lastProbeAt.getTime() >= MIN_PROBE_INTERVAL_MS;
  const working =
    signal.type === "AgentStateChanged" &&
    mapWireStateToDbAgentState(signal.state.newState) === "working";
  if (
    cooldownElapsed &&
    (volume.lastProbeAt === null ||
      working ||
      volume.baseline + volume.pending >= MIN_PROBE_EVENTS) &&
    !volume.triggering &&
    Date.now() - volume.lastTriggerAt >= 60_000
  ) {
    volume.triggering = true;
    volume.lastTriggerAt = Date.now();
    try {
      await triggerClaudeUsageProbe(db, agentRow, agentRow.taskId, authority);
    } finally {
      volume.triggering = false;
    }
  }
}

async function eventForAgentSignal(
  db: ReturnType<typeof getDb>,
  signal: PersistableRuntimeSignal & { agentId: string },
  eventType: string,
  runtimeId: string,
  authority: SessionAuthority,
  deferRuntimeEffect?: (effect: () => Promise<void>) => void,
  admitted?: RuntimeSignalOwnerRows,
): Promise<boolean> {
  const agentId = Number.parseInt(signal.agentId, 10);
  if (Number.isNaN(agentId)) return false;
  const generation = "executionGeneration" in signal ? (signal.executionGeneration ?? 0) : 0;
  const inserted = admitted
    ? await insertAgentSignalEventInTransaction(db, signal, eventType, admitted.task.id, agentId)
    : await db.transaction(async (tx) => {
        await authority.assertHeld(tx);
        const [discovered] = await tx
          .select({ taskId: agents.taskId })
          .from(agents)
          .where(
            and(
              eq(agents.id, agentId),
              eq(agents.runtimeId, runtimeId),
              eq(agents.executionGeneration, generation),
            ),
          )
          .limit(1);
        const tid = discovered?.taskId;
        if (!tid) return undefined;
        const [lockedTask] = await tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.id, tid))
          .for(TASK_ROW_LOCK)
          .limit(1);
        if (!lockedTask) return undefined;
        const incarnationPredicate =
          "spawnIncarnationId" in signal && signal.spawnIncarnationId !== undefined
            ? eq(agents.turnIncarnationId, signal.spawnIncarnationId)
            : undefined;
        const [owned] = await tx
          .select({ id: agents.id })
          .from(agents)
          .where(
            and(
              eq(agents.id, agentId),
              eq(agents.taskId, tid),
              eq(agents.runtimeId, runtimeId),
              eq(agents.executionGeneration, generation),
              incarnationPredicate,
            ),
          )
          .for("update")
          .limit(1);
        if (!owned) return undefined;
        return insertAgentSignalEventInTransaction(tx, signal, eventType, tid, agentId);
      });
  if (!inserted) return false;
  const publish = async () => {
    await publishInsertedTaskEvent(getDb(), inserted);
  };
  if (deferRuntimeEffect) deferRuntimeEffect(publish);
  else await publish();
  return true;
}

/**
 * Cap on the file manifest the control plane will persist for one worktree poll.
 *
 * The wire permits 50,000 entries and the runtime caps itself at
 * `MAX_WORKTREE_CHANGED_FILES`. Enforce the same cap at persistence to prevent
 * an emitter regression from creating multi-megabyte rows in `events`.
 */
const MAX_PERSISTED_CHANGED_FILES = 2_000;

/**
 * A `WorktreeChanged` reduced to what the Changes list renders.
 *
 * The zod arm already strips `diff`/`truncated`/`truncatedBytes` at parse, so
 * this is about the COUNT of entries, not their size. Spreads the signal rather
 * than rebuilding it field by field to preserve required wire fields.
 */
function manifestWorktreeSignal(
  signal: Extract<RuntimeSignal, { type: "WorktreeChanged" }>,
): Extract<RuntimeSignal, { type: "WorktreeChanged" }> {
  if (signal.changedFiles.length <= MAX_PERSISTED_CHANGED_FILES) return signal;
  return {
    ...signal,
    changedFiles: signal.changedFiles.slice(0, MAX_PERSISTED_CHANGED_FILES),
    summaryOnly: true,
  };
}

async function insertAgentSignalEventInTransaction(
  tx: AppDbOrTx,
  signal: PersistableRuntimeSignal & { agentId: string },
  eventType: string,
  taskId: string,
  agentId: number,
  /** SpawnFailed only: the instant its automatic retry becomes due. */
  retryAt?: Date,
): Promise<typeof events.$inferSelect> {
  let payload: WireSignal = sanitizeWireSignal(signal);
  if (payload.type === "SpawnFailed" && retryAt !== undefined) {
    payload = { ...payload, retryAt: retryAt.toISOString() };
  }
  if (payload.type === "InputSent") {
    // The runtime cannot author the Slack correlation. Rebuild its payload from
    // wire-owned fields, then derive the marker only through the durable event
    // chain below.
    const triggeringEventId = payload.triggeringEventId;
    payload = {
      type: payload.type,
      agentId: payload.agentId,
      ...(payload.executionGeneration !== undefined
        ? { executionGeneration: payload.executionGeneration }
        : {}),
      text: payload.text,
      timestamp: payload.timestamp,
      ...(triggeringEventId !== undefined ? { triggeringEventId } : {}),
    };
  }
  const inserted = await insertTaskEventRow(tx, {
    taskId,
    agentId,
    eventType,
    source: "runtime",
    payload,
  });
  if (!inserted) throw new Error("runtime agent signal event insert returned no row");
  return inserted;
}

/**
 * The stream-order CAS lost for a reason that leaves the signal's fact
 * unrecorded (a moved epoch, a superseded connection, a vanished runtime). The
 * receipt rolls back so no ack is sent.
 */
class OrderedSignalCasLostError extends Error {
  constructor(readonly reason: OrderedStateAdvanceFailure) {
    super(`ordered state advance lost: ${reason}`);
    this.name = "OrderedSignalCasLostError";
  }
}

/**
 * An ordered state signal could not be applied and its fact is still true and
 * unrecorded. Rolling the receipt back withholds the ack, but that alone only
 * stalls the stream: the runtime keeps one durable frame in flight and advances
 * solely on ACK, with no retransmit timer while the socket stays healthy
 * (`runtime/src/ws_client/mod.rs:509,621`). Redelivery happens at reconnect, so
 * the handler must also invalidate the socket. The reconnect's ActiveAgents
 * snapshot is the authoritative repair; the replayed frame then either applies
 * or is acked as `sequence_superseded`, which is what terminates the loop.
 */
class OrderedStateNotAppliedError extends Error {
  constructor(
    readonly reason: string,
    readonly agentId: number | undefined,
  ) {
    super(`ordered state signal not applied: ${reason}`);
    this.name = "OrderedStateNotAppliedError";
  }
}
/**
 * The stop a blocked state transition warrants, or `null` when it warrants none.
 *
 * Only a spent system-input budget is a loop-budget stop. `nudge_loop` is the
 * marker for exactly that, and it is the only reason that string is true —
 * `runtime-reconciliation.ts` uses it under the same condition. A superseded
 * session, a lost race, or a transition the caller simply declined leave the
 * live process alone: the runtime is authoritative about it, and the reconnect
 * snapshot will reconcile.
 */
function stopReasonForBlockedState(reason: string | undefined): string | null {
  switch (reason) {
    case "nudge_loop":
      return "system-input loop budget exceeded";
    case "spawn_failure_fence":
      return "automatic start requires user recovery";
    case "foreign_runtime":
    case "stale_incarnation":
      return "stale spawn incarnation";
    default:
      return null;
  }
}

class RuntimeSignalReceiptLeaseLostError extends Error {}
export class RuntimeSignalReceiptIdentityConflictError extends Error {}

/**
 * `ActiveAgents` snapshots agent state only, so its high-water supersedes agent
 * facts but never a repository observation. A `WorktreeChanged` or
 * `CommitDetected` below the cursor (typically emitted while the socket was
 * down) is still the only delivery of that observation: it applies under its
 * own sequence, which is what Result fences compare, without moving the cursor.
 */
function repositoryFactSurvivesSupersession(
  signal: RuntimeSignal,
  reason: OrderedStateAdvanceFailure | Extract<StateStreamAdmission, { accepted: false }>["reason"],
): boolean {
  return (
    RUNTIME_SIGNAL_PROJECTION_STREAM[signal.type] === "compat_ordered_state" &&
    (reason === "sequence_superseded" || reason === "stale_or_duplicate")
  );
}

type OrderedAgentSignal = Extract<
  RuntimeSignal,
  { type: "AgentSpawned" | "SpawnFailed" | "AgentStateChanged" | "AgentExited" }
>;

type AgentStateChanged = Extract<RuntimeSignal, { type: "AgentStateChanged" }>;

/** An absent sample must not overwrite the latest observation. */
function changedAgentResourceUsage(
  signal: AgentStateChanged,
  stored: AgentResourceUsage | null = null,
): AgentResourceUsage | undefined {
  if (signal.rssBytes === undefined) return undefined;
  const cpuPercent = signal.cpuPercent ?? null;
  if (stored?.rssBytes === signal.rssBytes && stored.cpuPercent === cpuPercent) return undefined;
  return { rssBytes: signal.rssBytes, cpuPercent };
}

async function storeLifecycleResourceUsage(
  tx: Tx,
  taskId: string,
  agentId: number,
  signal: AgentStateChanged,
): Promise<void> {
  const resourceUsage = changedAgentResourceUsage(signal);
  if (resourceUsage === undefined) return;
  const [changed] = await tx
    .update(agents)
    .set({ resourceUsage })
    .where(
      and(
        eq(agents.id, agentId),
        eq(agents.taskId, taskId),
        sql`${agents.resourceUsage} IS DISTINCT FROM ${JSON.stringify(resourceUsage)}::jsonb`,
      ),
    )
    .returning({ id: agents.id });
  if (changed) await declareTaskEntitySources(tx, taskId, ["agents.status"]);
}

async function applyAgentResourceRefresh(
  tx: Tx,
  db: AppDb,
  runtimeId: string,
  signal: AgentStateChanged,
  ordered: { streamEpoch: string; stateSequence: number },
): Promise<void> {
  const agentId = Number(signal.agentId);
  if (signal.executionGeneration === undefined || signal.spawnIncarnationId === undefined) return;
  const exactProcess = and(
    eq(agents.id, agentId),
    eq(agents.runtimeId, runtimeId),
    eq(agents.executionGeneration, signal.executionGeneration),
    eq(agents.turnIncarnationId, signal.spawnIncarnationId),
    isNotNull(agents.pid),
  );
  // The status publisher owns the task row. Lock it first, without entering
  // lifecycle, then recheck the exact process under the agent lock.
  const taskId = tx.select({ taskId: agents.taskId }).from(agents).where(exactProcess);
  const [task] = await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(eq(tasks.id, sql<string>`(${taskId})`))
    .for(TASK_ROW_LOCK)
    .limit(1);
  if (!task) return;
  const ownerPredicate = and(eq(agents.taskId, task.id), exactProcess);
  const [owner] = await tx
    .select({ resourceUsage: agents.resourceUsage })
    .from(agents)
    .where(ownerPredicate)
    .for("no key update")
    .limit(1);
  if (!owner) return;
  const resourceUsage = changedAgentResourceUsage(signal, owner.resourceUsage);
  await tx
    .update(agents)
    .set({
      runtimeStreamEpoch: ordered.streamEpoch,
      runtimeStreamSequence: ordered.stateSequence,
      ...(resourceUsage === undefined ? {} : { resourceUsage }),
    })
    .where(ownerPredicate);
  if (resourceUsage !== undefined)
    await productionTaskEntityMutationBoundary(db).publishAgentStatusInTransaction(tx, task.id);
}

function isOrderedAgentSignal(signal: RuntimeSignal | undefined): signal is OrderedAgentSignal {
  return (
    signal !== undefined &&
    (signal.type === "AgentSpawned" ||
      signal.type === "SpawnFailed" ||
      signal.type === "AgentStateChanged" ||
      signal.type === "AgentExited") &&
    hasOrderedProjectionStateIdentity(signal)
  );
}

/** Only constructed inside the receipt transaction, at its exact locked agent. */
class OrderedTaskLocalRuntimeProcessingError extends TaskLocalRuntimeProcessingError {
  constructor(
    error: TaskLocalRuntimeProcessingError,
    readonly processIdentity: {
      runtimeId: string;
      executionGeneration: number;
      spawnIncarnationId: string | null;
    },
  ) {
    super(error, error.cause instanceof Error ? error.cause : error);
  }
}

interface TaskLocalSignalRejection {
  code: "task_local_processing_failed";
  detail: string;
  failure: OrderedTaskLocalRuntimeProcessingError;
}

export type PermanentRuntimeSignalRejection =
  | {
      code: Exclude<
        import("@/server/runtime/connection").RuntimeSignalRejection["code"],
        "task_local_processing_failed"
      >;
      detail: string;
    }
  | TaskLocalSignalRejection;

/**
 * Permanent refusals are bound to the receipt identity, its existing journal
 * key, or a semantic failure at the receipt's exact locked subject.
 */
export function permanentRuntimeSignalRejection(
  error: Error,
  signalId: string,
  signal?: RuntimeSignal,
): PermanentRuntimeSignalRejection | null {
  if (error instanceof RuntimeSignalReceiptIdentityConflictError) {
    return { code: "receipt_identity_conflict", detail: error.message };
  }
  if (
    error instanceof LifecycleDuplicateError &&
    error.dedupeKey.startsWith(`runtime-signal:${signalId}:`)
  ) {
    return { code: "lifecycle_duplicate", detail: error.message };
  }
  if (
    error instanceof OrderedTaskLocalRuntimeProcessingError &&
    isOrderedAgentSignal(signal) &&
    error.agentId !== null &&
    signal.agentId === String(error.agentId) &&
    signal.executionGeneration === error.processIdentity.executionGeneration &&
    signal.spawnIncarnationId === error.processIdentity.spawnIncarnationId
  ) {
    // Only known server-authored semantic guards supply diagnostic text.
    // Arbitrary Error messages can contain receipt parameters.
    const cause =
      error.cause instanceof LifecycleCorruptionError ||
      error.cause instanceof TaskStateReplayConflictError
        ? `${error.cause.name}: ${error.cause.message.slice(0, 512)}`
        : "TaskLocalRuntimeProcessingError";
    return {
      code: "task_local_processing_failed",
      detail: JSON.stringify({
        taskId: error.taskId,
        agentId: error.agentId,
        taskCycle: error.taskCycle,
        stage: error.stage,
        cause,
        ...error.processIdentity,
      }),
      failure: error,
    };
  }
  return null;
}

/**
 * Record a permanent refusal with the envelope exactly as received. Returns
 * null when the session lost authority; the caller must then not release the
 * runtime's entry. An envelope that failed schema validation has no canonical
 * identity, so it records only its declared type and agent.
 */
export async function recordRuntimeSignalRejection(
  db: ReturnType<typeof getDb>,
  authority: SessionAuthority,
  input: {
    runtimeId: string;
    signalId: string;
    envelope: string;
    outboxOrdinal: number | undefined;
    rejection: PermanentRuntimeSignalRejection;
  } & (
    | { signal: RuntimeSignal }
    | { invalid: { signalType: RuntimeSignal["type"]; agentId: string | null } }
  ),
): Promise<{ effectId?: string } | null> {
  const identity =
    "signal" in input
      ? runtimeSignalReceiptIdentity(input.signal)
      : { payloadHash: null, streamEpoch: null, stateSequence: null };
  const row = {
    signalType: "signal" in input ? input.signal.type : input.invalid.signalType,
    code: input.rejection.code,
    detail: input.rejection.detail,
    agentId:
      "signal" in input
        ? "agentId" in input.signal
          ? input.signal.agentId
          : null
        : input.invalid.agentId,
    outboxOrdinal: input.outboxOrdinal ?? null,
    payloadHash: identity.payloadHash,
    streamEpoch: identity.streamEpoch,
    stateSequence: identity.stateSequence,
    envelope: input.envelope,
  };
  const recorded = await authority.runFenced(db, async (tx) => {
    if ("$client" in tx) throw new Error("rejection recording requires a transaction");
    const failure =
      input.rejection.code === "task_local_processing_failed" ? input.rejection.failure : null;
    const prefix = failure ? await lockLifecycleTaskPrefixState(tx, failure.taskId) : undefined;
    await upsertRuntimeSignalRejection(tx, {
      runtimeId: input.runtimeId,
      signalId: input.signalId,
      ...row,
    });
    if (
      !failure ||
      !prefix?.state ||
      prefix.state.phase === "closed" ||
      prefix.state.cycle !== failure.taskCycle ||
      failure.processIdentity.runtimeId !== input.runtimeId ||
      !("signal" in input) ||
      !isOrderedAgentSignal(input.signal)
    )
      return {};
    const signal = input.signal;
    const reportedProcesses: ReportedProcessIdentity[] = [];
    const impliesLiveProcess =
      signal.type === "AgentSpawned" ||
      (signal.type === "AgentStateChanged" &&
        signal.state.newState !== "unknown" &&
        signal.state.newState !== "errored");
    if (
      impliesLiveProcess &&
      failure.agentId !== null &&
      signal.executionGeneration !== undefined &&
      signal.spawnIncarnationId !== undefined
    ) {
      const [owner] = await tx
        .select({
          id: agents.id,
          runtimeId: agents.runtimeId,
          executionGeneration: agents.executionGeneration,
          spawnIncarnationId: agents.turnIncarnationId,
        })
        .from(agents)
        .where(
          and(
            eq(agents.taskId, failure.taskId),
            eq(agents.id, failure.agentId),
            eq(agents.runtimeId, input.runtimeId),
            eq(agents.executionGeneration, signal.executionGeneration),
            eq(agents.turnIncarnationId, signal.spawnIncarnationId),
          ),
        )
        .for("update")
        .limit(1);
      if (owner?.runtimeId && owner.spawnIncarnationId) {
        reportedProcesses.push({
          agentId: owner.id,
          runtimeId: owner.runtimeId,
          executionGeneration: owner.executionGeneration,
          spawnIncarnationId: owner.spawnIncarnationId,
        });
      }
    }
    const armed = await armRuntimeProcessingFailure(tx, {
      signalId: input.signalId,
      taskId: failure.taskId,
      originCycle: failure.taskCycle,
      code: "task_local_processing_failed",
      stage: failure.stage,
      agentId: failure.agentId,
      reportedProcesses,
    });
    return armed.armed ? { effectId: armed.effectId } : {};
  });
  return recorded ?? null;
}

class AgentExitedRecoveryOwnerUnavailableError extends Error {
  constructor() {
    super("lost pending input could not adopt a durable spawn owner");
    this.name = "AgentExitedRecoveryOwnerUnavailableError";
  }
}

const MAX_RUNTIME_SIGNAL_RECEIPTS = 10_000;
const RUNTIME_SIGNAL_RECEIPT_SWEEP_BATCH = 256;

/**
 * Wait behind a live receipt lease: the budget outlasts the lease, so a dead
 * holder's lease expires and is reclaimed within the request. Exhaustion raises
 * `LockContentionBusyError`; the runtime replays the envelope.
 */
const RUNTIME_SIGNAL_RECEIPT_WAIT_RETRY = {
  budgetMs: RUNTIME_SIGNAL_RECEIPT_LEASE_MS + 5_000,
  baseDelayMs: 50,
  maxDelayMs: 250,
} as const satisfies ContentionRetryOptions;

/**
 * Indexed oldest-first batch used only after the exact per-runtime high-water.
 * The delete addresses the selected tuples by `ctid` alone, so its only
 * non-sequential path is a TID scan. A `runtime_id` predicate there would let
 * the planner, when statistics predate the runtime's history, pick
 * `runtime_created_idx` and walk every receipt of the runtime to find the batch.
 */
export function runtimeSignalReceiptSweepSql(
  runtimeId: string,
  protectedSignalId: string,
  limit = RUNTIME_SIGNAL_RECEIPT_SWEEP_BATCH,
  absorbedSignalIds: readonly string[] = [],
): SQL {
  // Keep runtime_id as a pathkey. An equality would make the global expiry
  // index match the reduced sort order, even though it walks other runtimes.
  const unprotected =
    absorbedSignalIds.length === 0
      ? ne(runtimeSignalReceipts.signalId, protectedSignalId)
      : notInArray(runtimeSignalReceipts.signalId, [protectedSignalId, ...absorbedSignalIds]);
  return sql`
    WITH doomed AS MATERIALIZED (
      SELECT ctid
      FROM ${runtimeSignalReceipts}
      WHERE ${runtimeSignalReceipts.runtimeId} >= ${runtimeId}
        AND ${runtimeSignalReceipts.runtimeId} <= ${runtimeId}
        AND ${finishedReceiptSql()}
        AND ${unprotected}
      ORDER BY ${runtimeSignalReceipts.runtimeId}, ${runtimeSignalReceipts.createdAt}, ${runtimeSignalReceipts.signalId}
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    )
    DELETE FROM ${runtimeSignalReceipts}
    WHERE ctid = ANY (ARRAY(SELECT doomed.ctid FROM doomed))
    RETURNING ${runtimeSignalReceipts.signalId}
  `;
}

/**
 * Runs the sweep with the ordered retention-index scan as its only plan without
 * disabled nodes. Statistics that predate a runtime's history estimate it at a
 * handful of rows, so `LIMIT` earns the ordered scan no discount and a bitmap
 * scan plus top-N sort looks cheaper while reading the whole history. Settings
 * are transaction-local and restored after the sweep; an aborted transaction
 * discards them itself.
 */
export async function withRuntimeSignalReceiptSweepPlan<T>(
  tx: AppDbOrTx,
  run: () => Promise<T>,
): Promise<T> {
  const prior = await tx.execute<{ bitmapscan: string; seqscan: string; sort: string }>(sql`
    WITH prior AS MATERIALIZED (
      SELECT current_setting('enable_bitmapscan') AS bitmapscan,
             current_setting('enable_seqscan') AS seqscan,
             current_setting('enable_sort') AS sort
    )
    SELECT prior.*,
           set_config('enable_bitmapscan', 'off', true),
           set_config('enable_seqscan', 'off', true),
           set_config('enable_sort', 'off', true)
      FROM prior
  `);
  const settings = prior.rows[0];
  if (!settings) throw new Error("receipt sweep planner settings were not captured");
  const value = await run();
  await tx.execute(sql`
    SELECT set_config('enable_bitmapscan', ${settings.bitmapscan}, true),
           set_config('enable_seqscan', ${settings.seqscan}, true),
           set_config('enable_sort', ${settings.sort}, true)
  `);
  return value;
}

/**
 * Account for the finished receipts of one admission in a single late
 * finalization. A legacy counter is seeded from the finished history,
 * including any receipts this transaction just completed.
 */
interface RuntimeSignalReceiptCompletion {
  leaseToken?: string;
  absorbedSignalIds?: readonly string[];
  counterInitialized?: boolean;
}

async function recordRuntimeSignalReceiptCompletion(
  tx: AppDbOrTx,
  runtimeId: string,
  completedSignalId: string,
  completion: RuntimeSignalReceiptCompletion,
): Promise<void> {
  if (
    collectReceiptFinalization(tx, runtimeId, completedSignalId, (ownerTx) =>
      finalizeRuntimeSignalReceiptCompletion(ownerTx, runtimeId, completedSignalId, completion),
    )
  )
    return;
  // Uncollected callers execute immediately in their existing transaction.
  await flushTaskDueWork(tx);
  await finalizeRuntimeSignalReceiptCompletion(tx, runtimeId, completedSignalId, completion);
}

/** This incarnation's `runtime_input` effects held for process evidence. */
async function runtimeInputsAwaitingProcess(
  tx: Tx,
  owner: { agentId: number; executionGeneration: number; spawnIncarnationId: string },
): Promise<string[]> {
  const held = await tx
    .select({ id: taskEffects.id })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.agentId, String(owner.agentId)),
        eq(taskEffects.effectKind, "runtime_input"),
        eq(taskEffects.state, "pending"),
        eq(taskEffects.executionGeneration, owner.executionGeneration),
        eq(taskEffects.spawnIncarnationId, owner.spawnIncarnationId),
        isNull(taskEffects.dispatchedAt),
      ),
    );
  return held.map(({ id }) => id);
}

/**
 * A committed AgentSpawned ends the process-evidence wait of its held
 * `runtime_input` effects: run them now instead of on their deferred re-arm.
 */
async function releaseRuntimeInputsAwaitingProcess(
  db: AppDb,
  effectIds: readonly string[],
): Promise<void> {
  if (effectIds.length === 0) return;
  for (const id of effectIds)
    await rearmEffect(db, id, {
      predicate: and(eq(taskEffects.state, "pending"), isNull(taskEffects.dispatchedAt)),
    });
  await runEffectSweep(db, { effectIds: [...effectIds], kinds: ["runtime_input"] });
}

/**
 * Record the absorbed receipts in the successor's transaction. Account for
 * the whole batch together: a seed sees all of these inserts at once.
 */
async function recordOrderedRuntimeSignalReceiptCompletion(
  tx: AppDbOrTx,
  runtimeId: string,
  ctx: Pick<RuntimeSignalContext, "signalId" | "supersededSignals">,
  counterInitialized: boolean,
): Promise<void> {
  const absorbedSignalIds: string[] = [];
  for (const superseded of ctx.supersededSignals ?? []) {
    const [inserted] = await tx
      .insert(runtimeSignalReceipts)
      .values({
        runtimeId,
        signalId: superseded.signalId,
        ...runtimeSignalReceiptIdentity(superseded.signal),
        result: "completed",
        completedAt: dbNow(),
      })
      .onConflictDoNothing()
      .returning();
    if (inserted) absorbedSignalIds.push(inserted.signalId);
  }
  await recordRuntimeSignalReceiptCompletion(tx, runtimeId, ctx.signalId, {
    absorbedSignalIds,
    counterInitialized,
  });
}

async function finalizeRuntimeSignalReceiptCompletion(
  tx: AppDbOrTx,
  runtimeId: string,
  completedSignalId: string,
  { leaseToken, absorbedSignalIds = [], counterInitialized }: RuntimeSignalReceiptCompletion,
): Promise<void> {
  const completionCount = 1 + absorbedSignalIds.length;
  const delta = completionCount === 1 ? sql`1` : sql`${completionCount}::integer`;
  const fence = leaseToken ? sql`EXISTS (SELECT 1 FROM completed)` : sql`true`;
  // A positive authority-read witness stays true until deletion of the runtime.
  // Keep legacy history discovery out of the ordinary late counter update.
  const accounting = counterInitialized
    ? sql`
        UPDATE ${runtimeSignalReceiptRetention}
        SET completed_count = completed_count + ${delta}, updated_at = ${dbNow()}
        WHERE runtime_id = ${runtimeId} AND completed_count IS NOT NULL AND ${fence}
        RETURNING completed_count
      `
    : sql`
        INSERT INTO ${runtimeSignalReceiptRetention} (runtime_id, completed_count, updated_at)
        SELECT ${runtimeId}, CASE WHEN EXISTS (
          SELECT 1 FROM ${runtimeSignalReceiptRetention}
          WHERE runtime_id = ${runtimeId} AND completed_count IS NOT NULL
        ) THEN 0 ELSE (
          SELECT count(*)::integer FROM ${runtimeSignalReceipts}
          WHERE runtime_id = ${runtimeId} AND ${finishedReceiptSql()}
        ) ${leaseToken ? sql`+ 1` : sql``} END, ${dbNow()}
        WHERE ${fence}
        ON CONFLICT (runtime_id) DO UPDATE SET
          completed_count = CASE WHEN runtime_signal_receipt_retention.completed_count IS NULL
            THEN excluded.completed_count
            ELSE runtime_signal_receipt_retention.completed_count + ${delta}
          END,
          updated_at = excluded.updated_at
        RETURNING completed_count
      `;
  let completedCount: number | null | undefined;
  if (leaseToken) {
    // Sibling CTEs share a snapshot: a legacy seed needs the extra +1 for
    // this newly completed lease, which is not visible in the base table.
    const result = await tx.execute<{ finished: boolean; completed_count: number | null }>(sql`
      WITH completed AS (
        UPDATE ${runtimeSignalReceipts} SET result = 'completed', lease_token = NULL,
          lease_expires_at = NULL, completed_at = ${dbNow()}, updated_at = ${dbNow()}
        WHERE runtime_id = ${runtimeId} AND signal_id = ${completedSignalId}
          AND result = 'leased' AND lease_token = ${leaseToken}
        RETURNING signal_id
      ), counted AS (${accounting})
      SELECT ${fence} AS finished,
        (SELECT completed_count FROM counted) AS completed_count
    `);
    if (!result.rows[0]?.finished) throw new RuntimeSignalReceiptLeaseLostError();
    completedCount = result.rows[0].completed_count;
  } else {
    const result = await tx.execute<{ completed_count: number }>(accounting);
    completedCount = result.rows[0]?.completed_count;
  }
  if (completedCount == null) {
    throw new Error(`runtime receipt retention counter was not initialized for ${runtimeId}`);
  }
  const sweepAt = MAX_RUNTIME_SIGNAL_RECEIPTS + RUNTIME_SIGNAL_RECEIPT_SWEEP_BATCH;
  const sweepBudget = Math.ceil(completionCount / RUNTIME_SIGNAL_RECEIPT_SWEEP_BATCH);
  if (completedCount < sweepAt) return;
  const count = completedCount;
  const deletedCount = await withRuntimeSignalReceiptSweepPlan(tx, async () => {
    let removed = 0;
    for (let batch = 0; batch < sweepBudget && count - removed >= sweepAt; batch++) {
      const deleted = await tx.execute<{ signal_id: string }>(
        runtimeSignalReceiptSweepSql(
          runtimeId,
          completedSignalId,
          RUNTIME_SIGNAL_RECEIPT_SWEEP_BATCH,
          absorbedSignalIds,
        ),
      );
      removed += deleted.rows.length;
      if (deleted.rows.length < RUNTIME_SIGNAL_RECEIPT_SWEEP_BATCH) break;
    }
    return removed;
  });
  if (deletedCount === 0) return;
  await tx
    .update(runtimeSignalReceiptRetention)
    .set({
      completedCount: sql`${runtimeSignalReceiptRetention.completedCount} - ${deletedCount}`,
      updatedAt: dbNow(),
    })
    .where(eq(runtimeSignalReceiptRetention.runtimeId, runtimeId));
}

type RuntimeSignalReceiptAdmission = { kind: "completed" } | { kind: "leased"; leaseToken: string };

function receiptIdentityPredicate(identity: RuntimeSignalReceiptIdentity) {
  return and(
    eq(runtimeSignalReceipts.signalType, identity.signalType),
    eq(runtimeSignalReceipts.payloadHash, identity.payloadHash),
    sql`${runtimeSignalReceipts.streamEpoch} IS NOT DISTINCT FROM ${identity.streamEpoch}`,
    sql`${runtimeSignalReceipts.stateSequence} IS NOT DISTINCT FROM ${identity.stateSequence}`,
    sql`${runtimeSignalReceipts.executionGeneration} IS NOT DISTINCT FROM ${identity.executionGeneration}`,
    sql`${runtimeSignalReceipts.spawnIncarnationId} IS NOT DISTINCT FROM ${identity.spawnIncarnationId}`,
    sql`${runtimeSignalReceipts.turnEpoch} IS NOT DISTINCT FROM ${identity.turnEpoch}`,
  );
}

function receiptIdentityMatches(
  row:
    | {
        signalType: string;
        payloadHash: string | null;
        streamEpoch: string | null;
        stateSequence: number | null;
        executionGeneration: number | null;
        spawnIncarnationId: string | null;
        turnEpoch: number | null;
      }
    | undefined,
  expected: RuntimeSignalReceiptIdentity,
): boolean {
  return (
    row?.signalType === expected.signalType &&
    row.payloadHash === expected.payloadHash &&
    row.streamEpoch === expected.streamEpoch &&
    row.stateSequence === expected.stateSequence &&
    row.executionGeneration === expected.executionGeneration &&
    row.spawnIncarnationId === expected.spawnIncarnationId &&
    row.turnEpoch === expected.turnEpoch
  );
}

/** Wait behind a live receipt owner, or reclaim it after its database lease expires. */
async function admitRuntimeSignalReceipt(
  db: ReturnType<typeof getDb>,
  authority: SessionAuthority,
  runtimeId: string,
  signalId: string,
  identity: RuntimeSignalReceiptIdentity,
): Promise<RuntimeSignalReceiptAdmission | undefined> {
  const wait = startContentionRetry(RUNTIME_SIGNAL_RECEIPT_WAIT_RETRY);
  for (;;) {
    const leaseToken = crypto.randomUUID();
    const admission = await authority.runFenced(db, async (tx) => {
      await tx
        .insert(runtimeSignalReceipts)
        .values({ runtimeId, signalId, ...identity, result: "pending" })
        .onConflictDoNothing();
      const claimed = await tx
        .update(runtimeSignalReceipts)
        .set({
          result: "leased",
          leaseToken,
          leaseExpiresAt: dbNowPlus(
            sql`(${RUNTIME_SIGNAL_RECEIPT_LEASE_MS} * interval '1 millisecond')`,
          ),
          updatedAt: dbNow(),
        })
        .where(
          and(
            eq(runtimeSignalReceipts.runtimeId, runtimeId),
            eq(runtimeSignalReceipts.signalId, signalId),
            receiptIdentityPredicate(identity),
            or(
              eq(runtimeSignalReceipts.result, "pending"),
              and(
                eq(runtimeSignalReceipts.result, "leased"),
                lte(runtimeSignalReceipts.leaseExpiresAt, dbNow()),
              ),
            ),
          ),
        )
        .returning();
      if (claimed[0]?.leaseToken === leaseToken) return { kind: "leased" as const, leaseToken };
      const [current] = await tx
        .select({
          signalType: runtimeSignalReceipts.signalType,
          payloadHash: runtimeSignalReceipts.payloadHash,
          streamEpoch: runtimeSignalReceipts.streamEpoch,
          stateSequence: runtimeSignalReceipts.stateSequence,
          executionGeneration: runtimeSignalReceipts.executionGeneration,
          spawnIncarnationId: runtimeSignalReceipts.spawnIncarnationId,
          turnEpoch: runtimeSignalReceipts.turnEpoch,
          result: runtimeSignalReceipts.result,
        })
        .from(runtimeSignalReceipts)
        .where(
          and(
            eq(runtimeSignalReceipts.runtimeId, runtimeId),
            eq(runtimeSignalReceipts.signalId, signalId),
          ),
        )
        .limit(1);
      if (!receiptIdentityMatches(current, identity)) {
        throw new RuntimeSignalReceiptIdentityConflictError(
          `signalId ${signalId} was reused with a different canonical envelope identity`,
        );
      }
      if (current?.result === "completed" || current?.result === "processed")
        return { kind: "completed" as const };
      return { kind: "wait" as const };
    });
    if (!admission) return undefined;
    if (admission.kind !== "wait") return admission;
    if (!(await wait.next())) throw new LockContentionBusyError();
  }
}

/** Claim and handle DB-only envelopes without exposing a committed lease. */
async function claimRuntimeSignalReceiptInTransaction(
  tx: Tx,
  runtimeId: string,
  signalId: string,
  identity: RuntimeSignalReceiptIdentity,
) {
  const leaseToken = crypto.randomUUID();
  const [claimed] = await tx
    .insert(runtimeSignalReceipts)
    .values({
      runtimeId,
      signalId,
      ...identity,
      result: "leased",
      leaseToken,
      leaseExpiresAt: dbNowPlus(
        sql`(${RUNTIME_SIGNAL_RECEIPT_LEASE_MS} * interval '1 millisecond')`,
      ),
    })
    .onConflictDoUpdate({
      target: [runtimeSignalReceipts.runtimeId, runtimeSignalReceipts.signalId],
      set: {
        result: "leased",
        leaseToken,
        leaseExpiresAt: dbNowPlus(
          sql`(${RUNTIME_SIGNAL_RECEIPT_LEASE_MS} * interval '1 millisecond')`,
        ),
        updatedAt: dbNow(),
      },
      setWhere: and(
        receiptIdentityPredicate(identity),
        or(
          eq(runtimeSignalReceipts.result, "pending"),
          and(
            eq(runtimeSignalReceipts.result, "leased"),
            lte(runtimeSignalReceipts.leaseExpiresAt, dbNow()),
          ),
        ),
      ),
    })
    .returning();
  if (claimed?.leaseToken === leaseToken) return { kind: "claimed" as const, leaseToken };
  const [current] = await tx
    .select()
    .from(runtimeSignalReceipts)
    .where(
      and(
        eq(runtimeSignalReceipts.runtimeId, runtimeId),
        eq(runtimeSignalReceipts.signalId, signalId),
      ),
    )
    .limit(1);
  if (!receiptIdentityMatches(current, identity))
    throw new RuntimeSignalReceiptIdentityConflictError(
      `signalId ${signalId} was reused with a different canonical envelope identity`,
    );
  if (current?.result === "completed" || current?.result === "processed")
    return { kind: "replayed" as const };
  return { kind: "wait" as const };
}

async function releaseRuntimeSignalReceiptLease(
  db: ReturnType<typeof getDb>,
  runtimeId: string,
  signalId: string,
  leaseToken: string,
): Promise<void> {
  await db
    .update(runtimeSignalReceipts)
    .set({
      result: "pending",
      leaseToken: null,
      leaseExpiresAt: null,
      updatedAt: dbNow(),
    })
    .where(
      and(
        eq(runtimeSignalReceipts.runtimeId, runtimeId),
        eq(runtimeSignalReceipts.signalId, signalId),
        eq(runtimeSignalReceipts.result, "leased"),
        eq(runtimeSignalReceipts.leaseToken, leaseToken),
      ),
    );
}

type SignalOwnerLockClass = "card" | "task-update" | "none";

interface RuntimeSignalOwnerLocks {
  taskId: string;
  rows?: RuntimeSignalOwnerRows;
  agentIds: number[];
  coordinatorAgentId: number | null;
  taskCard: RuntimeSignalTaskCard | null;
  goalParentPrefix?: LockedLifecycleTaskPrefix;
  replacementStartFailureParentLocks: ReplacementStartFailureParentLocks | null;
  validationCancellationRequest: ValidationCancellationRequest | null;
  validationCancellationPrelock: ValidationCancellationPrelock | null;
}

async function finalizeRuntimeSignalTaskCard(
  tx: Tx,
  ownerLocks: RuntimeSignalOwnerLocks | null,
): Promise<void> {
  const taskCard = ownerLocks?.taskCard;
  if (!taskCard) return;
  if (taskCard.changed) {
    await recordTaskCardUpsert(tx, taskCard.reservation, { touchUpdatedAt: taskCard.activity });
  } else await cancelTaskCardMutation(tx, taskCard.reservation);
}

function signalOwnerLockClass(signal: RuntimeSignal): SignalOwnerLockClass {
  switch (signal.type) {
    case "AgentSpawned":
    case "AgentStateChanged":
    case "AgentExited":
    case "AgentInactivityObserved":
      return "card";
    case "SpawnFailed":
      return signal.error.includes("agent already exists") ? "none" : "card";
    case "CommitDetected":
    case "WorktreeChanged":
    case "AgentArtifact":
    case "WireframePresented":
    case "DevServerStarted":
    case "DevServerStopped":
    case "DevServerFailed":
    case "PlaywrightSessionsChanged":
    case "BranchStatus":
      return "card";
    case "InputDeliveryDropped":
      return "task-update";
    case "AgentArtifactFailed":
      return "task-update";
    case "ExternalMcpCall":
    case "McpStdioExited":
    case "InputSent":
    case "ContextLength":
    case "TokenUsage":
    case "AgentMessage":
    case "SubagentMessage":
    case "AgentResponseDelta":
    case "SessionStarted":
    case "SessionResumable":
    case "FeedbackRequested":
      return "task-update";
    default:
      return "none";
  }
}

/** Unlocked read of the task owning the signal's exact agent process. */
async function discoverRuntimeSignalOwnerTask(
  tx: Tx,
  signal: RuntimeSignal,
  runtimeId: string,
): Promise<{
  taskId: string;
  kind: TaskKind;
  goalTaskId: string | null;
  parentTaskId: string | null;
  replacementSourceAttemptId: string | null;
} | null> {
  if (signalOwnerLockClass(signal) === "none" || !("agentId" in signal)) return null;
  const agentId = Number.parseInt(signal.agentId, 10);
  if (Number.isNaN(agentId)) return null;
  const executionGeneration =
    "executionGeneration" in signal ? (signal.executionGeneration ?? 0) : 0;
  const incarnationPredicate =
    "spawnIncarnationId" in signal && signal.spawnIncarnationId !== undefined
      ? eq(agents.turnIncarnationId, signal.spawnIncarnationId)
      : undefined;
  const [discovered] = await tx
    .select({
      taskId: agents.taskId,
      kind: tasks.kind,
      goalTaskId: tasks.goalTaskId,
      parentTaskId: tasks.parentTaskId,
      replacementSourceAttemptId: tasks.replacementSourceAttemptId,
      state: agents.state,
    })
    .from(agents)
    .innerJoin(tasks, eq(tasks.id, agents.taskId))
    .where(
      and(
        eq(agents.id, agentId),
        eq(agents.runtimeId, runtimeId),
        eq(agents.executionGeneration, executionGeneration),
        incarnationPredicate,
      ),
    )
    .limit(1);
  // A conservative hint only chooses the stronger lock order. The locked
  // agent still revalidates every guard; a race in the other direction retries.
  const execution = signalExecution.getStore();
  if (
    signal.type === "AgentStateChanged" &&
    discovered &&
    execution &&
    !LIVE_AGENT_STATES.includes(discovered.state as never)
  )
    execution.capacityRequired = true;
  return discovered ?? null;
}

/**
 * The owner task a SpawnFailed receipt discovered and Canvas-locked before
 * taking runtime authority. `owner: null` means discovery found no owner.
 */
interface RuntimeSignalCanvasPrelock {
  owner: Awaited<ReturnType<typeof discoverRuntimeSignalOwnerTask>>;
}

/**
 * A SpawnFailed can close its task in the receipt transaction, and that close
 * takes the task's Canvas lock. Canvas precedes the runtime authority row in
 * the shared order (the MCP fence takes Canvas, then runtimes), so call this
 * before `assertHeld`. `lockRuntimeSignalOwners` reuses the discovered task.
 */
async function prelockRuntimeSignalCanvas(
  tx: Tx,
  signal: RuntimeSignal,
  runtimeId: string,
): Promise<RuntimeSignalCanvasPrelock | undefined> {
  if (signal.type !== "SpawnFailed") return undefined;
  const owner = await discoverRuntimeSignalOwnerTask(tx, signal, runtimeId);
  if (owner) await lockCanvasTaskInTransaction(tx, owner.taskId);
  return { owner };
}

/** Retry admission must serialize with close, not with asynchronous teardown. */
async function runtimeOwnerAllowsRetry(
  tx: Tx,
  taskId: string,
  owners: RuntimeSignalOwnerRows | undefined,
): Promise<boolean> {
  const state =
    usableRuntimeSignalOwners(tx, owners) && owners.task.id === taskId
      ? owners.state
      : (await lockLifecycleTaskPrefixState(tx, taskId))?.state;
  return state != null && state.phase !== "closed";
}

/**
 * Establish the complete owner order for the receipt before core handling.
 * Unlocked discovery is followed by task and agent revalidation, so a stale
 * envelope cannot borrow another task's lock or mutate a replacement owner.
 */
async function lockRuntimeSignalOwners(
  tx: Tx,
  signal: RuntimeSignal,
  runtimeId: string,
  canvasPrelock?: RuntimeSignalCanvasPrelock,
  ownerTask?: RuntimeSignalContext["ownerTask"],
  authority?: SessionAuthority,
): Promise<RuntimeSignalOwnerLocks | null> {
  const lockClass = signalOwnerLockClass(signal);
  if (lockClass === "none" || !("agentId" in signal)) return null;
  const agentId = Number.parseInt(signal.agentId, 10);
  if (Number.isNaN(agentId)) return null;
  const executionGeneration =
    "executionGeneration" in signal ? (signal.executionGeneration ?? 0) : 0;
  const cachedState =
    signal.type === "AgentStateChanged" && ownerTask && "agentState" in ownerTask
      ? ownerTask.agentState
      : undefined;
  if (typeof cachedState === "string" && !LIVE_AGENT_STATES.includes(cachedState as never)) {
    const execution = signalExecution.getStore();
    if (execution) execution.capacityRequired = true;
  }
  // The socket cache only hints the input scan. SpawnFailed locks its goal
  // parent, so its owner always comes from fresh discovery.
  const discovered = canvasPrelock
    ? canvasPrelock.owner
    : signal.type !== "SpawnFailed" &&
        ownerTask &&
        (signal.type !== "AgentStateChanged" || cachedState !== undefined)
      ? {
          taskId: ownerTask.taskId,
          kind: ownerTask.kind,
          goalTaskId: ownerTask.goalTaskId,
          parentTaskId: ownerTask.parentTaskId,
        }
      : await discoverRuntimeSignalOwnerTask(tx, signal, runtimeId);
  if (!discovered) return null;

  // Receipt admission holds runtime authority before linked-content authority.
  if (signal.type === "AgentStateChanged" || signal.type === "InputDeliveryDropped") {
    await lockLinkedChildInputsForTask(tx, discovered.taskId, discovered);
  }

  // Only SpawnFailed can close inline; coordinator exits close in their durable
  // follow-up transaction. Ordinary child receipts never acquire the goal row.
  const goalParentPrefix =
    signal.type === "SpawnFailed" && discovered.parentTaskId !== null
      ? ((await acquireGoalChildEntry(tx, discovered.taskId, discovered.parentTaskId))?.locked
          .prefix ?? undefined)
      : undefined;

  if (signal.type === "SpawnFailed") {
    // The close this SpawnFailed may run cancels running rounds and arms a goal
    // reviewer's stop on the goal. Goal owners precede the child task row.
    await prelockCancelRoundOwnerTasks(tx, discovered.taskId);
  }

  const replacementStartFailureParentLocks =
    signal.type === "SpawnFailed" ||
    signal.type === "InputDeliveryDropped" ||
    (signal.type === "AgentStateChanged" && signal.state.newState === "idle")
      ? await goalChildReplacementStartFailureModule.lockReplacementStartFailureParentRows(
          tx,
          discovered.taskId,
          // Only fresh receipt discovery can supply parent evidence. Socket
          // hints and pre-authority canvas discovery need a separate read.
          signal.type === "AgentStateChanged" && "replacementSourceAttemptId" in discovered
            ? discovered
            : undefined,
        )
      : null;

  const repositorySignal = signal.type === "CommitDetected" || signal.type === "WorktreeChanged";
  const validationCancellationRequest = repositorySignal
    ? await readCurrentResultValidationCancellationRequest(tx, {
        taskId: discovered.taskId,
        reason: "Validation cancelled because the submitted Result became stale.",
      })
    : null;
  const validationCancellationPrelock = validationCancellationRequest
    ? await prelockValidationCancellationOwners(tx, validationCancellationRequest)
    : null;
  // Runtime capacity is always acquired before owner rows, including when
  // discovery already proves this cannot be a live-evidence fast path.
  const runtime =
    signal.type === "AgentStateChanged" && signalExecution.getStore()?.capacityRequired
      ? await lockRuntimeCapacity(tx, runtimeId, { nonWaiting: true })
      : undefined;
  markTaskOwnerAcquisition(tx, discovered.taskId);
  // Never KEY SHARE: PostgreSQL drops a KEY SHARE granted while a concurrent
  // non-key UPDATE of the row has released its buffer for TOAST or a new page.
  // The receipt would then hold task_states without a task lock, and a
  // retention or deletion `FOR UPDATE` of the task closes a 40P01 cycle at the
  // receipt's event FK check. NO KEY UPDATE conflicts with that update and waits.
  const [locked] = await tx
    .select({ task: runtimeSignalTaskSelect, project: runtimeSignalProjectSelect })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, discovered.taskId))
    .for(TASK_ROW_LOCK, { of: tasks })
    .limit(1);
  if (!locked) return null;
  seedTaskOwnerForPublication(tx, locked.task.id, {
    projectId: locked.task.projectId,
    accountId: locked.project.accountId,
  });
  const taskIdentity = { projectId: locked.task.projectId };
  let taskCard: RuntimeSignalTaskCard | null = null;
  if (lockClass === "card") {
    taskCard = newRuntimeSignalTaskCard({
      projectId: taskIdentity.projectId,
      taskId: discovered.taskId,
      writerKind:
        signal.type === "CommitDetected" || signal.type === "AgentArtifact" ? "artifact" : "agent",
    });
    if (signal.type === "CommitDetected" || signal.type === "AgentArtifact")
      await lockProjectArtifactSerial(tx, taskIdentity.projectId);
  }
  // Row-locking CTEs cannot be folded by PostgreSQL. The explicit dependency
  // makes the agent locks run only after the task projection lock is acquired.
  const lockedState = tx
    .$with("runtime_signal_locked_state")
    .as(tx.select().from(taskStates).where(eq(taskStates.taskId, discovered.taskId)).for("update"));
  const lockedAgents = tx.$with("runtime_signal_locked_agents").as(
    tx
      .select()
      .from(agents)
      .where(
        and(
          eq(agents.taskId, discovered.taskId),
          repositorySignal
            ? or(eq(agents.id, agentId), eq(agents.wireName, "coordinator"))
            : eq(agents.id, agentId),
          sql`EXISTS (SELECT 1 FROM ${lockedState})`,
        ),
      )
      .orderBy(agents.id)
      .for("update"),
  );
  const lockedRows = await tx
    .with(lockedState, lockedAgents)
    .select({ state: getColumns(lockedState), agent: getColumns(lockedAgents) })
    .from(lockedState)
    .innerJoin(lockedAgents, sql`true`);
  const state = lockedRows[0]?.state;
  const lockedOwnerRows = lockedRows.map((row) => row.agent);
  const lockedOwnerIds = lockedOwnerRows.map((row) => row.id);
  const lockedAgent = lockedOwnerRows.find(
    (row) =>
      row.id === agentId &&
      row.runtimeId === runtimeId &&
      row.executionGeneration === executionGeneration &&
      (!("spawnIncarnationId" in signal) ||
        signal.spawnIncarnationId === undefined ||
        row.turnIncarnationId === signal.spawnIncarnationId),
  );
  if (!lockedAgent || !state) return null;
  const repositoryCoordinator = repositorySignal
    ? lockedOwnerRows.find((row) => row.wireName === "coordinator")
    : undefined;
  const rows: RuntimeSignalOwnerRows = {
    transaction: tx,
    ...locked,
    agent: lockedAgent,
    state,
    usable: true,
    ...(authority ? { admittedSession: getRuntimeSessionAdmission(tx, authority) } : {}),
    ...(runtime ? { runtime } : {}),
  };
  if (taskCard) taskCard.owners = rows;
  return {
    taskId: discovered.taskId,
    rows,
    agentIds: lockedOwnerIds,
    coordinatorAgentId:
      repositoryCoordinator && lockedOwnerIds.includes(repositoryCoordinator.id)
        ? repositoryCoordinator.id
        : null,
    taskCard,
    goalParentPrefix,
    replacementStartFailureParentLocks,
    validationCancellationRequest,
    validationCancellationPrelock,
  };
}

/** Capture the admitted process before the core can invalidate its owner-row
 * cache by rolling back a child savepoint. Only typed exact-subject failures
 * from that in-transaction invocation can become permanent ordered refusals. */
async function handleOrderedRuntimeSignalWithOwners(
  tx: Tx,
  signal: RuntimeSignal,
  ctx: RuntimeSignalContext,
  defer: DeferRuntimeEffect,
  ownerLocks: RuntimeSignalOwnerLocks | null,
  streamObsoleteReason?: string,
): Promise<void> {
  const rows = ownerLocks?.rows;
  const captured =
    isOrderedAgentSignal(signal) &&
    usableRuntimeSignalOwners(tx, rows) &&
    rows.agent.taskId === rows.task.id &&
    rows.state.taskId === rows.task.id &&
    rows.agent.runtimeId !== null &&
    rows.agent.runtimeId === ctx.runtimeId &&
    rows.agent.executionGeneration === signal.executionGeneration &&
    rows.agent.turnIncarnationId === signal.spawnIncarnationId &&
    String(rows.agent.id) === signal.agentId
      ? {
          taskId: rows.task.id,
          taskCycle: rows.state.cycle,
          agentId: rows.agent.id,
          runtimeId: rows.agent.runtimeId,
          executionGeneration: rows.agent.executionGeneration,
          spawnIncarnationId: rows.agent.turnIncarnationId,
        }
      : null;
  try {
    await handleRuntimeSignalCore(
      signal,
      ctx,
      tx,
      defer,
      undefined,
      streamObsoleteReason,
      ownerLocks,
    );
  } catch (error) {
    if (captured) {
      const local =
        error instanceof TaskLocalRuntimeProcessingError
          ? error
          : error instanceof TaskStateReplayConflictError && error.taskId === captured.taskId
            ? new TaskLocalRuntimeProcessingError(
                { ...captured, stage: "ordered_task_replay" },
                error,
              )
            : null;
      if (
        local &&
        local.taskId === captured.taskId &&
        local.agentId === captured.agentId &&
        local.taskCycle === captured.taskCycle
      ) {
        throw new OrderedTaskLocalRuntimeProcessingError(local, {
          runtimeId: captured.runtimeId,
          executionGeneration: captured.executionGeneration,
          spawnIncarnationId: captured.spawnIncarnationId,
        });
      }
    }
    throw error;
  }
}

interface PreparedAgentArtifact extends PreparedArtifactBlob {
  artifactId: string;
}

async function prepareAgentArtifact(
  signal: Extract<RuntimeSignal, { type: "AgentArtifact" }>,
): Promise<PreparedAgentArtifact> {
  const bytes = Buffer.from(signal.contents, "base64");
  const type = classifyPresentedFile({
    filename: signal.filename,
    mimeType: signal.mimeType,
    bytes,
  });
  return {
    artifactId: ulid(),
    ...(await prepareArtifactBlob(getDb(), {
      type,
      filename: signal.filename,
      mimeType: signal.mimeType,
      bytes,
    })),
  };
}

/**
 * Defer a receipt effect until its transaction commits. Effects run in
 * registration order after the commit's own flush; a `concurrent` effect
 * starts with that flush instead, for work (delivery) that must not wait on
 * the commit's publications.
 */
export type DeferRuntimeEffect = (
  effect: () => Promise<void>,
  options?: { concurrent?: boolean },
) => void;

/**
 * A receipt failure that escapes this retry closes the runtime socket, which
 * disconnects every agent on that runtime. So one task's owner-lock contention
 * (`55P03` from the authority gate's 2s `lock_timeout`) is retried here, on the
 * same socket and inside the task's FIFO lane, before falling back to
 * close-and-replay. Eight retries back off from 100 ms up to 12.8 s within a
 * 45 s elapsed-time budget: a best-effort contention budget, not a bound on how
 * long another transaction may hold the lock.
 */
export async function withRuntimeSignalReceiptRetry<T>(
  db: object,
  attempt: (defer: DeferRuntimeEffect) => Promise<T>,
  retry: Pick<DbRetryOptions, "sleep" | "random"> = {},
): Promise<T> {
  const outcome = await withTaskTerminalLeaseRetry(db, () =>
    withRuntimeFencedFrameRetry(async () => {
      for (;;) {
        const execution = signalExecution.getStore();
        if (execution) execution.ackAt = "effects";
        const batch = createPublicationBatch();
        const effects: (() => Promise<void>)[] = [];
        const concurrent: (() => Promise<void>)[] = [];
        try {
          // The attempt's commit effects (spawns, drain requests, work,
          // publications) flush first among the receipt's ordered effects.
          // A failed attempt rolled back and leaves nothing to flush.
          const collected = await runInPublicationBatch(batch, () =>
            collectCommitEffects("scope", () =>
              attempt((effect, options) =>
                (options?.concurrent ? concurrent : effects).push(effect),
              ),
            ),
          );
          if (!collected.ok) return collected.rethrow();
          if (hasCommitEffects(collected.effects)) {
            effects.unshift(() =>
              flushCommitEffects(getDb(), collected.effects, {
                awaitStarted: false,
                retainSettledConversationRevive: false,
              }),
            );
          }
          return { value: collected.value, effects, concurrent, batch };
        } catch (error) {
          discardPublicationBatch(batch);
          if (
            !(error instanceof RuntimeCapacityRetryRequired) ||
            !execution ||
            execution.capacityRequired
          )
            throw error;
          execution.capacityRequired = true;
        }
      }
    }, retry),
  );
  const runEffect = async (effect: () => Promise<void>) => {
    try {
      await effect();
    } catch (error) {
      // A failed effect can skip publications sequenced later in that effect.
      // Keep the recovery marker even if the queue deliberately continues.
      failPublicationBatch(outcome.batch);
      if (error instanceof LifecycleDuplicateError) {
        console.error("[signals] post-commit runtime effect reused a lifecycle key:", error);
      } else {
        console.warn("[signals] post-commit runtime effect failed:", error);
      }
    }
  };
  const runEffects = () =>
    runInPublicationBatch(outcome.batch, async () => {
      try {
        const started = outcome.concurrent.map(runEffect);
        // An effect may defer more effects; the queue runs until it is empty.
        let next = 0;
        const drain = async () => {
          for (let effect = outcome.effects[next]; effect; effect = outcome.effects[next]) {
            next += 1;
            await runEffect(effect);
          }
        };
        await drain();
        await Promise.all(started);
        await drain();
      } finally {
        if (
          outcome.batch.markerIds.length > 0 ||
          outcome.batch.pending.size > 0 ||
          hasPublicationTails(outcome.batch)
        )
          await finishPublicationBatch(getDb(), outcome.batch);
        else outcome.batch.sealed = true;
      }
    });
  const execution = signalExecution.getStore();
  if (execution?.deferEffects) execution.effects.push(runEffects);
  else await runEffects();
  return outcome.value;
}

export async function retainPreparedArtifactAfterCommit(
  verifyCommitted: () => Promise<boolean>,
  removeFile: () => Promise<void>,
): Promise<void> {
  try {
    if (!(await verifyCommitted())) await removeFile();
  } catch (error) {
    console.warn("[signals] committed artifact verification failed; retaining file:", error);
  }
}

/**
 * A lost-start settlement has no socket. The core handler closes `ctx.ws` only
 * for a signal that arrives before the Handshake, and this context always
 * names its runtime.
 */
const lostStartSignalSocket = {
  close() {
    throw new Error("a lost-start settlement has no runtime socket to close");
  },
} as Pick<WebSocket, "close"> as WebSocket;

export type LostRuntimeStartOutcome =
  | "settled"
  | "not_lost"
  | "owner_moved"
  | "unsettled"
  | "session_expired";

/** Rolls back a SpawnFailed cascade that left the lost effect open. */
class LostRuntimeStartUnsettledError extends Error {
  constructor() {
    super("the SpawnFailed cascade left the lost start open");
    this.name = "LostRuntimeStartUnsettledError";
  }
}

/**
 * Settle a dispatched `runtime_spawn`/`runtime_wake` whose process the runtime
 * lost (`engine/lost-runtime-commands.ts`) as a transient `SpawnFailed` for the
 * effect's exact identity. This is the SpawnFailed receipt transaction without
 * a receipt row: the effect kill or first-start re-arm, the input unclaim, the
 * retry park and every cascade commit together, and publications run after
 * commit. `stillLost` re-checks the proof on the locked effect once the owner
 * locks are held; `owner_moved` means the agent no longer runs that identity.
 * A cascade that
 * leaves the effect open rolls back and reports `unsettled`, so the dedupe key
 * stays free for the next attempt.
 */
export async function settleLostRuntimeStart(
  db: AppDb,
  input: {
    authority: SessionAuthority;
    agentId: number;
    executionGeneration: number;
    spawnIncarnationId: string;
    signalId: string;
    error: string;
    /** `shutdown_cancelled` when the instance that lost the start announced draining. */
    errorClass: "transient" | "shutdown_cancelled";
    stillLost: (tx: Tx) => Promise<boolean>;
    signal?: AbortSignal;
  },
): Promise<LostRuntimeStartOutcome> {
  const runtimeId = input.authority.runtimeId;
  const signal: Extract<RuntimeSignal, { type: "SpawnFailed" }> = {
    type: "SpawnFailed",
    agentId: String(input.agentId),
    executionGeneration: input.executionGeneration,
    spawnIncarnationId: input.spawnIncarnationId,
    error: input.error,
    errorClass: input.errorClass,
  };
  try {
    return await withRuntimeSignalReceiptRetry(db, (defer) => {
      input.signal?.throwIfAborted();
      return db.transaction(
        async (tx): Promise<LostRuntimeStartOutcome> => {
          const canvasPrelock = await prelockRuntimeSignalCanvas(tx, signal, runtimeId);
          await input.authority.assertHeld(tx);
          const [runtime] = await tx
            .select({ live: runtimeSessionLiveSql() })
            .from(runtimes)
            .where(eq(runtimes.id, runtimeId))
            .limit(1);
          // Rechecked under the held gate: a lease that expired after the
          // caller's read leaves the start for the session's next snapshot.
          if (runtime?.live !== true) return "session_expired";
          const ctx: RuntimeSignalContext = {
            ws: lostStartSignalSocket,
            signalId: input.signalId,
            runtimeId,
            connectionId: input.authority.connectionId,
            sessionAuthority: input.authority,
            isSessionAuthoritative: () => true,
            acceptHandshake: () => false,
          };
          const ownerLocks = await lockRuntimeSignalOwners(
            tx,
            signal,
            runtimeId,
            canvasPrelock,
            ctx.ownerTask,
            input.authority,
          );
          if (ownerLocks === null) return "owner_moved";
          if (!(await input.stillLost(tx))) {
            await finalizeRuntimeSignalTaskCard(tx, ownerLocks);
            return "not_lost";
          }
          await handleRuntimeSignalCore(signal, ctx, tx, defer, undefined, undefined, ownerLocks);
          if (await input.stillLost(tx)) throw new LostRuntimeStartUnsettledError();
          await finalizeRuntimeSignalTaskCard(tx, ownerLocks);
          return "settled";
        },
        // Pinned for the same owner-CAS re-read reason as the receipt path.
        { isolationLevel: "read committed" },
      );
    });
  } catch (error) {
    if (error instanceof LostRuntimeStartUnsettledError) return "unsettled";
    throw error;
  }
}

/**
 * Claim a runtime envelope and execute its complete durable handling in the
 * receipt transaction. The unique receipt serializes concurrent redelivery.
 * Ordered variants additionally advance the state-stream CAS before any owner
 * work, so a lower sequence that loses the CAS rolls its receipt back too.
 */
export async function handleRuntimeSignal(
  signal: RuntimeSignal,
  ctx: RuntimeSignalContext,
): Promise<RuntimeSignalOutcome> {
  return signalExecution.run(
    {
      ackAt: "effects",
      ...(signal.type === "ActiveAgents"
        ? { snapshotAdmission: { accepted: false as const, reason: "missing_authority" } }
        : {}),
      effects: [],
      deferEffects: ctx.deferReceiptEffects === true,
      capacityRequired: false,
      orderedSignal: hasOrderedProjectionStateIdentity(signal) ? signal : null,
    },
    async () => {
      const ack = await handleRuntimeSignalReceipt(signal, ctx);
      ctx.onReceiptCommitted?.(ack);
      const execution = signalExecution.getStore();
      const effects = async () => {
        for (const effect of execution?.effects ?? []) await effect();
      };
      if (execution?.ackAt === "commit" && execution.deferEffects) {
        return { ack, ackAt: "commit", effects };
      }
      await effects();
      return {
        ack,
        ackAt: "effects",
        ...(execution?.snapshotAdmission ? { snapshotAdmission: execution.snapshotAdmission } : {}),
      };
    },
  );
}

/** An authenticated terminal body, not the command/transport receipt, settles a push. */
function settleGitPushFinished(
  tx: AppDbOrTx,
  runtimeId: string,
  signal: Extract<RuntimeSignal, { type: "GitPushFinished" }>,
  receiptReplay?: true,
) {
  // If both are present the error wins: there is no vouched-for landed head.
  const outcome =
    signal.error === undefined && signal.headSha !== undefined
      ? { state: "succeeded" as const, headSha: signal.headSha }
      : {
          state: "failed" as const,
          error: signal.error ?? "push reported no result",
          attemptedHeadSha: signal.attemptedHeadSha,
          errorClass: signal.mergeConflict ? ("conflict" as const) : (signal.errorClass ?? null),
        };
  return settleGitPush(
    getDb(),
    {
      pushId: signal.pushId,
      runtimeId,
      authenticatedReport: { branch: signal.branch, receiptReplay },
      outcome,
    },
    tx,
  );
}

async function handleRuntimeSignalReceipt(
  signal: RuntimeSignal,
  ctx: RuntimeSignalContext,
): Promise<RuntimeSignalAck> {
  if (signal.type === "Handshake") {
    await handleRuntimeSignalCore(signal, ctx);
    return "none";
  }
  const runtimeId = ctx.runtimeId;
  const authority = ctx.sessionAuthority;
  if (
    !runtimeId ||
    authority?.runtimeId !== runtimeId ||
    authority.connectionId !== ctx.connectionId
  ) {
    await handleRuntimeSignalCore(signal, ctx);
    return "none";
  }
  // ActiveAgents already owns an atomic snapshot receipt keyed by its digest,
  // connection, and task. It is the stream barrier, not an ordinary envelope
  // effect, and must remain independently replayable for reconciliation.
  if (signal.type === "ActiveAgents") {
    await handleRuntimeSignalCore(signal, ctx);
    return "none";
  }
  if (signal.type === "PtyOutput") {
    await handleRuntimeSignalCore(signal, ctx);
    return "none";
  }
  const db = getDb();
  if (signal.type === "RuntimeDraining") {
    // Session-scoped and not receipted, like ActiveAgents: the runtime sends it
    // once on a live socket and it carries no durable identity of its own.
    const drained = await withRuntimeFencedFrameRetry(() =>
      authority.runFenced(db, async (tx) => {
        const rows = await tx
          .update(runtimes)
          .set({ drainingInstanceId: sql`${runtimes.activeInstanceId}` })
          .where(
            and(
              eq(runtimes.id, runtimeId),
              eq(runtimes.activeConnectionId, authority.connectionId),
              isNotNull(runtimes.activeInstanceId),
            ),
          )
          .returning({ id: runtimes.id });
        return rows.length > 0;
      }),
    );
    if (drained !== true || !ctx.isSessionAuthoritative()) return "none";
    markRuntimeDraining(runtimeId, authority.connectionId);
    console.info(`[runtime-ws] Runtime ${runtimeId} is draining; dispatch paused`);
    return "none";
  }
  if (signal.type === "RepoFetchDue") {
    // Hints have no durable receipt. Admit the exact process, then leave
    // credential resolution and the socket wait off the signal lane.
    const agentId = Number(signal.agentId);
    if (!Number.isSafeInteger(agentId)) return "none";
    const live = await withRuntimeFencedFrameRetry(() =>
      authority.runFenced(db, async (tx) => {
        const [agent] = await tx
          .select({ id: agents.id })
          .from(agents)
          .where(
            and(
              eq(agents.id, agentId),
              eq(agents.runtimeId, runtimeId),
              eq(agents.executionGeneration, signal.executionGeneration),
              eq(agents.turnIncarnationId, signal.spawnIncarnationId),
              isNotNull(agents.pid),
            ),
          )
          .limit(1);
        return agent;
      }),
    );
    if (live) runInBackground("repo-fetch-due", () => handleRepoFetchDue(db, authority, signal));
    return "none";
  }
  if (signal.type === "SpawnProgress") {
    const agentId = Number(signal.agentId);
    if (!Number.isSafeInteger(agentId)) return "none";
    const owner = await withRuntimeFencedFrameRetry(() =>
      authority.runFenced(db, async (tx) => {
        const [current] = await tx
          .select({ taskId: agents.taskId })
          .from(agents)
          .where(
            and(
              eq(agents.id, agentId),
              eq(agents.runtimeId, runtimeId),
              eq(agents.executionGeneration, signal.executionGeneration),
              eq(agents.turnIncarnationId, signal.spawnIncarnationId),
              isNull(agents.pid),
              sql`${agents.runtimeSpawnTerminalIncarnationId} IS DISTINCT FROM ${signal.spawnIncarnationId}`,
            ),
          )
          .for("share")
          .limit(1);
        return current;
      }),
    );
    if (owner) {
      await publishUiTaskRaw(
        db,
        owner.taskId,
        JSON.stringify({ ...signal, type: "spawnProgress" }),
      );
    }
    return "none";
  }
  if (signal.type === "AdapterCatalogUpdated") {
    const applied = await withRuntimeFencedFrameRetry(() =>
      authority.runFenced(db, async (tx) => {
        await storeRuntimeAdapterCatalog(tx, runtimeId, signal.adapters);
        return true;
      }),
    );
    if (applied) await publishForRuntime(db, runtimeId);
    return "none";
  }
  if (
    signal.type === "ContextLength" ||
    signal.type === "TokenUsage" ||
    signal.type === "AgentResponseDelta"
  ) {
    const agentId = Number(signal.agentId);
    const generation = signal.executionGeneration ?? 0;
    const incarnation = signal.spawnIncarnationId;
    if (!Number.isSafeInteger(agentId) || incarnation === undefined) return "none";
    const inserted = await withRuntimeFencedFrameRetry(() =>
      authority.runFenced(db, async (writer) => {
        const tx = writer as Tx;
        const identity = and(
          eq(agents.id, agentId),
          eq(agents.runtimeId, runtimeId),
          eq(agents.executionGeneration, generation),
          eq(agents.turnIncarnationId, incarnation),
        );
        const predicate =
          signal.type === "TokenUsage"
            ? identity
            : and(
                identity,
                signal.turnEpoch !== undefined
                  ? lte(agents.turnEpoch, signal.turnEpoch)
                  : undefined,
                signal.turnEpoch === undefined ? sql`false` : undefined,
              );
        const ownerSelect = { id: agents.id, taskId: agents.taskId };
        // UPDATE is TokenUsage admission: a replacement cannot receive
        // either the usage columns or this event.
        const [owner] = await acquireRowLocks(tx, {
          site: "runtime telemetry agent",
          ids: [agentId],
          lock: () =>
            signal.type === "TokenUsage"
              ? tx
                  .update(agents)
                  .set({
                    tokenUsage: sql`COALESCE(${agents.tokenUsage}, '{}') || jsonb_build_object('main', jsonb_build_object(
              'inputTokens', ${signal.usage.inputTokens}::bigint,
              'outputTokens', ${signal.usage.outputTokens}::bigint,
              'cacheReadInputTokens', ${signal.usage.cacheReadInputTokens}::bigint,
              'cacheCreationInputTokens', ${signal.usage.cacheCreationInputTokens}::bigint))`,
                  })
                  .where(
                    and(
                      predicate,
                      sql`${agents.id} = ${tx
                        .select({ id: agents.id })
                        .from(agents)
                        .where(predicate)
                        .for("no key update", { skipLocked: true })}`,
                    ),
                  )
                  .returning(ownerSelect)
              : tx
                  .select(ownerSelect)
                  .from(agents)
                  .where(predicate)
                  .for("share", { skipLocked: true })
                  .limit(1),
          idOf: (row) => row.id,
          existing: async () =>
            (await tx.select({ id: agents.id }).from(agents).where(predicate)).map((row) => row.id),
        });
        if (!owner) return undefined;
        // The event's FK protects its task; no lifecycle/task-state writer lock.
        return insertAgentSignalEventInTransaction(tx, signal, signal.type, owner.taskId, agentId);
      }),
    );
    if (inserted) await publishInsertedTaskEvent(db, inserted);
    return "none";
  }
  const receiptIdentity = runtimeSignalReceiptIdentity(signal);
  const orderedSignal = hasOrderedProjectionStateIdentity(signal) ? signal : null;
  const resourceRefresh = signal.type === "AgentStateChanged" && signal.resourceRefresh;
  if (!orderedSignal && signal.type !== "AgentArtifact") {
    try {
      const wait = startContentionRetry(RUNTIME_SIGNAL_RECEIPT_WAIT_RETRY);
      for (;;) {
        const outcome = await withRuntimeSignalReceiptRetry(db, (defer) =>
          db.transaction(
            async (tx) => {
              const canvasPrelock = await prelockRuntimeSignalCanvas(tx, signal, runtimeId);
              const snapshot = await authority.assertHeld(tx, { readReceiptCounter: true });
              const admission = await claimRuntimeSignalReceiptInTransaction(
                tx,
                runtimeId,
                ctx.signalId,
                receiptIdentity,
              );
              if (admission.kind !== "claimed") {
                if (admission.kind === "replayed" && signal.type === "GitPushFinished") {
                  // The exact receipt digest was checked above. A previous app
                  // could acknowledge this terminal body without settling a
                  // reservation whose deadline already passed.
                  const { ownerEffectId } = await settleGitPushFinished(
                    tx,
                    runtimeId,
                    signal,
                    true,
                  );
                  if (ownerEffectId) defer(() => runOwnerEffects(db, [ownerEffectId]));
                }
                return admission.kind;
              }
              const ownerLocks = await lockRuntimeSignalOwners(
                tx,
                signal,
                runtimeId,
                canvasPrelock,
                ctx.ownerTask,
                authority,
              );
              await handleRuntimeSignalCore(
                signal,
                ctx,
                tx,
                defer,
                undefined,
                undefined,
                ownerLocks,
              );
              await finalizeRuntimeSignalTaskCard(tx, ownerLocks);
              await recordRuntimeSignalReceiptCompletion(tx, runtimeId, ctx.signalId, {
                leaseToken: admission.leaseToken,
                counterInitialized: snapshot?.receiptCounterInitialized === true,
              });
              return "completed" as const;
            },
            { isolationLevel: "read committed" },
          ),
        );
        if (outcome === "wait") {
          if (!(await wait.next())) throw new LockContentionBusyError();
          continue;
        }
        if (
          outcome === "completed" &&
          (signal.type === "AgentMessage" || signal.type === "SubagentMessage")
        ) {
          const probe = () =>
            maybeProbeClaudeUsage(db, runtimeId, Number(signal.agentId), signal, authority);
          if (ctx.scheduleBackground) ctx.scheduleBackground(probe);
          else await probe();
        }
        return outcome;
      }
    } catch (error) {
      if (
        error instanceof SessionSupersededError ||
        error instanceof RuntimeSignalReceiptLeaseLostError
      )
        return "none";
      throw error;
    }
  }
  if (!orderedSignal) {
    const admission = await admitRuntimeSignalReceipt(
      db,
      authority,
      runtimeId,
      ctx.signalId,
      receiptIdentity,
    );
    if (!admission) return "none";
    if (admission.kind === "completed") return "replayed";
    let preparedArtifact: PreparedAgentArtifact | undefined;
    const receiptState = { committed: false };
    try {
      preparedArtifact =
        signal.type === "AgentArtifact" ? await prepareAgentArtifact(signal) : undefined;
      await withRuntimeSignalReceiptRetry(db, async (defer) => {
        await db.transaction(async (tx) => {
          const canvasPrelock = await prelockRuntimeSignalCanvas(tx, signal, runtimeId);
          const snapshot = await authority.assertHeld(tx, { readReceiptCounter: true });
          const [owned] = await tx
            .select({ leaseToken: runtimeSignalReceipts.leaseToken })
            .from(runtimeSignalReceipts)
            .where(
              and(
                eq(runtimeSignalReceipts.runtimeId, runtimeId),
                eq(runtimeSignalReceipts.signalId, ctx.signalId),
                receiptIdentityPredicate(receiptIdentity),
                eq(runtimeSignalReceipts.result, "leased"),
                eq(runtimeSignalReceipts.leaseToken, admission.leaseToken),
              ),
            )
            .for("update")
            .limit(1);
          if (owned?.leaseToken !== admission.leaseToken)
            throw new RuntimeSignalReceiptLeaseLostError();
          const ownerLocks = await lockRuntimeSignalOwners(
            tx,
            signal,
            runtimeId,
            canvasPrelock,
            ctx.ownerTask,
            authority,
          );
          await handleRuntimeSignalCore(
            signal,
            ctx,
            tx,
            (effect) => {
              defer(effect);
            },
            preparedArtifact,
            undefined,
            ownerLocks,
          );
          await finalizeRuntimeSignalTaskCard(tx, ownerLocks);
          await recordRuntimeSignalReceiptCompletion(tx, runtimeId, ctx.signalId, {
            leaseToken: admission.leaseToken,
            counterInitialized: snapshot?.receiptCounterInitialized === true,
          });
        });
        receiptState.committed = true;
      });
      if (preparedArtifact) {
        const prepared = preparedArtifact;
        await retainPreparedArtifactAfterCommit(
          async () => {
            const [committedArtifact] = await db
              .select({ id: artifacts.id })
              .from(artifacts)
              .where(eq(artifacts.id, prepared.artifactId))
              .limit(1);
            return committedArtifact !== undefined;
          },
          () => abandonBlob(db, prepared.blobId),
        );
      }
      // Usage probing is coalescible telemetry, not part of the durable signal
      // projection. Run it only after the receipt transaction releases its
      // transaction handle; the next qualifying event repairs a missed probe.
      if (signal.type === "AgentMessage" || signal.type === "SubagentMessage") {
        const aid = Number.parseInt(signal.agentId, 10);
        if (!Number.isNaN(aid)) {
          const probe = () => maybeProbeClaudeUsage(db, runtimeId, aid, signal, authority);
          if (ctx.scheduleBackground) ctx.scheduleBackground(probe);
          else await probe();
        }
      }
    } catch (error) {
      if (receiptState.committed) {
        console.warn("[signals] post-commit signal follow-up failed:", error);
        return "completed";
      }
      if (preparedArtifact) await abandonBlob(db, preparedArtifact.blobId).catch(() => undefined);
      await releaseRuntimeSignalReceiptLease(db, runtimeId, ctx.signalId, admission.leaseToken);
      if (
        error instanceof RuntimeSignalReceiptLeaseLostError ||
        error instanceof SessionSupersededError
      )
        return "none";
      throw error;
    }
    return "completed";
  }
  try {
    // READ COMMITTED is pinned, not inherited. The owner-CAS retry inside
    // `handleRuntimeSignalCore` re-reads the agent row after a savepoint
    // rollback and can only win because that re-read sees the winner's
    // committed row. Under REPEATABLE READ it would return the same snapshot,
    // every conflict would exhaust its attempts, and the handler would refuse
    // acks for races it should have won. Asserting the absence of a SET is not
    // enough — the server default can change under us.
    const processed = await withRuntimeSignalReceiptRetry(db, async (defer) => {
      const processed = await db.transaction(
        async (tx) => {
          const canvasPrelock = await prelockRuntimeSignalCanvas(tx, signal, runtimeId);
          const snapshot = await authority.assertHeld(tx, { readReceiptCounter: true });
          const claimed = await tx
            .insert(runtimeSignalReceipts)
            .values({
              runtimeId,
              signalId: ctx.signalId,
              ...receiptIdentity,
              result: "completed",
              completedAt: dbNow(),
            })
            .onConflictDoNothing()
            .returning();
          if (!claimed[0]) {
            // The conflicting insertion cannot become visible until its transaction
            // commits. Reaching here therefore means the recorded result is final.
            const [existing] = await tx
              .select({
                result: runtimeSignalReceipts.result,
                signalType: runtimeSignalReceipts.signalType,
                payloadHash: runtimeSignalReceipts.payloadHash,
                streamEpoch: runtimeSignalReceipts.streamEpoch,
                stateSequence: runtimeSignalReceipts.stateSequence,
                executionGeneration: runtimeSignalReceipts.executionGeneration,
                spawnIncarnationId: runtimeSignalReceipts.spawnIncarnationId,
                turnEpoch: runtimeSignalReceipts.turnEpoch,
              })
              .from(runtimeSignalReceipts)
              .where(
                and(
                  eq(runtimeSignalReceipts.runtimeId, runtimeId),
                  eq(runtimeSignalReceipts.signalId, ctx.signalId),
                ),
              )
              .limit(1);
            if (!receiptIdentityMatches(existing, receiptIdentity)) {
              throw new RuntimeSignalReceiptIdentityConflictError(
                `signalId ${ctx.signalId} was reused with a different canonical envelope identity`,
              );
            }
            return existing?.result === "completed" || existing?.result === "processed"
              ? ("replayed" as const)
              : ("none" as const);
          }
          const advance = await advanceOrderedStateSignalAfterRuntimeLock(
            tx,
            authority,
            orderedSignal,
          );
          let superseded: "sequence_superseded" | undefined;
          if (!advance.advanced && !repositoryFactSurvivesSupersession(signal, advance.reason)) {
            // `sequence_superseded` means the fact this frame carries is already
            // recorded at or beyond its sequence — normally because a reconnect's
            // ActiveAgents snapshot installed a high-water covering frames the
            // runtime emitted but we never acknowledged. Let the receipt commit so
            // the ack releases it: the runtime keeps exactly one durable frame in
            // flight and has no retransmit timer, so refusing here would park its
            // entire stream on a signal that can never apply.
            if (advance.reason !== "sequence_superseded") {
              throw new OrderedSignalCasLostError(advance.reason);
            }
            superseded = advance.reason;
            logStateDecision({
              subject: "runtime",
              subjectId: runtimeId,
              decision: "obsolete",
              reason: advance.reason,
              site: "signals.receipt.ordered-advance",
              runtimeId,
              signalId: ctx.signalId,
              signalType: signal.type,
              streamEpoch: orderedSignal.streamEpoch,
              stateSequence: orderedSignal.stateSequence,
            });
          }
          if (resourceRefresh) {
            if (!superseded)
              await applyAgentResourceRefresh(tx, db, runtimeId, signal, orderedSignal);
            acknowledgeRuntimeSignalAtCommit();
          } else {
            const ownerLocks = await lockRuntimeSignalOwners(
              tx,
              signal,
              runtimeId,
              canvasPrelock,
              ctx.ownerTask,
              authority,
            );
            await handleOrderedRuntimeSignalWithOwners(
              tx,
              signal,
              ctx,
              defer,
              ownerLocks,
              superseded,
            );
            await finalizeRuntimeSignalTaskCard(tx, ownerLocks);
          }
          await recordOrderedRuntimeSignalReceiptCompletion(
            tx,
            runtimeId,
            ctx,
            snapshot?.receiptCounterInitialized === true,
          );
          return "completed" as const;
        },
        { isolationLevel: "read committed" },
      );
      return processed;
    });
    if (processed === "completed" && signal.type === "AgentStateChanged" && !resourceRefresh) {
      const aid = Number.parseInt(signal.agentId, 10);
      if (!Number.isNaN(aid)) {
        const probe = () => maybeProbeClaudeUsage(db, runtimeId, aid, signal, authority);
        if (ctx.scheduleBackground) ctx.scheduleBackground(probe);
        else await probe();
      }
    }
    return processed;
  } catch (error) {
    if (error instanceof OrderedStateNotAppliedError) {
      // The receipt rolled back with the work, so no ack goes out. That alone
      // only stalls the stream — force the reconnect that actually redelivers.
      logStateDecision({
        subject: "agent",
        subjectId: error.agentId ?? ctx.signalId,
        decision: "not_applied",
        reason: error.reason,
        site: "signals.receipt.not-applied",
        runtimeId,
        agentId: error.agentId ?? null,
        signalId: ctx.signalId,
        signalType: signal.type,
        streamEpoch: orderedSignal.streamEpoch,
        stateSequence: orderedSignal.stateSequence,
      });
      invalidateRuntimeSocketAuthority(
        runtimeId,
        authority.connectionId,
        authority.activeConnectionSeq,
        `ordered state signal not applied: ${error.reason}`,
      );
      return "none";
    }
    if (error instanceof OrderedSignalCasLostError) {
      logStateDecision({
        subject: "runtime",
        subjectId: runtimeId,
        decision: "not_applied",
        reason: error.reason,
        site: "signals.receipt.ordered-advance",
        runtimeId,
        signalId: ctx.signalId,
        signalType: signal.type,
        streamEpoch: orderedSignal.streamEpoch,
        stateSequence: orderedSignal.stateSequence,
      });
      return "none";
    }
    if (error instanceof SessionSupersededError) {
      logStateDecision({
        subject: "runtime",
        subjectId: runtimeId,
        decision: "obsolete",
        reason: "session_superseded",
        site: "signals.receipt.ordered-advance",
        runtimeId,
        signalId: ctx.signalId,
        signalType: signal.type,
      });
      return "none";
    }
    throw error;
  }
}

async function reservedValidationAfterSpawnFailure(
  db: ReturnType<typeof getDb>,
  input: { taskId: string; agentId: number; executionGeneration: number; runtimeId: string },
) {
  const [validation] = await db
    .select({ id: validations.id })
    .from(validations)
    .where(
      and(
        eq(validations.status, "running"),
        eq(validations.requesterTaskId, input.taskId),
        eq(validations.reservedRuntimeId, input.runtimeId),
        eq(validations.validatorAgentId, input.agentId),
        eq(validations.validatorExecutionGeneration, input.executionGeneration),
      ),
    )
    .limit(1);
  return validation ?? null;
}

async function retainReservedValidationAfterSpawnFailure(
  db: ReturnType<typeof getDb>,
  input: { taskId: string; agentId: number; executionGeneration: number; runtimeId: string },
) {
  if ((await reservedValidationAfterSpawnFailure(db, input)) === null) return null;
  // A reserved pass whose spawn failed is error recovery: it spends budget.
  return armAgentSpawnRepairInTransaction(db, {
    taskId: input.taskId,
    agentId: input.agentId,
    executionGeneration: input.executionGeneration,
    restartBudget: "charge",
  });
}

/** Checkout evidence is immutable even when a newer snapshot supersedes its live state. */
async function confirmCodeTargetCheckoutInTransaction(
  tx: Tx,
  taskId: string,
  runtimeId: string,
  signal: Extract<RuntimeSignal, { type: "AgentSpawned" }>,
  strict: boolean,
): Promise<boolean> {
  if (signal.spawnIncarnationId === undefined) return false;
  const agentId = Number(signal.agentId);
  if (!Number.isSafeInteger(agentId)) return false;
  const generation = signal.executionGeneration ?? 0;
  const [checkoutOwner] = await tx
    .select({ payload: taskEffects.payload })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, taskId),
        eq(taskEffects.agentId, String(agentId)),
        eq(taskEffects.runtimeId, runtimeId),
        eq(taskEffects.executionGeneration, generation),
        eq(taskEffects.spawnIncarnationId, signal.spawnIncarnationId),
        inArray(taskEffects.effectKind, ["runtime_spawn", "runtime_wake"]),
      ),
    )
    .limit(1);
  const payload = checkoutOwner?.payload;
  const frozen =
    payload && typeof payload === "object" && "codeTargetLaunch" in payload
      ? codeTargetLaunchSchema.parse(payload.codeTargetLaunch)
      : undefined;
  if (!frozen || frozen.mode === "preserve") return false;
  const [task] = await tx
    .select()
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .for(TASK_ROW_LOCK)
    .limit(1);
  if (
    !task?.codeTarget ||
    frozen.epoch !== task.codeTargetEpoch ||
    frozen.branch !== task.codeTarget.branch ||
    (frozen.repositoryProvider !== undefined &&
      frozen.repositoryProvider !== task.codeTarget.repository.provider) ||
    (frozen.expectedRepositoryId !== undefined &&
      frozen.expectedRepositoryId !== task.codeTarget.repository.forgeRepoId) ||
    frozen.repositoryUrl !== task.codeTarget.repository.repoUrl
  )
    return false;
  const [agent] = await tx
    .select({ id: agents.id })
    .from(agents)
    .where(
      and(
        eq(agents.id, agentId),
        eq(agents.taskId, taskId),
        eq(agents.runtimeId, runtimeId),
        eq(agents.executionGeneration, generation),
        eq(agents.turnIncarnationId, signal.spawnIncarnationId),
      ),
    )
    .for("update")
    .limit(1);
  if (!agent) return false;
  const head = signal.checkedOutHeadSha?.toLowerCase();
  if (
    !head ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head) ||
    /^0+$/.test(head) ||
    (frozen.mode === "initial" &&
      (head !== frozen.expectedRemoteHeadSha.toLowerCase() ||
        head !== task.codeTarget.initialHeadSha.toLowerCase()))
  ) {
    if (strict) throw new Error("Code target checkout confirmation missing or mismatched");
    return false;
  }
  if (frozen.mode === "initial" && task.codeTargetRemoteHeadSha === null) {
    const updated = await tx
      .update(tasks)
      .set({ codeTargetRemoteHeadSha: head })
      .where(
        and(
          eq(tasks.id, taskId),
          eq(tasks.codeTargetEpoch, frozen.epoch),
          isNull(tasks.codeTargetRemoteHeadSha),
        ),
      )
      .returning({ id: tasks.id });
    return updated.length > 0;
  }
  if (
    frozen.mode === "adopt" &&
    task.codeTargetAdoptFromSha !== null &&
    task.codeTargetAdoptFromSha.toLowerCase() === frozen.adoptLocalExpectedSha.toLowerCase()
  ) {
    const updated = await tx
      .update(tasks)
      .set({
        codeTargetRemoteHeadSha: head,
        codeTargetAdoptFromSha: null,
        codeTargetPushRefusedAt: null,
      })
      .where(
        and(
          eq(tasks.id, taskId),
          eq(tasks.codeTargetEpoch, frozen.epoch),
          eq(tasks.codeTargetAdoptFromSha, task.codeTargetAdoptFromSha),
        ),
      )
      .returning({ id: tasks.id });
    return updated.length > 0;
  }
  return false;
}

const runtimeFailureChatOperation = {
  clean_worktree: "clean_worktree",
  linked_repo_checkout: "linked_repo",
  linked_repo_reconcile: "linked_repo",
  git_setup: "git_setup",
  prepare_repo: null,
  commit_monitor: "commit_monitor",
  worktree_status: "git_status",
  snapshot_capture: "snapshot",
  snapshot_upload: "snapshot",
  usage_probe: null,
  docker_proxy: "docker_proxy",
} as const satisfies Record<
  Extract<RuntimeSignal, { type: "RuntimeOperationFailed" }>["operation"],
  import("@/lib/chat-failure-operation").ExternalFailureOperation | null
>;

async function handleRuntimeSignalCore(
  signal: RuntimeSignal,
  ctx: RuntimeSignalContext,
  receiptTx?: Tx,
  deferRuntimeEffect?: DeferRuntimeEffect,
  preparedArtifact?: PreparedAgentArtifact,
  streamObsoleteReason?: string,
  signalOwnerLocks?: RuntimeSignalOwnerLocks | null,
): Promise<void> {
  const agentId = "agentId" in signal ? (signal as { agentId?: string }).agentId : undefined;
  return withSpan(
    "ws.runtime.signal.handle",
    {
      "signal.type": signal.type,
      ...(ctx.runtimeId && { "runtime.id": ctx.runtimeId }),
      ...(typeof agentId === "string" && { "agent.id": agentId }),
    },
    async (span) => {
      // A Drizzle transaction implements the same query/transaction surface
      // consumed below (nested calls become savepoints). Keep one writer for
      // the signal transaction so its mutations roll back together.
      const db = (receiptTx ?? getDb()) as ReturnType<typeof getDb>;
      const runRuntimeEffect = async (
        effect: () => Promise<void>,
        onError?: (error: Error) => void | Promise<void>,
        options?: { concurrent?: boolean },
      ): Promise<void> => {
        if (deferRuntimeEffect) {
          deferRuntimeEffect(async () => {
            try {
              await effect();
            } catch (error) {
              if (!onError) throw error;
              await onError(error instanceof Error ? error : new Error(String(error)));
            }
          }, options);
          return;
        }
        try {
          await effect();
        } catch (error) {
          if (!onError) throw error;
          await onError(error instanceof Error ? error : new Error(String(error)));
        }
      };
      const publishProjection = async (
        transition: Awaited<ReturnType<typeof mutateTaskPresentationInTransaction>>,
        effectAuthority?: SessionAuthority,
        effectDb?: ReturnType<typeof getDb>,
      ) => {
        await publishRuntimeProjectionTransition(
          transition,
          effectAuthority,
          deferRuntimeEffect ? getDb() : effectDb,
        );
        // Unconditional, and deliberately not folded into the call above. A
        // state report that moves only `runtimeObserved*` columns yields no
        // entity sources, so `publishRuntimeLifecycleIntents` publishes nothing
        // for it, yet its row still carries the status line's activity.
        if ("wireEvent" in transition && transition.wireEvent) {
          await publishInsertedTaskEventToUi(
            deferRuntimeEffect ? getDb() : (effectDb ?? getDb()),
            transition.wireEvent,
            effectAuthority,
          );
        }
      };
      let receiptPublications = 0;
      /**
       * A receipt's committed publication joins the receipt transaction's
       * publication group (one recovery marker, flushed first among the
       * receipt's effects) instead of publishing lazily from a runtime effect.
       * `key` orders it in the group: `task-event:<id>` sorts transcript rows
       * by id; unkeyed publications run after them, in registration order.
       * Without a deferring receipt it runs as a runtime effect.
       */
      const publishWithReceiptCommit = (
        publish: (root: AppDb, effectAuthority?: SessionAuthority) => Promise<void>,
        fallback: () => Promise<void>,
        key?: string,
      ): Promise<void> => {
        if (
          deferRuntimeEffect &&
          receiptTx &&
          collectPostcommitPublication(
            receiptTx,
            key ?? `task-runtime-publication:${String(receiptPublications++).padStart(6, "0")}`,
            publish,
          )
        )
          return Promise.resolve();
        return runRuntimeEffect(fallback);
      };
      const prepareLifecycleAfterCommit = (
        intents: readonly (LifecyclePublicationIntent | null | undefined)[],
      ): boolean => {
        if (
          signal.type !== "AgentSpawned" &&
          signal.type !== "AgentExited" &&
          !(signal.type === "AgentStateChanged" && signal.state.newState === "idle")
        )
          return false;
        const task = signalOwnerLocks?.rows?.task;
        // A goal parent's capture needs a goal-first prefix, not a late parent lock.
        return !!(
          deferRuntimeEffect &&
          receiptTx &&
          task?.goalTaskId === null &&
          prepareRuntimeLifecyclePublication(
            receiptTx,
            task.id,
            intents,
            `runtime-lifecycle:${String(receiptPublications++)}`,
            signalOwnerLocks?.rows,
          )
        );
      };
      const publishLifecycleAfterCommit = (
        intents: readonly (LifecyclePublicationIntent | null | undefined)[],
        effectAuthority?: SessionAuthority,
      ) =>
        prepareLifecycleAfterCommit(intents)
          ? Promise.resolve()
          : publishWithReceiptCommit(
              (root) => publishRuntimeLifecycleIntents(root, intents, effectAuthority),
              () => publishRuntimeLifecycleIntents(getDb(), intents, effectAuthority),
            );
      const publishEventAfterCommit = (inserted: typeof events.$inferSelect) =>
        publishWithReceiptCommit(
          async (root) => {
            await publishInsertedTaskEvent(root, inserted);
          },
          async () => {
            await publishInsertedTaskEvent(getDb(), inserted);
          },
          `task-event:${inserted.id}`,
        );
      /**
       * Collect a status-line row into the receipt's publication group, where
       * it orders among the group's transcript rows by id. False when there is
       * no group to join; the caller then owns the one fallback publisher.
       */
      const collectStatusRowPublication = (wireEvent: typeof events.$inferSelect): boolean =>
        !!(
          deferRuntimeEffect &&
          receiptTx &&
          collectPostcommitPublication(
            receiptTx,
            `task-event:${wireEvent.id}`,
            async (root, auth) => {
              await publishInsertedTaskEventToUi(root, wireEvent, auth);
            },
          )
        );
      const publishProjectionAfterCommit = (
        ...args: Parameters<typeof publishProjection>
      ): Promise<void> => {
        const [transition] = args;
        const wireEvent = "wireEvent" in transition ? transition.wireEvent : undefined;
        if (wireEvent && deferRuntimeEffect && receiptTx && !collectStatusRowPublication(wireEvent))
          return runRuntimeEffect(() => publishProjection(...args));
        if ("status" in transition && prepareLifecycleAfterCommit([transition.publicationIntent]))
          return Promise.resolve();
        return publishWithReceiptCommit(
          (root, publicationAuthority) =>
            publishRuntimeProjectionTransition(transition, publicationAuthority, root),
          () => publishProjection(...args),
        );
      };
      const publishTaskEventAfterCommit = (
        effectDb: ReturnType<typeof getDb>,
        inserted: typeof events.$inferSelect,
        _effectAuthority: SessionAuthority,
      ) => {
        void effectDb;
        return publishEventAfterCommit(inserted);
      };
      const repositorySignalOwnerLocks = async (
        tx: Tx,
        taskId: string,
        repositoryAgentId: number,
      ): Promise<RuntimeSignalOwnerLocks> => {
        if (signalOwnerLocks?.taskId === taskId) return signalOwnerLocks;
        if (receiptTx) {
          throw new Error("repository signal receipt is missing its admitted owner locks");
        }
        return {
          taskId,
          ...(await lockRuntimeRepositoryLifecycleOwners(tx, taskId, repositoryAgentId)),
          taskCard: null,
          replacementStartFailureParentLocks: null,
        };
      };
      const admittedTaskCard = (taskId: string): RuntimeSignalTaskCard | undefined =>
        signalOwnerLocks?.taskId === taskId ? (signalOwnerLocks.taskCard ?? undefined) : undefined;
      const sendRuntimeCommandAfterCommit = (
        effectRuntimeId: Parameters<typeof sendRuntimeCommand>[0],
        command: Parameters<typeof sendRuntimeCommand>[1],
        timeoutMs: Parameters<typeof sendRuntimeCommand>[2],
        effectAuthority: Parameters<typeof sendRuntimeCommand>[3],
        onError?: (error: Error) => void | Promise<void>,
      ) =>
        runRuntimeEffect(async () => {
          await sendRuntimeCommand(effectRuntimeId, command, timeoutMs, effectAuthority);
        }, onError);
      // Post-commit, and deliberately re-reading the row rather than trusting
      // the branch that called it: whether an agent is done with its worktree is
      // durable state (`agentWorkspaceIsRetired`), and a stop being sent is not
      // the same claim.
      const cleanWorkspaceAfterCommit = (effectAgentId: number) =>
        runRuntimeEffect(async () => {
          await cleanWorkspaceIfRetired(getDb(), effectAgentId);
        });
      const teardownPreviewTunnelAfterCommit = (
        effectAgentId: string,
        effectRuntimeId: string,
        executionGeneration: number,
        devServerId: string,
        effectAuthority: SessionAuthority,
      ) =>
        runRuntimeEffect(async () => {
          const preview = await previewCoordinator().state.read(effectAgentId, "dev-server");
          if (!preview) return;
          const tunnel = await effectAuthority.runFenced(getDb(), async (tx) => {
            const [current] = await tx
              .select({ id: agents.id })
              .from(agents)
              .where(
                and(
                  eq(agents.id, Number.parseInt(effectAgentId, 10)),
                  eq(agents.runtimeId, effectRuntimeId),
                  eq(agents.executionGeneration, executionGeneration),
                  eq(agents.devServerId, devServerId),
                  isNull(agents.devServerUrl),
                ),
              )
              .limit(1);
            return current ? preview : undefined;
          });
          if (tunnel !== undefined) {
            await teardownPreviewTunnel(
              effectAgentId,
              effectRuntimeId,
              executionGeneration,
              tunnel,
              effectAuthority,
            );
          }
        });

      if (signal.type === "Handshake") {
        await handleHandshakeSignal(getAdmissionDb(), signal, ctx, span);
        return;
      }

      const runtimeId = ctx.runtimeId;
      if (!runtimeId) {
        recordError(span, new Error("Signal before handshake"));
        ctx.ws.close();
        return;
      }
      const authority = ctx.sessionAuthority;
      if (authority?.runtimeId !== runtimeId || authority.connectionId !== ctx.connectionId) {
        recordError(span, new Error("Post-handshake signal missing exact session authority"));
        return;
      }

      const runSignalFenced = <T>(
        writer: AppDb,
        fn: (tx: AppDbOrTx) => Promise<T>,
      ): Promise<T | undefined> => {
        // The receipt root holds this exact gate through every child savepoint.
        // Root-handle effects still acquire their own authority after commit.
        if (receiptTx && writer === db) return writer.transaction((tx) => fn(tx));
        return authority.runFenced(writer, fn);
      };
      /** No local rollback boundary: any failure abandons the entire receipt. */
      const runAdmittedSignalWriter = <T>(
        fn: (tx: AppDbOrTx) => Promise<T>,
      ): Promise<T | undefined> => (receiptTx ? fn(receiptTx) : authority.runFenced(db, fn));
      const runAdmittedSignalTransaction = <T>(fn: (tx: Tx) => Promise<T>): Promise<T> =>
        receiptTx ? fn(receiptTx) : db.transaction(fn);
      const runOwnerSavepoint = <T>(fn: (tx: Tx) => Promise<T>): Promise<T> =>
        withRuntimeSignalOwnerSavepoint(db, signalOwnerLocks?.rows, fn);
      const assertOwnerSession = async (tx: Tx): Promise<void> => {
        const rows = signalOwnerLocks?.rows;
        const admitted = rows?.admittedSession;
        if (
          rows?.transaction === tx &&
          admitted?.runtimeId === authority.runtimeId &&
          admitted.connectionId === authority.connectionId &&
          admitted.activeConnectionSeq === authority.activeConnectionSeq
        )
          return;
        await authority.assertHeld(tx);
      };
      // Production ingress is Zod-v6 parsed, so every ordered variant has both
      // fields. The runtime check keeps direct legacy unit invocations (which
      // intentionally bypass the wire parser) from masquerading as epoch data.
      const orderedSignal = hasOrderedProjectionStateIdentity(signal) ? signal : null;
      const mutateTaskPresentationInTransaction = async (
        tx: AppDbOrTx,
        envelope: Parameters<typeof mutateRelationalTaskPresentationInTransaction>[1],
        mutationInput: Parameters<typeof mutateRelationalTaskPresentationInTransaction>[2],
        lifecycleOptions: {
          touchUpdatedAt?: boolean;
          /** False when the state report adds no transcript row. */
          presentation?: boolean;
        } = {},
      ): Promise<
        | TaskPresentationMutationResult
        | (LifecycleAppendResult<void> & {
            /**
             * The presentation row this signal also wrote, for the caller to
             * publish after commit for `AgentStateChanged` and exact `AgentExited`.
             * The relational branch has no presentation event.
             */
            wireEvent?: typeof events.$inferSelect;
          })
      > => {
        if (signal.type !== "AgentStateChanged" && signal.type !== "AgentExited") {
          return mutateRelationalTaskPresentationInTransaction(tx, envelope, mutationInput);
        }
        const lifecycleAgentId = Number.parseInt(signal.agentId, 10);
        const payload = agentLifecyclePayloadForSignal(signal, runtimeId);
        if (!Number.isSafeInteger(lifecycleAgentId) || !payload) {
          throw new OrderedStateNotAppliedError("incomplete_lifecycle_identity", lifecycleAgentId);
        }
        const decoded = decodeProjectionMutationInputText(mutationInput);
        if (decoded.effects.length > 0) {
          throw new Error("AgentStateChanged lifecycle projection cannot carry transition effects");
        }
        const processMutation = decoded.ownerMutations.find(
          (mutation) => mutation.ownerKind === "agent" && mutation.ownerId === lifecycleAgentId,
        );
        const exitState =
          processMutation?.ownerKind === "agent" ? processMutation.changes.state : undefined;
        const runtimeObservedAt =
          processMutation?.ownerKind === "agent"
            ? processMutation.changes.runtimeObservedAt
            : undefined;
        const observedPayload =
          (payload.type === "AgentLifecycleStateChanged" ||
            payload.type === "AgentLifecycleExited") &&
          runtimeObservedAt instanceof Date
            ? { ...payload, runtimeObservedAt: runtimeObservedAt.toISOString() }
            : payload;
        const exitPayload =
          observedPayload.type === "AgentLifecycleExited" &&
          (exitState === "unknown" || exitState === "errored")
            ? {
                ...observedPayload,
                state: exitState,
                ...(processMutation?.ownerKind === "agent" && processMutation.expected.state
                  ? { priorState: processMutation.expected.state }
                  : {}),
              }
            : observedPayload;
        // A planned shutdown is not process loss: the exit follow-up reads this
        // to keep the running validation pass for the resumed incarnation.
        const lifecyclePayload =
          exitPayload.type === "AgentLifecycleExited" && isRuntimeSocketDraining(ctx.ws)
            ? { ...exitPayload, runtimeDraining: true as const }
            : exitPayload;
        const lifecycle = await appendRuntimeAgentLifecycleWithMutations(tx as Tx, {
          taskId: envelope.taskId,
          taskCard: admittedTaskCard(envelope.taskId),
          agentId: lifecycleAgentId,
          signalId: ctx.signalId,
          payload: lifecyclePayload,
          ownerMutations: decoded.ownerMutations,
          ...(signal.type === "AgentStateChanged" && signal.rssBytes !== undefined
            ? {
                afterOwnerMutations: async (ownerTx: Tx) => {
                  await storeLifecycleResourceUsage(
                    ownerTx,
                    envelope.taskId,
                    lifecycleAgentId,
                    signal,
                  );
                  return [];
                },
              }
            : {}),
          ...(lifecycleOptions.touchUpdatedAt === false ? { touchUpdatedAt: false } : {}),
        });
        // Presentation events share the lifecycle transaction and signal receipt.
        // State reports carry working activity and its elapsed-time anchor.
        // Exact exits carry the transcript's exit code, signal and reason.
        if (signal.type === "AgentExited" && !lifecycle.applied) return lifecycle;
        if (lifecycleOptions.presentation === false) return lifecycle;
        const wireEvent = await insertAgentSignalEventInTransaction(
          tx,
          signal,
          signal.type,
          envelope.taskId,
          lifecycleAgentId,
        );
        return { ...lifecycle, wireEvent };
      };
      /**
       * Record that an ordered state signal could not be applied, then withhold
       * the ack by throwing so the receipt transaction rolls back. Only the
       * receipt path can withhold anything — outside it there is no receipt row
       * to remove and no frame to redeliver, so the decision record is the
       * whole outcome and the caller simply stops.
       */
      const refuseOrderedAck = (
        id: number,
        taskId: string | null,
        site: string,
        reason: string,
      ): void => {
        logStateDecision({
          subject: "agent",
          subjectId: id,
          decision: "not_applied",
          reason,
          site,
          runtimeId,
          agentId: id,
          taskId,
          signalId: ctx.signalId,
          signalType: signal.type,
          streamEpoch: orderedSignal?.streamEpoch ?? null,
          stateSequence: orderedSignal?.stateSequence ?? null,
        });
        if (receiptTx !== undefined) throw new OrderedStateNotAppliedError(reason, id);
      };
      /**
       * Record a signal refused before any handler ran.
       *
       * This prologue sits upstream of every instrumented apply path, and its
       * caller completes the receipt and acks regardless of what happens here.
       * A refusal that returns without a record is therefore indistinguishable
       * from a signal that applied cleanly — same completed receipt, same ack,
       * same advanced cursor, no event either way. Every `return` below owes one
       * of these.
       */
      const dropAtExecutionFence = (
        reason: string,
        scopedAgentId: number | null,
        detail?: StateDecisionDetail,
      ): void => {
        logStateDecision({
          subject: scopedAgentId === null ? "runtime" : "agent",
          subjectId: scopedAgentId ?? runtimeId,
          decision: "obsolete",
          reason,
          site: "signals.execution-fence",
          runtimeId,
          agentId: scopedAgentId,
          signalId: ctx.signalId,
          signalType: signal.type,
          streamEpoch: orderedSignal?.streamEpoch ?? null,
          stateSequence: orderedSignal?.stateSequence ?? null,
          executionGeneration: "executionGeneration" in signal ? signal.executionGeneration : null,
          spawnIncarnationId: "spawnIncarnationId" in signal ? signal.spawnIncarnationId : null,
          turnEpoch: "turnEpoch" in signal ? signal.turnEpoch : null,
          ...(detail === undefined ? {} : { detail }),
        });
      };
      const journalObsoleteRuntimeAgentFact = async (reason: string): Promise<void> => {
        if (
          signal.type !== "AgentSpawned" &&
          signal.type !== "SpawnFailed" &&
          signal.type !== "AgentStateChanged" &&
          signal.type !== "AgentExited" &&
          signal.type !== "AgentInactivityObserved" &&
          signal.type !== "WorktreeChanged" &&
          signal.type !== "CommitDetected"
        ) {
          return;
        }
        const payload = agentLifecyclePayloadForSignal(signal, runtimeId);
        if (!payload) return;
        const [subject] = await db
          .select({ taskId: agents.taskId })
          .from(agents)
          .where(eq(agents.id, payload.agentId))
          .limit(1);
        if (!subject) return;
        const { lifecycle, resumeEvent } = await runAdmittedSignalTransaction(async (tx) => {
          await authority.assertHeld(tx);
          const lifecycle = await appendRuntimeAgentLifecycle(tx, {
            taskId: subject.taskId,
            taskCard: admittedTaskCard(subject.taskId),
            agentId: payload.agentId,
            signalId: ctx.signalId,
            payload,
            obsoleteReason: reason,
            agentAlreadyLocked:
              signalOwnerLocks?.taskId === subject.taskId &&
              signalOwnerLocks.agentIds.includes(payload.agentId),
          });
          if (payload.type === "AgentLifecycleExited")
            await settleRuntimeStopsFromExit(tx, lifecycle.event);
          let idleRestSettled = false;
          let resumeEvent: typeof events.$inferSelect | undefined;
          if (payload.type === "AgentLifecycleExited" && reason === "sequence_superseded") {
            const [owner] = await tx
              .select()
              .from(agents)
              .where(eq(agents.id, payload.agentId))
              .limit(1);
            if (
              owner?.state === "unknown" &&
              owner.pid === null &&
              isReversibleIdleRest(owner) &&
              owner.runtimeId === payload.runtimeId &&
              owner.executionGeneration === payload.executionGeneration &&
              owner.turnIncarnationId === payload.spawnIncarnationId
            ) {
              idleRestSettled = await settleIdleRestStopFromExit(tx, owner);
              if (idleRestSettled)
                resumeEvent = (await recoverIdleRestInterruptedTurn(tx, owner))?.event;
            }
          }
          if (idleRestSettled) await requestDispatch(tx, runtimeId);
          return { lifecycle, idleRestSettled, resumeEvent };
        });
        await publishLifecycleAfterCommit([lifecycle.publicationIntent], authority);
        if (resumeEvent) await publishEventAfterCommit(resumeEvent);
      };
      const confirmSupersededTargetCheckout = async (reason: string) => {
        if (
          reason !== "sequence_superseded" ||
          signal.type !== "AgentSpawned" ||
          signal.spawnIncarnationId === undefined
        )
          return;
        const agentId = Number(signal.agentId);
        if (!Number.isSafeInteger(agentId)) return;
        const [owner] = signalOwnerLocks
          ? [{ taskId: signalOwnerLocks.taskId }]
          : await db
              .select({ taskId: agents.taskId })
              .from(agents)
              .where(
                and(
                  eq(agents.id, agentId),
                  eq(agents.runtimeId, runtimeId),
                  eq(agents.executionGeneration, signal.executionGeneration ?? 0),
                  eq(agents.turnIncarnationId, signal.spawnIncarnationId),
                ),
              )
              .limit(1);
        if (!owner) return;
        const boundary = productionTaskEntityMutationBoundary(getDb());
        const committed = await runSignalFenced(db, (writer) =>
          boundary.mutateInTransaction(writer as Tx, owner.taskId, async (ownerTx) => {
            // The reconnect snapshot can project the successor before its
            // queued install receipt. Settle only this exact handoff.
            const generation = signal.executionGeneration ?? 0;
            const installed =
              signal.worktreePath && signal.spawnIncarnationId
                ? await ownerTx
                    .update(agents)
                    .set({ executionRepo: sql`${agents.executionRepo} - 'legacyPark'` })
                    .where(
                      and(
                        eq(agents.taskId, owner.taskId),
                        eq(agents.id, agentId),
                        eq(agents.runtimeId, runtimeId),
                        eq(agents.executionGeneration, generation),
                        eq(agents.turnIncarnationId, signal.spawnIncarnationId),
                        eq(agents.worktreePath, signal.worktreePath),
                        sql`${agents.executionRepo}->'legacyPark'->>'runtimeId'=${runtimeId}`,
                        sql`${agents.executionRepo}->'legacyPark'->>'worktreePath'=${signal.worktreePath}`,
                        sql`coalesce(${agents.executionRepo}->'legacyPark'->>'wakeGeneration',${agents.executionRepo}->'legacyPark'->>'executionGeneration')=${String(generation)}`,
                      ),
                    )
                    .returning({ id: agents.id })
                : [];
            const changed =
              signal.checkedOutHeadSha !== undefined &&
              (await confirmCodeTargetCheckoutInTransaction(
                ownerTx,
                owner.taskId,
                runtimeId,
                signal,
                false,
              ));
            return {
              value: undefined,
              sources: installed.length
                ? changed
                  ? ["agents", "tasks"]
                  : ["agents"]
                : changed
                  ? ["tasks"]
                  : [],
            };
          }),
        );
        if (committed)
          await runRuntimeEffect(async () => {
            await boundary.settle(Promise.resolve(committed), [owner.taskId]);
          });
      };
      // A stream barrier supersedes lifecycle state, not the verdict of an
      // earlier attempt which no longer appears in the snapshot.
      if (
        receiptTx &&
        runtimeId &&
        (!streamObsoleteReason || streamObsoleteReason === "sequence_superseded") &&
        (signal.type === "AgentStateChanged" || signal.type === "InputDeliveryDropped") &&
        signal.spawnIncarnationId
      ) {
        const ids =
          signal.type === "InputDeliveryDropped"
            ? signal.deliveryAttemptIds
            : signal.startedDeliveryId
              ? [signal.startedDeliveryId]
              : [];
        for (const attemptId of ids)
          await settleTransportReceipt(receiptTx, {
            attemptId,
            agentId: Number(signal.agentId),
            runtimeId,
            executionGeneration: signal.executionGeneration ?? 0,
            incarnation: signal.spawnIncarnationId,
            verdict: signal.type === "InputDeliveryDropped" ? "dropped" : "started",
          });
      }
      if (streamObsoleteReason) {
        await confirmSupersededTargetCheckout(streamObsoleteReason);
        await journalObsoleteRuntimeAgentFact(streamObsoleteReason);
        return;
      }
      let orderedSignalUsesAtomicCommit = receiptTx !== undefined && orderedSignal !== null;
      if (orderedSignal && receiptTx === undefined) {
        const streamAdmission = await inspectOrderedStateSignal(db, authority, orderedSignal);
        if (
          !streamAdmission.accepted &&
          !repositoryFactSurvivesSupersession(signal, streamAdmission.reason)
        ) {
          dropAtExecutionFence(streamAdmission.reason, null, { gate: "stream_admission" });
          await confirmSupersededTargetCheckout(streamAdmission.reason);
          await journalObsoleteRuntimeAgentFact(streamAdmission.reason);
          return;
        }
      }

      // A broadcast receiver can drain old supervisor emissions after a reset
      // has installed a replacement under the same agent id. Fence every
      // per-execution signal before it can persist an event, mutate the row,
      // resolve a waiter, or dispatch a runtime command. Missing generations
      // are the legacy generation 0.
      //
      // The contract: a signal whose generation does not match the row never
      // supplies DATA to that row, but it is admitted as LIVENESS EVIDENCE —
      // proof that a process exists at the generation it names. See the
      // invalidation carve-out on the reject path below for the one place that
      // distinction currently buys anything.
      const executionIdentity = RUNTIME_SIGNAL_EXECUTION_IDENTITY[signal.type];
      if (
        (executionIdentity === "process" ||
          executionIdentity === "turn" ||
          executionIdentity === "session_scoped") &&
        "agentId" in signal
      ) {
        const scoped = signal as RuntimeSignal & {
          agentId: string;
          executionGeneration?: number;
          spawnIncarnationId?: string;
          turnEpoch?: number;
        };
        const scopedAgentId = Number.parseInt(scoped.agentId, 10);
        if (Number.isNaN(scopedAgentId)) {
          dropAtExecutionFence("agent_id_unparsable", null, { agent_id: scoped.agentId });
          return;
        }
        const generation = scoped.executionGeneration ?? 0;
        if (generation > 0 && scoped.spawnIncarnationId === undefined) {
          refuseOrderedAck(
            scopedAgentId,
            null,
            "signals.execution-fence",
            "spawn_incarnation_absent",
          );
          return;
        }
        const admittedAgent = signalOwnerLocks?.rows?.agent;
        const owned =
          admittedAgent?.id === scopedAgentId
            ? [
                {
                  id: admittedAgent.id,
                  spawnIncarnationId: admittedAgent.turnIncarnationId,
                  turnEpoch: admittedAgent.turnEpoch,
                },
              ]
            : await db
                .select({
                  id: agents.id,
                  spawnIncarnationId: agents.turnIncarnationId,
                  turnEpoch: agents.turnEpoch,
                })
                .from(agents)
                .where(
                  and(
                    eq(agents.id, scopedAgentId),
                    eq(agents.runtimeId, runtimeId),
                    eq(agents.executionGeneration, generation),
                  ),
                )
                .limit(1);
        if (
          scoped.spawnIncarnationId !== undefined &&
          (signal.type === "AgentSpawned" ||
            signal.type === "AgentStateChanged" ||
            signal.type === "AgentExited" ||
            (signal.type === "SpawnFailed" && !signal.error.includes("agent already exists"))) &&
          (owned.length === 0 || owned[0]?.spawnIncarnationId !== scoped.spawnIncarnationId)
        ) {
          const oldStop = await findTaskPauseStop(db, {
            agentId: scopedAgentId,
            runtimeId,
            executionGeneration: generation,
            spawnIncarnationId: scoped.spawnIncarnationId,
          });
          if (oldStop) {
            await runAdmittedSignalTransaction(async (tx) => {
              await lockLifecycleTaskPrefix(tx, oldStop.taskId);
              await tx
                .select({ id: agents.id })
                .from(agents)
                .where(eq(agents.id, scopedAgentId))
                .for("update");
              if (signal.type === "AgentSpawned" || signal.type === "AgentStateChanged") {
                await rearmObservedTaskPauseStop(tx, oldStop);
                await requestDispatch(tx, runtimeId);
              } else {
                await settleTaskPauseStopEvidence(tx, oldStop, {
                  kind: signal.type === "AgentExited" ? "exited" : "stopped",
                  id: ctx.signalId,
                });
              }
            });
            await journalObsoleteRuntimeAgentFact(
              signal.type === "AgentSpawned" || signal.type === "AgentStateChanged"
                ? "task_pause_predecessor_observed"
                : "task_pause_predecessor_terminal",
            );
            return;
          }
        }
        if (owned.length === 0) {
          // Off-generation, so it supplies no data. It is still evidence that a
          // process for this id is alive on this runtime at the generation it
          // names — and on a row bearing the durable repository-invalidation
          // marker, that is enough to re-assert the fence and retry teardown.
          //
          // The durable write is a pure function of the row (refire CASes on
          // the row's OWN generation and its own marker), so nothing from this
          // signal reaches the row and a row that has since recovered fails
          // both predicates. Only the teardown commands take the signal's
          // generation, because that is the incarnation proven alive.
          //
          // Strictly older only: a report from a generation the row has not
          // reached is not evidence about anything we may stop.
          if (signal.type === "AgentStateChanged") {
            const [stale] = await db
              .select()
              .from(agents)
              .where(and(eq(agents.id, scopedAgentId), eq(agents.runtimeId, runtimeId)))
              .limit(1);
            if (
              stale?.errorType === EXECUTION_REPO_INVALIDATED &&
              stale.executionGeneration > generation
            ) {
              await refireExecutionInvalidationFence(
                db,
                stale,
                stale.worktreePath,
                generation,
                authority,
                deferRuntimeEffect,
              );
            }
          }
          // Unconditional: falling through would only be rejected a second time
          // by the case-local generation fence in `AgentStateChanged`.
          dropAtExecutionFence("execution_generation_mismatch", scopedAgentId, {
            signal_generation: generation,
          });
          await journalObsoleteRuntimeAgentFact("execution_generation_mismatch");
          return;
        }
        const enforceIncarnation = executionIdentity !== "session_scoped";
        if (enforceIncarnation) {
          const current = owned[0];
          if (current === undefined) {
            dropAtExecutionFence("owner_row_absent", scopedAgentId);
            return;
          }
          if (scoped.spawnIncarnationId === undefined) {
            dropAtExecutionFence("spawn_incarnation_absent", scopedAgentId, {
              row_incarnation: current.spawnIncarnationId,
            });
            await journalObsoleteRuntimeAgentFact("spawn_incarnation_absent");
            return;
          }
          if (current.spawnIncarnationId !== scoped.spawnIncarnationId) {
            dropAtExecutionFence("stale_incarnation", scopedAgentId, {
              row_incarnation: current.spawnIncarnationId,
              signal_incarnation: scoped.spawnIncarnationId,
            });
            await journalObsoleteRuntimeAgentFact("stale_incarnation");
            return;
          }
          const enforceTurn = executionIdentity === "turn";
          if (enforceTurn) {
            if (scoped.turnEpoch === undefined) {
              dropAtExecutionFence("turn_epoch_absent", scopedAgentId, {
                row_turn_epoch: current.turnEpoch,
              });
              await journalObsoleteRuntimeAgentFact("turn_epoch_absent");
              return;
            }
            // The comparison is `<`, NOT `!==`. Only an OLDER turn is stale,
            // which is the rule the handler's own check already applies.
            // Rejecting a NEWER one deadlocks the row: `agents.turn_epoch` is
            // advanced downstream of this fence, in the `AgentStateChanged`
            // case, so a signal refused here for naming a turn the row has not
            // reached is also the only thing that could have taught it that
            // turn. The runtime opens turn 1 on its first `SendInput`
            // (`activate_turn_epoch`); under `!==` every turn-scoped signal for
            // that agent — `AgentStateChanged`, `AgentMessage`, `InputSent` —
            // is refused from then on, forever, while process-scoped signals
            // like `TokenUsage` keep flowing and make the agent look alive.
            //
            // This has now shipped broken twice: fixed in 8abb44a4c, silently
            // restored to `!==` by the squashed rewrite in 9e5de774f, and
            // redeployed as app build 2630 — which pinned coordinators at
            // `working` with a frozen UI status and swallowed user answers to
            // `ask_user`, because input delivery requires `state === 'idle'`.
            // Do not "simplify" this back to an equality check.
            if (scoped.turnEpoch < current.turnEpoch) {
              dropAtExecutionFence("stale_turn_epoch", scopedAgentId, {
                row_turn_epoch: current.turnEpoch,
                signal_turn_epoch: scoped.turnEpoch,
              });
              await journalObsoleteRuntimeAgentFact("stale_turn_epoch");
              return;
            }
          }
        }
      }

      switch (signal.type) {
        case "ExternalMcpCall": {
          acknowledgeRuntimeSignalAtCommit();
          const inserted = await ingestExternalMcpCall(
            db,
            runtimeId,
            signal,
            signalOwnerLocks?.rows?.task.id,
          );
          if (inserted) await publishTaskEventAfterCommit(db, inserted, authority);
          break;
        }
        case "McpStdioExited": {
          acknowledgeRuntimeSignalAtCommit();
          const inserted = await ingestMcpStdioExited(
            db,
            runtimeId,
            signal,
            signalOwnerLocks?.rows?.task.id,
          );
          if (inserted) await publishTaskEventAfterCommit(db, inserted, authority);
          break;
        }
        case "McpCredentialsStale":
          await runRuntimeEffect(() => handleMcpCredentialsStale(getDb(), runtimeId, signal));
          break;
        case "AdapterCatalogUpdated": {
          await storeRuntimeAdapterCatalog(db, runtimeId, signal.adapters);
          await runRuntimeEffect(() => publishForRuntime(getDb(), runtimeId));
          break;
        }
        case "RepoFetchDue":
        case "SpawnProgress":
          // Ephemeral telemetry is admitted and relayed by the receipt-free entry path.
          break;
        case "AgentSpawned": {
          const agentId = Number.parseInt(signal.agentId, 10);
          if (!Number.isNaN(agentId)) {
            const generation = signal.executionGeneration ?? 0;
            const [current] = signalOwnerLocks?.rows
              ? [signalOwnerLocks.rows.agent]
              : await db
                  .select()
                  .from(agents)
                  .where(
                    and(
                      eq(agents.id, agentId),
                      eq(agents.runtimeId, runtimeId),
                      eq(agents.executionGeneration, generation),
                    ),
                  )
                  .limit(1);
            if (
              current &&
              (signal.spawnIncarnationId === undefined ||
                current.turnIncarnationId === signal.spawnIncarnationId)
            ) {
              const parked =
                current.executionRepo?.kind === "git" && current.executionRepo.legacyPark
                  ? current.executionRepo
                  : null;
              const installed = parked ? { ...parked } : null;
              if (installed?.legacyPark) {
                const park = installed.legacyPark;
                if (
                  !signal.spawnIncarnationId ||
                  park.runtimeId !== runtimeId ||
                  (park.wakeGeneration ?? park.executionGeneration) !== generation ||
                  park.worktreePath !== signal.worktreePath ||
                  current.worktreePath !== park.worktreePath
                ) {
                  dropAtExecutionFence("execution_generation_mismatch", agentId);
                  await journalObsoleteRuntimeAgentFact("execution_generation_mismatch");
                  return;
                }
                delete installed.legacyPark;
              }
              const processIdentity = runtimeLifecyclePayloadIdentity({
                agentId,
                runtimeId,
                executionGeneration: generation,
                spawnIncarnationId: signal.spawnIncarnationId,
              });
              if (!processIdentity) {
                refuseOrderedAck(
                  agentId,
                  current.taskId,
                  "signals.agent-spawned",
                  "spawn_incarnation_absent",
                );
                break;
              }
              let committed:
                | {
                    lifecycle: LifecycleAppendResult<void>;
                    pauseOwned: boolean;
                    heldInputIds: string[];
                  }
                | undefined;
              let spawnNotApplied: string | undefined;
              for (let attempt = 0; attempt < ORDERED_STATE_ATTEMPTS; attempt += 1) {
                try {
                  committed = await runOwnerSavepoint(async (tx) => {
                    await assertOwnerSession(tx);
                    const lifecycle = await appendRuntimeAgentLifecycleWithMutations(tx, {
                      taskId: current.taskId,
                      taskCard: admittedTaskCard(current.taskId),
                      agentId,
                      signalId: ctx.signalId,
                      payload: {
                        type: "AgentLifecycleSpawned",
                        ...processIdentity,
                        pid: signal.pid,
                        turnEpoch: signal.turnEpoch ?? current.turnEpoch,
                      },
                      afterOwnerMutations: async (ownerTx) => {
                        const heldTask = signalOwnerLocks?.rows;
                        if (
                          heldTask?.usable &&
                          heldTask.task.id === current.taskId &&
                          heldTask.task.codeTarget === null
                        )
                          return [];
                        return (await confirmCodeTargetCheckoutInTransaction(
                          ownerTx,
                          current.taskId,
                          runtimeId,
                          signal,
                          true,
                        ))
                          ? ["tasks"]
                          : [];
                      },
                      ownerMutations: [
                        {
                          ownerKind: "agent",
                          ownerId: agentId,
                          expected: {
                            runtimeId: current.runtimeId,
                            executionGeneration: current.executionGeneration,
                            pid: current.pid,
                            worktreePath: current.worktreePath,
                            turnIncarnationId: current.turnIncarnationId,
                            turnEpoch: current.turnEpoch,
                            lastSpawnAt: current.lastSpawnAt,
                            ...(parked ? { executionRepo: parked } : {}),
                          },
                          changes: {
                            ...(installed ? { executionRepo: installed } : {}),
                            runtimeId: current.runtimeId,
                            executionGeneration: current.executionGeneration,
                            pid: signal.pid,
                            worktreePath: signal.worktreePath ?? "",
                            turnIncarnationId:
                              signal.spawnIncarnationId ?? current.turnIncarnationId,
                            turnEpoch: signal.turnEpoch ?? current.turnEpoch,
                          },
                        },
                      ],
                    });
                    if (signal.spawnIncarnationId !== undefined) {
                      await settleRuntimeSpawnEffectsFromEvidence(
                        tx,
                        {
                          runtimeId,
                          agentId,
                          executionGeneration: generation,
                          spawnIncarnationId: signal.spawnIncarnationId,
                        },
                        signalOwnerLocks?.rows,
                      );
                    }
                    const exactIdentity =
                      signal.spawnIncarnationId === undefined
                        ? null
                        : {
                            agentId,
                            runtimeId,
                            executionGeneration: generation,
                            spawnIncarnationId: signal.spawnIncarnationId,
                          };
                    const pauseStop = exactIdentity
                      ? await findTaskPauseStop(tx, exactIdentity)
                      : undefined;
                    const pauseOwned =
                      pauseStop !== undefined ||
                      (await readTaskExecutionPaused(tx, { taskId: current.taskId, agentId }));
                    if (pauseStop) await rearmObservedTaskPauseStop(tx, pauseStop);
                    if (!pauseOwned && exactIdentity)
                      await settleObservedTaskResumeLaunch(tx, exactIdentity);
                    const heldInputIds =
                      !pauseOwned && exactIdentity
                        ? await runtimeInputsAwaitingProcess(tx, exactIdentity)
                        : [];
                    return { lifecycle, pauseOwned, heldInputIds };
                  });
                  break;
                } catch (error) {
                  if (!(error instanceof TaskOwnerMutationConflictError)) throw error;
                  if (signalOwnerLocks?.rows) signalOwnerLocks.rows.usable = false;
                  if (attempt === ORDERED_STATE_ATTEMPTS - 1) {
                    spawnNotApplied = "owner_cas_conflict";
                  }
                }
              }
              if (spawnNotApplied !== undefined) {
                refuseOrderedAck(agentId, current.taskId, "signals.agent-spawned", spawnNotApplied);
                break;
              }
              if (committed) {
                const spawnIncarnationId = signal.spawnIncarnationId ?? current.turnIncarnationId;
                if (spawnIncarnationId && !committed.pauseOwned)
                  await runRuntimeEffect(() =>
                    queueAgentMcpConfig(getDb(), agentId, {
                      runtimeId,
                      executionGeneration: generation,
                      spawnIncarnationId,
                    }),
                  );
                await publishLifecycleAfterCommit(
                  [committed.lifecycle.publicationIntent],
                  authority,
                );
                // Input waits for this commit: the row now names the live
                // process, so anything the process does with it is authoritative.
                if (!committed.pauseOwned)
                  await runRuntimeEffect(
                    async () => {
                      await dispatchPendingInputsForAgent(getDb(), agentId, { authority });
                      await releaseRuntimeInputsAwaitingProcess(getDb(), committed.heldInputIds);
                    },
                    (error) => {
                      // Idle and sweep drains retry; a committed spawn must not fail its frame.
                      console.warn(
                        `[signals] post-spawn input drain agent ${String(agentId)}:`,
                        error,
                      );
                    },
                  );
              }
            }
          }
          break;
        }
        case "SpawnFailed": {
          const agentId = Number.parseInt(signal.agentId, 10);
          // "agent already exists" means a process for this agent is still running on
          // the runtime — the spawn was a redundant duplicate, NOT a failure of the
          // live agent. Clobbering the row to errored/pid:null here orphans that
          // running process (the user's "agent exists error and couldn't do anything"
          // symptom). Treat it as benign: keep the row intact and let the live
          // process's real state continue to arrive via AgentStateChanged. The
          // respawnAgent live-process guard prevents this duplicate at the source;
          // this is defense-in-depth for any path that races it.
          // Anchored to the runtime's exact RuntimeError::AgentExists format
          // ("agent already exists: {id}") so unrelated failures whose message
          // happens to contain "already exists" (e.g. a future git/worktree error)
          // still clobber the row to errored as before.
          const alreadyExists = signal.error.includes("agent already exists");
          const generation = signal.executionGeneration ?? 0;
          if (
            !alreadyExists &&
            Number.isSafeInteger(agentId) &&
            signal.spawnIncarnationId !== undefined
          ) {
            const pauseFailure = await runOwnerSavepoint(async (tx) => {
              await assertOwnerSession(tx);
              const [scope] = await tx
                .select({ taskId: agents.taskId })
                .from(agents)
                .where(eq(agents.id, agentId));
              if (!scope) return null;
              await lockLifecycleTaskPrefix(tx, scope.taskId);
              const [owner] = await tx
                .select()
                .from(agents)
                .where(eq(agents.id, agentId))
                .for("update");
              if (
                !owner ||
                owner.runtimeId !== runtimeId ||
                owner.executionGeneration !== generation ||
                owner.turnIncarnationId !== signal.spawnIncarnationId
              )
                return null;
              const stop = await findTaskPauseStop(tx, {
                agentId,
                runtimeId,
                executionGeneration: generation,
                spawnIncarnationId: signal.spawnIncarnationId,
              });
              if (!stop && !(await readTaskExecutionPaused(tx, { taskId: owner.taskId, agentId })))
                return null;
              const payload = agentLifecyclePayloadForSignal(signal, runtimeId);
              if (!payload) return null;
              const lifecycle = await appendRuntimeAgentLifecycle(tx, {
                taskId: owner.taskId,
                taskCard: admittedTaskCard(owner.taskId),
                agentId,
                signalId: ctx.signalId,
                payload,
                agentAlreadyLocked: true,
              });
              const start = await lockOpenRuntimeStartEffect(tx, {
                taskId: owner.taskId,
                agentId,
                runtimeId,
                executionGeneration: generation,
                spawnIncarnationId: signal.spawnIncarnationId,
              });
              if (start) await killFailedRuntimeStartEffect(tx, start, signal.error);
              if (stop)
                await settleTaskPauseStopEvidence(tx, stop, {
                  kind: "stopped",
                  id: lifecycle.event.id,
                });
              else await unclaimPendingInputsForIncarnation(tx, agentId, signal.spawnIncarnationId);
              return lifecycle;
            });
            if (pauseFailure) {
              await publishLifecycleAfterCommit([pauseFailure.publicationIntent], authority);
              break;
            }
          }
          let ownsGeneration = false;
          let ownedTaskId: string | null = null;
          let spawnFailedLifecycle:
            | Awaited<ReturnType<typeof appendRuntimeAgentLifecycle>>
            | undefined;
          let spawnFailedWireEvent: typeof events.$inferSelect | undefined;
          let intentionallyStoppedOwner = false;
          let transientRetryArmed = false;
          let codeTargetSpawnRefusal = false;
          let supersededForkAttemptId: string | undefined;
          let killedStartEffect: TaskEffectRow | undefined;
          let unexpectedProcessLoss:
            | {
                taskId: string;
                terminalEvidence: NonNullable<ReturnType<typeof processTerminalEvidence>>;
              }
            | undefined;
          if (!Number.isNaN(agentId) && !alreadyExists) {
            const [current] = await db
              .select()
              .from(agents)
              .where(
                and(
                  eq(agents.id, agentId),
                  eq(agents.runtimeId, runtimeId),
                  eq(agents.executionGeneration, generation),
                ),
              )
              .limit(1);
            if (current) {
              const processIdentity = runtimeLifecyclePayloadIdentity({
                agentId,
                runtimeId,
                executionGeneration: generation,
                spawnIncarnationId: signal.spawnIncarnationId,
              });
              if (!processIdentity) {
                refuseOrderedAck(
                  agentId,
                  current.taskId,
                  "signals.spawn-failed",
                  "spawn_incarnation_absent",
                );
                break;
              }
              ownedTaskId = current.taskId;
              // Every use below is behind `sameIncarnation`, which needs a real id.
              const failedIncarnation = processIdentity.spawnIncarnationId ?? "";
              const sameIncarnation =
                processIdentity.spawnIncarnationId !== null &&
                current.turnIncarnationId === failedIncarnation;
              // A legacy signal without an incarnation is obsolete for an
              // `unknown` row or a row with stop markers.
              const legacyObsoleteOwner =
                current.state === "unknown" ||
                current.intentionalStopAt !== null ||
                current.stopReason !== null;
              const transient = signal.errorClass === "transient";
              // Terminal runtime shutdown cancelled the spawn before it launched.
              // The retry is due at once and charges no budget; dispatch waits
              // for the next instance's ready snapshot.
              const shutdownCancelled = signal.errorClass === "shutdown_cancelled";
              let owner = current;
              for (let attempt = 0; attempt < ORDERED_STATE_ATTEMPTS; attempt += 1) {
                try {
                  // Unlocked read for the decision only. The transaction locks
                  // the effect after the task and agent and rechecks it.
                  const startEffect = sameIncarnation
                    ? await readOpenRuntimeStartEffect(db, {
                        taskId: owner.taskId,
                        runtimeId,
                        agentId,
                        executionGeneration: generation,
                        spawnIncarnationId: failedIncarnation,
                      })
                    : undefined;
                  // A legacy signal without an incarnation keeps the old rule.
                  const obsoleteReason =
                    processIdentity.spawnIncarnationId === null
                      ? legacyObsoleteOwner
                        ? "intentional stop already owns the process"
                        : null
                      : !sameIncarnation
                        ? "spawn failure belongs to a superseded process incarnation"
                        : owner.intentionalStopAt !== null && isFinalDeliberateStop(owner)
                          ? "intentional stop already owns the process"
                          : (owner.intentionalStopAt !== null || owner.stopReason !== null) &&
                              startEffect === undefined
                            ? "intentional stop already owns the process"
                            : null;
                  const credentialWitness =
                    obsoleteReason === null &&
                    sameIncarnation &&
                    signal.errorClass === "auth_rejected" &&
                    startEffect !== undefined &&
                    (startEffect.state === "leased" || startEffect.state === "ambiguous") &&
                    startEffect.attemptState === "dispatched"
                      ? await expiredSpawnWitness(db, {
                          agentId,
                          runtimeId,
                          generation,
                          incarnation: failedIncarnation,
                          failedRepoUrl: signal.failedRepoUrl,
                        })
                      : undefined;
                  const forkCredentialAttempt =
                    obsoleteReason === null &&
                    sameIncarnation &&
                    signal.errorClass === "auth_rejected" &&
                    startEffect === undefined &&
                    owner.agentConfig.type === "claude"
                      ? await expiredForkAttempt(db, {
                          agentId,
                          runtimeId,
                          generation,
                          incarnation: failedIncarnation,
                          failedRepoUrl: signal.failedRepoUrl,
                        })
                      : undefined;
                  const credentialRetry =
                    credentialWitness !== undefined || forkCredentialAttempt !== undefined;
                  const firstStartRetries =
                    startEffect === undefined ? null : firstStartTransientRetries(startEffect);
                  const firstStartRetry =
                    obsoleteReason === null &&
                    startEffect !== undefined &&
                    firstStartRetries !== null &&
                    (shutdownCancelled ||
                      (transient && firstStartRetries < FIRST_START_TRANSIENT_RETRY_LIMIT)) &&
                    (startEffect.state === "leased" || startEffect.state === "ambiguous") &&
                    startEffect.attemptState === "dispatched";
                  const parkRetry =
                    obsoleteReason === null &&
                    firstStartRetries === null &&
                    (shutdownCancelled ||
                      (transient && owner.restartAttempts < TRANSIENT_SPAWN_PARK_MAX));
                  const targetRefusal =
                    startEffect !== undefined &&
                    typeof startEffect.payload === "object" &&
                    startEffect.payload !== null &&
                    "codeTargetLaunch" in startEffect.payload &&
                    (signal.errorClass === "remote_head_moved" ||
                      signal.errorClass === "permanent");
                  const needsUserRecovery =
                    !firstStartRetry &&
                    !parkRetry &&
                    !credentialRetry &&
                    (await reservedValidationAfterSpawnFailure(db, {
                      taskId: owner.taskId,
                      agentId,
                      executionGeneration: generation,
                      runtimeId,
                    })) === null;
                  const lockedOwner = owner;
                  const committed = await db.transaction(async (tx) => {
                    await authority.assertHeld(tx);
                    const now = new Date();
                    // Decided before the event is appended so the stored
                    // SpawnFailed carries the exact instant the retry is due.
                    const allowsRetry = await runtimeOwnerAllowsRetry(
                      tx,
                      lockedOwner.taskId,
                      signalOwnerLocks?.rows,
                    );
                    const park =
                      allowsRetry && parkRetry
                        ? shutdownCancelled
                          ? shutdownCancelledRetryPark(now)
                          : spawnFailureRetryPark(lockedOwner, now)
                        : undefined;
                    const firstStartAvailableAt =
                      allowsRetry && firstStartRetry
                        ? shutdownCancelled
                          ? now
                          : firstStartRetryAvailableAt(firstStartRetries + 1, now)
                        : undefined;
                    const retryAt = shutdownCancelled
                      ? undefined
                      : (firstStartAvailableAt ?? park?.retryNotBefore);
                    const payload = {
                      type: "AgentLifecycleSpawnFailed" as const,
                      ...processIdentity,
                      error: signal.error,
                    };
                    const lifecycle =
                      obsoleteReason !== null
                        ? await appendRuntimeAgentLifecycle(tx, {
                            taskId: lockedOwner.taskId,
                            taskCard: admittedTaskCard(lockedOwner.taskId),
                            agentId,
                            signalId: ctx.signalId,
                            payload,
                            obsoleteReason,
                          })
                        : await appendRuntimeAgentLifecycleWithMutations(tx, {
                            taskId: lockedOwner.taskId,
                            taskCard: admittedTaskCard(lockedOwner.taskId),
                            agentId,
                            signalId: ctx.signalId,
                            payload,
                            ownerMutations: [
                              {
                                ownerKind: "agent",
                                ownerId: agentId,
                                expected: {
                                  runtimeId: lockedOwner.runtimeId,
                                  executionGeneration: lockedOwner.executionGeneration,
                                  state: lockedOwner.state,
                                  pid: lockedOwner.pid,
                                  stoppedAt: lockedOwner.stoppedAt,
                                  runningMs: lockedOwner.runningMs,
                                  runningSince: lockedOwner.runningSince,
                                  restartAttempts: lockedOwner.restartAttempts,
                                  ...(needsUserRecovery
                                    ? {
                                        errorType: lockedOwner.errorType,
                                        retryNotBefore: lockedOwner.retryNotBefore,
                                        retryReason: lockedOwner.retryReason,
                                      }
                                    : {}),
                                },
                                changes: {
                                  runtimeId: lockedOwner.runtimeId,
                                  executionGeneration: lockedOwner.executionGeneration,
                                  state: "errored",
                                  pid: null,
                                  ...projectedRuntimeAgentTiming(lockedOwner, "errored", now),
                                  ...(allowsRetry ? park : CLEARED_RETRY_MARKER),
                                  // Queued assignments retain their delivery rows while a
                                  // terminal spawn failure waits for explicit user recovery.
                                  ...(allowsRetry && needsUserRecovery
                                    ? {
                                        errorType: targetRefusal
                                          ? "code_target_spawn_refused"
                                          : "spawn_failed",
                                        ...CLEARED_RETRY_MARKER,
                                      }
                                    : {}),
                                },
                              },
                            ],
                          });
                    const wireEvent = lifecycle.applied
                      ? await insertAgentSignalEventInTransaction(
                          tx,
                          signal,
                          "SpawnFailed",
                          lockedOwner.taskId,
                          agentId,
                          retryAt,
                        )
                      : undefined;
                    const settlement = {
                      lifecycle,
                      wireEvent,
                      closed: !allowsRetry,
                      retryArmed: allowsRetry && (firstStartRetry || parkRetry || credentialRetry),
                      forkAttemptId: allowsRetry ? forkCredentialAttempt?.attemptId : undefined,
                    };
                    if (!sameIncarnation) return { ...settlement, killedEffect: undefined };
                    const locked = await lockOpenRuntimeStartEffect(tx, {
                      taskId: lockedOwner.taskId,
                      runtimeId,
                      agentId,
                      executionGeneration: generation,
                      spawnIncarnationId: failedIncarnation,
                    });
                    if (
                      locked?.id !== startEffect?.id ||
                      (locked !== undefined && locked.state !== startEffect?.state)
                    ) {
                      throw new SpawnFailedStartOwnerChangedError();
                    }
                    // Nothing the runtime accepted for this incarnation will be
                    // consumed. Unclaimed rows return to the queue, and the
                    // retry park or the ownerless sweep gives them a new owner.
                    await unclaimPendingInputsForIncarnation(tx, agentId, failedIncarnation);
                    if (allowsRetry && forkCredentialAttempt !== undefined) {
                      await rearmForkAfterCredentialExpiry(tx, {
                        attempt: forkCredentialAttempt,
                        spawnFailed: lifecycle.event,
                        signalId: ctx.signalId,
                        now,
                      });
                      return { ...settlement, killedEffect: undefined };
                    }
                    if (locked === undefined) return { ...settlement, killedEffect: undefined };
                    if (allowsRetry && credentialWitness !== undefined) {
                      await rearmSpawnAfterCredentialExpiry(tx, {
                        effect: locked,
                        witness: credentialWitness,
                        failedRepoUrl: signal.failedRepoUrl,
                        spawnFailed: lifecycle.event,
                        signalId: ctx.signalId,
                        error: signal.error,
                        now,
                      });
                      return { ...settlement, killedEffect: undefined };
                    }
                    if (firstStartRetry && firstStartAvailableAt !== undefined) {
                      await rearmFirstStartAfterTransientFailure(tx, {
                        effect: locked,
                        retries: shutdownCancelled ? firstStartRetries : firstStartRetries + 1,
                        availableAt: firstStartAvailableAt,
                        spawnFailed: lifecycle.event,
                        signalId: ctx.signalId,
                        error: signal.error,
                        now,
                      });
                      return { ...settlement, killedEffect: undefined };
                    }
                    if (!(await killFailedRuntimeStartEffect(tx, locked, signal.error))) {
                      throw new SpawnFailedStartOwnerChangedError();
                    }
                    return { ...settlement, killedEffect: locked };
                  });
                  ownsGeneration = true;
                  spawnFailedLifecycle = committed.lifecycle;
                  spawnFailedWireEvent = committed.wireEvent;
                  intentionallyStoppedOwner = obsoleteReason !== null || committed.closed;
                  transientRetryArmed = committed.retryArmed;
                  supersededForkAttemptId = committed.forkAttemptId;
                  killedStartEffect = committed.killedEffect;
                  codeTargetSpawnRefusal = targetRefusal && committed.lifecycle.applied;
                  const terminalEvidence =
                    obsoleteReason === null
                      ? processTerminalEvidence(
                          runtimeId,
                          agentId,
                          generation,
                          signal.spawnIncarnationId,
                        )
                      : null;
                  if (terminalEvidence !== null) {
                    unexpectedProcessLoss = { taskId: owner.taskId, terminalEvidence };
                  }
                  break;
                } catch (error) {
                  if (
                    !(error instanceof TaskOwnerMutationConflictError) &&
                    !(error instanceof SpawnFailedStartOwnerChangedError)
                  )
                    throw error;
                  if (signalOwnerLocks?.rows) signalOwnerLocks.rows.usable = false;
                  if (attempt === ORDERED_STATE_ATTEMPTS - 1) {
                    refuseOrderedAck(
                      agentId,
                      owner.taskId,
                      "signals.spawn-failed",
                      "owner_cas_conflict",
                    );
                    break;
                  }
                  const [reread] = await db
                    .select()
                    .from(agents)
                    .where(
                      and(
                        eq(agents.id, agentId),
                        eq(agents.runtimeId, runtimeId),
                        eq(agents.executionGeneration, generation),
                      ),
                    )
                    .limit(1);
                  if (!reread) break;
                  owner = reread;
                }
              }
            }
          } else if (!Number.isNaN(agentId)) {
            const [current] = await db
              .select({ id: agents.id, taskId: agents.taskId })
              .from(agents)
              .where(
                and(
                  eq(agents.id, agentId),
                  eq(agents.runtimeId, runtimeId),
                  eq(agents.executionGeneration, generation),
                ),
              )
              .limit(1);
            ownsGeneration = current !== undefined;
            const processIdentity = runtimeLifecyclePayloadIdentity({
              agentId,
              runtimeId,
              executionGeneration: generation,
              spawnIncarnationId: signal.spawnIncarnationId,
            });
            if (current && processIdentity) {
              spawnFailedLifecycle = await db.transaction(async (tx) => {
                await authority.assertHeld(tx);
                return appendRuntimeAgentLifecycle(tx, {
                  taskId: current.taskId,
                  taskCard: admittedTaskCard(current.taskId),
                  agentId,
                  signalId: ctx.signalId,
                  payload: {
                    type: "AgentLifecycleSpawnFailed",
                    ...processIdentity,
                    error: signal.error,
                  },
                  obsoleteReason: "runtime reported an existing live process",
                });
              });
            }
          }
          // Benign duplicate ("agent already exists") is not a real failure of the live
          // agent, so don't surface it in the transcript as a red "agent failed to
          // start" error. Other failures still record the event for the user.
          if (!alreadyExists && ownsGeneration) {
            if (supersededForkAttemptId !== undefined) {
              const attemptId = supersededForkAttemptId;
              await runRuntimeEffect(() => {
                resolveForkContext(attemptId, agentId);
                return Promise.resolve();
              });
            }
            if (spawnFailedWireEvent) await publishEventAfterCommit(spawnFailedWireEvent);
            if (spawnFailedLifecycle)
              await publishLifecycleAfterCommit(
                [spawnFailedLifecycle.publicationIntent],
                authority,
              );
            // A no-send child lets a dream-wake parent arm a fresh one, so it
            // is recorded only when this failure armed a retry.
            if (killedStartEffect !== undefined && transientRetryArmed) {
              const killed = killedStartEffect;
              await runRuntimeEffect(async () => {
                await recordDreamWakeNoSend(getDb(), killed);
              });
            }
            // The cascade (coordinator loss, worker notice, reserved validation
            // repair) runs for every failure the current incarnation owns
            // unless the owner is intentionally stopped or a transient retry
            // is armed. That includes a wake whose failure is permanent,
            // unclassified or out of retry budget: no automatic path will start
            // the process, so the task fails and stays retryable.
            const cascadeOwned = !intentionallyStoppedOwner && !transientRetryArmed;
            const reservedRepair =
              !cascadeOwned || ownedTaskId === null
                ? null
                : await retainReservedValidationAfterSpawnFailure(db, {
                    taskId: ownedTaskId,
                    agentId,
                    executionGeneration: generation,
                    runtimeId,
                  });
            if (reservedRepair !== null) {
              await runRuntimeEffect(async () => {
                const postCommitDb = getDb();
                await publishArmedAgentSpawnRepair(postCommitDb, reservedRepair);
                await dispatchAgentSpawnRepair(postCommitDb, reservedRepair.effectId);
              });
              break;
            }
            if (cascadeOwned) {
              // Notify the coordinator so a failed worker spawn (e.g. a git/worktree
              // error) doesn't strand it waiting on an assignment that can never
              // complete. No-op when the failed agent IS the coordinator.
              await maybeNotifyCoordinatorForWorkerSignal(signal, authority, db);
            }
            // A failed spawn errors the agent (above) WITHOUT going through the
            // AgentStateChanged→errored branch, so reset any running validations it
            // owned here too — e.g. a validation dispatched to an `unknown` validator
            // that then fails its lazy respawn would otherwise hang `running`.
            // A scheduled retry keeps them, as an errored state with a retry does.
            if (!Number.isNaN(agentId) && !transientRetryArmed) {
              await failRunningValidationsForAgent(
                db,
                agentId,
                generation,
                authority,
                receiptTx !== undefined,
                deferRuntimeEffect,
                getDb(),
              );
            }
            if (unexpectedProcessLoss && cascadeOwned && !codeTargetSpawnRefusal) {
              // The notice lands in whatever transaction this signal holds, so
              // its transcript row goes on the wire from the post-commit tail
              // below rather than from inside the write.
              const replacementNotices = new EmittedSystemInputs();
              const [assignment] =
                signal.spawnIncarnationId === undefined
                  ? []
                  : await db
                      .select({
                        id: pendingAgentInputs.id,
                        deliveryAttemptId: pendingAgentInputs.deliveryAttemptId,
                        sentSpawnIncarnationId: pendingAgentInputs.sentSpawnIncarnationId,
                      })
                      .from(pendingAgentInputs)
                      .where(
                        and(
                          eq(pendingAgentInputs.taskId, unexpectedProcessLoss.taskId),
                          eq(pendingAgentInputs.targetAgentId, agentId),
                          sql`${pendingAgentInputs.notificationId} LIKE 'first-start-assignment:%'`,
                        ),
                      )
                      .limit(1);
              const removal =
                assignment && signal.spawnIncarnationId !== undefined
                  ? await terminallyRemovePendingInput(db, {
                      identity: pendingInputTerminalRemovalIdentity(assignment),
                      reason: "dropped",
                      cause: "refused",
                      replacementFailure: {
                        emitted: replacementNotices,
                        executionGeneration: generation,
                        spawnIncarnationId: signal.spawnIncarnationId,
                        error: signal.error,
                        commandId: ctx.signalId,
                        parentLocks:
                          signalOwnerLocks?.taskId === unexpectedProcessLoss.taskId
                            ? (signalOwnerLocks.replacementStartFailureParentLocks ?? undefined)
                            : undefined,
                      },
                    })
                  : null;
              const replacementOutcome = removal?.replacementOutcome ?? "not_replacement";
              if (replacementNotices.size > 0) {
                await runRuntimeEffect(() => replacementNotices.publish(getDb()));
              }
              if (replacementOutcome !== "closed" && replacementOutcome !== "already_closed") {
                await failTaskForUnexpectedCoordinatorLoss({
                  db,
                  taskId: unexpectedProcessLoss.taskId,
                  goalParentPrefix: signalOwnerLocks?.goalParentPrefix,
                  coordinatorAgentId: agentId,
                  commandId: `${ctx.signalId}:coordinator-spawn-failed`,
                  terminalEvidence: unexpectedProcessLoss.terminalEvidence,
                  authority,
                  deferRuntimeEffect,
                  runRuntimeEffect,
                });
              }
            }
          }
          if (ownsGeneration && !Number.isNaN(agentId)) {
            await runAdmittedSignalTransaction((tx) => requestDispatch(tx, runtimeId));
          }
          break;
        }
        case "PrePushHookStarted": {
          const inserted = await recordPrePushHookStarted(db, {
            runtimeId,
            pushId: signal.pushId,
            branch: signal.branch,
            timeoutSecs: signal.timeoutSecs,
          });
          if (inserted) {
            await runRuntimeEffect(async () => {
              await publishInsertedTaskEvent(getDb(), inserted, authority);
            });
          }
          break;
        }
        case "GitPushSshPermissionRequested": {
          const authority = ctx.sessionAuthority;
          if (
            !receiptTx ||
            !deferRuntimeEffect ||
            authority?.runtimeId !== runtimeId ||
            authority.connectionId !== ctx.connectionId
          )
            break;
          const input = {
            runtimeId,
            connectionId: authority.connectionId,
            activeConnectionSeq: authority.activeConnectionSeq,
            pushId: signal.pushId,
            permissionId: signal.permissionId,
          };
          // Do not reply before the authenticated receipt commits, including on replay.
          await runRuntimeEffect(
            () => sendGitPushSshPermission(getDb(), input),
            () => undefined,
          );
          break;
        }
        case "GitPushCredentialRenewalRequested": {
          const input = { runtimeId, pushId: signal.pushId, renewalId: signal.renewalId };
          if (await prepareGitPushCredentialRenewal(db, input))
            await runRuntimeEffect(
              () => sendGitPushCredentialRenewal(getDb(), input),
              () => undefined,
            );
          break;
        }
        case "GitPushFinished": {
          const settled = await settleGitPushFinished(db, runtimeId, signal);
          const ownerEffectId = settled.ownerEffectId;
          if (ownerEffectId !== null) {
            await runRuntimeEffect(() => runOwnerEffects(getDb(), [ownerEffectId]));
          }
          break;
        }
        case "ForkContextCaptured":
        case "ForkContextFailed": {
          acknowledgeRuntimeSignalAtCommit();
          const agentId = Number(signal.agentId);
          if (Number.isSafeInteger(agentId)) {
            await completeForkContext(db, runtimeId, {
              attemptId: signal.attemptId,
              agentId,
              error: signal.type === "ForkContextFailed" ? signal.error : undefined,
            });
            await runRuntimeEffect(() => {
              resolveForkContext(signal.attemptId, agentId);
              return Promise.resolve();
            });
          }
          break;
        }
        case "AgentStateChanged": {
          const agentId = Number.parseInt(signal.agentId, 10);
          if (!Number.isNaN(agentId)) {
            const signalGeneration = signal.executionGeneration ?? 0;
            const generationFence = and(
              eq(agents.id, agentId),
              eq(agents.runtimeId, runtimeId),
              eq(agents.executionGeneration, signalGeneration),
            );
            /** Identity carried into every decision record for this signal. */
            const stateSignalIdentity = (
              id: number,
              taskId: string | null,
              from: string | null,
              to: string | null,
            ): OrderedStateIdentity => ({
              signalId: ctx.signalId,
              signalType: signal.type,
              runtimeId,
              agentId: id,
              taskId,
              streamEpoch: orderedSignal?.streamEpoch ?? null,
              stateSequence: orderedSignal?.stateSequence ?? null,
              executionGeneration: signalGeneration,
              spawnIncarnationId: signal.spawnIncarnationId ?? null,
              turnEpoch: signal.turnEpoch ?? null,
              from,
              to,
            });
            /**
             * Record a decision taken before the shared apply helper is reached.
             * Those paths have no agent row to project onto, so they log here.
             */
            const dropObsolete = (reason: string, taskId: string | null = null): void => {
              logStateDecision({
                subject: "agent",
                subjectId: agentId,
                decision: "obsolete",
                reason,
                site: "signals.agent-state.fence",
                runtimeId,
                agentId,
                taskId,
                signalId: ctx.signalId,
                signalType: signal.type,
                streamEpoch: orderedSignal?.streamEpoch ?? null,
                stateSequence: orderedSignal?.stateSequence ?? null,
                executionGeneration: signalGeneration,
                spawnIncarnationId: signal.spawnIncarnationId ?? null,
                turnEpoch: signal.turnEpoch ?? null,
              });
            };
            /**
             * Withhold the ack. Only meaningful inside the receipt transaction —
             * that is the only caller whose rollback removes the receipt row and
             * whose catch forces the reconnect that redelivers. Outside it there
             * is no receipt to roll back and nothing to redeliver, so the already
             * recorded `not_applied` decision is the whole outcome.
             */
            const refuseAck = (reason: string): void => {
              if (receiptTx !== undefined) {
                throw new OrderedStateNotAppliedError(reason, agentId);
              }
            };
            /** Obsolete by turn identity: a replaced spawn, or a superseded turn. */
            const declineObsoleteStateSignal = (
              agent: typeof agents.$inferSelect,
            ): AgentLiveTransitionDecline | null => {
              if (
                signal.spawnIncarnationId !== undefined &&
                agent.turnIncarnationId !== signal.spawnIncarnationId
              ) {
                return declineAgentLiveTransition("stale_incarnation");
              }
              if (signal.turnEpoch !== undefined && signal.turnEpoch < agent.turnEpoch) {
                return declineAgentLiveTransition("stale_turn_epoch");
              }
              if (agent.state === "errored" && isSpawnFailureFence(agent.errorType))
                return declineAgentLiveTransition("spawn_failure_fence");
              return null;
            };
            /**
             * The legacy pre-receipt ordering gate. Under the receipt path the
             * advance already happened once, at the receipt boundary. A
             * superseded sequence is obsolete; anything else leaves the fact
             * unrecorded and must not be acked.
             */
            const declineStaleStream = async (
              tx: AppDbOrTx,
            ): Promise<AgentLiveTransitionDecline | null> => {
              if (!orderedSignal || receiptTx !== undefined) return null;
              const advance = await advanceOrderedStateSignalAfterRuntimeLock(
                tx,
                authority,
                orderedSignal,
              );
              if (advance.advanced) return null;
              return advance.reason === "sequence_superseded"
                ? declineAgentLiveTransition("sequence_superseded")
                : declineAgentLiveTransition(advance.reason, { replayable: true });
            };
            const [fencedAgent] = signalOwnerLocks?.rows
              ? [signalOwnerLocks.rows.agent]
              : await db.select().from(agents).where(generationFence).limit(1);
            if (!fencedAgent) {
              dropObsolete("agent_generation_missing");
              break;
            }
            // origin/main: inside the surviving execution incarnation, the
            // turn identity fences the *turn*. A signal from a replaced spawn
            // attempt, or from a turn older than the row's, is dropped; a
            // newer epoch advances the row monotonically.
            if (
              signal.spawnIncarnationId !== undefined &&
              fencedAgent.turnIncarnationId !== signal.spawnIncarnationId
            ) {
              dropObsolete("stale_incarnation", fencedAgent.taskId);
              break;
            }
            const state = mapWireStateToDbAgentState(signal.state.newState);
            if (state === "errored" && isReversibleIdleRest(fencedAgent)) {
              dropObsolete("idle_rest_teardown", fencedAgent.taskId);
              break;
            }
            if (signal.turnEpoch !== undefined && signal.turnEpoch < fencedAgent.turnEpoch) {
              dropObsolete("stale_turn_epoch", fencedAgent.taskId);
              break;
            }
            if (fencedAgent.state === "errored" && isSpawnFailureFence(fencedAgent.errorType)) {
              dropObsolete("spawn_failure_fence", fencedAgent.taskId);
              if (signal.spawnIncarnationId && isRuntimeConnected(runtimeId)) {
                void sendRuntimeCommandAfterCommit(
                  runtimeId,
                  stopAgentCommand(
                    String(agentId),
                    "automatic start requires user recovery",
                    true,
                    signalGeneration,
                    signal.spawnIncarnationId,
                  ),
                  undefined,
                  authority,
                  (err) => {
                    console.warn(`[signals] re-stop fenced agent ${String(agentId)}:`, err);
                  },
                );
              }
              break;
            }
            if (signal.spawnIncarnationId !== undefined) {
              const pauseState = await runOwnerSavepoint(async (tx) => {
                await assertOwnerSession(tx);
                const owners = signalOwnerLocks?.rows;
                // Receipt admission already owns this task, state and agent. The
                // savepoint inherits those locks until its enclosing receipt commits.
                let owner;
                if (
                  usableRuntimeSignalOwners(tx, owners) &&
                  owners.task.id === fencedAgent.taskId &&
                  owners.agent.id === agentId
                ) {
                  owner = owners.agent;
                } else {
                  await lockLifecycleTaskPrefix(tx, fencedAgent.taskId);
                  [owner] = await tx
                    .select()
                    .from(agents)
                    .where(eq(agents.id, agentId))
                    .for("update");
                }
                if (
                  !owner ||
                  owner.runtimeId !== runtimeId ||
                  owner.executionGeneration !== signalGeneration ||
                  owner.turnIncarnationId !== signal.spawnIncarnationId ||
                  declineObsoleteStateSignal(owner)
                )
                  return null;
                const stop = await findTaskPauseStop(tx, {
                  agentId,
                  runtimeId,
                  executionGeneration: signalGeneration,
                  spawnIncarnationId: signal.spawnIncarnationId,
                });
                if (
                  !stop &&
                  !(await readTaskExecutionPaused(tx, { taskId: owner.taskId, agentId }))
                )
                  return null;
                const payload = agentLifecyclePayloadForSignal(signal, runtimeId);
                if (!payload) return null;
                const lifecycle = await appendRuntimeAgentLifecycle(tx, {
                  taskId: owner.taskId,
                  taskCard: admittedTaskCard(owner.taskId),
                  agentId,
                  signalId: ctx.signalId,
                  payload,
                  agentAlreadyLocked: true,
                });
                if (lifecycle.applied)
                  await storeLifecycleResourceUsage(tx, owner.taskId, agentId, signal);
                if (signal.startedDeliveryId !== undefined)
                  await consumeDeliveredInput(tx, {
                    agentId,
                    executionGeneration: signalGeneration,
                    spawnIncarnationId: signal.spawnIncarnationId,
                    deliveryAttemptId: signal.startedDeliveryId,
                  });
                if (stop) await rearmObservedTaskPauseStop(tx, stop);
                return lifecycle;
              });
              if (pauseState) {
                await publishLifecycleAfterCommit([pauseState.publicationIntent], authority);
                break;
              }
            }
            // A tool call starting or ending re-reports the working state the
            // locked row already holds. Its activity belongs on the UI row
            // alone: no lifecycle fact, owner mutation or capacity transaction.
            // The agent's applied stream high-water still advances, because the
            // Result repository fence reads it as this agent's applied prefix.
            const lockedOwners = signalOwnerLocks?.rows;
            if (
              receiptTx !== undefined &&
              orderedSignal !== null &&
              usableRuntimeSignalOwners(receiptTx, lockedOwners) &&
              lockedOwners.agent.id === agentId &&
              isRedundantWorkingReport(lockedOwners.agent, signal)
            ) {
              const wireEvent = await insertAgentSignalEventInTransaction(
                receiptTx,
                signal,
                signal.type,
                lockedOwners.agent.taskId,
                agentId,
              );
              const resourceUsage = changedAgentResourceUsage(
                signal,
                lockedOwners.agent.resourceUsage,
              );
              const [advanced] = await receiptTx
                .update(agents)
                .set({
                  runtimeStreamEpoch: orderedSignal.streamEpoch,
                  runtimeStreamSequence: orderedSignal.stateSequence,
                  ...(resourceUsage === undefined ? {} : { resourceUsage }),
                })
                .where(eq(agents.id, agentId))
                .returning();
              if (!advanced) {
                refuseAck("stream_watermark_not_applied");
                break;
              }
              lockedOwners.agent = advanced;
              if (resourceUsage !== undefined)
                await productionTaskEntityMutationBoundary(getDb()).publishAgentStatusInTransaction(
                  receiptTx,
                  advanced.taskId,
                );
              acknowledgeRuntimeSignalAtCommit();
              if (!collectStatusRowPublication(wireEvent)) {
                await runRuntimeEffect(async () => {
                  await publishInsertedTaskEventToUi(getDb(), wireEvent, authority);
                });
              }
              break;
            }
            // A non-live→working transition owns turn identity together with
            // capacity admission and canonical projection below. Committing it
            // here first would leave a partial signal behind when capacity is
            // exhausted or the projection CAS loses.
            if (signal.turnEpoch !== undefined && !LIVE_AGENT_STATES.includes(state as never)) {
              const turnEpoch = signal.turnEpoch;
              const epochUpdated = await runAdmittedSignalWriter(async (tx) =>
                tx
                  .update(agents)
                  .set({
                    turnEpoch,
                    runtimeIdleSince: sql`CASE WHEN ${agents.turnEpoch} = ${turnEpoch} THEN ${agents.runtimeIdleSince} ELSE NULL END`,
                  })
                  .where(and(generationFence, lte(agents.turnEpoch, turnEpoch)))
                  .returning(),
              );
              if (epochUpdated?.[0] && signalOwnerLocks?.rows) {
                signalOwnerLocks.rows.agent = epochUpdated[0];
              }
              if (!epochUpdated?.[0]) {
                // Either the session was superseded, or a newer turn epoch is
                // already on the row. Both mean this signal's turn is over.
                dropObsolete(
                  epochUpdated === undefined ? "session_superseded" : "turn_epoch_superseded",
                  fencedAgent.taskId,
                );
                break;
              }
            }
            const consumeStateDelivery = async (tx: AppDbOrTx): Promise<boolean> => {
              if (signal.startedDeliveryId === undefined || signal.spawnIncarnationId === undefined)
                return false;
              return consumeDeliveredInput(tx, {
                agentId,
                executionGeneration: signalGeneration,
                spawnIncarnationId: signal.spawnIncarnationId,
                deliveryAttemptId: signal.startedDeliveryId,
              });
            };
            // A successful steer can settle after completion. Its tagged proof
            // consumes the exact claim even when the presentation state is Idle.
            // The receipt transaction owns the runtime and agent fences here.
            if (state !== "working" && signal.startedDeliveryId !== undefined) {
              await runAdmittedSignalWriter(async (tx) => {
                const agent = await readFencedAgent(agentId, runtimeId, signalGeneration)(tx);
                if (!agent || declineObsoleteStateSignal(agent)) return;
                if (await consumeStateDelivery(tx)) await requestDispatch(tx, runtimeId);
              });
            }
            if (state !== "working") {
              await runAdmittedSignalWriter((tx) =>
                endActivePollGuardrailEpisode(tx as AppDb, agentId, "agent_stopped"),
              );
            }
            if (state === "idle") {
              // Check if agent was in dreaming (shutdown) — send StopAgent instead of draining inputs.
              // The agent row is always fetched in the idle branch — we reuse it for the
              // nudge_loop guard below, avoiding a separate pre-check SELECT.
              const agentRow = [fencedAgent];
              // Repository invalidation is fenced by its durable error marker,
              // not by a transient state value. A socket close or out-of-order
              // signal may have painted the row `unknown`; runtime-reported idle
              // must still restore `errored` and tear down the surviving process.
              if (agentRow[0]?.errorType === EXECUTION_REPO_INVALIDATED) {
                await refireExecutionInvalidationFence(
                  db,
                  agentRow[0],
                  agentRow[0].worktreePath,
                  agentRow[0].executionGeneration,
                  authority,
                  deferRuntimeEffect,
                );
                break;
              }
              // Loop circuit breaker preservation: if the DB has the agent pinned
              // in nudge_loop-errored, do not let runtime-reported idle overwrite it.
              // Re-fire StopAgent (the process may still be running if the original
              // StopAgent didn't land). Cleared only by user-action recovery.
              if (
                agentRow[0]?.state === "errored" &&
                (agentRow[0].errorType === "nudge_loop" ||
                  isSpawnFailureFence(agentRow[0].errorType))
              ) {
                const rid = agentRow[0].runtimeId;
                if (rid && signal.spawnIncarnationId && isRuntimeConnected(rid)) {
                  void sendRuntimeCommandAfterCommit(
                    rid,
                    stopAgentCommand(
                      String(agentId),
                      agentRow[0].errorType === "nudge_loop"
                        ? "system-input loop budget exceeded"
                        : "automatic start requires user recovery",
                      true,
                      signalGeneration,
                      signal.spawnIncarnationId,
                    ),
                    undefined,
                    authority,
                    (err) => {
                      console.warn(`[signals] re-stop agent ${String(agentId)} on idle:`, err);
                    },
                  );
                }
                break;
              }
              // A retained marker belongs to the retry owner, even after its
              // deadline. Idle alone proves neither recovery nor a completed turn.
              if (fencedAgent.retryNotBefore !== null || fencedAgent.state === "errored") break;
              const idleCompletesTurn = (agent: typeof agents.$inferSelect): boolean => {
                // Spawn readiness uses epoch zero, including Starting mapped to Working.
                const epoch = signal.turnEpoch ?? agent.turnEpoch;
                return (
                  epoch > 0 &&
                  agent.runtimeObservedState === "working" &&
                  agent.runtimeObservedSpawnIncarnationId === agent.turnIncarnationId &&
                  agent.runtimeObservedTurnEpoch === epoch
                );
              };
              // A dream whose review prompt is still in the outbox has not
              // started: this Idle ends the turn that was running when the
              // dream was requested. It projects as an ordinary Idle, whose
              // drain delivers the review.
              const dreamOutstanding =
                fencedAgent.dreamingRequestedAt !== null &&
                (await dreamInputOutstanding(db, fencedAgent));
              if (agentRow[0]?.shutdownRequestedAt && !dreamOutstanding) {
                const completedDream = agentRow[0].dreamingRequestedAt != null;
                // `lastDreamCompletedAt` is stamped here (and in the sibling branch
                // below) because this is the moment a dream FINISHES: the agent came
                // back to idle while still holding `dreamingRequestedAt`. The
                // dormancy sweep's per-rest-cycle guard keys on completion, never on
                // the request — a dream that was claimed but never delivered must be
                // retried, not recorded as done. Only stamped when a dream was
                // actually in flight (`dreamingRequestedAt` set), so a plain
                // graceful-shutdown idle does not fake one.
                const shutdownNow = new Date();
                // Every attempt re-reads the row and rebuilds the mutation from
                // it. `expected` pins the timing and restart columns, so reusing
                // a mutation built from the pre-attempt row would lose the same
                // CAS on every retry.
                let deliberateStopNotices = new EmittedSystemInputs();
                const shutdownApplied = await withTaskTerminalLeaseRetry(db, () => {
                  deliberateStopNotices = new EmittedSystemInputs();
                  return applyFencedAgentProjection(
                    db,
                    authority,
                    stateSignalIdentity(agentId, fencedAgent.taskId, fencedAgent.state, state),
                    "signals.agent-state.dream-shutdown",
                    readFencedAgent(agentId, runtimeId, signalGeneration),
                    async ({ tx, agent }) => {
                      if (agent.retryNotBefore !== null || agent.state === "errored") return null;
                      const transition = await mutateTaskPresentationInTransaction(
                        tx,
                        {
                          taskId: agent.taskId,
                          commandId: `${ctx.signalId}:dream-shutdown`,
                          kind: "recompute_projections",
                          ingress: "runtime_signal",
                          payloadHash: hashTaskStatePayload({ signalId: ctx.signalId }),
                        },
                        serializeProjectionMutationInput({
                          ownerMutations: [
                            {
                              ownerKind: "agent",
                              ownerId: agentId,
                              expected: {
                                runtimeId: agent.runtimeId,
                                executionGeneration: agent.executionGeneration,
                                state: agent.state,
                                errorCoordinatorNotifiedAt: agent.errorCoordinatorNotifiedAt,
                                dreamingRequestedAt: agent.dreamingRequestedAt,
                                lastDreamCompletedAt: agent.lastDreamCompletedAt,
                                restartAttempts: agent.restartAttempts,
                                stoppedAt: agent.stoppedAt,
                                runningMs: agent.runningMs,
                                runningSince: agent.runningSince,
                                runtimeObservedState: agent.runtimeObservedState,
                                runtimeObservedAt: canonicalOwnerMutationDate(
                                  agent.runtimeObservedAt,
                                ),
                                runtimeObservedSpawnIncarnationId:
                                  agent.runtimeObservedSpawnIncarnationId,
                                runtimeObservedTurnEpoch: agent.runtimeObservedTurnEpoch,
                              },
                              changes: {
                                runtimeId: agent.runtimeId,
                                executionGeneration: agent.executionGeneration,
                                state,
                                errorCoordinatorNotifiedAt: null,
                                dreamingRequestedAt: null,
                                lastDreamCompletedAt: completedDream
                                  ? shutdownNow
                                  : agent.lastDreamCompletedAt,
                                restartAttempts: idleCompletesTurn(agent)
                                  ? 0
                                  : agent.restartAttempts,

                                runtimeObservedState: "idle",
                                runtimeObservedAt: canonicalOwnerMutationDate(shutdownNow),
                                runtimeObservedSpawnIncarnationId:
                                  signal.spawnIncarnationId ?? agent.turnIncarnationId,
                                runtimeObservedTurnEpoch: signal.turnEpoch ?? null,
                                ...projectedRuntimeAgentTiming(agent, state, shutdownNow),
                              },
                            },
                          ],
                        }),
                      );
                      if (
                        isFinalDeliberateStop({
                          shutdownRequestedAt: agent.shutdownRequestedAt,
                          dreamingRequestedAt: null,
                          intentionalStopAt: agent.intentionalStopAt,
                          stopReason: agent.stopReason,
                        })
                      ) {
                        const spawnIncarnationId =
                          signal.spawnIncarnationId ?? agent.turnIncarnationId;
                        await terminallyRemovePendingInputsForAgent(tx, {
                          taskId: agent.taskId,
                          agentId,
                          reason: "deliberate_stop",
                          ...(spawnIncarnationId === null
                            ? {}
                            : {
                                replacementFailure: {
                                  executionGeneration: agent.executionGeneration,
                                  spawnIncarnationId,
                                  error:
                                    "agent stopped after dreaming before consuming its initial assignment",
                                  commandIdPrefix: `${ctx.signalId}:dream-stop-pending-input`,
                                  parentLocks:
                                    signalOwnerLocks?.taskId === agent.taskId
                                      ? (signalOwnerLocks.replacementStartFailureParentLocks ??
                                        undefined)
                                      : undefined,
                                  emitted: deliberateStopNotices,
                                },
                              }),
                        });
                      }
                      return transition;
                    },
                  );
                });
                if (shutdownApplied.kind === "not_applied") {
                  refuseAck(shutdownApplied.reason);
                  break;
                }
                if (shutdownApplied.kind === "obsolete") break;
                const shutdownUpdated = shutdownApplied.value;
                await publishProjectionAfterCommit(shutdownUpdated, authority, db);
                await deliberateStopNotices.publish(db, authority);
                const tid = await taskIdForAgent(db, agentId);
                if (tid && receiptTx) {
                  await armTaskQuiescence(receiptTx, tid, { owners: signalOwnerLocks?.rows });
                  // Commit the next review's outbox/wake owner with release of the slot.
                  await bestEffortInSavepoint(
                    receiptTx,
                    "signals.dream-shutdown.next-dream-claim",
                    (sp) => claimNextWorkerDreamInTx(sp, tid),
                    { isExpected: () => true },
                  );
                }
                const rid = agentRow[0].runtimeId;
                const incarnation = signal.spawnIncarnationId;
                await runRuntimeEffect(async () => {
                  const root = getDb();
                  // Attempt any push before stopping the process, without holding
                  // the receipt's task lock across cross-task review preparation.
                  if (tid) {
                    await handleTaskQuiescence(root, tid).catch((err) => {
                      console.warn(`[signals] quiescence after dreaming, task ${tid}:`, err);
                    });
                  }
                  if (rid && incarnation && isRuntimeConnected(rid)) {
                    await sendRuntimeCommand(
                      rid,
                      stopAgentCommand(
                        String(agentId),
                        "shutdown after dreaming",
                        true,
                        signalGeneration,
                        incarnation,
                      ),
                      undefined,
                      authority,
                    ).catch((err) => {
                      console.warn(`[signals] stop agent ${String(agentId)} after dreaming:`, err);
                    });
                    // AgentExited owns workspace cleanup once the process is stopped.
                  }
                  // Sweep abandoned dreams under their own runtime authority and
                  // retry promotion if the receipt's task-local claim declined.
                  if (tid) {
                    await dispatchNextWorkerDreamWithRuntimeAuthority(root, tid).catch((err) => {
                      console.warn(`[signals] dispatch next worker dream, task ${tid}:`, err);
                    });
                  }
                });
              } else if (agentRow[0]?.dreamingRequestedAt && !dreamOutstanding) {
                // Coordinator-style dreaming: memory review done, return to idle.
                // No StopAgent — the coordinator stays alive until task terminal
                // cleanup. Stamps `lastDreamCompletedAt` for the same reason as the
                // branch above (dream COMPLETED, not requested); this is the branch
                // the dormancy sweep's per-cycle dream lands in, since it
                // deliberately sets no `shutdownRequestedAt`.
                const dreamNow = new Date();
                // Rebuilt per attempt for the same reason as the shutdown branch
                // above: `expected` pins timing and restart columns.
                const dreamApplied = await applyFencedAgentProjection(
                  db,
                  authority,
                  stateSignalIdentity(agentId, fencedAgent.taskId, fencedAgent.state, state),
                  "signals.agent-state.dream-complete",
                  readFencedAgent(agentId, runtimeId, signalGeneration),
                  async ({ tx, agent }) => {
                    if (agent.retryNotBefore !== null || agent.state === "errored") return null;
                    const projectedState = state;
                    const transition = await mutateTaskPresentationInTransaction(
                      tx,
                      {
                        taskId: agent.taskId,
                        commandId: `${ctx.signalId}:dream-complete`,
                        kind: "recompute_projections",
                        ingress: "runtime_signal",
                        payloadHash: hashTaskStatePayload({ signalId: ctx.signalId }),
                      },
                      serializeProjectionMutationInput({
                        ownerMutations: [
                          {
                            ownerKind: "agent",
                            ownerId: agentId,
                            expected: {
                              runtimeId: agent.runtimeId,
                              executionGeneration: agent.executionGeneration,
                              state: agent.state,
                              errorCoordinatorNotifiedAt: agent.errorCoordinatorNotifiedAt,
                              dreamingRequestedAt: agent.dreamingRequestedAt,
                              lastDreamCompletedAt: agent.lastDreamCompletedAt,
                              restartAttempts: agent.restartAttempts,
                              stoppedAt: agent.stoppedAt,
                              runningMs: agent.runningMs,
                              runningSince: agent.runningSince,
                              runtimeObservedState: agent.runtimeObservedState,
                              runtimeObservedAt: canonicalOwnerMutationDate(
                                agent.runtimeObservedAt,
                              ),
                              runtimeObservedSpawnIncarnationId:
                                agent.runtimeObservedSpawnIncarnationId,
                              runtimeObservedTurnEpoch: agent.runtimeObservedTurnEpoch,
                            },
                            changes: {
                              runtimeId: agent.runtimeId,
                              executionGeneration: agent.executionGeneration,
                              state: projectedState,
                              errorCoordinatorNotifiedAt: null,
                              dreamingRequestedAt: null,
                              lastDreamCompletedAt: dreamNow,
                              restartAttempts: idleCompletesTurn(agent) ? 0 : agent.restartAttempts,

                              ...projectedRuntimeAgentTiming(agent, projectedState, dreamNow),
                              runtimeObservedState: "idle",
                              runtimeObservedAt: canonicalOwnerMutationDate(dreamNow),
                              runtimeObservedSpawnIncarnationId:
                                signal.spawnIncarnationId ?? agent.turnIncarnationId,
                              runtimeObservedTurnEpoch: signal.turnEpoch ?? null,
                            },
                          },
                        ],
                      }),
                    );
                    await armTaskQuiescence(tx, agent.taskId, { owners: signalOwnerLocks?.rows });
                    return { transition };
                  },
                );
                if (dreamApplied.kind === "not_applied") {
                  refuseAck(dreamApplied.reason);
                  break;
                }
                if (dreamApplied.kind === "obsolete") break;
                const dreamUpdated = dreamApplied.value;
                await publishProjectionAfterCommit(dreamUpdated.transition, authority, db);
                await runRuntimeEffect(async () => {
                  const db = getDb();
                  const tidForCompletion = await taskIdForAgent(db, agentId);
                  const drained =
                    (await dispatchPendingInputsForAgent(db, agentId, { authority })) === "sent";
                  if (drained) {
                    if (tidForCompletion) {
                      await dispatchNextWorkerDream(db, tidForCompletion).catch((err) => {
                        console.warn(
                          `[signals] dispatch next worker dream, task ${tidForCompletion}:`,
                          err,
                        );
                      });
                    }
                    return;
                  }
                  // Probe Claude's /usage limits while we have a known-idle moment.
                  // Fire-and-forget; result arrives later as ClaudeUsageReport.
                  const tidForProbe = await taskIdForAgent(db, agentId);
                  const probe = () =>
                    triggerClaudeUsageProbe(db, fencedAgent, tidForProbe, authority);
                  if (ctx.scheduleBackground) ctx.scheduleBackground(probe);
                  else await probe();
                  // maybeNotifyTaskReview evaluates review readiness (Result
                  // validation, publication, CI on the published head) and
                  // raises the task creator's notification once it holds.
                  if (tidForProbe) {
                    await maybeNotifyTaskReview(db, tidForProbe, new Date()).catch((err) => {
                      console.warn(`[signals] notify taskReview, task ${tidForProbe}:`, err);
                    });
                  }
                  // A worker may have been queued (stop_agent) while this agent was
                  // dreaming — release the next queued worker now the slot is free.
                  if (tidForProbe) {
                    await dispatchNextWorkerDream(db, tidForProbe).catch((err) => {
                      console.warn(
                        `[signals] dispatch next worker dream, task ${tidForProbe}:`,
                        err,
                      );
                    });
                  }
                });
              } else {
                // Project every accepted Idle atomically. Pending input rows are
                // delivery evidence, not agent-state evidence, so neither a claimed
                // send nor a preparation failure may override the runtime's state.
                const idleNow = new Date();
                orderedSignalUsesAtomicCommit = orderedSignal !== null;
                const idleApplied = await applyLiveAgentStateTransition(
                  db,
                  stateSignalIdentity(agentId, fencedAgent.taskId, fencedAgent.state, state),
                  "signals.agent-state.idle",
                  {
                    runtimeId,
                    agentId,
                    expectedExecutionGeneration: signalGeneration,
                    values: {},
                    capacity: { kind: "unreserved" },
                    liveState: "idle",
                    authority,
                    runtimeEvidence: true,
                  },
                  async ({ tx, agent }) => {
                    const obsolete =
                      declineObsoleteStateSignal(agent) ?? (await declineStaleStream(tx));
                    if (obsolete) return obsolete;
                    if (agent.retryNotBefore !== null || agent.state === "errored") {
                      return declineAgentLiveTransition("retry_or_error_owns_recovery");
                    }
                    const turnEpoch = signal.turnEpoch ?? agent.turnEpoch;
                    const transition = await mutateTaskPresentationInTransaction(
                      tx,
                      {
                        taskId: agent.taskId,
                        commandId: `${ctx.signalId}:agent-idle`,
                        kind: "recompute_projections",
                        ingress: "runtime_signal",
                        payloadHash: hashTaskStatePayload({ signalId: ctx.signalId }),
                      },
                      serializeProjectionMutationInput({
                        ownerMutations: [
                          {
                            ownerKind: "agent",
                            ownerId: agentId,
                            ...(!LIVE_AGENT_STATES.includes(agent.state as never)
                              ? { liveTransitionRoute: "runtime_state_signal" as const }
                              : {}),
                            expected: {
                              runtimeId: agent.runtimeId,
                              executionGeneration: agent.executionGeneration,
                              turnIncarnationId: agent.turnIncarnationId,
                              turnEpoch: agent.turnEpoch,
                              state: agent.state,
                              errorCoordinatorNotifiedAt: agent.errorCoordinatorNotifiedAt,
                              restartAttempts: agent.restartAttempts,
                              retryNotBefore: agent.retryNotBefore,
                              retryReason: agent.retryReason,
                              lastErrorKind: agent.lastErrorKind,
                              lastErrorProviderCode: agent.lastErrorProviderCode,
                              lastErrorMessage: agent.lastErrorMessage,
                              lastErrorAt: agent.lastErrorAt,
                              stoppedAt: agent.stoppedAt,
                              runningMs: agent.runningMs,
                              runningSince: agent.runningSince,
                              runtimeObservedState: agent.runtimeObservedState,
                              runtimeObservedAt: canonicalOwnerMutationDate(
                                agent.runtimeObservedAt,
                              ),
                              runtimeObservedSpawnIncarnationId:
                                agent.runtimeObservedSpawnIncarnationId,
                              runtimeObservedTurnEpoch: agent.runtimeObservedTurnEpoch,
                            },
                            changes: {
                              runtimeId: agent.runtimeId,
                              executionGeneration: agent.executionGeneration,
                              turnIncarnationId: agent.turnIncarnationId,
                              turnEpoch,
                              state,
                              errorCoordinatorNotifiedAt: null,
                              // A completed input turn clears the provider retry streak,
                              // not the lifetime automatic-start count.
                              restartAttempts: idleCompletesTurn(agent) ? 0 : agent.restartAttempts,

                              // Recovery markers are excluded under the row lock.
                              retryNotBefore: null,
                              retryReason: null,
                              lastErrorKind: null,
                              lastErrorProviderCode: null,
                              lastErrorAt: null,
                              lastErrorMessage: null,
                              ...projectedRuntimeAgentTiming(agent, state, idleNow),
                              runtimeObservedState: "idle",
                              runtimeObservedAt: canonicalOwnerMutationDate(idleNow),
                              runtimeObservedSpawnIncarnationId:
                                signal.spawnIncarnationId ?? agent.turnIncarnationId,
                              runtimeObservedTurnEpoch: signal.turnEpoch ?? null,
                            },
                          },
                        ],
                      }),
                    );
                    await armTaskQuiescence(tx, agent.taskId, { owners: signalOwnerLocks?.rows });
                    return { transition };
                  },
                  {
                    lockAgent: false,
                    declineBeforeAdmission: (agent) =>
                      agent.state === "errored" && isSpawnFailureFence(agent.errorType)
                        ? declineAgentLiveTransition("spawn_failure_fence")
                        : null,
                    taskCardReservation: admittedTaskCard(fencedAgent.taskId)?.reservation,
                    ownerRows: signalOwnerLocks?.rows,
                  },
                );
                if (idleApplied.kind === "not_applied") {
                  refuseAck(idleApplied.reason);
                  break;
                }
                if (idleApplied.kind === "obsolete") break;
                const idleUpdated = idleApplied.value.transition;
                // The idle projection joins this receipt's publication group;
                // delivery starts with that group's flush, never behind it.
                await publishProjectionAfterCommit(idleUpdated, authority, db);
                await runRuntimeEffect(
                  async () => {
                    const db = getDb();
                    const [work] = await db
                      .select({
                        dream: sql<boolean>`exists (select 1 from ${taskEffects} where ${taskEffects.taskId} = ${fencedAgent.taskId}
                        and ${taskEffects.effectKind} = 'db_repair' and ${taskEffects.state} in ('pending', 'leased', 'ambiguous')
                        and ${taskEffects.payload}->>'repairKey' like 'dream_wake:%')`,
                        // Current-incarnation claims await correlated consumption.
                        input: sql<boolean>`exists (select 1 from ${pendingAgentInputs} where ${pendingAgentInputs.targetAgentId} = ${agentId}
                        and (${pendingAgentInputs.dispatchClaimedAt} IS NULL
                          or ${pendingAgentInputs.sentSpawnIncarnationId} IS DISTINCT FROM ${agents.turnIncarnationId}))`,
                        todos: sql<boolean>`exists (select 1 from ${todos} where ${todos.targetAgentId} = ${agentId} and not ${todos.completed})`,
                      })
                      .from(agents)
                      .where(
                        and(
                          eq(agents.id, agentId),
                          eq(agents.runtimeId, runtimeId),
                          eq(agents.executionGeneration, signalGeneration),
                          signal.spawnIncarnationId === undefined
                            ? undefined
                            : eq(agents.turnIncarnationId, signal.spawnIncarnationId),
                        ),
                      )
                      .limit(1);
                    if (!work) return;

                    if (
                      work.dream &&
                      signal.spawnIncarnationId &&
                      (await continueDreamWakeAfterIdle(
                        db,
                        agentId,
                        signalGeneration,
                        signal.spawnIncarnationId,
                        { deferForkCapture: true },
                      ))
                    )
                      return;
                    if (
                      work.input &&
                      (await dispatchPendingInputsForAgent(db, agentId, { authority })) === "sent"
                    )
                      return;
                    // Any agent with incomplete todos is nudged to continue rather than
                    // declaring idle. Without this, a coordinator with an open todo goes
                    // idle silently: quiescence bails on the open-todo gate and the task
                    // freezes. Applies to workers too — same pattern, different impact.
                    // The decision is settled once per observed Idle; the stranded-idle
                    // scan settles any Idle this path never reaches.
                    if (
                      work.todos &&
                      (await maybeQueueIncompleteTodosNudge(db, {
                        agent: {
                          id: agentId,
                          taskId: fencedAgent.taskId,
                          runtimeId: agentRow[0]?.runtimeId ?? null,
                          executionGeneration: signalGeneration,
                          turnIncarnationId: fencedAgent.turnIncarnationId,
                          wireName: agentRow[0]?.wireName ?? fencedAgent.wireName,
                        },
                        idle: {
                          executionGeneration: signalGeneration,
                          spawnIncarnationId:
                            signal.spawnIncarnationId ?? fencedAgent.turnIncarnationId,
                          turnEpoch: signal.turnEpoch ?? null,
                        },
                        authority,
                      })) !== "no_todos"
                    )
                      return;
                    if (fencedAgent.wireName !== "coordinator")
                      await maybeNotifyCoordinatorForWorkerSignal(signal, authority, db);
                    // A quiescence job reads pending inputs and live coordinator
                    // eligibility after this receipt commits, including any wake above.
                  },
                  undefined,
                  { concurrent: true },
                );
              }
            } else {
              // Resume warm-up suppression: when a session is resumed the CLI
              // repaints the old transcript, which still contains the pre-restart
              // "hit your limit" line. The runtime re-classifies it and emits a
              // fresh quota_exceeded — flapping the row errored↔working and showing
              // the user "several extra quota exceeded errors". Drop a quota_exceeded
              // that lands within the warm-up window after a spawn: it is a replay,
              // not a new error.
              //
              // Only a signal the runtime read off the SCREEN can be that replay,
              // and the runtime says which ones those are: its screen classifier is
              // the one producer that leaves `providerCode` unset. A quota error it
              // learned from the CLI's own rate-limit modal or from the session log
              // carries `"quota_live"` (`CLAUDE_QUOTA_LIVE_CODE` in
              // `runtime/src/adapter/claude.rs`), and a codex or opencode one carries
              // the provider's own code (`usageLimitExceeded`, `402`). Codex caps
              // every resumed agent within two seconds of its spawn, so a window
              // keyed on anything narrower drops all of them.
              // Without that distinction this window swallowed genuine caps too,
              // which matters most in the case it looks least like: an account
              // already at its weekly limit caps every agent it spawns within
              // seconds, and a modal-rendered cap dropped here is never re-reported,
              // because answering that modal parks the CLI and a parked CLI emits
              // nothing. The agent then sits idle with an open assignment forever.
              // Time-since-spawn alone cannot tell those two apart; this can.
              //
              // The window still applies to the screen-classified signal, which is
              // where the replay actually arrives, and nothing here rests on row
              // state — `respawnAgent` and scheduled retry dispatch both clear the
              // retry columns before the resumed process paints anything, so a row
              // coming back from a quota park looks untouched by the time its old
              // banner shows up.
              //
              // Deliberately NOT widened to the other error kinds. This exists for
              // Claude's repainted TUI quota banner: screen text being re-read, not
              // a new event. Codex and opencode are event-driven and do not replay,
              // so a `serverOverloaded` twenty seconds after a spawn is a genuine
              // terminal failure — widening this "for symmetry" would silently
              // discard exactly the errors the retry policy exists to recover from.
              const reportedError =
                state === "errored" && signal.state.newState === "errored"
                  ? reportedAgentError(signal.state)
                  : null;
              if (reportedError?.replayableQuota) {
                const spawnRow = await db
                  .select({ lastSpawnAt: agents.lastSpawnAt })
                  .from(agents)
                  .where(generationFence)
                  .limit(1);
                if (
                  isResumeWarmupQuotaReplay(
                    reportedError,
                    spawnRow[0]?.lastSpawnAt ?? null,
                    new Date(),
                  )
                ) {
                  break;
                }
              }
              /**
               * Whether the committed row carries an armed retry marker. The
               * retry-parked resume owns that row and rebinds its running
               * validation pass to the replacement generation, so the errored
               * tail below leaves the pass alone.
               */
              const retryArmedAfterApply = { value: false };
              const dreamingRequestedAt =
                state === "errored" ? null : fencedAgent.dreamingRequestedAt;
              if (state === "errored") {
                // A dream that errored did not complete. Clearing the marker here
                // matches what `AgentExited` and `handleRuntimeSocketClosed` already
                // do for their own flavours of "the dream is over" — this was the one
                // path that left it set. It matters twice over: the dormancy sweep
                // would otherwise wait out its dream timeout on an agent that is
                // never coming back to idle, and `deliverOrQueueToAgent`'s mid-dream
                // branch would keep queueing for an `errored`-with-live-PTY agent
                // instead of taking the direct-to-PTY recovery that shape needs (a
                // quota-blocked agent never settles Idle, so the row would strand).
              }
              // Skip overwrites for either durable process fence. nudge_loop is
              // state-qualified because its marker becomes stale after an exit;
              // execution_repo_invalidated is deliberately marker-only and stays
              // fenced across socket-close and out-of-order state transitions.
              /**
               * The one outcome every non-idle branch produces. Assigned rather
               * than mutated from inside a callback so its narrowing survives
               * into the fallback below.
               */
              let applied: OrderedStateApply<{
                transition: TaskPresentationMutationResult | LifecycleAppendResult<void>;
                event?: typeof events.$inferSelect;
                fenceEvents?: (typeof events.$inferSelect)[];
              }>;
              const consumedDelivery = { value: false };
              const stateApplyIdentity = stateSignalIdentity(
                agentId,
                fencedAgent.taskId,
                fencedAgent.state,
                state,
              );
              if (state === "working") {
                // This variant advances (or deliberately leaves) the v6
                // high-water in the capacity/projection transaction. Never
                // fall through to the legacy post-owner advance on a CAS
                // loser, or a replay needed to repair that loser is lost.
                orderedSignalUsesAtomicCommit = orderedSignal !== null;
                applied = await applyLiveAgentStateTransition(
                  db,
                  stateApplyIdentity,
                  "signals.agent-state.working",
                  {
                    runtimeId,
                    agentId,
                    expectedExecutionGeneration: signalGeneration,
                    values: {},
                    capacity: { kind: "unreserved" },
                    liveState: "working",
                    authority,
                    runtimeEvidence: true,
                  },
                  async ({ tx, agent }) => {
                    const obsolete =
                      declineObsoleteStateSignal(agent) ?? (await declineStaleStream(tx));
                    if (obsolete) return obsolete;
                    const workingNow = new Date();
                    const turnEpoch = signal.turnEpoch ?? agent.turnEpoch;
                    consumedDelivery.value = await consumeStateDelivery(tx);
                    // The next rest cycle cannot park on a stamp older than this input.
                    const rearmDream =
                      consumedDelivery.value &&
                      (await consumptionRearmsReviewDream(tx, agent, workingNow));
                    const transition = await mutateTaskPresentationInTransaction(
                      tx,
                      {
                        taskId: agent.taskId,
                        commandId: `${ctx.signalId}:agent-state`,
                        kind: "recompute_projections",
                        ingress: "runtime_signal",
                        payloadHash: hashTaskStatePayload({ signalId: ctx.signalId }),
                      },
                      serializeProjectionMutationInput({
                        ownerMutations: [
                          {
                            ownerKind: "agent",
                            ownerId: agentId,
                            ...(!LIVE_AGENT_STATES.includes(agent.state as never)
                              ? { liveTransitionRoute: "runtime_state_signal" as const }
                              : {}),
                            expected: {
                              runtimeId: agent.runtimeId,
                              executionGeneration: agent.executionGeneration,
                              turnIncarnationId: agent.turnIncarnationId,
                              state: agent.state,
                              errorType: agent.errorType,
                              errorCoordinatorNotifiedAt: agent.errorCoordinatorNotifiedAt,
                              retryNotBefore: agent.retryNotBefore,
                              retryReason: agent.retryReason,
                              lastErrorKind: agent.lastErrorKind,
                              lastErrorProviderCode: agent.lastErrorProviderCode,
                              lastErrorMessage: agent.lastErrorMessage,
                              lastErrorAt: agent.lastErrorAt,
                              dreamingRequestedAt: agent.dreamingRequestedAt,
                              ...(rearmDream
                                ? { lastDreamCompletedAt: agent.lastDreamCompletedAt }
                                : {}),
                              stoppedAt: agent.stoppedAt,
                              runningMs: agent.runningMs,
                              runningSince: agent.runningSince,
                              turnEpoch: agent.turnEpoch,
                              runtimeObservedState: agent.runtimeObservedState,
                              runtimeObservedAt: canonicalOwnerMutationDate(
                                agent.runtimeObservedAt,
                              ),
                              runtimeObservedSpawnIncarnationId:
                                agent.runtimeObservedSpawnIncarnationId,
                              runtimeObservedTurnEpoch: agent.runtimeObservedTurnEpoch,
                            },
                            changes: {
                              runtimeId: agent.runtimeId,
                              executionGeneration: agent.executionGeneration,
                              turnIncarnationId: agent.turnIncarnationId,
                              state,
                              errorType: agent.errorType,
                              errorCoordinatorNotifiedAt: null,
                              // The agent is running again, so nothing is armed and
                              // the last error is history. Detail clears with the
                              // marker, always.
                              retryNotBefore: null,
                              retryReason: null,
                              lastErrorKind: null,
                              lastErrorProviderCode: null,
                              lastErrorAt: null,
                              lastErrorMessage: null,
                              dreamingRequestedAt: agent.dreamingRequestedAt,
                              ...(rearmDream ? { lastDreamCompletedAt: null } : {}),
                              ...projectedRuntimeAgentTiming(agent, state, workingNow),
                              turnEpoch,
                              runtimeObservedState: state,
                              runtimeObservedAt: canonicalOwnerMutationDate(workingNow),
                              runtimeObservedSpawnIncarnationId:
                                signal.spawnIncarnationId ?? agent.turnIncarnationId,
                              runtimeObservedTurnEpoch: signal.turnEpoch ?? null,
                            },
                          },
                        ],
                      }),
                    );
                    if (agent.retryNotBefore !== null) await requestTaskDispatch(tx, agent.taskId);
                    return { transition };
                  },
                  // The projection kernel owns the canonical task→state→agent
                  // lock sequence after the runtime capacity lock.
                  {
                    lockAgent: false,
                    declineBeforeAdmission: (agent) =>
                      agent.state === "errored" && isSpawnFailureFence(agent.errorType)
                        ? declineAgentLiveTransition("spawn_failure_fence")
                        : null,
                    taskCardReservation: admittedTaskCard(fencedAgent.taskId)?.reservation,
                    ownerRows: signalOwnerLocks?.rows,
                  },
                );
              } else if (
                fencedAgent.errorType !== EXECUTION_REPO_INVALIDATED &&
                !(
                  fencedAgent.state === "errored" &&
                  (fencedAgent.errorType === "nudge_loop" ||
                    isSpawnFailureFence(fencedAgent.errorType))
                )
              ) {
                const now = new Date();
                {
                  if (state === "dreaming") {
                    orderedSignalUsesAtomicCommit = orderedSignal !== null;
                    applied = await applyLiveAgentStateTransition(
                      db,
                      stateApplyIdentity,
                      `signals.agent-state.${state}`,
                      {
                        runtimeId,
                        agentId,
                        expectedExecutionGeneration: signalGeneration,
                        values: {},
                        capacity: { kind: "unreserved" },
                        liveState: state,
                        authority,
                        runtimeEvidence: true,
                      },
                      async ({ tx, agent }) => {
                        const obsolete =
                          declineObsoleteStateSignal(agent) ?? (await declineStaleStream(tx));
                        if (obsolete) return obsolete;
                        const turnEpoch = signal.turnEpoch ?? agent.turnEpoch;
                        const transition = await mutateTaskPresentationInTransaction(
                          tx,
                          {
                            taskId: agent.taskId,
                            commandId: `${ctx.signalId}:agent-state`,
                            kind: "recompute_projections",
                            ingress: "runtime_signal",
                            payloadHash: hashTaskStatePayload({ signalId: ctx.signalId }),
                          },
                          serializeProjectionMutationInput({
                            ownerMutations: [
                              {
                                ownerKind: "agent",
                                ownerId: agentId,
                                ...(!LIVE_AGENT_STATES.includes(agent.state as never)
                                  ? { liveTransitionRoute: "runtime_state_signal" as const }
                                  : {}),
                                expected: {
                                  runtimeId: agent.runtimeId,
                                  executionGeneration: agent.executionGeneration,
                                  turnIncarnationId: agent.turnIncarnationId,
                                  turnEpoch: agent.turnEpoch,
                                  state: agent.state,
                                  errorType: agent.errorType,
                                  errorCoordinatorNotifiedAt: agent.errorCoordinatorNotifiedAt,
                                  retryNotBefore: agent.retryNotBefore,
                                  retryReason: agent.retryReason,
                                  lastErrorKind: agent.lastErrorKind,
                                  lastErrorProviderCode: agent.lastErrorProviderCode,
                                  lastErrorMessage: agent.lastErrorMessage,
                                  dreamingRequestedAt: agent.dreamingRequestedAt,
                                  stoppedAt: agent.stoppedAt,
                                  runningMs: agent.runningMs,
                                  runningSince: agent.runningSince,
                                  runtimeObservedState: agent.runtimeObservedState,
                                  runtimeObservedAt: canonicalOwnerMutationDate(
                                    agent.runtimeObservedAt,
                                  ),
                                  runtimeObservedSpawnIncarnationId:
                                    agent.runtimeObservedSpawnIncarnationId,
                                  runtimeObservedTurnEpoch: agent.runtimeObservedTurnEpoch,
                                },
                                changes: {
                                  runtimeId: agent.runtimeId,
                                  executionGeneration: agent.executionGeneration,
                                  turnIncarnationId: agent.turnIncarnationId,
                                  turnEpoch,
                                  state,
                                  errorType: agent.errorType,
                                  errorCoordinatorNotifiedAt: null,
                                  retryNotBefore: agent.retryNotBefore,
                                  retryReason: agent.retryReason,
                                  lastErrorKind: agent.lastErrorKind,
                                  lastErrorProviderCode: agent.lastErrorProviderCode,
                                  lastErrorMessage: agent.lastErrorMessage,
                                  dreamingRequestedAt: agent.dreamingRequestedAt,
                                  ...projectedRuntimeAgentTiming(agent, state, now),
                                  runtimeObservedState: state,
                                  runtimeObservedAt: canonicalOwnerMutationDate(now),
                                  runtimeObservedSpawnIncarnationId:
                                    signal.spawnIncarnationId ?? agent.turnIncarnationId,
                                  runtimeObservedTurnEpoch: signal.turnEpoch ?? null,
                                },
                              },
                            ],
                          }),
                        );
                        return { transition };
                      },
                      {
                        lockAgent: false,
                        taskCardReservation: admittedTaskCard(fencedAgent.taskId)?.reservation,
                        ownerRows: signalOwnerLocks?.rows,
                      },
                    );
                  } else {
                    // Non-live states (idle is handled far above, so this is
                    // `errored`/`unknown`). No capacity admission is involved,
                    // but the row must still be re-read per attempt: `expected`
                    // pins the timing columns, so a mutation built from the row
                    // read before the first attempt loses the identical CAS on
                    // every retry.
                    applied = await applyFencedAgentProjection(
                      db,
                      authority,
                      stateApplyIdentity,
                      "signals.agent-state.fenced",
                      readFencedAgent(agentId, runtimeId, signalGeneration),
                      async ({ tx, agent }) => {
                        // Retirement keeps the execution owner, so a report it raced
                        // past still passes the fences. The row is buried: projecting
                        // `errored` would mark the task degraded, and a retry armed
                        // here would never run because the scan skips retired rows.
                        if (state === "errored" && isRetiredAgent(agent)) return null;
                        const allowsRetry = await runtimeOwnerAllowsRetry(
                          tx as Tx,
                          agent.taskId,
                          signalOwnerLocks?.rows,
                        );
                        const retry = allowsRetry
                          ? armRetryForError(agent, reportedError, now)
                          : { ...CLEARED_RETRY_MARKER, restartAttempts: agent.restartAttempts };
                        const errorDetail = errorDetailFor(agent, reportedError);
                        // The live confirmation of the screen-read cap this
                        // process's transcript already shows records its code
                        // on that occurrence and adds no second transcript row.
                        const confirmation =
                          state === "errored" &&
                          (await confirmsKeptQuotaReport(tx as Tx, agent, reportedError));
                        const lastErrorAt = confirmation
                          ? agent.lastErrorAt
                          : await errorOccurrenceAt(tx as Tx, agent, reportedError, runtimeId, now);
                        // The same error re-sent to carry a delivery id is the
                        // occurrence the transcript already shows.
                        const repeated =
                          reportedError !== null &&
                          repeatsRecordedError(agent, reportedError, {
                            spawnIncarnationId: signal.spawnIncarnationId ?? null,
                            turnEpoch: signal.turnEpoch ?? null,
                          });

                        retryArmedAfterApply.value = retry.retryNotBefore !== null;
                        const transition = await mutateTaskPresentationInTransaction(
                          tx,
                          {
                            taskId: agent.taskId,
                            commandId: `${ctx.signalId}:agent-state`,
                            kind: "recompute_projections",
                            ingress: "runtime_signal",
                            payloadHash: hashTaskStatePayload({ signalId: ctx.signalId }),
                          },
                          serializeProjectionMutationInput({
                            ownerMutations: [
                              {
                                ownerKind: "agent",
                                ownerId: agentId,
                                expected: {
                                  runtimeId: agent.runtimeId,
                                  executionGeneration: agent.executionGeneration,
                                  state: agent.state,
                                  errorType: agent.errorType,
                                  errorCoordinatorNotifiedAt: agent.errorCoordinatorNotifiedAt,
                                  retryNotBefore: agent.retryNotBefore,
                                  retryReason: agent.retryReason,
                                  lastErrorKind: agent.lastErrorKind,
                                  lastErrorProviderCode: agent.lastErrorProviderCode,
                                  lastErrorMessage: agent.lastErrorMessage,
                                  lastErrorAt: agent.lastErrorAt,
                                  restartAttempts: agent.restartAttempts,
                                  dreamingRequestedAt: agent.dreamingRequestedAt,
                                  stoppedAt: agent.stoppedAt,
                                  runningMs: agent.runningMs,
                                  runningSince: agent.runningSince,
                                  runtimeObservedState: agent.runtimeObservedState,
                                  runtimeObservedAt: canonicalOwnerMutationDate(
                                    agent.runtimeObservedAt,
                                  ),
                                  runtimeObservedSpawnIncarnationId:
                                    agent.runtimeObservedSpawnIncarnationId,
                                  runtimeObservedTurnEpoch: agent.runtimeObservedTurnEpoch,
                                },
                                changes: {
                                  runtimeId: agent.runtimeId,
                                  executionGeneration: agent.executionGeneration,
                                  state,
                                  errorType: agent.errorType,
                                  errorCoordinatorNotifiedAt:
                                    state === "errored" ? agent.errorCoordinatorNotifiedAt : null,
                                  ...retry,
                                  ...errorDetail,
                                  lastErrorAt,
                                  dreamingRequestedAt,
                                  ...projectedRuntimeAgentTiming(agent, state, now),
                                  runtimeObservedState: state,
                                  runtimeObservedAt: canonicalOwnerMutationDate(now),
                                  runtimeObservedSpawnIncarnationId:
                                    signal.spawnIncarnationId ?? agent.turnIncarnationId,
                                  runtimeObservedTurnEpoch: signal.turnEpoch ?? null,
                                },
                              },
                            ],
                          }),
                          { presentation: !confirmation && !repeated },
                        );
                        const fenceEvents = allowsRetry
                          ? await armErrorOccurrenceFollowups(tx as Tx, {
                              agent,
                              reported: reportedError,
                              retry,
                              errorDetail,
                              lastErrorAt,
                              armedBy: { kind: "signal" },
                              now,
                            })
                          : [];
                        return { transition, fenceEvents };
                      },
                    );
                  }
                }
              } else {
                // Both markers are durable fences the runtime cannot argue with,
                // so the signal is obsolete rather than pending redelivery.
                applied = {
                  kind: "obsolete",
                  reason:
                    fencedAgent.errorType === EXECUTION_REPO_INVALIDATED
                      ? "execution_repo_invalidated"
                      : isSpawnFailureFence(fencedAgent.errorType)
                        ? "spawn_failure_fence"
                        : "nudge_loop",
                };
              }
              if (applied.kind !== "committed") {
                // The fact is still true and unrecorded. Refuse the ack so the
                // frame is redelivered; never kill a live agent because we lost
                // a database race.
                if (applied.kind === "not_applied") {
                  refuseAck(applied.reason);
                  break;
                }
                const fenced = (await db.select().from(agents).where(generationFence).limit(1))[0];
                if (fenced?.errorType === EXECUTION_REPO_INVALIDATED) {
                  await refireExecutionInvalidationFence(
                    db,
                    fenced,
                    fenced.worktreePath,
                    fenced.executionGeneration,
                    authority,
                    deferRuntimeEffect,
                  );
                  break;
                }
                // Each cause names its own stop reason. Sending the loop-budget
                // string for every blocked transition is how a validator with
                // `system_input_count = 0` got killed two seconds after spawn.
                const stopReason = stopReasonForBlockedState(applied.reason);
                const rid = fenced?.runtimeId;
                if (stopReason && rid && signal.spawnIncarnationId && isRuntimeConnected(rid)) {
                  void sendRuntimeCommandAfterCommit(
                    rid,
                    stopAgentCommand(
                      String(agentId),
                      stopReason,
                      true,
                      signalGeneration,
                      signal.spawnIncarnationId,
                    ),
                    undefined,
                    authority,
                    (err) => {
                      console.warn(
                        `[signals] re-stop agent ${String(agentId)} on state change:`,
                        err,
                      );
                    },
                  );
                }
                break;
              }
              if (state === "working") acknowledgeRuntimeSignalAtCommit();
              await publishProjectionAfterCommit(applied.value.transition, authority, db);
              for (const event of applied.value.fenceEvents ?? [])
                await publishEventAfterCommit(event);
              if (consumedDelivery.value) {
                await runAdmittedSignalTransaction((tx) => requestDispatch(tx, runtimeId));
              }
              // Notify coordinator about errored workers
              if (state === "errored") {
                await runAdmittedSignalTransaction((tx) => requestDispatch(tx, runtimeId));
                // An armed retry resumes the worker on its own, so the coordinator
                // hears only about errors that need it: a spent budget, a quota
                // with no reset time, and errors only a user can clear. The
                // nudge-loop breaker notifies through its own call.
                if (!retryArmedAfterApply.value && !applied.value.fenceEvents?.length) {
                  await maybeNotifyCoordinatorForWorkerSignal(signal, authority, db);
                }
                // A validator mid-pass that errored for good loses its pass. One
                // with an armed retry marker keeps it: the retry-parked resume
                // rebinds the running pass to the replacement generation.
                if (!retryArmedAfterApply.value && !applied.value.fenceEvents?.length) {
                  await failRunningValidationsForAgent(
                    db,
                    agentId,
                    signalGeneration,
                    authority,
                    receiptTx !== undefined,
                    deferRuntimeEffect,
                    getDb(),
                  );
                }
              }
            }
          }
          const aid = Number.parseInt(signal.agentId, 10);
          if (!Number.isNaN(aid) && receiptTx === undefined) {
            runInBackground("maybeProbeClaudeUsage", async () => {
              await maybeProbeClaudeUsage(getDb(), runtimeId, aid, signal, authority).catch(
                (err) => {
                  console.warn("[signals] maybeProbeClaudeUsage:", err);
                },
              );
            });
          }
          break;
        }
        case "InputDeliveryDropped": {
          const agentId = Number.parseInt(signal.agentId, 10);
          if (Number.isNaN(agentId) || signal.spawnIncarnationId === undefined) break;
          const signalGeneration = signal.executionGeneration ?? 0;
          let replacementEvents = new EmittedSystemInputs();
          const removed = await withTaskTerminalLeaseRetry(db, () =>
            runSignalFenced(db, async (tx) => {
              replacementEvents = new EmittedSystemInputs();
              const [agent] = await tx
                .select({
                  taskId: agents.taskId,
                  executionGeneration: agents.executionGeneration,
                  spawnIncarnationId: agents.turnIncarnationId,
                })
                .from(agents)
                .where(and(eq(agents.id, agentId), eq(agents.runtimeId, runtimeId)))
                .for("update")
                .limit(1);
              if (
                agent?.executionGeneration !== signalGeneration ||
                agent.spawnIncarnationId !== signal.spawnIncarnationId
              ) {
                return null;
              }
              let removedAny = false;
              const events: NonNullable<Awaited<ReturnType<typeof insertTaskEventRow>>>[] = [];
              for (const deliveryAttemptId of signal.deliveryAttemptIds) {
                const [row] = await tx
                  .select({ id: pendingAgentInputs.id })
                  .from(pendingAgentInputs)
                  .where(
                    and(
                      eq(pendingAgentInputs.targetAgentId, agentId),
                      eq(pendingAgentInputs.deliveryAttemptId, deliveryAttemptId),
                      eq(pendingAgentInputs.sentSpawnIncarnationId, signal.spawnIncarnationId),
                    ),
                  )
                  .limit(1);
                if (!row) continue;
                const result = await terminallyRemovePendingInput(tx, {
                  identity: {
                    id: row.id,
                    deliveryAttemptId,
                    sentSpawnIncarnationId: signal.spawnIncarnationId,
                  },
                  reason: "dropped",
                  runtimeCopySettled: true,
                  cause: "refused",
                  restoreCoveredNotices: replacementEvents,
                  replacementFailure: {
                    executionGeneration: signalGeneration,
                    spawnIncarnationId: signal.spawnIncarnationId,
                    error: "runtime dropped initial assignment before consumption",
                    commandId: `input-delivery-dropped:${deliveryAttemptId}`,
                    parentLocks: signalOwnerLocks?.replacementStartFailureParentLocks ?? undefined,
                    emitted: replacementEvents,
                  },
                });
                if (result.removed) removedAny = true;
                if (result.failureEvent) events.push(result.failureEvent);
              }
              if (removedAny)
                await armTaskQuiescence(tx, agent.taskId, { owners: signalOwnerLocks?.rows });
              return { events };
            }),
          );
          for (const event of removed?.events ?? []) {
            await publishTaskEventAfterCommit(db, event, authority);
          }
          await replacementEvents.publish(db, authority);
          break;
        }
        case "InputSent": {
          acknowledgeRuntimeSignalAtCommit();
          const eventWritten = await eventForAgentSignal(
            db,
            signal,
            "InputSent",
            runtimeId,
            authority,
            deferRuntimeEffect,
            signalOwnerLocks?.rows,
          );
          // A superseded publication fence is terminal for this receipt. The
          // acknowledgement writers below must never run merely because the
          // earlier helper represented its no-op as `undefined`.
          if (!eventWritten) break;
          break;
        }
        case "AgentExited": {
          acknowledgeRuntimeSignalAtCommit();
          const agentId = Number.parseInt(signal.agentId, 10);
          if (!Number.isNaN(agentId)) {
            // Capture the exact process owner before projecting the exit. A
            // user stop commits its intentional-stop marker and lifecycle
            // request before the runtime command, so the later exit follow-up
            // can distinguish it from an unexpected coordinator loss.
            const priorRows = signalOwnerLocks?.rows?.usable
              ? [signalOwnerLocks.rows.agent]
              : await db.select().from(agents).where(eq(agents.id, agentId)).limit(1);
            // Agent ids are reused across resets; delayed terminal cleanup from
            // an old supervisor cannot mutate its replacement's durable row.
            const exitGeneration = signal.executionGeneration ?? 0;
            const prior = priorRows[0];
            if (!prior) break;
            if (prior.executionGeneration !== exitGeneration) {
              break;
            }
            // origin/main: within a surviving execution incarnation, an exit
            // from a replaced spawn attempt is likewise inert.
            if (
              signal.spawnIncarnationId !== undefined &&
              prior.turnIncarnationId !== signal.spawnIncarnationId
            ) {
              break;
            }
            if (signal.spawnIncarnationId !== undefined) {
              const pauseExit = await runOwnerSavepoint(async (tx) => {
                await assertOwnerSession(tx);
                await lockLifecycleTaskPrefix(tx, prior.taskId);
                const [owner] = await tx
                  .select()
                  .from(agents)
                  .where(eq(agents.id, agentId))
                  .for("update");
                if (
                  !owner ||
                  owner.runtimeId !== runtimeId ||
                  owner.executionGeneration !== exitGeneration ||
                  owner.turnIncarnationId !== signal.spawnIncarnationId
                )
                  return null;
                const stop = await findTaskPauseStop(tx, {
                  agentId,
                  runtimeId,
                  executionGeneration: exitGeneration,
                  spawnIncarnationId: signal.spawnIncarnationId,
                });
                if (
                  !stop &&
                  !(await readTaskExecutionPaused(tx, { taskId: owner.taskId, agentId }))
                )
                  return null;
                const payload = agentLifecyclePayloadForSignal(signal, runtimeId);
                if (!payload) return null;
                const lifecycle = await appendRuntimeAgentLifecycle(tx, {
                  taskId: owner.taskId,
                  taskCard: admittedTaskCard(owner.taskId),
                  agentId,
                  signalId: ctx.signalId,
                  payload,
                  agentAlreadyLocked: true,
                });
                await settleRuntimeStopsFromExit(tx, lifecycle.event);
                if (stop)
                  await settleTaskPauseStopEvidence(tx, stop, {
                    kind: "exited",
                    id: lifecycle.event.id,
                  });
                else
                  await unclaimPendingInputsForIncarnation(tx, agentId, signal.spawnIncarnationId);
                if (lifecycle.applied)
                  await settleExitedIncarnationInputs(tx, agentId, signal.spawnIncarnationId);
                const wireEvent = lifecycle.applied
                  ? await insertAgentSignalEventInTransaction(
                      tx,
                      signal,
                      "AgentExited",
                      owner.taskId,
                      agentId,
                    )
                  : undefined;
                return { lifecycle, wireEvent };
              });
              if (pauseExit) {
                await publishLifecycleAfterCommit(
                  [pauseExit.lifecycle.publicationIntent],
                  authority,
                );
                if (pauseExit.wireEvent) await publishEventAfterCommit(pauseExit.wireEvent);
                break;
              }
            }
            // Exact recycle exits share the stop's terminal owner mutation. The
            // receipt remains durable; continuation belongs only to the stop.
            if (
              prior.validatorRecycleToken ===
              `validator:${String(agentId)}:recycle:${String(exitGeneration)}`
            ) {
              const recycle = await runOwnerSavepoint(async (tx) => {
                await assertOwnerSession(tx);
                const [stopRow] = await tx
                  .select({
                    effect: taskEffects,
                    clock: sql`clock_timestamp()`.mapWith(taskEffects.leaseExpiresAt),
                  })
                  .from(taskEffects)
                  .where(
                    and(
                      eq(taskEffects.taskId, prior.taskId),
                      eq(taskEffects.effectKind, "runtime_stop"),
                      eq(taskEffects.agentId, String(agentId)),
                      eq(taskEffects.runtimeId, runtimeId),
                      eq(taskEffects.executionGeneration, exitGeneration),
                      sql`${taskEffects.payload}->>'validatorRecycleToken' = ${prior.validatorRecycleToken}`,
                      inArray(taskEffects.state, ["pending", "leased", "ambiguous", "succeeded"]),
                    ),
                  )
                  .for("update")
                  .limit(1);
                if (!stopRow) return false;
                const stop = stopRow.effect;
                const outcome = await confirmValidatorRecycleStop(tx, stop, {
                  lockedOwner: signalOwnerLocks?.rows?.usable ? prior : undefined,
                  lockedTerminalOwner: signalOwnerLocks?.rows?.usable
                    ? signalOwnerLocks.rows.state.phase === "closed"
                    : undefined,
                  lockedEffect: stop,
                  lockedClock: stopRow.clock,
                });
                if (outcome === "not_applicable") return false;
                // An exact exit ends ACK uncertainty. Never steal a live lease;
                // its handler can consume the same proof after its wait ends.
                if (stop.state === "ambiguous")
                  await tx
                    .update(taskEffects)
                    .set({
                      state: "pending",
                      leaseToken: null,
                      leaseExpiresAt: null,
                      availableAt: dbNow(),
                      lastError: null,
                      ambiguityDetail: null,
                      ambiguousAt: null,
                    })
                    .where(and(eq(taskEffects.id, stop.id), eq(taskEffects.state, "ambiguous")));
                return true;
              });
              if (recycle) break;
            }
            const priorState = prior.state;
            const executionInvalidated = prior.errorType === "execution_repo_invalidated";
            const nudgeLoopTripped = prior.state === "errored" && prior.errorType === "nudge_loop";
            const spawnFailed = isSpawnFailureFence(prior.errorType);
            // User-recovery fences survive process loss and keep the owner errored.
            // Capture resumeNudgePending when the agent was `working` at exit — this
            // is the AgentExited-path counterpart of the handleRuntimeSocketClosed
            // capture. On a runtime redeploy either path can win the race to flip
            // working→unknown; without this, an AgentExited that wins would drop the
            // "was working" signal and the resumed agent would get no continue nudge.
            // Only ever SET true (never clears) so it can't clobber a flag the
            // socket-close path already set.
            const tid = prior.taskId;
            const exitNow = new Date();
            let committedExit;
            let exitNotApplied: string | undefined;
            for (let attempt = 0; attempt < ORDERED_STATE_ATTEMPTS; attempt += 1) {
              try {
                committedExit = await runOwnerSavepoint(async (tx) => {
                  await assertOwnerSession(tx);
                  // Re-read under the fence. `expected` below pins the timing and
                  // lifecycle columns, so a mutation built from the row captured
                  // before a losing attempt would lose the identical CAS on every
                  // remaining attempt.
                  const [live] = signalOwnerLocks?.rows?.usable
                    ? [signalOwnerLocks.rows.agent]
                    : await tx
                        .select()
                        .from(agents)
                        .where(
                          and(
                            eq(agents.id, agentId),
                            eq(agents.executionGeneration, exitGeneration),
                          ),
                        )
                        .limit(1);
                  if (!live) return undefined;
                  if (
                    live.runtimeId !== runtimeId ||
                    (signal.spawnIncarnationId !== undefined &&
                      live.turnIncarnationId !== signal.spawnIncarnationId)
                  ) {
                    return undefined;
                  }
                  const liveExecutionInvalidated = live.errorType === EXECUTION_REPO_INVALIDATED;
                  const liveNudgeLoopTripped =
                    live.state === "errored" && live.errorType === "nudge_loop";
                  const liveFenced =
                    liveExecutionInvalidated ||
                    liveNudgeLoopTripped ||
                    isSpawnFailureFence(live.errorType);
                  const nextState = liveFenced ? "errored" : "unknown";
                  const processStopPredicate = and(
                    eq(taskEffects.target, String(agentId)),
                    live.turnIncarnationId === null
                      ? isNull(taskEffects.spawnIncarnationId)
                      : eq(taskEffects.spawnIncarnationId, live.turnIncarnationId),
                  );
                  const idleStopPredicate = and(
                    eq(taskEffects.agentId, String(agentId)),
                    eq(taskEffects.spawnIncarnationId, live.turnIncarnationId ?? ""),
                    sql`${taskEffects.payload}->>'reason' = ${IDLE_TTL_STOP_REASON}`,
                  );
                  const stopOwners = await tx
                    .select({
                      effect: taskEffects,
                      process: sql<boolean>`coalesce(${processStopPredicate}, false)`,
                      idle: sql<boolean>`coalesce(${idleStopPredicate}, false)`,
                    })
                    .from(taskEffects)
                    .where(
                      and(
                        eq(taskEffects.taskId, tid),
                        eq(taskEffects.effectKind, "runtime_stop"),
                        eq(taskEffects.runtimeId, runtimeId),
                        eq(taskEffects.executionGeneration, live.executionGeneration),
                        // A dispatched idle stop the lost-runtime sweep killed
                        // still names this exit as the rest's exit.
                        or(
                          ne(taskEffects.state, "dead"),
                          and(idleStopPredicate, isNotNull(taskEffects.dispatchedAt)),
                        ),
                        or(processStopPredicate, idleStopPredicate),
                      ),
                    );
                  const exactProcessStop = stopOwners.find((row) => row.process)?.effect;
                  const idleStop = stopOwners.find((row) => row.idle)?.effect;
                  const idleInterrupted =
                    idleStop !== undefined && (await idleRestStopInterrupted(tx, idleStop));
                  const clearedRetryOnExit = exactProcessStop
                    ? {
                        retryNotBefore: live.retryNotBefore,
                        retryReason: live.retryReason,
                      }
                    : retryMarkerAfterProcessLoss(live);
                  const userStopped =
                    !liveExecutionInvalidated &&
                    live.intentionalStopAt !== null &&
                    live.stopReason === "user_stop";
                  const manualReplacement = stopOwners.some(
                    (row) =>
                      row.process &&
                      row.effect.state !== "dead" &&
                      isManualReplacementStop(row.effect),
                  );
                  let captureValidatorLoss =
                    idleStop === undefined &&
                    !manualReplacement &&
                    (userStopped ||
                      (!isRuntimeSocketDraining(ctx.ws) &&
                        clearedRetryOnExit.retryNotBefore === null));
                  if (captureValidatorLoss) {
                    // An earlier exact exit has already decided what the process
                    // owned. A disconnect or PID-null observation is not that proof.
                    const [priorExit] = await tx
                      .select({ id: events.id })
                      .from(events)
                      .where(
                        and(
                          eq(events.lifecycleTaskId, tid),
                          eq(events.lifecycleAgentId, agentId),
                          eq(events.lifecycleSubjectKind, "agent"),
                          eq(events.source, "runtime"),
                          eq(events.eventType, "AgentLifecycleExited"),
                          sql`${events.payload}->>'executionGeneration' = ${String(exitGeneration)}`,
                          sql`${events.payload}->>'runtimeId' IS NOT DISTINCT FROM ${runtimeId}`,
                          sql`${events.payload}->>'spawnIncarnationId' IS NOT DISTINCT FROM ${live.turnIncarnationId}`,
                          sql`${events.payload}->>'streamObsoleteReason' IS NULL`,
                        ),
                      )
                      .limit(1);
                    captureValidatorLoss =
                      priorExit === undefined &&
                      !(await findRetirementLossWitness(tx, {
                        taskId: tid,
                        agentId,
                        executionGeneration: exitGeneration,
                        runtimeId,
                        spawnIncarnationId: live.turnIncarnationId,
                      }));
                  }
                  const transition = await mutateTaskPresentationInTransaction(
                    tx,
                    {
                      taskId: tid,
                      commandId: `${ctx.signalId}:agent-exited`,
                      kind: "recompute_projections",
                      ingress: "runtime_signal",
                      payloadHash: hashTaskStatePayload({ signalId: ctx.signalId }),
                    },
                    serializeProjectionMutationInput({
                      ownerMutations: [
                        {
                          ownerKind: "agent",
                          ownerId: agentId,
                          expected: {
                            runtimeId: live.runtimeId,
                            executionGeneration: live.executionGeneration,
                            turnIncarnationId: live.turnIncarnationId,
                            state: live.state,
                            pid: live.pid,
                            errorType: live.errorType,
                            errorCoordinatorNotifiedAt: live.errorCoordinatorNotifiedAt,
                            retryNotBefore: live.retryNotBefore,
                            retryReason: live.retryReason,
                            intentionalStopAt: live.intentionalStopAt,
                            stopReason: live.stopReason,
                            dreamingRequestedAt: live.dreamingRequestedAt,
                            dreamingQueuedAt: live.dreamingQueuedAt,
                            resumeNudgePending: live.resumeNudgePending,
                            stoppedAt: live.stoppedAt,
                            runningMs: live.runningMs,
                            runningSince: live.runningSince,
                            runtimeObservedState: live.runtimeObservedState,
                            runtimeObservedAt: canonicalOwnerMutationDate(live.runtimeObservedAt),
                            runtimeObservedSpawnIncarnationId:
                              live.runtimeObservedSpawnIncarnationId,
                            runtimeObservedTurnEpoch: live.runtimeObservedTurnEpoch,
                          },
                          changes: {
                            runtimeId: live.runtimeId,
                            executionGeneration: live.executionGeneration,
                            turnIncarnationId: live.turnIncarnationId,
                            state: nextState,
                            pid: null,
                            errorType: liveFenced ? live.errorType : null,
                            errorCoordinatorNotifiedAt: liveFenced
                              ? live.errorCoordinatorNotifiedAt
                              : null,
                            // The process is gone, so the marker decision is
                            // `retryMarkerAfterProcessLoss` — drop a non-quota
                            // retry, keep a quota park because it is the
                            // reconnect fence. Same helper as the socket-close
                            // path, which faces the identical loss.
                            ...clearedRetryOnExit,
                            intentionalStopAt: liveExecutionInvalidated
                              ? (live.intentionalStopAt ?? exitNow)
                              : live.intentionalStopAt,
                            stopReason: liveExecutionInvalidated
                              ? EXECUTION_REPO_INVALIDATED
                              : live.stopReason,
                            dreamingRequestedAt: null,
                            dreamingQueuedAt: idleStop ? live.dreamingQueuedAt : null,
                            resumeNudgePending:
                              !liveFenced && (live.state === "working" || idleInterrupted)
                                ? true
                                : live.resumeNudgePending,
                            runtimeObservedState: "unknown",
                            runtimeObservedAt: canonicalOwnerMutationDate(exitNow),
                            runtimeObservedSpawnIncarnationId:
                              signal.spawnIncarnationId ?? live.turnIncarnationId,
                            runtimeObservedTurnEpoch: null,
                            ...projectedRuntimeAgentTiming(live, nextState, exitNow),
                          },
                        },
                      ],
                    }),
                    // Idle-rest card writes preserve tasks.updated_at for the dormancy TTL.
                    { touchUpdatedAt: !(idleStop !== undefined && isReversibleIdleRest(live)) },
                  );
                  if (
                    "status" in transition &&
                    transition.applied &&
                    signal.spawnIncarnationId !== undefined
                  ) {
                    const [terminalOwner] = await tx
                      .select({
                        runtimeId: agents.runtimeId,
                        executionGeneration: agents.executionGeneration,
                        incarnation: agents.turnIncarnationId,
                        terminal: agents.runtimeSpawnTerminalIncarnationId,
                        pid: agents.pid,
                      })
                      .from(agents)
                      .where(eq(agents.id, agentId))
                      .limit(1);
                    if (
                      terminalOwner?.pid === null &&
                      terminalOwner.runtimeId === runtimeId &&
                      terminalOwner.executionGeneration === exitGeneration &&
                      terminalOwner.incarnation === signal.spawnIncarnationId &&
                      terminalOwner.terminal !== null &&
                      terminalOwner.terminal === signal.spawnIncarnationId
                    ) {
                      // Exact process death releases its unresolved start owner,
                      // including an accepted reservation cancelled before Spawned.
                      const start = await lockOpenRuntimeStartEffect(tx, {
                        taskId: tid,
                        runtimeId,
                        agentId,
                        executionGeneration: exitGeneration,
                        spawnIncarnationId: signal.spawnIncarnationId,
                      });
                      if (
                        start &&
                        !(await killFailedRuntimeStartEffect(
                          tx,
                          start,
                          "Runtime confirmed predecessor process exited",
                        ))
                      )
                        throw new AgentExitedRecoveryOwnerUnavailableError();
                    }
                    await settleRuntimeStopsFromExit(tx, transition.event);
                  }
                  if (idleStop && isReversibleIdleRest(live)) {
                    // Exact process death ends uncertainty for unconsumed claims of this incarnation.
                    await unclaimPendingInputsForIncarnation(
                      tx,
                      agentId,
                      live.turnIncarnationId ?? "",
                    );
                    await settleIdleRestStopFromExit(tx, live);
                    const resumeEvent = (await recoverIdleRestInterruptedTurn(tx, live))?.event;
                    if (resumeEvent && deferRuntimeEffect)
                      deferRuntimeEffect(async () => {
                        await publishInsertedTaskEvent(getDb(), resumeEvent);
                      });
                  }
                  // The process-loss projection, recovered deliveries, and their
                  // spawn owner share this receipt commit. The armer follows the
                  // kernel transition so task locks stay ahead of agent locks.
                  // Idle-bound reminders of this incarnation die with it.
                  const exitedInputs = await settleExitedIncarnationInputs(
                    tx,
                    agentId,
                    signal.spawnIncarnationId ?? live.turnIncarnationId,
                  );
                  let spawnRecoveryOwner: ArmedAgentSpawnRepair | undefined;
                  if (exitedInputs.startDemand && signal.spawnIncarnationId !== undefined) {
                    if (
                      idleStop &&
                      isReversibleIdleRest(live) &&
                      (await tx.select().from(tasks).where(eq(tasks.id, tid)).limit(1)).every(
                        (task) => !hasConversationRetention(task),
                      )
                    ) {
                      spawnRecoveryOwner =
                        (await armAgentSpawnRepairInTransaction(tx, {
                          taskId: tid,
                          agentId,
                          executionGeneration: live.executionGeneration,
                          restartBudget: "none",
                        })) ?? undefined;
                    }
                    const taskState = await resolveTaskState(tx, tid, {
                      repairForProposal: true,
                    });
                    const eligible =
                      !liveExecutionInvalidated &&
                      live.state !== "unknown" &&
                      live.intentionalStopAt === null &&
                      live.stopReason === null &&
                      live.shutdownRequestedAt === null &&
                      live.errorType !== "nudge_loop" &&
                      !isSpawnFailureFence(live.errorType) &&
                      (live.retryNotBefore === null || live.retryNotBefore < exitNow) &&
                      live.autoStartCount < AUTO_START_MAX &&
                      taskState !== null &&
                      taskState.phase !== "closed" &&
                      taskState.phase !== "assess";
                    if (eligible && exactProcessStop === undefined) {
                      // A crash exit: the replacement is error recovery and
                      // spends budget even though the row is already `unknown`.
                      const armed = await armAgentSpawnRepairInTransaction(tx, {
                        taskId: tid,
                        agentId,
                        executionGeneration: live.executionGeneration,
                        restartBudget: "charge",
                      });
                      if (armed === null) {
                        throw new AgentExitedRecoveryOwnerUnavailableError();
                      }
                      spawnRecoveryOwner = armed;
                    }
                  }
                  if ("status" in transition) {
                    const [origin] = usableRuntimeSignalOwners(tx, signalOwnerLocks?.rows)
                      ? [signalOwnerLocks.rows.state]
                      : await tx
                          .select({
                            cycle: taskStates.cycle,
                          })
                          .from(taskStates)
                          .where(eq(taskStates.taskId, tid))
                          .limit(1);
                    if (!origin) throw new Error(`Task ${tid} has no lifecycle projection`);
                    if (transition.applied && captureValidatorLoss) {
                      // The held owner task lock orders this snapshot against
                      // both a user's Start and every pass admission.
                      await armValidatorRestartLoss(tx, {
                        taskId: tid,
                        originCycle: origin.cycle,
                        agentId,
                        executionGeneration: exitGeneration,
                        ownerId: `exit:${transition.event.id}`,
                        mode: "exit",
                        reason:
                          live.state === "errored"
                            ? `the validator agent errored: ${describeAgentErrorState(live)}`
                            : "the validator agent became unavailable",
                      });
                    }
                    const exitRepairEffectId = ulid();
                    await tx
                      .insert(taskEffects)
                      .values({
                        id: exitRepairEffectId,
                        originKey: `lifecycle:${transition.event.id}`,
                        taskId: tid,
                        effectKind: "db_repair",
                        target: String(agentId),
                        availableAt: dbNow(),
                        originCycle: origin.cycle,
                        payload: {
                          repairKey: runtimeAgentExitRepairKey(transition.event.id),
                          validatorLossCaptured: true,
                        },
                      })
                      .onConflictDoNothing();
                    wakeDueWorkJobs(["socket-free-effects"]);
                    // runtime_agent_exit is socket-free; its durable job needs no runtime recipient lookup.
                    // Quiescence preparation (dream/gardening) runs in the durable
                    // job, never in this receipt or its exit follow-up. Idle-rest
                    // exits keep the follow-up's exclusion.
                    if (idleStop === undefined)
                      await armTaskQuiescence(tx, tid, { owners: signalOwnerLocks?.rows });
                  }
                  await requestTaskDispatch(tx, tid, { runtimeIds: [runtimeId] });
                  // The exit's transcript row publishes in its commit's group.
                  const exitWireEvent =
                    "wireEvent" in transition ? transition.wireEvent : undefined;
                  const wireEventCollected =
                    exitWireEvent !== undefined && hasDispatchCollection(tx);
                  const preparedExit =
                    "status" in transition &&
                    prepareLifecycleAfterCommit([transition.publicationIntent]);
                  if (exitWireEvent !== undefined && wireEventCollected) {
                    if (preparedExit)
                      collectPostcommitPublication(
                        tx,
                        `task-event:${exitWireEvent.id}`,
                        async (root) => {
                          await publishInsertedTaskEventToUi(root, exitWireEvent);
                        },
                      );
                    else await collectTaskEventPublication(tx, exitWireEvent);
                  }
                  return {
                    transition,
                    wireEventCollected,
                    // Idle-rest settlement authorizes recovery in this receipt. Other exits
                    // require crash and validation settlement in the durable exit followup.
                    spawnRecoveryOwner:
                      idleStop && isReversibleIdleRest(live) ? spawnRecoveryOwner : undefined,
                  };
                });
                break;
              } catch (error) {
                if (
                  !(error instanceof TaskOwnerMutationConflictError) &&
                  !(error instanceof AgentExitedRecoveryOwnerUnavailableError)
                )
                  throw error;
                if (signalOwnerLocks?.rows) signalOwnerLocks.rows.usable = false;
                if (attempt === ORDERED_STATE_ATTEMPTS - 1) exitNotApplied = "owner_cas_conflict";
              }
            }
            if (exitNotApplied !== undefined) {
              logStateDecision({
                subject: "agent",
                subjectId: agentId,
                decision: "not_applied",
                reason: exitNotApplied,
                site: "signals.agent-exited",
                runtimeId,
                agentId,
                taskId: tid,
                signalId: ctx.signalId,
                signalType: signal.type,
                streamEpoch: orderedSignal?.streamEpoch ?? null,
                stateSequence: orderedSignal?.stateSequence ?? null,
                executionGeneration: exitGeneration,
                from: priorState,
                to: executionInvalidated || nudgeLoopTripped || spawnFailed ? "errored" : "unknown",
              });
              if (receiptTx !== undefined) {
                throw new OrderedStateNotAppliedError(exitNotApplied, agentId);
              }
              break;
            }
            if (!committedExit) break;
            const recoveryOwner = committedExit.spawnRecoveryOwner;
            if (recoveryOwner) {
              await runRuntimeEffect(async () => {
                await dispatchAgentSpawnRepair(getDb(), recoveryOwner.effectId);
              });
            }
            if (
              !committedExit.wireEventCollected &&
              "wireEvent" in committedExit.transition &&
              committedExit.transition.wireEvent
            ) {
              const wireEvent = committedExit.transition.wireEvent;
              await runRuntimeEffect(async () => {
                await publishInsertedTaskEvent(getDb(), wireEvent);
              });
            }
            await rearmPendingInputClaimsForAgent(db, agentId, authority, signalOwnerLocks?.rows);
            // The exit is the moment the row becomes eligible: this commit is
            // what writes `unknown`/`errored`, and `agentWorkspaceIsRetired`
            // reads nothing else. Every path that ends an agent — a coordinator
            // `stop_agent` after its dream, a shutdown that timed out, a plain
            // crash on a task that has since closed — arrives here, so this one
            // call replaces the per-branch ones that used to run a second too
            // early. `cleanWorkspaceIfRetired` re-reads the row, so a resurrection
            // between commit and effect still declines.
            void cleanWorkspaceAfterCommit(agentId);
          }
          break;
        }
        case "AgentInactivityObserved": {
          const hbAgentId = Number.parseInt(signal.agentId, 10);
          if (!Number.isNaN(hbAgentId)) {
            const row = await db.select().from(agents).where(eq(agents.id, hbAgentId)).limit(1);
            if (row[0]?.shutdownRequestedAt) {
              const elapsed = Date.now() - row[0].shutdownRequestedAt.getTime();
              if (elapsed > 120_000) {
                const rid = row[0].runtimeId;
                if (rid && row[0].turnIncarnationId !== null && isRuntimeConnected(rid)) {
                  void sendRuntimeCommandAfterCommit(
                    rid,
                    stopAgentCommand(
                      String(hbAgentId),
                      "shutdown timeout",
                      true,
                      signal.executionGeneration ?? 0,
                      row[0].turnIncarnationId,
                    ),
                    undefined,
                    authority,
                    (err) => {
                      console.warn(
                        `[signals] stop agent ${String(hbAgentId)} on inactivity observation:`,
                        err,
                      );
                    },
                  );
                  // No workspace clean here either, and for the same reason as
                  // the dreaming branch: an inactivity observation says the agent
                  // stopped answering, not that its row stopped. It is still
                  // `working` or `idle` at this point, so the clean would only
                  // answer "not claimed". It runs on the exit this stop causes.
                }
              }
            }
            // Evidence, not a verdict. An inactivity observation means only
            // that the runtime saw no PTY output for its configured interval,
            // and `lastActivity` naturally predates control-plane timestamps
            // because output happens before delivery. So this never repairs
            // and never infers a state; it only logs an identity-exact
            // observation for an agent the control plane holds working.
            //
            // A silent turn is expected: a turn waiting on a background
            // command prints nothing, and the runtime still reports `working`.
            // The stranded shape is the runtime reporting `idle` or `errored`
            // for that turn, a transition this row never received; the
            // identity tuple says where to look for the one that was lost.
            const heartbeatAgent = row[0];
            if (
              heartbeatAgent?.state === "working" &&
              heartbeatAgent.executionGeneration === (signal.executionGeneration ?? 0) &&
              signal.spawnIncarnationId !== undefined &&
              heartbeatAgent.turnIncarnationId === signal.spawnIncarnationId
            ) {
              const stranded = signal.agentState === "idle" || signal.agentState === "errored";
              logStateDecision({
                subject: "agent",
                subjectId: hbAgentId,
                decision: stranded ? "rejected" : "observed",
                reason: stranded ? "inactivity_while_working" : "inactivity_during_turn",
                site: "signals.inactivity-observed",
                runtimeId,
                agentId: hbAgentId,
                taskId: heartbeatAgent.taskId,
                signalId: ctx.signalId,
                signalType: signal.type,
                executionGeneration: heartbeatAgent.executionGeneration,
                spawnIncarnationId: signal.spawnIncarnationId,
                from: heartbeatAgent.state,
                detail: {
                  last_activity: signal.lastActivity,
                  runtime_state: signal.agentState ?? null,
                  running_since: heartbeatAgent.runningSince?.toISOString() ?? null,
                  shutdown_requested_at: heartbeatAgent.shutdownRequestedAt?.toISOString() ?? null,
                },
              });
            }
          }
          const heartbeatPayload = agentLifecyclePayloadForSignal(signal, runtimeId);
          if (heartbeatPayload && !Number.isNaN(hbAgentId)) {
            const [heartbeatSubject] = await db
              .select({ taskId: agents.taskId })
              .from(agents)
              .where(eq(agents.id, hbAgentId))
              .limit(1);
            if (heartbeatSubject) {
              const lifecycle = await runAdmittedSignalTransaction(async (tx) => {
                await authority.assertHeld(tx);
                return appendRuntimeAgentLifecycle(tx, {
                  taskId: heartbeatSubject.taskId,
                  taskCard: admittedTaskCard(heartbeatSubject.taskId),
                  agentId: hbAgentId,
                  signalId: ctx.signalId,
                  payload: heartbeatPayload,
                });
              });
              await publishLifecycleAfterCommit([lifecycle.publicationIntent], authority);
            }
          }
          break;
        }
        case "ContextLength":
          await eventForAgentSignal(
            db,
            signal,
            "ContextLength",
            runtimeId,
            authority,
            deferRuntimeEffect,
            signalOwnerLocks?.rows,
          );
          break;
        case "TokenUsage": {
          const eventWritten = await eventForAgentSignal(
            db,
            signal,
            "TokenUsage",
            runtimeId,
            authority,
            deferRuntimeEffect,
            signalOwnerLocks?.rows,
          );
          const tokenAgentId = Number.parseInt(signal.agentId, 10);
          if (eventWritten && !Number.isNaN(tokenAgentId)) {
            await runSignalFenced(db, async (tx) =>
              tx
                .update(agents)
                .set({
                  tokenUsage: sql`COALESCE(${agents.tokenUsage}, '{}') || jsonb_build_object('main', jsonb_build_object(
            'inputTokens', ${signal.usage.inputTokens}::bigint,
            'outputTokens', ${signal.usage.outputTokens}::bigint,
            'cacheReadInputTokens', ${signal.usage.cacheReadInputTokens}::bigint,
            'cacheCreationInputTokens', ${signal.usage.cacheCreationInputTokens}::bigint
          ))`,
                })
                .where(
                  and(
                    eq(agents.id, tokenAgentId),
                    eq(agents.runtimeId, runtimeId),
                    eq(agents.executionGeneration, signal.executionGeneration ?? 0),
                    signal.spawnIncarnationId !== undefined
                      ? eq(agents.turnIncarnationId, signal.spawnIncarnationId)
                      : undefined,
                  ),
                ),
            );
          }
          break;
        }
        case "AgentMessage": {
          await eventForAgentSignal(
            db,
            signal,
            "AgentMessage",
            runtimeId,
            authority,
            deferRuntimeEffect,
            signalOwnerLocks?.rows,
          );
          const aid = Number.parseInt(signal.agentId, 10);
          if (!Number.isNaN(aid) && receiptTx === undefined) {
            runInBackground("maybeProbeClaudeUsage", async () => {
              await maybeProbeClaudeUsage(getDb(), runtimeId, aid, signal, authority).catch(
                (err) => {
                  console.warn("[signals] maybeProbeClaudeUsage:", err);
                },
              );
            });
          }
          break;
        }
        case "SubagentMessage": {
          await eventForAgentSignal(
            db,
            signal,
            "SubagentMessage",
            runtimeId,
            authority,
            deferRuntimeEffect,
            signalOwnerLocks?.rows,
          );
          const aid = Number.parseInt(signal.agentId, 10);
          if (!Number.isNaN(aid)) {
            if (receiptTx === undefined) {
              runInBackground("maybeProbeClaudeUsage", async () => {
                await maybeProbeClaudeUsage(getDb(), runtimeId, aid, signal, authority).catch(
                  (err) => {
                    console.warn("[signals] maybeProbeClaudeUsage:", err);
                  },
                );
              });
            }
            if (signal.tokenUsage) {
              const tu = signal.tokenUsage;
              await runSignalFenced(db, async (tx) =>
                tx
                  .update(agents)
                  .set({
                    tokenUsage: sql`COALESCE(${agents.tokenUsage}, '{}') || jsonb_build_object('subagent', jsonb_build_object(
              'inputTokens', COALESCE((${agents.tokenUsage}->'subagent'->>'inputTokens')::bigint, 0) + ${tu.inputTokens}::bigint,
              'outputTokens', COALESCE((${agents.tokenUsage}->'subagent'->>'outputTokens')::bigint, 0) + ${tu.outputTokens}::bigint,
              'cacheReadInputTokens', COALESCE((${agents.tokenUsage}->'subagent'->>'cacheReadInputTokens')::bigint, 0) + ${tu.cacheReadInputTokens}::bigint,
              'cacheCreationInputTokens', COALESCE((${agents.tokenUsage}->'subagent'->>'cacheCreationInputTokens')::bigint, 0) + ${tu.cacheCreationInputTokens}::bigint,
              'runs', COALESCE((${agents.tokenUsage}->'subagent'->>'runs')::int, 0) + 1
            ))`,
                  })
                  .where(
                    and(
                      eq(agents.id, aid),
                      eq(agents.runtimeId, runtimeId),
                      eq(agents.executionGeneration, signal.executionGeneration ?? 0),
                    ),
                  ),
              );
            }
          }
          break;
        }
        case "AgentResponseDelta":
          await eventForAgentSignal(
            db,
            signal,
            "AgentResponseDelta",
            runtimeId,
            authority,
            deferRuntimeEffect,
            signalOwnerLocks?.rows,
          );
          break;
        case "WorktreeChanged": {
          acknowledgeRuntimeSignalAtCommit();
          const wcAgentId = Number.parseInt(signal.agentId, 10);
          if (!Number.isNaN(wcAgentId)) {
            const [wcAgent] = signalOwnerLocks?.rows
              ? [
                  {
                    taskId: signalOwnerLocks.rows.task.id,
                    baseBranch: signalOwnerLocks.rows.task.baseBranch,
                  },
                ]
              : await db
                  .select({
                    taskId: agents.taskId,
                    baseBranch: tasks.baseBranch,
                  })
                  .from(agents)
                  .innerJoin(tasks, eq(tasks.id, agents.taskId))
                  .where(
                    and(
                      eq(agents.id, wcAgentId),
                      eq(agents.runtimeId, runtimeId),
                      eq(agents.executionGeneration, signal.executionGeneration ?? 0),
                    ),
                  )
                  .limit(1);
            const wcTid = wcAgent?.taskId;
            if (wcTid) {
              if (signal.dirty) {
                // Always query DB — the in-memory cache was removed because the WS handler
                // and the tRPC routes run in separate webpack module contexts in Next.js,
                // so a module-level Set is not shared between them and clearTaskAwaitingApproval
                // in approvePlan would never clear the WS handler's copy.
                const [t] = signalOwnerLocks?.rows
                  ? [signalOwnerLocks.rows.task]
                  : await db
                      .select({ requirePlanApproval: tasks.requirePlanApproval })
                      .from(tasks)
                      .where(eq(tasks.id, wcTid))
                      .limit(1);
                // Only the user-approval gate. Validation is not one: plan
                // submission is what opens a validation round, so a task
                // waiting on one has already submitted its plan.
                if (t?.requirePlanApproval === true) {
                  // Phase and the replanning marker are checked inside the
                  // counter, under the task lock, together. A task that
                  // returned to planning holds execution edits the coordinator
                  // was told to keep, so it is denied there.
                  //
                  // Loop circuit breaker: counted kind. Skip dispatch if budget
                  // exhausted (helper has already transitioned to errored).
                  const budget = await tryIncrementAndMaybeError(
                    db,
                    {
                      taskId: wcTid,
                      agentId: wcAgentId,
                      kind: "pre_plan_changes_nudge",
                      expectedExecutionGeneration: signal.executionGeneration ?? 0,
                    },
                    authority,
                  );
                  // The counter can append a lifecycle fact and advance the held owner.
                  // Subsequent appends must read its current lifecycle predecessor.
                  if (signalOwnerLocks?.rows) signalOwnerLocks.rows.usable = false;
                  if (budget.allowed && !budget.errored) {
                    const nudgeText = formatPrePlanChangesNudge();
                    const emitted = new EmittedSystemInputs();
                    await runOwnerSavepoint(async (tx) => {
                      const queued = await insertPendingAgentInput(
                        tx,
                        {
                          id: ulid(),
                          taskId: wcTid,
                          targetAgentId: wcAgentId,
                          payload: nudgeText,
                          kind: "pre_plan_changes_nudge",
                          interruptAfterInput: false,
                          dispatchGuard: { kind: "nudge", nudgeKind: "pre_plan_changes_nudge" },
                        },
                        { emit: { kind: "pre_plan_changes_nudge" } },
                      );
                      emitted.add(queued.event);
                    });
                    await runRuntimeEffect(() => emitted.publish(getDb()));
                  }
                }
              }
              const worktreePayload = agentLifecyclePayloadForSignal(signal, runtimeId);
              if (worktreePayload) {
                const effectDb = getDb();
                const boundary = productionTaskEntityMutationBoundary(effectDb);
                const committed = await runOwnerSavepoint((tx) =>
                  boundary.mutateInTransaction(
                    tx,
                    wcTid,
                    async (ownerTx) => {
                      await assertOwnerSession(ownerTx);
                      const ownerLocks = await repositorySignalOwnerLocks(
                        ownerTx,
                        wcTid,
                        wcAgentId,
                      );
                      // Read BEFORE the lifecycle append below, which journals
                      // THIS observation's head. After it, "newest" would mean
                      // the current fact and a branch that came back to a sha it
                      // left would look like a branch that never moved.
                      const priorAssignedHead = signal.assignedBranch
                        ? await previousAssignedBranchHead(ownerTx, {
                            taskId: wcTid,
                            agentId: wcAgentId,
                            branch: signal.assignedBranch,
                          })
                        : null;
                      // `dirty` is deliberately not consulted. Uncommitted work
                      // changes nothing about the sha a submitted Result froze:
                      // that sha is still what gets pushed and turned into a PR.
                      // What matters is the assigned branch ref. An agent with
                      // no assigned branch has no observation to invalidate.
                      //
                      // A named branch with NO head is the ref failing to
                      // resolve: deleted, or renamed away. The frozen sha is
                      // gone, and this is the only signal that will ever say so,
                      // because the fingerprint settles on the new shape and the
                      // monitor goes quiet.
                      const invalidation = signal.assignedBranch
                        ? await invalidateCurrentRepositoryResult(ownerTx, {
                            taskId: wcTid,
                            runtimeId,
                            signalId: ctx.signalId,
                            agentId: wcAgentId,
                            streamEpoch: signal.streamEpoch,
                            stateSequence: signal.stateSequence,
                            coordinatorAgentId: ownerLocks.coordinatorAgentId,
                            prelockedAgentIds: ownerLocks.agentIds,
                            validationCancellationRequest: ownerLocks.validationCancellationRequest,
                            validationCancellationPrelock: ownerLocks.validationCancellationPrelock,
                            deferTaskCardCursor: true,
                            observed: {
                              branch: signal.assignedBranch,
                              headSha: signal.assignedBranchHead ?? null,
                            },
                          })
                        : null;
                      const lifecycleCard = admittedTaskCard(wcTid);
                      const lifecycle = await appendRuntimeAgentLifecycle(ownerTx, {
                        taskId: wcTid,
                        ...(lifecycleCard ? { taskCard: { ...lifecycleCard } } : {}),
                        agentId: wcAgentId,
                        signalId: ctx.signalId,
                        payload: worktreePayload,
                        agentAlreadyLocked: true,
                        deferTaskCardCursor: true,
                      });
                      // Project this agent's commit artifacts onto the commits
                      // the branch actually carries. A rebase rewrites every one
                      // of them and the commit poll reports nothing, so without
                      // this the rows keep shas the branch dropped.
                      let reconcileArmed = false;
                      let retiredCleared = false;
                      if (signal.assignedBranch && signal.assignedBranchHead) {
                        const assignedBranch = signal.assignedBranch;
                        const assignedHead = signal.assignedBranchHead.toLowerCase();
                        // The head IS this sha, so a row naming it is live again
                        // whatever an earlier reconcile decided. Done here rather
                        // than left to the reconcile so a withdraw-then-reset
                        // never leaves the submission selection empty in between.
                        // One live row per sha per task: nothing is revived while
                        // another live row holds the sha, and a repeated patch
                        // revives its latest occurrence alone. The reconcile armed
                        // below settles the rest.
                        const [heldLive] = await ownerTx
                          .select({ id: artifacts.id })
                          .from(artifacts)
                          .where(
                            and(
                              eq(artifacts.taskId, wcTid),
                              eq(artifacts.type, "commit"),
                              sql`lower(${artifacts.refData}->>'sha') = ${assignedHead}`,
                              sql`coalesce((${artifacts.refData}->>'rewriteRetired')::boolean, false) = false`,
                            ),
                          )
                          .limit(1);
                        const [revivable] = heldLive
                          ? []
                          : await ownerTx
                              .select({ id: artifacts.id })
                              .from(artifacts)
                              .where(
                                and(
                                  eq(artifacts.taskId, wcTid),
                                  eq(artifacts.agentId, wcAgentId),
                                  eq(artifacts.type, "commit"),
                                  sql`${artifacts.refData}->>'branch' = ${assignedBranch}`,
                                  sql`lower(${artifacts.refData}->>'sha') = ${assignedHead}`,
                                  sql`(${artifacts.refData}->>'rewriteRetired')::boolean is true`,
                                ),
                              )
                              .orderBy(desc(artifacts.createdAt), desc(artifacts.id))
                              .limit(1);
                        if (revivable) {
                          await ownerTx
                            .update(artifacts)
                            .set({ refData: sql`${artifacts.refData} - 'rewriteRetired'` })
                            .where(eq(artifacts.id, revivable.id));
                        }
                        retiredCleared = revivable !== undefined;
                        reconcileArmed = await armCommitArtifactReconcile(ownerTx, {
                          taskId: wcTid,
                          agentId: wcAgentId,
                          branch: assignedBranch,
                          baseBranch: wcAgent.baseBranch,
                          observedHead: assignedHead,
                          previousHead: priorAssignedHead,
                          lifecycleEventId: lifecycle.event.id,
                        });
                      }
                      // The presentation row, in the SAME commit as the lifecycle
                      // fact and the repository invalidation above — the sidebar's
                      // file list and the journal can never disagree about what
                      // the poll saw. `signal`, not `worktreePayload`: the wire
                      // shape carries the file manifest, the lifecycle payload
                      // only its count.
                      const wireEvent = await insertAgentSignalEventInTransaction(
                        ownerTx,
                        manifestWorktreeSignal(signal),
                        "WorktreeChanged",
                        wcTid,
                        wcAgentId,
                      );

                      const sources: TaskEntityDependencySource[] = [];
                      if (invalidation?.publicationIntent) {
                        sources.push("reducer", "result_attempts");
                        if (invalidation.activeValidationChanged)
                          sources.push("validations.active");
                      }
                      if (reconcileArmed) sources.push("task_effects");
                      if (retiredCleared) sources.push("artifacts", "artifacts.detail");
                      if (lifecycle.publicationIntent) sources.push("agents.status");
                      return { value: { lifecycle, invalidation, wireEvent }, sources };
                    },
                    usableRuntimeSignalOwners(tx, signalOwnerLocks?.rows)
                      ? {
                          prefix: lifecycleTaskPrefixFromLockedRows(
                            tx,
                            signalOwnerLocks.rows.task,
                            signalOwnerLocks.rows.state,
                          ),
                          task: signalOwnerLocks.rows.task,
                        }
                      : undefined,
                  ),
                );
                await runRuntimeEffect(async () => {
                  const settlement = await boundary.settleForPublication(
                    Promise.resolve(committed),
                    [wcTid],
                  );
                  // BEFORE the intent check below, not after. A poll that finds
                  // the tree already clean moves no owner and produces no
                  // publication intent, and that snapshot is exactly the one
                  // that has to reach the sidebar to empty its file list.
                  await publishInsertedTaskEventToUi(
                    effectDb,
                    settlement.value.wireEvent,
                    authority,
                  );
                  if (
                    !settlement.value.invalidation?.publicationIntent &&
                    !settlement.value.lifecycle.publicationIntent
                  ) {
                    return;
                  }
                  await publishCommittedTaskMutation(
                    effectDb,
                    {
                      taskId: wcTid,
                      signals: [{ tag: "taskStateChanged" }, { tag: "agentChanged" }],
                      settlement,
                    },
                    authority,
                  );
                  await publishValidationCancellationOwnerTasks(
                    effectDb,
                    settlement.value.invalidation?.validationOwnerTaskIds ?? [],
                    [wcTid],
                  );
                });
              }
            }
          }
          break;
        }
        case "CommitDetected": {
          acknowledgeRuntimeSignalAtCommit();
          const commitAgentId = Number.parseInt(signal.agentId, 10);
          if (!Number.isNaN(commitAgentId)) {
            const [execution] = await db
              .select({ executionRepo: agents.executionRepo, taskId: agents.taskId })
              .from(agents)
              .where(
                and(
                  eq(agents.id, commitAgentId),
                  eq(agents.runtimeId, runtimeId),
                  eq(agents.executionGeneration, signal.executionGeneration ?? 0),
                ),
              )
              .limit(1);
            if (execution && executionRepoIsReadOnly(execution)) {
              const payload = agentLifecyclePayloadForSignal(signal, runtimeId);
              if (payload) {
                const lifecycle = await db.transaction(async (tx) => {
                  await authority.assertHeld(tx);
                  return appendRuntimeAgentLifecycle(tx, {
                    taskId: execution.taskId,
                    taskCard: admittedTaskCard(execution.taskId),
                    agentId: commitAgentId,
                    signalId: ctx.signalId,
                    payload,
                    obsoleteReason: "execution repository is read-only",
                    agentAlreadyLocked:
                      signalOwnerLocks?.taskId === execution.taskId &&
                      signalOwnerLocks.agentIds.includes(commitAgentId),
                  });
                });
                await publishLifecycleAfterCommit([lifecycle.publicationIntent], authority);
              }
              break;
            }
            const tid = execution?.taskId;
            if (tid) {
              const commitPayload = agentLifecyclePayloadForSignal(signal, runtimeId);
              if (!commitPayload) {
                throw new RuntimeSignalReceiptIdentityConflictError(
                  "CommitDetected is missing exact process lifecycle identity",
                );
              }
              const [proj] = await db
                .select({ projectId: tasks.projectId })
                .from(tasks)
                .where(eq(tasks.id, tid));
              const commitArtifactId = ulid();
              const resultInvalidationPostcommit: import("@/server/engine/results/invalidation").FrozenResultInvalidationPostcommitCollector =
                [];
              // `duplicate` and `unowned` both mean "no artifact", but only the
              // duplicate also means "no event": the commit is already on the
              // task's timeline, and a second row for it is the noise this
              // whole path exists to remove.
              const outcome = await db.transaction(async (tx) => {
                await authority.assertHeld(tx);
                if (!proj) throw new Error("CommitDetected task project is missing");
                const taskCard = admittedTaskCard(tid);
                const artifactReservation = await reserveArtifactInsert(tx, {
                  projectId: proj.projectId,
                  taskId: tid,
                });
                if (taskCard) taskCard.reservation = artifactReservation.card;
                const ownerLocks = await repositorySignalOwnerLocks(tx, tid, commitAgentId);
                const [owned] = await tx
                  .select({ id: agents.id })
                  .from(agents)
                  .where(
                    and(
                      eq(agents.id, commitAgentId),
                      eq(agents.runtimeId, runtimeId),
                      eq(agents.executionGeneration, signal.executionGeneration ?? 0),
                    ),
                  )
                  .limit(1);
                const [already] = owned
                  ? await tx
                      .select({
                        id: artifacts.id,
                        agentId: artifacts.agentId,
                        refData: artifacts.refData,
                      })
                      .from(artifacts)
                      .where(
                        and(
                          eq(artifacts.taskId, tid),
                          eq(artifacts.type, "commit"),
                          sql`${artifacts.refData}->>'sha' = ${signal.sha}`,
                        ),
                      )
                      .limit(1)
                  : [];
                // A matching monitor observation admits this row to work-landed
                // checks. Other agents or branches reporting the same SHA keep
                // its attribution and reconcile-only status.
                const promoted =
                  already?.agentId === commitAgentId &&
                  already.refData.branch === signal.branch &&
                  already.refData.reconcileRecorded === true;
                if (promoted) {
                  await tx
                    .update(artifacts)
                    .set({ refData: sql`${artifacts.refData} - 'reconcileRecorded'` })
                    .where(eq(artifacts.id, already.id));
                  if (taskCard) markRuntimeSignalTaskCardChanged(taskCard, { activity: true });
                  else await recordTaskCardUpsert(tx, artifactReservation.card);
                } else if (owned && !already) {
                  await insertArtifact(
                    tx,
                    {
                      id: commitArtifactId,
                      taskId: tid,
                      agentId: commitAgentId,
                      type: "commit",
                      title: signal.message,
                      refData: {
                        sha: signal.sha,
                        branch: signal.branch,
                        message: signal.message,
                        changedFiles: signal.changedFiles,
                        // Stored now so the row stays identifiable after a
                        // rebase makes this sha unreachable and git prunes it.
                        ...(signal.patchId ? { alignKey: signal.patchId } : {}),
                      },
                    },
                    {
                      reservation: artifactReservation,
                      deferCardPublication: taskCard !== undefined,
                      resultInvalidationPostcommit,
                    },
                  );
                  if (taskCard) markRuntimeSignalTaskCardChanged(taskCard, { activity: true });
                } else {
                  if (!taskCard) await cancelTaskCardMutation(tx, artifactReservation.card);
                }
                const invalidation = await invalidateCurrentRepositoryResult(tx, {
                  taskId: tid,
                  taskCard: admittedTaskCard(tid),
                  runtimeId,
                  signalId: ctx.signalId,
                  agentId: commitAgentId,
                  streamEpoch: signal.streamEpoch,
                  stateSequence: signal.stateSequence,
                  coordinatorAgentId: ownerLocks.coordinatorAgentId,
                  prelockedAgentIds: ownerLocks.agentIds,
                  validationCancellationRequest: ownerLocks.validationCancellationRequest,
                  validationCancellationPrelock: ownerLocks.validationCancellationPrelock,
                  observed: { branch: signal.branch, headSha: signal.sha },
                });
                const lifecycle = await appendRuntimeAgentLifecycle(tx, {
                  taskId: tid,
                  taskCard: admittedTaskCard(tid),
                  agentId: commitAgentId,
                  signalId: ctx.signalId,
                  payload: commitPayload,
                  agentAlreadyLocked: true,
                });
                if (!owned) {
                  return { kind: "unowned", lifecycle, invalidation } as const;
                }
                if (already) {
                  return {
                    kind: promoted ? "promoted" : "duplicate",
                    lifecycle,
                    invalidation,
                  } as const;
                }
                await tx.update(tasks).set({ dirty: true }).where(eq(tasks.id, tid));
                const event = await insertTaskEventRow(tx, {
                  taskId: tid,
                  agentId: commitAgentId,
                  eventType: "ArtifactCreated",
                  source: "system",
                  payload: {
                    type: "ArtifactCreated",
                    artifactType: "commit",
                    title: signal.message,
                    subtitle: signal.branch,
                    artifactId: commitArtifactId,
                  },
                });
                return { kind: "inserted", event, lifecycle, invalidation } as const;
              });
              await invalidationModule.flushFrozenResultInvalidationPostcommit(
                db,
                resultInvalidationPostcommit,
              );
              if ((outcome.kind === "inserted" && outcome.event) || outcome.kind === "promoted") {
                const committedEvent = outcome.kind === "inserted" ? outcome.event : undefined;
                await runRuntimeEffect(async () => {
                  const effectDb = getDb();
                  if (committedEvent) await publishInsertedTaskEvent(effectDb, committedEvent);
                  await publishCommittedTaskMutationWithoutPreImage(effectDb, {
                    taskId: tid,
                    signals: [{ tag: "taskChanged" }],
                    slices: ["artifacts"],
                    entitySources: ["artifacts.detail"],
                  });
                });
              }
              await runRuntimeEffect(() =>
                (async () => {
                  const effectDb = getDb();
                  await publishRuntimeLifecycleIntents(
                    effectDb,
                    [outcome.invalidation?.publicationIntent, outcome.lifecycle.publicationIntent],
                    authority,
                  );
                  await publishValidationCancellationOwnerTasks(
                    effectDb,
                    outcome.invalidation?.validationOwnerTaskIds ?? [],
                    [tid],
                  );
                })(),
              );
            }
          }
          break;
        }
        case "SessionStarted": {
          const agentId = Number.parseInt(signal.agentId, 10);
          if (Number.isSafeInteger(agentId) && agentId > 0 && signal.spawnIncarnationId) {
            const generation = signal.executionGeneration ?? 0;
            const spawnIncarnationId = signal.spawnIncarnationId;
            const updated = await runSignalFenced(db, async (tx) => {
              const [current] = await tx
                .select({
                  sessionId: agents.sessionId,
                  sessionProvisional: agents.sessionProvisional,
                })
                .from(agents)
                .where(
                  and(
                    eq(agents.id, agentId),
                    eq(agents.runtimeId, runtimeId),
                    eq(agents.executionGeneration, generation),
                    eq(agents.turnIncarnationId, spawnIncarnationId),
                  ),
                )
                .for("update")
                .limit(1);
              if (!current) return [];

              const nextProvisional = signal.resumable === false;
              if (current.sessionId === null) {
                if (signal.replacesSessionId !== undefined) return [];
                return tx
                  .update(agents)
                  .set({
                    sessionId: signal.sessionId,
                    sessionProvisional: nextProvisional,
                    sessionStartedAt: dbNow(),
                  })
                  .where(
                    and(
                      eq(agents.id, agentId),
                      eq(agents.runtimeId, runtimeId),
                      eq(agents.executionGeneration, generation),
                      eq(agents.turnIncarnationId, spawnIncarnationId),
                      isNull(agents.sessionId),
                      eq(agents.sessionProvisional, false),
                    ),
                  )
                  .returning();
              }

              if (current.sessionId === signal.sessionId) {
                if (!current.sessionProvisional || nextProvisional) return [];
                return tx
                  .update(agents)
                  .set({ sessionProvisional: false })
                  .where(
                    and(
                      eq(agents.id, agentId),
                      eq(agents.runtimeId, runtimeId),
                      eq(agents.executionGeneration, generation),
                      eq(agents.turnIncarnationId, spawnIncarnationId),
                      eq(agents.sessionId, signal.sessionId),
                      eq(agents.sessionProvisional, true),
                    ),
                  )
                  .returning();
              }

              if (!current.sessionProvisional || signal.replacesSessionId !== current.sessionId) {
                return [];
              }
              return tx
                .update(agents)
                .set({
                  sessionId: signal.sessionId,
                  sessionProvisional: nextProvisional,
                  sessionStartedAt: dbNow(),
                })
                .where(
                  and(
                    eq(agents.id, agentId),
                    eq(agents.runtimeId, runtimeId),
                    eq(agents.executionGeneration, generation),
                    eq(agents.turnIncarnationId, spawnIncarnationId),
                    eq(agents.sessionId, current.sessionId),
                    eq(agents.sessionProvisional, true),
                  ),
                )
                .returning();
            });
            if (updated && updated.length > 0)
              await eventForAgentSignal(
                db,
                signal,
                "SessionStarted",
                runtimeId,
                authority,
                deferRuntimeEffect,
              );
          }
          break;
        }
        case "SessionResumable": {
          const agentId = Number.parseInt(signal.agentId, 10);
          if (Number.isSafeInteger(agentId) && agentId > 0) {
            const generation = signal.executionGeneration ?? 0;
            await runSignalFenced(db, (tx) =>
              tx
                .update(agents)
                .set({ sessionProvisional: false })
                .where(
                  and(
                    eq(agents.id, agentId),
                    eq(agents.runtimeId, runtimeId),
                    eq(agents.executionGeneration, generation),
                    eq(agents.sessionId, signal.sessionId),
                    eq(agents.sessionProvisional, true),
                  ),
                ),
            );
          }
          break;
        }
        case "PtyOutput": {
          // Non-persisted, and deliberately free of database work: this path
          // must never await I/O. It is the highest-volume signal on the wire
          // and has no durable effect to fence, so a transaction here buys
          // nothing and costs a lock the spawn path deadlocks against.
          //
          // Authority is the synchronous local check — the same promptness
          // level the ActiveAgents handler uses — and the exact execution is
          // fenced by the incarnation the emitting process stamped on the
          // frame. An unstamped frame fails closed: it is either a runtime too
          // old to be streamed from (`ptyStreamStart` refuses those) or a
          // process with no incarnation, which could never have been
          // registered against in the first place.
          if (!ctx.isSessionAuthoritative()) break;
          if (!signal.spawnIncarnationId) break;
          publishPtyOutput(
            {
              agentId: signal.agentId,
              runtimeId,
              executionGeneration: signal.executionGeneration ?? 0,
              turnIncarnationId: signal.spawnIncarnationId,
            },
            signal.data,
          );
          break;
        }
        case "AuthRequired":
        case "AuthComplete":
        case "AuthFailed": {
          const authAgents = await db.select().from(agents).where(eq(agents.runtimeId, runtimeId));
          for (const a of authAgents) {
            const inserted = await runSignalFenced(db, (tx) =>
              insertTaskEventRow(tx, {
                taskId: a.taskId,
                agentId: a.id,
                eventType: signal.type,
                source: "runtime",
                payload: sanitizeWireSignal(signal),
              }),
            );
            if (inserted) await publishTaskEventAfterCommit(db, inserted, authority);
          }
          break;
        }
        case "RuntimeDraining":
          // Handled at receipt under the session's own authority; a stale
          // session's notice has nothing to drain.
          break;
        case "ActiveAgents": {
          // Legacy direct callers use this probe to model an authority flip
          // during a snapshot. A probe that is already false is only a stale
          // local-socket hint; durable SessionAuthority remains authoritative.
          const useLegacyPromptAuthority = ctx.isSessionAuthoritative();
          const outcome = await reconcileActiveAgents(db, {
            runtimeId,
            signal,
            signalId: ctx.signalId,
            ...(ctx.envelope !== undefined ? { envelope: ctx.envelope } : {}),
            authority,
            ...(useLegacyPromptAuthority
              ? { isSessionAuthoritative: ctx.isSessionAuthoritative }
              : {}),
            refireExecutionInvalidationFence: (
              agent,
              worktreePath,
              teardownGeneration,
              liveWitness,
            ) =>
              refireExecutionInvalidationFence(
                db,
                agent,
                worktreePath,
                teardownGeneration,
                authority,
                deferRuntimeEffect,
                liveWitness,
              ),
          });
          const execution = signalExecution.getStore();
          if (execution) execution.snapshotAdmission = outcome;
          if (!outcome.accepted) break;
          const ready = await markReconciledRuntimeReady(db, authority, signal, ctx);
          if (!ready && ctx.isSocketValid) {
            if (execution)
              execution.snapshotAdmission = { accepted: false, reason: "session_superseded" };
            break;
          }
          await runRuntimeEffect(
            () => reconcileRuntimeMcpConfig(getDb(), runtimeId),
            (error) => {
              if (error instanceof SessionSupersededError) throw error;
              console.error("[signals] post-snapshot MCP reconciliation failed", runtimeId, error);
            },
          );
          const skippedAgentIds = new Set(outcome.skippedAgentIds);
          // A browser dialog registers a PTY stream and resizes the agent's
          // terminal to its own window. A dropped runtime connection is exactly
          // how that dialog's detach goes undelivered, so this snapshot is both
          // the moment the runtime's view of who is watching may have gone
          // stale and the only recovery the reported outage gets. The control
          // plane is the only side that knows nobody is left.
          for (const agent of signal.agents) {
            if (skippedAgentIds.has(Number(agent.agentId))) continue;
            if (agent.executionGeneration === undefined || agent.spawnIncarnationId === undefined)
              continue;
            void dropOrphanPtyViewers({
              agentId: agent.agentId,
              runtimeId,
              executionGeneration: agent.executionGeneration,
              spawnIncarnationId: agent.spawnIncarnationId,
            });
          }
          break;
        }
        case "FeedbackRequested": {
          await eventForAgentSignal(
            db,
            signal,
            "FeedbackRequested",
            runtimeId,
            authority,
            deferRuntimeEffect,
            signalOwnerLocks?.rows,
          );
          break;
        }
        case "DevServerStarted": {
          const dsAgentId = Number.parseInt(signal.agentId, 10);
          if (!Number.isNaN(dsAgentId)) {
            // Persist the URL on the agent row so the UI can surface it.
            const updated = await runSignalFenced(db, async (tx) => {
              return tx
                .update(agents)
                .set({ devServerId: signal.devServerId, devServerUrl: signal.url })
                .where(
                  and(
                    eq(agents.id, dsAgentId),
                    eq(agents.runtimeId, runtimeId),
                    eq(agents.executionGeneration, signal.executionGeneration ?? 0),
                  ),
                )
                .returning();
            });
            if (!updated || updated.length === 0) break;
            const taskId = updated[0]?.taskId;
            const taskCard = taskId ? admittedTaskCard(taskId) : undefined;
            if (taskCard) markRuntimeSignalTaskCardChanged(taskCard, { activity: true });
            await eventForAgentSignal(
              db,
              signal,
              "DevServerStarted",
              runtimeId,
              authority,
              deferRuntimeEffect,
            );
          }
          break;
        }
        case "DevServerStopped": {
          const dsAgentId = Number.parseInt(signal.agentId, 10);
          if (!Number.isNaN(dsAgentId)) {
            const stoppedEvent = await db.transaction(async (tx) => {
              await authority.assertHeld(tx);
              const updated = await tx
                .update(agents)
                // Keep the stopped identity as a tombstone. Phase-2 MCP
                // authorization can then distinguish "A stopped" from "B
                // replaced A and was subsequently stopped" instead of
                // collapsing both histories to a null identity.
                .set({ devServerUrl: null })
                .where(
                  and(
                    eq(agents.id, dsAgentId),
                    eq(agents.runtimeId, runtimeId),
                    eq(agents.executionGeneration, signal.executionGeneration ?? 0),
                    eq(agents.devServerId, signal.devServerId),
                  ),
                )
                .returning();
              const taskId = updated[0]?.taskId;
              if (!taskId) return undefined;
              const taskCard = admittedTaskCard(taskId);
              if (taskCard) markRuntimeSignalTaskCardChanged(taskCard, { activity: true });
              // Registry teardown is synchronous and happens while the row is
              // locked, so a fresh reset cannot install a replacement tunnel
              // between the generation CAS and this destructive boundary.
              await teardownPreviewTunnelAfterCommit(
                signal.agentId,
                runtimeId,
                signal.executionGeneration ?? 0,
                signal.devServerId,
                authority,
              );
              return insertTaskEventRow(tx, {
                taskId,
                agentId: dsAgentId,
                eventType: "DevServerStopped",
                source: "runtime",
                payload: sanitizeWireSignal(signal),
              });
            });
            if (stoppedEvent) await publishTaskEventAfterCommit(db, stoppedEvent, authority);
          }
          break;
        }
        case "ToolchainsInstallStarted":
        case "ToolchainsInstallFinished": {
          acknowledgeRuntimeSignalAtCommit();
          const changed = await runAdmittedSignalWriter((tx) =>
            signal.type === "ToolchainsInstallStarted"
              ? recordToolchainsPreparing(tx, runtimeId, signal.installRunId, signal.instanceId)
              : recordToolchainsFinished(tx, runtimeId, signal),
          );
          if (changed) await runRuntimeEffect(() => publishForRuntime(getDb(), runtimeId));
          break;
        }
        case "RuntimeOperationFailed": {
          const { scope } = signal;
          if (signal.operation === "usage_probe" && signal.cause === "access_missing") {
            // An expected rejection for a signed-out or quota-less Claude
            // login. Only the probe this session actually sent blocks further
            // probes; a retired probe's late result blocks nothing.
            recordRejection(span, "usage_probe_access_missing");
            if (scope.kind === "command") {
              await runAdmittedSignalWriter(async (tx) => {
                const [runtime] = await tx
                  .select({ sentSeq: runtimes.usageProbeSentSeq })
                  .from(runtimes)
                  .where(eq(runtimes.id, runtimeId))
                  .limit(1);
                const sentSeq = runtime?.sentSeq;
                if (
                  sentSeq === null ||
                  sentSeq === undefined ||
                  scope.commandId !== usageProbeCommandId(runtimeId, sentSeq)
                )
                  return;
                await tx
                  .update(runtimes)
                  .set({
                    usageProbeBlockedAt: sql`date_trunc('milliseconds', now())`,
                    usageProbeDueAt: null,
                  })
                  .where(and(eq(runtimes.id, runtimeId), eq(runtimes.usageProbeSentSeq, sentSeq)));
              });
            }
            break;
          }
          recordError(
            span,
            new Error(signal.error),
            `Runtime operation failed: ${signal.operation}`,
          );
          if (scope.kind === "command" || scope.kind === "runtime") break;
          // The runtime wire accepts opaque agent ids; only a DB serial can own a task.
          const agentId = Number(scope.agentId);
          if (
            !/^\d+$/.test(scope.agentId) ||
            agentId < 1 ||
            agentId > 2_147_483_647 ||
            scope.executionGeneration > 2_147_483_647
          )
            break;
          const operation = runtimeFailureChatOperation[signal.operation];
          if (operation === null) break;
          await runAdmittedSignalWriter(async (tx) => {
            if (operation === "git_status") {
              if (
                scope.kind !== "execution" ||
                (signal.cause !== "timeout" && signal.cause !== "git_command_failed")
              )
                return;
              await recordWorktreeStatusFailure(tx, {
                agentId,
                runtimeId,
                executionGeneration: scope.executionGeneration,
                spawnIncarnationId: scope.spawnIncarnationId,
                cause: signal.cause,
              });
              return;
            }
            const [owner] = await tx
              .select({ taskId: agents.taskId })
              .from(agents)
              .where(
                and(
                  eq(agents.id, agentId),
                  eq(agents.runtimeId, runtimeId),
                  eq(agents.executionGeneration, scope.executionGeneration),
                  scope.kind === "execution"
                    ? eq(agents.turnIncarnationId, scope.spawnIncarnationId)
                    : undefined,
                ),
              )
              .for("update")
              .limit(1);
            if (!owner) return;
            await insertChatFailureEvent(tx, {
              taskId: owner.taskId,
              agentId,
              payload: {
                type: "SystemExternalFailed",
                operation,
                reason: publicFailureReason(signal.cause),
              },
              dedupeKey: `runtime-failure:${runtimeId}:${signal.failureId}`,
            });
          });
          break;
        }
        case "DevServerFailed": {
          const dsAgentId = Number.parseInt(signal.agentId, 10);
          if (!Number.isNaN(dsAgentId)) {
            const failedEvent = await db.transaction(async (tx) => {
              await authority.assertHeld(tx);
              const updated = await tx
                .update(agents)
                .set({ devServerUrl: null })
                .where(
                  and(
                    eq(agents.id, dsAgentId),
                    eq(agents.runtimeId, runtimeId),
                    eq(agents.executionGeneration, signal.executionGeneration ?? 0),
                    eq(agents.devServerId, signal.devServerId),
                  ),
                )
                .returning();
              const taskId = updated[0]?.taskId;
              if (!taskId) return undefined;
              const taskCard = admittedTaskCard(taskId);
              if (taskCard) markRuntimeSignalTaskCardChanged(taskCard, { activity: true });
              await teardownPreviewTunnelAfterCommit(
                signal.agentId,
                runtimeId,
                signal.executionGeneration ?? 0,
                signal.devServerId,
                authority,
              );
              return insertTaskEventRow(tx, {
                taskId,
                agentId: dsAgentId,
                eventType: "DevServerFailed",
                source: "runtime",
                payload: sanitizeWireSignal(signal),
              });
            });
            if (failedEvent) await publishTaskEventAfterCommit(db, failedEvent, authority);
          }
          break;
        }
        case "AgentArtifactFailed": {
          const failedAgentId = Number(signal.agentId);
          const recorded = await runSignalFenced(db, async (writer) => {
            const tx = writer as Tx;
            const [owner] = await tx
              .select({ taskId: agents.taskId })
              .from(agents)
              .where(
                and(
                  eq(agents.id, failedAgentId),
                  eq(agents.runtimeId, runtimeId),
                  eq(agents.executionGeneration, signal.executionGeneration ?? 0),
                  signal.spawnIncarnationId !== undefined
                    ? eq(agents.turnIncarnationId, signal.spawnIncarnationId)
                    : undefined,
                ),
              )
              .for("update")
              .limit(1);
            if (!owner) return false;
            await tx
              .insert(presentedArtifactFailures)
              .values({
                presentId: signal.presentId,
                taskId: owner.taskId,
                agentId: failedAgentId,
                error:
                  signal.error.replaceAll("\0", "") || "Runtime failed to present the artifact",
              })
              .onConflictDoNothing();
            return true;
          });
          if (recorded)
            await runRuntimeEffect(() => {
              resolveArtifactWaiter(signal.presentId);
              return Promise.resolve();
            });
          break;
        }
        case "AgentArtifact": {
          const aaAgentId = Number(signal.agentId);
          if (!Number.isSafeInteger(aaAgentId)) break;
          const [artifactAgent] = await db
            .select({ taskId: agents.taskId, projectId: tasks.projectId })
            .from(agents)
            .innerJoin(tasks, eq(tasks.id, agents.taskId))
            .where(
              and(
                eq(agents.id, aaAgentId),
                eq(agents.runtimeId, runtimeId),
                eq(agents.executionGeneration, signal.executionGeneration ?? 0),
              ),
            )
            .limit(1);
          if (!artifactAgent) break;
          const prepared = preparedArtifact ?? (await prepareAgentArtifact(signal));
          const resultInvalidationPostcommit: import("@/server/engine/results/invalidation").FrozenResultInvalidationPostcommitCollector =
            [];
          try {
            const artifactType = classifyPresentedFile({
              filename: signal.filename,
              mimeType: signal.mimeType,
              bytes: Buffer.from(signal.contents, "base64"),
            });
            const completed = await runSignalFenced(db, async (writer) => {
              const taskCard = admittedTaskCard(artifactAgent.taskId);
              const result = await completePresentedArtifact(
                writer as Tx,
                {
                  ...artifactAgent,
                  ...prepared,
                  agentId: aaAgentId,
                  runtimeId,
                  executionGeneration: signal.executionGeneration ?? 0,
                  spawnIncarnationId: signal.spawnIncarnationId,
                  presentId: signal.presentId,
                  title: signal.title,
                  filename: signal.filename,
                  mimeType: signal.mimeType,
                  type: artifactType,
                },
                {
                  resultInvalidationPostcommit,
                  deferCardPublication: taskCard !== undefined,
                  onReservation: (reservation) => {
                    if (taskCard) taskCard.reservation = reservation.card;
                  },
                },
              );
              if (result?.inserted && taskCard)
                markRuntimeSignalTaskCardChanged(taskCard, { activity: true });
              return result;
            });
            if (!completed?.inserted)
              await runRuntimeEffect(() => abandonBlob(getDb(), prepared.blobId));
            if (!completed) break;
            await invalidationModule.flushFrozenResultInvalidationPostcommit(
              db,
              resultInvalidationPostcommit,
            );
            if (completed.event) await publishTaskEventAfterCommit(db, completed.event, authority);
            await runRuntimeEffect(completed.wake);
          } catch (error) {
            if (!preparedArtifact)
              await abandonBlob(getDb(), prepared.blobId).catch(() => undefined);
            throw error;
          }
          break;
        }
        case "WireframePresented": {
          // The socket finalizer commits the revision before acknowledging this receipt.
          break;
        }
        case "PlaywrightSessionsChanged": {
          const pwAgentId = Number.parseInt(signal.agentId, 10);
          if (!Number.isNaN(pwAgentId)) {
            const updated = await runSignalFenced(db, async (tx) =>
              tx
                .update(agents)
                .set({ playwrightSessions: signal.sessions })
                .where(
                  and(
                    eq(agents.id, pwAgentId),
                    eq(agents.runtimeId, runtimeId),
                    eq(agents.executionGeneration, signal.executionGeneration ?? 0),
                    // An unchanged list writes nothing and publishes nothing.
                    sql`${agents.playwrightSessions} IS DISTINCT FROM ${JSON.stringify(signal.sessions)}::jsonb`,
                  ),
                )
                .returning({ taskId: agents.taskId }),
            );
            const taskId = updated?.[0]?.taskId;
            const taskCard = taskId ? admittedTaskCard(taskId) : undefined;
            if (taskCard) markRuntimeSignalTaskCardChanged(taskCard, { activity: true });
            if (taskId) {
              await runRuntimeEffect(() =>
                publishCommittedTaskMutationWithoutPreImage(
                  getDb(),
                  { taskId, signals: [{ tag: "agentChanged" }], entitySources: ["agents.status"] },
                  authority,
                ),
              );
            }
          }
          break;
        }
        case "ClaudeUsageReport": {
          const snapshot = {
            fiveHour: signal.fiveHour
              ? {
                  utilizationPct: signal.fiveHour.utilizationPct,
                  resetsAt: signal.fiveHour.resetsAt ?? null,
                }
              : null,
            sevenDay: signal.sevenDay
              ? {
                  utilizationPct: signal.sevenDay.utilizationPct,
                  resetsAt: signal.sevenDay.resetsAt ?? null,
                }
              : null,
            sevenDaySonnet: signal.sevenDaySonnet
              ? {
                  utilizationPct: signal.sevenDaySonnet.utilizationPct,
                  resetsAt: signal.sevenDaySonnet.resetsAt ?? null,
                }
              : null,
            capturedAt: signal.capturedAt,
          };
          // Merge one adapter atomically under exact session authority so sibling
          // adapters cannot overwrite each other or borrow a superseded session.
          const written = await runAdmittedSignalWriter(async (tx) =>
            updateRuntimeUsageRow(
              tx,
              runtimeId,
              (predicate) =>
                tx
                  .update(runtimes)
                  .set({
                    lastUsage: sql`coalesce(${runtimes.lastUsage}, '{}'::jsonb) || jsonb_build_object('claude', ${JSON.stringify(snapshot)}::jsonb)`,
                  })
                  .where(predicate)
                  .returning({ id: runtimes.id }),
              { nonWaiting: receiptTx !== undefined },
            ),
          );
          if (written?.length) {
            await runRuntimeEffect(() =>
              publishRuntimeUsage(getDb(), {
                type: "runtimeUsageChanged",
                runtimeId,
                adapter: "claude",
                snapshot,
              }),
            );
          }
          break;
        }
        case "CodexUsageReport": {
          const windows = [signal.primary, signal.secondary].filter(
            (window): window is NonNullable<typeof window> => window !== undefined,
          );
          const fiveHour =
            windows.find((window) => window.windowDurationMins === 300) ??
            (signal.primary?.windowDurationMins === undefined ? signal.primary : undefined);
          const sevenDay =
            windows.find((window) => window.windowDurationMins === 10_080) ??
            (signal.secondary?.windowDurationMins === undefined ? signal.secondary : undefined);
          const snapshot = {
            fiveHour: fiveHour
              ? {
                  utilizationPct: fiveHour.utilizationPct,
                  resetsAt: fiveHour.resetsAt ?? null,
                }
              : null,
            sevenDay: sevenDay
              ? {
                  utilizationPct: sevenDay.utilizationPct,
                  resetsAt: sevenDay.resetsAt ?? null,
                }
              : null,
            sevenDaySonnet: null,
            capturedAt: signal.capturedAt,
          };
          const written = await runAdmittedSignalWriter(async (tx) =>
            updateRuntimeUsageRow(
              tx,
              runtimeId,
              (predicate) =>
                tx
                  .update(runtimes)
                  .set({
                    lastUsage: sql`coalesce(${runtimes.lastUsage}, '{}'::jsonb) || jsonb_build_object('codex', ${JSON.stringify(snapshot)}::jsonb)`,
                  })
                  .where(predicate)
                  .returning({ id: runtimes.id }),
              { nonWaiting: receiptTx !== undefined },
            ),
          );
          if (written?.length) {
            await runRuntimeEffect(() =>
              publishRuntimeUsage(getDb(), {
                type: "runtimeUsageChanged",
                runtimeId,
                adapter: "codex",
                snapshot,
              }),
            );
          }
          break;
        }
        case "BranchStatus": {
          const agentId = Number.parseInt(signal.agentId, 10);
          if (!Number.isNaN(agentId)) {
            const rows = await db
              .select({ taskId: agents.taskId, executionRepo: agents.executionRepo })
              .from(agents)
              .where(
                and(
                  eq(agents.id, agentId),
                  eq(agents.runtimeId, runtimeId),
                  eq(agents.executionGeneration, signal.executionGeneration ?? 0),
                ),
              )
              .limit(1);
            const taskId = rows[0]?.taskId;
            if (rows[0] && executionRepoIsReadOnly(rows[0])) break;
            const branchStatus = {
              ahead: signal.ahead,
              behind: signal.behind,
              base: signal.baseBranch,
            };
            const updated = await runSignalFenced(db, async (tx) =>
              tx
                .update(agents)
                .set({ branchStatus })
                .where(
                  and(
                    eq(agents.id, agentId),
                    eq(agents.runtimeId, runtimeId),
                    eq(agents.executionGeneration, signal.executionGeneration ?? 0),
                    // An unchanged status writes nothing and publishes nothing.
                    sql`${agents.branchStatus} IS DISTINCT FROM ${JSON.stringify(branchStatus)}::jsonb`,
                  ),
                )
                .returning(),
            );
            if (taskId && updated && updated.length > 0) {
              const taskCard = admittedTaskCard(taskId);
              if (taskCard) markRuntimeSignalTaskCardChanged(taskCard, { activity: true });
              await runRuntimeEffect(() =>
                publishCommittedTaskMutationWithoutPreImage(
                  getDb(),
                  {
                    taskId,
                    signals: [{ tag: "agentChanged" }],
                    entitySources: ["agents.status"],
                  },
                  authority,
                ),
              );
            }
          }
          break;
        }
        default: {
          const _ex: never = signal;
          void _ex;
        }
      }
      if (orderedSignal && !orderedSignalUsesAtomicCommit && !receiptTx) {
        // Legacy signal branches still own several independent effects. Advance
        // only after they finish, so a crash can at worst replay an idempotent
        // signal rather than lose an owner mutation. The projection-kernel
        // conversion calls advanceOrderedStateSignal in the owner transaction.
        await commitOrderedStateSignal(db, authority, orderedSignal);
      }
    },
  ).catch((error) => {
    if (error instanceof SessionSupersededError) return;
    throw error;
  });
}

/** WebSocket close adapter: closes the socket's session on the process database. */
export async function handleRuntimeSocketClosed(
  runtimeId: string,
  authority?: SessionAuthority,
  _activeConnectionSeq?: number,
): Promise<void> {
  await closeRuntimeSession(getDb(), runtimeId, authority);
}

/**
 * Result of {@link closeRuntimeSession}: `released` when this call cleared the
 * session from the runtime row, `superseded` when a newer session (or an
 * earlier close) owns the row, `aborted` when the caller's signal stopped it
 * before the clear, `incomplete` when an agent's disconnect lost its owner CAS
 * and `retainOnOwnerConflict` kept the session on the row for a later pass.
 */
export type RuntimeSessionCloseResult = "released" | "superseded" | "aborted" | "incomplete";

/**
 * The runtime session ended: park its live agents, then clear the durable
 * session from the runtime row. Every step runs on `db` and, with an
 * `authority`, under that session's fence. With a `signal`, each step checks
 * it after acquiring its locks and immediately before its mutation or
 * dispatch; a statement already past its last check still commits.
 */
export async function closeRuntimeSession(
  db: AppDb,
  runtimeId: string,
  authority?: SessionAuthority,
  options: {
    signal?: AbortSignal;
    /**
     * Keep the session when an agent stays unparked. Only for a caller that
     * has already cleared the lease (lease expiry): a reconnect is admitted
     * then, and the next pass retries. A socket close clears regardless, so
     * the reconnecting runtime is not refused and its snapshot settles the agent.
     */
    retainOnOwnerConflict?: boolean;
  } = {},
): Promise<RuntimeSessionCloseResult> {
  try {
    return await closeRuntimeSessionSteps(db, runtimeId, authority, options);
  } catch (error) {
    if (error instanceof RuntimeCloseAbortedError) return "aborted";
    throw error;
  }
}

async function closeRuntimeSessionSteps(
  db: AppDb,
  runtimeId: string,
  authority: SessionAuthority | undefined,
  options: { signal?: AbortSignal; retainOnOwnerConflict?: boolean },
): Promise<RuntimeSessionCloseResult> {
  const { signal } = options;
  if (authority)
    markRuntimeUnready(runtimeId, authority.connectionId, authority.activeConnectionSeq);

  // These in-memory effects are runtime-keyed too: a stale socket must not
  // reject a replacement's waiters. Hold durable
  // authority across each synchronous effect just as we do for DB mutations.
  if (authority) {
    const effectsApplied = await authority.runFenced(db, async (tx) => {
      throwIfCloseAborted(signal);
      await rejectForkContextsForRuntime(tx, runtimeId);
      return true;
    });
    if (effectsApplied === undefined) return "superseded";
  } else {
    throwIfCloseAborted(signal);
    await rejectForkContextsForRuntime(db, runtimeId);
  }

  // Only agents that were still LIVE at disconnect (state !== "unknown") get
  // parked + a RuntimeDisconnected event. Runtimes are account-scoped and
  // long-lived, so hundreds of terminal tasks leave `agents` rows pinned here
  // already in `unknown` (cleanupTaskWorktrees parks them on task teardown).
  // Without this filter, a single disconnect (e.g. a redeploy) writes a red
  // "Runtime disconnected" error into EVERY past task that ever ran on this
  // runtime — the "broadcast to all tasks" bug. Skipping `unknown` agents
  // confines the error to a task whose live process the disconnect actually
  // killed. Mirrors the canonical `state !== "unknown"` liveness predicate.
  const selectLiveAgents = (reader: AppDbOrTx) =>
    reader
      .select()
      .from(agents)
      .where(
        and(
          eq(agents.runtimeId, runtimeId),
          or(ne(agents.state, "unknown"), eq(agents.errorType, EXECUTION_REPO_INVALIDATED)),
        ),
      );
  const rows = authority
    ? await authority.runFenced(db, selectLiveAgents)
    : await selectLiveAgents(db);
  if (!rows) return "superseded";
  const pausedDisconnectTasks = new Set<string>();
  // Under `retainOnOwnerConflict`, an owner left live by a CAS conflict keeps
  // the session on the row so the lease-expiry sweep comes back for it.
  let ownerConflict = false;
  for (const snapshot of rows) {
    throwIfCloseAborted(signal);
    const appendDisconnect = async (writer: Tx) => {
      await lockLifecycleTaskPrefix(writer, snapshot.taskId);
      // Decide from the row as it stands under its lock: a stop request or a
      // dream change since the selection must not fail the disconnect CAS.
      const [a] = await writer
        .select()
        .from(agents)
        .where(eq(agents.id, snapshot.id))
        .for("update");
      throwIfCloseAborted(signal);
      if (
        !a ||
        a.runtimeId !== runtimeId ||
        (a.state === "unknown" && a.errorType !== EXECUTION_REPO_INVALIDATED)
      )
        return null;
      const executionInvalidated = a.errorType === EXECUTION_REPO_INVALIDATED;
      // User-recovery fences survive disconnects as they do exact process exits.
      const userRecoveryFenced =
        (a.state === "errored" && a.errorType === "nudge_loop") || isSpawnFailureFence(a.errorType);
      const now = new Date();
      const nextState = executionInvalidated || userRecoveryFenced ? "errored" : "unknown";
      // Process loss clears non-quota backoff. Quota markers remain to fence
      // reconnect recovery; project policy decides whether recovery is enabled.
      const retryAfterClose = retryMarkerAfterProcessLoss(a);
      if (a.turnIncarnationId === null && a.executionGeneration !== 0) {
        logStateDecision({
          subject: "agent",
          subjectId: a.id,
          decision: "rejected",
          reason: "spawn_incarnation_absent",
          site: "signals.socket-closed",
          runtimeId,
          agentId: a.id,
          taskId: a.taskId,
          executionGeneration: a.executionGeneration,
        });
        return null;
      }
      const disconnectIncarnationId = a.turnIncarnationId;
      const stop =
        a.turnIncarnationId === null
          ? undefined
          : await findTaskPauseStop(writer, {
              agentId: a.id,
              runtimeId,
              executionGeneration: a.executionGeneration,
              spawnIncarnationId: a.turnIncarnationId,
            });
      const pauseOwned =
        stop !== undefined ||
        (await readTaskExecutionPaused(writer, { taskId: a.taskId, agentId: a.id }));
      const lifecycle = await appendRuntimeAgentLifecycleWithMutations(writer, {
        taskId: a.taskId,
        agentId: a.id,
        signalId: authority
          ? `runtime-close:${authority.connectionId}:${String(a.id)}:${String(a.executionGeneration)}`
          : `runtime-close:legacy:${runtimeId}:${String(a.id)}:${String(a.executionGeneration)}`,
        payload: {
          type: "AgentLifecycleDisconnected",
          agentId: a.id,
          runtimeId,
          executionGeneration: a.executionGeneration,
          spawnIncarnationId: disconnectIncarnationId,
          state: nextState,
          runtimeObservedAt: now.toISOString(),
        },
        ownerMutations: [
          {
            ownerKind: "agent",
            ownerId: a.id,
            expected: {
              runtimeId: a.runtimeId,
              executionGeneration: a.executionGeneration,
              state: a.state,
              pid: a.pid,
              devServerId: a.devServerId,
              devServerUrl: a.devServerUrl,
              playwrightSessions: a.playwrightSessions,
              dreamingRequestedAt: a.dreamingRequestedAt,
              dreamingQueuedAt: a.dreamingQueuedAt,
              resumeNudgePending: a.resumeNudgePending,
              errorType: a.errorType,
              errorCoordinatorNotifiedAt: a.errorCoordinatorNotifiedAt,
              retryNotBefore: a.retryNotBefore,
              retryReason: a.retryReason,
              intentionalStopAt: a.intentionalStopAt,
              stopReason: a.stopReason,
              stoppedAt: a.stoppedAt,
              runningMs: a.runningMs,
              runningSince: a.runningSince,
              runtimeObservedState: a.runtimeObservedState,
              runtimeObservedAt: canonicalOwnerMutationDate(a.runtimeObservedAt),
              runtimeObservedSpawnIncarnationId: a.runtimeObservedSpawnIncarnationId,
              runtimeObservedTurnEpoch: a.runtimeObservedTurnEpoch,
            },
            changes: {
              runtimeId: a.runtimeId,
              executionGeneration: a.executionGeneration,
              state: nextState,
              pid: null,
              devServerId: null,
              devServerUrl: null,
              playwrightSessions: null,
              dreamingRequestedAt: pauseOwned ? a.dreamingRequestedAt : null,
              dreamingQueuedAt: pauseOwned ? a.dreamingQueuedAt : null,
              resumeNudgePending: pauseOwned
                ? a.resumeNudgePending
                : executionInvalidated
                  ? false
                  : userRecoveryFenced
                    ? a.resumeNudgePending
                    : a.state === "working"
                      ? true
                      : a.resumeNudgePending,
              errorType: executionInvalidated ? EXECUTION_REPO_INVALIDATED : a.errorType,
              errorCoordinatorNotifiedAt:
                pauseOwned || executionInvalidated || userRecoveryFenced
                  ? a.errorCoordinatorNotifiedAt
                  : null,
              ...(pauseOwned
                ? { retryNotBefore: a.retryNotBefore, retryReason: a.retryReason }
                : retryAfterClose),
              intentionalStopAt: executionInvalidated
                ? (a.intentionalStopAt ?? now)
                : a.intentionalStopAt,
              stopReason: executionInvalidated ? EXECUTION_REPO_INVALIDATED : a.stopReason,
              runtimeObservedState: "unknown",
              runtimeObservedAt: canonicalOwnerMutationDate(now),
              runtimeObservedSpawnIncarnationId: a.turnIncarnationId,
              runtimeObservedTurnEpoch: null,
              ...projectedRuntimeAgentTiming(a, nextState, now),
            },
          },
        ],
      });
      // The chat carrier says "this disconnect interrupted the agent's work",
      // so only a working process gets one. An idle or errored agent loses
      // nothing a chat row could explain, and a fenced `errored` row
      // (repository invalidation, nudge loop, spawn failure) has no pid yet
      // stays selected on every close of its runtime.
      const wireEvent =
        lifecycle.applied && a.pid !== null && a.state === "working" && !pauseOwned
          ? await insertTaskEventRow(writer, {
              taskId: a.taskId,
              agentId: a.id,
              eventType: "RuntimeDisconnected",
              source: "runtime",
              payload: { type: "RuntimeDisconnected", runtimeId, agentId: String(a.id) },
            })
          : undefined;
      return { lifecycle, wireEvent, pauseOwned };
    };
    let committed: Awaited<ReturnType<typeof appendDisconnect>> | undefined;
    try {
      committed = authority
        ? await authority.runFenced(db, (writer) => appendDisconnect(writer as Tx))
        : await db.transaction(appendDisconnect);
    } catch (error) {
      if (!(error instanceof TaskOwnerMutationConflictError)) throw error;
    }
    // The owner moved off this runtime or is no longer live: nothing to park.
    if (committed === null) continue;
    if (!committed) {
      // No redelivery to arrange here — a socket close is not a durable frame.
      // The agent keeps its pre-close row until the reconnect's ActiveAgents
      // snapshot (or, for a lease expiry, the next pass) settles it, so say so.
      //
      // `continue`, not `return`: one agent losing its CAS says nothing about
      // its siblings on the same runtime, and abandoning them would leave
      // every other task on this runtime unparked and its projections
      // unrefreshed.
      logStateDecision({
        subject: "agent",
        subjectId: snapshot.id,
        decision: "conflict",
        reason: "owner_cas_conflict",
        site: "signals.socket-closed",
        runtimeId,
        agentId: snapshot.id,
        taskId: snapshot.taskId,
        executionGeneration: snapshot.executionGeneration,
        from: snapshot.state,
      });
      ownerConflict = true;
      continue;
    }
    if (committed.wireEvent) await publishInsertedTaskEvent(db, committed.wireEvent);
    await publishRuntimeLifecycleIntents(db, [committed.lifecycle.publicationIntent], authority);
    if (committed.pauseOwned) pausedDisconnectTasks.add(snapshot.taskId);
    else {
      throwIfCloseAborted(signal);
      await dispatchPendingInputsForAgent(db, snapshot.id, { authority, signal });
    }
  }
  // Release any worker queued behind a now-disconnected dreamer. Dispatch needs
  // a still-connected runtime for the next worker, so this is a no-op unless a
  // sibling lives on a different (connected) runtime — harmless otherwise.
  const affectedTasks = [...new Set(rows.map((a) => a.taskId))];
  for (const tid of affectedTasks) {
    if (pausedDisconnectTasks.has(tid) || (await readTaskExecutionPaused(db, { taskId: tid })))
      continue;
    throwIfCloseAborted(signal);
    // The queued sibling may live on another runtime. A's close token only
    // fences discovering A's affected tasks; the target owns this work.
    await dispatchNextWorkerDreamWithRuntimeAuthority(db, tid, undefined, { signal }).catch(
      (err) => {
        if (err instanceof RuntimeCloseAbortedError) throw err;
        console.warn(`[signals] dispatch next worker dream after socket close, task ${tid}:`, err);
      },
    );
  }

  if (ownerConflict && options.retainOnOwnerConflict) return "incomplete";
  return releaseRuntimeLease(db, runtimeId, authority, signal);
}

async function releaseRuntimeLease(
  db: AppDb,
  runtimeId: string,
  authority?: SessionAuthority,
  signal?: AbortSignal,
): Promise<RuntimeSessionCloseResult> {
  // Clear durable authority only after every effect that needs to prove it.
  // Do NOT clear connectedAt on disconnect. Its semantics are "first-or-most-recent
  // connection timestamp", not "live-connection timestamp". The handshake gate in
  // signals/handshake.ts uses `WHERE connectedAt IS NOT NULL` to detect first-ever
  // installs and only reconcile role adapters once. Nulling it here causes the gate
  // to re-fire on every redeploy, which silently overwrites role models whenever the
  // reconnecting runtime reports a narrower availableAdapters list.
  // Liveness is signalled by `runtimes.status` and the in-memory connection map.
  // An asleep runtime (`idle` or `queued`) keeps its status across the close so
  // it remains placeable.
  const clearAuthority = (writer: AppDbOrTx) =>
    writer
      .update(runtimes)
      .set({ status: statusAfterConnectionLossSql(), activeConnectionId: null })
      .where(
        and(
          eq(runtimes.id, runtimeId),
          authority ? eq(runtimes.activeConnectionId, authority.connectionId) : undefined,
          authority ? eq(runtimes.activeConnectionSeq, authority.activeConnectionSeq) : undefined,
        ),
      )
      .returning();

  const disconnectedRows = await db
    .transaction(async (tx) => {
      await lockRuntimeAuthorityGates(tx, [runtimeId], "update");
      await authority?.assertHeld(tx);
      throwIfCloseAborted(signal);
      return clearAuthority(tx);
    })
    .catch((error: Error) => {
      if (error instanceof SessionSupersededError) return undefined;
      throw error;
    });

  if (!disconnectedRows || disconnectedRows.length === 0) return "superseded";
  await publishForRuntime(db, runtimeId);
  return "released";
}

export const runtimeWebSocketDeps: RuntimeWsDeps = {
  onSignal: handleRuntimeSignal,
  rejectSignal: async ({ error, authority, ...input }) => {
    const rejection = permanentRuntimeSignalRejection(error, input.signalId, input.signal);
    if (!rejection) return null;
    const recorded = await recordRuntimeSignalRejection(getDb(), authority, {
      ...input,
      rejection,
    });
    if (!recorded) return null;
    const effectId = recorded.effectId;
    return {
      code: rejection.code,
      detail: rejection.detail,
      ...(effectId
        ? {
            afterRelease: async () => {
              await runEffectSweep(getDb(), {
                kinds: ["runtime_processing_failure"],
                effectIds: [effectId],
              });
            },
          }
        : {}),
    };
  },
  rejectInvalidSignal: async ({ authority, signalType, agentId, issues, ...input }) => {
    const rejection: PermanentRuntimeSignalRejection = {
      code: "invalid_signal",
      detail: `invalid ${signalType} signal: ${issues.join(", ")}`,
    };
    return (await recordRuntimeSignalRejection(getDb(), authority, {
      ...input,
      invalid: { signalType, agentId },
      rejection,
    }))
      ? rejection
      : null;
  },
  onAdmissionProof: (proof, pending, ctx) =>
    handleAdmissionProof(getAdmissionDb(), proof, pending, ctx),
  onRuntimeSocketClosed: handleRuntimeSocketClosed,
  onRuntimePing: async (runtimeId, connectionId, activeConnectionSeq, payload) => {
    const db = getAdmissionDb();
    if (runtimeAdmissionExpired(runtimeId, connectionId, activeConnectionSeq)) {
      invalidateRuntimeSocketAuthority(
        runtimeId,
        connectionId,
        activeConnectionSeq,
        "readmit",
        4001,
      );
      return;
    }
    const fingerprint = runtimeAdmissionFingerprint(runtimeId, connectionId, activeConnectionSeq);
    if (fingerprint !== undefined) {
      if ((await runtimeKeySetDigest(db, runtimeId)) !== fingerprint) {
        invalidateRuntimeSocketAuthority(
          runtimeId,
          connectionId,
          activeConnectionSeq,
          "readmit",
          4001,
        );
        return;
      }
    }
    const refreshed = await refreshRuntimeConnectionLease(
      db,
      runtimeId,
      connectionId,
      activeConnectionSeq,
      decodeRuntimeResourceSample(payload),
    );
    // The lease sweep or a takeover released this session: the socket holds
    // no authority. An ordinary close makes the runtime reconnect with its
    // current credentials.
    if (!refreshed) {
      invalidateRuntimeSocketAuthority(
        runtimeId,
        connectionId,
        activeConnectionSeq,
        "lease_released",
      );
    }
  },
};
