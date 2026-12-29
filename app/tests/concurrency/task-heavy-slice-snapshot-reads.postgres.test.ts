import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { ulid } from "ulid";
import { afterAll, beforeAll, expect, it } from "vitest";

import { appRelations, resultReviews, taskStates, validationRounds } from "@/server/db/schema";
import { loadWinningAcceptedResultWitnesses } from "@/server/engine/results/external-view";
import { acceptResultAttempt } from "@/server/engine/results/review";
import { commitResultSubmission } from "@/server/engine/results/submission";
import { taskEntityAgentReadRowsSql } from "@/server/task-state/entity-agent-read";
import { installExactCurrentPlanSnapshot } from "../helpers/current-plan-snapshot";
import { taskRouter } from "@/server/trpc/routers/task";
import { taskHeavySlicesRouter } from "@/server/trpc/routers/task-heavy-slices";
import { must } from "../helpers/assert";
import { scaffoldTask, updateTaskPolicy, type ScaffoldResult } from "../helpers/fixtures";
import {
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestDb,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { nodes, type PlanNode } from "../helpers/postgres-plan";
import { createTestRuntime } from "../helpers/runtime-fixtures";

function ctxFor(session: { db: PostgresTestDb }, fixture: ScaffoldResult) {
  return {
    db: session.db,
    session: {
      session: {
        id: `slice-session-${crypto.randomUUID()}`,
        userId: fixture.userId,
        expiresAt: new Date(Date.now() + 86_400_000),
        token: "test",
        createdAt: new Date(),
        updatedAt: new Date(),
        activeOrganizationId: fixture.accountId,
      },
      user: {
        id: fixture.userId,
        name: fixture.userId,
        email: `${fixture.userId}@example.com`,
        emailVerified: true,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    },
  };
}

/**
 * Heavy slices read one repeatable-read snapshot. A locking read of the task
 * row in that snapshot waits behind any task writer and, once the writer
 * commits, fails with 40001. The reader's `lock_timeout` turns a wait into an
 * immediate 55P03, so a slice that takes a row lock fails here instead of
 * hanging.
 */
describePostgres("task heavy slices read the task row without locking it", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "slice_snapshot", schema: { kind: "app" } });
    seeder = await env.session("slice-snapshot-seeder");
  }, 180_000);

  afterAll(async () => {
    await env.destroy();
  });

  async function seedTaskUnderPlanValidation(): Promise<ScaffoldResult> {
    const fixture = await scaffoldTask(seeder.db, {
      taskStatus: "planning",
      requirePlanApproval: true,
      withWorker: false,
      taskSlug: `s-${ulid()}`,
    });
    const planId = ulid();
    await installExactCurrentPlanSnapshot(seeder.db, {
      taskId: fixture.taskId,
      planId,
      content: "plan under validation",
      approvalStatus: "pending",
    });
    await seeder.db.insert(validationRounds).values({
      id: ulid(),
      projectId: fixture.projectId,
      taskId: fixture.taskId,
      targetKind: "plan",
      planId,
      status: "running",
    });
    return fixture;
  }

  for (const slice of ["agentSlice", "validationSlice"] as const) {
    it(`${slice} completes while another backend holds an uncommitted task update`, async () => {
      const fixture = await seedTaskUnderPlanValidation();
      const holder = await env.session(`${slice}-task-writer`);
      const reader = await env.session(`${slice}-reader`);
      await reader.query("SET lock_timeout = '1s'");
      await holder.query("BEGIN");
      await holder.query("UPDATE tasks SET updated_at = now() WHERE id = $1", [fixture.taskId]);
      try {
        const caller = taskHeavySlicesRouter.createCaller(ctxFor(reader, fixture));
        const input = { projectId: fixture.projectId, taskId: fixture.taskId };
        const response = await caller[slice](input);
        expect(response.viewVersion).toBeTypeOf("number");
      } finally {
        await holder.query("ROLLBACK");
        await Promise.all([holder.end(), reader.end()]);
      }
    });
  }
});

interface ExecutedPlan {
  "Query Text": string;
  Plan: PlanNode;
  JIT?: { Functions: number };
}

/**
 * One connection whose server reports the plan of every statement it ran, with
 * the buffers that run touched. Costs are read from the product's own
 * statements, so a rewritten query cannot leave a check measuring a copy.
 */
async function recordExecutedPlans(env: PostgresTestEnv) {
  const pool = env.pool(1);
  const executed: ExecutedPlan[] = [];
  const client = await pool.connect();
  client.on("notice", ({ message }) => {
    const json = message?.split(/plan:\n/)[1];
    if (json) executed.push(JSON.parse(json) as ExecutedPlan);
  });
  await client.query(`LOAD 'auto_explain'; SET auto_explain.log_level = notice;
    SET auto_explain.log_analyze = on; SET auto_explain.log_buffers = on;
    SET auto_explain.log_format = json; SET auto_explain.log_min_duration = 0`);
  client.release();
  return {
    db: drizzle({ client: pool, relations: appRelations }),
    query: (text: string) => pool.query(text),
    async during<T>(work: () => Promise<T>) {
      // The first run also fills the connection's catalog and function caches,
      // and those reads are charged to its statements.
      await work();
      executed.length = 0;
      const value = await work();
      const plans = [...executed];
      const all = (pattern: RegExp) => plans.filter((plan) => pattern.test(plan["Query Text"]));
      return {
        value,
        plans,
        all,
        /** The only executed statement matching `pattern`; a check without its query proves nothing. */
        only(pattern: RegExp) {
          const matching = all(pattern);
          expect(matching, String(pattern)).toHaveLength(1);
          return must(matching[0], "executed plan");
        },
      };
    },
  };
}

const buffers = ({ Plan: root }: Pick<ExecutedPlan, "Plan">) =>
  root["Shared Hit Blocks"] + root["Shared Read Blocks"];

describePostgres("large task and list reads cost what they return", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;
  let recorder: Awaited<ReturnType<typeof recordExecutedPlans>>;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "slice_cost", schema: { kind: "app" } });
    seeder = await env.session("slice-cost-seeder");
    // Bulk rows stand in for history no foreign key target is needed for.
    await seeder.query("SET session_replication_role = replica");
    await seeder.query("CREATE SEQUENCE seed_event_id");
    recorder = await recordExecutedPlans(env);
  }, 180_000);

  afterAll(async () => {
    await env.destroy();
  });

  /** Event ids and times rise together across calls, like the journal's own. */
  async function seedEvents(input: {
    taskId: string;
    agentId?: number;
    type: string;
    source?: "agent" | "runtime" | "system" | "user";
    payload?: Record<string, string | number | null | Record<string, string | number>>;
    count?: number;
    from?: string;
    /** Extend the agent's lifecycle chain, as the lifecycle writer does. */
    lifecycle?: boolean;
  }) {
    await seeder.query(
      `INSERT INTO events (id, task_id, agent_id, event_type, source, payload, created_at,
         lifecycle_subject_kind, lifecycle_task_id, lifecycle_agent_id, previous_lifecycle_event_id)
       SELECT id, $1, $2::integer, $3, $4, $5::jsonb, $7::timestamptz + n * interval '1 second',
         CASE WHEN $8 THEN 'agent' END, CASE WHEN $8 THEN $1 END, CASE WHEN $8 THEN $2::integer END,
         CASE WHEN $8 THEN coalesce(lag(id) OVER (ORDER BY n),
           (SELECT max(id) FROM events WHERE lifecycle_agent_id = $2::integer)) END
       FROM (SELECT n, '01' || lpad(n::text, 24, '0') AS id
         FROM (SELECT nextval('seed_event_id') n FROM generate_series(1, $6::integer)) seq) ids`,
      [
        input.taskId,
        input.agentId ?? null,
        input.type,
        input.source ?? "runtime",
        JSON.stringify({ type: input.type, ...input.payload }),
        input.count ?? 1,
        input.from ?? "2026-01-01Z",
        input.lifecycle ?? false,
      ],
    );
  }

  const settle = () => seeder.query("VACUUM ANALYZE");

  /** A goal whose agents are running, waiting behind a succeeded wake, or stopped. */
  async function seedGoal(counts: { running: number; waking: number; stopped: number }) {
    const fixture = await scaffoldTask(seeder.db, {
      withWorker: false,
      taskSlug: "goal",
      coordinatorState: "idle",
    });
    const { runtimeId } = await createTestRuntime(seeder.db, { accountId: fixture.accountId });
    const { taskId } = fixture;
    await seeder.query("UPDATE tasks SET kind = 'goal' WHERE id = $1", [taskId]);
    await seeder.query(
      "UPDATE task_states SET phase = 'assess', assess_mode = 'deliverable' WHERE task_id = $1",
      [taskId],
    );
    const rows = await seeder.query<{ id: number; wire_name: string }>(
      `INSERT INTO agents (task_id, role_id, runtime_id, state, pid, agent_config, worktree_path,
         branch_name, wire_name, execution_generation, turn_incarnation_id,
         runtime_spawn_terminal_incarnation_id, stopped_at, stop_reason, intentional_stop_at, token_usage)
       SELECT $1, $2, $3, CASE kind WHEN 'running' THEN 'working' WHEN 'waking' THEN 'idle' ELSE 'unknown' END,
         CASE kind WHEN 'running' THEN 1000 + n END, '{"type":"claude","model":"opus"}', '/w', 'b',
         kind || '-' || n, 1, 'incarnation-' || kind || n,
         CASE kind WHEN 'stopped' THEN 'incarnation-' || kind || n END,
         CASE kind WHEN 'stopped' THEN now() END, CASE kind WHEN 'stopped' THEN 'idle_ttl' END,
         CASE kind WHEN 'stopped' THEN now() END,
         '{"main":{"inputTokens":10,"outputTokens":20,"cacheReadInputTokens":30,"cacheCreationInputTokens":40}}'
       FROM (VALUES ('running', $4::integer), ('waking', $5::integer), ('stopped', $6::integer)) k(kind, size),
         LATERAL generate_series(1, size) n
       ORDER BY kind, n RETURNING id, wire_name`,
      [taskId, fixture.coordinatorRoleId, runtimeId, counts.running, counts.waking, counts.stopped],
    );
    await seeder.query(
      `INSERT INTO task_effects (id, task_id, effect_kind, target, state, runtime_id, agent_id,
         execution_generation, spawn_incarnation_id, origin_cycle, created_at)
       SELECT 'wake-' || id, task_id, 'runtime_wake', id::text, 'succeeded', runtime_id, id::text,
         execution_generation, turn_incarnation_id, 1, timestamptz '2026-01-01'
       FROM agents WHERE task_id = $1 AND wire_name LIKE 'waking-%'`,
      [taskId],
    );
    await seeder.query(
      `INSERT INTO pending_agent_inputs (id, task_id, target_agent_id, payload, kind)
       SELECT 'input-' || id, task_id, id, 'queued', 'assignment'
       FROM agents WHERE task_id = $1 AND wire_name LIKE 'waking-%'`,
      [taskId],
    );
    const agent = (name: string) =>
      must(
        rows.find((row) => row.wire_name === name),
        name,
      ).id;
    return { fixture, taskId, agent, agentCount: rows.length + 1 };
  }

  const slices = (fixture: ScaffoldResult) => {
    const caller = taskHeavySlicesRouter.createCaller(ctxFor(recorder, fixture));
    const input = { projectId: fixture.projectId, taskId: fixture.taskId };
    return {
      agents: () => recorder.during(() => caller.agentSlice(input)),
      result: () => recorder.during(() => caller.resultSlice(input)),
      uncover: () => recorder.during(() => caller.uncoverSlice(input)),
      children: () => recorder.during(() => caller.childrenSlice(input)),
    };
  };

  it("projects a goal's agents within a per-agent budget whatever its history", async () => {
    const goal = await seedGoal({ running: 20, waking: 20, stopped: 80 });
    const read = async () => {
      await settle();
      const run = await slices(goal.fixture).agents();
      const byName = Map.groupBy(run.value.agents, ({ wireName }) => wireName.split("-")[0]);
      expect(byName.get("running")?.map((a) => a.hasProcess)).toEqual(Array(20).fill(true));
      expect(byName.get("waking")?.map((a) => a.hasStartOwner)).toEqual(Array(20).fill(true));
      expect(byName.get("stopped")?.map((a) => a.hasStartOwner)).toEqual(Array(80).fill(false));
      const projection = run.only(/auto_resume_on_quota/);
      const absence = nodes(projection.Plan).filter(({ Alias }) => Alias === "ev");
      expect(absence.length).toBeGreaterThan(0);
      for (const check of absence) {
        const scans = nodes(check).filter((node) => node["Index Name"] !== undefined);
        expect(scans.map((node) => node["Index Name"])).toEqual([
          "events_agent_process_absence_idx",
        ]);
        expect(scans[0]?.["Index Cond"]).toMatch(/lifecycle_agent_id.*created_at/);
        expect(check["Rows Removed by Filter"] ?? 0).toBe(0);
      }
      return buffers(projection);
    };
    const history = (name: string, count: number) =>
      seedEvents({ ...goal, agentId: goal.agent(name), type: "AgentStateChanged", count });
    await history("running-1", 4_000);
    const before = await read();
    await history("waking-1", 8_000);
    const afterEvents = await read();
    // Neither can end a wake's ownership: a state change is no process evidence,
    // and an exit before the wake belongs to an earlier process.
    for (let n = 1; n <= 20; n += 1) {
      const fact = { ...goal, agentId: goal.agent(`waking-${String(n)}`), lifecycle: true };
      const exited = {
        type: "AgentLifecycleExited",
        payload: { spawnIncarnationId: "ended", executionGeneration: 0 },
        from: "2025-01-01Z",
      };
      await seedEvents({ ...fact, ...exited, count: 250 });
      await seedEvents({ ...fact, type: "AgentLifecycleStateChanged", count: 250 });
    }
    const afterLifecycle = await read();
    // Many other tasks make this task and its agents look rare, so indexes
    // without the check's event types and time look as cheap as its own.
    await seeder.query(
      `INSERT INTO events (id, task_id, event_type, source, payload, created_at)
       SELECT '01' || lpad(nextval('seed_event_id')::text, 24, '0'), 'other-' || n / 200,
         'AgentMessage', 'agent', '{}', timestamptz '2025-12-15Z' + n * interval '40 seconds'
       FROM generate_series(1, 100000) n`,
    );
    const afterOthers = await read();
    await seeder.query(
      `INSERT INTO task_effects (id, task_id, effect_kind, target, state, runtime_id, agent_id,
         execution_generation, spawn_incarnation_id, origin_cycle)
       SELECT 'old-' || a.id || '-' || n, a.task_id, 'runtime_wake', a.id::text, 'succeeded', a.runtime_id,
         a.id::text, 0, 'ended', 1 FROM agents a, generate_series(1, 20) n
       WHERE a.task_id = $1 AND a.runtime_id IS NOT NULL`,
      [goal.taskId],
    );
    const afterWakes = await read();
    expect(afterEvents - before).toBeLessThanOrEqual(goal.agentCount);
    expect(afterLifecycle - before).toBeLessThanOrEqual(goal.agentCount);
    expect(afterOthers - before).toBeLessThanOrEqual(goal.agentCount);
    expect(
      Math.max(before, afterEvents, afterLifecycle, afterOthers, afterWakes) / goal.agentCount,
    ).toBeLessThan(25);
  }, 60_000);

  it("sums message usage only for agents without a cumulative total", async () => {
    const goal = await seedGoal({ running: 3, waking: 0, stopped: 20 });
    const usage = {
      inputTokens: 5,
      outputTokens: 6,
      cacheReadInputTokens: 7,
      cacheCreationInputTokens: 8,
    };
    const messages = (agentId: number, type: string, count: number) =>
      seedEvents({ ...goal, agentId, type, source: "agent", payload: { usage }, count });
    await messages(goal.agent("running-1"), "AgentMessage", 3);
    await messages(goal.agent("running-1"), "SubagentMessage", 1);
    await messages(goal.agent("running-2"), "AgentMessage", 2);
    await messages(goal.agent("running-3"), "AgentMessage", 4_000);
    await seeder.query(
      `UPDATE agents SET token_usage = '{"main":{"inputTokens":1,"outputTokens":2,"cacheReadInputTokens":3,"cacheCreationInputTokens":4}}'
       WHERE task_id = $1 AND wire_name = 'coordinator'`,
      [goal.taskId],
    );
    await settle();
    const messageSum = /'usage'->>'cacheReadInputTokens'/;
    const cumulative = await slices(goal.fixture).agents();
    expect(cumulative.value.tokenUsage).toHaveLength(goal.agentCount);
    expect(cumulative.all(messageSum)).toEqual([]);

    // One agent predates cumulative totals; another has only a subagent total.
    const subagent = { ...usage, runs: 2 };
    await seeder.query("UPDATE agents SET token_usage = NULL WHERE id = $1", [
      goal.agent("running-1"),
    ]);
    await seeder.query("UPDATE agents SET token_usage = $2::jsonb WHERE id = $1", [
      goal.agent("running-2"),
      JSON.stringify({ subagent }),
    ]);
    const read = async () => {
      await settle();
      const run = await slices(goal.fixture).agents();
      const byAgent = new Map(run.value.tokenUsage.map((row) => [row.agentId, row]));
      expect(byAgent.size).toBe(goal.agentCount);
      expect(byAgent.get(goal.agent("running-1"))).toMatchObject({
        inputTokens: 20,
        outputTokens: 24,
        cacheReadTokens: 28,
        cacheWriteTokens: 32,
      });
      expect(byAgent.get(goal.agent("running-2"))).toMatchObject({
        inputTokens: 10,
        outputTokens: 12,
      });
      expect(byAgent.get(goal.agent("running-3"))).toMatchObject({
        inputTokens: 10,
        outputTokens: 20,
      });
      expect(run.value.subagentUsage).toEqual([
        expect.objectContaining({ agentId: goal.agent("running-2"), inputTokens: 5, runs: 2 }),
      ]);
      return buffers(run.only(messageSum));
    };
    const before = await read();
    await messages(goal.agent("running-3"), "AgentMessage", 4_000);
    await seedEvents({
      ...goal,
      agentId: goal.agent("running-1"),
      type: "McpToolCall",
      source: "agent",
      count: 4_000,
    });
    expect(Math.max(before, await read())).toBeLessThan(10);
  }, 60_000);

  it("reads each agent's newest context without its frame history", async () => {
    const goal = await seedGoal({ running: 4, waking: 0, stopped: 40 });
    const frames = (name: string, payload: Record<string, number>, count: number) =>
      seedEvents({ ...goal, agentId: goal.agent(name), type: "ContextLength", payload, count });
    await frames("running-1", { tokensUsed: 900, tokensMax: 1_000, compactions: 9 }, 2_000);
    await frames("running-2", { tokensUsed: 800, tokensMax: 1_000, compactions: 8 }, 2_000);
    await seedEvents({ ...goal, type: "ConversationReset", source: "user" });
    await frames("running-2", { tokensUsed: 10, tokensMax: 1_000, compactions: 1 }, 1);
    await frames("running-2", { tokensUsed: 20, tokensMax: 2_000, compactions: 2 }, 1);
    // Windowless frames carry the count; the tokens stay with the last sized frame.
    await frames("running-2", { tokensUsed: 0, tokensMax: 0, compactions: 3 }, 2);
    await frames("running-3", { tokensUsed: 0, tokensMax: 0, compactions: 4 }, 1);
    const expected = [
      { agentId: goal.agent("running-2"), tokensUsed: 20, tokensMax: 2_000, compactions: 3 },
      { agentId: goal.agent("running-3"), tokensUsed: 0, tokensMax: 0, compactions: 4 },
    ];
    const read = async () => {
      await settle();
      const detail = await slices(goal.fixture).agents();
      expect(detail.value.contextLength).toEqual(expected);
      const composed = await recorder.during(() =>
        recorder.db
          .select({ read: taskEntityAgentReadRowsSql(goal.taskId) })
          .from(sql`(SELECT 1) AS composed_read`),
      );
      expect(composed.value[0]?.read.contexts).toEqual(expected);
      return {
        detail: buffers(detail.only(/current_contexts/)),
        composed: buffers(composed.only(/composed_read/)),
      };
    };
    const before = await read();
    await seedEvents({
      ...goal,
      agentId: goal.agent("running-2"),
      type: "AgentStateChanged",
      count: 8_000,
    });
    const after = await read();
    expect(Math.max(before.detail, after.detail) / goal.agentCount).toBeLessThan(5);
    expect(Math.max(before.composed, after.composed) / goal.agentCount).toBeLessThan(15);
  }, 60_000);

  it("finds validation facts and retractions without scanning the journal", async () => {
    const fixture = await scaffoldTask(seeder.db, {
      withWorker: false,
      taskSlug: "facts",
    });
    await updateTaskPolicy(seeder.db, fixture.taskId, {
      deliveryCode: "not_required",
      resultRequirement: "required",
    });
    const { resultId, attemptId } = await commitResultSubmission(seeder.db, {
      taskId: fixture.taskId,
      projectId: fixture.projectId,
      coordinatorAgentId: fixture.coordinator.id,
      executionGeneration: 0,
      expectedCycle: 1,
      request: { commandId: ulid(), summary: "Open attempt", include: [] },
      repository: null,
    });
    await seeder.query(
      `INSERT INTO events (id, task_id, event_type, source, payload) VALUES ($1, $2, 'ValidationUnavailable', 'system', $3::jsonb)`,
      [
        ulid(),
        fixture.taskId,
        JSON.stringify({
          type: "ValidationUnavailable",
          cycle: 1,
          roundId: null,
          owner: { kind: "result", resultId, attemptId },
          reason: "No validator is available",
        }),
      ],
    );
    const post = { op: "post", outcome: "published", board: "generic" };
    for (const ref of ["/generic/topic/kept", "/generic/topic/dropped"])
      await seedEvents({
        ...fixture,
        agentId: fixture.coordinator.id,
        type: "McpToolCall",
        source: "agent",
        payload: { uncover: { ...post, ref } },
      });
    await seedEvents({
      ...fixture,
      type: "UncoverRetracted",
      source: "user",
      payload: { ref: "/generic/topic/dropped" },
    });
    const read = async () => {
      await settle();
      const result = await slices(fixture).result();
      expect(result.value.currentResult?.attempts).toEqual([
        expect.objectContaining({
          id: attemptId,
          validation: expect.objectContaining({ reason: "No validator is available" }) as object,
        }),
      ]);
      const uncover = await slices(fixture).uncover();
      const activity = Object.values(uncover.value).flat() as { ref?: string; state?: string }[];
      expect(activity.filter((row) => row.ref).map((row) => [row.ref, row.state])).toEqual([
        ["/generic/topic/dropped", "archived"],
        ["/generic/topic/kept", "published"],
      ]);
      const eventReads = uncover.all(/from "events"/);
      expect(eventReads).toHaveLength(2);
      return {
        facts: buffers(result.only(/from "events".*order by "events"\."created_at" desc/)),
        uncover: eventReads.map(buffers),
      };
    };
    const before = await read();
    await seedEvents({
      ...fixture,
      agentId: fixture.coordinator.id,
      type: "McpToolCall",
      source: "agent",
      count: 8_000,
    });
    const after = await read();
    expect(Math.max(before.facts, after.facts, ...before.uncover, ...after.uncover)).toBeLessThan(
      10,
    );
  }, 60_000);

  /** A task closed by accepting its only Result. */
  async function seedClosedByResult(slug: string) {
    const fixture = await scaffoldTask(seeder.db, { withWorker: false, taskSlug: slug });
    const { taskId, projectId } = fixture;
    await updateTaskPolicy(seeder.db, taskId, {
      deliveryCode: "not_required",
      resultRequirement: "required",
    });
    const { resultId, attemptId } = await commitResultSubmission(seeder.db, {
      taskId,
      projectId,
      coordinatorAgentId: fixture.coordinator.id,
      executionGeneration: 0,
      expectedCycle: 1,
      request: { commandId: ulid(), summary: "Accepted", include: [] },
      repository: null,
    });
    const [assessed] = await seeder.db
      .select()
      .from(taskStates)
      .where(eq(taskStates.taskId, taskId));
    await acceptResultAttempt(seeder.db, {
      taskId,
      resultId,
      attemptId,
      actor: { kind: "user", id: fixture.userId },
      decision: "accept",
      commandId: ulid(),
      expectedRevision: must(assessed, "assessed state").lifecycleVersion,
      expectedCycle: 1,
    });
    const [review] = await seeder.db
      .select({ id: resultReviews.id })
      .from(resultReviews)
      .where(eq(resultReviews.attemptId, attemptId));
    const reviewId = must(review, "review").id;
    const [close] = await seeder.query<{ id: string }>(
      "SELECT id FROM events WHERE lifecycle_task_id = $1 AND event_type = 'TaskCompleted'",
      [taskId],
    );
    const closeEventId = must(close, "close event").id;
    return {
      fixture,
      taskId,
      closeEventId,
      witness: { taskId, resultId, attemptId, reviewId },
      /** Make the close name its Result, as an accept-and-close does. */
      nameResult: () =>
        seeder.query(
          "UPDATE events SET payload = payload || jsonb_build_object('closingResult', $2::jsonb) WHERE id = $1",
          [closeEventId, JSON.stringify({ cycle: 1, resultId, attemptId, reviewId })],
        ),
    };
  }

  const reopen = (session: PostgresSession, taskId: string) =>
    session.query(
      `UPDATE task_states SET phase = 'execute', outcome = NULL, closure_cause = NULL, finished_at = NULL
       WHERE task_id = $1`,
      [taskId],
    );
  const closingFacts = /closingResult/;
  const closingProbe = (plan: ExecutedPlan) =>
    must(
      nodes(plan.Plan).find((node) => node["Relation Name"] === "events"),
      "closing fact probe",
    );

  it("reads closing facts only for closed-success tasks", async () => {
    const goal = await seedGoal({ running: 1, waking: 0, stopped: 1 });
    await seedEvents({ ...goal, type: "SystemInput", count: 2_000 });
    const closed = await seedClosedByResult("closed");
    await closed.nameResult();
    await settle();

    const active = await slices(goal.fixture).result();
    expect(active.value.winningAcceptedResult).toBeNull();
    expect(closingProbe(active.only(closingFacts))["Actual Loops"]).toBe(0);
    expect(active.all(/"result_reviews"/)).toEqual([]);

    const named = await slices(closed.fixture).result();
    expect(named.value.winningAcceptedResult?.id).toBe(closed.witness.resultId);
    expect(closingProbe(named.only(closingFacts))["Actual Loops"]).toBe(1);

    await reopen(seeder, closed.taskId);
    const reopened = await slices(closed.fixture).result();
    expect(reopened.value.winningAcceptedResult).toBeNull();
    expect(closingProbe(reopened.only(closingFacts))["Actual Loops"]).toBe(0);
  }, 60_000);

  it("keys the closing lookup by eligible task in a mixed batch", async () => {
    const closed = await seedClosedByResult("eligible");
    await closed.nameResult();
    const ineligible = async (label: string, count: number) => {
      await seeder.query(
        `INSERT INTO tasks (id, slug, project_id, number, workflow_id, title, content, execution_policy, created_by)
         SELECT $2 || n, $2 || n, project_id, nextval('seed_event_id') + 100, workflow_id, title, content, execution_policy, created_by
         FROM tasks, generate_series(1, $3::integer) n WHERE id = $1`,
        [closed.taskId, label, count],
      );
      await seeder.query(
        `INSERT INTO task_states (task_id, phase, plan_gate, assess_mode, cycle, lifecycle_version, phase_changed_at,
           last_lifecycle_event_id, last_lifecycle_subject_kind)
         SELECT $1 || n, 'execute', 'none', 'none', 2, 1, now(), 'seeded', 'task' FROM generate_series(1, $2::integer) n`,
        [label, count],
      );
      await seeder.query(
        `INSERT INTO events (id, task_id, event_type, source, payload, lifecycle_subject_kind, lifecycle_task_id)
         SELECT '01' || lpad(nextval('seed_event_id')::text, 24, '0'), $2 || n, 'TaskCompleted', 'system',
           payload, 'task', $2 || n FROM events, generate_series(1, $3::integer) n WHERE id = $1`,
        [closed.closeEventId, label, count],
      );
      await settle();
      return Array.from({ length: count }, (_, n) => `${label}${String(n + 1)}`);
    };
    const read = async (others: string[]) => {
      const run = await recorder.during(() =>
        loadWinningAcceptedResultWitnesses(recorder.db, [...others, closed.taskId]),
      );
      expect([...run.value.keys()]).toEqual([closed.taskId]);
      expect(run.value.get(closed.taskId)).toMatchObject(closed.witness);
      const probe = closingProbe(run.only(closingFacts));
      expect(probe["Index Cond"]).toMatch(/lifecycle_task_id = \S*task_id/);
      expect(probe["Actual Loops"]).toBe(1);
      return probe["Shared Hit Blocks"] + probe["Shared Read Blocks"];
    };
    const few = await ineligible("few-", 200);
    const before = await read(few);
    const after = await read([...few, ...(await ineligible("many-", 2_000))]);
    expect(after).toBeLessThanOrEqual(before + 1);

    // Two facts that both match the projected close leave no single authority.
    await seeder.query(
      `INSERT INTO events (id, task_id, event_type, source, payload, created_at, lifecycle_subject_kind,
         lifecycle_task_id, previous_lifecycle_event_id)
       SELECT $2, task_id, event_type, source, payload, created_at, 'task', task_id, id FROM events WHERE id = $1`,
      [closed.closeEventId, ulid()],
    );
    await expect(
      loadWinningAcceptedResultWitnesses(recorder.db, [...few, closed.taskId]),
    ).rejects.toThrow(/ambiguous winning Result authority/);
  }, 60_000);

  it("finds no winner when the task reopens between the two closing reads", async () => {
    const closed = await seedClosedByResult("reopened");
    const reader = await env.session("closing-reader");
    const load = () => loadWinningAcceptedResultWitnesses(reader.db, [closed.taskId]);
    expect((await load()).get(closed.taskId)).toMatchObject(closed.witness);

    // Only the second read uses the Results table, so this lock holds it there.
    const holder = await env.session("closing-reopener");
    await holder.query("BEGIN");
    await holder.query("LOCK TABLE task_results IN ACCESS EXCLUSIVE MODE");
    const racing = load();
    await env.waitUntilBlocked(reader, { operation: racing });
    await reopen(holder, closed.taskId);
    await holder.query("COMMIT");
    expect(await racing).toEqual(new Map());
    await Promise.all([holder.end(), reader.end()]);
  }, 60_000);

  it("lists cards without JIT, at a fixed cost per archived task and idle agent", async () => {
    const goal = await seedGoal({ running: 1, waking: 0, stopped: 1 });
    const { fixture } = goal;
    /** Clones of the goal's row: open children, or closed tasks an open one may point at. */
    const population = async (
      label: string,
      count: number,
      kind: "open" | "related" | "archived",
    ) => {
      await seeder.query(
        `INSERT INTO tasks (id, slug, project_id, number, workflow_id, title, content, execution_policy,
           created_by, goal_task_id, card_change_seq)
         SELECT $2 || n, $2 || n, project_id, nextval('seed_event_id') + 100, workflow_id, title, content,
           execution_policy, created_by, CASE WHEN $4 = 'open' THEN id END, 1
         FROM tasks, generate_series(1, $3::integer) n WHERE id = $1`,
        [fixture.taskId, label, count, kind],
      );
      await seeder.query(
        `INSERT INTO task_states (task_id, phase, plan_gate, assess_mode, cycle, lifecycle_version, phase_changed_at,
           last_lifecycle_event_id, last_lifecycle_subject_kind, outcome, closure_cause, finished_at)
         SELECT $1 || n, CASE WHEN $3 = 'open' THEN 'execute' ELSE 'closed' END, 'none', 'none', 1, 1, now(), 'seeded',
           'task', CASE WHEN $3 <> 'open' THEN 'success' END, CASE WHEN $3 <> 'open' THEN 'user' END,
           CASE WHEN $3 <> 'open' THEN now() - n * interval '1 minute' END
         FROM generate_series(1, $2::integer) n`,
        [label, count, kind],
      );
    };
    const agents = (label: string, tasks: number, each: number, name: string) =>
      seeder.query(
        `INSERT INTO agents (task_id, role_id, state, agent_config, worktree_path, branch_name, wire_name, stopped_at)
         SELECT $1 || n, $4, 'unknown', '{"type":"claude","model":"opus"}', '/w', 'b', $5 || a, now()
         FROM generate_series(1, $2::integer) n, generate_series(1, $3::integer) a`,
        [label, tasks, each, fixture.coordinatorRoleId, name],
      );
    await population("open-", 100, "open");
    await population("related-", 50, "related");
    await population("archived-", 100, "archived");
    await agents("open-", 100, 2, "first-");
    await seeder.query(
      "UPDATE tasks SET related_task_id = replace(id, 'open-', 'related-') WHERE id LIKE 'open-%' AND substr(id, 6)::integer <= 50",
    );
    await settle();

    const list = taskRouter.createCaller(ctxFor(recorder, fixture));
    const input = { projectId: fixture.projectId };
    const cardSelect = /unc_agent_execution_status/;
    const reads = {
      list: () => list.list(input),
      archived: () => list.list({ ...input, includeArchived: true }),
      done: () => list.listDone(input),
      donePane: () => list.listDone({ ...input, tasksPaneOnly: true }),
      children: async () =>
        (
          await taskHeavySlicesRouter.createCaller(ctxFor(recorder, fixture)).childrenSlice({
            ...input,
            taskId: fixture.taskId,
          })
        ).taskEntities,
    };
    await recorder.query("SET jit_above_cost = 0");
    const control = await recorder.during(() => recorder.query("SELECT count(*) FROM tasks"));
    expect(control.plans[0]?.JIT?.Functions).toBeGreaterThan(0);
    const cost = async (read: keyof typeof reads, rows: number) => {
      const run = await recorder.during<readonly object[]>(reads[read]);
      expect(run.value, read).toHaveLength(rows);
      const plan = run.only(cardSelect);
      expect(plan.JIT, read).toBeUndefined();
      return buffers(plan);
    };
    const first = {
      list: await cost("list", 151),
      archived: await cost("archived", 251),
      done: await cost("done", 150),
      donePane: await cost("donePane", 150),
      children: await cost("children", 100),
    };
    await population("more-archived-", 400, "archived");
    await settle();
    const moreArchived = {
      list: await cost("list", 151),
      archived: await cost("archived", 651),
      done: await cost("done", 550),
      donePane: await cost("donePane", 550),
    };
    await agents("open-", 100, 6, "second-");
    await settle();
    const moreAgents = { list: await cost("list", 151), children: await cost("children", 100) };
    await recorder.query("RESET jit_above_cost");

    // Hidden archived tasks cost `list` one visibility probe each; shown ones cost their card.
    for (const read of ["list", "archived", "done", "donePane"] as const)
      expect((moreArchived[read] - first[read]) / 400, read).toBeLessThan(6);
    // Six more agents on each open task, none of them waiting for a slot.
    expect((moreAgents.list - moreArchived.list) / 600).toBeLessThan(3);
    expect((moreAgents.children - first.children) / 600).toBeLessThan(3);
  }, 60_000);
});
