import { sql, type SQL } from "drizzle-orm";
import { runtimeUnsentStartOwnerSql } from "@/server/task-state/runtime-occupancy-sql";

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
