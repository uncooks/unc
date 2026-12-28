import { sql, type SQL } from "drizzle-orm";
import { agentExecutionPausedSql } from "@/server/task-state/pause-policy";

/**
 * A `queued` pass that `promoteDeferredValidationPasses` can move now. It leaves
 * out what the promoter would keep waiting on: a paused task, a validator with
 * an unconfirmed recycle stop, an armed retry marker or another running pass.
 * The sweep and the runtime safety check share it, so the check never wakes a
 * runtime for a pass the sweep would skip.
 *
 * Every read is one lookup by the pass's own keys, so its cost follows the
 * queued passes and never the agents or the running passes of other validators.
 * The pause read is the validator's: it covers its own task and the task of
 * every pass queued for it, this one included.
 */
export function deferredValidationReadySql(pass: SQL): SQL {
  const validatorId = sql`${pass}.validator_agent_id`;
  return sql`(${pass}.status = 'queued'
    AND (SELECT host.retry_not_before IS NULL AND (host.validator_recycle_token IS NULL
      OR host.validator_recycle_stop_confirmed_at IS NOT NULL)
      FROM agents host WHERE host.id = ${validatorId})
    AND (SELECT own.status = 'running' FROM validation_rounds own WHERE own.id = ${pass}.round_id)
    AND NOT (SELECT bool_or(peer.status = 'running') FROM validations peer
      WHERE peer.validator_agent_id = ${validatorId})
    AND NOT ${agentExecutionPausedSql(validatorId)})`;
}

/**
 * Whether the runtime hosts a validator with a ready queued pass. A range probe
 * over the runtime's agent ids comes first, so a runtime with no queued pass
 * near it never visits its retained agents one by one. After that each agent
 * costs one lookup, and the rest is read only for a queued pass. Both `OFFSET 0`
 * fences keep that order: under the outer LIMIT the planner would otherwise
 * expect an early match and scan every runtime's agents.
 */
export function runtimeDeferredValidationReadySql(runtimeId: string | SQL): SQL {
  const boundary = (direction: SQL) => sql`(SELECT id FROM agents
    WHERE runtime_id = ${runtimeId} ORDER BY id ${direction} LIMIT 1)`;
  return sql`coalesce(CASE WHEN (SELECT true FROM validations near WHERE near.status = 'queued'
      AND near.validator_agent_id BETWEEN ${boundary(sql`ASC`)} AND ${boundary(sql`DESC`)} LIMIT 1)
    THEN (SELECT true
      FROM (SELECT id FROM agents WHERE runtime_id = ${runtimeId} OFFSET 0) hosted
      CROSS JOIN LATERAL (SELECT q.* FROM validations q
        WHERE q.validator_agent_id = hosted.id AND q.status = 'queued' OFFSET 0) pass
      WHERE ${deferredValidationReadySql(sql`pass`)}
      LIMIT 1) END, false)`;
}
