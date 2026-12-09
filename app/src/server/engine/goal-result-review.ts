import {
  childInputAdmission,
  lockLinkedChildInputParent,
  linkedChildInputAllowed,
  linkedChildInputIdentity,
} from "./linked-child-input-authority";
import {
  prepareGoalieChildNotice,
  composeGoalieReviewNotice,
  sendGoalieChildNotice,
} from "@/server/engine/goal-bridge";
import {
  checkGoalieResultAttemptNotice,
  invalidateResultAttemptForPostSnapshotWork,
  maybeNotifyGoalieOfResultAttempt,
} from "@/server/engine/results/review";

import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { createHash } from "node:crypto";
import { loadGoalResultValidationHint } from "./results/goal-validation-hint";
import type { GoalResultValidationHint } from "./messages/notices";
// Retry owner for a child Result notice the goalie dropped.
//
// The Result notice is sent after the child's submission or validation
// commits, with no effect behind it. A goalie that drops it (loop breaker,
// invalidated execution repository) would never hear about the Result, so the
// drop arms a child-owned `db_repair` effect. Its handler resends through the
// strict path, which throws on another drop and keeps the effect retryable.
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import {
  GOAL_RESULT_REVIEW_REPAIR_PREFIX,
  type EffectExecutionFence,
} from "@/server/task-state/effects/handler-fence";
import type { EffectExecutionFenceFailure } from "@/server/task-state/effects/pre-execution";
import type { AppDb } from "@/server/db/client";
import { lockGoalChildParentRows } from "./goal-child-locks";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { resultAttempts, taskEffects, taskResults, taskStates, tasks } from "@/server/db/schema";
import {
  armOriginKeyEffects,
  preallocateEffectIntents,
  stableTaskEffectOriginKey,
} from "@/server/task-state/effects/arm";

export function goalResultReviewRepairKey(childTaskId: string, attemptId: string): string {
  return `${GOAL_RESULT_REVIEW_REPAIR_PREFIX}${childTaskId}:${attemptId}`;
}

export function parseGoalResultReviewRepairKey(
  repairKey: string,
): { childTaskId: string; attemptId: string } | null {
  if (!repairKey.startsWith(GOAL_RESULT_REVIEW_REPAIR_PREFIX)) return null;
  const [childTaskId, attemptId, ...rest] = repairKey
    .slice(GOAL_RESULT_REVIEW_REPAIR_PREFIX.length)
    .split(":");
  if (!childTaskId || !attemptId || rest.length > 0) return null;
  return { childTaskId, attemptId };
}

/** A new round, settlement, or requester carries a new review notice identity. */
export function goalResultReviewNotificationId(
  attemptId: string,
  hint: GoalResultValidationHint,
): string {
  const base = `goal-result-review:${attemptId}`;
  if (hint.round === null && hint.lastCancelled === null && !hint.hasSettledGoalieRound)
    return base;
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify({
        ...hint,
        round: hint.round
          ? {
              ...hint.round,
              requesters: [...hint.round.requesters].sort(),
              passRefs: [...hint.round.passRefs].sort(),
            }
          : null,
      }),
    )
    .digest("hex");
  return `${base}:${fingerprint}`;
}

/** Exact source guard for a queued goalie Result notice. Other notices pass through. */
export async function goalResultReviewNoticeIsCurrent(
  db: AppDbOrTx,
  input: { taskId: string; sourceChildTaskId?: string | null; notificationId?: string | null },
): Promise<boolean> {
  const identity = linkedChildInputIdentity(input.notificationId);
  if (!identity?.startsWith("goal-result-review:")) return true;
  if (!input.sourceChildTaskId) return false;
  const attemptId = identity.slice("goal-result-review:".length).split(":")[0] ?? "";
  const [source] = await db
    .select({ consumedNoticeId: resultAttempts.goalieReviewConsumedNoticeId })
    .from(tasks)
    .innerJoin(taskResults, eq(taskResults.taskId, tasks.id))
    .innerJoin(resultAttempts, eq(resultAttempts.id, taskResults.currentAttemptId))
    .where(
      and(
        eq(tasks.id, input.sourceChildTaskId),
        eq(tasks.parentTaskId, input.taskId),
        eq(taskResults.state, "open"),
        eq(resultAttempts.id, attemptId),
        eq(resultAttempts.state, "submitted"),
      ),
    )
    .limit(1);
  if (!source || source.consumedNoticeId === input.notificationId) return false;
  const hint = await loadGoalResultValidationHint(db, {
    taskId: input.sourceChildTaskId,
    attemptId,
  });
  if (source.consumedNoticeId !== null && hint.round !== null) {
    // A running round still owes its verdict. Goalie-requested rounds have
    // their own durable validation-round:<id>:settlement notice.
    if (hint.round.status === "running" || hint.round.requesters.includes("goalie")) return false;
  }
  return goalResultReviewNotificationId(attemptId, hint) === identity;
}

/** Lock the notice source before the consumption seam takes its pending-row lock. */
export async function lockGoalResultReviewConsumption(
  tx: AppDbOrTx,
  input: {
    taskId: string;
    targetAgentId: number;
    sourceChildTaskId: string | null;
    notificationId: string | null;
  },
): Promise<string | null> {
  const identity = linkedChildInputIdentity(input.notificationId);
  if (!identity?.startsWith("goal-result-review:") || !input.sourceChildTaskId) {
    return null;
  }
  await lockGoalChildParentRows(tx, {
    goalTaskId: input.taskId,
    goalieAgentId: input.targetAgentId,
  });
  const [child] = await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(and(eq(tasks.id, input.sourceChildTaskId), eq(tasks.parentTaskId, input.taskId)))
    .for(TASK_ROW_LOCK)
    .limit(1);
  if (!child) return null;
  await tx
    .select({ taskId: taskStates.taskId })
    .from(taskStates)
    .where(eq(taskStates.taskId, child.id))
    .for("update");
  const [attempt] = await tx
    .select({ id: resultAttempts.id })
    .from(resultAttempts)
    .where(
      and(
        eq(resultAttempts.id, identity.slice("goal-result-review:".length).split(":")[0] ?? ""),
        eq(resultAttempts.taskId, child.id),
      ),
    )
    .for("update")
    .limit(1);
  return attempt?.id ?? null;
}

/** Arm a retry for one dropped notice. Each drop gets its own effect. */
export async function armGoalResultReviewRetry(
  db: AppDb,
  input: { childTaskId: string; goalTaskId: string; attemptId: string },
): Promise<void> {
  await db.transaction(async (tx) => {
    const [state] = await tx
      .select({ cycle: taskStates.cycle })
      .from(taskStates)
      .where(eq(taskStates.taskId, input.childTaskId))
      .limit(1);
    if (!state) return;
    await armOriginKeyEffects(
      tx,
      {
        taskId: input.childTaskId,
        originKey: stableTaskEffectOriginKey("goal_result_review", `${input.attemptId}:${ulid()}`),
        originCycle: state.cycle,
      },
      preallocateEffectIntents([
        {
          kind: "db_repair",
          target: input.goalTaskId,
          payload: { repairKey: goalResultReviewRepairKey(input.childTaskId, input.attemptId) },
        },
      ]),
    );
  });
}

class GoalResultReviewRollback extends Error {
  constructor(readonly outcome: "stale" | { rejected: EffectExecutionFenceFailure }) {
    super("goal Result review wrote nothing");
  }
}

/**
 * Resend the notice. `stale` covers a Result that is no longer submitted, a
 * relation that no longer holds, and a deferred notice, which the call that
 * lifts the deferral sends again. With `owned`, the recheck, the attempt and
 * snapshot checks, the recipient, the notice composition and the dispatch
 * stamp run in one transaction behind the effect's execution fence. Delivery
 * follows its commit.
 */
export async function reportGoalResultReview(
  db: AppDb,
  input: { childTaskId: string; goalTaskId: string; attemptId: string },
  owned?: {
    fence: EffectExecutionFence;
    recordEffectSnapshot?: (effect: typeof taskEffects.$inferSelect) => void;
  },
): Promise<"delivered" | "stale" | { rejected: EffectExecutionFenceFailure }> {
  if (!owned) {
    const [child] = await db
      .select({ goalTaskId: tasks.parentTaskId })
      .from(tasks)
      .where(eq(tasks.id, input.childTaskId))
      .limit(1);
    if (child?.goalTaskId !== input.goalTaskId) return "stale";

    const outcome = await maybeNotifyGoalieOfResultAttempt(
      db,
      { taskId: input.childTaskId, attemptId: input.attemptId },
      { strictDelivery: true },
    );
    return outcome === "delivered" || outcome === "durably_queued" ? "delivered" : "stale";
  }

  const notice = { taskId: input.childTaskId, attemptId: input.attemptId };
  const bridgeNotice = {
    goalTaskId: input.goalTaskId,
    childTaskId: input.childTaskId,
    attemptId: input.attemptId,
    reason: "review" as const,
  };
  let planned;
  try {
    planned = await db.transaction(async (tx) => {
      const permission = await childInputAdmission(tx, {
        taskId: input.goalTaskId,
        sourceChildTaskId: input.childTaskId,
      });
      await lockLinkedChildInputParent(tx, permission);
      if (!(await linkedChildInputAllowed(tx, permission)))
        throw new GoalResultReviewRollback("stale");
      const fenced = await owned.fence.recheck(tx);
      if (fenced.outcome === "rejected") throw new GoalResultReviewRollback({ rejected: fenced });
      const [child] = await tx
        .select({
          parentTaskId: tasks.parentTaskId,
          goalTaskId: tasks.goalTaskId,
          userManaged: tasks.userManaged,
          projectId: tasks.projectId,
        })
        .from(tasks)
        .where(eq(tasks.id, input.childTaskId))
        .limit(1);
      if (child?.parentTaskId !== input.goalTaskId) throw new GoalResultReviewRollback("stale");
      const checked = await checkGoalieResultAttemptNotice(tx, notice, child);
      if (checked.kind === "skip") throw new GoalResultReviewRollback("stale");
      if (checked.kind === "stale_snapshot") {
        return { checked, prepared: null, effect: await owned.fence.dispatch(tx) };
      }
      const recipient = await prepareGoalieChildNotice(tx, bridgeNotice, true);
      if (recipient === "not_applicable") throw new GoalResultReviewRollback("stale");
      const prepared = await composeGoalieReviewNotice(db, bridgeNotice, recipient, {
        tx,
        validationRequired: checked.validationRequired,
      });
      if (prepared === "not_applicable") throw new GoalResultReviewRollback("stale");
      return { checked, prepared, effect: await owned.fence.dispatch(tx) };
    });
  } catch (error) {
    if (error instanceof GoalResultReviewRollback) return error.outcome;
    throw error;
  }
  owned.recordEffectSnapshot?.(planned.effect);
  if (planned.checked.kind === "stale_snapshot") {
    await invalidateResultAttemptForPostSnapshotWork(db, {
      ...notice,
      coordinatorAgentId: planned.checked.coordinatorAgentId,
    });
    return "stale";
  }
  if (planned.prepared === null) return "stale";
  const outcome = await sendGoalieChildNotice(db, bridgeNotice, planned.prepared, true);
  if (outcome === "dropped") throw new Error("Result notice not delivered to the goalie");
  return outcome === "delivered" || outcome === "durably_queued" ? "delivered" : "stale";
}
