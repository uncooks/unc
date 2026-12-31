import { deferAfterCommit } from "@/server/task-state/effects/deferred-dispatch";
import { NORMAL_RUNTIME_EFFECT_KINDS } from "@/server/task-state/effects/lanes";
import { notifyGoalieOfPlanRevision as goalBridgeNotifyGoalieOfPlanRevision } from "@/server/engine/goal-bridge";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { reconcileRuntimeEffectOwner } from "@/server/task-state/effects/routing";
// Durable owner for the "a core child's Plan is waiting for the goalie" notice.
//
// A goal child runs its own automatic Plan round first. That round's findings
// belong to the child's coordinator. When the round ends and the Plan holds,
// the parent has to hear about it: nothing else tells it. A round that settles
// with the gate open holds at `awaiting_goalie`; one that is cancelled or loses
// its reviewers holds at `awaiting_user`, with or without required approval. A
// submission that opens no round holds at `awaiting_user` and arms the same
// notice in the submit transaction. A Collab parent takes the same notice.
//
// Each hold sends one notice. The effect's origin key names the hold, and
// delivery proves under the child lock that no later round has ended since.
//
// The arming transactions hold child-side locks, and goal-child writers lock
// the parent first (`goal-child-locks.ts`). So they only arm this child-owned
// `db_repair` effect. The handler delivers through
// `notifyGoalieOfPlanRevision`, which runs its own transaction through the
// delivery choke and owns the retained goal conversation's wake and revive.
import { and, eq, isNotNull, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { taskEffects, tasks, validationRounds } from "@/server/db/schema";
import { describeErrorForLog } from "@/server/logging/console-errors";
import { resolveTaskState } from "@/server/task-state/resolve";
import type { TaskEffectIntent } from "@/server/task-state/effects/intents";
import {
  armOriginKeyEffects,
  preallocateEffectIntents,
  stableTaskEffectOriginKey,
} from "@/server/task-state/effects/arm";
import { loadContentParentTaskId } from "@/server/engine/content-parent";
import type { Tx } from "@/server/task-state/tx";

const GOAL_PLAN_REVIEW_PREFIX = "goal_plan_review:";

const ROUND_HOLD_PREFIX = "goal_plan_review:";
const SUBMISSION_HOLD_PREFIX = "goal_plan_submit:";

/**
 * Gates at which a child's current Plan waits for its parent: after its own
 * round settled open, or after a round that gave no verdict or a submission
 * that opened no round.
 */
const GOALIE_PLAN_HOLD_GATES: ReadonlySet<string> = new Set(["awaiting_goalie", "awaiting_user"]);

export function isGoaliePlanHoldGate(planGate: string): boolean {
  return GOALIE_PLAN_HOLD_GATES.has(planGate);
}

/** What left the Plan waiting: the round that ended, or the submission that opened none. */
export type GoalPlanHold =
  | { kind: "round"; roundId: string }
  | { kind: "submission"; planId: string };

function goalPlanHoldOriginKey(hold: GoalPlanHold) {
  return hold.kind === "round"
    ? stableTaskEffectOriginKey("goal_plan_review", hold.roundId)
    : stableTaskEffectOriginKey("goal_plan_submit", hold.planId);
}

export function parseGoalPlanHoldOriginKey(originKey: string): GoalPlanHold | null {
  if (originKey.startsWith(ROUND_HOLD_PREFIX)) {
    const roundId = originKey.slice(ROUND_HOLD_PREFIX.length);
    return roundId ? { kind: "round", roundId } : null;
  }
  if (originKey.startsWith(SUBMISSION_HOLD_PREFIX)) {
    const planId = originKey.slice(SUBMISSION_HOLD_PREFIX.length);
    return planId ? { kind: "submission", planId } : null;
  }
  return null;
}

/**
 * Arm the parent's notice in the transaction that left the child's Plan
 * waiting. Null when the child's content goes to members. The caller proves the
 * hold; it may still own a round it is about to end, so nothing here checks for
 * one.
 */
export async function armGoalChildPlanHold(
  tx: Tx,
  input: { childTaskId: string; planId: string; cycle: number; hold: GoalPlanHold },
): Promise<{ childTaskId: string; planId: string } | null> {
  const parentTaskId = await loadContentParentTaskId(tx, input.childTaskId);
  if (parentTaskId === null) return null;
  await armOriginKeyEffects(
    tx,
    {
      taskId: input.childTaskId,
      originKey: goalPlanHoldOriginKey(input.hold),
      originCycle: input.cycle,
    },
    preallocateEffectIntents([
      goalPlanReviewIntent({
        goalTaskId: parentTaskId,
        childTaskId: input.childTaskId,
        planId: input.planId,
      }),
    ]),
  );
  return { childTaskId: input.childTaskId, planId: input.planId };
}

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

function goalPlanReviewIntent(input: {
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

/** Whether no round on the Plan ended after the hold began. The caller holds the child lock. */
async function isLatestPlanHold(
  tx: Tx,
  input: { childTaskId: string; planId: string; hold: GoalPlanHold },
): Promise<boolean> {
  const ended = await tx
    .select({ id: validationRounds.id, settledAt: validationRounds.settledAt })
    .from(validationRounds)
    .where(
      and(
        eq(validationRounds.taskId, input.childTaskId),
        eq(validationRounds.planId, input.planId),
        isNotNull(validationRounds.settledAt),
      ),
    );
  const { hold } = input;
  if (hold.kind === "submission") return ended.length === 0;
  const own = ended.find((round) => round.id === hold.roundId)?.settledAt;
  return own != null && ended.every((round) => round.settledAt === null || round.settledAt <= own);
}

type PlanHoldAdmission = "admitted" | "already_delivered" | "superseded";

/**
 * Decide the hold's one input inside the delivery's own transaction, which
 * holds the parent and child locks. The reservation commits with the input, so
 * a repair that runs again after the input was read admits nothing.
 */
async function reservePlanHoldNotice(
  tx: Tx,
  input: { effectId: string; childTaskId: string; planId: string; hold: GoalPlanHold },
): Promise<PlanHoldAdmission> {
  const [own] = await tx
    .select({ result: taskEffects.result })
    .from(taskEffects)
    .where(eq(taskEffects.id, input.effectId))
    .for("update")
    .limit(1);
  if (own?.result != null && "goalPlanReviewDelivery" in own.result) return "already_delivered";
  if (own === undefined || !(await isLatestPlanHold(tx, input))) return "superseded";
  // eslint-disable-next-line unc/no-owner-write-outside-task-boundary -- Delivery holds the parent and child owners; the result is the effect's own delivery ledger.
  await tx
    .update(taskEffects)
    .set({ result: { goalPlanReviewDelivery: { refId: `goal-plan-review:${input.planId}` } } })
    .where(eq(taskEffects.id, input.effectId));
  return "admitted";
}

/**
 * Tell the parent that the child's exact Plan revision waits for it. A hold
 * that no longer exists (new revision, decision already made, relation gone, a
 * later round ended) sends nothing.
 */
export async function reportGoalPlanReview(
  db: AppDb,
  input: {
    effectId: string;
    hold: GoalPlanHold;
    childTaskId: string;
    goalTaskId: string;
    planId: string;
  },
): Promise<GoalPlanReviewReport> {
  const [child] = await db
    .select({ goalTaskId: tasks.parentTaskId })
    .from(tasks)
    .where(eq(tasks.id, input.childTaskId))
    .limit(1);
  if (child === undefined) return { outcome: "refused", reason: "child task is missing" };
  if (child.goalTaskId !== input.goalTaskId) {
    return { outcome: "stale", reason: "child is no longer a core child of this goal" };
  }
  const state = await resolveTaskState(db, input.childTaskId);
  if (
    state?.phase !== "plan" ||
    !isGoaliePlanHoldGate(state.planGate) ||
    state.activePlanValidationRoundId !== null ||
    state.currentPlanId !== input.planId
  ) {
    return { outcome: "stale", reason: "Plan revision no longer waits for the goalie" };
  }

  let admission: PlanHoldAdmission | undefined;
  const delivered = await goalBridgeNotifyGoalieOfPlanRevision(db, {
    childTaskId: input.childTaskId,
    planId: input.planId,
    reserve: async (tx) => {
      admission = await reservePlanHoldNotice(tx, input);
      return admission === "admitted";
    },
  });
  if (admission === "superseded")
    return { outcome: "stale", reason: "a later round on this Plan revision has ended" };
  if (admission === "already_delivered") return { outcome: "delivered" };
  return delivered
    ? { outcome: "delivered" }
    : { outcome: "stale", reason: "goal relation no longer resolves" };
}

/**
 * Run the armed notice now instead of waiting for the periodic sweep. Best
 * effort: the row is durable, so a failure here only costs latency.
 */
export async function dispatchGoalPlanReview(
  db: AppDb | Tx,
  input: { childTaskId: string; planId: string },
): Promise<void> {
  if ("$client" in db) await dispatchGoalPlanReviewOnRoot(db, input);
  else
    deferAfterCommit("goal Plan review dispatch", (root) =>
      dispatchGoalPlanReviewOnRoot(root, input),
    );
}

async function dispatchGoalPlanReviewOnRoot(
  db: AppDb,
  input: { childTaskId: string; planId: string },
): Promise<void> {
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
