import { randomUUID } from "node:crypto";
import { expect, type Page, type WebSocketRoute } from "@playwright/test";

/** Install after routeWebSocket so checkpoints observe the page-facing proxy stream. */
export async function installClientWorkObserver(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const target = window as Window & {
      __uncObserveClientWork?: (work: Promise<void>) => void;
      __uncClientCheckpoints?: Record<string, number[]>;
      __uncClientWorkErrors?: string[];
    };
    if (target.__uncObserveClientWork) return;
    const pending = new Set<Promise<void>>();
    const checkpoints: Record<string, number[]> = {};
    const errors: string[] = [];
    target.__uncClientCheckpoints = checkpoints;
    target.__uncClientWorkErrors = errors;
    target.__uncObserveClientWork = (work) => {
      pending.add(work);
      void work.then(
        () => {
          pending.delete(work);
        },
        (error: Error) => {
          pending.delete(work);
          errors.push(String(error));
        },
      );
    };
    let nextSocket = 0;
    const NativeWebSocket = window.WebSocket;
    window.WebSocket = class extends NativeWebSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        const socketId = ++nextSocket;
        this.addEventListener("message", (event) => {
          if (
            typeof event.data !== "string" ||
            !event.data.startsWith('{"type":"unc-test-checkpoint"')
          )
            return;
          const frame = JSON.parse(event.data) as { id: string };
          event.stopImmediatePropagation();
          void (async () => {
            while (pending.size > 0) await Promise.allSettled([...pending]);
            (checkpoints[frame.id] ??= []).push(socketId);
          })();
        });
      }
    };
  });
}

export async function waitForClientCheckpoint(
  page: Page,
  id: string,
  sockets: number,
): Promise<void> {
  expect(sockets).toBeGreaterThan(0);
  await expect
    .poll(
      () =>
        page.evaluate((key) => {
          const target = window as Window & { __uncClientCheckpoints?: Record<string, number[]> };
          return new Set(target.__uncClientCheckpoints?.[key] ?? []).size;
        }, id),
      { timeout: 30_000 },
    )
    .toBe(sockets);
  expect(
    await page.evaluate(
      () =>
        (
          window as Window & {
            __uncClientWorkErrors?: string[];
          }
        ).__uncClientWorkErrors,
    ),
  ).toEqual([]);
}

/** Sent on the same proxied streams after their test-controlled frames. */
export async function clientCheckpoint(page: Page, routes: WebSocketRoute[]): Promise<void> {
  const id = randomUUID();
  for (const route of routes) route.send(JSON.stringify({ type: "unc-test-checkpoint", id }));
  await waitForClientCheckpoint(page, id, routes.length);
}
