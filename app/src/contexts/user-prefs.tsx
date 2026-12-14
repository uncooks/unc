"use client";

import { createContext, useCallback, useContext, useMemo, useRef, useState } from "react";
import type { Dispatch, ReactNode, RefObject, SetStateAction } from "react";
import { toast } from "sonner";
import { createLatestWinsWriter } from "@/lib/latest-wins-writer";
import { trpcVanillaClient } from "@/lib/trpc";
import {
  normalizeUiPrefs,
  type SubmitShortcut,
  type TaskChatMode,
  type UiValidationEffort,
} from "@/lib/ui-theme";

/** Task-behaviour preferences the client reads. Seeded from SSR (`getViewerCached`),
 *  so no consumer issues a read request for them. */
export interface UserTaskPrefs {
  taskChatMode: TaskChatMode;
  validationEffort: UiValidationEffort;
  submitShortcut: SubmitShortcut;
  uncover: boolean;
}

type PrefKey = keyof UserTaskPrefs;

interface UserPrefsContextValue extends UserTaskPrefs {
  setPref: <K extends PrefKey>(key: K, value: UserTaskPrefs[K]) => void;
}

type PrefWriters = { [K in PrefKey]: (value: UserTaskPrefs[K]) => void };

/** A key never has two writes in flight, so the server always ends on the
 *  user's last selection. A failed write reverts its key to the last
 *  server-confirmed value. */
function createPrefWriters(
  confirmed: RefObject<UserTaskPrefs>,
  setPrefs: Dispatch<SetStateAction<UserTaskPrefs>>,
): PrefWriters {
  const writerFor = <K extends PrefKey>(key: K) =>
    createLatestWinsWriter<UserTaskPrefs[K]>({
      persist: async (value) => {
        const stored = normalizeUiPrefs(
          await trpcVanillaClient.user.updateUiPrefs.mutate({ [key]: value }),
        );
        confirmed.current = {
          taskChatMode: stored.taskChatMode,
          validationEffort: stored.validationEffort,
          submitShortcut: stored.submitShortcut,
          uncover: stored.uncover,
        };
      },
      onFailure: (error) => {
        const revert = confirmed.current[key];
        setPrefs((p) => ({ ...p, [key]: revert }));
        toast.error(error.message || "Failed to save preference");
      },
    });
  return {
    taskChatMode: writerFor("taskChatMode"),
    validationEffort: writerFor("validationEffort"),
    submitShortcut: writerFor("submitShortcut"),
    uncover: writerFor("uncover"),
  };
}

const UserPrefsContext = createContext<UserPrefsContextValue | null>(null);

export function UserPrefsProvider({
  initial,
  children,
}: {
  initial: UserTaskPrefs;
  children: ReactNode;
}) {
  const [prefs, setPrefs] = useState<UserTaskPrefs>(initial);
  // Last values the server confirmed.
  const confirmed = useRef<UserTaskPrefs>(initial);
  // One writer per key, created on first use.
  const writers = useRef<PrefWriters | null>(null);

  const setPref = useCallback(<K extends PrefKey>(key: K, value: UserTaskPrefs[K]) => {
    setPrefs((p) => ({ ...p, [key]: value }));
    writers.current ??= createPrefWriters(confirmed, setPrefs);
    (writers.current[key] as (v: UserTaskPrefs[K]) => void)(value);
  }, []);

  const value = useMemo(() => ({ ...prefs, setPref }), [prefs, setPref]);
  return <UserPrefsContext.Provider value={value}>{children}</UserPrefsContext.Provider>;
}

/** The signed-in user's task preferences. Throws outside `(app)`, where the provider is mounted. */
export function useUserPrefs(): UserPrefsContextValue {
  const value = useContext(UserPrefsContext);
  if (!value) throw new Error("useUserPrefs must be used inside UserPrefsProvider");
  return value;
}

/** Whether Enter (rather than Cmd/Ctrl+Enter) submits prose fields. `false`
 *  outside `UserPrefsProvider` (the Slack embed has no signed-in user). */
export function useEnterSubmits(): boolean {
  return useContext(UserPrefsContext)?.submitShortcut === "enter";
}
