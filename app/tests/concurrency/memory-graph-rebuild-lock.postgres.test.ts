// The chunk-neighbor graph rebuild against the incremental reindex, in two real
// Postgres backends.
//
// These two writers produced 83 deadlocks in four days of production, 44% of
// every deadlock in the database: `applyMemoryIndex` deletes a memory's chunks
// and cascades into `memory_chunk_neighbors` while `buildChunkNeighborGraph`
// holds FK key-share locks on chunks and deletes edge rows of its own. No lock
// order can fix that, because which chunks a rebuild batch references is ANN
// output ordered by vector distance.
//
// The rebuild claims exactly what it will write with SKIP LOCKED inside a
// per-batch transaction. A short claim rolls back and retries without a driver
// error. Real backends are needed to prove which writer waits and that the
// rebuilt graph converges after the conflict.
import { and, eq, inArray, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import {
  MEMORY_VISIBILITY_ALL,
  memories,
  memoryChunkNeighbors,
  memoryChunks,
  memoryGraphDirty,
  memoryGraphWork,
  memoryKinds,
} from "@/server/db/schema";
import { LockContentionBusyError } from "@/server/db/lock-contention-busy";
import { LONG_CONTENTION_RETRY } from "@/server/db/retry";
import { RowLockBusyError } from "@/server/db/row-lock-busy";
import { CHUNK_NEIGHBOR_K_MAX } from "@/server/engine/memory/embedding/config";
import {
  buildChunkNeighborGraph,
  exactNeighborEdgesSql,
  refreshChunkNeighborGraph,
} from "@/server/engine/memory/embedding/graph";
import {
  applyMemoryIndex,
  applyMemoryIndexes,
  type ComputedIndex,
} from "@/server/engine/memory/embedding/incremental";
import { readChunkGraphClaim } from "@/server/engine/memory/embedding/graph-refresh";
import {
  armMemoryGraphWork,
  recordMemoryGraphChunkRemoval,
  recordMemoryGraphDirty,
} from "@/server/scheduler/due-work-producers";
import {
  reindexProjectBatch,
  type ReindexBatchResult,
} from "@/server/engine/memory/embedding/reindex";
import { createMemoryGraphRefreshJob } from "@/server/scheduler/due-work-jobs";
import { dueWorkOutcome } from "@/server/scheduler/due-work";
import type { AppDb } from "@/server/db/client";
import { must } from "../helpers/assert";
import { scaffoldTask } from "../helpers/fixtures";
import { useFakeContentionClock } from "../helpers/contention-clock";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  instrumentPostgresPool,
  settleState,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import {
  seedSyntheticCorpus,
  MEMORY_GRAPH_REFRESH_BATCH32,
  seedMemoryGraphRefreshFixture,
  shortUndirtiedChunkIds,
} from "../helpers/synthetic-corpus";

// The reindex race re-embeds a batch; no real model, only the vector shape matters.
vi.mock("@/server/engine/memory/embedding/embed", async (original) => ({
  ...(await original<typeof import("@/server/engine/memory/embedding/embed")>()),
  embed: (texts: readonly string[]) =>
    Promise.resolve(texts.map(() => Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0)))),
  embedOne: () => Promise.resolve(Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0))),
}));

/** Memories per seeded project, and chunks per memory. */
const MEMORY_COUNT = 4;
const CHUNKS_PER_MEMORY = 3;
const TOTAL_CHUNKS = MEMORY_COUNT * CHUNKS_PER_MEMORY;
/** Cross-memory neighbours a chunk can reach: everything outside its own memory. */
const EXPECTED_FAN_OUT = Math.min(CHUNK_NEIGHBOR_K_MAX, TOTAL_CHUNKS - CHUNKS_PER_MEMORY);

interface SeededMemory {
  id: string;
  seq: number;
  chunkIds: string[];
}

interface Corpus {
  projectId: string;
  kindId: string;
  kindName: string;
  memories: SeededMemory[];
}

/** A 384-dim unit-ish vector that differs per chunk, so the ANN order is total. */
function vector(seed: number): number[] {
  return Array.from({ length: 384 }, (_, index) => {
    if (index === 0) return Math.cos(seed);
    if (index === 1) return Math.sin(seed);
    return 0;
  });
}

/** What `computeMemoryIndex` would return for a memory of `count` chunks. */
function computedIndex(kindName: string, count: number, seed: number): ComputedIndex {
  return {
    chunks: Array.from({ length: count }, (_, index) => ({
      chunkIndex: index,
      kind: kindName,
      text: `replacement chunk ${String(index)} of ${String(seed)}`,
      charStart: index * 10,
      charEnd: index * 10 + 9,
      vector: vector(seed + index * 0.01),
    })),
    descriptionVector: vector(seed),
  };
}

/**
 * Per-statement reference refresh: a separate expansion pass (one transaction
 * per 32 fresh chunks), the given short chunks joining the sources, then one
 * transaction per 32 sorted sources with
 * `SET TRANSACTION`, three `SET LOCAL`s, the ANN select, two `NOWAIT` prelocks,
 * a delete and an insert, each its own statement. The batched writer must
 * produce the same graph, byte for byte.
 */
async function referenceRefresh(
  db: AppDb,
  projectId: string,
  memoryIds: string[],
  shortChunkIds: readonly string[],
): Promise<number> {
  const list = (ids: readonly string[]) =>
    sql.join(
      ids.map((id) => sql`${id}`),
      sql`, `,
    );
  const dirty = await db.execute<{ id: string; fresh: boolean }>(sql`
    SELECT c.id, NOT EXISTS (SELECT 1 FROM memory_chunk_neighbors n WHERE n.chunk_id=c.id) AS fresh FROM memory_chunks c JOIN memories m ON m.id = c.memory_id
    WHERE m.project_id = ${projectId} AND m.id IN (${list(memoryIds)}) ORDER BY c.id`);
  const dirtyIds = dirty.rows.map((row) => row.id);
  const sources = new Set([...dirtyIds, ...shortChunkIds]);
  const freshIds = dirty.rows.filter((row) => row.fresh).map((row) => row.id);
  for (let start = 0; start < freshIds.length; start += 32) {
    const edges = await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL hnsw.iterative_scan = relaxed_order`);
      await tx.execute(sql`SET LOCAL hnsw.ef_search = 100`);
      return (
        await tx.execute<{ chunk_id: string; neighbor_chunk_id: string; sim: number }>(
          referenceNeighborEdgesSql(projectId, freshIds.slice(start, start + 32)),
        )
      ).rows;
    });
    for (const edge of edges) sources.add(edge.neighbor_chunk_id);
  }
  const ids = [...sources].sort();
  for (let start = 0; start < ids.length; start += 32) {
    const batch = ids.slice(start, start + 32);
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ`);
      await tx.execute(sql`SET LOCAL hnsw.iterative_scan = relaxed_order`);
      await tx.execute(sql`SET LOCAL hnsw.ef_search = 100`);
      await tx.execute(sql`SET LOCAL lock_timeout = '250ms'`);
      const edges = (
        await tx.execute<{ chunk_id: string; neighbor_chunk_id: string; sim: number }>(
          referenceNeighborEdgesSql(projectId, batch),
        )
      ).rows.sort((a, b) =>
        a.chunk_id === b.chunk_id
          ? a.neighbor_chunk_id.localeCompare(b.neighbor_chunk_id)
          : a.chunk_id.localeCompare(b.chunk_id),
      );
      const referenced = [...new Set(edges.flatMap((e) => [e.chunk_id, e.neighbor_chunk_id]))];
      if (referenced.length > 0)
        await tx.execute(sql`SELECT id FROM memory_chunks WHERE id IN (${list(referenced)})
          ORDER BY id FOR KEY SHARE NOWAIT`);
      await tx.execute(sql`SELECT chunk_id FROM memory_chunk_neighbors WHERE chunk_id IN (${list(batch)})
        ORDER BY chunk_id, neighbor_chunk_id FOR UPDATE NOWAIT`);
      await tx.execute(sql`DELETE FROM memory_chunk_neighbors WHERE chunk_id IN (${list(batch)})`);
      if (edges.length > 0)
        await tx.execute(sql`
          INSERT INTO memory_chunk_neighbors (chunk_id, neighbor_chunk_id, sim)
          SELECT * FROM unnest(
            ARRAY[${list(edges.map((e) => e.chunk_id))}]::text[],
            ARRAY[${list(edges.map((e) => e.neighbor_chunk_id))}]::text[],
            ARRAY[${sql.join(
              edges.map((e) => sql`${e.sim}::real`),
              sql`, `,
            )}]::real[])`);
    });
  }
  return ids.length;
}

/** Independent distance-only reference selection, also used by the refresh oracle. */
function referenceNeighborEdgesSql(projectId: string, sources: readonly string[]) {
  const list = (ids: readonly string[]) =>
    sql.join(
      ids.map((id) => sql`${id}`),
      sql`, `,
    );
  return sql`
    SELECT s.id AS chunk_id, n.id AS neighbor_chunk_id,
           GREATEST(-1, LEAST(1, 1 - (s.vector <=> n.vector)))::real AS sim
    FROM memory_chunks s
    CROSS JOIN LATERAL (
      SELECT c2.id, c2.vector FROM memory_chunks c2 JOIN memories m2 ON m2.id = c2.memory_id
      WHERE m2.project_id = ${projectId} AND m2.migrated_to_rule_at IS NULL
        AND c2.memory_id <> s.memory_id
      ORDER BY c2.vector <=> s.vector LIMIT ${CHUNK_NEIGHBOR_K_MAX}
    ) n
    WHERE s.id IN (${list(sources)})
      AND EXISTS (SELECT 1 FROM memories source_memory WHERE source_memory.id = s.memory_id
        AND source_memory.project_id = ${projectId} AND source_memory.migrated_to_rule_at IS NULL)`;
}

describePostgres("memory chunk-graph rebuild vs incremental reindex", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;
  let corpusCounter = 0;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "memory_graph_lock", schema: { kind: "app" } });
    seeder = await env.session("memory-graph-seeder");
  }, 180_000);

  afterAll(async () => {
    await env.destroy();
  });

  async function seedCorpus(
    label: string,
    opts: { migratedTail?: boolean; memoryCount?: number } = {},
  ): Promise<Corpus> {
    corpusCounter += 1;
    const suffix = `${label}-${String(corpusCounter)}`;
    const scaffold = await scaffoldTask(seeder.db, {
      withWorker: false,
      taskSlug: `mgl-${suffix}`,
    });
    const kindId = ulid();
    const kindName = `general-${suffix}`;
    await seeder.db.insert(memoryKinds).values({
      id: kindId,
      projectId: scaffold.projectId,
      name: kindName,
      description: "graph lock spec",
    });

    const seeded: SeededMemory[] = [];
    for (let m = 0; m < (opts.memoryCount ?? MEMORY_COUNT); m += 1) {
      const id = ulid();
      const migrated = opts.migratedTail === true && m === MEMORY_COUNT - 1;
      await seeder.db.insert(memories).values({
        id,
        projectId: scaffold.projectId,
        kindId,
        seq: m + 1,
        description: `memory ${String(m)}`,
        content: `content of memory ${String(m)}`,
        visibility: MEMORY_VISIBILITY_ALL,
        migratedToRuleAt: migrated ? new Date() : null,
      });
      const chunkIds: string[] = [];
      for (let c = 0; c < CHUNKS_PER_MEMORY; c += 1) {
        const chunkId = ulid();
        chunkIds.push(chunkId);
        await seeder.db.insert(memoryChunks).values({
          id: chunkId,
          memoryId: id,
          chunkIndex: c,
          kind: kindName,
          text: `memory ${String(m)} chunk ${String(c)}`,
          charStart: c * 10,
          charEnd: c * 10 + 9,
          vector: vector(m + c * 0.1),
        });
      }
      seeded.push({ id, seq: m + 1, chunkIds });
    }
    return { projectId: scaffold.projectId, kindId, kindName, memories: seeded };
  }

  async function deadlockCount(): Promise<number> {
    const rows = await env.readCommitted<{ deadlocks: number }>(
      "SELECT deadlocks::int AS deadlocks FROM pg_stat_database WHERE datname = current_database()",
    );
    return rows[0]?.deadlocks ?? 0;
  }

  /** Eligible chunks of `projectId` whose stored fan-out is short. */
  async function deficientChunks(
    projectId: string,
    expectedFanOut = EXPECTED_FAN_OUT,
  ): Promise<number> {
    const rows = await env.readCommitted<{ short: number }>(
      `
        SELECT count(*)::int AS short FROM (
          SELECT c.id, count(nb.neighbor_chunk_id) AS k
          FROM memory_chunks c
          JOIN memories m ON m.id = c.memory_id
          LEFT JOIN memory_chunk_neighbors nb ON nb.chunk_id = c.id
          WHERE m.project_id = $1 AND m.migrated_to_rule_at IS NULL
          GROUP BY c.id
        ) q
        WHERE q.k <> $2
      `,
      [projectId, expectedFanOut],
    );
    return rows[0]?.short ?? 0;
  }

  async function projectEdgeCount(projectId: string): Promise<number> {
    const rows = await env.readCommitted<{ edges: number }>(
      `
        SELECT count(*)::int AS edges
        FROM memory_chunk_neighbors nb
        JOIN memory_chunks c ON c.id = nb.chunk_id
        JOIN memories m ON m.id = c.memory_id
        WHERE m.project_id = $1
      `,
      [projectId],
    );
    return rows[0]?.edges ?? 0;
  }

  it("makes the incremental reindex wait for a parked batch instead of deadlocking", async () => {
    const corpus = await seedCorpus("cycle1");
    await buildChunkNeighborGraph(seeder.db, corpus.projectId);
    expect(await deficientChunks(corpus.projectId)).toBe(0);
    const deadlocksBefore = await deadlockCount();

    const rebuilder = await env.session("cycle1-rebuild");
    const writer = await env.session("cycle1-writer");
    const parked = barrier();
    const release = barrier();

    // Park the batch whose source is the FIRST memory's first chunk: its
    // neighbours are every other memory's chunks, so the writer below collides
    // with the key-share locks this batch holds.
    const parkOn = corpus.memories[0]?.chunkIds[0] ?? "";
    const target = corpus.memories[1] ?? { id: "", seq: 0, chunkIds: [] };

    const rebuilding = buildChunkNeighborGraph(rebuilder.db, corpus.projectId, {
      insertBatchSize: 1,
      hooks: {
        afterBatchWrite: async (sources) => {
          if (!sources.includes(parkOn)) return;
          parked.release();
          await release.wait;
        },
      },
    });
    await parked.wait;

    const writing = writer.db.transaction(async (tx) => {
      await applyMemoryIndex(tx, target.id, computedIndex(corpus.kindName, CHUNKS_PER_MEMORY, 7));
    });

    // The WRITER is the one that waits, and it waits on the rebuild.
    const blockers = await env.waitUntilBlocked(writer);
    expect(blockers).toContain(rebuilder.pid);
    // The rebuild holds its locks and wants nothing: it is parked in JS, not
    // queued behind the writer. That asymmetry is what makes a cycle impossible.
    await env.assertNotBlocked(rebuilder);
    expect(await settleState(writing)).toBe("pending");

    release.release();
    // BOTH commit. Once released the writer runs while the rebuild is still
    // batching, so a later batch does lose its prelock to it; the batch retry
    // budget outlasts that write instead of failing the rebuild over it.
    await expect(writing).resolves.toBeUndefined();
    await expect(rebuilding).resolves.toBeDefined();
    expect(await deadlockCount()).toBe(deadlocksBefore);

    // No cleanup rebuild: the fan-out check at the end of THAT rebuild saw the
    // replacement chunks and its repair pass filled them.
    expect(await deficientChunks(corpus.projectId)).toBe(0);
    expect(await projectEdgeCount(corpus.projectId)).toBe(TOTAL_CHUNKS * EXPECTED_FAN_OUT);

    await Promise.all([rebuilder.end(), writer.end()]);
  }, 120_000);

  it("makes a memory delete wait for the parked prune instead of deadlocking", async () => {
    // Cycle 2 in the production log: the rebuild's prune and a chunk delete's
    // cascade taking edge rows in opposite orders. The prune now only owns
    // edges whose source memory migrated to a rule, so seed exactly those and
    // park inside the transaction that deletes them.
    const corpus = await seedCorpus("cycle2", { migratedTail: true });
    const migrated = corpus.memories[MEMORY_COUNT - 1] ?? { id: "", seq: 0, chunkIds: [] };
    const victim = corpus.memories[0] ?? { id: "", seq: 0, chunkIds: [] };
    await buildChunkNeighborGraph(seeder.db, corpus.projectId);
    // Edges OUT of the migrated memory, pointing INTO the memory the writer
    // deletes, so the prune and the cascade contend for the same rows.
    await seeder.db.insert(memoryChunkNeighbors).values(
      migrated.chunkIds.map((chunkId, index) => ({
        chunkId,
        neighborChunkId: victim.chunkIds[index] ?? "",
        sim: 0.5,
      })),
    );
    const deadlocksBefore = await deadlockCount();

    const rebuilder = await env.session("cycle2-rebuild");
    const writer = await env.session("cycle2-writer");
    const parked = barrier();
    const release = barrier();

    const rebuilding = buildChunkNeighborGraph(rebuilder.db, corpus.projectId, {
      hooks: {
        afterPrune: async () => {
          parked.release();
          await release.wait;
        },
      },
    });
    await parked.wait;

    const deleting = writer.db.transaction(async (tx) => {
      await tx.delete(memories).where(eq(memories.id, victim.id));
    });

    const blockers = await env.waitUntilBlocked(writer);
    expect(blockers).toContain(rebuilder.pid);
    await env.assertNotBlocked(rebuilder);

    release.release();
    await expect(deleting).resolves.toBeUndefined();
    await expect(rebuilding).resolves.toBeDefined();
    expect(await deadlockCount()).toBe(deadlocksBefore);

    // Every edge whose source migrated is gone, and so is the deleted memory's.
    const remaining = await env.readCommitted<{ stale: number }>(
      `
        SELECT count(*)::int AS stale
        FROM memory_chunk_neighbors nb
        JOIN memory_chunks c ON c.id = nb.chunk_id
        JOIN memories m ON m.id = c.memory_id
        WHERE m.project_id = $1 AND m.migrated_to_rule_at IS NOT NULL
      `,
      [corpus.projectId],
    );
    expect(remaining[0]?.stale).toBe(0);

    await Promise.all([rebuilder.end(), writer.end()]);
  }, 120_000);

  it.each(["chunk", "edge", "prune"] as const)(
    "retries a short %s claim without a driver error and surfaces typed busy on exhaustion",
    async (target) => {
      const corpus = await seedCorpus(`busy-${target}`);
      await buildChunkNeighborGraph(seeder.db, corpus.projectId);

      // If a partial replacement were committed, the observer would see it
      // even when the new and old edge keys happen to match.
      const graph = async () =>
        env.readCommitted<{ chunk_id: string; neighbor_chunk_id: string; sim: number }>(
          `SELECT n.chunk_id, n.neighbor_chunk_id, n.sim FROM memory_chunk_neighbors n
           JOIN memory_chunks c ON c.id = n.chunk_id
           JOIN memories m ON m.id = c.memory_id
           WHERE m.project_id = $1 ORDER BY n.chunk_id, n.neighbor_chunk_id`,
          [corpus.projectId],
        );
      await seeder.db.execute(sql`
        UPDATE memory_chunk_neighbors n SET sim = -1
        FROM memory_chunks c JOIN memories m ON m.id = c.memory_id
        WHERE n.chunk_id = c.id AND m.project_id = ${corpus.projectId}
      `);
      if (target === "prune") {
        // Make the prune the only writer, with several rows to witness.
        await seeder.db
          .update(memories)
          .set({ migratedToRuleAt: new Date() })
          .where(eq(memories.projectId, corpus.projectId));
      }
      const before = await graph();
      expect(before).toHaveLength(TOTAL_CHUNKS * EXPECTED_FAN_OUT);
      const held = must(before[0], "edge to lock");
      const deadlocksBefore = await deadlockCount();
      const holder = await env.session(`busy-${target}-holder`);
      const rebuilder = await env.session(`busy-${target}-rebuild`);
      const trace = instrumentPostgresPool(rebuilder.db.$client);
      const clock = useFakeContentionClock();
      const site = target === "prune" ? "memory graph prune" : "memory graph batch";
      const attempts = () =>
        trace.queries.filter((query) =>
          query.sql
            .trimStart()
            .startsWith(
              target === "prune"
                ? "WITH expected_edges AS MATERIALIZED"
                : "WITH edges AS MATERIALIZED",
            ),
        );
      const expectSilent = () => {
        expect(trace.queries.filter((query) => query.errorCode !== undefined)).toEqual([]);
      };

      let holding = false;
      try {
        await holder.query("BEGIN");
        holding = true;
        if (target === "chunk") {
          await holder.query("SELECT id FROM memory_chunks WHERE id = $1 FOR UPDATE", [
            held.chunk_id,
          ]);
        } else {
          await holder.query(
            `SELECT 1 FROM memory_chunk_neighbors
             WHERE chunk_id = $1 AND neighbor_chunk_id = $2 FOR UPDATE`,
            [held.chunk_id, held.neighbor_chunk_id],
          );
        }

        // Keep the blocker through every attempt while a virtual clock drives
        // the real retry policy to exhaustion without sleeping.
        trace.start();
        const exhausted = buildChunkNeighborGraph(rebuilder.db, corpus.projectId);
        await expect(exhausted).rejects.toBeInstanceOf(LockContentionBusyError);
        await expect(exhausted).rejects.toHaveProperty("cause", expect.any(RowLockBusyError));
        await expect(exhausted).rejects.toMatchObject({ cause: { site, code: "55P03" } });
        expect(clock.elapsed()).toBe(LONG_CONTENTION_RETRY.budgetMs);
        expect(attempts().length).toBeGreaterThan(1);
        expect(trace.queries.filter((query) => query.kind === "rollback")).toHaveLength(
          attempts().length,
        );
        expectSilent();
        expect(await graph()).toEqual(before);

        trace.start();
        clock.sleep.mockImplementationOnce(async () => {
          // Retry backoff starts only after the completed skip probe and rollback.
          const [skipped] = attempts();
          expect(attempts()).toHaveLength(1);
          expect(skipped?.completedAt).toBeDefined();
          expect(trace.queries.at(-1)).toMatchObject({
            kind: "rollback",
            transaction: skipped?.transaction,
          });
          expectSilent();
          await env.assertNotBlocked(rebuilder);
          expect(await graph()).toEqual(before);
          await holder.query("COMMIT");
          holding = false;
        });
        await expect(buildChunkNeighborGraph(rebuilder.db, corpus.projectId)).resolves.toEqual(
          target === "prune"
            ? { chunks: 0, edges: 0 }
            : { chunks: TOTAL_CHUNKS, edges: before.length },
        );
        expect(attempts()).toHaveLength(2);
        const [skipped, retried] = attempts();
        expect(retried?.transaction).not.toBe(skipped?.transaction);
        expect(trace.queries).toContainEqual(
          expect.objectContaining({ kind: "commit", transaction: retried?.transaction }),
        );
        expectSilent();
        expect(await deadlockCount()).toBe(deadlocksBefore);
        if (target === "prune") {
          expect(await graph()).toEqual([]);
        } else {
          expect(await deficientChunks(corpus.projectId)).toBe(0);
          const rebuilt = await graph();
          expect(rebuilt).toHaveLength(before.length);
          expect(rebuilt.every((edge) => edge.sim !== -1)).toBe(true);
        }
      } finally {
        trace.restore();
        clock.restore();
        if (holding) await holder.query("ROLLBACK");
        await Promise.all([holder.end(), rebuilder.end()]);
      }
    },
  );

  it("carries on when a committed write replaces chunks it already enumerated", async () => {
    // The rebuild reads its source ids once, before any batch. A write that
    // lands mid-rebuild deletes those chunks and inserts new ones with fresh
    // ulids, so every id after the parked batch may name a row that no longer
    // exists. Each batch's prelock list comes from that batch's OWN ANN result,
    // so a vanished source contributes nothing and the batch commits; build the
    // list from the enumeration instead and every later batch fails forever.
    const corpus = await seedCorpus("replace");
    await buildChunkNeighborGraph(seeder.db, corpus.projectId);
    const deadlocksBefore = await deadlockCount();

    const rebuilder = await env.session("replace-rebuild");
    const writer = await env.session("replace-writer");
    const parked = barrier();
    const release = barrier();
    // Park on the LOWEST chunk id: every other batch is still ahead, so the
    // replaced memory's ids go stale while the rebuild sits on this one.
    const allIds = corpus.memories.flatMap((m) => m.chunkIds).sort((a, b) => a.localeCompare(b));
    const parkOn = allIds[0] ?? "";
    const replaced = corpus.memories.find((m) => !m.chunkIds.includes(parkOn));
    const staleIds = replaced?.chunkIds ?? [];
    // Ulids are creation-ordered, so this holds; assert it rather than let a
    // surprise turn the test into a no-op.
    expect(staleIds.every((id) => id > parkOn)).toBe(true);

    const rebuilding = buildChunkNeighborGraph(rebuilder.db, corpus.projectId, {
      insertBatchSize: 1,
      hooks: {
        afterBatchWrite: async (sources) => {
          if (!sources.includes(parkOn)) return;
          parked.release();
          await release.wait;
        },
      },
    });
    await parked.wait;

    // A full production write: old chunks deleted, new ones inserted with ulids
    // the rebuild's enumeration never saw. It blocks on the parked batch's
    // key-share locks first, which is the whole point of holding them.
    const writing = writer.db.transaction(async (tx) => {
      await applyMemoryIndex(
        tx,
        replaced?.id ?? "",
        computedIndex(corpus.kindName, CHUNKS_PER_MEMORY, 11),
      );
    });
    expect(await env.waitUntilBlocked(writer)).toContain(rebuilder.pid);
    release.release();

    await expect(writing).resolves.toBeUndefined();
    await expect(rebuilding).resolves.toBeDefined();
    expect(await deadlockCount()).toBe(deadlocksBefore);

    // The enumerated ids are gone, and no edge kept pointing at them.
    const stale = await env.readCommitted<{ n: number }>(
      "SELECT count(*)::int AS n FROM memory_chunks WHERE id = ANY($1::text[])",
      [`{${staleIds.join(",")}}`],
    );
    expect(stale[0]?.n).toBe(0);

    // No cleanup rebuild. The batches that ran after the replacement saw the
    // new chunks as neighbours, and the fan-out check at the end caught what
    // they could not, including the parked batch's own edges into chunks the
    // writer had since deleted.
    expect(await deficientChunks(corpus.projectId)).toBe(0);
    expect(await projectEdgeCount(corpus.projectId)).toBe(TOTAL_CHUNKS * EXPECTED_FAN_OUT);

    await Promise.all([rebuilder.end(), writer.end()]);
  }, 120_000);

  it("survives repeated unseamed races with a memory write and a delete", async () => {
    const deadlocksBefore = await deadlockCount();
    for (let round = 0; round < 5; round += 1) {
      const corpus = await seedCorpus(`race-${String(round)}`);
      await buildChunkNeighborGraph(seeder.db, corpus.projectId);
      const rebuilder = await env.session(`race-rebuild-${String(round)}`);
      const writer = await env.session(`race-writer-${String(round)}`);
      const target = corpus.memories[round % MEMORY_COUNT] ?? corpus.memories[0];

      const [rebuilt, written] = await Promise.allSettled([
        buildChunkNeighborGraph(rebuilder.db, corpus.projectId, { insertBatchSize: 1 }),
        writer.db.transaction(async (tx) => {
          await applyMemoryIndex(
            tx,
            target?.id ?? "",
            computedIndex(corpus.kindName, CHUNKS_PER_MEMORY, 20 + round),
          );
        }),
      ]);

      // Neither side is a casualty: the writer commits, and the rebuild rides
      // out whatever prelock it lost rather than failing the run.
      expect(written.status).toBe("fulfilled");
      expect(rebuilt.status).toBe("fulfilled");
      expect(await deadlockCount()).toBe(deadlocksBefore);

      // The one thing an unseamed race can still leave short is a write that
      // commits AFTER the fan-out check, invisible to every batch. That is the
      // documented insert-half race the dirty flag exists for, so converge the
      // same way the sweeper would before asserting the graph is complete.
      await buildChunkNeighborGraph(seeder.db, corpus.projectId);
      expect(await deficientChunks(corpus.projectId)).toBe(0);
      expect(await projectEdgeCount(corpus.projectId)).toBe(TOTAL_CHUNKS * EXPECTED_FAN_OUT);
      await Promise.all([rebuilder.end(), writer.end()]);
    }
  }, 240_000);

  it.each(["replace", "delete"] as const)(
    "incremental refresh vs chunk %s keeps the writer's dirty row and converges without deadlock",
    async (operation) => {
      const corpus = await seedCorpus(`incremental-${operation}`);
      await buildChunkNeighborGraph(seeder.db, corpus.projectId);
      await seeder.db.delete(memoryGraphWork);
      await seeder.db.delete(memoryGraphDirty);
      const dirtySource = must(corpus.memories[0], "dirty source");
      const victim = must(corpus.memories[1], "victim");
      await recordMemoryGraphDirty(seeder.db, corpus.projectId, [dirtySource.id]);
      const now = new Date(Date.now() + 60000);
      await armMemoryGraphWork(seeder.db, corpus.projectId, {
        now: new Date(now.getTime() - 3000),
      });
      const rebuilder = await env.session(`incremental-${operation}-refresh`);
      const writer = await env.session(`incremental-${operation}-writer`);
      const parked = barrier();
      const release = barrier();
      let didPark = false;
      const job = createMemoryGraphRefreshJob(rebuilder.db, {
        now: () => now,
        rebuild: (db, projectId, opts) =>
          refreshChunkNeighborGraph(db, projectId, {
            ...opts,
            insertBatchSize: 1,
            hooks: {
              afterBatchWrite: async () => {
                if (didPark) return;
                didPark = true;
                parked.release();
                await release.wait;
              },
            },
          }),
      });
      const item = must((await job.claim(rebuilder.db, { now, limit: 1 }))[0], "incremental claim");
      expect(item.row.projectId).toBe(corpus.projectId);
      const before = await deadlockCount();
      const running = job.run(item);
      const refreshSettled = Promise.allSettled([running]);
      let writing: Promise<void> | undefined;
      let writerSettled: Promise<PromiseSettledResult<void>[]> | undefined;
      try {
        await parked.wait;
        writing = writer.db.transaction(async (tx) => {
          if (operation === "replace") {
            await applyMemoryIndex(
              tx,
              victim.id,
              computedIndex(corpus.kindName, CHUNKS_PER_MEMORY, 42),
            );
          } else {
            await recordMemoryGraphChunkRemoval(tx, corpus.projectId, [victim.id]);
            await tx.delete(memories).where(eq(memories.id, victim.id));
          }
        });
        writerSettled = Promise.allSettled([writing]);
        expect(await env.waitUntilBlocked(writer, { operation: writing })).toContain(rebuilder.pid);
        await env.assertNotBlocked(rebuilder);
      } finally {
        release.release();
      }
      await writerSettled;
      await writing;
      await refreshSettled;
      await running;
      await job.complete(item, dueWorkOutcome(null));
      // Only the writer's own memory: the sources it cascaded edges away from are
      // found by the next pass's project scan.
      const pending = await readChunkGraphClaim(seeder.db, corpus.projectId);
      expect(pending.map((row) => row.memoryId)).toEqual([victim.id]);
      const next = must((await job.claim(rebuilder.db, { now, limit: 1 }))[0], "re-dirtied claim");
      await job.run(next);
      await job.complete(next, dueWorkOutcome(null));
      expect(await readChunkGraphClaim(seeder.db, corpus.projectId)).toEqual([]);
      expect(
        await deficientChunks(corpus.projectId, operation === "delete" ? 6 : EXPECTED_FAN_OUT),
      ).toBe(0);
      expect(await deadlockCount()).toBe(before);
      await Promise.all([rebuilder.end(), writer.end()]);
    },
    120000,
  );

  it("repairs a source whose edge into a replaced memory committed after the writer looked", async () => {
    const corpus = await seedCorpus("capture-gap", { memoryCount: 16 });
    await buildChunkNeighborGraph(seeder.db, corpus.projectId);
    await seeder.db.delete(memoryGraphWork);
    await seeder.db.delete(memoryGraphDirty);
    const fanOut = Math.min(CHUNK_NEIGHBOR_K_MAX, (16 - 1) * CHUNKS_PER_MEMORY);
    expect(await deficientChunks(corpus.projectId, fanOut)).toBe(0);
    const source = must(corpus.memories[0], "source memory");
    const sourceEdges = async () =>
      seeder.db
        .select({ chunkId: memoryChunkNeighbors.chunkId, id: memoryChunkNeighbors.neighborChunkId })
        .from(memoryChunkNeighbors)
        .where(inArray(memoryChunkNeighbors.chunkId, source.chunkIds));
    const stored = await sourceEdges();
    // V: every chunk is in every one of S's stored top-K lists.
    const victim = must(
      corpus.memories
        .slice(1)
        .find((memory) =>
          source.chunkIds.every((chunkId) =>
            memory.chunkIds.every((id) =>
              stored.some((edge) => edge.chunkId === chunkId && edge.id === id),
            ),
          ),
        ),
      "victim in S's top-K",
    );
    // No committed S→V edge is left for a writer to discover S through.
    await seeder.db
      .delete(memoryChunkNeighbors)
      .where(
        and(
          inArray(memoryChunkNeighbors.chunkId, source.chunkIds),
          inArray(memoryChunkNeighbors.neighborChunkId, victim.chunkIds),
        ),
      );
    expect((await sourceEdges()).filter((edge) => victim.chunkIds.includes(edge.id))).toEqual([]);
    expect((await sourceEdges()).length).toBe(CHUNKS_PER_MEMORY * (fanOut - CHUNKS_PER_MEMORY));
    await recordMemoryGraphDirty(seeder.db, corpus.projectId, [source.id]);
    const now = new Date(Date.now() + 60000);
    await armMemoryGraphWork(seeder.db, corpus.projectId, { now: new Date(now.getTime() - 3000) });

    const refresher = await env.session("capture-gap-refresh");
    const writer = await env.session("capture-gap-writer");
    const parked = barrier();
    const release = barrier();
    const written = barrier();
    const commit = barrier();
    let parkedOnce = false;
    let uncommittedSourceEdges = -1;
    const job = createMemoryGraphRefreshJob(refresher.db, {
      now: () => now,
      rebuild: (db, projectId, opts) =>
        refreshChunkNeighborGraph(db, projectId, {
          ...opts,
          hooks: {
            afterBatchWrite: async (sources, tx) => {
              if (parkedOnce || !sources.includes(source.chunkIds[0] ?? "")) return;
              parkedOnce = true;
              const rows = await tx.execute<{ edges: number }>(sql`
                SELECT count(*)::int AS edges FROM memory_chunk_neighbors
                WHERE chunk_id IN (${sql.join(
                  source.chunkIds.map((id) => sql`${id}`),
                  sql`, `,
                )})
                  AND neighbor_chunk_id IN (${sql.join(
                    victim.chunkIds.map((id) => sql`${id}`),
                    sql`, `,
                  )})`);
              uncommittedSourceEdges = rows.rows[0]?.edges ?? -1;
              parked.release();
              await release.wait;
            },
          },
        }),
    });
    const item = must((await job.claim(refresher.db, { now, limit: 1 }))[0], "first claim");
    expect(item.dirty.map((row) => row.memoryId)).toEqual([source.id]);
    const deadlocksBefore = await deadlockCount();
    const running = job.run(item);
    const runSettled = Promise.allSettled([running]);
    let writing: Promise<void> | undefined;
    let writerSettled: Promise<PromiseSettledResult<void>[]> | undefined;
    try {
      try {
        await parked.wait;
        expect(uncommittedSourceEdges).toBe(CHUNKS_PER_MEMORY * CHUNKS_PER_MEMORY);
        writing = writer.db.transaction(async (tx) => {
          // Opposite S on the circle: S is outside the replacement's top-K.
          await applyMemoryIndex(
            tx,
            victim.id,
            computedIndex(corpus.kindName, CHUNKS_PER_MEMORY, Math.PI),
          );
          written.release();
          await commit.wait;
        });
        writerSettled = Promise.allSettled([writing]);
        expect(await env.waitUntilBlocked(writer, { operation: writing })).toContain(refresher.pid);
        await env.assertNotBlocked(refresher);
      } finally {
        release.release();
      }
      // The cascade stays uncommitted until the first pass, its checks and its
      // settlement have all finished.
      await written.wait;
      await runSettled;
      await running;
      await job.complete(item, dueWorkOutcome(null));
    } finally {
      commit.release();
    }
    await writerSettled;
    await writing;
    await armMemoryGraphWork(seeder.db, corpus.projectId, { now: new Date(now.getTime() - 3000) });

    const pending = (await readChunkGraphClaim(seeder.db, corpus.projectId)).map(
      (row) => row.memoryId,
    );
    expect(pending).toContain(victim.id);
    expect(pending).not.toContain(source.id);
    expect(
      (await sourceEdges()).filter((edge) => source.chunkIds.includes(edge.chunkId)).length,
    ).toBe(CHUNKS_PER_MEMORY * (fanOut - CHUNKS_PER_MEMORY));
    const replacement = (
      await seeder.db
        .select({ id: memoryChunks.id })
        .from(memoryChunks)
        .where(eq(memoryChunks.memoryId, victim.id))
    ).map((row) => row.id);
    const replacementNeighbors = (
      await seeder.db.execute<{ neighbor_chunk_id: string }>(
        referenceNeighborEdgesSql(corpus.projectId, replacement),
      )
    ).rows.map((row) => row.neighbor_chunk_id);
    expect(replacementNeighbors).toHaveLength(CHUNKS_PER_MEMORY * fanOut);
    expect(replacementNeighbors.filter((id) => source.chunkIds.includes(id))).toEqual([]);

    const next = must((await job.claim(refresher.db, { now, limit: 1 }))[0], "second claim");
    await job.run(next);
    await job.complete(next, dueWorkOutcome(null));
    expect(await readChunkGraphClaim(seeder.db, corpus.projectId)).toEqual([]);
    expect(await deficientChunks(corpus.projectId, fanOut)).toBe(0);
    expect(await deadlockCount()).toBe(deadlocksBefore);
    await Promise.all([refresher.end(), writer.end()]);
  }, 120_000);

  it("reindexes a batch without deadlocking a live delete of a memory linked into it", async () => {
    const scaffold = await scaffoldTask(seeder.db, {
      withWorker: false,
      taskSlug: "mgl-reindex-race",
    });
    const projectId = scaffold.projectId;
    const kindId = ulid();
    const kindName = "general-reindex-race";
    await seeder.db
      .insert(memoryKinds)
      .values({ id: kindId, projectId, name: kindName, description: "graph lock spec" });
    // One chunk per memory; the ids fix the edge key order (b < a < d < c).
    const prefix = ulid();
    const chunk = { b: `${prefix}-1`, a: `${prefix}-2`, d: `${prefix}-3`, c: `${prefix}-4` };
    const id = { a: ulid(), b: ulid(), c: ulid(), d: ulid() };
    for (const [index, name] of (["a", "b", "c", "d"] as const).entries()) {
      await seeder.db.insert(memories).values({
        id: id[name],
        projectId,
        kindId,
        seq: index + 1,
        description: `memory ${name}`,
        content: `Reindexed content of memory ${name}, long enough to form one chunk of text.`,
        visibility: MEMORY_VISIBILITY_ALL,
      });
      await seeder.db.insert(memoryChunks).values({
        id: chunk[name],
        memoryId: id[name],
        chunkIndex: 0,
        kind: kindName,
        text: `memory ${name}`,
        charStart: 0,
        charEnd: 8,
        vector: vector(index),
      });
    }
    // C links into both reindexed memories; D→B is the edge a third session holds.
    await seeder.db.insert(memoryChunkNeighbors).values([
      { chunkId: chunk.c, neighborChunkId: chunk.a, sim: 0.5 },
      { chunkId: chunk.c, neighborChunkId: chunk.b, sim: 0.5 },
      { chunkId: chunk.d, neighborChunkId: chunk.b, sim: 0.5 },
    ]);
    const deadlocksBefore = await deadlockCount();
    const blocker = await env.session("reindex-race-blocker");
    const reindexer = await env.session("reindex-race-batch");
    const live = await env.session("reindex-race-live");
    const held = barrier();
    const release = barrier();
    const holding = blocker.db.transaction(async (tx) => {
      await tx.execute(sql`
        SELECT 1 FROM memory_chunk_neighbors
        WHERE chunk_id = ${chunk.d} AND neighbor_chunk_id = ${chunk.b} FOR UPDATE`);
      held.release();
      await release.wait;
    });
    let reindex: Promise<ReindexBatchResult | null> = Promise.resolve(null);
    try {
      await held.wait;
      // The batch (A, B) locks its edges in one key-ordered pass and waits at D→B,
      // the first of them, before it holds C→A or C→B.
      reindex = reindexProjectBatch(reindexer.db, projectId, { afterSeq: null, batchSize: 2 });
      expect(await env.waitUntilBlocked(reindexer, { operation: reindex })).toContain(blocker.pid);
      // Locking the batch one memory at a time would hold C→A here; this delete
      // would take C→B, wait on C→A, and close a cycle once D→B is released.
      await live.db.execute(sql`SET lock_timeout = '5s'`);
      await live.db.transaction(async (tx) => {
        await recordMemoryGraphChunkRemoval(tx, projectId, [id.c]);
        await tx.delete(memories).where(eq(memories.id, id.c));
      });
      release.release();
      await holding;
      await reindex;
    } finally {
      release.release();
      await Promise.allSettled([holding, reindex]);
      await live.db.execute(sql`RESET lock_timeout`);
      await Promise.all([blocker, reindexer, live].map((session) => session.end()));
    }
    expect(await deadlockCount()).toBe(deadlocksBefore);
    const left = await env.readCommitted<{ id: string }>(
      "SELECT id FROM memory_chunks WHERE id IN ($1, $2, $3, $4) ORDER BY id",
      [chunk.a, chunk.b, chunk.c, chunk.d],
    );
    expect(left.map((row) => row.id)).toEqual([chunk.d]);
    const dirty = await readChunkGraphClaim(seeder.db, projectId);
    expect(dirty.map((row) => row.memoryId).sort()).toEqual([id.a, id.b, id.c].sort());
  }, 120_000);

  it("reindexes a batch without deadlocking an edit of a memory inside it", async () => {
    const scaffold = await scaffoldTask(seeder.db, {
      withWorker: false,
      taskSlug: "mgl-reindex-edit",
    });
    const projectId = scaffold.projectId;
    const kindId = ulid();
    const kindName = "general-reindex-edit";
    await seeder.db
      .insert(memoryKinds)
      .values({ id: kindId, projectId, name: kindName, description: "graph lock spec" });
    const prefix = ulid();
    const chunk = { a: `${prefix}-1`, b: `${prefix}-2` };
    const id = { a: ulid(), b: ulid() };
    for (const [index, name] of (["a", "b"] as const).entries()) {
      await seeder.db.insert(memories).values({
        id: id[name],
        projectId,
        kindId,
        seq: index + 1,
        description: `memory ${name}`,
        content: `Reindexed content of memory ${name}, long enough to form one chunk of text.`,
        visibility: MEMORY_VISIBILITY_ALL,
      });
      await seeder.db.insert(memoryChunks).values({
        id: chunk[name],
        memoryId: id[name],
        chunkIndex: 0,
        kind: kindName,
        text: `memory ${name}`,
        charStart: 0,
        charEnd: 8,
        vector: vector(index),
      });
    }
    await seeder.db.insert(memoryChunkNeighbors).values([
      { chunkId: chunk.a, neighborChunkId: chunk.b, sim: 0.5 },
      { chunkId: chunk.b, neighborChunkId: chunk.a, sim: 0.5 },
    ]);
    const deadlocksBefore = await deadlockCount();
    const reindexer = await env.session("reindex-edit-batch");
    const live = await env.session("reindex-edit-live");
    const held = barrier();
    const release = barrier();
    await live.db.execute(sql`SET lock_timeout = '5s'`);
    // An edit holds B's row from its UPDATE until it indexes B, as the memory
    // routers do.
    const editing = live.db.transaction(async (tx) => {
      await tx.update(memories).set({ description: "edited b" }).where(eq(memories.id, id.b));
      held.release();
      await release.wait;
      await applyMemoryIndex(tx, id.b, computedIndex(kindName, 1, 7));
    });
    let reindex: Promise<ReindexBatchResult | null> = Promise.resolve(null);
    try {
      await held.wait;
      // The batch (A, B) takes its memory rows in id order and waits at B before
      // any edge lock. Locking edges first would hold A↔B here, and the edit's
      // prelock on them would close a cycle with the batch's update of B.
      reindex = reindexProjectBatch(reindexer.db, projectId, { afterSeq: null, batchSize: 2 });
      expect(await env.waitUntilBlocked(reindexer, { operation: reindex })).toContain(live.pid);
      release.release();
      await editing;
      expect(await reindex).toMatchObject({ processed: 2 });
    } finally {
      release.release();
      await Promise.allSettled([editing, reindex]);
      await live.db.execute(sql`RESET lock_timeout`);
      await Promise.all([reindexer, live].map((session) => session.end()));
    }
    expect(await deadlockCount()).toBe(deadlocksBefore);
    const [edited] = await env.readCommitted<{ description: string }>(
      "SELECT description FROM memories WHERE id = $1",
      [id.b],
    );
    expect(edited?.description).toBe("edited b");
    const dirty = await readChunkGraphClaim(seeder.db, projectId);
    expect(dirty.map((row) => row.memoryId).sort()).toEqual([id.a, id.b].sort());
  }, 120_000);

  it("indexes more memories and chunks in one transaction than one statement can bind", async () => {
    const scaffold = await scaffoldTask(seeder.db, {
      withWorker: false,
      taskSlug: "mgl-bulk-index",
    });
    const projectId = scaffold.projectId;
    const kindId = ulid();
    const kindName = "general-bulk-index";
    await seeder.db
      .insert(memoryKinds)
      .values({ id: kindId, projectId, name: kindName, description: "graph lock spec" });
    // 65,536 existing memories: one id bind each would exceed the limit in the
    // chunk delete, and two each in the description update. The first memory's
    // 8,200 chunks would need 65,600 binds in one insert.
    const prefix = ulid();
    await seeder.db.execute(sql`
      INSERT INTO memories (id, project_id, kind_id, seq, description, content, visibility)
      SELECT ${prefix} || '-' || lpad(g::text, 5, '0'), ${projectId}, ${kindId}, g,
             'bulk memory', 'bulk content', ${MEMORY_VISIBILITY_ALL}
      FROM generate_series(1, 65536) g`);
    const ids = Array.from(
      { length: 65_536 },
      (_, i) => `${prefix}-${String(i + 1).padStart(5, "0")}`,
    );
    const chunked = computedIndex(kindName, 8200, 1);
    // The last memory of every 4,096 gets a description vector, so a skipped
    // description-update slice leaves its sample null.
    const described = ids.filter((_, i) => i === 0 || i % 4096 === 4095);
    await seeder.db.transaction((tx) =>
      applyMemoryIndexes(
        tx,
        projectId,
        ids.map((memoryId, i) => ({
          memoryId,
          index:
            i === 0
              ? chunked
              : { chunks: [], descriptionVector: i % 4096 === 4095 ? vector(2) : null },
          existing: true,
        })),
      ),
    );
    const [written] = await env.readCommitted<{ chunks: number; described: string[] }>(
      `SELECT (SELECT count(*)::int FROM memory_chunks c JOIN memories m ON m.id = c.memory_id
               WHERE m.project_id = $1) AS chunks,
              (SELECT coalesce(array_agg(id ORDER BY id), '{}') FROM memories
               WHERE project_id = $1 AND description_embedding IS NOT NULL) AS described`,
      [projectId],
    );
    expect(written).toEqual({ chunks: 8200, described });
    expect(await readChunkGraphClaim(seeder.db, projectId)).toHaveLength(ids.length);
  }, 300_000);

  it("coalesces five writers across 30 memories and accounts for every refresh pass", async () => {
    const corpus = await seedCorpus("burst", { memoryCount: 30 });
    await buildChunkNeighborGraph(seeder.db, corpus.projectId);
    await seeder.db.delete(memoryGraphWork);
    await seeder.db.delete(memoryGraphDirty);
    const writerSql: string[][] = Array.from({ length: 5 }, () => []);
    const writers = await Promise.all(
      writerSql.map((queries, i) =>
        env.session(`burst-writer-${String(i)}`, {
          onQuery: (query) => {
            queries.push(query);
          },
        }),
      ),
    );
    const now = new Date(Date.now() + 60000);
    const writeBurst = async (generation: number) => {
      await Promise.all(
        writers.map(async (writer, i) => {
          for (const memory of corpus.memories.slice(i * 6, i * 6 + 6)) {
            await writer.db.transaction((tx) =>
              applyMemoryIndex(
                tx,
                memory.id,
                computedIndex(corpus.kindName, 3, memory.seq + generation),
              ),
            );
          }
          await armMemoryGraphWork(writer.db, corpus.projectId, {
            now: new Date(now.getTime() - 3000),
          });
        }),
      );
    };
    await writeBurst(10);
    const captured = await readChunkGraphClaim(seeder.db, corpus.projectId);
    expect(captured).toHaveLength(30);
    expect(new Set(captured.map((r) => r.memoryId)).size).toBe(30);
    const queries: string[] = [];
    const runner = await env.session("burst-runner", {
      onQuery: (query) => {
        queries.push(query);
      },
    });
    const parked = barrier();
    const release = barrier();
    let wrote = false;
    let didPark = false;
    const job = createMemoryGraphRefreshJob(runner.db, {
      now: () => now,
      rebuild: (db, projectId, opts) =>
        refreshChunkNeighborGraph(db, projectId, {
          ...opts,
          hooks: {
            afterBatchWrite: () => {
              wrote = true;
              return Promise.resolve();
            },
          },
          onBatch: async () => {
            await opts.onBatch?.();
            if (!wrote || didPark) return;
            didPark = true;
            parked.release();
            await release.wait;
          },
        }),
    });
    const item = must((await job.claim(runner.db, { now, limit: 1 }))[0], "burst first claim");
    const running = job.run(item);
    const settled = Promise.allSettled([running]);
    try {
      await parked.wait;
      await writeBurst(20);
    } finally {
      release.release();
      await settled;
    }
    await running;
    await job.complete(item, dueWorkOutcome(null));
    const remaining = await readChunkGraphClaim(seeder.db, corpus.projectId);
    expect(remaining).toHaveLength(30);
    expect(
      remaining.every(
        (r) => r.revision !== captured.find((c) => c.memoryId === r.memoryId)?.revision,
      ),
    ).toBe(true);
    const firstPassSql = queries.length;
    const next = must((await job.claim(runner.db, { now, limit: 1 }))[0], "burst second claim");
    await job.run(next);
    await job.complete(next, dueWorkOutcome(null));
    expect(await readChunkGraphClaim(seeder.db, corpus.projectId)).toEqual([]);
    expect(await job.claim(runner.db, { now, limit: 1 })).toEqual([]);
    expect(await deficientChunks(corpus.projectId, 30)).toBe(0);
    const secondPassSql = queries.length - firstPassSql;
    const foreground = writerSql.flat();
    expect({
      firstPassSql,
      secondPassSql,
      total: queries.length,
      foreground: foreground.length,
      perWriter: writerSql.map((q) => q.length),
    }).toEqual({
      firstPassSql: 47,
      secondPassSql: 54,
      total: 101,
      // Sixty index replacements at eight statements each, plus ten post-commit arms.
      foreground: 490,
      perWriter: [98, 98, 98, 98, 98],
    });
    // Fresh reverse discovery must keep the bounded ANN path, not flatten the corpus.
    expect(queries.filter((q) => q.includes("WITH corpus AS MATERIALIZED"))).toHaveLength(0);
    expect(queries.some((q) => q.includes("CROSS JOIN LATERAL"))).toBe(true);
    // Continuous session accounting includes claim, run, repair/retries and settlement.
    console.log("graph burst SQL", { firstPassSql, secondPassSql, total: queries.length });
    // Foreground indexing never performs ANN discovery or materialized edge writes.
    console.log("graph foreground SQL", {
      statements: foreground.length,
      perWriter: writerSql.map((q) => q.length),
    });
    expect(
      foreground.some(
        (q) => q.includes("<=>") || /(?:INSERT INTO|DELETE FROM) memory_chunk_neighbors/i.test(q),
      ),
    ).toBe(false);
    await Promise.all([...writers, runner].map((session) => session.end()));
  }, 180_000);

  it("writes the same graph as the per-statement reference refresh on the prod-shaped fixture", async () => {
    const scaffold = await scaffoldTask(seeder.db, { withWorker: false, taskSlug: "mgl-identity" });
    const projectId = scaffold.projectId;
    const fixture = await seedMemoryGraphRefreshFixture(seeder.db, projectId);
    const memoryIds = (await readChunkGraphClaim(seeder.db, projectId)).map((row) => row.memoryId);
    expect([...memoryIds].sort()).toEqual([...fixture.rechunkedMemoryIds].sort());
    // The re-chunk cascaded edges away from sources it did not dirty.
    const short = await shortUndirtiedChunkIds(seeder.db, projectId);
    expect(short.length).toBeGreaterThan(0);

    // Every edge of the project as exact float4 text, in key order.
    const graph = async () =>
      (
        await env.readCommitted<{ chunk_id: string; neighbor_chunk_id: string; sim: string }>(
          `SELECT n.chunk_id, n.neighbor_chunk_id, n.sim::text AS sim
           FROM memory_chunk_neighbors n
           JOIN memory_chunks c ON c.id = n.chunk_id
           JOIN memories m ON m.id = c.memory_id
           WHERE m.project_id = $1
           ORDER BY n.chunk_id COLLATE "C", n.neighbor_chunk_id COLLATE "C"`,
          [projectId],
        )
      ).map((row) => `${row.chunk_id} ${row.neighbor_chunk_id} ${row.sim}`);
    const before = await graph();
    const restore = async () => {
      await seeder.db.execute(sql`
        DELETE FROM memory_chunk_neighbors n USING memory_chunks c, memories m
        WHERE c.id = n.chunk_id AND m.id = c.memory_id AND m.project_id = ${projectId}`);
      await seeder.db.execute(sql`
        INSERT INTO memory_chunk_neighbors (chunk_id, neighbor_chunk_id, sim)
        SELECT split_part(e, ' ', 1), split_part(e, ' ', 2), split_part(e, ' ', 3)::real
        FROM unnest(${`{${before.map((e) => `"${e}"`).join(",")}}`}::text[]) e`);
      expect(await graph()).toEqual(before);
    };

    // Isolate product refresh from fixture creation, observers and the reference implementation.
    const trace = instrumentPostgresPool(seeder.db.$client);
    trace.start();
    let batched: Awaited<ReturnType<typeof refreshChunkNeighborGraph>>;
    try {
      batched = await refreshChunkNeighborGraph(seeder.db, projectId, { memoryIds });
    } finally {
      trace.stop();
      trace.restore();
    }
    const cost = {
      statements: trace.queries.length,
      begins: trace.queries.filter((q) => q.kind === "begin").length,
      commits: trace.queries.filter((q) => q.kind === "commit").length,
    };
    console.log("prod-shaped direct refresh SQL", cost);
    const batchedGraph = await graph();
    await restore();
    const legacySources = await referenceRefresh(seeder.db, projectId, memoryIds, short);
    const legacyGraph = await graph();

    expect(batched.chunks).toBe(legacySources);
    expect(batchedGraph).not.toEqual(before);
    expect(batchedGraph.length).toBe(legacyGraph.length);
    expect(batchedGraph).toEqual(legacyGraph);
    const fresh = new Set(fixture.freshChunkIds);
    expect(batchedGraph.filter((edge) => fresh.has(edge.split(" ")[0] ?? "")).length).toBe(
      fixture.freshChunkIds.length * CHUNK_NEIGHBOR_K_MAX,
    );
    // No job/lease wrapper here: write batches and discovery batches × 4, plus
    // source enumeration, candidate scan and edge count. Includes BEGIN/COMMIT.
    expect(cost).toEqual({ statements: 205, begins: 50, commits: 50 });
  }, 600_000);
  it("matches exact repair distances, float4 similarities and boundary ties in one selection statement", async () => {
    const queries: string[] = [];
    const reader = await env.session("exact-equivalence", {
      onQuery: (query) => queries.push(query),
    });
    interface Edge extends Record<string, string | number> {
      chunk_id: string;
      neighbor_chunk_id: string;
      sim: number;
      distance: number;
    }
    try {
      const noise = await seedCorpus("exact-noise", { memoryCount: 40 });
      for (const shape of [
        {
          name: "batch32",
          memories: MEMORY_GRAPH_REFRESH_BATCH32.memories,
          chunksPerMemory: 8,
          clusters: 16,
        },
        { name: "multi-project", memories: 40, chunksPerMemory: 2, migratedMemories: 2 },
        { name: "ties", memories: 48, chunksPerMemory: 1 },
        { name: "high-fanout", memories: 6, chunksPerMemory: 2, skewMemoryChunks: 160 },
        { name: "small", memories: 4, chunksPerMemory: 3 },
      ]) {
        const scaffold = await scaffoldTask(seeder.db, {
          withWorker: false,
          taskSlug: `exact-${shape.name}`,
        });
        const projectId = scaffold.projectId;
        const corpus = await seedSyntheticCorpus(seeder.db, { projectId, ...shape });
        if (shape.name === "ties") {
          // More than K identical candidates plus one strictly closer neighbour.
          await seeder.db.execute(sql`UPDATE memory_chunks SET vector =
            ('[' || '1,0,' || repeat('0,', 381) || '0]')::vector
            WHERE memory_id IN (SELECT id FROM memories WHERE project_id = ${projectId})`);
          await seeder.db.execute(sql`UPDATE memory_chunks SET vector =
            ('[' || '0.8,0.6,' || repeat('0,', 381) || '0]')::vector
            WHERE memory_id IN (${corpus.memoryIds[0]}, ${corpus.memoryIds[1]})`);
        }
        const ids = (
          await seeder.db.execute<{ id: string }>(sql`
          SELECT c.id FROM memory_chunks c JOIN memories m ON m.id = c.memory_id
          WHERE m.project_id = ${projectId} ORDER BY c.id LIMIT 32`)
        ).rows.map((r) => r.id);
        // Source authorization stays effective even for a stale caller id list.
        const sources = [...ids, ...must(noise.memories[0], "noise memory").chunkIds];
        const list = sql.join(
          sources.map((id) => sql`${id}`),
          sql`, `,
        );
        await reader.db.transaction(
          async (tx) => {
            await tx.execute(sql`SET LOCAL enable_indexscan = off`);
            const enrich = (selection: ReturnType<typeof exactNeighborEdgesSql>) => sql`
            SELECT e.*, s.vector <=> c.vector AS distance FROM (${selection}) e
            JOIN memory_chunks s ON s.id = e.chunk_id
            JOIN memory_chunks c ON c.id = e.neighbor_chunk_id`;
            const before = queries.length;
            const baseline = (
              await tx.execute<Edge>(enrich(referenceNeighborEdgesSql(projectId, sources)))
            ).rows;
            const optimized = (
              await tx.execute<Edge>(enrich(exactNeighborEdgesSql(projectId, sources)))
            ).rows;
            expect(queries.length - before).toBe(2); // One read per batch for either implementation.
            const candidates = (
              await tx.execute<Edge>(sql`
            SELECT s.id AS chunk_id, c.id AS neighbor_chunk_id,
              GREATEST(-1, LEAST(1, 1 - (s.vector <=> c.vector)))::real AS sim,
              s.vector <=> c.vector AS distance
            FROM memory_chunks s JOIN memories sm ON sm.id = s.memory_id
            CROSS JOIN memory_chunks c JOIN memories m ON m.id = c.memory_id
            WHERE s.id IN (${list}) AND sm.project_id = ${projectId} AND sm.migrated_to_rule_at IS NULL
              AND m.project_id = ${projectId} AND m.migrated_to_rule_at IS NULL
              AND c.memory_id <> s.memory_id`)
            ).rows;
            for (const id of sources) {
              const all = candidates
                .filter((e) => e.chunk_id === id)
                .sort((a, b) => a.distance - b.distance);
              const expected = all.slice(0, CHUNK_NEIGHBOR_K_MAX);
              const boundary = expected.at(-1)?.distance;
              if (shape.name === "ties" && expected.length === CHUNK_NEIGHBOR_K_MAX) {
                expect(
                  all.filter((e) => boundary !== undefined && e.distance <= boundary).length,
                ).toBeGreaterThan(expected.length);
              }
              const strict = all.filter((e) => boundary !== undefined && e.distance < boundary);
              const key = (e: Edge) =>
                `${e.neighbor_chunk_id}:${String(e.sim)}:${String(e.distance)}`;
              // The fill guard's own count matches the independent candidate set.
              for (const e of optimized.filter((row) => row.chunk_id === id))
                expect(Number(e.expected)).toBe(expected.length);
              for (const selected of [baseline, optimized]) {
                const edges = selected.filter((e) => e.chunk_id === id);
                expect(edges.length).toBe(expected.length);
                expect(new Set(edges.map((e) => e.neighbor_chunk_id)).size).toBe(edges.length);
                expect(edges.map((e) => e.distance).sort((a, b) => a - b)).toEqual(
                  expected.map((e) => e.distance),
                );
                const keys = new Set(edges.map(key));
                for (const e of strict) expect(keys.has(key(e))).toBe(true);
                const eligible = new Set(all.map(key));
                for (const e of edges) expect(eligible.has(key(e))).toBe(true);
              }
            }
            if (shape.name === "batch32" && process.env.UNC_SQL_PROFILE === "1") {
              // Same snapshot, batch size and work_mem; EXPLAIN includes execution, buffers and spill.
              console.log("exact repair work_mem", (await tx.execute(sql`SHOW work_mem`)).rows);
              for (const [name, selection] of [
                ["baseline", referenceNeighborEdgesSql(projectId, ids)],
                ["materialized", exactNeighborEdgesSql(projectId, ids)],
              ] as const) {
                for (let run = 0; run < 3; run++) {
                  const plan = await tx.execute(
                    sql`EXPLAIN (ANALYZE, BUFFERS, MEMORY, FORMAT JSON) ${selection}`,
                  );
                  console.log("exact repair plan", name, run, JSON.stringify(plan.rows));
                }
              }
            }
          },
          { isolationLevel: "repeatable read" },
        );
      }
    } finally {
      await reader.end();
    }
  }, 180_000);
});
