import { onlineManager } from "@tanstack/react-query";
import { onClientCacheReset } from "@/lib/client-cache/generation";

export type RealtimeConnectionState = "open" | "reconnecting" | "recovering" | "idle";

export interface SyncSnapshot {
  status: "live" | "updating" | "disconnected";
  reason: "offline" | "reconnecting" | "recovering" | "syncing" | null;
}

export interface SyncSource {
  report(state: RealtimeConnectionState): void;
  track<T>(promise: Promise<T>): Promise<T>;
  dispose(): void;
}

interface SourceState {
  state: RealtimeConnectionState;
  pending: number;
}

const live: SyncSnapshot = { status: "live", reason: null };
const offline: SyncSnapshot = { status: "disconnected", reason: "offline" };
const reconnecting: SyncSnapshot = { status: "disconnected", reason: "reconnecting" };
const recovering: SyncSnapshot = { status: "updating", reason: "recovering" };
const syncing: SyncSnapshot = { status: "updating", reason: "syncing" };
const sources = new Map<symbol, SourceState>();
const listeners = new Set<() => void>();
let unsubscribeOnline: (() => void) | undefined;

export function getSyncStatus(): SyncSnapshot {
  if (!onlineManager.isOnline()) return offline;
  let result = live;
  for (const source of sources.values()) {
    if (source.state === "reconnecting") return reconnecting;
    if (source.state === "recovering") result = recovering;
    else if (source.pending > 0 && result === live) result = syncing;
  }
  return result;
}

export const getServerSyncStatus = (): SyncSnapshot => live;

function publish() {
  for (const listener of listeners) listener();
}

export function subscribeSyncStatus(listener: () => void): () => void {
  listeners.add(listener);
  unsubscribeOnline ??= onlineManager.subscribe(publish);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      unsubscribeOnline?.();
      unsubscribeOnline = undefined;
    }
  };
}

export function registerSyncSource(name: string): SyncSource {
  const key = Symbol(name);
  const source: SourceState = { state: "idle", pending: 0 };
  sources.set(key, source);
  return {
    report(state) {
      if (!sources.has(key) || source.state === state) return;
      source.state = state;
      publish();
    },
    track<T>(promise: Promise<T>): Promise<T> {
      if (!sources.has(key)) return promise;
      source.pending += 1;
      publish();
      const settled = () => {
        if (!sources.has(key)) return;
        source.pending -= 1;
        publish();
      };
      // Observe without changing the caller's result or creating a rejected
      // `finally` promise when the caller handles failure separately.
      void promise.then(settled, settled);
      return promise;
    },
    dispose() {
      if (sources.delete(key)) publish();
    },
  };
}

onClientCacheReset(() => {
  sources.clear();
  publish();
});
