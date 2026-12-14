/**
 * Left-sidebar fold state (project rows, project archive views, goal groups, the Docs
 * "from tasks" fold), kept per browser in one localStorage entry per viewer.
 *
 * The entry holds only folds the viewer toggled or a reveal opened; a key that
 * is absent reads as the fold's own default. One store per viewer is shared by
 * every mounted fold, so two panes showing the same project row agree, and a
 * `storage` event from another tab is picked up by the live store.
 */

import { z } from "zod";

export type FoldMap = Readonly<Record<string, boolean>>;

type FoldStorage = Pick<Storage, "getItem" | "setItem">;

export interface FoldStore {
  subscribe: (onChange: () => void) => () => void;
  getSnapshot: () => FoldMap;
  set: (key: string, open: boolean) => void;
  /** Re-reads storage; called when another tab wrote the entry. */
  reload: () => void;
}

export const EMPTY_FOLDS: FoldMap = Object.freeze({});

export function foldStorageKey(userId: string): string {
  return `unc:sidebar-folds:${userId}`;
}

const foldMapSchema = z.record(z.string(), z.boolean());

/** A missing, malformed or wrongly shaped entry reads as no saved folds. */
export function parseFolds(raw: string | null): FoldMap {
  if (raw === null) return EMPTY_FOLDS;
  try {
    const parsed = foldMapSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : EMPTY_FOLDS;
  } catch {
    return EMPTY_FOLDS;
  }
}

export function readFold(map: FoldMap, key: string, defaultOpen: boolean): boolean {
  const value = map[key];
  return typeof value === "boolean" ? value : defaultOpen;
}

export function createFoldStore(storage: FoldStorage | null, storageKey: string): FoldStore {
  const read = (): FoldMap => {
    if (!storage) return EMPTY_FOLDS;
    try {
      return parseFolds(storage.getItem(storageKey));
    } catch {
      return EMPTY_FOLDS;
    }
  };
  let snapshot = read();
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  return {
    subscribe: (onChange) => {
      listeners.add(onChange);
      return () => {
        listeners.delete(onChange);
      };
    },
    getSnapshot: () => snapshot,
    set: (key, open) => {
      if (snapshot[key] === open) return;
      snapshot = { ...snapshot, [key]: open };
      try {
        storage?.setItem(storageKey, JSON.stringify(snapshot));
      } catch {
        // Quota or a storage-disabled browser: the fold still works for this
        // page, it just is not remembered.
      }
      notify();
    },
    reload: () => {
      snapshot = read();
      notify();
    },
  };
}

const stores = new Map<string, FoldStore>();
let storageListenerAttached = false;

function browserStorage(): FoldStorage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** The viewer's live store. Browser only: callers on the server use
 *  `EMPTY_FOLDS` as their snapshot. */
export function getFoldStore(userId: string): FoldStore {
  const storageKey = foldStorageKey(userId);
  let store = stores.get(storageKey);
  if (!store) {
    store = createFoldStore(browserStorage(), storageKey);
    stores.set(storageKey, store);
  }
  if (!storageListenerAttached) {
    storageListenerAttached = true;
    window.addEventListener("storage", (event) => {
      if (event.key === null) {
        for (const s of stores.values()) s.reload();
        return;
      }
      stores.get(event.key)?.reload();
    });
  }
  return store;
}
