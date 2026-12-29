import {
  queueDeletedAgentData,
  sendFinalAccountRemovals,
} from "@/server/engine/deletion-agent-data";
import { removalPending } from "@/server/engine/agent-data-removal";
import * as runtimeDeletion from "@/server/runtime/delete-runtimes";
import * as runtimeConnections from "@/server/runtime/connection";
import { checkedSpyOn } from "../helpers/runtime-command-mocks";
import { getRepositoryRoot } from "@/server/trpc/repository-root";
import { accounts, schedulerServiceWakeups } from "@/server/db/schema";
import { storeTestBlob } from "../helpers/upload-storage";
import { createClient } from "redis";
import superjson from "superjson";
import { randomUUID } from "node:crypto";
import { BrowserPublications } from "@/server/replica/browser";
import { barrier } from "../helpers/postgres";
import { REPLICA_HEARTBEAT_MS, REPLICA_REFRESH_WATCHDOG_MS } from "@/server/replica/leases";
import WebSocket from "../helpers/runtime-test-websocket";
import { seedAccount } from "../helpers/secrets";
import { signalEnvelope } from "../helpers/runtime-signal";
import { startRuntimeWsTestServer } from "../helpers/runtime-ws-server";
import {
  isRuntimeConnected,
  isRuntimeStillConnected,
  sendCommandWithAckLocal,
} from "@/server/runtime/connection";
import { registerExport, waitForExport } from "@/server/engine/session-export-store";
import {
  controlPlaneToRuntimeMessageSchema,
  type CommandAckMessage,
} from "@/server/runtime/protocol";
import { browserRuntimePolicy } from "@/server/ui/connection";
import { members } from "@/server/db/schema";
import { scaffoldTask } from "../helpers/fixtures";
import { extractAndAttachUploads } from "@/server/engine/uploads";
import { installRuntimeReplicaPort } from "@/server/replica/runtime-port";
import { sessionDispatchPolicy } from "@/server/runtime/dispatch-policy";
import { agents, uploads } from "@/server/db/schema";
import { z } from "zod";
import { eq, sql } from "drizzle-orm";
import { RuntimeReplicaRouter } from "@/server/replica/runtime";
import { defineDispatchPolicy } from "@/server/runtime/dispatch-policy";
import { CommandNotDispatchedError } from "@/server/runtime/command-errors";
import { sessionAuthority, SessionSupersededError } from "@/server/runtime/session-authority";
import { queryClaudeUsageCommand } from "@/server/runtime/commands";
import { newWireCommandId } from "@/server/runtime/command-id";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { assertRuntimeIoOutsideTransaction } from "@/server/db/transaction-scope";
import { runtimes } from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import assert from "node:assert/strict";
import type { ReplicaValue } from "@/server/replica/transport";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ReplicaTransport,
  ReplicaReplyLostError,
  ReplicaUnavailableError,
} from "@/server/replica/transport";
import { ReplicaLeases, REPLICA_LEASE_MS } from "@/server/replica/leases";
import { createRedisIo } from "@/server/replica/redis";
import { replicaTestNetwork, socketOwnerTestReplicas } from "../helpers/replica";

afterEach(() => {
  vi.useRealTimers();
});

describe("replica transport", () => {
  it("delivers to remote replicas, preserves dates and avoids origin echoes", async () => {
    const network = replicaTestNetwork();
    const a = new ReplicaTransport(network.endpoint().io);
    const b = new ReplicaTransport(network.endpoint().io);
    const local = vi.fn();
    const remote = vi.fn((value: ReplicaValue) => Promise.resolve(value));
    a.handle("event", local);
    b.handle("event", remote);
    await a.start();
    await b.start();
    try {
      const value = { issuedAt: new Date(), userId: "private-user" };
      await a.broadcast("event", value);
      expect(local).not.toHaveBeenCalled();
      expect(remote).toHaveBeenCalledExactlyOnceWith(value, a.id, expect.any(Number));
      expect(await a.request(b.id, "event", value, Date.now() + 1000)).toEqual(value);
    } finally {
      await a.close();
      await b.close();
    }
  });
  it("treats a failed PUBLISH response as ambiguous after remote receipt", async () => {
    const network = replicaTestNetwork();
    const endpoint = network.endpoint();
    const publish = endpoint.io.publish.bind(endpoint.io);
    endpoint.io.publish = async (...args) => {
      await publish(...args);
      throw new Error("PUBLISH response lost");
    };
    const a = new ReplicaTransport(endpoint.io);
    const b = new ReplicaTransport(network.endpoint().io);
    const received = vi.fn(
      () =>
        new Promise<ReplicaValue>(() => {
          /* Simulate an operation awaiting its ACK. */
        }),
    );
    b.handle("mutate", received);
    await a.start();
    await b.start();
    try {
      await expect(a.request(b.id, "mutate", null, Date.now() + 1000)).rejects.toBeInstanceOf(
        ReplicaReplyLostError,
      );
      expect(received).toHaveBeenCalledTimes(1);
    } finally {
      await a.close();
      await b.close();
    }
  });
  it("drains admitted inbound replies and outbound requests before close", async () => {
    const network = replicaTestNetwork();
    const a = new ReplicaTransport(network.endpoint().io),
      b = new ReplicaTransport(network.endpoint().io);
    await a.start();
    await b.start();
    try {
      let entered!: () => void, release!: () => void;
      const arrived = new Promise<void>((resolve) => (entered = resolve));
      const gate = new Promise<void>((resolve) => (release = resolve));
      const unregister = b.handle("command", async () => {
        entered();
        await gate;
        return "accepted";
      });
      const result = a.request(b.id, "command", null, Date.now() + 5000);
      await arrived;
      // Unregistering after admission does not cancel the admitted request.
      unregister();
      const settled: string[] = [];
      const inbound = b.settleInbound().then(() => settled.push("b inbound"));
      const outbound = a.drain().then(() => settled.push("a drain"));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(settled).toEqual([]);
      release();
      expect(await result).toBe("accepted");
      await Promise.all([inbound, outbound]);
      expect(settled.sort()).toEqual(["a drain", "b inbound"]);
      await b.drain();
    } finally {
      await a.close();
      await b.close();
    }
  });

  it("runs local requests without Redis", async () => {
    const a = new ReplicaTransport(null);
    a.handle("echo", (value: ReplicaValue) => Promise.resolve(value));
    await a.start();
    try {
      expect(await a.request(a.id, "echo", 3, Date.now() + 1000)).toBe(3);
      await a.broadcast("echo", 3);
      await expect(
        a.request(crypto.randomUUID(), "echo", 3, Date.now() + 1000),
      ).rejects.toBeInstanceOf(ReplicaUnavailableError);
    } finally {
      await a.close();
    }
  });
  it("deduplicates request delivery and refuses mismatched identity", async () => {
    const network = replicaTestNetwork();
    const a = new ReplicaTransport(network.endpoint().io);
    const b = new ReplicaTransport(network.endpoint().io);
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const run = vi.fn(async () => {
      await gate;
      return "done";
    });
    b.handle("run", run);
    await a.start();
    await b.start();
    try {
      const result = a.request(b.id, "run", {}, Date.now() + 1000);
      await vi.waitFor(() => {
        expect(run).toHaveBeenCalledTimes(1);
      });
      const request = network.sent[0];
      assert(request);
      network.replay(request);
      network.replay(request.replace('"topic":"run"', '"topic":"unknown"'));
      finish();
      expect(await result).toBe("done");
      expect(run).toHaveBeenCalledTimes(1);
    } finally {
      finish();
      await a.close();
      await b.close();
    }
  });
  it("classifies lost responses as ambiguous and expires late requests", async () => {
    vi.useFakeTimers();
    const network = replicaTestNetwork();
    const endpoint = network.endpoint();
    const a = new ReplicaTransport(endpoint.io);
    const b = new ReplicaTransport(network.endpoint().io);
    const run = vi.fn(() => Promise.resolve("done"));
    b.handle("run", run);
    await a.start();
    await b.start();
    try {
      const result = a.request(b.id, "run", {}, Date.now() + 1000);
      const assertion = expect(result).rejects.toBeInstanceOf(ReplicaReplyLostError);
      await endpoint.disconnect();
      await assertion;
      await vi.advanceTimersByTimeAsync(1001);
      assert(network.sent[0]);
      network.replay(network.sent[0]);
      expect(run).toHaveBeenCalledTimes(1);
      endpoint.reconnect();
      expect(a.isReady).toBe(true);
    } finally {
      await a.close();
      await b.close();
    }
  });
});

describe("late replica publications", () => {
  /** What replica A publishes, as replica B receives it after `skewMs` of clock disagreement. */
  function skewedEvent(origin: string, topic: string, deadline: number, kind = "event") {
    return JSON.stringify({
      v: 1,
      origin,
      id: randomUUID(),
      kind,
      topic,
      deadline,
      body: superjson.stringify({}),
    });
  }

  it("reports a late or too-far-ahead event for a registered topic without touching readiness", async () => {
    vi.useFakeTimers();
    const network = replicaTestNetwork();
    const a = new ReplicaTransport(network.endpoint().io);
    const b = new ReplicaTransport(network.endpoint().io);
    const handler = vi.fn(() => Promise.resolve(undefined));
    b.handle("browser", handler);
    const dropped = vi.fn();
    const state = vi.fn();
    b.onDroppedEvent(dropped);
    await a.start();
    await b.start();
    b.onState(state);
    try {
      // B's clock runs ahead of A's: A's deadline has already passed for B.
      network.replay(skewedEvent(a.id, "browser", Date.now() - 1));
      // B's clock runs behind: the deadline lies beyond B's request window.
      network.replay(skewedEvent(a.id, "browser", Date.now() + 11 * 60_000));
      // Neither unregistered topics nor requests are publications B could lose.
      network.replay(skewedEvent(a.id, "other", Date.now() - 1));
      network.replay(skewedEvent(a.id, "browser", Date.now() - 1, "request"));
      await vi.advanceTimersByTimeAsync(0);
      expect(dropped.mock.calls).toEqual([["browser"], ["browser"]]);
      expect(handler).not.toHaveBeenCalled();
      // The bus is healthy: a request in its window still reaches B and resolves.
      b.handle("echo", (value) => Promise.resolve(value));
      await expect(a.request(b.id, "echo", { ok: true }, Date.now() + 1000)).resolves.toEqual({
        ok: true,
      });
      expect(state).not.toHaveBeenCalled();
      expect(b.isReady).toBe(true);
    } finally {
      await a.close();
      await b.close();
    }
  });

  it("reconnects browser sockets when a cross-replica browser publication arrives late", async () => {
    vi.useFakeTimers();
    const { db, pglite } = await createTestDatabase();
    const network = replicaTestNetwork();
    const a = new ReplicaTransport(network.endpoint().io);
    const b = new ReplicaTransport(network.endpoint().io);
    const delivery = {
      deliver: vi.fn(() => Promise.resolve()),
      pty: vi.fn(),
      reconnect: vi.fn(),
      localPtyViewers: () => [],
    };
    const publications = new BrowserPublications(db, b, delivery);
    await a.start();
    await b.start();
    await publications.start();
    try {
      network.replay(skewedEvent(a.id, "browser", Date.now() - 1));
      await vi.advanceTimersByTimeAsync(0);
      expect(delivery.reconnect).toHaveBeenCalledOnce();
      expect(delivery.deliver).not.toHaveBeenCalled();
      // A late recovery notice is the same loss; reconnects stay throttled.
      network.replay(skewedEvent(a.id, "browser-recovery", Date.now() - 1));
      await vi.advanceTimersByTimeAsync(1999);
      expect(delivery.reconnect).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      expect(delivery.reconnect).toHaveBeenCalledTimes(2);
      // Late PTY bytes keep their loss/close semantics.
      network.replay(skewedEvent(a.id, "pty", Date.now() - 1));
      await vi.advanceTimersByTimeAsync(2000);
      expect(delivery.reconnect).toHaveBeenCalledTimes(2);
    } finally {
      await publications.close();
      await a.close();
      await b.close();
      await destroyTestDatabase(pglite);
    }
  });
});

describe("replica leases", () => {
  it("a late expired refresh cannot overwrite a newer cache generation", async () => {
    vi.useFakeTimers();
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const network = replicaTestNetwork();
    const endpoint = network.endpoint();
    const transport = new ReplicaTransport(endpoint.io);
    const gate = barrier();
    const encode = (value: string, sequence: number) => ({
      value: superjson.stringify({ owner: crypto.randomUUID(), token: value, sequence, value }),
      ttlMs: REPLICA_LEASE_MS,
    });
    const old = encode("old", 1);
    const newer = encode("new", 2);
    const read = vi
      .spyOn(endpoint.io, "readLease")
      .mockResolvedValueOnce(old)
      .mockImplementationOnce(async () => {
        await gate.wait;
        return old;
      })
      .mockResolvedValue(newer);
    vi.spyOn(endpoint.io, "keys").mockResolvedValue(["runtime:r"]);
    const leases = new ReplicaLeases(transport, "runtime", (value) => value);
    await transport.start();
    await leases.start();
    try {
      expect(leases.get("r")?.value).toBe("old");
      await vi.advanceTimersByTimeAsync(REPLICA_HEARTBEAT_MS);
      expect(read).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(REPLICA_REFRESH_WATCHDOG_MS);
      await vi.advanceTimersByTimeAsync(REPLICA_HEARTBEAT_MS);
      expect(leases.get("r")?.value).toBe("new");
      gate.release();
      await vi.advanceTimersByTimeAsync(0);
      expect(leases.get("r")?.value).toBe("new");
    } finally {
      gate.release();
      await leases.close();
      await transport.close();
      logged.mockRestore();
      vi.restoreAllMocks();
    }
  });

  it("keeps replacement ownership through a delayed close and expires dead owners", async () => {
    vi.useFakeTimers();
    const network = replicaTestNetwork();
    const a = new ReplicaTransport(network.endpoint().io);
    const b = new ReplicaTransport(network.endpoint().io);
    const parse = (value: ReplicaValue) => {
      if (typeof value !== "string") throw new Error("Invalid lease");
      return value;
    };
    const leasesA = new ReplicaLeases(a, "runtime", parse);
    const leasesB = new ReplicaLeases(b, "runtime", parse);
    await a.start();
    await b.start();
    await leasesA.start();
    await leasesB.start();
    try {
      expect(await leasesA.set("r", "s1", 1, "old")).toBe(true);
      expect(await leasesB.set("r", "s2", 2, "new")).toBe(true);
      await leasesA.remove("r", "s1");
      expect(leasesB.get("r")?.value).toBe("new");
      expect(await leasesA.set("r", "s1", 1, "old")).toBe(false);
      await b.close();
      await vi.advanceTimersByTimeAsync(REPLICA_LEASE_MS + 5000);
      expect(leasesA.get("r")).toBeUndefined();
    } finally {
      await leasesA.close();
      await leasesB.close();
      await a.close();
      await b.close();
    }
  });
});

it.skipIf(!process.env.UNC_TEST_REDIS_URL)(
  "uses real Redis clients for RPC, codec and exact lease CAS",
  async () => {
    const url = process.env.UNC_TEST_REDIS_URL;
    assert(url);
    const prefix = `test-${crypto.randomUUID()}`;
    const a = new ReplicaTransport(createRedisIo(url, prefix));
    const b = new ReplicaTransport(createRedisIo(url, prefix));
    b.handle("echo", (value: ReplicaValue) => Promise.resolve(value));
    await a.start();
    await b.start();
    try {
      const value = { now: new Date(), bytes: "payload" };
      expect(await a.request(b.id, "echo", value, Date.now() + 2000)).toEqual(value);
      assert(a.io);
      assert(b.io);
      expect(await a.io.compare("lease", null, "one", 1000)).toBe(true);
      expect(await b.io.compare("lease", null, "two", 1000)).toBe(false);
      expect(await b.io.readLease("lease")).toMatchObject({ value: "one" });
      expect(await b.io.compare("lease", "one", null, 1000)).toBe(true);
      const { createCompletionStore } = await import("@/server/replica/completions");
      const storeA = createCompletionStore(a),
        storeB = createCompletionStore(b);
      const owner = {
        taskId: "task",
        agentId: 1,
        runtimeId: "runtime",
        executionGeneration: 0,
        spawnIncarnationId: "incarnation",
      };
      const request = await storeA.reserve("dev-server", "real", owner);
      await storeB.finish(request, { state: "succeeded", value: "http://localhost:4000" });
      expect((await storeA.read("dev-server", "real"))?.outcome).toEqual({
        state: "succeeded",
        value: "http://localhost:4000",
      });
      const metadata = {
        commandId: "retry",
        path: "/scratch/ui.json",
        baseRef: null,
        rationale: "test",
      };
      const first = await storeA.reserve("wireframe", "ignored", owner, metadata);
      await storeA.releaseUndispatched("wireframe", first.id);
      const retry = await storeB.reserve("wireframe", "ignored", owner, metadata);
      expect(retry.created).toBe(true);
      expect(retry.id).not.toBe(first.id);
      await storeA.releaseUndispatched("wireframe", first.id);
      expect((await storeB.read("wireframe", retry.id))?.outcome.state).toBe("pending");
      const compare = a.io.compare.bind(a.io);
      vi.spyOn(a.io, "compare").mockImplementationOnce(async (...args) => {
        await storeB.finish(retry, { state: "succeeded", value: "unc://project/wireframe/1-1" });
        return compare(...args);
      });
      await storeA.releaseUndispatched("wireframe", retry.id);
      expect((await storeB.read("wireframe", retry.id))?.outcome.state).toBe("succeeded");
      const expiry = (await a.io.time()) + 10_000;
      expect(await a.io.registerCompletion("cap-a", "cap", "a", expiry, 1)).toBe("registered");
      expect(await b.io.registerCompletion("cap-a", "other", "b", expiry, 1)).toBe("existing");
      expect(await a.io.registerCompletion("cap-b", "cap", "b", expiry, 1)).toBe("full");
      expect(await a.io.compare("cap-a", "a", null, 1)).toBe(true);
      expect(await a.io.registerCompletion("cap-a", "cap", "retry", expiry, 1)).toBe("registered");

      const ioA = a.io,
        ioB = b.io;
      const bucket = `${prefix}:replica:v1:kv:auth-rate:ip|/sign-in/email`;
      const index = `${prefix}:replica:v1:kv:auth-rate-index`;
      const burst = await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          (i % 2 ? ioA : ioB).consumeRateLimit("ip|/sign-in/email", 60_000, 5, 2),
        ),
      );
      expect(burst.filter((decision) => decision !== "full" && decision.allowed)).toHaveLength(5);
      for (const refused of burst)
        if (refused !== "full" && !refused.allowed) expect(refused.retryAfterMs).toBeGreaterThan(0);
      const raw = createClient({ url, socket: { connectTimeout: 5000 } });
      await raw.connect();
      try {
        const ttl = await raw.pTTL(bucket);
        expect(ttl).toBeGreaterThan(0);
        expect(ttl).toBeLessThanOrEqual(60_000);
        expect(await raw.pTTL(index)).toBeGreaterThan(0);
        expect(await raw.zCard(index)).toBe(1);
        expect(await ioA.consumeRateLimit("other", 60_000, 5, 2)).toMatchObject({ allowed: true });
        expect(await ioB.consumeRateLimit("third", 60_000, 5, 2)).toBe("full");
        expect(await raw.exists(`${prefix}:replica:v1:kv:auth-rate:third`)).toBe(0);
        expect(await ioB.consumeRateLimit("ip|/sign-in/email", 60_000, 5, 2)).toMatchObject({
          allowed: false,
        });
        await raw.hSet(bucket, "last", "0");
        expect(await ioB.consumeRateLimit("ip|/sign-in/email", 60_000, 5, 2)).toEqual({
          allowed: true,
          retryAfterMs: 0,
        });
      } finally {
        raw.destroy();
      }
    } finally {
      await a.close();
      await b.close();
    }
  },
);

describe("runtime replica relay", () => {
  it.each([true, false])(
    "coalesces only same-owner fetches and preserves each relay ACK: accepted=%s",
    async (accepted) => {
      const { db, pglite } = await createTestDatabase();
      const { port, close } = await startRuntimeWsTestServer();
      let ws: WebSocket | undefined;
      let replicas: Awaited<ReturnType<typeof socketOwnerTestReplicas>> | undefined;
      try {
        const accountId = crypto.randomUUID();
        await seedAccount(db, { id: accountId, slug: accountId });
        const { runtimeId, apiKey } = await createTestRuntime(db, {
          accountId: accountId,
        });
        const socket = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/runtime`);
        ws = socket;
        await new Promise<void>((resolve, reject) => {
          socket.once("open", resolve);
          socket.once("error", reject);
        });
        const requiredCapabilities: string[] = [];
        socket.send(
          JSON.stringify(
            signalEnvelope({
              type: "Handshake",
              store: { encrypted: false, tokenKid: null },
              connectionId: crypto.randomUUID(),
              runtimeId,
              apiKey,
              version: "test",
              availableAdapters: [],
              capabilities: requiredCapabilities,
            }),
          ),
        );
        await socket.waitForAdmission();
        const pending: string[] = [];
        socket.on("message", (raw) => {
          const text = Buffer.isBuffer(raw)
            ? raw.toString("utf8")
            : Array.isArray(raw)
              ? Buffer.concat(raw).toString("utf8")
              : Buffer.from(raw).toString("utf8");
          const parsed = controlPlaneToRuntimeMessageSchema.safeParse(JSON.parse(text));
          if (parsed.success && parsed.data.command.type === "FetchRepo")
            pending.push(parsed.data.commandId);
        });
        replicas = await socketOwnerTestReplicas(db, runtimeId);
        const pair = replicas;
        await vi.waitFor(() => {
          expect(pair.caller.remote(runtimeId)).toBeDefined();
        });
        const command = {
          type: "FetchRepo" as const,
          agentId: "42",
          repoUrl: "https://example.com/repo",
          verifiedOwner: {
            provider: "github" as const,
            forgeOrigin: "https://example.com",
            repositoryId: "42",
          },
          gitToken: null,
          authScheme: null,
          branch: "main",
          deadlineMs: Date.now() + 15_000,
        };
        const firstId = newWireCommandId(),
          joinedId = newWireCommandId();
        const first = sendCommandWithAckLocal(
          runtimeId,
          { v: RUNTIME_PROTOCOL_VERSION, kind: "command", commandId: firstId, command },
          60_000,
          requiredCapabilities,
        );
        void first.catch(() => undefined);
        await vi.waitFor(() => {
          expect(pending).toEqual([firstId]);
        });
        const joined = pair.caller.send({
          runtimeId,
          timeoutMs: 60_000,
          requiredCapabilities,
          message: { v: RUNTIME_PROTOCOL_VERSION, kind: "command", commandId: joinedId, command },
        });
        void joined.catch(() => undefined);
        await vi.waitFor(() => {
          expect(pair.admitted.map((request) => request.message.commandId)).toEqual([joinedId]);
        });
        expect(pending).toEqual([firstId]);

        const replacementId = newWireCommandId();
        const replacement = pair.caller.send({
          runtimeId,
          timeoutMs: 60_000,
          requiredCapabilities,
          message: {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "command",
            commandId: replacementId,
            command: {
              ...command,
              verifiedOwner: { ...command.verifiedOwner, repositoryId: "43" },
            },
          },
        });
        void replacement.catch(() => undefined);
        await vi.waitFor(() => {
          expect(pending).toEqual([firstId, replacementId]);
        });
        const replacementAck: CommandAckMessage = {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: replacementId,
          accepted: false,
          error: "Repository ownership conflict",
          errorClass: "permanent",
        };
        socket.send(JSON.stringify(replacementAck));
        expect(await replacement).toEqual(replacementAck);

        const physicalAck: CommandAckMessage = {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: firstId,
          accepted,
          result: { base: "old-base" },
          ...(accepted ? {} : { error: "fetch refused", errorClass: "transient" as const }),
        };
        socket.send(JSON.stringify(physicalAck));
        const [physicalResult, joinedResult] = await Promise.all([first, joined]);
        expect(physicalResult).toEqual(physicalAck);
        expect(joinedResult).toEqual({ ...physicalAck, commandId: joinedId });
        // No completed-operation retention: the next relay request is a new physical fetch.
        const nextId = newWireCommandId();
        const next = pair.caller.send({
          runtimeId,
          timeoutMs: 60_000,
          requiredCapabilities,
          message: { v: RUNTIME_PROTOCOL_VERSION, kind: "command", commandId: nextId, command },
        });
        void next.catch(() => undefined);
        await vi.waitFor(() => {
          expect(pending).toEqual([firstId, replacementId, nextId]);
        });
        socket.send(
          JSON.stringify({
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: nextId,
            accepted: true,
          }),
        );
        expect((await next).commandId).toBe(nextId);
      } finally {
        await replicas?.close();
        ws?.close();
        await close();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("gives both remote runtimes a single final removal deadline without waiting for a lost ACK", async () => {
    const { db, pglite } = await createTestDatabase();
    const network = replicaTestNetwork();
    const a = new ReplicaTransport(network.endpoint().io);
    const b = new ReplicaTransport(network.endpoint().io);
    const presences: {
      runtimeId: string;
      connectionId: string;
      activeConnectionSeq: number;
      ready: boolean;
      capabilities: string[];
    }[] = [];
    const caller = new RuntimeReplicaRouter(db, a, {
      sessions: () => [],
      validate: () => Promise.resolve(false),
      send: () => Promise.reject(new Error("caller has no socket")),
    });
    const slowSent = barrier();
    const slowAck = barrier();
    const sent: { runtimeId: string; agentId: number; deadline: number }[] = [];
    let slowRuntimeId = "";
    const owner = new RuntimeReplicaRouter(db, b, {
      sessions: () => presences,
      validate: () => Promise.resolve(true),
      async send(request, deadline) {
        const { runtimeId, message, dispatchFence } = request;
        if (!dispatchFence || message.command.type !== "RemoveAgent")
          throw new Error("Missing removal dispatch authority");
        const { agentId } = message.command;
        await dispatchFence(() => {
          sent.push({ runtimeId, agentId, deadline });
        });
        if (runtimeId === slowRuntimeId) {
          slowSent.release();
          await slowAck.wait;
        }
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: message.commandId,
          accepted: true,
          result: { done: true },
        };
      },
    });
    try {
      const fixture = await scaffoldTask(db, { withWorker: true });
      const workerId = fixture.worker?.id;
      if (!workerId) throw new Error("Missing removal fixture worker");
      const [fast, slow] = await Promise.all(
        [fixture.coordinator.id, workerId].map(async (agentId) => {
          const { runtimeId } = await createTestRuntime(db, { accountId: fixture.accountId });
          const connectionId = crypto.randomUUID();
          const activeConnectionSeq = 1;
          presences.push({
            runtimeId,
            connectionId,
            activeConnectionSeq,
            ready: true,
            capabilities: [],
          });
          await db
            .update(runtimes)
            .set({
              status: "connected",
              activeConnectionId: connectionId,
              activeConnectionSeq,
              connectionLeaseAt: new Date(),
            })
            .where(eq(runtimes.id, runtimeId));
          await db.update(agents).set({ runtimeId }).where(eq(agents.id, agentId));
          return { runtimeId, agentId };
        }),
      );
      if (!fast || !slow) throw new Error("Missing runtime fixtures");
      slowRuntimeId = slow.runtimeId;
      await db.transaction(async (tx) => {
        await tx
          .update(accounts)
          .set({ deletionStartedAt: new Date() })
          .where(eq(accounts.id, fixture.accountId));
        await queueDeletedAgentData(tx, { accountId: fixture.accountId });
      });
      await a.start();
      await b.start();
      await caller.start();
      await owner.start();
      installRuntimeReplicaPort(caller);
      await vi.waitFor(() => {
        expect(caller.remote(fast.runtimeId)).toMatchObject({ ready: true });
        expect(caller.remote(slow.runtimeId)).toMatchObject({ ready: true });
      });
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const start = Date.now();
      let finished = false;
      const flush = sendFinalAccountRemovals(db, fixture.accountId).then(() => {
        finished = true;
      });

      await slowSent.wait;
      await vi.waitFor(async () => {
        expect(await removalPending(db, fast.runtimeId, fast.agentId)).toBeUndefined();
      });
      expect(sent).toEqual(
        expect.arrayContaining([
          { ...fast, deadline: start + 5_000 },
          { ...slow, deadline: start + 5_000 },
        ]),
      );
      await vi.advanceTimersByTimeAsync(start + 4_999 - Date.now());
      expect(finished).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await flush;
      expect(Date.now() - start).toBe(5_000);
      expect((await removalPending(db, slow.runtimeId, slow.agentId))?.attemptedAt).toBeInstanceOf(
        Date,
      );
      vi.useRealTimers();
      await vi.waitFor(async () => {
        const [wakeup] = await db
          .select()
          .from(schedulerServiceWakeups)
          .where(eq(schedulerServiceWakeups.runtimeId, slow.runtimeId));
        expect(wakeup?.leaseToken).toBeNull();
      });
    } finally {
      vi.useRealTimers();
      slowAck.release();
      installRuntimeReplicaPort(undefined);
      await caller.close();
      await owner.close();
      await a.close();
      await b.close();
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["local", "remote"] as const)(
    "sends removal and closes the %s runtime after account deletion",
    async (ownership) => {
      const { db, pglite } = await createTestDatabase();
      const { port, close } = await startRuntimeWsTestServer();
      let socket: WebSocket | undefined;
      let replicas: Awaited<ReturnType<typeof socketOwnerTestReplicas>> | undefined;
      try {
        const fixture = await scaffoldTask(db, { withWorker: false });
        await db.update(members).set({ role: "owner" }).where(eq(members.id, fixture.membershipId));
        const { runtimeId, apiKey } = await createTestRuntime(db, {
          accountId: fixture.accountId,
        });
        await db.update(agents).set({ runtimeId }).where(eq(agents.id, fixture.coordinator.id));
        const connectionId = crypto.randomUUID();
        const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/runtime`);
        socket = ws;
        await new Promise<void>((resolve, reject) => {
          ws.once("open", resolve);
          ws.once("error", reject);
        });
        ws.send(
          JSON.stringify(
            signalEnvelope({
              type: "Handshake",
              store: { encrypted: false, tokenKid: null },
              connectionId,
              runtimeId,
              apiKey,
              version: "test",
              availableAdapters: [],
              capabilities: [],
            }),
          ),
        );
        await ws.waitForAdmission();
        const authority = runtimeConnections.authorityForRuntime(runtimeId);
        if (!authority) throw new Error("Missing runtime session");
        runtimeConnections.markRuntimeReady(runtimeId, connectionId, authority.activeConnectionSeq);
        const received: number[] = [];
        ws.on("message", (raw) => {
          const text = Array.isArray(raw)
            ? Buffer.concat(raw).toString("utf8")
            : Buffer.isBuffer(raw)
              ? raw.toString("utf8")
              : Buffer.from(raw).toString("utf8");
          const message = controlPlaneToRuntimeMessageSchema.safeParse(JSON.parse(text));
          if (!message.success || message.data.command.type !== "RemoveAgent") return;
          received.push(message.data.command.agentId);
          ws.send(
            JSON.stringify({
              v: RUNTIME_PROTOCOL_VERSION,
              kind: "commandAck",
              commandId: message.data.commandId,
              accepted: true,
              result: { done: true },
            }),
          );
        });
        if (ownership === "remote") replicas = await socketOwnerTestReplicas(db, runtimeId);
        const remote = replicas;
        if (remote) {
          await vi.waitFor(() => {
            expect(remote.caller.remote(runtimeId)).toMatchObject({ connectionId, ready: true });
          });
        }
        // The socket fixture shares connection maps with the caller in this process.
        // Route the caller directly to its replica port instead of selecting that local socket.
        const relay = remote
          ? checkedSpyOn(runtimeConnections, "sendCommandWithAck").mockImplementation(
              (
                runtimeId,
                message,
                timeoutMs,
                required,
                authority,
                beforeDispatch,
                dispatchFence,
                deadline,
              ) => {
                if (timeoutMs === undefined) throw new Error("Missing removal timeout");
                return remote.caller.send({
                  runtimeId,
                  message,
                  timeoutMs,
                  authority,
                  beforeDispatch,
                  dispatchFence,
                  deadline,
                  requiredCapabilities:
                    typeof required === "string" ? [required] : (required ?? []),
                });
              },
            )
          : null;
        const closed = new Promise<void>((resolve) => {
          ws.once("close", () => {
            resolve();
          });
        });
        // In the remote case the deleting replica cannot invalidate this socket locally.
        const invalidate =
          ownership === "remote"
            ? vi
                .spyOn(runtimeDeletion, "closeDeletedRuntimeSockets")
                .mockImplementation(() => undefined)
            : null;
        try {
          await expect(
            getRepositoryRoot(db).automation.deletion.remove({
              target: { kind: "account", accountId: fixture.accountId },
              actorUserId: fixture.userId,
              forceAbandonSlackCanvases: false,
              forceAbandonSlackTokens: false,
            }),
          ).resolves.toEqual({ status: "deleted" });
          expect(received).toEqual([fixture.coordinator.id]);
          expect(await db.select().from(runtimes).where(eq(runtimes.id, runtimeId))).toEqual([]);
          if (invalidate) {
            expect(remote?.admitted).toHaveLength(1);
            const [call] = invalidate.mock.calls;
            expect(call?.[0][0]).toMatchObject({ id: runtimeId, activeConnectionId: connectionId });
            expect(typeof call?.[0][0]?.activeConnectionSeq).toBe("number");
            expect(ws.readyState).toBe(WebSocket.OPEN);
            ws.ping();
          }
          await closed;
          expect(ws.readyState).toBe(WebSocket.CLOSED);
        } finally {
          invalidate?.mockRestore();
          relay?.mockRestore();
        }
      } finally {
        await replicas?.close();
        socket?.close();
        await close();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("executes named preparation and locked dispatch on the owner and returns evidence with its ACK", async () => {
    const { db, pglite } = await createTestDatabase();
    const network = replicaTestNetwork();
    const endpoint = network.endpoint();
    const a = new ReplicaTransport(endpoint.io),
      b = new ReplicaTransport(network.endpoint().io);
    const { runtimeId } = await createTestRuntime(db, {
      accountId: "relay-owner",
    });
    const session = {
      runtimeId,
      connectionId: crypto.randomUUID(),
      activeConnectionSeq: 1,
      ready: true,
      capabilities: [],
    };
    await db
      .update(runtimes)
      .set({ activeConnectionId: session.connectionId, activeConnectionSeq: 1 })
      .where(eq(runtimes.id, runtimeId));
    const authority = sessionAuthority(runtimeId, session.connectionId, 1);
    const sent: string[] = [];
    const policy = defineDispatchPolicy(
      "relay-test",
      z.object({ name: z.string() }),
      async ({ db: writer, authority: owner }, args, dispatch) => {
        if (!dispatch) {
          await writer.update(runtimes).set({ name: args.name }).where(eq(runtimes.id, runtimeId));
          return { prepared: true };
        }
        const admitted = await owner.runFenced(writer, () => {
          expect(() => {
            assertRuntimeIoOutsideTransaction("test");
          }).toThrow();
          dispatch();
          return Promise.resolve(true);
        });
        if (!admitted) throw new SessionSupersededError();
        return undefined;
      },
    );
    const routerA = new RuntimeReplicaRouter(db, a, {
      sessions: () => [],
      validate: () => Promise.resolve(false),
      send: () => Promise.reject(new Error("caller has no socket")),
    });
    const routerB = new RuntimeReplicaRouter(db, b, {
      sessions: () => [session],
      validate: () => Promise.resolve(true),
      async send(request) {
        await request.beforeDispatch?.();
        await request.dispatchFence?.(() => {
          sent.push(request.message.commandId);
        });
        assertRuntimeIoOutsideTransaction("ACK wait");
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: request.message.commandId,
          accepted: true,
        };
      },
    });
    await a.start();
    await b.start();
    await routerA.start();
    await routerB.start();
    try {
      await vi.waitFor(() => {
        expect(routerA.remote(runtimeId)?.connectionId).toBe(session.connectionId);
      });
      const before = policy.before({ db, authority }, { name: "prepared-on-owner" });
      const evidence = vi.fn();
      before.onRemoteResult = evidence;
      const request = {
        runtimeId,
        timeoutMs: 1000,
        requiredCapabilities: [],
        authority,
        message: {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "command" as const,
          commandId: newWireCommandId(),
          command: queryClaudeUsageCommand("/workspace"),
        },
        beforeDispatch: before,
        dispatchFence: policy.fence({ db, authority }, { name: "prepared-on-owner" }),
      };
      const ack = await routerA.send(request);
      expect(ack.commandId).toBe(request.message.commandId);
      expect(sent).toEqual([request.message.commandId]);
      expect(evidence).toHaveBeenCalledExactlyOnceWith({ prepared: true });
      const [updated] = await db
        .select({ name: runtimes.name })
        .from(runtimes)
        .where(eq(runtimes.id, runtimeId));
      expect(updated?.name).toBe("prepared-on-owner");
      await expect(
        routerA.send({ ...request, beforeDispatch: () => Promise.resolve() }),
      ).rejects.toBeInstanceOf(CommandNotDispatchedError);
      expect(sent).toHaveLength(1);
      // The receiving replica names what its socket lacks, so a spawn can drop that feature.
      const refused = routerA.send({ ...request, requiredCapabilities: ["missing-capability"] });
      await expect(refused).rejects.toBeInstanceOf(CommandNotDispatchedError);
      await expect(refused).rejects.toMatchObject({
        missingCapabilities: ["missing-capability"],
      });
      await expect(
        routerA.send({
          ...request,
          dispatchFence: Object.assign(() => Promise.resolve(), {
            policy: { kind: "unregistered-policy", args: null },
          }),
        }),
      ).rejects.toBeInstanceOf(CommandNotDispatchedError);
      expect(sent).toHaveLength(1);
      await db
        .update(runtimes)
        .set({ activeConnectionId: crypto.randomUUID(), activeConnectionSeq: 2 })
        .where(eq(runtimes.id, runtimeId));
      await expect(
        routerA.send({ ...request, beforeDispatch: undefined, dispatchFence: undefined }),
      ).rejects.toBeInstanceOf(SessionSupersededError);
      expect(sent).toHaveLength(1);
      await endpoint.disconnect();
      await expect(routerA.send(request)).rejects.toBeInstanceOf(CommandNotDispatchedError);
    } finally {
      await routerA.close();
      await routerB.close();
      await a.close();
      await b.close();
      await destroyTestDatabase(pglite);
    }
  });
});

describe("remote upload attachment validity", () => {
  it("reattaches after remote reconnect and execution replacement", async () => {
    const { db, pglite } = await createTestDatabase();
    const { runtimeId } = await createTestRuntime(db, { accountId: "acct-1" });
    const fixture = await scaffoldTask(db, {
      withRuntime: { coordinatorRuntimeId: runtimeId },
      withWorker: false,
    });
    let incarnation = crypto.randomUUID();
    await db
      .update(agents)
      .set({ turnIncarnationId: incarnation })
      .where(eq(agents.id, fixture.coordinator.id));
    const uploadId = crypto.randomUUID();
    await db.insert(uploads).values({
      id: uploadId,
      projectId: fixture.projectId,
      taskId: fixture.taskId,
      uploadedBy: fixture.userId,
      filename: "report.txt",
      blobId: await storeTestBlob(db),
      sizeBytes: 4,
      mimeType: "text/plain",
    });
    const network = replicaTestNetwork();
    const a = new ReplicaTransport(network.endpoint().io);
    const b = new ReplicaTransport(network.endpoint().io);
    let online = true;
    let session = {
      runtimeId,
      connectionId: crypto.randomUUID(),
      activeConnectionSeq: 1,
      capabilities: [],
      ready: true,
    };
    const workspace = new Map<string, string>();
    const commands: string[] = [];
    const routerA = new RuntimeReplicaRouter(db, a, {
      sessions: () => [],
      validate: () => Promise.resolve(false),
      send: () => Promise.reject(new Error("Caller has no runtime socket")),
    });
    const routerB = new RuntimeReplicaRouter(db, b, {
      sessions: () => (online ? [session] : []),
      validate: () => Promise.resolve(true),
      async send(request) {
        assert.equal(request.authority?.connectionId, session.connectionId);
        const command = request.message.command;
        assert.equal(command.type, "AttachUploads");
        assert.equal(command.expectedSpawnIncarnationId, incarnation);
        await request.beforeDispatch?.();
        await request.dispatchFence?.(() => {
          commands.push(request.message.commandId);
        });
        const files = command.files.map((file) => {
          const path = `/workspace/${incarnation}/${file.uploadId}/${file.filename}`;
          workspace.set(file.uploadId, path);
          return { uploadId: file.uploadId, path };
        });
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: request.message.commandId,
          accepted: true,
          result: { files },
        };
      },
    });
    const publishSession = async () => {
      await db
        .update(runtimes)
        .set({
          activeConnectionId: session.connectionId,
          activeConnectionSeq: session.activeConnectionSeq,
        })
        .where(eq(runtimes.id, runtimeId));
      routerB.changed();
      await vi.waitFor(() => {
        expect(routerA.remote(runtimeId)?.connectionId).toBe(session.connectionId);
      });
    };
    const attach = async () => {
      const authority = sessionAuthority(
        runtimeId,
        session.connectionId,
        session.activeConnectionSeq,
      );
      const paths = await extractAndAttachUploads(db, {
        taskId: fixture.taskId,
        targetAgentId: fixture.coordinator.id,
        uploadIds: [uploadId, uploadId],
        authority,
        dispatchFence: sessionDispatchPolicy.fence({ db, authority }, null),
      });
      expect(paths.get(uploadId)).toBe(workspace.get(uploadId));
      expect(paths.get(uploadId)).toContain(incarnation);
    };
    await a.start();
    await b.start();
    await routerA.start();
    await routerB.start();
    installRuntimeReplicaPort(routerA);
    try {
      await publishSession();
      await attach();
      expect(commands).toHaveLength(1);
      online = false;
      routerB.changed();
      await vi.waitFor(() => {
        expect(routerA.remote(runtimeId)).toBeUndefined();
      });
      workspace.clear();
      session = { ...session, connectionId: crypto.randomUUID(), activeConnectionSeq: 2 };
      online = true;
      await publishSession();
      await attach();
      expect(commands).toHaveLength(2);
      workspace.clear();
      incarnation = crypto.randomUUID();
      await db
        .update(agents)
        .set({
          turnIncarnationId: incarnation,
          executionGeneration: sql`${agents.executionGeneration} + 1`,
        })
        .where(eq(agents.id, fixture.coordinator.id));
      await attach();
      expect(commands).toHaveLength(3);
      await db
        .update(runtimes)
        .set({ accountId: fixture.accountId })
        .where(eq(runtimes.id, runtimeId));
      const authority = sessionAuthority(
        runtimeId,
        session.connectionId,
        session.activeConnectionSeq,
      );
      const witness = {
        userId: fixture.userId,
        membershipId: fixture.membershipId,
        accountId: fixture.accountId,
        projectId: fixture.projectId,
        taskId: fixture.taskId,
        agentId: fixture.coordinator.id,
        runtimeId,
        executionGeneration: 1,
        turnIncarnationId: incarnation,
      };
      const browserAttach = () =>
        extractAndAttachUploads(db, {
          taskId: fixture.taskId,
          targetAgentId: fixture.coordinator.id,
          uploadIds: [uploadId],
          authority,
          beforeDispatch: browserRuntimePolicy.before({ db, authority }, witness),
          dispatchFence: browserRuntimePolicy.fence({ db, authority }, witness),
        });
      await browserAttach();
      expect(commands).toHaveLength(4);
      await db
        .update(agents)
        .set({ executionGeneration: 2 })
        .where(eq(agents.id, fixture.coordinator.id));
      await expect(browserAttach()).rejects.toMatchObject({
        name: "BrowserRuntimeAuthorizationError",
      });
      await db
        .update(agents)
        .set({ executionGeneration: 1 })
        .where(eq(agents.id, fixture.coordinator.id));
      await db.delete(members).where(eq(members.id, fixture.membershipId));
      await expect(browserAttach()).rejects.toMatchObject({
        name: "BrowserRuntimeAuthorizationError",
      });
      expect(commands).toHaveLength(4);
    } finally {
      installRuntimeReplicaPort(undefined);
      await routerA.close();
      await routerB.close();
      await a.close();
      await b.close();
      await destroyTestDatabase(pglite);
    }
  });
});

describe("transient runtime completions", () => {
  const owner = {
    taskId: "task",
    projectId: "project",
    agentId: 1,
    runtimeId: "runtime",
    executionGeneration: 0,
    spawnIncarnationId: "incarnation",
  };
  const metadata = {
    commandId: "present",
    path: "/scratch/ui.json",
    baseRef: null,
    rationale: "test",
  };
  it.each(["local", "redis"])(
    "releases only the exact pending undispatched attempt in %s mode",
    async (mode) => {
      const { createCompletionStore } = await import("@/server/replica/completions");
      const network = replicaTestNetwork();
      const transport = new ReplicaTransport(mode === "local" ? null : network.endpoint().io);
      await transport.start();
      const store = createCompletionStore(transport);
      try {
        const first = await store.reserve("wireframe", "ignored", owner, metadata);
        await Promise.all([
          store.releaseUndispatched("wireframe", first.id),
          store.releaseUndispatched("wireframe", first.id),
        ]);
        expect(await store.read("wireframe", first.id)).toBeNull();
        const retry = await store.reserve("wireframe", "ignored", owner, metadata);
        expect(retry.created).toBe(true);
        expect(retry.id).not.toBe(first.id);
        await store.releaseUndispatched("wireframe", first.id);
        expect((await store.read("wireframe", retry.id))?.outcome.state).toBe("pending");
        await store.finish(retry, { state: "succeeded", value: "unc://project/wireframe/1-1" });
        await store.releaseUndispatched("wireframe", retry.id);
        expect((await store.read("wireframe", retry.id))?.outcome.state).toBe("succeeded");
      } finally {
        await transport.close();
      }
    },
  );
  it("joins retries, retains outcomes without hints and fences expired attempts", async () => {
    const { completionTestReplicas } = await import("../helpers/replica");
    const { COMPLETION_RETENTION_MS } = await import("@/server/replica/completions");
    const replicas = await completionTestReplicas();
    const now = vi.spyOn(Date, "now");
    const initial = Date.now();
    try {
      const first = await replicas.a.reserve("wireframe", "ignored", owner, metadata);
      const joined = await replicas.b.reserve("wireframe", "ignored", owner, metadata);
      expect(first.created).toBe(true);
      expect(joined.created).toBe(false);
      expect(joined.id).toBe(first.id);
      await expect(
        replicas.b.reserve("wireframe", "ignored", owner, { ...metadata, path: "/different" }),
      ).rejects.toThrow("different input");
      await replicas.b.finish(first, { state: "succeeded", value: "unc://project/wireframe/1-1" });
      expect((await replicas.a.read("wireframe", first.id))?.outcome).toEqual({
        state: "succeeded",
        value: "unc://project/wireframe/1-1",
      });
      now.mockReturnValue(initial + COMPLETION_RETENTION_MS + 100);
      expect(await replicas.a.read("wireframe", first.id)).toBeNull();
      const next = await replicas.b.reserve("wireframe", "ignored", owner, metadata);
      expect(next.id).not.toBe(first.id);
      await replicas.a.finish(first, { state: "failed", errorType: "late", error: "late" });
      expect((await replicas.b.read("wireframe", next.id))?.outcome.state).toBe("pending");
    } finally {
      now.mockRestore();
      await replicas.close();
    }
  });
  it.each(["local", "redis"])(
    "bounds %s records and never extends expiry on completion",
    async (mode) => {
      const { createCompletionStore, COMPLETION_CAPACITY, COMPLETION_RETENTION_MS } =
        await import("@/server/replica/completions");
      const network = replicaTestNetwork();
      const transport = new ReplicaTransport(mode === "local" ? null : network.endpoint().io);
      await transport.start();
      const store = createCompletionStore(transport);
      const now = vi.spyOn(Date, "now");
      const initial = Date.now();
      now.mockReturnValue(initial);
      try {
        for (let i = 0; i < COMPLETION_CAPACITY; i++)
          await store.reserve("dev-server", String(i), owner);
        await expect(store.reserve("dev-server", "overflow", owner)).rejects.toThrow("capacity");
        now.mockReturnValue(initial + COMPLETION_RETENTION_MS - 1);
        const record = await store.read("dev-server", "0");
        assert(record);
        await store.finish(record, {
          state: "failed",
          errorType: "test",
          error: "x".repeat(65535),
        });
        expect((await store.read("dev-server", "0"))?.outcome).toMatchObject({
          state: "failed",
          errorType: "payload",
        });
        now.mockReturnValue(initial + COMPLETION_RETENTION_MS);
        expect(await store.read("dev-server", "0")).toBeNull();
        await expect(store.reserve("dev-server", "next", owner)).resolves.toMatchObject({
          created: true,
        });
      } finally {
        now.mockRestore();
        await transport.close();
      }
    },
  );
  it("refuses private fallback during a Redis interruption", async () => {
    const { completionTestReplicas } = await import("../helpers/replica");
    const replicas = await completionTestReplicas();
    try {
      const record = await replicas.a.reserve("dev-server", "offline", owner);
      await replicas.endpointB.disconnect();
      await expect(
        replicas.b.finish(record, { state: "succeeded", value: "url" }),
      ).rejects.toBeInstanceOf(ReplicaUnavailableError);
      expect((await replicas.a.read("dev-server", record.id))?.outcome.state).toBe("pending");
      replicas.endpointB.reconnect();
      await replicas.b.finish(record, { state: "succeeded", value: "url" });
      expect((await replicas.a.read("dev-server", record.id))?.outcome).toEqual({
        state: "succeeded",
        value: "url",
      });
    } finally {
      await replicas.close();
    }
  });
});

it("restores typed relay refusals from the native global router into the calling module", async () => {
  const { sendCommandWithAck } = await import("@/server/runtime/connection");
  const { restoreRuntimeRelayError } = await import("@/server/replica/runtime");
  const { registerRuntimePolicyError } = await import("@/server/replica/runtime-policy-errors");
  class NativeRefusal extends Error {}
  class CallerRefusal extends Error {}
  registerRuntimePolicyError("SharedPolicyRefusal", NativeRefusal.prototype);
  const native = new NativeRefusal("policy changed");
  registerRuntimePolicyError("SharedPolicyRefusal", CallerRefusal.prototype);
  expect(restoreRuntimeRelayError(native)).toBeInstanceOf(CallerRefusal);
  installRuntimeReplicaPort({
    changed() {
      /* This fixture has one fixed remote owner. */
    },
    remote: () => ({
      runtimeId: "cross-module",
      connectionId: "session",
      activeConnectionSeq: 1,
      capabilities: [],
      ready: true,
    }),
    remoteIds: () => ["cross-module"],
    presenceComplete: () => true,
    send: () =>
      Promise.reject(
        Object.assign(new Error("owner changed"), { name: "CommandNotDispatchedError" }),
      ),
  });
  try {
    await expect(
      sendCommandWithAck("cross-module", {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "command",
        commandId: newWireCommandId(),
        command: queryClaudeUsageCommand("/workspace"),
      }),
    ).rejects.toBeInstanceOf(CommandNotDispatchedError);
  } finally {
    installRuntimeReplicaPort(undefined);
  }
});

it("bounds incoming event work and reports publication loss for browser resync", async () => {
  const { REPLICA_MAX_PENDING } = await import("@/server/replica/transport");
  const network = replicaTestNetwork();
  const a = new ReplicaTransport(network.endpoint().io),
    b = new ReplicaTransport(network.endpoint().io);
  const hold = Promise.withResolvers<undefined>();
  const receiving = vi.fn(() => hold.promise);
  b.handle("held-event", receiving);
  await a.start();
  await b.start();
  const states: boolean[] = [];
  b.onState((ready) => states.push(ready));
  try {
    for (let i = 0; i <= REPLICA_MAX_PENDING; i++) await a.broadcast("held-event", null);
    expect(receiving).toHaveBeenCalledTimes(REPLICA_MAX_PENDING);
    expect(states).toEqual([false, true]);
    hold.resolve(undefined);
    await vi.waitFor(async () => {
      await a.broadcast("held-event", null);
      expect(receiving.mock.calls.length).toBeGreaterThan(REPLICA_MAX_PENDING);
    });
  } finally {
    hold.resolve(undefined);
    await a.close();
    await b.close();
  }
});

it.each(["accepted", "session replaced", "reply lost"] as const)(
  "relayed spawn ACK reservation: %s",
  async (outcome) => {
    const { db, pglite } = await createTestDatabase();
    const { executeSpawnWorker } = await import("@/server/engine/lifecycle");
    const { dispatchPendingInputsForAgent } = await import("@/server/engine/delivery");
    const { pendingAgentInputs } = await import("@/server/db/schema");
    const { ulid } = await import("ulid");
    const scaffold = await scaffoldTask(db, { coordinatorState: "unknown", withWorker: false });
    const { runtimeId } = await createTestRuntime(db, {
      accountId: scaffold.accountId,
    });
    const incarnation = crypto.randomUUID();
    const presence = {
      runtimeId,
      connectionId: crypto.randomUUID(),
      activeConnectionSeq: 1,
      ready: true,
      capabilities: [],
    };
    await db
      .update(runtimes)
      .set({
        status: "connected",
        activeConnectionId: presence.connectionId,
        activeConnectionSeq: 1,
        connectionLeaseAt: new Date(),
      })
      .where(eq(runtimes.id, runtimeId));
    await db
      .update(agents)
      .set({
        runtimeId,
        executionGeneration: 1,
        turnIncarnationId: incarnation,
        pid: null,
        state: "unknown",
      })
      .where(eq(agents.id, scaffold.coordinator.id));
    const inputId = ulid();
    await db.insert(pendingAgentInputs).values({
      id: inputId,
      taskId: scaffold.taskId,
      targetAgentId: scaffold.coordinator.id,
      kind: "review_notice",
      payload: "remote queued input",
    });
    const network = replicaTestNetwork();
    const initiator = network.endpoint();
    const a = new ReplicaTransport(initiator.io),
      b = new ReplicaTransport(network.endpoint().io);
    const sent: string[] = [];
    const routerA = new RuntimeReplicaRouter(db, a, {
      sessions: () => [],
      validate: () => Promise.resolve(false),
      send: () => Promise.reject(new Error("initiator has no socket")),
    });
    const routerB = new RuntimeReplicaRouter(db, b, {
      sessions: () => [presence],
      validate: () => Promise.resolve(true),
      async send(request) {
        await request.beforeDispatch?.();
        await request.dispatchFence?.(() => {
          sent.push(request.message.command.type);
        });
        if (request.message.command.type === "SpawnAgent") {
          if (outcome === "session replaced") {
            await db
              .update(runtimes)
              .set({ activeConnectionId: crypto.randomUUID(), activeConnectionSeq: 2 })
              .where(eq(runtimes.id, runtimeId));
          } else if (outcome === "reply lost") await initiator.disconnect();
        }
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: request.message.commandId,
          accepted: true,
        };
      },
    });
    await a.start();
    await b.start();
    await routerA.start();
    await routerB.start();
    installRuntimeReplicaPort(routerA);
    try {
      await vi.waitFor(() => {
        expect(routerA.remote(runtimeId)?.connectionId).toBe(presence.connectionId);
      });
      const spawn = executeSpawnWorker({
        db,
        coordinatorRuntimeId: runtimeId,
        workerAgentId: scaffold.coordinator.id,
        executionGeneration: 1,
        spawnIncarnationId: incarnation,
        initialPrompt: "remote prompt",
        mcpSessionToken: "test-token",
        adapterType: "claude",
        model: "opus",
        autoResumeOnQuota: false,
      });
      if (outcome === "reply lost") await expect(spawn).rejects.toThrow(/reply lost/i);
      else await spawn;
      const [agent] = await db.select().from(agents).where(eq(agents.id, scaffold.coordinator.id));
      expect(agent).toMatchObject({ state: "unknown", pid: null });
      if (outcome === "accepted") {
        expect(agent?.runtimeSpawnAcceptedIncarnationId).toBe(incarnation);
        // The queued input is never relayed: it waits unclaimed for the
        // socket owner's pass.
        expect(sent).toEqual(["SpawnAgent"]);
        const [queued] = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.id, inputId));
        expect(queued?.dispatchClaimedAt).toBeNull();
        await db
          .update(runtimes)
          .set({ activeConnectionId: crypto.randomUUID(), activeConnectionSeq: 2 })
          .where(eq(runtimes.id, runtimeId));
        await db.insert(pendingAgentInputs).values({
          id: ulid(),
          taskId: scaffold.taskId,
          targetAgentId: scaffold.coordinator.id,
          kind: "review_notice",
          payload: "replacement input",
        });
        await dispatchPendingInputsForAgent(db, scaffold.coordinator.id);
        expect(sent).toEqual(["SpawnAgent"]);
      } else {
        expect(agent?.runtimeSpawnAcceptedIncarnationId).toBeNull();
        expect(sent).toEqual(["SpawnAgent"]);
      }
    } finally {
      installRuntimeReplicaPort(undefined);
      await routerA.close();
      await routerB.close();
      await a.close();
      await b.close();
      await destroyTestDatabase(pglite);
    }
  },
);

it("restores proven-unsent contention without transmitting its private driver cause", async () => {
  const { UnsentDispatchContentionError } = await import("@/server/db/unsent-dispatch-contention");
  const { restoreRuntimeRelayError } = await import("@/server/replica/runtime");
  const { classifyUnsentContention, createSendWitness } =
    await import("@/server/task-state/effects/lock-contention");
  const original = new UnsentDispatchContentionError("runtime stop fence", "55P03", {
    cause: Object.assign(new Error("private SQL statement"), { code: "55P03" }),
  });
  const restored = restoreRuntimeRelayError(original);
  expect(restored).toBeInstanceOf(UnsentDispatchContentionError);
  expect(restored).toMatchObject({ site: "runtime stop fence", contentionKind: "55P03" });
  expect(restored.cause).toBeUndefined();
  const witness = createSendWitness();
  witness.sendStarted = true;
  expect(classifyUnsentContention(restored, { witness, claimedDispatchedAt: new Date() })).toBe(
    true,
  );
});

describe("relayed session export liveness", () => {
  it("treats remote absence as unknown while the caller's presence view is incomplete", async () => {
    const { db, pglite } = await createTestDatabase();
    const network = replicaTestNetwork();
    const endpointA = network.endpoint(),
      endpointB = network.endpoint();
    let scans = 0;
    const keys = endpointA.io.keys.bind(endpointA.io);
    endpointA.io.keys = (prefix) => {
      scans++;
      return keys(prefix);
    };
    const a = new ReplicaTransport(endpointA.io),
      b = new ReplicaTransport(endpointB.io),
      redisFree = new ReplicaTransport(null);
    const refuse = () => Promise.reject(new Error("no relay in this fixture"));
    let renewal: Promise<void> = Promise.resolve();
    let validating: () => void = () => undefined;
    const routers: RuntimeReplicaRouter[] = [];
    const flushIo = () => new Promise<void>((resolve) => setImmediate(resolve));
    try {
      const { runtimeId } = await createTestRuntime(db, { accountId: crypto.randomUUID() });
      const presence = {
        runtimeId,
        connectionId: crypto.randomUUID(),
        activeConnectionSeq: 1,
        capabilities: [],
        ready: true,
      };
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: presence.connectionId,
          activeConnectionSeq: 1,
          connectionLeaseAt: new Date(),
        })
        .where(eq(runtimes.id, runtimeId));
      await a.start();
      await b.start();
      const caller = new RuntimeReplicaRouter(db, a, {
        sessions: () => [],
        validate: () => Promise.resolve(false),
        send: refuse,
      });
      // B's socket stays healthy; only its lease renewal can be held.
      const owner = new RuntimeReplicaRouter(db, b, {
        sessions: () => [presence],
        validate: async () => {
          validating();
          await renewal;
          return true;
        },
        send: refuse,
      });
      routers.push(owner, caller);
      await owner.start();
      await caller.start();
      installRuntimeReplicaPort(caller);
      expect(caller.presenceComplete()).toBe(true);
      expect(await isRuntimeStillConnected(db, runtimeId, true)).toBe(true);

      // Outage: A hides B's lease, and Redis loses every key.
      await endpointA.disconnect();
      network.flush();
      expect(isRuntimeConnected(runtimeId)).toBe(false);
      expect(caller.presenceComplete()).toBe(false);
      expect(await isRuntimeStillConnected(db, runtimeId, true)).toBe(true);
      expect(await isRuntimeStillConnected(db, runtimeId, false)).toBe(false);

      // B's re-advertisement is in progress and held.
      let releaseRenewal!: () => void;
      renewal = new Promise<void>((resolve) => (releaseRenewal = resolve));
      const entered = new Promise<void>((resolve) => (validating = resolve));
      owner.changed();
      await entered;

      // A reconnects and completes an empty rediscovery scan.
      const scansBefore = scans;
      endpointA.reconnect();
      await vi.waitFor(() => {
        expect(scans).toBeGreaterThan(scansBefore);
      });
      await flushIo();
      expect(a.isReady).toBe(true);
      expect(caller.remoteIds()).toEqual([]);
      expect(caller.presenceComplete()).toBe(false);
      expect(await isRuntimeStillConnected(db, runtimeId, true)).toBe(true);

      // The grace is bounded: one lease TTL after recovery a full empty scan is final.
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.now() + REPLICA_LEASE_MS + 1);
      await b.broadcast("lease:runtime", { key: "rescan" });
      await flushIo();
      expect(caller.presenceComplete()).toBe(true);
      expect(await isRuntimeStillConnected(db, runtimeId, true)).toBe(false);

      // B finishes re-advertising; closing discovery during shutdown keeps A's
      // transport ready but no longer proves absence.
      releaseRenewal();
      await vi.waitFor(() => {
        expect(caller.remote(runtimeId)).toBeDefined();
      });
      await caller.close();
      expect(a.isReady).toBe(true);
      expect(caller.presenceComplete()).toBe(false);
      expect(isRuntimeConnected(runtimeId)).toBe(false);
      expect(await isRuntimeStillConnected(db, runtimeId, true)).toBe(true);
      vi.useRealTimers();

      const pendingId = crypto.randomUUID();
      await registerExport(db, {
        exportId: pendingId,
        taskId: "task",
        agentId: 1,
        accountId: "account",
        requestedBy: "user",
        projectId: "project",
        filename: "export.zip",
        createdAt: Date.now(),
      });
      expect(
        await waitForExport(db, pendingId, new Promise<void>(() => undefined), () =>
          Promise.resolve(false),
        ),
      ).toBe(false);

      // A Redis-free server installs a router too; it never consults durable presence.
      const local = new RuntimeReplicaRouter(db, redisFree, {
        sessions: () => [],
        validate: () => Promise.resolve(false),
        send: refuse,
      });
      routers.push(local);
      await redisFree.start();
      await local.start();
      installRuntimeReplicaPort(local);
      expect(local.presenceComplete()).toBe(true);
      expect(await isRuntimeStillConnected(db, runtimeId, true)).toBe(false);
    } finally {
      vi.useRealTimers();
      installRuntimeReplicaPort(undefined);
      for (const router of routers) await router.close();
      await a.close();
      await b.close();
      await redisFree.close();
      await destroyTestDatabase(pglite);
    }
  });
});
