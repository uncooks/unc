// Load retention handlers before fixtures start lock barriers.
import "@/server/engine/retention/task-data-retention";
import "@/server/engine/retention/conversation-retention";
import { eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { tasks, taskStates } from "@/server/db/schema";
import { runDueWorkJobBatch, type DueWorkBatchResult } from "@/server/scheduler/due-work";
import { dueWorkTime, registerSchedulerDueWorkJobs } from "@/server/scheduler/due-work-jobs";

export interface DrainDueJobOptions {
  limit?: number;
  maxBatches?: number;
}

/** Drain due demand at one clock. Future and failed retry deadlines stay pending. */
export async function drainDueJob(
  db: AppDb,
  jobName: string,
  now?: Date,
  options: DrainDueJobOptions = {},
): Promise<DueWorkBatchResult> {
  const unregister = registerSchedulerDueWorkJobs(db, { includeRetention: true });
  const result: DueWorkBatchResult = { claimed: 0, failed: 0, errors: [] };
  try {
    const at = await dueWorkTime(db, now);
    for (let batch = 0; batch < (options.maxBatches ?? 1000); batch++) {
      const next = await runDueWorkJobBatch(db, jobName, { now: at, limit: options.limit });
      if (next.gated) throw new Error(`due-work job claim is gated: ${jobName}`);
      result.claimed += next.claimed;
      result.failed += next.failed;
      result.errors.push(...next.errors);
      if (next.claimed === 0) return result;
    }
    if (options.maxBatches === undefined) throw new Error(`due-work job did not drain: ${jobName}`);
    return result;
  } finally {
    unregister();
  }
}

/** Drain both task-owned retention policies and report their business transitions. */
export async function drainRetentionJobs(db: AppDb, now?: Date) {
  const at = await dueWorkTime(db, now);
  const snapshot = () =>
    db
      .select({ id: tasks.id, phase: taskStates.phase, assessMode: taskStates.assessMode })
      .from(tasks)
      .innerJoin(taskStates, eq(taskStates.taskId, tasks.id));
  const before = await snapshot();
  for (const name of ["task-data-retention", "conversation-retention"]) {
    const batch = await drainDueJob(db, name, at);
    if (batch.errors.length) throw new AggregateError(batch.errors, name + " failed");
  }
  const after = await snapshot(),
    byId = new Map(after.map((row) => [row.id, row]));
  return {
    tasksDeleted: before.length - after.length,
    conversationsReaped: before.filter(
      (row) =>
        row.phase === "assess" &&
        row.assessMode === "dormant" &&
        byId.get(row.id)?.phase === "closed",
    ).length,
  };
}
