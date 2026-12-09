import { sql } from "drizzle-orm";
import { dbNow } from "@/server/db/sql-clock";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

/** Read the database clock only when no deterministic job clock was supplied. */
export async function dueWorkTime(db: AppDbOrTx, now?: Date): Promise<Date> {
  if (now) return now;
  const result = await db.execute<{ at: string }>(sql`SELECT ${dbNow()} AS at`);
  const row = result.rows[0];
  if (!row) throw new Error("database clock returned no row");
  return new Date(row.at);
}
