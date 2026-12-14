/** A cache reads the shared revision before serving an instance and after rebuilding it. */
export function createAuthInstanceCache<T>() {
  let cached: { revision: number; value: T } | null = null;
  let pending: Promise<{ revision: number; value: T }> | null = null;
  let generation = 0;
  return {
    async get(
      readRevision: () => Promise<number>,
      build: () => Promise<{ revision: number; value: T }>,
    ): Promise<T> {
      for (;;) {
        const requested = await readRevision();
        if (cached?.revision === requested) return cached.value;
        if (!pending) {
          const currentGeneration = generation;
          pending = build()
            .then((entry) => {
              if (generation === currentGeneration) cached = entry;
              return entry;
            })
            .finally(() => {
              if (generation === currentGeneration) pending = null;
            });
        }
        const entry = await pending;
        if (entry.revision === requested && (await readRevision()) === requested)
          return entry.value;
      }
    },
    reset() {
      generation++;
      cached = null;
      pending = null;
    },
  };
}

// Type-only auth imports keep test setup free of Better Auth module evaluation.
import type { AppAuth } from "./auth";
export const authInstanceCache = createAuthInstanceCache<AppAuth>();
export function resetAuthForTests(): void {
  authInstanceCache.reset();
}
