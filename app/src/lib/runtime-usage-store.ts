import type { RuntimeUsageByAdapter } from "@/server/db/json-types";

/** Seeds and pushed reports share one per-adapter timestamp high-water. */
export function mergeRuntimeUsage(
  current: RuntimeUsageByAdapter | null | undefined,
  incoming: RuntimeUsageByAdapter | null | undefined,
): RuntimeUsageByAdapter | undefined {
  let merged = current ?? undefined;
  for (const adapter of ["claude", "codex"] as const) {
    const next = incoming?.[adapter];
    const previous = merged?.[adapter];
    if (next && (!previous || Date.parse(next.capturedAt) > Date.parse(previous.capturedAt))) {
      merged = { ...merged, [adapter]: next };
    }
  }
  return merged;
}

export class RuntimeUsageStore {
  private snapshots = new Map<string, RuntimeUsageByAdapter>();
  private listeners = new Map<string, Set<() => void>>();

  get(runtimeId: string): RuntimeUsageByAdapter | undefined {
    return this.snapshots.get(runtimeId);
  }

  apply(runtimeId: string, incoming: RuntimeUsageByAdapter | null | undefined): void {
    const current = this.get(runtimeId);
    const next = mergeRuntimeUsage(current, incoming);
    if (next === current || next === undefined) return;
    this.snapshots.set(runtimeId, next);
    for (const listener of this.listeners.get(runtimeId) ?? []) listener();
  }

  subscribe(runtimeId: string, listener: () => void): () => void {
    let listeners = this.listeners.get(runtimeId);
    if (!listeners) {
      listeners = new Set();
      this.listeners.set(runtimeId, listeners);
    }
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.listeners.delete(runtimeId);
    };
  }
}
