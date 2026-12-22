import type { QueryClient, QueryKey } from "@tanstack/react-query";

/**
 * A direct read of one cached query, settled against the page's own reads of
 * the same query.
 *
 * The request link queues a read of a query key behind the request already
 * out for it, so a cache read still out when a direct read answers was sent
 * after it and is newer. Cancelling it would lose that answer: it is waited
 * for instead, and so is the read that replaces it when it is cancelled.
 */
export interface ObservedReads<T> {
  /** Its query state is a new object whenever the query is read, set or invalidated. */
  queryClient: Pick<QueryClient, "isFetching" | "getQueryState" | "getQueryCache">;
  queryKey: QueryKey;
  /** Settles with the cache's read of the query, answered or cancelled. */
  join: () => Promise<T>;
}

export interface CachedQueryRead<T> extends ObservedReads<T> {
  /** One request, sent now. */
  read: () => Promise<T>;
  publish: (value: T) => void;
  /** Whether two answers describe the same state. */
  same: (a: T, b: T) => boolean;
}

/** Cache reads replacing each other that a direct read waits through before it gives up. */
const MAX_JOINED_READS = 4;

/** Other reads of the query kept changing it, so the direct read published nothing. */
export class ReadConflictError extends Error {
  constructor() {
    super("The settings changed while they were being read. Check again.");
  }
}

/** Resolves once no read of the query from the cache is out. */
export async function settleObservedReads<T>(reads: ObservedReads<T>): Promise<void> {
  const { queryClient, queryKey } = reads;
  for (let joined = 0; queryClient.isFetching({ queryKey, exact: true }) > 0; joined += 1) {
    if (joined === MAX_JOINED_READS) throw new ReadConflictError();
    await reads.join().catch(() => undefined);
  }
}

/**
 * Reads the query straight from the server and publishes the answer, unless
 * the query was read, set or invalidated while this read was out. Then a
 * current cached answer equal to this one settles the read; anything else is
 * checked once more with a read sent after it. A second change publishes
 * nothing and rejects with `ReadConflictError`; a failed read rejects with its
 * error. The cache is never taken for an answer.
 *
 * A query already marked stale, such as one whose last read failed, is
 * published over only while something on the page observes it, before and
 * after the read: every mark refetches an observed query, and that read shows
 * here. Unobserved, marking it again changes nothing the cache records, so a
 * later mark is invisible here and publishing would erase it. The answer is
 * then returned unpublished, and the next read of the cache decides what it
 * shows.
 */
export async function readAuthoritative<T>(query: CachedQueryRead<T>): Promise<T> {
  const state = () => query.queryClient.getQueryState<T>(query.queryKey);
  const observed = () =>
    query.queryClient
      .getQueryCache()
      .find({ queryKey: query.queryKey, exact: true })
      ?.isActive() === true;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const before = state();
    const watched = before?.isInvalidated === true && observed();
    const value = await query.read();
    await settleObservedReads(query);
    const after = state();
    if (after === before) {
      if (!after?.isInvalidated || (watched && observed())) query.publish(value);
      return value;
    }
    if (after && !after.isInvalidated && after.data !== undefined && query.same(after.data, value))
      return value;
  }
  throw new ReadConflictError();
}
