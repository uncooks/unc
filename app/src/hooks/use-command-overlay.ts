"use client";

import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { CommandOverlayEntry, CommandSurface } from "@/lib/command-contract";
import { commandOverlay, type CommandOverlayStore } from "@/lib/command-overlay";
import {
  mountCommandReconciliation,
  type CommandReconciliation,
} from "@/lib/command-reconciliation";

const EMPTY: readonly CommandOverlayEntry[] = [];
const serverSnapshot = () => EMPTY;

/**
 * The task's start commands whose outcome is unknown: an attempt went out and
 * no answer settled it, so the outbox retries it and holds every later command
 * in the task's queue behind it. A first attempt still in flight is not one.
 */
export function unknownStartCommandIds(
  entries: readonly CommandOverlayEntry[],
  taskId: string,
): string[] {
  return entries
    .filter(
      (entry) =>
        entry.ownerRef === `start:${taskId}` &&
        entry.hadUnknownAttempt === true &&
        entry.state !== "accepted",
    )
    .map((entry) => entry.commandId);
}

export function useCommandOverlay(
  surface: CommandSurface,
  ownerRef: string,
  reconciliation?: CommandReconciliation,
  store: CommandOverlayStore = commandOverlay,
): readonly CommandOverlayEntry[] {
  const entries = useSyncExternalStore(store.subscribe, store.getSnapshot, serverSnapshot);
  useEffect(() => {
    if (!reconciliation) return;
    return mountCommandReconciliation(ownerRef, reconciliation, store);
  }, [ownerRef, reconciliation, store]);
  return useMemo(
    () => entries.filter((entry) => entry.surface === surface && entry.ownerRef === ownerRef),
    [entries, surface, ownerRef],
  );
}

export function useChatCommandOverlay(ownerRef: string, reconciliation?: CommandReconciliation) {
  return useCommandOverlay("chat", ownerRef, reconciliation);
}
export function useQuestionCommandOverlay(
  ownerRef: string,
  reconciliation?: CommandReconciliation,
) {
  return useCommandOverlay("question", ownerRef, reconciliation);
}
export function usePlanCommandOverlay(ownerRef: string, reconciliation?: CommandReconciliation) {
  return useCommandOverlay("plan", ownerRef, reconciliation);
}
export function useResultCommandOverlay(ownerRef: string, reconciliation?: CommandReconciliation) {
  return useCommandOverlay("result", ownerRef, reconciliation);
}
export function useAgentCommandOverlay(ownerRef: string, reconciliation?: CommandReconciliation) {
  return useCommandOverlay("agent", ownerRef, reconciliation);
}

/** Keeps decisions visible when a frame removes their owner before the RPC outcome. */
export function useTaskCommandOverlay(
  surface: CommandSurface,
  taskId: string,
  reconciliation: CommandReconciliation,
  renderedOwnerRef?: string,
) {
  const entries = useSyncExternalStore(
    commandOverlay.subscribe,
    commandOverlay.getSnapshot,
    serverSnapshot,
  );
  const pending = useMemo(
    () => entries.filter((entry) => entry.surface === surface && entry.taskId === taskId),
    [entries, surface, taskId],
  );
  const fallbackOwners = [
    ...new Set(
      pending.filter((entry) => entry.ownerRef !== renderedOwnerRef).map((entry) => entry.ownerRef),
    ),
  ]
    .sort()
    .join("\0");
  useEffect(() => {
    if (!fallbackOwners) return;
    const cleanups = fallbackOwners
      .split("\0")
      .map((owner) => mountCommandReconciliation(owner, reconciliation));
    return () => {
      for (const cleanup of cleanups) cleanup();
    };
  }, [fallbackOwners, reconciliation]);
  return pending;
}
