export const RUNTIME_SIGNAL_LANE_CONCURRENCY = 16;
export const RUNTIME_SIGNAL_BARRIER = "barrier";

export interface RuntimeSignalCoalescing {
  /** Exact signal type and execution identity. */
  identity: string;
  /** Keep the latest positive context window alongside a newer count-only frame. */
  positiveWindow?: boolean;
  /** An ordinary frame without a process sample cannot replace one carrying it. */
  hasResourceSample?: boolean;
  /**
   * A latest-value durable frame. It fences telemetry like any durable frame,
   * and absorbs a queued same-identity predecessor instead of fencing it.
   */
  durable?: true;
  /** Takes over a superseded durable predecessor, whose own run never starts. */
  absorb?: (previous: RuntimeSignalCoalescing) => void;
}

interface LaneItem {
  key?: string;
  coalescing?: RuntimeSignalCoalescing;
  run: () => Promise<void>;
  resolve: () => void;
  reject: (error: Error) => void;
}

/** Arrival-ordered task lanes. Barriers wait in both directions. */
export class RuntimeSignalLanes {
  private readonly queue: LaneItem[] = [];
  private readonly running = new Set<string>();
  private readonly work = new Set<Promise<void>>();
  private assignment = Promise.resolve();
  private invalidated = false;

  constructor(private readonly concurrency = RUNTIME_SIGNAL_LANE_CONCURRENCY) {
    if (concurrency < 1) throw new Error("Signal lane concurrency must be positive");
  }

  schedule(
    key: string | Promise<string> | (() => Promise<string>),
    run: () => Promise<void>,
    coalescing?: RuntimeSignalCoalescing,
  ): Promise<void> {
    if (this.invalidated) return Promise.resolve();
    let item: LaneItem;
    const done = new Promise<void>((resolve, reject) => {
      item = { run, resolve, reject, coalescing };
      this.queue.push(item);
    });
    this.work.add(done);
    void done.then(
      () => this.work.delete(done),
      () => this.work.delete(done),
    );
    // Observe an eager key rejection immediately, even behind an earlier miss.
    const resolution =
      typeof key === "function"
        ? undefined
        : Promise.resolve(key).then(
            (value) => ({ value }),
            (error: Error) => ({ error }),
          );
    // Resolution itself stays in arrival order, including asynchronous cache misses.
    this.assignment = this.assignment.then(async () => {
      try {
        if (!this.queue.includes(item)) return;
        const resolved = resolution
          ? await resolution
          : { value: await (typeof key === "function" ? key() : key) };
        if ("error" in resolved) throw resolved.error;
        if (!this.invalidated) {
          item.key = resolved.value;
          this.coalesce(item);
          this.pump();
        }
      } catch (error) {
        const index = this.queue.indexOf(item);
        if (index >= 0) this.queue.splice(index, 1);
        item.reject(error instanceof Error ? error : new Error(String(error)));
        this.pump();
      }
    });
    return done;
  }

  private coalesce(item: LaneItem): void {
    const coalescing = item.coalescing;
    if (!coalescing || item.key === RUNTIME_SIGNAL_BARRIER) return;
    for (let index = this.queue.indexOf(item) - 1; index >= 0; index -= 1) {
      const previous = this.queue[index];
      if (!previous?.key || previous.key === RUNTIME_SIGNAL_BARRIER) break;
      if (previous.key !== item.key) continue;
      // Durable facts and previews fence telemetry within the same task; a
      // latest-value durable frame passes only over coalescable frames.
      if (!previous.coalescing) break;
      if (previous.coalescing.durable && !coalescing.durable) break;
      if (previous.coalescing.identity !== coalescing.identity) continue;
      if (previous.coalescing.hasResourceSample && !coalescing.hasResourceSample) break;
      if (previous.coalescing.positiveWindow && !coalescing.positiveWindow) continue;
      if (coalescing.durable) coalescing.absorb?.(previous.coalescing);
      this.queue.splice(index, 1);
      // Settle the replaced item's own promise, releasing its budget exactly once.
      previous.resolve();
    }
  }

  invalidate(): void {
    this.invalidated = true;
    for (const item of this.queue.splice(0)) item.resolve();
  }

  async drain(): Promise<void> {
    await this.assignment;
    await Promise.allSettled([...this.work]);
  }

  private pump(): void {
    if (this.invalidated || this.running.has(RUNTIME_SIGNAL_BARRIER)) return;
    for (let index = 0; index < this.queue.length && this.running.size < this.concurrency;) {
      const item = this.queue[index];
      if (!item?.key) break;
      if (item.key === RUNTIME_SIGNAL_BARRIER && (index > 0 || this.running.size > 0)) break;
      if (this.running.has(item.key)) {
        index += 1;
        continue;
      }
      this.queue.splice(index, 1);
      const key = item.key;
      this.running.add(key);
      void Promise.resolve()
        .then(item.run)
        .then(item.resolve, (error: Error) => {
          item.reject(error);
        })
        .finally(() => {
          this.running.delete(key);
          this.pump();
        });
      if (key === RUNTIME_SIGNAL_BARRIER) break;
    }
  }
}

export interface OrderedFrame {
  epoch: string;
  sequence: number;
  committed: boolean;
}

/** The cursor covers committed arrived facts without jumping an outstanding hole. */
export class RuntimeSignalPrefix {
  private frames: OrderedFrame[] = [];
  private installed: { epoch: string; highWater: number } | undefined;

  register(epoch: string, sequence: number): OrderedFrame {
    const frame = { epoch, sequence, committed: false };
    if (!this.installed || epoch !== this.installed.epoch || sequence > this.installed.highWater)
      this.frames.push(frame);
    return frame;
  }

  install(epoch: string, highWater: number): void {
    this.installed = { epoch, highWater };
    this.frames = this.frames.filter(
      (frame) => frame.epoch === epoch && frame.sequence > highWater,
    );
  }

  settle(frame: OrderedFrame): number | undefined {
    if (frame.committed) return undefined;
    frame.committed = true;
    const installed = this.installed;
    if (!installed || frame.epoch !== installed.epoch) return undefined;
    const pending = this.frames.filter((entry) => entry.epoch === installed.epoch);
    const hole = Math.min(
      ...pending.filter((entry) => !entry.committed).map((entry) => entry.sequence),
    );
    const prefix = Math.max(
      installed.highWater,
      ...pending
        .filter((entry) => entry.committed && entry.sequence < hole)
        .map((entry) => entry.sequence),
    );
    if (prefix <= installed.highWater) return undefined;
    installed.highWater = prefix;
    this.frames = this.frames.filter(
      (entry) => entry.epoch === installed.epoch && entry.sequence > prefix,
    );
    return prefix;
  }

  clear(): void {
    this.frames = [];
    this.installed = undefined;
  }
}
