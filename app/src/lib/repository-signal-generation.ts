"use client";

import { useSyncExternalStore } from "react";

/**
 * Counts repository-relevant signals as they arrive, before the realtime
 * batch refetches anything. A project change (remotes, defaults, integration
 * coverage) or a membership change can revoke what a cached repository setup,
 * branch check or file tree says, so a reader compares the generation it was
 * confirmed under with the current one and treats an older answer as
 * unconfirmed until it is read again.
 */
const perProject = new Map<string, number>();
let everyProject = 0;
const listeners = new Set<() => void>();

/** Record a signal for one project, or for every project when none is named. */
export function bumpRepositorySignal(projectId?: string): void {
  if (projectId === undefined) everyProject += 1;
  else perProject.set(projectId, (perProject.get(projectId) ?? 0) + 1);
  for (const listener of listeners) listener();
}

/** Monotonic per project: it grows with either kind of signal. */
export function readRepositorySignal(projectId: string): number {
  return everyProject + (perProject.get(projectId) ?? 0);
}

/** Listen to every signal, for any project, as it is recorded. */
export function subscribeRepositorySignal(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useRepositorySignal(projectId: string): number {
  return useSyncExternalStore(
    subscribeRepositorySignal,
    () => readRepositorySignal(projectId),
    () => 0,
  );
}
