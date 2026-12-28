import { agentExecutionStatusSql } from "./agent-execution-status";
import { sql, type SQL } from "drizzle-orm";
import {
  effectiveRuntimeMaxAgentsSql,
  runtimeUnsentStartOwnerSql,
  runtimeForkSlotRequirementSql,
} from "./runtime-occupancy-sql";

export interface AgentSlotWait {
  runtimeId: string;
  runtimeName: string;
  reason: "capacity" | "limit_too_small";
}

/**
 * Exact active start ownership for the outer agent, including deferred forks.
 * The status function decides, because a pause takes precedence, but it walks
 * the pause ancestry. `CASE` keeps it from running for an agent whose own row
 * already rules out both arms of `agentSlotWaitingEvidenceSql`: neither holds
 * with a process or without a runtime, a start needs an incarnation that has
 * not ended, and a waiting fork needs no intentional stop. The gate reads only
 * columns, since a probe here would be planned again in every projected field.
 */
export function agentSlotWaitingSql(alias = "agents"): SQL<boolean> {
  const a = sql`${sql.identifier(alias)}`;
  return sql<boolean>`(CASE WHEN ${a}.pid IS NULL AND ${a}.runtime_id IS NOT NULL
      AND (${a}.runtime_spawn_terminal_incarnation_id IS DISTINCT FROM ${a}.turn_incarnation_id
        OR ${a}.intentional_stop_at IS NULL)
    THEN coalesce(${agentExecutionStatusSql(sql`${a}.id`)} = 'slot_waiting', false)
    ELSE false END)`;
}

/** Exact slot-owner evidence, evaluated after pause applicability in the status function. */
export function agentSlotWaitingEvidenceSql(alias = "agents"): SQL<boolean> {
  const a = sql`${sql.identifier(alias)}`;
  return sql<boolean>`(${a}.pid IS NULL AND (
    EXISTS (SELECT 1 FROM task_effects slot_start
      WHERE ${runtimeUnsentStartOwnerSql({ effect: sql`slot_start`, agent: a })}
        AND ${a}.runtime_spawn_terminal_incarnation_id IS DISTINCT FROM ${a}.turn_incarnation_id
        AND slot_start.capacity_waiting_since IS NOT NULL)
    OR EXISTS (SELECT 1 FROM fork_spawn_attempts slot_fork JOIN task_states slot_fork_state ON slot_fork_state.task_id=slot_fork.task_id
      WHERE slot_fork.task_id = ${a}.task_id AND slot_fork.agent_id = ${a}.id
        AND slot_fork.runtime_id = ${a}.runtime_id
        AND slot_fork.generation = ${a}.execution_generation
        AND slot_fork.incarnation = ${a}.turn_incarnation_id
        AND slot_fork.state = 'waiting_slot' AND ${a}.intentional_stop_at IS NULL
        AND slot_fork_state.phase<>'closed' AND NOT (slot_fork_state.phase='assess' AND slot_fork_state.assess_mode='dormant'))))`;
}

/** The reason is kept beside the waiting predicate for shared admission integration. */
export function agentSlotWaitSql(): SQL<AgentSlotWait | null> {
  return sql<AgentSlotWait | null>`(SELECT jsonb_build_object(
    'runtimeId', slot_runtime.id, 'runtimeName', slot_runtime.name,
    'reason', CASE WHEN EXISTS (
      SELECT 1 FROM fork_spawn_attempts slot_fork
      WHERE slot_fork.task_id = agents.task_id AND slot_fork.agent_id = agents.id
        AND slot_fork.generation = agents.execution_generation
        AND slot_fork.incarnation = agents.turn_incarnation_id
        AND slot_fork.runtime_id=agents.runtime_id AND slot_fork.state = 'waiting_slot'
        AND ${runtimeForkSlotRequirementSql(sql`slot_fork`)} > ${effectiveRuntimeMaxAgentsSql(sql`slot_runtime.max_agents`)}
    ) THEN 'limit_too_small' ELSE 'capacity' END)
    FROM runtimes slot_runtime WHERE slot_runtime.id = agents.runtime_id
      AND ${agentSlotWaitingSql()})`;
}
