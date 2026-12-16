import type { JsonObject, JsonValue } from "@/lib/json-value";
import { TrayNoteRuntime } from "@/lib/tray-note-runtime";
import { PlanApprovalController } from "@/lib/plan-approval-controller";
import { mergeRestoredDraft } from "@/lib/composer-draft";

const EMPTY: JsonObject = {};

/** Source drafts and per-command snapshots have separate lifetimes. */
export class CommandDraftStore {
  private owners = new Map<string, JsonObject>();
  private snapshots = new Map<string, JsonObject>();
  private listeners = new Set<() => void>();
  private hosts = new Map<string, Set<() => void>>();

  private plans = new Map<string, PlanApprovalController>();

  planApproval(planId: string): PlanApprovalController {
    const saved = this.plans.get(planId);
    if (saved) return saved;
    const controller = new PlanApprovalController(this, planId);
    this.plans.set(planId, controller);
    return controller;
  }

  settlePlanApproval(planId: string, commandId: string): void {
    this.plans.get(planId)?.settle(commandId);
  }

  readonly trayNotes = new TrayNoteRuntime(
    (owner, field) => {
      const text = this.get(owner)[field];
      return typeof text === "string" ? text : "";
    },
    (owner, field, text) => {
      this.set(owner, field, text);
    },
    () => {
      this.publish();
    },
  );

  discard(owner: string): void {
    this.trayNotes.discard(owner);
    this.owners.delete(owner);
    this.publish();
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  get(owner: string): JsonObject {
    return this.owners.get(owner) ?? EMPTY;
  }
  set(owner: string, field: string, value: JsonValue): void {
    this.owners.set(owner, { ...this.get(owner), [field]: value });
    this.publish();
  }
  capture(
    owner: string,
    commandId: string,
    extra: JsonObject = {},
    fields?: readonly string[],
  ): JsonObject {
    const current = this.get(owner);
    const source =
      fields === undefined
        ? current
        : Object.fromEntries(Object.entries(current).filter(([field]) => fields.includes(field)));
    const snapshot = structuredClone({ ownerRef: owner, values: { ...source, ...extra } });
    this.snapshots.set(commandId, snapshot);
    return snapshot;
  }
  forget(commandId: string): void {
    this.snapshots.delete(commandId);
  }
  settle(commandId: string, snapshot?: JsonObject): void {
    const captured = snapshot ?? this.snapshots.get(commandId);
    this.snapshots.delete(commandId);
    if (
      !captured ||
      typeof captured.ownerRef !== "string" ||
      !captured.values ||
      typeof captured.values !== "object" ||
      Array.isArray(captured.values)
    )
      return;
    const owner = captured.ownerRef;
    const values = captured.values;
    for (const field of Object.keys(values)) this.trayNotes.flush(owner, field);
    const current = this.get(owner);
    const remaining = Object.fromEntries(
      Object.entries(current).filter(
        ([field, value]) => JSON.stringify(values[field]) !== JSON.stringify(value),
      ),
    );
    this.owners.set(owner, remaining);
    for (const field of Object.keys(current))
      if (!(field in remaining)) this.trayNotes.sync(owner, field);
    this.publish();
  }
  restore(snapshot?: JsonObject): void {
    if (
      !snapshot ||
      typeof snapshot.ownerRef !== "string" ||
      !snapshot.values ||
      typeof snapshot.values !== "object" ||
      Array.isArray(snapshot.values)
    )
      return;
    const owner = snapshot.ownerRef;
    for (const field of Object.keys(snapshot.values)) this.trayNotes.flush(owner, field);
    const current = this.get(owner);
    const restored = { ...snapshot.values, ...current };
    for (const [field, value] of Object.entries(snapshot.values)) {
      if (typeof value === "string" && typeof current[field] === "string")
        restored[field] = mergeRestoredDraft(value, current[field]);
      else if (current[field] === undefined) restored[field] = value;
    }
    this.owners.set(owner, restored);
    for (const field of Object.keys(snapshot.values))
      if (restored[field] !== current[field]) this.trayNotes.sync(owner, field);
    this.publish();
    // Drawer-origin commands reopen their drawer through the provider.
    if (snapshot.reopen === undefined)
      for (const host of this.hosts.get(snapshot.ownerRef) ?? []) host();
  }
  mountHost(owner: string, reopen: () => void): () => void {
    const hosts = this.hosts.get(owner) ?? new Set<() => void>();
    hosts.add(reopen);
    this.hosts.set(owner, hosts);
    return () => {
      hosts.delete(reopen);
      if (hosts.size === 0) this.hosts.delete(owner);
    };
  }
  reset(): void {
    this.trayNotes.reset();
    this.owners.clear();
    this.snapshots.clear();
    this.plans.clear();
    this.publish();
  }
  publish(): void {
    for (const listener of this.listeners) listener();
  }
}
