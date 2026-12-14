import { and, asc, eq, ne, sql } from "drizzle-orm";
import { z } from "zod";
import type { AppDb } from "@/server/db/client";
import { memories, memoryChangelog, memoryKinds } from "@/server/db/schema";
import {
  agentUsageSource,
  firstAnalyticsActivityAt,
  memoryCallSource,
  type AnalyticsRange,
  type AnalyticsScope,
} from "@/server/db/analytics-archive";
import { UNC_KIND_NAME } from "@/server/engine/prompts/unc";
import { getProjectForUser } from "@/server/trpc/access";
import { protectedProcedure, router } from "@/server/trpc/init";
import { computeMemoryHealth } from "@/server/engine/memory/health";
import { MEMORY_TOOL_NAMES } from "@/server/engine/memory/memory-calls";

/**
 * Project-wide analytics powering the Analytics tab in project settings, plus
 * the per-user token analytics on the account page.
 *
 * Task and token aggregates read `live UNION ALL archived` through the
 * sources in `db/analytics-archive.ts`: task data retention hard-deletes tasks
 * (cascading their agents and events) after first archiving the facts
 * aggregated here, so retained tasks keep counting.
 *
 * Memory MCP aggregates read the project's `memory_calls` rows: calls on the
 * project's memories from any task, kept across task retention. Per-memory
 * rows pivot by either `memory_seq` (memory-touching tools) or `result_seqs`
 * (memory_search hits). The `memory-updated` changelog
 * table is the canonical source for the `Updates` column — it also captures
 * tRPC-driven updates that do not emit `McpToolCall`, and survives retention.
 *
 * Token totals come solely from cumulative per-agent token usage
 * (`tokenUsage.main` / `.subagent`, written by the runtime signal handler on
 * each `TokenUsage` event). Tasks only scope agents to the project or creator,
 * never filter on lifecycle.
 *   - Date-range (any `from` / `to` supplied): attribute each agent's cumulative
 *     snapshot by the agent's own `created_at` in the window. `created_at`
 *     is NOT NULL and never cleared, so agents on still-running (unfinished)
 *     tasks are included. Both main and subagent metrics use the same windowing.
 *
 * Memory aggregates are backed by `memory_calls_project_tool_created_idx`.
 */

const dateRangeShape = {
  projectId: z.string().min(1),
  from: z.date().optional(),
  to: z.date().optional(),
};

type RawValue = string | number | Date | null | undefined;

const memoryTools = sql`ARRAY[${sql.join(
  MEMORY_TOOL_NAMES.map((name) => sql`${name}`),
  sql`, `,
)}]::text[]`;

const toNum = (v: RawValue): number => {
  if (v === null || v === undefined) return 0;
  if (v instanceof Date) return v.getTime();
  return typeof v === "number" ? v : Number.parseInt(v, 10) || 0;
};

/** Cumulative token totals over the scope's live and retained agents. */
async function sumTokenUsage(db: AppDb, scope: AnalyticsScope, range: AnalyticsRange) {
  const result = await db.execute<Record<string, RawValue>>(sql`
    SELECT
      COALESCE(SUM((u.token_usage->'main'->>'inputTokens')::bigint), 0) AS input_tokens,
      COALESCE(SUM((u.token_usage->'main'->>'outputTokens')::bigint), 0) AS output_tokens,
      COALESCE(SUM((u.token_usage->'main'->>'cacheReadInputTokens')::bigint), 0) AS cache_read_tokens,
      COALESCE(SUM((u.token_usage->'main'->>'cacheCreationInputTokens')::bigint), 0) AS cache_write_tokens,
      COALESCE(SUM((u.token_usage->'subagent'->>'inputTokens')::bigint), 0) AS subagent_input_tokens,
      COALESCE(SUM((u.token_usage->'subagent'->>'outputTokens')::bigint), 0) AS subagent_output_tokens
    FROM ${agentUsageSource(scope, range)} u
  `);
  const row = result.rows[0] ?? {};
  return {
    mode:
      range.from !== undefined || range.to !== undefined
        ? ("date-range" as const)
        : ("all-time" as const),
    inputTokens: toNum(row.input_tokens),
    outputTokens: toNum(row.output_tokens),
    cacheReadTokens: toNum(row.cache_read_tokens),
    cacheWriteTokens: toNum(row.cache_write_tokens),
    subagentInputTokens: toNum(row.subagent_input_tokens),
    subagentOutputTokens: toNum(row.subagent_output_tokens),
  };
}

/**
 * Token usage over the scope's live and retained agents, grouped by
 * `date_trunc(<bucket>, agent created_at)` (Postgres week starts Monday).
 * Only non-empty buckets, ascending; the client fills gaps.
 */
async function seriesTokenUsage(
  db: AppDb,
  scope: AnalyticsScope,
  range: AnalyticsRange,
  bucket: "day" | "week",
) {
  // `bucket` is enum-validated; map to a fixed literal so it is never a raw
  // user-supplied string inside the SQL text.
  const truncUnit = bucket === "week" ? "week" : "day";
  const result = await db.execute<Record<string, RawValue>>(sql`
    SELECT
      date_trunc(${truncUnit}, u.created_at) AS bucket_start,
      COALESCE(SUM((u.token_usage->'main'->>'inputTokens')::bigint), 0) AS input_tokens,
      COALESCE(SUM((u.token_usage->'main'->>'outputTokens')::bigint), 0) AS output_tokens,
      COALESCE(SUM((u.token_usage->'main'->>'cacheCreationInputTokens')::bigint), 0) AS cache_write_tokens,
      COALESCE(SUM((u.token_usage->'subagent'->>'inputTokens')::bigint), 0) AS subagent_input_tokens,
      COALESCE(SUM((u.token_usage->'subagent'->>'outputTokens')::bigint), 0) AS subagent_output_tokens,
      COUNT(DISTINCT u.task_id) AS task_count,
      COALESCE(SUM(u.running_ms), 0) AS running_ms
    FROM ${agentUsageSource(scope, range)} u
    GROUP BY bucket_start
    ORDER BY bucket_start ASC
  `);
  return result.rows.map((row) => ({
    bucketStart:
      row.bucket_start instanceof Date ? row.bucket_start : new Date(String(row.bucket_start)),
    inputTokens: toNum(row.input_tokens),
    outputTokens: toNum(row.output_tokens),
    cacheWriteTokens: toNum(row.cache_write_tokens),
    subagentInputTokens: toNum(row.subagent_input_tokens),
    subagentOutputTokens: toNum(row.subagent_output_tokens),
    taskCount: toNum(row.task_count),
    runningMs: toNum(row.running_ms),
  }));
}

export const analyticsRouter = router({
  /**
   * Earliest event timestamp for a project — used to label the "All-time"
   * preset on the analytics tab.
   */
  firstEventAt: protectedProcedure
    .input(z.object({ projectId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      return { at: await firstAnalyticsActivityAt(ctx.db, { projectId: input.projectId }) };
    }),

  /**
   * Aggregate counts of memory MCP calls in the period.
   *
   * Note: the `updates` cell here counts `update_memory` and `patch_memory`
   * calls specifically, not `memoryChangelog` rows. The per-memory table's
   * `Updates` column uses changelog rows instead — that captures both MCP
   * and tRPC updates, which is the right answer per memory. The two surfaces
   * are intentionally not the same metric: the overview reflects "how many
   * MCP updates flowed through agents in this period"; the table reflects
   * "how many recorded updates this specific memory has accumulated".
   */
  memoryOverview: protectedProcedure
    .input(z.object(dateRangeShape))
    .query(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);

      const result = await ctx.db.execute(sql`
        SELECT
          COUNT(*) FILTER (WHERE m.tool = ANY(${memoryTools})) AS calls,
          COUNT(*) FILTER (WHERE m.tool = 'get_memory') AS reads,
          COUNT(*) FILTER (WHERE m.tool = 'memory_search') AS searches,
          COUNT(*) FILTER (
            WHERE m.tool = 'memory_search' AND cardinality(m.result_seqs) = 0
          ) AS zero_result,
          COUNT(*) FILTER (WHERE m.tool = 'save_memory') AS creates,
          COUNT(*) FILTER (WHERE m.tool IN ('update_memory', 'patch_memory')) AS updates,
          COUNT(*) FILTER (WHERE m.tool = 'delete_memory') AS deletes,
          COUNT(DISTINCT m.memory_seq) FILTER (WHERE m.tool = ANY(${memoryTools})) AS distinct_memories,
          COUNT(DISTINCT m.agent_id) FILTER (WHERE m.tool = ANY(${memoryTools})) AS distinct_agents
        FROM ${memoryCallSource(input.projectId, input, new Date())} m
      `);

      const row = (result.rows[0] ?? {}) as Record<string, RawValue>;
      return {
        calls: toNum(row.calls),
        reads: toNum(row.reads),
        searches: toNum(row.searches),
        zeroResultSearches: toNum(row.zero_result),
        creates: toNum(row.creates),
        updates: toNum(row.updates),
        deletes: toNum(row.deletes),
        distinctMemoriesAccessed: toNum(row.distinct_memories),
        distinctAgents: toNum(row.distinct_agents),
      };
    }),

  /**
   * Per-memory aggregates. One row per live (non-unc) memory in the project.
   *
   * Strategy: run the four per-memory aggregations in parallel and stitch in
   * JS via Maps keyed by memory id / seq. This avoids a single mega-JOIN with
   * multiple LEFT JOINs and lets each leg use `memory_calls` indexes.
   */
  memoryPerMemory: protectedProcedure
    .input(z.object(dateRangeShape))
    .query(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);

      const now = new Date();
      const calls = () => memoryCallSource(input.projectId, input, now);
      const dateFromCl = input.from ? sql`AND mc.created_at >= ${input.from}` : sql``;
      const dateToCl = input.to ? sql`AND mc.created_at <= ${input.to}` : sql``;

      const [memoryRows, readRows, searchRows, updateRows, taskRows, healthRows] =
        await Promise.all([
          ctx.db
            .select({
              id: memories.id,
              seq: memories.seq,
              description: memories.description,
              kindName: memoryKinds.name,
              contentChars: sql<number>`length(${memories.content})`.mapWith(Number),
            })
            .from(memories)
            .innerJoin(memoryKinds, eq(memoryKinds.id, memories.kindId))
            .where(
              and(eq(memories.projectId, input.projectId), ne(memoryKinds.name, UNC_KIND_NAME)),
            )
            .orderBy(asc(memories.seq)),
          ctx.db.execute(sql`
          SELECT m.memory_seq AS seq,
                 COUNT(*) AS cnt,
                 COUNT(DISTINCT m.agent_id) AS agents,
                 MAX(m.created_at) AS last_at
          FROM ${calls()} m
          WHERE m.tool = 'get_memory' AND m.memory_seq IS NOT NULL
          GROUP BY m.memory_seq
        `),
          ctx.db.execute(sql`
          SELECT rs.seq, COUNT(*) AS cnt
          FROM ${calls()} m
          CROSS JOIN LATERAL unnest(m.result_seqs) AS rs(seq)
          WHERE m.tool = 'memory_search'
          GROUP BY rs.seq
        `),
          ctx.db.execute(sql`
          SELECT mc.memory_id AS memory_id,
                 COUNT(*) AS cnt,
                 MAX(mc.created_at) AS last_at
          FROM ${memoryChangelog} mc
          INNER JOIN ${memories} m ON m.id = mc.memory_id
          WHERE m.project_id = ${input.projectId}
            AND mc.action = 'memory-updated'
            ${dateFromCl}
            ${dateToCl}
          GROUP BY mc.memory_id
        `),
          ctx.db.execute(sql`
          SELECT seq, COUNT(DISTINCT task_id) AS cnt
          FROM (
            SELECT m.memory_seq AS seq, m.task_id
            FROM ${calls()} m
            WHERE m.memory_seq IS NOT NULL
            UNION ALL
            SELECT rs.seq, m.task_id
            FROM ${calls()} m
            CROSS JOIN LATERAL unnest(m.result_seqs) AS rs(seq)
            WHERE m.tool = 'memory_search'
          ) AS touches
          GROUP BY seq
        `),
          computeMemoryHealth(ctx.db, input.projectId, { now }),
        ]);

      type RawRow = Record<string, RawValue>;
      const toDate = (v: RawValue): Date | null => {
        if (v === null || v === undefined) return null;
        if (v instanceof Date) return v;
        return new Date(v);
      };

      const readsBySeq = new Map<number, { cnt: number; agents: number; lastAt: Date | null }>();
      for (const row of readRows.rows as RawRow[]) {
        readsBySeq.set(toNum(row.seq), {
          cnt: toNum(row.cnt),
          agents: toNum(row.agents),
          lastAt: toDate(row.last_at),
        });
      }
      const searchesBySeq = new Map<number, number>();
      for (const row of searchRows.rows as RawRow[]) {
        searchesBySeq.set(toNum(row.seq), toNum(row.cnt));
      }
      const updatesById = new Map<string, { cnt: number; lastAt: Date | null }>();
      for (const row of updateRows.rows as RawRow[]) {
        const memoryId = row.memory_id;
        if (typeof memoryId !== "string") continue;
        updatesById.set(memoryId, {
          cnt: toNum(row.cnt),
          lastAt: toDate(row.last_at),
        });
      }
      const tasksBySeq = new Map<number, number>();
      for (const row of taskRows.rows as RawRow[]) {
        tasksBySeq.set(toNum(row.seq), toNum(row.cnt));
      }

      const healthBySeq = new Map(healthRows.map((h) => [h.seq, h]));

      const falseFlags = {
        orphan: false,
        cold: false,
        dead: false,
        foundational: false,
        linkSuggested: false,
        mergeReview: false,
      };

      return memoryRows.map((m) => {
        const r = readsBySeq.get(m.seq);
        const u = updatesById.get(m.id);
        const h = healthBySeq.get(m.seq);
        return {
          id: m.id,
          seq: m.seq,
          description: m.description,
          kindName: m.kindName,
          contentChars: m.contentChars,
          reads: r?.cnt ?? 0,
          agentsRead: r?.agents ?? 0,
          searchHits: searchesBySeq.get(m.seq) ?? 0,
          updates: u?.cnt ?? 0,
          distinctTasks: tasksBySeq.get(m.seq) ?? 0,
          lastReadAt: r?.lastAt ?? null,
          lastUpdatedAt: u?.lastAt ?? null,
          degree: h?.degree ?? 0,
          nearestDup: h?.nearestDup ?? null,
          linkSuggestedTarget: h?.linkSuggestedTarget ?? null,
          flags: h?.flags ?? falseFlags,
        };
      });
    }),

  /**
   * Project-wide token totals over every live and retained project agent.
   * `mode === "all-time"` when neither `from` nor `to` is provided; otherwise
   * `mode === "date-range"`, restricted to agents whose own `created_at` falls
   * in the window. See file-level doc comment.
   */
  tokenUsage: protectedProcedure.input(z.object(dateRangeShape)).query(async ({ ctx, input }) => {
    await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
    return sumTokenUsage(ctx.db, { projectId: input.projectId }, input);
  }),

  /**
   * Project-wide token usage bucketed over time, powering the §01 bar chart.
   * Same attribution model as `tokenUsage`, grouped by `day` or `week` of the
   * agent's `created_at`, with per-bucket `taskCount` (distinct tasks with
   * token usage) and `runningMs` (summed agent running time).
   */
  tokenUsageSeries: protectedProcedure
    .input(z.object({ ...dateRangeShape, bucket: z.enum(["day", "week"]) }))
    .query(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      return seriesTokenUsage(ctx.db, { projectId: input.projectId }, input, input.bucket);
    }),

  // -------------------------------------------------------------------------
  // Per-user token usage — the same "Token usage" surface, but aggregated over
  // every task the *current session user* created across all their projects
  // (via the task creator), rather than scoped to a single project. Powers the
  // Analytics tab on the account page. Always self-scoped to `ctx.session.user.id`,
  // so no cross-user access check is needed.
  // -------------------------------------------------------------------------

  /** Mirrors `firstEventAt`, keyed on the session user as task creator. */
  userFirstEventAt: protectedProcedure.query(async ({ ctx }) => ({
    at: await firstAnalyticsActivityAt(ctx.db, { userId: ctx.session.user.id }),
  })),

  /** Mirrors `tokenUsage`, keyed on the session user as task creator. */
  userTokenUsage: protectedProcedure
    .input(z.object({ from: z.date().optional(), to: z.date().optional() }))
    .query(async ({ ctx, input }) => sumTokenUsage(ctx.db, { userId: ctx.session.user.id }, input)),

  /** Mirrors `tokenUsageSeries`, keyed on the session user as task creator. */
  userTokenUsageSeries: protectedProcedure
    .input(
      z.object({
        from: z.date().optional(),
        to: z.date().optional(),
        bucket: z.enum(["day", "week"]),
      }),
    )
    .query(async ({ ctx, input }) =>
      seriesTokenUsage(ctx.db, { userId: ctx.session.user.id }, input, input.bucket),
    ),
});
