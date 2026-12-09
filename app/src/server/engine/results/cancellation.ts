import { settlePendingAcceptanceOnAttemptExit } from "@/server/engine/result-accept-outcome-notice";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import {
  resolveStaleMergeNotificationsForTask,
  withNotificationPublicationTransaction,
} from "@/server/notifications/notifications";
import { and, eq, lt } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { bumpResultCards } from "@/server/db/result-card-bumps";
import { resultAttempts, taskResults, tasks } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";

type ResultRow = typeof taskResults.$inferSelect;

/**
 * Cancel one locked open Result. A `submitted` current attempt is cancelled
 * with it; any other attempt state is a recorded decision and stays.
 */
async function cancelLockedOpenResult(tx: Tx, result: ResultRow): Promise<boolean> {
  if (result.currentAttemptId) {
    const [attempt] = await tx
      .update(resultAttempts)
      .set({ state: "cancelled", updatedAt: new Date() })
      .where(
        and(eq(resultAttempts.id, result.currentAttemptId), eq(resultAttempts.state, "submitted")),
      )
      .returning({ id: resultAttempts.id });
    if (attempt)
      await settlePendingAcceptanceOnAttemptExit(tx, {
        attemptId: attempt.id,
        code: "result_cancelled",
      });
  }
  const cancelled = await tx
    .update(taskResults)
    .set({ state: "cancelled", updatedAt: new Date() })
    .where(and(eq(taskResults.id, result.id), eq(taskResults.state, "open")))
    .returning({ id: taskResults.id });
  if (cancelled.length === 0) return false;
  if (result.currentAttemptId) await bumpResultCards(tx, result.currentAttemptId);
  await resolveStaleMergeNotificationsForTask(tx, result.taskId);
  return true;
}

async function lockOpenResult(
  tx: Tx,
  input: { taskId: string } & ({ cycle: number } | { beforeCycle: number }),
): Promise<ResultRow | undefined> {
  const [result] = await tx
    .select()
    .from(taskResults)
    .where(
      and(
        eq(taskResults.taskId, input.taskId),
        "cycle" in input
          ? eq(taskResults.cycle, input.cycle)
          : lt(taskResults.cycle, input.beforeCycle),
        eq(taskResults.state, "open"),
      ),
    )
    .for("update")
    .limit(1);
  return result;
}

/** Cancel the task's open Result of `expectedCycle`, if any. Returns whether it changed. */
export async function cancelOpenResultInTransaction(
  tx: AppDb | Tx,
  input: { taskId: string; expectedCycle: number },
): Promise<boolean> {
  if ("$client" in tx)
    return withNotificationPublicationTransaction(tx, async (ownerTx) => {
      await ownerTx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, input.taskId))
        .for(TASK_ROW_LOCK);
      return cancelOpenResultInTransaction(ownerTx, input);
    });
  const result = await lockOpenResult(tx, { taskId: input.taskId, cycle: input.expectedCycle });
  if (!result) return false;
  return cancelLockedOpenResult(tx, result);
}

/**
 * A provider merge closing `expectedCycle` cancels that cycle's open Result
 * when no merge can accept it: the current attempt is missing or no longer
 * `submitted` (changes requested, invalidated, cancelled). Provider merge
 * acceptance, the member merge retry and the document application all
 * require a `submitted` attempt, so nothing after the merge would settle it.
 * A `submitted` attempt is left to `provider_merge_reconcile`.
 */
export async function cancelUnacceptableMergedResultInTransaction(
  tx: Tx,
  input: { taskId: string; expectedCycle: number },
): Promise<boolean> {
  const result = await lockOpenResult(tx, { taskId: input.taskId, cycle: input.expectedCycle });
  if (!result) return false;
  if (result.currentAttemptId) {
    const [attempt] = await tx
      .select({ state: resultAttempts.state })
      .from(resultAttempts)
      .where(eq(resultAttempts.id, result.currentAttemptId))
      .for("update")
      .limit(1);
    if (attempt?.state === "submitted") return false;
  }
  return cancelLockedOpenResult(tx, result);
}

/**
 * A reopen into `reopenedCycle` cancels any Result still open from an earlier
 * cycle. A late owner of that Result (merge reconcile, member merge retry,
 * document application) then finds it settled and skips acceptance.
 */
export async function cancelPriorCycleOpenResultInTransaction(
  tx: Tx,
  input: { taskId: string; reopenedCycle: number },
): Promise<boolean> {
  const result = await lockOpenResult(tx, {
    taskId: input.taskId,
    beforeCycle: input.reopenedCycle,
  });
  if (!result) return false;
  return cancelLockedOpenResult(tx, result);
}
