import { runtimeStateStreamCursors } from "@/server/db/schema";
import type { RawData } from "ws";
import {
  activeAgentsSignal,
  signalEnvelope,
  TEST_CONNECTION_ID,
  TEST_EXECUTION_IDENTITY,
  TEST_STREAM_EPOCH,
} from "../helpers/runtime-signal";
/**
 * Regression test: CI failure webhook nudge is delivered after coordinator dreaming.
 *
 * Root cause: when the coordinator is mid-dreaming (processing its memory-review
 * prompt) at the time a CI failure webhook fires, the notification lands in
 * pendingAgentInputs. When the coordinator finishes dreaming and emits
 * AgentStateChanged:idle, the signal handler took the dreamingRequestedAt branch
 * which did NOT call dispatchPendingInputsForAgent — leaving the nudge stuck forever.
 *
 * Fix: the dreaming branch now calls dispatchPendingInputsForAgent after clearing the
 * flag, and dispatchPendingInputsForAgent skips the interrupt step when the agent is
 * already idle (so the message goes out directly instead of bouncing through an
 * interrupt round-trip).
 */
import { describe, expect, it, beforeEach } from "vitest";
import WebSocket from "../helpers/runtime-test-websocket";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { agents, pendingAgentInputs } from "@/server/db/schema";
import { resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import {
  RUNTIME_PROTOCOL_VERSION,
  controlPlaneToRuntimeMessageSchema,
} from "@/server/runtime/protocol";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { createTestRuntime, seedWorkflowWithTwoAgents } from "../helpers/runtime-fixtures";
import { startRuntimeWsTestServer } from "../helpers/runtime-ws-server";
import { waitFor } from "../helpers/assert";

beforeEach(() => {
  resetRuntimeConnectionsForTests();
});

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function wsRawToUtf8(raw: RawData): string {
  if (typeof raw === "string") return raw;
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString("utf8");
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  return Buffer.from(raw).toString("utf8");
}

interface CapturedCommand {
  commandId: string;
  command: {
    type: string;
    agentId?: string;
    text?: string;
    expectedExecutionGeneration?: number;
    expectedSpawnIncarnationId?: string;
    deliveryAttemptId?: string;
  };
}

async function connectAndHandshake(
  port: number,
  runtimeId: string,
  apiKey: string,
): Promise<{ ws: WebSocket; sentCommands: CapturedCommand[] }> {
  const sentCommands: CapturedCommand[] = [];
  const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/runtime`);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => {
      resolve();
    });
    ws.once("error", reject);
  });
  ws.on("message", (raw) => {
    const text = wsRawToUtf8(raw);
    try {
      const parsed = controlPlaneToRuntimeMessageSchema.safeParse(JSON.parse(text));
      if (parsed.success) {
        const cmd = {
          commandId: parsed.data.commandId,
          command: parsed.data.command as CapturedCommand["command"],
        };
        sentCommands.push(cmd);
        ws.send(
          JSON.stringify({
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: parsed.data.commandId,
            accepted: true,
          }),
        );
      }
    } catch {
      /* ignore */
    }
  });
  ws.send(
    JSON.stringify(
      signalEnvelope({
        connectionId: TEST_CONNECTION_ID,
        type: "Handshake",
        store: { encrypted: false, tokenKid: null },
        runtimeId,
        apiKey,
        version: "test",
        capabilities: [],
        availableAdapters: [
          { id: "claude", name: "Claude", models: [{ efforts: [], id: "sonnet" }] },
        ],
      }),
    ),
  );
  await delay(50);
  return { ws, sentCommands };
}

function closeWs(ws: WebSocket): Promise<void> {
  return new Promise<void>((resolve) => {
    if (ws.readyState === WebSocket.CLOSED) {
      resolve();
      return;
    }
    ws.once("close", () => {
      resolve();
    });
    ws.terminate();
  });
}

async function establishProjectionStateStream(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  ws: WebSocket,
  runtimeId: string,
  agentId: number,
): Promise<void> {
  ws.send(
    JSON.stringify(
      signalEnvelope(
        activeAgentsSignal([{ agentId: String(agentId), state: "working" }], TEST_CONNECTION_ID, {
          streamEpoch: TEST_STREAM_EPOCH,
          stateSequenceHighWater: 0,
        }),
      ),
    ),
  );
  await waitFor(
    async () =>
      (
        await db
          .select()
          .from(runtimeStateStreamCursors)
          .where(eq(runtimeStateStreamCursors.runtimeId, runtimeId))
          .limit(1)
      )[0]?.epoch === TEST_STREAM_EPOCH,
    { message: "ActiveAgents never installed the test state stream" },
  );
}

describe("dreaming idle → drain pending CI failure nudge", () => {
  it("delivers pending CI failure notification when coordinator goes idle after dreaming", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer();
    let ws: WebSocket | null = null;

    try {
      const accountId = crypto.randomUUID();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId,
      });
      const { coordinatorAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
        executionIdentity: TEST_EXECUTION_IDENTITY,
      });

      const result = await connectAndHandshake(port, runtimeId, apiKey);
      ws = result.ws;
      await establishProjectionStateStream(db, ws, runtimeId, coordinatorAgentId);

      // Coordinator is mid-dreaming (memory review) — working state, dreamingRequestedAt set
      await db
        .update(agents)
        .set({ state: "working", dreamingRequestedAt: new Date() })
        .where(eq(agents.id, coordinatorAgentId));

      // Simulate: CI failure webhook queued a nudge while coordinator was dreaming.
      // interruptAfterInput=true because deliverOrQueueToAgent sets it for working agents.
      const pendingId = ulid();
      await db.insert(pendingAgentInputs).values({
        id: pendingId,
        taskId,
        targetAgentId: coordinatorAgentId,
        payload: 'CI check "test-app" failed.\n\nDetails:\n  src/foo.ts:10: error TS2345',
        kind: "review_notice",
      });

      // Clear captured commands before the idle signal
      result.sentCommands.length = 0;

      // Coordinator finishes dreaming → runtime signals idle
      ws.send(
        JSON.stringify(
          signalEnvelope({
            type: "AgentStateChanged",
            agentId: String(coordinatorAgentId),
            streamEpoch: TEST_STREAM_EPOCH,
            stateSequence: 1,
            state: { newState: "idle" },
          }),
        ),
      );

      // The pending notification should be delivered as a SendInput (not an interrupt,
      // since the agent is already idle when drain fires).
      await waitFor(
        () => {
          const sendInput = result.sentCommands.find(
            (c) =>
              c.command.type === "SendInput" && c.command.agentId === String(coordinatorAgentId),
          );
          return sendInput ?? null;
        },
        { message: "SendInput for CI failure nudge not received after dreaming" },
      );

      const sendInput = result.sentCommands.find(
        (c) => c.command.type === "SendInput" && c.command.agentId === String(coordinatorAgentId),
      );
      expect(sendInput?.command.text).toContain("test-app");
      expect(sendInput?.command).toMatchObject({
        expectedExecutionGeneration: TEST_EXECUTION_IDENTITY.executionGeneration,
        expectedSpawnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
      });

      // No interrupt should have been sent (agent was idle — no need to interrupt)
      const interruptCmds = result.sentCommands.filter(
        (c) =>
          c.command.type === "InterruptAgent" && c.command.agentId === String(coordinatorAgentId),
      );
      expect(interruptCmds).toHaveLength(0);

      const deliveryAttemptId = sendInput?.command.deliveryAttemptId;
      if (!deliveryAttemptId) throw new Error("SendInput omitted deliveryAttemptId");
      const [delivered] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.id, pendingId));
      expect(delivered?.dispatchClaimedAt).toBeInstanceOf(Date);
      expect(delivered?.deliveryAttemptId).toBe(deliveryAttemptId);

      ws.send(
        JSON.stringify(
          signalEnvelope({
            type: "AgentStateChanged",
            agentId: String(coordinatorAgentId),
            streamEpoch: TEST_STREAM_EPOCH,
            stateSequence: 2,
            state: { newState: "working" },
            startedDeliveryId: deliveryAttemptId,
          }),
        ),
      );

      // The exact turn-start correlation consumes the retained outbox row.
      await waitFor(
        async () => {
          const remaining = await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.id, pendingId));
          return remaining.length === 0 || null;
        },
        { message: "pending input row not consumed after correlated Working" },
      );

      // Agent state and dreamingRequestedAt should be cleared
      const coord = (
        await db.select().from(agents).where(eq(agents.id, coordinatorAgentId)).limit(1)
      )[0];
      expect(coord?.dreamingRequestedAt).toBeNull();
    } finally {
      if (ws) await closeWs(ws);
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("no pending inputs after dreaming: coordinator stays idle, no spurious SendInput", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer();
    let ws: WebSocket | null = null;

    try {
      const accountId = crypto.randomUUID();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId,
      });
      const { coordinatorAgentId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
        executionIdentity: TEST_EXECUTION_IDENTITY,
      });

      const result = await connectAndHandshake(port, runtimeId, apiKey);
      ws = result.ws;
      await establishProjectionStateStream(db, ws, runtimeId, coordinatorAgentId);

      await db
        .update(agents)
        .set({ state: "working", dreamingRequestedAt: new Date() })
        .where(eq(agents.id, coordinatorAgentId));

      result.sentCommands.length = 0;

      ws.send(
        JSON.stringify(
          signalEnvelope({
            type: "AgentStateChanged",
            agentId: String(coordinatorAgentId),
            streamEpoch: TEST_STREAM_EPOCH,
            stateSequence: 1,
            state: { newState: "idle" },
          }),
        ),
      );

      await delay(300);

      // No SendInput should fire when there are no pending inputs
      const sendInputCmds = result.sentCommands.filter(
        (c) => c.command.type === "SendInput" && c.command.agentId === String(coordinatorAgentId),
      );
      expect(sendInputCmds).toHaveLength(0);

      const coord = (
        await db.select().from(agents).where(eq(agents.id, coordinatorAgentId)).limit(1)
      )[0];
      expect(coord?.state).toBe("idle");
      expect(coord?.dreamingRequestedAt).toBeNull();
    } finally {
      if (ws) await closeWs(ws);
      await close();
      await destroyTestDatabase(pglite);
    }
  });
});
