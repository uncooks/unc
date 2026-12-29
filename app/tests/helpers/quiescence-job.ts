import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { tasks } from "@/server/db/schema";
import {
  createTaskQuiescenceJob,
  quiescenceClaimableSql,
} from "@/server/engine/task-quiescence-job";
import {
  claimDueRows,
  executeDueWorkItem,
  type DueWorkBatchResult,
} from "@/server/scheduler/due-work";
import { quiescenceColumns } from "@/server/scheduler/due-work-columns";

/** Select the fixture task without taking leases on other tasks in the test. */
export async function runQuiescenceForTask(
  db: AppDb,
  options: { now?: Date; taskId: string },
): Promise<DueWorkBatchResult> {
  const leaseMs = 5 * 60_000;
  const [row] = await claimDueRows(db, {
    ...quiescenceColumns,
    limit: 1,
    now: options.now,
    leaseMs,
    extraPredicate: and(quiescenceClaimableSql(), eq(tasks.id, options.taskId)),
  });
  if (!row) return { claimed: 0, failed: 0, errors: [] };
  const outcome = await executeDueWorkItem(createTaskQuiescenceJob(db, { leaseMs }), {
    row,
    now: options.now,
  });
  if ("retryable" in outcome) {
    return { claimed: 1, failed: 1, errors: [outcome.error ?? new Error(outcome.retryable)] };
  }
  return { claimed: 1, failed: 0, errors: [] };
}
