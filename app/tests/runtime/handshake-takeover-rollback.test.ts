import { pauseAdmissionTransaction } from "../helpers/runtime-admission";
import type { RawData as WsRawData } from "ws";
/**
 * A takeover whose socket closes before local installation must clear its own
 * durable authority. Cleanup matches the connection id and sequence so a newer
 * installed session stays connected and routable.
 * PGlite covers the committed-state interleaving between transaction and install.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "../helpers/runtime-test-websocket";
import { eq } from "drizzle-orm";
import { runtimes } from "@/server/db/schema";
import {
  getConnectedRuntimeIds,
  isRuntimeConnected,
  resetRuntimeConnectionsForTests,
} from "@/server/runtime/connection";
import { sendRuntimeCommand, stopAgentCommand } from "@/server/runtime/commands";
import {
  controlPlaneToRuntimeMessageSchema,
  RUNTIME_PROTOCOL_VERSION,
} from "@/server/runtime/protocol";
import { setTestDb } from "@/server/db/client";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { must, waitFor } from "../helpers/assert";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { signalEnvelope, TEST_RUNTIME_INSTANCE_ID } from "../helpers/runtime-signal";
import { startRuntimeWsTestServer } from "../helpers/runtime-ws-server";
import { makeGate } from "../helpers/db-gate";

beforeEach(() => {
  resetRuntimeConnectionsForTests();
  process.env.VITEST = "true";
  openPeers.length = 0;
});

const CLAUDE_OPUS = [
  { id: "claude" as const, name: "Claude", models: [{ efforts: [], id: "opus" }] },
];

interface Peer {
  ws: WebSocket;
  connectionId: string;
  commands: string[];
  everClosed: () => boolean;
}

function rawToUtf8(raw: WsRawData): string {
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  return Buffer.from(raw).toString("utf8");
}

/**
 * Every peer opened during a test, so `finally` can terminate them BEFORE
 * closing the server.
 *
 * `http.Server#close()` waits for open connections, and an upgraded WebSocket
 * is one. If an assertion throws before the test's own `ws.close()` line, the
 * cleanup hangs and vitest reports a 60s timeout INSTEAD of the assertion —
 * turning a precise failure into an uninformative one.
 */
const openPeers: Peer[] = [];

function terminateOpenPeers(): void {
  for (const peer of openPeers.splice(0)) peer.ws.terminate();
}

async function openPeer(port: number): Promise<Peer> {
  const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/runtime`);
  const commands: string[] = [];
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
    const parsed = controlPlaneToRuntimeMessageSchema.safeParse(JSON.parse(rawToUtf8(raw)));
    if (!parsed.success) return;
    commands.push(parsed.data.command.type);
    ws.send(
      JSON.stringify({
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: parsed.data.commandId,
        accepted: true,
      }),
    );
  });
  const peer = { ws, connectionId: crypto.randomUUID(), commands, everClosed: () => closed };
  openPeers.push(peer);
  return peer;
}

function sendHandshake(peer: Peer, runtimeId: string, apiKey: string): void {
  peer.ws.send(
    JSON.stringify(
      signalEnvelope({
        type: "Handshake",
        store: { encrypted: false, tokenKid: null },
        instanceId: TEST_RUNTIME_INSTANCE_ID,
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

async function readRuntime(db: TestDb, runtimeId: string) {
  return must(
    (await db.select().from(runtimes).where(eq(runtimes.id, runtimeId)).limit(1))[0],
    "runtime row",
  );
}

/**
 * Kill a peer's transport hard and wait until the client side is CLOSED.
 *
 * `terminate()` rather than `close()`: the server must observe a non-OPEN
 * socket before the gated handshake resumes, and a graceful close waits on a
 * round trip that the parked handshake is not servicing.
 */
async function killPeer(peer: Peer): Promise<void> {
  peer.ws.terminate();
  await waitFor(() => peer.ws.readyState === WebSocket.CLOSED, {
    message: "peer socket never reached CLOSED",
  });
}

/** Pause after the proof transaction commits, before local installation. */
function pauseAfterTakeover(db: TestDb, gate: ReturnType<typeof makeGate>): TestDb {
  return pauseAdmissionTransaction(db, gate, "after");
}

describe("post-CAS rollback of an abandoned handshake takeover", () => {
  it.each([false, true])(
    "clears an abandoned takeover and keeps its sequence monotonic, contention=%s",
    async (contention) => {
      const { db, pglite } = await createTestDatabase();
      const transportClosed = Promise.withResolvers<undefined>();
      const { port, close, settle } = await startRuntimeWsTestServer({
        afterTransportClosed: () => {
          transportClosed.resolve(undefined);
        },
      });
      const gate = makeGate();
      try {
        const { runtimeId, apiKey } = await createTestRuntime(db, {
          accountId: crypto.randomUUID(),
          availableAdapters: CLAUDE_OPUS,
        });
        const usageProbeBlockedAt = new Date("2030-01-02T09:00:00Z");
        await db.update(runtimes).set({ usageProbeBlockedAt }).where(eq(runtimes.id, runtimeId));

        const peerA = await openPeer(port);
        setTestDb(pauseAfterTakeover(db, gate));
        sendHandshake(peerA, runtimeId, apiKey);
        await gate.reached;
        setTestDb(db);

        // The seam itself: durably authoritative, nothing installed locally.
        const won = await readRuntime(db, runtimeId);
        expect(won.status).toBe("connected");
        expect(won.activeConnectionId).toBe(peerA.connectionId);
        expect(isRuntimeConnected(runtimeId)).toBe(false);
        const seqAtWin = won.activeConnectionSeq;

        await killPeer(peerA);
        await transportClosed.promise;
        const cleanup = contention
          ? vi
              .spyOn(db, "transaction")
              .mockRejectedValueOnce(
                Object.assign(new Error("cleanup lock timeout"), { code: "55P03" }),
              )
          : null;
        try {
          gate.release();
          await settle();
          if (cleanup) expect(cleanup).toHaveBeenCalledTimes(2);
        } finally {
          cleanup?.mockRestore();
        }

        expect(gate.wasReached()).toBe(true);
        const final = await readRuntime(db, runtimeId);
        expect(final.status).toBe("disconnected");
        expect(final.activeConnectionId).toBeNull();
        // Monotonicity is load-bearing: resetting the sequence would let a
        // delayed stale handshake win a later CAS.
        expect(final.activeConnectionSeq).toBe(seqAtWin);
        // Only a session that reaches readiness lifts the usage-probe block.
        expect(final.usageProbeBlockedAt).toEqual(usageProbeBlockedAt);
        expect(isRuntimeConnected(runtimeId)).toBe(false);
        expect(getConnectedRuntimeIds()).not.toContain(runtimeId);
      } finally {
        gate.release();
        terminateOpenPeers();
        setTestDb(db);
        await close();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("does not clear a newer session that took over while the abandoned one was parked", async () => {
    const { db, pglite } = await createTestDatabase();
    const transportClosed = Promise.withResolvers<undefined>();
    const { port, close, settle } = await startRuntimeWsTestServer({
      afterTransportClosed: () => {
        transportClosed.resolve(undefined);
      },
    });
    const gate = makeGate();
    try {
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: crypto.randomUUID(),
        availableAdapters: CLAUDE_OPUS,
      });

      const peerA = await openPeer(port);
      const peerB = await openPeer(port);

      setTestDb(pauseAfterTakeover(db, gate));
      sendHandshake(peerA, runtimeId, apiKey);
      await gate.reached;
      setTestDb(db);

      // A won durably, then dies before installing.
      await killPeer(peerA);
      await transportClosed.promise;

      // B completes a whole handshake and installs while A is still parked.
      sendHandshake(peerB, runtimeId, apiKey);
      await waitFor(
        async () => (await readRuntime(db, runtimeId)).activeConnectionId === peerB.connectionId,
        { message: "B never took durable authority" },
      );
      await waitFor(() => isRuntimeConnected(runtimeId), { message: "B never installed locally" });
      const afterB = await readRuntime(db, runtimeId);

      // Now A's rollback runs. Fenced on A's connection id AND sequence, both
      // of which B has already overwritten, so it must match zero rows.
      gate.release();
      await settle();

      expect(gate.wasReached()).toBe(true);
      const final = await readRuntime(db, runtimeId);
      expect(final.status).toBe("connected");
      expect(final.activeConnectionId).toBe(peerB.connectionId);
      expect(final.activeConnectionSeq).toBe(afterB.activeConnectionSeq);

      expect(isRuntimeConnected(runtimeId)).toBe(true);
      expect(peerB.ws.readyState).toBe(WebSocket.OPEN);
      // Never closed at any point, not merely open when sampled.
      expect(peerB.everClosed()).toBe(false);

      // Local ownership is a working route, not just a map entry.
      const ack = await sendRuntimeCommand(
        runtimeId,
        stopAgentCommand(
          "1",
          "post-rollback probe",
          true,
          0,
          "550e8400-e29b-41d4-a716-446655440000",
        ),
        5_000,
      );
      expect(ack.accepted).toBe(true);
      expect(peerB.commands).toContain("StopAgent");
      expect(peerA.commands).toHaveLength(0);

      peerB.ws.close();
    } finally {
      gate.release();
      terminateOpenPeers();
      setTestDb(db);
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("an ordinary handshake installs, stays connected and stays routable", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close, settle } = await startRuntimeWsTestServer();
    try {
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: crypto.randomUUID(),
        availableAdapters: CLAUDE_OPUS,
      });

      const peer = await openPeer(port);
      sendHandshake(peer, runtimeId, apiKey);
      await waitFor(
        async () => (await readRuntime(db, runtimeId)).activeConnectionId === peer.connectionId,
        { message: "handshake never took authority" },
      );
      await settle();

      const row = await readRuntime(db, runtimeId);
      expect(row.status).toBe("connected");
      expect(row.activeConnectionId).toBe(peer.connectionId);
      expect(isRuntimeConnected(runtimeId)).toBe(true);
      expect(peer.everClosed()).toBe(false);

      const ack = await sendRuntimeCommand(
        runtimeId,
        stopAgentCommand("1", "happy-path probe", true, 0, "550e8400-e29b-41d4-a716-446655440000"),
        5_000,
      );
      expect(ack.accepted).toBe(true);
      expect(peer.commands).toContain("StopAgent");

      peer.ws.close();
    } finally {
      terminateOpenPeers();
      await close();
      await destroyTestDatabase(pglite);
    }
  });
});
