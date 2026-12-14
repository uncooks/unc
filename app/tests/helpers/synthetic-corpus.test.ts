// Tests for the corpus fixture itself.
//
// A fixture that silently produces a degenerate corpus is worse than no fixture:
// every measurement built on it looks plausible and means nothing. The
// distinctness test below is the one that matters — it is the exact failure I
// hit twice while prototyping this (uncorrelated vector subquery → Postgres
// hoists it to an InitPlan → 2500 identical vectors → every similarity 1.0).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { ulid } from "ulid";
import type { PGlite } from "@electric-sql/pglite";
import { accounts, projects } from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase, observeTestDatabase, type TestDb } from "./db";
import { seedSyntheticCorpus } from "./synthetic-corpus";

describe("seedSyntheticCorpus", () => {
  let db: TestDb;
  let pglite: PGlite;
  let accountId: string;
  let projectCounter = 0;

  beforeAll(async () => {
    const r = await createTestDatabase();
    db = r.db;
    pglite = r.pglite;
    accountId = ulid();
    await db.insert(accounts).values({ id: accountId, slug: "sc-acct", createdAt: new Date() });
  });

  afterAll(async () => {
    await destroyTestDatabase(pglite);
  });

  async function makeProject(): Promise<string> {
    projectCounter += 1;
    const id = ulid();
    await db.insert(projects).values({
      id,
      slug: `sc-proj-${String(projectCounter)}`,
      accountId,
      repoUrl: "https://github.com/o/r",
      defaultBranch: "main",
      gitProvider: "github",
    });
    return id;
  }

  async function scalar(query: ReturnType<typeof sql>): Promise<number> {
    const rows = await db.execute(query);
    return Number((rows.rows as { v: number | string }[])[0]?.v ?? 0);
  }

  it("produces DISTINCT chunk vectors — the InitPlan-hoist trap", async () => {
    const projectId = await makeProject();
    const seeded = await seedSyntheticCorpus(db, {
      projectId,
      memories: 40,
      chunksPerMemory: 5,
    });

    const distinct = await scalar(sql`
      SELECT count(DISTINCT c.vector::text) AS v
      FROM memory_chunks c
      JOIN memories m ON m.id = c.memory_id
      WHERE m.project_id = ${projectId}
    `);
    expect(distinct).toBe(seeded.chunkCount);

    // The acceptance bar: at least two chunks that are genuinely far apart.
    // A hoisted-InitPlan corpus scores exactly 1.0 on every pair, so this is
    // the assertion that actually catches it — `count(DISTINCT …)` alone would
    // still pass if the vectors differed only in the last float bit.
    const minSim = await scalar(sql`
      SELECT min(1 - (a.vector <=> b.vector)) AS v
      FROM memory_chunks a
      JOIN memories ma ON ma.id = a.memory_id AND ma.project_id = ${projectId}
      JOIN memory_chunks b ON b.id <> a.id
      JOIN memories mb ON mb.id = b.memory_id AND mb.project_id = ${projectId}
    `);
    expect(minSim).toBeLessThan(0.99);

    // …and still clustered enough that an edgeMin filter has edges to keep.
    const maxSim = await scalar(sql`
      SELECT max(1 - (a.vector <=> b.vector)) AS v
      FROM memory_chunks a
      JOIN memories ma ON ma.id = a.memory_id AND ma.project_id = ${projectId}
      JOIN memory_chunks b ON b.id <> a.id AND b.memory_id <> a.memory_id
      JOIN memories mb ON mb.id = b.memory_id AND mb.project_id = ${projectId}
    `);
    expect(maxSim).toBeGreaterThan(0.5);
  });

  it("normalizes every vector to unit length (cosine == dot)", async () => {
    const projectId = await makeProject();
    await seedSyntheticCorpus(db, { projectId, memories: 10, chunksPerMemory: 3 });

    const worst = await scalar(sql`
      SELECT max(abs(1 - (c.vector <#> c.vector) * -1)) AS v
      FROM memory_chunks c
      JOIN memories m ON m.id = c.memory_id
      WHERE m.project_id = ${projectId}
    `);
    // `<#>` is negative inner product, so `-(v <#> v)` is |v|². Unit vectors put
    // it at 1; anything else means l2_normalize was dropped and every
    // JS-dot-vs-SQL-cosine comparison downstream would be comparing scales.
    expect(worst).toBeLessThan(1e-5);
  });

  it("counts: chunksPerMemory, skew, and migrated tail", async () => {
    const projectId = await makeProject();
    const seeded = await seedSyntheticCorpus(db, {
      projectId,
      memories: 12,
      chunksPerMemory: 4,
      skewMemoryChunks: 30,
      migratedMemories: 3,
    });

    expect(seeded.memoryIds).toHaveLength(12);
    expect(seeded.migratedMemoryIds).toHaveLength(3);
    // The migrated ones are the tail, not a random sample.
    expect(seeded.migratedMemoryIds).toEqual(seeded.memoryIds.slice(9));
    // 30 (skewed first memory) + 11 × 4.
    expect(seeded.chunkCount).toBe(30 + 11 * 4);
    // Three migrated memories drop 12 chunks.
    expect(seeded.liveChunkCount).toBe(30 + 8 * 4);

    const actual = await scalar(sql`
      SELECT count(*) AS v FROM memory_chunks c
      JOIN memories m ON m.id = c.memory_id
      WHERE m.project_id = ${projectId}
    `);
    expect(actual).toBe(seeded.chunkCount);

    const live = await scalar(sql`
      SELECT count(*) AS v FROM memory_chunks c
      JOIN memories m ON m.id = c.memory_id
      WHERE m.project_id = ${projectId} AND m.migrated_to_rule_at IS NULL
    `);
    expect(live).toBe(seeded.liveChunkCount);

    const skewed = await scalar(sql`
      SELECT count(*) AS v FROM memory_chunks WHERE memory_id = ${seeded.memoryIds[0] ?? ""}
    `);
    expect(skewed).toBe(30);
  });

  it("continues seqs after an existing corpus and can seed the same project twice", async () => {
    const projectId = await makeProject();
    const first = await seedSyntheticCorpus(db, { projectId, memories: 5, chunksPerMemory: 2 });
    const second = await seedSyntheticCorpus(db, { projectId, memories: 5, chunksPerMemory: 2 });

    expect(first.seqs).toEqual([1, 2, 3, 4, 5]);
    expect(second.seqs).toEqual([6, 7, 8, 9, 10]);
    // Second call reuses the kind the first one created rather than tripping
    // the (project_id, name) unique index.
    expect(second.kindId).toBe(first.kindId);

    const total = await scalar(sql`
      SELECT count(*) AS v FROM memories WHERE project_id = ${projectId}
    `);
    expect(total).toBe(10);
  });

  it("is deterministic run to run for the same shape", async () => {
    const a = await makeProject();
    const b = await makeProject();
    await seedSyntheticCorpus(db, { projectId: a, memories: 6, chunksPerMemory: 3 });
    await seedSyntheticCorpus(db, { projectId: b, memories: 6, chunksPerMemory: 3 });

    // Same (memory ordinal, chunk index) → same vector across the two projects,
    // because nothing in the generator reads `random()` or the clock. A fixture
    // that shifts under you turns any ranking failure into an unreproducible one.
    const mismatches = await scalar(sql`
      SELECT count(*) AS v
      FROM (
        SELECT ma.seq AS seq, ca.chunk_index AS ci, ca.vector AS va, cb.vector AS vb
        FROM memory_chunks ca
        JOIN memories ma ON ma.id = ca.memory_id AND ma.project_id = ${a}
        JOIN memories mb ON mb.project_id = ${b} AND mb.seq = ma.seq
        JOIN memory_chunks cb ON cb.memory_id = mb.id AND cb.chunk_index = ca.chunk_index
      ) p
      WHERE p.va::text <> p.vb::text
    `);
    expect(mismatches).toBe(0);
  });

  it("rejects nonsense shapes instead of seeding a corpus nobody asked for", async () => {
    const projectId = await makeProject();
    await expect(
      seedSyntheticCorpus(db, { projectId, memories: 0, chunksPerMemory: 3 }),
    ).rejects.toThrow(/memories must be/);
    await expect(
      seedSyntheticCorpus(db, { projectId, memories: 3, chunksPerMemory: 0 }),
    ).rejects.toThrow(/chunksPerMemory must be/);
    await expect(
      seedSyntheticCorpus(db, { projectId, memories: 3, chunksPerMemory: 2, migratedMemories: 4 }),
    ).rejects.toThrow(/migratedMemories exceeds/);
  });

  it("seeds 1000 chunks with a constant number of bulk statements", async () => {
    const small = await makeProject();
    const large = await makeProject();
    const observed = observeTestDatabase(pglite);
    const statements: string[][] = [];
    for (const [projectId, memories] of [
      [small, 4],
      [large, 200],
    ] as const) {
      observed.queries.length = 0;
      const seeded = await seedSyntheticCorpus(observed.db, {
        projectId,
        memories,
        chunksPerMemory: 5,
      });
      expect(seeded.chunkCount).toBe(memories * 5);
      statements.push(observed.queries.map((query) => query.sql));
      expect(
        await scalar(sql`SELECT count(*) AS v FROM memories WHERE project_id = ${projectId}`),
      ).toBe(memories);
      expect(
        await scalar(
          sql`SELECT count(*) AS v FROM memory_chunks c JOIN memories m ON m.id = c.memory_id WHERE m.project_id = ${projectId}`,
        ),
      ).toBe(memories * 5);
    }
    expect(statements[1]?.length).toBe(statements[0]?.length);
    for (const queries of statements) {
      for (const table of ["memories", "memory_chunks"]) {
        const inserts = queries.filter((query) =>
          new RegExp(`INSERT INTO ${table}\\s*\\(`, "i").test(query),
        );
        expect(inserts).toHaveLength(1);
        expect(inserts[0]).toContain("generate_series");
      }
    }
  });
});
