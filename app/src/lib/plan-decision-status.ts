import { ASYNC_ERROR_MS, ASYNC_SAVED_MS } from "@/lib/async-feedback-timing";
import { onClientCacheReset } from "@/lib/client-cache/generation";
import type { CommandRow } from "@/lib/command-contract";
import type { CommandOverlayStore } from "@/lib/command-overlay";
import { isJsonObject } from "@/lib/json-value";

interface PlanDecisionIdentity {
  commandId: string;
  taskId: string;
  planId: string;
  revision: number | null;
  kind: "approvePlan" | "rejectPlan";
}

interface PlanDecisionOutcome extends PlanDecisionIdentity {
  outcome: "accepted" | "failed";
}

const EMPTY: ReadonlyMap<string, PlanDecisionOutcome> = new Map();

export function planDecisionIdentity(entry: CommandRow): PlanDecisionIdentity | undefined {
  if (
    entry.surface !== "plan" ||
    !entry.taskId ||
    (entry.kind !== "approvePlan" && entry.kind !== "rejectPlan")
  )
    return;
  const values = entry.draft?.values;
  const revision =
    values !== undefined && isJsonObject(values) && typeof values.planRevision === "number"
      ? values.planRevision
      : null;
  return {
    commandId: entry.commandId,
    taskId: entry.taskId,
    planId: entry.ownerRef,
    revision,
    kind: entry.kind,
  };
}

export function pendingPlanDecision(
  entries: readonly CommandRow[],
  taskId: string | undefined,
  plan?: { id: string; revision?: number },
): PlanDecisionIdentity | undefined {
  for (const entry of entries) {
    if (entry.taskId !== taskId || entry.state === "refused") continue;
    const identity = planDecisionIdentity(entry);
    if (
      identity &&
      (!plan || (identity.planId === plan.id && identity.revision === (plan.revision ?? null)))
    )
      return identity;
  }
  return undefined;
}

/** Terminal feedback only. Pending always comes from the live command overlay. */
export class PlanDecisionStatusStore {
  private snapshot = EMPTY;
  private readonly listeners = new Set<() => void>();

  getSnapshot = () => this.snapshot;
  getServerSnapshot = () => EMPTY;
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  observe(
    overlay: CommandOverlayStore,
    onRefused: (listener: (row: CommandRow, error: string) => void) => () => void,
    onFailureFallback?: () => void,
  ): () => void {
    const observed = new Map<string, PlanDecisionIdentity>();
    const signals = new Map<string, PlanDecisionOutcome["outcome"]>();
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    let epoch = 0;
    const reset = () => {
      epoch += 1;
      observed.clear();
      signals.clear();
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      if (this.snapshot.size > 0) this.publish(EMPTY);
    };
    const signal = (entry: CommandRow, outcome: PlanDecisionOutcome["outcome"]) => {
      if (observed.has(entry.commandId)) signals.set(entry.commandId, outcome);
    };
    const record = (identity: PlanDecisionIdentity, outcome: PlanDecisionOutcome["outcome"]) => {
      const id = identity.commandId;
      clearTimeout(timers.get(id));
      this.publish(new Map(this.snapshot).set(id, { ...identity, outcome }));
      timers.set(
        id,
        setTimeout(
          () => {
            timers.delete(id);
            const next = new Map(this.snapshot);
            next.delete(id);
            this.publish(next);
          },
          outcome === "accepted" ? ASYNC_SAVED_MS : ASYNC_ERROR_MS,
        ),
      );
      if (outcome === "failed") onFailureFallback?.();
    };
    const reconcile = () => {
      for (const entry of overlay.getSnapshot()) {
        if (entry.state === "refused") continue;
        const identity = planDecisionIdentity(entry);
        if (identity) observed.set(entry.commandId, identity);
      }
      for (const [id, identity] of observed) {
        if (overlay.get(id)) continue;
        const generation = epoch;
        // finish publishes the removal, then delivers its authoritative signal
        // in the same stack. Storage/restore removals may send no signal.
        queueMicrotask(() => {
          if (generation !== epoch || !observed.has(id) || overlay.get(id)) return;
          observed.delete(id);
          const outcome = signals.get(id);
          signals.delete(id);
          if (outcome) record(identity, outcome);
        });
      }
    };
    const stopRefused = onRefused((entry) => {
      signal(entry, "failed");
    });
    const stopSettled = overlay.onSettled((entry, failure) => {
      signal(entry, failure ? "failed" : "accepted");
    });
    const stopOverlay = overlay.subscribe(reconcile);
    const stopReset = onClientCacheReset(reset);
    reconcile();
    return () => {
      stopRefused();
      stopSettled();
      stopOverlay();
      stopReset();
      reset();
    };
  }

  private publish(snapshot: ReadonlyMap<string, PlanDecisionOutcome>): void {
    this.snapshot = snapshot;
    for (const listener of this.listeners) listener();
  }
}

export const planDecisionStatus = new PlanDecisionStatusStore();
