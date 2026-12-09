import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { agentOwnTaskUnpausedSql } from "@/server/task-state/pause-policy";
import { agentSlotWaitingEvidenceSql } from "@/server/task-state/agent-slot-wait";

/**
 * Table-DDL test templates install the same owner-derived function as migrations.
 * A function-local search_path prevents SQL inlining: projection callers share
 * its cached parameterized plan instead of expanding the ownership graph.
 * STABLE preserves the caller's statement snapshot; this function writes nothing.
 */
const definition = new PgDialect().sqlToQuery(sql`
CREATE OR REPLACE FUNCTION public.unc_agent_execution_status(agent_id_arg integer)
RETURNS text LANGUAGE sql STABLE
SET search_path = pg_catalog, public
AS $status$
  SELECT CASE WHEN NOT ${agentOwnTaskUnpausedSql(sql`agents`)} THEN 'paused'
    WHEN ${agentSlotWaitingEvidenceSql()} THEN 'slot_waiting'
    ELSE 'active' END
  FROM agents WHERE agents.id = agent_id_arg
$status$;
`);
if (definition.params.length !== 0)
  throw new Error("Execution-status DDL requires literal SQL, not query bindings");
export const AGENT_EXECUTION_STATUS_SQL = definition.sql.replace(/[ \t]+$/gm, "");
