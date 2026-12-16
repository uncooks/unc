"use client";

import { useQueryClient } from "@tanstack/react-query";
import { readCurrentProject } from "@/lib/project-remote-writes";

import { useRef } from "react";
import { trpc } from "@/components/providers";
import { useTaskNavigate } from "@/components/task-link";
import { useProjectSlugs } from "@/contexts/project-slugs";
import { commandFailure } from "@/lib/command-outbox";
import { useEntityUrls } from "@/contexts/tenant-host";
import type { AgentConfig } from "@/server/db/json-types";

/** What Go needs: the runtime to start on and the coordinator's adapter/model/effort. */
export interface ManagerStart {
  runtimeId?: string;
  agent: AgentConfig;
}

export interface CreateManagerOptions {
  /** Navigate to the created task once it exists. */
  open?: boolean;
  draftId?: string;
  documentRefs?: string[];
  /** Go right after creation, through the ordinary `task.startTask`. */
  start?: ManagerStart;
  /**
   * Runs once creation has committed, before any start: the brief is consumed
   * then, so a failed start never leaves it submittable for a duplicate.
   */
  onCreated?: (created: { taskId: string; number: number }) => void;
}

export interface CreateManagerResult {
  taskId: string;
  number: number;
  /**
   * The start's failure when `start` was requested. `refused` means the server
   * refused it and the task waits in setup; otherwise the outcome is unknown
   * (the start may have committed) and the task page shows the actual state.
   */
  startError: { message: string; refused: boolean } | null;
}

/**
 * Creates a Manager task and optionally starts it, as two commands that each
 * own their outcome. Creation keeps its command id across failed or uncertain
 * responses, so a retry with the same brief replays the same task. Start keeps
 * one command id per created task. A refused start leaves the task in setup,
 * where Go is the retry; a lost start response is an unknown outcome, so
 * opening the task shows whatever state the start committed.
 */
export function useCreateManagerTask(projectId: string) {
  const pending = useRef<{ key: string; commandId: string } | null>(null);
  const startCommands = useRef(new Map<string, string>());
  const createMutation = trpc.task.createManager.useMutation();
  const startMutation = trpc.task.startTask.useMutation();
  const utils = trpc.useUtils();
  const queryClient = useQueryClient();
  const { taskPath } = useEntityUrls();
  const navigate = useTaskNavigate();
  const slugs = useProjectSlugs().get(projectId);
  const create = async (
    brief: string,
    options: CreateManagerOptions = {},
  ): Promise<CreateManagerResult> => {
    const { open = false, draftId, documentRefs, start } = options;
    // Resolve an opening destination before creation even while the shared directory loads.
    const project = open && !slugs ? await readCurrentProject(utils, queryClient, projectId) : null;
    const accountSlug = slugs?.accountSlug ?? project?.accountSlug;
    const projectSlug = slugs?.projectSlug ?? project?.slug;
    const key = JSON.stringify([projectId, brief, draftId, documentRefs]);
    if (pending.current?.key !== key) pending.current = { key, commandId: crypto.randomUUID() };
    const created = await createMutation.mutateAsync({
      projectId,
      brief,
      draftId,
      documentRefs,
      commandId: pending.current.commandId,
    });
    pending.current = null;
    options.onCreated?.({ taskId: created.taskId, number: created.number });
    void utils.task.list.invalidate({ projectId });
    let startError: CreateManagerResult["startError"] = null;
    if (start) {
      let commandId = startCommands.current.get(created.taskId);
      if (commandId === undefined) {
        commandId = crypto.randomUUID();
        startCommands.current.set(created.taskId, commandId);
      }
      try {
        await startMutation.mutateAsync({
          projectId,
          taskId: created.taskId,
          adapterType: start.agent.type,
          model: start.agent.model,
          ...(start.agent.effort === undefined ? {} : { effort: start.agent.effort }),
          ...(start.runtimeId === undefined ? {} : { runtimeId: start.runtimeId }),
          action: { kind: "start_task", ownerKind: "task", ownerId: null },
          commandId,
        });
        startCommands.current.delete(created.taskId);
      } catch (error) {
        const failure = commandFailure(
          error instanceof Error ? error : new Error("Failed to start the Manager task"),
        );
        startError = { message: failure.message, refused: failure.refused };
      }
    }
    if (open && accountSlug && projectSlug)
      navigate(taskPath(accountSlug, projectSlug, created.number));
    return { taskId: created.taskId, number: created.number, startError };
  };
  return { create, isPending: createMutation.isPending || startMutation.isPending };
}
