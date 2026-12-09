"use client";

import { createContext, useCallback, useContext, useMemo, useState } from "react";
import {
  archiveSessionFor,
  carryArchiveView,
  decideArchive,
  initialArchiveSession,
  toggleArchiveView,
  type ArchiveSession,
} from "@/lib/sidebar-task-view";

interface SidebarArchiveViewValue {
  session: ArchiveSession;
  /** Applies `change` to the session named `sessionId`, if it is still current. */
  update: (sessionId: number, change: (session: ArchiveSession) => ArchiveSession) => void;
}

const SidebarArchiveViewContext = createContext<SidebarArchiveViewValue | null>(null);

/**
 * Holds the left sidebar's archive views for one session: the current
 * pathname in the current pane (`ArchiveSession`). Kept in memory only, so a
 * reload starts with every archive closed.
 */
export function SidebarArchiveViewProvider({
  visit,
  mode,
  children,
}: {
  visit: string;
  mode: string;
  children: React.ReactNode;
}) {
  const [stored, setStored] = useState(() => initialArchiveSession(visit, mode));
  // A navigation or pane change closes every archive in the same render, not
  // after the panes' lists settle.
  const session = archiveSessionFor(stored, visit, mode);
  if (session !== stored) setStored(session);
  const update = useCallback(
    (sessionId: number, change: (current: ArchiveSession) => ArchiveSession) => {
      setStored((current) => (current.id === sessionId ? change(current) : current));
    },
    [],
  );
  const value = useMemo(() => ({ session, update }), [session, update]);
  return (
    <SidebarArchiveViewContext.Provider value={value}>
      {children}
    </SidebarArchiveViewContext.Provider>
  );
}

/**
 * One block's archive view (`key`: `done:tasks:<projectId>` or
 * `done:source:<source>:<projectId>`). `decide` takes the block's route
 * decision (`archiveDecisionValue`), `toggle` is the header button, and
 * `carry(visit)` keeps the archive open across a click on one of its rows.
 */
export function useSidebarArchiveView(key: string): {
  open: boolean;
  toggle: () => void;
  decide: (value: string) => void;
  carry: (visit: string) => void;
} {
  const context = useContext(SidebarArchiveViewContext);
  if (!context) throw new Error("useSidebarArchiveView needs a SidebarArchiveViewProvider");
  const { session, update } = context;
  const sessionId = session.id;
  const toggle = useCallback(() => {
    update(sessionId, (current) => toggleArchiveView(current, key));
  }, [update, sessionId, key]);
  const decide = useCallback(
    (value: string) => {
      update(sessionId, (current) => decideArchive(current, key, value));
    },
    [update, sessionId, key],
  );
  const carry = useCallback(
    (visit: string) => {
      update(sessionId, (current) => carryArchiveView(current, key, visit));
    },
    [update, sessionId, key],
  );
  return { open: session.open.has(key), toggle, decide, carry };
}
