import {
  AGENT_EXECUTION_STATUS_SQL,
  TASK_EFFECT_KIND_STATE_STATISTICS_SQL,
  LOOP_SEED_INVALIDATION_SQL,
  TEXT_SEARCH_BOOTSTRAP_SQL,
} from "./db-bootstrap-sql";
import {
  PostgresAdminQueue,
  postgresCaseGuard,
  trackOwnedPostgresPool,
  registerPostgresFileCleanup,
} from "./postgres-pool-ownership";
import { sqlProfileFixture } from "./sql-profile/context";
import { capturePostgresServerStats } from "./sql-profile/postgres-server";
import { withDispatchCollection } from "@/server/scheduler/dispatch-collection";
import { flushBackgroundWork } from "@/server/engine/background";
/**
 * Real-PostgreSQL test harness — the ONLY lane in this repo that can prove a
 * concurrency claim.
 *
 * PGlite (`tests/helpers/db.ts`) is a single WASM Postgres backend behind a
 * single connection, and `@electric-sql/pglite@0.4.6` wraps BOTH `query()` and
 * `transaction()` in one exclusive mutex (`_runExclusiveTransaction`). So on
 * PGlite:
 *   - `FOR UPDATE` never blocks (there is no second session to block against),
 *   - `SKIP LOCKED` never skips (no row is ever locked by anyone else),
 *   - two "concurrent" `db.transaction()` calls are queued by that JS mutex,
 *     never interleaved, so any ordering they exhibit is the mutex's, not the
 *     database's.
 *
 * Every genuine lock/race/commit-order claim therefore belongs in a
 * `*.postgres.test.ts` spec built on this harness.
 *
 * Run the lane with `pnpm test:postgres-concurrency` (which preflights the
 * connection and FAILS — never silently skips — when it is unusable).
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Pool, type PoolClient, type PoolConfig, type QueryResultRow } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { pushSchema } from "drizzle-kit/api-postgres";
import { describe, expect } from "vitest";
import { sql } from "drizzle-orm";
import type { Tx } from "@/server/task-state/tx";
import { must } from "./assert";
import * as schemaModule from "@/server/db/schema";
import { appRelations } from "@/server/db/schema";
import type { AppDb } from "@/server/db/client";

/**
 * Exactly what `drizzle(pool, { schema })` returns, including the `$client`
 * intersection. Spelling it `NodePgDatabase<typeof appRelations>` drops `$client`,
 * and production code branches on `"$client" in dbOrTx` to tell an `AppDb` from
 * a transaction handle — a session typed without it silently takes the Tx path.
 */
export type PostgresTestDb = ReturnType<typeof drizzle<typeof appRelations, Pool>>;

/** Env var carrying the base connection string for the real-Postgres lane. */
export const POSTGRES_URL_ENV = "UNC_TEST_POSTGRES_URL";

/**
 * Set by `scripts/postgres-concurrency.mjs`. When it is present a missing/blank
 * URL is a hard error rather than a skip: the whole point of the dedicated lane
 * is that it can never silently no-op.
 */
export const REQUIRE_POSTGRES_ENV = "UNC_REQUIRE_POSTGRES";

export function postgresTestUrl(): string | undefined {
  const url = process.env[POSTGRES_URL_ENV];
  return url && url.length > 0 ? url : undefined;
}

/**
 * `describe` for a real-Postgres spec.
 *
 * `pnpm test` excludes these specs. Run through another config without
 * `UNC_TEST_POSTGRES_URL`, the suite skips. Throws instead of skipping when
 * invoked through the dedicated lane, so a misconfigured CI job fails loudly
 * rather than reporting a green run of zero assertions.
 */
export function describePostgres(name: string, fn: () => void): void {
  const url = postgresTestUrl();
  if (!url && process.env[REQUIRE_POSTGRES_ENV]) {
    throw new Error(
      `${REQUIRE_POSTGRES_ENV} is set but ${POSTGRES_URL_ENV} is missing — the ` +
        "real-Postgres lane must never skip. Run `pnpm test:postgres-concurrency`.",
    );
  }
  describe.skipIf(!url)(name, fn);
}

/* ───────────────────────────── naming ───────────────────────────── */

/** Prefix for every throwaway database this harness creates. */
export const SCRATCH_DB_PREFIX = "unc_pgtest_";
/** Prefix for the cached, schema-fingerprinted template database. */
export const TEMPLATE_DB_PREFIX = "unc_pgtest_tpl_";
/**
 * The lane runner passes its run id so it can drop exactly this run's scratch
 * databases afterwards; a direct Vitest invocation gets a per-process id.
 */
const RUN_ID = process.env.UNC_TEST_POSTGRES_RUN_ID ?? `r${randomBytes(4).toString("hex")}`;
if (!/^r[a-z0-9]{1,15}$/.test(RUN_ID)) throw new Error(`invalid lane run id: ${RUN_ID}`);

/** Every scratch database of this run, including spec-owned ones, starts with this. */
export function scratchDatabasePrefix(): string {
  return `${SCRATCH_DB_PREFIX}${RUN_ID}_`;
}

/**
 * Fingerprint of `schema.ts` and the bootstrap SQL, embedded in the template
 * database name so a schema or bootstrap edit can never be served by a stale
 * template. Cheaper and more reliable than trying to diff the applied DDL.
 */
export function appSchemaFingerprint(): string {
  const source = fs.readFileSync(
    path.join(process.cwd(), "src", "server", "db", "schema.ts"),
    "utf8",
  );
  return createHash("sha256")
    .update(source)
    .update(TEXT_SEARCH_BOOTSTRAP_SQL)
    .update(LOOP_SEED_INVALIDATION_SQL)
    .update(AGENT_EXECUTION_STATUS_SQL)
    .update(TASK_EFFECT_KIND_STATE_STATISTICS_SQL)
    .digest("hex")
    .slice(0, 12);
}

export function templateDatabaseName(): string {
  return `${TEMPLATE_DB_PREFIX}${appSchemaFingerprint()}`;
}

let scratchCounter = 0;

function scratchDatabaseName(label: string): string {
  scratchCounter += 1;
  const slug = label
    .replace(/[^a-z0-9]+/gi, "_")
    .toLowerCase()
    .slice(0, 12);
  const salt = Math.trunc(performance.now() * 1000) % 1_000_000;
  return `${scratchDatabasePrefix()}${slug}_${String(process.pid)}_${String(scratchCounter)}_${String(salt)}`;
}

/** Postgres identifiers are interpolated, never parameterized — quote them. */
function quoteIdent(name: string): string {
  if (!/^[a-z_][a-z0-9_$]*$/.test(name)) {
    throw new Error(`refusing to interpolate unsafe identifier: ${name}`);
  }
  return `"${name}"`;
}

export function withDatabase(url: string, database: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  return parsed.toString();
}

export function databaseOf(url: string): string {
  return new URL(url).pathname.replace(/^\//, "") || "postgres";
}

/* ───────────────────────────── barriers ───────────────────────────── */

export interface Barrier {
  /** Resolves once `release()` is called. */
  readonly wait: Promise<void>;
  release(): void;
}

/** A one-shot gate for holding a transaction open at a chosen point. */
export function barrier(): Barrier {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}

interface FixtureSqlOwnership {
  taskId: string;
  projectId?: string;
  version?: number;
}

export interface ObservedPostgresQuery {
  /** Opt-in bindings for fixture query attribution or EXPLAIN. */
  parameters?: QueryParam[];
  /** Opt-in scalar ownership only; never database row bodies. */
  fixtureOwnership?: FixtureSqlOwnership;
  sql: string;
  kind: "begin" | "commit" | "rollback" | "savepoint" | "release" | "statement";
  client: number;
  transaction: number | null;
  issuedAt: number;
  backendPid?: number;
  dispatchedAt?: number;
  completedAt?: number;
  error?: string;
  /** SQLSTATE from the driver, independent of localized error text. */
  errorCode?: string;
  /** Caller-supplied attribution read when the driver call is issued (see `label`). */
  label?: string;
  /** Caller-supplied classification read when the driver call is issued (see `tag`). */
  tag?: string;
  /** Driver `rowCount` once the call completes (promise or callback form); absent until then or on error. */
  rowCount?: number | null;
}

/** A completed short claim and its enclosing transaction's rollback. */
export function rolledBackSkip(
  queries: readonly ObservedPostgresQuery[],
  matches: (sql: string) => boolean,
) {
  return queries.find(
    (probe) =>
      probe.rowCount === 0 &&
      probe.transaction !== null &&
      /skip locked/i.test(probe.sql) &&
      matches(probe.sql) &&
      queries.some(
        (q) =>
          q.transaction === probe.transaction &&
          q.kind === "rollback" &&
          q.completedAt !== undefined,
      ),
  );
}

export interface PostgresDriverObservation {
  type: "query-start" | "query-end" | "checkout-start" | "checkout-end" | "release";
  at: number;
  total: number;
  idle: number;
  waiting: number;
  query?: ObservedPostgresQuery;
  checkout?: {
    issuedAt: number;
    acquiredAt?: number;
    label?: string;
    backendPid?: number;
    error?: string;
  };
  backendPid?: number;
}

const instrumentedPostgresPools = new WeakSet<Pool>();

/**
 * Wrap existing and future clients before observing the workload. Pool.query uses the same
 * client.query as checked-out transactions, so each driver call is charged once.
 * Disable recording around fixture writes and use a separate pool for observers.
 */
/* oxlint-disable typescript/no-restricted-types, typescript/unbound-method -- transparent driver overload forwarding and exact method restoration require dynamic values and unbound originals. */
export function instrumentPostgresPool(
  pool: Pool,
  options: {
    latencyMs?: number;
    captureParameters?: (sql: string) => boolean | readonly number[];
    captureFixtureOwnership?: (
      query: ObservedPostgresQuery,
      rows: readonly unknown[],
    ) => FixtureSqlOwnership | undefined;
    /** Continuous measurement, independent of budget start/reset/stop boundaries. */
    observe?: (event: PostgresDriverObservation) => void;
    /** Runs synchronously at each recorded driver call and checkout; tags its record. */
    label?: () => string | undefined;
    /** Runs synchronously at each recorded driver call; an orthogonal tag beside `label`. */
    tag?: (sql: string) => string | undefined;
  } = {},
) {
  if (instrumentedPostgresPools.has(pool)) throw new Error("pool is already instrumented");
  const latencyMs = options.latencyMs ?? 0;
  if (!Number.isFinite(latencyMs) || latencyMs < 0) throw new Error("invalid query latency");
  const queries: ObservedPostgresQuery[] = [];
  const checkouts: {
    issuedAt: number;
    acquiredAt?: number;
    label?: string;
    backendPid?: number;
    error?: string;
  }[] = [];
  const label = options.label;
  const tag = options.tag;
  let recording = false;
  const emit = (event: Omit<PostgresDriverObservation, "at" | "total" | "idle" | "waiting">) => {
    options.observe?.({
      ...event,
      at: performance.now(),
      total: pool.totalCount,
      idle: pool.idleCount,
      waiting: pool.waitingCount,
    });
  };
  const backendPid = (client: PoolClient) => {
    const pid: unknown = Reflect.get(client, "processID");
    return typeof pid === "number" ? pid : undefined;
  };
  // Keep the original unbound methods so restore/reinstall preserves driver identity.
  const originalConnect = pool.connect;
  pool.connect = new Proxy(originalConnect, {
    // eslint-disable-next-line @typescript-eslint/no-restricted-types -- transparent pg callback/promise forwarding.
    apply(target, receiver: Pool, args: unknown[]) {
      const checkout: (typeof checkouts)[number] = {
        issuedAt: performance.now(),
        label: label?.(),
      };
      if (recording) checkouts.push(checkout);
      emit({ type: "checkout-start", checkout });
      const finish = (error: unknown, client?: PoolClient) => {
        checkout.acquiredAt = performance.now();
        checkout.backendPid = client ? backendPid(client) : undefined;
        if (error) checkout.error = error instanceof Error ? error.message : JSON.stringify(error);
        emit({ type: "checkout-end", checkout });
      };
      const callback = args.at(-1);
      if (typeof callback === "function") {
        // pg-pool may hand off a busy client in the releasing operation's context.
        // Queries dispatched by this callback belong to the checkout requester.
        args[args.length - 1] = AsyncLocalStorage.bind(
          (error: Error | undefined, client: PoolClient | undefined, release: unknown) => {
            finish(error, client);
            return Reflect.apply(callback, receiver, [error, client, release]) as unknown;
          },
        );
        return Reflect.apply(target, receiver, args) as undefined;
      }
      return (Reflect.apply(target, receiver, args) as Promise<PoolClient>).then(
        (client) => {
          finish(undefined, client);
          return client;
        },
        (error: unknown) => {
          finish(error);
          throw error;
        },
      );
    },
  });
  const originals = new Map<PoolClient, PoolClient["query"]>();
  const onRelease = (_error: Error | undefined, client: PoolClient) => {
    emit({ type: "release", backendPid: backendPid(client) });
  };
  pool.on("release", onRelease);
  let clientSequence = 0;
  let transactionSequence = 0;
  const instrument = (client: PoolClient) => {
    if (originals.has(client)) return;
    originals.set(client, client.query);
    const clientId = ++clientSequence;
    let transaction: number | null = null;
    client.query = new Proxy(client.query.bind(client), {
      // eslint-disable-next-line @typescript-eslint/no-restricted-types -- pg has callback, promise and config query overloads.
      apply(target, receiver: PoolClient, args: unknown[]) {
        const input = args[0];
        const sql =
          typeof input === "string"
            ? input
            : input &&
                typeof input === "object" &&
                "text" in input &&
                typeof input.text === "string"
              ? input.text
              : "";
        const command = sql.trimStart().split(/\s+/, 1)[0]?.toLowerCase();
        const kind =
          command === "begin" ||
          command === "commit" ||
          command === "rollback" ||
          command === "savepoint" ||
          command === "release"
            ? command
            : "statement";
        if (kind === "begin") transaction = ++transactionSequence;
        const queryTag = recording ? tag?.(sql) : undefined;
        const parameterSelection =
          recording || options.observe ? options.captureParameters?.(sql) : undefined;
        const record: ObservedPostgresQuery | null =
          recording || options.observe
            ? {
                sql,
                ...(parameterSelection
                  ? {
                      parameters: (Array.isArray(args[1]) ? args[1] : []).map(
                        (value: unknown, index: number) => {
                          if (
                            Array.isArray(parameterSelection) &&
                            !parameterSelection.includes(index)
                          )
                            return null;
                          if (
                            value === null ||
                            typeof value === "string" ||
                            typeof value === "number" ||
                            typeof value === "boolean" ||
                            value instanceof Date ||
                            (Array.isArray(value) &&
                              value.every(
                                (item: unknown): item is string => typeof item === "string",
                              ))
                          )
                            return value;
                          throw new Error(
                            "fixture binding capture requires scalars or text arrays",
                          );
                        },
                      ),
                    }
                  : {}),
                kind,
                client: clientId,
                backendPid: backendPid(client),
                transaction,
                issuedAt: performance.now(),
                label: label?.(),
                ...(queryTag !== undefined ? { tag: queryTag } : {}),
              }
            : null;
        if (record && recording) queries.push(record);
        if (record) emit({ type: "query-start", query: record });
        const finishQuery = (error?: unknown) => {
          if (!record) return;
          record.completedAt = performance.now();
          if (error) {
            record.error = error instanceof Error ? error.message : JSON.stringify(error);
            if (error instanceof Error) record.errorCode = pgErrorInfo(error).code;
          }
          emit({ type: "query-end", query: record });
        };
        const captureOwnership = (value: { rows?: unknown } | undefined) => {
          if (record && options.captureFixtureOwnership && Array.isArray(value?.rows))
            record.fixtureOwnership = options.captureFixtureOwnership(record, value.rows);
        };
        const last = args.at(-1);
        if (record && typeof last === "function")
          args[args.length - 1] = (
            error: Error | null,
            value: { rowCount?: number | null; rows?: unknown } | undefined,
          ) => {
            if (!error) captureOwnership(value);
            finishQuery(error);
            if (!error) record.rowCount = value?.rowCount ?? null;
            Reflect.apply(last, receiver, [error, value]);
          };
        const observe = <T>(result: T): T => {
          if (record && result instanceof Promise)
            result.then(
              (value: { rowCount?: number | null; rows?: unknown } | undefined) => {
                record.rowCount = value?.rowCount ?? null;
                captureOwnership(value);
                finishQuery();
              },
              (error: unknown) => {
                finishQuery(error);
              },
            );
          return result;
        };
        if (
          kind === "commit" ||
          (kind === "rollback" && !/^rollback\s+to\b/i.test(sql.trimStart()))
        )
          transaction = null;
        const dispatch = () => {
          if (record) record.dispatchedAt = performance.now();
          try {
            return Reflect.apply(target, receiver, args) as object | undefined;
          } catch (error) {
            finishQuery(error);
            throw error;
          }
        };
        if (latencyMs === 0) return observe(dispatch());
        const callback = args.at(-1);
        if (typeof callback === "function") {
          setTimeout(() => {
            try {
              dispatch();
            } catch (error) {
              Reflect.apply(callback, receiver, [
                error instanceof Error ? error : new Error(String(error)),
              ]);
            }
          }, latencyMs);
          return undefined;
        }
        return new Promise((resolve, reject) => {
          setTimeout(() => {
            try {
              resolve(observe(dispatch()));
            } catch (error) {
              reject(error instanceof Error ? error : new Error(String(error)));
            }
          }, latencyMs);
        });
      },
    });
  };
  instrumentedPostgresPools.add(pool);
  pool.on("connect", instrument);
  const connected: unknown = Reflect.get(pool, "_clients");
  if (Array.isArray(connected)) for (const client of connected as PoolClient[]) instrument(client);
  return {
    queries,
    checkouts,
    restore() {
      recording = false;
      pool.connect = originalConnect;
      pool.off("connect", instrument);
      pool.off("release", onRelease);
      for (const [client, query] of originals) client.query = query;
      originals.clear();
      instrumentedPostgresPools.delete(pool);
    },
    start() {
      queries.length = 0;
      checkouts.length = 0;
      recording = true;
    },
    stop() {
      recording = false;
    },
  };
}
/* oxlint-enable typescript/no-restricted-types, typescript/unbound-method */

/**
 * Keep a transaction open after it owns its selected rows.
 * returnedKey selects ingest results while ProviderOp dispatch transactions continue.
 */
export function gateBeforeCommit(
  session: PostgresSession,
  claimedIds: string[] = [],
  returnedKey?: string,
) {
  const entered = barrier();
  const released = barrier();
  const db = new Proxy(session.db, {
    get(source, property, receiver): AppDb[keyof AppDb] {
      if (property !== "transaction")
        return Reflect.get(source, property, receiver) as AppDb[keyof AppDb];
      return <T>(body: (tx: never) => Promise<T>): Promise<T> =>
        session.db.transaction(async (tx) => {
          const result = await body(tx as never);
          if (returnedKey && (!result || typeof result !== "object" || !(returnedKey in result)))
            return result;
          if (Array.isArray(result)) {
            for (const row of result as object[]) {
              if ("id" in row && typeof row.id === "string") claimedIds.push(row.id);
            }
          }
          entered.release();
          await released.wait;
          return result;
        });
    },
  }) as AppDb;
  return {
    db,
    entered: entered.wait,
    release: () => {
      released.release();
    },
  };
}

/**
 * Postgres error fields, unwrapped from however the driver/ORM nested them.
 *
 * Drizzle wraps driver errors in `DrizzleQueryError` and puts the original `pg`
 * error on `.cause`, so a naive `(err as {code?: string}).code` reads
 * `undefined` and a "recovers from 23505" assertion silently passes against the
 * wrong thing. Part 2's unique-violation recovery specs all go through here.
 */
export interface PgErrorInfo {
  code?: string;
  constraint?: string;
  message: string;
}

/** Shape the `pg` driver decorates its errors with, possibly nested under `cause`. */
interface PgErrorLike {
  code?: string;
  constraint?: string;
  cause?: PgErrorLike;
}

export function pgErrorInfo(err: Error): PgErrorInfo {
  let current: PgErrorLike | undefined = err as PgErrorLike;
  for (let depth = 0; depth < 8 && current !== undefined; depth += 1) {
    if (typeof current.code === "string") {
      return {
        code: current.code,
        ...(typeof current.constraint === "string" ? { constraint: current.constraint } : {}),
        message: err.message,
      };
    }
    current = current.cause;
  }
  return { message: err.message };
}

export type SettleState = "pending" | "fulfilled" | "rejected";

/** Values this harness ever binds into a parameterized statement. */
export type QueryParam = string | number | boolean | Date | readonly string[] | null;

/**
 * Observe whether a promise has settled, without awaiting it.
 *
 * Deliberately drains the macrotask queue once (`setImmediate`) rather than
 * sleeping: this is used to assert "the blocked statement has still not
 * returned", and a sleep-based version would make the assertion a timing race.
 * Pair it with `waitUntilBlocked`, which is the positive proof.
 */
export async function settleState<T>(promise: Promise<T>): Promise<SettleState> {
  const pending = Symbol("pending");
  const raced = await Promise.race([
    promise.then(
      () => "fulfilled" as const,
      () => "rejected" as const,
    ),
    new Promise<typeof pending>((resolve) => {
      setImmediate(() => {
        resolve(pending);
      });
    }),
  ]);
  return raced === pending ? "pending" : raced;
}

/**
 * Prove no transaction holds `session`'s only connection right now.
 *
 * A session pool has exactly one connection, so a Drizzle transaction that is
 * still open keeps it checked out and this `SELECT 1` queues behind it. Call it
 * while code under test is parked on an external wait (a runtime ACK, a Slack
 * reply) to prove the wait sits outside every transaction. Throws after
 * `timeoutMs`; the queued probe then runs once the holder lets go.
 */
export async function assertSessionConnectionFree(
  session: PostgresSession,
  { timeoutMs = 2_000 }: { timeoutMs?: number } = {},
): Promise<void> {
  const probe = session.query("SELECT 1");
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => {
      resolve("timeout");
    }, timeoutMs);
  });
  try {
    if ((await Promise.race([probe, timedOut])) === "timeout") {
      probe.catch(() => undefined);
      throw new Error(
        `session "${session.name}" connection stayed checked out for ${String(timeoutMs)}ms: ` +
          "a transaction is open across the external wait",
      );
    }
  } finally {
    clearTimeout(timer);
  }
}

/* ───────────────────────────── sessions ───────────────────────────── */

export interface PostgresSession {
  /** Human label used in failure messages. */
  readonly name: string;
  /** Stable pg_stat_activity identity across this session pool's backend replacements. */
  readonly applicationName: string;
  /** Most recently connected backend PID; read after the holder acquires its lock. */
  readonly pid: number;
  /** Drizzle handle bound to this session's single-backend pool. */
  readonly db: PostgresTestDb;
  /** Raw parameterized query on this session's connection. */
  query<T extends QueryResultRow>(sql: string, params?: QueryParam[]): Promise<T[]>;
  end(): Promise<void>;
}

export interface WaitUntilBlockedOptions {
  timeoutMs?: number;
  /** Fail promptly if this operation settles before its session blocks. */
  // oxlint-disable-next-line typescript/no-restricted-types -- the lock probe observes settlement, not the operation's value.
  operation?: Promise<unknown>;
}

export interface PostgresTestEnv {
  /** Connection string every session in this env uses. */
  readonly url: string;
  /** Throwaway database name, or the base database when in `ddl` mode. */
  readonly database: string;
  /** Throwaway schema name in `ddl` mode; `"public"` in `app` mode. */
  readonly schema: string;

  /**
   * Declare an independent actor. Its max=1 pool connects on first query;
   * eager:true connects immediately for upfront PID/idle-backend proofs.
   * Actors never share pools and can genuinely block on each other's locks.
   *
   * A session acquired in a case, including its `beforeEach`, ends after that
   * case's own cleanup. Acquire a session that several cases share in
   * `beforeAll`; it stays open until `destroy()`.
   */
  session(
    name: string,
    options?: { onQuery?: (query: string) => void; eager?: boolean },
  ): Promise<PostgresSession>;

  /**
   * Read through a connection that belongs to NO session, so it can only ever
   * observe committed data. Use this for final assertions — a read on the
   * writing session's own connection would happily see its uncommitted rows and
   * fake a passing test.
   */
  readCommitted<T extends QueryResultRow>(sql: string, params?: QueryParam[]): Promise<T[]>;

  /**
   * Block until `session` is genuinely waiting on a lock held by another
   * backend, and return the blocking pids. Throws with a diagnostic dump on
   * timeout. This is the positive proof of blocking — never assert it with a
   * sleep.
   */
  waitUntilBlocked(session: PostgresSession, opts?: WaitUntilBlockedOptions): Promise<number[]>;

  /**
   * Block until every waiter reaches `holder` in the `pg_blocking_pids` wait-for
   * graph, directly or through other backends. Each poll reads the graph for the
   * whole database in one query. Use it when several waiters contend for one
   * lock: PostgreSQL queues later waiters behind the first waiter's tuple lock,
   * so only one of them names the holder directly. Throws with each waiter's
   * blocker chain and a `pg_stat_activity` dump on timeout.
   */
  waitUntilBlockedBy(
    waiters: readonly PostgresSession[],
    holder: PostgresSession,
    opts?: { timeoutMs?: number },
  ): Promise<void>;

  /** Assert `session` is NOT waiting on any lock right now. */
  assertNotBlocked(session: PostgresSession): Promise<void>;

  /**
   * A multi-connection pool for code under test that needs a production-like
   * pool (`setTestDb`). It follows the lifetime rule of `session()`: a case's
   * pool closes with the case, a shared one in `destroy()`, which waits for
   * every socket to close before dropping the database.
   */
  pool(max: number): Pool;

  /**
   * End every session and pool except `keep`, then wait until each of their
   * backends has exited. An idle backend may hold its cumulative statistics for
   * up to 60 s; exit flushes them before the backend leaves the proc array, so
   * `pg_stat_*` deltas read afterwards count only the kept backends' work.
   */
  retireBackends(keep: readonly PostgresSession[]): Promise<void>;

  /**
   * Ends every session and pool still open, then drops the throwaway
   * database/schema. Close errors a finished case already reported are not
   * reported again.
   */
  destroy(): Promise<void>;
}

export type SchemaSpec =
  /** Hand-rolled DDL in a throwaway schema of the base database — fast. */
  | { kind: "ddl"; sql: string }
  /** The real app schema (pushSchema + pgvector) in a throwaway database. */
  | { kind: "app" };

export interface CreatePostgresTestEnvOptions {
  /** Short label used in the generated database/schema name. */
  label: string;
  schema: SchemaSpec;
  /**
   * Harness self-test only: the template database name and the bootstrap that
   * builds it for `{ kind: "app" }`. Defaults to `templateDatabaseName()` and
   * the app schema push.
   */
  templateBuild?: TemplateBuild;
}

export interface TemplateBuild {
  name: string;
  /** Isolate custom-template lock witnesses from other file workers. */
  applicationName?: string;
  bootstrap: (connectionString: string) => Promise<void>;
}

function requireUrl(): string {
  const url = postgresTestUrl();
  if (!url) {
    throw new Error(
      `${POSTGRES_URL_ENV} is not set. The real-Postgres lane needs a live database; ` +
        "run `pnpm test:postgres-concurrency`.",
    );
  }
  return url;
}

/** Run every teardown step in order, retaining the original errors. */
export async function runPostgresCleanup(steps: (() => void | Promise<void>)[]): Promise<void> {
  const errors: Error[] = [];
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      errors.push(error instanceof Error ? error : new Error(String(error)));
    }
  }
  if (errors.length > 0) throw new AggregateError(errors, "PostgreSQL cleanup failed");
}

/** Register before the first query; Pool.end() alone does not await client sockets. */
export function trackPostgresPoolClosure(
  pool: Pool,
  { timeoutMs = 5_000 }: { timeoutMs?: number } = {},
): () => Promise<void> {
  // pg-pool emits connect only after startup. Its own connection timeout also
  // destroys sockets that cannot reach that event, before our drain deadline.
  pool.options.connectionTimeoutMillis = Math.min(
    pool.options.connectionTimeoutMillis === 0
      ? 3_000
      : (pool.options.connectionTimeoutMillis ?? 3_000),
    Math.max(1, Math.floor(timeoutMs * 0.6)),
  );
  const clients = new Map<PoolClient, { name: string; checkedOut: boolean; ended: boolean }>();
  const closed: Promise<void>[] = [];
  const errors: Error[] = [];
  // Retain listeners even on clients detached from the pool during socket close.
  pool.on("error", (error) => errors.push(error));
  pool.on("connect", (client) => {
    const pid =
      "processID" in client && typeof client.processID === "number" ? client.processID : "unknown";
    const state = {
      name: `client ${String(clients.size + 1)} (pid ${String(pid)})`,
      checkedOut: false,
      ended: false,
    };
    clients.set(client, state);
    closed.push(
      new Promise<void>((resolve) =>
        client.once("end", () => {
          state.ended = true;
          resolve();
        }),
      ),
    );
    client.on("error", (error) => errors.push(error));
  });
  pool.on("acquire", (client) => {
    const state = clients.get(client);
    if (state) state.checkedOut = true;
  });
  pool.on("release", (_error, client) => {
    const state = clients.get(client);
    if (state) state.checkedOut = false;
  });
  let closing: Promise<void> | undefined;
  return () => {
    closing ??= (async () => {
      let phase = "Pool.end()";
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          const open = [...clients].filter(([, state]) => !state.ended);
          const details = open.map(
            ([, state]) =>
              `${state.name}: ${state.checkedOut ? "checked out; " : ""}never emitted end`,
          );
          const timeout = new Error(
            `PostgreSQL pool shutdown timed out after ${String(timeoutMs)}ms during ${phase}; open clients: ${details.join(", ") || "none (pool shutdown pending)"}`,
          );
          errors.push(timeout);
          for (const [client] of open) {
            try {
              client.connection.stream.destroy();
              // The checkout owner releases after its query rejects. Releasing
              // here races pg-pool's query callback and double-releases clients.
            } catch (error) {
              errors.push(error instanceof Error ? error : new Error(String(error)));
            }
          }
          reject(timeout);
        }, timeoutMs);
      });
      try {
        await Promise.race([
          (async () => {
            // Specs can deliberately end a pool to exercise rejected checkouts.
            if (!pool.ended) await pool.end();
            phase = "client end events";
            await Promise.all(closed);
          })(),
          deadline,
        ]);
      } catch (error) {
        const failure = error instanceof Error ? error : new Error(String(error));
        if (!errors.includes(failure)) errors.push(failure);
      } finally {
        clearTimeout(timer);
      }
      if (errors.length > 0)
        throw new AggregateError(
          errors,
          `PostgreSQL pool client errors: ${errors.map((error) => error.message).join("; ")}`,
        );
    })();
    return closing;
  };
}

function fileOwner(): string {
  return expect.getState().testPath ?? "direct-postgres-harness";
}

const poolClosures = new WeakMap<Pool, () => Promise<void>>();
const activePoolClosures = new Map<Pool, { owner: string; close: () => Promise<void> }>();
const environmentClosures = new Map<() => Promise<void>, string>();
const pendingCreations = new Map<string, Set<Promise<PostgresTestEnv>>>();
const ownedPoolReports: { owner: string; report: ReturnType<typeof trackOwnedPostgresPool> }[] = [];

function makePool(config: PoolConfig, category?: string, owner = fileOwner()): Pool {
  registerPostgresFileCleanup(closePostgresFilePools, owner);
  const pool = new Pool(config);
  const close = trackPostgresPoolClosure(pool);
  const owned = category ? trackOwnedPostgresPool(pool, category) : undefined;
  if (owned) ownedPoolReports.push({ owner, report: owned });
  let closing: Promise<void> | undefined;
  const drain = () =>
    (closing ??= runPostgresCleanup([
      close,
      () => {
        owned?.assert();
        return Promise.resolve();
      },
    ]).finally(() => {
      activePoolClosures.delete(pool);
    }));
  poolClosures.set(pool, drain);
  activePoolClosures.set(pool, { owner, close: drain });
  return pool;
}

export function closePool(pool: Pool): Promise<void> {
  const close = poolClosures.get(pool);
  if (!close) throw new Error("PostgreSQL pool closure must be tracked before use");
  return close();
}

/** At most one backend per session; query errors can cause a replacement connection. */
function sessionPoolConfig(connectionString: string, searchPath: string | null): PoolConfig {
  return {
    connectionString,
    max: 1,
    // The pool remains single-backend. Lock inspection resolves its current
    // pid by the session's unique application_name, so a replacement backend
    // after FORCE cleanup cannot leave the harness polling a stale pid.
    idleTimeoutMillis: 0,
    ...(searchPath === null ? {} : { options: `-c search_path=${searchPath}` }),
  };
}

/* ───────────────────── app-schema template database ───────────────────── */

// One advisory-lock key for template creation, so parallel vitest worker forks
// build it at most once between them instead of racing `CREATE DATABASE`.
const TEMPLATE_LOCK_KEY = 728_411_903;

async function bootstrapAppSchema(connectionString: string): Promise<void> {
  const pool = makePool({ connectionString, max: 1 });
  try {
    // Same migration-defined bootstrap the PGlite template performs before
    // pushSchema (see tests/helpers/pglite-template.ts): the vector extension
    // backs the embedding columns/HNSW indexes and `TEXT_SEARCH_BOOTSTRAP_SQL`
    // backs the generated tsvector columns and the chat expression index.
    // Without both, pushSchema's CREATE TABLE statements fail.
    await pool.query("CREATE EXTENSION IF NOT EXISTS vector");
    await pool.query(TEXT_SEARCH_BOOTSTRAP_SQL);
    const db = withDispatchCollection(drizzle({ client: pool, relations: appRelations }));
    const { apply } = await pushSchema(schemaModule, db);
    await apply();
    await pool.query(LOOP_SEED_INVALIDATION_SQL);
    await pool.query(AGENT_EXECUTION_STATUS_SQL);
    await pool.query(TASK_EFFECT_KIND_STATE_STATISTICS_SQL);
  } finally {
    // MUST be closed before the caller uses this database as a CREATE DATABASE
    // template: Postgres refuses to copy a database that has live connections.
    await closePool(pool);
  }
}

async function ensureTemplateDatabase(
  client: PoolClient,
  baseUrl: string,
  build: TemplateBuild = { name: templateDatabaseName(), bootstrap: bootstrapAppSchema },
): Promise<string> {
  const template = build.name;
  // The advisory lock belongs to one backend session, so every statement up to
  // the unlock runs on one checked-out client. Through `admin.query` the pool
  // would close its idle backend while `bootstrapAppSchema` works on another
  // pool (pg's 10s `idleTimeoutMillis`), which releases the lock mid-build and
  // lets a second fork build the same template; one RENAME then fails with
  // 42P04. A checked-out client is never reaped for idleness.
  {
    await client.query("SELECT pg_advisory_lock($1)", [TEMPLATE_LOCK_KEY]);
    try {
      const existing = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [
        template,
      ]);
      if (existing.rowCount === 0) {
        // Build into a staging name and RENAME on success. A crash mid-pushSchema
        // then leaves an obviously-namespaced half-built database behind instead
        // of poisoning every later run with a silently incomplete template.
        const staging = `${template}_building_${String(process.pid)}`;
        await client.query(`DROP DATABASE IF EXISTS ${quoteIdent(staging)} WITH (FORCE)`);
        await client.query(`CREATE DATABASE ${quoteIdent(staging)}`);
        await build.bootstrap(withDatabase(baseUrl, staging));
        await client.query(
          `ALTER DATABASE ${quoteIdent(staging)} RENAME TO ${quoteIdent(template)}`,
        );
      }
    } finally {
      await client.query("SELECT pg_advisory_unlock($1)", [TEMPLATE_LOCK_KEY]);
    }
  }
  return template;
}

/**
 * `CREATE DATABASE ... TEMPLATE ...` fails with 55006 while any other backend
 * is connected to the template. Nothing in this harness holds such a connection,
 * but a concurrent worker fork can be mid-`ensureTemplateDatabase`, so retry.
 */
export async function createFromTemplate(
  admin: Pick<PoolClient, "query">,
  name: string,
  template: string,
  onRetry?: () => void,
): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await admin.query(`CREATE DATABASE ${quoteIdent(name)} TEMPLATE ${quoteIdent(template)}`);
      return;
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code !== "55006" || attempt >= 20) throw err;
      onRetry?.();
      await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
    }
  }
}

const fileAdmins = new Map<string, PostgresAdminQueue>();
let ordinaryTemplateBuild: TemplateBuild | undefined;
const filesClosing = new Set<string>();

/** Test seam exercises ordinary admission without changing custom-template ownership. */
export function setOrdinaryPostgresTemplateBuild(build?: TemplateBuild): void {
  ordinaryTemplateBuild = build;
}

function newAdmin(
  baseUrl: string,
  custom: boolean,
  owner: string,
  applicationName?: string,
): PostgresAdminQueue {
  const pool = makePool(
    {
      connectionString: baseUrl,
      max: 1,
      idleTimeoutMillis: 0,
      application_name: applicationName ?? (custom ? "unc-template-admin" : "unc-file-admin"),
    },
    custom ? "custom-template-admin" : "admin",
    owner,
  );
  return new PostgresAdminQueue(pool, () => closePool(pool));
}

export function postgresOwnedPoolSnapshot() {
  return ownedPoolReports.map(({ report }) => report.snapshot());
}

export function postgresAdministrationSnapshot() {
  return [...fileAdmins.values()].map((admin) => admin.snapshot());
}

export async function closePostgresFilePools(file = fileOwner()): Promise<void> {
  filesClosing.add(file);
  // A create registers its environment only after administrative work finishes.
  // Keep administration available through settlement and the resulting drops.
  const creations = await Promise.allSettled([...(pendingCreations.get(file) ?? [])]);
  const failedCreations = creations.filter((result) => result.status === "rejected");
  const adminEntries = [...fileAdmins].filter(([key]) => key.startsWith(`${file}\0`));
  const admins = adminEntries.map(([, admin]) => admin);
  const abandoned = [...environmentClosures].filter(([, owner]) => owner === file);
  const reports = ownedPoolReports
    .filter(({ owner }) => owner === file)
    .map(({ report }) => report);
  ordinaryTemplateBuild = undefined;
  try {
    await runPostgresCleanup([
      () => {
        if (failedCreations.length)
          throw new AggregateError(
            failedCreations.map((result) =>
              result.reason instanceof Error ? result.reason : new Error(String(result.reason)),
            ),
            "PostgreSQL admitted environment creation failed",
          );
      },
      ...abandoned.map(([close]) => close),
      // Snapshot after environment destruction: includes pools whose setup never returned an env.
      async () => {
        await runPostgresCleanup(
          [...activePoolClosures.values()]
            .filter(({ owner }) => owner === file)
            // Administration is drained after pending creates/drops, through its queue.
            .filter(
              ({ close }) =>
                !admins.some((admin) => poolClosures.get(admin.pool as Pool) === close),
            )
            .map(({ close }) => close),
        );
      },
      ...admins.map((admin) => () => admin.close()),
      () => {
        if (abandoned.length)
          throw new Error(
            `PostgreSQL file cleanup drained ${String(abandoned.length)} abandoned environment(s)`,
          );
        return Promise.resolve();
      },
    ]);
  } finally {
    if (process.env.UNC_TEST_POSTGRES_CONNECTION_REPORT === "1")
      process.stdout.write(
        `[postgres-pools] ${JSON.stringify({ file, pools: reports.map((p) => p.snapshot()), administration: admins.map((a) => a.snapshot()) })}\n`,
      );
    for (const [key] of adminEntries) fileAdmins.delete(key);
    filesClosing.delete(file);
    for (let i = ownedPoolReports.length - 1; i >= 0; i--)
      if (ownedPoolReports[i]?.owner === file) ownedPoolReports.splice(i, 1);
  }
}

/* ───────────────────────────── the env ───────────────────────────── */

export const createPostgresTestEnv = sqlProfileFixture(
  "createPostgresTestEnv",
  admitPostgresTestEnv,
);

function admitPostgresTestEnv(opts: CreatePostgresTestEnvOptions): Promise<PostgresTestEnv> {
  const owner = fileOwner();
  if (filesClosing.has(owner))
    return Promise.reject(new Error("PostgreSQL file pools are closing"));
  registerPostgresFileCleanup(closePostgresFilePools, owner);
  const pending = pendingCreations.get(owner) ?? new Set<Promise<PostgresTestEnv>>();
  // Return the tracked promise so unobserved failures remain caller rejections.
  const creation: Promise<PostgresTestEnv> = createPostgresTestEnvImpl(opts, owner).finally(() => {
    pending.delete(creation);
    if (pending.size === 0) pendingCreations.delete(owner);
  });
  pending.add(creation);
  pendingCreations.set(owner, pending);
  return creation;
}

async function createPostgresTestEnvImpl(
  opts: CreatePostgresTestEnvOptions,
  owner: string,
): Promise<PostgresTestEnv> {
  const adminKey = `${owner}\0${requireUrl()}`;
  const baseUrl = requireUrl();
  const custom = opts.templateBuild !== undefined;
  const fileAdmin = fileAdmins.get(adminKey) ?? newAdmin(baseUrl, false, owner);
  fileAdmins.set(adminKey, fileAdmin);
  // A custom template is built on its own backend, which ends with the creation;
  // the file's administration drops the environment later.
  const creator = custom
    ? newAdmin(baseUrl, true, owner, opts.templateBuild?.applicationName)
    : fileAdmin;

  const isApp = opts.schema.kind === "app";
  const scratchName = scratchDatabaseName(opts.label);
  const sessionUrl = isApp ? withDatabase(baseUrl, scratchName) : baseUrl;
  const schemaName = isApp ? "public" : scratchName;
  const state = { created: false };
  const create = () =>
    creator.run(async (admin) => {
      if (isApp) {
        const template = await ensureTemplateDatabase(
          admin,
          baseUrl,
          opts.templateBuild ?? ordinaryTemplateBuild,
        );
        await createFromTemplate(admin, scratchName, template, () => {
          creator.retry();
        });
        state.created = true;
      } else {
        await admin.query(`CREATE SCHEMA ${quoteIdent(scratchName)}`);
        state.created = true;
        const ddl = opts.schema.kind === "ddl" ? opts.schema.sql : "";
        if (ddl.trim().length > 0) {
          const setup = makePool(sessionPoolConfig(baseUrl, scratchName), undefined, owner);
          try {
            await setup.query(ddl);
          } finally {
            await closePool(setup);
          }
        }
      }
    });
  const drop = () =>
    fileAdmin.run(async (admin) => {
      if (isApp) {
        await capturePostgresServerStats(admin, scratchName);
        await admin.query(`DROP DATABASE IF EXISTS ${quoteIdent(scratchName)} WITH (FORCE)`);
      } else {
        await admin.query(`DROP SCHEMA IF EXISTS ${quoteIdent(scratchName)} CASCADE`);
      }
    });

  // No caller or file cleanup knows the scratch object yet, so any failure here,
  // including one while closing the creating backend, drops it.
  const failures: Error[] = [];
  const attempt = async (step: () => Promise<void>) => {
    try {
      await step();
    } catch (error) {
      failures.push(error instanceof Error ? error : new Error(String(error)));
    }
  };
  await attempt(create);
  if (custom) await attempt(() => creator.close());
  if (failures.length > 0 && state.created) await attempt(drop);
  if (failures.length > 1)
    throw new AggregateError(
      failures,
      `PostgreSQL environment creation failed: ${failures.map((error) => error.message).join("; ")}`,
    );
  if (failures[0]) throw failures[0];

  const searchPath = isApp ? null : scratchName;
  const sessions: PostgresSession[] = [];
  let destruction: Promise<void> | undefined;
  // Numbered synchronously, before the first await. Taking the number from
  // `sessions.length` handed the same `application_name` to every session of a
  // `Promise.all([env.session(...), env.session(...)])`, and `pg_blocking_pids`
  // is looked up by that name.
  let sessionSeq = 0;
  // Control connections belong to no session, so a read through them can only
  // see committed data and a `pg_blocking_pids` poll can run while every
  // session connection is busy waiting.
  const control = makePool(
    { ...sessionPoolConfig(sessionUrl, searchPath), max: 4 },
    undefined,
    owner,
  );
  const sessionPids = new WeakMap<PostgresSession, number>();
  // Every backend pid a session or env pool ever connected, for retirement.
  const backendPids = new WeakMap<PostgresSession | Pool, Set<number>>();
  function trackBackendPids(target: PostgresSession | Pool, pool: Pool): void {
    const pids = new Set<number>();
    backendPids.set(target, pids);
    pool.on("connect", (client) => {
      if ("processID" in client && typeof client.processID === "number") pids.add(client.processID);
    });
  }
  const endedSessions = new WeakSet<PostgresSession>();
  const pools: Pool[] = [];
  // Handles whose case already closed them and reported the outcome.
  const closedByCase = new WeakSet<PostgresSession | Pool>();
  function closeWithCase(target: PostgresSession | Pool, close: () => Promise<void>): void {
    postgresCaseGuard().register({
      flush: flushBackgroundWork,
      close: () => {
        // The case destroyed the environment itself, which closed and reported this handle.
        if (destruction)
          return destruction.then(
            () => undefined,
            () => undefined,
          );
        closedByCase.add(target);
        return close();
      },
    });
  }
  closeWithCase(control, () => closePool(control));

  function pool(max: number): Pool {
    const pool = makePool(
      {
        connectionString: sessionUrl,
        max,
        idleTimeoutMillis: 0,
        ...(searchPath === null ? {} : { options: `-c search_path=${searchPath}` }),
      },
      "env.pool",
      owner,
    );
    trackBackendPids(pool, pool);
    pools.push(pool);
    closeWithCase(pool, () => closePool(pool));
    return pool;
  }

  async function session(
    name: string,
    options: { onQuery?: (query: string) => void; eager?: boolean } = {},
  ): Promise<PostgresSession> {
    sessionSeq += 1;
    const applicationName = `unc_pgtest_${scratchName.slice(-32)}_${String(sessionSeq)}`;
    let sessionPool: Pool | undefined;
    let sessionDb: PostgresTestDb | undefined;
    let ending: Promise<void> | undefined;
    function getPool(): Pool {
      if (endedSessions.has(entry)) throw new Error(`session "${name}" is closed`);
      if (!sessionPool) {
        sessionPool = makePool(
          {
            ...sessionPoolConfig(sessionUrl, searchPath),
            application_name: applicationName,
          },
          undefined,
          owner,
        );
        sessionPool.on("connect", (client) => {
          // BackendKeyData is available before pg-pool hands out the client.
          const pid = "processID" in client ? client.processID : undefined;
          if (typeof pid !== "number")
            throw new Error(`could not resolve backend pid for session ${name}`);
          sessionPids.set(entry, pid);
        });
        trackBackendPids(entry, sessionPool);
      }
      return sessionPool;
    }
    const entry: PostgresSession = {
      name,
      applicationName,
      get pid() {
        const pid = sessionPids.get(entry);
        if (pid === undefined)
          throw new Error(`session "${name}" has no backend; issue a query or use eager: true`);
        return pid;
      },
      get db() {
        const pool = getPool();
        return (sessionDb ??= withDispatchCollection(
          drizzle({
            client: pool,
            relations: appRelations,
            logger: options.onQuery
              ? {
                  logQuery(query) {
                    options.onQuery?.(query);
                  },
                }
              : undefined,
          }),
        ));
      },
      async query<T extends QueryResultRow>(sql: string, params?: QueryParam[]) {
        return (await getPool().query<T>(sql, params)).rows;
      },
      end() {
        endedSessions.add(entry);
        return (ending ??= sessionPool ? closePool(sessionPool) : Promise.resolve());
      },
    };
    sessions.push(entry);
    closeWithCase(entry, () => entry.end());
    if (options.eager) {
      const client = await getPool().connect();
      client.release();
    }
    return entry;
  }

  async function blockingPids(target: PostgresSession): Promise<number[]> {
    // Freeze the expectation before pg_stat_activity takes its snapshot. A lazy
    // connection can finish startup while this control query is in flight.
    const pidAtSnapshot = sessionPids.get(target);
    const rows = await control.query<{ pid: number; pids: number[] }>(
      `SELECT pid, pg_blocking_pids(pid) AS pids
         FROM pg_stat_activity
        WHERE datname = current_database()
          AND application_name = $1`,
      [target.applicationName],
    );
    // The backend this session checked out, when it is still the one connected.
    // A pool that reconnected shows up under the same name with a new pid.
    const row =
      rows.rows.find((candidate) => candidate.pid === sessionPids.get(target)) ?? rows.rows[0];
    if (!row) {
      if (!endedSessions.has(target) && pidAtSnapshot === undefined) return [];
      throw new Error(
        `session "${target.name}" backend is no longer present ` +
          `(last connected pid ${String(sessionPids.get(target) ?? "not connected")}, application_name ${target.applicationName})`,
      );
    }
    return row.pids;
  }

  async function activityDump(): Promise<string> {
    const activity = await control.query<{
      pid: number;
      state: string | null;
      wait_event_type: string | null;
      wait_event: string | null;
      query: string | null;
    }>(
      `SELECT pid, state, wait_event_type, wait_event, query
         FROM pg_stat_activity
        WHERE datname = current_database()
        ORDER BY pid`,
    );
    return activity.rows
      .map(
        (r) =>
          `  pid=${String(r.pid)} state=${r.state ?? "-"} ` +
          `wait=${r.wait_event_type ?? "-"}/${r.wait_event ?? "-"} ` +
          `query=${(r.query ?? "").replace(/\s+/g, " ").slice(0, 120)}`,
      )
      .join("\n");
  }

  async function waitUntilBlocked(
    target: PostgresSession,
    { timeoutMs = 10_000, operation }: WaitUntilBlockedOptions = {},
  ): Promise<number[]> {
    let assertPending: (() => never) | undefined;
    void operation?.then(
      () => {
        assertPending = () => {
          throw new Error(`session "${target.name}" operation completed before blocking`);
        };
      },
      // oxlint-disable-next-line typescript/no-restricted-types -- preserve any rejection reason without changing the observed failure.
      (error: unknown) => {
        assertPending = () => {
          throw error;
        };
      },
    );
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      assertPending?.();
      const pids = await blockingPids(target);
      assertPending?.();
      if (pids.length > 0) return pids;
      if (Date.now() >= deadline) {
        throw new Error(
          `session "${target.name}" (pid ${String(sessionPids.get(target) ?? "not connected")}) was not blocked on any lock ` +
            `within ${String(timeoutMs)}ms. pg_stat_activity:\n` +
            (await activityDump()),
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  async function waitUntilBlockedBy(
    waiters: readonly PostgresSession[],
    holder: PostgresSession,
    { timeoutMs = 10_000 }: { timeoutMs?: number } = {},
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      // pg_blocking_pids reads lock state per pid, so one poll can mix moments;
      // the next poll retries until the held lock leaves a stable chain.
      const rows = await control.query<{ pid: number; app: string; pids: number[] }>(
        `SELECT pid, application_name AS app, pg_blocking_pids(pid) AS pids
           FROM pg_stat_activity
          WHERE datname = current_database()`,
      );
      const backendPid = (target: PostgresSession) =>
        (
          rows.rows.find((r) => r.pid === sessionPids.get(target)) ??
          rows.rows.find((r) => r.app === target.applicationName)
        )?.pid ?? sessionPids.get(target);
      const edges = new Map(rows.rows.map((r) => [r.pid, r.pids]));
      const holderPid = backendPid(holder);
      const reaches = (start: number | undefined) => {
        if (start === undefined || holderPid === undefined) return false;
        const seen = new Set<number>();
        const queue = [...(edges.get(start) ?? [])];
        for (let pid = queue.shift(); pid !== undefined; pid = queue.shift()) {
          if (pid === holderPid) return true;
          if (seen.has(pid)) continue;
          seen.add(pid);
          queue.push(...(edges.get(pid) ?? []));
        }
        return false;
      };
      const stuck = waiters.filter((waiter) => !reaches(backendPid(waiter)));
      if (stuck.length === 0) return;
      if (Date.now() >= deadline) {
        const graph = waiters
          .map(
            (waiter) =>
              `  "${waiter.name}" pid=${String(backendPid(waiter))} ` +
              `blocked by [${(edges.get(backendPid(waiter) ?? -1) ?? []).join(", ")}]`,
          )
          .join("\n");
        throw new Error(
          `session(s) ${stuck.map((w) => `"${w.name}"`).join(", ")} did not wait on ` +
            `"${holder.name}" (pid ${String(holderPid)}) within ${String(timeoutMs)}ms.\n` +
            `wait-for graph:\n${graph}\npg_stat_activity:\n${await activityDump()}`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  async function assertNotBlocked(target: PostgresSession): Promise<void> {
    const pids = await blockingPids(target);
    if (pids.length > 0) {
      throw new Error(
        `session "${target.name}" (pid ${String(sessionPids.get(target) ?? "not connected")}) is unexpectedly blocked by ` +
          `pid(s) ${pids.join(", ")}`,
      );
    }
  }

  async function readCommitted<T extends QueryResultRow>(
    sql: string,
    params?: QueryParam[],
  ): Promise<T[]> {
    const res = await control.query<T>(sql, params);
    return res.rows;
  }

  async function retireBackends(keep: readonly PostgresSession[]): Promise<void> {
    const kept = new Set(keep);
    const retired = [...sessions.filter((entry) => !kept.has(entry)), ...pools];
    const pids = retired.flatMap((target) => [...(backendPids.get(target) ?? [])]);
    await Promise.all(
      retired
        .filter((target) => !closedByCase.has(target))
        .map((target) => (target instanceof Pool ? closePool(target) : target.end())),
    );
    if (pids.length === 0) return;
    // A closed socket only starts the server-side exit. pg_terminate_backend's
    // timeout waits until the proc array no longer has the pid, which happens
    // after exit flushes statistics; an already gone pid returns false at once.
    await control.query("SELECT pg_terminate_backend(pid, 10000) FROM unnest($1::int[]) AS pid", [
      pids,
    ]);
    const survivors = await control.query<{ pid: number }>(
      "SELECT pid FROM pg_stat_activity WHERE pid = ANY($1::int[])",
      [pids],
    );
    if (survivors.rows.length > 0)
      throw new Error(
        `retired backend(s) ${survivors.rows.map((row) => String(row.pid)).join(", ")} did not exit`,
      );
  }

  const destroyOnce = sqlProfileFixture(
    "destroyPostgresTestEnv",
    async function destroy(): Promise<void> {
      // Close every session and pool before deleting its scratch database or schema.
      await runPostgresCleanup([
        async () => {
          const results = await Promise.allSettled([
            ...sessions
              .filter((session) => !closedByCase.has(session))
              .map((session) => session.end()),
            ...[control, ...pools].filter((pool) => !closedByCase.has(pool)).map(closePool),
          ]);
          const failures = results.filter((result) => result.status === "rejected");
          if (failures.length)
            throw new AggregateError(
              failures.map((result) =>
                result.reason instanceof Error ? result.reason : new Error(String(result.reason)),
              ),
              "PostgreSQL resource closure failed",
            );
        },
        drop,
      ]);
    },
  );

  function destroy(): Promise<void> {
    return (destruction ??= destroyOnce().finally(() => {
      environmentClosures.delete(destroy);
    }));
  }
  environmentClosures.set(destroy, owner);

  return {
    url: sessionUrl,
    database: isApp ? scratchName : databaseOf(baseUrl),
    schema: schemaName,
    session,
    readCommitted,
    waitUntilBlocked,
    waitUntilBlockedBy,
    assertNotBlocked,
    pool,
    retireBackends,
    destroy,
  };
}

/** Transaction-local SQL clock for lease validation. */
export async function withProviderLeaseClock<T>(
  tx: Tx,
  at: string,
  run: () => Promise<T>,
): Promise<T> {
  const before = await tx.execute<{ path: string }>(
    sql`SELECT current_setting('search_path') AS path`,
  );
  await tx.execute(sql`CREATE SCHEMA provider_lease_test_clock`);
  await tx.execute(sql`
    CREATE FUNCTION provider_lease_test_clock.clock_timestamp() RETURNS timestamptz LANGUAGE SQL AS
    $$ SELECT current_setting('unc.test_provider_clock')::timestamptz $$
  `);
  try {
    await tx.execute(sql`SELECT set_config('unc.test_provider_clock', ${at}, true)`);
    await tx.execute(sql`SET LOCAL search_path TO provider_lease_test_clock, public, pg_catalog`);
    const sample = await tx.execute<{ exact: boolean }>(
      sql`SELECT clock_timestamp() = ${at}::timestamptz AS exact`,
    );
    expect(sample.rows).toEqual([{ exact: true }]);
    return await run();
  } finally {
    await tx.execute(
      sql`SELECT set_config('search_path', ${must(before.rows[0], "search path missing").path}, true)`,
    );
    await tx.execute(sql`DROP SCHEMA provider_lease_test_clock CASCADE`);
  }
}
