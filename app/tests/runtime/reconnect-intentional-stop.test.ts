import { ulid } from "ulid";
import { scaffoldTask } from "../helpers/fixtures";
import {
  appendAndProjectAgentLifecycle,
  verifyAgentLifecycleProjection,
} from "@/server/lifecycle/projector";
import { pauseTaskExecution, settlePauseStopProofInTransaction } from "@/server/engine/task-pause";
import { insertPendingAgentInput } from "@/server/engine/pending-input-insert";
import { lockLifecycleTaskPrefixState } from "@/server/lifecycle/owner-locks";
import { armRuntimeProcessingFailure } from "@/server/runtime/runtime-processing-failure";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { IDLE_AGENT_PROCESS_TTL_MS } from "@/server/engine/idle-agent-rest";
import { runtimeCommittedAgentIdsSql } from "@/server/task-state/runtime-occupancy-sql";
import {
  activeAgentsSignal,
  testSignalContext,
  TEST_EXECUTION_IDENTITY,
  TEST_SPAWN_INCARNATION_ID,
  TEST_STREAM_EPOCH,
} from "../helpers/runtime-signal";
/**
 * `ActiveAgents` reconnect reconciliation vs a deliberately-stopped agent
 * (`runtime/signals.ts`).
 *
 * The snapshot loop restores every listed agent to the runtime's reported state
 * and spreads `CLEARED_INTENTIONAL_STOP`. For a RETIRED worker (`stop_agent` on
 * a dead row, UI Stop) whose process outlived a transient WS drop, that would
 * bring back a live agent whose assignment was already cancelled — work nobody
 * is waiting for, on a row the control plane deliberately buried. Such rows must
 * instead be re-stopped and kept `unknown`.
 *
 * The dormancy park is the documented exception: it relies on the resurrection
 * to un-park a conversation whose best-effort stop was skipped while the runtime
 * was disconnected.
 *
 * A closed task is the sibling case, and a harsher one: the closed phase admits
 * only harmless projections, so proposing the resurrection does not merely lose
 * an update, it throws out of the whole snapshot transaction — and the runtime
 * replays that same snapshot on every reconnect, so the throw becomes a
 * permanent reconnect loop.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { removalPending } from "@/server/engine/agent-data-removal-state";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { createTestRuntime, seedWorkflowWithTwoAgents } from "../helpers/runtime-fixtures";
import {
  agents,
  runtimes,
  runtimeStateStreamCursors,
  taskEffects,
  taskStates,
  tasks,
  taskAgentResumeOwners,
  pendingAgentInputs,
  events,
  forkSpawnAttempts,
  todos,
} from "@/server/db/schema";
import { FORK_SETUP_FAILED_STOP_REASON } from "@/server/db/lifecycle";
import {
  registerStubRuntimeSocket,
  resetRuntimeConnectionsForTests,
} from "@/server/runtime/connection";
import type { RuntimeCommandBody, RuntimeSignal } from "@/server/runtime/protocol";
import type { RuntimeSignalContext } from "@/server/runtime/connection";
import { sweepIdleAgentProcesses } from "@/server/engine/idle-agent-park";
import { DORMANCY_PARK_STOP_REASON } from "@/server/engine/dormancy-wake";

vi.mock("@/server/runtime/commands", async () => {
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  const actual = await vi.importActual<typeof import("@/server/runtime/commands")>(
    "@/server/runtime/commands",
  );
  return {
    ...actual,
    sendRuntimeCommand: checkedRuntimeCommandMock(acceptRuntimeCommand),
  };
});

vi.mock("@/server/runtime/connection", async () => {
  const actual = await vi.importActual<typeof import("@/server/runtime/connection")>(
    "@/server/runtime/connection",
  );
  return { ...actual, isRuntimeConnected: vi.fn(() => true) };
});

vi.mock("@/server/ui/hub", async (original) => {
  const actual = await original<typeof import("@/server/ui/hub")>();
  return { ...actual, publishUiTaskEvent: vi.fn(actual.publishUiTaskEvent) };
});

import { connectTestRuntime } from "../helpers/runtime-fixtures";
import {
  readPauseAgent,
  readPauseTaskState,
  seedPauseFixture,
  provePauseFixtureStop,
  pauseMatrix,
} from "../helpers/pause-fixtures";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { publishUiTaskEvent } from "@/server/ui/hub";

function fakeCtx(
  runtimeId: string,
  authority: ReturnType<typeof registerStubRuntimeSocket>,
): RuntimeSignalContext {
  return testSignalContext({
    runtimeId,
    connectionId: authority.connectionId,
    sessionAuthority: authority,
    acceptHandshake: () => {
      throw new Error("acceptHandshake should not be called on ActiveAgents");
    },
  });
}

function stopCommandsFor(agentId: number): Extract<RuntimeCommandBody, { type: "StopAgent" }>[] {
  return vi
    .mocked(sendRuntimeCommand)
    .mock.calls.map(([, cmd]) => cmd)
    .filter(
      (cmd): cmd is Extract<RuntimeCommandBody, { type: "StopAgent" }> => cmd.type === "StopAgent",
    )
    .filter((cmd) => cmd.agentId === String(agentId));
}

beforeEach(() => {
  resetRuntimeConnectionsForTests();
  vi.clearAllMocks();
  process.env.VITEST = "true";
  process.env.MCP_SESSION_JWT_SECRET = "test-mcp-jwt-secret-min-16-chars!!";
  process.env.UNC_PUBLIC_URL = "http://127.0.0.1:3000";
});

async function setupConnectedRuntime(db: Awaited<ReturnType<typeof createTestDatabase>>["db"]) {
  const accountId = crypto.randomUUID();
  const { runtimeId } = await createTestRuntime(db, { accountId: accountId });
  await db.update(runtimes).set({ status: "connected" }).where(eq(runtimes.id, runtimeId));
  const {
    workerAgentId,
    taskId,
    accountId: taskAccountId,
  } = await seedWorkflowWithTwoAgents(db, {
    workerRuntimeId: runtimeId,
    coordinatorRuntimeId: runtimeId,
    executionIdentity: TEST_EXECUTION_IDENTITY,
  });
  const authority = registerStubRuntimeSocket(runtimeId);
  await db
    .update(runtimes)
    .set({
      accountId: taskAccountId,
      activeConnectionId: authority.connectionId,
      activeConnectionSeq: authority.activeConnectionSeq,
    })
    .where(eq(runtimes.id, runtimeId));
  await db
    .update(taskStates)
    .set({ phase: "execute", phaseChangedAt: new Date() })
    .where(eq(taskStates.taskId, taskId));
  return { runtimeId, workerAgentId, authority, taskId };
}

/**
 * Park the worker for idle TTL while the runtime is connected, then age the
 * task's activity clock. Returns the aged instant.
 */
async function parkWorkerAndAgeTask(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  setup: Awaited<ReturnType<typeof setupConnectedRuntime>> & { coordinatorAgentId: number },
): Promise<Date> {
  const { handleRuntimeSignal } = await import("@/server/runtime/signals");
  await handleRuntimeSignal(
    activeAgentsSignal(
      [
        // A busy coordinator keeps the sweep to the worker alone.
        {
          agentId: String(setup.coordinatorAgentId),
          state: "working",
          pid: 41,
          worktreePath: "/w1",
        },
        { agentId: String(setup.workerAgentId), state: "idle", pid: 42, worktreePath: "/w2" },
      ],
      setup.authority.connectionId,
    ),
    fakeCtx(setup.runtimeId, setup.authority),
  );
  const [worker] = await db.select().from(agents).where(eq(agents.id, setup.workerAgentId));
  if (!worker?.runtimeIdleSince) throw new Error("snapshot did not establish idle time");
  const parked = await sweepIdleAgentProcesses(
    new Date(worker.runtimeIdleSince.getTime() + IDLE_AGENT_PROCESS_TTL_MS),
    { db, isRuntimeConnected: () => true, dispatch: () => Promise.resolve() },
  );
  expect(parked.parkedAgentIds).toEqual([setup.workerAgentId]);
  const aged = new Date(Date.now() - 60 * 60 * 1000);
  await db.update(tasks).set({ updatedAt: aged }).where(eq(tasks.id, setup.taskId));
  return aged;
}

describe("ActiveAgents reconciliation — intentionally stopped agents", () => {
  it("accepts repeated absent pause-stop snapshots and replays the exact projection", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldTask(db, {
        taskStatus: "running",
        withWorker: false,
        coordinatorState: "unknown",
      });
      const { runtimeId } = await createTestRuntime(db, { accountId: f.accountId });
      await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, f.taskId));
      const id = f.coordinator.id;
      const [agent] = await db.select().from(agents).where(eq(agents.id, id));
      if (!agent) throw new Error("agent missing");
      const incarnation = crypto.randomUUID();
      const identity = {
        agentId: id,
        runtimeId,
        executionGeneration: agent.executionGeneration + 1,
        spawnIncarnationId: incarnation,
      };
      await db.transaction(async (tx) => {
        const requested = await appendAndProjectAgentLifecycle(tx, {
          taskId: f.taskId,
          agentId: id,
          previousLifecycleEventId: agent.lastLifecycleEventId,
          source: "system",
          dedupeKey: "pause-regression-request",
          payload: { type: "AgentLifecycleSpawnRequested", ...identity },
        });
        await appendAndProjectAgentLifecycle(tx, {
          taskId: f.taskId,
          agentId: id,
          previousLifecycleEventId: requested.event.id,
          source: "runtime",
          dedupeKey: "pause-regression-start",
          payload: { type: "AgentLifecycleSpawned", ...identity, pid: 42, turnEpoch: 0 },
        });
        await insertPendingAgentInput(
          tx,
          {
            taskId: f.taskId,
            targetAgentId: id,
            id: ulid(),
            payload: "retained chat",
            kind: "user_chat",
          },
          { emit: { kind: "user_chat" } },
        );
      });
      await pauseTaskExecution(db, {
        taskId: f.taskId,
        userId: f.userId,
        commandId: "pause-regression",
      });
      const [pausedAgent] = await db.select().from(agents).where(eq(agents.id, id));
      const [owner] = await db
        .select()
        .from(taskAgentResumeOwners)
        .where(eq(taskAgentResumeOwners.agentId, id));
      if (!pausedAgent || !owner) throw new Error("pause owner missing");
      await db.transaction(async (tx) => {
        await tx.select().from(agents).where(eq(agents.id, id)).for("update");
        const exited = await appendAndProjectAgentLifecycle(tx, {
          taskId: f.taskId,
          agentId: id,
          previousLifecycleEventId: pausedAgent.lastLifecycleEventId,
          dedupeKey: "pause-regression-exit",
          source: "runtime",
          subjectAlreadyLocked: true,
          payload: {
            type: "AgentLifecycleExited",
            ...identity,
            exitCode: 0,
            signal: null,
            reason: "stopped",
          },
        });
        await settlePauseStopProofInTransaction(
          tx,
          { resumeOwnerId: owner.id, ...identity },
          { kind: "exited", id: exited.event.id },
        );
      });
      const [stopped] = await db.select().from(agents).where(eq(agents.id, id));
      expect(stopped).toMatchObject({
        state: "unknown",
        pid: null,
        stopReason: "task_paused",
        processUnconfirmedAt: null,
      });
      expect(stopped?.stoppedAt).toBeInstanceOf(Date);
      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      for (const sequence of [1, 2]) {
        const authority = registerStubRuntimeSocket(runtimeId);
        await db
          .update(runtimes)
          .set({
            status: "connected",
            activeConnectionId: authority.connectionId,
            activeConnectionSeq: authority.activeConnectionSeq,
          })
          .where(eq(runtimes.id, runtimeId));
        await handleRuntimeSignal(
          activeAgentsSignal([], authority.connectionId, {
            streamEpoch: TEST_STREAM_EPOCH,
            stateSequenceHighWater: sequence,
          }),
          fakeCtx(runtimeId, authority),
        );
        const [cursor] = await db
          .select()
          .from(runtimeStateStreamCursors)
          .where(eq(runtimeStateStreamCursors.runtimeId, runtimeId));
        expect(cursor?.snapshotSequence).toBe(sequence);
        await db.transaction((tx) => verifyAgentLifecycleProjection(tx, f.taskId, id));
      }
      const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, f.taskId));
      expect(state?.phase).toBe("execute");
      expect(state?.pausedAt).toBeInstanceOf(Date);
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.targetAgentId, id)),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("scheduler-claimed processing failure closes the task and arms the exact non-live reported stop", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldTask(db, {
        taskStatus: "running",
        coordinatorState: "unknown",
        workerState: "unknown",
      });
      const { runtimeId } = await createTestRuntime(db, { accountId: f.accountId });
      if (!f.worker) throw new Error("worker missing");
      const [agent] = await db.select().from(agents).where(eq(agents.id, f.worker.id));
      if (!agent) throw new Error("agent missing");
      const executionGeneration = agent.executionGeneration + 1;
      const spawnIncarnationId = crypto.randomUUID();
      const identity = { agentId: agent.id, runtimeId, executionGeneration, spawnIncarnationId };
      const armed = await db.transaction(async (tx) => {
        const prefix = await lockLifecycleTaskPrefixState(tx, f.taskId);
        if (!prefix?.state) throw new Error("task state missing");
        const request = await appendAndProjectAgentLifecycle(tx, {
          taskId: f.taskId,
          agentId: agent.id,
          previousLifecycleEventId: agent.lastLifecycleEventId,
          source: "system",
          dedupeKey: "failure-request",
          payload: { type: "AgentLifecycleSpawnRequested", ...identity },
        });
        await appendAndProjectAgentLifecycle(tx, {
          taskId: f.taskId,
          agentId: agent.id,
          previousLifecycleEventId: request.event.id,
          source: "runtime",
          dedupeKey: "failure-exit",
          payload: {
            type: "AgentLifecycleExited",
            ...identity,
            exitCode: 0,
            signal: null,
            reason: "stopped",
          },
        });
        return armRuntimeProcessingFailure(tx, {
          taskId: f.taskId,
          originCycle: prefix.state.cycle,
          signalId: crypto.randomUUID(),
          code: "snapshot_task_group_skipped",
          stage: "observation_reduction",
          agentId: agent.id,
          reportedProcesses: [identity],
        });
      });
      expect(armed.armed).toBe(true);
      if (!armed.armed) throw new Error("effect not armed");
      await runEffectSweep(db, {
        kinds: ["runtime_processing_failure"],
        effectIds: [armed.effectId],
      });
      const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, f.taskId));
      expect(state).toMatchObject({
        phase: "closed",
        outcome: "error",
        closureCause: "runtime",
      });
      const stops = await db
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, f.taskId),
            eq(taskEffects.effectKind, "runtime_stop"),
            eq(taskEffects.target, String(agent.id)),
          ),
        );
      expect(stops).toHaveLength(1);
      expect(stops[0]).toMatchObject({ runtimeId, executionGeneration, spawnIncarnationId });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["present", "absent", "historical"] as const)(
    "retains pause proof and input ownership across current snapshot: %s",
    async (observation) => {
      const present = observation !== "absent";
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await setupConnectedRuntime(db);
        const ownerId = crypto.randomUUID();
        const stopId = crypto.randomUUID();
        const [worker] = await db.select().from(agents).where(eq(agents.id, f.workerAgentId));
        if (!worker?.turnIncarnationId) throw new Error("Missing worker identity");
        await db
          .update(agents)
          .set({
            intentionalStopAt: new Date(),
            stopReason: "task_paused",
            state: "unknown",
            pid: null,
            processUnconfirmedAt: new Date(),
            processUnconfirmedIncarnationId: worker.turnIncarnationId,
          })
          .where(eq(agents.id, worker.id));
        await db.insert(taskAgentResumeOwners).values({
          id: ownerId,
          agentId: worker.id,
          taskId: f.taskId,
          runtimeId: f.runtimeId,
          mode: "continue",
          state: "admitted",
          predecessorExecutionGeneration: worker.executionGeneration,
          predecessorSpawnIncarnationId: worker.turnIncarnationId,
          stopEffectId: stopId,
          demandOrderId: ownerId,
          continueNotificationId: `pause-continue:${ownerId}`,
          admittedAt: new Date(),
          admittedCommandId: ownerId,
        });
        await db.insert(taskEffects).values({
          id: stopId,
          taskId: f.taskId,
          effectKind: "runtime_stop",
          target: String(worker.id),
          agentId: String(worker.id),
          runtimeId: f.runtimeId,
          executionGeneration: worker.executionGeneration,
          spawnIncarnationId: worker.turnIncarnationId,
          originCycle: 0,
          state: "ambiguous",
          attemptState: "dispatched",
          dispatchedAt: new Date(),
          dispatchConnectionSeq: f.authority.activeConnectionSeq,
          dispatchInstanceId: "same-process",
          payload: {
            reason: "task paused by user",
            taskPause: { resumeOwnerId: ownerId, pauseEventId: ownerId },
          },
        });
        await db.insert(pendingAgentInputs).values({
          id: crypto.randomUUID(),
          taskId: f.taskId,
          targetAgentId: worker.id,
          kind: "review_notice",
          payload: "Keep owed input",
        });
        if (observation === "historical") {
          await db
            .update(agents)
            .set({
              executionGeneration: worker.executionGeneration + 1,
              turnIncarnationId: crypto.randomUUID(),
              state: "working",
              pid: 99,
            })
            .where(eq(agents.id, worker.id));
        }
        const { handleRuntimeSignal } = await import("@/server/runtime/signals");
        await handleRuntimeSignal(
          activeAgentsSignal(
            present ? [{ agentId: String(worker.id), state: "idle", pid: 42 }] : [],
            f.authority.connectionId,
          ),
          fakeCtx(f.runtimeId, f.authority),
        );
        expect(
          (
            await db
              .select()
              .from(taskAgentResumeOwners)
              .where(eq(taskAgentResumeOwners.id, ownerId))
          )[0]?.stopProvenAt,
        ).toBeNull();
        expect(
          (
            await db
              .select()
              .from(pendingAgentInputs)
              .where(eq(pendingAgentInputs.targetAgentId, worker.id))
          )[0],
        ).toMatchObject({ payload: "Keep owed input", dispatchClaimedAt: null });
        const occupied = await db.execute<{ id: number }>(
          runtimeCommittedAgentIdsSql({ runtimeId: f.runtimeId }),
        );
        expect(occupied.rows.map((row) => row.id)).toContain(worker.id);
        expect(
          (await db.select().from(taskEffects).where(eq(taskEffects.id, stopId)))[0]?.state,
        ).toBe(present ? "pending" : "ambiguous");
        if (observation === "historical") {
          expect((await db.select().from(agents).where(eq(agents.id, worker.id)))[0]).toMatchObject(
            { executionGeneration: worker.executionGeneration + 1, state: "working", pid: 99 },
          );
          expect(await removalPending(db, f.runtimeId, worker.id)).toBeUndefined();
          expect(
            vi
              .mocked(sendRuntimeCommand)
              .mock.calls.filter(
                ([, cmd]) => cmd.type === "RemoveCheckout" || cmd.type === "RemoveAgent",
              ),
          ).toEqual([]);
          expect(vi.mocked(sendRuntimeCommand).mock.calls.map(([, cmd]) => cmd.type)).not.toContain(
            "StopAgent",
          );
        }
        expect(
          vi
            .mocked(sendRuntimeCommand)
            .mock.calls.filter(([, cmd]) => cmd.type === "SendInput" || cmd.type === "SpawnAgent"),
        ).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("settles the exact observed successor from a current snapshot without requiring an open spawn effect", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await setupConnectedRuntime(db);
      const [worker] = await db.select().from(agents).where(eq(agents.id, f.workerAgentId));
      if (!worker?.turnIncarnationId) throw new Error("Missing worker identity");
      const ownerId = crypto.randomUUID();
      await db
        .update(agents)
        .set({ state: "unknown", pid: null, intentionalStopAt: null, stopReason: null })
        .where(eq(agents.id, worker.id));
      await db.insert(taskAgentResumeOwners).values({
        id: ownerId,
        agentId: worker.id,
        taskId: f.taskId,
        runtimeId: f.runtimeId,
        mode: "continue",
        state: "launching",
        predecessorExecutionGeneration: 0,
        predecessorSpawnIncarnationId: crypto.randomUUID(),
        stopProvenAt: new Date(),
        stopProofId: ownerId,
        successorExecutionGeneration: worker.executionGeneration,
        successorSpawnIncarnationId: worker.turnIncarnationId,
        launchEffectId: ownerId,
        demandOrderId: ownerId,
        continueNotificationId: `pause-continue:${ownerId}`,
        admittedAt: new Date(),
        admittedCommandId: ownerId,
      });
      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      await handleRuntimeSignal(
        activeAgentsSignal(
          [{ agentId: String(worker.id), state: "working", pid: 42 }],
          f.authority.connectionId,
        ),
        fakeCtx(f.runtimeId, f.authority),
      );
      expect(
        await db.select().from(taskAgentResumeOwners).where(eq(taskAgentResumeOwners.id, ownerId)),
      ).toEqual([]);
      expect((await db.select().from(agents).where(eq(agents.id, worker.id)))[0]?.pid).toBe(42);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps a retired agent buried and re-fires StopAgent when the runtime still lists it alive", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId, workerAgentId, authority } = await setupConnectedRuntime(db);
      const stoppedAt = new Date();
      await db
        .update(agents)
        .set({ state: "unknown", pid: null, intentionalStopAt: stoppedAt, stopReason: "retired" })
        .where(eq(agents.id, workerAgentId));

      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      const signal: RuntimeSignal = activeAgentsSignal(
        [{ agentId: String(workerAgentId), state: "working", pid: 42, worktreePath: "/w2" }],
        authority.connectionId,
      );
      await handleRuntimeSignal(signal, fakeCtx(runtimeId, authority));

      const row = (await db.select().from(agents).where(eq(agents.id, workerAgentId)).limit(1))[0];
      expect(row?.state).toBe("unknown");
      expect(row?.pid).toBeNull();
      expect(row?.intentionalStopAt).not.toBeNull();
      expect(row?.stopReason).toBe("retired");
      expect(stopCommandsFor(workerAgentId)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("reasserts dormancy stop when an idle runtime listing lacks unpark authority", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId, workerAgentId, authority } = await setupConnectedRuntime(db);
      await db
        .update(agents)
        .set({
          state: "unknown",
          pid: null,
          intentionalStopAt: new Date(),
          stopReason: DORMANCY_PARK_STOP_REASON,
        })
        .where(eq(agents.id, workerAgentId));

      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      const signal: RuntimeSignal = activeAgentsSignal(
        [{ agentId: String(workerAgentId), state: "idle", pid: 7, worktreePath: "/w2" }],
        authority.connectionId,
      );
      await handleRuntimeSignal(signal, fakeCtx(runtimeId, authority));

      const row = (await db.select().from(agents).where(eq(agents.id, workerAgentId)).limit(1))[0];
      expect(row?.state).toBe("unknown");
      expect(row?.pid).toBeNull();
      expect(row?.intentionalStopAt).not.toBeNull();
      expect(row?.stopReason).toBe(DORMANCY_PARK_STOP_REASON);
      expect(stopCommandsFor(workerAgentId)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("ActiveAgents reconciliation — agents left over on a closed task", () => {
  it("stops the stray agent instead of aborting the snapshot", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId, workerAgentId, authority, taskId } = await setupConnectedRuntime(db);
      await db
        .update(agents)
        .set({ state: "unknown", pid: null })
        .where(eq(agents.id, workerAgentId));
      await db
        .update(taskStates)
        .set({
          phase: "closed",
          phaseChangedAt: new Date(),
          finishedAt: new Date(),
          outcome: "success",
          closureCause: "agent",
        })
        .where(eq(taskStates.taskId, taskId));

      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      const signal: RuntimeSignal = activeAgentsSignal(
        [{ agentId: String(workerAgentId), state: "working", pid: 42, worktreePath: "/w2" }],
        authority.connectionId,
      );
      // The regression: this rejected the resurrection with
      // IllegalTaskPhaseTransitionError, which closed the socket.
      await expect(
        handleRuntimeSignal(signal, fakeCtx(runtimeId, authority)),
      ).resolves.not.toThrow();

      const row = (await db.select().from(agents).where(eq(agents.id, workerAgentId)).limit(1))[0];
      expect(row?.state).toBe("unknown");
      expect(row?.pid).toBeNull();
      expect(stopCommandsFor(workerAgentId)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("ActiveAgents reconciliation — fork attempts that never settled", () => {
  // `fork_agent` commits a claimed fork as `working` with its attempt marker
  // before SpawnAgent, and clears the marker only once the capture settles. A
  // marker with no intentional stop therefore means the app lost the attempt
  // (it restarted between commit and capture). The fork must end as a failed
  // fork; restarting it would run a plain worker without the copied context.
  async function seedUnfinishedFork(db: Awaited<ReturnType<typeof createTestDatabase>>["db"]) {
    const fixture = await setupConnectedRuntime(db);
    const [worker] = await db
      .update(agents)
      .set({
        state: "working",
        pid: null,
        forkCleanupAttemptId: "fork-attempt-1",
        intentionalStopAt: null,
        stopReason: null,
      })
      .where(eq(agents.id, fixture.workerAgentId))
      .returning();
    const [source] = await db
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.taskId, fixture.taskId), eq(agents.wireName, "coordinator")));
    if (!worker?.turnIncarnationId || !source) throw new Error("fork owners missing");
    await db.insert(forkSpawnAttempts).values({
      attemptId: "fork-attempt-1",
      rootAttemptId: "fork-attempt-1",
      taskId: fixture.taskId,
      agentId: worker.id,
      runtimeId: fixture.runtimeId,
      generation: worker.executionGeneration,
      incarnation: worker.turnIncarnationId,
      repoExpiries: [],
      sourceSessionId: "source-session",
      sourceAgentId: source.id,
      runtimeCommandId: crypto.randomUUID(),
      state: "dispatching",
      claimToken: crypto.randomUUID(),
      claimUntil: new Date(Date.now() + 60_000),
    });
    return fixture;
  }

  function spawnCommandsFor(agentId: number): RuntimeCommandBody[] {
    return vi
      .mocked(sendRuntimeCommand)
      .mock.calls.map(([, cmd]) => cmd)
      .filter((cmd) => cmd.type === "SpawnAgent" && cmd.agentId === String(agentId));
  }

  it("records a failed fork and stops the process the runtime still lists", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId, workerAgentId, authority } = await seedUnfinishedFork(db);

      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      await handleRuntimeSignal(
        activeAgentsSignal(
          [{ agentId: String(workerAgentId), state: "working", pid: 42, worktreePath: "/w2" }],
          authority.connectionId,
        ),
        fakeCtx(runtimeId, authority),
      );

      const [row] = await db.select().from(agents).where(eq(agents.id, workerAgentId)).limit(1);
      expect(row?.state).toBe("errored");
      expect(row?.pid).toBeNull();
      expect(row?.intentionalStopAt).not.toBeNull();
      expect(row?.stopReason).toBe(FORK_SETUP_FAILED_STOP_REASON);
      expect(row?.forkCleanupAttemptId).toBeNull();
      expect(stopCommandsFor(workerAgentId)).toEqual([]);
      expect(await removalPending(db, runtimeId, workerAgentId)).toMatchObject({ scope: "agent" });
      const [attempt] = await db
        .select()
        .from(forkSpawnAttempts)
        .where(eq(forkSpawnAttempts.agentId, workerAgentId));
      expect(attempt).toMatchObject({ state: "failed", claimToken: null, claimUntil: null });
      expect(spawnCommandsFor(workerAgentId)).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("records a failed fork when the runtime no longer lists it", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId, workerAgentId, authority, taskId } = await seedUnfinishedFork(db);

      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      await handleRuntimeSignal(
        activeAgentsSignal([], authority.connectionId),
        fakeCtx(runtimeId, authority),
      );

      const [row] = await db.select().from(agents).where(eq(agents.id, workerAgentId)).limit(1);
      expect(row?.state).toBe("errored");
      expect(row?.forkCleanupAttemptId).toBeNull();
      expect(row?.intentionalStopAt).not.toBeNull();
      expect(row?.stopReason).toBe(FORK_SETUP_FAILED_STOP_REASON);
      expect(await removalPending(db, runtimeId, workerAgentId)).toMatchObject({ scope: "agent" });
      const [attempt] = await db
        .select()
        .from(forkSpawnAttempts)
        .where(eq(forkSpawnAttempts.agentId, workerAgentId));
      expect(attempt).toMatchObject({ state: "failed", claimToken: null, claimUntil: null });
      expect(spawnCommandsFor(workerAgentId)).toEqual([]);
      const spawnOwners = await db
        .select({ id: taskEffects.id })
        .from(taskEffects)
        .where(
          and(eq(taskEffects.taskId, taskId), eq(taskEffects.effectKind, "agent_spawn_request")),
        );
      expect(spawnOwners).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("reconnect idle process clock", () => {
  it("starts a fresh idle clock from ActiveAgents without an active turn epoch and permits TTL park", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId, workerAgentId, authority } = await setupConnectedRuntime(db);
      await db.update(agents).set({ turnEpoch: 9 }).where(eq(agents.id, workerAgentId));
      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      const beforeSnapshot = new Date();
      await handleRuntimeSignal(
        activeAgentsSignal(
          [{ agentId: String(workerAgentId), state: "idle", pid: 42, worktreePath: "/w2" }],
          authority.connectionId,
        ),
        fakeCtx(runtimeId, authority),
      );
      const [reconciled] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
      expect(reconciled).toMatchObject({
        state: "idle",
        runtimeObservedState: "idle",
        runtimeObservedTurnEpoch: null,
        turnEpoch: 9,
      });
      expect(reconciled?.runtimeIdleSince?.getTime()).toBeGreaterThanOrEqual(
        beforeSnapshot.getTime(),
      );
      expect(reconciled?.runtimeIdleSince).toEqual(reconciled?.runtimeObservedAt);
      if (!reconciled?.runtimeIdleSince) throw new Error("snapshot did not establish idle time");
      const result = await sweepIdleAgentProcesses(
        new Date(reconciled.runtimeIdleSince.getTime() + IDLE_AGENT_PROCESS_TTL_MS),
        { db, isRuntimeConnected: () => true, dispatch: () => Promise.resolve() },
      );
      expect(result.parkedAgentIds).toEqual([workerAgentId]);
      const [parked] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
      expect(parked?.stopReason).toBe("idle_ttl");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    { coordinator: "working" as const, activity: false },
    { coordinator: "idle" as const, activity: true },
  ])(
    "settles a rested worker from snapshot absence, coordinator=$coordinator, activity=$activity",
    async ({ coordinator, activity }) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const setup = await setupConnectedRuntime(db);
        const [coordinatorRow] = await db
          .select({ id: agents.id })
          .from(agents)
          .where(and(eq(agents.taskId, setup.taskId), eq(agents.wireName, "coordinator")));
        if (!coordinatorRow) throw new Error("missing coordinator");
        const aged = await parkWorkerAndAgeTask(db, {
          ...setup,
          coordinatorAgentId: coordinatorRow.id,
        });
        const { handleRuntimeSignal } = await import("@/server/runtime/signals");
        await handleRuntimeSignal(
          activeAgentsSignal(
            [
              {
                agentId: String(coordinatorRow.id),
                state: coordinator,
                pid: 41,
                worktreePath: "/w1",
              },
            ],
            setup.authority.connectionId,
            { streamEpoch: TEST_STREAM_EPOCH, stateSequenceHighWater: 1 },
          ),
          fakeCtx(setup.runtimeId, setup.authority),
        );
        const [worker] = await db.select().from(agents).where(eq(agents.id, setup.workerAgentId));
        expect(worker).toMatchObject({ state: "unknown", pid: null, stopReason: "idle_ttl" });
        const [stop] = await db
          .select({ state: taskEffects.state })
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, setup.taskId),
              eq(taskEffects.effectKind, "runtime_stop"),
              eq(taskEffects.agentId, String(setup.workerAgentId)),
            ),
          );
        expect(stop?.state).toBe("succeeded");
        const [task] = await db
          .select({ updatedAt: tasks.updatedAt })
          .from(tasks)
          .where(eq(tasks.id, setup.taskId));
        if (activity) expect(task?.updatedAt.getTime()).toBeGreaterThan(aged.getTime());
        else expect(task?.updatedAt).toEqual(aged);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});

/**
 * A reconnect snapshot's high-water acknowledges the state frames queued while
 * the socket was down without applying them, so an error those frames carried
 * reaches the transcript only through the snapshot.
 */
describe("ActiveAgents reconciliation — a quota cap seen while disconnected", () => {
  const RESET = "2026-05-30T12:10:00Z";
  const liveQuota = {
    errorType: "quota_exceeded",
    quotaResetTime: RESET,
    providerCode: "quota_live",
    errorMessage: "You've hit your limit",
  };

  async function setup(db: Awaited<ReturnType<typeof createTestDatabase>>["db"]) {
    const f = await setupConnectedRuntime(db);
    await db
      .update(agents)
      .set({ state: "working", pid: 42, lastSpawnAt: new Date(Date.now() - 5 * 60 * 1000) })
      .where(eq(agents.id, f.workerAgentId));
    await db
      .update(runtimes)
      .set({ lastUsageProbeAt: new Date() })
      .where(eq(runtimes.id, f.runtimeId));
    const agentRow = async () =>
      (await db.select().from(agents).where(eq(agents.id, f.workerAgentId)))[0];
    const { handleRuntimeSignal } = await import("@/server/runtime/signals");
    const send = (signal: RuntimeSignal) =>
      handleRuntimeSignal(signal, fakeCtx(f.runtimeId, f.authority));
    const snapshot = (entry: Record<string, string>, stateSequenceHighWater: number) =>
      send(
        activeAgentsSignal(
          [{ agentId: String(f.workerAgentId), state: "errored", pid: 42, ...entry }],
          f.authority.connectionId,
          { streamEpoch: TEST_STREAM_EPOCH, stateSequenceHighWater },
        ),
      );
    const frame = async (state: Record<string, string>, stateSequence: number) =>
      send({
        type: "AgentStateChanged",
        streamEpoch: TEST_STREAM_EPOCH,
        stateSequence,
        agentId: String(f.workerAgentId),
        executionGeneration: 0,
        spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
        turnEpoch: (await agentRow())?.turnEpoch ?? 0,
        state: { newState: "errored", ...state },
      } as RuntimeSignal);
    const transcriptRows = () =>
      db
        .select()
        .from(events)
        .where(and(eq(events.agentId, f.workerAgentId), eq(events.eventType, "AgentStateChanged")));
    return { snapshot, frame, transcriptRows, agentRow };
  }

  it("shows the cap whose only frame the snapshot superseded", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const t = await setup(db);
      vi.mocked(publishUiTaskEvent).mockClear();
      await t.snapshot(liveQuota, 7);
      await t.frame(liveQuota, 7);
      const rows = await t.transcriptRows();
      expect(rows).toHaveLength(1);
      // The open transcript receives the row, not only a later history fetch.
      expect(
        vi.mocked(publishUiTaskEvent).mock.calls.map(([, published]) => published.id),
      ).toContain(rows[0]?.id);
      const row = await t.agentRow();
      expect(row?.state).toBe("errored");
      expect(row?.lastErrorProviderCode).toBe("quota_live");
      expect(row?.retryNotBefore).toEqual(new Date(RESET));
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("matches a live confirmation after the snapshot to the cap it showed", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const t = await setup(db);
      await t.snapshot({ errorType: "quota_exceeded", quotaResetTime: RESET }, 7);
      expect(await t.transcriptRows()).toHaveLength(1);
      await t.frame(liveQuota, 8);
      expect(await t.transcriptRows()).toHaveLength(1);
      expect((await t.agentRow())?.lastErrorProviderCode).toBe("quota_live");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("adds no row when it reports the cap the transcript already shows", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const t = await setup(db);
      await t.snapshot({ state: "working" }, 0);
      await t.frame(liveQuota, 1);
      expect(await t.transcriptRows()).toHaveLength(1);
      await t.snapshot(liveQuota, 1);
      expect(await t.transcriptRows()).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("paused task snapshots across task identities", () => {
  const variants = ["absent-unproved", "absent-proved", "present-predecessor"] as const;
  it.each(
    pauseMatrix.flatMap(([identity, phase]) =>
      variants.map((variant) => [identity, phase, variant] as const),
    ),
  )("%s / %s: repeated %s snapshot preserves pause ownership", async (identity, phase, variant) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedPauseFixture(db, identity, phase);
      const authority = registerStubRuntimeSocket(f.runtimeId);
      await connectTestRuntime(db, f.runtimeId, { session: authority });
      const before = await readPauseAgent(db, f.agentId);
      const todoId = ulid();
      await db.insert(todos).values({
        id: todoId,
        taskId: f.taskId,
        seq: 1,
        content: "Retain assignment",
        targetType: "agent",
        targetAgentId: f.agentId,
        kind: "assignment",
      });
      const command = { projectId: f.projectId, taskId: f.taskId };
      expect(await f.caller.task.pauseTask({ ...command, commandId: ulid() })).toMatchObject({
        ok: true,
        paused: true,
      });
      // Keep a pending input after exact stop settlement: without this the
      // absent stopped agent would not be selected as a snapshot candidate.
      await db.transaction((tx) =>
        insertPendingAgentInput(
          tx,
          {
            id: ulid(),
            taskId: f.taskId,
            targetAgentId: f.agentId,
            payload: "Retain my input",
            kind: "user_chat",
          },
          { emit: { kind: "user_chat" } },
        ),
      );
      if (variant === "absent-proved") await provePauseFixtureStop(db, f.agentId);
      const paused = await readPauseTaskState(db, f.taskId);
      const pausedAgent = await readPauseAgent(db, f.agentId);
      expect(pausedAgent.stopReason).toBe("task_paused");
      if (variant === "absent-proved") {
        expect(pausedAgent).toMatchObject({
          state: "unknown",
          pid: null,
          processUnconfirmedAt: null,
        });
        expect(pausedAgent.stoppedAt).not.toBeNull();
      }
      const ownerRows = await db
        .select()
        .from(taskAgentResumeOwners)
        .where(eq(taskAgentResumeOwners.taskId, f.taskId));
      expect(ownerRows).toHaveLength(1);
      expect(ownerRows[0]).toMatchObject({ state: "remembered", mode: "continue" });
      if (variant === "absent-proved") expect(ownerRows[0]?.stopProvenAt).not.toBeNull();
      else expect(ownerRows[0]?.stopProvenAt).toBeNull();
      const stopIds = (await db.select().from(taskEffects).where(eq(taskEffects.taskId, f.taskId)))
        .filter((e) => e.effectKind === "runtime_stop")
        .map((e) => e.id);
      expect(stopIds).toHaveLength(1);
      const retained = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, f.taskId));
      expect(retained).toHaveLength(1);
      const assigned = await db.select().from(todos).where(eq(todos.id, todoId));
      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      vi.mocked(sendRuntimeCommand).mockClear();
      for (const highWater of [1, 2]) {
        const observations =
          variant === "present-predecessor"
            ? [
                {
                  agentId: String(f.agentId),
                  state: "idle" as const,
                  pid: before.pid ?? 123,
                  executionGeneration: before.executionGeneration,
                  spawnIncarnationId: before.turnIncarnationId ?? "",
                },
              ]
            : [];
        await handleRuntimeSignal(
          activeAgentsSignal(observations, authority.connectionId, {
            streamEpoch: TEST_STREAM_EPOCH,
            stateSequenceHighWater: highWater,
          }),
          { ...fakeCtx(f.runtimeId, authority), signalId: crypto.randomUUID() },
        );
        expect(
          (
            await db
              .select()
              .from(runtimeStateStreamCursors)
              .where(eq(runtimeStateStreamCursors.runtimeId, f.runtimeId))
          )[0],
        ).toMatchObject({ epoch: TEST_STREAM_EPOCH, snapshotSequence: highWater });
        expect(await readPauseTaskState(db, f.taskId)).toMatchObject({
          phase: paused.phase,
          assessMode: paused.assessMode,
          pausedAt: paused.pausedAt,
          pausedBy: f.userId,
        });
        expect(await readPauseAgent(db, f.agentId)).toMatchObject({
          state: variant === "present-predecessor" ? "idle" : "unknown",
          pid: variant === "present-predecessor" ? before.pid : null,
          stopReason: "task_paused",
          executionGeneration: before.executionGeneration,
          turnIncarnationId: before.turnIncarnationId,
          worktreePath: before.worktreePath,
          runtimeId: f.runtimeId,
        });
        expect(
          await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, f.taskId)),
        ).toEqual(retained);
        expect(await db.select().from(todos).where(eq(todos.id, todoId))).toEqual(assigned);
        expect(
          (
            await db
              .select()
              .from(taskAgentResumeOwners)
              .where(eq(taskAgentResumeOwners.taskId, f.taskId))
          ).map((o) => ({
            id: o.id,
            state: o.state,
            stopProvenAt: o.stopProvenAt,
            stopProofId: o.stopProofId,
          })),
        ).toEqual(
          ownerRows.map((o) => ({
            id: o.id,
            state: o.state,
            stopProvenAt: o.stopProvenAt,
            stopProofId: o.stopProofId,
          })),
        );
        expect(
          (await db.select().from(taskEffects).where(eq(taskEffects.taskId, f.taskId)))
            .filter((e) => e.effectKind === "runtime_stop")
            .map((e) => e.id),
        ).toEqual(stopIds);
        expect(
          vi
            .mocked(sendRuntimeCommand)
            .mock.calls.filter(([, cmd]) => cmd.type === "SpawnAgent" || cmd.type === "SendInput"),
        ).toEqual([]);
      }
      expect(
        (await db.select().from(runtimes).where(eq(runtimes.id, f.runtimeId)))[0],
      ).toMatchObject({ activeConnectionId: authority.connectionId });
      expect(await f.caller.task.resumeTask({ ...command, commandId: ulid() })).toMatchObject({
        ok: true,
        paused: false,
      });
      expect(await readPauseTaskState(db, f.taskId)).toMatchObject({
        phase: paused.phase,
        assessMode: paused.assessMode,
        pausedAt: null,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
