/**
 * Regression tests for the noServer:true WSS close bug.
 *
 * With `noServer: true`, `wss.close(cb)` does NOT close existing client
 * sockets — the callback never fires while clients remain connected.  Each
 * `close*Wss` helper must call `client.terminate()` on every entry in
 * `wss.clients` first so the close resolves promptly.
 *
 * Each test:
 *  1. Starts a real HTTP server wired to the relevant WSS.
 *  2. Opens a real ws client — socket lands in `wss.clients`.
 *  3. Calls the close helper and asserts it resolves within 200 ms.
 *  4. Asserts the client socket is CLOSED.
 *
 * If `client.terminate()` is removed from any helper, the Promise.race
 * wins on the timeout side and the `expect(result).toBe("done")` line fails.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import http from "node:http";
import WebSocket from "ws";
import {
  attachRuntimeWebSocket,
  closeRuntimeWss,
  resetRuntimeConnectionsForTests,
} from "@/server/runtime/connection";
import { runtimeWebSocketDeps } from "@/server/runtime/signals";
import { closeUiWss, attachUiWssToServerForTests } from "@/server/ui/connection";
import { closeUserWss, attachUserWssToServerForTests } from "@/server/ui/user-connection";
import { resetUiHubForTests } from "@/server/ui/hub";
import { resetUserHubForTests } from "@/server/ui/user-hub";

// ——— Shared setup ———

beforeEach(() => {
  process.env.VITEST = "true";
  resetRuntimeConnectionsForTests();
  resetUiHubForTests();
  resetUserHubForTests();
});

// ——— Helpers ———

async function startTestHttpServer(
  attachUpgrade: (server: http.Server) => void,
): Promise<{ port: number; closeHttp: () => Promise<void> }> {
  const server = http.createServer((_req, res) => {
    res.statusCode = 404;
    res.end();
  });
  attachUpgrade(server);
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
  return {
    port: addr.port,
    closeHttp: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      }),
  };
}

function openWsClient(port: number, path: string): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${String(port)}${path}`);
  return new Promise<WebSocket>((resolve, reject) => {
    ws.once("open", () => {
      resolve(ws);
    });
    ws.once("error", reject);
  });
}

/**
 * Race `closePromise` against a tight timeout.
 * Asserts it resolves within `ms` — fails fast if terminate() is missing.
 */
async function assertClosesWithin(closePromise: Promise<void>, ms: number): Promise<void> {
  const result = await Promise.race([
    closePromise.then(() => "done" as const),
    new Promise<"timed-out">((resolve) => {
      const t = setTimeout(() => {
        resolve("timed-out");
      }, ms);
      // Unref so the timer doesn't keep the process alive if close hangs.
      t.unref();
    }),
  ]);
  expect(
    result,
    `WSS close should resolve within ${String(ms)}ms — did you remove client.terminate()?`,
  ).toBe("done");
}

// ——— Tests ———

it("rejects a disabled runtime Host before upgrading the socket", async () => {
  const disabledHost = "acme.unc.test:8080";
  const rejectRuntimeHost = vi.fn((host: string) => host === disabledHost);
  const { port, closeHttp } = await startTestHttpServer((server) => {
    attachRuntimeWebSocket(server, runtimeWebSocketDeps, undefined, { rejectRuntimeHost });
  });
  const client = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/runtime`, {
    headers: { Host: disabledHost },
  });
  try {
    const status = await new Promise<number | undefined>((resolve, reject) => {
      client.once("open", () => {
        resolve(101);
      });
      client.once("error", reject);
      client.once("unexpected-response", (_request, response) => {
        response.resume();
        resolve(response.statusCode);
      });
    });
    expect(status).toBe(404);
    expect(rejectRuntimeHost).toHaveBeenCalledExactlyOnceWith(disabledHost);
  } finally {
    client.terminate();
    await closeHttp();
  }
});

describe("close*Wss — noServer:true client termination regression", () => {
  it(
    "closeRuntimeWss resolves promptly with a connected runtime client",
    { timeout: 2000 },
    async () => {
      const { port, closeHttp } = await startTestHttpServer((server) => {
        attachRuntimeWebSocket(server, runtimeWebSocketDeps);
      });
      try {
        const client = await openWsClient(port, "/ws/runtime");
        expect(client.readyState).toBe(WebSocket.OPEN);

        // Register close listener BEFORE calling closeRuntimeWss to avoid race.
        const clientClosed = new Promise<void>((resolve) => {
          client.once("close", resolve);
        });

        await assertClosesWithin(closeRuntimeWss(), 200);

        // TCP RST arrives at the client side shortly after server terminates.
        await clientClosed;
        expect(client.readyState).toBe(WebSocket.CLOSED);
      } finally {
        await closeHttp();
      }
    },
  );

  it("closeUiWss resolves promptly with a connected UI client", { timeout: 2000 }, async () => {
    const { port, closeHttp } = await startTestHttpServer((server) => {
      attachUiWssToServerForTests(server);
    });
    try {
      const client = await openWsClient(port, "/");
      expect(client.readyState).toBe(WebSocket.OPEN);

      const clientClosed = new Promise<void>((resolve) => {
        client.once("close", resolve);
      });

      await assertClosesWithin(closeUiWss(), 200);

      await clientClosed;
      expect(client.readyState).toBe(WebSocket.CLOSED);
    } finally {
      await closeHttp();
    }
  });

  it("closeUserWss resolves promptly with a connected user client", { timeout: 2000 }, async () => {
    const { port, closeHttp } = await startTestHttpServer((server) => {
      attachUserWssToServerForTests(server);
    });
    try {
      const client = await openWsClient(port, "/");
      expect(client.readyState).toBe(WebSocket.OPEN);

      const clientClosed = new Promise<void>((resolve) => {
        client.once("close", resolve);
      });

      await assertClosesWithin(closeUserWss(), 200);

      await clientClosed;
      expect(client.readyState).toBe(WebSocket.CLOSED);
    } finally {
      await closeHttp();
    }
  });
});
