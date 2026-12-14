/**
 * Tests for computeMemoryHealth — memory gardening health signals.
 *
 * All tests use PGlite (in-process Postgres + pgvector). Each test gets
 * its own DB instance via createTestDatabase/destroyTestDatabase.
 *
 * Vector strategy:
 *  - VEC_A   = rotVec(0)           → [1, 0, …]
 *  - VEC_B   = rotVec(acos(0.85))  → cosine(A,B) = 0.85  > 0.78 threshold
 *  - VEC_C   = rotVec(acos(0.998)) → cosine(A,C) = 0.998 >> threshold
 *
 * cosine(B,C) ≈ 0.998·0.85 + 0.0632·0.5268 ≈ 0.8816
 *
 * With three embedding memories A/B/C:
 *  sorted nearest-dup cosines = [0.8816, 0.998, 0.998]
 *  pctl(50) = 0.998   → A and C get mergeReview, B does not.
 */
import { describe, expect, it } from "vitest";
import { ulid } from "ulid";
import { eq } from "drizzle-orm";
import { MEMORY_CALL_RETENTION_FACTOR } from "@/server/db/analytics-archive";
import {
  memories,
  memoryCalls,
  memoryConnections,
  memoryKinds,
  MEMORY_VISIBILITY_ALL,
  projects,
  tasks,
} from "@/server/db/schema";
import { computeMemoryHealth } from "@/server/engine/memory/health";
import { UNC_KIND_NAME } from "@/server/engine/prompts/unc";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import {
  DAY_MS,
  RETENTION_NOW,
  retainArchivedTask,
  seedArchivedRetentionTask,
  shifted,
} from "../helpers/task-retention-due-work";

// ── Vector helpers ─────────────────────────────────────────────────────────────

/** Unit vector at angle theta in the (axis0, axis1) plane of R^384. */
function rotVec(theta: number): number[] {
  const v = new Array(384).fill(0) as number[];
  v[0] = Math.cos(theta);
  v[1] = Math.sin(theta);
  return v;
}

const VEC_A = rotVec(0);
const VEC_B = rotVec(Math.acos(0.85)); // cosine(A,B)≈0.85
const VEC_C = rotVec(Math.acos(0.998)); // cosine(A,C)≈0.998

// ── Seeding helpers ────────────────────────────────────────────────────────────

async function seedKind(db: TestDb, projectId: string): Promise<string> {
  const kindId = ulid();
  await db.insert(memoryKinds).values({
    id: kindId,
    projectId,
    name: "general",
    description: "General.",
  });
  return kindId;
}

async function seedMemory(
  db: TestDb,
  projectId: string,
  kindId: string,
  seq: number,
  opts: { embedding?: number[]; readOnly?: boolean } = {},
): Promise<string> {
  const id = ulid();
  const now = new Date();
  await db.insert(memories).values({
    id,
    projectId,
    seq,
    description: `memory ${String(seq)}`,
    kindId,
    content: `content ${String(seq)}`,
    readOnly: opts.readOnly ?? false,
    visibility: MEMORY_VISIBILITY_ALL,
    createdByAgentId: null,
    createdAt: now,
    updatedAt: now,
    descriptionEmbedding: opts.embedding ?? null,
  });
  return id;
}

async function seedConnection(
  db: TestDb,
  fromId: string,
  toId: string,
  position: number,
): Promise<void> {
  await db.insert(memoryConnections).values({
    id: ulid(),
    fromMemory: fromId,
    toMemory: toId,
    position,
    createdAt: new Date(),
  });
}

/** A `memory_calls` row of `taskId`, attributed to its project unless `projectId` names another. */
async function seedMemoryCall(
  db: TestDb,
  taskId: string,
  agentId: number,
  call: { tool: string; memorySeq?: number; resultSeqs?: number[]; projectId?: string },
  createdAt: Date,
): Promise<void> {
  const [task] = await db
    .select({ projectId: tasks.projectId })
    .from(tasks)
    .where(eq(tasks.id, taskId));
  await db.insert(memoryCalls).values({
    eventId: ulid(),
    projectId: call.projectId ?? task?.projectId ?? "",
    taskId,
    agentId,
    tool: call.tool,
    memorySeq: call.memorySeq ?? null,
    resultSeqs: call.resultSeqs ?? null,
    createdAt,
  });
}

async function seedReadEvent(
  db: TestDb,
  taskId: string,
  agentId: number,
  memSeq: number,
  createdAt: Date,
  projectId?: string,
): Promise<void> {
  await seedMemoryCall(
    db,
    taskId,
    agentId,
    { tool: "get_memory", memorySeq: memSeq, projectId },
    createdAt,
  );
}

async function seedSearchHitEvent(
  db: TestDb,
  taskId: string,
  agentId: number,
  resultSeqs: number[],
  createdAt: Date,
  projectId?: string,
): Promise<void> {
  await seedMemoryCall(
    db,
    taskId,
    agentId,
    { tool: "memory_search", resultSeqs, projectId },
    createdAt,
  );
}

// ── Tests ──────────────────────────────────────────────────────────────────────

describe("computeMemoryHealth", () => {
  it("returns [] for a project with no indexable memories", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { projectId } = await scaffoldTask(db);
      const result = await computeMemoryHealth(db, projectId);
      expect(result).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("excludes unc and readOnly memories", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { projectId } = await scaffoldTask(db);
      const generalKindId = await seedKind(db, projectId);

      // unc kind memory
      const uncKindId = ulid();
      await db.insert(memoryKinds).values({
        id: uncKindId,
        projectId,
        name: UNC_KIND_NAME,
        description: "System guidance.",
      });
      await seedMemory(db, projectId, uncKindId, 1, {});

      // readOnly general memory
      await seedMemory(db, projectId, generalKindId, 2, { readOnly: true });

      // One indexable memory
      await seedMemory(db, projectId, generalKindId, 3);

      const result = await computeMemoryHealth(db, projectId);
      // Only seq=3 should be included
      expect(result).toHaveLength(1);
      expect(result[0]?.seq).toBe(3);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("orphan flag: set when degree=0", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { projectId } = await scaffoldTask(db);
      const kindId = await seedKind(db, projectId);
      await seedMemory(db, projectId, kindId, 1);

      const [row] = await computeMemoryHealth(db, projectId);
      expect(row?.flags.orphan).toBe(true);
      expect(row?.degree).toBe(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("orphan flag: cleared when memory has connections", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { projectId } = await scaffoldTask(db);
      const kindId = await seedKind(db, projectId);
      const m1 = await seedMemory(db, projectId, kindId, 1);
      const m2 = await seedMemory(db, projectId, kindId, 2);
      await seedConnection(db, m1, m2, 1);

      const result = await computeMemoryHealth(db, projectId);
      for (const row of result) {
        expect(row.flags.orphan).toBe(false);
        expect(row.degree).toBeGreaterThanOrEqual(1);
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("cold flag: set when reads≤2 and searchHits≤5", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { projectId, taskId, coordinator } = await scaffoldTask(db);
      const kindId = await seedKind(db, projectId);
      await seedMemory(db, projectId, kindId, 1);

      // 1 read + 3 search hits → still cold
      await seedReadEvent(db, taskId, coordinator.id, 1, new Date());
      await seedSearchHitEvent(db, taskId, coordinator.id, [1], new Date());
      await seedSearchHitEvent(db, taskId, coordinator.id, [1], new Date());
      await seedSearchHitEvent(db, taskId, coordinator.id, [1], new Date());

      const [row] = await computeMemoryHealth(db, projectId);
      expect(row?.flags.cold).toBe(true);
      expect(row?.reads).toBe(1);
      expect(row?.searchHits).toBe(3);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("cold flag: cleared when reads>2", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { projectId, taskId, coordinator } = await scaffoldTask(db);
      const kindId = await seedKind(db, projectId);
      await seedMemory(db, projectId, kindId, 1);

      // 3 reads > 2 → not cold
      for (let i = 0; i < 3; i++) {
        await seedReadEvent(db, taskId, coordinator.id, 1, new Date());
      }

      const [row] = await computeMemoryHealth(db, projectId);
      expect(row?.flags.cold).toBe(false);
      expect(row?.reads).toBe(3);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("cold flag: cleared when searchHits>5", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { projectId, taskId, coordinator } = await scaffoldTask(db);
      const kindId = await seedKind(db, projectId);
      await seedMemory(db, projectId, kindId, 1);

      // 6 search hits > 5 → not cold
      for (let i = 0; i < 6; i++) {
        await seedSearchHitEvent(db, taskId, coordinator.id, [1], new Date());
      }

      const [row] = await computeMemoryHealth(db, projectId);
      expect(row?.flags.cold).toBe(false);
      expect(row?.searchHits).toBe(6);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("dead flag: set when orphan+cold and no nearby dup (no embedding)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { projectId } = await scaffoldTask(db);
      const kindId = await seedKind(db, projectId);
      // No embedding → nearestDup = null → dead
      await seedMemory(db, projectId, kindId, 1);

      const [row] = await computeMemoryHealth(db, projectId);
      expect(row?.flags.dead).toBe(true);
      expect(row?.flags.orphan).toBe(true);
      expect(row?.flags.cold).toBe(true);
      expect(row?.nearestDup).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("dead flag: cleared when orphan+cold but has a nearby dup (cosine≥threshold)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { projectId } = await scaffoldTask(db);
      const kindId = await seedKind(db, projectId);
      // VEC_A and VEC_B: cosine≈0.85 > 0.78 → NOT dead
      await seedMemory(db, projectId, kindId, 1, { embedding: VEC_A });
      await seedMemory(db, projectId, kindId, 2, { embedding: VEC_B });

      const result = await computeMemoryHealth(db, projectId);
      for (const row of result) {
        expect(row.flags.dead).toBe(false);
        expect(row.flags.orphan).toBe(true); // still orphan — no connections
        const dup = row.nearestDup;
        if (!dup) throw new Error("expected nearestDup to be set");
        expect(dup.cosine).toBeGreaterThan(0.78);
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("foundational flag: degree≥4 suppresses all other flags", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { projectId } = await scaffoldTask(db);
      const kindId = await seedKind(db, projectId);

      // M_main: will have 4 outgoing connections → degree=4 → foundational
      const mMain = await seedMemory(db, projectId, kindId, 1);
      // 4 targets
      const targets = await Promise.all([
        seedMemory(db, projectId, kindId, 2),
        seedMemory(db, projectId, kindId, 3),
        seedMemory(db, projectId, kindId, 4),
        seedMemory(db, projectId, kindId, 5),
      ]);
      for (const [i, target] of targets.entries()) {
        await seedConnection(db, mMain, target, i + 1);
      }

      const result = await computeMemoryHealth(db, projectId);
      const main = result.find((r) => r.seq === 1);
      if (!main) throw new Error("main memory not found in health results");
      expect(main.flags.foundational).toBe(true);
      expect(main.flags.orphan).toBe(false);
      expect(main.flags.cold).toBe(false);
      expect(main.flags.dead).toBe(false);
      expect(main.flags.linkSuggested).toBe(false);
      expect(main.flags.mergeReview).toBe(false);
      expect(main.degree).toBe(4);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("foundational flag: searchHits≥20 suppresses all other flags", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { projectId, taskId, coordinator } = await scaffoldTask(db);
      const kindId = await seedKind(db, projectId);
      await seedMemory(db, projectId, kindId, 1);

      // 20 search hits → foundational
      for (let i = 0; i < 20; i++) {
        await seedSearchHitEvent(db, taskId, coordinator.id, [1], new Date());
      }

      const [row] = await computeMemoryHealth(db, projectId);
      expect(row?.flags.foundational).toBe(true);
      expect(row?.flags.orphan).toBe(false);
      expect(row?.flags.cold).toBe(false);
      expect(row?.flags.dead).toBe(false);
      expect(row?.flags.linkSuggested).toBe(false);
      expect(row?.flags.mergeReview).toBe(false);
      expect(row?.searchHits).toBe(20);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("linkSuggested: set for near-dup pair not yet linked", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { projectId } = await scaffoldTask(db);
      const kindId = await seedKind(db, projectId);

      // VEC_A and VEC_B: cosine≈0.85 > 0.78 threshold, no connection
      await seedMemory(db, projectId, kindId, 1, { embedding: VEC_A });
      await seedMemory(db, projectId, kindId, 2, { embedding: VEC_B });

      const result = await computeMemoryHealth(db, projectId);
      const r1 = result.find((r) => r.seq === 1);
      const r2 = result.find((r) => r.seq === 2);
      expect(r1?.flags.linkSuggested).toBe(true);
      expect(r1?.linkSuggestedTarget).toBe(2);
      expect(r2?.flags.linkSuggested).toBe(true);
      expect(r2?.linkSuggestedTarget).toBe(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("linkSuggested: cleared when pair is already linked", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { projectId } = await scaffoldTask(db);
      const kindId = await seedKind(db, projectId);

      const m1 = await seedMemory(db, projectId, kindId, 1, { embedding: VEC_A });
      const m2 = await seedMemory(db, projectId, kindId, 2, { embedding: VEC_B });

      // Add connection — pair is already linked
      await seedConnection(db, m1, m2, 1);

      const result = await computeMemoryHealth(db, projectId);
      const r1 = result.find((r) => r.seq === 1);
      const r2 = result.find((r) => r.seq === 2);
      expect(r1?.flags.linkSuggested).toBe(false);
      expect(r1?.linkSuggestedTarget).toBeNull();
      expect(r2?.flags.linkSuggested).toBe(false);
      expect(r2?.linkSuggestedTarget).toBeNull();
      // nearestDup is still present — just not turned into a suggestion
      expect(r1?.nearestDup).not.toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("mergeReview: flagged for pair at/above pctl(mergePercentile) cutoff", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { projectId } = await scaffoldTask(db);
      const kindId = await seedKind(db, projectId);

      // Three memories: A, B (cosine≈0.85 to A), C (cosine≈0.998 to A)
      // sorted nearest-dup cosines: [~0.882, 0.998, 0.998]
      // pctl(50) → 0.998 → only A and C get mergeReview (B does not)
      await seedMemory(db, projectId, kindId, 1, { embedding: VEC_A });
      await seedMemory(db, projectId, kindId, 2, { embedding: VEC_B });
      await seedMemory(db, projectId, kindId, 3, { embedding: VEC_C });

      const result = await computeMemoryHealth(db, projectId, { mergePercentile: 50 });
      const rA = result.find((r) => r.seq === 1);
      const rB = result.find((r) => r.seq === 2);
      const rC = result.find((r) => r.seq === 3);

      // A and C are nearest dups with cosine≈0.998 → at/above pctl(50)=0.998 → mergeReview
      expect(rA?.flags.mergeReview).toBe(true);
      expect(rC?.flags.mergeReview).toBe(true);
      // B's nearest dup cosine≈0.882 < 0.998 → NOT mergeReview
      expect(rB?.flags.mergeReview).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("nearestDup: shape is {seq, cosine} with expected values", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { projectId } = await scaffoldTask(db);
      const kindId = await seedKind(db, projectId);

      await seedMemory(db, projectId, kindId, 10, { embedding: VEC_A });
      await seedMemory(db, projectId, kindId, 20, { embedding: VEC_C });

      const result = await computeMemoryHealth(db, projectId);
      const r10 = result.find((r) => r.seq === 10);
      const r20 = result.find((r) => r.seq === 20);

      // seq=10's nearest is seq=20 (only other memory with embedding)
      expect(r10?.nearestDup).not.toBeNull();
      expect(r10?.nearestDup?.seq).toBe(20);
      expect(r10?.nearestDup?.cosine).toBeCloseTo(0.998, 2);

      // seq=20's nearest is seq=10
      expect(r20?.nearestDup?.seq).toBe(10);
      expect(r20?.nearestDup?.cosine).toBeCloseTo(0.998, 2);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("reads, searchHits, lastReadAt cover 5× task retention, inclusive at the cutoff", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { projectId, taskId, coordinator } = await scaffoldTask(db);
      await db
        .update(projects)
        .set({ taskDataRetentionDays: 30 })
        .where(eq(projects.id, projectId));
      const kindId = await seedKind(db, projectId);
      await seedMemory(db, projectId, kindId, 5);

      const cutoff = shifted(-MEMORY_CALL_RETENTION_FACTOR * 30 * DAY_MS);
      const expired = new Date(cutoff.getTime() - 1);
      const latest = shifted(-DAY_MS);
      await seedReadEvent(db, taskId, coordinator.id, 5, expired);
      await seedReadEvent(db, taskId, coordinator.id, 5, cutoff);
      await seedReadEvent(db, taskId, coordinator.id, 5, latest);
      await seedSearchHitEvent(db, taskId, coordinator.id, [5], expired);
      await seedSearchHitEvent(db, taskId, coordinator.id, [5], cutoff);

      const [row] = await computeMemoryHealth(db, projectId, { now: RETENTION_NOW });
      expect(row).toMatchObject({ reads: 2, searchHits: 1, lastReadAt: latest });

      await db
        .update(projects)
        .set({ taskDataRetentionDays: null })
        .where(eq(projects.id, projectId));
      const [all] = await computeMemoryHealth(db, projectId, { now: RETENTION_NOW });
      expect(all).toMatchObject({ reads: 3, searchHits: 2, lastReadAt: latest });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("health inputs and flags are unchanged after task data retention deletes the reading task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { projectId, taskId, coordinator } = await seedArchivedRetentionTask(db);
      const kindId = await seedKind(db, projectId);
      await seedMemory(db, projectId, kindId, 1);
      await seedMemory(db, projectId, kindId, 2);

      const t = shifted(-40 * DAY_MS);
      // seq 1: two reads stays cold/dead; seq 2: three reads stays non-cold.
      for (let i = 0; i < 2; i++) await seedReadEvent(db, taskId, coordinator.id, 1, t);
      for (let i = 0; i < 3; i++) await seedReadEvent(db, taskId, coordinator.id, 2, t);
      await seedSearchHitEvent(db, taskId, coordinator.id, [1, 2], t);

      const health = () => computeMemoryHealth(db, projectId, { now: RETENTION_NOW });
      const before = await health();
      expect(before.map((h) => [h.seq, h.reads, h.searchHits, h.flags.cold, h.flags.dead])).toEqual(
        [
          [1, 2, 1, true, true],
          [2, 3, 1, false, false],
        ],
      );

      await retainArchivedTask(db, taskId);

      expect(await health()).toEqual(before);

      // Calls of the deleted task follow the same window without relying on pruning.
      const cutoff = shifted(-MEMORY_CALL_RETENTION_FACTOR * 30 * DAY_MS);
      await seedReadEvent(db, taskId, coordinator.id, 1, cutoff, projectId);
      await seedReadEvent(db, taskId, coordinator.id, 1, new Date(cutoff.getTime() - 1), projectId);
      expect((await health()).find((h) => h.seq === 1)?.reads).toBe(3);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("counts calls on the project's memories from any task, and none on another project's", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const host = await scaffoldTask(db);
      const linked = await scaffoldTask(db, { accountId: host.accountId, userId: host.userId });
      const hostKind = await seedKind(db, host.projectId);
      const linkedKind = await seedKind(db, linked.projectId);
      await seedMemory(db, host.projectId, hostKind, 1);
      await seedMemory(db, linked.projectId, linkedKind, 1);
      const at = shifted(-DAY_MS);
      // The host task reads and finds the linked project's seq 1 twice.
      for (let i = 0; i < 2; i++)
        await seedReadEvent(db, host.taskId, host.coordinator.id, 1, at, linked.projectId);
      await seedSearchHitEvent(db, host.taskId, host.coordinator.id, [1], at, linked.projectId);
      // The host search page held none of the host's memories.
      await seedSearchHitEvent(db, host.taskId, host.coordinator.id, [], at);

      const [hostRow] = await computeMemoryHealth(db, host.projectId, { now: RETENTION_NOW });
      expect(hostRow).toMatchObject({ seq: 1, reads: 0, searchHits: 0, lastReadAt: null });
      const [linkedRow] = await computeMemoryHealth(db, linked.projectId, { now: RETENTION_NOW });
      expect(linkedRow).toMatchObject({ seq: 1, reads: 2, searchHits: 1, lastReadAt: at });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("memories without embedding have nearestDup=null", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { projectId } = await scaffoldTask(db);
      const kindId = await seedKind(db, projectId);
      // Two memories: one with embedding, one without
      await seedMemory(db, projectId, kindId, 1, { embedding: VEC_A });
      await seedMemory(db, projectId, kindId, 2); // no embedding

      const result = await computeMemoryHealth(db, projectId);
      const r1 = result.find((r) => r.seq === 1);
      const r2 = result.find((r) => r.seq === 2);

      // seq=1 has embedding but seq=2 does not, so seq=1 finds no partner with embedding
      // (LATERAL requires m2.description_embedding IS NOT NULL)
      // Actually seq=1 IS the only memory with an embedding so no nearest dup
      expect(r1?.nearestDup).toBeNull();
      // seq=2 has no embedding → nearestDupById will have no entry for it
      expect(r2?.nearestDup).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
