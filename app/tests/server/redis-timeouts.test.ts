import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer, type Socket } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  boundedRedis,
  createRedisIo,
  REDIS_COMMAND_TIMEOUT_MS,
  REDIS_READY_TIMEOUT_MS,
  REDIS_SCAN_TIMEOUT_MS,
} from "@/server/replica/redis";

const factory = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("redis", async (original) => {
  const actual = await original<typeof import("redis")>();
  return { ...actual, createClient: factory.create };
});

function at<T>(items: T[], index: number): T {
  const item = items[index];
  assert(item !== undefined);
  return item;
}
const parked = () => new Promise<never>(() => undefined);
class Client extends EventEmitter {
  isOpen = false;
  isReady = false;
  callbacks = new Map<string, (text: string) => void>();
  connect = vi.fn(() => {
    this.isOpen = true;
    this.emit("connect");
    this.isReady = true;
    this.emit("ready");
    return Promise.resolve(this);
  });
  destroy = vi.fn(() => {
    this.isOpen = false;
    this.isReady = false;
    this.emit("end");
  });
  subscribe = vi.fn((channel: string, receive: (text: string) => void) => {
    this.callbacks.set(channel, receive);
    return Promise.resolve();
  });
  publish = vi.fn((channel: string, text: string) => {
    for (const c of clients) if (c.isReady) c.callbacks.get(channel)?.(text);
    return Promise.resolve(1);
  });
  get = vi.fn(parked);
  eval = vi.fn(parked);
  async *scanIterator() {
    await parked();
    yield [] as string[];
  }
}
let clients: Client[] = [];
let io: ReturnType<typeof createRedisIo> | undefined;
beforeEach(() => {
  vi.useFakeTimers();
  clients = [];
  factory.create.mockImplementation(() => {
    const c = new Client();
    clients.push(c);
    return c;
  });
});
afterEach(async () => {
  await io?.close();
  io = undefined;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function start() {
  io = createRedisIo("redis://localhost", "test");
  const receive = vi.fn();
  const state = vi.fn();
  await io.start(receive, state);
  return { io, receive, state };
}

describe("Redis deadlines", () => {
  it("rejects a dispatched command on its own timer and observes late rejection", async () => {
    let rejectLate: (error: Error) => void = () => undefined;
    const result = boundedRedis(
      "GET",
      () =>
        new Promise((_, reject) => {
          rejectLate = reject;
        }),
    );
    const rejected = expect(result).rejects.toThrow("Redis GET timed out");
    await vi.advanceTimersByTimeAsync(REDIS_COMMAND_TIMEOUT_MS);
    await rejected;
    rejectLate(new Error("late reply"));
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears the command timer on success", async () => {
    expect(await boundedRedis("GET", () => Promise.resolve("value"))).toBe("value");
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["read", "time", "readLease", "compare", "registerCompletion", "keys"] as const)(
    "bounds %s through the shared command layer",
    async (method) => {
      const { io } = await start();
      const result =
        method === "read"
          ? io.read("key")
          : method === "time"
            ? io.time()
            : method === "readLease"
              ? io.readLease("key")
              : method === "compare"
                ? io.compare("key", null, "value", 1000)
                : method === "registerCompletion"
                  ? io.registerCompletion("key", "origin", "value", Date.now() + 1000, 10)
                  : io.keys("prefix");
      const rejected = expect(result).rejects.toThrow("timed out");
      await vi.advanceTimersByTimeAsync(
        method === "keys" ? REDIS_SCAN_TIMEOUT_MS : REDIS_COMMAND_TIMEOUT_MS,
      );
      await rejected;
    },
  );

  it("uses the publication's remaining absolute budget after dispatch", async () => {
    const { io } = await start();
    at(clients, 0).publish.mockImplementation(parked);
    const budget = REDIS_COMMAND_TIMEOUT_MS + 1000;
    const result = io.publish("message", "control", Date.now() + budget);
    const rejected = expect(result).rejects.toThrow("control publish timed out");
    await vi.advanceTimersByTimeAsync(REDIS_COMMAND_TIMEOUT_MS);
    expect(at(clients, 0).publish).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(budget - REDIS_COMMAND_TIMEOUT_MS);
    await rejected;
  });

  it("does not impose a socket idle timeout on quiet command or subscription clients", async () => {
    const { state } = await start();
    await vi.advanceTimersByTimeAsync(REDIS_READY_TIMEOUT_MS * 2);
    for (const [config] of factory.create.mock.calls)
      expect(config).not.toHaveProperty("socket.socketTimeout");
    expect(clients.every((c) => c.isReady && !c.destroy.mock.calls.length)).toBe(true);
    expect(state).toHaveBeenLastCalledWith(true);
  });

  it("destroys every startup client if initialization never becomes ready", async () => {
    io = createRedisIo("redis://localhost", "test");
    for (const c of clients)
      c.connect.mockImplementation(async () => {
        c.isOpen = true;
        return parked();
      });
    const result = io.start(vi.fn(), vi.fn());
    const rejected = expect(result).rejects.toThrow("Redis startup failed");
    await vi.advanceTimersByTimeAsync(REDIS_READY_TIMEOUT_MS);
    await rejected;
    expect(clients.every((c) => c.destroy.mock.calls.length === 1)).toBe(true);
  });

  it("replaces stalled subscribers and waits for both ACKs before readiness and delivery", async () => {
    const { io, receive, state } = await start();
    const acks: (() => void)[] = [];
    factory.create.mockImplementation(() => {
      const c = new Client();
      c.subscribe.mockImplementation(
        (channel, callback) =>
          new Promise<void>((resolve) => {
            acks.push(() => {
              c.callbacks.set(channel, callback);
              resolve();
            });
          }),
      );
      clients.push(c);
      return c;
    });
    for (const c of [at(clients, 1), at(clients, 3)]) {
      c.isReady = false;
      c.emit("reconnecting");
      c.emit("connect");
    }
    expect(state).toHaveBeenLastCalledWith(false);
    await vi.advanceTimersByTimeAsync(REDIS_READY_TIMEOUT_MS);
    expect(clients).toHaveLength(6);
    expect(at(clients, 1).destroy).toHaveBeenCalledOnce();
    expect(at(clients, 3).destroy).toHaveBeenCalledOnce();
    expect(acks).toHaveLength(2);
    expect(state).toHaveBeenLastCalledWith(false);
    at(acks, 0)();
    await vi.advanceTimersByTimeAsync(0);
    expect(state).toHaveBeenLastCalledWith(false);
    at(acks, 1)();
    await vi.advanceTimersByTimeAsync(0);
    expect(state).toHaveBeenLastCalledWith(true);
    await io.publish("control message", "control", Date.now() + 1000);
    await io.publish("preview message", "preview", Date.now() + 1000);
    expect(receive.mock.calls).toEqual([["control message"], ["preview message"]]);
  });

  it("destroys a replacement whose readiness stalls and retries with managed backoff", async () => {
    const { state } = await start();
    let attempts = 0;
    factory.create.mockImplementation(() => {
      const c = new Client();
      if (attempts++ === 0)
        c.connect.mockImplementation(async () => {
          c.isOpen = true;
          c.emit("connect");
          return parked();
        });
      clients.push(c);
      return c;
    });
    at(clients, 0).isReady = false;
    at(clients, 0).emit("reconnecting");
    await vi.advanceTimersByTimeAsync(REDIS_READY_TIMEOUT_MS);
    expect(clients).toHaveLength(5);
    expect(state).toHaveBeenLastCalledWith(false);
    await vi.advanceTimersByTimeAsync(REDIS_READY_TIMEOUT_MS);
    expect(at(clients, 4).destroy).toHaveBeenCalledOnce();
    // The readiness event deadline owns replacement; command reconnect backoff is finite.
    await vi.advanceTimersByTimeAsync(1000);
    expect(clients).toHaveLength(6);
    expect(state).toHaveBeenLastCalledWith(true);
  });

  it("replaces a lane lost before the startup ACK and stays unready until it returns", async () => {
    const { ReplicaTransport } = await import("@/server/replica/transport");
    const b = new ReplicaTransport(createRedisIo("redis://localhost", "test"));
    const a = new ReplicaTransport(createRedisIo("redis://localhost", "test"));
    try {
      await b.start();
      const received = vi.fn();
      b.handle("preview-check", (value) => {
        received(value);
        return Promise.resolve(null);
      });
      const control = at(clients, 5),
        preview = at(clients, 6);
      let ack: (() => void) | undefined;
      control.subscribe.mockImplementationOnce(
        (channel, callback) =>
          new Promise<void>((resolve) => {
            ack = () => {
              control.callbacks.set(channel, callback);
              resolve();
            };
          }),
      );
      const started = a.start();
      await vi.advanceTimersByTimeAsync(0);
      assert(ack);
      // The preview publisher closes while the control SUBSCRIBE ACK is held.
      preview.isOpen = false;
      preview.isReady = false;
      preview.emit("end");
      ack();
      await started;
      expect(a.isReady).toBe(false);
      await expect(
        a.broadcast("preview-check", "early", Date.now() + 1000, "preview"),
      ).rejects.toThrow("Replica transport is unavailable");
      // Startup schedules the replacement at the reconnect delay.
      await vi.advanceTimersByTimeAsync(1000);
      expect(clients).toHaveLength(9);
      expect(a.isReady).toBe(true);
      await a.broadcast("preview-check", "relayed", Date.now() + 1000, "preview");
      await vi.advanceTimersByTimeAsync(0);
      expect(received.mock.calls).toEqual([["relayed"]]);
    } finally {
      await a.close();
      await b.close();
    }
  });

  it("bounds real TCP accept-without-protocol-replies and closes every socket", async () => {
    const actual = await vi.importActual<typeof import("redis")>("redis");
    factory.create.mockImplementation(actual.createClient);
    const sockets = new Set<Socket>();
    let accepted: () => void = () => undefined;
    const allAccepted = new Promise<void>((resolve) => {
      accepted = resolve;
    });
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.on("error", () => undefined);
      socket.on("data", () => {
        if (sockets.size === 4) accepted();
      });
      socket.on("close", () => {
        sockets.delete(socket);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing TCP address");
      io = createRedisIo(`redis://127.0.0.1:${address.port}`, "test");
      const result = io.start(vi.fn(), vi.fn());
      const rejected = expect(result).rejects.toThrow("Redis startup failed");
      await allAccepted;
      const closed = Promise.all(
        [...sockets].map((socket) => new Promise<void>((resolve) => socket.once("close", resolve))),
      );
      await vi.advanceTimersByTimeAsync(REDIS_READY_TIMEOUT_MS);
      await rejected;
      await closed;
      expect(sockets.size).toBe(0);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
  });
});
