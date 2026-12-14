import { eq, sql, type SQLWrapper } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ulid } from "ulid";
import { agents, runtimes, taskStates } from "@/server/db/schema";
import { autoResumeCandidatesQuery } from "@/server/engine/lifecycle";
import {
  activeAgentsDisconnectedRetryOwnersQuery,
  activeAgentsForkCleanupOwnersQuery,
  activeAgentsInvalidatedOwnersQuery,
  activeAgentsLiveOwnersQuery,
  activeAgentsUnconfirmedProcessOwnersQuery,
} from "@/server/task-state/seams/runtime-reconciliation";
import { currentCoordinatorOwnerQuery } from "@/server/task-state/owners";
import {
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import {
  insertTaskWithBaselineState,
  seedProjectFixture,
  type ProjectFixture,
} from "../helpers/postgres-task-state";
import {
  expectBoundedScans,
  nodes,
  planRoot,
  type ExplainRow,
  type PlanNode,
} from "../helpers/postgres-plan";

const HISTORY_SIZE = 100_000;
const NOW = new Date("2026-08-17T12:00:00.000Z");

describePostgres("bounded reconnect and coordinator-owner plans", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;
  let fixture: ProjectFixture;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "reconnect-perf", schema: { kind: "app" } });
    seeder = await env.session("reconnect performance seeder");
    fixture = await seedProjectFixture(seeder);
  }, 180_000);

  afterAll(async () => {
    await env.destroy();
  });

  it("uses bounded indexes and preserves the complete SQL eligibility matrix", async () => {
    const runtimeId = `runtime-reconnect-${crypto.randomUUID()}`;
    await seeder.db.insert(runtimes).values({
      id: runtimeId,
      accountId: fixture.accountId,
      name: runtimeId,
      apiKeyHash: "7".repeat(64),
      status: "connected",
      availableAdapters: [],
    });

    const executeTaskId = await insertTaskWithBaselineState(seeder, fixture, { number: 1 });
    await seeder.db
      .update(taskStates)
      .set({ phase: "execute", phaseChangedAt: NOW })
      .where(eq(taskStates.taskId, executeTaskId));
    await seeder.query(
      `INSERT INTO agents
         (task_id, runtime_id, role_id, state, agent_config, worktree_path,
          branch_name, wire_name)
       SELECT $1, $2, $3, 'unknown',
              '{"type":"claude","model":"sonnet"}'::jsonb, '', '', 'history-' || n
         FROM generate_series(1, $4) AS n`,
      [executeTaskId, runtimeId, fixture.roleId, HISTORY_SIZE],
    );

    const insertAgent = async (
      taskId: string,
      wireName: string,
      values: Partial<typeof agents.$inferInsert> = {},
    ) => {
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
          sessionId: `session-${wireName}`,
          ...values,
        })
        .returning();
      if (!row) throw new Error(`failed to insert ${wireName}`);
      return row;
    };

    const eligible = await insertAgent(executeTaskId, "eligible");
    await insertAgent(executeTaskId, "intentional", {
      intentionalStopAt: NOW,
      stopReason: "user_stop",
    });
    await insertAgent(executeTaskId, "quota", {
      retryNotBefore: new Date("2026-08-18T00:00:00.000Z"),
    });
    const coordinator = await insertAgent(executeTaskId, "coordinator", { sessionId: null });
    const live = await insertAgent(executeTaskId, "live", {
      state: "working",
      sessionId: null,
    });
    const unconfirmed = await insertAgent(executeTaskId, "unconfirmed-process", {
      sessionId: null,
      pid: 4242,
    });
    const cleanup = await insertAgent(executeTaskId, "cleanup", {
      sessionId: null,
      forkCleanupAttemptId: crypto.randomUUID(),
    });
    const invalidated = await insertAgent(executeTaskId, "invalidated", {
      sessionId: null,
      errorType: "execution_repo_invalidated",
    });

    // A retry park whose head is a socket close is a snapshot owner; one whose
    // head is an exit is not.
    const withHead = async (agentId: number, eventType: string) => {
      const id = ulid();
      await seeder.query(
        `INSERT INTO events
           (id, task_id, agent_id, event_type, source, payload,
            lifecycle_subject_kind, lifecycle_task_id, lifecycle_agent_id)
         VALUES ($1, $2, $3, $4, 'runtime', jsonb_build_object('type', $4::text), 'agent', $2, $3)`,
        [id, executeTaskId, agentId, eventType],
      );
      await seeder.db
        .update(agents)
        .set({ lastLifecycleEventId: id })
        .where(eq(agents.id, agentId));
    };
    const disconnected = await insertAgent(executeTaskId, "disconnected-retry", {
      sessionId: null,
      retryNotBefore: NOW,
      retryReason: "quota_exceeded",
    });
    await withHead(disconnected.id, "AgentLifecycleDisconnected");
    const exited = await insertAgent(executeTaskId, "exited-retry", {
      sessionId: null,
      retryNotBefore: NOW,
      retryReason: "quota_exceeded",
    });
    await withHead(exited.id, "AgentLifecycleExited");

    const pausedTaskId = await insertTaskWithBaselineState(seeder, fixture, { number: 2 });
    await seeder.db
      .update(taskStates)
      .set({ phase: "execute", phaseChangedAt: NOW })
      .where(eq(taskStates.taskId, pausedTaskId));
    await insertAgent(pausedTaskId, "paused", {
      retryNotBefore: new Date("2026-08-18T00:00:00.000Z"),
    });

    const independentTaskId = await insertTaskWithBaselineState(seeder, fixture, { number: 3 });

    await seeder.db
      .update(taskStates)
      .set({ phase: "execute", phaseChangedAt: NOW })
      .where(eq(taskStates.taskId, independentTaskId));
    const independentEligible = await insertAgent(independentTaskId, "independent-execute");

    const goalTaskId = await insertTaskWithBaselineState(seeder, fixture, { number: 4 });

    await seeder.db
      .update(taskStates)
      .set({ phase: "execute", phaseChangedAt: NOW })
      .where(eq(taskStates.taskId, goalTaskId));
    const goalEligible = await insertAgent(goalTaskId, "goal-eligible");

    // A global live or retry partial index must not hide an unbounded runtime filter.
    const foreignRuntimeId = `foreign-${runtimeId}`;
    await seeder.db.insert(runtimes).values({
      id: foreignRuntimeId,
      accountId: fixture.accountId,
      name: foreignRuntimeId,
      apiKeyHash: "8".repeat(64),
      status: "connected",
    });
    const foreignTaskId = await insertTaskWithBaselineState(seeder, fixture, { number: 5 });
    await seeder.query(
      `INSERT INTO agents
         (task_id, runtime_id, role_id, state, agent_config, worktree_path,
          branch_name, wire_name, pid, retry_not_before)
       SELECT $1, $2, $3, CASE WHEN kind.name = 'live' THEN 'working' ELSE 'unknown' END,
              '{"type":"claude","model":"sonnet"}'::jsonb, '', '',
              'foreign-' || kind.name || '-' || n,
              CASE WHEN kind.name = 'unconfirmed' THEN 4242 END,
              CASE WHEN kind.name = 'retry' THEN '2099-01-01T00:00:00Z'::timestamptz END
         FROM generate_series(1, 256) AS n
         CROSS JOIN (VALUES ('live'), ('unconfirmed'), ('retry')) AS kind(name)`,
      [foreignTaskId, foreignRuntimeId, fixture.roleId],
    );

    await seeder.query("ANALYZE agents");
    const candidates = await autoResumeCandidatesQuery(seeder.db, {
      runtimeId,
      now: NOW,
      limit: 4,
    });
    expect(candidates.map((row) => row.agent.id)).toEqual([
      eligible.id,
      independentEligible.id,
      goalEligible.id,
    ]);

    const plans = await seeder.db.transaction(async (tx) => {
      const explain = async (query: SQLWrapper): Promise<PlanNode> => {
        const result = await tx.execute<ExplainRow>(
          sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) `.append(query.getSQL()),
        );
        return planRoot(result.rows);
      };
      return {
        resume: await explain(autoResumeCandidatesQuery(tx, { runtimeId, now: NOW, limit: 4 })),
        live: await explain(activeAgentsLiveOwnersQuery(tx, runtimeId)),
        unconfirmed: await explain(activeAgentsUnconfirmedProcessOwnersQuery(tx, runtimeId)),
        cleanup: await explain(activeAgentsForkCleanupOwnersQuery(tx, runtimeId)),
        invalidated: await explain(activeAgentsInvalidatedOwnersQuery(tx, runtimeId)),
        disconnectedRetry: await explain(activeAgentsDisconnectedRetryOwnersQuery(tx, runtimeId)),
        coordinator: await explain(currentCoordinatorOwnerQuery(tx, executeTaskId)),
      };
    });

    expect(JSON.stringify(plans.resume)).toContain("agents_runtime_auto_resume_idx");
    expect(JSON.stringify(plans.live)).toMatch(/agents_(?:runtime_live_capacity|task_live)_idx/);
    expect(JSON.stringify(plans.unconfirmed)).toContain("agents_runtime_unconfirmed_process_idx");
    expect(JSON.stringify(plans.cleanup)).toContain("agents_runtime_fork_cleanup_idx");
    expect(JSON.stringify(plans.invalidated)).toContain("agents_runtime_execution_invalidated_idx");
    // Foreign retry owners must not enter the walk through a global retry index.
    expect(JSON.stringify(plans.disconnectedRetry)).toContain("agents_runtime_retry_armed_idx");
    expect(nodes(plans.coordinator)).toContainEqual(
      expect.objectContaining({
        "Relation Name": "agents",
        "Index Name": expect.stringMatching(
          /^agents_(?:runtime_coordinator_idx|task_wire_name_unique)$/,
        ) as string,
        "Index Cond": expect.stringMatching(/\btask_id\s*=/) as string,
      }),
    );
    for (const plan of Object.values(plans)) {
      // Ten exceptional fixture agents share the runtime with 100k stopped rows.
      expectBoundedScans(plan, ["agents"], 10);
    }
    expect(candidates).toHaveLength(3);
    expect((await activeAgentsLiveOwnersQuery(seeder.db, runtimeId)).map((row) => row.id)).toEqual([
      live.id,
    ]);
    expect(
      (await activeAgentsUnconfirmedProcessOwnersQuery(seeder.db, runtimeId)).map((row) => row.id),
    ).toEqual([unconfirmed.id]);
    expect(
      (await activeAgentsForkCleanupOwnersQuery(seeder.db, runtimeId)).map((row) => row.id),
    ).toEqual([cleanup.id]);
    expect(
      (await activeAgentsInvalidatedOwnersQuery(seeder.db, runtimeId)).map((row) => row.id),
    ).toEqual([invalidated.id]);
    expect(
      (await activeAgentsDisconnectedRetryOwnersQuery(seeder.db, runtimeId)).map((row) => row.id),
    ).toEqual([disconnected.id]);
    expect((await currentCoordinatorOwnerQuery(seeder.db, executeTaskId))[0]?.id).toBe(
      coordinator.id,
    );
  }, 180_000);
});
