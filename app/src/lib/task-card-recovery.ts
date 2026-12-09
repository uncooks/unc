import type { MalformedTaskCardScope } from "@/lib/user-event-wire";

export type TaskCardRecovery = (scope: MalformedTaskCardScope) => void | Promise<void>;

interface RecoveryEntry {
  generation: number;
  /** Failed passes in a row; the retry delay doubles with each. */
  failures: number;
  running: boolean;
  retryTimer: ReturnType<typeof setTimeout> | null;
  scope: MalformedTaskCardScope;
  waiters: (() => void)[];
}

export interface TaskCardRecoveryController {
  dispose: () => void;
  hasPending: () => boolean;
  request: (scope: MalformedTaskCardScope) => void;
  requestAndWait: (scope: MalformedTaskCardScope) => Promise<void>;
}

interface TaskCardRecoveryControllerOptions {
  onPendingChange: (pending: boolean) => void;
  recover: TaskCardRecovery;
  /** Delay before the first retry; it doubles per failure up to `maxRetryDelayMs`. */
  retryDelayMs?: number;
  maxRetryDelayMs?: number;
  /** Every pass waits for this first, so nothing is sent while the server is down. */
  whenOnline?: () => Promise<void>;
}

/**
 * Coalesce malformed-frame recovery by task. A frame received during an
 * active pass advances the generation and forces another pass after it, while
 * failures retain the pending entry and retry until success or disposal, with
 * a doubling delay. Each pass first waits for `whenOnline`.
 */
export function createTaskCardRecoveryController({
  onPendingChange,
  recover,
  retryDelayMs = 2000,
  maxRetryDelayMs = 60_000,
  whenOnline = () => Promise.resolve(),
}: TaskCardRecoveryControllerOptions): TaskCardRecoveryController {
  const entries = new Map<string, RecoveryEntry>();
  let disposed = false;
  const scopeKey = (scope: MalformedTaskCardScope) => `${scope.projectId}\u0000${scope.taskId}`;

  const finishIfCurrent = (key: string, entry: RecoveryEntry, generation: number) => {
    if (disposed || entries.get(key) !== entry) return;
    entry.running = false;
    entry.failures = 0;
    if (entry.generation !== generation) {
      run(key, entry);
      return;
    }
    entries.delete(key);
    for (const resolve of entry.waiters) resolve();
    if (entries.size === 0) onPendingChange(false);
  };

  const retryIfCurrent = (key: string, entry: RecoveryEntry) => {
    if (disposed || entries.get(key) !== entry) return;
    entry.running = false;
    entry.failures += 1;
    const delay = Math.min(retryDelayMs * 2 ** (entry.failures - 1), maxRetryDelayMs);
    entry.retryTimer = setTimeout(() => {
      entry.retryTimer = null;
      run(key, entry);
    }, delay);
  };

  function run(key: string, entry: RecoveryEntry) {
    if (disposed || entry.running || entries.get(key) !== entry) return;
    // `running` covers the wait for online too, so a waiting pass never doubles.
    entry.running = true;
    void whenOnline().then(() => {
      if (disposed || entries.get(key) !== entry) return;
      attempt(key, entry);
    });
  }

  function attempt(key: string, entry: RecoveryEntry) {
    const generation = entry.generation;
    let result: void | Promise<void>;
    try {
      result = recover(entry.scope);
    } catch {
      retryIfCurrent(key, entry);
      return;
    }
    void Promise.resolve(result).then(
      () => {
        finishIfCurrent(key, entry, generation);
      },
      () => {
        retryIfCurrent(key, entry);
      },
    );
  }

  const request = (scope: MalformedTaskCardScope, resolve?: () => void): void => {
    if (disposed) {
      resolve?.();
      return;
    }
    const key = scopeKey(scope);
    const current = entries.get(key);
    const waiters = current?.waiters ?? [];
    if (resolve) waiters.push(resolve);
    if (current) {
      current.generation += 1;
      current.scope = scope;
      if (current.retryTimer !== null) {
        clearTimeout(current.retryTimer);
        current.retryTimer = null;
        run(key, current);
      }
      return;
    }

    const entry: RecoveryEntry = {
      generation: 1,
      failures: 0,
      retryTimer: null,
      running: false,
      scope,
      waiters,
    };
    entries.set(key, entry);
    if (entries.size === 1) onPendingChange(true);
    run(key, entry);
  };

  return {
    dispose: () => {
      disposed = true;
      for (const entry of entries.values()) {
        if (entry.retryTimer !== null) clearTimeout(entry.retryTimer);
        for (const resolve of entry.waiters) resolve();
      }
      entries.clear();
    },
    hasPending: () => {
      return entries.size > 0;
    },
    request,
    requestAndWait: (scope) =>
      new Promise<void>((resolve) => {
        request(scope, resolve);
      }),
  };
}
