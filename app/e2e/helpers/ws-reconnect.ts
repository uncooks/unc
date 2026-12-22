import { expect, type Page, type WebSocketRoute } from "@playwright/test";
import { clientCheckpoint, installClientWorkObserver } from "./client-checkpoint";

/** Close the real proxied stream, then observe a new subscribed connection and its resync work. */
export interface UserSocketController {
  disconnect: (holdUntil?: Promise<void>) => Promise<void>;
  waitForAutoReconnect: () => Promise<void>;
}

export async function installUserSocketController(page: Page): Promise<UserSocketController> {
  const ready: WebSocketRoute[] = [];
  let disconnectedCount = 0;
  let resume: Promise<void> | undefined;
  const latest = () => {
    const route = ready.at(-1);
    if (!route) throw new Error("No subscribed socket");
    return route;
  };
  await page.routeWebSocket(/\/ws\/user(\?|$)/, async (ws) => {
    if (resume) await resume;
    const server = ws.connectToServer();
    let subscribed = false;
    server.onMessage((message) => {
      ws.send(message);
      if (!subscribed && JSON.parse(String(message)).type === "noticesChanged") {
        subscribed = true;
        ready.push(ws);
      }
    });
  });
  await installClientWorkObserver(page);
  return {
    disconnect: async (holdUntil) => {
      resume = holdUntil;
      await expect.poll(() => ready.length).toBeGreaterThan(0);
      disconnectedCount = ready.length;
      await latest().close({ code: 1012, reason: "Publication transport recovered" });
    },
    waitForAutoReconnect: async () => {
      await expect.poll(() => ready.length).toBeGreaterThan(disconnectedCount);
      await clientCheckpoint(page, [latest()]);
    },
  };
}
