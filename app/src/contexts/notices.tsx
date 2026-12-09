"use client";

import { createContext, useCallback, useContext, useMemo, useRef, useState } from "react";
import type { Notice } from "@/lib/notices";

/**
 * The viewer's current global notices, as last pushed over `/ws/user`.
 *
 * Everything in here is meant to be SHOWN: the server resolves mutes and sends
 * only visible notices, so this store holds no visibility logic and there is no
 * predicate to keep in sync with the server's.
 *
 * Value and setter are two separate contexts on purpose. `UserUiEventsProvider`
 * consumes the setter to route incoming frames; if it consumed a single context
 * carrying both, every notice frame would re-render it and its entire subtree —
 * which is the whole app.
 */

const NoticesValueContext = createContext<readonly Notice[]>([]);
const NoticesSetterContext = createContext<((frame: NoticesFrame) => void) | null>(null);

export interface NoticesFrame {
  accountId: string;
  issuedAt: Date;
  notices: Notice[];
}

export function useNotices(): readonly Notice[] {
  return useContext(NoticesValueContext);
}

/**
 * The frame sink for `/ws/user`. Returns null outside the provider so a socket
 * running on a route without the notice shell is a no-op rather than a throw.
 */
export function useNoticesSink(): ((frame: NoticesFrame) => void) | null {
  return useContext(NoticesSetterContext);
}

export function NoticesProvider({
  initialNotices,
  accountId,
  children,
}: {
  initialNotices: readonly Notice[];
  /** The viewer's active org. Frames for any other account are ignored. */
  accountId: string | null;
  children: React.ReactNode;
}) {
  // Seeded from SSR and thereafter owned by the socket. `(app)/layout.tsx` is
  // `force-dynamic`, so a client navigation re-renders it and hands down a fresh
  // `initialNotices` that this deliberately ignores — the socket is
  // authoritative, and syncing the prop back in would fight it.
  const [notices, setNotices] = useState<readonly Notice[]>(initialNotices);
  const lastIssuedAtRef = useRef<number>(0);

  const apply = useCallback(
    (frame: NoticesFrame) => {
      // A socket is registered under EVERY org its user belongs to, so a push
      // for another account legitimately arrives here. Dropping it matters:
      // frames replace wholesale, so applying one would blank the bar for the
      // org actually on screen. This is a display filter, not authorization —
      // the viewer is a member of that account either way.
      if (accountId === null || frame.accountId !== accountId) return;
      // Two pushes racing (a dismissal and someone else's edit) must not let the
      // loser resurrect a notice the winner cleared.
      const stamp = frame.issuedAt.getTime();
      if (stamp < lastIssuedAtRef.current) return;
      lastIssuedAtRef.current = stamp;
      setNotices(frame.notices);
    },
    [accountId],
  );

  // The setter identity is stable across notice changes, so consumers that only
  // push frames never re-render when the value moves.
  const setter = useMemo(() => apply, [apply]);

  return (
    <NoticesSetterContext.Provider value={setter}>
      <NoticesValueContext.Provider value={notices}>{children}</NoticesValueContext.Provider>
    </NoticesSetterContext.Provider>
  );
}
