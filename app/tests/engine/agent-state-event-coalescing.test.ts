import { setTestDb } from "@/server/db/client";
import { awaitGateBeforeSettle, makeGate, pauseBeforeFirstTransaction } from "../helpers/db-gate";
import { parseUiEventWireJson } from "@/lib/ui-event-wire";
import { setRuntimeStateStream } from "../helpers/runtime-fixtures";
import {
  TEST_CONNECTION_ID,
  TEST_EXECUTION_IDENTITY,
  TEST_SPAWN_INCARNATION_ID,
  TEST_STREAM_EPOCH,
  TEST_TURN_EPOCH,
  testSignalContext,
} from "../helpers/runtime-signal";
import { afterEach, describe, expect, it } from "vitest";
import { and, asc, eq } from "drizzle-orm";
import type { WebSocket } from "ws";
import {
  agents,
  events,
  pendingAgentInputs,
  runtimeSignalReceipts,
  runtimes,
} from "@/server/db/schema";
import type { WireSignal } from "@/server/db/json-types";
import { handleRuntimeSignal } from "@/server/runtime/signals";
import { verifyAgentLifecycleProjection } from "../helpers/lifecycle-projection";
import type { RuntimeSignalContext } from "@/server/runtime/connection";
import type { RuntimeSignal } from "@/server/runtime/protocol";
import type { TaskEntityChangeFrame } from "@/lib/task-entity-frame";
import { registerUiTaskSubscriber, resetUiHubForTests } from "@/server/ui/hub";
import {
  SYSTEM_INPUT_LOOP_THRESHOLD,
  resetCounterForUserAction,
  tryIncrementAndMaybeError,
} from "@/server/engine/system-input-counter";
import { uiEventWireFromRow } from "@/server/ui/event-wire";
import { latestWorkingActivityFromUiEvents } from "@/lib/working-activity-from-ui-events";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { createTestRuntime, seedWorkflowWithTwoAgents } from "../helpers/runtime-fixtures";

let pgliteToClose: Awaited<ReturnType<typeof createTestDatabase>>["pglite"] | undefined;
let nextStateSequence = 0;

class MockWebSocket {
  readyState = 1;
  sentMessages: string[] = [];

  send(data: string): void {
    this.sentMessages.push(data);
  }
}

function asWs(mock: MockWebSocket): WebSocket {
  // eslint-disable-next-line @typescript-eslint/no-restricted-types -- the hub uses only readyState and send
  return mock as unknown as WebSocket;
}

afterEach(async () => {
  resetUiHubForTests();
  await destroyTestDatabase(pgliteToClose);
  pgliteToClose = undefined;
});

function workingPayload(
  agentId: number,
  detail: string,
): Extract<WireSignal, { type: "AgentStateChanged" }> {
  return {
    type: "AgentStateChanged",
    ...TEST_EXECUTION_IDENTITY,
    agentId: String(agentId),
    state: {
      newState: "working",
      activity: { type: "tool_call", detail },
    },
  };
}

function bareWorkingPayload(agentId: number): Extract<WireSignal, { type: "AgentStateChanged" }> {
  return {
    type: "AgentStateChanged",
    ...TEST_EXECUTION_IDENTITY,
    agentId: String(agentId),
    state: { newState: "working" },
  };
}

function statePayload(
  agentId: number,
  state: "starting" | "idle",
): Extract<WireSignal, { type: "AgentStateChanged" }> {
  return {
    type: "AgentStateChanged",
    ...TEST_EXECUTION_IDENTITY,
    agentId: String(agentId),
    state: { newState: state },
  };
}

function orderedStatePayload(
  payload: Extract<WireSignal, { type: "AgentStateChanged" }>,
): Extract<WireSignal, { type: "AgentStateChanged" }> {
  return {
    ...payload,
    streamEpoch: TEST_STREAM_EPOCH,
    stateSequence: ++nextStateSequence,
  };
}

function fakeCtx(runtimeId: string): RuntimeSignalContext {
  return testSignalContext({
    runtimeId,
    signalId: crypto.randomUUID(),
    acceptHandshake: () => {
      throw new Error("acceptHandshake should not be called");
    },
  });
}

async function setup(workerState?: "idle" | "working") {
  nextStateSequence = 0;
  const testDb = await createTestDatabase();
  pgliteToClose = testDb.pglite;
  const { runtimeId } = await createTestRuntime(testDb.db, {
    accountId: crypto.randomUUID(),
  });
  await testDb.db
    .update(runtimes)
    .set({
      status: "connected",
      activeConnectionId: TEST_CONNECTION_ID,
      activeConnectionSeq: 0,
    })
    .where(eq(runtimes.id, runtimeId));
  await setRuntimeStateStream(testDb.db, runtimeId, { epoch: TEST_STREAM_EPOCH, sequence: 0 });
  const seeded = await seedWorkflowWithTwoAgents(testDb.db, {
    workerRuntimeId: runtimeId,
    coordinatorRuntimeId: runtimeId,
    executionIdentity: TEST_EXECUTION_IDENTITY,
    ...(workerState ? { workerState } : {}),
  });
  return { db: testDb.db, runtimeId, ...seeded };
}

async function stateRows(db: TestDb, taskId: string, agentId?: number) {
  return db
    .select()
    .from(events)
    .where(
      agentId === undefined
        ? and(eq(events.taskId, taskId), eq(events.eventType, "AgentStateChanged"))
        : and(
            eq(events.taskId, taskId),
            eq(events.agentId, agentId),
            eq(events.eventType, "AgentStateChanged"),
          ),
    )
    .orderBy(asc(events.id));
}

async function runtimeLifecycleStateRows(db: TestDb, taskId: string, agentId: number) {
  return db
    .select()
    .from(events)
    .where(
      and(
        eq(events.taskId, taskId),
        eq(events.agentId, agentId),
        eq(events.eventType, "AgentLifecycleStateChanged"),
        eq(events.source, "runtime"),
      ),
    )
    .orderBy(asc(events.id));
}

async function agentRow(db: TestDb, agentId: number) {
  const [row] = await db.select().from(agents).where(eq(agents.id, agentId));
  if (!row) throw new Error(`agent ${String(agentId)} missing`);
  return row;
}

function stateName(row: typeof events.$inferSelect): string | false {
  if (row.payload.type === "AgentStateChanged") return row.payload.state.newState;
  if (row.payload.type === "AgentLifecycleStateChanged") return row.payload.state;
  return false;
}

async function sendState(
  runtimeId: string,
  payload: Extract<RuntimeSignal, { type: "AgentStateChanged" }>,
  overrides: Partial<RuntimeSignalContext> = {},
) {
  const signal = orderedStatePayload(payload);
  const ctx = { ...fakeCtx(runtimeId), ...overrides };
  const outcome = await handleRuntimeSignal(signal, ctx);
  await outcome.effects?.();
  return { signal, ctx, outcome };
}

async function commitInOrder(
  db: TestDb,
  first: "report" | "boundary",
  report: (db: TestDb) => Promise<void>,
  boundary: (db: TestDb) => Promise<void>,
): Promise<void> {
  const [winner, delayed] = first === "report" ? [report, boundary] : [boundary, report];
  const gate = makeGate();
  const gatedDb = pauseBeforeFirstTransaction(db, gate);
  setTestDb(gatedDb);
  const pending = delayed(gatedDb);
  try {
    await awaitGateBeforeSettle(gate, pending, "agent state writer before transaction");
    setTestDb(db);
    await winner(db);
  } finally {
    setTestDb(db);
    gate.release();
    await pending;
  }
}

describe("immutable runtime working AgentStateChanged history", () => {
  it("retains consecutive working facts and publishes each one", async () => {
    const { db, runtimeId, taskId, workerAgentId, membershipId, accountId, userId, projectId } =
      await setup();
    const socket = new MockWebSocket();
    const unsubscribe = registerUiTaskSubscriber(taskId, asWs(socket), "verbose", {
      membershipId,
      accountId,
      userId,
      projectId,
    });

    await sendState(runtimeId, workingPayload(workerAgentId, "Reading · first"));
    await sendState(runtimeId, workingPayload(workerAgentId, "Testing · latest"));
    unsubscribe();

    const rows = await stateRows(db, taskId, workerAgentId);
    expect(rows).toHaveLength(2);
    const [first, second] = rows;
    if (!first || !second) throw new Error("Expected both working events");
    expect(second.id > first.id).toBe(true);
    expect(second.payload).toMatchObject(workingPayload(workerAgentId, "Testing · latest"));
    expect(
      socket.sentMessages
        .map((message) => JSON.parse(message) as { id?: string })
        .flatMap((message) => (message.id === undefined ? [] : [message.id])),
    ).toEqual([first.id, second.id]);
  });

  // The journal keeps both facts. Presentation folds them to the newest
  // activity without rewriting storage.
  it("collapses immutable history on the read side", async () => {
    const { db, runtimeId, taskId, workerAgentId, membershipId, accountId, userId, projectId } =
      await setup();

    const socket = new MockWebSocket();
    const unsubscribe = registerUiTaskSubscriber(taskId, asWs(socket), "verbose", {
      membershipId,
      accountId,
      userId,
      projectId,
    });
    await sendState(runtimeId, workingPayload(workerAgentId, "Reading · first"));
    await sendState(runtimeId, workingPayload(workerAgentId, "Testing · latest"));

    unsubscribe();
    const rows = await stateRows(db, taskId, workerAgentId);
    expect(rows).toHaveLength(2);
    const second = rows.at(-1);
    if (!second) throw new Error("Expected the latest working event");
    const replayed = rows.map(uiEventWireFromRow);
    expect(latestWorkingActivityFromUiEvents(replayed, workerAgentId)).toEqual({
      activity: { type: "tool_call", detail: "Testing · latest" },
      since: second.createdAt.toISOString(),
    });

    // The live client and a database replay see the same immutable rows.
    const live = socket.sentMessages.flatMap((message) => {
      const row = parseUiEventWireJson(message);
      return row === null ? [] : [row];
    });
    expect(latestWorkingActivityFromUiEvents(live, workerAgentId)).toEqual(
      latestWorkingActivityFromUiEvents(replayed, workerAgentId),
    );
  });

  it("serializes concurrent appends for the same agent without deleting evidence", async () => {
    const { db, runtimeId, taskId, workerAgentId } = await setup();
    await sendState(runtimeId, workingPayload(workerAgentId, "Running · predecessor"));

    await Promise.all([
      sendState(runtimeId, workingPayload(workerAgentId, "Running · overlap one")),
      sendState(runtimeId, workingPayload(workerAgentId, "Running · overlap two")),
    ]);

    const rows = await stateRows(db, taskId, workerAgentId);
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row.payload.type).toBe("AgentStateChanged");
      if (row.payload.type === "AgentStateChanged") {
        expect(row.payload.state.newState).toBe("working");
      }
    }
  });

  it.each(["report", "boundary"] as const)(
    "serializes concurrent runtime idle and system error boundaries (%s commits first)",
    async (first) => {
      const { db, runtimeId, taskId, coordinatorAgentId, workerAgentId } = await setup();
      type StateSignal = Extract<RuntimeSignal, { type: "AgentStateChanged" }>;
      const dispatch = async (signal: StateSignal) => {
        const outcome = await handleRuntimeSignal(signal, fakeCtx(runtimeId));
        await outcome.effects?.();
        expect(outcome.ack).toBe("completed");
      };

      // Assign the runtime's sequence numbers before either receipt opens.
      // Both reports belong to the current snapshot and turn.
      const workerPredecessor = workingPayload(workerAgentId, "Running · worker predecessor");
      await sendState(runtimeId, workerPredecessor);
      const workerOverlap = orderedStatePayload(
        workingPayload(workerAgentId, "Running · worker overlap"),
      );
      const idle = orderedStatePayload(statePayload(workerAgentId, "idle"));
      await commitInOrder(
        db,
        first,
        () => dispatch(workerOverlap),
        () => dispatch(idle),
      );
      expect((await stateRows(db, taskId, workerAgentId)).map((row) => row.payload)).toMatchObject([
        workerPredecessor,
        ...(first === "report" ? [workerOverlap, idle] : [idle, workerOverlap]),
      ]);
      expect((await runtimeLifecycleStateRows(db, taskId, workerAgentId)).map(stateName)).toContain(
        "idle",
      );
      expect(await agentRow(db, workerAgentId)).toMatchObject({
        state: first === "report" ? "idle" : "working",
      });

      const coordinatorPredecessor = workingPayload(
        coordinatorAgentId,
        "Running · coordinator predecessor",
      );
      await sendState(runtimeId, coordinatorPredecessor);
      await db
        .update(agents)
        .set({ systemInputCount: SYSTEM_INPUT_LOOP_THRESHOLD - 1 })
        .where(eq(agents.id, coordinatorAgentId));
      const coordinatorOverlap = orderedStatePayload(
        workingPayload(coordinatorAgentId, "Running · coordinator overlap"),
      );
      await commitInOrder(
        db,
        first,
        () => dispatch(coordinatorOverlap),
        async (writer) => {
          expect(
            await tryIncrementAndMaybeError(writer, {
              taskId,
              agentId: coordinatorAgentId,
              kind: "incomplete_todos_nudge",
              expectedExecutionGeneration: 0,
            }),
          ).toEqual({ allowed: true, errored: true });
        },
      );
      // A breaker trip that commits first fences working reports for this process.
      expect(await stateRows(db, taskId, coordinatorAgentId)).toMatchObject([
        { source: "runtime", payload: coordinatorPredecessor },
        ...(first === "report" ? [{ source: "runtime", payload: coordinatorOverlap }] : []),
        {
          source: "system",
          payload: {
            type: "AgentStateChanged",
            state: { newState: "errored", errorType: "nudge_loop" },
          },
        },
      ]);
      expect(await agentRow(db, coordinatorAgentId)).toMatchObject({
        state: "errored",
        errorType: "nudge_loop",
      });
    },
  );

  it("retains idle and real working boundaries, and a UI row for every report", async () => {
    const { db, runtimeId, taskId, workerAgentId } = await setup("idle");
    await handleRuntimeSignal(
      orderedStatePayload(workingPayload(workerAgentId, "Running · before idle")),
      fakeCtx(runtimeId),
    );
    await handleRuntimeSignal(
      orderedStatePayload(statePayload(workerAgentId, "idle")),
      fakeCtx(runtimeId),
    );
    await handleRuntimeSignal(
      orderedStatePayload(workingPayload(workerAgentId, "Running · after idle")),
      fakeCtx(runtimeId),
    );
    let rows = await runtimeLifecycleStateRows(db, taskId, workerAgentId);
    expect(rows.map(stateName)).toEqual(["working", "idle", "working"]);

    await handleRuntimeSignal(
      orderedStatePayload(statePayload(workerAgentId, "starting")),
      fakeCtx(runtimeId),
    );
    await handleRuntimeSignal(
      orderedStatePayload(workingPayload(workerAgentId, "Running · after starting")),
      fakeCtx(runtimeId),
    );
    // Same state, turn and incarnation: nothing for the lifecycle chain.
    rows = await runtimeLifecycleStateRows(db, taskId, workerAgentId);
    expect(rows.map(stateName)).toEqual(["working", "idle", "working"]);
    expect((await stateRows(db, taskId, workerAgentId)).map(stateName)).toEqual([
      "working",
      "idle",
      "working",
      "starting",
      "working",
    ]);
  });

  it("preserves system state boundaries and another agent's working event", async () => {
    const { db, runtimeId, taskId, coordinatorAgentId, workerAgentId } = await setup();

    await sendState(runtimeId, workingPayload(workerAgentId, "Running · worker before system"));
    await sendState(runtimeId, workingPayload(coordinatorAgentId, "Running · coordinator"));
    await db
      .update(agents)
      .set({ systemInputCount: SYSTEM_INPUT_LOOP_THRESHOLD - 1 })
      .where(eq(agents.id, workerAgentId));
    await tryIncrementAndMaybeError(db, {
      taskId,
      agentId: workerAgentId,
      kind: "incomplete_todos_nudge",
      expectedExecutionGeneration: 0,
    });
    await resetCounterForUserAction(db, workerAgentId);
    await sendState(runtimeId, workingPayload(workerAgentId, "Running · worker after system"));

    const workerRows = await stateRows(db, taskId, workerAgentId);
    expect(workerRows).toHaveLength(3);
    expect(workerRows.map((row) => row.source)).toEqual(["runtime", "system", "runtime"]);
    expect(
      workerRows.map(
        (row) => row.payload.type === "AgentStateChanged" && row.payload.state.newState,
      ),
    ).toEqual(["working", "errored", "working"]);

    const coordinatorRows = await stateRows(db, taskId, coordinatorAgentId);
    expect(coordinatorRows).toHaveLength(1);
    expect(coordinatorRows[0]?.payload).toMatchObject(
      workingPayload(coordinatorAgentId, "Running · coordinator"),
    );
  });
});

describe("redundant runtime working reports", () => {
  it("publishes only a changed resource sample on the redundant-working path", async () => {
    const { db, runtimeId, taskId, workerAgentId, membershipId, accountId, userId, projectId } =
      await setup("idle");
    const socket = new MockWebSocket();
    const unsubscribe = registerUiTaskSubscriber(taskId, asWs(socket), "verbose", {
      membershipId,
      accountId,
      userId,
      projectId,
    });
    const working = bareWorkingPayload(workerAgentId);
    await sendState(runtimeId, working);
    const facts = await runtimeLifecycleStateRows(db, taskId, workerAgentId);
    const sample = { rssBytes: 256, cpuPercent: 0 };
    const received = () =>
      socket.sentMessages
        .map((message) => JSON.parse(message) as Pick<TaskEntityChangeFrame, "agentPatch">)
        .flatMap((message) => message.agentPatch?.agents ?? [])
        .filter((patch) => patch.resourceUsage != null);
    socket.sentMessages.length = 0;
    await sendState(runtimeId, { ...working, ...sample });
    expect(await agentRow(db, workerAgentId)).toMatchObject({ resourceUsage: sample });
    expect(received()).toContainEqual(
      expect.objectContaining({ id: workerAgentId, resourceUsage: sample }),
    );
    const sent = received().length;
    await sendState(runtimeId, { ...working, ...sample });
    await sendState(runtimeId, working);
    expect(received()).toHaveLength(sent);
    expect(await runtimeLifecycleStateRows(db, taskId, workerAgentId)).toEqual(facts);
    expect(await agentRow(db, workerAgentId)).toMatchObject({ resourceUsage: sample });
    unsubscribe();
  });

  it.each([false, true])(
    "add a UI row and advance the stream watermark without a lifecycle fact (deferred effects: %s)",
    async (deferReceiptEffects) => {
      const { db, runtimeId, taskId, workerAgentId, membershipId, accountId, userId, projectId } =
        await setup("idle");
      const socket = new MockWebSocket();
      const unsubscribe = registerUiTaskSubscriber(taskId, asWs(socket), "verbose", {
        membershipId,
        accountId,
        userId,
        projectId,
      });

      const first = await sendState(runtimeId, workingPayload(workerAgentId, "Reading · first"), {
        deferReceiptEffects,
      });
      expect(first.outcome.ack).toBe("completed");
      const afterFirst = await agentRow(db, workerAgentId);
      expect(afterFirst).toMatchObject({
        state: "working",
        runtimeObservedState: "working",
        runtimeObservedSpawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
        runtimeObservedTurnEpoch: TEST_TURN_EPOCH,
        runtimeStreamEpoch: TEST_STREAM_EPOCH,
        runtimeStreamSequence: first.signal.stateSequence,
      });
      const facts = await runtimeLifecycleStateRows(db, taskId, workerAgentId);
      expect(facts.map(stateName)).toEqual(["working"]);

      for (const payload of [
        workingPayload(workerAgentId, "Testing · second"),
        bareWorkingPayload(workerAgentId),
      ]) {
        const repeat = await sendState(runtimeId, payload, { deferReceiptEffects });
        expect(repeat.outcome).toMatchObject({
          ack: "completed",
          ackAt: deferReceiptEffects ? "commit" : "effects",
        });
        // Only the agent's applied stream high-water moves.
        expect(await agentRow(db, workerAgentId)).toEqual({
          ...afterFirst,
          runtimeStreamSequence: repeat.signal.stateSequence,
        });
      }
      unsubscribe();

      expect(await runtimeLifecycleStateRows(db, taskId, workerAgentId)).toEqual(facts);
      const rows = await stateRows(db, taskId, workerAgentId);
      expect(
        rows.map((row) =>
          row.payload.type === "AgentStateChanged" && row.payload.state.newState === "working"
            ? (row.payload.state.activity ?? null)
            : false,
        ),
      ).toEqual([
        { type: "tool_call", detail: "Reading · first" },
        { type: "tool_call", detail: "Testing · second" },
        null,
      ]);
      const sentIds = socket.sentMessages
        .map((message) => JSON.parse(message) as { id?: string })
        .flatMap((message) => (message.id === undefined ? [] : [message.id]));
      for (const row of rows) expect(sentIds.filter((id) => id === row.id)).toHaveLength(1);
      const latest = rows.at(-1);
      if (!latest) throw new Error("expected UI rows");
      // The bare report retracts the tool, which the status line holds briefly.
      expect(
        latestWorkingActivityFromUiEvents(rows.map(uiEventWireFromRow), workerAgentId),
      ).toMatchObject({
        activity: null,
        since: latest.createdAt.toISOString(),
        held: { activity: { type: "tool_call", detail: "Testing · second" } },
      });
      await db.transaction((tx) => verifyAgentLifecycleProjection(tx, taskId, workerAgentId));
    },
  );

  it("replays a repeated redundant report without another row", async () => {
    const { db, runtimeId, taskId, workerAgentId } = await setup("idle");
    await sendState(runtimeId, workingPayload(workerAgentId, "Reading · first"));
    const redundant = await sendState(runtimeId, workingPayload(workerAgentId, "Testing · once"), {
      deferReceiptEffects: true,
    });
    expect(redundant.outcome).toMatchObject({ ack: "completed", ackAt: "commit" });
    const row = await agentRow(db, workerAgentId);
    const uiRows = await stateRows(db, taskId, workerAgentId);
    const facts = await runtimeLifecycleStateRows(db, taskId, workerAgentId);
    expect(uiRows).toHaveLength(2);
    expect(facts).toHaveLength(1);

    const replay = await handleRuntimeSignal(redundant.signal, redundant.ctx);
    expect(replay.ack).toBe("replayed");
    expect(await stateRows(db, taskId, workerAgentId)).toEqual(uiRows);
    expect(await runtimeLifecycleStateRows(db, taskId, workerAgentId)).toEqual(facts);
    expect(await agentRow(db, workerAgentId)).toEqual(row);
    const [receipt] = await db
      .select({ result: runtimeSignalReceipts.result })
      .from(runtimeSignalReceipts)
      .where(
        and(
          eq(runtimeSignalReceipts.runtimeId, runtimeId),
          eq(runtimeSignalReceipts.signalId, redundant.ctx.signalId),
        ),
      );
    expect(receipt?.result).toBe("completed");
  });

  it("applies a same-tuple delivery start in full", async () => {
    const { db, runtimeId, taskId, workerAgentId } = await setup("idle");
    await sendState(runtimeId, workingPayload(workerAgentId, "Reading · first"));
    const deliveryAttemptId = crypto.randomUUID();
    const inputId = crypto.randomUUID();
    await db.insert(pendingAgentInputs).values({
      id: inputId,
      taskId,
      targetAgentId: workerAgentId,
      kind: "review_notice",
      payload: "Check the boundary",
      dispatchClaimedAt: new Date(),
      deliveryAttemptId,
      sentSpawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
    });

    await sendState(runtimeId, {
      ...workingPayload(workerAgentId, "Reading · delivered"),
      startedDeliveryId: deliveryAttemptId,
    });

    expect(
      await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, inputId)),
    ).toHaveLength(0);
    expect((await runtimeLifecycleStateRows(db, taskId, workerAgentId)).map(stateName)).toEqual([
      "working",
      "working",
    ]);
  });

  it("appends a lifecycle fact when the turn changes", async () => {
    const { db, runtimeId, taskId, workerAgentId } = await setup("idle");
    await sendState(runtimeId, workingPayload(workerAgentId, "Reading · first"));
    await sendState(runtimeId, {
      ...workingPayload(workerAgentId, "Reading · next turn"),
      turnEpoch: TEST_TURN_EPOCH + 1,
    });

    const facts = await runtimeLifecycleStateRows(db, taskId, workerAgentId);
    expect(facts.map((fact) => fact.payload)).toMatchObject([
      { type: "AgentLifecycleStateChanged", state: "working", turnEpoch: TEST_TURN_EPOCH },
      { type: "AgentLifecycleStateChanged", state: "working", turnEpoch: TEST_TURN_EPOCH + 1 },
    ]);
    expect(await agentRow(db, workerAgentId)).toMatchObject({
      turnEpoch: TEST_TURN_EPOCH + 1,
      runtimeObservedTurnEpoch: TEST_TURN_EPOCH + 1,
    });
  });
});
