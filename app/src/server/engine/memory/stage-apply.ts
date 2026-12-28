import {
  lockNormalTaskCreation,
  assertNormalWorkProjectAuthorityHeld,
} from "@/server/db/normal-work-authority";
import { retractObsoleteMemoryConflictNotices } from "./conflict-materialization";
import { armMemoryRetentionAfterPinRelease } from "@/server/engine/memory/stage-retention";
import {
  collectMemoryChangesPublication,
  collectProjectMemoryPublication,
} from "./stage-publication";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { and, eq, inArray, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { mergeMarkdownThreeWay } from "@/lib/markdown-merge";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import {
  memories,
  memoryConnections,
  memoryKinds,
  memoryChangelog,
  memoryStages,
  memoryStageChunks,
  memoryStageContributions,
  projects,
  tasks,
  taskStates,
} from "@/server/db/schema";
import type {
  MemoryStageSnapshot,
  MemoryStageConflict,
  MemoryStageReference,
} from "@/server/db/schema";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { lockGoalOwnerPrefix } from "@/server/engine/goal-child-locks";
import { isGoalOwnedDescendant } from "@/server/engine/goal-ownership";
import { withMemoryWorkPermit } from "@/server/scheduler/memory-work-budget";
import {
  armMemoryGraphWork,
  recordMemoryGraphChunkRemoval,
} from "@/server/scheduler/due-work-producers";
import { applyMemoryIndexes, computeMemoryIndex } from "./embedding/incremental";
import type { ComputedIndex } from "./embedding/incremental";
import { resolveMemorySettings, memoryWriteSettingsDigest } from "./embedding/settings";
import { findEffectiveMemories, effectiveMemoryInbound } from "./stage-store";
import type { EffectiveMemory } from "./stage-store";
import { hasActiveTaskApplication } from "./stage-context";
import { parseReferences } from "./references";
import { hasMemoryConflictMarkers } from "./write-guards";

export interface MemoryApplicationLease {
  /** Extends the effect lease by `memoryApplicationLeaseInterval()`, on `tx` when given. */
  renew(tx?: Tx): Promise<void>;
}

const leaseTiming = { seconds: 300, marginMs: 120_000 };
/** The extension every memory application lease renewal grants. */
export function memoryApplicationLeaseInterval() {
  return sql`make_interval(secs => ${leaseTiming.seconds})`;
}
export function setMemoryApplicationLeaseTimingForTests(
  timing: { seconds: number; marginMs: number } | undefined,
): void {
  Object.assign(leaseTiming, timing ?? { seconds: 300, marginMs: 120_000 });
}

/** Local monotonic time each lease's last renewal was issued; its expiry is at least that plus the interval. */
const leaseRenewedAt = new WeakMap<MemoryApplicationLease, number>();
function leaseRenewDueAt(lease: MemoryApplicationLease): number {
  const renewedAt = leaseRenewedAt.get(lease);
  return renewedAt === undefined
    ? -Infinity
    : renewedAt + leaseTiming.seconds * 1000 - leaseTiming.marginMs;
}
async function renewLease(lease: MemoryApplicationLease, tx?: Tx): Promise<void> {
  const issuedAt = performance.now();
  await lease.renew(tx);
  leaseRenewedAt.set(lease, issuedAt);
}
/** Renews only when the lease's remaining time is under the safety margin (or unknown). */
async function keepLease(lease: MemoryApplicationLease): Promise<void> {
  if (performance.now() >= leaseRenewDueAt(lease)) await renewLease(lease);
}
/**
 * Runs `work` (one inference group) while a timer renews the lease whenever
 * its remaining time drops under the margin, so a long group never outlives
 * it. A failed renewal surfaces once the group settles.
 */
async function withLeaseKept<T>(lease: MemoryApplicationLease, work: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let renewal: Promise<void> | undefined;
  let lost: Error | undefined;
  let settled = false;
  const schedule = () => {
    timer = setTimeout(
      () => {
        renewal = renewLease(lease).then(
          () => {
            if (!settled) schedule();
          },
          (error: Error) => {
            lost = error;
          },
        );
      },
      Math.max(0, leaseRenewDueAt(lease) - performance.now()),
    );
  };
  schedule();
  let result: T;
  try {
    result = await work();
  } finally {
    settled = true;
    clearTimeout(timer);
    await renewal;
  }
  if (lost) throw lost;
  return result;
}
export type MemoryApplicationDestination = "shared" | { goalTaskId: string };
export type MemoryApplicationMode = "accept" | "direct";
export interface MemoryHeadManifestEntry {
  stageId: string;
  revision: number;
}
export class LeaseLostError extends Error {
  constructor() {
    super("Memory application lease lost");
    this.name = "LeaseLostError";
  }
}
export class StageDriftError extends Error {
  constructor() {
    super("Memory stage or destination changed");
    this.name = "StageDriftError";
  }
}
export class MemoryApplicationBusyError extends Error {
  constructor() {
    super("Goal memory application in progress, retry");
    this.name = "MemoryApplicationBusyError";
  }
}
type Head = typeof memoryStages.$inferSelect;
interface DestinationState {
  memory: EffectiveMemory | null;
  head: Head | null;
  token: string;
}
export interface PreparedHead {
  head: Head;
  projectId: string;
  destination: MemoryApplicationDestination;
  mode: MemoryApplicationMode;
  current: DestinationState;
  proposal: MemoryStageSnapshot | null;
  references: MemoryStageReference[];
  index: ComputedIndex | null;
  settingsDigest: string;
  deleteReferrers: number[];
}
export interface ConflictedHead {
  stageId: string;
  expectedRevision: number;
  seq: number;
  snapshot: MemoryStageConflict;
}
export interface MemoryHeadAnalysis {
  accepted: PreparedHead[];
  noops: PreparedHead[];
  conflicts: ConflictedHead[];
}
export interface AnalyzeTaskMemoryHeadsInput {
  /** Scope discovery only; publication independently revalidates the memory settings. */
  memberMergePreflight?: true;
  ownerTaskId: string;
  destination: MemoryApplicationDestination;
  lease: MemoryApplicationLease;
  manifest?: readonly MemoryHeadManifestEntry[];
  mode?: MemoryApplicationMode;
}
export const stageApplyHooks: {
  afterPhaseA?: (analysis: MemoryHeadAnalysis) => Promise<void>;
  afterPrepareBatch?: () => Promise<void>;
  beforePhaseBCommit?: (unitIndex: number) => Promise<void>;
  betweenUnits?: (unitIndex: number) => Promise<void>;
} = {};

const active = ["pending", "conflict"] as const;
const snapshot = (memory: EffectiveMemory | null): MemoryStageSnapshot | null =>
  memory === null
    ? null
    : {
        description: memory.description,
        content: memory.content,
        kindId: memory.kindId,
        visibility: memory.visibility,
        version: memory.versionToken,
        readOnly: memory.readOnly,
        migratedToRuleAt: memory.migratedToRuleAt?.toISOString() ?? null,
      };
const proposedSnapshot = (head: Head): MemoryStageSnapshot | null =>
  head.op === "delete"
    ? null
    : {
        description: head.description,
        content: head.content,
        kindId: head.kindId,
        visibility: head.visibility,
        version: `s${head.id}.${String(head.revision)}`,
      };
function baseSnapshot(head: Head): MemoryStageSnapshot | null {
  if (head.baseKind === "none") return null;
  return {
    description: head.baseDescription ?? "",
    content: head.baseContent ?? "",
    kindId: head.baseKindId ?? head.kindId,
    visibility: head.baseVisibility ?? head.visibility,
    version:
      head.baseKind === "stage"
        ? `s${head.baseStageId ?? ""}.${String(head.baseRevision ?? 0)}`
        : String(head.baseVersion ?? 0),
  };
}
function sameFields(a: MemoryStageSnapshot | null, b: MemoryStageSnapshot | null): boolean {
  return a === null || b === null
    ? a === b
    : a.description === b.description &&
        a.content === b.content &&
        a.kindId === b.kindId &&
        a.visibility === b.visibility;
}
function scalar<T extends string | number>(
  base: T | undefined,
  current: T,
  proposal: T,
  direct: boolean,
): { value: T; conflict: boolean } {
  if (current === proposal || current === base) return { value: proposal, conflict: false };
  if (proposal === base) return { value: current, conflict: false };
  return { value: proposal, conflict: !direct };
}
function refs(content: string): MemoryStageReference[] {
  return parseReferences(content).map((r) => ({
    seq: r.toSeq,
    label: r.label,
    position: r.position,
  }));
}
function conflictFor(head: Head, current: DestinationState, categories: string[]): ConflictedHead {
  return {
    stageId: head.id,
    expectedRevision: head.revision,
    seq: head.seq,
    snapshot: {
      base: baseSnapshot(head),
      current: snapshot(current.memory),
      proposed: proposedSnapshot(head),
      categories: [...new Set(categories)],
      markerContent: categories.includes("destination_immutable")
        ? (current.memory?.content ?? "")
        : `<<<<<<< current\n${current.memory?.content ?? ""}\n=======\n${head.op === "delete" ? "" : head.content}\n>>>>>>> proposed`,
    },
  };
}
async function resolveDestination(
  db: AppDb,
  ownerTaskId: string,
  destination: MemoryApplicationDestination,
): Promise<MemoryApplicationDestination> {
  if (destination === "shared") return destination;
  if (destination.goalTaskId === ownerTaskId) throw new StageDriftError();
  const [owner] = await db
    .select({ projectId: tasks.projectId })
    .from(tasks)
    .where(eq(tasks.id, ownerTaskId));
  if (
    !owner ||
    !(await isGoalOwnedDescendant(db, owner.projectId, destination.goalTaskId, ownerTaskId))
  )
    return "shared";
  const [goal] = await db
    .select()
    .from(taskStates)
    .where(eq(taskStates.taskId, destination.goalTaskId));
  if (!goal || goal.outcome === "abandoned" || goal.outcome === "error")
    throw new StageDriftError();
  if (goal.phase === "closed") return "shared";
  if (
    ownerTaskId !== destination.goalTaskId &&
    (await hasActiveTaskApplication(db, destination.goalTaskId))
  )
    throw new MemoryApplicationBusyError();
  return destination;
}
async function currentDestinations(
  db: AppDb,
  projectId: string,
  seqs: readonly number[],
  destination: MemoryApplicationDestination,
): Promise<Map<number, DestinationState>> {
  // The manager bit is mandatory on every valid memory and does not hide targets.
  const found = await findEffectiveMemories(
    db,
    projectId,
    seqs,
    destination === "shared" ? [] : [destination.goalTaskId],
    4,
  );
  const states = new Map<number, DestinationState>();
  for (const seq of seqs) {
    const head = found.heads.get(seq) ?? null;
    const memory = found.memories.get(seq) ?? null;
    states.set(seq, {
      memory,
      head,
      token: head ? `s${head.id}.${String(head.revision)}` : (memory?.versionToken ?? "absent"),
    });
  }
  return states;
}
function destinationAt(states: Map<number, DestinationState>, seq: number): DestinationState {
  const state = states.get(seq);
  if (!state) throw new StageDriftError();
  return state;
}
const preparedCache = new Map<string, ComputedIndex>();
/** The head's stored stage index was computed for exactly this body and settings digest. */
function reusesStoredIndex(prepared: PreparedHead, digest: string): boolean {
  const body = prepared.proposal;
  return (
    body !== null &&
    prepared.head.indexDigest === digest &&
    body.content === prepared.head.content &&
    body.description === prepared.head.description &&
    body.kindId === prepared.head.kindId
  );
}
type StoredChunk = ComputedIndex["chunks"][number];
interface ClassifiedHeads {
  result: MemoryHeadAnalysis;
  /** Stage chunks of every head indexed under the current settings digest. */
  storedChunks: Map<string, StoredChunk[]>;
  settings: ReturnType<typeof resolveMemorySettings>;
  digest: string;
  kindNames: Map<string, string>;
}
async function analyze(db: AppDb, input: AnalyzeTaskMemoryHeadsInput): Promise<MemoryHeadAnalysis> {
  // Classification reads share one transaction, opened by a lease renewal, that
  // commits before model inference.
  const { result, settings, digest, kindNames, storedChunks } = await db.transaction(async (tx) => {
    await renewLease(input.lease, tx);
    return classifyHeads(tx as never as AppDb, input);
  });
  for (let offset = 0; offset < result.accepted.length; offset += 16) {
    await withLeaseKept(input.lease, () => inferGroup(offset));
    await keepLease(input.lease);
    await stageApplyHooks.afterPrepareBatch?.();
  }
  await stageApplyHooks.afterPhaseA?.(result);
  await keepLease(input.lease);
  return result;

  async function inferGroup(offset: number): Promise<void> {
    await Promise.all(
      result.accepted.slice(offset, offset + 16).map(async (prepared) => {
        const body = prepared.proposal;
        if (!body) return;
        const key = `${prepared.head.id}:${String(prepared.head.revision)}:${digest}:${prepared.current.token}:${createHash("sha256").update(JSON.stringify(body)).digest("hex")}`;
        let index = preparedCache.get(key);
        if (!index && reusesStoredIndex(prepared, digest)) {
          index = {
            descriptionVector: prepared.head.descriptionEmbedding,
            chunks: storedChunks.get(prepared.head.id) ?? [],
          };
        }
        index ??= await computeMemoryIndex(
          {
            content: body.content,
            description: body.description,
            kindName: kindNames.get(body.kindId) ?? "",
            readOnly: false,
          },
          settings,
        );
        preparedCache.set(key, index);
        if (preparedCache.size > 512) preparedCache.delete(preparedCache.keys().next().value ?? "");
        prepared.index = index;
      }),
    );
  }
}
async function classifyHeads(
  db: AppDb,
  input: AnalyzeTaskMemoryHeadsInput,
): Promise<ClassifiedHeads> {
  const destination = await resolveDestination(db, input.ownerTaskId, input.destination);
  const [owner]: {
    projectId: string;
    project?: { settings: typeof projects.$inferSelect.memorySettings } | null;
  }[] = input.memberMergePreflight
    ? await db
        .select({
          projectId: tasks.projectId,
          project: { id: projects.id, settings: projects.memorySettings },
        })
        .from(tasks)
        .leftJoin(projects, eq(projects.id, tasks.projectId))
        .where(eq(tasks.id, input.ownerTaskId))
    : await db
        .select({ projectId: tasks.projectId })
        .from(tasks)
        .where(eq(tasks.id, input.ownerTaskId));
  if (!owner) throw new StageDriftError();
  const [project] = input.memberMergePreflight
    ? [owner.project]
    : await db
        .select({ settings: projects.memorySettings })
        .from(projects)
        .where(eq(projects.id, owner.projectId));
  if (!project) throw new StageDriftError();
  const settings = resolveMemorySettings(project.settings);
  const digest = memoryWriteSettingsDigest(settings);
  // A head indexed under the current digest carries its stored chunks, so
  // inference reuses them without a read per head.
  const headRows = await db
    .select({
      head: memoryStages,
      storedChunks: sql<
        (Omit<StoredChunk, "vector"> & { vector: string })[] | null
      >`CASE WHEN ${memoryStages.indexDigest} = ${digest} THEN (
        SELECT json_agg(json_build_object('chunkIndex', c.chunk_index, 'kind', c.kind,
          'text', c.text, 'charStart', c.char_start, 'charEnd', c.char_end,
          'vector', c.vector::text) ORDER BY c.chunk_index)
        FROM ${memoryStageChunks} AS c WHERE c.stage_id = "memory_stages"."id") END`,
    })
    .from(memoryStages)
    .where(
      and(
        eq(memoryStages.ownerTaskId, input.ownerTaskId),
        eq(memoryStages.projectId, owner.projectId),
        input.manifest
          ? inArray(
              memoryStages.id,
              input.manifest.map((h) => h.stageId),
            )
          : undefined,
        inArray(memoryStages.status, [...active]),
      ),
    )
    .orderBy(memoryStages.id);
  const heads = headRows.map((row) => row.head);
  const storedChunks = new Map(
    headRows.flatMap((row) =>
      row.head.indexDigest === digest
        ? [
            [
              row.head.id,
              (row.storedChunks ?? []).map((chunk) => ({
                ...chunk,
                vector: JSON.parse(chunk.vector) as number[],
              })),
            ] as const,
          ]
        : [],
    ),
  );
  if (
    input.manifest &&
    heads.some((h) => input.manifest?.find((m) => m.stageId === h.id)?.revision !== h.revision)
  )
    throw new StageDriftError();
  const kinds =
    heads.length === 0
      ? []
      : await db
          .select({ id: memoryKinds.id, name: memoryKinds.name })
          .from(memoryKinds)
          .where(eq(memoryKinds.projectId, owner.projectId));
  const kindNames = new Map(kinds.map((k) => [k.id, k.name]));
  const result: MemoryHeadAnalysis = { accepted: [], noops: [], conflicts: [] };
  const destinations = await currentDestinations(
    db,
    owner.projectId,
    [
      ...new Set(
        heads.flatMap((h) => [
          h.seq,
          ...(h.op === "delete" ? [] : refs(h.content).map((r) => r.seq)),
        ]),
      ),
    ],
    destination,
  );
  for (const head of heads) {
    const current = destinationAt(destinations, head.seq);
    const base = baseSnapshot(head),
      now = snapshot(current.memory),
      proposal = proposedSnapshot(head);
    const prepared: PreparedHead = {
      head,
      projectId: owner.projectId,
      destination,
      mode: input.mode ?? "accept",
      current,
      proposal,
      references: proposal ? refs(proposal.content) : [],
      index: null,
      settingsDigest: digest,
      deleteReferrers: [],
    };
    if (sameFields(now, proposal)) {
      // Even an unchanged contribution needs a goal head to carry its private
      // history through the goal's publication or discard.
      if (destination !== "shared" && current.head === null) result.accepted.push(prepared);
      else result.noops.push(prepared);
      continue;
    }
    const categories: string[] = [];
    if (now && (now.visibility & 2) === 0 && (head.visibility & 2) !== 0)
      categories.push("destination_restricted");
    const direct = input.mode === "direct";
    if (
      now &&
      (now.readOnly || now.migratedToRuleAt != null || kindNames.get(now.kindId) === "unc")
    )
      categories.push("destination_immutable");
    if (head.op === "delete") {
      if (!direct && !sameFields(base, now)) categories.push("delete_changed");
    } else if (now === null && base !== null && !direct) categories.push("destination_deleted");
    else if (now && proposal && !sameFields(base, now)) {
      const content = direct
        ? mergeMarkdownThreeWay(base?.content ?? "", proposal.content, now.content)
        : mergeMarkdownThreeWay(base?.content ?? "", now.content, proposal.content);
      const description = direct
        ? mergeMarkdownThreeWay(base?.description ?? "", proposal.description, now.description)
        : mergeMarkdownThreeWay(base?.description ?? "", now.description, proposal.description);
      const kind = scalar(base?.kindId, now.kindId, proposal.kindId, direct);
      const visibility = scalar(base?.visibility, now.visibility, proposal.visibility, direct);
      if (!direct && content.conflicts.length) categories.push("content");
      if (!direct && description.conflicts.length) categories.push("description");
      if (kind.conflict) categories.push("kind");
      if (visibility.conflict) categories.push("visibility");
      prepared.proposal = {
        ...proposal,
        content: content.body,
        description: description.body,
        kindId: kind.value,
        visibility: visibility.value,
      };
    }
    const merged = prepared.proposal;
    if (merged) {
      if (hasMemoryConflictMarkers(merged.content) || hasMemoryConflictMarkers(merged.description))
        categories.push("content");
      if (
        !merged.description ||
        merged.description.length > 200 ||
        /[\r\n]/.test(merged.description) ||
        !merged.content ||
        (kindNames.get(merged.kindId) !== "unc" && merged.content.length > 4096)
      )
        categories.push("size_limit");
      prepared.references = refs(merged.content);
    }
    if (categories.length) result.conflicts.push(conflictFor(head, current, categories));
    else result.accepted.push(prepared);
  }
  const referencedDestination = async (seq: number) => {
    if (!destinations.has(seq))
      for (const [found, state] of await currentDestinations(
        db,
        owner.projectId,
        [seq],
        destination,
      ))
        destinations.set(found, state);
    return destinationAt(destinations, seq);
  };
  const bySeq = new Map([...result.accepted, ...result.noops].map((p) => [p.head.seq, p]));
  // Resulting graph: replace every manifest source's edges before checking deletes.
  for (const prepared of result.accepted.filter((p) => p.proposal === null)) {
    const live = await effectiveMemoryInbound(
      db as never as Tx,
      owner.projectId,
      prepared.head.seq,
      destination === "shared" ? [] : [destination.goalTaskId],
    );
    prepared.deleteReferrers = live;
    const inbound = live.filter((seq) => !bySeq.has(seq));
    for (const source of bySeq.values())
      if (source.references.some((r) => r.seq === prepared.head.seq)) inbound.push(source.head.seq);
    if (inbound.length)
      result.conflicts.push(conflictFor(prepared.head, prepared.current, ["delete_referenced"]));
  }
  let changed = true;
  while (changed) {
    changed = false;
    const conflicts = new Set(result.conflicts.map((c) => c.stageId));
    for (const prepared of result.accepted) {
      if (conflicts.has(prepared.head.id) || prepared.proposal === null) continue;
      for (const ref of prepared.references) {
        const manifestTarget = bySeq.get(ref.seq);
        const missing = manifestTarget
          ? manifestTarget.proposal === null ||
            (manifestTarget.head.op === "create" && conflicts.has(manifestTarget.head.id))
          : heads.some((h) => h.seq === ref.seq && h.op === "create") ||
            (await referencedDestination(ref.seq)).memory === null;
        if (missing || ref.seq === prepared.head.seq) {
          // Cycles across distinct creates are valid; a self-reference follows normal writer constraints.
          result.conflicts.push(
            conflictFor(prepared.head, prepared.current, ["missing_reference"]),
          );
          changed = true;
          break;
        }
      }
    }
  }
  const conflicts = new Set(result.conflicts.map((c) => c.stageId));
  result.accepted = result.accepted.filter((p) => !conflicts.has(p.head.id));
  return { result, storedChunks, settings, digest, kindNames };
}
export async function analyzeTaskMemoryHeads(
  db: AppDb,
  input: AnalyzeTaskMemoryHeadsInput,
): Promise<MemoryHeadAnalysis> {
  return withMemoryWorkPermit(() => analyze(db, input));
}

export async function recordMemoryConflicts(
  tx: Tx,
  input: {
    ownerTaskId: string;
    conflicts: readonly {
      stageId: string;
      expectedRevision: number;
      snapshot: MemoryStageConflict;
    }[];
  },
) {
  const [owner] = await tx
    .select({ projectId: tasks.projectId })
    .from(tasks)
    .where(eq(tasks.id, input.ownerTaskId));
  if (!owner) throw new StageDriftError();
  await assertNormalWorkProjectAuthorityHeld(tx, owner.projectId);
  const heads: { stageId: string; revision: number; seq: number; categories: string[] }[] = [];
  for (const conflict of [...input.conflicts].sort((a, b) => a.stageId.localeCompare(b.stageId))) {
    const [head] = await tx
      .update(memoryStages)
      .set({
        status: "conflict",
        revision: sql`${memoryStages.revision} + 1`,
        conflict: conflict.snapshot,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(memoryStages.id, conflict.stageId),
          eq(memoryStages.ownerTaskId, input.ownerTaskId),
          eq(memoryStages.revision, conflict.expectedRevision),
          inArray(memoryStages.status, [...active]),
        ),
      )
      .returning();
    if (!head) throw new StageDriftError();
    collectMemoryChangesPublication(tx, head.projectId, [head.ownerTaskId]);
    heads.push({
      stageId: head.id,
      revision: head.revision,
      seq: head.seq,
      categories: conflict.snapshot.categories,
    });
  }
  return { heads };
}

/** SCCs are indivisible, including cycles larger than the 16-head packing target. */
function orderedComponents(
  items: PreparedHead[],
  edges: (p: PreparedHead) => number[],
  targetsFirst: boolean,
): PreparedHead[][] {
  const bySeq = new Map(items.map((p) => [p.head.seq, p]));
  const stack: number[] = [],
    onStack = new Set<number>(),
    indices = new Map<number, number>(),
    low = new Map<number, number>();
  const components: PreparedHead[][] = [];
  let index = 0;
  const visit = (seq: number) => {
    indices.set(seq, index);
    low.set(seq, index++);
    stack.push(seq);
    onStack.add(seq);
    const source = bySeq.get(seq);
    if (!source) throw new StageDriftError();
    for (const target of edges(source).filter((t) => bySeq.has(t))) {
      if (!indices.has(target)) {
        visit(target);
        low.set(seq, Math.min(low.get(seq) ?? 0, low.get(target) ?? 0));
      } else if (onStack.has(target))
        low.set(seq, Math.min(low.get(seq) ?? 0, indices.get(target) ?? 0));
    }
    if (low.get(seq) === indices.get(seq)) {
      const component: PreparedHead[] = [];
      let member: number | undefined;
      do {
        member = stack.pop();
        if (member !== undefined) {
          onStack.delete(member);
          const item = bySeq.get(member);
          if (item) component.push(item);
        }
      } while (member !== seq && member !== undefined);
      components.push(component.sort((a, b) => a.head.id.localeCompare(b.head.id)));
    }
  };
  for (const item of items) if (!indices.has(item.head.seq)) visit(item.head.seq);
  return targetsFirst ? components : components.reverse();
}
export function memoryPublicationUnits(accepted: PreparedHead[]): PreparedHead[][] {
  const creates = accepted.filter((p) => p.proposal !== null && p.current.memory === null);
  const updates = accepted.filter((p) => p.proposal !== null && p.current.memory !== null);
  const deletes = accepted.filter((p) => p.proposal === null);
  const components = [
    ...orderedComponents(creates, (p) => p.references.map((r) => r.seq), true),
    ...updates.map((p) => [p]),
    ...orderedComponents(
      deletes,
      (p) => deletes.filter((t) => t.deleteReferrers.includes(p.head.seq)).map((t) => t.head.seq),
      false,
    ),
  ];
  const units: PreparedHead[][] = [];
  let unit: PreparedHead[] = [];
  let phase = "";
  for (const component of components) {
    const first = component[0];
    if (!first) continue;
    const nextPhase =
      first.proposal === null ? "delete" : first.current.memory === null ? "create" : "update";
    if (unit.length && (unit.length + component.length > 16 || nextPhase !== phase)) {
      units.push(unit);
      unit = [];
    }
    unit.push(...component);
    phase = nextPhase;
  }
  if (unit.length) units.push(unit);
  return units;
}

async function lockOwners(
  tx: Tx,
  ownerTaskId: string,
  destination: MemoryApplicationDestination,
): Promise<void> {
  if (destination !== "shared" && destination.goalTaskId !== ownerTaskId)
    await lockGoalOwnerPrefix(tx, { goalTaskId: destination.goalTaskId, ownerTaskId });
  await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, ownerTaskId)).for(TASK_ROW_LOCK);
  await tx
    .select({ id: taskStates.taskId })
    .from(taskStates)
    .where(eq(taskStates.taskId, ownerTaskId))
    .for("update");
}
interface Settlement {
  prepared: PreparedHead;
  applied: MemoryStageSnapshot | null;
  memoryId?: string | null;
}
/** Settles one publication unit's heads with set-based stage and changelog writes. */
async function settleAll(
  tx: Tx,
  ownerTaskId: string,
  destination: MemoryApplicationDestination,
  settlements: readonly Settlement[],
): Promise<void> {
  const first = settlements[0];
  if (!first) return;
  const now = new Date().toISOString();
  const setsMemoryId = destination === "shared";
  const rows = sql.join(
    settlements.map(({ prepared, applied, memoryId }) => {
      const old = snapshot(prepared.current.memory);
      return sql`(${prepared.head.id}::text, ${prepared.head.revision}::int, ${memoryId ?? null}::text,
        ${old?.description ?? null}::text, ${old?.content ?? null}::text, ${old?.kindId ?? null}::text,
        ${old?.visibility ?? null}::int, ${applied?.description ?? null}::text,
        ${applied?.content ?? null}::text, ${applied?.kindId ?? null}::text,
        ${applied?.visibility ?? null}::int, ${applied?.version ?? null}::text)`;
    }),
    sql`, `,
  );
  const settled = await tx.execute<{ id: string }>(sql`
    UPDATE memory_stages AS ms SET
      status = 'applied', revision = ms.revision + 1,
      ${setsMemoryId ? sql`memory_id = v.memory_id,` : sql``}
      conflict = NULL, settled_at = ${now}::timestamptz, settle_reason = 'accepted',
      applied_base_description = v.base_description, applied_base_content = v.base_content,
      applied_base_kind_id = v.base_kind_id, applied_base_visibility = v.base_visibility,
      applied_description = v.description, applied_content = v.content,
      applied_kind_id = v.kind_id, applied_visibility = v.visibility,
      applied_version = v.version, updated_at = ${now}::timestamptz
    FROM (VALUES ${rows}) AS v(id, revision, memory_id, base_description, base_content,
      base_kind_id, base_visibility, description, content, kind_id, visibility, version)
    WHERE ms.id = v.id AND ms.revision = v.revision AND ms.status IN ('pending', 'conflict')
    RETURNING ms.id
  `);
  if (settled.rows.length !== settlements.length) throw new StageDriftError();
  const stageIds = settlements.map((s) => s.prepared.head.id);
  await tx
    .update(memoryChangelog)
    .set({
      status: "applied",
      stagedGoalTaskId: destination === "shared" ? null : destination.goalTaskId,
    })
    .where(and(inArray(memoryChangelog.stageId, stageIds), eq(memoryChangelog.status, "pending")));
  if (destination === "shared")
    await tx
      .update(memoryChangelog)
      .set({ stagedGoalTaskId: null })
      .where(
        and(
          eq(memoryChangelog.stagedGoalTaskId, ownerTaskId),
          inArray(
            memoryChangelog.seq,
            settlements.map((s) => s.prepared.head.seq),
          ),
          eq(memoryChangelog.status, "applied"),
        ),
      );
  await armMemoryRetentionAfterPinRelease(tx, ownerTaskId);
  collectMemoryChangesPublication(tx, first.prepared.projectId, [
    ownerTaskId,
    ...(destination === "shared" ? [] : [destination.goalTaskId]),
  ]);
}
/** Locks shared memory rows in id order, one statement per run of equal lock mode. */
async function lockSharedMemories(tx: Tx, rows: Map<string, boolean>): Promise<void> {
  const sorted = [...rows].sort(([a], [b]) => a.localeCompare(b));
  for (let start = 0; start < sorted.length;) {
    const update = sorted[start]?.[1] ?? false;
    let end = start;
    while (end < sorted.length && sorted[end]?.[1] === update) end++;
    const ids = sorted.slice(start, end).map(([id]) => id);
    const locked = await tx
      .select({ id: memories.id })
      .from(memories)
      .where(inArray(memories.id, ids))
      .orderBy(memories.id)
      .for(update ? "update" : "key share");
    if (locked.length !== ids.length) throw new StageDriftError();
    start = end;
  }
}

/** Writes one shared update per memory as a single statement. */
async function updateSharedMemories(
  tx: Tx,
  updates: readonly { id: string; body: MemoryStageSnapshot }[],
): Promise<void> {
  if (updates.length === 0) return;
  const rows = sql.join(
    updates.map(
      ({ id, body }) =>
        sql`(${id}::text, ${body.description}::text, ${body.content}::text, ${body.kindId}::text, ${body.visibility}::int)`,
    ),
    sql`, `,
  );
  const updated = await tx.execute<{ id: string }>(sql`
    UPDATE memories AS m SET
      description = v.description, content = v.content, kind_id = v.kind_id,
      visibility = v.visibility, version = m.version + 1, updated_at = ${new Date()}::timestamptz
    FROM (VALUES ${rows}) AS v(id, description, content, kind_id, visibility)
    WHERE m.id = v.id
    RETURNING m.id
  `);
  if (updated.rows.length !== updates.length) throw new StageDriftError();
}

type GoalStageWrite = Pick<
  typeof memoryStages.$inferInsert,
  | "description"
  | "content"
  | "kindId"
  | "visibility"
  | "references"
  | "op"
  | "revision"
  | "descriptionEmbedding"
  | "indexDigest"
> & { id: string };

/** One publication unit's goal-overlay rows, written one statement per kind. */
class GoalOverlayWrites {
  updates: GoalStageWrite[] = [];
  deletes: { id: string; revision: number }[] = [];
  /** Fresh goal heads; a row without a cycle takes the goal's current cycle. */
  inserts: (Omit<typeof memoryStages.$inferInsert, "cycle"> & { cycle?: number })[] = [];
  rechunked: string[] = [];
  chunks: (typeof memoryStageChunks.$inferInsert)[] = [];
  contributions: (typeof memoryStageContributions.$inferInsert)[] = [];
  changelog: (typeof memoryChangelog.$inferInsert)[] = [];
}

/** Stage heads first, then the chunk, contribution and changelog rows they own. */
async function writeGoalOverlays(
  tx: Tx,
  goalTaskId: string,
  writes: GoalOverlayWrites,
): Promise<void> {
  if (writes.updates.length) {
    const rows = sql.join(
      writes.updates.map(
        (w) =>
          sql`(${w.id}::text, ${w.description}::text, ${w.content}::text, ${w.kindId}::text,
            ${w.visibility ?? null}::int, ${JSON.stringify(w.references ?? [])}::jsonb, ${w.op}::text,
            ${w.revision ?? null}::int,
            ${w.descriptionEmbedding ? JSON.stringify(w.descriptionEmbedding) : null}::vector,
            ${w.indexDigest ?? null}::text)`,
      ),
      sql`, `,
    );
    const updated = await tx.execute<{ id: string }>(sql`
      UPDATE memory_stages AS ms SET
        description = v.description, content = v.content, kind_id = v.kind_id,
        visibility = v.visibility, "references" = v.refs, op = v.op, status = 'pending',
        conflict = NULL, revision = v.revision, description_embedding = v.embedding,
        index_digest = v.index_digest, updated_at = ${new Date()}::timestamptz
      FROM (VALUES ${rows}) AS v(id, description, content, kind_id, visibility, refs, op,
        revision, embedding, index_digest)
      WHERE ms.id = v.id
      RETURNING ms.id
    `);
    if (updated.rows.length !== writes.updates.length) throw new StageDriftError();
  }
  if (writes.deletes.length) {
    const rows = sql.join(
      writes.deletes.map((d) => sql`(${d.id}::text, ${d.revision}::int)`),
      sql`, `,
    );
    const updated = await tx.execute<{ id: string }>(sql`
      UPDATE memory_stages AS ms SET
        op = 'delete', "references" = '[]'::jsonb, status = 'pending', conflict = NULL,
        revision = v.revision, updated_at = ${new Date()}::timestamptz
      FROM (VALUES ${rows}) AS v(id, revision)
      WHERE ms.id = v.id
      RETURNING ms.id
    `);
    if (updated.rows.length !== writes.deletes.length) throw new StageDriftError();
  }
  if (writes.inserts.length) {
    const needsCycle = writes.inserts.some((row) => row.cycle === undefined);
    const [goalState] = needsCycle
      ? await tx
          .select({ cycle: taskStates.cycle })
          .from(taskStates)
          .where(eq(taskStates.taskId, goalTaskId))
      : [];
    await tx
      .insert(memoryStages)
      .values(writes.inserts.map((row) => ({ ...row, cycle: row.cycle ?? goalState?.cycle ?? 1 })));
  }
  if (writes.rechunked.length)
    await tx.delete(memoryStageChunks).where(inArray(memoryStageChunks.stageId, writes.rechunked));
  if (writes.chunks.length) await tx.insert(memoryStageChunks).values(writes.chunks);
  if (writes.contributions.length)
    await tx.insert(memoryStageContributions).values(writes.contributions).onConflictDoNothing();
  if (writes.changelog.length) await tx.insert(memoryChangelog).values(writes.changelog);
}

export interface PublishTaskMemoryHeadsInput {
  beforeTaskLock?: (tx: Tx) => Promise<void>;
  ownerTaskId: string;
  destination: MemoryApplicationDestination;
  accepted: PreparedHead[];
  noops: PreparedHead[];
  lease: MemoryApplicationLease;
  assertOwner: (tx: Tx) => Promise<void>;
}
async function publishUnit(
  db: AppDb,
  input: PublishTaskMemoryHeadsInput,
  unit: PreparedHead[],
  noops: PreparedHead[],
  unitIndex: number,
): Promise<void> {
  const all = [...unit, ...noops];
  const first = all[0];
  if (!first) return;
  // Analysis and every previous unit leave at least the renewal margin on the lease.
  await db.transaction(async (tx) => {
    await lockNormalTaskCreation(tx, first.projectId);
    const [project] = await tx
      .select({ settings: projects.memorySettings })
      .from(projects)
      .where(eq(projects.id, first.projectId))
      .for("key share");
    await input.beforeTaskLock?.(tx);
    await lockOwners(tx, input.ownerTaskId, input.destination);
    if (
      !isDeepStrictEqual(
        await resolveDestination(tx as never as AppDb, input.ownerTaskId, input.destination),
        first.destination,
      )
    )
      throw new StageDriftError();
    if (
      first.destination !== "shared" &&
      !(await isGoalOwnedDescendant(
        tx as never as AppDb,
        first.projectId,
        first.destination.goalTaskId,
        input.ownerTaskId,
      ))
    )
      throw new StageDriftError();
    await input.assertOwner(tx);
    if (
      !project ||
      memoryWriteSettingsDigest(resolveMemorySettings(project.settings)) !== first.settingsDigest
    )
      throw new StageDriftError();
    const stageIds = [
      ...new Set(all.flatMap((p) => [p.head.id, ...(p.current.head ? [p.current.head.id] : [])])),
    ].sort();
    const lockedHeads = new Map(
      (
        await tx
          .select()
          .from(memoryStages)
          .where(inArray(memoryStages.id, stageIds))
          .orderBy(memoryStages.id)
          .for("update")
      ).map((head) => [head.id, head]),
    );
    for (const p of all) {
      const head = lockedHeads.get(p.head.id);
      if (
        !head ||
        head.ownerTaskId !== input.ownerTaskId ||
        head.revision !== p.head.revision ||
        !active.includes(head.status as "pending" | "conflict")
      )
        throw new StageDriftError();
    }
    const createdSeqs = new Set(
      unit.filter((p) => p.proposal !== null && p.current.memory === null).map((p) => p.head.seq),
    );
    const headSeqs = [...new Set(all.map((p) => p.head.seq))];
    const destinations = await currentDestinations(
      tx as never as AppDb,
      first.projectId,
      [
        ...new Set([
          ...headSeqs,
          ...unit.flatMap((p) =>
            p.references.map((r) => r.seq).filter((seq) => !createdSeqs.has(seq)),
          ),
        ]),
      ],
      first.destination,
    );
    for (const p of all) {
      const current = destinationAt(destinations, p.head.seq);
      if (
        current.token !== p.current.token ||
        !sameFields(snapshot(current.memory), snapshot(p.current.memory))
      )
        throw new StageDriftError();
    }
    const sharedRows = new Map<string, boolean>();
    for (const p of all)
      if (p.current.memory?.stageId === null) sharedRows.set(p.current.memory.id, true);
    for (const p of unit)
      for (const ref of p.references) {
        if (createdSeqs.has(ref.seq)) continue;
        const target = destinationAt(destinations, ref.seq);
        if (
          !target.memory ||
          unit.some((deleted) => deleted.head.seq === ref.seq && deleted.proposal === null)
        )
          throw new StageDriftError();
        if (target.memory.stageId === null && !sharedRows.has(target.memory.id))
          sharedRows.set(target.memory.id, false);
      }
    await lockSharedMemories(tx, sharedRows);
    // Re-read destination versions after waiting on their memory locks.
    const relocked = await currentDestinations(
      tx as never as AppDb,
      first.projectId,
      headSeqs,
      first.destination,
    );
    for (const p of all)
      if (destinationAt(relocked, p.head.seq).token !== p.current.token)
        throw new StageDriftError();
    const deleting = new Set(unit.filter((p) => p.proposal === null).map((p) => p.head.seq));
    for (const p of unit.filter((p) => p.proposal === null)) {
      const inbound = await effectiveMemoryInbound(
        tx,
        p.projectId,
        p.head.seq,
        p.destination === "shared" ? [] : [p.destination.goalTaskId],
      );
      if (inbound.some((seq) => !deleting.has(seq))) throw new StageDriftError();
    }
    const written = new Map<number, { id: string; version: string }>();
    const created: (typeof memories.$inferInsert)[] = [];
    const sharedUpdates: { id: string; body: MemoryStageSnapshot }[] = [];
    const goalWrites = new GoalOverlayWrites();
    // Insert the complete SCC before writing any FK-backed reference edges.
    for (const p of unit.filter((p) => p.proposal !== null)) {
      const body = p.proposal;
      if (!body) continue;
      if (p.destination === "shared") {
        const id = p.current.memory?.id ?? ulid();
        if (p.current.memory) sharedUpdates.push({ id, body });
        else
          created.push({
            id,
            projectId: p.projectId,
            seq: p.head.seq,
            description: body.description,
            content: body.content,
            kindId: body.kindId,
            visibility: body.visibility,
          });
        written.set(p.head.seq, { id, version: String((p.current.memory?.version ?? 0) + 1) });
      } else {
        const goalHead = p.current.head;
        const id = goalHead?.id ?? ulid();
        const revision = (goalHead?.revision ?? 0) + 1;
        const op = p.current.memory === null ? ("create" as const) : ("update" as const);
        const values = {
          description: body.description,
          content: body.content,
          kindId: body.kindId,
          visibility: body.visibility,
          references: p.references,
          status: "pending" as const,
          conflict: null,
          revision,
          descriptionEmbedding: p.index?.descriptionVector ?? null,
          indexDigest: p.settingsDigest,
          updatedAt: new Date(),
        };
        if (goalHead)
          goalWrites.updates.push({ ...values, id, op: goalHead.op === "create" ? "create" : op });
        else
          goalWrites.inserts.push({
            ...values,
            op,
            id,
            projectId: p.projectId,
            ownerTaskId: p.destination.goalTaskId,
            seq: p.head.seq,
            memoryId: p.current.memory?.id,
            baseKind: p.current.memory ? "shared" : "none",
            baseVersion: p.current.memory?.version,
            baseDescription: p.current.memory?.description,
            baseContent: p.current.memory?.content,
            baseKindId: p.current.memory?.kindId,
            baseVisibility: p.current.memory?.visibility,
          });
        goalWrites.rechunked.push(id);
        if (p.index?.chunks.length)
          goalWrites.chunks.push(...p.index.chunks.map((c) => ({ ...c, id: ulid(), stageId: id })));
        goalWrites.contributions.push({
          goalStageId: id,
          originStageId: p.head.id,
          originTaskId: input.ownerTaskId,
        });
        goalWrites.changelog.push({
          id: ulid(),
          projectId: p.projectId,
          seq: p.head.seq,
          stageId: id,
          stagedGoalTaskId: p.destination.goalTaskId,
          status: "pending",
          taskId: p.destination.goalTaskId,
          action: goalHead ? "memory-updated" : "memory-created",
          rationale: "Accepted child memory contribution",
          diff: {
            type: "memory",
            content: { old: p.current.memory?.content ?? null, new: body.content },
            description: { old: p.current.memory?.description ?? null, new: body.description },
          },
        });
        written.set(p.head.seq, { id, version: `s${id}.${String(revision)}` });
      }
    }
    for (const p of unit) {
      if (p.destination === "shared" || p.proposal) continue;
      const old = p.current.head;
      const id = old?.id ?? ulid();
      const revision = (old?.revision ?? 0) + 1;
      if (old) goalWrites.deletes.push({ id, revision });
      else
        goalWrites.inserts.push({
          id,
          projectId: p.projectId,
          ownerTaskId: p.destination.goalTaskId,
          cycle: p.head.cycle,
          seq: p.head.seq,
          op: "delete",
          baseKind: "shared",
          memoryId: p.current.memory?.id,
          baseVersion: p.current.memory?.version,
          baseDescription: p.current.memory?.description,
          baseContent: p.current.memory?.content,
          baseKindId: p.current.memory?.kindId,
          baseVisibility: p.current.memory?.visibility,
          description: p.head.description,
          content: p.head.content,
          kindId: p.head.kindId,
          visibility: p.head.visibility,
        });
      goalWrites.rechunked.push(id);
      goalWrites.contributions.push({
        goalStageId: id,
        originStageId: p.head.id,
        originTaskId: input.ownerTaskId,
      });
    }
    await updateSharedMemories(tx, sharedUpdates);
    if (created.length) await tx.insert(memories).values(created);
    if (first.destination !== "shared")
      await writeGoalOverlays(tx, first.destination.goalTaskId, goalWrites);
    const settlements: Settlement[] = [];
    if (first.destination === "shared") {
      const writes = unit.filter((p) => p.proposal !== null && written.has(p.head.seq));
      const rewritten = writes.flatMap((p) => (p.current.memory ? [p.current.memory.id] : []));
      if (rewritten.length)
        await tx.delete(memoryConnections).where(inArray(memoryConnections.fromMemory, rewritten));
      const connections = writes.flatMap((p) => {
        const fromMemory = written.get(p.head.seq)?.id ?? "";
        return p.references.map((ref) => {
          const toMemory =
            written.get(ref.seq)?.id ?? destinationAt(destinations, ref.seq).memory?.id;
          if (!toMemory) throw new StageDriftError();
          return { id: ulid(), fromMemory, toMemory, label: ref.label, position: ref.position };
        });
      });
      if (connections.length) await tx.insert(memoryConnections).values(connections);
      await applyMemoryIndexes(
        tx,
        first.projectId,
        writes.flatMap((p) => {
          const target = written.get(p.head.seq);
          return p.index && target
            ? [{ memoryId: target.id, index: p.index, existing: p.current.memory !== null }]
            : [];
        }),
      );
      const deleted = unit.flatMap((p) =>
        p.proposal === null && p.current.memory ? [p.current.memory.id] : [],
      );
      if (deleted.length) {
        await recordMemoryGraphChunkRemoval(tx, first.projectId, deleted);
        await tx.delete(memories).where(inArray(memories.id, deleted));
      }
      if (
        deleted.length > 0 ||
        writes.some((p) => p.proposal?.description !== p.current.memory?.description)
      )
        collectProjectMemoryPublication(tx, first.projectId);
    }
    for (const p of unit) {
      const body = p.proposal,
        target = written.get(p.head.seq);
      settlements.push({
        prepared: p,
        applied: body && target ? { ...body, version: target.version } : null,
        memoryId: p.destination === "shared" ? (target?.id ?? null) : undefined,
      });
    }
    const noopContributions = noops.flatMap((p) =>
      p.destination !== "shared" && p.current.head
        ? [
            {
              goalStageId: p.current.head.id,
              originStageId: p.head.id,
              originTaskId: input.ownerTaskId,
            },
          ]
        : [],
    );
    if (noopContributions.length)
      await tx.insert(memoryStageContributions).values(noopContributions).onConflictDoNothing();
    for (const p of noops)
      settlements.push({
        prepared: p,
        applied: snapshot(p.current.memory),
        memoryId: p.destination === "shared" ? (p.current.memory?.id ?? null) : undefined,
      });
    await settleAll(tx, input.ownerTaskId, first.destination, settlements);
    await retractObsoleteMemoryConflictNotices(tx, input.ownerTaskId);
    await stageApplyHooks.beforePhaseBCommit?.(unitIndex);
  });
}
export async function publishTaskMemoryHeads(
  db: AppDb,
  input: PublishTaskMemoryHeadsInput,
): Promise<{ status: "applied" } | { status: "conflict"; conflicts: ConflictedHead[] }> {
  // Committed shared units arm the project's graph refresh once, after the last
  // unit. Their dirty rows are durable, so a failed publication that skips the
  // arm leaves them to `recoverMemoryGraphWork`.
  const graph: { projectId?: string } = {};
  const published = await publishUnits(db, input, (projectId) => {
    graph.projectId = projectId;
  });
  if (graph.projectId !== undefined) await armMemoryGraphWork(db, graph.projectId);
  return published;
}
function publishUnits(
  db: AppDb,
  input: PublishTaskMemoryHeadsInput,
  onSharedUnit: (projectId: string) => void,
): Promise<{ status: "applied" } | { status: "conflict"; conflicts: ConflictedHead[] }> {
  return withMemoryWorkPermit(async () => {
    let accepted = input.accepted,
      noops = input.noops;
    let unitIndex = 0;
    for (let attempts = 0; attempts < 8; attempts++) {
      const units: { unit: PreparedHead[]; noops: PreparedHead[] }[] = [];
      // No-op settlement has the same bounded lock/lease footprint as corpus writes.
      for (let offset = 0; offset < noops.length; offset += 16)
        units.push({ unit: [], noops: noops.slice(offset, offset + 16) });
      units.push(...memoryPublicationUnits(accepted).map((unit) => ({ unit, noops: [] })));
      try {
        for (const publication of units) {
          await publishUnit(db, input, publication.unit, publication.noops, unitIndex);
          const published = publication.unit[0];
          if (published?.destination === "shared") onSharedUnit(published.projectId);
          noops = noops.filter((p) => !publication.noops.includes(p));
          accepted = accepted.filter((p) => !publication.unit.includes(p));
          await stageApplyHooks.betweenUnits?.(unitIndex++);
          await keepLease(input.lease);
        }
        return { status: "applied" };
      } catch (error) {
        if (!(error instanceof StageDriftError)) throw error;
        const remaining = [...accepted, ...noops];
        const analysis = await analyze(db, {
          ownerTaskId: input.ownerTaskId,
          destination: input.destination,
          lease: input.lease,
          mode: remaining[0]?.mode,
          manifest: remaining.map((p) => ({ stageId: p.head.id, revision: p.head.revision })),
        });
        if (analysis.conflicts.length) return { status: "conflict", conflicts: analysis.conflicts };
        accepted = analysis.accepted;
        noops = analysis.noops;
      }
    }
    throw new StageDriftError();
  });
}
/** Whether the task owns a pending or conflicted memory stage head. */
export function unsettledHeadsExistSql(db: Tx | AppDb, taskId: string) {
  return sql<boolean>`exists (${db
    .select({ id: memoryStages.id })
    .from(memoryStages)
    .where(and(eq(memoryStages.ownerTaskId, taskId), inArray(memoryStages.status, [...active])))})`;
}

export async function hasUnsettledHeads(tx: Tx | AppDb, taskId: string): Promise<boolean> {
  const [head] = await tx
    .select({ id: memoryStages.id })
    .from(memoryStages)
    .where(and(eq(memoryStages.ownerTaskId, taskId), inArray(memoryStages.status, [...active])))
    .limit(1);
  return head !== undefined;
}

export type MemoryClosureStamp =
  | { kind: "abandoned"; stamp: string }
  | { kind: "error_archived"; stamp: string }
  | { kind: "success"; stamp: string };
export async function memoryClosureMatches(
  tx: Tx | AppDb,
  taskId: string,
  closureStamp: MemoryClosureStamp,
): Promise<boolean> {
  const [task] = await tx
    .select({
      archived: tasks.errorArchivedAt,
      phase: taskStates.phase,
      outcome: taskStates.outcome,
      closed: taskStates.phaseChangedAt,
    })
    .from(tasks)
    .innerJoin(taskStates, eq(tasks.id, taskStates.taskId))
    .where(eq(tasks.id, taskId));
  if (task?.phase !== "closed") return false;
  if (closureStamp.kind === "error_archived")
    return task.outcome === "error" && task.archived?.toISOString() === closureStamp.stamp;
  return (
    task.outcome === (closureStamp.kind === "success" ? "success" : "abandoned") &&
    task.closed.toISOString() === closureStamp.stamp
  );
}
export async function discardTaskMemoryHeads(
  db: AppDb,
  input: {
    taskId: string;
    closureStamp: MemoryClosureStamp;
    assertOwner?: (tx: Tx) => Promise<void>;
    lease?: MemoryApplicationLease;
  },
): Promise<void> {
  if (input.closureStamp.kind === "success") return;
  for (;;) {
    await input.lease?.renew();
    const count = await db.transaction(async (tx) => {
      await lockOwners(tx, input.taskId, "shared");
      if (!(await memoryClosureMatches(tx, input.taskId, input.closureStamp))) return 0;
      await input.assertOwner?.(tx);
      const heads = await tx
        .select()
        .from(memoryStages)
        .where(
          and(
            eq(memoryStages.ownerTaskId, input.taskId),
            inArray(memoryStages.status, [...active]),
          ),
        )
        .orderBy(memoryStages.id)
        .limit(500)
        .for("update");
      await tx
        .update(memoryChangelog)
        .set({ status: "discarded" })
        .where(eq(memoryChangelog.stagedGoalTaskId, input.taskId));
      if (!heads.length) {
        await retractObsoleteMemoryConflictNotices(tx, input.taskId);
        await armMemoryRetentionAfterPinRelease(tx, input.taskId);
        return 0;
      }
      await input.assertOwner?.(tx);
      const ids = heads.map((h) => h.id);
      await tx
        .update(memoryStages)
        .set({
          status: "discarded",
          settledAt: new Date(),
          settleReason: input.closureStamp.kind,
          revision: sql`${memoryStages.revision}+1`,
          updatedAt: new Date(),
        })
        .where(and(inArray(memoryStages.id, ids), inArray(memoryStages.status, [...active])));
      await tx
        .update(memoryChangelog)
        .set({ status: "discarded" })
        .where(and(inArray(memoryChangelog.stageId, ids), eq(memoryChangelog.status, "pending")));
      await retractObsoleteMemoryConflictNotices(tx, input.taskId);
      await armMemoryRetentionAfterPinRelease(tx, input.taskId);
      const first = heads[0];
      if (first) collectMemoryChangesPublication(tx, first.projectId, [input.taskId]);
      await input.assertOwner?.(tx);
      return heads.length;
    });
    if (count < 500) return;
  }
}
