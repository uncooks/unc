import { readdirSync, readFileSync } from "node:fs";
import { TASK_EFFECT_KIND_STATE_STATISTICS_SQL } from "@/server/db/task-effect-statistics";
import { MAX_RUNTIME_AGENTS } from "@/lib/runtime-limits";
import {
  agents,
  forkSpawnAttempts,
  runtimes,
  taskEffects,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { recheckEffectExecution } from "@/server/task-state/effects/pre-execution";
import {
  admitRuntimeSlots,
  lockRuntimeCapacity,
  readRuntimeOccupancyUpperBound,
  runtimeOccupancyWithinBound,
  runtimeReservationCountSql,
  runtimeReservationUpperBoundSql,
  runtimeSlotAdmissionSql,
} from "@/server/task-state/runtime-capacity";
import { runtimeCommittedAgentIdsSql } from "@/server/task-state/runtime-occupancy-sql";
import {
  runtimeSlotWakeCandidatesSql,
  wakeRuntimeSlotWaiters,
} from "@/server/task-state/runtime-slot-wake";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { ulid } from "ulid";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import {
  expectBoundedScans,
  nodes,
  planRoot,
  type ExplainRow,
  type PlanNode,
} from "../helpers/postgres-plan";
import {
  insertPendingEffect,
  insertTaskWithBaselineState,
  loadBaselineLifecycleEvent,
  seedProjectFixture,
  type ProjectFixture,
} from "../helpers/postgres-task-state";

const AGENT_HISTORY_SIZE = 100_000;
const OTHER_RUNTIME_LIVE_SIZE = 2_000;

describe("PostgreSQL plan work accounting", () => {
  function scan(overrides: Partial<PlanNode> = {}): PlanNode {
    return {
      "Node Type": "Index Scan",
      "Relation Name": "agents",
      "Actual Rows": 1,
      "Actual Loops": 2,
      "Rows Removed by Filter": 1,
      "Rows Removed by Index Recheck": 1,
      "Shared Hit Blocks": 40,
      "Shared Read Blocks": 40,
      "Heap Fetches": 12,
      ...overrides,
    };
  }

  it("accepts exact row, cumulative buffer and heap-fetch limits through nested plans", () => {
    const child = scan();
    const root = scan({ "Node Type": "Nested Loop", Plans: [child] });
    expect(planRoot([{ "QUERY PLAN": [{ Plan: root }] }])).toBe(root);
    expect(nodes(root)).toEqual([root, child]);
    expectBoundedScans(root, ["agents"], 6);
  });

  const overBudget: Partial<PlanNode>[] = [
    { "Actual Rows": 2 },
    { "Actual Loops": 3 },
    { "Rows Removed by Filter": 2 },
    { "Rows Removed by Index Recheck": 2 },
    { "Shared Hit Blocks": 41 },
    { "Shared Read Blocks": 41 },
    { "Heap Fetches": 13 },
  ];
  it.each(overBudget)("rejects work above the limit: %j", (overrides) => {
    expect(() => {
      expectBoundedScans(scan(overrides), ["agents"], 6);
    }).toThrow();
  });

  it("defaults optional counters to zero and ignores unrelated relations", () => {
    const child: PlanNode = {
      "Node Type": "Index Only Scan",
      "Relation Name": "agents",
      "Actual Rows": 1,
      "Actual Loops": 1,
      "Shared Hit Blocks": 0,
      "Shared Read Blocks": 40,
    };
    const root = scan({ "Relation Name": "other", "Actual Rows": 100_000, Plans: [child] });
    expectBoundedScans(root, ["agents"], 1);
  });

  it("rejects missing plans, absent relation scans and sequential scans", () => {
    expect(() => planRoot([])).toThrow("EXPLAIN returned no plan");
    expect(() => planRoot([{ "QUERY PLAN": [] }])).toThrow("EXPLAIN returned no plan");
    expect(() => {
      expectBoundedScans(scan(), ["tasks"], 6);
    }).toThrow();
    expect(() => {
      expectBoundedScans(scan({ "Node Type": "Seq Scan" }), ["agents"], 6);
    }).toThrow();
  });
});

describePostgres("runtime agent hot-path query plans", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;
  let fixture: ProjectFixture;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "runtime-hot-paths", schema: { kind: "app" } });
    seeder = await env.session("runtime hot-path seeder");
    fixture = await seedProjectFixture(seeder);
  }, 180_000);

  afterAll(async () => {
    await env.destroy();
  });

  it.each(["unknown", "working"] as const)(
    "bounds %s unsent ownership against 50k agents and effects without JIT under the admission lock",
    async (state) => {
      const taskId = await insertTaskWithBaselineState(seeder, fixture, {
        number: state === "unknown" ? 51 : 52,
      });
      const runtimeId = `backlog-${ulid()}`;
      await seeder.db.insert(runtimes).values({
        id: runtimeId,
        accountId: fixture.accountId,
        name: runtimeId,
        apiKeyHash: "0".repeat(64),
        status: "connected",
        maxAgents: 1,
      });
      await seeder.query(
        `INSERT INTO agents(task_id,runtime_id,role_id,state,agent_config,worktree_path,branch_name,wire_name)
         SELECT $1,$2,$3,'unknown','{"type":"claude","model":"sonnet"}'::jsonb,'','','history-'||n
         FROM generate_series(1,50000)n`,
        [taskId, runtimeId, fixture.roleId],
      );
      const eventId = await loadBaselineLifecycleEvent(seeder, taskId);
      await seeder.query(
        `INSERT INTO task_effect_origins(task_id,origin_key,semantic_hash,effect_count)
         VALUES($1,'lifecycle:'||$2,repeat('a',64),51000) ON CONFLICT DO NOTHING`,
        [taskId, eventId],
      );
      await seeder.query(
        `INSERT INTO task_effects(id,origin_key,task_id,effect_kind,target,state,runtime_id,agent_id,execution_generation,origin_cycle,payload)
         SELECT $2||'-hist-'||n,'lifecycle:'||$1,$3,'runtime_spawn','hist-'||n,'succeeded',$2,'0',0,1,'{}'::jsonb
         FROM generate_series(1,50000)n`,
        [eventId, runtimeId, taskId],
      );
      await seeder.query(
        `INSERT INTO task_effects(id,origin_key,task_id,effect_kind,target,state,runtime_id,agent_id,execution_generation,spawn_incarnation_id,origin_cycle,payload,capacity_waiting_since,available_at)
         SELECT $2||'-wait-'||id,'lifecycle:'||$1,$3,'runtime_spawn',id::text,'pending',$2,id::text,execution_generation,turn_incarnation_id,1,'{}'::jsonb,now(),now()+interval '1 hour'
         FROM agents WHERE runtime_id=$2 ORDER BY id LIMIT 1000`,
        [eventId, runtimeId, taskId],
      );
      await seeder.query(
        `UPDATE agents SET state=$1 WHERE id IN (SELECT agent_id::integer FROM task_effects WHERE runtime_id=$2 AND state='pending')`,
        [state, runtimeId],
      );
      // Exercise validation deduplication against one exact waiter, not the backlog.
      await seeder.query(
        `INSERT INTO validations(id,project_id,number,task_id,kind,status,validator_agent_id,validator_execution_generation,reserved_runtime_id)
         SELECT $2,(SELECT project_id FROM tasks WHERE id=$1),$3,$1,'result','running',id,execution_generation,$2
         FROM agents WHERE runtime_id=$2 ORDER BY id LIMIT 1`,
        [taskId, runtimeId, state === "unknown" ? 51 : 52],
      );
      await seeder.query("VACUUM ANALYZE agents");
      await seeder.query("VACUUM ANALYZE task_effects");
      await seeder.query("ANALYZE task_states");
      await seeder.db.transaction(async (tx) => {
        const runtime = await lockRuntimeCapacity(tx, runtimeId);
        if (!runtime) throw new Error("missing runtime");
        const queries = [
          sql`SELECT count(*) FROM (${runtimeCommittedAgentIdsSql({ runtimeId, limit: 2 })}) occupied`,
          runtimeOccupancyQuery({ runtimeId, dbNow: new Date(), capacity: 1 }),
        ];
        for (const query of queries) {
          const explained = await tx.execute<ExplainRow>(
            sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) `.append(query),
          );
          expect(JSON.stringify(explained.rows)).not.toContain('"JIT"');
          const root = planRoot(explained.rows);
          expectBoundedScans(root, ["agents", "task_effects"], 1100);
          expect(root["Shared Hit Blocks"] + root["Shared Read Blocks"]).toBeLessThan(12000);
          for (const node of nodes(root)) {
            if (["agents", "task_effects", "task_states"].includes(node["Relation Name"] ?? "")) {
              expect(node["Actual Loops"], JSON.stringify(node)).toBeLessThan(20);
            }
          }
        }
        const occupancy = await tx.execute<{ liveCount: number; reservedCount: number }>(
          runtimeOccupancyQuery({ runtimeId, dbNow: new Date(), capacity: 1 }),
        );
        expect(occupancy.rows[0]).toMatchObject({ liveCount: 0, reservedCount: 1 });
      });
      // The admission read held under the runtime lock is bounded by its plan, not wall clock.
      await seeder.db.transaction(async (tx) => {
        const runtime = await lockRuntimeCapacity(tx, runtimeId);
        if (!runtime?.maxAgents) throw new Error("missing capped runtime");
        const candidate = { demandAt: new Date(Date.now() + 60000), demandOrderId: "z" };
        expect(await admitRuntimeSlots(tx, { runtime, candidate, requiredSlots: 1 })).toBe(false);
        const explained = await tx.execute<ExplainRow>(
          sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) `.append(
            runtimeSlotAdmissionSql({
              runtime,
              candidate,
              limit: runtime.maxAgents,
              now: new Date(),
            }),
          ),
        );
        expect(JSON.stringify(explained.rows)).not.toContain('"JIT"');
        const root = planRoot(explained.rows);
        expectBoundedScans(root, ["agents", "task_effects"], 1100);
        expect(root["Shared Hit Blocks"] + root["Shared Read Blocks"]).toBeLessThan(12000);
        for (const node of nodes(root)) {
          if (["agents", "task_effects", "task_states"].includes(node["Relation Name"] ?? "")) {
            expect(node["Actual Loops"], JSON.stringify(node)).toBeLessThan(20);
          }
        }
      });
    },
    180_000,
  );

  it("bounds committed occupancy and scheduler admission independently of 50k stopped agents", async () => {
    const taskId = await insertTaskWithBaselineState(seeder, fixture, { number: 50 });
    const runtimeId = `occupancy-history-${ulid()}`;
    await seeder.db.insert(runtimes).values({
      id: runtimeId,
      accountId: fixture.accountId,
      name: runtimeId,
      apiKeyHash: "0".repeat(64),
      status: "connected",
      maxAgents: 1,
    });
    await seeder.query(
      `INSERT INTO agents (task_id, runtime_id, role_id, state, agent_config,
        worktree_path, branch_name, wire_name)
       SELECT $1, $2, $3, 'unknown', '{"type":"claude","model":"sonnet"}'::jsonb,
         '', '', 'stopped-' || n FROM generate_series(1, 50000) n`,
      [taskId, runtimeId, fixture.roleId],
    );
    await seeder.query("ANALYZE agents");
    await seeder.query("ANALYZE task_effects");
    await seeder.query("ANALYZE fork_spawn_attempts");
    const now = new Date();
    const queries = [
      sql`SELECT count(*)::integer FROM (${runtimeCommittedAgentIdsSql({ runtimeId, limit: 2 })}) occupied`,
      runtimeOccupancyQuery({ runtimeId, dbNow: now, capacity: 1 }),
    ];
    for (const query of queries) {
      const explained = await seeder.db.execute<ExplainRow>(
        sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) `.append(query),
      );
      const root = planRoot(explained.rows);
      expect(
        nodes(root).filter(
          (node) => node["Relation Name"] === "agents" && node["Node Type"] === "Seq Scan",
        ),
      ).toEqual([]);
      expectBoundedScans(root, ["agents"], 4);
      expect(root["Shared Hit Blocks"] + root["Shared Read Blocks"]).toBeLessThan(256);
    }
    const result = await seeder.db.execute<{ liveCount: number; reservedCount: number }>(
      runtimeOccupancyQuery({ runtimeId, dbNow: now, capacity: 1 }),
    );
    expect(result.rows[0]).toMatchObject({ liveCount: 0, reservedCount: 0 });

    const physical = await seeder.db
      .insert(agents)
      .values(
        [
          { state: "unknown" as const, pid: 91 },
          { state: "unknown" as const, processUnconfirmedAt: now },
          { state: "idle" as const, pid: 92, processUnconfirmedAt: now },
        ].map((evidence, index) => ({
          ...evidence,
          taskId,
          runtimeId,
          roleId: fixture.roleId,
          agentConfig: { type: "claude" as const, model: "sonnet" },
          worktreePath: "",
          branchName: "",
          wireName: `physical-${index}`,
        })),
      )
      .returning({ id: agents.id });
    const all = await seeder.db.execute<{ id: number }>(runtimeCommittedAgentIdsSql({ runtimeId }));
    expect(all.rows.map(({ id }) => id).sort()).toEqual(physical.map(({ id }) => id).sort());
    const bounded = await seeder.db.execute<{ id: number }>(
      runtimeCommittedAgentIdsSql({ runtimeId, limit: 2 }),
    );
    expect(bounded.rows).toHaveLength(2);
    const excluded = await seeder.db.execute<{ id: number }>(
      runtimeCommittedAgentIdsSql({
        runtimeId,
        limit: 2,
        excludedAgentIds: physical.map(({ id }) => id),
      }),
    );
    expect(excluded.rows).toEqual([]);
  }, 180_000);

  it("bounds exact effect-owner and agent capacity reads independently of 100k stopped agents", async () => {
    const taskId = await insertTaskWithBaselineState(seeder, fixture, { number: 1 });
    const runtimeId = `runtime-hot-${ulid()}`;
    await seeder.db.insert(runtimes).values({
      id: runtimeId,
      accountId: fixture.accountId,
      name: runtimeId,
      apiKeyHash: "0".repeat(64),
      status: "connected",
      availableAdapters: [
        { id: "claude", name: "Claude", models: [{ efforts: [], id: "sonnet" }] },
      ],
    });
    await seeder.db.update(tasks).set({ runtimeId }).where(eq(tasks.id, taskId));
    // Stopped history has no process: an unknown row with a pid is a reported
    // process that still occupies a capacity slot.
    await seeder.query(
      `INSERT INTO agents
         (task_id, runtime_id, role_id, state, agent_config, worktree_path,
          branch_name, wire_name)
       SELECT $1, $2, $3, 'unknown',
              '{"type":"claude","model":"sonnet"}'::jsonb, '', '', 'history-' || n
         FROM generate_series(1, $4) AS n`,
      [taskId, runtimeId, fixture.roleId, AGENT_HISTORY_SIZE],
    );
    // Live processes of other runtimes, as a shared deployment has: a
    // task-keyed live index scan would read all of them, so only the
    // runtime-keyed index bounds this runtime's live capacity read.
    const otherRuntimeId = `runtime-hot-other-${ulid()}`;
    await seeder.db.insert(runtimes).values({
      id: otherRuntimeId,
      accountId: fixture.accountId,
      name: otherRuntimeId,
      apiKeyHash: "1".repeat(64),
      status: "connected",
    });
    await seeder.query(
      `INSERT INTO agents
         (task_id, runtime_id, role_id, state, pid, agent_config, worktree_path,
          branch_name, wire_name)
       SELECT $1, $2, $3, 'working', n,
              '{"type":"claude","model":"sonnet"}'::jsonb, '', '', 'other-live-' || n
         FROM generate_series(1, $4) AS n`,
      [taskId, otherRuntimeId, fixture.roleId, OTHER_RUNTIME_LIVE_SIZE],
    );
    const [liveAgent] = await seeder.db
      .insert(agents)
      .values({
        taskId,
        runtimeId,
        roleId: fixture.roleId,
        state: "working",
        agentConfig: { type: "claude", model: "sonnet" },
        worktreePath: "/tmp/live",
        branchName: "live",
        wireName: "live",
      })
      .returning();
    if (!liveAgent) throw new Error("live effect owner was not inserted");
    await seeder.db.insert(agents).values({
      taskId,
      runtimeId,
      roleId: fixture.roleId,
      state: "errored",
      agentConfig: { type: "claude", model: "sonnet" },
      worktreePath: "",
      branchName: "quota",
      wireName: "quota",
      retryNotBefore: new Date("2099-01-01T00:00:00.000Z"),
    });
    // Foreign exceptional work makes global partial-index walks exceed the bound.
    // Live and reservation reads must all remain runtime-scoped.
    const foreignRuntimeId = `foreign-${runtimeId}`;
    await seeder.db.insert(runtimes).values({
      id: foreignRuntimeId,
      accountId: fixture.accountId,
      name: foreignRuntimeId,
      apiKeyHash: "1".repeat(64),
      status: "connected",
    });
    const foreignTaskId = await insertTaskWithBaselineState(seeder, fixture, { number: 2 });
    await seeder.query(
      `INSERT INTO agents
         (task_id, runtime_id, role_id, state, agent_config, worktree_path,
          branch_name, wire_name, pid, validator_recycle_token)
       SELECT $1, $2, $3, CASE WHEN kind.name = 'live' THEN 'working' ELSE 'unknown' END,
              '{"type":"claude","model":"sonnet"}'::jsonb, '', '',
              'foreign-' || kind.name || '-' || n,
              CASE WHEN kind.name = 'unconfirmed' THEN 4242 END,
              CASE WHEN kind.name = 'recycle' THEN 'recycle-' || n END
         FROM generate_series(1, 256) AS n
         CROSS JOIN (VALUES ('live'), ('unconfirmed'), ('recycle')) AS kind(name)`,
      [foreignTaskId, foreignRuntimeId, fixture.roleId],
    );
    const lifecycleEventId = await loadBaselineLifecycleEvent(seeder, taskId);
    await seeder.db
      .update(taskStates)
      .set({ lastLifecycleEventId: lifecycleEventId })
      .where(eq(taskStates.taskId, taskId));
    const effectId = await insertPendingEffect(seeder, {
      lifecycleEventId,
      taskId,
      kind: "runtime_wake",
      target: String(liveAgent.id),
      runtimeId,
      agentId: String(liveAgent.id),
      executionGeneration: liveAgent.executionGeneration,
    });
    const [effect] = await seeder.db
      .select()
      .from(taskEffects)
      .where(eq(taskEffects.id, effectId))
      .limit(1);
    if (!effect) throw new Error("runtime effect was not inserted");
    await seeder.query("ANALYZE agents");

    const ownerQuery = seeder.db
      .select({ id: agents.id, runtimeId: agents.runtimeId })
      .from(agents)
      .where(and(eq(agents.taskId, taskId), eq(agents.id, liveAgent.id)));
    const ownerExplain = await seeder.db.execute<ExplainRow>(
      sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) `.append(ownerQuery.getSQL()),
    );
    const capacityExplain = await seeder.db.execute<ExplainRow>(
      sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) `.append(
        runtimeOccupancyQuery({
          runtimeId,
          dbNow: new Date("2027-01-01T00:00:00.000Z"),
          capacity: 1,
        }),
      ),
    );
    const ownerRoot = planRoot(ownerExplain.rows);
    const capacityRoot = planRoot(capacityExplain.rows);
    const capacityPlan = JSON.stringify(capacityRoot);

    expect(
      nodes(ownerRoot)
        .map((node) => node["Index Name"])
        .filter(Boolean),
    ).toEqual([
      expect.stringMatching(/^(agents_pkey|agents_task_id_uidx|agents_task_id_order_idx)$/),
    ]);
    expectBoundedScans(ownerRoot, ["agents"], 1);
    expect(capacityPlan).toContain("agents_runtime_live_capacity_idx");
    expect(capacityPlan).toContain("agents_runtime_validator_recycle_pending_idx");
    expect(capacityPlan).toContain("agents_runtime_process_capacity_idx");
    expectBoundedScans(capacityRoot, ["agents"], 2);

    await expect(recheckEffectExecution(seeder.db, effect)).resolves.toEqual({
      outcome: "approved",
    });
  }, 180_000);
});

function runtimeOccupancyQuery(input: { runtimeId: string; dbNow: Date; capacity: number }) {
  return sql`SELECT (SELECT count(*)::integer FROM (${runtimeCommittedAgentIdsSql({ runtimeId: input.runtimeId, limit: input.capacity + 1 })}) committed) AS "liveCount", ${runtimeReservationCountSql(input)} AS "reservedCount"`;
}

describePostgres("default-ceiling runtime occupancy bound", () => {
  const LIMIT = MAX_RUNTIME_AGENTS;
  /** Only the exact reservation read contains this sum. */
  const EXACT_MARKER = "sum(occupied.slots)";
  let env: PostgresTestEnv;
  let seeder: PostgresSession;
  let logged: PostgresSession;
  let fixture: ProjectFixture;
  const log: string[] = [];
  let taskNumber = 300;
  let validationNumber = 300;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "runtime-bound", schema: { kind: "app" } });
    seeder = await env.session("bound seeder");
    logged = await env.session("bound reader", { onQuery: (query) => log.push(query) });
    fixture = await seedProjectFixture(seeder);
  }, 180_000);

  afterAll(async () => {
    await env.destroy();
  });

  async function host() {
    taskNumber += 1;
    const taskId = await insertTaskWithBaselineState(seeder, fixture, { number: taskNumber });
    const runtimeId = `bound-${ulid()}`;
    await seeder.db.insert(runtimes).values({
      id: runtimeId,
      accountId: fixture.accountId,
      name: runtimeId,
      apiKeyHash: "0".repeat(64),
      status: "idle",
    });
    return { taskId, runtimeId };
  }

  async function agent(
    taskId: string,
    runtimeId: string | null,
    values: Partial<typeof agents.$inferInsert> = {},
  ) {
    const wireName = `bound-${ulid()}`;
    const [row] = await seeder.db
      .insert(agents)
      .values({
        taskId,
        runtimeId,
        roleId: fixture.roleId,
        state: "unknown",
        agentConfig: { type: "claude", model: "sonnet" },
        worktreePath: "",
        branchName: wireName,
        wireName,
        turnIncarnationId: ulid(),
        ...values,
      })
      .returning();
    if (!row) throw new Error("agent missing");
    return row;
  }

  async function committed(taskId: string, runtimeId: string, count: number) {
    await seeder.query(
      `INSERT INTO agents(task_id,runtime_id,role_id,state,pid,agent_config,worktree_path,branch_name,wire_name)
       SELECT $1,$2,$3,'working',n,'{"type":"claude","model":"sonnet"}'::jsonb,'','','committed-'||$2||'-'||n
       FROM generate_series(1,$4) n`,
      [taskId, runtimeId, fixture.roleId, count],
    );
  }

  async function effect(
    taskId: string,
    values: {
      kind: "runtime_spawn" | "runtime_wake" | "runtime_stop" | "agent_spawn_request";
      target: string;
      runtimeId?: string;
      owner?: typeof agents.$inferSelect;
      payload?: object;
      waiting?: boolean;
    },
  ) {
    const eventId = await loadBaselineLifecycleEvent(seeder, taskId);
    await seeder.query(
      `INSERT INTO task_effect_origins(task_id,origin_key,semantic_hash,effect_count)
       VALUES($1,'lifecycle:'||$2,repeat('a',64),1)
       ON CONFLICT(task_id,origin_key) DO UPDATE SET effect_count=task_effect_origins.effect_count+1`,
      [taskId, eventId],
    );
    const id = ulid();
    await seeder.query(
      `INSERT INTO task_effects(id,origin_key,task_id,effect_kind,target,state,runtime_id,agent_id,
         execution_generation,spawn_incarnation_id,origin_cycle,payload,capacity_waiting_since,available_at)
       VALUES($1,'lifecycle:'||$2,$3,$4,$5,'pending',$6,$7,$8,$9,1,$10::jsonb,
         CASE WHEN $11 THEN now() END,CASE WHEN $11 THEN now()+interval '1 hour' ELSE now()-interval '1 minute' END)`,
      [
        id,
        eventId,
        taskId,
        values.kind,
        values.target,
        values.runtimeId ?? null,
        values.runtimeId && values.owner ? String(values.owner.id) : null,
        values.runtimeId && values.owner ? values.owner.executionGeneration : null,
        values.runtimeId && values.owner ? values.owner.turnIncarnationId : null,
        JSON.stringify(values.payload ?? {}),
        values.waiting === true,
      ],
    );
    return id;
  }

  const startOwner = (
    taskId: string,
    runtimeId: string,
    owner: typeof agents.$inferSelect,
    kind: "runtime_spawn" | "runtime_wake" = "runtime_spawn",
    waiting = false,
  ) => effect(taskId, { kind, target: String(owner.id), runtimeId, owner, waiting });

  const spawnRequest = (taskId: string, owner: typeof agents.$inferSelect) =>
    effect(taskId, {
      kind: "agent_spawn_request",
      target: `${String(owner.id)}:${String(owner.executionGeneration)}`,
      payload: { restartBudget: "manual_reset" },
    });

  async function runningValidation(
    taskId: string,
    runtimeId: string,
    validator: typeof agents.$inferSelect,
  ) {
    validationNumber += 1;
    await seeder.query(
      `INSERT INTO validations(id,project_id,number,task_id,kind,status,validator_agent_id,validator_execution_generation,reserved_runtime_id)
       VALUES($1,$2,$3,$4,'result','running',$5,$6,$7)`,
      [
        ulid(),
        fixture.projectId,
        validationNumber,
        taskId,
        validator.id,
        validator.executionGeneration,
        runtimeId,
      ],
    );
  }

  async function fork(
    taskId: string,
    runtimeId: string,
    source: typeof agents.$inferSelect,
    target: typeof agents.$inferSelect,
  ) {
    const attemptId = ulid();
    await seeder.db.insert(forkSpawnAttempts).values({
      attemptId,
      rootAttemptId: attemptId,
      taskId,
      agentId: target.id,
      runtimeId,
      generation: target.executionGeneration,
      incarnation: target.turnIncarnationId ?? "",
      repoExpiries: [],
      sourceSessionId: "source-session",
      sourceAgentId: source.id,
      runtimeCommandId: ulid(),
      state: "waiting_slot",
    });
  }

  async function pause(taskId: string) {
    await seeder.db
      .update(taskStates)
      .set({ pausedAt: new Date(), pausedBy: fixture.userId })
      .where(eq(taskStates.taskId, taskId));
  }

  async function exact(
    runtimeId: string,
    options: { committedExcludedAgentIds?: number[]; committedOnly?: boolean } = {},
  ) {
    const result = await seeder.db.execute<{ occupied: number }>(sql`SELECT
      (SELECT count(*)::integer FROM (${runtimeCommittedAgentIdsSql({
        runtimeId,
        limit: LIMIT + 1,
        excludedAgentIds: options.committedExcludedAgentIds ?? [],
      })}) committed_agents) +
      ${runtimeReservationCountSql({
        runtimeId,
        dbNow: new Date(),
        capacity: LIMIT,
        ...(options.committedOnly ? { committedOnly: true } : {}),
      })} AS occupied`);
    const occupied = result.rows[0]?.occupied;
    if (occupied === undefined) throw new Error("exact occupancy missing");
    return occupied;
  }

  async function bound(
    runtimeId: string,
    options: { committedExcludedAgentIds?: number[]; committedOnly?: boolean } = {},
  ) {
    const value = await readRuntimeOccupancyUpperBound(seeder.db, {
      runtime: { id: runtimeId, maxAgents: null },
      ...options,
    });
    if (value === null) throw new Error("default-ceiling bound missing");
    return value;
  }

  /** Spawn requests count on every host: the bound of a runtime with no rows. */
  const foreignRequests = () => bound(`absent-${ulid()}`);

  async function admitOneSlot(runtimeId: string) {
    log.length = 0;
    const admitted = await logged.db.transaction(async (tx) => {
      const runtime = await lockRuntimeCapacity(tx, runtimeId);
      if (!runtime) throw new Error("runtime missing");
      return admitRuntimeSlots(tx, {
        runtime,
        candidate: { demandAt: new Date(Date.now() + 60_000), demandOrderId: "z" },
        requiredSlots: 1,
      });
    });
    return { admitted, exactRan: log.some((query) => query.includes(EXACT_MARKER)) };
  }

  type Host = Awaited<ReturnType<typeof host>>;
  const contributors: { name: string; weight: number; seed: (h: Host) => Promise<void> }[] = [
    {
      name: "running validation",
      weight: 1,
      seed: async ({ taskId, runtimeId }) => {
        await runningValidation(taskId, runtimeId, await agent(taskId, null));
      },
    },
    {
      name: "recycling validator",
      weight: 1,
      seed: async ({ taskId, runtimeId }) => {
        await agent(taskId, runtimeId, { validatorRecycleToken: "recycle" });
      },
    },
    {
      name: "unsent spawn",
      weight: 1,
      seed: async ({ taskId, runtimeId }) => {
        await startOwner(taskId, runtimeId, await agent(taskId, runtimeId));
      },
    },
    {
      name: "unsent wake",
      weight: 1,
      seed: async ({ taskId, runtimeId }) => {
        await startOwner(taskId, runtimeId, await agent(taskId, runtimeId), "runtime_wake");
      },
    },
    {
      name: "spawn request targeted by a running validation reservation",
      weight: 1,
      seed: async ({ taskId, runtimeId }) => {
        const validator = await agent(taskId, null);
        await runningValidation(taskId, runtimeId, validator);
        await spawnRequest(taskId, validator);
      },
    },
    {
      name: "spawn request targeted by tasks.runtime_id",
      weight: 1,
      seed: async ({ taskId, runtimeId }) => {
        await seeder.db.update(tasks).set({ runtimeId }).where(eq(tasks.id, taskId));
        await spawnRequest(taskId, await agent(taskId, null));
      },
    },
    {
      name: "spawn request targeted by agents.runtime_id",
      weight: 1,
      seed: async ({ taskId, runtimeId }) => {
        await spawnRequest(taskId, await agent(taskId, runtimeId));
      },
    },
    {
      name: "1-slot fork",
      weight: 1,
      seed: async ({ taskId, runtimeId }) => {
        const source = await agent(taskId, null, { pid: 4242, state: "working" });
        await fork(taskId, runtimeId, source, await agent(taskId, runtimeId));
      },
    },
    {
      name: "2-slot fork",
      weight: 2,
      seed: async ({ taskId, runtimeId }) => {
        const source = await agent(taskId, null);
        await fork(taskId, runtimeId, source, await agent(taskId, runtimeId));
      },
    },
  ];

  it.each(contributors)(
    "$name raises exact occupancy by its weight, stays under the bound, and refuses at the ceiling",
    async ({ weight, seed }) => {
      const h = await host();
      expect(await exact(h.runtimeId)).toBe(0);
      await seed(h);
      expect(await exact(h.runtimeId)).toBe(weight);
      expect(await bound(h.runtimeId)).toBeGreaterThanOrEqual(weight);

      await committed(h.taskId, h.runtimeId, LIMIT - 1);
      expect(await exact(h.runtimeId)).toBe(LIMIT - 1 + weight);
      expect(await bound(h.runtimeId)).toBeGreaterThanOrEqual(LIMIT - 1 + weight);
      expect(await admitOneSlot(h.runtimeId)).toEqual({ admitted: false, exactRan: true });
    },
  );

  it("admits with headroom without the exact read", async () => {
    const h = await host();
    await committed(h.taskId, h.runtimeId, 3);
    await startOwner(h.taskId, h.runtimeId, await agent(h.taskId, h.runtimeId));
    expect(await admitOneSlot(h.runtimeId)).toEqual({ admitted: true, exactRan: false });
    expect(log.some((query) => query.includes("bound_request"))).toBe(true);
  });

  it("applies committed exclusions exactly as the exact read does", async () => {
    const h = await host();
    await committed(h.taskId, h.runtimeId, LIMIT);
    // Exclude enough owners that the bound, which also counts foreign requests, admits one.
    const foreign = await foreignRequests();
    const ids = await seeder.query<{ id: number }>(
      `SELECT id FROM agents WHERE runtime_id=$1 ORDER BY id LIMIT $2`,
      [h.runtimeId, foreign + 1],
    );
    const excluded = { committedExcludedAgentIds: ids.map(({ id }) => id) };
    expect(await exact(h.runtimeId, excluded)).toBe(LIMIT - 1 - foreign);
    expect(await bound(h.runtimeId, excluded)).toBe(LIMIT - 1);
    const runtime = { id: h.runtimeId, maxAgents: null };
    expect(
      await runtimeOccupancyWithinBound(seeder.db, { runtime, requested: 1, ...excluded }),
    ).toBe(true);
    expect(await runtimeOccupancyWithinBound(seeder.db, { runtime, requested: 1 })).toBe(false);
  });

  it("counts paused demand only in the bound", async () => {
    const h = await host();
    await pause(h.taskId);
    await startOwner(h.taskId, h.runtimeId, await agent(h.taskId, h.runtimeId));
    await agent(h.taskId, h.runtimeId, { validatorRecycleToken: "recycle" });
    expect(await exact(h.runtimeId)).toBe(0);
    expect(await bound(h.runtimeId)).toBe(2 + (await foreignRequests()));
  });

  it("keeps a spawn-repair agent's retained pause stop committed in both reads", async () => {
    const h = await host();
    const repair = await agent(h.taskId, h.runtimeId);
    await effect(h.taskId, {
      kind: "runtime_stop",
      target: String(repair.id),
      runtimeId: h.runtimeId,
      owner: repair,
      payload: { taskPause: { pauseEventId: "pause", resumeOwnerId: "resume" } },
    });
    await committed(h.taskId, h.runtimeId, LIMIT - 1);
    // Spawn repair excludes its agent only from unsent demand, never from committed agents.
    const [row] = (
      await seeder.db.execute<{ occupied: number }>(sql`SELECT
        (SELECT count(*)::integer FROM (${runtimeCommittedAgentIdsSql({ runtimeId: h.runtimeId, limit: LIMIT + 1 })}) committed_agents) +
        ${runtimeReservationCountSql({ runtimeId: h.runtimeId, dbNow: new Date(), capacity: LIMIT, excludedRuntimeSpawnAgentIds: [repair.id] })} AS occupied`)
    ).rows;
    expect(row?.occupied).toBe(LIMIT);
    expect(await bound(h.runtimeId)).toBeGreaterThanOrEqual(LIMIT);
    expect(
      await runtimeOccupancyWithinBound(seeder.db, {
        runtime: { id: h.runtimeId, maxAgents: null },
        requested: 1,
      }),
    ).toBe(false);
  });

  /** The woken set must equal a direct exact-free selection taken from the same snapshot. */
  async function expectExactWake(runtimeId: string, expectedCount: number, exactRan: boolean) {
    const occupied = await exact(runtimeId, { committedOnly: true });
    const expected =
      occupied > LIMIT
        ? []
        : (
            await seeder.db.execute<{ effectId: string }>(
              runtimeSlotWakeCandidatesSql({
                runtimeId,
                now: new Date(),
                limit: LIMIT,
                free: LIMIT - occupied,
              }),
            )
          ).rows.map(({ effectId }) => effectId);
    expect(expected).toHaveLength(expectedCount);
    log.length = 0;
    await logged.db.transaction((tx) => wakeRuntimeSlotWaiters(tx, runtimeId));
    expect(log.some((query) => query.includes(EXACT_MARKER))).toBe(exactRan);
    const woken = await seeder.query<{ id: string }>(
      `SELECT id FROM task_effects WHERE runtime_id=$1 AND capacity_waiting_since IS NOT NULL
         AND available_at <= now() ORDER BY id`,
      [runtimeId],
    );
    expect(woken.map(({ id }) => id)).toEqual([...expected].sort());
  }

  it("wakes the exact selection when the bound passes", async () => {
    const h = await host();
    for (let index = 0; index < 3; index += 1) {
      await startOwner(
        h.taskId,
        h.runtimeId,
        await agent(h.taskId, h.runtimeId),
        "runtime_spawn",
        true,
      );
    }
    await expectExactWake(h.runtimeId, 3, false);
  });

  it("wakes the exact selection when the bound fails but exact free is larger", async () => {
    const h = await host();
    const paused = await insertTaskWithBaselineState(seeder, fixture, {
      number: (taskNumber += 1),
    });
    await pause(paused);
    await seeder.query(
      `INSERT INTO agents(task_id,runtime_id,role_id,state,agent_config,worktree_path,branch_name,wire_name,validator_recycle_token)
       SELECT $1,$2,$3,'unknown','{"type":"claude","model":"sonnet"}'::jsonb,'','','paused-recycle-'||n,'recycle-'||n
       FROM generate_series(1,$4) n`,
      [paused, h.runtimeId, fixture.roleId, LIMIT],
    );
    for (let index = 0; index < 3; index += 1) {
      await startOwner(
        h.taskId,
        h.runtimeId,
        await agent(h.taskId, h.runtimeId),
        "runtime_spawn",
        true,
      );
    }
    expect(await bound(h.runtimeId, { committedOnly: true })).toBeGreaterThanOrEqual(LIMIT);
    await expectExactWake(h.runtimeId, 3, true);
  });

  it("wakes a zero-weight replacement at exact free zero, but not an ordinary waiter", async () => {
    const h = await host();
    await committed(h.taskId, h.runtimeId, LIMIT - 1);
    const replacement = await agent(h.taskId, h.runtimeId, { processUnconfirmedAt: new Date() });
    await startOwner(h.taskId, h.runtimeId, replacement, "runtime_spawn", true);
    await startOwner(
      h.taskId,
      h.runtimeId,
      await agent(h.taskId, h.runtimeId),
      "runtime_spawn",
      true,
    );
    expect(await exact(h.runtimeId, { committedOnly: true })).toBe(LIMIT);
    await expectExactWake(h.runtimeId, 1, true);
  });

  it("wakes nothing when exact occupancy is above the limit", async () => {
    const h = await host();
    await committed(h.taskId, h.runtimeId, LIMIT + 1);
    await startOwner(
      h.taskId,
      h.runtimeId,
      await agent(h.taskId, h.runtimeId),
      "runtime_spawn",
      true,
    );
    await expectExactWake(h.runtimeId, 0, true);
  });

  it("installs the baseline's effect kind/state statistics in the test template", async () => {
    const migrations = new URL("../../drizzle/migrations/", import.meta.url);
    const baseline = readdirSync(migrations).find((name) => name.endsWith("_baseline"));
    expect(
      readFileSync(new URL(`${baseline ?? ""}/migration.sql`, migrations), "utf8")
        .split("--> statement-breakpoint")
        .map((statement) => statement.trim()),
    ).toContain(TASK_EFFECT_KIND_STATE_STATISTICS_SQL);
    const rows = await seeder.query<{ kinds: string[]; columns: string }>(
      `SELECT stxkind::text[] AS kinds, (SELECT string_agg(attname, ',' ORDER BY attnum) FROM pg_attribute
         WHERE attrelid = stxrelid AND attnum = ANY(stxkeys)) AS columns
       FROM pg_statistic_ext WHERE stxname = 'task_effects_kind_state_stats' AND stxrelid = 'task_effects'::regclass`,
    );
    expect(rows).toEqual([{ kinds: ["m"], columns: "effect_kind,state" }]);
  });

  it("plans in a quarter of the exact read's memory and reads at most limit+1 rows per term", async () => {
    const h = await host();
    await seeder.query(
      `INSERT INTO agents(task_id,runtime_id,role_id,state,agent_config,worktree_path,branch_name,wire_name)
       SELECT $1,$2,$3,'unknown','{"type":"claude","model":"sonnet"}'::jsonb,'','','history-'||n
       FROM generate_series(1,50000)n`,
      [h.taskId, h.runtimeId, fixture.roleId],
    );
    const eventId = await loadBaselineLifecycleEvent(seeder, h.taskId);
    await seeder.query(
      `INSERT INTO task_effect_origins(task_id,origin_key,semantic_hash,effect_count)
       VALUES($1,'lifecycle:'||$2,repeat('a',64),51000) ON CONFLICT DO NOTHING`,
      [h.taskId, eventId],
    );
    await seeder.query(
      `INSERT INTO task_effects(id,origin_key,task_id,effect_kind,target,state,runtime_id,agent_id,execution_generation,origin_cycle,payload)
       SELECT $2||'-hist-'||n,'lifecycle:'||$1,$3,'runtime_spawn','hist-'||n,'succeeded',$2,'0',0,1,'{}'::jsonb
       FROM generate_series(1,50000)n`,
      [eventId, h.runtimeId, h.taskId],
    );
    await seeder.query(
      `INSERT INTO task_effects(id,origin_key,task_id,effect_kind,target,state,runtime_id,agent_id,execution_generation,spawn_incarnation_id,origin_cycle,payload,capacity_waiting_since,available_at)
       SELECT $2||'-wait-'||id,'lifecycle:'||$1,$3,'runtime_spawn',id::text,'pending',$2,id::text,execution_generation,turn_incarnation_id,1,'{}'::jsonb,now(),now()+interval '1 hour'
       FROM agents WHERE runtime_id=$2 ORDER BY id LIMIT 1000`,
      [eventId, h.runtimeId, h.taskId],
    );
    // Spawn requests infer their host from related rows, so a foreign backlog shares the index.
    const foreign = await host();
    const foreignEventId = await loadBaselineLifecycleEvent(seeder, foreign.taskId);
    await seeder.query(
      `INSERT INTO task_effect_origins(task_id,origin_key,semantic_hash,effect_count)
       VALUES($1,'lifecycle:'||$2,repeat('a',64),5000) ON CONFLICT DO NOTHING`,
      [foreign.taskId, foreignEventId],
    );
    await seeder.query(
      `INSERT INTO task_effects(id,origin_key,task_id,effect_kind,target,state,origin_cycle,payload)
       SELECT $2||'-request-'||n,'lifecycle:'||$1,$2,'agent_spawn_request',n||':0','pending',1,'{}'::jsonb
       FROM generate_series(1,5000)n`,
      [foreignEventId, foreign.taskId],
    );
    await seeder.query("VACUUM ANALYZE agents");
    await seeder.query("VACUUM ANALYZE task_effects");

    const boundSql = sql`SELECT ${runtimeReservationUpperBoundSql({ runtimeId: h.runtimeId, limit: LIMIT })} AS bound`;
    const exactSql = runtimeOccupancyQuery({
      runtimeId: h.runtimeId,
      dbNow: new Date(),
      capacity: LIMIT,
    });
    const planningKb = async (query: SQL) => {
      const explained = await seeder.db.execute<ExplainRow>(
        sql`EXPLAIN (MEMORY, FORMAT JSON) `.append(query),
      );
      const [plan] = explained.rows[0]?.["QUERY PLAN"] ?? [];
      const allocated = (plan as { Planning?: { "Memory Allocated"?: number } } | undefined)
        ?.Planning?.["Memory Allocated"];
      if (allocated === undefined) throw new Error("planning memory missing");
      return allocated;
    };
    expect(await planningKb(boundSql)).toBeLessThanOrEqual((await planningKb(exactSql)) / 4);

    const explained = await seeder.db.execute<ExplainRow>(
      sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) `.append(boundSql),
    );
    expect(JSON.stringify(explained.rows)).not.toContain('"JIT"');
    const root = planRoot(explained.rows);
    expectBoundedScans(root, ["agents", "task_effects"], 1100);
    expect(root["Shared Hit Blocks"] + root["Shared Read Blocks"]).toBeLessThan(12000);
    const terms = nodes(root).filter(
      (node) => node["Node Type"].includes("Scan") && (node.Alias ?? "").startsWith("bound_"),
    );
    expect(new Set(terms.map((node) => node.Alias))).toEqual(
      new Set(["bound_validation", "bound_recycle", "bound_start", "bound_request", "bound_fork"]),
    );
    for (const node of terms) {
      expect(node["Node Type"], JSON.stringify(node)).not.toBe("Seq Scan");
      expect(node["Actual Loops"], JSON.stringify(node)).toBe(1);
      expect(
        node["Actual Rows"] +
          (node["Rows Removed by Filter"] ?? 0) +
          (node["Rows Removed by Index Recheck"] ?? 0),
        JSON.stringify(node),
      ).toBeLessThanOrEqual(LIMIT + 1);
    }
    expect(await bound(h.runtimeId)).toBe(2 * (LIMIT + 1));
  }, 180_000);
});
