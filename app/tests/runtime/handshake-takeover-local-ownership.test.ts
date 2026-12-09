import { pauseAdmissionTransaction } from "../helpers/runtime-admission";
import type { RawData as WsRawData } from "ws";
/**
 * Proof verification and the durable takeover commit precede local installation.
 * Newer admission ordinals reject stale proofs. The local connection-sequence
 * guard refuses a delayed installer after a newer session takes authority.
 * Every winner must remain reachable through its real WebSocket.
 *
 * PGlite tests committed-state interleavings. Concurrent row-lock behavior lives
 * in the Postgres session-authority tests.
 */
import { beforeEach, describe, expect, it } from "vitest";
import WebSocket from "../helpers/runtime-test-websocket";
import { eq } from "drizzle-orm";
import { runtimes } from "@/server/db/schema";
import { isRuntimeConnected, resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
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
});

const CLAUDE_OPUS = [
  { id: "claude" as const, name: "Claude", models: [{ efforts: [], id: "opus" }] },
];

interface Peer {
  ws: WebSocket;
  connectionId: string;
  /** Commands this peer actually received on its wire. */
  commands: string[];
  /** True if this socket ever observed a close event. */
  everClosed: () => boolean;
}

function rawToUtf8(raw: WsRawData): string {
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  return Buffer.from(raw).toString("utf8");
}

/** Open a socket and start recording, but do NOT send the handshake yet. */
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
  return { ws, connectionId: crypto.randomUUID(), commands, everClosed: () => closed };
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

describe("handshake takeover — local socket ownership", () => {
  it("keeps the newer session routable when an older proof arrives late", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close, settle } = await startRuntimeWsTestServer();
    const gate = makeGate();
    try {
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: crypto.randomUUID(),
        availableAdapters: CLAUDE_OPUS,
      });

      const peerA = await openPeer(port);
      const peerB = await openPeer(port);

      // Pause A before its proof-verification transaction opens.
      setTestDb(pauseAdmissionTransaction(db, gate, "before"));
      sendHandshake(peerA, runtimeId, apiKey);
      await gate.reached;

      // B stages a newer ordinal and installs before A verifies its proof.
      setTestDb(db);
      sendHandshake(peerB, runtimeId, apiKey);
      await waitFor(
        async () => (await readRuntime(db, runtimeId)).activeConnectionId === peerB.connectionId,
        { message: "B never took durable authority" },
      );
      const afterB = await readRuntime(db, runtimeId);
      expect(peerB.everClosed()).toBe(false);

      gate.release();
      await settle();

      expect(gate.wasReached()).toBe(true);

      // Durable state retains the newer connection and sequence.
      const final = await readRuntime(db, runtimeId);
      expect(final.activeConnectionId).toBe(peerB.connectionId);
      expect(final.activeConnectionSeq).toBe(afterB.activeConnectionSeq);

      // Local state: B owns the runtime and its socket is still open. Under the
      // old ordering both of these were false — A closed B's socket on its way
      // to losing, leaving the map empty.
      expect(isRuntimeConnected(runtimeId)).toBe(true);
      expect(peerB.ws.readyState).toBe(WebSocket.OPEN);
      // B was never closed at any point, not merely reopened.
      expect(peerB.everClosed()).toBe(false);

      // The stale proof closes its own socket.
      await waitFor(() => peerA.ws.readyState === WebSocket.CLOSED, {
        message: "losing handshake A never closed its own socket",
      });

      // The assertion that matters: local ownership is a working ROUTE, not
      // just a map entry. This is precisely what the bug destroyed.
      const ack = await sendRuntimeCommand(
        runtimeId,
        stopAgentCommand(
          "1",
          "post-interleaving probe",
          true,
          0,
          "550e8400-e29b-41d4-a716-446655440000",
        ),
        5_000,
      );
      expect(ack.accepted).toBe(true);
      expect(peerB.commands).toContain("StopAgent");
      expect(peerA.commands).toHaveLength(0);

      peerA.ws.terminate();
      peerB.ws.terminate();
    } finally {
      gate.release();
      setTestDb(db);
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  /**
   * Isolates the high-water `activeSeqByRuntimeId` guard, which the test above
   * does NOT depend on: with the shipped ordering, a losing handshake returns
   * before `acceptHandshake` is ever called, so the guard never runs.
   *
   * The guard's own race is a slow WINNER: A wins its CAS, then B allocates,
   * wins, and installs while A is still between its CAS and its install.
   * Without the guard, A's later install clobbers the newer B.
   */
  it("refuses to install a winning-but-overtaken handshake over a newer installed one", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close, settle } = await startRuntimeWsTestServer();
    const gate = makeGate();
    try {
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: crypto.randomUUID(),
        availableAdapters: CLAUDE_OPUS,
      });

      const peerA = await openPeer(port);
      const peerB = await openPeer(port);

      // Pause A AFTER its takeover CAS commits (A genuinely won at the time)
      // but before it installs locally.
      setTestDb(pauseAdmissionTransaction(db, gate, "after"));
      sendHandshake(peerA, runtimeId, apiKey);
      await gate.reached;

      setTestDb(db);
      sendHandshake(peerB, runtimeId, apiKey);
      await waitFor(
        async () => (await readRuntime(db, runtimeId)).activeConnectionId === peerB.connectionId,
        { message: "B never took durable authority" },
      );

      gate.release();
      await settle();

      expect(gate.wasReached()).toBe(true);
      // A holds a stale seq; its install must be refused rather than clobbering B.
      expect(isRuntimeConnected(runtimeId)).toBe(true);
      expect(peerB.ws.readyState).toBe(WebSocket.OPEN);
      expect(peerB.everClosed()).toBe(false);

      const ack = await sendRuntimeCommand(
        runtimeId,
        stopAgentCommand(
          "1",
          "overtaken-winner probe",
          true,
          0,
          "550e8400-e29b-41d4-a716-446655440000",
        ),
        5_000,
      );
      expect(ack.accepted).toBe(true);
      expect(peerB.commands).toContain("StopAgent");
      expect(peerA.commands).toHaveLength(0);

      peerA.ws.terminate();
      peerB.ws.terminate();
    } finally {
      gate.release();
      setTestDb(db);
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("sequential A then B: B ends authoritative and open, A closed, commands route to B", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close, settle } = await startRuntimeWsTestServer();
    try {
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: crypto.randomUUID(),
        availableAdapters: CLAUDE_OPUS,
      });

      const peerA = await openPeer(port);
      sendHandshake(peerA, runtimeId, apiKey);
      await waitFor(
        async () => (await readRuntime(db, runtimeId)).activeConnectionId === peerA.connectionId,
        { message: "A never took authority" },
      );
      expect(isRuntimeConnected(runtimeId)).toBe(true);
      const afterA = await readRuntime(db, runtimeId);

      const peerB = await openPeer(port);
      sendHandshake(peerB, runtimeId, apiKey);
      await waitFor(
        async () => (await readRuntime(db, runtimeId)).activeConnectionId === peerB.connectionId,
        { message: "B never took authority" },
      );
      await settle();

      const final = await readRuntime(db, runtimeId);
      expect(final.activeConnectionId).toBe(peerB.connectionId);
      expect(Number(final.activeConnectionSeq)).toBeGreaterThan(Number(afterA.activeConnectionSeq));
      expect(isRuntimeConnected(runtimeId)).toBe(true);
      expect(peerB.ws.readyState).toBe(WebSocket.OPEN);
      await waitFor(() => peerA.ws.readyState === WebSocket.CLOSED, {
        message: "replaced socket A was never closed",
      });

      const ack = await sendRuntimeCommand(
        runtimeId,
        stopAgentCommand("1", "sequential probe", true, 0, "550e8400-e29b-41d4-a716-446655440000"),
        5_000,
      );
      expect(ack.accepted).toBe(true);
      expect(peerB.commands).toContain("StopAgent");
      expect(peerA.commands).toHaveLength(0);

      peerA.ws.terminate();
      peerB.ws.terminate();
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });
});
