import { rotateAccountKeyRegistration } from "@/server/kbs/account-custody";
import { signTestAccountKeyBundle } from "../fixtures/kbs";
import { signAdmissionToken } from "@/server/kbs/admission-token";
import { runtimeKeySetDigest } from "@/server/kbs/runtime-key-set";
import { flattenedDecrypt, importJWK } from "jose";
import * as trusteeVerifier from "@/server/kbs/trustee-verifier";
import { accounts, accountKeys } from "@/server/db/schema";
import {
  createTestTrusteeAccount,
  createTestTrusteeKeyPair,
  recordTestLaunchKey,
  signTestTrusteeToken,
  TEST_LAUNCH_IMAGE_DIGEST,
} from "../fixtures/kbs";
/**
 * `/ws/runtime` admission against the real upgrade path: deadlines, pre-auth
 * budgets, per-source and global reservations, failure budgets, trusted-proxy
 * source identity, reservation lifetime across authentication, and the
 * authenticated lane bounds. Budgets are shrunk per test through the harness.
 */
import { randomBytes, createPrivateKey, createPublicKey } from "node:crypto";
import net from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { eq } from "drizzle-orm";
import { runtimes } from "@/server/db/schema";
import * as apiKeyHash from "@/server/runtime/api-key-hash";
import { runtimeWebSocketDeps } from "@/server/runtime/signals";
import {
  isRuntimeConnected,
  authorityForRuntime,
  localReadySessions,
  resetRuntimeConnectionsForTests,
  sendCommandWithAckLocal,
} from "@/server/runtime/connection";
import { CommandNotDispatchedError, RuntimeDrainingError } from "@/server/runtime/command-errors";
import { newWireCommandId } from "@/server/runtime/command-id";
import {
  RUNTIME_PROTOCOL_VERSION,
  handshakeAckSchema,
  type RuntimeSignal,
} from "@/server/runtime/protocol";
import {
  DEFAULT_RUNTIME_WS_ADMISSION_LIMITS,
  parseTrustedProxyCidrs,
  RUNTIME_WS_MAX_PAYLOAD_BYTES,
  type RuntimeWsAdmission,
  type RuntimeWsAdmissionLimits,
} from "@/server/runtime/ws-admission";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { must, waitFor } from "../helpers/assert";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import {
  activeAgentsSignal,
  signalEnvelope,
  TEST_RUNTIME_INSTANCE_ID,
} from "../helpers/runtime-signal";
import {
  socketCheckpoint,
  startRuntimeWsTestServer,
  type RuntimeWsTestServerOptions,
} from "../helpers/runtime-ws-server";

vi.mock("@/server/runtime/api-key-hash", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/server/runtime/api-key-hash")>();
  return { ...original, verifyApiKey: vi.fn(original.verifyApiKey) };
});

import { admissionProofFor, issueTestAdmissionToken } from "../helpers/runtime-admission";

const admissionPrivateKey = Buffer.alloc(32, 41);
const admissionPublicKey = createPublicKey(
  createPrivateKey({
    key: Buffer.concat([
      Buffer.from("302e020100300506032b656e04220420", "hex"),
      admissionPrivateKey,
    ]),
    format: "der",
    type: "pkcs8",
  }),
).export({ format: "jwk" }).x;

const CLAUDE = [{ id: "claude" as const, name: "Claude", models: [{ efforts: [], id: "opus" }] }];

const sockets: { terminate(): void }[] = [];
const rawSockets: net.Socket[] = [];

beforeEach(() => {
  resetRuntimeConnectionsForTests();
  vi.mocked(apiKeyHash.verifyApiKey).mockClear();
});

afterEach(() => {
  for (const ws of sockets.splice(0)) {
    try {
      ws.terminate();
    } catch {
      // Already gone.
    }
  }
  for (const socket of rawSockets.splice(0)) socket.destroy();
});

interface Harness {
  port: number;
  admission: RuntimeWsAdmission;
  /** Reasons the server gave for each pre-auth close, in close order. */
  preAuthClosed: string[];
  close: () => Promise<void>;
}

async function startServer(
  limits: Partial<RuntimeWsAdmissionLimits>,
  opts: Omit<RuntimeWsTestServerOptions, "admission"> & { trustedProxies?: string } = {},
): Promise<Harness> {
  const created: RuntimeWsAdmission[] = [];
  const preAuthClosed: string[] = [];
  const server = await startRuntimeWsTestServer({
    ...opts,
    admission: {
      limits,
      trustedProxies: parseTrustedProxyCidrs(opts.trustedProxies),
      onCreated: (admission) => {
        created.push(admission);
      },
      onPreAuthClosed: ({ reason }) => {
        preAuthClosed.push(reason);
      },
    },
  });
  const admission = created[0];
  if (admission === undefined) throw new Error("admission was not created");
  return { ...server, admission, preAuthClosed };
}

type Opened =
  | { kind: "open"; ws: WebSocket }
  | { kind: "refused"; status: number; retryAfter: string | undefined };

function open(port: number, xff?: string): Promise<Opened> {
  const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/runtime`, {
    headers: xff === undefined ? {} : { "x-forwarded-for": xff },
  });
  sockets.push(ws);
  return new Promise((resolve, reject) => {
    ws.once("open", () => {
      ws.on("error", () => undefined);
      resolve({ kind: "open", ws });
    });
    ws.once("unexpected-response", (_req, res) => {
      resolve({
        kind: "refused",
        status: res.statusCode ?? 0,
        retryAfter: res.headers["retry-after"],
      });
      res.resume();
      ws.terminate();
    });
    ws.once("error", reject);
  });
}

async function openSocket(port: number, xff?: string): Promise<WebSocket> {
  const opened = await open(port, xff);
  if (opened.kind !== "open") throw new Error(`upgrade refused with ${String(opened.status)}`);
  return opened.ws;
}

function closed(ws: WebSocket): Promise<number> {
  if (ws.readyState === WebSocket.CLOSED) return Promise.resolve(1006);
  return new Promise((resolve) => {
    ws.once("close", (code) => {
      resolve(code);
    });
  });
}

function handshakeFrame(
  runtimeId: string,
  admissionToken: string,
  connectionId: string,
  draining = false,
  protocolVersion: number = RUNTIME_PROTOCOL_VERSION,
): string {
  return JSON.stringify({
    ...signalEnvelope({
      type: "Handshake",
      store: { encrypted: false, tokenKid: null },
      ...(draining ? { draining: true } : {}),
      admission: {
        kind: "local",
        admissionToken: admissionToken,
        runtimePublicKey: admissionPublicKey,
      },
      connectionId,
      runtimeId,

      instanceId: TEST_RUNTIME_INSTANCE_ID,
      version: "test",
      availableAdapters: CLAUDE,
      capabilities: [],
    }),
    v: protocolVersion,
  });
}

function durableFrame(signalId: string = crypto.randomUUID()): string {
  return JSON.stringify(signalEnvelope({ type: "AuthComplete", adapterType: "claude" }, signalId));
}

function telemetryFrame(index: number, delta?: string): string {
  const owner = { agentId: "1" };
  const signal =
    delta !== undefined || index % 3 === 2
      ? { type: "AgentResponseDelta", ...owner, responseId: index, delta: delta ?? String(index) }
      : index % 3 === 0
        ? { type: "ContextLength", ...owner, tokensUsed: index, tokensMax: 200_000 }
        : {
            type: "TokenUsage",
            ...owner,
            usage: {
              inputTokens: index,
              outputTokens: 0,
              cacheReadInputTokens: 0,
              cacheCreationInputTokens: 0,
            },
          };
  return JSON.stringify(signalEnvelope(signal));
}

/** Pong fences inbound parsing even while the signal chain is parked. */
async function parsedThroughPing(ws: WebSocket): Promise<void> {
  let pong = false;
  ws.once("pong", () => {
    pong = true;
  });
  ws.ping();
  await waitFor(() => pong, { timeout: 5_000, message: "queued frames were not parsed" });
}

function ptyFrame(data: string): string {
  return JSON.stringify(
    signalEnvelope({
      type: "PtyOutput",
      agentId: "1",
      executionGeneration: 0,
      spawnIncarnationId: crypto.randomUUID(),
      data,
    }),
  );
}

function trackAcks(ws: WebSocket): string[] {
  const acked: string[] = [];
  ws.on("message", (raw: WebSocket.RawData) => {
    const text = Buffer.isBuffer(raw)
      ? raw.toString("utf8")
      : Buffer.from(raw as ArrayBuffer).toString("utf8");
    const value = JSON.parse(text) as { kind?: string; signalId?: string };
    if (value.kind === "signalAck" && value.signalId) acked.push(value.signalId);
  });
  return acked;
}

type Db = Awaited<ReturnType<typeof createTestDatabase>>["db"];

async function seedRuntime(db: Db) {
  return createTestRuntime(db, {
    accountId: crypto.randomUUID(),
    availableAdapters: CLAUDE,
  });
}

async function authenticate(
  db: Db,
  port: number,
  runtime: { runtimeId: string; apiKey: string },
  xff?: string,
  draining = false,
): Promise<WebSocket> {
  const ws = await openSocket(port, xff);
  const connectionId = crypto.randomUUID();
  const received = new Promise<import("@/server/runtime/protocol").HandshakeAckMessage>(
    (resolve) => {
      ws.once("message", (raw: WebSocket.RawData) => {
        const text = Array.isArray(raw)
          ? Buffer.concat(raw).toString()
          : Buffer.from(raw as ArrayBuffer).toString();
        resolve(handshakeAckSchema.parse(JSON.parse(text)));
      });
    },
  );
  const token = await issueTestAdmissionToken(
    db,
    runtime,
    must(admissionPublicKey, "admission public key"),
  );
  ws.send(handshakeFrame(runtime.runtimeId, token, connectionId, draining));
  ws.send(JSON.stringify(await admissionProofFor(await received, admissionPrivateKey, token)));
  await waitFor(
    async () =>
      (await db.select().from(runtimes).where(eq(runtimes.id, runtime.runtimeId)))[0]
        ?.activeConnectionId === connectionId && isRuntimeConnected(runtime.runtimeId),
    { timeout: 5_000, message: "handshake did not authenticate" },
  );
  return ws;
}

/** Send a raw HTTP upgrade request and return the response status line. */
function rawUpgrade(port: number, request: string, destroyAfterWrite = false): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1");
    rawSockets.push(socket);
    let response = "";
    socket.once("connect", () => {
      socket.write(request);
      if (destroyAfterWrite) {
        socket.destroy();
        resolve("destroyed");
      }
    });
    socket.on("data", (chunk) => {
      response += chunk.toString("latin1");
      if (response.includes("\r\n\r\n")) resolve(response.split("\r\n")[0] ?? "");
    });
    socket.once("close", () => {
      resolve(response.split("\r\n")[0] ?? "");
    });
    socket.once("error", reject);
  });
}

function upgradeRequest(port: number, key = randomBytes(16).toString("base64")): string {
  return (
    "GET /ws/runtime HTTP/1.1\r\n" +
    `Host: 127.0.0.1:${String(port)}\r\n` +
    "Upgrade: websocket\r\nConnection: Upgrade\r\n" +
    `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`
  );
}

/** A client (masked) WebSocket text frame. */
function maskedTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  const mask = randomBytes(4);
  let header: Buffer;
  if (payload.length < 126) {
    header = Buffer.from([0x81, 0x80 | payload.length]);
  } else if (payload.length < 65_536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  const masked = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i++) masked[i] = (payload[i] ?? 0) ^ (mask[i % 4] ?? 0);
  return Buffer.concat([header, mask, masked]);
}

/** A raw TCP socket that completed the `/ws/runtime` upgrade. */
async function rawUpgradedSocket(port: number): Promise<net.Socket> {
  const socket = net.connect(port, "127.0.0.1");
  rawSockets.push(socket);
  await new Promise<void>((resolve) => socket.once("connect", resolve));
  const upgraded = new Promise<string>((resolve) => {
    socket.once("data", (chunk) => {
      resolve(chunk.toString("latin1"));
    });
  });
  socket.write(upgradeRequest(port));
  expect(await upgraded).toContain("101");
  return socket;
}

async function waitReleased(admission: RuntimeWsAdmission): Promise<void> {
  await waitFor(() => admission.snapshot().reserved === 0, {
    timeout: 5_000,
    message: `reservations were not released: ${JSON.stringify(admission.snapshot())}`,
  });
}

describe("unauthenticated runtime WebSocket budgets", () => {
  it("refuses a v35 peer before admission and readies a current reconnect", async () => {
    const { db, pglite } = await createTestDatabase();
    const proof = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const h = await startServer({}, { observeAdmissionProof: proof });
    try {
      const runtime = await seedRuntime(db);
      const runtimeRow = () => db.select().from(runtimes).where(eq(runtimes.id, runtime.runtimeId));
      const token = await issueTestAdmissionToken(
        db,
        runtime,
        must(admissionPublicKey, "admission public key"),
      );
      const before = await runtimeRow();
      const old = await openSocket(h.port);
      const receive = vi.fn();
      old.on("message", receive);
      const disconnected = closed(old);
      old.send(handshakeFrame(runtime.runtimeId, token, crypto.randomUUID(), false, 35));
      await disconnected;
      await waitReleased(h.admission);

      expect(receive).not.toHaveBeenCalled();
      expect(proof).not.toHaveBeenCalled();
      expect(await runtimeRow()).toEqual(before);
      expect(authorityForRuntime(runtime.runtimeId)).toBeNull();
      expect(localReadySessions()).toEqual([]);

      const current = await authenticate(db, h.port, runtime);
      const connectionId = must(
        authorityForRuntime(runtime.runtimeId),
        "current authority",
      ).connectionId;
      expect(proof).toHaveBeenCalledTimes(1);
      expect(localReadySessions()).toEqual([]);
      current.send(JSON.stringify(signalEnvelope(activeAgentsSignal([], connectionId))));
      await waitFor(() =>
        localReadySessions().some((session) => session.connectionId === connectionId),
      );
    } finally {
      await h.close();
      await destroyTestDatabase(pglite);
    }
  });

  it("exposes replacement routing only after proof acceptance, not handshake ACK", async () => {
    const { db, pglite } = await createTestDatabase();
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let holdProof = false;
    let proofEntered = false;
    const h = await startServer(DEFAULT_RUNTIME_WS_ADMISSION_LIMITS, {
      observeAdmissionProof: async () => {
        if (holdProof) {
          proofEntered = true;
          await held;
        }
      },
    });
    try {
      const runtime = await seedRuntime(db);
      const prior = await authenticate(db, h.port, runtime);
      const priorId = authorityForRuntime(runtime.runtimeId)?.connectionId;
      expect(priorId).toBeTruthy();
      const priorClosed = closed(prior);
      prior.close();
      await priorClosed;
      await waitFor(() => authorityForRuntime(runtime.runtimeId) === null);
      holdProof = true;
      const replacement = await openSocket(h.port);
      const received = new Promise<import("@/server/runtime/protocol").HandshakeAckMessage>(
        (resolve) => {
          replacement.once("message", (raw: WebSocket.RawData) => {
            resolve(
              handshakeAckSchema.parse(
                JSON.parse(
                  Array.isArray(raw)
                    ? Buffer.concat(raw).toString()
                    : Buffer.from(raw as ArrayBuffer).toString(),
                ),
              ),
            );
          });
        },
      );
      const connectionId = crypto.randomUUID();
      const token = await issueTestAdmissionToken(
        db,
        runtime,
        must(admissionPublicKey, "public key"),
      );
      replacement.send(handshakeFrame(runtime.runtimeId, token, connectionId));
      const ack = await received;
      expect(ack.connectionId).toBe(connectionId);
      expect(authorityForRuntime(runtime.runtimeId)).toBeNull();
      replacement.send(JSON.stringify(await admissionProofFor(ack, admissionPrivateKey, token)));
      await waitFor(() => proofEntered);
      expect(authorityForRuntime(runtime.runtimeId)).toBeNull();
      expect(isRuntimeConnected(runtime.runtimeId)).toBe(false);
      release();
      await waitFor(() => authorityForRuntime(runtime.runtimeId)?.connectionId === connectionId);
      expect(connectionId).not.toBe(priorId);
    } finally {
      release();
      await h.close();
      await destroyTestDatabase(pglite);
    }
  });

  it("closes a silent peer at the authentication deadline", async () => {
    const h = await startServer({ authTimeoutMs: 300 });
    try {
      const ws = await openSocket(h.port);
      await closed(ws);
      expect(h.preAuthClosed).toEqual(["authentication deadline"]);
      await waitReleased(h.admission);
    } finally {
      await h.close();
    }
  });

  it("closes a peer trickling one partial frame at the deadline", async () => {
    const h = await startServer({ authTimeoutMs: 300 });
    try {
      const socket = await rawUpgradedSocket(h.port);
      const ended = new Promise<void>((resolve) =>
        socket.once("close", () => {
          resolve();
        }),
      );
      // Masked text frame announcing 1000 payload bytes, then a byte at a time.
      socket.write(Buffer.from([0x81, 0x80 | 126, 0x03, 0xe8, 1, 2, 3, 4]));
      const trickle = setInterval(() => {
        if (!socket.destroyed) socket.write(Buffer.from([0x20]));
      }, 50);
      try {
        await ended;
        expect(h.preAuthClosed).toEqual(["authentication deadline"]);
      } finally {
        clearInterval(trickle);
      }
      await waitReleased(h.admission);
    } finally {
      await h.close();
    }
  });

  it("closes a fragmented pre-auth message at the byte budget, before the deadline", async () => {
    const budget = 64 * 1024;
    const h = await startServer({ authTimeoutMs: 10_000, preAuthMaxBytes: budget });
    try {
      const ws = await openSocket(h.port);
      const done = closed(ws);
      ws.send(Buffer.alloc(budget - 4096, 0x61), { fin: false, binary: false });
      await socketCheckpoint(ws);
      expect(ws.readyState).toBe(WebSocket.OPEN);
      ws.send(Buffer.alloc(8192, 0x61), { fin: false, binary: false });
      await done;
      expect(h.preAuthClosed).toEqual(["pre-auth byte budget"]);
      await waitReleased(h.admission);
    } finally {
      await h.close();
    }
  });

  it("closes a socket whose first frame is not a Handshake", async () => {
    const seen: string[] = [];
    const h = await startServer({}, { observeSignal: (signal) => void seen.push(signal.type) });
    try {
      const ws = await openSocket(h.port);
      const done = closed(ws);
      ws.send(durableFrame());
      await done;
      expect(seen).toEqual([]);
      await waitReleased(h.admission);
    } finally {
      await h.close();
    }
  });

  it("closes a second Handshake or a frame flood before HandshakeAck", async () => {
    const { db, pglite } = await createTestDatabase();
    let release: () => void = () => undefined;
    const parked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = await startServer(
      { authTimeoutMs: 10_000, preAuthMaxFrames: 3 },
      {
        observeSignal: async (signal: RuntimeSignal) => {
          if (signal.type === "Handshake") await parked;
        },
      },
    );
    try {
      const runtime = await seedRuntime(db);
      const token = await issueTestAdmissionToken(
        db,
        runtime,
        must(admissionPublicKey, "admission public key"),
      );
      const handshake = () =>
        maskedTextFrame(handshakeFrame(runtime.runtimeId, token, crypto.randomUUID()));
      // One write, so ws parses every frame before the Handshake pause lands.
      const twice = await rawUpgradedSocket(h.port);
      const flood = await rawUpgradedSocket(h.port);
      const twiceClosed = new Promise<void>((resolve) =>
        twice.once("close", () => {
          resolve();
        }),
      );
      const floodClosed = new Promise<void>((resolve) =>
        flood.once("close", () => {
          resolve();
        }),
      );
      twice.write(Buffer.concat([handshake(), handshake()]));
      flood.write(
        Buffer.concat([
          handshake(),
          ...Array.from({ length: 4 }, () => maskedTextFrame(durableFrame())),
        ]),
      );

      await Promise.all([twiceClosed, floodClosed]);
      expect(h.preAuthClosed).toEqual(["frame before HandshakeAck", "frame before HandshakeAck"]);
      release();
      await waitReleased(h.admission);
      expect(isRuntimeConnected(runtime.runtimeId)).toBe(false);
    } finally {
      release();
      await h.close();
      await destroyTestDatabase(pglite);
    }
  });
});

describe("runtime WebSocket upgrade admission", () => {
  it("refuses a burst beyond the per-source cap with 429 and the process cap with 503", async () => {
    const h = await startServer(
      { maxUnauthenticated: 4, maxUnauthenticatedPerSource: 3 },
      { trustedProxies: "127.0.0.1" },
    );
    try {
      for (let i = 0; i < 3; i++) await openSocket(h.port, "198.51.100.1");
      expect(await open(h.port, "198.51.100.1")).toMatchObject({
        kind: "refused",
        status: 429,
        retryAfter: "1",
      });
      await openSocket(h.port, "198.51.100.2");
      expect(await open(h.port, "198.51.100.3")).toMatchObject({ kind: "refused", status: 503 });
      expect(h.admission.snapshot().reserved).toBe(4);
    } finally {
      await h.close();
    }
  });

  it("exhausts a source's failure budget with bad keys and keeps other sources admitted", async () => {
    const { db, pglite } = await createTestDatabase();
    const h = await startServer(
      { sourceFailureBurst: 2, sourceFailureRefillMs: 60_000 },
      { trustedProxies: "127.0.0.1" },
    );
    try {
      const runtime = await seedRuntime(db);
      for (let i = 0; i < 2; i++) {
        const ws = await openSocket(h.port, "198.51.100.1");
        const done = closed(ws);
        ws.send(handshakeFrame(runtime.runtimeId, "rt_wrong", crypto.randomUUID()));
        await done;
      }
      await waitReleased(h.admission);
      expect(await open(h.port, "198.51.100.1")).toMatchObject({ kind: "refused", status: 429 });
      // Isolation: a different client behind the same trusted proxy.
      const ws = await authenticate(db, h.port, runtime, "198.51.100.2");
      expect(ws.readyState).toBe(WebSocket.OPEN);
    } finally {
      await h.close();
      await destroyTestDatabase(pglite);
    }
  });

  it("ignores X-Forwarded-For from an untrusted peer", async () => {
    const h = await startServer({ maxUnauthenticatedPerSource: 1 });
    try {
      await openSocket(h.port, "198.51.100.1");
      expect(await open(h.port, "198.51.100.2")).toMatchObject({ kind: "refused", status: 429 });
    } finally {
      await h.close();
    }
  });

  it("releases reservations for malformed upgrades and peers that leave mid-upgrade", async () => {
    const { db, pglite } = await createTestDatabase();
    const h = await startServer({ maxUnauthenticated: 3, maxUnauthenticatedPerSource: 3 });
    try {
      for (let i = 0; i < 5; i++) {
        expect(await rawUpgrade(h.port, upgradeRequest(h.port, "not-a-key"))).toContain("400");
      }
      for (let i = 0; i < 5; i++) await rawUpgrade(h.port, upgradeRequest(h.port), true);
      await waitReleased(h.admission);
      const runtime = await seedRuntime(db);
      const ws = await authenticate(db, h.port, runtime);
      expect(ws.readyState).toBe(WebSocket.OPEN);
    } finally {
      await h.close();
      await destroyTestDatabase(pglite);
    }
  });

  it("survives peers that reset the connection while being refused", async () => {
    const uncaught: Error[] = [];
    const onUncaught = (err: Error) => {
      uncaught.push(err);
    };
    process.on("uncaughtException", onUncaught);
    const h = await startServer({ maxUnauthenticated: 0 });
    try {
      for (let batch = 0; batch < 10; batch++) {
        await Promise.all(
          Array.from(
            { length: 50 },
            () =>
              new Promise<void>((resolve) => {
                const socket = net.connect(h.port, "127.0.0.1");
                socket.on("error", () => undefined);
                socket.once("close", () => {
                  resolve();
                });
                socket.once("connect", () => {
                  socket.write(upgradeRequest(h.port));
                  socket.resetAndDestroy();
                });
              }),
          ),
        );
      }

      expect(await rawUpgrade(h.port, upgradeRequest(h.port))).toContain("503");
    } finally {
      await h.close();
      process.off("uncaughtException", onUncaught);
      expect(uncaught).toEqual([]);
    }
  });

  it("keeps a closed peer's reservation until its authentication settles", async () => {
    const { db, pglite } = await createTestDatabase();
    let release: () => void = () => undefined;
    const parked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reached = 0;
    let closedPeers = 0;
    const h = await startServer(
      { maxUnauthenticated: 2, maxUnauthenticatedPerSource: 2 },
      {
        afterTransportClosed: () => {
          closedPeers += 1;
        },
        observeSignal: async (signal: RuntimeSignal) => {
          if (signal.type !== "Handshake") return;
          reached += 1;
          await parked;
        },
      },
    );
    try {
      const runtime = await seedRuntime(db);
      for (let i = 0; i < 2; i++) {
        const ws = await openSocket(h.port);
        ws.send(
          handshakeFrame(
            runtime.runtimeId,
            await issueTestAdmissionToken(
              db,
              runtime,
              must(admissionPublicKey, "admission public key"),
            ),
            crypto.randomUUID(),
          ),
        );
      }
      await waitFor(() => reached === 2, { timeout: 5_000, message: "handshakes never parked" });
      const peers = sockets.splice(0);
      for (const ws of peers) ws.terminate();
      await waitFor(() => closedPeers === 2, {
        message: "server did not close both pre-auth peers",
      });
      // Both transports are gone, but their verifications still hold the slots.
      expect(h.admission.snapshot().reserved).toBe(2);
      for (let i = 0; i < 3; i++) {
        expect(await open(h.port)).toMatchObject({ kind: "refused" });
      }

      release();
      await waitReleased(h.admission);
      // The handler saw the socket invalidated after its lookup: no key check ran.
      expect(apiKeyHash.verifyApiKey).toHaveBeenCalledTimes(2);
      const ws = await authenticate(db, h.port, runtime);
      expect(ws.readyState).toBe(WebSocket.OPEN);
    } finally {
      release();
      await h.close();
      await destroyTestDatabase(pglite);
    }
  });

  it("admits a valid handshake next to pending peers and lets it reconnect", async () => {
    const { db, pglite } = await createTestDatabase();
    const h = await startServer({ maxUnauthenticatedPerSource: 3 });
    try {
      await openSocket(h.port);
      await openSocket(h.port);
      const runtime = await seedRuntime(db);
      const first = await authenticate(db, h.port, runtime);
      expect(h.admission.snapshot().reserved).toBe(2);
      const second = await authenticate(db, h.port, runtime);
      await closed(first);
      expect(second.readyState).toBe(WebSocket.OPEN);
      expect(isRuntimeConnected(runtime.runtimeId)).toBe(true);
    } finally {
      await h.close();
      await destroyTestDatabase(pglite);
    }
  });
});

describe("draining runtime sessions", () => {
  async function snapshotSettled(
    db: Db,
    ws: WebSocket,
    runtimeId: string,
    settled: string[],
  ): Promise<string> {
    const [row] = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
    const connectionId = must(row?.activeConnectionId, "handshake connection id");
    const snapshot = signalEnvelope(activeAgentsSignal([], connectionId));
    ws.send(JSON.stringify(snapshot));
    await waitFor(() => settled.includes(snapshot.signalId), {
      timeout: 5_000,
      message: "ActiveAgents did not settle",
    });
    return connectionId;
  }

  function stopCommand(runtimeId: string, beforeDispatch?: () => Promise<void>) {
    return sendCommandWithAckLocal(
      runtimeId,
      {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "command",
        commandId: newWireCommandId(),
        command: {
          type: "StopAgent",
          agentId: "1",
          expectedExecutionGeneration: 0,
          expectedSpawnIncarnationId: crypto.randomUUID(),
        },
      },
      undefined,
      undefined,
      undefined,
      beforeDispatch,
    );
  }

  it("refuses a command whose dispatch preparation was suspended when draining settled", async () => {
    const { db, pglite } = await createTestDatabase();
    const settled: string[] = [];
    const h = await startServer(DEFAULT_RUNTIME_WS_ADMISSION_LIMITS, {
      afterSignal: (_signal, ctx) => {
        settled.push(ctx.signalId);
      },
    });
    try {
      const runtime = await seedRuntime(db);
      const live = await authenticate(db, h.port, runtime);
      const commands: string[] = [];
      live.on("message", (data: Buffer) => {
        const frame = JSON.parse(data.toString()) as { kind?: string };
        if (frame.kind === "command") commands.push(data.toString());
      });
      await snapshotSettled(db, live, runtime.runtimeId, settled);
      const notice = signalEnvelope({ type: "RuntimeDraining" });
      const refused = stopCommand(runtime.runtimeId, async () => {
        live.send(JSON.stringify(notice));
        await waitFor(() => settled.includes(notice.signalId), {
          timeout: 5_000,
          message: "RuntimeDraining did not settle",
        });
      });
      await expect(refused).rejects.toBeInstanceOf(RuntimeDrainingError);
      expect(commands).toEqual([]);
      expect(live.readyState).toBe(WebSocket.OPEN);
    } finally {
      await h.close();
      await destroyTestDatabase(pglite);
    }
  });

  it("withdraws a live session on RuntimeDraining and never readies a draining reconnect", async () => {
    const { db, pglite } = await createTestDatabase();
    const settled: string[] = [];
    const h = await startServer(DEFAULT_RUNTIME_WS_ADMISSION_LIMITS, {
      afterSignal: (_signal, ctx) => {
        settled.push(ctx.signalId);
      },
    });
    try {
      const runtime = await seedRuntime(db);
      const live = await authenticate(db, h.port, runtime);
      const acked = trackAcks(live);
      const connectionId = await snapshotSettled(db, live, runtime.runtimeId, settled);
      expect(localReadySessions().map((session) => session.connectionId)).toEqual([connectionId]);

      const notice = signalEnvelope({ type: "RuntimeDraining" });
      live.send(JSON.stringify(notice));
      await waitFor(() => settled.includes(notice.signalId), {
        timeout: 5_000,
        message: "RuntimeDraining did not settle",
      });
      expect(localReadySessions()).toEqual([]);
      const [stamped] = await db.select().from(runtimes).where(eq(runtimes.id, runtime.runtimeId));
      expect(stamped?.drainingInstanceId).toBe(TEST_RUNTIME_INSTANCE_ID);
      await expect(stopCommand(runtime.runtimeId)).rejects.toBeInstanceOf(
        CommandNotDispatchedError,
      );
      // The socket stays open for the runtime's drain, and the notice is not receipted.
      expect(live.readyState).toBe(WebSocket.OPEN);
      expect(isRuntimeConnected(runtime.runtimeId)).toBe(true);
      expect(acked).not.toContain(notice.signalId);

      // The same process reconnects mid-shutdown: its handshake says draining,
      // so its reconciled snapshot never publishes readiness.
      await db
        .update(runtimes)
        .set({ drainingInstanceId: null })
        .where(eq(runtimes.id, runtime.runtimeId));
      const reconnect = await authenticate(db, h.port, runtime, undefined, true);
      await closed(live);
      await snapshotSettled(db, reconnect, runtime.runtimeId, settled);
      expect(localReadySessions()).toEqual([]);
      const [restamped] = await db
        .select()
        .from(runtimes)
        .where(eq(runtimes.id, runtime.runtimeId));
      expect(restamped?.drainingInstanceId).toBe(TEST_RUNTIME_INSTANCE_ID);
      await expect(stopCommand(runtime.runtimeId)).rejects.toBeInstanceOf(
        CommandNotDispatchedError,
      );

      // A non-draining session is ready again: draining belongs to the socket.
      const replacement = await authenticate(db, h.port, runtime);
      await closed(reconnect);
      const replacementId = await snapshotSettled(db, replacement, runtime.runtimeId, settled);
      expect(localReadySessions().map((session) => session.connectionId)).toEqual([replacementId]);
    } finally {
      await h.close();
      await destroyTestDatabase(pglite);
    }
  });
});

describe("authenticated runtime WebSocket bounds", () => {
  it.each(["frames", "bytes", "no-headroom"] as const)(
    "keeps an ACK-refilled 64-frame window bounded during parked effects: %s",
    async (bound) => {
      const { db, pglite } = await createTestDatabase();
      const parked = Promise.withResolvers<undefined>();
      const entered: number[] = [];
      const completed: number[] = [];
      const frames = Array.from({ length: 128 }, (_, index) =>
        signalEnvelope({
          type: "PrePushHookStarted",
          pushId: `lane-${String(index % 16).padStart(2, "0")}`,
          branch: `branch-${String(index).padStart(3, "0")}`,
          timeoutSecs: 30,
        }),
      );
      const frameBytes = Buffer.byteLength(JSON.stringify(frames[0]));
      const expectedEarlyAcks = bound === "frames" ? 6 : bound === "bytes" ? 1 : 0;
      const original = runtimeWebSocketDeps.onSignal;
      const handler = vi
        .spyOn(runtimeWebSocketDeps, "onSignal")
        .mockImplementation(async (signal, ctx) => {
          if (signal.type !== "PrePushHookStarted") return original(signal, ctx);
          const index = Number(signal.branch.slice("branch-".length));
          entered.push(index);
          return {
            ack: "completed",
            ackAt: "commit",
            effects: async () => {
              await parked.promise;
              completed.push(index);
            },
          };
        });
      const h = await startServer({
        ...DEFAULT_RUNTIME_WS_ADMISSION_LIMITS,
        ...(bound === "bytes" ? { maxPendingDurableBytes: 32 * 1024 * 1024 + frameBytes } : {}),
        ...(bound === "no-headroom" ? { maxPendingDurableFrames: 66 } : {}),
      });
      let ws: WebSocket | undefined;
      try {
        const runtime = await seedRuntime(db);
        ws = await authenticate(db, h.port, runtime);
        const socket = ws;
        const pending = new Set<string>();
        const acks: string[] = [];
        let sent = 0;
        const pump = () => {
          while (
            socket.readyState === WebSocket.OPEN &&
            pending.size < 64 &&
            sent < frames.length
          ) {
            const frame = must(frames[sent++], "window frame");
            pending.add(frame.signalId);
            socket.send(JSON.stringify(frame));
          }
        };
        socket.on("message", (raw: WebSocket.RawData) => {
          const frame = JSON.parse(
            Buffer.isBuffer(raw)
              ? raw.toString("utf8")
              : Buffer.from(raw as ArrayBuffer).toString("utf8"),
          ) as { kind: string; signalId?: string };
          if (frame.kind !== "signalAck" || !frame.signalId) return;
          acks.push(frame.signalId);
          pending.delete(frame.signalId);
          pump();
        });
        pump();
        await waitFor(() => entered.length === 16 && acks.length >= expectedEarlyAcks);
        await parsedThroughPing(socket);
        expect(acks).toHaveLength(expectedEarlyAcks);
        expect(sent).toBe(64 + expectedEarlyAcks);
        expect(completed).toEqual([]);
        expect(isRuntimeConnected(runtime.runtimeId)).toBe(true);
        expect(socket.readyState).toBe(WebSocket.OPEN);
        parked.resolve(undefined);
        await waitFor(() => acks.length === 128 && completed.length === 128, { timeout: 15000 });
        expect(new Set(acks)).toHaveLength(128);
        expect(pending.size).toBe(0);
        for (let lane = 0; lane < 16; lane++) {
          const expected = Array.from({ length: 8 }, (_, item) => lane + item * 16);
          expect(entered.filter((index) => index % 16 === lane)).toEqual(expected);
          expect(completed.filter((index) => index % 16 === lane)).toEqual(expected);
        }
        expect(socket.readyState).toBe(WebSocket.OPEN);
      } finally {
        parked.resolve(undefined);
        ws?.terminate();
        try {
          await h.close();
        } finally {
          handler.mockRestore();
          await destroyTestDatabase(pglite);
        }
      }
    },
  );

  it.each([
    ["send", 72],
    ["effects", 72],
    ["effects", 66],
  ] as const)(
    "settles deferred effects once after %s failure with %i frame slots",
    async (failure, maxPendingDurableFrames) => {
      const { db, pglite } = await createTestDatabase();
      const effects = vi.fn(() => {
        if (failure === "effects") return Promise.reject(new Error("parked effect failed"));
        return Promise.resolve();
      });
      const original = runtimeWebSocketDeps.onSignal;
      const handler = vi
        .spyOn(runtimeWebSocketDeps, "onSignal")
        .mockImplementation(async (signal, ctx) => {
          if (signal.type !== "PrePushHookStarted") return original(signal, ctx);
          if (failure === "send") {
            const send = ctx.ws.send.bind(ctx.ws);
            vi.spyOn(ctx.ws, "send").mockImplementation((...args) => {
              if (typeof args[0] === "string" && args[0].includes('"kind":"signalAck"')) {
                const callback = args.at(-1);
                if (typeof callback === "function") callback(new Error("ACK send failed"));
                return;
              }
              Reflect.apply(send, ctx.ws, args);
            });
          }
          return { ack: "completed", ackAt: "commit", effects };
        });
      const h = await startServer({
        ...DEFAULT_RUNTIME_WS_ADMISSION_LIMITS,
        maxPendingDurableFrames,
      });
      try {
        const runtime = await seedRuntime(db);
        const ws = await authenticate(db, h.port, runtime);
        const acks = trackAcks(ws);
        const done = closed(ws);
        ws.send(
          JSON.stringify(
            signalEnvelope({
              type: "PrePushHookStarted",
              pushId: "failure",
              branch: "main",
              timeoutSecs: 30,
            }),
          ),
        );
        await done;
        expect(effects).toHaveBeenCalledTimes(1);
        expect(acks).toHaveLength(failure === "effects" && maxPendingDurableFrames === 72 ? 1 : 0);
        expect(isRuntimeConnected(runtime.runtimeId)).toBe(false);
      } finally {
        try {
          await h.close();
        } finally {
          handler.mockRestore();
          await destroyTestDatabase(pglite);
        }
      }
    },
  );

  it("invalidates a socket that overflows the durable lane", async () => {
    const { db, pglite } = await createTestDatabase();
    let release: () => void = () => undefined;
    const parked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = await startServer(DEFAULT_RUNTIME_WS_ADMISSION_LIMITS, {
      observeSignal: async (signal: RuntimeSignal) => {
        if (signal.type === "AuthComplete") await parked;
      },
    });
    try {
      const runtime = await seedRuntime(db);
      const ws = await authenticate(db, h.port, runtime);
      const done = closed(ws);
      for (let i = 0; i <= DEFAULT_RUNTIME_WS_ADMISSION_LIMITS.maxPendingDurableFrames; i++) {
        ws.send(durableFrame());
      }
      await done;
      expect(isRuntimeConnected(runtime.runtimeId)).toBe(false);
    } finally {
      release();
      await h.close();
      await destroyTestDatabase(pglite);
    }
  });

  it("admits snapshots, a full 64-frame durable window and interleaved telemetry", async () => {
    const { db, pglite } = await createTestDatabase();
    let release: () => void = () => undefined;
    const parked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const observed: string[] = [];
    const completed: string[] = [];
    let firstDurableEntered = false;
    const h = await startServer(DEFAULT_RUNTIME_WS_ADMISSION_LIMITS, {
      observeSignal: async (signal, ctx) => {
        observed.push(ctx.signalId);
        if (signal.type === "AuthComplete" && !firstDurableEntered) {
          firstDurableEntered = true;
          await parked;
        }
      },
      afterSignal: (_signal, ctx) => {
        completed.push(ctx.signalId);
      },
    });
    let ws: WebSocket | undefined;
    try {
      const runtime = await seedRuntime(db);
      ws = await authenticate(db, h.port, runtime);
      const [row] = await db.select().from(runtimes).where(eq(runtimes.id, runtime.runtimeId));
      const connectionId = must(row?.activeConnectionId, "handshake connection id");
      const snapshot = signalEnvelope(activeAgentsSignal([], connectionId));
      ws.send(JSON.stringify(snapshot));
      const sent = [snapshot.signalId];
      const acked = trackAcks(ws);
      const durableIds = Array.from({ length: 64 }, () => crypto.randomUUID());
      const firstId = must(durableIds[0], "first durable id");
      ws.send(durableFrame(firstId));
      sent.push(firstId);
      await waitFor(() => firstDurableEntered);
      for (let i = 0; i < 200; i++) {
        if (i > 0 && i < durableIds.length) {
          const id = must(durableIds[i], "durable window id");
          ws.send(durableFrame(id));
          sent.push(id);
        }
        const telemetry = telemetryFrame(i);
        const envelope = JSON.parse(telemetry) as { signalId: string };
        ws.send(telemetry);
        sent.push(envelope.signalId);
      }
      await parsedThroughPing(ws);
      expect(ws.readyState).toBe(WebSocket.OPEN);
      expect(isRuntimeConnected(runtime.runtimeId)).toBe(true);
      expect(acked).toEqual([]);
      release();
      await waitFor(() => completed.length === 266 && acked.length === 64, {
        timeout: 15_000,
        message: "durable window and telemetry did not drain",
      });
      expect(acked).toEqual(durableIds);
      // Handshake plus ActiveAgents are the two session snapshots. Both lanes
      // retain the same dispatch and completion order after authentication.
      expect(observed.slice(1)).toEqual(sent);
      expect(completed.slice(1)).toEqual(sent);
      expect(ws.readyState).toBe(WebSocket.OPEN);
      expect(isRuntimeConnected(runtime.runtimeId)).toBe(true);
    } finally {
      release();
      ws?.terminate();
      await h.close();
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["frames", "bytes"] as const)(
    "drops excess telemetry %s and keeps durable delivery and telemetry recovery live",
    async (budget) => {
      const { db, pglite } = await createTestDatabase();
      let release: () => void = () => undefined;
      const parked = new Promise<void>((resolve) => {
        release = resolve;
      });
      let firstDurableEntered = false;
      let telemetryHandled = 0;
      const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const h = await startServer(DEFAULT_RUNTIME_WS_ADMISSION_LIMITS, {
        observeSignal: async (signal) => {
          if (signal.type === "AuthComplete" && !firstDurableEntered) {
            firstDurableEntered = true;
            await parked;
          }
          if (
            signal.type === "ContextLength" ||
            signal.type === "TokenUsage" ||
            signal.type === "AgentResponseDelta"
          ) {
            telemetryHandled += 1;
          }
        },
      });
      let ws: WebSocket | undefined;
      try {
        const runtime = await seedRuntime(db);
        ws = await authenticate(db, h.port, runtime);
        const acked = trackAcks(ws);
        const firstId = crypto.randomUUID();
        ws.send(durableFrame(firstId));
        await waitFor(() => firstDurableEntered);
        const count = budget === "frames" ? 520 : 10;
        const accepted = budget === "frames" ? 512 : 8;
        for (let i = 0; i < count; i++) {
          ws.send(telemetryFrame(i, budget === "bytes" ? "x".repeat(1_000_000) : undefined));
        }
        const laterId = crypto.randomUUID();
        ws.send(durableFrame(laterId));
        await parsedThroughPing(ws);
        expect(ws.readyState).toBe(WebSocket.OPEN);
        expect(isRuntimeConnected(runtime.runtimeId)).toBe(true);
        expect(telemetryHandled).toBe(0);
        expect(
          warning.mock.calls.filter(([text]) => String(text).includes("Dropping telemetry frame")),
        ).toHaveLength(1);
        release();
        await waitFor(() => acked.includes(laterId), {
          timeout: 15_000,
          message: "durable frame behind telemetry overflow did not finish",
        });
        expect(acked).toEqual([firstId, laterId]);
        expect(telemetryHandled).toBe(accepted);
        const barrierId = crypto.randomUUID();
        ws.send(telemetryFrame(count));
        ws.send(durableFrame(barrierId));
        await waitFor(() => acked.includes(barrierId));
        expect(telemetryHandled).toBe(accepted + 1);
        expect(ws.readyState).toBe(WebSocket.OPEN);
        expect(isRuntimeConnected(runtime.runtimeId)).toBe(true);
      } finally {
        release();
        ws?.terminate();
        await h.close();
        await destroyTestDatabase(pglite);
        warning.mockRestore();
      }
    },
  );

  it("pauses reading behind a PTY backlog and delivers every chunk in order", async () => {
    const { db, pglite } = await createTestDatabase();
    let release: () => void = () => undefined;
    const parked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chunks: string[] = [];
    const paused = Promise.withResolvers<undefined>();
    const h = await startServer(
      { ptyPauseFrames: 4, ptyResumeFrames: 1 },
      {
        observePtyBackpressure: () => {
          paused.resolve(undefined);
        },
        observeSignal: async (signal: RuntimeSignal) => {
          if (signal.type !== "PtyOutput") return;
          chunks.push(signal.data);
          if (signal.data === "0") await parked;
        },
      },
    );
    try {
      const runtime = await seedRuntime(db);
      const ws = await authenticate(db, h.port, runtime);
      const acked = trackAcks(ws);
      for (let i = 0; i < 4; i++) ws.send(ptyFrame(String(i)));
      await paused.promise;
      await waitFor(() => chunks.length === 1);
      for (let i = 4; i < 12; i++) ws.send(ptyFrame(String(i)));
      const durableId = crypto.randomUUID();
      ws.send(durableFrame(durableId));

      // Reading stopped at the high-water mark, so the durable frame is still
      // unread even though its lane is idle.
      expect(chunks).toEqual(["0"]);
      expect(acked).not.toContain(durableId);

      release();
      await waitFor(() => chunks.length === 12 && acked.includes(durableId), {
        timeout: 5_000,
        message: `backlog did not drain: ${JSON.stringify(chunks)}`,
      });
      expect(chunks).toEqual(Array.from({ length: 12 }, (_, i) => String(i)));
      expect(ws.readyState).toBe(WebSocket.OPEN);
    } finally {
      release();
      await h.close();
      await destroyTestDatabase(pglite);
    }
  });

  it("accepts a 16 MiB frame and closes a frame over 32 MiB with 1009", async () => {
    const { db, pglite } = await createTestDatabase();
    const h = await startServer({});
    try {
      const runtime = await seedRuntime(db);
      const ws = await authenticate(db, h.port, runtime);
      // Not a valid signal: an authenticated malformed frame is dropped, so an
      // open socket afterwards proves the transport accepted the size.
      ws.send("x".repeat(16 * 1024 * 1024));
      const durableId = crypto.randomUUID();
      const acked = trackAcks(ws);
      ws.send(durableFrame(durableId));
      await waitFor(() => acked.includes(durableId), {
        timeout: 10_000,
        message: "socket stopped serving after a 16 MiB frame",
      });

      const done = closed(ws);
      ws.send(Buffer.alloc(RUNTIME_WS_MAX_PAYLOAD_BYTES + 1, 0x78), { binary: false });
      expect(await done).toBe(1009);
    } finally {
      await h.close();
      await destroyTestDatabase(pglite);
    }
  });
});

describe("Trustee socket admission and refresh", () => {
  let fixture: Awaited<ReturnType<typeof createTestDatabase>>;
  let server: Awaited<ReturnType<typeof startRuntimeWsTestServer>>;
  let account: Awaited<ReturnType<typeof createTestTrusteeAccount>>;
  let runtimeId: string;
  let tee: ReturnType<typeof createTestTrusteeKeyPair>;
  beforeEach(async () => {
    fixture = await createTestDatabase();
    account = await createTestTrusteeAccount(fixture.db);
    ({ runtimeId } = await createTestRuntime(fixture.db, {
      accountId: account.accountId,
    }));
    await fixture.db
      .update(runtimes)
      .set({ launchImageDigest: TEST_LAUNCH_IMAGE_DIGEST })
      .where(eq(runtimes.id, runtimeId));
    tee = createTestTrusteeKeyPair();
    await recordTestLaunchKey(fixture.db, runtimeId, tee.publicKey);
    server = await startRuntimeWsTestServer();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await server.close();
    await destroyTestDatabase(fixture.pglite);
  });
  function token(exp = Math.floor(Date.now() / 1000) + 300) {
    return signTestTrusteeToken({
      accountId: account.accountId,
      runtimeId,
      teePublicKey: tee.publicKey,
      privateKey: account.authority.privateKey,
      claims: { exp },
    });
  }
  function message(ws: WebSocket, kind: string) {
    return new Promise<string>((resolve, reject) => {
      const received = (raw: WebSocket.RawData) => {
        const text = Buffer.isBuffer(raw)
          ? raw.toString()
          : Buffer.from(raw as ArrayBuffer).toString();
        const parsed = JSON.parse(text) as { kind: string };
        if (parsed.kind !== kind) return;
        ws.off("message", received);
        ws.off("close", failed);
        resolve(text);
      };
      const failed = () => {
        ws.off("message", received);
        reject(new Error(`Closed before ${kind}`));
      };
      ws.on("message", received);
      ws.once("close", failed);
    });
  }
  async function stage(
    exp?: number,
    store = { encrypted: false, tokenKid: null as string | null },
  ) {
    const ws = await openSocket(server.port);
    const connectionId = crypto.randomUUID();
    const admissionToken = await token(exp);
    const acked = message(ws, "handshakeAck");
    ws.send(
      JSON.stringify(
        signalEnvelope({
          type: "Handshake",
          store,
          runtimeId,
          connectionId,
          instanceId: crypto.randomUUID(),
          admission: { kind: "trustee", admissionToken, teePublicKey: tee.publicKey },
          version: "trustee-test",
          availableAdapters: CLAUDE,
          capabilities: [],
        }),
      ),
    );
    const ack = handshakeAckSchema.parse(JSON.parse(await acked));
    expect(ack.popChallenge).toBeUndefined();
    if (!ack.popChallengeJwe) throw new Error("Missing Trustee challenge");
    const privateJwk = tee.privateKey.export({ format: "jwk" });
    const { plaintext } = await flattenedDecrypt(
      ack.popChallengeJwe,
      await importJWK(privateJwk, "ECDH-ES+A256KW"),
    );
    expect(plaintext).toHaveLength(32);
    const proof = {
      v: RUNTIME_PROTOCOL_VERSION,
      kind: "admissionProof",
      connectionId,
      admissionToken,
      pop: Buffer.from(plaintext).toString("base64url"),
    };
    return { ws, proof };
  }
  async function admit(exp?: number) {
    const staged = await stage(exp);
    staged.ws.send(JSON.stringify(staged.proof));
    await waitFor(() => isRuntimeConnected(runtimeId));
    await server.settle();
    return staged.ws;
  }
  it.each([false, true])(
    "persists old-key store reports only on proof install and arms reseal unless retirement requested: %s",
    async (requested) => {
      const next = await signTestAccountKeyBundle(account.accountId, account.authority.privateKey);
      await fixture.db.transaction((tx) =>
        rotateAccountKeyRegistration(tx, account.accountId, account.bundle.kid, next),
      );
      await fixture.db
        .update(accountKeys)
        .set({ resealDueAt: null, retireRequestedAt: requested ? new Date() : null })
        .where(eq(accountKeys.id, account.bundle.kid));
      const error = vi.spyOn(console, "error").mockReturnValue(undefined);
      const staged = await stage(undefined, { encrypted: true, tokenKid: account.bundle.kid });
      expect(
        (await fixture.db.select().from(runtimes).where(eq(runtimes.id, runtimeId)))[0]
          ?.storeReportedAt,
      ).toBeNull();
      staged.ws.send(JSON.stringify(staged.proof));
      await waitFor(() => isRuntimeConnected(runtimeId));
      const [reported] = await fixture.db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
      expect(reported).toMatchObject({ storeEncrypted: true, storeKeyKid: account.bundle.kid });
      expect(reported?.storeReportedAt).toBeInstanceOf(Date);
      const [key] = await fixture.db
        .select()
        .from(accountKeys)
        .where(eq(accountKeys.id, account.bundle.kid));
      if (requested) {
        expect(key?.resealDueAt).toBeNull();
        expect(error).toHaveBeenCalled();
      } else {
        expect(key?.resealDueAt).toBeInstanceOf(Date);
        expect(error).not.toHaveBeenCalled();
      }
    },
  );
  it("decrypts JWE PoP, installs only after proof, and refreshes expiry", async () => {
    const staged = await stage();
    expect(isRuntimeConnected(runtimeId)).toBe(false);
    staged.ws.send(JSON.stringify(staged.proof));
    await waitFor(() => isRuntimeConnected(runtimeId));
    const exp = Math.floor(Date.now() / 1000) + 600;
    const refreshed = message(staged.ws, "tokenRefreshAck");
    staged.ws.send(
      JSON.stringify({
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "tokenRefresh",
        admissionToken: await token(exp),
      }),
    );
    expect(JSON.parse(await refreshed)).toMatchObject({
      v: RUNTIME_PROTOCOL_VERSION,
      kind: "tokenRefreshAck",
      exp,
    });
    expect(isRuntimeConnected(runtimeId)).toBe(true);
  });
  it.each([false, true])(
    "refresh after an aged launch statement requires re-signing: %s",
    async (resigned) => {
      const initialExp = Math.floor(Date.now() / 1000) + 300;
      const ws = await admit(initialExp);
      await recordTestLaunchKey(
        fixture.db,
        runtimeId,
        tee.publicKey,
        new Date(Date.now() - 901_000),
      );
      if (resigned) await recordTestLaunchKey(fixture.db, runtimeId, tee.publicKey);
      const result = resigned ? message(ws, "tokenRefreshAck") : closed(ws);
      const exp = initialExp + 300;
      ws.send(
        JSON.stringify({
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "tokenRefresh",
          admissionToken: await token(exp),
        }),
      );
      if (resigned) {
        expect(JSON.parse(String(await result))).toMatchObject({ kind: "tokenRefreshAck", exp });
        expect(isRuntimeConnected(runtimeId)).toBe(true);
      } else {
        expect(await result).toBe(4001);
        expect(isRuntimeConnected(runtimeId)).toBe(false);
      }
    },
  );
  it("refuses incorrect PoP without installing a session", async () => {
    const { ws, proof } = await stage();
    const close = closed(ws);
    ws.send(JSON.stringify({ ...proof, pop: Buffer.alloc(32).toString("base64url") }));
    expect(await close).toBe(1008);
    expect(isRuntimeConnected(runtimeId)).toBe(false);
  });
  it.each(["authority", "digest", "served keys"])(
    "refuses proof snapshot drift: %s",
    async (drift) => {
      const { ws, proof } = await stage();
      const close = closed(ws);
      if (drift === "authority")
        await fixture.db
          .update(accounts)
          .set({ kbsTrustAnchor: createTestTrusteeKeyPair().publicKey })
          .where(eq(accounts.id, account.accountId));
      if (drift === "digest")
        await fixture.db
          .update(runtimes)
          .set({ launchImageDigest: `sha256:${"cd".repeat(32)}` })
          .where(eq(runtimes.id, runtimeId));
      if (drift === "served keys")
        await fixture.db
          .update(accountKeys)
          .set({ status: "retiring" })
          .where(eq(accountKeys.accountId, account.accountId));
      ws.send(JSON.stringify(proof));
      expect(await close).toBe(1008);
      expect(isRuntimeConnected(runtimeId)).toBe(false);
    },
  );
  it("refuses tokenRefresh before authentication", async () => {
    const ws = await openSocket(server.port);
    const close = closed(ws);
    ws.send(
      JSON.stringify({
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "tokenRefresh",
        admissionToken: await token(),
      }),
    );
    expect(await close).toBe(4001);
  });
  it.each(["malformed", "bad signature", "same expiry", "missing launch key"])(
    "closes admitted socket 4001 on %s refresh",
    async (reason) => {
      const initialExp = Math.floor(Date.now() / 1000) + 300;
      const ws = await admit(initialExp);
      const close = closed(ws);
      if (reason === "missing launch key")
        await fixture.db.delete((await import("@/server/db/schema")).runtimeLaunchKeys);
      const next =
        reason === "bad signature"
          ? "invalid-token"
          : await token(initialExp + (reason === "same expiry" ? 0 : 300));
      ws.send(
        JSON.stringify({
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "tokenRefresh",
          ...(reason === "malformed" ? {} : { admissionToken: next }),
        }),
      );
      expect(await close).toBe(4001);
    },
  );
  it("closes concurrent refresh with 1008 and does not publish an ack", async () => {
    const ws = await admit();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const original = trusteeVerifier.verifyTrusteeAdmission;
    vi.spyOn(trusteeVerifier, "verifyTrusteeAdmission").mockImplementation(async (...args) => {
      entered();
      await held;
      return original(...args);
    });
    const close = closed(ws);
    const frame = JSON.stringify({
      v: RUNTIME_PROTOCOL_VERSION,
      kind: "tokenRefresh",
      admissionToken: await token(Math.floor(Date.now() / 1000) + 600),
    });
    try {
      ws.send(frame);
      await started;
      ws.send(frame);
      expect(await close).toBe(1008);
    } finally {
      release();
      await server.idle();
    }
  });
  it("refuses a correctly signed local token for a remote account", async () => {
    const [runtime] = await fixture.db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
    const fingerprint = await runtimeKeySetDigest(fixture.db, runtimeId);
    if (!runtime || !fingerprint || !admissionPublicKey)
      throw new Error("Missing fixture identity");
    const admissionToken = await signAdmissionToken({
      runtimeId,
      accountId: account.accountId,
      runtimePublicKey: admissionPublicKey,
      fingerprint,
      apiKeyHash: runtime.apiKeyHash,
    });
    const ws = await openSocket(server.port);
    const close = closed(ws);
    ws.send(handshakeFrame(runtimeId, admissionToken, crypto.randomUUID()));
    expect(await close).toBe(4001);
    expect(isRuntimeConnected(runtimeId)).toBe(false);
  });
  it("does not ack a refresh completing after the expiry timer closes its socket", async () => {
    const ws = await admit(Math.floor(Date.now() / 1000) + 2);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let enter!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const original = trusteeVerifier.verifyTrusteeAdmission;
    vi.spyOn(trusteeVerifier, "verifyTrusteeAdmission").mockImplementationOnce(async (...args) => {
      enter();
      await held;
      return original(...args);
    });
    let acks = 0;
    ws.on("message", (raw) => {
      const text = Array.isArray(raw)
        ? Buffer.concat(raw).toString()
        : Buffer.from(raw as ArrayBuffer).toString();
      if ((JSON.parse(text) as { kind: string }).kind === "tokenRefreshAck") acks++;
    });
    const close = closed(ws);
    try {
      ws.send(
        JSON.stringify({
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "tokenRefresh",
          admissionToken: await token(Math.floor(Date.now() / 1000) + 600),
        }),
      );
      await entered;
      expect(await close).toBe(4001);
    } finally {
      release();
      await server.idle();
    }
    expect(acks).toBe(0);
    expect(isRuntimeConnected(runtimeId)).toBe(false);
  });
  it("closes Trustee sessions at exp with 4001", async () => {
    const ws = await admit(Math.floor(Date.now() / 1000) + 2);
    expect(await closed(ws)).toBe(4001);
  });
  it("local sessions remain connected beyond token exp and refuse Trustee-only refresh", async () => {
    const local = await seedRuntime(fixture.db);
    const ws = await authenticate(fixture.db, server.port, local);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 25 * 3_600_000);
      await server.settle();
      expect(ws.readyState).toBe(WebSocket.OPEN);
      expect(isRuntimeConnected(local.runtimeId)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
    const close = closed(ws);
    ws.send(
      JSON.stringify({
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "tokenRefresh",
        admissionToken: await token(),
      }),
    );
    expect(await close).toBe(4001);
  });
  it("refresh survives the old expiry timer", async () => {
    const ws = await admit(Math.floor(Date.now() / 1000) + 2);
    const refreshed = message(ws, "tokenRefreshAck");
    ws.send(
      JSON.stringify({
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "tokenRefresh",
        admissionToken: await token(Math.floor(Date.now() / 1000) + 300),
      }),
    );
    await refreshed;
    await new Promise((resolve) => setTimeout(resolve, 2200));
    await server.settle();
    expect(ws.readyState).toBe(WebSocket.OPEN);
    expect(isRuntimeConnected(runtimeId)).toBe(true);
  });
});
