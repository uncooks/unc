import { timestamptzArg } from "@/server/db/clock-arg";
import { agentOwnTaskUnpausedSql } from "./pause-policy";
import { effectAgentIdIntegerSql } from "./effect-agent-id-sql";
import {
  MAX_FORK_START_SLOTS,
  runtimeForkSlotRequirementSql,
  runtimeUnsentStartOwnerSql,
} from "./runtime-occupancy-sql";
export { runtimeForkSlotRequirementSql, runtimeCommittedAgentSql } from "./runtime-occupancy-sql";
import { sql, type SQL } from "drizzle-orm";
import { noAgentDataRemovalSql } from "@/server/engine/agent-data-removal";
import {
  spawnRequestConversionEligibilitySql,
  spawnRequestRuntimeEligibleSql,
} from "@/server/engine/spawn-request-eligibility";

export interface RuntimeDemandKey {
  demandAt: Date | SQL;
  demandOrderId: string | SQL;
}

/**
 * All exact unsent start owners; readiness and feasibility apply only to predecessors.
 * Every arm needs a dominating term in `runtimeReservationUpperBoundSql`.
 */
export function eligibleRuntimeStartDemandSql(input: {
  runtimeId: string | SQL;
  now: Date | SQL;
  ready?: boolean;
  /** Exact membership lookup; indexed owner cutoffs replace FIFO ordering in every arm. */
  agentId?: SQL;
  limit?: number | SQL | null;
  includeCommittedReplacements?: boolean;
  /** Carry the matched agent's existing physical reservation into the wake prefix. */
  includeProcessReservation?: boolean;
  /** Bound each ordered arm and the merged FIFO before any weighting window. */
  prefixLimit?: number | null;
  beforeKey?: RuntimeDemandKey;
  /** Applied within each arm before limiting; aliases: demand and spawn_owner. */
  filter?: SQL;
  /**
   * One set for both reservation readers: ready and unready starts, with a `ready` column.
   * Pause policy moves to the caller's merged owners, and rows come back unordered.
   * An unready request matters only to a validator reserved on this runtime, and only
   * when it names that validator's current generation; any other is dropped early.
   */
  projectReady?: boolean;
}): SQL {
  const project = input.projectReady === true;
  const ready = !project && input.ready !== false;
  const effectReady = sql`(e.retry_not_before IS NULL OR e.retry_not_before <= ${timestamptzArg(input.now)})
    AND (e.capacity_waiting_since IS NOT NULL OR e.available_at <= ${timestamptzArg(input.now)})`;
  const ordinaryReady = ready ? sql`AND ${effectReady}` : sql``;
  // Cleanup-blocked Start still needs a database claim to settle or defer.
  // Only ready FIFO predecessors must prove teardown before reserving a slot.
  const requestCleanup = sql`CASE WHEN e.payload ? 'invalidationBinding' THEN
      a.error_type = 'execution_repo_invalidated' AND a.worktree_path = '' AND a.session_id IS NULL
      AND (SELECT stop.state = 'succeeded' AND stop.runtime_id = a.runtime_id
            AND stop.spawn_incarnation_id = a.turn_incarnation_id
          FROM task_effects stop
          WHERE stop.task_id = a.task_id AND stop.agent_id = a.id::text
            AND stop.effect_kind = 'runtime_stop'
            AND stop.payload->'executionInvalidationCleanup'->>'supersedingExecutionGeneration' = a.execution_generation::text
          ORDER BY stop.created_at DESC, stop.id DESC LIMIT 1)
      ELSE true END`;
  const cleanupReady = ready ? sql`AND ${requestCleanup}` : sql``;
  const forkReady = sql`(f.retry_not_before IS NULL OR f.retry_not_before <= ${timestamptzArg(input.now)})
        AND (f.state = 'waiting_slot' OR f.due_at <= ${timestamptzArg(input.now)} OR f.claim_until > ${timestamptzArg(input.now)})`;
  const projected = (condition: SQL) => (project ? sql`, ${condition}` : sql``);
  const canStart = (agentId: SQL) => noAgentDataRemovalSql(input.runtimeId, agentId);
  const removalReady = (agentId: SQL) => (ready ? sql`AND ${canStart(agentId)}` : sql``);
  const unpaused = (agent: SQL) =>
    project ? sql`` : sql`AND ${agentOwnTaskUnpausedSql(agent, sql`s`)}`;
  const forkRequirement = runtimeForkSlotRequirementSql(sql`f`);
  // Check restrictive capacity against the projected weight before taking the FIFO prefix.
  const forkFeasible =
    input.limit == null || (typeof input.limit === "number" && input.limit >= MAX_FORK_START_SLOTS)
      ? undefined
      : typeof input.limit === "number"
        ? sql`demand."requiredSlots" <= ${input.limit}`
        : sql`(${input.limit}::integer IS NULL OR demand."requiredSlots" <= ${input.limit})`;
  const includeReservation = (agent: SQL) =>
    input.includeProcessReservation ? sql`, ${agent}.process_unconfirmed_at IS NOT NULL` : sql``;
  const arms = [
    sql`
    SELECT e.id,a.id,e.demand_at,
      coalesce(e.demand_order_id,e.id),1,e.effect_kind,NULL::integer${includeReservation(sql`a`)}${projected(sql`${effectReady} AND ${canStart(sql`a.id`)}`)}
    FROM agents a, LATERAL (SELECT task_id,phase,assess_mode,paused_at FROM task_states WHERE task_id=e.task_id OFFSET 0) s
    WHERE (SELECT true FROM ok_task WHERE id=e.task_id) AND a.id = ${effectAgentIdIntegerSql(sql`e.agent_id`)}
      AND ${runtimeUnsentStartOwnerSql({ effect: sql`e`, agent: sql`a`, state: sql`s` })}
      ${unpaused(sql`a`)}
AND NOT EXISTS (SELECT 1 FROM task_effects provision
        WHERE provision.id = e.payload->>'firstStartProvisionEffectId'
          AND provision.task_id = e.task_id
          AND provision.effect_kind = 'base_branch_provision'
          AND provision.payload ? 'bound'
          AND provision.state IN ('pending','leased','ambiguous'))
      ${input.includeCommittedReplacements ? sql`` : sql`AND a.process_unconfirmed_at IS NULL`}
      ${ordinaryReady}
      ${removalReady(sql`a.id`)}
    `,
    sql`SELECT e.id, a.id, e.demand_at, coalesce(e.demand_order_id, e.id), 1, e.effect_kind, NULL::integer${input.includeProcessReservation ? sql`, false` : sql``}${projected(sql`${effectReady} AND ${requestCleanup} AND ${canStart(sql`a.id`)}`)}
    FROM agents a
    , LATERAL (SELECT * FROM ok_task WHERE id=e.task_id OFFSET 0) t JOIN task_states s ON s.task_id=t.id
    WHERE a.id = ${effectAgentIdIntegerSql(sql`split_part(e.target, ':', 1)`)} AND a.task_id=e.task_id
      AND a.process_unconfirmed_at IS NULL
      AND ${spawnRequestConversionEligibilitySql({ effect: sql`e`, agent: sql`a`, task: sql`t`, state: sql`s`, now: input.now, ownTaskJoined: true, pauseCheckedByCaller: project })}
      ${cleanupReady}${project ? sql` AND ((${effectReady}) OR e.target = a.id::text || ':' || a.execution_generation::text)` : sql``}
      AND ${spawnRequestRuntimeEligibleSql({ effect: sql`e`, agent: sql`a`, task: sql`t`, runtimeId: sql`${input.runtimeId}`, now: input.now })}
      AND (SELECT true FROM task_effects wire WHERE wire.agent_id = a.id::text
        AND wire.task_id = e.task_id AND wire.execution_generation = a.execution_generation
        AND wire.effect_kind IN ('runtime_spawn','runtime_wake') AND wire.state IN ('pending','leased','ambiguous') LIMIT 1) IS NOT TRUE
      ${ordinaryReady}
      ${removalReady(sql`a.id`)}
    `,
    sql`SELECT f.attempt_id, f.agent_id, f.demand_at, coalesce(f.demand_order_id,f.attempt_id), ${forkRequirement}, 'fork', f.source_agent_id${includeReservation(sql`ft`)}${projected(sql`${forkReady} AND ${canStart(sql`ft.id`)}`)}
    FROM task_states s
    JOIN agents ft ON ft.id=f.agent_id AND ft.task_id=f.task_id
      AND ft.execution_generation=f.generation AND ft.turn_incarnation_id=f.incarnation
      AND ft.runtime_id=f.runtime_id AND ft.pid IS NULL AND ft.intentional_stop_at IS NULL
    WHERE s.task_id=f.task_id AND (SELECT true FROM ok_task WHERE id=f.task_id)
      ${unpaused(sql`ft`)}
      AND s.phase <> 'closed' AND NOT (s.phase='assess' AND s.assess_mode='dormant')
      ${ready ? sql`AND ${forkReady}` : sql``}
      ${removalReady(sql`ft.id`)}
      ${forkFeasible ? sql`OFFSET 0` : sql``}
  `,
  ];
  const sources = [sql`task_effects e`, sql`task_effects e`, sql`fork_spawn_attempts f`];
  const sourceFilters = [
    sql`e.runtime_id=${input.runtimeId} AND e.effect_kind IN ('runtime_spawn','runtime_wake') AND e.state IN ('pending','leased','ambiguous')
      ${input.agentId ? sql`AND e.agent_id=${input.agentId}::text AND e.task_id=(SELECT exact_agent.task_id FROM agents exact_agent WHERE exact_agent.id=${input.agentId})` : sql``}`,
    sql`e.effect_kind='agent_spawn_request' AND e.state IN ('pending','leased')${
      project
        ? sql` AND ((${effectReady}) OR ${effectAgentIdIntegerSql(sql`split_part(e.target, ':', 1)`)} = ANY(ARRAY(
        SELECT held.validator_agent_id FROM validations held
        WHERE held.reserved_runtime_id=${input.runtimeId} AND held.status='running')))`
        : sql``
    }
      ${input.agentId ? sql`AND e.task_id=(SELECT exact_agent.task_id FROM agents exact_agent WHERE exact_agent.id=${input.agentId}) AND e.target=(SELECT exact_agent.id::text || ':' || exact_agent.execution_generation::text FROM agents exact_agent WHERE exact_agent.id=${input.agentId})` : sql``}`,
    sql`f.runtime_id=${input.runtimeId} AND f.state IN ('waiting_slot','reissue_pending')
      ${input.agentId ? sql`AND f.agent_id=${input.agentId}` : sql``}`,
  ];
  const ordered = !input.agentId && !project;
  // Keep eligibility in a correlated boundary: its selectivity must not encourage a
  // backlog sort before LIMIT. The outer source keeps the ordered partial-index path.
  const boundedArms = arms.map((arm, i) => {
    const feasible = i === 2 ? forkFeasible : undefined;
    const filter = input.filter
      ? sql`(${input.filter})${feasible ? sql` AND ${feasible}` : sql``}`
      : feasible;
    return sql`(SELECT v.* FROM ${sources[i]}
    CROSS JOIN LATERAL (${
      filter
        ? sql`SELECT demand.* FROM (${arm}) demand("effectId", "agentId", "demandAt", "demandOrderId", "requiredSlots", kind, "sourceAgentId"${input.includeProcessReservation ? sql`, "processUnconfirmed"` : sql``})
      ${input.filter ? sql`JOIN agents spawn_owner ON spawn_owner.id=demand."agentId"` : sql``}
      WHERE ${filter}`
        : arm
    }
      OFFSET 0) v
    WHERE ${sourceFilters[i]}
      ${input.beforeKey ? sql`AND (${i === 2 ? sql`f.demand_at,coalesce(f.demand_order_id,f.attempt_id)` : sql`e.demand_at,coalesce(e.demand_order_id,e.id)`}) < (${input.beforeKey.demandAt}::timestamptz,${input.beforeKey.demandOrderId})` : sql``}
    ${ordered ? sql`ORDER BY ${i === 2 ? sql`f.demand_at,coalesce(f.demand_order_id,f.attempt_id)` : sql`e.demand_at,coalesce(e.demand_order_id,e.id)`}` : sql``}
    LIMIT ${input.prefixLimit ?? null})`;
  });
  return sql`WITH ok_task AS NOT MATERIALIZED (SELECT id,project_id,created_by,runtime_id FROM tasks)
    SELECT * FROM (${sql.join(boundedArms, sql` UNION ALL `)}) fifo("effectId","agentId","demandAt","demandOrderId","requiredSlots",kind,"sourceAgentId"${input.includeProcessReservation ? sql`,"processUnconfirmed"` : sql``}${projected(sql`ready`)})
    ${ordered ? sql`ORDER BY "demandAt", "demandOrderId"` : sql``} LIMIT ${input.prefixLimit ?? null}`;
}

/** Apply after readiness, feasibility and predecessor filtering; share one extra slot per source. */
export function weightedRuntimeDemandSql(demand: SQL): SQL {
  return sql`SELECT d.*, CASE WHEN d.kind='fork' AND d."requiredSlots"=2
    THEN 1 + CASE WHEN row_number() OVER (
      PARTITION BY CASE WHEN d.kind='fork' AND d."requiredSlots"=2 THEN d."sourceAgentId" END
      ORDER BY d."demandAt",d."demandOrderId")=1 THEN 1 ELSE 0 END
    ELSE d."requiredSlots" END AS "weightedSlots" FROM (${demand}) d`;
}
