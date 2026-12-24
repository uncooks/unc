import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { agents, events, taskEffects } from "@/server/db/schema";
import { CUTOVER_EVENT_ID_PREFIX } from "@/server/engine/event-id";
import { effectAgentIdIntegerSql } from "@/server/task-state/effect-agent-id-sql";

interface Address {
  taskId: SQLWrapper;
  agentId: SQLWrapper;
  runtimeId: SQLWrapper;
  spawnIncarnationId: SQLWrapper;
}

function journalAddress(address: Address) {
  return sql`${events.lifecycleAgentId} = ${address.agentId}
    AND ${events.taskId} = ${address.taskId}
    AND ${events.payload}->>'runtimeId' = ${address.runtimeId}
    AND ${events.payload}->>'spawnIncarnationId' = ${address.spawnIncarnationId}
    AND ${events.id} < ${CUTOVER_EVENT_ID_PREFIX}`;
}

const effectAddress = () => ({
  taskId: taskEffects.taskId,
  agentId: effectAgentIdIntegerSql(taskEffects.agentId),
  runtimeId: taskEffects.runtimeId,
  spawnIncarnationId: taskEffects.spawnIncarnationId,
});

export function isUnexcludedStopSql() {
  return sql`(${taskEffects.payload} ?| ARRAY[
    'taskPause','validatorRecycleToken','goalAcceptanceFreezeToken','manualReplacement','conversationRolloverId'
  ]) IS NOT TRUE`;
}

function exactExitSql(exitId?: string) {
  // Probe the journal for each candidate stop, not the stop table for a journal join.
  return sql`(
    SELECT true FROM ${events}
    WHERE ${journalAddress(effectAddress())}
      AND ${events.eventType} = 'AgentLifecycleExited' AND ${events.source} = 'runtime'
      AND ${events.payload}->>'executionGeneration' = ${taskEffects.executionGeneration}::text
      ${exitId === undefined ? sql.empty() : sql`AND ${events.id} = ${exitId}`}
    LIMIT 1
  ) IS TRUE`;
}

function eligiblePlainStopSql() {
  const currentOwner = sql`EXISTS (
    SELECT 1 FROM LATERAL (
      SELECT * FROM ${agents} WHERE ${agents.id} = ${effectAddress().agentId} LIMIT 1
    ) exit_owner
    WHERE exit_owner.task_id = ${taskEffects.taskId}
      AND exit_owner.runtime_id = ${taskEffects.runtimeId}
      AND exit_owner.turn_incarnation_id = ${taskEffects.spawnIncarnationId}
      AND exit_owner.execution_generation = ${taskEffects.executionGeneration}
  )`;
  return sql`((${taskEffects.state} = 'ambiguous'
    AND (${taskEffects.payload}->>'reason' IS DISTINCT FROM 'idle_ttl' OR NOT ${currentOwner}))
    OR (${taskEffects.state} = 'leased' AND NOT ${currentOwner}))`;
}

/** The candidate scan and the locked settlement use the same journal predicates. */
export function stoppedRuntimeEvidenceSql(exitId?: string): SQL {
  return sql`(${isUnexcludedStopSql()} AND ${eligiblePlainStopSql()} AND ${exactExitSql(exitId)})`;
}
