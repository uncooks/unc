import http from "node:http";
import type { IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";
import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import { flushBackgroundWork } from "@/server/engine/background";
import {
  attachRuntimeWebSocket,
  resetRuntimeConnectionsForTests,
  type RuntimeSignalContext,
  type PendingAdmission,
  type RuntimeWebSocketOptions,
  type RuntimeWsDeps,
} from "@/server/runtime/connection";
import type { AdmissionProofMessage, RuntimeSignal } from "@/server/runtime/protocol";
import type { SessionAuthority } from "@/server/runtime/session-authority";
import { runtimeWebSocketDeps } from "@/server/runtime/signals";

/**
 * A matching pong follows frames already written by the peer. The peer also
 * consumes preceding outbound frames before answering this ping.
 * Paused reads block pong. Release authentication or backpressure holds before
 * checkpointing, and use handler completion evidence while reads are paused.
 */
export async function socketCheckpoint(ws: WebSocket): Promise<void> {
  if (ws.readyState === WebSocket.CLOSED) return;
  if (ws.readyState !== WebSocket.OPEN) {
    await new Promise<void>((resolve) => ws.once("close", resolve));
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const token = Buffer.from(randomUUID());
    const cleanup = () => {
      clearTimeout(timer);
      ws.off("pong", pong);
      ws.off("close", closed);
      ws.off("error", failed);
    };
    const pong = (payload: Buffer) => {
      if (!payload.equals(token)) return;
      cleanup();
      resolve();
    };
    const closed = () => {
      cleanup();
      resolve();
    };
    const failed = (error: Error) => {
      cleanup();
      reject(error);
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("socket checkpoint timed out"));
    }, 10_000);
    ws.on("pong", pong);
    ws.once("close", closed);
    ws.once("error", failed);
    ws.ping(token);
  });
}

export interface RuntimeWsTestServerOptions {
  afterTransportClosed?: () => void;
  observePtyBackpressure?: () => void;
  /**
   * Called for every signal that reaches the production `onSignal` handler,
   * immediately before it is delegated to. Purely observational: the real
   * handler still runs, so behaviour under test is unchanged. Use it to assert
   * on envelope-derived context (e.g. `ctx.signalId`) or on the fact that a
   * frame never reached the handler at all.
   */
  observeSignal?: (signal: RuntimeSignal, ctx: RuntimeSignalContext) => void | Promise<void>;
  /** Observes the transport proof before its production verifier runs. */
  observeAdmissionProof?: (
    proof: AdmissionProofMessage,
    pending: PendingAdmission,
    ctx: RuntimeSignalContext,
  ) => void | Promise<void>;
  /** Runs after proof verification and local installation finish. */
  afterAdmissionProof?: () => void | Promise<void>;
  /** Called after the production handler resolves, including receipt-free signals. */
  afterSignal?: (signal: RuntimeSignal, ctx: RuntimeSignalContext) => void | Promise<void>;
  /**
   * Runs the production handler inside a caller-owned async scope (e.g. an
   * AsyncLocalStorage phase), so work it starts inherits that scope.
   */
  wrapSignal?: <T>(signal: RuntimeSignal, run: () => Promise<T>) => Promise<T>;
  /**
   * Called at `onRuntimeSocketClosed` ENTRY, before the production handler runs,
   * with the identity that cleanup will be fenced on. Awaited, so returning a
   * pending promise parks cleanup there — the seam where a replacement session
   * can win before a superseded socket's teardown executes.
   *
   * The real handler still runs afterwards; this only controls when.
   */
  beforeSocketClosed?: (
    runtimeId: string,
    authority: SessionAuthority | undefined,
    activeConnectionSeq: number | undefined,
  ) => void | Promise<void>;
  /** Runs after production socket-close cleanup finishes. */
  afterSocketClosed?: () => void | Promise<void>;
  /** Runs after the production ping callback commits its lease/sample write. */
  afterPing?: (
    runtimeId: string,
    connectionId: string,
    activeConnectionSeq: number,
    payload: Buffer,
  ) => void | Promise<void>;
  /** Admission overrides passed to `attachRuntimeWebSocket` (small budgets, trusted proxies, clock). */
  admission?: RuntimeWebSocketOptions["admission"];
  /** Heartbeat timer interval; defaults to `null` (no timer). */
  heartbeatIntervalMs?: RuntimeWebSocketOptions["heartbeatIntervalMs"];
  /**
   * Routes non-runtime upgrades (e.g. `tryHandleUiUpgrade`, `tryHandleUserUpgrade`)
   * through the same server. Return false to refuse the upgrade. Socket work
   * registered through `observeSocketWork` joins `settle()` and `close()`.
   */
  upgrade?: (
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    observeSocketWork: (ws: WebSocket, drain: () => Promise<void>) => void,
  ) => boolean;
}

export async function startRuntimeWsTestServer(opts?: RuntimeWsTestServerOptions): Promise<{
  port: number;
  /** Resolves once every signal, ping and socket-close handler started so far has settled. */
  idle: () => Promise<void>;
  /** Orders peer frames, joins both runtime lanes, then orders client consumption. */
  settle: () => Promise<void>;
  close: () => Promise<void>;
}> {
  const server = http.createServer((_req, res) => {
    res.statusCode = 404;
    res.end();
  });
  // Keep ownership of every accepted transport, including upgraded WebSocket
  // transports. A test assertion can throw before its client variable reaches
  // an explicit close/terminate line; destroying these transports before
  // awaiting server.close() prevents Node's HTTP close from waiting for the
  // still-open peer (roughly 60s on current Node defaults).
  const transports = new Set<Socket>();
  server.on("connection", (socket) => {
    transports.add(socket);
    socket.once("close", () => {
      transports.delete(socket);
      opts?.afterTransportClosed?.();
    });
  });
  const observe = opts?.observeSignal;
  const afterSignal = opts?.afterSignal;
  const beforeClosed = opts?.beforeSocketClosed;
  // Handlers keep running after their socket closes. `idle()` lets a test wait
  // for them before it drops the database underneath.
  const inFlight = new Set<Promise<void>>();
  const socketWork = new Map<WebSocket, () => Promise<void>>();
  const track = <T>(result: Promise<T>): Promise<T> => {
    const work = result.then(() => undefined);
    inFlight.add(work);
    void work.then(
      () => inFlight.delete(work),
      () => inFlight.delete(work),
    );
    return result;
  };
  const deps: RuntimeWsDeps = {
    ...runtimeWebSocketDeps,
    observePtyBackpressure: opts?.observePtyBackpressure,
    observeSocketWork: (ws, drain) => {
      socketWork.set(ws, drain);
    },
    onSignal: (signal, ctx) =>
      track(
        (async () => {
          await observe?.(signal, ctx);
          const handle = async () => runtimeWebSocketDeps.onSignal(signal, ctx);
          const result = await (opts?.wrapSignal ? opts.wrapSignal(signal, handle) : handle());
          await afterSignal?.(signal, ctx);
          return result;
        })(),
      ),
    onAdmissionProof: (proof, pending, ctx) =>
      track(
        (async () => {
          await opts?.observeAdmissionProof?.(proof, pending, ctx);
          await runtimeWebSocketDeps.onAdmissionProof?.(proof, pending, ctx);
          await opts?.afterAdmissionProof?.();
        })(),
      ),
    onRuntimePing: (runtimeId, connectionId, activeConnectionSeq, payload) =>
      track(
        (async () => {
          await runtimeWebSocketDeps.onRuntimePing?.(
            runtimeId,
            connectionId,
            activeConnectionSeq,
            payload,
          );
          await opts?.afterPing?.(runtimeId, connectionId, activeConnectionSeq, payload);
        })(),
      ),
    onRuntimeSocketClosed: (runtimeId, authority, activeConnectionSeq) =>
      track(
        (async () => {
          await beforeClosed?.(runtimeId, authority, activeConnectionSeq);
          await runtimeWebSocketDeps.onRuntimeSocketClosed(
            runtimeId,
            authority,
            activeConnectionSeq,
          );
          await opts?.afterSocketClosed?.();
        })(),
      ),
  };
  const upgrade = opts?.upgrade;
  attachRuntimeWebSocket(
    server,
    deps,
    upgrade
      ? (req, socket, head) => {
          const observeSocketWork = (ws: WebSocket, drain: () => Promise<void>) => {
            socketWork.set(ws, drain);
          };
          if (!upgrade(req, socket, head, observeSocketWork)) socket.destroy();
        }
      : undefined,
    // Tests drive `sweepRuntimeHeartbeats()` themselves unless they opt in.
    { admission: opts?.admission, heartbeatIntervalMs: opts?.heartbeatIntervalMs ?? null },
  );

  await new Promise<void>((resolve, reject) => {
    server.listen(0, "127.0.0.1", () => {
      resolve();
    });
    server.on("error", reject);
  });

  const addr = server.address();
  if (addr === null || typeof addr === "string") {
    throw new Error("expected TCP address");
  }

  return {
    port: addr.port,
    idle: async () => {
      while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
    },
    settle: async () => {
      await Promise.all([...socketWork.keys()].map(socketCheckpoint));
      await Promise.all([...socketWork.values()].map((drain) => drain()));
      while (inFlight.size > 0) await Promise.all([...inFlight]);
      await flushBackgroundWork();
      await Promise.all([...socketWork.keys()].map(socketCheckpoint));
    },
    close: async () => {
      for (const socket of transports) socket.destroy();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => {
          resetRuntimeConnectionsForTests();
          if (err) reject(err);
          else resolve();
        });
      });
      // A destroyed transport closes before its WebSocket emits `close`, so the
      // production close handler can still be pending here. Join it so it
      // cannot run inside the next test.
      await Promise.all(
        [...socketWork.keys()]
          .filter((ws) => ws.readyState !== WebSocket.CLOSED)
          .map(
            (ws) =>
              new Promise<void>((resolve) => {
                ws.once("close", () => {
                  resolve();
                });
              }),
          ),
      );
      await Promise.all([...socketWork.values()].map((drain) => drain()));
      while (inFlight.size > 0) await Promise.all([...inFlight]);
      await flushBackgroundWork();
    },
  };
}
