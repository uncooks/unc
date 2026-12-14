import type { RawData as WsRawData } from "ws";
/**
 * One runtime id, one runtime process, across every replica.
 *
 * A Handshake may take the runtime id only when no connection is active, when
 * it comes from the process that holds it (same `instanceId`), or when the
 * holder's lease is stale. Anything else is closed with code 4409 and leaves
 * the row, the connection sequence and the holder's authority untouched.
 *
 * "Another replica holds it" is modelled by seeding the runtimes row with an
 * active connection that has no socket in this process: the guard reads only
 * durable state, so that is exactly what a second replica's session looks like
 * from here.
 *
 * PGlite: statement-level proofs only. The concurrent-handshake race lives in
 * `handshake-duplicate-instance.postgres.test.ts`.
 */
import { EventEmitter, once } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "../helpers/runtime-test-websocket";
import { eq, sql } from "drizzle-orm";
import { agents, runtimes } from "@/server/db/schema";
import { setTestDb } from "@/server/db/client";
import {
  RUNTIME_HEARTBEAT_INTERVAL_MS,
  authorityForRuntime,
  isRuntimeConnected,
  resetRuntimeConnectionsForTests,
  startRuntimeHeartbeat,
  stubRuntimeSocketForTests,
  sweepRuntimeHeartbeats,
} from "@/server/runtime/connection";
import {
  RUNTIME_CONNECTION_LEASE_TTL_SECONDS,
  refreshRuntimeConnectionLease,
  runtimeSessionExpiredSql,
  runtimeSessionLiveSql,
} from "@/server/runtime/connection-lease";
import {
  claimExpiredRuntimeConnections,
  releaseExpiredRuntimeConnection,
  resetLeaseExpiryStateForTests,
} from "@/server/runtime/connection-lease-expiry";
import { closeRuntimeSession } from "@/server/runtime/signals";
import { SessionSupersededError } from "@/server/runtime/session-superseded-error";
import { dispatchPendingInputsForAgent } from "@/server/engine/delivery";
import { sendRuntimeCommand, stopAgentCommand } from "@/server/runtime/commands";
import {
  controlPlaneToRuntimeMessageSchema,
  RUNTIME_ALREADY_CONNECTED_CLOSE_CODE,
  RUNTIME_PROTOCOL_VERSION,
} from "@/server/runtime/protocol";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { must, waitFor } from "../helpers/assert";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { scaffoldTask } from "../helpers/fixtures";
import { activeAgentsSignal, signalEnvelope } from "../helpers/runtime-signal";
import { startRuntimeWsTestServer } from "../helpers/runtime-ws-server";

/** While true, every agent disconnect loses its owner CAS. */
const ownerCas = vi.hoisted(() => ({ conflict: false }));
vi.mock("@/server/runtime/signals/lifecycle", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/runtime/signals/lifecycle")>();
  return {
    ...actual,
    appendRuntimeAgentLifecycleWithMutations: async (
      ...args: Parameters<typeof actual.appendRuntimeAgentLifecycleWithMutations>
    ) => {
      const [, input] = args;
      const first = input.ownerMutations[0];
      if (ownerCas.conflict && first !== undefined) {
        const { TaskOwnerMutationConflictError } =
          await import("@/server/task-state/owner-mutations");
        throw new TaskOwnerMutationConflictError(first, input.taskId);
      }
      return actual.appendRuntimeAgentLifecycleWithMutations(...args);
    },
  };
});

const INSTANCE_X = "00000000-0000-4000-8000-0000000000a1";
const INSTANCE_Y = "00000000-0000-4000-8000-0000000000b2";
const CLAUDE_OPUS = [
  { id: "claude" as const, name: "Claude", models: [{ efforts: [], id: "opus" }] },
];

beforeEach(() => {
  resetRuntimeConnectionsForTests();
});

interface Peer {
  ws: WebSocket;
  connectionId: string;
  commands: string[];
  /** Close code the server sent, once the socket closed. */
  closeCode: () => number | undefined;
}

function rawToUtf8(raw: WsRawData): string {
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  return Buffer.from(raw).toString("utf8");
}

async function openPeer(port: number, opts: { autoPong?: boolean } = {}): Promise<Peer> {
  const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/runtime`, opts);
  const commands: string[] = [];
  let code: number | undefined;
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => {
      resolve();
    });
    ws.once("error", reject);
  });
  ws.on("close", (closeCode: number) => {
    code = closeCode;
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
  return { ws, connectionId: crypto.randomUUID(), commands, closeCode: () => code };
}

function sendHandshake(
  peer: Peer,
  runtimeId: string,
  apiKey: string,
  instanceId: string | undefined,
): void {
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
        ...(instanceId !== undefined && { instanceId }),
      }),
    ),
  );
}

async function connect(
  port: number,
  db: TestDb,
  runtimeId: string,
  apiKey: string,
  instanceId: string | undefined,
): Promise<Peer> {
  const peer = await openPeer(port);
  sendHandshake(peer, runtimeId, apiKey, instanceId);
  await waitFor(
    async () => (await readRuntime(db, runtimeId)).activeConnectionId === peer.connectionId,
    { message: "handshake never took durable authority" },
  );
  return peer;
}

async function expectRefused(peer: Peer): Promise<void> {
  await waitFor(() => peer.ws.readyState === WebSocket.CLOSED, {
    message: "refused handshake socket was never closed",
  });
  expect(peer.closeCode()).toBe(RUNTIME_ALREADY_CONNECTED_CLOSE_CODE);
}

async function readRuntime(db: TestDb, runtimeId: string) {
  return must(
    (await db.select().from(runtimes).where(eq(runtimes.id, runtimeId)).limit(1))[0],
    "runtime row",
  );
}

/** The row another replica leaves behind while its session is live. */
async function seedRemoteHolder(
  db: TestDb,
  runtimeId: string,
  opts: { leaseAt: Date | null; connectionId?: string | null },
): Promise<{ connectionId: string | null; seq: number }> {
  const connectionId = opts.connectionId === undefined ? crypto.randomUUID() : opts.connectionId;
  await db
    .update(runtimes)
    .set({
      status: connectionId ? "connected" : "disconnected",
      activeConnectionId: connectionId,
      activeConnectionSeq: 7,
      activeInstanceId: INSTANCE_X,
      connectionLeaseAt: opts.leaseAt,
    })
    .where(eq(runtimes.id, runtimeId));
  return { connectionId, seq: 7 };
}

async function withServer(
  fn: (ctx: { db: TestDb; port: number; runtimeId: string; apiKey: string }) => Promise<void>,
): Promise<void> {
  const { db, pglite } = await createTestDatabase();
  setTestDb(db);
  const { port, close } = await startRuntimeWsTestServer();
  try {
    const { runtimeId, apiKey } = await createTestRuntime(db, {
      accountId: crypto.randomUUID(),
      availableAdapters: CLAUDE_OPUS,
    });
    await fn({ db, port, runtimeId, apiKey });
  } finally {
    await close();
    await destroyTestDatabase(pglite);
  }
}

describe("handshake refusal for a second runtime process", () => {
  it("refuses another instance while the local holder's lease is fresh and leaves the holder authoritative", async () => {
    await withServer(async ({ db, port, runtimeId, apiKey }) => {
      const holder = await connect(port, db, runtimeId, apiKey, INSTANCE_X);
      const before = await readRuntime(db, runtimeId);
      expect(before.activeInstanceId).toBe(INSTANCE_X);
      expect(before.connectionLeaseAt).not.toBeNull();

      const intruder = await openPeer(port);
      try {
        sendHandshake(intruder, runtimeId, apiKey, INSTANCE_Y);
        await expectRefused(intruder);

        const after = await readRuntime(db, runtimeId);
        expect(after.status).toBe("connected");
        expect(after.activeConnectionId).toBe(holder.connectionId);
        expect(after.activeConnectionSeq).toBe(before.activeConnectionSeq);
        expect(after.activeInstanceId).toBe(INSTANCE_X);

        // The holder's fence still commits, and its socket still routes.
        const authority = sessionAuthority(
          runtimeId,
          holder.connectionId,
          must(before.activeConnectionSeq, "seq"),
        );
        expect(await authority.runFenced(db, () => Promise.resolve(true))).toBe(true);
        expect(isRuntimeConnected(runtimeId)).toBe(true);
        const ack = await sendRuntimeCommand(
          runtimeId,
          stopAgentCommand("1", "probe", true, 0, "550e8400-e29b-41d4-a716-446655440000"),
          5_000,
        );
        expect(ack.accepted).toBe(true);
        expect(holder.commands).toContain("StopAgent");
        expect(holder.ws.readyState).toBe(WebSocket.OPEN);
      } finally {
        holder.ws.terminate();
        intruder.ws.terminate();
      }
    });
  });

  it("refuses a handshake without instanceId while the lease is fresh", async () => {
    await withServer(async ({ db, port, runtimeId, apiKey }) => {
      const holder = await connect(port, db, runtimeId, apiKey, INSTANCE_X);
      const legacy = await openPeer(port);
      try {
        sendHandshake(legacy, runtimeId, apiKey, undefined);
        await expectRefused(legacy);
        expect((await readRuntime(db, runtimeId)).activeConnectionId).toBe(holder.connectionId);
      } finally {
        holder.ws.terminate();
        legacy.ws.terminate();
      }
    });
  });

  it("refuses another instance while a session on another replica holds a fresh lease", async () => {
    await withServer(async ({ db, port, runtimeId, apiKey }) => {
      const remote = await seedRemoteHolder(db, runtimeId, { leaseAt: new Date() });
      const intruder = await openPeer(port);
      try {
        sendHandshake(intruder, runtimeId, apiKey, INSTANCE_Y);
        await expectRefused(intruder);
        const after = await readRuntime(db, runtimeId);
        expect(after.activeConnectionId).toBe(remote.connectionId);
        expect(after.activeConnectionSeq).toBe(remote.seq);
        expect(isRuntimeConnected(runtimeId)).toBe(false);
      } finally {
        intruder.ws.terminate();
      }
    });
  });

  it("lets the holding process reconnect through another replica immediately", async () => {
    await withServer(async ({ db, port, runtimeId, apiKey }) => {
      const remote = await seedRemoteHolder(db, runtimeId, { leaseAt: new Date() });
      const reconnect = await connect(port, db, runtimeId, apiKey, INSTANCE_X);
      try {
        const after = await readRuntime(db, runtimeId);
        expect(after.activeConnectionSeq).toBe(remote.seq + 1);
        expect(after.activeInstanceId).toBe(INSTANCE_X);
        expect(isRuntimeConnected(runtimeId)).toBe(true);
      } finally {
        reconnect.ws.terminate();
      }
    });
  });

  it("lets another instance take over a stale lease", async () => {
    await withServer(async ({ db, port, runtimeId, apiKey }) => {
      await seedRemoteHolder(db, runtimeId, { leaseAt: new Date(Date.now() - 120_000) });
      const replacement = await connect(port, db, runtimeId, apiKey, INSTANCE_Y);
      try {
        const after = await readRuntime(db, runtimeId);
        expect(after.activeInstanceId).toBe(INSTANCE_Y);
        expect(replacement.closeCode()).toBeUndefined();
      } finally {
        replacement.ws.terminate();
      }
    });
  });

  it("lets another instance in when no connection is active, whatever the lease says", async () => {
    await withServer(async ({ db, port, runtimeId, apiKey }) => {
      await seedRemoteHolder(db, runtimeId, { leaseAt: new Date(), connectionId: null });
      const replacement = await connect(port, db, runtimeId, apiKey, INSTANCE_Y);
      try {
        expect((await readRuntime(db, runtimeId)).activeInstanceId).toBe(INSTANCE_Y);
      } finally {
        replacement.ws.terminate();
      }
    });
  });
});

describe("connection lease refresh", () => {
  it("advances the lease on a runtime ping from the holding socket", async () => {
    await withServer(async ({ db, port, runtimeId, apiKey }) => {
      const holder = await connect(port, db, runtimeId, apiKey, INSTANCE_X);
      try {
        const old = new Date(Date.now() - 45_000);
        await db.update(runtimes).set({ connectionLeaseAt: old }).where(eq(runtimes.id, runtimeId));
        holder.ws.ping();
        await waitFor(
          async () =>
            ((await readRuntime(db, runtimeId)).connectionLeaseAt?.getTime() ?? 0) > old.getTime(),
          { message: "ping never refreshed the lease" },
        );
      } finally {
        holder.ws.terminate();
      }
    });
  });

  it("does not refresh for a superseded session", async () => {
    await withServer(async ({ db, port, runtimeId, apiKey }) => {
      const first = await connect(port, db, runtimeId, apiKey, INSTANCE_X);
      const firstSeq = must((await readRuntime(db, runtimeId)).activeConnectionSeq, "seq");
      const second = await connect(port, db, runtimeId, apiKey, INSTANCE_X);
      try {
        const old = new Date(Date.now() - 45_000);
        await db.update(runtimes).set({ connectionLeaseAt: old }).where(eq(runtimes.id, runtimeId));
        expect(
          await refreshRuntimeConnectionLease(db, runtimeId, first.connectionId, firstSeq),
        ).toBe(false);
        expect((await readRuntime(db, runtimeId)).connectionLeaseAt?.getTime()).toBe(old.getTime());
      } finally {
        first.ws.terminate();
        second.ws.terminate();
      }
    });
  });
});

describe("connection lease expiry", () => {
  const STALE_MS = 120_000;

  async function seedSession(
    db: TestDb,
    runtimeId: string,
    opts: {
      leaseAt: Date | null;
      seq?: number | null;
      status?: "connected" | "idle";
    },
  ): Promise<{ connectionId: string }> {
    const connectionId = crypto.randomUUID();
    await db
      .update(runtimes)
      .set({
        status: opts.status ?? "connected",
        activeConnectionId: connectionId,
        activeConnectionSeq: opts.seq === undefined ? 7 : opts.seq,
        activeInstanceId: INSTANCE_X,
        connectionLeaseAt: opts.leaseAt,
      })
      .where(eq(runtimes.id, runtimeId));
    return { connectionId };
  }

  async function sweepAll(db: TestDb, now?: Date): Promise<number> {
    let released = 0;
    for (;;) {
      const items = await claimExpiredRuntimeConnections(db, { limit: 4, ...(now ? { now } : {}) });
      if (items.length === 0) return released;
      for (const item of items) await releaseExpiredRuntimeConnection(db, item);
      released += items.length;
    }
  }

  beforeEach(() => {
    resetLeaseExpiryStateForTests();
    ownerCas.conflict = false;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("treats a missing lease and a lease exactly TTL old as expired", async () => {
    await withServer(async ({ db, runtimeId }) => {
      const now = new Date("2026-01-01T00:00:00.000Z");
      const read = async () =>
        must(
          (
            await db
              .select({
                live: runtimeSessionLiveSql({ now }),
                expired: runtimeSessionExpiredSql({ now }),
              })
              .from(runtimes)
              .where(eq(runtimes.id, runtimeId))
          )[0],
          "runtime row",
        );
      const ttlMs = RUNTIME_CONNECTION_LEASE_TTL_SECONDS * 1000;
      await seedSession(db, runtimeId, { leaseAt: null });
      expect(await read()).toEqual({ live: false, expired: true });
      await seedSession(db, runtimeId, { leaseAt: new Date(now.getTime() - ttlMs) });
      expect(await read()).toEqual({ live: false, expired: true });
      await seedSession(db, runtimeId, { leaseAt: new Date(now.getTime() - ttlMs + 1) });
      expect(await read()).toEqual({ live: true, expired: false });
      await seedSession(db, runtimeId, { leaseAt: now, seq: null });
      expect(await read()).toEqual({ live: false, expired: false });
    });
  });

  it("releases a stale connected runtime, parks its agents and supersedes the old session", async () => {
    await withServer(async ({ db, runtimeId }) => {
      const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "idle" });
      await db
        .update(agents)
        .set({ runtimeId, pid: 4242, turnIncarnationId: crypto.randomUUID() })
        .where(eq(agents.id, s.coordinator.id));
      const { connectionId } = await seedSession(db, runtimeId, {
        leaseAt: new Date(Date.now() - STALE_MS),
      });
      expect(await sweepAll(db)).toBe(1);
      const after = await readRuntime(db, runtimeId);
      expect(after).toMatchObject({
        status: "disconnected",
        activeConnectionId: null,
        activeConnectionSeq: 8,
        connectionLeaseAt: null,
      });
      const agent = must(
        (await db.select().from(agents).where(eq(agents.id, s.coordinator.id)))[0],
        "agent",
      );
      expect(agent).toMatchObject({ pid: null, runtimeObservedState: "unknown" });
      expect(await refreshRuntimeConnectionLease(db, runtimeId, connectionId, 7)).toBe(false);
      await expect(
        db.transaction(async (tx) => {
          await sessionAuthority(runtimeId, connectionId, 7).assertHeld(tx);
        }),
      ).rejects.toBeInstanceOf(SessionSupersededError);
      expect(await claimExpiredRuntimeConnections(db, { limit: 4 })).toEqual([]);
    });
  });

  it("parks an agent whose row changed between the selection and its owner lock", async () => {
    await withServer(async ({ db, runtimeId }) => {
      const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "idle" });
      const agentId = s.coordinator.id;
      await db
        .update(agents)
        .set({ runtimeId, pid: 4243, turnIncarnationId: crypto.randomUUID() })
        .where(eq(agents.id, agentId));
      await seedSession(db, runtimeId, { leaseAt: new Date(Date.now() - STALE_MS) });
      // Once the close has read its live agents, an operator request changes the row.
      let changed = false;
      const transaction = db.transaction.bind(db);
      vi.spyOn(db, "transaction").mockImplementation(async (fn, config) => {
        const result = await transaction(fn, config);
        if (
          !changed &&
          Array.isArray(result) &&
          result.some((row) => (row as { id?: number } | null)?.id === agentId)
        ) {
          changed = true;
          await db.update(agents).set({ resumeNudgePending: true }).where(eq(agents.id, agentId));
        }
        return result;
      });
      expect(await sweepAll(db)).toBe(1);
      expect(changed).toBe(true);
      expect(await readRuntime(db, runtimeId)).toMatchObject({
        status: "disconnected",
        activeConnectionId: null,
      });
      expect(
        must((await db.select().from(agents).where(eq(agents.id, agentId)))[0], "agent"),
      ).toMatchObject({ pid: null, runtimeObservedState: "unknown" });
    });
  });

  it("keeps the session for a later pass when an agent's disconnect conflicts", async () => {
    await withServer(async ({ db, runtimeId }) => {
      const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "idle" });
      const agentId = s.coordinator.id;
      await db
        .update(agents)
        .set({ runtimeId, pid: 4244, turnIncarnationId: crypto.randomUUID() })
        .where(eq(agents.id, agentId));
      const { connectionId } = await seedSession(db, runtimeId, {
        leaseAt: new Date(Date.now() - STALE_MS),
      });
      ownerCas.conflict = true;
      expect(await sweepAll(db)).toBe(1);
      expect(await readRuntime(db, runtimeId)).toMatchObject({
        status: "connected",
        activeConnectionId: connectionId,
        activeConnectionSeq: 8,
        connectionLeaseAt: null,
      });
      expect(
        must((await db.select().from(agents).where(eq(agents.id, agentId)))[0], "agent").pid,
      ).toBe(4244);
      // Backed off in this process; the next pass after the backoff finishes it.
      expect(await claimExpiredRuntimeConnections(db, { limit: 4 })).toEqual([]);
      ownerCas.conflict = false;
      resetLeaseExpiryStateForTests();
      expect(await sweepAll(db)).toBe(1);
      expect(await readRuntime(db, runtimeId)).toMatchObject({
        status: "disconnected",
        activeConnectionId: null,
        activeConnectionSeq: 9,
      });
      expect(
        must((await db.select().from(agents).where(eq(agents.id, agentId)))[0], "agent"),
      ).toMatchObject({ pid: null, runtimeObservedState: "unknown" });
    });
  });

  it("keeps an asleep runtime idle and handles a row without lease or sequence", async () => {
    await withServer(async ({ db, runtimeId }) => {
      await seedSession(db, runtimeId, { leaseAt: null, seq: null, status: "idle" });
      expect(await sweepAll(db)).toBe(1);
      expect(await readRuntime(db, runtimeId)).toMatchObject({
        status: "idle",
        activeConnectionId: null,
        activeConnectionSeq: 1,
      });
    });
  });

  it("leaves a fresh lease and a replaced session alone", async () => {
    await withServer(async ({ db, runtimeId }) => {
      await seedSession(db, runtimeId, { leaseAt: new Date() });
      expect(await claimExpiredRuntimeConnections(db, { limit: 4 })).toEqual([]);

      await seedSession(db, runtimeId, { leaseAt: new Date(Date.now() - STALE_MS) });
      const [item] = await claimExpiredRuntimeConnections(db, { limit: 4 });
      // A takeover lands between the claim and the release.
      const replacement = await seedSession(db, runtimeId, { leaseAt: new Date(), seq: 8 });
      await releaseExpiredRuntimeConnection(db, must(item, "claimed item"));
      expect(await readRuntime(db, runtimeId)).toMatchObject({
        status: "connected",
        activeConnectionId: replacement.connectionId,
        activeConnectionSeq: 8,
      });
    });
  });

  it("refuses to supersede a session whose lease refreshed after the claim", async () => {
    await withServer(async ({ db, runtimeId }) => {
      const { connectionId } = await seedSession(db, runtimeId, {
        leaseAt: new Date(Date.now() - STALE_MS),
      });
      const [item] = await claimExpiredRuntimeConnections(db, { limit: 4 });
      expect(await refreshRuntimeConnectionLease(db, runtimeId, connectionId, 7)).toBe(true);
      await releaseExpiredRuntimeConnection(db, must(item, "claimed item"));
      expect(await readRuntime(db, runtimeId)).toMatchObject({
        status: "connected",
        activeConnectionId: connectionId,
        activeConnectionSeq: 7,
      });
    });
  });

  it("claims oldest first within the limit and drains a 60-row backlog", async () => {
    await withServer(async ({ db, runtimeId }) => {
      const ids = [runtimeId];
      for (let i = 1; i < 60; i++) {
        ids.push(
          (
            await createTestRuntime(db, {
              accountId: crypto.randomUUID(),
              availableAdapters: CLAUDE_OPUS,
            })
          ).runtimeId,
        );
      }
      const base = Date.now() - STALE_MS;
      for (const [i, id] of ids.entries()) {
        await seedSession(db, id, { leaseAt: i === 59 ? null : new Date(base - i * 1000) });
      }
      const first = await claimExpiredRuntimeConnections(db, { limit: 4 });
      expect(first.map((item) => item.runtimeId)).toEqual([ids[59], ids[58], ids[57], ids[56]]);
      // A claim writes nothing: discarding it leaves every row claimable.
      expect(await claimExpiredRuntimeConnections(db, { limit: 4 })).toEqual(first);
      expect(await sweepAll(db)).toBe(60);
      const open = await db
        .select({ id: runtimes.id })
        .from(runtimes)
        .where(sql`${runtimes.activeConnectionId} IS NOT NULL`);
      expect(open).toEqual([]);
    });
  });

  it("backs off a runtime whose release fails", async () => {
    await withServer(async ({ db, runtimeId }) => {
      await seedSession(db, runtimeId, { leaseAt: new Date(Date.now() - STALE_MS) });
      const [item] = await claimExpiredRuntimeConnections(db, { limit: 4 });
      vi.spyOn(db, "transaction").mockRejectedValueOnce(new Error("db down"));
      expect(await releaseExpiredRuntimeConnection(db, must(item, "claimed item"))).toEqual({
        next: null,
      });
      expect(await claimExpiredRuntimeConnections(db, { limit: 4 })).toEqual([]);
      resetLeaseExpiryStateForTests();
      expect(await claimExpiredRuntimeConnections(db, { limit: 4 })).toHaveLength(1);
    });
  });

  it("uses the injected clock for both the claim and the release", async () => {
    await withServer(async ({ db, runtimeId }) => {
      await seedSession(db, runtimeId, { leaseAt: new Date() });
      const later = new Date(Date.now() + STALE_MS);
      expect(await claimExpiredRuntimeConnections(db, { limit: 4 })).toEqual([]);
      expect(await sweepAll(db, later)).toBe(1);
      expect((await readRuntime(db, runtimeId)).activeConnectionId).toBeNull();
    });
  });

  it("runs a duplicate item once", async () => {
    await withServer(async ({ db, runtimeId }) => {
      await seedSession(db, runtimeId, { leaseAt: new Date(Date.now() - STALE_MS) });
      const item = must((await claimExpiredRuntimeConnections(db, { limit: 4 }))[0], "item");
      await Promise.all([
        releaseExpiredRuntimeConnection(db, item),
        releaseExpiredRuntimeConnection(db, item),
      ]);
      expect((await readRuntime(db, runtimeId)).activeConnectionSeq).toBe(8);
    });
  });

  it("an aborted release or close leaves the row for the next pass", async () => {
    await withServer(async ({ db, runtimeId }) => {
      const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "idle" });
      const { connectionId } = await seedSession(db, runtimeId, {
        leaseAt: new Date(Date.now() - STALE_MS),
      });
      const aborted = AbortSignal.abort();
      const item = must((await claimExpiredRuntimeConnections(db, { limit: 4 }))[0], "item");
      await releaseExpiredRuntimeConnection(db, item, aborted);
      expect(await readRuntime(db, runtimeId)).toMatchObject({
        activeConnectionId: connectionId,
        activeConnectionSeq: 7,
      });
      expect(
        await closeRuntimeSession(db, runtimeId, sessionAuthority(runtimeId, connectionId, 7), {
          signal: aborted,
        }),
      ).toBe("aborted");
      expect((await readRuntime(db, runtimeId)).activeConnectionId).toBe(connectionId);
      expect(await dispatchPendingInputsForAgent(db, s.coordinator.id, { signal: aborted })).toBe(
        "queue",
      );
      expect(await sweepAll(db)).toBe(1);
      expect((await readRuntime(db, runtimeId)).activeConnectionId).toBeNull();
    });
  });

  it("closes the held socket without readmission once its session is released", async () => {
    await withServer(async ({ db, port, runtimeId, apiKey }) => {
      const holder = await connect(port, db, runtimeId, apiKey, INSTANCE_X);
      try {
        await db
          .update(runtimes)
          .set({ connectionLeaseAt: new Date(Date.now() - STALE_MS) })
          .where(eq(runtimes.id, runtimeId));
        expect(await sweepAll(db)).toBe(1);
        holder.ws.ping();
        await waitFor(() => holder.ws.readyState === WebSocket.CLOSED, {
          message: "released socket was never closed",
        });
        expect(holder.closeCode()).not.toBe(4001);
      } finally {
        holder.ws.terminate();
      }
    });
  });
});

type ServerSocket = NonNullable<ReturnType<typeof stubRuntimeSocketForTests>>;

/** Admit `peer` and, unless told otherwise, reconcile its initial ActiveAgents snapshot. */
async function admit(
  peer: Peer,
  runtimeId: string,
  apiKey: string,
  instanceId: string,
  opts: { snapshot: boolean } = { snapshot: true },
): Promise<ServerSocket> {
  sendHandshake(peer, runtimeId, apiKey, instanceId);
  await peer.ws.waitForAdmission();
  if (opts.snapshot) {
    peer.ws.send(JSON.stringify(signalEnvelope(activeAgentsSignal([], peer.connectionId))));
    await peer.ws.waitForReady();
  }
  return must(stubRuntimeSocketForTests(runtimeId), "server socket");
}

describe("control-plane heartbeat", () => {
  it("terminates a holder that stopped answering and admits the replacement process", async () => {
    await withServer(async ({ db, port, runtimeId, apiKey }) => {
      // A pod killed without FIN/RST: the socket stays open, nothing answers.
      const holder = await openPeer(port, { autoPong: false });
      const intruder = await openPeer(port);
      let replacement: Peer | undefined;
      try {
        await admit(holder, runtimeId, apiKey, INSTANCE_X);
        sendHandshake(intruder, runtimeId, apiKey, INSTANCE_Y);
        await expectRefused(intruder);

        // The first probe arms the reaper; the next pass finds no frame back.
        const pinged = once(holder.ws, "ping");
        sweepRuntimeHeartbeats();
        await pinged;
        sweepRuntimeHeartbeats();

        await waitFor(() => holder.ws.readyState === WebSocket.CLOSED, {
          message: "silent holder was never terminated",
        });
        await waitFor(async () => (await readRuntime(db, runtimeId)).activeConnectionId === null, {
          message: "close cleanup never released the session",
        });
        replacement = await connect(port, db, runtimeId, apiKey, INSTANCE_Y);
        expect((await readRuntime(db, runtimeId)).activeInstanceId).toBe(INSTANCE_Y);
      } finally {
        holder.ws.terminate();
        intruder.ws.terminate();
        replacement?.ws.terminate();
      }
    });
  });

  it("keeps a socket whose Pong answers the heartbeat Ping", async () => {
    await withServer(async ({ port, runtimeId, apiKey }) => {
      const peer = await openPeer(port);
      try {
        const serverSocket = await admit(peer, runtimeId, apiKey, INSTANCE_X);
        for (let probe = 0; probe < 2; probe += 1) {
          const ponged = once(serverSocket, "pong");
          sweepRuntimeHeartbeats();
          await ponged;
        }
        sweepRuntimeHeartbeats();
        expect(serverSocket.readyState).toBe(WebSocket.OPEN);
        expect(authorityForRuntime(runtimeId)?.connectionId).toBe(peer.connectionId);
      } finally {
        peer.ws.terminate();
      }
    });
  });

  it("skips a socket whose reads are paused", async () => {
    await withServer(async ({ port, runtimeId, apiKey }) => {
      const peer = await openPeer(port);
      try {
        const serverSocket = await admit(peer, runtimeId, apiKey, INSTANCE_X);
        const ping = vi.spyOn(serverSocket, "ping");
        serverSocket.pause();
        for (let pass = 0; pass < 3; pass += 1) sweepRuntimeHeartbeats();
        expect(ping).not.toHaveBeenCalled();
        expect(serverSocket.readyState).toBe(WebSocket.OPEN);

        // First seen while paused, the socket still has its Pong tracked.
        serverSocket.resume();
        for (let probe = 0; probe < 2; probe += 1) {
          const ponged = once(serverSocket, "pong");
          sweepRuntimeHeartbeats();
          await ponged;
        }
        sweepRuntimeHeartbeats();
        expect(serverSocket.readyState).toBe(WebSocket.OPEN);
      } finally {
        peer.ws.terminate();
      }
    });
  });

  it("does not probe an admitted socket before its initial ActiveAgents frame", async () => {
    await withServer(async ({ port, runtimeId, apiKey }) => {
      // The runtime computes its snapshot without reading the socket.
      const peer = await openPeer(port, { autoPong: false });
      try {
        const serverSocket = await admit(peer, runtimeId, apiKey, INSTANCE_X, { snapshot: false });
        const ping = vi.spyOn(serverSocket, "ping");
        for (let pass = 0; pass < 3; pass += 1) sweepRuntimeHeartbeats();
        expect(ping).not.toHaveBeenCalled();
        expect(serverSocket.readyState).toBe(WebSocket.OPEN);
      } finally {
        peer.ws.terminate();
      }
    });
  });

  it("schedules the sweep every interval until the server closes", () => {
    vi.useFakeTimers();
    try {
      const server = new EventEmitter();
      const sweep = vi.fn();
      startRuntimeHeartbeat(server, RUNTIME_HEARTBEAT_INTERVAL_MS, sweep);
      vi.advanceTimersByTime(RUNTIME_HEARTBEAT_INTERVAL_MS - 1);
      expect(sweep).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(sweep).toHaveBeenCalledTimes(1);
      server.emit("close");
      vi.advanceTimersByTime(RUNTIME_HEARTBEAT_INTERVAL_MS * 2);
      expect(sweep).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
