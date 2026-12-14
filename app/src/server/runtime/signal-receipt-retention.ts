import type {
  TasklessExpiryCandidate,
  TasklessExpiryGuards,
} from "@/server/scheduler/taskless-expiry";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { runtimes, runtimeSignalReceiptRetention, runtimeSignalReceipts } from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import type { Tx } from "@/server/task-state/tx";
import type { AppDbOrTx } from "./session-authority";

export const RUNTIME_SIGNAL_RECEIPT_LEASE_MS = 30_000;

export function finishedReceiptSql(result: SQL = sql`${runtimeSignalReceipts.result}`): SQL {
  return sql`${result} IN ('completed', 'processed')`;
}

/**
 * Returns the seed count if this transaction initialized the counter. A newly finished
 * receipt is already visible to its own transaction and is counted in the seed.
 * A concurrent finisher not visible to this seed increments the winning counter.
 */
export async function seedRuntimeSignalReceiptCounter(
  tx: AppDbOrTx,
  runtimeId: string,
): Promise<number | undefined> {
  const result = await tx.execute<{ completed_count: number }>(sql`
    INSERT INTO ${runtimeSignalReceiptRetention} (runtime_id, completed_count, updated_at)
    SELECT ${runtimeId}, (
      SELECT count(*)::int FROM ${runtimeSignalReceipts}
      WHERE ${runtimeSignalReceipts.runtimeId} = ${runtimeId} AND ${finishedReceiptSql()}
    ), ${dbNow()}
    WHERE NOT EXISTS (
      SELECT 1 FROM ${runtimeSignalReceiptRetention}
      WHERE runtime_id = ${runtimeId} AND completed_count IS NOT NULL
    )
    ON CONFLICT (runtime_id) DO UPDATE SET
      completed_count = excluded.completed_count,
      updated_at = excluded.updated_at
    WHERE runtime_signal_receipt_retention.completed_count IS NULL
    RETURNING completed_count
  `);
  return result.rows[0]?.completed_count;
}

/** Counter first, then a nonwaiting receipt lock: finishers can lock in the opposite order. */
export async function expireRuntimeSignalReceipt(
  tx: Tx,
  candidate: TasklessExpiryCandidate,
  guards: TasklessExpiryGuards,
): Promise<boolean> {
  const [runtimeId, signalId] = candidate.keys;
  if (!runtimeId || !signalId) return false;
  // The runtime can disappear between discovery and seeding the FK-backed counter.
  const runtime = await tx
    .select({ id: runtimes.id })
    .from(runtimes)
    .where(eq(runtimes.id, runtimeId))
    .for("key share", { skipLocked: true });
  if (!runtime.length) return false;
  await seedRuntimeSignalReceiptCounter(tx, runtimeId);
  await tx
    .select({ runtimeId: runtimeSignalReceiptRetention.runtimeId })
    .from(runtimeSignalReceiptRetention)
    .where(eq(runtimeSignalReceiptRetention.runtimeId, runtimeId))
    .for("update");
  if (!(await guards.lock())) return false;
  const [receipt] = await tx
    .select({ finished: finishedReceiptSql().mapWith(Boolean) })
    .from(runtimeSignalReceipts)
    .where(
      and(
        eq(runtimeSignalReceipts.runtimeId, runtimeId),
        eq(runtimeSignalReceipts.signalId, signalId),
      ),
    );
  if (!receipt || !(await guards.delete())) return false;
  if (receipt.finished) {
    await tx
      .update(runtimeSignalReceiptRetention)
      .set({
        completedCount: sql`${runtimeSignalReceiptRetention.completedCount} - 1`,
        updatedAt: dbNow(),
      })
      .where(eq(runtimeSignalReceiptRetention.runtimeId, runtimeId));
  }
  return true;
}
