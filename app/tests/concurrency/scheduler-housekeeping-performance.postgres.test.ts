import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { setTestDb } from "@/server/db/client";
import {
  SCHEDULER_HOUSEKEEPING_CANDIDATE_LIMIT,
  readSchedulerRetryResumeCandidates,
  schedulerRetryResumeCandidatesSql,
} from "@/server/scheduler/tick";
import { sql, type SQL } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { scaffoldTask } from "../helpers/fixtures";
import {
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

// The smallest history at which the planner reaches every seeded table through an
// index. Below it a sequential scan of `tasks` is the cheaper plan and the scan
// check below would fail on a correct schema.
const HISTORY_COUNT = 10_000;
const CANDIDATE_COUNT = SCHEDULER_HOUSEKEEPING_CANDIDATE_LIMIT + 5;
const NOW = new Date("2026-08-21T12:00:00.000Z");
// Tables seeded with the full history; each measured scan must remain indexed.
const HISTORY_TABLES = ["tasks", "agents", "task_states", "events"];

interface ExplainNode {
  "Node Type"?: string;
  "Relation Name"?: string;
  "Actual Rows"?: number;
  "Sort Space Used"?: number;
  Plans?: ExplainNode[];
}

interface ExplainEnvelope {
  Plan: ExplainNode;
}

function collectPlanNodes(node: ExplainNode): ExplainNode[] {
  return [node, ...(node.Plans ?? []).flatMap(collectPlanNodes)];
}

function expectBoundedMergeSort(nodes: ExplainNode[]): void {
  const root = nodes[0];
  if (!root) throw new Error("EXPLAIN plan has no root node");
  expect(root["Actual Rows"] ?? 0).toBeLessThanOrEqual(SCHEDULER_HOUSEKEEPING_CANDIDATE_LIMIT);
  const sorts = nodes.filter((node) => node["Node Type"] === "Sort");
  expect(sorts.length).toBeGreaterThan(0);
  for (const sort of sorts) {
    expect(sort["Actual Rows"] ?? 0).toBeLessThanOrEqual(
      SCHEDULER_HOUSEKEEPING_CANDIDATE_LIMIT * 2,
    );
    expect(sort["Sort Space Used"] ?? 0).toBeLessThanOrEqual(64);
  }
}

// The row and sort bounds hold under a LIMIT whatever the access path, so the
// plan itself must reach the history through indexes.
function expectNoHistoryScan(nodes: ExplainNode[]): void {
  const scanned = nodes
    .filter((node) => node["Node Type"] === "Seq Scan")
    .map((node) => node["Relation Name"])
    .filter((relation) => relation !== undefined && HISTORY_TABLES.includes(relation));
  expect(scanned).toEqual([]);
}

describePostgres("scheduler housekeeping bounded plans", () => {
  let env: PostgresTestEnv;
  let session: PostgresSession;

  beforeAll(async () => {
    env = await createPostgresTestEnv({
      label: "scheduler_housekeeping_perf",
      schema: { kind: "app" },
    });
    session = await env.session("scheduler housekeeping performance");
    setTestDb(session.db);
  }, 120_000);

  afterAll(async () => {
    setTestDb(null);
    await env.destroy();
  });

  async function explain(query: SQL): Promise<{ nodes: ExplainNode[]; text: string }> {
    const result = await session.db.execute<{ "QUERY PLAN": ExplainEnvelope[] }>(
      sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`,
    );
    const plan = result.rows[0]?.["QUERY PLAN"][0]?.Plan;
    if (!plan) throw new Error("EXPLAIN did not return a plan");
    return { nodes: collectPlanNodes(plan), text: JSON.stringify(plan) };
  }

  it("bounds provider retry runtime keyset pages", { timeout: 180_000 }, async () => {
    const fixture = await scaffoldTask(session.db, {
      withWorker: false,
      taskStatus: "created",
      coordinatorState: "unknown",
      taskSlug: "scheduler-housekeeping-perf",
    });
    const runtimeId = `runtime-housekeeping-${crypto.randomUUID()}`;
    // Include a real goal outside the measured history population, with the
    // authoritative setup snapshot created by the shared scaffold.
    await session.query(`UPDATE tasks SET kind = 'goal' WHERE id = $1`, [fixture.taskId]);
    await session.query(
      `INSERT INTO runtimes (
           id, account_id, name, api_key_hash, status,
           cpu_cores, total_ram_bytes, available_adapters
         ) VALUES ($1, $2, 'housekeeping performance runtime', $3,
                   'connected', 1, 1073741824, '[]'::jsonb)`,
      [runtimeId, fixture.accountId, "8".repeat(64)],
    );
    const prefix = `housekeeping-${crypto.randomUUID().slice(0, 8)}-`;
    await session.query(
      `INSERT INTO tasks (
           id, slug, project_id, number, workflow_id, title, content, dormant_released_at,
           ci_green_notified_at, execution_policy, created_by
         )
         SELECT $1 || lpad(ordinal::text, 6, '0'),
                'housekeeping-' || lpad(ordinal::text, 6, '0'),
                $2,
                200000 + ordinal,
                $3,
                'housekeeping history',
                'housekeeping history',
                CASE WHEN ordinal <= $4 THEN NULL ELSE timestamptz '2026-01-01T00:00:00Z' END,
                CASE WHEN ordinal <= $4 THEN NULL ELSE timestamptz '2026-01-01T00:00:00Z' END,
                '${JSON.stringify(withTaskExecutionPolicy({}).executionPolicy)}'::jsonb,
                $5
           FROM generate_series(1, $6) AS ordinal`,
      [
        prefix,
        fixture.projectId,
        fixture.workflowId,
        CANDIDATE_COUNT,
        fixture.userId,
        HISTORY_COUNT,
      ],
    );
    await session.query(
      `INSERT INTO agents (
           task_id, runtime_id, role_id, state, agent_config,
           worktree_path, branch_name, wire_name, instance_index,
           retry_not_before
         )
         SELECT $1 || lpad(ordinal::text, 6, '0'),
                $2,
                $3,
                CASE
                  WHEN ordinal <= $4 AND ordinal % 2 = 0 THEN 'errored'
                  ELSE 'unknown'
                END,
                '{"type":"claude","model":"opus"}'::jsonb,
                '/history/' || ordinal::text,
                'history-' || ordinal::text,
                'history-' || ordinal::text,
                1,
                CASE WHEN ordinal <= $4 THEN timestamptz '2026-01-01T00:00:00Z' ELSE NULL END
           FROM generate_series(1, $5) AS ordinal`,
      [prefix, runtimeId, fixture.coordinatorRoleId, CANDIDATE_COUNT, HISTORY_COUNT],
    );
    await session.query(
      `INSERT INTO events (
           id, task_id, event_type, source, payload, dedupe_key,
           lifecycle_subject_kind, lifecycle_task_id, previous_lifecycle_event_id, created_at
         )
         SELECT '0' || lpad(upper(to_hex(ordinal * 4)), 25, '0'), task_id, 'TaskCreated', 'system',
                jsonb_build_object('type', 'TaskCreated', 'cycle', 1),
                'housekeeping:created', 'task', task_id, NULL,
                timestamptz '2026-01-01T00:00:00Z'
           FROM (
             SELECT ordinal, $1 || lpad(ordinal::text, 6, '0') AS task_id
               FROM generate_series(1, $2) AS ordinal
           ) seeded`,
      [prefix, HISTORY_COUNT],
    );
    await session.query(
      `INSERT INTO events (
           id, task_id, event_type, source, payload, dedupe_key,
           lifecycle_subject_kind, lifecycle_task_id, previous_lifecycle_event_id, created_at
         )
         SELECT '0' || lpad(upper(to_hex(ordinal * 4 + 1)), 25, '0'), task_id, 'TaskExecutionStarted', 'system',
                jsonb_build_object('type', 'TaskExecutionStarted', 'cycle', 1, 'planId', NULL),
                'housekeeping:execution', 'task', task_id,
                '0' || lpad(upper(to_hex(ordinal * 4)), 25, '0'),
                timestamptz '2026-01-01T00:00:01Z'
           FROM (
             SELECT ordinal, $1 || lpad(ordinal::text, 6, '0') AS task_id
               FROM generate_series(1, $2) AS ordinal
           ) seeded`,
      [prefix, HISTORY_COUNT],
    );
    await session.query(
      `INSERT INTO events (
           id, task_id, event_type, source, payload, dedupe_key,
           lifecycle_subject_kind, lifecycle_task_id, previous_lifecycle_event_id, created_at
         )
         SELECT '0' || lpad(upper(to_hex(ordinal * 4 + 2)), 25, '0'), task_id,
                CASE WHEN ordinal <= $2 THEN 'TaskAssessmentStarted' ELSE 'TaskCompleted' END,
                'system',
                CASE WHEN ordinal <= $2
                  THEN jsonb_build_object('type', 'TaskAssessmentStarted', 'cycle', 1, 'resultId', NULL)
                  ELSE jsonb_build_object('type', 'TaskCompleted', 'cycle', 1, 'cause', 'other')
                END,
                'housekeeping:final', 'task', task_id,
                '0' || lpad(upper(to_hex(ordinal * 4 + 1)), 25, '0'),
                timestamptz '2026-01-01T00:00:02Z'
           FROM (
             SELECT ordinal, $1 || lpad(ordinal::text, 6, '0') AS task_id
               FROM generate_series(1, $3) AS ordinal
           ) seeded`,
      [prefix, CANDIDATE_COUNT, HISTORY_COUNT],
    );
    await session.query(
      `INSERT INTO task_states
         SELECT (jsonb_populate_record(
                  NULL::task_states,
                  to_jsonb(seed_state) || jsonb_build_object(
                    'task_id', $1 || lpad(ordinal::text, 6, '0'),
                    'lifecycle_version', 1,
                    'cycle', 1,
                    'phase', CASE WHEN ordinal <= $2 THEN 'assess' ELSE 'closed' END,
                    'outcome', CASE WHEN ordinal <= $2 THEN NULL ELSE 'success' END,
                    'closure_cause', CASE WHEN ordinal <= $2 THEN NULL ELSE 'other' END,
                    'plan_gate', 'none',
                    'assess_mode', CASE WHEN ordinal <= $2 THEN 'deliverable' ELSE 'none' END,
                    'phase_changed_at', timestamptz '2026-01-01T00:00:00Z',
                    'finished_at', CASE WHEN ordinal <= $2
                      THEN NULL ELSE timestamptz '2026-01-01T00:00:00Z' END,
                    'last_lifecycle_event_id', '0' || lpad(upper(to_hex(ordinal * 4 + 2)), 25, '0'),
                    'last_lifecycle_subject_kind', 'task',
                    'projection_updated_at', timestamptz '2026-01-01T00:00:02Z'
                  )
                )).*
           FROM generate_series(1, $3) AS ordinal
           CROSS JOIN task_states AS seed_state
          WHERE seed_state.task_id = $4`,
      [prefix, CANDIDATE_COUNT, HISTORY_COUNT, fixture.taskId],
    );
    await session.query(
      `INSERT INTO agents (
           task_id, runtime_id, role_id, state, agent_config,
           worktree_path, branch_name, wire_name, instance_index, pid, turn_incarnation_id
         )
         SELECT $1 || lpad(ordinal::text, 6, '0'), $2, $3, 'idle',
                '{"type":"claude","model":"opus"}'::jsonb,
                '/coordinator/' || ordinal::text, 'coordinator-' || ordinal::text,
                'coordinator', 2, ordinal, gen_random_uuid()
           FROM generate_series(1, $4) AS ordinal`,
      [prefix, runtimeId, fixture.coordinatorRoleId, CANDIDATE_COUNT],
    );
    await session.query("ANALYZE tasks, task_states, agents");

    const quota = await readSchedulerRetryResumeCandidates(session.db, {
      after: null,
      now: NOW,
      runtimeId,
    });
    expect(quota).toHaveLength(SCHEDULER_HOUSEKEEPING_CANDIDATE_LIMIT);
    const quotaCursor = quota.at(-1)?.cursor;
    if (!quotaCursor) throw new Error("keyset page missing");
    const quotaPlan = await explain(schedulerRetryResumeCandidatesSql(quotaCursor, NOW, runtimeId));
    expectBoundedMergeSort(quotaPlan.nodes);
    expectNoHistoryScan(quotaPlan.nodes);
    const tailQuota = await readSchedulerRetryResumeCandidates(session.db, {
      after: quotaCursor,
      now: NOW,
      runtimeId,
    });
    expect(tailQuota).toHaveLength(5);
    expect(new Set([...quota, ...tailQuota].map((row) => row.agentId)).size).toBe(CANDIDATE_COUNT);
  });
});
