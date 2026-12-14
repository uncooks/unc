import { randomInt } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";

/**
 * Task event ids are ULIDs whose time part comes from the DATABASE, inside
 * the INSERT that writes the row:
 *
 *   T = greatest(statement clock ms, transaction start ms,
 *                time(task's current max id) + 1)
 *
 * - T ≥ the inserting transaction's `xact_start` even when the DB clock steps
 *   back mid-transaction, so a row still in flight when the resume horizon is
 *   sampled lands above that horizon.
 * - The per-task ceiling makes ids strictly increase across serialized writers
 *   of one task in any process, whatever the app or DB clocks do, and keeps a
 *   new row above every visible row of the task (including a reset floor).
 *
 * The 16-char suffix is a per-process random prefix plus a counter, minted in
 * input order, so rows of one task in one statement (same snapshot, same T)
 * keep input order.
 */

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/**
 * Retained lifecycle rows in long-running databases carry ids at the maximum
 * ULID time, under this prefix. They are excluded from the ceiling and from
 * replay heads, so a task holding them never mints past the 48-bit ULID range.
 */
export const CUTOVER_EVENT_ID_PREFIX = "7ZZZZZZZZZ";

function encodeBase32(value: number, width: number): string {
  let out = "";
  let rest = value;
  for (let i = 0; i < width; i++) {
    out = CROCKFORD[rest % 32] + out;
    rest = Math.floor(rest / 32);
  }
  return out;
}

const SUFFIX_PREFIX = encodeBase32(randomInt(0, 2 ** 30), 6);
const COUNTER_LIMIT = 2 ** 50;
let counter = randomInt(0, 2 ** 40);

/** 16 chars, strictly increasing within this process. */
export function mintTaskEventIdSuffix(): string {
  counter += 1;
  if (counter >= COUNTER_LIMIT) throw new Error("task event id counter exhausted");
  return SUFFIX_PREFIX + encodeBase32(counter, 10);
}

let clockOverrideMs: number | null = null;

/**
 * Test seam: pin the DB statement clock the minter reads (null restores it).
 * The transaction-start floor stays real.
 */
export function setTaskEventClockForTest(ms: number | null): void {
  clockOverrideMs = ms;
}

const TRANSACTION_START_MS_SQL = `floor(extract(epoch from now()) * 1000)::bigint`;

function clockMsSql(): SQL {
  if (clockOverrideMs !== null)
    return sql`greatest(${clockOverrideMs}::bigint, ${sql.raw(TRANSACTION_START_MS_SQL)})`;
  return sql.raw(
    `floor(extract(epoch from greatest(statement_timestamp(), now())) * 1000)::bigint`,
  );
}

/**
 * The id expression for one task event row. Use it as the `id` value of an
 * INSERT into `events` and read the minted id back from `RETURNING`.
 */
export function taskEventIdSql(taskId: string, suffix: string = mintTaskEventIdSuffix()): SQL {
  return sql`(SELECT string_agg(substr('${sql.raw(CROCKFORD)}', ((x.t >> (5 * (9 - g.i))) & 31)::int + 1, 1), '' ORDER BY g.i) || ${suffix}::text
    FROM (SELECT greatest(${clockMsSql()}, coalesce((
        SELECT sum((strpos('${sql.raw(CROCKFORD)}', substr(c.id, j + 1, 1)) - 1)::bigint << (5 * (9 - j)))::bigint
        FROM generate_series(0, 9) j) + 1, 0)) AS t
      FROM (SELECT (SELECT e.id FROM events e WHERE e.task_id = ${taskId}::text
        AND e.id < '${sql.raw(CUTOVER_EVENT_ID_PREFIX)}' ORDER BY e.id DESC LIMIT 1) AS id) c) x,
    generate_series(0, 9) g(i))`;
}
