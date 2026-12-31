import { hasDispatchCollection } from "@/server/scheduler/dispatch-collection";
import {
  lockTaskOwnerRow,
  lockTaskStateOwner,
  OwnerContext,
} from "@/server/task-state/owner-context";
import { assertChatRoutingActive } from "@/server/engine/chat-routing-context";
import { withNotificationPublicationTransaction } from "@/server/notifications/notifications";
import { prelockSubmissionValidators } from "@/server/engine/validator-selection";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import {
  taskLifecycleEventPayloadSchema,
  type TaskLifecycleEventPayload,
} from "@/lib/lifecycle-events";
import type { TaskState } from "@/lib/task-state/state";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  events,
  taskEffects,
  taskStates,
  tasks,
  type EventSource,
} from "@/server/db/schema";
import {
  appendAndProjectTaskLifecycle,
  LifecycleDedupeConflictError,
  LifecycleDuplicateError,
  loadTaskLifecycleDedupeWinner,
  type LifecycleAppendResult,
  type TaskLifecycleOwnerSnapshot,
} from "@/server/lifecycle/projector";
import { armLifecycleEffects, preallocateEffectIntents } from "@/server/task-state/effects/arm";
import { agentSpawnRepairTarget } from "@/server/task-state/effects/agent-spawn-identity";
import type { TaskEffectIntent } from "@/server/task-state/effects/intents";
import { recordTaskCardUpsert } from "@/server/task-state/card-publication";
import type { TaskViewWriterKind } from "@/server/task-state/card-publication";
import { taskStateFromProjection, taskStateFromRow } from "@/server/task-state/row";
import type { Tx } from "@/server/task-state/tx";
import { readLifecycleOwnerIds } from "@/server/engine/task-owner-state";
import { automaticRestartBudget } from "@/server/engine/idle-agent-rest";

type ValidationLifecyclePayload = Extract<
  TaskLifecycleEventPayload,
  {
    type:
      | "PlanValidationStarted"
      | "PlanValidationCompleted"
      | "PlanValidationErrored"
      | "PlanValidationCancelled"
      | "ResultValidationStarted"
      | "ResultValidationCompleted"
      | "ResultValidationErrored"
      | "ResultValidationCancelled"
      | "ValidationUnavailable"
      | "RoundSettled";
  }
>;

type PlanOwnerLifecyclePayload = Extract<
  TaskLifecycleEventPayload,
  {
    type:
      | "PlanSubmitted"
      | "PlanApproved"
      | "PlanRejected"
      | "TaskExecutionStarted"
      | "TaskReplanningRequested"
      | "TaskFollowupPlanningRequested";
  }
>;

type ResultOwnerLifecyclePayload = Extract<
  TaskLifecycleEventPayload,
  {
    type:
      | "ResultReadyForReview"
      | "ResultRejected"
      | "ResultChangesRequested"
      | "ResultInvalidated"
      | "ResultPublicationRequested"
      | "TaskResumed"
      | "TaskAssessmentWoken";
  }
>;

type OwnerLifecyclePayload =
  | ValidationLifecyclePayload
  | PlanOwnerLifecyclePayload
  | ResultOwnerLifecyclePayload;

interface ValidationLifecycleContext<TLocked> {
  task: typeof tasks.$inferSelect;
  state: TaskState;
  stateRow: typeof taskStates.$inferSelect;
  locked: TLocked;
}

type ValidationCompatibilityPatch = Partial<
  Pick<
    TaskState,
    | "currentPlanId"
    | "activePlanValidationRoundId"
    | "activeResultValidationRoundId"
    | "deliverableReviewOwner"
    | "pendingUserQuestionIds"
    | "pendingRuntimeInputEffectIds"
    | "attention"
  >
>;

export interface TaskOwnerLifecycleMutation<
  TLocked,
  TValue,
  TPayload extends OwnerLifecyclePayload,
> {
  taskId: string;
  commandId: string;
  dedupeKey: string;
  source: EventSource;
  cardWriterKind?: TaskViewWriterKind;
  commitCard?: boolean;
  /** Runs under the task and task-state locks, except when it reloads a duplicate's winner. */
  payload: (state: TaskState, db: AppDb | Tx) => TPayload | Promise<TPayload>;
  precedingFacts?: (state: TaskState) => readonly {
    dedupeKey: string;
    source: EventSource;
    payload: OwnerLifecyclePayload;
  }[];
  exactAgentIds?: readonly number[];
  prelockValidators?: boolean;
  /** Owner context bound to the caller's transaction (only when `db` is that transaction). */
  owners?: OwnerContext;
  /** Acquire related owners, including exact validators, before the task row. */
  beforeTaskLock?: (tx: Tx) => Promise<void>;
  effects?: readonly TaskEffectIntent[];
  lockOwners: (
    tx: Tx,
    context: Omit<ValidationLifecycleContext<TLocked>, "locked">,
  ) => Promise<{ snapshot: TaskLifecycleOwnerSnapshot; locked: TLocked }>;
  onApplied: (
    tx: Tx,
    event: typeof events.$inferSelect,
    context: ValidationLifecycleContext<TLocked>,
  ) => Promise<{
    value: TValue;
    compatibilityPatch?: ValidationCompatibilityPatch;
    effects?: readonly TaskEffectIntent[];
  }>;
}

/**
 * The spawn a validation request must arm when its validator is not running.
 *
 * A validation assignment is only ever QUEUED by the request path. Dispatch is
 * reactive to a signal from an agent that is already live. So a validator sitting at
 * `state: unknown` has nothing to wake it: the input keeps `delivery_attempts: 0`
 * and the validation stays `running` with no process behind it.
 *
 * Returned as an effect rather than delivered post-commit on purpose. The effect
 * is written in the request's own transaction and retried by the sweeper, so it
 * survives the runtime being unreachable at that moment; a post-commit
 * `deliverOrQueueToAgent` cannot be — it takes an `AppDb` and opens its own
 * transaction, so a lost call leaves nothing behind to re-drive.
 *
 * Empty when the validator is already live, which leaves the working path
 * untouched: no spawn is armed for a validator that can be drained normally.
 * The liveness test matches `deliverOrQueueToAgent`'s own — a row owns a spawn
 * only at `unknown`/`errored` with no pid.
 */
export async function spawnEffectsForIdleValidator(
  tx: Tx,
  validator: typeof agents.$inferSelect,
): Promise<readonly TaskEffectIntent[]> {
  const live =
    validator.pid !== null || (validator.state !== "unknown" && validator.state !== "errored");
  if (live) return [];
  const target = agentSpawnRepairTarget({
    agentId: validator.id,
    executionGeneration: validator.executionGeneration,
  });
  // A converted request (e.g. a user's Start) already owns the process through
  // its `runtime_spawn` child on this generation.
  const [existing] = await tx
    .select({ id: taskEffects.id })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, validator.taskId),
        inArray(taskEffects.state, ["pending", "leased", "ambiguous"]),
        or(
          and(
            eq(taskEffects.target, target),
            or(
              eq(taskEffects.effectKind, "agent_spawn_request"),
              and(
                eq(taskEffects.effectKind, "db_repair"),
                sql`${taskEffects.payload}->>'repairKey' LIKE 'agent_spawn:%'`,
              ),
            ),
          ),
          and(
            eq(taskEffects.effectKind, "runtime_spawn"),
            eq(taskEffects.target, String(validator.id)),
            eq(taskEffects.executionGeneration, validator.executionGeneration),
          ),
        ),
      ),
    )
    .limit(1);
  if (existing) return [];
  return [
    {
      kind: "agent_spawn_request",
      target: agentSpawnRepairTarget({
        agentId: validator.id,
        executionGeneration: validator.executionGeneration,
      }),
      payload: { purpose: "pending_input", restartBudget: automaticRestartBudget(validator) },
    },
  ];
}

export type ValidationLifecycleMutationResult<TValue> =
  | {
      replayed: false;
      value: TValue;
      lifecycle: LifecycleAppendResult<TValue>;
    }
  | {
      replayed: true;
      event: typeof events.$inferSelect;
    };

function samePayload(
  row: typeof events.$inferSelect,
  payload: OwnerLifecyclePayload,
  source: EventSource,
): boolean {
  const recorded = taskLifecycleEventPayloadSchema.safeParse(row.payload);
  return (
    recorded.success &&
    row.lifecycleSubjectKind === "task" &&
    row.lifecycleTaskId === row.taskId &&
    row.lifecycleAgentId === null &&
    row.source === source &&
    row.eventType === payload.type &&
    hashTaskStatePayload(recorded.data) === hashTaskStatePayload(payload)
  );
}

async function runValidationLifecycleMutationOnce<
  TLocked,
  TValue,
  TPayload extends OwnerLifecyclePayload,
>(
  db: AppDb | Tx,
  input: TaskOwnerLifecycleMutation<TLocked, TValue, TPayload>,
): Promise<ValidationLifecycleMutationResult<TValue>> {
  const effects = preallocateEffectIntents(input.effects ?? []);
  const run = async (tx: Tx) => {
    if (input.prelockValidators) await prelockSubmissionValidators(tx, input.taskId);
    const [dedupeHint] = await tx
      .select({ id: events.id })
      .from(events)
      .where(and(eq(events.taskId, input.taskId), eq(events.dedupeKey, input.dedupeKey)))
      .limit(1);
    if (!dedupeHint) await input.beforeTaskLock?.(tx);
    const owners =
      input.owners?.tx === tx
        ? input.owners
        : hasDispatchCollection(tx)
          ? OwnerContext.open(tx)
          : undefined;
    const task = await lockTaskOwnerRow(tx, owners, input.taskId, "no_key_update");
    if (!task) throw new Error(`task ${input.taskId} not found`);
    await assertChatRoutingActive(tx, input.taskId);
    const stateRow = await lockTaskStateOwner(tx, owners, input.taskId, "update");
    if (!stateRow) throw new Error(`task ${input.taskId} has no lifecycle projection`);
    const ownerIds = await readLifecycleOwnerIds(tx, input.taskId, stateRow.cycle);
    const state: TaskState = taskStateFromProjection(taskStateFromRow(stateRow), {
      attention: [],
      activity: [],
      mode: [],
      currentPlanId: ownerIds.currentPlanId,
      activePlanValidationRoundId: ownerIds.activePlanValidationRoundId,
      activeResultValidationRoundId: ownerIds.activeResultValidationRoundId,
      deliverableReviewOwner:
        ownerIds.currentResultAttemptId === null
          ? null
          : { kind: "result_attempt" as const, id: ownerIds.currentResultAttemptId },
      pendingUserQuestionIds: [],
      pendingRuntimeInputEffectIds: [],
      health: "healthy",
    });
    const payload = await input.payload(state, tx);
    const [recorded] = await tx
      .select()
      .from(events)
      .where(and(eq(events.taskId, input.taskId), eq(events.dedupeKey, input.dedupeKey)))
      .limit(1);
    if (recorded) {
      if (!samePayload(recorded, payload, input.source)) {
        throw new LifecycleDedupeConflictError(input.dedupeKey);
      }
      return { replayed: true as const, event: recorded };
    }

    const agentIds = [...new Set(input.exactAgentIds ?? [])].sort((left, right) => left - right);
    let ownerLock: { snapshot: TaskLifecycleOwnerSnapshot; locked: TLocked } | undefined;
    let previousLifecycleEventId = stateRow.lastLifecycleEventId;
    for (const preceding of input.precedingFacts?.(state) ?? []) {
      const precedingLifecycle = await appendAndProjectTaskLifecycle(tx, {
        taskId: input.taskId,
        owners,
        dedupeKey: preceding.dedupeKey,
        previousLifecycleEventId,
        source: preceding.source,
        payload: preceding.payload,
        lockOwners: async (ownerTx) => {
          if (agentIds.length > 0) {
            await ownerTx
              .select({ id: agents.id })
              .from(agents)
              .where(and(eq(agents.taskId, input.taskId), inArray(agents.id, agentIds)))
              .orderBy(agents.id)
              .for("update");
          }
          ownerLock = await input.lockOwners(ownerTx, { task, state, stateRow });
          return ownerLock.snapshot;
        },
        onApplied: () => Promise.resolve({ value: undefined, taskViewsChanged: true }),
      });
      if (!precedingLifecycle.applied) {
        throw new Error(`preceding lifecycle fact ${preceding.payload.type} did not apply`);
      }
      previousLifecycleEventId = precedingLifecycle.event.id;
    }
    const lifecycle = await appendAndProjectTaskLifecycle<TValue>(tx, {
      taskId: input.taskId,
      owners,
      dedupeKey: input.dedupeKey,
      previousLifecycleEventId,
      source: input.source,
      payload,
      lockOwners: async (ownerTx) => {
        if (!ownerLock && agentIds.length > 0) {
          await ownerTx
            .select({ id: agents.id })
            .from(agents)
            .where(and(eq(agents.taskId, input.taskId), inArray(agents.id, agentIds)))
            .orderBy(agents.id)
            .for("update");
        }
        ownerLock ??= await input.lockOwners(ownerTx, { task, state, stateRow });
        return ownerLock.snapshot;
      },
      onApplied: async (ownerTx, event) => {
        if (!ownerLock) throw new Error("validation lifecycle owners were not locked");
        const applied = await input.onApplied(ownerTx, event, {
          task,
          state,
          stateRow,
          locked: ownerLock.locked,
        });
        if (input.commitCard !== false) {
          await recordTaskCardUpsert(ownerTx, {
            projectId: task.projectId,
            taskId: input.taskId,
            writerKind: input.cardWriterKind ?? "validation",
          });
        }
        const appliedEffects = preallocateEffectIntents(applied.effects ?? []);
        await armLifecycleEffects(
          ownerTx,
          { taskId: task.id, lifecycleEventId: event.id, originCycle: state.cycle },
          [...effects, ...appliedEffects],
        );
        return { value: applied.value, taskViewsChanged: true };
      },
    });
    if (!lifecycle.applied) {
      throw new Error(`validation lifecycle fact ${payload.type} did not apply`);
    }
    return {
      replayed: false as const,
      value: lifecycle.appliedResult as TValue,
      lifecycle,
    };
  };
  return "$client" in db ? withNotificationPublicationTransaction(db, run) : run(db);
}

/**
 * Commit one validator lifecycle fact and its exact relational changes.
 * Duplicate append races roll back before the immutable winner is loaded.
 */
export async function runTaskOwnerLifecycleMutation<
  TLocked,
  TValue,
  TPayload extends OwnerLifecyclePayload,
>(
  db: AppDb | Tx,
  input: TaskOwnerLifecycleMutation<TLocked, TValue, TPayload>,
): Promise<ValidationLifecycleMutationResult<TValue>> {
  if (!("$client" in db)) return runValidationLifecycleMutationOnce(db, input);
  return runTaskOwnerLifecycleMutationOnRoot(db, input);
}

async function runTaskOwnerLifecycleMutationOnRoot<
  TLocked,
  TValue,
  TPayload extends OwnerLifecyclePayload,
>(
  db: AppDb,
  input: TaskOwnerLifecycleMutation<TLocked, TValue, TPayload>,
): Promise<ValidationLifecycleMutationResult<TValue>> {
  try {
    return await runValidationLifecycleMutationOnce(db, input);
  } catch (error) {
    if (!(error instanceof LifecycleDuplicateError)) throw error;
    const [stateRow] = await db
      .select()
      .from(taskStates)
      .where(eq(taskStates.taskId, input.taskId))
      .limit(1);
    if (!stateRow) throw error;
    const ownerIds = await readLifecycleOwnerIds(db, input.taskId, stateRow.cycle);
    const state: TaskState = taskStateFromProjection(taskStateFromRow(stateRow), {
      attention: [],
      activity: [],
      mode: [],
      currentPlanId: ownerIds.currentPlanId,
      activePlanValidationRoundId: ownerIds.activePlanValidationRoundId,
      activeResultValidationRoundId: ownerIds.activeResultValidationRoundId,
      deliverableReviewOwner:
        ownerIds.currentResultAttemptId === null
          ? null
          : { kind: "result_attempt" as const, id: ownerIds.currentResultAttemptId },
      pendingUserQuestionIds: [],
      pendingRuntimeInputEffectIds: [],
      health: "healthy",
    });
    const payload = await input.payload(state, db);
    const event = await loadTaskLifecycleDedupeWinner(db, {
      taskId: input.taskId,
      dedupeKey: input.dedupeKey,
      source: input.source,
      payload,
    });
    return { replayed: true, event };
  }
}

export function runValidationLifecycleMutation<TLocked, TValue>(
  db: AppDb | Tx,
  input: TaskOwnerLifecycleMutation<TLocked, TValue, ValidationLifecyclePayload>,
): Promise<ValidationLifecycleMutationResult<TValue>> {
  return runTaskOwnerLifecycleMutation(db, input);
}
