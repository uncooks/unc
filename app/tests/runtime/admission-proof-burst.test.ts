import { getColumns } from "drizzle-orm";
import { runtimeStateStreamCursors } from "@/server/db/schema";
import { randomBytes, randomUUID } from "node:crypto";
import type { Socket } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { DrizzleQueryError, eq } from "drizzle-orm";
import {
  accounts,
  members,
  projects,
  users,
  runtimes,
  runtimeSignalReceipts,
} from "@/server/db/schema";
import {
  isRuntimeConnected,
  localReadySessions,
  logAdmissionError,
  sweepRuntimeHeartbeats,
} from "@/server/runtime/connection";
import {
  controlPlaneToRuntimeMessageSchema,
  handshakeAckSchema,
  RUNTIME_PROTOCOL_VERSION,
  signalAckSchema,
} from "@/server/runtime/protocol";
import {
  DEFAULT_RUNTIME_WS_ADMISSION_LIMITS,
  RuntimePreAuthGate,
  RuntimeWsAdmission,
  RuntimeWsReservation,
  type PreAuthFrameKind,
} from "@/server/runtime/ws-admission";
import { generateAccountKeyPair } from "@/server/kbs/hpke-node";
import { KbsUnavailableError, LocalKbsBroker } from "@/server/kbs/key-broker";
import * as userSignals from "@/server/engine/user-signals";
import { admissionProofFor, issueTestAdmissionToken } from "../helpers/runtime-admission";
import {
  ADMISSION_POP_INFO,
  createHpkeSuite,
  decodeBase64Url,
  encodeBase64Url,
  utf8,
} from "@/lib/sealed-secret";
import type { JsonValue } from "@/lib/json-value";
import { activeAgentsSnapshotDigest } from "@/server/runtime/snapshot-digest";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import {
  startRuntimeWsTestServer,
  type RuntimeWsTestServerOptions,
} from "../helpers/runtime-ws-server";
import { waitFor } from "../helpers/assert";
import { getAuth } from "@/server/auth/auth";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { signUpAndCreateOrganization } from "../helpers/fixtures";
import { warmProjectRepository } from "@/server/engine/project-repo-warmup";
import { provisionTestAccountKeys, seedProjectGitToken } from "../helpers/secrets";

// A single small TCP write makes ws parse all these frames before its pause
// takes effect. Each frame has the RFC 6455 client mask.
function maskedFrame(text: string): Buffer {
  const payload = Buffer.from(text);
  const mask = randomBytes(4);
  const header =
    payload.length < 126 ? Buffer.from([0x81, 0x80 | payload.length]) : Buffer.alloc(4);
  if (payload.length >= 126) {
    header[0] = 0x81;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
  }
  const masked = Buffer.from(payload);
  for (let i = 0; i < masked.length; i++) masked[i] = (masked[i] ?? 0) ^ (mask[i % 4] ?? 0);
  return Buffer.concat([header, mask, masked]);
}
function rawText(raw: WebSocket.RawData): string {
  return Array.isArray(raw)
    ? Buffer.concat(raw).toString()
    : Buffer.from(raw as ArrayBuffer).toString();
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const envelope = (signal: object, signalId = randomUUID()) => ({
  v: RUNTIME_PROTOCOL_VERSION,
  kind: "signal",
  signalId,
  signal,
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function burstScenario(overCap: boolean) {
  vi.stubEnv("LOCAL_KBS_MASTER_KEY", "ab".repeat(32));
  const { db, pglite } = await createTestDatabase();
  const releaseProof = deferred();
  const processed: string[] = [];
  const parsedFrames: PreAuthFrameKind[] = [];
  // oxlint-disable-next-line typescript/unbound-method -- call supplies the gate receiver
  const onFrame = RuntimePreAuthGate.prototype.onFrame;
  vi.spyOn(RuntimePreAuthGate.prototype, "onFrame").mockImplementation(function (
    this: RuntimePreAuthGate,
    kind,
  ) {
    parsedFrames.push(kind);
    return onFrame.call(this, kind);
  });
  const warning = vi.spyOn(console, "warn");
  const server = await startRuntimeWsTestServer({
    observeAdmissionProof: () => releaseProof.promise,
    afterSignal: (signal, ctx) => {
      if (signal.type !== "Handshake") processed.push(ctx.signalId);
    },
  });
  let ws: WebSocket | undefined;
  const pair = await generateAccountKeyPair();
  try {
    await db
      .insert(accounts)
      .values({ id: "account", slug: "burst-account", createdAt: new Date() });
    const runtime = await createTestRuntime(db, { accountId: "account" });
    const admissionToken = await issueTestAdmissionToken(db, runtime, pair.publicKey);
    const connectionId = randomUUID();
    // Never answers the heartbeat, so a probe is observable as termination.
    ws = new WebSocket(`ws://127.0.0.1:${String(server.port)}/ws/runtime`, { autoPong: false });
    const socket = ws;
    const closed = new Promise<number>((resolve) => socket.once("close", resolve));
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    const ackFrame = new Promise<string>((resolve, reject) => {
      socket.once("message", (raw) => {
        resolve(rawText(raw));
      });
      socket.once("close", () => {
        reject(new Error("Socket closed before admission ack"));
      });
    });
    socket.send(
      JSON.stringify(
        envelope({
          type: "Handshake",
          store: { encrypted: false, tokenKid: null },
          connectionId,
          instanceId: randomUUID(),
          runtimeId: runtime.runtimeId,
          admission: {
            kind: "local",
            admissionToken: admissionToken,
            runtimePublicKey: pair.publicKey,
          },

          version: "burst-test",
          availableAdapters: [],
        }),
      ),
    );
    const ack = handshakeAckSchema.parse(JSON.parse(await ackFrame));
    const suite = createHpkeSuite();
    if (!ack.popChallenge) throw new Error("Expected local admission challenge");
    const recipient = await suite.createRecipientContext({
      recipientKey: await suite.kem.deserializePrivateKey(pair.privateKey),
      enc: decodeBase64Url(ack.popChallenge.enc),
      info: utf8.encode(ADMISSION_POP_INFO),
    });
    const pop = new Uint8Array(
      await recipient.open(decodeBase64Url(ack.popChallenge.ct), utf8.encode(connectionId)),
    );
    const proof = {
      v: RUNTIME_PROTOCOL_VERSION,
      kind: "admissionProof",
      connectionId,
      admissionToken,
      pop: encodeBase64Url(pop),
    };
    pop.fill(0);
    const order = { streamEpoch: randomUUID(), stateSequenceHighWater: 0 };
    const snapshotId = randomUUID();
    const snapshot = envelope(
      {
        type: "ActiveAgents",
        connectionId,
        ...order,
        snapshotDigest: activeAgentsSnapshotDigest([], order),
        agents: [],
      },
      snapshotId,
    );
    const count = overCap ? DEFAULT_RUNTIME_WS_ADMISSION_LIMITS.maxPendingDurableFrames + 2 : 64;
    const ids = Array.from({ length: count }, () => randomUUID());
    const burst = Buffer.concat([
      maskedFrame(JSON.stringify(proof)),
      maskedFrame(JSON.stringify(snapshot)),
      ...ids.map((id) =>
        maskedFrame(JSON.stringify(envelope({ type: "AuthComplete", adapterType: "claude" }, id))),
      ),
    ]);
    expect(burst.length).toBeLessThan(16 * 1024);
    const acked: string[] = [];
    socket.on("message", (raw) => {
      const parsed = signalAckSchema.safeParse(JSON.parse(rawText(raw)) as JsonValue);
      if (parsed.success) acked.push(parsed.data.signalId);
    });
    (socket as WebSocket & { _socket: Socket })._socket.write(burst);
    if (overCap) {
      expect(await closed).toBe(1008);
      expect(
        warning.mock.calls.some(
          ([message]) => typeof message === "string" && message.includes("proof frame budget"),
        ),
      ).toBe(true);
      releaseProof.resolve();
      await server.idle();
      expect(processed).toEqual([]);
      expect(acked).toEqual([]);
      expect(isRuntimeConnected(runtime.runtimeId)).toBe(false);
      expect(await db.select().from(runtimeSignalReceipts)).toHaveLength(0);
    } else {
      await waitFor(() => parsedFrames.length === 67, {
        timeout: 10_000,
        message: "66-frame proof burst was not parsed before admission",
      });
      expect(processed).toEqual([]);
      expect(isRuntimeConnected(runtime.runtimeId)).toBe(false);
      expect(localReadySessions()).toEqual([]);
      const [pendingRuntime] = await db
        .select({ seq: runtimes.activeConnectionSeq })
        .from(runtimes)
        .where(eq(runtimes.id, runtime.runtimeId));
      expect(pendingRuntime?.seq).toBeNull();
      releaseProof.resolve();
      await waitFor(() => acked.length === 64, {
        timeout: 20_000,
        message: "buffered outbox was not acknowledged",
      });
      expect(processed).toEqual([snapshotId, ...ids]);
      expect(acked).toEqual(ids);
      expect(isRuntimeConnected(runtime.runtimeId)).toBe(true);
      expect(localReadySessions()).toEqual([
        expect.objectContaining({ runtimeId: runtime.runtimeId, connectionId }),
      ]);
      expect(await db.select().from(runtimeSignalReceipts)).toHaveLength(64);

      // The snapshot parsed before authority installation still made this
      // session heartbeat-eligible.
      const pinged = new Promise<void>((resolve) =>
        socket.once("ping", () => {
          resolve();
        }),
      );
      sweepRuntimeHeartbeats();
      await pinged;
      sweepRuntimeHeartbeats();
      expect(await closed).toBe(1006);
    }
  } finally {
    releaseProof.resolve();
    pair.privateKey.fill(0);
    ws?.terminate();
    await server.idle();
    await server.close();
    await destroyTestDatabase(pglite);
  }
}

it(
  "admits a single-read proof, ActiveAgents and 64-frame outbox burst in order",
  () => burstScenario(false),
  30_000,
);
it(
  "closes an over-cap proof burst without applying or acknowledging buffered frames",
  () => burstScenario(true),
  30_000,
);

it("bounds proof bytes by the durable budget and retains the original deadline", () => {
  vi.useFakeTimers();
  const limits = {
    ...DEFAULT_RUNTIME_WS_ADMISSION_LIMITS,
    authTimeoutMs: 100,
    preAuthMaxBytes: 100,
    maxPendingDurableBytes: 200,
  };
  const admission = new RuntimeWsAdmission(limits);
  const reservation = admission.tryReserve("source");
  if (!(reservation instanceof RuntimeWsReservation)) throw new Error("Reservation refused");
  const terminate = vi.fn();
  const gate = new RuntimePreAuthGate(reservation, limits, {
    terminate,
    pause: vi.fn(),
    resume: vi.fn(),
  });
  try {
    gate.onTransportBytes(90);
    gate.onFrame("handshake");
    expect(gate.onAwaitingProof()).toBe(true);
    gate.onHandshakeSettled();
    vi.advanceTimersByTime(50);
    gate.onFrame("proof");
    gate.onTransportBytes(100);
    expect(terminate).not.toHaveBeenCalled();
    vi.advanceTimersByTime(50);
    expect(terminate).toHaveBeenCalledWith("authentication deadline");
    gate.onProofSettled();
    reservation.endTransport();
    expect(reservation.isReleased).toBe(true);
  } finally {
    gate.dispose();
    vi.useRealTimers();
  }
});

it("rejects proof bytes over the durable cap and keeps the waiting-proof byte cap strict", () => {
  const limits = {
    ...DEFAULT_RUNTIME_WS_ADMISSION_LIMITS,
    preAuthMaxBytes: 100,
    maxPendingDurableBytes: 200,
  };
  for (const proving of [false, true]) {
    const admission = new RuntimeWsAdmission(limits);
    const reservation = admission.tryReserve("source");
    if (!(reservation instanceof RuntimeWsReservation)) throw new Error("Reservation refused");
    const terminate = vi.fn();
    const gate = new RuntimePreAuthGate(reservation, limits, {
      terminate,
      pause: vi.fn(),
      resume: vi.fn(),
    });
    try {
      gate.onFrame("handshake");
      gate.onAwaitingProof();
      gate.onHandshakeSettled();
      if (proving) gate.onFrame("proof");
      gate.onTransportBytes(proving ? 200 : 100);
      expect(terminate).not.toHaveBeenCalled();
      gate.onTransportBytes(1);
      expect(terminate).toHaveBeenCalledWith(
        proving ? "proof byte budget" : "pre-auth byte budget",
      );
      gate.onProofSettled();
      reservation.endTransport();
      expect(reservation.isReleased).toBe(true);
    } finally {
      gate.dispose();
    }
  }
});

interface AdmissionPeer {
  ws: WebSocket;
  ack: import("@/server/runtime/protocol").HandshakeAckMessage;
  proof: import("@/server/runtime/protocol").AdmissionProofMessage;
  closed: Promise<number>;
}

async function stagePeer(
  db: import("@/server/db/client").AppDb,
  port: number,
  runtime: { runtimeId: string; apiKey: string },
  instanceId: string,
  draining = false,
): Promise<AdmissionPeer> {
  const pair = await generateAccountKeyPair();
  const admissionToken = await issueTestAdmissionToken(db, runtime, pair.publicKey);
  const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/runtime`);
  const closed = new Promise<number>((resolve) => ws.once("close", resolve));
  try {
    await new Promise<void>((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });
    const received = new Promise<string>((resolve, reject) => {
      ws.once("message", (raw) => {
        resolve(rawText(raw));
      });
      ws.once("close", (code) => {
        reject(new Error(`Closed before HandshakeAck: ${String(code)}`));
      });
    });
    ws.send(
      JSON.stringify(
        envelope({
          type: "Handshake",
          store: { encrypted: false, tokenKid: null },
          connectionId: randomUUID(),
          instanceId,
          draining,
          runtimeId: runtime.runtimeId,
          admission: {
            kind: "local",
            admissionToken: admissionToken,
            runtimePublicKey: pair.publicKey,
          },

          version: "admission-test",
          availableAdapters: [],
        }),
      ),
    );
    const ack = handshakeAckSchema.parse(JSON.parse(await received));
    return {
      ws,
      ack,
      proof: await admissionProofFor(ack, pair.privateKey, admissionToken),
      closed,
    };
  } catch (error) {
    ws.terminate();
    throw error;
  } finally {
    pair.privateKey.fill(0);
  }
}

async function admissionScenario(
  run: (args: {
    db: Awaited<ReturnType<typeof createTestDatabase>>["db"];
    pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
    server: Awaited<ReturnType<typeof startRuntimeWsTestServer>>;
    runtime: { runtimeId: string; apiKey: string };
    stage: (draining?: boolean) => Promise<AdmissionPeer>;
  }) => Promise<void>,
  authTimeoutMs = 5_000,
  serverOptions: RuntimeWsTestServerOptions = {},
) {
  const { db, pglite } = await createTestDatabase();
  const server = await startRuntimeWsTestServer({
    ...serverOptions,
    admission: { limits: { authTimeoutMs } },
  });
  const peers: AdmissionPeer[] = [];
  try {
    await db
      .insert(accounts)
      .values({ id: "account", slug: "admission-account", createdAt: new Date() });
    const runtime = await createTestRuntime(db, { accountId: "account" });
    const instanceId = randomUUID();
    await run({
      db,
      pglite,
      server,
      runtime,
      stage: async (draining = false) => {
        const peer = await stagePeer(db, server.port, runtime, instanceId, draining);
        peers.push(peer);
        await server.idle();
        return peer;
      },
    });
  } finally {
    peers.forEach((peer) => {
      peer.ws.terminate();
    });
    await server.idle();
    await server.close();
    await destroyTestDatabase(pglite);
  }
}

it("closes an unproved handshake at its deadline without replacing an installed session", async () => {
  await admissionScenario(async ({ db, runtime, stage }) => {
    const installed = await stage();
    installed.ws.send(JSON.stringify(installed.proof));
    await waitFor(() => isRuntimeConnected(runtime.runtimeId));
    const [before] = await db.select().from(runtimes).where(eq(runtimes.id, runtime.runtimeId));
    const pending = await stage();
    expect(await pending.closed).toBe(1008);
    expect(installed.ws.readyState).toBe(WebSocket.OPEN);
    expect(isRuntimeConnected(runtime.runtimeId)).toBe(true);
    const [after] = await db.select().from(runtimes).where(eq(runtimes.id, runtime.runtimeId));
    expect(after?.activeConnectionId).toBe(before?.activeConnectionId);
    expect(after?.activeConnectionSeq).toBe(before?.activeConnectionSeq);
    expect(after?.status).toBe("connected");
  }, 750);
});

it.each([false, true])(
  "rejects an older staged ordinal with newer proof installed=%s",
  async (installNewer) => {
    await admissionScenario(async ({ db, runtime, stage }) => {
      const old = await stage();
      const newer = await stage();
      if (installNewer) {
        newer.ws.send(JSON.stringify(newer.proof));
        await waitFor(() => isRuntimeConnected(runtime.runtimeId));
      }
      old.ws.send(JSON.stringify(old.proof));
      expect(await old.closed).toBe(1008);
      if (!installNewer) {
        expect(isRuntimeConnected(runtime.runtimeId)).toBe(false);
        newer.ws.send(JSON.stringify(newer.proof));
        await waitFor(() => isRuntimeConnected(runtime.runtimeId));
      }
      const [row] = await db.select().from(runtimes).where(eq(runtimes.id, runtime.runtimeId));
      expect(row?.activeConnectionId).toBe(newer.ack.connectionId);
      expect(newer.ws.readyState).toBe(WebSocket.OPEN);
      expect(await db.select().from(runtimeSignalReceipts)).toHaveLength(0);
    });
  },
);

it("rejects a changed key-set fingerprint between staging and proof", async () => {
  await admissionScenario(async ({ db, runtime, stage }) => {
    const peer = await stage();
    await db.transaction((tx) => new LocalKbsBroker(tx).rotateAccountKey(tx, "account"));
    peer.ws.send(JSON.stringify(peer.proof));
    expect(await peer.closed).toBe(4001);
    expect(isRuntimeConnected(runtime.runtimeId)).toBe(false);
    const [row] = await db.select().from(runtimes).where(eq(runtimes.id, runtime.runtimeId));
    expect(row?.activeConnectionSeq).toBeNull();
  });
});

it("closes duplicate proof frames without creating a durable signal receipt", async () => {
  await admissionScenario(async ({ db, runtime, stage }) => {
    const peer = await stage();
    peer.ws.send(JSON.stringify(peer.proof));
    await waitFor(() => isRuntimeConnected(runtime.runtimeId));
    peer.ws.send(JSON.stringify(peer.proof));
    expect(await peer.closed).toBe(1008);
    expect(await db.select().from(runtimeSignalReceipts)).toHaveLength(0);
  });
});

it("requires a fresh admission after the ping key-set recheck closes with 4001", async () => {
  await admissionScenario(async ({ db, runtime, stage }) => {
    const peer = await stage();
    peer.ws.send(JSON.stringify(peer.proof));
    await waitFor(() => isRuntimeConnected(runtime.runtimeId));
    await db.transaction((tx) => new LocalKbsBroker(tx).rotateAccountKey(tx, "account"));
    peer.ws.ping();
    expect(await peer.closed).toBe(4001);
    const fresh = await stage();
    expect(fresh.ack).not.toHaveProperty("accountKeys");
    fresh.ws.send(JSON.stringify(fresh.proof));
    await waitFor(() => isRuntimeConnected(runtime.runtimeId));
  });
});

it("rejects a proof before Handshake and a proof whose runtime row disappears", async () => {
  await admissionScenario(async ({ db, server, runtime, stage }) => {
    const peer = await stage();
    const unauthenticated = new WebSocket(`ws://127.0.0.1:${String(server.port)}/ws/runtime`);
    try {
      const closed = new Promise<number>((resolve) => unauthenticated.once("close", resolve));
      await new Promise<void>((resolve) => unauthenticated.once("open", resolve));
      unauthenticated.send(JSON.stringify(peer.proof));
      expect(await closed).toBe(1008);
      await db.delete(runtimes).where(eq(runtimes.id, runtime.runtimeId));
      peer.ws.send(JSON.stringify(peer.proof));
      expect(await peer.closed).toBe(1008);
      expect(isRuntimeConnected(runtime.runtimeId)).toBe(false);
    } finally {
      unauthenticated.terminate();
    }
  });
});

async function assignRuntimeToTwoAccountUser(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  runtimeId: string,
  pinnedAccountId = "account",
) {
  await db
    .insert(users)
    .values({ id: "runtime-owner", name: "Runtime owner", email: "runtime-owner@example.test" });
  await db
    .insert(accounts)
    .values({ id: "other-account", slug: "other-admission-account", createdAt: new Date() });
  await db.insert(members).values([
    {
      id: "pinned-member",
      userId: "runtime-owner",
      organizationId: "account",
      role: "member",
      createdAt: new Date(),
    },
    {
      id: "other-member",
      userId: "runtime-owner",
      organizationId: "other-account",
      role: "member",
      createdAt: new Date(),
    },
  ]);
  await db
    .update(runtimes)
    .set({ assigneeUserId: "runtime-owner", accountId: pinnedAccountId })
    .where(eq(runtimes.id, runtimeId));
}

it("rejects a staged proof after member.remove commits", async () => {
  await admissionScenario(async ({ db, runtime, stage }) => {
    const { headers, userId } = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "admission-admin@example.test",
      password: "password12345",
      handle: "admission-admin",
      organizationHandle: "admission-admin-account",
    });
    await db.insert(members).values({
      id: "admin-member",
      userId,
      organizationId: "account",
      role: "admin",
      createdAt: new Date(),
    });
    await assignRuntimeToTwoAccountUser(db, runtime.runtimeId);
    const peer = await stage();
    expect(peer.ack).not.toHaveProperty("accountKeys");
    const ctx = await createTRPCContext(headers);
    ctx.db = db;
    await appRouter
      .createCaller(ctx)
      .member.remove({ accountId: "account", memberId: "pinned-member" });
    expect(await db.select().from(members).where(eq(members.id, "pinned-member"))).toEqual([]);
    peer.ws.send(JSON.stringify(peer.proof));
    expect(await peer.closed).toBe(1008);
    expect(isRuntimeConnected(runtime.runtimeId)).toBe(false);
    const [row] = await db.select().from(runtimes).where(eq(runtimes.id, runtime.runtimeId));
    expect(row).toBeUndefined();
  });
});

it("keeps a runtime pinned to another account dispatchable after member.remove", async () => {
  await admissionScenario(async ({ db, runtime, stage }) => {
    const { headers, userId } = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "scoped-removal-admin@example.test",
      password: "password12345",
      handle: "scoped-removal-admin",
      organizationHandle: "scoped-removal-admin-account",
    });
    await db.insert(members).values({
      id: "admin-member",
      userId,
      organizationId: "account",
      role: "admin",
      createdAt: new Date(),
    });
    await assignRuntimeToTwoAccountUser(db, runtime.runtimeId, "other-account");
    const repoUrl = "https://github.com/o/other-product";
    await db.insert(projects).values({
      id: "other-project",
      accountId: "other-account",
      slug: "other-product",
      repoUrl,
      defaultBranch: "main",
      gitProvider: "github",
    });
    await provisionTestAccountKeys(db, "other-account");
    await seedProjectGitToken(db, { accountId: "other-account", projectId: "other-project" });
    const peer = await stage();
    peer.ws.send(JSON.stringify(peer.proof));
    await waitFor(() => isRuntimeConnected(runtime.runtimeId));
    const connection = async () =>
      (
        await db
          .select({
            status: runtimes.status,
            activeConnectionId: runtimes.activeConnectionId,
            activeConnectionSeq: runtimes.activeConnectionSeq,
          })
          .from(runtimes)
          .where(eq(runtimes.id, runtime.runtimeId))
      )[0];
    const before = await connection();
    expect(before?.activeConnectionId).toBe(peer.ack.connectionId);

    const ctx = await createTRPCContext(headers);
    ctx.db = db;
    await appRouter
      .createCaller(ctx)
      .member.remove({ accountId: "account", memberId: "pinned-member" });
    expect(await db.select().from(members).where(eq(members.id, "pinned-member"))).toEqual([]);
    expect(peer.ws.readyState).toBe(WebSocket.OPEN);
    expect(isRuntimeConnected(runtime.runtimeId)).toBe(true);
    expect(await connection()).toEqual(before);

    const acked: string[] = [];
    peer.ws.on("message", (raw) => {
      const parsed = controlPlaneToRuntimeMessageSchema.safeParse(JSON.parse(rawText(raw)));
      if (!parsed.success || parsed.data.command.type !== "PrepareRepo") return;
      expect(parsed.data.command.repoUrl).toBe(repoUrl);
      acked.push(parsed.data.commandId);
      peer.ws.send(
        JSON.stringify({
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: parsed.data.commandId,
          accepted: true,
        }),
      );
    });
    const warn = vi.spyOn(console, "warn");
    await warmProjectRepository(db, {
      projectId: "other-project",
      accountId: "other-account",
      createdBy: "runtime-owner",
      repoUrl,
    });
    expect(acked).toHaveLength(1);
    expect(warn).not.toHaveBeenCalledWith(
      "[project.create] repository warm-up skipped for other-project",
    );
    expect(peer.ws.readyState).toBe(WebSocket.OPEN);
  });
});

it.each(["pop", "admissionToken", "connectionId"] as const)(
  "rejects a proof with a mismatched %s without installing authority",
  async (field) => {
    await admissionScenario(async ({ db, runtime, stage }) => {
      const peer = await stage();
      const changed = {
        ...peer.proof,
        [field]:
          field === "pop"
            ? Buffer.alloc(32, 9).toString("base64url")
            : field === "connectionId"
              ? randomUUID()
              : `${peer.proof.admissionToken}x`,
      };
      peer.ws.send(JSON.stringify(changed));
      expect(await peer.closed).toBe(1008);
      expect(isRuntimeConnected(runtime.runtimeId)).toBe(false);
      const [row] = await db.select().from(runtimes).where(eq(runtimes.id, runtime.runtimeId));
      expect(row?.activeConnectionId).toBeNull();
      expect(row?.activeConnectionSeq).toBeNull();
      expect(await db.select().from(runtimeSignalReceipts)).toEqual([]);
    });
  },
);

it("grants readiness only after the proved session reconciles ActiveAgents", async () => {
  await admissionScenario(async ({ db, runtime, stage }) => {
    const peer = await stage();
    expect(isRuntimeConnected(runtime.runtimeId)).toBe(false);
    expect(localReadySessions()).toEqual([]);
    peer.ws.send(JSON.stringify(peer.proof));
    await waitFor(() => isRuntimeConnected(runtime.runtimeId));
    expect(localReadySessions()).toEqual([]);
    const order = { streamEpoch: randomUUID(), stateSequenceHighWater: 0 };
    peer.ws.send(
      JSON.stringify(
        envelope({
          type: "ActiveAgents",
          connectionId: peer.ack.connectionId,
          ...order,
          snapshotDigest: activeAgentsSnapshotDigest([], order),
          agents: [],
        }),
      ),
    );
    await waitFor(() =>
      localReadySessions().some((session) => session.runtimeId === runtime.runtimeId),
    );
    const [row] = await db
      .select({
        ...getColumns(runtimes),
        epoch: runtimeStateStreamCursors.epoch,
        sequence: runtimeStateStreamCursors.sequence,
      })
      .from(runtimes)
      .leftJoin(runtimeStateStreamCursors, eq(runtimeStateStreamCursors.runtimeId, runtimes.id))
      .where(eq(runtimes.id, runtime.runtimeId));
    expect(row?.epoch).toBe(order.streamEpoch);
    expect(row?.sequence).toBe(0);
    expect(await db.select().from(runtimeSignalReceipts)).toEqual([]);
  });
});

it.each([
  { name: "missing", master: undefined },
  { name: "malformed", master: "invalid" },
  { name: "wrong", master: "cd".repeat(32) },
])("logs staging failures with a $name master key", async ({ master }) => {
  await admissionScenario(async ({ db, server, runtime }) => {
    vi.stubEnv("LOCAL_KBS_MASTER_KEY", "ab".repeat(32));
    await db.transaction((tx) => new LocalKbsBroker(tx).provisionAccount(tx, "account"));
    const pair = await generateAccountKeyPair();
    const admissionToken = await issueTestAdmissionToken(db, runtime, pair.publicKey);
    vi.stubEnv("LOCAL_KBS_MASTER_KEY", master);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const ws = new WebSocket(`ws://127.0.0.1:${String(server.port)}/ws/runtime`);
    try {
      const closed = new Promise<number>((resolve) => ws.once("close", resolve));
      await new Promise<void>((resolve, reject) => {
        ws.once("open", resolve);
        ws.once("error", reject);
      });
      ws.send(
        JSON.stringify(
          envelope({
            type: "Handshake",
            store: { encrypted: false, tokenKid: null },
            connectionId: randomUUID(),
            instanceId: randomUUID(),
            runtimeId: runtime.runtimeId,
            admission: {
              kind: "local",
              admissionToken: admissionToken,
              runtimePublicKey: pair.publicKey,
            },

            version: "logging-test",
            availableAdapters: [],
          }),
        ),
      );
      expect(await closed).toBe(4001);
      await server.idle();
      const logged = warning.mock.calls.flat().join(" ");
      if (master === undefined || master === "invalid") {
        expect(logged).toContain("StaleAdmissionError");
      } else {
        expect(logged).toContain("Error:");
        expect(logged).not.toContain(admissionToken);
      }
      expect(logged).not.toContain(runtime.apiKey);
      expect(logged).not.toContain(pair.publicKey);
      expect(logged).not.toContain("ab".repeat(32));
      expect(logged).not.toContain("cd".repeat(32));
      expect(logged).not.toContain("admissionToken");
      expect(logged).not.toContain("popChallenge");
      expect(isRuntimeConnected(runtime.runtimeId)).toBe(false);
    } finally {
      pair.privateKey.fill(0);
      ws.terminate();
    }
  });
});

it("logs a proof-path KBS failure without logging the token or proof", async () => {
  const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  await admissionScenario(
    async ({ runtime, stage, server }) => {
      const peer = await stage();
      peer.ws.send(JSON.stringify(peer.proof));
      expect(await peer.closed).toBe(1008);
      await server.idle();
      const logged = warning.mock.calls.flat().join(" ");
      expect(logged).toContain(`KbsUnavailableError: ${new KbsUnavailableError().message}`);
      expect(logged).not.toContain(peer.proof.admissionToken);
      expect(logged).not.toContain(peer.proof.pop);
      expect(logged).not.toContain(runtime.apiKey);
      expect(isRuntimeConnected(runtime.runtimeId)).toBe(false);
    },
    5_000,
    {
      observeAdmissionProof: () => {
        throw new KbsUnavailableError();
      },
    },
  );
});

it("keeps a fully installed session after post-proof publication fails", async () => {
  const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  await admissionScenario(async ({ db, runtime, stage, server }) => {
    const peer = await stage();
    vi.spyOn(userSignals, "publishForRuntime").mockRejectedValueOnce(
      new Error("synthetic publication failure"),
    );
    peer.ws.send(JSON.stringify(peer.proof));
    await waitFor(() =>
      warning.mock.calls.some(
        ([message]) =>
          typeof message === "string" && message.includes("synthetic publication failure"),
      ),
    );
    await server.idle();
    expect(peer.ws.readyState).toBe(WebSocket.OPEN);
    expect(isRuntimeConnected(runtime.runtimeId)).toBe(true);
    const [row] = await db.select().from(runtimes).where(eq(runtimes.id, runtime.runtimeId));
    expect(row?.activeConnectionId).toBe(peer.ack.connectionId);
    expect(row?.status).toBe("connected");
    const order = { streamEpoch: randomUUID(), stateSequenceHighWater: 0 };
    peer.ws.send(
      JSON.stringify(
        envelope({
          type: "ActiveAgents",
          connectionId: peer.ack.connectionId,
          ...order,
          snapshotDigest: activeAgentsSnapshotDigest([], order),
          agents: [],
        }),
      ),
    );
    await waitFor(() =>
      localReadySessions().some((session) => session.runtimeId === runtime.runtimeId),
    );
    expect(peer.ws.readyState).toBe(WebSocket.OPEN);
  });
});

it("redacts reflected attestation values and database query parameters from admission diagnostics", () => {
  const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.stubEnv("LOCAL_KBS_MASTER_KEY", "ab".repeat(32));
  const token = "synthetic-admission-token";
  const pop = "synthetic-proof-of-possession";
  logAdmissionError(new Error(`synthetic error: ${token} ${pop} ${"ab".repeat(32)}`), [token, pop]);
  logAdmissionError(new DrizzleQueryError("select $1", ["synthetic-wrapped-account-key"]));
  const logged = warning.mock.calls.flat().join(" ");
  expect(logged).toContain("Error: synthetic error:");
  expect(logged).toContain("DrizzleQueryError: Failed query: select $1");
  for (const secret of [token, pop, "ab".repeat(32), "synthetic-wrapped-account-key"]) {
    expect(logged).not.toContain(secret);
  }
});

it.each(["cnf", "expired", "akh", "fp"] as const)("fences %s drift at WS staging", async (kind) => {
  await admissionScenario(async ({ db, server, runtime }) => {
    const pair = await generateAccountKeyPair();
    const other = await generateAccountKeyPair();
    let token: string;
    if (kind === "expired") {
      vi.useFakeTimers({ toFake: ["Date"] });
      const now = Date.now();
      vi.setSystemTime(now - 86_401_000);
      token = await issueTestAdmissionToken(db, runtime, pair.publicKey);
      vi.setSystemTime(now);
      vi.useRealTimers();
    } else
      token = await issueTestAdmissionToken(
        db,
        runtime,
        kind === "cnf" ? other.publicKey : pair.publicKey,
      );
    if (kind === "akh")
      await db
        .update(runtimes)
        .set({ apiKeyHash: "rotated" })
        .where(eq(runtimes.id, runtime.runtimeId));
    if (kind === "fp")
      await db.transaction((tx) => new LocalKbsBroker(tx).rotateAccountKey(tx, "account"));
    const ws = new WebSocket(`ws://127.0.0.1:${String(server.port)}/ws/runtime`);
    try {
      const closed = new Promise<number>((resolve) => ws.once("close", resolve));
      await new Promise<void>((resolve) => ws.once("open", resolve));
      ws.send(
        JSON.stringify(
          envelope({
            type: "Handshake",
            store: { encrypted: false, tokenKid: null },
            runtimeId: runtime.runtimeId,
            admission: { kind: "local", admissionToken: token, runtimePublicKey: pair.publicKey },

            connectionId: randomUUID(),
            instanceId: randomUUID(),
            version: "test",
            availableAdapters: [],
          }),
        ),
      );
      expect(await closed).toBe(kind === "cnf" ? 1008 : 4001);
      expect(isRuntimeConnected(runtime.runtimeId)).toBe(false);
    } finally {
      ws.terminate();
      pair.privateKey.fill(0);
      other.privateKey.fill(0);
      vi.useRealTimers();
    }
  });
});

it.each(["expired", "akh"] as const)(
  "fences %s drift between staging and proof with readmit",
  async (kind) => {
    await admissionScenario(async ({ db, runtime, stage }) => {
      const peer = await stage();
      if (kind === "akh")
        await db
          .update(runtimes)
          .set({ apiKeyHash: "rotated" })
          .where(eq(runtimes.id, runtime.runtimeId));
      else {
        const { verifyAdmissionToken } = await import("@/server/kbs/admission-token");
        const claims = await verifyAdmissionToken(peer.proof.admissionToken);
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(claims.exp * 1000);
      }
      try {
        peer.ws.send(JSON.stringify(peer.proof));
        expect(await peer.closed).toBe(4001);
        expect(isRuntimeConnected(runtime.runtimeId)).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });
  },
);

it("closes proof with 4409 when a stale competing holder refreshes its lease after staging", async () => {
  await admissionScenario(async ({ db, runtime, stage }) => {
    const holder = { connectionId: randomUUID(), instanceId: randomUUID(), seq: 7 };
    await db
      .update(runtimes)
      .set({
        status: "connected",
        activeConnectionId: holder.connectionId,
        activeConnectionSeq: holder.seq,
        activeInstanceId: holder.instanceId,
        connectionLeaseAt: new Date(Date.now() - 120_000),
      })
      .where(eq(runtimes.id, runtime.runtimeId));
    const peer = await stage();
    const { refreshRuntimeConnectionLease } = await import("@/server/runtime/connection-lease");
    expect(
      await refreshRuntimeConnectionLease(db, runtime.runtimeId, holder.connectionId, holder.seq),
    ).toBe(true);
    peer.ws.send(JSON.stringify(peer.proof));
    expect(await peer.closed).toBe(4409);
    const [row] = await db.select().from(runtimes).where(eq(runtimes.id, runtime.runtimeId));
    expect(row).toMatchObject({
      activeConnectionId: holder.connectionId,
      activeConnectionSeq: holder.seq,
      activeInstanceId: holder.instanceId,
    });
    expect(isRuntimeConnected(runtime.runtimeId)).toBe(false);
  });
});

it("does not mark the installed session draining for an unproved or bad-PoP draining reconnect", async () => {
  await admissionScenario(async ({ db, runtime, stage }) => {
    const installed = await stage();
    installed.ws.send(JSON.stringify(installed.proof));
    await waitFor(() => isRuntimeConnected(runtime.runtimeId));
    const pending = await stage(true);
    const [before] = await db.select().from(runtimes).where(eq(runtimes.id, runtime.runtimeId));
    expect(before).toMatchObject({
      activeConnectionId: installed.ack.connectionId,
      drainingInstanceId: null,
    });
    pending.ws.send(
      JSON.stringify({ ...pending.proof, pop: encodeBase64Url(new Uint8Array(32).fill(9)) }),
    );
    expect(await pending.closed).toBe(1008);
    const [after] = await db.select().from(runtimes).where(eq(runtimes.id, runtime.runtimeId));
    expect(after).toMatchObject({
      activeConnectionId: before?.activeConnectionId,
      activeConnectionSeq: before?.activeConnectionSeq,
      drainingInstanceId: null,
    });
    expect(installed.ws.readyState).toBe(WebSocket.OPEN);
    expect(isRuntimeConnected(runtime.runtimeId)).toBe(true);
  });
});
