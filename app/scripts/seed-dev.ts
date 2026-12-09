/**
 * Standalone dev seed entry (`pnpm db:seed`).
 *
 * Seeds the realistic dev dataset (user + org, projects, workflows, memories,
 * tasks, events) into whatever DB `getDb()` resolves — i.e. a real Postgres via
 * `DATABASE_URL`. For the in-memory PGlite dev server use `pnpm dev:pglite`
 * instead (which seeds in-process via instrumentation, since PGlite is per-process).
 */
import { closeProdPool, getDb } from "@/server/db/client";
import { DEV_USER_EMAIL, DEV_USER_PASSWORD, seedDevData } from "@/server/db/dev-seed";

async function main(): Promise<void> {
  if (!process.env.DATABASE_URL && process.env.E2E_DB !== "pglite") {
    throw new Error(
      "db:seed needs DATABASE_URL (a real Postgres). For the in-memory dev server, use `pnpm dev:pglite`.",
    );
  }
  await seedDevData(getDb());
  console.log(`[db:seed] done — sign in as ${DEV_USER_EMAIL} / ${DEV_USER_PASSWORD}`);
  await closeProdPool();
}

main().catch((err) => {
  console.error("[db:seed] failed:", err);
  process.exitCode = 1;
});
