import { dueWorkOutcome } from "@/server/scheduler/due-work";
import type { AppDb } from "@/server/db/client";
import type { DueWorkJob } from "@/server/scheduler/due-work";

/** Drive the same claim/run/complete contract as each replica's runner. */
export async function runHousekeepingJob<T>(
  db: AppDb,
  job: DueWorkJob<T>,
  now?: Date,
): Promise<number> {
  const rows = await job.claim(db, { limit: job.concurrency, now });
  for (const row of rows) {
    try {
      const nextDueAt = await job.run(row);
      await job.complete(row, dueWorkOutcome(nextDueAt));
    } catch (error) {
      await job.complete(row, {
        retryable: "execution_failed",
        error: error instanceof Error ? error : new Error(String(error)),
      });
      throw error;
    }
  }
  return rows.length;
}
