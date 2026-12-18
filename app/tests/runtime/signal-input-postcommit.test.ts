import { currentRuntimeConnectionMock } from "../helpers/runtime-connection-mocks";
import * as connectionModule from "@/server/runtime/connection";
import * as commandsModule from "@/server/runtime/commands";
import { checkedSpyOn } from "../helpers/runtime-command-mocks";
import { flushBackgroundWork } from "@/server/engine/background";
import { getColumns } from "drizzle-orm";
import { runtimeStateStreamCursors } from "@/server/db/schema";
import { setRuntimeStateStream } from "../helpers/runtime-fixtures";
/* eslint-disable @typescript-eslint/no-restricted-types -- production signal callbacks pass their transaction handle as AppDb. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import {
  agents,
  events,
  pendingAgentInputs,
  runtimeSignalReceipts,
  runtimes,
  todos,
} from "@/server/db/schema";
import { getDb } from "@/server/db/client";
import { hasOrderedProjectionStateIdentity } from "@/server/runtime/protocol";
import { advanceRuntimeSignalPrefix } from "@/server/runtime/state-stream-order";
import * as delivery from "@/server/engine/delivery";
import * as pendingInputOutbox from "@/server/engine/pending-input-outbox";
import * as repoFetchDue from "@/server/engine/repo-fetch-due";
import { mcpRaiseBlocker } from "@/server/engine/todo-create";
import { mcpResolveBlocker } from "@/server/engine/todos";
import { assertRuntimeIoOutsideTransaction } from "@/server/db/transaction-scope";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import {
  handleRuntimeSignal as applyRuntimeSignal,
  withRuntimeSignalReceiptRetry,
} from "@/server/runtime/signals";
import { maybeNotifyCoordinatorForWorkerSignal } from "@/server/runtime/signals/agent-state";
import { authorityForRuntime } from "@/server/runtime/connection";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { buildMcpSession, scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime, connectTestRuntime } from "../helpers/runtime-fixtures";
import { testSignalContext } from "../helpers/runtime-signal";
import { acceptRuntimeCommand } from "../helpers/runtime-command-mocks";

vi.mock("@/server/runtime/connection", { spy: true });
vi.mock("@/server/runtime/commands", { spy: true });

// Direct invocations model the transport's committed-prefix checkpoint explicitly.
async function handleRuntimeSignal(...args: Parameters<typeof applyRuntimeSignal>) {
  const outcome = await applyRuntimeSignal(...args);
  const [signal, ctx] = args;
  if (outcome.ack !== "none" && ctx.sessionAuthority && hasOrderedProjectionStateIdentity(signal)) {
    await advanceRuntimeSignalPrefix(
      getDb(),
      ctx.sessionAuthority,
      signal.streamEpoch,
      signal.stateSequence,
    );
  }
  return outcome;
}

const databases: Awaited<ReturnType<typeof createTestDatabase>>[] = [];
beforeEach(() => {
  vi.mocked(connectionModule.isRuntimeConnected).mockReturnValue(true);
  const connection = currentRuntimeConnectionMock(connectionModule);
  vi.mocked(connectionModule.authorityForRuntime).mockImplementation(
    connection.authorityForRuntime,
  );
  vi.mocked(connectionModule.runtimeHasCapability).mockImplementation(
    connection.runtimeHasCapability,
  );
  checkedSpyOn(commandsModule, "sendRuntimeCommand");
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.mocked(sendRuntimeCommand).mockReset();
  await Promise.all(databases.splice(0).map(({ pglite }) => destroyTestDatabase(pglite)));
});

async function setup() {
  const database = await createTestDatabase();
  databases.push(database);
  const { db } = database;
  const task = await scaffoldTask(db, {
    taskStatus: "running",
    coordinatorState: "idle",
    workerState: "working",
  });
  if (!task.worker) throw new Error("worker missing");
  const workerId = task.worker.id;
  const { runtimeId } = await createTestRuntime(db, {
    accountId: task.accountId,
  });
  const connection = await connectTestRuntime(db, runtimeId);
  const streamEpoch = crypto.randomUUID();
  const spawnIncarnationId = crypto.randomUUID();
  await db
    .update(runtimes)
    .set({
      lastUsageProbeAt: new Date(),
    })
    .where(eq(runtimes.id, runtimeId));
  await setRuntimeStateStream(db, runtimeId, { epoch: streamEpoch });
  await db
    .update(agents)
    .set({ runtimeId, turnIncarnationId: spawnIncarnationId, turnEpoch: 1, pid: 42 })
    .where(inArray(agents.id, [task.coordinator.id, workerId]));
  const signalId = crypto.randomUUID();
  const authority = authorityForRuntime(runtimeId);
  if (!authority) throw new Error("runtime authority missing");
  const ctx = testSignalContext({
    runtimeId,
    connectionId: connection.connectionId,
    signalId,
    sessionAuthority: authority,
    isSessionAuthoritative: () => true,
  });
  return { db, task, workerId, runtimeId, streamEpoch, spawnIncarnationId, signalId, ctx };
}

describe("signal pending-input drain after commit", () => {
  it.each(["current", "unclaimed", "stale"] as const)(
    "ordinary Idle drains only sendable demand: %s claim",
    async (claimKind) => {
      const { db, task, workerId, streamEpoch, spawnIncarnationId, ctx } = await setup();
      vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
      const drain = vi.spyOn(delivery, "dispatchPendingInputsForAgent");
      const id = crypto.randomUUID();
      const attempt = crypto.randomUUID();
      await db.insert(pendingAgentInputs).values({
        id,
        taskId: task.taskId,
        targetAgentId: workerId,
        kind: "review_notice",
        payload: "pending answer",
        ...(claimKind === "unclaimed"
          ? {}
          : {
              dispatchClaimedAt: new Date(),
              deliveryAttemptId: attempt,
              sentSpawnIncarnationId:
                claimKind === "current" ? spawnIncarnationId : crypto.randomUUID(),
            }),
      });
      await handleRuntimeSignal(
        {
          type: "AgentStateChanged",
          agentId: String(workerId),
          executionGeneration: 0,
          spawnIncarnationId,
          streamEpoch,
          stateSequence: 1,
          turnEpoch: 1,
          state: { newState: "idle" },
        },
        ctx,
      );
      await flushBackgroundWork();
      const ownDrains = drain.mock.calls.filter(([, agentId]) => agentId === workerId);
      const sends = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.filter(
          ([, command]) => command.type === "SendInput" && command.agentId === String(workerId),
        );
      const [row] = await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, id));
      expect(row).toBeDefined();
      if (claimKind === "current") {
        // An unresolved ACK retains the exact claim without creating Idle send demand.
        expect(ownDrains).toHaveLength(0);
        expect(sends).toHaveLength(0);
        expect(row?.deliveryAttemptId).toBe(attempt);
      } else {
        expect(ownDrains).toHaveLength(1);
        expect(sends).toHaveLength(1);
        expect(row?.deliveryAttemptId).not.toBe(attempt);
      }
      expect(row?.sentSpawnIncarnationId).toBe(spawnIncarnationId);
      expect(row?.dispatchClaimedAt).toBeInstanceOf(Date);
    },
  );

  it.each(["SpawnFailed", "AgentStateChanged"] as const)(
    "%s commits the worker notice and receipt before sending it",
    async (type) => {
      const { db, task, workerId, runtimeId, streamEpoch, spawnIncarnationId, signalId, ctx } =
        await setup();
      let committedSends = 0;
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        assertRuntimeIoOutsideTransaction(args[1].type);
        if (args[1].type === "SendInput") {
          const [receipt] = await db
            .select()
            .from(runtimeSignalReceipts)
            .where(
              and(
                eq(runtimeSignalReceipts.runtimeId, runtimeId),
                eq(runtimeSignalReceipts.signalId, signalId),
              ),
            );
          expect(receipt?.result).toBe("completed");
          const rows = await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.targetAgentId, task.coordinator.id));
          expect(rows).toHaveLength(1);
          expect(rows[0]?.payload).toContain("worker");
          committedSends += 1;
        }
        return acceptRuntimeCommand(...args);
      });
      const common = {
        agentId: String(workerId),
        executionGeneration: 0,
        spawnIncarnationId,
        streamEpoch,
        stateSequence: 1,
      };
      await handleRuntimeSignal(
        type === "SpawnFailed"
          ? { type, ...common, error: "permanent spawn failure" }
          : {
              type,
              ...common,
              turnEpoch: 1,
              state: { newState: "errored", errorType: "authentication_failed" },
            },
        ctx,
      );
      // A receipt requests its drain after commit and does not wait for the pass.
      await flushBackgroundWork();
      expect(committedSends).toBe(1);
      expect(
        vi
          .mocked(sendRuntimeCommand)
          .mock.calls.filter(([, command]) => command.type === "SendInput"),
      ).toHaveLength(1);
    },
  );

  it("drains only the committed retry's worker notice", async () => {
    const { db, task, workerId, ctx } = await setup();
    await db.update(agents).set({ state: "errored" }).where(eq(agents.id, workerId));
    let committedSends = 0;
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      assertRuntimeIoOutsideTransaction(args[1].type);
      if (args[1].type === "SendInput") committedSends += 1;
      return acceptRuntimeCommand(...args);
    });
    let attempts = 0;
    await withRuntimeSignalReceiptRetry(db, () =>
      db.transaction(async (tx) => {
        attempts += 1;
        await maybeNotifyCoordinatorForWorkerSignal(
          {
            type: "AgentExited",
            agentId: String(workerId),
            exitCode: 1,
            signal: null,
            exitReason: "error",
          },
          ctx.sessionAuthority ?? undefined,
          tx as unknown as typeof db,
          { notificationId: "worker-retry-notice", throwOnFailure: true },
        );
        expect(sendRuntimeCommand).not.toHaveBeenCalled();
        if (attempts === 1) throw Object.assign(new Error("deadlock"), { code: "40P01" });
      }),
    );
    expect(attempts).toBe(2);
    await flushBackgroundWork();
    expect(committedSends).toBe(1);
    const rows = await db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.taskId, task.taskId));
    expect(rows).toHaveLength(1);
  });

  it("drops a rolled-back notice and its pending drain", async () => {
    const { db, task, workerId, ctx } = await setup();
    await db.update(agents).set({ state: "errored" }).where(eq(agents.id, workerId));
    const signal = {
      type: "SpawnFailed" as const,
      agentId: String(workerId),
      error: "permanent failure",
    };
    await expect(
      withRuntimeSignalReceiptRetry(db, () =>
        db.transaction(async (tx) => {
          await maybeNotifyCoordinatorForWorkerSignal(
            signal,
            ctx.sessionAuthority ?? undefined,
            tx as unknown as typeof db,
          );
          expect(sendRuntimeCommand).not.toHaveBeenCalled();
          throw new Error("roll back receipt");
        }),
      ),
    ).rejects.toThrow("roll back receipt");
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
    expect(
      await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, task.taskId)),
    ).toHaveLength(0);
  });
});

describe("Working evidence after a worker raises a blocker", () => {
  it("leaves the raiser's state alone, consumes delivery, then accepts Idle and resolution", async () => {
    const { db, task, workerId, runtimeId, streamEpoch, spawnIncarnationId, signalId, ctx } =
      await setup();
    vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
    const worker = async () => {
      const [row] = await db.select().from(agents).where(eq(agents.id, workerId));
      if (!row) throw new Error("worker missing");
      return row;
    };
    const stateEvents = () =>
      db
        .select()
        .from(events)
        .where(
          and(
            eq(events.lifecycleAgentId, workerId),
            eq(events.eventType, "AgentLifecycleStateChanged"),
            eq(events.source, "runtime"),
          ),
        );
    await db
      .update(agents)
      .set({ runningMs: 1234, runningSince: new Date(0) })
      .where(eq(agents.id, workerId));
    const deliveryAttemptId = crypto.randomUUID();
    const inputId = crypto.randomUUID();
    await db.insert(pendingAgentInputs).values({
      id: inputId,
      taskId: task.taskId,
      targetAgentId: workerId,
      kind: "review_notice",
      payload: "Check the boundary",
      dispatchClaimedAt: new Date(),
      deliveryAttemptId,
      sentSpawnIncarnationId: spawnIncarnationId,
    });
    const blocker = await mcpRaiseBlocker(db, buildMcpSession(task, "worker", { runtimeId }), {
      content: "Need a boundary decision",
    });
    const raised = await worker();
    expect(raised).toMatchObject({
      state: "working",
      runningMs: 1234,
      runningSince: new Date(0),
      stoppedAt: null,
    });
    const common = {
      type: "AgentStateChanged" as const,
      agentId: String(workerId),
      executionGeneration: 0,
      spawnIncarnationId,
      streamEpoch,
      turnEpoch: 1,
    };
    const working = {
      ...common,
      stateSequence: 1,
      state: { newState: "working" as const },
      startedDeliveryId: deliveryAttemptId,
    };
    await handleRuntimeSignal(working, ctx);
    const observed = await worker();
    expect(observed).toMatchObject({
      state: "working",
      runtimeObservedState: "working",
      runtimeObservedSpawnIncarnationId: spawnIncarnationId,
      runtimeObservedTurnEpoch: 1,
      turnEpoch: 1,
      runningMs: raised.runningMs,
      runningSince: raised.runningSince,
      stoppedAt: null,
    });
    expect(observed.runtimeObservedAt).toBeInstanceOf(Date);
    expect(
      await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, inputId)),
    ).toHaveLength(0);
    const [receipt] = await db
      .select()
      .from(runtimeSignalReceipts)
      .where(
        and(
          eq(runtimeSignalReceipts.runtimeId, runtimeId),
          eq(runtimeSignalReceipts.signalId, signalId),
        ),
      );
    expect(receipt?.result).toBe("completed");
    const [runtime] = await db
      .select({
        ...getColumns(runtimes),
        epoch: runtimeStateStreamCursors.epoch,
        sequence: runtimeStateStreamCursors.sequence,
      })
      .from(runtimes)
      .leftJoin(runtimeStateStreamCursors, eq(runtimeStateStreamCursors.runtimeId, runtimes.id))
      .where(eq(runtimes.id, runtimeId));
    expect(runtime?.sequence).toBe(1);
    const facts = await stateEvents();
    expect(facts).toHaveLength(1);
    expect(facts[0]?.payload).toMatchObject({ state: "working", turnEpoch: 1 });

    await handleRuntimeSignal(working, ctx);
    expect(await stateEvents()).toEqual(facts);
    expect(await worker()).toEqual(observed);
    expect(
      await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, inputId)),
    ).toHaveLength(0);

    await handleRuntimeSignal(
      {
        ...common,
        stateSequence: 2,
        state: { newState: "idle" },
      },
      { ...ctx, signalId: crypto.randomUUID() },
    );
    expect(await worker()).toMatchObject({
      state: "idle",
      runtimeObservedState: "idle",
      runningSince: null,
    });
    const [openBlocker] = await db.select().from(todos).where(eq(todos.id, blocker.todoId));
    expect(openBlocker?.completed).toBe(false);

    await mcpResolveBlocker(db, buildMcpSession(task, "coordinator", { runtimeId }), {
      id: blocker.id,
      resolution: "Use the agreed boundary",
    });
    const [resolved] = await db.select().from(todos).where(eq(todos.id, blocker.todoId));
    expect(resolved?.completed).toBe(true);
    await handleRuntimeSignal(
      {
        ...common,
        stateSequence: 3,
        turnEpoch: 2,
        state: { newState: "working" },
      },
      { ...ctx, signalId: crypto.randomUUID() },
    );
    const resumed = await worker();
    expect(resumed).toMatchObject({
      state: "working",
      runtimeObservedState: "working",
      turnEpoch: 2,
    });
    expect(resumed.runningSince).toBeInstanceOf(Date);
  });

  it.each([
    { name: "idle with no todo", state: "idle", kind: null, completed: false },
    { name: "idle with a completed blocker", state: "idle", kind: "blocker", completed: true },
    { name: "idle with an open question", state: "idle", kind: "question", completed: false },
    { name: "idle with an open blocker", state: "idle", kind: "blocker", completed: false },
  ] as const)("accepts Working for $name", async ({ state, kind, completed }) => {
    const { db, task, workerId, streamEpoch, spawnIncarnationId, ctx } = await setup();
    vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
    await db.update(agents).set({ state, runningSince: null }).where(eq(agents.id, workerId));
    if (kind !== null) {
      await db.insert(todos).values({
        id: crypto.randomUUID(),
        taskId: task.taskId,
        seq: 1,
        kind,
        completed,
        content: "Boundary decision",
        createdByAgentId: workerId,
        targetType: "agent",
        targetAgentId: task.coordinator.id,
      });
    }
    await handleRuntimeSignal(
      {
        type: "AgentStateChanged",
        agentId: String(workerId),
        executionGeneration: 0,
        spawnIncarnationId,
        streamEpoch,
        stateSequence: 1,
        turnEpoch: 1,
        state: { newState: "working" },
      },
      ctx,
    );
    const [worker] = await db.select().from(agents).where(eq(agents.id, workerId));
    expect(worker).toMatchObject({
      state: "working",
      runtimeObservedState: "working",
    });
    expect(worker?.runningSince).toBeInstanceOf(Date);
  });
});

describe("steer delivery proof after turn completion", () => {
  async function completedTurn() {
    const setupResult = await setup();
    const { db, task, workerId, spawnIncarnationId, streamEpoch, ctx } = setupResult;
    vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
    const inputId = crypto.randomUUID();
    const deliveryAttemptId = crypto.randomUUID();
    await db.insert(pendingAgentInputs).values({
      id: inputId,
      taskId: task.taskId,
      targetAgentId: workerId,
      kind: "review_notice",
      payload: "steered answer",
      dispatchClaimedAt: new Date(),
      deliveryAttemptId,
      sentSpawnIncarnationId: spawnIncarnationId,
    });
    const completion = {
      type: "AgentStateChanged" as const,
      agentId: String(workerId),
      executionGeneration: 0,
      spawnIncarnationId,
      streamEpoch,
      stateSequence: 1,
      turnEpoch: 1,
      state: { newState: "idle" as const },
    };
    await handleRuntimeSignal(completion, { ...ctx, signalId: crypto.randomUUID() });
    const [idle] = await db.select().from(agents).where(eq(agents.id, workerId));
    expect(idle).toMatchObject({ state: "idle", turnEpoch: 1, runningSince: null });
    const pending = () =>
      db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, inputId));
    expect(await pending()).toHaveLength(1);
    return {
      ...setupResult,
      inputId,
      deliveryAttemptId,
      idle,
      pending,
      settlement: { ...completion, stateSequence: 2, startedDeliveryId: deliveryAttemptId },
    };
  }

  it("consumes the tagged Idle receipt without reconnect or a new Working transition", async () => {
    const { db, workerId, runtimeId, ctx, pending, idle, settlement } = await completedTurn();
    await handleRuntimeSignal(settlement, ctx);
    expect(await pending()).toHaveLength(0);
    const [after] = await db.select().from(agents).where(eq(agents.id, workerId));
    expect(after).toMatchObject({
      state: "idle",
      turnEpoch: 1,
      runningSince: null,
      runningMs: idle?.runningMs,
      runtimeObservedState: "idle",
      runtimeObservedTurnEpoch: 1,
    });
    const [receipt] = await db
      .select()
      .from(runtimeSignalReceipts)
      .where(
        and(
          eq(runtimeSignalReceipts.runtimeId, runtimeId),
          eq(runtimeSignalReceipts.signalId, ctx.signalId),
        ),
      );
    expect(receipt?.result).toBe("completed");
    const beforeReplay = await db
      .select()
      .from(events)
      .where(eq(events.lifecycleAgentId, workerId));
    await handleRuntimeSignal(settlement, ctx);
    expect(await pending()).toHaveLength(0);
    expect(await db.select().from(events).where(eq(events.lifecycleAgentId, workerId))).toEqual(
      beforeReplay,
    );
    expect(
      vi
        .mocked(sendRuntimeCommand)
        .mock.calls.some(
          ([, command]) => command.type === "SendInput" && command.text === "steered answer",
        ),
    ).toBe(false);
  });

  it.each(["attempt", "incarnation", "generation", "turn", "sequence"] as const)(
    "keeps the claim when the receipt has a mismatched %s",
    async (mismatch) => {
      const { db, runtimeId, ctx, pending, settlement } = await completedTurn();
      // A sequence is stale only at or below the snapshot floor: frames of
      // other tasks overtake this agent's, so the applied cursor cannot say.
      if (mismatch === "sequence")
        await setRuntimeStateStream(db, runtimeId, { snapshotSequence: 1 });
      const stale = {
        ...settlement,
        ...(mismatch === "attempt" ? { startedDeliveryId: crypto.randomUUID() } : {}),
        ...(mismatch === "incarnation" ? { spawnIncarnationId: crypto.randomUUID() } : {}),
        ...(mismatch === "generation" ? { executionGeneration: 7 } : {}),
        ...(mismatch === "turn" ? { turnEpoch: 0 } : {}),
        ...(mismatch === "sequence" ? { stateSequence: 1 } : {}),
      };
      await handleRuntimeSignal(stale, ctx);
      expect(await pending()).toHaveLength(1);
      await handleRuntimeSignal(
        { ...settlement, stateSequence: 3 },
        { ...ctx, signalId: crypto.randomUUID() },
      );
      expect(await pending()).toHaveLength(0);
      const [agent] = await db
        .select()
        .from(agents)
        .where(eq(agents.id, Number(settlement.agentId)));
      expect(agent).toMatchObject({ state: "idle", turnEpoch: 1 });
    },
  );

  it("rolls consumption back with a failed receipt and consumes on redelivery", async () => {
    const { db, runtimeId, ctx, pending, settlement } = await completedTurn();
    const consume = pendingInputOutbox.consumeDeliveredInput;
    const failure = new Error("receipt failure after consumption");
    const spy = vi
      .spyOn(pendingInputOutbox, "consumeDeliveredInput")
      .mockImplementationOnce(async (...args) => {
        expect(await consume(...args)).toBe(true);
        throw failure;
      });
    await expect(handleRuntimeSignal(settlement, ctx)).rejects.toThrow(failure.message);
    spy.mockRestore();
    expect(await pending()).toHaveLength(1);
    expect(
      await db
        .select()
        .from(runtimeSignalReceipts)
        .where(
          and(
            eq(runtimeSignalReceipts.runtimeId, runtimeId),
            eq(runtimeSignalReceipts.signalId, ctx.signalId),
          ),
        ),
    ).toHaveLength(0);
    const [runtime] = await db
      .select({
        ...getColumns(runtimes),
        epoch: runtimeStateStreamCursors.epoch,
        sequence: runtimeStateStreamCursors.sequence,
      })
      .from(runtimes)
      .leftJoin(runtimeStateStreamCursors, eq(runtimeStateStreamCursors.runtimeId, runtimes.id))
      .where(eq(runtimes.id, runtimeId));
    expect(runtime?.sequence).toBe(1);
    await handleRuntimeSignal(settlement, ctx);
    expect(await pending()).toHaveLength(0);
  });
});

describe("supervisor fetch hint", () => {
  it("finishes the signal while the fetch it started is still pending", async () => {
    const { workerId, spawnIncarnationId, ctx } = await setup();
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetch = vi.spyOn(repoFetchDue, "handleRepoFetchDue").mockImplementation(() => held);
    const signal = {
      type: "RepoFetchDue" as const,
      agentId: String(workerId),
      executionGeneration: 0,
      spawnIncarnationId,
    };
    await handleRuntimeSignal(signal, ctx);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]?.slice(1)).toEqual([ctx.sessionAuthority, signal]);
    release();
    await flushBackgroundWork();
  });
});
