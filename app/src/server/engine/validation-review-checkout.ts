import { and, eq, inArray } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { pendingAgentInputs, resultItems, validations } from "@/server/db/schema";
import { settleRoundIfTerminal } from "./validation-rounds";

/** Runtime refusal: the validator's worktree could not be detached at the commit. */
export const REVIEW_CHECKOUT_FAILED_PREFIX = "ReviewCheckoutFailed:";
/** CheckoutReviewHead ACK budget; the runtime's git deadline is shorter. */
export const REVIEW_CHECKOUT_ACK_TIMEOUT_MS = 30_000;

const ASSIGNMENT_NOTIFICATION = /^validation:(.+):assignment$/;

/** A Result pass's assignment and the exact commit its validator must review. */
export interface PendingReviewCheckout {
  validationId: string;
  executionGeneration: number;
  sha: string;
}

/** The commit a Result attempt froze: its primary repository snapshot head. */
export async function resultAttemptReviewHeadSha(
  db: AppDbOrTx,
  attemptId: string,
): Promise<string | null> {
  const items = await db
    .select({ sha: resultItems.snapshotHeadSha })
    .from(resultItems)
    .where(
      and(
        eq(resultItems.attemptId, attemptId),
        eq(resultItems.role, "primary"),
        inArray(resultItems.registeredType, ["repository_snapshot", "goal_child_snapshot"]),
      ),
    )
    .limit(2);
  return items.length === 1 ? (items[0]?.sha?.toLowerCase() ?? null) : null;
}

/**
 * The review checkout a pending input waits on: non-null only for the
 * assignment of a live Result pass whose attempt froze one repository commit.
 * Plan passes and repo-less Results keep the validator's current worktree.
 */
export async function pendingInputReviewCheckout(
  db: AppDbOrTx,
  row: Pick<typeof pendingAgentInputs.$inferSelect, "notificationId" | "targetAgentId">,
): Promise<PendingReviewCheckout | null> {
  const validationId = row.notificationId?.match(ASSIGNMENT_NOTIFICATION)?.[1];
  if (validationId === undefined) return null;
  const [pass] = await db
    .select({
      kind: validations.kind,
      status: validations.status,
      attemptId: validations.attemptId,
      validatorAgentId: validations.validatorAgentId,
      executionGeneration: validations.validatorExecutionGeneration,
    })
    .from(validations)
    .where(eq(validations.id, validationId))
    .limit(1);
  if (
    pass?.kind !== "result" ||
    pass.status !== "running" ||
    pass.attemptId === null ||
    pass.validatorAgentId !== row.targetAgentId
  )
    return null;
  const sha = await resultAttemptReviewHeadSha(db, pass.attemptId);
  return sha === null ? null : { validationId, executionGeneration: pass.executionGeneration, sha };
}

/**
 * Whether the checkout a claim was gated on still binds the same live pass.
 * Called by the final dispatch fence under the task lock every pass
 * terminalization also takes first, so a pass superseded after its checkout
 * never receives its assignment against the old commit.
 */
export async function reviewCheckoutIsCurrent(
  tx: AppDbOrTx,
  row: Pick<typeof pendingAgentInputs.$inferSelect, "notificationId" | "targetAgentId">,
  expected: PendingReviewCheckout | null,
): Promise<boolean> {
  const current = await pendingInputReviewCheckout(tx, row);
  if (expected === null) return current === null;
  return (
    current !== null &&
    current.validationId === expected.validationId &&
    current.executionGeneration === expected.executionGeneration &&
    current.sha === expected.sha
  );
}

/** The commit a live validator must sit on when (re)spawned mid-review, if any. */
export async function runningReviewHeadShaForValidator(
  db: AppDbOrTx,
  agentId: number,
): Promise<string | null> {
  const passes = await db
    .select({ attemptId: validations.attemptId })
    .from(validations)
    .where(
      and(
        eq(validations.validatorAgentId, agentId),
        eq(validations.kind, "result"),
        eq(validations.status, "running"),
      ),
    )
    .limit(2);
  const attemptId = passes.length === 1 ? passes[0]?.attemptId : null;
  return attemptId ? resultAttemptReviewHeadSha(db, attemptId) : null;
}

/** Report a checkout that cannot happen: the pass errors with the reason. */
export async function failReviewCheckout(
  db: AppDb,
  review: PendingReviewCheckout,
  code: "review_checkout_failed" | "review_checkout_unsupported",
  reason: string,
): Promise<void> {
  await settleRoundIfTerminal(db, {
    validationId: review.validationId,
    status: "errored",
    unavailableCode: code,
    unavailableReason: reason,
    expectedValidatorExecutionGeneration: review.executionGeneration,
    commandId: `review-checkout:${review.validationId}:${code}`,
  });
}
