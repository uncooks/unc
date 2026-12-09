import http from "node:http";
import {
  attachRuntimeWebSocket,
  resetRuntimeConnectionsForTests,
} from "@/server/runtime/connection";
import { runtimeWebSocketDeps } from "@/server/runtime/signals";
import { tryHandleUserUpgrade } from "@/server/ui/user-connection";
import { resetUserHubForTests } from "@/server/ui/user-hub";

export async function startUserWsTestServer(): Promise<{
  port: number;
  close: () => Promise<void>;
}> {
  const server = http.createServer((_req, res) => {
    res.statusCode = 404;
    res.end();
  });

  attachRuntimeWebSocket(
    server,
    runtimeWebSocketDeps,
    (req, socket, head) => {
      if (tryHandleUserUpgrade(req, socket, head)) {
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
    close: () =>
      new Promise<void>((resolve, reject) => {
        resetUserHubForTests();
        resetRuntimeConnectionsForTests();
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      }),
  };
}
