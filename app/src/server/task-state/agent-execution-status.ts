import { sql, type SQL } from "drizzle-orm";

/** Owner-derived status; the database function retains one bounded plan per backend. */
export function agentExecutionStatusSql(agentId: SQL): SQL<string | null> {
  return sql<string | null>`public.unc_agent_execution_status(${agentId})`;
}
