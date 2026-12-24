import {
  isAgentDataRemovalPendingError,
  requestAgentDataRemoval,
  type RemovalRequest,
} from "./agent-data-removal";
import { clearResourceUsageOnProcessChange } from "@/server/db/agent-process-resource";
import { dispatchValidatorRestartLoss } from "./manual-agent-replacement";
import {
  applyParentAgentTaskRefsInTransaction,
  validateParentAgentTaskRefsInTransaction,
  publishParentAgentDocumentGrants,
  type ParentAgentDocumentGrants,
  type PreparedParentAgentTaskRefs,
} from "@/server/engine/parent-agent-document-refs";
import { isSpawnFailureFence } from "@/lib/agent-error-kind";
import { childAdmissionMarker } from "./handoff-event";
import { taskChildRouting, loadChildRouting } from "@/server/engine/child-routing";
import { lockMcpPauseTaskOwners, withMcpPauseScopeRetry } from "@/server/mcp/pause-authority";
import { readTaskExecutionPaused } from "@/server/task-state/pause-policy";
import { requestRuntimeSlotWake } from "@/server/task-state/runtime-slot-wake";
import {
  armForkBatch,
  readForkBatch,
  writeForkBatch,
  reserveForkBatchSource,
  forkBatchMembers,
  type ForkBatchContinuation,
} from "./fork-batch";
import { declareTaskEntitySources } from "@/server/task-state/entity-source-declarations";
import type { EffectHandlerResult } from "@/server/task-state/effects/routing";
import { recordHumanTaskAction } from "@/server/engine/task-participants";
import { admitAndArmTextMentions, type TextMentionRoute } from "@/server/engine/chat-mentions";
import { isRevivableStoppedAgent } from "./todo-target-revival";
import { forkSourceOwnerValid, type ForkSourceOwner } from "./fork-source-owner";
import { planGateDecision } from "@/server/engine/auto-validation";
import { regionCommentLines } from "@/lib/region-comment-lines";
import { COORDINATOR_WIRE_NAME } from "@/lib/task-status-agent";
import { roleAgentWireName, roleSlug } from "@/server/ids/wire";
import {
  PLAN_VALIDATION_INSTRUCTION,
  PLAN_APPROVED,
  USER_QUESTION_SUPERSEDED_BY_PLAN_APPROVAL,
  USER_QUESTION_SUPERSEDED_BY_PLAN_REJECTION,
  USER_QUESTION_SUPERSEDED_BY_SUBMIT_PLAN,
  FORK_FAILURE_REASONS,
  formatAssignmentLine,
  formatForkAssignment,
  formatForkFailureNotice,
  formatForkSourceAssignmentError,
  formatForkTargetErrors,
} from "@/server/engine/messages";
import { goalPlanReviewIntent, dispatchGoalPlanReview } from "@/server/engine/goal-plan-review";
import { authorityForRuntime } from "@/server/runtime/connection";
import { withDeferredSpawnDispatch as spawnRepairWithDeferredSpawnDispatch } from "./spawn-repair";
import { requestPendingInputDrain as deliveryRequestPendingInputDrain } from "./delivery";
import {
  publishInsertedTaskEvent as eventsPublishInsertedTaskEvent,
  insertTaskEventRowIfAbsent,
} from "./events";
import type { LockedLifecycleTaskPrefix } from "@/server/lifecycle/owner-locks";
import { withReadConnection } from "@/server/db/read-connection";
import { endedSpawnReservationValues } from "@/server/engine/spawn-reservation";
import { reportPublicFailure } from "@/server/public-error";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { createExactPlanApprovalInput } from "@/server/task-state/plan-approval-owners";
import { effectRetryReset } from "@/server/task-state/effects/retry-state";
import { browserCommandMetadata } from "@/server/task-state/browser-command-context";
import { withSchedulerAdmission, type SchedulerAdmissionHooks } from "@/server/scheduler/admission";
import { dispatchDreamWakeAfterCommit, type DreamWakeDemand } from "./dream-wake";
import type { TaskEffectRow } from "@/server/task-state/effects/claim";
import { automaticRestartBudget, isReversibleIdleRest, publicAgentState } from "./idle-agent-rest";
import { dbNow } from "@/server/db/sql-clock";
import { enclosedValidationEntityPublication } from "@/server/engine/validation-entity-publication";
import type { TaskEntityDependencySource } from "@/server/task-state/entity-dependencies";
import { prelockSubmissionValidators } from "@/server/engine/validator-selection";
import { lockRuntimeCapacity } from "@/server/task-state/runtime-capacity";
import { lockExecutingGoal } from "@/server/task-state/goal-execution";
import {
  goalAgentCapRefusal,
  liveGoalAgentIds,
  resolveWorkerAgentConfig,
} from "@/server/engine/goal-validator-instances";
import { and, desc, eq, inArray, max, sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import type { PlanCommentRecord } from "@/server/db/json-types";
import {
  agents,
  forkSpawnAttempts,
  events,
  plans,
  projects,
  projectLinks,
  roles,
  taskStates,
  taskEffects,
  taskPlanCycleClaims,
  tasks,
  validationRounds,
  workflowRoles,
  workflows,
} from "@/server/db/schema";
import { nextTaskPlanRevisionTx } from "@/server/engine/plan-serial";
import { resolveTaskAgentIdFromHandle } from "@/server/engine/agent-handles";
import {
  assertForkConfigAvailable,
  claimForkAgentSpawn,
  dispatchForkAgentSpawn,
  settleForkAgentSpawn,
  type ForkAgentSpawnClaim,
  type ForkAgentSpawnInFlight,
  initiateAgentShutdown,
} from "@/server/engine/lifecycle";
import {
  McpToolError,
  deliverOrQueueToAgent,
  requestPendingInputDrain,
} from "@/server/engine/delivery";
import {
  agentNeedsRetire,
  releaseTodosForRetiredAgent,
  retireAgent,
} from "@/server/engine/agent-retire";
import { isUniqueViolation } from "@/server/db/errors";
import {
  CLEARED_INTENTIONAL_STOP,
  CLEARED_RETRY_MARKER,
  FORK_SETUP_FAILED_STOP_REASON,
  stoppedAtFor,
  runningTimeFor,
} from "@/server/db/lifecycle";
import {
  McpFencePrelockStaleError,
  unfencedMutation,
  type FencedMutation,
} from "@/server/mcp/mutation-authority";
import { isRetryableDbError } from "@/server/db/error";
import { commitOptionalTaskCardMutation } from "@/server/task-state/card-publication";
import type { TaskEntityMutationSettlementProof } from "@/server/task-state/entity-mutation";
import {
  appendAgentCreatedBaseline,
  appendAndProjectAgentLifecycle,
} from "@/server/lifecycle/projector";
import { OwnerContext, lockTaskOwnerRow } from "@/server/task-state/owner-context";
import {
  mcpAssign,
  createAssignmentTodo,
  deliverNewTodoInput,
  assertUnderCompactionCap,
} from "@/server/engine/todo-create";
import {
  productionTaskEntityMutationBoundary,
  entitySourcesForPublication,
  publishCommittedTaskMutation,
  publishCommittedTaskMutationWithoutPreImage,
  publishTaskEntitySources,
  publishesTaskCard,
} from "@/server/engine/user-signals";
import {
  collectNotificationPublicationKeys,
  raiseNotification,
  withNotificationPublicationTransaction,
} from "@/server/notifications/notifications";
import { buildTaskPath } from "@/server/routing/task-url";
import { getCoordinatorAgentForTask } from "@/server/engine/coordinator";
import { resetCounterForUserActionInTransaction } from "@/server/engine/system-input-counter";
import {
  eventToUserSignals,
  insertTaskEventRow,
  publishInsertedTaskEvent,
  publishInsertedTaskEventsInOrder,
} from "@/server/engine/events";
import { insertPendingAgentInput } from "@/server/engine/pending-input-insert";
import { clearTaskAwaitingApproval } from "@/server/engine/plan-approval-cache";
import { SessionSupersededError, type SessionAuthority } from "@/server/runtime/session-authority";
import { collectPostcommitPublication } from "@/server/scheduler/dispatch-collection";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import {
  armOriginKeyEffects,
  preallocateEffectIntents,
  stableTaskEffectOriginKey,
} from "@/server/task-state/effects/arm";
import {
  resolveNewAgentExecutionTarget,
  resolvePreparedNewAgentExecutionTarget,
  resolveStoredAgentExecutionTarget,
} from "@/server/engine/agent-execution-repo";
import {
  readProjectDefaultExecutionRepository,
  readTaskExecutionRepository,
  type TaskExecutionRepository,
} from "@/server/git/task-repository";
import { insertValidationCancelledEvents } from "@/server/engine/validation-cancellation-events";
import {
  buildActiveValidationCancellation,
  applyLockedValidationCancellation,
  lockActiveValidationAgents,
  deleteExactUndeliveredValidationInput,
  armValidatorRecycleStops,
  cancelRound,
  prelockCancelRoundOwnerTasks,
  discoverPlanDecisionValidationCancellation,
  discoverAndLockValidationCancellation,
  prelockValidationCancellationOwners,
  readValidationCancellationOwnerHints,
  type ValidationCancellationRequest,
  openRound,
  ValidationCancellationConflictError,
  type LockedValidationCancellation,
} from "@/server/engine/validation-rounds";
import { publishValidationCancellationOwnerTasks } from "@/server/engine/validation-cancellation-publication";
import { buildPendingUserQuestionClosure } from "@/server/engine/plan-owner-closures";
import { armQuestionMirrorSettlements } from "@/server/engine/question-mirror-settlement";
import { resolveTaskRuntime } from "@/server/engine/runtime-pinning";
import {
  publishAndDispatchArmedSpawns,
  withDeferredSpawnDispatch,
} from "@/server/engine/spawn-repair";
import {
  runAfterCommit,
  withDeferredSpawnScope,
} from "@/server/task-state/effects/deferred-dispatch";
import { describeErrorForLog } from "@/server/logging/console-errors";
import { asError, describeErrorForAgent } from "@/server/tracing";
import { planPassesForTarget } from "@/server/engine/validation";
import {
  assertFindingDecisionsSettled,
  closeCappedUserLineages,
  closeOrdinaryFindingsForBudgetExhaustion,
  settleFindingsOnPlanApproval,
  validationTargetPostCancellationGateState,
  validationTargetGateState,
} from "@/server/engine/findings";
import { validationGateRefusalMessage } from "@/server/engine/browser-validation-gate";
import { taskLifecycleStateFromRow } from "@/server/engine/task-lifecycle-state";
import {
  applyTaskOwnerMutations,
  canonicalOwnerMutationDate,
  type TaskOwnerMutation,
} from "@/server/task-state/owner-mutations";
import type { Tx } from "@/server/task-state/tx";
import type { TaskEffectIntent } from "@/server/task-state/effects/intents";
import { runTaskOwnerLifecycleMutation } from "@/server/engine/validation-lifecycle";
import { agentSpawnRepairTarget } from "@/server/task-state/effects/agent-spawn-identity";
import {
  associateWireframeReferencesInTransaction,
  type WireframeCitationActor,
  validateWireframeReferencesInTransaction,
} from "@/server/engine/wireframe-ref-ingress";
import {
  attachHumanTextReferencesInTransaction,
  prepareHumanTextReferencesInTransaction,
  emptyHumanTextAttachments,
  publishHumanTextAttachments,
  reserveHumanTextAttachmentNoticesInTransaction,
} from "@/server/engine/human-text-attachments";

async function readPlanState(db: AppDb | Tx, taskId: string) {
  const planOwner = db
    .select({ id: plans.id })
    .from(plans)
    .where(and(eq(plans.taskId, taskId), eq(plans.isCurrent, true)))
    .limit(1);
  const validationOwner = (kind: "plan" | "result") =>
    db
      .select({ id: validationRounds.id })
      .from(validationRounds)
      .where(
        and(
          eq(validationRounds.taskId, taskId),
          eq(validationRounds.status, "running"),
          eq(validationRounds.targetKind, kind),
        ),
      )
      .limit(1);
  const [row] = await db
    .select({
      state: taskStates,
      goalTaskId: tasks.goalTaskId,
      currentPlanId: sql<string | null>`(${planOwner})`,
      activePlanValidationRoundId: sql<string | null>`(${validationOwner("plan")})`,
      activeResultValidationRoundId: sql<string | null>`(${validationOwner("result")})`,
    })
    .from(taskStates)
    .innerJoin(tasks, eq(tasks.id, taskStates.taskId))
    .where(eq(taskStates.taskId, taskId))
    .limit(1);
  return row
    ? {
        ...taskLifecycleStateFromRow(row.state),
        goalTaskId: row.goalTaskId,
        currentPlanId: row.currentPlanId,
        activePlanValidationRoundId: row.activePlanValidationRoundId,
        activeResultValidationRoundId: row.activeResultValidationRoundId,
      }
    : null;
}

export async function getLatestPlan(
  db: AppDb,
  taskId: string,
): Promise<typeof plans.$inferSelect | null> {
  const state = await readPlanState(db, taskId);
  if (state?.currentPlanId === null || state?.currentPlanId === undefined) return null;
  const rows = await db
    .select()
    .from(plans)
    .where(and(eq(plans.taskId, taskId), eq(plans.id, state.currentPlanId)))
    .limit(1);
  return rows[0] ?? null;
}

/** A direct goal child whose Plan the goalie approves. */
function isGoalPlanReviewOwner(
  task: Pick<
    typeof tasks.$inferSelect,
    "goalTaskId" | "relatedTaskId" | "parentTaskId" | "userManaged" | "requirePlanApproval"
  >,
): task is typeof task & { parentTaskId: string } {
  return task.parentTaskId !== null && taskChildRouting(task).contentRecipient === "parent";
}

export async function mcpSubmitPlan(
  db: AppDb,
  session: ResolvedMcpSession,
  content: string,
  opts?: { commandId?: string; currentPlanId?: string | null },
): Promise<{ ok: true; approval_status: string; planId: string; note?: string }> {
  if (session.role !== "coordinator") throw new McpToolError("coordinator only");

  const commandId = opts?.commandId ?? ulid();
  const id = opts?.commandId
    ? `plan_${createHash("sha256").update(`${session.taskId}\0${commandId}`).digest("hex")}`
    : ulid();
  const [task] = await db.select().from(tasks).where(eq(tasks.id, session.taskId)).limit(1);
  if (!task) throw new McpToolError("task not found");

  const [existing] = await db
    .select({ content: plans.content, approvalStatus: plans.approvalStatus })
    .from(plans)
    .where(and(eq(plans.taskId, session.taskId), eq(plans.id, id)))
    .limit(1);
  if (existing) {
    if (existing.content !== content) {
      throw new McpToolError("submit_plan command identity was reused with different content");
    }
    const replayState = await readPlanState(db, session.taskId);
    const replayGate = await planGateDecision(db, task);
    return {
      ok: true,
      approval_status: existing.approvalStatus,
      planId: id,
      ...(replayState?.currentPlanId === id && replayGate.hold
        ? { note: PLAN_VALIDATION_INSTRUCTION }
        : {}),
    };
  }

  const missingTaskFields = [
    ...(task.title.trim() ? [] : ["title"]),
    ...(task.content.trim() ? [] : ["content"]),
    ...(task.slug.trim() ? [] : ["slug"]),
  ];
  if (missingTaskFields.length > 0) {
    throw new McpToolError(
      `cannot submit a plan: this task has no ${missingTaskFields.join(", no ")}. ` +
        "Call fill_task_details to write the task's title and content from its brief, then submit the plan.",
    );
  }

  const stateBefore = await readPlanState(db, session.taskId);
  if (stateBefore?.phase !== "plan") throw new McpToolError("task is not planning");
  await assertFindingDecisionsSettled(db, { taskId: session.taskId, kind: "plan" });
  if (opts?.currentPlanId !== undefined && stateBefore.currentPlanId !== opts.currentPlanId) {
    throw new McpToolError(
      `task action conflict: the current plan is ${stateBefore.currentPlanId ?? "unset"}, not ${opts.currentPlanId ?? "unset"}. Read the task ref again and resubmit.`,
    );
  }
  interface SubmissionLock {
    prior: typeof plans.$inferSelect | null;
    cancellation: Awaited<ReturnType<typeof buildActiveValidationCancellation>>;
    questionClosure: Awaited<ReturnType<typeof buildPendingUserQuestionClosure>>;
    gate: Awaited<ReturnType<typeof planGateDecision>>;
  }
  const boundary = productionTaskEntityMutationBoundary(db);
  const entitySettlement = await boundary.settleForPublication(
    withNotificationPublicationTransaction(db, async (tx) => {
      await prelockSubmissionValidators(tx, session.taskId);
      // The fence and the submission prelock already hold the goal and child
      // task rows; this adds the goal state the superseded round's goal
      // reviewer stop reads its cycle from.
      await prelockCancelRoundOwnerTasks(tx, session.taskId);
      return boundary.mutateInTransaction(tx, session.taskId, async (tx) => {
        const sources = new Set<TaskEntityDependencySource>();
        const publication = enclosedValidationEntityPublication(sources);
        const value = await (async () => {
          const liveState = await readPlanState(tx, session.taskId);
          if (liveState?.activePlanValidationRoundId) {
            await cancelRound(
              tx,
              {
                roundId: liveState.activePlanValidationRoundId,
                reason: "Validation cancelled because the plan was superseded.",
                commandId: `${commandId}:cancel-round`,
              },
              publication,
            );
          }
          const submission = await runTaskOwnerLifecycleMutation<
            SubmissionLock,
            {
              gate: Awaited<ReturnType<typeof planGateDecision>>;
              closedQuestions: number;
              cancelled: Awaited<ReturnType<typeof buildActiveValidationCancellation>>["cancelled"];
              cycle: number;
            },
            { type: "PlanSubmitted"; cycle: number; planId: string }
          >(tx, {
            taskId: session.taskId,
            commitCard: false,
            commandId,
            dedupeKey: `plan-submit:${commandId}`,
            source: "agent",
            payload: (state) => ({ type: "PlanSubmitted", cycle: state.cycle, planId: id }),
            precedingFacts: (state) =>
              state.activePlanValidationRoundId === null
                ? []
                : [
                    {
                      dedupeKey: `plan-submit:${commandId}:cancel:${state.activePlanValidationRoundId}`,
                      source: "system" as const,
                      payload: {
                        type: "PlanValidationCancelled" as const,
                        cycle: state.cycle,
                        planId: state.currentPlanId ?? "missing-plan",
                        roundId: state.activePlanValidationRoundId,
                      },
                    },
                  ],
            lockOwners: async (tx, context) => {
              await lockActiveValidationAgents(tx, session.taskId, context.state);
              if (context.state.phase !== "plan") throw new McpToolError("task is not planning");
              // Asked again under the lock, and before the budget closure in
              // `onApplied`: a finding can arrive between the two.
              await assertFindingDecisionsSettled(tx, { taskId: session.taskId, kind: "plan" });
              if (
                opts?.currentPlanId !== undefined &&
                context.state.currentPlanId !== opts.currentPlanId
              ) {
                throw new McpToolError("the current Plan changed before submission");
              }
              const prior =
                context.state.currentPlanId === null
                  ? null
                  : ((
                      await tx
                        .select()
                        .from(plans)
                        .where(
                          and(
                            eq(plans.taskId, session.taskId),
                            eq(plans.id, context.state.currentPlanId),
                          ),
                        )
                        .for("update")
                        .limit(1)
                    )[0] ?? null);
              if (context.state.currentPlanId !== null && !prior) {
                throw new McpToolError("current plan not found");
              }
              const now = new Date();
              const cancellation = await buildActiveValidationCancellation(
                tx,
                session.taskId,
                context.state,
                "Validation cancelled because the plan was superseded.",
                now,
              );
              const questionClosure = await buildPendingUserQuestionClosure(
                tx,
                session.taskId,
                context.state,
                USER_QUESTION_SUPERSEDED_BY_SUBMIT_PLAN,
                now,
              );
              const gate = await planGateDecision(tx, context.task);
              return {
                snapshot: {
                  currentPlanId: context.state.currentPlanId,
                  activePlanValidationRoundId: context.state.activePlanValidationRoundId,
                  currentResultId: null,
                  currentResultAttemptId: null,
                  activeResultValidationRoundId: context.state.activeResultValidationRoundId,
                  currentRepositoryHead: null,
                },
                locked: { prior, cancellation, questionClosure, gate },
              };
            },
            onApplied: async (tx, _event, context) => {
              const { prior, cancellation, questionClosure, gate } = context.locked;
              await armValidatorRecycleStops(tx, {
                reason: "Validation cancelled because the plan was superseded.",
                stops: cancellation.ownerTaskValidatorStops,
              });
              await associateWireframeReferencesInTransaction(tx, {
                kind: "author_controlled_wireframe_text",
                markdown: content,
                taskId: session.taskId,
                actor: { kind: "agent" },
              });
              const now = new Date();
              if (prior && gate.budgetExhausted) {
                const closedFindings = await closeOrdinaryFindingsForBudgetExhaustion(tx, {
                  taskId: session.taskId,
                  target: { targetKind: "plan", planId: prior.id },
                  commandId: `${commandId}:validation-budget-exhausted`,
                });
                if (closedFindings.length > 0) sources.add("validations");
              }
              const cappedFindings = await closeCappedUserLineages(tx, {
                taskId: session.taskId,
                kind: "plan",
                commandId: `${commandId}:user-lineage-capped`,
              });
              if (cappedFindings.length > 0) sources.add("validations");
              const revision = await nextTaskPlanRevisionTx(
                tx,
                session.taskId,
                context.state.cycle,
              );
              const ownerMutations: TaskOwnerMutation[] = [
                ...cancellation.mutations,
                ...questionClosure.mutations,
              ];
              if (prior) {
                ownerMutations.push({
                  ownerKind: "plan",
                  ownerId: prior.id,
                  expected: { approvalStatus: prior.approvalStatus, updatedAt: prior.updatedAt },
                  changes: { approvalStatus: "rejected", isCurrent: false, updatedAt: now },
                });
              }
              const [cycleClaim] = await tx
                .select({ cycle: taskPlanCycleClaims.cycle })
                .from(taskPlanCycleClaims)
                .where(
                  and(
                    eq(taskPlanCycleClaims.taskId, session.taskId),
                    eq(taskPlanCycleClaims.cycle, context.state.cycle),
                  ),
                )
                .limit(1);
              if (!cycleClaim) {
                ownerMutations.push({
                  ownerKind: "plan_cycle_claim",
                  ownerId: context.state.cycle,
                });
              }
              ownerMutations.push({
                ownerKind: "plan_create",
                ownerId: id,
                values: {
                  content,
                  approvalStatus: "pending",
                  cycle: context.state.cycle,
                  revision,
                  isCurrent: true,
                },
              });
              await applyTaskOwnerMutations(tx, context.task, ownerMutations);
              await armQuestionMirrorSettlements(tx, {
                taskId: session.taskId,
                cycle: context.state.cycle,
                questionIds: questionClosure.todoClosures.map((closure) => closure.todoId),
              });
              for (const notificationId of cancellation.pendingInputNotificationIds) {
                await deleteExactUndeliveredValidationInput(tx, {
                  taskId: session.taskId,
                  notificationId,
                });
              }
              return {
                value: {
                  gate,
                  closedQuestions: questionClosure.mutations.length,
                  cancelled: cancellation.cancelled,
                  cycle: context.state.cycle,
                },
                compatibilityPatch: {
                  ...cancellation.patch,
                  ...questionClosure.patch,
                  currentPlanId: id,
                  activePlanValidationRoundId: null,
                  activeResultValidationRoundId: null,
                },
                effects: [
                  ...cancellation.effects,
                  {
                    kind: "automatic_validation_kick" as const,
                    target: id,
                    payload: { ownerKind: "plan", planId: id },
                  },
                ],
              };
            },
          });
          if (submission.replayed) return { submission, roundOpened: false };
          const target = { kind: "plan" as const, taskId: session.taskId, planId: id };
          const passes = (task.kind === "goal" ? [] : await planPassesForTarget(tx, target)).filter(
            (pass) => pass.purpose === "reverify" || submission.value.gate.hold,
          );
          if (passes.length === 0) {
            // No round will settle this Plan, so nothing else arms the goalie's
            // notice. Arm it with the submission: a lost delivery retries from the
            // effect row instead of stalling the goal.
            if (task.requirePlanApproval && isGoalPlanReviewOwner(task)) {
              await armOriginKeyEffects(
                tx,
                {
                  taskId: session.taskId,
                  originKey: stableTaskEffectOriginKey("goal_plan_submit", id),
                  originCycle: submission.value.cycle,
                },
                preallocateEffectIntents([
                  goalPlanReviewIntent({
                    goalTaskId: task.parentTaskId,
                    childTaskId: task.id,
                    planId: id,
                  }),
                ]),
              );
            }
            return { submission, roundOpened: false };
          }
          const opened = await openRound(
            tx,
            {
              target,
              requester: { kind: "system", validatorOwnerTaskId: session.taskId },
              passes,
              commandId: `${commandId}:validation-round`,
            },
            publication,
          );
          return {
            submission,
            roundOpened: true,
            armedSpawns: opened.armedSpawns,
            assignmentEvents: opened.assignmentEvents,
          };
        })();
        if (
          !value.submission.replayed &&
          !value.roundOpened &&
          task.requirePlanApproval &&
          !isGoalPlanReviewOwner(task)
        ) {
          collectNotificationPublicationKeys(
            tx,
            await raiseNotification(tx, {
              userId: task.createdBy,
              taskId: session.taskId,
              category: "planApproval",
              subjectRef: `plan:${id}`,
              title: "Plan ready for approval",
              body: task.title,
              url: (await buildTaskPath(tx, session.taskId)) ?? "/",
            }),
          );
        }
        if (!value.submission.replayed) {
          sources.add("reducer");
          sources.add("plans");
          await tx.update(tasks).set({ updatedAt: dbNow() }).where(eq(tasks.id, session.taskId));
          sources.add("tasks.updated_at");
          if (value.submission.value.cancelled.length > 0) sources.add("validations");
          if (
            value.submission.value.closedQuestions > 0 ||
            value.submission.value.cancelled.length > 0
          )
            sources.add("todos");
        }
        return { value, sources };
      });
    }),
    [session.taskId],
  );
  const admitted = entitySettlement.value;
  const { submission } = admitted;
  if (!submission.replayed) {
    await publishCommittedTaskMutation(db, {
      taskId: session.taskId,
      // Plan content is searchable task text: mounted searches regroup on taskListChanged.
      signals: [{ tag: "planChanged" }, { tag: "taskChanged" }, { tag: "taskListChanged" }],
      settlement: entitySettlement,
    });
  }
  for (const assignment of admitted.assignmentEvents ?? []) {
    await publishInsertedTaskEvent(db, assignment);
  }
  await publishAndDispatchArmedSpawns(db, admitted.armedSpawns ?? []);
  if (submission.replayed) {
    const [plan] = await db.select().from(plans).where(eq(plans.id, id)).limit(1);
    if (!plan) throw new McpToolError("submitted Plan replay is incomplete");
    return { ok: true, approval_status: plan.approvalStatus, planId: id };
  }

  if (submission.value.closedQuestions > 0) {
    await publishCommittedTaskMutation(db, {
      taskId: session.taskId,
      settlement: entitySettlement,
      signals: [{ tag: "userQuestionChanged" }, { tag: "todoChanged" }],
    });
  }
  if (admitted.roundOpened) {
    return {
      ok: true,
      approval_status: "pending",
      planId: id,
      note: PLAN_VALIDATION_INSTRUCTION,
    };
  }
  if (!task.requirePlanApproval) {
    await recordPlanApproval(db, { taskId: session.taskId, planId: id, userId: "" });
    await releaseApprovedPlan(db, { taskId: session.taskId });
    return { ok: true, approval_status: "approved", planId: id };
  }

  if (isGoalPlanReviewOwner(task)) {
    runAfterCommit(db, "mcpSubmitPlan notify goalie", async (rootDb) => {
      await dispatchGoalPlanReview(rootDb, { childTaskId: task.id, planId: id });
    });
    return { ok: true, approval_status: "pending", planId: id };
  }

  return { ok: true, approval_status: "pending", planId: id };
}
interface WorkflowAgentConfiguration {
  repository?: TaskExecutionRepository;
  task: typeof tasks.$inferSelect;
  workflow: typeof workflows.$inferSelect | null;
}

/**
 * Pre-create agent records for all worker roles in the task's workflow.
 * Called when the coordinator spawns so that every agent sees the full
 * colleague list in its initial prompt.
 */
export async function preCreateWorkflowAgents(
  db: AppDb,
  taskId: string,
  transaction?: Tx,
  lockedTaskPrefix?: LockedLifecycleTaskPrefix,
  retainedConfiguration?: WorkflowAgentConfiguration,
): Promise<void> {
  const configuration =
    transaction && retainedConfiguration
      ? retainedConfiguration
      : (
          await db
            .select({ task: tasks, workflow: workflows })
            .from(tasks)
            .innerJoin(workflows, eq(workflows.id, tasks.workflowId))
            .where(eq(tasks.id, taskId))
            .limit(1)
        )[0];
  if (!configuration?.workflow) return;
  const { task, workflow: wf } = configuration;
  if (task.id !== taskId || task.workflowId !== wf.id)
    throw new Error("Worker precreation configuration does not match the task");
  const wrRows = await db
    .select({
      roleId: workflowRoles.roleId,
      role: roles,
      project: { id: projects.id, accountId: projects.accountId, slug: projects.slug },
      linkId: projectLinks.id,
      hasExisting: sql<boolean>`EXISTS (SELECT 1 FROM agents
        WHERE agents.task_id = ${taskId} AND agents.role_id = workflow_roles.role_id)`,
    })
    .from(workflowRoles)
    .innerJoin(roles, eq(roles.id, workflowRoles.roleId))
    .leftJoin(projects, eq(projects.id, sql`coalesce(${roles.scopeProjectId}, ${task.projectId})`))
    .leftJoin(
      projectLinks,
      and(
        eq(projectLinks.sourceProjectId, task.projectId),
        eq(projectLinks.targetProjectId, roles.scopeProjectId),
        eq(projectLinks.accountId, projects.accountId),
      ),
    )
    .where(eq(workflowRoles.workflowId, wf.id));
  const existingRoles = new Set(wrRows.filter((row) => row.hasExisting).map((row) => row.roleId));

  // Precedence is task override → workflow override → role default. The task
  // setup view owns the first layer; workflow settings owns the reusable
  // middle layer shared by every task using this workflow.
  const overrides = task.workerAgentOverrides ?? null;

  let createdAgent = false;

  // A workflow lists each role once (`workflow_roles` primary key), so every
  // precreated agent is its role's first: the bare slug.
  for (const wr of wrRows) {
    if (existingRoles.has(wr.roleId)) continue;
    const role = wr.role;
    const instanceIndex = 1;
    const wireName = roleAgentWireName(roleSlug(role.name), instanceIndex);
    // The row and its lifecycle baseline commit together: an agent that exists
    // without a baseline cannot start, and its first runtime signal takes the
    // whole runtime socket down. See `appendAgentCreatedBaseline`.
    const createWorker = async (tx: Tx) => {
      // Standalone preparation precedes the task lock and must rediscover the
      // role. A retained configuration reads existingRoles under that same lock.
      if (!transaction || !retainedConfiguration) {
        const existingAfterLock = await tx
          .select({ id: agents.id })
          .from(agents)
          .where(and(eq(agents.taskId, taskId), eq(agents.roleId, wr.roleId)))
          .limit(1);
        if (existingAfterLock[0]) return { value: false, sources: [] };
      }

      // First start holds the project and task and supplies the rechecked selection.
      const retained = transaction && retainedConfiguration ? retainedConfiguration : undefined;
      const currentTask =
        retained?.task ?? (await tx.select().from(tasks).where(eq(tasks.id, taskId)).limit(1))[0];
      if (!currentTask || currentTask.workflowId !== wf.id)
        throw new McpToolError("Worker task configuration changed");
      const hostSelection =
        retained?.repository ??
        (await readTaskExecutionRepository(
          tx,
          currentTask,
          wr.project?.id === currentTask.projectId ? wr.project : undefined,
        ));
      const selection =
        role.scopeProjectId !== null && wr.project && wr.linkId
          ? await readProjectDefaultExecutionRepository(tx, wr.project)
          : hostSelection;
      const executionTarget = resolvePreparedNewAgentExecutionTarget({
        project: wr.project,
        scopeProjectId: role.scopeProjectId,
        linkId: wr.linkId,
        deliveryCode: currentTask.codeTarget ? "required" : currentTask.deliveryCode,
        selection,
      });
      const inserted = await tx
        .insert(agents)
        .values({
          taskId,
          roleId: wr.roleId,
          state: "unknown",
          agentConfig: resolveWorkerAgentConfig(
            overrides,
            wf.agentOverrides,
            wr.roleId,
            role.agent,
          ),
          worktreePath: "",
          branchName: "",
          wireName,
          instanceIndex,
          executionRepo: executionTarget.snapshot,
          executionProjectId: executionTarget.snapshot.projectId,
        })
        .returning();
      const row = inserted[0];
      if (!row) throw new Error("preCreateWorkflowAgents: agent insert returned no row");
      await appendAndProjectAgentLifecycle(tx, {
        owners: OwnerContext.bound(tx),
        lockedSubject: row,
        ownersAlreadyLocked: true,
        lockedTaskPrefix,
        taskId,
        agentId: row.id,
        dedupeKey: `agent-created:${String(row.id)}`,
        previousLifecycleEventId: null,
        source: "system",
        payload: {
          type: "AgentLifecycleCreated",
          agentId: row.id,
          executionGeneration: row.executionGeneration,
        },
      });
      return { value: true, sources: ["agents"] as const };
    };
    const boundary = productionTaskEntityMutationBoundary(db);
    const inserted = transaction
      ? (await createWorker(transaction)).value
      : await boundary.settle(
          withNotificationPublicationTransaction(db, (tx) =>
            boundary.mutateInTransaction(tx, taskId, createWorker),
          ),
          [taskId],
        );
    if (inserted) existingRoles.add(wr.roleId);
    createdAgent ||= inserted;
  }
  if (!transaction && createdAgent && task.goalTaskId) {
    await publishTaskEntitySources(db, [
      { taskId: task.goalTaskId, sources: ["agents.goal_execution"] },
    ]);
  }
}

export async function mcpStopAgent(
  db: AppDb,
  session: ResolvedMcpSession,
  targetWire: string,
  fence: FencedMutation = unfencedMutation(db),
  // `stopped`/`warning` are present ONLY on the residue case below — never on an
  // ordinary retire, whose shape is unchanged. Hence `stopped?: false`: the field
  // exists to say a stop was refused while a process may survive, not to report
  // the routine "there was nothing to stop".
): Promise<{ ok: true; retired?: boolean; stopped?: false; warning?: string }> {
  if (session.role !== "coordinator") {
    throw new McpToolError("coordinator only");
  }

  const stopFence: FencedMutation = (body, options) =>
    fence(body, {
      ...options,
      prelock: {
        ownerTasks: async (reader) => {
          const [task] = await reader
            .select({ goalTaskId: tasks.goalTaskId })
            .from(tasks)
            .where(eq(tasks.id, session.taskId))
            .limit(1);
          return task?.goalTaskId ? [task.goalTaskId] : [];
        },
      },
    });
  const target = await stopFence(async (tx) => {
    const numericId = await resolveTaskAgentIdFromHandle(tx, session.taskId, targetWire);
    const [target] = await tx.select().from(agents).where(eq(agents.id, numericId)).limit(1);
    if (target?.taskId !== session.taskId) throw new McpToolError("agent not found");
    if (target.id === session.agentId) throw new McpToolError("cannot stop self via stop_agent");
    return target;
  });

  // A validator parks with no process between passes (recycle, never started).
  // That is its stopped state: there is nothing to stop, and retiring it would
  // refuse every later validation request.
  if (target.state === "unknown" && target.pid === null && target.errorType === null) {
    const [role] = await db
      .select({ isValidator: roles.isValidator })
      .from(roles)
      .where(eq(roles.id, target.roleId))
      .limit(1);
    if (role?.isValidator) return { ok: true };
  }

  // A dead or unreachable worker cannot be asked to dream its way out:
  // `initiateAgentShutdown` throws outright when the runtime is disconnected,
  // and otherwise only queues a dream that `dispatchNextWorkerDream` skips for
  // `errored`/`unknown` agents — leaving the row errored forever, holding an
  // assignment todo nobody can complete and blocking quiescence for good.
  // Retire it instead: the row leaves the live set and its todos are released.
  const [restContext] = isReversibleIdleRest(target)
    ? await db
        .select({ memoryEnabled: projects.memoryEnabled, isValidator: roles.isValidator })
        .from(tasks)
        .innerJoin(projects, eq(projects.id, tasks.projectId))
        .innerJoin(roles, eq(roles.id, target.roleId))
        .where(eq(tasks.id, target.taskId))
        .limit(1)
    : [];
  const wakeToDream =
    isReversibleIdleRest(target) &&
    restContext?.memoryEnabled !== false &&
    restContext?.isValidator === false;
  if (agentNeedsRetire(target) && !wakeToDream) {
    const outcome = await retireAgent(db, target, {
      reason: "worker retired by coordinator",
      source: "agent",
      fence: stopFence,
    });
    // A retire that could not stop what it buried must not read as an
    // unqualified success. It happens on a repository-invalidated row, whose
    // surviving process belongs to an execution generation the row no longer
    // records, so the stop targets a dead incarnation and the runtime rejects
    // it (`engine/agent-retire.ts`). The row IS retired and its todos ARE
    // released — that half is real and the coordinator should carry on — but
    // the process may still be running, and saying so here is the only way the
    // caller learns it.
    //
    // ONLY that case carries the extra fields. Ordinary retirement answers
    // exactly what it always did: an unaccepted stop there means the runtime is
    // absent or has no such agent — nothing survived, so `stopped: false` would
    // be a false alarm on the common path, and a signal that fires when nothing
    // is wrong is one nobody reads when it matters.
    //
    // A FENCED retire taken while the runtime was down answers the plain shape
    // too, and that is not an omission. No stop was attempted, so there is no
    // refused teardown to report; retire did exactly what it claims here — row
    // buried, todos released — and the teardown retry on reconnect is still
    // ahead of it (`retireAgent` logs that as pending cleanup). Saying
    // `stopped: false` would report a teardown failure that never occurred, on
    // the commonest fenced path of all.
    if (outcome.liveProcessResidue) {
      return {
        ok: true,
        retired: true,
        stopped: false,
        warning:
          "retired and todos released, but the stop was not accepted: this worker's execution repository was invalidated and its surviving process (if any) could not be reached — it may still be running until its runtime reconnects",
      };
    }
    return { ok: true, retired: true };
  }

  const admission: { lossId?: string | null } = {};
  try {
    await initiateAgentShutdown(db, target, stopFence, (lossId) => {
      admission.lossId = lossId;
    });
  } finally {
    // A lost ACK does not undo the committed stop or its pass capture.
    // Todo release separately checks that the stopped process still owns its work.
    if (admission.lossId !== undefined) {
      if (admission.lossId !== null) await dispatchValidatorRestartLoss(db, admission.lossId);
      try {
        await releaseTodosForRetiredAgent(db, {
          taskId: session.taskId,
          agent: target,
          reason: "stop_agent from coordinator",
          notify: true,
          skipValidationLoss: true,
        });
      } catch (err) {
        console.warn(`[plan] release todos for stopped agent ${String(target.id)}:`, err);
      }
    }
  }

  return { ok: true, retired: false };
}

/**
 * The runtime a fork spawns on, for the MCP mutation fence to lock ahead of the
 * task row (`prelock.runtimes`). The same resolution `assertForkConfigAvailable`
 * and `claimForkAgentSpawn` run inside phase 1, so the claim's
 * `transitionAgentToLive` re-locks a row this transaction already holds.
 */
export async function forkRuntimeIds(db: AppDb | Tx, taskId: string): Promise<string[]> {
  const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
  if (!task) throw new McpToolError("task not found");
  return [(await resolveTaskRuntime(db, task)).id];
}

/**
 * Fan an idle worker into N forks that resume its CLI conversation.
 *
 * Three phases, so no transaction is open while the runtime works:
 * 1. `fence`: validate, insert every fork row, then per fork in a savepoint
 *    persist its exact admitted/waiting attempt, create its assignment todo and
 *    queue its first input. Commits before any `SpawnAgent`: the runtime's
 *    signals and the fork's own MCP calls need these rows, and the
 *    `ForkContextCaptured` handler locks the runtime row the fence holds.
 * 2. Root handle: send every fork's `SpawnAgent`, then await every capture.
 * 3. `fence` again: re-task the source with `source_assignment`, after every
 *    fork has copied the source session.
 *
 * `db` must be a root handle. `fence` defaults to the direct-call path.
 */
export async function mcpForkAgent(
  db: AppDb,
  session: ResolvedMcpSession,
  input: { source_agent_id: string; n: number; assignments: string[]; source_assignment?: string },
  fence: FencedMutation = unfencedMutation(db),
): Promise<
  {
    forks: { agent_id: string; status: "spawned" | "failed" | "waiting"; error?: string }[];
    source_assignment_error?: string;
  } & SpawnLoopFailure
> {
  if (session.role !== "coordinator") {
    throw new McpToolError("coordinator only");
  }

  // Validate n and assignments
  if (!Number.isInteger(input.n) || input.n < 1 || input.n > 8) {
    throw new McpToolError("n must be an integer between 1 and 8");
  }
  if (!Array.isArray(input.assignments) || input.assignments.length !== input.n) {
    throw new McpToolError("assignments must be an array with exactly n entries");
  }
  for (const a of input.assignments) {
    if (typeof a !== "string" || a.trim().length === 0) {
      throw new McpToolError("each assignment must be a non-empty string");
    }
  }
  if (input.source_assignment?.trim().length === 0) {
    throw new McpToolError("source_assignment must be a non-empty string when provided");
  }

  const forks: { agent_id: string; status: "spawned" | "failed" | "waiting"; error?: string }[] =
    [];
  const forkFailures: Error[] = [];
  const recordFailure = (wireName: string, taskId: string, err: Error) => {
    console.error(
      `[fork_agent] fork ${wireName} on task ${taskId} failed:`,
      describeErrorForLog(err),
    );
    forkFailures.push(err);
    forks.push({ agent_id: wireName, status: "failed", error: describeErrorForAgent(err) });
  };

  // ── Phase 1 ──
  const prepared = await fence(
    (tx) =>
      withNotificationPublicationTransaction(tx, (writer) =>
        prepareForks(writer as never as AppDb, session, input, recordFailure),
      ),
    {
      prelock: { runtimes: (lockDb) => forkRuntimeIds(lockDb, session.taskId) },
    },
  );

  // The fork rows (and any claim failure) are committed: surface them now.
  await publishCommittedTaskMutation(db, {
    taskId: session.taskId,
    signals: [{ tag: "agentChanged" }, { tag: "taskChanged" }],
    settlement: prepared.settlement,
  });

  if (
    prepared.batchId &&
    (await readForkBatch(db, prepared.batchId))?.batch.callerMode === "deferred_source"
  ) {
    if (prepared.wakeEffectId !== undefined)
      dispatchDreamWakeAfterCommit(db, prepared.wakeEffectId);
    return {
      forks: prepared.claimed.map(({ wireName, claim }) => ({
        agent_id: wireName,
        status: claim.waitingForSlot ? ("waiting" as const) : ("spawned" as const),
        ...(claim.waitingForSlot
          ? { error: claim.slotWaitMessage ?? "waiting for a free agent slot" }
          : {}),
      })),
    };
  }

  // ── Phase 2 ── Every SpawnAgent goes out before any capture is awaited, so
  // the runtime copies each fork's source session as early as possible.
  let forkWorkDeferred = false;
  const inFlight: { wireName: string; spawn: ForkAgentSpawnInFlight }[] = [];
  for (const { wireName, claim } of prepared.claimed) {
    if (claim.waitingForSlot) {
      forks.push({
        agent_id: wireName,
        status: "waiting",
        error: claim.slotWaitMessage ?? "waiting for a free agent slot",
      });
      continue;
    }
    inFlight.push({ wireName, spawn: await dispatchForkAgentSpawn(db, claim) });
  }
  for (const { wireName, spawn } of inFlight) {
    try {
      const settled = await settleForkAgentSpawn(db, spawn);
      if (settled === "cancelled" || settled === "paused") {
        forkWorkDeferred = true;
        forks.push({
          agent_id: wireName,
          status: settled === "cancelled" ? "failed" : "waiting",
          error: settled === "cancelled" ? "cancelled: task paused" : "Task paused by user",
        });
        continue;
      }
      if (settled === "queued") {
        forkWorkDeferred = true;
        forks.push({
          agent_id: wireName,
          status: "waiting",
          error: "waiting for agent data removal",
        });
        continue;
      }
      if (settled === "stale") throw new McpToolError("fork spawn was superseded; retry");
      forks.push({ agent_id: wireName, status: "spawned" });
    } catch (err) {
      recordFailure(wireName, session.taskId, asError(err));
    }
  }

  // ── Phase 3 ── Re-task the source only after every fork captured its
  // context. A failure here must NOT discard the already-spawned forks: report
  // it on the result instead of throwing.
  let sourceAssignmentError: string | undefined;
  if (input.source_assignment !== undefined && !prepared.batchId && !forkWorkDeferred) {
    const content = input.source_assignment;
    try {
      await fence((tx) =>
        withNotificationPublicationTransaction(tx, async (writer) => {
          await assertForkSourceAssignmentOwner(
            writer as never as AppDb,
            prepared.source,
            prepared.sourceOwner,
          );
          await mcpAssign(writer as never as AppDb, session, {
            agent_id: prepared.sourceWireName,
            content,
          });
        }),
      );
    } catch (err) {
      sourceAssignmentError = reportPublicFailure(err, "plan");
    }
  }

  // Final refresh so the forks' post-spawn states (and any source re-task) land
  // in the UI right away.
  await publishCommittedTaskMutationWithoutPreImage(db, {
    taskId: session.taskId,
    signals: [{ tag: "agentChanged" }, { tag: "taskChanged" }],
  });

  // Report forks in the order they were named, whichever phase settled them.
  const order = new Map(prepared.wireNames.map((name, index) => [name, index]));
  forks.sort((a, b) => (order.get(a.agent_id) ?? 0) - (order.get(b.agent_id) ?? 0));
  return {
    forks,
    ...(sourceAssignmentError !== undefined
      ? { source_assignment_error: sourceAssignmentError }
      : {}),
    ...spawnLoopFailure("fork", forks, forkFailures),
  };
}

async function assertForkSourceAssignmentOwner(
  db: AppDb,
  captured: typeof agents.$inferSelect,
  owner: ForkSourceOwner,
): Promise<void> {
  await db
    .select({ id: tasks.id })
    .from(tasks)
    .where(eq(tasks.id, captured.taskId))
    .for(TASK_ROW_LOCK);
  const [current] = await db
    .select()
    .from(agents)
    .where(eq(agents.id, captured.id))
    .for("update")
    .limit(1);
  if (await readTaskExecutionPaused(db, { taskId: captured.taskId, agentId: captured.id }))
    throw new McpToolError("Task paused by user");
  if (
    !current ||
    current.turnIncarnationId !== captured.turnIncarnationId ||
    current.runtimeId !== captured.runtimeId ||
    current.sessionId !== captured.sessionId ||
    current.pid === null ||
    !(await forkSourceOwnerValid(db, current, captured.executionGeneration, owner))
  ) {
    throw new McpToolError(`${captured.wireName} was stopped during the fork`);
  }
}

/** Phase 1 of {@link mcpForkAgent}. Runs on the fence's transaction handle. */
async function prepareForks(
  db: AppDb,
  session: ResolvedMcpSession,
  input: { source_agent_id: string; n: number; assignments: string[]; source_assignment?: string },
  recordFailure: (wireName: string, taskId: string, err: Error) => void,
): Promise<{
  settlement: TaskEntityMutationSettlementProof;
  claimed: { wireName: string; claim: ForkAgentSpawnClaim }[];
  sourceWireName: string;
  source: typeof agents.$inferSelect;
  sourceOwner: ForkSourceOwner;
  wireNames: string[];
  wakeEffectId?: string;
  batchId?: string;
}> {
  // The direct-call path shares the task prefix with the MCP fence.
  await db
    .select({ id: tasks.id })
    .from(tasks)
    .where(eq(tasks.id, session.taskId))
    .for(TASK_ROW_LOCK);
  const [taskState] = await db
    .select()
    .from(taskStates)
    .where(eq(taskStates.taskId, session.taskId))
    .for("update")
    .limit(1);
  if (!taskState || taskState.phase === "closed" || taskState.assessMode === "dormant")
    throw new McpToolError("cannot fork on a closed or dormant task");
  // Resolve source agent
  const sourceNumericId = await resolveTaskAgentIdFromHandle(
    db,
    session.taskId,
    input.source_agent_id,
    { field: "source_agent_id" },
  );
  const sourceRows = await db
    .select()
    .from(agents)
    .where(eq(agents.id, sourceNumericId))
    .for("update")
    .limit(1);
  const source = sourceRows[0];
  if (!source) throw new McpToolError("source agent not found");
  if (source.taskId !== session.taskId) throw new McpToolError("source agent not found");
  const stoppedSource = isRevivableStoppedAgent(source, { isValidator: false });
  if (
    (!stoppedSource &&
      (publicAgentState(source) !== "idle" ||
        source.dreamingQueuedAt !== null ||
        source.dreamingRequestedAt !== null)) ||
    (source.pid !== null &&
      (source.intentionalStopAt !== null || source.shutdownRequestedAt !== null))
  )
    throw new McpToolError("source agent must be idle to fork (or an eligible stopped worker)");
  const needsSourceWake = stoppedSource || isReversibleIdleRest(source);
  const sourceOwner: ForkSourceOwner = {
    lifecycleEventId: source.lastLifecycleEventId,
    incarnationId: source.turnIncarnationId,
    sessionId: source.sessionId,
    ...(needsSourceWake ? { wakeIncarnationId: crypto.randomUUID() } : {}),
  };
  if (!source.sessionId)
    throw new McpToolError("source agent has no sessionId — cannot fork before first spawn");
  if (source.sessionProvisional) {
    throw new McpToolError("source agent session is not resumable yet");
  }

  // A fork copies the source repository snapshot. A pending checkout
  // handoff belongs exclusively to its requesting execution.
  if (source.executionRepo?.kind === "git" && source.executionRepo.legacyPark)
    throw new McpToolError("source checkout must finish resuming before it can be forked");

  // Reject coordinator/manager roles — only workers can be forked
  const taskRows = await db.select().from(tasks).where(eq(tasks.id, session.taskId)).limit(1);
  const task = taskRows[0];
  if (!task) throw new McpToolError("task not found");

  if (task.workflowId) {
    const wfRows = await db
      .select()
      .from(workflows)
      .where(eq(workflows.id, task.workflowId))
      .limit(1);
    const wf = wfRows[0];
    if (wf?.coordinatorRoleId === source.roleId) {
      throw new McpToolError("cannot fork coordinator agent");
    }
  }

  if (task.projectId) {
    const projRows = await db
      .select()
      .from(projects)
      .where(eq(projects.id, task.projectId))
      .limit(1);
    const proj = projRows[0];
    if (proj?.managerRoleId === source.roleId) {
      throw new McpToolError("cannot fork manager agent");
    }
  }

  // Compute next free instanceIndex: max(instanceIndex) across all agents with this roleId on the task
  const maxRows = await db
    .select({ base: max(agents.instanceIndex) })
    .from(agents)
    .where(and(eq(agents.taskId, session.taskId), eq(agents.roleId, source.roleId)));
  const base = maxRows[0]?.base ?? 0;

  const roleRows = await db.select().from(roles).where(eq(roles.id, source.roleId)).limit(1);
  const role = roleRows[0];
  if (!role) throw new McpToolError("source role not found");
  if (role.isValidator) throw new McpToolError("cannot fork validator agent");
  if (stoppedSource)
    await assertUnderCompactionCap(db, {
      projectId: task.projectId,
      taskId: task.id,
      agent: source,
    });
  const forkSlug = roleSlug(role.name);
  const sourceExecution = await resolveStoredAgentExecutionTarget(db, source);

  // Claude writes the copied transcript under an id we choose, so its fork
  // row carries that id from the start. Codex `thread/fork` picks the thread
  // id itself; the row starts null and `SessionStarted` stores the real one.
  const adapterType = source.agentConfig.type;
  if (adapterType !== "claude" && adapterType !== "codex") {
    throw new McpToolError(`forking is not supported for adapter ${adapterType}`);
  }

  // Pre-compute all wire names to surface collisions before inserting
  const forkMeta: { wireName: string; instanceIndex: number; sessionId: string | null }[] = [];
  for (let i = 1; i <= input.n; i++) {
    forkMeta.push({
      wireName: roleAgentWireName(forkSlug, base + i),
      instanceIndex: base + i,
      sessionId: adapterType === "claude" ? crypto.randomUUID() : null,
    });
  }

  // Up-front availability check — before inserting any rows, verify the
  // source's adapter/model are available on the task's runtime.
  await assertForkConfigAvailable(db, task, source.agentConfig);

  // Atomic insert — all N rows in one transaction (a savepoint under the
  // fence, a real transaction on the direct path) so either all succeed or
  // none do. Unique-violation → clean McpToolError (concurrent fork).
  interface ForkRecord {
    meta: (typeof forkMeta)[number];
    forkId: number;
    assignmentText: string;
  }
  const insertedForks: ForkRecord[] = [];

  let settlement: TaskEntityMutationSettlementProof;
  try {
    const forkBoundary = productionTaskEntityMutationBoundary(db);
    settlement = await forkBoundary.settleForPublication(
      withNotificationPublicationTransaction(db, (tx) =>
        forkBoundary.mutateInTransaction(tx, session.taskId, async (tx) => {
          if (stoppedSource)
            await tx
              .update(agents)
              .set({
                ...CLEARED_INTENTIONAL_STOP,
                shutdownRequestedAt: null,
                dreamingQueuedAt: null,
                dreamingRequestedAt: null,
              })
              .where(eq(agents.id, source.id));
          for (let i = 0; i < input.n; i++) {
            const meta = forkMeta[i];
            const assignmentText = input.assignments[i];
            if (!meta || assignmentText === undefined)
              throw new McpToolError("internal: fork metadata missing");

            const inserted = await tx
              .insert(agents)
              .values({
                taskId: session.taskId,
                roleId: source.roleId,
                state: "unknown",
                agentConfig: source.agentConfig,
                worktreePath: "",
                branchName: "",
                wireName: meta.wireName,
                instanceIndex: meta.instanceIndex,
                sessionId: meta.sessionId,
                executionRepo: sourceExecution.snapshot,
                executionProjectId: sourceExecution.snapshot.projectId,
              })
              .returning();
            const row = inserted[0];
            if (!row) throw new McpToolError("internal: agent insert returned no row");
            await appendAgentCreatedBaseline(tx, {
              taskId: session.taskId,
              agentId: row.id,
              executionGeneration: row.executionGeneration,
              source: "system",
            });
            insertedForks.push({ meta, forkId: row.id, assignmentText });
          }
          return { value: undefined, sources: ["agents"] };
        }),
      ),
      [session.taskId],
    );
  } catch (err) {
    if (err instanceof Error && isUniqueViolation(err)) {
      throw new McpToolError(
        "could not allocate fork agent names — a concurrent fork may be in progress; retry",
      );
    }
    throw err;
  }

  const batchId = crypto.randomUUID();
  const deferredDemand: DreamWakeDemand = {
    mode: "fork_source",
    batchId,
    sourceOwner,
    stoppedSourceActivation: stoppedSource,
    agentId: source.id,
    executionGeneration: source.executionGeneration,
    witness: new Date().toISOString(),
    assignerAgentId: session.agentId,
    assignerWire: session.agentWire,
    batch: insertedForks.map(({ meta, forkId, assignmentText }) => ({
      agentId: forkId,
      wireName: meta.wireName,
      assignment: assignmentText,
    })),
    ...(input.source_assignment === undefined ? {} : { sourceAssignment: input.source_assignment }),
  };
  const batch: ForkBatchContinuation = {
    batchId,
    sourceAgentId: source.id,
    sourceGeneration: source.executionGeneration,
    sourceRuntimeId: source.runtimeId,
    sourceOwner,
    assignerAgentId: session.agentId,
    assignerWire: session.agentWire,
    sourceAssignment: input.source_assignment,
    memberRootAttemptIds: [],
    failures: [],
    deferredCapture: true,
    preparing: false,
    assignmentSession: session,
    callerMode: needsSourceWake ? "deferred_source" : "live_source",
    ...(needsSourceWake ? { demand: deferredDemand } : {}),
  };
  if (needsSourceWake) await armForkBatch(db, session.taskId, batch);

  // Each savepoint persists the exact fork owner before its assignment and
  // queued input. Both admitted and waiting forks exclude ordinary spawn owners.
  // A setup failure rolls back before any assignment or input exists.
  const claimed: { wireName: string; claim: ForkAgentSpawnClaim }[] = [];
  for (const { meta, forkId, assignmentText } of insertedForks) {
    try {
      const claim = await withDeferredSpawnScope(() =>
        withNotificationPublicationTransaction(db, async (sp) => {
          // eslint-disable-next-line @typescript-eslint/no-restricted-types -- Drizzle transactions intentionally omit only the root handle's $client marker.
          const forkDb = sp as unknown as AppDb;
          const forkClaim = await claimForkAgentSpawn(forkDb, {
            forkAgentId: forkId,
            source,
            batchId,
            reserveSource: (tx, attemptId) => reserveForkBatchSource(tx, batchId, attemptId),
          });
          if (forkClaim === "stale") throw new McpToolError("fork spawn was superseded; retry");

          // The fork's own assignment todo (kind=assignment, by coordinator,
          // targeting the fork) — identical to a regular `assign` so the fork
          // can `finish_assignment` and the UI shows a proper assignment.
          const { seq, todoId, payload, documentManifest } = await createAssignmentTodo(forkDb, {
            taskId: session.taskId,
            assignerAgentId: session.agentId,
            targetAgentId: forkId,
            content: assignmentText,
            associateAgentWireframes: true,
            deliveryPayload: (assignedSeq) =>
              formatForkAssignment({
                sourceWire: source.wireName,
                sourceWorktreePath: source.worktreePath,
                forkBranch: forkClaim.branchName,
                assignmentLine: formatAssignmentLine(
                  session.agentWire,
                  assignmentText,
                  assignedSeq,
                ),
              }),
          });

          // Fork-note preamble + standard assignment line, delivered as the
          // first PTY input on idle. refId links the delivery to the
          // assignment todo (assignment_finished dedup parity).
          await deliverOrQueueToAgent(forkDb, {
            taskId: session.taskId,
            targetAgentId: forkId,
            payload,
            documentManifest,
            forceQueue: true,
            interruptAfterInput: false,
            kind: "assignment",
            refId: todoId,
            notificationId: `assignment:${todoId}`,
            sender: { agentId: session.agentId, wire: session.agentWire },
            todoSeq: seq,
            body: assignmentText,
            authorControlledWireframeText: {
              kind: "author_controlled_wireframe_text",
              markdown: assignmentText,
            },
          });
          return forkClaim;
        }),
      );
      claimed.push({ wireName: meta.wireName, claim });
    } catch (err) {
      // A lock conflict is not this fork's failure: the fence restarts the
      // whole transaction, which a swallowed error would let commit.
      if (
        err instanceof ValidationCancellationConflictError ||
        err instanceof McpFencePrelockStaleError ||
        isRetryableDbError(err)
      ) {
        throw err;
      }
      const removalError = isAgentDataRemovalPendingError(err) ? err.message : undefined;
      await markForkSetupFailed(db, session.taskId, forkId, removalError);
      batch.failures.push({
        wireName: meta.wireName,
        error: removalError ?? describeErrorForAgent(asError(err)),
      });
      recordFailure(meta.wireName, session.taskId, asError(err));
    }
  }

  const deferred = needsSourceWake || claimed.some(({ claim }) => claim.waitingForSlot);
  if (deferred) {
    batch.memberRootAttemptIds = claimed.map(({ claim }) => claim.attemptId);
    batch.deferredCapture = claimed.some(({ claim }) => claim.waitingForSlot);
    const existing = await readForkBatch(db, batchId);
    if (existing)
      await writeForkBatch(db, existing.effect.id, {
        ...batch,
        sourceReserved: existing.batch.sourceReserved,
        wakeEffectId: existing.batch.wakeEffectId,
      });
    else await armForkBatch(db, session.taskId, batch);
  }
  const owner = needsSourceWake ? await readForkBatch(db, batchId) : undefined;

  return {
    settlement,
    claimed,
    ...(deferred ? { batchId } : {}),
    ...(owner?.batch.wakeEffectId ? { wakeEffectId: owner.batch.wakeEffectId } : {}),
    sourceWireName: source.wireName,
    source,
    sourceOwner,
    wireNames: forkMeta.map((meta) => meta.wireName),
  };
}

/** Continue a rested-source fork after its authoritative Idle. Dispatch/capture uses the live-source attempt contract. */
export async function dispatchDeferredForkBatch(
  db: AppDb,
  effect: TaskEffectRow,
  source: typeof agents.$inferSelect,
  demand: DreamWakeDemand,
): Promise<void> {
  const batchId = demand.batchId;
  if (batchId === undefined) throw new McpToolError("Fork batch owner is missing");
  const authority = source.runtimeId && authorityForRuntime(source.runtimeId);
  if (!authority) throw new McpToolError("fork runtime unavailable");
  const claims: ForkAgentSpawnClaim[] = [];
  const errors: string[] = [];
  for (const target of demand.batch ?? []) {
    try {
      const claim = await spawnRepairWithDeferredSpawnDispatch(db, () =>
        withNotificationPublicationTransaction(db, async (tx) => {
          // Fork claims take runtime capacity. Acquire its exclusive lock before
          // authority validation and task/source owners, keeping one lock order.
          if (!(await lockRuntimeCapacity(tx, authority.runtimeId)))
            throw new McpToolError("fork runtime unavailable");
          await authority.assertHeld(tx);
          await tx
            .select({ id: tasks.id })
            .from(tasks)
            .where(eq(tasks.id, effect.taskId))
            .for(TASK_ROW_LOCK);
          await tx
            .select({ taskId: taskStates.taskId })
            .from(taskStates)
            .where(eq(taskStates.taskId, effect.taskId))
            .for("update");
          if (await readTaskExecutionPaused(tx, { taskId: effect.taskId, agentId: source.id }))
            return null;
          const currentBatch = await readForkBatch(tx, batchId);
          if (!currentBatch) throw new McpToolError("Fork batch owner is missing");
          if (currentBatch.batch.sourceAssignmentCancelled) return null;
          const [currentSource] = await tx
            .select()
            .from(agents)
            .where(eq(agents.id, source.id))
            .for("update")
            .limit(1);
          if (
            !currentSource ||
            currentSource.runtimeId !== authority.runtimeId ||
            currentSource.pid === null ||
            currentSource.state !== "idle" ||
            currentSource.turnIncarnationId !== source.turnIncarnationId ||
            currentSource.executionGeneration !== demand.executionGeneration ||
            currentSource.intentionalStopAt !== null ||
            (demand.sourceOwner !== undefined &&
              !(await forkSourceOwnerValid(
                tx,
                currentSource,
                demand.executionGeneration,
                demand.sourceOwner,
              )))
          )
            throw new McpToolError("fork source changed before capture");
          // eslint-disable-next-line @typescript-eslint/no-restricted-types -- Transaction handles support the nested DB-only fork claim.
          const writer = tx as unknown as AppDb;
          const [ownedAttempt] = await tx
            .select({ attempt: forkSpawnAttempts })
            .from(forkSpawnAttempts)
            .innerJoin(
              agents,
              and(
                eq(agents.id, forkSpawnAttempts.agentId),
                eq(agents.executionGeneration, forkSpawnAttempts.generation),
                eq(agents.turnIncarnationId, forkSpawnAttempts.incarnation),
              ),
            )
            .where(
              and(
                eq(forkSpawnAttempts.agentId, target.agentId),
                eq(forkSpawnAttempts.taskId, effect.taskId),
                eq(forkSpawnAttempts.batchId, batchId),
              ),
            )
            .limit(1);
          const attempt = ownedAttempt?.attempt;
          if (
            attempt !== undefined &&
            (attempt.state !== "dispatching" || attempt.claimToken !== null)
          )
            return null;
          const fork = await claimForkAgentSpawn(writer, {
            forkAgentId: target.agentId,
            source: currentSource,
            ...(attempt ? { attempt, preadmitted: true } : {}),
            ...(batchId
              ? {
                  batchId,
                  reserveSource: (owner, attemptId) =>
                    reserveForkBatchSource(owner, batchId, attemptId),
                }
              : {}),
          });
          if (fork === "stale") throw new McpToolError("fork spawn was superseded");
          if (!attempt)
            await queueDeferredForkAssignment(
              writer,
              effect.taskId,
              demand,
              currentSource,
              target,
              fork.branchName,
            );
          return fork;
        }),
      );
      if (claim) claims.push(claim);
    } catch (error) {
      errors.push(
        formatForkTargetErrors([
          { wireName: target.wireName, error: reportPublicFailure(error, "plan") },
        ]),
      );
      await markForkSetupFailed(
        db,
        effect.taskId,
        target.agentId,
        isAgentDataRemovalPendingError(error) ? error.message : undefined,
      );
    }
  }
  const inFlight: ForkAgentSpawnInFlight[] = [];
  for (const claim of claims)
    if (!claim.waitingForSlot) inFlight.push(await dispatchForkAgentSpawn(db, claim));
  for (const spawn of inFlight) {
    try {
      const settled = await settleForkAgentSpawn(db, spawn);
      if (settled === "cancelled" || settled === "paused") continue;
      if (settled === "stale") throw new McpToolError("fork capture was superseded");
    } catch (error) {
      errors.push(
        formatForkTargetErrors([
          { wireName: spawn.claim.fork.wireName, error: reportPublicFailure(error, "plan") },
        ]),
      );
    }
  }
  if (demand.batchId) {
    const owner = await readForkBatch(db, demand.batchId);
    if (owner?.batch.deferredCapture) {
      await writeForkBatch(db, owner.effect.id, {
        ...owner.batch,
        parentEffectId: effect.id,
        failures: [...owner.batch.failures, ...errors.map((error) => ({ wireName: "", error }))],
      });
      await settleDeferredForkOwner(db, effect, demand);
      return;
    }
  }
  if (errors.length) {
    await failDeferredForkBatch(
      db,
      effect,
      demand,
      errors.join("; "),
      (demand.batch ?? [])
        .filter((target) => errors.some((error) => error.startsWith(`${target.wireName}:`)))
        .map((target) => target.wireName),
    );
    await settleDeferredForkOwner(db, effect, demand);
    return;
  }
  try {
    await spawnRepairWithDeferredSpawnDispatch(db, () =>
      withNotificationPublicationTransaction(db, async (tx) => {
        await tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.id, effect.taskId))
          .for(TASK_ROW_LOCK);
        const currentBatch = await readForkBatch(tx, batchId);
        if (currentBatch?.batch.sourceAssignmentCancelled) return;
        // eslint-disable-next-line @typescript-eslint/no-restricted-types -- The assignment and parent settlement share this commit.
        const writer = tx as unknown as AppDb;
        await assertForkSourceAssignmentOwner(
          writer,
          source,
          demand.sourceOwner ?? {
            lifecycleEventId: source.lastLifecycleEventId,
            incarnationId: source.turnIncarnationId,
          },
        );
        if (demand.sourceAssignment !== undefined) {
          await queueDeferredAssignment(
            writer,
            effect.taskId,
            source.id,
            demand,
            demand.sourceAssignment,
            undefined,
            true,
          );
        }
        const [parent] = await tx
          .select()
          .from(taskEffects)
          .where(
            and(eq(taskEffects.id, effect.id), eq(taskEffects.leaseToken, effect.leaseToken ?? "")),
          )
          .for("update")
          .limit(1);
        if (parent?.state !== "leased")
          throw new McpToolError("fork continuation ownership changed");
        await tx
          .update(taskEffects)
          .set({
            state: "succeeded",
            ...effectRetryReset,
            attemptState: "acked",
            leaseToken: null,
            leaseExpiresAt: null,
            updatedAt: dbNow(),
          })
          .where(eq(taskEffects.id, effect.id));
      }),
    );
  } catch (error) {
    await failDeferredForkBatch(
      db,
      effect,
      demand,
      formatForkSourceAssignmentError(reportPublicFailure(error, "plan")),
      [],
    );
    await settleDeferredForkOwner(db, effect, demand);
  }
  await publishTaskEntitySources(db, [{ taskId: effect.taskId, sources: ["agents", "todos"] }]);
  await drainDeferredForkTargets(db, demand);
}

async function drainDeferredForkTargets(db: AppDb, demand: DreamWakeDemand): Promise<void> {
  for (const target of demand.batch ?? [])
    await deliveryRequestPendingInputDrain(db, target.agentId, { kind: "ensure" });
  await deliveryRequestPendingInputDrain(db, demand.agentId, { kind: "ensure" });
}
async function settleDeferredForkOwner(
  db: AppDb,
  effect: TaskEffectRow,
  demand: DreamWakeDemand,
): Promise<void> {
  const settled = await db.transaction(async (tx) => {
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, effect.taskId))
      .for(TASK_ROW_LOCK);
    if (await readTaskExecutionPaused(tx, { taskId: effect.taskId, agentId: demand.agentId }))
      return false;
    const [row] = await tx
      .update(taskEffects)
      .set({
        state: "succeeded",
        ...effectRetryReset,
        attemptState: "acked",
        leaseToken: null,
        leaseExpiresAt: null,
        updatedAt: dbNow(),
      })
      .where(
        and(
          eq(taskEffects.id, effect.id),
          eq(taskEffects.state, "leased"),
          eq(taskEffects.leaseToken, effect.leaseToken ?? ""),
        ),
      )
      .returning({ id: taskEffects.id });
    return row !== undefined;
  });
  if (settled) await drainDeferredForkTargets(db, demand);
}

async function queueDeferredForkAssignment(
  db: AppDb,
  taskId: string,
  demand: DreamWakeDemand,
  source: typeof agents.$inferSelect,
  target: NonNullable<DreamWakeDemand["batch"]>[number],
  branch: string,
): Promise<void> {
  await queueDeferredAssignment(db, taskId, target.agentId, demand, target.assignment, (seq) =>
    formatForkAssignment({
      sourceWire: source.wireName,
      sourceWorktreePath: source.worktreePath,
      forkBranch: branch,
      assignmentLine: formatAssignmentLine(
        demand.assignerWire ?? "coordinator",
        target.assignment,
        seq,
      ),
    }),
  );
}
async function queueDeferredAssignment(
  db: AppDb,
  taskId: string,
  targetAgentId: number,
  demand: DreamWakeDemand,
  content: string,
  deliveryPayload?: (seq: number) => string,
  applyTargetRules = false,
): Promise<void> {
  if (demand.assignerAgentId === undefined || demand.assignerWire === undefined)
    throw new McpToolError("fork continuation has no assigner");
  if (applyTargetRules) {
    const [target] = await db.select().from(agents).where(eq(agents.id, targetAgentId)).limit(1);
    const [task] = await db
      .select({ projectId: tasks.projectId })
      .from(tasks)
      .where(eq(tasks.id, taskId))
      .limit(1);
    if (!target || !task) throw new McpToolError("assignment target not found");
    await assertUnderCompactionCap(db, { projectId: task.projectId, taskId, agent: target });
  }
  const todoId = ulid();
  const assignment = await createAssignmentTodo(db, {
    todoId,
    ...(applyTargetRules
      ? {
          newTodoTarget: {
            actor: "agent" as const,
            delivery: {
              sender: { agentId: demand.assignerAgentId, wire: demand.assignerWire },
              authorControlledWireframeText: {
                kind: "author_controlled_wireframe_text" as const,
                markdown: content,
              },
            },
          },
        }
      : {}),
    taskId,
    assignerAgentId: demand.assignerAgentId,
    targetAgentId,
    content,
    associateAgentWireframes: true,
    deliveryPayload:
      deliveryPayload ??
      ((seq) => formatAssignmentLine(demand.assignerWire ?? "coordinator", content, seq)),
  });
  await deliverNewTodoInput(
    db,
    {
      ...assignment.delivery,
      forceQueue: true,
      sender: { agentId: demand.assignerAgentId, wire: demand.assignerWire },
      authorControlledWireframeText: {
        kind: "author_controlled_wireframe_text",
        markdown: content,
      },
    },
    assignment.target,
  );
}

/** The receipt and outbox row make one failure notice survive repair retries. */
export async function failDeferredForkBatch(
  db: AppDb,
  effect: TaskEffectRow,
  demand: DreamWakeDemand,
  error: string,
  failedWireNames?: string[],
): Promise<void> {
  const [sourceRuntime] = await db
    .select({ id: agents.runtimeId })
    .from(agents)
    .where(eq(agents.id, demand.agentId));
  const batch = demand.batchId ? await readForkBatch(db, demand.batchId) : undefined;
  const runtimeId = batch?.batch.sourceRuntimeId ?? sourceRuntime?.id;
  const event = await withNotificationPublicationTransaction(db, async (tx) => {
    if (runtimeId) await lockRuntimeCapacity(tx, runtimeId);
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, effect.taskId))
      .for(TASK_ROW_LOCK);
    if (await readTaskExecutionPaused(tx, { taskId: effect.taskId, agentId: demand.agentId }))
      return "cancelled" as const;
    const removals: RemovalRequest[] = [];
    if (demand.batchId) {
      const freshBatch = await readForkBatch(tx, demand.batchId);
      if (freshBatch?.batch.sourceAssignmentCancelled) return "cancelled" as const;
      const active = await tx
        .select({ attempt: forkSpawnAttempts, runtimeId: agents.runtimeId })
        .from(forkSpawnAttempts)
        .innerJoin(
          agents,
          and(
            eq(agents.id, forkSpawnAttempts.agentId),
            eq(agents.runtimeId, forkSpawnAttempts.runtimeId),
            eq(agents.executionGeneration, forkSpawnAttempts.generation),
            eq(agents.turnIncarnationId, forkSpawnAttempts.incarnation),
          ),
        )
        .where(
          and(
            eq(forkSpawnAttempts.taskId, effect.taskId),
            eq(forkSpawnAttempts.batchId, demand.batchId),
            sql`${forkSpawnAttempts.state} IN ('waiting_slot','dispatching','reissue_pending')`,
          ),
        )
        .orderBy(agents.id)
        .for("update", { of: agents });
      for (const { attempt, runtimeId } of active) {
        await tx
          .update(forkSpawnAttempts)
          .set({
            state: "failed",
            captureError: error,
            dueAt: null,
            claimToken: null,
            claimUntil: null,
          })
          .where(eq(forkSpawnAttempts.attemptId, attempt.attemptId));
        await tx
          .update(agents)
          .set({
            ...endedSpawnReservationValues(),
            state: "errored",
            pid: null,
            forkCleanupAttemptId: null,
            ...clearResourceUsageOnProcessChange({ pid: null }),
            intentionalStopAt: dbNow(),
            stopReason: FORK_SETUP_FAILED_STOP_REASON,
            ...stoppedAtFor("errored"),
            ...runningTimeFor("errored"),
          })
          .where(
            and(
              eq(agents.id, attempt.agentId),
              eq(agents.executionGeneration, attempt.generation),
              eq(agents.turnIncarnationId, attempt.incarnation),
            ),
          );
        if (runtimeId !== null)
          removals.push({ runtimeId, agentId: attempt.agentId, scope: "agent" });
      }
      await requestAgentDataRemoval(tx, removals);
      if (active.length) {
        await declareTaskEntitySources(tx, effect.taskId, ["fork_spawn_attempts", "agents"]);
        if (runtimeId) await requestRuntimeSlotWake(tx, runtimeId);
      }
    }
    const receipt = `fork-failed:${effect.id}`;
    const [prior] = await tx
      .select({ id: events.id })
      .from(events)
      .where(and(eq(events.taskId, effect.taskId), eq(events.dedupeKey, receipt)))
      .limit(1);
    if (prior || demand.assignerAgentId === undefined) return null;
    const names = failedWireNames ?? (demand.batch ?? []).map((target) => target.wireName);
    const text = formatForkFailureNotice({
      failedWireNames: names,
      error,
      sourceAssignmentUndelivered: demand.sourceAssignment !== undefined,
    });
    const inserted = await insertTaskEventRowIfAbsent(tx, {
      taskId: effect.taskId,
      agentId: demand.assignerAgentId,
      eventType: "SystemInput",
      source: "system",
      dedupeKey: receipt,
      payload: { type: "SystemInput", kind: "fork_failure_notice", text },
    });
    if (!inserted.inserted) return null;
    await insertPendingAgentInput(
      tx,
      {
        id: ulid(),
        taskId: effect.taskId,
        targetAgentId: demand.assignerAgentId,
        payload: text,
        kind: "fork_failure_notice",
        notificationId: receipt,
      },
      { coveredByEventId: inserted.row.id },
      { ignoreConflict: true },
    );
    return inserted.row;
  });
  if (event === "cancelled") return;
  for (const target of demand.batch ?? []) {
    const [row] = await db.select().from(agents).where(eq(agents.id, target.agentId)).limit(1);
    if (
      row?.state === "unknown" &&
      row.pid === null &&
      row.forkCleanupAttemptId === null &&
      row.intentionalStopAt === null
    )
      await markForkSetupFailed(db, effect.taskId, row.id);
  }
  if (event) await eventsPublishInsertedTaskEvent(db, event);

  if (demand.assignerAgentId !== undefined)
    await deliveryRequestPendingInputDrain(db, demand.assignerAgentId, { kind: "ensure" });
}

/** A fork that never reached the runtime: errored and deliberately stopped, so nothing restarts it. */
export async function markForkSetupFailed(
  db: AppDb,
  taskId: string,
  forkId: number,
  removalError?: string,
): Promise<void> {
  await commitOptionalTaskCardMutation(
    db,
    { taskId, writerKind: "agent", signals: [{ tag: "agentChanged" }, { tag: "taskChanged" }] },
    async (tx) => {
      if (await readTaskExecutionPaused(tx, { taskId, agentId: forkId }))
        return { changed: false, value: undefined };
      const [owner] = await tx
        .select({ runtimeId: agents.runtimeId })
        .from(agents)
        .where(and(eq(agents.id, forkId), eq(agents.taskId, taskId), eq(agents.state, "unknown")))
        .for("update");
      if (!owner) return { changed: false, value: undefined };
      const [cancelled] = await tx
        .select({ id: forkSpawnAttempts.attemptId })
        .from(forkSpawnAttempts)
        .innerJoin(
          agents,
          and(
            eq(agents.id, forkSpawnAttempts.agentId),
            eq(agents.executionGeneration, forkSpawnAttempts.generation),
            eq(agents.turnIncarnationId, forkSpawnAttempts.incarnation),
          ),
        )
        .where(and(eq(agents.id, forkId), eq(forkSpawnAttempts.state, "cancelled")))
        .limit(1);
      if (cancelled) return { changed: false, value: undefined };
      const rows = await tx
        .update(agents)
        .set({
          ...endedSpawnReservationValues(),
          state: "errored",
          forkCleanupAttemptId: null,
          pid: null,
          intentionalStopAt: new Date(),
          ...clearResourceUsageOnProcessChange({ pid: null }),
          stopReason: FORK_SETUP_FAILED_STOP_REASON,
          ...(removalError === undefined
            ? {}
            : { errorType: "spawn_failed", lastErrorMessage: removalError }),
          ...stoppedAtFor("errored"),
        })
        .where(and(eq(agents.id, forkId), eq(agents.state, "unknown")))
        .returning({ id: agents.id });
      if (rows.length > 0 && owner.runtimeId !== null)
        await requestAgentDataRemoval(tx, [
          { runtimeId: owner.runtimeId, agentId: forkId, scope: "agent" },
        ]);
      return { changed: rows.length > 0, value: undefined };
    },
  );
}

/**
 * Add fresh, clean-context worker instances to the task. The clean-slate sibling
 * of {@link mcpForkAgent}: instead of cloning a source worker's CLI conversation,
 * it spawns N brand-new instances of a workflow role (selected by slug), each with
 * a fresh session (no `forkFrom`), its own branch, and a standard assignment.
 *
 * Unlike fork there is no live-JSONL read race, so this does NOT require any
 * reference agent to be idle — other instances of the role keep working while the
 * fresh ones take on a self-contained job (e.g. a lint fix that doesn't need the
 * overloaded agent's context).
 *
 * Mirrors fork's validation / atomic-insert / partial-failure structure. The spawn
 * itself reuses {@link respawnAgent} (the normal no-`forkFrom` worker spawn path)
 * and the assignment reuses {@link mcpAssign} so a new worker's first input is
 * byte-for-byte identical to any general worker assignment.
 */
interface AddWorkerContext {
  taskId: string;
  role: "coordinator";
  isGoalie: boolean;
  session: ResolvedMcpSession;
}

/**
 * Per-item failures a spawn loop swallowed so the other items could proceed.
 * Never serialized to the wire: the MCP handler lifts it into span metadata so
 * the tool span ends `ERROR` with the original Postgres cause attached, and the
 * result the agent reads keeps only the per-item `error` strings.
 */
export interface SpawnLoopFailure {
  failure?: { message: string; error: Error };
}

function spawnLoopFailure(
  noun: string,
  items: readonly { agent_id: string; status: "spawned" | "failed" | "waiting" }[],
  errors: readonly Error[],
): SpawnLoopFailure {
  const [first] = errors;
  if (first === undefined) return {};
  const failed = items.filter((item) => item.status === "failed").map((item) => item.agent_id);
  return {
    failure: {
      message: `${String(failed.length)} ${noun}(s) failed: ${failed.join(", ")}`,
      error: first,
    },
  };
}

async function addWorkerForContext(
  db: AppDb,
  context: AddWorkerContext,
  input: {
    agent_id: string;
    n: number;
    assignments: string[];
  },
): Promise<
  {
    workers: { agent_id: string; status: "spawned" | "failed"; error?: string }[];
  } & SpawnLoopFailure
> {
  // Validate n and assignments (parity with fork_agent)
  if (!Number.isInteger(input.n) || input.n < 1 || input.n > 8) {
    throw new McpToolError("n must be an integer between 1 and 8");
  }
  if (!Array.isArray(input.assignments) || input.assignments.length !== input.n) {
    throw new McpToolError("assignments must be an array with exactly n entries");
  }
  for (const a of input.assignments) {
    if (typeof a !== "string" || a.trim().length === 0) {
      throw new McpToolError("each assignment must be a non-empty string");
    }
  }

  // Load task + workflow + project
  const taskRows = await db.select().from(tasks).where(eq(tasks.id, context.taskId)).limit(1);
  const task = taskRows[0];
  if (!task) throw new McpToolError("task not found");
  if (!task.workflowId) throw new McpToolError("task has no workflow — no worker roles to add");

  const wfRows = await db
    .select()
    .from(workflows)
    .where(eq(workflows.id, task.workflowId))
    .limit(1);
  const wf = wfRows[0];
  if (!wf) throw new McpToolError("workflow not found");

  const projRows = await db.select().from(projects).where(eq(projects.id, task.projectId)).limit(1);
  const proj = projRows[0];
  if (!proj) throw new McpToolError("project not found");

  // The new workers take the role of a worker agent already on the task: every
  // workflow worker role is precreated and every user-added role joins as a row.
  const sourceAgentId = await resolveTaskAgentIdFromHandle(db, context.taskId, input.agent_id);
  const [source] = await db
    .select({ wireName: agents.wireName, role: roles })
    .from(agents)
    .innerJoin(roles, eq(roles.id, agents.roleId))
    .where(eq(agents.id, sourceAgentId))
    .limit(1);
  if (!source) throw new McpToolError("agent not found");
  const workerRole = source.role;
  if (
    source.wireName === COORDINATOR_WIRE_NAME ||
    workerRole.id === wf.coordinatorRoleId ||
    workerRole.id === proj.managerRoleId ||
    workerRole.isValidator
  ) {
    throw new McpToolError(
      `@${source.wireName} is not a worker; add_worker takes a worker's wire name`,
    );
  }
  const workerSlug = roleSlug(workerRole.name);
  const workerAgentConfig = resolveWorkerAgentConfig(
    task.workerAgentOverrides,
    wf.agentOverrides,
    workerRole.id,
    workerRole.agent,
  );
  const insertWorkerRow = async (tx: Tx, meta: { wireName: string; instanceIndex: number }) => {
    const [currentTask] = await tx.select().from(tasks).where(eq(tasks.id, task.id)).limit(1);
    if (!currentTask) throw new McpToolError("task not found");
    const workerExecution = await resolveNewAgentExecutionTarget(
      tx,
      currentTask.projectId,
      workerRole.id,
      currentTask.codeTarget ? "required" : currentTask.deliveryCode,
      currentTask,
    );
    await assertForkConfigAvailable(tx, task, workerAgentConfig);
    const rows = await tx
      .insert(agents)
      .values({
        taskId: context.taskId,
        roleId: workerRole.id,
        state: "unknown",
        agentConfig: workerAgentConfig,
        worktreePath: "",
        branchName: "",
        wireName: meta.wireName,
        instanceIndex: meta.instanceIndex,
        executionRepo: workerExecution.snapshot,
        executionProjectId: workerExecution.snapshot.projectId,
      })
      .returning();
    const row = rows[0];
    if (!row) throw new McpToolError("internal: agent insert returned no row");
    await appendAgentCreatedBaseline(tx, {
      taskId: context.taskId,
      agentId: row.id,
      executionGeneration: row.executionGeneration,
      source: "system",
    });
    return row;
  };

  // Each new instance starts with a clean session. Wire-name collisions fail the call.
  const workers: { agent_id: string; status: "spawned" | "failed"; error?: string }[] = [];
  const failures: Error[] = [];
  const nameCollision = () =>
    new McpToolError(
      "could not allocate worker names — a concurrent add may be in progress; retry",
    );

  // MCP path: `mcpAssign` commits the first input with the worker and defers
  // its capability check until this transaction commits. A dead target then
  // gets its durable spawn owner and runtime dispatch on the root handle,
  // after this body releases the task lock.
  //
  // One savepoint per worker: a failed worker rolls back completely and is
  // reported `failed`; the others still commit.
  const session = context.session;
  await withDeferredSpawnDispatch(db, () =>
    withNotificationPublicationTransaction(db, async (tx) => {
      if (context.isGoalie) {
        // The goal row is where every admission that adds or revives a goal
        // agent serializes (`openRound`, the deferred-pass promoter, this),
        // so the count below cannot go stale before these rows commit. The
        // count includes spawn-reserved rows, so two calls in a row both see
        // the earlier one's workers. Reject, never truncate, so the goalie
        // sees the limit.
        await tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.id, context.taskId))
          .for(TASK_ROW_LOCK)
          .limit(1);
        const live = await liveGoalAgentIds(tx, context.taskId);
        const refusal = goalAgentCapRefusal(live.length, input.n);
        if (refusal !== null) throw new McpToolError(refusal);
      }
      for (let i = 0; i < input.n; i++) {
        let wireName = workerSlug;
        const assignmentText = input.assignments[i];
        if (assignmentText === undefined) throw new McpToolError("internal: assignment missing");
        try {
          const result = await withDeferredSpawnScope(() =>
            tx.transaction(async (sp) => {
              const [lockedTask] = await sp
                .select({ id: tasks.id })
                .from(tasks)
                .where(eq(tasks.id, context.taskId))
                .for(TASK_ROW_LOCK)
                .limit(1);
              const [lifecycle] = await sp
                .select({ phase: taskStates.phase })
                .from(taskStates)
                .where(eq(taskStates.taskId, context.taskId))
                .for("update")
                .limit(1);
              if (
                lockedTask === undefined ||
                lifecycle === undefined ||
                lifecycle.phase === "setup" ||
                lifecycle.phase === "assess" ||
                lifecycle.phase === "closed"
              ) {
                throw new McpToolError("task phase does not permit spawning a worker");
              }
              const [maxRow] = await sp
                .select({ base: max(agents.instanceIndex) })
                .from(agents)
                .where(and(eq(agents.taskId, context.taskId), eq(agents.roleId, workerRole.id)));
              const instanceIndex = (maxRow?.base ?? 0) + 1;
              wireName = roleAgentWireName(workerSlug, instanceIndex);
              await insertWorkerRow(sp, { wireName, instanceIndex });
              // Standard assignment — identical to a general worker (assignment
              // todo + formatAssignmentLine payload, via deliverOrQueueToAgent).
              // eslint-disable-next-line @typescript-eslint/no-restricted-types -- Drizzle transactions intentionally omit only the root handle's $client marker.
              await mcpAssign(sp as unknown as AppDb, session, {
                agent_id: wireName,
                content: assignmentText,
              });
              return {
                agent_id: wireName,
                status: "spawned" as const,
              };
            }),
          );
          workers.push({ agent_id: result.agent_id, status: result.status });
        } catch (err) {
          if (err instanceof Error && isUniqueViolation(err)) throw nameCollision();
          console.error(
            `[add_worker] worker ${wireName} on task ${context.taskId} failed:`,
            describeErrorForLog(err),
          );
          failures.push(asError(err));
          workers.push({
            agent_id: wireName,
            status: "failed",
            error: describeErrorForAgent(err),
          });
        }
      }
    }),
  );

  // Surface the new rows (and any post-commit spawn state) in the UI right away.
  await publishCommittedTaskMutationWithoutPreImage(db, {
    taskId: context.taskId,
    signals: [{ tag: "agentChanged" }, { tag: "taskChanged" }],
  });

  return { workers, ...spawnLoopFailure("worker", workers, failures) };
}

export async function mcpAddWorker(
  db: AppDb,
  session: ResolvedMcpSession,
  input: { agent_id: string; n: number; assignments: string[] },
) {
  if (session.role !== "coordinator") throw new McpToolError("coordinator only");
  return addWorkerForContext(
    db,
    { taskId: session.taskId, role: "coordinator", isGoalie: session.isGoalie, session },
    input,
  );
}

export async function recordPlanRejection(
  db: AppDb,
  opts: {
    taskId: string;
    planId: string;
    commandId: string;
    validationRoundId?: string | null;
    ingress: "browser" | "slack" | "mcp_agent";
    userId?: string;
    deliveryPayload: string;
    feedbackPreview?: string;
    feedback?: string;
    authorControlledMarkdown?: string;
    authorControlledActor?: WireframeCitationActor;
    /**
     * Browser rejections grant the task the documents `authorControlledMarkdown`
     * cites, as chat does. Needs `userId`.
     */
    grantsDocuments?: boolean;
    prepareParentTaskRefs?: (tx: Tx) => Promise<PreparedParentAgentTaskRefs | undefined>;
    commentCount?: number;
    /** The region comments, stored on the audit event for the transcript. */
    comments?: readonly PlanCommentRecord[];
    parentAdmissionId?: string;
    beforeTaskLock?: (tx: Tx) => Promise<void>;
    afterTaskLock?: (tx: Tx) => void | Promise<void>;
    /** Browser feedback routes agent mentions like task chat; validators only join. */
    mentionRoute?: TextMentionRoute;
  },
): Promise<{ won: boolean; replayed: boolean }> {
  // Agent decisions share the verdict transcript but do not confer a human reset.
  const humanUserId =
    opts.authorControlledActor === undefined || opts.authorControlledActor.kind === "human"
      ? opts.userId
      : undefined;
  const stateBefore = await readPlanState(db, opts.taskId);
  if (stateBefore?.currentPlanId !== opts.planId) {
    throw new McpToolError("plan is no longer the current plan");
  }
  const validationRoundId = stateBefore.activePlanValidationRoundId;
  if (validationRoundId !== null && opts.validationRoundId !== validationRoundId) {
    throw new McpToolError("plan validation round witness is stale");
  }
  const coordinatorCandidate = await getCoordinatorAgentForTask(db, opts.taskId);
  const [existingCommand] = await db
    .select({ id: events.id })
    .from(events)
    .where(
      and(eq(events.taskId, opts.taskId), eq(events.dedupeKey, `plan-reject:${opts.commandId}`)),
    )
    .limit(1);
  const humanText =
    opts.grantsDocuments && humanUserId && opts.authorControlledMarkdown !== undefined
      ? { userId: humanUserId, taskId: opts.taskId, markdown: opts.authorControlledMarkdown }
      : null;
  if (
    existingCommand === undefined &&
    opts.authorControlledMarkdown !== undefined &&
    !humanText &&
    !opts.prepareParentTaskRefs
  ) {
    await withNotificationPublicationTransaction(db, (tx) =>
      validateWireframeReferencesInTransaction(tx, {
        kind: "author_controlled_wireframe_text",
        markdown: opts.authorControlledMarkdown ?? "",
        taskId: opts.taskId,
        actor: opts.authorControlledActor ?? { kind: "human", userId: opts.userId ?? "" },
      }),
    );
  }
  interface RejectionLock {
    plan: typeof plans.$inferSelect;
    cancellation: LockedValidationCancellation | null;
    questionClosure: Awaited<ReturnType<typeof buildPendingUserQuestionClosure>>;
    coordinator: typeof agents.$inferSelect | null;
  }
  let rejectionCancellation: LockedValidationCancellation | null = null;
  // Assigned per transaction attempt: only the committed one publishes.
  let attachments = emptyHumanTextAttachments();
  let parentTaskRefs: PreparedParentAgentTaskRefs | undefined;
  let documentGrants: ParentAgentDocumentGrants | null = null;
  const rejection = await runTaskOwnerLifecycleMutation<
    RejectionLock,
    {
      closedQuestions: number;
      validationOwnerTaskIds: string[];
      cancelledPassEvents: NonNullable<Awaited<ReturnType<typeof insertTaskEventRow>>>[];
      auditEvent: NonNullable<Awaited<ReturnType<typeof insertTaskEventRow>>>;
      systemInputEvent: Awaited<ReturnType<typeof insertTaskEventRow>> | null;
    },
    { type: "PlanRejected"; cycle: number; planId: string }
  >(db, {
    taskId: opts.taskId,
    commandId: opts.commandId,
    dedupeKey: `plan-reject:${opts.commandId}`,
    source: "user",
    payload: (state) => ({
      type: "PlanRejected",
      command: browserCommandMetadata(opts.commandId),
      cycle: state.cycle,
      planId: opts.planId,
    }),
    precedingFacts: (state) =>
      state.activePlanValidationRoundId === null
        ? []
        : [
            {
              dedupeKey: `plan-reject:${opts.commandId}:cancel:${state.activePlanValidationRoundId}`,
              source: "system" as const,
              payload: {
                type: "PlanValidationCancelled" as const,
                cycle: state.cycle,
                planId: opts.planId,
                roundId: state.activePlanValidationRoundId,
              },
            },
          ],
    exactAgentIds: coordinatorCandidate ? [coordinatorCandidate.id] : [],
    beforeTaskLock: async (tx) => {
      parentTaskRefs = await opts.prepareParentTaskRefs?.(tx);
      await opts.beforeTaskLock?.(tx);
      const request: ValidationCancellationRequest | null =
        validationRoundId === null
          ? null
          : {
              roundId: validationRoundId,
              target: { kind: "plan", taskId: opts.taskId, planId: opts.planId },
              reason: "Validation cancelled because the current plan was rejected explicitly.",
              policy: "plan_decision_exact_round",
            };
      const hints =
        humanText && request
          ? { request, owners: await readValidationCancellationOwnerHints(tx, request) }
          : undefined;
      if (humanText)
        await prepareHumanTextReferencesInTransaction(tx, humanText, {
          extraTaskIds: hints?.owners.prefixTaskIds,
        });
      rejectionCancellation = request
        ? await discoverAndLockValidationCancellation(
            tx,
            request,
            hints ? await prelockValidationCancellationOwners(tx, request, { hints }) : undefined,
          )
        : null;
    },
    lockOwners: async (tx, context) => {
      await opts.afterTaskLock?.(tx);
      if (context.state.phase !== "plan" || context.state.currentPlanId !== opts.planId) {
        throw new McpToolError("plan is no longer the current plan");
      }
      const [plan] = await tx
        .select()
        .from(plans)
        .where(and(eq(plans.taskId, opts.taskId), eq(plans.id, opts.planId)))
        .for("update")
        .limit(1);
      if (plan?.approvalStatus !== "pending") {
        throw new McpToolError("current plan is not pending approval");
      }
      if (context.state.activePlanValidationRoundId !== validationRoundId) {
        throw new McpToolError("plan validation round witness is stale");
      }
      const cancellation = rejectionCancellation;
      if (validationRoundId !== null && cancellation === null) {
        throw new McpToolError("plan validation round witness is stale");
      }
      // Read the verdict's launch policy from the exact coordinator row held by the lifecycle writer.
      const coordinator = coordinatorCandidate
        ? ((
            await tx
              .select()
              .from(agents)
              .where(and(eq(agents.id, coordinatorCandidate.id), eq(agents.taskId, opts.taskId)))
              .limit(1)
          )[0] ?? null)
        : null;
      if (coordinatorCandidate && coordinator === null)
        throw new McpToolError("coordinator owner changed");
      const now = new Date();
      const questionClosure = await buildPendingUserQuestionClosure(
        tx,
        opts.taskId,
        context.state,
        USER_QUESTION_SUPERSEDED_BY_PLAN_REJECTION,
        now,
      );
      return {
        snapshot: {
          currentPlanId: plan.id,
          activePlanValidationRoundId: context.state.activePlanValidationRoundId,
          currentResultId: null,
          currentResultAttemptId: null,
          activeResultValidationRoundId: context.state.activeResultValidationRoundId,
          currentRepositoryHead: null,
        },
        locked: { plan, cancellation, questionClosure, coordinator },
      };
    },
    onApplied: async (tx, _event, context) => {
      const { coordinator } = context.locked;
      const now = new Date();
      attachments = emptyHumanTextAttachments();
      const admission = await validateParentAgentTaskRefsInTransaction(
        tx,
        parentTaskRefs,
        opts.taskId,
      );
      if (opts.authorControlledMarkdown !== undefined && opts.grantsDocuments && humanUserId) {
        attachments = await attachHumanTextReferencesInTransaction(
          tx,
          {
            userId: humanUserId,
            taskId: opts.taskId,
            markdown: opts.authorControlledMarkdown,
          },
          { deferNotices: true },
        );
      } else if (opts.authorControlledMarkdown !== undefined) {
        await associateWireframeReferencesInTransaction(tx, {
          kind: "author_controlled_wireframe_text",
          markdown: opts.authorControlledMarkdown,
          taskId: opts.taskId,
          actor: opts.authorControlledActor ?? { kind: "human", userId: opts.userId ?? "" },
          preparedWireframeCitations: admission?.preparedWireframeCitations,
          preparedWireframeCitationsOnly: opts.prepareParentTaskRefs !== undefined,
        });
      }
      documentGrants = await applyParentAgentTaskRefsInTransaction(tx, admission);
      const recorded: { systemInput: Awaited<ReturnType<typeof insertTaskEventRow>> | null } = {
        systemInput: null,
      };
      let cancelledPassEvents: NonNullable<Awaited<ReturnType<typeof insertTaskEventRow>>>[] = [];
      if (context.locked.cancellation !== null) {
        await applyLockedValidationCancellation(tx, context.locked.cancellation, now);
        cancelledPassEvents = await insertValidationCancelledEvents(
          tx,
          context.locked.cancellation,
        );
      }
      await applyTaskOwnerMutations(tx, context.task, [
        ...context.locked.questionClosure.mutations,
        {
          ownerKind: "plan",
          ownerId: opts.planId,
          expected: {
            approvalStatus: "pending",
            updatedAt: context.locked.plan.updatedAt,
          },
          changes: { approvalStatus: "rejected", updatedAt: now },
        },
        ...(coordinator === null
          ? []
          : [
              ...(coordinator.state === "dreaming"
                ? [
                    {
                      ownerKind: "agent" as const,
                      ownerId: coordinator.id,
                      expected: {
                        state: coordinator.state,
                        stoppedAt: coordinator.stoppedAt,
                        runningMs: coordinator.runningMs,
                        runningSince: coordinator.runningSince,
                      },
                      changes: {
                        state: "idle" as const,
                        stoppedAt: null,
                        runningMs: coordinator.runningMs,
                        runningSince: null,
                      },
                    },
                  ]
                : []),
            ]),
      ]);
      await armQuestionMirrorSettlements(tx, {
        taskId: opts.taskId,
        cycle: context.state.cycle,
        questionIds: context.locked.questionClosure.todoClosures.map((closure) => closure.todoId),
      });
      const coveredAttachmentNotices = await reserveHumanTextAttachmentNoticesInTransaction(
        tx,
        attachments,
        coordinator ? { targetAgentId: coordinator.id, text: opts.deliveryPayload } : undefined,
      );
      if (coordinator) {
        const inserted = await insertPendingAgentInput(
          tx,
          {
            id: opts.parentAdmissionId
              ? childAdmissionMarker(opts.parentAdmissionId, `plan-rejection:${opts.commandId}`)
                  .dedupeKey
              : `plan-rejection:${opts.commandId}`,
            taskId: opts.taskId,
            targetAgentId: coordinator.id,
            payload: opts.deliveryPayload,
            coveredAttachmentNotices,
            kind: "plan_verdict",
            refId: opts.planId,
            triggeringEventId: _event.id,
            notificationId: opts.parentAdmissionId
              ? childAdmissionMarker(opts.parentAdmissionId, `plan-rejection:${opts.commandId}`)
                  .dedupeKey
              : `plan-rejection:${opts.commandId}`,
          },
          { emit: { kind: "plan_verdict" } },
        );
        recorded.systemInput = inserted.event ?? null;
      }
      const auditEvent = await insertTaskEventRow(tx, {
        taskId: opts.taskId,
        agentId: null,
        eventType: "UserRejectPlan",
        source: "user",
        payload: {
          type: "UserRejectPlan",
          ...(opts.ingress === "browser" && opts.commandId ? { commandId: opts.commandId } : {}),
          userId: humanUserId ?? "unknown",
          planId: opts.planId,
          feedbackPreview: opts.feedbackPreview ?? "Plan rejected.",
          ...(opts.feedback ? { feedback: opts.feedback } : {}),
          ...(opts.commentCount ? { commentCount: opts.commentCount } : {}),
          ...(opts.comments?.length
            ? {
                comments: opts.comments.map((c) => ({
                  quote: c.quote,
                  body: c.body,
                  ...regionCommentLines(c),
                })),
              }
            : {}),
        },
      });
      if (!auditEvent) throw new Error("Plan rejection audit insert returned no row");
      if (humanUserId)
        await recordHumanTaskAction(tx, {
          taskId: opts.taskId,
          userId: humanUserId,
          task: context.task,
          mentionSource: {
            markdown: [
              opts.feedback ?? "",
              ...(opts.comments ?? []).map((comment) => comment.body),
            ],
          },
        });
      if (opts.mentionRoute && humanUserId)
        await admitAndArmTextMentions(tx, {
          taskId: opts.taskId,
          cycle: context.state.cycle,
          eventId: _event.id,
          commandId: opts.commandId,
          userId: humanUserId,
          route: opts.mentionRoute,
          surface: "plan_rejection",
          validation: "join_only",
        });
      if (coordinator && !recorded.systemInput) {
        throw new Error("Plan rejection system input insert returned no row");
      }
      return {
        value: {
          closedQuestions: context.locked.questionClosure.mutations.length,
          validationOwnerTaskIds:
            context.locked.cancellation?.validatorAgents.map((agent) => agent.taskId) ?? [],
          cancelledPassEvents,
          auditEvent,
          systemInputEvent: recorded.systemInput,
        },
        compatibilityPatch: {
          ...context.locked.questionClosure.patch,
          activePlanValidationRoundId: null,
          activeResultValidationRoundId: null,
        },
        effects: [
          ...(coordinator === null
            ? []
            : [
                {
                  kind: "agent_spawn_request" as const,
                  target: agentSpawnRepairTarget({
                    agentId: coordinator.id,
                    executionGeneration: coordinator.executionGeneration,
                  }),
                  payload: {
                    restartBudget: humanUserId
                      ? "manual_reset"
                      : automaticRestartBudget(coordinator),
                    purpose: "pending_input",
                  } as const,
                },
              ]),
        ],
      };
    },
  });
  if (rejection.replayed) {
    if (coordinatorCandidate) {
      const agentId = coordinatorCandidate.id;
      runAfterCommit(db, "plan feedback drain", async (db) => {
        await requestPendingInputDrain(db, agentId, { kind: "dispatch" });
      });
    }
    return { won: false, replayed: true };
  }
  // Insertion order, and it matters: a client that receives a newer row and
  // drops the connection before the next publish reconnects at that higher
  // id, and every older row is below that cursor for good.
  await publishHumanTextAttachments(db, attachments);
  await publishParentAgentDocumentGrants(db, documentGrants);
  await publishInsertedTaskEventsInOrder(db, [
    rejection.value.systemInputEvent,
    rejection.value.auditEvent,
    ...rejection.value.cancelledPassEvents,
  ]);
  if (coordinatorCandidate) {
    const agentId = coordinatorCandidate.id;
    runAfterCommit(db, "plan feedback drain", async (db) => {
      await requestPendingInputDrain(db, agentId, { kind: "dispatch" });
    });
  }
  if (rejection.value.closedQuestions > 0) {
    await publishCommittedTaskMutationWithoutPreImage(db, {
      taskId: opts.taskId,
      signals: [{ tag: "userQuestionChanged" }, { tag: "todoChanged" }],
    });
  }
  await publishValidationCancellationOwnerTasks(db, rejection.value.validationOwnerTaskIds, [
    opts.taskId,
  ]);
  return { won: true, replayed: false };
}
interface PlanApprovalOptions {
  beforeTaskLock?: (tx: Tx) => Promise<void>;
  taskId: string;
  planId: string;
  userId: string;
  commandId?: string;
  validationRoundId?: string | null;
  ingress?: "browser" | "slack";
  afterPrecedenceLock?: (tx: Tx) => void | Promise<void>;
}

/** Advisory routing and lock discovery; canonical writers recheck every owner. */
export async function preparePlanApproval(db: AppDb, opts: PlanApprovalOptions) {
  return withReadConnection(db, async (db) => {
    const stateBefore = await readPlanState(db, opts.taskId);
    if (stateBefore?.currentPlanId !== opts.planId) {
      throw new McpToolError("plan is no longer the current plan");
    }
    const [latestRound] = await db
      .select({ id: validationRounds.id })
      .from(validationRounds)
      .where(
        and(
          eq(validationRounds.taskId, opts.taskId),
          eq(validationRounds.targetKind, "plan"),
          eq(validationRounds.planId, opts.planId),
        ),
      )
      .orderBy(desc(validationRounds.openedAt), desc(validationRounds.id))
      .limit(1);
    if (latestRound && stateBefore.activePlanValidationRoundId === null) {
      const gate =
        opts.validationRoundId === latestRound.id
          ? await validationTargetPostCancellationGateState(db, {
              taskId: opts.taskId,
              roundId: latestRound.id,
              target: { targetKind: "plan", planId: opts.planId },
            })
          : await validationTargetGateState(db, {
              taskId: opts.taskId,
              roundId: latestRound.id,
              target: { targetKind: "plan", planId: opts.planId },
            });
      if (gate.refusalCode !== null) {
        throw new McpToolError(validationGateRefusalMessage("approve this plan", gate.refusalCode));
      }
    }
    const validationRoundId = stateBefore.activePlanValidationRoundId;
    if (validationRoundId !== null && opts.validationRoundId !== validationRoundId) {
      throw new McpToolError("plan validation round witness is stale");
    }
    const coordinator = await getCoordinatorAgentForTask(db, opts.taskId);
    return {
      validationRoundId,
      coordinator,
      combineRelease:
        stateBefore.goalTaskId === null &&
        stateBefore.activePlanValidationRoundId === null &&
        stateBefore.activeResultValidationRoundId === null &&
        coordinator !== null &&
        coordinator.state !== "unknown" &&
        coordinator.state !== "errored",
    };
  });
}

/**
 * Record a plan's approval: mark it `approved`, clear the awaiting-approval
 * cache entry, close any user questions superseded by the approval, and
 * append the `UserApprovePlan` event. Does NOT wake the coordinator or flip
 * task status — see {@link releaseApprovedPlan} for that half. Split so the
 * scheduler can drive each half independently: a scheduler-parked task
 * (`planning`, plan already approved by the user) only needs
 * `releaseApprovedPlan` once a dispatch slot frees up.
 */
async function recordPlanApprovalInBoundary(
  db: AppDb,
  opts: PlanApprovalOptions,
  authority?: SessionAuthority,
  armReleaseEffect = true,
  preparation?: Awaited<ReturnType<typeof preparePlanApproval>>,
): Promise<void> {
  const commandId = opts.commandId ?? `approve-plan:${opts.planId}`;
  if (authority) {
    const admitted = await authority.runFenced(db, () => Promise.resolve(true));
    if (!admitted) throw new SessionSupersededError();
  }
  const { validationRoundId, coordinator } = preparation ?? (await preparePlanApproval(db, opts));
  const exactAgentIds: number[] = [];
  if (coordinator) exactAgentIds.push(coordinator.id);
  interface ApprovalLock {
    plan: typeof plans.$inferSelect;
    cancellation: LockedValidationCancellation | null;
    questionClosure: Awaited<ReturnType<typeof buildPendingUserQuestionClosure>>;
  }
  let approvalCancellation: LockedValidationCancellation | null = null;
  const approval = await runTaskOwnerLifecycleMutation<
    ApprovalLock,
    {
      closedQuestions: number;
      validationOwnerTaskIds: string[];
      cancelledPassEvents: NonNullable<Awaited<ReturnType<typeof insertTaskEventRow>>>[];
      auditEvent: NonNullable<Awaited<ReturnType<typeof insertTaskEventRow>>> | null;
    },
    { type: "PlanApproved"; cycle: number; planId: string }
  >(db, {
    taskId: opts.taskId,
    commandId,
    dedupeKey: `plan-approve:${commandId}`,
    source: opts.ingress ? "user" : "system",
    payload: (state) => ({
      type: "PlanApproved",
      command: browserCommandMetadata(commandId),
      cycle: state.cycle,
      planId: opts.planId,
    }),
    precedingFacts: (state) =>
      state.activePlanValidationRoundId === null
        ? []
        : [
            {
              dedupeKey: `plan-approve:${commandId}:cancel:${state.activePlanValidationRoundId}`,
              source: "system" as const,
              payload: {
                type: "PlanValidationCancelled" as const,
                cycle: state.cycle,
                planId: opts.planId,
                roundId: state.activePlanValidationRoundId,
              },
            },
          ],
    exactAgentIds,
    beforeTaskLock: async (tx) => {
      await opts.beforeTaskLock?.(tx);
      if (validationRoundId === null) return;
      approvalCancellation = await discoverPlanDecisionValidationCancellation(tx, {
        roundId: validationRoundId,
        target: { kind: "plan", taskId: opts.taskId, planId: opts.planId },
        reason: "Validation cancelled because the current plan was approved explicitly.",
      });
    },
    lockOwners: async (tx, context) => {
      await opts.afterPrecedenceLock?.(tx);
      if (context.state.phase !== "plan" || context.state.currentPlanId !== opts.planId) {
        throw new McpToolError("plan is no longer the current plan");
      }
      const [plan] = await tx
        .select()
        .from(plans)
        .where(and(eq(plans.taskId, opts.taskId), eq(plans.id, opts.planId)))
        .for("update")
        .limit(1);
      if (!plan) throw new McpToolError("current plan not found");
      if (plan.approvalStatus !== "pending") {
        throw new McpToolError("current plan is not pending approval");
      }
      if (context.state.activePlanValidationRoundId !== validationRoundId) {
        throw new McpToolError("plan validation round witness is stale");
      }
      const cancellation = approvalCancellation;
      if (validationRoundId !== null && cancellation === null) {
        throw new McpToolError("plan validation round witness is stale");
      }
      const gate =
        cancellation === null
          ? await (async () => {
              const [round] = await tx
                .select({ id: validationRounds.id })
                .from(validationRounds)
                .where(
                  and(
                    eq(validationRounds.taskId, opts.taskId),
                    eq(validationRounds.targetKind, "plan"),
                    eq(validationRounds.planId, opts.planId),
                  ),
                )
                .orderBy(desc(validationRounds.openedAt), desc(validationRounds.id))
                .limit(1);
              if (!round) return null;
              return opts.validationRoundId === round.id
                ? validationTargetPostCancellationGateState(tx, {
                    taskId: opts.taskId,
                    roundId: round.id,
                    target: { targetKind: "plan", planId: opts.planId },
                  })
                : validationTargetGateState(tx, {
                    taskId: opts.taskId,
                    roundId: round.id,
                    target: { targetKind: "plan", planId: opts.planId },
                  });
            })()
          : await validationTargetPostCancellationGateState(tx, {
              taskId: opts.taskId,
              roundId: cancellation.round.id,
              target: { targetKind: "plan", planId: opts.planId },
              cancelledFindingIds: cancellation.findings.map((finding) => finding.id),
            });
      if (gate?.refusalCode) {
        throw new McpToolError(validationGateRefusalMessage("approve this plan", gate.refusalCode));
      }
      const now = new Date();
      const questionClosure = await buildPendingUserQuestionClosure(
        tx,
        opts.taskId,
        context.state,
        USER_QUESTION_SUPERSEDED_BY_PLAN_APPROVAL,
        now,
      );
      return {
        snapshot: {
          currentPlanId: plan.id,
          activePlanValidationRoundId: context.state.activePlanValidationRoundId,
          currentResultId: null,
          currentResultAttemptId: null,
          activeResultValidationRoundId: context.state.activeResultValidationRoundId,
          currentRepositoryHead: null,
        },
        locked: { plan, cancellation, questionClosure },
      };
    },
    onApplied: async (tx, _event, context) => {
      const now = new Date();
      let cancelledPassEvents: NonNullable<Awaited<ReturnType<typeof insertTaskEventRow>>>[] = [];
      if (context.locked.cancellation !== null) {
        await applyLockedValidationCancellation(tx, context.locked.cancellation, now);
        cancelledPassEvents = await insertValidationCancelledEvents(
          tx,
          context.locked.cancellation,
        );
      }
      await applyTaskOwnerMutations(tx, context.task, [
        ...context.locked.questionClosure.mutations,
        {
          ownerKind: "plan",
          ownerId: opts.planId,
          expected: {
            approvalStatus: "pending",
            updatedAt: context.locked.plan.updatedAt,
          },
          changes: { approvalStatus: "approved", updatedAt: now },
        },
      ]);
      await armQuestionMirrorSettlements(tx, {
        taskId: opts.taskId,
        cycle: context.state.cycle,
        questionIds: context.locked.questionClosure.todoClosures.map((closure) => closure.todoId),
      });
      await settleFindingsOnPlanApproval(tx, { taskId: opts.taskId });
      let auditEvent: NonNullable<Awaited<ReturnType<typeof insertTaskEventRow>>> | null = null;
      if (opts.userId.length > 0) {
        await recordHumanTaskAction(tx, {
          taskId: opts.taskId,
          userId: opts.userId,
          task: context.task,
        });

        const inserted = await insertTaskEventRow(tx, {
          taskId: opts.taskId,
          agentId: null,
          eventType: "UserApprovePlan",
          source: "user",
          payload: {
            type: "UserApprovePlan",
            userId: opts.userId,
            planId: opts.planId,
            ...((opts.ingress ?? "browser") === "browser" && opts.commandId
              ? { commandId: opts.commandId }
              : {}),
          },
        });
        if (!inserted) throw new Error("Plan approval audit insert returned no row");
        auditEvent = inserted;
      }
      return {
        value: {
          closedQuestions: context.locked.questionClosure.mutations.length,
          validationOwnerTaskIds:
            context.locked.cancellation?.validatorAgents.map((agent) => agent.taskId) ?? [],
          cancelledPassEvents,
          auditEvent,
        },
        compatibilityPatch: {
          ...context.locked.questionClosure.patch,
          activePlanValidationRoundId: null,
          activeResultValidationRoundId: null,
        },
        effects: armReleaseEffect
          ? [
              {
                kind: "approved_plan_release" as const,
                target: opts.planId,
                payload: { planId: opts.planId },
              },
            ]
          : [],
      };
    },
  });
  if (authority) {
    const admitted = await authority.runFenced(db, () => Promise.resolve(true));
    if (!admitted) return;
  }
  clearTaskAwaitingApproval(opts.taskId);
  if (!approval.replayed && approval.value.closedQuestions > 0) {
    await publishCommittedTaskMutationWithoutPreImage(db, {
      taskId: opts.taskId,
      signals: [{ tag: "userQuestionChanged" }, { tag: "todoChanged" }],
    });
  }
  // Insertion order: publishing a newer row ahead of an older one would let a
  // disconnect between the calls advance the client's cursor past a row it
  // never received.
  if (approval.replayed) return;
  await publishInsertedTaskEventsInOrder(db, [
    approval.value.auditEvent,
    ...approval.value.cancelledPassEvents,
  ]);
  await publishValidationCancellationOwnerTasks(db, approval.value.validationOwnerTaskIds, [
    opts.taskId,
  ]);
}

/** Record-only callers retain a durable release owner. */
export function recordPlanApproval(
  db: AppDb,
  opts: Parameters<typeof recordPlanApprovalInBoundary>[1],
  authority?: SessionAuthority,
): Promise<void> {
  return recordPlanApprovalInBoundary(db, opts, authority);
}

class SplitPlanApprovalRequired extends Error {}

/** Commit approval and direct release atomically when no split owners are required. */
export async function approvePlanAndRelease(
  db: AppDb,
  opts: Parameters<typeof recordPlanApprovalInBoundary>[1],
  preparation?: Awaited<ReturnType<typeof preparePlanApproval>>,
): Promise<void> {
  const prepared = preparation ?? (await preparePlanApproval(db, opts));
  const split = async () => {
    await recordPlanApprovalInBoundary(db, opts, undefined, true, prepared);
    await releaseApprovedPlan(db, { taskId: opts.taskId });
  };
  if (!prepared.combineRelease) return split();
  try {
    await withNotificationPublicationTransaction(db, async (tx) => {
      const owners = OwnerContext.open(tx);
      const task = await lockTaskOwnerRow(tx, owners, opts.taskId, "no_key_update");
      if (task?.goalTaskId !== null) throw new SplitPlanApprovalRequired();
      const state = await readPlanState(tx, opts.taskId);
      if (
        state?.activePlanValidationRoundId !== null ||
        state.activeResultValidationRoundId !== null
      )
        throw new SplitPlanApprovalRequired();
      const coordinator = await getCoordinatorAgentForTask(tx, opts.taskId);
      if (!coordinator || coordinator.state === "unknown" || coordinator.state === "errored")
        throw new SplitPlanApprovalRequired();
      // No provider/runtime wait occurs on this admitted branch. Both normal
      // writers still revalidate exact plan, question and process owners.
      // eslint-disable-next-line @typescript-eslint/no-restricted-types -- the DB-only writers share this exact owner transaction surface.
      const writer = tx as unknown as AppDb;
      await recordPlanApprovalInBoundary(writer, opts, undefined, false, {
        ...prepared,
        coordinator,
      });
      await releaseApprovedPlan(writer, { taskId: opts.taskId });
    });
  } catch (error) {
    if (!(error instanceof SplitPlanApprovalRequired)) throw error;
    // Routing can change between advisory preparation and the locked recheck.
    // Rediscover cancellation/agent owners before taking the split writer locks.
    await recordPlanApproval(db, opts);
    await releaseApprovedPlan(db, { taskId: opts.taskId });
  }
}

export interface GoaliePlanDecisionActor {
  goalTaskId: string;
  goalieAgentId: number;
  goalieExecutionGeneration: number;
}

async function assertGoaliePlanDecisionOwner(
  db: AppDb | Tx,
  input: { taskId: string; planId: string; actor: GoaliePlanDecisionActor },
): Promise<void> {
  const [owner] = await db
    .select({
      goalTaskId: tasks.goalTaskId,
      agentId: agents.id,
      executionGeneration: agents.executionGeneration,
    })
    .from(tasks)
    .innerJoin(
      agents,
      and(eq(agents.id, input.actor.goalieAgentId), eq(agents.taskId, input.actor.goalTaskId)),
    )
    .where(and(eq(tasks.id, input.taskId), eq(tasks.goalTaskId, input.actor.goalTaskId)))
    .limit(1);
  if ((await loadChildRouting(db, input.taskId)).contentRecipient !== "parent")
    throw new McpToolError("user-managed child: Plan approval belongs to members");
  const state = await readPlanState(db, input.taskId);
  if (
    owner?.goalTaskId !== input.actor.goalTaskId ||
    owner.executionGeneration !== input.actor.goalieExecutionGeneration ||
    state?.currentPlanId !== input.planId ||
    !GOALIE_PLAN_DECISION_GATES.has(state.planGate)
  ) {
    throw new McpToolError("goalie Plan approval authority is stale");
  }
}

/**
 * Gates at which the goalie decides a direct child's current Plan, as a member
 * would: held for the goalie after its round, held after a submission that
 * opened no round, or while a round runs, which the decision cancels.
 */
const GOALIE_PLAN_DECISION_GATES: ReadonlySet<string> = new Set([
  "awaiting_goalie",
  "awaiting_user",
  "validating",
]);

/** The running Plan round an explicit owner decision cancels, or null. */
export async function planDecisionRoundWitness(
  db: AppDb | Tx,
  input: { taskId: string; planId: string },
): Promise<string | null> {
  const state = await readPlanState(db, input.taskId);
  return state?.currentPlanId === input.planId ? state.activePlanValidationRoundId : null;
}

/** Approve a child Plan held by the exact live goalie generation. */
export async function recordGoaliePlanApproval(
  db: AppDb,
  input: { taskId: string; planId: string; commandId: string; actor: GoaliePlanDecisionActor },
): Promise<void> {
  await assertGoaliePlanDecisionOwner(db, input);
  await recordPlanApproval(db, {
    taskId: input.taskId,
    planId: input.planId,
    userId: "",
    commandId: input.commandId,
    validationRoundId: await planDecisionRoundWitness(db, input),
    afterPrecedenceLock: (tx) => assertGoaliePlanDecisionOwner(tx, input),
  });
}

/** Reject a child Plan held by the exact live goalie generation. */
export async function recordGoaliePlanRejection(
  db: AppDb,
  input: {
    taskId: string;
    planId: string;
    commandId: string;
    actor: GoaliePlanDecisionActor;
    feedback: string;
  },
): Promise<{ won: boolean; replayed: boolean }> {
  await assertGoaliePlanDecisionOwner(db, input);
  return recordPlanRejection(db, {
    taskId: input.taskId,
    planId: input.planId,
    commandId: input.commandId,
    validationRoundId: await planDecisionRoundWitness(db, input),
    ingress: "mcp_agent",
    feedback: input.feedback,
    authorControlledMarkdown: input.feedback,
    authorControlledActor: { kind: "agent" },
    feedbackPreview: input.feedback.slice(0, 200),
    deliveryPayload: input.feedback,
    afterTaskLock: (tx) => assertGoaliePlanDecisionOwner(tx, input),
  });
}
type ApprovedPlanReleaseOutcome = "complete" | "superseded" | "parked";

export interface ApprovedPlanReleaseHooks {
  /** Interleaving seam; production callers leave this unset. */
  beforeReleaseTransaction?: () => void | Promise<void>;
}

interface ApprovedPlanReleaseOpts {
  admission?: SchedulerAdmissionHooks;
  taskId: string;
  preserveReservedWake?: boolean;
  hooks?: ApprovedPlanReleaseHooks;
}

interface ApprovedPlanReleaseWake {
  effects: TaskEffectIntent[];
  mutations: TaskOwnerMutation[];
}

/** The caller holds the release task/state/coordinator locks before the start-effect lock. */
async function prepareApprovedPlanReleaseWake(
  tx: Tx,
  task: Pick<typeof tasks.$inferSelect, "id" | "runtimeId">,
  coord: typeof agents.$inferSelect | null,
  cycle: number,
): Promise<ApprovedPlanReleaseWake> {
  if (coord && isSpawnFailureFence(coord.errorType)) return { effects: [], mutations: [] };
  if (coord !== null && (coord.state === "unknown" || coord.state === "errored")) {
    const [owner] = await tx
      .select()
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.taskId, task.id),
          eq(taskEffects.agentId, String(coord.id)),
          eq(taskEffects.executionGeneration, coord.executionGeneration),
          inArray(taskEffects.effectKind, ["runtime_spawn", "runtime_wake"]),
          inArray(taskEffects.state, ["pending", "leased", "ambiguous"]),
        ),
      )
      .for("update")
      .limit(1);
    if (owner) {
      if (
        owner.target !== String(coord.id) ||
        owner.runtimeId === null ||
        owner.runtimeId !== coord.runtimeId ||
        (task.runtimeId !== null && owner.runtimeId !== task.runtimeId) ||
        owner.spawnIncarnationId === null ||
        owner.spawnIncarnationId !== coord.turnIncarnationId ||
        owner.originCycle !== cycle ||
        coord.runtimeSpawnTerminalIncarnationId === owner.spawnIncarnationId
      ) {
        throw new McpToolError("coordinator start owner is stale");
      }
      // The committed start owns its launch and FIFO position. The release only
      // adds the verdict demand; it must not replace that start's incarnation.
      return { effects: [], mutations: [] };
    }
  }
  const wakeCoordinator =
    coord !== null && (coord.state === "unknown" || coord.state === "errored") ? coord : null;
  const stoppedCoordinator = wakeCoordinator !== null;
  const wakeRuntimeId = wakeCoordinator?.runtimeId ?? task.runtimeId;
  if (
    typeof wakeCoordinator?.runtimeId === "string" &&
    task.runtimeId !== null &&
    wakeCoordinator.runtimeId !== task.runtimeId
  ) {
    throw new McpToolError("coordinator runtime owner disagrees with the task runtime pin");
  }
  if (stoppedCoordinator && wakeRuntimeId === null) {
    throw new McpToolError("stopped coordinator has no durable runtime owner");
  }
  const wakeIncarnationId = stoppedCoordinator ? crypto.randomUUID() : null;
  const effects: TaskEffectIntent[] =
    wakeCoordinator !== null && wakeRuntimeId !== null && wakeIncarnationId !== null
      ? [
          {
            kind: "runtime_wake" as const,
            target: String(wakeCoordinator.id),
            payload: {
              reason: "approved plan release",
              restartBudget: automaticRestartBudget(wakeCoordinator),
            },
            runtimeOwner: {
              runtimeId: wakeRuntimeId,
              agentId: String(wakeCoordinator.id),
              executionGeneration: wakeCoordinator.executionGeneration,
              spawnIncarnationId: wakeIncarnationId,
            },
          },
        ]
      : [];
  const taskOwnerMutation: TaskOwnerMutation[] = stoppedCoordinator
    ? [
        {
          ownerKind: "task",
          ownerId: null,
          expected: { runtimeId: task.runtimeId },
          changes: { runtimeId: wakeRuntimeId },
        },
      ]
    : [];
  const wakeOwnerMutation: TaskOwnerMutation[] =
    wakeCoordinator !== null && wakeRuntimeId !== null && wakeIncarnationId !== null
      ? [
          {
            ownerKind: "agent",
            ownerId: wakeCoordinator.id,
            expected: {
              runtimeId: wakeCoordinator.runtimeId,
              executionGeneration: wakeCoordinator.executionGeneration,
              turnIncarnationId: wakeCoordinator.turnIncarnationId,
              turnEpoch: wakeCoordinator.turnEpoch,
              intentionalStopAt: canonicalOwnerMutationDate(wakeCoordinator.intentionalStopAt),
              stopReason: wakeCoordinator.stopReason,
              workspaceCleanedAt: canonicalOwnerMutationDate(wakeCoordinator.workspaceCleanedAt),
              workspaceCleanClaimId: wakeCoordinator.workspaceCleanClaimId,
              workspaceCleanClaimedAt: canonicalOwnerMutationDate(
                wakeCoordinator.workspaceCleanClaimedAt,
              ),
              retryNotBefore: canonicalOwnerMutationDate(wakeCoordinator.retryNotBefore),
              retryReason: wakeCoordinator.retryReason,
            },
            changes: {
              runtimeId: wakeRuntimeId,
              executionGeneration: wakeCoordinator.executionGeneration,
              turnIncarnationId: wakeIncarnationId,
              // Epochs count turns inside one incarnation; the new one starts at 0.
              turnEpoch: 0,
              // The wake resurrects the coordinator. A kept idle_ttl marker makes
              // the resumed process queue PLAN_APPROVED instead of receiving it.
              ...CLEARED_INTENTIONAL_STOP,
              ...CLEARED_RETRY_MARKER,
            },
          },
        ]
      : [];
  return { effects, mutations: [...taskOwnerMutation, ...wakeOwnerMutation] };
}

export async function releaseApprovedPlanAttempt(
  db: AppDb,
  opts: ApprovedPlanReleaseOpts,
  authority?: SessionAuthority,
): Promise<ApprovedPlanReleaseOutcome> {
  db = withSchedulerAdmission(db, opts.admission);
  const state = await readPlanState(db, opts.taskId);
  if (state === null) throw new McpToolError("task state not found");
  if (state.phase === "execute") {
    // The committed release published this card in its own publication group.
    const currentCoordinator = await getCoordinatorAgentForTask(db, opts.taskId);
    if (currentCoordinator) {
      runAfterCommit(db, "approved plan drain", async (db) => {
        await requestPendingInputDrain(db, currentCoordinator.id, { kind: "dispatch" });
      });
    }
    return "complete";
  }
  if (state.phase !== "plan" || state.currentPlanId === null) {
    throw new McpToolError("task has no approved current plan to release");
  }
  const approvedPlanId = state.currentPlanId;
  const { task, coord } = await withReadConnection(db, async (db) => {
    const planRows = await db
      .select({ approvalStatus: plans.approvalStatus })
      .from(plans)
      .where(and(eq(plans.taskId, opts.taskId), eq(plans.id, approvedPlanId)))
      .limit(1);
    if (
      planRows[0]?.approvalStatus !== "approved" ||
      state.activePlanValidationRoundId !== null ||
      state.activeResultValidationRoundId !== null
    ) {
      throw new McpToolError("current plan is not releasable");
    }
    const taskRows = await db
      .select({
        id: tasks.id,
        runtimeId: tasks.runtimeId,
        projectId: tasks.projectId,
        goalTaskId: tasks.goalTaskId,
      })
      .from(tasks)
      .where(eq(tasks.id, opts.taskId))
      .limit(1);
    const task = taskRows[0];
    if (task === undefined) throw new McpToolError("task not found");
    const coord = await getCoordinatorAgentForTask(db, opts.taskId);
    return { task, coord };
  });
  // Flip the task status FIRST — before the coordinator wake. The wake below is
  // a runtime round-trip (`SendInput` awaiting an ACK, or a respawn attempt) that
  // can throw on a runtime ACK timeout / transient disconnect even when the input
  // actually reached the coordinator. If that throw aborted the status flip, the
  // plan would be `approved` while the task stayed `planning`, keeping the MCP
  // plan-gate (`assign`, `create_todo`, ...) blocked — the reported inconsistency.
  // Committing the transition first makes it durable regardless of the wake.
  const releaseCommandId = `release:${opts.taskId}:${state.currentPlanId}`;
  if (authority) {
    const admitted = await authority.runFenced(db, () => Promise.resolve(true));
    if (!admitted) return "superseded";
  }
  interface ReleaseLock {
    plan: typeof plans.$inferSelect;
    coordinator: typeof agents.$inferSelect | null;
    wake: ApprovedPlanReleaseWake;
    executionPaused: boolean;
  }
  await opts.hooks?.beforeReleaseTransaction?.();
  const releaseCard = {
    taskId: opts.taskId,
    signals: [{ tag: "taskChanged" as const }, { tag: "agentChanged" as const }],
  };
  // Events this release commit publishes after its card-visible writes.
  let releaseEvents: (typeof events.$inferSelect)[] = [];
  let releasePublished = false as boolean;
  // The release committed under its fence: a takeover after COMMIT must not
  // suppress these publications, so they carry no session authority.
  const publishRelease = async (root: AppDb) => {
    // The approval notice and counter reset precede the card, as one ordered entry.
    for (const row of releaseEvents) await publishInsertedTaskEvent(root, row);
    // An event's own card signal already carries this commit's card: settle the rest silently.
    const carded = releaseEvents.some((row) => publishesTaskCard(eventToUserSignals(row.payload)));
    await publishCommittedTaskMutationWithoutPreImage(
      root,
      carded
        ? {
            taskId: releaseCard.taskId,
            signals: [],
            entitySources: [...entitySourcesForPublication(releaseCard)],
          }
        : releaseCard,
    );
  };
  async function releaseInTransaction(releaseTx: Tx) {
    releaseEvents = [];
    releasePublished = false;
    // Authority before every owner lock: the reset and publications below commit with the release.
    if (authority) await authority.assertHeld(releaseTx);
    await lockMcpPauseTaskOwners(releaseTx, { taskId: opts.taskId });
    if (task.goalTaskId && !(await lockExecutingGoal(releaseTx, task.goalTaskId, task.projectId)))
      return null;
    const released = await runTaskOwnerLifecycleMutation<
      ReleaseLock,
      Awaited<ReturnType<typeof createExactPlanApprovalInput>>,
      { type: "TaskExecutionStarted"; cycle: number; planId: string | null }
    >(releaseTx, {
      taskId: opts.taskId,
      commandId: releaseCommandId,
      dedupeKey: `plan-release:${releaseCommandId}`,
      source: "system",
      payload: (current) => ({
        type: "TaskExecutionStarted",
        cycle: current.cycle,
        planId: approvedPlanId,
      }),
      exactAgentIds: coord ? [coord.id] : [],
      lockOwners: async (tx, context) => {
        if (
          context.state.phase !== "plan" ||
          context.state.currentPlanId !== approvedPlanId ||
          context.state.activePlanValidationRoundId !== null ||
          context.state.activeResultValidationRoundId !== null
        ) {
          throw new McpToolError("current plan is not releasable");
        }
        const [plan] = await tx
          .select()
          .from(plans)
          .where(and(eq(plans.taskId, opts.taskId), eq(plans.id, approvedPlanId)))
          .for("update")
          .limit(1);
        if (plan?.approvalStatus !== "approved") {
          throw new McpToolError("current plan is not releasable");
        }
        // runTaskOwnerLifecycleMutation holds the exact coordinator row before
        // entering this callback. Do not decide from the advisory pre-read.
        const coordinator = coord
          ? ((
              await tx
                .select()
                .from(agents)
                .where(and(eq(agents.id, coord.id), eq(agents.taskId, opts.taskId)))
                .limit(1)
            )[0] ?? null)
          : null;
        if (coord && coordinator === null) throw new McpToolError("coordinator owner changed");
        const executionPaused = await readTaskExecutionPaused(tx, { taskId: opts.taskId });
        // Approval retains the predecessor while paused; Resume owns its successor.
        const wake: ApprovedPlanReleaseWake = executionPaused
          ? { effects: [], mutations: [] }
          : await prepareApprovedPlanReleaseWake(
              tx,
              context.task,
              coordinator,
              context.state.cycle,
            );
        return {
          snapshot: {
            currentPlanId: plan.id,
            activePlanValidationRoundId: null,
            currentResultId: null,
            currentResultAttemptId: null,
            activeResultValidationRoundId: null,
            currentRepositoryHead: null,
          },
          locked: { plan, coordinator, wake, executionPaused },
        };
      },
      onApplied: async (tx, _event, context) => {
        const coordinator = context.locked.coordinator;
        if (!context.locked.executionPaused)
          await applyTaskOwnerMutations(tx, context.task, context.locked.wake.mutations);
        // The notice becomes deliverable with execution, including parked releases.
        const approvalInput = coordinator
          ? await createExactPlanApprovalInput(tx, {
              taskId: opts.taskId,
              planId: context.locked.plan.id,
              eventId: _event.id,
              coordinatorAgentId: coordinator.id,
              coordinatorExecutionGeneration: coordinator.executionGeneration,
              payload: PLAN_APPROVED,
            })
          : undefined;
        if (approvalInput) releaseEvents.push(approvalInput);
        const [humanApproval] = coordinator
          ? await tx
              .select({ id: events.id })
              .from(events)
              .where(
                and(
                  eq(events.taskId, opts.taskId),
                  eq(events.eventType, "UserApprovePlan"),
                  eq(events.source, "user"),
                  sql`${events.payload}->>'planId' = ${approvedPlanId}`,
                  sql`coalesce(${events.payload}->>'userId', '') <> ''`,
                ),
              )
              .limit(1)
          : [];
        if (coordinator && humanApproval) {
          // A user action resets the coordinator's counters with the release, under its row lock.
          const [lockedCoordinator] = await tx
            .select({
              id: agents.id,
              taskId: agents.taskId,
              state: agents.state,
              errorType: agents.errorType,
              runtimeId: agents.runtimeId,
              executionGeneration: agents.executionGeneration,
              turnIncarnationId: agents.turnIncarnationId,
              lastLifecycleEventId: agents.lastLifecycleEventId,
            })
            .from(agents)
            .where(and(eq(agents.id, coordinator.id), eq(agents.taskId, opts.taskId)))
            .limit(1);
          if (lockedCoordinator) {
            const resetEvent = await resetCounterForUserActionInTransaction(tx, lockedCoordinator, {
              commandId: releaseCommandId,
            });
            if (resetEvent) releaseEvents.push(resetEvent);
          }
        }
        return {
          value: approvalInput,
          compatibilityPatch: {
            currentPlanId: context.locked.plan.id,
            activePlanValidationRoundId: null,
            activeResultValidationRoundId: null,
          },
          effects: context.locked.executionPaused ? [] : context.locked.wake.effects,
        };
      },
    });
    if (!released.replayed) {
      const key = `task-entity:${opts.taskId}:zz-publish:plan-release`;
      releasePublished = collectPostcommitPublication(releaseTx, key, publishRelease);
    }
    return released;
  }
  const releaseTransaction = withMcpPauseScopeRetry(() =>
    withNotificationPublicationTransaction(db, releaseInTransaction),
  );
  let release: Awaited<typeof releaseTransaction>;
  try {
    release = await releaseTransaction;
  } catch (error) {
    if (error instanceof SessionSupersededError) return "superseded";
    const current = await readPlanState(db, opts.taskId);
    if (
      error instanceof McpToolError &&
      current?.phase === "execute" &&
      current.currentPlanId === approvedPlanId
    ) {
      return releaseApprovedPlanAttempt(db, { taskId: opts.taskId }, authority);
    }
    throw error;
  }
  if (release === null) return "parked";
  if (!release.replayed && !releasePublished) await publishRelease(db);
  // A validator-loss recovery that exhausted its bounded authority retries
  // deliberately leaves its already-committed pending row in place. The task
  // is released, but no unfenced live send is attempted while runtime B keeps
  // changing underneath the recovery.
  if (opts.preserveReservedWake) return "complete";

  if (coord) {
    const agentId = coord.id;
    runAfterCommit(db, "approved plan drain", async (db) => {
      await requestPendingInputDrain(db, agentId, { kind: "dispatch" });
    });
  }
  return "complete";
}

/** Move the approved current Plan to execution and durably wake its coordinator. */
export async function releaseApprovedPlan(
  db: AppDb,
  opts: {
    taskId: string;
    admission?: SchedulerAdmissionHooks;
    hooks?: ApprovedPlanReleaseHooks;
  },
  authority?: SessionAuthority,
): Promise<void> {
  await releaseApprovedPlanAttempt(db, opts, authority);
}

/**
 * Validator-loss release with a durable wake claim before any live attempt.
 *
 * Each attempt resolves runtime B afresh. A reserved pending row is claimed in
 * the same transaction as the direct send, so a superseded attempt either
 * sends once and commits the claim or sends nothing and leaves the row. After
 * two authority changes, release task state without consuming the row; a later
 * idle/reconnect drain remains able to wake the approved plan.
 */
export async function releaseApprovedPlanWithDurableWake(
  db: AppDb,
  opts: {
    taskId: string;
    targetRuntimeId: string | null;
  },
  resolveAuthority: (runtimeId: string) => SessionAuthority | null,
  triggerAuthority?: SessionAuthority,
): Promise<void> {
  const state = triggerAuthority
    ? await triggerAuthority.runFenced(db, (tx) => readPlanState(tx, opts.taskId))
    : await readPlanState(db, opts.taskId);
  if (state === undefined) return;
  if (state?.phase === "execute") return;
  const maxAuthorityAttempts = 2;
  if (opts.targetRuntimeId) {
    for (let attempt = 0; attempt < maxAuthorityAttempts; attempt += 1) {
      const authority = resolveAuthority(opts.targetRuntimeId);
      if (!authority) break;
      const outcome = await releaseApprovedPlanAttempt(db, { taskId: opts.taskId }, authority);
      if (outcome === "complete") return;
    }
  }

  await releaseApprovedPlanAttempt(db, {
    taskId: opts.taskId,
    preserveReservedWake: true,
  });
}

/** Durable phase 3 for batches whose capture fan-in outlives the tool invocation. */
export async function recoverForkBatch(
  db: AppDb,
  effect: TaskEffectRow,
): Promise<EffectHandlerResult> {
  const batchId = (effect.payload as { repairKey: string }).repairKey.slice("fork_batch:".length);
  const owner = await readForkBatch(db, batchId);
  if (!owner) return { outcome: "compensated", error: "fork batch not found" };
  if (owner.batch.sourceAssignmentCancelled) return { outcome: "succeeded" };
  if (
    await readTaskExecutionPaused(db, { taskId: effect.taskId, agentId: owner.batch.sourceAgentId })
  )
    return { outcome: "waiting", reason: "Task paused by user" };
  if (owner.batch.preparing) return { outcome: "waiting", reason: "preparing fork batch" };
  if (!owner.batch.deferredCapture) {
    const [wake] = owner.batch.wakeEffectId
      ? await db
          .select({ state: taskEffects.state })
          .from(taskEffects)
          .where(eq(taskEffects.id, owner.batch.wakeEffectId))
      : [];
    return wake?.state === "succeeded" || wake?.state === "dead"
      ? { outcome: "succeeded" }
      : { outcome: "waiting", reason: "waiting for inline fork capture" };
  }
  const members = await forkBatchMembers(db, owner.batch);
  const terminal =
    members.length === owner.batch.memberRootAttemptIds.length &&
    members.every((member) => member.state === "captured" || member.state === "failed");
  if (!terminal) return { outcome: "waiting", reason: "waiting for fork context captures" };
  const failures = [
    ...owner.batch.failures,
    ...members
      .filter((m) => m.state === "failed")
      .map((m) => ({
        wireName: String(m.agentId),
        error: m.captureError ?? FORK_FAILURE_REASONS.contextSetupFailed,
      })),
  ];
  if (owner.batch.callerMode === "deferred_source" && failures.length && owner.batch.demand) {
    await failDeferredForkBatch(db, effect, owner.batch.demand, formatForkTargetErrors(failures));
  }
  const result = await spawnRepairWithDeferredSpawnDispatch(db, () =>
    withNotificationPublicationTransaction(db, async (tx) => {
      if (owner.batch.sourceRuntimeId) await lockRuntimeCapacity(tx, owner.batch.sourceRuntimeId);
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, effect.taskId))
        .for(TASK_ROW_LOCK);
      const [parent] = await tx
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.id, effect.id),
            eq(taskEffects.state, "leased"),
            eq(taskEffects.leaseToken, effect.leaseToken ?? ""),
          ),
        )
        .for("update");
      if (!parent) return { outcome: "lost_lease" as const };
      if (
        await readTaskExecutionPaused(tx, {
          taskId: effect.taskId,
          agentId: owner.batch.sourceAgentId,
        })
      )
        return { outcome: "waiting" as const, reason: "Task paused by user" };
      const freshBatch = await readForkBatch(tx, batchId);
      if (!freshBatch || freshBatch.batch.sourceAssignmentCancelled)
        return { outcome: "lost_lease" as const };
      let sourceAssignmentError: string | undefined;
      const sourceAssignment = owner.batch.sourceAssignment;
      if (
        (owner.batch.callerMode === "live_source" && sourceAssignment !== undefined) ||
        (owner.batch.callerMode === "deferred_source" && failures.length === 0)
      ) {
        try {
          await tx.transaction(async (writer) => {
            const [source] = await writer
              .select()
              .from(agents)
              .where(eq(agents.id, owner.batch.sourceAgentId))
              .for("update");
            if (!source || source.executionGeneration !== owner.batch.sourceGeneration)
              throw new McpToolError("fork source changed before assignment");
            const captured = {
              ...source,
              runtimeId: owner.batch.sourceRuntimeId,
              turnIncarnationId:
                owner.batch.sourceOwner.wakeIncarnationId ?? owner.batch.sourceOwner.incarnationId,
              sessionId: owner.batch.sourceOwner.sessionId ?? source.sessionId,
            };
            // eslint-disable-next-line @typescript-eslint/no-restricted-types -- DB-only continuation shares the task-owner transaction.
            const writerDb = writer as unknown as AppDb;
            if (owner.batch.callerMode === "live_source") {
              await assertForkSourceAssignmentOwner(writerDb, captured, owner.batch.sourceOwner);
              if (!owner.batch.assignmentSession || sourceAssignment === undefined)
                throw new McpToolError("fork assignment caller absent");
              await mcpAssign(writerDb, owner.batch.assignmentSession, {
                agent_id: source.wireName,
                content: sourceAssignment,
              });
            } else {
              await assertForkSourceAssignmentOwner(writerDb, source, owner.batch.sourceOwner);
              if (!owner.batch.demand) throw new McpToolError("fork continuation caller absent");
              if (sourceAssignment !== undefined)
                await queueDeferredAssignment(
                  writerDb,
                  effect.taskId,
                  source.id,
                  owner.batch.demand,
                  sourceAssignment,
                  undefined,
                  true,
                );
            }
          });
        } catch (error) {
          sourceAssignmentError = reportPublicFailure(error, "plan");
          if (owner.batch.callerMode === "deferred_source" && owner.batch.demand) {
            // eslint-disable-next-line @typescript-eslint/no-restricted-types -- The failure receipt and barrier settlement share the task-owner commit.
            const failureWriter = tx as unknown as AppDb;
            await failDeferredForkBatch(
              failureWriter,
              effect,
              owner.batch.demand,
              formatForkSourceAssignmentError(sourceAssignmentError),
              [],
            );
          }
        }
      }
      await tx
        .update(taskEffects)
        .set({
          state: "succeeded",
          ...effectRetryReset,
          attemptState: "acked",
          leaseToken: null,
          leaseExpiresAt: null,
          updatedAt: dbNow(),
          payload: {
            repairKey: `fork_batch:${batchId}`,
            forkBatch: {
              ...owner.batch,
              failures,
              ...(sourceAssignmentError ? { sourceAssignmentError } : {}),
            },
          },
        })
        .where(eq(taskEffects.id, effect.id));
      await declareTaskEntitySources(tx, effect.taskId, ["agents", "todos", "fork_spawn_attempts"]);
      if (owner.batch.sourceRuntimeId)
        await requestRuntimeSlotWake(tx, owner.batch.sourceRuntimeId);
      return { outcome: "already_settled" as const };
    }),
  );
  if (result.outcome === "already_settled") {
    for (const member of members)
      await deliveryRequestPendingInputDrain(db, member.agentId, { kind: "ensure" });
    await deliveryRequestPendingInputDrain(db, owner.batch.sourceAgentId, { kind: "ensure" });
  }
  return result;
}
