"use client";

import { useCallback, useMemo } from "react";
import { toast } from "sonner";
import { trpc } from "@/components/providers";
import { defaultFoldOpen } from "@/lib/sidebar-fold-keys";

/**
 * Whether a `sidebarFold.list` observer holds server-reconciled folds: data
 * exists and any revalidation started on mount has landed.
 */
export function sidebarFoldsReconciled(query: {
  data: { folds: Record<string, boolean> } | undefined;
  isFetching: boolean;
  isFetchedAfterMount: boolean;
}): boolean {
  return query.data !== undefined && (query.isFetchedAfterMount || !query.isFetching);
}

/**
 * The viewer's server-side group folds in one project (`sidebarFold`): Tasks
 * pane labels, Docs pane groups and source-pane loop groups. `isOpen` falls
 * back to `defaultOpen`, else the key's default, until a row exists, `setOpen`
 * writes ahead of the server and rolls back on error. `loaded` is true once
 * the folds are reconciled with the server for this mount: a cached (e.g.
 * restored) list that is revalidating on mount stays unloaded until the fetch
 * lands, so a one-shot reveal never reads a fold another session changed.
 */
export function useSidebarGroupFolds(projectId: string): {
  loaded: boolean;
  isOpen: (key: string, defaultOpen?: boolean) => boolean;
  setOpen: (key: string, open: boolean) => void;
} {
  const utils = trpc.useUtils();
  const query = trpc.sidebarFold.list.useQuery({ projectId });
  const { data } = query;
  const loaded = sidebarFoldsReconciled(query);
  const folds = data?.folds;
  const mutation = trpc.sidebarFold.set.useMutation({
    onMutate: async (variables) => {
      await utils.sidebarFold.list.cancel({ projectId });
      const previous = utils.sidebarFold.list.getData({ projectId });
      utils.sidebarFold.list.setData({ projectId }, (current) => ({
        folds: { ...current?.folds, [variables.groupKey]: variables.open },
      }));
      return { previous };
    },
    onError: (error, _variables, context) => {
      utils.sidebarFold.list.setData({ projectId }, context?.previous);
      toast.error(error.message);
    },
    onSettled: async () => {
      await utils.sidebarFold.list.invalidate({ projectId });
    },
  });
  const { mutate } = mutation;
  const isOpen = useCallback(
    (key: string, defaultOpen?: boolean) => folds?.[key] ?? defaultOpen ?? defaultFoldOpen(key),
    [folds],
  );
  const setOpen = useCallback(
    (key: string, open: boolean) => {
      mutate({ projectId, groupKey: key, open });
    },
    [mutate, projectId],
  );
  return useMemo(() => ({ loaded, isOpen, setOpen }), [loaded, isOpen, setOpen]);
}
