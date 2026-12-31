import { requestRuntimeSlotWake } from "@/server/task-state/runtime-slot-wake";
import { recordHumanTaskAction } from "@/server/engine/task-participants";
import { validationAssignment } from "@/server/engine/validation-assignment";
import {
  acquireValidatorInstance,
  type PreparedValidatorInstance,
} from "@/server/engine/goal-validator-instances";
import { createHash } from "node:crypto";
import { and, count, eq, inArray, max, ne, or } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import {
  agents,
  events,
  plans,
  todos,
  validationRounds,
  validations,
  tasks,
  type EventSource,
} from "@/server/db/schema";
import { allocateTaskOwnedProjectSerial } from "@/server/engine/serials";
import { McpToolError, dispatchPendingInputsForAgent } from "@/server/engine/delivery";
import {
  releasePendingInputReservation,
  reservePendingInputForOwner,
  type PendingInputReservation,
} from "@/server/engine/pending-input-drain-lanes";
import { insertTaskEventRow, publishInsertedTaskEvent } from "@/server/engine/events";
import { formatValidationQuestionLine } from "@/server/engine/messages";
import type { ValidationRequest } from "@/lib/task-state/validation-request";
import {
  applyTaskOwnerMutations,
  type TaskOwnerMutation,
} from "@/server/task-state/owner-mutations";
import type { TaskEffectIntent } from "@/server/task-state/effects/intents";
import { publishPostCommitTaskMutation } from "@/server/engine/user-signals";
import {
  runValidationLifecycleMutation,
  spawnEffectsForIdleValidator,
  type ValidationLifecycleMutationResult,
} from "@/server/engine/validation-lifecycle";
import {
  deleteTerminalAssignmentInput,
  lockValidationRoundForPass,
  raisePlanNeedsDecision,
  settleRoundIfTerminal,
} from "@/server/engine/validation-rounds";
import { freezeDocumentAwareInput } from "@/server/engine/document-manifest";
import { insertPendingAgentInput } from "@/server/engine/pending-input-insert";

type AgentRow = typeof agents.$inferSelect;
type PlanRow = typeof plans.$inferSelect;
type ValidationRow = typeof validations.$inferSelect;
type TodoRow = typeof todos.$inferSelect;

/** Deterministic owner id a validation request derives from its command id. */
export function stableOwnerId(prefix: string, commandId: string): string {
  return `${prefix}_${createHash("sha256").update(commandId).digest("hex").slice(0, 32)}`;
}

function planSnapshot(input: { planId: string; activePlanValidationRoundId: string | null }) {
  return {
    currentPlanId: input.planId,
    activePlanValidationRoundId: input.activePlanValidationRoundId,
    currentResultId: null,
    currentResultAttemptId: null,
    activeResultValidationRoundId: null,
    currentRepositoryHead: null,
  };
}

function requestSource(ingress: PlanValidationRequestInput["ingress"]): EventSource {
  return ingress === "browser" ? "user" : "system";
}

class ActivePlanValidationError extends Error {
  constructor(readonly roundId: string) {
    super("an exact active Plan validation already exists");
  }
}

export interface PlanValidationRequestInput {
  participantUserId?: string;
  task: typeof tasks.$inferSelect;
  /** The role instance the pass runs on, acquired under the admission lock. */
  prepared: PreparedValidatorInstance;
  coordinator: AgentRow;
  automatic: boolean;
  commandId: string;
  ingress: "browser" | "mcp_agent" | "effect_callback";
  renderedRequest?: ValidationRequest;
  assignmentContent: string;
}

interface PlanValidationRequestValue {
  validationId: string;
  validatorAgentId: number;
  planId: string;
  todoId: string;
  attempt: number;
  startedEvent: NonNullable<Awaited<ReturnType<typeof insertTaskEventRow>>>;
  assignmentEvent: NonNullable<Awaited<ReturnType<typeof insertTaskEventRow>>> | null;
}

export async function requestPlanValidationLifecycle(
  db: AppDb,
  input: PlanValidationRequestInput,
): Promise<{ validationId: string; deduped: boolean }> {
  const validationId = stableOwnerId("val", input.commandId);
  const roundId = stableOwnerId("round", input.commandId);
  const todoId = stableOwnerId("todo", input.commandId);
  let request: ValidationLifecycleMutationResult<PlanValidationRequestValue>;
  // Set only by the transaction that inserted the assignment; a replay leaves it unset.
  let reservation: PendingInputReservation | undefined;
  try {
    request = await runValidationLifecycleMutation<
      {
        plan: PlanRow;
        validator: AgentRow;
        coordinator: AgentRow;
        attempt: number;
        seq: number;
      },
      PlanValidationRequestValue
    >(db, {
      taskId: input.task.id,
      commandId: input.commandId,
      dedupeKey: `plan-validation-request:${input.commandId}`,
      source: requestSource(input.ingress),
      payload: (state) => ({
        type: "PlanValidationStarted",
        cycle: state.cycle,
        planId:
          input.renderedRequest?.target.kind === "plan"
            ? input.renderedRequest.target.planId
            : (state.currentPlanId ?? "missing-plan"),
        roundId,
      }),
      prelockValidators: true,
      exactAgentIds: [input.coordinator.id],
      lockOwners: async (tx, context) => {
        if (context.state.phase !== "plan" || context.state.currentPlanId === null) {
          throw new McpToolError("no current plan to validate");
        }
        const [plan] = await tx
          .select()
          .from(plans)
          .where(and(eq(plans.taskId, input.task.id), eq(plans.id, context.state.currentPlanId)))
          .for("update")
          .limit(1);
        if (plan?.approvalStatus !== "pending") {
          throw new McpToolError("current plan is not pending");
        }
        const lockedAgents = await tx
          .select()
          .from(agents)
          .where(
            and(
              eq(agents.taskId, input.task.id),
              or(eq(agents.id, input.coordinator.id), eq(agents.roleId, input.prepared.role.id)),
            ),
          )
          .orderBy(agents.id)
          .for("update");
        const coordinator = lockedAgents.find((row) => row.id === input.coordinator.id);
        const { agent: validator } = await acquireValidatorInstance(tx, {
          ownerTaskId: input.task.id,
          prepared: input.prepared,
          lockedAgents: lockedAgents.filter((row) => row.id !== input.coordinator.id),
        });
        if (
          !coordinator ||
          coordinator.executionGeneration !== input.coordinator.executionGeneration
        ) {
          throw new McpToolError("rendered coordinator identity is stale");
        }
        const rendered = input.renderedRequest;
        if (!input.automatic && input.ingress === "browser" && rendered === undefined) {
          throw new McpToolError("rendered validation request is required");
        }
        if (rendered) {
          if (rendered.target.kind !== "plan" || rendered.target.planId !== plan.id) {
            throw new McpToolError("rendered Plan is stale");
          }
          if (rendered.validatorRoleId !== validator.roleId) {
            throw new McpToolError("rendered validator role is stale");
          }
          if (
            rendered.coordinator.id !== coordinator.id ||
            rendered.coordinator.executionGeneration !== coordinator.executionGeneration
          ) {
            throw new McpToolError("rendered coordinator identity is stale");
          }
        }
        if (context.state.activePlanValidationRoundId !== null) {
          throw new ActivePlanValidationError(context.state.activePlanValidationRoundId);
        }
        const [attemptRow] = await tx
          .select({ value: count() })
          .from(validations)
          .where(and(eq(validations.taskId, input.task.id), eq(validations.kind, "plan")));
        const [seqRow] = await tx
          .select({ value: max(todos.seq) })
          .from(todos)
          .where(eq(todos.taskId, input.task.id));
        return {
          snapshot: planSnapshot({ planId: plan.id, activePlanValidationRoundId: null }),
          locked: {
            plan,
            validator,
            coordinator,
            attempt: (attemptRow?.value ?? 0) + 1,
            seq: (seqRow?.value ?? 0) + 1,
          },
        };
      },
      onApplied: async (tx, event, context) => {
        if (!input.automatic && input.participantUserId)
          await recordHumanTaskAction(tx, {
            taskId: input.task.id,
            userId: input.participantUserId,
          });

        await tx.insert(validationRounds).values({
          id: roundId,
          projectId: input.task.projectId,
          taskId: input.task.id,
          targetKind: "plan",
          planId: context.locked.plan.id,
          status: "running",
        });
        const validationSerial = await allocateTaskOwnedProjectSerial(
          tx,
          input.task.id,
          "validation",
        );
        const assignmentContent = await validationAssignment(
          tx,
          { kind: "plan", taskId: input.task.id, planId: context.locked.plan.id },
          roundId,
          input.assignmentContent,
        );
        const line = formatValidationQuestionLine(
          context.locked.coordinator.wireName,
          assignmentContent,
          context.locked.seq,
        );
        const frozenAssignment = await freezeDocumentAwareInput(tx, {
          taskId: input.task.id,
          agentId: context.locked.validator.id,
          agentWireName: context.locked.validator.wireName,
          payload: line,
        });
        const recorded: {
          assignment: NonNullable<Awaited<ReturnType<typeof insertTaskEventRow>>> | null;
        } = { assignment: null };
        await applyTaskOwnerMutations(tx, context.task, [
          {
            ownerKind: "todo_create",
            ownerId: todoId,
            values: {
              seq: context.locked.seq,
              content: assignmentContent,
              createdByAgentId: context.locked.coordinator.id,
              kind: "question",
              parentTodoId: null,
              targetType: "agent",
              targetAgentId: context.locked.validator.id,
              targetUser: null,
            },
          },
          {
            ownerKind: "validation_create",
            ownerId: validationId,
            values: {
              projectId: validationSerial.projectId,
              number: validationSerial.number,
              planId: context.locked.plan.id,
              roundId,
              kind: "plan",
              status: "running",
              validatorAgentId: context.locked.validator.id,
              validatorExecutionGeneration: context.locked.validator.executionGeneration,
              assignmentTodoId: todoId,
              attempt: context.locked.attempt,
              automatic: input.automatic,
              requestedRoleId: input.prepared.role.id,
              requestedRoleSlug: input.prepared.role.slug,
              isReverification: false,
              purpose: "fresh",
              commandId: input.commandId,
              requesterKind: input.ingress === "browser" ? "user" : "system",
              requestedByAgentId: context.locked.coordinator.id,
              requesterTaskId: input.task.id,
              commitSha: null,
            },
          },
        ]);
        const queued = await insertPendingAgentInput(
          tx,
          {
            id: `validation:${validationId}:assignment`,
            taskId: input.task.id,
            targetAgentId: context.locked.validator.id,
            payload: frozenAssignment.payload,
            documentManifest: frozenAssignment.documentManifest,
            kind: "question",
            refId: todoId,
            triggeringEventId: event.id,
            notificationId: `validation:${validationId}:assignment`,
          },
          {
            emit: {
              kind: "validation_assignment",
              sender: {
                agentId: context.locked.coordinator.id,
                wire: context.locked.coordinator.wireName,
              },
              todoSeq: context.locked.seq,
            },
          },
        );
        recorded.assignment = queued.event ?? null;
        // The dispatch below sends this row itself and must see its own failure.
        if (queued.row !== undefined)
          reservation = reservePendingInputForOwner(context.locked.validator.id, queued.row.id);
        const startedEvent = await insertTaskEventRow(tx, {
          taskId: input.task.id,
          agentId: context.locked.validator.id,
          eventType: "ValidationStarted",
          source: "system",
          payload: {
            type: "ValidationStarted",
            validationId,
            kind: "plan",
            validatorWire: context.locked.validator.wireName,
            attempt: context.locked.attempt,
          },
        });
        if (!startedEvent) throw new Error("validation start event insert returned no row");
        return {
          value: {
            validationId,
            validatorAgentId: context.locked.validator.id,
            planId: context.locked.plan.id,
            todoId,
            attempt: context.locked.attempt,
            startedEvent,
            assignmentEvent: recorded.assignment,
          },
          compatibilityPatch: { activePlanValidationRoundId: roundId },
          // The assignment above is queued, not delivered. Every drain is
          // reactive to a signal from an already-running agent, so a validator
          // that is not live has nothing to wake it and the validation stays
          // `running` forever. Arm the spawn in this transaction, where it is
          // durable and retried, rather than post-commit where a lost call
          // strands the task.
          effects: await spawnEffectsForIdleValidator(tx, context.locked.validator),
        };
      },
    });
  } catch (error) {
    if (!(error instanceof ActivePlanValidationError)) throw error;
    const [active] = await db
      .select({ id: validations.id })
      .from(validations)
      .where(and(eq(validations.roundId, error.roundId), eq(validations.status, "running")))
      .limit(1);
    if (!active) throw new McpToolError("active Plan validation round has no running pass");
    return { validationId: active.id, deduped: true };
  }

  const assignmentRowId = `validation:${validationId}:assignment`;
  try {
    return await dispatchRequestedPlanValidation(db, input, request, validationId, assignmentRowId);
  } finally {
    if (reservation) releasePendingInputReservation(reservation);
  }
}

async function dispatchRequestedPlanValidation(
  db: AppDb,
  input: PlanValidationRequestInput,
  request: ValidationLifecycleMutationResult<PlanValidationRequestValue>,
  validationId: string,
  assignmentRowId: string,
): Promise<{ validationId: string; deduped: boolean }> {
  if (request.replayed) {
    const [row] = await db
      .select({ id: validations.id })
      .from(validations)
      .where(and(eq(validations.taskId, input.task.id), eq(validations.id, validationId)))
      .limit(1);
    if (!row) throw new McpToolError("Plan validation request replay is incomplete");
    return { validationId: row.id, deduped: true };
  }

  // The assignment row is inserted before `ValidationStarted`, so it publishes
  // first. A live client stores what it receives and resumes after its highest
  // stored id, so a row pushed out of order is one it can never ask for again.
  if (request.value.assignmentEvent) {
    await publishInsertedTaskEvent(db, request.value.assignmentEvent);
  }
  await publishInsertedTaskEvent(db, request.value.startedEvent);
  await publishPostCommitTaskMutation(db, {
    taskId: input.task.id,
    signals: [
      { tag: "todoChanged" },
      { tag: "validationChanged" },
      { tag: "taskChanged" },
      { tag: "agentChanged" },
    ],
  });
  try {
    // The request returns at the assignment's frame, or at its hand-off to
    // the replica that owns the validator's socket. The ACK settles in the
    // sending pass's background work, where a failed send closes the pass as
    // errored (`closePlanValidationAfterFailedAssignment`).
    await dispatchPendingInputsForAgent(db, request.value.validatorAgentId, {
      throwOnDirectFailure: true,
      ownedRowId: assignmentRowId,
    });
  } catch (error) {
    // A failure before the frame is the requester's to see.
    await closeUndispatchedPlanValidation(db, {
      taskId: input.task.id,
      planId: request.value.planId,
      validationId,
    });
    throw error;
  }
  return { validationId, deduped: false };
}

async function closeUndispatchedPlanValidation(
  db: AppDb,
  pass: {
    taskId: string;
    planId: string | null;
    validationId: string;
    expectedValidatorExecutionGeneration?: number;
  },
): Promise<void> {
  try {
    await recordPlanValidationUnavailable(db, {
      taskId: pass.taskId,
      planId: pass.planId,
      validationId: pass.validationId,
      commandId: `validation:${pass.validationId}:dispatch-unavailable`,
      reason: "Validation could not be dispatched. Retry when a validator is available.",
      status: "errored",
      fact: "errored",
      ...(pass.expectedValidatorExecutionGeneration === undefined
        ? {}
        : { expectedValidatorExecutionGeneration: pass.expectedValidatorExecutionGeneration }),
    });
  } catch (settlementError) {
    // Another writer (e.g. a validator restart loss) settled the pass first,
    // or a retry replacement rebound it to a later generation.
    if (
      !(settlementError instanceof McpToolError) &&
      !(settlementError instanceof StaleValidationLossError)
    )
      throw settlementError;
  }
}

/**
 * Delivery's follow-up for a plan pass's assignment row whose send failed
 * after its frame (or ambiguously). It is keyed by the row, so the pass that
 * sent it runs it on whichever replica owns the validator's socket. It errors
 * the pass only while the pass is still owned by the validator generation the
 * row was sent to; the generation is re-checked under the pass lock.
 */
export async function closePlanValidationAfterFailedAssignment(
  db: AppDb,
  validationId: string,
  sentExecutionGeneration: number,
): Promise<void> {
  const [pass] = await db
    .select({
      taskId: validations.taskId,
      planId: validations.planId,
      kind: validations.kind,
      status: validations.status,
    })
    .from(validations)
    .where(eq(validations.id, validationId))
    .limit(1);
  if (pass?.kind !== "plan" || pass.status !== "running") return;
  await closeUndispatchedPlanValidation(db, {
    taskId: pass.taskId,
    planId: pass.planId,
    validationId,
    expectedValidatorExecutionGeneration: sentExecutionGeneration,
  });
}

/**
 * A validator-loss settlement whose pass is no longer running at the lost
 * generation: a retry replacement rebound it, or another writer settled it,
 * after the loss was read. Raised under the pass lock; the loss writer treats
 * it as nothing to do.
 */
export class StaleValidationLossError extends Error {
  constructor(readonly validationId: string) {
    super(`validation pass '${validationId}' is no longer running at the lost generation`);
  }
}

interface UnavailableInput {
  taskId: string;
  planId: string | null;
  validationId: string | null;
  commandId: string;
  reason: string;
  status?: "errored" | "cancelled";
  fact?: "unavailable" | "errored" | "cancelled";
  /** Loss writers only: the generation the loss was read at, checked under the pass lock. */
  expectedValidatorExecutionGeneration?: number;
  /** Leave the validator's process alone; its owner is not this settlement. */
  keepValidatorProcess?: boolean;
}

interface UnavailableValue {
  ordinaryEvent: NonNullable<Awaited<ReturnType<typeof insertTaskEventRow>>> | null;
  taskCreatedBy: string;
  taskTitle: string;
}

/**
 * Whether a lost pass leaves its round to other passes. The Plan then stays in
 * validation: the round's last pass decides the gate and who is told. A replay
 * repeats the recorded decision, since the other passes may have ended by then.
 */
async function roundOutlivesLostPass(
  db: AppDb | Tx,
  input: { taskId: string; dedupeKey: string; roundId: string; validationId: string },
): Promise<boolean> {
  const [recorded] = await db
    .select({ eventType: events.eventType })
    .from(events)
    .where(and(eq(events.taskId, input.taskId), eq(events.dedupeKey, input.dedupeKey)))
    .limit(1);
  if (recorded) return recorded.eventType === "PlanValidationErrored";
  const [live] = await db
    .select({ id: validations.id })
    .from(validations)
    .where(
      and(
        eq(validations.roundId, input.roundId),
        ne(validations.id, input.validationId),
        inArray(validations.status, ["queued", "running"]),
      ),
    )
    .limit(1);
  return live !== undefined;
}

export async function recordPlanValidationUnavailable(
  db: AppDb,
  input: UnavailableInput,
): Promise<void> {
  const fact = input.fact ?? "unavailable";
  if (fact !== "unavailable" && input.validationId === null) {
    throw new McpToolError("Plan validation termination requires a validation owner");
  }
  const [validationIdentity] =
    input.validationId === null
      ? []
      : await db
          .select({ validatorAgentId: validations.validatorAgentId, roundId: validations.roundId })
          .from(validations)
          .where(and(eq(validations.taskId, input.taskId), eq(validations.id, input.validationId)))
          .limit(1);
  const exactAgentIds =
    validationIdentity?.validatorAgentId == null ? [] : [validationIdentity.validatorAgentId];
  const roundId = validationIdentity?.roundId ?? null;
  const dedupeKey = `plan-validation-${fact}:${input.commandId}`;
  const outcome = await runValidationLifecycleMutation<
    {
      plan: PlanRow;
      validation: ValidationRow | null;
      todo: TodoRow | null;
      stop: TaskEffectIntent[];
    },
    UnavailableValue
  >(db, {
    taskId: input.taskId,
    commandId: input.commandId,
    dedupeKey,
    source: "system",
    payload: async (state, tx) => {
      const planId = input.planId ?? state.currentPlanId ?? "missing-plan";
      if (fact === "cancelled") {
        return {
          type: "PlanValidationCancelled" as const,
          cycle: state.cycle,
          planId,
          roundId: roundId ?? "missing-validation-round",
        };
      }
      if (
        fact === "errored" ||
        (roundId !== null &&
          input.validationId !== null &&
          (await roundOutlivesLostPass(tx, {
            taskId: input.taskId,
            dedupeKey,
            roundId,
            validationId: input.validationId,
          })))
      ) {
        return {
          type: "PlanValidationErrored" as const,
          cycle: state.cycle,
          planId,
          roundId: roundId ?? "missing-validation-round",
        };
      }
      return {
        type: "ValidationUnavailable" as const,
        cycle: state.cycle,
        roundId,
        owner: { kind: "plan" as const, planId },
        reason: input.reason,
      };
    },
    exactAgentIds,
    lockOwners: async (tx, context) => {
      if (input.validationId !== null) {
        await lockValidationRoundForPass(tx, input.validationId);
        if (input.expectedValidatorExecutionGeneration !== undefined) {
          const [pass] = await tx
            .select({
              status: validations.status,
              generation: validations.validatorExecutionGeneration,
            })
            .from(validations)
            .where(
              and(eq(validations.taskId, input.taskId), eq(validations.id, input.validationId)),
            )
            .for("update")
            .limit(1);
          if (
            pass?.status !== "running" ||
            pass.generation !== input.expectedValidatorExecutionGeneration
          ) {
            throw new StaleValidationLossError(input.validationId);
          }
        }
      }
      const planId = input.planId ?? context.state.currentPlanId;
      if (context.state.phase !== "plan" || !planId || context.state.currentPlanId !== planId) {
        throw new McpToolError("Plan validation owner is no longer current");
      }
      if (context.state.activePlanValidationRoundId !== roundId) {
        throw new McpToolError("Plan validation request is no longer active");
      }
      const [plan] = await tx
        .select()
        .from(plans)
        .where(and(eq(plans.taskId, input.taskId), eq(plans.id, planId)))
        .for("update")
        .limit(1);
      if (plan?.approvalStatus !== "pending") {
        throw new McpToolError("current plan is not pending");
      }
      const [validation] =
        input.validationId === null
          ? []
          : await tx
              .select()
              .from(validations)
              .where(
                and(eq(validations.taskId, input.taskId), eq(validations.id, input.validationId)),
              )
              .for("update")
              .limit(1);
      if (input.validationId !== null && validation?.status !== "running") {
        throw new McpToolError("Plan validation request is no longer running");
      }
      const [todo] =
        validation?.assignmentTodoId == null
          ? []
          : await tx
              .select()
              .from(todos)
              .where(and(eq(todos.taskId, input.taskId), eq(todos.id, validation.assignmentTodoId)))
              .for("update")
              .limit(1);
      const stop: TaskEffectIntent[] = [];
      if (validation?.validatorAgentId != null && input.keepValidatorProcess !== true) {
        const [validator] = await tx
          .select()
          .from(agents)
          .where(and(eq(agents.taskId, input.taskId), eq(agents.id, validation.validatorAgentId)))
          .limit(1);
        if (
          validator?.runtimeId &&
          validator.turnIncarnationId &&
          validator.executionGeneration === validation.validatorExecutionGeneration
        ) {
          stop.push({
            kind: "runtime_stop",
            target: String(validator.id),
            payload: { reason: input.reason },
            runtimeOwner: {
              runtimeId: validator.runtimeId,
              agentId: String(validator.id),
              executionGeneration: validator.executionGeneration,
              spawnIncarnationId: validator.turnIncarnationId,
            },
          });
        }
      }
      return {
        snapshot: planSnapshot({ planId, activePlanValidationRoundId: roundId }),
        locked: { plan, validation: validation ?? null, todo: todo ?? null, stop },
      };
    },
    onApplied: async (tx, event, context) => {
      const now = new Date();
      const mutations: TaskOwnerMutation[] = [];
      if (context.locked.validation) {
        mutations.push({
          ownerKind: "validation",
          ownerId: context.locked.validation.id,
          expected: {
            status: "running",
            validatorExecutionGeneration: context.locked.validation.validatorExecutionGeneration,
            completedAt: null,
          },
          changes: {
            status:
              fact === "unavailable"
                ? "unavailable"
                : (input.status ?? (fact === "cancelled" ? "cancelled" : "errored")),
            validatorExecutionGeneration: context.locked.validation.validatorExecutionGeneration,
            completedAt: now,
            reservedRuntimeId: null,
            // This mutation terminalizes the pass, so the settlement below finds
            // nothing to write. Record why here or the reason is lost.
            result: input.reason,
            unavailableCode: fact,
            unavailableReason: input.reason,
          },
        });
      }
      if (context.locked.todo && !context.locked.todo.completed) {
        mutations.push({
          ownerKind: "todo",
          ownerId: context.locked.todo.id,
          expected: {
            completed: false,
            resolution: context.locked.todo.resolution,
            completedAt: context.locked.todo.completedAt,
          },
          changes: { completed: true, resolution: input.reason, completedAt: now },
        });
      }
      await applyTaskOwnerMutations(tx, context.task, mutations);
      if (context.locked.validation) {
        if (context.locked.validation.reservedRuntimeId !== null)
          await requestRuntimeSlotWake(tx, context.locked.validation.reservedRuntimeId);
        await deleteTerminalAssignmentInput(tx, context.locked.validation);
      }
      const ordinaryEvent = context.locked.validation
        ? await insertTaskEventRow(tx, {
            taskId: input.taskId,
            agentId: context.locked.validation.validatorAgentId,
            eventType: fact === "cancelled" ? "ValidationCancelled" : "ValidationErrored",
            source: "system",
            payload: {
              type: fact === "cancelled" ? "ValidationCancelled" : "ValidationErrored",
              validationId: context.locked.validation.id,
              kind: "plan",
              validatorWire: "validator",
              attempt: context.locked.validation.attempt,
            },
          })
        : null;
      // While other passes run, the round's last one owns this notification.
      if (event.eventType === "ValidationUnavailable")
        await raisePlanNeedsDecision(tx, {
          task: context.task,
          planId: context.locked.plan.id,
          reason: input.reason,
        });
      return {
        value: {
          ordinaryEvent: ordinaryEvent ?? null,
          taskCreatedBy: context.task.createdBy,
          taskTitle: context.task.title,
        },
        compatibilityPatch: { activePlanValidationRoundId: roundId },
        effects: context.locked.stop,
      };
    },
  });
  if (!outcome.replayed && outcome.value.ordinaryEvent) {
    await publishInsertedTaskEvent(db, outcome.value.ordinaryEvent);
  }
  if (input.validationId !== null && roundId !== null) {
    await settleRoundIfTerminal(db, {
      validationId: input.validationId,
      status: fact === "unavailable" ? "unavailable" : fact,
      unavailableCode: fact,
      unavailableReason: input.reason,
    });
  }
  await publishPostCommitTaskMutation(db, {
    taskId: input.taskId,
    signals: [{ tag: "todoChanged" }, { tag: "validationChanged" }, { tag: "taskChanged" }],
  });
}
