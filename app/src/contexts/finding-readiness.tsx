"use client";

import { createContext, useContext } from "react";
import { useTaskSliceFreshness } from "@/hooks/use-task-slice-freshness";

const FindingReadiness = createContext<boolean | null>(null);
export const FindingReadinessProvider = FindingReadiness.Provider;
const PATHS = ["task.validationSlice"] as const;

/**
 * Target drawers confirm their own read; inline findings use the task's slice.
 * Both need one confirmation in this document and stay enabled while a frame
 * refetches them. Decisions address exact finding ids, which the server checks.
 */
export function useFindingReadiness(projectId: string, taskId: string): boolean {
  const targetConfirmed = useContext(FindingReadiness);
  const freshness = useTaskSliceFreshness({
    projectId: targetConfirmed === null ? projectId : "",
    taskId: targetConfirmed === null ? taskId : "",
    paths: PATHS,
  });
  return targetConfirmed ?? freshness.wasConfirmed("task.validationSlice");
}

export function validationTargetConfirmed(
  query: { isSuccess: boolean; isFetchedAfterMount: boolean },
  fetchedInDocument = false,
): boolean {
  return query.isSuccess && (query.isFetchedAfterMount || fetchedInDocument);
}
