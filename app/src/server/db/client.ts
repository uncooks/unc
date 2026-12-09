import { withDispatchCollection } from "@/server/scheduler/dispatch-collection";
// Type only: `drizzle-orm/pglite` loads PGlite, which production installs omit.
import type { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { drizzle as drizzlePg } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { instrumentSqlClient } from "@/server/tracing/sql-attribution";
import { appRelations } from "./schema";

// Drizzle 1.x types a database by its relations, not by the raw schema object.
type Relations = typeof appRelations;

export type AppDb =
  | ReturnType<typeof drizzlePg<Relations>>
  | ReturnType<typeof drizzlePglite<Relations>>;

// Production caches live on globalThis so the singleton survives webpack
// module duplication: server.ts (tsx/native) and Next.js routes (webpack
// bundle) each get their own copy of this module, and Playwright E2E
// (E2E_DB=pglite) needs both copies to share the same in-memory DB.
// eslint-disable-next-line @typescript-eslint/no-restricted-types -- globalThis cast requires unknown
const g = globalThis as unknown as {
  __unc_testDbE2E?: AppDb | null;
  __unc_admissionPool?: Pool | null;
  __unc_admissionDb?: ReturnType<typeof drizzlePg<Relations>> | null;
  __unc_prodPool?: Pool | null;
  __unc_prodDb?: ReturnType<typeof drizzlePg<Relations>> | null;
};

// Vitest's test DB lives in a module-local slot (NOT on globalThis). Vitest
// runs files in parallel and reuses worker processes; with `isolate: true`
// each file gets its own module registry, so a module-local var is naturally
// per-file. Storing on globalThis would let parallel files clobber each
// other's `__unc_testDb` slot — causing handshakes to look up runtimes in a
// sibling file's PGlite, "DATABASE_URL is not set" errors when one file's
// teardown clears the slot mid-flight in another, and timeouts/flakes.
let vitestTestDb: AppDb | null = null;

export function setTestDb(db: AppDb | null): void {
  if (db) withDispatchCollection(db);
  if (process.env.E2E_DB === "pglite") {
    g.__unc_testDbE2E = db;
  } else {
    vitestTestDb = db;
  }
}

/**
 * Pool sizing and the two timeouts that keep a connection-starvation bug loud.
 *
 * node-postgres defaults `max` to 10 and `connectionTimeoutMillis` to 0 — wait
 * forever. Any code that opens a transaction and then awaits a *second* pooled
 * connection therefore wedges the whole process once `max` such blocks overlap:
 * every connection is held by a transaction queueing for one that will never
 * come free. Postgres can't arbitrate, because those holders are idle waiting on
 * the client rather than on a lock, so the deadlock detector sees no cycle.
 *
 * `connectionTimeoutMillis` turns that hang into a thrown acquisition error, and
 * `idle_in_transaction_session_timeout` (server-side, per connection) makes
 * Postgres drop any transaction left idle long enough to be pathological. Both
 * are backstops: the fix for a starvation bug is to pass `tx` down, never to
 * raise `max`.
 */
// Exceeds the longest transaction-local statement_timeout (retention: 300s).
const PG_QUERY_RESPONSE_TIMEOUT_MS = 330_000;
const POOL_MAX = 20;
const POOL_ACQUIRE_TIMEOUT_MS = 10_000;

export function getDb(): AppDb {
  return getPoolDb(false);
}

/** Isolated from ordinary queries so pool starvation cannot consume admission. */
export function getAdmissionDb(): AppDb {
  return getPoolDb(true);
}

function getPoolDb(admission: boolean): AppDb {
  if (vitestTestDb) return vitestTestDb;
  if (g.__unc_testDbE2E) return g.__unc_testDbE2E;
  if (process.env.E2E_DB === "pglite") {
    throw new Error(
      "E2E_DB=pglite but no in-memory DB is attached. " +
        "Node instrumentation must run first (see src/instrumentation.ts — not Edge).",
    );
  }
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error(
      "DATABASE_URL is not set. For Vitest, call setTestDb() with a PGlite-backed Drizzle instance. " +
        "For Playwright, run with E2E_DB=pglite or set DATABASE_URL.",
    );
  }
  const dbKey = admission ? "__unc_admissionDb" : "__unc_prodDb";
  const poolKey = admission ? "__unc_admissionPool" : "__unc_prodPool";
  if (!g[dbKey]) {
    const pool = new Pool({
      connectionString: url,
      query_timeout: PG_QUERY_RESPONSE_TIMEOUT_MS,
      application_name: admission ? "unc-admission" : "unc-app",
      max: admission ? 4 : POOL_MAX,
      connectionTimeoutMillis: admission ? 3000 : POOL_ACQUIRE_TIMEOUT_MS,
      options:
        "-c statement_timeout=30000 -c idle_in_transaction_session_timeout=30000 " +
        "-c client_connection_check_interval=5000 -c tcp_keepalives_idle=30 " +
        "-c tcp_keepalives_interval=10 -c tcp_keepalives_count=3",
      keepAlive: true,
      keepAliveInitialDelayMillis: 10_000,
    });
    pool.on("error", () => undefined);
    pool.on("connect", (client) => {
      instrumentSqlClient(client);
      client.on("error", (err) => {
        console.error("[db] pool client error:", err.message);
      });
    });
    g[poolKey] = pool;
    g[dbKey] = withDispatchCollection(drizzlePg({ client: pool, relations: appRelations }));
  }
  return g[dbKey];
}

export async function closeProdPool(): Promise<void> {
  if (g.__unc_admissionPool) {
    await g.__unc_admissionPool.end();
    g.__unc_admissionPool = null;
    g.__unc_admissionDb = null;
  }
  if (g.__unc_prodPool) {
    await g.__unc_prodPool.end();
    g.__unc_prodPool = null;
    g.__unc_prodDb = null;
  }
}
