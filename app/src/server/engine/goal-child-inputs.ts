import { linkedChildInputIdentity } from "./linked-child-input-authority";
import { childRoutingOf, loadChildRouting } from "@/server/engine/child-routing";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { and, eq, exists, gt, inArray, isNull, ne, notExists, or, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
  findingDecisions,
  ownerNotificationIntents,
  plans,
  tasks,
  taskStates,
  taskResults,
  todos,
  validationFindings,
} from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { goalResultReviewNoticeIsCurrent } from "./goal-result-review";

interface GoalChildInputSubject {
  taskId: string;
  sourceChildTaskId?: string | null;
  refId?: string | null;
  notificationId?: string | null;
}

const goalOwner = alias(tasks, "goal_input_parent");
const findingRoot = alias(validationFindings, "goal_input_finding_root");
const newerDecision = alias(findingDecisions, "goal_input_newer_decision");

/**
 * One subject predicate for reservation, mirrored-question creation and send fences.
 * Admission callers own the goal task first; mirroring also owns the child's task
 * so source-question completion cannot race the mirror insert/backlink.
 */
export async function applicableGoalChildInput(
  db: AppDbOrTx,
  input: GoalChildInputSubject,
  options: { lockChild?: boolean } = {},
): Promise<{ questionMirrorId: string | null; cycle: number } | null> {
  const childId = input.sourceChildTaskId;
  if (!childId) {
    return (await goalResultReviewNoticeIsCurrent(db, input))
      ? { questionMirrorId: null, cycle: 0 }
      : null;
  }
  if (options.lockChild) {
    // The owner lock must finish before reading joined source facts: PostgreSQL
    // EPQ refreshes locked tuples, not unlocked source rows from that snapshot.
    // Finding context writers lock their finding/validation join before reaching
    // the child, so adding source locks to this read would introduce an inversion.
    const [owner] = await db
      .select({
        parentTaskId: tasks.parentTaskId,
        goalTaskId: tasks.goalTaskId,
        userManaged: tasks.userManaged,
        projectId: tasks.projectId,
        requirePlanApproval: tasks.requirePlanApproval,
      })
      .from(tasks)
      .where(and(eq(tasks.id, childId), eq(tasks.parentTaskId, input.taskId)))
      .for(TASK_ROW_LOCK)
      .limit(1);
    if (!owner) return null;
    if ((await childRoutingOf(db, owner)).contentRecipient !== "parent") return null;
  } else if ((await loadChildRouting(db, childId)).contentRecipient !== "parent") return null;
  const notificationIdentity = linkedChildInputIdentity(input.notificationId);
  const identity = notificationIdentity?.startsWith("goal-result-review:")
    ? notificationIdentity
    : (input.refId ?? notificationIdentity ?? "");
  const questionId = identity.startsWith("goal-child-question:")
    ? identity.slice("goal-child-question:".length)
    : null;
  let condition: SQL | undefined = ne(taskStates.phase, "closed");
  if (identity.startsWith("goal-plan-review:")) {
    const planId = identity.slice("goal-plan-review:".length);
    condition = and(
      eq(taskStates.phase, "plan"),
      inArray(taskStates.planGate, ["awaiting_goalie", "awaiting_user"]),
      exists(
        db
          .select({ id: plans.id })
          .from(plans)
          .where(
            and(
              eq(plans.id, planId),
              eq(plans.taskId, childId),
              eq(plans.isCurrent, true),
              eq(plans.approvalStatus, "pending"),
              eq(plans.cycle, taskStates.cycle),
            ),
          ),
      ),
    );
  } else if (identity === `goal:${childId}:review:legacy`) {
    condition = and(
      eq(taskStates.phase, "assess"),
      eq(taskStates.assessMode, "deliverable"),
      notExists(
        db.select({ id: taskResults.id }).from(taskResults).where(eq(taskResults.taskId, childId)),
      ),
    );
  } else if (identity.startsWith("finding-decision:")) {
    const decisionId = identity.slice("finding-decision:".length);
    const [source] = await db
      .select({ carriedToTaskId: validationFindings.carriedToTaskId })
      .from(ownerNotificationIntents)
      .innerJoin(validationFindings, eq(validationFindings.id, ownerNotificationIntents.findingId))
      .where(eq(ownerNotificationIntents.decisionId, decisionId))
      .limit(1);
    if (
      source?.carriedToTaskId &&
      (await loadChildRouting(db, source.carriedToTaskId)).contentRecipient !== "parent"
    )
      return null;
    condition = and(
      condition,
      exists(
        db
          .select({ id: ownerNotificationIntents.id })
          .from(ownerNotificationIntents)
          .innerJoin(
            validationFindings,
            eq(validationFindings.id, ownerNotificationIntents.findingId),
          )
          .innerJoin(findingRoot, eq(findingRoot.id, validationFindings.lineageRootFindingId))
          .innerJoin(findingDecisions, eq(findingDecisions.id, ownerNotificationIntents.decisionId))
          .where(
            and(
              eq(ownerNotificationIntents.taskId, childId),
              eq(findingDecisions.id, decisionId),
              eq(validationFindings.status, "open"),
              eq(findingRoot.decisionStatus, "pending"),
              notExists(
                db
                  .select({ id: newerDecision.id })
                  .from(newerDecision)
                  .where(
                    and(
                      eq(newerDecision.findingId, findingRoot.id),
                      gt(newerDecision.seq, findingDecisions.seq),
                      ne(newerDecision.decision, "comment"),
                    ),
                  ),
              ),
            ),
          ),
      ),
    );
  } else if (questionId !== null) {
    condition = and(
      condition,
      eq(todos.kind, "question"),
      eq(todos.targetType, "user"),
      eq(todos.completed, false),
    );
  }
  const query = db
    .select({ questionMirrorId: todos.linkedTodoId, cycle: taskStates.cycle })
    .from(tasks)
    .innerJoin(
      goalOwner,
      and(
        eq(goalOwner.id, input.taskId),
        or(
          and(eq(goalOwner.kind, "goal"), eq(goalOwner.projectId, tasks.projectId)),
          eq(goalOwner.kind, "collab"),
        ),
      ),
    )
    .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .leftJoin(todos, and(eq(todos.id, questionId ?? ""), eq(todos.taskId, childId)))
    .where(
      and(
        eq(tasks.id, childId),
        eq(tasks.parentTaskId, input.taskId),
        or(
          eq(goalOwner.kind, "collab"),
          and(eq(tasks.goalTaskId, input.taskId), eq(tasks.relatedTaskId, input.taskId)),
        ),
        isNull(tasks.errorArchivedAt),
        condition,
      ),
    )
    .limit(1);
  const [child] = await query;
  if (!child || !(await goalResultReviewNoticeIsCurrent(db, input))) return null;
  return child;
}

export async function goalChildInputIsCurrent(
  db: AppDbOrTx,
  input: GoalChildInputSubject,
  options: { lockChild?: boolean } = {},
): Promise<boolean> {
  return (await applicableGoalChildInput(db, input, options)) !== null;
}
