import { sql, type SQL } from "drizzle-orm";
import { agentExecutionPausedSql } from "@/server/task-state/pause-policy";

/**
 * Whether the pass is `queued` in a round that still runs. Together with
 * {@link validatorTakesPassSql} it answers whether `promoteDeferredValidationPasses`
 * can move the pass now. The sweep and the runtime safety check share both, so
 * the check never wakes a runtime for a pass the sweep would skip. A pass that
 * waits for a runtime or goal slot still counts, because only the promoter's
 * locked admission can tell.
 */
export function queuedPassOpenSql(pass: SQL): SQL {
  return sql`${pass}.status = 'queued'
    AND (SELECT own.status = 'running' FROM validation_rounds own WHERE own.id = ${pass}.round_id)`;
}

/**
 * Whether the validator can take a queued pass now: its execution is not
 * paused, its recycle stop is confirmed, and it has no armed retry marker and
 * no running pass. The running-pass read can visit every pass the validator
 * ever had, so evaluate this once per validator, not once per queued pass. Its
 * `OFFSET 0` keeps the planner off the index of every running pass. The pause
 * read covers the validator's own task and the task of every pass queued for it.
 */
export function validatorTakesPassSql(validatorId: SQL): SQL {
  return sql`(SELECT host.retry_not_before IS NULL AND (host.validator_recycle_token IS NULL
      OR host.validator_recycle_stop_confirmed_at IS NOT NULL)
      FROM agents host WHERE host.id = ${validatorId})
    AND (SELECT true FROM (SELECT v.status FROM validations v
      WHERE v.validator_agent_id = ${validatorId} OFFSET 0) peer
      WHERE peer.status = 'running' LIMIT 1) IS NULL
    AND NOT ${agentExecutionPausedSql(validatorId)}`;
}

/**
 * Whether the runtime hosts a validator that can take a queued pass now. A range
 * probe over the runtime's agent ids comes first, so a runtime with no queued
 * pass near it never visits its retained agents one by one. After that each
 * agent costs one lookup, and each validator with a waiting pass one readiness
 * read. The `OFFSET 0` keeps the read on the runtime's agents: under the LIMIT
 * the planner would otherwise expect an early match and scan every runtime's
 * agents.
 */
export function runtimeDeferredValidationReadySql(runtimeId: string | SQL): SQL {
  const boundary = (direction: SQL) => sql`(SELECT id FROM agents
    WHERE runtime_id = ${runtimeId} ORDER BY id ${direction} LIMIT 1)`;
  return sql`coalesce(CASE WHEN (SELECT true FROM validations near WHERE near.status = 'queued'
      AND near.validator_agent_id BETWEEN ${boundary(sql`ASC`)} AND ${boundary(sql`DESC`)} LIMIT 1)
    THEN (SELECT true
      FROM (SELECT id FROM agents WHERE runtime_id = ${runtimeId} OFFSET 0) hosted
      CROSS JOIN LATERAL (SELECT q.validator_agent_id id FROM validations q
        WHERE q.validator_agent_id = hosted.id AND ${queuedPassOpenSql(sql`q`)} LIMIT 1) pass
      WHERE ${validatorTakesPassSql(sql`pass.id`)}
      LIMIT 1) END, false)`;
}
