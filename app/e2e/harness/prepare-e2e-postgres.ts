/**
 * Fresh database for a Postgres-backed Playwright server (`E2E_DB=postgres`).
 *
 * `playwright.config.ts` derives one database per server identity (worktree,
 * mode, Slack-origin scenario, real-git lane, host) on the server named by
 * `E2E_POSTGRES_URL`, and hands its URL to the web server as `DATABASE_URL`. The
 * web-server command runs this file before `server.ts`, so every server start
 * drops that database, creates it again and migrates it with the production
 * runner. A reused local server keeps its database, as a reused PGlite server
 * keeps its in-memory one.
 *
 * Only databases named `unc_e2e_<hex>` are ever dropped, so a mistyped URL cannot
 * reach an application database.
 */
import pg from "pg";
import { runMigrations } from "../../scripts/db-migrate";
import { connectWhenReady } from "../../scripts/postgres-concurrency-connect.mjs";
import { E2E_DATABASE_NAME, E2E_POSTGRES_URL_ENV } from "./e2e-postgres-database";

const READY_WAIT_MS = 120_000;

function databaseNameOf(databaseUrl: string): string {
  const name = decodeURIComponent(new URL(databaseUrl).pathname.replace(/^\//, ""));
  if (!E2E_DATABASE_NAME.test(name)) {
    throw new Error(
      `[e2e] refusing to recreate ${JSON.stringify(name)}: only unc_e2e_<hex> databases are e2e scratch databases.`,
    );
  }
  return name;
}

async function prepareE2ePostgres(adminUrl: string, databaseUrl: string): Promise<void> {
  const name = databaseNameOf(databaseUrl);
  const admin = await connectWhenReady(
    () => new pg.Client({ connectionString: adminUrl, application_name: "unc-e2e-prepare" }),
    {
      deadlineMs: READY_WAIT_MS,
      intervalMs: 1_000,
      onRetry: (_err, elapsedMs) => {
        console.log(`[e2e] waiting for Postgres (${String(Math.round(elapsedMs / 1000))}s)`);
      },
    },
  );
  try {
    // FORCE ends a crashed previous server's sessions, which would block the drop.
    await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await admin.query(`CREATE DATABASE "${name}"`);
  } finally {
    await admin.end();
  }
  // An explicit migrationsFolder asks the runner for schema only. A server
  // needs the matched conversion receipt as well, even for an empty database.
  await runMigrations({ databaseUrl });
  console.log(`[e2e] fresh Postgres database ${name} migrated`);
}

const adminUrl = process.env[E2E_POSTGRES_URL_ENV];
const databaseUrl = process.env.DATABASE_URL;
if (!adminUrl || !databaseUrl) {
  console.error(`[e2e] E2E_DB=postgres needs ${E2E_POSTGRES_URL_ENV} and DATABASE_URL.`);
  process.exit(1);
}
prepareE2ePostgres(adminUrl, databaseUrl).catch((error: Error) => {
  console.error(error.message);
  process.exit(1);
});
