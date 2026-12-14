import { runAfterCommit } from "@/server/task-state/effects/deferred-dispatch";
import { NORMAL_RUNTIME_EFFECT_KINDS } from "@/server/task-state/effects/lanes";
import { notifyGoalieOfPlanRevision as goalBridgeNotifyGoalieOfPlanRevision } from "@/server/engine/goal-bridge";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { reconcileRuntimeEffectOwner } from "@/server/task-state/effects/routing";
// Durable owner for the "a core child's Plan is waiting for the goalie" notice.
//
// A goal child with `require_plan_approval` runs its own automatic Plan round
// first. That round's findings belong to the child's coordinator. When the
// round settles with the gate open, the Plan holds at `awaiting_goalie`, and
// the goalie has to hear about it: nothing else tells it. A submission that
// opens no round holds at `awaiting_user` and arms the same notice in the
// submit transaction.
//
// The settlement and submit transactions hold child-side locks, and goal-child
// writers lock the parent first (`goal-child-locks.ts`). So both only arm this
// child-owned `db_repair` effect. The handler delivers through
// `notifyGoalieOfPlanRevision`, which runs its own transaction through the
// delivery choke and owns the retained goal conversation's wake and revive.
import { and, eq, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { taskEffects, tasks } from "@/server/db/schema";
import { describeErrorForLog } from "@/server/logging/console-errors";
import { resolveTaskState } from "@/server/task-state/resolve";
import type { TaskEffectIntent } from "@/server/task-state/effects/intents";

const GOAL_PLAN_REVIEW_PREFIX = "goal_plan_review:";

/**
 * Gates at which a direct goal child's current Plan waits for the goalie:
 * after its own round settled open, or after a submission that opened no round.
 */
const GOALIE_PLAN_HOLD_GATES: ReadonlySet<string> = new Set(["awaiting_goalie", "awaiting_user"]);

export function goalPlanReviewRepairKey(childTaskId: string, planId: string): string {
  return `${GOAL_PLAN_REVIEW_PREFIX}${childTaskId}:${planId}`;
}

export function parseGoalPlanReviewRepairKey(
  repairKey: string,
): { childTaskId: string; planId: string } | null {
  if (!repairKey.startsWith(GOAL_PLAN_REVIEW_PREFIX)) return null;
  const [childTaskId, planId, ...rest] = repairKey.slice(GOAL_PLAN_REVIEW_PREFIX.length).split(":");
  if (!childTaskId || !planId || rest.length > 0) return null;
  return { childTaskId, planId };
}

export function isGoalPlanReviewRepairKey(repairKey: string): boolean {
  return repairKey.startsWith(GOAL_PLAN_REVIEW_PREFIX);
}

export function goalPlanReviewIntent(input: {
  goalTaskId: string;
  childTaskId: string;
  planId: string;
}): TaskEffectIntent {
  return {
    kind: "db_repair",
    target: input.goalTaskId,
    payload: { repairKey: goalPlanReviewRepairKey(input.childTaskId, input.planId) },
  };
}

export type GoalPlanReviewReport =
  | { outcome: "delivered" }
  | { outcome: "stale"; reason: string }
  | { outcome: "refused"; reason: string };

/**
 * Tell the goalie that the child's exact Plan revision waits for it. A hold
 * that no longer exists (new revision, decision already made, relation gone)
 * sends nothing.
 */
export async function reportGoalPlanReview(
  db: AppDb,
  input: { childTaskId: string; goalTaskId: string; planId: string },
): Promise<GoalPlanReviewReport> {
  const [child] = await db
    .select({
      goalTaskId: tasks.parentTaskId,
      relatedTaskId: tasks.relatedTaskId,
      requirePlanApproval: tasks.requirePlanApproval,
    })
    .from(tasks)
    .where(eq(tasks.id, input.childTaskId))
    .limit(1);
  if (child === undefined) return { outcome: "refused", reason: "child task is missing" };
  if (child.goalTaskId !== input.goalTaskId || !child.requirePlanApproval) {
    return { outcome: "stale", reason: "child is no longer a core child of this goal" };
  }
  const state = await resolveTaskState(db, input.childTaskId);
  if (
    state?.phase !== "plan" ||
    !GOALIE_PLAN_HOLD_GATES.has(state.planGate) ||
    state.activePlanValidationRoundId !== null ||
    state.currentPlanId !== input.planId
  ) {
    return { outcome: "stale", reason: "Plan revision no longer waits for the goalie" };
  }

  const delivered = await goalBridgeNotifyGoalieOfPlanRevision(db, {
    childTaskId: input.childTaskId,
    planId: input.planId,
  });
  return delivered
    ? { outcome: "delivered" }
    : { outcome: "stale", reason: "goal relation no longer resolves" };
}

/**
 * Run the armed notice now instead of waiting for the periodic sweep. Best
 * effort: the row is durable, so a failure here only costs latency.
 */
export async function dispatchGoalPlanReview(
  db: AppDb,
  input: { childTaskId: string; planId: string },
): Promise<void> {
  if (!("$client" in db)) {
    runAfterCommit(db, "goal Plan review dispatch", (root) => dispatchGoalPlanReview(root, input));
    return;
  }
  try {
    const armed = await db
      .select({ id: taskEffects.id })
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.taskId, input.childTaskId),
          eq(taskEffects.effectKind, "db_repair"),
          eq(taskEffects.state, "pending"),
          sql`${taskEffects.payload}->>'repairKey' = ${goalPlanReviewRepairKey(input.childTaskId, input.planId)}`,
        ),
      );
    const effectIds = armed.map((effect) => effect.id);
    if (effectIds.length === 0) return;

    await runEffectSweep(db, {
      kinds: NORMAL_RUNTIME_EFFECT_KINDS,
      effectIds,
      limit: effectIds.length,
      reconciliationProvider: reconcileRuntimeEffectOwner,
    });
  } catch (error) {
    console.warn(
      `[goal-plan-review] inline dispatch for child ${input.childTaskId} failed; leaving it to the sweeper:`,
      describeErrorForLog(error),
    );
  }
}
