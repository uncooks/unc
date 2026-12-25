import {
  AgentDataRemovalPendingError,
  isAgentDataRemovalPendingError,
  removalHoldOpen,
  removalPending,
} from "./agent-data-removal-state";
import { CLOSURE_REVIEW_DREAM_HOLD_MS } from "./closure-review-dream-config";
import {
  applyPriorVerdict,
  blockedByEarlierInput,
  checkpointMatches,
  checkpointInput,
  claimGuard,
  prepareInputAuthority,
  retireUnsent,
  scalarRecoveryAllowed,
  transportGuard,
  afterClaimClear,
} from "./input-transport";
import { asError } from "@/server/tracing";
import { readReviewReminderOwner } from "@/server/engine/review-reminder-owners";
import { insertChildTransitionCompanion, type CompanionChildTransition } from "./child-transition";
import { childAdmissionMarker, childAdmissionIdFromDedupeKey } from "./handoff-event";
import {
  childInputAdmission,
  lockLinkedChildInputParent,
  linkedChildInputAllowed,
  authorizePendingLinkedChildInput,
} from "./linked-child-input-authority";
import { goalReplacementInputIsCurrent } from "./goal-replacement-inputs";
import { childStatusInputIsCurrent } from "./child-status-inputs";
import {
  readTaskInputExecutionBlocked,
  taskInputExecutionReadySql,
} from "@/server/task-state/input-readiness";
import { activeConversationBranchRolloverSql } from "@/server/engine/results/conversation-branch-rollover-query";
import {
  CommandAckLostError,
  CommandNotDispatchedError,
  RuntimeSocketOnAnotherReplicaError,
} from "@/server/runtime/command-errors";
import { lifecycleTaskPrefixFromLockedRows } from "@/server/lifecycle/owner-locks";
import {
  usableRuntimeSignalOwners,
  type RuntimeSignalLifecycleOwnerRows,
} from "@/server/runtime/signal-owner-rows";
import { agentMayDream } from "./dream-eligibility";
import { TaskTerminalLeaseBusyError } from "@/server/task-state/terminal-lease";
import {
  type ContentionRetryOptions,
  type ContentionRetrySchedule,
  contentionRetryClock,
  LOCK_TIMEOUT_CONTENTION_RETRY,
  startContentionRetry,
  withDbRetry,
  withTaskTerminalLeaseRetry,
} from "@/server/db/retry";
import {
  decisionRuntimeInputReady,
  decisionRuntimeInputNeedsAcceptance,
  acceptDecisionRuntimeInput,
  resetDecisionRuntimeInput,
  lockDecisionRuntimeOwner,
} from "@/server/integrations/routing/decision-runtime-order";
import { markChannelInputWorking } from "@/server/integrations/outbound/status-snapshot";
import { parentFirstTaskOrder } from "@/server/task-state/task-batch-locks";
import { sameHead } from "./mergeability-state";
import { ensureMemoryConflictMaterialized } from "./memory/conflict-materialization";
import type { BeforeRuntimeDispatch } from "@/server/runtime/dispatch-policy";
import {
  currentPublicationGateKeys,
  notePendingInputFrameWritten,
  notePendingInputOutcome,
  releasePublicationGateKeys,
  type PendingInputNonSendOutcome,
} from "@/server/replica/publication-gate";
import { describeDbError } from "@/server/db/error";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { chatRoutingContext } from "@/server/engine/chat-routing-context";
import { goalChildInputIsCurrent } from "./goal-child-inputs";
import { draftNoticeIsCurrent, lockDraftNoticeSource } from "./draft-notice";
import { McpToolError } from "./mcp-tool-error";
export { McpToolError, isMcpToolError, type McpToolErrorOptions } from "./mcp-tool-error";
import { requestDispatch } from "@/server/scheduler/wakeups";
import type { PendingInputDispatchGuard } from "@/server/db/schema";
import type { RuntimeStageResult } from "@/server/scheduler/types";
import { withNotificationPublicationTransaction } from "@/server/notifications/notifications";
import { createHash } from "node:crypto";
import {
  and,
  asc,
  desc,
  eq,
  getColumns,
  gt,
  inArray,
  isNotNull,
  isNull,
  like,
  ne,
  notInArray,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { ulid } from "ulid";
import { automaticRecoveryRefusal } from "@/server/db/lifecycle";
import {
  assertPendingAgentInputPayload,
  PENDING_AGENT_INPUT_MAX_PAYLOAD_BYTES,
  pendingAgentInputPayloadBytes,
} from "@/lib/pending-agent-input";
import { hasConversationRetention } from "@/lib/task-policy";
import type { AppDb } from "@/server/db/client";
import { withoutSchedulerAdmission } from "@/server/scheduler/admission";
import {
  collectCommitEffects,
  deferPendingInputDrain,
  handOffCommittedEffects,
  hasCommitCollector,
  hasCommitEffects,
  outsideCommitCollector,
} from "@/server/task-state/effects/deferred-dispatch";
import {
  collectPostcommitPublication,
  collectPublicationGate,
  hasDispatchCollection,
} from "@/server/scheduler/dispatch-collection";
import {
  AGENT_OWNER_COLUMNS,
  OwnerContext,
  RUNTIME_OWNER_COLUMNS,
  lockAgentInputOwner,
  lockTaskOwnerRow,
  type AgentOwner,
  type RuntimeOwner,
} from "@/server/task-state/owner-context";
import type { TaskEffectRow } from "@/server/task-state/effects/claim";
import {
  activeDrainPassAgent,
  DrainYieldToReservedRowError,
  isReservedForAnotherOwner,
  noteReservedHeadYield,
  releasePendingInputReservation,
  type PendingInputReservation,
  registerBackgroundDrainRunner,
  requestBackgroundDrain,
  runDirectDrain,
  type BackgroundDrainRunner,
} from "./pending-input-drain-lanes";
import {
  agents,
  artifacts,
  events,
  forkSpawnAttempts,
  pendingAgentInputs,
  plans,
  pollGuardrailEpisodes,
  resultAttempts,
  runtimes,
  taskResults,
  taskEffects,
  tasks,
  todos,
  taskStates,
  type PendingAgentInputKind,
  type FrozenDocumentManifestEntry,
} from "@/server/db/schema";
import {
  CommandAckRejectedError,
  checkoutReviewHeadCommand,
  sendInputCommand,
  sendRuntimeCommand,
} from "@/server/runtime/commands";
import {
  authorityForRuntime,
  isRuntimeConnected,
  runtimeSocketOnAnotherReplica,
} from "@/server/runtime/connection";
import {
  failReviewCheckout,
  pendingInputReviewCheckout,
  REVIEW_CHECKOUT_ACK_TIMEOUT_MS,
  REVIEW_CHECKOUT_FAILED_PREFIX,
  reviewCheckoutIsCurrent,
  type PendingReviewCheckout,
} from "./validation-review-checkout";
import {
  armSpawnForQueuedInputInTransaction,
  dispatchQueuedInputOwnerRoute,
  ensureQueuedInputOwner,
  hasPendingStartDemand,
  startDemandRowSql,
  flushCommitEffects,
  publishArmedAgentSpawnRepair,
  readSucceededWakeInputOwner,
  type QueuedInputOwnerRoute,
} from "@/server/engine/spawn-repair";
import { insertTaskEventRowIfAbsent, publishInsertedTaskEvent } from "@/server/engine/events";
import { checkoutReviewHeadResultSchema, type CommandAckMessage } from "@/server/runtime/protocol";
import { runInBackground } from "./background";
import {
  buildSystemInputPayload,
  type SystemInputSender,
} from "@/server/engine/system-input-payload";
import type { SystemInputKind } from "@/server/db/json-types";
import { dbNow } from "@/server/db/sql-clock";
import {
  COUNTED_SYSTEM_INPUT_KINDS,
  tryChargeSystemInputCounter,
} from "@/server/engine/system-input-counter";
import {
  ensureAgentRunningForPendingInput,
  wakeDormantTaskForForeignInput,
  armConversationReviveRepair,
} from "@/server/engine/dormancy-wake";
import { recordTaskCardUpsert } from "@/server/task-state/card-publication";
import {
  endActivePollGuardrailEpisode,
  endActivePollGuardrailEpisodeInTransaction,
} from "@/server/engine/poll-guardrails";
import {
  SessionSupersededError,
  type AppDbOrTx,
  type SessionAuthority,
} from "@/server/runtime/session-authority";
import {
  agentInputCapability,
  agentInputCapabilityForTask,
  waitOnlyRecipientSql,
  dreamAgentInputKinds,
  hasAcceptedSpawnReservation,
  type AgentInputCapability,
} from "@/server/engine/agent-input-capability";
import type { Tx } from "@/server/task-state/tx";
import { readTaskLifecycleState } from "@/server/engine/task-lifecycle-state";
import {
  readDeliverableReviewOwnerId,
  resultDecisionOwnerHolds,
} from "@/server/engine/task-owner-state";
import {
  associateWireframeReferencesInTransaction,
  type AssociateWireframeReferencesInput,
} from "@/server/engine/wireframe-ref-ingress";
import { queuedReasonForAgent, type QueueReason } from "@/server/engine/queue-reason";
import {
  EmittedSystemInputs,
  insertPendingAgentInput,
  type PendingInputTranscript,
} from "@/server/engine/pending-input-insert";
import {
  FrozenDocumentManifestRefusalError,
  prepareFrozenDocumentManifestRefs,
  sameDocumentManifest,
} from "@/server/engine/document-manifest";
import { rewriteDocumentManifestLinks } from "@/server/engine/document-manifest-links";
import {
  prelockReviewExitValidation,
  resumeTaskFromReviewInTransaction,
  ASSESSMENT_RESUME_SIGNALS,
  publishAssessmentResumePostcommit,
  withReviewExitPrelockRetry,
} from "@/server/engine/review";
import {
  readNudgePhaseFacts,
  nudgeIdleIsCurrent,
  nudgePhaseAllows,
  DEFERRED_PHASE_CHECKED_NUDGE_KINDS,
} from "@/server/engine/planning-nudges";
import { publishCommittedTaskMutationWithoutPreImage } from "@/server/engine/user-signals";
import { closePlanValidationAfterFailedAssignment } from "@/server/engine/plan-validation";
import { dreamWakeBlocksDelivery as blocks } from "@/server/engine/dream-wake";
import { todoFileSelection, todoPushReadLine } from "@/server/engine/todo-files";
import {
  appendUnavailableUploadsNote,
  preparePayloadWithUploads,
  unavailableUploadsNote,
} from "@/server/engine/uploads";
import {
  terminallyRemovePendingInput,
  pendingInputTerminalRemovalIdentity,
  terminallyRemovePendingInputsForTask,
  retireDormantTodoReminders,
} from "@/server/engine/pending-input-outbox";
import {
  prelockPendingHandoffReturn,
  authorizePendingHandoffReturn,
} from "@/server/engine/handoff-return-delivery";
import { armPendingInputInterruptAfterInput } from "@/server/task-state/effects/replanning-interrupt";
import { lockReplacementStartFailureParentRows } from "@/server/engine/goal-child-replacement-start-failure";
import {
  readOpenCoordinatorQuestions,
  readUnhandledBlockers,
  renderStaleBlockerNudgeText,
  sameBlockerSet,
  staleBlockerListedIds,
} from "@/server/engine/stale-blocker-text";
type DbTx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];
type DbWriter = DbTx | AppDb;

export type PendingInputDispatchFence = (
  dispatch: () => void,
  deliveryAttemptId?: string,
  writer?: AppDbOrTx,
) => Promise<void>;

function resultInvalidationAttemptId(notificationId: string | null): string | null {
  return notificationId?.match(/^result-invalidated:([0-7][0-9A-HJKMNP-TV-Z]{25})$/)?.[1] ?? null;
}

/** Only a different source-branch head supersedes a queued conflict notice. */
async function isMergeConflictNoticeStale(db: AppDbOrTx, row: PendingInputRow): Promise<boolean> {
  const eventId = row.notificationId?.match(/^merge-conflict:(.+)$/)?.[1];
  if (eventId === undefined) return false;
  const [source] = await db
    .select({ createdAt: events.createdAt, payload: events.payload })
    .from(events)
    .where(
      and(
        eq(events.id, eventId),
        eq(events.taskId, row.taskId),
        eq(events.eventType, "WebhookMergeConflict"),
      ),
    )
    .limit(1);
  if (source?.payload.type !== "WebhookMergeConflict" || !source.payload.headSha) return false;
  const [pr] = await db
    .select({ refData: artifacts.refData })
    .from(artifacts)
    .where(
      and(
        eq(artifacts.taskId, row.taskId),
        eq(artifacts.type, "pr"),
        eq(artifacts.prNumber, source.payload.prNumber),
      ),
    )
    .limit(1);
  const [push] = await db
    .select({ refData: artifacts.refData })
    .from(artifacts)
    .where(
      and(
        eq(artifacts.taskId, row.taskId),
        eq(artifacts.agentId, row.targetAgentId),
        eq(artifacts.type, "branch-pushed"),
        gt(artifacts.createdAt, source.createdAt),
        typeof pr?.refData.headBranch === "string"
          ? sql`${artifacts.refData}->>'branch' = ${pr.refData.headBranch}`
          : undefined,
      ),
    )
    .orderBy(desc(artifacts.createdAt), desc(artifacts.id))
    .limit(1);
  return (
    typeof push?.refData.sha === "string" && !sameHead(push.refData.sha, source.payload.headSha)
  );
}

/**
 * The failed head and the newest head the coordinator pushed after a queued
 * CI-failure notice's `WebhookCheckCompleted` event, when the two differ. The
 * notice still goes out, led by a note naming both: the newer push may leave
 * the failure in place. A push of the failed head itself, or an event without
 * a recorded head, yields null.
 */

class StalePendingInputSourceError extends Error {
  constructor() {
    super("Pending input source is stale");
    this.name = "StalePendingInputSourceError";
  }
}

class StaleMergeConflictNoticeError extends StalePendingInputSourceError {}

/** A queued reminder whose task phase no longer admits its kind. */
class PhaseDeniedReminderError extends StalePendingInputSourceError {
  constructor() {
    super();
    this.name = "PhaseDeniedReminderError";
  }
}

/**
 * True when the row is a reminder from `DEFERRED_PHASE_CHECKED_NUDGE_KINDS`
 * (read off its covering SystemInput event) and the task's current phase no
 * longer admits that kind. A task that no longer exists admits nothing.
 */
async function reminderPhaseDenied(
  db: AppDbOrTx,
  row: PendingInputRow,
  /** The covering event's type and kind when the caller already joined it. */
  trigger?: PendingInputTrigger,
): Promise<boolean> {
  if (row.dispatchGuard?.kind === "git_push_remote_head_moved") {
    const [owner] = await db
      .select({ task: tasks, state: taskStates, agent: agents })
      .from(tasks)
      .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
      .innerJoin(agents, and(eq(agents.taskId, tasks.id), eq(agents.wireName, "coordinator")))
      .where(eq(tasks.id, row.taskId))
      .limit(1);
    const guard = row.dispatchGuard;
    return (
      !owner ||
      owner.state.phase === "closed" ||
      owner.state.cycle !== guard.cycle ||
      owner.agent.id !== guard.coordinatorAgentId ||
      row.targetAgentId !== guard.coordinatorAgentId ||
      owner.task.codeTargetEpoch !== guard.epoch ||
      owner.task.codeTargetPushRefusedAt === null
    );
  }
  if (row.dispatchGuard?.kind === "nudge") {
    const idle = row.dispatchGuard.idle;
    if (idle) {
      const [agent] = await db
        .select({
          executionGeneration: agents.executionGeneration,
          turnIncarnationId: agents.turnIncarnationId,
          observedState: agents.runtimeObservedState,
          observedIncarnationId: agents.runtimeObservedSpawnIncarnationId,
          observedTurnEpoch: agents.runtimeObservedTurnEpoch,
        })
        .from(agents)
        .where(eq(agents.id, row.targetAgentId))
        .limit(1);
      if (!agent || !nudgeIdleIsCurrent(agent, idle)) return true;
    }
    const facts = await readNudgePhaseFacts(db, row.taskId);
    if (
      row.dispatchGuard.owner &&
      !(await readReviewReminderOwner(db, row.taskId, row.targetAgentId, row.dispatchGuard.owner))
    )
      return true;
    // A todo reminder is moot once nothing open targets its recipient, e.g.
    // replanning cancelled the coordinator's tracking todos after it queued.
    if (row.dispatchGuard.nudgeKind === "incomplete_todos_nudge") {
      const [open] = await db
        .select({ id: todos.id })
        .from(todos)
        .where(and(eq(todos.targetAgentId, row.targetAgentId), eq(todos.completed, false)))
        .limit(1);
      if (!open) return true;
    }
    return !facts || !nudgePhaseAllows(row.dispatchGuard.nudgeKind, facts.phase, facts);
  }
  const listedBlockers = await staleBlockerListedIds(db, row);
  if (listedBlockers !== null) {
    // Moot once none of its listed blockers is still open and unhandled.
    const remaining = await readUnhandledBlockers(db, {
      taskId: row.taskId,
      coordinatorId: row.targetAgentId,
      todoIds: listedBlockers,
    });
    return remaining.length === 0;
  }
  if (row.dispatchGuard?.kind === "result_acceptance_refusal") {
    // The refused attempt must still own the Result decision; a resubmission
    // or closure makes the nudge moot.
    return !(await resultDecisionOwnerHolds(db, row.taskId, row.dispatchGuard));
  }
  if (row.dispatchGuard?.kind === "dream") {
    // A successful close rebinds a kept dream prompt's guard to the closed
    // state, possibly after the caller read `row`. One statement reads the
    // persisted guard and the owner state from the same snapshot.
    const [owner] = await db
      .select({
        agent: agents,
        state: taskStates,
        task: tasks,
        guard: pendingAgentInputs.dispatchGuard,
      })
      .from(pendingAgentInputs)
      .leftJoin(agents, eq(agents.id, pendingAgentInputs.targetAgentId))
      .leftJoin(tasks, eq(tasks.id, agents.taskId))
      .leftJoin(taskStates, eq(taskStates.taskId, tasks.id))
      .where(eq(pendingAgentInputs.id, row.id))
      .limit(1);
    // A removed row has nothing left to deny.
    if (!owner) return false;
    const guard = owner.guard;
    if (guard?.kind !== "dream") return false;
    return (
      !owner.agent ||
      !owner.task ||
      !owner.state ||
      !agentMayDream({ taskKind: owner.task.kind, wireName: owner.agent.wireName }) ||
      owner.agent.taskId !== row.taskId ||
      owner.agent.executionGeneration !== guard.executionGeneration ||
      owner.agent.turnIncarnationId !== guard.spawnIncarnationId ||
      owner.agent.dreamingRequestedAt?.toISOString() !== guard.dreamingRequestedAt ||
      (guard.dormancyStartedAt !== undefined &&
        owner.task.dormancyStartedAt?.toISOString() !== guard.dormancyStartedAt) ||
      (guard.phaseChangedAt !== undefined &&
        owner.state.phaseChangedAt.toISOString() !== guard.phaseChangedAt)
    );
  }
  if (row.triggeringEventId === null) return false;
  let notice: PendingInputTrigger;
  if (trigger === undefined) {
    const [event] = await db
      .select({ payload: events.payload })
      .from(events)
      .where(and(eq(events.id, row.triggeringEventId), eq(events.taskId, row.taskId)))
      .limit(1);
    notice = event
      ? {
          type: event.payload.type,
          kind: event.payload.type === "SystemInput" ? event.payload.kind : null,
        }
      : null;
  } else {
    notice = trigger;
  }
  if (notice?.type !== "SystemInput" || notice.kind === null) return false;
  const kind = notice.kind as SystemInputKind;

  if (!DEFERRED_PHASE_CHECKED_NUDGE_KINDS.has(kind)) return false;
  const facts = await readNudgePhaseFacts(db, row.taskId);
  return !facts || !nudgePhaseAllows(kind, facts.phase, facts);
}

/**
 * Why a message ended up in `pending_agent_inputs` instead of a live PTY.
 *
 * `{queued: true}` alone is not enough to talk to a human with: it covers both
 * an agent that is mid-turn and will drain this within the second, and a task
 * whose runtime is gone. Every branch that queues names its own case here.
 *
 *  * `busy` — the agent is alive and working; the flush/idle drain picks this
 *    up on its current or next turn;
 *  * `dreaming` — a memory-review prompt owns the PTY right now;
 *  * `shutting_down` — a stop has been requested (`shutdownRequestedAt`) and the
 *    process is on its way out, so nothing is going to read this before it dies;
 *  * `respawning` — no live process: the agent exited or errored and a respawn
 *    is being attempted, or a dormant/parked task is being woken for it;
 *  * `disconnected` — the runtime is not connected at all;
 *  * `forced` — the caller demanded a durable row and never wanted a live send;
 *  * `lock_lost` — the agent looked deliverable, then the row-locked recheck
 *    disagreed and the EXECUTION moved (a reset, or the runtime went away). A
 *    recheck that only caught the agent starting a turn is `busy` instead —
 *    same generation, same live runtime, drained within the second;
 *  * `send_failed` — the send itself threw after the target validated.
 *
 * The last two matter most and are the easiest to get wrong: the agent was
 * live a moment earlier, so nothing else on any surface tells the reader that
 * their message is now sitting in a queue.
 */
export type { QueueReason } from "@/server/engine/queue-reason";

/**
 * Which queue outcomes owe the human a sentence.
 *
 * Not every wait is worth saying out loud. `busy` means the agent is mid-turn
 * and reads the message on this turn or the next. In that case the eyes
 * reaction on the message is the complete story, and queued prose would be
 * immediately stale.
 *
 * Everything else is a wait no other surface reports: no live process, no
 * runtime, a blocker somebody else has to resolve, a process being killed, an
 * execution that moved between the read and the send, a send that threw.
 *
 * Lives here rather than with the Slack transports because it is a property of
 * the reason.
 */
export { queueReasonNeedsNotice } from "@/server/engine/queue-reason";

export interface DeliverOpts {
  taskId: string;
  targetAgentId: number;
  payload: string;
  /** Immutable exact revisions that must exist on the target runtime before this payload. */
  documentManifest?: readonly FrozenDocumentManifestEntry[] | null;
  /** Interrupt the accepting live turn after SendInput queues this payload. */
  interruptAfterInput: boolean;
  /** Kind of notification — drives insert-time dedup and drain-time staleness checks. */
  kind: PendingAgentInputKind;
  /** Optional ref id (todo id, message id, commit sha) — used as a dedup key for per-event kinds. */
  refId?: string | null;
  /** When false, skip writing a SystemInput event row for this delivery. Defaults to true. */
  recordSystemInput?: boolean;
  /** Stable transcript identity for receipt-backed input replay. */
  systemInputDedupeKey?: string;
  /** Human-facing outcome of a newly admitted input, committed with it. */
  companionTranscriptEvent?: CompanionChildTransition;
  /**
   * Structured form of the delivery, recorded on the `SystemInput` event so the
   * transcript can render a directed message instead of re-parsing `payload`.
   * Comms kinds (assignment / question / blocker / their resolutions) set these;
   * everything else omits them and renders as a plain system bubble.
   */
  sender?: SystemInputSender;
  /** Todo this delivery is about, for the transcript's `#seq` link. */
  todoSeq?: number | null;
  /** The sender's own content, without the scaffolding wrapped around
   *  `payload`. Falls back to `payload` when absent. */
  body?: string | null;
  /** Prose supplied by an agent. Generated delivery scaffolding must stay out. */
  authorControlledWireframeText?: Omit<AssociateWireframeReferencesInput, "taskId" | "actor">;
  /**
   * Runs in the writer that inserted a new input row, beside the wireframe
   * association; an adopted or replayed row runs nothing.
   */
  afterInputInserted?: (writer: Tx) => Promise<void>;
  /** Opaque event id of the UserChat that triggered this delivery — echoed back via InputSent for client pending-bubble correlation. */
  triggeringEventId?: string | null;
  /** Stable control-plane dedup identity for durable pending notification rows; never sent over the runtime wire. */
  notificationId?: string | null;
  /** Stable row identity reserved by the ingress transaction. */
  pendingInputId?: string;
  /**
   * Internal: rows this delivery sends with its own direct pass
   * (`throwOnDirectFailure` or `dispatchFence`).
   */
  ownedRows?: Set<string>;
  /** Internal: reservations this delivery made at insert, released when it returns. */
  ownedReservations?: PendingInputReservation[];
  /**
   * The producer's reservation of the `reservedNotificationId` row, handed to
   * this delivery: released when it returns.
   */
  reservation?: PendingInputReservation;
  /** Compatibility hook for non-provider callers that need the routing reason. */
  onQueued?: (
    db: DbWriter,
    taskCardSource: { cardChangeSeq: number },
    reason: QueueReason,
  ) => Promise<void>;
  /** Receives the committed post-wake/reopen state before any runtime I/O. */
  onTaskCardSource?: (source: { cardChangeSeq: number }) => void;
  /** Persist without attempting runtime dispatch. */
  forceQueue?: boolean;
  /** Direct child whose live goal relation authorizes this notice. */
  sourceChildTaskId?: string;
  /** Validation dispatches must surface a live-runtime rejection so their
   * linked pass can be terminally closed instead of hanging behind a retry. */
  throwOnDirectFailure?: boolean;
  /** Exact validator generation that owns a pre-reserved input. */
  expectedExecutionGeneration?: number;
  /**
   * Exact pending row already committed by an external-source transaction.
   * Direct delivery claims this row before sending; queue paths leave it in
   * place. This closes the marker-committed / delivery-not-yet-owned crash gap.
   */
  reservedNotificationId?: string;
  /** Last synchronous authority fence around the runtime socket write. */
  dispatchFence?: PendingInputDispatchFence;
  dispatchGuard?: PendingInputDispatchGuard;
  /** Whether this input starts work or only reports background activity. */
  assessmentIntent?: "resume" | "preserve";
  /** Internal recursion fence after assess→execute atomically reserved this input. */
  assessmentOwnershipPrepared?: boolean;
  /** Exact assessment snapshot required by a compound review mutation. */
  assessmentExpected?: {
    revision?: number;
    cycle?: number;
    ownerKind: "result_attempt";
    ownerId: string;
  };
  /** Actor/source used by the exact assessment-to-execution reservation. */
  assessmentResume?: {
    userId: string;
    source: "user" | "system";
    ingress: "browser" | "mcp_agent" | "effect_callback";
  };
  /** Extra durable writes committed after resume and before the pending input. */
  onAssessmentReserved?: (db: Tx) => Promise<void>;
  /** Parent owners locked before the child assessment projection. */
  onAssessmentPrelock?: (db: Tx) => Promise<void>;
  /** Related task projections changed by the compound assessment mutation. */
  additionalAssessmentPublicationTaskIds?: readonly string[];
  /** Producer marker committed in the same transaction as a newly owned row. */
  reservePendingInputProduction?: (db: Tx) => Promise<boolean>;
  /** The callback owns the exact lifecycle edge and card instead of generic assess resume. */
  assessmentLifecycleOwnedByCallback?: boolean;
}

export const PENDING_INPUT_FLUSH_BATCH_ROWS = 16;
export const PENDING_INPUT_FLUSH_MAX_EXAMINED = 64;
export const PENDING_INPUT_FLUSH_MAX_REMOVED = 512;
export const PENDING_INPUT_FLUSH_MAX_BYTES = 4 * 1024 * 1024;
export type PendingInputRow = typeof pendingAgentInputs.$inferSelect;

async function publishRecordedSystemInput(
  db: AppDb,
  event: typeof events.$inferSelect | undefined,
  authority?: SessionAuthority,
): Promise<void> {
  if (!event) return;
  await publishInsertedTaskEvent(db, event, authority);
}

/**
 * Why a delivery handed nothing to the agent and kept nothing for it.
 *
 * - `retired`: the target was retired (`RETIRED_STOP_REASON`);
 * - `needs_manual_start`: `nudge_loop` or execution-repository invalidation,
 *   which only a human Start clears;
 * - `stopped`: any other final deliberate stop (user Stop, completed shutdown);
 * - `loop_breaker`: the system-input budget refused the input or errored the target;
 * - `suppressed`: the target awaits a reply and this kind is noise to it;
 * - `refused`: task policy refused the input or the lifecycle owner refused to start the target.
 */
export type DroppedInputCause =
  | "retired"
  | "needs_manual_start"
  | "stopped"
  | "loop_breaker"
  | "suppressed"
  | "refused";

/**
 * What happened to one delivery. `dropped` is its own variant so no caller can
 * read a discarded input as a live send.
 */
export type DeliveryResult =
  | { outcome: "sent" }
  | { outcome: "queued" }
  | { outcome: "dropped"; cause: DroppedInputCause };

const QUEUED: DeliveryResult = { outcome: "queued" };

/** Tool-response fields for a delivery: `queued` while it waits, `dropped` with its cause. */
export function deliveryReport(result: DeliveryResult): {
  queued?: true;
  dropped?: DroppedInputCause;
} {
  if (result.outcome === "queued") return { queued: true };
  if (result.outcome === "dropped") return { dropped: result.cause };
  return {};
}

/** Classify a `drop` capability from the target row that caused it. */
export function droppedInputCause(
  agent: Parameters<typeof automaticRecoveryRefusal>[0],
): DroppedInputCause {
  const refusal = automaticRecoveryRefusal(agent);
  if (refusal === "retired") return "retired";
  if (refusal === "nudge_loop") return "needs_manual_start";
  return "stopped";
}

const DROPPED_INPUT_REASON: Record<DroppedInputCause, string> = {
  retired: "it is retired",
  needs_manual_start: "it needs a Start from the task page",
  stopped: "it is stopped",
  loop_breaker: "the loop breaker is holding its inputs",
  suppressed: "it is waiting for a response",
  refused: "the delivery was refused",
};

/** Why `wire` did not get an input, for a user- or agent-facing message. */
export function describeDroppedInput(wire: string, cause: DroppedInputCause): string {
  return `${wire} did not receive it: ${DROPPED_INPUT_REASON[cause]}`;
}

/** Roll back producer markers when the locked recipient refuses input. */
class PendingInputAdmissionDroppedError extends McpToolError {
  constructor(readonly cause: DroppedInputCause) {
    super(`target agent does not accept input: ${cause}`);
    this.name = "PendingInputAdmissionDroppedError";
  }
}

/**
 * Comms kinds whose delivery starts work, so they resume a finite review. A
 * person's answer to a question is not work: it stays in review like a chat.
 */
const RESUMING_INPUT_KINDS: ReadonlySet<SystemInputKind> = new Set([
  "assignment",
  "question",
  "question_answered",
  "blocker",
  "blocker_resolved",
]);

/** A person's answer to a question, which keeps a review like their chat does. */
function isUserAnswer(opts: Pick<DeliverOpts, "sender">, inputKind: SystemInputKind): boolean {
  const userId = opts.sender?.userId;
  return inputKind === "question_answered" && typeof userId === "string" && userId.length > 0;
}

/** True when the input itself starts work and so leaves a deliverable review. */
function inputResumesAssessment(opts: DeliverOpts, inputKind: SystemInputKind): boolean {
  return (
    opts.assessmentIntent === "resume" ||
    (opts.assessmentIntent !== "preserve" &&
      (opts.assessmentResume !== undefined ||
        opts.assessmentLifecycleOwnedByCallback === true ||
        (RESUMING_INPUT_KINDS.has(inputKind) && !isUserAnswer(opts, inputKind))))
  );
}

/** The delivering task's authoritative assessment state. */
interface DeliveryGateRead {
  phase: string | null;
  assessMode: string | null;
}

async function readDeliveryGate(
  db: AppDbOrTx,
  taskId: string,
  _triggeringEventId: string | null,
): Promise<DeliveryGateRead> {
  const [row] = await db
    .select({
      phase: taskStates.phase,
      assessMode: taskStates.assessMode,
    })
    .from(taskStates)
    .where(eq(taskStates.taskId, taskId))
    .limit(1);
  return row ?? { phase: null, assessMode: null };
}

/**
 * True when this input must take an assessment reservation before it is
 * owned. A `staticResume` input returns the review to execution on the phase
 * alone. Ordinary delivery retains its stopped-agent wake path.
 */
function assessGateTrips(gate: DeliveryGateRead, staticResume: boolean): boolean {
  return gate.phase === "assess" && gate.assessMode !== "dormant" && staticResume;
}

function isDormantGate(gate: Pick<DeliveryGateRead, "phase" | "assessMode">): boolean {
  return gate.phase === "assess" && gate.assessMode === "dormant";
}

/** How the drain pass checks the assess gate in its pre-read and admission. */
interface PassAssessGate {
  taskId: string;
  triggeringEventId: string | null;
  staticResume: boolean;
  /** A person's answer keeps the review. */
  userInput: boolean;
  /** The delivering row: admission refuses to claim it while the gate trips. */
  rowId?: string;
}

interface DeliveryContext {
  inputKind: SystemInputKind;
  kind: PendingAgentInputKind;
  refId: string | null;
  triggeringEventId: string | null;
  transcript: () => PendingInputTranscript;
}

export async function deliverOrQueueToAgent(
  db: AppDb,
  opts: DeliverOpts,
  authority?: SessionAuthority,
): Promise<DeliveryResult> {
  const admission = (await childInputAdmission(db, opts))?.admission;
  if (admission && !childAdmissionIdFromDedupeKey(opts.notificationId))
    opts = {
      ...opts,
      notificationId: childAdmissionMarker(
        admission.id,
        opts.notificationId ?? opts.refId ?? ulid(),
      ).dedupeKey,
    };
  // A delivery that must see its own send outcome owns its row: it is
  // reserved at insert (or by the producer that pre-inserted it) and released
  // once this delivery's direct pass is over.
  const owns = opts.throwOnDirectFailure === true || opts.dispatchFence !== undefined;
  const ownedRows = owns ? new Set<string>() : undefined;
  const ownedReservations: PendingInputReservation[] = [];
  try {
    const result = await deliverAdmittedInput(
      db,
      ownedRows ? { ...opts, ownedRows, ownedReservations } : opts,
      authority,
    );
    if (result.outcome === "dropped") noteSettledWithoutSend(opts, "dropped");
    return result;
  } catch (error) {
    if (error instanceof PendingInputAdmissionDroppedError) {
      noteSettledWithoutSend(opts, "dropped");
      return { outcome: "dropped", cause: error.cause };
    }
    throw error;
  } finally {
    for (const reservation of ownedReservations) releasePendingInputReservation(reservation);
    if (opts.reservation) releasePendingInputReservation(opts.reservation);
  }
}

async function deliverAdmittedInput(
  db: AppDb,
  opts: DeliverOpts,
  authority?: SessionAuthority,
): Promise<DeliveryResult> {
  assertPendingAgentInputPayload(opts.payload);
  const inputKind = opts.kind;
  const triggeringEventId = opts.triggeringEventId ?? null;
  const shouldRecord = opts.recordSystemInput !== false;
  const ctx: DeliveryContext = {
    inputKind,
    kind: inputKind,
    refId: opts.refId ?? null,
    triggeringEventId,
    // Built at each insert site rather than once up front: a delivery that
    // records nothing and names no covering event is a bug, but a reserved
    // row is never inserted here, so raising eagerly would break that path.
    transcript: (): PendingInputTranscript => {
      if (shouldRecord) {
        return {
          emit: {
            kind: inputKind,
            ...(opts.systemInputDedupeKey ? { dedupeKey: opts.systemInputDedupeKey } : {}),
            ...(opts.sender ? { sender: opts.sender } : {}),
            ...(opts.todoSeq === undefined ? {} : { todoSeq: opts.todoSeq }),
            ...(opts.body === undefined ? {} : { body: opts.body }),
          },
        };
      }
      if (triggeringEventId === null) {
        throw new Error(
          "a delivery with recordSystemInput:false must name the event that already carries its prose",
        );
      }
      return { coveredByEventId: triggeringEventId };
    },
  };
  if (
    await readTaskInputExecutionBlocked(db, { taskId: opts.taskId, agentId: opts.targetAgentId })
  ) {
    if (ctx.kind === "resume_continue_nudge") return queuedWithoutSend(opts, "queued_for_wake");
    if (opts.reservedNotificationId === undefined)
      await persistPendingInput(db, { ...opts, forceQueue: true }, ctx, authority, undefined);
    return queuedWithoutSend(opts, "queued_for_wake");
  }
  const prepared = opts.assessmentOwnershipPrepared === true;

  if (!prepared && opts.assessmentExpected !== undefined) {
    const reviewState = await readTaskLifecycleState(db, opts.taskId);
    const reviewOwnerId =
      reviewState === null
        ? null
        : await readDeliverableReviewOwnerId(db, opts.taskId, reviewState.cycle);
    if (
      reviewState?.phase !== "assess" ||
      (opts.assessmentExpected.revision !== undefined &&
        reviewState.revision !== opts.assessmentExpected.revision) ||
      (opts.assessmentExpected.cycle !== undefined &&
        reviewState.cycle !== opts.assessmentExpected.cycle) ||
      reviewOwnerId !== opts.assessmentExpected.ownerId
    ) {
      throw new McpToolError("rendered Result assessment is stale");
    }
  }

  // A finite review may only return to execution together with durable
  // ownership of the input that caused it. This is the shared delivery choke
  // point, so browser, webhook, goal and runtime-signal callers cannot commit
  // an executing task and crash before its triggering input is owned.
  const staticResume = inputResumesAssessment(opts, inputKind);
  const userInput =
    !staticResume && opts.assessmentIntent !== "preserve" && isUserAnswer(opts, inputKind);
  const gateCandidate =
    !prepared &&
    (staticResume ||
      userInput ||
      (opts.assessmentIntent !== "preserve" && triggeringEventId !== null));
  const reserved = opts.reservedNotificationId !== undefined;
  const counted = COUNTED_SYSTEM_INPUT_KINDS.has(inputKind);
  // The direct pass reads the gate in its own pre-read. Every other route
  // (forced, deferred, nested in another pass, or a counter that must not
  // burn on a stale compound command) reads it explicitly first.
  const passRunsDirectly =
    opts.forceQueue !== true && !hasCommitCollector() && activeDrainPassAgent() === undefined;
  const explicitGate = reserved
    ? !passRunsDirectly || (gateCandidate && (counted || opts.assessmentExpected !== undefined))
    : gateCandidate && (counted || opts.assessmentExpected !== undefined);
  let gate: DeliveryGateRead | undefined;
  if (explicitGate) {
    gate = await readDeliveryGate(
      db,
      opts.taskId,
      gateCandidate && !staticResume ? triggeringEventId : null,
    );
    // A callback that owns the review's lifecycle edge decides a parked
    // review in place: its edge ends the dormant episode, so it must run
    // before the input could persist as plain input that wakes the task.
    const callbackDecidesParkedReview =
      opts.assessmentLifecycleOwnedByCallback === true && isDormantGate(gate);
    if (gateCandidate && (assessGateTrips(gate, staticResume) || callbackDecidesParkedReview)) {
      const resumed = await resumeAndDeliver(db, opts, ctx, authority);
      if (resumed !== null) return resumed;
    }
  }

  if (counted) {
    const cause = await countedInputDropCause(db, opts, inputKind);
    if (cause) return { outcome: "dropped", cause };
  } else if (opts.expectedExecutionGeneration !== undefined) {
    await readTargetGeneration(db, opts);
  }

  const passGate: PassAssessGate | undefined =
    gateCandidate && !explicitGate
      ? {
          taskId: opts.taskId,
          triggeringEventId: staticResume ? null : triggeringEventId,
          staticResume,
          userInput,
          ...(opts.pendingInputId === undefined ? {} : { rowId: opts.pendingInputId }),
        }
      : undefined;

  if (reserved) {
    return deliverReservedInput(db, opts, ctx, authority, {
      ...(gate === undefined ? {} : { gate }),
      ...(passGate === undefined ? {} : { passGate }),
    });
  }

  let persisted = await persistPendingInput(db, opts, ctx, authority, passGate);
  if (persisted.kind === "assess") {
    const resumed = await resumeAndDeliver(db, opts, ctx, authority);
    if (resumed !== null) return resumed;
    // The review declined the resume: the input routes as ordinary delivery.
    persisted = await persistPendingInput(db, opts, ctx, authority, undefined);
    if (persisted.kind === "assess")
      throw new Error("ungated pending input persist reported assess");
  }
  if (persisted.kind === "dormant") {
    if (persisted.rowId)
      await ensureAgentRunningForPendingInput(db, persisted.rowId, { dispatchInBackground: true });
    return queuedWithoutSend(opts, "queued_for_wake");
  }
  const mutation = persisted.persisted;
  if (
    (opts.sourceChildTaskId !== undefined ||
      opts.kind === "goal_replacement_notice" ||
      childAdmissionIdFromDedupeKey(opts.notificationId) !== null) &&
    mutation.sourceRefused === true &&
    !opts.notificationId?.startsWith("goal-result-review:")
  ) {
    return { outcome: "dropped", cause: "refused" };
  }
  let spawnArmed = false;
  if (persisted.kind === "owned") {
    if (!opts.forceQueue)
      await dispatchQueuedInputOwnerRoute(db, persisted.route, { dispatchInBackground: true });
    spawnArmed = persisted.route.kind === "spawn";
  }
  if (opts.sourceChildTaskId !== undefined && mutation.rowId !== undefined) {
    const ensured = await ensureAgentRunningForPendingInput(db, mutation.rowId, {
      dispatchInBackground: true,
      expectedOwner: { taskId: opts.taskId, targetAgentId: opts.targetAgentId },
    });
    if (ensured.verdict === "refused") return { outcome: "dropped", cause: "refused" };
    if (ensured.verdict === "settled") {
      noteFrameWritten({ targetAgentId: opts.targetAgentId, triggeringEventId });
      return { outcome: "sent" };
    }
    if (ensured.verdict === "in_flight") return QUEUED;
  }
  if (opts.forceQueue === true) {
    await notifyQueued(db, opts, "forced", authority);
    return queuedWithoutSend(opts, "queued_for_wake");
  }
  const drainDeferred = deferPendingInputDrain(opts.targetAgentId);
  if (spawnArmed) {
    await notifyQueued(db, opts, "respawning", authority);
    return queuedWithoutSend(opts, "queued_for_spawn");
  }
  if (drainDeferred) return QUEUED;
  const fenceRowId = opts.pendingInputId ?? mutation.rowId;
  const outcome = await drainDelivery(db, opts, authority, {
    ...(opts.ownedRows === undefined ? {} : { ownedRowId: [...opts.ownedRows].at(-1) }),
    ...(fenceRowId === undefined ? {} : { fenceRowId }),
    endPollEpisode: false,
  });
  if (outcome === "assess") throw new Error("ungated pending input pass reported assess");
  return outcome;
}

/** The row's generation for the counter gate; a moved or missing target is not found. */
async function readTargetGeneration(db: AppDb, opts: DeliverOpts): Promise<number> {
  const [target] = await db
    .select({ executionGeneration: agents.executionGeneration })
    .from(agents)
    .where(
      and(
        eq(agents.id, opts.targetAgentId),
        opts.expectedExecutionGeneration === undefined
          ? undefined
          : eq(agents.executionGeneration, opts.expectedExecutionGeneration),
      ),
    )
    .limit(1);
  if (!target) throw new McpToolError("target agent not found");
  return target.executionGeneration;
}

async function countedInputDropCause(
  db: AppDb,
  opts: DeliverOpts,
  inputKind: SystemInputKind,
): Promise<DroppedInputCause | null> {
  const executionGeneration = await readTargetGeneration(db, opts);
  const gate = await tryChargeSystemInputCounter(db, {
    taskId: opts.taskId,
    agentId: opts.targetAgentId,
    kind: inputKind,
    expectedExecutionGeneration: executionGeneration,
  });
  if (gate.errored || gate.denied === "exhausted") return "loop_breaker";
  return gate.allowed ? null : "refused";
}

/**
 * Continue after the assess→execute edge reserved this input: the counter
 * runs here exactly once, then the reserved row drains in one pass.
 */
/**
 * Reserve the input on the assess→execute edge and deliver it. Outside a
 * collector the reservation commit's effects flush after the delivery, so its
 * gated publications follow the reserved row's frame. Null when the review
 * declined the resume.
 */
async function resumeAndDeliver(
  db: AppDb,
  opts: DeliverOpts,
  ctx: DeliveryContext,
  authority?: SessionAuthority,
): Promise<DeliveryResult | null> {
  if (hasCommitCollector()) {
    const resumed = await reserveAssessmentInput(db, opts, ctx, authority);
    return resumed === null ? null : deliverResumedInput(db, opts, resumed, authority);
  }
  const collected = await collectCommitEffects("scope", async () => {
    const resumed = await reserveAssessmentInput(db, opts, ctx, authority);
    if (resumed === null) return null;
    return outsideCommitCollector(() => deliverResumedInput(db, opts, resumed, authority));
  });
  const left = handOffCommittedEffects(collected.effects);
  if (hasCommitEffects(left))
    await flushCommitEffects(db, left, {
      awaitStarted: false,
      retainSettledConversationRevive: false,
    });
  if (!collected.ok) return collected.rethrow();
  return collected.value;
}

async function deliverResumedInput(
  db: AppDb,
  opts: DeliverOpts,
  resumed: AssessmentInputReservation,
  authority?: SessionAuthority,
): Promise<DeliveryResult> {
  const inputKind = opts.kind;
  if (COUNTED_SYSTEM_INPUT_KINDS.has(inputKind)) {
    const cause = await countedInputDropCause(db, opts, inputKind);
    if (cause) return { outcome: "dropped", cause };
  }
  const resumedOpts: DeliverOpts = {
    ...opts,
    notificationId: resumed.notificationId,
    reservedNotificationId: resumed.notificationId,
    assessmentOwnershipPrepared: true,
    ...(resumed.rowId === undefined ? {} : { pendingInputId: resumed.rowId }),
  };
  return deliverReservedInput(db, resumedOpts, undefined, authority, {});
}

/** The exact row a producer reserved under `reservedNotificationId`, unlocked. */
async function lookupReservedRow(
  db: AppDb,
  opts: DeliverOpts,
): Promise<Pick<PendingInputRow, "id" | "documentManifest" | "interruptAfterInput"> | null> {
  if (!opts.reservedNotificationId) return null;
  const [row] = await db
    .select({
      id: pendingAgentInputs.id,
      documentManifest: pendingAgentInputs.documentManifest,
      interruptAfterInput: pendingAgentInputs.interruptAfterInput,
    })
    .from(pendingAgentInputs)
    .where(
      and(
        eq(pendingAgentInputs.notificationId, opts.reservedNotificationId),
        eq(pendingAgentInputs.taskId, opts.taskId),
        eq(pendingAgentInputs.targetAgentId, opts.targetAgentId),
      ),
    )
    .limit(1);
  if (!row || (opts.pendingInputId !== undefined && row.id !== opts.pendingInputId)) return null;
  return row;
}

/** The replay must name the reserved row's own manifest and interrupt intent. */
function assertReservedRowMatches(
  opts: DeliverOpts,
  row: Pick<PendingInputRow, "documentManifest" | "interruptAfterInput">,
): void {
  if (
    opts.documentManifest !== undefined &&
    !sameDocumentManifest(row.documentManifest, opts.documentManifest)
  ) {
    throw new Error("Reserved pending input document manifest does not match replay");
  }
  if (row.interruptAfterInput !== opts.interruptAfterInput) {
    throw new Error("Reserved pending input interrupt intent does not match replay");
  }
}

/**
 * Route a row the producer's transaction already committed. No transaction
 * runs here: the owned row id is resolved before the drain lane (0 statements
 * with `pendingInputId`, else one unlocked lookup) and the pass's admission
 * locks and claims it.
 */
async function deliverReservedInput(
  db: AppDb,
  opts: DeliverOpts,
  ctx: DeliveryContext | undefined,
  authority: SessionAuthority | undefined,
  input: { gate?: DeliveryGateRead; passGate?: PassAssessGate },
): Promise<DeliveryResult> {
  let rowId = opts.pendingInputId;
  if (rowId === undefined) {
    const row = await lookupReservedRow(db, opts);
    if (row) {
      assertReservedRowMatches(opts, row);
      rowId = row.id;
    }
  }
  if (rowId !== undefined) opts.ownedRows?.add(rowId);

  if (await readTaskInputExecutionBlocked(db, { taskId: opts.taskId, agentId: opts.targetAgentId }))
    return queuedWithoutSend(opts, "queued_for_wake");
  if (input.gate !== undefined && isDormantGate(input.gate)) {
    // The parked task's canonical wake owns this row; the delivery tail must
    // not race it with a second respawn.
    if (rowId !== undefined)
      await ensureAgentRunningForPendingInput(db, rowId, { dispatchInBackground: true });
    return queuedWithoutSend(opts, "queued_for_wake");
  }
  if (opts.forceQueue === true || hasCommitCollector() || activeDrainPassAgent() !== undefined) {
    // A durable input wins over a not-yet-dispatched polling interrupt; the
    // direct pass ends the episode from its own pre-read.
    await endActivePollGuardrailEpisode(db, opts.targetAgentId, "pending_input", authority);
  }
  if (opts.forceQueue === true) {
    await notifyQueued(db, opts, "forced", authority);
    return queuedWithoutSend(opts, "queued_for_wake");
  }
  if (deferPendingInputDrain(opts.targetAgentId)) return QUEUED;
  const outcome = await drainDelivery(db, opts, authority, {
    ...(opts.ownedRows === undefined || rowId === undefined ? {} : { ownedRowId: rowId }),
    ...(rowId === undefined ? {} : { fenceRowId: rowId, reservedRowId: rowId }),
    ...(input.passGate === undefined ? {} : { passGate: input.passGate }),
    endPollEpisode: true,
  });
  if (outcome !== "assess") return outcome;
  const resumed = ctx ? await resumeAndDeliver(db, opts, ctx, authority) : null;
  if (resumed !== null) return resumed;
  return deliverReservedInput(db, opts, ctx, authority, {});
}

/**
 * Run this delivery's direct pass and map its outcome. The queue reason
 * comes from the pass's own agent snapshots: `lock_lost` when the execution
 * moved between the first pre-read and the last.
 */
async function drainDelivery(
  db: AppDb,
  opts: DeliverOpts,
  authority: SessionAuthority | undefined,
  input: {
    ownedRowId?: string;
    fenceRowId?: string;
    reservedRowId?: string;
    passGate?: PassAssessGate;
    endPollEpisode: boolean;
  },
): Promise<DeliveryResult | "assess"> {
  let first: AgentOwner | null | undefined;
  let last: AgentOwner | null | undefined;
  const passOpts: PendingInputPassOptions = {
    ...(authority ? { authority } : {}),
    ...(input.ownedRowId === undefined ? {} : { ownedRowId: input.ownedRowId }),
    ...(opts.throwOnDirectFailure ? { throwOnDirectFailure: true } : {}),
    ...(opts.dispatchFence ? { dispatchFence: opts.dispatchFence } : {}),
    ...(opts.dispatchFence && input.fenceRowId !== undefined
      ? { dispatchFenceRowId: input.fenceRowId }
      : {}),
    ...(input.passGate === undefined ? {} : { assessGate: input.passGate }),
    ...(input.reservedRowId === undefined
      ? {}
      : {
          reservedRowCheck: {
            rowId: input.reservedRowId,
            check: (row: PendingInputRow) => {
              assertReservedRowMatches(opts, row);
            },
          },
        }),
    ...(input.endPollEpisode ? { endPollEpisode: true } : {}),
    onSnapshot: (agent: AgentOwner | null) => {
      if (first === undefined) first = agent;
      last = agent;
    },
  };
  const outcome = await runDirectPendingInputDrain(
    db,
    opts.targetAgentId,
    "ensure",
    () => runPendingInputPass(db, opts.targetAgentId, "ensure", passOpts),
    passOpts,
  );
  if (outcome === "assess") return "assess";
  if (first === null) throw new McpToolError("target agent not found");
  if (outcome === "sent") return { outcome: "sent" };
  if (outcome === "drop") {
    const current = last ?? (await readAgentOwner(db, opts.targetAgentId));
    if (current?.shutdownRequestedAt != null) {
      await notifyQueued(db, opts, "shutting_down", authority);
    }
    return { outcome: "dropped", cause: current ? droppedInputCause(current) : "stopped" };
  }
  if (!opts.onQueued) return QUEUED;
  const current = last ?? (await readAgentOwner(db, opts.targetAgentId));
  const reason: QueueReason =
    outcome === "start"
      ? "respawning"
      : first != null && current?.executionGeneration !== first.executionGeneration
        ? "lock_lost"
        : current
          ? queuedReasonForAgent(current, {
              sendFailed: outcome === "failed" || outcome === "unavailable",
            })
          : "disconnected";
  await notifyQueued(db, opts, reason, authority);
  return QUEUED;
}

async function readAgentOwner(db: AppDb, agentId: number): Promise<AgentOwner | null> {
  const [agent] = await db
    .select(AGENT_OWNER_COLUMNS)
    .from(agents)
    .where(eq(agents.id, agentId))
    .limit(1);
  return agent ?? null;
}

/** Register a delivery publication on its own transaction, or run it after commit. */
function collectDeliveryPublication(
  tx: AppDbOrTx,
  key: string,
  publish: (db: AppDb, authority?: SessionAuthority) => Promise<void>,
  uncollected: ((db: AppDb) => Promise<void>)[],
): void {
  if (!collectPostcommitPublication(tx, key, publish)) uncollected.push((db) => publish(db));
}

/** The row's `SendInput` frame is on the socket: its publication gate opens. */
function noteFrameWritten(row: { targetAgentId: number; triggeringEventId: string | null }): void {
  if (row.triggeringEventId !== null)
    notePendingInputFrameWritten({
      agentId: row.targetAgentId,
      triggeringEventId: row.triggeringEventId,
    });
}

/** The delivery settled without a send of its own: its publication gate opens. */
function noteSettledWithoutSend(
  row: { targetAgentId: number; triggeringEventId?: string | null },
  outcome: PendingInputNonSendOutcome,
): void {
  if (row.triggeringEventId != null)
    notePendingInputOutcome(
      { agentId: row.targetAgentId, triggeringEventId: row.triggeringEventId },
      outcome,
    );
}

/**
 * Another replica owns the runtime's socket. The unclaimed rows stay durable
 * and the owner's scheduler pass drains them on its next poll: this pass
 * records that runtime's dispatch demand and waits for nothing.
 */
async function handOffToOwnerReplica(
  db: AppDb,
  runtimeId: string,
  head: { targetAgentId: number; triggeringEventId: string | null },
): Promise<void> {
  await requestDispatch(db, runtimeId);
  noteSettledWithoutSend(head, "queued_for_owner_replica");
  releasePublicationGateKeys(currentPublicationGateKeys());
}

/** A queued delivery that waits for a spawn or a wake, not for a pass. */
function queuedWithoutSend(opts: DeliverOpts, outcome: PendingInputNonSendOutcome): DeliveryResult {
  noteSettledWithoutSend(opts, outcome);
  return QUEUED;
}

interface AssessmentInputReservation {
  notificationId: string;
  rowId?: string;
}

/**
 * Reserve this input in the same transaction as the canonical assess→execute
 * edge. Its publications are collected on that transaction. Null when the
 * review declined the resume and the input routes as ordinary delivery.
 */
async function reserveAssessmentInput(
  db: AppDb,
  opts: DeliverOpts,
  ctx: DeliveryContext,
  authority?: SessionAuthority,
): Promise<AssessmentInputReservation | null> {
  const notificationId =
    opts.reservedNotificationId ?? opts.notificationId ?? `assessment-input:${ulid()}`;
  const reservedOpts: DeliverOpts = { ...opts, notificationId };
  // Only inputs that exit assessment prelock and cancel validation.
  const exitsReview = inputResumesAssessment(opts, ctx.inputKind);
  let uncollected: ((db: AppDb) => Promise<void>)[] = [];
  const reserve = async (tx: DbTx) => {
    uncollected = [];
    const linkedPermission = await childInputAdmission(tx, opts);
    await lockLinkedChildInputParent(tx, linkedPermission);
    if (!(await linkedChildInputAllowed(tx, linkedPermission))) return null;
    // A transaction opened here holds nothing yet, so it waits for the
    // review exit's validation owners before any task lock. Handed an
    // enclosing transaction, the exit locks them NOWAIT instead.
    const validationPrelock =
      exitsReview && opts.assessmentLifecycleOwnedByCallback !== true && "$client" in db
        ? await prelockReviewExitValidation(tx, opts.taskId)
        : undefined;
    await opts.onAssessmentPrelock?.(tx);
    if (
      await readTaskInputExecutionBlocked(tx, { taskId: opts.taskId, agentId: opts.targetAgentId })
    )
      return null;
    if (opts.assessmentExpected !== undefined) {
      const [expected] = await tx
        .select({
          revision: taskStates.lifecycleVersion,
          cycle: taskStates.cycle,
        })
        .from(taskStates)
        .where(eq(taskStates.taskId, opts.taskId))
        .for("update")
        .limit(1);
      const expectedOwnerId =
        expected === undefined
          ? null
          : await readDeliverableReviewOwnerId(tx, opts.taskId, expected.cycle);
      if (
        !expected ||
        (opts.assessmentExpected.revision !== undefined &&
          expected.revision !== opts.assessmentExpected.revision) ||
        (opts.assessmentExpected.cycle !== undefined &&
          expected.cycle !== opts.assessmentExpected.cycle) ||
        expectedOwnerId !== opts.assessmentExpected.ownerId
      ) {
        throw new McpToolError("rendered Result assessment is stale");
      }
    }
    const resumed = opts.assessmentLifecycleOwnedByCallback
      ? null
      : !exitsReview
        ? null
        : await resumeTaskFromReviewInTransaction(tx, opts.taskId, {
            userId: opts.assessmentResume?.userId ?? "",
            source: opts.assessmentResume?.source ?? "system",
            commandId: `resume-assess-input:${notificationId}`,
            ingress: opts.assessmentResume?.ingress ?? "effect_callback",
            expectedRevision: opts.assessmentExpected?.revision,
            triggeringInput: { targetAgentId: opts.targetAgentId, notificationId },
            ...(validationPrelock === undefined ? {} : { validationPrelock }),
          });
    if (resumed === null && !opts.assessmentLifecycleOwnedByCallback) return null;
    const [current] = await tx
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.id, opts.targetAgentId), eq(agents.taskId, opts.taskId)))
      .limit(1)
      .for("update");
    if (current === undefined) throw new McpToolError("target agent not found");
    await opts.onAssessmentReserved?.(tx);
    const pending = await mutatePendingInput(tx, reservedOpts, ctx);
    const event = pending.event;
    const companionEvent = pending.companionEvent;
    // The resume's publications wait for the reserved row's frame.
    if (pending.status !== "conflict" && ctx.triggeringEventId !== null)
      collectPublicationGate(tx, {
        agentId: opts.targetAgentId,
        triggeringEventId: ctx.triggeringEventId,
      });
    collectDeliveryPublication(
      tx,
      `delivery:assess-resume:${opts.taskId}:${notificationId}`,
      async (root, publicationAuthority) => {
        if (resumed === null || !resumed.replayed) {
          for (const taskId of [
            opts.taskId,
            ...(opts.additionalAssessmentPublicationTaskIds ?? []),
          ]) {
            await publishCommittedTaskMutationWithoutPreImage(root, {
              taskId,
              signals: [...ASSESSMENT_RESUME_SIGNALS],
            });
          }
        }
        await publishAssessmentResumePostcommit(root, opts.taskId, resumed);
        await publishRecordedSystemInput(root, event, publicationAuthority ?? authority);
        await publishRecordedSystemInput(root, companionEvent, publicationAuthority ?? authority);
      },
      uncollected,
    );
    return { notificationId, ...(pending.rowId === undefined ? {} : { rowId: pending.rowId }) };
  };
  const reservation = await withReviewExitPrelockRetry(db, () =>
    "$client" in (db as AppDbOrTx)
      ? withNotificationPublicationTransaction(db, reserve)
      : db.transaction(reserve),
  );
  for (const publish of uncollected) await publish(db);
  return reservation;
}

type PersistOutcome =
  | { kind: "assess" }
  | { kind: "dormant"; rowId?: string }
  | { kind: "queued"; persisted: PendingInputMutationResult }
  | { kind: "owned"; persisted: PendingInputMutationResult; route: QueuedInputOwnerRoute };

/**
 * One transaction for a row this delivery inserts: the task and state locks,
 * the assess gate under them, the row with its SystemInput, the poll-episode
 * end, and the owner that makes it drainable. A parked task takes the row
 * under a conversational id and leaves its start to the canonical wake.
 */
async function persistPendingInput(
  db: AppDb,
  opts: DeliverOpts,
  ctx: DeliveryContext,
  authority: SessionAuthority | undefined,
  gate: PassAssessGate | undefined,
): Promise<PersistOutcome> {
  let uncollected: ((db: AppDb) => Promise<void>)[] = [];
  const run = async (tx: Tx): Promise<PersistOutcome> => {
    uncollected = [];
    const linkedPermission = await childInputAdmission(tx, opts);
    await lockLinkedChildInputParent(tx, linkedPermission);
    if (!(await linkedChildInputAllowed(tx, linkedPermission)))
      return {
        kind: "queued",
        persisted: { status: "conflict", sourceRefused: true, leaseToken: null, event: undefined },
      };
    const routingTaskLock =
      chatRoutingContext.getStore()?.taskId === opts.taskId &&
      (ctx.kind === "assignment" || ctx.kind === "chat_mention_notice") &&
      opts.reservePendingInputProduction === undefined &&
      hasDispatchCollection(tx)
        ? OwnerContext.open(tx)
        : undefined;
    const task = routingTaskLock
      ? await lockTaskOwnerRow(tx, routingTaskLock, opts.taskId, "no_key_update")
      : (
          await tx.select().from(tasks).where(eq(tasks.id, opts.taskId)).for(TASK_ROW_LOCK).limit(1)
        )[0];
    const [state] = await tx
      .select()
      .from(taskStates)
      .where(eq(taskStates.taskId, opts.taskId))
      .for("update")
      .limit(1);
    if (!task) throw new McpToolError("task not found");
    const pausedBeforeInsert = await readTaskInputExecutionBlocked(tx, {
      taskId: opts.taskId,
      agentId: opts.targetAgentId,
    });
    if (
      !pausedBeforeInsert &&
      gate !== undefined &&
      state !== undefined &&
      assessGateTrips(
        {
          phase: state.phase,
          assessMode: state.assessMode,
        },
        gate.staticResume,
      )
    ) {
      return { kind: "assess" };
    }
    const dormant = state !== undefined && isDormantGate(state);
    // An eligible input arriving for a parked conversation ends its rest. The park and
    // this insert serialize on the task and state locks: either the park
    // committed and this row queues behind its durable wake, or its
    // conditional flip finds the cycle anchor cleared and rolls back.
    const deliveryOpts: DeliverOpts = dormant
      ? {
          ...opts,
          notificationId:
            opts.notificationId ??
            (ctx.triggeringEventId === null
              ? `conversation-input:${ulid()}`
              : `conversation-trigger:${ctx.triggeringEventId}`),
        }
      : opts;
    const pending = await mutatePendingInput(
      tx,
      deliveryOpts,
      ctx,
      { task, state },
      routingTaskLock,
    );
    // A durable input wins over a not-yet-dispatched polling interrupt.
    await endActivePollGuardrailEpisodeInTransaction(tx, opts.targetAgentId, "pending_input");
    const event = pending.event;
    const companionEvent = pending.companionEvent;
    const paused = await readTaskInputExecutionBlocked(tx, {
      taskId: opts.taskId,
      agentId: opts.targetAgentId,
    });
    if (dormant && !paused) {
      const announce = opts.assessmentOwnershipPrepared !== true;
      if (announce && pending.status === "inserted") {
        await recordTaskCardUpsert(tx, {
          projectId: task.projectId,
          taskId: opts.taskId,
          writerKind: "task",
        });
      }
      collectDeliveryPublication(
        tx,
        `delivery:dormant-input:${opts.taskId}:${deliveryOpts.notificationId ?? ""}`,
        async (root, publicationAuthority) => {
          if (announce) {
            await publishCommittedTaskMutationWithoutPreImage(root, {
              taskId: opts.taskId,
              signals: [{ tag: "taskChanged" }],
              slices: ["task", "taskState", "agents"],
            });
          }
          await publishRecordedSystemInput(root, event, publicationAuthority ?? authority);
          await publishRecordedSystemInput(root, companionEvent, publicationAuthority ?? authority);
        },
        uncollected,
      );
      return { kind: "dormant", ...(pending.rowId === undefined ? {} : { rowId: pending.rowId }) };
    }
    if (event !== undefined) {
      collectDeliveryPublication(
        tx,
        `task-event:${event.id}`,
        (root, publicationAuthority) =>
          publishRecordedSystemInput(root, event, publicationAuthority ?? authority),
        uncollected,
      );
    }
    if (companionEvent !== undefined) {
      collectDeliveryPublication(
        tx,
        `task-event:${companionEvent.id}`,
        (root, publicationAuthority) =>
          publishRecordedSystemInput(root, companionEvent, publicationAuthority ?? authority),
        uncollected,
      );
    }
    // A finite dead target needs its spawn reservation in this transaction.
    // The pending row cannot commit without the owner that will make it drainable.
    if (
      paused ||
      pending.status !== "inserted" ||
      hasConversationRetention(task) ||
      pending.target === undefined ||
      pending.target.taskId !== opts.taskId
    ) {
      return { kind: "queued", persisted: pending };
    }
    if (
      (pending.target.state === "unknown" ||
        (pending.target.state === "errored" && pending.target.pid === null)) &&
      (await runtimeStartOwnsDelivery(tx, pending.target, null))
    )
      return { kind: "queued", persisted: pending };
    const route = await armSpawnForQueuedInputInTransaction(tx, {
      agent: pending.target,
      lockedState: state,
    });
    if (route.kind !== "spawn" || route.armed.publish === null || opts.forceQueue === true)
      return { kind: "owned", persisted: pending, route };
    // The owner mutation's publication rides this transaction; the route that
    // dispatches the spawn after commit carries no publication of its own.
    const armed = route.armed;
    collectDeliveryPublication(
      tx,
      `delivery:spawn:${armed.effectId}`,
      (root) => publishArmedAgentSpawnRepair(root, armed),
      uncollected,
    );
    return {
      kind: "owned",
      persisted: pending,
      route: { kind: "spawn", armed: { ...armed, publish: null } },
    };
  };
  // `db.transaction`, never `run(db)`. On the root handle the outbox row and
  // its `SystemInput` would be two separately auto-committed statements, and a
  // crash between them is exactly the orphan this path must not produce.
  const result = authority
    ? await authority.runFenced(db, (tx) => run(tx as Tx))
    : await db.transaction(run);
  for (const publish of uncollected) await publish(db);
  return (
    result ?? {
      kind: "queued",
      persisted: { status: "conflict", leaseToken: null, event: undefined },
    }
  );
}

async function notifyQueued(
  db: AppDb,
  opts: DeliverOpts,
  reason: QueueReason,
  authority?: SessionAuthority,
): Promise<void> {
  if (!opts.onQueued) return;
  const run = async (writer: DbWriter) => {
    const [source] = await writer
      .select({ cardChangeSeq: tasks.cardChangeSeq })
      .from(tasks)
      .where(eq(tasks.id, opts.taskId))
      .limit(1);
    if (source?.cardChangeSeq == null) throw new McpToolError("task card not found");
    await opts.onQueued?.(writer, { cardChangeSeq: source.cardChangeSeq }, reason);
  };
  if (authority) {
    await authority.runFenced(db, run);
  } else {
    await db.transaction(run);
  }
}

interface PendingInputMutationResult {
  status: "inserted" | "adopted" | "conflict";
  sourceRefused?: boolean;
  leaseToken: string | null;
  rowId?: string;
  /** The `SystemInput` written with the row, for the caller to publish post-commit. */
  event: typeof events.$inferSelect | undefined;
  companionEvent?: typeof events.$inferSelect | undefined;
  /** The recipient row locked FOR UPDATE by the insert. */
  target?: typeof agents.$inferSelect;
}

/**
 * Reserve a new todo's input for a target the todo transaction just revived,
 * together with the owner that will start it. Runs inside that transaction:
 * the todo, the cleared stop marker, this row and its owner commit or roll
 * back as one, so a crash after commit still leaves a durable row with an
 * owner, never an open todo on a dead worker with nothing queued for it.
 *
 * Owner per task shape, the same routes `queuePendingInput` and
 * `ensureQueuedInputOwner` pick:
 * - finite task: `armSpawnForQueuedInputInTransaction`;
 * - retained conversation, not dormant: the `conversation_revive` repair;
 * - dormant task: none here. An unclaimed row on a parked task is its own
 *   wake owner, woken post-commit by `ensureAgentRunningForPendingInput` in
 *   the dormancy writer's lock order, with the ownerless-input sweep behind it.
 *
 * The caller finishes with `deliverOrQueueToAgent({ reservedNotificationId,
 * assessmentOwnershipPrepared: true })` after commit, which adopts the owner
 * armed here. The caller took any assess -> execute edge before this call.
 */
export async function reserveRevivedTargetInputInTransaction(
  tx: Tx,
  opts: DeliverOpts & { notificationId: string },
  transcript?: PendingInputTranscript,
): Promise<{ event: typeof events.$inferSelect | undefined }> {
  assertPendingAgentInputPayload(opts.payload);
  const inputKind = opts.kind;
  const [agent] = await tx
    .select()
    .from(agents)
    .where(and(eq(agents.id, opts.targetAgentId), eq(agents.taskId, opts.taskId)))
    .for("update")
    .limit(1);
  if (!agent) throw new McpToolError("target agent not found");
  const pending = await mutatePendingInput(tx, opts, {
    kind: inputKind,
    refId: opts.refId ?? null,
    triggeringEventId: null,
    inputKind,
    transcript: () =>
      transcript ?? {
        emit: {
          kind: inputKind,
          ...(opts.sender ? { sender: opts.sender } : {}),
          ...(opts.todoSeq === undefined ? {} : { todoSeq: opts.todoSeq }),
          ...(opts.body === undefined ? {} : { body: opts.body }),
        },
      },
  });
  if (pending.status !== "inserted") {
    throw new Error(`revived todo input ${opts.notificationId} was not inserted`);
  }
  const [task] = await tx.select().from(tasks).where(eq(tasks.id, opts.taskId)).limit(1);
  const state = await readTaskLifecycleState(tx, opts.taskId);
  if (!task || !state || (state.phase === "assess" && state.assessMode === "dormant")) {
    return { event: pending.event };
  }
  if (hasConversationRetention(task)) {
    await armConversationReviveRepair(tx, { taskId: task.id, agent });
  } else {
    await armSpawnForQueuedInputInTransaction(tx, { agent });
  }
  return { event: pending.event };
}

/**
 * Insert/append inside an existing transaction; callers may hold the agent row
 * lock. A caller that already holds the task and state locks hands their rows in.
 */
async function mutatePendingInput(
  writer: Tx,
  opts: DeliverOpts,
  ctx: Omit<DeliveryContext, "inputKind"> & { inputKind?: SystemInputKind },
  locked?: {
    task: Pick<typeof tasks.$inferSelect, "id" | "projectId" | "kind">;
    state: Pick<typeof taskStates.$inferSelect, "phase" | "outcome"> | undefined;
  },
  routingTaskLock?: OwnerContext,
): Promise<PendingInputMutationResult> {
  const [task] = locked
    ? [locked.task]
    : await writer
        .select({ id: tasks.id, projectId: tasks.projectId, kind: tasks.kind })
        .from(tasks)
        .where(eq(tasks.id, opts.taskId))
        .for(TASK_ROW_LOCK)
        .limit(1);
  if (!task) return { status: "conflict", leaseToken: null, event: undefined };
  const [taskState] = locked
    ? [locked.state]
    : await writer
        .select({ phase: taskStates.phase, outcome: taskStates.outcome })
        .from(taskStates)
        .where(eq(taskStates.taskId, opts.taskId))
        .for("update")
        .limit(1);
  if (!taskState || (taskState.phase === "closed" && taskState.outcome !== "error")) {
    return { status: "conflict", leaseToken: null, event: undefined };
  }
  if (opts.sourceChildTaskId !== undefined) {
    if (
      ctx.kind !== "child_status_notice" &&
      // eslint-disable-next-line eslint-js/no-restricted-syntax -- This checks orchestration parent identity, not execution axes.
      (ctx.kind !== "goal_child_notice" || (task.kind !== "goal" && task.kind !== "collab"))
    ) {
      return { status: "conflict", leaseToken: null, event: undefined };
    }
  }
  const [target] = await writer
    .select()
    .from(agents)
    .where(eq(agents.id, opts.targetAgentId))
    .for("update")
    .limit(1);
  if (!target) throw new McpToolError("target agent not found");
  if (
    ctx.kind === "resume_continue_nudge" &&
    (await readTaskInputExecutionBlocked(writer, {
      taskId: opts.taskId,
      agentId: target.id,
    }))
  )
    return { status: "conflict", leaseToken: null, event: undefined };
  // Goal-child writers use goal task/state → goalie → child task. The child
  // owner lock also serializes Plan, finding and source-question completion.
  if (!(await childInputIsCurrent(writer, { ...opts, kind: ctx.kind }, { lockChild: true }))) {
    return { status: "conflict", sourceRefused: true, leaseToken: null, event: undefined };
  }
  // Transport readiness cannot admit a final stop. Keep the recipient locked
  // through the producer marker and pending row writes, including forced queues.
  if (agentInputCapability(target, null).capability === "drop") {
    throw new PendingInputAdmissionDroppedError(droppedInputCause(target));
  }
  if (
    opts.reservePendingInputProduction !== undefined &&
    !(await opts.reservePendingInputProduction(writer))
  ) {
    return { status: "conflict", leaseToken: null, event: undefined };
  }
  // Notification ids carry their own unique dedup key. Content without an id
  // uses the agent-scoped hash constraint.
  const contentHash =
    opts.notificationId == null ? createHash("sha256").update(opts.payload).digest("hex") : null;
  const queued = await insertPendingAgentInput(
    writer,
    {
      id: opts.pendingInputId ?? ulid(),
      taskId: opts.taskId,
      targetAgentId: opts.targetAgentId,
      payload: opts.payload,
      kind: ctx.kind,
      refId: ctx.refId,
      triggeringEventId: ctx.triggeringEventId,
      notificationId: opts.notificationId ?? null,
      sourceChildTaskId: opts.sourceChildTaskId ?? null,
      interruptAfterInput: opts.interruptAfterInput,
      documentManifest: opts.documentManifest ?? null,
      contentHash,
      dispatchGuard: opts.dispatchGuard,
    },
    ctx.transcript(),
    {
      ignoreConflict: true,
      reserveForOwner: opts.ownedRows !== undefined,
      ...(routingTaskLock === undefined ? {} : { routingTaskLock }),
    },
  );
  if (queued.row === undefined) {
    let existing:
      | Pick<
          typeof pendingAgentInputs.$inferSelect,
          "id" | "documentManifest" | "interruptAfterInput"
        >
      | undefined;
    if (opts.notificationId != null) {
      [existing] = await writer
        .select({
          id: pendingAgentInputs.id,
          documentManifest: pendingAgentInputs.documentManifest,
          interruptAfterInput: pendingAgentInputs.interruptAfterInput,
        })
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.notificationId, opts.notificationId),
            eq(pendingAgentInputs.taskId, opts.taskId),
            eq(pendingAgentInputs.targetAgentId, opts.targetAgentId),
          ),
        )
        .limit(1);
      if (
        existing &&
        opts.documentManifest !== undefined &&
        !sameDocumentManifest(existing.documentManifest, opts.documentManifest)
      ) {
        throw new Error("Pending input document manifest does not match replay");
      }
      if (existing && existing.interruptAfterInput !== opts.interruptAfterInput) {
        throw new Error("Pending input interrupt intent does not match replay");
      }
    }
    return {
      status: "conflict",
      leaseToken: null,
      event: undefined,
      ...(existing ? { rowId: existing.id } : {}),
    };
  }
  if (opts.authorControlledWireframeText !== undefined) {
    await associateWireframeReferencesInTransaction(writer, {
      ...opts.authorControlledWireframeText,
      taskId: opts.taskId,
      actor: { kind: "agent" },
    });
  }
  await opts.afterInputInserted?.(writer);
  const companionEvent = opts.companionTranscriptEvent
    ? await insertChildTransitionCompanion(writer, opts.taskId, opts.companionTranscriptEvent)
    : undefined;
  opts.ownedRows?.add(queued.row.id);
  if (queued.reservation) opts.ownedReservations?.push(queued.reservation);
  return {
    status: "inserted",
    leaseToken: null,
    event: queued.event,
    companionEvent,
    rowId: queued.row.id,
    target,
  };
}

/**
 * True when a durable spawn or wake outbox, or an unsettled fork attempt, owns
 * this exact execution.
 *
 * Pending/leased/ambiguous rows always retain ownership: a second spawn is not
 * justified until reconciliation proves the first command was not applied.
 * A succeeded wake retains ownership while its input remains queued without
 * exact process-absence evidence. A succeeded first-start spawn allows later
 * input to revive an exited process. A fork attempt owns its destination
 * until settlement ({@link hasActiveForkStartOwner}).
 */
async function runtimeStartOwnsDelivery(
  db: DbWriter,
  target: Pick<
    AgentOwner,
    "id" | "taskId" | "runtimeId" | "turnIncarnationId" | "executionGeneration" | "pid"
  >,
  notificationId: string | null,
  /** Whether an active spawn/wake effect owner of this execution exists, when already read. */
  activeStartOwner?: boolean,
): Promise<boolean> {
  if (target.runtimeId === null || target.turnIncarnationId === null) return false;
  if (activeStartOwner === true) return true;
  if (activeStartOwner === undefined && (await hasActiveStartOwner(db, target))) return true;
  return (
    (await readSucceededWakeInputOwner(
      db,
      {
        taskId: target.taskId,
        agentId: target.id,
        executionGeneration: target.executionGeneration,
      },
      notificationId ?? undefined,
    )) !== null || (await hasActiveForkStartOwner(db, target))
  );
}

async function hasActiveStartOwner(
  db: DbWriter,
  target: Pick<
    AgentOwner,
    "id" | "taskId" | "runtimeId" | "turnIncarnationId" | "executionGeneration"
  >,
): Promise<boolean> {
  if (target.runtimeId === null || target.turnIncarnationId === null) return false;
  const rows = await db
    .select({
      effectKind: taskEffects.effectKind,
      state: taskEffects.state,
    })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, target.taskId),
        inArray(taskEffects.effectKind, ["runtime_spawn", "runtime_wake"]),
        isNotNull(taskEffects.originKey),
        eq(taskEffects.target, String(target.id)),
        eq(taskEffects.runtimeId, target.runtimeId),
        eq(taskEffects.agentId, String(target.id)),
        eq(taskEffects.executionGeneration, target.executionGeneration),
        eq(taskEffects.spawnIncarnationId, target.turnIncarnationId),
      ),
    );
  return rows.some(
    (row) => row.state === "pending" || row.state === "leased" || row.state === "ambiguous",
  );
}

/**
 * True while a fork attempt owns this exact execution's start. The fork tool
 * commits its destination `working` with a null PID before SpawnAgent leaves,
 * and awaits each fork's ACK in turn, so neither a spawn effect nor an
 * accepted reservation exists yet. The runtime reports `ForkContextCaptured`
 * before its ACK; a captured attempt keeps ownership until settlement, which
 * runs after the ACK, clears the destination's `forkCleanupAttemptId`. A
 * recorded PID means the forked process is up, so no fork owns its start.
 */
async function hasActiveForkStartOwner(
  db: DbWriter,
  target: Pick<
    AgentOwner,
    "id" | "taskId" | "runtimeId" | "turnIncarnationId" | "executionGeneration" | "pid"
  >,
): Promise<boolean> {
  if (target.pid !== null || target.runtimeId === null || target.turnIncarnationId === null)
    return false;
  const [owner] = await db
    .select({ attemptId: forkSpawnAttempts.attemptId })
    .from(forkSpawnAttempts)
    .innerJoin(agents, eq(agents.id, forkSpawnAttempts.agentId))
    .where(
      and(
        eq(forkSpawnAttempts.agentId, target.id),
        eq(forkSpawnAttempts.taskId, target.taskId),
        eq(forkSpawnAttempts.runtimeId, target.runtimeId),
        eq(forkSpawnAttempts.generation, target.executionGeneration),
        eq(forkSpawnAttempts.incarnation, target.turnIncarnationId),
        or(
          inArray(forkSpawnAttempts.state, ["waiting_slot", "dispatching", "reissue_pending"]),
          and(
            eq(forkSpawnAttempts.state, "captured"),
            eq(agents.forkCleanupAttemptId, forkSpawnAttempts.attemptId),
          ),
        ),
      ),
    )
    .limit(1);
  return owner !== undefined;
}

export interface PendingInputDispatchClaimIdentity {
  id: string;
  deliveryAttemptId: string;
  sentSpawnIncarnationId: string;
}

export interface PendingInputDispatchClaim extends PendingInputDispatchClaimIdentity {
  row: PendingInputRow;
}

export class PendingInputPreDispatchStaleError extends CommandNotDispatchedError {
  constructor(message = "Pending input dispatch snapshot is stale") {
    super(message);
    this.name = "PendingInputPreDispatchStaleError";
  }
}

export function pendingInputDispatchClaimPredicate(claim: PendingInputDispatchClaimIdentity) {
  return and(
    eq(pendingAgentInputs.id, claim.id),
    eq(pendingAgentInputs.deliveryAttemptId, claim.deliveryAttemptId),
    eq(pendingAgentInputs.sentSpawnIncarnationId, claim.sentSpawnIncarnationId),
  );
}

export type PendingInputDispatchErrorDisposition = "leave_claim" | "clear_and_retry" | "no_claim";

export function classifyPendingInputDispatchError(
  error: Error,
  claimCommitted: boolean,
): PendingInputDispatchErrorDisposition {
  if (error instanceof CommandAckLostError) return "leave_claim";
  if (
    error instanceof CommandAckRejectedError ||
    error instanceof CommandNotDispatchedError ||
    error instanceof SessionSupersededError
  ) {
    return "clear_and_retry";
  }
  return claimCommitted ? "leave_claim" : "no_claim";
}

/**
 * An error raised after the claim committed but before the transport callback
 * was entered proves the frame never left. Explicit refusals keep their type;
 * anything else (statement timeout, dropped connection, helper throw) becomes a
 * not-dispatched refusal so the exact claim is cleared instead of stranded.
 */
function provenUnsentDispatchError(cause: Error, message: string): Error {
  if (classifyPendingInputDispatchError(cause, true) === "clear_and_retry") return cause;
  return new CommandNotDispatchedError(message, { cause });
}

/** Clear only the dispatch owner named by the complete claim tuple. */
export async function clearPendingInputDispatchClaim(
  db: AppDbOrTx,
  claim: PendingInputDispatchClaimIdentity,
): Promise<boolean> {
  return clearClaim(db, claim, false);
}

async function clearClaim(
  db: AppDbOrTx,
  claim: PendingInputDispatchClaimIdentity,
  certified: boolean,
): Promise<boolean> {
  if ("$client" in db) {
    return db.transaction((tx) => clearClaim(tx, claim, certified));
  }
  const [row] = await db
    .select()
    .from(pendingAgentInputs)
    .where(pendingInputDispatchClaimPredicate(claim))
    .limit(1);
  if (!row) return false;
  if (row.integrationDeliveryId || transportGuard(row))
    await db.select().from(tasks).where(eq(tasks.id, row.taskId)).for(TASK_ROW_LOCK);
  else await lockDecisionRuntimeOwner(db, row);
  let guard = transportGuard(row);
  if (guard) {
    const [live] = await db
      .select()
      .from(pendingAgentInputs)
      .where(pendingInputDispatchClaimPredicate(claim))
      .for("update");
    if (!live || live.taskId !== row.taskId || live.targetAgentId !== row.targetAgentId)
      return false;
    guard = transportGuard(live);
    const attempt = guard?.attempt;
    if (
      !attempt ||
      attempt.pendingId !== row.id ||
      attempt.agentId !== row.targetAgentId ||
      attempt.taskId !== row.taskId ||
      attempt.attemptId !== claim.deliveryAttemptId ||
      attempt.incarnation !== claim.sentSpawnIncarnationId ||
      (!certified && attempt.phase !== "pre_frame")
    )
      return false;
  }
  const cleared = await db
    .update(pendingAgentInputs)
    .set({
      ...(guard ? { dispatchGuard: { ...guard, attempt: undefined } } : {}),
      dispatchClaimedAt: null,
      deliveryAttemptId: null,
      sentSpawnIncarnationId: null,
    })
    .where(pendingInputDispatchClaimPredicate(claim))
    .returning();
  if (cleared.length !== 1) return false;
  for (const input of cleared) {
    await resetDecisionRuntimeInput(db, input);
    if (guard) await afterClaimClear(db, input);
  }
  await markChannelInputWorking(db, row.integrationDeliveryId, "queued");
  const [target] = await db
    .select({ runtimeId: agents.runtimeId })
    .from(agents)
    .where(eq(agents.id, cleared[0]?.targetAgentId ?? -1))
    .limit(1);
  await requestDispatch(db, target?.runtimeId);
  return true;
}

/** A memory-conflict row is claimable only once materialized for this exact execution. */
function pendingInputMaterializedFor(input: {
  executionGeneration: number;
  spawnIncarnationId: string;
}) {
  return sql`(${pendingAgentInputs.materialization} IS NULL OR (${pendingAgentInputs.materialization}->>'status' = 'materialized' AND ${pendingAgentInputs.materialization}->>'incarnationId' = ${input.spawnIncarnationId} AND (${pendingAgentInputs.materialization}->>'executionGeneration')::integer = ${input.executionGeneration}))`;
}

/** The single-statement row-level concurrency fence for dispatch ownership. */
export async function claimPendingInputDispatchRow(
  db: AppDbOrTx,
  input: {
    id: string;
    deliveryAttemptId: string;
    executionGeneration: number;
    spawnIncarnationId: string;
  },
): Promise<PendingInputRow | null> {
  const claimedAt = dbNow();
  const [claimed] = await db
    .update(pendingAgentInputs)
    .set({
      dispatchClaimedAt: claimedAt,
      deliveryAttemptId: input.deliveryAttemptId,
      sentSpawnIncarnationId: input.spawnIncarnationId,
    })
    .where(
      and(
        eq(pendingAgentInputs.id, input.id),
        // The bare CAS has no runtime authority. Guarded rows use locked admission.
        sql`coalesce(${pendingAgentInputs.dispatchGuard}->>'kind','') not in ('forge_assignment','integration_input')`,
        isNull(pendingAgentInputs.dispatchClaimedAt),
        pendingInputMaterializedFor(input),
      ),
    )
    .returning();
  return claimed ?? null;
}

/**
 * `claimPendingInputDispatchRow` whose RETURNING also reports whether the
 * recipient still has other unclaimed input, read in the same statement.
 */
async function claimPendingInputDispatchRowWithMore(
  db: Tx,
  input: Parameters<typeof claimPendingInputDispatchRow>[1] & {
    guard: PendingInputRow["dispatchGuard"];
  },
): Promise<{ row: PendingInputRow; more: boolean } | null> {
  const [claimed] = await db
    .update(pendingAgentInputs)
    .set({
      dispatchGuard: input.guard,
      dispatchClaimedAt: dbNow(),
      deliveryAttemptId: input.deliveryAttemptId,
      sentSpawnIncarnationId: input.spawnIncarnationId,
    })
    .where(
      and(
        eq(pendingAgentInputs.id, input.id),
        isNull(pendingAgentInputs.dispatchClaimedAt),
        pendingInputMaterializedFor(input),
      ),
    )
    .returning({
      ...getColumns(pendingAgentInputs),
      // Qualified by hand: RETURNING renders drizzle columns unqualified.
      more: sql<boolean>`EXISTS (SELECT 1 FROM pending_agent_inputs m WHERE m.target_agent_id = pending_agent_inputs.target_agent_id AND m.dispatch_claimed_at IS NULL AND m.id <> pending_agent_inputs.id)`,
    });
  if (!claimed) return null;
  const { more, ...row } = claimed;
  return { row, more };
}

export type PendingInputSendDrainOutcome =
  | "sent"
  | "empty"
  | "start"
  | "queue"
  | "drop"
  | "unavailable"
  | "failed";

export interface SendPendingInputsOptions {
  /** Observed direct-pass progress, never a send/admission proof. */
  onDrainProgress?: (progress: PendingInputDrainProgress) => void;
  /** Keep every recipient snapshot inside the admitted scheduler runtime. */
  runtimeId?: string;
  /** Use the socket's authority by default. Tests and socket-owned callers may pin it. */
  authority?: SessionAuthority;
  /**
   * Caller-owned cancellation. Once aborted, the pass starts no further write
   * or send and reports `queue`, leaving the rows for the lane's next pass.
   */
  signal?: AbortSignal;
  /** Surface a failed direct send to producers that must settle linked work. */
  throwOnDirectFailure?: boolean;
  /** Let the selected socket fence dispatch when no durable session token is available. */
  permitSocketAuthorityFallback?: boolean;
  /** Exact caller-owned socket boundary for a pre-reserved input. */
  dispatchFence?: PendingInputDispatchFence;
  /**
   * The row `dispatchFence` belongs to. Other rows in the same drain dispatch
   * under their own per-row checks only. Unset, the fence covers every row.
   */
  dispatchFenceRowId?: string;
  /** Interleaving seam after serialization and before transport admission. */
  onCommandBuilt?: (row: PendingInputRow) => void | Promise<void>;
  /** Interleaving seam after the claim transaction commits. */
  onClaimCommitted?: (claim: PendingInputDispatchClaim) => void | Promise<void>;
  /**
   * The row this caller reserved in its insert transaction
   * (`reservePendingInputForOwner`). Other passes stop at it; this pass sends it.
   */
  ownedRowId?: string;
}

/**
 * A producer's follow-up for its row whose send failed after the frame (or
 * ambiguously), found from the row id: the pass that sent the row runs it,
 * on whichever replica owns the target's socket. The follow-up is fenced to
 * the execution generation the row was sent to.
 */
async function settleProducerAfterFailedSend(
  db: AppDb,
  sent: { rowId: string; executionGeneration: number },
): Promise<void> {
  const { rowId } = sent;
  try {
    const validationId = /^validation:(.+):assignment$/.exec(rowId)?.[1];
    if (validationId === undefined) return;

    await closePlanValidationAfterFailedAssignment(db, validationId, sent.executionGeneration);
  } catch (error) {
    console.warn(`[delivery] pending input ${rowId} failed-send follow-up:`, error);
  }
}

export interface PendingInputDrainProgress {
  sent: number;
  removed: number;
  bounded: boolean;
  excludedRowIds: readonly string[];
  fenceExemptOnly: boolean;
}

interface EnsurePendingInputsDrainableOptions extends SendPendingInputsOptions {
  /** Keep the terminal audit row for a revive owner armed by a fenced mutation. */
  retainSettledConversationRevive?: boolean;
}

/** One delivery's options for its own direct pass. */
interface PendingInputPassOptions extends EnsurePendingInputsDrainableOptions {
  /** Report `assess` instead of sending the delivering row while its review holds. */
  assessGate?: PassAssessGate;
  /** Replay checks for the producer's reserved row, run when it is the head. */
  reservedRowCheck?: { rowId: string; check: (row: PendingInputRow) => void };
  /** End a cancellable poll-guardrail episode the pre-read finds. */
  endPollEpisode?: boolean;
  /** Each pre-read's agent snapshot, null when the agent is gone. */
  onSnapshot?: (agent: AgentOwner | null) => void;
  /** Rows the pass neither selects nor waits behind. */
  skipRowIds?: readonly string[];
}

type PendingInputPassOutcome = PendingInputSendDrainOutcome | "assess";

interface PendingInputSendSnapshot {
  agent: AgentOwner;
  runtime: RuntimeOwner;
  authority?: SessionAuthority;
}

/** The covering event's payload type and kind; null when the row names none. */
type PendingInputTrigger = { type: string | null; kind: string | null } | null;

interface DrainPreflight {
  executionPaused: boolean;
  rolloverActive: boolean;
  agent: AgentOwner;
  runtime: RuntimeOwner | null;
  ownerState: Pick<typeof taskStates.$inferSelect, "phase" | "assessMode" | "outcome"> | null;
  /** The tentative FIFO head; admission re-proves it under the locks. */
  head: PendingInputRow | null;
  headTrigger: PendingInputTrigger;
  firstStartInbox: string | null;
  plainAssignment: boolean;
  hasRows: boolean;
  dormantTaskIds: string[];
  /** A claim whose incarnation is not the agent's current one. */
  staleClaims: boolean;
  dreamWakeActive: boolean;
  reviewDreamUnclaimed: boolean;
  pollEpisodeActive: boolean;
  gate: DeliveryGateRead | null;
}

// Both the optimistic and locked head must select a rebuilt initial
// assignment before mail that requires its receipt, regardless of timestamp.
const forgeAssignmentPriority = (guard: SQL | typeof pendingAgentInputs.dispatchGuard) =>
  sql`(${guard}->>'kind'='forge_assignment') IS TRUE DESC`;

const dreamInputKindsSql = () =>
  sql.join(
    dreamAgentInputKinds.map((kind) => sql`${kind}`),
    sql`, `,
  );

/**
 * The pass's one unlocked statement: the recipient and its runtime, the owner
 * task state, the tentative FIFO head with its covering event, and the facts
 * the non-send verdicts need. A hint only: the claim admission revalidates
 * everything under its locks.
 */
async function readDrainPreflight(
  db: AppDb,
  agentId: number,
  input: {
    runtimeId?: string;
    excludedRowIds: readonly string[];
    fenceExemptOnly: boolean;
    gate?: PassAssessGate;
    pollEpisode?: boolean;
  },
): Promise<DrainPreflight | null> {
  const excluded =
    input.excludedRowIds.length === 0
      ? sql``
      : sql` AND c.id NOT IN (${sql.join(
          input.excludedRowIds.map((id) => sql`${id}`),
          sql`, `,
        )})`;
  // The two row shapes `dreamWakeBlocksDelivery` can admit.
  const exempt = input.fenceExemptOnly
    ? sql` AND (c.kind = 'memory_review' OR c.notification_id LIKE 'validation-round:%:settlement')`
    : sql``;
  // A dreaming recipient only takes dream input (`agentInputCapability`).
  const headId = sql`(SELECT c.id FROM pending_agent_inputs c WHERE c.target_agent_id = ${agents.id} AND c.dispatch_claimed_at IS NULL AND (${agents.dreamingRequestedAt} IS NULL OR c.kind IN (${dreamInputKindsSql()}))${excluded}${exempt} ORDER BY ${forgeAssignmentPriority(sql`c.dispatch_guard`)}, c.created_at, c.id LIMIT 1)`;
  const gate = input.gate;
  const [row] = await db
    .select({
      agent: AGENT_OWNER_COLUMNS,
      rolloverActive: activeConversationBranchRolloverSql(agents.taskId),
      executionPaused: sql<boolean>`NOT (${taskInputExecutionReadySql({
        taskId: sql`${agents.taskId}`,
        agentId: sql`${agents.id}`,
        sourceTaskId: sql`coalesce(${pendingAgentInputs.taskId}, ${agents.taskId})`,
      })})`,
      runtime: RUNTIME_OWNER_COLUMNS,
      ownerState: {
        phase: taskStates.phase,
        assessMode: taskStates.assessMode,
        outcome: taskStates.outcome,
      },
      head: pendingAgentInputs,
      firstStartInbox: tasks.inboxDeliveryId,
      hasForgeStart: sql<boolean>`${tasks.integrationProvenance}->'forgeStart' IS NOT NULL`,
      triggerId: events.id,
      triggerType: sql<string | null>`${events.payload}->>'type'`,
      triggerKind: sql<string | null>`${events.payload}->>'kind'`,
      hasRows: sql<boolean>`EXISTS (SELECT 1 FROM pending_agent_inputs r WHERE r.target_agent_id = ${agents.id})`,
      dormantTaskIds: sql<
        string[]
      >`ARRAY(SELECT d.task_id FROM task_states d WHERE d.phase = 'assess' AND d.assess_mode = 'dormant' AND (d.task_id = ${agents.taskId} OR d.task_id IN (SELECT r.task_id FROM pending_agent_inputs r WHERE r.target_agent_id = ${agents.id} AND r.dispatch_claimed_at IS NULL)) ORDER BY d.task_id)`,
      staleClaims: sql<boolean>`EXISTS (SELECT 1 FROM pending_agent_inputs r WHERE r.target_agent_id = ${agents.id} AND r.dispatch_claimed_at IS NOT NULL AND r.sent_spawn_incarnation_id IS DISTINCT FROM ${agents.turnIncarnationId})`,
      dreamWakeActive: sql<boolean>`EXISTS (SELECT 1 FROM ${taskEffects} WHERE ${taskEffects.taskId} = ${agents.taskId} AND ${taskEffects.effectKind} = 'db_repair' AND ${taskEffects.payload}->>'repairKey' LIKE 'dream_wake:%' AND ${taskEffects.state} IN ('pending', 'leased', 'ambiguous'))`,
      reviewDreamUnclaimed: sql<boolean>`EXISTS (SELECT 1 FROM pending_agent_inputs r WHERE r.target_agent_id = ${agents.id} AND r.kind = 'memory_review' AND r.dispatch_claimed_at IS NULL)`,
      pollEpisodeActive: input.pollEpisode
        ? sql<boolean>`EXISTS (SELECT 1 FROM ${pollGuardrailEpisodes} WHERE ${pollGuardrailEpisodes.agentId} = ${agents.id} AND ${pollGuardrailEpisodes.endedAt} IS NULL AND COALESCE(${pollGuardrailEpisodes.actions} #>> '{interrupt,status}', '') <> 'dispatching')`
        : sql<boolean>`false`,
      gatePhase: gate
        ? sql<string | null>`(SELECT g.phase FROM task_states g WHERE g.task_id = ${gate.taskId})`
        : sql<string | null>`NULL`,
      gateAssessMode: gate
        ? sql<
            string | null
          >`(SELECT g.assess_mode FROM task_states g WHERE g.task_id = ${gate.taskId})`
        : sql<string | null>`NULL`,
    })
    .from(agents)
    .leftJoin(runtimes, eq(runtimes.id, agents.runtimeId))
    .leftJoin(taskStates, eq(taskStates.taskId, agents.taskId))
    .leftJoin(pendingAgentInputs, eq(pendingAgentInputs.id, headId))
    .leftJoin(tasks, eq(tasks.id, pendingAgentInputs.taskId))
    .leftJoin(
      events,
      and(
        eq(events.id, pendingAgentInputs.triggeringEventId),
        eq(events.taskId, pendingAgentInputs.taskId),
      ),
    )
    .where(
      and(
        eq(agents.id, agentId),
        input.runtimeId === undefined ? undefined : eq(agents.runtimeId, input.runtimeId),
      ),
    )
    .limit(1);
  if (!row) return null;
  return {
    agent: row.agent,
    executionPaused: row.executionPaused,
    rolloverActive: row.rolloverActive,
    runtime: row.runtime,
    ownerState: row.ownerState,
    head: row.head,
    firstStartInbox: row.firstStartInbox,
    plainAssignment: !!(
      row.head?.kind === "task_assignment" &&
      row.head.notificationId?.startsWith("first-start-assignment:") &&
      !transportGuard(row.head) &&
      !row.hasForgeStart
    ),
    headTrigger: row.triggerId === null ? null : { type: row.triggerType, kind: row.triggerKind },
    hasRows: row.hasRows,
    dormantTaskIds: row.dormantTaskIds,
    staleClaims: row.staleClaims,
    dreamWakeActive: row.dreamWakeActive,
    reviewDreamUnclaimed: row.reviewDreamUnclaimed,
    pollEpisodeActive: row.pollEpisodeActive,
    gate: gate
      ? {
          phase: row.gatePhase,
          assessMode: row.gateAssessMode,
        }
      : null,
  };
}

/** The authority that fences sends to this recipient's runtime, or null when none may. */
function resolveSendSnapshot(
  pre: Pick<DrainPreflight, "agent" | "runtime">,
  opts: Pick<SendPendingInputsOptions, "authority" | "permitSocketAuthorityFallback"> | undefined,
): PendingInputSendSnapshot | null {
  const runtimeId = pre.agent.runtimeId;
  if (!runtimeId || pre.runtime?.id !== runtimeId) return null;
  const authority = opts?.authority ?? authorityForRuntime(runtimeId);
  if (authority && authority.runtimeId !== runtimeId) return null;
  if (!authority && (!opts?.permitSocketAuthorityFallback || !isRuntimeConnected(runtimeId)))
    return null;
  return { agent: pre.agent, runtime: pre.runtime, ...(authority ? { authority } : {}) };
}

/** Re-arm, under the recipient's lock, claims sent to any other incarnation than the current one. */
export async function rearmStaleClaimsInTransaction(
  tx: Tx,
  agent: Pick<AgentOwner, "id" | "runtimeId" | "turnIncarnationId">,
): Promise<void> {
  const rearmed = await tx
    .update(pendingAgentInputs)
    .set({
      dispatchClaimedAt: null,
      deliveryAttemptId: null,
      sentSpawnIncarnationId: null,
    })
    .where(
      and(
        eq(pendingAgentInputs.targetAgentId, agent.id),
        isNotNull(pendingAgentInputs.dispatchClaimedAt),
        scalarRecoveryAllowed(),
        sql`${pendingAgentInputs.sentSpawnIncarnationId} IS DISTINCT FROM ${agent.turnIncarnationId}`,
      ),
    )
    .returning();
  for (const input of rearmed) await resetDecisionRuntimeInput(tx, input);
  if (rearmed.length > 0) await requestDispatch(tx, agent.runtimeId);
}

/** Rearm-only transaction: authority, task, state, agent, then the stale claims. */
async function rearmStaleClaimsForSnapshot(
  db: AppDb,
  snapshot: PendingInputSendSnapshot,
): Promise<boolean> {
  const rearmed = await db.transaction(async (tx) => {
    await snapshot.authority?.assertHeld(tx);
    const [task] = await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, snapshot.agent.taskId))
      .for(TASK_ROW_LOCK)
      .limit(1);
    const [taskState] = await tx
      .select({ taskId: taskStates.taskId })
      .from(taskStates)
      .where(eq(taskStates.taskId, snapshot.agent.taskId))
      .for("update")
      .limit(1);
    const locked = await lockAgentInputOwner(
      tx,
      hasDispatchCollection(tx) ? OwnerContext.open(tx) : undefined,
      snapshot.agent.id,
    );
    const agent = locked?.agent;
    if (
      !task ||
      !taskState ||
      !agent ||
      agent.runtimeId !== snapshot.runtime.id ||
      locked.runtime?.id !== snapshot.runtime.id ||
      agent.turnIncarnationId === null
    ) {
      return false;
    }
    await rearmStaleClaimsInTransaction(tx, agent);
    return true;
  });
  return rearmed;
}

/**
 * Re-arm claims proved to belong to a replaced incarnation. The authority,
 * task, state, and agent locks use the same order as dispatch admission.
 */
export async function rearmPendingInputClaimsForAgent(
  db: AppDb,
  targetAgentId: number,
  authority?: SessionAuthority,
  owners?: RuntimeSignalLifecycleOwnerRows,
): Promise<boolean> {
  if (
    owners &&
    Object.is(db, owners.transaction) &&
    usableRuntimeSignalOwners(owners.transaction, owners) &&
    owners.agent.id === targetAgentId &&
    owners.agent.turnIncarnationId !== null &&
    owners.agent.runtimeId === authority?.runtimeId
  ) {
    await rearmStaleClaimsInTransaction(owners.transaction, owners.agent);
    return true;
  }
  const [current] = await db
    .select({ agent: AGENT_OWNER_COLUMNS, runtime: RUNTIME_OWNER_COLUMNS })
    .from(agents)
    .innerJoin(runtimes, eq(runtimes.id, agents.runtimeId))
    .where(eq(agents.id, targetAgentId))
    .limit(1);
  const snapshot = current ? resolveSendSnapshot(current, { authority }) : null;
  if (!snapshot) return false;
  return rearmStaleClaimsForSnapshot(db, snapshot);
}

interface DeliveryOwnerEffects {
  dreamWake: TaskEffectRow[];
  dormancyStop: boolean;
  startOwner: boolean;
}

/**
 * One `task_effects` read for the recipient's task: its active dream-wake
 * owners, the dormancy-park stop owner and the active spawn/wake start owners
 * of the exact execution.
 */
async function readDeliveryOwnerEffects(
  db: AppDbOrTx,
  agent: Pick<
    AgentOwner,
    "id" | "taskId" | "runtimeId" | "executionGeneration" | "turnIncarnationId"
  >,
): Promise<DeliveryOwnerEffects> {
  const exact =
    agent.runtimeId !== null && agent.turnIncarnationId !== null
      ? and(
          eq(taskEffects.target, String(agent.id)),
          eq(taskEffects.runtimeId, agent.runtimeId),
          eq(taskEffects.agentId, String(agent.id)),
          eq(taskEffects.executionGeneration, agent.executionGeneration),
          eq(taskEffects.spawnIncarnationId, agent.turnIncarnationId),
        )
      : undefined;
  const active = ["pending", "leased", "ambiguous"] as const;
  const rows = await db
    .select()
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, agent.taskId),
        or(
          and(
            eq(taskEffects.effectKind, "db_repair"),
            sql`${taskEffects.payload}->>'repairKey' LIKE 'dream_wake:%'`,
            inArray(taskEffects.state, [...active]),
          ),
          exact &&
            and(
              eq(taskEffects.effectKind, "runtime_stop"),
              exact,
              sql`${taskEffects.payload}->>'reason' = 'dormancy park'`,
            ),
          exact &&
            and(
              inArray(taskEffects.effectKind, ["runtime_spawn", "runtime_wake"]),
              isNotNull(taskEffects.originKey),
              exact,
              inArray(taskEffects.state, [...active]),
            ),
        ),
      ),
    );
  return {
    dreamWake: rows.filter((row) => row.effectKind === "db_repair"),
    dormancyStop: rows.some((row) => row.effectKind === "runtime_stop"),
    startOwner: rows.some(
      (row) => row.effectKind === "runtime_spawn" || row.effectKind === "runtime_wake",
    ),
  };
}

async function dreamWakeBlocksDelivery(
  db: AppDbOrTx,
  taskId: string,
  agentId: number,
  row: Pick<PendingInputRow, "kind" | "notificationId">,
  owners?: readonly TaskEffectRow[],
): Promise<boolean> {
  // Nothing to hold without an active dream-wake owner.
  if (owners?.length === 0) return false;

  return blocks(db, taskId, agentId, row, owners);
}

function capabilityPermitsRow(capability: AgentInputCapability, row: PendingInputRow): boolean {
  return (
    capability.capability === "send" &&
    (capability.permittedInputKinds === "all" || capability.permittedInputKinds.includes(row.kind))
  );
}

/** Approval names an exact Plan and cycle; only execution release admits its notice. */
async function planApprovalDeliveryState(
  db: AppDbOrTx,
  row: PendingInputRow,
): Promise<"ready" | "held" | "stale"> {
  const planId = row.notificationId?.match(/^plan-approval:(.+)$/)?.[1];
  if (planId === undefined) return "ready";
  const [owner] = await db
    .select({
      phase: taskStates.phase,
      cycle: taskStates.cycle,
      planCycle: plans.cycle,
      isCurrent: plans.isCurrent,
      approvalStatus: plans.approvalStatus,
    })
    .from(plans)
    .innerJoin(taskStates, eq(taskStates.taskId, plans.taskId))
    .where(and(eq(plans.id, planId), eq(plans.taskId, row.taskId)))
    .limit(1);
  if (
    !owner ||
    !owner.isCurrent ||
    owner.planCycle !== owner.cycle ||
    owner.approvalStatus !== "approved"
  )
    return "stale";
  return owner.phase === "plan" ? "held" : "ready";
}

interface PreparedPendingInput {
  payload: string;
  /** Send-time note appended to `payload`, recorded in the chat when the row is claimed. */
  unavailableUploadsNote?: string;
  /** A stale-blocker reminder's blockers `payload` lists; the final fence re-proves them. */
  staleBlockerIds?: string[];
}

/**
 * A stale-blocker reminder's text for the blockers still open and unhandled
 * among those it lists, from one read. The text is re-rendered only when
 * some listed blocker no longer counts.
 */
async function prepareStaleBlockerPayload(
  db: AppDbOrTx,
  row: PendingInputRow,
): Promise<{ payload: string; staleBlockerIds: string[] } | null> {
  const listed = await staleBlockerListedIds(db, row);
  if (listed === null) return null;
  const remaining = await readUnhandledBlockers(db, {
    taskId: row.taskId,
    coordinatorId: row.targetAgentId,
    todoIds: listed,
  });
  if (remaining.length === 0) throw new PhaseDeniedReminderError();
  const staleBlockerIds = remaining.map((blocker) => blocker.id);
  if (sameBlockerSet(staleBlockerIds, listed)) return { payload: row.payload, staleBlockerIds };
  const questions = await readOpenCoordinatorQuestions(db, row.taskId, row.targetAgentId);
  return {
    payload: renderStaleBlockerNudgeText(remaining, questions, new Date()),
    staleBlockerIds,
  };
}

async function preparePendingInputForSend(
  db: AppDb,
  row: PendingInputRow,
  snapshot: PendingInputSendSnapshot,
  trigger: PendingInputTrigger,
): Promise<PreparedPendingInput> {
  const invalidatedAttemptId = resultInvalidationAttemptId(row.notificationId);
  if (invalidatedAttemptId !== null) {
    const [source] = await db
      .select({
        taskId: taskResults.taskId,
        resultState: taskResults.state,
        currentAttemptId: taskResults.currentAttemptId,
        attemptState: resultAttempts.state,
      })
      .from(resultAttempts)
      .innerJoin(taskResults, eq(taskResults.id, resultAttempts.resultId))
      .where(eq(resultAttempts.id, invalidatedAttemptId))
      .limit(1);
    if (
      source !== undefined &&
      (source.taskId !== row.taskId ||
        source.resultState !== "open" ||
        source.currentAttemptId !== invalidatedAttemptId ||
        source.attemptState !== "invalidated" ||
        snapshot.agent.taskId !== row.taskId ||
        snapshot.agent.wireName !== "coordinator")
    ) {
      throw new StalePendingInputSourceError();
    }
  }
  if (await isMergeConflictNoticeStale(db, row)) throw new StaleMergeConflictNoticeError();
  if (!(await childInputIsCurrent(db, row))) {
    throw new StalePendingInputSourceError();
  }
  // A reminder that the phase no longer admits is dropped, never retried: a
  // retryable refusal would keep it at the head of the FIFO and starve every
  // input queued behind it.
  if (await reminderPhaseDenied(db, row, trigger)) throw new PhaseDeniedReminderError();
  const staleBlockers = await prepareStaleBlockerPayload(db, row);
  const spawnIncarnationId = snapshot.agent.turnIncarnationId;
  if (spawnIncarnationId === null) throw new PendingInputPreDispatchStaleError();
  const unresolvedUploadIds = new Set<string>();
  if (row.documentManifest !== null) {
    await prepareFrozenDocumentManifestRefs(db, {
      manifest: row.documentManifest,
      taskId: row.taskId,
      agentId: row.targetAgentId,
      runtimeId: snapshot.runtime.id,
      executionGeneration: snapshot.agent.executionGeneration,
      spawnIncarnationId,
    });
  }
  let rawPayload = rewriteDocumentManifestLinks(
    staleBlockers?.payload ?? row.payload,
    row.documentManifest,
  );
  const todoTextKind =
    row.kind === "assignment" && row.notificationId?.startsWith("assignment:") === true
      ? "content"
      : row.kind === "question_answered" ||
          row.kind === "blocker_resolved" ||
          row.kind === "assignment_finished" ||
          row.kind === "blocker_cascade_ready"
        ? "resolution"
        : null;
  if (todoTextKind !== null && row.refId !== null) {
    const [todo] = await db
      .select({
        taskId: todos.taskId,
        seq: todos.seq,
        kind: todos.kind,
        content: todos.content,
        resolution: todos.resolution,
      })
      .from(todos)
      .where(and(eq(todos.id, row.refId), eq(todos.taskId, row.taskId)))
      .limit(1);
    if (todo !== undefined) {
      const selection = todoFileSelection(todo, false, true);
      const filed = todoTextKind === "content" ? selection.contentFiled : selection.resolutionFiled;
      const readLine = filed ? await todoPushReadLine(db, todo, snapshot.agent.taskId) : null;
      if (readLine !== null) {
        const source = todoTextKind === "content" ? todo.content : todo.resolution;
        if (source !== null && rawPayload.includes(source))
          rawPayload = rawPayload.replace(source, readLine);
        else if (source !== null && row.kind === "question_answered") {
          const answerLines = source.slice(source.indexOf("\n") + 1);
          if (answerLines.length > 0 && rawPayload.includes(answerLines))
            rawPayload = rawPayload.replace(answerLines, readLine);
        }
      }
    }
  }

  // An unresolvable upload ref (missing, deleted, or outside this project) is
  // final: the input goes out with the ref left as text. Only transient
  // runtime failures throw here and keep the row for the next drain.
  const prepared = await preparePayloadWithUploads(db, {
    taskId: row.taskId,
    targetAgentId: row.targetAgentId,
    payload: rawPayload,
    authority: snapshot.authority,
    expectedExecutionGeneration: snapshot.agent.executionGeneration,
    expectedSpawnIncarnationId: spawnIncarnationId,
  });
  for (const id of prepared.unresolvedIds) unresolvedUploadIds.add(id);
  // Both notes are optional; a payload already near the size cap goes without them.
  const fits = (text: string) =>
    pendingAgentInputPayloadBytes(text) <= PENDING_AGENT_INPUT_MAX_PAYLOAD_BYTES;
  const payload = prepared.payload;
  if (unresolvedUploadIds.size > 0) {
    console.warn(
      `[delivery] pending input ${row.id}: delivering with ${String(unresolvedUploadIds.size)} unavailable upload(s)`,
    );
    const ids = [...unresolvedUploadIds];
    const noted = appendUnavailableUploadsNote(payload, ids);
    if (fits(noted))
      return {
        payload: noted,
        unavailableUploadsNote: unavailableUploadsNote(ids),
        ...(staleBlockers ? { staleBlockerIds: staleBlockers.staleBlockerIds } : {}),
      };
  }
  assertPendingAgentInputPayload(payload);
  return { payload, ...(staleBlockers ? { staleBlockerIds: staleBlockers.staleBlockerIds } : {}) };
}

async function terminallyRemoveRefusedPendingInput(
  db: AppDb,
  row: PendingInputRow,
  snapshot: PendingInputSendSnapshot,
  refusal: FrozenDocumentManifestRefusalError,
): Promise<boolean> {
  let uncollected: ((db: AppDb) => Promise<void>)[] = [];
  const remove = async (writer: AppDbOrTx) => {
    uncollected = [];
    const emitted = new EmittedSystemInputs();
    const tx = writer as Tx;
    const replacementAssignment =
      row.notificationId?.startsWith("first-start-assignment:") === true;
    const parentLocks = replacementAssignment
      ? await lockReplacementStartFailureParentRows(tx, row.taskId)
      : undefined;
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, row.taskId))
      .for(TASK_ROW_LOCK);
    await tx
      .select({ taskId: taskStates.taskId })
      .from(taskStates)
      .where(eq(taskStates.taskId, row.taskId))
      .for("update");
    const [agent] = await tx
      .select({
        id: agents.id,
        taskId: agents.taskId,
        executionGeneration: agents.executionGeneration,
        spawnIncarnationId: agents.turnIncarnationId,
      })
      .from(agents)
      .where(eq(agents.id, row.targetAgentId))
      .for("update")
      .limit(1);
    if (!agent || agent.taskId !== row.taskId) return false;
    if (replacementAssignment && agent.spawnIncarnationId === null) {
      throw new Error("refused replacement assignment requires a spawn incarnation");
    }

    const result = await terminallyRemovePendingInput(tx, {
      identity: { id: row.id, deliveryAttemptId: null, sentSpawnIncarnationId: null },
      reason: "dropped",
      cause: "refused",
      restoreCoveredNotices: emitted,
      ...(replacementAssignment && agent.spawnIncarnationId !== null
        ? {
            replacementFailure: {
              executionGeneration: agent.executionGeneration,
              spawnIncarnationId: agent.spawnIncarnationId,
              error: `document manifest refused before first start: ${refusal.message}`,
              commandId: `pending-input-manifest-refusal:${row.id}`,
              ...(parentLocks ? { parentLocks } : {}),
              emitted,
            },
          }
        : {}),
    });
    emitted.add(result.failureEvent);
    if (emitted.size > 0) {
      collectDeliveryPublication(
        tx,
        `delivery:refused-input:${row.id}`,
        (root, publicationAuthority) =>
          emitted.publish(root, publicationAuthority ?? snapshot.authority),
        uncollected,
      );
    }
    return result.removed;
  };
  const removed = await withTaskTerminalLeaseRetry(db, () =>
    snapshot.authority ? snapshot.authority.runFenced(db, remove) : db.transaction(remove),
  );
  for (const publish of uncollected) await publish(db);
  if (removed === true) noteSettledWithoutSend(row, "dropped");
  return removed === true;
}

async function terminallyRemoveStalePendingInput(
  db: AppDb,
  row: PendingInputRow,
  snapshot: PendingInputSendSnapshot,
  /** Re-proves staleness inside the removal transaction; false keeps the row. */
  stillStale?: (writer: AppDbOrTx) => Promise<boolean>,
): Promise<boolean> {
  const remove = async (writer: AppDbOrTx) => {
    if (row.kind === "child_status_notice" || row.kind === "goal_replacement_notice") {
      await writer
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, row.taskId))
        .for(TASK_ROW_LOCK);
      if (await childInputIsCurrent(writer, row, { lockChild: true })) return false;
    }
    if (stillStale) {
      // The task lock orders this recheck and removal against closure, which
      // rewrites a kept dream prompt's guard under the same lock.
      await writer
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, row.taskId))
        .for(TASK_ROW_LOCK);
      if (!(await stillStale(writer))) return false;
    }

    const result = await terminallyRemovePendingInput(writer, {
      identity: { id: row.id, deliveryAttemptId: null, sentSpawnIncarnationId: null },
      reason: "dropped",
      cause: "refused",
      restoreCoveredNotices: true,
    });
    return result.removed;
  };
  const removed = snapshot.authority
    ? await snapshot.authority.runFenced(db, remove)
    : await db.transaction(remove);
  if (removed === true) noteSettledWithoutSend(row, "dropped");
  if (removed === true && row.notificationId?.startsWith("merge-conflict:"))
    console.info("[delivery] stale_merge_conflict_input_dropped", {
      taskId: row.taskId,
      pendingInputId: row.id,
      notificationId: row.notificationId,
      agentId: row.targetAgentId,
    });
  return removed === true;
}

/**
 * A successfully closed task still takes its coordinator's review dream: the
 * coordinator teardown waits for it. Every other input to a closed task is stale.
 */
function closedTaskAdmitsInput(
  state: { outcome: string | null },
  row: Pick<PendingInputRow, "kind">,
): boolean {
  return state.outcome === "success" && row.kind === "memory_review";
}

/** Admission found a different FIFO head (or a changed row) under its locks; nothing was claimed. */
class PendingInputHeadMovedError extends PendingInputPreDispatchStaleError {
  constructor() {
    super("Pending input FIFO head moved before its claim");
    this.name = "PendingInputHeadMovedError";
  }
}

/** Admission found the delivering row's review holding; nothing was claimed. */
class PendingInputAssessGateError extends PendingInputPreDispatchStaleError {
  constructor() {
    super("Pending input must resume its review before its claim");
    this.name = "PendingInputAssessGateError";
  }
}

/** What the prepared send was built for; admission claims only this exact head. */
/** What the claim admission and the final fence check for one row's send. */
interface PendingInputClaimWitness {
  /** Advisory only: both owner transactions must confirm the task has no forge binding. */
  plainAssignment: boolean;
  id: string;
  fingerprint: string;
  agentId: number;
  /** The recipient's owner task. */
  taskId: string;
  runtimeId: string;
  executionGeneration: number;
  spawnIncarnationId: string;
  deliveryAttemptId: string;
  /** The pass's head filters, so the locked head query names the same row. */
  excludedRowIds: string[];
  fenceExemptOnly: boolean;
  /** The pre-read saw claims of a replaced incarnation. */
  rearm: boolean;
  assessGate?: PassAssessGate;
  /** Send-time note the claim records in the chat beside the row's own transcript. */
  unavailableUploadsNote?: string;
  /** The blockers a stale-blocker reminder's prepared text lists. */
  staleBlockerIds?: string[];
}

function triggerFrom(row: {
  triggerId: string | null;
  triggerType: string | null;
  triggerKind: string | null;
}): PendingInputTrigger {
  return row.triggerId === null ? null : { type: row.triggerType, kind: row.triggerKind };
}

/** Exact claim plus whether the queue still holds unclaimed input after it. */
interface PendingInputAdmission {
  claim: PendingInputDispatchClaim;
  more: boolean;
}

/**
 * The claim-admission transaction, run as `beforeDispatch` by the replica
 * that owns the socket: authority, handoff prelock, task/state, recipient,
 * stale-claim rearm, the locked FIFO head and the owners read, then the
 * witness check and the claim. A refusal commits nothing but the rearm and
 * claims nothing; the pass then re-reads and re-prepares.
 */
async function admitPendingInputClaim(
  db: AppDb,
  authority: SessionAuthority | undefined,
  witness: PendingInputClaimWitness,
  tentative?: PendingInputRow,
): Promise<PendingInputAdmission> {
  const row =
    tentative ??
    (
      await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.id, witness.id))
        .limit(1)
    )[0];
  if (!row) throw new PendingInputHeadMovedError();
  const remote = witness.plainAssignment
    ? null
    : await prepareInputAuthority(db, row, witness.executionGeneration);
  type Admission = PendingInputAdmission | { refused: "moved" | "stale" | "assess" | "ordered" };
  let uncollected: ((db: AppDb) => Promise<void>)[] = [];
  const admit = async (tx: Tx): Promise<Admission> => {
    uncollected = [];
    const owners = hasDispatchCollection(tx) ? OwnerContext.open(tx) : undefined;
    const emitted = new EmittedSystemInputs();
    const settle = (result: Admission): Admission => {
      if (emitted.size > 0) {
        collectDeliveryPublication(
          tx,
          `delivery:claim:${row.id}:${witness.deliveryAttemptId}`,
          (root, publicationAuthority) => emitted.publish(root, publicationAuthority ?? authority),
          uncollected,
        );
      }
      return result;
    };
    await authority?.assertHeld(tx);
    const verify = await remote?.(tx);
    const linkedPermission = await childInputAdmission(tx, row);
    await lockLinkedChildInputParent(tx, linkedPermission);
    const handoffPermission = await prelockPendingHandoffReturn(tx, row);
    const taskIds = [...new Set([row.taskId, witness.taskId])].sort();
    const lockedTasks = await tx
      .select({
        id: tasks.id,
        inboxDeliveryId: tasks.inboxDeliveryId,
        provenance: tasks.integrationProvenance,
      })
      .from(tasks)
      .where(inArray(tasks.id, taskIds))
      .orderBy(...parentFirstTaskOrder)
      .for(TASK_ROW_LOCK);
    const lockedTaskStates = await tx
      .select({
        taskId: taskStates.taskId,
        rolloverActive: activeConversationBranchRolloverSql(taskStates.taskId),
        phase: taskStates.phase,
        assessMode: taskStates.assessMode,
        outcome: taskStates.outcome,
      })
      .from(taskStates)
      .where(inArray(taskStates.taskId, taskIds))
      .orderBy(asc(taskStates.taskId))
      .for("update");
    if (lockedTaskStates.find((state) => state.taskId === witness.taskId)?.rolloverActive)
      return settle({ refused: "stale" });
    if (!(await authorizePendingLinkedChildInput(tx, row, linkedPermission)))
      return settle({ refused: "stale" });
    if (!(await authorizePendingHandoffReturn(tx, row, handoffPermission, emitted)))
      return settle({ refused: "stale" });
    const locked = await lockAgentInputOwner(tx, owners, witness.agentId);
    if (!(await childInputIsCurrent(tx, row, { lockChild: true })))
      return settle({ refused: "stale" });
    const agent = locked?.agent;
    if (
      agent &&
      (await readTaskInputExecutionBlocked(tx, {
        taskId: agent.taskId,
        agentId: agent.id,
        sourceTaskId: row.taskId,
      }))
    )
      throw new PendingInputPreDispatchStaleError("Task paused by user.");
    const runtime = locked?.runtime ?? null;
    const task = lockedTasks.find((task) => task.id === row.taskId);
    const taskState = lockedTaskStates.find((state) => state.taskId === row.taskId);
    const targetTaskState = lockedTaskStates.find((state) => state.taskId === witness.taskId);
    if (
      lockedTasks.length !== taskIds.length ||
      (witness.plainAssignment && !!task?.provenance?.forgeStart) ||
      !task ||
      !taskState ||
      (taskState.phase === "closed" && !closedTaskAdmitsInput(taskState, row)) ||
      isDormantGate(taskState) ||
      !targetTaskState ||
      isDormantGate(targetTaskState) ||
      !agent ||
      agent.taskId !== witness.taskId ||
      agent.runtimeId !== witness.runtimeId ||
      runtime?.id !== witness.runtimeId ||
      agent.executionGeneration !== witness.executionGeneration ||
      agent.turnIncarnationId !== witness.spawnIncarnationId
    ) {
      return settle({ refused: "stale" });
    }
    if (witness.rearm) await rearmStaleClaimsInTransaction(tx, agent);
    const capability = await agentInputCapabilityForTask(tx, agent, runtime);
    if (capability.capability !== "send") return settle({ refused: "stale" });
    const [head] = await tx
      .select({
        row: pendingAgentInputs,
        triggerId: events.id,
        triggerType: sql<string | null>`${events.payload}->>'type'`,
        triggerKind: sql<string | null>`${events.payload}->>'kind'`,
      })
      .from(pendingAgentInputs)
      .leftJoin(
        events,
        and(
          eq(events.id, pendingAgentInputs.triggeringEventId),
          eq(events.taskId, pendingAgentInputs.taskId),
        ),
      )
      .where(
        and(
          eq(pendingAgentInputs.targetAgentId, agent.id),
          isNull(pendingAgentInputs.dispatchClaimedAt),
          witness.excludedRowIds.length === 0
            ? undefined
            : notInArray(pendingAgentInputs.id, witness.excludedRowIds),
          capability.permittedInputKinds === "all"
            ? undefined
            : inArray(pendingAgentInputs.kind, [...capability.permittedInputKinds]),
          witness.fenceExemptOnly
            ? or(
                eq(pendingAgentInputs.kind, "memory_review"),
                like(pendingAgentInputs.notificationId, "validation-round:%:settlement"),
              )
            : undefined,
        ),
      )
      .orderBy(
        forgeAssignmentPriority(pendingAgentInputs.dispatchGuard),
        asc(pendingAgentInputs.createdAt),
        asc(pendingAgentInputs.id),
      )
      .limit(1)
      .for("update", { of: pendingAgentInputs });
    if (
      !head ||
      head.row.id !== witness.id ||
      pendingInputFingerprint(head.row) !== witness.fingerprint
    ) {
      return settle({ refused: "moved" });
    }
    if (await applyPriorVerdict(tx, head.row)) return settle({ refused: "moved" });
    if (await blockedByEarlierInput(tx, head.row)) return settle({ refused: "ordered" });
    if (verify && !(await verify(tx))) {
      await retireUnsent(tx, head.row);
      return settle({ refused: "moved" });
    }
    const gate = witness.assessGate;
    if (
      gate !== undefined &&
      gate.rowId === row.id &&
      assessGateTrips(
        taskState.phase === "assess" && !gate.staticResume
          ? {
              ...(await readDeliveryGate(tx, gate.taskId, gate.triggeringEventId)),
              phase: taskState.phase,
              assessMode: taskState.assessMode,
            }
          : {
              phase: taskState.phase,
              assessMode: taskState.assessMode,
            },
        gate.staticResume,
      )
    ) {
      return settle({ refused: "assess" });
    }
    const effects = await readDeliveryOwnerEffects(tx, agent);
    const liveShaped =
      agent.pid !== null ||
      hasAcceptedSpawnReservation(agent, runtime) ||
      (agent.state !== "unknown" && agent.state !== "errored");
    if (
      !capabilityPermitsRow(capability, row) ||
      (agent.pid === null &&
        (hasAcceptedSpawnReservation(agent, runtime) ||
          (await runtimeStartOwnsDelivery(tx, agent, null, effects.startOwner)))) ||
      (await dreamWakeBlocksDelivery(tx, agent.taskId, agent.id, row, effects.dreamWake)) ||
      (liveShaped && effects.dormancyStop) ||
      !(await decisionRuntimeInputReady(tx, row, {
        prefix: lifecycleTaskPrefixFromLockedRows(tx, task, taskState),
        task,
      })) ||
      (await planApprovalDeliveryState(tx, row)) !== "ready" ||
      (await reminderPhaseDenied(tx, row, triggerFrom(head)))
    ) {
      return settle({ refused: "stale" });
    }
    const claimed = await claimPendingInputDispatchRowWithMore(tx, {
      guard: await claimGuard(tx, head.row, {
        runtimeId: witness.runtimeId,
        executionGeneration: agent.executionGeneration,
        incarnation: witness.spawnIncarnationId,
        attemptId: witness.deliveryAttemptId,
      }),
      id: row.id,
      deliveryAttemptId: witness.deliveryAttemptId,
      executionGeneration: agent.executionGeneration,
      spawnIncarnationId: witness.spawnIncarnationId,
    });
    if (!claimed) return settle({ refused: "stale" });
    if (witness.unavailableUploadsNote !== undefined) {
      const recorded = await insertTaskEventRowIfAbsent(tx, {
        taskId: row.taskId,
        agentId: row.targetAgentId,
        eventType: "SystemInput",
        source: "system",
        publication: "caller",
        dedupeKey: `pending-input:${row.id}:unavailable-uploads`,
        payload: buildSystemInputPayload({
          kind: row.kind,
          pendingInputId: row.id,
          text: witness.unavailableUploadsNote,
        }),
      });
      if (recorded.inserted) emitted.add(recorded.row);
    }
    await markChannelInputWorking(tx, claimed.row.integrationDeliveryId, "working");
    return settle({
      claim: {
        id: row.id,
        deliveryAttemptId: witness.deliveryAttemptId,
        sentSpawnIncarnationId: witness.spawnIncarnationId,
        row: claimed.row,
      },
      more: claimed.more,
    });
  };
  // The claim is DB-only: a bounded authority wait can retry in a fresh transaction
  // before any socket dispatch. Each attempt resets its publication collector.
  const admitted = await withDbRetry(() => db.transaction(admit), {
    extraRetryableCodes: new Set(["55P03"]),
    ...LOCK_TIMEOUT_CONTENTION_RETRY,
  });
  try {
    for (const publish of uncollected) await publish(db);
  } catch (error) {
    throw provenUnsentDispatchError(
      asError(error),
      "Pending input claim publication failed before dispatch",
    );
  }
  if ("refused" in admitted) {
    if (admitted.refused === "ordered")
      throw new PendingInputReservedHeadError("Waiting for ordered input verdict");
    if (admitted.refused === "moved") throw new PendingInputHeadMovedError();
    if (admitted.refused === "assess") throw new PendingInputAssessGateError();
    throw new PendingInputPreDispatchStaleError();
  }
  return admitted;
}

/**
 * The final fence at the socket write: fresh authority, handoff prelock, then
 * task/state/recipient and the exact claimed row under lock, the owners read,
 * and the dispatch inside the transaction. Nothing is reused from admission.
 */
/**
 * A stale-blocker reminder still lists exactly the blockers its prepared text
 * was rendered for. Any other row passes.
 */
async function staleBlockersStillListed(
  db: AppDbOrTx,
  row: PendingInputRow,
  prepared: readonly string[] | undefined,
): Promise<boolean> {
  const listed = await staleBlockerListedIds(db, row);
  if (listed === null) return true;
  if (prepared === undefined) return false;
  const remaining = await readUnhandledBlockers(db, {
    taskId: row.taskId,
    coordinatorId: row.targetAgentId,
    todoIds: listed,
  });
  return sameBlockerSet(
    remaining.map((blocker) => blocker.id),
    prepared,
  );
}

async function pendingInputFinalDispatchFence(
  db: AppDb,
  authority: SessionAuthority | undefined,
  witness: Pick<
    PendingInputClaimWitness,
    | "agentId"
    | "taskId"
    | "runtimeId"
    | "executionGeneration"
    | "staleBlockerIds"
    | "plainAssignment"
  >,
  claim: PendingInputDispatchClaim,
  dispatch: () => void,
  callerFence: PendingInputDispatchFence | undefined,
  review: PendingReviewCheckout | null = null,
): Promise<void> {
  let uncollected: ((db: AppDb) => Promise<void>)[] = [];
  if (!(await checkpointInput(db, claim.row))) throw new PendingInputPreDispatchStaleError();
  const remote = witness.plainAssignment
    ? null
    : await prepareInputAuthority(db, claim.row, witness.executionGeneration);
  const fence = async (writer: AppDbOrTx) => {
    uncollected = [];
    const tx = writer as Tx;
    const owners = hasDispatchCollection(tx) ? OwnerContext.open(tx) : undefined;
    const emitted = new EmittedSystemInputs();
    const collect = () => {
      if (emitted.size === 0) return;
      collectDeliveryPublication(
        tx,
        `delivery:fence:${claim.id}:${claim.deliveryAttemptId}`,
        (root, publicationAuthority) => emitted.publish(root, publicationAuthority ?? authority),
        uncollected,
      );
    };
    const verify = await remote?.(tx);
    const linkedPermission = await childInputAdmission(tx, claim.row);
    await lockDraftNoticeSource(
      tx,
      claim.row,
      linkedPermission?.admission?.parentTaskId
        ? linkedPermission.admission.parentTaskIdentity
        : null,
    );
    await lockLinkedChildInputParent(tx, linkedPermission);
    const handoffPermission = await prelockPendingHandoffReturn(tx, claim.row);
    const taskIds = [...new Set([claim.row.taskId, witness.taskId])].sort();
    const lockedTasks = await tx
      .select({ id: tasks.id, provenance: tasks.integrationProvenance })
      .from(tasks)
      .where(inArray(tasks.id, taskIds))
      .orderBy(...parentFirstTaskOrder)
      .for(TASK_ROW_LOCK);
    const states = await tx
      .select({
        taskId: taskStates.taskId,
        rolloverActive: activeConversationBranchRolloverSql(taskStates.taskId),
        phase: taskStates.phase,
        assessMode: taskStates.assessMode,
        outcome: taskStates.outcome,
      })
      .from(taskStates)
      .where(inArray(taskStates.taskId, taskIds))
      .orderBy(asc(taskStates.taskId))
      .for("update");
    if (!(await authorizePendingLinkedChildInput(tx, claim.row, linkedPermission))) {
      collect();
      return false;
    }
    if (!(await authorizePendingHandoffReturn(tx, claim.row, handoffPermission, emitted))) {
      collect();
      return false;
    }
    if (states.find((state) => state.taskId === witness.taskId)?.rolloverActive)
      throw new PendingInputPreDispatchStaleError("Input waits for conversation branch rollover");
    const locked = await lockAgentInputOwner(tx, owners, witness.agentId);
    if (!(await childInputIsCurrent(tx, claim.row, { lockChild: true }))) {
      collect();
      return false;
    }
    const [current] = await tx
      .select({
        row: pendingAgentInputs,
        triggerId: events.id,
        triggerType: sql<string | null>`${events.payload}->>'type'`,
        triggerKind: sql<string | null>`${events.payload}->>'kind'`,
      })
      .from(pendingAgentInputs)
      .leftJoin(
        events,
        and(
          eq(events.id, pendingAgentInputs.triggeringEventId),
          eq(events.taskId, pendingAgentInputs.taskId),
        ),
      )
      .where(
        and(
          eq(pendingAgentInputs.id, claim.id),
          eq(pendingAgentInputs.targetAgentId, witness.agentId),
          eq(pendingAgentInputs.payload, claim.row.payload),
          isNotNull(pendingAgentInputs.dispatchClaimedAt),
          eq(pendingAgentInputs.deliveryAttemptId, claim.deliveryAttemptId),
          eq(pendingAgentInputs.sentSpawnIncarnationId, claim.sentSpawnIncarnationId),
        ),
      )
      .limit(1)
      .for("update", { of: pendingAgentInputs });
    const agent = locked?.agent;
    if (
      agent &&
      (await readTaskInputExecutionBlocked(tx, {
        taskId: agent.taskId,
        agentId: agent.id,
        sourceTaskId: claim.row.taskId,
      }))
    )
      throw new PendingInputPreDispatchStaleError("Task paused by user.");
    const runtime = locked?.runtime ?? null;
    if (
      !agent ||
      !current ||
      !checkpointMatches(current.row, claim.row) ||
      pendingInputFingerprint(current.row) !== pendingInputFingerprint(claim.row) ||
      agent.runtimeId !== witness.runtimeId ||
      agent.executionGeneration !== witness.executionGeneration ||
      agent.turnIncarnationId !== claim.sentSpawnIncarnationId ||
      states.length !== taskIds.length ||
      (witness.plainAssignment &&
        !lockedTasks.some((t) => t.id === claim.row.taskId && !t.provenance?.forgeStart)) ||
      states.some(
        (state) =>
          (state.phase === "closed" && !closedTaskAdmitsInput(state, claim.row)) ||
          isDormantGate(state),
      )
    )
      throw new PendingInputPreDispatchStaleError();
    const effects = await readDeliveryOwnerEffects(tx, agent);
    if (
      !capabilityPermitsRow(await agentInputCapabilityForTask(tx, agent, runtime), claim.row) ||
      (agent.pid === null &&
        (hasAcceptedSpawnReservation(agent, runtime) ||
          (await runtimeStartOwnsDelivery(tx, agent, null, effects.startOwner)))) ||
      (await dreamWakeBlocksDelivery(tx, agent.taskId, agent.id, claim.row, effects.dreamWake))
    )
      throw new PendingInputPreDispatchStaleError();
    // Backstop for a phase change between prepare and send. The retry's
    // prepare step then drops the row terminally.
    if (
      (await planApprovalDeliveryState(tx, current.row)) !== "ready" ||
      (await reminderPhaseDenied(tx, current.row, triggerFrom(current))) ||
      (await isMergeConflictNoticeStale(tx, current.row)) ||
      !(await staleBlockersStillListed(tx, current.row, witness.staleBlockerIds))
    )
      throw new PendingInputPreDispatchStaleError();
    // A pass superseded or rebound after its checkout must not receive the
    // assignment against the commit checked out for it.
    if (!(await reviewCheckoutIsCurrent(tx, current.row, review)))
      throw new PendingInputPreDispatchStaleError("Review checkout no longer current");
    const removal = await removalPending(tx, witness.runtimeId, agent.id);
    if (
      removal &&
      !(
        removal.scope === "checkout" &&
        agent.wireName === "coordinator" &&
        current.row.kind === "memory_review" &&
        states.some(
          (state) =>
            state.taskId === agent.taskId &&
            state.phase === "closed" &&
            state.outcome === "success",
        ) &&
        (await removalHoldOpen(
          tx,
          new Date(removal.createdAt.getTime() + CLOSURE_REVIEW_DREAM_HOLD_MS),
        ))
      )
    )
      throw new AgentDataRemovalPendingError(null);
    if (verify) {
      // A caller (e.g. browser authorization) can wait on further owners in
      // this transaction. Its permission must precede the final Forge check.
      if (callerFence) {
        const caller = { authorized: false };
        await callerFence(
          () => {
            caller.authorized = true;
          },
          claim.deliveryAttemptId,
          writer,
        );
        if (!caller.authorized) throw new PendingInputPreDispatchStaleError();
      }
      if (!(await verify(tx))) {
        await retireUnsent(tx, current.row);
        return false;
      }
      dispatch();
    } else if (callerFence) await callerFence(dispatch, claim.deliveryAttemptId, writer);
    else dispatch();
    collect();
    return true;
  };
  const sent = authority ? await authority.runFenced(db, fence) : await db.transaction(fence);
  for (const publish of uncollected) await publish(db);
  if (sent === false) throw new PendingInputPreDispatchStaleError();
  if (sent !== true)
    throw new SessionSupersededError("Runtime authority changed before input send");
}

function pendingInputFingerprint(row: PendingInputRow): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        ...row,
        dispatchGuard: transportGuard(row)
          ? { ...row.dispatchGuard, attempt: undefined, prior: undefined }
          : row.dispatchGuard,
        dispatchClaimedAt: null,
        deliveryAttemptId: null,
        sentSpawnIncarnationId: null,
      }),
    )
    .digest("hex");
}
/**
 * A proven-unsent input retries under the delivery admission budget: room to
 * outlast the runtime authority gate's 2 s lock_timeout in the final fence and
 * a runtime that refuses SendInput while its queue is full.
 */
const PENDING_INPUT_SEND_RETRY = LOCK_TIMEOUT_CONTENTION_RETRY;

/**
 * A proven-unsent input whose witness went stale (session superseded, gate or
 * snapshot moved) is not waiting on contention: it gets one fresh re-read.
 */
const PENDING_INPUT_REVALIDATION_RETRY = {
  maxRetries: 1,
  baseDelayMs: 0,
  maxDelayMs: 0,
} as const satisfies ContentionRetryOptions;

/** The retry deadline of a proven-unsent input, chosen by what refused it. */
function startPendingInputSendRetry(
  cause: Error,
  deadlockedBeforeDispatch: boolean,
): ContentionRetrySchedule {
  return startContentionRetry(
    deadlockedBeforeDispatch || cause instanceof CommandAckRejectedError
      ? PENDING_INPUT_SEND_RETRY
      : PENDING_INPUT_REVALIDATION_RETRY,
  );
}

/**
 * One row's retry chain: the deadline its first refusal chose, plus the
 * unknown-agent cap. A live chain ends only when its own schedule or cap says
 * so, however late its last attempt settles. An `exhausted` chain is kept
 * until `expiresAt`, the end of its send retry window, so a later refusal of
 * the row inside that window opens no fresh chain.
 */
interface PendingInputSendRetryState {
  targetAgentId: number;
  schedule: ContentionRetrySchedule;
  unknownAgentRetried: boolean;
  exhausted: boolean;
  expiresAt: number;
}

/**
 * Whether a refused row may be sent again. The runtime answers exactly
 * `unknown agent: <id>` when it holds no live, reserved or deferred agent for
 * the id; waiting does not change that, so each chain re-reads such a refusal
 * once, whatever deadline an earlier refusal of the row chose.
 */
async function nextPendingInputSendRetry(
  states: Map<string, PendingInputSendRetryState>,
  input: { rowId: string; targetAgentId: number; cause: Error; deadlockedBeforeDispatch: boolean },
): Promise<boolean> {
  const now = contentionRetryClock.now();
  for (const [rowId, kept] of states)
    if (kept.exhausted && kept.expiresAt <= now) states.delete(rowId);
  let state = states.get(input.rowId);
  if (state === undefined) {
    state = {
      targetAgentId: input.targetAgentId,
      schedule: startPendingInputSendRetry(input.cause, input.deadlockedBeforeDispatch),
      unknownAgentRetried: false,
      exhausted: false,
      expiresAt: now + PENDING_INPUT_SEND_RETRY.budgetMs,
    };
    states.set(input.rowId, state);
  }
  let retry: boolean;
  if (
    input.cause instanceof CommandAckRejectedError &&
    input.cause.ackError === `unknown agent: ${String(input.targetAgentId)}`
  ) {
    retry = !state.unknownAgentRetried;
    state.unknownAgentRetried = true;
  } else retry = await state.schedule.next();
  if (!retry) state.exhausted = true;
  return retry;
}

/**
 * Claim and send the unclaimed FIFO prefix. Claimed rows are skipped rather
 * than treated as a head, so one uncertain send cannot stop later input.
 */
export function dispatchPendingInputsForAgent(
  db: AppDb,
  targetAgentId: number,
  opts?: SendPendingInputsOptions,
): Promise<PendingInputSendDrainOutcome> {
  return runDirectPendingInputDrain(
    db,
    targetAgentId,
    "dispatch",
    () => dispatchPendingInputsForAgentNow(db, targetAgentId, opts),
    opts,
  );
}

/** Raised at the claim when the row became a reserved head meanwhile; nothing was claimed. */
class PendingInputReservedHeadError extends Error {}

/** Raised at the claim when the caller's signal aborted; nothing was claimed. */
class PendingInputPassAbortedError extends Error {}

/** A pass whose caller set no assess gate never reports `assess`. */
function sendDrainOutcome(outcome: PendingInputPassOutcome): PendingInputSendDrainOutcome {
  if (outcome === "assess") throw new Error("pending input pass without an assess gate");
  return outcome;
}

async function dispatchPendingInputsForAgentNow(
  db: AppDb,
  targetAgentId: number,
  opts?: PendingInputPassOptions,
): Promise<PendingInputSendDrainOutcome> {
  return sendDrainOutcome(await runPendingInputPass(db, targetAgentId, "dispatch", opts));
}

async function ensurePendingInputsDrainableNow(
  db: AppDb,
  targetAgentId: number,
  opts?: PendingInputPassOptions,
): Promise<PendingInputSendDrainOutcome> {
  return sendDrainOutcome(await runPendingInputPass(db, targetAgentId, "ensure", opts));
}

/**
 * One drain pass for one recipient. `ensure` first takes the non-send
 * verdicts from the pre-read (closed purge, dormant wake, start, drop, queue);
 * both modes then send the FIFO prefix, one pre-read + admission + fence per row.
 */
async function runPendingInputPass(
  db: AppDb,
  targetAgentId: number,
  mode: "ensure" | "dispatch",
  opts?: PendingInputPassOptions,
): Promise<PendingInputPassOutcome> {
  const outcome = await runPendingInputPassSteps(db, targetAgentId, mode, opts);
  // These leave the lane's gated rows to a spawn, a drop, another replica or
  // a later retry: none frames them in this pass.
  if (outcome === "start" || outcome === "drop" || outcome === "failed")
    releasePublicationGateKeys(currentPublicationGateKeys());
  return outcome;
}

async function runPendingInputPassSteps(
  db: AppDb,
  targetAgentId: number,
  mode: "ensure" | "dispatch",
  opts?: PendingInputPassOptions,
): Promise<PendingInputPassOutcome> {
  if (opts?.signal?.aborted) return "queue";
  const preflight = () =>
    readDrainPreflight(db, targetAgentId, {
      ...(opts?.runtimeId === undefined ? {} : { runtimeId: opts.runtimeId }),
      excludedRowIds: opts?.skipRowIds ?? [],
      fenceExemptOnly: false,
      ...(opts?.assessGate === undefined ? {} : { gate: opts.assessGate }),
      pollEpisode: opts?.endPollEpisode === true,
    });
  let first = await preflight();
  if (first && first.dormantTaskIds.length > 0) {
    const dormantTaskIds = first.dormantTaskIds;
    const retire = async (tx: AppDbOrTx) => {
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(inArray(tasks.id, dormantTaskIds))
        .orderBy(...parentFirstTaskOrder)
        .for(TASK_ROW_LOCK);
      for (const taskId of dormantTaskIds) await retireDormantTodoReminders(tx as Tx, taskId);
      return true;
    };
    const retired = opts?.authority
      ? await opts.authority.runFenced(db, retire)
      : await db.transaction(retire);
    if (!retired) return "queue";
    first = await preflight();
  }
  opts?.onSnapshot?.(first?.agent ?? null);
  if (!first) return "unavailable";
  if (first.executionPaused) return "queue";
  // A durable/live input wins over a not-yet-dispatched polling interrupt.
  // The resolver is state-fenced and deliberately leaves `dispatching` alone.
  if (opts?.signal?.aborted) return "queue";
  if (first.pollEpisodeActive) {
    await endActivePollGuardrailEpisode(db, targetAgentId, "pending_input", opts?.authority);
  }
  if (
    opts?.assessGate !== undefined &&
    first.gate !== null &&
    assessGateTrips(first.gate, opts.assessGate.staticResume)
  ) {
    return "assess";
  }
  if (mode === "ensure") {
    const verdict = await ensureVerdict(db, targetAgentId, first, opts);
    if (verdict !== "send") return verdict;
  }
  return sendPendingInputPrefix(db, targetAgentId, first, opts);
}

/**
 * Dormancy belongs to the task transition, so it wins before the agent-only
 * capability decision and cannot accidentally take the generic start path.
 */
async function ensureVerdict(
  db: AppDb,
  targetAgentId: number,
  pre: DrainPreflight,
  opts: EnsurePendingInputsDrainableOptions | undefined,
): Promise<PendingInputSendDrainOutcome | "send"> {
  if (pre.rolloverActive) return "queue";
  if (pre.ownerState?.phase === "closed") {
    if (closedTaskPurgesInputs(pre.ownerState.outcome)) {
      await purgeClosedTaskPendingInputs(db, pre.agent.taskId);
    }
    // A success close still delivers the coordinator's review dream, which the
    // closure teardown waits for. Every other input to a closed owner waits
    // without an owner: no spawn, no wakeup demand.
    if (pre.ownerState.outcome !== "success" || !pre.reviewDreamUnclaimed) return "queue";
  }
  // A row may be stored on another task than the target's owner (a Result
  // validator reviewing a child). Either task being parked blocks dispatch, so
  // each parked task gets its own wake: through its oldest row of this target,
  // or rowless when the parked task is the owner and every row is foreign.
  if (pre.dormantTaskIds.length > 0) {
    let started = false;
    for (const taskId of pre.dormantTaskIds) {
      const [oldest] = await db
        .select({ id: pendingAgentInputs.id })
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.taskId, taskId),
            eq(pendingAgentInputs.targetAgentId, targetAgentId),
            isNull(pendingAgentInputs.dispatchClaimedAt),
            ne(pendingAgentInputs.kind, "incomplete_todos_nudge"),
          ),
        )
        .orderBy(asc(pendingAgentInputs.createdAt), asc(pendingAgentInputs.id))
        .limit(1);
      // Only an actual foreign input can supply rowless wake demand for the
      // owner task. The snapshot may include a reminder retired by preflight.
      const [foreign] =
        oldest || taskId !== pre.agent.taskId
          ? []
          : await db
              .select({ id: pendingAgentInputs.id })
              .from(pendingAgentInputs)
              .where(
                and(
                  ne(pendingAgentInputs.taskId, taskId),
                  eq(pendingAgentInputs.targetAgentId, targetAgentId),
                  isNull(pendingAgentInputs.dispatchClaimedAt),
                  ne(pendingAgentInputs.kind, "incomplete_todos_nudge"),
                ),
              )
              .limit(1);
      const wake = oldest
        ? await ensureAgentRunningForPendingInput(db, oldest.id, {
            redrainIfNotDormant: false,
            dispatchInBackground: true,
          })
        : foreign
          ? await wakeDormantTaskForForeignInput(db, taskId, { dispatchInBackground: true })
          : null;
      if (wake !== null && (wake.resumed || wake.wakeOwnerAgentId !== null)) started = true;
    }
    return started ? "start" : "queue";
  }
  const capability = await agentInputCapabilityForTask(db, pre.agent, pre.runtime);
  if (capability.capability === "send") return "send";
  if (capability.capability === "start") {
    if (await runtimeStartOwnsDelivery(db, pre.agent, null)) return "start";
    await ensureUnownedQueuedInput(db, pre.agent, opts);
    return "start";
  }
  if (capability.capability === "drop") {
    return (await dropPendingInputsForAgent(db, targetAgentId, opts?.runtimeId))
      ? "drop"
      : "unavailable";
  }
  return "queue";
}

/** Recheck start ownership under task/agent locks before arming a dead recipient. */
async function ensureUnownedQueuedInput(
  db: AppDb,
  snapshot: AgentOwner,
  opts: EnsurePendingInputsDrainableOptions | undefined,
): Promise<void> {
  const result = await db.transaction(async (tx) => {
    const sourceRows = await tx
      .selectDistinct({ taskId: pendingAgentInputs.taskId })
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.targetAgentId, snapshot.id));
    const sourceTaskIds = [...new Set([snapshot.taskId, ...sourceRows.map((row) => row.taskId)])];
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(inArray(tasks.id, sourceTaskIds))
      .orderBy(...parentFirstTaskOrder)
      .for(TASK_ROW_LOCK);
    const [task] = await tx
      .select()
      .from(tasks)
      .where(eq(tasks.id, snapshot.taskId))
      .for(TASK_ROW_LOCK);
    await tx
      .select({ taskId: taskStates.taskId })
      .from(taskStates)
      .where(eq(taskStates.taskId, snapshot.taskId))
      .for("update");
    const [agent] = await tx.select().from(agents).where(eq(agents.id, snapshot.id)).for("update");
    if (
      !task ||
      !agent ||
      agent.taskId !== task.id ||
      agent.executionGeneration !== snapshot.executionGeneration ||
      (await runtimeStartOwnsDelivery(tx, agent, null))
    )
      return null;
    const currentSources = await tx
      .selectDistinct({ taskId: pendingAgentInputs.taskId })
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.targetAgentId, agent.id));
    if (currentSources.some((row) => !sourceTaskIds.includes(row.taskId))) return null;
    for (const sourceTaskId of sourceTaskIds)
      if (
        await readTaskInputExecutionBlocked(tx, {
          taskId: agent.taskId,
          agentId: agent.id,
          sourceTaskId,
        })
      )
        return null;
    if (!(await hasPendingStartDemand(tx, agent.id))) return null;
    if (hasConversationRetention(task)) return { kind: "retained" as const };
    return {
      kind: "route" as const,
      route: await armSpawnForQueuedInputInTransaction(tx, { agent }),
    };
  });
  if (result?.kind === "route")
    await dispatchQueuedInputOwnerRoute(db, result.route, { dispatchInBackground: true });
  else if (result?.kind === "retained")
    await ensureQueuedInputOwner(db, {
      taskId: snapshot.taskId,
      agentId: snapshot.id,
      dispatchInBackground: true,
      ...(opts?.retainSettledConversationRevive === true
        ? { retainSettledConversationRevive: true }
        : {}),
    });
}

/**
 * Send the unclaimed FIFO prefix: per row a fresh pre-read, preparation
 * outside every lock, then `sendRuntimeCommand` with the claim admission as
 * `beforeDispatch` and the final fence at the socket write. The pass goes on
 * while the claim reports more unclaimed input.
 */
async function sendPendingInputPrefix(
  db: AppDb,
  targetAgentId: number,
  initial: DrainPreflight,
  opts: PendingInputPassOptions | undefined,
): Promise<PendingInputPassOutcome> {
  let examined = 0;
  let loadedBytes = 0;
  let sent = 0;
  let removed = 0;
  const excludedRowIds: string[] = [...(opts?.skipRowIds ?? [])];
  let heldByDreamWake = false;
  let retryableFailure = false;
  let firstPrepareFailure: Error | undefined;
  const finishDrain = (
    outcome: PendingInputSendDrainOutcome,
    bounded = false,
  ): PendingInputSendDrainOutcome => {
    opts?.onDrainProgress?.({
      sent,
      removed,
      bounded: bounded && !retryableFailure,
      excludedRowIds,
      fenceExemptOnly: heldByDreamWake,
    });
    if (firstPrepareFailure !== undefined && opts?.throwOnDirectFailure) {
      throw firstPrepareFailure;
    }
    return outcome;
  };
  // Include claimed rows: the non-empty path owns stale-claim recovery too.
  // A later enqueue re-arms its recipient, so an empty snapshot loses no demand.
  if (!initial.hasRows) return "empty";
  const retrySchedules = new Map<string, PendingInputSendRetryState>();
  // Set at the first row a dream wake holds. From then on only rows the fence
  // can admit are selected, so a held backlog never hides them or spends the
  // examination budget.
  let heldByMemoryMaterialization = false;
  let staleClaimsRearmed = false;
  // An owner's pass that meets an earlier row reserved by another owner before
  // reaching its own row parks in the lane instead of settling its caller.
  let ownRowReached = opts?.ownedRowId === undefined;
  const yieldAtReservedRow = (rowId: string): PendingInputSendDrainOutcome => {
    if (!ownRowReached) throw new DrainYieldToReservedRowError(rowId);
    noteReservedHeadYield(targetAgentId, db);
    return finishDrain(sent > 0 ? "sent" : "queue");
  };
  const unsentOutcome = (fallback: PendingInputSendDrainOutcome): PendingInputSendDrainOutcome =>
    sent > 0 ? "sent" : heldByDreamWake || heldByMemoryMaterialization ? "queue" : fallback;
  let next: DrainPreflight | null | undefined = initial;
  while (
    sent < PENDING_INPUT_FLUSH_BATCH_ROWS &&
    examined < PENDING_INPUT_FLUSH_MAX_EXAMINED &&
    loadedBytes < PENDING_INPUT_FLUSH_MAX_BYTES
  ) {
    if (opts?.signal?.aborted) return finishDrain(sent > 0 ? "sent" : "queue");
    let pre: DrainPreflight | null | undefined = next;
    next = undefined;
    if (pre === undefined) {
      pre = await readDrainPreflight(db, targetAgentId, {
        ...(opts?.runtimeId === undefined ? {} : { runtimeId: opts.runtimeId }),
        excludedRowIds,
        fenceExemptOnly: heldByDreamWake,
      });
      opts?.onSnapshot?.(pre?.agent ?? null);
    }
    if (pre?.executionPaused) return finishDrain(sent > 0 ? "sent" : "queue");
    const snapshot = pre ? resolveSendSnapshot(pre, opts) : null;
    if (!pre || !snapshot) return finishDrain(sent > 0 ? "sent" : "unavailable");
    const spawnIncarnationId = snapshot.agent.turnIncarnationId;
    if (spawnIncarnationId === null) return finishDrain(sent > 0 ? "sent" : "unavailable");
    const capability = await agentInputCapabilityForTask(db, snapshot.agent, snapshot.runtime);
    if (capability.capability !== "send") {
      return finishDrain(sent > 0 ? "sent" : capability.capability);
    }
    // A pid-null row claims no input while its start is owned or ACK-accepted:
    // the process acts on input only after AgentSpawned commits its row.
    if (
      snapshot.agent.pid === null &&
      (hasAcceptedSpawnReservation(snapshot.agent, snapshot.runtime) ||
        (await runtimeStartOwnsDelivery(db, snapshot.agent, null)))
    ) {
      return finishDrain(sent > 0 ? "sent" : "queue");
    }
    const row = pre.head;
    if (!row) {
      // Claims of a replaced incarnation hide nothing from the head query;
      // re-arm them once and look again.
      if (pre.staleClaims && !staleClaimsRearmed) {
        if (opts?.signal?.aborted) return finishDrain(sent > 0 ? "sent" : "queue");
        staleClaimsRearmed = true;
        try {
          await rearmStaleClaimsForSnapshot(db, snapshot);
        } catch (error) {
          if (error instanceof SessionSupersededError)
            return finishDrain(sent > 0 ? "sent" : "unavailable");
          throw error;
        }
        continue;
      }
      return finishDrain(unsentOutcome(firstPrepareFailure === undefined ? "empty" : "failed"));
    }
    // A FIFO head its producer reserved is sent by that producer's own pass.
    if (isReservedForAnotherOwner(targetAgentId, row.id, opts?.ownedRowId)) {
      return yieldAtReservedRow(row.id);
    }
    if (opts?.signal?.aborted) return finishDrain(sent > 0 ? "sent" : "queue");
    if (runtimeSocketOnAnotherReplica(snapshot.runtime.id)) {
      await handOffToOwnerReplica(db, snapshot.runtime.id, row);
      return finishDrain(sent > 0 ? "sent" : "queue");
    }
    if (row.id === opts?.ownedRowId) ownRowReached = true;
    if (row.id === opts?.reservedRowCheck?.rowId) opts.reservedRowCheck.check(row);
    if (
      pre.dreamWakeActive &&
      (await dreamWakeBlocksDelivery(db, snapshot.agent.taskId, targetAgentId, row))
    ) {
      // An exempt-shaped row can still be held (a settlement notice under a
      // fork capture); exempt rows are few, so it counts as examined.
      if (heldByDreamWake) examined += 1;
      heldByDreamWake = true;
      excludedRowIds.push(row.id);
      continue;
    }
    if (!(await decisionRuntimeInputReady(db, row, undefined, { id: pre.firstStartInbox }))) {
      excludedRowIds.push(row.id);
      examined += 1;
      continue;
    }
    if (
      row.materialization &&
      !(await ensureMemoryConflictMaterialized(
        db,
        row.id,
        targetAgentId,
        spawnIncarnationId,
        snapshot.agent.executionGeneration,
      ))
    ) {
      heldByMemoryMaterialization = true;
      examined += 1;
      excludedRowIds.push(row.id);
      continue;
    }
    const bytes = pendingAgentInputPayloadBytes(row.payload);
    if (loadedBytes + bytes > PENDING_INPUT_FLUSH_MAX_BYTES) {
      return finishDrain(sent > 0 ? "sent" : "failed", true);
    }
    examined += 1;

    const approvalState = await planApprovalDeliveryState(db, row);
    if (approvalState !== "ready") {
      if (approvalState === "stale") {
        if (removed >= PENDING_INPUT_FLUSH_MAX_REMOVED)
          return finishDrain(sent > 0 ? "sent" : "empty", true);
        if (
          await terminallyRemoveStalePendingInput(
            db,
            row,
            snapshot,
            async (writer) => (await planApprovalDeliveryState(writer, row)) === "stale",
          )
        ) {
          removed++;
          examined--;
          continue;
        }
      }
      excludedRowIds.push(row.id);
      continue;
    }

    let payload: string;
    let unavailableNote: string | undefined;
    let staleBlockerIds: string[] | undefined;
    try {
      ({
        payload,
        unavailableUploadsNote: unavailableNote,
        staleBlockerIds,
      } = await preparePendingInputForSend(db, row, snapshot, pre.headTrigger));
    } catch (error) {
      if (!(error instanceof StalePendingInputSourceError)) {
        console.warn(`[delivery] prepare pending input ${row.id}:`, error);
      }
      excludedRowIds.push(row.id);
      if (
        (error instanceof FrozenDocumentManifestRefusalError ||
          error instanceof StalePendingInputSourceError) &&
        removed >= PENDING_INPUT_FLUSH_MAX_REMOVED
      ) {
        excludedRowIds.pop();
        return finishDrain(sent > 0 ? "sent" : "empty", true);
      }
      if (error instanceof FrozenDocumentManifestRefusalError) {
        try {
          if (await terminallyRemoveRefusedPendingInput(db, row, snapshot, error)) {
            removed++;
            examined--;
            excludedRowIds.pop();
          }
          firstPrepareFailure ??= error;
        } catch (settlementError) {
          retryableFailure = true;
          if (settlementError instanceof TaskTerminalLeaseBusyError) throw settlementError;
          console.warn(`[delivery] settle refused pending input ${row.id}:`, settlementError);
          firstPrepareFailure ??=
            settlementError instanceof Error ? settlementError : new Error(String(settlementError));
        }
      } else if (error instanceof StalePendingInputSourceError) {
        try {
          if (
            await terminallyRemoveStalePendingInput(
              db,
              row,
              snapshot,
              error instanceof PhaseDeniedReminderError
                ? (writer) => reminderPhaseDenied(writer, row)
                : error instanceof StaleMergeConflictNoticeError
                  ? (writer) => isMergeConflictNoticeStale(writer, row)
                  : undefined,
            )
          ) {
            removed++;
            examined--;
            excludedRowIds.pop();
          }
        } catch (settlementError) {
          retryableFailure = true;
          console.warn(`[delivery] settle stale pending input ${row.id}:`, settlementError);
          firstPrepareFailure ??=
            settlementError instanceof Error ? settlementError : new Error(String(settlementError));
        }
      } else {
        retryableFailure = true;
        firstPrepareFailure ??= error instanceof Error ? error : new Error(String(error));
      }
      continue;
    }
    // A Result pass's validator reviews the attempt's commit in its own
    // worktree: detach it there before the assignment is claimed.
    let review: PendingReviewCheckout | null;
    try {
      review = await pendingInputReviewCheckout(db, row);
      if (review !== null) {
        const gate = await checkoutReviewHead(db, snapshot, spawnIncarnationId, review);
        if (gate !== "ready") {
          excludedRowIds.push(row.id);
          if (gate === "settled") {
            removed++;
            if (removed >= PENDING_INPUT_FLUSH_MAX_REMOVED)
              return finishDrain(sent > 0 ? "sent" : "empty", true);
          } else if (gate === "retry") retryableFailure = true;
          continue;
        }
      }
    } catch (error) {
      console.warn(`[delivery] review checkout for pending input ${row.id}:`, error);
      excludedRowIds.push(row.id);
      retryableFailure = true;
      firstPrepareFailure ??= error instanceof Error ? error : new Error(String(error));
      continue;
    }
    loadedBytes += bytes;
    const deliveryAttemptId = crypto.randomUUID();
    const command = sendInputCommand(
      String(snapshot.agent.id),
      payload,
      row.triggeringEventId,
      {
        expectedExecutionGeneration: snapshot.agent.executionGeneration,
        expectedSpawnIncarnationId: spawnIncarnationId,
      },
      deliveryAttemptId,
      review?.sha,
    );
    await opts?.onCommandBuilt?.(row);
    if (opts?.signal?.aborted) return finishDrain(sent > 0 ? "sent" : "queue");

    const deliveryState: PendingInputDeliveryState = {
      entered: false,
      claimCommitted: false,
      claim: null,
      more: true,
      deadlockedBeforeDispatch: false,
    };
    // Resolved by the final fence once the frame is on the socket.
    let markFramed!: () => void;
    const framed = new Promise<"framed">((resolve) => {
      markFramed = () => {
        resolve("framed");
      };
    });
    const callerFence =
      opts?.dispatchFenceRowId === undefined || opts.dispatchFenceRowId === row.id
        ? opts?.dispatchFence
        : undefined;
    const witness: PendingInputClaimWitness = {
      id: row.id,
      fingerprint: pendingInputFingerprint(row),
      agentId: snapshot.agent.id,
      taskId: snapshot.agent.taskId,
      runtimeId: snapshot.runtime.id,
      executionGeneration: snapshot.agent.executionGeneration,
      spawnIncarnationId,
      deliveryAttemptId,
      excludedRowIds: [...excludedRowIds],
      fenceExemptOnly: heldByDreamWake,
      rearm: pre.staleClaims,
      plainAssignment: pre.plainAssignment,
      ...(opts?.assessGate === undefined ? {} : { assessGate: opts.assessGate }),
      ...(unavailableNote === undefined ? {} : { unavailableUploadsNote: unavailableNote }),
      ...(staleBlockerIds === undefined ? {} : { staleBlockerIds }),
    };
    const beforeDispatch: BeforeRuntimeDispatch = async () => {
      if (isReservedForAnotherOwner(targetAgentId, row.id, opts?.ownedRowId))
        throw new PendingInputReservedHeadError(`Pending input ${row.id} is reserved`);
      // Nothing is claimed yet; an aborted caller leaves the row unclaimed.
      if (opts?.signal?.aborted)
        throw new PendingInputPassAbortedError(`Pending input ${row.id} pass aborted`);
      const admitted = await admitPendingInputClaim(db, snapshot.authority, witness, row);
      deliveryState.claim = admitted.claim;
      deliveryState.more = admitted.more;
      deliveryState.claimCommitted = true;
      try {
        await opts?.onClaimCommitted?.(deliveryState.claim);
      } catch (error) {
        throw provenUnsentDispatchError(
          asError(error),
          "Pending input claim hook failed before dispatch",
        );
      }
    };
    const finalDispatchFence: PendingInputDispatchFence = async (dispatch) => {
      const claim = deliveryState.claim;
      if (!deliveryState.claimCommitted || claim === null) {
        throw new PendingInputPreDispatchStaleError("Pending input claim did not commit");
      }
      const dispatchProgress = { started: false };
      try {
        await pendingInputFinalDispatchFence(
          db,
          snapshot.authority,
          witness,
          claim,
          () => {
            if (dispatchProgress.started) throw new Error("Duplicate input dispatch");
            deliveryState.entered = true;
            dispatchProgress.started = true;
            dispatch();
          },
          callerFence,
          review,
        );
        if (dispatchProgress.started) {
          markFramed();
          noteFrameWritten(row);
        }
      } catch (error) {
        // Any failure before callback entry proves this claimed input never
        // reached the socket. Retaining the claim would strand the row: claimed
        // current-incarnation rows are never selected again. A deadlock or lock
        // timeout (runFenced's authority gate sets a 2s lock_timeout) retries
        // under the contention deadline.
        if (dispatchProgress.started) throw error;
        const code = describeDbError(error)?.code;
        if (code === "40P01" || code === "55P03") {
          deliveryState.deadlockedBeforeDispatch = true;
          throw new CommandNotDispatchedError("Pending input dispatch fence deadlocked", {
            cause: error,
          });
        }
        throw provenUnsentDispatchError(
          asError(error),
          "Pending input dispatch fence failed before dispatch",
        );
      }
    };
    const settlement = settlePendingInputSend(db, {
      send: () =>
        sendRuntimeCommand(
          snapshot.runtime.id,
          command,
          undefined,
          snapshot.authority,
          undefined,
          beforeDispatch,
          finalDispatchFence,
        ),
      row,
      deliveryAttemptId,
      spawnIncarnationId,
      snapshot,
      state: deliveryState,
    });
    const step = await Promise.race([framed, settlement]);
    const sentRow = { rowId: row.id, executionGeneration: snapshot.agent.executionGeneration };
    if (step === "framed" || step.kind === "sent") {
      // The claim committed and the frame is on the socket: the pass moves on
      // to the input behind it. No caller waits for a framed ACK: it settles
      // against the row's claim in background work.
      if (step === "framed")
        runInBackground(`pending-input ack ${row.id}`, () =>
          settleFramedPendingInputSend(
            withoutSchedulerAdmission(db),
            targetAgentId,
            sentRow,
            settlement,
            opts?.runtimeId,
          ),
        );
      // A refusal can clear the claim while the pass runs on; resending the
      // row belongs to that settlement's retry chain, never to this pass.
      excludedRowIds.push(row.id);
      sent += 1;
      if (!deliveryState.more) break;
      continue;
    }
    if (step.kind === "reserved") return yieldAtReservedRow(row.id);
    if (step.kind === "aborted") return finishDrain(sent > 0 ? "sent" : "queue");
    // The head moved under the admission's locks: re-read and re-prepare.
    if (step.kind === "moved") {
      loadedBytes -= bytes;
      continue;
    }
    if (step.kind === "assess") return "assess";
    const { cause } = step;
    if (isAgentDataRemovalPendingError(cause)) return finishDrain(sent > 0 ? "sent" : "queue");
    retryableFailure = true;
    // The socket moved to another replica after the check above, before the claim.
    if (cause instanceof RuntimeSocketOnAnotherReplicaError && !deliveryState.claimCommitted) {
      await handOffToOwnerReplica(db, snapshot.runtime.id, row);
      return finishDrain(sent > 0 ? "sent" : "queue");
    }
    if (step.disposition !== "clear_and_retry") {
      if (opts?.throwOnDirectFailure) throw firstPrepareFailure ?? cause;
      // No caller sees this failure: an ambiguous send settles its producer here.
      if (step.disposition === "leave_claim") await settleProducerAfterFailedSend(db, sentRow);
      return finishDrain(sent > 0 ? "sent" : "failed");
    }
    if (opts?.throwOnDirectFailure && !step.deadlockedBeforeDispatch)
      throw firstPrepareFailure ?? cause;
    if (
      !(await nextPendingInputSendRetry(retrySchedules, {
        rowId: row.id,
        targetAgentId,
        cause,
        deadlockedBeforeDispatch: step.deadlockedBeforeDispatch,
      }))
    ) {
      if (opts?.throwOnDirectFailure) throw firstPrepareFailure ?? cause;
      return finishDrain(sent > 0 ? "sent" : "failed");
    }
    // The retry sends the same row again: it is not new input for the pass's
    // byte and examination caps, which must not end it before its deadline.
    loadedBytes -= bytes;
    examined -= 1;
  }
  return finishDrain(
    unsentOutcome("failed"),
    sent >= PENDING_INPUT_FLUSH_BATCH_ROWS ||
      examined >= PENDING_INPUT_FLUSH_MAX_EXAMINED ||
      loadedBytes >= PENDING_INPUT_FLUSH_MAX_BYTES,
  );
}

/**
 * Detach the validator's worktree at the reviewed commit. `held`: the agent is
 * not live yet (its idle transition drains the row again); `settled`: the
 * checkout cannot happen and the pass errored; `retry`: a transient failure.
 */
async function checkoutReviewHead(
  db: AppDb,
  snapshot: PendingInputSendSnapshot,
  spawnIncarnationId: string,
  review: PendingReviewCheckout,
): Promise<"ready" | "held" | "settled" | "retry"> {
  if (snapshot.agent.pid === null) return "held";
  try {
    const ack = await sendRuntimeCommand(
      snapshot.runtime.id,
      checkoutReviewHeadCommand(String(snapshot.agent.id), review.sha, {
        expectedExecutionGeneration: snapshot.agent.executionGeneration,
        expectedSpawnIncarnationId: spawnIncarnationId,
      }),
      REVIEW_CHECKOUT_ACK_TIMEOUT_MS,
      snapshot.authority,
    );
    const head = checkoutReviewHeadResultSchema.safeParse(ack.result);
    if (head.success && head.data.headSha.toLowerCase() === review.sha) return "ready";
    console.warn(
      `[delivery] review checkout ack for ${review.validationId} did not name ${review.sha}`,
    );
    return "retry";
  } catch (error) {
    if (
      error instanceof CommandAckRejectedError &&
      error.ackError.startsWith(REVIEW_CHECKOUT_FAILED_PREFIX)
    ) {
      await failReviewCheckout(db, review, "review_checkout_failed", error.ackError);
      return "settled";
    }
    console.warn(`[delivery] review checkout for ${review.validationId}:`, error);
    return "retry";
  }
}

interface PendingInputDeliveryState {
  entered: boolean;
  claimCommitted: boolean;
  claim: PendingInputDispatchClaim | null;
  more: boolean;
  deadlockedBeforeDispatch: boolean;
}

type PendingInputSendStep =
  | { kind: "sent" }
  | { kind: "reserved" }
  | { kind: "aborted" }
  | { kind: "moved" }
  | { kind: "assess" }
  | {
      kind: "failed";
      cause: Error;
      disposition: PendingInputDispatchErrorDisposition;
      deadlockedBeforeDispatch: boolean;
    };

/**
 * One SendInput to its terminal outcome: the ACK, or the refusal that proves
 * the frame never left. A proven non-dispatch clears exactly this attempt's
 * claim; an ambiguous one keeps it. The accepted row's follow-ups run here.
 */
async function settlePendingInputSend(
  admittedDb: AppDb,
  input: {
    send: () => Promise<CommandAckMessage>;
    row: PendingInputRow;
    deliveryAttemptId: string;
    spawnIncarnationId: string;
    snapshot: PendingInputSendSnapshot;
    state: PendingInputDeliveryState;
  },
): Promise<PendingInputSendStep> {
  // The frame keeps its admission fences; its eventual ACK belongs to the
  // durable claim, not to the scheduler pass that wrote it.
  const db = withoutSchedulerAdmission(admittedDb);
  const { row, deliveryAttemptId, spawnIncarnationId, snapshot, state } = input;
  try {
    await input.send();
    if (!state.claimCommitted || !state.claim) {
      throw new CommandNotDispatchedError("Pending input transport skipped beforeDispatch");
    }
  } catch (error) {
    if (!state.claimCommitted) {
      if (error instanceof PendingInputReservedHeadError) return { kind: "reserved" };
      if (error instanceof PendingInputPassAbortedError) return { kind: "aborted" };
      if (error instanceof PendingInputHeadMovedError) return { kind: "moved" };
      if (error instanceof PendingInputAssessGateError) return { kind: "assess" };
    }
    const cause = error instanceof Error ? error : new Error(String(error));
    if (!state.claimCommitted) {
      const [claimed] = await db
        .select()
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.id, row.id),
            eq(pendingAgentInputs.deliveryAttemptId, deliveryAttemptId),
            eq(pendingAgentInputs.sentSpawnIncarnationId, spawnIncarnationId),
          ),
        )
        .limit(1);
      if (claimed?.dispatchClaimedAt) {
        state.claimCommitted = true;
        state.claim = {
          id: row.id,
          deliveryAttemptId,
          sentSpawnIncarnationId: spawnIncarnationId,
          row: claimed,
        };
      }
    }
    const disposition =
      transportGuard(row) && state.entered && !(cause instanceof CommandAckRejectedError)
        ? "leave_claim"
        : classifyPendingInputDispatchError(cause, state.claimCommitted);
    if (disposition === "clear_and_retry" && state.claimCommitted && state.claim) {
      await clearClaim(db, state.claim, true);
    }
    return {
      kind: "failed",
      cause,
      disposition,
      deadlockedBeforeDispatch: state.deadlockedBeforeDispatch,
    };
  }
  const accepted = state.claim;
  if (decisionRuntimeInputNeedsAcceptance(accepted.row)) {
    await db.transaction((tx) => acceptDecisionRuntimeInput(tx, accepted.row));
  }

  await armPendingInputInterruptAfterInput(
    db,
    accepted.row,
    snapshot.runtime.id,
    snapshot.agent.state === "working"
      ? {
          executionGeneration: snapshot.agent.executionGeneration,
          spawnIncarnationId,
          turnEpoch: snapshot.agent.turnEpoch,
        }
      : null,
  );
  return { kind: "sent" };
}

/** Retry deadlines of rows whose framed attempt the runtime refused. */
const framedRefusalRetries = new Map<string, PendingInputSendRetryState>();

/**
 * The agent's rows whose framed refusal chain has no retry left. A pass only
 * those chains requested skips them, so one row's retry cannot resend another
 * row the runtime already refused for good; any other demand sends them.
 */
function exhaustedFramedRefusalRowIds(targetAgentId: number): string[] {
  const now = contentionRetryClock.now();
  return [...framedRefusalRetries]
    .filter(
      ([, state]) =>
        state.targetAgentId === targetAgentId && state.exhausted && state.expiresAt > now,
    )
    .map(([rowId]) => rowId);
}

/**
 * The ACK of a frame the pass already moved past, settled against the row's
 * claim (`settlePendingInputSend`). Input behind the claim is the pass's own:
 * it continued to it. A failed send runs its producer's follow-up
 * (`settleProducerAfterFailedSend`); a refused frame had its claim cleared and
 * gets one more pass for each retry its chain allows.
 */
async function settleFramedPendingInputSend(
  db: AppDb,
  targetAgentId: number,
  sent: { rowId: string; executionGeneration: number },
  settlement: Promise<PendingInputSendStep>,
  runtimeId: string | undefined,
): Promise<void> {
  const { rowId } = sent;
  const step = await settlement;
  if (step.kind === "failed") await settleProducerAfterFailedSend(db, sent);
  const refused = step.kind === "failed" && step.disposition === "clear_and_retry";
  if (!refused) {
    framedRefusalRetries.delete(rowId);
    return;
  }
  if (
    !(await nextPendingInputSendRetry(framedRefusalRetries, {
      rowId,
      targetAgentId,
      cause: step.cause,
      deadlockedBeforeDispatch: step.deadlockedBeforeDispatch,
    }))
  )
    return;
  await requestPendingInputDrain(db, targetAgentId, {
    kind: "dispatch",
    refusalRetry: true,
    ...(runtimeId === undefined ? {} : { runtimeId }),
  });
}

async function dropPendingInputsForAgent(
  db: AppDb,
  targetAgentId: number,
  runtimeId?: string,
): Promise<boolean> {
  let uncollected: ((db: AppDb) => Promise<void>)[] = [];
  const dropped = await withTaskTerminalLeaseRetry(db, () =>
    db.transaction(async (tx) => {
      uncollected = [];
      const emitted = new EmittedSystemInputs();
      const [snapshot] = await tx
        .select({ taskId: agents.taskId })
        .from(agents)
        .where(eq(agents.id, targetAgentId))
        .limit(1);
      if (!snapshot) return false;
      const [replacementAssignment] = await tx
        .select({ id: pendingAgentInputs.id })
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.targetAgentId, targetAgentId),
            like(pendingAgentInputs.notificationId, "first-start-assignment:%"),
          ),
        )
        .limit(1);
      const replacementParentLocks = replacementAssignment
        ? await lockReplacementStartFailureParentRows(tx, snapshot.taskId)
        : undefined;
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, snapshot.taskId))
        .for(TASK_ROW_LOCK);
      await tx
        .select({ taskId: taskStates.taskId })
        .from(taskStates)
        .where(eq(taskStates.taskId, snapshot.taskId))
        .for("update");
      const [current] = await tx
        .select({ agent: agents, runtime: runtimes })
        .from(agents)
        .leftJoin(runtimes, eq(runtimes.id, agents.runtimeId))
        .where(eq(agents.id, targetAgentId))
        .for("update", { of: agents })
        .limit(1);
      if (
        !current ||
        (runtimeId !== undefined && current.agent.runtimeId !== runtimeId) ||
        agentInputCapability(current.agent, current.runtime).capability !== "drop"
      ) {
        return false;
      }
      const rows = await tx
        .select({
          id: pendingAgentInputs.id,
          deliveryAttemptId: pendingAgentInputs.deliveryAttemptId,
          sentSpawnIncarnationId: pendingAgentInputs.sentSpawnIncarnationId,
        })
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, targetAgentId))
        .orderBy(asc(pendingAgentInputs.createdAt), asc(pendingAgentInputs.id))
        .for("update");

      for (const row of rows) {
        const replacementFailure = row.id === replacementAssignment?.id;
        if (replacementFailure && current.agent.turnIncarnationId === null) {
          throw new Error("replacement assignment drop requires a spawn incarnation");
        }
        await terminallyRemovePendingInput(tx, {
          identity: pendingInputTerminalRemovalIdentity(row),
          reason: "dropped",
          cause: droppedInputCause(current.agent),
          ...(replacementFailure && current.agent.turnIncarnationId !== null
            ? {
                replacementFailure: {
                  executionGeneration: current.agent.executionGeneration,
                  spawnIncarnationId: current.agent.turnIncarnationId,
                  error: "agent stopped accepting input before its replacement assignment began",
                  commandId: `pending-input-drop:${row.id}`,
                  parentLocks: replacementParentLocks,
                  emitted,
                },
              }
            : {}),
        });
      }
      if (emitted.size > 0) {
        collectDeliveryPublication(
          tx,
          `delivery:dropped-inputs:${String(targetAgentId)}`,
          (root, publicationAuthority) => emitted.publish(root, publicationAuthority),
          uncollected,
        );
      }
      return true;
    }),
  );
  for (const publish of uncollected) await publish(db);
  return dropped;
}

/**
 * Run the close-time purge for a cancelled task. It cannot reopen, so rows
 * inserted after closure, and rows a closing path left behind, can never be
 * delivered and would otherwise be revisited by every runtime pass.
 */
async function purgeClosedTaskPendingInputs(db: AppDb, taskId: string): Promise<void> {
  let uncollected: ((db: AppDb) => Promise<void>)[] = [];
  await db.transaction(async (tx) => {
    uncollected = [];
    const emitted = new EmittedSystemInputs();
    const parentLocks = await lockReplacementStartFailureParentRows(tx, taskId);
    await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, taskId)).for(TASK_ROW_LOCK);
    const [state] = await tx
      .select({ phase: taskStates.phase, outcome: taskStates.outcome })
      .from(taskStates)
      .where(eq(taskStates.taskId, taskId))
      .for("update")
      .limit(1);
    if (state?.phase !== "closed" || !closedTaskPurgesInputs(state.outcome)) return;

    await terminallyRemovePendingInputsForTask(tx, {
      taskId,
      reason: "task_terminal",
      commandIdPrefix: `closed-task-purge:${taskId}`,
      parentLocks,
      emitted,
    });
    if (emitted.size > 0) {
      collectDeliveryPublication(
        tx,
        `delivery:closed-task-purge:${taskId}`,
        (root, publicationAuthority) => emitted.publish(root, publicationAuthority),
        uncollected,
      );
    }
  });
  for (const publish of uncollected) await publish(db);
}

/** Only a cancelled close purges; completed and failed tasks keep inputs for a reopen. */
function closedTaskPurgesInputs(outcome: string | null): boolean {
  return outcome === "abandoned";
}

/**
 * Recheck a durable queue after an insert, lifecycle transition, or reconnect.
 * Dormancy belongs to the task transition, so it wins before the agent-only
 * capability decision and cannot accidentally take the generic start path.
 */
export function ensurePendingInputsDrainable(
  db: AppDb,
  targetAgentId: number,
  opts?: EnsurePendingInputsDrainableOptions,
): Promise<PendingInputSendDrainOutcome> {
  return runDirectPendingInputDrain(
    db,
    targetAgentId,
    "ensure",
    () => ensurePendingInputsDrainableNow(db, targetAgentId, opts),
    opts,
  );
}

/**
 * Run a direct pass in the agent's lane: after the running pass and earlier
 * direct requests, with the caller's exact options and outcome. Inside another
 * pass it becomes a background request and reports `queue`. The outcome is
 * known at the pass's last frame or terminal non-send outcome; no caller waits
 * for an ACK.
 */
function runDirectPendingInputDrain<T extends PendingInputPassOutcome>(
  db: AppDb,
  targetAgentId: number,
  kind: "ensure" | "dispatch",
  run: () => Promise<T>,
  opts: EnsurePendingInputsDrainableOptions | undefined,
): Promise<T> {
  return runDirectDrain<T>(targetAgentId, run, {
    ...(opts?.ownedRowId === undefined ? {} : { ownedRowId: opts.ownedRowId }),
    background: {
      db,
      kind,
      retainSettledConversationRevive: opts?.retainSettledConversationRevive === true,
      ...(opts?.runtimeId === undefined ? {} : { runtimeId: opts.runtimeId }),
    },
    runner: runBackgroundPendingInputDrain,
    fallback: "queue" as T,
  });
}

/**
 * One background pass. A coalesced pass runs after other passes already
 * drained the lane, so it first looks for one unclaimed row and stops when
 * there is none.
 */
const runBackgroundPendingInputDrain: BackgroundDrainRunner = async (
  agentId,
  request,
  coalesced,
) => {
  const db = coalesced ? withoutSchedulerAdmission(request.db) : request.db;
  if (coalesced) {
    if (!(await hasPendingStartDemand(db, agentId))) return "empty";
  }
  const opts = {
    ...(request.runtimeId === undefined ? {} : { runtimeId: request.runtimeId }),
    ...(request.retainSettledConversationRevive ? { retainSettledConversationRevive: true } : {}),
    ...(request.refusalRetry ? { skipRowIds: exhaustedFramedRefusalRowIds(agentId) } : {}),
  };
  return request.kind === "ensure"
    ? ensurePendingInputsDrainableNow(db, agentId, opts)
    : dispatchPendingInputsForAgentNow(db, agentId, opts);
};
registerBackgroundDrainRunner(runBackgroundPendingInputDrain);

/**
 * Ask the agent's lane for a background pass, for producers that ignore the
 * outcome. An idle lane starts the pass now (the promise settles with it); a
 * busy lane coalesces the request into one later pass and reports `queue`.
 */
export function requestPendingInputDrain(
  db: AppDb,
  targetAgentId: number,
  opts: {
    kind: "ensure" | "dispatch";
    retainSettledConversationRevive?: boolean;
    runtimeId?: string;
    refusalRetry?: true;
  },
): Promise<PendingInputSendDrainOutcome> {
  return requestBackgroundDrain(
    targetAgentId,
    {
      db,
      kind: opts.kind,
      retainSettledConversationRevive: opts.retainSettledConversationRevive === true,
      ...(opts.runtimeId === undefined ? {} : { runtimeId: opts.runtimeId }),
      ...(opts.refusalRetry === undefined ? {} : { refusalRetry: opts.refusalRetry }),
    },
    runBackgroundPendingInputDrain,
  ) as Promise<PendingInputSendDrainOutcome>;
}

/** Fan out a resumed task's inert rows to their individual lifecycle owners. */
export async function ensurePendingInputsDrainableForTask(
  db: AppDb,
  taskId: string,
): Promise<void> {
  const targets = await db
    .selectDistinct({ agentId: pendingAgentInputs.targetAgentId })
    .from(pendingAgentInputs)
    .where(eq(pendingAgentInputs.taskId, taskId));
  for (const target of targets) {
    if (!deferPendingInputDrain(target.agentId) && "$client" in db) {
      await requestPendingInputDrain(db, target.agentId, { kind: "ensure" });
    }
  }
}

/** Remaining eligible demand after observed direct progress; never admission authority. */
export async function pendingInputDrainFollowup(
  db: AppDb,
  agentId: number,
  progress: PendingInputDrainProgress | undefined,
): Promise<RuntimeStageResult> {
  if (!progress || progress.sent + progress.removed === 0) return { more: false, nextDueAt: null };
  const [remaining] = await db
    .select({ id: pendingAgentInputs.id })
    .from(pendingAgentInputs)
    .innerJoin(agents, eq(agents.id, pendingAgentInputs.targetAgentId))
    .where(
      and(
        eq(pendingAgentInputs.targetAgentId, agentId),
        isNull(pendingAgentInputs.dispatchClaimedAt),
        sql`NOT ${waitOnlyRecipientSql()}`,
        progress.excludedRowIds.length
          ? notInArray(pendingAgentInputs.id, [...progress.excludedRowIds])
          : undefined,
        progress.fenceExemptOnly
          ? sql`(${pendingAgentInputs.kind} = 'memory_review' OR ${pendingAgentInputs.notificationId} LIKE 'validation-round:%:settlement')`
          : undefined,
        sql`(${agents.dreamingRequestedAt} IS NULL OR ${pendingAgentInputs.kind} IN (${dreamInputKindsSql()}))`,
      ),
    )
    .limit(1);
  const more = remaining !== undefined;
  return { more, ...(more && progress.bounded ? { continuation: true } : {}), nextDueAt: null };
}

/** Drain only recipients pinned to this runtime, including foreign-task inputs. */
export async function drainPendingInputsForRuntime(
  db: AppDb,
  runtimeId: string,
  opts: EnsurePendingInputsDrainableOptions & { handledRecipients?: Set<number> } = {},
): Promise<RuntimeStageResult> {
  let cursor = 0;
  let more = false;
  let continuation = false;
  let nextDueAt: Date | null = null;
  for (;;) {
    const targets = await db
      .selectDistinct({ agentId: agents.id })
      .from(pendingAgentInputs)
      .innerJoin(agents, eq(agents.id, pendingAgentInputs.targetAgentId))
      .where(
        and(
          eq(agents.runtimeId, runtimeId),
          sql`NOT ${waitOnlyRecipientSql()}`,
          opts.handledRecipients?.size
            ? notInArray(agents.id, [...opts.handledRecipients])
            : undefined,
          gt(agents.id, cursor),
          startDemandRowSql(),
        ),
      )
      .orderBy(asc(agents.id))
      .limit(500);
    if (!targets.length) break;
    for (const target of targets) {
      try {
        opts.handledRecipients?.add(target.agentId);
        let progress: PendingInputDrainProgress | undefined;
        await ensurePendingInputsDrainable(db, target.agentId, {
          ...opts,
          runtimeId,
          onDrainProgress: (observed) => {
            progress = observed;
          },
        });
        const followup = await pendingInputDrainFollowup(db, target.agentId, progress);
        more ||= followup.more;
        continuation ||= followup.continuation === true;
      } catch (error) {
        if (error instanceof TaskTerminalLeaseBusyError) {
          nextDueAt ??= new Date(Date.now() + 250);
          continue;
        }
        console.warn(`[delivery] runtime drain agent ${String(target.agentId)}:`, error);
      }
    }
    cursor = targets.at(-1)?.agentId ?? cursor;
  }
  return { more, ...(continuation ? { continuation: true } : {}), nextDueAt };
}

async function childInputIsCurrent(
  db: AppDbOrTx,
  input: {
    kind?: string;
    taskId: string;
    sourceChildTaskId?: string | null;
    refId?: string | null;
    notificationId?: string | null;
  },
  options: { lockChild?: boolean } = {},
): Promise<boolean> {
  if (input.kind === "child_status_notice") return childStatusInputIsCurrent(db, input, options);
  if (input.kind === "goal_replacement_notice")
    return goalReplacementInputIsCurrent(db, input, options);
  if (input.kind === "goal_relation_notice") return draftNoticeIsCurrent(db, input, options);
  return goalChildInputIsCurrent(db, input, options);
}
