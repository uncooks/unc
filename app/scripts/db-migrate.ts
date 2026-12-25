import { appRelations } from "../src/server/db/schema";
import { access, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { config as loadEnv } from "dotenv";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/pg-core/async/session";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { sql } from "drizzle-orm";
import { Client } from "pg";
import { assertAppSecretsKeyring, AppSecretError } from "../src/server/app-secrets";
import { assertMasterKeyAvailable, KbsUnavailableError } from "../src/server/kbs/master-key";
import { dbErrorSummary } from "../src/server/db/error";
import { getUrlPolicy } from "../src/server/routing/url-policy";
import { convertRepositories } from "./convert-repositories";
import { PROVIDER_HOME_ENV_NAMES } from "../src/server/runtime/provider-home-env";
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

async function providerHomeSettings(client: Client) {
  const { rows } = await client.query<{ kind: "project" | "runtime"; id: string; name: string }>(
    `SELECT 'project' AS kind, p.id, setting.name
       FROM projects p
       CROSS JOIN LATERAL (
         SELECT name
         FROM unnest($2::text[]) AS names(name)
         WHERE (p.harness_settings #> '{opencode,env}') ? name
         UNION ALL
         SELECT 'sqlite_home' WHERE (p.harness_settings #> '{codex,native}') ? 'sqlite_home'
       ) setting
       UNION ALL
       SELECT 'runtime', r.id, s.name
       FROM secrets s
       JOIN runtimes r ON r.id = s.scope_id
       WHERE s.scope = 'runtime' AND s.name = ANY($1::text[])
       ORDER BY 1, 2, 3`,
    [
      PROVIDER_HOME_ENV_NAMES,
      PROVIDER_HOME_ENV_NAMES.filter(
        (name) =>
          name === "OPENCODE_DB" ||
          name === "OPENCODE_DISABLE_CHANNEL_DB" ||
          name === "XDG_DATA_HOME",
      ),
    ],
  );
  return rows;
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
    const config = { migrationsFolder };
    const files = readMigrationFiles(config);
    const backfill = files.findIndex((file) => file.name.endsWith("_backfill_agent_data_removals"));
    async function applyRemainingMigrations() {
      if (backfill < 0) {
        await migrate(files, db, config);
        return;
      }
      await migrate(files.slice(0, backfill), db, config);
      const applied = await client.query(
        "select 1 from drizzle.__drizzle_migrations where name=$1",
        [files[backfill]?.name],
      );
      const settings = applied.rowCount ? [] : await providerHomeSettings(client);
      const notices: string[] = [];
      const recordNotice = ({ message }: { message?: string }) => {
        if (
          message &&
          /^Agent data removal backfill: [0-9]+ unrecognized legacy owner records skipped$/.test(
            message,
          )
        )
          notices.push(message);
      };
      client.on("notice", recordNotice);
      try {
        await migrate(files.slice(0, backfill + 1), db, config);
      } finally {
        client.off("notice", recordNotice);
      }
      for (const notice of notices) console.log(notice);
      for (const { kind, id, name } of settings) {
        console.log(`Provider storage setting: ${kind} ${JSON.stringify(id)}: ${name}`);
      }
      if (backfill + 1 < files.length) await migrate(files, db, config);
    }

    const start = files.findIndex((file) => file.name.endsWith("_repository_owners"));
    if (start < 0) {
      if (!options.migrationsFolder) throw new MigrationRunnerError("Repository migration missing");
      await applyRemainingMigrations();
    } else {
      // The PAT enum must commit before use. Drizzle owns the entire journal.
      await migrate(files.slice(0, start), db, config);
      const end = files.findIndex((file) => file.name.endsWith("_remote_forge_seed_scopes"));
      if (end <= start) throw new MigrationRunnerError("Repository notifications missing");
      const applied = await client.query(
        "select 1 from drizzle.__drizzle_migrations where name=$1",
        [files[start]?.name],
      );
      if (!applied.rowCount) {
        await db.transaction(async (tx) => {
          const pending =
            await tx.execute(sql`select 1 from webhook_deliveries where status='claimed'
            or (status='failed' and retry_gave_up_at is null)
            or (recovery_claim_token is not null and recovery_claim_until > clock_timestamp()) limit 1`);
          if (pending.rows.length)
            throw new MigrationRunnerError("Drain webhook deliveries before migrating.");
          await migrate(files.slice(0, end), tx, config);
          await convertRepositories(tx);
          await migrate(files.slice(0, end + 1), tx, config);
        });
      }
      await applyRemainingMigrations();
    }
    await finalizeTaskAttachmentOrigins(client, () => {
      try {
        return getUrlPolicy();
      } catch {
        throw new MigrationRunnerError(
          "Attachment origin classification requires the app's UNC_PUBLIC_URL and UNC_ACCOUNT_SUBDOMAINS configuration",
        );
      }
    });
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
