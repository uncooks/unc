/**
 * The Playwright fixture gate, separate from the storage choice.
 *
 * `E2E_DB` names the database a Playwright server runs on: `pglite` (in-process
 * WASM) or `postgres` (a real server). Either one marks the process as an e2e
 * test server, which is what every test-only seam (the e2e tRPC router, provider
 * fakes, scheduler receipts, holds) gates on. Production never sets `E2E_DB`, and
 * the server refuses to start on any other value, so a typo cannot quietly turn
 * into a half-enabled mode.
 *
 * Storage-only code (`db/client.ts`, `db/e2e-pglite.ts`) still compares against
 * `"pglite"` itself: that is a question about the in-memory database, not about
 * whether fixtures are reachable.
 */
export const E2E_DB_MODES = ["pglite", "postgres"] as const;
export type E2eDbMode = (typeof E2E_DB_MODES)[number];

interface E2eEnv {
  readonly E2E_DB?: string;
  readonly [key: string]: string | undefined;
}

function isE2eDbMode(value: string | undefined): value is E2eDbMode {
  return (E2E_DB_MODES as readonly (string | undefined)[]).includes(value);
}

/** True when this process is a Playwright e2e server (either database). */
export function e2eFixturesEnabled(env: E2eEnv = process.env): boolean {
  return isE2eDbMode(env.E2E_DB);
}

/** Fixture pages (`/fixtures/*`): every e2e server, and any non-production build. */
export function fixturePageEnabled(env: { E2E_DB?: string; NODE_ENV?: string }): boolean {
  return e2eFixturesEnabled(env) || env.NODE_ENV !== "production";
}

/** Startup check: an unset `E2E_DB` is a normal server; an unknown value is refused. */
export function assertKnownE2eDbMode(env: E2eEnv = process.env): void {
  const value = env.E2E_DB;
  if (value === undefined || value === "" || isE2eDbMode(value)) return;
  throw new Error(
    `E2E_DB=${JSON.stringify(value)} is not a known e2e mode. Use ${E2E_DB_MODES.join(" or ")}, or leave it unset.`,
  );
}

/** One pristine Playwright server exercises the unmounted repository composition. */
export function repositoryCutoverFixture() {
  return e2eFixturesEnabled() && process.env.UNC_E2E_REMOTE_SCENARIO === "cutover";
}
