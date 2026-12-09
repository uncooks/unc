"use client";

import { createContext, useCallback, useContext, useMemo, useRef, useState } from "react";
import { usePageScopedStack } from "@/hooks/use-page-scoped-stack";

/**
 * App-level opener for the project / org / account settings dialogs
 * (each with vertical side navigation). One
 * modal is open at a time; the target carries which surface + which tab. The
 * host (`SettingsModalHost`) renders the matching modal, mounted once in the
 * app layout so any page can open it over itself.
 *
 * Settings have no route. The MCP OAuth callback lands on `/home` with query params
 * and calls `openOrgSettings` on boot. A full browser round-trip can only come
 * back to a URL; see `app/(app)/home/page.tsx`.
 */

export type SettingsModalTarget =
  | { kind: "project"; projectId: string; tab: string; memoryId?: string }
  | {
      kind: "org";
      accountSlug: string;
      tab: string;
      integrationId?: string;
      githubAppConnect?: { installationHint?: string };
    }
  | { kind: "account"; tab: string };

/** Default tab per surface. */
const DEFAULT_TAB = {
  project: "general",
  org: "projects",
  account: "profile",
} as const;

interface SettingsModalContextValue {
  target: SettingsModalTarget | null;
  /**
   * Open project settings. `opts.memoryId` deep-links the Memory tab to a
   * specific memory's edit subview — the clean entry point an external
   * "Edit in settings" action (e.g. the chat memory drawer) routes to. It is
   * consumed once, then cleared via `clearProjectFocus`.
   */
  openProjectSettings: (projectId: string, tab?: string, opts?: { memoryId?: string }) => void;
  /**
   * Open org settings. `opts.integrationId` focuses that integration's row on
   * the Integrations tab once, then is cleared via `clearOrgFocus`.
   */
  openOrgSettings: (
    accountSlug: string,
    tab?: string,
    opts?: { integrationId?: string; githubAppConnect?: { installationHint?: string } },
  ) => void;
  openAccountSettings: (tab?: string) => void;
  /** Switch the active tab of the open modal. */
  setTab: (tab: string) => void;
  /** Drop a consumed deep-link focus (e.g. `memoryId`) from the open project
   *  target, so re-targeting the same memory later re-fires. */
  clearProjectFocus: () => void;
  /** Drop a consumed `integrationId` focus from the open org target. */
  clearOrgFocus: () => void;
  close: () => void;
  /**
   * Close so a drawer opened in the same handler keeps focus: the modal's
   * unmount would otherwise hand focus back to its trigger, behind the drawer.
   */
  closeForDrawer: () => void;
  /** The modal's final focus: false once, after `closeForDrawer`. */
  takeReturnFocus: () => boolean;
}

const SettingsModalContext = createContext<SettingsModalContextValue | null>(null);

export function useSettingsModal(): SettingsModalContextValue {
  const ctx = useContext(SettingsModalContext);
  if (!ctx) {
    throw new Error("useSettingsModal must be used within a SettingsModalProvider");
  }
  return ctx;
}

/** Non-throwing variant for components that may render outside the provider. */
export function useSettingsModalOptional(): SettingsModalContextValue | null {
  return useContext(SettingsModalContext);
}

export function SettingsModalProvider({ children }: { children: React.ReactNode }) {
  const [target, setTarget] = useState<SettingsModalTarget | null>(null);
  // A navigation from inside the modal (Create & open in a drawer it opened)
  // leaves its page; a project slug rename does not.
  usePageScopedStack(() => {
    setTarget(null);
  });

  const openProjectSettings = useCallback(
    (projectId: string, tab: string = DEFAULT_TAB.project, opts?: { memoryId?: string }) => {
      setTarget({ kind: "project", projectId, tab, memoryId: opts?.memoryId });
    },
    [],
  );
  const openOrgSettings = useCallback(
    (
      accountSlug: string,
      tab: string = DEFAULT_TAB.org,
      opts?: { integrationId?: string; githubAppConnect?: { installationHint?: string } },
    ) => {
      setTarget({
        kind: "org",
        accountSlug,
        tab,
        integrationId: opts?.integrationId,
        githubAppConnect: opts?.githubAppConnect,
      });
    },
    [],
  );
  const openAccountSettings = useCallback((tab: string = DEFAULT_TAB.account) => {
    setTarget({ kind: "account", tab });
  }, []);
  const setTab = useCallback((tab: string) => {
    setTarget((t) => (t ? { ...t, tab } : t));
  }, []);
  const clearProjectFocus = useCallback(() => {
    setTarget((t) =>
      t?.kind === "project" && t.memoryId != null ? { ...t, memoryId: undefined } : t,
    );
  }, []);
  const clearOrgFocus = useCallback(() => {
    setTarget((t) =>
      t?.kind === "org" ? { ...t, integrationId: undefined, githubAppConnect: undefined } : t,
    );
  }, []);
  const close = useCallback(() => {
    setTarget(null);
  }, []);
  const returnFocus = useRef(true);
  const closeForDrawer = useCallback(() => {
    returnFocus.current = false;
    setTarget(null);
  }, []);
  const takeReturnFocus = useCallback(() => {
    const value = returnFocus.current;
    returnFocus.current = true;
    return value;
  }, []);

  const value = useMemo<SettingsModalContextValue>(
    () => ({
      target,
      openProjectSettings,
      openOrgSettings,
      openAccountSettings,
      setTab,
      clearProjectFocus,
      clearOrgFocus,
      close,
      closeForDrawer,
      takeReturnFocus,
    }),
    [
      target,
      openProjectSettings,
      openOrgSettings,
      openAccountSettings,
      setTab,
      clearProjectFocus,
      clearOrgFocus,
      close,
      closeForDrawer,
      takeReturnFocus,
    ],
  );

  return <SettingsModalContext.Provider value={value}>{children}</SettingsModalContext.Provider>;
}
