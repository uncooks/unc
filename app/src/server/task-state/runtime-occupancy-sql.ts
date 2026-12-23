import { MAX_RUNTIME_AGENTS } from "@/lib/runtime-limits";
import { sql, type SQL } from "drizzle-orm";

/** SQL twin of `effectiveRuntimeMaxAgents`: a null limit is the shared default. */
export function effectiveRuntimeMaxAgentsSql(column: SQL): SQL<number> {
  // A compile-time integer literal keeps bind-parameter numbering of embedding queries stable.
  const limit = sql.raw(String(MAX_RUNTIME_AGENTS));
  return sql<number>`least(coalesce(${column}, ${limit}), ${limit})`;
}

/** A paired source reservation belongs to its active fork-source wake. */
function runtimeForkSourceReservedSql(source: SQL, batchId?: SQL): SQL<boolean> {
  return sql<boolean>`((SELECT true FROM task_effects batch
    WHERE batch.effect_kind='db_repair' AND batch.state IN ('pending','leased','ambiguous')
      AND batch.payload->>'repairKey' LIKE 'fork_batch:%'
      AND (batch.payload->'forkBatch'->>'sourceAgentId')::integer=${source}
      AND batch.payload->'forkBatch'->>'sourceGeneration'=(SELECT reservation_source.execution_generation::text FROM agents reservation_source WHERE reservation_source.id=${source})
      AND batch.payload->'forkBatch'->>'sourceReserved'='true'
      ${batchId ? sql`AND batch.payload->'forkBatch'->>'batchId'=${batchId}` : sql``}
      AND (SELECT wake.state FROM task_effects wake
        WHERE wake.id=batch.payload->'forkBatch'->>'wakeEffectId' LIMIT 1)
          IN ('pending','leased','ambiguous')
    LIMIT 1) IS TRUE)`;
}

/** One slot for the fork, plus at most one for its source process. */
export const MAX_FORK_START_SLOTS = 2;

/** Retained captures need no source process; fresh capture needs a live or reserved source. */
export function runtimeForkSlotRequirementSql(fork: SQL): SQL<number> {
  return sql<number>`CASE WHEN (${fork}.reissued AND ${fork}.capture_id IS NOT NULL)
    OR (SELECT fork_source.pid IS NOT NULL FROM agents fork_source
      WHERE fork_source.id=${fork}.source_agent_id LIMIT 1) IS TRUE
    OR ${runtimeForkSourceReservedSql(sql`${fork}.source_agent_id`, sql`${fork}.batch_id`)} THEN 1 ELSE ${sql.raw(String(MAX_FORK_START_SLOTS))} END`;
}

/** Exact unsent ownership, shared by admission, occupancy and waiting presentation. */
export function runtimeUnsentStartOwnerSql(input: {
  effect: SQL;
  agent: SQL;
  state?: SQL;
}): SQL<boolean> {
  const { effect: e, agent: a, state: s } = input;
  return sql<boolean>`${e}.effect_kind IN ('runtime_spawn','runtime_wake')
    AND ${e}.state IN ('pending','leased') AND ${e}.dispatched_at IS NULL
    AND ${e}.task_id=${a}.task_id AND ${e}.agent_id=${a}.id::text AND ${e}.target=${e}.agent_id
    AND ${e}.runtime_id=${a}.runtime_id AND ${e}.execution_generation=${a}.execution_generation
    AND ${e}.spawn_incarnation_id IS NOT DISTINCT FROM ${a}.turn_incarnation_id
    AND ${a}.pid IS NULL
    ${s ? sql`AND ${s}.phase <> 'closed' AND NOT (${s}.phase='assess' AND ${s}.assess_mode='dormant')` : sql``}`;
}

/** One admitted resume owns capacity through predecessor proof and successor handoff. */
function runtimeResumeReservedSql(agent: SQL): SQL<boolean> {
  return sql<boolean>`EXISTS (SELECT 1 FROM task_agent_resume_owners resume
    WHERE resume.agent_id=${agent}.id AND resume.task_id=${agent}.task_id
      AND resume.runtime_id=${agent}.runtime_id AND resume.state IN ('admitted','launching')
      AND CASE WHEN resume.state='launching' THEN
        resume.successor_execution_generation=${agent}.execution_generation
        AND resume.successor_spawn_incarnation_id IS NOT DISTINCT FROM ${agent}.turn_incarnation_id
      ELSE resume.predecessor_execution_generation=${agent}.execution_generation
        AND resume.predecessor_spawn_incarnation_id IS NOT DISTINCT FROM ${agent}.turn_incarnation_id END
    OFFSET 0)`;
}

/** Retained exact stops carry physical ambiguity until authoritative stop settlement. */
function runtimePauseStopPendingSql(agent: SQL): SQL<boolean> {
  return sql<boolean>`EXISTS (SELECT 1 FROM task_effects retained_stop
    WHERE retained_stop.agent_id=${agent}.id::text AND retained_stop.task_id=${agent}.task_id
      AND retained_stop.runtime_id=${agent}.runtime_id
      AND retained_stop.effect_kind='runtime_stop' AND retained_stop.state IN ('pending','leased','ambiguous')
      AND retained_stop.spawn_incarnation_id IS NOT NULL
      AND retained_stop.payload->'taskPause'->>'pauseEventId' IS NOT NULL
      AND (retained_stop.payload->'taskPause'->>'resumeOwnerId' IS NOT NULL
        OR retained_stop.payload->'taskPause'->>'cancelledForkRootAttemptId' IS NOT NULL)
    OFFSET 0)`;
}

/**
 * State-independent physical occupancy, including unconfirmed predecessor processes.
 * OFFSET 0 keeps each probe on its index; unfenced, each is also planned as a hashed subplan.
 */
export function runtimeCommittedAgentSql(agent: SQL, _now: Date | SQL): SQL<boolean> {
  return sql<boolean>`(${runtimeResumeReservedSql(agent)} OR ${runtimePauseStopPendingSql(agent)} OR ${agent}.pid IS NOT NULL OR ${agent}.process_unconfirmed_at IS NOT NULL
    OR ${runtimeForkSourceReservedSql(sql`${agent}.id`)}
    OR EXISTS (SELECT 1 FROM fork_spawn_attempts committed_fork WHERE committed_fork.agent_id=${agent}.id
      AND committed_fork.task_id=${agent}.task_id AND committed_fork.runtime_id=${agent}.runtime_id
      AND committed_fork.generation=${agent}.execution_generation AND committed_fork.incarnation=${agent}.turn_incarnation_id
      AND committed_fork.state='dispatching' OFFSET 0)
    OR EXISTS (SELECT 1 FROM task_effects committed WHERE committed.agent_id = ${agent}.id::text
      AND committed.task_id = ${agent}.task_id AND committed.runtime_id = ${agent}.runtime_id
      AND committed.execution_generation = ${agent}.execution_generation
      AND committed.spawn_incarnation_id IS NOT DISTINCT FROM ${agent}.turn_incarnation_id
      AND committed.effect_kind IN ('runtime_spawn','runtime_wake')
      AND committed.state IN ('pending','leased','ambiguous')
      AND (committed.dispatched_at IS NOT NULL OR committed.state = 'ambiguous') OFFSET 0)
    OR (${agent}.state IN ('idle','working','dreaming') AND NOT EXISTS (
      SELECT 1 FROM task_effects unsent JOIN task_states unsent_state ON unsent_state.task_id=unsent.task_id
      WHERE ${runtimeUnsentStartOwnerSql({ effect: sql`unsent`, agent, state: sql`unsent_state` })} OFFSET 0)))`;
}

/**
 * Enumerate physical evidence from partial indexes, never from stopped agent history.
 * Bound each arm before deduplication: any saturated arm alone proves saturation.
 * Lateral PK probes keep effect/fork evidence from choosing history-sized hash joins.
 */
export function runtimeCommittedAgentIdsSql(input: {
  runtimeId: string | SQL;
  limit?: number;
  excludedAgentIds?: readonly number[];
}): SQL {
  const excluded = input.excludedAgentIds?.length
    ? sql`AND a.id NOT IN (${sql.join(
        input.excludedAgentIds.map((id) => sql`${id}`),
        sql`, `,
      )})`
    : sql``;
  const limit = input.limit === undefined ? sql`` : sql`LIMIT ${input.limit}`;
  const arms = [
    sql`SELECT a.id FROM task_agent_resume_owners resume
      JOIN agents a ON a.id=resume.agent_id AND a.task_id=resume.task_id AND a.runtime_id=resume.runtime_id
      WHERE resume.runtime_id=${input.runtimeId} AND resume.state IN ('admitted','launching')
        AND ${runtimeResumeReservedSql(sql`a`)}`,

    sql`SELECT a.id FROM task_effects retained_stop
      JOIN LATERAL (SELECT * FROM agents evidence_agent WHERE evidence_agent.id=CASE WHEN retained_stop.agent_id ~ '^[0-9]{1,10}$' THEN retained_stop.agent_id::bigint END OFFSET 0) a
        ON a.id::text=retained_stop.agent_id AND a.task_id=retained_stop.task_id
      WHERE retained_stop.runtime_id=${input.runtimeId} AND retained_stop.effect_kind='runtime_stop'
        AND retained_stop.state IN ('pending','leased','ambiguous') AND retained_stop.spawn_incarnation_id IS NOT NULL
        AND retained_stop.payload->'taskPause'->>'pauseEventId' IS NOT NULL
        AND (retained_stop.payload->'taskPause'->>'resumeOwnerId' IS NOT NULL
          OR retained_stop.payload->'taskPause'->>'cancelledForkRootAttemptId' IS NOT NULL)`,
    sql`SELECT a.id FROM agents a WHERE a.runtime_id=${input.runtimeId} AND a.pid IS NOT NULL`,
    sql`SELECT a.id FROM agents a WHERE a.runtime_id=${input.runtimeId} AND a.process_unconfirmed_at IS NOT NULL`,
    sql`SELECT DISTINCT a.id FROM task_effects batch
      JOIN LATERAL (SELECT * FROM agents evidence_agent
        WHERE evidence_agent.id=(batch.payload->'forkBatch'->>'sourceAgentId')::integer
        OFFSET 0) a ON true
      JOIN task_effects wake ON wake.id=batch.payload->'forkBatch'->>'wakeEffectId'
      WHERE batch.effect_kind='db_repair' AND batch.state IN ('pending','leased','ambiguous')
        AND batch.payload->>'repairKey' LIKE 'fork_batch:%'
        AND batch.payload->'forkBatch'->>'sourceReserved'='true'
        AND batch.payload->'forkBatch'->>'sourceGeneration'=a.execution_generation::text
        AND wake.state IN ('pending','leased','ambiguous')
        AND a.runtime_id=${input.runtimeId}`,
    sql`SELECT a.id FROM fork_spawn_attempts f
      JOIN LATERAL (SELECT * FROM agents evidence_agent WHERE evidence_agent.id=f.agent_id OFFSET 0) a
        ON a.task_id=f.task_id AND a.runtime_id=f.runtime_id
        AND a.execution_generation=f.generation AND a.turn_incarnation_id=f.incarnation
      WHERE f.runtime_id=${input.runtimeId} AND f.state='dispatching'`,
    sql`SELECT a.id FROM task_effects e
      JOIN LATERAL (SELECT * FROM agents evidence_agent
        WHERE evidence_agent.id=CASE WHEN e.agent_id ~ '^[0-9]{1,10}$' THEN e.agent_id::bigint END
        OFFSET 0) a ON e.agent_id=a.id::text AND a.task_id=e.task_id AND a.runtime_id=e.runtime_id
        AND a.execution_generation=e.execution_generation
        AND a.turn_incarnation_id IS NOT DISTINCT FROM e.spawn_incarnation_id
      WHERE e.runtime_id=${input.runtimeId}
        AND e.effect_kind IN ('runtime_spawn','runtime_wake')
        AND e.state IN ('pending','leased','ambiguous')
        AND (e.dispatched_at IS NOT NULL OR e.state='ambiguous')`,
    sql`SELECT a.id FROM runtime_live a WHERE NOT EXISTS (
      SELECT 1 FROM runtime_unsent e JOIN runtime_unsent_tasks s ON s.task_id=e.task_id
      WHERE e.agent_id=a.id::text AND e.task_id=a.task_id
        AND e.execution_generation=a.execution_generation
        AND e.spawn_incarnation_id IS NOT DISTINCT FROM a.turn_incarnation_id)`,
  ];
  return sql`WITH runtime_live AS MATERIALIZED (
    SELECT id, task_id, execution_generation, turn_incarnation_id FROM agents
    WHERE runtime_id=${input.runtimeId} AND state IN ('idle','working','dreaming')
      AND pid IS NULL AND process_unconfirmed_at IS NULL
  ), runtime_unsent AS MATERIALIZED (
    SELECT task_id, agent_id, execution_generation, spawn_incarnation_id FROM task_effects
    WHERE runtime_id=${input.runtimeId} AND effect_kind IN ('runtime_spawn','runtime_wake')
      AND state IN ('pending','leased') AND dispatched_at IS NULL AND agent_id=target
  ), runtime_unsent_tasks AS MATERIALIZED (
    SELECT s.task_id FROM (SELECT DISTINCT task_id FROM runtime_unsent) wanted
    JOIN task_states s ON s.task_id=wanted.task_id
    WHERE s.phase <> 'closed' AND NOT (s.phase='assess' AND s.assess_mode='dormant')
  ) ${sql.join(
    arms.map((arm) => sql`(${arm} ${excluded} ${limit})`),
    sql` UNION `,
  )} ${limit}`;
}
