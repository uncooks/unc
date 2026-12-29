import type { AppDb } from "@/server/db/client";
import { createTaskQuiescenceJob } from "@/server/engine/task-quiescence-job";
import { executeDueWorkItem, type DueWorkBatchResult } from "@/server/scheduler/due-work";

export async function runQuiescenceForTask(
  db: AppDb,
  options: { now?: Date; taskId: string },
): Promise<DueWorkBatchResult> {
  const job = createTaskQuiescenceJob(db);
  const claims = await job.claim(db, { limit: 100, now: options.now });
  const result: DueWorkBatchResult = { claimed: 0, failed: 0, errors: [] };
  for (const claim of claims) {
    if (claim.row.id !== options.taskId) {
      await db.transaction(async (tx) => {
        for (const release of job.release?.(claim) ?? []) await release(tx);
      });
      continue;
    }
    result.claimed++;
    const outcome = await executeDueWorkItem(job, claim);
    if ("retryable" in outcome) {
      result.failed++;
      result.errors.push(outcome.error ?? new Error(outcome.retryable));
    }
  }
  return result;
}
