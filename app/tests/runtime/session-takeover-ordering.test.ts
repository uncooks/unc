import { pauseAdmissionTransaction } from "../helpers/runtime-admission";
import RawWebSocket, { type RawData as WsRawData } from "ws";
/**
 * Handshake takeover ordering and CommandAck socket binding.
 *
 * Two hazards that the per-effect `sessionAuthority` fences cannot cover,
 * because both concern who gets to BE authoritative in the first place:
 *
 *   B. A delayed handshake A resuming after a newer handshake B committed.
 *      Its durable takeover write used to match on `runtimeId` alone, so it
 *      overwrote B's `activeConnectionId` — the value every other fence reads.
 *      Now each handshake allocates `runtimes.activeConnectionSeq` and CASes its
 *      takeover on that value.
 *   C. A `commandAck` settling a pending command it does not own. An ack is now
 *      admitted only from the exact owning socket, non-invalidated, registered
 *      to that runtime, currently authoritative, and carrying the matching
 *      connection id.
 *
 * Adversarial cases pause the REAL operation with `tests/helpers/db-gate.ts`,
 * let the competing session commit, then release. Every case has a happy-path
 * twin: a takeover that refuses everything, or an ack path that settles
 * nothing, would pass every adversarial test here and be worthless.
 *
 * ## What this proves, and what it does not
 *
 * PGlite is one backend behind one connection, so these are statement-level CAS
 * and re-read proofs. No assertion here claims one transaction blocked another;
 * real lock semantics live in `tests/runtime/session-authority-lock.postgres.test.ts`
 * (`pnpm test:postgres`). Pause points sit outside open transactions, since
 * pausing inside one deadlocks the single connection.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "../helpers/runtime-test-websocket";
import { eq } from "drizzle-orm";
import { runtimes } from "@/server/db/schema";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import {
  controlPlaneToRuntimeMessageSchema,
  RUNTIME_PROTOCOL_VERSION,
  type CommandAckMessage,
} from "@/server/runtime/protocol";
import {
  authorityForRuntime,
  resetRuntimeConnectionsForTests,
  type RuntimeSignalContext,
} from "@/server/runtime/connection";
import { completeTestHandshake as handleHandshakeSignal } from "../helpers/runtime-admission";
import { trace } from "@opentelemetry/api";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { must, waitFor } from "../helpers/assert";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import {
  signalEnvelope,
  testSignalContext,
  TEST_RUNTIME_INSTANCE_ID,
} from "../helpers/runtime-signal";
import { socketCheckpoint, startRuntimeWsTestServer } from "../helpers/runtime-ws-server";
import { makeGate } from "../helpers/db-gate";

const slowAuth = vi.hoisted(() => ({
  runtimeId: null as string | null,
  started: vi.fn(),
  resolve: null as ((accepted: boolean) => void) | null,
}));

vi.mock("@/server/kbs/admission-token", async () => {
  const actual = await vi.importActual<typeof import("@/server/kbs/admission-token")>(
    "@/server/kbs/admission-token",
  );
  return {
    ...actual,
    verifyAdmissionToken: vi.fn(async (token: string) => {
      const claims = await actual.verifyAdmissionToken(token);
      if (claims.sub !== slowAuth.runtimeId) return claims;
      slowAuth.started();
      const accepted = await new Promise<boolean>((resolve) => {
        slowAuth.resolve = resolve;
      });
      if (!accepted) throw new Error("invalid signature");
      return claims;
    }),
  };
});

beforeEach(() => {
  vi.clearAllMocks();
  resetRuntimeConnectionsForTests();
  slowAuth.runtimeId = null;
  slowAuth.resolve = null;
});

const CLAUDE_OPUS = [
  { id: "claude" as const, name: "Claude", models: [{ efforts: [], id: "opus" }] },
];

function makeSpan() {
  return trace.getTracer("test").startSpan("test");
}

function rawToUtf8(raw: WsRawData): string {
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  return Buffer.from(raw).toString("utf8");
}

function handshakeFrame(runtimeId: string, apiKey: string, connectionId: string): string {
  return JSON.stringify(
    signalEnvelope({
      type: "Handshake",
      store: { encrypted: false, tokenKid: null },
      instanceId: TEST_RUNTIME_INSTANCE_ID,
      connectionId,
      runtimeId,
      apiKey,
      version: "test",
      availableAdapters: CLAUDE_OPUS,
      capabilities: [],
    }),
  );
}

async function openSocket(port: number): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/runtime`);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => {
      resolve();
    });
    ws.once("error", reject);
  });
  return ws;
}

// ===========================================================================
// B — ordered handshake takeover
// ===========================================================================

/**
 * `handleHandshakeSignal` is driven directly here rather than over a socket:
 * the hazard is a pause between two DB statements inside one handshake, and a
 * real socket gives no seam there. `ctx.ws` is a stub whose `close` is spied on
 * — a losing takeover must close its own socket.
 */
function handshakeCtx(connectionId: string): RuntimeSignalContext & { closed: () => number } {
  const close = vi.fn();
  const ws = { close, readyState: WebSocket.OPEN } as Partial<WebSocket> as WebSocket;
  const ctx = testSignalContext({
    ws,
    connectionId,
    isSessionAuthoritative: () => true,
    acceptHandshake: () => true,
  });
  return Object.assign(ctx, { closed: () => close.mock.calls.length });
}

function handshakeSignal(runtimeId: string, apiKey: string, connectionId: string) {
  return {
    type: "Handshake" as const,
    store: { encrypted: false, tokenKid: null },
    instanceId: TEST_RUNTIME_INSTANCE_ID,
    connectionId,
    runtimeId,
    apiKey,
    version: "test",
    availableAdapters: CLAUDE_OPUS,
    capabilities: [],
  };
}

async function readRuntime(db: TestDb, runtimeId: string) {
  return must(
    (await db.select().from(runtimes).where(eq(runtimes.id, runtimeId)).limit(1))[0],
    "runtime row",
  );
}

describe("B — ordered handshake takeover", () => {
  it("does not let a delayed handshake overwrite a newer one that already committed", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: crypto.randomUUID(),
        availableAdapters: CLAUDE_OPUS,
      });
      const connA = crypto.randomUUID();
      const connB = crypto.randomUUID();

      // Pause A before proof verification so B can stage and install first.
      const gate = makeGate();
      const ctxA = handshakeCtx(connA);
      const handshakeA = handleHandshakeSignal(
        pauseAdmissionTransaction(db, gate, "before"),
        handshakeSignal(runtimeId, apiKey, connA),
        ctxA,
        makeSpan(),
      );

      await gate.reached;
      // B runs to completion while A is parked mid-handshake.
      await handleHandshakeSignal(
        db,
        handshakeSignal(runtimeId, apiKey, connB),
        handshakeCtx(connB),
        makeSpan(),
      );
      const afterB = await readRuntime(db, runtimeId);
      expect(afterB.activeConnectionId).toBe(connB);

      gate.release();
      await handshakeA;

      expect(gate.wasReached()).toBe(true);
      const final = await readRuntime(db, runtimeId);
      // A's takeover matched zero rows: B still owns the session and the seq.
      expect(final.activeConnectionId).toBe(connB);
      expect(final.activeConnectionSeq).toBe(afterB.activeConnectionSeq);
      // The losing handshake closes its own socket.
      expect(ctxA.closed()).toBeGreaterThan(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("lets a genuine replacement take over and leaves it authoritative", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: crypto.randomUUID(),
        availableAdapters: CLAUDE_OPUS,
      });
      const connA = crypto.randomUUID();
      const connB = crypto.randomUUID();

      const ctxA = handshakeCtx(connA);
      await handleHandshakeSignal(db, handshakeSignal(runtimeId, apiKey, connA), ctxA, makeSpan());
      const afterA = await readRuntime(db, runtimeId);
      expect(afterA.activeConnectionId).toBe(connA);
      expect(afterA.status).toBe("connected");
      expect(ctxA.closed()).toBe(0);

      const ctxB = handshakeCtx(connB);
      await handleHandshakeSignal(db, handshakeSignal(runtimeId, apiKey, connB), ctxB, makeSpan());
      const afterB = await readRuntime(db, runtimeId);
      expect(afterB.activeConnectionId).toBe(connB);
      expect(afterB.status).toBe("connected");
      expect(ctxB.closed()).toBe(0);
      // The sequence strictly advances, which is what makes a delayed A lose.
      expect(Number(afterB.activeConnectionSeq)).toBeGreaterThan(
        Number(afterA.activeConnectionSeq),
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

// ===========================================================================
// C — CommandAck bound to its owning socket
// ===========================================================================

/**
 * Real sockets throughout: `registerStubRuntimeSocket` never populates
 * `connectionIdBySocket`, so an ack-admission assertion against a stub would
 * pass no matter what the guard does.
 */
interface PendingProbe {
  commandId: string;
  settled: () => boolean;
  promise: Promise<CommandAckMessage>;
}

/** Issue a real command to `runtimeId` and capture its commandId, without acking. */
async function issueUnackedCommand(
  socket: WebSocket,
  runtimeId: string,
  agentId: string,
): Promise<PendingProbe> {
  let commandId: string | undefined;
  const seen = new Promise<string>((resolve) => {
    socket.on("message", (raw: WsRawData) => {
      const parsed = controlPlaneToRuntimeMessageSchema.safeParse(JSON.parse(rawToUtf8(raw)));
      if (!parsed.success || commandId !== undefined) return;
      commandId = parsed.data.commandId;
      resolve(parsed.data.commandId);
    });
  });
  let settled = false;
  const { stopAgentCommand } = await import("@/server/runtime/commands");
  const promise = sendRuntimeCommand(
    runtimeId,
    stopAgentCommand(agentId, "probe", true, 0, "550e8400-e29b-41d4-a716-446655440000"),
    20_000,
  ).then(
    (value) => {
      settled = true;
      return value;
    },
    (error: Error) => {
      settled = true;
      throw error;
    },
  );
  promise.catch(() => undefined);
  return { commandId: await seen, settled: () => settled, promise };
}

function ackFrame(commandId: string): string {
  return JSON.stringify({
    v: RUNTIME_PROTOCOL_VERSION,
    kind: "commandAck",
    commandId,
    accepted: true,
  });
}

describe("C — CommandAck admission", () => {
  it("ignores a forged ack from a socket whose slow authentication is invalid, and still lets the owner settle", async () => {
    const { db, pglite } = await createTestDatabase();
    const rejectedHandshake = Promise.withResolvers<undefined>();
    const receivedFrames: string[] = [];
    const preAuthClosed = vi.fn();
    const { port, close } = await startRuntimeWsTestServer({
      observeSignal: (signal, ctx) => {
        if (signal.type === "Handshake" && signal.runtimeId === slowAuth.runtimeId) {
          ctx.ws.on("message", (raw: WsRawData) => receivedFrames.push(rawToUtf8(raw)));
        }
      },
      afterSignal: (signal) => {
        if (signal.type === "Handshake" && signal.runtimeId === slowAuth.runtimeId) {
          rejectedHandshake.resolve(undefined);
        }
      },
      admission: { onPreAuthClosed: preAuthClosed },
    });
    try {
      const owner = await createTestRuntime(db, {
        accountId: crypto.randomUUID(),
        availableAdapters: CLAUDE_OPUS,
      });
      const ownerConn = crypto.randomUUID();
      const ownerWs = await openSocket(port);
      ownerWs.send(handshakeFrame(owner.runtimeId, owner.apiKey, ownerConn));
      await waitFor(
        async () =>
          (await db.select().from(runtimes).where(eq(runtimes.id, owner.runtimeId)).limit(1))[0]
            ?.activeConnectionId === ownerConn,
        { message: "owner never took authority" },
      );

      const probe = await issueUnackedCommand(ownerWs, owner.runtimeId, "1");
      expect(probe.settled()).toBe(false);

      // A second runtime whose authentication hangs and will be rejected.
      const forger = await createTestRuntime(db, {
        accountId: crypto.randomUUID(),
        availableAdapters: CLAUDE_OPUS,
      });
      slowAuth.runtimeId = forger.runtimeId;
      const forgerWs = await openSocket(port);
      forgerWs.send(handshakeFrame(forger.runtimeId, forger.apiKey, crypto.randomUUID()));
      await waitFor(() => slowAuth.started.mock.calls.length > 0, {
        message: "slow auth never started",
      });

      const forgerClosed = new Promise<{ code: number; reason: string }>((resolve) => {
        forgerWs.once("close", (code, reason) => {
          resolve({ code, reason: reason.toString() });
        });
      });
      // Bypass the test client's admission queue so the forged ACK reaches the wire.
      const forgedAck = ackFrame(probe.commandId);
      await new Promise<void>((resolve, reject) => {
        RawWebSocket.prototype.send.call(forgerWs, forgedAck, {}, (error) => {
          if (error) reject(error);
          else resolve();
        });
      });
      expect(probe.settled()).toBe(false);

      // Authentication holds reads paused. Rejection resumes reads and closes the peer.
      must(slowAuth.resolve, "slow authentication resolver")(false);
      await rejectedHandshake.promise;
      expect(await forgerClosed).toEqual({ code: 4001, reason: "readmit" });
      expect(preAuthClosed).not.toHaveBeenCalled();
      expect(receivedFrames).toContain(forgedAck);
      expect(authorityForRuntime(forger.runtimeId)).toBeNull();
      expect(probe.settled()).toBe(false);

      // The legitimate owner can still settle its own command.
      ownerWs.send(ackFrame(probe.commandId));
      expect((await probe.promise).accepted).toBe(true);

      ownerWs.terminate();
      forgerWs.terminate();
    } finally {
      slowAuth.resolve?.(false);
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  /**
   * The reachable cross-socket case. A socket that is fully authenticated AND
   * authoritative — for its OWN runtime — forges an ack for a pending command
   * belonging to a different runtime.
   *
   * Note what is NOT tested here: an authenticated socket that was later
   * superseded for the same runtime. That is unreachable over a real socket —
   * replacement closes the old socket synchronously (measured: `readyState`
   * is already CLOSED the moment the replacement takes authority), so the
   * superseded socket can never send the frame. The guard's owning-socket and
   * connection-id clauses are defence in depth for that path, not something a
   * wire-level test can exercise.
   */
  it("ignores an ack forged by an authoritative socket belonging to a different runtime", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer();
    try {
      const owner = await createTestRuntime(db, {
        accountId: crypto.randomUUID(),
        availableAdapters: CLAUDE_OPUS,
      });
      const other = await createTestRuntime(db, {
        accountId: crypto.randomUUID(),
        availableAdapters: CLAUDE_OPUS,
      });

      const ownerConn = crypto.randomUUID();
      const ownerWs = await openSocket(port);
      ownerWs.send(handshakeFrame(owner.runtimeId, owner.apiKey, ownerConn));
      await waitFor(
        async () =>
          (await db.select().from(runtimes).where(eq(runtimes.id, owner.runtimeId)).limit(1))[0]
            ?.activeConnectionId === ownerConn,
        { message: "owner never took authority" },
      );

      const otherConn = crypto.randomUUID();
      const otherWs = await openSocket(port);
      otherWs.send(handshakeFrame(other.runtimeId, other.apiKey, otherConn));
      await waitFor(
        async () =>
          (await db.select().from(runtimes).where(eq(runtimes.id, other.runtimeId)).limit(1))[0]
            ?.activeConnectionId === otherConn,
        { message: "other runtime never took authority" },
      );

      const probe = await issueUnackedCommand(ownerWs, owner.runtimeId, "1");
      expect(probe.settled()).toBe(false);

      // Authentic, authoritative — but for the wrong runtime.
      otherWs.send(ackFrame(probe.commandId));
      await socketCheckpoint(otherWs);
      expect(probe.settled()).toBe(false);

      // And the rightful owner still settles it.
      ownerWs.send(ackFrame(probe.commandId));
      expect((await probe.promise).accepted).toBe(true);

      ownerWs.terminate();
      otherWs.terminate();
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("settles normally when the owning, authoritative socket acks", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer();
    try {
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: crypto.randomUUID(),
        availableAdapters: CLAUDE_OPUS,
      });
      const conn = crypto.randomUUID();
      const ws = await openSocket(port);
      ws.send(handshakeFrame(runtimeId, apiKey, conn));
      await waitFor(
        async () =>
          (await db.select().from(runtimes).where(eq(runtimes.id, runtimeId)).limit(1))[0]
            ?.activeConnectionId === conn,
        { message: "socket never took authority" },
      );

      const probe = await issueUnackedCommand(ws, runtimeId, "1");
      ws.send(ackFrame(probe.commandId));
      expect((await probe.promise).accepted).toBe(true);

      ws.close();
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });
});
