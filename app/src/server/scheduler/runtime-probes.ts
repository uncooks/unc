import { preFrameDue } from "@/server/engine/input-transport";
import {
  agents,
  pendingAgentInputs,
  pollGuardrailEpisodes,
  runtimes,
  validationRounds,
  validations,
} from "@/server/db/schema";
import { waitOnlyRecipientSql } from "@/server/engine/agent-input-capability";
import {
  dormancyDeadlineSql,
  runtimeDormancyWorkSql,
  type DormancySweepDeps,
} from "@/server/engine/dormancy";
import { idleAgentProcessDeadlineSql, idleParkCandidateSql } from "@/server/engine/idle-agent-park";
import { abandonedWorkerDreamPredicate } from "@/server/engine/lifecycle";
import { longIdleWorkersDeadlineSql } from "@/server/engine/long-idle-workers";
import {
  pendingInputCancellationDeadlineSql,
  pendingInputCancellationNextAtSql,
} from "@/server/engine/pending-input-cancellations";
import {
  lostPendingInputCandidateSql,
  lostPendingInputCutoffs,
  lostPendingInputDueAtSql,
  lostPendingInputFutureSql,
} from "@/server/engine/pending-input-outbox";
import { staleBlockersDeadlineSql } from "@/server/engine/stale-blocker-nudge";
import {
  strandedIdleTodosDeadlineSql,
  strandedIdleTodosEligibleSql,
  strandedIdleTodosGraceSql,
} from "@/server/engine/incomplete-todos-nudge";
import type { TaskEffectKind } from "@/lib/task-state/effects";
import {
  NORMAL_RUNTIME_EFFECT_KINDS,
  runtimeEffectCandidateArmsSql,
  runtimeEffectProbeArmsSql,
} from "@/server/task-state/effects/lanes";
import { sql, type SQL } from "drizzle-orm";
import { compiledClockArg, timestamptzArg } from "@/server/db/clock-arg";
import { withoutJit } from "@/server/db/jit";
import { compiledSql, type SqlArgs } from "@/server/db/compiled-sql";
import { runtimeCoordinatorStatesSql } from "@/server/db/runtime-coordinator-states";
import {
  longIdleWorkersCooldown,
  schedulerLongIdleWorkersDueSql,
  schedulerStaleBlockersDueSql,
  staleBlockersWindow,
} from "./tick";
import type { RuntimeStageContext } from "./types";
import type { Tx } from "@/server/task-state/tx";
import { registerRuntimePlanCase } from "./due-work";
import { runtimeRepositoryDemandSql } from "@/server/runtime/repository-reach";
import { SERVICE_EFFECT_KINDS } from "@/server/task-state/effects/lanes";

/**
 * Which maintenance sub-sweeps have work, read in one statement.
 *
 * A flag may over-report but never under-report: each is its sweep's own
 * candidate predicate or a superset of it, and a sweep whose flag is false
 * would read no candidate and no deadline row. The `…At` columns are the
 * deadlines a skipped sweep would have returned.
 */
export interface MaintenanceProbe {
  cancellations: boolean;
  cancellationsAt: Date | null;
  lostDeliveries: boolean;
  lostDeliveriesAt: Date | null;
  ownerless: boolean;
  drain: boolean;
  stranded: boolean;
  recycleArmings: boolean;
  deferredValidations: boolean;
  effects: boolean;
  effectsAt: Date | null;
  abandonedDreams: boolean;
  idlePark: boolean;
  idleParkAt: Date | null;
  usageProbe: boolean;
  pollGuardrails: boolean;
}

const date = (value: string | null | undefined): Date | null => (value ? new Date(value) : null);

interface EffectProbeContext {
  runtimeId: string | SQL;
  now?: Date | SQL;
}

const effectRecipientExistsSql = (runtimeId: string | SQL) =>
  sql`EXISTS (SELECT 1 FROM runtimes recipient WHERE recipient.id = ${runtimeId})`;

/** Runtime effects the maintenance stage leases now, by its own routing and due rule. */
export function runtimeEffectDueSql(
  context: EffectProbeContext,
  kinds: readonly TaskEffectKind[] = NORMAL_RUNTIME_EFFECT_KINDS,
  recipientKnown = false,
): SQL {
  // Turn the transaction clock into a runtime value for the range lookup.
  // The generic planner must not select a history index using a guessed wall-clock date.
  const clock = context.now === undefined ? sql`(SELECT now())` : timestamptzArg(context.now);
  const due = sql`EXISTS (${runtimeEffectProbeArmsSql({ ...context, kinds, dueClock: clock })})`;
  return recipientKnown
    ? due
    : sql`CASE WHEN ${effectRecipientExistsSql(context.runtimeId)}
    THEN ${due} ELSE false END`;
}

/** One keyset page from the same indexed route candidates as the due probe. */
export function runtimeEffectPageSql(
  context: Required<EffectProbeContext>,
  after: string | null,
  kinds: readonly TaskEffectKind[] = NORMAL_RUNTIME_EFFECT_KINDS,
): SQL {
  return sql`SELECT DISTINCT id FROM (${runtimeEffectCandidateArmsSql({
    ...context,
    kinds,
    state: "pending",
    clock: timestamptzArg(context.now),
    query: "page",
    after: after ?? undefined,
  })}) candidates WHERE ${effectRecipientExistsSql(context.runtimeId)}
    ORDER BY id LIMIT 500`;
}

/** The earliest future runtime-effect due or lease expiry the maintenance stage reports. */
export function runtimeEffectDeadlineSql(
  context: EffectProbeContext & { passStartedAt: Date | SQL },
  kinds: readonly TaskEffectKind[] = NORMAL_RUNTIME_EFFECT_KINDS,
): SQL {
  return sql`SELECT CASE WHEN ${effectRecipientExistsSql(context.runtimeId)}
  THEN (SELECT (min(due) FILTER (WHERE true))::text FROM (${runtimeEffectProbeArmsSql({
    runtimeId: context.runtimeId,
    now: context.now,
    kinds,
    futureClock: timestamptzArg(context.passStartedAt),
  })}) candidates) END AS due`;
}

interface MaintenanceProbeSlots extends Record<string, string | Date> {
  runtimeId: string;
  now: Date;
  passStartedAt: Date;
  claimCutoff: Date;
  idleCutoff: Date;
}

function runtimeInputWorkSql(runtimeId: string | SQL, predicate: SQL, hasQueue: SQL): SQL {
  return sql`CASE WHEN ${hasQueue}
    THEN EXISTS (SELECT 1 FROM ${agents}
    CROSS JOIN LATERAL (SELECT 1 FROM ${pendingAgentInputs}
      WHERE ${pendingAgentInputs.targetAgentId} = ${agents.id} AND ${predicate} LIMIT 1) work
    WHERE ${agents.runtimeId} = ${runtimeId}) ELSE false END`;
}

function maintenanceProbeSql(args: SqlArgs<MaintenanceProbeSlots>): SQL {
  const runtimeId = args.runtimeId;
  const clock = compiledClockArg(args.now);
  const now = timestamptzArg(clock);
  const onRuntime = sql`${agents.runtimeId} = ${runtimeId}`;
  const effectWork = sql`SELECT coalesce(bool_or(ready), false) AS due,
    (min(due) FILTER (WHERE NOT ready))::text AS deadline FROM (
      ${runtimeEffectProbeArmsSql({
        runtimeId,
        now: clock,
        kinds: NORMAL_RUNTIME_EFFECT_KINDS,
        dueClock: now,
        futureClock: timestamptzArg(compiledClockArg(args.passStartedAt)),
      })}
    ) candidates WHERE recipient.id IS NOT NULL`;

  // A target outside the runtime's indexed agent-id range cannot contribute.
  // An empty range avoids walking runtime history to prove no input work.
  const queueOnRuntime = sql`${pendingAgentInputs.targetAgentId} BETWEEN bounds.first_id AND bounds.last_id`;
  const hasClaims = sql`${pendingAgentInputs.dispatchClaimedAt} IS NOT NULL`;
  const unclaimed = sql`${pendingAgentInputs.dispatchClaimedAt} IS NULL`;
  const lostCutoffs = {
    claimCutoff: compiledClockArg(args.claimCutoff),
    idleCutoff: compiledClockArg(args.idleCutoff),
  };
  const checkpointDue = sql`(select min(${preFrameDue()}) from ${pendingAgentInputs} where ${queueOnRuntime} and ${hasClaims} and ${pendingAgentInputs.dispatchGuard}#>>'{attempt,phase}'='pre_frame' and ${pendingAgentInputs.dispatchGuard}#>>'{attempt,runtimeId}'=${runtimeId})`;
  const claimed = sql`EXISTS (SELECT 1 FROM ${pendingAgentInputs} WHERE ${queueOnRuntime} AND ${hasClaims})`;
  const intake = sql`SELECT
      coalesce(bool_or(NOT phase.unclaimed), false) AS ownerless,
      coalesce(bool_or(phase.unclaimed), false) AS drain
    FROM (VALUES (false), (true)) phase(unclaimed)
    CROSS JOIN LATERAL (
      SELECT 1 FROM ${agents}
      CROSS JOIN LATERAL (
        (SELECT 1 FROM ${pendingAgentInputs}
          WHERE phase.unclaimed AND ${pendingAgentInputs.targetAgentId} = ${agents.id}
            AND ${unclaimed} LIMIT 1)
        UNION ALL
        (SELECT 1 FROM ${pendingAgentInputs}
          WHERE NOT phase.unclaimed AND ${pendingAgentInputs.targetAgentId} = ${agents.id} LIMIT 1)
      ) input
      WHERE ${onRuntime} AND NOT ${waitOnlyRecipientSql()}
        AND CASE WHEN phase.unclaimed THEN EXISTS (
          SELECT 1 FROM ${pendingAgentInputs} WHERE ${queueOnRuntime} AND ${unclaimed}
        ) ELSE EXISTS (SELECT 1 FROM ${pendingAgentInputs} WHERE ${queueOnRuntime}) END
      LIMIT 1
    ) work`;
  return sql`SELECT
    coalesce(work.cancellation_at <= ${now}, false) AS cancellations,
    work.cancellation_at::text AS cancellations_at,
    coalesce(${checkpointDue}<=${now},false) or ${runtimeInputWorkSql(runtimeId, lostPendingInputCandidateSql({ cutoffs: lostCutoffs }), sql`work.claimed`)} AS lost,
    CASE WHEN work.claimed
    THEN least(${checkpointDue},(SELECT min(lost.due) FROM ${agents}
      CROSS JOIN LATERAL (SELECT ${lostPendingInputDueAtSql} AS due FROM ${pendingAgentInputs}
        WHERE ${pendingAgentInputs.targetAgentId} = ${agents.id} AND ${lostPendingInputFutureSql({ now: clock })}
        ORDER BY ${pendingAgentInputs.dispatchClaimedAt} LIMIT 1) lost
      WHERE ${onRuntime}))::text END AS lost_at,
    intake.ownerless,
    intake.drain,
    EXISTS (SELECT 1 FROM ${agents}
      WHERE ${onRuntime} AND ${agents.pid} IS NULL
        AND ${agents.state} NOT IN ('unknown', 'errored')
        AND (${agents.intentionalStopAt} IS NOT NULL OR ${agents.validatorRecycleStopConfirmedAt} IS NOT NULL)) AS stranded,
    coalesce((SELECT true FROM ${agents}
      WHERE ${onRuntime} AND ${agents.validatorRecycleToken} IS NOT NULL
        AND ${agents.validatorRecycleStopConfirmedAt} IS NULL
      ORDER BY ${agents.id} LIMIT 1), false) AS recycle,
    CASE WHEN EXISTS (SELECT 1 FROM ${validations} WHERE ${validations.status} = 'queued'
      AND ${validations.validatorAgentId} BETWEEN bounds.first_id AND bounds.last_id)
    THEN EXISTS (SELECT 1 FROM ${agents}
      CROSS JOIN LATERAL (SELECT 1 FROM ${validations}
        WHERE ${validations.validatorAgentId} = ${agents.id} AND ${validations.status} = 'queued'
          AND (SELECT ${validationRounds.status} = 'running' FROM ${validationRounds}
            WHERE ${validationRounds.id} = ${validations.roundId}) IS TRUE LIMIT 1) work
      WHERE ${onRuntime}) ELSE false END AS deferred,
    effects.due AS effects,
    effects.deadline AS effects_at,
    EXISTS (SELECT 1 FROM ${agents} WHERE ${onRuntime} AND ${abandonedWorkerDreamPredicate()}) AS dreams,
    coalesce((SELECT true FROM ${agents}
      WHERE ${idleParkCandidateSql({ now: clock, runtimeId, idleInterval: sql`recipient.idle_interval` })}
      ORDER BY ${agents.runtimeIdleSince} LIMIT 1), false) AS idle,
    (${idleAgentProcessDeadlineSql(runtimeId, clock, sql`recipient.idle_interval`)}) AS idle_at,
    EXISTS (SELECT 1 FROM ${pollGuardrailEpisodes}
      WHERE ${pollGuardrailEpisodes.endedAt} IS NULL
        AND ${pollGuardrailEpisodes.interruptDueAt} <= ${now}
        AND EXISTS (SELECT 1 FROM ${agents}
          WHERE ${agents.id} = ${pollGuardrailEpisodes.agentId} AND ${onRuntime} OFFSET 0)) AS poll,
    recipient.usage_due
    FROM (SELECT
      (SELECT ${agents.id} FROM ${agents} WHERE ${onRuntime} ORDER BY ${agents.id} LIMIT 1) AS first_id,
      (SELECT ${agents.id} FROM ${agents} WHERE ${onRuntime} ORDER BY ${agents.id} DESC LIMIT 1) AS last_id
      OFFSET 0) bounds
    LEFT JOIN LATERAL (
      SELECT ${runtimes.id}, ${runtimes.usageProbeDueAt}::text AS usage_due,
        ${runtimes.agentIdleTimeoutSeconds} * interval '1 second' AS idle_interval
      FROM ${runtimes} WHERE ${runtimes.id} = ${runtimeId} LIMIT 1
    ) recipient ON true
    CROSS JOIN LATERAL (
      SELECT ${claimed} AS claimed, ${pendingInputCancellationNextAtSql(runtimeId)} AS cancellation_at OFFSET 0
    ) work
    CROSS JOIN LATERAL (${effectWork}) effects
    CROSS JOIN LATERAL (${intake}) intake
  `;
}

const maintenanceProbeStatement = compiledSql(
  "probeRuntimeMaintenance",
  (_variant: null, args: SqlArgs<MaintenanceProbeSlots>) => maintenanceProbeSql(args),
  () => "",
);

export async function probeRuntimeMaintenance(
  context: Pick<RuntimeStageContext, "db" | "runtimeId" | "now" | "passStartedAt">,
  jitDisabledTx?: Tx,
): Promise<MaintenanceProbe> {
  const read = (tx: Tx) =>
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- A compiled read-only SELECT.
    tx.execute<{
      cancellations: boolean;
      cancellations_at: string | null;
      lost: boolean;
      lost_at: string | null;
      ownerless: boolean;
      drain: boolean;
      stranded: boolean;
      recycle: boolean;
      deferred: boolean;
      effects: boolean;
      effects_at: string | null;
      dreams: boolean;
      idle: boolean;
      idle_at: string | null;
      poll: boolean;
      usage_due: string | null;
    }>(
      maintenanceProbeStatement(tx, null, {
        runtimeId: context.runtimeId,
        now: context.now,
        passStartedAt: context.passStartedAt,
        ...lostPendingInputCutoffs(context.now),
      }),
    );
  const result = await (jitDisabledTx ? read(jitDisabledTx) : withoutJit(context.db, read));
  const row = result.rows[0];
  if (!row) throw new Error("maintenance probe returned no row");
  return {
    cancellations: row.cancellations,
    cancellationsAt: date(row.cancellations_at),
    lostDeliveries: row.lost,
    lostDeliveriesAt: date(row.lost_at),
    ownerless: row.ownerless,
    drain: row.drain,
    stranded: row.stranded,
    recycleArmings: row.recycle,
    deferredValidations: row.deferred,
    effects: row.effects,
    effectsAt: date(row.effects_at),
    abandonedDreams: row.dreams,
    idlePark: row.idle,
    idleParkAt: date(row.idle_at),
    usageProbe: row.usage_due !== null,
    pollGuardrails: row.poll,
  };
}

/**
 * Which slot-release and dormancy scans have work, read in one statement. The
 * same over-report-only contract as `MaintenanceProbe`: each flag is the scan's
 * own candidate query, and the deadlines are the ones the stage reports.
 */
export interface SlotReleaseProbe {
  longIdleWorkers: boolean;
  longIdleWorkersAt: Date | null;
  staleBlockers: boolean;
  staleBlockersAt: Date | null;
  strandedIdleTodos: boolean;
  strandedIdleTodosAt: Date | null;
  dormancy: boolean;
  dormancyAt: Date | null;
}

interface SlotReleaseProbeSlots extends Record<string, string | Date> {
  runtimeId: string;
  now: Date;
  longIdleCooldownFrom: Date;
  longIdleCooldownIdFloor: string;
  staleBefore: Date;
  staleCooldownFrom: Date;
  staleCooldownIdFloor: string;
}

const slotCoordinatorStates = sql`slot_coordinator_states`;

/** Every slot-release probe column but the dormancy pair, which reads the connected-runtime list. */
function slotReleaseProbeSql(args: SqlArgs<SlotReleaseProbeSlots>): SQL {
  const runtimeId = args.runtimeId;
  const now = compiledClockArg(args.now);
  const longIdle = {
    cooldownFrom: compiledClockArg(args.longIdleCooldownFrom),
    cooldownIdFloor: args.longIdleCooldownIdFloor,
  };
  const stale = {
    staleBefore: compiledClockArg(args.staleBefore),
    cooldownFrom: compiledClockArg(args.staleCooldownFrom),
    cooldownIdFloor: args.staleCooldownIdFloor,
  };
  // The coordinator range is a prefilter for task-local work; the probes also
  // recheck actual runtime ownership before returning a positive result.
  const coordinatorTasks = (column: SQL) =>
    sql`${column} BETWEEN bounds.first_task_id AND bounds.last_task_id`;
  return sql`SELECT
    ${schedulerLongIdleWorkersDueSql(runtimeId, longIdle, coordinatorTasks)} AS long_idle,
    (${longIdleWorkersDeadlineSql(runtimeId, now, slotCoordinatorStates)}) AS long_idle_at,
    ${schedulerStaleBlockersDueSql(runtimeId, stale, coordinatorTasks)} AS stale,
    (${staleBlockersDeadlineSql(runtimeId, now, slotCoordinatorStates)}) AS stale_at,
    coalesce((SELECT true FROM todos t
      WHERE t.completed = false AND t.target_agent_id BETWEEN bounds.first_agent_id AND bounds.last_agent_id
        AND EXISTS (SELECT 1 FROM agents WHERE agents.id = t.target_agent_id
          AND ${strandedIdleTodosEligibleSql(runtimeId)}
          AND agents.runtime_observed_at <= ${timestamptzArg(now)} - ${strandedIdleTodosGraceSql()}
          OFFSET 0)
      ORDER BY t.target_agent_id LIMIT 1), false) AS stranded_todos,
    (${strandedIdleTodosDeadlineSql(runtimeId, now)}) AS stranded_todos_at`;
}

const slotReleaseProbeStatement = compiledSql(
  "probeRuntimeSlotRelease",
  (_variant: null, args: SqlArgs<SlotReleaseProbeSlots>) => slotReleaseProbeSql(args),
  () => "",
);

function slotReleaseWithDormancySql(
  probe: SQL,
  runtimeId: string | SQL,
  connectedRuntimeIds: readonly string[],
  dormancy: Pick<DormancySweepDeps, "now" | "ttlMs" | "dreamTimeoutMs"> | null,
): SQL {
  const coordinatorOnRuntime = sql`coordinator.runtime_id = ${runtimeId} AND coordinator.wire_name = 'coordinator'`;
  // These gates share one runtime/phase intersection, including both dormancy arms.
  return sql`WITH ${slotCoordinatorStates} AS MATERIALIZED (${runtimeCoordinatorStatesSql(runtimeId)})
    ${probe},
    ${dormancy ? runtimeDormancyWorkSql(dormancy, { runtimeId, connectedRuntimeIds, coordinatorStates: slotCoordinatorStates }) : sql`false`} AS dormancy,
    ${dormancy ? sql`(${dormancyDeadlineSql(dormancy, runtimeId, slotCoordinatorStates)})` : sql`NULL::text`} AS dormancy_at
    FROM (SELECT
      (SELECT coordinator.task_id FROM agents coordinator WHERE ${coordinatorOnRuntime}
        ORDER BY coordinator.task_id LIMIT 1) AS first_task_id,
      (SELECT coordinator.task_id FROM agents coordinator WHERE ${coordinatorOnRuntime}
        ORDER BY coordinator.task_id DESC LIMIT 1) AS last_task_id,
      (SELECT id FROM agents WHERE runtime_id = ${runtimeId} ORDER BY id LIMIT 1) AS first_agent_id,
      (SELECT id FROM agents WHERE runtime_id = ${runtimeId} ORDER BY id DESC LIMIT 1) AS last_agent_id
      OFFSET 0) bounds`;
}

function slotReleaseSlots(runtimeId: string, now: Date): SlotReleaseProbeSlots {
  const longIdle = longIdleWorkersCooldown(now);
  const stale = staleBlockersWindow(now);
  return {
    runtimeId,
    now,
    longIdleCooldownFrom: longIdle.cooldownFrom,
    longIdleCooldownIdFloor: longIdle.cooldownIdFloor,
    staleBefore: stale.staleBefore,
    staleCooldownFrom: stale.cooldownFrom,
    staleCooldownIdFloor: stale.cooldownIdFloor,
  };
}

export async function probeRuntimeSlotRelease(
  context: Pick<RuntimeStageContext, "db" | "runtimeId" | "now" | "connectedRuntimeIds">,
  dormancy: Pick<DormancySweepDeps, "now" | "ttlMs" | "dreamTimeoutMs"> | null,
): Promise<SlotReleaseProbe> {
  const { runtimeId, now } = context;
  const probe = slotReleaseProbeStatement(context.db, null, slotReleaseSlots(runtimeId, now));
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- A compiled read-only SELECT.
  const result = await context.db.execute<{
    long_idle: boolean;
    long_idle_at: string | null;
    stale: boolean;
    stale_at: string | null;
    stranded_todos: boolean;
    stranded_todos_at: string | null;
    dormancy: boolean;
    dormancy_at: string | null;
  }>(
    slotReleaseWithDormancySql(
      probe,
      runtimeId,
      [...(context.connectedRuntimeIds ?? [])].sort(),
      dormancy,
    ),
  );
  const row = result.rows[0];
  if (!row) throw new Error("slot-release probe returned no row");
  return {
    longIdleWorkers: row.long_idle,
    longIdleWorkersAt: date(row.long_idle_at),
    staleBlockers: row.stale,
    staleBlockersAt: date(row.stale_at),
    strandedIdleTodos: row.stranded_todos,
    strandedIdleTodosAt: date(row.stranded_todos_at),
    dormancy: row.dormancy,
    dormancyAt: date(row.dormancy_at),
  };
}

// Bind the same runtime and instant across generic-plan and seeded-work checks.
const planRuntimeId = "due-work-plan-runtime";
const planNow = new Date("2030-01-01T00:00:00Z");
const planContext = { runtimeId: planRuntimeId, now: planNow, passStartedAt: planNow };
const effectPlanColumns = [
  "task_effects.runtime_id",
  "task_effects.task_id",
  "task_effects.available_at",
  "task_effects.lease_expires_at",
  "task_effects.payload",
];
registerRuntimePlanCase(
  "runtime-pass:maintenance",
  () =>
    maintenanceProbeSql({
      ...planContext,
      ...lostPendingInputCutoffs(planNow),
    }),
  [
    ...effectPlanColumns,
    "task_effects.agent_id",
    "agents.runtime_id",
    "agents.task_id",
    "agents.runtime_idle_since",
    "agents.idle_rest_input_grace_until",
    "pending_input_cancellations.runtime_id",
    "pending_input_cancellations.agent_id",
    "pending_agent_inputs.target_agent_id",
    "validations.validator_agent_id",
    "poll_guardrail_episodes.agent_id",
    "poll_guardrail_episodes.interrupt_due_at",
  ],
);
registerRuntimePlanCase(
  "runtime-pass:slot-release",
  () =>
    slotReleaseWithDormancySql(
      slotReleaseProbeSql(slotReleaseSlots(planRuntimeId, planNow)),
      planRuntimeId,
      [planRuntimeId],
      { now: () => planNow, ttlMs: 3_600_000, dreamTimeoutMs: 60_000 },
    ),
  [
    "agents.runtime_id",
    "agents.task_id",
    "agents.runtime_observed_at",
    "task_states.phase",
    "task_states.task_id",
    "todos.task_id",
    "todos.target_agent_id",
    "todos.parent_todo_id",
    "todos.created_at",
    "todos.created_by_agent_id",
    "pending_agent_inputs.target_agent_id",
  ],
);
registerRuntimePlanCase(
  "runtime-pass:effect-due",
  () => sql`SELECT ${runtimeEffectDueSql(planContext)}`,
  effectPlanColumns,
);
registerRuntimePlanCase(
  "runtime-pass:effect-deadline",
  () => runtimeEffectDeadlineSql(planContext),
  effectPlanColumns,
);
registerRuntimePlanCase(
  "runtime-pass:service-effect-due",
  () => sql`SELECT ${runtimeEffectDueSql(planContext, SERVICE_EFFECT_KINDS)}`,
  effectPlanColumns,
);
registerRuntimePlanCase(
  "runtime-pass:service-effect-deadline",
  () => runtimeEffectDeadlineSql(planContext, SERVICE_EFFECT_KINDS),
  effectPlanColumns,
);
for (const [suffix, after] of [
  ["first", null],
  ["resume", "00000000000000000000000001"],
] as const) {
  registerRuntimePlanCase(
    `runtime-pass:effect-page:${suffix}`,
    () => runtimeEffectPageSql(planContext, after),
    effectPlanColumns,
  );
  registerRuntimePlanCase(
    `runtime-pass:service-effect-page:${suffix}`,
    () => runtimeEffectPageSql(planContext, after, SERVICE_EFFECT_KINDS),
    effectPlanColumns,
  );
}
registerRuntimePlanCase(
  "runtime-pass:cancellation-deadline",
  () => pendingInputCancellationDeadlineSql(planRuntimeId),
  ["pending_input_cancellations.runtime_id"],
);
registerRuntimePlanCase(
  "runtime-pass:repository-demand",
  () => sql`SELECT ${runtimeRepositoryDemandSql(planRuntimeId, planNow)}`,
  [
    "task_effects.available_at",
    "task_effects.task_id",
    "pr_reconciles.due_at",
    "pr_reconciles.claim_until",
    "pr_reconciles.retry_not_before",
    "artifacts.mergeability_next_check_at",
    "artifacts.mergeability_claim_until",
    "artifacts.mergeability_retry_not_before",
    "artifacts.pr_number",
    "artifacts.ref_data",
    "provider_event_receipts.repair_due_at",
    "provider_event_receipts.repair_claim_until",
    "provider_event_receipts.repair_retry_not_before",
    "project_webhook_reconciles.due_at",
    "project_webhook_reconciles.claim_until",
    "project_webhook_reconciles.retry_not_before",
    "forge_ci_head_states.due_at",
    "forge_ci_head_states.claim_until",
    "forge_ci_head_states.retry_not_before",
    "forge_ci_head_states.eligible_checked_at",
    "forge_tag_confirmations.due_at",
    "forge_tag_confirmations.claim_until",
    "forge_tag_confirmations.retry_not_before",
    "project_hook_cleanups.due_at",
    "project_hook_cleanups.claim_until",
    "project_hook_cleanups.retry_not_before",
    "project_hook_cleanups.deletion_request_id",
    "project_hook_reconciles.due_at",
    "project_hook_reconciles.claim_until",
    "project_hook_reconciles.retry_not_before",
    "integration_outbox.due_at",
    "integration_outbox.claim_expires_at",
    "integration_outbox.retry_after",
    "integration_outbox.reconcile_due_at",
    "integration_outbox.reconcile_claim_expires_at",
    "integration_outbox.reconcile_retry_after",
  ],
);
