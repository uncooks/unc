import { expect, type Page } from "@playwright/test";

/**
 * Navigate via an internal `/api/go/...` id-based path, which 307-redirects to
 * the human-readable `/<accountSlug>/<projectSlug>[/...]` URL. The go-route emits
 * a RELATIVE `Location`, so the browser resolves it against its own host and the
 * session cookie is carried across the redirect (an absolute Location built from
 * the server's bind host would drop the cookie and bounce to /login).
 *
 * A thin wrapper kept so specs read intentionally ("go to this entity by id")
 * and so any future redirect-navigation tweak lives in one place.
 */
export async function gotoResolved(page: Page, goUrl: string): Promise<void> {
  await page.goto(goUrl);
}

/**
 * Coordinator chat mode filters the transcript to the coordinator once the agent list
 * loads, and the filter is part of the windowed transcript's key: that first selection
 * remounts every row, taking an open dialog, an expanded row or a focused control with it.
 * Specs that act on row-local state wait for it before touching a row.
 */
export async function expectCoordinatorFilter(page: Page): Promise<void> {
  const selected = page.locator(".agent-chip.sel");
  await expect(selected).toHaveCount(1, { timeout: 20_000 });
  await expect(selected).toContainText(/coordinator/i);
}
