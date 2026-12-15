import { dueWorkOutcome } from "@/server/scheduler/due-work";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { memoryGraphWork, memoryGraphDirty } from "@/server/db/schema";
import {
  clearChunkGraphRefresh,
  readChunkGraphClaim,
} from "@/server/engine/memory/embedding/graph-refresh";
import { armMemoryGraphWork, recordMemoryGraphDirty } from "@/server/scheduler/due-work-producers";
import { createMemoryGraphRefreshJob } from "@/server/scheduler/due-work-jobs";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

async function markGraphDirty(
  db: AppDbOrTx,
  projectId: string,
  options: Parameters<typeof armMemoryGraphWork>[2] = {},
) {
  await recordMemoryGraphDirty(db, projectId, ["dirty"]);
  await armMemoryGraphWork(db, projectId, options);
}

import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import { must } from "../helpers/assert";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  gateBeforeCommit,
  settleState,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

describePostgres("memory graph work under PostgreSQL overlap", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let first: PostgresSession;
  let producer: PostgresSession;
  let scaffold: ScaffoldResult;
  let now: Date;
  const at = (ms: number) => new Date(now.getTime() + ms);

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "memory-graph-work", schema: { kind: "app" } });
    seed = await env.session("seed");
    first = await env.session("claim");
    producer = await env.session("producer");
    for (const session of [first, producer]) await session.query("SET statement_timeout = '10s'");
  }, 180_000);
  beforeEach(async () => {
    await seed.db.delete(memoryGraphWork);
    await seed.db.delete(memoryGraphDirty);
    scaffold = await scaffoldTask(seed.db, { withWorker: false });
    now = must(
      (
        await seed.query<{ now: Date }>(
          "SELECT date_trunc('milliseconds', clock_timestamp()) + interval '1 minute' AS now",
        )
      )[0],
      "database clock",
    ).now;
    await markGraphDirty(seed.db, scaffold.projectId, { now: at(-3000) });
  });
  afterAll(async () => env.destroy());

  async function read() {
    return must(
      (
        await env.readCommitted<{
          revision: string;
          dirty_since: Date | null;
          written_at: Date | null;
          available_at: Date | null;
          claim_token: string | null;
          claim_until: Date | null;
        }>(
          "SELECT revision::text, dirty_since, written_at, available_at, claim_token, claim_until FROM memory_graph_work WHERE project_id = $1",
          [scaffold.projectId],
        )
      )[0],
      "committed graph work",
    );
  }

  it("writer dirtiness commits without waiting behind an uncommitted claim", async () => {
    const job = createMemoryGraphRefreshJob(first.db, {
      now: () => now,
      rebuild: () => Promise.resolve({ chunks: 0, edges: 0 }),
    });
    const gate = gateBeforeCommit(first);
    const claiming = job.claim(gate.db, { now, limit: 1 });
    let arming: Promise<void> | undefined;
    try {
      await gate.entered;
      arming = producer.db.transaction((tx) =>
        recordMemoryGraphDirty(tx, scaffold.projectId, ["dirty"]),
      );
      await arming;
      await env.assertNotBlocked(producer);
      expect(await settleState(arming)).toBe("fulfilled");
      expect((await read()).revision).toBe("1");
    } finally {
      gate.release();
      await Promise.allSettled([claiming, arming]);
    }
    await arming;
    await armMemoryGraphWork(producer.db, scaffold.projectId, { now: at(500) });
    const item = must((await claiming)[0], "claim");
    expect(item.row.revision).toBe(1);
    expect(await read()).toMatchObject({
      revision: "2",
      dirty_since: at(-3000),
      written_at: at(500),
      available_at: at(2500),
      claim_token: item.row.claimToken,
    });
    await job.run(item);
    await job.complete(item, dueWorkOutcome(null));
    expect(await read()).toMatchObject({
      revision: "2",
      dirty_since: at(-3000),
      available_at: at(2500),
      claim_token: null,
      claim_until: null,
    });
  });

  it("keeps a writer revision committed while a claimed rebuild is running", async () => {
    const entered = barrier();
    const release = barrier();
    const job = createMemoryGraphRefreshJob(first.db, {
      now: () => now,
      rebuild: async () => {
        entered.release();
        await release.wait;
        return { chunks: 0, edges: 0 };
      },
    });
    const item = must((await job.claim(first.db, { now, limit: 1 }))[0], "claim");
    const running = job.run(item);
    try {
      await entered.wait;
      await producer.db.transaction((tx) =>
        markGraphDirty(tx, scaffold.projectId, { now: at(750) }),
      );
      await env.assertNotBlocked(producer);
      expect(await read()).toMatchObject({
        revision: "2",
        available_at: at(2750),
        claim_token: item.row.claimToken,
      });
    } finally {
      release.release();
    }
    await running;
    await job.complete(item, dueWorkOutcome(null));
    expect(await read()).toMatchObject({
      revision: "2",
      dirty_since: at(-3000),
      available_at: at(2750),
      claim_token: null,
    });
    await clearChunkGraphRefresh(seed.db, scaffold.projectId, { claim: item.dirty });
    expect(await readChunkGraphClaim(seed.db, scaffold.projectId)).toHaveLength(1);
  });

  it("skips a locked work row and claims another project without waiting", async () => {
    const free = await scaffoldTask(seed.db, { withWorker: false });
    await markGraphDirty(seed.db, free.projectId, { now: at(-3000) });
    await first.query("BEGIN");
    await first.query("SELECT project_id FROM memory_graph_work WHERE project_id = $1 FOR UPDATE", [
      scaffold.projectId,
    ]);
    const job = createMemoryGraphRefreshJob(producer.db);
    try {
      expect(
        (await job.claim(producer.db, { now, limit: 2 })).map((item) => item.row.projectId),
      ).toEqual([free.projectId]);
      await env.assertNotBlocked(producer);
      expect((await read()).claim_token).toBeNull();
    } finally {
      await first.query("ROLLBACK");
    }
    const claimed = await job.claim(producer.db, { now, limit: 2 });
    expect(claimed.map((item) => item.row.projectId)).toEqual([scaffold.projectId]);
    expect(
      (
        await seed.db
          .select()
          .from(memoryGraphWork)
          .where(eq(memoryGraphWork.projectId, scaffold.projectId))
      )[0]?.revision,
    ).toBe(1);
  });
});

// These checks share the real PostgreSQL fixture above through an independent
// database to keep sequence-commit ordering explicit and deterministic.
describePostgres("memory graph dirty commit order and bounded advice plans", () => {
  let env: PostgresTestEnv;
  let first: PostgresSession;
  let second: PostgresSession;
  let reader: PostgresSession;
  let projectId: string;
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "memory-graph-dirty", schema: { kind: "app" } });
    first = await env.session("earlier-sequence");
    second = await env.session("later-sequence");
    reader = await env.session("reader");
    projectId = (await scaffoldTask(reader.db, { withWorker: false })).projectId;
  }, 180_000);
  afterAll(async () => env.destroy());

  it("recovers a lower sequence revision committed after a higher revision is consumed", async () => {
    const gate = gateBeforeCommit(first);
    const earlier = gate.db.transaction((tx) => recordMemoryGraphDirty(tx, projectId, ["lower"]));
    const settled = Promise.allSettled([earlier]);
    try {
      await gate.entered;
      await second.db.transaction((tx) => recordMemoryGraphDirty(tx, projectId, ["higher"]));
      const at = new Date(Date.now() + 60_000);
      const job = createMemoryGraphRefreshJob(reader.db, {
        now: () => at,
        rebuild: () => Promise.resolve({ chunks: 0, edges: 0 }),
      });
      await armMemoryGraphWork(reader.db, projectId, { now: new Date(at.getTime() - 5000) });
      const item = must((await job.claim(reader.db, { now: at, limit: 1 }))[0], "higher claim");
      expect(item.dirty.map((row) => row.memoryId)).toEqual(["higher"]);
      await job.run(item);
      await job.complete(item, dueWorkOutcome(null));
      expect(await readChunkGraphClaim(reader.db, projectId)).toEqual([]);
    } finally {
      gate.release();
    }
    await settled;
    await earlier;
    const at = new Date(Date.now() + 120_000);
    const job = createMemoryGraphRefreshJob(reader.db, {
      rebuild: () => Promise.resolve({ chunks: 0, edges: 0 }),
    });
    expect(await job.claim(reader.db, { now: at, limit: 1 })).toEqual([]);
    const next = must(
      (await job.claim(reader.db, { now: new Date(at.getTime() + 2000), limit: 1 }))[0],
      "lower late commit",
    );
    expect(next.dirty.map((row) => row.memoryId)).toEqual(["lower"]);
    await job.run(next);
    await job.complete(next, dueWorkOutcome(null));
  });

  it("settles a claim without waiting on a writer's uncommitted dirty row", async () => {
    const project = (await scaffoldTask(reader.db, { withWorker: false })).projectId;
    await recordMemoryGraphDirty(reader.db, project, ["settle-a", "settle-b"]);
    const claim = await readChunkGraphClaim(reader.db, project);
    const deadlocks = async () =>
      must(
        (
          await env.readCommitted<{ deadlocks: number }>(
            "SELECT deadlocks::int AS deadlocks FROM pg_stat_database WHERE datname = current_database()",
          )
        )[0],
        "deadlock counter",
      ).deadlocks;
    const deadlocksBefore = await deadlocks();
    const gate = gateBeforeCommit(first);
    const writing = gate.db.transaction((tx) => recordMemoryGraphDirty(tx, project, ["settle-a"]));
    const settled = Promise.allSettled([writing]);
    try {
      await gate.entered;
      // A wait on the writer's row lock fails this statement instead of hanging the spec.
      await second.query("SET lock_timeout = '5s'");
      await clearChunkGraphRefresh(second.db, project, { claim });
      await env.assertNotBlocked(second);
      const visible = await env.readCommitted<{ memory_id: string; revision: string }>(
        "SELECT memory_id, revision::text FROM memory_graph_dirty WHERE project_id = $1 ORDER BY memory_id",
        [project],
      );
      expect(visible.map((row) => row.memory_id)).toEqual(["settle-a"]);
    } finally {
      await second.query("RESET lock_timeout");
      gate.release();
    }
    await settled;
    await writing;
    const [kept] = await readChunkGraphClaim(reader.db, project);
    const claimed = must(
      claim.find((row) => row.memoryId === "settle-a"),
      "claimed settle-a",
    );
    expect(kept?.memoryId).toBe("settle-a");
    expect(kept?.revision).toBeGreaterThan(claimed.revision);
    expect(await deadlocks()).toBe(deadlocksBefore);
  });

  it("claims, refreshes and settles more dirty memories than one statement can bind", async () => {
    const project = (await scaffoldTask(reader.db, { withWorker: false })).projectId;
    const ids = Array.from({ length: 70_000 }, (_, i) => `tombstone-${String(i).padStart(5, "0")}`);
    await recordMemoryGraphDirty(reader.db, project, ids);
    const at = new Date(Date.now() + 600_000);
    await armMemoryGraphWork(reader.db, project, { now: new Date(at.getTime() - 5000) });
    const job = createMemoryGraphRefreshJob(reader.db, { now: () => at });
    const item = must((await job.claim(reader.db, { now: at, limit: 1 }))[0], "oversized claim");
    expect(item.row.projectId).toBe(project);
    expect(item.dirty).toHaveLength(ids.length);
    await job.run(item);
    await job.complete(item, dueWorkOutcome(null));
    expect(await readChunkGraphClaim(reader.db, project)).toEqual([]);
  }, 120_000);

  it("uses the chunk HNSW index for bounded write advice on a production-shaped corpus", async () => {
    const { seedSyntheticCorpus } = await import("../helpers/synthetic-corpus");
    const { writeAdviceNeighborQuery, suggestRelatedForWrite } =
      await import("@/server/engine/memory/embedding/related");
    const { sql } = await import("drizzle-orm");
    const { memoryChunks, memories } = await import("@/server/db/schema");
    await seedSyntheticCorpus(reader.db, { projectId, memories: 290, chunksPerMemory: 9 });
    const otherProject = (await scaffoldTask(reader.db, { withWorker: false })).projectId;
    await seedSyntheticCorpus(reader.db, {
      projectId: otherProject,
      memories: 600,
      chunksPerMemory: 11,
    });
    await reader.db.execute(sql`ANALYZE memory_chunks`);
    await reader.db.execute(sql`ANALYZE memories`);
    const source = must(
      (
        await reader.db
          .select({ id: memories.id, seq: memories.seq, vector: memoryChunks.vector })
          .from(memoryChunks)
          .innerJoin(memories, eq(memories.id, memoryChunks.memoryId))
          .where(eq(memories.projectId, projectId))
          .limit(1)
      )[0],
      "source",
    );
    const input = {
      ranker: "pagerank",
      projectId,
      selfMemoryId: source.id,
      querySeq: source.seq,
      queryVecs: [source.vector],
      threshold: 0.5,
      maxSuggestions: 4,
      knnK: 8,
      edgeMin: 0,
      visibilityBit: 15,
    } satisfies Parameters<typeof suggestRelatedForWrite>[1];
    const explained = await reader.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL hnsw.iterative_scan = relaxed_order`);
      await tx.execute(sql`SET LOCAL hnsw.ef_search = 100`);
      return tx.execute(
        sql`EXPLAIN (ANALYZE, FORMAT JSON) ${writeAdviceNeighborQuery(input, source.vector)}`,
      );
    });
    const plan = JSON.stringify(explained.rows);
    expect(plan).toContain("memory_chunks_vector_ann_idx");
    expect(plan).not.toContain('"Node Type":"Sort"');
    const ranking = await suggestRelatedForWrite(reader.db, input);
    expect(ranking.readSet.eligibleChunks.length).toBeLessThanOrEqual(30);
    expect(ranking.readSet.candidates.length).toBeLessThanOrEqual(30);
    expect(ranking.readSet.edges).toEqual([]);
  }, 120_000);
});
