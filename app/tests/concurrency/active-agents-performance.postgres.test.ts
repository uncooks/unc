import * as connection from "@/server/runtime/connection";
import { currentRuntimeConnectionMock } from "../helpers/runtime-connection-mocks";
import { seedRuntimeAuthorityGates } from "../helpers/runtime-fixtures";
import { beforeEach, afterAll, beforeAll, expect, it, vi } from "vitest";
import { setTestDb } from "@/server/db/client";
import { MAX_RUNTIME_AGENTS } from "@/lib/runtime-limits";
import { runtimes } from "@/server/db/schema";
import { sessionAuthority } from "@/server/runtime/session-authority";
import {
  RuntimeCapacityExhaustedError,
  transitionAgentToLive,
} from "@/server/task-state/runtime-capacity";
import {
  ActiveAgentsTaskGroupLimitError,
  reconcileActiveAgents,
} from "@/server/task-state/seams/runtime-reconciliation";
import {
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import {
  insertTaskWithBaselineState,
  seedProjectFixture,
  seedWorkingAgentsWithLifecycle,
  type ProjectFixture,
} from "../helpers/postgres-task-state";

vi.mock("@/server/runtime/connection", { spy: true });

// Every assertion here scales with N per task group, not with N overall. The
// first reconcile costs about 30 sequential statements per agent, so 2,000
// agents across 100 groups keeps the fan-out and cap coverage under a minute.
const AGENT_COUNT = 2_000;
const TASK_GROUP_COUNT = 100;

beforeEach(() => {
  const configured = currentRuntimeConnectionMock(connection, {
    runtimeHasCapability: vi.fn(() => true),
  });
  vi.mocked(connection.authorityForRuntime).mockImplementation(configured.authorityForRuntime);
  vi.mocked(connection.isRuntimeConnected).mockImplementation(configured.isRuntimeConnected);
  vi.mocked(connection.runtimeHasCapability).mockImplementation(configured.runtimeHasCapability);
});

describePostgres("ActiveAgents bounded task-local persistence", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;
  let fixture: ProjectFixture;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "active_agents_perf", schema: { kind: "app" } });
    seeder = await env.session("active agents performance seeder");
    setTestDb(seeder.db);
    fixture = await seedProjectFixture(seeder);
  }, 180_000);

  afterAll(async () => {
    setTestDb(null);
    await env.destroy();
  });

  async function addTaskWithWorkingAgents(
    taskNumber: number,
    runtimeId: string,
    count: number,
  ): Promise<string> {
    const taskId = await insertTaskWithBaselineState(seeder, fixture, { number: taskNumber });
    await seedWorkingAgentsWithLifecycle(seeder, {
      taskId,
      runtimeId,
      roleId: fixture.roleId,
      count,
      pidBase: taskNumber * 100_000,
      namePrefix: `perf-${String(taskNumber)}`,
    });
    return taskId;
  }

  it("stores O(N) task-local snapshot agents and rejects fan-out beyond the transaction cap", async () => {
    const runtimeId = `runtime-active-agents-${crypto.randomUUID()}`;
    const connectionId = crypto.randomUUID();
    const streamEpoch = crypto.randomUUID();
    await seeder.db.insert(runtimes).values({
      id: runtimeId,
      accountId: fixture.accountId,
      name: runtimeId,
      apiKeyHash: "8".repeat(64),
      status: "connected",
      maxAgents: 1,
      availableAdapters: [],
      activeConnectionId: connectionId,
      activeConnectionSeq: 1,
    });
    await seedRuntimeAuthorityGates(seeder.db);

    const agentsPerTask = AGENT_COUNT / TASK_GROUP_COUNT;
    for (let taskNumber = 1; taskNumber <= TASK_GROUP_COUNT; taskNumber += 1) {
      await addTaskWithWorkingAgents(taskNumber, runtimeId, agentsPerTask);
    }
    const agentRows = await seeder.query<{
      id: number;
      task_id: string;
      pid: number;
      worktree_path: string;
      execution_generation: number;
      turn_incarnation_id: string;
      turn_epoch: string;
      last_lifecycle_event_id: string;
    }>(
      `SELECT id, task_id, pid, worktree_path, execution_generation,
              turn_incarnation_id, turn_epoch, last_lifecycle_event_id
         FROM agents
        WHERE runtime_id = $1
        ORDER BY id`,
      [runtimeId],
    );
    expect(agentRows).toHaveLength(AGENT_COUNT);
    expect(new Set(agentRows.map((row) => row.turn_incarnation_id))).toHaveLength(AGENT_COUNT);

    const seededLifecycle = await seeder.query<{
      coherent_agent_count: string;
      lifecycle_event_count: string;
    }>(
      `SELECT count(*)::text AS coherent_agent_count,
              (SELECT count(*)::text
                 FROM events lifecycle_event
                 JOIN agents lifecycle_agent ON lifecycle_agent.id = lifecycle_event.agent_id
                WHERE lifecycle_agent.runtime_id = $1
                  AND lifecycle_event.lifecycle_subject_kind = 'agent') AS lifecycle_event_count
         FROM agents agent
         JOIN events state_event
           ON state_event.id = agent.last_lifecycle_event_id
          AND state_event.lifecycle_subject_kind = 'agent'
          AND state_event.lifecycle_task_id = agent.task_id
          AND state_event.lifecycle_agent_id = agent.id
         JOIN events spawned_event
           ON spawned_event.id = state_event.previous_lifecycle_event_id
          AND spawned_event.lifecycle_agent_id = agent.id
         JOIN events requested_event
           ON requested_event.id = spawned_event.previous_lifecycle_event_id
          AND requested_event.lifecycle_agent_id = agent.id
         JOIN events created_event
           ON created_event.id = requested_event.previous_lifecycle_event_id
          AND created_event.lifecycle_agent_id = agent.id
        WHERE agent.runtime_id = $1
          AND created_event.previous_lifecycle_event_id IS NULL
          AND created_event.event_type = 'AgentLifecycleCreated'
          AND requested_event.event_type = 'AgentLifecycleSpawnRequested'
          AND spawned_event.event_type = 'AgentLifecycleSpawned'
          AND state_event.event_type = 'AgentLifecycleStateChanged'
          AND agent.projection_updated_at = state_event.created_at
          AND agent.last_spawn_at = spawned_event.created_at
          AND agent.running_since = spawned_event.created_at
          AND agent.running_ms = 0
          AND agent.state = 'working'
          AND agent.runtime_observed_state = agent.state
          AND agent.runtime_observed_at = state_event.created_at
          AND agent.runtime_observed_spawn_incarnation_id = agent.turn_incarnation_id
          AND agent.runtime_observed_turn_epoch = agent.turn_epoch
          AND (created_event.payload->>'agentId')::integer = agent.id
          AND (created_event.payload->>'executionGeneration')::integer = agent.execution_generation
          AND requested_event.payload->>'runtimeId' = agent.runtime_id
          AND (requested_event.payload->>'executionGeneration')::integer = agent.execution_generation
          AND requested_event.payload->>'spawnIncarnationId' = agent.turn_incarnation_id
          AND spawned_event.payload->>'runtimeId' = agent.runtime_id
          AND (spawned_event.payload->>'executionGeneration')::integer = agent.execution_generation
          AND spawned_event.payload->>'spawnIncarnationId' = agent.turn_incarnation_id
          AND (spawned_event.payload->>'pid')::integer = agent.pid
          AND (spawned_event.payload->>'turnEpoch')::integer = agent.turn_epoch
          AND state_event.payload->>'runtimeId' = agent.runtime_id
          AND (state_event.payload->>'executionGeneration')::integer = agent.execution_generation
          AND state_event.payload->>'spawnIncarnationId' = agent.turn_incarnation_id
          AND (state_event.payload->>'turnEpoch')::integer = agent.turn_epoch
          AND state_event.payload->>'state' = agent.state`,
      [runtimeId],
    );
    expect(seededLifecycle[0]).toEqual({
      coherent_agent_count: String(AGENT_COUNT),
      lifecycle_event_count: String(AGENT_COUNT * 4),
    });

    const firstAgentByTask = new Set<string>();
    const signal = {
      type: "ActiveAgents" as const,
      connectionId,
      streamEpoch,
      stateSequenceHighWater: 1,
      snapshotDigest: "a".repeat(64),
      agents: agentRows.map((row) => {
        const firstForTask = !firstAgentByTask.has(row.task_id);
        firstAgentByTask.add(row.task_id);
        return {
          agentId: String(row.id),
          state: "working" as const,
          pid: row.pid + (firstForTask ? 1 : 0),
          worktreePath: row.worktree_path,
          executionGeneration: row.execution_generation,
          spawnIncarnationId: row.turn_incarnation_id,
          turnEpoch: Number(row.turn_epoch),
        };
      }),
    };
    const input = {
      runtimeId,
      signal,
      authority: sessionAuthority(runtimeId, connectionId, 1),
      refireExecutionInvalidationFence: () => Promise.resolve(),
    };

    await reconcileActiveAgents(seeder.db, input);
    await reconcileActiveAgents(seeder.db, input);

    const reconciliationAudit = await seeder.query<{
      event_count: string;
      task_group_count: string;
      largest_task_group: number;
      cross_task_identity_count: string;
      matching_live_identity_count: string;
      obsolete_identity_count: string;
    }>(
      `WITH reconciled AS (
         SELECT lifecycle.*, agent.task_id AS agent_task_id, agent.runtime_id,
                agent.execution_generation,
                agent.turn_incarnation_id, agent.turn_epoch, agent.pid, agent.state AS agent_state,
                count(*) OVER (PARTITION BY lifecycle.task_id)::integer AS task_group_size
           FROM events lifecycle
           JOIN agents agent ON agent.id = lifecycle.agent_id
          WHERE lifecycle.event_type = 'AgentLifecycleReconciled'
            AND lifecycle.dedupe_key LIKE $1
       )
       SELECT count(*)::text AS event_count,
              count(DISTINCT task_id)::text AS task_group_count,
              max(task_group_size)::integer AS largest_task_group,
              count(*) FILTER (WHERE task_id <> agent_task_id)::text
                AS cross_task_identity_count,
              count(*) FILTER (WHERE lifecycle.payload->>'streamObsoleteReason' IS NULL
                AND lifecycle.payload->>'runtimeId' = runtime_id
                AND (lifecycle.payload->>'executionGeneration')::integer = execution_generation
                AND lifecycle.payload->>'spawnIncarnationId' = turn_incarnation_id
                AND (lifecycle.payload->>'turnEpoch')::integer = turn_epoch
                AND (lifecycle.payload->>'pid')::integer = pid
                AND lifecycle.payload->>'state' = 'working'
                AND agent_state = 'working')::text AS matching_live_identity_count,
              count(*) FILTER (WHERE lifecycle.payload->>'streamObsoleteReason' IS NOT NULL)::text
                AS obsolete_identity_count
         FROM reconciled lifecycle`,
      [
        `runtime-signal:active-agents:${connectionId}:${streamEpoch}:1:${signal.snapshotDigest}:%:agent`,
      ],
    );
    expect(reconciliationAudit[0]).toEqual({
      event_count: String(AGENT_COUNT),
      task_group_count: String(TASK_GROUP_COUNT),
      largest_task_group: agentsPerTask,
      cross_task_identity_count: "0",
      matching_live_identity_count: String(AGENT_COUNT),
      obsolete_identity_count: "0",
    });

    for (
      let taskNumber = TASK_GROUP_COUNT + 1;
      taskNumber <= MAX_RUNTIME_AGENTS + 1;
      taskNumber += 1
    ) {
      await addTaskWithWorkingAgents(taskNumber, runtimeId, 1);
    }
    await expect(
      reconcileActiveAgents(seeder.db, {
        ...input,
        signal: {
          ...signal,
          stateSequenceHighWater: 2,
          snapshotDigest: "b".repeat(64),
          agents: signal.agents.map((agent, index) => ({
            ...agent,
            pid: index % agentsPerTask === 0 ? agent.pid + 1 : agent.pid,
          })),
        },
      }),
    ).rejects.toBeInstanceOf(ActiveAgentsTaskGroupLimitError);

    const receipt = await seeder.query<{ sequence: string }>(
      "SELECT sequence::text AS sequence FROM runtime_state_stream_cursors WHERE runtime_id = $1",
      [runtimeId],
    );
    const rejectedEvents = await seeder.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM events WHERE event_type = 'ActiveAgents' AND payload->>'snapshotDigest' = $1",
      ["b".repeat(64)],
    );
    expect(receipt[0]?.sequence).toBe("1");
    expect(rejectedEvents[0]?.count).toBe("0");
  }, 300_000);

  it("refuses a 129th live task on a host with no persisted limit so its reconnect still commits", async () => {
    const runtimeId = `runtime-default-ceiling-${crypto.randomUUID()}`;
    const connectionId = crypto.randomUUID();
    const streamEpoch = crypto.randomUUID();
    await seeder.db.insert(runtimes).values({
      id: runtimeId,
      accountId: fixture.accountId,
      name: runtimeId,
      apiKeyHash: "7".repeat(64),
      status: "connected",
      maxAgents: null,
      availableAdapters: [],
      activeConnectionId: connectionId,
      activeConnectionSeq: 1,
    });
    await seedRuntimeAuthorityGates(seeder.db);
    const taskBase = 10_000;
    for (let offset = 1; offset <= MAX_RUNTIME_AGENTS + 1; offset += 1) {
      await addTaskWithWorkingAgents(taskBase + offset, runtimeId, 1);
    }
    // The extra task's process is gone; restarting it would be the 129th live task.
    const [extra] = await seeder.query<{ id: number; execution_generation: number }>(
      `UPDATE agents SET state = 'unknown', pid = NULL, runtime_observed_state = 'unknown'
        WHERE runtime_id = $1 AND wire_name = $2
        RETURNING id, execution_generation`,
      [runtimeId, `perf-${String(taskBase + MAX_RUNTIME_AGENTS + 1)}-1`],
    );
    if (!extra) throw new Error("extra task agent missing");

    const admitted = await transitionAgentToLive(seeder.db, {
      runtimeId,
      agentId: extra.id,
      expectedExecutionGeneration: extra.execution_generation,
      values: {},
      capacity: { kind: "unreserved" },
    }).then(
      () => true,
      (error: Error) => {
        expect(error).toBeInstanceOf(RuntimeCapacityExhaustedError);
        return false;
      },
    );

    // The connection drops; the runtime reports every process it runs.
    const live = await seeder.query<{
      id: number;
      pid: number | null;
      worktree_path: string;
      execution_generation: number;
      turn_incarnation_id: string;
      turn_epoch: string;
    }>(
      `SELECT id, pid, worktree_path, execution_generation, turn_incarnation_id, turn_epoch
         FROM agents WHERE runtime_id = $1 AND state IN ('idle', 'working', 'dreaming')
        ORDER BY id`,
      [runtimeId],
    );
    const signal = {
      type: "ActiveAgents" as const,
      connectionId,
      streamEpoch,
      stateSequenceHighWater: 1,
      snapshotDigest: "c".repeat(64),
      agents: live.map((row, index) => ({
        agentId: String(row.id),
        state: "working" as const,
        pid: row.pid ?? 900_000 + index,
        worktreePath: row.worktree_path,
        executionGeneration: row.execution_generation,
        spawnIncarnationId: row.turn_incarnation_id,
        turnEpoch: Number(row.turn_epoch),
      })),
    };
    await reconcileActiveAgents(seeder.db, {
      runtimeId,
      signal,
      authority: sessionAuthority(runtimeId, connectionId, 1),
      refireExecutionInvalidationFence: () => Promise.resolve(),
    });

    expect(admitted).toBe(false);
    expect(live).toHaveLength(MAX_RUNTIME_AGENTS);
    const cursor = await seeder.query<{ sequence: string }>(
      "SELECT sequence::text AS sequence FROM runtime_state_stream_cursors WHERE runtime_id = $1",
      [runtimeId],
    );
    const reconciled = await seeder.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM events
        WHERE event_type = 'AgentLifecycleReconciled' AND dedupe_key LIKE $1`,
      [`runtime-signal:active-agents:${connectionId}:${streamEpoch}:1:${"c".repeat(64)}:%:agent`],
    );
    expect(cursor[0]?.sequence).toBe("1");
    expect(reconciled[0]?.count).toBe(String(MAX_RUNTIME_AGENTS));
  }, 300_000);
});
