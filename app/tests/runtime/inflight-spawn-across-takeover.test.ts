import type { RawData as WsRawData } from "ws";
/**
 * An in-flight `SpawnAgent` when its session is superseded.
 *
 * The race: A dispatches `SpawnAgent` and awaits its ACK; B takes over. A's
 * pending was not rejected — the only helper was
 * `rejectPendingCommandsForRuntime(rid)`, skipped on the replacement path
 * because the route already pointed at B and rejecting by runtime would kill
 * B's commands too. So A's entry lingered until the 30s
 * `DEFAULT_COMMAND_TIMEOUT_MS` and then rejected with a **plain `Error`**.
 * `respawnAgent`'s catch therefore missed its superseded branch and called
 * `failSpawnExecutionGeneration` — an unfenced UPDATE keyed on
 * `(agentId, executionGeneration)`, which replacement does not change, so it
 * matched and marked **B-era** execution errored with a null pid.
 *
 * Two fixes compose, and the tests below separate them:
 *   1. `rejectPendingCommandsForSocket`, called from `invalidateSocket` —
 *      rejects by OWNING SOCKET, so B's pendings survive.
 *   2. `failSpawnExecutionGeneration` requires an explicit authority asserted
 *      inside its transaction, as a backstop.
 *
 * ## Why the elapsed bound matters
 *
 * "Eventually rejected with the right error" is the BROKEN behaviour dressed
 * up: the old code also rejected, just 30s later and with the wrong type. So
 * the first test asserts both the error type AND an elapsed bound far inside
 * `DEFAULT_COMMAND_TIMEOUT_MS`. A test checking only the type would pass
 * against the bug.
 *
 * ## Which mutation each test bites — measured
 *
 * The two fixes are ORDERED, not independent, and no single mutation catches
 * everything:
 *
 * | mutation | 4 socket-level tests | compensator-refuses test |
 * |---|---|---|
 * | remove `rejectPendingCommandsForSocket` from `invalidateSocket` | **fail** | pass |
 * | remove `assertHeld` from `failSpawnExecutionGeneration` | pass | **fail** |
 *
 * The second row is the interesting one: with socket-scoped rejection present,
 * `respawnAgent` receives `SessionSupersededError` and rethrows, so
 * `failSpawnExecutionGeneration` is NEVER CALLED on that path. Its fence is
 * therefore unreachable through `respawnAgent` and can only be pinned by
 * invoking the compensator directly — which the last two tests do. Removing
 * that fence is invisible to every socket-level test here.
 *
 * ## Harness notes
 *
 * Real WebSockets throughout — a stub leaves `connectionIdBySocket` empty and
 * makes dispatch/ack assertions vacuous. Peers are terminated in `finally`
 * BEFORE the server close, and every wait is a bounded `waitFor`; otherwise a
 * failure resurfaces as an uninformative 60s runner timeout instead of naming
 * itself.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockFixtureGitProbe, seedVerifiedGitAgents } from "../helpers/verified-git-execution";
import WebSocket from "../helpers/runtime-test-websocket";
import { and, eq } from "drizzle-orm";
import { agents, events, runtimes, taskEffects } from "@/server/db/schema";
import { isRuntimeConnected, resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import { sendRuntimeCommand, spawnAgentCommand, stopAgentCommand } from "@/server/runtime/commands";
import {
  controlPlaneToRuntimeMessageSchema,
  RUNTIME_PROTOCOL_VERSION,
} from "@/server/runtime/protocol";
import { sessionAuthority, SessionSupersededError } from "@/server/runtime/session-authority";
import { armAgentSpawnRepairInTransaction } from "@/server/engine/spawn-repair";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { dispatchRuntimeSpawnEffectById } from "@/server/task-state/effects/runtime-spawn";
import { failSpawnExecutionGeneration } from "@/server/engine/agent-execution-repo";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { must, waitFor } from "../helpers/assert";
import { createTestRuntime, seedWorkflowWithTwoAgents } from "../helpers/runtime-fixtures";
import {
  activeAgentsSignal,
  signalEnvelope,
  TEST_RUNTIME_INSTANCE_ID,
} from "../helpers/runtime-signal";
import { startRuntimeWsTestServer } from "../helpers/runtime-ws-server";

const CLAUDE_OPUS = [
  { id: "claude" as const, name: "Claude", models: [{ efforts: [], id: "opus" }] },
];
/** Far inside DEFAULT_COMMAND_TIMEOUT_MS (30s) — the bug needed the full 30s. */
const PROMPT_REJECT_MS = 5_000;
/** Long enough that a timeout cannot be mistaken for a prompt rejection. */
const LONG_COMMAND_TIMEOUT_MS = 120_000;

beforeEach(() => {
  resetRuntimeConnectionsForTests();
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
  /** Commands received on this wire, with their ids so they can be ACKed late. */
  received: { type: string; commandId: string }[];
  everClosed: () => boolean;
  /** Manually ACK a command this peer received (for autoAck:false peers). */
  ack: (commandId: string) => void;
}

const openPeers: Peer[] = [];

function terminateOpenPeers(): void {
  for (const peer of openPeers.splice(0)) {
    try {
      peer.ws.terminate();
    } catch {
      // Already gone; teardown must never mask the real failure.
    }
  }
}

function rawToUtf8(raw: WsRawData): string {
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  return Buffer.from(raw).toString("utf8");
}

async function openPeer(port: number, opts: { autoAck: boolean }): Promise<Peer> {
  const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/runtime`);
  const received: { type: string; commandId: string }[] = [];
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
  const ack = (commandId: string) => {
    ws.send(
      JSON.stringify({
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId,
        accepted: true,
      }),
    );
  };
  ws.on("message", (raw: WsRawData) => {
    const parsed = controlPlaneToRuntimeMessageSchema.safeParse(JSON.parse(rawToUtf8(raw)));
    if (!parsed.success) return;
    received.push({ type: parsed.data.command.type, commandId: parsed.data.commandId });
    if (opts.autoAck) ack(parsed.data.commandId);
  });
  const peer: Peer = {
    ws,
    connectionId: crypto.randomUUID(),
    received,
    everClosed: () => closed,
    ack,
  };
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

type SettleState = "pending" | "resolved" | "rejected";

interface Settlement<T> {
  /** Resolves once settled, or throws a NAMED error at the bound. */
  within: (ms: number, label: string) => Promise<void>;
  state: () => SettleState;
  error: () => Error | undefined;
  value: () => T | undefined;
}

/**
 * Track a promise without awaiting it, so the bound can be asserted explicitly.
 *
 * `await expect(p).rejects...` would hang until the runner's own timeout when a
 * regression makes the promise settle late — reporting an uninformative 60s
 * timeout instead of "it took longer than the bound", which IS the regression
 * here. `within()` fails with that sentence instead.
 */
function track<T>(promise: Promise<T>): Settlement<T> {
  let state: SettleState = "pending";
  let error: Error | undefined;
  let value: T | undefined;
  promise.then(
    (v) => {
      state = "resolved";
      value = v;
    },
    (e: Error) => {
      state = "rejected";
      error = e;
    },
  );
  return {
    within: async (ms, label) => {
      await waitFor(() => state !== "pending", {
        timeout: ms,
        message: `${label}: still pending after ${String(ms)}ms — the regression is exactly "settles late"`,
      });
    },
    state: () => state,
    error: () => error,
    value: () => value,
  };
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
  return { runtimeId, apiKey, ...seeded };
}

/** The "interrupted, resumable" shape respawnAgent expects. */
async function makeResumable(db: TestDb, agentId: number) {
  await db
    .update(agents)
    .set({
      state: "unknown",
      pid: null,
      errorType: null,
      intentionalStopAt: null,
      stopReason: null,
      shutdownRequestedAt: null,
      dreamingRequestedAt: null,
      retryNotBefore: null,
      sessionId: "sess-inflight",
    })
    .where(eq(agents.id, agentId));
}

async function readRuntime(db: TestDb, runtimeId: string) {
  return must(
    (await db.select().from(runtimes).where(eq(runtimes.id, runtimeId)).limit(1))[0],
    "runtime row",
  );
}

async function readAgent(db: TestDb, agentId: number) {
  return must(
    (await db.select().from(agents).where(eq(agents.id, agentId)).limit(1))[0],
    "agent row",
  );
}

async function waitForAuthority(db: TestDb, runtimeId: string, connectionId: string) {
  await waitFor(
    async () => (await readRuntime(db, runtimeId)).activeConnectionId === connectionId,
    { message: `runtime never took authority for ${connectionId}` },
  );
}

function probeSpawn(agentId: number) {
  return spawnAgentCommand({
    agentId: String(agentId),
    taskId: "1",
    executionGeneration: 0,
    adapterType: "claude",
    config: {
      model: "opus",
      extraArgs: [],
      env: {},
      sealedEnv: {},
      inactivityIdleSecs: 30,
      autoCompactTokens: 300_000,
    },
    mcpConfig: { mcpConfigRevision: 1, servers: {} },
    projectSlug: "project",
    files: [],
    initialPrompt: "probe",
  });
}

describe("in-flight SpawnAgent across a takeover", () => {
  it("rejects A's pending promptly with SessionSupersededError, not on the command timeout", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer();
    try {
      const { runtimeId, apiKey, workerAgentId } = await seedFixture(db);

      const peerA = await openPeer(port, { autoAck: false });
      sendHandshake(peerA, runtimeId, apiKey);
      await waitForAuthority(db, runtimeId, peerA.connectionId);

      // A dispatches and never ACKs. The generous timeout means a prompt
      // settle cannot be the timeout firing.
      const pending = track(
        sendRuntimeCommand(
          runtimeId,
          probeSpawn(workerAgentId),
          LONG_COMMAND_TIMEOUT_MS,
          sessionAuthority(runtimeId, peerA.connectionId, 1),
        ),
      );
      await waitFor(() => peerA.received.some((c) => c.type === "SpawnAgent"), {
        message: "SpawnAgent never reached A's wire",
      });

      const peerB = await openPeer(port, { autoAck: true });
      sendHandshake(peerB, runtimeId, apiKey);
      await waitForAuthority(db, runtimeId, peerB.connectionId);

      // The bug rejected too, but only after 30s and with a plain Error. Both
      // the bound and the type are load-bearing.
      await pending.within(PROMPT_REJECT_MS, "A's SpawnAgent pending");
      expect(pending.state()).toBe("rejected");
      expect(pending.error()).toBeInstanceOf(SessionSupersededError);
    } finally {
      terminateOpenPeers();
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("leaves the agent row untouched and appends no errored event", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close, settle } = await startRuntimeWsTestServer();
    try {
      const fixture = await seedFixture(db);
      const { runtimeId, apiKey, workerAgentId, taskId } = fixture;
      await seedVerifiedGitAgents(db, fixture, [workerAgentId]);
      await mockFixtureGitProbe();
      await makeResumable(db, workerAgentId);

      const peerA = await openPeer(port, { autoAck: false });
      sendHandshake(peerA, runtimeId, apiKey);
      await waitForAuthority(db, runtimeId, peerA.connectionId);
      const before = await readAgent(db, workerAgentId);
      const parent = await armAgentSpawnRepairInTransaction(db, {
        taskId,
        agentId: workerAgentId,
        executionGeneration: before.executionGeneration,
        purpose: "runtime_reconnect",
        restartBudget: "none",
      });
      if (!parent) throw new Error("recovery parent missing");
      expect(await runEffectSweep(db, { effectIds: [parent.effectId], limit: 1 })).toMatchObject({
        claimed: 1,
        completed: 1,
      });
      const [child] = await db
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, taskId),
            eq(taskEffects.effectKind, "runtime_spawn"),
            eq(taskEffects.agentId, String(workerAgentId)),
          ),
        );
      if (!child) throw new Error("recovery wire child missing");
      expect(child).toMatchObject({
        state: "pending",
        attemptState: null,
        runtimeId,
        executionGeneration: before.executionGeneration,
      });
      expect(
        (await db.select().from(taskEffects).where(eq(taskEffects.id, parent.effectId)))[0],
      ).toMatchObject({
        state: "succeeded",
        result: {
          childEffectId: child.id,
          executionGeneration: child.executionGeneration,
          spawnIncarnationId: child.spawnIncarnationId,
        },
      });
      peerA.ws.send(JSON.stringify(signalEnvelope(activeAgentsSignal([], peerA.connectionId))));
      await peerA.ws.waitForReady();
      // The actual child dispatcher owns this never-ACKed physical wire.
      const respawn = track(dispatchRuntimeSpawnEffectById(db, child.id));
      await waitFor(() => peerA.received.some((c) => c.type === "SpawnAgent"), {
        message: "SpawnAgent never reached A's wire",
      });

      const peerB = await openPeer(port, { autoAck: true });
      sendHandshake(peerB, runtimeId, apiKey);
      await waitForAuthority(db, runtimeId, peerB.connectionId);

      // Socket rejection is classified by the durable dispatcher, not the
      // producer wrapper. An already-sent start stays ambiguous without
      // compensating B's agent or creating another physical command.
      await respawn.within(PROMPT_REJECT_MS, "runtime_spawn dispatcher");
      expect(respawn.state()).toBe("resolved");
      expect(respawn.value()).toBe("ambiguous");
      await settle();

      const after = await readAgent(db, workerAgentId);
      // The compensation write would have set state=errored, pid=null at this
      // same (agentId, generation).
      expect(after.executionGeneration).toBe(before.executionGeneration);
      expect(after.state).not.toBe("errored");
      expect(after.errorType).toBeNull();
      expect(after.turnIncarnationId).toBe(child.spawnIncarnationId);
      expect(after.runtimeId).toBe(runtimeId);
      expect(peerB.received.filter((command) => command.type === "SpawnAgent")).toHaveLength(0);
      const [retainedChild] = await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.id, child.id));
      expect(retainedChild).toMatchObject({
        agentId: String(workerAgentId),
        runtimeId,
        executionGeneration: child.executionGeneration,
        spawnIncarnationId: child.spawnIncarnationId,
        state: "ambiguous",
        leaseToken: null,
      });

      const errored = await db
        .select({ id: events.id })
        .from(events)
        .where(and(eq(events.taskId, taskId), eq(events.eventType, "AgentStateChanged")));
      expect(errored).toHaveLength(0);
    } finally {
      terminateOpenPeers();
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects only the invalidated socket's pendings, leaving another socket's in flight", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close, settle } = await startRuntimeWsTestServer();
    try {
      const { runtimeId, apiKey, workerAgentId } = await seedFixture(db);
      // A second runtime with its own never-ACKing socket, whose pending must
      // survive A's invalidation. Rejecting by runtime, or globally, breaks it.
      const bystander = await createTestRuntime(db, {
        accountId: crypto.randomUUID(),
        availableAdapters: CLAUDE_OPUS,
      });

      const peerBystander = await openPeer(port, { autoAck: false });
      sendHandshake(peerBystander, bystander.runtimeId, bystander.apiKey);
      await waitForAuthority(db, bystander.runtimeId, peerBystander.connectionId);

      const bystanderPending = track(
        sendRuntimeCommand(
          bystander.runtimeId,
          stopAgentCommand("1", "bystander probe", true, 0, "550e8400-e29b-41d4-a716-446655440000"),
          LONG_COMMAND_TIMEOUT_MS,
          sessionAuthority(bystander.runtimeId, peerBystander.connectionId, 1),
        ),
      );
      await waitFor(() => peerBystander.received.some((c) => c.type === "StopAgent"), {
        message: "StopAgent never reached the bystander's wire",
      });

      const peerA = await openPeer(port, { autoAck: false });
      sendHandshake(peerA, runtimeId, apiKey);
      await waitForAuthority(db, runtimeId, peerA.connectionId);
      const aPending = track(
        sendRuntimeCommand(
          runtimeId,
          probeSpawn(workerAgentId),
          LONG_COMMAND_TIMEOUT_MS,
          sessionAuthority(runtimeId, peerA.connectionId, 1),
        ),
      );
      await waitFor(() => peerA.received.some((c) => c.type === "SpawnAgent"), {
        message: "SpawnAgent never reached A's wire",
      });

      const peerB = await openPeer(port, { autoAck: true });
      sendHandshake(peerB, runtimeId, apiKey);
      await waitForAuthority(db, runtimeId, peerB.connectionId);
      await aPending.within(PROMPT_REJECT_MS, "A's SpawnAgent pending");
      expect(aPending.error()).toBeInstanceOf(SessionSupersededError);
      await settle();

      // Untouched: the rejection was scoped to A's socket.
      expect(bystanderPending.state()).toBe("pending");
      const bystanderCommandId = must(
        peerBystander.received.find((c) => c.type === "StopAgent")?.commandId,
        "bystander commandId",
      );
      peerBystander.ack(bystanderCommandId);
      await bystanderPending.within(PROMPT_REJECT_MS, "bystander pending after its own ACK");
      expect(bystanderPending.state()).toBe("resolved");
      expect(bystanderPending.value()).toMatchObject({ accepted: true });

      // And B, the replacement, dispatches and settles normally.
      expect(isRuntimeConnected(runtimeId)).toBe(true);
      const bAck = await sendRuntimeCommand(
        runtimeId,
        stopAgentCommand(
          "1",
          "post-takeover probe",
          true,
          0,
          "550e8400-e29b-41d4-a716-446655440000",
        ),
        5_000,
        sessionAuthority(runtimeId, peerB.connectionId, 2),
      );
      expect(bAck.accepted).toBe(true);
      expect(peerB.received.some((c) => c.type === "StopAgent")).toBe(true);
    } finally {
      terminateOpenPeers();
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  /**
   * The two fixes are ORDERED, not independent: with socket-scoped rejection in
   * place, `respawnAgent` sees `SessionSupersededError` and rethrows, so
   * `failSpawnExecutionGeneration` is never reached on that path — removing its
   * `assertHeld` cannot be observed through `respawnAgent` at all.
   *
   * These two call the compensator directly, which is the only way to pin the
   * backstop that matters when the first fix is absent or the rejection arrives
   * as a plain `Error`.
   */
  it("compensator refuses to mark a superseded generation errored", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId, workerAgentId } = await seedFixture(db);
      const staleConnectionId = crypto.randomUUID();
      await db
        .update(runtimes)
        .set({ status: "connected", activeConnectionId: staleConnectionId, activeConnectionSeq: 0 })
        .where(eq(runtimes.id, runtimeId));
      await db
        .update(agents)
        .set({ state: "working", pid: null })
        .where(eq(agents.id, workerAgentId));
      const before = await readAgent(db, workerAgentId);

      // B takes over, then A's compensation attempt arrives late.
      await db
        .update(runtimes)
        .set({ activeConnectionId: crypto.randomUUID() })
        .where(eq(runtimes.id, runtimeId));

      await expect(
        failSpawnExecutionGeneration(
          db,
          { agentId: workerAgentId, generation: before.executionGeneration },
          sessionAuthority(runtimeId, staleConnectionId, 0),
        ),
      ).rejects.toBeInstanceOf(SessionSupersededError);

      // The compensation CAS still matches this null-PID generation. Only the
      // stale session authority stops it from mutating the replacement era.
      const after = await readAgent(db, workerAgentId);
      expect(after.state).toBe(before.state);
      expect(after.pid).toBe(before.pid);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("compensator still marks the generation errored while authority is held", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId, workerAgentId } = await seedFixture(db);
      const connectionId = crypto.randomUUID();
      await db
        .update(runtimes)
        .set({ status: "connected", activeConnectionId: connectionId, activeConnectionSeq: 0 })
        .where(eq(runtimes.id, runtimeId));
      await db
        .update(agents)
        .set({ state: "working", pid: null })
        .where(eq(agents.id, workerAgentId));
      const incarnation = crypto.randomUUID();
      await db
        .update(agents)
        .set({
          turnIncarnationId: incarnation,
          runtimeSpawnAcceptedIncarnationId: incarnation,
          runtimeSpawnAcceptedConnectionSeq: 0,
        })
        .where(eq(agents.id, workerAgentId));
      const before = await readAgent(db, workerAgentId);
      const { agentInputCapability, hasAcceptedSpawnReservation } =
        await import("@/server/engine/agent-input-capability");
      const runtime = { id: runtimeId, status: "connected" as const, activeConnectionSeq: 0 };
      // The accepted reservation holds input until AgentSpawned commits.
      expect(hasAcceptedSpawnReservation(before, runtime)).toBe(true);
      expect(agentInputCapability({ ...before, state: "unknown" }, runtime).capability).toBe(
        "queue",
      );

      const applied = await failSpawnExecutionGeneration(
        db,
        { agentId: workerAgentId, generation: before.executionGeneration },
        sessionAuthority(runtimeId, connectionId, 0),
      );

      expect(applied).toBe(true);
      const after = await readAgent(db, workerAgentId);
      expect(after.state).toBe("errored");
      expect(after.pid).toBeNull();
      expect(after).toMatchObject({
        runtimeSpawnAcceptedIncarnationId: null,
        runtimeSpawnAcceptedConnectionSeq: null,
        runtimeSpawnTerminalIncarnationId: incarnation,
      });
      expect(hasAcceptedSpawnReservation(after, runtime)).toBe(false);
      expect(agentInputCapability(after, runtime).capability).not.toBe("send");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("ignores a late ACK arriving on A's dead socket afterwards", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close, settle } = await startRuntimeWsTestServer();
    try {
      const { runtimeId, apiKey, workerAgentId } = await seedFixture(db);
      await makeResumable(db, workerAgentId);

      const peerA = await openPeer(port, { autoAck: false });
      sendHandshake(peerA, runtimeId, apiKey);
      await waitForAuthority(db, runtimeId, peerA.connectionId);

      const pending = track(
        sendRuntimeCommand(
          runtimeId,
          probeSpawn(workerAgentId),
          LONG_COMMAND_TIMEOUT_MS,
          sessionAuthority(runtimeId, peerA.connectionId, 1),
        ),
      );
      await waitFor(() => peerA.received.some((c) => c.type === "SpawnAgent"), {
        message: "SpawnAgent never reached A's wire",
      });
      const spawnCommandId = must(
        peerA.received.find((c) => c.type === "SpawnAgent")?.commandId,
        "spawn commandId",
      );

      const peerB = await openPeer(port, { autoAck: true });
      sendHandshake(peerB, runtimeId, apiKey);
      await waitForAuthority(db, runtimeId, peerB.connectionId);
      await pending.within(PROMPT_REJECT_MS, "A's SpawnAgent pending");
      expect(pending.error()).toBeInstanceOf(SessionSupersededError);

      const afterRejection = await readAgent(db, workerAgentId);
      const runtimeAfterRejection = await readRuntime(db, runtimeId);

      // A's socket is invalidated and closed; the frame either never arrives or
      // is refused. Either way nothing may change.
      peerA.ack(spawnCommandId);
      await settle();

      expect(await readAgent(db, workerAgentId)).toEqual(afterRejection);
      const runtimeNow = await readRuntime(db, runtimeId);
      expect(runtimeNow.activeConnectionId).toBe(runtimeAfterRejection.activeConnectionId);
      expect(runtimeNow.activeConnectionId).toBe(peerB.connectionId);
      expect(isRuntimeConnected(runtimeId)).toBe(true);
      expect(peerB.everClosed()).toBe(false);
    } finally {
      terminateOpenPeers();
      await close();
      await destroyTestDatabase(pglite);
    }
  });
});
