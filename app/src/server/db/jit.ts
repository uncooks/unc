import { sql } from "drizzle-orm";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { getTransactionParent } from "@/server/db/transaction-scope";

type Tx = Parameters<Parameters<AppDbOrTx["transaction"]>[0]>[0];

const configuredTransactions = new WeakSet<AppDbOrTx>();

/** Caller retains a transaction; set its small-statement policy once, including locked admission. */
export async function disableTransactionJit(tx: AppDbOrTx): Promise<void> {
  for (
    let ancestor: AppDbOrTx | undefined = tx;
    ancestor;
    ancestor = getTransactionParent(ancestor)
  ) {
    if (configuredTransactions.has(ancestor)) return;
  }
  await tx.execute(sql`SET LOCAL jit = off`);
  // Savepoint-local settings roll back with that savepoint: do not mark its parent.
  configuredTransactions.add(tx);
}

/**
 * Transaction for small, frequent scheduler statements (due-row claims, sweeps,
 * probes). They cannot amortize JIT compilation: sparse demand queries with many
 * subplans can compile for seconds and retain backend memory despite millisecond
 * execution. `SET LOCAL` keeps every other transaction on the session policy,
 * including graph rebuilds that share the pool.
 */
// oxlint-disable-next-line typescript/no-restricted-types -- preserve the callback's full inferred promise result.
export function withoutJit<P extends PromiseLike<unknown>>(
  db: AppDbOrTx,
  work: (tx: Tx) => P,
): Promise<Awaited<P>> {
  return db.transaction(async (tx): Promise<Awaited<P>> => {
    await disableTransactionJit(tx);
    return await work(tx);
  });
}
