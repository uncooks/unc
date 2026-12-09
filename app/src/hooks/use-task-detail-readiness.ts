"use client";

import type { TaskDetailQueryPath } from "@/lib/client-cache/policy";
import { useTaskSliceFreshness } from "@/hooks/use-task-slice-freshness";

const READINESS_PATHS = [
  "task.actions",
  "task.agentSlice",
  "task.taskMetaSlice",
  "task.validationSlice",
  "task.resultSlice",
] as const;

/**
 * Each mutation waits for the inputs its handler reads. Typing stays available.
 *
 * Every flag needs its inputs confirmed once in this document: data restored
 * from the client cache stays inert until the first confirmation. After that a
 * frame invalidation refetches the slice without disabling its controls. The
 * commands carry exact server witnesses (action owners, round ids, finding ids,
 * expected settings), and the server refuses a stale one.
 */
export function useTaskDetailReadiness(projectId: string, taskId: string) {
  const freshness = useTaskSliceFreshness({
    projectId,
    taskId,
    paths: READINESS_PATHS,
  });
  const isSliceConfirmed = (path: TaskDetailQueryPath) => freshness.wasConfirmed(path);
  const actionsConfirmed = isSliceConfirmed("task.actions");
  const agentsConfirmed = isSliceConfirmed("task.agentSlice");
  const taskMetaConfirmed = isSliceConfirmed("task.taskMetaSlice");
  const validationConfirmed = isSliceConfirmed("task.validationSlice");
  const resultConfirmed = isSliceConfirmed("task.resultSlice");
  /** Names the given slices that have not been confirmed yet, or null. */
  const unconfirmed = (paths: readonly TaskDetailQueryPath[]): string | null => {
    const pending = paths.filter((path) => !isSliceConfirmed(path));
    return pending.length > 0 ? `waiting for ${pending.join(", ")} to load` : null;
  };
  return {
    entityConfirmed: freshness.entityConfirmed,
    unconfirmed,
    actionsConfirmed,
    isSliceConfirmed,
    canSend: actionsConfirmed && agentsConfirmed && taskMetaConfirmed,
    canDecidePlan: actionsConfirmed && validationConfirmed,
    canEditTitle: freshness.entityConfirmed,
    canEditSettings: taskMetaConfirmed,
    canDecideFindings: validationConfirmed,
    canRetryResult: actionsConfirmed && resultConfirmed,
    canControlAgents: agentsConfirmed,
  };
}
