import { removalPending } from "@/server/engine/agent-data-removal";
import * as spawnRepair from "@/server/engine/spawn-repair";
import { agentSpawnRepairTarget } from "@/server/task-state/effects/agent-spawn-identity";
import * as engineLifecycle from "@/server/engine/lifecycle";
import * as userSignals from "@/server/engine/user-signals";
import * as entityPublication from "@/server/task-state/entity-publication";
import {
  currentPublicationBatch,
  preparePublicationBatch,
  withPublicationBatch,
} from "@/server/replica/publication-batch";
import { browserPublications, installBrowserPublications } from "@/server/replica/browser";
import { LifecycleDuplicateError } from "@/server/lifecycle/duplicate-error";
import { TaskOwnerMutationConflictError } from "@/server/task-state/owner-mutations";
import * as rejectionRecord from "@/server/runtime/signal-rejection-record";
import * as runtimeCapacity from "@/server/task-state/runtime-capacity";
import * as dbRetry from "@/server/db/retry";
import { TaskLocalRuntimeProcessingError } from "@/server/runtime/task-local-processing-error";
import { LifecycleCorruptionError } from "@/server/lifecycle/reducer";
import * as runtimeLifecycle from "@/server/runtime/signals/lifecycle";
import { seedAgentLifecycleProjection } from "../helpers/lifecycle";
import { scaffoldTask, updateTaskPolicy } from "../helpers/fixtures";
import type { RawData as WsRawData } from "ws";
import {
  activeAgentsSignal,
  identifiedRuntimeSignal,
  signalEnvelope,
  TEST_CONNECTION_ID,
  TEST_SIGNAL_ID,
  TEST_SPAWN_INCARNATION_ID,
  TEST_SNAPSHOT_DIGEST,
  TEST_STREAM_EPOCH,
  TEST_RUNTIME_INSTANCE_ID,
} from "../helpers/runtime-signal";
import { createHash } from "node:crypto";
import { describe, expect, it, beforeEach, vi } from "vitest";
import WebSocket from "../helpers/runtime-test-websocket";
import {
  sendRuntimeCommand,
  sendInputCommand,
  spawnAgentCommand,
  stopAgentCommand,
} from "@/server/runtime/commands";
import {
  CommandPayloadTooLargeError,
  invalidateRuntimeSocketAuthority,
  resetRuntimeConnectionsForTests,
  localReadySessions,
  isLocalRuntimeSessionReady,
  type RuntimeSignalContext,
} from "@/server/runtime/connection";
import {
  RUNTIME_PROTOCOL_VERSION,
  MAX_SERIALIZED_RUNTIME_COMMAND_BYTES,
  serializeControlPlaneMessage,
  controlPlaneToRuntimeMessageSchema,
  type ControlPlaneToRuntimeMessage,
  type RuntimeSignal,
} from "@/server/runtime/protocol";
import { runtimeWebSocketDeps } from "@/server/runtime/signals";
import { mapWireStateToDbAgentState } from "@/server/runtime/signals/agent-state";
import { and, eq, sql } from "drizzle-orm";
import {
  agents,
  events,
  runtimeSignalRejections,
  runtimes,
  taskAgentResumeOwners,
  pendingAgentInputs,
  runtimeStateStreamCursors,
  taskEffects,
  taskStates,
  replicaPublicationRecoveries,
} from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { createTestRuntime, seedWorkflowWithTwoAgents } from "../helpers/runtime-fixtures";
import { socketCheckpoint, startRuntimeWsTestServer } from "../helpers/runtime-ws-server";
import { must, waitFor } from "../helpers/assert";
import { ulid } from "ulid";
import { reconcileAdmittedTaskResumeOwner } from "@/server/engine/task-pause";
import { insertPendingAgentInput } from "@/server/engine/pending-input-insert";
import { armLifecycleEffects, preallocateEffectIntents } from "@/server/task-state/effects/arm";
import { newWireCommandId } from "@/server/runtime/command-id";
import {
  pauseMatrix,
  seedPauseFixture,
  seedPauseChild,
  requestPauseFixtureAgent,
  readPauseTaskState,
  readPauseAgent,
  type PauseIdentity,
  type PausePhase,
} from "../helpers/pause-fixtures";
import { makeGate } from "../helpers/db-gate";

beforeEach(() => {
  resetRuntimeConnectionsForTests();
});

function wsRawToUtf8(raw: WsRawData): string {
  if (typeof raw === "string") return raw;
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString("utf8");
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  return Buffer.from(raw).toString("utf8");
}

function handshakeMessage(
  runtimeId: string,
  apiKey: string,
  connectionId: string,
  capabilities?: string[],
) {
  return JSON.stringify(
    signalEnvelope({
      connectionId,
      type: "Handshake",
      store: { encrypted: false, tokenKid: null },
      instanceId: TEST_RUNTIME_INSTANCE_ID,
      runtimeId,
      apiKey,
      version: "test",
      availableAdapters: [{ id: "claude", name: "Claude", models: [] }],
      capabilities,
    }),
  );
}

type HandshakenWebSocket = WebSocket & { connectionId: string };

async function connectAndHandshake(
  port: number,
  runtimeId: string,
  apiKey: string,
  opts?: { autoAck?: boolean; capabilities?: string[] },
): Promise<HandshakenWebSocket> {
  const connectionId = crypto.randomUUID();
  const ws = Object.assign(new WebSocket(`ws://127.0.0.1:${String(port)}/ws/runtime`), {
    connectionId,
  });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => {
      resolve();
    });
    ws.once("error", reject);
  });
  if (opts?.autoAck) {
    ws.on("message", (raw) => {
      const text = wsRawToUtf8(raw);
      const cmd = controlPlaneToRuntimeMessageSchema.safeParse(JSON.parse(text));
      if (cmd.success) {
        ws.send(
          JSON.stringify({
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: cmd.data.commandId,
            accepted: true,
          }),
        );
      }
    });
  }
  ws.send(handshakeMessage(runtimeId, apiKey, connectionId, opts?.capabilities));
  await ws.waitForAdmission();
  return ws;
}

describe("runtime WebSocket protocol", () => {
  it("drops a late signal on an invalidated socket before handler dispatch", async () => {
    const { db, pglite } = await createTestDatabase();
    const cleanup = makeGate();
    const serverSockets: RuntimeSignalContext["ws"][] = [];
    const observed: RuntimeSignal["type"][] = [];
    let completed = 0;
    const { port, close, idle } = await startRuntimeWsTestServer({
      observeSignal: (signal, ctx) => {
        observed.push(signal.type);
        if (signal.type === "Handshake") serverSockets.push(ctx.ws);
      },
      afterSignal: (signal) => {
        if (signal.type === "AuthComplete") completed += 1;
      },
      beforeSocketClosed: async () => {
        cleanup.arrive();
        await cleanup.released;
      },
    });
    let client: HandshakenWebSocket | undefined;
    try {
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: crypto.randomUUID(),
      });
      client = await connectAndHandshake(port, runtimeId, apiKey);
      const frame = JSON.stringify(signalEnvelope({ type: "AuthComplete", adapterType: "claude" }));
      client.send(frame);
      await waitFor(() => completed === 1, { message: "live signal did not finish" });
      const socket = must(serverSockets[0], "accepted server socket");
      const [before] = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
      if (!before?.activeConnectionId || before.activeConnectionSeq === null) {
        throw new Error("runtime authority missing");
      }
      const observedBefore = [...observed];
      const eventsBefore = await db.select().from(events);
      invalidateRuntimeSocketAuthority(
        runtimeId,
        before.activeConnectionId,
        before.activeConnectionSeq,
        "test_late_signal",
      );
      await cleanup.reached;

      // Inject the buffered message into the real server listener after close
      // starts. The cleanup gate keeps disconnect writes out of the snapshot.
      const lateFrame = JSON.stringify(
        signalEnvelope({ type: "AuthComplete", adapterType: "codex" }),
      );
      expect(socket.emit("message", Buffer.from(lateFrame))).toBe(true);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(observed).toEqual(observedBefore);
      expect(completed).toBe(1);
      expect(await db.select().from(runtimes).where(eq(runtimes.id, runtimeId))).toEqual([before]);
      expect(await db.select().from(events)).toEqual(eventsBefore);
    } finally {
      cleanup.release();
      client?.terminate();
      await close();
      await idle();
      await destroyTestDatabase(pglite);
    }
  });

  it("handshake with valid API key marks runtime connected", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close, settle } = await startRuntimeWsTestServer();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: accountId,
      });

      const ws = await connectAndHandshake(port, runtimeId, apiKey);
      await settle();

      const row = must(
        (await db.select().from(runtimes).where(eq(runtimes.id, runtimeId)).limit(1))[0],
        "runtime row",
      );
      expect(row.status).toBe("connected");
      expect(row.availableAdapters).toEqual([{ id: "claude", name: "Claude", models: [] }]);

      ws.close();
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("handshake with invalid API key closes socket", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId } = await createTestRuntime(db, {
        accountId: accountId,
      });

      const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/runtime`);
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => {
          resolve();
        });
        ws.once("error", reject);
      });
      ws.send(handshakeMessage(runtimeId, "wrong-key", TEST_CONNECTION_ID));

      await new Promise<void>((resolve) => {
        ws.once("close", () => {
          resolve();
        });
      });

      const row = must(
        (await db.select().from(runtimes).where(eq(runtimes.id, runtimeId)).limit(1))[0],
        "runtime row",
      );
      expect(row.status).toBe("disconnected");
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("command send receives CommandAck", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close, settle } = await startRuntimeWsTestServer();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: accountId,
      });

      const ws = await connectAndHandshake(port, runtimeId, apiKey, {
        autoAck: true,
        capabilities: [],
      });
      await settle();
      const ack = await sendRuntimeCommand(
        runtimeId,
        sendInputCommand("1", "hello", undefined, {
          expectedExecutionGeneration: 0,
          expectedSpawnIncarnationId: "00000000-0000-4000-8000-000000000007",
        }),
        5000,
      );
      expect(ack.accepted).toBe(true);

      ws.close();
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps exact generation-zero fences", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const received: ControlPlaneToRuntimeMessage["command"][] = [];
      const ws = await connectAndHandshake(port, runtimeId, apiKey, {
        capabilities: [],
      });
      ws.on("message", (raw) => {
        const envelope = controlPlaneToRuntimeMessageSchema.safeParse(JSON.parse(wsRawToUtf8(raw)));
        if (!envelope.success) return;
        received.push(envelope.data.command);
        ws.send(
          JSON.stringify({
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: envelope.data.commandId,
            accepted: true,
          }),
        );
      });

      await sendRuntimeCommand(
        runtimeId,
        sendInputCommand("1", "hello", undefined, {
          expectedExecutionGeneration: 0,
          expectedSpawnIncarnationId: "00000000-0000-4000-8000-000000000007",
        }),
        5000,
      );
      await sendRuntimeCommand(
        runtimeId,
        stopAgentCommand("1", "terminal stop", 0, "00000000-0000-4000-8000-000000000007"),
        5000,
      );
      expect(received[0]).toMatchObject({ expectedExecutionGeneration: 0 });
      expect(received[1]).toMatchObject({
        type: "StopAgent",
        agentId: "1",
        expectedExecutionGeneration: 0,
      });
      expect(received[1]).toHaveProperty(
        "expectedSpawnIncarnationId",
        "00000000-0000-4000-8000-000000000007",
      );
      ws.close();
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("AgentStateChanged updates agent row and creates event", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close, settle } = await startRuntimeWsTestServer();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { workerAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });

      await db
        .update(agents)
        .set({ state: "working", turnIncarnationId: TEST_SPAWN_INCARNATION_ID })
        .where(eq(agents.id, workerAgentId));

      const ws = await connectAndHandshake(port, runtimeId, apiKey, {
        autoAck: true,
        capabilities: [],
      });
      await settle();
      ws.send(
        JSON.stringify(
          signalEnvelope(
            activeAgentsSignal(
              [{ agentId: String(workerAgentId), state: "working" }],
              ws.connectionId,
            ),
          ),
        ),
      );
      await settle();

      ws.send(
        JSON.stringify(
          signalEnvelope({
            type: "AgentStateChanged",
            streamEpoch: TEST_STREAM_EPOCH,
            stateSequence: 1,
            agentId: String(workerAgentId),
            state: { newState: "idle" },
          }),
        ),
      );
      await settle();

      const ag = must(
        (await db.select().from(agents).where(eq(agents.id, workerAgentId)).limit(1))[0],
        "agent",
      );
      expect(ag.state).toBe("idle");

      const evRows = await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, taskId), eq(events.eventType, "AgentLifecycleStateChanged")));
      expect(evRows.length).toBeGreaterThanOrEqual(1);

      ws.close();
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("stale-generation state and session signals cannot mutate a replacement", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close, settle } = await startRuntimeWsTestServer();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { workerAgentId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });
      await db
        .update(agents)
        .set({
          state: "working",
          executionGeneration: 2,
          sessionId: "replacement-session",
        })
        .where(eq(agents.id, workerAgentId));

      const ws = await connectAndHandshake(port, runtimeId, apiKey, {
        capabilities: [],
      });
      ws.send(
        JSON.stringify(
          signalEnvelope(
            activeAgentsSignal(
              [{ agentId: String(workerAgentId), state: "working", executionGeneration: 2 }],
              ws.connectionId,
            ),
          ),
        ),
      );
      await settle();
      for (const signal of [
        {
          type: "AgentStateChanged",
          streamEpoch: TEST_STREAM_EPOCH,
          stateSequence: 1,
          agentId: String(workerAgentId),
          executionGeneration: 1,
          state: { newState: "idle" },
        },
        {
          type: "SessionStarted",
          agentId: String(workerAgentId),
          executionGeneration: 1,
          sessionId: "stale-session",
        },
      ]) {
        ws.send(JSON.stringify(signalEnvelope(signal)));
      }
      await settle();

      const row = must(
        (await db.select().from(agents).where(eq(agents.id, workerAgentId)).limit(1))[0],
        "agent",
      );
      expect(row).toMatchObject({ state: "working", sessionId: "replacement-session" });
      ws.close();
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("AgentExited clears pid and sets state unknown", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close, settle } = await startRuntimeWsTestServer();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { workerAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });

      await db
        .update(agents)
        .set({
          pid: 4242,
          state: "working",
          executionGeneration: 0,
          turnIncarnationId: TEST_SPAWN_INCARNATION_ID,
        })
        .where(eq(agents.id, workerAgentId));

      const ws = await connectAndHandshake(port, runtimeId, apiKey, {
        autoAck: true,
        capabilities: [],
      });
      await settle();
      ws.send(
        JSON.stringify(
          signalEnvelope(
            activeAgentsSignal(
              [{ agentId: String(workerAgentId), state: "working", pid: 4242 }],
              ws.connectionId,
            ),
          ),
        ),
      );
      await settle();

      ws.send(
        JSON.stringify(
          signalEnvelope({
            type: "AgentExited",
            streamEpoch: TEST_STREAM_EPOCH,
            stateSequence: 1,
            agentId: String(workerAgentId),
            exitCode: 0,
            signal: null,
          }),
        ),
      );
      await settle();

      const ag = must(
        (await db.select().from(agents).where(eq(agents.id, workerAgentId)).limit(1))[0],
        "agent",
      );
      expect(ag.state).toBe("unknown");
      expect(ag.pid).toBeNull();

      const evRows = await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, taskId), eq(events.eventType, "AgentLifecycleExited")));
      expect(evRows.length).toBeGreaterThanOrEqual(1);

      ws.close();
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("AgentResponseDelta and AgentMessage with responseId create events", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close, settle } = await startRuntimeWsTestServer();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { workerAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });
      await db
        .update(agents)
        .set({
          executionGeneration: 0,
          turnIncarnationId: TEST_SPAWN_INCARNATION_ID,
          turnEpoch: 0,
        })
        .where(eq(agents.id, workerAgentId));

      const ws = await connectAndHandshake(port, runtimeId, apiKey, {
        capabilities: [],
      });
      await settle();

      ws.send(
        JSON.stringify(
          signalEnvelope({
            type: "AgentResponseDelta",
            agentId: String(workerAgentId),
            responseId: 0,
            delta: "he",
          }),
        ),
      );
      ws.send(
        JSON.stringify(
          signalEnvelope({
            type: "AgentMessage",
            agentId: String(workerAgentId),
            responseId: 0,
            text: "hello",
          }),
        ),
      );
      await settle();

      const deltaRows = await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, taskId), eq(events.eventType, "AgentResponseDelta")));
      expect(deltaRows.length).toBeGreaterThanOrEqual(1);
      expect(deltaRows[0]?.payload).toMatchObject({
        type: "AgentResponseDelta",
        responseId: 0,
        delta: "he",
      });

      const msgRows = await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, taskId), eq(events.eventType, "AgentMessage")));
      expect(msgRows.length).toBeGreaterThanOrEqual(1);
      expect(msgRows[0]?.payload).toMatchObject({
        type: "AgentMessage",
        responseId: 0,
        text: "hello",
      });

      ws.close();
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("SubagentMessage inserts event row tagged to parent agent", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close, settle } = await startRuntimeWsTestServer();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { workerAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });
      await db
        .update(agents)
        .set({
          executionGeneration: 0,
          turnIncarnationId: TEST_SPAWN_INCARNATION_ID,
          turnEpoch: 0,
        })
        .where(eq(agents.id, workerAgentId));

      const ws = await connectAndHandshake(port, runtimeId, apiKey, {
        capabilities: [],
      });
      await settle();

      ws.send(
        JSON.stringify(
          signalEnvelope({
            type: "SubagentMessage",
            agentId: String(workerAgentId),
            subagentId: "a41e751348e763eff",
            agentType: "Explore",
            description: "Audit spec folder",
            usage: {
              inputTokens: 1500,
              outputTokens: 420,
              cacheReadInputTokens: 80_000,
              cacheCreationInputTokens: 16_000,
            },
          }),
        ),
      );
      await settle();

      const subRows = await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, taskId), eq(events.eventType, "SubagentMessage")));
      expect(subRows.length).toBe(1);
      expect(subRows[0]?.agentId).toBe(workerAgentId);
      expect(subRows[0]?.payload).toMatchObject({
        type: "SubagentMessage",
        subagentId: "a41e751348e763eff",
        agentType: "Explore",
        description: "Audit spec folder",
        usage: {
          inputTokens: 1500,
          outputTokens: 420,
          cacheReadInputTokens: 80_000,
          cacheCreationInputTokens: 16_000,
        },
      });

      ws.close();
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("disconnect marks agents unknown and runtime disconnected", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close, settle } = await startRuntimeWsTestServer();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { workerAgentId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });

      const ws = await connectAndHandshake(port, runtimeId, apiKey);
      await settle();

      ws.close();
      const rt = await waitFor(
        async () => {
          const row = (
            await db.select().from(runtimes).where(eq(runtimes.id, runtimeId)).limit(1)
          )[0];
          return row?.status === "disconnected" ? row : null;
        },
        { message: "runtime status should become 'disconnected' after ws.close()" },
      );
      expect(rt.status).toBe("disconnected");

      const ag = must(
        (await db.select().from(agents).where(eq(agents.id, workerAgentId)).limit(1))[0],
        "agent",
      );
      expect(ag.state).toBe("unknown");
      expect(ag.pid).toBeNull();
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("ActiveAgents skips agents already in terminal states (no redundant event)", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close, settle } = await startRuntimeWsTestServer();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { workerAgentId, coordinatorAgentId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });
      // Simulate the post-restart state where every agent the runtime ever
      // served has already exited / errored. These rows still carry
      // `runtimeId` so the reconciliation query picks them up.
      await db
        .update(agents)
        .set({
          state: "unknown",
          pid: null,
        })
        .where(eq(agents.id, coordinatorAgentId));
      await db
        .update(agents)
        .set({ state: "errored", pid: null })
        .where(eq(agents.id, workerAgentId));

      const ws = await connectAndHandshake(port, runtimeId, apiKey);
      await settle();

      ws.send(JSON.stringify(signalEnvelope(activeAgentsSignal([], ws.connectionId))));
      await settle();

      // Both agents were already terminal — no `ActiveAgents` event should
      // have been written. (Previously, every lifetime-ever-served agent on
      // this runtime would re-stamp `unknown` and emit one event per task.)
      const evs = await db.select().from(events).where(eq(events.eventType, "ActiveAgents"));
      expect(evs).toHaveLength(0);

      // States remain unchanged.
      const coord = must(
        (await db.select().from(agents).where(eq(agents.id, coordinatorAgentId)).limit(1))[0],
        "coord",
      );
      expect(coord.state).toBe("unknown");
      const worker = must(
        (await db.select().from(agents).where(eq(agents.id, workerAgentId)).limit(1))[0],
        "worker",
      );
      expect(worker.state).toBe("errored");

      ws.close();
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("ActiveAgents tears down a live stale generation without reconciling its replacement", async () => {
    const { db, pglite } = await createTestDatabase();
    const reconciled = Promise.withResolvers<undefined>();
    const { port, close } = await startRuntimeWsTestServer({
      afterSignal: (signal) => {
        if (signal.type === "ActiveAgents") reconciled.resolve(undefined);
      },
    });
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { workerAgentId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });
      await db
        .update(agents)
        .set({
          executionGeneration: 2,
          state: "unknown",
          pid: 222,
          worktreePath: "/replacement",
          sessionId: "replacement-session",
        })
        .where(eq(agents.id, workerAgentId));

      const commands: ControlPlaneToRuntimeMessage["command"][] = [];
      const staleIncarnation = crypto.randomUUID();
      const ws = await connectAndHandshake(port, runtimeId, apiKey, {
        autoAck: true,
        capabilities: [],
      });
      ws.on("message", (raw) => {
        const parsed = controlPlaneToRuntimeMessageSchema.safeParse(JSON.parse(wsRawToUtf8(raw)));
        if (parsed.success) commands.push(parsed.data.command);
      });
      ws.send(
        JSON.stringify(
          signalEnvelope(
            activeAgentsSignal(
              [
                {
                  agentId: String(workerAgentId),
                  executionGeneration: 1,
                  spawnIncarnationId: staleIncarnation,
                  state: "idle",
                  pid: 111,
                  worktreePath: "/stale-generation",
                },
              ],
              ws.connectionId,
            ),
          ),
        ),
      );
      await reconciled.promise;

      expect(commands).toEqual([
        expect.objectContaining({
          type: "StopAgent",
          agentId: String(workerAgentId),
          expectedExecutionGeneration: 1,
          expectedSpawnIncarnationId: staleIncarnation,
        }),
      ]);
      expect(await removalPending(db, runtimeId, workerAgentId)).toBeUndefined();
      const row = must(
        (await db.select().from(agents).where(eq(agents.id, workerAgentId)).limit(1))[0],
        "replacement agent",
      );
      expect(row).toMatchObject({
        executionGeneration: 2,
        state: "unknown",
        pid: 222,
        worktreePath: "/replacement",
        sessionId: "replacement-session",
      });
      ws.close();
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("ActiveAgents same-generation reconciliation loses safely to a concurrent reset", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close, settle } = await startRuntimeWsTestServer();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { workerAgentId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });
      await db
        .update(agents)
        .set({
          executionGeneration: 1,
          state: "unknown",
          pid: null,
          worktreePath: "/generation-one",
        })
        .where(eq(agents.id, workerAgentId));

      const commands: string[] = [];
      const ws = await connectAndHandshake(port, runtimeId, apiKey, {
        autoAck: true,
        capabilities: [],
      });
      ws.on("message", (raw) => {
        const parsed = controlPlaneToRuntimeMessageSchema.safeParse(JSON.parse(wsRawToUtf8(raw)));
        if (parsed.success) commands.push(parsed.data.command.type);
      });

      await db.transaction(async (tx) => {
        await tx
          .select({ id: agents.id })
          .from(agents)
          .where(eq(agents.id, workerAgentId))
          .for("update");
        ws.send(
          JSON.stringify(
            signalEnvelope(
              activeAgentsSignal(
                [
                  {
                    agentId: String(workerAgentId),
                    executionGeneration: 1,
                    state: "idle",
                    pid: 111,
                    worktreePath: "/generation-one",
                  },
                ],
                ws.connectionId,
              ),
            ),
          ),
        );
        await socketCheckpoint(ws);
        await tx
          .update(agents)
          .set({
            executionGeneration: 2,
            state: "working",
            pid: 222,
            worktreePath: "/generation-two",
            sessionId: "replacement",
          })
          .where(eq(agents.id, workerAgentId));
      });
      await settle();

      const [row] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
      expect(row).toMatchObject({
        executionGeneration: 2,
        state: "working",
        pid: 222,
        worktreePath: "/generation-two",
        sessionId: "replacement",
      });
      expect(commands).not.toContain("SendInput");
      expect(commands).not.toContain("SpawnAgent");
      ws.close();
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("drops delayed old-generation buffered mutations and runtime actions", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close, settle } = await startRuntimeWsTestServer();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { workerAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });
      const replacementUsage = {
        main: {
          inputTokens: 90,
          outputTokens: 9,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
        },
      };
      await db
        .update(agents)
        .set({
          executionGeneration: 2,
          state: "working",
          pid: 222,
          tokenUsage: replacementUsage,
          devServerUrl: "http://127.0.0.1:4000",
          playwrightSessions: [{ name: "replacement", browser: "chromium", startedAt: 2 }],
          branchStatus: { ahead: 2, behind: 0, base: "main" },
        })
        .where(eq(agents.id, workerAgentId));
      await updateTaskPolicy(db, taskId, { requirePlanApproval: true });

      const commands: string[] = [];
      const ws = await connectAndHandshake(port, runtimeId, apiKey, { autoAck: true });
      ws.on("message", (raw) => {
        const parsed = controlPlaneToRuntimeMessageSchema.safeParse(JSON.parse(wsRawToUtf8(raw)));
        if (parsed.success) commands.push(parsed.data.command.type);
      });
      const agentId = String(workerAgentId);
      const executionGeneration = 1;
      const usage = {
        inputTokens: 1,
        outputTokens: 1,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
      };
      const staleSignals = [
        { type: "TokenUsage", agentId, executionGeneration, usage },
        {
          type: "SubagentMessage",
          agentId,
          executionGeneration,
          subagentId: "old-subagent",
          agentType: "review",
          description: "old",
          tokenUsage: usage,
        },
        {
          type: "WorktreeChanged",
          agentId,
          executionGeneration,
          dirty: true,
          changedFiles: [],
          uncommittedOnly: true,
        },
        {
          type: "DevServerStopped",
          agentId,
          executionGeneration,
          devServerId: "old-dev-server",
        },
        {
          type: "PlaywrightSessionsChanged",
          agentId,
          executionGeneration,
          sessions: [],
        },
        {
          type: "BranchStatus",
          agentId,
          executionGeneration,
          branch: "old",
          baseBranch: "main",
          ahead: 0,
          behind: 9,
        },
      ];
      for (const signal of staleSignals) {
        ws.send(JSON.stringify(signalEnvelope(signal)));
      }
      await settle();

      const row = must(
        (await db.select().from(agents).where(eq(agents.id, workerAgentId)).limit(1))[0],
        "replacement agent",
      );
      expect(row.tokenUsage).toEqual(replacementUsage);
      expect(row.devServerUrl).toBe("http://127.0.0.1:4000");
      expect(row.playwrightSessions).toEqual([
        { name: "replacement", browser: "chromium", startedAt: 2 },
      ]);
      expect(row.branchStatus).toEqual({ ahead: 2, behind: 0, base: "main" });
      expect(commands).not.toContain("SendInput");
      expect(commands).not.toContain("InterruptAgent");
      const staleEvents = (await db.select().from(events).where(eq(events.taskId, taskId))).filter(
        (event) =>
          ["TokenUsage", "SubagentMessage", "WorktreeChanged", "DevServerStopped"].includes(
            event.eventType,
          ),
      );
      expect(staleEvents).toHaveLength(1);
      expect(staleEvents[0]).toMatchObject({
        eventType: "WorktreeChanged",
        payload: { streamObsoleteReason: "execution_generation_mismatch" },
      });
      ws.close();
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("generation-CAS blocks a WorktreeChanged effect after reset wins post-precheck", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close, settle } = await startRuntimeWsTestServer();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { workerAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });
      await db
        .update(agents)
        .set({
          executionGeneration: 1,
          state: "working",
          systemInputCount: 0,
        })
        .where(eq(agents.id, workerAgentId));
      await updateTaskPolicy(db, taskId, {
        requirePlanApproval: true,
      });

      const commands: string[] = [];
      const ws = await connectAndHandshake(port, runtimeId, apiKey, {
        autoAck: true,
        capabilities: [],
      });
      ws.on("message", (raw) => {
        const parsed = controlPlaneToRuntimeMessageSchema.safeParse(JSON.parse(wsRawToUtf8(raw)));
        if (parsed.success) commands.push(parsed.data.command.type);
      });

      await db.transaction(async (tx) => {
        await tx
          .select({ id: agents.id })
          .from(agents)
          .where(eq(agents.id, workerAgentId))
          .for("update");
        ws.send(
          JSON.stringify(
            signalEnvelope({
              type: "WorktreeChanged",
              agentId: String(workerAgentId),
              executionGeneration: 1,
              dirty: true,
              changedFiles: [],
              uncommittedOnly: true,
            }),
          ),
        );
        // The frame has arrived while the fixture transaction holds the database.
        await socketCheckpoint(ws);
        await tx
          .update(agents)
          .set({
            executionGeneration: 2,
            state: "working",
            pid: 222,
          })
          .where(eq(agents.id, workerAgentId));
      });
      await settle();

      const [row] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
      expect(row).toMatchObject({
        executionGeneration: 2,
        state: "working",
        pid: 222,
        systemInputCount: 0,
      });
      expect(commands).not.toContain("SendInput");
      expect(commands).not.toContain("InterruptAgent");
      const oldEvents = await db
        .select()
        .from(events)
        .where(and(eq(events.agentId, workerAgentId), eq(events.eventType, "WorktreeChanged")));
      expect(oldEvents).toHaveLength(1);
      expect(oldEvents[0]?.payload).toMatchObject({
        streamObsoleteReason: "execution_generation_mismatch",
      });
      ws.close();
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("ActiveAgents reconciles missing agents as unknown", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close, settle } = await startRuntimeWsTestServer();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { workerAgentId, coordinatorAgentId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });
      await db
        .update(agents)
        .set({ turnIncarnationId: TEST_SPAWN_INCARNATION_ID })
        .where(eq(agents.id, workerAgentId));

      const ws = await connectAndHandshake(port, runtimeId, apiKey, {
        capabilities: [],
      });
      await settle();

      ws.send(
        JSON.stringify(
          signalEnvelope(
            activeAgentsSignal(
              [
                {
                  agentId: String(workerAgentId),
                  state: "working",
                  pid: 42,
                  worktreePath: "/w2",
                },
              ],
              ws.connectionId,
            ),
          ),
        ),
      );
      await settle();

      const coord = must(
        (await db.select().from(agents).where(eq(agents.id, coordinatorAgentId)).limit(1))[0],
        "coord",
      );
      expect(coord.state).toBe("unknown");

      const worker = must(
        (await db.select().from(agents).where(eq(agents.id, workerAgentId)).limit(1))[0],
        "worker",
      );
      expect(worker.state).toBe(mapWireStateToDbAgentState("working"));
      expect(worker.pid).toBe(42);

      ws.close();
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("releases a permanently refused signal and continues receipt processing", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close, settle } = await startRuntimeWsTestServer();
    try {
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: crypto.randomUUID(),
      });
      const { workerAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });
      await db
        .update(agents)
        .set({
          executionGeneration: 0,
          turnIncarnationId: TEST_SPAWN_INCARNATION_ID,
          turnEpoch: 0,
        })
        .where(eq(agents.id, workerAgentId));
      const ws = await connectAndHandshake(port, runtimeId, apiKey, {
        capabilities: [],
      });
      await settle();
      const frames: { kind?: string; signalId?: string; code?: string; reason?: string }[] = [];
      ws.on("message", (raw) => {
        try {
          frames.push(JSON.parse(wsRawToUtf8(raw)) as (typeof frames)[number]);
        } catch {
          // Non-JSON frames are not under test.
        }
      });
      let closed = false;
      ws.once("close", () => {
        closed = true;
      });
      const subagent = (description: string, signalId: string) =>
        JSON.stringify(
          signalEnvelope(
            {
              type: "SubagentMessage",
              agentId: String(workerAgentId),
              subagentId: "reject-flow",
              agentType: "Explore",
              description,
            },
            signalId,
          ),
        );
      const acked = (signalId: string) =>
        frames.some((f) => f.kind === "signalAck" && f.signalId === signalId);
      const reusedId = crypto.randomUUID();
      ws.send(subagent("original", reusedId));
      await waitFor(() => acked(reusedId), { message: "original signal was never acked" });

      const poison = subagent("changed under the same signalId", reusedId);
      ws.send(poison);
      await waitFor(() => frames.some((f) => f.kind === "signalReject"), {
        message: "permanent refusal was never released with signalReject",
      });
      const [rejection] = await db
        .select()
        .from(runtimeSignalRejections)
        .where(eq(runtimeSignalRejections.signalId, reusedId));
      expect(rejection).toMatchObject({
        runtimeId,
        signalType: "SubagentMessage",
        code: "receipt_identity_conflict",
        agentId: String(workerAgentId),
        envelope: poison,
        rejectionCount: 1,
      });
      expect(frames.find((f) => f.kind === "signalReject")).toMatchObject({
        signalId: reusedId,
        code: "receipt_identity_conflict",
        reason: rejection?.detail,
      });

      const nextId = crypto.randomUUID();
      ws.send(subagent("behind the poison", nextId));
      await waitFor(() => acked(nextId), {
        message: "frame behind the refused one was never acked",
      });
      expect(closed).toBe(false);
      const transcript = await db
        .select({ payload: events.payload })
        .from(events)
        .where(and(eq(events.taskId, taskId), eq(events.eventType, "SubagentMessage")));
      expect(
        transcript.map(({ payload }) => (payload as { description?: string }).description),
      ).toEqual(["original", "behind the poison"]);
      ws.close();
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["single", "coalesced", "unrecorded"] as const)(
    "isolates a task-local ordered signal failure: %s",
    async (mode) => {
      const { db, pglite } = await createTestDatabase();
      const gate = makeGate();
      let holdId: string | undefined;
      let absorbed: readonly { signalId: string }[] = [];
      let failRecordId: string | undefined;
      const originalReject = runtimeWebSocketDeps.rejectSignal;
      if (!originalReject) throw new Error("missing rejection dependency");
      const spy = vi.spyOn(runtimeWebSocketDeps, "rejectSignal").mockImplementation((input) => {
        if (input.signalId === failRecordId)
          return Promise.reject(new Error("fixture rejection ledger failure"));
        return originalReject(input);
      });
      const { port, close, settle } = await startRuntimeWsTestServer({
        observeSignal: async (signal, ctx) => {
          if (ctx.signalId === holdId) {
            gate.arrive();
            await gate.released;
          }
          if (signal.type === "AgentStateChanged" && ctx.supersededSignals?.length)
            absorbed = ctx.supersededSignals;
        },
      });
      try {
        const a = await scaffoldTask(db, {
          withWorker: false,
          taskStatus: "running",
          coordinatorState: "unknown",
        });
        const b = await scaffoldTask(db, {
          accountId: a.accountId,
          userId: a.userId,
          withWorker: false,
          taskStatus: "running",
          coordinatorState: "unknown",
        });
        const { runtimeId, apiKey } = await createTestRuntime(db, { accountId: a.accountId });
        for (const f of [a, b]) {
          await db
            .update(agents)
            .set({
              runtimeId,
              executionGeneration: 0,
              turnIncarnationId: TEST_SPAWN_INCARNATION_ID,
              turnEpoch: 0,
            })
            .where(eq(agents.id, f.coordinator.id));
          await seedAgentLifecycleProjection(db, f.coordinator.id);
        }
        const ws = await connectAndHandshake(port, runtimeId, apiKey, { autoAck: true });
        await settle();
        // Idle baseline: a working report then applies a transition through the
        // corrupted projection; restating a working agent is skipped as redundant.
        ws.send(
          JSON.stringify(
            signalEnvelope(
              activeAgentsSignal(
                // Idle, so the working reports below are real transitions: a repeated
                // working report skips the lifecycle append this test makes fail.
                [a, b].map((f) => ({
                  agentId: String(f.coordinator.id),
                  state: "idle" as const,
                  pid: 42,
                  turnEpoch: 0,
                  worktreePath: "/w",
                })),
                ws.connectionId,
                { streamEpoch: TEST_STREAM_EPOCH, stateSequenceHighWater: 0 },
              ),
            ),
          ),
        );
        await settle();
        // Corrupt just A's agent projection cursor after the initial barrier. Its task chain stays valid.
        await db
          .update(agents)
          .set({ lastLifecycleEventId: null })
          .where(eq(agents.id, a.coordinator.id));
        const frames: { kind?: string; signalId?: string; code?: string }[] = [];
        ws.on("message", (raw) => {
          try {
            frames.push(JSON.parse(wsRawToUtf8(raw)) as (typeof frames)[number]);
          } catch {
            /* non-json frame */
          }
        });
        let closed = false;
        ws.once("close", () => {
          closed = true;
        });
        const stateFrame = (agentId: number, seq: number, id: string) =>
          JSON.stringify(
            signalEnvelope(
              {
                type: "AgentStateChanged",
                agentId: String(agentId),
                streamEpoch: TEST_STREAM_EPOCH,
                stateSequence: seq,
                executionGeneration: 0,
                spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
                turnEpoch: 0,
                state: { newState: "working" },
              },
              id,
            ),
          );
        const first = crypto.randomUUID(),
          last = crypto.randomUUID();
        if (mode !== "single") {
          holdId = crypto.randomUUID();
          ws.send(
            JSON.stringify(
              signalEnvelope(
                {
                  type: "SubagentMessage",
                  agentId: String(a.coordinator.id),
                  subagentId: "hold",
                  agentType: "Explore",
                  description: "hold the task lane",
                },
                holdId,
              ),
            ),
          );
          await gate.reached;
          if (mode === "unrecorded") failRecordId = first;
          ws.send(stateFrame(a.coordinator.id, 1, first));
          ws.send(stateFrame(a.coordinator.id, 2, last));
          await socketCheckpoint(ws);
          gate.release();
        } else {
          ws.send(stateFrame(a.coordinator.id, 1, last));
        }
        if (mode === "unrecorded") {
          await waitFor(() => closed, {
            message: "unrecorded absorbed frame must close the socket",
          });
          await settle();
          expect(absorbed.map((frame) => frame.signalId)).toEqual([first]);
          const [cursor] = await db
            .select()
            .from(runtimeStateStreamCursors)
            .where(eq(runtimeStateStreamCursors.runtimeId, runtimeId));
          expect(cursor?.sequence).toBe(0);
          expect(frames.filter((f) => f.kind === "signalReject")).toHaveLength(0);
          expect(
            await db
              .select()
              .from(runtimeSignalRejections)
              .where(eq(runtimeSignalRejections.signalId, first)),
          ).toHaveLength(0);
          expect(
            await db
              .select()
              .from(runtimeSignalRejections)
              .where(eq(runtimeSignalRejections.signalId, last)),
          ).toHaveLength(1);
          return;
        }
        await waitFor(() => frames.some((f) => f.kind === "signalReject" && f.signalId === last), {
          message: "ordered refusal never released",
        });
        await settle();
        const expected = mode === "coalesced" ? [first, last] : [last];
        if (mode === "coalesced") expect(absorbed.map((frame) => frame.signalId)).toEqual([first]);
        expect(
          frames.filter((f) => f.kind === "signalReject").map((f) => [f.signalId, f.code]),
        ).toEqual(expected.map((id) => [id, "task_local_processing_failed"]));
        const evidence = await db
          .select()
          .from(runtimeSignalRejections)
          .where(eq(runtimeSignalRejections.runtimeId, runtimeId));
        expect(evidence.map((row) => row.signalId).sort()).toEqual([...expected].sort());
        const effects = await db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, a.taskId),
              eq(taskEffects.effectKind, "runtime_processing_failure"),
            ),
          );
        expect(effects.length).toBeGreaterThan(0);
        const [stateA] = await db.select().from(taskStates).where(eq(taskStates.taskId, a.taskId));
        expect(stateA).toMatchObject({
          phase: "closed",
          outcome: "error",
          closureCause: "runtime",
        });
        const healthy = crypto.randomUUID();
        ws.send(stateFrame(b.coordinator.id, 3, healthy));
        await waitFor(() => frames.some((f) => f.kind === "signalAck" && f.signalId === healthy), {
          message: "healthy task was not ACKed",
        });
        expect(closed).toBe(false);
        const [stateB] = await db.select().from(taskStates).where(eq(taskStates.taskId, b.taskId));
        expect(stateB?.phase).toBe("execute");
        ws.close();
      } finally {
        gate.release();
        spy.mockRestore();
        await close();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("records and releases a known durable signal that fails validation, never a PTY or unknown frame", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close, settle } = await startRuntimeWsTestServer();
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: crypto.randomUUID(),
      });
      const { workerAgentId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });
      const ws = await connectAndHandshake(port, runtimeId, apiKey, {
        capabilities: [],
      });
      await settle();
      const frames: { kind?: string; signalId?: string; code?: string }[] = [];
      ws.on("message", (raw) => {
        try {
          frames.push(JSON.parse(wsRawToUtf8(raw)) as (typeof frames)[number]);
        } catch {
          // Non-JSON frames are not under test.
        }
      });
      // The two production frames: an empty artifact and a zero-minute usage window.
      const artifactId = crypto.randomUUID();
      const artifact = JSON.stringify({
        ...signalEnvelope(
          {
            type: "AgentArtifact",
            presentId: crypto.randomUUID(),
            agentId: String(workerAgentId),
            filename: "empty.diff",
            title: "empty.diff",
            contents: "",
            mimeType: "text/x-diff",
          },
          artifactId,
        ),
        ordinal: 7,
      });
      const usageId = crypto.randomUUID();
      const usage = JSON.stringify(
        signalEnvelope(
          {
            type: "CodexUsageReport",
            primary: { utilizationPct: 3, windowDurationMins: 0 },
            capturedAt: new Date().toISOString(),
          },
          usageId,
        ),
      );
      const ptyId = crypto.randomUUID();
      const unknownId = crypto.randomUUID();
      ws.send(
        JSON.stringify(
          signalEnvelope({ type: "FutureSignal", agentId: String(workerAgentId) }, unknownId),
        ),
      );
      ws.send(artifact);
      ws.send(usage);
      ws.send(
        JSON.stringify(
          signalEnvelope(
            { type: "PtyOutput", agentId: String(workerAgentId), data: "x".repeat(16_001) },
            ptyId,
          ),
        ),
      );
      await waitFor(() => frames.filter((f) => f.kind === "signalReject").length === 2, {
        message: "invalid durable frames were never released",
      });
      await settle();
      expect(
        frames.filter((f) => f.kind === "signalReject").map((f) => [f.signalId, f.code]),
      ).toEqual([
        [artifactId, "invalid_signal"],
        [usageId, "invalid_signal"],
      ]);
      const rows = await db
        .select()
        .from(runtimeSignalRejections)
        .orderBy(runtimeSignalRejections.signalType);
      expect(rows).toMatchObject([
        {
          runtimeId,
          signalId: artifactId,
          signalType: "AgentArtifact",
          code: "invalid_signal",
          agentId: String(workerAgentId),
          outboxOrdinal: 7,
          payloadHash: null,
          envelope: artifact,
        },
        {
          signalId: usageId,
          signalType: "CodexUsageReport",
          code: "invalid_signal",
          agentId: null,
          detail: "invalid CodexUsageReport signal: signal.primary.windowDurationMins:too_small",
          envelope: usage,
        },
      ]);
      expect(rows.map((row) => row.signalId)).toEqual([artifactId, usageId]);
      expect(frames.some((f) => f.signalId === ptyId || f.signalId === unknownId)).toBe(false);
      const messages = logged.mock.calls.map((call) => String(call[0]));
      expect(messages).toContain(
        `[runtime-ws] Invalid inbound runtime message AgentArtifact from runtime ${runtimeId}: signal.contents:too_small`,
      );
      expect(messages.some((message) => message.includes("x".repeat(64)))).toBe(false);
      expect(ws.readyState).toBe(WebSocket.OPEN);
      ws.close();
    } finally {
      logged.mockRestore();
      await close();
      await destroyTestDatabase(pglite);
    }
  });
});

/**
 * Frame-level triage in `wireRuntimeClient`. A protocol-version mismatch is
 * fatal (the peer speaks a different dialect, so nothing it sends can be
 * trusted); any other unparseable frame is dropped silently. That asymmetry is
 * deliberate — an oversized `PtyOutput` must not tear down an otherwise healthy
 * runtime connection — so it is pinned here.
 */
describe("runtime WebSocket frame triage", () => {
  interface Harness {
    port: number;
    seen: { signal: RuntimeSignal; signalId: string }[];
    close: () => Promise<void>;
    settle: () => Promise<void>;
  }

  async function startObservedServer(): Promise<Harness> {
    const seen: { signal: RuntimeSignal; signalId: string }[] = [];
    const { port, close, settle } = await startRuntimeWsTestServer({
      observeSignal: (signal: RuntimeSignal, ctx: RuntimeSignalContext) => {
        seen.push({ signal, signalId: ctx.signalId });
      },
    });
    return { port, seen, close, settle };
  }

  it("closes the socket on a version-mismatched envelope without reaching onSignal", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, seen, close } = await startObservedServer();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: accountId,
      });

      const ws = await connectAndHandshake(port, runtimeId, apiKey);
      await waitFor(() => seen.length >= 1, { message: "handshake never reached onSignal" });
      const afterHandshake = seen.length;

      const closed = new Promise<void>((resolve) => {
        ws.once("close", () => {
          resolve();
        });
      });
      ws.send(
        JSON.stringify({
          v: RUNTIME_PROTOCOL_VERSION + 1,
          kind: "signal",
          signalId: TEST_SIGNAL_ID,
          signal: { type: "PtyOutput", agentId: "1", data: "x" },
        }),
      );

      await closed;
      expect(seen).toHaveLength(afterHandshake);
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("closes the socket on an older-version envelope (v4) even if the payload is otherwise valid", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, seen, close } = await startObservedServer();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: accountId,
      });

      const ws = await connectAndHandshake(port, runtimeId, apiKey);
      await waitFor(() => seen.length >= 1, { message: "handshake never reached onSignal" });
      const afterHandshake = seen.length;

      const closed = new Promise<void>((resolve) => {
        ws.once("close", () => {
          resolve();
        });
      });
      ws.send(
        JSON.stringify({
          v: 4,
          kind: "signal",
          signalId: TEST_SIGNAL_ID,
          signal: { type: "PtyOutput", agentId: "1", data: "x" },
        }),
      );

      await closed;
      expect(seen).toHaveLength(afterHandshake);
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("ignores a non-version-mismatch bad frame without closing the socket", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, seen, close, settle } = await startObservedServer();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { workerAgentId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });

      const ws = await connectAndHandshake(port, runtimeId, apiKey);
      await waitFor(() => seen.length >= 1, { message: "handshake never reached onSignal" });
      const afterHandshake = seen.length;

      let closedEarly = false;
      ws.once("close", () => {
        closedEarly = true;
      });

      // 1. Not JSON at all.
      ws.send("this is not json {{{");
      // 2. Valid JSON, right version, but the signal fails schema validation —
      //    an oversized PtyOutput is the case this asymmetry exists for.
      ws.send(
        JSON.stringify(
          signalEnvelope({
            type: "PtyOutput",
            agentId: String(workerAgentId),
            data: "x".repeat(16_001),
          }),
        ),
      );
      // 3. Valid JSON with no `v` field at all.
      ws.send(JSON.stringify({ hello: "world" }));

      await settle();
      expect(closedEarly).toBe(false);
      expect(ws.readyState).toBe(WebSocket.OPEN);
      expect(seen).toHaveLength(afterHandshake);

      // The connection is still usable: a well-formed signal still lands.
      ws.send(
        JSON.stringify(
          signalEnvelope({ type: "PtyOutput", agentId: String(workerAgentId), data: "ok" }),
        ),
      );
      await waitFor(() => seen.length > afterHandshake, {
        message: "socket should still deliver signals after a dropped frame",
      });
      expect(ws.readyState).toBe(WebSocket.OPEN);

      ws.close();
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("closes on an ActiveAgents session mismatch before reconciliation", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, seen, close, settle } = await startObservedServer();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { workerAgentId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });
      await db
        .update(agents)
        .set({ state: "unknown", pid: null })
        .where(eq(agents.runtimeId, runtimeId));

      const ws = await connectAndHandshake(port, runtimeId, apiKey);
      await waitFor(() => seen.length >= 1, { message: "handshake never reached onSignal" });
      const afterHandshake = seen.length;
      const closed = new Promise<void>((resolve) => {
        ws.once("close", () => {
          resolve();
        });
      });
      const mismatchedConnectionId =
        ws.connectionId === TEST_CONNECTION_ID ? TEST_SIGNAL_ID : TEST_CONNECTION_ID;

      ws.send(
        JSON.stringify(
          signalEnvelope(
            activeAgentsSignal(
              [
                {
                  agentId: String(workerAgentId),
                  state: "working",
                  pid: 42,
                  worktreePath: "/must-not-reconcile",
                },
              ],
              mismatchedConnectionId,
            ),
          ),
        ),
      );

      await closed;
      await settle();
      expect(seen).toHaveLength(afterHandshake);
      const [worker] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
      expect(worker).toMatchObject({ state: "unknown", pid: null });
      const reconciliations = await db
        .select()
        .from(events)
        .where(eq(events.eventType, "ActiveAgents"));
      expect(reconciliations).toHaveLength(0);
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("drops a wrong non-empty ActiveAgents digest without closing the socket", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, seen, close, settle } = await startObservedServer();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { workerAgentId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });
      await db
        .update(agents)
        .set({ state: "unknown", pid: null })
        .where(eq(agents.id, workerAgentId));

      const ws = await connectAndHandshake(port, runtimeId, apiKey);
      await waitFor(() => seen.length >= 1, { message: "handshake never reached onSignal" });
      const afterHandshake = seen.length;
      ws.send(
        JSON.stringify(
          signalEnvelope({
            type: "ActiveAgents",
            connectionId: ws.connectionId,
            snapshotDigest: TEST_SNAPSHOT_DIGEST,
            agents: [
              {
                agentId: String(workerAgentId),
                state: "working",
                pid: 42,
                worktreePath: "/must-not-reconcile",
              },
            ],
          }),
        ),
      );

      await settle();
      expect(seen).toHaveLength(afterHandshake);
      expect(ws.readyState).toBe(WebSocket.OPEN);
      const [worker] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
      expect(worker).toMatchObject({ state: "unknown", pid: null });

      ws.send(
        JSON.stringify(
          signalEnvelope({
            type: "PtyOutput",
            agentId: String(workerAgentId),
            data: "still usable",
          }),
        ),
      );
      await waitFor(() => seen.length > afterHandshake, {
        message: "socket should still deliver signals after a digest mismatch",
      });
      expect(seen.at(-1)?.signal.type).toBe("PtyOutput");
      expect(ws.readyState).toBe(WebSocket.OPEN);
      ws.close();
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("drops the JSON-stringified empty-array digest without closing the socket", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, seen, close, settle } = await startObservedServer();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { workerAgentId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });
      const before = must(
        (await db.select().from(agents).where(eq(agents.id, workerAgentId)))[0],
        "worker",
      );

      const ws = await connectAndHandshake(port, runtimeId, apiKey);
      await waitFor(() => seen.length >= 1, { message: "handshake never reached onSignal" });
      const afterHandshake = seen.length;
      const jsonArrayDigest = createHash("sha256").update(JSON.stringify([])).digest("hex");
      ws.send(
        JSON.stringify(
          signalEnvelope({
            type: "ActiveAgents",
            connectionId: ws.connectionId,
            snapshotDigest: jsonArrayDigest,
            agents: [],
          }),
        ),
      );

      await settle();
      expect(seen).toHaveLength(afterHandshake);
      expect(ws.readyState).toBe(WebSocket.OPEN);
      const [worker] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
      expect(worker).toMatchObject({
        state: before.state,
        pid: before.pid,
        worktreePath: before.worktreePath,
      });
      const reconciliations = await db
        .select()
        .from(events)
        .where(eq(events.eventType, "ActiveAgents"));
      expect(reconciliations).toHaveLength(0);
      ws.close();
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("admits a matching non-empty ActiveAgents snapshot and reconciles it", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, seen, close } = await startObservedServer();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { workerAgentId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });
      await db
        .update(agents)
        .set({
          state: "unknown",
          pid: null,
          turnIncarnationId: TEST_SPAWN_INCARNATION_ID,
        })
        .where(eq(agents.id, workerAgentId));

      const ws = await connectAndHandshake(port, runtimeId, apiKey, {
        capabilities: [],
      });
      await waitFor(() => seen.length >= 1, { message: "handshake never reached onSignal" });
      const afterHandshake = seen.length;
      ws.send(
        JSON.stringify(
          signalEnvelope(
            activeAgentsSignal(
              [
                {
                  agentId: String(workerAgentId),
                  state: "working",
                  pid: 42,
                  worktreePath: "/canonical-snapshot",
                },
              ],
              ws.connectionId,
            ),
          ),
        ),
      );

      await waitFor(
        async () => {
          const [worker] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
          return worker?.state === "working" ? worker : null;
        },
        { message: "canonical ActiveAgents snapshot was not reconciled" },
      );
      expect(seen).toHaveLength(afterHandshake + 1);
      expect(seen.at(-1)?.signal.type).toBe("ActiveAgents");
      const [worker] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
      expect(worker).toMatchObject({
        state: "working",
        pid: 42,
        worktreePath: "/canonical-snapshot",
      });
      ws.close();
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });
});

describe("serialized runtime command size", () => {
  const commandId = "01ARZ3NDEKTSV4RRFFQ69G5FAV";

  function sizedSpawnCommand(targetBytes: number) {
    const fixedFiles = [0, 1, 2].map((index) => ({
      path: `demo/files/${String(index)}.txt`,
      content: '"'.repeat(1024 * 1024),
    }));
    const make = (content: string) => ({
      v: RUNTIME_PROTOCOL_VERSION,
      kind: "command" as const,
      commandId,
      command: spawnAgentCommand({
        agentId: "1",
        taskId: "1",
        adapterType: "claude",
        config: {
          model: "sonnet",
          extraArgs: [],
          env: {},
          sealedEnv: {},
          inactivityIdleSecs: 120,
          autoCompactTokens: 300_000,
        },
        mcpConfig: { mcpConfigRevision: 1, servers: {} },
        projectSlug: "demo",
        executionGeneration: 1,
        spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
        files: [...fixedFiles, { path: "demo/files/3.txt", content }],
      }),
    });
    const emptyBytes = Buffer.byteLength(serializeControlPlaneMessage(make("")), "utf8");
    const remaining = targetBytes - emptyBytes;
    if (remaining < 0) throw new Error("fixed command already exceeds target");
    const quotes = Math.floor(remaining / 2);
    const content = '"'.repeat(quotes) + "a".repeat(remaining - quotes * 2);
    const envelope = make(content);
    expect(Buffer.byteLength(content, "utf8")).toBeLessThanOrEqual(1024 * 1024);
    expect(Buffer.byteLength(serializeControlPlaneMessage(envelope), "utf8")).toBe(targetBytes);
    return envelope.command;
  }

  it("sends exactly 8 MiB and rejects one byte more before socket dispatch", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close, settle } = await startRuntimeWsTestServer();
    try {
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: crypto.randomUUID(),
      });
      const ws = await connectAndHandshake(port, runtimeId, apiKey, {
        autoAck: true,
        capabilities: [],
      });
      let commandsSeen = 0;
      ws.on("message", (raw) => {
        const parsed = controlPlaneToRuntimeMessageSchema.safeParse(JSON.parse(wsRawToUtf8(raw)));
        if (parsed.success) commandsSeen += 1;
      });

      // The fake runtime JSON-parses and schema-checks 8 MiB twice before it
      // acks, which can take seconds on a loaded CI runner.
      await expect(
        sendRuntimeCommand(
          runtimeId,
          sizedSpawnCommand(MAX_SERIALIZED_RUNTIME_COMMAND_BYTES),
          10_000,
        ),
      ).resolves.toMatchObject({ accepted: true });
      await waitFor(() => commandsSeen === 1);

      await expect(
        sendRuntimeCommand(
          runtimeId,
          sizedSpawnCommand(MAX_SERIALIZED_RUNTIME_COMMAND_BYTES + 1),
          500,
        ),
      ).rejects.toBeInstanceOf(CommandPayloadTooLargeError);
      await settle();
      expect(commandsSeen).toBe(1);
      ws.close();
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });
});

describe("ActiveAgents task-local failure isolation", () => {
  it.each(["scalar", "missing-predecessor"] as const)(
    "keeps another task ready after %s failure",
    async (fault) => {
      const { db, pglite } = await createTestDatabase();
      const { port, close, settle } = await startRuntimeWsTestServer();
      try {
        const a = await scaffoldTask(db, {
          taskStatus: "running",
          coordinatorState: "unknown",
          workerState: "unknown",
        });
        const b = await scaffoldTask(db, {
          accountId: a.accountId,
          userId: a.userId,
          taskStatus: "running",
          coordinatorState: "unknown",
          withWorker: true,
          workerState: "unknown",
          taskNumber: 2,
        });
        const { runtimeId, apiKey } = await createTestRuntime(db, { accountId: a.accountId });
        if (!a.worker || !b.worker) throw new Error("worker missing");
        const aid = a.worker.id;
        const bid = b.coordinator.id;
        const resumeBid = b.worker.id;
        const identity = {
          runtimeId,
          executionGeneration: 0,
          turnIncarnationId: TEST_SPAWN_INCARNATION_ID,
          turnEpoch: 0,
        };
        for (const id of [aid, a.coordinator.id, bid, resumeBid]) {
          await db.update(agents).set(identity).where(eq(agents.id, id));
          await seedAgentLifecycleProjection(db, id);
        }
        // Both tasks have interrupted sessions. The healthy task's absent worker
        // must reach reconnect repair; no owner's repair from the excluded task may run.
        await db
          .update(agents)
          .set({ sessionId: "interrupted-a" })
          .where(eq(agents.id, a.coordinator.id));
        await db.update(agents).set({ sessionId: "interrupted-b" }).where(eq(agents.id, resumeBid));
        const admit = vi.spyOn(runtimeCapacity, "admitRuntimeLiveTransitions");
        const resume = vi.spyOn(engineLifecycle, "resumeInterruptedAgents");
        const armReconnect = vi.spyOn(spawnRepair, "armReconnectSpawnRepairInTransaction");
        if (fault === "missing-predecessor") {
          await db
            .update(agents)
            .set({
              state: "working",
              pid: 42,
              worktreePath: "/a",
              stoppedAt: null,
              runningSince: new Date(),
            })
            .where(eq(agents.id, aid));
          await seedAgentLifecycleProjection(db, aid);
          const [foreign] = await db.select().from(agents).where(eq(agents.id, bid));
          if (!foreign?.lastLifecycleEventId) throw new Error("missing fixture predecessor");
          await db.transaction(async (tx) => {
            await tx.execute(sql`SET LOCAL session_replication_role = replica`);
            await tx
              .update(agents)
              .set({ lastLifecycleEventId: foreign.lastLifecycleEventId })
              .where(eq(agents.id, aid));
          });
        }
        const [aState] = await db.select().from(taskStates).where(eq(taskStates.taskId, a.taskId));
        if (!aState) throw new Error("missing task state");
        if (fault === "scalar") {
          const original = runtimeLifecycle.appendRuntimeAgentLifecycleWithMutations;
          vi.spyOn(runtimeLifecycle, "appendRuntimeAgentLifecycleWithMutations").mockImplementation(
            async (tx, input) => {
              if (input.agentId === aid && input.payload.type === "AgentLifecycleReconciled")
                throw new TaskLocalRuntimeProcessingError(
                  {
                    taskId: a.taskId,
                    agentId: aid,
                    taskCycle: aState.cycle,
                    stage: "snapshot_scalar",
                  },
                  new LifecycleCorruptionError(`agent ${aid}`, "fixture failure"),
                );
              return original(tx, input);
            },
          );
        }
        const ws = await connectAndHandshake(port, runtimeId, apiKey, { autoAck: true });
        const frames: {
          kind?: string;
          signalId?: string;
          command?: { type?: string; agentId?: string; expectedExecutionGeneration?: number };
        }[] = [];
        ws.on("message", (raw) => {
          frames.push(JSON.parse(wsRawToUtf8(raw)) as (typeof frames)[number]);
        });
        const signalId = crypto.randomUUID();
        const snapshot = activeAgentsSignal(
          [
            { agentId: String(aid), state: "working", pid: 42, worktreePath: "/a", turnEpoch: 0 },
            {
              agentId: String(a.coordinator.id),
              state: "working",
              pid: 41,
              worktreePath: "/stale",
              executionGeneration: 1,
            },
            { agentId: String(bid), state: "working", pid: 43, worktreePath: "/b", turnEpoch: 0 },
          ],
          ws.connectionId,
          { streamEpoch: TEST_STREAM_EPOCH, stateSequenceHighWater: 5 },
        );
        const envelope = JSON.stringify(signalEnvelope(snapshot, signalId));
        ws.send(envelope);
        await settle();
        expect(ws.readyState).toBe(WebSocket.OPEN);
        const [runtime] = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
        if (!runtime || runtime.activeConnectionSeq === null) throw new Error("missing runtime");
        expect(
          isLocalRuntimeSessionReady({
            runtimeId,
            connectionId: ws.connectionId,
            activeConnectionSeq: runtime.activeConnectionSeq,
            assertHeld: () => Promise.resolve(),
            runFenced: () => Promise.resolve(undefined),
          }),
        ).toBe(true);
        const [cursor] = await db
          .select()
          .from(runtimeStateStreamCursors)
          .where(eq(runtimeStateStreamCursors.runtimeId, runtimeId));
        expect(cursor?.snapshotSequence).toBe(5);
        const [healthy] = await db.select().from(agents).where(eq(agents.id, bid));
        expect(healthy).toMatchObject({ state: "working", pid: 43 });
        // The first attempt can propose A's live admission, but that attempt is
        // rolled back. Only the committed rerun's observation admission matters.
        const observedAdmissions = admit.mock.calls
          .map(([, input]) => input)
          .filter((input) => input.observedProcesses);
        const acceptedAdmission = observedAdmissions.at(-1);
        expect(acceptedAdmission?.candidates.map(({ agentId }) => agentId)).toEqual([bid]);
        const resumeInput = resume.mock.calls.at(-1)?.[1];
        expect(typeof resumeInput === "object" && resumeInput.excludedTaskIds?.has(a.taskId)).toBe(
          true,
        );
        expect(armReconnect.mock.calls.map(([, input]) => input.agentId)).toEqual([resumeBid]);
        const spawnClaims = await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.effectKind, "agent_spawn_request"));
        expect(
          spawnClaims.some(
            (effect) =>
              effect.taskId === b.taskId &&
              effect.target ===
                agentSpawnRepairTarget({ agentId: resumeBid, executionGeneration: 0 }),
          ),
        ).toBe(true);
        expect(spawnClaims.some((effect) => effect.taskId === a.taskId)).toBe(false);
        const excludedOwners = await db.select().from(agents).where(eq(agents.taskId, a.taskId));
        expect(
          excludedOwners.every(
            (owner) =>
              owner.runtimeSpawnAcceptedIncarnationId === null &&
              owner.runtimeSpawnAcceptedConnectionSeq === null,
          ),
        ).toBe(true);
        const excludedEffects = await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.taskId, a.taskId));
        expect(
          excludedEffects.some(
            (effect) =>
              effect.effectKind === "runtime_spawn" || effect.effectKind === "runtime_wake",
          ),
        ).toBe(false);

        const [rejection] = await db
          .select()
          .from(runtimeSignalRejections)
          .where(eq(runtimeSignalRejections.signalId, signalId));
        expect(rejection).toMatchObject({
          code: "snapshot_task_group_skipped",
          envelope,
          agentId: null,
          streamEpoch: TEST_STREAM_EPOCH,
          stateSequence: 5,
        });
        expect(rejection?.detail).toContain(a.taskId);
        if (fault === "missing-predecessor")
          expect(rejection?.detail).toContain("snapshot_predecessor");
        expect(rejection?.detail).toContain(String(aid));
        const [failed] = await db.select().from(taskStates).where(eq(taskStates.taskId, a.taskId));
        expect(failed).toMatchObject({
          phase: "closed",
          outcome: "error",
          closureCause: "runtime",
        });
        expect(
          await db
            .select()
            .from(taskEffects)
            .where(
              and(
                eq(taskEffects.taskId, a.taskId),
                eq(taskEffects.effectKind, "runtime_processing_failure"),
              ),
            ),
        ).toHaveLength(1);
        expect(
          await db
            .select()
            .from(taskEffects)
            .where(
              and(
                eq(taskEffects.taskId, a.taskId),
                eq(taskEffects.effectKind, "runtime_stop"),
                eq(taskEffects.target, String(aid)),
              ),
            ),
        ).toHaveLength(1);
        expect(
          frames.some(
            (frame) =>
              frame.command?.type === "StopAgent" &&
              frame.command.agentId === String(a.coordinator.id) &&
              frame.command.expectedExecutionGeneration === 1,
          ),
        ).toBe(true);
        expect(frames.some((frame) => frame.kind === "signalReject")).toBe(false);
        const laterId = crypto.randomUUID();
        ws.send(
          JSON.stringify(
            signalEnvelope(
              identifiedRuntimeSignal({
                type: "AgentStateChanged",
                agentId: String(bid),
                state: { newState: "idle" },
                stateSequence: 6,
                streamEpoch: TEST_STREAM_EPOCH,
                turnEpoch: 0,
              }),
              laterId,
            ),
          ),
        );
        await settle();
        expect(
          frames.some((frame) => frame.kind === "signalAck" && frame.signalId === laterId),
        ).toBe(true);
        expect(ws.readyState).toBe(WebSocket.OPEN);
        ws.close();
      } finally {
        vi.restoreAllMocks();
        await close();
        await destroyTestDatabase(pglite);
      }
    },
  );
});

describe("ActiveAgents isolation refuses un-attributable failures", () => {
  it.each([
    "global",
    "serialization",
    "owner-cas",
    "ledger",
    "duplicate",
    "closed",
    "moved-cycle",
    "moved-cycle-matching",
  ] as const)(
    "handles %s without misattributing a failure",
    async (fault) => {
      const { db, pglite } = await createTestDatabase();
      const { port, close, settle } = await startRuntimeWsTestServer();
      try {
        const f = await scaffoldTask(db, {
          taskStatus: fault === "closed" ? "failed" : "running",
          withWorker: false,
          coordinatorState: "unknown",
        });
        const { runtimeId, apiKey } = await createTestRuntime(db, { accountId: f.accountId });
        const id = f.coordinator.id;
        await db
          .update(agents)
          .set({
            runtimeId,
            executionGeneration: 0,
            turnIncarnationId: TEST_SPAWN_INCARNATION_ID,
            turnEpoch: 0,
          })
          .where(eq(agents.id, id));
        await seedAgentLifecycleProjection(db, id);
        const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, f.taskId));
        if (!state) throw new Error("task state missing");
        let failed = false;
        let moved = false;
        const successorIncarnation =
          fault === "moved-cycle" ? crypto.randomUUID() : TEST_SPAWN_INCARNATION_ID;
        const successorGeneration = fault === "moved-cycle" ? 1 : 0;
        let movedAgent: typeof agents.$inferSelect | undefined;
        const localError = () =>
          new TaskLocalRuntimeProcessingError(
            { taskId: f.taskId, agentId: id, taskCycle: state.cycle, stage: "snapshot_scalar" },
            new LifecycleCorruptionError(`agent ${id}`, "fixture error"),
          );
        const original = runtimeLifecycle.appendRuntimeAgentLifecycleWithMutations;
        vi.spyOn(runtimeLifecycle, "appendRuntimeAgentLifecycleWithMutations").mockImplementation(
          async (tx, input) => {
            if (input.payload.type !== "AgentLifecycleReconciled" || input.agentId !== id)
              return original(tx, input);
            failed = true;
            switch (fault) {
              case "global":
                throw new LifecycleCorruptionError("snapshot batch", "global fault");
              case "serialization":
                throw Object.assign(new Error("serialization exhausted"), { code: "40001" });
              case "owner-cas": {
                const mutation = input.ownerMutations[0];
                if (!mutation) throw new Error("missing owner mutation");
                throw new TaskOwnerMutationConflictError(mutation, f.taskId);
              }
              case "duplicate":
                throw new LifecycleDuplicateError(f.taskId, "existing-snapshot");
              default:
                throw localError();
            }
          },
        );
        if (fault === "serialization") {
          const retry = dbRetry.withDbRetry;
          vi.spyOn(dbRetry, "withDbRetry").mockImplementation((fn, options) =>
            retry(fn, { ...options, sleep: () => Promise.resolve() }),
          );
        }
        if (fault === "ledger")
          vi.spyOn(rejectionRecord, "upsertRuntimeSignalRejection").mockRejectedValue(
            new Error("ledger write failed"),
          );
        if (fault === "closed") {
          const append = runtimeLifecycle.appendRuntimeAgentLifecycle;
          vi.spyOn(runtimeLifecycle, "appendRuntimeAgentLifecycle").mockImplementation(
            async (tx, input) => {
              if (input.payload.type === "AgentLifecycleReconciled" && input.agentId === id)
                throw localError();
              return append(tx, input);
            },
          );
        }
        if (fault === "moved-cycle" || fault === "moved-cycle-matching") {
          const lock = runtimeCapacity.lockRuntimeCapacity;
          vi.spyOn(runtimeCapacity, "lockRuntimeCapacity").mockImplementation(
            async (tx, rid, options) => {
              const locked = await lock(tx, rid, options);
              if (failed && !moved && rid === runtimeId) {
                moved = true;
                await tx
                  .update(taskStates)
                  .set({ cycle: state.cycle + 1 })
                  .where(eq(taskStates.taskId, f.taskId));
                [movedAgent] = await tx
                  .update(agents)
                  .set({
                    state: "working",
                    pid: 88,
                    executionGeneration: successorGeneration,
                    turnIncarnationId: successorIncarnation,
                  })
                  .where(eq(agents.id, id))
                  .returning();
              }
              return locked;
            },
          );
        }
        const ws = await connectAndHandshake(port, runtimeId, apiKey, { autoAck: true });
        if (fault === "duplicate") {
          await db
            .insert(runtimeStateStreamCursors)
            .values({ runtimeId, epoch: TEST_STREAM_EPOCH, sequence: 5, snapshotSequence: 5 })
            .onConflictDoUpdate({
              target: runtimeStateStreamCursors.runtimeId,
              set: { epoch: TEST_STREAM_EPOCH, sequence: 5, snapshotSequence: 5 },
            });
        }
        const frames: {
          kind?: string;
          command?: {
            type?: string;
            agentId?: string;
            expectedExecutionGeneration?: number;
            expectedSpawnIncarnationId?: string;
          };
        }[] = [];
        ws.on("message", (raw) =>
          frames.push(JSON.parse(wsRawToUtf8(raw)) as (typeof frames)[number]),
        );
        const signalId = crypto.randomUUID();
        ws.send(
          JSON.stringify(
            signalEnvelope(
              activeAgentsSignal(
                [
                  {
                    agentId: String(id),
                    state: "working",
                    pid: 77,
                    worktreePath: "/fixture",
                    turnEpoch: 0,
                  },
                ],
                ws.connectionId,
                { streamEpoch: TEST_STREAM_EPOCH, stateSequenceHighWater: 5 },
              ),
              signalId,
            ),
          ),
        );
        await settle();
        const [ledger] = await db
          .select()
          .from(runtimeSignalRejections)
          .where(eq(runtimeSignalRejections.signalId, signalId));
        const effects = await db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, f.taskId),
              eq(taskEffects.effectKind, "runtime_processing_failure"),
            ),
          );
        const [cursor] = await db
          .select()
          .from(runtimeStateStreamCursors)
          .where(eq(runtimeStateStreamCursors.runtimeId, runtimeId));
        expect(effects).toHaveLength(0);
        if (fault === "closed" || fault === "moved-cycle" || fault === "moved-cycle-matching") {
          expect(ws.readyState).toBe(WebSocket.OPEN);
          expect(ledger?.code).toBe("snapshot_task_group_skipped");
          expect(cursor?.snapshotSequence).toBe(5);
          const stops = frames
            .map((frame) => frame.command)
            .filter((command) => command?.type === "StopAgent" && command.agentId === String(id));
          if (fault === "moved-cycle-matching") {
            expect(stops).toHaveLength(0);
          } else {
            expect(stops).toHaveLength(1);
            expect(stops[0]).toMatchObject({
              type: "StopAgent",
              agentId: String(id),
              expectedExecutionGeneration: 0,
              expectedSpawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
            });
          }
          if (fault === "moved-cycle" || fault === "moved-cycle-matching") {
            expect(movedAgent).toBeDefined();
            const [successor] = await db.select().from(agents).where(eq(agents.id, id));
            expect(successor).toEqual(movedAgent);
            expect(successor).toMatchObject({
              state: "working",
              pid: 88,
              executionGeneration: successorGeneration,
              turnIncarnationId: successorIncarnation,
            });
          }
        } else if (fault === "duplicate") {
          expect(ledger).toBeUndefined();
          expect(cursor?.snapshotSequence).toBe(5);
          expect(ws.readyState).toBe(WebSocket.OPEN);
          const [r] = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
          if (!r || r.activeConnectionSeq === null) throw new Error("runtime missing");
          expect(
            isLocalRuntimeSessionReady({
              runtimeId,
              connectionId: ws.connectionId,
              activeConnectionSeq: r.activeConnectionSeq,
              assertHeld: () => Promise.resolve(),
              runFenced: () => Promise.resolve(undefined),
            }),
          ).toBe(false);
          const closed = new Promise<void>((resolve) => {
            ws.once("close", () => {
              resolve();
            });
          });
          ws.send(
            JSON.stringify(
              signalEnvelope(
                identifiedRuntimeSignal({
                  type: "AgentStateChanged",
                  agentId: String(id),
                  state: { newState: "idle" },
                  stateSequence: 6,
                  streamEpoch: TEST_STREAM_EPOCH,
                  turnEpoch: 0,
                }),
              ),
            ),
          );
          await closed;
        } else {
          expect(ledger).toBeUndefined();
          expect(cursor?.snapshotSequence ?? 0).toBe(0);
          await waitFor(() => ws.readyState === WebSocket.CLOSED);
        }
        if (ws.readyState === WebSocket.OPEN) ws.close();
      } finally {
        vi.restoreAllMocks();
        await close();
        await destroyTestDatabase(pglite);
      }
    },
    30000,
  );
});

describe("execution Pause survives a real runtime reconnect", () => {
  const cases: [PauseIdentity, PausePhase, "continue" | "rearm" | "none"][] = [
    ...pauseMatrix.map(([identity, phase]): [PauseIdentity, PausePhase, "continue"] => [
      identity,
      phase,
      "continue",
    ]),
    ["regular", "execute", "rearm"],
    ["regular", "dormant", "none"],
    ["detached", "dormant", "none"],
    ["collab", "dormant", "none"],
    ["manager", "dormant", "none"],
  ];
  it.each(cases)(
    "%s / %s / %s reconnects without launching until Resume",
    async (identity, phase, mode) => {
      const { db, pglite } = await createTestDatabase();
      const { port, close, settle } = await startRuntimeWsTestServer();
      try {
        const f = await seedPauseFixture(
          db,
          identity,
          phase,
          mode === "continue" ? "live" : "none",
        );
        const setupChild =
          identity === "goal" ? await seedPauseChild(f, 101, "goal", "setup") : null;
        const runningChild =
          identity === "goal" && phase === "execute"
            ? await seedPauseChild(f, 102, "goal", "execute", true)
            : null;
        if (mode === "rearm") {
          const { requested, incarnation } = await requestPauseFixtureAgent(
            db,
            f.agentId,
            f.runtimeId,
            false,
          );
          const agent = await readPauseAgent(db, f.agentId);
          await db.transaction(async (tx) => {
            await armLifecycleEffects(
              tx,
              {
                taskId: f.taskId,
                lifecycleEventId: requested.event.id,
                originCycle: 0,
              },
              preallocateEffectIntents([
                {
                  kind: "runtime_spawn",
                  target: String(f.agentId),
                  payload: {
                    requestId: newWireCommandId(),
                    firstStart: true,
                    restartBudget: "none",
                  },
                  runtimeOwner: {
                    agentId: String(f.agentId),
                    runtimeId: f.runtimeId,
                    executionGeneration: agent.executionGeneration,
                    spawnIncarnationId: incarnation,
                  },
                },
              ]),
            );
            await insertPendingAgentInput(
              tx,
              {
                taskId: f.taskId,
                targetAgentId: f.agentId,
                id: ulid(),
                payload: "accepted assignment",
                kind: "assignment",
              },
              { emit: { kind: "assignment" } },
            );
          });
        }
        const original = await readPauseAgent(db, f.agentId);
        const originalAgents = runningChild
          ? [original, await readPauseAgent(db, must(runningChild.agentId, "child agent"))]
          : [original];
        const ws = await connectAndHandshake(port, f.runtimeId, f.apiKey, {
          autoAck: true,
          capabilities: [],
        });
        const command = { taskId: f.taskId, projectId: f.projectId };
        // Pause before readiness for accepted but never-started demand. A ready
        // session may admit it immediately; it must not launch on reconnect.
        if (mode !== "rearm") {
          const observations =
            mode === "continue"
              ? originalAgents.map((agent) => ({
                  agentId: String(agent.id),
                  state: "idle" as const,
                  pid: must(agent.pid, "live pid"),
                  spawnIncarnationId: must(agent.turnIncarnationId, "live incarnation"),
                  executionGeneration: agent.executionGeneration,
                  worktreePath: agent.worktreePath,
                }))
              : [];
          ws.send(
            JSON.stringify(signalEnvelope(activeAgentsSignal(observations, ws.connectionId))),
          );
          await settle();
          expect(localReadySessions().some((s) => s.connectionId === ws.connectionId)).toBe(true);
        }
        expect(await f.caller.task.pauseTask({ ...command, commandId: ulid() })).toMatchObject({
          ok: true,
          paused: true,
        });
        if (mode === "continue") {
          for (const [index, agent] of originalAgents.entries()) {
            ws.send(
              JSON.stringify(
                signalEnvelope({
                  type: "AgentExited",
                  agentId: String(agent.id),
                  executionGeneration: agent.executionGeneration,
                  spawnIncarnationId: must(agent.turnIncarnationId, "live incarnation"),
                  streamEpoch: TEST_STREAM_EPOCH,
                  stateSequence: index + 1,
                  exitCode: 0,
                  signal: null,
                }),
              ),
            );
            await settle();
            expect(await readPauseAgent(db, agent.id)).toMatchObject({
              state: "unknown",
              pid: null,
              stopReason: "task_paused",
              processUnconfirmedAt: null,
            });
            await db.transaction((tx) =>
              insertPendingAgentInput(
                tx,
                {
                  taskId: agent.taskId,
                  targetAgentId: agent.id,
                  id: ulid(),
                  payload: "stored chat",
                  kind: "user_chat",
                },
                { emit: { kind: "user_chat" } },
              ),
            );
          }
        }
        const paused = await readPauseTaskState(db, f.taskId);
        expect(paused.pausedAt).not.toBeNull();
        const remembered = await db
          .select()
          .from(taskAgentResumeOwners)
          .where(eq(taskAgentResumeOwners.taskId, f.taskId));
        expect(remembered).toHaveLength(mode === "none" ? 0 : 1);
        if (mode !== "none") {
          expect(remembered[0]).toMatchObject({ state: "remembered", mode });
          expect(remembered[0]?.stopProvenAt).not.toBeNull();
        }
        const childOwner = runningChild
          ? must(
              (
                await db
                  .select()
                  .from(taskAgentResumeOwners)
                  .where(eq(taskAgentResumeOwners.taskId, runningChild.id))
              )[0],
              "child resume owner",
            )
          : null;
        const childPause = runningChild ? await readPauseTaskState(db, runningChild.id) : null;
        if (childOwner) {
          expect(childOwner.state).toBe("remembered");
          expect(childOwner.stopProvenAt).not.toBeNull();
        }
        ws.close();
        await waitFor(
          async () =>
            (await db.select().from(runtimes).where(eq(runtimes.id, f.runtimeId)))[0]?.status ===
            "disconnected",
          { message: "runtime close never settled" },
        );
        await settle();
        const reconnect = await connectAndHandshake(port, f.runtimeId, f.apiKey, {
          autoAck: true,
          capabilities: [],
        });
        const receivedCommands: ControlPlaneToRuntimeMessage[] = [];
        reconnect.on("message", (raw) => {
          const parsed = controlPlaneToRuntimeMessageSchema.safeParse(JSON.parse(wsRawToUtf8(raw)));
          if (parsed.success) receivedCommands.push(parsed.data);
        });
        reconnect.send(
          JSON.stringify(
            signalEnvelope(
              activeAgentsSignal([], reconnect.connectionId, {
                streamEpoch: TEST_STREAM_EPOCH,
                stateSequenceHighWater: 3,
              }),
            ),
          ),
        );
        await settle();
        expect(reconnect.readyState).toBe(WebSocket.OPEN);
        expect(localReadySessions().some((s) => s.connectionId === reconnect.connectionId)).toBe(
          true,
        );
        expect(
          (
            await db
              .select()
              .from(runtimeStateStreamCursors)
              .where(eq(runtimeStateStreamCursors.runtimeId, f.runtimeId))
          )[0],
        ).toMatchObject({ epoch: TEST_STREAM_EPOCH, snapshotSequence: 3 });
        expect(await readPauseTaskState(db, f.taskId)).toMatchObject({
          phase: paused.phase,
          assessMode: paused.assessMode,
          pausedAt: paused.pausedAt,
        });
        expect(await readPauseAgent(db, f.agentId)).toMatchObject({
          state: "unknown",
          pid: null,
          executionGeneration: original.executionGeneration,
          turnIncarnationId: original.turnIncarnationId,
          ...(mode === "none" ? {} : { stopReason: "task_paused" }),
        });
        expect(
          await db
            .select()
            .from(taskAgentResumeOwners)
            .where(eq(taskAgentResumeOwners.taskId, f.taskId)),
        ).toEqual(remembered);
        expect(
          receivedCommands.filter(
            (m) => m.command.type === "SpawnAgent" || m.command.type === "SendInput",
          ),
        ).toEqual([]);
        if (setupChild)
          expect((await readPauseTaskState(db, setupChild.id)).pausedAt).not.toBeNull();

        if (runningChild && childOwner && childPause) {
          expect(await readPauseTaskState(db, runningChild.id)).toMatchObject({
            pausedAt: childPause.pausedAt,
            phase: "execute",
          });
          expect(
            (
              await db
                .select()
                .from(taskAgentResumeOwners)
                .where(eq(taskAgentResumeOwners.id, childOwner.id))
            )[0],
          ).toEqual(childOwner);
          expect(await readPauseAgent(db, childOwner.agentId)).toMatchObject({
            state: "unknown",
            pid: null,
            stopReason: "task_paused",
            executionGeneration: childOwner.predecessorExecutionGeneration,
            turnIncarnationId: childOwner.predecessorSpawnIncarnationId,
          });
        }

        // Resume while the newly reconciled session is still installed.
        const resume = { ...command, commandId: ulid() };
        expect(await f.caller.task.resumeTask(resume)).toMatchObject({
          ok: true,
          paused: false,
          commandOutcome: { replayed: false },
        });
        expect(await f.caller.task.resumeTask(resume)).toMatchObject({
          paused: false,
          commandOutcome: { replayed: true },
        });
        for (const owner of remembered) await reconcileAdmittedTaskResumeOwner(db, owner.id);
        if (childOwner) await reconcileAdmittedTaskResumeOwner(db, childOwner.id);
        await settle();
        expect(await readPauseTaskState(db, f.taskId)).toMatchObject({
          phase: paused.phase,
          assessMode: paused.assessMode,
          pausedAt: null,
        });
        const after = await readPauseAgent(db, f.agentId);
        expect(after.executionGeneration).toBe(
          original.executionGeneration + (mode === "continue" ? 1 : 0),
        );
        if (mode === "none") expect(after.turnIncarnationId).toBe(original.turnIncarnationId);
        else expect(after.turnIncarnationId).not.toBe(original.turnIncarnationId);
        const effects = await db.select().from(taskEffects).where(eq(taskEffects.taskId, f.taskId));
        const launches = effects.filter(
          (e) =>
            e.effectKind === "runtime_spawn" && e.spawnIncarnationId === after.turnIncarnationId,
        );
        expect(launches).toHaveLength(mode === "none" ? 0 : 1);
        const inputs = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, f.agentId));
        expect(inputs.filter((i) => i.kind === "resume_continue_nudge")).toHaveLength(
          mode === "continue" ? 1 : 0,
        );
        if (mode === "rearm") expect(inputs.filter((i) => i.kind === "assignment")).toHaveLength(1);
        if (setupChild) {
          expect(await readPauseTaskState(db, setupChild.id)).toMatchObject({
            phase: "setup",
            pausedAt: null,
          });
          expect(
            await db
              .select()
              .from(taskAgentResumeOwners)
              .where(eq(taskAgentResumeOwners.taskId, setupChild.id)),
          ).toEqual([]);
        }
        if (runningChild && childOwner) {
          expect(await readPauseTaskState(db, runningChild.id)).toMatchObject({
            phase: "execute",
            pausedAt: null,
          });
          const child = await readPauseAgent(db, childOwner.agentId);
          expect(child.executionGeneration).toBe(childOwner.predecessorExecutionGeneration + 1);
          expect(child.turnIncarnationId).not.toBe(childOwner.predecessorSpawnIncarnationId);
          expect(
            (
              await db
                .select()
                .from(pendingAgentInputs)
                .where(eq(pendingAgentInputs.targetAgentId, child.id))
            ).filter((i) => i.kind === "resume_continue_nudge"),
          ).toHaveLength(1);
        }
        reconnect.close();
      } finally {
        await close();
        await destroyTestDatabase(pglite);
      }
    },
  );
});

describe("ActiveAgents publication tail isolation", () => {
  it("keeps the failed publication recovery marker and publishes the healthy task", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close, settle } = await startRuntimeWsTestServer();
    const previous = browserPublications();
    try {
      const a = await scaffoldTask(db, {
        taskStatus: "running",
        withWorker: false,
        coordinatorState: "unknown",
      });
      const b = await scaffoldTask(db, {
        accountId: a.accountId,
        userId: a.userId,
        taskStatus: "running",
        withWorker: false,
        coordinatorState: "unknown",
        taskNumber: 2,
      });
      const { runtimeId, apiKey } = await createTestRuntime(db, { accountId: a.accountId });
      for (const id of [a.coordinator.id, b.coordinator.id]) {
        await db
          .update(agents)
          .set({
            runtimeId,
            executionGeneration: 0,
            turnIncarnationId: TEST_SPAWN_INCARNATION_ID,
            turnEpoch: 0,
          })
          .where(eq(agents.id, id));
        await seedAgentLifecycleProjection(db, id);
      }
      const ws = await connectAndHandshake(port, runtimeId, apiKey, { autoAck: true });
      await settle();
      installBrowserPublications({ ...previous, enabled: true });
      const original = userSignals.publishCommittedTaskMutationWithoutPreImage;
      const failedMarkerIds: string[] = [];
      const frames = vi.spyOn(entityPublication, "publishTaskEntityMutationFrame");
      const publish = vi
        .spyOn(userSignals, "publishCommittedTaskMutationWithoutPreImage")
        .mockImplementation(async (root, args, context) => {
          if (args.taskId === a.taskId) {
            // Model a publication-only failure after its durable marker exists.
            // Let the production batch API retain that marker as it does on a failed fanout.
            await withPublicationBatch(root, async () => {
              const batch = currentPublicationBatch();
              if (!batch) throw new Error("missing publication batch");
              await preparePublicationBatch(root, batch);
              failedMarkerIds.push(...batch.markerIds);
              throw new Error("fixture publication failed");
            });
            return;
          }
          return original(root, args, context);
        });
      ws.send(
        JSON.stringify(
          signalEnvelope(
            activeAgentsSignal(
              [
                {
                  agentId: String(a.coordinator.id),
                  state: "working",
                  pid: 41,
                  worktreePath: "/a",
                  turnEpoch: 0,
                },
                {
                  agentId: String(b.coordinator.id),
                  state: "working",
                  pid: 42,
                  worktreePath: "/b",
                  turnEpoch: 0,
                },
              ],
              ws.connectionId,
              { streamEpoch: TEST_STREAM_EPOCH, stateSequenceHighWater: 5 },
            ),
          ),
        ),
      );
      await settle();
      expect(ws.readyState).toBe(WebSocket.OPEN);
      expect(publish.mock.calls.some(([, args]) => args.taskId === a.taskId)).toBe(true);
      expect(publish.mock.calls.some(([, args]) => args.taskId === b.taskId)).toBe(true);
      expect(frames.mock.calls.some(([, frame]) => frame.taskId === b.taskId)).toBe(true);
      expect(failedMarkerIds.length).toBeGreaterThan(0);
      const retained = await db.select().from(replicaPublicationRecoveries);
      for (const markerId of failedMarkerIds)
        expect(retained.some(({ id }) => id === markerId)).toBe(true);
      const [healthy] = await db.select().from(agents).where(eq(agents.id, b.coordinator.id));
      expect(healthy).toMatchObject({ state: "working", pid: 42 });
      expect(
        localReadySessions().some(
          (session) => session.runtimeId === runtimeId && session.connectionId === ws.connectionId,
        ),
      ).toBe(true);
      ws.close();
    } finally {
      vi.restoreAllMocks();
      installBrowserPublications(previous);
      await close();
      await destroyTestDatabase(pglite);
    }
  });
});
