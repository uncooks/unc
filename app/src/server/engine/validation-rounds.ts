import { childTransitionCompanion, insertChildTransitionCompanion } from "./child-transition";
import { collectPostcommitPublication } from "@/server/scheduler/dispatch-collection";
import { taskChildRouting } from "@/server/engine/child-routing";
import { withDbRetry, LOCK_TIMEOUT_CONTENTION_RETRY } from "@/server/db/retry";
import {
  readTaskExecutionPaused,
  readTaskPauseApplicabilityTaskIds,
} from "@/server/task-state/pause-policy";
import { acquireGoalChildEntry } from "./goal-child-entry";
import { lockGoalChildParentRows } from "./goal-child-locks";
import { requestRuntimeSlotWake } from "@/server/task-state/runtime-slot-wake";
import { recordHumanTaskAction } from "@/server/engine/task-participants";
export { ValidationCancellationConflictError } from "./validation-cancellation-errors";
import { bumpResultCards } from "@/server/db/result-card-bumps";
import { armRestedCoordinatorReviewWakeInTransaction } from "@/server/engine/lifecycle";
import {
  armGoalChildPlanHold,
  dispatchGoalPlanReview,
  isGoaliePlanHoldGate,
} from "@/server/engine/goal-plan-review";
import * as goalBridgeModule from "@/server/engine/goal-bridge";
import { isGoalBackedReviewPass } from "./goal-review-pass";
import type { GoalPlanAuthority } from "./goal-plan-validation";
import { ValidationCancellationConflictError } from "./validation-cancellation-errors";
import {
  isRootCollabTask,
  lockRootCollabTaskRows,
  lockTaskBatch,
  parentFirstTaskOrder,
} from "@/server/task-state/task-batch-locks";
import { armTaskQuiescence } from "@/server/scheduler/due-work-producers";
import { lockRuntimeAuthorityGates } from "@/server/runtime/authority-gate";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import type { ProviderTerminalTaskLock } from "@/server/engine/results/provider-terminal";
import { readLifecycleOwnerIds } from "@/server/engine/task-owner-state";
import { strandedRepairEpisodeValues } from "@/server/scheduler/stranded-retry";
import { assertChatRoutingActive } from "@/server/engine/chat-routing-context";
import { requestTaskDispatch } from "@/server/engine/scheduler-dispatch";
import { renewReleasedPush } from "./git-push-requests";
import { dbNow } from "@/server/db/sql-clock";
import { buildTaskPath } from "@/server/routing/task-url";
import type { RuntimeStageResult } from "@/server/scheduler/types";
import {
  collectNotificationPublicationKeys,
  raiseNotification,
  resolveNotificationSubjects,
  resolveStaleMergeNotificationsForTask,
  withNotificationPublicationTransaction,
} from "@/server/notifications/notifications";
import {
  captureValidationEntityPublication,
  enclosedValidationEntityPublication,
  type ValidationEntityPublication,
} from "@/server/engine/validation-entity-publication";
import type { TaskEntityDependencySource } from "@/server/task-state/entity-dependencies";
import {
  armValidationCancellationNoticeInTransaction,
  validationCancellationHeader,
} from "@/server/engine/validation-cancellation-notice";
import { validationAssignment } from "@/server/engine/validation-assignment";
import { lockExecutingGoal } from "@/server/task-state/goal-execution";
import {
  and,
  count,
  eq,
  exists,
  gt,
  inArray,
  like,
  isNull,
  max,
  ne,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { alias, type AnyPgColumn } from "drizzle-orm/pg-core";
import { ulid } from "ulid";
import { insertPendingAgentInput, type EventRow } from "@/server/engine/pending-input-insert";
import { closedTaskAdmitsPendingInput } from "@/server/engine/closed-task-input-admission";
import { insertTaskEventRow, publishInsertedTaskEvent } from "@/server/engine/events";
import { automaticRecoveryRefusal, validatorRecycleStopArmed } from "@/server/db/lifecycle";
import { stableOwnerId } from "@/server/engine/plan-validation";
import { formatValidationQuestionLine } from "@/server/engine/messages";
import { formatValidationFindingRef, formatValidationRef } from "@/lib/unc-ref";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  events,
  findingDecisions,
  ownerNotificationIntents,
  pendingAgentInputs,
  plans,
  projects,
  resultAttempts,
  resultValidationLinks,
  roles,
  runtimes,
  taskResults,
  taskStates,
  tasks,
  todos,
  validationFindings,
  workflows,
  validationRounds,
  validations,
  type ValidationRequesterKind,
  type ValidationSettlementDeliveryFindingPayload,
  type ValidationKind,
  type ValidationStatus,
} from "@/server/db/schema";
import { McpToolError } from "@/server/engine/mcp-tool-error";
import { formatValidationFindingIds } from "@/server/engine/validation-artifacts";
import { describeDbError } from "@/server/db/error";
import {
  closeOrdinaryFindingsOnAcceptance,
  settleFindingsOnPlanApproval,
  openSevereFindingsForKind,
  settlementHeldFindingsForTarget,
  validationTargetGateState,
} from "@/server/engine/findings";
import { loadSubmissionOutlook } from "@/server/engine/submission-outlook";
import { userLineageSql, validationBudgetState } from "@/server/engine/validation-budget";
import { allocateTaskOwnedProjectSerial } from "@/server/engine/serials";
import {
  validatorTopologyFor,
  normalizeValidatorRoleSlug,
  validatorAdmissionRefusal,
  validatorRetryParked,
  validatorBusyPass,
} from "@/server/engine/validator-selection";
import {
  acquireValidatorInstance,
  GOALIE_LIVE_AGENT_CAP,
  goalAgentCapRefusal,
  liveGoalAgentIds,
  prepareValidatorInstance,
  type PreparedValidatorInstance,
} from "@/server/engine/goal-validator-instances";
import { appendAndProjectTaskLifecycle } from "@/server/lifecycle/projector";
import {
  armOriginKeyEffects,
  armOriginKeyEffectSets,
  preallocateEffectIntents,
  stableTaskEffectOriginKey,
} from "@/server/task-state/effects/arm";
import {
  lockRuntimeCapacity,
  reserveRuntimeSlotsAllOrNothing,
} from "@/server/task-state/runtime-capacity";
import type { Tx } from "@/server/task-state/tx";
import {
  associateWireframeReferencesInTransaction,
  unavailableForwardedWireframeRefsInTransaction,
} from "@/server/engine/wireframe-ref-ingress";
/* oxlint-disable unc/no-owner-write-outside-task-boundary */
import type { TaskState } from "@/lib/task-state/state";
import type { TaskOwnerMutation } from "@/server/task-state/owner-mutations";
import type { TaskEffectIntent } from "@/server/task-state/effects/intents";
import {
  armSpawnForQueuedInputInTransaction,
  armedSpawnFromQueuedInputRoute,
  dispatchQueuedInputAfterCommit,
  dispatchQueuedInputOwnerRoute,
  publishAndDispatchArmedSpawns,
  type ArmedAgentSpawnRepair,
} from "@/server/engine/spawn-repair";
import { requestPendingInputDrain } from "@/server/engine/delivery";
import {
  pendingInputTerminalRemovalIdentity,
  terminallyRemovePendingInput,
  terminallyRemovePendingInputs,
} from "@/server/engine/pending-input-outbox";
import { armResultPublicationRequested } from "@/server/engine/results/publication-request";
import { queuedPassOpenSql, validatorTakesPassSql } from "@/server/engine/deferred-validation-sql";
import { refuseManualResultValidationWhileDeferred } from "@/server/engine/results/deferred-round-state";
import { freezeDocumentAwareInput } from "@/server/engine/document-manifest";
import { getCoordinatorAgentForTask } from "@/server/engine/coordinator";
import { buildSystemInputPayload } from "@/server/engine/system-input-payload";

/* oxlint-disable unc/no-owner-write-outside-task-boundary */

/* oxlint-disable unc/no-owner-write-outside-task-boundary */

const WRITABLE_HOST_VALIDATION_REQUIRED =
  "Code validation requires both coordinator and validator on writable host snapshots; code changes need a separate development task created by a project member.";

/** `lock_not_available`, raised by a `NOWAIT` row lock. */
const LOCK_NOT_AVAILABLE = "55P03";

export type ValidationRoundTarget =
  | { kind: "plan"; taskId: string; planId: string }
  | { kind: "result"; taskId: string; resultId: string; attemptId: string };

export interface ValidationRoundRequester {
  kind: ValidationRequesterKind;
  validatorOwnerTaskId: string;
  requestedByAgentId?: number;
  requesterUserId?: string;
  requesterTaskId?: string;
}

export interface ValidationRoundPass {
  roleSlug?: string;
  assignment: string;
  purpose?: "fresh" | "reverify";
  reverifyValidationId?: string;
  requester?: ValidationRoundRequester;
  lineageRootFindingIds?: readonly string[];
  /**
   * The prepared role instance this fresh pass runs on. Without it the
   * admission transaction prepares one from `roleSlug` or the default role. A
   * goalie pass sets it, and it counts against the goal's live-agent cap.
   */
  provision?: PreparedValidatorInstance;
}

export interface OpenValidationRoundInput {
  participantUserId?: string;
  goalPlanAuthority?: GoalPlanAuthority;
  target: ValidationRoundTarget;
  requester: ValidationRoundRequester;
  passes: readonly ValidationRoundPass[];
  commandId?: string;
}

export interface OpenValidationRoundResult {
  replayed?: boolean;
  existingValidationId?: string;
  roundId: string;
  validations: readonly (
    | {
        status: "running" | "queued";
        validationId: string;
        todoId: string;
        roleSlug: string;
        validatorAgentId: number;
        validatorWireName: string;
      }
    | {
        status: "unavailable";
        validationId: string;
        todoId: null;
        roleSlug: string;
        validatorAgentId: number | null;
        validatorWireName: string | null;
      }
  )[];
  /**
   * Spawn owners armed with the assignments whose validator had no process.
   * The caller that owns the commit boundary publishes and dispatches them
   * (`publishAndDispatchArmedSpawns`) after the round commits.
   */
  armedSpawns: readonly ArmedAgentSpawnRepair[];
  /**
   * The assignments' transcript rows. The same caller publishes them, in this
   * order, right before the spawns: a validator prompt nobody publishes is one
   * a live reader can never ask for again.
   */
  assignmentEvents: readonly EventRow[];
}

export class ValidationRoundRefusalError extends McpToolError {
  constructor(message: string) {
    super(message);
    this.name = "ValidationRoundRefusalError";
  }
}

function ownerSnapshot(target: ValidationRoundTarget, roundId: string) {
  return {
    currentPlanId: target.kind === "plan" ? target.planId : null,
    activePlanValidationRoundId: target.kind === "plan" ? roundId : null,
    currentResultId: target.kind === "result" ? target.resultId : null,
    currentResultAttemptId: target.kind === "result" ? target.attemptId : null,
    activeResultValidationRoundId: target.kind === "result" ? roundId : null,
    currentRepositoryHead: null,
  };
}

async function inTransaction<T>(db: AppDb | Tx, run: (tx: Tx) => Promise<T>): Promise<T> {
  return "$client" in db ? withNotificationPublicationTransaction(db, run) : run(db);
}

type OwnerClosurePatch = Partial<
  Pick<
    TaskState,
    | "activePlanValidationRoundId"
    | "activeResultValidationRoundId"
    | "activity"
    | "attention"
    | "pendingUserQuestionIds"
  >
>;

export interface ExactTodoClosure {
  todoId: string;
  expectedResolution: string | null;
  expectedCompletedAt: Date | null;
  resolution: string;
  completedAt: Date;
}

export interface ExactValidationClosure {
  validationId: string;
  status: Extract<ValidationStatus, "queued" | "running">;
  validatorExecutionGeneration: number;
  completedAt: Date;
}

export interface ActiveValidationCancellation {
  mutations: TaskOwnerMutation[];
  validationClosures: ExactValidationClosure[];
  todoClosures: ExactTodoClosure[];
  pendingInputNotificationIds: string[];
  effects: TaskEffectIntent[];
  /**
   * Live validators of the cancelled passes that live in another task (a goal
   * reviewer). Their stops belong to that task; the caller arms them with
   * `armValidatorRecycleStops` in the same transaction.
   */
  ownerTaskValidatorStops: ValidatorRecycleStop[];
  patch: OwnerClosurePatch;
  cancelled: readonly {
    id: string;
    kind: "plan" | "result";
    attempt: number;
    validatorAgentId: number | null;
  }[];
}

type ExactValidationOwnerKind = "plan" | "validation" | "todo" | "pending_input";

export class ExactPlanApprovalOwnerConflictError extends Error {
  constructor(
    readonly ownerKind: ExactValidationOwnerKind,
    readonly ownerId: string,
    readonly taskId: string,
  ) {
    super(`${ownerKind} owner ${ownerId} changed before task ${taskId} could approve its Plan`);
    this.name = "ExactPlanApprovalOwnerConflictError";
  }
}

function nullablePredicate(column: AnyPgColumn, value: Date | string | null) {
  return value === null ? isNull(column) : eq(column, value);
}

/** Lock validator agents named by the exact active refs before domain owners. */
export async function lockActiveValidationAgents(
  tx: Tx,
  taskId: string,
  _state: TaskState,
): Promise<void> {
  const rows = await tx
    .select({ validatorAgentId: validations.validatorAgentId })
    .from(validations)
    .innerJoin(validationRounds, eq(validationRounds.id, validations.roundId))
    .where(
      and(
        eq(validationRounds.taskId, taskId),
        eq(validationRounds.status, "running"),
        inArray(validations.status, ["queued", "running"]),
      ),
    );
  const agentIds = [...new Set(rows.flatMap((row) => row.validatorAgentId ?? []))].sort(
    (left, right) => left - right,
  );
  if (agentIds.length === 0) return;
  await tx
    .select({ id: agents.id })
    .from(agents)
    .where(inArray(agents.id, agentIds))
    .orderBy(agents.id)
    .for("update");
}

export async function buildActiveValidationCancellation(
  db: AppDb | Tx,
  taskId: string,
  state: TaskState,
  reason: string,
  now: Date,
  options?: { targetKinds?: readonly ("plan" | "result")[] },
): Promise<ActiveValidationCancellation> {
  const activeValidations = await db
    .select({ validation: validations })
    .from(validations)
    .innerJoin(validationRounds, eq(validationRounds.id, validations.roundId))
    .where(
      and(
        eq(validationRounds.taskId, taskId),
        eq(validationRounds.status, "running"),
        ...(options?.targetKinds === undefined
          ? []
          : [inArray(validationRounds.targetKind, options.targetKinds)]),
        inArray(validations.status, ["queued", "running"]),
      ),
    );
  const mutations: TaskOwnerMutation[] = [];
  const validationClosures: ExactValidationClosure[] = [];
  const todoClosures: ExactTodoClosure[] = [];
  const pendingInputNotificationIds: string[] = [];
  const effects: TaskEffectIntent[] = [];
  const ownerTaskValidatorStops: ValidatorRecycleStop[] = [];
  const cancelled: ActiveValidationCancellation["cancelled"][number][] = [];
  for (const { validation } of activeValidations) {
    if (validation.status !== "running" && validation.status !== "queued") {
      throw new Error(`active validation ${validation.id} is not running`);
    }
    const observedStatus = validation.status;
    mutations.push({
      ownerKind: "validation",
      ownerId: validation.id,
      expected: {
        status: observedStatus,
        validatorExecutionGeneration: validation.validatorExecutionGeneration,
        completedAt: null,
      },
      changes: {
        status: "cancelled",
        reservedRuntimeId: null,
        validatorExecutionGeneration: validation.validatorExecutionGeneration,
        completedAt: now,
      },
    });
    validationClosures.push({
      validationId: validation.id,
      status: observedStatus,
      validatorExecutionGeneration: validation.validatorExecutionGeneration,
      completedAt: now,
    });
    pendingInputNotificationIds.push(`validation:${validation.id}:assignment`);
    if (validation.assignmentTodoId !== null) {
      const [todo] = await db
        .select({
          completed: todos.completed,
          resolution: todos.resolution,
          completedAt: todos.completedAt,
        })
        .from(todos)
        .where(and(eq(todos.taskId, taskId), eq(todos.id, validation.assignmentTodoId)))
        .limit(1);
      if (todo?.completed === false) {
        const closure = {
          todoId: validation.assignmentTodoId,
          expectedResolution: todo.resolution,
          expectedCompletedAt: todo.completedAt,
          resolution: reason,
          completedAt: now,
        };
        todoClosures.push(closure);
        mutations.push({
          ownerKind: "todo",
          ownerId: closure.todoId,
          expected: {
            completed: false,
            resolution: closure.expectedResolution,
            completedAt: closure.expectedCompletedAt,
          },
          changes: { completed: true, resolution: reason, completedAt: now },
        });
      }
    }
    if (validation.validatorAgentId !== null) {
      const [agent] = await db
        .select({
          taskId: agents.taskId,
          runtimeId: agents.runtimeId,
          executionGeneration: agents.executionGeneration,
          turnIncarnationId: agents.turnIncarnationId,
          validatorRecycleToken: agents.validatorRecycleToken,
          validatorRecycleStopConfirmedAt: agents.validatorRecycleStopConfirmedAt,
        })
        .from(agents)
        .where(eq(agents.id, validation.validatorAgentId))
        .limit(1);
      const executionPaused = await readTaskExecutionPaused(db, {
        taskId,
        agentId: validation.validatorAgentId,
      });
      if (
        !executionPaused &&
        agent?.runtimeId &&
        agent.turnIncarnationId &&
        agent.taskId !== taskId &&
        validation.status === "running" &&
        validation.roundId !== null &&
        agent.executionGeneration === validation.validatorExecutionGeneration &&
        !ownerTaskValidatorStops.some((stop) => stop.validator.id === validation.validatorAgentId)
      ) {
        ownerTaskValidatorStops.push({
          roundId: validation.roundId,
          validator: {
            ...agent,
            id: validation.validatorAgentId,
            runtimeId: agent.runtimeId,
            turnIncarnationId: agent.turnIncarnationId,
          },
        });
      } else if (
        !executionPaused &&
        agent?.runtimeId &&
        agent.turnIncarnationId &&
        agent.taskId === taskId &&
        agent.executionGeneration === validation.validatorExecutionGeneration &&
        !effects.some(
          (effect) =>
            effect.kind === "runtime_stop" && effect.target === String(validation.validatorAgentId),
        )
      ) {
        effects.push({
          kind: "runtime_stop",
          target: String(validation.validatorAgentId),
          payload: { reason },
          runtimeOwner: {
            runtimeId: agent.runtimeId,
            agentId: String(validation.validatorAgentId),
            executionGeneration: validation.validatorExecutionGeneration,
            spawnIncarnationId: agent.turnIncarnationId,
          },
        });
      }
    }
    cancelled.push({
      id: validation.id,
      kind: validation.kind,
      attempt: validation.attempt,
      validatorAgentId: validation.validatorAgentId,
    });
  }
  return {
    mutations,
    validationClosures,
    todoClosures,
    pendingInputNotificationIds,
    effects,
    ownerTaskValidatorStops,
    cancelled,
    patch: {
      activePlanValidationRoundId: null,
      activeResultValidationRoundId: null,
      activity: state.activity.filter(
        (item) => item !== "plan_validation" && item !== "code_validation",
      ),
    },
  };
}

/** Close only the exact open todo row observed during owner locking. */
export async function closeExactTodoOwner(
  tx: Tx,
  taskId: string,
  closure: ExactTodoClosure,
): Promise<void> {
  const updated = await tx
    .update(todos)
    .set({ completed: true, resolution: closure.resolution, completedAt: closure.completedAt })
    .where(
      and(
        eq(todos.id, closure.todoId),
        eq(todos.taskId, taskId),
        eq(todos.completed, false),
        nullablePredicate(todos.resolution, closure.expectedResolution),
        nullablePredicate(todos.completedAt, closure.expectedCompletedAt),
      ),
    )
    .returning({ id: todos.id });
  if (updated.length !== 1)
    throw new ExactPlanApprovalOwnerConflictError("todo", closure.todoId, taskId);
  collectNotificationPublicationKeys(
    tx,
    await resolveNotificationSubjects(tx, [`todo:${closure.todoId}`]),
  );
}

/** Drop an undelivered validation assignment without touching other pending inputs. */
export async function deleteExactUndeliveredValidationInput(
  tx: Tx,
  input: { taskId: string; notificationId: string },
): Promise<void> {
  const [pending] = await tx
    .select({
      id: pendingAgentInputs.id,
      deliveryAttemptId: pendingAgentInputs.deliveryAttemptId,
      sentSpawnIncarnationId: pendingAgentInputs.sentSpawnIncarnationId,
    })
    .from(pendingAgentInputs)
    .where(
      and(
        eq(pendingAgentInputs.taskId, input.taskId),
        eq(pendingAgentInputs.notificationId, input.notificationId),
        isNull(pendingAgentInputs.dispatchClaimedAt),
      ),
    )
    .for("update")
    .limit(1);
  if (!pending) return;
  await terminallyRemovePendingInput(tx, {
    identity: pendingInputTerminalRemovalIdentity(pending),
    reason: "dropped",
    cause: "refused",
  });
}

export type ValidationCancellationPolicy =
  | "standalone_exact_round"
  | "plan_decision_exact_round"
  | "result_changes_exact_round"
  | "obsolete_target_wide";

export type ValidationCancellationTargetWitness =
  | { kind: "plan"; taskId: string; planId: string }
  | { kind: "result"; taskId: string; resultId: string; attemptId: string };

export interface StandaloneValidationCancellationIdentity {
  commandId: string;
  requestHash: string;
}

export interface ValidationCancellationRequest {
  roundId: string;
  target: ValidationCancellationTargetWitness;
  policy: ValidationCancellationPolicy;
  reason: string;
  /** Closed reason written on the selected findings. Defaults to `cancelled`. */
  findingClosedReason?: "cancelled" | "accepted";
  /** Replanning retains finding decisions and covers cancellation in its own notice. */
  replanning?: boolean;
  replay?: StandaloneValidationCancellationIdentity;
}

/**
 * `result_changes_exact_round` selects only the findings its round's passes
 * reported. The other policies also select findings assigned to the target
 * passes for re-verification.
 */
function selectsReverifiedFindings(policy: ValidationCancellationPolicy): boolean {
  return policy !== "result_changes_exact_round";
}

type CapturedPendingInput = Pick<
  typeof pendingAgentInputs.$inferSelect,
  "id" | "deliveryAttemptId" | "sentSpawnIncarnationId"
>;

const validationRemovalLocksBrand = Symbol("ValidationRemovalLocks");
export interface ValidationRemovalLocks {
  readonly [validationRemovalLocksBrand]: true;
  holdsInput(tx: Tx, inputId: string): boolean;
  holdsAgent(tx: Tx, agentId: number): boolean;
}

export interface LockedValidationCancellation {
  request: ValidationCancellationRequest;
  round: typeof validationRounds.$inferSelect;
  targetPasses: readonly (typeof validations.$inferSelect)[];
  livePasses: readonly (typeof validations.$inferSelect)[];
  validatorAgents: readonly (typeof agents.$inferSelect)[];
  validatorOwnerCycles: ReadonlyMap<string, number>;
  validatorOwnerPhases: ReadonlyMap<string, (typeof taskStates.$inferSelect)["phase"]>;
  assignmentTodos: readonly (typeof todos.$inferSelect)[];
  pendingInputs: readonly CapturedPendingInput[];
  removalLocks?: ValidationRemovalLocks;
  findings: readonly (typeof validationFindings.$inferSelect)[];
  lineageRoots: readonly (typeof validationFindings.$inferSelect)[];
  decisions: readonly (typeof findingDecisions.$inferSelect)[];
  notificationIntents: readonly (typeof ownerNotificationIntents.$inferSelect)[];
  unrelatedCurrentPassValidatorAgentIds: readonly number[];
}

export interface ValidationCancellationPrelock {
  request: ValidationCancellationRequest;
  prefixTaskIds: readonly string[];
  validatorAgents: readonly (typeof agents.$inferSelect)[];
}
const terminalValidationPrelockTransactions = new WeakMap<ValidationCancellationPrelock, Tx>();

export interface ValidationCancellationResult extends ValidationRoundSettlement {
  replayed: boolean;
  cancelledValidationIds: string[];
  closedFindingIds: string[];
  recycledValidatorAgentIds: number[];
}

/** Names how `round` stopped matching the cancellation witness, or `null` when it matches. */
function cancellationTargetMismatch(
  request: ValidationCancellationRequest,
  round: typeof validationRounds.$inferSelect | undefined,
): string | null {
  const target = request.target;
  if (!round) return `Validation round ${request.roundId} not found`;
  if (round.taskId !== target.taskId)
    return `Validation round ${round.id} belongs to task ${round.taskId}, not ${target.taskId}`;
  if (target.kind === "plan") {
    if (round.targetKind !== "plan")
      return `Validation round ${round.id} validates a ${round.targetKind}, not plan ${target.planId}`;
    if (round.planId !== target.planId)
      return `Validation round ${round.id} no longer targets plan ${target.planId} (now ${round.planId ?? "none"})`;
    return null;
  }
  if (round.targetKind !== "result")
    return `Validation round ${round.id} validates a ${round.targetKind}, not result ${target.resultId}`;
  if (round.resultId !== target.resultId)
    return `Validation round ${round.id} no longer targets result ${target.resultId} (now ${round.resultId ?? "none"})`;
  if (round.attemptId !== target.attemptId)
    return `Validation round ${round.id} no longer targets result attempt ${target.attemptId} (now ${round.attemptId ?? "none"})`;
  return null;
}

function includesEveryNumber(values: readonly number[], required: readonly number[]): boolean {
  const valueSet = new Set(values);
  return required.every((value) => valueSet.has(value));
}

function pendingInputIdentity(row: CapturedPendingInput) {
  return pendingInputTerminalRemovalIdentity(row);
}

function cancellationRequestShapeError(request: ValidationCancellationRequest): string | null {
  if (request.policy === "standalone_exact_round" && request.replay === undefined) {
    return "standalone cancellation requires replay identity";
  }
  if (request.policy !== "standalone_exact_round" && request.replay !== undefined) {
    return "replay identity is reserved for standalone cancellation";
  }
  return null;
}

function assertCancellationRequestShape(request: ValidationCancellationRequest): void {
  const error = cancellationRequestShapeError(request);
  if (error !== null) throw new ValidationCancellationConflictError(error);
}

export interface ValidationCancellationOwnerHints {
  prefixTaskIds: string[];
  validatorAgentIds: number[];
  /** Hinted validators that live in the target task; they lock after it. */
  targetTaskValidatorAgentIds: number[];
  validatorRuntimeIds: string[];
}

/**
 * Read, without locking, the owners a cancellation of `request` will lock:
 * the goal task and the validator agents' tasks (`prefixTaskIds`, sorted,
 * target excluded), the validator agents, the subset of them that lives in
 * the target task, and their runtimes.
 */
async function tryReadValidationCancellationOwnerHints(
  tx: AppDb | Tx,
  request: ValidationCancellationRequest,
  projectOwners = false,
): Promise<{ owners: ValidationCancellationOwnerHints } | { refusal: string }> {
  const invalidRequest = cancellationRequestShapeError(request);
  if (invalidRequest !== null) return { refusal: invalidRequest };
  const projection = projectOwners
    ? await tx
        .select({
          round: validationRounds,
          target: { id: tasks.id, goalTaskId: tasks.goalTaskId },
          validatorAgentId: validations.validatorAgentId,
          agent: { id: agents.id, taskId: agents.taskId, runtimeId: agents.runtimeId },
        })
        .from(validationRounds)
        .leftJoin(tasks, eq(tasks.id, request.target.taskId))
        .leftJoin(
          validations,
          and(
            eq(validations.roundId, validationRounds.id),
            inArray(validations.status, ["queued", "running"]),
          ),
        )
        .leftJoin(agents, eq(agents.id, validations.validatorAgentId))
        .where(eq(validationRounds.id, request.roundId))
    : undefined;
  const roundHint = projection
    ? projection[0]?.round
    : (
        await tx
          .select()
          .from(validationRounds)
          .where(eq(validationRounds.id, request.roundId))
          .limit(1)
      )[0];
  const hintMismatch = cancellationTargetMismatch(request, roundHint);
  if (hintMismatch !== null || !roundHint) {
    return { refusal: hintMismatch ?? `Validation round ${request.roundId} not found` };
  }
  const hintedLivePasses =
    projection ??
    (
      await tx
        .select({ status: validations.status, validatorAgentId: validations.validatorAgentId })
        .from(validations)
        .where(eq(validations.roundId, roundHint.id))
    ).filter((pass) => pass.status === "queued" || pass.status === "running");
  const hintedAgentIds = [
    ...new Set(hintedLivePasses.flatMap((pass) => pass.validatorAgentId ?? [])),
  ].sort((left, right) => left - right);
  const hintedAgents = projection
    ? [
        ...new Map(
          projection.flatMap(({ agent }) => (agent ? [[agent.id, agent] as const] : [])),
        ).values(),
      ]
    : hintedAgentIds.length === 0
      ? []
      : await tx
          .select({ id: agents.id, taskId: agents.taskId, runtimeId: agents.runtimeId })
          .from(agents)
          .where(inArray(agents.id, hintedAgentIds));
  const targetTaskHint = projection
    ? projection[0]?.target
    : (
        await tx
          .select({ goalTaskId: tasks.goalTaskId })
          .from(tasks)
          .where(eq(tasks.id, request.target.taskId))
          .limit(1)
      )[0];
  if (!targetTaskHint) return { refusal: "validation task not found" };

  const prefixTaskIds = [
    ...new Set(
      [targetTaskHint.goalTaskId, ...hintedAgents.map((agent) => agent.taskId)].flatMap((taskId) =>
        taskId === null || taskId === request.target.taskId ? [] : [taskId],
      ),
    ),
  ].sort();
  return {
    owners: {
      prefixTaskIds,
      validatorAgentIds: hintedAgentIds,
      targetTaskValidatorAgentIds: hintedAgents
        .filter((agent) => agent.taskId === request.target.taskId)
        .map((agent) => agent.id)
        .sort((left, right) => left - right),
      validatorRuntimeIds: [
        ...new Set(hintedAgents.flatMap((agent) => agent.runtimeId ?? [])),
      ].sort(),
    },
  };
}

export async function readValidationCancellationOwnerHints(
  tx: AppDb | Tx,
  request: ValidationCancellationRequest,
): Promise<ValidationCancellationOwnerHints> {
  const result = await tryReadValidationCancellationOwnerHints(tx, request);
  if ("refusal" in result) throw new ValidationCancellationConflictError(result.refusal);
  return result.owners;
}

/** Re-read cancellation owners after taking the target task lock. */
export async function validationCancellationPrelockMatches(
  tx: Tx,
  request: ValidationCancellationRequest,
  prelock: ValidationCancellationPrelock,
): Promise<boolean> {
  if (
    request.roundId !== prelock.request.roundId ||
    request.target.taskId !== prelock.request.target.taskId
  )
    return false;
  const current = await readValidationCancellationOwnerHints(tx, request);
  const heldAgents = new Set(prelock.validatorAgents.map((agent) => agent.id));
  return (
    current.prefixTaskIds.every((id) => prelock.prefixTaskIds.includes(id)) &&
    current.validatorAgentIds.every((id) => heldAgents.has(id))
  );
}

/**
 * Fence prelock for a task-side mutation that may invalidate the task's
 * submitted Result in its body: the goal task plus the owners
 * `prelockValidationCancellationOwners` would lock for the task's running
 * Result validation round, and those validators' runtime gates. The fence locks
 * them before the session task, so the body's cancellation prelock re-locks
 * rows it already holds. Cancellation takes no runtime capacity.
 */
const RESULT_STALE_CANCEL_REASON =
  "Validation cancelled because the submitted Result became stale.";

export interface ResultInvalidationOwners {
  ownerTaskIds: string[];
  validatorAgentIds: number[];
  runtimeIds: string[];
  /** The unlocked owner hints this discovery read, with the exact request they belong to. */
  hints?: ReadValidationCancellationOwnerHints;
}

export interface ReadValidationCancellationOwnerHints {
  request: ValidationCancellationRequest;
  owners: ValidationCancellationOwnerHints;
}

/**
 * Every owner kind of `resultInvalidationOwnerPrelock` from one discovery.
 * `known` is the caller's already-read live round witness for `taskId`; it is
 * reused when its policy selects the same owners as an invalidation.
 * `knownGoalTaskId` is the task's goal read by the caller in the same discovery.
 * The joined projection changes only the unlocked discovery reads.
 */
export async function readResultInvalidationOwners(
  db: AppDb | Tx,
  taskId: string,
  known?: ValidationCancellationRequest | null,
  knownGoalTaskId?: string | null,
  options?: { projectOwners: boolean },
): Promise<ResultInvalidationOwners> {
  const request =
    known !== undefined &&
    (known === null || (known.policy === "obsolete_target_wide" && known.replanning !== true))
      ? known
      : await readCurrentResultValidationCancellationRequest(db, {
          taskId,
          reason: RESULT_STALE_CANCEL_REASON,
        });
  // A round that settles between these unlocked reads has no owners left to
  // lock. The fence rediscovers under its task lock and retries on a change.
  const discovery = request
    ? await tryReadValidationCancellationOwnerHints(db, request, options?.projectOwners)
    : null;
  const hints = discovery && "owners" in discovery ? discovery.owners : null;
  if (hints && request) {
    // The hints' prefix already carries the goal task.
    return {
      ownerTaskIds: hints.prefixTaskIds,
      validatorAgentIds: hints.validatorAgentIds,
      runtimeIds: hints.validatorRuntimeIds,
      hints: { request, owners: hints },
    };
  }
  const goalTaskId =
    knownGoalTaskId !== undefined
      ? knownGoalTaskId
      : (
          await db
            .select({ goalTaskId: tasks.goalTaskId })
            .from(tasks)
            .where(eq(tasks.id, taskId))
            .limit(1)
        )[0]?.goalTaskId;
  return {
    ownerTaskIds: goalTaskId ? [goalTaskId] : [],
    validatorAgentIds: [],
    runtimeIds: [],
  };
}

export function resultInvalidationOwnerPrelock(taskId: string): ValidationCancellationFencePrelock {
  return {
    // Only owner tasks fall back to the goal task, so the other kinds skip its read.
    runtimeGates: async (db) =>
      (await readResultInvalidationOwners(db, taskId, undefined, null)).runtimeIds,
    ownerTasks: async (db) => (await readResultInvalidationOwners(db, taskId)).ownerTaskIds,
    validatorAgents: async (db) =>
      (await readResultInvalidationOwners(db, taskId, undefined, null)).validatorAgentIds,
  };
}

export interface ValidationCancellationFencePrelock {
  runtimeGates: (db: AppDb | Tx) => Promise<string[]>;
  ownerTasks: (db: AppDb | Tx) => Promise<string[]>;
  validatorAgents: (db: AppDb | Tx) => Promise<number[]>;
}

/**
 * Fence prelock for a runtime MCP mutation whose body may take the session
 * task out of Result review: the session task's Result cancellation owners,
 * plus its goal task's when the session task is a goal child (an escalation
 * resumes the parent).
 */
export function reviewExitOwnerPrelock(taskId: string): ValidationCancellationFencePrelock {
  // Each callback performs a new discovery: none of these advisory rows cross
  // the task-lock wait as authority. The post-lock callbacks re-read the set.
  const discover = async (db: AppDb | Tx, includeGoalPrefix = false) => {
    const [scope] = await db
      .select({
        goalTaskId: tasks.goalTaskId,
        roundId: validationRounds.id,
        resultId: taskResults.id,
        attemptId: resultAttempts.id,
      })
      .from(tasks)
      .leftJoin(taskResults, and(eq(taskResults.taskId, tasks.id), eq(taskResults.state, "open")))
      .leftJoin(
        resultAttempts,
        and(
          eq(resultAttempts.id, taskResults.currentAttemptId),
          eq(resultAttempts.state, "submitted"),
        ),
      )
      .leftJoin(
        validationRounds,
        and(
          eq(validationRounds.taskId, tasks.id),
          eq(validationRounds.targetKind, "result"),
          eq(validationRounds.resultId, taskResults.id),
          eq(validationRounds.attemptId, resultAttempts.id),
          eq(validationRounds.status, "running"),
        ),
      )
      .where(eq(tasks.id, taskId))
      .limit(1);
    const request: ValidationCancellationRequest | null =
      scope?.roundId && scope.resultId && scope.attemptId
        ? {
            roundId: scope.roundId,
            target: {
              kind: "result",
              taskId,
              resultId: scope.resultId,
              attemptId: scope.attemptId,
            },
            policy: "obsolete_target_wide",
            reason: RESULT_STALE_CANCEL_REASON,
          }
        : null;
    const own = await readResultInvalidationOwners(db, taskId, request, scope?.goalTaskId ?? null);
    const goal = scope?.goalTaskId
      ? await readResultInvalidationOwners(
          db,
          scope.goalTaskId,
          undefined,
          includeGoalPrefix ? undefined : null,
        )
      : null;
    return {
      runtimeIds: [...new Set([...own.runtimeIds, ...(goal?.runtimeIds ?? [])])].sort(),
      ownerTaskIds: [...new Set([...own.ownerTaskIds, ...(goal?.ownerTaskIds ?? [])])].sort(),
      validatorAgentIds: [
        ...new Set([...own.validatorAgentIds, ...(goal?.validatorAgentIds ?? [])]),
      ].sort((a, b) => a - b),
    };
  };
  return {
    runtimeGates: async (db) => (await discover(db)).runtimeIds,
    ownerTasks: async (db) => (await discover(db, true)).ownerTaskIds,
    validatorAgents: async (db) => (await discover(db)).validatorAgentIds,
  };
}

/**
 * Lock the owners a cancellation mutates, in the order every validator writer
 * uses: the goal/owner prefix tasks and their validators, then the target
 * task, then the validators that live in the target task. A validator's own
 * MCP fence and `completeValidationPass` lock its task before its agent row,
 * so a same-task validator always locks after the target task.
 */
export async function prelockValidationCancellationOwners(
  tx: Tx,
  request: ValidationCancellationRequest,
  options: {
    noWait?: boolean;
    /**
     * Hints a discovery already read for this exact request object. They are
     * as unlocked as a fresh read; the post-lock recheck catches a change.
     */
    hints?: ReadValidationCancellationOwnerHints;
    terminalTaskLock?: ProviderTerminalTaskLock;
    /** A root batch already fixed the task set; never acquire a newly discovered owner late. */
    heldTaskIds?: readonly string[];
  } = {},
): Promise<ValidationCancellationPrelock> {
  const targetAlreadyLocked = options.terminalTaskLock?.holds(tx, request.target.taskId);
  const discovery =
    options.hints?.request === request
      ? { owners: options.hints.owners }
      : await tryReadValidationCancellationOwnerHints(tx, request, targetAlreadyLocked);
  if ("refusal" in discovery) throw new ValidationCancellationConflictError(discovery.refusal);
  const {
    prefixTaskIds,
    validatorAgentIds: hintedAgentIds,
    targetTaskValidatorAgentIds,
  } = discovery.owners;
  if (options.heldTaskIds && prefixTaskIds.some((id) => !options.heldTaskIds?.includes(id)))
    throw new ValidationCancellationConflictError("Validation cancellation owner set grew; retry");
  // `noWait` serves a caller whose enclosing transaction may already hold the
  // target task: it must not wait on prefix owners ordered before that task.
  const noWait = options.noWait === true;
  const lock = noWait ? { noWait: true as const } : undefined;
  const targetTaskAgentIds = new Set(targetTaskValidatorAgentIds);
  const prefixAgentIds = hintedAgentIds.filter((agentId) => !targetTaskAgentIds.has(agentId));
  const retain = (validatorAgents: ValidationCancellationPrelock["validatorAgents"]) => {
    const prelock = { request, prefixTaskIds, validatorAgents };
    if (targetAlreadyLocked) terminalValidationPrelockTransactions.set(prelock, tx);
    return prelock;
  };
  try {
    if (prefixTaskIds.length > 0) {
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(inArray(tasks.id, prefixTaskIds))
        .orderBy(...parentFirstTaskOrder)
        .for(TASK_ROW_LOCK, lock);
      await tx
        .select({ taskId: taskStates.taskId })
        .from(taskStates)
        .where(inArray(taskStates.taskId, prefixTaskIds))
        .orderBy(taskStates.taskId)
        .for("update", lock);
    }
    const prefixAgents =
      prefixAgentIds.length === 0
        ? []
        : await tx
            .select()
            .from(agents)
            .where(inArray(agents.id, prefixAgentIds))
            .orderBy(agents.id)
            .for("update", lock);
    if (targetTaskValidatorAgentIds.length === 0) {
      return retain(prefixAgents);
    }
    if (!targetAlreadyLocked)
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, request.target.taskId))
        .for(TASK_ROW_LOCK);
    const targetTaskAgents = await tx
      .select()
      .from(agents)
      .where(inArray(agents.id, targetTaskValidatorAgentIds))
      .orderBy(agents.id)
      .for("update");
    return retain([...prefixAgents, ...targetTaskAgents]);
  } catch (error) {
    if (noWait && describeDbError(error)?.code === LOCK_NOT_AVAILABLE) {
      throw new ValidationCancellationConflictError(
        `Another update holds the owners of validation round ${request.roundId}; retry`,
        { cause: error },
      );
    }
    throw error;
  }
}

/**
 * Capture every owner a cancellation may mutate. The read-before-lock prefix is
 * checked again after the target task is locked, so a newly assigned validator
 * makes the transaction retry instead of escaping the sorted agent lock set.
 */
export async function discoverAndLockValidationCancellation(
  tx: Tx,
  request: ValidationCancellationRequest,
  existingPrelock?: ValidationCancellationPrelock,
  terminalTaskLock?: ProviderTerminalTaskLock,
): Promise<LockedValidationCancellation> {
  assertCancellationRequestShape(request);
  const prelock = existingPrelock ?? (await prelockValidationCancellationOwners(tx, request));
  if (prelock.request.roundId !== request.roundId) {
    throw new ValidationCancellationConflictError(
      `Validation cancellation locked round ${prelock.request.roundId}, not ${request.roundId}`,
    );
  }
  if (prelock.request.target.taskId !== request.target.taskId) {
    throw new ValidationCancellationConflictError(
      `Validation cancellation locked task ${prelock.request.target.taskId}, not ${request.target.taskId}`,
    );
  }
  if (prelock.request.policy !== request.policy) {
    throw new ValidationCancellationConflictError(
      `Validation cancellation locked policy ${prelock.request.policy}, not ${request.policy}`,
    );
  }
  const { prefixTaskIds, validatorAgents } = prelock;
  const targetAlreadyLocked = terminalTaskLock?.holds(tx, request.target.taskId);
  if (!targetAlreadyLocked)
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, request.target.taskId))
      .for(TASK_ROW_LOCK);
  const ownerStates = await tx
    .select({ taskId: taskStates.taskId, cycle: taskStates.cycle, phase: taskStates.phase })
    .from(taskStates)
    .where(inArray(taskStates.taskId, [...new Set([...prefixTaskIds, request.target.taskId])]))
    .orderBy(taskStates.taskId)
    .for("update");
  const validatorOwnerCycles = new Map(ownerStates.map((state) => [state.taskId, state.cycle]));

  const [round] = await tx
    .select()
    .from(validationRounds)
    .where(eq(validationRounds.id, request.roundId))
    .for("update")
    .limit(1);
  const roundMismatch = cancellationTargetMismatch(request, round);
  if (roundMismatch !== null || !round) {
    throw new ValidationCancellationConflictError(
      roundMismatch ?? `Validation round ${request.roundId} not found`,
    );
  }
  if (request.replay) {
    const [commandOwner] = await tx
      .select({
        id: validationRounds.id,
        requestHash: validationRounds.cancellationRequestHash,
      })
      .from(validationRounds)
      .where(
        and(
          eq(validationRounds.taskId, request.target.taskId),
          eq(validationRounds.cancellationCommandId, request.replay.commandId),
        ),
      )
      .limit(1);
    if (
      commandOwner &&
      (commandOwner.id !== round.id || commandOwner.requestHash !== request.replay.requestHash)
    ) {
      throw new ValidationCancellationConflictError(
        "validation cancellation command conflicts with the committed request",
      );
    }
  }

  const roundPasses = await tx
    .select()
    .from(validations)
    .where(eq(validations.roundId, round.id))
    .orderBy(validations.id)
    .for("update");
  const livePasses = roundPasses.filter(
    (pass) => pass.status === "queued" || pass.status === "running",
  );

  const targetPasses =
    request.policy === "obsolete_target_wide"
      ? await tx
          .select()
          .from(validations)
          .where(
            and(
              eq(validations.taskId, request.target.taskId),
              request.target.kind === "plan"
                ? and(eq(validations.kind, "plan"), eq(validations.planId, request.target.planId))
                : and(
                    eq(validations.kind, "result"),
                    eq(validations.attemptId, request.target.attemptId),
                  ),
            ),
          )
          .orderBy(validations.id)
          .for("update")
      : roundPasses;
  const todoIds = [...new Set(livePasses.flatMap((pass) => pass.assignmentTodoId ?? []))].sort();
  const assignmentTodos =
    todoIds.length === 0
      ? []
      : await tx
          .select()
          .from(todos)
          .where(inArray(todos.id, todoIds))
          .orderBy(todos.id)
          .for("update");
  const lockedAgentIds = validatorAgents.map((agent) => agent.id);
  const activeValidatorPasses =
    lockedAgentIds.length === 0
      ? []
      : await tx
          .select()
          .from(validations)
          .where(
            and(
              inArray(validations.validatorAgentId, lockedAgentIds),
              inArray(validations.status, ["queued", "running"]),
            ),
          )
          .orderBy(validations.id)
          .for("update");
  const targetPassIds = targetPasses.map((pass) => pass.id);
  const findingHints =
    targetPassIds.length === 0 || request.replanning
      ? []
      : await tx
          .select({
            id: validationFindings.id,
            lineageRootFindingId: validationFindings.lineageRootFindingId,
            notificationDecisionIds: targetAlreadyLocked
              ? sql<string[]>`ARRAY(SELECT ${ownerNotificationIntents.decisionId}
                  FROM ${ownerNotificationIntents}
                  WHERE ${ownerNotificationIntents.findingId} = "validation_findings"."id")`
              : sql<null>`NULL`,
          })
          .from(validationFindings)
          .where(
            and(
              eq(validationFindings.status, "open"),
              selectsReverifiedFindings(request.policy)
                ? or(
                    inArray(validationFindings.validationId, targetPassIds),
                    inArray(validationFindings.reverifyValidationId, targetPassIds),
                  )
                : inArray(validationFindings.validationId, targetPassIds),
            ),
          );
  const findingIds = findingHints.map((finding) => finding.id).sort();
  const lineageRootFindingIds = [
    ...new Set(findingHints.map((finding) => finding.lineageRootFindingId)),
  ].sort();
  const notificationIntentHints = targetAlreadyLocked
    ? findingHints.flatMap((finding) =>
        (finding.notificationDecisionIds ?? []).map((decisionId) => ({ decisionId })),
      )
    : findingIds.length === 0
      ? []
      : await tx
          .select({ decisionId: ownerNotificationIntents.decisionId })
          .from(ownerNotificationIntents)
          .where(inArray(ownerNotificationIntents.findingId, findingIds));
  const pendingNotificationIds = [
    ...livePasses.map((pass) => `validation:${pass.id}:assignment`),
    ...notificationIntentHints.map((intent) => `finding-decision:${intent.decisionId}`),
  ];
  const pendingInputs =
    pendingNotificationIds.length === 0
      ? []
      : await tx
          .select({
            id: pendingAgentInputs.id,
            deliveryAttemptId: pendingAgentInputs.deliveryAttemptId,
            sentSpawnIncarnationId: pendingAgentInputs.sentSpawnIncarnationId,
          })
          .from(pendingAgentInputs)
          .where(inArray(pendingAgentInputs.notificationId, pendingNotificationIds))
          .orderBy(pendingAgentInputs.id)
          .for("update");
  const findingOwnerIds = [...new Set([...findingIds, ...lineageRootFindingIds])].sort();
  const findingOwners =
    findingOwnerIds.length === 0
      ? []
      : await tx
          .select()
          .from(validationFindings)
          .where(inArray(validationFindings.id, findingOwnerIds))
          .orderBy(validationFindings.id)
          .for("update");
  const findingIdSet = new Set(findingIds);
  const lineageRootFindingIdSet = new Set(lineageRootFindingIds);
  const findings = findingOwners.filter(
    (finding) => findingIdSet.has(finding.id) && finding.status === "open",
  );
  const lineageRoots = findingOwners.filter((finding) => lineageRootFindingIdSet.has(finding.id));
  const currentAgentIds = [
    ...new Set(livePasses.flatMap((pass) => pass.validatorAgentId ?? [])),
  ].sort((left, right) => left - right);
  if (!includesEveryNumber(lockedAgentIds, currentAgentIds)) {
    throw new ValidationCancellationConflictError(
      "validation pass ownership changed during cancellation discovery",
    );
  }
  const cancelledLivePassIdSet = new Set(livePasses.map((pass) => pass.id));
  const validatorAgentsById = new Map(validatorAgents.map((agent) => [agent.id, agent]));
  const unrelatedCurrentPassValidatorAgentIds = [
    ...new Set(
      activeValidatorPasses.flatMap((pass) => {
        if (pass.validatorAgentId === null || cancelledLivePassIdSet.has(pass.id)) return [];
        const agent = validatorAgentsById.get(pass.validatorAgentId);
        return agent && pass.validatorExecutionGeneration === agent.executionGeneration
          ? [agent.id]
          : [];
      }),
    ),
  ].sort((left, right) => left - right);
  const lockedFindingIds = findings.map((finding) => finding.id);
  const decisions =
    lineageRootFindingIds.length === 0
      ? []
      : await tx
          .select()
          .from(findingDecisions)
          .where(inArray(findingDecisions.findingId, lineageRootFindingIds))
          .orderBy(findingDecisions.id)
          .for("update");
  const notificationIntents =
    lockedFindingIds.length === 0
      ? []
      : await tx
          .select()
          .from(ownerNotificationIntents)
          .where(inArray(ownerNotificationIntents.findingId, lockedFindingIds))
          .orderBy(ownerNotificationIntents.id)
          .for("update");

  const inputIds = targetAlreadyLocked ? new Set(pendingInputs.map((input) => input.id)) : null;
  const validatorIds =
    terminalValidationPrelockTransactions.get(prelock) === tx ? new Set(lockedAgentIds) : null;
  return {
    request,
    round,
    targetPasses,
    livePasses,
    validatorAgents,
    validatorOwnerCycles,
    validatorOwnerPhases: new Map(ownerStates.map((state) => [state.taskId, state.phase])),
    assignmentTodos,
    pendingInputs,
    removalLocks: inputIds
      ? {
          [validationRemovalLocksBrand]: true,
          holdsInput: (owner, id) => owner === tx && inputIds.has(id),
          holdsAgent: (owner, id) => owner === tx && (validatorIds?.has(id) ?? false),
        }
      : undefined,
    findings,
    lineageRoots,
    decisions,
    notificationIntents,
    unrelatedCurrentPassValidatorAgentIds,
  };
}

/** A set-based owner update changed every captured owner, or the first missing one changed. */
function assertEveryOwnerUpdated(
  label: string,
  owners: readonly { id: string }[],
  updated: readonly { id: string }[],
): void {
  if (updated.length === owners.length) return;
  const changed = new Set(updated.map((row) => row.id));
  const missing = owners.find((owner) => !changed.has(owner.id));
  throw new ValidationCancellationConflictError(`${label} ${missing?.id ?? "set"} changed`);
}

/** Apply an event-free cancellation to the exact owners captured above. */
export async function applyLockedValidationCancellation(
  tx: Tx,
  locked: LockedValidationCancellation,
  now = new Date(),
  options?: { removalOwners: ReadonlySet<number> },
): Promise<ValidationCancellationResult> {
  const { request, round } = locked;
  const replayed =
    request.replay !== undefined &&
    round.cancellationCommandId === request.replay.commandId &&
    round.cancellationRequestHash === request.replay.requestHash;
  if (request.replay && round.cancellationCommandId !== null && !replayed) {
    throw new ValidationCancellationConflictError(
      "validation cancellation command conflicts with the committed request",
    );
  }
  if (request.policy === "standalone_exact_round" && round.status !== "running" && !replayed) {
    throw new ValidationCancellationConflictError(
      `Validation round ${round.id} is already ${round.status}`,
    );
  }
  if (replayed) {
    return {
      roundId: round.id,
      settled: false,
      cancelled: true,
      replayed: true,
      cancelledValidationIds: [],
      closedFindingIds: [],
      recycledValidatorAgentIds: [],
    };
  }

  if (locked.livePasses.length > 0) {
    const updated = await tx
      .update(validations)
      .set({
        status: "cancelled",
        result: request.reason,
        unavailableReason: request.reason,
        reservedRuntimeId: null,
        completedAt: now,
      })
      .where(
        and(
          eq(validations.roundId, round.id),
          or(
            ...locked.livePasses.map((pass) =>
              and(
                eq(validations.id, pass.id),
                eq(validations.status, pass.status),
                eq(validations.validatorExecutionGeneration, pass.validatorExecutionGeneration),
                nullablePredicate(validations.completedAt, pass.completedAt),
              ),
            ),
          ),
        ),
      )
      .returning({ id: validations.id });
    assertEveryOwnerUpdated("validation owner", locked.livePasses, updated);
    for (const runtimeId of new Set(
      locked.livePasses.flatMap((pass) => pass.reservedRuntimeId ?? []),
    ))
      await requestRuntimeSlotWake(tx, runtimeId);
  }
  const openTodos = locked.assignmentTodos.filter((todo) => !todo.completed);
  if (openTodos.length > 0) {
    const updated = await tx
      .update(todos)
      .set({ completed: true, resolution: request.reason, completedAt: now })
      .where(
        and(
          eq(todos.completed, false),
          or(
            ...openTodos.map((todo) =>
              and(
                eq(todos.id, todo.id),
                nullablePredicate(todos.resolution, todo.resolution),
                nullablePredicate(todos.completedAt, todo.completedAt),
              ),
            ),
          ),
        ),
      )
      .returning({ id: todos.id });
    assertEveryOwnerUpdated("todo owner", openTodos, updated);
  }
  await terminallyRemovePendingInputs(tx, {
    identities: locked.pendingInputs.map(pendingInputIdentity),
    reason: "dropped",
    cause: "refused",
    validationLocks: locked.removalLocks,
  });
  if (locked.findings.length > 0) {
    const updated = await tx
      .update(validationFindings)
      .set({
        status: "closed",
        closedReason: request.findingClosedReason ?? "cancelled",
        closedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          inArray(
            validationFindings.id,
            locked.findings.map((finding) => finding.id),
          ),
          eq(validationFindings.status, "open"),
        ),
      )
      .returning({ id: validationFindings.id });
    assertEveryOwnerUpdated("finding owner", locked.findings, updated);
  }
  const openRoots = locked.lineageRoots.flatMap((root) =>
    root.decisionStatus === "pending" || root.decisionStatus === "suggested"
      ? [{ id: root.id, decisionStatus: root.decisionStatus }]
      : [],
  );
  if (openRoots.length > 0) {
    const updated = await tx
      .update(validationFindings)
      .set({ decisionStatus: "resolved", updatedAt: now })
      .where(
        or(
          ...openRoots.map((root) =>
            and(
              eq(validationFindings.id, root.id),
              eq(validationFindings.decisionStatus, root.decisionStatus),
            ),
          ),
        ),
      )
      .returning({ id: validationFindings.id });
    assertEveryOwnerUpdated("finding decision owner", openRoots, updated);
  }
  const openIntents = locked.notificationIntents.filter((intent) => intent.consumedAt === null);
  if (openIntents.length > 0) {
    const updated = await tx
      .update(ownerNotificationIntents)
      .set({ consumedAt: now })
      .where(
        and(
          inArray(
            ownerNotificationIntents.id,
            openIntents.map((intent) => intent.id),
          ),
          isNull(ownerNotificationIntents.consumedAt),
        ),
      )
      .returning({ id: ownerNotificationIntents.id });
    assertEveryOwnerUpdated("finding notification owner", openIntents, updated);
  }

  const recycles: {
    agent: (typeof locked.validatorAgents)[number];
    recycleToken: string;
    pendingRecycle: boolean;
  }[] = [];
  const unrelatedCurrentPassValidatorAgentIds = new Set(
    locked.unrelatedCurrentPassValidatorAgentIds,
  );
  for (const agent of locked.validatorAgents) {
    // Terminal teardown owns the frozen generation and workspace. A child's
    // cancellation must not replace that owner with a recycle continuation.
    if (
      options?.removalOwners.has(agent.id) ||
      locked.validatorOwnerPhases.get(agent.taskId) === "closed"
    )
      continue;
    if (await readTaskExecutionPaused(tx, { taskId: round.taskId, agentId: agent.id })) continue;
    if (unrelatedCurrentPassValidatorAgentIds.has(agent.id)) continue;
    const ownsCancelledLivePass = locked.livePasses.some(
      (pass) => pass.validatorAgentId === agent.id,
    );
    const ownsCurrentPass = locked.livePasses.some(
      (pass) =>
        pass.validatorAgentId === agent.id &&
        pass.validatorExecutionGeneration === agent.executionGeneration,
    );
    const pendingRecycle =
      agent.validatorRecycleToken !== null && agent.validatorRecycleStopConfirmedAt === null;
    if (!ownsCurrentPass && !(pendingRecycle && ownsCancelledLivePass)) continue;
    const recycleToken = pendingRecycle
      ? agent.validatorRecycleToken
      : `validator:${String(agent.id)}:recycle:${String(agent.executionGeneration)}`;
    if (recycleToken === null) continue;
    recycles.push({ agent, recycleToken, pendingRecycle });
  }
  if (recycles.length > 0) {
    // One statement arms every recycled validator; each row keeps its own
    // generation and recycle-marker CAS.
    const owners = sql.join(
      recycles.map(
        ({ agent, recycleToken }) =>
          sql`(${agent.id}::integer, ${agent.executionGeneration}::integer, ${recycleToken}::text, ${agent.validatorRecycleToken}::text, ${agent.validatorRecycleStopConfirmedAt?.toISOString() ?? null}::timestamptz)`,
      ),
      sql`, `,
    );
    const token = sql<string>`recycle_owner.token`;
    const armed = await tx
      .update(agents)
      .set({
        validatorRecycleToken: token,
        validatorRecycleStopConfirmedAt: null,
        ...strandedRepairEpisodeValues({
          validatorRecycleToken: token,
          validatorRecycleStopConfirmedAt: null,
        }),
      })
      .from(
        sql`(VALUES ${owners}) AS recycle_owner(agent_id, execution_generation, token, expected_token, expected_confirmed_at)`,
      )
      .where(
        and(
          sql`${agents.id} = recycle_owner.agent_id`,
          sql`${agents.executionGeneration} = recycle_owner.execution_generation`,
          sql`${agents.validatorRecycleToken} IS NOT DISTINCT FROM recycle_owner.expected_token`,
          sql`${agents.validatorRecycleStopConfirmedAt} IS NOT DISTINCT FROM recycle_owner.expected_confirmed_at`,
        ),
      )
      .returning({ id: agents.id });
    const armedIds = new Set(armed.map((row) => row.id));
    const changed = recycles.find(({ agent }) => !armedIds.has(agent.id));
    if (changed) {
      throw new ValidationCancellationConflictError(
        `validator owner ${String(changed.agent.id)} changed`,
      );
    }
  }
  const recycledValidatorAgentIds = recycles.map(({ agent }) => agent.id);
  const stopSets = recycles.flatMap(({ agent, recycleToken, pendingRecycle }) => {
    if (pendingRecycle || agent.runtimeId === null || agent.turnIncarnationId === null) return [];
    const ownerCycle = locked.validatorOwnerCycles.get(agent.taskId);
    if (ownerCycle === undefined) {
      throw new ValidationCancellationConflictError(
        `validator owner task ${agent.taskId} has no lifecycle projection`,
      );
    }
    return [
      {
        origin: {
          taskId: agent.taskId,
          originKey: stableTaskEffectOriginKey(
            "validation_cancel_recycle",
            `${round.id}:${String(agent.id)}`,
          ),
          originCycle: ownerCycle,
        },
        intents: preallocateEffectIntents([
          {
            kind: "runtime_stop",
            target: String(agent.id),
            payload: { reason: request.reason, validatorRecycleToken: recycleToken },
            runtimeOwner: {
              runtimeId: agent.runtimeId,
              agentId: String(agent.id),
              executionGeneration: agent.executionGeneration,
              spawnIncarnationId: agent.turnIncarnationId,
            },
          },
        ]),
      },
    ];
  });
  await armOriginKeyEffectSets(tx, stopSets);

  if (round.status === "running") {
    const updated = await tx
      .update(validationRounds)
      .set({
        status: "cancelled",
        settlementReason: request.reason,
        settledAt: now,
        // An obsolete-target repair needs a running round. A leased callback
        // still owns its deadline until token-guarded completion or recovery.
        repairDueAt: sql`CASE WHEN ${validationRounds.repairClaimToken} IS NULL
          THEN NULL ELSE ${validationRounds.repairDueAt} END`,
        ...(request.replanning ? { noticeSentAt: now } : {}),
        ...(request.replay
          ? {
              cancellationCommandId: request.replay.commandId,
              cancellationRequestHash: request.replay.requestHash,
            }
          : {}),
      })
      .where(and(eq(validationRounds.id, round.id), eq(validationRounds.status, "running")))
      .returning({ id: validationRounds.id });
    if (updated.length !== 1) {
      throw new ValidationCancellationConflictError(`validation round owner ${round.id} changed`);
    }
  }

  if (round.status === "running" && round.noticeSentAt === null && !request.replanning) {
    await armValidationCancellationNoticeInTransaction(
      tx,
      round,
      request.policy === "standalone_exact_round",
    );
  }
  if (
    locked.findings.length > 0 ||
    locked.lineageRoots.some((root) => root.decisionStatus === "pending")
  ) {
    await resolveStaleMergeNotificationsForTask(tx, request.target.taskId);
  }
  await requestTaskDispatch(tx, [
    round.taskId,
    ...locked.validatorAgents.map((agent) => agent.taskId),
  ]);
  return {
    roundId: round.id,
    settled: false,
    cancelled: true,
    replayed: false,
    cancelledValidationIds: locked.livePasses.map((pass) => pass.id),
    closedFindingIds: locked.findings.map((finding) => finding.id),
    recycledValidatorAgentIds,
  };
}

interface CurrentResultValidationInput {
  taskId: string;
  reason: string;
  policy?: "obsolete_target_wide" | "result_changes_exact_round";
  findingClosedReason?: "cancelled" | "accepted";
  replanning?: boolean;
}

/** The exact live Result round witness; also used within an advisory projection. */
export function currentResultValidationRoundQuery(db: AppDb | Tx, taskId: string) {
  return db
    .select({
      roundId: sql<string>`${validationRounds.id}`.as("review_round_id"),
      resultId: sql<string>`${taskResults.id}`.as("review_result_id"),
      attemptId: sql<string>`${resultAttempts.id}`.as("review_attempt_id"),
    })
    .from(taskResults)
    .innerJoin(
      resultAttempts,
      and(
        eq(resultAttempts.id, taskResults.currentAttemptId),
        eq(resultAttempts.state, "submitted"),
      ),
    )
    .innerJoin(
      validationRounds,
      and(
        eq(validationRounds.taskId, taskResults.taskId),
        eq(validationRounds.targetKind, "result"),
        eq(validationRounds.resultId, taskResults.id),
        eq(validationRounds.attemptId, resultAttempts.id),
        eq(validationRounds.status, "running"),
      ),
    )
    .where(and(eq(taskResults.taskId, taskId), eq(taskResults.state, "open")))
    .limit(1);
}

export function currentResultValidationCancellationRequest(
  input: CurrentResultValidationInput,
  row:
    | { roundId: string | null; resultId: string | null; attemptId: string | null }
    | null
    | undefined,
): ValidationCancellationRequest | null {
  if (!row?.roundId || !row.resultId || !row.attemptId) return null;
  return {
    roundId: row.roundId,
    target: {
      kind: "result",
      taskId: input.taskId,
      resultId: row.resultId,
      attemptId: row.attemptId,
    },
    policy: input.policy ?? "obsolete_target_wide",
    reason: input.reason,
    ...(input.replanning ? { replanning: true } : {}),
    ...(input.findingClosedReason ? { findingClosedReason: input.findingClosedReason } : {}),
  };
}

/** Read the exact live Result round witness without taking owner locks. */
export async function readCurrentResultValidationCancellationRequest(
  db: AppDb | Tx,
  input: CurrentResultValidationInput,
): Promise<ValidationCancellationRequest | null> {
  const [row] = await currentResultValidationRoundQuery(db, input.taskId);
  return currentResultValidationCancellationRequest(input, row);
}

type ExactRoundCancellationInput = Omit<ValidationCancellationRequest, "policy" | "replay">;

export function discoverStandaloneValidationCancellation(
  tx: Tx,
  input: ExactRoundCancellationInput & { replay: StandaloneValidationCancellationIdentity },
): Promise<LockedValidationCancellation> {
  return discoverAndLockValidationCancellation(tx, {
    ...input,
    policy: "standalone_exact_round",
  });
}

export function discoverPlanDecisionValidationCancellation(
  tx: Tx,
  input: ExactRoundCancellationInput,
): Promise<LockedValidationCancellation> {
  return discoverAndLockValidationCancellation(tx, {
    ...input,
    policy: "plan_decision_exact_round",
  });
}

/**
 * The current slug of the role a reporting pass ran under, on the validator
 * owner task's topology: by role id first (older rows stored the instance
 * wire name as the slug), else by normalized slug. Null when the role is no
 * longer an eligible validator role there.
 */
export async function reporterRoleSlug(
  db: AppDb | Tx,
  ownerTaskId: string,
  source: { requestedRoleId: string | null; requestedRoleSlug: string | null },
): Promise<string | null> {
  const topology = await validatorTopologyFor(db, ownerTaskId);
  const byId =
    source.requestedRoleId === null
      ? undefined
      : topology.eligibleRoles.find((role) => role.id === source.requestedRoleId);
  if (byId) return byId.slug;
  if (source.requestedRoleSlug === null) return null;
  const slug = normalizeValidatorRoleSlug(source.requestedRoleSlug);
  return topology.eligibleRoles.find((role) => role.slug === slug)?.slug ?? null;
}

/**
 * A pending lineage is the owner's to decide and never under review. Lock
 * order matches `decideFinding` and `updateFinding`: open lineage members
 * first, then the roots, each by id. An escalation that commits first makes
 * this round refuse the way the submission gate does; one that waits finds
 * the stamped re-verification and is refused itself.
 */
async function refusePendingReverification(
  tx: Tx,
  kind: ValidationKind,
  lineageRootFindingIds: readonly string[],
): Promise<void> {
  const rootIds = [...new Set(lineageRootFindingIds)].sort();
  if (rootIds.length === 0) return;
  await tx
    .select({ id: validationFindings.id })
    .from(validationFindings)
    .where(
      and(
        inArray(validationFindings.lineageRootFindingId, rootIds),
        eq(validationFindings.status, "open"),
      ),
    )
    .orderBy(validationFindings.id)
    .for("update");
  const roots = await tx
    .select({ id: validationFindings.id, decisionStatus: validationFindings.decisionStatus })
    .from(validationFindings)
    .where(inArray(validationFindings.id, rootIds))
    .orderBy(validationFindings.id)
    .for("update");
  const pending = roots.filter((root) => root.decisionStatus === "pending").map((root) => root.id);
  if (pending.length === 0) return;
  const refs = await formatValidationFindingIds(tx, pending);
  throw new McpToolError(
    `submit_${kind}_pending_finding_decisions:${pending.map((id) => refs.get(id) ?? id).join(",")}`,
  );
}

/** Admit the complete role list atomically. A live round is never joined. */
export function openRound(
  db: AppDb,
  input: OpenValidationRoundInput,
): Promise<OpenValidationRoundResult>;
export function openRound(
  db: AppDb | Tx,
  input: OpenValidationRoundInput,
  publication: ValidationEntityPublication,
): Promise<OpenValidationRoundResult>;

export async function openRound(
  db: AppDb | Tx,
  input: OpenValidationRoundInput,
  publication?: ValidationEntityPublication,
): Promise<OpenValidationRoundResult> {
  if (input.passes.length === 0) {
    throw new ValidationRoundRefusalError("a validation round requires at least one pass");
  }
  const goalBackedRequester = (requester: ValidationRoundRequester) =>
    isGoalBackedReviewPass(
      {
        requesterKind: requester.kind,
        taskId: input.target.taskId,
        requesterTaskId: requester.requesterTaskId,
      },
      input.goalPlanAuthority ? "goal" : undefined,
    );
  const ownerIds = [
    ...new Set(
      input.passes.map((pass) => (pass.requester ?? input.requester).validatorOwnerTaskId),
    ),
  ];
  // Read capacity identities first, then lock every candidate in a stable order.
  // Only validator-role agents can take a pass. Their locks follow the target
  // task lock, shared with dream claims and task-wide due-work producers.
  const candidates = (
    await db
      .select({ agent: agents })
      .from(agents)
      .innerJoin(roles, eq(roles.id, agents.roleId))
      .where(and(inArray(agents.taskId, ownerIds), eq(roles.isValidator, true)))
  ).map((row) => row.agent);
  const pauseOwnerIds = new Set<string>();
  for (const taskId of [...ownerIds, input.target.taskId])
    for (const id of await readTaskPauseApplicabilityTaskIds(db, { taskId })) pauseOwnerIds.add(id);
  // Parent rows of every task the batch below locks: root collabs first, then goal prefixes.
  const pauseParents = await db
    .select({
      id: tasks.id,
      kind: tasks.kind,
      parentTaskId: tasks.parentTaskId,
      goalTaskId: tasks.goalTaskId,
    })
    .from(tasks)
    .where(
      and(
        inArray(tasks.id, [...ownerIds, input.target.taskId, ...pauseOwnerIds]),
        inArray(tasks.kind, ["collab", "goal"]),
      ),
    )
    .orderBy(...parentFirstTaskOrder);
  const pauseCollabIds = pauseParents.filter(isRootCollabTask).map((t) => t.id);
  const pauseGoals = pauseParents.filter(
    (task) => task.kind === "goal" && pauseOwnerIds.has(task.id),
  );
  const placementTasks = await db
    .select({ runtimeId: tasks.runtimeId })
    .from(tasks)
    .where(inArray(tasks.id, [...ownerIds, input.target.taskId]));
  const roundId = ulid();
  const commandId = input.commandId ?? roundId;
  const identities = input.passes.map(() => ({ validationId: ulid(), todoId: ulid() }));
  let ownPublication = captureValidationEntityPublication(db);
  // Validators whose assignment needs a drain after commit: live ones, and
  // stopped ones on a parked task, whose drain wakes the task.
  let drainTargets: number[] = [];
  const admit = () => {
    ownPublication = captureValidationEntityPublication(db);
    const entityPublication = publication ?? ownPublication;
    return inTransaction(db, async (tx) => {
      drainTargets = [];
      const runtimeIds = [
        ...new Set([
          ...candidates.flatMap((agent) => agent.runtimeId ?? []),
          ...placementTasks.flatMap((task) => task.runtimeId ?? []),
        ]),
      ].sort();
      await lockRuntimeAuthorityGates(tx, runtimeIds);
      const lockedRuntimes = new Map<
        string,
        NonNullable<Awaited<ReturnType<typeof lockRuntimeCapacity>>>
      >();
      for (const runtimeId of runtimeIds) {
        const runtime = await lockRuntimeCapacity(tx, runtimeId);
        if (runtime !== null) lockedRuntimes.set(runtimeId, runtime);
      }
      await lockRootCollabTaskRows(tx, pauseCollabIds);
      for (const goal of pauseGoals) {
        const [goalie] = await tx
          .select({ id: agents.id })
          .from(agents)
          .where(and(eq(agents.taskId, goal.id), eq(agents.wireName, "coordinator")));
        await lockGoalChildParentRows(tx, {
          goalTaskId: goal.id,
          goalieAgentId: goalie?.id ?? null,
        });
      }
      const goalIds = [
        ...new Set(
          input.passes.flatMap((pass) => {
            const requester = pass.requester ?? input.requester;
            return goalBackedRequester(requester)
              ? [requester.requesterTaskId ?? requester.validatorOwnerTaskId]
              : [];
          }),
        ),
      ].sort();
      for (const goalTaskId of goalIds) {
        const [goal] = await tx
          .select({ projectId: tasks.projectId })
          .from(tasks)
          .where(eq(tasks.id, goalTaskId))
          .limit(1);
        if (input.goalPlanAuthority?.goalTaskId === goalTaskId) {
          const authority = input.goalPlanAuthority;
          await lockTaskBatch(tx, [goalTaskId]);
          const [owner] = await tx.select().from(tasks).where(eq(tasks.id, goalTaskId)).limit(1);
          const [ownerState] = await tx
            .select()
            .from(taskStates)
            .where(eq(taskStates.taskId, goalTaskId))
            .for("update")
            .limit(1);
          const [coordinator] = await tx
            .select()
            .from(agents)
            .where(eq(agents.id, authority.coordinator.id))
            .for("update")
            .limit(1);
          if (
            owner?.kind !== "goal" ||
            ownerState?.phase !== "plan" ||
            input.target.kind !== "plan" ||
            input.target.taskId !== goalTaskId ||
            input.target.planId !== authority.planId ||
            coordinator?.taskId !== goalTaskId ||
            coordinator.wireName !== "coordinator" ||
            coordinator.executionGeneration !== authority.coordinator.executionGeneration ||
            (authority.origin === "goalie" &&
              !["idle", "working", "dreaming"].includes(coordinator.state))
          )
            throw new ValidationRoundRefusalError("rendered goal Plan authority is stale");
          if (authority.origin === "browser") {
            if (!owner.workflowId)
              throw new ValidationRoundRefusalError("goal workflow is missing");
            await tx
              .select()
              .from(workflows)
              .where(eq(workflows.id, owner.workflowId))
              .for("share")
              .limit(1);
            const topology = await validatorTopologyFor(tx, goalTaskId);
            if (
              topology.defaultRole?.id !== authority.validatorRoleId ||
              input.passes.some(
                (pass) => pass.provision && pass.provision.role.id !== authority.validatorRoleId,
              )
            )
              throw new ValidationRoundRefusalError("rendered goal validator role is stale");
          }
        } else if (!goal || !(await lockExecutingGoal(tx, goalTaskId, goal.projectId))) {
          throw new ValidationRoundRefusalError(
            "goal must be executing to request child validation",
          );
        }
      }
      if (input.goalPlanAuthority?.commandPrefix) {
        const authority = input.goalPlanAuthority;
        const recorded = await tx
          .select()
          .from(validations)
          .where(
            and(
              eq(validations.taskId, input.target.taskId),
              like(validations.commandId, `${authority.commandPrefix}%`),
            ),
          )
          .orderBy(validations.attempt);
        const first = recorded[0];
        if (first) {
          if (first.roundId === null || first.commandId !== `${commandId}:1`)
            throw new ValidationRoundRefusalError(
              "validation command identity conflicts with another request",
            );
          return {
            roundId: first.roundId,
            replayed: true,
            existingValidationId: first.id,
            validations: [],
            armedSpawns: [],
            assignmentEvents: [],
          };
        }
      }
      await lockTaskBatch(tx, [...ownerIds, input.target.taskId, ...pauseOwnerIds]);
      await tx
        .select({ taskId: taskStates.taskId })
        .from(taskStates)
        .where(inArray(taskStates.taskId, [...ownerIds, input.target.taskId, ...pauseOwnerIds]))
        .orderBy(taskStates.taskId)
        .for("update");
      // Task-wide producers can lock these validators while holding this task.
      const [task] = await tx
        .select()
        .from(tasks)
        .where(eq(tasks.id, input.target.taskId))
        .for(TASK_ROW_LOCK)
        .limit(1);
      if (!task) throw new ValidationRoundRefusalError("validation target task not found");
      // A user or coordinator round must not discharge the automatic round a
      // solo Result attempt still owes after its coordinator review dream.
      if (
        input.target.kind === "result" &&
        (input.requester.kind === "user" || input.requester.kind === "coordinator") &&
        !goalBackedRequester(input.requester)
      ) {
        await refuseManualResultValidationWhileDeferred(tx, {
          taskId: input.target.taskId,
          attemptId: input.target.attemptId,
        });
      }
      const lockedAgents: (typeof agents.$inferSelect)[] =
        candidates.length === 0
          ? []
          : await tx
              .select()
              .from(agents)
              .where(
                inArray(
                  agents.id,
                  candidates.map((agent) => agent.id),
                ),
              )
              .orderBy(agents.id)
              .for("update");
      for (const taskId of [...ownerIds, input.target.taskId])
        if (
          (await readTaskPauseApplicabilityTaskIds(tx, { taskId })).some(
            (id) => !pauseOwnerIds.has(id),
          )
        )
          throw new ValidationRoundRefusalError(
            "validation pause owner changed during admission; retry",
          );
      const lockedOwnerPlacement = await tx
        .select({ runtimeId: tasks.runtimeId })
        .from(tasks)
        .where(inArray(tasks.id, ownerIds));
      if (
        lockedOwnerPlacement.some(
          (owner) => owner.runtimeId && !lockedRuntimes.has(owner.runtimeId),
        )
      )
        throw new ValidationRoundRefusalError(
          "validator placement changed during admission; retry",
        );
      if (
        (task.runtimeId && !lockedRuntimes.has(task.runtimeId)) ||
        lockedAgents.some((agent) => agent.runtimeId && !lockedRuntimes.has(agent.runtimeId))
      )
        throw new ValidationRoundRefusalError(
          "validator placement changed during admission; retry",
        );
      if (await readTaskExecutionPaused(tx, { taskId: input.target.taskId }))
        throw new ValidationRoundRefusalError("Task paused by user.");
      for (const ownerId of ownerIds)
        if (
          await readTaskExecutionPaused(tx, { taskId: ownerId, sourceTaskId: input.target.taskId })
        )
          throw new ValidationRoundRefusalError("Task paused by user.");
      const [existingRound] = await tx
        .select({ id: validationRounds.id })
        .from(validationRounds)
        .where(
          and(
            eq(validationRounds.taskId, input.target.taskId),
            eq(validationRounds.targetKind, input.target.kind),
            eq(validationRounds.status, "running"),
          ),
        )
        .limit(1);
      if (existingRound)
        throw new ValidationRoundRefusalError(
          `validation round '${existingRound.id}' is already running for this ${input.target.kind} target`,
        );
      // Goal live-agent cap, read under the goal row lock taken above. Fresh
      // provisioned passes are refused past it; a repair that would revive a
      // non-live reviewer waits `queued` for a slot instead.
      const goalOf = (requester: ValidationRoundRequester) =>
        requester.requesterTaskId ?? requester.validatorOwnerTaskId;
      const goalSlots = new Map<string, { live: Set<number>; free: number }>();
      for (const goalTaskId of goalIds) {
        const live = new Set(await liveGoalAgentIds(tx, goalTaskId));
        const provisioned = input.passes.filter(
          (pass) =>
            pass.provision !== undefined &&
            goalOf(pass.requester ?? input.requester) === goalTaskId,
        ).length;
        const refusal = provisioned === 0 ? null : goalAgentCapRefusal(live.size, provisioned);
        if (refusal !== null) throw new ValidationRoundRefusalError(refusal);
        goalSlots.set(goalTaskId, {
          live,
          free: GOALIE_LIVE_AGENT_CAP - live.size - provisioned,
        });
      }
      const resolved: {
        agent: typeof agents.$inferSelect | null;
        role: { id: string | null; slug: string };
        repair: boolean;
        deferred: boolean;
        unavailable: string | null;
      }[] = [];
      const createdOwnerTaskIds = new Set<string>();
      // Every fresh pass runs on an instance no earlier pass used: the owner
      // task's pristine pre-created row, else a new `slug_N`.
      const acquireFresh = async (
        requester: ValidationRoundRequester,
        index: number,
        prepared: PreparedValidatorInstance | undefined,
        roleSlug: string | undefined,
      ) => {
        let instance = prepared;
        if (instance === undefined) {
          try {
            instance = await prepareValidatorInstance(tx, {
              targetTaskId: input.target.taskId,
              ownerTaskId: requester.validatorOwnerTaskId,
              ...(roleSlug === undefined ? {} : { roleSlug }),
            });
          } catch (error) {
            if (error instanceof McpToolError)
              throw new ValidationRoundRefusalError(
                `validation ${String(index + 1)}: ${error.message}`,
              );
            throw error;
          }
        }
        let acquired: Awaited<ReturnType<typeof acquireValidatorInstance>>;
        try {
          acquired = await acquireValidatorInstance(tx, {
            ownerTaskId: requester.validatorOwnerTaskId,
            prepared: instance,
            lockedAgents,
            excludedAgentIds: resolved.flatMap((value) => value.agent?.id ?? []),
            admitDeferrable: true,
          });
        } catch (error) {
          if (error instanceof McpToolError && !(error instanceof ValidationRoundRefusalError))
            throw new ValidationRoundRefusalError(
              `validation ${String(index + 1)}: ${error.message}`,
            );
          throw error;
        }
        // A Result outside a goal is reviewed from a writable host snapshot,
        // checked on the acquired row: a reused pre-created instance keeps the
        // original snapshot. Goal-backed passes keep the goal paths'
        // admission rules.
        if (
          input.target.kind === "result" &&
          !goalBackedRequester(requester) &&
          acquired.agent.executionRepo?.readOnly === true
        )
          throw new ValidationRoundRefusalError(
            `validation ${String(index + 1)}: ${WRITABLE_HOST_VALIDATION_REQUIRED}`,
          );
        if (acquired.created) {
          lockedAgents.push(acquired.agent);
          createdOwnerTaskIds.add(acquired.agent.taskId);
        }
        return {
          agent: acquired.agent,
          role: { id: instance.role.id, slug: instance.role.slug },
        };
      };
      for (const [index, pass] of input.passes.entries()) {
        const requester = pass.requester ?? input.requester;
        const goalBacked = goalBackedRequester(requester);
        const repair = pass.purpose === "reverify" && pass.reverifyValidationId !== undefined;
        if (!repair) {
          const fresh = await acquireFresh(requester, index, pass.provision, pass.roleSlug);
          resolved.push({
            ...fresh,
            repair: false,
            // A reused pre-created instance still recycling or waiting out a
            // provider retry takes the pass once it is back.
            deferred: validatorRecycleStopArmed(fresh.agent) || validatorRetryParked(fresh.agent),
            unavailable: null,
          });
          continue;
        }
        const [source] = pass.reverifyValidationId
          ? await tx
              .select()
              .from(validations)
              .where(eq(validations.id, pass.reverifyValidationId))
              .limit(1)
          : [];
        if (!source) throw new ValidationRoundRefusalError("repair has no original reporting pass");
        const sourceRoleSlug = await reporterRoleSlug(tx, requester.validatorOwnerTaskId, source);
        const original =
          lockedAgents.find(
            (agent) =>
              agent.id === source.validatorAgentId &&
              agent.taskId === requester.validatorOwnerTaskId &&
              agent.roleId === source.requestedRoleId,
          ) ?? null;
        const selection = {
          agent: original,
          role: {
            id: source.requestedRoleId,
            slug: sourceRoleSlug ?? normalizeValidatorRoleSlug(pass.roleSlug ?? "unavailable"),
          },
        };
        // A repair belongs to its original reviewer, so a reviewer that is
        // busy, recycling or waiting out a provider retry is waited for
        // (`queued`), never refused. A repair whose reviewer row is gone says so
        // before any role or owner lookup text.
        let unavailable =
          source.validatorAgentId === null
            ? "original reviewer no longer exists"
            : original === null
              ? "original reviewer is not on the validator owner task"
              : sourceRoleSlug === null
                ? "original reviewer's validator role is unavailable"
                : await validatorAdmissionRefusal(tx, original, {
                    allowRecyclePending: true,
                    ignoreBusy: true,
                    allowRetryParked: true,
                    allowPausePending: true,
                  });
        if (original?.runtimeId && !lockedRuntimes.has(original.runtimeId))
          unavailable = "validator runtime is unavailable";
        // Outside a goal nobody re-decides an unavailable reviewer's repair: a
        // fresh instance of the same role takes it.
        if (unavailable && !goalBacked && sourceRoleSlug !== null) {
          const fresh = await acquireFresh(requester, index, undefined, sourceRoleSlug);
          resolved.push({
            ...fresh,
            repair: false,
            deferred: validatorRecycleStopArmed(fresh.agent) || validatorRetryParked(fresh.agent),
            unavailable: null,
          });
          continue;
        }
        let deferred =
          !unavailable &&
          original !== null &&
          (validatorRecycleStopArmed(original) ||
            validatorRetryParked(original) ||
            (await readTaskExecutionPaused(tx, {
              taskId: input.target.taskId,
              agentId: original.id,
            })));
        if (!unavailable && !deferred && original) {
          deferred = (await validatorBusyPass(tx, original.id)) !== null;
          // The goal cap counts goal-owned agents only. A child-owned reviewer
          // (a goalie pass over a carried lineage) starts on its own task.
          const slots =
            goalBacked && original.taskId === goalOf(requester)
              ? goalSlots.get(goalOf(requester))
              : undefined;
          if (!deferred && slots && !slots.live.has(original.id)) {
            if (slots.free > 0) {
              slots.free -= 1;
              slots.live.add(original.id);
            } else deferred = true;
          }
        }
        resolved.push({ ...selection, repair: true, unavailable, deferred });
      }

      const borrowed = resolved.flatMap((selection) =>
        !selection.unavailable &&
        !selection.deferred &&
        selection.agent?.runtimeId &&
        selection.agent.taskId !== task.id
          ? [{ runtimeId: selection.agent.runtimeId, agentIds: [selection.agent.id] }]
          : [],
      );
      if (borrowed.length && !(await reserveRuntimeSlotsAllOrNothing(tx, borrowed)).ok)
        for (const selection of resolved) {
          if (
            !selection.unavailable &&
            selection.agent?.runtimeId &&
            selection.agent.taskId !== task.id
          )
            selection.deferred = true;
        }

      for (const pass of input.passes) {
        const requester = pass.requester ?? input.requester;
        if (requester.requestedByAgentId !== undefined || requester.requesterUserId !== undefined) {
          await associateWireframeReferencesInTransaction(tx, {
            kind: "author_controlled_wireframe_text",
            taskId: task.id,
            actor:
              requester.requesterUserId !== undefined
                ? { kind: "human", userId: requester.requesterUserId }
                : { kind: "agent" },
            markdown: pass.assignment,
          });
        }
      }
      const [state] = await tx
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, task.id))
        .for("update")
        .limit(1);
      if (!state) throw new ValidationRoundRefusalError("validation target has no lifecycle state");

      const [liveRound] = await tx
        .select({ id: validationRounds.id })
        .from(validationRounds)
        .where(
          and(
            eq(validationRounds.taskId, task.id),
            eq(validationRounds.targetKind, input.target.kind),
            eq(validationRounds.status, "running"),
          ),
        )
        .for("update")
        .limit(1);
      if (liveRound) {
        throw new ValidationRoundRefusalError(
          `validation round '${liveRound.id}' is already running for this ${input.target.kind} target`,
        );
      }

      if (input.target.kind === "plan") {
        const [plan] = await tx
          .select({ id: plans.id, approvalStatus: plans.approvalStatus })
          .from(plans)
          .where(
            and(
              eq(plans.taskId, task.id),
              eq(plans.id, input.target.planId),
              eq(plans.isCurrent, true),
            ),
          )
          .for("update")
          .limit(1);
        if (plan?.approvalStatus !== "pending" || state.phase !== "plan") {
          throw new ValidationRoundRefusalError(
            `plan '${input.target.planId}' is not current and pending`,
          );
        }
      } else {
        const [attempt] = await tx
          .select({ id: resultAttempts.id })
          .from(resultAttempts)
          .innerJoin(taskResults, eq(taskResults.id, resultAttempts.resultId))
          .where(
            and(
              eq(resultAttempts.taskId, task.id),
              eq(resultAttempts.id, input.target.attemptId),
              eq(resultAttempts.resultId, input.target.resultId),
              eq(resultAttempts.state, "submitted"),
              eq(taskResults.currentAttemptId, resultAttempts.id),
              eq(taskResults.state, "open"),
            ),
          )
          .for("update")
          .limit(1);
        if (!attempt) {
          throw new ValidationRoundRefusalError(
            `Result attempt '${input.target.attemptId}' is not current and submitted`,
          );
        }
      }

      await refusePendingReverification(
        tx,
        input.target.kind,
        input.passes.flatMap((pass) => pass.lineageRootFindingIds ?? []),
      );

      return entityPublication.mutate(tx, task.id, async () => {
        const sources = new Set<TaskEntityDependencySource>(["reducer", "validations", "todos"]);
        if (input.target.kind === "result") sources.add("result_attempts");
        if (createdOwnerTaskIds.has(task.id)) sources.add("agents");
        await tx.insert(validationRounds).values({
          repairDueAt: dbNow(),
          ...(input.target.kind === "result" && { openedAt: sql`clock_timestamp()` }),
          id: roundId,
          projectId: task.projectId,
          taskId: task.id,
          targetKind: input.target.kind,
          planId: input.target.kind === "plan" ? input.target.planId : null,
          resultId: input.target.kind === "result" ? input.target.resultId : null,
          attemptId: input.target.kind === "result" ? input.target.attemptId : null,
          status: "running",
        });

        const [attemptRow] = await tx
          .select({ value: max(validations.attempt) })
          .from(validations)
          .where(and(eq(validations.taskId, task.id), eq(validations.kind, input.target.kind)));
        const firstAttempt = (attemptRow?.value ?? 0) + 1;

        const [seqRow] = await tx
          .select({ value: max(todos.seq) })
          .from(todos)
          .where(eq(todos.taskId, task.id));
        let seq = seqRow?.value ?? 0;
        const created: OpenValidationRoundResult["validations"][number][] = [];
        const armedSpawns: ArmedAgentSpawnRepair[] = [];
        const assignmentEvents: EventRow[] = [];
        for (const [index, pass] of input.passes.entries()) {
          const selection = resolved[index];
          const identity = identities[index];
          if (!selection || !identity) throw new Error("validation admission identity mismatch");
          const requester = pass.requester ?? input.requester;
          const lockedValidator = lockedAgents.find((agent) => agent.id === selection.agent?.id);
          seq += 1;
          const serial = await allocateTaskOwnedProjectSerial(tx, task.id, "validation");
          const assignment = await validationAssignment(
            tx,
            input.target,
            roundId,
            pass.assignment,
            requester.validatorOwnerTaskId,
          );
          if (!selection.unavailable && selection.agent)
            await tx.insert(todos).values({
              id: identity.todoId,
              taskId: task.id,
              seq,
              content: assignment,
              createdByAgentId: requester.requestedByAgentId ?? null,
              kind: "question",
              targetType: "agent",
              targetAgentId: selection.agent.id,
              targetUser: null,
            });
          await tx.insert(validations).values({
            id: identity.validationId,
            projectId: serial.projectId,
            number: serial.number,
            taskId: task.id,
            planId: input.target.kind === "plan" ? input.target.planId : null,
            roundId,
            attemptId: input.target.kind === "result" ? input.target.attemptId : null,
            kind: input.target.kind,
            status: selection.unavailable
              ? "unavailable"
              : selection.deferred
                ? "queued"
                : "running",
            unavailableCode: selection.unavailable ? "original_reviewer_unavailable" : null,
            unavailableReason: selection.unavailable,
            result: selection.unavailable ? `${selection.unavailable}\n\n${assignment}` : null,
            completedAt: selection.unavailable ? new Date() : null,
            attempt: firstAttempt + index,
            automatic: requester.kind === "system",
            validatorAgentId: selection.agent?.id ?? null,
            validatorExecutionGeneration: selection.deferred
              ? 0
              : (selection.agent?.executionGeneration ?? 0),
            requestedRoleId: selection.role.id,
            requestedRoleSlug: selection.role.slug,
            reservedRuntimeId:
              selection.unavailable || selection.deferred || selection.agent?.taskId === task.id
                ? null
                : (selection.agent?.runtimeId ?? null),
            isReverification: pass.purpose === "reverify",
            purpose: pass.purpose ?? "fresh",
            commandId: `${commandId}:${String(index + 1)}`,
            requesterKind: requester.kind,
            requestedByAgentId: requester.requestedByAgentId ?? null,
            requesterUserId: requester.requesterUserId ?? null,
            requesterTaskId: requester.requesterTaskId ?? requester.validatorOwnerTaskId,
            assignmentTodoId: selection.unavailable ? null : identity.todoId,
          });
          if (input.target.kind === "result") {
            await tx.insert(resultValidationLinks).values({
              id: ulid(),
              projectId: task.projectId,
              taskId: task.id,
              resultId: input.target.resultId,
              attemptId: input.target.attemptId,
              validationId: identity.validationId,
              validationTaskId: task.id,
            });
          }
          if (!selection.unavailable && !selection.deferred && selection.agent) {
            const frozenAssignment =
              selection.agent.taskId === task.id
                ? await freezeDocumentAwareInput(tx, {
                    taskId: task.id,
                    agentId: selection.agent.id,
                    agentWireName: selection.agent.wireName,
                    payload: assignment,
                  })
                : { payload: assignment, documentManifest: [] };
            const queued = await insertPendingAgentInput(
              tx,
              {
                id: `validation:${identity.validationId}:assignment`,
                taskId: task.id,
                targetAgentId: selection.agent.id,
                payload: frozenAssignment.payload,
                documentManifest: frozenAssignment.documentManifest,
                kind: "question",
                refId: identity.todoId,
                notificationId: `validation:${identity.validationId}:assignment`,
              },
              // The validator's prompt gets its own transcript row. Its kind keeps
              // it out of concise, where `ValidationStarted` stands for the pass.
              {
                emit: {
                  kind: "validation_assignment",
                  ...(requester.requestedByAgentId === undefined
                    ? {}
                    : { sender: { agentId: requester.requestedByAgentId } }),
                  // `readAdmissionEvents` finds this row again by the todo's seq.
                  todoSeq: seq,
                },
              },
            );
            // An admitted validator with no process gets its spawn owner in the same
            // transaction as the assignment it will drain. Every other one is
            // drained after commit; on a parked task that drain is the wake.
            const armed = lockedValidator
              ? armedSpawnFromQueuedInputRoute(
                  await armSpawnForQueuedInputInTransaction(tx, { agent: lockedValidator }),
                )
              : null;
            if (armed !== null) armedSpawns.push(armed);
            else drainTargets.push(selection.agent.id);
            if (queued.event) assignmentEvents.push(queued.event);
          }
          created.push(
            selection.unavailable || !selection.agent
              ? {
                  status: "unavailable",
                  validationId: identity.validationId,
                  todoId: null,
                  roleSlug: selection.role.slug,
                  validatorAgentId: selection.agent?.id ?? null,
                  validatorWireName: selection.agent?.wireName ?? null,
                }
              : {
                  status: selection.deferred ? "queued" : "running",
                  validationId: identity.validationId,
                  todoId: identity.todoId,
                  roleSlug: selection.role.slug,
                  validatorAgentId: selection.agent.id,
                  validatorWireName: selection.agent.wireName,
                },
          );
          if (pass.lineageRootFindingIds && pass.lineageRootFindingIds.length > 0) {
            await tx
              .update(validationFindings)
              .set({ reverifyValidationId: identity.validationId, updatedAt: new Date() })
              .where(
                and(
                  inArray(validationFindings.lineageRootFindingId, [...pass.lineageRootFindingIds]),
                  eq(validationFindings.status, "open"),
                ),
              );
          }
        }

        const payload =
          input.target.kind === "plan"
            ? {
                type: "PlanValidationStarted" as const,
                cycle: state.cycle,
                planId: input.target.planId,
                roundId,
              }
            : {
                type: "ResultValidationStarted" as const,
                cycle: state.cycle,
                roundId,
                owner: {
                  kind: "result" as const,
                  resultId: input.target.resultId,
                  attemptId: input.target.attemptId,
                },
              };
        const lifecycle = await appendAndProjectTaskLifecycle(tx, {
          taskId: task.id,
          dedupeKey: `validation-round:${roundId}:started`,
          previousLifecycleEventId: state.lastLifecycleEventId,
          source: "system",
          payload,
          lockOwners: () => Promise.resolve(ownerSnapshot(input.target, roundId)),
          onApplied: () => Promise.resolve({ value: undefined, taskViewsChanged: true }),
        });
        if (!lifecycle.applied)
          throw new ValidationRoundRefusalError("validation round start became obsolete");
        if (input.participantUserId)
          await recordHumanTaskAction(tx, { taskId: task.id, userId: input.participantUserId });
        if (input.target.kind === "result") {
          await tx
            .update(resultAttempts)
            .set({ validationStanding: "running", updatedAt: new Date() })
            .where(eq(resultAttempts.id, input.target.attemptId));

          await bumpResultCards(tx, input.target.attemptId);
        }
        const unavailable = resolved.findIndex((selection) => selection.unavailable !== null);
        const unavailableIdentity = identities[unavailable];
        if (unavailableIdentity) {
          await settleRoundIfTerminal(
            tx,
            {
              validationId: unavailableIdentity.validationId,
              status: "unavailable",
            },
            enclosedValidationEntityPublication(sources),
          );
        }
        return { value: { roundId, validations: created, armedSpawns, assignmentEvents }, sources };
      });
    });
  };
  const result =
    "$client" in db
      ? await withDbRetry(admit, {
          extraRetryableCodes: new Set(["55P03"]),
          ...LOCK_TIMEOUT_CONTENTION_RETRY,
        })
      : await admit();
  if (!publication) await ownPublication.publish();
  // Callers dispatch `armedSpawns` themselves.
  for (const agentId of drainTargets) {
    await dispatchQueuedInputAfterCommit(db, { agentId, armed: null });
  }
  return result;
}

/** A busy deferred-admission prefix leaves the queued pass for a later sweep. */
class DeferredValidationOwnerBusyError extends Error {}

/**
 * Bind queued work under runtime -> complete goal/task/state/goalie -> agent ->
 * round/pass ownership. Discovery growth or placement drift leaves it queued
 * for the next sweep; no new runtime or parent lock is acquired after an agent.
 */
export async function promoteDeferredValidationPasses(
  db: AppDb,
  validatorAgentId: number,
): Promise<{ promoted: readonly string[]; settled: readonly string[] }> {
  const candidates = await db
    .select({ id: validations.id })
    .from(validations)
    .innerJoin(validationRounds, eq(validationRounds.id, validations.roundId))
    .where(
      and(
        eq(validations.validatorAgentId, validatorAgentId),
        eq(validations.status, "queued"),
        eq(validationRounds.status, "running"),
      ),
    )
    .orderBy(validations.id);
  const promoted: string[] = [];
  const settled: string[] = [];
  for (const candidate of candidates) {
    const [identity] = await db
      .select({
        taskId: validations.taskId,
        requesterTaskId: validations.requesterTaskId,
        agent: agents,
      })
      .from(validations)
      .innerJoin(agents, eq(agents.id, validations.validatorAgentId))
      .where(eq(validations.id, candidate.id));
    if (!identity) continue;
    const prefixIds = [
      ...new Set([
        identity.taskId,
        identity.agent.taskId,
        ...(identity.requesterTaskId ? [identity.requesterTaskId] : []),
        ...(await readTaskPauseApplicabilityTaskIds(db, {
          taskId: identity.taskId,
          agentId: validatorAgentId,
        })),
      ]),
    ].sort();
    const prefixTasks = await db.select().from(tasks).where(inArray(tasks.id, prefixIds));
    const runtimeIds = [
      ...new Set([
        ...prefixTasks.flatMap((task) => task.runtimeId ?? []),
        ...(identity.agent.runtimeId ? [identity.agent.runtimeId] : []),
      ]),
    ].sort();
    const goalIds = prefixTasks
      .filter((task) => task.kind === "goal")
      .map((task) => task.id)
      .sort();
    const goalies = goalIds.length
      ? await db
          .select({ id: agents.id, taskId: agents.taskId })
          .from(agents)
          .where(and(inArray(agents.taskId, goalIds), eq(agents.wireName, "coordinator")))
      : [];
    const outcome = await withNotificationPublicationTransaction(db, async (tx) => {
      await lockRuntimeAuthorityGates(tx, runtimeIds);
      for (const runtimeId of runtimeIds) await lockRuntimeCapacity(tx, runtimeId);
      try {
        await lockRootCollabTaskRows(
          tx,
          prefixTasks.filter(isRootCollabTask).map((task) => task.id),
          { noWait: true },
        );
        for (const goalTaskId of goalIds)
          await lockGoalChildParentRows(
            tx,
            {
              goalTaskId,
              goalieAgentId: goalies.find((g) => g.taskId === goalTaskId)?.id ?? null,
            },
            { noWait: true },
          );
        for (const task of prefixTasks) {
          if (task.parentTaskId && task.promotedToBacklogAt === null) {
            if (!prefixIds.includes(task.parentTaskId)) return null;
            await acquireGoalChildEntry(
              tx,
              task.id,
              task.parentTaskId,
              goalies.find((g) => g.taskId === task.parentTaskId)?.id ?? null,
              { noWait: true },
            );
          }
        }
        await lockTaskBatch(tx, prefixIds, { noWait: true });
        await tx
          .select({ taskId: taskStates.taskId })
          .from(taskStates)
          .where(inArray(taskStates.taskId, prefixIds))
          .orderBy(taskStates.taskId)
          .for("update", { noWait: true });
      } catch (error) {
        // Throw through the transaction boundary so every partially held prefix is released.
        if (describeDbError(error)?.code === LOCK_NOT_AVAILABLE)
          throw new DeferredValidationOwnerBusyError();
        throw error;
      }
      const freshPlacement = await tx
        .select({ runtimeId: tasks.runtimeId })
        .from(tasks)
        .where(inArray(tasks.id, prefixIds));
      if (freshPlacement.some((task) => task.runtimeId && !runtimeIds.includes(task.runtimeId)))
        return null;
      const [row] = await tx
        .select({ pass: validations, round: validationRounds })
        .from(validations)
        .innerJoin(validationRounds, eq(validationRounds.id, validations.roundId))
        .where(eq(validations.id, candidate.id))
        .limit(1);
      if (row?.pass.status !== "queued" || row.round.status !== "running") return null;
      let pass = row.pass;
      const [lockedTask] = await tx
        .select({ id: tasks.id, kind: tasks.kind })
        .from(tasks)
        .where(eq(tasks.id, pass.taskId))
        .limit(1);
      if (!lockedTask) return null;
      const goalTaskId = isGoalBackedReviewPass(pass, lockedTask.kind)
        ? (pass.requesterTaskId ?? pass.taskId)
        : null;
      if (goalTaskId !== null) {
        if (!goalIds.includes(goalTaskId)) return null;
        const [lockedGoal] = await tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.id, goalTaskId))
          .limit(1);
        if (!lockedGoal) return null;
      }
      const [agent] = await tx
        .select()
        .from(agents)
        .where(eq(agents.id, validatorAgentId))
        .for("update", { skipLocked: true })
        .limit(1);
      if (
        !agent ||
        agent.taskId !== identity.agent.taskId ||
        agent.runtimeId !== identity.agent.runtimeId
      )
        return null;
      const freshPrefix = await readTaskPauseApplicabilityTaskIds(tx, {
        taskId: pass.taskId,
        agentId: agent.id,
      });
      if (freshPrefix.some((id) => !prefixIds.includes(id))) return null;
      await lockValidationRoundForPass(tx, candidate.id);
      const [fresh] = await tx
        .select({ pass: validations, round: validationRounds })
        .from(validations)
        .innerJoin(validationRounds, eq(validationRounds.id, validations.roundId))
        .where(eq(validations.id, candidate.id))
        .for("update", { of: validations });
      if (
        fresh?.pass.status !== "queued" ||
        fresh.round.status !== "running" ||
        fresh.pass.validatorAgentId !== agent.id ||
        fresh.pass.taskId !== identity.taskId
      )
        return null;
      pass = fresh.pass;
      if (await readTaskExecutionPaused(tx, { taskId: pass.taskId, agentId: agent.id }))
        return null;
      const refusal = automaticRecoveryRefusal(agent);
      // `recycle_stop_pending` is the wait this pass exists for. An armed retry
      // marker, due or not, is a wait too: the retry-parked resume owns the row
      // until it clears the marker, and an errored row behind a due marker is
      // one that resume is about to replace. Both come back on the next sweep.
      if (refusal === "recycle_stop_pending" || validatorRetryParked(agent)) return null;
      if (refusal !== null || agent.state === "errored" || agent.roleId !== pass.requestedRoleId) {
        // Decided here, written after the commit: `settleRoundIfTerminal` takes
        // the task row, and this transaction holds the agent.
        return {
          kind: "lost" as const,
          id: pass.id,
          roleSlug: pass.requestedRoleSlug ?? "unknown",
        };
      }
      // One review at a time. The reservation index is keyed on
      // (validator, generation), so a second promotion onto the same
      // generation would collide with the pass already running on it.
      const [busy] = await tx
        .select({ id: validations.id })
        .from(validations)
        .where(
          and(
            ne(validations.id, pass.id),
            eq(validations.status, "running"),
            eq(validations.validatorAgentId, agent.id),
          ),
        )
        .limit(1);
      if (busy) return null;
      if (goalTaskId !== null && agent.taskId === goalTaskId) {
        // Reviving a goal reviewer that holds no slot takes one.
        const live = await liveGoalAgentIds(tx, goalTaskId);
        if (!live.includes(agent.id) && live.length + 1 > GOALIE_LIVE_AGENT_CAP) return null;
      }
      if (
        agent.taskId !== pass.taskId &&
        agent.runtimeId &&
        !(
          await reserveRuntimeSlotsAllOrNothing(tx, [
            { runtimeId: agent.runtimeId, agentIds: [agent.id] },
          ])
        ).ok
      )
        return null;
      const [assignment] = await tx
        .select()
        .from(todos)
        .where(and(eq(todos.id, pass.assignmentTodoId ?? ""), eq(todos.taskId, pass.taskId)))
        .for("update")
        .limit(1);
      if (!assignment || assignment.completed || assignment.targetAgentId !== agent.id) return null;
      await tx
        .update(validations)
        .set({
          status: "running",
          validatorExecutionGeneration: agent.executionGeneration,
          reservedRuntimeId: agent.taskId === pass.taskId ? null : agent.runtimeId,
        })
        .where(and(eq(validations.id, pass.id), eq(validations.status, "queued")));
      const frozenAssignment =
        agent.taskId === pass.taskId
          ? await freezeDocumentAwareInput(tx, {
              taskId: pass.taskId,
              agentId: agent.id,
              agentWireName: agent.wireName,
              payload: assignment.content,
            })
          : { payload: assignment.content, documentManifest: [] };
      const queued = await insertPendingAgentInput(
        tx,
        {
          id: `validation:${pass.id}:assignment`,
          taskId: pass.taskId,
          targetAgentId: agent.id,
          payload: frozenAssignment.payload,
          documentManifest: frozenAssignment.documentManifest,
          kind: "question",
          refId: assignment.id,
          notificationId: `validation:${pass.id}:assignment`,
        },
        {
          emit: {
            kind: "validation_assignment",
            ...(pass.requestedByAgentId === null
              ? {}
              : { sender: { agentId: pass.requestedByAgentId } }),
            todoSeq: assignment.seq,
          },
        },
      );
      // The task row is held, so the spawn owner is armed in the same
      // transaction as the assignment it will drain, exactly as admission does.
      const ownerRoute = await armSpawnForQueuedInputInTransaction(tx, { agent });
      return {
        kind: "promoted" as const,
        id: pass.id,
        generation: agent.executionGeneration,
        ownerRoute,
        assignmentEvent: queued.event ?? null,
      };
    }).catch((error) => {
      if (error instanceof DeferredValidationOwnerBusyError) return null;
      throw error;
    });
    if (outcome === null) continue;
    if (outcome.kind === "lost") {
      await settleRoundIfTerminal(db, {
        validationId: outcome.id,
        status: "unavailable",
        unavailableCode: "validator_session_lost",
        unavailableReason: `Validator role '${outcome.roleSlug}' could not be restarted.`,
        commandId: `validation:${outcome.id}:deferred-lost`,
      });
      settled.push(outcome.id);
      continue;
    }
    promoted.push(outcome.id);
    if (outcome.assignmentEvent) await publishInsertedTaskEvent(db, outcome.assignmentEvent);
    await dispatchQueuedInputOwnerRoute(db, outcome.ownerRoute);
    await requestPendingInputDrain(db, validatorAgentId, { kind: "dispatch" });
  }
  return { promoted, settled };
}

/**
 * Tick backstop for the promoter. The recycle confirmation calls it directly,
 * but an arming can also clear through `sweepStrandedValidatorRecycleArmings`
 * (`cleared`, `confirmed`, `retired`), and this is what keeps a deferred pass
 * from waiting on a confirmation that already happened somewhere else.
 *
 * The page excludes the owners the promoter would decide to keep waiting on
 * (`recycle_stop_pending`, any armed retry marker, a validator still running
 * another pass), so every id it spends its bound on is one that moves. Without that,
 * a handful of long-armed validators with low ids fill the page every tick and
 * a ready validator behind them never gets called.
 * The remaining refusals settle the pass, which is progress.
 */
export async function sweepDeferredValidationAdmissions(
  db: AppDb,
  opts: { limit?: number; runtimeId?: string; now?: Date } = {},
): Promise<RuntimeStageResult> {
  const limit = opts.runtimeId === undefined ? (opts.limit ?? 20) : 500;
  let cursor = 0;
  for (;;) {
    // Distinct first, so each validator's readiness is read once.
    const waiting = db
      .selectDistinct({ validatorAgentId: validations.validatorAgentId })
      .from(validations)
      .where(and(queuedPassOpenSql(sql`validations`), gt(validations.validatorAgentId, cursor)))
      .as("waiting");
    const rows = await db
      .select({ validatorAgentId: waiting.validatorAgentId })
      .from(waiting)
      .innerJoin(agents, eq(agents.id, waiting.validatorAgentId))
      .where(
        and(
          opts.runtimeId === undefined ? undefined : eq(agents.runtimeId, opts.runtimeId),
          validatorTakesPassSql(sql`${waiting.validatorAgentId}`),
        ),
      )
      .orderBy(waiting.validatorAgentId)
      .limit(limit);
    for (const row of rows) {
      if (row.validatorAgentId === null) continue;
      try {
        await promoteDeferredValidationPasses(db, row.validatorAgentId);
      } catch (err) {
        console.error(
          `[validation-rounds] deferred admission promotion failed for validator ${String(row.validatorAgentId)}:`,
          err,
        );
      }
    }
    if (opts.runtimeId === undefined || rows.length < limit) break;
    cursor = rows.at(-1)?.validatorAgentId ?? cursor;
  }
  return { more: false, nextDueAt: null };
}

export interface SettleValidationPassInput {
  validationId: string;
  status: Extract<ValidationStatus, "completed" | "errored" | "cancelled" | "unavailable">;
  summary?: string;
  unavailableCode?: string;
  unavailableReason?: string;
  commandId?: string;
  /**
   * A loss writer's generation, compared under the pass lock. A live pass bound
   * to another generation was rebound by a retry replacement after the loss was
   * read, and a pass another writer already terminalized with a different
   * status was settled first. The settlement leaves either alone.
   */
  expectedValidatorExecutionGeneration?: number;
}

export interface ValidationRoundSettlement {
  roundId: string;
  settled: boolean;
  cancelled: boolean;
}

/** Match the MCP fence's task and task-state prefix before agent or round locks. */
/**
 * Lock the tasks owning validators that run live passes of `taskId`'s running
 * rounds from another task: a goal-requested reviewer lives in the goal. Rows
 * are task rows by id, then their `task_states`. `cancelRound` arms those
 * validators' stops on the owner task, and every owner of a goal child locks
 * the goal before the child, so callers run this before taking the child task.
 * Returns the locked owner task ids; none are locked when no such pass exists.
 */
export async function prelockCancelRoundOwnerTasks(tx: Tx, taskId: string): Promise<string[]> {
  const ownerTaskIds = await readCancelRoundOwnerTaskIds(tx, taskId);
  await lockCancelRoundOwnerTasks(tx, ownerTaskIds);
  return ownerTaskIds;
}

export async function readCancelRoundOwnerTaskIds(tx: Tx, taskId: string): Promise<string[]> {
  const owners = await cancelRoundOwnerTaskIdsQuery(tx, taskId);
  return [...new Set(owners.map((owner) => owner.taskId))].sort();
}

function cancelRoundOwnerTaskIdsQuery(tx: Tx, taskId: string) {
  return tx
    .selectDistinct({ taskId: agents.taskId })
    .from(validations)
    .innerJoin(validationRounds, eq(validationRounds.id, validations.roundId))
    .innerJoin(agents, eq(agents.id, validations.validatorAgentId))
    .where(
      and(
        eq(validationRounds.taskId, taskId),
        eq(validationRounds.status, "running"),
        inArray(validations.status, ["queued", "running"]),
        ne(agents.taskId, taskId),
      ),
    );
}

/**
 * No external validator owners means there is no prefix wait. In that case the
 * replacement hint can share the discovery statement; otherwise read it anew.
 */
export async function prelockCancelRoundOwnersWithReplacementHint(tx: Tx, taskId: string) {
  const [discovered] = await tx
    .select({
      taskId: tasks.id,
      goalTaskId: tasks.goalTaskId,
      parentTaskId: tasks.parentTaskId,
      replacementSourceAttemptId: tasks.replacementSourceAttemptId,
      prefixTaskIds: sql<string[]>`ARRAY(${cancelRoundOwnerTaskIdsQuery(tx, taskId)})`,
    })
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .limit(1);
  if (!discovered) {
    await prelockCancelRoundOwnerTasks(tx, taskId);
    return undefined;
  }
  const { prefixTaskIds, ...replacement } = discovered;
  if (prefixTaskIds.length === 0) return replacement;
  await lockCancelRoundOwnerTasks(tx, prefixTaskIds.sort());
  return undefined;
}

export async function lockCancelRoundOwnerTasks(tx: Tx, taskIds: readonly string[]): Promise<void> {
  if (taskIds.length === 0) return;
  await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(inArray(tasks.id, [...taskIds]))
    .orderBy(...parentFirstTaskOrder)
    .for(TASK_ROW_LOCK);
  await tx
    .select({ taskId: taskStates.taskId })
    .from(taskStates)
    .where(inArray(taskStates.taskId, [...taskIds]))
    .orderBy(taskStates.taskId)
    .for("update");
}

export interface ValidatorRecycleStop {
  roundId: string;
  validator: {
    id: number;
    taskId: string;
    runtimeId: string;
    executionGeneration: number;
    turnIncarnationId: string;
    validatorRecycleToken: string | null;
    validatorRecycleStopConfirmedAt: Date | null;
  };
}

/**
 * Arm a recycle stop for each validator whose running pass a cancellation
 * ended. The armed token makes admission defer the validator's next pass until
 * the stop confirms; the recycled validator keeps its provider session. The stop and its origin belong to the validator's own task, whose
 * cycle the effect carries: a goal reviewer's stop is a goal effect, since the
 * stop handler matches the agent on the effect's task. A validator with a
 * pending recycle already owns a stop and is skipped. Owner tasks lock here;
 * callers that hold the round's task took them first through
 * `prelockCancelRoundOwnerTasks`.
 */
export async function armValidatorRecycleStops(
  tx: Tx,
  input: { reason: string; stops: readonly ValidatorRecycleStop[] },
): Promise<number[]> {
  const candidates = input.stops
    .filter(
      ({ validator }) =>
        validator.validatorRecycleToken === null ||
        validator.validatorRecycleStopConfirmedAt !== null,
    )
    .toSorted((left, right) => left.validator.id - right.validator.id);
  if (candidates.length === 0) return [];
  const ownerTaskIds = [...new Set(candidates.map(({ validator }) => validator.taskId))].sort();
  await lockCancelRoundOwnerTasks(tx, ownerTaskIds);
  const ownerStates = await tx
    .select({ taskId: taskStates.taskId, cycle: taskStates.cycle, phase: taskStates.phase })
    .from(taskStates)
    .where(inArray(taskStates.taskId, ownerTaskIds));
  const ownerCycles = new Map(ownerStates.map((state) => [state.taskId, state.cycle]));
  const closedOwnerTaskIds = new Set(
    ownerStates.filter((state) => state.phase === "closed").map((state) => state.taskId),
  );
  // A closed owner already has terminal teardown for this exact execution.
  const armable = [];
  for (const stop of candidates) {
    if (closedOwnerTaskIds.has(stop.validator.taskId)) continue;
    const [round] = await tx
      .select({ taskId: validationRounds.taskId })
      .from(validationRounds)
      .where(eq(validationRounds.id, stop.roundId));
    if (
      await readTaskExecutionPaused(tx, {
        taskId: round?.taskId ?? stop.validator.taskId,
        agentId: stop.validator.id,
      })
    )
      continue;
    armable.push(stop);
  }
  if (armable.length === 0) return [];
  const recycleToken = (validator: ValidatorRecycleStop["validator"]) =>
    `validator:${String(validator.id)}:recycle:${String(validator.executionGeneration)}`;
  for (const { validator } of armable) {
    const armed = await tx
      .update(agents)
      .set({
        validatorRecycleToken: recycleToken(validator),
        validatorRecycleStopConfirmedAt: null,
        ...strandedRepairEpisodeValues({
          validatorRecycleToken: recycleToken(validator),
          validatorRecycleStopConfirmedAt: null,
        }),
      })
      .where(
        and(
          eq(agents.id, validator.id),
          eq(agents.taskId, validator.taskId),
          eq(agents.executionGeneration, validator.executionGeneration),
          nullablePredicate(agents.validatorRecycleToken, validator.validatorRecycleToken),
          nullablePredicate(
            agents.validatorRecycleStopConfirmedAt,
            validator.validatorRecycleStopConfirmedAt,
          ),
        ),
      )
      .returning({ id: agents.id });
    if (armed.length !== 1) {
      throw new ValidationCancellationConflictError(
        `validator owner ${String(validator.id)} changed`,
      );
    }
  }
  const origins = new Map<
    string,
    { ownerTaskId: string; roundId: string; stops: ValidatorRecycleStop[] }
  >();
  for (const stop of armable) {
    const key = `${stop.validator.taskId}:${stop.roundId}`;
    const origin = origins.get(key) ?? {
      ownerTaskId: stop.validator.taskId,
      roundId: stop.roundId,
      stops: [],
    };
    origin.stops.push(stop);
    origins.set(key, origin);
  }
  for (const { ownerTaskId, roundId, stops } of origins.values()) {
    const originCycle = ownerCycles.get(ownerTaskId);
    if (originCycle === undefined) {
      throw new Error(`task ${ownerTaskId} has no lifecycle projection`);
    }
    await armOriginKeyEffects(
      tx,
      {
        taskId: ownerTaskId,
        originKey: stableTaskEffectOriginKey("validation_round_cancel", roundId),
        originCycle,
      },
      preallocateEffectIntents(
        stops.map(({ validator }) => ({
          kind: "runtime_stop" as const,
          target: String(validator.id),
          payload: { reason: input.reason, validatorRecycleToken: recycleToken(validator) },
          runtimeOwner: {
            runtimeId: validator.runtimeId,
            agentId: String(validator.id),
            executionGeneration: validator.executionGeneration,
            spawnIncarnationId: validator.turnIncarnationId,
          },
        })),
      ),
    );
  }
  return armable.map(({ validator }) => validator.id);
}

async function lockValidationTaskOwner(tx: Tx, taskId: string): Promise<void> {
  await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, taskId)).for(TASK_ROW_LOCK);
  await tx
    .select({ taskId: taskStates.taskId })
    .from(taskStates)
    .where(eq(taskStates.taskId, taskId))
    .for("update");
}

/**
 * A goal owner joined the pass's round after `lockValidationTaskForPass` read
 * the round's goal owners and before it held the pass's task. Locking that goal
 * now would put it after the child, so the transaction retries instead.
 */
class ValidationRoundOwnerPrelockStaleError extends Error {
  constructor(readonly validationId: string) {
    super(`validation ${validationId} round goal owners changed while locking`);
    this.name = "ValidationRoundOwnerPrelockStaleError";
  }
}

const VALIDATION_ROUND_OWNER_PRELOCK_ATTEMPTS = 3;

/**
 * Run a root settlement transaction again when its round goal-owner prelock went
 * stale. A caller's transaction (`Tx`, or a fence transaction) has already
 * taken its goal prefixes, so the error propagates to it unchanged.
 */
export async function withValidationRoundOwnerPrelockRetry<T>(
  db: AppDb | Tx,
  run: () => Promise<T>,
): Promise<T> {
  if (!("$client" in db)) return run();
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      if (
        !(error instanceof ValidationRoundOwnerPrelockStaleError) ||
        attempt >= VALIDATION_ROUND_OWNER_PRELOCK_ATTEMPTS
      )
        throw error;
    }
  }
}

/**
 * The pass's task, and the tasks other than it that settling its round locks:
 * the goal of every goal-backed requester, and the task of every goalie a round
 * settlement notice can address (`materializeValidationSettlement` picks it
 * from any pass, terminal ones included). Unlocked discovery.
 */
async function readValidationRoundGoalOwnerTaskIds(
  db: AppDb | Tx,
  validationId: string,
): Promise<{ taskId: string; owners: string[] } | null> {
  const sibling = alias(validations, "round_sibling");
  const rows = await db
    .select({
      taskId: validations.taskId,
      taskKind: tasks.kind,
      requesterKind: sibling.requesterKind,
      requesterTaskId: sibling.requesterTaskId,
      requesterAgentTaskId: agents.taskId,
    })
    .from(validations)
    .innerJoin(tasks, eq(tasks.id, validations.taskId))
    .innerJoin(
      sibling,
      or(eq(sibling.id, validations.id), eq(sibling.roundId, validations.roundId)),
    )
    .leftJoin(agents, eq(agents.id, sibling.requestedByAgentId))
    .where(eq(validations.id, validationId));
  const [first] = rows;
  if (!first) return null;
  const owners = new Set<string>();
  for (const row of rows) {
    if (!isGoalBackedReviewPass({ ...row, taskId: first.taskId }, row.taskKind)) continue;
    if (row.requesterTaskId !== null) owners.add(row.requesterTaskId);
    if (row.requesterKind === "goalie" && row.requesterAgentTaskId !== null)
      owners.add(row.requesterAgentTaskId);
  }
  owners.delete(first.taskId);
  return { taskId: first.taskId, owners: [...owners].sort() };
}

/**
 * Lock the pass's task for a terminal writer. Settlement may go on to lock a
 * goal owner of the round (the goalie its notice addresses), and goals precede
 * their children, so every such owner is locked first, parent-first.
 */
export async function lockValidationTaskForPass(tx: Tx, validationId: string): Promise<void> {
  const pass = await readValidationRoundGoalOwnerTaskIds(tx, validationId);
  if (!pass) throw new McpToolError("validation pass not found");
  await lockCancelRoundOwnerTasks(tx, pass.owners);
  await lockValidationTaskOwner(tx, pass.taskId);
  // Passes join a round only under its task lock, so this answer is final.
  const held = new Set(pass.owners);
  const current = await readValidationRoundGoalOwnerTaskIds(tx, validationId);
  if (current?.owners.some((id) => !held.has(id)))
    throw new ValidationRoundOwnerPrelockStaleError(validationId);
}

/**
 * Fence gates for a validator completing its pass: its own runtime, and the
 * runtimes the reviewed task and that task's goal are pinned to. The completion
 * updates those task rows more than once, and the recycle of a live validator
 * updates the validator's row twice. PostgreSQL re-checks a row's foreign keys
 * when its own transaction updates it again. That check locks the runtime,
 * which deletion holds while it waits for the tasks. The gate makes deletion
 * wait before it takes the runtime row.
 */
export async function readCompletionRuntimeIds(
  db: AppDb | Tx,
  validatorAgentId: number,
): Promise<string[]> {
  const goal = alias(tasks, "goal_task");
  const rows = await db
    .select({
      validator: agents.runtimeId,
      reviewed: tasks.runtimeId,
      goal: goal.runtimeId,
    })
    .from(agents)
    .leftJoin(
      validations,
      and(eq(validations.validatorAgentId, agents.id), eq(validations.status, "running")),
    )
    .leftJoin(tasks, eq(tasks.id, validations.taskId))
    .leftJoin(goal, eq(goal.id, tasks.goalTaskId))
    .where(eq(agents.id, validatorAgentId));
  return rows.flatMap((row) => [row.validator, row.reviewed, row.goal]).filter((id) => id !== null);
}

/** `inTransaction` for a pass terminal writer: a root transaction retries a stale owner prelock. */
function inSettlementTransaction<T>(db: AppDb | Tx, run: (tx: Tx) => Promise<T>): Promise<T> {
  return withValidationRoundOwnerPrelockRetry(db, () => inTransaction(db, run));
}

/** Serialize a pass terminal writer against every sibling in its round. */
export async function lockValidationRoundForPass(tx: Tx, validationId: string): Promise<string> {
  const [identity] = await tx
    .select({ roundId: validations.roundId })
    .from(validations)
    .where(eq(validations.id, validationId))
    .limit(1);
  if (!identity?.roundId) throw new McpToolError("validation pass has no round owner");
  const [round] = await tx
    .select({ id: validationRounds.id })
    .from(validationRounds)
    .where(eq(validationRounds.id, identity.roundId))
    .for("update")
    .limit(1);
  if (!round) throw new McpToolError("validation round not found");
  return round.id;
}

/**
 * One pass's report — its summary and findings with agent-facing refs — as the
 * settlement notice carries it. The `ValidationCompleted` event is stamped from
 * the same function so the two never disagree about what a pass returned.
 */
export async function passReportPayload(
  tx: Tx,
  validationId: string,
): Promise<{ summary: string | null; findings: ValidationSettlementDeliveryFindingPayload[] }> {
  const [pass] = await tx
    .select({ number: validations.number, result: validations.result, projectSlug: projects.slug })
    .from(validations)
    .innerJoin(projects, eq(projects.id, validations.projectId))
    .where(eq(validations.id, validationId))
    .limit(1);
  if (!pass) throw new Error(`validation ${validationId} not found`);
  const findingRows = await tx
    .select()
    .from(validationFindings)
    .where(eq(validationFindings.validationId, validationId))
    .orderBy(validationFindings.position);
  return {
    summary: pass.result,
    findings: findingRows.map((finding) => ({
      id: finding.id,
      ref: formatValidationFindingRef(pass.projectSlug, pass.number, finding.position + 1),
      severity: finding.severity,
      title: finding.title,
      detail: finding.detail,
      path: finding.path,
      refs: finding.refs ?? [],
      decisionStatus: finding.decisionStatus,
      status: finding.status,
      closedReason: finding.closedReason,
      proposal: finding.proposal,
    })),
  };
}

async function deliveryPayload(tx: Tx, round: typeof validationRounds.$inferSelect) {
  const [project] = await tx
    .select({ slug: projects.slug })
    .from(projects)
    .where(eq(projects.id, round.projectId))
    .limit(1);
  if (!project) throw new Error(`validation round ${round.id} has no project`);
  const passRows = await tx
    .select()
    .from(validations)
    .where(eq(validations.roundId, round.id))
    .orderBy(validations.id);
  const reports = new Map<string, Awaited<ReturnType<typeof passReportPayload>>>();
  for (const pass of passRows) reports.set(pass.id, await passReportPayload(tx, pass.id));
  const unavailableSummaries = new Map<string, string>();
  for (const pass of passRows) {
    if (pass.status !== "unavailable" || pass.purpose !== "reverify") continue;
    const [assignment] = pass.assignmentTodoId
      ? await tx
          .select({ content: todos.content })
          .from(todos)
          .where(eq(todos.id, pass.assignmentTodoId))
          .limit(1)
      : [];
    unavailableSummaries.set(
      pass.id,
      [
        `Original reviewer ${pass.validatorAgentId === null ? "no longer exists" : `agent ${String(pass.validatorAgentId)}`} unavailable.`,
        pass.result ?? pass.unavailableReason ?? "Repair review could not run.",
        ...(assignment ? [assignment.content] : []),
      ].join("\n\n"),
    );
  }
  return {
    roundId: round.id,
    projectId: round.projectId,
    taskId: round.taskId,
    targetKind: round.targetKind,
    planId: round.planId,
    resultId: round.resultId,
    attemptId: round.attemptId,
    passes: passRows.map((pass) => ({
      validationId: pass.id,
      validationRef: formatValidationRef(project.slug, pass.number),
      status: pass.status,
      unavailableCode: pass.unavailableCode,
      requestedRoleSlug: pass.requestedRoleSlug,
      requesterKind: pass.requesterKind ?? "system",
      requestedByAgentId: pass.requestedByAgentId,
      requesterUserId: pass.requesterUserId,
      requesterTaskId: pass.requesterTaskId,
      summary:
        unavailableSummaries.get(pass.id) ??
        ([pass.result, pass.unavailableReason]
          .filter((value, index, all) => value !== null && all.indexOf(value) === index)
          .join("\n\n") ||
          null),
      findings: reports.get(pass.id)?.findings ?? [],
    })),
  };
}

/** Write the round's settlement notice beside the transition that owns it. */
/** The agent a settlement notice was queued for, with the spawn armed to read it. */
interface SettlementNoticeTarget {
  agentId: number;
  armed: ArmedAgentSpawnRepair | null;
}

async function materializeValidationSettlement(
  tx: Tx,
  round: typeof validationRounds.$inferSelect,
  outcome: {
    /** The round gave a verdict on its target. */
    targetSettled: boolean;
    /** The round may leave its Plan waiting: it is not replaced, closed or failed. */
    planMayHold: boolean;
    cancellationReason?: string;
  },
): Promise<{
  event: EventRow | undefined;
  companion: EventRow | undefined;
  goalPlanReview: { childTaskId: string; planId: string } | null;
  notice: SettlementNoticeTarget | undefined;
}> {
  const payload = await deliveryPayload(tx, round);
  const [targetTask] = await tx
    .select({ kind: tasks.kind })
    .from(tasks)
    .where(eq(tasks.id, round.taskId))
    .limit(1);
  const goaliePass = payload.passes.find((pass) => pass.requesterKind === "goalie");
  // A round the goalie requested reports to the goalie. Every other round is
  // the task's own review, and its findings belong to the task's coordinator,
  // goal child or not. The goalie acts as the user for a child: it hears about
  // escalations and Plan holds below, through its own durable paths.
  const coordinator =
    goaliePass === undefined ? await getCoordinatorAgentForTask(tx, payload.taskId) : null;
  const targetAgentId = goaliePass?.requestedByAgentId ?? coordinator?.id ?? null;
  if (targetAgentId === null) throw new Error("validation settlement has no delivery owner");

  const [preview] = await tx
    .select({ taskId: agents.taskId })
    .from(agents)
    .where(eq(agents.id, targetAgentId))
    .limit(1);
  if (!preview) throw new Error("validation settlement delivery owner not found");
  await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(eq(tasks.id, preview.taskId))
    .for(TASK_ROW_LOCK)
    .limit(1);
  const [recipientState] = await tx
    .select({ phase: taskStates.phase, outcome: taskStates.outcome })
    .from(taskStates)
    .where(eq(taskStates.taskId, preview.taskId))
    .for("update")
    .limit(1);
  const [target] = await tx
    .select()
    .from(agents)
    .where(and(eq(agents.id, targetAgentId), eq(agents.taskId, preview.taskId)))
    .for("update")
    .limit(1);
  if (!target) throw new Error("validation settlement delivery owner not found");
  // A closing transaction cancels its running rounds after projecting the
  // close; that recipient owes no notice, wake, or spawn.
  const recipientOwesInput =
    !recipientState ||
    closedTaskAdmitsPendingInput(recipientState, { kind: "validation_settlement" });

  const bridge = goalBridgeModule;
  if (
    (target.taskId !== payload.taskId && goaliePass?.requesterTaskId !== target.taskId) ||
    !(await bridge.goalSettlementRecipientAllowedInTransaction(tx, payload.taskId, target.taskId))
  ) {
    return { event: undefined, companion: undefined, goalPlanReview: null, notice: undefined };
  }
  const unavailableRefs = await unavailableForwardedWireframeRefsInTransaction(tx, {
    taskId: target.taskId,
    markdown: payload.passes.flatMap((pass) =>
      pass.findings.flatMap((finding) => [finding.title, finding.detail ?? "", finding.path ?? ""]),
    ),
    selectedWireframeRefs: payload.passes.flatMap((pass) =>
      pass.findings.flatMap((finding) => finding.refs.flatMap((ref) => (ref.ref ? [ref.ref] : []))),
    ),
  });
  // Keep the findings and authored prose. Remove stale citations from the
  // actionable refs list and identify them in case they also appear in prose.
  const reportPayload =
    unavailableRefs.size === 0
      ? payload
      : {
          ...payload,
          passes: payload.passes.map((pass) => ({
            ...pass,
            findings: pass.findings.map((finding) => ({
              ...finding,
              refs: finding.refs.filter((ref) => !ref.ref || !unavailableRefs.has(ref.ref)),
            })),
          })),
        };

  // A goal's own round reports to its goalie in goalie format, whichever
  // origin requested it.
  const report =
    goaliePass !== undefined || targetTask?.kind === "goal"
      ? await bridge.composeGoalieValidationSettlementNotice(tx, reportPayload, target.taskId)
      : bridge.composeChildValidationSettlementNotice(
          reportPayload,
          await loadSubmissionOutlook(tx, { taskId: payload.taskId, kind: payload.targetKind }),
        );
  const body = [
    ...(outcome.cancellationReason === undefined
      ? []
      : [await validationCancellationHeader(tx, round, outcome.cancellationReason)]),
    report,
    ...(unavailableRefs.size === 0
      ? []
      : [
          `Wireframe citations unavailable to this recipient: ${[...unavailableRefs].map((ref) => `\`${ref}\``).join(", ")}.`,
        ]),
  ].join("\n\n");
  const event = await insertTaskEventRow(tx, {
    taskId: target.taskId,
    agentId: target.id,
    eventType: "SystemInput",
    source: "system",
    payload: buildSystemInputPayload({ kind: "validation_settlement", text: body }),
  });
  if (!event) throw new Error("validation settlement event insert returned no row");
  const pending = recipientOwesInput
    ? await insertPendingAgentInput(
        tx,
        {
          id: `validation-round:${round.id}:settlement`,
          taskId: target.taskId,
          targetAgentId: target.id,
          payload: body,
          kind: "validation_settlement",
          triggeringEventId: event.id,
          notificationId: `validation-round:${round.id}:settlement`,
        },
        { coveredByEventId: event.id },
      )
    : undefined;
  // The parent's chat row mirrors an input actually admitted for its coordinator.
  const companion =
    pending?.row && goaliePass && target.taskId !== round.taskId
      ? await insertChildTransitionCompanion(
          tx,
          target.taskId,
          childTransitionCompanion(round.taskId, `validation-round:${round.id}:settlement`, {
            transition: outcome.targetSettled ? "validation_completed" : "validation_stopped",
          }),
        )
      : undefined;
  const companionCollected =
    companion &&
    collectPostcommitPublication(tx, `task-event:${companion.id}`, async (root, authority) => {
      await publishInsertedTaskEvent(root, companion, authority);
    });
  // A resting coordinator's review wake must exist before the post-commit spawn
  // and drain, or they deliver the input queued during its rest ahead of it.
  if (
    recipientOwesInput &&
    goaliePass === undefined &&
    round.targetKind === "result" &&
    outcome.targetSettled
  ) {
    await armRestedCoordinatorReviewWakeInTransaction(tx, target);
  }
  // A spawn consumes the notice; otherwise the notice is drained after commit,
  // which on a parked task is the wake.
  const notice: SettlementNoticeTarget = {
    agentId: target.id,
    armed: recipientOwesInput
      ? armedSpawnFromQueuedInputRoute(
          await armSpawnForQueuedInputInTransaction(tx, { agent: target }),
        )
      : null,
  };
  if (target.state === "dreaming") {
    await tx
      .update(agents)
      .set({ state: "idle", stoppedAt: null, runningSince: null })
      .where(eq(agents.id, target.id));
  }

  const hasGateHoldingFinding = payload.passes.some((pass) =>
    pass.findings.some(
      (finding) =>
        finding.severity === "BLOCKER" ||
        finding.severity === "MAJOR" ||
        finding.decisionStatus === "pending" ||
        finding.decisionStatus === "suggested",
    ),
  );
  const targetOwner =
    payload.targetKind === "plan"
      ? payload.planId
        ? { targetKind: "plan" as const, planId: payload.planId }
        : undefined
      : payload.attemptId
        ? { targetKind: "result" as const, attemptId: payload.attemptId }
        : undefined;
  if (
    outcome.targetSettled &&
    targetTask?.kind !== "goal" &&
    goaliePass === undefined &&
    !hasGateHoldingFinding &&
    targetOwner !== undefined &&
    // Pass-local advice cannot retire obligations that still hold the target.
    (
      await validationTargetGateState(tx, {
        taskId: payload.taskId,
        roundId: round.id,
        target: targetOwner,
      })
    ).open &&
    (
      await settlementHeldFindingsForTarget(tx, {
        taskId: payload.taskId,
        target: targetOwner,
      })
    ).length === 0
  ) {
    await closeOrdinaryFindingsOnAcceptance(tx, {
      taskId: payload.taskId,
      commandId: `validation-round:${round.id}:accept-advice`,
      target: targetOwner,
    });
  }
  const goalPlanReview =
    goaliePass === undefined && outcome.planMayHold
      ? await armGoalChildOwnerSignals(tx, round)
      : null;
  return { event, companion: companionCollected ? undefined : companion, goalPlanReview, notice };
}

/**
 * The goalie's share of a direct goal child's own round. Both writes touch
 * only child-owned rows: goal-child writers lock the parent first, and this
 * transaction already holds child locks. Delivery runs later in its own
 * transaction through the delivery choke.
 *
 * A Plan left waiting arms the durable plan-review notice, whether the round
 * settled it at `awaiting_goalie` or ended without a verdict at
 * `awaiting_user`. A round the goalie requested tells it through its own notice.
 * Escalations need nothing here: only a coordinator `needs_decision` makes a
 * finding pending, and `decideFinding` writes its owner intent.
 */
async function armGoalChildOwnerSignals(
  tx: Tx,
  round: typeof validationRounds.$inferSelect,
): Promise<{ childTaskId: string; planId: string } | null> {
  if (round.targetKind !== "plan" || round.planId === null) return null;
  const [state] = await tx
    .select({ phase: taskStates.phase, planGate: taskStates.planGate, cycle: taskStates.cycle })
    .from(taskStates)
    .where(eq(taskStates.taskId, round.taskId))
    .limit(1);
  if (state?.phase !== "plan" || !isGoaliePlanHoldGate(state.planGate)) return null;
  const owners = await readLifecycleOwnerIds(tx, round.taskId, state.cycle);
  if (owners.currentPlanId !== round.planId) return null;
  return armGoalChildPlanHold(tx, {
    childTaskId: round.taskId,
    planId: round.planId,
    cycle: state.cycle,
    hold: { kind: "round", roundId: round.id },
  });
}

/** Project cancellation only while the exact round still owns the current target. */
export async function projectCurrentValidationRoundCancellation(
  tx: Tx,
  locked: LockedValidationCancellation,
): Promise<void> {
  const { round, request } = locked;
  const [state] = await tx
    .select()
    .from(taskStates)
    .where(eq(taskStates.taskId, round.taskId))
    .limit(1);
  if (!state || state.phase === "closed") return;
  const owners = await readLifecycleOwnerIds(tx, round.taskId, state.cycle);
  if (round.targetKind === "plan") {
    if (
      state.phase !== "plan" ||
      owners.currentPlanId === null ||
      owners.currentPlanId !== round.planId ||
      owners.activePlanValidationRoundId !== round.id
    )
      return;
    const [plan] = await tx
      .select({ approvalStatus: plans.approvalStatus })
      .from(plans)
      .where(and(eq(plans.id, owners.currentPlanId), eq(plans.isCurrent, true)))
      .limit(1);
    if (plan?.approvalStatus !== "pending") return;
  } else if (
    owners.currentResultId !== round.resultId ||
    owners.currentResultAttemptId !== round.attemptId ||
    owners.activeResultValidationRoundId !== round.id
  )
    return;
  // Both callers are a member's own action: the cancel command and turning
  // automatic validation off.
  await projectRoundTerminal(tx, round, request.reason, true, "member");
  if (round.targetKind !== "plan" || (await roundHasGoaliePass(tx, round.id))) return;
  // The round row ends later in this transaction; the notice is dispatched
  // after commit, when both writes are visible.
  const hold = await armGoalChildOwnerSignals(tx, round);
  if (hold !== null) await dispatchGoalPlanReview(tx, hold);
}

async function roundHasGoaliePass(tx: Tx, roundId: string): Promise<boolean> {
  const [pass] = await tx
    .select({ id: validations.id })
    .from(validations)
    .where(and(eq(validations.roundId, roundId), eq(validations.requesterKind, "goalie")))
    .limit(1);
  return pass !== undefined;
}

async function projectRoundTerminal(
  tx: Tx,
  round: typeof validationRounds.$inferSelect,
  reason: string,
  cancelled: boolean,
  cause?: "member",
  options: { releaseForPublication: boolean } = { releaseForPublication: true },
): Promise<{ task: typeof tasks.$inferSelect; transitionId: string } | null> {
  const [state] = await tx
    .select()
    .from(taskStates)
    .where(eq(taskStates.taskId, round.taskId))
    .limit(1);
  if (!state) throw new Error(`task ${round.taskId} has no lifecycle projection`);
  if (state.phase === "closed") return null;
  const target =
    round.targetKind === "plan"
      ? { kind: "plan" as const, planId: round.planId ?? "missing-plan" }
      : {
          kind: "result" as const,
          resultId: round.resultId ?? "missing-result",
          attemptId: round.attemptId ?? "missing-attempt",
        };
  const [task] = await tx.select().from(tasks).where(eq(tasks.id, round.taskId)).limit(1);
  if (!task) throw new Error(`task ${round.taskId} not found`);
  const planApprovalOwner: "automatic" | "user" | "goalie" | "parent" | null =
    target.kind === "plan"
      ? task.kind === "goal"
        ? "user"
        : task.requirePlanApproval
          ? taskChildRouting(task).planApprovalOwner !== "parent" || task.parentTaskId === null
            ? "user"
            : task.goalTaskId === null
              ? "parent"
              : "goalie"
          : "automatic"
      : null;
  const payload = cancelled
    ? {
        type: "ValidationUnavailable" as const,
        cycle: state.cycle,
        roundId: round.id,
        owner: target,
        reason,
        ...(cause ? { cause } : {}),
      }
    : {
        type: "RoundSettled" as const,
        cycle: state.cycle,
        roundId: round.id,
        target,
        reason,
        planApprovalOwner,
      };
  const lifecycle = await appendAndProjectTaskLifecycle(tx, {
    taskId: round.taskId,
    dedupeKey: `validation-round:${round.id}:${cancelled ? "cancelled" : "settled"}`,
    previousLifecycleEventId: state.lastLifecycleEventId,
    source: "system",
    payload,
    lockOwners: () =>
      Promise.resolve(
        ownerSnapshot(
          round.targetKind === "plan"
            ? { kind: "plan", taskId: round.taskId, planId: round.planId ?? "missing-plan" }
            : {
                kind: "result",
                taskId: round.taskId,
                resultId: round.resultId ?? "missing-result",
                attemptId: round.attemptId ?? "missing-attempt",
              },
          round.id,
        ),
      ),
    onApplied: () => Promise.resolve({ value: undefined, taskViewsChanged: true }),
  });
  if (!lifecycle.applied) throw new McpToolError("validation round target is no longer current");
  await requestTaskDispatch(tx, round.taskId);
  if (cancelled && round.targetKind === "result" && round.attemptId !== null) {
    await tx
      .update(resultAttempts)
      // A round that failed the task is no release: `failed` keeps every
      // publication path, including the released-Result repair sweep, off it.
      .set({
        validationStanding: options.releaseForPublication ? "unavailable" : "failed",
        updatedAt: new Date(),
      })
      .where(eq(resultAttempts.id, round.attemptId));

    await bumpResultCards(tx, round.attemptId);
    // The round released the Result without a verdict. It still owes its pull
    // request, which plain Accept waits for — unless the round failed the task.
    if (round.resultId !== null && options.releaseForPublication) {
      await renewReleasedPush(tx, round.taskId, round.id);
      await armResultPublicationRequested(tx, {
        taskId: round.taskId,
        resultId: round.resultId,
        attemptId: round.attemptId,
        cycle: state.cycle,
        previousLifecycleEventId: lifecycle.event.id,
        ownerSnapshot: {
          ...ownerSnapshot(
            {
              kind: "result",
              taskId: round.taskId,
              resultId: round.resultId,
              attemptId: round.attemptId,
            },
            round.id,
          ),
          activeResultValidationRoundId: null,
        },
      });
    }
  }
  return { task, transitionId: lifecycle.event.id };
}

/**
 * `full` is the only effort that promises a verdict rather than a best effort.
 * Once its budget is spent and the task still owes BLOCKER or MAJOR work, the
 * round settling is where that promise comes due: the task fails.
 *
 * `light` and `medium` settle the same way they always do. They release.
 */
/**
 * Assigned re-verification passes of the round's task and kind that left an
 * open protected user lineage unchecked: `unavailable`, or `errored` with the
 * lineage still assigned to them.
 */
async function uncheckedUserRepairPasses(
  tx: Tx,
  round: typeof validationRounds.$inferSelect,
): Promise<string[]> {
  const root = alias(validationFindings, "unchecked_user_lineage_root");
  const rootValidation = alias(validations, "unchecked_user_lineage_root_validation");
  const assigned = alias(validations, "unchecked_user_repair_pass");
  const rows = await tx
    .selectDistinct({ id: assigned.id })
    .from(validationFindings)
    .innerJoin(validations, eq(validations.id, validationFindings.validationId))
    .innerJoin(tasks, eq(tasks.id, validations.taskId))
    .innerJoin(assigned, eq(assigned.id, validationFindings.reverifyValidationId))
    .innerJoin(root, eq(root.id, validationFindings.lineageRootFindingId))
    .innerJoin(rootValidation, eq(rootValidation.id, root.validationId))
    .where(
      and(
        eq(validations.taskId, round.taskId),
        ne(tasks.kind, "goal"),
        eq(validations.kind, round.targetKind),
        isNull(validationFindings.carriedToTaskId),
        // The planner's cutoff: a repair it no longer assigns holds nothing.
        or(
          isNull(tasks.automaticReverificationCutoffValidationNumber),
          gt(validations.number, tasks.automaticReverificationCutoffValidationNumber),
        ),
        eq(validationFindings.status, "open"),
        inArray(assigned.status, ["unavailable", "errored"]),
        userLineageSql("protected", {
          severity: validationFindings.severity,
          rootId: root.id,
          rootDecision: root.decision,
          rootRequesterKind: rootValidation.requesterKind,
        }),
      ),
    );
  return rows.map((row) => row.id);
}

async function withoutUserRepairLineages<T extends { lineageRootFindingId: string; id: string }>(
  tx: Tx,
  findings: readonly T[],
): Promise<T[]> {
  if (findings.length === 0) return [];
  const root = alias(validationFindings, "full_effort_lineage_root");
  const rootValidation = alias(validations, "full_effort_lineage_root_validation");
  const userRows = await tx
    .select({ id: validationFindings.id })
    .from(validationFindings)
    .innerJoin(root, eq(root.id, validationFindings.lineageRootFindingId))
    .innerJoin(rootValidation, eq(rootValidation.id, root.validationId))
    .where(
      and(
        inArray(
          validationFindings.id,
          findings.map((finding) => finding.id),
        ),
        userLineageSql("any", {
          severity: validationFindings.severity,
          rootId: root.id,
          rootDecision: root.decision,
          rootRequesterKind: rootValidation.requesterKind,
        }),
      ),
    );
  const user = new Set(userRows.map((row) => row.id));
  return findings.filter((finding) => !user.has(finding.id));
}

/** Ask the owner to decide a Plan whose validation gave no verdict. */
export async function raisePlanNeedsDecision(
  tx: Tx,
  input: {
    task: Pick<typeof tasks.$inferSelect, "id" | "title" | "createdBy">;
    planId: string;
    reason: string;
  },
): Promise<void> {
  collectNotificationPublicationKeys(
    tx,
    await raiseNotification(tx, {
      userId: input.task.createdBy,
      taskId: input.task.id,
      category: "planApproval",
      subjectRef: `plan:${input.planId}`,
      title: "Plan needs a decision",
      body: `${input.task.title}: ${input.reason}`,
      url: (await buildTaskPath(tx, input.task.id)) ?? "/",
    }),
  );
}

async function readPlanGate(tx: Tx, taskId: string): Promise<string | null> {
  const [state] = await tx
    .select({ phase: taskStates.phase, planGate: taskStates.planGate })
    .from(taskStates)
    .where(eq(taskStates.taskId, taskId))
    .limit(1);
  return state?.phase === "plan" ? state.planGate : null;
}

/**
 * Raise the owner's notification when the round's end itself leaves a Plan with
 * a lost fresh pass waiting. `recordPlanValidationUnavailable` moves the gate
 * and raises its own notification for the last loss it records, so the gate has
 * left `validating` before that round settles. A completed last pass announces
 * the Plan itself.
 */
async function raiseSettledPlanDecision(
  tx: Tx,
  round: typeof validationRounds.$inferSelect,
  input: { gateBefore: string | null; lastStatus: SettleValidationPassInput["status"] },
): Promise<void> {
  if (round.targetKind !== "plan" || round.planId === null) return;
  if (input.gateBefore !== "validating" || input.lastStatus === "completed") return;
  if ((await readPlanGate(tx, round.taskId)) !== "awaiting_user") return;
  const [lost] = await tx
    .select({ reason: validations.unavailableReason })
    .from(validations)
    .where(
      and(
        eq(validations.roundId, round.id),
        sql`${validations.purpose} IS DISTINCT FROM 'reverify'`,
        eq(validations.status, "unavailable"),
      ),
    )
    .orderBy(validations.completedAt)
    .limit(1);
  if (!lost) return;
  const [task] = await tx
    .select({ id: tasks.id, title: tasks.title, createdBy: tasks.createdBy })
    .from(tasks)
    .where(eq(tasks.id, round.taskId))
    .limit(1);
  if (!task) throw new Error(`task ${round.taskId} not found`);
  await raisePlanNeedsDecision(tx, {
    task,
    planId: round.planId,
    reason: lost.reason ?? "Validation could not complete.",
  });
}

async function armFullEffortFailure(
  tx: Tx,
  round: typeof validationRounds.$inferSelect,
  cycle: number,
  uncheckedRepairPassIds: ReadonlySet<string> = new Set(),
): Promise<boolean> {
  const [task] = await tx
    .select({
      validationEffort: tasks.validationEffort,
      planOffset: tasks.planValidationPassOffset,
      resultOffset: tasks.resultValidationPassOffset,
    })
    .from(tasks)
    .where(eq(tasks.id, round.taskId))
    .limit(1);
  if (task?.validationEffort !== "full") return false;
  const budget = await validationBudgetState(tx, {
    taskId: round.taskId,
    kind: round.targetKind,
    effort: task.validationEffort,
    offset: round.targetKind === "plan" ? task.planOffset : task.resultOffset,
  });
  if (!budget.exhausted) return false;
  // A user-requested lineage is not the budget's promise: it is either still
  // owed a re-verification or closes at the next submission once capped.
  const severe = await withoutUserRepairLineages(
    tx,
    (await openSevereFindingsForKind(tx, { taskId: round.taskId, kind: round.targetKind })).filter(
      (finding) =>
        finding.reverifyValidationId === null ||
        !uncheckedRepairPassIds.has(finding.reverifyValidationId),
    ),
  );
  if (severe.length === 0) return false;
  const targetId = round.targetKind === "plan" ? (round.planId ?? null) : (round.attemptId ?? null);
  if (targetId === null) return false;
  await armOriginKeyEffects(
    tx,
    {
      taskId: round.taskId,
      originKey: stableTaskEffectOriginKey("validation_budget_failure", round.id),
      originCycle: cycle,
    },
    preallocateEffectIntents([
      {
        kind: "validation_budget_failure",
        target: round.id,
        payload: {
          roundId: round.id,
          targetKind: round.targetKind,
          targetId,
          kind: round.targetKind,
          findingIds: severe.map((finding) => finding.id),
        },
      },
    ]),
  );
  return true;
}

async function projectSettledTarget(
  tx: Tx,
  round: typeof validationRounds.$inferSelect,
): Promise<{ sources: TaskEntityDependencySource[]; budgetFailed: boolean }> {
  const [state] = await tx
    .select()
    .from(taskStates)
    .where(eq(taskStates.taskId, round.taskId))
    .limit(1);
  if (!state) throw new Error(`task ${round.taskId} has no lifecycle projection`);
  const [roundTask] = await tx
    .select({ kind: tasks.kind })
    .from(tasks)
    .where(eq(tasks.id, round.taskId))
    .limit(1);
  const goaliePass = await roundHasGoaliePass(tx, round.id);
  const gate = await validationTargetGateState(tx, {
    taskId: round.taskId,
    roundId: round.id,
    target:
      round.targetKind === "plan"
        ? { targetKind: "plan", planId: round.planId ?? "missing-plan" }
        : { targetKind: "result", attemptId: round.attemptId ?? "missing-attempt" },
  });
  const held = await settlementHeldFindingsForTarget(tx, {
    taskId: round.taskId,
    target:
      round.targetKind === "plan"
        ? { targetKind: "plan", planId: round.planId ?? "missing-plan" }
        : { targetKind: "result", attemptId: round.attemptId ?? "missing-attempt" },
  });
  const failed = !gate.open || held.length > 0;
  const snapshot =
    round.targetKind === "plan"
      ? {
          currentPlanId: round.planId,
          activePlanValidationRoundId: null,
          currentResultId: null,
          currentResultAttemptId: null,
          activeResultValidationRoundId: null,
          currentRepositoryHead: null,
        }
      : {
          currentPlanId: null,
          activePlanValidationRoundId: null,
          currentResultId: round.resultId,
          currentResultAttemptId: round.attemptId,
          activeResultValidationRoundId: null,
          currentRepositoryHead: null,
        };
  if (!goaliePass && roundTask?.kind !== "goal" && !failed) {
    await closeOrdinaryFindingsOnAcceptance(tx, {
      taskId: round.taskId,
      target:
        round.targetKind === "plan"
          ? { targetKind: "plan", planId: round.planId ?? "missing-plan" }
          : { targetKind: "result", attemptId: round.attemptId ?? "missing-attempt" },
      commandId: `validation-round:${round.id}:accept-minor-findings`,
    });
  }
  const budgetFailed =
    roundTask?.kind !== "goal" && (await armFullEffortFailure(tx, round, state.cycle));
  if (round.targetKind === "plan") {
    const [task] = await tx
      .select({ requirePlanApproval: tasks.requirePlanApproval })
      .from(tasks)
      .where(eq(tasks.id, round.taskId))
      .limit(1);
    if (roundTask?.kind === "goal" || goaliePass || (!failed && task?.requirePlanApproval))
      return { sources: [], budgetFailed };
    const payload = failed
      ? {
          type: "PlanRejected" as const,
          cycle: state.cycle,
          planId: round.planId ?? "missing-plan",
        }
      : {
          type: "PlanApproved" as const,
          cycle: state.cycle,
          planId: round.planId ?? "missing-plan",
        };
    const lifecycle = await appendAndProjectTaskLifecycle(tx, {
      taskId: round.taskId,
      dedupeKey: `validation-round:${round.id}:target`,
      previousLifecycleEventId: state.lastLifecycleEventId,
      source: "system",
      payload,
      lockOwners: () => Promise.resolve(snapshot),
      onApplied: async () => {
        await tx
          .update(plans)
          .set({ approvalStatus: failed ? "rejected" : "approved", updatedAt: new Date() })
          .where(and(eq(plans.id, round.planId ?? ""), eq(plans.approvalStatus, "pending")));
        if (!failed) {
          await settleFindingsOnPlanApproval(tx, { taskId: round.taskId });
        }
        collectNotificationPublicationKeys(
          tx,
          await resolveNotificationSubjects(tx, [`plan:${round.planId}`]),
        );
        return { value: undefined, taskViewsChanged: true };
      },
    });
    if (!lifecycle.applied) throw new McpToolError("validation round Plan target is stale");
    return { sources: ["plans"], budgetFailed };
  }
  if (goaliePass) return { sources: [], budgetFailed };
  const payload = failed
    ? {
        type: "ResultChangesRequested" as const,
        cycle: state.cycle,
        resultId: round.resultId ?? "missing-result",
        attemptId: round.attemptId ?? "missing-attempt",
        reviewId: round.id,
      }
    : {
        type: "ResultReadyForReview" as const,
        cycle: state.cycle,
        resultId: round.resultId ?? "missing-result",
        attemptId: round.attemptId ?? "missing-attempt",
      };
  const lifecycle = await appendAndProjectTaskLifecycle(tx, {
    taskId: round.taskId,
    dedupeKey: `validation-round:${round.id}:target`,
    previousLifecycleEventId: state.lastLifecycleEventId,
    source: "system",
    payload,
    lockOwners: () => Promise.resolve(snapshot),
    onApplied: async () => {
      await tx
        .update(resultAttempts)
        .set({
          state: failed ? "changes_requested" : "submitted",
          validationStanding: failed ? "failed" : null,
          updatedAt: new Date(),
        })
        .where(eq(resultAttempts.id, round.attemptId ?? ""));
      return { value: undefined, taskViewsChanged: true };
    },
  });
  if (!lifecycle.applied) throw new McpToolError("validation round Result target is stale");

  if (!failed && round.resultId !== null && round.attemptId !== null) {
    await renewReleasedPush(tx, round.taskId, round.id);
    await armResultPublicationRequested(tx, {
      taskId: round.taskId,
      resultId: round.resultId,
      attemptId: round.attemptId,
      cycle: state.cycle,
      previousLifecycleEventId: lifecycle.event.id,
      ownerSnapshot: snapshot,
    });
  }
  return { sources: ["result_attempts"], budgetFailed };
}

/** Remove only the assignment owned by this exact terminal pass. */
export async function deleteTerminalAssignmentInput(
  tx: Tx,
  pass: Pick<
    typeof validations.$inferSelect,
    "id" | "taskId" | "validatorAgentId" | "assignmentTodoId"
  >,
): Promise<void> {
  if (pass.validatorAgentId === null || pass.assignmentTodoId === null) return;
  const [pending] = await tx
    .select({
      id: pendingAgentInputs.id,
      deliveryAttemptId: pendingAgentInputs.deliveryAttemptId,
      sentSpawnIncarnationId: pendingAgentInputs.sentSpawnIncarnationId,
    })
    .from(pendingAgentInputs)
    .where(
      and(
        eq(pendingAgentInputs.notificationId, `validation:${pass.id}:assignment`),
        eq(pendingAgentInputs.taskId, pass.taskId),
        eq(pendingAgentInputs.targetAgentId, pass.validatorAgentId),
        eq(pendingAgentInputs.refId, pass.assignmentTodoId),
        eq(pendingAgentInputs.kind, "question"),
      ),
    )
    .limit(1);
  if (!pending) return;
  await terminallyRemovePendingInput(tx, {
    identity:
      pending.deliveryAttemptId === null || pending.sentSpawnIncarnationId === null
        ? { id: pending.id, deliveryAttemptId: null, sentSpawnIncarnationId: null }
        : {
            id: pending.id,
            deliveryAttemptId: pending.deliveryAttemptId,
            sentSpawnIncarnationId: pending.sentSpawnIncarnationId,
          },
    reason: "dropped",
    cause: "refused",
  });
}

/** Mark one pass terminal while holding the round serialization lock, then settle once. */
export function settleRoundIfTerminal(
  db: AppDb,
  input: SettleValidationPassInput,
): Promise<ValidationRoundSettlement>;
export function settleRoundIfTerminal(
  db: AppDb | Tx,
  input: SettleValidationPassInput,
  publication: ValidationEntityPublication,
): Promise<ValidationRoundSettlement>;
export async function settleRoundIfTerminal(
  db: AppDb | Tx,
  input: SettleValidationPassInput,
  publication?: ValidationEntityPublication,
): Promise<ValidationRoundSettlement> {
  const ownPublication = captureValidationEntityPublication(db);
  const entityPublication = publication ?? ownPublication;
  let settlementEvent: EventRow | undefined;
  let companionEvent: EventRow | undefined;
  let goalPlanReview: { childTaskId: string; planId: string } | undefined;
  let notice: SettlementNoticeTarget | undefined;
  const result = await inSettlementTransaction(db, async (tx) => {
    settlementEvent = undefined;
    companionEvent = undefined;
    goalPlanReview = undefined;
    notice = undefined;
    await lockValidationTaskForPass(tx, input.validationId);
    const [identity] = await tx
      .select({ roundId: validations.roundId })
      .from(validations)
      .where(eq(validations.id, input.validationId))
      .limit(1);
    if (!identity?.roundId) throw new McpToolError("validation pass has no round owner");
    const [round] = await tx
      .select()
      .from(validationRounds)
      .where(eq(validationRounds.id, identity.roundId))
      .for("update")
      .limit(1);
    if (!round) throw new McpToolError("validation round not found");
    const [pass] = await tx
      .select()
      .from(validations)
      .where(and(eq(validations.id, input.validationId), eq(validations.roundId, round.id)))
      .for("update")
      .limit(1);
    if (!pass) throw new McpToolError("validation pass not found in its round");
    if (
      input.expectedValidatorExecutionGeneration !== undefined &&
      (pass.status === "queued" || pass.status === "running"
        ? pass.validatorExecutionGeneration !== input.expectedValidatorExecutionGeneration
        : pass.status !== input.status)
    ) {
      return {
        roundId: round.id,
        settled: round.status === "settled",
        cancelled: round.status === "cancelled",
      };
    }
    return entityPublication.mutate(tx, round.taskId, async () => {
      const sources = new Set<TaskEntityDependencySource>();
      const value = await (async () => {
        if (pass.status === "queued" || pass.status === "running") {
          sources.add("validations");
          if (pass.assignmentTodoId !== null) sources.add("todos");
          await tx
            .update(validations)
            .set({
              status: input.status,
              result: input.summary ?? input.unavailableReason ?? pass.result,
              unavailableCode: input.unavailableCode ?? pass.unavailableCode,
              unavailableReason: input.unavailableReason ?? pass.unavailableReason,
              reservedRuntimeId: null,
              completedAt: new Date(),
            })
            .where(
              and(eq(validations.id, pass.id), inArray(validations.status, ["queued", "running"])),
            );
          if (pass.reservedRuntimeId !== null)
            await requestRuntimeSlotWake(tx, pass.reservedRuntimeId);
          if (pass.assignmentTodoId !== null) {
            await tx
              .update(todos)
              .set({
                completed: true,
                resolution: input.summary ?? input.unavailableReason ?? input.status,
                completedAt: new Date(),
              })
              .where(and(eq(todos.id, pass.assignmentTodoId), eq(todos.completed, false)));
          }
        } else if (pass.status !== input.status) {
          throw new McpToolError(`validation pass is already ${pass.status}`);
        } else {
          // A caller that terminalized the pass in its own mutation still owns the
          // diagnostics for it. Fill only the columns that write left null, so a
          // settlement that arrives second cannot silently drop the reason.
          const backfill = {
            ...(pass.result === null && (input.summary ?? input.unavailableReason) !== undefined
              ? { result: input.summary ?? input.unavailableReason }
              : {}),
            ...(pass.unavailableCode === null && input.unavailableCode !== undefined
              ? { unavailableCode: input.unavailableCode }
              : {}),
            ...(pass.unavailableReason === null && input.unavailableReason !== undefined
              ? { unavailableReason: input.unavailableReason }
              : {}),
          };
          if (Object.keys(backfill).length > 0) {
            sources.add("validations");
            await tx.update(validations).set(backfill).where(eq(validations.id, pass.id));
          }
        }
        await deleteTerminalAssignmentInput(tx, pass);
        if (round.status !== "running") {
          return {
            roundId: round.id,
            settled: round.status === "settled",
            cancelled: round.status === "cancelled",
          };
        }
        const [remaining] = await tx
          .select({ value: count() })
          .from(validations)
          .where(
            and(
              eq(validations.roundId, round.id),
              inArray(validations.status, ["queued", "running"]),
            ),
          );
        if ((remaining?.value ?? 0) > 0)
          return { roundId: round.id, settled: false, cancelled: false };
        const [completed] = await tx
          .select({ value: count() })
          .from(validations)
          .where(and(eq(validations.roundId, round.id), eq(validations.status, "completed")));
        const cancelled = (completed?.value ?? 0) === 0;
        // A repair nobody could check — its reviewer unavailable, or its pass
        // errored with assigned findings still open — leaves them open on an
        // earlier target, where the clean passes beside it cannot see them: the
        // round is an unavailable review, not a verdict.
        const uncheckedRepairs = await tx
          .select({ id: validations.id })
          .from(validations)
          .where(
            and(
              eq(validations.roundId, round.id),
              eq(validations.purpose, "reverify"),
              or(
                eq(validations.status, "unavailable"),
                and(
                  eq(validations.status, "errored"),
                  exists(
                    tx
                      .select({ id: validationFindings.id })
                      .from(validationFindings)
                      .where(
                        and(
                          eq(validationFindings.reverifyValidationId, validations.id),
                          eq(validationFindings.status, "open"),
                        ),
                      ),
                  ),
                ),
              ),
            ),
          );
        // A protected user repair an earlier round left unchecked still owes
        // its re-verification: a fresh-only retry on the same target is no
        // verdict past it either.
        const uncheckedUserRepairs = cancelled ? [] : await uncheckedUserRepairPasses(tx, round);
        const uncheckedPassIds = new Set([
          ...uncheckedRepairs.map((pass) => pass.id),
          ...uncheckedUserRepairs,
        ]);
        const unavailable = uncheckedPassIds.size > 0;
        const reason = unavailable
          ? "original reviewers unavailable; repair findings remain open"
          : cancelled
            ? "no validation pass completed"
            : "all validation passes are terminal";
        sources.add("reducer");
        sources.add("validations");
        if ((cancelled || unavailable) && round.targetKind === "result")
          sources.add("result_attempts");
        // The passes that did complete still answer to full effort's promise;
        // only the findings nobody could check are set aside. A failure decided
        // here leaves the unavailable Result unreleased for publication.
        let budgetFailed = false;
        if (!cancelled && unavailable) {
          const [owner] = await tx
            .select({ kind: tasks.kind, cycle: taskStates.cycle })
            .from(tasks)
            .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
            .where(eq(tasks.id, round.taskId))
            .limit(1);
          if (owner && owner.kind !== "goal")
            budgetFailed = await armFullEffortFailure(
              tx,
              { ...round, status: "settled" },
              owner.cycle,
              uncheckedPassIds,
            );
        }
        const gateBefore = await readPlanGate(tx, round.taskId);
        await projectRoundTerminal(tx, round, reason, cancelled || unavailable, undefined, {
          releaseForPublication: !budgetFailed,
        });
        const now = new Date();
        await tx
          .update(validationRounds)
          .set({
            status: cancelled ? "cancelled" : "settled",
            settlementReason: reason,
            noticeSentAt: now,
            settledAt: now,
          })
          .where(and(eq(validationRounds.id, round.id), eq(validationRounds.status, "running")));
        if (!cancelled && !unavailable) {
          const projected = await projectSettledTarget(tx, { ...round, status: "settled" });
          budgetFailed = projected.budgetFailed;
          for (const source of projected.sources) sources.add(source);
        }

        if (!budgetFailed)
          await raiseSettledPlanDecision(tx, round, { gateBefore, lastStatus: input.status });
        const materialized = await materializeValidationSettlement(tx, round, {
          targetSettled: !cancelled && !unavailable,
          planMayHold: !budgetFailed,
          ...(cancelled ? { cancellationReason: reason } : {}),
        });
        settlementEvent = materialized.event;
        companionEvent = materialized.companion;
        goalPlanReview = materialized.goalPlanReview ?? undefined;
        notice = materialized.notice;
        if (
          round.targetKind === "result" &&
          !(await readTaskExecutionPaused(tx, {
            taskId: round.taskId,
            ...(pass.validatorAgentId === null ? {} : { agentId: pass.validatorAgentId }),
          }))
        )
          await armTaskQuiescence(tx, round.taskId);
        return { roundId: round.id, settled: !cancelled, cancelled };
      })();
      return { value, sources };
    });
  });
  if (!publication) await ownPublication.publish();
  if ("$client" in db && settlementEvent) await publishInsertedTaskEvent(db, settlementEvent);
  if ("$client" in db && companionEvent) await publishInsertedTaskEvent(db, companionEvent);
  if (goalPlanReview) await dispatchGoalPlanReview(db, goalPlanReview);
  if (notice) await dispatchSettlementNotice(db, notice);
  return result;
}

/** Wake the settlement notice's recipient now; its row is durable, so failure only costs latency. */
async function dispatchSettlementNotice(
  db: AppDb | Tx,
  notice: SettlementNoticeTarget,
): Promise<void> {
  if (!("$client" in db)) return dispatchQueuedInputAfterCommit(db, notice);
  return dispatchSettlementNoticeOnRoot(db, notice);
}

async function dispatchSettlementNoticeOnRoot(
  db: AppDb,
  notice: SettlementNoticeTarget,
): Promise<void> {
  try {
    await dispatchQueuedInputAfterCommit(db, notice);
  } catch (error) {
    console.warn(
      `[validation] settlement notice dispatch to agent ${String(notice.agentId)} failed; leaving it to the scheduler:`,
      error,
    );
  }
}

/** Cancel every live pass in a round and project the target as unavailable. */
export function cancelRound(
  db: AppDb,
  input: { roundId: string; reason: string; commandId?: string },
): Promise<ValidationRoundSettlement>;
export function cancelRound(
  db: AppDb | Tx,
  input: { roundId: string; reason: string; commandId?: string },
  publication: ValidationEntityPublication,
): Promise<ValidationRoundSettlement>;
export async function cancelRound(
  db: AppDb | Tx,
  input: { roundId: string; reason: string; commandId?: string },
  publication?: ValidationEntityPublication,
): Promise<ValidationRoundSettlement> {
  const ownPublication = captureValidationEntityPublication(db);
  const entityPublication = publication ?? ownPublication;
  let settlementEvent: EventRow | undefined;
  let companionEvent: EventRow | undefined;
  let notice: SettlementNoticeTarget | undefined;
  const result = await inTransaction(db, async (tx) => {
    settlementEvent = undefined;
    companionEvent = undefined;
    notice = undefined;
    const [identity] = await tx
      .select({ taskId: validationRounds.taskId })
      .from(validationRounds)
      .where(eq(validationRounds.id, input.roundId))
      .limit(1);
    if (!identity) throw new McpToolError("validation round not found");
    await prelockCancelRoundOwnerTasks(tx, identity.taskId);
    await lockValidationTaskOwner(tx, identity.taskId);
    const [round] = await tx
      .select()
      .from(validationRounds)
      .where(eq(validationRounds.id, input.roundId))
      .for("update")
      .limit(1);
    if (!round) throw new McpToolError("validation round not found");
    if (round.status !== "running") {
      return {
        roundId: round.id,
        settled: round.status === "settled",
        cancelled: round.status === "cancelled",
      };
    }
    const livePasses = await tx
      .select({
        id: validations.id,
        taskId: validations.taskId,
        assignmentTodoId: validations.assignmentTodoId,
        status: validations.status,
        reservedRuntimeId: validations.reservedRuntimeId,
        validatorAgentId: validations.validatorAgentId,
        validatorExecutionGeneration: validations.validatorExecutionGeneration,
      })
      .from(validations)
      .where(
        and(eq(validations.roundId, round.id), inArray(validations.status, ["queued", "running"])),
      )
      .orderBy(validations.id)
      .for("update");
    const now = new Date();
    const validatorAgentIds = [
      ...new Set(livePasses.flatMap((pass) => pass.validatorAgentId ?? [])),
    ].sort((left, right) => left - right);
    const validatorAgents =
      validatorAgentIds.length === 0
        ? []
        : await tx
            .select({
              id: agents.id,
              taskId: agents.taskId,
              runtimeId: agents.runtimeId,
              executionGeneration: agents.executionGeneration,
              turnIncarnationId: agents.turnIncarnationId,
              validatorRecycleToken: agents.validatorRecycleToken,
              validatorRecycleStopConfirmedAt: agents.validatorRecycleStopConfirmedAt,
            })
            .from(agents)
            .where(inArray(agents.id, validatorAgentIds))
            .orderBy(agents.id)
            .for("update");
    // A validator whose running pass is cancelled gets a recycle stop. Its
    // armed token covers a replacement round opened in this transaction: the
    // replacement pass waits until the stop confirms, so the stop cannot land
    // on the replacement's turn.
    const recycleStops = validatorAgents.flatMap((agent) =>
      agent.runtimeId !== null &&
      agent.turnIncarnationId !== null &&
      livePasses.some(
        (pass) =>
          pass.validatorAgentId === agent.id &&
          pass.status === "running" &&
          pass.validatorExecutionGeneration === agent.executionGeneration,
      )
        ? [
            {
              roundId: round.id,
              validator: {
                ...agent,
                runtimeId: agent.runtimeId,
                turnIncarnationId: agent.turnIncarnationId,
              },
            },
          ]
        : [],
    );
    return entityPublication.mutate(tx, round.taskId, async () => {
      await armValidatorRecycleStops(tx, { reason: input.reason, stops: recycleStops });
      if (livePasses.length > 0) {
        await tx
          .update(validations)
          .set({
            status: "cancelled",
            result: input.reason,
            unavailableReason: input.reason,
            reservedRuntimeId: null,
            completedAt: now,
          })
          .where(
            and(
              eq(validations.roundId, round.id),
              inArray(validations.status, ["queued", "running"]),
            ),
          );
        const todoIds = livePasses.flatMap((pass) => pass.assignmentTodoId ?? []);
        if (todoIds.length > 0) {
          await tx
            .update(todos)
            .set({ completed: true, resolution: input.reason, completedAt: now })
            .where(and(inArray(todos.id, todoIds), eq(todos.completed, false)));
        }
      }
      for (const runtimeId of new Set(livePasses.flatMap((pass) => pass.reservedRuntimeId ?? [])))
        await requestRuntimeSlotWake(tx, runtimeId);
      for (const pass of livePasses) await deleteTerminalAssignmentInput(tx, pass);
      await projectRoundTerminal(tx, round, input.reason, true);

      await tx
        .update(validationRounds)
        .set({
          status: "cancelled",
          settlementReason: input.reason,
          noticeSentAt: now,
          settledAt: now,
        })
        .where(and(eq(validationRounds.id, round.id), eq(validationRounds.status, "running")));
      const materialized = await materializeValidationSettlement(tx, round, {
        targetSettled: false,
        // Every caller closes or replaces the target.
        planMayHold: false,
        cancellationReason: input.reason,
      });
      settlementEvent = materialized.event;
      companionEvent = materialized.companion;
      notice = materialized.notice;
      return {
        value: { roundId: round.id, settled: false, cancelled: true },
        sources: [
          "reducer",
          "validations",
          ...(livePasses.some((pass) => pass.assignmentTodoId !== null) ? ["todos" as const] : []),
          ...(round.targetKind === "result" ? ["result_attempts" as const] : []),
        ],
      };
    });
  });
  if (!publication) await ownPublication.publish();
  if ("$client" in db && settlementEvent) await publishInsertedTaskEvent(db, settlementEvent);
  if ("$client" in db && companionEvent) await publishInsertedTaskEvent(db, companionEvent);
  if (notice) await dispatchSettlementNotice(db, notice);
  return result;
}

/** Read the task owner set under the runtime deletion locks. */
export async function readRuntimeDeletionTaskIds(
  tx: Tx,
  runtimeIds: readonly string[],
): Promise<string[]> {
  if (runtimeIds.length === 0) return [];
  const runtimeAgents = await tx
    .select({ id: agents.id, taskId: agents.taskId })
    .from(agents)
    .where(inArray(agents.runtimeId, [...runtimeIds]));
  const hostedPasses = await tx
    .select({ taskId: validations.taskId })
    .from(validations)
    .where(
      passesHostedByRuntimes(
        runtimeIds,
        runtimeAgents.map((agent) => agent.id),
      ),
    );
  const hintedTaskIds = [
    ...new Set([
      ...runtimeAgents.map((agent) => agent.taskId),
      ...hostedPasses.map((pass) => pass.taskId),
    ]),
  ];
  const affectedTasks = await tx
    .select({ id: tasks.id, goalTaskId: tasks.goalTaskId })
    .from(tasks)
    .where(
      or(
        inArray(tasks.runtimeId, [...runtimeIds]),
        ...(hintedTaskIds.length > 0 ? [inArray(tasks.id, hintedTaskIds)] : []),
      ),
    );
  const taskIds = [
    ...new Set(
      affectedTasks.flatMap((task) => [task.id, ...(task.goalTaskId ? [task.goalTaskId] : [])]),
    ),
  ];
  return taskIds;
}

/**
 * Live passes a deleted runtime takes down: running ones holding its capacity,
 * and queued ones waiting for a validator it hosts. A queued pass has no
 * reservation, and nothing starts it once its validator has no runtime.
 */
function passesHostedByRuntimes(
  runtimeIds: readonly string[],
  hostedAgentIds: readonly number[],
): SQL | undefined {
  return or(
    inArray(validations.reservedRuntimeId, [...runtimeIds]),
    hostedAgentIds.length === 0
      ? undefined
      : and(
          eq(validations.status, "queued"),
          inArray(validations.validatorAgentId, [...hostedAgentIds]),
        ),
  );
}

/** Mark every pass that needs a deleted runtime unavailable. */
export async function terminalizeValidationReservationsForRuntimesInTransaction(
  tx: Tx,
  runtimeIds: readonly string[],
  publication: ValidationEntityPublication,
): Promise<string[]> {
  if (runtimeIds.length === 0) return [];
  await lockRuntimeAuthorityGates(tx, runtimeIds, "update");
  // Deletion's FK writes must acquire their agent and task owners before any card cursor.
  await tx
    .select({ id: runtimes.id })
    .from(runtimes)
    .where(inArray(runtimes.id, [...runtimeIds]))
    .orderBy(runtimes.id)
    .for("update");
  const taskIds = await readRuntimeDeletionTaskIds(tx, runtimeIds);
  if (taskIds.length > 0) {
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(inArray(tasks.id, taskIds))
      .orderBy(...parentFirstTaskOrder)
      .for(TASK_ROW_LOCK);
    await tx
      .select({ taskId: taskStates.taskId })
      .from(taskStates)
      .where(inArray(taskStates.taskId, taskIds))
      .orderBy(taskStates.taskId)
      .for("update");
  }
  const lockedAgents = await tx
    .select({ id: agents.id, taskId: agents.taskId, runtimeId: agents.runtimeId })
    .from(agents)
    .where(inArray(agents.runtimeId, [...runtimeIds]))
    .orderBy(agents.id)
    .for("update");
  const validatorRuntimes = new Map(lockedAgents.map((agent) => [agent.id, agent.runtimeId]));
  const hosted = passesHostedByRuntimes(
    runtimeIds,
    lockedAgents.map((agent) => agent.id),
  );
  const taskOwners = new Set(taskIds);
  if (lockedAgents.some((agent) => !taskOwners.has(agent.taskId))) {
    throw new McpToolError("runtime agent task ownership changed during deletion; retry");
  }
  await tx
    .select({ id: validationRounds.id })
    .from(validationRounds)
    .where(
      inArray(
        validationRounds.id,
        tx.select({ roundId: validations.roundId }).from(validations).where(hosted),
      ),
    )
    .orderBy(validationRounds.id)
    .for("update");
  const passes = await tx
    .select({
      id: validations.id,
      roundId: validations.roundId,
      taskId: validations.taskId,
      runtimeId: validations.reservedRuntimeId,
      validatorAgentId: validations.validatorAgentId,
      status: validations.status,
    })
    .from(validations)
    .where(hosted)
    .orderBy(validations.id)
    .for("update");
  if (passes.some((pass) => !taskOwners.has(pass.taskId))) {
    throw new McpToolError("runtime validation task ownership changed during deletion; retry");
  }
  const roundIds = new Set<string>();
  for (const pass of passes) {
    if (pass.status !== "queued" && pass.status !== "running") continue;
    if (pass.roundId) roundIds.add(pass.roundId);
    const runtimeId = pass.runtimeId ?? validatorRuntimes.get(pass.validatorAgentId ?? -1);
    await settleRoundIfTerminal(
      tx,
      {
        validationId: pass.id,
        status: "unavailable",
        unavailableCode: "runtime_deleted",
        unavailableReason: `Runtime '${runtimeId}' was deleted.`,
        commandId: `runtime-deleted:${runtimeId}:${pass.id}`,
      },
      publication,
    );
  }
  return [...roundIds];
}

export interface JoinRunningRoundInput {
  target: ValidationRoundTarget;
  /** The role instance the joined pass runs on, acquired under the admission lock. */
  prepared: PreparedValidatorInstance;
  /** Generation the request was rendered against; checked under the agent lock. */
  coordinator: { id: number; executionGeneration: number };
  requesterUserId?: string;
  participantUserId?: string;
  /** Stable command id. The pass, todo and their rows derive their ids from it. */
  commandId: string;
  /** Builds the assignment body inside the admission transaction. */
  assignmentBody: (tx: Tx) => Promise<string>;
}

export type JoinRunningRoundResult =
  | { kind: "joined"; validationId: string; deduped: boolean }
  | { kind: "round_closed" };

/** Test seam: a failure between the join commit and its delivery tail. */
export interface JoinRunningRoundHooks {
  afterCommit?: () => Promise<void> | void;
}

/** Id of the pass a user request with `commandId` owns, opened or joined. */
export function userRequestValidationId(commandId: string): string {
  return stableOwnerId("val", commandId);
}

/**
 * Add one user-requested pass to the running round of an exact target. The
 * round's pass list grows; settlement counts live siblings under the round
 * lock, so the round stays open until this pass ends too. A round that settled
 * or was cancelled first returns `round_closed` and nothing is written.
 *
 * Lock order is the submission kernel's and settlement's: task, task state,
 * then the coordinator and the role's validator instances sorted by id, then
 * the round. The pass runs on a fresh instance of the role.
 */
export async function joinRunningRound(
  db: AppDb,
  input: JoinRunningRoundInput,
  hooks?: JoinRunningRoundHooks,
): Promise<JoinRunningRoundResult> {
  const validationId = userRequestValidationId(input.commandId);
  const todoId = stableOwnerId("todo", input.commandId);
  const publication = captureValidationEntityPublication(db);
  const armedSpawns: ArmedAgentSpawnRepair[] = [];
  const joinedEvents: EventRow[] = [];
  const joinPolicyIds = await readTaskPauseApplicabilityTaskIds(db, {
    taskId: input.target.taskId,
  });
  // Root collab policy owners lock before the goal prefixes, which lock before the target.
  const joinParents = await db
    .select({
      id: tasks.id,
      kind: tasks.kind,
      parentTaskId: tasks.parentTaskId,
      goalTaskId: tasks.goalTaskId,
    })
    .from(tasks)
    .where(and(inArray(tasks.id, joinPolicyIds), inArray(tasks.kind, ["collab", "goal"])))
    .orderBy(...parentFirstTaskOrder);
  const joinCollabIds = joinParents.filter(isRootCollabTask).map((t) => t.id);
  const joinGoals = joinParents.filter((task) => task.kind === "goal");
  const joinPlacement = await db
    .select({ runtimeId: agents.runtimeId })
    .from(agents)
    .where(eq(agents.taskId, input.target.taskId));
  const [joinTask] = await db
    .select({ runtimeId: tasks.runtimeId })
    .from(tasks)
    .where(eq(tasks.id, input.target.taskId));
  const joinRuntimeIds = [
    ...new Set([
      ...joinPlacement.flatMap((agent) => agent.runtimeId ?? []),
      ...(joinTask?.runtimeId ? [joinTask.runtimeId] : []),
    ]),
  ].sort();
  const outcome = await withNotificationPublicationTransaction(
    db,
    async (tx): Promise<JoinRunningRoundResult> => {
      await lockRuntimeAuthorityGates(tx, joinRuntimeIds);
      for (const runtimeId of joinRuntimeIds) await lockRuntimeCapacity(tx, runtimeId);
      await lockRootCollabTaskRows(tx, joinCollabIds);
      for (const goal of joinGoals) {
        const [goalie] = await tx
          .select({ id: agents.id })
          .from(agents)
          .where(and(eq(agents.taskId, goal.id), eq(agents.wireName, "coordinator")));
        await lockGoalChildParentRows(tx, {
          goalTaskId: goal.id,
          goalieAgentId: goalie?.id ?? null,
        });
      }

      const [task] = await tx
        .select()
        .from(tasks)
        .where(eq(tasks.id, input.target.taskId))
        .for(TASK_ROW_LOCK)
        .limit(1);
      if (!task) throw new McpToolError("validation target task not found");
      await assertChatRoutingActive(tx, task.id);
      const [state] = await tx
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, task.id))
        .for("update")
        .limit(1);
      if (!state) throw new McpToolError("validation target has no lifecycle state");
      const locked = await tx
        .select()
        .from(agents)
        .where(
          and(
            eq(agents.taskId, task.id),
            or(eq(agents.id, input.coordinator.id), eq(agents.roleId, input.prepared.role.id)),
          ),
        )
        .orderBy(agents.id)
        .for("update");
      if (
        (task.runtimeId && !joinRuntimeIds.includes(task.runtimeId)) ||
        locked.some((agent) => agent.runtimeId && !joinRuntimeIds.includes(agent.runtimeId))
      )
        throw new McpToolError("validator placement changed during admission; retry");
      if (
        (await readTaskPauseApplicabilityTaskIds(tx, { taskId: task.id })).some(
          (id) => !joinPolicyIds.includes(id),
        )
      )
        throw new McpToolError("validation pause owner changed during admission; retry");
      const coordinator = locked.find((agent) => agent.id === input.coordinator.id);
      const [existing] = await tx
        .select({ id: validations.id })
        .from(validations)
        .where(eq(validations.id, validationId))
        .limit(1);
      if (existing) return { kind: "joined", validationId, deduped: true };
      if (await readTaskExecutionPaused(tx, { taskId: task.id }))
        throw new McpToolError("Task paused by user.");
      const [round] = await tx
        .select()
        .from(validationRounds)
        .where(
          and(
            eq(validationRounds.taskId, task.id),
            eq(validationRounds.targetKind, input.target.kind),
            eq(validationRounds.status, "running"),
            input.target.kind === "plan"
              ? eq(validationRounds.planId, input.target.planId)
              : eq(validationRounds.attemptId, input.target.attemptId),
          ),
        )
        .for("update")
        .limit(1);
      if (!round) return { kind: "round_closed" };
      if (coordinator?.executionGeneration !== input.coordinator.executionGeneration) {
        throw new McpToolError("rendered coordinator identity is stale");
      }
      const { agent: validator } = await acquireValidatorInstance(tx, {
        ownerTaskId: task.id,
        prepared: input.prepared,
        lockedAgents: locked.filter((agent) => agent.id !== coordinator.id),
      });
      // Checked on the acquired instance: a reused pre-created row keeps the
      // immutable snapshot it was born with.
      if (input.target.kind === "result" && validator.executionRepo?.readOnly === true)
        throw new McpToolError(WRITABLE_HOST_VALIDATION_REQUIRED);
      if (input.target.kind === "plan") {
        const [plan] = await tx
          .select({ id: plans.id })
          .from(plans)
          .where(
            and(
              eq(plans.taskId, task.id),
              eq(plans.id, input.target.planId),
              eq(plans.isCurrent, true),
              eq(plans.approvalStatus, "pending"),
            ),
          )
          .for("update")
          .limit(1);
        if (!plan || state.phase !== "plan") throw new McpToolError("rendered Plan is stale");
      } else {
        const [attempt] = await tx
          .select({ id: resultAttempts.id })
          .from(resultAttempts)
          .innerJoin(taskResults, eq(taskResults.id, resultAttempts.resultId))
          .where(
            and(
              eq(resultAttempts.taskId, task.id),
              eq(resultAttempts.id, input.target.attemptId),
              eq(resultAttempts.resultId, input.target.resultId),
              eq(resultAttempts.state, "submitted"),
              eq(taskResults.currentAttemptId, resultAttempts.id),
              eq(taskResults.state, "open"),
            ),
          )
          .for("update")
          .limit(1);
        if (!attempt) throw new McpToolError("Result validation attempt is stale");
      }

      return publication.mutate(tx, task.id, async () => {
        if (input.participantUserId)
          await recordHumanTaskAction(tx, { taskId: task.id, userId: input.participantUserId });
        const sources = new Set<TaskEntityDependencySource>(["validations", "todos", "agents"]);
        if (input.target.kind === "result") sources.add("result_attempts");
        const [attemptRow] = await tx
          .select({ value: max(validations.attempt) })
          .from(validations)
          .where(and(eq(validations.taskId, task.id), eq(validations.kind, input.target.kind)));
        const [seqRow] = await tx
          .select({ value: max(todos.seq) })
          .from(todos)
          .where(eq(todos.taskId, task.id));
        const seq = (seqRow?.value ?? 0) + 1;
        const serial = await allocateTaskOwnedProjectSerial(tx, task.id, "validation");
        const assignment = await validationAssignment(
          tx,
          input.target,
          round.id,
          await input.assignmentBody(tx),
        );
        await tx.insert(todos).values({
          id: todoId,
          taskId: task.id,
          seq,
          content: assignment,
          createdByAgentId: coordinator.id,
          kind: "question",
          targetType: "agent",
          targetAgentId: validator.id,
          targetUser: null,
        });
        await tx.insert(validations).values({
          id: validationId,
          projectId: serial.projectId,
          number: serial.number,
          taskId: task.id,
          planId: input.target.kind === "plan" ? input.target.planId : null,
          roundId: round.id,
          attemptId: input.target.kind === "result" ? input.target.attemptId : null,
          kind: input.target.kind,
          status: "running",
          attempt: (attemptRow?.value ?? 0) + 1,
          automatic: false,
          validatorAgentId: validator.id,
          validatorExecutionGeneration: validator.executionGeneration,
          requestedRoleId: input.prepared.role.id,
          requestedRoleSlug: input.prepared.role.slug,
          reservedRuntimeId: null,
          isReverification: false,
          purpose: "fresh",
          commandId: input.commandId,
          requesterKind: "user",
          requestedByAgentId: coordinator.id,
          requesterUserId: input.requesterUserId ?? null,
          requesterTaskId: task.id,
          assignmentTodoId: todoId,
        });
        if (input.target.kind === "result") {
          await tx.insert(resultValidationLinks).values({
            id: stableOwnerId("result_validation_link", input.commandId),
            projectId: task.projectId,
            taskId: task.id,
            resultId: input.target.resultId,
            attemptId: input.target.attemptId,
            validationId,
            validationTaskId: task.id,
          });
        }
        const line = formatValidationQuestionLine(coordinator.wireName, assignment, seq);
        const frozen = await freezeDocumentAwareInput(tx, {
          taskId: task.id,
          agentId: validator.id,
          agentWireName: validator.wireName,
          payload: line,
        });
        const queued = await insertPendingAgentInput(
          tx,
          {
            id: `validation:${validationId}:assignment`,
            taskId: task.id,
            targetAgentId: validator.id,
            payload: frozen.payload,
            documentManifest: frozen.documentManifest,
            kind: "question",
            refId: todoId,
            notificationId: `validation:${validationId}:assignment`,
          },
          {
            emit: {
              kind: "validation_assignment",
              sender: { agentId: coordinator.id, wire: coordinator.wireName },
              todoSeq: seq,
              body: assignment,
            },
          },
        );
        if (!queued.event) throw new Error("validation assignment insert returned no event");
        joinedEvents.push(queued.event);
        // A parked task's validator is woken by the admission tail's drain.
        const armed = armedSpawnFromQueuedInputRoute(
          await armSpawnForQueuedInputInTransaction(tx, { agent: validator }),
        );
        if (armed !== null) armedSpawns.push(armed);
        const started = await insertTaskEventRow(tx, {
          taskId: task.id,
          agentId: validator.id,
          eventType: "ValidationStarted",
          source: "system",
          payload: {
            type: "ValidationStarted",
            validationId,
            kind: input.target.kind,
            validatorWire: validator.wireName,
            attempt: (attemptRow?.value ?? 0) + 1,
          },
        });
        if (!started) throw new Error("validation start event insert returned no row");
        joinedEvents.push(started);
        return {
          value: { kind: "joined" as const, validationId, deduped: false },
          sources,
        };
      });
    },
  );
  if (outcome.kind === "round_closed") return outcome;
  if (!outcome.deduped) await publication.publish();
  await hooks?.afterCommit?.();
  await replayValidationAdmissionTail(db, validationId, {
    armedSpawns,
    ...(outcome.deduped ? {} : { events: joinedEvents }),
  });
  return outcome;
}

/**
 * The post-commit tail of a pass admission, safe to run again: publish the
 * pass's assignment and `ValidationStarted` rows in id order, dispatch spawn
 * owners the admission armed, and drain the validator's queue. On a dormant
 * task the drain wakes it through the assignment row. A retried user request
 * runs this for its committed pass, so a crash between commit and tail never
 * leaves those rows below a live reader's cursor.
 */
export async function replayValidationAdmissionTail(
  db: AppDb,
  validationId: string,
  committed: {
    armedSpawns?: readonly ArmedAgentSpawnRepair[];
    /** The rows the admission just inserted; a replay reads them back instead. */
    events?: readonly EventRow[];
  } = {},
): Promise<void> {
  const [pass] = await db
    .select({
      taskId: validations.taskId,
      status: validations.status,
      validatorAgentId: validations.validatorAgentId,
      todoSeq: todos.seq,
    })
    .from(validations)
    .leftJoin(todos, eq(todos.id, validations.assignmentTodoId))
    .where(eq(validations.id, validationId))
    .limit(1);
  if (!pass) return;
  const rows = committed.events ?? (await readAdmissionEvents(db, validationId, pass));
  for (const row of rows) await publishInsertedTaskEvent(db, row);
  await publishAndDispatchArmedSpawns(db, committed.armedSpawns ?? []);
  if (pass.validatorAgentId !== null && (pass.status === "running" || pass.status === "queued")) {
    await requestPendingInputDrain(db, pass.validatorAgentId, { kind: "ensure" });
  }
}

/** A pass's assignment `SystemInput` and its `ValidationStarted`, in id order. */
async function readAdmissionEvents(
  db: AppDb,
  validationId: string,
  pass: { taskId: string; validatorAgentId: number | null; todoSeq: number | null },
): Promise<EventRow[]> {
  return db
    .select()
    .from(events)
    .where(
      and(
        eq(events.taskId, pass.taskId),
        or(
          and(
            eq(events.eventType, "ValidationStarted"),
            sql`${events.payload}->>'validationId' = ${validationId}`,
          ),
          pass.validatorAgentId === null || pass.todoSeq === null
            ? sql`false`
            : and(
                eq(events.eventType, "SystemInput"),
                eq(events.agentId, pass.validatorAgentId),
                // Stored assignment rows also carry kind `question`.
                sql`${events.payload}->>'kind' in ('validation_assignment', 'question')`,
                sql`(${events.payload}->>'todoSeq')::integer = ${pass.todoSeq}`,
              ),
        ),
      ),
    )
    .orderBy(events.id);
}
