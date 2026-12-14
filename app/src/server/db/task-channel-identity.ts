import { sql, type SQLWrapper } from "drizzle-orm";

/** The current-identity index and its conflict targets exclude detached manual tombstones. */
export function notDetachedTombstone(columns: {
  manual: SQLWrapper;
  status: SQLWrapper;
  closedReason: SQLWrapper;
}) {
  return sql`NOT (${columns.manual} AND ${columns.status} = 'closed' AND ${columns.closedReason} IS NOT DISTINCT FROM 'detached')`;
}
