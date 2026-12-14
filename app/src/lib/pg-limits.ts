/**
 * The largest value a Postgres `integer` column holds. Every user-supplied
 * number that ends up in an `eq(column, value)` against one — a task `number`,
 * a memory/todo/artifact `seq` — must be clamped to it *before* the query.
 *
 * The failure it prevents is not "no rows": Postgres raises
 * `value "..." is out of range for type integer`, so an unbounded value turns
 * an unknown reference into a 500, and (through a swallowed rejection) into a
 * click that does nothing at all.
 */
export const MAX_PG_INTEGER = 2147483647;

/** Positive and storable — the shape of every per-project sequence we accept. */
export function parseStoredSeq(digits: string): number | null {
  const n = Number(digits);
  return Number.isSafeInteger(n) && n >= 1 && n <= MAX_PG_INTEGER ? n : null;
}
