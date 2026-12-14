import { hashKey, type QueryClient, type QueryKey } from "@tanstack/react-query";
import superjson from "superjson";
import {
  idbKvStorage,
  removeClientCacheRows,
  writeClientCheckpoint,
  writeClientShellQuery,
  writeClientTaskSlice,
  type KvRow,
  type PersistedTaskSliceRow,
} from "@/lib/client-db/db";
import {
  clientCacheGeneration,
  isClientCacheGeneration,
  onClientCacheReset,
} from "@/lib/client-cache/generation";
import {
  registerCardCursorCache,
  subscribeAppliedCardCursors,
} from "@/lib/client-cache/card-cursors";
import { markClientQueryFetched } from "@/lib/client-cache/query-state";
import {
  isNonPersistedQuery,
  isTaskDetailQueryPath,
  queryPath,
  type TaskDetailQueryPath,
} from "@/lib/client-cache/policy";
import { detailKeySchema, clientShellQuerySchema } from "@/lib/client-cache/schema";
import { isTaskCacheRecord, taskCacheValueSchema } from "@/lib/task-entity-cache-checkpoint";
import type { TaskEntityCache, TaskCacheValue } from "@/lib/task-entity-cache";

interface QueryStorage {
  removeItem(key: string): Promise<void> | void;
  entries(): Promise<[string, string][]> | [string, string][];
}

/** Remove route resolution rows even while their query is absent from memory. */
export async function removePersistedQueries(
  filters: { queryKey: QueryKey; exact: true },
  storage: QueryStorage = idbKvStorage,
): Promise<void> {
  const generation = clientCacheGeneration();
  const hash = hashKey(filters.queryKey);
  const rows = await storage.entries();
  if (!isClientCacheGeneration(generation)) return;
  const keys = rows.flatMap(([key]) => (key === `rq-${hash}` ? [key] : []));
  if (storage === idbKvStorage) await removeClientCacheRows({ kv: keys }, generation);
  else
    await Promise.all(
      keys.map(async (key) => {
        await storage.removeItem(key);
      }),
    );
}

export function serializeShellQuery(
  queryKey: QueryKey,
  data: TaskCacheValue,
  dataUpdatedAt: number,
  scope: { userId: string; buster: string },
): KvRow {
  const row = clientShellQuerySchema.parse({
    ...scope,
    savedAt: Date.now(),
    queryKey,
    data,
    dataUpdatedAt,
  });
  return { key: `rq-${hashKey(queryKey)}`, value: superjson.stringify(row) };
}

/** The durable `taskSlices` row for one detail query's data, or null when the
 *  key or data is not a versioned task record. */
export function taskSliceRow(
  scope: { userId: string; buster: string },
  queryKey: QueryKey,
  path: TaskDetailQueryPath,
  value: TaskCacheValue | undefined,
): PersistedTaskSliceRow | null {
  const parsed = detailKeySchema.safeParse(queryKey);
  const data = taskCacheValueSchema.safeParse(value);
  if (
    !parsed.success ||
    !data.success ||
    !isTaskCacheRecord(data.data) ||
    typeof data.data.viewVersion !== "number"
  )
    return null;
  return {
    ...scope,
    taskId: parsed.data[1].input.taskId,
    path,
    inputHash: hashKey(queryKey),
    value: superjson.stringify(data.data),
    viewVersion: data.data.viewVersion,
    savedAt: Date.now(),
  };
}

export interface ClientCacheWriter {
  flush(): Promise<void>;
  stop(): void;
}

/** Writer captures detached serialized state before yielding to IndexedDB. */
export function startClientCacheWriter(
  queryClient: QueryClient,
  cache: TaskEntityCache,
  scope: { userId: string; buster: string },
): ClientCacheWriter {
  registerCardCursorCache(queryClient, cache);
  const generation = clientCacheGeneration();
  let stopped = false;
  let dirty = false;
  let trailing: ReturnType<typeof setTimeout> | undefined;
  let maximum: ReturnType<typeof setTimeout> | undefined;
  const live = () => !stopped && isClientCacheGeneration(generation);
  const clearTimers = () => {
    clearTimeout(trailing);
    clearTimeout(maximum);
    trailing = undefined;
    maximum = undefined;
  };
  const flush = async () => {
    clearTimers();
    if (!live() || !dirty) return;
    dirty = false;
    const value = superjson.stringify({
      ...cache.exportCheckpoint(),
      ...scope,
      savedAt: Date.now(),
    });
    await writeClientCheckpoint(value, generation);
  };
  const flushBestEffort = () => {
    void flush().catch(() => undefined);
  };
  const schedule = () => {
    if (!live()) return;
    dirty = true;
    clearTimeout(trailing);
    trailing = setTimeout(flushBestEffort, 2000);
    maximum ??= setTimeout(flushBestEffort, 10_000);
  };
  const unsubscribeEntities = cache.subscribe(schedule);
  const unsubscribeCursors = subscribeAppliedCardCursors(queryClient, schedule);
  const unsubscribeQueries = queryClient.getQueryCache().subscribe((event) => {
    if (!live()) return;
    const query = event.query;
    const queryKey = query.queryKey as QueryKey;
    const path = queryPath(queryKey);
    if (event.type === "removed") {
      void removeClientCacheRows({ kv: [`rq-${query.queryHash}`] }, generation).catch(
        () => undefined,
      );
      schedule();
      return;
    }
    // Observer changes and invalidations change which membership baselines are durable.
    if (path === "task.list" || path === "task.listDone") schedule();
    if (
      event.type !== "updated" ||
      event.action.type !== "success" ||
      event.action.manual ||
      query.state.data === undefined
    )
      return;
    markClientQueryFetched(queryClient, queryKey);
    if (path && isTaskDetailQueryPath(path)) {
      const row = taskSliceRow(
        scope,
        queryKey,
        path,
        query.state.data as TaskCacheValue | undefined,
      );
      if (row) void writeClientTaskSlice(row, generation).catch(() => undefined);
    } else if (!isNonPersistedQuery(queryKey)) {
      const data = taskCacheValueSchema.safeParse(query.state.data);
      if (!data.success) return;
      const row = serializeShellQuery(queryKey, data.data, query.state.dataUpdatedAt, scope);
      void writeClientShellQuery(row, generation).catch(() => undefined);
    }
  });
  const hidden = () => {
    if (document.visibilityState === "hidden") flushBestEffort();
  };
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", hidden);
  if (typeof window !== "undefined") window.addEventListener("pagehide", flushBestEffort);
  const stop = () => {
    stopped = true;
    clearTimers();
    unsubscribeEntities();
    unsubscribeCursors();
    unsubscribeQueries();
    unsubscribeReset();
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", hidden);
    if (typeof window !== "undefined") window.removeEventListener("pagehide", flushBestEffort);
  };
  const unsubscribeReset = onClientCacheReset(stop);
  schedule();
  return { flush, stop };
}
