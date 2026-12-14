import type { Pool, PoolClient } from "pg";
import { profileRuntime } from "./context";

/** Called before DROP DATABASE; failures in optional diagnostics never prevent cleanup. */
export async function capturePostgresServerStats(
  admin: Pool | PoolClient,
  database: string,
): Promise<void> {
  if (
    process.env.CI ||
    process.env.UNC_SQL_PROFILE !== "1" ||
    process.env.UNC_SQL_PROFILE_SERVER !== "1" ||
    process.env.UNC_SQL_PROFILE_SERVER_READY !== "1"
  )
    return;
  const runtime = profileRuntime(),
    target = runtime?.route(runtime.als.getStore());
  if (!target) return;
  try {
    const result = await admin.query<{
      query: string;
      calls: string;
      total_exec_time: number;
      rows: string;
    }>(
      `SELECT query, calls, total_exec_time, rows FROM public.pg_stat_statements
       WHERE dbid = (SELECT oid FROM pg_database WHERE datname = $1)`,
      [database],
    );
    (target.collector.data.serverStats ??= []).push({
      database,
      statements: result.rows.map((row) => ({
        sql: target.collector
          .split(row.query)
          .map((s) => s.sql)
          .join("; "),
        calls: Number(row.calls),
        totalMs: row.total_exec_time,
        rows: Number(row.rows),
      })),
    });
  } catch {
    console.warn("[sql-profile] could not capture scratch database server statistics");
  }
}
