import { settleAgentDataRemoval } from "@/server/engine/agent-data-removal-settlement";
import { readTaskAgentDataRemovals } from "@/server/trpc/e2e-task-effects";
import { mockFixtureGitStart } from "../helpers/verified-git-execution";
import { fixtureExecution } from "../helpers/fixtures";
import * as rowLocks from "@/server/db/row-lock-busy";
import { waitFor } from "../helpers/assert";
import { setTestDb, type AppDb } from "@/server/db/client";
import {
  agents,
  forkSpawnAttempts,
  projects,
  runtimeStateStreamCursors,
  runtimes,
  taskEffects,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { claimForkAgentSpawn, respawnAgent } from "@/server/engine/lifecycle";
import { seedManagerWorkflow, setProjectManagerRole } from "@/server/engine/manager-workflow";
import {
  reopenCompletedTaskForAgent,
  reopenConversationalTaskForAgent,
} from "@/server/engine/review";
import {
  resumeRetryParkedAgent,
  spawnCoordinatorAndDeliverTask,
} from "@/server/engine/scheduled-dispatch";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import * as commands from "@/server/runtime/commands";
import * as connection from "@/server/runtime/connection";
import { sessionAuthority, type AppDbOrTx } from "@/server/runtime/session-authority";
import { handleRuntimeSignal } from "@/server/runtime/signals";
import { resolveTaskState } from "@/server/task-state/resolve";
import { reconcileActiveAgents } from "@/server/task-state/seams/runtime-reconciliation";
import {
  resetConversationTestHooks,
  taskOrchestrationRouter,
} from "@/server/trpc/routers/task-orchestration";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { scaffoldTask, updateTaskPolicy, type ScaffoldResult } from "../helpers/fixtures";
import { seedAgentLifecycleProjection } from "../helpers/lifecycle";
import {
  createPostgresTestEnv,
  describePostgres,
  instrumentPostgresPool,
  rolledBackSkip,
  settleState,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { acceptRuntimeCommand, checkedSpyOn } from "../helpers/runtime-command-mocks";
import { connectTestRuntime, setRuntimeStateStream } from "../helpers/runtime-fixtures";
import {
  TEST_SPAWN_INCARNATION_ID,
  TEST_TURN_EPOCH,
  activeAgentsSignal,
  testSignalContext,
} from "../helpers/runtime-signal";
import {
  bindTaskToSlackConversation,
  seedSlackIntegration,
  seedSlackTaskChannel,
} from "../helpers/slack";
import { taskStatusSql } from "../helpers/task-lifecycle";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";

const runtimeAuthority = vi.hoisted(() => ({
  enabled: true,
  connectionId: "capacity-runtime-connection",
  activeConnectionSeq: 1,
}));

vi.mock("@/server/runtime/connection", { spy: true });

vi.mock("@/server/runtime/commands", { spy: true });

vi.mock("@/server/mcp/auth", () => ({
  signMcpJwt: vi.fn(() => Promise.resolve("test-jwt")),
  getMcpJwtSecret: vi.fn(() => "test-secret"),
}));

interface CapacityFixture {
  reserved: ScaffoldResult;
  contender: ScaffoldResult;
  runtimeId: string;
}

beforeEach(() => {
  vi.mocked(connection.isRuntimeConnected).mockReturnValue(true);
  vi.mocked(connection.runtimeHasCapability).mockReturnValue(true);
  vi.mocked(connection.authorityForRuntime).mockImplementation((runtimeId) =>
    runtimeAuthority.enabled
      ? {
          runtimeId,
          connectionId: runtimeAuthority.connectionId,
          activeConnectionSeq: runtimeAuthority.activeConnectionSeq,
          assertHeld: () => Promise.resolve(),
          async runFenced<T>(db: AppDb, fn: (tx: AppDbOrTx) => Promise<T>): Promise<T | undefined> {
            return db.transaction(fn);
          },
        }
      : null,
  );
  checkedSpyOn(commands, "sendRuntimeCommand").mockImplementation(acceptRuntimeCommand);
});

describePostgres("production live writers honor process occupancy", () => {
  let env: PostgresTestEnv;
  let session: PostgresSession;
  let holder: PostgresSession;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "agent_live_writers", schema: { kind: "app" } });
    session = await env.session("production live writer");
    holder = await env.session("runtime capacity lock holder");
    setTestDb(session.db);
  }, 120_000);

  afterAll(async () => {
    setTestDb(null);
    await env.destroy();
  });

  async function fixture(opts?: {
    contenderStatus?: "created" | "running" | "completed";
  }): Promise<CapacityFixture> {
    const reserved = await scaffoldTask(session.db, {
      freezeGitExecution: true,
      withWorker: false,
      taskStatus: "running",
      coordinatorState: "working",
      taskSlug: `reserved-${crypto.randomUUID().slice(0, 8)}`,
    });
    const contender = await scaffoldTask(session.db, {
      freezeGitExecution: true,
      accountId: reserved.accountId,
      userId: reserved.userId,
      withWorker: false,
      taskStatus:
        opts?.contenderStatus === "completed" ? "running" : (opts?.contenderStatus ?? "running"),
      coordinatorState: "unknown",
      taskNumber: 2,
      taskSlug: `contender-${crypto.randomUUID().slice(0, 8)}`,
    });
    const runtimeId = `runtime-${crypto.randomUUID()}`;
    await session.db.insert(runtimes).values({
      id: runtimeId,
      accountId: reserved.accountId,
      name: runtimeId,
      apiKeyHash: "0".repeat(64),
      status: "connected",
      maxAgents: 1,
      availableAdapters: [
        {
          id: "claude",
          name: "Claude",
          models: [
            { efforts: [], id: "opus" },
            { efforts: [], id: "sonnet" },
          ],
        },
      ],
    });
    await connectTestRuntime(session.db, runtimeId, {
      session: {
        runtimeId,
        connectionId: runtimeAuthority.connectionId,
        activeConnectionSeq: runtimeAuthority.activeConnectionSeq,
      },
    });
    await session.db.update(tasks).set({ runtimeId }).where(eq(tasks.id, contender.taskId));
    await session.db
      .update(agents)
      .set({ runtimeId })
      .where(and(eq(agents.taskId, contender.taskId), eq(agents.wireName, "coordinator")));
    await seedAgentLifecycleProjection(session.db, reserved.coordinator.id);
    await seedAgentLifecycleProjection(session.db, contender.coordinator.id);
    if (opts?.contenderStatus === "completed") {
      const openState = await resolveTaskState(session.db, contender.taskId);
      if (!openState) throw new Error("completed contender state missing");
      await claimTaskCloseTransition(session.db, contender.taskId, {
        status: "completed",
        cause: "user",
        commandId: `capacity-close:${contender.taskId}`,
        ingress: "browser",
        expectedRevision: openState.revision,
        eagerDevNotification: false,
      });
      for (const removal of await readTaskAgentDataRemovals(session.db, contender.taskId)) {
        await settleAgentDataRemoval(session.db, removal, { done: true });
      }
      const closedState = await resolveTaskState(session.db, contender.taskId);
      if (closedState?.phase !== "closed") throw new Error("completed contender owner missing");
    }
    await session.db
      .update(agents)
      .set({ state: "working", pid: 9001, runtimeId })
      .where(eq(agents.id, reserved.coordinator.id));
    return { reserved, contender, runtimeId };
  }

  async function contenderAgent(f: CapacityFixture) {
    const [agent] = await session.db
      .select()
      .from(agents)
      .where(eq(agents.id, f.contender.coordinator.id));
    if (!agent) throw new Error("contender coordinator missing");
    return agent;
  }

  async function appendSpawnRequestedOwner(
    agentId: number,
    runtimeId: string,
    spawnIncarnationId: string,
  ): Promise<void> {
    const [agent] = await session.db.select().from(agents).where(eq(agents.id, agentId));
    if (!agent?.lastLifecycleEventId) throw new Error("agent lifecycle baseline missing");
    const requested = await session.db.transaction((tx) =>
      appendAndProjectAgentLifecycle(tx, {
        taskId: agent.taskId,
        agentId,
        dedupeKey: `capacity-spawn-requested:${String(agentId)}:${spawnIncarnationId}`,
        previousLifecycleEventId: agent.lastLifecycleEventId,
        source: "system",
        payload: {
          type: "AgentLifecycleSpawnRequested",
          agentId,
          runtimeId,
          executionGeneration: agent.executionGeneration,
          spawnIncarnationId,
        },
      }),
    );
    await session.db.transaction((tx) =>
      appendAndProjectAgentLifecycle(tx, {
        taskId: agent.taskId,
        agentId,
        dedupeKey: `capacity-spawn-unknown:${String(agentId)}:${spawnIncarnationId}`,
        previousLifecycleEventId: requested.event.id,
        source: "system",
        payload: {
          type: "AgentLifecycleSpawnFailed",
          agentId,
          runtimeId,
          executionGeneration: agent.executionGeneration,
          spawnIncarnationId,
          error: "transient spawn failure",
        },
      }),
    );
  }

  async function behindRuntimeLock<T>(runtimeId: string, run: () => Promise<T>): Promise<T> {
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM runtimes WHERE id = $1 FOR UPDATE", [runtimeId]);
    const result = run();
    const done = Promise.allSettled([result]);
    try {
      expect(await env.waitUntilBlocked(session, { operation: result })).toContain(holder.pid);
    } finally {
      await holder.query("COMMIT");
      await done;
    }
    return result;
  }

  async function behindNonWaitingRuntimeLock<T>(
    runtimeId: string,
    agentId: number,
    run: () => Promise<T>,
  ): Promise<T> {
    const owner = () =>
      env.readCommitted("SELECT state, pid, worktree_path FROM agents WHERE id = $1", [agentId]);
    const before = await owner();
    expect(before).toHaveLength(1);
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM runtimes WHERE id = $1 FOR NO KEY UPDATE", [runtimeId]);
    const trace = instrumentPostgresPool(session.db.$client);
    const lock = vi.spyOn(rowLocks, "acquireRowLocks");
    trace.start();
    const result = run();
    const done = Promise.allSettled([result]);
    try {
      const skipped = () =>
        rolledBackSkip(trace.queries, (sql) => /from "runtimes".*for no key update/i.test(sql));
      await waitFor(() => skipped() !== undefined);
      expect(
        lock.mock.settledResults.find((result) => result.type === "rejected")?.value,
      ).toBeInstanceOf(rowLocks.RowLockBusyError);
      expect(trace.queries.filter((query) => query.errorCode !== undefined)).toEqual([]);
      expect(await settleState(result)).toBe("pending");
      expect(await owner()).toEqual(before);
      expect(
        await env.readCommitted(
          "SELECT signal_id FROM runtime_signal_receipts WHERE runtime_id = $1",
          [runtimeId],
        ),
      ).toEqual([]);
      await holder.query("COMMIT");
      const value = await result;
      expect(
        trace.queries.some(
          (query) =>
            query.transaction !== skipped()?.transaction &&
            query.rowCount === 1 &&
            /from "runtimes".*for no key update skip locked/i.test(query.sql),
        ),
      ).toBe(true);
      expect(trace.queries.filter((query) => query.errorCode !== undefined)).toEqual([]);
      return value;
    } finally {
      await holder.query("ROLLBACK");
      await done;
      lock.mockRestore();
      trace.restore();
    }
  }

  async function expectWaitingStart(f: CapacityFixture) {
    expect(await contenderAgent(f)).toMatchObject({ pid: null, restartAttempts: 0 });
    const pending = await session.db
      .select()
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.taskId, f.contender.taskId),
          inArray(taskEffects.effectKind, ["agent_spawn_request", "runtime_spawn", "runtime_wake"]),
          eq(taskEffects.state, "pending"),
        ),
      );
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      state: "pending",
      retryAttempts: 0,
      autoStartChargedAt: null,
    });
  }

  it("queues normal respawn and quota resume behind another task's live process", async () => {
    const respawn = await fixture();
    await expect(
      behindRuntimeLock(respawn.runtimeId, () =>
        respawnAgent(session.db, respawn.contender.coordinator.id),
      ),
    ).resolves.toBeUndefined();
    await expectWaitingStart(respawn);

    const quota = await fixture();
    const retryIncarnation = crypto.randomUUID();
    await appendSpawnRequestedOwner(
      quota.contender.coordinator.id,
      quota.runtimeId,
      retryIncarnation,
    );
    await session.db
      .update(agents)
      .set({
        state: "errored",
        retryNotBefore: new Date("2026-08-17T11:00:00.000Z"),
      })
      .where(eq(agents.id, quota.contender.coordinator.id));
    await expect(
      behindRuntimeLock(quota.runtimeId, () =>
        resumeRetryParkedAgent(session.db, { agentId: quota.contender.coordinator.id }),
      ),
    ).resolves.toBeUndefined();
    await expectWaitingStart(quota);
  });

  it("serializes a non-live-to-live writer behind the owner task lock", async () => {
    const f = await fixture();
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [f.contender.taskId]);
    const respawn = respawnAgent(session.db, f.contender.coordinator.id);
    try {
      expect(await env.waitUntilBlocked(session)).toContain(holder.pid);
    } finally {
      await holder.query("COMMIT");
    }
    await expect(respawn).resolves.toBeUndefined();
    await expectWaitingStart(f);
    expect((await contenderAgent(f)).state).toBe("unknown");
  });

  it("queues fork and both review reopen writers behind another task's live process", async () => {
    const fork = await fixture();
    await session.db
      .update(agents)
      .set({ sessionId: `fork-source-${crypto.randomUUID()}`, sessionProvisional: false })
      .where(eq(agents.id, fork.contender.coordinator.id));
    const source = await contenderAgent(fork);
    const [forkRow] = await session.db
      .insert(agents)
      .values({
        taskId: fork.contender.taskId,
        runtimeId: fork.runtimeId,
        roleId: fork.contender.workerRoleId,
        state: "unknown",
        agentConfig: source.agentConfig,
        worktreePath: "",
        branchName: "fork",
        wireName: "worker-fork",
        instanceIndex: 2,
        executionRepo: source.executionRepo,
        executionProjectId: source.executionProjectId,
      })
      .returning();
    if (!forkRow) throw new Error("fork row missing");
    await seedAgentLifecycleProjection(session.db, forkRow.id);
    await expect(
      behindRuntimeLock(fork.runtimeId, () =>
        claimForkAgentSpawn(session.db, { forkAgentId: forkRow.id, source }),
      ),
    ).resolves.toMatchObject({ waitingForSlot: true });
    const [attempt] = await session.db
      .select()
      .from(forkSpawnAttempts)
      .where(eq(forkSpawnAttempts.agentId, forkRow.id));
    expect(attempt).toMatchObject({
      state: "waiting_slot",
      retryAttempts: 0,
      retryFirstFailedAt: null,
    });
    const [waitingFork] = await session.db.select().from(agents).where(eq(agents.id, forkRow.id));
    expect(waitingFork).toMatchObject({ pid: null, state: "unknown" });

    const completed = await fixture({ contenderStatus: "completed" });
    const completedAgent = await contenderAgent(completed);
    await expect(
      behindRuntimeLock(completed.runtimeId, () =>
        reopenCompletedTaskForAgent(session.db, completed.contender.taskId, completedAgent, {
          userId: completed.contender.userId,
          source: "user",
        }),
      ),
    ).resolves.toMatchObject({ outcome: "reopened", reopened: true });
    const [reopenedCompletedState] = await session.db
      .select({ phase: taskStates.phase, cycle: taskStates.cycle })
      .from(taskStates)
      .where(eq(taskStates.taskId, completed.contender.taskId));
    const [reopenedCompletedTask] = await session.db
      .select({ status: taskStatusSql })
      .from(tasks)
      .where(eq(tasks.id, completed.contender.taskId));
    expect(reopenedCompletedState).toMatchObject({
      phase: "execute",
      cycle: 2,
    });
    expect(reopenedCompletedTask?.status).toBe("running");
    await expectWaitingStart(completed);

    const conversation = await fixture({ contenderStatus: "created" });
    const slack = await seedSlackIntegration(session.db, conversation.contender);
    await bindTaskToSlackConversation(session.db, conversation.contender, slack.binding, {
      kind: "collab",
    });
    await seedSlackTaskChannel(session.db, conversation.contender, {
      channel: "C_CAPACITY",
      ts: "1.0",
    });
    await installLegacyTaskStatusPreset(session.db, conversation.contender.taskId, "review");
    await session.db
      .update(agents)
      .set(await fixtureExecution(session.db, conversation.contender.taskId))
      .where(eq(agents.id, conversation.contender.coordinator.id));
    const conversationAgent = await contenderAgent(conversation);
    await expect(
      behindRuntimeLock(conversation.runtimeId, () =>
        reopenConversationalTaskForAgent(
          session.db,
          conversation.contender.taskId,
          conversationAgent,
          { userId: conversation.contender.userId, source: "user" },
        ),
      ),
    ).resolves.toMatchObject({ reopened: false, respawned: true });
    const [reopenedConversationState] = await session.db
      .select({
        phase: taskStates.phase,
        cycle: taskStates.cycle,
        assessMode: taskStates.assessMode,
      })
      .from(taskStates)
      .where(eq(taskStates.taskId, conversation.contender.taskId));
    const [reopenedConversationTask] = await session.db
      .select({ status: taskStatusSql })
      .from(tasks)
      .where(eq(tasks.id, conversation.contender.taskId));
    const [reopenedConversationAgent] = await session.db
      .select({ state: agents.state })
      .from(agents)
      .where(eq(agents.id, conversation.contender.coordinator.id));
    // A dormant conversation retains its lifecycle while its respawn waits for capacity.
    expect(reopenedConversationState).toMatchObject({
      phase: "assess",
      cycle: 1,
      assessMode: "dormant",
    });
    expect(reopenedConversationTask?.status).toBe("review");
    await expectWaitingStart(conversation);
    expect(reopenedConversationAgent?.state).toBe("unknown");
  });

  it("defers canonical starts behind reservations and admits a reported snapshot process", async () => {
    await mockFixtureGitStart();
    const direct = await fixture({ contenderStatus: "created" });
    const [directTask] = await session.db
      .select()
      .from(tasks)
      .where(eq(tasks.id, direct.contender.taskId));
    const [directProject] = await session.db
      .select()
      .from(projects)
      .where(eq(projects.id, direct.contender.projectId));
    if (!directTask || !directProject) throw new Error("direct start owners missing");
    const [directRuntime] = await session.db
      .select()
      .from(runtimes)
      .where(eq(runtimes.id, direct.runtimeId));
    if (!directRuntime) throw new Error("direct runtime missing");
    const directAgent = await contenderAgent(direct);
    await expect(
      behindRuntimeLock(direct.runtimeId, () =>
        spawnCoordinatorAndDeliverTask(session.db, {
          task: directTask,
          project: directProject,
          coordinatorRoleId: direct.contender.coordinatorRoleId,
          rt: directRuntime,
          spawnConfig: { type: "claude", model: "opus" },
          autoResumeOnQuota: true,
          action: { commandId: `browser-start:${crypto.randomUUID()}` },
          ingress: "browser",
          existingAgent: directAgent,
        }),
      ),
    ).resolves.toMatchObject({ agentId: direct.contender.coordinator.id, spawned: true });
    expect((await contenderAgent(direct)).state).toBe("unknown");

    const projection = await fixture();
    const connectionId = crypto.randomUUID();
    await appendSpawnRequestedOwner(
      projection.contender.coordinator.id,
      projection.runtimeId,
      TEST_SPAWN_INCARNATION_ID,
    );
    await session.db
      .update(runtimes)
      .set({ activeConnectionId: connectionId, activeConnectionSeq: 1 })
      .where(eq(runtimes.id, projection.runtimeId));
    await expect(
      behindNonWaitingRuntimeLock(projection.runtimeId, projection.contender.coordinator.id, () =>
        reconcileActiveAgents(session.db, {
          runtimeId: projection.runtimeId,
          signal: activeAgentsSignal(
            [
              {
                agentId: String(projection.contender.coordinator.id),
                state: "working",
                pid: 42,
                worktreePath: "/runtime-evidence",
                executionGeneration: 0,
                spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
              },
            ],
            connectionId,
          ),
          authority: sessionAuthority(projection.runtimeId, connectionId, 1),
          isSessionAuthoritative: () => true,
        }),
      ),
    ).resolves.toMatchObject({ accepted: true, skippedTaskIds: [] });
    const [projectedOwner] = await session.db
      .select({ state: agents.state })
      .from(agents)
      .where(eq(agents.id, projection.contender.coordinator.id));
    const [streamOrder] = await session.db
      .select({
        epoch: runtimeStateStreamCursors.epoch,
        sequence: runtimeStateStreamCursors.sequence,
      })
      .from(runtimeStateStreamCursors)
      .where(eq(runtimeStateStreamCursors.runtimeId, projection.runtimeId));
    // A reported process occupies its slot; unsent starts defer instead.
    expect(projectedOwner?.state).toBe("working");
    expect(streamOrder).toBeDefined();
  });

  it("serializes production working signals behind the runtime capacity lock and admits them beside reservations", async () => {
    const signalProjection = await fixture();
    const signalConnectionId = crypto.randomUUID();
    const streamEpoch = crypto.randomUUID();
    await appendSpawnRequestedOwner(
      signalProjection.contender.coordinator.id,
      signalProjection.runtimeId,
      TEST_SPAWN_INCARNATION_ID,
    );
    await session.db
      .update(runtimes)
      .set({
        activeConnectionId: signalConnectionId,
        activeConnectionSeq: 1,
      })
      .where(eq(runtimes.id, signalProjection.runtimeId));
    await setRuntimeStateStream(session.db, signalProjection.runtimeId, {
      epoch: streamEpoch,
      sequence: 0,
    });
    await expect(
      behindNonWaitingRuntimeLock(
        signalProjection.runtimeId,
        signalProjection.contender.coordinator.id,
        () =>
          handleRuntimeSignal(
            {
              type: "AgentStateChanged",
              streamEpoch,
              stateSequence: 1,
              agentId: String(signalProjection.contender.coordinator.id),
              executionGeneration: 0,
              spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
              turnEpoch: TEST_TURN_EPOCH,
              state: { newState: "working" },
            },
            testSignalContext({
              runtimeId: signalProjection.runtimeId,
              connectionId: signalConnectionId,
              sessionAuthority: sessionAuthority(signalProjection.runtimeId, signalConnectionId, 1),
            }),
          ),
      ),
    ).resolves.toMatchObject({ ack: "completed" });

    const [owner] = await session.db
      .select({ state: agents.state })
      .from(agents)
      .where(eq(agents.id, signalProjection.contender.coordinator.id));
    const [runtime] = await session.db
      .select({ sequence: runtimeStateStreamCursors.sequence })
      .from(runtimeStateStreamCursors)
      .where(eq(runtimeStateStreamCursors.runtimeId, signalProjection.runtimeId));
    expect(owner?.state).toBe("working");
    expect(runtime?.sequence).toBe(0);
  });
});

describePostgres("manager ordinary reset exact owner", () => {
  let env: PostgresTestEnv;
  let actor: PostgresSession;
  let replacement: PostgresSession;
  let holder: PostgresSession;
  let seed: PostgresSession;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "manager_reset_owner", schema: { kind: "app" } });
    actor = await env.session("manager reset");
    replacement = await env.session("replacement incarnation");
    holder = await env.session("manager task lock holder");
    seed = await env.session("manager reset seed");
    setTestDb(seed.db);
  }, 120_000);

  afterAll(async () => {
    resetConversationTestHooks.afterAgentRead = undefined;
    setTestDb(null);
    await env.destroy();
  });

  it("rereads a replaced incarnation after its task lock wait and never changes the runtime pin", async () => {
    runtimeAuthority.enabled = true;
    const s = await scaffoldTask(seed.db, { withWorker: false, coordinatorState: "idle" });
    const workflowId = await seed.db.transaction(async (tx) => {
      await setProjectManagerRole(tx, s.projectId, s.coordinatorRoleId);
      return seedManagerWorkflow(tx, s.projectId);
    });
    const runtimeId = `runtime-${crypto.randomUUID()}`;
    await seed.db.insert(runtimes).values({
      id: runtimeId,
      accountId: s.accountId,
      name: runtimeId,
      apiKeyHash: "0".repeat(64),
      status: "connected",
    });
    await connectTestRuntime(seed.db, runtimeId, {
      session: {
        runtimeId,
        connectionId: runtimeAuthority.connectionId,
        activeConnectionSeq: runtimeAuthority.activeConnectionSeq,
      },
    });
    await updateTaskPolicy(seed.db, s.taskId, { kind: "manager", workflowId, runtimeId });
    await seed.db
      .update(agents)
      .set({
        runtimeId,
        executionGeneration: 1,
        pid: 111,
        sessionId: "original-session",
        turnIncarnationId: TEST_SPAWN_INCARNATION_ID,
      })
      .where(eq(agents.id, s.coordinator.id));
    const read = Promise.withResolvers<undefined>();
    const resume = Promise.withResolvers<undefined>();
    resetConversationTestHooks.afterAgentRead = async () => {
      read.resolve(undefined);
      await resume.promise;
    };
    const now = new Date();
    const caller = taskOrchestrationRouter.createCaller({
      db: actor.db,
      session: {
        session: {
          id: "reset-owner",
          userId: s.userId,
          token: "test",
          expiresAt: now,
          createdAt: now,
          updatedAt: now,
          activeOrganizationId: s.accountId,
        },
        user: {
          id: s.userId,
          name: "testuser",
          email: "reset@test.local",
          emailVerified: true,
          image: null,
          createdAt: now,
          updatedAt: now,
        },
      },
    });
    const reset = caller.resetConversation({ projectId: s.projectId, taskId: s.taskId });
    const settled = Promise.allSettled([reset]);
    const incarnation = crypto.randomUUID();
    try {
      await read.promise;
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM tasks WHERE id = $1 FOR NO KEY UPDATE", [s.taskId]);
      await replacement.db
        .update(agents)
        .set({
          executionGeneration: 2,
          pid: 222,
          sessionId: "replacement-session",
          turnIncarnationId: incarnation,
        })
        .where(eq(agents.id, s.coordinator.id));
      resume.resolve(undefined);
      await env.waitUntilBlocked(actor, { operation: reset });
      const [before] = await env.readCommitted<{ pid: number; execution_generation: number }>(
        "SELECT pid, execution_generation FROM agents WHERE id = $1",
        [s.coordinator.id],
      );
      expect(before).toMatchObject({ pid: 222, execution_generation: 2 });
    } finally {
      resume.resolve(undefined);
      await holder.query("ROLLBACK");
      resetConversationTestHooks.afterAgentRead = undefined;
      await settled;
    }
    await reset;
    const [agent] = await seed.db.select().from(agents).where(eq(agents.id, s.coordinator.id));
    expect(agent).toMatchObject({ runtimeId, sessionId: null, pid: null, executionGeneration: 3 });
    expect((await seed.db.select().from(tasks).where(eq(tasks.id, s.taskId)))[0]?.runtimeId).toBe(
      runtimeId,
    );
    const stops = vi
      .mocked(commands.sendRuntimeCommand)
      .mock.calls.filter(([, command]) => command.type === "StopAgent");
    expect(
      stops.some(
        ([, command]) =>
          command.type === "StopAgent" &&
          command.agentId === String(s.coordinator.id) &&
          command.expectedExecutionGeneration === 2 &&
          command.expectedSpawnIncarnationId === incarnation,
      ),
    ).toBe(true);
  });
});
