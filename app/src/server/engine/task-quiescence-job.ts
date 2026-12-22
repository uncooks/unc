import { lockMcpPauseTaskOwners, withMcpPauseScopeRetry } from "@/server/mcp/pause-authority";
import { closedTaskSql } from "@/server/scheduler/due-owner-liveness";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import {
  readTaskExecutionPaused,
  taskExecutionUnpausedSql,
} from "@/server/task-state/pause-policy";
import { handleTaskQuiescence } from "./review";
import { and, eq, sql, type SQL } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { tasks, taskStates } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import {
  claimDueRows,
  defineDueClaim,
  completeDueRow,
  releaseDueRow,
  executeDueWorkItem,
  renewDueRowLease,
  type DueRow,
  type DueWorkBatchResult,
  type DueWorkJob,
} from "@/server/scheduler/due-work";
import { quiescenceColumns } from "@/server/scheduler/due-work-columns";

const QUIESCENCE_LEASE_MS = 5 * 60_000;
const PAUSED_RECHECK_MS = 30_000;

/**
 * A closed task cannot pause itself, so only an inherited pause defers its closure
 * pass. That row stays due without a timer and is claimable once the pause lifts.
 */
export function quiescenceClaimableSql(): SQL<boolean> {
  return sql<boolean>`NOT (${closedTaskSql(sql`${tasks.id}`)}
    AND NOT ${taskExecutionUnpausedSql({ taskId: sql`${tasks.id}` })})`;
}

/** Open paused tasks re-check on a timer; closed ones park due now behind the claim gate. */
async function pausedNext(db: AppDbOrTx, taskId: string, now: Date): Promise<Date> {
  const [state] = await db
    .select({ phase: taskStates.phase })
    .from(taskStates)
    .where(eq(taskStates.taskId, taskId));
  return state?.phase === "closed" ? now : new Date(now.getTime() + PAUSED_RECHECK_MS);
}
interface QuiescenceClaim {
  row: DueRow<typeof tasks, "id" | "quiescenceClaimToken">;
  now?: Date;
}

/** The job carries only demand identity; every domain decision reads fresh owners. */
export function createTaskQuiescenceJob(
  db: AppDb,
  options: {
    run?: (db: AppDb, taskId: string) => Promise<void>;
    leaseMs?: number;
  } = {},
): DueWorkJob<QuiescenceClaim> {
  const leaseMs = options.leaseMs ?? QUIESCENCE_LEASE_MS;
  const run =
    options.run ??
    (async (db: AppDb, taskId: string) => {
      await handleTaskQuiescence(db, taskId, { propagateErrors: true });
    });
  const claim = defineDueClaim({
    ...quiescenceColumns,
    name: "task-quiescence",
    extraPredicate: quiescenceClaimableSql(),
  });
  return {
    planCases: () => claim.planCases(),
    name: "task-quiescence",
    pollMs: 1000,
    concurrency: 4,
    drainBacklog: true,
    claim: async (connection, options, signal) =>
      (await claimDueRows(connection, claim, { ...options, signal, leaseMs })).map((row) => ({
        row,
        now: options.now,
      })),
    release: ({ row, now }) =>
      releaseDueRow(quiescenceColumns, row.id, row.quiescenceClaimToken, now),
    run: async ({ row, now }, signal = new AbortController().signal) => {
      signal.throwIfAborted();
      const token = row.quiescenceClaimToken;
      if (!token) throw new Error("quiescence claim token missing");
      // A reclaimed lease cannot start a new pass with its captured task row.
      if (!(await renewDueRowLease(db, quiescenceColumns, row.id, token, leaseMs, now)))
        return { next: null };
      signal.throwIfAborted();
      if (await readTaskExecutionPaused(db, { taskId: row.id }))
        return {
          next: await pausedNext(db, row.id, await dueWorkTime(db, now)),
          preserveRetry: true,
        };
      signal.throwIfAborted();
      let renewal = Promise.resolve();
      let leaseError: Error | undefined;
      const timer = setInterval(
        () => {
          if (signal.aborted) return;
          renewal = renewal.then(async () => {
            if (signal.aborted) return;
            try {
              if (!(await renewDueRowLease(db, quiescenceColumns, row.id, token, leaseMs)))
                leaseError = new Error("quiescence lease lost");
            } catch (error) {
              leaseError = error instanceof Error ? error : new Error(String(error));
            }
          });
        },
        Math.max(1, Math.floor(leaseMs / 3)),
      );
      timer.unref();
      const stopRenewing = () => {
        clearInterval(timer);
      };
      signal.addEventListener("abort", stopRenewing, { once: true });
      try {
        // Policy declines are success. Dream/nudge claims independently CAS the
        // current task/coordinator before committing any irreversible action.
        await run(db, row.id);
      } finally {
        signal.removeEventListener("abort", stopRenewing);
        clearInterval(timer);
        await renewal;
      }
      if (leaseError) throw leaseError;
      return { next: null };
    },
    complete: async ({ row, now }, outcome) => {
      await withMcpPauseScopeRetry(() =>
        db.transaction(async (tx) => {
          // Completion serializes with Pause after the domain pass; a policy
          // decline still owns a future re-evaluation, not a completed due item.
          await lockMcpPauseTaskOwners(tx, { taskId: row.id });
          const deferred =
            !("retryable" in outcome) && (await readTaskExecutionPaused(tx, { taskId: row.id }));
          const completedOutcome = deferred
            ? {
                ...outcome,
                next: await pausedNext(tx, row.id, await dueWorkTime(tx, now)),
                preserveRetry: true,
              }
            : outcome;
          await completeDueRow(tx, {
            ...quiescenceColumns,
            id: row.id,
            token: row.quiescenceClaimToken ?? "",
            now,
            outcome: completedOutcome,
          });
        }),
      );
    },
  };
}

/** Deterministic scheduler protocol for tests and measured, explicit background work. */
export async function drainTaskQuiescenceJobs(
  db: AppDb,
  options: { limit?: number; now?: Date; taskId?: string } = {},
): Promise<DueWorkBatchResult> {
  const job = createTaskQuiescenceJob(db);
  const rows = await claimDueRows(db, {
    ...quiescenceColumns,
    limit: options.limit ?? job.concurrency,
    now: options.now,
    leaseMs: QUIESCENCE_LEASE_MS,
    extraPredicate: options.taskId
      ? and(quiescenceClaimableSql(), eq(tasks.id, options.taskId))
      : quiescenceClaimableSql(),
  });
  const errors: Error[] = [];
  for (const row of rows) {
    const outcome = await executeDueWorkItem(job, { row, now: options.now });
    if ("retryable" in outcome) errors.push(outcome.error ?? new Error(outcome.retryable));
  }
  return { claimed: rows.length, failed: errors.length, errors };
}
