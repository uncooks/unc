"use client";

import { useCallback } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { getQueryKey } from "@trpc/react-query";
import type { inferRouterOutputs } from "@trpc/server";
import { trpc } from "@/components/providers";
import { useTaskNavigate } from "@/components/task-link";
import { useEntityUrls } from "@/contexts/tenant-host";
import type { AppRouter } from "@/server/trpc/router";

/**
 * Opens a task the page just created. The project can be renamed while the
 * create request is out, so its address is read when the task opens, and only
 * from a settled project directory. Otherwise the redirect finds the page by
 * the task's id.
 */
export function useOpenCreatedTask(projectId: string) {
  const queryClient = useQueryClient();
  const { taskPath } = useEntityUrls();
  const navigate = useTaskNavigate();
  return useCallback(
    (task: { id: string; number: number }) => {
      const directory = queryClient.getQueryState<inferRouterOutputs<AppRouter>["project"]["list"]>(
        getQueryKey(trpc.project.list, undefined, "query"),
      );
      const project =
        directory?.fetchStatus === "idle" && !directory.isInvalidated
          ? directory.data?.find((row) => row.id === projectId)
          : undefined;
      navigate(
        project
          ? taskPath(project.accountSlug, project.slug, task.number)
          : `/api/go/task/${task.id}`,
      );
    },
    [queryClient, projectId, taskPath, navigate],
  );
}
