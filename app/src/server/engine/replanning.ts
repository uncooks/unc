import { recordHumanTaskAction } from "@/server/engine/task-participants";
import { readTaskLifecycleState } from "@/server/engine/task-lifecycle-state";
import { withReviewExitPrelockRetry } from "@/server/engine/review";
import { buildPendingUserQuestionClosure } from "@/server/engine/plan-owner-closures";
import { settleGoalQuestionInput } from "@/server/engine/goal-child-input-settlement";
import { armQuestionMirrorSettlements } from "@/server/engine/question-mirror-settlement";
import { buildSystemInputPayload } from "@/server/engine/system-input-payload";
import { DORMANCY_PARK_STOP_REASON } from "@/server/engine/dormancy-wake";
import {
  lockResultForReplanning,
  retireLockedResultForReplanning,
} from "@/server/engine/results/review";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { projectAccessSql } from "@/server/db/normal-work-authority";
import { withNotificationPublicationTransaction } from "@/server/notifications/notifications";
import { enclosedValidationEntityPublication } from "@/server/engine/validation-entity-publication";
import type { TaskEntityDependencySource } from "@/server/task-state/entity-dependencies";
import { insertTaskEventRowIfAbsent, publishInsertedTaskEvent } from "@/server/engine/events";
import { and, eq, inArray } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import {
  replanningInstructionsSchema,
  type TaskLifecycleEventPayload,
} from "@/lib/lifecycle-events";
import { startsPlanless } from "@/lib/task-policy";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  events,
  members,
  pendingAgentInputs,
  plans,
  projects,
  tasks,
  todos,
} from "@/server/db/schema";
import { getCoordinatorAgentForTask } from "@/server/engine/coordinator";
import { isMcpToolError, requestPendingInputDrain } from "@/server/engine/delivery";
import {
  readActiveValidationOwnerIds,
  readFollowupCycleOwner,
  readLifecycleOwnerIds,
} from "@/server/engine/task-owner-state";
import {
  ValidationCancellationConflictError,
  applyLockedValidationCancellation,
  cancelRound,
  discoverAndLockValidationCancellation,
  lockCancelRoundOwnerTasks,
  readCancelRoundOwnerTaskIds,
  readValidationCancellationOwnerHints,
  prelockValidationCancellationOwners,
  readCurrentResultValidationCancellationRequest,
  type LockedValidationCancellation,
  type ReadValidationCancellationOwnerHints,
  type ValidationCancellationPrelock,
  type ValidationCancellationRequest,
} from "@/server/engine/validation-rounds";
import { runTaskOwnerLifecycleMutation } from "@/server/engine/validation-lifecycle";
import { publishValidationCancellationOwnerTasks } from "@/server/engine/validation-cancellation-publication";
import {
  applyTaskOwnerMutations,
  type TaskOwnerMutation,
} from "@/server/task-state/owner-mutations";
import { agentSpawnRepairTarget } from "@/server/task-state/effects/agent-spawn-identity";
import {
  productionTaskEntityMutationBoundary,
  publishCommittedTaskMutation,
} from "@/server/engine/user-signals";
import { admitAndArmTextMentions, type TextMentionRoute } from "@/server/engine/chat-mentions";
import {
  formatParentReplanningRequest,
  formatReplanningRequest,
} from "@/server/engine/messages/replanning";
import {
  ASK_CHILD_REPLAN_NO_PLAN_REFUSAL,
  ASK_CHILD_REPLAN_PLANLESS_REFUSAL,
  formatAskChildReplanPhaseRefusal,
} from "@/server/engine/messages";
import { McpToolError } from "@/server/engine/mcp-tool-error";
import { PARENT_PEER_LABEL } from "@/lib/cross-task-peer";
import type { Tx } from "@/server/task-state/tx";
import { insertPendingAgentInput } from "@/server/engine/pending-input-insert";
import {
  pendingInputTerminalRemovalIdentity,
  terminallyRemovePendingInput,
} from "@/server/engine/pending-input-outbox";
import {
  attachHumanTextReferencesInTransaction,
  prepareHumanTextReferencesInTransaction,
  emptyHumanTextAttachments,
  type HumanTextAttachments,
  publishHumanTextAttachments,
  reserveHumanTextAttachmentNoticesInTransaction,
} from "@/server/engine/human-text-attachments";

/** Entity sources a replanning transition may change on the replanned task. */
export const REPLANNING_SOURCES: readonly TaskEntityDependencySource[] = [
  "reducer",
  "plans",
  "agents",
  "validations",
  "todos",
  "task_effects",
];

const USER_REPLANNING_REASON = "The user requested a replacement Plan.";
const PARENT_REPLANNING_REASON = "The parent task requested a replacement Plan.";

/**
 * Who returns a task to planning: a member from the browser, or the parent
 * coordinator asking its direct child a question through `ask_child`.
 */
export type ReplanningRequester =
  | {
      kind: "user";
      userId: string;
      instructions: string;
      /** Browser instructions route agent mentions like task chat; validators only join. */
      mentionRoute?: TextMentionRoute;
    }
  | {
      kind: "parent";
      parentTaskId: string;
      parentRef: string;
      agentId: number;
      /** The child's mirror question carrying the parent's reason. */
      questionTodoId: string;
      questionSeq: number;
      question: string;
    };

function replanningReason(requester: ReplanningRequester): string {
  return requester.kind === "user" ? USER_REPLANNING_REASON : PARENT_REPLANNING_REASON;
}

export interface ReplanningRequest {
  taskId: string;
  projectId: string;
  planId: string | null;
  expectedCycle?: number;
  userId: string;
  commandId: string;
  instructions: string;
  /** Browser instructions route agent mentions like task chat; validators only join. */
  mentionRoute?: TextMentionRoute;
}

/** Round admission shares the task lock: a changed witness needs a fresh transaction. */
async function recheckReplanningRound(
  tx: Tx,
  taskId: string,
  requester: ReplanningRequester,
  cancellationRequest: ValidationCancellationRequest | null,
): Promise<void> {
  const current = await readCurrentResultValidationCancellationRequest(tx, {
    taskId,
    reason: replanningReason(requester),
    replanning: true,
  });
  if ((current?.roundId ?? null) !== (cancellationRequest?.roundId ?? null)) {
    throw new ValidationCancellationConflictError(
      "Result validation round changed during replanning",
    );
  }
}

interface ReplanningBodyInput {
  task: typeof tasks.$inferSelect;
  requester: ReplanningRequester;
  /** The exact current Plan, or null for a reopened follow-up's first Plan. */
  planId: string | null;
  expectedCycle?: number;
  commandId: string;
  dedupeKey: string;
  cancellationRequest: ValidationCancellationRequest | null;
  cancellationPrelock: ValidationCancellationPrelock | null;
  attachments: HumanTextAttachments;
  sources: Set<TaskEntityDependencySource>;
  /** The caller's conflict error: a browser CONFLICT or an agent-facing tool error. */
  conflict: (message: string) => Error;
}

interface ReplanningBodyResult {
  eventId: string;
  replayed: boolean;
  coordinator: Awaited<ReturnType<typeof getCoordinatorAgentForTask>>;
  /** The browser's audit row, or the parent notice's own SystemInput row. */
  transcriptEvent: typeof events.$inferSelect | null;
  validationOwnerTaskIds: string[];
}

/**
 * The replanning transition both requesters share, inside the caller's task
 * boundary with the task row and every validation owner already locked.
 */
async function applyReplanningInTransaction(
  tx: Tx,
  input: ReplanningBodyInput,
): Promise<ReplanningBodyResult> {
  const { task, requester, sources } = input;
  const reason = replanningReason(requester);
  const changed = (detail: string) =>
    input.conflict(`The executing Plan changed: ${detail}. Refresh and retry.`);
  let validationOwnerTaskIds: string[] = [];
  let reopenedEventId: string | null = null;
  // Only a fresh request can cancel the exact superseded validation owners.
  {
    const [plan] =
      input.planId === null
        ? []
        : await tx
            .select()
            .from(plans)
            .where(
              and(eq(plans.taskId, task.id), eq(plans.id, input.planId), eq(plans.isCurrent, true)),
            )
            .limit(1);

    const state = await readTaskLifecycleState(tx, task.id);
    const owners = state ? await readLifecycleOwnerIds(tx, task.id, state.cycle) : null;
    const followup =
      state && input.planId === null
        ? await readFollowupCycleOwner(tx, task.id, state.cycle)
        : null;
    reopenedEventId = followup?.reopenedEventId ?? null;
    if (!state) throw changed("the task has no lifecycle state");
    if (state.phase !== "execute" && state.phase !== "assess")
      throw changed(`the task is in ${state.phase}; replanning needs execute or assess`);
    if (input.planId === null) {
      if (input.expectedCycle !== state.cycle)
        throw changed(
          `the task is in cycle ${state.cycle}, you requested cycle ${input.expectedCycle ?? "none"}`,
        );
      if (!followup) throw changed(`cycle ${state.cycle} is not a reopened follow-up`);
      if (owners?.currentPlanId !== null)
        throw changed(
          `cycle ${state.cycle} already has plan ${owners?.currentPlanId ?? "unknown"}`,
        );
    } else {
      if (!plan) throw changed(`plan ${input.planId} is no longer current`);
      if (plan.cycle !== state.cycle)
        throw changed(
          `plan ${input.planId} belongs to cycle ${plan.cycle}; the task is in cycle ${state.cycle}`,
        );
    }
    const active = await readActiveValidationOwnerIds(tx, task.id);
    if (active.plan) {
      await cancelRound(
        tx,
        {
          roundId: active.plan,
          reason,
          commandId: `${input.dedupeKey}:cancel:${active.plan}`,
        },
        enclosedValidationEntityPublication(sources),
      );
    }
  }
  const coordinatorIdentity = await getCoordinatorAgentForTask(tx, task.id);
  const result = await runTaskOwnerLifecycleMutation<
    {
      plan: typeof plans.$inferSelect | null;
      coordinator: typeof agents.$inferSelect | undefined;
      validationCancellation: LockedValidationCancellation | null;
      resultReview: Awaited<ReturnType<typeof lockResultForReplanning>> | null;
    },
    {
      eventId: string;
      transcriptEvent: typeof events.$inferSelect | null;
    },
    Extract<
      TaskLifecycleEventPayload,
      { type: "TaskReplanningRequested" | "TaskFollowupPlanningRequested" }
    >
  >(tx, {
    taskId: task.id,
    commandId: input.commandId,
    dedupeKey: input.dedupeKey,
    source: requester.kind === "user" ? "user" : "agent",
    payload: (state) => {
      if (input.planId === null && reopenedEventId === null)
        throw new Error("Follow-up owner missing");
      const requesterFields =
        requester.kind === "user"
          ? { userId: requester.userId, instructions: requester.instructions }
          : {
              parentRequest: {
                parentTaskId: requester.parentTaskId,
                agentId: requester.agentId,
                questionTodoId: requester.questionTodoId,
              },
            };
      return input.planId !== null
        ? {
            type: "TaskReplanningRequested" as const,
            cycle: state.cycle,
            planId: input.planId,
            ...requesterFields,
          }
        : {
            type: "TaskFollowupPlanningRequested" as const,
            cycle: state.cycle,
            reopenedEventId: reopenedEventId ?? "",
            ...requesterFields,
          };
    },
    exactAgentIds: coordinatorIdentity ? [coordinatorIdentity.id] : [],
    lockOwners: async (ownerTx, context) => {
      if (context.state.phase !== "execute" && context.state.phase !== "assess")
        throw changed(`the task is in ${context.state.phase}; replanning needs execute or assess`);
      if (context.state.currentPlanId !== input.planId)
        throw changed(
          `the current plan is ${context.state.currentPlanId ?? "none"}, not ${input.planId ?? "none"}`,
        );
      if (input.planId === null) {
        if (context.state.cycle !== input.expectedCycle)
          throw changed(
            `the task is in cycle ${context.state.cycle}, you requested cycle ${input.expectedCycle ?? "none"}`,
          );
        if (
          (await readFollowupCycleOwner(ownerTx, task.id, context.state.cycle))?.reopenedEventId !==
          reopenedEventId
        )
          throw changed(`follow-up cycle ${context.state.cycle} was reopened again`);
      }
      const [plan] =
        input.planId === null
          ? []
          : await ownerTx
              .select()
              .from(plans)
              .where(
                and(
                  eq(plans.taskId, task.id),
                  eq(plans.id, input.planId),
                  eq(plans.isCurrent, true),
                ),
              )
              .for("update")
              .limit(1);
      if (input.planId !== null && !plan)
        throw input.conflict(`Plan ${input.planId} is no longer the current Plan`);
      const coordinator = coordinatorIdentity
        ? (
            await ownerTx
              .select()
              .from(agents)
              .where(eq(agents.id, coordinatorIdentity.id))
              .limit(1)
          )[0]
        : undefined;
      const validationCancellation =
        input.cancellationRequest && input.cancellationPrelock
          ? await discoverAndLockValidationCancellation(
              ownerTx,
              input.cancellationRequest,
              input.cancellationPrelock,
            )
          : null;
      const snapshot = await readLifecycleOwnerIds(ownerTx, task.id, context.state.cycle);
      const resultReview =
        snapshot.currentResultId && snapshot.currentResultAttemptId
          ? await lockResultForReplanning(ownerTx, {
              taskId: task.id,
              resultId: snapshot.currentResultId,
              attemptId: snapshot.currentResultAttemptId,
              cycle: context.state.cycle,
              actor:
                requester.kind === "user"
                  ? { kind: "user", id: requester.userId }
                  : { kind: "agent", id: requester.agentId },
              commandId: `${input.dedupeKey}:result`,
              feedback: requester.kind === "user" ? requester.instructions : requester.question,
            })
          : null;
      return {
        snapshot,
        locked: { plan: plan ?? null, coordinator, validationCancellation, resultReview },
      };
    },
    onApplied: async (ownerTx, event, context) => {
      const { coordinator, plan, validationCancellation } = context.locked;
      if (validationCancellation) {
        await applyLockedValidationCancellation(ownerTx, validationCancellation);
        validationOwnerTaskIds = validationCancellation.validatorAgents.map(
          (agent) => agent.taskId,
        );
      }
      const questions = await buildPendingUserQuestionClosure(
        ownerTx,
        task.id,
        context.state,
        `cancelled: ${reason}`,
        new Date(),
      );
      if (requester.kind === "parent" && questions.todoClosures.length > 0) {
        // The parent's own mirror of a cancelled question closes with it, as an
        // answer would; the parent already holds this child's entry.
        const closed = await ownerTx
          .select({ id: todos.id, linkedTodoId: todos.linkedTodoId })
          .from(todos)
          .where(
            inArray(
              todos.id,
              questions.todoClosures.map((closure) => closure.todoId),
            ),
          );
        for (const question of closed)
          await settleGoalQuestionInput(ownerTx, {
            childTaskId: task.id,
            parentTaskId: requester.parentTaskId,
            questionId: question.id,
            mirrorId: question.linkedTodoId,
          });
      }
      await armQuestionMirrorSettlements(ownerTx, {
        taskId: task.id,
        cycle: context.state.cycle,
        questionIds: questions.todoClosures.map((closure) => closure.todoId),
      });
      if (context.locked.resultReview) {
        await retireLockedResultForReplanning(ownerTx, context.locked.resultReview, event.id);
        sources.add("result_attempts");
        sources.add("result_reviews");
      }
      let auditEvent: typeof events.$inferSelect | null = null;
      if (requester.kind === "user") {
        const { row } = await insertTaskEventRowIfAbsent(ownerTx, {
          taskId: task.id,
          agentId: null,
          dedupeKey: `${input.dedupeKey}:audit`,
          eventType: plan ? "UserRejectPlan" : "SystemInput",
          // The transcript renders only system-sourced SystemInputs; the
          // sender's userId still credits the person.
          source: plan ? "user" : "system",
          payload: plan
            ? {
                type: "UserRejectPlan",
                userId: requester.userId,
                planId: plan.id,
                feedbackPreview: "Returned to planning",
                feedback: requester.instructions,
              }
            : buildSystemInputPayload({
                kind: "replanning_notice",
                sender: { userId: requester.userId },
                text: `Return to planning for this follow-up.\n\n${requester.instructions}`,
              }),
        });
        if (!row) throw new Error("Replanning audit insert returned no row");
        auditEvent = row;
        await recordHumanTaskAction(ownerTx, {
          taskId: task.id,
          userId: requester.userId,
          mentionSource: { markdown: [requester.instructions] },
        });
        if (requester.mentionRoute)
          await admitAndArmTextMentions(ownerTx, {
            taskId: task.id,
            cycle: context.state.cycle,
            eventId: event.id,
            commandId: input.commandId,
            userId: requester.userId,
            route: requester.mentionRoute,
            surface: "replanning",
            validation: "join_only",
          });
      }
      const mutations: TaskOwnerMutation[] = [...questions.mutations];
      if (context.state.assessMode === "dormant")
        mutations.push({
          ownerKind: "task",
          ownerId: null,
          expected: {
            dormantReleasedAt: context.task.dormantReleasedAt,
            dormancyStartedAt: context.task.dormancyStartedAt,
            dormancyBlockedReason: context.task.dormancyBlockedReason,
          },
          changes: {
            dormantReleasedAt: null,
            dormancyStartedAt: null,
            dormancyBlockedReason: null,
          },
        });
      if (plan)
        mutations.push({
          ownerKind: "plan",
          ownerId: plan.id,
          expected: { approvalStatus: plan.approvalStatus, updatedAt: plan.updatedAt },
          changes: { approvalStatus: "rejected", updatedAt: new Date() },
        });
      if (
        context.state.assessMode === "dormant" &&
        coordinator?.stopReason === DORMANCY_PARK_STOP_REASON
      ) {
        mutations.push({
          ownerKind: "agent",
          ownerId: coordinator.id,
          expected: {
            intentionalStopAt: coordinator.intentionalStopAt,
            stopReason: coordinator.stopReason,
          },
          changes: { intentionalStopAt: null, stopReason: null },
        });
      }
      // Close only coordinator tracking steps; worker work and assignments retain ownership.
      const trackingTodos = coordinator
        ? await ownerTx
            .select({ id: todos.id })
            .from(todos)
            .where(
              and(
                eq(todos.taskId, task.id),
                eq(todos.completed, false),
                eq(todos.kind, "todo"),
                eq(todos.targetType, "agent"),
                eq(todos.targetAgentId, coordinator.id),
              ),
            )
            .for("update")
        : [];
      const now = new Date();
      for (const todo of trackingTodos)
        mutations.push({
          ownerKind: "todo",
          ownerId: todo.id,
          expected: { completed: false },
          changes: { completed: true, completedAt: now, resolution: `cancelled: ${reason}` },
        });
      if (coordinator) {
        // Steering resets the loop budget, not unrelated runtime errors.
        mutations.push({
          ownerKind: "agent",
          ownerId: coordinator.id,
          expected: { systemInputCount: coordinator.systemInputCount },
          changes: { systemInputCount: 0 },
        });
        const [supersededApproval] = !plan
          ? []
          : await ownerTx
              .select({
                id: pendingAgentInputs.id,
                deliveryAttemptId: pendingAgentInputs.deliveryAttemptId,
                sentSpawnIncarnationId: pendingAgentInputs.sentSpawnIncarnationId,
              })
              .from(pendingAgentInputs)
              .where(
                and(
                  eq(pendingAgentInputs.taskId, task.id),
                  eq(pendingAgentInputs.targetAgentId, coordinator.id),
                  eq(pendingAgentInputs.notificationId, `plan-approval:${plan.id}`),
                  eq(pendingAgentInputs.refId, plan.id),
                ),
              )
              .for("update")
              .limit(1);
        if (supersededApproval) {
          await terminallyRemovePendingInput(ownerTx, {
            identity: pendingInputTerminalRemovalIdentity(supersededApproval),
            reason: "dropped",
            cause: "refused",
          });
        }
      }
      await applyTaskOwnerMutations(ownerTx, context.task, mutations);
      const cancelledTodos = trackingTodos;
      let transcriptEvent = auditEvent;
      if (coordinator) {
        const notificationId = `replanning:${event.id}`;
        if (requester.kind === "user") {
          if (!auditEvent) throw new Error("Replanning audit row missing");
          const payload = formatReplanningRequest(
            requester.instructions,
            cancelledTodos.length,
            questions.todoClosures.length,
            plan === null,
          );
          const coveredAttachmentNotices = await reserveHumanTextAttachmentNoticesInTransaction(
            ownerTx,
            input.attachments,
            { targetAgentId: coordinator.id, text: payload },
          );
          const inserted = await insertPendingAgentInput(
            ownerTx,
            {
              id: notificationId,
              taskId: task.id,
              targetAgentId: coordinator.id,
              payload,
              kind: "replanning_notice",
              refId: plan?.id ?? task.id,
              triggeringEventId: auditEvent.id,
              notificationId,
              coveredAttachmentNotices,
            },
            { coveredByEventId: auditEvent.id },
          );
          if (!inserted.row) throw new Error("replanning input insert returned no row");
        } else {
          // The notice is its own transcript row: one verbose lifecycle row
          // naming the parent and its question.
          const inserted = await insertPendingAgentInput(
            ownerTx,
            {
              id: notificationId,
              taskId: task.id,
              targetAgentId: coordinator.id,
              payload: formatParentReplanningRequest(
                requester.parentRef,
                requester.questionSeq,
                cancelledTodos.length,
                questions.todoClosures.length,
                plan === null,
              ),
              kind: "replanning_notice",
              refId: plan?.id ?? task.id,
              triggeringEventId: null,
              notificationId,
            },
            { emit: { kind: "replanning_notice", sender: { wire: PARENT_PEER_LABEL } } },
          );
          if (!inserted.row) throw new Error("replanning input insert returned no row");
          transcriptEvent = inserted.event ?? null;
        }
      } else if (requester.kind === "user") {
        await reserveHumanTextAttachmentNoticesInTransaction(ownerTx, input.attachments);
      }
      return {
        value: { eventId: event.id, transcriptEvent },
        compatibilityPatch: {
          ...questions.patch,
          deliverableReviewOwner: null,
          attention: context.state.attention.filter(
            (item) => item !== "user_question" && item !== "deliverable_review",
          ),
        },
        effects: coordinator
          ? [
              {
                kind: "agent_spawn_request" as const,
                target: agentSpawnRepairTarget({
                  agentId: coordinator.id,
                  executionGeneration: coordinator.executionGeneration,
                }),
                payload: {
                  restartBudget: "manual_reset" as const,
                  purpose: "pending_input" as const,
                },
              },
            ]
          : [],
      };
    },
  });
  return {
    eventId: result.replayed ? result.event.id : result.value.eventId,
    replayed: result.replayed,
    coordinator: coordinatorIdentity,
    transcriptEvent: result.replayed ? null : result.value.transcriptEvent,
    validationOwnerTaskIds,
  };
}

/** The task lock serializes the user action with Plan release and runtime mutations. */
export async function requestTaskReplanning(db: AppDb, input: ReplanningRequest) {
  replanningInstructionsSchema.parse(input.instructions);
  const requester: ReplanningRequester = {
    kind: "user",
    userId: input.userId,
    instructions: input.instructions,
    ...(input.mentionRoute ? { mentionRoute: input.mentionRoute } : {}),
  };
  let validationOwnerTaskIds: string[] = [];
  // Assigned per transaction attempt: only the committed one publishes.
  let attachments = emptyHumanTextAttachments();
  const boundary = productionTaskEntityMutationBoundary(db);
  const settlement = await withReviewExitPrelockRetry(db, () =>
    boundary.settleForPublication(
      withNotificationPublicationTransaction(db, async (rawTx) => {
        validationOwnerTaskIds = [];
        const cancellationRequest = await readCurrentResultValidationCancellationRequest(rawTx, {
          taskId: input.taskId,
          reason: USER_REPLANNING_REASON,
          replanning: true,
        });
        const hints = cancellationRequest
          ? {
              request: cancellationRequest,
              owners: await readValidationCancellationOwnerHints(rawTx, cancellationRequest),
            }
          : undefined;
        const roundOwners = await readCancelRoundOwnerTaskIds(rawTx, input.taskId);
        const [recordedHint] = await rawTx
          .select({ id: events.id })
          .from(events)
          .where(
            and(
              eq(events.taskId, input.taskId),
              eq(events.dedupeKey, `task-replanning:${input.commandId}`),
            ),
          )
          .limit(1);
        try {
          if (!recordedHint)
            await prepareHumanTextReferencesInTransaction(
              rawTx,
              {
                userId: input.userId,
                taskId: input.taskId,
                markdown: input.instructions,
              },
              {
                extraTaskIds: [
                  input.taskId,
                  ...roundOwners,
                  ...(hints?.owners.prefixTaskIds ?? []),
                ],
              },
            );
        } catch (error) {
          if (
            error instanceof Error &&
            isMcpToolError(error) &&
            error.message === "attachment task not found"
          ) {
            throw new TRPCError({ code: "NOT_FOUND", message: "Project not found" });
          }
          throw error;
        }
        attachments = emptyHumanTextAttachments();
        const currentRoundOwners = await readCancelRoundOwnerTaskIds(rawTx, input.taskId);
        if (currentRoundOwners.some((id) => !roundOwners.includes(id)))
          throw new ValidationCancellationConflictError(
            "Validation owner set grew during replanning",
          );
        await lockCancelRoundOwnerTasks(rawTx, roundOwners);
        const cancellationPrelock = cancellationRequest
          ? await prelockValidationCancellationOwners(rawTx, cancellationRequest, { hints })
          : null;
        return boundary.mutateInTransaction(rawTx, input.taskId, async (tx) => {
          attachments = emptyHumanTextAttachments();
          const sources = new Set<TaskEntityDependencySource>(REPLANNING_SOURCES);
          const [task] = await tx
            .select()
            .from(tasks)
            .where(and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)))
            .for(TASK_ROW_LOCK)
            .limit(1);
          if (!task) throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
          const [membership] = await tx
            .select({ id: members.id })
            .from(members)
            .innerJoin(projects, eq(projects.accountId, members.organizationId))
            .where(
              and(
                eq(projects.id, input.projectId),
                eq(members.userId, input.userId),
                projectAccessSql(projects.id),
              ),
            )
            .limit(1);
          if (!membership) throw new TRPCError({ code: "NOT_FOUND", message: "Project not found" });
          if (startsPlanless(task)) {
            throw new TRPCError({
              code: "CONFLICT",
              message:
                "This task cannot return to planning: its workflow starts directly, without a planning phase",
            });
          }
          const dedupeKey = `task-replanning:${input.commandId}`;
          const [recorded] = await tx
            .select()
            .from(events)
            .where(and(eq(events.taskId, task.id), eq(events.dedupeKey, dedupeKey)))
            .limit(1);
          if (recorded) {
            const payload = recorded.payload;
            if (
              (payload.type !== "TaskReplanningRequested" &&
                payload.type !== "TaskFollowupPlanningRequested") ||
              recorded.source !== "user" ||
              (payload.type === "TaskReplanningRequested"
                ? payload.planId !== input.planId
                : input.planId !== null || payload.cycle !== input.expectedCycle) ||
              payload.userId !== input.userId ||
              payload.instructions !== input.instructions
            ) {
              const recordedTarget =
                payload.type === "TaskReplanningRequested"
                  ? `plan ${payload.planId}`
                  : payload.type === "TaskFollowupPlanningRequested"
                    ? `follow-up cycle ${payload.cycle}`
                    : null;
              throw new TRPCError({
                code: "CONFLICT",
                message: `Command ${input.commandId} was already used for ${recorded.eventType}${recordedTarget ? ` on ${recordedTarget}` : ""} with different replanning instructions`,
              });
            }
            return {
              value: {
                eventId: recorded.id,
                coordinator: await getCoordinatorAgentForTask(tx, task.id),
                replayed: true,
                auditEvent:
                  (
                    await tx
                      .select()
                      .from(events)
                      .where(
                        and(eq(events.taskId, task.id), eq(events.dedupeKey, `${dedupeKey}:audit`)),
                      )
                      .limit(1)
                  )[0] ?? null,
              },
              sources: [],
            };
          }
          await recheckReplanningRound(tx, input.taskId, requester, cancellationRequest);
          attachments = await attachHumanTextReferencesInTransaction(
            tx,
            {
              userId: input.userId,
              taskId: input.taskId,
              markdown: input.instructions,
            },
            { deferNotices: true },
          );
          const replanned = await applyReplanningInTransaction(tx, {
            task,
            requester,
            planId: input.planId,
            ...(input.expectedCycle === undefined ? {} : { expectedCycle: input.expectedCycle }),
            commandId: input.commandId,
            dedupeKey,
            cancellationRequest,
            cancellationPrelock,
            attachments,
            sources,
            conflict: (message) => new TRPCError({ code: "CONFLICT", message }),
          });
          validationOwnerTaskIds = replanned.validationOwnerTaskIds;
          return {
            value: {
              eventId: replanned.eventId,
              coordinator: replanned.coordinator,
              replayed: replanned.replayed,
              auditEvent: replanned.transcriptEvent,
            },
            sources,
          };
        });
      }),
      [input.taskId],
    ),
  );
  const accepted = settlement.value;
  await publishCommittedTaskMutation(db, {
    taskId: input.taskId,
    projectId: input.projectId,
    signals: [{ tag: "taskChanged" }, { tag: "planChanged" }, { tag: "todoChanged" }],
    settlement,
  });
  await publishValidationCancellationOwnerTasks(db, validationOwnerTaskIds, [input.taskId]);
  await publishHumanTextAttachments(db, attachments);
  if (accepted.auditEvent) await publishInsertedTaskEvent(db, accepted.auditEvent);
  if (accepted.coordinator)
    await requestPendingInputDrain(db, accepted.coordinator.id, { kind: "dispatch" });
  return { ok: true as const, eventId: accepted.eventId };
}

/** Validation owners a parent's replanning of its direct child will lock, read without locks. */
export interface ChildReplanningOwners {
  childTaskId: string;
  cancellationRequest: ValidationCancellationRequest | null;
  hints: ReadValidationCancellationOwnerHints | undefined;
  roundOwnerTaskIds: string[];
  /** Owner tasks other than the child, for the caller's ordered task batch. */
  ownerTaskIds: string[];
}

export async function discoverChildReplanningOwners(
  tx: Tx,
  childTaskId: string,
): Promise<ChildReplanningOwners> {
  const cancellationRequest = await readCurrentResultValidationCancellationRequest(tx, {
    taskId: childTaskId,
    reason: PARENT_REPLANNING_REASON,
    replanning: true,
  });
  const hints = cancellationRequest
    ? {
        request: cancellationRequest,
        owners: await readValidationCancellationOwnerHints(tx, cancellationRequest),
      }
    : undefined;
  const roundOwnerTaskIds = await readCancelRoundOwnerTaskIds(tx, childTaskId);
  return {
    childTaskId,
    cancellationRequest,
    hints,
    roundOwnerTaskIds,
    ownerTaskIds: [...new Set([...roundOwnerTaskIds, ...(hints?.owners.prefixTaskIds ?? [])])]
      .filter((id) => id !== childTaskId)
      .sort(),
  };
}

export interface LockedChildReplanningOwners {
  discovered: ChildReplanningOwners;
  cancellationPrelock: ValidationCancellationPrelock | null;
}

/**
 * Lock the discovered owners after the parent prefix, in the order every
 * validator writer uses. A grown owner set retries the whole transaction.
 */
export async function lockChildReplanningOwners(
  tx: Tx,
  discovered: ChildReplanningOwners,
): Promise<LockedChildReplanningOwners> {
  const current = await readCancelRoundOwnerTaskIds(tx, discovered.childTaskId);
  if (current.some((id) => !discovered.roundOwnerTaskIds.includes(id)))
    throw new ValidationCancellationConflictError("Validation owner set grew during replanning");
  await lockCancelRoundOwnerTasks(tx, discovered.roundOwnerTaskIds);
  const cancellationPrelock = discovered.cancellationRequest
    ? await prelockValidationCancellationOwners(tx, discovered.cancellationRequest, {
        ...(discovered.hints ? { hints: discovered.hints } : {}),
      })
    : null;
  return { discovered, cancellationPrelock };
}

/**
 * `ask_child(return_to_planning)`: the parent coordinator returns its direct
 * child to planning inside the ask_child transaction, which already holds the
 * parent prefix, the validation owners and the child's task row. The exact
 * Plan or follow-up owner comes from the locked child's relational owners.
 */
export async function replanChildForParentInTransaction(
  tx: Tx,
  input: {
    child: typeof tasks.$inferSelect;
    requester: Extract<ReplanningRequester, { kind: "parent" }>;
    locked: LockedChildReplanningOwners;
    sources: Set<TaskEntityDependencySource>;
  },
): Promise<{
  eventId: string;
  noticeEvent: typeof events.$inferSelect | null;
  validationOwnerTaskIds: string[];
}> {
  const { child, locked } = input;
  if (locked.discovered.childTaskId !== child.id)
    throw new Error("Replanning owners belong to another child");
  if (startsPlanless(child)) throw new McpToolError(ASK_CHILD_REPLAN_PLANLESS_REFUSAL);
  const state = await readTaskLifecycleState(tx, child.id);
  if (!state || (state.phase !== "execute" && state.phase !== "assess"))
    throw new McpToolError(formatAskChildReplanPhaseRefusal(state?.phase ?? "unknown"));
  const owners = await readLifecycleOwnerIds(tx, child.id, state.cycle);
  const followup =
    owners.currentPlanId === null ? await readFollowupCycleOwner(tx, child.id, state.cycle) : null;
  if (owners.currentPlanId === null && !followup)
    throw new McpToolError(ASK_CHILD_REPLAN_NO_PLAN_REFUSAL);
  await recheckReplanningRound(
    tx,
    child.id,
    input.requester,
    locked.discovered.cancellationRequest,
  );
  const dedupeKey = `ask-child-replanning:${input.requester.questionTodoId}`;
  const replanned = await applyReplanningInTransaction(tx, {
    task: child,
    requester: input.requester,
    planId: owners.currentPlanId,
    ...(owners.currentPlanId === null ? { expectedCycle: state.cycle } : {}),
    commandId: dedupeKey,
    dedupeKey,
    cancellationRequest: locked.discovered.cancellationRequest,
    cancellationPrelock: locked.cancellationPrelock,
    attachments: emptyHumanTextAttachments(),
    sources: input.sources,
    conflict: (message) => new McpToolError(message),
  });
  return {
    eventId: replanned.eventId,
    noticeEvent: replanned.transcriptEvent,
    validationOwnerTaskIds: replanned.validationOwnerTaskIds,
  };
}
