import { attachFixtureRepository } from "../helpers/fixtures";
import { memories } from "@/server/db/schema";
import { eq } from "drizzle-orm";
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
// `buildChunkNeighborGraph` against a corpus big enough for the ANN path to
// actually run.
//
// The graph tests that existed before this file used ~6-chunk corpora. At that
// size PGlite seq-scans and sorts, which is EXACT — so the HNSW path, the
// post-filters that hang off it, and the repair pass were all unreachable, and
// a rebuild that lost 63% of its edges would have gone green. Everything here
// is sized to reach the index scan.
//
// Two things that will otherwise be misread:
//
//  1. PGlite runs Postgres as single-threaded WASM in this process, so query
//     duration scales with runner contention. The responsive-loop regression
//     uses a load-independent property instead: each graph batch yields through
//     `setImmediate`. The shipped batch size gives roughly 50 turns for this
//     fixture, while the known oversized batch gives fewer than 10. Statement
//     logging separately pins the ANN settings that avoid the repair pass.
//  2. **The concurrent-write race cannot be tested here at all.** PGlite has
//     exactly one backend. Two async callers issuing raw BEGIN/COMMIT get one
//     flattened transaction, where the second caller's COMMIT commits the
//     first's uncommitted work — a test written that way asserts against
//     nonsense, confidently. What is covered instead: the isolation level as a
//     property (REPEATABLE READ per batch, which turns the delete half of the
//     race into a retryable 40001), and the conditional clear that repairs the
//     insert half. What blocks on what, and that the rebuild never waits, lives
//     in `tests/concurrency/memory-graph-rebuild-lock.postgres.test.ts`.
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { ulid } from "ulid";
import type { PGlite } from "@electric-sql/pglite";
import { memoryChunkNeighbors, projects } from "@/server/db/schema";
import { CHUNK_NEIGHBOR_K_MAX } from "@/server/engine/memory/embedding/config";
import {
  buildChunkNeighborGraph,
  underfilledExactSources,
} from "@/server/engine/memory/embedding/graph";
import {
  clearChunkGraphRefresh,
  readChunkGraphClaim,
} from "@/server/engine/memory/embedding/graph-refresh";
import { getAuth } from "@/server/auth/auth";
import { setTestDb } from "@/server/db/client";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import {
  createTestDatabase,
  destroyTestDatabase,
  observeTestDatabase,
  type TestDb,
} from "../helpers/db";
import { signUpAndCreateOrganization } from "../helpers/fixtures";
import { seedSyntheticCorpus } from "../helpers/synthetic-corpus";

// The reindex mutation (used by the conditional-clear test) re-embeds the
// corpus. No real model: the chunk vectors under test come from SQL, and this
// mock only has to return something of the right shape.
vi.mock("@/server/engine/memory/embedding/embed", () => ({
  embed: vi.fn((texts: string[]) =>
    Promise.resolve(texts.map(() => Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0)))),
  ),
  embedOne: vi.fn(() => Promise.resolve(Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0)))),
  resetExtractor: vi.fn(),
}));

// ── Corpus shape ────────────────────────────────────────────────────────────
// DO NOT TRIM THESE FOR SPEED. The size is the test.
//
// The planner only reaches `memory_chunks_vector_ann_idx` for the rebuild's
// lateral once the TARGET project's eligible set is large enough that joining
// `memories` first and sorting that project's chunks exactly stops being
// cheaper. Measured on this fixture, with the shipped knobs:
//
//   200 / 400 / 800 eligible → hash join + top-N heapsort. EXACT. ANN never
//                              touched, starvation unreachable, and every
//                              assertion in this file passes while testing
//                              nothing about the code path it names.
//   ~1600 eligible           → HNSW index scan. What we want.
//   ~3200 eligible           → flips back to exact.
//
// A smaller, faster fixture does not make this file weaker in a way anyone
// would notice — it makes it green and empty, which is the exact failure this
// file exists to prevent.
const TARGET_MEMORIES = 200;
const TARGET_CHUNKS_PER_MEMORY = 7;
/** First memory holds this many, so the own-memory post-filter has real work. */
const TARGET_SKEW_CHUNKS = 200;
/** Tail memories marked `migrated_to_rule_at` — the filter's negative case. */
const TARGET_MIGRATED_MEMORIES = 2;
/** 200 + 197×7 — what the rebuild must produce edges for. */
const TARGET_ELIGIBLE_CHUNKS =
  TARGET_SKEW_CHUNKS + (TARGET_MEMORIES - 1 - TARGET_MIGRATED_MEMORIES) * TARGET_CHUNKS_PER_MEMORY;
/** Chunks of the migrated tail: present in the table, absent from the graph. */
const TARGET_MIGRATED_CHUNKS = TARGET_MIGRATED_MEMORIES * TARGET_CHUNKS_PER_MEMORY;
/** Out-of-project chunks in the global HNSW index, per noise project. */
const NOISE_MEMORIES = 20;
const NOISE_CHUNKS_PER_MEMORY = 5;
/** Too small to supply K neighbors — exercises the `LEAST(K, …)` branch. */
const TINY_MEMORIES = 4;
const TINY_CHUNKS_PER_MEMORY = 3;

/** A Drizzle transaction handle from `TestDb`. */
type Tx = Parameters<Parameters<TestDb["transaction"]>[0]>[0];

/**
 * A `TestDb` whose `transaction` runs `hook` on the transaction handle after the
 * body and before COMMIT — the only window in which anything about the
 * rebuild's own transaction is observable from outside it.
 *
 * `Object.create` rather than a Proxy: every member not shadowed here resolves
 * through the prototype chain to the real handle, so nothing inside Drizzle ever
 * sees a wrapper as `this`.
 */
function withTxHook(target: TestDb, hook: (tx: Tx) => Promise<void> | void): TestDb {
  const transaction: TestDb["transaction"] = (cb, config) =>
    target.transaction(async (tx) => {
      const out = await cb(tx);
      await hook(tx);
      return out;
    }, config);
  return Object.assign(Object.create(target) as TestDb, { transaction });
}

/** `current_setting('transaction_isolation')` on an open transaction handle. */
async function isolationOf(tx: Tx): Promise<string> {
  const r = await tx.execute(sql`SELECT current_setting('transaction_isolation') AS iso`);
  return (r.rows as { iso: string }[])[0]?.iso ?? "";
}

interface FanOut {
  /** Eligible source chunks in the project. */
  chunks: number;
  /** Chunks whose stored fan-out differs from `LEAST(K, eligible - ownMemory)`. */
  mismatches: number;
  minActual: number;
  maxActual: number;
  minExpected: number;
  maxExpected: number;
  edges: number;
}

describe("buildChunkNeighborGraph — SQL/ANN rebuild", () => {
  let db: TestDb;
  let pglite: PGlite;
  let accountId: string;
  let baseCtx: Awaited<ReturnType<typeof createTRPCContext>>;
  /** ~350 chunks, one 120-chunk memory, two migrated memories. */
  let targetProjectId: string;
  /** Out-of-project chunks that dominate the global HNSW index. */
  let noiseProjectAId: string;
  let noiseProjectBId: string;
  /** Small enough that the corpus cannot supply K neighbors — the LEAST branch. */
  let tinyProjectId: string;
  let projectCounter = 0;
  let defaultRebuildQueries: string[];
  let defaultRebuildTurns = 0;

  async function makeProject(): Promise<string> {
    projectCounter += 1;
    const id = ulid();
    await db.insert(projects).values({
      id,
      slug: `gsr-proj-${String(projectCounter)}`,
      accountId,
    });
    await attachFixtureRepository(
      db,
      { accountId: accountId, projectId: id },
      { repoUrl: "https://github.com/o/r", defaultBranch: "main", forgeRepoId: "123" },
    );
    return id;
  }

  beforeAll(async () => {
    const r = await createTestDatabase();
    db = r.db;
    pglite = r.pglite;

    const auth = await getAuth();
    const signUp = await signUpAndCreateOrganization({
      auth,
      email: "graph@example.com",
      password: "password12345",
      handle: "graph",
      organizationHandle: "graph-org",
    });
    accountId = signUp.organizationId;
    baseCtx = await createTRPCContext(signUp.headers);

    targetProjectId = await makeProject();
    noiseProjectAId = await makeProject();
    noiseProjectBId = await makeProject();
    tinyProjectId = await makeProject();

    // See the corpus-shape constants above for why these numbers and not
    // smaller ones. The skewed memory is 13% of the eligible set, so its
    // chunks' own-memory post-filter rejects an eighth of everything the index
    // hands back.
    await seedSyntheticCorpus(db, {
      projectId: targetProjectId,
      memories: TARGET_MEMORIES,
      chunksPerMemory: TARGET_CHUNKS_PER_MEMORY,
      skewMemoryChunks: TARGET_SKEW_CHUNKS,
      migratedMemories: TARGET_MIGRATED_MEMORIES,
    });
    // Two other projects' chunks. Every one is a candidate the HNSW index will
    // return and the project post-filter must reject — the shape that made the
    // un-tuned scan under-fill in production.
    await seedSyntheticCorpus(db, {
      projectId: noiseProjectAId,
      memories: NOISE_MEMORIES,
      chunksPerMemory: NOISE_CHUNKS_PER_MEMORY,
    });
    await seedSyntheticCorpus(db, {
      projectId: noiseProjectBId,
      memories: NOISE_MEMORIES,
      chunksPerMemory: NOISE_CHUNKS_PER_MEMORY,
    });
    await seedSyntheticCorpus(db, {
      projectId: tinyProjectId,
      memories: TINY_MEMORIES,
      chunksPerMemory: TINY_CHUNKS_PER_MEMORY,
    });

    // Measure the default rebuild once for fan-out, plan knobs and event-loop yields.
    const { db: observed, queries } = observeTestDatabase(pglite);
    let counting = true;
    const countTurn = () => {
      if (!counting) return;
      defaultRebuildTurns++;
      setImmediate(countTurn);
    };
    setImmediate(countTurn);
    try {
      await buildChunkNeighborGraph(observed, targetProjectId);
    } finally {
      counting = false;
      setTestDb(db);
    }
    defaultRebuildQueries = queries.map((q) => q.sql.replace(/\s+/g, " ").trim());
  }, 120_000);

  afterAll(async () => {
    await destroyTestDatabase(pglite);
  });

  /**
   * Stored fan-out vs what the corpus can supply, computed in SQL from the
   * seeded rows — never from a hardcoded number, because the expectation moves
   * with the migrated tail and the skewed memory.
   *
   * LEFT JOIN off the eligible chunk set so a chunk with ZERO edges is counted;
   * aggregating over `memory_chunk_neighbors` alone silently skips exactly the
   * chunks a starved scan drops.
   */
  async function fanOut(dbh: TestDb, projectId: string): Promise<FanOut> {
    const result = await dbh.execute(sql`
      WITH eligible AS (
        SELECT c.id, c.memory_id
        FROM memory_chunks c
        JOIN memories m ON m.id = c.memory_id
        WHERE m.project_id = ${projectId} AND m.migrated_to_rule_at IS NULL
      ),
      per_memory AS (SELECT memory_id, count(*) AS n FROM eligible GROUP BY memory_id),
      total AS (SELECT count(*) AS n FROM eligible),
      counted AS (
        SELECT
          e.id,
          LEAST(${CHUNK_NEIGHBOR_K_MAX}::int, (t.n - pm.n)::int) AS expected,
          count(nb.neighbor_chunk_id) AS actual
        FROM eligible e
        JOIN per_memory pm ON pm.memory_id = e.memory_id
        CROSS JOIN total t
        LEFT JOIN memory_chunk_neighbors nb ON nb.chunk_id = e.id
        GROUP BY e.id, pm.n, t.n
      )
      SELECT
        count(*)::int AS chunks,
        count(*) FILTER (WHERE actual <> expected)::int AS mismatches,
        COALESCE(min(actual), 0)::int AS min_actual,
        COALESCE(max(actual), 0)::int AS max_actual,
        COALESCE(min(expected), 0)::int AS min_expected,
        COALESCE(max(expected), 0)::int AS max_expected,
        COALESCE(sum(actual), 0)::int AS edges
      FROM counted
    `);
    const row = (result.rows as Record<string, number>[])[0];
    return {
      chunks: row?.chunks ?? 0,
      mismatches: row?.mismatches ?? 0,
      minActual: row?.min_actual ?? 0,
      maxActual: row?.max_actual ?? 0,
      minExpected: row?.min_expected ?? 0,
      maxExpected: row?.max_expected ?? 0,
      edges: row?.edges ?? 0,
    };
  }

  async function scalar(dbh: TestDb, query: ReturnType<typeof sql>): Promise<number> {
    const rows = await dbh.execute(query);
    return Number((rows.rows as { v: number | string }[])[0]?.v ?? 0);
  }

  /** Directed edge rows whose SOURCE chunk belongs to `projectId`. */
  const sourcedIn = (projectId: string) => sql`
    FROM memory_chunk_neighbors nb
    JOIN memory_chunks sc ON sc.id = nb.chunk_id
    JOIN memories sm ON sm.id = sc.memory_id
    WHERE sm.project_id = ${projectId}
  `;

  describe("fan-out and scope over a ~1000-chunk, three-project corpus", () => {
    let stats: FanOut;

    beforeAll(async () => {
      stats = await fanOut(db, targetProjectId);
    }, 120_000);

    it("gives every eligible chunk exactly LEAST(K, eligible − ownMemory) neighbors", () => {
      expect(stats.chunks).toBe(TARGET_ELIGIBLE_CHUNKS);
      expect(stats.minExpected).toBe(CHUNK_NEIGHBOR_K_MAX);
      expect(stats.mismatches).toBe(0);
      expect(stats.minActual).toBe(CHUNK_NEIGHBOR_K_MAX);
      expect(stats.maxActual).toBe(CHUNK_NEIGHBOR_K_MAX);
      // Full fan-out is COMPLETENESS, not recall. It says each chunk got 30
      // neighbors; it cannot say they are the right 30. A starved scan can
      // return 30 wrong ones — an exact-recall assertion would need a
      // brute-force ground truth, which is a different (much slower) test.
      expect(stats.edges).toBe(TARGET_ELIGIBLE_CHUNKS * CHUNK_NEIGHBOR_K_MAX);
    });

    it("honors LEAST(K, …) on a project too small to supply K", async () => {
      await buildChunkNeighborGraph(db, tinyProjectId);
      const tiny = await fanOut(db, tinyProjectId);
      const tinyTotal = TINY_MEMORIES * TINY_CHUNKS_PER_MEMORY;
      expect(tiny.chunks).toBe(tinyTotal);
      expect(tiny.minExpected).toBe(tinyTotal - TINY_CHUNKS_PER_MEMORY);
      expect(tiny.maxExpected).toBe(tinyTotal - TINY_CHUNKS_PER_MEMORY);
      expect(tiny.mismatches).toBe(0);
    });

    it("never crosses a project boundary", async () => {
      const crossProject = await scalar(
        db,
        sql`SELECT count(*)::int AS v ${sourcedIn(targetProjectId)}
            AND (SELECT nm.project_id FROM memory_chunks nc
                 JOIN memories nm ON nm.id = nc.memory_id
                 WHERE nc.id = nb.neighbor_chunk_id) <> ${targetProjectId}`,
      );
      expect(crossProject).toBe(0);

      // …and the noise projects, never rebuilt, have no edges at all: the
      // delete-by-join must not have reached beyond the target either.
      const noiseEdges = await scalar(
        db,
        sql`SELECT count(*)::int AS v ${sourcedIn(noiseProjectAId)}`,
      );
      expect(noiseEdges).toBe(0);
    });

    it("excludes migrated memories on BOTH sides of the join", async () => {
      const migratedNeighbor = await scalar(
        db,
        sql`SELECT count(*)::int AS v ${sourcedIn(targetProjectId)}
            AND EXISTS (
              SELECT 1 FROM memory_chunks nc
              JOIN memories nm ON nm.id = nc.memory_id
              WHERE nc.id = nb.neighbor_chunk_id AND nm.migrated_to_rule_at IS NOT NULL
            )`,
      );
      expect(migratedNeighbor).toBe(0);

      // The source side: a migrated memory's chunks are not rebuilt FROM.
      const migratedSource = await scalar(
        db,
        sql`SELECT count(*)::int AS v
            FROM memory_chunk_neighbors nb
            JOIN memory_chunks sc ON sc.id = nb.chunk_id
            JOIN memories sm ON sm.id = sc.memory_id
            WHERE sm.project_id = ${targetProjectId} AND sm.migrated_to_rule_at IS NOT NULL`,
      );
      expect(migratedSource).toBe(0);

      // Guard the guard: the migrated memories have to actually have chunks, or
      // both counts above are zero for the wrong reason.
      const migratedChunks = await scalar(
        db,
        sql`SELECT count(*)::int AS v FROM memory_chunks c
            JOIN memories m ON m.id = c.memory_id
            WHERE m.project_id = ${targetProjectId} AND m.migrated_to_rule_at IS NOT NULL`,
      );
      expect(migratedChunks).toBe(TARGET_MIGRATED_CHUNKS);
    });

    it("never links a chunk to itself or to a sibling in its own memory", async () => {
      const selfEdges = await scalar(
        db,
        sql`SELECT count(*)::int AS v FROM memory_chunk_neighbors
            WHERE chunk_id = neighbor_chunk_id`,
      );
      expect(selfEdges).toBe(0);

      const sameMemory = await scalar(
        db,
        sql`SELECT count(*)::int AS v ${sourcedIn(targetProjectId)}
            AND EXISTS (
              SELECT 1 FROM memory_chunks nc
              WHERE nc.id = nb.neighbor_chunk_id AND nc.memory_id = sc.memory_id
            )`,
      );
      expect(sameMemory).toBe(0);
    });

    it("is idempotent — a second rebuild replaces rather than duplicates", async () => {
      const before = await fanOut(db, targetProjectId);
      const result = await buildChunkNeighborGraph(db, targetProjectId);
      const after = await fanOut(db, targetProjectId);

      expect(after.edges).toBe(before.edges);
      expect(after.mismatches).toBe(0);
      expect(result.edges).toBe(after.edges);
      expect(result.chunks).toBe(after.chunks);
    }, 120_000);
  });

  describe("the exact-repair pass", () => {
    it("flags an exact selection short of its own snapshot's fan-out", () => {
      expect(
        underfilledExactSources([
          { chunkId: "full", neighborChunkId: "a", expected: 2 },
          { chunkId: "full", neighborChunkId: "b", expected: 2 },
          { chunkId: "short", neighborChunkId: "a", expected: 2 },
          { chunkId: "none", neighborChunkId: null, expected: 1 },
          { chunkId: "alone", neighborChunkId: null, expected: 0 },
        ]),
      ).toEqual(["none", "short"]);
    });

    /**
     * Run the rebuild's own neighbor INSERT with the plan knobs starved, over
     * one 256-id batch — the same statement shape the implementation issues,
     * because the plan hinges on it — inside a transaction that is rolled back.
     *
     * This is the control. If the starved statement happens to be complete in
     * this corpus, the repair assertion below proves nothing, and I want that
     * to fail loudly rather than pass quietly.
     */
    async function probeStarvedFanOut(
      projectId: string,
    ): Promise<{ min: number; sources: number }> {
      const idRows = await db.execute(sql`
        SELECT c.id FROM memory_chunks c
        JOIN memories m ON m.id = c.memory_id
        WHERE m.project_id = ${projectId} AND m.migrated_to_rule_at IS NULL
        ORDER BY c.id LIMIT 256
      `);
      const ids = (idRows.rows as { id: string }[]).map((r) => r.id);
      const idList = sql.join(
        ids.map((id) => sql`${id}`),
        sql`, `,
      );

      let min = -1;
      const ROLLBACK = new Error("probe rollback");
      try {
        await db.transaction(async (tx) => {
          await tx.execute(sql`SET LOCAL hnsw.iterative_scan = off`);
          await tx.execute(sql`SET LOCAL hnsw.ef_search = 1`);
          await tx.execute(sql`
            DELETE FROM memory_chunk_neighbors n
            USING memory_chunks c, memories m
            WHERE n.chunk_id = c.id AND c.memory_id = m.id AND m.project_id = ${projectId}
          `);
          await tx.execute(sql`
            INSERT INTO memory_chunk_neighbors (chunk_id, neighbor_chunk_id, sim)
            SELECT s.id, n.id, GREATEST(-1, LEAST(1, 1 - (s.vector <=> n.vector)))::real
            FROM memory_chunks s
            CROSS JOIN LATERAL (
              SELECT c2.id, c2.vector
              FROM memory_chunks c2
              JOIN memories m2 ON m2.id = c2.memory_id
              WHERE m2.project_id = ${projectId}
                AND m2.migrated_to_rule_at IS NULL
                AND c2.memory_id <> s.memory_id
              ORDER BY c2.vector <=> s.vector
              LIMIT ${CHUNK_NEIGHBOR_K_MAX}
            ) n
            WHERE s.id IN (${idList})
          `);
          // Min over the SOURCE set, not over stored rows: a chunk the starved
          // scan gave nothing has no rows at all and would vanish from a plain
          // GROUP BY.
          const r = await tx.execute(sql`
            SELECT COALESCE(min(k), 0)::int AS v FROM (
              SELECT s.id, count(nb.neighbor_chunk_id) AS k
              FROM memory_chunks s
              LEFT JOIN memory_chunk_neighbors nb ON nb.chunk_id = s.id
              WHERE s.id IN (${idList})
              GROUP BY s.id
            ) q
          `);
          min = (r.rows as { v: number }[])[0]?.v ?? -1;
          throw ROLLBACK;
        });
      } catch (err) {
        if (err !== ROLLBACK) throw err;
      }
      return { min, sources: ids.length };
    }

    it("repairs what a starved ANN pass leaves short, and refuses to commit otherwise", async () => {
      await buildChunkNeighborGraph(db, targetProjectId);

      // Control: the starved knobs must actually starve. Without this the test
      // below is green whether the repair pass exists or not.
      const starved = await probeStarvedFanOut(targetProjectId);
      expect(starved.sources).toBe(256);
      expect(starved.min).toBeLessThan(CHUNK_NEIGHBOR_K_MAX);

      // The rollback left the good graph in place.
      expect((await fanOut(db, targetProjectId)).mismatches).toBe(0);

      // Same starved knobs through the real rebuild: the fan-out check catches
      // the deficiency, the exact pass fills it, and what commits is complete.
      const { db: observed, queries } = observeTestDatabase(pglite);
      const budgeted = withTxHook(observed, () => {
        const start = queries.findLastIndex((q) => q.sql.startsWith("set transaction"));
        const body = queries.slice(start + 1).map((q) => q.sql.trim());
        if (!body[0]?.includes("set_config('enable_indexscan', 'off', true)")) return;
        expect(body).toHaveLength(4); // Settings, selection, reset, fenced write; no per-source reads.
        expect(body[1]).toContain("WITH corpus AS MATERIALIZED");
        expect(body[2]).toContain("SELECT set_config('enable_indexscan', 'on', true)");
        expect(body[3]).toContain("WITH edges AS MATERIALIZED");
      });
      const result = await buildChunkNeighborGraph(budgeted, targetProjectId, {
        iterativeScan: "off",
        efSearch: 1,
      });
      const repairSettings = queries.filter((q) =>
        q.sql.includes("set_config('enable_indexscan', 'off', true)"),
      );
      expect(repairSettings.length).toBeGreaterThan(0);
      expect(queries.filter((q) => q.sql.includes("WITH corpus AS MATERIALIZED")).length).toBe(
        repairSettings.length,
      );
      // Exact repair adds one selection and one setting reset per batch; no per-source SQL.
      expect(
        queries.filter((q) => q.sql.includes("SELECT set_config('enable_indexscan', 'on', true)"))
          .length,
      ).toBe(repairSettings.length);
      const repaired = await fanOut(db, targetProjectId);
      expect(repaired.mismatches).toBe(0);
      expect(repaired.minActual).toBe(CHUNK_NEIGHBOR_K_MAX);
      expect(result.edges).toBe(repaired.edges);
    }, 180_000);
  });

  describe("transaction properties", () => {
    it("runs every batch in its own REPEATABLE READ transaction", async () => {
      const isolations: string[] = [];
      const hooked = withTxHook(db, async (tx) => {
        isolations.push(await isolationOf(tx));
      });

      await buildChunkNeighborGraph(hooked, targetProjectId, { insertBatchSize: 64 });

      // One transaction per batch plus the ineligible-source prune, NOT one for
      // the project. A single transaction here is the shape that held row locks
      // for a minute in prod and deadlocked against the incremental reindex.
      const batches = Math.ceil(TARGET_ELIGIBLE_CHUNKS / 64);
      expect(isolations).toHaveLength(batches + 1);
      // Read from INSIDE each transaction, which is the only place the answer
      // means anything: the isolation level is scoped to the
      // transaction and is invisible before BEGIN and after COMMIT.
      expect(new Set(isolations)).toEqual(new Set(["repeatable read"]));
    }, 120_000);

    it("issues the plan knobs the rewrite depends on, and needs no repair with them", () => {
      const has = (needle: string) => defaultRebuildQueries.some((s) => s.includes(needle));

      expect(has("isolation level repeatable read")).toBe(true);
      // `relaxed_order` is load-bearing: the HNSW index is global across
      // projects, so project / migrated / same-memory are all POST-filters on
      // the scan. Delete this line from graph.ts and the ANN pass under-fills.
      expect(has("set_config('hnsw.iterative_scan', 'relaxed_order', true)")).toBe(true);
      expect(has("set_config('hnsw.ef_search', '100', true)")).toBe(true);

      // The behavioural half of the same claim, and the one that survives
      // someone "cleaning up" the string assertion above: with the shipped
      // knobs the ANN pass fills every chunk on its own, so the exact-repair
      // pass — whose only fingerprint is `enable_indexscan = off` — never runs.
      // Drop the iterative_scan line and the repair fires to cover for it.
      expect(has("set_config('enable_indexscan', 'off', true)")).toBe(false);
      expect(has("WITH corpus AS MATERIALIZED")).toBe(false);
    }, 120_000);

    it("yields between graph-rebuild batches", () => {
      // The target project holds roughly 1600 eligible chunks, so the shipped
      // `DEFAULT_INSERT_BATCH_SIZE = 32` gives ~50 batches — ~49 yields, plus
      // the bare ones around the unbatched statements. The regression this
      // exists to catch, a batch size back at 256, gives ~7 batches and cannot
      // reach 25 turns however slow the box is.
      expect(defaultRebuildTurns).toBeGreaterThan(25);
    }, 120_000);
  });

  describe("conditional clear of the pending-refresh signal", () => {
    async function flagPresent(projectId: string): Promise<boolean> {
      const v = await scalar(
        db,
        sql`SELECT (dirty_since IS NOT NULL)::int AS v
            FROM memory_graph_work WHERE project_id = ${projectId}`,
      );
      return v === 1;
    }

    it("a stale claim does not erase a signal written after it was captured", async () => {
      const projectId = await makeProject();
      await markGraphDirty(db, projectId);
      const claim = await readChunkGraphClaim(db, projectId);
      expect(claim).toBeTruthy();

      // A write lands after the claim was captured — the graph revision advances.
      await sleep(5);
      await markGraphDirty(db, projectId);
      expect(await readChunkGraphClaim(db, projectId)).not.toBe(claim);

      await clearChunkGraphRefresh(db, projectId, { claim });
      expect(await flagPresent(projectId)).toBe(true); // the repair is still owed

      // The current claim does clear it.
      const fresh = await readChunkGraphClaim(db, projectId);
      await clearChunkGraphRefresh(db, projectId, { claim: fresh });
      expect(await flagPresent(projectId)).toBe(false);
    });

    it("a current revision clears pending graph demand", async () => {
      const projectId = await makeProject();
      await markGraphDirty(db, projectId);
      await clearChunkGraphRefresh(db, projectId, {
        claim: await readChunkGraphClaim(db, projectId),
      });
      expect(await flagPresent(projectId)).toBe(false);
    });

    it("reindex leaves the project dirty when a write lands mid-rebuild", async () => {
      const projectId = await makeProject();
      await seedSyntheticCorpus(db, { projectId, memories: 4, chunksPerMemory: 2 });
      await markGraphDirty(db, projectId);

      // The write is injected INSIDE the rebuild's transaction because PGlite
      // has one backend and a second concurrent session is not available (see
      // the file header). What matters for the assertion is the ordering the
      // mutation sees: the graph revision advances after `readChunkGraphClaim` captured
      // it and before the conditional clear runs.
      let injected = false;
      const hooked = withTxHook(db, async (tx) => {
        // Only the graph rebuild runs at REPEATABLE READ; reindex's own
        // transactions are READ COMMITTED. Injecting into the first transaction
        // we see would land BEFORE the claim is captured — which is the case
        // that is supposed to clear.
        if (injected || (await isolationOf(tx)) !== "repeatable read") return;
        injected = true;
        await markGraphDirty(tx, projectId);
      });

      setTestDb(hooked);
      try {
        const caller = appRouter.createCaller({ ...baseCtx, db: hooked });
        await caller.memory.reindex({ projectId });
      } finally {
        setTestDb(db);
      }

      expect(injected).toBe(true);
      // The clear was conditional on a claim the injected write invalidated, so
      // the signal survives and the sweeper repairs the chunks this rebuild's
      // snapshot could not see.
      expect(await flagPresent(projectId)).toBe(true);
    }, 120_000);

    it("a null claim is a no-op, not an unconditional clear", async () => {
      const projectId = await makeProject();
      // Nothing pending: this is what a reindex on a clean project captures.
      expect(await readChunkGraphClaim(db, projectId)).toEqual([]);
      const captured = await readChunkGraphClaim(db, projectId);

      // A write lands after the capture and marks the project dirty.
      await markGraphDirty(db, projectId);
      expect(await flagPresent(projectId)).toBe(true);

      await clearChunkGraphRefresh(db, projectId, { claim: captured });
      // The signal was written after we captured, by a write we never saw. It is
      // not ours to erase. A `string | null` claim used to land in the
      // unconditional branch here and drop it.
      expect(await flagPresent(projectId)).toBe(true);
    });

    it("reindex on a CLEAN project leaves a signal written mid-rebuild alone", async () => {
      const projectId = await makeProject();
      await seedSyntheticCorpus(db, { projectId, memories: 4, chunksPerMemory: 2 });
      // The project starts clean — the common case, since most reindexes are not
      // preceded by a pending refresh. The claim the mutation captures is null.
      expect(await readChunkGraphClaim(db, projectId)).toEqual([]);

      // Same injection mechanism as the stale-claim test above: only the graph
      // rebuild runs at REPEATABLE READ, so keying on the isolation level puts
      // the write after the claim capture and inside the rebuild's snapshot
      // window — precisely the write whose chunks the rebuild cannot see.
      let injected = false;
      const hooked = withTxHook(db, async (tx) => {
        if (injected || (await isolationOf(tx)) !== "repeatable read") return;
        injected = true;
        await markGraphDirty(tx, projectId);
      });

      setTestDb(hooked);
      try {
        const caller = appRouter.createCaller({ ...baseCtx, db: hooked });
        await caller.memory.reindex({ projectId });
      } finally {
        setTestDb(db);
      }

      expect(injected).toBe(true);
      // Those chunks have no edges in either direction; the flag is the only
      // thing that gets the sweeper to rebuild them.
      expect(await flagPresent(projectId)).toBe(true);
    }, 120_000);

    it("reindex clears the signal on the quiet path", async () => {
      const projectId = await makeProject();
      await seedSyntheticCorpus(db, { projectId, memories: 4, chunksPerMemory: 2 });
      await markGraphDirty(db, projectId);

      const caller = appRouter.createCaller(baseCtx);
      await caller.memory.reindex({ projectId });

      expect(await flagPresent(projectId)).toBe(false);
    }, 120_000);
  });

  describe("ineligible-source prune", () => {
    it("clears edges left by a migrated source, with nothing eligible to rebuild", async () => {
      // The per-batch delete only reaches edges whose source is still eligible.
      // A memory migrated to a rule keeps its chunks, so its outgoing edges are
      // nobody's batch, and a project where every memory migrated has no batches
      // at all. The prune therefore runs BEFORE the empty-project return.
      const projectId = await makeProject();
      await seedSyntheticCorpus(db, {
        projectId,
        memories: 3,
        chunksPerMemory: 3,
        migratedMemories: 3,
      });
      const chunkRows = await db.execute(sql`
        SELECT c.id AS id FROM memory_chunks c
        JOIN memories m ON m.id = c.memory_id
        WHERE m.project_id = ${projectId}
        ORDER BY c.id
      `);
      const chunkIds = (chunkRows.rows as { id: string }[]).map((row) => row.id);
      expect(chunkIds).toHaveLength(9);
      await db.insert(memoryChunkNeighbors).values([
        { chunkId: chunkIds[0] ?? "", neighborChunkId: chunkIds[4] ?? "", sim: 0.9 },
        { chunkId: chunkIds[1] ?? "", neighborChunkId: chunkIds[8] ?? "", sim: 0.8 },
      ]);

      const result = await buildChunkNeighborGraph(db, projectId);

      expect(result).toEqual({ chunks: 0, edges: 0 });
      expect(await scalar(db, sql`SELECT count(*)::int AS v ${sourcedIn(projectId)}`)).toBe(0);
    }, 120_000);
  });
});
