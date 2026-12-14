let generation = 0;
const resetListeners = new Set<() => void>();

export function clientCacheGeneration(): number {
  return generation;
}

export function isClientCacheGeneration(current: number): boolean {
  return current === generation;
}

export function onClientCacheReset(listener: () => void): () => void {
  resetListeners.add(listener);
  return () => {
    resetListeners.delete(listener);
  };
}

/** Fence queued writes and bootstrap results before starting the storage purge. */
export function resetClientCacheGeneration(): void {
  generation += 1;
  for (const listener of resetListeners) listener();
}
