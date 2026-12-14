"use client";

import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";

export interface DraftStore {
  getSnapshot: () => string;
  subscribe: (listener: () => void) => () => void;
  set: (value: string) => void;
  requestFocusRestore: () => void;
  takeFocusRestore: () => boolean;
}

const browserDraftStores = new Map<string, DraftStore>();

export function createDraftStore(initialValue: string): DraftStore {
  let value = initialValue;
  let restoreFocus = false;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => value,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set: (next) => {
      if (next === value) return;
      value = next;
      for (const listener of listeners) listener();
    },
    requestFocusRestore: () => {
      restoreFocus = true;
    },
    takeFocusRestore: () => {
      const requested = restoreFocus;
      restoreFocus = false;
      return requested;
    },
  };
}

function readFromStorage(key: string): string {
  if (typeof window === "undefined") return "";
  try {
    return localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

function writeToStorage(key: string, value: string): void {
  try {
    if (value) {
      localStorage.setItem(key, value);
    } else {
      localStorage.removeItem(key);
    }
  } catch {
    /* ignore quota errors */
  }
}

function draftStoreFor(key: string): DraftStore {
  if (typeof window === "undefined") return createDraftStore("");
  const existing = browserDraftStores.get(key);
  if (existing) return existing;
  const store = createDraftStore(readFromStorage(key));
  browserDraftStores.set(key, store);
  return store;
}

/** Prose keystrokes reach localStorage this long after the last `setDraft`. */
export const DRAFT_SAVE_DEBOUNCE_MS = 500;

/**
 * One hook instance's localStorage writer for its key. A debounced value
 * stays pending until its timer fires or something flushes it: the shared
 * per-key store already holds it, so matching the store says nothing about
 * what storage holds.
 */
export class DraftWriter {
  #timer: ReturnType<typeof setTimeout> | null = null;
  #pending: string | null = null;

  constructor(
    readonly key: string,
    private readonly store: DraftStore,
  ) {}

  /** Show the value now; persist it after the debounce. */
  schedule(value: string): void {
    this.store.set(value);
    this.#cancel();
    this.#pending = value;
    this.#timer = setTimeout(() => {
      this.flush();
    }, DRAFT_SAVE_DEBOUNCE_MS);
  }

  /** Show and persist the value now, superseding any pending one. */
  writeNow(value: string): void {
    this.#cancel();
    this.store.set(value);
    writeToStorage(this.key, value);
  }

  /**
   * Persist a live editor capture. Text equal to this tab's store only
   * completes a pending save: writing it anyway would replace a newer draft
   * another tab saved under the same key with this untouched tab's copy.
   */
  capture(value: string): void {
    if (value === this.store.getSnapshot()) this.flush();
    else this.writeNow(value);
  }

  /** Persist the pending value, if any. */
  flush(): void {
    const pending = this.#pending;
    this.#cancel();
    if (pending !== null) writeToStorage(this.key, pending);
  }

  #cancel(): void {
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    this.#pending = null;
  }
}

export interface LiveDraftState {
  value: string;
  focused: boolean;
}

export type RegisterLiveDraft = (read: () => LiveDraftState) => () => void;

/**
 * Persists a draft value to localStorage.
 *
 * - Restores saved draft on mount (and when `key` changes).
 * - Debounce-saves to localStorage ~500 ms after each `setDraft` call. A
 *   pending save is flushed on unmount, on a key change and on `pagehide`, so
 *   a reload or navigation inside the debounce keeps the latest text.
 * - `setDraftImmediate()` synchronously persists discrete choices that may be
 *   followed immediately by navigation.
 * - `clearDraft()` immediately resets to `""` and removes the localStorage entry.
 */
export function useDraftStorage(key: string) {
  const store = useMemo(() => draftStoreFor(key), [key]);
  const draft = useSyncExternalStore(store.subscribe, store.getSnapshot, () => "");
  const writer = useMemo(() => new DraftWriter(key, store), [key, store]);
  const liveReadRef = useRef<(() => LiveDraftState) | null>(null);

  // A page that goes away skips React cleanup. The live editor is newer than
  // anything pending: its own change debounce may not have reached setDraft.
  useEffect(() => {
    const onPageHide = () => {
      const read = liveReadRef.current;
      if (read) writer.capture(read().value);
      else writer.flush();
    };
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      writer.flush();
    };
  }, [writer]);

  const setDraft = useCallback(
    (value: string) => {
      writer.schedule(value);
    },
    [writer],
  );

  // Discrete draft fields (for example a Code/Answer choice) should be durable
  // before the next navigation. Unlike prose keystrokes, they do not need a
  // debounce and may be followed immediately by a reload.
  const setDraftImmediate = useCallback(
    (value: string) => {
      writer.writeNow(value);
    },
    [writer],
  );

  const clearDraft = useCallback(() => {
    setDraftImmediate("");
  }, [setDraftImmediate]);

  // A route refresh can replace a mounted composer after its contenteditable
  // has accepted input but before Milkdown's debounced onChange reaches React.
  // Capture the live document during the old tree's layout cleanup. The shared
  // store lets the replacement hook observe that value before paint instead of
  // starting again from the older React state. A capture equal to the store
  // still flushes the store's pending save: an erase it already holds may not
  // have reached storage yet.
  const registerLiveDraft = useCallback<RegisterLiveDraft>(
    (read) => {
      liveReadRef.current = read;
      return () => {
        if (liveReadRef.current === read) liveReadRef.current = null;
        const live = read();
        if (live.focused) store.requestFocusRestore();
        writer.capture(live.value);
      };
    },
    [store, writer],
  );
  const takeDraftFocusRestore = useCallback(() => store.takeFocusRestore(), [store]);

  return {
    draft,
    setDraft,
    setDraftImmediate,
    clearDraft,
    registerLiveDraft,
    takeDraftFocusRestore,
  };
}
