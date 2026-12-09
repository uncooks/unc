import { setTimeout as delay } from "node:timers/promises";

export interface CompletionHint {
  settled: Promise<void>;
  release(): void;
}

/** Each caller releases the entry on the instance where it registered. */
export function createCompletionHints() {
  const pending = new Map<string, Set<() => void>>();
  return {
    register(id: string, timeoutMs: number): CompletionHint {
      let release = () => {
        /* Replaced by the synchronous promise executor. */
      };
      const settled = new Promise<void>((resolve) => {
        const entries = pending.get(id) ?? new Set<() => void>();
        const timer = setTimeout(
          () => {
            release();
          },
          Math.max(0, timeoutMs),
        );
        timer.unref();
        release = () => {
          clearTimeout(timer);
          entries.delete(release);
          if (pending.get(id) === entries && entries.size === 0) pending.delete(id);
          resolve();
        };
        entries.add(release);
        pending.set(id, entries);
      });
      return { settled, release };
    },
    wake(id: string): void {
      for (const release of pending.get(id) ?? []) release();
    },
    count(): number {
      return [...pending.values()].reduce((n, entries) => n + entries.size, 0);
    },
    clear(): void {
      for (const entries of pending.values()) for (const release of entries) release();
    },
  };
}
export type CompletionHints = ReturnType<typeof createCompletionHints>;

/** A local hint shortens one sleep. Only a lookup of the stored outcome completes the wait. */
export async function pollRuntimeCompletion<T>(
  read: () => Promise<T | null>,
  hint: Promise<void>,
  deadline: number,
  onPending?: () => void,
): Promise<T | null> {
  const state = { hinted: false };
  const wake = hint.then(
    () => {
      state.hinted = true;
    },
    () => {
      state.hinted = true;
    },
  );
  for (;;) {
    const result = await read();
    if (result !== null) return result;
    onPending?.();
    const remaining = deadline - Date.now();
    if (remaining <= 0) return null;
    const sleep = delay(Math.min(250, remaining));
    await (state.hinted ? sleep : Promise.race([sleep, wake]));
  }
}
