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

// Read each child against the page keys as one set. Even ORDER BY / LIMIT
// can repeat a small-table sequential scan for every correlated outer row.
export const remoteInboxIds = (source: SQL) => sql`SELECT id FROM integration_inbox
  WHERE id=ANY(ARRAY(SELECT inbox_id FROM ${source}))
    AND access_target#>>'{frozen,mode}'='remote_ingress'`;

/** Limit the indexed range before any cross-table checks. A short tail
 * can wrap once within the same budget, even if the cursor row disappeared. */
export function stagedRepairPage(source: {
  table: SQL;
  fields: SQL;
  predicate: SQL;
  key?: SQL;
  eligible: SQL;
  children?: SQL;
}) {
  const positions = new WeakMap<AppDb, Position>();
  const { table, predicate, key, eligible } = source;
  const order = key ? sql`${key}, id` : sql`id`;
  const bound = (p: Position) => (key ? sql`${p.key}, ${p.id}` : sql`${p.id}`);
  return async (db: AppDb, limit: number, signal?: AbortSignal) => {
    const start = positions.get(db);
    const ids: string[] = [];
    let remaining = 100;
    let next: Position | undefined;
    for (const wrap of [false, true]) {
      if (!remaining || ids.length >= limit || (wrap && !start)) break;
      signal?.throwIfAborted();
      const range = !start
        ? sql``
        : wrap
          ? sql`AND (${order}) <= (${bound(start)})`
          : sql`AND (${order}) > (${bound(start)})`;
      const { rows } = await db.execute<{ id: string; key: string; eligible: boolean }>(sql`
        WITH page AS MATERIALIZED (
          SELECT id, ${source.fields}, ${key ?? sql`id`} AS sort_key FROM ${table}
          WHERE ${predicate} ${range} ORDER BY ${order} LIMIT ${remaining})
        ${source.children ?? sql.empty()}
        SELECT page.id, page.sort_key::text AS key, (${eligible}) AS eligible
        FROM page
        ORDER BY page.sort_key, page.id`);
      for (const row of rows) {
        next = { id: row.id, key: row.key };
        remaining--;
        if (row.eligible) ids.push(row.id);
        if (ids.length >= limit) break;
      }
    }
    signal?.throwIfAborted();
    if (positions.get(db) === start) {
      if (next && (!remaining || ids.length >= limit)) positions.set(db, next);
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
