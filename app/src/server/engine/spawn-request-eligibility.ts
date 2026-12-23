import { retiredStopReasonSql } from "@/server/db/lifecycle";
import { timestamptzArg } from "@/server/db/clock-arg";
import {
  agentOwnTaskUnpausedSql,
  taskExecutionUnpausedSql,
} from "@/server/task-state/pause-policy";
import { sql, type SQL } from "drizzle-orm";
import { runtimeTaskEligibleSql } from "@/server/runtime/ownership";
import { runtimePlaceableSql } from "@/server/runtime/presence";

/** One exact wake chain for conversion, legacy wait accounting and FIFO demand. */
export function coordinatorWakeEvidenceSql(
  parentId: string | SQL,
  taskId: string | SQL,
  cycle: number | SQL,
) {
  return sql`
    SELECT repair.state AS parent_state, repair.result IS NOT NULL AS converted,
      wake.state AS child_state, coalesce(wake.last_error, repair.last_error) AS reason,
      coordinator.id IS NOT NULL AS current_owner
    FROM task_effects repair
    LEFT JOIN task_effects wake ON wake.id = repair.result->>'childEffectId'
      AND wake.task_id = repair.task_id AND wake.origin_cycle = repair.origin_cycle
      AND wake.effect_kind = 'runtime_wake' AND wake.agent_id = repair.target
      AND wake.execution_generation::text = repair.result->>'executionGeneration'
      AND wake.spawn_incarnation_id = repair.result->>'spawnIncarnationId'
    LEFT JOIN agents coordinator ON coordinator.task_id = wake.task_id
      AND coordinator.id::text = wake.agent_id AND coordinator.wire_name = 'coordinator'
      AND coordinator.runtime_id = wake.runtime_id
      AND coordinator.execution_generation = wake.execution_generation
      AND coordinator.turn_incarnation_id = wake.spawn_incarnation_id
    WHERE repair.id = ${parentId} AND repair.task_id = ${taskId} AND repair.origin_cycle = ${cycle}
      AND repair.effect_kind = 'db_repair' AND repair.payload ? 'invalidationBinding'
      AND starts_with(repair.payload->>'repairKey','conversation_wake:' || repair.target || ':')
      AND split_part(repair.payload->>'repairKey', ':', 5) = repair.payload->>'invalidationBinding'`;
}

/** Conversion-time gates shared by request placement and FIFO predecessor reads. */
export function spawnRequestConversionEligibilitySql(input: {
  effect: SQL;
  agent: SQL;
  task: SQL;
  state: SQL;
  now: Date | SQL;
  /** The joined agent, task and state are already bound to the same task ID. */
  ownTaskJoined?: boolean;
  /** The caller applies pause policy to the agent and its own task. */
  pauseCheckedByCaller?: boolean;
}): SQL<boolean> {
  const { effect: e, agent: a, task: t, state: s } = input;
  return sql<boolean>`(
    coalesce(${e}.execution_generation, CASE WHEN split_part(${e}.target, ':', 2) ~ '^[0-9]{1,9}$' THEN split_part(${e}.target, ':', 2)::integer END) = ${a}.execution_generation
    AND CASE WHEN ${e}.payload ? 'coordinatorWakeId' THEN EXISTS (
      SELECT 1 FROM (${coordinatorWakeEvidenceSql(sql`${e}.payload->>'coordinatorWakeId'`, sql`${e}.task_id`, sql`${e}.origin_cycle`)}) dependency
      WHERE dependency.current_owner AND dependency.child_state = 'succeeded'
    ) ELSE true END
    AND ${a}.pid IS NULL AND ${a}.state IN ('unknown', 'errored')
    AND ${
      input.pauseCheckedByCaller
        ? sql`true`
        : input.ownTaskJoined
          ? agentOwnTaskUnpausedSql(a, s)
          : taskExecutionUnpausedSql({ taskId: sql`${t}.id`, agentId: sql`${a}.id` })
    }
    AND ${s}.phase <> 'closed' AND NOT (${s}.phase = 'assess' AND ${s}.assess_mode = 'dormant')
    AND (NOT (${retiredStopReasonSql(sql`${a}.stop_reason`)}) OR ${e}.payload->>'restartBudget' = 'manual_reset')
    AND coalesce(${a}.stop_reason, '') NOT LIKE 'manual_replacement:%'
    AND NOT EXISTS (SELECT 1 FROM task_effects rollover WHERE rollover.task_id = ${t}.id AND rollover.origin_cycle = ${s}.cycle AND rollover.effect_kind = 'conversation_branch_rollover' AND rollover.state IN ('pending','leased','ambiguous','dead'))
    AND NOT EXISTS (SELECT 1 FROM task_effects fork_owner
      WHERE fork_owner.task_id = ${t}.id AND fork_owner.effect_kind = 'db_repair'
        AND fork_owner.state IN ('pending', 'leased', 'ambiguous')
        AND fork_owner.payload->'dreamWake'->>'mode' = 'fork_source'
        AND EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(fork_owner.payload->'dreamWake'->'batch', '[]'::jsonb)) member
          WHERE member->>'agentId' = ${a}.id::text))
    AND NOT EXISTS (SELECT 1 FROM fork_spawn_attempts fork_target
      WHERE fork_target.agent_id = ${a}.id AND fork_target.task_id=${a}.task_id
        AND fork_target.generation=${a}.execution_generation AND fork_target.incarnation=${a}.turn_incarnation_id
        AND fork_target.runtime_id=${a}.runtime_id
        AND fork_target.state IN ('waiting_slot', 'dispatching', 'reissue_pending'))
    AND (coalesce(${e}.payload->>'restartBudget', 'charge') = 'manual_reset'
      OR coalesce(${a}.error_type,'') NOT IN ('spawn_failed','repo_not_ready','code_target_spawn_refused','restart_loop'))
    AND (coalesce(${e}.payload->>'restartBudget','charge') = 'manual_reset'
      OR ${e}.payload->>'purpose' = 'runtime_reconnect'
      OR EXISTS (SELECT 1 FROM pending_agent_inputs demand WHERE demand.target_agent_id=${a}.id AND (demand.dispatch_claimed_at IS NULL OR (${a}.stop_reason='idle_ttl' AND ${a}.intentional_stop_at IS NOT NULL) OR ${a}.runtime_spawn_accepted_connection_seq IS NULL)))
    AND (${a}.validator_recycle_token IS NULL OR ${a}.validator_recycle_stop_confirmed_at IS NOT NULL)
    AND (coalesce(${e}.payload->>'restartBudget', 'charge') = 'manual_reset'
      OR ((${a}.retry_not_before IS NULL OR ${a}.retry_not_before <= ${timestamptzArg(input.now)})
        AND (${a}.retry_reason IS DISTINCT FROM 'quota_exceeded' OR coalesce((SELECT p.auto_resume_on_quota FROM projects p WHERE p.id=${t}.project_id),false))))
  )`;
}

/** A request is attributed only to a selected, task-eligible runtime. */
export function spawnRequestTargetRuntimeSql(_effect: SQL, agent: SQL, task: SQL): SQL {
  return sql`coalesce((SELECT v.reserved_runtime_id FROM validations v
    WHERE v.validator_agent_id = ${agent}.id AND v.validator_execution_generation = ${agent}.execution_generation
      AND v.status = 'running' AND v.reserved_runtime_id IS NOT NULL LIMIT 1), ${task}.runtime_id, ${agent}.runtime_id)`;
}

export function spawnRequestRuntimeEligibleSql(input: {
  effect: SQL;
  agent: SQL;
  task: SQL;
  runtimeId: SQL;
  now: Date | SQL;
}): SQL<boolean> {
  const target = spawnRequestTargetRuntimeSql(input.effect, input.agent, input.task);
  // A matching target is already forced. Use the joined task's authority and
  // probe that runtime by ID, without resolving the target or task again.
  return sql<boolean>`${target} = ${input.runtimeId} AND (SELECT true FROM runtimes
    JOIN projects placement_project ON placement_project.id = ${input.task}.project_id
    WHERE runtimes.id = ${input.runtimeId}
      AND ${runtimePlaceableSql(input.now)}
      AND ${runtimeTaskEligibleSql("runtimes", sql`placement_project.account_id`, sql`${input.task}.created_by`)}
    LIMIT 1) IS TRUE`;
}
