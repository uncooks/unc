import { matchQuery, onlineManager, type QueryClient, type QueryKey } from "@tanstack/react-query";
import { subscribeOnline } from "@/lib/server-reachability";

interface Value<T> {
  value: T;
}
type Overlay<T> = { has: false } | ({ has: true } & Value<T>);

interface AsyncValueSnapshot<T> {
  overlay: Overlay<T>;
  acked: Value<T> | undefined;
}

export interface AsyncValueSource<T> {
  queryClient: QueryClient;
  queryKey: QueryKey;
  /** Project the confirmed cache value even before its React observer renders. */
  read(): T | undefined;
}

interface ConfirmOptions<T> {
  confirm: () => Promise<void>;
  source?: AsyncValueSource<T>;
}

const EMPTY = { overlay: { has: false }, acked: undefined } as const;

function observeFreshRead(
  queryClient: QueryClient,
  queryKey: QueryKey,
  onRead: () => void,
): () => void {
  const cache = queryClient.getQueryCache();
  const started = new WeakSet<object>();
  return cache.subscribe((event) => {
    if (event.type !== "updated" || !matchQuery({ queryKey, exact: true }, event.query)) return;
    if (event.action.type === "fetch") started.add(event.query);
    else if (event.action.type === "error") started.delete(event.query);
    else if (event.action.type === "success" && !event.action.manual && started.delete(event.query))
      onRead();
  });
}

/** @public Refresh exactly one active control source. Skipped and paused reads do not confirm. */
export async function confirmAsyncQuery(
  queryClient: QueryClient,
  queryKey: QueryKey,
): Promise<void> {
  if (!onlineManager.isOnline()) throw new Error("Confirmation requires an online source");
  const filters = { queryKey, exact: true, type: "active" } as const;
  const read = { completed: false };
  const unsubscribe = observeFreshRead(queryClient, queryKey, () => {
    read.completed = true;
  });
  try {
    // Cancel even a cold in-flight read; refetch's cancelRefetch only replaces
    // in-flight reads when the cache already has data.
    await queryClient.cancelQueries(filters);
    await queryClient.invalidateQueries(filters, { cancelRefetch: true, throwOnError: true });
    if (!read.completed) throw new Error("Confirmation did not complete a fresh read");
  } finally {
    unsubscribe();
  }
}

/** Wait for a fresh post-ack read, including an independent fetch or reconnect. */
export function createAsyncConfirmation<T>(options: ConfirmOptions<T>, onConfirmed: () => void) {
  let pending = true;
  let running = false;
  let retry = false;
  let stopOnline: (() => void) | undefined;
  let stopRead: (() => void) | undefined;
  const stop = () => {
    pending = false;
    stopOnline?.();
    stopRead?.();
  };
  const finish = () => {
    if (!pending) return;
    stop();
    onConfirmed();
  };
  const attempt = async () => {
    if (!pending || !onlineManager.isOnline()) return;
    if (running) {
      retry = true;
      return;
    }
    running = true;
    try {
      await options.confirm();
      // Query-backed confirmation requires actual network success evidence,
      // even if the invalidation itself resolves when paused or skipped.
      if (!options.source) finish();
    } catch {
      // Keep the acknowledgement for the next online transition or
      // independently completed post-ack read.
    } finally {
      running = false;
      if (retry) {
        retry = false;
        void attempt();
      }
    }
  };
  return {
    stop,
    start() {
      if (!pending) return;
      stopOnline = subscribeOnline(() => {
        void attempt();
      });
      const { source } = options;
      if (source) stopRead = observeFreshRead(source.queryClient, source.queryKey, finish);
      void attempt();
    },
  };
}

/** Submissions fence acknowledgement and confirmation. */
export class AsyncValueCore<T> {
  private revision = 0;
  private firstRevision = 1;
  private live = true;
  private snapshot: AsyncValueSnapshot<T> = EMPTY;
  private readonly listeners = new Set<() => void>();
  private cancelConfirmation: (() => void) | undefined;

  getSnapshot = (): AsyncValueSnapshot<T> => this.snapshot;
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  activate(): void {
    this.live = true;
  }

  dispose(): void {
    this.live = false;
    this.firstRevision = ++this.revision + 1;
    this.cancelConfirmation?.();
    this.publish(EMPTY);
  }

  begin(value: T): number {
    this.cancelConfirmation?.();
    const revision = ++this.revision;
    this.publish({ ...this.snapshot, overlay: { has: true, value } });
    return revision;
  }

  acknowledge(revision: number, value: T, options: ConfirmOptions<T>): void {
    if (!this.live || revision < this.firstRevision) return;
    const acked = { value };
    this.publish({ ...this.snapshot, acked });
    if (revision === this.revision) this.confirm(revision, acked, options);
  }

  reject(revision: number, options: ConfirmOptions<T>): void {
    if (!this.live || revision !== this.revision) return;
    const { acked } = this.snapshot;
    this.publish({ overlay: acked ? { has: true, value: acked.value } : { has: false }, acked });
    if (acked) this.confirm(revision, acked, options);
  }

  private confirm(revision: number, acked: Value<T>, options: ConfirmOptions<T>): void {
    this.cancelConfirmation?.();
    const confirmation = createAsyncConfirmation(options, () => {
      if (this.cancelConfirmation === confirmation.stop) this.cancelConfirmation = undefined;
      if (this.live && this.revision === revision && this.snapshot.acked === acked)
        this.publish(EMPTY);
    });
    this.cancelConfirmation = confirmation.stop;
    confirmation.start();
  }

  private publish(snapshot: AsyncValueSnapshot<T>): void {
    if (this.snapshot === snapshot) return;
    this.snapshot = snapshot;
    for (const listener of this.listeners) listener();
  }
}
