/**
 * Tests for loadGardeningCandidates — memory gardening dream-phase candidates.
 *
 * Strategy:
 *  - "Dead" memories (orphan+cold+no nearby dup) get a rotating prune slot.
 *  - Changelog-touched memories with linkSuggested/mergeReview flags become
 *    link/merge candidates.
 *  - Results are capped to `limit` (default 3), prune slot first.
 */
import { describe, expect, it } from "vitest";
import { ulid } from "ulid";
import {
  events,
  memories,
  memoryChangelog,
  memoryConnections,
  memoryKinds,
  MEMORY_VISIBILITY_ALL,
} from "@/server/db/schema";
import { loadGardeningCandidates } from "@/server/engine/memory/dream-metrics";
import { countProjectDreams } from "@/server/engine/memory/health";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { retainArchivedTask, seedArchivedRetentionTask } from "../helpers/task-retention-due-work";

// ── Vector helpers ─────────────────────────────────────────────────────────────

function rotVec(theta: number): number[] {
  const v = new Array(384).fill(0) as number[];
  v[0] = Math.cos(theta);
  v[1] = Math.sin(theta);
  return v;
}

// cosine(VEC_LINK_A, VEC_LINK_B) ≈ 0.85 > 0.78 threshold → linkSuggested
const VEC_LINK_A = rotVec(0);
const VEC_LINK_B = rotVec(Math.acos(0.85));

// cosine(VEC_MERGE_A, VEC_MERGE_B) ≈ 0.998 >> threshold
// When these two are the only memories with embeddings, pctl(50) = 0.998 → mergeReview
const VEC_MERGE_A = rotVec(0.002); // almost identical to rotVec(0) — cosine≈0.998
const VEC_MERGE_B = rotVec(Math.acos(0.998));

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
  description = `memory ${String(seq)}`,
  embedding?: number[],
): Promise<string> {
  const id = ulid();
  const now = new Date();
  await db.insert(memories).values({
    id,
    projectId,
    seq,
    description,
    kindId,
    content: `content ${String(seq)}`,
    readOnly: false,
    visibility: MEMORY_VISIBILITY_ALL,
    createdByAgentId: null,
    createdAt: now,
    updatedAt: now,
    descriptionEmbedding: embedding ?? null,
  });
  return id;
}

async function seedChangelogEntry(
  db: TestDb,
  taskId: string,
  agentId: number,
  memoryId: string,
  createdAt: Date,
): Promise<void> {
  await db.insert(memoryChangelog).values({
    id: ulid(),
    memoryId,
    taskId,
    agentId,
    action: "memory-updated",
    diff: null,
    rationale: "test",
    createdAt,
  });
}

async function seedDreamingEvent(
  db: TestDb,
  taskId: string,
  agentId: number,
  createdAt: Date,
): Promise<void> {
  await db.insert(events).values({
    id: ulid(),
    taskId,
    agentId,
    eventType: "AgentDreamingStarted",
    source: "runtime",
    payload: { type: "AgentDreamingStarted", agentId: String(agentId) },
    createdAt,
  });
}

// ── Tests ──────────────────────────────────────────────────────────────────────

describe("loadGardeningCandidates", () => {
  it("returns [] when no memories exist", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      const result = await loadGardeningCandidates(db, {
        taskId: scaffold.taskId,
        projectId: scaffold.projectId,
        before: new Date(),
      });
      expect(result).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("returns [] when no dead memories and no touched candidates", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      const kindId = await seedKind(db, scaffold.projectId);
      // One well-connected memory (not dead, not touched)
      const m1 = await seedMemory(db, scaffold.projectId, kindId, 1);
      const m2 = await seedMemory(db, scaffold.projectId, kindId, 2);
      await db
        .insert(memoryConnections)
        .values({ id: ulid(), fromMemory: m1, toMemory: m2, position: 1 });

      const result = await loadGardeningCandidates(db, {
        taskId: scaffold.taskId,
        projectId: scaffold.projectId,
        before: new Date(),
      });
      expect(result).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("includes exactly one prune candidate for a dead memory", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      const kindId = await seedKind(db, scaffold.projectId);
      // Dead memory: orphan + cold + no embedding → no nearby dup
      await seedMemory(db, scaffold.projectId, kindId, 1, "dead memory desc");

      const result = await loadGardeningCandidates(db, {
        taskId: scaffold.taskId,
        projectId: scaffold.projectId,
        before: new Date(),
      });
      expect(result).toHaveLength(1);
      expect(result[0]?.kind).toBe("prune");
      expect(result[0]?.seq).toBe(1);
      expect(result[0]?.description).toBe("dead memory desc");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rotates dead prune slot by priorDreamCount % deadCount", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      const kindId = await seedKind(db, scaffold.projectId);
      // Two dead memories; same reads/hits/lastReadAt so sorted by seq (seq=1 first, seq=2 second)
      await seedMemory(db, scaffold.projectId, kindId, 1, "dead-one");
      await seedMemory(db, scaffold.projectId, kindId, 2, "dead-two");

      const before = new Date("2026-06-01T12:00:00Z");

      // 0 prior dreams → idx=0 → seq=1
      const result0 = await loadGardeningCandidates(db, {
        taskId: scaffold.taskId,
        projectId: scaffold.projectId,
        before,
      });
      expect(result0[0]?.kind).toBe("prune");
      expect(result0[0]?.seq).toBe(1);

      // Add 1 AgentDreamingStarted event before cutoff → priorDreamCount=1
      await seedDreamingEvent(
        db,
        scaffold.taskId,
        scaffold.coordinator.id,
        new Date("2026-06-01T11:00:00Z"),
      );

      const result1 = await loadGardeningCandidates(db, {
        taskId: scaffold.taskId,
        projectId: scaffold.projectId,
        before,
      });
      expect(result1[0]?.kind).toBe("prune");
      expect(result1[0]?.seq).toBe(2); // rotated to second

      // Event at or after `before` is excluded → still priorDreamCount=1
      await seedDreamingEvent(
        db,
        scaffold.taskId,
        scaffold.coordinator.id,
        before, // exactly at cutoff — excluded by `<`
      );
      const result1b = await loadGardeningCandidates(db, {
        taskId: scaffold.taskId,
        projectId: scaffold.projectId,
        before,
      });
      expect(result1b[0]?.seq).toBe(2); // unchanged
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("prune rotation index survives task data retention deleting the dreaming task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { projectId, taskId, coordinator } = await seedArchivedRetentionTask(db);
      const kindId = await seedKind(db, projectId);
      await seedMemory(db, projectId, kindId, 1, "dead-one");
      await seedMemory(db, projectId, kindId, 2, "dead-two");
      await seedMemory(db, projectId, kindId, 3, "dead-three");

      const before = new Date("2026-06-01T12:00:00Z");
      await seedDreamingEvent(db, taskId, coordinator.id, new Date("2026-06-01T10:00:00Z"));
      await seedDreamingEvent(db, taskId, coordinator.id, new Date("2026-06-01T11:00:00Z"));
      // At the cutoff — excluded by `<` on both the live and the archived leg.
      await seedDreamingEvent(db, taskId, coordinator.id, before);

      const pruneSeq = async () =>
        (await loadGardeningCandidates(db, { taskId, projectId, before }))[0]?.seq;
      expect(await countProjectDreams(db, projectId, before)).toBe(2);
      expect(await pruneSeq()).toBe(3);

      await retainArchivedTask(db, taskId);

      expect(await countProjectDreams(db, projectId, before)).toBe(2);
      expect(await countProjectDreams(db, projectId, new Date("2026-06-02T00:00:00Z"))).toBe(3);
      expect(await pruneSeq()).toBe(3);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("includes link candidate for changelog-touched memory with linkSuggested flag", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      const kindId = await seedKind(db, scaffold.projectId);
      // Two memories with near-dup embeddings → linkSuggested
      const mA = await seedMemory(db, scaffold.projectId, kindId, 10, "mem-A", VEC_LINK_A);
      await seedMemory(db, scaffold.projectId, kindId, 11, "mem-B", VEC_LINK_B);

      const before = new Date("2026-06-01T12:00:00Z");
      // mA was touched by this task before the cutoff
      await seedChangelogEntry(
        db,
        scaffold.taskId,
        scaffold.coordinator.id,
        mA,
        new Date("2026-06-01T11:00:00Z"),
      );

      const result = await loadGardeningCandidates(db, {
        taskId: scaffold.taskId,
        projectId: scaffold.projectId,
        before,
      });

      const linkCandidate = result.find((c) => c.kind === "link");
      expect(linkCandidate).toBeDefined();
      expect(linkCandidate?.seq).toBe(10);
      expect(linkCandidate?.targetSeq).toBe(11);
      expect(linkCandidate?.cosine).toBeGreaterThan(0.78);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("includes merge candidate for linked near-dup (linkSuggested=false, mergeReview=true)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      const kindId = await seedKind(db, scaffold.projectId);
      // Two very-close memories → mergeReview; add connection → linkSuggested=false
      const mA = await seedMemory(db, scaffold.projectId, kindId, 20, "near-A", VEC_MERGE_A);
      const mB = await seedMemory(db, scaffold.projectId, kindId, 21, "near-B", VEC_MERGE_B);
      // Connect them so linkSuggested is suppressed
      await db.insert(memoryConnections).values({
        id: ulid(),
        fromMemory: mA,
        toMemory: mB,
        position: 1,
      });

      const before = new Date("2026-06-01T12:00:00Z");
      // mA touched by this task
      await seedChangelogEntry(
        db,
        scaffold.taskId,
        scaffold.coordinator.id,
        mA,
        new Date("2026-06-01T11:00:00Z"),
      );

      const result = await loadGardeningCandidates(db, {
        taskId: scaffold.taskId,
        projectId: scaffold.projectId,
        before,
      });

      const mergeCandidate = result.find((c) => c.kind === "merge");
      expect(mergeCandidate).toBeDefined();
      expect(mergeCandidate?.seq).toBe(20);
      expect(mergeCandidate?.targetSeq).toBe(21);
      expect(mergeCandidate?.cosine).toBeGreaterThan(0.99);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("prune slot is always first in the result", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      const kindId = await seedKind(db, scaffold.projectId);

      // Dead memory → prune slot
      await seedMemory(db, scaffold.projectId, kindId, 1, "dead");

      // Near-dup pair with link suggestion and changelog entry
      const mA = await seedMemory(db, scaffold.projectId, kindId, 2, "link-A", VEC_LINK_A);
      await seedMemory(db, scaffold.projectId, kindId, 3, "link-B", VEC_LINK_B);

      const before = new Date();
      await seedChangelogEntry(
        db,
        scaffold.taskId,
        scaffold.coordinator.id,
        mA,
        new Date(before.getTime() - 1000),
      );

      const result = await loadGardeningCandidates(db, {
        taskId: scaffold.taskId,
        projectId: scaffold.projectId,
        before,
        limit: 3,
      });

      expect(result.length).toBeGreaterThan(0);
      expect(result[0]?.kind).toBe("prune");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("caps total results to limit (default 3)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      const kindId = await seedKind(db, scaffold.projectId);

      // Dead memory → prune slot (counts as 1)
      await seedMemory(db, scaffold.projectId, kindId, 1, "dead");

      // Two near-dup pairs, all touched → up to 2 link candidates
      const mA = await seedMemory(db, scaffold.projectId, kindId, 2, "link-A1", VEC_LINK_A);
      await seedMemory(db, scaffold.projectId, kindId, 3, "link-A2", VEC_LINK_B);
      const mB = await seedMemory(db, scaffold.projectId, kindId, 4, "link-B1", VEC_MERGE_A);
      await seedMemory(db, scaffold.projectId, kindId, 5, "link-B2", VEC_MERGE_B);

      const before = new Date();
      await seedChangelogEntry(
        db,
        scaffold.taskId,
        scaffold.coordinator.id,
        mA,
        new Date(before.getTime() - 2000),
      );
      await seedChangelogEntry(
        db,
        scaffold.taskId,
        scaffold.coordinator.id,
        mB,
        new Date(before.getTime() - 1000),
      );

      const result = await loadGardeningCandidates(db, {
        taskId: scaffold.taskId,
        projectId: scaffold.projectId,
        before,
        limit: 2,
      });

      // Capped at limit=2
      expect(result).toHaveLength(2);
      // First slot is the prune candidate
      expect(result[0]?.kind).toBe("prune");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("honors before cutoff: changelog entries after cutoff are excluded", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      const kindId = await seedKind(db, scaffold.projectId);

      // Dead memory → prune slot — so we know function is working
      await seedMemory(db, scaffold.projectId, kindId, 1, "dead");

      const before = new Date("2026-06-01T12:00:00Z");
      const mA = await seedMemory(db, scaffold.projectId, kindId, 2, "link-A", VEC_LINK_A);
      await seedMemory(db, scaffold.projectId, kindId, 3, "link-B", VEC_LINK_B);

      // Changelog entry AFTER before — should be excluded
      await seedChangelogEntry(
        db,
        scaffold.taskId,
        scaffold.coordinator.id,
        mA,
        new Date("2026-06-01T12:00:01Z"), // 1 second after cutoff
      );

      const result = await loadGardeningCandidates(db, {
        taskId: scaffold.taskId,
        projectId: scaffold.projectId,
        before,
      });

      // Only the prune slot; no link candidate because mA not in touchedIds
      const linkCandidates = result.filter((c) => c.kind === "link");
      expect(linkCandidates).toHaveLength(0);
      expect(result[0]?.kind).toBe("prune");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("neighbor memories are also evaluated as candidates", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      const kindId = await seedKind(db, scaffold.projectId);

      // mA touched, mB not touched — but mB is nearest-dup neighbor of mA
      // If mB also has linkSuggested, it should appear as a candidate
      const mA = await seedMemory(db, scaffold.projectId, kindId, 10, "touched", VEC_LINK_A);
      await seedMemory(db, scaffold.projectId, kindId, 11, "neighbor", VEC_LINK_B);

      const before = new Date();
      await seedChangelogEntry(
        db,
        scaffold.taskId,
        scaffold.coordinator.id,
        mA,
        new Date(before.getTime() - 1000),
      );

      const result = await loadGardeningCandidates(db, {
        taskId: scaffold.taskId,
        projectId: scaffold.projectId,
        before,
      });

      // Both seq=10 and seq=11 could appear (mA touched → mB neighbor added)
      // At minimum, mA (or its near-dup) should produce a link candidate
      const linkCandidates = result.filter((c) => c.kind === "link");
      expect(linkCandidates.length).toBeGreaterThan(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
