import { collabCloseBlockedMessage, loadGoalCompletionBlockers } from "./goal-blockers";
import { isTaskVisibleToUser } from "@/lib/manager-task";
import { closesWithoutResult } from "@/lib/task-policy";
import { recordHumanTaskAction } from "@/server/engine/task-participants";
import { and, desc, eq, inArray } from "drizzle-orm";
import { loadTaskLifecycleReplay } from "@/server/lifecycle/projector";
import type { TaskAvailableAction } from "@/lib/task-state/presentation-dto";
import type { AppDb } from "@/server/db/client";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { lockNormalTaskCreation } from "@/server/db/normal-work-authority";
import { resultAttempts, resultReviews, taskResults, tasks } from "@/server/db/schema";
import type { ClosingResult } from "@/lib/lifecycle-events";
import type { Tx } from "@/server/task-state/tx";
import {
  ACCEPTING_REVIEW_DECISIONS,
  loadExternalResultForAttempt,
  type ExternalResult,
} from "@/server/engine/results/external-view";
import { withTerminalLeaseNotificationTransaction } from "@/server/notifications/notifications";
import { getProjectForUser } from "@/server/trpc/access";
import { resolveTaskState } from "@/server/task-state/resolve";
import { takeTaskEntitySources } from "@/server/scheduler/dispatch-collection";
import { taskEntityDependencySourceEnum } from "@/server/task-state/entity-dependencies";
import { productionTaskEntityMutationBoundary, publishCommittedTaskMutation } from "./user-signals";
import { McpToolError } from "./delivery";
import { claimTaskCloseTransition } from "./close-transition";

/**
 * The Result a member close completes on: the task's latest accepted Result.
 * Cycles order Results across follow-ups; within a cycle the lifecycle replay
 * orders acceptances (timestamps are not acceptance authority). The Result's
 * current attempt must be accepted with exactly one committed accepting review
 * whose action event is applied. Null when none qualifies. Read under the task
 * row lock.
 */
async function selectClosingResult(tx: Tx, taskId: string): Promise<ClosingResult | null> {
  const [latestCycle] = await tx
    .select({ cycle: taskResults.cycle })
    .from(taskResults)
    .where(and(eq(taskResults.taskId, taskId), eq(taskResults.state, "accepted")))
    .orderBy(desc(taskResults.cycle))
    .limit(1);
  if (!latestCycle) return null;
  const rows = await tx
    .select({
      resultId: taskResults.id,
      attemptId: resultAttempts.id,
      reviewId: resultReviews.id,
      actionEventId: resultReviews.actionEventId,
    })
    .from(taskResults)
    .innerJoin(
      resultAttempts,
      and(
        eq(resultAttempts.taskId, taskResults.taskId),
        eq(resultAttempts.resultId, taskResults.id),
        eq(resultAttempts.id, taskResults.currentAttemptId),
        eq(resultAttempts.state, "accepted"),
      ),
    )
    .innerJoin(
      resultReviews,
      and(
        eq(resultReviews.taskId, resultAttempts.taskId),
        eq(resultReviews.resultId, resultAttempts.resultId),
        eq(resultReviews.attemptId, resultAttempts.id),
        eq(resultReviews.state, "committed"),
        inArray(resultReviews.decision, [...ACCEPTING_REVIEW_DECISIONS]),
      ),
    )
    .where(
      and(
        eq(taskResults.taskId, taskId),
        eq(taskResults.state, "accepted"),
        eq(taskResults.cycle, latestCycle.cycle),
      ),
    );
  const byResult = new Map<string, typeof rows>();
  for (const row of rows) byResult.set(row.resultId, [...(byResult.get(row.resultId) ?? []), row]);
  const candidates = [...byResult.values()].flatMap((group) => (group.length === 1 ? group : []));
  if (candidates.length === 0) return null;
  const replay = await loadTaskLifecycleReplay(tx, taskId);
  const rank = new Map(replay.orderedEvents.map((event, index) => [event.id, index]));
  let winner: (typeof candidates)[number] | undefined;
  let winnerRank = -1;
  for (const candidate of candidates) {
    const eventId = candidate.actionEventId;
    const position = eventId === null ? undefined : rank.get(eventId);
    if (eventId === null || position === undefined || !replay.appliedEventIds.has(eventId))
      continue;
    if (position > winnerRank) {
      winner = candidate;
      winnerRank = position;
    }
  }
  if (!winner) return null;
  return {
    cycle: latestCycle.cycle,
    resultId: winner.resultId,
    attemptId: winner.attemptId,
    reviewId: winner.reviewId,
  };
}

/**
 * The final Result a member close names, read under the task row lock. A task
 * with an accepted Result closes on the latest one; a conversation whose
 * Result is optional and that never had one accepted closes without a final
 * Result. Anything else is a stale Close.
 */
async function selectFinalResult(
  tx: Tx,
  task: typeof tasks.$inferSelect,
): Promise<{ closingResult?: ClosingResult; acceptedResult?: ExternalResult }> {
  const closingResult = await selectClosingResult(tx, task.id);
  if (!closingResult) {
    const [accepted] = await tx
      .select({ id: taskResults.id })
      .from(taskResults)
      .where(and(eq(taskResults.taskId, task.id), eq(taskResults.state, "accepted")))
      .limit(1);
    if (accepted || !closesWithoutResult(task)) throw new McpToolError("Close action is stale");
    return {};
  }
  const acceptedResult = await loadExternalResultForAttempt(tx, task.id, closingResult.attemptId);
  if (!acceptedResult) throw new McpToolError("Close action is stale");
  return { closingResult, acceptedResult };
}

/**
 * Member success closure: on the task's latest accepted Result (a
 * conversation checkpoint, or a Result accepted before a follow-up reopened
 * the task), or without a final Result on a conversation whose Result is
 * optional. A named Result is the `TaskCompleted`'s `closingResult`, so every
 * reader resolves it as the final Result. Checkpoint acceptance and
 * Slack-side closure do not call this.
 */
export async function closeConversationAsMember(
  db: AppDb,
  input: {
    projectId: string;
    taskId: string;
    userId: string;
    commandId: string;
    action: TaskAvailableAction;
  },
) {
  if (
    input.action.kind !== "close_conversation" ||
    input.action.ownerKind !== "task" ||
    input.action.ownerId !== null
  )
    throw new McpToolError("Expected an exact Close conversation action");
  const boundary = productionTaskEntityMutationBoundary(db);
  const settlement = await boundary.settleForPublication(
    withTerminalLeaseNotificationTransaction(db, async (tx) => {
      await lockNormalTaskCreation(tx, input.projectId);
      await getProjectForUser(tx, input.userId, input.projectId);
      const [task] = await tx
        .select()
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)))
        .for(TASK_ROW_LOCK);
      if (!task || !isTaskVisibleToUser(task, input.userId))
        throw new McpToolError("Task not found");
      if (task.kind === "goal" || task.goalTaskId !== null)
        throw new McpToolError("This task does not allow member closure");
      if (task.kind === "collab") {
        const blockers = await loadGoalCompletionBlockers(tx, task.projectId, task.id);
        if (blockers.length) throw new McpToolError(collabCloseBlockedMessage(blockers));
      }
      const state = await resolveTaskState(tx, task.id);
      if (!state) throw new McpToolError("Task state not found");
      if (
        !state.availableActions.some(
          (action) =>
            action.kind === input.action.kind &&
            action.ownerKind === input.action.ownerKind &&
            action.ownerId === input.action.ownerId,
        )
      )
        throw new McpToolError("Close action is stale");
      const [open] = await tx
        .select({ id: taskResults.id })
        .from(taskResults)
        .where(and(eq(taskResults.taskId, task.id), eq(taskResults.state, "open")))
        .limit(1);
      if (open) throw new McpToolError("Resolve the current Result before closing the task");
      const final = await selectFinalResult(tx, task);
      const closed = await claimTaskCloseTransition(tx, task.id, {
        status: "completed",
        cause: "user",
        commandId: input.commandId,
        ingress: "browser",
        actionOwner: { ownerKind: "task", ownerId: null },
        eagerDevNotification: false,
        ...final,
      });
      if (!closed) throw new McpToolError("Close action is stale");
      await recordHumanTaskAction(tx, { taskId: task.id, userId: input.userId });
      const declaredSources = takeTaskEntitySources(tx, task.id);
      const mutation = await boundary.captureCommittedBatchInTransaction(tx, [
        {
          taskId: task.id,
          sources: [
            "reducer",
            ...taskEntityDependencySourceEnum.filter((source) => declaredSources.includes(source)),
          ],
        },
      ]);
      return { ...mutation, value: { replayed: false } };
    }),
    [input.taskId],
  );
  await publishCommittedTaskMutation(db, {
    taskId: input.taskId,
    projectId: input.projectId,
    signals: [{ tag: "taskChanged" }, { tag: "taskListChanged" }],
    settlement,
  });
  return settlement.value;
}
