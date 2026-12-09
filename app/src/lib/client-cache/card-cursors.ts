import type { QueryClient, QueryKey } from "@tanstack/react-query";
import type { TaskEntityCache } from "@/lib/task-entity-cache";
import { onClientCacheReset } from "@/lib/client-cache/generation";

interface AppliedCardCursors {
  cursors: Map<string, number>;
  listeners: Set<() => void>;
  cache?: TaskEntityCache;
}
let instances = new WeakMap<QueryClient, AppliedCardCursors>();
onClientCacheReset(() => {
  instances = new WeakMap();
});

function stateFor(queryClient: QueryClient): AppliedCardCursors {
  const current = instances.get(queryClient);
  if (current) return current;
  const created: AppliedCardCursors = { cursors: new Map(), listeners: new Set() };
  instances.set(queryClient, created);
  return created;
}

export function registerCardCursorCache(queryClient: QueryClient, cache: TaskEntityCache): void {
  stateFor(queryClient).cache = cache;
}

export function getAppliedCardCursors(queryClient: QueryClient): ReadonlyMap<string, number> {
  return new Map(stateFor(queryClient).cursors);
}

export function seedAppliedCardCursors(
  queryClient: QueryClient,
  cursors: ReadonlyMap<string, number>,
): void {
  const state = stateFor(queryClient);
  state.cursors = new Map(cursors);
}

export function subscribeAppliedCardCursors(
  queryClient: QueryClient,
  listener: () => void,
): () => void {
  const state = stateFor(queryClient);
  state.listeners.add(listener);
  return () => {
    state.listeners.delete(listener);
  };
}

/** Called after every merge and exact fetch in a page succeeds. */
export function advanceAppliedCardCursor(
  queryClient: QueryClient,
  projectId: string,
  cursor: number,
  queryKeys: readonly QueryKey[],
): void {
  const state = stateFor(queryClient);
  const previous = state.cursors.get(projectId) ?? 0;
  for (const queryKey of queryKeys) state.cache?.setCoveredCursor(queryKey, cursor);
  state.cursors.set(projectId, Math.max(previous, cursor));
  for (const listener of state.listeners) listener();
}
