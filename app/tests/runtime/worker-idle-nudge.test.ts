import { defaultDormancyDeps, runDormancySweepForTask } from "@/server/engine/dormancy";
import {
  dispatchDormantWakeRepair,
  ensureAgentRunningForPendingInput,
  wakeConversationalTaskInTransaction,
} from "@/server/engine/dormancy-wake";
import { tasks } from "@/server/db/schema";
import * as incompleteTodosNudge from "@/server/engine/incomplete-todos-nudge";
import { pauseTaskExecution, resumeTaskExecution } from "@/server/engine/task-pause";
import { scaffoldTask } from "../helpers/fixtures";
import { formatTaskSessionClaimForTest } from "../helpers/session-claims";
import { getMcpJwtSecret, signMcpJwt } from "@/server/mcp/auth";
import { handleMcpRequest } from "@/server/mcp/handler";
import { insertPendingAgentInput } from "@/server/engine/pending-input-insert";
import {
  pendingInputCancellations,
  runtimeSignalReceipts,
  taskEffects,
  taskStates,
  taskAgentResumeOwners,
} from "@/server/db/schema";
import { makeGate, awaitGateBeforeSettle } from "../helpers/db-gate";
import type { RawData as WsRawData } from "ws";
import { ensureQueuedInputOwner, hasPendingStartDemand } from "@/server/engine/spawn-repair";
import { drainPendingInputsForRuntime } from "@/server/engine/delivery";
import {
  activeAgentsSignal,
  signalEnvelope,
  TEST_CONNECTION_ID,
  TEST_SPAWN_INCARNATION_ID,
  TEST_STREAM_EPOCH,
} from "../helpers/runtime-signal";
import { describe, expect, it, beforeEach, vi } from "vitest";
import WebSocket from "../helpers/runtime-test-websocket";
import { resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import {
  RUNTIME_PROTOCOL_VERSION,
  controlPlaneToRuntimeMessageSchema,
  signalAckSchema,
} from "@/server/runtime/protocol";
import { agents, events, pendingAgentInputs, roles, todos } from "@/server/db/schema";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { createTestRuntime, seedWorkflowWithTwoAgents } from "../helpers/runtime-fixtures";
import { socketCheckpoint, startRuntimeWsTestServer } from "../helpers/runtime-ws-server";
import { must, waitFor } from "../helpers/assert";
import {
  dispatchPendingInputsForAgent,
  ensurePendingInputsDrainable,
} from "@/server/engine/delivery";
import { drainTaskQuiescenceJobs } from "@/server/engine/task-quiescence-job";
import * as documentManifest from "@/server/engine/document-manifest";

// Counts quiescence passes that ran to completion. The two retained-input cases
// below need proof the durable scheduler job got all the way through
// `handleTaskQuiescence`, and no nudge is a reliable marker for that: every one
// of them declines while an input sits in the agent's queue.
const quiescence = vi.hoisted(() => ({ completed: 0 }));
vi.mock("@/server/engine/review", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/engine/review")>();
  return {
    ...actual,
    handleTaskQuiescence: vi.fn(async (...args: Parameters<typeof actual.handleTaskQuiescence>) => {
      await actual.handleTaskQuiescence(...args);
      quiescence.completed += 1;
    }),
  };
});

beforeEach(() => {
  quiescence.completed = 0;
  resetRuntimeConnectionsForTests();
});

function wsRawToUtf8(raw: WsRawData): string {
  if (typeof raw === "string") return raw;
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString("utf8");
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  return Buffer.from(raw).toString("utf8");
}

function handshakeMessage(runtimeId: string, apiKey: string, connectionId: string) {
  return JSON.stringify(
    signalEnvelope({
      connectionId,
      type: "Handshake",
      store: { encrypted: false, tokenKid: null },
      runtimeId,
      apiKey,
      version: "test",
      capabilities: [],
      availableAdapters: [{ id: "claude", name: "Claude", models: [] }],
    }),
  );
}

function agentStateChangedIdleMessage(agentId: number) {
  return JSON.stringify(
    signalEnvelope({
      type: "AgentStateChanged",
      agentId: String(agentId),
      state: { newState: "idle" },
    }),
  );
}

function agentStateChangedWorkingMessage(
  agentId: number,
  turnEpoch: number,
  startedDeliveryId: string,
) {
  return JSON.stringify(
    signalEnvelope({
      type: "AgentStateChanged",
      agentId: String(agentId),
      state: { newState: "working" },
      turnEpoch,
      startedDeliveryId,
    }),
  );
}

interface CapturedCommand {
  commandId: string;
  command: { type: string; agentId?: string | number; text?: string; deliveryAttemptId?: string };
}

async function connectAndHandshake(
  db: TestDb,
  port: number,
  runtimeId: string,
  apiKey: string,
  opts?: {
    rejectCommandType?: string;
    rejectCommandCount?: number;
    connectionId?: string;
    streamEpoch?: string;
    /**
     * Hold back a REJECTING `commandAck` this long. The dispatcher marks a row
     * delivered before it sends and clears the mark from its catch, so a slow
     * rejection is what widens that in-flight window — the CI condition, made
     * explicit instead of waited for.
     */
    rejectAckDelayMs?: number;
  },
): Promise<{
  ws: WebSocket;
  sentCommands: CapturedCommand[];
  ackedSignalIds: string[];
  emittedAcks: { commandId: string; accepted: boolean }[];
}> {
  const sentCommands: CapturedCommand[] = [];
  const emittedAcks: { commandId: string; accepted: boolean }[] = [];
  const ackedSignalIds: string[] = [];
  let remainingRejections = opts?.rejectCommandCount ?? Number.POSITIVE_INFINITY;
  const connectionId = opts?.connectionId ?? TEST_CONNECTION_ID;
  const streamEpoch = opts?.streamEpoch ?? TEST_STREAM_EPOCH;
  const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/runtime`);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => {
      resolve();
    });
    ws.once("error", reject);
  });
  // Capture all commands sent by control plane to this runtime client
  ws.on("message", (raw) => {
    const text = wsRawToUtf8(raw);
    try {
      const parsed = controlPlaneToRuntimeMessageSchema.safeParse(JSON.parse(text));
      if (parsed.success) {
        const reject =
          parsed.data.command.type === opts?.rejectCommandType && remainingRejections > 0;
        if (reject && Number.isFinite(remainingRejections)) remainingRejections -= 1;
        sentCommands.push({
          commandId: parsed.data.commandId,
          command: parsed.data.command,
        });
        // Auto-ack so the control plane doesn't hang waiting for ack
        const sendAck = () => {
          emittedAcks.push({ commandId: parsed.data.commandId, accepted: !reject });
          ws.send(
            JSON.stringify({
              v: RUNTIME_PROTOCOL_VERSION,
              kind: "commandAck",
              commandId: parsed.data.commandId,
              accepted: !reject,
              ...(reject && {
                error: "rejected by runtime",
              }),
            }),
          );
        };
        if (reject && opts.rejectAckDelayMs !== undefined) {
          setTimeout(sendAck, opts.rejectAckDelayMs);
        } else {
          sendAck();
        }
      }
      const ack = signalAckSchema.safeParse(JSON.parse(text));
      if (ack.success) ackedSignalIds.push(ack.data.signalId);
    } catch {
      // ignore parse errors
    }
  });
  ws.send(handshakeMessage(runtimeId, apiKey, connectionId));
  await ws.waitForAdmission();
  const runtimeAgents = await db.select().from(agents).where(eq(agents.runtimeId, runtimeId));
  ws.send(
    JSON.stringify(
      signalEnvelope(
        activeAgentsSignal(
          runtimeAgents.map((agent) => ({
            agentId: String(agent.id),
            executionGeneration: agent.executionGeneration,
            spawnIncarnationId: agent.turnIncarnationId ?? "00000000-0000-4000-8000-000000000004",
            turnEpoch: agent.turnEpoch,
            state: agent.state === "dreaming" ? "memory_update" : agent.state,
            pid: agent.pid,
            worktreePath: agent.worktreePath,
          })),
          connectionId,
          { streamEpoch, stateSequenceHighWater: 0 },
        ),
      ),
    ),
  );
  await ws.waitForReady();
  return { ws, sentCommands, ackedSignalIds, emittedAcks };
}

function getSendInputsForAgent(cmds: CapturedCommand[], agentId: number): CapturedCommand[] {
  return cmds.filter(
    (c) => c.command.type === "SendInput" && c.command.agentId === String(agentId),
  );
}

/** Close WS and await the close event so server.close() can drain all connections. */
function closeWs(ws: WebSocket): Promise<void> {
  return new Promise<void>((resolve) => {
    if (ws.readyState === WebSocket.CLOSED) {
      resolve();
      return;
    }
    ws.once("close", () => {
      resolve();
    });
    ws.terminate(); // forcibly terminate so server sees the close immediately
  });
}

describe("worker idle nudge", () => {
  async function parkQuietTask(db: TestDb, taskId: string) {
    const now = new Date("2026-08-30T12:00:00Z");
    await db
      .update(tasks)
      .set({ updatedAt: new Date("2026-08-30T10:00:00Z") })
      .where(eq(tasks.id, taskId));
    expect(
      await runDormancySweepForTask(db, taskId, {
        ...defaultDormancyDeps,
        now: () => now,
        nudgeBeforeRest: () => Promise.resolve(false),
      }),
    ).toMatchObject({ phase: "parked" });
  }

  async function queueTodoReminder(db: TestDb, taskId: string, agentId: number) {
    const id = ulid();
    await db.insert(pendingAgentInputs).values({
      id,
      taskId,
      targetAgentId: agentId,
      payload: "You have an incomplete todo.",
      kind: "incomplete_todos_nudge",
      dispatchGuard: { kind: "nudge", nudgeKind: "incomplete_todos_nudge" },
    });
    return id;
  }

  it.each(["dispatch", "ensure", "direct wake", "spawn owner", "deferred recovery"] as const)(
    "retires a parked todo reminder without a wake through %s",
    async (path) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "unknown" });
        await parkQuietTask(db, s.taskId);
        let repairEffectId: string | undefined;
        if (path === "deferred recovery") {
          const demandId = ulid();
          await db.insert(pendingAgentInputs).values({
            id: demandId,
            taskId: s.taskId,
            targetAgentId: s.coordinator.id,
            kind: "user_chat",
            payload: "Separate accepted input",
          });
          const wake = await db.transaction((tx) =>
            wakeConversationalTaskInTransaction(tx, s.taskId, new Date(), {
              pendingInputId: demandId,
            }),
          );
          expect(wake.verdict).toBe("deferred");
          repairEffectId = must(wake.attemptId, "wake repair id");
          const [repair] = await db
            .select()
            .from(taskEffects)
            .where(eq(taskEffects.id, repairEffectId));
          expect(repair?.conversationWakeRequiresPendingInput).toBe(true);
          await db.delete(pendingAgentInputs).where(eq(pendingAgentInputs.id, demandId));
        }
        const reminder = await queueTodoReminder(db, s.taskId, s.coordinator.id);
        switch (path) {
          case "dispatch":
            await dispatchPendingInputsForAgent(db, s.coordinator.id);
            break;
          case "ensure":
            await ensurePendingInputsDrainable(db, s.coordinator.id);
            break;
          case "direct wake":
            expect((await ensureAgentRunningForPendingInput(db, reminder)).verdict).toBe("refused");
            break;
          case "spawn owner":
            await ensureQueuedInputOwner(db, { taskId: s.taskId, agentId: s.coordinator.id });
            break;
          case "deferred recovery": {
            const id = must(repairEffectId, "wake repair id");
            await dispatchDormantWakeRepair(db, {
              taskId: s.taskId,
              agentId: s.coordinator.id,
              repairEffectId: id,
            });
            const [repair] = await db.select().from(taskEffects).where(eq(taskEffects.id, id));
            expect(repair).toMatchObject({ state: "succeeded", result: null });
            break;
          }
        }
        expect(
          await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, reminder)),
        ).toHaveLength(0);
        expect(
          (await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId)))[0],
        ).toMatchObject({ phase: "assess", assessMode: "dormant" });
        expect(
          await db
            .select()
            .from(taskEffects)
            .where(
              and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "runtime_wake")),
            ),
        ).toHaveLength(0);
        expect(
          await db
            .select()
            .from(taskEffects)
            .where(
              and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "runtime_spawn")),
            ),
        ).toHaveLength(0);
        expect(
          await db
            .select()
            .from(taskEffects)
            .where(and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "db_repair"))),
        ).toHaveLength(path === "deferred recovery" ? 1 : 0);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("wakes for real input behind a parked todo reminder", async () => {
    const { db, pglite } = await createTestDatabase();
    const server = await startRuntimeWsTestServer();
    let ws: WebSocket | undefined;
    try {
      const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "unknown" });
      const runtime = await createTestRuntime(db, { accountId: s.accountId });
      const client = await connectAndHandshake(db, server.port, runtime.runtimeId, runtime.apiKey);
      ws = client.ws;
      await parkQuietTask(db, s.taskId);
      // A parked task can still have a live coordinator while its stop settles.
      await db
        .update(agents)
        .set({
          state: "idle",
          pid: 1234,
          runtimeId: runtime.runtimeId,
          turnIncarnationId: TEST_SPAWN_INCARNATION_ID,
        })
        .where(eq(agents.id, s.coordinator.id));
      const reminder = await queueTodoReminder(db, s.taskId, s.coordinator.id);
      const realInput = ulid();
      await db.insert(pendingAgentInputs).values({
        id: realInput,
        taskId: s.taskId,
        targetAgentId: s.coordinator.id,
        payload: "Please continue with new work.",
        kind: "user_chat",
      });
      expect(await ensurePendingInputsDrainable(db, s.coordinator.id)).toBe("start");
      await server.settle();
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, reminder)),
      ).toHaveLength(0);
      expect(
        (await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId)))[0],
      ).toMatchObject({ phase: "execute" });
      expect(
        await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "TaskResumed"))),
      ).toHaveLength(1);
    } finally {
      if (ws) await closeWs(ws);
      await server.close();
      await destroyTestDatabase(pglite);
    }
  });

  it("defers live and already-selected stranded Idle claims until a dormant task wakes", async () => {
    const { db, pglite } = await createTestDatabase();
    const server = await startRuntimeWsTestServer();
    let ws: WebSocket | undefined;
    const originalSettleIdle = incompleteTodosNudge.maybeQueueIncompleteTodosNudge;
    const settled = new Map<number, incompleteTodosNudge.IncompleteTodosNudgeOutcome>();
    const settleIdle = vi
      .spyOn(incompleteTodosNudge, "maybeQueueIncompleteTodosNudge")
      .mockImplementation(async (writer, args) => {
        const outcome = await originalSettleIdle(writer, args);
        settled.set(args.agent.id, outcome);
        return outcome;
      });
    try {
      const s = await scaffoldTask(db, { coordinatorState: "unknown", workerState: "idle" });
      const worker = must(s.worker, "assignment worker");
      const runtime = await createTestRuntime(db, { accountId: s.accountId });
      const client = await connectAndHandshake(db, server.port, runtime.runtimeId, runtime.apiKey);
      ws = client.ws;
      await db
        .update(agents)
        .set({
          runtimeId: runtime.runtimeId,
          turnIncarnationId: TEST_SPAWN_INCARNATION_ID,
          runtimeObservedState: "idle",
          runtimeObservedSpawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
          runtimeObservedAt: new Date("2026-08-30T10:00:00Z"),
        })
        .where(eq(agents.id, worker.id));
      await db.insert(todos).values({
        id: ulid(),
        taskId: s.taskId,
        seq: 1,
        content: "Inspect work",
        kind: "assignment",
        targetType: "agent",
        targetAgentId: worker.id,
        createdByAgentId: s.coordinator.id,
      });
      const [candidate] = await incompleteTodosNudge.readStrandedIdleTodosCandidates(db, {
        after: null,
        runtimeId: runtime.runtimeId,
        now: new Date("2026-08-30T12:00:00Z"),
        limit: 10,
      });
      expect(candidate?.agentId).toBe(worker.id);
      await db.update(agents).set({ state: "unknown" }).where(eq(agents.id, worker.id));
      await parkQuietTask(db, s.taskId);
      await db
        .update(agents)
        .set({
          state: "working",
          pid: 2456,
          runtimeObservedState: "working",
        })
        .where(eq(agents.id, worker.id));
      ws.send(agentStateChangedIdleMessage(worker.id));
      expect(
        await waitFor(() => settled.get(worker.id), {
          timeout: 5_000,
          message: "runtime Idle did not reach reminder settlement",
        }),
      ).toBe("deferred");
      await server.settle();
      expect(
        await incompleteTodosNudge.nudgeStrandedIdleTodosAgent(
          db,
          must(candidate, "stranded candidate").agentId,
        ),
      ).toBe("deferred");
      expect((await db.select().from(agents).where(eq(agents.id, worker.id)))[0]).toMatchObject({
        systemInputCount: 0,
        idleTodosNudgeKey: null,
      });
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, s.taskId)),
      ).toHaveLength(0);
      expect(getSendInputsForAgent(client.sentCommands, worker.id)).toHaveLength(0);
      // A legitimate wake, followed by a current Idle, may settle the todo.
      await db.update(agents).set({ state: "idle" }).where(eq(agents.id, s.coordinator.id));
      expect(
        await db.transaction((tx) => wakeConversationalTaskInTransaction(tx, s.taskId, new Date())),
      ).toMatchObject({ resumed: true });
      await db.update(agents).set({ state: "working" }).where(eq(agents.id, worker.id));
      ws.send(agentStateChangedIdleMessage(worker.id));
      await waitFor(
        async () => {
          const [updated] = await db.select().from(agents).where(eq(agents.id, worker.id));
          return updated?.systemInputCount === 1 ? true : null;
        },
        { timeout: 5_000, message: "current Idle after wake did not charge reminder" },
      );
      await server.settle();
      expect((await db.select().from(agents).where(eq(agents.id, worker.id)))[0]).toMatchObject({
        systemInputCount: 1,
      });
    } finally {
      settleIdle.mockRestore();
      if (ws) await closeWs(ws);
      await server.close();
      await destroyTestDatabase(pglite);
    }
  });

  async function staleReminderJourney(duringPause: boolean) {
    const { db, pglite } = await createTestDatabase();
    const server = await startRuntimeWsTestServer();
    const gate = makeGate();
    const settleGate = makeGate();
    let ws: WebSocket | undefined;
    let idleSettled: Promise<void> | undefined;
    let workerId = -1;
    let runtimeId = "";
    let matched = 0;
    const incarnation = TEST_SPAWN_INCARNATION_ID;
    const idleId = crypto.randomUUID();
    const inputId = crypto.randomUUID();
    const workingId = crypto.randomUUID();
    const exitId = crypto.randomUUID();
    const originalQuery = pglite.query.bind(pglite);
    // Pause BEFORE the real root query, not inside PGlite's transaction mutex.
    const query = vi.spyOn(pglite, "query").mockImplementation((...args) => {
      if (
        workerId >= 0 &&
        args[0].startsWith("select exists") &&
        args[0].includes("dream_wake:%") &&
        args[0].includes("sent_spawn_incarnation_id") &&
        args[1]?.includes(workerId) &&
        args[1].includes(runtimeId) &&
        args[1].includes(incarnation)
      ) {
        matched += 1;
        if (matched === 1) {
          gate.arrive();
          return gate.released.then(() => originalQuery(...args));
        }
      }
      return originalQuery(...args);
    });
    const settle = incompleteTodosNudge.maybeQueueIncompleteTodosNudge;
    const settled = duringPause
      ? vi
          .spyOn(incompleteTodosNudge, "maybeQueueIncompleteTodosNudge")
          .mockImplementation(async (...args) => {
            const result = await settle(...args);
            if (args[1].agent.id === workerId) {
              expect(result).toBe("queued");
              settleGate.arrive();
              await settleGate.released;
            }
            return result;
          })
      : undefined;
    try {
      const s = await scaffoldTask(db, {
        coordinatorState: "working",
        workerState: "working",
        taskNumber: 1,
      });
      const worker = must(s.worker, "assignment worker");
      workerId = worker.id;
      const runtime = await createTestRuntime(db, { accountId: s.accountId });
      runtimeId = runtime.runtimeId;
      await db
        .update(agents)
        .set({ runtimeId, executionGeneration: 0, turnIncarnationId: incarnation, turnEpoch: 0 })
        .where(eq(agents.taskId, s.taskId));
      const client = await connectAndHandshake(db, server.port, runtimeId, runtime.apiKey);
      ws = client.ws;
      await server.settle();
      const assignmentId = ulid();
      const pendingId = ulid();
      const assignmentText = "Inspect the ladle boundary";
      const fullText = `[assignment #2] from coordinator: ${assignmentText} (use \`todos finish 2 --content TEXT\`)`;
      await db.insert(todos).values({
        id: assignmentId,
        taskId: s.taskId,
        seq: 2,
        content: assignmentText,
        kind: "assignment",
        targetType: "agent",
        targetAgentId: workerId,
        createdByAgentId: s.coordinator.id,
      });
      await db.transaction((tx) =>
        insertPendingAgentInput(
          tx,
          {
            id: pendingId,
            taskId: s.taskId,
            targetAgentId: workerId,
            kind: "assignment",
            refId: assignmentId,
            payload: fullText,
          },
          {
            emit: {
              kind: "assignment",
              todoSeq: 2,
              sender: { agentId: s.coordinator.id, wire: "coordinator" },
            },
          },
        ),
      );
      ws.send(
        JSON.stringify(
          signalEnvelope(
            {
              type: "AgentStateChanged",
              agentId: String(workerId),
              state: { newState: "idle" },
              executionGeneration: 0,
              spawnIncarnationId: incarnation,
              turnEpoch: 0,
              streamEpoch: TEST_STREAM_EPOCH,
              stateSequence: 1,
            },
            idleId,
          ),
        ),
      );
      idleSettled = server.settle();
      await awaitGateBeforeSettle(gate, idleSettled, "startup Idle own-work read");
      expect(await dispatchPendingInputsForAgent(db, workerId)).toBe("sent");
      await socketCheckpoint(ws);
      const [claimed] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.id, pendingId));
      expect(claimed).toMatchObject({
        taskId: s.taskId,
        targetAgentId: workerId,
        kind: "assignment",
        refId: assignmentId,
        sentSpawnIncarnationId: incarnation,
      });
      const deliveryAttemptId = must(
        claimed?.deliveryAttemptId,
        "real assignment delivery attempt",
      );
      const sent = getSendInputsForAgent(client.sentCommands, workerId).filter(
        (row) => row.command.text === fullText,
      );
      expect(sent).toHaveLength(1);
      expect(sent[0]?.command).toMatchObject({
        deliveryAttemptId,
        expectedExecutionGeneration: 0,
        expectedSpawnIncarnationId: incarnation,
      });
      // This proves client ACK emission, not control-plane ACK settlement.
      expect(client.emittedAcks.filter((ack) => ack.commandId === sent[0]?.commandId)).toEqual([
        { commandId: sent[0]?.commandId, accepted: true },
      ]);
      ws.send(
        JSON.stringify(
          signalEnvelope(
            {
              type: "InputSent",
              agentId: String(workerId),
              executionGeneration: 0,
              spawnIncarnationId: incarnation,
              turnEpoch: 1,
              text: fullText,
              timestamp: new Date().toISOString(),
            },
            inputId,
          ),
        ),
      );
      ws.send(
        JSON.stringify(
          signalEnvelope(
            {
              type: "AgentStateChanged",
              agentId: String(workerId),
              state: { newState: "working" },
              executionGeneration: 0,
              spawnIncarnationId: incarnation,
              turnEpoch: 1,
              startedDeliveryId: deliveryAttemptId,
              streamEpoch: TEST_STREAM_EPOCH,
              stateSequence: 2,
            },
            workingId,
          ),
        ),
      );
      const token = await signMcpJwt(
        {
          sub: "worker",
          task: formatTaskSessionClaimForTest(1),
          projectId: s.projectId,
          role: "worker",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );
      const response = await handleMcpRequest(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            Authorization: `Bearer ${token}`,
            "mcp-protocol-version": "2024-11-05",
            "x-unc-client": "todos",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "get_todo", arguments: { id: 2, summary_only: true } },
          }),
        }),
      );
      const body = (await response.json()) as {
        result?: { isError?: boolean; content?: { text?: string }[] };
      };
      expect(response.status).toBe(200);
      expect(body.result?.isError).not.toBe(true);
      expect(body.result?.content?.[0]?.text).toContain("completed: false");
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, pendingId)),
      ).toEqual([]);
      expect(await db.select().from(todos).where(eq(todos.id, assignmentId))).toMatchObject([
        { completed: false },
      ]);
      expect(await db.select().from(agents).where(eq(agents.id, workerId))).toMatchObject([
        {
          state: "idle",
          turnEpoch: 0,
          runtimeObservedState: "idle",
          runtimeObservedTurnEpoch: 0,
          systemInputCount: 0,
          runtimeId,
          turnIncarnationId: incarnation,
        },
      ]);
      const receiptsBefore = await db
        .select()
        .from(runtimeSignalReceipts)
        .where(eq(runtimeSignalReceipts.runtimeId, runtimeId));
      expect(receiptsBefore.find((row) => row.signalId === idleId)?.result).toBe("completed");
      expect(
        receiptsBefore.filter((row) => row.signalId === workingId || row.signalId === inputId),
      ).toEqual([]);
      const beforeEvents = await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, s.taskId), eq(events.agentId, workerId)));
      expect(
        beforeEvents.some(
          (row) => row.payload.type === "McpToolCall" && row.payload.tool === "get_todo",
        ),
      ).toBe(true);
      expect(
        await db
          .select()
          .from(pendingInputCancellations)
          .where(eq(pendingInputCancellations.agentId, workerId)),
      ).toMatchObject([{ deliveryAttemptId, spawnIncarnationId: incarnation, agentId: workerId }]);
      gate.release();
      if (duringPause) {
        await awaitGateBeforeSettle(
          settleGate,
          must(idleSettled, "held Idle"),
          "committed reminder settlement",
        );
        const [charged] = await db.select().from(agents).where(eq(agents.id, workerId));
        expect(charged).toMatchObject({
          systemInputCount: 1,
          runtimeObservedState: "idle",
          runtimeObservedTurnEpoch: 0,
        });
        expect(
          await db
            .select({ kind: pendingAgentInputs.kind })
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.targetAgentId, workerId)),
        ).toEqual([{ kind: "incomplete_todos_nudge" }]);
        await pauseTaskExecution(db, {
          taskId: s.taskId,
          userId: s.userId,
          commandId: `pause-stale:${ulid()}`,
        });
        const [paused] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
        expect(paused?.pausedAt).toBeInstanceOf(Date);
        settleGate.release();
      }
      await idleSettled;
      await server.settle();
      expect(matched).toBe(1);
      expect(await db.select().from(agents).where(eq(agents.id, workerId))).toMatchObject([
        { state: "working", turnEpoch: 1, runtimeObservedTurnEpoch: 1 },
      ]);
      const settledReceipts = await db
        .select()
        .from(runtimeSignalReceipts)
        .where(eq(runtimeSignalReceipts.runtimeId, runtimeId));
      expect(
        settledReceipts
          .filter((row) => row.signalId === inputId || row.signalId === workingId)
          .map((row) => row.result),
      ).toEqual(["completed", "completed"]);
      const ownEvents = await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, s.taskId), eq(events.agentId, workerId)));
      const pending = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, workerId));
      const [owner] = await db.select().from(agents).where(eq(agents.id, workerId));
      // Enqueue is legitimate; the completed FIFO turn makes this reminder stale.
      expect(
        ownEvents.filter(
          (row) =>
            row.payload.type === "SystemInput" && row.payload.kind === "incomplete_todos_nudge",
        ),
      ).toHaveLength(1);
      expect(pending.filter((row) => row.kind === "incomplete_todos_nudge")).toHaveLength(1);
      expect(owner?.systemInputCount).toBe(1);
      const nudge = must(
        pending.find((row) => row.kind === "incomplete_todos_nudge"),
        "owned reminder",
      );
      if (duringPause) {
        const [paused] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
        expect(paused?.pausedAt).toBeInstanceOf(Date);
        expect(nudge.createdAt.getTime()).toBeLessThanOrEqual(
          must(paused?.pausedAt, "pause timestamp").getTime(),
        );
        expect(nudge.dispatchGuard).toMatchObject({
          kind: "nudge",
          idle: { executionGeneration: 0, spawnIncarnationId: incarnation, turnEpoch: 0 },
        });
        client.sentCommands.length = 0;
        expect(await dispatchPendingInputsForAgent(db, workerId)).toBe("queue");
        await socketCheckpoint(ws);
        expect(getSendInputsForAgent(client.sentCommands, workerId)).toEqual([]);
        expect(
          await db
            .select({ id: pendingAgentInputs.id })
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.id, nudge.id)),
        ).toEqual([{ id: nudge.id }]);
        await resumeTaskExecution(db, {
          taskId: s.taskId,
          userId: s.userId,
          commandId: `resume-stale:${ulid()}`,
        });
        const [resumed] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
        expect(resumed?.pausedAt).toBeNull();
        const [resumeOwner] = await db
          .select()
          .from(taskAgentResumeOwners)
          .where(eq(taskAgentResumeOwners.agentId, workerId));
        expect(resumeOwner).toMatchObject({
          state: "admitted",
          stopProvenAt: null,
          predecessorExecutionGeneration: 0,
          predecessorSpawnIncarnationId: incarnation,
        });
        expect(await dispatchPendingInputsForAgent(db, workerId)).toBe("queue");
        await socketCheckpoint(ws);
        expect(getSendInputsForAgent(client.sentCommands, workerId)).toEqual([]);
        expect(
          await db
            .select({ id: pendingAgentInputs.id })
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.id, nudge.id)),
        ).toEqual([{ id: nudge.id }]);
      } else {
        client.sentCommands.length = 0;
        await dispatchPendingInputsForAgent(db, workerId);
        await socketCheckpoint(ws);
        await server.settle();
        expect(getSendInputsForAgent(client.sentCommands, workerId)).toEqual([]);
        expect(
          await db
            .select({ id: pendingAgentInputs.id })
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.targetAgentId, workerId)),
        ).toEqual([]);
        expect(await hasPendingStartDemand(db, workerId)).toBe(false);
      }
      ws.send(
        JSON.stringify(
          signalEnvelope(
            {
              type: "AgentExited",
              agentId: String(workerId),
              executionGeneration: 0,
              spawnIncarnationId: incarnation,
              exitCode: duringPause ? 0 : 23,
              signal: null,
              exitReason: duringPause ? "stopped" : "error",
              streamEpoch: TEST_STREAM_EPOCH,
              stateSequence: 3,
            },
            exitId,
          ),
        ),
      );
      await server.settle();
      const [exitReceipt] = await db
        .select()
        .from(runtimeSignalReceipts)
        .where(
          and(
            eq(runtimeSignalReceipts.runtimeId, runtimeId),
            eq(runtimeSignalReceipts.signalId, exitId),
          ),
        );
      expect(exitReceipt).toMatchObject({ signalType: "AgentExited", result: "completed" });
      const [terminal] = (
        await db.select().from(events).where(eq(events.agentId, workerId))
      ).filter(
        (event) =>
          event.payload.type === "AgentLifecycleExited" &&
          event.payload.executionGeneration === 0 &&
          event.payload.spawnIncarnationId === incarnation,
      );
      expect(terminal).toBeDefined();
      const [terminalOwner] = await db.select().from(agents).where(eq(agents.id, workerId));
      if (duringPause) {
        const [retained] = await db
          .select()
          .from(taskAgentResumeOwners)
          .where(eq(taskAgentResumeOwners.agentId, workerId));
        expect(retained).toMatchObject({
          predecessorExecutionGeneration: 0,
          predecessorSpawnIncarnationId: incarnation,
          stopProofId: must(terminal, "exact original exit event").id,
        });
        expect(retained?.stopProvenAt).toBeInstanceOf(Date);
        const stops = (
          await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId))
        ).filter(
          (effect) =>
            effect.effectKind === "runtime_stop" &&
            effect.agentId === String(workerId) &&
            effect.spawnIncarnationId === incarnation,
        );
        expect(stops).toHaveLength(1);
        expect(stops[0]).toMatchObject({
          state: "succeeded",
          payload: { taskPause: { resumeOwnerId: retained?.id } },
        });
        if (terminalOwner?.turnIncarnationId === incarnation) {
          expect(terminalOwner).toMatchObject({
            runtimeObservedState: "unknown",
            lastLifecycleEventId: terminal?.id,
          });
        } else {
          expect(retained).toMatchObject({
            state: "launching",
            successorExecutionGeneration: terminalOwner?.executionGeneration,
            successorSpawnIncarnationId: terminalOwner?.turnIncarnationId,
          });
        }
      }

      expect(
        await db
          .select({ id: pendingAgentInputs.id })
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.id, nudge.id)),
      ).toEqual([]);
      expect(await hasPendingStartDemand(db, workerId)).toBe(false);
      expect(getSendInputsForAgent(client.sentCommands, workerId)).toEqual([]);
      if (duringPause) {
        const [resumeOwner] = await db
          .select()
          .from(taskAgentResumeOwners)
          .where(eq(taskAgentResumeOwners.agentId, workerId));
        expect(resumeOwner).toMatchObject({
          state: "admitted",
          predecessorExecutionGeneration: 0,
          predecessorSpawnIncarnationId: incarnation,
        });
        expect(resumeOwner?.stopProvenAt).toBeInstanceOf(Date);
        const suppression = (
          await db.select().from(events).where(eq(events.agentId, workerId))
        ).filter(
          (event) =>
            event.payload.type === "SystemInputSuppressed" &&
            event.payload.pendingInputId === nudge.id,
        );
        expect(suppression).toHaveLength(1);
      }
      // Deliberate Resume's durable owner is distinct from forbidden ordinary input recovery.
      expect(
        client.sentCommands.filter(
          (row) => row.command.type === "SpawnAgent" && row.command.agentId === String(workerId),
        ),
      ).toEqual([]);
      expect(
        (await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId))).filter(
          (effect) =>
            effect.agentId === String(workerId) &&
            ["runtime_spawn", "runtime_wake", "agent_spawn_request"].includes(effect.effectKind),
        ),
      ).toEqual([]);
    } finally {
      gate.release();
      settleGate.release();
      try {
        await idleSettled;
        await server.settle();
      } finally {
        query.mockRestore();
        settled?.mockRestore();
        if (ws) await closeWs(ws);
        await server.close();
        await destroyTestDatabase(pglite);
      }
    }
  }

  it("drops an actually enqueued stale Idle reminder without delivery or crash recovery", () =>
    staleReminderJourney(false));

  it("drops a reminder settled just before a pause at the exact stop terminal during the held resume flow", () =>
    staleReminderJourney(true));

  it("keeps the socket open and retains the durable nudge when the runtime rejects it", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close, settle } = await startRuntimeWsTestServer({
      afterSignal: async (_signal, ctx) => {
        if (ctx.runtimeId) await drainPendingInputsForRuntime(db, ctx.runtimeId);
      },
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let ws: WebSocket | null = null;
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { workerAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });
      await db.insert(todos).values({
        id: ulid(),
        taskId,
        seq: 1,
        content: "Write tests",
        createdByAgentId: workerAgentId,
        kind: "todo",
        targetType: "agent",
        targetAgentId: workerAgentId,
      });
      await db.update(agents).set({ state: "working" }).where(eq(agents.id, workerAgentId));

      const result = await connectAndHandshake(db, port, runtimeId, apiKey, {
        rejectCommandType: "SendInput",
      });
      ws = result.ws;
      result.sentCommands.length = 0;
      ws.send(agentStateChangedIdleMessage(workerAgentId));

      await waitFor(
        () => (getSendInputsForAgent(result.sentCommands, workerAgentId).length > 0 ? true : null),
        { timeout: 5_000, message: "rejected worker nudge was not sent" },
      );
      await settle();

      expect(ws.readyState).toBe(WebSocket.OPEN);
      const systemInputs = await db
        .select({ id: events.id })
        .from(events)
        .where(
          and(
            eq(events.taskId, taskId),
            eq(events.agentId, workerAgentId),
            eq(events.eventType, "SystemInput"),
          ),
        );
      expect(systemInputs).toHaveLength(1);
    } finally {
      warn.mockRestore();
      if (ws) await closeWs(ws);
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it.each([{ validator: false }, { validator: true }])(
    "sends the role's nudge to a worker idle with incomplete todos (validator: $validator)",
    async ({ validator }) => {
      const { db, pglite } = await createTestDatabase();
      const { port, close } = await startRuntimeWsTestServer({
        afterSignal: async (_signal, ctx) => {
          if (ctx.runtimeId) await drainPendingInputsForRuntime(db, ctx.runtimeId);
        },
      });
      let ws: WebSocket | null = null;
      try {
        const accountId = crypto.randomUUID();
        const { runtimeId, apiKey } = await createTestRuntime(db, {
          accountId: accountId,
        });
        const { workerAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
          workerRuntimeId: runtimeId,
          coordinatorRuntimeId: runtimeId,
        });

        // Create an incomplete todo for the worker
        await db.insert(todos).values({
          id: ulid(),
          taskId,
          seq: 1,
          content: "Write tests",
          createdByAgentId: workerAgentId,
          kind: "todo",
          targetType: "agent",
          targetAgentId: workerAgentId,
        });

        await db.update(agents).set({ state: "working" }).where(eq(agents.id, workerAgentId));
        if (validator) {
          const [worker] = await db
            .select({ roleId: agents.roleId })
            .from(agents)
            .where(eq(agents.id, workerAgentId));
          await db
            .update(roles)
            .set({ isValidator: true })
            .where(eq(roles.id, must(worker, "worker row missing").roleId));
        }

        const result = await connectAndHandshake(db, port, runtimeId, apiKey);
        ws = result.ws;
        const sentCommands = result.sentCommands;
        sentCommands.length = 0; // clear handshake-phase commands

        ws.send(agentStateChangedIdleMessage(workerAgentId));

        // Should have received a SendInput command (nudge) for the worker
        const nudgeCmds = await waitFor(
          () => {
            const commands = getSendInputsForAgent(sentCommands, workerAgentId);
            return commands.length > 0 ? commands : null;
          },
          { timeout: 5_000, message: "worker incomplete-todo nudge was not sent" },
        );
        expect(nudgeCmds.length).toBeGreaterThanOrEqual(1);
        expect(nudgeCmds[0]?.command.text).toMatch(/incomplete todo/i);
        // A validator holds no todo tool; it is told to finish its pass instead.
        if (validator) {
          expect(nudgeCmds[0]?.command.text).toContain("then complete_validation");
          expect(nudgeCmds[0]?.command.text).toContain(
            "If you're blocked, use `todos raise --content TEXT`",
          );
          expect(nudgeCmds[0]?.command.text).not.toContain("`todos list`");
        } else {
          // A worker who is stuck can escalate or ask a colleague.
          expect(nudgeCmds[0]?.command.text).toContain(
            "`todos raise --content TEXT` or `todos ask AGENT --content TEXT`",
          );
          expect(nudgeCmds[0]?.command.text).toContain("`todos list`");
        }

        // Worker should still be idle in DB
        const ag = (await db.select().from(agents).where(eq(agents.id, workerAgentId)).limit(1))[0];
        expect(ag?.state).toBe("idle");
        // The reminder answers exactly the Idle that queued it.
        const [nudgeRow] = await db
          .select({ dispatchGuard: pendingAgentInputs.dispatchGuard })
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, workerAgentId));
        expect(nudgeRow?.dispatchGuard).toMatchObject({
          kind: "nudge",
          nudgeKind: "incomplete_todos_nudge",
          idle: {
            executionGeneration: ag?.executionGeneration,
            spawnIncarnationId: ag?.runtimeObservedSpawnIncarnationId,
            turnEpoch: ag?.runtimeObservedTurnEpoch,
          },
        });
      } finally {
        if (ws) await closeWs(ws);
        await close();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("drops an incomplete-todo reminder whose Idle a later turn superseded", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer();
    let ws: WebSocket | null = null;
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { workerAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });
      const result = await connectAndHandshake(db, port, runtimeId, apiKey);
      ws = result.ws;
      const [worker] = await db.select().from(agents).where(eq(agents.id, workerAgentId)).limit(1);
      if (!worker?.turnIncarnationId) throw new Error("worker incarnation missing");
      // The runtime's startup Idle reached the server after the first turn began.
      await db
        .update(agents)
        .set({
          state: "working",
          runtimeObservedState: "working",
          runtimeObservedSpawnIncarnationId: worker.turnIncarnationId,
          runtimeObservedTurnEpoch: 1,
        })
        .where(eq(agents.id, workerAgentId));
      await db.insert(pendingAgentInputs).values({
        id: ulid(),
        taskId,
        targetAgentId: workerAgentId,
        payload: "You have 1 incomplete todo",
        kind: "incomplete_todos_nudge",
        dispatchGuard: {
          kind: "nudge",
          nudgeKind: "incomplete_todos_nudge",
          idle: {
            executionGeneration: worker.executionGeneration,
            spawnIncarnationId: worker.turnIncarnationId,
            turnEpoch: 0,
          },
        },
      });
      result.sentCommands.length = 0;

      await dispatchPendingInputsForAgent(db, workerAgentId);

      expect(getSendInputsForAgent(result.sentCommands, workerAgentId)).toHaveLength(0);
      expect(
        await db
          .select({ id: pendingAgentInputs.id })
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, workerAgentId)),
      ).toEqual([]);
    } finally {
      if (ws) await closeWs(ws);
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("chases every open todo kind during planning", async () => {
    for (const todoKind of ["question", "assignment", "todo"] as const) {
      const { db, pglite } = await createTestDatabase();
      const { port, close, settle } = await startRuntimeWsTestServer({
        afterSignal: async (_signal, ctx) => {
          if (ctx.runtimeId) await drainPendingInputsForRuntime(db, ctx.runtimeId);
        },
      });
      let ws: WebSocket | null = null;
      try {
        const accountId = crypto.randomUUID();
        const { runtimeId, apiKey } = await createTestRuntime(db, {
          accountId: accountId,
        });
        const { workerAgentId, coordinatorAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
          workerRuntimeId: runtimeId,
          coordinatorRuntimeId: runtimeId,
          taskStatus: "planning",
        });

        await db.insert(todos).values({
          id: ulid(),
          taskId,
          seq: 1,
          content: "Which specs depend on the delivery ledger?",
          // A tracking todo is the worker's own; questions and assignments come from the coordinator.
          createdByAgentId: todoKind === "todo" ? workerAgentId : coordinatorAgentId,
          kind: todoKind,
          targetType: "agent",
          targetAgentId: workerAgentId,
        });

        await db.update(agents).set({ state: "working" }).where(eq(agents.id, workerAgentId));

        const result = await connectAndHandshake(db, port, runtimeId, apiKey);
        ws = result.ws;
        const sentCommands = result.sentCommands;
        sentCommands.length = 0;

        ws.send(agentStateChangedIdleMessage(workerAgentId));
        await settle();

        // Planning admits the reminder for every todo kind.
        const nudgeCmds = getSendInputsForAgent(sentCommands, workerAgentId);
        expect(nudgeCmds.length).toBe(1);
        const [agent] = await db.select().from(agents).where(eq(agents.id, workerAgentId)).limit(1);
        expect(agent?.systemInputCount).toBe(1);
      } finally {
        if (ws) await closeWs(ws);
        await close();
        await destroyTestDatabase(pglite);
      }
    }
  });

  it("does not nudge an agent that is waiting on a delegate (open outbound assignment it created)", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close, settle } = await startRuntimeWsTestServer({
      afterSignal: async (_signal, ctx) => {
        if (ctx.runtimeId) await drainPendingInputsForRuntime(db, ctx.runtimeId);
      },
    });
    let ws: WebSocket | null = null;
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { coordinatorAgentId, workerAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });

      // An inbound todo targeting the coordinator — on its own this would fire
      // the incomplete_todos_nudge when the coordinator goes idle.
      await db.insert(todos).values({
        id: ulid(),
        taskId,
        seq: 1,
        content: "Resolve the blocker",
        createdByAgentId: workerAgentId,
        kind: "todo",
        targetType: "agent",
        targetAgentId: coordinatorAgentId,
      });

      // ...but the coordinator has an open assignment it delegated to the
      // worker, so it is waiting on its delegate — the nudge must be suppressed.
      await db.insert(todos).values({
        id: ulid(),
        taskId,
        seq: 2,
        content: "Add the E2E helper",
        createdByAgentId: coordinatorAgentId,
        kind: "assignment",
        targetType: "agent",
        targetAgentId: workerAgentId,
      });

      await db.update(agents).set({ state: "working" }).where(eq(agents.id, coordinatorAgentId));

      const result = await connectAndHandshake(db, port, runtimeId, apiKey);
      ws = result.ws;
      const sentCommands = result.sentCommands;
      sentCommands.length = 0;

      ws.send(agentStateChangedIdleMessage(coordinatorAgentId));
      await settle();

      // No nudge for the coordinator — it is waiting on its delegate.
      const nudgeCmds = getSendInputsForAgent(sentCommands, coordinatorAgentId);
      expect(nudgeCmds.length).toBe(0);

      // Coordinator should be idle in DB.
      const ag = (
        await db.select().from(agents).where(eq(agents.id, coordinatorAgentId)).limit(1)
      )[0];
      expect(ag?.state).toBe("idle");
    } finally {
      if (ws) await closeWs(ws);
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("does not nudge worker when all todos are complete — coordinator is not notified either", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close, settle } = await startRuntimeWsTestServer({
      afterSignal: async (_signal, ctx) => {
        if (ctx.runtimeId) await drainPendingInputsForRuntime(db, ctx.runtimeId);
      },
    });
    let ws: WebSocket | null = null;
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { workerAgentId, coordinatorAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });

      // Create a completed todo for the worker
      await db.insert(todos).values({
        id: ulid(),
        taskId,
        seq: 1,
        content: "Write tests",
        completed: true,
        completedAt: new Date(),
        resolution: "done",
        createdByAgentId: workerAgentId,
        kind: "todo",
        targetType: "agent",
        targetAgentId: workerAgentId,
      });

      await db.update(agents).set({ state: "working" }).where(eq(agents.id, workerAgentId));

      const result = await connectAndHandshake(db, port, runtimeId, apiKey);
      ws = result.ws;
      const sentCommands = result.sentCommands;
      sentCommands.length = 0;

      ws.send(agentStateChangedIdleMessage(workerAgentId));
      await settle();

      // No nudge for the worker
      const nudgeCmds = getSendInputsForAgent(sentCommands, workerAgentId);
      expect(nudgeCmds.length).toBe(0);

      // Worker should be idle in DB
      const ag = (await db.select().from(agents).where(eq(agents.id, workerAgentId)).limit(1))[0];
      expect(ag?.state).toBe("idle");

      // The worker_todo_completed nudge was removed — a worker going idle
      // after completing its todos no longer notifies the coordinator.
      const coordCmds = getSendInputsForAgent(sentCommands, coordinatorAgentId);
      expect(coordCmds.length).toBe(0);
    } finally {
      if (ws) await closeWs(ws);
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("suppresses nudge when worker is quota-blocked with reset in the future", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close, settle } = await startRuntimeWsTestServer({
      afterSignal: async (_signal, ctx) => {
        if (ctx.runtimeId) await drainPendingInputsForRuntime(db, ctx.runtimeId);
      },
    });
    let ws: WebSocket | null = null;
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { workerAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });

      // Incomplete todo so the nudge would normally fire.
      await db.insert(todos).values({
        id: ulid(),
        taskId,
        seq: 1,
        content: "Write tests",
        createdByAgentId: workerAgentId,
        kind: "todo",
        targetType: "agent",
        targetAgentId: workerAgentId,
      });

      // Pin the agent to errored with a future quota reset, mirroring the
      // state the runtime leaves the agent in while waiting for the window
      // to roll over.
      const futureResetAt = new Date(Date.now() + 60 * 60 * 1000);
      await db
        .update(agents)
        .set({ state: "errored", retryNotBefore: futureResetAt })
        .where(eq(agents.id, workerAgentId));

      const result = await connectAndHandshake(db, port, runtimeId, apiKey);
      ws = result.ws;
      const sentCommands = result.sentCommands;
      sentCommands.length = 0;

      ws.send(agentStateChangedIdleMessage(workerAgentId));
      await settle();

      // No nudge — the gate must suppress it.
      const nudgeCmds = getSendInputsForAgent(sentCommands, workerAgentId);
      expect(nudgeCmds.length).toBe(0);

      // State must remain errored — not overwritten to idle.
      const ag = (await db.select().from(agents).where(eq(agents.id, workerAgentId)).limit(1))[0];
      expect(ag?.state).toBe("errored");
      expect(ag?.retryNotBefore?.getTime()).toBe(futureResetAt.getTime());
    } finally {
      if (ws) await closeWs(ws);
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("sends nudge to coordinator when it goes idle with incomplete todos", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer({
      afterSignal: async (_signal, ctx) => {
        if (ctx.runtimeId) await drainPendingInputsForRuntime(db, ctx.runtimeId);
      },
    });
    let ws: WebSocket | null = null;
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { coordinatorAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });

      // Create an incomplete todo for the coordinator
      await db.insert(todos).values({
        id: ulid(),
        taskId,
        seq: 1,
        content: "Review PR",
        createdByAgentId: coordinatorAgentId,
        kind: "todo",
        targetType: "agent",
        targetAgentId: coordinatorAgentId,
      });

      await db.update(agents).set({ state: "working" }).where(eq(agents.id, coordinatorAgentId));

      const result = await connectAndHandshake(db, port, runtimeId, apiKey);
      ws = result.ws;
      const sentCommands = result.sentCommands;
      sentCommands.length = 0;

      ws.send(agentStateChangedIdleMessage(coordinatorAgentId));

      // Should have received a SendInput (nudge) for the coordinator
      const nudgeCmds = await waitFor(
        () => {
          const commands = getSendInputsForAgent(sentCommands, coordinatorAgentId);
          return commands.length > 0 ? commands : null;
        },
        { timeout: 5_000, message: "incomplete-todo nudge was not sent" },
      );
      expect(nudgeCmds.length).toBeGreaterThanOrEqual(1);
      expect(nudgeCmds[0]?.command.text).toMatch(/incomplete todo/i);

      // Coordinator should be idle in DB
      const ag = (
        await db.select().from(agents).where(eq(agents.id, coordinatorAgentId)).limit(1)
      )[0];
      expect(ag?.state).toBe("idle");
    } finally {
      if (ws) await closeWs(ws);
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("projects Idle and finishes quiescence with a retained claimed input", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close, settle } = await startRuntimeWsTestServer({
      afterSignal: async (_signal, ctx) => {
        if (ctx.runtimeId) await drainPendingInputsForRuntime(db, ctx.runtimeId);
      },
    });
    let ws: WebSocket | null = null;
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { coordinatorAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
        workerState: "idle",
      });
      await db.update(agents).set({ state: "working" }).where(eq(agents.id, coordinatorAgentId));

      const pendingId = ulid();
      await db.insert(pendingAgentInputs).values({
        id: pendingId,
        taskId,
        targetAgentId: coordinatorAgentId,
        payload: "claimed input awaiting correlated consumption",
        kind: "review_notice",
      });

      const result = await connectAndHandshake(db, port, runtimeId, apiKey);
      ws = result.ws;
      await dispatchPendingInputsForAgent(db, coordinatorAgentId);
      result.sentCommands.length = 0;

      ws.send(agentStateChangedIdleMessage(coordinatorAgentId));
      await settle();
      const [idleAgent] = await db
        .select({ state: agents.state })
        .from(agents)
        .where(eq(agents.id, coordinatorAgentId));
      expect(idleAgent?.state).toBe("idle");
      expect(quiescence.completed).toBe(0);
      expect(await drainTaskQuiescenceJobs(db, { taskId })).toMatchObject({
        claimed: 1,
        failed: 0,
      });
      expect(quiescence.completed).toBe(1);

      const [retained] = await db
        .select({
          id: pendingAgentInputs.id,
          deliveryAttemptId: pendingAgentInputs.deliveryAttemptId,
        })
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.id, pendingId));
      expect(retained?.id).toBe(pendingId);
      expect(typeof retained?.deliveryAttemptId).toBe("string");
    } finally {
      if (ws) await closeWs(ws);
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("projects Idle and finishes quiescence when unclaimed input preparation keeps failing", async () => {
    const prepare = vi
      .spyOn(documentManifest, "prepareFrozenDocumentManifestRefs")
      .mockRejectedValue(new Error("document staging unavailable"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { db, pglite } = await createTestDatabase();
    const { port, close, settle } = await startRuntimeWsTestServer({
      afterSignal: async (_signal, ctx) => {
        if (ctx.runtimeId) await drainPendingInputsForRuntime(db, ctx.runtimeId);
      },
    });
    let ws: WebSocket | null = null;
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { coordinatorAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
        workerState: "idle",
      });
      await db.update(agents).set({ state: "working" }).where(eq(agents.id, coordinatorAgentId));

      const pendingId = ulid();
      await db.insert(pendingAgentInputs).values({
        id: pendingId,
        taskId,
        targetAgentId: coordinatorAgentId,
        payload: "input with a document",
        kind: "review_notice",
        documentManifest: [
          {
            projectId: "project",
            documentId: "document",
            revisionId: "revision",
            ref: "doc_1@1",
            relativePath: "documents/doc_1.md",
          },
        ],
      });

      const result = await connectAndHandshake(db, port, runtimeId, apiKey);
      ws = result.ws;
      result.sentCommands.length = 0;
      ws.send(agentStateChangedIdleMessage(coordinatorAgentId));

      await settle();
      const [idleAgent] = await db
        .select({ state: agents.state })
        .from(agents)
        .where(eq(agents.id, coordinatorAgentId));
      expect(idleAgent?.state).toBe("idle");
      expect(quiescence.completed).toBe(0);
      expect(await drainTaskQuiescenceJobs(db, { taskId })).toMatchObject({
        claimed: 1,
        failed: 0,
      });
      expect(quiescence.completed).toBe(1);
      await expect(dispatchPendingInputsForAgent(db, coordinatorAgentId)).resolves.toBe("failed");

      const [retained] = await db
        .select({
          id: pendingAgentInputs.id,
          dispatchClaimedAt: pendingAgentInputs.dispatchClaimedAt,
          deliveryAttemptId: pendingAgentInputs.deliveryAttemptId,
        })
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.id, pendingId));
      expect(retained).toEqual({
        id: pendingId,
        dispatchClaimedAt: null,
        deliveryAttemptId: null,
      });
      expect(prepare).toHaveBeenCalledTimes(4);
    } finally {
      prepare.mockRestore();
      warn.mockRestore();
      if (ws) await closeWs(ws);
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps interrupt-flushed inputs ahead of the incomplete-todo nudge", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer({
      afterSignal: async (_signal, ctx) => {
        if (ctx.runtimeId) await drainPendingInputsForRuntime(db, ctx.runtimeId);
      },
    });
    let ws: WebSocket | null = null;
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { coordinatorAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });
      await db.insert(todos).values({
        id: ulid(),
        taskId,
        seq: 1,
        content: "Finish the interrupted task",
        createdByAgentId: coordinatorAgentId,
        kind: "todo",
        targetType: "agent",
        targetAgentId: coordinatorAgentId,
      });
      await db.update(agents).set({ state: "working" }).where(eq(agents.id, coordinatorAgentId));

      const queuedAt = new Date();
      await db.insert(pendingAgentInputs).values([
        {
          id: ulid(),
          taskId,
          targetAgentId: coordinatorAgentId,
          payload: "first queued user message",
          kind: "review_notice",
          createdAt: queuedAt,
        },
        {
          id: ulid(),
          taskId,
          targetAgentId: coordinatorAgentId,
          payload: "second queued user message",
          kind: "review_notice",
          createdAt: new Date(queuedAt.getTime() + 1),
        },
      ]);

      const result = await connectAndHandshake(db, port, runtimeId, apiKey);
      ws = result.ws;
      const sentCommands = result.sentCommands;
      sentCommands.length = 0;

      await dispatchPendingInputsForAgent(db, coordinatorAgentId);
      // The handshake's drain may have framed both rows first: the lane is
      // released at the frame, so wait for the frames to reach the socket.
      await waitFor(() => getSendInputsForAgent(sentCommands, coordinatorAgentId).length === 2, {
        timeout: 2_000,
        message: "queued inputs never reached the runtime",
      });

      const flushed = getSendInputsForAgent(sentCommands, coordinatorAgentId);
      expect(flushed.map((entry) => entry.command.text)).toEqual([
        "first queued user message",
        "second queued user message",
      ]);
      const firstDeliveryId = flushed[0]?.command.deliveryAttemptId;
      const secondDeliveryId = flushed[1]?.command.deliveryAttemptId;
      expect(firstDeliveryId).toEqual(expect.any(String));
      expect(secondDeliveryId).toEqual(expect.any(String));
      expect(firstDeliveryId).not.toBe(secondDeliveryId);
      if (!firstDeliveryId || !secondDeliveryId) throw new Error("missing delivery attempt id");

      expect(
        await db
          .select({ deliveryAttemptId: pendingAgentInputs.deliveryAttemptId })
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, coordinatorAgentId)),
      ).toEqual(
        expect.arrayContaining([
          { deliveryAttemptId: firstDeliveryId },
          { deliveryAttemptId: secondDeliveryId },
        ]),
      );

      ws.send(agentStateChangedIdleMessage(coordinatorAgentId));
      await waitFor(
        async () => {
          const [agent] = await db
            .select({
              state: agents.state,
              runtimeObservedState: agents.runtimeObservedState,
            })
            .from(agents)
            .where(eq(agents.id, coordinatorAgentId))
            .limit(1);
          return agent?.runtimeObservedState === "idle" ? agent : null;
        },
        { timeout: 5_000, message: "interrupted idle signal was not applied" },
      );

      expect(getSendInputsForAgent(sentCommands, coordinatorAgentId)).toHaveLength(2);
      expect(
        getSendInputsForAgent(sentCommands, coordinatorAgentId).some((entry) =>
          entry.command.text?.includes("incomplete todo"),
        ),
      ).toBe(false);
      const [projectedIdle] = await db
        .select({ state: agents.state })
        .from(agents)
        .where(eq(agents.id, coordinatorAgentId))
        .limit(1);
      expect(projectedIdle?.state).toBe("idle");

      ws.send(agentStateChangedWorkingMessage(coordinatorAgentId, 1, firstDeliveryId));
      const [afterFirst] = await waitFor(
        async () => {
          const rows = await db
            .select({ deliveryAttemptId: pendingAgentInputs.deliveryAttemptId })
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.targetAgentId, coordinatorAgentId));
          return rows.length === 1 ? rows : null;
        },
        { timeout: 5_000, message: "first correlated input was not consumed" },
      );
      expect(afterFirst?.deliveryAttemptId).toBe(secondDeliveryId);

      ws.send(agentStateChangedWorkingMessage(coordinatorAgentId, 2, secondDeliveryId));
      await waitFor(
        async () => {
          const rows = await db
            .select({ id: pendingAgentInputs.id })
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.targetAgentId, coordinatorAgentId));
          return rows.length === 0 ? true : null;
        },
        { timeout: 5_000, message: "second correlated input was not consumed" },
      );
    } finally {
      if (ws) await closeWs(ws);
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("suppresses incomplete_todos_nudge to coordinator when coord has an open ask_user", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close, settle } = await startRuntimeWsTestServer({
      afterSignal: async (_signal, ctx) => {
        if (ctx.runtimeId) await drainPendingInputsForRuntime(db, ctx.runtimeId);
      },
    });
    let ws: WebSocket | null = null;
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { coordinatorAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });

      // Incomplete self-targeting todo for the coord — would normally trip the nudge.
      await db.insert(todos).values({
        id: ulid(),
        taskId,
        seq: 1,
        content: "Review PR",
        createdByAgentId: coordinatorAgentId,
        kind: "todo",
        targetType: "agent",
        targetAgentId: coordinatorAgentId,
      });

      // Open ask_user created by the coord.
      await db.insert(todos).values({
        id: ulid(),
        taskId,
        seq: 2,
        content: "do we ship?",
        createdByAgentId: coordinatorAgentId,
        kind: "question",
        targetType: "user",
        targetUser: "joe",
        questions: [{ content: "do we ship?" }],
      });

      await db.update(agents).set({ state: "working" }).where(eq(agents.id, coordinatorAgentId));

      const result = await connectAndHandshake(db, port, runtimeId, apiKey);
      ws = result.ws;
      const sentCommands = result.sentCommands;
      sentCommands.length = 0;

      ws.send(agentStateChangedIdleMessage(coordinatorAgentId));
      await settle();

      // No nudge for the coord — open ask_user must suppress it.
      const nudgeCmds = getSendInputsForAgent(sentCommands, coordinatorAgentId);
      expect(nudgeCmds.length).toBe(0);
    } finally {
      if (ws) await closeWs(ws);
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("suppresses incomplete_todos_nudge to worker when worker has an open raise_blocker", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close, settle } = await startRuntimeWsTestServer({
      afterSignal: async (_signal, ctx) => {
        if (ctx.runtimeId) await drainPendingInputsForRuntime(db, ctx.runtimeId);
      },
    });
    let ws: WebSocket | null = null;
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { workerAgentId, coordinatorAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });

      // Incomplete self-targeting todo for the worker.
      await db.insert(todos).values({
        id: ulid(),
        taskId,
        seq: 1,
        content: "Write tests",
        createdByAgentId: workerAgentId,
        kind: "todo",
        targetType: "agent",
        targetAgentId: workerAgentId,
      });

      // Open raise_blocker created by worker, targeting coord.
      await db.insert(todos).values({
        id: ulid(),
        taskId,
        seq: 2,
        content: "Need API spec",
        createdByAgentId: workerAgentId,
        kind: "blocker",
        targetType: "agent",
        targetAgentId: coordinatorAgentId,
      });

      // Exercise the predicate in isolation rather than the full
      // raise_blocker delivery flow.
      await db.update(agents).set({ state: "working" }).where(eq(agents.id, workerAgentId));

      const result = await connectAndHandshake(db, port, runtimeId, apiKey);
      ws = result.ws;
      const sentCommands = result.sentCommands;
      sentCommands.length = 0;

      ws.send(agentStateChangedIdleMessage(workerAgentId));
      await settle();

      const nudgeCmds = getSendInputsForAgent(sentCommands, workerAgentId);
      expect(nudgeCmds.length).toBe(0);
    } finally {
      if (ws) await closeWs(ws);
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("still nudges worker when only the coordinator is awaiting (per-agent semantics)", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer({
      afterSignal: async (_signal, ctx) => {
        if (ctx.runtimeId) await drainPendingInputsForRuntime(db, ctx.runtimeId);
      },
    });
    let ws: WebSocket | null = null;
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { workerAgentId, coordinatorAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });

      // Incomplete self-targeting todo for the worker.
      await db.insert(todos).values({
        id: ulid(),
        taskId,
        seq: 1,
        content: "Write tests",
        createdByAgentId: workerAgentId,
        kind: "todo",
        targetType: "agent",
        targetAgentId: workerAgentId,
      });

      // Open ask_user created by the COORD — unrelated to the worker.
      await db.insert(todos).values({
        id: ulid(),
        taskId,
        seq: 2,
        content: "do we ship?",
        createdByAgentId: coordinatorAgentId,
        kind: "question",
        targetType: "user",
        targetUser: "joe",
        questions: [{ content: "do we ship?" }],
      });

      await db.update(agents).set({ state: "working" }).where(eq(agents.id, workerAgentId));

      const result = await connectAndHandshake(db, port, runtimeId, apiKey);
      ws = result.ws;
      const sentCommands = result.sentCommands;
      sentCommands.length = 0;

      ws.send(agentStateChangedIdleMessage(workerAgentId));

      // Worker nudge still fires — per-agent semantics, coord's ask_user
      // doesn't affect the worker.
      const nudgeCmds = await waitFor(
        () => {
          const commands = getSendInputsForAgent(sentCommands, workerAgentId);
          return commands.length > 0 ? commands : null;
        },
        { timeout: 5_000, message: "per-agent worker nudge was not sent" },
      );
      expect(nudgeCmds.length).toBeGreaterThanOrEqual(1);
      expect(nudgeCmds[0]?.command.text).toMatch(/incomplete todo/i);
    } finally {
      if (ws) await closeWs(ws);
      await close();
      await destroyTestDatabase(pglite);
    }
  });
});
