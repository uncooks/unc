import {
  CancelledError,
  hashKey,
  partialMatchKey,
  type InvalidateOptions,
  type Query,
  type QueryCacheNotifyEvent,
  type QueryClient,
  type QueryKey,
} from "@tanstack/react-query";
import { onClientCacheReset } from "@/lib/client-cache/generation";
import { subscribeWhileAlive } from "@/lib/owned-subscription";
import type { TaskCacheValue } from "@/lib/task-entity-cache";
import { responseViewVersion } from "@/lib/task-view-version";

/** Quiet period after the last queued frame before its slices refetch. */
export const SLICE_INVALIDATION_DEBOUNCE_MS = 250;
/** Longest a queued slice waits behind a continuous stream of frames. */
export const SLICE_INVALIDATION_MAX_WAIT_MS = 750;
/** A read that takes longer than this is slow: the next queued read of its query pauses. */
export const SLICE_SLOW_READ_MS = 750;
/** Longest pause after a slow read; a shorter read pauses for as long as it took. */
export const SLICE_REFETCH_MAX_WAIT_MS = 5000;
/** Extra wait after the earliest pause ends, so slices read by one request leave together. */
export const SLICE_RELEASE_GRACE_MS = 50;

export interface SliceInvalidationTarget {
  /** Identity of the invalidated query family; one queued entry per key. */
  key: string;
  /** Partial key matching every query the invalidation refreshes. */
  queryKey: QueryKey;
  /**
   * Task version the refetch has to reach, for queries whose response carries a
   * `viewVersion`. Without it only a fetch started after the enqueue counts.
   */
  atVersion?: number;
  invalidate: (options: InvalidateOptions) => Promise<void>;
}

/** The key every source of refetches uses for one query path and scope, so their targets merge. */
export function sliceTargetKey(
  path: string,
  input: { projectId?: string; taskId: string },
): string {
  return `${path}:${hashKey([input])}`;
}

interface PendingTarget extends SliceInvalidationTarget {
  /** Sequence of the latest enqueue; a fetch started after it satisfies the target. */
  queuedSeq: number;
  waiters: (() => void)[];
}

/** What the server reads of one query showed. In-memory writes leave it unchanged. */
interface ReadRecord {
  /** Sequence of the latest fetch start. */
  startSeq: number;
  startedAt: number;
  /** End and duration of the latest read that succeeded or failed. */
  ended?: { at: number; duration: number };
  /** `viewVersion` of the latest successful response. */
  version?: number;
}

/**
 * Coalesces frame- and heal-driven slice invalidations per `QueryClient`.
 *
 * A burst of frames queues each query family once and flushes after
 * {@link SLICE_INVALIDATION_DEBOUNCE_MS} of quiet, at most
 * {@link SLICE_INVALIDATION_MAX_WAIT_MS} after the first queued frame. A flushed
 * family then settles on its own:
 *
 * 1. It is done once every query is satisfied: its last response already has
 *    the wanted version, or its fetch started after the latest enqueue.
 * 2. While an older request is still running, it waits for that request and
 *    starts over.
 * 3. After a slow read it pauses for as long as the read took, at most
 *    {@link SLICE_REFETCH_MAX_WAIT_MS}, and starts over.
 * 4. Otherwise it invalidates now. Invalidations never cancel a running request.
 */
export class TaskSliceInvalidationCoalescer {
  private seq = 0;
  /** Bumped by reset; settling work from an earlier epoch stops. */
  private epoch = 0;
  private readonly reads = new WeakMap<object, ReadRecord>();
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
  /** Entries waiting out a slow read, released by one shared timer. */
  private readonly pauses = new Set<{ until: number; release: () => void }>();
  private pauseTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly unsubscribe: () => void;
  private readonly unsubscribeReset: () => void;

  constructor(
    private readonly queryClient: QueryClient,
    private readonly options: { debounceMs?: number; maxWaitMs?: number } = {},
  ) {
    this.unsubscribe = queryClient.getQueryCache().subscribe((event) => {
      if (event.type === "updated") this.recordRead(event.query as Query, event.action);
    });
    // Outgoing-session work must not invalidate the incoming session's queries.
    this.unsubscribeReset = subscribeWhileAlive(this, onClientCacheReset, (coalescer) => {
      coalescer.reset();
    });
  }

  /**
   * Queues `target`, merged with a queued entry of the same key. The merged
   * entry keeps a version only if both have one. `immediate` skips the debounce
   * window for the merged entry; the checks at settle still apply.
   */
  enqueue(
    target: SliceInvalidationTarget,
    { immediate = false }: { immediate?: boolean } = {},
  ): Promise<void> {
    const queuedSeq = ++this.seq;
    const existing = this.pending.get(target.key);
    const atVersion =
      existing === undefined
        ? target.atVersion
        : existing.atVersion === undefined || target.atVersion === undefined
          ? undefined
          : Math.max(existing.atVersion, target.atVersion);
    const entry: PendingTarget = {
      ...target,
      atVersion,
      queuedSeq,
      waiters: existing?.waiters ?? [],
    };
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
    if (immediate) {
      this.pending.delete(target.key);
      this.notify();
      this.start(entry);
    } else {
      this.pending.set(target.key, entry);
      const now = Date.now();
      this.firstQueuedAt ??= now;
      this.schedule(now);
      this.notify();
    }
    return promise;
  }

  private recordRead(
    query: Query,
    action: Extract<QueryCacheNotifyEvent, { type: "updated" }>["action"],
  ): void {
    if (action.type === "fetch") {
      this.reads.set(query, {
        ...this.reads.get(query),
        startSeq: ++this.seq,
        startedAt: Date.now(),
      });
      return;
    }
    const read = this.reads.get(query);
    if (!read) return;
    // Time spent offline says nothing about how slow the server is.
    if (action.type === "continue") read.startedAt = Date.now();
    else if (action.type === "success" && !action.manual) {
      read.version = responseViewVersion(query.state.data as TaskCacheValue | undefined);
      read.ended = { at: Date.now(), duration: Date.now() - read.startedAt };
    } else if (action.type === "error" && !(action.error instanceof CancelledError))
      read.ended = { at: Date.now(), duration: Date.now() - read.startedAt };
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
    if (this.pauseTimer !== undefined) clearTimeout(this.pauseTimer);
    this.pauseTimer = undefined;
    const pauses = [...this.pauses];
    this.pauses.clear();
    for (const pause of pauses) pause.release();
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
    for (const entry of pending) this.start(entry);
  }

  private start(entry: PendingTarget): void {
    const finish = () => {
      for (const resolve of entry.waiters) resolve();
    };
    void this.settle(entry, this.epoch).then(finish, finish);
  }

  private startedAfter(query: Query, entry: PendingTarget): boolean {
    return (this.reads.get(query)?.startSeq ?? 0) > entry.queuedSeq;
  }

  private satisfies(query: Query, entry: PendingTarget): boolean {
    if (this.startedAfter(query, entry)) return true;
    const version = this.reads.get(query)?.version;
    return (
      entry.atVersion !== undefined &&
      version !== undefined &&
      version >= entry.atVersion &&
      query.state.data !== undefined &&
      !query.state.isInvalidated
    );
  }

  /** When the pause after this query's last slow read ends; 0 without one. */
  private pauseEnd(query: Query): number {
    const ended = this.reads.get(query)?.ended;
    if (!ended || ended.duration <= SLICE_SLOW_READ_MS || !query.isActive()) return 0;
    // A clock set back must not stretch the pause.
    return Math.min(ended.at, Date.now()) + Math.min(ended.duration, SLICE_REFETCH_MAX_WAIT_MS);
  }

  private pause(until: number): Promise<void> {
    return new Promise((release) => {
      this.pauses.add({ until, release });
      this.armPauseTimer();
    });
  }

  private armPauseTimer(): void {
    if (this.pauseTimer !== undefined) clearTimeout(this.pauseTimer);
    this.pauseTimer = undefined;
    if (this.pauses.size === 0) return;
    const earliest = Math.min(...[...this.pauses].map((pause) => pause.until));
    this.pauseTimer = setTimeout(
      () => {
        const now = Date.now();
        const over = [...this.pauses].filter((pause) => pause.until <= now);
        for (const pause of over) this.pauses.delete(pause);
        this.armPauseTimer();
        // Released in one tick, so their refetches share one HTTP request.
        for (const pause of over) pause.release();
      },
      Math.max(0, earliest + SLICE_RELEASE_GRACE_MS - Date.now()),
    );
  }

  private async settle(entry: PendingTarget, epoch: number): Promise<void> {
    while (epoch === this.epoch) {
      const queries = this.queryClient.getQueryCache().findAll({ queryKey: entry.queryKey });
      const behind = queries.filter((query) => !this.satisfies(query, entry));
      if (queries.length > 0 && behind.length === 0) {
        await Promise.allSettled(
          queries
            .filter((query) => this.startedAfter(query, entry))
            .map((query) => Promise.resolve(query.promise)),
        );
        return;
      }
      const running = behind.filter((query) => query.state.fetchStatus === "fetching");
      if (running.length > 0) {
        await Promise.allSettled(running.map((query) => Promise.resolve(query.promise)));
        continue;
      }
      const resumeAt = Math.max(0, ...behind.map((query) => this.pauseEnd(query)));
      if (resumeAt > Date.now()) {
        await this.pause(resumeAt);
        continue;
      }
      await entry.invalidate({ cancelRefetch: false });
      return;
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
