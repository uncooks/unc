"use client";

import { useQueryClient } from "@tanstack/react-query";
import { getQueryKey } from "@trpc/react-query";
import { trpc } from "@/components/providers";
import { useAsyncControl } from "@/hooks/use-async-control";
import { confirmAsyncQuery } from "@/lib/async-value-core";
import type { inferRouterOutputs, inferRouterInputs } from "@trpc/server";
import type { AppRouter } from "@/server/trpc/router";

type Project = inferRouterOutputs<AppRouter>["project"]["get"];
type ProjectUpdate = inferRouterInputs<AppRouter>["project"]["update"];

export function useProjectSettingSource<T>(projectId: string, select: (project: Project) => T) {
  const queryClient = useQueryClient();
  const utils = trpc.useUtils();
  const input = { id: projectId };
  const queryKey = getQueryKey(trpc.project.get, input, "query");
  return {
    confirm: () => confirmAsyncQuery(queryClient, queryKey),
    source: {
      queryClient,
      queryKey,
      read: () => {
        const project = utils.project.get.getData(input);
        return project ? select(project) : undefined;
      },
    },
  };
}

export function useProjectSetting<T>(
  projectId: string,
  field: string,
  value: T,
  select: (project: Project) => T,
  patch: (value: T) => Omit<ProjectUpdate, "id">,
) {
  const update = trpc.project.update.useMutation();
  return useAsyncControl({
    key: `${projectId}:${field}`,
    value,
    commit: (next) => update.mutateAsync({ id: projectId, ...patch(next) }),
    ...useProjectSettingSource(projectId, select),
  });
}
