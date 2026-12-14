/**
 * Tests for the server-side WebSocket heartbeat (startWsHeartbeat).
 *
 * The heartbeat pings every client each tick and terminates any client that
 * did not pong since the previous tick. This keeps browser sockets warm (so
 * NAT/proxies don't silently evict them and strand them OPEN) and reaps dead
 * sockets server-side.
 *
 * Only heartbeat intervals use a controlled clock. Real socket I/O completes
 * between ticks, including the pong that keeps a responsive client alive.
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import { once } from "node:events";
import http from "node:http";
import WebSocket, { WebSocketServer } from "ws";
import {
  createWsHeartbeatSweep,
  startWsHeartbeat,
  WS_KEEPALIVE_FRAME,
} from "@/server/ws-heartbeat";

const INTERVAL_MS = 200;

interface Harness {
  wss: WebSocketServer;
  port: number;
  startHeartbeat: () => void;
  stopHeartbeat: () => void;
  close: () => Promise<void>;
}

const harnesses: Harness[] = [];

afterEach(async () => {
  await Promise.all(harnesses.splice(0).map((h) => h.close()));
});

async function startHarness(
  intervalMs = INTERVAL_MS,
  // Mirror production (`tryHandleUiUpgrade` / `tryHandleUserUpgrade`): with
  // `noServer: true`, `handleUpgrade` does NOT re-emit `'connection'`. When
  // false, the harness omits the emit so the heartbeat must self-track sockets
  // straight from `wss.clients`.
  emitConnection = true,
): Promise<Harness> {
  const wss = new WebSocketServer({ noServer: true });
  const server = http.createServer((_req, res) => {
    res.statusCode = 404;
    res.end();
  });
  server.on("upgrade", (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (emitConnection) wss.emit("connection", ws, req);
    });
  });
  let stop: (() => void) | null = null;
  const startHeartbeat = () => {
    stop?.();
    stop = startWsHeartbeat(wss, intervalMs);
  };
  const stopHeartbeat = () => {
    stop?.();
    stop = null;
  };

  await new Promise<void>((resolve, reject) => {
    server.listen(0, "127.0.0.1", () => {
      resolve();
    });
    server.on("error", reject);
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("expected TCP address from server.listen");
  }

  const h: Harness = {
    wss,
    port: addr.port,
    startHeartbeat,
    stopHeartbeat,
    close: () =>
      new Promise<void>((resolve, reject) => {
        stopHeartbeat();
        for (const client of wss.clients) client.terminate();
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      }),
  };
  harnesses.push(h);
  return h;
}

function openClient(port: number, opts?: WebSocket.ClientOptions): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/`, opts);
  return new Promise((resolve, reject) => {
    ws.once("open", () => {
      resolve(ws);
    });
    ws.once("error", reject);
  });
}

function rawText(data: WebSocket.RawData): string {
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data).toString("utf8");
}

function serverSocket(h: Harness): WebSocket {
  const socket = [...h.wss.clients][0];
  if (!socket) throw new Error("server did not track the upgraded socket");
  return socket;
}

async function heartbeatTick(client: WebSocket, socket: WebSocket, expectPong = true) {
  let seenFrame = false;
  let seenPong = !expectPong;
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const complete = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  const check = () => {
    if (seenFrame && seenPong) resolve();
  };
  const frame = (data: WebSocket.RawData) => {
    if (rawText(data) !== WS_KEEPALIVE_FRAME) return;
    seenFrame = true;
    check();
  };
  const pong = () => {
    seenPong = true;
    check();
  };
  const closed = () => {
    reject(new Error("client closed before heartbeat round trip"));
  };
  client.on("message", frame);
  client.once("close", closed);
  socket.once("pong", pong);
  try {
    vi.advanceTimersByTime(INTERVAL_MS);
    await complete;
  } finally {
    client.off("message", frame);
    client.off("close", closed);
    socket.off("pong", pong);
  }
}

async function controlledHeartbeat(emitConnection: boolean, test: (h: Harness) => Promise<void>) {
  const h = await startHarness(INTERVAL_MS, emitConnection);
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    h.startHeartbeat();
    await test(h);
  } finally {
    h.stopHeartbeat();
    vi.useRealTimers();
    harnesses.splice(harnesses.indexOf(h), 1);
    await h.close();
  }
}

async function closesOnNextTick(client: WebSocket) {
  const closed = new Promise<void>((resolve) => {
    client.once("close", () => {
      resolve();
    });
  });
  vi.advanceTimersByTime(INTERVAL_MS);
  await closed;
  expect(client.readyState).toBe(WebSocket.CLOSED);
}

describe("startWsHeartbeat", () => {
  it("terminates a tracked client on tick two when it never pongs", async () => {
    await controlledHeartbeat(true, async (h) => {
      const client = await openClient(h.port, { autoPong: false });
      const socket = serverSocket(h);
      const terminate = vi.spyOn(socket, "terminate");
      await heartbeatTick(client, socket, false);
      expect(client.readyState).toBe(WebSocket.OPEN);
      expect(terminate).not.toHaveBeenCalled();
      await closesOnNextTick(client);
      expect(terminate).toHaveBeenCalledOnce();
    });
  });

  it.each([true, false])(
    "keeps a responsive client alive for four ticks, connection emitted=%s",
    async (emit) => {
      await controlledHeartbeat(emit, async (h) => {
        const client = await openClient(h.port);
        const socket = serverSocket(h);
        const terminate = vi.spyOn(socket, "terminate");
        for (let tick = 0; tick < 4; tick++) {
          await heartbeatTick(client, socket);
          expect(client.readyState).toBe(WebSocket.OPEN);
          expect(terminate).not.toHaveBeenCalled();
        }
      });
    },
  );

  it("sends the first keepalive on the tick that first sees an untracked socket", async () => {
    await controlledHeartbeat(false, async (h) => {
      const client = await openClient(h.port);
      const socket = serverSocket(h);
      const send = vi.spyOn(socket, "send");
      expect(send).not.toHaveBeenCalled();
      await heartbeatTick(client, socket);
      expect(send).toHaveBeenCalledExactlyOnceWith(WS_KEEPALIVE_FRAME);
    });
  });

  it("gives an untracked never-ponging client one grace tick and closes on tick three", async () => {
    await controlledHeartbeat(false, async (h) => {
      const client = await openClient(h.port, { autoPong: false });
      const socket = serverSocket(h);
      const terminate = vi.spyOn(socket, "terminate");
      for (let tick = 0; tick < 2; tick++) {
        await heartbeatTick(client, socket, false);
        expect(client.readyState).toBe(WebSocket.OPEN);
        expect(terminate).not.toHaveBeenCalled();
      }
      await closesOnNextTick(client);
      expect(terminate).toHaveBeenCalledOnce();
    });
  });

  it("stop clears the interval and prevents further probes and terminations", async () => {
    await controlledHeartbeat(true, async (h) => {
      const client = await openClient(h.port, { autoPong: false });
      const socket = serverSocket(h);
      const ping = vi.spyOn(socket, "ping");
      const terminate = vi.spyOn(socket, "terminate");
      expect(vi.getTimerCount()).toBe(1);
      h.stopHeartbeat();
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(INTERVAL_MS * 4);
      expect(ping).not.toHaveBeenCalled();
      expect(terminate).not.toHaveBeenCalled();
      expect(client.readyState).toBe(WebSocket.OPEN);
    });
  });
});

describe("createWsHeartbeatSweep", () => {
  it("probes only eligible, unpaused sockets and omits a disabled keepalive frame", async () => {
    const h = await startHarness(INTERVAL_MS, false);
    await openClient(h.port, { autoPong: false });
    const socket = serverSocket(h);
    let eligible = false;
    const sweep = createWsHeartbeatSweep(h.wss, { keepaliveFrame: null, eligible: () => eligible });
    const ping = vi.spyOn(socket, "ping");
    const send = vi.spyOn(socket, "send");
    const terminate = vi.spyOn(socket, "terminate");
    for (let pass = 0; pass < 3; pass++) sweep();
    expect(ping).not.toHaveBeenCalled();

    eligible = true;
    socket.pause();
    for (let pass = 0; pass < 3; pass++) sweep();
    expect(ping).not.toHaveBeenCalled();

    // Tracked while paused, so the first probe after resume arms the reaper.
    socket.resume();
    sweep();
    expect(ping).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    expect(terminate).not.toHaveBeenCalled();
    sweep();
    expect(terminate).toHaveBeenCalledOnce();
  });

  it("reaps on the second sweep without first-probe grace and counts any inbound frame as live", async () => {
    const h = await startHarness(INTERVAL_MS, false);
    const client = await openClient(h.port, { autoPong: false });
    const socket = serverSocket(h);
    const onReap = vi.fn();
    const sweep = createWsHeartbeatSweep(h.wss, {
      keepaliveFrame: null,
      firstProbeGrace: false,
      anyFrameIsLive: true,
      onReap,
    });
    const terminate = vi.spyOn(socket, "terminate");

    sweep();
    const message = once(socket, "message");
    client.send("frame");
    await message;
    sweep();
    const ping = once(socket, "ping");
    client.ping();
    await ping;
    sweep();
    expect(terminate).not.toHaveBeenCalled();
    expect(onReap).not.toHaveBeenCalled();

    sweep();
    expect(onReap).toHaveBeenCalledExactlyOnceWith(socket);
    expect(terminate).toHaveBeenCalledOnce();
  });
});
