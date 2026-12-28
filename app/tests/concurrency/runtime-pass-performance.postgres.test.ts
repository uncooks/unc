import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { sql, type SQL } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { runtimeFutureDeadlineSql } from "@/server/scheduler/runtime-pass";
import { checkRuntimeSafetySql } from "@/server/scheduler/due-work-jobs";
import { runtimeDeferredValidationReadySql } from "@/server/engine/deferred-validation-sql";
import { scaffoldTask } from "../helpers/fixtures";
import {
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

const now = new Date("2030-01-01T12:00:00Z");
const retryAt = new Date(now.getTime() + 45_000);
const target = "runtime-plan-target";
const HISTORY_COUNT = 30_000;
const TARGET_HISTORY_COUNT = 2_000;
const FOREIGN_QUEUED_PASSES = 20_000;
/** One descent of the queued-pass index, plus the agent's share of its own index and heap pages. */
const QUEUED_PASS_BLOCKS_PER_AGENT = 3;
interface PlanNode {
  "Node Type": string;
  "Relation Name"?: string;
  "Index Name"?: string;
  "Actual Rows": number;
  "Actual Loops": number;
  "Rows Removed by Filter"?: number;
  "Rows Removed by Index Recheck"?: number;
  "Shared Hit Blocks": number;
  "Shared Read Blocks": number;
  Plans?: PlanNode[];
}
const nodes = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(nodes)];

describePostgres("runtime pass and safety plans with terminal agent history", () => {
  let env: PostgresTestEnv, session: PostgresSession;
  let retryAgentId: number;
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "runtime_pass_perf", schema: { kind: "app" } });
    session = await env.session("runtime pass plan reader");
    const history = await scaffoldTask(session.db, {
      withWorker: false,
      taskStatus: "completed",
      coordinatorState: "unknown",
    });
    const active = await scaffoldTask(session.db, {
      withWorker: false,
      taskStatus: "running",
      coordinatorState: "unknown",
      accountId: history.accountId,
      userId: history.userId,
      taskNumber: 2,
    });
    retryAgentId = active.coordinator.id;
    expect(
      await session.query("SELECT phase FROM task_states WHERE task_id = $1", [active.taskId]),
    ).toEqual([{ phase: "execute" }]);
    await session.query(
      `INSERT INTO runtimes (id, account_id, name, api_key_hash, status)
      SELECT CASE WHEN n = 0 THEN $1 ELSE 'runtime-plan-' || n END, $2, 'plan fixture', 'hash-' || n, 'disconnected'
      FROM generate_series(0, 100) n`,
      [target, history.accountId],
    );
    await session.query(
      `INSERT INTO tasks (id, slug, project_id, number, workflow_id, title, content, execution_policy, created_by)
      SELECT 'plan-history-' || n, 'plan-history-' || n, $1, 1000 + n, $2, 'history', 'history', '${JSON.stringify(withTaskExecutionPolicy({}).executionPolicy)}'::jsonb, $3
      FROM generate_series(1, $4) n`,
      [history.projectId, history.workflowId, history.userId, HISTORY_COUNT],
    );
    await session.query(
      `INSERT INTO events (id, task_id, event_type, source, payload, dedupe_key, lifecycle_subject_kind, lifecycle_task_id)
      SELECT lpad((20000000 + n)::text, 26, '0'), 'plan-history-' || n, 'TaskCreated', 'system',
        '{"type":"TaskCreated","cycle":1}'::jsonb, 'plan-perf-created', 'task', 'plan-history-' || n
      FROM generate_series(1, $1) n`,
      [HISTORY_COUNT],
    );
    await session.query(
      `INSERT INTO task_states SELECT (jsonb_populate_record(NULL::task_states,
      to_jsonb(loop) || jsonb_build_object('task_id', 'plan-history-' || n,
        'last_lifecycle_event_id', lpad((20000000 + n)::text, 26, '0')))).*
      FROM task_states loop CROSS JOIN generate_series(1, $2) n
      WHERE loop.task_id = $1`,
      [history.taskId, HISTORY_COUNT],
    );
    await session.query(
      `INSERT INTO agents (task_id, runtime_id, role_id, state, agent_config, worktree_path, branch_name, wire_name, instance_index, retry_not_before)
      SELECT $1 || n, CASE WHEN n % ($5 / $4) = 0 THEN $2 ELSE 'runtime-plan-' || (1 + n % 100) END,
        $3, 'unknown', '{"type":"claude","model":"opus"}'::jsonb,
        '/history/' || n, 'history-' || n, 'history-' || n, 1,
        CASE WHEN n % ($5 / $4) <> 0 AND n % 20 = 0 THEN timestamptz '2030-01-01T13:00:00Z' END
      FROM generate_series(1, $5) n`,
      ["plan-history-", target, history.coordinatorRoleId, TARGET_HISTORY_COUNT, HISTORY_COUNT],
    );
    await session.query(
      "UPDATE agents SET runtime_id = $2, state = 'errored', retry_not_before = $3 WHERE id = $1",
      [retryAgentId, target, retryAt],
    );
    await session.query(
      "ANALYZE agents; ANALYZE runtimes; ANALYZE tasks; ANALYZE task_states; SET jit = off",
    );
  }, 180_000);
  afterAll(async () => env.destroy());
  beforeEach(async () => {
    await session.query(
      "UPDATE agents SET state = 'errored', retry_not_before = $2 WHERE id = $1",
      [retryAgentId, retryAt],
    );
  });

  async function explain(query: SQL): Promise<PlanNode[]> {
    const result = await session.db.execute<{ "QUERY PLAN": { Plan: PlanNode }[] }>(
      sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`,
    );
    const root = result.rows[0]?.["QUERY PLAN"][0]?.Plan;
    if (!root) throw new Error("EXPLAIN returned no plan");
    return nodes(root);
  }
  function expectIndexedAgents(plan: PlanNode[], retryPartial = true): void {
    const scans = plan.filter(
      (node) => node["Relation Name"] === "agents" && node["Node Type"].includes("Scan"),
    );
    expect(scans.length).toBeGreaterThan(0);
    for (const scan of scans) {
      expect(scan["Node Type"], JSON.stringify(scan)).not.toBe("Seq Scan");
      expect(
        scan["Actual Rows"] +
          (scan["Rows Removed by Filter"] ?? 0) +
          (scan["Rows Removed by Index Recheck"] ?? 0),
      ).toBeLessThanOrEqual(TARGET_HISTORY_COUNT + 2);
    }
    if (retryPartial)
      expect(plan.map((node) => node["Index Name"])).toContain("agents_runtime_retry_armed_idx");
  }

  it("reads a sparse future retry with indexed agent probes", async () => {
    const query = runtimeFutureDeadlineSql({ runtimeId: target, passStartedAt: now });
    const result = await session.db.execute<{ due: string | null }>(query);
    expect(new Date(result.rows[0]?.due ?? "invalid")).toEqual(retryAt);
    expectIndexedAgents(await explain(query), false);
  });

  it("does not dispatch for terminal history or a future retry, then finds an eligible sparse retry", async () => {
    const query = checkRuntimeSafetySql(target, now);
    expect((await session.db.execute(query)).rows).toEqual([]);
    const plan = await explain(query);
    expectIndexedAgents(plan);
    const partial = plan.filter((node) => node["Index Name"] === "agents_runtime_retry_armed_idx");
    expect(partial.every((node) => node["Actual Rows"] <= 1)).toBe(true);
    await session.query("UPDATE agents SET retry_not_before = $2 WHERE id = $1", [
      retryAgentId,
      now,
    ]);
    expect((await session.db.execute(query)).rows).toHaveLength(1);
    expectIndexedAgents(await explain(query));
  });

  it("finds sparse live work without treating 2k unknown history rows as live", async () => {
    await session.query("UPDATE agents SET retry_not_before = NULL, state = 'idle' WHERE id = $1", [
      retryAgentId,
    ]);
    const query = checkRuntimeSafetySql(target, now);
    expect((await session.db.execute(query)).rows).toHaveLength(1);
    const plan = await explain(query);
    expectIndexedAgents(plan);
  });
  it("bounds the queued-pass probe by the runtime's agents over 20,000 foreign queued passes", async () => {
    const query = sql`SELECT ${runtimeDeferredValidationReadySql(target)} AS ready`;
    const ready = async () => (await session.db.execute<{ ready: boolean }>(query)).rows[0]?.ready;
    const passScans = (plan: PlanNode[]) =>
      plan.filter((node) => node["Relation Name"] === "validations");
    // The range probe runs once; only the branch over the runtime's agents repeats.
    const lookups = (plan: PlanNode[]) =>
      passScans(plan).filter((node) => node["Actual Loops"] > 1);
    const blocks = ([root]: PlanNode[]) =>
      (root?.["Shared Hit Blocks"] ?? Infinity) + (root?.["Shared Read Blocks"] ?? Infinity);
    await session.query("BEGIN");
    try {
      const [host] = await session.query<{ task_id: string; project_id: string; role_id: string }>(
        `SELECT a.task_id, t.project_id, a.role_id FROM agents a
          JOIN tasks t ON t.id = a.task_id WHERE a.id = $1`,
        [retryAgentId],
      );
      if (!host) throw new Error("probe host missing");
      await session.query(
        `INSERT INTO agents (task_id, runtime_id, role_id, state, agent_config, worktree_path,
           branch_name, wire_name, instance_index)
         SELECT $1, 'runtime-plan-1', $2, 'unknown', '{"type":"claude","model":"opus"}'::jsonb,
           '/foreign/' || n, 'foreign-' || n, 'foreign-' || n, 1000 + n
         FROM generate_series(1, 200) n`,
        [host.task_id, host.role_id],
      );
      await session.query(
        `INSERT INTO validations (id, project_id, number, task_id, kind, status, purpose, validator_agent_id)
         SELECT 'foreign-pass-' || n, $1, 100000 + n, $2, 'result', 'queued', 'fresh',
           (SELECT max(id) FROM agents WHERE runtime_id = $3) + 1 + n % 200
         FROM generate_series(1, $4) n`,
        [host.project_id, host.task_id, target, FOREIGN_QUEUED_PASSES],
      );
      await session.query("ANALYZE validations; ANALYZE agents");
      expect(await ready()).toBe(false);
      const outside = await explain(query);
      expect(lookups(outside)).toEqual([]);
      expect(blocks(outside)).toBeLessThanOrEqual(20);

      // The same backlog on other runtimes' agents between the target's own ids.
      await session.query(
        `WITH foreign_agents AS (
           SELECT id, row_number() OVER (ORDER BY id) AS n FROM agents
           WHERE runtime_id <> $1 AND id BETWEEN (SELECT min(id) FROM agents WHERE runtime_id = $1)
             AND (SELECT max(id) FROM agents WHERE runtime_id = $1)
         )
         UPDATE validations SET validator_agent_id = foreign_agents.id
         FROM foreign_agents WHERE validations.id = 'foreign-pass-' || foreign_agents.n`,
        [target],
      );
      await session.query("ANALYZE validations");
      expect(await ready()).toBe(false);
      const interleaved = await explain(query);
      expect(passScans(interleaved).map((node) => node["Node Type"])).not.toContain("Seq Scan");
      expect(passScans(interleaved).map((node) => node["Index Name"])).toContain(
        "validations_queued_validator_idx",
      );
      const [lookup, ...others] = lookups(interleaved);
      expect(others).toEqual([]);
      expect(lookup?.["Actual Loops"]).toBe(TARGET_HISTORY_COUNT + 1);
      expect(lookup?.["Actual Rows"]).toBe(0);
      expect(lookup?.["Rows Removed by Filter"] ?? 0).toBe(0);
      expect(blocks(interleaved)).toBeLessThanOrEqual(
        QUEUED_PASS_BLOCKS_PER_AGENT * (TARGET_HISTORY_COUNT + 1),
      );

      await session.query(
        "INSERT INTO task_plan_cycle_claims (project_id, number, task_id, cycle) VALUES ($1, 1, $2, 1)",
        [host.project_id, host.task_id],
      );
      await session.query(
        `INSERT INTO plans (id, task_id, content, approval_status, cycle, revision)
         VALUES ('ready-plan', $1, 'plan', 'pending', 1, 1)`,
        [host.task_id],
      );
      await session.query(
        `INSERT INTO validation_rounds (id, project_id, task_id, target_kind, plan_id)
         VALUES ('ready-round', $1, $2, 'plan', 'ready-plan')`,
        [host.project_id, host.task_id],
      );
      await session.query("UPDATE agents SET retry_not_before = NULL WHERE id = $1", [
        retryAgentId,
      ]);
      const safety = async () =>
        (await session.db.execute(checkRuntimeSafetySql(target, now))).rows;
      expect(await safety()).toEqual([]);
      await session.query(
        `INSERT INTO validations (id, project_id, number, task_id, kind, status, purpose, validator_agent_id, plan_id, round_id)
         VALUES ('ready-pass', $1, 99999, $2, 'plan', 'queued', 'fresh', $3, 'ready-plan', 'ready-round')`,
        [host.project_id, host.task_id, retryAgentId],
      );
      expect(await ready()).toBe(true);
      expect(await safety()).toHaveLength(1);

      // A busy reviewer's history is read once, however many repairs wait for
      // it. The running pass is its newest, so the read goes past the others.
      await session.query(
        `INSERT INTO validations (id, project_id, number, task_id, kind, status, purpose, validator_agent_id, plan_id, round_id)
         SELECT 'busy-repair-' || n, $1, 300000 + n, $2, 'plan', 'queued', 'repair-' || n, $3, 'ready-plan', 'ready-round'
         FROM generate_series(1, 100) n`,
        [host.project_id, host.task_id, retryAgentId],
      );
      await session.query(
        `INSERT INTO validations (id, project_id, number, task_id, kind, status, purpose, validator_agent_id)
         SELECT 'busy-pass-' || n, $1, 200000 + n, $2, 'result',
           CASE WHEN n = 501 THEN 'running' ELSE 'completed' END, 'fresh', $3
         FROM generate_series(1, 501) n`,
        [host.project_id, host.task_id, retryAgentId],
      );
      await session.query("ANALYZE validations");
      expect(await ready()).toBe(false);
      expect(await safety()).toEqual([]);
      const read = passScans(await explain(query)).reduce(
        (sum, node) =>
          sum +
          node["Actual Loops"] * (node["Actual Rows"] + (node["Rows Removed by Filter"] ?? 0)),
        0,
      );
      const [reviewer] = await session.query<{ passes: number }>(
        "SELECT count(*)::int AS passes FROM validations WHERE validator_agent_id = $1",
        [retryAgentId],
      );
      // The range probe and the queue lookup add one row each.
      expect(read).toBeLessThanOrEqual((reviewer?.passes ?? 0) + 2);
    } finally {
      await session.query("ROLLBACK");
    }
  });

  it("keeps plain runtime-id access indexed across 30k agent rows", async () => {
    const query = sql`SELECT id FROM agents WHERE runtime_id = ${target}`;
    expect((await session.db.execute(query)).rows).toHaveLength(TARGET_HISTORY_COUNT + 1);
    const plan = await explain(query);
    expect(plan.map((node) => node["Index Name"])).toContain("agents_runtime_id_idx");
    expect(
      plan.filter((node) => node["Relation Name"] === "agents" && node["Node Type"] === "Seq Scan"),
    ).toEqual([]);
  });
});
