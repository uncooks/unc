import type { AppDb } from "@/server/db/client";
import type { RuntimeRelayRequest } from "@/server/replica/runtime-port";
import type { ReplicaIo } from "@/server/replica/transport";
import { decideRateLimit, type RateLimitEntry } from "@/server/auth/rate-limit-storage";

/** Shared network with independent endpoints and independently faultable links. */
export function replicaTestNetwork() {
  const receivers = new Set<(text: string) => void>();
  const values = new Map<string, { value: string; expires: number }>();
  const sent: string[] = [];
  const origins = new Map<string, Map<string, number>>();
  const rateLimits = new Map<string, RateLimitEntry & { expiresAt: number }>();
  function endpoint() {
    let receiver: ((text: string) => void) | undefined;
    let state: ((ready: boolean) => void) | undefined;
    let online = true;
    const io: ReplicaIo = {
      start(receive, onState) {
        receiver = receive;
        state = onState;
        receivers.add(receive);
        onState(true);
        return Promise.resolve();
      },
      close() {
        if (receiver) receivers.delete(receiver);
        state?.(false);
        return Promise.resolve();
      },
      publish(text) {
        if (!online) throw new Error("test network offline");
        sent.push(text);
        for (const receive of receivers) receive(text);
        return Promise.resolve();
      },
      registerCompletion(key, origin, value, expiresAt, capacity) {
        if (!online) throw new Error("test network offline");
        const now = Date.now();
        if (expiresAt <= now) return Promise.resolve("expired" as const);
        if ((values.get(key)?.expires ?? 0) > now) return Promise.resolve("existing" as const);
        const entries = origins.get(origin) ?? new Map<string, number>();
        origins.set(origin, entries);
        for (const [k, expiry] of entries) if (expiry <= now) entries.delete(k);
        if (!entries.has(key) && entries.size >= capacity) return Promise.resolve("full" as const);
        entries.set(key, expiresAt);
        values.set(key, { value, expires: expiresAt });
        return Promise.resolve("registered" as const);
      },
      time() {
        return Promise.resolve(Date.now());
      },
      read(key) {
        const entry = values.get(key);
        return Promise.resolve(entry && entry.expires > Date.now() ? entry.value : null);
      },
      readLease(key) {
        const entry = values.get(key);
        return Promise.resolve(
          entry && entry.expires > Date.now()
            ? { value: entry.value, ttlMs: entry.expires - Date.now() }
            : null,
        );
      },
      compare(key, expected, value, ttlMs, validUntil) {
        if (validUntil !== undefined && Date.now() >= validUntil) return Promise.resolve(false);
        const entry = values.get(key);
        const current = entry && entry.expires > Date.now() ? entry.value : null;
        if (current !== expected) return Promise.resolve(false);
        if (value === null) values.delete(key);
        else values.set(key, { value, expires: Date.now() + ttlMs });
        return Promise.resolve(true);
      },
      keys(prefix) {
        return Promise.resolve([...values.keys()].filter((key) => key.startsWith(prefix)));
      },
      consumeRateLimit(key, windowMs, max, capacity) {
        if (!online) return Promise.reject(new Error("test network offline"));
        const now = Date.now();
        for (const [k, entry] of rateLimits) if (now >= entry.expiresAt) rateLimits.delete(k);
        if (!rateLimits.has(key) && rateLimits.size >= capacity)
          return Promise.resolve("full" as const);
        const decision = decideRateLimit(rateLimits.get(key), windowMs, max, now);
        if (!decision.allowed) return Promise.resolve(decision);
        rateLimits.set(key, { ...decision.next, expiresAt: now + windowMs });
        return Promise.resolve({ allowed: true, retryAfterMs: 0 });
      },
    };
    return {
      io,
      disconnect() {
        online = false;
        if (receiver) receivers.delete(receiver);
        state?.(false);
        return Promise.resolve();
      },
      /** Lane/subscription loss: the transport is unready while commands still reach Redis. */
      unready() {
        state?.(false);
      },
      reconnect() {
        online = true;
        if (receiver) receivers.add(receiver);
        state?.(true);
      },
    };
  }
  return {
    endpoint,
    sent,
    replay: (text: string) => {
      for (const receive of receivers) receive(text);
    },
    /** Redis restart without persistence: every key, including leases, is gone. */
    flush: () => {
      values.clear();
      origins.clear();
      rateLimits.clear();
    },
  };
}

/** Two real routers sharing a socket owner; only the Redis transport is in-memory. */
export async function socketOwnerTestReplicas(
  db: AppDb,
  runtimeId: string,
  beforeWrite?: () => void,
) {
  const { RuntimeReplicaRouter } = await import("@/server/replica/runtime");
  const { ReplicaTransport } = await import("@/server/replica/transport");
  const { localRuntimePresence, sendCommandWithAckLocal } =
    await import("@/server/runtime/connection");
  const network = replicaTestNetwork();
  const a = new ReplicaTransport(network.endpoint().io);
  const b = new ReplicaTransport(network.endpoint().io);
  const admitted: RuntimeRelayRequest[] = [];
  const caller = new RuntimeReplicaRouter(db, a, {
    sessions: () => [],
    validate: () => Promise.resolve(false),
    send: () => Promise.reject(new Error("Caller has no socket")),
  });
  const owner = new RuntimeReplicaRouter(db, b, {
    sessions: () => localRuntimePresence().filter((session) => session.runtimeId === runtimeId),
    validate: () => Promise.resolve(true),
    send: (request, deadline) =>
      sendCommandWithAckLocal(
        request.runtimeId,
        request.message,
        request.timeoutMs,
        request.requiredCapabilities,
        request.authority,
        request.beforeDispatch,
        Object.assign(
          async (dispatch: () => void) => {
            const write = () => {
              beforeWrite?.();
              dispatch();
            };
            if (request.dispatchFence) await request.dispatchFence(write);
            else write();
            admitted.push(request);
          },
          { policy: request.dispatchFence?.policy },
        ),
        deadline,
      ),
  });
  const close = async () => {
    await caller.close();
    await owner.close();
    await a.close();
    await b.close();
  };
  try {
    await a.start();
    await b.start();
    await caller.start();
    await owner.start();
    return { caller, owner, admitted, close };
  } catch (error) {
    await close();
    throw error;
  }
}

/** Independent completion stores with a shared, faultable Redis model. */
export async function completionTestReplicas() {
  const { ReplicaTransport } = await import("@/server/replica/transport");
  const { createCompletionStore } = await import("@/server/replica/completions");
  const network = replicaTestNetwork();
  const endpointA = network.endpoint(),
    endpointB = network.endpoint();
  const a = new ReplicaTransport(endpointA.io),
    b = new ReplicaTransport(endpointB.io);
  await a.start();
  await b.start();
  return {
    a: createCompletionStore(a),
    b: createCompletionStore(b),
    endpointA,
    endpointB,
    async close() {
      await a.close();
      await b.close();
    },
  };
}

/** Starts the production replica adapters in an independent Node process. */
export async function startReplicaProcess(env: NodeJS.ProcessEnv) {
  const { spawn } = await import("node:child_process");
  const { z } = await import("zod");
  const { replicaValueSchema } = await import("@/server/replica/transport");
  const replySchema = z.object({
    id: z.string().optional(),
    type: z.string().optional(),
    port: z.number().optional(),
    pid: z.number().optional(),
    result: replicaValueSchema.optional(),
    error: z.object({ name: z.string(), message: z.string() }).optional(),
  });
  const child = spawn(process.execPath, ["--import", "tsx", "tests/helpers/replica-process.ts"], {
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  const exited = () => child.exitCode !== null;
  let output = "";
  const capture = (bytes: Buffer) => {
    output = (output + bytes.toString()).slice(-64 * 1024);
  };
  child.stdout?.on("data", capture);
  child.stderr?.on("data", capture);
  type Value = import("@/server/replica/transport").ReplicaValue;
  const pending = new Map<
    string,
    {
      resolve(value: Value): void;
      reject(error: Error): void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  const ready = Promise.withResolvers<{ port: number; pid: number }>();
  const readyTimer = setTimeout(() => {
    ready.reject(new Error(`Replica startup timed out: ${output}`));
  }, 60_000);
  child.on("message", (message) => {
    const parsed = replySchema.safeParse(message);
    if (!parsed.success) return;
    const reply = parsed.data;
    if (reply.type === "ready" && reply.port && reply.pid) {
      clearTimeout(readyTimer);
      ready.resolve({ port: reply.port, pid: reply.pid });
    }
    if (!reply.id) return;
    const waiter = pending.get(reply.id);
    if (!waiter) return;
    pending.delete(reply.id);
    clearTimeout(waiter.timer);
    if (reply.error)
      waiter.reject(Object.assign(new Error(reply.error.message), { name: reply.error.name }));
    else waiter.resolve(reply.result);
  });
  child.once("exit", (code) => {
    clearTimeout(readyTimer);
    const error = new Error(`Replica exited ${String(code)}: ${output}`);
    ready.reject(error);
    for (const waiter of pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    pending.clear();
  });
  child.once("error", (error) => {
    ready.reject(error);
  });
  async function request(input: Record<string, string | number>): Promise<Value> {
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Replica request ${input.action} timed out: ${output}`));
      }, 25_000);
      pending.set(id, { resolve, reject, timer });
      child.send({ ...input, id }, (error) => {
        if (error) {
          clearTimeout(timer);
          pending.delete(id);
          reject(error);
        }
      });
    });
  }
  try {
    const address = await ready.promise;
    return {
      ...address,
      request,
      logs: () => output,
      async close() {
        if (exited()) return;
        await request({ action: "close" }).catch(() => undefined);
        if (exited()) return;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            child.kill("SIGKILL");
          }, 5000);
          child.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
        });
      },
    };
  } catch (error) {
    child.kill("SIGKILL");
    throw error;
  }
}

/** A Better Auth replica in its own process; `io` makes it count in the parent's shared Redis model. */
export async function startAuthRateLimitReplica(io: ReplicaIo | null) {
  const { spawn } = await import("node:child_process");
  const { z } = await import("zod");
  const replySchema = z.discriminatedUnion("type", [
    z.object({ type: z.literal("ready") }),
    z.object({
      type: z.literal("consume"),
      id: z.string(),
      key: z.string(),
      windowMs: z.number(),
      max: z.number(),
      capacity: z.number(),
    }),
    z.object({
      type: z.literal("response"),
      id: z.string(),
      status: z.number(),
      retryAfter: z.string().nullable(),
    }),
  ]);
  const env: NodeJS.ProcessEnv = { ...process.env, AUTH_REPLICA_MODE: io ? "shared" : "memory" };
  delete env.E2E_DB;
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "tests/helpers/auth-rate-limit-replica.ts"],
    { env, stdio: ["ignore", "pipe", "pipe", "ipc"] },
  );
  let output = "";
  const capture = (bytes: Buffer) => {
    output = (output + bytes.toString()).slice(-64 * 1024);
  };
  child.stdout?.on("data", capture);
  child.stderr?.on("data", capture);
  interface Reply {
    status: number;
    retryAfter: string | null;
  }
  const pending = new Map<string, { resolve(reply: Reply): void; reject(error: Error): void }>();
  const ready = Promise.withResolvers<true>();
  child.on("message", (message) => {
    const reply = replySchema.parse(message);
    if (reply.type === "ready") ready.resolve(true);
    else if (reply.type === "response") {
      pending.get(reply.id)?.resolve(reply);
      pending.delete(reply.id);
    } else if (io)
      io.consumeRateLimit(reply.key, reply.windowMs, reply.max, reply.capacity).then(
        (result) => child.send({ type: "consumed", id: reply.id, result }),
        (error: Error) =>
          child.send({ type: "consumeFailed", id: reply.id, message: error.message }),
      );
  });
  const exited = new Promise<void>((resolve) => {
    child.once("exit", (code) => {
      const error = new Error(`Auth replica exited ${String(code)}: ${output}`);
      ready.reject(error);
      for (const waiter of pending.values()) waiter.reject(error);
      pending.clear();
      resolve();
    });
  });
  const close = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.send({ type: "close" });
      await exited;
    }
  };
  try {
    await ready.promise;
  } catch (error) {
    child.kill("SIGKILL");
    throw error;
  }
  return {
    signIn() {
      const id = crypto.randomUUID();
      return new Promise<Reply>((resolve, reject) => {
        pending.set(id, { resolve, reject });
        child.send({ type: "signIn", id });
      });
    },
    close,
  };
}
