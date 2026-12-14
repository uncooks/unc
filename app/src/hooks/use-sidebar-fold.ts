"use client";

import { useCallback, useSyncExternalStore } from "react";
import { useViewer } from "@/contexts/viewer";
import {
  EMPTY_FOLDS,
  getFoldStore,
  readFold,
  type FoldMap,
  type FoldStore,
} from "@/lib/sidebar-folds";

const serverStore: FoldStore = {
  subscribe: () => () => undefined,
  getSnapshot: () => EMPTY_FOLDS,
  set: () => undefined,
  reload: () => undefined,
};

const getServerSnapshot = (): FoldMap => EMPTY_FOLDS;

/**
 * A left-sidebar fold remembered in this browser (`lib/sidebar-folds.ts`).
 * Every mount of the same `key` shares one value. The server snapshot is the
 * default, and the sidebar's rows only render after `project.list` lands on
 * the client, so the saved value is what the first painted row shows.
 */
export function useSidebarFold(
  key: string,
  defaultOpen: boolean,
): [boolean, (next: boolean | ((open: boolean) => boolean)) => void] {
  const userId = useViewer()?.id ?? "anonymous";
  const store = typeof window === "undefined" ? serverStore : getFoldStore(userId);
  const map = useSyncExternalStore(store.subscribe, store.getSnapshot, getServerSnapshot);
  const open = readFold(map, key, defaultOpen);
  const setOpen = useCallback(
    (next: boolean | ((open: boolean) => boolean)) => {
      const current = readFold(store.getSnapshot(), key, defaultOpen);
      store.set(key, typeof next === "function" ? next(current) : next);
    },
    [store, key, defaultOpen],
  );
  return [open, setOpen];
}
