#!/usr/bin/env node
/**
 * Runner for the real-PostgreSQL concurrency lane (`pnpm test:postgres-concurrency`).
 *
 * PGlite cannot prove a concurrency claim: it is one WASM backend behind one
 * connection with an exclusive mutex around `query()` and `transaction()`, so
 * `FOR UPDATE` never blocks and `SKIP LOCKED` never skips. Every genuine
 * lock/race/commit-order spec therefore lives in `tests/**\/*.postgres.test.ts`
 * and runs only here, against a real server.
 *
 * This script deliberately FAILS LOUDLY instead of skipping when the database
 * is missing or unusable — a lane that silently reports "0 tests, green" is
 * worse than no lane at all. Failures reach the terminal for that reason; the
 * run's full output goes to a log file the way `pnpm test` does.
 *
 * Arguments narrow the selection: each one is a spec file or a directory of
 * specs, relative to the package root, e.g.
 * `pnpm test:postgres-concurrency tests/concurrency/harness.postgres.test.ts`.
 * No arguments runs every spec. An argument that matches no spec, a flag, or
 * an empty selection fails before the database is touched.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import pg from "pg";
import { preflightServerProfile } from "./postgres-profile-server.mjs";
import { connectWhenReady } from "./postgres-concurrency-connect.mjs";
import { createRunId, dropRunDatabases, RUN_ID_ENV_VAR } from "./postgres-concurrency-cleanup.mjs";
import {
  collectSpecs,
  laneWorkers,
  parseWorkersSetting,
  partitionSpecs,
  selectSpecs,
} from "./postgres-concurrency-select.mjs";
import { childEnv, openTestLog } from "./test-log.mjs";

const ENV_VAR = "UNC_TEST_POSTGRES_URL";
// Scratch databases carry this run's id; only they are dropped after the lane.
const RUN_ID = createRunId();
const TESTS_DIR = path.join(process.cwd(), "tests");
// Vitest file workers. Unset, the lane sizes itself from the server's
// max_connections (about 100 clients per worker, at most 4), so a stock
// 100-connection server runs one worker. The lock specs still create
// independent sessions inside each file, so their transaction interleavings
// remain real whatever the worker count.
const WORKERS_ENV_VAR = "UNC_TEST_POSTGRES_WORKERS";
// Shuffles the order of the spec files with this seed, to
// surface module state one spec leaks into the next.
const SHUFFLE_ENV_VAR = "UNC_TEST_POSTGRES_SHUFFLE_SEED";
const VITEST_CONFIG = "vitest.postgres.config.mts";
// How long the preflight waits for a server that is still starting. A CI
// service container gets no readiness check before the job script runs.
const READY_WAIT_ENV_VAR = "UNC_TEST_POSTGRES_READY_WAIT_MS";
const READY_RETRY_INTERVAL_MS = 2_000;

const log = openTestLog("postgres-concurrency");

function die(message, hint) {
  log.alert(`\n[postgres-concurrency] FAILED: ${message}\n`);
  if (hint) log.alert(`\n${hint}\n`);
  log.alert("\n");
  finish(1);
}

/** The one exit path: close the log, then say where the rest of the run is. */
function finish(code) {
  log.close();
  process.stdout.write(`[postgres-concurrency] exit ${String(code)} — full output: ${log.path}\n`);
  process.exit(code);
}

function runChild(command, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, stdio: ["inherit", "pipe", "pipe"] });
    log.capture(child);
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
}

const SETUP_HINT = `To run this lane you need a real PostgreSQL with the pgvector extension
available. The image CI pins is pgvector/pgvector:pg18. Locally:

  docker run -d --name unc-pg-concurrency \\
    -e POSTGRES_USER=unc -e POSTGRES_PASSWORD=unc -e POSTGRES_DB=unc_test \\
    -p 55432:5432 pgvector/pgvector:pg18

  export ${ENV_VAR}='postgres://unc:unc@127.0.0.1:55432/unc_test'
  pnpm test:postgres-concurrency

The role must be able to CREATE DATABASE (the harness clones a schema template
into a throwaway database per spec) and CREATE EXTENSION vector.`;

/* ─────────────────────────── spec selection ─────────────────────────── */

// Before the preflight, so a mistyped path fails without waiting on the server
// and the migrations.
if (!fs.existsSync(TESTS_DIR)) {
  die(`tests directory not found at ${TESTS_DIR} — run this from the app/ package root.`);
}
let specs;
try {
  specs = selectSpecs(collectSpecs(TESTS_DIR, process.cwd()), process.argv.slice(2), process.cwd());
} catch (err) {
  die(err instanceof Error ? err.message : String(err));
}

let requestedWorkers;
try {
  requestedWorkers = parseWorkersSetting(process.env[WORKERS_ENV_VAR]);
} catch (err) {
  die(err instanceof Error ? err.message : String(err));
}
const shuffleSeed = process.env[SHUFFLE_ENV_VAR];
if (shuffleSeed !== undefined && !/^\d+$/.test(shuffleSeed)) {
  die(`${SHUFFLE_ENV_VAR} must be a non-negative integer, got "${shuffleSeed}".`);
}

/* ─────────────────────────────── preflight ─────────────────────────────── */

const url = process.env[ENV_VAR];
if (!url || url.trim().length === 0) {
  die(
    `${ENV_VAR} is not set — refusing to run the concurrency lane without a real database.`,
    SETUP_HINT,
  );
}

let parsed;
try {
  parsed = new URL(url);
} catch {
  die(`${ENV_VAR} is not a valid connection URL: ${url}`, SETUP_HINT);
}
if (!/^postgres(ql)?:$/.test(parsed.protocol)) {
  die(`${ENV_VAR} must be a postgres:// URL, got protocol "${parsed.protocol}".`, SETUP_HINT);
}

const readyWaitSetting = process.env[READY_WAIT_ENV_VAR] ?? "120000";
if (!/^\d+$/.test(readyWaitSetting)) {
  die(`${READY_WAIT_ENV_VAR} must be a non-negative integer, got "${readyWaitSetting}".`);
}

let client;
let maxConnections = 100;
let profileServerEnv = {};
try {
  client = await connectWhenReady(
    () => new pg.Client({ connectionString: url, connectionTimeoutMillis: 10_000 }),
    {
      deadlineMs: Number(readyWaitSetting),
      intervalMs: READY_RETRY_INTERVAL_MS,
      onRetry: (err, elapsedMs) => {
        const reason = err instanceof Error ? err.message : String(err);
        log.alert(
          `[postgres-concurrency] ${parsed.host} not ready after ${String(Math.round(elapsedMs / 1000))}s (${reason}), retrying\n`,
        );
      },
    },
  );
} catch (err) {
  die(
    `could not connect to ${parsed.host}${parsed.pathname} — ${err instanceof Error ? err.message : String(err)}`,
    SETUP_HINT,
  );
}

try {
  profileServerEnv = await preflightServerProfile(client, process.env, (message) =>
    log.alert(`[sql-profile] ${message}\n`),
  );
  const version = await client.query("SELECT current_setting('server_version') AS v");
  const connections = await client.query(
    "SELECT current_setting('max_connections')::int AS max_connections",
  );
  maxConnections = Number(connections.rows[0]?.max_connections);
  const resources = await client.query(`SELECT name, setting, unit FROM pg_settings
    WHERE name IN ('shared_buffers', 'work_mem', 'maintenance_work_mem',
      'max_parallel_workers_per_gather', 'jit', 'jit_above_cost', 'max_connections')
    ORDER BY name`);
  log.note(`[postgres-concurrency] resource settings ${JSON.stringify(resources.rows)}\n`);
  const vector = await client.query("SELECT 1 FROM pg_available_extensions WHERE name = 'vector'");
  if (vector.rowCount === 0) {
    die(
      "the pgvector extension is not available on this server. The app schema declares " +
        "vector columns and HNSW indexes, so the harness cannot apply it.",
      SETUP_HINT,
    );
  }
  const createdb = await client.query(
    "SELECT rolcreatedb OR rolsuper AS ok FROM pg_roles WHERE rolname = current_user",
  );
  if (createdb.rows[0]?.ok !== true) {
    die(
      `role "${parsed.username || "current_user"}" cannot CREATE DATABASE. The harness clones a ` +
        "schema template into a throwaway database per spec.",
      SETUP_HINT,
    );
  }

  log.note(
    `[postgres-concurrency] server ${String(version.rows[0]?.v)} at ${parsed.host}${parsed.pathname}` +
      ` · pgvector available · CREATE DATABASE ok · run ${RUN_ID}\n`,
  );
} finally {
  await client.end();
}

/* ───────────────────── app schema ───────────────────── */

// Some real-Postgres specs exercise production SQL and seed the app's real
// tables in the service database. Keep the checked-in command self-contained:
// a fresh local service and CI must bootstrap identically. The baseline
// migration creates the vector extension and text-search helpers, and drizzle's
// migration table makes this safe to run again against the same service.
log.note("[postgres-concurrency] applying app migrations\n");
let migration;
try {
  migration = await runChild("pnpm", ["db:migrate"], {
    env: childEnv({
      DATABASE_URL: url,
      LOCAL_KBS_MASTER_KEY: "12".repeat(32),
      APP_SECRETS_KEYRING: `test:${"34".repeat(32)}`,
    }),
  });
} catch (err) {
  die(`could not start pnpm db:migrate — ${err instanceof Error ? err.message : String(err)}`);
}
if (migration.signal || migration.code !== 0) {
  die(
    `pnpm db:migrate failed${migration.signal ? ` with signal ${migration.signal}` : ` with exit code ${String(migration.code)}`}.`,
    `The migration was run with DATABASE_URL from ${ENV_VAR}. Fix the migration error — it is in the log named below — before running the lane.`,
  );
}
log.note("[postgres-concurrency] app migrations are current\n");

/* ───────────────────────────── run the lane ───────────────────────────── */

const workers = laneWorkers({
  requested: requestedWorkers,
  maxConnections,
  cpus: os.availableParallelism(),
});
const projects = partitionSpecs(specs, (spec) => fs.readFileSync(spec, "utf8"));
log.note(`[postgres-concurrency] selected ${String(specs.length)} spec(s):\n`);
for (const spec of specs) log.note(`  ${spec}\n`);
log.note(
  `[postgres-concurrency] Vitest file workers: ${String(workers)}` +
    (requestedWorkers === undefined
      ? ` (sized from max_connections=${String(maxConnections)})`
      : ` (${WORKERS_ENV_VAR})`) +
    "; harness session pools: 1 client; control pools: 4 clients\n" +
    `[postgres-concurrency] ${VITEST_CONFIG}: ${String(projects.isolated.length)} isolated spec(s) ` +
    `(module mocks), ${String(projects.shared.length)} shared-module spec(s)` +
    (shuffleSeed === undefined ? "" : `, file order shuffled with seed ${shuffleSeed}`) +
    "\n",
);
const vitestArgs = ["vitest", "run", ...specs];
vitestArgs.splice(
  2,
  0,
  `--config=${VITEST_CONFIG}`,
  `--maxWorkers=${String(workers)}`,
  "--fileParallelism=true",
);
// The test-map schedule records this lane's per-test-file coverage too (see
// scripts/test-map-coverage.mjs), with the same flags test-app passes to vitest.
if (process.env.TEST_MAP_COVERAGE_OUT) {
  vitestArgs.splice(
    2,
    0,
    "--coverage.enabled",
    "--coverage.provider=custom",
    "--coverage.customProviderModule=scripts/test-map-coverage.mjs",
    "--coverage.include=src/**",
    `--coverage.reportsDirectory=${path.join(os.tmpdir(), "test-map-coverage")}`,
  );
  log.note(
    `[postgres-concurrency] recording test-map coverage to ${process.env.TEST_MAP_COVERAGE_OUT}\n`,
  );
}

let lane;
try {
  lane = await runChild("pnpm", ["exec", ...vitestArgs], {
    env: childEnv({
      // Turns a missing URL inside the worker into a hard error instead of a
      // skip, so this lane can never go green on zero executed assertions.
      UNC_REQUIRE_POSTGRES: "1",
      ...profileServerEnv,
      [RUN_ID_ENV_VAR]: RUN_ID,
      // Neither globalSetup is needed here, and both are expensive. No spec in
      // this lane touches PGlite. Specs that reach embedding code mock
      // `embedding/embed` with fixed vectors, so the model is never loaded.
      UNC_SKIP_PGLITE_TEMPLATE: "1",
      SKIP_EMBED_TESTS: "1",
    }),
  });
} catch (err) {
  die(`could not start Vitest — ${err instanceof Error ? err.message : String(err)}`);
}
const cleanup = new pg.Client({ connectionString: url, connectionTimeoutMillis: 10_000 });
try {
  await cleanup.connect();
  const dropped = await dropRunDatabases(cleanup, RUN_ID);
  if (dropped.length > 0)
    log.note(
      `[postgres-concurrency] dropped ${String(dropped.length)} scratch db(s) of run ${RUN_ID}\n`,
    );
} catch (err) {
  log.alert(
    `[postgres-concurrency] could not drop scratch databases of run ${RUN_ID}: ${err instanceof Error ? err.message : String(err)}\n`,
  );
} finally {
  await cleanup.end().catch(() => undefined);
}
finish(lane.signal ? 1 : (lane.code ?? 1));
