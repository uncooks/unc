import { sql, type SQL } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { AccountDeletionStartedError } from "@/server/db/account-deletion-authority";
import { describeDbError } from "@/server/db/error";
import type { Tx } from "@/server/task-state/tx";

interface Position {
  id: string;
  // Preserve database precision for both bigint sequences and timestamps.
  key: string;
}

// Cost even a sparse first page as an ordered range. Both ends matter on
// small heaps. Include every bigint/UUID pair, even negative reservations.
export function stagedMailRange(after?: { sequence: number; id: string }) {
  return after
    ? sql`(sequence,id) > ((SELECT ${after.sequence}::bigint), (SELECT ${after.id}::uuid))`
    : sql`(sequence,id) BETWEEN
        ((SELECT '-9223372036854775808'::bigint), (SELECT '00000000-0000-0000-0000-000000000000'::uuid))
        AND ((SELECT '9223372036854775807'::bigint), (SELECT 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid))`;
}

// A single candidate can use a direct seek. On competing pages, avoid
// repeating a small-table scan per candidate: use the bounded snapshot
// only if complete. Otherwise spend at most one seek per page key.
export const completeChild = (child: SQL) =>
  sql`EXISTS (SELECT FROM page OFFSET 1) AND (SELECT count(*) FROM ${child})<100`;

export const remoteInbox = (id: SQL) => sql`(SELECT id=${id}
    AND access_target#>>'{frozen,mode}'='remote_ingress'
  FROM integration_inbox WHERE id>=${id} ORDER BY id LIMIT 1)`;

export const remoteInboxIds = (source: SQL) => sql`
  WITH sample AS MATERIALIZED (
    SELECT id,access_target#>>'{frozen,mode}' AS mode FROM integration_inbox
    WHERE id >= (SELECT inbox_id FROM ${source} ORDER BY inbox_id LIMIT 1) ORDER BY id LIMIT (SELECT 100))
  SELECT inbox_id FROM ${source} s WHERE CASE WHEN ${completeChild(sql`sample`)}
    THEN s.inbox_id IN (SELECT id FROM sample WHERE mode='remote_ingress')
    ELSE ${remoteInbox(sql`s.inbox_id`)}
  END`;

// Seek by PK first, then lock only that tuple. Applying SKIP LOCKED to
// the range itself could lock a neighbor when the target is missing or busy.
// The physical address is valid only in this statement or under its row lock.
export function exactTuple(table: SQL, id: string) {
  return sql`ctid=(SELECT CASE WHEN id=${id} THEN ctid END FROM ${table}
    WHERE id >= (SELECT ${id}::uuid) ORDER BY id LIMIT 1)`;
}

/** Limit the indexed range before any cross-table checks. A short tail
 * can wrap once within the same budget, even if the cursor row disappeared. */
export function stagedRepairPage(source: {
  table: SQL;
  fields: SQL;
  predicate: SQL;
  key?: "sequence" | "identity_expires_at";
  eligible: SQL;
  children?: SQL;
}) {
  const positions = new WeakMap<AppDb, Position>();
  const { table, predicate, eligible } = source;
  const key = source.key && sql.identifier(source.key);
  const type = source.key === "sequence" ? sql`bigint` : sql`timestamptz`;
  const order = key ? sql`${key}, id` : sql`id`;
  const firstRange =
    source.key === "sequence"
      ? sql` AND ${stagedMailRange()}`
      : !key
        ? sql` AND id >= (select '00000000-0000-0000-0000-000000000000'::uuid)`
        : sql.empty();
  // Use runtime bounds and a shared runtime limit so the planner costs
  // ordered startup rather than sorting a whole estimated short range.
  const bound = (p: Position) =>
    key ? sql`(SELECT ${p.key}::${type}), (SELECT ${p.id}::uuid)` : sql`(SELECT ${p.id}::uuid)`;
  return async (db: AppDb, limit: number, signal?: AbortSignal) => {
    const start = positions.get(db);
    const ids: string[] = [];
    let next: Position | undefined;
    signal?.throwIfAborted();
    const fields = sql`id, ${source.fields}, ${key ?? sql`id`} AS sort_key`;
    // Tail and wrap share one snapshot and one eligibility pass. The
    // wrap never opens if the tail has filled the page.
    const ranges = start
      ? sql`tail AS MATERIALIZED (
          SELECT ${fields} FROM ${table}
          WHERE ${predicate} AND (${order}) > (${bound(start)})
          ORDER BY ${order} LIMIT (SELECT capacity FROM budget)),
        page AS MATERIALIZED (
          SELECT *,false AS wrapped FROM tail UNION ALL
          (SELECT ${fields},true AS wrapped FROM ${table}
            WHERE ${predicate} AND (${order}) <= (${bound(start)})
            ORDER BY ${order} LIMIT ((SELECT capacity FROM budget)-(SELECT count(*) FROM tail))))`
      : sql`page AS MATERIALIZED (
          SELECT ${fields},false AS wrapped FROM ${table}
          WHERE ${predicate}${firstRange} ORDER BY ${order} LIMIT (SELECT capacity FROM budget))`;
    const { rows } = await db.execute<{ id: string; key: string; eligible: boolean }>(sql`
      WITH budget AS (SELECT ${100}::int AS capacity), ${ranges}
      ${source.children ?? sql.empty()}
      SELECT page.id, page.sort_key::text AS key, (${eligible}) AS eligible
      FROM page
      ORDER BY page.wrapped, page.sort_key, page.id`);
    for (const row of rows) {
      next = { id: row.id, key: row.key };
      if (row.eligible) ids.push(row.id);
      if (ids.length >= limit) break;
    }
    signal?.throwIfAborted();
    if (positions.get(db) === start) {
      if (next && (rows.length === 100 || ids.length >= limit)) positions.set(db, next);
      else positions.delete(db);
    }
    return ids;
  };
}

/** Contention consumes one slot. Retry on rediscovery, never inside this poll. */
export async function repairCandidate(
  db: AppDb,
  signal: AbortSignal | undefined,
  work: (tx: Tx) => Promise<void>,
) {
  signal?.throwIfAborted();
  try {
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '100ms'`);
      signal?.throwIfAborted();
      await work(tx);
      signal?.throwIfAborted();
    });
  } catch (error) {
    if (!(error instanceof AccountDeletionStartedError) && describeDbError(error)?.code !== "55P03")
      throw error;
  }
}
