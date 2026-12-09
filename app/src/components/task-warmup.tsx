"use client";

import { useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { trpc } from "@/components/providers";
import { useChatVerbose } from "@/components/chat-verbose";
import { useTaskEntityCache } from "@/contexts/task-entity-cache";
import { useRouteEntities } from "@/contexts/route-entities";
import { useJournalHeads } from "@/contexts/user-ui-events";
import { isRealtimeShutdown } from "@/contexts/realtime-shutdown";
import { hasTaskEventCache } from "@/hooks/use-task-ui-events";
import { CACHE_BUSTER, type TaskDetailQueryPath } from "@/lib/client-cache/policy";
import { TaskWarmupController } from "@/lib/client-cache/warmup";
import { whenStartupPruneSettled } from "@/lib/client-db/deferred-prune";
import type { TaskFreshnessScope } from "@/lib/task-slice-freshness";
import type { JournalVerbosity } from "@/lib/client-db/db";

/** Mounts the background warm-up of open tasks for the signed-in layout. */
export function TaskWarmup({ userId }: { userId: string }) {
  const queryClient = useQueryClient();
  const cache = useTaskEntityCache();
  const utils = trpc.useUtils();
  const verbosity: JournalVerbosity = useChatVerbose() ? "verbose" : "concise";
  const routedTaskId = useRouteEntities().taskId;
  const checkJournalHeads = useJournalHeads();
  const controllerRef = useRef<TaskWarmupController | null>(null);
  // Read when the controller is created; later changes go through the
  // setters below, which run after the creating effect.
  const latest = useRef({ verbosity, routedTaskId });
  useEffect(() => {
    latest.current = { verbosity, routedTaskId };
  });

  useEffect(() => {
    const staleTime = { staleTime: 0 };
    const fetchers: Record<TaskDetailQueryPath, (input: TaskFreshnessScope) => Promise<void>> = {
      "task.snapshot": async (input) => {
        await utils.task.snapshot.fetch(input, staleTime);
      },
      "task.actions": async (input) => {
        await utils.task.actions.fetch(input, staleTime);
      },
      "task.planSlice": async (input) => {
        await utils.task.planSlice.fetch(input, staleTime);
      },
      "task.todoSlice": async (input) => {
        await utils.task.todoSlice.fetch(input, staleTime);
      },
      "task.resultSlice": async (input) => {
        await utils.task.resultSlice.fetch(input, staleTime);
      },
      "task.artifactSlice": async (input) => {
        await utils.task.artifactSlice.fetch(input, staleTime);
      },
      "task.agentSlice": async (input) => {
        await utils.task.agentSlice.fetch(input, staleTime);
      },
      "task.validationSlice": async (input) => {
        await utils.task.validationSlice.fetch(input, staleTime);
      },
      "task.taskMetaSlice": async (input) => {
        await utils.task.taskMetaSlice.fetch(input, staleTime);
      },
      "task.runtimeSlice": async (input) => {
        await utils.task.runtimeSlice.fetch(input, staleTime);
      },
      "task.goalSlice": async (input) => {
        await utils.task.goalSlice.fetch(input, staleTime);
      },
      "task.documentsSlice": async (input) => {
        await utils.task.documentsSlice.fetch(input, staleTime);
      },
      "task.uncoverSlice": async (input) => {
        await utils.task.uncoverSlice.fetch(input, staleTime);
      },
      "task.projectSetupSlice": async (input) => {
        await utils.task.projectSetupSlice.fetch(input, staleTime);
      },
      "task.childrenSlice": async (input) => {
        await utils.task.childrenSlice.fetch(input, staleTime);
      },
      "task.joinableRolesSlice": async (input) => {
        await utils.task.joinableRolesSlice.fetch(input, staleTime);
      },
    };
    const controller = new TaskWarmupController(
      {
        queryClient,
        cache,
        scope: { userId, buster: CACHE_BUSTER },
        fetchDetail: (path, input) => fetchers[path](input),
        fetchRouting: async (task) => {
          // `ensureData` answers from the cache when the query holds data and
          // fetches otherwise, so a directory still loading is waited for.
          const projects = await utils.project.list.ensureData();
          const project = projects.find((p) => p.id === task.projectId);
          if (!project) throw new Error("project not in the directory");
          await Promise.all([
            utils.project.get.ensureData({ id: task.projectId }),
            utils.project.resolveRoute.ensureData({
              accountSlug: project.accountSlug,
              projectSlug: project.slug,
              number: task.number,
            }),
          ]);
        },
        whenReady: whenStartupPruneSettled(),
        hasEventCache: hasTaskEventCache,
        isShutdown: isRealtimeShutdown,
        checkJournalHeads,
      },
      latest.current.verbosity,
      latest.current.routedTaskId,
    );
    controllerRef.current = controller;
    controller.start();
    return () => {
      controller.stop();
      controllerRef.current = null;
    };
  }, [queryClient, cache, utils, userId, checkJournalHeads]);

  useEffect(() => {
    controllerRef.current?.setVerbosity(verbosity);
  }, [verbosity]);

  useEffect(() => {
    controllerRef.current?.setRoutedTask(routedTaskId);
  }, [routedTaskId]);

  return null;
}
