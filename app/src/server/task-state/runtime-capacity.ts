import { clearResourceUsageOnProcessChange } from "@/server/db/agent-process-resource";
import { clearAutoStartCharges } from "@/server/engine/auto-start-budget";
import { withLockSite } from "@/server/db/error";
import {
  taskExecutionUnpausedSql,
  readTaskExecutionPaused,
  TaskExecutionPausedError,
} from "./pause-policy";
import { isPatHost } from "@/lib/manager-task";
import { effectiveRuntimeMaxAgents } from "@/lib/runtime-limits";
import type { AppDb } from "@/server/db/client";
import { disableTransactionJit } from "@/server/db/jit";
import { acquireRowLocks } from "@/server/db/row-lock-busy";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import {
  agents,
  pendingAgentInputs,
  runtimes,
  taskEffects,
  taskStates,
  taskAgentResumeOwners,
  tasks,
  validations,
  type AgentState,
} from "@/server/db/schema";
import { IDLE_TTL_STOP_REASON } from "@/server/engine/idle-agent-rest";
import { terminallyRemovePendingInput } from "@/server/engine/pending-input-outbox";
import {
  activeConversationBranchRollover,
  activeConversationBranchRolloverSql,
} from "@/server/engine/results/conversation-branch-rollover-query";
import { requestTaskDispatch } from "@/server/engine/scheduler-dispatch";
import { publishCommittedTaskMutationWithoutPreImage } from "@/server/engine/user-signals";
import { lockRuntimeAuthorityGates } from "@/server/runtime/authority-gate";
import { runtimePlaceableSql } from "@/server/runtime/presence";
import {
  getRuntimeSessionAdmission,
  type SessionAuthority,
} from "@/server/runtime/session-authority";
import { RuntimeCapacityRetryRequired, signalExecution } from "@/server/runtime/signal-execution";
import type { RuntimeSignalOwnerRows } from "@/server/runtime/signal-owner-rows";
import {
  usableRuntimeSignalOwners,
  withRuntimeSignalOwnerSavepoint,
} from "@/server/runtime/signal-owner-rows";
import { closedTaskSql } from "@/server/scheduler/due-owner-liveness";
import { strandedRepairEpisodeValues } from "@/server/scheduler/stranded-retry";
import { requestDispatch } from "@/server/scheduler/wakeups";
import { recordTaskCardUpsert, type TaskCardMutation } from "@/server/task-state/card-publication";
import { taskStateDbNow } from "@/server/task-state/time";
import type { Tx } from "@/server/task-state/tx";
import { and, asc, eq, inArray, isNotNull, isNull, sql, type SQL } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import { RuntimeCapacityExhaustedError } from "./runtime-capacity-error";
import { effectiveRuntimeMaxAgentsSql, runtimeCommittedAgentIdsSql } from "./runtime-occupancy-sql";
import {
  eligibleRuntimeStartDemandSql,
  runtimeCommittedAgentSql,
  weightedRuntimeDemandSql,
  type RuntimeDemandKey,
} from "./runtime-start-demand";
export { RuntimeCapacityExhaustedError } from "./runtime-capacity-error";

export const LIVE_AGENT_STATES = ["idle", "working", "dreaming"] as const;
export type AgentLiveState = Extract<AgentState, (typeof LIVE_AGENT_STATES)[number]>;

/** The enforced concurrent agent limit; a null setting is the shared default. */
export function runtimeAgentCapacity(
  runtime: Pick<typeof runtimes.$inferSelect, "maxAgents">,
): number {
  return effectiveRuntimeMaxAgents(runtime.maxAgents);
}

export class RuntimeCapacityReservationError extends Error {
  constructor(readonly claimId: string) {
    super(`Runtime reservation ${claimId} is not an exact live-transition owner`);
    this.name = "RuntimeCapacityReservationError";
  }
}

export type AgentLiveCapacityPolicy =
  | { kind: "unreserved" }
  | { kind: "task_resume_reservation"; resumeOwnerId: string; launchEffectId: string }
  | {
      kind: "validation_reservation";
      validationId: string;
    };

export interface ValidationRuntimeReservation {
  validationId: string;
  runtimeId: string;
}

/** Resolve the frozen runtime witness owned by one validator generation. */
export async function resolveValidationRuntimeReservation(
  db: AppDb | Tx,
  input: { agentId: number; executionGeneration: number },
): Promise<ValidationRuntimeReservation | null> {
  const reservations = await db
    .select({
      validationId: validations.id,
      runtimeId: validations.reservedRuntimeId,
    })
    .from(validations)
    .where(
      and(
        eq(validations.status, "running"),
        eq(validations.validatorAgentId, input.agentId),
        eq(validations.validatorExecutionGeneration, input.executionGeneration),
      ),
    )
    .limit(1);
  const reservation = reservations[0];
  if (reservation?.runtimeId == null) return null;
  return { validationId: reservation.validationId, runtimeId: reservation.runtimeId };
}

export type RuntimeCapacityRow = Pick<
  typeof runtimes.$inferSelect,
  "id" | "maxAgents" | "status" | "activeConnectionId" | "activeConnectionSeq" | "activeInstanceId"
>;

/**
 * The durable serialization point shared by scheduler capacity allocation,
 * handoff settlement, and every control-plane spawn/wake that makes an agent
 * count live. Acquire it before project, task and agent row locks. Project
 * SHARE holders can block a queued writer that in turn blocks runtime-owned
 * project readers, even when the two readers request compatible modes.
 * KEY SHARE foreign-key checks may reference the stable runtime id while
 * capacity, authority and connection writers remain serialized.
 */
export async function lockRuntimeCapacity(
  tx: Tx,
  runtimeId: string,
  options?: { nonWaiting?: boolean },
): Promise<RuntimeCapacityRow | null> {
  return lockRuntimeCapacityRow(tx, runtimeId, false, options);
}

/** Acquire the capacity mutex without reading unrelated runtime state. */
export function lockRuntimeCapacityId(tx: Tx, runtimeId: string) {
  return lockRuntimeCapacityRow(tx, runtimeId, true);
}

function lockRuntimeCapacityRow(
  tx: Tx,
  runtimeId: string,
  idOnly: true,
): Promise<{ id: string } | null>;
function lockRuntimeCapacityRow(
  tx: Tx,
  runtimeId: string,
  idOnly: false,
  options?: { nonWaiting?: boolean },
): Promise<RuntimeCapacityRow | null>;
async function lockRuntimeCapacityRow(
  tx: Tx,
  runtimeId: string,
  idOnly: boolean,
  options?: { nonWaiting?: boolean },
) {
  return withLockSite("runtime capacity", async () => {
    await disableTransactionJit(tx);
    await lockRuntimeAuthorityGates(tx, [runtimeId]);
    const query = idOnly
      ? tx.select({ id: runtimes.id }).from(runtimes).$dynamic()
      : tx
          .select({
            id: runtimes.id,
            maxAgents: runtimes.maxAgents,
            status: runtimes.status,
            activeConnectionId: runtimes.activeConnectionId,
            activeConnectionSeq: runtimes.activeConnectionSeq,
            activeInstanceId: runtimes.activeInstanceId,
          })
          .from(runtimes)
          .$dynamic();
    const predicate = eq(runtimes.id, runtimeId);
    const candidate = query.where(predicate).limit(1);
    const [runtime] = options?.nonWaiting
      ? await acquireRowLocks(tx, {
          site: "runtime capacity",
          ids: [runtimeId],
          lock: () => candidate.for("no key update", { skipLocked: true }),
          idOf: (row) => row.id,
          existing: async () =>
            (await tx.select({ id: runtimes.id }).from(runtimes).where(predicate)).map(
              (row) => row.id,
            ),
        })
      : await candidate.for("no key update");
    return runtime ?? null;
  });
}

/**
 * {@link lockRuntimeCapacity}, also reporting whether the locked row is a
 * placement target. The lock's row recheck evaluates presence on the row it
 * locked.
 */
export async function lockPlaceableRuntimeCapacity(
  tx: Tx,
  runtimeId: string,
): Promise<{ runtime: typeof runtimes.$inferSelect; placeable: boolean; dbNow: Date } | null> {
  await disableTransactionJit(tx);
  await lockRuntimeAuthorityGates(tx, [runtimeId]);
  const [row] = await tx
    .select({
      runtime: runtimes,
      placeable: runtimePlaceableSql().mapWith(Boolean),
      // The transaction's clock, the value a later `taskStateDbNow` would read.
      dbNow: sql`now()`.mapWith(taskStates.phaseChangedAt),
    })
    .from(runtimes)
    .where(eq(runtimes.id, runtimeId))
    .limit(1)
    .for("no key update");
  return row ?? null;
}

export { effectAgentIdIntegerSql } from "./effect-agent-id-sql";

/**
 * Committed reservations plus eligible FIFO demand; agent/process occupancy is counted separately.
 * Every arm here and in `eligibleRuntimeStartDemandSql` needs a dominating term in
 * `runtimeReservationUpperBoundSql`.
 */
export function runtimeReservationCountSql(input: {
  runtimeId: string | SQL;
  dbNow: Date | SQL;
  capacity?: number | null;
  committedOnly?: boolean;
  candidateKey?: RuntimeDemandKey;
  excludedValidationIds?: readonly string[];
  excludedRecycleAgentIds?: readonly number[];
  excludedRuntimeSpawnAgentIds?: readonly number[];
  /** Agents whose unconfirmed process is being admitted by the caller. */
  excludedProcessAgentIds?: readonly number[];
  /** Only older unsent spawn demands compete with this admitted owner. */
  runtimeSpawnAdmissionEffectId?: string;
}) {
  const excludedValidationIds = input.excludedValidationIds ?? [];
  const excludedValidations =
    excludedValidationIds.length === 0
      ? sql``
      : sql`AND validation.id NOT IN (${sql.join(
          excludedValidationIds.map((validationId) => sql`${validationId}`),
          sql`, `,
        )})`;
  const excludedRecycleAgentIds = input.excludedRecycleAgentIds ?? [];
  const excludedRuntimeSpawnAgentIds = input.excludedRuntimeSpawnAgentIds ?? [];
  const capacity = input.capacity ?? null;
  const feasibilityLimit =
    input.capacity === undefined
      ? sql`(SELECT ${effectiveRuntimeMaxAgentsSql(sql`max_agents`)} FROM runtimes WHERE id=${input.runtimeId})`
      : input.capacity;
  const excludedRecycleAgents =
    excludedRecycleAgentIds.length === 0
      ? sql``
      : sql`AND recycling_validator.id NOT IN (${sql.join(
          excludedRecycleAgentIds.map((agentId) => sql`${agentId}`),
          sql`, `,
        )})`;
  const excludedRuntimeSpawnAgents =
    excludedRuntimeSpawnAgentIds.length === 0
      ? sql``
      : sql`AND spawn_owner.id NOT IN (${sql.join(
          excludedRuntimeSpawnAgentIds.map((agentId) => sql`${agentId}`),
          sql`, `,
        )})`;
  const excludedPhysicalIds = input.excludedProcessAgentIds ?? [];
  const excludedPhysical = excludedPhysicalIds.length
    ? sql.join(
        excludedPhysicalIds.map((id) => sql`${id}`),
        sql`, `,
      )
    : null;
  const admissionEffectId = input.runtimeSpawnAdmissionEffectId;
  const predecessorKey =
    input.candidateKey ??
    (admissionEffectId === undefined
      ? undefined
      : {
          demandAt: sql`(SELECT admission.demand_at FROM task_effects admission WHERE admission.id=${admissionEffectId})`,
          demandOrderId: sql`(SELECT coalesce(admission.demand_order_id,admission.id) FROM task_effects admission WHERE admission.id=${admissionEffectId})`,
        });
  // Logical validation and recycle reservations belong only to open tasks.
  return sql<number>`(
    SELECT coalesce(sum(occupied.slots),0)::integer FROM (
      (SELECT 1 AS slots FROM validations validation LEFT JOIN agents validator ON validator.id = validation.validator_agent_id
        WHERE validation.reserved_runtime_id = ${input.runtimeId} AND validation.status = 'running'
          AND NOT ${closedTaskSql(sql`validation.task_id`)}
          AND (validator.id IS NULL OR NOT ${closedTaskSql(sql`validator.task_id`)})
          AND validator.stop_reason IS DISTINCT FROM ${IDLE_TTL_STOP_REASON}
          AND ${taskExecutionUnpausedSql({ taskId: sql`validation.task_id`, agentId: sql`validator.id` })}
          AND (validator.id IS NULL OR validator.runtime_id IS DISTINCT FROM ${input.runtimeId}
            OR NOT ${runtimeCommittedAgentSql(sql`validator`, input.dbNow)})
          AND NOT EXISTS (SELECT 1 FROM (${eligibleRuntimeStartDemandSql({ runtimeId: input.runtimeId, now: input.dbNow, ready: false, agentId: sql`validator.id`, prefixLimit: 1 })}) validator_demand
            WHERE validator_demand."agentId" = validator.id)
          ${excludedPhysical ? sql`AND (validator.id IS NULL OR validator.id NOT IN (${excludedPhysical}))` : sql``}
          AND (validator.id IS NULL OR NOT (validator.runtime_id IS NOT DISTINCT FROM ${input.runtimeId} AND validator.validator_recycle_token IS NOT NULL AND validator.validator_recycle_stop_confirmed_at IS NULL))
          ${excludedValidations} LIMIT ${capacity})
      UNION ALL
      (SELECT 1 FROM agents recycling_validator WHERE recycling_validator.runtime_id = ${input.runtimeId}
        AND NOT ${closedTaskSql(sql`recycling_validator.task_id`)}
        AND NOT ${runtimeCommittedAgentSql(sql`recycling_validator`, input.dbNow)}
        AND ${taskExecutionUnpausedSql({ taskId: sql`recycling_validator.task_id`, agentId: sql`recycling_validator.id` })}
        AND recycling_validator.validator_recycle_token IS NOT NULL
        AND recycling_validator.validator_recycle_stop_confirmed_at IS NULL
        ${excludedRecycleAgents} LIMIT ${capacity})
      UNION ALL
      (SELECT weighted."weightedSlots" FROM (${weightedRuntimeDemandSql(
        eligibleRuntimeStartDemandSql({
          runtimeId: input.runtimeId,
          now: input.dbNow,
          limit: feasibilityLimit,
          prefixLimit: capacity,
          beforeKey: predecessorKey,
          filter: sql`${input.committedOnly ? sql`false` : sql`true`}
          AND NOT ${runtimeCommittedAgentSql(sql`spawn_owner`, input.dbNow)}
          AND NOT (spawn_owner.validator_recycle_token IS NOT NULL AND spawn_owner.validator_recycle_stop_confirmed_at IS NULL)
          ${excludedRuntimeSpawnAgents}`,
        }),
      )}) weighted LIMIT ${capacity})
    ) occupied
  )`;
}

/**
 * Whether `runtimeReservationCountSql` would be above zero for the whole runtime.
 * The unsent-start set is read once, for reservations and for the validators that own one.
 * Closure, pause and occupancy apply once to the merged owners. That pause check is exact
 * for both: a start and its owner share the same pause sources, and a running
 * validation's sources include those of its validator's own start.
 */
export function runtimeHasReservationSql(input: { runtimeId: string | SQL; dbNow: Date | SQL }) {
  const { runtimeId, dbNow } = input;
  const recycling = (agent: SQL) =>
    sql`(${agent}.validator_recycle_token IS NOT NULL AND ${agent}.validator_recycle_stop_confirmed_at IS NULL)`;
  return sql<boolean>`EXISTS (WITH start_demand AS MATERIALIZED (${eligibleRuntimeStartDemandSql({ runtimeId, now: dbNow, projectReady: true })}),
    reserved AS (
      SELECT validation.task_id, validator.id AS agent_id,
        validator.id IS NULL OR validator.runtime_id IS DISTINCT FROM ${runtimeId} AS elsewhere
      FROM validations validation LEFT JOIN agents validator ON validator.id = validation.validator_agent_id
      WHERE validation.reserved_runtime_id = ${runtimeId} AND validation.status = 'running'
        AND (validator.id IS NULL OR NOT ${closedTaskSql(sql`validator.task_id`)})
        AND validator.stop_reason IS DISTINCT FROM ${IDLE_TTL_STOP_REASON}
        AND NOT EXISTS (SELECT 1 FROM start_demand WHERE start_demand."agentId" = validator.id)
        AND (validator.id IS NULL OR validator.runtime_id IS DISTINCT FROM ${runtimeId} OR NOT ${recycling(sql`validator`)})
      UNION ALL
      SELECT recycling_validator.task_id, recycling_validator.id, false FROM agents recycling_validator
      WHERE recycling_validator.runtime_id = ${runtimeId} AND ${recycling(sql`recycling_validator`)}
      UNION ALL
      SELECT spawn_owner.task_id, spawn_owner.id, false FROM start_demand
      JOIN agents spawn_owner ON spawn_owner.id = start_demand."agentId"
      WHERE start_demand.ready AND NOT ${recycling(sql`spawn_owner`)}
        AND coalesce(start_demand."requiredSlots" <=
          (SELECT ${effectiveRuntimeMaxAgentsSql(sql`max_agents`)} FROM runtimes WHERE id=${runtimeId}), true)
    )
    SELECT 1 FROM reserved LEFT JOIN agents owner ON owner.id = reserved.agent_id
    WHERE (reserved.elsewhere OR NOT ${runtimeCommittedAgentSql(sql`owner`, dbNow)})
      AND NOT ${closedTaskSql(sql`reserved.task_id`)}
      AND ${taskExecutionUnpausedSql({ taskId: sql`reserved.task_id`, agentId: sql`reserved.agent_id` })})`;
}

// These are supersets: a row requires the exact eligibility check, absence rules it out.
function reservationSources(
  runtimeId: string | SQL,
  committedOnly: boolean,
  term: (rows: SQL, paired?: boolean) => SQL,
) {
  const rows = [
    term(sql`SELECT 1 FROM validations bound_validation
      WHERE bound_validation.reserved_runtime_id=${runtimeId} AND bound_validation.status='running'`),
    term(sql`SELECT 1 FROM agents bound_recycle WHERE bound_recycle.runtime_id=${runtimeId}
      AND bound_recycle.validator_recycle_token IS NOT NULL
      AND bound_recycle.validator_recycle_stop_confirmed_at IS NULL`),
  ];
  if (!committedOnly) {
    rows.push(
      term(sql`SELECT 1 FROM task_effects bound_start WHERE bound_start.runtime_id=${runtimeId}
        AND bound_start.effect_kind IN ('runtime_spawn','runtime_wake')
        AND bound_start.state IN ('pending','leased','ambiguous')
        ORDER BY bound_start.demand_at, coalesce(bound_start.demand_order_id, bound_start.id)`),
      term(sql`SELECT 1 FROM task_effects bound_request
        WHERE bound_request.effect_kind='agent_spawn_request' AND bound_request.state IN ('pending','leased')
        ORDER BY bound_request.demand_at, coalesce(bound_request.demand_order_id, bound_request.id)`),
      term(
        sql`SELECT 1 FROM fork_spawn_attempts bound_fork WHERE bound_fork.runtime_id=${runtimeId}
        AND bound_fork.state IN ('waiting_slot','reissue_pending')
        ORDER BY bound_fork.demand_at, coalesce(bound_fork.demand_order_id, bound_fork.attempt_id)`,
        true,
      ),
    );
  }
  return rows;
}

export function runtimeReservationCandidateSql(runtimeId: string | SQL) {
  return sql`(${sql.join(
    reservationSources(runtimeId, false, (rows) => sql`EXISTS (${rows})`),
    sql` OR `,
  )})`;
}

/**
 * Never below committed occupancy plus `runtimeReservationCountSql`: each term counts a
 * superset of one exact arm at no smaller per-row weight. Reservation exclusions only
 * remove exact rows, so they are ignored; committed exclusions must equal the exact read's.
 * Every term reads at most `limit + 1` index entries; ordering by its partial index key keeps
 * that plan independent of sampled statistics. Spawn requests are counted across
 * all hosts because their host is inferred from related rows.
 */
export function runtimeReservationUpperBoundSql(input: {
  runtimeId: string;
  limit: number;
  committedOnly?: boolean;
  committedExcludedAgentIds?: readonly number[];
}): SQL<number> {
  const { runtimeId, limit } = input;
  const capped = (rows: SQL) =>
    sql`(SELECT count(*)::integer FROM (${rows} LIMIT ${limit + 1}) capped)`;
  const terms = [
    capped(
      sql`SELECT 1 FROM (${runtimeCommittedAgentIdsSql({
        runtimeId,
        limit: limit + 1,
        excludedAgentIds: input.committedExcludedAgentIds ?? [],
      })}) committed_agents`,
    ),
    ...reservationSources(runtimeId, input.committedOnly ?? false, (rows, paired) =>
      paired ? sql`2 * ${capped(rows)}` : capped(rows),
    ),
  ];
  return sql<number>`(${sql.join(terms, sql` + `)})`;
}

interface RuntimeOccupancyBoundInput {
  runtime: Pick<typeof runtimes.$inferSelect, "id" | "maxAgents">;
  committedOnly?: boolean;
  committedExcludedAgentIds?: readonly number[];
}

/** The upper bound for a default-ceiling host; null for finite limits, which keep the exact read. */
export async function readRuntimeOccupancyUpperBound(
  reader: Pick<AppDb, "execute">,
  input: RuntimeOccupancyBoundInput,
): Promise<number | null> {
  if (input.runtime.maxAgents !== null) return null;
  const [row] = (
    await reader.execute<{ bound: number }>(
      sql`SELECT ${runtimeReservationUpperBoundSql({
        runtimeId: input.runtime.id,
        limit: runtimeAgentCapacity(input.runtime),
        committedOnly: input.committedOnly,
        committedExcludedAgentIds: input.committedExcludedAgentIds,
      })} AS bound`,
    )
  ).rows;
  if (!row) throw new Error("runtime occupancy bound read failed");
  return row.bound;
}

/**
 * Default-ceiling hosts skip the exact occupancy read when the upper bound already fits.
 * Finite limits are small, so their bound would rarely fit; they keep the exact read.
 */
export async function runtimeOccupancyWithinBound(
  reader: Pick<AppDb, "execute">,
  input: RuntimeOccupancyBoundInput & { requested: number },
): Promise<boolean> {
  if (input.runtime.maxAgents !== null) return false;
  if (input.requested > runtimeAgentCapacity(input.runtime)) return false;
  const bound = await readRuntimeOccupancyUpperBound(reader, input);
  return bound !== null && bound + input.requested <= runtimeAgentCapacity(input.runtime);
}

type AgentLiveValues = Omit<PgUpdateSetSource<typeof agents>, "runtimeId" | "state">;

export interface AgentLiveTransitionInput {
  runtimeId: string;
  agentId: number;
  expectedExecutionGeneration: number;
  values: AgentLiveValues;
  capacity: AgentLiveCapacityPolicy;
  liveState?: AgentLiveState;
  authority?: SessionAuthority | null;
  clearPendingInputs?: boolean;
  /** Runtime evidence may only project the runtime already pinned on the row. */
  runtimeEvidence?: boolean;
  /** The same owner mutation arms a durable start; admission belongs to its send boundary. */
  deferCapacityToStartEffect?: boolean;
  /**
   * States the row must still be in, checked under the agent row lock.
   *
   * A generation fence alone does not prove nobody else is already spawning
   * this exact generation: a manual Start commits `working` with a NULL pid,
   * and the pid only lands when the runtime acks. A recovery path that must be
   * the sole spawner names the dead states it expects here, so a competing
   * spawn is rejected before the slot is admitted rather than after the second
   * SpawnAgent is on the wire.
   */
  expectedStates?: readonly AgentState[];
  expectedRuntimeId?: string | null;
  expectedSpawnIncarnationId?: string | null;
  expectedPid?: number | null;
  expectedSessionId?: string | null;
  /**
   * The task runtime pin the caller placed against, checked under the task row
   * lock. When `next` differs, the pin moves in the same transaction as the
   * live claim, so a concurrent start and runtime switch cannot interleave.
   */
  taskRuntimePin?: { expected: string | null; next: string | null };
}

export interface AgentLiveTransitionOptions {
  beforeTaskLock?: (tx: Tx) => Promise<void>;
  /** Acquire participant key resources after runtime authority and before task/agent owner locks. */
  afterRuntimeAuthority?: (tx: Tx) => Promise<void>;
  lockAgent?: boolean;
  ownerRows?: RuntimeSignalOwnerRows;
  taskCardReservation?: TaskCardMutation;
  /** Lock the task projection after the task and before the agent. */
  lockTaskStateBeforeAgent?: boolean;
  /**
   * Refuse the transition on the locked agent row BEFORE capacity admission.
   *
   * For facts that make the transition obsolete regardless of capacity — the
   * caller gets its typed decline instead of a capacity throw it would have to
   * classify.
   */
  declineBeforeAdmission?: (agent: typeof agents.$inferSelect) => AgentLiveTransitionDecline | null;
}

interface RuntimeSessionIdentity {
  id: string;
  activeConnectionId: string;
  activeConnectionSeq: number;
}

export interface AgentLiveTransitionContext {
  tx: Tx;
  agent: typeof agents.$inferSelect;
  runtime: RuntimeCapacityRow | RuntimeSessionIdentity;
  taskState: typeof taskStates.$inferSelect | null;
}

export interface RuntimeLiveAdmissionCandidate {
  agentId: number;
  executionGeneration: number;
  taskId: string;
  wireName: string;
  runtimeId: string | null;
  state: AgentState;
  nextRuntimeId: string;
  nextState: AgentState;
}

/**
 * Apply the capacity accounting shared by single-agent live writers and
 * authoritative runtime snapshots after the caller has locked the runtime.
 *
 * Candidates are removed from the durable occupancy snapshot and then added
 * back with their projected states. This lets one atomic ActiveAgents snapshot
 * park an absent process and adopt its replacement without temporarily
 * double-counting, while every valid validation reservation
 * still occupies a slot. A live transition may exclude only reservations owned
 * by its exact task, agent, generation, and runtime witnesses.
 */
export async function admitRuntimeLiveTransitions(
  tx: Tx,
  input: {
    runtime: Pick<RuntimeCapacityRow, "id" | "maxAgents">;
    candidates: readonly RuntimeLiveAdmissionCandidate[];
    capacity: AgentLiveCapacityPolicy;
    /** This transaction's `now()`, when the caller already read it. */
    dbNow?: Date;
    /**
     * Every live candidate is a process the runtime reports running. It
     * occupies its slot regardless of admission, so reservations are still
     * validated and settled but over-capacity never refuses it: unsent
     * spawns/wakes defer at their own dispatch admission instead.
     */
    observedProcesses?: boolean;
    runtimeSpawnAdmissionEffectId?: string;
  },
): Promise<void> {
  await disableTransactionJit(tx);
  if (input.candidates.length === 0) return undefined;
  const candidateIds = [...new Set(input.candidates.map((candidate) => candidate.agentId))];
  if (candidateIds.length !== input.candidates.length) {
    throw new Error("runtime live admission candidates must be unique");
  }
  if (input.candidates.some((candidate) => candidate.nextRuntimeId !== input.runtime.id)) {
    throw new Error("runtime live admission candidate targets another runtime");
  }

  // Ordinary single-agent dispatch checks all three admission facts after the
  // owner locks. Any reservation takes the full typed path below.
  const singleton = input.candidates.length === 1 ? input.candidates[0] : undefined;
  const ordinary =
    singleton &&
    input.runtimeSpawnAdmissionEffectId !== undefined &&
    input.capacity.kind === "unreserved" &&
    input.observedProcesses !== true
      ? (
          await tx.execute<{ unpaused: boolean; hasReservation: boolean }>(sql`
          SELECT ${taskExecutionUnpausedSql({
            taskId: sql`${singleton.taskId}`,
            agentId: sql`${singleton.agentId}`,
          })} AS unpaused,
          (EXISTS (SELECT 1 FROM task_agent_resume_owners WHERE agent_id=${singleton.agentId})
            OR EXISTS (SELECT 1 FROM validations v JOIN tasks t ON t.id=v.task_id
              WHERE v.validator_agent_id=${singleton.agentId} AND v.status='running'
                AND v.reserved_runtime_id IS NOT NULL)) AS "hasReservation"
        `)
        ).rows[0]
      : undefined;
  if (ordinary?.unpaused === false) throw new TaskExecutionPausedError();
  const unreserved = ordinary?.unpaused === true && !ordinary.hasReservation;
  if (!unreserved && input.observedProcesses !== true)
    for (const candidate of input.candidates) {
      if (
        await readTaskExecutionPaused(tx, { taskId: candidate.taskId, agentId: candidate.agentId })
      )
        throw new TaskExecutionPausedError();
    }

  // The agent locks are held by admission callers. A resume hold is not a
  // generic permission to start: only its one bound launch can consume it.
  const resumeOwners = unreserved
    ? []
    : await tx
        .select()
        .from(taskAgentResumeOwners)
        .where(inArray(taskAgentResumeOwners.agentId, candidateIds));
  let usesResumeReservation = false;
  if (
    input.observedProcesses !== true &&
    (resumeOwners.length > 0 || input.capacity.kind === "task_resume_reservation")
  ) {
    const policy = input.capacity;
    const owner = resumeOwners[0];
    const candidate = input.candidates[0];
    if (
      policy.kind !== "task_resume_reservation" ||
      input.candidates.length !== 1 ||
      resumeOwners.length !== 1 ||
      owner === undefined ||
      candidate === undefined ||
      owner.id !== policy.resumeOwnerId ||
      owner.state !== "launching" ||
      owner.stopProvenAt === null ||
      owner.runtimeId !== input.runtime.id ||
      owner.taskId !== candidate.taskId ||
      owner.agentId !== candidate.agentId ||
      owner.successorExecutionGeneration !== candidate.executionGeneration ||
      owner.launchEffectId !== policy.launchEffectId ||
      (input.runtimeSpawnAdmissionEffectId !== undefined &&
        input.runtimeSpawnAdmissionEffectId !== policy.launchEffectId)
    )
      throw new RuntimeCapacityReservationError("task resume owner does not match this launch");
    const [binding] = await tx
      .select({ incarnation: agents.turnIncarnationId })
      .from(agents)
      .where(eq(agents.id, owner.agentId))
      .limit(1);
    if (!binding || binding.incarnation !== owner.successorSpawnIncarnationId)
      throw new RuntimeCapacityReservationError("task resume successor incarnation changed");
    usesResumeReservation = true;
  }

  const validationReservation =
    input.capacity.kind === "validation_reservation"
      ? (
          await tx
            .select({
              validationId: validations.id,
              status: validations.status,
              validatorAgentId: validations.validatorAgentId,
              validatorExecutionGeneration: validations.validatorExecutionGeneration,
              requesterKind: validations.requesterKind,
              requesterTaskId: validations.requesterTaskId,
              targetTaskId: validations.taskId,
              targetGoalTaskId: tasks.goalTaskId,
              runtimeId: validations.reservedRuntimeId,
            })
            .from(validations)
            .innerJoin(tasks, eq(tasks.id, validations.taskId))
            .where(eq(validations.id, input.capacity.validationId))
            .for("update", { of: validations })
            .limit(1)
        )[0]
      : undefined;
  if (input.capacity.kind === "validation_reservation") {
    const owner = input.candidates.length === 1 ? input.candidates[0] : undefined;
    if (
      owner === undefined ||
      validationReservation?.status !== "running" ||
      validationReservation.validatorAgentId !== owner.agentId ||
      validationReservation.validatorExecutionGeneration !== owner.executionGeneration ||
      validationReservation.requesterKind !== "goalie" ||
      validationReservation.requesterTaskId !== owner.taskId ||
      validationReservation.targetTaskId === owner.taskId ||
      validationReservation.targetGoalTaskId !== owner.taskId ||
      validationReservation.runtimeId !== input.runtime.id
    ) {
      throw new RuntimeCapacityReservationError(input.capacity.validationId);
    }
  }

  const automaticallyOwnedValidationReservations = unreserved
    ? []
    : input.capacity.kind === "validation_reservation"
      ? validationReservation === undefined
        ? []
        : [validationReservation]
      : await tx
          .select({
            validationId: validations.id,
            validatorAgentId: validations.validatorAgentId,
            validatorExecutionGeneration: validations.validatorExecutionGeneration,
            requesterKind: validations.requesterKind,
            requesterTaskId: validations.requesterTaskId,
            targetTaskId: validations.taskId,
            targetGoalTaskId: tasks.goalTaskId,
            runtimeId: validations.reservedRuntimeId,
          })
          .from(validations)
          .innerJoin(tasks, eq(tasks.id, validations.taskId))
          .where(
            and(
              eq(validations.status, "running"),
              // A reservation is `reserved_runtime_id`. Only a validator borrowing
              // another task's runtime holds one, so only those rows are audited
              // as borrows below; a same-task validator counts as ordinary live
              // occupancy instead.
              isNotNull(validations.reservedRuntimeId),
              inArray(validations.validatorAgentId, candidateIds),
            ),
          );
  const ownedValidationIds: string[] = [];
  const reservationOwners = new Set<number>();
  for (const owned of automaticallyOwnedValidationReservations) {
    const candidate = input.candidates.find((item) => item.agentId === owned.validatorAgentId);
    if (candidate === undefined) continue;
    if (
      candidate.executionGeneration !== owned.validatorExecutionGeneration ||
      owned.requesterKind !== "goalie" ||
      candidate.taskId !== owned.requesterTaskId ||
      owned.targetTaskId === candidate.taskId ||
      owned.targetGoalTaskId !== candidate.taskId ||
      input.runtime.id !== owned.runtimeId
    ) {
      throw new RuntimeCapacityReservationError(owned.validationId);
    }
    if (reservationOwners.has(candidate.agentId)) {
      throw new RuntimeCapacityReservationError(owned.validationId);
    }
    reservationOwners.add(candidate.agentId);
    ownedValidationIds.push(owned.validationId);
  }

  const newLiveCandidates = input.candidates.filter(
    (candidate) =>
      candidate.nextRuntimeId === input.runtime.id &&
      LIVE_AGENT_STATES.includes(candidate.nextState as never),
  );
  const hasNewLiveOwner = newLiveCandidates.some(
    (candidate) =>
      candidate.runtimeId !== input.runtime.id ||
      !LIVE_AGENT_STATES.includes(candidate.state as never),
  );
  const runtimeLimit = runtimeAgentCapacity(input.runtime);
  if (
    usesResumeReservation ||
    (!hasNewLiveOwner && input.runtimeSpawnAdmissionEffectId === undefined) ||
    input.observedProcesses === true
  )
    return;

  // The runtime lock serializes this read with every send admission. Younger
  // unsent wake reservations cannot prevent the oldest demand from using a
  // free slot. Dispatched owners keep their reservation until runtime evidence.
  const [runtimeSpawnAdmissionEffect] =
    input.runtimeSpawnAdmissionEffectId === undefined
      ? await tx
          .select({ id: taskEffects.id })
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.runtimeId, input.runtime.id),
              inArray(taskEffects.effectKind, ["runtime_spawn", "runtime_wake"]),
              inArray(taskEffects.state, ["pending", "leased", "ambiguous"]),
              sql`(${sql.join(
                newLiveCandidates.map(
                  (candidate) => sql`(
              ${taskEffects.taskId} = ${candidate.taskId}
              AND ${taskEffects.agentId} = ${String(candidate.agentId)}
              AND ${taskEffects.target} = ${taskEffects.agentId}
              AND ${taskEffects.executionGeneration} = ${candidate.executionGeneration}
              AND ${taskEffects.spawnIncarnationId} IS NOT DISTINCT FROM (
                SELECT admission_owner.turn_incarnation_id FROM ${agents} admission_owner
                 WHERE admission_owner.id = ${candidate.agentId}
              )
            )`,
                ),
                sql` OR `,
              )})`,
            ),
          )
          .orderBy(asc(taskEffects.createdAt), asc(taskEffects.id))
          .limit(1)
      : [{ id: input.runtimeSpawnAdmissionEffectId }];
  const dbNow = input.dbNow ?? (await taskStateDbNow(tx));
  if (
    await runtimeOccupancyWithinBound(tx, {
      runtime: input.runtime,
      requested: newLiveCandidates.length,
      committedExcludedAgentIds: candidateIds,
    })
  )
    return;
  const occupancy = await tx.execute<{
    liveCount: number;
    reservedCount: number;
  }>(sql`
    SELECT
      (
        SELECT count(*)::integer FROM (${runtimeCommittedAgentIdsSql({
          runtimeId: input.runtime.id,
          limit: runtimeLimit + 1,
          excludedAgentIds: candidateIds,
        })}) committed_agents
      ) AS "liveCount",
      ${runtimeReservationCountSql({
        runtimeId: input.runtime.id,
        dbNow,
        capacity: runtimeLimit,
        excludedValidationIds: ownedValidationIds,
        excludedRecycleAgentIds: candidateIds,
        excludedRuntimeSpawnAgentIds: newLiveCandidates.map((candidate) => candidate.agentId),
        runtimeSpawnAdmissionEffectId: runtimeSpawnAdmissionEffect?.id,
      })} AS "reservedCount"
  `);
  const occupancyRow = occupancy.rows[0];
  if (occupancyRow === undefined) throw new Error("runtime occupancy read failed");
  if (
    occupancyRow.liveCount + newLiveCandidates.length + occupancyRow.reservedCount >
    runtimeLimit
  ) {
    throw new RuntimeCapacityExhaustedError(input.runtime.id);
  }
  return;
}

/**
 * Run a live owner mutation inside the canonical runtime-capacity transaction.
 *
 * Projection writers use this seam instead of first committing a plain agent
 * update and repairing projections afterward. The runtime row remains the
 * first lock, admission uses the same live/reservation accounting as every
 * other activation, and the caller's owner mutation either commits with claim
 * settlement or rolls back with it.
 */
/**
 * Why a live transition did not commit.
 *
 * Every one of these is **obsolete**, not retryable, and the classification is
 * deliberate: `lockRuntimeCapacity` below takes `FOR UPDATE`, so it *blocks* on
 * contention and returns null only when the row is absent. The same holds for
 * the task lock and the agent read. Durable absence does not become presence on
 * a replay, so treating any of them as retryable would park a runtime's
 * single-frame-in-flight outbox on a signal that can never apply.
 *
 * The one genuinely retryable failure is `TaskOwnerMutationConflictError`, which
 * propagates as a throw from the owner CAS rather than appearing here.
 */
export type AgentLiveTransitionBlockedReason =
  | "runtime_missing"
  | "authority_superseded"
  | "generation_missing"
  | "task_missing"
  /** The task closed with `outcome: error` and the user archived that failure. */
  | "task_error_archived"
  | "pat_host"
  | "agent_row_missing"
  | "foreign_runtime"
  | "execution_repo_invalidated"
  | "nudge_loop"
  /** `expectedStates` was set and the locked row is no longer in one of them. */
  | "state_fence_lost"
  /** `taskRuntimePin.expected` no longer matches the locked task row. */
  | "task_pin_changed"
  /** The caller's `mutate` declined; its own `reason` carries the detail. */
  | "mutate_declined";

export type AgentLiveTransitionOutcome<T> =
  | { kind: "committed"; value: T }
  | {
      kind: "blocked";
      reason: AgentLiveTransitionBlockedReason;
      /** Set when `reason` is `mutate_declined`: the caller's own code. */
      declineReason?: string;
      /** Only a caller's decline can claim the signal is still worth replaying. */
      replayable: boolean;
    };

const AGENT_LIVE_DECLINE = Symbol("agentLiveTransitionDecline");

export interface AgentLiveTransitionDecline {
  readonly [AGENT_LIVE_DECLINE]: true;
  readonly reason: string;
  readonly replayable: boolean;
}

/**
 * Decline from inside `mutate`. Only the caller knows whether its refusal means
 * "this signal is obsolete" (a stale incarnation or turn epoch) or "we lost a
 * race and the fact is still unrecorded", so it names both.
 */
export function declineAgentLiveTransition(
  reason: string,
  options: { replayable?: boolean } = {},
): AgentLiveTransitionDecline {
  return {
    [AGENT_LIVE_DECLINE]: true,
    reason,
    replayable: options.replayable ?? false,
  };
}

function isDecline(value: object): value is AgentLiveTransitionDecline {
  return (value as Partial<AgentLiveTransitionDecline>)[AGENT_LIVE_DECLINE] === true;
}

export async function transitionAgentToLiveAtomically<T>(
  db: AppDb,
  input: AgentLiveTransitionInput,
  mutate: (context: AgentLiveTransitionContext) => Promise<T | AgentLiveTransitionDecline>,
  options: AgentLiveTransitionOptions = {},
): Promise<AgentLiveTransitionOutcome<T>> {
  const blocked = (reason: AgentLiveTransitionBlockedReason): AgentLiveTransitionOutcome<T> => ({
    kind: "blocked",
    reason,
    replayable: false,
  });
  const transition = async (tx: Tx): Promise<AgentLiveTransitionOutcome<T>> => {
    if (options.afterRuntimeAuthority && usableRuntimeSignalOwners(tx, options.ownerRows))
      throw new Error("participant prelocks require unlocked owner rows");
    await options.beforeTaskLock?.(tx);
    const execution = signalExecution.getStore();
    const fastEvidence = input.runtimeEvidence && execution?.capacityRequired === false;
    if (fastEvidence && !usableRuntimeSignalOwners(tx, options.ownerRows))
      await input.authority?.assertHeld(tx);
    const admission =
      fastEvidence && input.authority
        ? ((usableRuntimeSignalOwners(tx, options.ownerRows)
            ? options.ownerRows.admittedSession
            : undefined) ?? getRuntimeSessionAdmission(tx, input.authority))
        : undefined;
    const exactAdmission =
      admission &&
      input.authority &&
      admission.runtimeId === input.runtimeId &&
      admission.connectionId === input.authority.connectionId &&
      admission.activeConnectionSeq === input.authority.activeConnectionSeq
        ? admission
        : undefined;
    const fullRuntime =
      usableRuntimeSignalOwners(tx, options.ownerRows) && options.ownerRows.runtime
        ? options.ownerRows.runtime
        : exactAdmission
          ? null
          : fastEvidence
            ? ((
                await tx.select().from(runtimes).where(eq(runtimes.id, input.runtimeId)).limit(1)
              )[0] ?? null)
            : await lockRuntimeCapacity(tx, input.runtimeId);
    const runtime =
      fullRuntime ??
      (exactAdmission
        ? {
            id: exactAdmission.runtimeId,
            activeConnectionId: exactAdmission.connectionId,
            activeConnectionSeq: exactAdmission.activeConnectionSeq,
          }
        : null);
    if (runtime === null) return blocked("runtime_missing");
    if (
      input.authority &&
      (input.authority.runtimeId !== runtime.id ||
        runtime.activeConnectionId !== input.authority.connectionId ||
        runtime.activeConnectionSeq !== input.authority.activeConnectionSeq)
    ) {
      return blocked("authority_superseded");
    }
    await options.afterRuntimeAuthority?.(tx);
    // Discover only immutable ownership before locking. Every production path
    // that can make an owner live then shares runtime -> task -> agent with
    // the task-state kernel. Card allocation follows accepted owner work.
    const ownerRows = usableRuntimeSignalOwners(tx, options.ownerRows)
      ? options.ownerRows
      : undefined;
    const [candidate] = ownerRows
      ? [{ taskId: ownerRows.task.id, projectId: ownerRows.task.projectId }]
      : await tx
          .select({ taskId: agents.taskId, projectId: tasks.projectId })
          .from(agents)
          .innerJoin(tasks, eq(tasks.id, agents.taskId))
          .where(
            and(
              eq(agents.id, input.agentId),
              eq(agents.executionGeneration, input.expectedExecutionGeneration),
            ),
          )
          .limit(1);
    if (!candidate) return blocked("generation_missing");
    if (options.taskCardReservation) {
      if (
        options.taskCardReservation.projectId !== candidate.projectId ||
        options.taskCardReservation.taskId !== candidate.taskId
      ) {
        throw new Error("runtime capacity received a foreign task-card reservation");
      }
    }
    const [lockedTask] = ownerRows
      ? [ownerRows.task]
      : await tx
          .select({
            id: tasks.id,
            errorArchivedAt: tasks.errorArchivedAt,
            kind: tasks.kind,
            workflowId: tasks.workflowId,
            runtimeId: tasks.runtimeId,
          })
          .from(tasks)
          .where(and(eq(tasks.id, candidate.taskId), eq(tasks.projectId, candidate.projectId)))
          .for(TASK_ROW_LOCK)
          .limit(1);
    if (!lockedTask) return blocked("task_missing");
    if (isPatHost(lockedTask)) return blocked("pat_host");
    // An archived failure never runs again — this is the one gate every spawn
    // passes through, and it is taken under the same task row lock the
    // `archive_error_closure` command takes, so the two serialize instead of
    // racing. Manual Start, auto-respawn and the effect dispatcher all land
    // here.
    if (lockedTask.errorArchivedAt !== null) return blocked("task_error_archived");
    if (input.taskRuntimePin && lockedTask.runtimeId !== input.taskRuntimePin.expected) {
      return blocked("task_pin_changed");
    }

    const [lockedTaskState] = ownerRows
      ? [ownerRows.state]
      : options.lockTaskStateBeforeAgent
        ? await tx
            .select()
            .from(taskStates)
            .where(eq(taskStates.taskId, candidate.taskId))
            .for("update")
            .limit(1)
        : [];

    const agentQuery = tx
      .select({ agent: agents, rolloverActive: activeConversationBranchRolloverSql(agents.taskId) })
      .from(agents)
      .where(
        and(
          eq(agents.id, input.agentId),
          eq(agents.executionGeneration, input.expectedExecutionGeneration),
        ),
      )
      .limit(1);
    const [agentRow] = ownerRows
      ? [
          {
            agent: ownerRows.agent,
            rolloverActive:
              !input.runtimeEvidence &&
              Boolean(await activeConversationBranchRollover(tx, candidate.taskId)),
          },
        ]
      : options.lockAgent === false
        ? await agentQuery
        : await agentQuery.for("update");
    const agent = agentRow?.agent;
    if (!agent) return blocked("agent_row_missing");
    if (!input.runtimeEvidence && agentRow.rolloverActive) return blocked("state_fence_lost");
    // Under the row lock, so a competing spawn of this same generation has
    // either already committed its live state (and we lose here) or has not
    // reached its own lock yet (and it loses there). One of the two proceeds.
    if (input.expectedStates !== undefined && !input.expectedStates.includes(agent.state)) {
      return blocked("state_fence_lost");
    }
    if (
      (input.expectedRuntimeId !== undefined && agent.runtimeId !== input.expectedRuntimeId) ||
      (input.expectedSpawnIncarnationId !== undefined &&
        agent.turnIncarnationId !== input.expectedSpawnIncarnationId) ||
      (input.expectedPid !== undefined && agent.pid !== input.expectedPid) ||
      (input.expectedSessionId !== undefined && agent.sessionId !== input.expectedSessionId)
    ) {
      return blocked("state_fence_lost");
    }
    // Before admission, not inside `mutate`: capacity and reservations are
    // claimed for this transition on the way to the callback, and a caller
    // whose answer is already "this signal is obsolete" must never claim them
    // to find that out. Runtime evidence names a running process, so its
    // admission never refuses for capacity; control-plane starts still throw
    // `RuntimeCapacityExhaustedError` when the slot is gone.
    const preAdmission = options.declineBeforeAdmission?.(agent);
    if (preAdmission) {
      return {
        kind: "blocked",
        reason: "mutate_declined",
        declineReason: preAdmission.reason,
        replayable: preAdmission.replayable,
      };
    }

    // Split so each rejection names itself: a signal from a runtime that no
    // longer owns the agent is a different fact from an invalidated worktree or
    // a spent system-input budget, and only the last one warrants a stop.
    if (input.runtimeEvidence) {
      if (agent.runtimeId !== runtime.id) return blocked("foreign_runtime");
      if (agent.errorType === "execution_repo_invalidated") {
        return blocked("execution_repo_invalidated");
      }
      if (agent.state === "errored" && agent.errorType === "nudge_loop") {
        return blocked("nudge_loop");
      }
    }

    if (fastEvidence) {
      if (
        !LIVE_AGENT_STATES.includes(agent.state as never) ||
        agent.runtimeId !== runtime.id ||
        agent.errorType === "execution_repo_invalidated" ||
        agent.errorType === "nudge_loop"
      ) {
        throw new RuntimeCapacityRetryRequired();
      }
    }
    if (!fastEvidence && fullRuntime)
      await admitRuntimeLiveTransitions(tx, {
        runtime: fullRuntime,
        candidates: [
          {
            agentId: agent.id,
            executionGeneration: agent.executionGeneration,
            taskId: agent.taskId,
            wireName: agent.wireName,
            runtimeId: agent.runtimeId,
            state: agent.state,
            nextRuntimeId: runtime.id,
            nextState: input.liveState ?? "working",
          },
        ],
        capacity: input.capacity,
        observedProcesses:
          input.runtimeEvidence === true || input.deferCapacityToStartEffect === true,
      });
    const result = await mutate({ tx, agent, runtime, taskState: lockedTaskState ?? null });
    if (typeof result === "object" && result !== null && isDecline(result)) {
      return {
        kind: "blocked",
        reason: "mutate_declined",
        declineReason: result.reason,
        replayable: result.replayable,
      };
    }
    const pin = input.taskRuntimePin;
    if (pin && pin.next !== pin.expected) {
      await tx.update(tasks).set({ runtimeId: pin.next }).where(eq(tasks.id, lockedTask.id));
      await requestDispatch(tx, [pin.expected, pin.next]);
    }
    if (input.clearPendingInputs) {
      const pendingRows = await tx
        .select({
          id: pendingAgentInputs.id,
          deliveryAttemptId: pendingAgentInputs.deliveryAttemptId,
          sentSpawnIncarnationId: pendingAgentInputs.sentSpawnIncarnationId,
        })
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, agent.id));
      for (const pending of pendingRows) {
        if (pending.deliveryAttemptId === null && pending.sentSpawnIncarnationId === null) {
          await terminallyRemovePendingInput(tx, {
            identity: {
              id: pending.id,
              deliveryAttemptId: null,
              sentSpawnIncarnationId: null,
            },
            reason: "deliberate_stop",
          });
        } else if (pending.deliveryAttemptId !== null && pending.sentSpawnIncarnationId !== null) {
          await terminallyRemovePendingInput(tx, {
            identity: {
              id: pending.id,
              deliveryAttemptId: pending.deliveryAttemptId,
              sentSpawnIncarnationId: pending.sentSpawnIncarnationId,
            },
            reason: "deliberate_stop",
          });
        }
      }
    }
    return { kind: "committed", value: result };
  };
  return withRuntimeSignalOwnerSavepoint(db, options.ownerRows, transition);
}

/**
 * Claim an existing agent generation as live while holding the runtime's
 * capacity lock through the write. Unreserved transitions must fit beside all
 * live agents and valid open reservations. Validation transitions exclude only
 * their exact owned reservation. Runtime-session fencing is
 * checked from the same locked row, avoiding a SHARE-to-UPDATE lock upgrade
 * deadlock.
 */
export async function transitionAgentToLive(
  db: AppDb,
  input: AgentLiveTransitionInput,
): Promise<typeof agents.$inferSelect | null> {
  const outcome = await transitionAgentToLiveAtomically(
    db,
    input,
    async ({ tx, agent, runtime }) => {
      const priorState = agent.state;
      const [updated] = await tx
        .update(agents)
        .set({
          ...input.values,
          ...strandedRepairEpisodeValues(input.values),
          ...clearResourceUsageOnProcessChange(input.values),
          runtimeId: runtime.id,
          state: input.liveState ?? "working",
        })
        .where(
          and(
            eq(agents.id, input.agentId),
            eq(agents.executionGeneration, input.expectedExecutionGeneration),
            ...(input.expectedRuntimeId === undefined
              ? []
              : input.expectedRuntimeId === null
                ? [isNull(agents.runtimeId)]
                : [eq(agents.runtimeId, input.expectedRuntimeId)]),
            ...(input.expectedSpawnIncarnationId === undefined
              ? []
              : input.expectedSpawnIncarnationId === null
                ? [isNull(agents.turnIncarnationId)]
                : [eq(agents.turnIncarnationId, input.expectedSpawnIncarnationId)]),
            ...(input.expectedPid === undefined
              ? []
              : input.expectedPid === null
                ? [isNull(agents.pid)]
                : [eq(agents.pid, input.expectedPid)]),
          ),
        )
        .returning();
      if (!updated) return declineAgentLiveTransition("generation_fence_lost");
      if (input.values.autoStartCount === 0) await clearAutoStartCharges(tx, updated);
      if (priorState === "errored") {
        const [task] = await tx
          .select({ projectId: tasks.projectId })
          .from(tasks)
          .where(eq(tasks.id, agent.taskId))
          .limit(1);
        if (task === undefined)
          throw new Error(`task ${agent.taskId} disappeared during live transition`);
        await recordTaskCardUpsert(tx, {
          projectId: task.projectId,
          taskId: agent.taskId,
          writerKind: "agent",
        });
      }
      if (input.values.retryNotBefore === null && agent.retryNotBefore !== null) {
        await requestTaskDispatch(tx, agent.taskId, { runtimeIds: [agent.runtimeId] });
      }
      return { updated, priorState };
    },
  );
  const pinMoved =
    input.taskRuntimePin !== undefined &&
    input.taskRuntimePin.next !== input.taskRuntimePin.expected;
  if (outcome.kind === "committed" && (outcome.value.priorState === "errored" || pinMoved)) {
    const live = outcome.value.updated;
    await publishCommittedTaskMutationWithoutPreImage(db, {
      taskId: live.taskId,
      signals: [{ tag: "agentChanged" }, { tag: "taskChanged" }],
    });
  }
  // Callers of this wrapper act on presence alone; the typed reason is carried
  // by `transitionAgentToLiveAtomically` for the runtime-signal paths that must
  // decide between acknowledging and redelivering.
  return outcome.kind === "committed" ? outcome.value.updated : null;
}

export interface RuntimeSlotAdmissionInput {
  runtime: Pick<RuntimeCapacityRow, "id" | "maxAgents">;
  candidate: RuntimeDemandKey;
  requiredSlots: number;
  excludedAgentIds?: readonly number[];
  now?: Date;
}

/** Candidate-aware FIFO admission; callers retain the runtime row lock through reservation. */
export async function admitRuntimeSlots(
  tx: Tx,
  input: RuntimeSlotAdmissionInput,
): Promise<boolean> {
  await disableTransactionJit(tx);
  if (!Number.isInteger(input.requiredSlots) || input.requiredSlots < 1)
    throw new Error("runtime slot requirement must be a positive integer");
  const limit = runtimeAgentCapacity(input.runtime);
  if (input.requiredSlots > limit) return false;
  const now = input.now ?? (await taskStateDbNow(tx));
  if (
    await runtimeOccupancyWithinBound(tx, {
      runtime: input.runtime,
      requested: input.requiredSlots,
      committedExcludedAgentIds: input.excludedAgentIds ?? [],
    })
  )
    return true;
  const [occupied] = (
    await tx.execute<{ committed: number; predecessors: number }>(
      runtimeSlotAdmissionSql({ ...input, limit, now }),
    )
  ).rows;
  if (!occupied) throw new Error("runtime slot admission read failed");
  return occupied.committed + occupied.predecessors + input.requiredSlots <= limit;
}

/** The single admission read `admitRuntimeSlots` issues under the runtime lock. */
export function runtimeSlotAdmissionSql(
  input: Omit<RuntimeSlotAdmissionInput, "requiredSlots" | "now"> & { limit: number; now: Date },
) {
  const excluded = input.excludedAgentIds ?? [];
  return sql`SELECT
    (SELECT count(*)::integer FROM (${runtimeCommittedAgentIdsSql({
      runtimeId: input.runtime.id,
      limit: input.limit + 1,
      excludedAgentIds: excluded,
    })}) committed_agents) AS committed,
    ${runtimeReservationCountSql({
      runtimeId: input.runtime.id,
      dbNow: input.now,
      capacity: input.limit,
      candidateKey: input.candidate,
      excludedRecycleAgentIds: excluded,
      excludedRuntimeSpawnAgentIds: excluded,
      excludedProcessAgentIds: excluded,
    })} AS predecessors`;
}

/** The caller arms all requested demand in this same transaction after success. */
export async function reserveRuntimeSlotsAllOrNothing(
  tx: Tx,
  demands: readonly { runtimeId: string; agentIds: readonly number[] }[],
): Promise<
  | { ok: true }
  | {
      ok: false;
      runtimeId: string;
      reason: "exceeds_limit" | "insufficient_slots";
      free: number;
      requested: number;
    }
> {
  const groups = new Map<string, Set<number>>();
  for (const demand of demands) {
    const agents = groups.get(demand.runtimeId) ?? new Set<number>();
    for (const id of demand.agentIds) agents.add(id);
    groups.set(demand.runtimeId, agents);
  }
  const locked = [];
  for (const runtimeId of [...groups.keys()].sort()) {
    const runtime = await lockRuntimeCapacity(tx, runtimeId);
    if (!runtime) throw new Error(`Runtime ${runtimeId} is missing`);
    locked.push(runtime);
  }
  const now = await taskStateDbNow(tx);
  for (const runtime of locked) {
    const maxAgents = runtimeAgentCapacity(runtime);
    const ids = [...(groups.get(runtime.id) ?? [])];
    const requested = ids.length;
    if (
      await runtimeOccupancyWithinBound(tx, {
        runtime,
        requested,
        committedExcludedAgentIds: ids,
      })
    )
      continue;
    const [row] = (
      await tx.execute<{ occupied: number }>(sql`SELECT
      (SELECT count(*)::integer FROM (${runtimeCommittedAgentIdsSql({
        runtimeId: runtime.id,
        limit: maxAgents + 1,
        excludedAgentIds: ids,
      })}) committed_agents) +
      ${runtimeReservationCountSql({
        runtimeId: runtime.id,
        dbNow: now,
        capacity: maxAgents,
        excludedRecycleAgentIds: ids,
        excludedRuntimeSpawnAgentIds: ids,
        excludedProcessAgentIds: ids,
      })} AS occupied`)
    ).rows;
    if (!row) throw new Error("runtime bulk capacity read failed");
    const free = Math.max(0, maxAgents - row.occupied);
    if (requested > maxAgents || requested > free)
      return {
        ok: false,
        runtimeId: runtime.id,
        reason: requested > maxAgents ? "exceeds_limit" : "insufficient_slots",
        free,
        requested,
      };
  }
  return { ok: true };
}

/** Display occupancy; admission owns the authoritative reservation calculation. */
export function runtimeSlotUsageSql(runtimeId: string): SQL<number> {
  const now = new Date();
  return sql<number>`((SELECT count(*)::int FROM (${runtimeCommittedAgentIdsSql({ runtimeId })}) committed_agents) +
    ${runtimeReservationCountSql({ runtimeId, dbNow: now, committedOnly: true })})`;
}
