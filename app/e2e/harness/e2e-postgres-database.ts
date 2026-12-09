/**
 * Scratch-database naming for Postgres-backed Playwright servers
 * (`E2E_DB=postgres`). `playwright.config.ts` derives the web server's
 * `DATABASE_URL` here; `prepare-e2e-postgres.ts` recreates that database before
 * the server starts. Kept free of `import.meta` and the migration runner so the
 * CommonJS-loaded Playwright config can import it.
 */
import { createHash } from "node:crypto";
import os from "node:os";

export const E2E_POSTGRES_URL_ENV = "E2E_POSTGRES_URL";
export const E2E_DATABASE_NAME = /^unc_e2e_[0-9a-f]{16}$/;

/** The scratch database one server identity owns on the shared Postgres server. */
export function e2ePostgresDatabaseName(
  serverKey: string,
  hostname: string = os.hostname(),
): string {
  const digest = createHash("sha256").update(`${hostname}\0${serverKey}`).digest("hex");
  return `unc_e2e_${digest.slice(0, 16)}`;
}

/** `adminUrl` with its database replaced by this server's scratch database. */
export function e2ePostgresDatabaseUrl(adminUrl: string, serverKey: string): string {
  const url = new URL(adminUrl);
  url.pathname = `/${e2ePostgresDatabaseName(serverKey)}`;
  return url.toString();
}
