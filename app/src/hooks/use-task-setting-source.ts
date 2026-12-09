"use client";

import { useQueryClient } from "@tanstack/react-query";
import { getQueryKey } from "@trpc/react-query";
import { useTaskEntityCache } from "@/contexts/task-entity-cache";
import { trpc } from "@/components/providers";
import { confirmAsyncQuery } from "@/lib/async-value-core";

export function useTaskSettingSources(projectId: string, taskId: string) {
  const queryClient = useQueryClient();
  const utils = trpc.useUtils();
  const entities = useTaskEntityCache();
  const scope = { projectId, taskId };
  const snapshotKey = getQueryKey(trpc.task.snapshot, scope, "query");
  const metaKey = getQueryKey(trpc.task.taskMetaSlice, scope, "query");
  // The snapshot query proves the read fence; a realtime frame can advance
  // the entity without rewriting the HTTP query payload.
  const readSnapshot = () => entities.get(taskId);
  const readMeta = () => utils.task.taskMetaSlice.getData(scope)?.task;
  const snapshot = <T>(read: () => T | undefined) => ({
    source: { queryClient, queryKey: snapshotKey, read },
    confirm: () => confirmAsyncQuery(queryClient, snapshotKey),
  });
  const meta = <T>(read: () => T | undefined) => ({
    source: { queryClient, queryKey: metaKey, read },
    confirm: () => confirmAsyncQuery(queryClient, metaKey),
  });
  return { snapshot, meta, readSnapshot, readMeta };
}
