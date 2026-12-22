import { prelockSubmissionValidators } from "./validator-selection";
import { requestRuntimeSlotWake } from "@/server/task-state/runtime-slot-wake";
import { recordHumanTaskAction } from "@/server/engine/task-participants";
import { validationAssignment } from "@/server/engine/validation-assignment";
import {
  acquireValidatorInstance,
  type PreparedValidatorInstance,
} from "@/server/engine/goal-validator-instances";
import { sql, and, count, desc, eq, inArray, max, or } from "drizzle-orm";
import type { ValidationRequest } from "@/lib/task-state/validation-request";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  artifacts,
  resultAttempts,
  resultValidationLinks,
  taskResults,
  taskStates,
  tasks,
  todos,
  pendingAgentInputs,
  validationRounds,
  validations,
} from "@/server/db/schema";
import { readLifecycleOwnerIds } from "@/server/engine/task-owner-state";
import { armResultPublicationRequested } from "@/server/engine/results/publication-request";
import { allocateTaskOwnedProjectSerial } from "@/server/engine/serials";
import { StaleValidationLossError, stableOwnerId } from "@/server/engine/plan-validation";
import { dispatchPendingInputsForAgent } from "@/server/engine/delivery";
import {
  releasePendingInputReservation,
  reservePendingInputForOwner,
  type PendingInputReservation,
} from "@/server/engine/pending-input-drain-lanes";
import { McpToolError } from "@/server/engine/mcp-tool-error";
import { insertTaskEventRow, publishInsertedTaskEvent } from "@/server/engine/events";
import {
  formatValidationQuestionLine,
  formatValidationUserInstructions,
} from "@/server/engine/messages";
import { buildSystemInputPayload } from "@/server/engine/system-input-payload";
import { buildFrozenResultValidationContent } from "@/server/engine/results/validation-content";
import { refuseManualResultValidationWhileDeferred } from "@/server/engine/results/deferred-round-state";
import {
  productionTaskEntityMutationBoundary,
  publishCommittedTaskMutation,
  publishPostCommitTaskMutation,
} from "@/server/engine/user-signals";
import { parseCommitRefData } from "@/lib/commit-artifact";
import {
  runValidationLifecycleMutation,
  spawnEffectsForIdleValidator,
} from "@/server/engine/validation-lifecycle";
import {
  deleteTerminalAssignmentInput,
  lockValidationRoundForPass,
  settleRoundIfTerminal,
} from "@/server/engine/validation-rounds";
import { applyTaskOwnerMutations } from "@/server/task-state/owner-mutations";
import type { TaskEntityDependencySource } from "@/server/task-state/entity-dependencies";
import { freezeDocumentAwareInput } from "@/server/engine/document-manifest";
import { insertPendingAgentInput } from "@/server/engine/pending-input-insert";
import {
  pendingInputTerminalRemovalIdentity,
  terminallyRemovePendingInput,
} from "@/server/engine/pending-input-outbox";

type AgentRow = typeof agents.$inferSelect;
type TaskRow = typeof tasks.$inferSelect;
interface ResultOwner {
  attempt: typeof resultAttempts.$inferSelect;
  result: typeof taskResults.$inferSelect;
}
interface LockedRequest {
  owner: ResultOwner;
  validator: AgentRow;
  coordinator: AgentRow;
  attempt: number;
  seq: number;
}
interface RequestValue {
  validatorAgentId: number;
  ordinaryEvents: NonNullable<Awaited<ReturnType<typeof insertTaskEventRow>>>[];
}

const RESULT_VALIDATION_REQUEST_SOURCES = [
  "agents",
  "reducer",
  "result_attempts.validation_standing",
  "result_validation_links",
  "task_effects",
  "todos",
  "validations",
] as const satisfies readonly TaskEntityDependencySource[];

const RESULT_VALIDATION_UNAVAILABLE_SOURCES = [
  "reducer",
  "result_attempts.validation_standing",
  "todos",
  "validations",
] as const satisfies readonly TaskEntityDependencySource[];

async function latestRepositoryHead(tx: import("@/server/task-state/tx").Tx, taskId: string) {
  const [artifact] = await tx
    .select({ id: artifacts.id, refData: artifacts.refData })
    .from(artifacts)
    .where(and(eq(artifacts.taskId, taskId), inArray(artifacts.type, ["commit", "branch-pushed"])))
    .orderBy(desc(artifacts.createdAt), desc(artifacts.id))
    .limit(1);
  const headSha = artifact ? (parseCommitRefData(artifact.refData)?.sha ?? null) : null;
  return artifact && headSha ? { artifactId: artifact.id, headSha } : null;
}

export async function recordRepositoryValidationUnavailable(
  db: AppDb | import("@/server/task-state/tx").Tx,
  input: {
    taskId: string;
    validationId: string;
    headSha: string;
    commandId: string;
    reason: string;
    status?: "cancelled" | "errored";
    /** Loss writers only: the generation the loss was read at, checked under the pass lock. */
    expectedValidatorExecutionGeneration?: number;
  },
): Promise<boolean> {
  const cancelled = await runValidationLifecycleMutation<
    { validation: typeof validations.$inferSelect; todo: typeof todos.$inferSelect },
    undefined
  >(db, {
    taskId: input.taskId,
    commandId: input.commandId,
    dedupeKey: `repository-validation-${input.status ?? "cancelled"}:${input.commandId}`,
    source: "system",
    payload: (state) => ({
      type:
        input.status === "errored"
          ? ("ResultValidationErrored" as const)
          : ("ResultValidationCancelled" as const),
      cycle: state.cycle,
      roundId: input.validationId,
      owner: { kind: "repository_head", headSha: input.headSha },
    }),
    lockOwners: async (tx, context) => {
      const [validation] = await tx
        .select()
        .from(validations)
        .where(and(eq(validations.id, input.validationId), eq(validations.status, "running")))
        .for("update")
        .limit(1);
      const [todo] = validation?.assignmentTodoId
        ? await tx
            .select()
            .from(todos)
            .where(eq(todos.id, validation.assignmentTodoId))
            .for("update")
            .limit(1)
        : [];
      if (
        input.expectedValidatorExecutionGeneration !== undefined &&
        validation?.validatorExecutionGeneration !== input.expectedValidatorExecutionGeneration
      ) {
        throw new StaleValidationLossError(input.validationId);
      }
      if (!validation || validation.commitSha !== input.headSha || !todo) {
        throw new McpToolError("repository validation cancellation owner is stale");
      }
      return {
        snapshot: {
          currentPlanId: context.state.currentPlanId,
          activePlanValidationRoundId: context.state.activePlanValidationRoundId,
          currentResultId: null,
          currentResultAttemptId: null,
          activeResultValidationRoundId: validation.id,
          currentRepositoryHead: input.headSha,
        },
        locked: { validation, todo },
      };
    },
    onApplied: async (tx, _event, context) => {
      const completedAt = new Date();
      await tx
        .update(validations)
        .set({ status: input.status ?? "cancelled", reservedRuntimeId: null, completedAt })
        .where(
          and(eq(validations.id, context.locked.validation.id), eq(validations.status, "running")),
        );
      if (context.locked.validation.reservedRuntimeId !== null)
        await requestRuntimeSlotWake(tx, context.locked.validation.reservedRuntimeId);
      await tx
        .update(todos)
        .set({ completed: true, resolution: input.reason, completedAt })
        .where(and(eq(todos.id, context.locked.todo.id), eq(todos.completed, false)));
      const cancelledInputs = await tx
        .select()
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.taskId, input.taskId),
            eq(pendingAgentInputs.refId, context.locked.todo.id),
          ),
        );
      for (const pending of cancelledInputs) {
        await terminallyRemovePendingInput(tx, {
          identity: pendingInputTerminalRemovalIdentity(pending),
          reason: "dropped",
          cause: "refused",
        });
      }
      return {
        value: undefined,
        compatibilityPatch: {
          activeResultValidationRoundId: null,
          activity: context.state.activity.filter((item) => item !== "code_validation"),
        },
      };
    },
  });
  if (!cancelled.replayed && "$client" in db) {
    await publishPostCommitTaskMutation(db, {
      taskId: input.taskId,
      signals: [{ tag: "todoChanged" }, { tag: "validationChanged" }, { tag: "taskChanged" }],
    });
  }
  return !cancelled.replayed;
}

class ActiveResultValidationError extends Error {
  constructor(readonly roundId: string) {
    super("an exact active Result validation already exists");
  }
}

export interface ResultValidationRequestInput {
  participantUserId?: string;
  task: TaskRow;
  /** The role instance the pass runs on, acquired under the admission lock. */
  prepared: PreparedValidatorInstance;
  coordinator: AgentRow;
  automatic: boolean;
  commandId: string;
  ingress: "browser" | "mcp_agent" | "effect_callback";
  renderedRequest?: ValidationRequest;
  /** User text from a task-chat validator mention, appended to the assignment. */
  userInstructions?: string;
  resultAttempt: {
    projectId: string;
    resultId: string;
    attemptId: string;
    commitSha: string | null;
  };
}

export async function requestResultValidationLifecycle(
  db: AppDb,
  input: ResultValidationRequestInput,
): Promise<{ validationId: string; deduped: boolean }> {
  const validationId = stableOwnerId("val", input.commandId);
  const roundId = stableOwnerId("round", input.commandId);
  const todoId = stableOwnerId("todo", input.commandId);
  const boundary = productionTaskEntityMutationBoundary(db);
  let settlement;
  // Set only by the transaction that inserted the assignment; a replay leaves it unset.
  let reservation: PendingInputReservation | undefined;
  try {
    settlement = await boundary.settleForPublication(
      db.transaction(async (tx) => {
        await prelockSubmissionValidators(tx, input.task.id);
        return boundary.mutateInTransaction(tx, input.task.id, async (ownerTx) => {
          const request = await runValidationLifecycleMutation<LockedRequest, RequestValue>(
            ownerTx,
            {
              taskId: input.task.id,
              commandId: input.commandId,
              dedupeKey: `result-validation-request:${input.commandId}`,
              source: input.ingress === "browser" ? "user" : "system",
              commitCard: false,
              payload: (state) => ({
                type: "ResultValidationStarted",
                cycle: state.cycle,
                roundId,
                owner: {
                  kind: "result",
                  resultId: input.resultAttempt.resultId,
                  attemptId: input.resultAttempt.attemptId,
                },
              }),
              prelockValidators: true,
              exactAgentIds: [input.coordinator.id],
              lockOwners: async (tx, context) => {
                const [owner] = await tx
                  .select({ attempt: resultAttempts, result: taskResults })
                  .from(resultAttempts)
                  .innerJoin(taskResults, eq(taskResults.id, resultAttempts.resultId))
                  .where(
                    and(
                      eq(resultAttempts.projectId, input.resultAttempt.projectId),
                      eq(resultAttempts.taskId, input.task.id),
                      eq(resultAttempts.resultId, input.resultAttempt.resultId),
                      eq(resultAttempts.id, input.resultAttempt.attemptId),
                    ),
                  )
                  .for("update")
                  .limit(1);
                if (
                  owner?.attempt.state !== "submitted" ||
                  owner.result.state !== "open" ||
                  owner.result.currentAttemptId !== owner.attempt.id
                ) {
                  throw new McpToolError("Result validation attempt is stale");
                }
                await refuseManualResultValidationWhileDeferred(tx, {
                  taskId: input.task.id,
                  attemptId: owner.attempt.id,
                });
                const lockedAgents = await tx
                  .select()
                  .from(agents)
                  .where(
                    and(
                      eq(agents.taskId, input.task.id),
                      or(
                        eq(agents.id, input.coordinator.id),
                        eq(agents.roleId, input.prepared.role.id),
                      ),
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
                // Checked on the acquired instance: a reused pre-created row
                // keeps the immutable snapshot it was born with.
                if (validator.executionRepo?.readOnly === true)
                  throw new McpToolError(
                    "Code validation requires both coordinator and validator on writable host snapshots; code changes need a separate development task created by a project member.",
                  );
                if (
                  !coordinator ||
                  coordinator.executionGeneration !== input.coordinator.executionGeneration
                ) {
                  throw new McpToolError("rendered coordinator identity is stale");
                }
                if (!input.automatic && input.ingress === "browser" && !input.renderedRequest) {
                  throw new McpToolError("rendered validation request is required");
                }
                if (input.renderedRequest) {
                  const target = input.renderedRequest.target;
                  if (
                    target.kind !== "result_attempt" ||
                    target.resultId !== owner.result.id ||
                    target.attemptId !== owner.attempt.id
                  ) {
                    throw new McpToolError("rendered Result attempt is stale");
                  }
                  if (input.renderedRequest.validatorRoleId !== validator.roleId) {
                    throw new McpToolError("rendered validator role is stale");
                  }
                  if (
                    input.renderedRequest.coordinator.id !== coordinator.id ||
                    input.renderedRequest.coordinator.executionGeneration !==
                      coordinator.executionGeneration
                  ) {
                    throw new McpToolError("rendered coordinator identity is stale");
                  }
                }
                if (context.state.activeResultValidationRoundId !== null) {
                  throw new ActiveResultValidationError(
                    context.state.activeResultValidationRoundId,
                  );
                }
                const [attemptCount] = await tx
                  .select({ value: count() })
                  .from(validations)
                  .where(
                    and(eq(validations.taskId, input.task.id), eq(validations.kind, "result")),
                  );
                const [seqRow] = await tx
                  .select({ value: max(todos.seq) })
                  .from(todos)
                  .where(eq(todos.taskId, input.task.id));
                return {
                  snapshot: {
                    currentPlanId: context.state.currentPlanId,
                    activePlanValidationRoundId: context.state.activePlanValidationRoundId,
                    currentResultId: owner.result.id,
                    currentResultAttemptId: owner.attempt.id,
                    activeResultValidationRoundId: null,
                    currentRepositoryHead: null,
                  },
                  locked: {
                    owner,
                    validator,
                    coordinator,
                    attempt: (attemptCount?.value ?? 0) + 1,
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
                  openedAt: sql`clock_timestamp()`,
                  id: roundId,
                  projectId: input.task.projectId,
                  taskId: input.task.id,
                  targetKind: "result",
                  resultId: input.resultAttempt.resultId,
                  attemptId: input.resultAttempt.attemptId,
                  status: "running",
                });
                const validationSerial = await allocateTaskOwnedProjectSerial(
                  tx,
                  input.task.id,
                  "validation",
                );
                await tx
                  .update(resultAttempts)
                  .set({ validationStanding: "running", updatedAt: new Date() })
                  .where(eq(resultAttempts.id, context.locked.owner.attempt.id));
                const frozenContent = await buildFrozenResultValidationContent(tx, {
                  taskId: input.task.id,
                  attemptId: context.locked.owner.attempt.id,
                });
                const assignmentContent = await validationAssignment(
                  tx,
                  {
                    kind: "result",
                    taskId: input.task.id,
                    resultId: context.locked.owner.result.id,
                    attemptId: context.locked.owner.attempt.id,
                  },
                  roundId,
                  input.userInstructions === undefined
                    ? frozenContent
                    : `${frozenContent}\n\n${formatValidationUserInstructions(input.userInstructions)}`,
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
                const systemInput = await insertTaskEventRow(tx, {
                  taskId: input.task.id,
                  agentId: context.locked.validator.id,
                  eventType: "SystemInput",
                  source: "system",
                  payload: buildSystemInputPayload({
                    kind: "validation_assignment",
                    text: frozenAssignment.payload,
                    sender: {
                      agentId: context.locked.coordinator.id,
                      wire: context.locked.coordinator.wireName,
                    },
                    todoSeq: context.locked.seq,
                    body: assignmentContent,
                  }),
                });
                if (!systemInput)
                  throw new Error("validation assignment event insert returned no row");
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
                      planId: null,
                      roundId,
                      attemptId: input.resultAttempt.attemptId,
                      kind: "result",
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
                      commitSha: input.resultAttempt.commitSha,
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
                  { coveredByEventId: systemInput.id },
                );
                if (!queued.row) throw new Error("validation assignment insert returned no row");
                // The dispatch below sends this row itself and must see its own failure.
                reservation = reservePendingInputForOwner(
                  context.locked.validator.id,
                  queued.row.id,
                );
                await tx.insert(resultValidationLinks).values({
                  id: stableOwnerId("result_validation_link", input.commandId),
                  projectId: input.resultAttempt.projectId,
                  taskId: input.task.id,
                  resultId: input.resultAttempt.resultId,
                  attemptId: input.resultAttempt.attemptId,
                  validationId,
                  validationTaskId: input.task.id,
                });
                const startedEvent = await insertTaskEventRow(tx, {
                  taskId: input.task.id,
                  agentId: context.locked.validator.id,
                  eventType: "ValidationStarted",
                  source: "system",
                  payload: {
                    type: "ValidationStarted",
                    validationId,
                    kind: "result",
                    validatorWire: context.locked.validator.wireName,
                    attempt: context.locked.attempt,
                  },
                });
                if (!startedEvent) throw new Error("validation start event insert returned no row");
                return {
                  // Insertion order, which is the order a live client must
                  // receive them in: it resumes after its highest stored id.
                  value: {
                    validatorAgentId: context.locked.validator.id,
                    ordinaryEvents: [systemInput, startedEvent],
                  },
                  compatibilityPatch: { activeResultValidationRoundId: roundId },
                  // The post-commit drain below only reaches a validator that is already
                  // live — it bails on a row with no runtime or incarnation. Arm the
                  // spawn here for the idle case, durably.
                  effects: await spawnEffectsForIdleValidator(tx, context.locked.validator),
                };
              },
            },
          );
          return {
            value: request,
            sources: request.replayed ? [] : RESULT_VALIDATION_REQUEST_SOURCES,
          };
        });
      }),
      [input.task.id],
    );
  } catch (error) {
    if (!(error instanceof ActiveResultValidationError)) throw error;
    const [active] = await db
      .select({ id: validations.id, attemptId: resultValidationLinks.attemptId })
      .from(validations)
      .innerJoin(resultValidationLinks, eq(resultValidationLinks.validationId, validations.id))
      .where(
        and(
          eq(validations.roundId, error.roundId),
          inArray(validations.status, ["queued", "running"]),
        ),
      )
      .orderBy(validations.createdAt, validations.id)
      .limit(1);
    if (!active) throw new McpToolError("active Result validation round has no running pass");
    if (active.attemptId !== input.resultAttempt.attemptId) {
      throw new McpToolError("active validation belongs to another Result attempt");
    }
    return { validationId: active.id, deduped: true };
  }
  const assignmentRowId = `validation:${validationId}:assignment`;
  try {
    const request = settlement.value;
    if (request.replayed) return { validationId, deduped: true };
    for (const ordinaryEvent of request.value.ordinaryEvents) {
      await publishInsertedTaskEvent(db, ordinaryEvent);
    }
    await publishCommittedTaskMutation(db, {
      taskId: input.task.id,
      signals: [{ tag: "todoChanged" }, { tag: "validationChanged" }, { tag: "taskChanged" }],
      settlement,
    });
    await dispatchPendingInputsForAgent(db, request.value.validatorAgentId, {
      throwOnDirectFailure: true,
      ownedRowId: assignmentRowId,
    });
    return { validationId, deduped: false };
  } finally {
    if (reservation) releasePendingInputReservation(reservation);
  }
}

/** A target-level unavailability refused because a running round owns the attempt. */
export class ResultValidationRoundRunningError extends McpToolError {
  constructor() {
    super("a validation round is running on this Result attempt");
    this.name = "ResultValidationRoundRunningError";
  }
}

export async function recordResultValidationUnavailable(
  db: AppDb,
  input: {
    taskId: string;
    resultId: string;
    attemptId: string;
    validationId: string | null;
    commandId: string;
    reason: string;
    status?: "cancelled" | "errored";
    /** Loss writers only: the generation the loss was read at, checked under the pass lock. */
    expectedValidatorExecutionGeneration?: number;
    /**
     * A user or coordinator request's target-level refusal: never written
     * while the attempt still owes its deferred automatic round.
     */
    manual?: boolean;
  },
): Promise<void> {
  const [validationIdentity] =
    input.validationId === null
      ? []
      : await db
          .select({ roundId: validations.roundId })
          .from(validations)
          .where(eq(validations.id, input.validationId))
          .limit(1);
  const roundId = validationIdentity?.roundId ?? null;
  const boundary = productionTaskEntityMutationBoundary(db);
  const settlement = await boundary.settleForPublication(
    db.transaction((tx) =>
      boundary.mutateInTransaction(tx, input.taskId, async (ownerTx) => {
        const recorded = await runValidationLifecycleMutation<
          {
            attempt: typeof resultAttempts.$inferSelect;
            result: typeof taskResults.$inferSelect;
            reservedRuntimeId: string | null;
          },
          undefined
        >(ownerTx, {
          taskId: input.taskId,
          commandId: input.commandId,
          dedupeKey: `result-validation-unavailable:${input.commandId}`,
          source: "system",
          commitCard: false,
          payload: (state) =>
            input.validationId === null
              ? {
                  type: "ValidationUnavailable" as const,
                  cycle: state.cycle,
                  roundId: null,
                  owner: {
                    kind: "result" as const,
                    resultId: input.resultId,
                    attemptId: input.attemptId,
                  },
                  reason: input.reason,
                }
              : {
                  type:
                    input.status === "cancelled"
                      ? ("ResultValidationCancelled" as const)
                      : ("ResultValidationErrored" as const),
                  cycle: state.cycle,
                  roundId: roundId ?? "missing-validation-round",
                  owner: {
                    kind: "result" as const,
                    resultId: input.resultId,
                    attemptId: input.attemptId,
                  },
                },
          lockOwners: async (tx, context) => {
            let reservedRuntimeId: string | null = null;
            if (input.validationId !== null) {
              await lockValidationRoundForPass(tx, input.validationId);
              const [pass] = await tx
                .select({
                  status: validations.status,
                  generation: validations.validatorExecutionGeneration,
                  reservedRuntimeId: validations.reservedRuntimeId,
                })
                .from(validations)
                .where(eq(validations.id, input.validationId))
                .for("update")
                .limit(1);
              if (
                input.expectedValidatorExecutionGeneration !== undefined &&
                (pass?.status !== "running" ||
                  pass.generation !== input.expectedValidatorExecutionGeneration)
              ) {
                throw new StaleValidationLossError(input.validationId);
              }
              reservedRuntimeId = pass?.reservedRuntimeId ?? null;
            }
            const [owner] = await tx
              .select({ attempt: resultAttempts, result: taskResults })
              .from(resultAttempts)
              .innerJoin(taskResults, eq(taskResults.id, resultAttempts.resultId))
              .where(
                and(
                  eq(resultAttempts.id, input.attemptId),
                  eq(resultAttempts.resultId, input.resultId),
                ),
              )
              .for("update")
              .limit(1);
            if (
              owner?.attempt.state !== "submitted" ||
              owner.result.state !== "open" ||
              owner.result.currentAttemptId !== owner.attempt.id
            ) {
              throw new McpToolError("Result validation owner is stale");
            }
            // A target-level fact never lands on a target a running round owns.
            if (
              input.validationId === null &&
              context.state.activeResultValidationRoundId !== null
            ) {
              throw new ResultValidationRoundRunningError();
            }
            if (input.validationId === null && input.manual === true) {
              await refuseManualResultValidationWhileDeferred(tx, {
                taskId: input.taskId,
                attemptId: input.attemptId,
              });
            }
            return {
              snapshot: {
                currentPlanId: context.state.currentPlanId,
                activePlanValidationRoundId: context.state.activePlanValidationRoundId,
                currentResultId: owner.result.id,
                currentResultAttemptId: owner.attempt.id,
                activeResultValidationRoundId: roundId,
                currentRepositoryHead: null,
              },
              locked: { ...owner, reservedRuntimeId },
            };
          },
          onApplied: async (tx, _event, context) => {
            if (input.validationId === null) {
              await tx
                .update(resultAttempts)
                .set({ validationStanding: "unavailable", updatedAt: new Date() })
                .where(eq(resultAttempts.id, context.locked.attempt.id));
            }
            if (input.validationId !== null && input.status) {
              const completedAt = new Date();
              const [validation] = await tx
                .update(validations)
                .set({ status: input.status, reservedRuntimeId: null, completedAt })
                .where(
                  and(eq(validations.id, input.validationId), eq(validations.status, "running")),
                )
                .returning();
              if (validation && context.locked.reservedRuntimeId !== null)
                await requestRuntimeSlotWake(tx, context.locked.reservedRuntimeId);
              if (validation?.assignmentTodoId) {
                await tx
                  .update(todos)
                  .set({ completed: true, resolution: input.reason, completedAt })
                  .where(
                    and(eq(todos.id, validation.assignmentTodoId), eq(todos.completed, false)),
                  );
              }
              if (validation) await deleteTerminalAssignmentInput(tx, validation);
            }
            return {
              value: undefined,
              compatibilityPatch: {
                activeResultValidationRoundId: roundId,
                deliverableReviewOwner: { kind: "result_attempt", id: context.locked.attempt.id },
                attention: [
                  ...new Set([...context.state.attention, "deliverable_review" as const]),
                ],
              },
            };
          },
        });
        // A target-level refusal releases the Result without a verdict; it still
        // owes the pull request that plain Accept waits for. A per-pass loss
        // does not: its round's terminal settlement releases the target.
        if (!recorded.replayed && input.validationId === null) {
          const [state] = await ownerTx
            .select({ cycle: taskStates.cycle })
            .from(taskStates)
            .where(eq(taskStates.taskId, input.taskId))
            .limit(1);
          if (!state) throw new Error(`task ${input.taskId} has no lifecycle projection`);
          const owners = await readLifecycleOwnerIds(ownerTx, input.taskId, state.cycle);
          await armResultPublicationRequested(ownerTx, {
            taskId: input.taskId,
            resultId: input.resultId,
            attemptId: input.attemptId,
            cycle: state.cycle,
            previousLifecycleEventId: recorded.lifecycle.event.id,
            ownerSnapshot: {
              currentPlanId: owners.currentPlanId,
              activePlanValidationRoundId: owners.activePlanValidationRoundId,
              currentResultId: input.resultId,
              currentResultAttemptId: input.attemptId,
              activeResultValidationRoundId: null,
              currentRepositoryHead: null,
            },
          });
        }
        return {
          value: recorded,
          sources: recorded.replayed ? [] : RESULT_VALIDATION_UNAVAILABLE_SOURCES,
        };
      }),
    ),
    [input.taskId],
  );
  const recorded = settlement.value;
  if (!recorded.replayed) {
    await publishCommittedTaskMutation(db, {
      taskId: input.taskId,
      signals: [{ tag: "taskChanged" }, { tag: "validationChanged" }],
      settlement,
    });
  }
  if (input.validationId !== null && input.status !== undefined && roundId !== null) {
    await settleRoundIfTerminal(db, {
      validationId: input.validationId,
      status: input.status,
      unavailableCode: input.status,
      unavailableReason: input.reason,
      ...(input.expectedValidatorExecutionGeneration === undefined
        ? {}
        : { expectedValidatorExecutionGeneration: input.expectedValidatorExecutionGeneration }),
    });
  }
}

export async function cancelStaleRepositoryValidation(
  db: AppDb | import("@/server/task-state/tx").Tx,
  input: { taskId: string; currentHeadSha: string },
): Promise<boolean> {
  const [candidate] = await db
    .select({ validation: validations, todo: todos })
    .from(validations)
    .leftJoin(todos, eq(todos.id, validations.assignmentTodoId))
    .where(
      and(
        eq(validations.taskId, input.taskId),
        eq(validations.kind, "result"),
        eq(validations.status, "running"),
      ),
    )
    .limit(1);
  if (
    !candidate?.validation.commitSha ||
    candidate.validation.commitSha === input.currentHeadSha ||
    !candidate.todo
  ) {
    return false;
  }
  const candidateRoundId = candidate.validation.id;
  const candidateHeadSha = candidate.validation.commitSha;
  const candidateTodo = candidate.todo;
  const [resultLink] = await db
    .select({ id: resultValidationLinks.id })
    .from(resultValidationLinks)
    .where(eq(resultValidationLinks.validationId, candidate.validation.id))
    .limit(1);
  if (resultLink) return false;
  const cancelled = await runValidationLifecycleMutation<
    { validation: typeof validations.$inferSelect; todo: typeof todos.$inferSelect },
    undefined
  >(db, {
    taskId: input.taskId,
    commandId: `repository-head-advanced:${candidate.validation.id}:${input.currentHeadSha}`,
    dedupeKey: `repository-validation-cancel:${candidate.validation.id}:${input.currentHeadSha}`,
    source: "system",
    payload: (current) => ({
      type: "ResultValidationCancelled",
      cycle: current.cycle,
      roundId: candidateRoundId,
      owner: { kind: "repository_head", headSha: candidateHeadSha },
    }),
    lockOwners: async (tx, context) => {
      const [validation] = await tx
        .select()
        .from(validations)
        .where(and(eq(validations.id, candidate.validation.id), eq(validations.status, "running")))
        .for("update")
        .limit(1);
      const [todo] = await tx
        .select()
        .from(todos)
        .where(eq(todos.id, candidateTodo.id))
        .for("update")
        .limit(1);
      const head = await latestRepositoryHead(tx, input.taskId);
      if (
        !validation ||
        !todo ||
        validation.commitSha !== candidateHeadSha ||
        head?.headSha !== input.currentHeadSha
      ) {
        throw new McpToolError("repository validation cancellation owner is stale");
      }
      return {
        snapshot: {
          currentPlanId: context.state.currentPlanId,
          activePlanValidationRoundId: context.state.activePlanValidationRoundId,
          currentResultId: null,
          currentResultAttemptId: null,
          activeResultValidationRoundId: validation.id,
          currentRepositoryHead: validation.commitSha,
        },
        locked: { validation, todo },
      };
    },
    onApplied: async (tx, _event, context) => {
      const completedAt = new Date();
      await tx
        .update(validations)
        .set({ status: "cancelled", reservedRuntimeId: null, completedAt })
        .where(
          and(eq(validations.id, context.locked.validation.id), eq(validations.status, "running")),
        );
      if (context.locked.validation.reservedRuntimeId !== null)
        await requestRuntimeSlotWake(tx, context.locked.validation.reservedRuntimeId);
      await tx
        .update(todos)
        .set({
          completed: true,
          resolution: "Validation cancelled because the repository head advanced.",
          completedAt,
        })
        .where(and(eq(todos.id, context.locked.todo.id), eq(todos.completed, false)));
      const cancelledInputs = await tx
        .select()
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.taskId, input.taskId),
            eq(pendingAgentInputs.refId, context.locked.todo.id),
          ),
        );
      for (const pending of cancelledInputs) {
        await terminallyRemovePendingInput(tx, {
          identity: pendingInputTerminalRemovalIdentity(pending),
          reason: "dropped",
          cause: "refused",
        });
      }
      return {
        value: undefined,
        compatibilityPatch: {
          activeResultValidationRoundId: null,
          activity: context.state.activity.filter((item) => item !== "code_validation"),
        },
      };
    },
  });
  if (cancelled.replayed) return false;
  if ("$client" in db) {
    await publishPostCommitTaskMutation(db, {
      taskId: input.taskId,
      signals: [{ tag: "todoChanged" }, { tag: "validationChanged" }, { tag: "taskChanged" }],
    });
  }
  return true;
}
