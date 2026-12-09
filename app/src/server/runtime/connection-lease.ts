import { lockRuntimeAuthorityGates } from "./authority-gate";
import { and, eq, isNull, or, sql, type SQL } from "drizzle-orm";
import type { RuntimeResourceSample } from "@/server/runtime/resource-sample";
import { runtimes } from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import { timestamptzArg } from "@/server/db/clock-arg";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

/**
 * How long a runtime connection's lease stays fresh without a refresh. The
 * runtime pings every 30s and the owning replica refreshes on each ping, so
 * three missed pings free the runtime id for another process.
 */
export const RUNTIME_CONNECTION_LEASE_TTL_SECONDS = 90;

export interface RuntimeLeaseSqlOptions {
  /** Raw-SQL alias of the `runtimes` row; drizzle columns when omitted. */
  alias?: string;
  /** Injected clock; the database clock when omitted. */
  now?: Date | SQL;
}

function leaseColumns(alias: string | undefined): {
  connectionId: SQL;
  connectionSeq: SQL;
  leaseAt: SQL;
} {
  if (alias === undefined) {
    return {
      connectionId: sql`${runtimes.activeConnectionId}`,
      connectionSeq: sql`${runtimes.activeConnectionSeq}`,
      leaseAt: sql`${runtimes.connectionLeaseAt}`,
    };
  }
  const table = sql.identifier(alias);
  return {
    connectionId: sql`${table}.active_connection_id`,
    connectionSeq: sql`${table}.active_connection_seq`,
    leaseAt: sql`${table}.connection_lease_at`,
  };
}

export function runtimeLeaseDeadlineSql(now?: Date | SQL): SQL {
  const clock = now !== undefined ? timestamptzArg(now) : dbNow();
  return sql`${clock} - make_interval(secs => ${RUNTIME_CONNECTION_LEASE_TTL_SECONDS})`;
}

/**
 * The lease is fresh: written less than the TTL ago. Two-valued — a NULL lease
 * is not fresh. A lease exactly TTL old is expired.
 */
export function runtimeLeaseFreshSql(options: RuntimeLeaseSqlOptions = {}): SQL<boolean> {
  const { leaseAt } = leaseColumns(options.alias);
  return sql<boolean>`(${leaseAt} IS NOT NULL AND ${leaseAt} > ${runtimeLeaseDeadlineSql(options.now)})`;
}

/**
 * The one definition of a live runtime connection: a session id and sequence
 * with a fresh lease. Independent of `status`, so an `idle` runtime can still
 * hold a live session.
 */
export function runtimeSessionLiveSql(options: RuntimeLeaseSqlOptions = {}): SQL<boolean> {
  const { connectionId, connectionSeq } = leaseColumns(options.alias);
  return sql<boolean>`(${connectionId} IS NOT NULL AND ${connectionSeq} IS NOT NULL AND ${runtimeLeaseFreshSql(options)})`;
}

/**
 * The row still names a connection whose lease is stale or missing: the
 * process that owned it is gone, and the lease-expiry sweep releases it.
 * Two-valued, so a NULL lease counts as expired.
 */
export function runtimeSessionExpiredSql(options: RuntimeLeaseSqlOptions = {}): SQL<boolean> {
  const { connectionId } = leaseColumns(options.alias);
  return sql<boolean>`(${connectionId} IS NOT NULL AND NOT ${runtimeLeaseFreshSql(options)})`;
}

/** Reads {@link runtimeSessionLiveSql} for one runtime inside the caller's transaction. */
export async function isRuntimeSessionLiveTx(db: AppDbOrTx, runtimeId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: runtimes.id })
    .from(runtimes)
    .where(and(eq(runtimes.id, runtimeId), runtimeSessionLiveSql()))
    .limit(1);
  return row !== undefined;
}

/**
 * WHERE condition under which a handshake from `instanceId` may allocate the
 * next connection sequence, and so take over the runtime id: no connection is
 * active, the active one belongs to the same runtime process, or its lease is
 * not fresh. A handshake without `instanceId` matches no process. Lease age uses
 * the DB clock, so replica clock skew does not matter.
 */
export function runtimeTakeoverAllowed(instanceId: string | undefined): SQL {
  const conditions: (SQL | undefined)[] = [
    isNull(runtimes.activeConnectionId),
    sql`NOT ${runtimeLeaseFreshSql()}`,
  ];
  if (instanceId !== undefined) conditions.push(eq(runtimes.activeInstanceId, instanceId));
  const allowed = or(...conditions);
  if (!allowed) throw new Error("runtime takeover condition is empty");
  return allowed;
}

/**
 * Proves `connectionId` is still alive. Matches only while that exact session
 * holds the runtime, so a ping on a superseded socket refreshes nothing.
 */
export async function refreshRuntimeConnectionLease(
  db: AppDbOrTx,
  runtimeId: string,
  connectionId: string,
  activeConnectionSeq: number,
  resources?: RuntimeResourceSample,
): Promise<boolean> {
  const rows = await db
    .update(runtimes)
    .set({
      connectionLeaseAt: sql`date_trunc('milliseconds', now())`,
      ...(resources === undefined
        ? {}
        : {
            ...resources,
            resourcesSampledAt: sql`date_trunc('milliseconds', now())`,
          }),
    })
    .where(
      and(
        eq(runtimes.id, runtimeId),
        eq(runtimes.activeConnectionId, connectionId),
        eq(runtimes.activeConnectionSeq, activeConnectionSeq),
      ),
    )
    .returning({ id: runtimes.id });
  return rows.length > 0;
}

/**
 * Allocates the next connection sequence for a handshake from `instanceId`,
 * guarded by {@link runtimeTakeoverAllowed}. Returns null when the guard
 * refuses or the runtime row is gone. The sequence is part of every
 * session-authority fence, so a refused handshake must leave it untouched; a
 * later takeover CAS needs the newest sequence, which only a handshake that
 * passed this guard can hold.
 */
export async function allocateRuntimeConnectionSeq(
  db: AppDbOrTx,
  runtimeId: string,
  instanceId: string | undefined,
): Promise<number | null> {
  if ("$client" in db)
    return db.transaction((tx) => allocateRuntimeConnectionSeq(tx, runtimeId, instanceId));
  await lockRuntimeAuthorityGates(db, [runtimeId], "update");
  const rows = await db
    .update(runtimes)
    .set({
      activeConnectionSeq: sql<number>`coalesce(${runtimes.activeConnectionSeq}, 0) + 1`,
    })
    .where(and(eq(runtimes.id, runtimeId), runtimeTakeoverAllowed(instanceId)))
    .returning({ activeConnectionSeq: runtimes.activeConnectionSeq });
  return rows[0]?.activeConnectionSeq ?? null;
}
