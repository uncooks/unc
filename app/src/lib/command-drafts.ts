import type { JsonObject, JsonValue } from "@/lib/json-value";
import { mergeRestoredDraft } from "@/lib/composer-draft";

const EMPTY: JsonObject = {};

/** Source drafts and per-command snapshots have separate lifetimes. */
export class CommandDraftStore {
  private owners = new Map<string, JsonObject>();
  private snapshots = new Map<string, JsonObject>();
  private listeners = new Set<() => void>();
  private hosts = new Map<string, Set<() => void>>();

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
  capture(owner: string, commandId: string, extra: JsonObject = {}): JsonObject {
    const snapshot = structuredClone({ ownerRef: owner, values: { ...this.get(owner), ...extra } });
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
    const current = this.get(captured.ownerRef);
    const values = captured.values;
    const remaining = Object.fromEntries(
      Object.entries(current).filter(
        ([field, value]) => JSON.stringify(values[field]) !== JSON.stringify(value),
      ),
    );
    this.owners.set(captured.ownerRef, remaining);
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
    const current = this.get(snapshot.ownerRef);
    const restored = { ...snapshot.values, ...current };
    for (const [field, value] of Object.entries(snapshot.values)) {
      if (typeof value === "string" && typeof current[field] === "string")
        restored[field] = mergeRestoredDraft(value, current[field]);
      else if (current[field] === undefined) restored[field] = value;
    }
    this.owners.set(snapshot.ownerRef, restored);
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
    this.owners.clear();
    this.snapshots.clear();
    this.publish();
  }
  private publish(): void {
    for (const listener of this.listeners) listener();
  }
}
