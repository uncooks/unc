import { sql, type SQL } from "drizzle-orm";
import { taskStates } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";

/** Read the transaction's Postgres clock through the timestamp column decoder. */
export async function taskStateDbNow(tx: Tx): Promise<Date> {
  // PGlite hands raw SQL timestamps back as strings while node-postgres hands
  // back Date. Drizzle 1.x normalizes that in a driver-aware codec rather than
  // on the column, and codecs only run for selected fields — `tx.execute()`
  // returns untouched driver rows. So this goes through a select and names the
  // column with `.mapWith`, which is what resolves the codec. The dummy `FROM`
  // is only there because drizzle requires one; `now()` needs no table.
  //
  // Decoding the DB's own value never consults the process clock.
  const rows = await tx
    .select({ now: sql`now()`.mapWith(taskStates.phaseChangedAt) })
    .from(sql`(SELECT 1) AS clock`);
  const decoded = rows[0]?.now;
  if (decoded === undefined) throw new Error("database clock returned no row");
  if (!(decoded instanceof Date))
    throw new Error("database timestamp decoder did not return a Date");
  return decoded;
}

/**
 * The database clock plus caller facts in the clock's one statement. Each fact
 * is a scalar SQL expression over the same snapshot.
 */
export async function taskStateDbNowWithFacts<Facts extends Record<string, SQL>>(
  tx: Tx,
  facts: Facts,
): Promise<{ now: Date } & { [K in keyof Facts]: Facts[K] extends SQL<infer T> ? T : never }> {
  const [row] = await tx
    .select({ ...facts, now: sql`now()`.mapWith(taskStates.phaseChangedAt) })
    .from(sql`(SELECT 1) AS clock`);
  const decoded: Date | string | undefined = row?.now;
  if (decoded === undefined) throw new Error("database clock returned no row");
  if (!(decoded instanceof Date))
    throw new Error("database timestamp decoder did not return a Date");
  return { ...row, now: decoded } as { now: Date } & {
    [K in keyof Facts]: Facts[K] extends SQL<infer T> ? T : never;
  };
}
