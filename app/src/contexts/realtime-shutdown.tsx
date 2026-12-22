"use client";

import { useEffect, useSyncExternalStore, type ReactNode } from "react";
import { reopenHistoricalBranchOpens } from "@/lib/historical-branch-open";

/**
 * A one-way latch that stops all realtime ingest before a sign-out purge.
 *
 * `handleSignOut` clears the react-query cache and then awaits the IndexedDB
 * clear. Anything still arriving inside that window writes the outgoing user's
 * data back in behind the purge: `/ws/user` via `setQueriesData`, and `/ws/ui`
 * via `appendTaskEvents`, which lands in the same Dexie tables
 * `clearAllClientCache` just emptied. Either one defeats
 * `e2e/auth-transition-cache-clear.spec.ts`. Unmounting the providers on
 * navigation is too late — the purge runs first.
 *
 * Module-level rather than context state, because the guards that matter are
 * not all in React: the journal write in `use-task-ui-events` needs a plain
 * synchronous read, not a hook.
 */
let shutdown = false;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

/** Latch realtime off. Call BEFORE tearing down any signed-in cache. */
export function shutdownRealtime(): void {
  if (shutdown) return;
  shutdown = true;
  emit();
}

/** Plain read, for write guards outside React. */
export function isRealtimeShutdown(): boolean {
  return shutdown;
}

function subscribe(onChange: () => void): () => void {
  listeners.add(onChange);
  return () => listeners.delete(onChange);
}

const getSnapshot = () => shutdown;
// Always false on the server: the latch is a client-session concern, and a
// `true` server snapshot would render a signed-out shell for a signed-in user.
const getServerSnapshot = () => false;

/** True once `shutdownRealtime` has been called in this page session. */
export function useRealtimeShutdown(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}

/**
 * Clears the latch on mount. Mounted by the `(app)` layout, which is behind the
 * session redirect — so mounting means a signed-in viewer, and any latch left
 * by a previous sign-out in this same page session is stale.
 */
export function RealtimeShutdownProvider({ children }: { children: ReactNode }) {
  useEffect(() => {
    // Same reasoning for historical branch opens, latched by sign-out or auth loss.
    reopenHistoricalBranchOpens();
    if (!shutdown) return;
    shutdown = false;
    emit();
  }, []);
  return <>{children}</>;
}
