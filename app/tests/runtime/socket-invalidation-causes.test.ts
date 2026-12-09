import type { RawData as WsRawData } from "ws";
/**
 * Every socket-invalidation cause, racing a replacement takeover.
 *
 * `invalidateSocket` used to delete `runtimeIdBySocket` / `connectionIdBySocket`
 * / `capabilitiesBySocket` and then close, so by the time the close handler ran
 * the identity needed to build a `SessionAuthority` was already gone. Only the
 * natural-close path had been patched to capture it first; every other cause
 * lost it and then ran cleanup UNFENCED — parking a replacement B's agents,
 * emitting disconnect effects for them, and clearing B's durable authority.
 *
 * The conceptual error was conflating identity with routing. Routing maps
 * correctly mean "not currently routable"; identity must outlive them. The fix
 * installs a frozen `{ runtimeId, connectionId, activeConnectionSeq }` record
 * after a successful `acceptHandshake`, keeps it across `invalidateSocket`, and
 * deletes it only in a `finally` once cleanup has settled.
 *
 * Each of the five causes gets the same adversarial shape: drive A to that
 * cause, park its cleanup at `onRuntimeSocketClosed` entry, let B win a
 * complete takeover, then release A. A must alter nothing of B's.
 *
 * ## Peer teardown
 *
 * Every opened peer is terminated in `finally` BEFORE the server close.
 * `http.Server#close()` waits on open connections and an upgraded WebSocket is
 * one, so an assertion thrown before a test's own `ws.close()` would hang
 * teardown and surface as a 60s timeout masking the real failure.
 *
 * ## What this proves, and what it does not
 *
 * PGlite is one backend behind one connection: statement-level CAS and re-read
 * only. No assertion here implies one transaction blocked another — lock
 * semantics live in `tests/runtime/session-authority-lock.postgres.test.ts`
 * (`pnpm test:postgres`).
 *
 * ## Which mutation each cause bites against — measured
 *
 * Two different regressions are in play, and no single mutation catches all
 * five causes:
 *
 * | mutation | wrongVersion | identityViolation | handlerError | naturalClose | socketError |
 * |---|---|---|---|---|---|
 * | `invalidateSocket` deletes the identity record again | **fail** | **fail** | **fail** | pass | pass |
 * | cleanup runs unfenced (no authority passed on) | **fail** | **fail** | **fail** | **fail** | **fail** |
 *
 * The first row is the historical bug shape and explains itself:
 * `closeAuthenticatedRuntimeSocket` reads the record BEFORE calling
 * `invalidateSocket`, so the close and error paths never lose it — which is
 * precisely why only natural close had been patched originally. The three
 * causes that reach `invalidateSocket` from the message path do lose it, and
 * then skip cleanup entirely (the bounded `waitFor` below names that rather
 * than letting it read as a runner timeout).
 *
 * The second row is what actually pins all five: identity surviving is useless
 * if cleanup does not then fence on it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "../helpers/runtime-test-websocket";
import { and, DrizzleQueryError, eq, sql } from "drizzle-orm";
import { inspect } from "node:util";
import { agents, events, runtimes } from "@/server/db/schema";
import { publishForRuntime } from "@/server/engine/user-signals";
import { isRuntimeConnected, resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import { sendRuntimeCommand, stopAgentCommand } from "@/server/runtime/commands";
import {
  controlPlaneToRuntimeMessageSchema,
  RUNTIME_PROTOCOL_VERSION,
  type RuntimeSignal,
} from "@/server/runtime/protocol";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { must, waitFor } from "../helpers/assert";
import { createTestRuntime, seedWorkflowWithTwoAgents } from "../helpers/runtime-fixtures";
import {
  activeAgentsSignal,
  signalEnvelope,
  TEST_RUNTIME_INSTANCE_ID,
} from "../helpers/runtime-signal";
import { startRuntimeWsTestServer } from "../helpers/runtime-ws-server";

vi.mock("@/server/engine/user-signals", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/engine/user-signals")>()),
  publishForRuntime: vi.fn().mockResolvedValue(undefined),
}));

const publishForRuntimeMock = vi.mocked(publishForRuntime);
const CLAUDE_OPUS = [
  { id: "claude" as const, name: "Claude", models: [{ efforts: [], id: "opus" }] },
];

beforeEach(() => {
  resetRuntimeConnectionsForTests();
  vi.clearAllMocks();
  openPeers.length = 0;
  process.env.VITEST = "true";
  process.env.MCP_SESSION_JWT_SECRET = "test-mcp-jwt-secret-min-16-chars!!";
  process.env.UNC_PUBLIC_URL = "http://127.0.0.1:3000";
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Peers
// ---------------------------------------------------------------------------

interface Peer {
  ws: WebSocket;
  connectionId: string;
  commands: string[];
  everClosed: () => boolean;
}

/** Terminated in `finally` before the server closes — see the file header. */
const openPeers: Peer[] = [];

function terminateOpenPeers(): void {
  for (const peer of openPeers.splice(0)) {
    try {
      peer.ws.terminate();
    } catch {
      // Already gone; teardown must not mask the real failure.
    }
  }
}

function rawToUtf8(raw: WsRawData): string {
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  return Buffer.from(raw).toString("utf8");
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
  const peer: Peer = { ws, connectionId: crypto.randomUUID(), commands, everClosed: () => closed };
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

// ---------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------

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
  // Live agents, so any unfenced cleanup would visibly park them.
  await db
    .update(agents)
    .set({ state: "working", pid: 4242, resumeNudgePending: false })
    .where(eq(agents.runtimeId, runtimeId));
  return { runtimeId, apiKey, ...seeded };
}

async function readRuntime(db: TestDb, runtimeId: string) {
  return must(
    (await db.select().from(runtimes).where(eq(runtimes.id, runtimeId)).limit(1))[0],
    "runtime row",
  );
}

async function readAgents(db: TestDb, runtimeId: string) {
  return db
    .select({
      id: agents.id,
      state: agents.state,
      pid: agents.pid,
      resumeNudgePending: agents.resumeNudgePending,
    })
    .from(agents)
    .where(eq(agents.runtimeId, runtimeId))
    .orderBy(agents.id);
}

async function disconnectEvents(db: TestDb, taskId: string) {
  return db
    .select()
    .from(events)
    .where(and(eq(events.taskId, taskId), eq(events.eventType, "AgentLifecycleDisconnected")));
}

async function waitForAuthority(db: TestDb, runtimeId: string, connectionId: string) {
  await waitFor(
    async () => (await readRuntime(db, runtimeId)).activeConnectionId === connectionId,
    { message: `runtime never took authority for ${connectionId}` },
  );
}

// ---------------------------------------------------------------------------
// The five causes
// ---------------------------------------------------------------------------

/**
 * How to drive socket A into each invalidation cause.
 *
 * `handlerError` is injected through `observeSignal`, which runs inside the
 * production `onSignal` call: throwing there is a genuine handler failure from
 * `wireRuntimeClient`'s point of view, and needs no production seam. It rides
 * `AuthComplete` rather than `PtyOutput`: terminal output has its own lane and
 * is deliberately never fatal to the socket (see the test at the bottom of this
 * file), so it cannot drive this cause any more.
 *
 * `socketError` terminates the transport so the server sees ECONNRESET. That
 * path invokes the shared cleanup directly, because an `error` event is not
 * guaranteed to be followed by `close`.
 */
type Cause = "wrongVersion" | "identityViolation" | "handlerError" | "naturalClose" | "socketError";

const CAUSES: readonly Cause[] = [
  "wrongVersion",
  "identityViolation",
  "handlerError",
  "naturalClose",
  "socketError",
];

function triggerCause(cause: Cause, peer: Peer): void {
  switch (cause) {
    case "wrongVersion":
      peer.ws.send(
        JSON.stringify({
          v: RUNTIME_PROTOCOL_VERSION + 1,
          kind: "signal",
          signalId: crypto.randomUUID(),
          signal: { type: "PtyOutput", agentId: "1", data: "x" },
        }),
      );
      return;
    case "identityViolation":
      // A snapshot whose connectionId is not this socket's.
      peer.ws.send(JSON.stringify(signalEnvelope(activeAgentsSignal([], crypto.randomUUID()))));
      return;
    case "handlerError":
      peer.ws.send(JSON.stringify(signalEnvelope({ type: "AuthComplete", adapterType: "claude" })));
      return;
    case "naturalClose":
      peer.ws.close();
      return;
    case "socketError":
      peer.ws.terminate();
      return;
  }
}

/** Throws inside the production onSignal for the handler-error cause only. */
function failingObserver(cause: Cause) {
  return (signal: RuntimeSignal) => {
    if (cause === "handlerError" && signal.type === "AuthComplete") {
      throw new Error("injected handler failure");
    }
  };
}

describe("socket invalidation causes racing a replacement takeover", () => {
  for (const cause of CAUSES) {
    it(`leaves the replacement untouched when A is invalidated by ${cause}`, async () => {
      const { db, pglite } = await createTestDatabase();
      let releaseCleanup!: () => void;
      const cleanupParked = new Promise<void>((resolve) => {
        releaseCleanup = resolve;
      });
      let cleanupReached = false;

      const { port, close, settle } = await startRuntimeWsTestServer({
        observeSignal: failingObserver(cause),
        beforeSocketClosed: async () => {
          cleanupReached = true;
          await cleanupParked;
        },
      });
      try {
        const { runtimeId, apiKey, taskId } = await seedFixture(db);

        const peerA = await openPeer(port);
        sendHandshake(peerA, runtimeId, apiKey);
        await waitForAuthority(db, runtimeId, peerA.connectionId);
        const agentsBefore = await readAgents(db, runtimeId);

        triggerCause(cause, peerA);
        // Bounded rather than an open await: if identity is lost the cleanup
        // path returns before `onRuntimeSocketClosed`, and an unbounded wait
        // would surface as an uninformative runner timeout instead of naming
        // the regression.
        await waitFor(() => cleanupReached, {
          timeout: 5_000,
          message: `cleanup never reached onRuntimeSocketClosed for cause ${cause}`,
        });

        // B takes over completely while A's cleanup is parked.
        const peerB = await openPeer(port);
        sendHandshake(peerB, runtimeId, apiKey);
        await waitForAuthority(db, runtimeId, peerB.connectionId);
        await waitFor(() => isRuntimeConnected(runtimeId), {
          message: "B never installed locally",
        });
        const afterB = await readRuntime(db, runtimeId);
        publishForRuntimeMock.mockClear();

        releaseCleanup();
        await settle();

        // Durable state is entirely B's.
        const final = await readRuntime(db, runtimeId);
        expect(final.status).toBe("connected");
        expect(final.activeConnectionId).toBe(peerB.connectionId);
        expect(final.activeConnectionSeq).toBe(afterB.activeConnectionSeq);

        // B's agents were not parked by A's cleanup.
        expect(await readAgents(db, runtimeId)).toEqual(agentsBefore);
        expect(await disconnectEvents(db, taskId)).toHaveLength(0);

        // No runtime-changed notification for the superseded session.
        expect(publishForRuntimeMock).not.toHaveBeenCalled();

        // B is still locally installed, open, and routable.
        expect(isRuntimeConnected(runtimeId)).toBe(true);
        expect(peerB.ws.readyState).toBe(WebSocket.OPEN);
        expect(peerB.everClosed()).toBe(false);
        const ack = await sendRuntimeCommand(
          runtimeId,
          stopAgentCommand(
            "1",
            `post-${cause} probe`,
            true,
            0,
            "550e8400-e29b-41d4-a716-446655440000",
          ),
          5_000,
        );
        expect(ack.accepted).toBe(true);
        expect(peerB.commands).toContain("StopAgent");
      } finally {
        releaseCleanup();
        terminateOpenPeers();
        await close();
        await destroyTestDatabase(pglite);
      }
    });
  }

  it("runs full cleanup when an authenticated socket closes with no replacement", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close, settle } = await startRuntimeWsTestServer();
    try {
      const { runtimeId, apiKey, taskId } = await seedFixture(db);

      const peer = await openPeer(port);
      sendHandshake(peer, runtimeId, apiKey);
      await waitForAuthority(db, runtimeId, peer.connectionId);

      peer.ws.close();
      await waitFor(async () => (await readRuntime(db, runtimeId)).status === "disconnected", {
        message: "runtime was never marked disconnected",
      });
      await settle();

      // A fence that refused everything would pass all five cases above; this
      // is the twin that rules that out.
      const final = await readRuntime(db, runtimeId);
      expect(final.status).toBe("disconnected");
      expect(final.activeConnectionId).toBeNull();
      for (const agent of await readAgents(db, runtimeId)) {
        expect(agent.state).toBe("unknown");
        expect(agent.pid).toBeNull();
        expect(agent.resumeNudgePending).toBe(true);
      }
      expect(await disconnectEvents(db, taskId)).not.toHaveLength(0);
      expect(isRuntimeConnected(runtimeId)).toBe(false);
    } finally {
      terminateOpenPeers();
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("logs a failed statement in a durable handler with its pg cause and no bind values", async () => {
    const secret = "session-token-9a3f51";
    const { db, pglite } = await createTestDatabase();
    const failure = await db.execute(sql`select 1 / 0 as boom, ${secret}::text as token`).then(
      () => new Error("statement unexpectedly succeeded"),
      (caught: Error) => caught,
    );
    expect(failure).toBeInstanceOf(DrizzleQueryError);
    const logged = vi.spyOn(console, "error");
    const { port, close, settle } = await startRuntimeWsTestServer({
      observeSignal: (signal: RuntimeSignal) => {
        if (signal.type === "AuthComplete") throw failure;
      },
    });
    try {
      const { runtimeId, apiKey } = await seedFixture(db);
      const peer = await openPeer(port);
      sendHandshake(peer, runtimeId, apiKey);
      await waitForAuthority(db, runtimeId, peer.connectionId);
      triggerCause("handlerError", peer);
      await waitFor(() => peer.everClosed(), {
        message: "handler failure never closed the socket",
      });
      await settle();
      const lines = logged.mock.calls
        .map((args) => args.map((arg) => inspect(arg, { depth: 8 })).join(" "))
        .filter((line) => line.includes("Error handling message, closing socket"));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("type=AuthComplete");
      expect(lines[0]).toContain("code=22012");
      expect(lines[0]).not.toContain(secret);
      expect(lines[0]).not.toContain("params:");
    } finally {
      logged.mockRestore();
      terminateOpenPeers();
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("is idempotent when an error is followed by a close for the same socket", async () => {
    const { db, pglite } = await createTestDatabase();
    let cleanupEntries = 0;
    const { port, close, settle } = await startRuntimeWsTestServer({
      beforeSocketClosed: () => {
        cleanupEntries += 1;
      },
    });
    try {
      const { runtimeId, apiKey, taskId } = await seedFixture(db);

      const peer = await openPeer(port);
      sendHandshake(peer, runtimeId, apiKey);
      await waitForAuthority(db, runtimeId, peer.connectionId);

      // terminate() makes the server observe an error; a close event may follow
      // on the same socket. The WeakSet claim exists so only one runs.
      peer.ws.terminate();
      await waitFor(async () => (await readRuntime(db, runtimeId)).status === "disconnected", {
        message: "runtime was never marked disconnected",
      });
      await settle();

      expect(cleanupEntries).toBe(1);
      // Exactly one disconnect event per agent, not two.
      const perAgent = new Map<number | null, number>();
      for (const row of await disconnectEvents(db, taskId)) {
        perAgent.set(row.agentId, (perAgent.get(row.agentId) ?? 0) + 1);
      }
      expect([...perAgent.values()].every((count) => count === 1)).toBe(true);
      expect(perAgent.size).toBeGreaterThan(0);
    } finally {
      terminateOpenPeers();
      await close();
      await destroyTestDatabase(pglite);
    }
  });
});
