import http from "node:http";
import type { Socket } from "node:net";
import type WebSocket from "ws";
import { socketCheckpoint } from "./runtime-ws-server";
import { flushBackgroundWork } from "@/server/engine/background";
import {
  attachRuntimeWebSocket,
  resetRuntimeConnectionsForTests,
  type RuntimeWsDeps,
} from "@/server/runtime/connection";
import type { RuntimeSignal } from "@/server/runtime/protocol";
import { runtimeWebSocketDeps } from "@/server/runtime/signals";
import { tryHandleUiUpgrade } from "@/server/ui/connection";
import { resetUiHubForTests } from "@/server/ui/hub";

export interface UiWsTestServerOptions {
  /**
   * Called for every runtime signal immediately before the production handler
   * runs. Purely observational.
   *
   * `PtyOutput` rides its own serialized lane, so observing frame N+1 on a
   * socket proves frame N's handler already resolved. That is the only barrier
   * available for a PTY frame that is expected to send nothing: an ACK on the
   * durable lane says nothing about the PTY lane's progress.
   */
  observeSignal?: (signal: RuntimeSignal) => void;
}

export async function startUiWsTestServer(opts?: UiWsTestServerOptions): Promise<{
  port: number;
  settle: () => Promise<void>;
  close: () => Promise<void>;
}> {
  const server = http.createServer((_req, res) => {
    res.statusCode = 404;
    res.end();
  });
  const transports = new Set<Socket>();
  server.on("connection", (socket) => {
    transports.add(socket);
    socket.once("close", () => {
      transports.delete(socket);
    });
  });

  const observe = opts?.observeSignal;
  const socketWork = new Map<WebSocket, () => Promise<void>>();
  const observeSocketWork = (ws: WebSocket, drain: () => Promise<void>) => {
    socketWork.set(ws, drain);
  };
  const deps: RuntimeWsDeps = {
    ...runtimeWebSocketDeps,
    observeSocketWork,
    ...(observe && {
      onSignal: (signal, ctx) => {
        observe(signal);
        return runtimeWebSocketDeps.onSignal(signal, ctx);
      },
    }),
  };

  attachRuntimeWebSocket(
    server,
    deps,
    (req, socket, head) => {
      if (tryHandleUiUpgrade(req, socket, head, observeSocketWork)) {
        return;
      }
      socket.destroy();
    },
    { heartbeatIntervalMs: null },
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
    settle: async () => {
      await Promise.all([...socketWork.keys()].map(socketCheckpoint));
      await Promise.all([...socketWork.values()].map((drain) => drain()));
      await flushBackgroundWork();
      await Promise.all([...socketWork.keys()].map(socketCheckpoint));
    },
    close: async () => {
      for (const socket of transports) socket.destroy();
      await new Promise<void>((resolve, reject) => {
        resetUiHubForTests();
        resetRuntimeConnectionsForTests();
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      });
      await Promise.all([...socketWork.values()].map((drain) => drain()));
      await flushBackgroundWork();
    },
  };
}
