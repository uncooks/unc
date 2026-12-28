import { and, eq, gte, or, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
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

/**
 * Whether a journaled exit proves that its process ended. A reconnect snapshot
 * can overtake a stored exit, which remains proof while its owner is absent:
 * `unknown` without a pid.
 */
export function exitEvidenceSql(payload: SQLWrapper, ownerAbsent: SQL): SQL {
  return sql`(${payload}->>'streamObsoleteReason' IS NULL
    OR (${payload}->>'streamObsoleteReason' = 'sequence_superseded' AND ${ownerAbsent}))`;
}

/**
 * Process-death evidence for the exact incarnation a stop targeted:
 * its exit, a covered exit replay for an absent owner, or a runtime snapshot
 * reconciliation after the stop that reports it absent. A stop ACK or a socket
 * close is not evidence: the process may still be running.
 */
export async function exactStoppedProcessEvidence(
  tx: AppDb | Tx,
  agent: Pick<typeof agents.$inferSelect, "id" | "taskId" | "state" | "pid">,
  stop: Pick<
    typeof taskEffects.$inferSelect,
    "runtimeId" | "executionGeneration" | "spawnIncarnationId" | "createdAt"
  >,
): Promise<boolean> {
  const [absence] = await tx
    .select({ id: events.id })
    .from(events)
    .where(
      and(
        eq(events.lifecycleAgentId, agent.id),
        eq(events.lifecycleTaskId, agent.taskId),
        sql`${events.payload}->>'runtimeId' = ${stop.runtimeId}`,
        sql`(${events.payload}->>'executionGeneration')::integer = ${stop.executionGeneration}`,
        sql`${events.payload}->>'spawnIncarnationId' = ${stop.spawnIncarnationId}`,
        or(
          and(
            eq(events.eventType, "AgentLifecycleExited"),
            exitEvidenceSql(
              events.payload,
              agent.state === "unknown" && agent.pid === null ? sql`true` : sql`false`,
            ),
          ),
          and(
            eq(events.eventType, "AgentLifecycleReconciled"),
            eq(events.source, "runtime"),
            sql`${events.payload}->>'streamObsoleteReason' IS NULL`,
            // Older facts have no flag; a snapshot that listed the owner is not absence.
            sql`${events.payload}->>'processAbsent' IS DISTINCT FROM 'false'`,
            gte(events.createdAt, stop.createdAt),
            sql`${events.payload}->>'state' = 'unknown'`,
            sql`${events.payload}->>'runtimeObservedState' = 'unknown'`,
            sql`${events.payload}->>'pid' IS NULL`,
            sql`${events.payload}->>'turnEpoch' IS NULL`,
          ),
        ),
      ),
    )
    .limit(1);
  return absence !== undefined;
}
