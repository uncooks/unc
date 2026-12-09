import { sql, type SQL } from "drizzle-orm";

/** Correlate by the agent's actual host, not the task's placement pin. */
export function runtimeAgentIdleIntervalSql(runtimeId: SQL): SQL {
  return sql`(
    SELECT idle_runtime.agent_idle_timeout_seconds * interval '1 second'
    FROM runtimes AS idle_runtime WHERE idle_runtime.id = ${runtimeId}
  )`;
}
