import { appRelations } from "../src/server/db/schema";
import { access, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { config as loadEnv } from "dotenv";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Client } from "pg";
import { assertAppSecretsKeyring, AppSecretError } from "../src/server/app-secrets";
import { assertMasterKeyAvailable, KbsUnavailableError } from "../src/server/kbs/master-key";
import { dbErrorSummary } from "../src/server/db/error";
import { getUrlPolicy } from "../src/server/routing/url-policy";
import { finalizeTaskAttachmentOrigins } from "./db-migrate-attachment-origins";

const SCRIPT_CONNECT_TIMEOUT_MS = 10_000;
const SCRIPT_KEEPALIVE_DELAY_MS = 10_000;
const MIGRATION_QUERY_TIMEOUT_MS = 600_000;

/** Session advisory lock serializing every migration runner on one database. */
export const MIGRATION_LOCK = "7892274872137461";

class MigrationRunnerError extends Error {}

const SYMBOLIC_ERROR_CODE = /^[A-Z][A-Z0-9_]*$/;

/**
 * CLI text for a failed run. PostgreSQL details, drizzle's failed-query text and
 * arbitrary error messages (e.g. `JSON.parse` quoting its input) can contain
 * complete source rows, including credentials. Only the runner's own errors
 * print their message; a PostgreSQL failure prints its `dbErrorSummary`; any
 * other rejection prints its name (or type) and symbolic code.
 */
// oxlint-disable-next-line typescript/no-restricted-types -- a rejection reason is any thrown value until narrowed here.
export function migrationFailureMessage(error: unknown): string {
  if (
    error instanceof KbsUnavailableError ||
    error instanceof AppSecretError ||
    error instanceof MigrationRunnerError
  ) {
    return error.message;
  }
  const summary = dbErrorSummary(error);
  if (summary !== undefined) return `Database migration failed: ${summary}`;
  const name = error instanceof Error ? error.name : error === null ? "null" : typeof error;
  const code =
    typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
      ? error.code
      : "";
  const label = SYMBOLIC_ERROR_CODE.test(code) ? `${name} ${code}` : name;
  return `Database migration failed: ${label}; its message is withheld because it can contain credential values.`;
}

export interface MigrationRunnerOptions {
  afterGit?: (tx: import("../src/server/task-state/tx").Tx) => Promise<void>;
  databaseUrl?: string;
  migrationsFolder?: string;
}

/** Only the postgres test subprocess opts into the bounded file barrier. */
async function testLockBarrier(): Promise<void> {
  const path = process.env.UNC_DB_MIGRATE_TEST_LOCK_BARRIER;
  if (process.env.NODE_ENV !== "test" || !path) return;
  await writeFile(`${path}.ready`, "locked\n", { flag: "wx" });
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      await access(`${path}.release`);
      return;
    } catch {
      await delay(25);
    }
  }
  throw new MigrationRunnerError("Migration test lock barrier timed out");
}

/** A dedicated `unc-migrate` session holds the advisory lock while pending migrations apply. */
export async function runMigrations(options: MigrationRunnerOptions = {}): Promise<void> {
  // Validate before even opening a connection or creating the migration journal.
  assertMasterKeyAvailable();
  assertAppSecretsKeyring();
  const databaseUrl = options.databaseUrl ?? process.env.DATABASE_URL;
  if (!databaseUrl) throw new MigrationRunnerError("DATABASE_URL is not set");
  const migrationsFolder =
    options.migrationsFolder ??
    resolve(dirname(fileURLToPath(import.meta.url)), "../drizzle/migrations");

  const client = new Client({
    connectionTimeoutMillis: SCRIPT_CONNECT_TIMEOUT_MS,
    keepAlive: true,
    keepAliveInitialDelayMillis: SCRIPT_KEEPALIVE_DELAY_MS,
    query_timeout: MIGRATION_QUERY_TIMEOUT_MS,
    connectionString: databaseUrl,
    application_name: "unc-migrate",
  });
  let locked = false;
  try {
    await client.connect();
    await client.query("SET application_name = 'unc-migrate'");
    await client.query("SELECT pg_advisory_lock($1::bigint)", [MIGRATION_LOCK]);
    locked = true;
    await testLockBarrier();
    const db = drizzle({ client, relations: appRelations });
    await migrate(db, { migrationsFolder });
    await finalizeTaskAttachmentOrigins(client, () => {
      try {
        return getUrlPolicy();
      } catch {
        throw new MigrationRunnerError(
          "Attachment origin classification requires the app's UNC_PUBLIC_URL and UNC_ACCOUNT_SUBDOMAINS configuration",
        );
      }
    });
    if (!options.migrationsFolder) {
      const isolated = await client.query<{ total: string }>(
        "SELECT count(*) AS total FROM integration_inbox_deliveries WHERE decision_state ? 'missingFallback'",
      );
      if (Number(isolated.rows[0]?.total))
        console.warn(
          `[git-upgrade] Incomplete routing fallback evidence: ${isolated.rows[0]?.total} isolated waits`,
        );
      const { migrateStoppedGit } = await import("../src/server/git/upgrade-convert");
      try {
        const receipt = await db.transaction(async (tx) => {
          const baseline = await migrateStoppedGit(tx);
          await options.afterGit?.(tx);
          return baseline;
        });
        if (receipt.converted)
          console.info(
            "Git conversion saved; ordinary ingress held. Start matched peers for automatic connection checks.",
          );
      } catch (error) {
        if (dbErrorSummary(error)) throw error;
        throw new MigrationRunnerError(
          "Git conversion incomplete. Keep writers stopped, check matched keys and source data, then retry.",
        );
      }
    }
  } finally {
    try {
      if (locked) await client.query("SELECT pg_advisory_unlock($1::bigint)", [MIGRATION_LOCK]);
    } finally {
      await client.end();
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  loadEnv({ path: ".env.local", quiet: true });
  loadEnv({ path: ".env", quiet: true });
  // oxlint-disable-next-line typescript/no-restricted-types -- a rejection reason is any thrown value.
  runMigrations().catch((error: unknown) => {
    console.error(migrationFailureMessage(error));
    process.exitCode = 1;
  });
}
