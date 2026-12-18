import { getColumns } from "drizzle-orm";
import { runtimeStateStreamCursors } from "@/server/db/schema";
import { createWireframe, wireframeCopy } from "@/lib/wireframe/model";
import { SessionSupersededError } from "@/server/runtime/session-authority";
import { CommandAckLostError, CommandNotDispatchedError } from "@/server/runtime/command-errors";
import type { RawData as WsRawData } from "ws";
import { beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "../helpers/runtime-test-websocket";
import { ulid } from "ulid";
import { and, eq } from "drizzle-orm";
import { agents, events, runtimes, wireframeRevisions } from "@/server/db/schema";
import type { RuntimeSignalContext } from "@/server/runtime/connection";
import {
  RUNTIME_PROTOCOL_VERSION,
  signalAckSchema,
  type ControlPlaneToRuntimeMessage,
  type RuntimeSignal,
} from "@/server/runtime/protocol";
import { stopAgentCommand } from "@/server/runtime/commands";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { waitFor } from "../helpers/assert";
import { createTestRuntime, seedWorkflowWithTwoAgents } from "../helpers/runtime-fixtures";
import {
  activeAgentsSignal,
  signalEnvelope,
  TEST_EXECUTION_IDENTITY,
  TEST_RUNTIME_INSTANCE_ID,
} from "../helpers/runtime-signal";
import { startRuntimeWsTestServer } from "../helpers/runtime-ws-server";

vi.mock("@/server/engine/events", async () => {
  const actual =
    await vi.importActual<typeof import("@/server/engine/events")>("@/server/engine/events");
  return {
    ...actual,
    publishInsertedTaskEvent: vi
      .spyOn(actual, "publishInsertedTaskEvent")
      .mockImplementation(() => Promise.resolve(false)),
  };
});

vi.mock("@/server/engine/user-signals", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/engine/user-signals")>();
  return {
    ...actual,
    publishCommittedTaskMutation: vi
      .spyOn(actual, "publishCommittedTaskMutation")
      .mockResolvedValue(undefined),
  };
});

import { publishInsertedTaskEvent } from "@/server/engine/events";
import { publishCommittedTaskMutation } from "@/server/engine/user-signals";
import {
  invalidateRuntimeSocketAuthority,
  stubRuntimeSocketForTests,
  resetRuntimeConnectionsForTests,
  sendCommandWithAck,
} from "@/server/runtime/connection";
import { RuntimeSignalPrefix } from "@/server/runtime/signal-lanes";
import { handleRuntimeSignal } from "@/server/runtime/signals";

function handshakeFrame(
  runtimeId: string,
  apiKey: string,
  connectionId: string,
  capabilities: string[] = [],
): string {
  return JSON.stringify(
    signalEnvelope({
      type: "Handshake",
      store: { encrypted: false, tokenKid: null },
      capabilities,
      instanceId: TEST_RUNTIME_INSTANCE_ID,
      runtimeId,
      connectionId,
      apiKey,
      version: "test",
      availableAdapters: [{ id: "claude", name: "Claude", models: [] }],
    }),
  );
}

async function connect(port: number): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/runtime`);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  return ws;
}

function rawDataToString(raw: WsRawData): string {
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  return Buffer.from(raw).toString("utf8");
}

function noEffectSignal(): RuntimeSignal {
  return {
    type: "PtyOutput",
    agentId: "999999999",
    executionGeneration: 0,
    data: "context-probe",
  };
}

function command(commandId: string, agentId: number): ControlPlaneToRuntimeMessage {
  return {
    v: RUNTIME_PROTOCOL_VERSION,
    kind: "command",
    commandId,
    command: stopAgentCommand(
      String(agentId),
      "test",
      true,
      TEST_EXECUTION_IDENTITY.executionGeneration,
      TEST_EXECUTION_IDENTITY.spawnIncarnationId,
    ),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetRuntimeConnectionsForTests();
});

describe("post-handshake authority and server-issued sequence identity", () => {
  it.each(["bad digest", "regressing high-water"] as const)(
    "preserves both stream trackers after an ActiveAgents rejection: %s",
    async (rejection) => {
      const { db, pglite } = await createTestDatabase();
      const server = await startRuntimeWsTestServer();
      const installed = vi.spyOn(RuntimeSignalPrefix.prototype, "install");
      let ws: WebSocket | undefined;
      try {
        const { runtimeId, apiKey } = await createTestRuntime(db, {
          accountId: crypto.randomUUID(),
        });
        const { workerAgentId, coordinatorAgentId } = await seedWorkflowWithTwoAgents(db, {
          workerRuntimeId: runtimeId,
          coordinatorRuntimeId: runtimeId,
        });
        const connectionId = crypto.randomUUID();
        const streamEpoch = crypto.randomUUID();
        ws = await connect(server.port);
        const acks = new Set<string>();
        ws.on("message", (raw) => {
          const ack = signalAckSchema.safeParse(JSON.parse(rawDataToString(raw)));
          if (ack.success) acks.add(ack.data.signalId);
        });
        ws.send(handshakeFrame(runtimeId, apiKey, connectionId, []));
        await ws.waitForAdmission();
        const snapshot = (highWater: number) =>
          activeAgentsSignal(
            [workerAgentId, coordinatorAgentId].map((id) => ({
              agentId: String(id),
              ...TEST_EXECUTION_IDENTITY,
              pid: 42,
              state: "working",
            })),
            connectionId,
            { streamEpoch, stateSequenceHighWater: highWater },
          );
        ws.send(JSON.stringify(signalEnvelope(snapshot(10))));
        await server.settle();
        expect(installed.mock.calls).toEqual([[streamEpoch, 10]]);

        const rejected = snapshot(rejection === "bad digest" ? 100 : 9);
        if (rejection === "bad digest") rejected.snapshotDigest = "0".repeat(64);
        ws.send(JSON.stringify(signalEnvelope(rejected)));
        await server.settle();
        expect(installed.mock.calls).toEqual([[streamEpoch, 10]]);
        expect(ws.readyState).toBe(WebSocket.OPEN);
        const [unchanged] = await db
          .select({
            ...getColumns(runtimes),
            epoch: runtimeStateStreamCursors.epoch,
            sequence: runtimeStateStreamCursors.sequence,
          })
          .from(runtimes)
          .leftJoin(runtimeStateStreamCursors, eq(runtimeStateStreamCursors.runtimeId, runtimes.id))
          .where(eq(runtimes.id, runtimeId));
        expect(unchanged?.sequence).toBe(10);

        for (const sequence of [11, 12]) {
          const signalId = crypto.randomUUID();
          ws.send(
            JSON.stringify(
              signalEnvelope(
                {
                  type: "AgentStateChanged",
                  agentId: String(workerAgentId),
                  ...TEST_EXECUTION_IDENTITY,
                  streamEpoch,
                  stateSequence: sequence,
                  state: {
                    newState: "working",
                    activity: { type: "tool_call", detail: "cursor regression" },
                  },
                },
                signalId,
              ),
            ),
          );
          await waitFor(() => acks.has(signalId), { timeout: 10_000 });
          await server.settle();
          const [runtime] = await db
            .select({
              ...getColumns(runtimes),
              epoch: runtimeStateStreamCursors.epoch,
              sequence: runtimeStateStreamCursors.sequence,
            })
            .from(runtimes)
            .leftJoin(
              runtimeStateStreamCursors,
              eq(runtimeStateStreamCursors.runtimeId, runtimes.id),
            )
            .where(eq(runtimes.id, runtimeId));
          expect(runtime?.sequence).toBe(sequence);
        }
      } finally {
        installed.mockRestore();
        ws?.terminate();
        await server.close();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("applies an agent fact overtaken by another task's later one, superseding only at the snapshot floor", async () => {
    const { db, pglite } = await createTestDatabase();
    const server = await startRuntimeWsTestServer();
    let ws: WebSocket | undefined;
    try {
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: crypto.randomUUID(),
      });
      const first = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });
      const second = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });
      const connectionId = crypto.randomUUID();
      const streamEpoch = crypto.randomUUID();
      ws = await connect(server.port);
      const acks = new Set<string>();
      ws.on("message", (raw) => {
        const ack = signalAckSchema.safeParse(JSON.parse(rawDataToString(raw)));
        if (ack.success) acks.add(ack.data.signalId);
      });
      ws.send(handshakeFrame(runtimeId, apiKey, connectionId, []));
      await ws.waitForAdmission();
      const all = [
        first.workerAgentId,
        first.coordinatorAgentId,
        second.workerAgentId,
        second.coordinatorAgentId,
      ];
      ws.send(
        JSON.stringify(
          signalEnvelope(
            activeAgentsSignal(
              all.map((id) => ({
                agentId: String(id),
                ...TEST_EXECUTION_IDENTITY,
                pid: 42,
                state: "working",
              })),
              connectionId,
              { streamEpoch, stateSequenceHighWater: 10 },
            ),
          ),
        ),
      );
      await server.settle();
      const sendFact = async (agentId: number, stateSequence: number) => {
        const signalId = crypto.randomUUID();
        ws?.send(
          JSON.stringify(
            signalEnvelope(
              {
                type: "AgentStateChanged",
                agentId: String(agentId),
                ...TEST_EXECUTION_IDENTITY,
                streamEpoch,
                stateSequence,
                state: {
                  newState: "working",
                  activity: { type: "tool_call", detail: `fact ${String(stateSequence)}` },
                },
              },
              signalId,
            ),
          ),
        );
        await waitFor(() => acks.has(signalId), { timeout: 10_000 });
        await server.settle();
      };
      const appliedSequence = async (agentId: number) =>
        (
          await db
            .select({ sequence: agents.runtimeStreamSequence })
            .from(agents)
            .where(eq(agents.id, agentId))
        )[0]?.sequence;

      // The second task's frame at 14 overtakes the first task's at 12.
      await sendFact(second.workerAgentId, 14);
      expect(await appliedSequence(second.workerAgentId)).toBe(14);
      await sendFact(first.workerAgentId, 12);
      expect(await appliedSequence(first.workerAgentId)).toBe(12);

      // At or below the snapshot's high-water the snapshot already holds it.
      const before = await appliedSequence(first.coordinatorAgentId);
      await sendFact(first.coordinatorAgentId, 9);
      expect(await appliedSequence(first.coordinatorAgentId)).toBe(before);
      const obsolete = await db
        .select({ payload: events.payload })
        .from(events)
        .where(eq(events.lifecycleAgentId, first.coordinatorAgentId));
      expect(obsolete.map((row) => row.payload)).toContainEqual(
        expect.objectContaining({ streamObsoleteReason: "sequence_superseded" }),
      );
      expect(
        (
          await db
            .select({ payload: events.payload })
            .from(events)
            .where(eq(events.lifecycleAgentId, first.workerAgentId))
        ).map((row) => row.payload),
      ).not.toContainEqual(
        expect.objectContaining({ streamObsoleteReason: "sequence_superseded" }),
      );
    } finally {
      ws?.terminate();
      await server.close();
      await destroyTestDatabase(pglite);
    }
  });

  it("invalidates only the revoked durable socket authority before a later send", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer();
    let ws: WebSocket | undefined;
    try {
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: crypto.randomUUID(),
      });
      const connectionId = crypto.randomUUID();
      ws = await connect(port);
      const received: string[] = [];
      ws.on("message", (raw) => {
        const parsed = JSON.parse(rawDataToString(raw)) as { commandId?: string };
        if (parsed.commandId) received.push(parsed.commandId);
      });
      ws.send(handshakeFrame(runtimeId, apiKey, connectionId));
      await waitFor(
        async () => {
          const [runtime] = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
          return runtime?.activeConnectionId === connectionId && runtime.activeConnectionSeq === 1;
        },
        { timeout: 5_000, message: "runtime handshake did not establish authority" },
      );

      invalidateRuntimeSocketAuthority(runtimeId, connectionId, 1, "membership revoked");

      await expect(sendCommandWithAck(runtimeId, command(ulid(), 1), 500)).rejects.toThrow(
        /not connected/i,
      );
      expect(received).toEqual([]);
      await waitFor(
        async () => {
          const [runtime] = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
          return runtime?.activeConnectionId === null;
        },
        { timeout: 5_000, message: "revoked socket cleanup did not clear durable authority" },
      );
    } finally {
      ws?.terminate();
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["open", "closing"] as const)(
    "rejects stale writes, publication effects, commands, and ACK completion when a connection id is reused (%s transport)",
    checkReusedConnection,
  );
  async function checkReusedConnection(transport: "open" | "closing") {
    const { db, pglite } = await createTestDatabase();
    const observed: RuntimeSignalContext[] = [];
    const { port, close } = await startRuntimeWsTestServer({
      observeSignal: (signal, ctx) => {
        if (signal.type === "PtyOutput" && signal.data === "context-probe") observed.push(ctx);
      },
    });
    let oldSocket: WebSocket | undefined;
    let currentSocket: WebSocket | undefined;
    try {
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: crypto.randomUUID(),
      });
      const { workerAgentId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });
      const reusedConnectionId = crypto.randomUUID();

      oldSocket = await connect(port);
      oldSocket.send(handshakeFrame(runtimeId, apiKey, reusedConnectionId));
      await waitFor(
        async () => {
          const [runtime] = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
          return (
            runtime?.activeConnectionId === reusedConnectionId && runtime.activeConnectionSeq === 1
          );
        },
        { timeout: 5_000, message: "first reused-id handshake did not take sequence 1" },
      );
      oldSocket.send(JSON.stringify(signalEnvelope(noEffectSignal())));
      await waitFor(() => observed.length === 1, {
        timeout: 5_000,
        message: "first socket did not expose its accepted authority",
      });
      const oldCtx = observed[0];
      if (!oldCtx?.sessionAuthority) throw new Error("missing first session authority");

      const oldReceivedCommands: string[] = [];
      oldSocket.on("message", (raw) => {
        const parsed = JSON.parse(rawDataToString(raw)) as { commandId?: string };
        if (parsed.commandId) oldReceivedCommands.push(parsed.commandId);
      });
      const pendingOldAck = sendCommandWithAck(
        runtimeId,
        command(ulid(), workerAgentId),
        5_000,
        undefined,
        oldCtx.sessionAuthority,
      );
      const pendingOldOutcome = pendingOldAck.catch((error: Error) => error);
      await waitFor(() => oldReceivedCommands.length === 1, {
        timeout: 5_000,
        message: "first socket never received its pending command",
      });

      currentSocket = await connect(port);
      const currentReceivedCommands: string[] = [];
      currentSocket.on("message", (raw) => {
        const parsed = JSON.parse(rawDataToString(raw)) as { commandId?: string };
        if (!parsed.commandId) return;
        currentReceivedCommands.push(parsed.commandId);
        currentSocket?.send(
          JSON.stringify({
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: parsed.commandId,
            accepted: true,
          }),
        );
      });
      currentSocket.send(handshakeFrame(runtimeId, apiKey, reusedConnectionId));
      await waitFor(
        async () => {
          const [runtime] = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
          return (
            runtime?.activeConnectionId === reusedConnectionId && runtime.activeConnectionSeq === 2
          );
        },
        { timeout: 5_000, message: "replacement reused-id handshake did not take sequence 2" },
      );
      const lost = await pendingOldOutcome;
      expect(lost).toBeInstanceOf(CommandAckLostError);
      expect(lost).toMatchObject({
        name: "CommandAckLostError",
        message: `Runtime socket invalidated: superseded by a newer connection for runtime ${runtimeId}`,
        runtimeId,
        commandId: oldReceivedCommands[0],
        commandType: "StopAgent",
      });

      currentSocket.send(JSON.stringify(signalEnvelope(noEffectSignal())));
      await waitFor(() => observed.length === 2, {
        timeout: 5_000,
        message: "replacement socket did not expose its accepted authority",
      });
      const currentCtx = observed[1];
      if (!currentCtx?.sessionAuthority) throw new Error("missing replacement authority");
      expect(oldCtx.sessionAuthority.activeConnectionSeq).toBe(1);
      expect(currentCtx.sessionAuthority.activeConnectionSeq).toBe(2);

      const spawned: RuntimeSignal = {
        type: "AgentSpawned",
        agentId: String(workerAgentId),
        executionGeneration: TEST_EXECUTION_IDENTITY.executionGeneration,
        spawnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
        pid: 4321,
        worktreePath: "/authoritative",
      };
      vi.mocked(publishInsertedTaskEvent).mockClear();
      vi.mocked(publishCommittedTaskMutation).mockClear();
      await handleRuntimeSignal(spawned, {
        ...oldCtx,
        // This is a new logical envelope, not a replay of the PtyOutput frame
        // used above to capture the socket's authority token.
        signalId: crypto.randomUUID(),
        isSessionAuthoritative: () => true,
      });
      const [afterStale] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
      expect(afterStale?.pid).not.toBe(4321);
      expect(
        await db
          .select()
          .from(events)
          .where(
            and(eq(events.agentId, workerAgentId), eq(events.eventType, "AgentLifecycleSpawned")),
          ),
      ).toHaveLength(0);
      expect(publishInsertedTaskEvent).not.toHaveBeenCalled();
      expect(publishCommittedTaskMutation).not.toHaveBeenCalled();

      const commandsBeforeStaleDispatch = currentReceivedCommands.length;
      await expect(
        sendCommandWithAck(
          runtimeId,
          command(ulid(), workerAgentId),
          5_000,
          undefined,
          oldCtx.sessionAuthority,
        ),
      ).rejects.toThrow(/sequence|session/i);
      expect(currentReceivedCommands).toHaveLength(commandsBeforeStaleDispatch);

      await handleRuntimeSignal(spawned, {
        ...currentCtx,
        signalId: crypto.randomUUID(),
      });
      const [afterCurrent] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
      expect(afterCurrent).toMatchObject({ pid: 4321, worktreePath: "/authoritative" });
      expect(
        await db
          .select()
          .from(events)
          .where(
            and(eq(events.agentId, workerAgentId), eq(events.eventType, "AgentLifecycleSpawned")),
          ),
      ).toHaveLength(1);
      expect(publishInsertedTaskEvent).not.toHaveBeenCalled();
      expect(publishCommittedTaskMutation).toHaveBeenCalledTimes(1);

      await expect(
        sendCommandWithAck(
          runtimeId,
          command(ulid(), workerAgentId),
          5_000,
          undefined,
          currentCtx.sessionAuthority,
        ),
      ).resolves.toMatchObject({ accepted: true });
      expect(currentReceivedCommands).toHaveLength(commandsBeforeStaleDispatch + 1);
      await expect(
        sendCommandWithAck(
          runtimeId,
          command(ulid(), workerAgentId),
          5_000,
          undefined,
          currentCtx.sessionAuthority,
          undefined,
          async (dispatch) => {
            dispatch();
            await Promise.resolve();
            throw new Error("Dispatch transaction commit failed");
          },
        ),
      ).rejects.toBeInstanceOf(CommandAckLostError);
      await waitFor(() => currentReceivedCommands.length === commandsBeforeStaleDispatch + 2);

      // The socket is invalidated after the fence admits the send, before the
      // fence enters dispatch: the refusal throws through the fence, so its
      // transaction cannot commit as sent.
      const authority = currentCtx.sessionAuthority;
      const fenceErrors: Error[] = [];
      const selected = stubRuntimeSocketForTests(runtimeId);
      if (!selected) throw new Error("Missing selected socket");
      // Separate revocation of authority from the transport entering CLOSING.
      // Hold just this close call; invalidation and the send fence run normally.
      const closeSpy = vi.spyOn(selected, "close");
      if (transport === "open") closeSpy.mockReturnValueOnce(undefined);
      const write = vi.spyOn(selected, "send");
      try {
        const refused = sendCommandWithAck(
          runtimeId,
          command(ulid(), workerAgentId),
          5_000,
          undefined,
          authority,
          undefined,
          async (dispatch) => {
            await Promise.resolve();
            invalidateRuntimeSocketAuthority(
              runtimeId,
              authority.connectionId,
              authority.activeConnectionSeq,
              "replaced during dispatch fence",
            );
            expect(selected.readyState).toBe(
              transport === "open" ? WebSocket.OPEN : WebSocket.CLOSING,
            );
            try {
              dispatch();
            } catch (error) {
              if (error instanceof Error) fenceErrors.push(error);
              throw error;
            }
          },
        );
        if (transport === "open") {
          await expect(refused).rejects.toThrow(/expected session/);
          expect(fenceErrors[0]).toBeInstanceOf(SessionSupersededError);
        } else {
          await expect(refused).rejects.toMatchObject({
            name: "CommandNotDispatchedError",
            sessionUnavailable: true,
            message: "Runtime not connected: " + runtimeId,
          });
          expect(fenceErrors[0]).toBeInstanceOf(CommandNotDispatchedError);
        }
        expect(closeSpy).toHaveBeenCalledOnce();
        expect(fenceErrors).toHaveLength(1);
        expect(fenceErrors[0]).not.toBeInstanceOf(CommandAckLostError);
        await expect(refused).rejects.toBe(fenceErrors[0]);
        expect(write).not.toHaveBeenCalled();
      } finally {
        closeSpy.mockRestore();
        write.mockRestore();
      }
      expect(currentReceivedCommands).toHaveLength(commandsBeforeStaleDispatch + 2);
    } finally {
      oldSocket?.terminate();
      currentSocket?.terminate();
      await close();
      await destroyTestDatabase(pglite);
    }
  }
});

it.each(["DevServerStarted", "WireframePresented"] as const)(
  "withholds %s ACK on Redis failure and finalizes a completed duplicate after reconnect",
  async (type) => {
    const { completionTestReplicas } = await import("../helpers/replica");
    const { setCompletionStoreForTests } = await import("@/server/replica/completions");
    const { runtimeSignalReceipts } = await import("@/server/db/schema");
    const { scaffoldTask } = await import("../helpers/fixtures");
    const { db, pglite } = await createTestDatabase();
    const replicas = await completionTestReplicas();
    setCompletionStoreForTests(replicas.b);
    const server = await startRuntimeWsTestServer();
    let ws: WebSocket | undefined;
    try {
      const task = await scaffoldTask(db, { withWorker: false });
      const runtime = await createTestRuntime(db, {
        accountId: task.accountId,
      });
      const incarnation = crypto.randomUUID();
      await db
        .update(agents)
        .set({ runtimeId: runtime.runtimeId, turnIncarnationId: incarnation })
        .where(eq(agents.id, task.coordinator.id));
      const kind = type === "DevServerStarted" ? "dev-server" : "wireframe";
      const record = await replicas.a.reserve(
        kind,
        crypto.randomUUID(),
        {
          projectId: task.projectId,
          taskId: task.taskId,
          agentId: task.coordinator.id,
          runtimeId: runtime.runtimeId,
          executionGeneration: 0,
          spawnIncarnationId: incarnation,
        },
        kind === "wireframe"
          ? {
              commandId: "socket-presentation",
              path: "/tmp/ui.wireframe.json",
              baseRef: null,
              rationale: "Socket replay",
            }
          : null,
      );
      const signalId = crypto.randomUUID();
      const payload = JSON.stringify(
        signalEnvelope(
          {
            type,
            agentId: String(task.coordinator.id),
            ...(type === "DevServerStarted"
              ? { devServerId: record.id, url: "http://localhost:4010" }
              : {
                  presentId: record.id,
                  contents: JSON.stringify(
                    wireframeCopy(createWireframe(), {
                      colors: { surface: "#ffffff" },
                      typography: {
                        fontFamily: "inter",
                        fontSize: 14,
                        fontWeight: 400,
                        lineHeight: 1.5,
                        letterSpacing: 0,
                      },
                      components: {
                        root: { backgroundColor: "$surface" },
                        container: { backgroundColor: "$surface" },
                      },
                    }),
                  ),
                }),
            executionGeneration: 0,
            spawnIncarnationId: incarnation,
          },
          signalId,
        ),
      );
      const acks: string[] = [];
      const capture = (raw: WsRawData) => {
        const frame = JSON.parse(rawDataToString(raw)) as { kind: string; signalId?: string };
        if (frame.kind === "signalAck" && frame.signalId) acks.push(frame.signalId);
      };
      ws = await connect(server.port);
      ws.on("message", capture);
      ws.send(handshakeFrame(runtime.runtimeId, runtime.apiKey, crypto.randomUUID()));
      await ws.waitForAdmission();
      await replicas.endpointB.disconnect();
      const closed = new Promise<void>((resolve) =>
        ws?.once("close", () => {
          resolve();
        }),
      );
      ws.send(payload);
      await closed;
      expect(acks).not.toContain(signalId);
      expect(
        (
          await db
            .select()
            .from(runtimeSignalReceipts)
            .where(eq(runtimeSignalReceipts.signalId, signalId))
        )[0]?.result,
      ).toBe("completed");
      expect((await replicas.a.read(kind, record.id))?.outcome.state).toBe("pending");
      replicas.endpointB.reconnect();
      ws = await connect(server.port);
      ws.on("message", capture);
      ws.send(handshakeFrame(runtime.runtimeId, runtime.apiKey, crypto.randomUUID()));
      await ws.waitForAdmission();
      ws.send(payload);
      await waitFor(() => acks.includes(signalId), {
        timeout: 5_000,
        message: "completion replay was not acknowledged",
      });
      const outcome = (await replicas.a.read(kind, record.id))?.outcome;
      expect(outcome?.state).toBe("succeeded");
      if (outcome?.state === "succeeded") {
        expect(typeof outcome.value).toBe("string");
        if (type === "DevServerStarted") expect(outcome.value).toBe("http://localhost:4010");
      }
      if (type === "DevServerStarted")
        expect(
          await db
            .select()
            .from(events)
            .where(and(eq(events.taskId, task.taskId), eq(events.eventType, "DevServerStarted"))),
        ).toHaveLength(1);
      else
        expect(
          await db
            .select()
            .from(wireframeRevisions)
            .where(eq(wireframeRevisions.commandId, "socket-presentation")),
        ).toHaveLength(1);
    } finally {
      ws?.terminate();
      await server.close();
      await replicas.close();
      setCompletionStoreForTests(undefined);
      await destroyTestDatabase(pglite);
    }
  },
);
