import { getColumns } from "drizzle-orm";
import { runtimeStateStreamCursors } from "@/server/db/schema";
import type { RawData as WsRawData } from "ws";
/**
 * Withholding an ack must actually lead to redelivery, and the redelivery must
 * terminate.
 *
 * Refusing the receipt is only half a mechanism. The runtime keeps exactly one
 * durable frame in flight and advances its outbox only on `signalAck`
 * (`runtime/src/ws_client/mod.rs`), with no retransmit timer while the socket is
 * healthy — so a control plane that simply declines to ack stalls that runtime's
 * entire durable stream instead of getting the frame again. Redelivery happens
 * at reconnect, which is why the handler also invalidates the socket.
 *
 * That leaves a second trap, and it is the one this file exists for. The
 * outbox advances its `state_sequence_high_water` on *append*, not on ack, so
 * the reconnect's `ActiveAgents` snapshot carries a high-water that already
 * covers the unacked frame. Install that as the stream cursor and the replayed
 * frame arrives *below* it. If a below-cursor frame were refused as "not
 * applied", the reconnect loop would never converge: refuse, reconnect, refuse.
 * It is acknowledged as `sequence_superseded` instead — the snapshot already
 * carries the fact, so the frame is genuinely obsolete.
 *
 * Sequence under test:
 *
 *   connect → idle frame → owner CAS lost → no ack, socket closed
 *   reconnect → ActiveAgents (high-water covers the frame) → same frame replayed
 *   → acked → stream moves on
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "../helpers/runtime-test-websocket";
import { eq } from "drizzle-orm";
import { agents, runtimeSignalReceipts, runtimes } from "@/server/db/schema";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { waitFor } from "../helpers/assert";
import { createTestRuntime, seedWorkflowWithTwoAgents } from "../helpers/runtime-fixtures";
import { activeAgentsSignal, signalEnvelope } from "../helpers/runtime-signal";
import { startRuntimeWsTestServer } from "../helpers/runtime-ws-server";
import { seedAgentLifecycleProjection } from "../helpers/lifecycle";

/** While true, every owner CAS loses — the permanent-conflict shape. */
let conflictEveryCas = false;

vi.mock("@/server/runtime/signals/lifecycle", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/runtime/signals/lifecycle")>();
  return {
    ...actual,
    appendRuntimeAgentLifecycleWithMutations: async (
      ...args: Parameters<typeof actual.appendRuntimeAgentLifecycleWithMutations>
    ) => {
      const [, input] = args;
      const mutations = input.ownerMutations;
      const first = mutations[0];
      if (conflictEveryCas && first !== undefined) {
        const { TaskOwnerMutationConflictError } =
          await import("@/server/task-state/owner-mutations");
        throw new TaskOwnerMutationConflictError(first, input.taskId);
      }
      return actual.appendRuntimeAgentLifecycleWithMutations(...args);
    },
  };
});

const CLAUDE_OPUS = [
  { id: "claude" as const, name: "Claude", models: [{ efforts: [], id: "opus" }] },
];
const STREAM_EPOCH = "30000000-0000-4000-8000-000000000001";
const SPAWN_INCARNATION = "30000000-0000-4000-8000-000000000002";
const IDLE_SIGNAL_ID = "30000000-0000-4000-8000-000000000003";
const IDLE_SEQUENCE = 7;

interface Peer {
  ws: WebSocket;
  connectionId: string;
  acked: string[];
  closed: () => boolean;
}

const openPeers: Peer[] = [];

beforeEach(() => {
  resetRuntimeConnectionsForTests();
  conflictEveryCas = false;
  openPeers.length = 0;
  process.env.VITEST = "true";
});

afterEach(() => {
  for (const peer of openPeers.splice(0)) {
    try {
      peer.ws.terminate();
    } catch {
      // Already gone; teardown must not mask the real failure.
    }
  }
  vi.restoreAllMocks();
});

function rawToUtf8(raw: WsRawData): string {
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  return Buffer.from(raw).toString("utf8");
}

async function openPeer(port: number): Promise<Peer> {
  const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/runtime`);
  const acked: string[] = [];
  let closed = false;
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => {
      resolve();
    });
    ws.once("error", reject);
  });
  ws.on("error", () => undefined);
  ws.on("close", () => {
    closed = true;
  });
  ws.on("message", (raw: WsRawData) => {
    const parsed = JSON.parse(rawToUtf8(raw)) as { kind?: string; signalId?: string };
    if (parsed.kind === "signalAck" && parsed.signalId) acked.push(parsed.signalId);
  });
  const peer: Peer = { ws, connectionId: crypto.randomUUID(), acked, closed: () => closed };
  openPeers.push(peer);
  return peer;
}

function sendHandshake(peer: Peer, runtimeId: string, apiKey: string): void {
  peer.ws.send(
    JSON.stringify(
      signalEnvelope({
        type: "Handshake",
        store: { encrypted: false, tokenKid: null },
        connectionId: peer.connectionId,
        runtimeId,
        apiKey,
        version: "test",
        availableAdapters: CLAUDE_OPUS,
        capabilities: [],
      }),
    ),
  );
}

/**
 * The snapshot a reconnecting runtime sends. `stateSequenceHighWater` mirrors
 * the outbox, which advances on append — so it legitimately covers frames that
 * were emitted and never acknowledged.
 */
function sendActiveAgents(peer: Peer, agentId: number, highWater: number): void {
  peer.ws.send(
    JSON.stringify(
      signalEnvelope(
        activeAgentsSignal(
          [
            {
              agentId: String(agentId),
              executionGeneration: 0,
              spawnIncarnationId: SPAWN_INCARNATION,
              turnEpoch: 1,
              state: "working" as const,
              pid: 4242,
            },
          ],
          peer.connectionId,
          { streamEpoch: STREAM_EPOCH, stateSequenceHighWater: highWater },
        ),
      ),
    ),
  );
}

function sendIdle(peer: Peer, agentId: number): void {
  peer.ws.send(
    JSON.stringify({
      v: RUNTIME_PROTOCOL_VERSION,
      kind: "signal",
      signalId: IDLE_SIGNAL_ID,
      signal: {
        type: "AgentStateChanged",
        streamEpoch: STREAM_EPOCH,
        stateSequence: IDLE_SEQUENCE,
        agentId: String(agentId),
        executionGeneration: 0,
        spawnIncarnationId: SPAWN_INCARNATION,
        turnEpoch: 1,
        state: { newState: "idle" },
      },
    }),
  );
}

async function seedFixture(db: TestDb) {
  const accountId = crypto.randomUUID();
  const { runtimeId, apiKey } = await createTestRuntime(db, {
    accountId: accountId,
    availableAdapters: CLAUDE_OPUS,
  });
  const seeded = await seedWorkflowWithTwoAgents(db, {
    workerRuntimeId: runtimeId,
    coordinatorRuntimeId: runtimeId,
  });
  await db.update(runtimes).set({ accountId: seeded.accountId }).where(eq(runtimes.id, runtimeId));
  await db
    .update(agents)
    .set({
      state: "working",
      pid: 4242,
      turnIncarnationId: SPAWN_INCARNATION,
      turnEpoch: 1,
      resumeNudgePending: false,
    })
    .where(eq(agents.runtimeId, runtimeId));
  await seedAgentLifecycleProjection(db, seeded.coordinatorAgentId);
  await seedAgentLifecycleProjection(db, seeded.workerAgentId);
  return { runtimeId, apiKey, ...seeded };
}

describe("an unapplied ordered state signal is redelivered, and the loop terminates", () => {
  it("withholds the ack, closes the socket, and acknowledges the replay after reconnect", async () => {
    const testDb = await createTestDatabase();
    const { db } = testDb;
    // The replayed frame must actually reach the handler. A connection-level
    // gate used to swallow it for being at-or-below the socket's high-water,
    // which produced no receipt and therefore no ack — the same stall in a
    // different layer. Observing arrival keeps that regression visible.
    const seen: string[] = [];
    const server = await startRuntimeWsTestServer({
      observeSignal: (signal, ctx) => {
        seen.push(`${signal.type}:${ctx.signalId}`);
      },
    });
    try {
      const fixture = await seedFixture(db);
      const agentId = fixture.coordinatorAgentId;

      // --- first connection: the frame cannot be applied -------------------
      const first = await openPeer(server.port);
      sendHandshake(first, fixture.runtimeId, fixture.apiKey);
      sendActiveAgents(first, agentId, 0);
      await waitFor(
        async () => {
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
            .where(eq(runtimes.id, fixture.runtimeId));
          return runtime?.epoch === STREAM_EPOCH;
        },
        { message: "stream epoch installed" },
      );

      conflictEveryCas = true;
      sendIdle(first, agentId);

      // The socket is closed rather than left healthy, because a healthy socket
      // would sit on this frame forever with no retransmit.
      await waitFor(() => Promise.resolve(first.closed()), { message: "socket invalidated" });
      expect(first.acked).not.toContain(IDLE_SIGNAL_ID);
      const [pending] = await db
        .select()
        .from(runtimeSignalReceipts)
        .where(eq(runtimeSignalReceipts.signalId, IDLE_SIGNAL_ID));
      expect(pending).toBeUndefined();

      // --- reconnect: the snapshot carries the frame's own sequence ---------
      conflictEveryCas = false;
      const second = await openPeer(server.port);
      sendHandshake(second, fixture.runtimeId, fixture.apiKey);
      await waitFor(
        async () => {
          const [runtime] = await db
            .select()
            .from(runtimes)
            .where(eq(runtimes.id, fixture.runtimeId));
          return runtime?.activeConnectionId === second.connectionId;
        },
        { message: "replacement session took over" },
      );
      sendActiveAgents(second, agentId, IDLE_SEQUENCE);
      await waitFor(
        async () => {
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
            .where(eq(runtimes.id, fixture.runtimeId));
          return runtime?.sequence === IDLE_SEQUENCE;
        },
        { message: "snapshot high-water installed" },
      );

      // The runtime replays the head of its outbox: the same signal id.
      sendIdle(second, agentId);

      // It is at the installed cursor now, so it can never apply — and it is
      // acknowledged for exactly that reason. Refusing it here is what would
      // turn the reconnect into an infinite loop.
      await waitFor(() => Promise.resolve(second.acked.includes(IDLE_SIGNAL_ID)), {
        message: "replayed frame acknowledged",
      });
      expect(seen.filter((entry) => entry.startsWith("AgentStateChanged"))).toHaveLength(2);
    } finally {
      for (const peer of openPeers) peer.ws.terminate();
      await server.close();
      await destroyTestDatabase(testDb.pglite);
    }
  });
});
