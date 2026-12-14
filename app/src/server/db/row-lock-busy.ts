import type { AppDb } from "@/server/db/client";
import { registerRuntimePolicyError } from "@/server/replica/runtime-policy-errors";

export class RowLockBusyError extends Error {
  readonly code = "55P03";

  constructor(readonly site: string) {
    super("busy, try again");
    this.name = "RowLockBusyError";
  }
}
registerRuntimePolicyError("RowLockBusyError", RowLockBusyError.prototype);

type LockDb = AppDb | Parameters<Parameters<AppDb["transaction"]>[0]>[0];

/**
 * Claim rows once with SKIP LOCKED. Probe missing IDs without a lock, using
 * the same predicates, to distinguish contention from absence. On busy, let
 * the error unwind the transaction or savepoint that owns any partial locks.
 * A single-row write can supply `UPDATE … WHERE <preds> AND id =
 * (SELECT id … WHERE <preds> FOR NO KEY UPDATE SKIP LOCKED) RETURNING …`.
 */
export async function acquireRowLocks<Row, Id extends string | number, Db extends LockDb>(
  tx: Db,
  options: {
    site: string;
    ids: readonly Id[];
    lock: (tx: Db) => PromiseLike<Row[]>;
    idOf: (row: Row) => Id;
    existing: (missing: Id[], tx: Db) => PromiseLike<readonly Id[]>;
    onLocked?: (row: Row) => void;
  },
): Promise<Row[]> {
  const rows = await options.lock(tx);
  const locked = new Set(rows.map(options.idOf));
  const missing = [...new Set(options.ids)].filter((id) => !locked.has(id));
  if (missing.length > 0 && (await options.existing(missing, tx)).length > 0) {
    throw new RowLockBusyError(options.site);
  }
  if (options.onLocked) for (const row of rows) options.onLocked(row);
  return rows;
}
