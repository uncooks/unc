import { and, desc, eq } from "drizzle-orm";
import { SIGNED_COMMITS_SETTINGS_SUFFIX } from "@/lib/connection-label";
import { taskEffects } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { Tx } from "@/server/task-state/tx";
import type { TaskEffectRow } from "./claim";
import { rearmEffect, type RearmEffectOptions } from "./rearm";
import { effectRetryReset } from "./retry-state";

/** Persisted compatibility diagnostic of a goal-owner wait recorded as a Result publication failure. */
export const GOAL_OWNER_WAIT_REASON = "waiting for the goal publication owner";

/** The reached effect owns the provider mutation for this goal execution cycle. */
export async function loadGoalPublicationOwner(db: AppDbOrTx, taskId: string, cycle: number) {
  const [owner] = await db
    .select({
      id: taskEffects.id,
      state: taskEffects.state,
      failureNotice: taskEffects.failureNotice,
      lastError: taskEffects.lastError,
    })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, taskId),
        eq(taskEffects.effectKind, "goal_reached_publish"),
        eq(taskEffects.originCycle, cycle),
      ),
    )
    .orderBy(desc(taskEffects.createdAt), desc(taskEffects.id))
    .limit(1);
  return owner ?? null;
}

/**
 * The owner stopped over a recorded signed-commits rule: refused by the rule's
 * own read, or by push admission, whose error ends with the settings advice.
 */
export function goalOwnerRefusedForSigning(
  owner: NonNullable<Awaited<ReturnType<typeof loadGoalPublicationOwner>>>,
): boolean {
  const notice = owner.failureNotice;
  return (
    owner.state === "dead" &&
    notice !== null &&
    "stage" in notice &&
    notice.stage === "goal_push_start" &&
    (notice.cause === "signed_commits_required" ||
      owner.lastError?.endsWith(SIGNED_COMMITS_SETTINGS_SUFFIX) === true)
  );
}

/** Rearm options that drop only a stored goal-owner wait and its backoff; other failures keep theirs. */
export function goalOwnerWaitCleanup(
  lastError: string | null,
): Pick<RearmEffectOptions, "clearRetryGate" | "changes"> {
  return lastError === GOAL_OWNER_WAIT_REASON
    ? { clearRetryGate: true, changes: { ...effectRetryReset, lastError: null } }
    : {};
}

/**
 * Once the cycle's current goal publication owner leaves pending/leased, wake
 * the Result publications of that cycle waiting on it. Both sides hold the
 * task row lock, so a wait committed first is woken here and a wait taken
 * after this settlement sees the settled owner. A cleared compatibility
 * diagnostic changes the Result view, which the caller declares.
 */
export async function wakeResultPublicationsAfterGoalOwner(
  tx: Tx,
  effect: TaskEffectRow,
): Promise<{ clearedDiagnostic: boolean }> {
  const none = { clearedDiagnostic: false };
  if (effect.effectKind !== "goal_reached_publish") return none;
  const owner = await loadGoalPublicationOwner(tx, effect.taskId, effect.originCycle);
  if (owner?.id !== effect.id || owner.state === "pending" || owner.state === "leased") return none;
  const waiting = await tx
    .select({ id: taskEffects.id, lastError: taskEffects.lastError })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, effect.taskId),
        eq(taskEffects.effectKind, "result_publish"),
        eq(taskEffects.originCycle, effect.originCycle),
        eq(taskEffects.state, "pending"),
      ),
    );
  let clearedDiagnostic = false;
  for (const row of waiting) {
    const cleanup = goalOwnerWaitCleanup(row.lastError);
    const rearmed = await rearmEffect(tx, row.id, {
      predicate: eq(taskEffects.state, "pending"),
      ...cleanup,
    });
    if (cleanup.changes && rearmed.length === 1) clearedDiagnostic = true;
  }
  return { clearedDiagnostic };
}
