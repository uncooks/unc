import { updateTaskPolicy } from "../helpers/fixtures";
import type { RawData as WsRawData } from "ws";
import { drainPendingInputsForRuntime } from "@/server/engine/delivery";
import { beforeEach, describe, expect, it } from "vitest";
import WebSocket from "../helpers/runtime-test-websocket";
import { eq } from "drizzle-orm";
import { agents, runtimes, pendingAgentInputs } from "@/server/db/schema";
import { authorityForRuntime, resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import {
  controlPlaneToRuntimeMessageSchema,
  RUNTIME_PROTOCOL_VERSION,
} from "@/server/runtime/protocol";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { handleRuntimeSignal, handleRuntimeSocketClosed } from "@/server/runtime/signals";
import {
  dispatchNextWorkerDream,
  dispatchNextWorkerDreamWithRuntimeAuthority,
} from "@/server/engine/lifecycle";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { must, waitFor } from "../helpers/assert";
import { seedAgentLifecycleProjection } from "../helpers/lifecycle";
import {
  createTestRuntime,
  seedWorkflowWithTwoAgents,
  setRuntimeStateStream,
} from "../helpers/runtime-fixtures";
import { activeAgentsSignal, signalEnvelope, testSignalContext } from "../helpers/runtime-signal";
import { startRuntimeWsTestServer } from "../helpers/runtime-ws-server";

beforeEach(() => {
  process.env.VITEST = "true";
  resetRuntimeConnectionsForTests();
});

const CLAUDE_OPUS = [
  { id: "claude" as const, name: "Claude", models: [{ efforts: [], id: "opus" }] },
];

interface CapturedCommand {
  type: string;
  agentId?: string;
}

interface LiveRuntime {
  ws: WebSocket;
  connectionId: string;
  commands: CapturedCommand[];
}

async function connectRuntime(
  port: number,
  runtimeId: string,
  apiKey: string,
  opts?: { rejectSendInput?: boolean },
): Promise<LiveRuntime> {
  const connectionId = crypto.randomUUID();
  const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/runtime`);
  const commands: CapturedCommand[] = [];
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => {
      resolve();
    });
    ws.once("error", reject);
  });
  ws.on("message", (raw: WsRawData) => {
    const text = Buffer.isBuffer(raw)
      ? raw.toString("utf8")
      : Array.isArray(raw)
        ? Buffer.concat(raw).toString("utf8")
        : Buffer.from(raw).toString("utf8");
    const parsed = controlPlaneToRuntimeMessageSchema.safeParse(JSON.parse(text));
    if (!parsed.success) return;
    const command = parsed.data.command as CapturedCommand;
    commands.push({
      type: command.type,
      ...(command.agentId ? { agentId: command.agentId } : {}),
    });
    const accepted = !(opts?.rejectSendInput && command.type === "SendInput");
    ws.send(
      JSON.stringify({
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: parsed.data.commandId,
        accepted,
        ...(accepted ? {} : { error: "test rejection" }),
      }),
    );
  });
  ws.send(
    JSON.stringify(
      signalEnvelope({
        type: "Handshake",
        store: { encrypted: false, tokenKid: null },
        connectionId,
        runtimeId,
        apiKey,
        version: "test",
        capabilities: [],
        availableAdapters: CLAUDE_OPUS,
      }),
    ),
  );
  return { ws, connectionId, commands };
}

async function waitForAuthority(
  db: TestDb,
  runtimeId: string,
  connectionId: string,
): Promise<void> {
  await waitFor(
    async () =>
      (await db.select().from(runtimes).where(eq(runtimes.id, runtimeId)).limit(1))[0]
        ?.activeConnectionId === connectionId,
    {
      timeout: 2_000,
      message: `runtime ${runtimeId} never installed connection ${connectionId}`,
    },
  );
}

async function agentRow(db: TestDb, agentId: number) {
  return must(
    (await db.select().from(agents).where(eq(agents.id, agentId)).limit(1))[0],
    `agent ${String(agentId)}`,
  );
}

/** Runtime A returns and its snapshot lists only these processes. */
async function reconnectRuntimeA(
  db: TestDb,
  runtimeId: string,
  reported: Parameters<typeof activeAgentsSignal>[0],
): Promise<void> {
  const connectionId = crypto.randomUUID();
  const streamEpoch = crypto.randomUUID();
  await db
    .update(runtimes)
    .set({
      status: "connected",
      activeConnectionId: connectionId,
      activeConnectionSeq: 2,
      connectionLeaseAt: new Date(),
    })
    .where(eq(runtimes.id, runtimeId));
  await setRuntimeStateStream(db, runtimeId, { epoch: streamEpoch });
  await handleRuntimeSignal(
    activeAgentsSignal(reported, connectionId, { streamEpoch, stateSequenceHighWater: 0 }),
    testSignalContext({
      runtimeId,
      connectionId,
      sessionAuthority: sessionAuthority(runtimeId, connectionId, 2),
      signalId: crypto.randomUUID(),
    }),
  );
}

async function terminatePeers(peers: WebSocket[]): Promise<void> {
  for (const peer of peers) peer.terminate();
  await waitFor(() => peers.every((peer) => peer.readyState === WebSocket.CLOSED), {
    timeout: 2_000,
    message: "runtime peers did not terminate",
  });
}

async function seedCrossRuntimeDream(db: TestDb) {
  const ownerId = crypto.randomUUID();
  const runtimeA = await createTestRuntime(db, {
    accountId: ownerId,
    availableAdapters: CLAUDE_OPUS,
  });
  const runtimeB = await createTestRuntime(db, {
    accountId: ownerId,
    availableAdapters: CLAUDE_OPUS,
  });
  const seeded = await seedWorkflowWithTwoAgents(db, {
    workerRuntimeId: runtimeA.runtimeId,
    coordinatorRuntimeId: runtimeA.runtimeId,
  });
  await db
    .update(runtimes)
    .set({ accountId: seeded.accountId })
    .where(eq(runtimes.accountId, ownerId));
  const workerA = must(
    (await db.select().from(agents).where(eq(agents.id, seeded.workerAgentId)).limit(1))[0],
    "worker A",
  );
  const [workerB] = await db
    .insert(agents)
    .values({
      taskId: seeded.taskId,
      runtimeId: runtimeB.runtimeId,
      roleId: workerA.roleId,
      state: "working",
      pid: 4321,
      agentConfig: workerA.agentConfig,
      worktreePath: "/worker-b",
      branchName: "main",
      wireName: "worker_2",
      instanceIndex: 2,
      executionGeneration: workerA.executionGeneration,
      turnIncarnationId: crypto.randomUUID(),
      dreamingQueuedAt: new Date(),
    })
    .returning({ id: agents.id });
  if (!workerB) throw new Error("worker B insert failed");
  await seedAgentLifecycleProjection(db, workerB.id);
  const dreamStartedAt = new Date(Date.now() - 1_000);
  await db
    .update(agents)
    .set({
      dreamingRequestedAt: dreamStartedAt,
      shutdownRequestedAt: dreamStartedAt,
    })
    .where(eq(agents.id, workerA.id));
  return {
    ...seeded,
    runtimeA,
    runtimeB,
    workerAId: workerA.id,
    workerBId: workerB.id,
  };
}

describe("cross-runtime queued dream authority", () => {
  it("starts B's queued review under B's authority once A's reviewer is confirmed gone, not at A's disconnect", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer();
    const peers: WebSocket[] = [];
    try {
      const fixture = await seedCrossRuntimeDream(db);
      const sessionA = await connectRuntime(
        port,
        fixture.runtimeA.runtimeId,
        fixture.runtimeA.apiKey,
      );
      const sessionB = await connectRuntime(
        port,
        fixture.runtimeB.runtimeId,
        fixture.runtimeB.apiKey,
      );
      peers.push(sessionA.ws, sessionB.ws);
      await waitForAuthority(db, fixture.runtimeA.runtimeId, sessionA.connectionId);
      await waitForAuthority(db, fixture.runtimeB.runtimeId, sessionB.connectionId);

      expect(authorityForRuntime(fixture.runtimeB.runtimeId)?.connectionId).toBe(
        sessionB.connectionId,
      );
      await handleRuntimeSocketClosed(
        fixture.runtimeA.runtimeId,
        sessionAuthority(fixture.runtimeA.runtimeId, sessionA.connectionId, 1),
      );
      // A's reviewer may still be running, so B keeps waiting for the slot.
      await dispatchNextWorkerDreamWithRuntimeAuthority(db, fixture.taskId);
      expect(await agentRow(db, fixture.workerBId)).toMatchObject({
        dreamingQueuedAt: expect.any(Date) as Date,
        dreamingRequestedAt: null,
      });

      await reconnectRuntimeA(db, fixture.runtimeA.runtimeId, []);
      await drainPendingInputsForRuntime(db, fixture.runtimeB.runtimeId);
      await waitFor(
        () =>
          sessionB.commands.some(
            (command) =>
              command.type === "SendInput" && command.agentId === String(fixture.workerBId),
          ),
        { timeout: 2_000, message: "runtime B never received the queued dream prompt" },
      );
      expect(
        sessionA.commands.some(
          (command) =>
            command.type === "SendInput" && command.agentId === String(fixture.workerBId),
        ),
      ).toBe(false);
      const workerB = must(
        (await db.select().from(agents).where(eq(agents.id, fixture.workerBId)).limit(1))[0],
        "worker B after dispatch",
      );
      expect(workerB.dreamingQueuedAt).toBeNull();
      expect(workerB.dreamingRequestedAt).not.toBeNull();
      expect(workerB.shutdownRequestedAt).not.toBeNull();
    } finally {
      await terminatePeers(peers);
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["regular", "goal"] as const)(
    "reserves a %s task worker dream while B is disconnected and drains it after B connects",
    async (kind) => {
      const { db, pglite } = await createTestDatabase();
      const { port, close } = await startRuntimeWsTestServer();
      const peers: WebSocket[] = [];
      try {
        const fixture = await seedCrossRuntimeDream(db);
        await updateTaskPolicy(db, fixture.taskId, { kind });
        const sessionA = await connectRuntime(
          port,
          fixture.runtimeA.runtimeId,
          fixture.runtimeA.apiKey,
        );
        peers.push(sessionA.ws);
        await waitForAuthority(db, fixture.runtimeA.runtimeId, sessionA.connectionId);

        await handleRuntimeSocketClosed(
          fixture.runtimeA.runtimeId,
          sessionAuthority(fixture.runtimeA.runtimeId, sessionA.connectionId, 1),
        );
        expect((await agentRow(db, fixture.workerBId)).dreamingQueuedAt).not.toBeNull();
        await reconnectRuntimeA(db, fixture.runtimeA.runtimeId, []);
        const stillQueued = must(
          (await db.select().from(agents).where(eq(agents.id, fixture.workerBId)).limit(1))[0],
          "queued worker B",
        );
        expect(stillQueued.dreamingQueuedAt).toBeNull();
        expect(stillQueued.dreamingRequestedAt).not.toBeNull();
        expect(stillQueued.shutdownRequestedAt).not.toBeNull();
        expect(
          await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.targetAgentId, fixture.workerBId)),
        ).toHaveLength(1);

        const sessionB = await connectRuntime(
          port,
          fixture.runtimeB.runtimeId,
          fixture.runtimeB.apiKey,
        );
        peers.push(sessionB.ws);
        await waitForAuthority(db, fixture.runtimeB.runtimeId, sessionB.connectionId);
        await dispatchNextWorkerDreamWithRuntimeAuthority(db, fixture.taskId);
        await drainPendingInputsForRuntime(db, fixture.runtimeB.runtimeId);
        await waitFor(
          () =>
            sessionB.commands.some(
              (command) =>
                command.type === "SendInput" && command.agentId === String(fixture.workerBId),
            ),
          {
            timeout: 2_000,
            message: "queued dream was not dispatchable after runtime B connected",
          },
        );
      } finally {
        await terminatePeers(peers);
        await close();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("reviews a connected worker while an earlier waiting worker is disconnected, then that worker", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedCrossRuntimeDream(db);
      const queuedAt = new Date(Date.now() - 60_000);
      await db
        .update(agents)
        .set({ dreamingRequestedAt: null, shutdownRequestedAt: null, dreamingQueuedAt: queuedAt })
        .where(eq(agents.id, fixture.workerAId));
      const workerA = await agentRow(db, fixture.workerAId);
      await handleRuntimeSocketClosed(fixture.runtimeA.runtimeId);

      expect(await agentRow(db, fixture.workerAId)).toMatchObject({
        state: "unknown",
        dreamingQueuedAt: queuedAt,
      });
      expect((await agentRow(db, fixture.workerBId)).dreamingRequestedAt).not.toBeNull();

      await reconnectRuntimeA(db, fixture.runtimeA.runtimeId, [
        {
          agentId: String(workerA.id),
          state: "idle",
          pid: 4500,
          executionGeneration: workerA.executionGeneration,
          spawnIncarnationId: must(workerA.turnIncarnationId, "worker A incarnation"),
        },
      ]);
      await dispatchNextWorkerDreamWithRuntimeAuthority(db, fixture.taskId);
      expect((await agentRow(db, workerA.id)).dreamingQueuedAt).toEqual(queuedAt);

      // B's review ends.
      await db
        .update(agents)
        .set({ dreamingRequestedAt: null, lastDreamCompletedAt: new Date() })
        .where(eq(agents.id, fixture.workerBId));
      await dispatchNextWorkerDreamWithRuntimeAuthority(db, fixture.taskId);
      expect(await agentRow(db, workerA.id)).toMatchObject({
        dreamingQueuedAt: null,
        dreamingRequestedAt: expect.any(Date) as Date,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses runtime A authority before the claim, so the regression cannot consume B's queue marker", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer();
    const peers: WebSocket[] = [];
    try {
      const fixture = await seedCrossRuntimeDream(db);
      await db
        .update(agents)
        .set({ state: "unknown", dreamingRequestedAt: null, shutdownRequestedAt: null })
        .where(eq(agents.id, fixture.workerAId));
      const sessionA = await connectRuntime(
        port,
        fixture.runtimeA.runtimeId,
        fixture.runtimeA.apiKey,
      );
      const sessionB = await connectRuntime(
        port,
        fixture.runtimeB.runtimeId,
        fixture.runtimeB.apiKey,
      );
      peers.push(sessionA.ws, sessionB.ws);
      await waitForAuthority(db, fixture.runtimeA.runtimeId, sessionA.connectionId);
      await waitForAuthority(db, fixture.runtimeB.runtimeId, sessionB.connectionId);

      await dispatchNextWorkerDream(
        db,
        fixture.taskId,
        sessionAuthority(fixture.runtimeA.runtimeId, sessionA.connectionId, 1),
      );

      const workerB = must(
        (await db.select().from(agents).where(eq(agents.id, fixture.workerBId)).limit(1))[0],
        "worker B after refused A-authority dispatch",
      );
      expect(workerB.dreamingQueuedAt).not.toBeNull();
      expect(workerB.dreamingRequestedAt).toBeNull();
      expect(workerB.shutdownRequestedAt).toBeNull();
      expect(
        sessionB.commands.some(
          (command) =>
            command.type === "SendInput" && command.agentId === String(fixture.workerBId),
        ),
      ).toBe(false);
    } finally {
      await terminatePeers(peers);
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("retains B's pending dream and marker when B rejects its delivery", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer();
    const peers: WebSocket[] = [];
    try {
      const fixture = await seedCrossRuntimeDream(db);
      await db
        .update(agents)
        .set({ state: "unknown", dreamingRequestedAt: null, shutdownRequestedAt: null })
        .where(eq(agents.id, fixture.workerAId));
      const before = must(
        (await db.select().from(agents).where(eq(agents.id, fixture.workerBId)).limit(1))[0],
        "worker B before rejected dispatch",
      );
      const sessionB = await connectRuntime(
        port,
        fixture.runtimeB.runtimeId,
        fixture.runtimeB.apiKey,
        { rejectSendInput: true },
      );
      peers.push(sessionB.ws);
      await waitForAuthority(db, fixture.runtimeB.runtimeId, sessionB.connectionId);

      await dispatchNextWorkerDreamWithRuntimeAuthority(db, fixture.taskId);
      await drainPendingInputsForRuntime(db, fixture.runtimeB.runtimeId);

      await waitFor(
        () =>
          sessionB.commands.some(
            (command) =>
              command.type === "SendInput" && command.agentId === String(fixture.workerBId),
          ),
        { timeout: 2_000, message: "runtime B never received the rejected dream command" },
      );
      const after = must(
        (await db.select().from(agents).where(eq(agents.id, fixture.workerBId)).limit(1))[0],
        "worker B after rejected dispatch",
      );
      expect(before.dreamingQueuedAt).not.toBeNull();
      expect(after.dreamingQueuedAt).toBeNull();
      expect(after.dreamingRequestedAt).not.toBeNull();
      expect(after.shutdownRequestedAt).not.toBeNull();
      // The rejection ACK releases the claim after B has received the command.
      const pending = await waitFor(
        async () => {
          const [row] = await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.targetAgentId, fixture.workerBId));
          return row?.dispatchClaimedAt === null ? row : null;
        },
        { timeout: 2_000, message: "B's rejection never released the dream claim" },
      );
      expect(pending.dispatchGuard?.kind).toBe("dream");
    } finally {
      await terminatePeers(peers);
      await close();
      await destroyTestDatabase(pglite);
    }
  });
});
