import { access, cp, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { config as loadEnv } from "dotenv";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Client, Pool } from "pg";
import { sql } from "drizzle-orm";
import { appRelations, runtimes } from "../src/server/db/schema";
import type { AppDbOrTx } from "../src/server/runtime/session-authority";
import { assertAppSecretsKeyring, AppSecretError } from "../src/server/app-secrets";
import {
  backfillAppSecrets,
  detectLegacyAppSecrets,
  type AppSecretBackfillOptions,
} from "../src/server/app-secrets/backfill";
import {
  bindCredentialAccountTokens,
  CREDENTIAL_TOKEN_BINDING_CONTRACT_MIGRATION,
  CREDENTIAL_TOKEN_BINDING_EXPAND_MIGRATION,
  detectUnboundCredentialTokens,
  type CredentialTokenBindingOptions,
} from "../src/server/app-secrets/credential-accounts";
import {
  backfillLegacySecrets,
  hasUnboundSecrets,
  upgradeSecretBindings,
  legacySecretColumns,
  type BackfillOptions,
} from "../src/server/kbs/backfill";
import { assertMasterKeyAvailable, KbsUnavailableError } from "../src/server/kbs/master-key";
import { dbErrorSummary } from "../src/server/db/error";

import { captureValidationEntityPublication } from "../src/server/engine/validation-entity-publication";
import { deleteLockedRuntimes, lockRuntimeDeletion } from "../src/server/runtime/delete-runtimes";

import { withDispatchCollection } from "../src/server/scheduler/dispatch-collection";

const SCRIPT_CONNECT_TIMEOUT_MS = 10_000;
const SCRIPT_KEEPALIVE_DELAY_MS = 10_000;
const MIGRATION_QUERY_TIMEOUT_MS = 600_000;

export const KBS_EXPAND_MIGRATION = "20261016204720_local_kbs_secrets";
export const KBS_CONTRACT_MIGRATION = "20261016212429_sealed_secrets_contract";
export const APP_SECRETS_EXPAND_MIGRATION = "20261017173435_app_secrets_expand";
export const APP_SECRETS_CONTRACT_CHECKS_MIGRATION = "20261017173510_app_secrets_contract_checks";
export const APP_SECRETS_CONTRACT_MIGRATION = "20261017173558_app_secrets_contract";
export { CREDENTIAL_TOKEN_BINDING_CONTRACT_MIGRATION, CREDENTIAL_TOKEN_BINDING_EXPAND_MIGRATION };
export const RUNTIME_OWNERSHIP_BACKFILL_MIGRATION = "20261121083437_runtime_ownership_backfill";
export const RUNTIME_OWNERSHIP_CONTRACT_MIGRATION = "20261121083456_runtime_ownership_contract";
export const KBS_MIGRATION_LOCK = "7892274872137461";

class MigrationRunnerError extends Error {}

const SAFE_ERROR_NAMES: ReadonlySet<string> = new Set([
  "SecretBackfillError",
  "AppSecretBackfillError",
  "CredentialTokenBindingError",
]);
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
    error instanceof MigrationRunnerError ||
    (error instanceof Error && SAFE_ERROR_NAMES.has(error.name))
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
  backfill?: BackfillOptions;
  appSecretsBackfill?: AppSecretBackfillOptions;
  beforeAppSecretsContract?: () => Promise<void>;
  credentialTokenBinding?: CredentialTokenBindingOptions;
  beforeCredentialTokenContract?: () => Promise<void>;
  afterLock?: () => Promise<void>;
  beforeContract?: () => Promise<void>;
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

/** A dedicated session holds the advisory lock through expand, backfill and contract. */
export async function runMigrations(options: MigrationRunnerOptions = {}): Promise<void> {
  // Validate before even opening a connection or creating the migration journal.
  assertMasterKeyAvailable();
  assertAppSecretsKeyring();
  const databaseUrl = options.databaseUrl ?? process.env.DATABASE_URL;
  if (!databaseUrl) throw new MigrationRunnerError("DATABASE_URL is not set");
  const migrationsFolder =
    options.migrationsFolder ??
    resolve(dirname(fileURLToPath(import.meta.url)), "../drizzle/migrations");
  const stages: {
    expandMigration: string;
    contractMigration: string;
    detectLegacy: (tx: AppDbOrTx) => Promise<boolean>;
    backfill: (tx: AppDbOrTx) => Promise<void>;
    beforeContract?: () => Promise<void>;
  }[] = [
    {
      expandMigration: KBS_EXPAND_MIGRATION,
      contractMigration: KBS_CONTRACT_MIGRATION,
      detectLegacy: async (tx) => (await legacySecretColumns(tx)).size > 0,
      backfill: (tx) => backfillLegacySecrets(tx, options.backfill),
      beforeContract: options.beforeContract,
    },
    {
      expandMigration: APP_SECRETS_EXPAND_MIGRATION,
      contractMigration: APP_SECRETS_CONTRACT_MIGRATION,
      detectLegacy: detectLegacyAppSecrets,
      backfill: (tx) => backfillAppSecrets(tx, options.appSecretsBackfill),
      beforeContract: options.beforeAppSecretsContract,
    },
    {
      expandMigration: CREDENTIAL_TOKEN_BINDING_EXPAND_MIGRATION,
      contractMigration: CREDENTIAL_TOKEN_BINDING_CONTRACT_MIGRATION,
      detectLegacy: detectUnboundCredentialTokens,
      backfill: (tx) => bindCredentialAccountTokens(tx, options.credentialTokenBinding),
      beforeContract: options.beforeCredentialTokenContract,
    },
  ];
  const folders = (await readdir(migrationsFolder, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  for (const stage of stages) {
    if (!folders.includes(stage.expandMigration)) {
      throw new MigrationRunnerError(`The expand migration ${stage.expandMigration} is missing`);
    }
    try {
      await access(join(migrationsFolder, stage.contractMigration, "migration.sql"));
    } catch {
      throw new MigrationRunnerError(
        `The contract migration ${stage.contractMigration} is missing`,
      );
    }
  }

  const client = new Client({
    connectionTimeoutMillis: SCRIPT_CONNECT_TIMEOUT_MS,
    keepAlive: true,
    keepAliveInitialDelayMillis: SCRIPT_KEEPALIVE_DELAY_MS,
    query_timeout: MIGRATION_QUERY_TIMEOUT_MS,
    connectionString: databaseUrl,
    application_name: "unc-migrate",
  });
  const prefixes: string[] = [];
  let locked = false;
  try {
    await client.connect();
    await client.query("SET application_name = 'unc-migrate'");
    await client.query("SELECT pg_advisory_lock($1::bigint)", [KBS_MIGRATION_LOCK]);
    locked = true;
    await testLockBarrier();
    await options.afterLock?.();
    const db = drizzle({ client, relations: appRelations });
    const ownershipContractPending = await (async () => {
      if (!folders.includes(RUNTIME_OWNERSHIP_CONTRACT_MIGRATION)) return false;
      const {
        rows: [ledger],
      } = await client.query<{ exists: boolean }>(
        "SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS exists",
      );
      if (!ledger?.exists) return true;
      const {
        rows: [nameColumn],
      } = await client.query<{ exists: boolean }>(
        `SELECT EXISTS (
          SELECT FROM information_schema.columns
          WHERE table_schema = 'drizzle' AND table_name = '__drizzle_migrations' AND column_name = 'name'
        ) AS exists`,
      );
      if (!nameColumn?.exists) return true;
      const { rowCount } = await client.query(
        "SELECT 1 FROM drizzle.__drizzle_migrations WHERE name = $1",
        [RUNTIME_OWNERSHIP_CONTRACT_MIGRATION],
      );
      return rowCount === 0;
    })();
    let needsLegacyMaintenance = await db.transaction(hasUnboundSecrets);
    for (const stage of stages) {
      if (await db.transaction((tx) => stage.detectLegacy(tx))) {
        needsLegacyMaintenance = true;
        break;
      }
    }
    if (needsLegacyMaintenance || ownershipContractPending) {
      const active = await client.query<{ application_name: string; count: string }>(
        `SELECT application_name, count(*)::text AS count FROM pg_stat_activity
       WHERE datname = current_database() AND backend_type = 'client backend'
         AND pid <> pg_backend_pid() AND application_name <> 'unc-migrate'
       GROUP BY application_name ORDER BY application_name`,
      );
      if (active.rows.length > 0) {
        const count = active.rows.reduce((total, row) => total + Number(row.count), 0);
        const names = active.rows.map(
          (row) => `${JSON.stringify(row.application_name)}: ${row.count}`,
        );
        throw new MigrationRunnerError(
          `Close every client session on the app database before the ${needsLegacyMaintenance ? "sealed-secret" : "runtime ownership"} cutover: ${String(count)} client database session(s) connected; application_names: ${names.join(", ")}`,
        );
      }
    }
    for (const stage of stages) {
      const prefix = await mkdtemp(join(tmpdir(), "unc-secrets-expand-"));
      prefixes.push(prefix);
      for (const folder of folders.filter((name) => name <= stage.expandMigration)) {
        await cp(join(migrationsFolder, folder), join(prefix, folder), { recursive: true });
      }
      await migrate(db, { migrationsFolder: prefix });
      await db.transaction(async (tx) => {
        if (await stage.detectLegacy(tx)) await stage.backfill(tx);
      });
      await stage.beforeContract?.();
    }
    if (ownershipContractPending) {
      const prefix = await mkdtemp(join(tmpdir(), "unc-runtime-ownership-expand-"));
      prefixes.push(prefix);
      // Retirement runs current writers, which read every column later
      // migrations add. Apply everything but the contract first; Drizzle
      // records migrations by name, so the contract still applies afterwards.
      // Migrations after the contract must therefore not depend on it.
      for (const folder of folders.filter(
        (name) => name !== RUNTIME_OWNERSHIP_CONTRACT_MIGRATION,
      )) {
        await cp(join(migrationsFolder, folder), join(prefix, folder), { recursive: true });
      }
      await migrate(db, { migrationsFolder: prefix });
      // The advisory lock remains on the migration session while the normal
      // transaction wrapper settles validation owners and durable repair work.
      const pool = new Pool({
        connectionString: databaseUrl,
        application_name: "unc-migrate",
        max: 1,
        connectionTimeoutMillis: SCRIPT_CONNECT_TIMEOUT_MS,
        query_timeout: MIGRATION_QUERY_TIMEOUT_MS,
      });
      try {
        const retirementDb = withDispatchCollection(
          drizzle({ client: pool, relations: appRelations }),
        );
        await retirementDb.transaction(async (tx) => {
          const { rows } = await tx.execute<{ id: string }>(
            sql`SELECT id FROM ${runtimes} WHERE account_id IS NULL ORDER BY id`,
          );
          if (rows.length === 0) return;
          const locked = await lockRuntimeDeletion(
            tx,
            rows.map(({ id }) => id),
          );
          await deleteLockedRuntimes(tx, locked, captureValidationEntityPublication(tx));
        });
      } finally {
        await pool.end();
      }
    }
    await migrate(db, { migrationsFolder });
    await db.transaction(upgradeSecretBindings);
  } finally {
    try {
      if (locked) await client.query("SELECT pg_advisory_unlock($1::bigint)", [KBS_MIGRATION_LOCK]);
    } finally {
      await client.end();
      for (const prefix of prefixes) await rm(prefix, { recursive: true, force: true });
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
