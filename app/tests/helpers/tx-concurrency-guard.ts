import type { PGlite, Transaction } from "@electric-sql/pglite";

export const CONCURRENT_TX_QUERY_MESSAGE =
  "query issued on a transaction while another query on it is still in flight";

const guarded = new WeakSet<PGlite>();

/**
 * Make every PGlite transaction refuse overlapping queries.
 *
 * In production a drizzle transaction holds ONE pg client. Two queries
 * scheduled together on it (a `Promise.all` over `tx`, or over a helper that
 * received `tx` typed as `AppDb`) queue on that client: pg 8 warns once per
 * process and pg@9 throws. PGlite serializes them silently, so the default lane
 * never sees it. This guard counts in-flight `query`/`exec` calls per
 * transaction and rejects the second one, so any tested path that fans out over
 * a transaction fails here, whichever file the fan-out lives in. Queries on the
 * root handle stay unguarded: production runs those on a Pool.
 */
export function guardTransactionConcurrency(pglite: PGlite): void {
  if (guarded.has(pglite)) return;
  guarded.add(pglite);
  const transaction = pglite.transaction.bind(pglite);
  pglite.transaction = <T>(callback: (tx: Transaction) => Promise<T>): Promise<T> =>
    transaction((tx) => callback(guardedTransaction(tx)));
}

function guardedTransaction(tx: Transaction): Transaction {
  let inFlight = 0;
  const serialOnly = async <R>(statement: string, run: () => Promise<R>): Promise<R> => {
    if (inFlight > 0) {
      throw new Error(`${CONCURRENT_TX_QUERY_MESSAGE}: ${statement.slice(0, 200)}`);
    }
    inFlight += 1;
    try {
      return await run();
    } finally {
      inFlight -= 1;
    }
  };
  const proxy = Object.create(tx) as Transaction;
  proxy.query = (query, params, options) =>
    serialOnly(query, () => tx.query(query, params, options));
  proxy.exec = (query, options) => serialOnly(query, () => tx.exec(query, options));
  return proxy;
}
