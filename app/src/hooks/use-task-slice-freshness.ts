"use client";

import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { trpc } from "@/components/providers";
import { useTaskEntityCache } from "@/contexts/task-entity-cache";
import { getTaskSliceFreshness, type TaskSyncPath } from "@/lib/task-slice-freshness";
import type { TaskDetailQueryPath } from "@/lib/client-cache/policy";

/** Shared document confirmation state for the requested task detail queries. */
export function useTaskSliceFreshness({
  projectId,
  taskId,
  paths,
}: {
  projectId: string;
  taskId: string;
  paths: readonly TaskDetailQueryPath[];
}): {
  entityConfirmed: boolean;
  isConfirmed(path: TaskDetailQueryPath): boolean;
  wasConfirmed(path: TaskDetailQueryPath): boolean;
} {
  const controller = useFreshnessController();
  useEffect(
    () => controller.watch({ projectId, taskId }, paths),
    [controller, projectId, taskId, paths],
  );
  useSyncExternalStore(controller.subscribe, controller.getRevision, controller.getRevision);
  const isConfirmed = useCallback(
    (path: TaskDetailQueryPath) => controller.isConfirmed({ projectId, taskId }, path),
    [controller, projectId, taskId],
  );
  const wasConfirmed = useCallback(
    (path: TaskDetailQueryPath) => controller.wasConfirmed({ projectId, taskId }, path),
    [controller, projectId, taskId],
  );
  return {
    entityConfirmed: controller.isEntityConfirmed({ projectId, taskId }),
    isConfirmed,
    wasConfirmed,
  };
}

const SYNC_WATCH_PATHS: readonly TaskDetailQueryPath[] = ["task.snapshot"];

/**
 * `pendingPaths`: the task's paths with work still outstanding
 * (`TaskSliceFreshnessController.pendingPaths` order), empty once everything
 * mounted settled; the same array until it changes, and re-renders only on a
 * pending change. `whenSettled` calls back once the live list is empty, so an
 * effect sees work a sibling effect started after this render.
 */
export function useTaskSyncPending({ projectId, taskId }: { projectId: string; taskId: string }): {
  pendingPaths: readonly TaskSyncPath[];
  whenSettled: (settled: () => void) => () => void;
} {
  const controller = useFreshnessController();
  // Keeps the task watched, which is what publishes its pending paths.
  useEffect(
    () => controller.watch({ projectId, taskId }, SYNC_WATCH_PATHS),
    [controller, projectId, taskId],
  );
  const read = useCallback(
    () => controller.getPending({ projectId, taskId }),
    [controller, projectId, taskId],
  );
  const pendingPaths = useSyncExternalStore(controller.subscribePending, read, read);
  const whenSettled = useCallback(
    (settled: () => void) => controller.whenSettled({ projectId, taskId }, settled),
    [controller, projectId, taskId],
  );
  return { pendingPaths, whenSettled };
}

function useFreshnessController() {
  const queryClient = useQueryClient();
  const cache = useTaskEntityCache();
  const utils = trpc.useUtils();
  const controller = useMemo(
    () =>
      getTaskSliceFreshness(queryClient, cache, {
        fetchEntity: ({ projectId, taskId }) =>
          utils.client.task.entity.query({ projectId, id: taskId }),
      }),
    [queryClient, cache, utils],
  );
  return controller;
}
