import {
  partialMatchKey,
  type InvalidateOptions,
  type Query,
  type QueryClient,
  type QueryKey,
} from "@tanstack/react-query";
import { onClientCacheReset } from "@/lib/client-cache/generation";
import { subscribeWhileAlive } from "@/lib/owned-subscription";

/** Quiet period after the last queued frame before its slices refetch. */
export const SLICE_INVALIDATION_DEBOUNCE_MS = 250;
/** Longest a queued slice waits behind a continuous stream of frames. */
export const SLICE_INVALIDATION_MAX_WAIT_MS = 750;

export interface SliceInvalidationTarget {
  /** Identity of the invalidated query family; one queued entry per key. */
  key: string;
  /** Partial key matching every query the invalidation refreshes. */
  queryKey: QueryKey;
  invalidate: (options: InvalidateOptions) => Promise<void>;
}

interface PendingTarget extends SliceInvalidationTarget {
  /** Sequence of the latest enqueue; only a fetch started after it satisfies the target. */
  queuedSeq: number;
  waiters: (() => void)[];
}

/**
 * Coalesces frame- and heal-driven slice invalidations per `QueryClient`.
 *
 * A burst of frames queues each query family once and flushes after
 * {@link SLICE_INVALIDATION_DEBOUNCE_MS} of quiet, at most
 * {@link SLICE_INVALIDATION_MAX_WAIT_MS} after the first queued frame. At flush a
 * family whose every query started fetching after its latest enqueue is
 * already satisfied; one still fetching a request started before it gets a
 * single invalidation once that request settles; anything else invalidates
 * now. Invalidations never cancel an in-flight request.
 */
export class TaskSliceInvalidationCoalescer {
  private seq = 0;
  /** Bumped by reset; settling work from an earlier epoch stops. */
  private epoch = 0;
  private readonly fetchStarts = new WeakMap<object, number>();
  private readonly pending = new Map<string, PendingTarget>();
  private sealed: PendingTarget[] = [];
  /** One fence per enqueue, keyed by its `queuedSeq`, from enqueue until its entry settles. */
  private readonly outstanding = new Map<
    number,
    { promise: Promise<void>; resolve: () => void; queryKey: QueryKey }
  >();
  private readonly listeners = new Set<() => void>();
  private firstQueuedAt: number | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly unsubscribe: () => void;
  private readonly unsubscribeReset: () => void;

  constructor(
    private readonly queryClient: QueryClient,
    private readonly options: { debounceMs?: number; maxWaitMs?: number } = {},
  ) {
    this.unsubscribe = queryClient.getQueryCache().subscribe((event) => {
      if (event.type === "updated" && event.action.type === "fetch")
        this.fetchStarts.set(event.query, ++this.seq);
    });
    // Outgoing-session work must not invalidate the incoming session's queries.
    this.unsubscribeReset = subscribeWhileAlive(this, onClientCacheReset, (coalescer) => {
      coalescer.reset();
    });
  }

  enqueue(target: SliceInvalidationTarget): Promise<void> {
    const queuedSeq = ++this.seq;
    const existing = this.pending.get(target.key);
    const entry: PendingTarget = existing
      ? { ...existing, ...target, queuedSeq }
      : { ...target, queuedSeq, waiters: [] };
    this.pending.set(target.key, entry);
    const now = Date.now();
    this.firstQueuedAt ??= now;
    this.schedule(now);
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    const finish = () => {
      if (!this.outstanding.delete(queuedSeq)) return;
      resolve();
      this.notify();
    };
    this.outstanding.set(queuedSeq, { promise, resolve: finish, queryKey: target.queryKey });
    entry.waiters.push(finish);
    this.notify();
    return promise;
  }

  /**
   * True while any unresolved fence targets a family that `queryKey` belongs
   * to. Fences are tracked per enqueue, so two overlapping enqueues of one
   * family each hold it until their own entry settles.
   */
  isQueued(queryKey: QueryKey): boolean {
    for (const fence of this.outstanding.values())
      if (partialMatchKey(queryKey, fence.queryKey)) return true;
    return false;
  }

  /** Notified when a fence is added or resolved, and on every flush. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }

  /** Wait for the enqueues issued by the time of this call. */
  whenIdle(): Promise<void> {
    const cutoff = this.seq;
    // Future enqueues of the same family must not advance this batch's read
    // fence. They may still share the same satisfying fetch at flush.
    this.sealed.push(...this.pending.values());
    this.pending.clear();
    return Promise.all(
      [...this.outstanding].flatMap(([seq, entry]) => (seq <= cutoff ? [entry.promise] : [])),
    ).then(() => undefined);
  }

  /** Drop queued work, releasing its waiters without invalidating. */
  reset(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    this.firstQueuedAt = undefined;
    this.epoch += 1;
    this.pending.clear();
    this.sealed = [];
    for (const entry of this.outstanding.values()) entry.resolve();
  }

  stop(): void {
    this.reset();
    this.unsubscribe();
    this.unsubscribeReset();
  }

  private schedule(now: number): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    const debounce = this.options.debounceMs ?? SLICE_INVALIDATION_DEBOUNCE_MS;
    const maxWait = this.options.maxWaitMs ?? SLICE_INVALIDATION_MAX_WAIT_MS;
    const deadline = (this.firstQueuedAt ?? now) + maxWait;
    this.timer = setTimeout(
      () => {
        this.flush();
      },
      Math.max(0, Math.min(debounce, deadline - now)),
    );
  }

  private flush(): void {
    this.timer = undefined;
    this.firstQueuedAt = undefined;
    const pending = [...this.sealed, ...this.pending.values()];
    this.sealed = [];
    this.pending.clear();
    this.notify();
    for (const entry of pending) {
      const finish = () => {
        for (const resolve of entry.waiters) resolve();
      };
      void this.settle(entry, this.epoch).then(finish, finish);
    }
  }

  private async settle(entry: PendingTarget, epoch: number): Promise<void> {
    while (epoch === this.epoch) {
      const queries = this.queryClient.getQueryCache().findAll({ queryKey: entry.queryKey });
      const startedAfter = (query: Query) => (this.fetchStarts.get(query) ?? 0) > entry.queuedSeq;
      if (queries.length > 0 && queries.every(startedAfter)) {
        await Promise.allSettled(queries.map((query) => Promise.resolve(query.promise)));
        return;
      }
      const stale = queries.filter(
        (query) => query.state.fetchStatus === "fetching" && !startedAfter(query),
      );
      if (stale.length === 0) {
        await entry.invalidate({ cancelRefetch: false });
        return;
      }
      await Promise.allSettled(stale.map((query) => Promise.resolve(query.promise)));
    }
  }
}

const coalescers = new WeakMap<QueryClient, TaskSliceInvalidationCoalescer>();

export function getTaskSliceInvalidationCoalescer(
  queryClient: QueryClient,
): TaskSliceInvalidationCoalescer {
  const existing = coalescers.get(queryClient);
  if (existing) return existing;
  const coalescer = new TaskSliceInvalidationCoalescer(queryClient);
  coalescers.set(queryClient, coalescer);
  return coalescer;
}
