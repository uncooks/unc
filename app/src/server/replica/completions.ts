import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { assertRuntimeIoOutsideTransaction } from "@/server/db/transaction-scope";
import { replicaTransport } from "./index";
import { ReplicaUnavailableError, type ReplicaTransport } from "./transport";

export const COMPLETION_RETENTION_MS = 10 * 60_000;
export const COMPLETION_CAPACITY = 1024;
const MAX_RECORD_BYTES = 16 * 1024;
const ownerSchema = z.object({
  taskId: z.string(),
  agentId: z.number(),
  runtimeId: z.string(),
  executionGeneration: z.number(),
  spawnIncarnationId: z.string(),
  projectId: z.string().optional(),
});
export type CompletionOwner = z.infer<typeof ownerSchema>;
const metadataSchema = z.object({
  commandId: z.string(),
  path: z.string(),
  baseRef: z.string().nullable(),
  rationale: z.string(),
});
export type WireframeMetadata = z.infer<typeof metadataSchema>;
const outcomeSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("pending") }),
  z.object({ state: z.literal("succeeded"), value: z.string() }),
  z.object({ state: z.literal("failed"), errorType: z.string(), error: z.string() }),
]);
export type CompletionOutcome = Exclude<z.infer<typeof outcomeSchema>, { state: "pending" }>;
const recordSchema = z.object({
  kind: z.enum(["dev-server", "wireframe"]),
  id: z.string(),
  owner: ownerSchema,
  metadata: metadataSchema.nullable(),
  fingerprint: z.string(),
  expiresAt: z.number(),
  outcome: outcomeSchema,
});
export type CompletionRecord = z.infer<typeof recordSchema>;
type Kind = CompletionRecord["kind"];
export class CompletionConflictError extends Error {
  override name = "CompletionConflictError";
}
const digest = (value: readonly (string | number | WireframeMetadata | null | undefined)[]) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
export function sameCompletionOwner(a: CompletionOwner, b: CompletionOwner): boolean {
  return (
    a.taskId === b.taskId &&
    a.agentId === b.agentId &&
    a.runtimeId === b.runtimeId &&
    a.executionGeneration === b.executionGeneration &&
    a.spawnIncarnationId === b.spawnIncarnationId &&
    a.projectId === b.projectId
  );
}
function key(kind: Kind, id: string): string {
  return `completion:${kind}:${kind === "wireframe" ? id.split(":")[0] : id}`;
}

/** Bounded request metadata and results. Committed wireframes live in PostgreSQL. */
export function createCompletionStore(transport: ReplicaTransport) {
  const local = new Map<string, string>();
  function check() {
    assertRuntimeIoOutsideTransaction("runtime completion store");
    if (transport.enabled && !transport.isReady) throw new ReplicaUnavailableError();
  }
  async function now() {
    check();
    return transport.io ? transport.io.time() : Date.now();
  }
  async function raw(k: string): Promise<string | null> {
    check();
    return transport.io ? transport.io.read(k) : (local.get(k) ?? null);
  }
  function encode(record: CompletionRecord): string {
    const value = JSON.stringify(record);
    if (Buffer.byteLength(value) > MAX_RECORD_BYTES)
      throw new Error("Completion record exceeds 16 KiB");
    return value;
  }
  return {
    async reserve(
      kind: Kind,
      id: string,
      owner: CompletionOwner,
      metadata: WireframeMetadata | null = null,
    ): Promise<CompletionRecord & { created: boolean }> {
      const lookup =
        kind === "wireframe" ? digest([owner.projectId, owner.agentId, metadata?.commandId]) : id;
      const k = key(kind, lookup);
      const fingerprint = digest([
        owner.taskId,
        owner.projectId,
        owner.agentId,
        owner.runtimeId,
        owner.executionGeneration,
        owner.spawnIncarnationId,
        metadata,
      ]);
      const time = await now();
      const record: CompletionRecord = {
        kind,
        id: kind === "wireframe" ? `${lookup}:${randomUUID()}` : id,
        owner,
        metadata,
        fingerprint,
        expiresAt: time + COMPLETION_RETENTION_MS,
        outcome: { state: "pending" },
      };
      const value = encode(record);
      if (transport.io) {
        const result = await transport.io.registerCompletion(
          k,
          transport.id,
          value,
          record.expiresAt,
          COMPLETION_CAPACITY,
        );
        if (result === "full") throw new Error("Completion capacity exceeded");
        if (result === "expired") throw new ReplicaUnavailableError();
        if (result === "registered") return { ...record, created: true };
      } else {
        for (const [entryKey, entry] of local) {
          if (recordSchema.parse(JSON.parse(entry)).expiresAt <= time) local.delete(entryKey);
        }
        if (!local.has(k)) {
          if (local.size >= COMPLETION_CAPACITY) throw new Error("Completion capacity exceeded");
          local.set(k, value);
          return { ...record, created: true };
        }
      }
      const existing = await raw(k);
      if (!existing) throw new ReplicaUnavailableError();
      const found = recordSchema.parse(JSON.parse(existing));
      if (found.fingerprint !== fingerprint)
        throw new CompletionConflictError(
          "Invocation reused with different input or execution ownership",
        );
      return { ...found, created: false };
    },
    async read(kind: Kind, id: string): Promise<CompletionRecord | null> {
      const value = await raw(key(kind, id));
      if (!value) return null;
      const record = recordSchema.parse(JSON.parse(value));
      if (record.id !== id || record.kind !== kind || record.expiresAt <= (await now()))
        return null;
      return record;
    },
    /** Only the dispatching caller with proof of no send may release its pending attempt. */
    async releaseUndispatched(kind: Kind, id: string): Promise<void> {
      const k = key(kind, id);
      const expected = await raw(k);
      if (!expected) return;
      const record = recordSchema.parse(JSON.parse(expected));
      if (record.id !== id || record.kind !== kind || record.outcome.state !== "pending") return;
      if (transport.io) await transport.io.compare(k, expected, null, 1);
      else if (local.get(k) === expected) local.delete(k);
    },
    async finish(record: CompletionRecord, outcome: CompletionOutcome): Promise<void> {
      const k = key(record.kind, record.id);
      const time = await now();
      if (record.expiresAt <= time) return;
      const expected = await raw(k);
      if (!expected) return;
      const current = recordSchema.parse(JSON.parse(expected));
      if (
        current.id !== record.id ||
        current.fingerprint !== record.fingerprint ||
        current.outcome.state !== "pending"
      )
        return;
      let value: string;
      const next = { ...current, outcome };
      if (Buffer.byteLength(JSON.stringify(next)) > MAX_RECORD_BYTES) {
        value = encode({
          ...current,
          outcome: {
            state: "failed",
            errorType: "payload",
            error: "Runtime completion result exceeds the record limit",
          },
        });
      } else value = encode(next);
      if (transport.io) {
        await transport.io.compare(
          k,
          expected,
          value,
          Math.max(1, record.expiresAt - time),
          record.expiresAt,
        );
      } else if (local.get(k) === expected) local.set(k, value);
    },
    now,
  };
}
export type CompletionStore = ReturnType<typeof createCompletionStore>;
const global = globalThis as { __runtimeCompletions?: CompletionStore };
let testStore: CompletionStore | undefined;
export function completionStore(): CompletionStore {
  if (process.env.VITEST === "true")
    return (testStore ??= createCompletionStore(replicaTransport()));
  return (global.__runtimeCompletions ??= createCompletionStore(replicaTransport()));
}
export function setCompletionStoreForTests(store: CompletionStore | undefined): void {
  if (process.env.VITEST !== "true") throw new Error("test-only completion store override");
  testStore = store;
}
