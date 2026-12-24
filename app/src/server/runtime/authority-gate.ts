import { withLockSite } from "@/server/db/error";
import { acquireRowLocks } from "@/server/db/row-lock-busy";
import { asc, inArray, sql } from "drizzle-orm";
import { runtimeAuthorityGates } from "@/server/db/schema";
import type { AppDb } from "@/server/db/client";
import { withSchedulerAdmission } from "@/server/scheduler/admission-context";
import type { AppDbOrTx } from "./session-authority";

/**
 * Cap each later lock wait of this transaction at 2 s, or at the shorter limit already set.
 * Re-read on every call: transaction-local settings follow savepoint rollback.
 */
export async function limitLockWaits(tx: AppDbOrTx): Promise<void> {
  await tx.execute(sql`SELECT set_config('lock_timeout',
    CASE WHEN current_setting('lock_timeout')::interval = interval '0'
      OR current_setting('lock_timeout')::interval > interval '2 seconds'
    THEN '2000ms' ELSE current_setting('lock_timeout') END, true)`);
}

const limitedHandles = new WeakSet<object>();

/**
 * A handle whose every transaction gives up a busy lock after 2 s, whoever opens it. For
 * work that calls into shared code and is repeated as a whole by its owner.
 */
export function withLimitedLockWaits(db: AppDb, signal?: AbortSignal): AppDb {
  const limited = withSchedulerAdmission(db, { prelock: limitLockWaits, signal });
  limitedHandles.add(limited);
  return limited;
}

export function hasLimitedLockWaits(db: object): boolean {
  return limitedHandles.has(db);
}

/**
 * Acquire sorted gates before runtime capacity and owner locks. Canvas locks
 * precede gates on Canvas-capable paths; exclusive writers follow that order.
 * See session-authority.ts for the domain runtime SHARE exceptions.
 */
export async function lockRuntimeAuthorityGates(
  tx: AppDbOrTx,
  runtimeIds: readonly string[],
  mode: "share" | "update" = "share",
  options?: { noWait: true },
): Promise<string[]> {
  const site = "runtime authority gate";
  return withLockSite(site, async () => {
    if (runtimeIds.length === 0) return [];
    await limitLockWaits(tx);
    const ids = [...new Set(runtimeIds)].sort();
    const query = tx
      .select()
      .from(runtimeAuthorityGates)
      .where(inArray(runtimeAuthorityGates.runtimeId, ids))
      .orderBy(asc(runtimeAuthorityGates.runtimeId));
    const rows = options?.noWait
      ? await acquireRowLocks(tx, {
          site,
          ids,
          lock: () => query.for(mode, { skipLocked: true }),
          idOf: (row) => row.runtimeId,
          existing: async (missing, db) =>
            (
              await db
                .select({ id: runtimeAuthorityGates.runtimeId })
                .from(runtimeAuthorityGates)
                .where(inArray(runtimeAuthorityGates.runtimeId, missing))
            ).map((row) => row.id),
        })
      : await query.for(mode);
    return rows.map((row) => row.runtimeId);
  });
}
