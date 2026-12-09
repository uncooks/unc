import type { Logger } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import { setTestDb, type AppDb } from "@/server/db/client";
import { appRelations } from "@/server/db/schema";
import { pruneMemoryCalls } from "@/server/db/analytics-archive";
import * as memoryEmbedding from "@/server/engine/memory/embedding/embed";
import { computeMemoryHealth, countProjectDreams } from "@/server/engine/memory/health";
import { searchMemoriesForRole } from "@/server/engine/memory/search";
import {
  explainMemoryQueryPlans,
  memoryQueryPlanTargets,
  planNodes,
} from "../../scripts/memory-query-plans";
import { insertTaskWithBaselineState, seedProjectFixture } from "../helpers/postgres-task-state";
import {
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

// Production's largest corpus is ~1.2k memories with ~8 chunks each.
const MEMORY_COUNT = 1_200;
const CHUNKS_PER_MEMORY = 8;
const STAGED_HEADS = 5;
const VOCABULARY = 3_000;
// Per-memory chunk subqueries legitimately touch every chunk (and its TOASTed vector)
// a few times; a materialized overlay multiplies matching chunks by the memory count.
const SEARCH_BLOCK_BOUND = MEMORY_COUNT * CHUNKS_PER_MEMORY * 8;
// Shadows that must be inlined: a materialized CTE Scan has no statistics, so the
// planner loops chunk scans once per memory.
const SHADOWS = ["memories", "memory_chunks", "memory_connections"];

interface ExplainNode {
  "Node Type"?: string;
  "CTE Name"?: string;
  "Relation Name"?: string;
  "Actual Loops"?: number;
  "Shared Hit Blocks"?: number;
  "Shared Read Blocks"?: number;
  Plans?: ExplainNode[];
}

function collectPlanNodes(node: ExplainNode): ExplainNode[] {
  return [node, ...(node.Plans ?? []).flatMap(collectPlanNodes)];
}

/** Root buffer counters are cumulative over the whole plan. */
function blocks(root: ExplainNode): number {
  return (root["Shared Hit Blocks"] ?? 0) + (root["Shared Read Blocks"] ?? 0);
}

describePostgres("memory read plans on a production-sized corpus", () => {
  let env: PostgresTestEnv;
  let session: PostgresSession;
  let reader: Pool;
  let projectId: string;
  let ownerTaskId: string;
  let noise: Awaited<ReturnType<typeof seedProjectFixture>>;
  let pageBlocks: number;
  type QueryParams = Parameters<Logger["logQuery"]>[1];
  const captured: { sql: string; params: QueryParams }[] = [];

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "memory_read_perf", schema: { kind: "app" } });
    session = await env.session("memory read performance");
    setTestDb(session.db);
    const fixture = await seedProjectFixture(session);
    projectId = fixture.projectId;
    ownerTaskId = await insertTaskWithBaselineState(session, fixture, { number: 1 });
    noise = await seedProjectFixture(session);
    // Dense uniform vectors do not compress; wide random-vocabulary content pushes
    // each row past the TOAST threshold so the embedding is stored out of line.
    await session.query(`
      CREATE FUNCTION pg_temp.rvec(seed int) RETURNS vector LANGUAGE sql VOLATILE AS $$
        SELECT l2_normalize((SELECT array_agg(random() - 0.5 + seed * 0) FROM generate_series(1, 384))::vector) $$;
      CREATE FUNCTION pg_temp.rtext(words int, seed int) RETURNS text LANGUAGE sql VOLATILE AS $$
        SELECT string_agg('term' || floor(power(random(), 3) * ${String(VOCABULARY)})::int, ' ')
        FROM generate_series(1, words + seed * 0) $$;
    `);
    for (const [project, count] of [
      [projectId, MEMORY_COUNT],
      [noise.projectId, MEMORY_COUNT / 4],
    ] as const) {
      await session.query(
        `INSERT INTO memory_kinds (id, project_id, name, description)
         VALUES ($1 || ':arch', $1, 'arch', 'Architecture'), ($1 || ':unc', $1, 'unc', 'System')`,
        [project],
      );
      await session.query(
        `INSERT INTO memories (id, project_id, seq, description, kind_id, content, description_embedding)
         SELECT $1 || ':m' || s, $1, s, pg_temp.rtext(18, s), $1 || ':arch', pg_temp.rtext(450, s), pg_temp.rvec(s)
         FROM generate_series(1, $2::int) s`,
        [project, count],
      );
      await session.query(
        `INSERT INTO memory_chunks (id, memory_id, chunk_index, kind, text, char_start, char_end, vector)
         SELECT m.id || ':c' || i, m.id, i, 'arch', pg_temp.rtext(60, i), i * 400, i * 400 + 399, pg_temp.rvec(i)
         FROM memories m, generate_series(0, $2::int - 1) i WHERE m.project_id = $1`,
        [project, CHUNKS_PER_MEMORY],
      );
      await session.query(
        `INSERT INTO memory_connections (id, from_memory, to_memory, position)
         SELECT m.id || ':l' || j, m.id, $1 || ':m' || (1 + (m.seq * 7 + j * 131) % $2::int), j
         FROM memories m, generate_series(0, 2) j
         WHERE m.project_id = $1 AND 1 + (m.seq * 7 + j * 131) % $2::int <> m.seq`,
        [project, count],
      );
    }
    // A planted duplicate pair: seq 2 is seq 1's exact nearest neighbor.
    await session.query(
      `UPDATE memories SET description_embedding = (SELECT description_embedding FROM memories WHERE id = $1 || ':m1')
       WHERE id = $1 || ':m2'`,
      [projectId],
    );
    await session.query(
      `INSERT INTO memory_stages (id, project_id, owner_task_id, cycle, memory_id, seq, op, status,
         base_kind, description, content, kind_id, description_embedding)
       SELECT $1 || ':s' || s, $1, $2, 1, $1 || ':m' || s, s, 'update', 'pending', 'shared',
         'stagedperfmarker ' || pg_temp.rtext(18, s), pg_temp.rtext(450, s), $1 || ':arch', pg_temp.rvec(s)
       FROM generate_series(10, 9 + $3::int) s`,
      [projectId, ownerTaskId, STAGED_HEADS],
    );
    await session.query(
      `INSERT INTO memory_stage_chunks (id, stage_id, chunk_index, kind, text, char_start, char_end, vector)
       SELECT s.id || ':c' || i, s.id, i, 'arch', pg_temp.rtext(60, i), i * 400, i * 400 + 399, pg_temp.rvec(i)
       FROM memory_stages s, generate_series(0, $2::int - 1) i WHERE s.project_id = $1`,
      [projectId, CHUNKS_PER_MEMORY],
    );
    await session.query("ANALYZE");
    const [pages] = await session.query<{ pages: string }>(
      `SELECT sum(pg_relation_size(c.oid) + coalesce(pg_relation_size(c.reltoastrelid), 0)) / 8192 AS pages
       FROM pg_class c WHERE c.relname IN ('memories', 'memory_chunks')`,
    );
    pageBlocks = Number(pages?.pages);
    reader = env.pool(2);
  }, 300_000);

  afterAll(async () => {
    setTestDb(null);
    await env.destroy();
  });

  async function explain(text: string, params: QueryParams) {
    const result = await reader.query<{ "QUERY PLAN": { Plan: ExplainNode }[] }>(
      `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${text}`,
      params,
    );
    const root = result.rows[0]?.["QUERY PLAN"][0]?.Plan;
    if (!root) throw new Error("EXPLAIN did not return a plan");
    return { root, nodes: collectPlanNodes(root) };
  }

  function materializedShadows(nodes: ExplainNode[]): string[] {
    return nodes
      .filter(
        (node) => node["Node Type"] === "CTE Scan" && SHADOWS.includes(node["CTE Name"] ?? ""),
      )
      .map((node) => node["CTE Name"] ?? "");
  }

  const db = (): AppDb =>
    drizzle({
      client: reader,
      relations: appRelations,
      logger: { logQuery: (query, params) => captured.push({ sql: query, params }) },
    });

  it("stores the seeded embeddings out of line", async () => {
    const [row] = await session.query<{ toasted: string; total: string }>(
      `SELECT count(*) FILTER (WHERE pg_column_toast_chunk_id(description_embedding) IS NOT NULL) AS toasted,
              count(*) AS total
       FROM memories WHERE project_id = $1`,
      [projectId],
    );
    expect(Number(row?.toasted)).toBe(Number(row?.total));
  });

  it("inlines the staged overlay for every search read", { timeout: 180_000 }, async () => {
    const [vector] = await session.query<{ v: string }>(
      `SELECT description_embedding::text AS v FROM memories WHERE id = $1 || ':m100'`,
      [projectId],
    );
    const embed = vi
      .spyOn(memoryEmbedding, "embedOne")
      .mockResolvedValue(JSON.parse(vector?.v ?? "[]") as number[]);
    try {
      const reads = db();
      const base = {
        projectId,
        roleKind: "worker" as const,
        query: "term2900 term2950 term2990",
        limit: 10,
        skip: 0,
        visibleStageOwnerIds: [ownerTaskId],
      };
      let overlayReads = 0;
      for (const mode of ["rrf", "embedding", "lexical"] as const)
        for (const searchChunks of [false, true]) {
          // Lexical ranking finds the staged heads (RRF also fuses the mocked embedding
          // leg, hence the wide page); embedding mode ranks only the mocked vector.
          if (mode !== "embedding") {
            const staged = await searchMemoriesForRole(reads, {
              ...base,
              query: "stagedperfmarker",
              limit: 50,
              mode,
              searchChunks,
            });
            expect(staged.map((row) => row.seq)).toEqual(
              expect.arrayContaining([10, 11, 12, 13, 14]),
            );
          }
          captured.length = 0;
          await searchMemoriesForRole(reads, { ...base, mode, searchChunks });
          for (const read of captured.filter((q) => q.sql.includes("visible_memory_heads"))) {
            overlayReads += 1;
            const { root, nodes } = await explain(read.sql, read.params);
            expect(materializedShadows(nodes), read.sql).toEqual([]);
            // Inlined reads visit each chunk a bounded number of times; a looped
            // per-memory chunk scan revisits the matching chunks once per memory.
            expect(blocks(root), read.sql).toBeLessThan(SEARCH_BLOCK_BOUND);
          }
        }
      expect(overlayReads).toBeGreaterThan(6);

      // Negative control: the default (materialized) overlay is the pathological plan.
      captured.length = 0;
      await searchMemoriesForRole(reads, { ...base, mode: "rrf" });
      const chunkLeg = captured.find((q) => q.sql.includes('select "memory_chunks"."memory_id"'));
      if (!chunkLeg) throw new Error("chunk-lexical leg was not captured");
      const materialized = await explain(
        chunkLeg.sql.replaceAll(" as not materialized (", " as ("),
        chunkLeg.params,
      );
      expect(materializedShadows(materialized.nodes)).toContain("memories");
      expect(blocks(materialized.root)).toBeGreaterThan(SEARCH_BLOCK_BOUND);
      expect(
        Math.max(
          ...materialized.nodes
            .filter((node) => node["Relation Name"] === "memory_chunks")
            .map((node) => node["Actual Loops"] ?? 0),
        ),
      ).toBeGreaterThan(MEMORY_COUNT / 2);
    } finally {
      embed.mockRestore();
    }
  });

  it(
    "counts windowed memory calls through memory_calls and dreams through the events index",
    { timeout: 180_000 },
    async () => {
      const noiseTaskId = await insertTaskWithBaselineState(session, noise, { number: 1 });
      // The busiest dreamer uses no memory tools and has no memories.
      const dreamer = await seedProjectFixture(session);
      const dreamerTaskId = await insertTaskWithBaselineState(session, dreamer, { number: 1 });
      const tasks = [ownerTaskId, noiseTaskId];
      // Signal volume dwarfs memory calls.
      await reader.query(
        `INSERT INTO events (id, task_id, event_type, source, payload, created_at)
         SELECT lpad((10000000 + g)::text, 26, '0'), ($1::text[])[1 + g % 2], 'AgentMessage', 'agent',
           jsonb_build_object('type', 'AgentMessage', 'text', repeat('x', 300)),
           now() - g * interval '1 minute'
         FROM generate_series(1, 120000) g`,
        [tasks],
      );
      await reader.query(
        `INSERT INTO events (id, task_id, event_type, source, payload, created_at)
         SELECT lpad((30000000 + g)::text, 26, '0'), ($1::text[])[1 + g % 2], 'AgentDreamingStarted', 'system',
           jsonb_build_object('type', 'AgentDreamingStarted'), now() - g * interval '1 hour'
         FROM generate_series(1, 400) g`,
        [tasks],
      );
      await reader.query(
        `INSERT INTO events (id, task_id, event_type, source, payload, created_at)
         SELECT lpad((31000000 + g)::text, 26, '0'), $1, 'AgentDreamingStarted', 'system',
           jsonb_build_object('type', 'AgentDreamingStarted'), now() - g * interval '1 hour'
         FROM generate_series(1, 500) g`,
        [dreamerTaskId],
      );
      // Calls of both projects from live and deleted tasks, 0..299 days old: half of
      // them past 5 × 30 days, a third reads, a third searches, the rest updates.
      await reader.query(
        `INSERT INTO memory_calls (event_id, project_id, task_id, tool, memory_seq, result_seqs, created_at)
         SELECT 'call:' || p || ':' || g, p, 'task:' || g % 400,
           CASE g % 3 WHEN 0 THEN 'get_memory' WHEN 1 THEN 'memory_search' ELSE 'update_memory' END,
           CASE WHEN g % 3 <> 1 THEN 1 + g % 1000 END,
           CASE WHEN g % 3 = 1 THEN ARRAY[1 + g % 1000, 2 + g % 1000] END,
           now() - (g % 300) * interval '1 day' - interval '1 hour'
         FROM unnest($1::text[]) p, generate_series(1, 35000) g`,
        [[projectId, noise.projectId]],
      );
      const callCount = async () =>
        Number(
          (await session.query<{ n: string }>("SELECT count(*) AS n FROM memory_calls"))[0]?.n,
        );
      for (;;) {
        const before = await callCount();
        await session.db.transaction((tx) => pruneMemoryCalls(tx, new Date()));
        if ((await callCount()) === before) break;
      }
      const [stale] = await session.query<{ n: string }>(
        `SELECT count(*) AS n FROM memory_calls WHERE created_at < now() - interval '150 days'`,
      );
      expect(Number(stale?.n)).toBe(0);
      // The noise project reads its whole history: the unwindowed statement variant.
      await session.query("UPDATE projects SET task_data_retention_days = NULL WHERE id = $1", [
        noise.projectId,
      ]);
      await session.query("VACUUM (ANALYZE) memory_calls");
      await session.query("ANALYZE");

      const [expected] = await session.query<{ reads: string; hits: string; dreams: string }>(
        `SELECT count(*) FILTER (WHERE tool = 'get_memory') AS reads,
           coalesce(sum(cardinality(result_seqs)) FILTER (WHERE tool = 'memory_search'), 0) AS hits,
           (SELECT count(*) FROM events e JOIN tasks t ON t.id = e.task_id
             WHERE t.project_id = $1 AND e.event_type = 'AgentDreamingStarted') AS dreams
         FROM memory_calls WHERE project_id = $1`,
        [projectId],
      );
      expect(Number(expected?.reads)).toBeGreaterThan(0);

      captured.length = 0;
      const health = await computeMemoryHealth(db(), projectId, {
        visibleStageOwnerIds: [ownerTaskId],
      });
      expect(health.reduce((sum, row) => sum + row.reads, 0)).toBe(Number(expected?.reads));
      expect(health.reduce((sum, row) => sum + row.searchHits, 0)).toBe(Number(expected?.hits));
      expect(await countProjectDreams(db(), projectId, new Date(Date.now() + 60_000))).toBe(
        Number(expected?.dreams),
      );

      const targets = await memoryQueryPlanTargets(reader);
      expect(targets).toEqual({
        healthProjectIds: [projectId, noise.projectId],
        dreamProjectId: dreamer.projectId,
        proposal: null,
      });
      const plans = await explainMemoryQueryPlans(reader, targets);
      expect(plans.map((plan) => [plan.statement, plan.target])).toEqual([
        ...[projectId, noise.projectId].flatMap((target) => [
          ["health reads", target],
          ["health search hits", target],
        ]),
        ["dreams", dreamer.projectId],
      ]);
      for (const plan of plans) {
        expect(plan.problems, plan.sql).toEqual([]);
        const nodes = planNodes(plan.root);
        const index = plan.statement === "dreams" ? "events_" : "memory_calls_";
        const indexRows = nodes
          .filter((node) => node["Index Name"]?.startsWith(index) === true)
          .reduce((sum, node) => sum + (node["Actual Rows"] ?? 0) * (node["Actual Loops"] ?? 0), 0);
        expect(indexRows, plan.sql).toBeGreaterThan(0);
        if (plan.statement !== "dreams")
          expect(nodes.filter((node) => node["Relation Name"] === "events")).toEqual([]);
      }
      // The post-deploy ClickHouse classifiers tell the health statements apart by these markers.
      for (const plan of plans.filter((p) => p.statement === "health reads")) {
        expect(plan.sql).toContain("MAX(m.created_at) AS last_at");
        expect(plan.sql).not.toContain("COUNT(DISTINCT");
      }
      for (const plan of plans.filter((p) => p.statement === "health search hits"))
        expect(plan.sql).toContain("unnest(m.result_seqs) AS hit(seq)");
    },
  );

  it(
    "finds nearest duplicates in one pass over detoasted candidates",
    { timeout: 180_000 },
    async () => {
      captured.length = 0;
      const health = await computeMemoryHealth(db(), projectId, {
        visibleStageOwnerIds: [ownerTaskId],
      });
      expect(health).toHaveLength(MEMORY_COUNT);
      expect(health.find((row) => row.seq === 1)?.nearestDup).toMatchObject({ seq: 2 });
      expect(health.find((row) => row.seq === 1)?.nearestDup?.cosine).toBeCloseTo(1, 5);
      expect(
        captured.filter((q) => /SELECT EXISTS \([\s\S]*"memory_stages"/.test(q.sql)),
      ).toHaveLength(1);
      const nearest = captured.find((q) => q.sql.includes("nn_candidates"));
      if (!nearest) throw new Error("nearest-duplicate read was not captured");
      const shipped = await explain(nearest.sql, nearest.params);
      expect(materializedShadows(shipped.nodes)).toEqual([]);
      const bound = pageBlocks * 2;
      expect(blocks(shipped.root)).toBeLessThan(bound);
      // Negative control: comparing the stored column detoasts both sides of every pair.
      const toasted = await explain(nearest.sql.replace("::real[]::vector", ""), nearest.params);
      expect(blocks(toasted.root)).toBeGreaterThan(bound);
    },
  );
});
