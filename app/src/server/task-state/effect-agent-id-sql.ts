import { sql, type SQL, type AnyColumn } from "drizzle-orm";

/**
 * `task_effects.agent_id` as a bigint, or NULL when the text is not a canonical
 * decimal that fits one.
 *
 * Joining `agents.id = <this>` keeps `agents_pkey` usable; `agents.id::text =
 * agent_id` cannot use it. The guard keeps the cast total, so the planner may
 * evaluate it before any `effect_kind` filter on rows whose `agent_id` is not
 * an agent id. Canonical-only matching equals `agents.id::text = agent_id`.
 */
export function effectAgentIdIntegerSql(agentId: SQL | AnyColumn): SQL {
  return sql`(CASE WHEN ${agentId} ~ '^(0|[1-9][0-9]{0,17})$' THEN (${agentId})::bigint END)`;
}
