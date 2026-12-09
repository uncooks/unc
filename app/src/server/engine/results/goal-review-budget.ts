import { and, countDistinct, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import { resultAttempts, validationRounds, validations } from "@/server/db/schema";

export const GOAL_CHILD_RESULT_ATTEMPT_CAP = 5;

/** Each attempt with a completed pass consumes one review slot. */
export async function goalChildReviewBudget(db: AppDb | Tx, resultId: string, attemptId: string) {
  const [count] = await db
    .select({ value: countDistinct(validations.attemptId) })
    .from(validations)
    .innerJoin(resultAttempts, eq(resultAttempts.id, validations.attemptId))
    .where(
      and(
        eq(resultAttempts.resultId, resultId),
        eq(validations.kind, "result"),
        eq(validations.status, "completed"),
      ),
    );
  const rounds = await db
    .select({ status: validationRounds.status })
    .from(validationRounds)
    .where(
      and(
        eq(validationRounds.resultId, resultId),
        eq(validationRounds.attemptId, attemptId),
        eq(validationRounds.targetKind, "result"),
      ),
    );
  const reviewedAttempts = count?.value ?? 0;
  const capped = reviewedAttempts >= GOAL_CHILD_RESULT_ATTEMPT_CAP;
  const cancelledOnly = rounds.length > 0 && rounds.every((round) => round.status === "cancelled");
  return {
    reviewedAttempts,
    capped,
    cancelledOnly,
    requestChangesAllowed: !capped || cancelledOnly,
  };
}
