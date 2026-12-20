import { attachFixtureRepository } from "../helpers/fixtures";
import { context, trace } from "@opentelemetry/api";
import { NodeSDK } from "@opentelemetry/sdk-node";
import { InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, inArray, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { randomUUID } from "node:crypto";
import type { PGlite } from "@electric-sql/pglite";
import {
  accounts,
  memories,
  memoryChunks,
  memoryChunkNeighbors,
  memoryKinds,
  projects,
  memoryGraphWork,
  memoryGraphDirty,
  MEMORY_VISIBILITY_ALL,
} from "@/server/db/schema";
import {
  clearChunkGraphRefresh,
  readChunkGraphClaim,
} from "@/server/engine/memory/embedding/graph-refresh";
import { armMemoryGraphWork, recordMemoryGraphDirty } from "@/server/scheduler/due-work-producers";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

async function markGraphDirty(
  db: AppDbOrTx,
  projectId: string,
  options: Parameters<typeof armMemoryGraphWork>[2] = {},
) {
  const ids = await db
    .select({ id: memories.id })
    .from(memories)
    .where(eq(memories.projectId, projectId));
  await recordMemoryGraphDirty(db, projectId, ["test-tombstone", ...ids.map((row) => row.id)]);
  await armMemoryGraphWork(db, projectId, options);
}
import { createMemoryGraphRefreshJob } from "@/server/scheduler/due-work-jobs";
import { registerDueWorkJob, runDueWorkJobBatch } from "@/server/scheduler/due-work";
import {
  refreshChunkNeighborGraph,
  buildChunkNeighborGraph,
} from "@/server/engine/memory/embedding/graph";
import { applyMemoryIndex } from "@/server/engine/memory/embedding/incremental";
import { CHUNK_NEIGHBOR_K_MAX } from "@/server/engine/memory/embedding/config";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";

// DB-backed graph demand and job execution.
describe("markGraphDirty / memory-graph-refresh", () => {
  const exporter = new InMemorySpanExporter();
  const sdk = new NodeSDK({
    autoDetectResources: false,
    spanProcessors: [new SimpleSpanProcessor(exporter)],
  });
  let db: TestDb;
  let pglite: PGlite;
  let accountId: string;
  let projectId: string;
  let entityKindId: string;
  let projectCounter = 0;

  beforeAll(async () => {
    sdk.start();
    const r = await createTestDatabase();
    db = r.db;
    pglite = r.pglite;
    accountId = ulid();
    await db.insert(accounts).values({ id: accountId, slug: "gr-acct", createdAt: new Date() });
  });

  afterAll(async () => {
    await destroyTestDatabase(pglite);
    await sdk.shutdown();
    trace.disable();
    context.disable();
  });

  beforeEach(async () => {
    // Each batch should claim only this test's project.
    await db.delete(memoryGraphWork);
    await db.delete(memoryGraphDirty);
    // Fresh project per test isolates memories, chunks and work.
    projectCounter += 1;
    projectId = ulid();
    await db.insert(projects).values({
      id: projectId,
      slug: `gr-proj-${String(projectCounter)}`,
      accountId,
    });
    await attachFixtureRepository(
      db,
      { accountId: accountId, projectId: projectId },
      { repoUrl: "https://github.com/o/r", defaultBranch: "main", forgeRepoId: "123" },
    );
    entityKindId = ulid();
    await db.insert(memoryKinds).values({
      id: entityKindId,
      projectId,
      name: "entity",
      description: "Entity memories.",
    });
  });

  // 384-dim normalized vector seeded from `seed`, with a dominant axis so two
  // memories' chunks have a non-trivial cross-similarity (→ real neighbor edges).
  function makeVec(axis: number): number[] {
    const v = Array.from({ length: 384 }, (_, i) => (i === axis ? 1 : 0.01));
    let mag = 0;
    for (const x of v) mag += x * x;
    mag = Math.sqrt(mag);
    return v.map((x) => x / mag);
  }

  /** Unit vector at `angle` on the first two axes: cosine order is the angular distance. */
  function circleVec(angle: number): number[] {
    return Array.from({ length: 384 }, (_, i) =>
      i === 0 ? Math.cos(angle) : i === 1 ? Math.sin(angle) : 0,
    );
  }

  async function insertMemoryRow(seq: number): Promise<string> {
    const memoryId = ulid();
    const now = new Date();
    await db.insert(memories).values({
      id: memoryId,
      projectId,
      seq,
      description: `mem ${String(seq)}`,
      kindId: entityKindId,
      content: `content ${String(seq)}`,
      readOnly: false,
      visibility: MEMORY_VISIBILITY_ALL,
      createdByAgentId: null,
      createdAt: now,
      updatedAt: now,
    });
    return memoryId;
  }

  /** The memory write path: replace `memoryId`'s chunks with one chunk at `vector`. */
  async function indexMemory(memoryId: string, vector: number[]): Promise<string> {
    await db.transaction((tx) =>
      applyMemoryIndex(tx, memoryId, {
        chunks: [
          {
            chunkIndex: 0,
            kind: "entity",
            text: `indexed ${memoryId}`,
            charStart: 0,
            charEnd: 5,
            vector,
          },
        ],
        descriptionVector: null,
      }),
    );
    const [chunk] = await db
      .select({ id: memoryChunks.id })
      .from(memoryChunks)
      .where(eq(memoryChunks.memoryId, memoryId));
    if (!chunk) throw new Error("indexed memory has no chunk");
    return chunk.id;
  }

  /** Eligible chunks of the project whose fan-out is short of `LEAST(K, total - own)`. */
  async function deficientCount(): Promise<number> {
    const result = await db.execute<{ short: number }>(sql`
      WITH eligible AS (
        SELECT c.id, c.memory_id FROM memory_chunks c JOIN memories m ON m.id = c.memory_id
        WHERE m.project_id = ${projectId} AND m.migrated_to_rule_at IS NULL
      )
      SELECT count(*)::int AS short FROM eligible e
      WHERE (SELECT count(*) FROM memory_chunk_neighbors n WHERE n.chunk_id = e.id)
        < LEAST(${CHUNK_NEIGHBOR_K_MAX}, (SELECT count(*) FROM eligible)
                - (SELECT count(*) FROM eligible o WHERE o.memory_id = e.memory_id))
    `);
    return result.rows[0]?.short ?? 0;
  }

  async function outgoing(chunkId: string): Promise<string[]> {
    const rows = await db
      .select({ id: memoryChunkNeighbors.neighborChunkId })
      .from(memoryChunkNeighbors)
      .where(eq(memoryChunkNeighbors.chunkId, chunkId));
    return rows.map((row) => row.id);
  }

  function lastRefreshAttributes() {
    return exporter
      .getFinishedSpans()
      .filter((span) => span.name === "memory.graph.refresh")
      .at(-1)?.attributes;
  }

  async function armDue(): Promise<void> {
    await armMemoryGraphWork(db, projectId, { now: new Date(Date.now() - 60_000) });
  }

  async function claimedMemoryIds(): Promise<string[]> {
    return (await readChunkGraphClaim(db, projectId)).map((row) => row.memoryId).sort();
  }

  async function seedMemoryWithChunk(
    seq: number,
    axis: number,
    vector: number[] = makeVec(axis),
  ): Promise<{ memoryId: string; chunkId: string }> {
    const memoryId = ulid();
    const chunkId = randomUUID();
    const now = new Date();
    await db.insert(memories).values({
      id: memoryId,
      projectId,
      seq,
      description: `mem ${String(seq)}`,
      kindId: entityKindId,
      content: `content ${String(seq)}`,
      readOnly: false,
      visibility: MEMORY_VISIBILITY_ALL,
      createdByAgentId: null,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(memoryChunks).values({
      id: chunkId,
      memoryId,
      chunkIndex: 0,
      kind: "entity",
      text: `chunk ${String(seq)}`,
      charStart: 0,
      charEnd: 5,
      vector,
    });
    return { memoryId, chunkId };
  }

  async function readDemand() {
    const [row] = await db
      .select()
      .from(memoryGraphWork)
      .where(eq(memoryGraphWork.projectId, projectId));
    return row?.dirtySince && row.writtenAt
      ? {
          dirtySince: row.dirtySince.toISOString(),
          writtenAt: row.writtenAt.toISOString(),
        }
      : null;
  }

  async function setRefreshDemand(dirtySince: string, writtenAt: string): Promise<void> {
    const ids = await db
      .select({ id: memories.id })
      .from(memories)
      .where(eq(memories.projectId, projectId));
    await recordMemoryGraphDirty(db, projectId, ["test-tombstone", ...ids.map((row) => row.id)]);
    await db.insert(memoryGraphWork).values({
      projectId,
      revision: 1,
      dirtySince: new Date(dirtySince),
      writtenAt: new Date(writtenAt),
      availableAt: new Date(Math.min(Date.parse(writtenAt) + 2000, Date.parse(dirtySince) + 10000)),
    });
  }

  async function drainRefresh(
    opts: {
      now?: number;
      rebuild?: typeof refreshChunkNeighborGraph;
    } = {},
  ) {
    const now = new Date(opts.now ?? Date.now());
    const unregister = registerDueWorkJob(
      createMemoryGraphRefreshJob(db, { now: () => now, rebuild: opts.rebuild }),
    );
    try {
      const result = await runDueWorkJobBatch(db, "memory-graph-refresh", { now });
      return { rebuilt: result.claimed - result.failed };
    } finally {
      unregister();
    }
  }

  async function countNeighbors(): Promise<number> {
    const chunkRows = await db
      .select({ id: memoryChunks.id })
      .from(memoryChunks)
      .innerJoin(memories, eq(memories.id, memoryChunks.memoryId))
      .where(eq(memories.projectId, projectId));
    const ids = chunkRows.map((c) => c.id);
    if (ids.length === 0) return 0;
    const rows = await db
      .select({ chunkId: memoryChunkNeighbors.chunkId })
      .from(memoryChunkNeighbors)
      .where(inArray(memoryChunkNeighbors.chunkId, ids));
    return rows.length;
  }

  it("creates work for a project with null flags", async () => {
    await markGraphDirty(db, projectId);
    const demand = await readDemand();
    expect(demand?.dirtySince).toBeTruthy();
    expect(demand?.writtenAt).toBeTruthy();
  });

  it("keeps project flags intact when arming work", async () => {
    await db
      .update(projects)
      .set({ flags: sql`'{"other":"keep"}'::jsonb` })
      .where(eq(projects.id, projectId));
    await markGraphDirty(db, projectId);
    const rows = await db
      .select({
        other: sql<string | null>`${projects.flags} ->> 'other'`,
      })
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1);
    expect(rows[0]?.other).toBe("keep"); // project flags are independent of work
    expect((await readDemand())?.writtenAt).toBeTruthy();
  });

  it("keeps dirtySince fixed across writes but advances writtenAt (COALESCE)", async () => {
    // Pre-seed an earlier window and retain its dirtySince across writes.
    const old = new Date(Date.now() - 60_000).toISOString();
    await setRefreshDemand(old, old);
    await markGraphDirty(db, projectId);
    const demand = await readDemand();
    expect(demand?.dirtySince).toBe(old); // unchanged window start
    expect(demand?.writtenAt).not.toBe(old); // advanced to ~now
    expect(Date.parse(demand?.writtenAt ?? "")).toBeGreaterThan(Date.parse(old));
  });

  it("rebuilds the real graph and clears demand when due", async () => {
    await seedMemoryWithChunk(1, 0);
    await seedMemoryWithChunk(2, 0); // same dominant axis → cross-memory edge
    const old = new Date(Date.now() - 5_000).toISOString();
    await setRefreshDemand(old, old);

    const res = await drainRefresh({
      now: Date.now(),
    });

    expect(res.rebuilt).toBe(1);
    expect(await countNeighbors()).toBeGreaterThan(0);
    expect(await readDemand()).toBeNull(); // signal cleared
  });

  it("rebuilds persisted demand in a later job batch", async () => {
    await seedMemoryWithChunk(1, 0);
    await seedMemoryWithChunk(2, 0);
    // The work row persists across scheduler registrations.
    const old = new Date(Date.now() - 30_000).toISOString();
    await setRefreshDemand(old, old);

    const res = await drainRefresh({ now: Date.now() });
    expect(res.rebuilt).toBe(1);
    expect(await countNeighbors()).toBeGreaterThan(0);
  });

  it("clearChunkGraphRefresh clears the captured pending revision", async () => {
    const t = new Date().toISOString();
    await setRefreshDemand(t, t);
    await clearChunkGraphRefresh(db, projectId, {
      claim: await readChunkGraphClaim(db, projectId),
    });
    expect(await readDemand()).toBeNull();
  });

  it("does NOT rebuild a project whose writes have not settled", async () => {
    const rebuild = vi.fn(() => Promise.resolve({ chunks: 0, edges: 0 }));
    const recent = new Date(Date.now() - 200).toISOString();
    await setRefreshDemand(recent, recent);

    const res = await drainRefresh({
      now: Date.now(),
      rebuild,
    });

    expect(rebuild).not.toHaveBeenCalled();
    expect(res.rebuilt).toBe(0);
    expect(await readDemand()).not.toBeNull(); // still dirty
  });

  it("keeps demand if a write lands mid-rebuild", async () => {
    const old = new Date(Date.now() - 5_000).toISOString();
    await setRefreshDemand(old, old);

    // A concurrent writer advances revision beyond the captured rebuild revision.
    const rebuild = vi.fn(async () => {
      await markGraphDirty(db, projectId);
      return { chunks: 0, edges: 0 };
    });

    const res = await drainRefresh({
      now: Date.now(),
      rebuild,
    });

    expect(rebuild).toHaveBeenCalledTimes(1);
    expect(res.rebuilt).toBe(1);
    const demand = await readDemand();
    expect(demand).toBeTruthy(); // pending revision survives
    expect(demand?.dirtySince).toBe(old); // window preserved
    expect(demand?.writtenAt).not.toBe(old); // bumped by the write
  });

  it("a rebuild failure leaves demand armed for retry", async () => {
    const old = new Date(Date.now() - 5_000).toISOString();
    await setRefreshDemand(old, old);
    const rebuild = vi.fn((): Promise<{ chunks: number; edges: number }> =>
      Promise.reject(new Error("boom")),
    );

    const res = await drainRefresh({
      now: Date.now(),
      rebuild,
    });

    expect(res.rebuilt).toBe(0);
    expect(await readDemand()).not.toBeNull(); // retried next tick
  });
  it("expands fresh sources only and completes reverse writes before dirty writes", async () => {
    for (let i = 0; i < 64; i++) await seedMemoryWithChunk(i + 1, i < 32 ? 0 : 1);
    await buildChunkNeighborGraph(db, projectId);
    const rows = await db
      .select({ id: memoryChunks.id, memoryId: memoryChunks.memoryId, seq: memories.seq })
      .from(memoryChunks)
      .innerJoin(memories, eq(memories.id, memoryChunks.memoryId))
      .where(eq(memories.projectId, projectId))
      .orderBy(memories.seq);
    const fresh = rows[0];
    if (!fresh) throw new Error("missing fresh fixture");
    const repair = rows[32];
    if (!repair) throw new Error("missing repair fixture");
    await db.delete(memoryChunkNeighbors).where(eq(memoryChunkNeighbors.chunkId, fresh.id));
    const written: string[] = [];
    const result = await refreshChunkNeighborGraph(db, projectId, {
      memoryIds: [fresh.memoryId, repair.memoryId],
      insertBatchSize: 1,
      hooks: {
        afterBatchWrite: (ids) => {
          written.push(...ids);
          return Promise.resolve();
        },
      },
    });
    expect(result.chunks).toBe(32);
    expect(
      exporter
        .getFinishedSpans()
        .filter((s) => s.name === "memory.graph.refresh")
        .at(-1)?.attributes,
    ).toMatchObject({
      "memory.dirty_chunk_count": 2,
      "memory.fresh_dirty_chunk_count": 1,
      "memory.nonfresh_dirty_chunk_count": 1,
      "memory.expansion_source_count": 30,
      "memory.chunk_count": 32,
      "memory.edge_count": 960,
    });
    expect(new Set(written.slice(-2))).toEqual(new Set([fresh.id, repair.id]));
    expect(written.slice(0, -2).every((id) => rows.some((r) => r.id === id && r.seq <= 32))).toBe(
      true,
    );
    const repairWrites: string[] = [];
    await refreshChunkNeighborGraph(db, projectId, {
      memoryIds: [repair.memoryId],
      hooks: {
        afterBatchWrite: (ids) => {
          repairWrites.push(...ids);
          return Promise.resolve();
        },
      },
    });
    expect(repairWrites).toEqual([repair.id]);
  });

  it.each(["reverse", "dirty"] as const)(
    "retries after a partial %s phase without losing reverse work",
    async (phase) => {
      for (let i = 0; i < 4; i++) await seedMemoryWithChunk(i + 1, i);
      await buildChunkNeighborGraph(db, projectId);
      const rows = await db
        .select({ id: memoryChunks.id, memoryId: memoryChunks.memoryId })
        .from(memoryChunks)
        .innerJoin(memories, eq(memories.id, memoryChunks.memoryId))
        .where(eq(memories.projectId, projectId))
        .orderBy(memoryChunks.id);
      const fresh = rows[0];
      if (!fresh) throw new Error("missing fresh fixture");
      await db.delete(memoryChunkNeighbors).where(eq(memoryChunkNeighbors.chunkId, fresh.id));
      const committed: string[] = [];
      let latest: readonly string[] = [];
      await expect(
        refreshChunkNeighborGraph(db, projectId, {
          memoryIds: [fresh.memoryId],
          insertBatchSize: 1,
          hooks: {
            afterBatchWrite: (ids) => {
              latest = ids;
              return Promise.resolve();
            },
          },
          onBatch: () => {
            if (latest.length) committed.push(...latest);
            if (
              (phase === "reverse" && committed.length === 1) ||
              (phase === "dirty" && latest.includes(fresh.id))
            )
              return Promise.reject(new Error("phase failure"));
            return Promise.resolve();
          },
        }),
      ).rejects.toThrow("phase failure");
      if (phase === "dirty") expect(new Set(committed)).toEqual(new Set(rows.map((r) => r.id)));
      const retry = await refreshChunkNeighborGraph(db, projectId, { memoryIds: [fresh.memoryId] });
      expect(retry.chunks).toBe(phase === "dirty" ? 1 : 4);
      const edges = await db
        .select()
        .from(memoryChunkNeighbors)
        .where(
          inArray(
            memoryChunkNeighbors.chunkId,
            rows.map((r) => r.id),
          ),
        );
      expect(edges).toHaveLength(12);
    },
  );
  it.each([false, true])(
    "repairs reverse deficiencies before dirty writes (repair failure=%s)",
    async (failRepair) => {
      for (let i = 0; i < 3; i++) await seedMemoryWithChunk(i + 1, i);
      await buildChunkNeighborGraph(db, projectId);
      const rows = await db
        .select({ id: memoryChunks.id, memoryId: memoryChunks.memoryId })
        .from(memoryChunks)
        .innerJoin(memories, eq(memories.id, memoryChunks.memoryId))
        .where(eq(memories.projectId, projectId))
        .orderBy(memoryChunks.id);
      const fresh = rows[0];
      const reverse = rows[1];
      if (!fresh || !reverse) throw new Error("missing repair fixtures");
      await db.delete(memoryChunkNeighbors).where(eq(memoryChunkNeighbors.chunkId, fresh.id));
      let reverseWrites = 0;
      let sabotaged = false;
      const run = refreshChunkNeighborGraph(db, projectId, {
        memoryIds: [fresh.memoryId],
        hooks: {
          afterBatchWrite: (ids) => {
            if (ids.includes(reverse.id)) {
              reverseWrites++;
              if (reverseWrites === 2 && failRepair)
                return Promise.reject(new Error("repair failure"));
            }
            if (ids.includes(fresh.id)) expect(reverseWrites).toBe(2);
            return Promise.resolve();
          },
        },
        onBatch: async () => {
          if (reverseWrites === 1 && !sabotaged) {
            sabotaged = true;
            await db
              .delete(memoryChunkNeighbors)
              .where(eq(memoryChunkNeighbors.chunkId, reverse.id));
          }
        },
      });
      if (failRepair) {
        await expect(run).rejects.toThrow("repair failure");
        expect(
          await db
            .select()
            .from(memoryChunkNeighbors)
            .where(eq(memoryChunkNeighbors.chunkId, fresh.id)),
        ).toEqual([]);
        await refreshChunkNeighborGraph(db, projectId, { memoryIds: [fresh.memoryId] });
      } else await run;
      expect(sabotaged).toBe(true);
      expect(reverseWrites).toBe(2);
      expect(
        await db
          .select()
          .from(memoryChunkNeighbors)
          .where(
            inArray(
              memoryChunkNeighbors.chunkId,
              rows.map((r) => r.id),
            ),
          ),
      ).toHaveLength(6);
    },
  );
  it("reports zero counters and renews on an empty claim", async () => {
    const onBatch = vi.fn(() => Promise.resolve());
    expect(await refreshChunkNeighborGraph(db, projectId, { memoryIds: [], onBatch })).toEqual({
      chunks: 0,
      edges: 0,
    });
    expect(onBatch).toHaveBeenCalledOnce();
    expect(
      exporter
        .getFinishedSpans()
        .filter((s) => s.name === "memory.graph.refresh")
        .at(-1)?.attributes,
    ).toMatchObject({
      "memory.dirty_chunk_count": 0,
      "memory.fresh_dirty_chunk_count": 0,
      "memory.nonfresh_dirty_chunk_count": 0,
      "memory.expansion_source_count": 0,
      "memory.chunk_count": 0,
      "memory.edge_count": 0,
    });
  });
  async function seedAxes(count: number) {
    const seeded: { memoryId: string; chunkId: string }[] = [];
    for (let i = 0; i < count; i++) seeded.push(await seedMemoryWithChunk(i + 1, i));
    await buildChunkNeighborGraph(db, projectId);
    return seeded;
  }

  const circleAngle = (i: number) => (i * 2 * Math.PI) / 40;

  /** 40 single-chunk memories on a circle: expected fan-out is K, and one more chunk keeps it K. */
  async function seedCircle() {
    const seeded: { memoryId: string; chunkId: string }[] = [];
    for (let i = 0; i < 40; i++)
      seeded.push(await seedMemoryWithChunk(i + 1, 0, circleVec(circleAngle(i))));
    await buildChunkNeighborGraph(db, projectId);
    expect(await deficientCount()).toBe(0);
    return seeded;
  }

  it("finishes a pass whose repaired source loses an edge to a later write, then repairs it", async () => {
    const [, s, x] = await seedAxes(4);
    if (!s || !x) throw new Error("missing race fixtures");
    expect(await outgoing(s.chunkId)).toContain(x.chunkId);
    await recordMemoryGraphDirty(db, projectId, [s.memoryId]);
    await armDue();
    let sourceWrites = 0;
    let replaced = false;
    const first = await drainRefresh({
      rebuild: (graphDb, graphProjectId, opts) =>
        refreshChunkNeighborGraph(graphDb, graphProjectId, {
          ...opts,
          hooks: {
            afterBatchWrite: async (ids, tx) => {
              if (!ids.includes(s.chunkId)) return;
              sourceWrites++;
              // S's ANN batch commits without edges, so the scoped check sends S to exact repair.
              if (sourceWrites === 1)
                await tx
                  .delete(memoryChunkNeighbors)
                  .where(eq(memoryChunkNeighbors.chunkId, s.chunkId));
            },
          },
          onBatch: async () => {
            await opts.onBatch?.();
            if (sourceWrites !== 2 || replaced) return;
            replaced = true;
            // After S's exact repair commits, the write path replaces X and the cascade drops S→X.
            await indexMemory(x.memoryId, makeVec(2));
          },
        }),
    });
    expect(replaced).toBe(true);
    const refreshSpan = exporter
      .getFinishedSpans()
      .filter((span) => span.name === "memory.graph.refresh")
      .at(-1);
    expect(refreshSpan?.status.message ?? "").toBe("");
    expect(first.rebuilt).toBe(1);
    expect(await outgoing(s.chunkId)).toHaveLength(2);
    expect(await claimedMemoryIds()).toEqual([x.memoryId]);
    expect((await drainRefresh()).rebuilt).toBe(1);
    expect(await deficientCount()).toBe(0);
    expect(await claimedMemoryIds()).toEqual([]);
  });

  it("repairs the sources a replaced memory took edges from without dirtying them", async () => {
    const seeded = await seedAxes(4);
    const x = seeded[2];
    if (!x) throw new Error("missing replaced memory");
    for (const memory of seeded)
      if (memory !== x) expect(await outgoing(memory.chunkId)).toContain(x.chunkId);
    await indexMemory(x.memoryId, makeVec(2));
    expect(await claimedMemoryIds()).toEqual([x.memoryId]);
    await armDue();
    expect((await drainRefresh()).rebuilt).toBe(1);
    expect(lastRefreshAttributes()).toMatchObject({ "memory.deficient_source_count": 3 });
    expect(await deficientCount()).toBe(0);
    expect(await claimedMemoryIds()).toEqual([]);
  });

  it("repairs a short chunk outside the claim", async () => {
    const [short, , , unrelated] = await seedAxes(4);
    if (!short || !unrelated) throw new Error("missing short fixtures");
    const [dropped] = await outgoing(short.chunkId);
    if (!dropped) throw new Error("short chunk has no edges");
    await db
      .delete(memoryChunkNeighbors)
      .where(
        and(
          eq(memoryChunkNeighbors.chunkId, short.chunkId),
          eq(memoryChunkNeighbors.neighborChunkId, dropped),
        ),
      );
    expect(await deficientCount()).toBe(1);
    await recordMemoryGraphDirty(db, projectId, [unrelated.memoryId]);
    await armDue();
    expect((await drainRefresh()).rebuilt).toBe(1);
    expect(await outgoing(short.chunkId)).toHaveLength(3);
    expect(await deficientCount()).toBe(0);
  });

  it("leaves a memory written after the claim edgeless for its own fresh pass", async () => {
    const seeded = await seedCircle();
    const n = seeded[10];
    const a = seeded[30];
    if (!n || !a) throw new Error("missing circle fixtures");
    await recordMemoryGraphDirty(db, projectId, [a.memoryId]);
    const claim = await readChunkGraphClaim(db, projectId);
    const xId = await insertMemoryRow(41);
    const xChunk = await indexMemory(xId, circleVec(circleAngle(10) + 0.01));
    expect(await deficientCount()).toBe(1);
    await refreshChunkNeighborGraph(db, projectId, {
      memoryIds: claim.map((row) => row.memoryId),
    });
    await clearChunkGraphRefresh(db, projectId, { claim });
    expect(await outgoing(xChunk)).toEqual([]);
    expect(await outgoing(n.chunkId)).not.toContain(xChunk);
    expect(await claimedMemoryIds()).toEqual([xId]);
    await armDue();
    expect((await drainRefresh()).rebuilt).toBe(1);
    expect(lastRefreshAttributes()).toMatchObject({ "memory.fresh_dirty_chunk_count": 1 });
    expect(await outgoing(n.chunkId)).toContain(xChunk);
    expect(await deficientCount()).toBe(0);
  });

  it("does not expand a fresh claim into a memory written after the claim", async () => {
    await seedCircle();
    const fId = await insertMemoryRow(41);
    const fChunk = await indexMemory(fId, circleVec(circleAngle(10) + 0.01));
    const claim = await readChunkGraphClaim(db, projectId);
    expect(claim.map((row) => row.memoryId)).toEqual([fId]);
    const xId = await insertMemoryRow(42);
    const xChunk = await indexMemory(xId, circleVec(circleAngle(10) + 0.02));
    await refreshChunkNeighborGraph(db, projectId, { memoryIds: [fId] });
    await clearChunkGraphRefresh(db, projectId, { claim });
    expect(await outgoing(fChunk)).toContain(xChunk);
    expect(await outgoing(xChunk)).toEqual([]);
    expect(await claimedMemoryIds()).toEqual([xId]);
    await armDue();
    expect((await drainRefresh()).rebuilt).toBe(1);
    expect(lastRefreshAttributes()).toMatchObject({ "memory.fresh_dirty_chunk_count": 1 });
    expect(await deficientCount()).toBe(0);
  });
});
