import { requestBrowserAgentRespawn } from "@/server/engine/browser-agent-actions";
import * as validationModule from "@/server/engine/validation";
import { armValidatorRestartLoss } from "@/server/engine/manual-agent-replacement";
import { retireAgent } from "@/server/engine/agent-retire";
import { flushBackgroundWork } from "@/server/engine/background";
import {
  deferredPostCommitWork,
  type DeferredPostCommitWork,
} from "@/server/task-state/effects/deferred-dispatch";
import * as connectionModule from "@/server/runtime/connection";
import * as commandsModule from "@/server/runtime/commands";
import { checkedSpyOn, runSendBoundary } from "../helpers/runtime-command-mocks";
import { setRuntimeStateStream } from "../helpers/runtime-fixtures";
import { resumeTaskFromFailed } from "@/server/engine/review";
import {
  tryIncrementAndMaybeError,
  resetCounterForUserActionInTransaction,
} from "@/server/engine/system-input-counter";
import {
  appendAndProjectAgentLifecycle,
  verifyAgentLifecycleProjection,
} from "@/server/lifecycle/projector";
import { effectRetryClock } from "../helpers/effect-retry-clock";
import { connectTestRuntime } from "../helpers/runtime-fixtures";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import {
  identifiedRuntimeSignal,
  TEST_EXECUTION_IDENTITY,
  TEST_STREAM_EPOCH,
  testSignalContext,
  testSignalId,
} from "../helpers/runtime-signal";
/**
 * Tests for the `AgentExited` signal handler — specifically the
 * coordinator-exited cascade that flips the task to `failed`.
 *
 * The cascade should fire only on UNEXPECTED coordinator exits. A user-driven
 * stop (via `task.stopAgent`) sets the coordinator's DB row to
 * `state: "unknown", pid: null` BEFORE the runtime emits `AgentExited`, so by
 * the time the signal arrives the row is already `unknown`. The handler uses
 * that as a marker to skip the cascade — the agent stops, but the task lives.
 *
 * Also covers the tripped loop breaker across its exit:
 * - `AgentExited` keeps an `errored` + `nudge_loop` row `errored` with its
 *   marker. Only a user action lifts the breaker; parked `unknown` it read as a
 *   stopped agent and the next revival inherited a spent nudge budget.
 * - Bug 3a, the "killed spawn" regression: once a user reset lifts it, the
 *   next spawn is not killed by the non-idle `AgentStateChanged` guard, which
 *   requires BOTH `state='errored'` AND `errorType='nudge_loop'`.
 *
 * Covers:
 * - (regression) prior state was `unknown` → cascade SKIPPED, task stays running.
 * - prior state was a live state (`working`) → cascade FIRES, task → `failed`.
 * - AgentExited keeps a tripped breaker `errored`, clears pid.
 * - Non-idle guard: stale errorType='nudge_loop' on state='unknown' agent does
 *   NOT block AgentStateChanged(working).
 * - End-to-end: errored+nudge_loop agent exits → user reset → fresh spawn
 *   AgentStateChanged(working) succeeds without StopAgent.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { eq, and, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { createTestDatabase, destroyTestDatabase, observeTestDatabase } from "../helpers/db";
import { waitFor } from "../helpers/assert";
import { makeGate, awaitGateBeforeSettle } from "../helpers/db-gate";
import { mockFixtureGitProbe, seedVerifiedGitAgents } from "../helpers/verified-git-execution";
import { CommandNotDispatchedError } from "@/server/runtime/command-errors";
import { createTestRuntime, seedWorkflowWithTwoAgents } from "../helpers/runtime-fixtures";
import {
  agents,
  events,
  pendingAgentInputs,
  roles,
  runtimes,
  taskEffects,
  tasks,
  taskStates,
  validations,
} from "@/server/db/schema";
import { authorityForRuntime, resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import type { RuntimeSignal } from "@/server/runtime/protocol";
import type { RuntimeSignalContext } from "@/server/runtime/connection";
import { readTaskStatus } from "../helpers/task-lifecycle";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { IDLE_TTL_STOP_REASON } from "@/server/engine/idle-agent-rest";

// Stub runtime command dispatch + connection check to keep the handler
// hermetic (no real WS, no real runtime).
vi.mock("@/server/runtime/commands", { spy: true });

vi.mock("@/server/runtime/connection", { spy: true });

/** Install the durable session and stream authority production establishes before ordered frames. */
async function fakeCtx(
  db: Parameters<typeof createTestRuntime>[0],
  runtimeId: string,
  signalSequence: number,
): Promise<RuntimeSignalContext> {
  const ctx = testSignalContext({
    runtimeId,
    signalId: testSignalId(signalSequence),
    acceptHandshake: () => {
      throw new Error("acceptHandshake should not be called on AgentExited");
    },
  });
  await db
    .update(runtimes)
    .set({
      status: "connected",
      activeConnectionId: ctx.sessionAuthority?.connectionId,
      activeConnectionSeq: ctx.sessionAuthority?.activeConnectionSeq,
    })
    .where(eq(runtimes.id, runtimeId));
  await setRuntimeStateStream(db, runtimeId, { epoch: TEST_STREAM_EPOCH });
  await connectTestRuntime(db, runtimeId);
  return ctx;
}

async function seedIdentifiedWorkflowWithTwoAgents(
  db: Parameters<typeof seedWorkflowWithTwoAgents>[0],
  opts: Omit<Parameters<typeof seedWorkflowWithTwoAgents>[1], "executionIdentity">,
) {
  return seedWorkflowWithTwoAgents(db, {
    ...opts,
    executionIdentity: TEST_EXECUTION_IDENTITY,
  });
}

beforeEach(() => {
  vi.mocked(connectionModule.isRuntimeConnected).mockReturnValue(true);
  vi.mocked(connectionModule.authorityForRuntime).mockReturnValue(null);
  vi.mocked(connectionModule.runtimeHasCapability).mockReturnValue(true);
  checkedSpyOn(commandsModule, "sendRuntimeCommand").mockImplementation(
    async (
      _runtimeId,
      _command,
      _timeout,
      _authority,
      _commandId,
      beforeDispatch,
      dispatchFence,
    ) => {
      await beforeDispatch?.();
      await dispatchFence?.(() => undefined);
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: "test",
        accepted: true,
      } as const;
    },
  );

  resetRuntimeConnectionsForTests();
  vi.clearAllMocks();
});

describe("AgentExited handler: coordinator-exited cascade", () => {
  it("settles the exact ambiguous plain stop when its runtime exit commits", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, { accountId: crypto.randomUUID() });
      const { taskId, workerAgentId } = await seedIdentifiedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });
      const id = ulid();
      await db.insert(taskEffects).values({
        id,
        taskId,
        effectKind: "runtime_stop",
        target: String(workerAgentId),
        agentId: String(workerAgentId),
        runtimeId,
        executionGeneration: 0,
        spawnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
        originCycle: 0,
        payload: { reason: "user stop" },
        state: "ambiguous",
        attemptState: "dispatched",
        dispatchedAt: new Date(),
        ambiguousAt: new Date(),
      });
      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      await handleRuntimeSignal(
        identifiedRuntimeSignal({
          type: "AgentExited",
          agentId: String(workerAgentId),
          ...TEST_EXECUTION_IDENTITY,
          exitCode: 0,
          signal: null,
          exitReason: "stopped",
        }),
        await fakeCtx(db, runtimeId, 72),
      );
      const [effect] = await db.select().from(taskEffects).where(eq(taskEffects.id, id));
      expect(effect).toMatchObject({
        state: "succeeded",
        attemptState: "acked",
        ambiguousAt: null,
        ambiguityDetail: null,
      });
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("leaves an in-flight goal-freeze stop to its continuation without probing for exit proof", async () => {
    const { pglite } = await createTestDatabase();
    const { db, queries } = observeTestDatabase(pglite);
    try {
      const { runtimeId } = await createTestRuntime(db, { accountId: crypto.randomUUID() });
      const { taskId, coordinatorAgentId } = await seedIdentifiedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });
      const goalAcceptanceFreezeToken = ulid();
      await db
        .update(agents)
        .set({ goalAcceptanceFreezeToken })
        .where(eq(agents.id, coordinatorAgentId));
      const id = ulid();
      const agentId = String(coordinatorAgentId);
      const [inFlight] = await db
        .insert(taskEffects)
        .values({
          id,
          taskId,
          effectKind: "runtime_stop",
          target: agentId,
          agentId,
          runtimeId,
          executionGeneration: TEST_EXECUTION_IDENTITY.executionGeneration,
          spawnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
          originCycle: 0,
          payload: { reason: "goal acceptance freeze", goalAcceptanceFreezeToken },
          state: "leased",
          leaseToken: ulid(),
          leaseExpiresAt: new Date(Date.now() + 120_000),
          attemptState: "dispatched",
          dispatchedAt: new Date(),
        })
        .returning();
      if (!inFlight) throw new Error("Missing goal-freeze stop");
      const ctx = await fakeCtx(db, runtimeId, 73);
      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      queries.length = 0;
      await handleRuntimeSignal(
        identifiedRuntimeSignal({
          type: "AgentExited",
          agentId,
          ...TEST_EXECUTION_IDENTITY,
          exitCode: 0,
          signal: null,
          exitReason: "stopped",
        }),
        ctx,
      );
      const stopScans = queries.filter(
        ({ sql }) =>
          sql.includes('from "task_effects"') && sql.includes("'goalAcceptanceFreezeToken'"),
      );
      expect(stopScans).toHaveLength(1);
      expect(stopScans[0]?.sql).toContain("for update");
      const [after] = await db.select().from(taskEffects).where(eq(taskEffects.id, id));
      expect(after).toEqual(inFlight);
      const [coordinator] = await db.select().from(agents).where(eq(agents.id, coordinatorAgentId));
      expect(coordinator).toMatchObject({
        state: "unknown",
        pid: null,
        goalAcceptanceFreezeStopConfirmedAt: null,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("recovers one lost input through one spawn owner", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, {
        accountId: crypto.randomUUID(),
      });
      const fixture = await seedIdentifiedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });
      await seedVerifiedGitAgents(db, fixture, [fixture.workerAgentId]);
      await mockFixtureGitProbe();
      const session = connectionModule.registerStubRuntimeSocket(runtimeId);
      await db
        .update(runtimes)
        .set({ accountId: fixture.accountId })
        .where(eq(runtimes.id, runtimeId));
      await setRuntimeStateStream(db, runtimeId, { epoch: TEST_STREAM_EPOCH, sequence: 0 });
      await connectTestRuntime(db, runtimeId, { session });
      const oldIncarnation = TEST_EXECUTION_IDENTITY.spawnIncarnationId;
      await db
        .update(agents)
        .set({ state: "working", pid: 811 })
        .where(eq(agents.id, fixture.workerAgentId));
      await db
        .update(agents)
        .set({ state: "working", pid: 812 })
        .where(eq(agents.id, fixture.coordinatorAgentId));
      const original = {
        id: ulid(),
        payload: "resume this work",
        deliveryAttemptId: crypto.randomUUID(),
      };
      await db.insert(pendingAgentInputs).values({
        ...original,
        taskId: fixture.taskId,
        targetAgentId: fixture.workerAgentId,
        kind: "review_notice",
        dispatchClaimedAt: new Date(),
        sentSpawnIncarnationId: oldIncarnation,
      });
      const ctx = testSignalContext({
        runtimeId,
        connectionId: session.connectionId,
        sessionAuthority: session,
        signalId: testSignalId(97),
      });
      vi.mocked(authorityForRuntime).mockReturnValue(ctx.sessionAuthority);
      const { handleRuntimeSignal } = await import("@/server/runtime/signals");

      await handleRuntimeSignal(
        identifiedRuntimeSignal({
          type: "AgentExited",
          agentId: String(fixture.workerAgentId),
          spawnIncarnationId: oldIncarnation,
          exitCode: 1,
          signal: null,
          exitReason: "error",
        }),
        ctx,
      );
      const [exitRepair] = (await db.select().from(taskEffects)).filter(
        (effect) =>
          effect.effectKind === "db_repair" &&
          typeof effect.payload === "object" &&
          effect.payload !== null &&
          "repairKey" in effect.payload &&
          String(effect.payload.repairKey).startsWith("runtime_agent_exit:"),
      );
      expect(exitRepair).toMatchObject({ state: "pending", target: String(fixture.workerAgentId) });
      const dispatched: Parameters<typeof sendRuntimeCommand>[] = [];
      vi.mocked(sendRuntimeCommand)
        .mockImplementation(async (...args) => {
          const [targetRuntime, command, , authority, , beforeDispatch, dispatchFence] = args;
          if (
            command.type === "SpawnAgent" &&
            (targetRuntime !== runtimeId ||
              authority !== session ||
              dispatchFence?.policy?.kind !== "runtime-start")
          )
            throw new CommandNotDispatchedError("Missing current-session runtime-start fence");
          if (command.type === "SendInput" && (!beforeDispatch || !dispatchFence))
            throw new CommandNotDispatchedError("Missing input claim or final dispatch fence");
          let writes = 0;
          await runSendBoundary(args, () => {
            writes++;
          });
          if (writes !== 1) throw new Error("Expected one fenced recovery write");
          dispatched.push(args);
          return {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: args[4] ?? "test",
            accepted: true,
          };
        })
        .mockImplementationOnce((_runtimeId, command) => {
          expect(command.type).toBe("SendInput");
          return Promise.reject(new CommandNotDispatchedError("injected SendInput failure"));
        });
      await runEffectSweep(db, { effectIds: [exitRepair?.id ?? "missing-exit-repair"] });
      const [failedAttempt] = await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.id, exitRepair?.id ?? "missing-exit-repair"));
      expect(failedAttempt).toMatchObject({ state: "pending", attempts: 1 });
      await db
        .update(taskEffects)
        .set({ availableAt: new Date(0) })
        .where(eq(taskEffects.id, exitRepair?.id ?? "missing-exit-repair"));
      await runEffectSweep(db, { now: await effectRetryClock(db), kinds: ["db_repair"] });

      // The spawn request re-arms the lost claim for its new incarnation; the
      // input waits for that incarnation's committed AgentSpawned.
      const [worker] = await db.select().from(agents).where(eq(agents.id, fixture.workerAgentId));
      expect(worker?.turnIncarnationId).not.toBe(oldIncarnation);
      const launches = dispatched.filter(([, command]) => command.type === "SpawnAgent");
      expect(launches.map(([, command]) => command)).toEqual([
        expect.objectContaining({
          agentId: String(fixture.workerAgentId),
          executionGeneration: worker?.executionGeneration,
          spawnIncarnationId: worker?.turnIncarnationId,
        }),
      ]);
      expect(launches[0]?.[3]).toBe(session);
      const spawnEffects = (
        await db.select().from(taskEffects).where(eq(taskEffects.taskId, fixture.taskId))
      ).filter(
        (effect) =>
          effect.effectKind === "runtime_spawn" && effect.agentId === String(fixture.workerAgentId),
      );
      expect(spawnEffects).toHaveLength(1);
      expect(spawnEffects[0]).toMatchObject({
        runtimeId,
        executionGeneration: worker?.executionGeneration,
        spawnIncarnationId: worker?.turnIncarnationId,
        attemptState: "dispatched",
        dispatchConnectionSeq: session.activeConnectionSeq,
      });
      expect(spawnEffects[0]?.dispatchedAt).toBeInstanceOf(Date);
      expect(launches[0]?.[6]?.policy?.args).toMatchObject({ effectId: spawnEffects[0]?.id });
      const [held] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, fixture.workerAgentId));
      expect(held?.id).toBe(original.id);
      expect(held?.dispatchClaimedAt).toBeNull();
      expect(
        vi
          .mocked(sendRuntimeCommand)
          .mock.calls.filter(
            ([, command]) =>
              command.type === "SendInput" && command.agentId === String(fixture.workerAgentId),
          ),
      ).toEqual([]);
      await handleRuntimeSignal(
        identifiedRuntimeSignal({
          type: "AgentSpawned",
          agentId: String(fixture.workerAgentId),
          executionGeneration: worker?.executionGeneration,
          spawnIncarnationId: worker?.turnIncarnationId,
          turnEpoch: 0,
          pid: 813,
        }),
        { ...ctx, signalId: testSignalId(98) },
      );
      await handleRuntimeSignal(
        identifiedRuntimeSignal({
          type: "AgentStateChanged",
          agentId: String(fixture.workerAgentId),
          executionGeneration: worker?.executionGeneration,
          spawnIncarnationId: worker?.turnIncarnationId,
          state: { newState: "idle" },
        }),
        { ...ctx, signalId: testSignalId(99) },
      );
      const [input] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, fixture.workerAgentId));
      expect(input).toMatchObject({
        id: original.id,
        payload: original.payload,
        sentSpawnIncarnationId: worker?.turnIncarnationId,
      });
      expect(input?.deliveryAttemptId).not.toBe(original.deliveryAttemptId);
      expect(input?.dispatchClaimedAt).toBeInstanceOf(Date);
      expect(typeof input?.deliveryAttemptId).toBe("string");
      const effects = await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.taskId, fixture.taskId));
      expect(effects.filter((row) => row.effectKind === "agent_spawn_request")).toHaveLength(1);
      const sendInputs = (agentId: number) =>
        vi
          .mocked(sendRuntimeCommand)
          .mock.calls.filter(
            ([, command]) => command.type === "SendInput" && command.agentId === String(agentId),
          );
      const coordinatorNotifications = () => sendInputs(fixture.coordinatorAgentId);
      expect(sendInputs(fixture.workerAgentId)).toHaveLength(1);
      const replay = dispatched.filter(
        ([, command]) =>
          command.type === "SendInput" && command.agentId === String(fixture.workerAgentId),
      );
      expect(replay).toHaveLength(1);
      expect(replay[0]?.[0]).toBe(runtimeId);
      expect(replay[0]?.[3]).toBe(session);
      expect(replay[0]?.[1]).toMatchObject({
        text: original.payload,
        deliveryAttemptId: input?.deliveryAttemptId,
        expectedExecutionGeneration: worker?.executionGeneration,
        expectedSpawnIncarnationId: worker?.turnIncarnationId,
      });
      expect(coordinatorNotifications()).toHaveLength(2);
      for (const [, command, , authority] of coordinatorNotifications()) {
        expect(authority).toBe(ctx.sessionAuthority);
        expect(command).toMatchObject({
          type: "SendInput",
          agentId: String(fixture.coordinatorAgentId),
          expectedExecutionGeneration: TEST_EXECUTION_IDENTITY.executionGeneration,
          expectedSpawnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
        });
      }
      expect(dispatched.filter(([, command]) => command.type === "SendInput")).toHaveLength(2);
      const [coordinatorInput] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, fixture.coordinatorAgentId));
      expect(coordinatorInput?.notificationId).toMatch(/^runtime-agent-exit:/);
      expect(coordinatorInput?.dispatchClaimedAt).toBeInstanceOf(Date);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("ignores an old-runtime untagged delayed exit once the row generation has advanced", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { workerAgentId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });
      await db
        .update(agents)
        .set({ executionGeneration: 1, state: "working", pid: 222 })
        .where(eq(agents.id, workerAgentId));
      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      await handleRuntimeSignal(
        {
          type: "AgentExited",
          agentId: String(workerAgentId),
          exitCode: 0,
          signal: null,
          exitReason: "stopped",
        },
        await fakeCtx(db, runtimeId, 101),
      );
      const [row] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
      expect(row).toMatchObject({ executionGeneration: 1, state: "working", pid: 222 });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("preserves an execution-invalidation fence through real StopAgent exit signals", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { coordinatorAgentId, workerAgentId, taskId } =
        await seedIdentifiedWorkflowWithTwoAgents(db, {
          workerRuntimeId: runtimeId,
          coordinatorRuntimeId: runtimeId,
        });
      const [task] = await db
        .select({ projectId: tasks.projectId })
        .from(tasks)
        .where(eq(tasks.id, taskId));
      if (!task) throw new Error("task missing");
      await db
        .update(agents)
        .set({
          executionProjectId: task.projectId,
          executionRepo: { kind: "scratch", projectId: task.projectId, readOnly: false },
          pid: 1234,
        })
        .where(eq(agents.taskId, taskId));

      const { invalidateAgentExecutionTargets } =
        await import("@/server/engine/agent-execution-repo");
      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      await invalidateAgentExecutionTargets(db, { executionProjectId: task.projectId });
      for (const [index, agentId] of [coordinatorAgentId, workerAgentId].entries()) {
        await handleRuntimeSignal(
          identifiedRuntimeSignal({
            type: "AgentExited",
            agentId: String(agentId),
            exitCode: 0,
            signal: null,
            exitReason: "stopped",
          }),
          await fakeCtx(db, runtimeId, 102 + index),
        );
      }

      const rows = await db.select().from(agents).where(eq(agents.taskId, taskId));
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(row).toMatchObject({
          state: "errored",
          pid: null,
          errorType: "execution_repo_invalidated",
          stopReason: "execution_repo_invalidated",
        });
        expect(row.intentionalStopAt).toBeInstanceOf(Date);
      }
      const [afterTask] = await db.select().from(tasks).where(eq(tasks.id, taskId));
      expect(await readTaskStatus(db, afterTask?.id)).toBe("running");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([false, true])(
    "refires exact invalidation teardown without holding the repair lock (reset during stop: %s)",
    async (reset) => {
      const { db, pglite } = await createTestDatabase();
      const gate = makeGate();
      let resetWrite: Promise<void> | undefined;
      let refire:
        | ReturnType<typeof import("@/server/runtime/signals").handleRuntimeSignal>
        | undefined;
      try {
        const { runtimeId } = await createTestRuntime(db, { accountId: crypto.randomUUID() });
        const { coordinatorAgentId, taskId, accountId } = await seedIdentifiedWorkflowWithTwoAgents(
          db,
          {
            workerRuntimeId: runtimeId,
            coordinatorRuntimeId: runtimeId,
          },
        );
        await db.update(runtimes).set({ accountId }).where(eq(runtimes.id, runtimeId));
        const [task] = await db
          .select({ projectId: tasks.projectId })
          .from(tasks)
          .where(eq(tasks.id, taskId));
        if (!task) throw new Error("task missing");
        await db
          .update(agents)
          .set({
            state: "errored",
            pid: null,
            runtimeId,
            errorType: "execution_repo_invalidated",
            executionGeneration: 7,
            turnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
            turnEpoch: TEST_EXECUTION_IDENTITY.turnEpoch,
            executionProjectId: task.projectId,
            executionRepo: { kind: "scratch", projectId: task.projectId, readOnly: false },
            worktreePath: "/old-generation-worktree",
          })
          .where(eq(agents.id, coordinatorAgentId));

        // Refire requires the durable predecessor stop.
        const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, taskId));
        if (!state) throw new Error("Missing task state");
        const effectId = ulid();
        const agentId = String(coordinatorAgentId);
        await db.insert(taskEffects).values({
          id: effectId,
          taskId,
          effectKind: "runtime_stop",
          target: agentId,
          originCycle: state.cycle,
          runtimeId,
          agentId,
          executionGeneration: 6,
          spawnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
          payload: {
            reason: "execution scope invalidated",
            executionInvalidationCleanup: {
              supersedingExecutionGeneration: 7,
              worktreePath: "/old-generation-worktree",
              repoUrl: null,
              purgeSession: true,
            },
          },
        });
        const { handleRuntimeSignal } = await import("@/server/runtime/signals");
        const session = connectionModule.registerStubRuntimeSocket(runtimeId);
        await connectTestRuntime(db, runtimeId, { session });
        await setRuntimeStateStream(db, runtimeId, { epoch: TEST_STREAM_EPOCH, sequence: 0 });
        const signalContext = testSignalContext({
          runtimeId,
          connectionId: session.connectionId,
          sessionAuthority: session,
          signalId: testSignalId(104),
        });
        vi.mocked(authorityForRuntime).mockReturnValue(session);
        const sent: Parameters<typeof sendRuntimeCommand>[1][] = [];
        vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
          if (args[6]?.policy?.kind !== "invalidation-runtime-stop")
            throw new Error("Missing stop policy");
          const before = sent.length;
          await runSendBoundary(args, () => {
            sent.push(args[1]);
          });
          if (sent.length !== before + 1) throw new Error("Expected one fenced teardown write");
          if (args[1].type === "StopAgent") {
            gate.arrive();
            await gate.released;
          }
          return {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: args[4] ?? "test",
            accepted: true,
          };
        });
        refire = handleRuntimeSignal(
          identifiedRuntimeSignal({
            type: "AgentStateChanged",
            agentId: String(coordinatorAgentId),
            // The surviving process reports generation 6.
            executionGeneration: 6,
            spawnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
            state: { newState: "idle" },
          }),
          signalContext,
        );
        await awaitGateBeforeSettle(gate, refire, "invalidation StopAgent dispatch");
        const predecessor = {
          expectedExecutionGeneration: 6,
          expectedSpawnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
        };
        const stop = { type: "StopAgent", agentId, keepWorktree: true, ...predecessor };
        expect(sent).toMatchObject([stop]);
        if (reset) {
          // Bound the lock probe so a blocked write cannot strand the held ACK.
          let settled = false;
          resetWrite = db
            .update(agents)
            .set({
              executionGeneration: sql`${agents.executionGeneration} + 1`,
              errorType: null,
              state: "working",
              pid: 9876,
              sessionId: "fresh-replacement",
            })
            .where(eq(agents.id, coordinatorAgentId))
            .then(() => undefined);
          void Promise.allSettled([resetWrite]).then(() => {
            settled = true;
          });
          await waitFor(() => settled, { message: "Reset blocked behind the StopAgent ACK" });
          await resetWrite;
        }
        gate.release();
        await refire;
        const [effect] = await db.select().from(taskEffects).where(eq(taskEffects.id, effectId));
        if (!reset) {
          expect(effect?.state).toBe("succeeded");
          const workspace = { ...predecessor, worktreePath: "/old-generation-worktree" };
          expect(sent).toMatchObject([
            stop,
            { type: "RemoveWorktree", expectedAgentId: agentId, ...workspace },
            { type: "PurgeAgentSession", agentId, taskId, ...workspace },
          ]);
          return;
        }
        expect(sent).toMatchObject([stop]);
        expect(effect).toMatchObject({ state: "dead", attempts: 1, retryAttempts: 0 });
        const [replacement] = await db
          .select()
          .from(agents)
          .where(eq(agents.id, coordinatorAgentId));
        expect(replacement).toMatchObject({
          executionGeneration: 8,
          errorType: null,
          state: "working",
          pid: 9876,
          sessionId: "fresh-replacement",
          worktreePath: "/old-generation-worktree",
        });
      } finally {
        gate.release();
        await Promise.allSettled([refire, resetWrite]);
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("ignores an exit from a replaced spawn incarnation", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { coordinatorAgentId, taskId } = await seedIdentifiedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });
      const oldIncarnation = crypto.randomUUID();
      const replacementIncarnation = crypto.randomUUID();
      await db
        .update(agents)
        .set({
          state: "working",
          pid: 4321,
          turnIncarnationId: replacementIncarnation,
          turnEpoch: 2,
        })
        .where(eq(agents.id, coordinatorAgentId));

      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      await handleRuntimeSignal(
        identifiedRuntimeSignal({
          type: "AgentExited",
          agentId: String(coordinatorAgentId),
          spawnIncarnationId: oldIncarnation,
          exitCode: 1,
          signal: null,
          exitReason: "error",
        }),
        await fakeCtx(db, runtimeId, 105),
      );

      const [agent] = await db.select().from(agents).where(eq(agents.id, coordinatorAgentId));
      expect(agent).toMatchObject({
        state: "working",
        pid: 4321,
        turnIncarnationId: replacementIncarnation,
        turnEpoch: 2,
      });
      const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
      expect(await readTaskStatus(db, task?.id)).toBe("running");
      const exitEvents = await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, taskId), eq(events.eventType, "AgentExited")));
      expect(exitEvents).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("UNEXPECTED coordinator exit: task fails and the sibling stop is durably armed", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { coordinatorAgentId, workerAgentId, taskId } =
        await seedIdentifiedWorkflowWithTwoAgents(db, {
          workerRuntimeId: runtimeId,
          coordinatorRuntimeId: runtimeId,
        });

      // seedWorkflowWithTwoAgents already sets task.status = 'running' and
      // coord.state = 'idle' / worker.state = 'working'. Bump coord to a
      // live state to mirror a coordinator crashing while it was busy.
      await db
        .update(agents)
        .set({ state: "working", pid: 1234 })
        .where(eq(agents.id, coordinatorAgentId));

      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      const signal: RuntimeSignal = identifiedRuntimeSignal({
        type: "AgentExited",
        agentId: String(coordinatorAgentId),
        exitCode: 1,
        signal: null,
        exitReason: "error",
      });

      await handleRuntimeSignal(signal, await fakeCtx(db, runtimeId, 106));
      await runEffectSweep(db, { kinds: ["db_repair"] });

      // Coord row → unknown / no pid.
      const coordRow = (
        await db.select().from(agents).where(eq(agents.id, coordinatorAgentId)).limit(1)
      )[0];
      expect(coordRow?.state).toBe("unknown");
      expect(coordRow?.pid).toBeNull();

      // Task → failed.
      const taskRow = (await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1))[0];
      expect(await readTaskStatus(db, taskRow?.id)).toBe("failed");

      // UserUpdateTaskStatus(to:'failed') event emitted.
      const statusEvents = await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, taskId), eq(events.eventType, "UserUpdateTaskStatus")));
      const failedFlip = statusEvents.find((ev) => ev.eventType === "TaskStateTransition");
      expect(failedFlip).toBeUndefined();

      // The closure owns the sibling teardown through its durable outbox. A
      // failed close stops the process and leaves the worktree where it is, so
      // the user can restart the agent. Until the owner confirms StopAgent, the
      // row must keep reporting the live process.
      const workerRow = (
        await db.select().from(agents).where(eq(agents.id, workerAgentId)).limit(1)
      )[0];
      expect(workerRow).toMatchObject({
        runtimeId,
        state: "working",
        executionGeneration: TEST_EXECUTION_IDENTITY.executionGeneration,
        turnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
      });
      const [workerStop] = await db
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, taskId),
            eq(taskEffects.effectKind, "runtime_stop"),
            eq(taskEffects.target, String(workerAgentId)),
          ),
        );
      expect(workerStop).toMatchObject({
        state: "pending",
        runtimeId,
        agentId: String(workerAgentId),
        executionGeneration: TEST_EXECUTION_IDENTITY.executionGeneration,
        spawnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
        payload: { reason: "terminal error" },
      });
      expect(
        await db
          .select()
          .from(taskEffects)
          .where(
            and(eq(taskEffects.taskId, taskId), eq(taskEffects.effectKind, "worktree_cleanup")),
          ),
      ).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("coordinator exit leaves an invalidated sibling fenced for its teardown owner", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { coordinatorAgentId, workerAgentId, taskId } =
        await seedIdentifiedWorkflowWithTwoAgents(db, {
          workerRuntimeId: runtimeId,
          coordinatorRuntimeId: runtimeId,
        });
      const invalidatedAt = new Date("2026-08-01T00:00:00Z");
      await db
        .update(agents)
        .set({
          state: "errored",
          pid: null,
          errorType: "execution_repo_invalidated",
          stopReason: "execution_repo_invalidated",
          intentionalStopAt: invalidatedAt,
          executionGeneration: 3,
          worktreePath: "/surviving-invalidated-worktree",
        })
        .where(eq(agents.id, workerAgentId));
      await db
        .update(agents)
        .set({ state: "working", pid: 1234 })
        .where(eq(agents.id, coordinatorAgentId));
      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      await handleRuntimeSignal(
        identifiedRuntimeSignal({
          type: "AgentExited",
          agentId: String(coordinatorAgentId),
          exitCode: 1,
          signal: null,
          exitReason: "error",
        }),
        await fakeCtx(db, runtimeId, 107),
      );

      const [row] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
      if (!row) throw new Error("worker row missing");
      const { resolveStoredAgentExecutionTarget, ExecutionRepoUnavailableError } =
        await import("@/server/engine/agent-execution-repo");
      await expect(resolveStoredAgentExecutionTarget(db, row)).rejects.toBeInstanceOf(
        ExecutionRepoUnavailableError,
      );
      const connection = await import("@/server/runtime/connection");
      const { sendRuntimeCommand } = await import("@/server/runtime/commands");
      vi.spyOn(connection, "getConnectedRuntimeIds").mockReturnValue([runtimeId]);
      vi.mocked(sendRuntimeCommand).mockResolvedValue({
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: "sweep",
        accepted: true,
        result: { entries: [], unparsed: [], nextCursor: null },
      });
      const { sweepWorktrees } = await import("@/server/engine/worktree-sweep");
      await sweepWorktrees(db);
      const [afterSweep] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
      expect(afterSweep?.worktreePath).toBe("/surviving-invalidated-worktree");
      expect(row.stopReason).toBe("execution_repo_invalidated");
      expect(row.intentionalStopAt).toEqual(invalidatedAt);
      const liveAgents = await db
        .select({ id: agents.id })
        .from(agents)
        .where(and(eq(agents.taskId, taskId), eq(agents.state, "working")));
      expect(liveAgents).toEqual([]);
      expect(
        vi
          .mocked(sendRuntimeCommand)
          .mock.calls.some(
            ([, command]) =>
              command.type === "StopAgent" && command.agentId === String(workerAgentId),
          ),
      ).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("USER-INITIATED stop (prior state already unknown): cascade skipped, task stays running", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { coordinatorAgentId, workerAgentId, taskId } =
        await seedIdentifiedWorkflowWithTwoAgents(db, {
          workerRuntimeId: runtimeId,
          coordinatorRuntimeId: runtimeId,
        });

      // Simulate the user-initiated stop sequence: `task.stopAgent` flips the
      // coord row to `unknown,pid:null` BEFORE the runtime emits AgentExited.
      await db
        .update(agents)
        .set({ state: "unknown", pid: null })
        .where(eq(agents.id, coordinatorAgentId));

      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      const signal: RuntimeSignal = identifiedRuntimeSignal({
        type: "AgentExited",
        agentId: String(coordinatorAgentId),
        exitCode: 0,
        signal: null,
        exitReason: "stopped",
      });

      await handleRuntimeSignal(signal, await fakeCtx(db, runtimeId, 107));

      // Coord row still unknown (idempotent).
      const coordRow = (
        await db.select().from(agents).where(eq(agents.id, coordinatorAgentId)).limit(1)
      )[0];
      expect(coordRow?.state).toBe("unknown");

      // Task MUST remain `running` — the cascade was skipped.
      const taskRow = (await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1))[0];
      expect(await readTaskStatus(db, taskRow?.id)).toBe("running");

      // No UserUpdateTaskStatus(to:'failed') event.
      const statusEvents = await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, taskId), eq(events.eventType, "UserUpdateTaskStatus")));
      for (const ev of statusEvents) {
        if (ev.payload.type !== "UserUpdateTaskStatus") continue;
        expect(ev.payload.to).not.toBe("failed");
      }

      // Worker left untouched (cascade also stops workers — must not fire).
      const workerRow = (
        await db.select().from(agents).where(eq(agents.id, workerAgentId)).limit(1)
      )[0];
      expect(workerRow?.state).toBe("working");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("RUNTIME REDEPLOY (working coord, exitReason=stopped): cascade skipped, task stays running, resume nudge armed", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { coordinatorAgentId, workerAgentId, taskId } =
        await seedIdentifiedWorkflowWithTwoAgents(db, {
          workerRuntimeId: runtimeId,
          coordinatorRuntimeId: runtimeId,
        });

      // Coordinator is mid-work when the runtime is redeployed: its row is a
      // live `working` state (NOT pre-set to unknown), and the graceful
      // shutdown emits AgentExited{exitReason:"stopped"}.
      await db
        .update(agents)
        .set({ state: "working", pid: 4321 })
        .where(eq(agents.id, coordinatorAgentId));

      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      const signal: RuntimeSignal = identifiedRuntimeSignal({
        type: "AgentExited",
        agentId: String(coordinatorAgentId),
        exitCode: 0,
        signal: null,
        exitReason: "stopped",
      });

      await handleRuntimeSignal(signal, await fakeCtx(db, runtimeId, 108));

      // Coord → unknown, pid cleared, and the "was working" resume flag armed so
      // the reconnect resume delivers a `continue` nudge.
      const coordRow = (
        await db.select().from(agents).where(eq(agents.id, coordinatorAgentId)).limit(1)
      )[0];
      expect(coordRow?.state).toBe("unknown");
      expect(coordRow?.pid).toBeNull();
      expect(coordRow?.resumeNudgePending).toBe(true);

      // Task MUST remain running — a redeploy is not a coordinator crash.
      const taskRow = (await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1))[0];
      expect(await readTaskStatus(db, taskRow?.id)).toBe("running");

      // No failed-status flip emitted.
      const statusEvents = await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, taskId), eq(events.eventType, "UserUpdateTaskStatus")));
      for (const ev of statusEvents) {
        if (ev.payload.type !== "UserUpdateTaskStatus") continue;
        expect(ev.payload.to).not.toBe("failed");
      }

      // Worker not stopped by a cascade.
      const workerRow = (
        await db.select().from(agents).where(eq(agents.id, workerAgentId)).limit(1)
      )[0];
      expect(workerRow?.state).toBe("working");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  for (const retryReason of [null, "quota_exceeded", "network"] as const) {
    for (const exitReason of ["stopped", "error"] as const) {
      it(`settles an errored coordinator ${exitReason} exit with ${retryReason ?? "no"} retry marker`, async () => {
        const { db, pglite } = await createTestDatabase();
        try {
          const { runtimeId } = await createTestRuntime(db, {
            accountId: crypto.randomUUID(),
          });
          const { coordinatorAgentId, taskId } = await seedIdentifiedWorkflowWithTwoAgents(db, {
            workerRuntimeId: runtimeId,
            coordinatorRuntimeId: runtimeId,
          });
          await db
            .update(agents)
            .set({
              state: "errored",
              errorType: "network",
              pid: 5555,
              retryReason,
              retryNotBefore: retryReason ? new Date(Date.now() + 60000) : null,
            })
            .where(eq(agents.id, coordinatorAgentId));
          const { handleRuntimeSignal } = await import("@/server/runtime/signals");
          await handleRuntimeSignal(
            identifiedRuntimeSignal({
              type: "AgentExited",
              agentId: String(coordinatorAgentId),
              exitCode: 0,
              signal: null,
              exitReason,
            }),
            await fakeCtx(db, runtimeId, 111),
          );
          await runEffectSweep(db, { kinds: ["db_repair"] });
          expect(await readTaskStatus(db, taskId)).toBe(
            exitReason === "stopped" ? "running" : "failed",
          );
          const history = await db.select().from(events).where(eq(events.taskId, taskId));
          expect(history.filter((event) => event.eventType === "TaskFailed")).toHaveLength(
            exitReason === "stopped" ? 0 : 1,
          );
        } finally {
          await destroyTestDatabase(pglite);
        }
      });
    }
  }

  it("NUDGE_LOOP BREAKER (errored coord, exitReason=stopped): cascade STILL fires, task → failed", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { coordinatorAgentId, taskId } = await seedIdentifiedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });

      const [initial] = await db.select().from(agents).where(eq(agents.id, coordinatorAgentId));
      if (!initial) throw new Error("missing coordinator");
      await db.transaction((tx) =>
        appendAndProjectAgentLifecycle(tx, {
          taskId,
          agentId: coordinatorAgentId,
          dedupeKey: "breaker:spawned",
          previousLifecycleEventId: initial.lastLifecycleEventId,
          source: "runtime",
          payload: {
            type: "AgentLifecycleSpawned",
            agentId: coordinatorAgentId,
            runtimeId,
            ...TEST_EXECUTION_IDENTITY,
            pid: 5555,
          },
        }),
      );
      for (let n = 0; n < 15; n++) {
        await tryIncrementAndMaybeError(db, {
          taskId,
          agentId: coordinatorAgentId,
          expectedExecutionGeneration: TEST_EXECUTION_IDENTITY.executionGeneration,
          kind: "worker_errored",
        });
      }
      expect(await readTaskStatus(db, taskId)).toBe("running");
      await db.transaction((tx) => verifyAgentLifecycleProjection(tx, taskId, coordinatorAgentId));
      const [stop] = await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.effectKind, "runtime_stop"));
      expect(stop?.payload).toMatchObject({ purpose: "nudge_loop" });
      await runEffectSweep(db, { kinds: ["runtime_stop"] });
      expect(await readTaskStatus(db, taskId)).toBe("running");

      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      await handleRuntimeSignal(
        identifiedRuntimeSignal({
          type: "AgentExited",
          agentId: String(coordinatorAgentId),
          exitCode: 0,
          signal: null,
          exitReason: "stopped",
        }),
        await fakeCtx(db, runtimeId, 109),
      );
      await runEffectSweep(db, { kinds: ["db_repair"] });

      const taskRow = (await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1))[0];
      expect(await readTaskStatus(db, taskRow?.id)).toBe("failed");
      await db.transaction((tx) => verifyAgentLifecycleProjection(tx, taskId, coordinatorAgentId));
      const [owner] = await db.select().from(agents).where(eq(agents.id, coordinatorAgentId));
      if (!owner) throw new Error("missing coordinator");
      await db.transaction(async (tx) => {
        await tx.select().from(tasks).where(eq(tasks.id, taskId)).for("update");
        await resetCounterForUserActionInTransaction(tx, owner, { commandId: "breaker-revive" });
      });
      await db.transaction((tx) => verifyAgentLifecycleProjection(tx, taskId, coordinatorAgentId));
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  for (const scenario of [
    { status: "planning", worker: false, legacy: false },
    { status: "review", worker: false, legacy: true },
    { status: "running", worker: true, legacy: false },
  ] as const) {
    it(`settles a real ${scenario.worker ? "worker" : "coordinator"} breaker in ${scenario.status}`, async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { runtimeId } = await createTestRuntime(db, {
          accountId: crypto.randomUUID(),
        });
        const f = await seedIdentifiedWorkflowWithTwoAgents(db, {
          workerRuntimeId: runtimeId,
          coordinatorRuntimeId: runtimeId,
          taskStatus: scenario.status,
        });
        if (scenario.worker) {
          const ctx = await fakeCtx(db, runtimeId, 112);
          vi.mocked(authorityForRuntime).mockReturnValue(ctx.sessionAuthority);
        }
        const agentId = scenario.worker ? f.workerAgentId : f.coordinatorAgentId;
        for (let n = 0; n < 15; n++)
          await tryIncrementAndMaybeError(db, {
            taskId: f.taskId,
            agentId,
            expectedExecutionGeneration: 0,
            kind: "worker_errored",
          });
        if (scenario.legacy)
          await db
            .update(taskEffects)
            .set({ payload: { reason: "system-input loop budget exceeded" } })
            .where(
              and(eq(taskEffects.taskId, f.taskId), eq(taskEffects.effectKind, "runtime_stop")),
            );
        const { handleRuntimeSignal, runRuntimeAgentExitFollowup } =
          await import("@/server/runtime/signals");
        await handleRuntimeSignal(
          identifiedRuntimeSignal({
            type: "AgentExited",
            agentId: String(agentId),
            exitCode: 0,
            signal: null,
            exitReason: "stopped",
          }),
          await fakeCtx(db, runtimeId, 112),
        );
        await runEffectSweep(db, { kinds: ["db_repair"] });
        expect(await readTaskStatus(db, f.taskId)).toBe(scenario.worker ? "running" : "failed");
        const history = await db.select().from(events).where(eq(events.taskId, f.taskId));
        const exit = history.find(
          (event) => event.agentId === agentId && event.eventType === "AgentLifecycleExited",
        );
        if (!exit) throw new Error("missing exit fact");
        if (!scenario.worker) {
          const [owner] = await db.select().from(agents).where(eq(agents.id, agentId));
          if (!owner) throw new Error("missing agent");
          await db.transaction(async (tx) => {
            await tx.select().from(tasks).where(eq(tasks.id, f.taskId)).for("update");
            await tx.select().from(taskStates).where(eq(taskStates.taskId, f.taskId)).for("update");
            await tx.select().from(agents).where(eq(agents.id, agentId)).for("update");
            await resetCounterForUserActionInTransaction(tx, owner, {
              commandId: "stale-exit-reset",
            });
          });
          await resumeTaskFromFailed(db, f.taskId, {
            userId: f.userId,
            source: "user",
            commandId: "revive-after-breaker",
          });
          await runRuntimeAgentExitFollowup(db, exit.id, String(agentId));
          expect(await readTaskStatus(db, f.taskId)).not.toBe("failed");
          const after = await db.select().from(events).where(eq(events.taskId, f.taskId));
          expect(after.filter((event) => event.eventType === "TaskFailed")).toHaveLength(1);
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  }

  for (const idleRest of [false, true]) {
    it(`${idleRest ? "leaves" : "re-arms"} task quiescence from the exit follow-up of ${idleRest ? "an idle-rest" : "a plain"} worker exit`, async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { runtimeId } = await createTestRuntime(db, {
          accountId: crypto.randomUUID(),
        });
        const { workerAgentId, taskId } = await seedIdentifiedWorkflowWithTwoAgents(db, {
          workerRuntimeId: runtimeId,
          coordinatorRuntimeId: runtimeId,
        });
        await db
          .update(agents)
          .set({ state: idleRest ? "idle" : "working", pid: 5150 })
          .where(eq(agents.id, workerAgentId));
        if (idleRest) {
          await db.insert(taskEffects).values({
            id: ulid(),
            originKey: `idle_rest_stop:${String(workerAgentId)}`,
            taskId,
            effectKind: "runtime_stop",
            target: String(workerAgentId),
            runtimeId,
            agentId: String(workerAgentId),
            executionGeneration: TEST_EXECUTION_IDENTITY.executionGeneration,
            spawnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
            originCycle: 1,
            state: "succeeded",
            payload: { reason: IDLE_TTL_STOP_REASON },
          });
        }
        const { handleRuntimeSignal } = await import("@/server/runtime/signals");
        await handleRuntimeSignal(
          identifiedRuntimeSignal({
            type: "AgentExited",
            agentId: String(workerAgentId),
            exitCode: 0,
            signal: null,
            exitReason: "stopped",
          }),
          await fakeCtx(db, runtimeId, 113),
        );
        // The receipt's own quiescence demand ran before the follow-up.
        await db.update(tasks).set({ quiescenceDueAt: null }).where(eq(tasks.id, taskId));
        await runEffectSweep(db, { kinds: ["db_repair"] });

        const [exitRepair] = (await db.select().from(taskEffects)).filter(
          (effect) =>
            effect.effectKind === "db_repair" &&
            String((effect.payload as { repairKey?: string }).repairKey).startsWith(
              "runtime_agent_exit:",
            ),
        );
        expect(exitRepair?.state).toBe("succeeded");
        const [task] = await db
          .select({ quiescenceDueAt: tasks.quiescenceDueAt })
          .from(tasks)
          .where(eq(tasks.id, taskId));
        if (idleRest) expect(task?.quiescenceDueAt).toBeNull();
        else expect(task?.quiescenceDueAt).toBeInstanceOf(Date);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  }

  it("SCHEDULED RETRY (errored coord, exitReason=stopped, exact runtime_stop armed): cascade skipped", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { coordinatorAgentId, taskId } = await seedIdentifiedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });

      // A scheduled replacement owns this stop; it does not close the task.
      await db
        .update(agents)
        .set({ state: "errored", pid: 5555 })
        .where(eq(agents.id, coordinatorAgentId));
      await db.insert(taskEffects).values({
        id: ulid(),
        originKey: `retry_resume_stop:${String(coordinatorAgentId)}`,
        taskId,
        effectKind: "runtime_stop",
        target: String(coordinatorAgentId),
        runtimeId,
        agentId: String(coordinatorAgentId),
        executionGeneration: TEST_EXECUTION_IDENTITY.executionGeneration,
        spawnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
        originCycle: 1,
        payload: { reason: "scheduled retry replacement" },
      });

      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      await handleRuntimeSignal(
        identifiedRuntimeSignal({
          type: "AgentExited",
          agentId: String(coordinatorAgentId),
          exitCode: null,
          signal: "SIGKILL",
          exitReason: "stopped",
        }),
        await fakeCtx(db, runtimeId, 110),
      );
      await runEffectSweep(db, { kinds: ["db_repair"] });

      const taskRow = (await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1))[0];
      expect(await readTaskStatus(db, taskRow?.id)).not.toBe("failed");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("SpawnFailed handler — coordinator process loss", () => {
  it("closes on an exact coordinator failure and stays idempotent when AgentExited follows", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { coordinatorAgentId, workerAgentId, taskId } =
        await seedIdentifiedWorkflowWithTwoAgents(db, {
          workerRuntimeId: runtimeId,
          coordinatorRuntimeId: runtimeId,
        });
      await db
        .update(agents)
        .set({ state: "working", pid: 1234 })
        .where(eq(agents.id, coordinatorAgentId));

      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      await handleRuntimeSignal(
        identifiedRuntimeSignal({
          type: "SpawnFailed",
          agentId: String(coordinatorAgentId),
          error: "codex session establish: persisted resume rejected",
        }),
        await fakeCtx(db, runtimeId, 120),
      );

      expect(await readTaskStatus(db, taskId)).toBe("failed");
      const [coordinator] = await db.select().from(agents).where(eq(agents.id, coordinatorAgentId));
      expect(coordinator).toMatchObject({ state: "errored", pid: null });
      const [worker] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
      expect(worker?.state).toBe("working");
      const [workerStop] = await db
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, taskId),
            eq(taskEffects.effectKind, "runtime_stop"),
            eq(taskEffects.target, String(workerAgentId)),
          ),
        );
      expect(workerStop).toMatchObject({
        state: "pending",
        payload: { reason: "terminal error" },
      });
      const transitionsBeforeExit = (
        await db.select().from(events).where(eq(events.taskId, taskId))
      ).filter(
        (event) =>
          event.payload.type === "TaskStateTransition" &&
          event.payload.changedAxes.includes("outcome"),
      ).length;

      await handleRuntimeSignal(
        identifiedRuntimeSignal({
          type: "AgentExited",
          agentId: String(coordinatorAgentId),
          exitCode: null,
          signal: null,
          exitReason: "error",
        }),
        await fakeCtx(db, runtimeId, 121),
      );

      expect(await readTaskStatus(db, taskId)).toBe("failed");
      const transitionsAfterExit = (
        await db.select().from(events).where(eq(events.taskId, taskId))
      ).filter(
        (event) =>
          event.payload.type === "TaskStateTransition" &&
          event.payload.changedAxes.includes("outcome"),
      ).length;
      expect(transitionsAfterExit).toBe(transitionsBeforeExit);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps a deliberately stopped coordinator and its task nonterminal", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { coordinatorAgentId, workerAgentId, taskId } =
        await seedIdentifiedWorkflowWithTwoAgents(db, {
          workerRuntimeId: runtimeId,
          coordinatorRuntimeId: runtimeId,
        });
      const stoppedAt = new Date();
      await db
        .update(agents)
        .set({
          state: "unknown",
          pid: null,
          intentionalStopAt: stoppedAt,
          stopReason: "user_stop",
        })
        .where(eq(agents.id, coordinatorAgentId));

      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      await handleRuntimeSignal(
        identifiedRuntimeSignal({
          type: "SpawnFailed",
          agentId: String(coordinatorAgentId),
          error: "spawn cancelled after stop",
        }),
        await fakeCtx(db, runtimeId, 122),
      );

      expect(await readTaskStatus(db, taskId)).toBe("running");
      const [coordinator] = await db.select().from(agents).where(eq(agents.id, coordinatorAgentId));
      expect(coordinator).toMatchObject({
        state: "unknown",
        pid: null,
        intentionalStopAt: stoppedAt,
        stopReason: "user_stop",
      });
      const [worker] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
      expect(worker?.state).toBe("working");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps an exact worker failure nonterminal", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { workerAgentId, taskId } = await seedIdentifiedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });

      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      await handleRuntimeSignal(
        identifiedRuntimeSignal({
          type: "SpawnFailed",
          agentId: String(workerAgentId),
          error: "worktree checkout failed",
        }),
        await fakeCtx(db, runtimeId, 123),
      );

      expect(await readTaskStatus(db, taskId)).toBe("running");
      const [worker] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
      expect(worker).toMatchObject({ state: "errored", pid: null });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("AgentExited keeps a tripped loop breaker", () => {
  it("keeps errorType=nudge_loop and state=errored on exit", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { coordinatorAgentId } = await seedIdentifiedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });

      // Put coordinator in nudge_loop-errored state with an active pid, as would
      // happen when the loop circuit breaker fires.
      await db
        .update(agents)
        .set({ state: "errored", errorType: "nudge_loop", pid: 1234 })
        .where(eq(agents.id, coordinatorAgentId));

      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      const signal: import("@/server/runtime/protocol").RuntimeSignal = identifiedRuntimeSignal({
        type: "AgentExited",
        agentId: String(coordinatorAgentId),
        exitCode: 1,
        signal: null,
        exitReason: "error",
      });

      await handleRuntimeSignal(signal, await fakeCtx(db, runtimeId, 110));

      const row = (
        await db.select().from(agents).where(eq(agents.id, coordinatorAgentId)).limit(1)
      )[0];
      // The process is gone, the breaker is not: the sidebar and every
      // automatic revival path read these two columns.
      expect(row?.state).toBe("errored");
      expect(row?.pid).toBeNull();
      expect(row?.errorType).toBe("nudge_loop");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("non-idle AgentStateChanged guard — stale errorType (Bug 3a defense-in-depth)", () => {
  it("WHERE clause allows state transition when state=unknown with stale errorType=nudge_loop", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { workerAgentId } = await seedIdentifiedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });

      // Simulate the pre-fix post-AgentExited state: unknown + stale nudge_loop.
      // The non-idle guard now requires BOTH state='errored' AND errorType='nudge_loop',
      // so this combination must NOT block the state transition.
      await db
        .update(agents)
        .set({ state: "unknown", errorType: "nudge_loop", pid: null })
        .where(eq(agents.id, workerAgentId));

      // Run the EXACT UPDATE predicate from the non-idle guard in signals.ts.
      // If this returns a row, signals.ts would advance the state (no StopAgent).
      // If it returns 0 rows, signals.ts would call StopAgent — that's the bug.
      const updated = await db
        .update(agents)
        .set({ state: "working" })
        .where(
          and(
            eq(agents.id, workerAgentId),
            sql`(${agents.state} <> 'errored' OR ${agents.errorType} IS NULL OR ${agents.errorType} <> 'nudge_loop')`,
          ),
        )
        .returning();

      // Must return exactly 1 row — the guard did NOT block the transition.
      // (0 rows → signals.ts would have sent StopAgent; this is the pre-fix bug.)
      expect(updated.length).toBe(1);
      expect(updated[0]?.state).toBe("working");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("end-to-end Bug 3a regression — errored+nudge_loop exit, user reset, fresh spawn", () => {
  it("coordinator can transition to working after a user reset lifts the breaker", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { coordinatorAgentId } = await seedIdentifiedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });

      // Put COORDINATOR in nudge_loop-errored with a pid (the pre-exit state).
      // Using the coordinator ensures the coordinator-exit cascade fires on
      // AgentExited, which flips the task to 'failed'. handleTaskQuiescence then
      // returns immediately (failed tasks are skipped), avoiding concurrent
      // fire-and-forget DB ops that would race against pglite.close().
      await db
        .update(agents)
        .set({ state: "errored", errorType: "nudge_loop", pid: 76 })
        .where(eq(agents.id, coordinatorAgentId));

      const { handleRuntimeSignal } = await import("@/server/runtime/signals");

      // Step 1: coordinator exits — the breaker survives it.
      await handleRuntimeSignal(
        identifiedRuntimeSignal({
          type: "AgentExited",
          agentId: String(coordinatorAgentId),
          exitCode: 1,
          signal: null,
          exitReason: "error",
        }),
        await fakeCtx(db, runtimeId, 111),
      );

      const afterExit = (
        await db.select().from(agents).where(eq(agents.id, coordinatorAgentId)).limit(1)
      )[0];
      expect(afterExit?.state).toBe("errored");
      expect(afterExit?.errorType).toBe("nudge_loop");

      // Step 2: the user acts. The reset lifts the breaker and zeros the budget.
      const { resetCounterForUserAction } = await import("@/server/engine/system-input-counter");
      await resetCounterForUserAction(db, coordinatorAgentId);
      const afterReset = (
        await db.select().from(agents).where(eq(agents.id, coordinatorAgentId)).limit(1)
      )[0];
      expect(afterReset?.state).toBe("unknown");
      expect(afterReset?.errorType).toBeNull();
      expect(afterReset?.systemInputCount).toBe(0);

      // Step 3: Verify the non-idle guard allows the next state transition.
      // Run the EXACT WHERE predicate from signals.ts non-idle guard —
      // if it matches (returns 1 row), signals.ts would NOT send StopAgent.
      const updated = await db
        .update(agents)
        .set({ state: "working" })
        .where(
          and(
            eq(agents.id, coordinatorAgentId),
            sql`(${agents.state} <> 'errored' OR ${agents.errorType} IS NULL OR ${agents.errorType} <> 'nudge_loop')`,
          ),
        )
        .returning();

      // Must return 1 row → no StopAgent would be sent by signals.ts.
      expect(updated.length).toBe(1);
      expect(updated[0]?.state).toBe("working");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("AgentExited handler — dead-validator validation reset", () => {
  it.each([
    { retirement: false, running: false, pending: false },
    { retirement: false, running: true, pending: false },
    { retirement: true, running: false, pending: false },
    { retirement: true, running: true, pending: false },
    { retirement: true, running: true, pending: true },
  ])(
    "preserves a later pass after a delayed exit: $retirement retirement, $running running, $pending pending",
    async ({ retirement, running, pending }) => {
      const { db, pglite } = await createTestDatabase();
      const held: DeferredPostCommitWork[] = [];
      try {
        const { runtimeId } = await createTestRuntime(db, { accountId: crypto.randomUUID() });
        const f = await seedIdentifiedWorkflowWithTwoAgents(db, {
          workerRuntimeId: runtimeId,
          coordinatorRuntimeId: runtimeId,
        });
        await db
          .update(agents)
          .set({ state: "working", pid: 1111 })
          .where(eq(agents.id, f.coordinatorAgentId));
        await db
          .update(agents)
          .set({ state: "working", pid: 4321 })
          .where(eq(agents.id, f.workerAgentId));
        const insertPass = async (number: number) => {
          const id = crypto.randomUUID();
          await db.insert(validations).values({
            id,
            taskId: f.taskId,
            projectId: f.projectId,
            number,
            kind: "result",
            status: "running",
            validatorAgentId: f.workerAgentId,
            validatorExecutionGeneration: TEST_EXECUTION_IDENTITY.executionGeneration,
          });
          return id;
        };
        const passA = running ? await insertPass(20001) : null;
        const { handleRuntimeSignal } = await import("@/server/runtime/signals");
        const exit = async (sequence: number) => {
          const ctx = await fakeCtx(db, runtimeId, sequence);
          vi.mocked(connectionModule.authorityForRuntime).mockImplementation((id) =>
            id === runtimeId ? ctx.sessionAuthority : null,
          );
          await handleRuntimeSignal(
            identifiedRuntimeSignal({
              type: "AgentExited",
              agentId: String(f.workerAgentId),
              exitCode: 1,
              signal: null,
              exitReason: "error",
            }),
            ctx,
          );
          const rows = await db.select().from(taskEffects).where(eq(taskEffects.taskId, f.taskId));
          const followup = rows.find(
            (effect) =>
              effect.effectKind === "db_repair" &&
              String((effect.payload as { repairKey?: string }).repairKey).startsWith(
                "runtime_agent_exit:",
              ),
          );
          if (!followup) throw new Error("missing exit followup");
          return followup;
        };
        const captures = async () =>
          (await db.select().from(taskEffects).where(eq(taskEffects.taskId, f.taskId))).filter(
            (effect) => effect.originKey.startsWith("validator_restart_loss:exit:"),
          );
        let followup;
        if (retirement) {
          const [agent] = await db.select().from(agents).where(eq(agents.id, f.workerAgentId));
          if (!agent?.roleId) throw new Error("missing validator role");
          await db.update(roles).set({ isValidator: true }).where(eq(roles.id, agent.roleId));
          const loss = vi.spyOn(validationModule, "failRunningValidationsForAgent");
          if (pending) loss.mockRejectedValueOnce(new Error("defer retirement settlement"));
          try {
            await retireAgent(db, agent, { reason: "Retired reviewer", source: "system" });
          } finally {
            loss.mockRestore();
          }
        } else {
          followup = await exit(201);
        }
        // Hold Start's postcommit dispatch so the old tuple remains authoritative.
        await deferredPostCommitWork.run(held, () =>
          requestBrowserAgentRespawn(db, {
            projectId: f.projectId,
            taskId: f.taskId,
            agentId: f.workerAgentId,
            commandId: crypto.randomUUID(),
            userId: f.userId,
          }),
        );
        expect(held.map(({ label }) => label)).toContain("browser agent respawn");
        const passB = await insertPass(20002);
        expect(
          (await db.select().from(agents).where(eq(agents.id, f.workerAgentId)))[0],
        ).toMatchObject({
          runtimeId,
          executionGeneration: TEST_EXECUTION_IDENTITY.executionGeneration,
          turnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
          pid: null,
        });
        if (retirement) {
          followup = await exit(201);
        }
        if (!followup) throw new Error("missing delayed followup");
        expect(followup.payload).toMatchObject({ validatorLossCaptured: true });
        const before = await captures();
        if (running && !retirement) {
          expect(before).toMatchObject([
            { payload: { validatorRestartLoss: { mode: "exit", validationIds: [passA] } } },
          ]);
        } else {
          expect(before).toHaveLength(0);
        }
        await runEffectSweep(db, { effectIds: [followup.id], limit: 1 });
        expect(
          (await db.select().from(taskEffects).where(eq(taskEffects.id, followup.id)))[0]?.state,
        ).toBe("succeeded");
        if (pending) {
          const repair = (
            await db.select().from(taskEffects).where(eq(taskEffects.taskId, f.taskId))
          ).find((effect) => effect.originKey.startsWith("validator_restart_loss:retire:"));
          if (!repair) throw new Error("pending retirement witness missing");
          expect(repair.state).toBe("pending");
          await runEffectSweep(db, {
            effectIds: [repair.id],
            limit: 1,
            now: await effectRetryClock(db, { effectIds: [repair.id] }),
          });
        }
        if (passA)
          expect(
            (await db.select().from(validations).where(eq(validations.id, passA)))[0]?.status,
          ).toBe("errored");
        expect(
          (await db.select().from(validations).where(eq(validations.id, passB)))[0]?.status,
        ).toBe("running");
        expect((await captures()).map(({ id, payload }) => ({ id, payload }))).toEqual(
          before.map(({ id, payload }) => ({ id, payload })),
        );
      } finally {
        try {
          for (const work of held) await work.run(db);
          await flushBackgroundWork();
        } finally {
          await destroyTestDatabase(pglite);
        }
      }
    },
  );

  it.each([
    { mode: "drain", captures: false },
    { mode: "idle-rest", captures: false },
    { mode: "retry-preserved", captures: false },
    { mode: "replacement", captures: false },
    { mode: "user-stop-drain", captures: true },
    { mode: "user-stop-retry", captures: true },
    { mode: "disconnect", captures: true },
    { mode: "pre-spawn", captures: true },
    { mode: "different-retirement-incarnation", captures: true },
    { mode: "duplicate", captures: true },
    { mode: "duplicate-after-pause", captures: false },
    { mode: "legacy-followup", captures: true },
  ])("records the exit loss decision: $mode", async ({ mode, captures }) => {
    const { db, pglite } = await createTestDatabase();
    const drain = vi.mocked(connectionModule.isRuntimeSocketDraining);
    try {
      const { runtimeId } = await createTestRuntime(db, { accountId: crypto.randomUUID() });
      const f = await seedIdentifiedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });
      await db
        .update(agents)
        .set({ state: "working", pid: 1111 })
        .where(eq(agents.id, f.coordinatorAgentId));
      if (mode !== "pre-spawn") {
        await db
          .update(agents)
          .set({ state: "working", pid: 4321 })
          .where(eq(agents.id, f.workerAgentId));
      }
      const [agent] = await db.select().from(agents).where(eq(agents.id, f.workerAgentId));
      if (!agent) throw new Error("missing validator");
      const addPass = async (number: number) => {
        const id = crypto.randomUUID();
        await db.insert(validations).values({
          id,
          taskId: f.taskId,
          projectId: f.projectId,
          number,
          kind: "result",
          status: "running",
          validatorAgentId: agent.id,
          validatorExecutionGeneration: agent.executionGeneration,
        });
        return id;
      };
      if (mode === "different-retirement-incarnation") {
        await db.transaction((tx) =>
          armValidatorRestartLoss(tx, {
            taskId: f.taskId,
            originCycle: 1,
            agentId: agent.id,
            executionGeneration: agent.executionGeneration,
            mode: "retirement",
            witnessWhenEmpty: true,
            ownerId: "retire:distinct",
            reason: "earlier process retired",
            witness: { runtimeId, spawnIncarnationId: crypto.randomUUID() },
          }),
        );
      }
      const passA = await addPass(20001);
      if (mode === "drain" || mode === "user-stop-drain") drain.mockReturnValue(true);
      if (mode === "retry-preserved" || mode === "user-stop-retry")
        await db
          .update(agents)
          .set({
            retryReason: "quota_exceeded",
            retryNotBefore: new Date("2099-01-01"),
          })
          .where(eq(agents.id, agent.id));
      if (mode.startsWith("user-stop"))
        await db
          .update(agents)
          .set({
            state: "unknown",
            pid: null,
            intentionalStopAt: new Date(),
            stopReason: "user_stop",
          })
          .where(eq(agents.id, agent.id));
      if (mode === "idle-rest" || mode === "replacement")
        await db.insert(taskEffects).values({
          id: ulid(),
          originKey: `exit-test:${mode}`,
          taskId: f.taskId,
          effectKind: "runtime_stop",
          target: String(agent.id),
          agentId: String(agent.id),
          runtimeId,
          executionGeneration: agent.executionGeneration,
          spawnIncarnationId: agent.turnIncarnationId,
          originCycle: 1,
          state: "succeeded",
          payload:
            mode === "idle-rest"
              ? { reason: IDLE_TTL_STOP_REASON }
              : {
                  reason: "manual replacement",
                  manualReplacement: { commandId: "start", restartBudget: "manual_reset" },
                },
        });
      if (mode === "disconnect")
        await db.transaction(async (tx) => {
          const applied = await appendAndProjectAgentLifecycle(tx, {
            taskId: f.taskId,
            agentId: agent.id,
            previousLifecycleEventId: agent.lastLifecycleEventId,
            dedupeKey: "exit-test-disconnect",
            source: "system",
            payload: {
              type: "AgentLifecycleDisconnected",
              agentId: agent.id,
              runtimeId,
              executionGeneration: agent.executionGeneration,
              spawnIncarnationId: agent.turnIncarnationId ?? "",
            },
          });
          expect(applied.applied).toBe(true);
        });
      if (mode === "duplicate-after-pause")
        await db
          .update(taskStates)
          .set({
            pausedAt: new Date(),
            pausedBy: f.userId,
          })
          .where(eq(taskStates.taskId, f.taskId));
      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      const exit = async (sequence: number) => {
        const ctx = await fakeCtx(db, runtimeId, sequence);
        vi.mocked(connectionModule.authorityForRuntime).mockImplementation((id) =>
          id === runtimeId ? ctx.sessionAuthority : null,
        );
        await handleRuntimeSignal(
          identifiedRuntimeSignal({
            type: "AgentExited",
            agentId: String(agent.id),
            exitCode: 1,
            signal: null,
            exitReason: "error",
          }),
          ctx,
        );
      };
      const rows = () => db.select().from(taskEffects).where(eq(taskEffects.taskId, f.taskId));
      const lossRows = async () =>
        (await rows()).filter((effect) =>
          effect.originKey.startsWith("validator_restart_loss:exit:"),
        );
      await exit(201);
      const capture = await lossRows();
      if (captures)
        expect(capture).toMatchObject([
          { payload: { validatorRestartLoss: { mode: "exit", validationIds: [passA] } } },
        ]);
      else expect(capture).toHaveLength(0);
      const followups = (await rows()).filter(
        (effect) =>
          effect.effectKind === "db_repair" &&
          String((effect.payload as { repairKey?: string }).repairKey).startsWith(
            "runtime_agent_exit:",
          ),
      );
      if (mode !== "duplicate-after-pause") {
        expect(followups).toHaveLength(1);
        expect(followups[0]?.payload).toMatchObject({ validatorLossCaptured: true });
      }
      if (mode.startsWith("duplicate")) {
        if (mode === "duplicate-after-pause")
          await db
            .update(taskStates)
            .set({
              pausedAt: null,
              pausedBy: null,
            })
            .where(eq(taskStates.taskId, f.taskId));
        const passB = await addPass(20002);
        await exit(202);
        expect((await lossRows()).map(({ id, payload }) => ({ id, payload }))).toEqual(
          capture.map(({ id, payload }) => ({ id, payload })),
        );
        for (const effect of (await rows()).filter(
          (row) =>
            row.effectKind === "db_repair" &&
            String((row.payload as { repairKey?: string }).repairKey).startsWith(
              "runtime_agent_exit:",
            ),
        )) {
          await runEffectSweep(db, { effectIds: [effect.id], limit: 1 });
        }
        expect(
          (await db.select().from(validations).where(eq(validations.id, passB)))[0]?.status,
        ).toBe("running");
      } else if (mode === "legacy-followup") {
        const followup = followups[0];
        const loss = capture[0];
        if (!followup || !loss) throw new Error("missing exit repairs");
        await db.delete(taskEffects).where(eq(taskEffects.id, loss.id));
        await db
          .update(taskEffects)
          .set({ payload: { repairKey: (followup.payload as { repairKey: string }).repairKey } })
          .where(eq(taskEffects.id, followup.id));
        await runEffectSweep(db, { effectIds: [followup.id], limit: 1 });
        expect(
          (await db.select().from(validations).where(eq(validations.id, passA)))[0]?.status,
        ).toBe("errored");
      } else {
        const followup = followups[0];
        if (!followup) throw new Error("missing exit follow-up");
        await runEffectSweep(db, { effectIds: [followup.id], limit: 1 });
        expect(
          (await db.select().from(validations).where(eq(validations.id, passA)))[0]?.status,
        ).toBe(captures ? "errored" : "running");
      }
    } finally {
      drain.mockRestore();
      await flushBackgroundWork();
      await destroyTestDatabase(pglite);
    }
  });

  it("a validator worker with a running validation exits: the pass is flipped to errored", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { coordinatorAgentId, workerAgentId, taskId } =
        await seedIdentifiedWorkflowWithTwoAgents(db, {
          workerRuntimeId: runtimeId,
          coordinatorRuntimeId: runtimeId,
        });
      // Keep the coordinator non-idle so the fire-and-forget quiescence pass after
      // the exit returns early (it only acts when every live agent is idle) —
      // realistic (a validator crashing while the coordinator is still working)
      // and keeps this test hermetic (no background review-flip git work).
      await db
        .update(agents)
        .set({ state: "working", pid: 1111 })
        .where(eq(agents.id, coordinatorAgentId));

      // The worker is the validator; it is mid-pass with a running validation.
      const validationId = crypto.randomUUID();
      await db.insert(validations).values({
        id: validationId,
        taskId,
        projectId: sql`(SELECT project_id FROM tasks WHERE id = ${taskId})`,
        number: 20001,
        kind: "result",
        status: "running",
        validatorAgentId: workerAgentId,
        validatorExecutionGeneration: TEST_EXECUTION_IDENTITY.executionGeneration,
      });
      // Give it a live pid so the exit mirrors a crash mid-pass.
      await db
        .update(agents)
        .set({ state: "working", pid: 4321 })
        .where(eq(agents.id, workerAgentId));

      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      await handleRuntimeSignal(
        identifiedRuntimeSignal({
          type: "AgentExited",
          agentId: String(workerAgentId),
          exitCode: 1,
          signal: null,
          exitReason: "error",
        }),
        await fakeCtx(db, runtimeId, 112),
      );
      await runEffectSweep(db, { kinds: ["db_repair"] });

      // The running validation is reset to errored with completedAt stamped —
      // no perpetual "validating…" spinner. (Pre-fix this only happened on the
      // AgentStateChanged→errored branch, never on AgentExited.)
      const after = (
        await db.select().from(validations).where(eq(validations.id, validationId)).limit(1)
      )[0];
      expect(after?.status).toBe("errored");
      expect(after?.completedAt).toBeTruthy();

      // The task itself stays running — this was a worker exit, not a coordinator
      // crash, so the failed-cascade does not fire.
      const taskRow = (await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1))[0];
      expect(await readTaskStatus(db, taskRow?.id)).toBe("running");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
