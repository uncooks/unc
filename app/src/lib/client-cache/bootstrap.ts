import { hashKey, type QueryClient } from "@tanstack/react-query";
import superjson from "superjson";
import {
  readClientCacheRows,
  removeClientCacheRows,
  type PersistedTaskSliceRow,
} from "@/lib/client-db/db";
import {
  clientCacheGeneration,
  isClientCacheGeneration,
  onClientCacheReset,
} from "@/lib/client-cache/generation";
import {
  clientCheckpointSchema,
  clientShellQuerySchema,
  detailKeySchema,
  type ClientCheckpoint,
  type ClientShellQuery,
} from "@/lib/client-cache/schema";
import {
  isNonPersistedQuery,
  isTaskDetailQueryPath,
  PERSIST_MAX_AGE,
} from "@/lib/client-cache/policy";
import { registerCardCursorCache, seedAppliedCardCursors } from "@/lib/client-cache/card-cursors";
import { isTaskCacheRecord, taskCacheValueSchema } from "@/lib/task-entity-cache-checkpoint";
import { taskEntityFromSnapshot, type TaskEntityCache } from "@/lib/task-entity-cache";

export interface ClientBootstrap {
  checkpoint: ClientCheckpoint | null;
  shellQueries: ClientShellQuery[];
  taskSlices: PersistedTaskSliceRow[];
}
const pending = new Map<string, Promise<ClientBootstrap | null>>();
onClientCacheReset(() => {
  pending.clear();
});

export function readClientBootstrap(scope: {
  userId: string;
  buster: string;
}): Promise<ClientBootstrap | null> {
  const generation = clientCacheGeneration();
  const key = JSON.stringify([generation, scope.userId, scope.buster]);
  const existing = pending.get(key);
  if (existing) return existing;
  const result = readBootstrap(scope, generation)
    .catch(() => null)
    .finally(() => {
      // Deduplicate in-flight reads without retaining their raw persisted rows.
      if (pending.get(key) === result) pending.delete(key);
    });
  pending.set(key, result);
  return result;
}

async function readBootstrap(
  scope: { userId: string; buster: string },
  generation: number,
): Promise<ClientBootstrap | null> {
  const rows = await readClientCacheRows();
  if (!rows || !isClientCacheGeneration(generation)) return null;
  const now = Date.now();
  const validScope = (row: { userId: string; buster: string; savedAt: number }) =>
    row.userId === scope.userId &&
    row.buster === scope.buster &&
    now - row.savedAt <= PERSIST_MAX_AGE &&
    row.savedAt <= now;
  const invalid: { kv: string[]; taskSlices: [string, string][]; checkpoint: boolean } = {
    kv: [],
    taskSlices: [],
    checkpoint: false,
  };
  const shellQueries: ClientShellQuery[] = [];
  for (const row of rows.kv) {
    try {
      const query = clientShellQuerySchema.parse(superjson.parse(row.value));
      if (
        !validScope(query) ||
        isNonPersistedQuery(query.queryKey) ||
        row.key !== `rq-${hashKey(query.queryKey)}`
      ) {
        invalid.kv.push(row.key);
      } else shellQueries.push(query);
    } catch {
      invalid.kv.push(row.key);
    }
  }
  let checkpoint: ClientCheckpoint | null = null;
  if (rows.checkpoint) {
    try {
      const parsed = clientCheckpointSchema.parse(superjson.parse(rows.checkpoint.value));
      if (validScope(parsed)) checkpoint = parsed;
      else invalid.checkpoint = true;
    } catch {
      invalid.checkpoint = true;
    }
  }
  const taskSlices: PersistedTaskSliceRow[] = [];
  for (const row of rows.taskSlices) {
    try {
      const queryKey = detailKeySchema.parse(JSON.parse(row.inputHash));
      const value = taskCacheValueSchema.parse(superjson.parse(row.value));
      if (
        !validScope(row) ||
        !isTaskDetailQueryPath(row.path) ||
        !Number.isSafeInteger(row.viewVersion) ||
        row.viewVersion < 0 ||
        queryKey[1].input.taskId !== row.taskId ||
        `task.${queryKey[0][1]}` !== row.path ||
        !isTaskCacheRecord(value) ||
        value.viewVersion !== row.viewVersion ||
        // A snapshot whose task does not parse as an entity cannot seed the
        // entity cache; the cold read refetches it.
        (row.path === "task.snapshot" && taskEntityFromSnapshot(value) === null)
      )
        invalid.taskSlices.push([row.taskId, row.path]);
      else taskSlices.push(row);
    } catch {
      invalid.taskSlices.push([row.taskId, row.path]);
    }
  }
  if (invalid.kv.length || invalid.taskSlices.length || invalid.checkpoint) {
    void removeClientCacheRows(invalid, generation).catch(() => undefined);
  }
  return isClientCacheGeneration(generation) ? { checkpoint, shellQueries, taskSlices } : null;
}

/** Synchronous seed while the signed-in query observers are still unmounted. */
export function seedClientBootstrap(
  queryClient: QueryClient,
  cache: TaskEntityCache,
  bootstrap: ClientBootstrap,
): void {
  const now = Date.now();
  registerCardCursorCache(queryClient, cache);
  if (bootstrap.checkpoint) {
    cache.importCheckpoint(bootstrap.checkpoint);
    for (const envelope of bootstrap.checkpoint.envelopes) {
      const data = cache.materialize(envelope.key);
      if (data === undefined) continue;
      queryClient.setQueryData(envelope.queryKey, data, { updatedAt: now });
      if (envelope.kind === "list")
        cache.setCoveredCursor(envelope.queryKey, envelope.coveredCursor ?? 0);
      else if (envelope.kind !== "snapshot") {
        void queryClient.invalidateQueries({
          queryKey: envelope.queryKey,
          exact: true,
          refetchType: "none",
        });
      }
    }
    seedAppliedCardCursors(queryClient, cache.getProjectCoveredCursors());
  }
  for (const query of bootstrap.shellQueries) {
    if (isNonPersistedQuery(query.queryKey)) continue;
    queryClient.setQueryData(query.queryKey, query.data, { updatedAt: query.dataUpdatedAt });
    void queryClient.invalidateQueries({
      queryKey: query.queryKey,
      exact: true,
      refetchType: "none",
    });
  }
  for (const row of bootstrap.taskSlices) {
    const queryKey = detailKeySchema.parse(JSON.parse(row.inputHash));
    const data = taskCacheValueSchema.parse(superjson.parse(row.value));
    queryClient.setQueryData(queryKey, data, { updatedAt: now });
    cache.hydrateQuery(queryKey, data);
  }
}
