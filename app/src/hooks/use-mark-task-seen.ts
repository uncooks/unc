"use client";

import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { useMutationState, useQueryClient } from "@tanstack/react-query";
import { getMutationKey } from "@trpc/react-query";
import { trpc } from "@/components/providers";
import { useTaskEntityCache } from "@/contexts/task-entity-cache";
import {
  captureSetupConfigQueues,
  setupConfigWritesSettled,
  setupTextWritesSettled,
} from "@/lib/task-setup-edits";

/**
 * Marks the open `setup` task seen by the viewer when its `textSeq` is past
 * the viewer's seen row: on open, and each time `textSeq` advances while the
 * page stays open, so edits made here never show the draft as unseen. A draft
 * the viewer already saw at its current `textSeq` sends no write, so opening
 * it is read-only. Patches the `taskSeen.list` cache at once, so the sidebar
 * row drops its bold without a refetch.
 */
type Utils = ReturnType<typeof trpc.useUtils>;

/** Raises the viewer's cached seen seq for one task, never lowering it. */
function patchSeen(utils: Utils, projectId: string, taskId: string, seq: number): void {
  utils.taskSeen.list.setData({ projectId }, (rows) => {
    if (!rows) return rows;
    const others = rows.filter((row) => row.taskId !== taskId);
    const seenSeq = Math.max(seq, rows.find((row) => row.taskId === taskId)?.seenSeq ?? 0);
    return [...others, { taskId, seenSeq }];
  });
}

/**
 * Records a seq the server marked the viewer seen at, in their `taskSeen.list`
 * cache. Creating a task marks its creator seen, and a text edit through
 * `task.update` marks its editor seen; both responses carry that `seenSeq`.
 * The patch keeps an already mounted sidebar from showing the draft bold, and
 * the refetch reconciles a list that was in flight during the write.
 */
export function useNoteTaskSeen(): (
  projectId: string,
  task: { id: string; seenSeq: number },
) => void {
  const utils = trpc.useUtils();
  return useCallback(
    (projectId, task) => {
      patchSeen(utils, projectId, task.id, task.seenSeq);
      void utils.taskSeen.list.invalidate({ projectId });
    },
    [utils],
  );
}

/**
 * Ids of tasks with one of the viewer's own `task.update` text edits in
 * flight. The server publishes the new `textSeq` before the response returns
 * the seq it marked the editor seen at, so in between the Tasks pane would
 * bold the editor's own draft. Mutations live in the query client, so this
 * holds after the editing page unmounts.
 */
export function usePendingOwnTextSaves(): ReadonlySet<string> {
  // Resolved per call, not at module load: a module that only imports this
  // file must not touch the tRPC proxy.
  const taskIds = useMutationState({
    filters: { mutationKey: getMutationKey(trpc.task.update), status: "pending" },
    select: (mutation) => {
      const vars = mutation.state.variables as
        | { taskId?: string; title?: string; brief?: string; content?: string }
        | undefined;
      if (!vars?.taskId) return null;
      const editsText =
        vars.title !== undefined || vars.brief !== undefined || vars.content !== undefined;
      return editsText ? vars.taskId : null;
    },
  });
  const key = taskIds.filter((id) => id !== null).join(",");
  return useMemo(() => new Set(key.length > 0 ? key.split(",") : []), [key]);
}

type TextEditVariables =
  | { taskId?: string; title?: string; brief?: string; content?: string }
  | undefined;

function editsTextOf(vars: TextEditVariables, taskId: string) {
  return (
    vars?.taskId === taskId &&
    (vars.title !== undefined || vars.brief !== undefined || vars.content !== undefined)
  );
}

/**
 * Resolves once the viewer has no text save of `taskId` queued in a setup
 * view's writer or in flight as a `task.update`, and no setup configuration
 * write (Type, workflow) queued. A setup editor saves on blur,
 * which the press that starts a sidebar drag triggers, so reading the task
 * after this sees that save. False when a setup view holds a refused text save,
 * or a configuration write failed while this waited.
 */
export function useAwaitOwnTextSaves(): (taskId: string) => Promise<boolean> {
  const queryClient = useQueryClient();
  return useCallback(
    async (taskId) => {
      const config = captureSetupConfigQueues(taskId);
      if (!(await setupTextWritesSettled(taskId))) return false;
      // Type and workflow choices too: the move copies the task's identity.
      if (!(await setupConfigWritesSettled(config))) return false;
      const cache = queryClient.getMutationCache();
      const mutationKey = getMutationKey(trpc.task.update);
      const busy = () =>
        cache
          .findAll({ mutationKey, status: "pending" })
          .some((mutation) => editsTextOf(mutation.state.variables as TextEditVariables, taskId));
      if (!busy()) return true;
      return new Promise<boolean>((resolve) => {
        const unsubscribe = cache.subscribe(() => {
          if (busy()) return;
          unsubscribe();
          resolve(true);
        });
      });
    },
    [queryClient],
  );
}

export function useMarkTaskSeen(projectId: string | null, taskId: string | null): void {
  const utils = trpc.useUtils();
  // Reads the entity the task page already loads, so this hook adds no task query.
  const cache = useTaskEntityCache();
  const read = () => (taskId == null ? undefined : cache.get(taskId));
  const task = useSyncExternalStore(cache.subscribe, read, read);
  const mark = trpc.taskSeen.mark.useMutation();
  const markRef = useRef(mark.mutate);
  useEffect(() => {
    markRef.current = mark.mutate;
  });
  const marked = useRef<{ taskId: string; seq: number } | null>(null);
  // Same key as the Tasks pane's query, so the sidebar's request serves it.
  const seenRows = trpc.taskSeen.list.useQuery(
    { projectId: projectId ?? "" },
    { enabled: projectId != null },
  ).data;

  const phase = task?.phase;
  const textSeq = task?.textSeq;
  const seenSeq = seenRows?.find((row) => row.taskId === taskId)?.seenSeq;
  const seenLoaded = seenRows !== undefined;
  useEffect(() => {
    if (projectId == null || taskId == null || phase !== "setup" || textSeq == null) return;
    if (!seenLoaded) return;
    const last = marked.current;
    if (last?.taskId === taskId && last.seq >= textSeq) return;
    marked.current = { taskId, seq: textSeq };
    if (seenSeq !== undefined && seenSeq >= textSeq) return;
    patchSeen(utils, projectId, taskId, textSeq);
    markRef.current(
      { projectId, taskId, seq: textSeq },
      {
        // A list fetched before this write landed still reads the old seq.
        onSettled: () => {
          void utils.taskSeen.list.invalidate({ projectId });
        },
      },
    );
  }, [projectId, taskId, phase, textSeq, seenLoaded, seenSeq, utils]);
}
