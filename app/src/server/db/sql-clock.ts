import { sql, type SQL } from "drizzle-orm";

/**
 * The database clock, at the precision a JS `Date` can carry.
 *
 * PostgreSQL's `now()` holds microseconds; a `Date` holds milliseconds. Drizzle
 * decodes every `timestamp` column into a `Date`, so a stamp written straight
 * from `now()` is not the value that comes back — and any predicate that
 * compares the round-tripped value for equality (an owner CAS, a claim token, a
 * lease handshake) matches zero rows from then on, permanently.
 *
 * Truncating keeps ONE clock — the database's — and makes that comparison
 * exact. Use these wherever a timestamp is written; a bare `now()` stays correct
 * for comparisons (`expires_at < now()`), which persist nothing.
 *
 * `unc/no-untruncated-sql-now` holds the rule.
 */
export const dbNow = (): SQL => sql`date_trunc('milliseconds', now())`;

/** The database clock advanced by `interval`, at the same precision. */
export const dbNowPlus = (interval: SQL): SQL =>
  sql`date_trunc('milliseconds', now() + ${interval})`;

/** The database clock set back by `interval`, at the same precision. */
export const dbNowMinus = (interval: SQL): SQL =>
  sql`date_trunc('milliseconds', now() - ${interval})`;
