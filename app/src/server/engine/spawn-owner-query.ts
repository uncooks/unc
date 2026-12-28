import { sql, type SQL } from "drizzle-orm";
import { exitEvidenceSql } from "@/server/task-state/effects/stop-journal";

interface SpawnOwnerIdentityQuery {
  agentId: number | SQL;
  executionGeneration: number | SQL;
  taskId?: string | SQL;
}

/**
 * The absence check names the three event types in one plain list, the
 * predicate of `events_agent_process_absence_idx`, so one scan by agent and
 * time can answer it. The lifecycle key implies the fact's agent and task;
 * naming those too only invites scans of wider indexes. `OFFSET 0` keeps the
 * check correlated, which lets the wake's time bound that scan.
 */
function succeededWakeInputOwnerSql<T>(
  select: SQL<T>,
  identity: SpawnOwnerIdentityQuery,
  notificationId?: string,
): SQL<T | null> {
  return sql`(SELECT ${select} FROM (
    SELECT e.id, e.created_at, e.spawn_incarnation_id, a.state FROM task_effects e
    JOIN agents a ON a.id = ${identity.agentId} AND a.task_id = e.task_id
      AND a.runtime_id = e.runtime_id AND a.execution_generation = e.execution_generation
      AND a.turn_incarnation_id = e.spawn_incarnation_id AND a.pid IS NULL
    JOIN pending_agent_inputs i ON i.target_agent_id = a.id AND i.dispatch_claimed_at IS NULL
      ${notificationId === undefined ? sql`` : sql`AND i.notification_id = ${notificationId}`}
    WHERE e.effect_kind = 'runtime_wake' AND e.state = 'succeeded'
      AND e.agent_id = (${identity.agentId})::text AND e.target = (${identity.agentId})::text
      AND e.execution_generation = ${identity.executionGeneration}
      ${identity.taskId === undefined ? sql`` : sql`AND e.task_id = ${identity.taskId}`}
    ORDER BY e.created_at DESC, e.id DESC LIMIT 1
  ) owner WHERE NOT EXISTS (
    SELECT 1 FROM events ev WHERE ev.lifecycle_agent_id = ${identity.agentId}
      AND ev.event_type IN ('AgentLifecycleExited', 'AgentLifecycleSpawnFailed', 'AgentLifecycleReconciled')
      AND ev.created_at >= owner.created_at
      AND ev.payload->>'spawnIncarnationId' = owner.spawn_incarnation_id
      AND ev.payload->>'executionGeneration' = (${identity.executionGeneration})::text
      AND CASE ev.event_type
        WHEN 'AgentLifecycleExited'
        THEN ${exitEvidenceSql(sql`ev.payload`, sql`owner.state = 'unknown'`)}
        WHEN 'AgentLifecycleReconciled'
        THEN ev.payload->>'streamObsoleteReason' IS NULL AND ev.payload->>'pid' IS NULL
          AND ev.payload->>'runtimeObservedState' = 'unknown'
        ELSE ev.payload->>'streamObsoleteReason' IS NULL END
    OFFSET 0
  ))`;
}

/** A successful wake retains input ownership until exact process-absence evidence arrives. */
export function succeededWakeInputOwnerIdSql(
  identity: SpawnOwnerIdentityQuery,
  notificationId?: string,
): SQL<string | null> {
  return succeededWakeInputOwnerSql(sql<string>`owner.id`, identity, notificationId);
}

/** Pending, leased and ambiguous starts take precedence over a successful wake's input owner. */
export function competingSpawnOwnerIdSql(identity: SpawnOwnerIdentityQuery): SQL<string | null> {
  return sql`coalesce((SELECT e.id FROM task_effects e
    WHERE e.effect_kind IN ('runtime_spawn', 'runtime_wake')
      AND e.state IN ('pending', 'leased', 'ambiguous')
      AND e.agent_id = (${identity.agentId})::text
      AND e.execution_generation = ${identity.executionGeneration}
      ${identity.taskId === undefined ? sql`` : sql`AND e.task_id = ${identity.taskId}`}
    LIMIT 1), ${succeededWakeInputOwnerIdSql(identity)})`;
}

/** Exact process-less agent eligibility for one effect row (including terminal rows). */
export function agentStartOwnerEffectRelevantSql(
  alias: "armed_start" | "task_effects" = "task_effects",
): SQL<boolean> {
  const e = sql.identifier(alias);
  return sql<boolean>`EXISTS (SELECT 1 FROM agents WHERE agents.pid IS NULL
    AND ${e}.task_id = agents.task_id AND (
      ((${e}.effect_kind = 'agent_spawn_request'
          OR (${e}.effect_kind = 'db_repair' AND ${e}.payload->>'repairKey' LIKE 'agent_spawn:%'))
        AND ${e}.target = agents.id::text || ':' || agents.execution_generation::text)
      OR (${e}.effect_kind = 'db_repair' AND ${e}.target = agents.id::text AND (
        ${e}.payload->>'repairKey' = 'conversation_revive:' || agents.id::text || ':' || agents.execution_generation::text
        OR ${e}.payload->>'repairKey' LIKE 'conversation_wake:' || agents.id::text || ':' || agents.execution_generation::text || ':%'))
      OR (${e}.effect_kind IN ('runtime_spawn', 'runtime_wake')
        AND ${e}.agent_id = agents.id::text AND ${e}.execution_generation = agents.execution_generation
        AND ${e}.runtime_id = agents.runtime_id AND ${e}.spawn_incarnation_id = agents.turn_incarnation_id
        AND agents.runtime_spawn_terminal_incarnation_id IS DISTINCT FROM agents.turn_incarnation_id)
    ))`;
}

/**
 * Whether the outer agent row names a process that does not exist yet. The
 * terminal marker excludes a process that has ended, so a crashed agent never
 * reads as starting. Start requests that have not named a process do not count.
 */
export function agentStartInProgressSql(): SQL<boolean> {
  return sql<boolean>`(agents.pid IS NULL AND agents.runtime_id IS NOT NULL
    AND agents.turn_incarnation_id IS NOT NULL AND (
      (agents.runtime_spawn_accepted_incarnation_id = agents.turn_incarnation_id
        AND agents.runtime_spawn_terminal_incarnation_id IS DISTINCT FROM agents.turn_incarnation_id)
      OR EXISTS (SELECT 1 FROM task_effects armed_start
        WHERE armed_start.task_id = agents.task_id AND armed_start.agent_id = agents.id::text
          AND armed_start.state IN ('pending', 'leased', 'ambiguous')
          AND armed_start.effect_kind IN ('runtime_spawn', 'runtime_wake')
          AND ${agentStartOwnerEffectRelevantSql("armed_start")})
      OR (agents.retry_not_before IS NOT NULL AND EXISTS (SELECT 1 FROM events ev
        WHERE ev.id = agents.last_lifecycle_event_id
          AND ev.event_type = 'AgentLifecycleSpawnFailed'
          AND ev.payload->>'spawnIncarnationId' = agents.turn_incarnation_id))))`;
}

/** Input mutations affect start status only for an exact process-less successful wake. */
export function taskHasSucceededWakeCandidateSql(taskId: string | SQL): SQL<boolean> {
  return sql<boolean>`EXISTS (SELECT 1 FROM task_effects e JOIN agents a
    ON a.task_id = e.task_id AND a.id::text = e.agent_id
      AND a.runtime_id = e.runtime_id AND a.execution_generation = e.execution_generation
      AND a.turn_incarnation_id = e.spawn_incarnation_id AND a.pid IS NULL
    WHERE e.task_id = ${taskId} AND e.effect_kind = 'runtime_wake' AND e.state = 'succeeded')`;
}

/** Live start effects for the outer agent row, scoped through the task indexes. */
export function agentStartOwnerCreatedAtSql(): SQL<Date | null> {
  const succeededWake = succeededWakeInputOwnerSql(sql<Date>`owner.created_at`, {
    agentId: sql`agents.id`,
    executionGeneration: sql`agents.execution_generation`,
    taskId: sql`agents.task_id`,
  });
  // LEAST skips nulls so either owner can supply the timestamp. Each lookup
  // keeps its own indexed predicates instead of joining the wake back by id.
  // Only an unclaimed input keeps a succeeded wake's ownership, so agents
  // without one skip the wake and lifecycle history.
  return sql<Date | null>`CASE WHEN agents.pid IS NULL THEN least(
    (SELECT min(e.created_at) FROM task_effects e
      WHERE e.task_id = agents.task_id AND e.state IN ('pending', 'leased', 'ambiguous') AND (
        ((e.effect_kind = 'agent_spawn_request'
            OR (e.effect_kind = 'db_repair' AND e.payload->>'repairKey' LIKE 'agent_spawn:%'))
          AND e.target = agents.id::text || ':' || agents.execution_generation::text)
        OR (e.effect_kind = 'db_repair' AND e.target = agents.id::text AND (
          e.payload->>'repairKey' = 'conversation_revive:' || agents.id::text || ':' || agents.execution_generation::text
          OR e.payload->>'repairKey' LIKE 'conversation_wake:' || agents.id::text || ':' || agents.execution_generation::text || ':%'))
        OR (e.effect_kind IN ('runtime_spawn', 'runtime_wake')
          AND e.agent_id = agents.id::text AND e.execution_generation = agents.execution_generation
          AND e.runtime_id = agents.runtime_id AND e.spawn_incarnation_id = agents.turn_incarnation_id
          AND agents.runtime_spawn_terminal_incarnation_id IS DISTINCT FROM agents.turn_incarnation_id)
      )),
    CASE WHEN EXISTS (SELECT 1 FROM pending_agent_inputs unclaimed
      WHERE unclaimed.target_agent_id = agents.id AND unclaimed.dispatch_claimed_at IS NULL)
      THEN ${succeededWake} END
  ) END`;
}
