import {
  runtimeCommittedAgentSql,
  runtimeForkSlotRequirementSql,
} from "@/server/task-state/runtime-start-demand";
import { MAX_RUNTIME_AGENTS } from "@/lib/runtime-limits";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { wakeRuntimeSlotWaiters } from "@/server/task-state/runtime-slot-wake";
import { getColumns, sql } from "drizzle-orm";
import { runtimeStateStreamCursors } from "@/server/db/schema";
import { setRuntimeStateStream } from "../helpers/runtime-fixtures";
import { and, eq, inArray } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import {
  agents,
  forkSpawnAttempts,
  events,
  runtimes,
  runtimeSignalReceipts,
  taskEffects,
  taskStates,
  tasks,
  validations,
} from "@/server/db/schema";
import { handleRuntimeSignal } from "@/server/runtime/signals";
import { advanceRuntimeSignalPrefix } from "@/server/runtime/state-stream-order";
import { getRuntimeSessionAdmission, sessionAuthority } from "@/server/runtime/session-authority";
import {
  admitRuntimeLiveTransitions,
  admitRuntimeSlots,
  runtimeHasReservationSql,
  runtimeReservationCountSql,
  runtimeReservationCandidateSql,
  reserveRuntimeSlotsAllOrNothing,
  lockRuntimeCapacity,
  readRuntimeOccupancyUpperBound,
  RuntimeCapacityExhaustedError,
  runtimeOccupancyWithinBound,
} from "@/server/task-state/runtime-capacity";
import { reconcileActiveAgents } from "@/server/task-state/seams/runtime-reconciliation";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { createTestDatabase, destroyTestDatabase, observeTestDatabase } from "../helpers/db";
import { isRuntimeQuiet } from "@/server/runtime/idle";
import { scaffoldTask, updateTaskPolicy } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import {
  activeAgentsSignal,
  TEST_SPAWN_INCARNATION_ID,
  testSignalContext,
} from "../helpers/runtime-signal";
import { seedAgentLifecycleProjection } from "../helpers/lifecycle";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";

const STREAM_EPOCH = "10000000-0000-4000-8000-000000000001";

const databases: Awaited<ReturnType<typeof createTestDatabase>>[] = [];

afterEach(async () => {
  await Promise.all(databases.splice(0).map(({ pglite }) => destroyTestDatabase(pglite)));
});

async function setup() {
  const testDb = await createTestDatabase();
  databases.push(testDb);
  const { db } = testDb;
  const scaffold = await scaffoldTask(db, {
    withWorker: false,
    taskStatus: "running",
    coordinatorState: "unknown",
    taskSlug: "signal-capacity-contender",
  });
  const { runtimeId } = await createTestRuntime(db, {
    accountId: scaffold.accountId,
  });
  const connectionId = crypto.randomUUID();
  await db
    .update(runtimes)
    .set({
      status: "connected",
      maxAgents: 1,
      activeConnectionId: connectionId,
      activeConnectionSeq: 1,
      // Keep the successful case from starting an asynchronous usage probe.
      lastUsageProbeAt: new Date(),
    })
    .where(eq(runtimes.id, runtimeId));
  await setRuntimeStateStream(db, runtimeId, { epoch: STREAM_EPOCH, sequence: 0 });
  await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, scaffold.taskId));
  await seedAgentLifecycleProjection(db, scaffold.coordinator.id);
  const [baseline] = await db
    .select({ lastLifecycleEventId: agents.lastLifecycleEventId })
    .from(agents)
    .where(eq(agents.id, scaffold.coordinator.id));
  if (!baseline?.lastLifecycleEventId) throw new Error("capacity agent lifecycle baseline missing");
  const requested = await db.transaction((tx) =>
    appendAndProjectAgentLifecycle(tx, {
      taskId: scaffold.taskId,
      agentId: scaffold.coordinator.id,
      dedupeKey: "test:signal-capacity:spawn-requested",
      previousLifecycleEventId: baseline.lastLifecycleEventId,
      source: "system",
      payload: {
        type: "AgentLifecycleSpawnRequested",
        agentId: scaffold.coordinator.id,
        runtimeId,
        executionGeneration: 0,
        spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
      },
    }),
  );
  expect(requested.applied).toBe(true);
  await db.transaction((tx) =>
    appendAndProjectAgentLifecycle(tx, {
      taskId: scaffold.taskId,
      agentId: scaffold.coordinator.id,
      dedupeKey: "test:signal-capacity:runtime-owner",
      previousLifecycleEventId: requested.event.id,
      source: "system",
      payload: {
        type: "AgentLifecycleStateChanged",
        agentId: scaffold.coordinator.id,
        runtimeId,
        executionGeneration: 0,
        spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
        turnEpoch: 2,
        state: "unknown",
      },
    }),
  );

  const reservedTaskId = crypto.randomUUID();
  await createTaskWithLifecycle(db, {
    task: withTaskExecutionPolicy({
      id: reservedTaskId,
      projectId: scaffold.projectId,
      number: 2,
      workflowId: scaffold.workflowId,
      slug: "signal-capacity-reserved",
      title: "reserved",
      content: "reserved",
      createdBy: scaffold.userId,

      deliveryCode: "required",
      resultRequirement: "required",
    }),
    commandId: "test:signal-capacity:reserved-task",
    ingress: "browser",

    receipt: { scope: "project", scopeId: scaffold.projectId },
  });

  const authority = sessionAuthority(runtimeId, connectionId, 1);
  return {
    db,
    scaffold,
    runtimeId,
    ctx: testSignalContext({
      runtimeId,
      connectionId,
      sessionAuthority: authority,
      isSessionAuthoritative: () => true,
    }),
  };
}

type TestDb = Awaited<ReturnType<typeof createTestDatabase>>["db"];

async function insertRuntimeAgent(
  db: TestDb,
  scaffold: Awaited<ReturnType<typeof scaffoldTask>>,
  runtimeId: string,
  wireName: string,
  values: Partial<typeof agents.$inferInsert>,
) {
  const [row] = await db
    .insert(agents)
    .values({
      taskId: scaffold.taskId,
      runtimeId,
      roleId: scaffold.workerRoleId,
      state: "unknown",
      agentConfig: { type: "claude", model: "sonnet" },
      worktreePath: `/${wireName}`,
      branchName: wireName,
      wireName,
      turnIncarnationId: crypto.randomUUID(),
      ...values,
    })
    .returning();
  if (!row) throw new Error(`failed to insert ${wireName}`);
  await seedAgentLifecycleProjection(db, row.id);
  const [seeded] = await db.select().from(agents).where(eq(agents.id, row.id));
  if (!seeded) throw new Error(`failed to seed ${wireName}`);
  return seeded;
}

/** The control-plane start admission an unsent spawn or wake runs at dispatch. */
async function admitUnreserved(
  db: TestDb,
  runtimeId: string,
  agent: { id: number },
): Promise<void> {
  await db.transaction(async (tx) => {
    const runtime = await lockRuntimeCapacity(tx, runtimeId);
    const [row] = await tx.select().from(agents).where(eq(agents.id, agent.id));
    if (!runtime || !row) throw new Error("admission owners missing");
    await admitRuntimeLiveTransitions(tx, {
      runtime,
      candidates: [
        {
          agentId: row.id,
          executionGeneration: row.executionGeneration,
          taskId: row.taskId,
          wireName: row.wireName,
          runtimeId: row.runtimeId,
          state: row.state,
          nextRuntimeId: runtimeId,
          nextState: "working",
        },
      ],
      capacity: { kind: "unreserved" },
    });
  });
}

/** Bulk physical occupancy: pid-holding agents need no lifecycle history to count. */
async function occupyRuntimeSlots(
  db: TestDb,
  scaffold: Awaited<ReturnType<typeof scaffoldTask>>,
  runtimeId: string,
  count: number,
  prefix = "occupant",
) {
  await db.insert(agents).values(
    Array.from({ length: count }, (_, index) => ({
      taskId: scaffold.taskId,
      runtimeId,
      roleId: scaffold.workerRoleId,
      state: "working" as const,
      pid: 10_000 + index,
      agentConfig: { type: "claude" as const, model: "sonnet" },
      worktreePath: `/${prefix}-${String(index)}`,
      branchName: `${prefix}-${String(index)}`,
      wireName: `${prefix}-${String(index)}`,
      turnIncarnationId: crypto.randomUUID(),
    })),
  );
}

describe("AgentStateChanged live-capacity integration", () => {
  it("admits working evidence from a running process behind a capacity-1 reservation and keeps the reservation", async () => {
    const { db, scaffold, runtimeId, ctx } = await setup();

    const outcome = await handleRuntimeSignal(
      {
        type: "AgentStateChanged",
        streamEpoch: STREAM_EPOCH,
        stateSequence: 1,
        agentId: String(scaffold.coordinator.id),
        executionGeneration: 0,
        spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
        turnEpoch: 3,
        state: { newState: "working" },
      },
      ctx,
    );

    const [agent] = await db.select().from(agents).where(eq(agents.id, scaffold.coordinator.id));

    expect(outcome.ack).toBe("completed");
    expect(agent).toMatchObject({ state: "working", runtimeId, turnEpoch: 3 });
    // The over-capacity reservation is not displaced; its own admission defers.
  });

  it("counts a spawned process without a live state against later admissions", async () => {
    const { db, scaffold, runtimeId, ctx } = await setup();

    // Two slots allow one live owner and one unconfirmed process.
    await db.update(runtimes).set({ maxAgents: 2 }).where(eq(runtimes.id, runtimeId));
    await insertRuntimeAgent(db, scaffold, runtimeId, "a-live", { state: "working" });
    const woken = await insertRuntimeAgent(db, scaffold, runtimeId, "c-woken", {});
    // AgentSpawned settled B's start (pid) before its first state signal.
    await db.update(agents).set({ pid: 4242 }).where(eq(agents.id, scaffold.coordinator.id));

    await expect(admitUnreserved(db, runtimeId, woken)).rejects.toBeInstanceOf(
      RuntimeCapacityExhaustedError,
    );

    const outcome = await handleRuntimeSignal(
      {
        type: "AgentStateChanged",
        streamEpoch: STREAM_EPOCH,
        stateSequence: 1,
        agentId: String(scaffold.coordinator.id),
        executionGeneration: 0,
        spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
        turnEpoch: 3,
        state: { newState: "working" },
      },
      ctx,
    );
    const [spawned] = await db.select().from(agents).where(eq(agents.id, scaffold.coordinator.id));
    expect(outcome.ack).toBe("completed");
    expect(spawned).toMatchObject({ state: "working", pid: 4242 });
    await expect(admitUnreserved(db, runtimeId, woken)).rejects.toBeInstanceOf(
      RuntimeCapacityExhaustedError,
    );
  });

  it("reconciles reported processes over capacity and defers the unsent wake", async () => {
    const { db, scaffold, runtimeId, ctx } = await setup();

    await db.update(runtimes).set({ maxAgents: 2 }).where(eq(runtimes.id, runtimeId));
    const first = await insertRuntimeAgent(db, scaffold, runtimeId, "a-reported", {
      turnIncarnationId: crypto.randomUUID(),
    });
    const second = await insertRuntimeAgent(db, scaffold, runtimeId, "b-reported", {
      turnIncarnationId: crypto.randomUUID(),
    });
    const woken = await insertRuntimeAgent(db, scaffold, runtimeId, "c-woken", {
      turnIncarnationId: crypto.randomUUID(),
    });
    const wakeId = crypto.randomUUID();
    await db.insert(taskEffects).values({
      id: wakeId,
      taskId: scaffold.taskId,
      originCycle: 1,
      originKey: "test:capacity-overflow:wake",
      effectKind: "runtime_wake",
      target: String(woken.id),
      runtimeId,
      agentId: String(woken.id),
      executionGeneration: woken.executionGeneration,
      spawnIncarnationId: woken.turnIncarnationId,
      availableAt: new Date(Date.now() + 60 * 60_000),
      payload: { reason: "test wake" },
    });
    if (!ctx.sessionAuthority || !ctx.connectionId) throw new Error("capacity authority missing");

    await reconcileActiveAgents(db, {
      runtimeId,
      signal: activeAgentsSignal(
        [
          {
            agentId: String(first.id),
            state: "working",
            pid: 101,
            worktreePath: "/a",
            spawnIncarnationId: first.turnIncarnationId ?? undefined,
          },
          {
            agentId: String(second.id),
            state: "idle",
            pid: 102,
            worktreePath: "/b",
            spawnIncarnationId: second.turnIncarnationId ?? undefined,
          },
        ],
        ctx.connectionId,
        { streamEpoch: STREAM_EPOCH, stateSequenceHighWater: 0 },
      ),
      authority: ctx.sessionAuthority,
      isSessionAuthoritative: () => true,
      refireExecutionInvalidationFence: () => Promise.resolve(),
    });

    const reported = await db
      .select({ id: agents.id, state: agents.state, pid: agents.pid })
      .from(agents)
      .where(inArray(agents.id, [first.id, second.id]))
      .orderBy(agents.id);
    expect(reported).toEqual([
      { id: first.id, state: "working", pid: 101 },
      { id: second.id, state: "idle", pid: 102 },
    ]);
    await expect(admitUnreserved(db, runtimeId, woken)).rejects.toBeInstanceOf(
      RuntimeCapacityExhaustedError,
    );
    const [wake] = await db.select().from(taskEffects).where(eq(taskEffects.id, wakeId));
    expect(wake?.state).toBe("pending");
  });

  it("releases an absent spawned process on the next snapshot", async () => {
    const { db, scaffold, runtimeId, ctx } = await setup();

    const stale = await insertRuntimeAgent(db, scaffold, runtimeId, "stale-process", {
      pid: 4343,
      turnIncarnationId: crypto.randomUUID(),
    });
    await expect(admitUnreserved(db, runtimeId, scaffold.coordinator)).rejects.toBeInstanceOf(
      RuntimeCapacityExhaustedError,
    );
    if (!ctx.sessionAuthority || !ctx.connectionId) throw new Error("capacity authority missing");

    await reconcileActiveAgents(db, {
      runtimeId,
      signal: activeAgentsSignal([], ctx.connectionId, {
        streamEpoch: STREAM_EPOCH,
        stateSequenceHighWater: 0,
      }),
      authority: ctx.sessionAuthority,
      isSessionAuthoritative: () => true,
      refireExecutionInvalidationFence: () => Promise.resolve(),
    });

    const [released] = await db.select().from(agents).where(eq(agents.id, stale.id));
    expect(released).toMatchObject({ state: "unknown", pid: null });
    await expect(admitUnreserved(db, runtimeId, scaffold.coordinator)).resolves.toBeUndefined();
  });

  it("commits admitted working owner, projection, event, and turn epoch before the transport high-water", async () => {
    const { db, scaffold, runtimeId, ctx } = await setup();

    const [beforeState] = await db
      .select({ revision: taskStates.lifecycleVersion })
      .from(taskStates)
      .where(eq(taskStates.taskId, scaffold.taskId));
    const [beforeAgent] = await db
      .select({ lastLifecycleEventId: agents.lastLifecycleEventId })
      .from(agents)
      .where(eq(agents.id, scaffold.coordinator.id));
    const beforeLifecycleEvents = await db
      .select({ id: events.id })
      .from(events)
      .where(eq(events.lifecycleAgentId, scaffold.coordinator.id));

    const outcome = await handleRuntimeSignal(
      {
        type: "AgentStateChanged",
        streamEpoch: STREAM_EPOCH,
        stateSequence: 1,
        agentId: String(scaffold.coordinator.id),
        executionGeneration: 0,
        spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
        turnEpoch: 3,
        state: { newState: "working" },
      },
      ctx,
    );

    const [agent] = await db.select().from(agents).where(eq(agents.id, scaffold.coordinator.id));
    const [afterState] = await db
      .select({ revision: taskStates.lifecycleVersion })
      .from(taskStates)
      .where(eq(taskStates.taskId, scaffold.taskId));
    const lifecycleEvents = await db
      .select({
        id: events.id,
        eventType: events.eventType,
        previousLifecycleEventId: events.previousLifecycleEventId,
      })
      .from(events)
      .where(eq(events.lifecycleAgentId, scaffold.coordinator.id))
      .orderBy(events.id);
    const [runtime] = await db
      .select({
        ...getColumns(runtimes),
        epoch: runtimeStateStreamCursors.epoch,
        sequence: runtimeStateStreamCursors.sequence,
      })
      .from(runtimes)
      .leftJoin(runtimeStateStreamCursors, eq(runtimeStateStreamCursors.runtimeId, runtimes.id))
      .where(eq(runtimes.id, runtimeId));

    expect(agent).toMatchObject({ state: "working", runtimeId, turnEpoch: 3 });
    expect(afterState?.revision).toBe(beforeState?.revision);
    expect(lifecycleEvents).toHaveLength(beforeLifecycleEvents.length + 1);
    expect(lifecycleEvents.at(-1)).toMatchObject({
      id: agent?.lastLifecycleEventId,
      eventType: "AgentLifecycleStateChanged",
      previousLifecycleEventId: beforeAgent?.lastLifecycleEventId,
    });
    expect(outcome.ack).toBe("completed");
    const [receipt] = await db
      .select()
      .from(runtimeSignalReceipts)
      .where(eq(runtimeSignalReceipts.signalId, ctx.signalId));
    expect(receipt?.result).toBe("completed");
    expect(runtime?.sequence).toBe(0);
    if (!ctx.sessionAuthority) throw new Error("capacity authority missing");
    await advanceRuntimeSignalPrefix(db, ctx.sessionAuthority, STREAM_EPOCH, 1);
    const [advanced] = await db
      .select({
        ...getColumns(runtimes),
        epoch: runtimeStateStreamCursors.epoch,
        sequence: runtimeStateStreamCursors.sequence,
      })
      .from(runtimes)
      .leftJoin(runtimeStateStreamCursors, eq(runtimeStateStreamCursors.runtimeId, runtimes.id))
      .where(eq(runtimes.id, runtimeId));
    expect(advanced?.sequence).toBe(1);
  });

  it("keeps an admitted slot inert when the runtime session authority was replaced", async () => {
    const { db, scaffold, runtimeId, ctx } = await setup();

    await db
      .update(runtimes)
      .set({ activeConnectionId: crypto.randomUUID(), activeConnectionSeq: 2 })
      .where(eq(runtimes.id, runtimeId));
    const [beforeState] = await db
      .select()
      .from(taskStates)
      .where(eq(taskStates.taskId, scaffold.taskId));
    const beforeLifecycleEvents = await db
      .select({ id: events.id })
      .from(events)
      .where(eq(events.lifecycleAgentId, scaffold.coordinator.id));

    await handleRuntimeSignal(
      {
        // Omit stream identity so this direct unit invocation reaches the
        // capacity transaction's durable authority check rather than the v6
        // read-only admission check.
        type: "AgentStateChanged",
        agentId: String(scaffold.coordinator.id),
        executionGeneration: 0,
        spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
        turnEpoch: 3,
        state: { newState: "working" },
      },
      ctx,
    );

    const [agent] = await db.select().from(agents).where(eq(agents.id, scaffold.coordinator.id));
    const [afterState] = await db
      .select()
      .from(taskStates)
      .where(eq(taskStates.taskId, scaffold.taskId));
    const lifecycleEvents = await db
      .select({ id: events.id })
      .from(events)
      .where(eq(events.lifecycleAgentId, scaffold.coordinator.id));

    expect(agent).toMatchObject({ state: "unknown", turnEpoch: 2 });
    expect(afterState).toEqual(beforeState);
    expect(lifecycleEvents).toEqual(beforeLifecycleEvents);
  });
});

describe("transaction-bound runtime session admission", () => {
  it("exposes identity only after exact-token admission on that transaction", async () => {
    const { db } = await setup();
    const [runtime] = await db.select().from(runtimes);
    if (!runtime?.activeConnectionId || runtime.activeConnectionSeq === null)
      throw new Error("runtime session missing");
    const authority = sessionAuthority(
      runtime.id,
      runtime.activeConnectionId,
      runtime.activeConnectionSeq,
    );
    expect(getRuntimeSessionAdmission(db, authority)).toBeUndefined();
    await db.transaction(async (tx) => {
      expect(getRuntimeSessionAdmission(tx, authority)).toBeUndefined();
      await authority.assertHeld(tx);
      expect(getRuntimeSessionAdmission(tx, authority)).toEqual({
        runtimeId: runtime.id,
        connectionId: runtime.activeConnectionId,
        activeConnectionSeq: runtime.activeConnectionSeq,
      });
      expect(
        getRuntimeSessionAdmission(
          tx,
          sessionAuthority(runtime.id, "foreign", runtime.activeConnectionSeq ?? 0),
        ),
      ).toBeUndefined();
      expect(getRuntimeSessionAdmission(db, authority)).toBeUndefined();
    });
    await db.transaction((tx) => {
      expect(getRuntimeSessionAdmission(tx, authority)).toBeUndefined();
      return Promise.resolve();
    });
  });
});

describe("admitted runtime signal hot path", () => {
  it("uses a guarded lifecycle insert and a dependent projection/agent lock statement for a cached live owner", async () => {
    const { db, scaffold, runtimeId, ctx } = await setup();
    const [agent] = await db.select().from(agents).where(eq(agents.id, scaffold.coordinator.id));
    if (!agent) throw new Error("agent missing");
    await db.transaction((tx) =>
      appendAndProjectAgentLifecycle(tx, {
        taskId: scaffold.taskId,
        agentId: agent.id,
        dedupeKey: "test:hotpath:live",
        previousLifecycleEventId: agent.lastLifecycleEventId,
        source: "system",
        payload: {
          type: "AgentLifecycleStateChanged",
          agentId: agent.id,
          runtimeId,
          executionGeneration: 0,
          spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
          turnEpoch: 3,
          state: "working",
        },
      }),
    );
    const database = databases.at(-1);
    if (!database) throw new Error("test database missing");
    const observed = observeTestDatabase(database.pglite);
    const ownerTask = {
      taskId: scaffold.taskId,
      projectId: scaffold.projectId,
      kind: "regular" as const,
      parentTaskId: null,
      goalTaskId: null,
      agentState: "working" as const,
    };
    // A new turn: a same-turn working report restates the row and skips the
    // lifecycle append altogether.
    await handleRuntimeSignal(
      {
        type: "AgentStateChanged",
        streamEpoch: STREAM_EPOCH,
        stateSequence: 1,
        agentId: String(agent.id),
        executionGeneration: 0,
        spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
        turnEpoch: 4,
        state: { newState: "working" },
      },
      { ...ctx, ownerTask },
    );
    const queries = observed.queries.map(({ sql }) => sql);
    expect(
      queries.filter(
        (query) =>
          /^select/i.test(query) &&
          query.includes('from "events" where') &&
          query.includes('"events"."dedupe_key" ='),
      ),
    ).toHaveLength(0);
    // The locked-owner insert enforces dedupe and predecessor checks.
    expect(
      queries.filter(
        (query) => query.includes('INSERT INTO "events"') && query.includes("ON CONFLICT"),
      ),
    ).toHaveLength(1);
    const combined = queries.filter((query) =>
      query.includes('with "runtime_signal_locked_state"'),
    );
    expect(combined).toHaveLength(1);
    expect(combined[0]).toContain('"runtime_signal_locked_agents"');
    expect(combined[0]).toMatch(/EXISTS \(SELECT 1 FROM "runtime_signal_locked_state"\)/);
    expect(
      queries.some((query) => query.startsWith('select "agents"."task_id", "agents"."state"')),
    ).toBe(false);
  });

  it("restarts with capacity before owners when a cached task points to a non-live owner", async () => {
    const { db, scaffold, ctx } = await setup();
    const ownerTask = {
      taskId: scaffold.taskId,
      projectId: scaffold.projectId,
      kind: "regular" as const,
      parentTaskId: null,
      goalTaskId: null,
      agentState: "working" as const,
    };
    await expect(
      handleRuntimeSignal(
        {
          type: "AgentStateChanged",
          streamEpoch: STREAM_EPOCH,
          stateSequence: 1,
          agentId: String(scaffold.coordinator.id),
          executionGeneration: 0,
          spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
          turnEpoch: 3,
          state: { newState: "working" },
        },
        { ...ctx, ownerTask },
      ),
    ).resolves.toMatchObject({ ack: "completed" });
    const [agent] = await db.select().from(agents).where(eq(agents.id, scaffold.coordinator.id));

    expect(agent?.state).toBe("working");
  });
});

describe("physical slots and cross-owner FIFO", () => {
  async function emptyRuntime() {
    const value = await setup();
    await value.db
      .update(runtimes)
      .set({ connectionLeaseAt: new Date() })
      .where(eq(runtimes.id, value.runtimeId));

    return value;
  }

  async function startOwner(
    db: TestDb,
    agent: typeof agents.$inferSelect,
    runtimeId: string,
    changes: Partial<typeof taskEffects.$inferInsert> = {},
  ) {
    const id = crypto.randomUUID();
    const [row] = await db
      .insert(taskEffects)
      .values({
        id,
        taskId: agent.taskId,
        effectKind: "runtime_spawn",
        target: String(agent.id),
        agentId: String(agent.id),
        runtimeId,
        executionGeneration: agent.executionGeneration,
        spawnIncarnationId: agent.turnIncarnationId,
        originCycle: 1,
        demandAt: new Date(1000),
        demandOrderId: id,
        ...changes,
      })
      .returning();
    if (!row) throw new Error("start owner missing");
    return row;
  }

  async function closeOwner(db: TestDb, taskId: string) {
    await db
      .update(taskStates)
      .set({
        phase: "closed",
        outcome: "error",
        closureCause: "runtime",
        finishedAt: new Date(),
      })
      .where(eq(taskStates.taskId, taskId));
  }

  async function expectReservations(db: TestDb, runtimeId: string, expected: number) {
    const now = new Date();
    const [row] = (
      await db.execute<{ count: number; exists: boolean; possible: boolean }>(
        sql`SELECT ${runtimeReservationCountSql({ runtimeId, dbNow: now })} AS count,
          ${runtimeHasReservationSql({ runtimeId, dbNow: now })} AS exists,
          ${runtimeReservationCandidateSql(runtimeId)} AS possible`,
      )
    ).rows;
    expect(row).toMatchObject({ count: expected, exists: expected > 0 });
    if (expected > 0) expect(row?.possible).toBe(true);
    expect(await isRuntimeQuiet(db, runtimeId, now)).toBe(expected === 0);
  }

  async function reserveValidation(
    db: TestDb,
    scaffold: Awaited<ReturnType<typeof scaffoldTask>>,
    runtimeId: string,
    validator: typeof agents.$inferSelect,
  ) {
    await db.insert(validations).values({
      id: crypto.randomUUID(),
      projectId: scaffold.projectId,
      taskId: scaffold.taskId,
      number: 1,
      kind: "result",
      status: "running",
      validatorAgentId: validator.id,
      validatorExecutionGeneration: validator.executionGeneration,
      reservedRuntimeId: runtimeId,
    });
  }

  const LATER = new Date("2099-01-01");

  it("reserves an unconfirmed recycle only while the owner is open", async () => {
    const { db, scaffold, runtimeId } = await emptyRuntime();
    const validator = await insertRuntimeAgent(db, scaffold, runtimeId, "recycling", {});
    const token = crypto.randomUUID();
    await db
      .update(agents)
      .set({
        validatorRecycleToken: token,
        validatorRecycleStopConfirmedAt: null,
      })
      .where(eq(agents.id, validator.id));
    await startOwner(db, validator, runtimeId, {
      effectKind: "runtime_stop",
      availableAt: new Date("2099-01-01"),
      payload: { reason: "validator recycle", validatorRecycleToken: token },
    });
    await expectReservations(db, runtimeId, 1);
    await closeOwner(db, scaffold.taskId);
    await expectReservations(db, runtimeId, 0);
  });

  it.each(["validator", "target"] as const)(
    "releases a running pass reservation when its %s task closes",
    async (owner) => {
      const { db, scaffold, runtimeId } = await emptyRuntime();
      await updateTaskPolicy(db, scaffold.taskId, { kind: "goal" });
      const child = await scaffoldTask(db, {
        taskNumber: 3,
        taskSlug: "reserved-child",
        withWorker: false,
        coordinatorState: "unknown",
        accountId: scaffold.accountId,
        userId: scaffold.userId,
      });
      await updateTaskPolicy(db, child.taskId, {
        projectId: scaffold.projectId,
        goalTaskId: scaffold.taskId,
      });
      const validator = await insertRuntimeAgent(db, scaffold, runtimeId, "reviewer", {});
      await db.insert(validations).values({
        id: crypto.randomUUID(),
        projectId: scaffold.projectId,
        taskId: child.taskId,
        number: 1,
        kind: "result",
        status: "running",
        validatorAgentId: validator.id,
        validatorExecutionGeneration: validator.executionGeneration,
        reservedRuntimeId: runtimeId,
      });
      await expectReservations(db, runtimeId, 1);
      await closeOwner(db, owner === "validator" ? scaffold.taskId : child.taskId);
      await expectReservations(db, runtimeId, 0);
    },
  );

  it("keeps a running validation's slot until its validator rests, starts, recycles or occupies one", async () => {
    const { db, scaffold, runtimeId } = await emptyRuntime();
    const validator = await insertRuntimeAgent(db, scaffold, runtimeId, "reviewer", {});
    await reserveValidation(db, scaffold, runtimeId, validator);
    const setValidator = (values: Partial<typeof agents.$inferInsert>) =>
      db.update(agents).set(values).where(eq(agents.id, validator.id));
    const setPaused = (pausedAt: Date | null) =>
      db
        .update(taskStates)
        .set({ pausedAt, pausedBy: pausedAt ? scaffold.userId : null })
        .where(eq(taskStates.taskId, scaffold.taskId));
    await expectReservations(db, runtimeId, 1);

    await setValidator({ stopReason: "idle_ttl", intentionalStopAt: new Date() });
    await expectReservations(db, runtimeId, 0);
    await setValidator({ stopReason: null, intentionalStopAt: null });

    await setPaused(new Date());
    await expectReservations(db, runtimeId, 0);
    await setPaused(null);

    // Its own start owns the slot, and that start is not ready yet.
    const start = await startOwner(db, validator, runtimeId, { availableAt: LATER });
    await expectReservations(db, runtimeId, 0);
    const setStart = (values: Partial<typeof taskEffects.$inferInsert>) =>
      db.update(taskEffects).set(values).where(eq(taskEffects.id, start.id));
    await setStart({ capacityWaitingSince: new Date(0) });
    await expectReservations(db, runtimeId, 1);
    await setPaused(new Date());
    await expectReservations(db, runtimeId, 0);
    await setPaused(null);

    // A start held by its base provision is no start yet, so the validation keeps the slot.
    const provisionId = crypto.randomUUID();
    await db.insert(taskEffects).values({
      id: provisionId,
      taskId: scaffold.taskId,
      effectKind: "base_branch_provision",
      target: provisionId,
      originCycle: 1,
      availableAt: LATER,
      payload: { bound: true },
    });
    await setStart({
      capacityWaitingSince: null,
      payload: { firstStartProvisionEffectId: provisionId },
    });
    await expectReservations(db, runtimeId, 1);
    await db.delete(taskEffects).where(inArray(taskEffects.id, [start.id, provisionId]));

    // The agent's own retry gate stops conversion; the request's schedule only delays it.
    const request = await startOwner(db, validator, runtimeId, {
      effectKind: "agent_spawn_request",
      target: `${String(validator.id)}:${String(validator.executionGeneration)}`,
      agentId: null,
      runtimeId: null,
      executionGeneration: null,
      spawnIncarnationId: null,
      availableAt: LATER,
      payload: { purpose: "runtime_reconnect", restartBudget: "none" },
    });
    await expectReservations(db, runtimeId, 0);
    await setValidator({ retryReason: "quota_exceeded", retryNotBefore: LATER });
    await expectReservations(db, runtimeId, 1);
    await setValidator({ retryReason: null, retryNotBefore: null });
    // Only a request naming the validator's current generation is its own start.
    await db
      .update(taskEffects)
      .set({
        target: `${String(validator.id)}:${String(validator.executionGeneration + 1)}`,
        executionGeneration: validator.executionGeneration,
      })
      .where(eq(taskEffects.id, request.id));
    await expectReservations(db, runtimeId, 1);
    await db.delete(taskEffects).where(eq(taskEffects.id, request.id));

    // One recycle reserves once, whatever else its agent owns.
    await setValidator({ validatorRecycleToken: crypto.randomUUID() });
    await startOwner(db, validator, runtimeId, {
      availableAt: LATER,
      capacityWaitingSince: new Date(0),
    });
    await expectReservations(db, runtimeId, 1);
    await setValidator({ validatorRecycleToken: null });
    await db.delete(taskEffects).where(eq(taskEffects.agentId, String(validator.id)));

    // A process counts as occupancy here, but not on another runtime.
    await setValidator({ pid: 4321 });
    await expectReservations(db, runtimeId, 0);
    const other = await createTestRuntime(db, { accountId: scaffold.accountId });
    await setValidator({ runtimeId: other.runtimeId });
    await expectReservations(db, runtimeId, 1);
  });

  it("reserves for a start waiting on capacity unless its owner already holds a slot", async () => {
    const { db, scaffold, runtimeId } = await emptyRuntime();
    const agent = await insertRuntimeAgent(db, scaffold, runtimeId, "waiting", {});
    await startOwner(db, agent, runtimeId, {
      availableAt: LATER,
      capacityWaitingSince: new Date(0),
    });
    await expectReservations(db, runtimeId, 1);

    const attemptId = crypto.randomUUID();
    await db.insert(forkSpawnAttempts).values({
      attemptId,
      rootAttemptId: attemptId,
      agentId: agent.id,
      taskId: scaffold.taskId,
      runtimeId,
      generation: agent.executionGeneration,
      incarnation: agent.turnIncarnationId ?? "",
      sourceAgentId: agent.id,
      sourceSessionId: "retained-source",
      runtimeCommandId: attemptId,
      repoExpiries: [],
      state: "dispatching",
    });
    await expectReservations(db, runtimeId, 0);
  });

  it("retains blocked, errored and pending-stop processes regardless of state", async () => {
    const { db, scaffold, runtimeId } = await emptyRuntime();
    const contender = await insertRuntimeAgent(db, scaffold, runtimeId, "physical-contender", {});
    const process = await insertRuntimeAgent(db, scaffold, runtimeId, "physical-owner", {
      pid: 321,
      state: "working",
    });
    for (const state of ["blocked", "errored", "unknown"] as const) {
      await db
        .update(agents)
        .set({ state: sql`${state}`, shutdownRequestedAt: new Date() })
        .where(eq(agents.id, process.id));
      await expect(admitUnreserved(db, runtimeId, contender)).rejects.toBeInstanceOf(
        RuntimeCapacityExhaustedError,
      );
    }
    await db.update(agents).set({ pid: null }).where(eq(agents.id, process.id));
    await expect(admitUnreserved(db, runtimeId, contender)).resolves.toBeUndefined();
  });

  it("excludes an exact unsent pid-null live owner from C but keeps its FIFO demand", async () => {
    const { db, scaffold, runtimeId } = await emptyRuntime();
    const agent = await insertRuntimeAgent(db, scaffold, runtimeId, "unsent-live", {
      state: "working",
    });
    await startOwner(db, agent, runtimeId);
    await db.transaction(async (tx) => {
      const runtime = await lockRuntimeCapacity(tx, runtimeId);
      if (!runtime) throw new Error("runtime missing");
      expect(
        await admitRuntimeSlots(tx, {
          runtime,
          candidate: { demandAt: new Date(0), demandOrderId: "first" },
          requiredSlots: 1,
        }),
      ).toBe(true);
      expect(
        await admitRuntimeSlots(tx, {
          runtime,
          candidate: { demandAt: new Date(2000), demandOrderId: "last" },
          requiredSlots: 1,
        }),
      ).toBe(false);
    });
  });

  it("deduplicates a predecessor marker and its own replacement, without releasing it to younger agents", async () => {
    const { db, scaffold, runtimeId } = await emptyRuntime();
    const agent = await insertRuntimeAgent(db, scaffold, runtimeId, "handoff", {
      processUnconfirmedAt: new Date(),
      processUnconfirmedIncarnationId: "predecessor",
    });
    await db
      .update(agents)
      .set({ processUnconfirmedAt: new Date(), processUnconfirmedIncarnationId: "predecessor" })
      .where(eq(agents.id, agent.id));
    const effect = await startOwner(db, agent, runtimeId);
    await db.transaction(async (tx) => {
      const runtime = await lockRuntimeCapacity(tx, runtimeId);
      if (!runtime) throw new Error("runtime missing");
      const candidate = {
        demandAt: effect.demandAt,
        demandOrderId: effect.demandOrderId ?? effect.id,
      };
      expect(await admitRuntimeSlots(tx, { runtime, candidate, requiredSlots: 1 })).toBe(false);
      expect(
        await admitRuntimeSlots(tx, {
          runtime,
          candidate,
          requiredSlots: 1,
          excludedAgentIds: [agent.id],
        }),
      ).toBe(true);
    });
    await db
      .update(taskEffects)
      .set({ state: "ambiguous", dispatchedAt: new Date() })
      .where(eq(taskEffects.id, effect.id));
    const usage = (
      await db.execute<{ count: number }>(
        sql`SELECT count(*)::int AS count FROM agents a WHERE a.runtime_id=${runtimeId} AND ${runtimeCommittedAgentSql(sql`a`, new Date())}`,
      )
    ).rows;
    expect(usage[0]?.count).toBe(1);
  });

  it("ignores gated, stale, present, adopted, unplaced and ineligible-runtime requests as predecessors", async () => {
    const { db, scaffold, runtimeId } = await emptyRuntime();
    const agent = await insertRuntimeAgent(db, scaffold, runtimeId, "request-gates", {
      retryReason: "quota_exceeded",
      retryNotBefore: new Date(Date.now() + 60_000),
    });
    const effect = await startOwner(db, agent, runtimeId, {
      effectKind: "agent_spawn_request",
      target: `${agent.id}:0`,
      agentId: null,
      runtimeId: null,
      executionGeneration: null,
      spawnIncarnationId: null,
      payload: { purpose: "runtime_reconnect", restartBudget: "none" },
    });
    const predecessors = async () =>
      (
        await db.execute<{ count: number }>(
          sql`SELECT ${runtimeReservationCountSql({ runtimeId, dbNow: new Date(), capacity: 1 })} AS count`,
        )
      ).rows[0]?.count;
    expect(await predecessors()).toBe(0);
    await db.transaction(async (tx) => {
      const runtime = await lockRuntimeCapacity(tx, runtimeId);
      if (!runtime) throw new Error("runtime missing");
      expect(
        await admitRuntimeSlots(tx, {
          runtime,
          candidate: { demandAt: new Date(2000), demandOrderId: "younger" },
          requiredSlots: 1,
        }),
      ).toBe(true);
    });
    await db
      .update(agents)
      .set({ retryReason: null, retryNotBefore: null })
      .where(eq(agents.id, agent.id));
    expect(await predecessors()).toBe(1);
    const staleFork = crypto.randomUUID();
    await db.insert(forkSpawnAttempts).values({
      attemptId: staleFork,
      rootAttemptId: staleFork,
      taskId: agent.taskId,
      agentId: agent.id,
      runtimeId,
      generation: 99,
      incarnation: "obsolete-fork",
      sourceAgentId: agent.id,
      sourceSessionId: "obsolete-source",
      runtimeCommandId: staleFork,
      repoExpiries: [],
      state: "waiting_slot",
    });
    expect(await predecessors()).toBe(1);
    await db
      .update(taskEffects)
      .set({ target: `${agent.id}:99` })
      .where(eq(taskEffects.id, effect.id));
    expect(await predecessors()).toBe(0);
    await db
      .update(taskEffects)
      .set({ target: `${agent.id}:0` })
      .where(eq(taskEffects.id, effect.id));
    await db.update(agents).set({ pid: 123 }).where(eq(agents.id, agent.id));
    expect(await predecessors()).toBe(0);
    await db.update(agents).set({ pid: null }).where(eq(agents.id, agent.id));
    const other = await createTestRuntime(db, {
      accountId: scaffold.accountId,
    });
    await db.update(tasks).set({ runtimeId: null }).where(eq(tasks.id, scaffold.taskId));
    await db.update(agents).set({ runtimeId: other.runtimeId }).where(eq(agents.id, agent.id));
    expect(await predecessors()).toBe(0);
    await db.update(agents).set({ runtimeId }).where(eq(agents.id, agent.id));
    const adopted = await startOwner(db, agent, other.runtimeId);
    expect(await predecessors()).toBe(0);
    await db.delete(taskEffects).where(eq(taskEffects.id, adopted.id));
    await db.update(agents).set({ runtimeId: null }).where(eq(agents.id, agent.id));
    expect(await predecessors()).toBe(0);
    await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, scaffold.taskId));
    const foreignAccount = `foreign-${crypto.randomUUID()}`;
    await createTestRuntime(db, { accountId: foreignAccount });
    await db.update(runtimes).set({ accountId: foreignAccount }).where(eq(runtimes.id, runtimeId));
    expect(await predecessors()).toBe(0);
  });

  async function forkDemand(
    db: TestDb,
    scaffold: Awaited<ReturnType<typeof scaffoldTask>>,
    runtimeId: string,
    source: typeof agents.$inferSelect,
    name: string,
    changes: Partial<typeof forkSpawnAttempts.$inferInsert> = {},
  ) {
    const target = await insertRuntimeAgent(db, scaffold, runtimeId, name, {});
    const attemptId = crypto.randomUUID();
    await db.insert(forkSpawnAttempts).values({
      attemptId,
      rootAttemptId: attemptId,
      agentId: target.id,
      taskId: scaffold.taskId,
      runtimeId,
      generation: target.executionGeneration,
      incarnation: target.turnIncarnationId ?? "",
      sourceAgentId: source.id,
      sourceSessionId: "retained-source",
      captureId: attemptId,
      runtimeCommandId: attemptId,
      repoExpiries: [],
      state: "waiting_slot",
      demandAt: new Date(1000),
      demandOrderId: attemptId,
      dueAt: new Date(),
      ...changes,
    });
    return { target, attemptId };
  }
  it("weights a shared rested source once and excludes infeasible forks without losing their FIFO keys", async () => {
    const { db, scaffold, runtimeId } = await emptyRuntime();
    const source = await insertRuntimeAgent(db, scaffold, runtimeId, "shared-source", {});
    const older = await forkDemand(db, scaffold, runtimeId, source, "fork-older", {
      demandOrderId: "a",
    });
    await forkDemand(db, scaffold, runtimeId, source, "fork-younger", { demandOrderId: "b" });
    const count = async (limit: number) =>
      (
        await db.execute<{ count: number }>(
          sql`SELECT ${runtimeReservationCountSql({ runtimeId, dbNow: new Date(), capacity: limit })} AS count`,
        )
      ).rows[0]?.count;
    expect(await count(1)).toBe(0);
    expect(await count(2)).toBe(3);
    await expectReservations(db, runtimeId, 0);
    await db.update(runtimes).set({ maxAgents: 2 }).where(eq(runtimes.id, runtimeId));
    await expectReservations(db, runtimeId, 3);
    const canStart = async (limit: number) =>
      db.transaction(async (tx) => {
        await tx.update(runtimes).set({ maxAgents: limit }).where(eq(runtimes.id, runtimeId));
        const runtime = await lockRuntimeCapacity(tx, runtimeId);
        if (!runtime) throw new Error("runtime missing");
        return admitRuntimeSlots(tx, {
          runtime,
          candidate: { demandAt: new Date(2000), demandOrderId: "unit" },
          requiredSlots: 1,
        });
      });
    expect(await canStart(1)).toBe(true);
    expect(await canStart(2)).toBe(false);
    const [unchanged] = await db
      .select()
      .from(forkSpawnAttempts)
      .where(eq(forkSpawnAttempts.attemptId, older.attemptId));
    expect(unchanged).toMatchObject({
      demandAt: new Date(1000),
      demandOrderId: "a",
      state: "waiting_slot",
    });
    const [requirement] = await db
      .select({ slots: runtimeForkSlotRequirementSql(sql`fork_spawn_attempts`).mapWith(Number) })
      .from(forkSpawnAttempts)
      .where(eq(forkSpawnAttempts.attemptId, older.attemptId));
    expect(requirement?.slots).toBe(2);
    await db.update(agents).set({ pid: 432 }).where(eq(agents.id, source.id));
    expect(await count(2)).toBe(2);
  });
  it("counts a due retained-capture reissue before its first job claim, but respects its retry gate", async () => {
    const { db, scaffold, runtimeId } = await emptyRuntime();
    const source = await insertRuntimeAgent(db, scaffold, runtimeId, "reissue-source", {});
    const { attemptId } = await forkDemand(db, scaffold, runtimeId, source, "reissue-target", {
      state: "reissue_pending",
      reissued: true,
      dueAt: new Date(1000),
      retryNotBefore: new Date(Date.now() + 60_000),
    });
    const count = async () =>
      (
        await db.execute<{ count: number }>(
          sql`SELECT ${runtimeReservationCountSql({ runtimeId, dbNow: new Date(), capacity: 1 })} AS count`,
        )
      ).rows[0]?.count;
    expect(await count()).toBe(0);
    await db
      .update(forkSpawnAttempts)
      .set({ retryNotBefore: null })
      .where(eq(forkSpawnAttempts.attemptId, attemptId));
    expect(await count()).toBe(1);
    await db
      .update(forkSpawnAttempts)
      .set({ dueAt: null, claimToken: "leased", claimUntil: new Date(Date.now() + 60_000) })
      .where(eq(forkSpawnAttempts.attemptId, attemptId));
    expect(await count()).toBe(1);
  });

  it("does not let a capacity marker bypass a genuine failure retry gate", async () => {
    const { db, scaffold, runtimeId } = await emptyRuntime();
    const agent = await insertRuntimeAgent(db, scaffold, runtimeId, "retry-gate", {});
    const effect = await startOwner(db, agent, runtimeId, {
      capacityWaitingSince: new Date(0),
      availableAt: new Date(Date.now() + 60_000),
      retryNotBefore: new Date(Date.now() + 30_000),
    });
    const count = async () =>
      (
        await db.execute<{ count: number }>(
          sql`SELECT ${runtimeReservationCountSql({ runtimeId, dbNow: new Date(), capacity: 1 })} AS count`,
        )
      ).rows[0]?.count;
    expect(await count()).toBe(0);
    await db.update(taskEffects).set({ retryNotBefore: null }).where(eq(taskEffects.id, effect.id));
    expect(await count()).toBe(1);
  });

  it("releases capacity backstops immediately after exact process exit, not a state-only change", async () => {
    const { db, scaffold, runtimeId } = await emptyRuntime();
    const process = await insertRuntimeAgent(db, scaffold, runtimeId, "exit-owner", {
      pid: 323,
      state: "working",
    });
    const waiting = await insertRuntimeAgent(db, scaffold, runtimeId, "exit-waiting", {});
    const effect = await startOwner(db, waiting, runtimeId, {
      capacityWaitingSince: new Date(),
      availableAt: new Date(Date.now() + 60_000),
    });
    await db.transaction((tx) =>
      appendAndProjectAgentLifecycle(tx, {
        taskId: process.taskId,
        agentId: process.id,
        previousLifecycleEventId: process.lastLifecycleEventId,
        dedupeKey: "slot-release:state",
        source: "runtime",
        payload: {
          type: "AgentLifecycleStateChanged",
          agentId: process.id,
          runtimeId,
          executionGeneration: process.executionGeneration,
          spawnIncarnationId: process.turnIncarnationId ?? "",
          turnEpoch: process.turnEpoch + 1,
          state: "errored",
        },
      }),
    );
    const [held] = await db.select().from(agents).where(eq(agents.id, process.id));
    expect(
      (
        await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id))
      )[0]?.availableAt.getTime(),
    ).toBeGreaterThan(Date.now() + 50_000);
    await db.transaction((tx) =>
      appendAndProjectAgentLifecycle(tx, {
        taskId: process.taskId,
        agentId: process.id,
        previousLifecycleEventId: held?.lastLifecycleEventId ?? null,
        dedupeKey: "slot-release:exit",
        source: "runtime",
        payload: {
          type: "AgentLifecycleExited",
          agentId: process.id,
          runtimeId,
          executionGeneration: process.executionGeneration,
          spawnIncarnationId: process.turnIncarnationId ?? "",
          exitCode: 0,
          signal: null,
          reason: "stopped",
        },
      }),
    );
    expect(
      (
        await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id))
      )[0]?.availableAt.getTime(),
    ).toBeLessThanOrEqual(Date.now());
  });

  it("admits an unsent owner only while a physical runtime slot is free", async () => {
    const { db, scaffold, runtimeId } = await setup();
    await expect(admitUnreserved(db, runtimeId, scaffold.coordinator)).resolves.toBeUndefined();
    await insertRuntimeAgent(db, scaffold, runtimeId, "occupying-process", { state: "working" });
    await expect(admitUnreserved(db, runtimeId, scaffold.coordinator)).rejects.toBeInstanceOf(
      RuntimeCapacityExhaustedError,
    );
  });

  it("counts a dispatching fork once even before its process state materializes", async () => {
    const { db, scaffold, runtimeId } = await emptyRuntime();
    const destination = await insertRuntimeAgent(db, scaffold, runtimeId, "fork-reservation", {});
    const attemptId = crypto.randomUUID();
    await db.insert(forkSpawnAttempts).values({
      attemptId,
      rootAttemptId: attemptId,
      taskId: scaffold.taskId,
      agentId: destination.id,
      runtimeId,
      generation: destination.executionGeneration,
      incarnation: destination.turnIncarnationId ?? "fork-incarnation",
      repoExpiries: [],
      sourceSessionId: "source-session",
      sourceAgentId: scaffold.coordinator.id,
      runtimeCommandId: crypto.randomUUID(),
      state: "dispatching",
    });
    const [usage] = (
      await db.execute<{ count: number }>(
        sql`SELECT count(*)::int AS count FROM agents a WHERE a.runtime_id=${runtimeId} AND ${runtimeCommittedAgentSql(sql`a`, new Date())}`,
      )
    ).rows;
    expect(usage?.count).toBe(1);
  });

  it("bulk admission counts demand, excludes its exact own agents, and accepts null-limit hosts under the default ceiling", async () => {
    const { db, scaffold, runtimeId } = await emptyRuntime();
    const owner = await insertRuntimeAgent(db, scaffold, runtimeId, "bulk-owner", {
      state: "working",
    });
    const waiting = await insertRuntimeAgent(db, scaffold, runtimeId, "bulk-waiting", {});
    await startOwner(db, waiting, runtimeId);
    const reserve = (ids: number[]) =>
      db.transaction((tx) => reserveRuntimeSlotsAllOrNothing(tx, [{ runtimeId, agentIds: ids }]));
    expect(await reserve([owner.id, waiting.id])).toMatchObject({
      ok: false,
      reason: "exceeds_limit",
      requested: 2,
    });
    expect(await reserve([owner.id])).toMatchObject({
      ok: false,
      reason: "insufficient_slots",
      free: 0,
    });
    await db.update(runtimes).set({ maxAgents: 2 }).where(eq(runtimes.id, runtimeId));
    expect(await reserve([owner.id, waiting.id])).toEqual({ ok: true });
    await db.update(runtimes).set({ maxAgents: null }).where(eq(runtimes.id, runtimeId));
    expect(await reserve([owner.id, waiting.id, 10001])).toEqual({ ok: true });
  });

  it("enforces the shared default ceiling on a host with no persisted limit", async () => {
    const { db, scaffold, runtimeId } = await emptyRuntime();
    await db.update(runtimes).set({ maxAgents: null }).where(eq(runtimes.id, runtimeId));
    await occupyRuntimeSlots(db, scaffold, runtimeId, MAX_RUNTIME_AGENTS - 1);
    const slotAdmission = () =>
      db.transaction(async (tx) => {
        const runtime = await lockRuntimeCapacity(tx, runtimeId);
        if (!runtime) throw new Error("runtime missing");
        return admitRuntimeSlots(tx, {
          runtime,
          candidate: { demandAt: new Date(), demandOrderId: "default-ceiling" },
          requiredSlots: 1,
        });
      });
    const reserve = () =>
      db.transaction((tx) =>
        reserveRuntimeSlotsAllOrNothing(tx, [{ runtimeId, agentIds: [scaffold.coordinator.id] }]),
      );
    await expect(admitUnreserved(db, runtimeId, scaffold.coordinator)).resolves.toBeUndefined();
    expect(await slotAdmission()).toBe(true);
    expect(await reserve()).toEqual({ ok: true });

    await occupyRuntimeSlots(db, scaffold, runtimeId, 1, "last-occupant");
    await expect(admitUnreserved(db, runtimeId, scaffold.coordinator)).rejects.toBeInstanceOf(
      RuntimeCapacityExhaustedError,
    );
    expect(await slotAdmission()).toBe(false);
    expect(await reserve()).toMatchObject({ ok: false, reason: "insufficient_slots", free: 0 });
  });

  it("admits through the exact read when paused demand makes the default-ceiling bound fail", async () => {
    const { db, scaffold, runtimeId } = await emptyRuntime();
    await db.update(runtimes).set({ maxAgents: null }).where(eq(runtimes.id, runtimeId));
    const [paused] = await db
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.slug, "signal-capacity-reserved"));
    if (!paused) throw new Error("paused task missing");
    await db
      .update(taskStates)
      .set({ pausedAt: new Date(), pausedBy: scaffold.userId })
      .where(eq(taskStates.taskId, paused.id));
    const owners = await db
      .insert(agents)
      .values(
        Array.from({ length: MAX_RUNTIME_AGENTS }, (_, index) => ({
          taskId: paused.id,
          runtimeId,
          roleId: scaffold.workerRoleId,
          state: "unknown" as const,
          agentConfig: { type: "claude" as const, model: "sonnet" },
          worktreePath: `/paused-${String(index)}`,
          branchName: `paused-${String(index)}`,
          wireName: `paused-${String(index)}`,
          turnIncarnationId: crypto.randomUUID(),
        })),
      )
      .returning();
    await db.insert(taskEffects).values(
      owners.map((owner) => ({
        id: crypto.randomUUID(),
        taskId: owner.taskId,
        effectKind: "runtime_spawn" as const,
        target: String(owner.id),
        agentId: String(owner.id),
        runtimeId,
        executionGeneration: owner.executionGeneration,
        spawnIncarnationId: owner.turnIncarnationId,
        originCycle: 1,
      })),
    );
    const runtime = { id: runtimeId, maxAgents: null };
    expect(await readRuntimeOccupancyUpperBound(db, { runtime })).toBeGreaterThanOrEqual(
      MAX_RUNTIME_AGENTS,
    );
    expect(await runtimeOccupancyWithinBound(db, { runtime, requested: 1 })).toBe(false);
    await expect(admitUnreserved(db, runtimeId, scaffold.coordinator)).resolves.toBeUndefined();

    await occupyRuntimeSlots(db, scaffold, runtimeId, MAX_RUNTIME_AGENTS);
    await expect(admitUnreserved(db, runtimeId, scaffold.coordinator)).rejects.toBeInstanceOf(
      RuntimeCapacityExhaustedError,
    );
  });

  it("wakes a capacity waiter on a host with no persisted limit only after a default slot frees", async () => {
    const { db, scaffold, runtimeId } = await emptyRuntime();
    await db.update(runtimes).set({ maxAgents: null }).where(eq(runtimes.id, runtimeId));
    await occupyRuntimeSlots(db, scaffold, runtimeId, MAX_RUNTIME_AGENTS);
    const waiting = await insertRuntimeAgent(db, scaffold, runtimeId, "default-waiting", {});
    const effect = await startOwner(db, waiting, runtimeId, {
      capacityWaitingSince: new Date(),
      availableAt: new Date(Date.now() + 60_000),
    });
    const availableAt = async () =>
      (
        await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id))
      )[0]?.availableAt.getTime() ?? 0;

    await db.transaction((tx) => wakeRuntimeSlotWaiters(tx, runtimeId));
    expect(await availableAt()).toBeGreaterThan(Date.now() + 50_000);

    await db
      .update(agents)
      .set({ pid: null, state: "unknown" })
      .where(and(eq(agents.runtimeId, runtimeId), eq(agents.wireName, "occupant-0")));
    await db.transaction((tx) => wakeRuntimeSlotWaiters(tx, runtimeId));
    expect(await availableAt()).toBeLessThanOrEqual(Date.now());
  });
});
