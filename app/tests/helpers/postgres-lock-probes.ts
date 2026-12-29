import { ulid } from "ulid";
import { eq } from "drizzle-orm";
import { expect } from "vitest";
import { projectGitRemotes, projects } from "@/server/db/schema";
import { lockLiveRemoteCoverage } from "@/server/git/remote-connection";
import type { Tx } from "@/server/task-state/tx";
import {
  barrier,
  pgErrorInfo,
  type PostgresSession,
  type PostgresTestEnv,
  type QueryParam,
  type WaitUntilBlockedOptions,
} from "./postgres";

/**
 * Identify the row whose tuple the contender is acquiring, not just its blocker.
 * Row-lock waits normally hold a granted heavyweight tuple lock while waiting on
 * the holder's transactionid; queued tuple contenders can instead wait on that
 * tuple directly. A completed row lock leaves no heavyweight tuple lock behind.
 * Read through the observer, never the busy contender connection.
 */
export async function expectRowLockWait(
  env: PostgresTestEnv,
  contender: PostgresSession,
  holder: PostgresSession,
  target: { table: string; key?: string; ids: QueryParam[] },
  options: WaitUntilBlockedOptions = {},
): Promise<void> {
  const key = target.key ?? "id";
  if (![target.table, key].every((name) => /^[a-z_]+$/.test(name)) || !target.ids.length)
    throw new Error("row-lock probe requires safe identifiers and at least one row");
  const deadline = Date.now() + (options.timeoutMs ?? 10_000);
  const blockers = await env.waitUntilBlocked(contender, options);
  if (!blockers.includes(holder.pid))
    throw new Error(`expected ${holder.name} to block ${contender.name}: ${blockers.join(",")}`);
  const placeholders = target.ids.map((_, index) => `$${String(index + 2)}`).join(",");
  const observe = async () => {
    const [evidence] = await env.readCommitted<{
      exact: boolean;
      query: string;
      wait_event_type: string;
      locks: object[];
      targets: object[];
    }>(
      `WITH wanted AS (
       SELECT tableoid AS relation, ctid::text AS tid
       FROM "${target.table}" WHERE "${key}" IN (${placeholders})
     ), locks AS (
       SELECT l.*, c.relname
       FROM pg_locks l LEFT JOIN pg_class c ON c.oid=l.relation
       JOIN pg_stat_activity a ON a.pid=l.pid
       WHERE a.pid=$1 AND a.datname=current_database()
     )
     SELECT a.query, a.wait_event_type,
       a.wait_event_type='Lock'
       AND EXISTS (SELECT FROM locks WHERE NOT granted AND locktype IN ('tuple','transactionid'))
       AND EXISTS (
         SELECT FROM locks l JOIN wanted w ON w.relation=l.relation
           AND w.tid='(' || l.page::text || ',' || l.tuple::text || ')'
         WHERE l.locktype='tuple'
       ) AS exact,
       (SELECT coalesce(json_agg(json_build_object(
         'type',locktype,'relation',relname,'page',page,'tuple',tuple,
         'xid',transactionid::text,'granted',granted)), '[]'::json)
         FROM locks WHERE locktype='tuple' OR NOT granted) AS locks,
       (SELECT coalesce(json_agg(wanted), '[]'::json) FROM wanted) AS targets
     FROM pg_stat_activity a WHERE a.pid=$1`,
      [contender.pid, ...target.ids],
    );
    return evidence;
  };
  let evidence = await observe();
  // Activity wait-event publication and the lock manager are separate snapshots.
  // Require the complete exact proof within the existing lock-observation deadline.
  while (!evidence?.exact && Date.now() < deadline) {
    await env.waitUntilBlocked(contender, {
      ...options,
      timeoutMs: Math.max(1, deadline - Date.now()),
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    evidence = await observe();
  }
  if (!evidence?.exact)
    throw new Error(
      `expected exact row-lock wait on ${target.table}.${key} in ${JSON.stringify(target.ids)} ` +
        `by "${contender.name}"; evidence: ${JSON.stringify(evidence)}`,
    );
}

/**
 * Report whether one `... NOWAIT` statement got its lock, after releasing any
 * locks it took. PostgreSQL can send 55P03 before abort releases the tuple
 * lock, so the error response alone is not a barrier for the next contender.
 */
export async function nowaitProbe(
  session: PostgresSession,
  statement: string,
  params: QueryParam[] = [],
): Promise<"acquired" | "locked"> {
  const client = await session.db.$client.connect();
  let discard = false;
  try {
    await client.query("BEGIN");
    try {
      await client.query(statement, params);
      return "acquired";
    } catch (error) {
      if (error instanceof Error && pgErrorInfo(error).code === "55P03") return "locked";
      throw error;
    } finally {
      await client.query("ROLLBACK");
    }
  } catch (error) {
    discard = true;
    throw error;
  } finally {
    client.release(discard);
  }
}

export interface TriggerGate {
  /** Hold the gate: writers that fire the trigger wait on it. */
  close(): Promise<void>;
  /** Let parked writers continue. */
  open(): Promise<void>;
  drop(): Promise<void>;
}

/**
 * Park any transaction that fires a `<timing> <event>` row trigger on `table`
 * with `condition` true. `AFTER` parks with the row already written, `COMMIT`
 * at the writer's commit, with every lock of the transaction held. The gate
 * is a session-level advisory lock held by `keeper`; the trigger takes the
 * same lock transaction-scoped, so the writer waits inside its transaction
 * with every earlier lock still held.
 */
export async function installTriggerGate(
  keeper: PostgresSession,
  table: string,
  event: "INSERT" | "UPDATE",
  condition: string,
  timing: "BEFORE" | "AFTER" | "COMMIT" = "BEFORE",
): Promise<TriggerGate> {
  const suffix = ulid().toLowerCase();
  const fn = `lock_probe_gate_${suffix}`;
  const trigger = `lock_probe_trigger_${suffix}`;
  const key = `lock-probe-gate-${suffix}`;
  await keeper.query(`
    CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF ${condition} THEN
        PERFORM pg_advisory_xact_lock(hashtext('${key}'));
      END IF;
      RETURN NEW;
    END $$;
    ${
      timing === "COMMIT"
        ? `CREATE CONSTRAINT TRIGGER ${trigger} AFTER ${event} ON ${table} DEFERRABLE INITIALLY DEFERRED`
        : `CREATE TRIGGER ${trigger} ${timing} ${event} ON ${table}`
    }
      FOR EACH ROW EXECUTE FUNCTION ${fn}();
  `);
  return {
    close: async () => {
      await keeper.query(`SELECT pg_advisory_lock(hashtext($1))`, [key]);
    },
    open: async () => {
      await keeper.query(`SELECT pg_advisory_unlock(hashtext($1))`, [key]);
    },
    drop: async () => {
      await keeper.query(`DROP TRIGGER IF EXISTS ${trigger} ON ${table}`);
      await keeper.query(`DROP FUNCTION IF EXISTS ${fn}()`);
    },
  };
}

/**
 * A Postgres sequence that counts how often a trigger condition fires.
 * `nextval` survives rollback, so a retried transaction shows as a count
 * above one.
 */
export async function installAttemptCounter(
  keeper: PostgresSession,
  table: string,
  event: "INSERT" | "UPDATE",
  condition: string,
): Promise<{ count(): Promise<number>; drop(): Promise<void> }> {
  const suffix = ulid().toLowerCase();
  const seq = `lock_probe_attempts_${suffix}`;
  const fn = `lock_probe_count_${suffix}`;
  const trigger = `lock_probe_count_trigger_${suffix}`;
  await keeper.query(`
    CREATE SEQUENCE ${seq} MINVALUE 0 START 0;
    CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF ${condition} THEN
        PERFORM nextval('${seq}');
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER ${trigger} BEFORE ${event} ON ${table}
      FOR EACH ROW EXECUTE FUNCTION ${fn}();
  `);
  return {
    count: async () => {
      const [row] = await keeper.query<{ last_value: string; is_called: boolean }>(
        `SELECT last_value::text, is_called FROM ${seq}`,
      );
      if (!row) throw new Error("attempt counter missing");
      return row.is_called ? Number(row.last_value) + 1 : 0;
    },
    drop: async () => {
      await keeper.query(`DROP TRIGGER IF EXISTS ${trigger} ON ${table}`);
      await keeper.query(`DROP FUNCTION IF EXISTS ${fn}()`);
      await keeper.query(`DROP SEQUENCE IF EXISTS ${seq}`);
    },
  };
}

/**
 * Deadlocks PostgreSQL has counted for the test database. Each racing session
 * flushes its pending statistics first, so a deadlock its backend just
 * reported is in the count.
 */
export async function deadlockCount(
  env: Pick<PostgresTestEnv, "readCommitted">,
  sessions: readonly PostgresSession[],
): Promise<number> {
  for (const session of sessions) {
    await session.query("SELECT pg_stat_force_next_flush()");
    await session.query("SELECT 1");
  }
  const rows = await env.readCommitted<{ deadlocks: number }>(
    "SELECT deadlocks::int AS deadlocks FROM pg_stat_database WHERE datname = current_database()",
  );
  return rows[0]?.deadlocks ?? 0;
}

/**
 * The statements of the first transaction in a session's `onQuery` log, from
 * the first `begin` to the first `commit` or `rollback`, both included.
 * Post-commit work opens later transactions on the same session; they are
 * left out.
 */
export function firstTransaction(log: readonly string[]): string[] {
  const start = log.findIndex((query) => /^\s*begin\b/i.test(query));
  if (start < 0) throw new Error("no transaction in the query log");
  const end = log.findIndex(
    (query, index) => index > start && /^\s*(commit|rollback)\b/i.test(query),
  );
  return end < 0 ? log.slice(start) : log.slice(start, end + 1);
}

/** Every transaction in a session's `onQuery` log, in order. */
export function transactions(log: readonly string[]): string[][] {
  const out: string[][] = [];
  let current: string[] | null = null;
  for (const query of log) {
    if (/^\s*begin\b/i.test(query)) current = [];
    if (current === null) continue;
    current.push(query);
    if (/^\s*(commit|rollback)\b/i.test(query)) {
      out.push(current);
      current = null;
    }
  }
  return out;
}

const PROJECT_FROM = /\bfrom\s+"?projects"?\s/i;
const TASK_FROM = /\bfrom\s+"?tasks"?\s/i;
const LOCK_CLAUSE =
  /\bfor\s+(share|no key update|update|key share)\b(\s+of\s+([^)]*?))?(\s+(skip locked|nowait))?\s*(limit\s+\$?\w+)?\s*$/i;

function lockClause(query: string): { mode: string; of: string | null } | null {
  const match = LOCK_CLAUSE.exec(query.trim());
  if (!match) return null;
  return { mode: (match[1] ?? "").toLowerCase(), of: match[3] ?? null };
}

/** A `projects` row lock in a mode that conflicts with quota policy's NO KEY UPDATE. */
export function isProjectRowLock(query: string): boolean {
  const lock = lockClause(query);
  if (!lock || lock.mode === "key share") return false;
  if (lock.of !== null) return /"?projects"?/i.test(lock.of);
  return PROJECT_FROM.test(query) || /\bjoin\s+"?projects"?\s/i.test(query);
}

/** Any explicit `tasks` row lock or `UPDATE tasks`. */
export function isTaskRowLock(query: string): boolean {
  if (/^\s*update\s+"?tasks"?\s/i.test(query)) return true;
  const lock = lockClause(query);
  if (!lock) return false;
  if (lock.of !== null) return /"tasks"|\btasks\b/i.test(lock.of);
  return TASK_FROM.test(query) || /\bjoin\s+"?tasks"?\s/i.test(query);
}

/**
 * Assert that a single-project transaction takes a conflicting `projects` lock
 * before its first `tasks` row lock. Later project locks in it re-lock the
 * held row and never wait. A cross-project path needs a blocking probe: the
 * statement text does not say which project a lock names.
 */
export function expectProjectLockBeforeTaskLock(statements: readonly string[]): void {
  const firstTask = statements.findIndex(isTaskRowLock);
  if (firstTask < 0) throw new Error(`no task row lock in:\n${statements.join("\n")}`);
  const firstProject = statements.findIndex(isProjectRowLock);
  if (firstProject < 0 || firstProject > firstTask) {
    throw new Error(
      `expected a projects lock before the first task lock (statement ${String(firstTask)}):\n${statements
        .map((query, index) => `${String(index)}: ${query}`)
        .join("\n")}`,
    );
  }
}

/** Take locks in a transaction of this session and keep them until `end`. */
export function holdLocks<T>(session: PostgresSession, lock: (tx: Tx) => Promise<T>) {
  const held = barrier();
  const release = barrier();
  const holding = session.db.transaction(async (tx) => {
    await lock(tx);
    held.release();
    await release.wait;
  });
  const drained = Promise.allSettled([holding]);
  return {
    ready: Promise.race([held.wait, holding]),
    end: async () => {
      release.release();
      await drained;
      await holding;
    },
  };
}

/** Hold what an overlapping webhook delivery of this repository holds. */
export function heldDelivery(
  session: PostgresSession,
  f: { projectId: string; accountId: string; remoteId: string },
) {
  return holdLocks(session, async (tx) => {
    expect(await lockLiveRemoteCoverage(tx, f.accountId, f.projectId)).toBe(true);
    await tx.select().from(projects).where(eq(projects.id, f.projectId)).for("share");
    await tx
      .select()
      .from(projectGitRemotes)
      .where(eq(projectGitRemotes.id, f.remoteId))
      .for("share");
  });
}
