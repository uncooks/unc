import { stampPeerSource } from "@/server/runtime/source-admission";
import { IncomingMessage } from "node:http";
import { Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_RUNTIME_WS_ADMISSION_LIMITS,
  normalizeIpAddress,
  parseTrustedProxyCidrs,
  resolveRuntimeSource,
  RuntimeEarlyAckBudget,
  RuntimePreAuthGate,
  RuntimeSocketFlow,
  RuntimeWsAdmission,
  RuntimeWsReservation,
  type RuntimeWsAdmissionLimits,
} from "@/server/runtime/ws-admission";

function request(remoteAddress: string | undefined, xff?: string | string[]): IncomingMessage {
  const socket = new Socket();
  Object.defineProperty(socket, "remoteAddress", { value: remoteAddress });
  const req = new IncomingMessage(socket);
  if (xff !== undefined) req.headers["x-forwarded-for"] = Array.isArray(xff) ? xff.join(",") : xff;
  return req;
}

function limits(overrides: Partial<RuntimeWsAdmissionLimits> = {}): RuntimeWsAdmissionLimits {
  return { ...DEFAULT_RUNTIME_WS_ADMISSION_LIMITS, ...overrides };
}

function reserve(admission: RuntimeWsAdmission, source: string): RuntimeWsReservation {
  const result = admission.tryReserve(source);
  if (!(result instanceof RuntimeWsReservation)) throw new Error(`refused: ${result.reason}`);
  return result;
}

describe("trusted proxy CIDRs and source resolution", () => {
  it("normalizes mapped IPv4, ports and brackets", () => {
    expect(normalizeIpAddress("::ffff:10.0.0.1")).toBe("10.0.0.1");
    expect(normalizeIpAddress(" 1.2.3.4:5678 ")).toBe("1.2.3.4");
    expect(normalizeIpAddress("[2001:db8::1]:443")).toBe("2001:db8::1");
    expect(normalizeIpAddress("2001:DB8::1")).toBe("2001:db8::1");
    expect(normalizeIpAddress("unknown")).toBeNull();
    expect(normalizeIpAddress(undefined)).toBeNull();
  });

  it("parses CIDRs and bare addresses and rejects malformed entries", () => {
    expect(parseTrustedProxyCidrs(undefined)).toBeNull();
    expect(parseTrustedProxyCidrs(" , ")).toBeNull();
    const list = parseTrustedProxyCidrs("172.31.250.2/32, 10.0.0.0/8,fd00::/8,192.0.2.7");
    expect(list?.check("172.31.250.2", "ipv4")).toBe(true);
    expect(list?.check("172.31.250.3", "ipv4")).toBe(false);
    expect(list?.check("10.9.9.9", "ipv4")).toBe(true);
    expect(list?.check("fd12::1", "ipv6")).toBe(true);
    expect(list?.check("192.0.2.7", "ipv4")).toBe(true);
    expect(() => parseTrustedProxyCidrs("10.0.0.0/33")).toThrow(/prefix/);
    expect(() => parseTrustedProxyCidrs("10.0.0.0/x")).toThrow(/prefix/);
    expect(() => parseTrustedProxyCidrs("proxy.internal")).toThrow(/not an IP/);
  });

  it("uses the TCP peer when nothing is trusted or the peer is untrusted", () => {
    const trusted = parseTrustedProxyCidrs("10.0.0.2");
    expect(resolveRuntimeSource(request("203.0.113.9", "198.51.100.1"), null)).toBe("203.0.113.9");
    expect(resolveRuntimeSource(request("203.0.113.9", "198.51.100.1"), trusted)).toBe(
      "203.0.113.9",
    );
  });

  it("overwrites a client peer-source header with the TCP peer despite spoofed XFF", () => {
    const req = request("203.0.113.9", "198.51.100.1");
    req.headers["x-unc-peer-source"] = "attacker-selected";
    stampPeerSource(req, parseTrustedProxyCidrs("10.0.0.2"));
    expect(req.headers["x-unc-peer-source"]).toBe("203.0.113.9");
  });

  it("takes the rightmost untrusted forwarded address from a trusted peer", () => {
    const trusted = parseTrustedProxyCidrs("10.0.0.0/24");
    expect(
      resolveRuntimeSource(request("::ffff:10.0.0.2", "6.6.6.6, 198.51.100.1, 10.0.0.7"), trusted),
    ).toBe("198.51.100.1");
    expect(resolveRuntimeSource(request("10.0.0.2", ["6.6.6.6", "198.51.100.1"]), trusted)).toBe(
      "198.51.100.1",
    );
    expect(resolveRuntimeSource(request("10.0.0.2", "10.0.0.5, 10.0.0.6"), trusted)).toBe(
      "10.0.0.5",
    );
  });

  it("falls back to the peer for a missing or malformed header", () => {
    const trusted = parseTrustedProxyCidrs("10.0.0.2");
    expect(resolveRuntimeSource(request("10.0.0.2"), trusted)).toBe("10.0.0.2");
    expect(resolveRuntimeSource(request("10.0.0.2", "198.51.100.1, junk"), trusted)).toBe(
      "10.0.0.2",
    );
  });
});

describe("RuntimeWsAdmission", () => {
  it("caps unauthenticated reservations per source and per process", () => {
    const admission = new RuntimeWsAdmission(
      limits({ maxUnauthenticated: 3, maxUnauthenticatedPerSource: 2 }),
    );
    const a1 = reserve(admission, "a");
    reserve(admission, "a");
    expect(admission.tryReserve("a")).toMatchObject({ status: 429 });
    reserve(admission, "b");
    expect(admission.tryReserve("c")).toMatchObject({ status: 503 });
    a1.endTransport();
    expect(admission.tryReserve("c")).toBeInstanceOf(RuntimeWsReservation);
  });

  it("holds the slot until both transport and authentication end", () => {
    const admission = new RuntimeWsAdmission(limits());
    const r = reserve(admission, "a");
    r.beginAuth();
    r.endTransport();
    expect(admission.snapshot().reserved).toBe(1);
    r.endAuth();
    expect(admission.snapshot().reserved).toBe(0);
    r.endAuth();
    r.endTransport();
    expect(admission.snapshot().reserved).toBe(0);
  });

  it("releases on admission and never charges an admitted socket", () => {
    const admission = new RuntimeWsAdmission(limits({ sourceFailureBurst: 1 }));
    const r = reserve(admission, "a");
    r.beginAuth();
    r.admit();
    expect(admission.snapshot().reserved).toBe(0);
    r.chargeFailure();
    r.endTransport();
    expect(admission.tryReserve("a")).toBeInstanceOf(RuntimeWsReservation);
  });

  it("charges one token per failed reservation and refills over time", () => {
    let now = 0;
    const admission = new RuntimeWsAdmission(
      limits({ sourceFailureBurst: 2, sourceFailureRefillMs: 1_000 }),
      () => now,
    );
    for (let i = 0; i < 2; i++) {
      const r = reserve(admission, "a");
      r.chargeFailure();
      r.chargeFailure();
      r.endTransport();
    }
    expect(admission.tryReserve("a")).toMatchObject({ status: 429, retryAfterSeconds: 1 });
    expect(admission.tryReserve("b")).toBeInstanceOf(RuntimeWsReservation);
    now = 1_000;
    expect(admission.tryReserve("a")).toBeInstanceOf(RuntimeWsReservation);
  });

  it("charges a transport that closes before any Handshake", () => {
    const admission = new RuntimeWsAdmission(limits({ sourceFailureBurst: 1 }));
    reserve(admission, "a").endTransport();
    expect(admission.tryReserve("a")).toMatchObject({ status: 429 });
  });

  it("evicts idle sources and refuses new ones when tracking is full", () => {
    let now = 0;
    const admission = new RuntimeWsAdmission(
      limits({ maxTrackedSources: 1, sourceFailureRefillMs: 1_000 }),
      () => now,
    );
    const r = reserve(admission, "a");
    r.beginAuth();
    r.endAuth();
    r.endTransport();
    expect(admission.snapshot().sources).toBe(0);
    const failed = reserve(admission, "a");
    failed.endTransport();
    expect(admission.snapshot().sources).toBe(1);
    expect(admission.tryReserve("b")).toMatchObject({ status: 503 });
    now = 60_000;
    expect(admission.tryReserve("b")).toBeInstanceOf(RuntimeWsReservation);
  });
});

describe("RuntimeSocketFlow", () => {
  it("pauses on the first reason and resumes after the last", () => {
    const target = { pause: vi.fn(), resume: vi.fn() };
    const flow = new RuntimeSocketFlow(target);
    flow.pause("authenticating");
    flow.pause("pty-backlog");
    flow.pause("pty-backlog");
    flow.resume("authenticating");
    expect(target.resume).not.toHaveBeenCalled();
    flow.resume("pty-backlog");
    flow.resume("pty-backlog");
    expect(target.pause).toHaveBeenCalledTimes(1);
    expect(target.resume).toHaveBeenCalledTimes(1);
  });
});

describe("RuntimePreAuthGate", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function gate(overrides: Partial<RuntimeWsAdmissionLimits> = {}) {
    const admission = new RuntimeWsAdmission(limits({ sourceFailureBurst: 1, ...overrides }));
    const reservation = reserve(admission, "a");
    const hooks = { terminate: vi.fn(), pause: vi.fn(), resume: vi.fn() };
    const g = new RuntimePreAuthGate(
      reservation,
      limits({ sourceFailureBurst: 1, ...overrides }),
      hooks,
    );
    const charged = () => {
      reservation.endTransport();
      const result = admission.tryReserve("a");
      return !(result instanceof RuntimeWsReservation);
    };
    return { g, hooks, reservation, charged };
  }

  it("requires a Handshake first and pauses while authenticating", () => {
    const first = gate();
    expect(first.g.onFrame("other")).toBe("terminate");
    expect(first.hooks.terminate).toHaveBeenCalledWith("first frame is not a Handshake");
    expect(first.charged()).toBe(true);

    const second = gate();
    expect(second.g.onFrame("handshake")).toBe("process");
    expect(second.hooks.pause).toHaveBeenCalledTimes(1);
    expect(second.g.onFrame("handshake")).toBe("terminate");
    expect(second.charged()).toBe(true);
  });

  it("requires proof after staging and bounds frames while verifying proof", () => {
    const { g, hooks } = gate({ preAuthMaxFrames: 2 });
    expect(g.onFrame("handshake")).toBe("process");
    expect(g.onAwaitingProof()).toBe(true);
    g.onHandshakeSettled();
    expect(g.onFrame("proof")).toBe("process");
    expect(g.onFrame("other")).toBe("process");
    expect(hooks.terminate).not.toHaveBeenCalled();
    g.onProofSettled();
    g.dispose();
    const waiting = gate();
    waiting.g.onFrame("handshake");
    waiting.g.onAwaitingProof();
    waiting.g.onHandshakeSettled();
    expect(waiting.g.onFrame("other")).toBe("terminate");
    waiting.g.dispose();
  });

  it("terminates on the byte budget", () => {
    const { g, hooks, charged } = gate({ preAuthMaxBytes: 10 });
    g.onTransportBytes(10);
    expect(hooks.terminate).not.toHaveBeenCalled();
    g.onTransportBytes(1);
    expect(hooks.terminate).toHaveBeenCalledWith("pre-auth byte budget");
    expect(charged()).toBe(true);
  });

  it("charges a deadline before the Handshake but not while authenticating", () => {
    vi.useFakeTimers();
    const silent = gate({ authTimeoutMs: 100 });
    vi.advanceTimersByTime(100);
    expect(silent.hooks.terminate).toHaveBeenCalledWith("authentication deadline");
    expect(silent.charged()).toBe(true);

    const slow = gate({ authTimeoutMs: 100 });
    slow.g.onFrame("handshake");
    vi.advanceTimersByTime(100);
    expect(slow.hooks.terminate).toHaveBeenCalledWith("authentication deadline");
    slow.g.onHandshakeSettled();
    expect(slow.charged()).toBe(false);
  });

  it("clears the deadline and resumes reading on admission", () => {
    vi.useFakeTimers();
    const { g, hooks, reservation } = gate({ authTimeoutMs: 100 });
    g.onFrame("handshake");
    g.onAdmitted();
    expect(reservation.isReleased).toBe(true);
    expect(hooks.resume).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1_000);
    expect(hooks.terminate).not.toHaveBeenCalled();
    expect(g.onFrame("other")).toBe("process");
  });

  it("resumes after a rejected Handshake and drops later frames", () => {
    const { g, hooks, charged } = gate();
    g.onFrame("handshake");
    g.onCredentialsRejected();
    g.onHandshakeSettled();
    expect(hooks.resume).toHaveBeenCalledTimes(1);
    expect(g.onFrame("other")).toBe("drop");
    expect(charged()).toBe(true);
  });
});

describe("early commit ACK headroom", () => {
  it("retains at most six default tails and returns each reservation exactly once", () => {
    const budget = new RuntimeEarlyAckBudget(limits());
    const releases = Array.from({ length: 6 }, () => budget.reserve(100));
    expect(releases.every((release) => release !== undefined)).toBe(true);
    expect(budget.reserve(100)).toBeUndefined();
    releases[0]?.();
    releases[0]?.();
    const replacement = budget.reserve(100);
    expect(replacement).toBeDefined();
    expect(budget.reserve(100)).toBeUndefined();
    replacement?.();
    for (const release of releases) release?.();
    expect(budget.reserve(100)).toBeDefined();
  });

  it("reserves byte headroom independently of frame headroom", () => {
    const budget = new RuntimeEarlyAckBudget(limits());
    const release = budget.reserve(16 * 1024 * 1024);
    expect(release).toBeDefined();
    expect(budget.reserve(1)).toBeUndefined();
    release?.();
    expect(budget.reserve(16 * 1024 * 1024 + 1)).toBeUndefined();
    expect(budget.reserve(16 * 1024 * 1024)).toBeDefined();
  });

  it.each([
    { maxPendingDurableFrames: 64 },
    { maxPendingDurableFrames: 66 },
    { maxPendingDurableBytes: 32 * 1024 * 1024 },
    { maxPendingDurableBytes: 1024 },
  ])("disables early ACK tails without headroom: %j", (overrides) => {
    const budget = new RuntimeEarlyAckBudget(limits(overrides));
    expect(budget.reserve(1)).toBeUndefined();
  });
});

it.each(["bad signature", "signed stale", "signed legacy", "retired legacy"])(
  "closes a %s JWT with 4001 and charges only invalid credentials",
  async (kind) => {
    const { createTestDatabase, destroyTestDatabase } = await import("../helpers/db");
    const { createTestRuntime } = await import("../helpers/runtime-fixtures");
    const { issueTestAdmissionToken, legacyTestAdmissionToken } =
      await import("../helpers/runtime-admission");
    const { generateAccountKeyPair } = await import("@/server/kbs/hpke-node");
    const { startRuntimeWsTestServer } = await import("../helpers/runtime-ws-server");
    const { signalEnvelope } = await import("../helpers/runtime-signal");
    const { WebSocket } = await import("ws");
    const { db, pglite } = await createTestDatabase();
    let admission: RuntimeWsAdmission | undefined;
    const server = await startRuntimeWsTestServer({
      admission: {
        limits: { sourceFailureBurst: 1, sourceFailureRefillMs: 60_000 },
        onCreated: (value) => {
          admission = value;
        },
      },
    });
    const pair = await generateAccountKeyPair();
    let ws: InstanceType<typeof WebSocket> | undefined;
    try {
      const runtime = await createTestRuntime(db, {
        accountId: crypto.randomUUID(),
      });
      let token = await issueTestAdmissionToken(db, runtime, pair.publicKey);
      if (kind === "bad signature") token += "invalid";
      else {
        const { runtimes } = await import("@/server/db/schema");
        const { eq } = await import("drizzle-orm");
        if (kind === "signed stale")
          await db
            .update(runtimes)
            .set({ apiKeyHash: "rotated" })
            .where(eq(runtimes.id, runtime.runtimeId));
        else {
          token = await legacyTestAdmissionToken(token);
          if (kind === "retired legacy")
            await db.delete(runtimes).where(eq(runtimes.id, runtime.runtimeId));
        }
      }
      ws = new WebSocket(`ws://127.0.0.1:${String(server.port)}/ws/runtime`);
      const closed = new Promise<number>((resolve) => ws?.once("close", resolve));
      await new Promise<void>((resolve) => ws?.once("open", resolve));
      ws.send(
        JSON.stringify(
          signalEnvelope({
            type: "Handshake",
            store: { encrypted: false, tokenKid: null },
            runtimeId: runtime.runtimeId,
            admission: { kind: "local", admissionToken: token, runtimePublicKey: pair.publicKey },

            connectionId: crypto.randomUUID(),
            instanceId: crypto.randomUUID(),
            version: "test",
            availableAdapters: [],
          }),
        ),
      );
      expect(await closed).toBe(4001);
      await server.idle();
      const reservation = admission?.tryReserve("127.0.0.1");
      if (kind === "bad signature") expect(reservation).toMatchObject({ status: 429 });
      else {
        expect(reservation).toBeInstanceOf(RuntimeWsReservation);
        if (reservation instanceof RuntimeWsReservation) reservation.endTransport();
      }
    } finally {
      ws?.terminate();
      pair.privateKey.fill(0);
      await server.close();
      await destroyTestDatabase(pglite);
    }
  },
);
