import type { Page } from "@playwright/test";

type RouteUrl = Parameters<Page["route"]>[0];
type RouteHandler = Parameters<Page["route"]>[1];

const NO_URL = /^$/;

/**
 * Playwright turns interception off when a page's last route goes away, and Chromium can
 * leave a request that starts at that moment paused forever. Identical reads queue behind
 * it in `serialQueryLink`. A route that matches no URL keeps interception on. Requests it
 * does not match continue without calling a handler.
 */
async function keepIntercepting(page: Page) {
  await page.route(NO_URL, (route) => route.fallback());
}

/** Removes a route from a page that stays in use. A handler already running keeps running. */
export async function unroute(page: Page, url: RouteUrl, handler?: RouteHandler) {
  await keepIntercepting(page);
  await page.unroute(url, handler);
}

/** Handles the first matching request only. */
export async function routeOnce(page: Page, url: RouteUrl, handler: RouteHandler) {
  await keepIntercepting(page);
  await page.route(url, handler, { times: 1 });
}
