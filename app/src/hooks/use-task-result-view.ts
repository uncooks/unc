"use client";

import { trpc } from "@/components/providers";
import { useNormalizedTaskSnapshot } from "@/hooks/use-task-entity-cache";
import { useTaskSliceFreshness } from "@/hooks/use-task-slice-freshness";
import { bindResultReviewTarget } from "@/hooks/use-task-heavy-slices";
import { resultPublishPollInterval } from "@/lib/result-status";

const EMPTY_ATTEMPT_IDS: readonly string[] = [];

const RESULT_PATHS = ["task.snapshot", "task.actions", "task.resultSlice"] as const;

/** Live Result joins without observers for unrelated task slices. */
export function useTaskResultView(projectId: string, taskId: string | undefined) {
  const input = { projectId, taskId: taskId ?? "" };
  const snapshot = useNormalizedTaskSnapshot(input, { enabled: taskId !== undefined });
  useTaskSliceFreshness({ ...input, paths: RESULT_PATHS });
  const enabled = taskId !== undefined && snapshot.data != null;
  const actions = trpc.task.actions.useQuery(input, { enabled });
  const result = trpc.task.resultSlice.useQuery(input, {
    enabled,
    refetchInterval: (query) =>
      resultPublishPollInterval([
        query.state.data?.currentResult,
        query.state.data?.winningAcceptedResult,
      ]),
  });
  if (!snapshot.data) return null;
  return {
    currentResult: result.data?.currentResult ?? null,
    winningAcceptedResult: result.data?.winningAcceptedResult ?? null,
    acceptedAttemptIds: result.data?.acceptedAttemptIds ?? EMPTY_ATTEMPT_IDS,
    resultReviewTarget: actions.data
      ? bindResultReviewTarget(result.data?.currentResult, actions.data)
      : null,
  };
}
