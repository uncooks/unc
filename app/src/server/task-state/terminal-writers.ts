import { carryMail } from "@/server/integrations/routing/owed-input";
import { executionGitRepository } from "@/server/git/verified-repository-owner";
import {
  EXECUTION_REPO_INVALIDATED,
  readInvalidatedSessionOwner,
} from "@/server/engine/agent-execution-repo";
import { purgeRepository, type SessionPurgeOwner } from "@/server/engine/session-purge-owner";
import { isDeepStrictEqual } from "node:util";
import {
  runtimeProcessingFailurePayloadSchema,
  type ReportedProcessIdentity,
} from "@/server/runtime/runtime-processing-failure-contract";
import { isOrchestrationParentKind } from "@/server/engine/goal-child-locks";
import { closesWithoutResult } from "@/lib/task-policy";
import { settleTaskPauseOwnersForTerminalInTransaction } from "@/server/engine/task-pause-terminal";
import { admitClosedTaskInputsForReopen } from "@/server/engine/closed-task-input-admission";
import { recordHumanTaskAction } from "@/server/engine/task-participants";
import { dispatchPendingGoalCascadeEffects } from "@/server/engine/close-transition";
import { markTaskOwnerAcquisition } from "./entry-lock-order";
import { assertGoalChildEntry } from "@/server/engine/goal-child-entry";
import {
  goalChildInputPresence,
  settleGoalChildInputs,
} from "@/server/engine/goal-child-input-settlement";
import { assertGoalDocumentsSettledForSuccess } from "@/server/engine/goal-document-terminal";
import { browserCommandMetadata } from "./browser-command-context";
import { validateHandoffReturnEvidence } from "@/server/engine/handoff-return-evidence";
import { reactivateRoutingClaimsOnReopen } from "@/server/integrations/routing/claim-lifecycle";
import { assertTerminalMemoryRepairClose } from "@/server/engine/memory/terminal-repair-owner";
import { unsettledHeadsExistSql } from "@/server/engine/memory/stage-apply";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { CLEARED_RETRY_MARKER } from "@/server/db/lifecycle";
import { retireAmbiguousRuntimeInputsOnClose } from "@/server/engine/lost-runtime-commands";
import { lifecycleTaskPrefixFromLockedRows } from "@/server/lifecycle/owner-locks";
import type { ClosingResult } from "@/lib/lifecycle-events";
import { taskDispatchRuntimeIds } from "@/server/engine/scheduler-dispatch";
import { requestDispatch } from "@/server/scheduler/wakeups";
import {
  resolveTaskPlanNotifications,
  withNotificationPublicationTransaction,
  withTerminalLeaseNotificationTransaction,
} from "@/server/notifications/notifications";
import { and, eq, inArray, isNotNull, ne, or, sql } from "drizzle-orm";
import type { CommandIngress, TerminalCommandEvidence } from "@/lib/task-state/commands";
/* oxlint-disable unc/no-owner-write-outside-task-boundary */
import type { TaskClosure } from "@/lib/task-state/axes";
import { taskStateSchema, type TaskState } from "@/lib/task-state/state";
import type { AppDb } from "@/server/db/client";
import { cancelPriorCycleOpenResultInTransaction } from "@/server/engine/results/cancellation";
import {
  agents,
  events,
  plans,
  projects,
  resultAttempts,
  taskEffects,
  taskDormantEpisodeOwners,
  taskFollowupCycleOwners,
  taskStates,
  taskRetentionClaims,
  tasks,
  validationRounds,
  validations,
  type EventSource,
} from "@/server/db/schema";
import type { TaskStatusChangeReason } from "@/server/db/json-types";
import type { EventRow } from "@/server/engine/pending-input-insert";
import type { Tx } from "@/server/task-state/tx";
import { EFFECT_INTENT_SPECS, type TaskEffectIntent } from "@/server/task-state/effects/intents";
import { MAX_EFFECT_INTENTS } from "@/server/task-state/inert-input";
import {
  TERMINAL_STOP_REASON,
  terminalTeardownBackfillKey,
} from "@/server/engine/terminal-teardown-backfill";
import {
  applyLockedValidationCancellation,
  armValidatorRecycleStops,
  buildActiveValidationCancellation,
  deleteExactUndeliveredValidationInput,
  discoverAndLockValidationCancellation,
  prelockCancelRoundOwnerTasks,
  prelockValidationCancellationOwners,
  readCurrentResultValidationCancellationRequest,
} from "@/server/engine/validation-rounds";
import { buildPendingUserQuestionClosure } from "@/server/engine/plan-owner-closures";
import {
  applyTaskOwnerMutations,
  taskEntitySourcesForOwnerMutations,
  type TaskOwnerMutation,
} from "@/server/task-state/owner-mutations";
import { collectTaskEntitySources } from "@/server/scheduler/dispatch-collection";
import { taskStateFromProjection, taskStateFromRow } from "@/server/task-state/row";
import { registerTaskCardUpsert } from "@/server/task-state/card-cursor";
import { taskStateDbNowWithFacts } from "@/server/task-state/time";
import { withDbRetry, waitForDbRetryBackoff } from "@/server/db/retry";
import {
  GoalCascadeOwnershipChangedError,
  isGoalOwnedDescendant,
} from "@/server/engine/goal-ownership";
import {
  appendAndProjectTaskLifecycle,
  loadTaskLifecycleReplay,
} from "@/server/lifecycle/projector";
import { armLifecycleEffects, preallocateEffectIntents } from "@/server/task-state/effects/arm";
import {
  activePendingInputSendLeaseExistsSql,
  assertNoActivePendingInputSendLease,
  TaskTerminalLeaseBusyError,
} from "@/server/task-state/terminal-lease";
import { armTerminalTransactionHooks } from "@/server/task-state/terminal-hooks";
import {
  publishCommittedTaskMutationWithoutPreImage,
  publishTaskEntitySources,
} from "@/server/engine/user-signals";
import {
  readLifecycleOwnerIds,
  readLifecycleOwnerIdsAndCommandEvent,
} from "@/server/engine/task-owner-state";
import { prepareUnconsumedReplacementRelease } from "@/server/engine/goal-child-replacement-release";
import { requestCanvasSyncForTasks } from "@/server/integrations/slack/canvas-sync-requests";

/* oxlint-disable unc/no-owner-write-outside-task-boundary */

/* oxlint-disable unc/no-owner-write-outside-task-boundary */

type LivePhase = Exclude<TaskState["phase"], "closed">;
type ProposedPatch = Partial<TaskState>;

export class TerminalCleanupOwnerUnrecoverableError extends Error {
  constructor(readonly code: "source_runtime_deleted") {
    super(code);
    this.name = "TerminalCleanupOwnerUnrecoverableError";
  }
}
export interface TaskLifecycleCommandResult {
  id: string;
  taskId: string;
  eventId: string;
  revision: number;
  state: TaskState;
  replayed: boolean;
  applied: boolean;
  effectIds: readonly string[];
  memberMergeReceiptEffectId?: string;
}

export function lifecycleCommandDedupeKey(commandId: string): string {
  return `task-lifecycle-command:${commandId}`;
}

async function taskStateWithExactOwners(
  tx: Tx,
  stateRow: typeof taskStates.$inferSelect,
): Promise<TaskState> {
  const state = taskStateFromRow(stateRow);
  const owners = await readLifecycleOwnerIds(tx, stateRow.taskId, stateRow.cycle);
  return stateWithOwners(state, owners);
}

function stateWithOwners(
  state: ReturnType<typeof taskStateFromRow>,
  owners: Awaited<ReturnType<typeof readLifecycleOwnerIds>>,
): TaskState {
  return taskStateFromProjection(state, {
    attention: [],
    activity: [],
    mode: [],
    currentPlanId: owners.currentPlanId,
    activePlanValidationRoundId: owners.activePlanValidationRoundId,
    activeResultValidationRoundId: owners.activeResultValidationRoundId,
    deliverableReviewOwner:
      owners.currentResultAttemptId === null
        ? null
        : { kind: "result_attempt", id: owners.currentResultAttemptId },
    pendingUserQuestionIds: [],
    pendingRuntimeInputEffectIds: [],
    health: "healthy",
  });
}

function terminalEventType(input: GuardedTerminalCommandInput): string {
  return input.proposal.closure.outcome === "success"
    ? "TaskCompleted"
    : input.proposal.closure.outcome === "abandoned"
      ? "TaskCancelled"
      : "TaskFailed";
}

function assertExactTerminalReplay(
  recorded: typeof events.$inferSelect,
  input: GuardedTerminalCommandInput,
): void {
  const payload = recorded.payload;
  const expected = input.proposal.closure;
  if (
    recorded.eventType !== terminalEventType(input) ||
    recorded.source !== lifecycleSource(input.ingress) ||
    !("cause" in payload) ||
    payload.cause !== expected.cause
  ) {
    throw new Error("terminal command id belongs to another lifecycle fact");
  }
}

/**
 * Resolve an exact terminal command before a caller applies current-state
 * admission. A lost response must remain replayable after its first close.
 */
export async function hasExactTerminalCommandReplay(
  db: AppDb | Tx,
  input: GuardedTerminalCommandInput,
): Promise<boolean> {
  const [recorded] = await db
    .select()
    .from(events)
    .where(
      and(
        eq(events.taskId, input.taskId),
        eq(events.dedupeKey, lifecycleCommandDedupeKey(input.commandId)),
      ),
    )
    .limit(1);
  if (recorded === undefined) return false;
  assertExactTerminalReplay(recorded, input);
  return true;
}

function lifecycleSource(ingress: CommandIngress): EventSource {
  switch (ingress) {
    case "browser":
    case "slack":
      return "user";
    case "mcp_agent":
      return "agent";
    case "runtime_signal":
      return "runtime";
    default:
      return "system";
  }
}

async function assertTerminalEvidence(
  tx: Tx,
  task: typeof tasks.$inferSelect,
  input: GuardedTerminalCommandInput,
): Promise<void> {
  if (
    input.additionalExactStops !== undefined &&
    input.terminalEvidence?.kind !== "effect_callback"
  ) {
    throw new Error("additional exact stops require runtime processing failure evidence");
  }
  const automated = input.ingress === "runtime_signal" || input.ingress === "effect_callback";
  if (!automated) {
    if (input.terminalEvidence !== undefined) {
      throw new Error(`${input.ingress} terminal command may not assert automated owner evidence`);
    }
    if (
      input.proposal.closure.cause === "goal_cascade" &&
      input.statusEvent?.originTaskId !== undefined &&
      !(await isGoalOwnedDescendant(
        tx,
        (
          await tx
            .select({ projectId: tasks.projectId })
            .from(tasks)
            .where(eq(tasks.id, input.statusEvent.originTaskId))
            .limit(1)
        )[0]?.projectId ?? task.projectId,
        input.statusEvent.originTaskId,
        task.id,
      ))
    ) {
      throw new GoalCascadeOwnershipChangedError();
    }
    return;
  }
  const evidence = input.terminalEvidence;
  if (!evidence || evidence.kind !== input.ingress) {
    throw new Error("automated terminal command requires matching owner evidence");
  }
  if (evidence.kind === "runtime_signal") {
    const agentId = Number(evidence.agentId);
    const [agent] = Number.isSafeInteger(agentId)
      ? await tx.select().from(agents).where(eq(agents.id, agentId)).for("update").limit(1)
      : [];
    if (
      !agent ||
      String(agent.id) !== evidence.agentId ||
      agent.runtimeId !== evidence.runtimeId ||
      agent.executionGeneration !== evidence.executionGeneration ||
      agent.turnIncarnationId !== evidence.spawnIncarnationId ||
      (evidence.scope === "turn" && agent.turnEpoch !== evidence.turnEpoch)
    ) {
      throw new Error(
        "runtime terminal command does not match the exact current runtime, agent, generation, incarnation, and turn owner",
      );
    }
    if (agent.taskId !== task.id) {
      const [sourceTask] = await tx
        .select({ goalTaskId: tasks.goalTaskId, projectId: tasks.projectId })
        .from(tasks)
        .where(eq(tasks.id, agent.taskId))
        .limit(1);
      if (
        task.kind !== "goal" ||
        sourceTask?.goalTaskId !== task.id ||
        sourceTask.projectId !== task.projectId ||
        input.proposal.closure.outcome !== "error" ||
        input.proposal.closure.cause !== "agent_exit"
      ) {
        throw new Error("runtime terminal evidence belongs to another task");
      }
    }
    return;
  }

  const [effect] = await tx
    .select()
    .from(taskEffects)
    .where(eq(taskEffects.id, evidence.effectId))
    .for("update")
    .limit(1);
  if (effect?.state !== "leased" || effect.leaseToken !== evidence.leaseToken) {
    throw new Error("effect terminal command does not match the exact leased goal-cascade owner");
  }
  if (
    input.additionalExactStops !== undefined &&
    effect.effectKind !== "runtime_processing_failure"
  ) {
    throw new Error("additional exact stops require runtime processing failure evidence");
  }
  if (effect.effectKind === "terminal_memory_repair") {
    if (input.proposal.closure.outcome !== "success")
      throw new Error("Memory repair can only restore success");
    await assertTerminalMemoryRepairClose(
      tx,
      task.id,
      { effectId: effect.id, leaseToken: evidence.leaseToken },
      input.proposal.closure.cause,
    );
    return;
  }
  if (effect.effectKind === "goal_child_replacement_retire") {
    const [replacement] = await tx
      .select({ id: tasks.id, initialAssignmentHandedOffAt: tasks.initialAssignmentHandedOffAt })
      .from(tasks)
      .innerJoin(
        resultAttempts,
        and(
          eq(resultAttempts.id, tasks.replacementSourceAttemptId),
          eq(resultAttempts.taskId, task.id),
        ),
      )
      .where(
        and(
          eq(tasks.id, effect.taskId),
          eq(tasks.projectId, task.projectId),
          eq(tasks.replacementSourceAttemptId, effect.target),
        ),
      )
      .for(TASK_ROW_LOCK, { of: tasks })
      .limit(1);
    if (
      replacement &&
      replacement.initialAssignmentHandedOffAt !== null &&
      input.proposal.closure.outcome === "error" &&
      input.proposal.closure.cause === "code_validation"
    ) {
      return;
    }
    throw new Error("replacement retirement lacks consumed assignment authority");
  }
  if (effect.effectKind === "validation_budget_failure") {
    // The round has to be this task's, settled, and pointed at the same target
    // the payload names, in the cycle the effect was armed in. A settled round
    // from an earlier cycle cannot fail the work the task is doing now.
    const payload = EFFECT_INTENT_SPECS.validation_budget_failure.payloadSchema.safeParse(
      effect.payload,
    );
    if (!payload.success || effect.taskId !== task.id || effect.target !== payload.data.roundId) {
      throw new Error("validation budget failure evidence does not match its round");
    }
    const [cycle] = await tx
      .select({ cycle: taskStates.cycle })
      .from(taskStates)
      .where(eq(taskStates.taskId, task.id))
      .limit(1);
    const [round] = await tx
      .select({
        status: validationRounds.status,
        targetKind: validationRounds.targetKind,
        planId: validationRounds.planId,
        attemptId: validationRounds.attemptId,
      })
      .from(validationRounds)
      .where(
        and(
          eq(validationRounds.id, payload.data.roundId),
          eq(validationRounds.taskId, task.id),
          eq(validationRounds.projectId, task.projectId),
        ),
      )
      .limit(1);
    const targetId = round?.targetKind === "plan" ? round.planId : (round?.attemptId ?? null);
    const expectedCause =
      payload.data.kind === "plan" ? "plan_validation" : ("code_validation" as const);
    if (
      round?.status === "settled" &&
      round.targetKind === payload.data.targetKind &&
      targetId === payload.data.targetId &&
      effect.originCycle === cycle?.cycle &&
      input.proposal.closure.outcome === "error" &&
      input.proposal.closure.cause === expectedCause
    ) {
      return;
    }
    throw new Error("validation budget failure evidence does not match its round");
  }
  if (effect.effectKind === "runtime_processing_failure") {
    const parsed = runtimeProcessingFailurePayloadSchema.safeParse(effect.payload);
    const [cycle] = await tx
      .select({ cycle: taskStates.cycle })
      .from(taskStates)
      .where(eq(taskStates.taskId, task.id))
      .limit(1);
    if (
      parsed.success &&
      effect.taskId === task.id &&
      effect.target === task.id &&
      effect.originCycle === cycle?.cycle &&
      input.proposal.closure.outcome === "error" &&
      input.proposal.closure.cause === "runtime" &&
      isDeepStrictEqual(input.additionalExactStops ?? [], parsed.data.reportedProcesses)
    )
      return;
    throw new Error("runtime processing failure evidence does not match its task");
  }
  if (effect.effectKind === "coordinator_exhaustion_failure") {
    // The exhaustion snapshot armed in this cycle; the handler's precondition
    // re-checks the agent itself under the task lock.
    const payload = EFFECT_INTENT_SPECS.coordinator_exhaustion_failure.payloadSchema.safeParse(
      effect.payload,
    );
    const [cycle] = await tx
      .select({ cycle: taskStates.cycle })
      .from(taskStates)
      .where(eq(taskStates.taskId, task.id))
      .limit(1);
    if (
      payload.success &&
      effect.taskId === task.id &&
      effect.target === task.id &&
      effect.originCycle === cycle?.cycle &&
      input.proposal.closure.outcome === "error" &&
      input.proposal.closure.cause === "runtime"
    ) {
      return;
    }
    throw new Error("coordinator exhaustion evidence does not match its task");
  }
  if (effect.effectKind === "provider_merge_reconcile") {
    const payload = effect.payload;
    if (
      effect.taskId === task.id &&
      typeof payload === "object" &&
      payload !== null &&
      "observedCycle" in payload &&
      typeof payload.observedCycle === "number" &&
      effect.originCycle === payload.observedCycle &&
      "mode" in payload &&
      payload.mode === "inactive_no_result" &&
      "taskId" in payload &&
      payload.taskId === task.id &&
      "observationId" in payload &&
      typeof payload.observationId === "string" &&
      effect.target === `inactive:${task.id}:observation:${payload.observationId}` &&
      input.proposal.closure.outcome === "success" &&
      input.proposal.closure.cause === "pr_merged"
    ) {
      return;
    }
  }
  const [owner] = await tx
    .select({
      kind: tasks.kind,
      projectId: tasks.projectId,
      phase: taskStates.phase,
      outcome: taskStates.outcome,
    })
    .from(tasks)
    .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .where(eq(tasks.id, effect.taskId))
    .limit(1);
  if (
    effect.effectKind !== "goal_cascade" ||
    effect.target !== effect.taskId ||
    !owner ||
    !isOrchestrationParentKind(owner.kind) ||
    (owner.kind === "goal" && owner.projectId !== task.projectId) ||
    owner.phase !== "closed" ||
    (owner.outcome !== "success" && owner.outcome !== "abandoned" && owner.outcome !== "error") ||
    input.proposal.closure.outcome !== "abandoned" ||
    input.proposal.closure.cause !== "goal_cascade"
  ) {
    throw new Error("effect terminal command does not match the exact leased goal-cascade owner");
  }
  if (!(await isGoalOwnedDescendant(tx, owner.projectId, effect.taskId, task.id))) {
    throw new GoalCascadeOwnershipChangedError();
  }
}

export interface TerminalClosureProposal {
  type: "close";
  fromPhase: LivePhase;
  closure: TaskClosure;
}

export type ReopenProposal =
  | { type: "retry_error"; toPhase: "setup" | "plan" | "execute" }
  | { type: "success_followup"; toPhase: "execute" };

export interface GuardedTerminalCommandInput {
  /** The member ingress asks for the effect actually armed for its receipt. */
  memberMergeReceiptId?: string;
  /** Explicit admitted human; never inferred from lifecycle ingress. */
  participantUserId?: string;
  /** Fence ingress authority before any task-owner locks; held through commit. */
  beforeTaskLock?: (tx: Tx) => Promise<void>;
  /** After rollback on lock contention or a held send lease, retry within the 12 s budget. */
  retryLockContention?: true;
  taskId: string;
  commandId: string;
  expectedRevision?: number;
  expectedCycle?: number;
  ingress: CommandIngress;
  actionOwner:
    | { ownerKind: "task"; ownerId: null }
    | { ownerKind: "validation" | "artifact" | "result_attempt"; ownerId: string };
  proposal: TerminalClosureProposal;
  ownerMutations?: readonly TaskOwnerMutation[];
  effects?: readonly TaskEffectIntent[];
  terminalEvidence?: TerminalCommandEvidence;
  /** Trusted occurrence time for provider merge or close ordering. */
  providerOccurredAt?: Date;
  /**
   * The accepted Result a member close names as final, stamped on the
   * `TaskCompleted` fact. Success closes only; staged memory then applies
   * directly, like a conversation close.
   */
  closingResult?: ClosingResult;
  /** Exact parked episode selected by conversation retention. */
  dormantEpisodeAuthority?: {
    dormantEventId: string;
    dormantReleasedAt: Date;
  };
  /** Trusted server-owned failure detail for the terminal customer notice. */
  failureReason?: string;
  additionalExactStops?: readonly ReportedProcessIdentity[];
  /**
   * Re-checks the caller's decision against the locked task and state rows;
   * false throws `TerminalPreconditionFailedError` and nothing is written.
   */
  precondition?: TerminalPrecondition;
  cleanup?: {
    purgeSessions?: boolean;
    deleteAllUploads?: boolean;
    reclaimWorktreesOnFailure?: boolean;
  };
  statusEvent?: {
    agentId?: number | null;
    reason?: TaskStatusChangeReason;
    originTaskId?: string;
  };
}

export type TerminalPrecondition = (
  tx: Tx,
  locked: { task: typeof tasks.$inferSelect; state: typeof taskStates.$inferSelect },
) => Promise<boolean>;

/** A caller's terminal precondition no longer held once the task was locked. */
export class TerminalPreconditionFailedError extends Error {
  constructor(taskId: string) {
    super(`terminal precondition no longer holds for task ${taskId}`);
    this.name = "TerminalPreconditionFailedError";
  }
}

/** The phase the terminal proposal was built from changed before the task lock. */
export class StaleTerminalProposalPhaseError extends Error {
  constructor(expected: string, observed: string) {
    super(`terminal proposal expected ${expected}, observed ${observed}`);
    this.name = "StaleTerminalProposalPhaseError";
  }
}

export class StaleDormantTerminalAuthorityError extends Error {
  constructor(taskId: string) {
    super(`conversation retention no longer owns dormant episode for task ${taskId}`);
    this.name = "StaleDormantTerminalAuthorityError";
  }
}

// Slack notice bodies cap at 2,000 characters. Leave room for the longest
// terminal label so the stored reason reaches the provider without a second cut.
const TERMINAL_FAILURE_REASON_MAX = 2_000 - "Couldn't finish: ".length;

export function normalizeTerminalFailureReason(value: string | null | undefined): string | null {
  const text = (value ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return text ? text.slice(0, TERMINAL_FAILURE_REASON_MAX) : null;
}

interface GuardedReopenCommandBase {
  /** Repository owners are checked before any non-replay mutation. */
  assertReopenOwners?: (tx: Tx, task: typeof tasks.$inferSelect) => Promise<void>;
  authenticatedHandoffReturn?: import("@/server/engine/handoff-return-contract").AuthenticatedHandoffReturn;
  beforeTaskLock?: (tx: Tx) => Promise<void>;
  /** The ingress transaction records this reservation after its source mutation. */
  cardPublication?: import("./card-cursor").PendingCardCursorReservation;
  taskId: string;
  terminalEventId: string;
  commandId: string;
  expectedRevision?: number;
  expectedCycle?: number;
  actionOwner: { ownerKind: "task"; ownerId: null };
  ownerMutations?: readonly TaskOwnerMutation[];
  effects?: readonly TaskEffectIntent[];
  afterOwnerMutations?: (tx: Tx, event: EventRow) => Promise<void>;
  /**
   * The caller's owner context. Once the command ran (applied, replayed or
   * refused) its task, task-state, fact and memo snapshots are stale.
   */
  owners?: import("./owner-context").OwnerContext;
}

interface FollowupCycleOwnerInput {
  agentId: number;
  executionGeneration: number;
  branchName: string;
}

export type GuardedReopenCommandInput = GuardedReopenCommandBase &
  (
    | {
        ingress: Extract<CommandIngress, "browser" | "slack">;
        proposal: Extract<ReopenProposal, { type: "retry_error" }>;
      }
    | {
        ingress: Extract<CommandIngress, "browser" | "slack" | "git_webhook" | "integration">;
        proposal: Extract<ReopenProposal, { type: "success_followup" }>;
        followupOwner: FollowupCycleOwnerInput;
      }
  );

/**
 * The closed row this producer writes, as a pure function of the predecessor's
 * health and the closure proposal.
 *
 * A terminal snapshot carries no live activity or exact live owner refs.
 *
 * `proposal` is taken WHOLE rather than destructured into
 * `{ closure, fromPhase }`: it is a discriminated union where `fromPhase:
 * "setup"` narrows `closure` to the abandoned arm, and a structural parameter
 * would drop the correlation `claimTaskCloseTransition` relies on.
 *
 * Return type is `ProposedPatch`, not `Partial<TaskState>`, so kernel-owned
 * identity and timestamp fields cannot enter a proposal.
 *
 * The two spread patches at the call site (`buildPendingUserQuestionClosure`,
 * `buildActiveValidationCancellation`) stay there. Every key they contribute —
 * `attention`, `pendingUserQuestionIds`, `activity`, and the two validation
 * refs — is shadowed by a literal below, which is what makes this function a
 * complete description of the closed row.
 */
export function buildTerminalClosePatch(
  state: Pick<TaskState, "health">,
  proposal: TerminalClosureProposal,
): ProposedPatch {
  return {
    phase: "closed",
    outcome: proposal.closure.outcome,
    closure: proposal.closure,
    planGate: "none",
    assessMode: "none",
    attention: [],
    activity: [],
    mode: [],
    deliverableReviewOwner: null,
    pendingUserQuestionIds: [],
    activePlanValidationRoundId: null,
    activeResultValidationRoundId: null,
    // Degraded describes an open task with an unrecoverable agent error. A
    // terminal row has no live agent activity.
    ...(state.health === "degraded" ? { health: "healthy" as const } : {}),
  };
}

/**
 * The reopened row, as a pure function of the base state and the reopen
 * proposal. Same rule, opposite direction: a reopen leaves the closed
 * population, so it starts with healthy state and no live owner claims.
 */
export function buildTaskReopenPatch(
  base: { recorded: boolean; state: Pick<TaskState, "cycle"> },
  proposal: ReopenProposal,
): ProposedPatch {
  return {
    phase: proposal.toPhase,
    cycle: base.recorded ? base.state.cycle : base.state.cycle + 1,
    outcome: null,
    closure: null,
    planGate: proposal.toPhase === "plan" ? "authoring" : "none",
    assessMode: "none",
    attention: [],
    activity: [],
    mode: proposal.type === "success_followup" ? ["followup"] : [],
    health: "healthy",
  };
}

/** Guarded terminal producer for one typed lifecycle fact and its local outboxes. */
async function runGuardedTerminalCommandInTransaction(
  tx: Tx,
  input: GuardedTerminalCommandInput,
): Promise<TaskLifecycleCommandResult> {
  await input.beforeTaskLock?.(tx);
  const resultCancellationRequest = await readCurrentResultValidationCancellationRequest(tx, {
    taskId: input.taskId,
    reason: "Validation cancelled because the task closed.",
  });
  const resultCancellationPrelock = resultCancellationRequest
    ? await prelockValidationCancellationOwners(tx, resultCancellationRequest)
    : null;
  markTaskOwnerAcquisition(tx, input.taskId);
  const [lockedTask] = await tx
    .select({
      task: tasks,
      ...goalChildInputPresence(tx, input.taskId, sql`"tasks"."parent_task_id"`),
    })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, input.taskId))
    .for(TASK_ROW_LOCK, { of: tasks })
    .limit(1);
  if (lockedTask === undefined) throw new Error("task not found");
  const task = lockedTask.task;
  assertGoalChildEntry(tx, task.id, task.parentTaskId);
  const [stateRow] = await tx
    .select()
    .from(taskStates)
    .where(eq(taskStates.taskId, input.taskId))
    .for("update")
    .limit(1);
  if (stateRow === undefined) throw new Error("task state not found");
  const lockedTaskPrefix = lifecycleTaskPrefixFromLockedRows(tx, task, stateRow);
  const baseState = taskStateFromRow(stateRow);
  const dedupeKey = lifecycleCommandDedupeKey(input.commandId);
  const projected = input.memberMergeReceiptId
    ? await readLifecycleOwnerIdsAndCommandEvent(tx, lockedTaskPrefix, dedupeKey)
    : undefined;
  const state = stateWithOwners(
    baseState,
    projected?.owners ?? (await readLifecycleOwnerIds(tx, stateRow.taskId, stateRow.cycle)),
  );
  const arrivalOrderedAuthority =
    lifecycleSource(input.ingress) === "user" ||
    (input.proposal.closure.outcome === "success" &&
      input.proposal.closure.cause === "pr_merged") ||
    (input.proposal.closure.outcome === "abandoned" &&
      input.proposal.closure.cause === "pr_closed");
  const recorded = projected
    ? projected.recorded
    : (
        await tx
          .select()
          .from(events)
          .where(and(eq(events.taskId, input.taskId), eq(events.dedupeKey, dedupeKey)))
          .limit(1)
      )[0];
  if (recorded) {
    assertExactTerminalReplay(recorded, input);
    return {
      id: recorded.id,
      taskId: input.taskId,
      eventId: recorded.id,
      revision: state.revision,
      state,
      replayed: true,
      applied: state.transitionId === recorded.id,
      effectIds: [],
    };
  }
  if (input.precondition && !(await input.precondition(tx, { task, state: stateRow })))
    throw new TerminalPreconditionFailedError(input.taskId);
  if (input.dormantEpisodeAuthority) {
    const authority = input.dormantEpisodeAuthority;
    const [episode] = await tx
      .select({ dormantEventId: taskDormantEpisodeOwners.dormantEventId })
      .from(taskDormantEpisodeOwners)
      .where(eq(taskDormantEpisodeOwners.taskId, input.taskId))
      .for("update")
      .limit(1);
    if (
      input.ingress !== "scheduler" ||
      input.proposal.fromPhase !== "assess" ||
      input.proposal.closure.outcome !== "success" ||
      input.proposal.closure.cause !== "conversation" ||
      state.phase !== "assess" ||
      state.assessMode !== "dormant" ||
      stateRow.lastLifecycleEventId !== authority.dormantEventId ||
      episode?.dormantEventId !== authority.dormantEventId ||
      task.dormantReleasedAt?.getTime() !== authority.dormantReleasedAt.getTime()
    ) {
      throw new StaleDormantTerminalAuthorityError(input.taskId);
    }
  }
  // The clock statement also carries the send-lease and staged-memory probes.
  const { now, sendLeaseBusy, unsettledHeads } = await taskStateDbNowWithFacts(tx, {
    sendLeaseBusy: activePendingInputSendLeaseExistsSql(tx, input.taskId),
    unsettledHeads: unsettledHeadsExistSql(tx, input.taskId),
  });
  await assertNoActivePendingInputSendLease(tx, input.taskId, sendLeaseBusy);
  if (
    state.phase !== input.proposal.fromPhase &&
    !(state.phase === "closed" && arrivalOrderedAuthority)
  ) {
    throw new StaleTerminalProposalPhaseError(input.proposal.fromPhase, state.phase);
  }
  const ownerMutations: TaskOwnerMutation[] = [...(input.ownerMutations ?? [])];

  const archivesReleasedFailure =
    input.proposal.closure.outcome === "error" ||
    (input.proposal.closure.outcome === "abandoned" &&
      input.proposal.closure.cause === "agent" &&
      input.ingress === "mcp_agent");
  const replacementRelease = await prepareUnconsumedReplacementRelease(tx, {
    task,
    archivedAt: now,
    archiveFailure: archivesReleasedFailure,
  });
  if (replacementRelease) ownerMutations.push(replacementRelease.ownerMutation);
  const questionClosure = await buildPendingUserQuestionClosure(
    tx,
    input.taskId,
    state,
    "Task closed before a response was received.",
    now,
  );
  const validationCancellation = await buildActiveValidationCancellation(
    tx,
    input.taskId,
    state,
    "Validation cancelled because the task closed.",
    now,
    { targetKinds: ["plan"] },
  );
  const lockedResultCancellation = resultCancellationRequest
    ? await discoverAndLockValidationCancellation(
        tx,
        resultCancellationRequest,
        resultCancellationPrelock ?? undefined,
      )
    : null;
  ownerMutations.push(...questionClosure.mutations, ...validationCancellation.mutations);
  // A goal reviewer's stop is a goal effect; `runTransition` and the runtime
  // signal owner lock took the goal before this task.
  await armValidatorRecycleStops(tx, {
    reason: "Validation cancelled because the task closed.",
    stops: validationCancellation.ownerTaskValidatorStops,
  });
  // Resolve the frozen source projection in the same transaction as closure.
  // Task closure is distinct from a recipient answer or a replacement question.

  // The task/state lock excludes lifecycle writers. Capture cleanup owners
  // (including mid-spawn rows) and retry-only owners in one ordered agent lock.
  const needsCleanup = sql<boolean>`(${or(
    isNotNull(agents.runtimeId),
    ne(agents.worktreePath, ""),
    ...(input.cleanup?.purgeSessions
      ? [isNotNull(agents.sessionId), isNotNull(agents.turnIncarnationId)]
      : []),
    sql`(${agents.pid} IS NOT NULL OR ${agents.state} NOT IN ('unknown', 'errored'))`,
  )})`;
  const hasRetryMarker = sql<boolean>`(${or(
    isNotNull(agents.retryNotBefore),
    isNotNull(agents.retryReason),
  )})`;
  const terminalOwners = await tx
    .select({
      id: agents.id,
      state: agents.state,
      pid: agents.pid,
      worktreePath: agents.worktreePath,
      runtimeId: agents.runtimeId,
      executionGeneration: agents.executionGeneration,
      spawnIncarnationId: agents.turnIncarnationId,
      wireName: agents.wireName,
      executionRepo: agents.executionRepo,
      sessionId: agents.sessionId,
      errorType: agents.errorType,
      needsCleanup,
      hasRetryMarker,
    })
    .from(agents)
    .where(and(eq(agents.taskId, input.taskId), or(needsCleanup, hasRetryMarker)))
    .orderBy(agents.id)
    .for("update");
  const cleanupOwners = terminalOwners.filter((agent) => agent.needsCleanup);
  const clearRetryMarkers =
    terminalOwners.some((agent) => agent.hasRetryMarker) ||
    ownerMutations.some(
      (mutation) =>
        mutation.ownerKind === "agent" &&
        (mutation.changes.retryNotBefore != null || mutation.changes.retryReason != null),
    );

  const retainSuccessfulScratch =
    input.proposal.closure.outcome === "success" &&
    !input.cleanup?.purgeSessions &&
    !input.cleanup?.deleteAllUploads;
  const retainedScratchOwnerIds = new Set(
    cleanupOwners.flatMap((agent) =>
      retainSuccessfulScratch &&
      agent.wireName === "coordinator" &&
      agent.executionRepo?.kind === "scratch" &&
      agent.runtimeId !== null &&
      agent.worktreePath.length > 0
        ? [agent.id]
        : [],
    ),
  );

  /*
   * A failed close touches NOTHING an agent left behind.
   *
   * It arms no `worktree_cleanup` at all. The project cleanup command inside
   * the surviving tree and the agent row stay untouched. The user resumes a
   * failure by restarting the agent or sending it a message, and everything it
   * left has to still be there when they do.
   *
   * Live agents still have to stop, since a closed task must not keep a process
   * running, so they get `runtime_stop`, which sends `StopAgent` with
   * `keep_worktree: true` and touches no directory, upload or session.
   */
  const failedClosure = input.proposal.closure.outcome === "error";
  const reclaimFailedWorktrees = failedClosure && input.cleanup?.reclaimWorktreesOnFailure === true;
  if (
    reclaimFailedWorktrees &&
    (task.runtimeId === null || cleanupOwners.some((owner) => owner.runtimeId === null))
  ) {
    throw new TerminalCleanupOwnerUnrecoverableError("source_runtime_deleted");
  }

  /*
   * A retained scratch coordinator keeps its workspace and is stopped instead
   * of cleaned. There is at most one per task, so it never rides the deferred
   * tail below: it is always armed in the closing transaction, which is also
   * what lets the continuation read it as covered.
   */
  const retentionStopIntents: TaskEffectIntent[] = cleanupOwners.flatMap(
    (agent): TaskEffectIntent[] => {
      if (!retainedScratchOwnerIds.has(agent.id)) return [];
      if (agent.runtimeId === null) throw new Error("retained scratch owner lost its runtime");
      return [
        {
          kind: "runtime_stop",
          target: String(agent.id),
          payload: {
            reason: "successful Other scratch retention",
            workspaceRetention: { worktreePath: agent.worktreePath },
          },
          runtimeOwner: {
            runtimeId: agent.runtimeId,
            agentId: String(agent.id),
            executionGeneration: agent.executionGeneration,
            ...(agent.spawnIncarnationId === null
              ? {}
              : { spawnIncarnationId: agent.spawnIncarnationId }),
          },
        },
      ];
    },
  );

  const cleanupIntents: TaskEffectIntent[] =
    failedClosure && !reclaimFailedWorktrees
      ? []
      : cleanupOwners.flatMap((agent): TaskEffectIntent[] => {
          const repository = executionGitRepository(agent.executionRepo);
          return retainedScratchOwnerIds.has(agent.id)
            ? []
            : [
                {
                  kind: "worktree_cleanup",
                  target: String(agent.id),
                  payload: {
                    worktreePath: agent.worktreePath,
                    runtimeId: agent.runtimeId,
                    executionGeneration: agent.executionGeneration,
                    spawnIncarnationId: agent.spawnIncarnationId,
                    ...(repository === null ? {} : { repository }),
                  },
                },
              ];
        });

  /*
   * The liveness predicate is the one `cleanupTaskWorktreeEffect` stops on, so
   * an in-flight spawn (state past `unknown`, no pid yet) is stopped like any
   * other live owner.
   *
   * A live row with no spawn incarnation gets nothing: `runtime_stop` requires
   * an exact incarnation by kernel rule, and the generation-only legacy stop
   * lives in the cleanup path this branch replaces. No spawn produces such a
   * row, since `first-start.ts` stamps `turnIncarnationId` in the transition
   * that arms the spawn, so only a process started before incarnations existed
   * and still running can land here. Accepted; the orphaned sibling problem in
   * general is its own work.
   */
  const failureStopIntents: TaskEffectIntent[] =
    failedClosure && !reclaimFailedWorktrees
      ? cleanupOwners.flatMap((agent): TaskEffectIntent[] => {
          const { runtimeId, spawnIncarnationId } = agent;
          if (runtimeId === null || spawnIncarnationId === null) return [];
          if (agent.state === "unknown" && agent.pid === null) return [];
          return [
            {
              kind: "runtime_stop",
              target: String(agent.id),
              payload: { reason: TERMINAL_STOP_REASON },
              runtimeOwner: {
                runtimeId,
                agentId: String(agent.id),
                executionGeneration: agent.executionGeneration,
                spawnIncarnationId,
              },
            },
          ];
        })
      : [];

  const exactStops =
    failedClosure && !reclaimFailedWorktrees
      ? (input.additionalExactStops ?? []).filter((reported) =>
          cleanupOwners.some(
            (owner) =>
              owner.id === reported.agentId &&
              owner.runtimeId === reported.runtimeId &&
              owner.executionGeneration === reported.executionGeneration &&
              owner.spawnIncarnationId === reported.spawnIncarnationId,
          ),
        )
      : [];
  const exactStopIntents: TaskEffectIntent[] = exactStops.map((reported) => ({
    kind: "runtime_stop",
    target: String(reported.agentId),
    payload: { reason: TERMINAL_STOP_REASON },
    runtimeOwner: {
      runtimeId: reported.runtimeId,
      agentId: String(reported.agentId),
      executionGeneration: reported.executionGeneration,
      spawnIncarnationId: reported.spawnIncarnationId,
    },
  }));

  // The terminal winner owns the canonical cascade for orchestration teardown.
  const cascades =
    task.kind === "goal" ||
    (task.kind === "collab" && input.proposal.closure.outcome !== "success");
  const staticEffects = cascades
    ? (input.effects ?? []).filter((effect) => effect.kind !== "goal_cascade")
    : (input.effects ?? []);
  const goalCascadeEffects: TaskEffectIntent[] = cascades
    ? [
        {
          kind: "goal_cascade",
          target: task.id,
          payload: {
            goalId: task.id,
            reason:
              input.proposal.closure.outcome === "success"
                ? "completed"
                : input.proposal.closure.outcome === "abandoned"
                  ? "cancelled"
                  : "failed",
          },
        },
      ]
    : [];
  let effects: readonly TaskEffectIntent[] = [
    ...goalCascadeEffects,
    ...staticEffects,
    ...validationCancellation.effects,
    ...retentionStopIntents,
  ];
  if (input.cleanup?.purgeSessions || input.cleanup?.deleteAllUploads) {
    const sessionOwners: SessionPurgeOwner[] = [];
    if (input.cleanup.purgeSessions) {
      for (const agent of cleanupOwners) {
        if (
          agent.runtimeId === null &&
          agent.worktreePath === "" &&
          agent.sessionId === null &&
          agent.spawnIncarnationId === null
        )
          continue;
        const address = {
          agentId: agent.id,
          runtimeId: agent.runtimeId,
          worktreePath: agent.worktreePath,
          ...purgeRepository(agent.executionRepo),
        };
        if (agent.errorType === EXECUTION_REPO_INVALIDATED) {
          const invalidated = await readInvalidatedSessionOwner(tx, {
            ...agent,
            taskId: task.id,
            turnIncarnationId: agent.spawnIncarnationId,
          });
          sessionOwners.push(invalidated?.owner ?? address);
        } else {
          sessionOwners.push({
            ...address,
            executionGeneration: agent.executionGeneration,
            spawnIncarnationId: agent.spawnIncarnationId,
          });
        }
      }
    }
    effects = [
      ...effects,
      {
        kind: "task_data_purge",
        target: input.taskId,
        payload: {
          ...(input.cleanup.deleteAllUploads ? { deleteAllUploads: true } : {}),
          sessionOwners,
        },
      },
    ];
  }

  if (
    retainedScratchOwnerIds.size === 0 &&
    !reclaimFailedWorktrees &&
    (input.ingress === "runtime_signal" || input.ingress === "effect_callback")
  ) {
    const coordinator = cleanupOwners.find(
      (agent) =>
        agent.wireName === "coordinator" &&
        agent.runtimeId !== null &&
        agent.spawnIncarnationId !== null,
    );
    if (coordinator?.runtimeId && coordinator.spawnIncarnationId) {
      effects = [
        ...effects,
        {
          kind: "runtime_stop",
          target: String(coordinator.id),
          payload: { reason: `terminal ${input.proposal.closure.outcome}` },
          runtimeOwner: {
            runtimeId: coordinator.runtimeId,
            agentId: String(coordinator.id),
            executionGeneration: coordinator.executionGeneration,
            spawnIncarnationId: coordinator.spawnIncarnationId,
          },
        },
      ];
    }
  }
  const effectIdentities = new Set<string>();
  const withoutDuplicates = (candidates: readonly TaskEffectIntent[]): TaskEffectIntent[] =>
    candidates.filter((effect) => {
      const identity = `${effect.kind}\0${effect.target}`;
      if (effectIdentities.has(identity)) return false;
      effectIdentities.add(identity);
      return true;
    });
  effects = withoutDuplicates(effects);

  /*
   * One intent per agent row, and agent rows are append-only: nothing deletes
   * one, and a stopped or retired worker keeps its runtime and worktree path,
   * so it stays an owner forever. A task that has run a few hundred workers
   * therefore proposes a few hundred intents, and the proposal grammar refuses
   * more than MAX_EFFECT_INTENTS — which made every close of such a task throw
   * with no way through.
   *
   * Both closure shapes fan out per owner, so both are budgeted here: the
   * cleanup that reclaims the tree, and the stop that ends the process on a
   * failed close. The close arms what fits and hands the rest to a durable
   * continuation: one `db_repair` whose handler arms the next chunk per attempt
   * until every owner has its own intent. Per-agent targets, payload fences and
   * independent retry are unchanged; the only thing that moves is WHEN the tail
   * is armed.
   */
  const ownerIntents = withoutDuplicates(
    failedClosure && !reclaimFailedWorktrees
      ? [...exactStopIntents, ...failureStopIntents]
      : cleanupIntents,
  );
  const ownerBudget = MAX_EFFECT_INTENTS - effects.length;
  const needsBackfill = ownerIntents.length > ownerBudget;
  const immediateOwners = needsBackfill
    ? ownerIntents.slice(0, Math.max(0, ownerBudget - 1))
    : ownerIntents;
  const deferredExactStops = exactStops.filter(
    (reported) =>
      ![...effects, ...immediateOwners].some(
        (intent) =>
          intent.kind === "runtime_stop" &&
          intent.target === String(reported.agentId) &&
          intent.runtimeOwner.runtimeId === reported.runtimeId &&
          intent.runtimeOwner.executionGeneration === reported.executionGeneration &&
          intent.runtimeOwner.spawnIncarnationId === reported.spawnIncarnationId,
      ),
  );
  effects = [
    ...effects,
    ...immediateOwners,
    ...(needsBackfill
      ? withoutDuplicates([
          {
            kind: "db_repair",
            target: input.taskId,
            payload: {
              repairKey: terminalTeardownBackfillKey(input.taskId),
              ...(deferredExactStops.length ? { exactStops: deferredExactStops } : {}),
            },
          },
        ])
      : []),
  ];

  if (input.failureReason !== undefined && input.proposal.closure.outcome !== "error") {
    throw new Error("only an error closure may carry a terminal failure reason");
  }
  if (input.closingResult !== undefined && input.proposal.closure.outcome !== "success") {
    throw new Error("only a success closure may name a closing Result");
  }
  const terminalFailureReason =
    input.proposal.closure.outcome === "error"
      ? normalizeTerminalFailureReason(input.failureReason)
      : null;
  if (
    input.actionOwner.ownerKind === "validation" &&
    state.activePlanValidationRoundId !== input.actionOwner.ownerId &&
    state.activeResultValidationRoundId !== input.actionOwner.ownerId
  ) {
    throw new Error("terminal validation owner is stale");
  }
  if (
    input.actionOwner.ownerKind === "artifact" &&
    (state.deliverableReviewOwner?.kind !== "pr_artifact" ||
      state.deliverableReviewOwner.id !== input.actionOwner.ownerId)
  ) {
    throw new Error("terminal artifact owner is stale");
  }
  if (
    input.actionOwner.ownerKind === "result_attempt" &&
    (state.deliverableReviewOwner?.kind !== "result_attempt" ||
      state.deliverableReviewOwner.id !== input.actionOwner.ownerId)
  ) {
    throw new Error("terminal Result attempt owner is stale");
  }
  await assertTerminalEvidence(tx, task, input);
  if (input.proposal.closure.outcome === "success" && unsettledHeads) {
    const direct =
      task.kind === "collab" ||
      input.proposal.closure.cause === "conversation" ||
      input.closingResult !== undefined ||
      (input.proposal.closure.cause === "user" && closesWithoutResult(task));
    const matchedMerge =
      input.proposal.closure.cause === "pr_merged" &&
      effects.some((effect) => effect.kind === "provider_merge_reconcile");
    if (!direct && !matchedMerge)
      throw new Error(
        "success close requires settled staged memories or an armed memory application",
      );
  }
  if (task.kind === "goal" && input.proposal.closure.outcome === "success") {
    const matchedMerge =
      input.proposal.closure.cause === "pr_merged" &&
      effects.some((effect) => effect.kind === "provider_merge_reconcile");
    if (!matchedMerge) await assertGoalDocumentsSettledForSuccess(tx, task.id, state.cycle);
  }
  const patch = {
    ...questionClosure.patch,
    ...validationCancellation.patch,
    ...buildTerminalClosePatch(state, input.proposal),
  };
  const [recoveryCoordinator] =
    task.codeTarget &&
    input.proposal.closure.outcome === "abandoned" &&
    input.proposal.closure.cause === "user" &&
    lifecycleSource(input.ingress) === "user"
      ? await tx
          .select({ errorType: agents.errorType, state: agents.state })
          .from(agents)
          .where(and(eq(agents.taskId, task.id), eq(agents.wireName, "coordinator")))
          .limit(1)
      : [];
  const codeTargetRecoveryReopen =
    task.codeTarget !== null &&
    input.proposal.closure.outcome === "abandoned" &&
    input.proposal.closure.cause === "user" &&
    lifecycleSource(input.ingress) === "user" &&
    (task.codeTargetPushRefusedAt !== null ||
      (recoveryCoordinator?.state === "errored" &&
        recoveryCoordinator.errorType === "code_target_spawn_refused"));
  const effectIntents = preallocateEffectIntents(effects);
  const appended = await appendAndProjectTaskLifecycle(tx, {
    taskId: input.taskId,
    lockedTaskPrefix,
    useTerminalTaskPrefixForHooks: input.memberMergeReceiptId ? true : undefined,
    dedupeKey: lifecycleCommandDedupeKey(input.commandId),
    previousLifecycleEventId: stateRow.lastLifecycleEventId,
    source: lifecycleSource(input.ingress),
    payload:
      input.proposal.closure.outcome === "success"
        ? {
            type: "TaskCompleted",
            command:
              input.ingress === "browser" ? browserCommandMetadata(input.commandId) : undefined,
            cycle: state.cycle,
            cause: input.proposal.closure.cause,
            ...(input.providerOccurredAt
              ? { providerOccurredAt: input.providerOccurredAt.toISOString() }
              : {}),
            ...(input.closingResult ? { closingResult: input.closingResult } : {}),
          }
        : input.proposal.closure.outcome === "abandoned"
          ? {
              type: "TaskCancelled",
              ...(codeTargetRecoveryReopen ? { codeTargetRecoveryReopen: true as const } : {}),
              cycle: state.cycle,
              cause: input.proposal.closure.cause,
              ...(input.providerOccurredAt
                ? { providerOccurredAt: input.providerOccurredAt.toISOString() }
                : {}),
            }
          : {
              type: "TaskFailed",
              cycle: state.cycle,
              cause: input.proposal.closure.cause,
              ...(terminalFailureReason === null ? {} : { failureReason: terminalFailureReason }),
            },
    lockOwners: () =>
      Promise.resolve({
        currentPlanId: state.currentPlanId,
        activePlanValidationRoundId: state.activePlanValidationRoundId,
        currentResultId: null,
        currentResultAttemptId:
          state.deliverableReviewOwner?.kind === "result_attempt"
            ? state.deliverableReviewOwner.id
            : null,
        activeResultValidationRoundId: state.activeResultValidationRoundId,
        currentRepositoryHead: null,
      }),
    onApplied: async (ownerTx, event) => {
      if (input.participantUserId)
        await recordHumanTaskAction(ownerTx, {
          taskId: task.id,
          userId: input.participantUserId,
          task,
        });
      const dispatchRuntimeIds = await taskDispatchRuntimeIds(ownerTx, task.id);
      await applyTaskOwnerMutations(ownerTx, task, ownerMutations);
      // A successful or cancelled close drops the task's input queue, so an
      // input whose delivery is still unknown is owed to nobody. A failed close
      // keeps both for the retry reopen.
      const retiredInputs =
        input.proposal.closure.outcome === "error"
          ? []
          : await retireAmbiguousRuntimeInputsOnClose(ownerTx, task.id);
      // Retry belongs to an open task, including agents with no teardown effect.
      const clearedRetries = clearRetryMarkers
        ? await ownerTx
            .update(agents)
            .set(CLEARED_RETRY_MARKER)
            .where(and(eq(agents.taskId, task.id), hasRetryMarker))
            .returning({ id: agents.id })
        : [];
      const sources = new Set(taskEntitySourcesForOwnerMutations(ownerMutations));
      if (clearedRetries.length > 0) {
        sources.add("agents.live");
        sources.add("agents.status");
      }
      if (retiredInputs.length > 0) sources.add("task_effects.runtime_input");
      if (sources.size > 0)
        collectTaskEntitySources(ownerTx, task.id, [...sources], (root, sources, authority) =>
          publishTaskEntitySources(root, [{ taskId: task.id, sources }], authority),
        );
      await resolveTaskPlanNotifications(ownerTx, task.id);
      if (lockedResultCancellation) {
        await applyLockedValidationCancellation(ownerTx, lockedResultCancellation, event.createdAt);
      }
      for (const notificationId of validationCancellation.pendingInputNotificationIds) {
        await deleteExactUndeliveredValidationInput(ownerTx, {
          taskId: input.taskId,
          notificationId,
        });
      }
      if (replacementRelease) await replacementRelease.clearCarry(ownerTx, event.createdAt);
      if (input.cleanup?.purgeSessions && cleanupOwners.length > 0) {
        await ownerTx
          .update(agents)
          .set({
            sessionId: null,
            sessionProvisional: false,
            promptSnapshot: null,
            promptSnapshotFingerprint: null,
          })
          .where(
            and(
              eq(agents.taskId, task.id),
              inArray(
                agents.id,
                cleanupOwners.map((owner) => owner.id),
              ),
            ),
          );
      }
      await settleTaskPauseOwnersForTerminalInTransaction(ownerTx, task.id);
      const parsedState: TaskState = taskStateSchema.parse({
        ...state,
        ...patch,
        revision: state.revision + 1,
        transitionId: event.id,
        phaseChangedAt: event.createdAt,
        finishedAt: event.createdAt,
        pausedAt: null,
        pausedBy: null,
      });
      await ownerTx
        .update(taskStates)
        .set({ lifecycleVersion: parsedState.revision })
        .where(eq(taskStates.taskId, task.id));
      registerTaskCardUpsert(ownerTx, { projectId: task.projectId, taskId: task.id });
      const armed = await armLifecycleEffects(
        ownerTx,
        { taskId: task.id, lifecycleEventId: event.id, originCycle: state.cycle },
        effectIntents,
      );
      await requestDispatch(ownerTx, dispatchRuntimeIds);
      return {
        value: {
          state: parsedState,
          memberMergeReceiptEffectId: input.memberMergeReceiptId
            ? armed.find(
                (row) =>
                  row.effectKind === "provider_merge_reconcile" &&
                  row.target === input.memberMergeReceiptId,
              )?.id
            : undefined,
        },
        taskViewsChanged: true,
      };
    },
  });
  if (!appended.applied) {
    return {
      id: appended.event.id,
      taskId: task.id,
      eventId: appended.event.id,
      revision: state.revision,
      state,
      replayed: false,
      applied: false,
      effectIds: [],
    };
  }
  const appliedResult = appended.appliedResult;
  if (appliedResult === undefined) throw new Error("terminal lifecycle result is missing");
  if (
    task.parentTaskId !== null &&
    (input.proposal.closure.outcome !== "error" ||
      (replacementRelease !== null && archivesReleasedFailure))
  ) {
    await settleGoalChildInputs(tx, {
      childTaskId: task.id,
      parentTaskId: task.parentTaskId,
      projectId: task.projectId,
      hasPendingInputs: lockedTask.hasPendingInputs,
      hasQuestions: lockedTask.hasQuestions,
    });
  }
  await armTerminalTransactionHooks(
    tx,
    task,
    appliedResult.state,
    appended.event.id,
    appended.event.createdAt,
    terminalFailureReason ?? undefined,
    effects.find((effect) => effect.kind === "provider_merge_reconcile")?.target,
    input.closingResult,
    reclaimFailedWorktrees,
    input.memberMergeReceiptId !== undefined,
  );
  return {
    id: appended.event.id,
    taskId: task.id,
    eventId: appended.event.id,
    revision: appliedResult.state.revision,
    state: appliedResult.state,
    replayed: false,
    applied: true,
    effectIds: effectIntents.map((effect) => effect.id),
    memberMergeReceiptEffectId: appliedResult.memberMergeReceiptEffectId,
  };
}

export async function runGuardedTerminalCommand(
  db: AppDb | Tx,
  input: GuardedTerminalCommandInput,
): Promise<TaskLifecycleCommandResult> {
  if (!("$client" in db)) return runGuardedTerminalCommandInTransaction(db, input);
  return runGuardedTerminalCommandOnRoot(db, input);
}

async function runGuardedTerminalCommandOnRoot(
  db: AppDb,
  input: GuardedTerminalCommandInput,
): Promise<TaskLifecycleCommandResult> {
  const transact = async (tx: Tx) => {
    // The close cancels running rounds and arms a goal reviewer's stop on
    // the goal, so the goal owner locks before this task.
    await input.beforeTaskLock?.(tx);
    await prelockCancelRoundOwnerTasks(tx, input.taskId);
    return runGuardedTerminalCommandInTransaction(tx, { ...input, beforeTaskLock: undefined });
  };
  if (input.retryLockContention) {
    const result = await withTerminalLeaseNotificationTransaction(db, transact, {
      retryLockContention: true,
    });
    await finishCommittedTerminalCommand(db, input.taskId, result);
    return result;
  }
  for (;;) {
    try {
      const result = await withNotificationPublicationTransaction(db, transact);
      await finishCommittedTerminalCommand(db, input.taskId, result);
      return result;
    } catch (error) {
      if (!(error instanceof TaskTerminalLeaseBusyError)) throw error;
      // The database lease decides eligibility. This delay only avoids a hot
      // retry loop while another exact send owner still holds that lease.
      await waitForDbRetryBackoff(25);
    }
  }
}

/** Publish an already committed terminal command and consume validator purge intents. */
export async function finishCommittedTerminalCommand(
  db: AppDb,
  taskId: string,
  result: TaskLifecycleCommandResult,
): Promise<void> {
  if (!result.replayed && result.applied) {
    const [task] = await db
      .select({ parentTaskId: tasks.parentTaskId, kind: tasks.kind })
      .from(tasks)
      .where(eq(tasks.id, taskId))
      .limit(1);
    if (task && isOrchestrationParentKind(task.kind)) {
      await dispatchPendingGoalCascadeEffects(db, taskId);
    }
    const publicationTaskIds = [taskId, ...(task?.parentTaskId ? [task.parentTaskId] : [])];
    for (const taskId of publicationTaskIds) {
      await publishCommittedTaskMutationWithoutPreImage(db, {
        taskId,
        signals: [{ tag: "taskChanged" }, { tag: "taskListChanged" }],
      });
    }
  }
}

/** Explicit same-task retry/follow-up producer bound to one applied terminal fact. */
export async function runGuardedReopenCommand(
  db: AppDb | Tx,
  input: GuardedReopenCommandInput,
): Promise<TaskLifecycleCommandResult> {
  if (input.cardPublication && "$client" in db)
    throw new Error("deferred reopen card publication requires the owner transaction");
  const run = async (tx: Tx): Promise<TaskLifecycleCommandResult> => {
    await input.beforeTaskLock?.(tx);
    const [task] = await tx
      .select()
      .from(tasks)
      .where(eq(tasks.id, input.taskId))
      .for(TASK_ROW_LOCK)
      .limit(1);
    const [stateRow] = await tx
      .select()
      .from(taskStates)
      .where(eq(taskStates.taskId, input.taskId))
      .for("update")
      .limit(1);
    if (!task || !stateRow) throw new Error("task state not found");
    if (
      input.cardPublication &&
      (input.cardPublication.taskId !== task.id ||
        input.cardPublication.projectId !== task.projectId)
    )
      throw new Error("reopen card reservation belongs to another task");
    if (task.errorArchivedAt !== null) throw new Error("archived task cannot be reopened");
    const [retentionClaim] = await tx
      .select({ taskId: taskRetentionClaims.taskId })
      .from(taskRetentionClaims)
      .where(
        and(
          eq(taskRetentionClaims.taskId, task.id),
          eq(taskRetentionClaims.token, tasks.taskDataRetentionClaimToken),
          sql`${tasks.taskDataRetentionClaimUntil} > clock_timestamp()`,
        ),
      )
      .innerJoin(
        tasks,
        sql`${tasks.id} = coalesce(${taskRetentionClaims.leaseOwnerTaskId}, ${taskRetentionClaims.taskId})`,
      )
      .limit(1);
    if (retentionClaim) throw new Error("task retention cleanup is in progress");
    const state = await taskStateWithExactOwners(tx, stateRow);
    const [recorded] = await tx
      .select()
      .from(events)
      .where(
        and(
          eq(events.taskId, input.taskId),
          eq(events.dedupeKey, lifecycleCommandDedupeKey(input.commandId)),
        ),
      )
      .limit(1);
    if (recorded) {
      if (
        recorded.eventType !== "TaskReopened" ||
        recorded.source !== lifecycleSource(input.ingress)
      ) {
        throw new Error("reopen command id belongs to another lifecycle fact");
      }
      return {
        id: recorded.id,
        taskId: input.taskId,
        eventId: recorded.id,
        revision: state.revision,
        state,
        replayed: true,
        applied: true,
        effectIds: [],
      };
    }
    const replay = await loadTaskLifecycleReplay(tx, task.id);
    const terminalOwner = replay.state.terminalOwner;
    const exactTerminal =
      state.phase === "closed" &&
      terminalOwner?.eventId === input.terminalEventId &&
      ((input.proposal.type === "success_followup" &&
        state.outcome === "success" &&
        terminalOwner.type === "TaskCompleted") ||
        (input.proposal.type === "retry_error" &&
          state.outcome === "error" &&
          terminalOwner.type === "TaskFailed" &&
          ((terminalOwner.fromPhase === "setup" && input.proposal.toPhase === "setup") ||
            (terminalOwner.fromPhase === "plan" && input.proposal.toPhase === "plan") ||
            ((terminalOwner.fromPhase === "execute" || terminalOwner.fromPhase === "assess") &&
              input.proposal.toPhase === "execute"))));
    if (!exactTerminal) {
      throw new Error("task is not eligible for the requested reopen");
    }
    await input.assertReopenOwners?.(tx, task);
    if (input.authenticatedHandoffReturn) {
      if (input.proposal.type !== "success_followup")
        throw new Error("handoff return cannot authorize error retry");
      await validateHandoffReturnEvidence(tx, task.id, input.authenticatedHandoffReturn);
    }
    const ownerMutations = [...(input.ownerMutations ?? [])];
    const effects = preallocateEffectIntents(input.effects ?? []);
    // `afterOwnerMutations` writes follow-up inputs before the new cycle projects.
    await admitClosedTaskInputsForReopen(tx, task.id);
    const appended = await appendAndProjectTaskLifecycle(tx, {
      taskId: task.id,
      dedupeKey: lifecycleCommandDedupeKey(input.commandId),
      previousLifecycleEventId: stateRow.lastLifecycleEventId,
      source: lifecycleSource(input.ingress),
      payload: { type: "TaskReopened", previousCycle: state.cycle, cycle: state.cycle + 1 },
      lockOwners: () =>
        Promise.resolve({
          currentPlanId: state.currentPlanId,
          activePlanValidationRoundId: state.activePlanValidationRoundId,
          currentResultId: null,
          currentResultAttemptId:
            state.deliverableReviewOwner?.kind === "result_attempt"
              ? state.deliverableReviewOwner.id
              : null,
          activeResultValidationRoundId: state.activeResultValidationRoundId,
          currentRepositoryHead: null,
        }),
      onApplied: async (ownerTx, event) => {
        await applyTaskOwnerMutations(ownerTx, task, ownerMutations);
        await input.afterOwnerMutations?.(ownerTx, event);
        await reactivateRoutingClaimsOnReopen(ownerTx, task.id);
        await carryMail(ownerTx, task.id, state.cycle);

        await cancelPriorCycleOpenResultInTransaction(ownerTx, {
          taskId: task.id,
          reopenedCycle: state.cycle + 1,
        });
        await requestCanvasSyncForTasks(ownerTx, [task.id]);
        if ("followupOwner" in input) {
          await ownerTx.insert(taskFollowupCycleOwners).values({
            taskId: task.id,
            cycle: state.cycle + 1,
            agentId: input.followupOwner.agentId,
            executionGeneration: input.followupOwner.executionGeneration,
            branchName: input.followupOwner.branchName,
            closedEventId: input.terminalEventId,
            reopenedEventId: event.id,
          });
        }
        await ownerTx
          .update(plans)
          .set({ isCurrent: false })
          .where(and(eq(plans.taskId, task.id), eq(plans.isCurrent, true)));
        await resolveTaskPlanNotifications(ownerTx, task.id);
        await ownerTx
          .update(validations)
          .set({ reservedRuntimeId: null })
          .where(and(eq(validations.taskId, task.id), eq(validations.status, "running")));
        const parsedState: TaskState = taskStateSchema.parse({
          ...state,
          ...buildTaskReopenPatch({ recorded: false, state }, input.proposal),
          revision: state.revision + 1,
          transitionId: event.id,
          currentPlanId: null,
          activePlanValidationRoundId: null,
          activeResultValidationRoundId: null,
          deliverableReviewOwner: null,
          pendingRuntimeInputEffectIds: [],
          phaseChangedAt: event.createdAt,
          finishedAt: null,
          pausedAt: null,
          pausedBy: null,
        });
        await ownerTx
          .update(taskStates)
          .set({ lifecycleVersion: parsedState.revision })
          .where(eq(taskStates.taskId, task.id));
        if (!input.cardPublication)
          registerTaskCardUpsert(ownerTx, { projectId: task.projectId, taskId: task.id });
        await armLifecycleEffects(
          ownerTx,
          { taskId: task.id, lifecycleEventId: event.id, originCycle: state.cycle + 1 },
          effects,
        );
        return { value: parsedState, taskViewsChanged: true };
      },
    });
    if (!appended.applied) {
      throw new Error("reopen lifecycle fact did not apply");
    }
    const appliedResult = appended.appliedResult;
    if (appliedResult === undefined) throw new Error("reopen lifecycle result is missing");
    return {
      id: appended.event.id,
      taskId: task.id,
      eventId: appended.event.id,
      revision: appliedResult.revision,
      state: appliedResult,
      replayed: false,
      applied: true,
      effectIds: effects.map((effect) => effect.id),
    };
  };
  if (!("$client" in db)) {
    try {
      return await run(db);
    } finally {
      const owners = input.owners;
      if (owners) {
        owners.invalidate(db, "task", input.taskId, "all");
        owners.invalidate(db, "taskState", input.taskId, "all");
        owners.invalidate(db, "taskFacts", input.taskId, "all");
        // Agent lists, joinable roles and the mention witness depend on the phase.
        owners.invalidateKind(db, "memo");
      }
    }
  }
  const result = await withDbRetry(() => withNotificationPublicationTransaction(db, run));
  if (!result.replayed) {
    await publishCommittedTaskMutationWithoutPreImage(db, {
      taskId: input.taskId,
      signals: [{ tag: "taskChanged" }, { tag: "taskListChanged" }, { tag: "agentChanged" }],
    });
  }
  return result;
}
