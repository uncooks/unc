import { sql, type SQL } from "drizzle-orm";

/**
 * A clock argument rendered as a `timestamptz` expression. A `Date` binds as
 * `$n::timestamptz`; an `SQL` is by contract already a `timestamptz`
 * expression, such as a compiled slot `sql\`${slot}::timestamptz\``, and is
 * returned unchanged.
 */
export function timestamptzArg(now: Date | SQL): SQL {
  return now instanceof Date ? sql`${now}::timestamptz` : now;
}

/**
 * A bound clock as a `compiledSql` builder's `now`: a `Date` (literal mode),
 * which `timestamptzArg` casts where it is used, or its slot cast once.
 */
export function compiledClockArg(now: Date | SQL): Date | SQL {
  return now instanceof Date ? now : sql`${now}::timestamptz`;
}
