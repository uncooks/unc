import { assertMasterKeyAvailable } from "@/server/kbs/master-key";
import fs from "node:fs";
import path from "node:path";
import type { PGlite } from "@electric-sql/pglite";
import { resetAuthForTests } from "@/server/auth/auth";
import { setTestDb } from "@/server/db/client";
import { appRelations } from "@/server/db/schema";
import { resetServerEnvCache } from "@/env/server";

// Use globalThis so the singleton survives webpack module duplication
// (same reason as client.ts — see comment there).
// eslint-disable-next-line @typescript-eslint/no-restricted-types -- globalThis cast requires unknown
const g = globalThis as unknown as {
  __unc_pgliteInstance?: PGlite | null;
  __unc_e2eBootstrapPromise?: Promise<void> | null;
};

const STMT_BREAK = /-->\s*statement-breakpoint\s*\n?/g;

/** Await before any code path calls `getDb()` with `E2E_DB=pglite`. */
export function ensureE2ePgliteBeforeDb(): Promise<void> {
  if (process.env.E2E_DB !== "pglite") {
    return Promise.resolve();
  }
  g.__unc_e2eBootstrapPromise ??= bootstrapE2ePgliteIfEnabled();
  return g.__unc_e2eBootstrapPromise;
}

/** Apply Drizzle-generated `*.sql` (statement-breakpoint separated) without drizzle-kit / migrator (Next bundler-safe). */
async function applySqlMigrations(pglite: PGlite, migrationsFolder: string): Promise<void> {
  // Drizzle 1.x stores one folder per migration (`<timestamp>_<name>/migration.sql`)
  // instead of flat files, and the timestamp prefix makes folder order the apply
  // order. A walk applies the baseline and every later migration.
  const files = fs
    .readdirSync(migrationsFolder, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .map((name) => path.join(migrationsFolder, name, "migration.sql"))
    .filter((full) => fs.existsSync(full));
  if (files.length === 0) {
    throw new Error(`No migration folders in ${migrationsFolder}`);
  }
  for (const full of files) {
    const body = fs.readFileSync(full, "utf8");
    const chunks = body
      .split(STMT_BREAK)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    await pglite.exec("BEGIN");
    try {
      for (const sql of chunks) {
        await pglite.exec(sql);
      }
      await pglite.exec("COMMIT");
    } catch (error) {
      await pglite.exec("ROLLBACK");
      throw error;
    }
  }
}

/**
 * When `E2E_DB=pglite` (Playwright / CI), attach an in-memory DB before any request
 * touches `getDb()`. Idempotent per process. Only import this from Node-only code
 * (`instrumentation-node.ts`).
 */
export async function bootstrapE2ePgliteIfEnabled(): Promise<void> {
  if (process.env.E2E_DB !== "pglite") {
    return;
  }
  if (g.__unc_pgliteInstance) {
    return;
  }

  assertMasterKeyAvailable();
  resetServerEnvCache();

  try {
    // PGlite is a dev dependency: the production image installs without it, and
    // every production route imports this module. Only these dynamic imports,
    // reached under E2E_DB=pglite, load it.
    const [{ PGlite }, { vector }, { drizzle }] = await Promise.all([
      // oxlint-disable-next-line unc/no-runtime-dynamic-import -- PGlite is available only in the E2E install.
      import("@electric-sql/pglite"),
      // oxlint-disable-next-line unc/no-runtime-dynamic-import -- The PGlite vector extension is available only in the E2E install.
      import("@electric-sql/pglite-pgvector"),
      // oxlint-disable-next-line unc/no-runtime-dynamic-import -- Use the PGlite driver only in E2E; it depends on an E2E-only package.
      import("drizzle-orm/pglite"),
    ]);
    // Register `vector` at construction so the baseline migration's pgvector
    // DDL (CREATE EXTENSION, vector columns, HNSW index) can execute under PGlite.
    g.__unc_pgliteInstance = new PGlite({ extensions: { vector } });

    const migrationsFolder =
      process.env.E2E_MIGRATIONS_FOLDER ?? path.join(process.cwd(), "drizzle", "migrations");
    // Turbopack skips this call when tracing. Unannotated, the env-dependent path traces the whole project.
    if (!fs.existsSync(/* turbopackIgnore: true */ migrationsFolder)) {
      throw new Error(
        `E2E migrations folder not found: ${migrationsFolder}. Run drizzle-kit generate or set E2E_MIGRATIONS_FOLDER.`,
      );
    }
    await applySqlMigrations(g.__unc_pgliteInstance, migrationsFolder);

    // setTestDb attaches the dispatch collection.
    setTestDb(drizzle({ client: g.__unc_pgliteInstance, relations: appRelations }));
    resetAuthForTests();
  } catch (cause) {
    if (g.__unc_pgliteInstance) {
      try {
        await g.__unc_pgliteInstance.close();
      } catch {
        /* ignore close errors during failed bootstrap */
      }
    }
    g.__unc_pgliteInstance = null;
    setTestDb(null);
    resetAuthForTests();
    const message = cause instanceof Error ? cause.message : String(cause);
    throw new Error(`E2E PGlite bootstrap failed: ${message}`, { cause });
  }
}
