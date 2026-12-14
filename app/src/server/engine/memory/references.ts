import { allocateMemorySeq } from "./seq";
import { and, eq, inArray } from "drizzle-orm";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import { memories, memoryConnections, memoryKinds } from "@/server/db/schema";
import { maskCode } from "@/server/engine/memory/mask-code";

export interface ParsedReference {
  /** Character offset in the raw content. */
  position: number;
  /** A Markdown link's text; null for a bare memory ref. */
  label: string | null;
  /** Target memory's per-project seq number. */
  toSeq: number;
}

type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];

export const MEMORY_REFERENCE_SOURCE_CHANGED_ERROR =
  "Memory changed while this update was being prepared. Read the memory again and retry.";

/** The admitted source no longer exists under the identity the caller resolved. */
export class MemoryReferenceSourceNotFoundError extends Error {
  constructor() {
    super("memory reference source not found");
    this.name = "MemoryReferenceSourceNotFoundError";
  }
}

/** The source still exists, but no longer matches the snapshot used for the write. */
export class MemoryReferenceSourceChangedError extends Error {
  constructor() {
    super(MEMORY_REFERENCE_SOURCE_CHANGED_ERROR);
    this.name = "MemoryReferenceSourceChangedError";
  }
}

export function parseReferences(content: string): ParsedReference[] {
  const masked = maskCode(content);
  const results: ParsedReference[] = [];
  const consumed = Array.from(masked);

  const labeledPattern = /\[([^\]]+)\]\(memory:\/\/(\d+)\)/g;
  for (
    let match = labeledPattern.exec(masked);
    match !== null;
    match = labeledPattern.exec(masked)
  ) {
    const label = match[1] ?? "";
    const seq = Number(match[2]);
    results.push({ position: match.index, label, toSeq: seq });
    const end = match.index + match[0].length;
    for (let i = match.index; i < end; i++) consumed[i] = " ";
  }

  const bareSource = consumed.join("");
  const barePattern = /(?<![\w/])memory:\/\/(\d+)/g;
  for (
    let match = barePattern.exec(bareSource);
    match !== null;
    match = barePattern.exec(bareSource)
  ) {
    const seq = Number(match[1]);
    results.push({ position: match.index, label: null, toSeq: seq });
  }

  results.sort((a, b) => a.position - b.position);
  return results;
}

export interface SyncConnectionsResult {
  count: number;
  missing: number[];
}

export interface MemoryReferenceSourceSnapshot {
  id: string;
  projectId: string;
  seq: number;
  visibility: number;
  readOnly: boolean;
  migratedToRuleAt: Date | null;
  kindId: string;
  kindName: string;
  description: string;
  content: string;
  updatedAt: Date;
}

interface ExistingMemoryReferenceSource {
  kind: "existing";
  expected: MemoryReferenceSourceSnapshot;
  /** Re-run caller-specific access checks against the row held FOR UPDATE. */
  authorizeLocked: (source: MemoryReferenceSourceSnapshot) => void | Promise<void>;
}

/**
 * A new source either carries its seq or asks for `"next"`: a seq reserved from the leaf counter after source and target locks.
 */
export interface MemoryReferenceWrite {
  fromMemoryId: string;
  projectId: string;
  content: string;
  source: ExistingMemoryReferenceSource | { kind: "new"; seq: number | "next" };
}

/** Seqs allocated for `"next"` sources, keyed by `fromMemoryId`. */
export type AllocatedMemorySeqs = ReadonlyMap<string, number>;

export interface MemoryReferenceWriteOptions {
  /** Lock and validate existing sources without rewriting their outgoing edges. */
  skipConnectionSync?: boolean;
  /**
   * Lock and validate the project before any memory rows.
   */
  lockProjectScope?: () => Promise<void>;
}

type ResolvedTarget = Pick<typeof memories.$inferSelect, "id" | "projectId" | "seq">;

const seqKey = (projectId: string, seq: number): string => `${projectId}\0${String(seq)}`;

interface MemoryReferenceDiscovery {
  parsed: ParsedReference[][];
  discoveredTargets: Map<string, ResolvedTarget>;
  existingSourceIds: string[];
}

async function discoverMemoryReferenceWrites(
  tx: Tx | AppDb,
  writes: readonly MemoryReferenceWrite[],
): Promise<MemoryReferenceDiscovery> {
  const parsed = writes.map((write) => parseReferences(write.content));
  const newTargets = new Map<string, ResolvedTarget>();
  for (const write of writes) {
    if (write.source.kind !== "new" || write.source.seq === "next") continue;
    const key = seqKey(write.projectId, write.source.seq);
    if (newTargets.has(key)) throw new Error("new memory reference seqs must be unique");
    newTargets.set(key, {
      id: write.fromMemoryId,
      projectId: write.projectId,
      seq: write.source.seq,
    });
  }

  const targetKeys = new Set<string>();
  for (const [index, write] of writes.entries()) {
    for (const ref of parsed[index] ?? []) targetKeys.add(seqKey(write.projectId, ref.toSeq));
  }

  const discoveredTargets = new Map<string, ResolvedTarget>(newTargets);
  const projectIds = [...new Set(writes.map((write) => write.projectId))];
  for (const projectId of projectIds) {
    const seqs = [...targetKeys]
      .filter((key) => key.startsWith(`${projectId}\0`) && !newTargets.has(key))
      .map((key) => Number(key.slice(projectId.length + 1)));
    if (seqs.length === 0) continue;
    const rows = await tx
      .select({
        id: memories.id,
        projectId: memories.projectId,
        seq: memories.seq,
      })
      .from(memories)
      .where(and(eq(memories.projectId, projectId), inArray(memories.seq, seqs)));
    for (const row of rows) discoveredTargets.set(seqKey(projectId, row.seq), row);
  }

  const existingSourceIds = writes.flatMap((write) =>
    write.source.kind === "existing" ? [write.fromMemoryId] : [],
  );
  return { parsed, discoveredTargets, existingSourceIds };
}

function sameDate(left: Date | null, right: Date | null): boolean {
  return left === null || right === null ? left === right : left.getTime() === right.getTime();
}

function sourceMatchesSnapshot(
  source: MemoryReferenceSourceSnapshot,
  expected: MemoryReferenceSourceSnapshot,
): boolean {
  return (
    source.id === expected.id &&
    source.projectId === expected.projectId &&
    source.seq === expected.seq &&
    source.visibility === expected.visibility &&
    source.readOnly === expected.readOnly &&
    sameDate(source.migratedToRuleAt, expected.migratedToRuleAt) &&
    source.kindId === expected.kindId &&
    source.kindName === expected.kindName &&
    source.description === expected.description &&
    source.content === expected.content &&
    sameDate(source.updatedAt, expected.updatedAt)
  );
}

/** Lock the project, sorted source/target rows, then leaf counters before synchronizing edges. */
export async function writeAndSyncConnections(
  tx: Tx,
  writes: readonly MemoryReferenceWrite[],
  writeSources: (allocatedSeqs: AllocatedMemorySeqs) => Promise<void>,
  options: MemoryReferenceWriteOptions = {},
): Promise<SyncConnectionsResult[]> {
  if (writes.length === 0) {
    await options.lockProjectScope?.();
    await writeSources(new Map());
    return [];
  }

  const sourceIds = writes.map((write) => write.fromMemoryId);
  if (new Set(sourceIds).size !== sourceIds.length) {
    throw new Error("memory reference write sources must be unique");
  }
  for (const write of writes) {
    if (write.source.kind !== "existing") continue;
    if (
      write.source.expected.id !== write.fromMemoryId ||
      write.source.expected.projectId !== write.projectId
    ) {
      throw new Error("memory reference source admission does not match its write");
    }
  }

  const { parsed, discoveredTargets, existingSourceIds } = await discoverMemoryReferenceWrites(
    tx,
    writes,
  );
  await options.lockProjectScope?.();

  const existingIds = [
    ...new Set([
      ...existingSourceIds,
      ...[...discoveredTargets.values()].map((target) => target.id),
    ]),
  ].sort();
  const sourceSet = new Set(existingSourceIds);
  for (const id of existingIds) {
    await tx
      .select({ id: memories.id })
      .from(memories)
      .where(eq(memories.id, id))
      .for(sourceSet.has(id) ? "update" : "key share");
  }
  if (existingSourceIds.length > 0) {
    const lockedSources = await tx
      .select({
        id: memories.id,
        projectId: memories.projectId,
        seq: memories.seq,

        visibility: memories.visibility,
        readOnly: memories.readOnly,
        migratedToRuleAt: memories.migratedToRuleAt,
        kindId: memories.kindId,
        description: memories.description,
        content: memories.content,
        updatedAt: memories.updatedAt,
      })
      .from(memories)
      .where(inArray(memories.id, [...existingSourceIds].sort()))
      .orderBy(memories.id);
    const kindIds = [...new Set(lockedSources.map((source) => source.kindId))];
    const kindRows =
      kindIds.length === 0
        ? []
        : await tx
            .select({ id: memoryKinds.id, name: memoryKinds.name })
            .from(memoryKinds)
            .where(inArray(memoryKinds.id, kindIds));
    const kindNamesById = new Map(kindRows.map((kind) => [kind.id, kind.name]));
    const lockedById = new Map<string, MemoryReferenceSourceSnapshot>();
    for (const source of lockedSources) {
      const kindName = kindNamesById.get(source.kindId);
      if (kindName !== undefined) lockedById.set(source.id, { ...source, kindName });
    }
    for (const write of writes) {
      if (write.source.kind !== "existing") continue;
      const source = lockedById.get(write.fromMemoryId);
      if (source?.projectId !== write.projectId || source.seq !== write.source.expected.seq) {
        throw new MemoryReferenceSourceNotFoundError();
      }
      await write.source.authorizeLocked(source);
      if (!sourceMatchesSnapshot(source, write.source.expected)) {
        throw new MemoryReferenceSourceChangedError();
      }
    }
  }

  const allocatedSeqs = await allocateNextMemorySeqs(tx, writes);
  for (const write of writes) {
    const seq = allocatedSeqs.get(write.fromMemoryId);
    if (seq === undefined || write.source.kind !== "new") continue;
    discoveredTargets.set(seqKey(write.projectId, seq), {
      id: write.fromMemoryId,
      projectId: write.projectId,
      seq,
    });
  }

  await writeSources(allocatedSeqs);

  const authoritativeIds = [
    ...new Set([...sourceIds, ...[...discoveredTargets.values()].map((target) => target.id)]),
  ];
  const authoritativeRows = await tx
    .select({
      id: memories.id,
      projectId: memories.projectId,
      seq: memories.seq,
    })
    .from(memories)
    .where(inArray(memories.id, authoritativeIds));
  const authoritativeById = new Map(authoritativeRows.map((row) => [row.id, row]));
  for (const write of writes) {
    const source = authoritativeById.get(write.fromMemoryId);
    if (source?.projectId !== write.projectId) {
      throw new Error("memory reference source write did not persist");
    }
  }
  if (options.skipConnectionSync === true) {
    return writes.map(() => ({ count: 0, missing: [] }));
  }

  const results: SyncConnectionsResult[] = [];
  for (const [index, write] of writes.entries()) {
    const targetRows = new Map<number, ResolvedTarget>();
    for (const ref of parsed[index] ?? []) {
      const discovered = discoveredTargets.get(seqKey(write.projectId, ref.toSeq));
      const authoritative = discovered && authoritativeById.get(discovered.id);
      if (authoritative?.projectId === write.projectId && authoritative.seq === ref.toSeq) {
        targetRows.set(ref.toSeq, authoritative);
      }
    }
    results.push(
      await syncConnectionsLocked(tx, write.fromMemoryId, parsed[index] ?? [], [
        ...targetRows.values(),
      ]),
    );
  }
  return results;
}

/**
 * Reserve leaf-counter values in write order after existing memory-row locks.
 */
async function allocateNextMemorySeqs(
  tx: Tx,
  writes: readonly MemoryReferenceWrite[],
): Promise<AllocatedMemorySeqs> {
  const allocated = new Map<string, number>();
  for (const write of writes) {
    if (write.source.kind === "new" && write.source.seq === "next") {
      allocated.set(write.fromMemoryId, await allocateMemorySeq(tx, write.projectId));
    }
  }
  return allocated;
}

/**
 * Parse the memory content for references and rewrite the outgoing edges for
 * the given source memory. Caller must invoke within a transaction that has
 * already written the source memory row.
 */
async function syncConnectionsLocked(
  tx: Tx,
  fromMemoryId: string,
  refs: readonly ParsedReference[],
  targetRows: readonly ResolvedTarget[],
): Promise<SyncConnectionsResult> {
  if (refs.length === 0) {
    await tx.delete(memoryConnections).where(eq(memoryConnections.fromMemory, fromMemoryId));
    return { count: 0, missing: [] };
  }

  const uniqueSeqs = [...new Set(refs.map((r) => r.toSeq))];

  const seqToId = new Map<number, string>();
  for (const row of targetRows) {
    seqToId.set(row.seq, row.id);
  }

  const missing: number[] = [];
  for (const seq of uniqueSeqs) {
    if (!seqToId.has(seq)) missing.push(seq);
  }
  if (missing.length > 0) {
    return { count: 0, missing };
  }

  await tx.delete(memoryConnections).where(eq(memoryConnections.fromMemory, fromMemoryId));

  const rows = refs
    .map((ref) => {
      const toId = seqToId.get(ref.toSeq);
      if (!toId) return null;
      if (toId === fromMemoryId) return null;
      return {
        id: ulid(),
        fromMemory: fromMemoryId,
        toMemory: toId,
        label: ref.label,
        position: ref.position,
      };
    })
    .filter((r): r is NonNullable<typeof r> => r !== null);

  if (rows.length > 0) {
    await tx.insert(memoryConnections).values(rows);
  }

  return { count: rows.length, missing: [] };
}
