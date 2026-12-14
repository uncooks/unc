import type { RawData as WsRawData } from "ws";
/**
 * `PtyOutput` has its own lane on the runtime socket.
 *
 * Terminal output is the highest-volume signal on the wire and the only one
 * with no durable effect. On 2026-08-31 a `FOR SHARE` taken while handling one
 * chunk deadlocked against the spawn path's `FOR UPDATE` on the same agent row,
 * and because every inbound message shared one chain whose rejection is fatal,
 * a transient serialization failure on a display frame dropped the whole
 * runtime WebSocket — every agent on that runtime with it.
 *
 * Three properties pin the lane:
 *
 * 1. A failure while handling a chunk is dropped, never fatal.
 * 2. A durable signal does not wait behind a slow chunk.
 * 3. Chunks stay in order: the lane is one serialized chain.
 * 4. A buffered chunk waits for admission proof to install identity.
 *
 * Property 4 is the one that bites back: an unconditional independent lane
 * passes the first three and then disconnects healthy runtimes that reconnect
 * while someone is watching a terminal, because the Rust client sends
 * Handshake, ActiveAgents, and live output back to back.
 *
 * `observeSignal` runs BEFORE the production handler, so it proves a frame
 * started, never that it finished. Durable completion is asserted through the
 * `signalAck` the control plane only sends once the receipt is `completed`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "../helpers/runtime-test-websocket";
import { eq } from "drizzle-orm";
import { runtimes } from "@/server/db/schema";
import { isRuntimeConnected, resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import { type RuntimeSignal } from "@/server/runtime/protocol";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { waitFor } from "../helpers/assert";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { signalEnvelope } from "../helpers/runtime-signal";
import { socketCheckpoint, startRuntimeWsTestServer } from "../helpers/runtime-ws-server";

const CLAUDE = [{ id: "claude" as const, name: "Claude", models: [{ efforts: [], id: "opus" }] }];

beforeEach(() => {
  resetRuntimeConnectionsForTests();
  vi.clearAllMocks();
  process.env.VITEST = "true";
});

const sockets: WebSocket[] = [];

function terminateSockets(): void {
  for (const ws of sockets.splice(0)) {
    try {
      ws.terminate();
    } catch {
      // Already gone; teardown must not mask the real failure.
    }
  }
}

function rawToUtf8(raw: WsRawData): string {
  if (typeof raw === "string") return raw;
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  return Buffer.from(raw).toString("utf8");
}

interface Peer {
  ws: WebSocket;
  /** signalIds the control plane has acknowledged — a completed receipt. */
  acked: string[];
}

async function openSocket(port: number): Promise<Peer> {
  const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/runtime`);
  sockets.push(ws);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => {
      resolve();
    });
    ws.once("error", reject);
  });
  ws.on("error", () => undefined);
  const acked: string[] = [];
  ws.on("message", (raw: WsRawData) => {
    const value = JSON.parse(rawToUtf8(raw)) as { kind?: string; signalId?: string };
    if (value.kind === "signalAck" && value.signalId) acked.push(value.signalId);
  });
  return { ws, acked };
}

/** A durable signal whose completion is observable through its ACK. */
function durableFrame(signalId: string): string {
  return JSON.stringify(signalEnvelope({ type: "AuthComplete", adapterType: "claude" }, signalId));
}

function handshake(ws: WebSocket, runtimeId: string, apiKey: string, connectionId: string): void {
  ws.send(
    JSON.stringify(
      signalEnvelope({
        type: "Handshake",
        store: { encrypted: false, tokenKid: null },
        connectionId,
        runtimeId,
        apiKey,
        version: "test",
        availableAdapters: CLAUDE,
        capabilities: [],
      }),
    ),
  );
}

function ptyFrame(agentId: string, data: string): string {
  return JSON.stringify(
    signalEnvelope({
      type: "PtyOutput",
      agentId,
      executionGeneration: 0,
      spawnIncarnationId: crypto.randomUUID(),
      data,
    }),
  );
}

async function waitForAuthority(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  runtimeId: string,
  connectionId: string,
): Promise<void> {
  await waitFor(
    async () =>
      (await db.select().from(runtimes).where(eq(runtimes.id, runtimeId)))[0]
        ?.activeConnectionId === connectionId,
    { timeout: 5_000, message: "handshake did not install authority" },
  );
}

describe("PtyOutput lane on the runtime socket", () => {
  it("drops a chunk whose handler throws and keeps the socket serving everything else", async () => {
    const { db, pglite } = await createTestDatabase();
    const seen: string[] = [];
    const { port, close } = await startRuntimeWsTestServer({
      observeSignal: (signal: RuntimeSignal) => {
        seen.push(signal.type);
        if (signal.type === "PtyOutput") throw new Error("injected PTY handler failure");
      },
    });
    try {
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: crypto.randomUUID(),
        availableAdapters: CLAUDE,
      });
      const connectionId = crypto.randomUUID();
      const peer = await openSocket(port);
      let closed = false;
      peer.ws.on("close", () => {
        closed = true;
      });
      handshake(peer.ws, runtimeId, apiKey, connectionId);
      await waitForAuthority(db, runtimeId, connectionId);

      peer.ws.send(ptyFrame("1", "boom"));
      await waitFor(() => seen.includes("PtyOutput"), {
        timeout: 5_000,
        message: "PTY chunk was never handled",
      });

      // The socket survives the failed chunk and still carries durable work
      // through to a completed receipt.
      const durableSignalId = crypto.randomUUID();
      peer.ws.send(durableFrame(durableSignalId));
      await waitFor(() => peer.acked.includes(durableSignalId), {
        timeout: 5_000,
        message: "durable signal after the failed chunk was never acknowledged",
      });
      expect(closed).toBe(false);
      expect(peer.ws.readyState).toBe(WebSocket.OPEN);
      expect(isRuntimeConnected(runtimeId)).toBe(true);
      expect(
        (await db.select().from(runtimes).where(eq(runtimes.id, runtimeId)))[0]?.activeConnectionId,
      ).toBe(connectionId);
    } finally {
      terminateSockets();
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("completes a durable signal end to end while a chunk is still parked", async () => {
    const { db, pglite } = await createTestDatabase();
    const seen: string[] = [];
    let releasePty: () => void = () => undefined;
    const ptyParked = new Promise<void>((resolve) => {
      releasePty = resolve;
    });
    let ptyReached = false;
    const { port, close } = await startRuntimeWsTestServer({
      observeSignal: async (signal: RuntimeSignal) => {
        if (signal.type === "PtyOutput") {
          ptyReached = true;
          await ptyParked;
        }
        seen.push(signal.type);
      },
    });
    try {
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: crypto.randomUUID(),
        availableAdapters: CLAUDE,
      });
      const connectionId = crypto.randomUUID();
      const peer = await openSocket(port);
      handshake(peer.ws, runtimeId, apiKey, connectionId);
      await waitForAuthority(db, runtimeId, connectionId);

      peer.ws.send(ptyFrame("1", "slow"));
      await waitFor(() => ptyReached, { timeout: 5_000, message: "PTY chunk never started" });

      // The ACK is only sent once the receipt reads `completed`, so this is
      // the whole durable path finishing while the chunk is held. On the
      // shared chain it would sit behind the parked chunk until the timeout.
      const durableSignalId = crypto.randomUUID();
      peer.ws.send(durableFrame(durableSignalId));
      await waitFor(() => peer.acked.includes(durableSignalId), {
        timeout: 5_000,
        message: "durable signal queued behind the parked PTY chunk",
      });
      expect(seen).not.toContain("PtyOutput");

      releasePty();
      await waitFor(() => seen.includes("PtyOutput"), {
        timeout: 5_000,
        message: "released PTY chunk never completed",
      });
    } finally {
      releasePty();
      terminateSockets();
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps chunks in the order the runtime sent them", async () => {
    const { db, pglite } = await createTestDatabase();
    const started: string[] = [];
    const finished: string[] = [];
    let releaseFirst: () => void = () => undefined;
    const firstParked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const { port, close, settle } = await startRuntimeWsTestServer({
      observeSignal: async (signal: RuntimeSignal) => {
        if (signal.type !== "PtyOutput") return;
        started.push(signal.data);
        if (signal.data === "first") await firstParked;
        finished.push(signal.data);
      },
    });
    try {
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: crypto.randomUUID(),
        availableAdapters: CLAUDE,
      });
      const connectionId = crypto.randomUUID();
      const peer = await openSocket(port);
      handshake(peer.ws, runtimeId, apiKey, connectionId);
      await waitForAuthority(db, runtimeId, connectionId);

      peer.ws.send(ptyFrame("1", "first"));
      peer.ws.send(ptyFrame("1", "second"));
      await waitFor(() => started.includes("first"), {
        timeout: 5_000,
        message: "the first chunk never started",
      });
      // Terminal bytes reordered are terminal bytes corrupted. The second
      // chunk cannot start, let alone send, while the first is held.
      let settled = false;
      const completion = settle().then(() => {
        settled = true;
      });
      await socketCheckpoint(peer.ws);
      expect(settled).toBe(false);
      expect(started).toEqual(["first"]);

      releaseFirst();
      await completion;
      expect(settled).toBe(true);
      await waitFor(() => finished.length === 2, {
        timeout: 5_000,
        message: "both chunks did not complete",
      });
      expect(started).toEqual(["first", "second"]);
      expect(finished).toEqual(["first", "second"]);
    } finally {
      releaseFirst();
      terminateSockets();
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("holds a buffered chunk behind admission proof before installing identity", async () => {
    const { db, pglite } = await createTestDatabase();
    const seen: string[] = [];
    let releaseHandshake: () => void = () => undefined;
    const handshakeParked = new Promise<void>((resolve) => {
      releaseHandshake = resolve;
    });
    let proofSocket: import("ws").WebSocket | undefined;
    const { port, close } = await startRuntimeWsTestServer({
      observeAdmissionProof: async (_proof, _pending, ctx) => {
        proofSocket = ctx.ws;
        await handshakeParked;
      },
      observeSignal: (signal: RuntimeSignal) => {
        seen.push(signal.type);
      },
    });
    try {
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: crypto.randomUUID(),
        availableAdapters: CLAUDE,
      });
      const connectionId = crypto.randomUUID();
      const peer = await openSocket(port);
      let closed = false;
      peer.ws.on("close", () => {
        closed = true;
      });
      handshake(peer.ws, runtimeId, apiKey, connectionId);
      await waitFor(() => proofSocket !== undefined, {
        timeout: 5_000,
        message: "proof verification never started",
      });

      // The receiver can emit a buffered frame from the same transport read
      // after proof processing pauses further reads. Exercise that listener.
      if (!proofSocket) throw new Error("proof socket missing");
      proofSocket.emit("message", Buffer.from(ptyFrame("1", "mid-handshake")));
      await Promise.resolve();
      expect(seen).toEqual(["Handshake"]);
      expect(closed).toBe(false);

      releaseHandshake();
      await waitForAuthority(db, runtimeId, connectionId);
      await waitFor(() => seen.includes("PtyOutput"), {
        timeout: 5_000,
        message: "the held PTY chunk was never handled",
      });
      expect(seen).toEqual(["Handshake", "PtyOutput"]);
      expect(closed).toBe(false);
      expect(peer.ws.readyState).toBe(WebSocket.OPEN);
      expect(isRuntimeConnected(runtimeId)).toBe(true);
    } finally {
      releaseHandshake();
      terminateSockets();
      await close();
      await destroyTestDatabase(pglite);
    }
  });
});
