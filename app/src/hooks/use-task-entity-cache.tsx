"use client";

import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { hashKey, type QueryKey } from "@tanstack/react-query";
import type { inferRouterInputs, inferRouterOutputs } from "@trpc/server";
import { getQueryKey } from "@trpc/react-query";
import { trpc } from "@/components/providers";
import { useTaskEntityCache } from "@/contexts/task-entity-cache";
import type { TaskCacheValue, TaskEntityCache } from "@/lib/task-entity-cache";
import type { AppRouter } from "@/server/trpc/router";

/** `readNormalizedEnvelope`'s answer when the query has no envelope yet. */
export const NO_ENVELOPE = Symbol("no envelope");

/**
 * The query's normalized value, or `NO_ENVELOPE`. An existing envelope's
 * `undefined` (a snapshot miss being refetched) and `null` (the server's
 * answer) stay distinct from "not normalized yet".
 */
export function readNormalizedEnvelope(
  cache: TaskEntityCache,
  key: string,
): TaskCacheValue | typeof NO_ENVELOPE {
  return cache.hasEnvelope(key) ? cache.materialize(key) : NO_ENVELOPE;
}

function useNormalizedData<T>(queryKey: QueryKey, raw: T | undefined): T | undefined {
  const cache = useTaskEntityCache();
  const key = useMemo(() => hashKey(queryKey), [queryKey]);

  // QueryCache notifications normally hydrate before its observers render.
  // This covers an IndexedDB-restored query that predates the provider effect.
  if (raw !== undefined && !cache.hasEnvelope(key)) {
    cache.hydrateQuery(queryKey, raw as TaskCacheValue, false);
  }
  // Subscribed to this envelope's value, not to the cache revision: the value
  // keeps its identity through every cache change that leaves its rows alone,
  // so warming another task does not re-render this reader.
  const read = () => readNormalizedEnvelope(cache, key);
  const normalized = useSyncExternalStore(cache.subscribe, read, read);
  // Once the envelope exists it is the answer, even an `undefined` one: a
  // snapshot whose task left this cache is a miss being refetched, and the raw
  // query value would show a stale task or a locally invented `null`.
  return normalized === NO_ENVELOPE ? raw : (normalized as T | undefined);
}

type Inputs = inferRouterInputs<AppRouter>;

/**
 * Loading flags for an entity read that may be served from the cache. A
 * resident entity disables the query, and a disabled query with no data of its
 * own reports `isPending` forever. Data to serve means the read is settled,
 * whichever side supplied it.
 */
export function taskEntityQueryFlags(
  query: { isPending: boolean; isLoading: boolean },
  hasData: boolean,
): { isPending: boolean; isLoading: boolean } {
  if (!hasData) return { isPending: query.isPending, isLoading: query.isLoading };
  return { isPending: false, isLoading: false };
}
type Outputs = inferRouterOutputs<AppRouter>;

export function useTaskEntity(
  input: Inputs["task"]["entity"],
  options?: Parameters<typeof trpc.task.entity.useQuery>[1],
) {
  const cache = useTaskEntityCache();
  const utils = trpc.useUtils();
  const residentBeforeQuery = input.id ? cache.get(input.id) : undefined;
  const query = trpc.task.entity.useQuery(input, {
    ...options,
    enabled: options?.enabled !== false && residentBeforeQuery === undefined,
  });
  const queried = query.data as Outputs["task"]["entity"] | undefined;
  const taskId = queried?.id ?? input.id;
  const resident = useSyncExternalStore(
    cache.subscribe,
    () => (taskId ? cache.get(taskId) : undefined),
    () => (taskId ? cache.get(taskId) : undefined),
  );

  useEffect(() => {
    if (queried) cache.apply(queried.id, queried);
  }, [cache, queried]);

  const data =
    resident &&
    (queried?.version == null || (resident.version !== null && resident.version >= queried.version))
      ? resident
      : queried;
  return {
    ...query,
    ...taskEntityQueryFlags(query, data !== undefined),
    data,
    reset: () => utils.task.entity.reset(input),
  };
}

export function useNormalizedTaskList(
  input: Inputs["task"]["list"],
  options?: Parameters<typeof trpc.task.list.useQuery>[1],
) {
  const query = trpc.task.list.useQuery(input, options);
  const queryKey = getQueryKey(trpc.task.list, input, "query");
  const data = useNormalizedData(queryKey, query.data as Outputs["task"]["list"] | undefined);
  return { ...query, data };
}

type TaskList = Outputs["task"]["list"];

/**
 * Several `task.list` loads at once, each normalized like `useNormalizedTaskList`.
 * `settled` is true once every load has data or has failed: a row missing from
 * all of them is then known not to be listed.
 */
export function useNormalizedTaskLists(inputs: readonly Inputs["task"]["list"][]): {
  lists: readonly (TaskList | undefined)[];
  settled: boolean;
} {
  const cache = useTaskEntityCache();
  const queries = trpc.useQueries((t) => inputs.map((input) => t.task.list(input)));
  const queryKeys = useMemo(
    () => inputs.map((input) => getQueryKey(trpc.task.list, input, "query")),
    [inputs],
  );
  const keys = useMemo(() => queryKeys.map((queryKey) => hashKey(queryKey)), [queryKeys]);
  const raws: readonly (TaskList | undefined)[] = queries.map((query) => query.data);
  // The single-list hook's IndexedDB-restored seed, per list.
  queryKeys.forEach((queryKey, index) => {
    const raw = raws[index];
    const key = keys[index];
    if (raw !== undefined && key !== undefined && !cache.hasEnvelope(key)) {
      cache.hydrateQuery(queryKey, raw, false);
    }
  });
  const snapshot = useRef<readonly (TaskList | undefined)[]>([]);
  const read = () => {
    const next = keys.map((key, index) => {
      const normalized = readNormalizedEnvelope(cache, key);
      return normalized === NO_ENVELOPE ? raws[index] : (normalized as TaskList | undefined);
    });
    const previous = snapshot.current;
    if (next.length === previous.length && next.every((list, index) => list === previous[index])) {
      return previous;
    }
    snapshot.current = next;
    return next;
  };
  const lists = useSyncExternalStore(cache.subscribe, read, read);
  const settled = queries.every((query, index) => lists[index] !== undefined || query.isError);
  return { lists, settled };
}

export function useNormalizedTaskListDone(
  input: Inputs["task"]["listDone"],
  options?: Parameters<typeof trpc.task.listDone.useQuery>[1],
) {
  const query = trpc.task.listDone.useQuery(input, options);
  const queryKey = getQueryKey(trpc.task.listDone, input, "query");
  const data = useNormalizedData(queryKey, query.data as Outputs["task"]["listDone"] | undefined);
  return { ...query, data };
}

export function useNormalizedTaskSearch(
  input: Inputs["search"]["everything"],
  options?: Parameters<typeof trpc.search.everything.useQuery>[1],
) {
  const query = trpc.search.everything.useQuery(input, options);
  const queryKey = getQueryKey(trpc.search.everything, input, "query");
  const data = useNormalizedData(
    queryKey,
    query.data as Outputs["search"]["everything"] | undefined,
  );
  return { ...query, data };
}

export function useNormalizedTaskSnapshot(
  input: Inputs["task"]["snapshot"],
  options?: Parameters<typeof trpc.task.snapshot.useQuery>[1],
) {
  const query = trpc.task.snapshot.useQuery(input, options);
  const queryKey = getQueryKey(trpc.task.snapshot, input, "query");
  const data = useNormalizedData(queryKey, query.data as Outputs["task"]["snapshot"] | undefined);
  return { ...query, data };
}
