import { recordHumanTaskAction } from "@/server/engine/task-participants";
import { readTaskLifecycleState } from "@/server/engine/task-lifecycle-state";
import { withReviewExitPrelockRetry } from "@/server/engine/review";
import { buildPendingUserQuestionClosure } from "@/server/engine/plan-owner-closures";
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
import { and, eq } from "drizzle-orm";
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
import { formatReplanningRequest } from "@/server/engine/messages/replanning";
import { insertPendingAgentInput } from "@/server/engine/pending-input-insert";
import {
  pendingInputTerminalRemovalIdentity,
  terminallyRemovePendingInput,
} from "@/server/engine/pending-input-outbox";
import {
  attachHumanTextReferencesInTransaction,
  prepareHumanTextReferencesInTransaction,
  emptyHumanTextAttachments,
  publishHumanTextAttachments,
  reserveHumanTextAttachmentNoticesInTransaction,
} from "@/server/engine/human-text-attachments";

const REPLANNING_TODO_CANCEL_REASON = "The user requested a replacement Plan.";

function executingPlanChanged(detail: string): TRPCError {
  return new TRPCError({
    code: "CONFLICT",
    message: `The executing Plan changed: ${detail}. Refresh and retry.`,
  });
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

/** The task lock serializes the user action with Plan release and runtime mutations. */
export async function requestTaskReplanning(db: AppDb, input: ReplanningRequest) {
  replanningInstructionsSchema.parse(input.instructions);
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
          reason: "The user requested a replacement Plan.",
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
          const sources = new Set<TaskEntityDependencySource>([
            "reducer",
            "plans",
            "agents",
            "validations",
            "todos",
            "task_effects",
          ]);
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
          // Round admission shares the task lock. A changed witness requires a fresh
          // transaction so validator owner tasks still lock before this task.
          const currentCancellationRequest = await readCurrentResultValidationCancellationRequest(
            tx,
            {
              taskId: input.taskId,
              reason: "The user requested a replacement Plan.",
              replanning: true,
            },
          );
          if (
            (currentCancellationRequest?.roundId ?? null) !== (cancellationRequest?.roundId ?? null)
          ) {
            throw new ValidationCancellationConflictError(
              "Result validation round changed during replanning",
            );
          }
          attachments = await attachHumanTextReferencesInTransaction(
            tx,
            {
              userId: input.userId,
              taskId: input.taskId,
              markdown: input.instructions,
            },
            { deferNotices: true },
          );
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
                      and(
                        eq(plans.taskId, task.id),
                        eq(plans.id, input.planId),
                        eq(plans.isCurrent, true),
                      ),
                    )
                    .limit(1);

            const state = await readTaskLifecycleState(tx, task.id);
            const owners = state ? await readLifecycleOwnerIds(tx, task.id, state.cycle) : null;
            const followup =
              state && input.planId === null
                ? await readFollowupCycleOwner(tx, task.id, state.cycle)
                : null;
            reopenedEventId = followup?.reopenedEventId ?? null;
            if (!state) throw executingPlanChanged("the task has no lifecycle state");
            if (state.phase !== "execute" && state.phase !== "assess")
              throw executingPlanChanged(
                `the task is in ${state.phase}; replanning needs execute or assess`,
              );
            if (input.planId === null) {
              if (input.expectedCycle !== state.cycle)
                throw executingPlanChanged(
                  `the task is in cycle ${state.cycle}, you requested cycle ${input.expectedCycle ?? "none"}`,
                );
              if (!followup)
                throw executingPlanChanged(`cycle ${state.cycle} is not a reopened follow-up`);
              if (owners?.currentPlanId !== null)
                throw executingPlanChanged(
                  `cycle ${state.cycle} already has plan ${owners?.currentPlanId ?? "unknown"}`,
                );
            } else {
              if (!plan) throw executingPlanChanged(`plan ${input.planId} is no longer current`);
              if (plan.cycle !== state.cycle)
                throw executingPlanChanged(
                  `plan ${input.planId} belongs to cycle ${plan.cycle}; the task is in cycle ${state.cycle}`,
                );
            }
            const active = await readActiveValidationOwnerIds(tx, task.id);
            if (active.plan) {
              await cancelRound(
                tx,
                {
                  roundId: active.plan,
                  reason: "The user requested a replacement Plan.",
                  commandId: `${dedupeKey}:cancel:${active.plan}`,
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
              auditEvent: typeof events.$inferSelect;
            },
            Extract<
              TaskLifecycleEventPayload,
              { type: "TaskReplanningRequested" | "TaskFollowupPlanningRequested" }
            >
          >(tx, {
            taskId: task.id,
            commandId: input.commandId,
            dedupeKey,
            source: "user",
            payload: (state) => {
              if (input.planId === null && reopenedEventId === null)
                throw new Error("Follow-up owner missing");
              return input.planId !== null
                ? {
                    type: "TaskReplanningRequested" as const,
                    cycle: state.cycle,
                    planId: input.planId,
                    userId: input.userId,
                    instructions: input.instructions,
                  }
                : {
                    type: "TaskFollowupPlanningRequested" as const,
                    cycle: state.cycle,
                    reopenedEventId: reopenedEventId ?? "",
                    userId: input.userId,
                    instructions: input.instructions,
                  };
            },
            exactAgentIds: coordinatorIdentity ? [coordinatorIdentity.id] : [],
            lockOwners: async (ownerTx, context) => {
              if (context.state.phase !== "execute" && context.state.phase !== "assess")
                throw executingPlanChanged(
                  `the task is in ${context.state.phase}; replanning needs execute or assess`,
                );
              if (context.state.currentPlanId !== input.planId)
                throw executingPlanChanged(
                  `the current plan is ${context.state.currentPlanId ?? "none"}, not ${input.planId ?? "none"}`,
                );
              if (input.planId === null) {
                if (context.state.cycle !== input.expectedCycle)
                  throw executingPlanChanged(
                    `the task is in cycle ${context.state.cycle}, you requested cycle ${input.expectedCycle ?? "none"}`,
                  );
                if (
                  (await readFollowupCycleOwner(ownerTx, task.id, context.state.cycle))
                    ?.reopenedEventId !== reopenedEventId
                )
                  throw executingPlanChanged(
                    `follow-up cycle ${context.state.cycle} was reopened again`,
                  );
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
                throw new TRPCError({
                  code: "CONFLICT",
                  message: `Plan ${input.planId} is no longer the current Plan`,
                });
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
                cancellationRequest && cancellationPrelock
                  ? await discoverAndLockValidationCancellation(
                      ownerTx,
                      cancellationRequest,
                      cancellationPrelock,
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
                      userId: input.userId,
                      commandId: `${dedupeKey}:result`,
                      feedback: input.instructions,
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
                `cancelled: ${REPLANNING_TODO_CANCEL_REASON}`,
                new Date(),
              );
              if (context.locked.resultReview) {
                await retireLockedResultForReplanning(
                  ownerTx,
                  context.locked.resultReview,
                  event.id,
                );
                sources.add("result_attempts");
                sources.add("result_reviews");
              }
              if (context.state.assessMode === "dormant") {
                await ownerTx
                  .update(tasks)
                  .set({
                    dormantReleasedAt: null,
                    dormancyStartedAt: null,
                    dormancyBlockedReason: null,
                    updatedAt: new Date(),
                  })
                  .where(eq(tasks.id, task.id));
              }
              const { row: auditEvent } = await insertTaskEventRowIfAbsent(ownerTx, {
                taskId: task.id,
                agentId: null,
                dedupeKey: `${dedupeKey}:audit`,
                eventType: plan ? "UserRejectPlan" : "SystemInput",
                // The transcript renders only system-sourced SystemInputs; the
                // sender's userId still credits the person.
                source: plan ? "user" : "system",
                payload: plan
                  ? {
                      type: "UserRejectPlan",
                      userId: input.userId,
                      planId: plan.id,
                      feedbackPreview: "Returned to planning",
                      feedback: input.instructions,
                    }
                  : buildSystemInputPayload({
                      kind: "replanning_notice",
                      sender: { userId: input.userId },
                      text: `Return to planning for this follow-up.\n\n${input.instructions}`,
                    }),
              });
              if (!auditEvent) throw new Error("Replanning audit insert returned no row");
              await recordHumanTaskAction(ownerTx, {
                taskId: task.id,
                userId: input.userId,
                mentionSource: { markdown: [input.instructions] },
              });
              if (input.mentionRoute)
                await admitAndArmTextMentions(ownerTx, {
                  taskId: task.id,
                  cycle: context.state.cycle,
                  eventId: event.id,
                  commandId: input.commandId,
                  userId: input.userId,
                  route: input.mentionRoute,
                  surface: "replanning",
                  validation: "join_only",
                });
              const mutations: TaskOwnerMutation[] = [...questions.mutations];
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
              if (coordinator) {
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
                // User steering resets the loop budget, not unrelated runtime errors.
                await ownerTx
                  .update(agents)
                  .set({ systemInputCount: 0 })
                  .where(eq(agents.id, coordinator.id));
              }
              await applyTaskOwnerMutations(ownerTx, context.task, mutations);
              if (coordinator) {
                // Close only coordinator tracking steps; worker work and assignments retain ownership.
                const cancelledTodos = await ownerTx
                  .update(todos)
                  .set({
                    completed: true,
                    completedAt: new Date(),
                    resolution: `cancelled: ${REPLANNING_TODO_CANCEL_REASON}`,
                  })
                  .where(
                    and(
                      eq(todos.taskId, task.id),
                      eq(todos.completed, false),
                      eq(todos.kind, "todo"),
                      eq(todos.targetType, "agent"),
                      eq(todos.targetAgentId, coordinator.id),
                    ),
                  )
                  .returning({ id: todos.id });
                const notificationId = `replanning:${event.id}`;
                const payload = formatReplanningRequest(
                  input.instructions,
                  cancelledTodos.length,
                  questions.todoClosures.length,
                  plan === null,
                );
                const coveredAttachmentNotices =
                  await reserveHumanTextAttachmentNoticesInTransaction(ownerTx, attachments, {
                    targetAgentId: coordinator.id,
                    text: payload,
                  });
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
                await reserveHumanTextAttachmentNoticesInTransaction(ownerTx, attachments);
              }
              return {
                value: { eventId: event.id, auditEvent },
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
            value: {
              eventId: result.replayed ? result.event.id : result.value.eventId,
              coordinator: coordinatorIdentity,
              replayed: result.replayed,
              auditEvent: result.replayed ? null : result.value.auditEvent,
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
