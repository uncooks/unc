import { errorText } from "@/lib/error-text";
import { createSerialDrain } from "@/lib/latest-wins-writer";

export type AsyncWriteResult = { ok: true } | { ok: false; error?: Error };

type Resolve = (result: AsyncWriteResult) => void;
interface Job {
  key: string;
  run(): Promise<AsyncWriteResult>;
  cancel?: Resolve[];
  intent?: {
    // The key preserves the pairing between the erased payload and its writer.
    // eslint-disable-next-line typescript/no-restricted-types
    values: unknown[];
    // eslint-disable-next-line typescript/no-restricted-types
    write(values: unknown[]): Promise<void>;
    recover?(error: Error): Promise<boolean>;
  };
  resolve: Resolve[];
}

/**
 * A serial lane with per-key coalescing. Replacements take the latest click's
 * position in the lane; intents only batch across adjacent jobs of the same key.
 */
export class AsyncWriteQueue {
  private readonly jobs: Job[] = [];
  private readonly failures = new Set<string>();
  private readonly waiters = new Map<Resolve, string | undefined>();
  private active: Job | undefined;
  private failedWrites = 0;
  private readonly drain = createSerialDrain(() => this.dispatch());

  constructor(private readonly options: { onEnqueue?: (key: string) => void } = {}) {}

  enqueue<R>(key: string, write: () => Promise<R>): Promise<AsyncWriteResult> {
    return new Promise((resolve) => {
      const index = this.jobs.findIndex((job) => job.key === key && !job.intent);
      const old = index === -1 ? undefined : this.jobs.splice(index, 1)[0];
      this.jobs.push({
        key,
        async run() {
          await write();
          return { ok: true };
        },
        resolve: [resolve],
        cancel: old ? [...(old.cancel ?? []), ...old.resolve] : undefined,
      });
      this.options.onEnqueue?.(key);
      this.drain();
    });
  }

  /**
   * The key identifies one intent writer. All callbacks for this key must
   * implement the same reducer; write derives its expected value at dispatch.
   * recover returns true only after loading a fresh baseline for one retry.
   */
  // eslint-disable-next-line typescript/no-restricted-types -- The write result is intentionally opaque.
  enqueueIntent<V, R = unknown>(
    key: string,
    value: V,
    options: {
      write: (values: readonly V[]) => Promise<R>;
      recover?: (error: Error) => Promise<boolean>;
    },
  ): Promise<AsyncWriteResult> {
    return new Promise((resolve) => {
      const intent: NonNullable<Job["intent"]> = {
        values: [value],
        write: async (values) => {
          await options.write(values as V[]);
        },
        recover: options.recover,
      };
      const job: Job = {
        key,
        intent,
        resolve: [resolve],
        run: async () => {
          this.collectIntents(job);
          try {
            await intent.write(intent.values);
          } catch (error) {
            const failure =
              error instanceof Error ? error : new Error(errorText(error, "Could not save"));
            if (!(await intent.recover?.(failure))) throw failure;
            this.collectIntents(job);
            await intent.write(intent.values);
          }
          return { ok: true };
        },
      };
      this.jobs.push(job);
      this.options.onEnqueue?.(key);
      this.drain();
    });
  }

  /** A failure remains visible to the barrier until a successful write to the key. */
  settled(key?: string): Promise<AsyncWriteResult> {
    return this.hasWork(key)
      ? new Promise((resolve) => this.waiters.set(resolve, key))
      : Promise.resolve(this.outcome(key));
  }

  /** Discarding a draft clears its write failure. */
  clearFailure(key: string): void {
    this.failures.delete(key);
  }

  /** Lets a multi-queue barrier detect a failure even if that key recovered. */
  failureRevision(): number {
    return this.failedWrites;
  }

  private collectIntents(job: Job): void {
    if (!job.intent) return;
    while (this.jobs.length > 0) {
      const next = this.jobs[0];
      if (next?.key !== job.key || !next.intent) break;
      this.jobs.shift();
      job.intent.values.push(...next.intent.values);
      job.resolve.push(...next.resolve);
    }
  }

  /** Whether this lane (or one field in it) has an active or queued write. */
  hasWork(key?: string): boolean {
    return key === undefined
      ? this.active !== undefined || this.jobs.length > 0
      : this.active?.key === key || this.jobs.some((job) => job.key === key);
  }

  private outcome(key?: string): AsyncWriteResult {
    return (key === undefined ? this.failures.size > 0 : this.failures.has(key))
      ? { ok: false }
      : { ok: true };
  }

  private dispatch(): Promise<void> | undefined {
    const job = this.jobs.shift();
    if (!job) return;
    this.active = job;
    return this.execute(job);
  }

  private async execute(job: Job): Promise<void> {
    let result: AsyncWriteResult;
    try {
      result = await job.run();
    } catch (error) {
      result = {
        ok: false,
        error: error instanceof Error ? error : new Error(errorText(error, "Could not save")),
      };
    }
    if (result.ok) this.failures.delete(job.key);
    else {
      this.failedWrites += 1;
      this.failures.add(job.key);
    }
    this.active = undefined;
    for (const [index, resolve] of job.resolve.entries()) {
      resolve(result.ok || index === job.resolve.length - 1 ? result : { ok: false });
    }
    // A coalesced caller waits for the value that took its slot and shares
    // that outcome; the displaced write function itself is never called.
    for (const resolve of job.cancel ?? []) resolve(result.ok ? result : { ok: false });
    for (const [resolve, key] of this.waiters) {
      if (this.hasWork(key)) continue;
      this.waiters.delete(resolve);
      resolve(this.outcome(key));
    }
  }
}
