// Rollout check for the memory-query indexes
//
//   pnpm exec tsx scripts/memory-query-plans.ts > memory-query-plans.json
//
// Runs the shipped memory-health, dream-count, staged-provenance and attribution
// readers on read-only sessions, captures every statement they emit with its bind
// values, and EXPLAIN (ANALYZE, BUFFERS)es it. Targets: among projects with an
// indexable memory, the one with the most memory calls with task retention and the
// one without it; the project with the most dreams; and the latest staged proposal
// of the most-staged document.
// Verdicts go to stderr and plans to stdout as JSON. Exits 1 when a plan skips its
// index, scans `events` or `memory_calls` sequentially, or a health plan reads `events`.
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { config as loadEnv } from "dotenv";
import type { Logger } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import type { AppDb } from "../src/server/db/client";
import { goalPrivateDocumentProposalsSql } from "../src/server/db/goal-document-provenance";
import { appRelations } from "../src/server/db/schema";
import { computeMemoryHealth, countProjectDreams } from "../src/server/engine/memory/health";
import { goalDocumentPublicationAttribution } from "../src/server/engine/results/goal-document-publication";

const SCRIPT_CONNECT_TIMEOUT_MS = 10_000;
const SCRIPT_KEEPALIVE_DELAY_MS = 10_000;
const SCRIPT_STATEMENT_TIMEOUT_MS = 120_000;
const SCRIPT_QUERY_TIMEOUT_MS = SCRIPT_STATEMENT_TIMEOUT_MS + 5_000;

const EXPECTED_INDEX = {
  "health reads": "memory_calls_project_tool_created_idx",
  "health search hits": "memory_calls_project_tool_created_idx",
  dreams: "events_agent_dreaming_started_idx",
  "staged provenance": "events_goal_document_proposal_staged_idx",
  attribution: "events_goal_document_proposal_staged_idx",
} as const;

type StatementName = keyof typeof EXPECTED_INDEX;
type QueryParams = Parameters<Logger["logQuery"]>[1];

export interface PlanNode {
  "Node Type"?: string;
  "Relation Name"?: string;
  "Index Name"?: string;
  "Index Cond"?: string;
  "Actual Rows"?: number;
  "Actual Loops"?: number;
  "Shared Hit Blocks"?: number;
  "Shared Read Blocks"?: number;
  Plans?: PlanNode[];
}

export interface QueryPlan {
  statement: StatementName;
  target: string;
  sql: string;
  params: QueryParams;
  executionMs: number;
  problems: string[];
  root: PlanNode;
}

export interface MemoryQueryPlanTargets {
  healthProjectIds: string[];
  dreamProjectId: string | null;
  proposal: { id: string; documentId: string; createdByAgentWireName: string } | null;
}

export function planNodes(node: PlanNode): PlanNode[] {
  return [node, ...(node.Plans ?? []).flatMap(planNodes)];
}

export async function memoryQueryPlanTargets(pool: Pool): Promise<MemoryQueryPlanTargets> {
  const projects = await pool.query<{ id: string }>(`
    SELECT DISTINCT ON (p.task_data_retention_days IS NULL) p.id
    FROM (
      SELECT project_id, count(*) AS calls FROM memory_calls
      WHERE tool IN ('get_memory', 'memory_search')
      GROUP BY project_id
    ) c
    JOIN projects p ON p.id = c.project_id
    -- computeMemoryHealth issues no call statements without an indexable memory.
    WHERE EXISTS (
      SELECT 1 FROM memories m JOIN memory_kinds k ON k.id = m.kind_id
      WHERE m.project_id = p.id AND k.name <> 'unc' AND NOT m.read_only
        AND m.migrated_to_rule_at IS NULL
    )
    ORDER BY p.task_data_retention_days IS NULL, c.calls DESC, p.id`);
  // Quiescence counts dreams whether or not the project uses memory tools.
  const dreams = await pool.query<{ id: string }>(`
    WITH dreams AS (
      SELECT t.project_id FROM events e JOIN tasks t ON t.id = e.task_id
      WHERE e.event_type = 'AgentDreamingStarted'
      UNION ALL
      SELECT ar.project_id FROM analytics_archived_dreams d
      JOIN analytics_archived_tasks ar ON ar.task_id = d.task_id
    )
    SELECT project_id AS id FROM dreams
    GROUP BY project_id
    ORDER BY count(*) DESC, project_id
    LIMIT 1`);
  const proposals = await pool.query<{
    id: string;
    document_id: string;
    created_by_agent_wire_name: string;
  }>(`
    SELECT p.id, p.document_id, p.created_by_agent_wire_name
    FROM (
      SELECT e.payload->>'documentId' AS document_id,
        max(e.payload->>'proposalId') AS proposal_id, count(*) AS staged
      FROM events e
      WHERE e.event_type = 'GoalDocumentProposalStaged'
      GROUP BY 1
    ) s
    JOIN document_proposals p ON p.id = s.proposal_id AND p.document_id = s.document_id
    ORDER BY s.staged DESC, p.id DESC
    LIMIT 1`);
  const [proposal] = proposals.rows;
  return {
    healthProjectIds: projects.rows.map((row) => row.id),
    dreamProjectId: dreams.rows[0]?.id ?? null,
    proposal: proposal
      ? {
          id: proposal.id,
          documentId: proposal.document_id,
          createdByAgentWireName: proposal.created_by_agent_wire_name,
        }
      : null,
  };
}

export async function explainMemoryQueryPlans(
  pool: Pool,
  targets: MemoryQueryPlanTargets,
): Promise<QueryPlan[]> {
  const captured: { sql: string; params: QueryParams }[] = [];
  const db: AppDb = drizzle({
    client: pool,
    relations: appRelations,
    logger: { logQuery: (sql, params) => captured.push({ sql, params }) },
  });
  const statements: Pick<QueryPlan, "statement" | "target" | "sql" | "params">[] = [];
  const take = (statement: StatementName, target: string, ...markers: string[]) => {
    const found = captured.find((q) => markers.every((marker) => q.sql.includes(marker)));
    if (!found) throw new Error(`${statement} statement for ${target} was not captured`);
    statements.push({ statement, target, ...found });
    return found.sql;
  };

  for (const projectId of targets.healthProjectIds) {
    captured.length = 0;
    await computeMemoryHealth(db, projectId);
    const reads = take("health reads", projectId, "AS last_at", '"memory_calls"');
    const hits = take("health search hits", projectId, "unnest(", '"memory_calls"');
    if (reads === hits) throw new Error(`health statements for ${projectId} are not distinct`);
  }
  if (targets.dreamProjectId) {
    captured.length = 0;
    await countProjectDreams(db, targets.dreamProjectId, new Date());
    take("dreams", targets.dreamProjectId, "'AgentDreamingStarted'");
  }
  if (targets.proposal) {
    const { proposal } = targets;
    captured.length = 0;
    await db.execute(
      goalPrivateDocumentProposalsSql({ documentId: proposal.documentId, proposalId: proposal.id }),
    );
    take("staged provenance", proposal.documentId, "staged_lineage");
    captured.length = 0;
    await goalDocumentPublicationAttribution(db, proposal, {
      sourceTaskNumber: null,
      sourceTaskTitle: null,
    });
    take("attribution", proposal.id, "'proposalId'");
  }

  const plans: QueryPlan[] = [];
  for (const statement of statements) {
    const result = await pool.query<{
      "QUERY PLAN": { Plan: PlanNode; "Execution Time": number }[];
    }>(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${statement.sql}`, statement.params);
    const explained = result.rows[0]?.["QUERY PLAN"][0];
    if (!explained) throw new Error(`EXPLAIN returned no plan for ${statement.statement}`);
    const nodes = planNodes(explained.Plan);
    const problems: string[] = [];
    const health = statement.statement.startsWith("health ");
    if (health && nodes.some((n) => n["Relation Name"] === "events"))
      problems.push("health plan reads events");
    else if (nodes.some((n) => n["Node Type"] === "Seq Scan" && n["Relation Name"] === "events"))
      problems.push("Seq Scan on events");
    if (nodes.some((n) => n["Node Type"] === "Seq Scan" && n["Relation Name"] === "memory_calls"))
      problems.push("Seq Scan on memory_calls");
    const index = EXPECTED_INDEX[statement.statement];
    if (!nodes.some((n) => n["Index Name"] === index)) problems.push(`${index} unused`);
    plans.push({
      ...statement,
      executionMs: explained["Execution Time"],
      problems,
      root: explained.Plan,
    });
  }
  return plans;
}

async function runMemoryQueryPlans(): Promise<number> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is not set");
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 1,
    connectionTimeoutMillis: SCRIPT_CONNECT_TIMEOUT_MS,
    keepAlive: true,
    keepAliveInitialDelayMillis: SCRIPT_KEEPALIVE_DELAY_MS,
    query_timeout: SCRIPT_QUERY_TIMEOUT_MS,
    application_name: "unc-memory-query-plans",
    options: `-c default_transaction_read_only=on -c statement_timeout=${String(SCRIPT_STATEMENT_TIMEOUT_MS)}`,
  });
  try {
    const targets = await memoryQueryPlanTargets(pool);
    if (targets.healthProjectIds.length === 0) console.error("SKIP no project has memory calls");
    if (!targets.dreamProjectId) console.error("SKIP no project has dreams");
    if (!targets.proposal) console.error("SKIP no staged document proposal");
    const plans = await explainMemoryQueryPlans(pool, targets);
    for (const plan of plans) {
      const verdict = plan.problems.length > 0 ? "FAIL" : "ok  ";
      const detail = plan.problems.length > 0 ? `: ${plan.problems.join("; ")}` : "";
      console.error(
        `${verdict} ${plan.statement} (${plan.target}) ${plan.executionMs.toFixed(1)} ms${detail}`,
      );
    }
    console.log(JSON.stringify(plans, null, 2));
    return plans.some((plan) => plan.problems.length > 0) ? 1 : 0;
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  loadEnv({ path: ".env.local", quiet: true });
  loadEnv({ path: ".env", quiet: true });
  runMemoryQueryPlans()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: Error) => {
      console.error(error);
      process.exitCode = 1;
    });
}
