import { LEGACY_PROVISION_WAIT } from "@/lib/task-state/first-start-provision";
import type { TaskEffectRow } from "./claim";
import { competingSpawnOwnerIdSql } from "@/server/engine/spawn-owner-query";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { taskEffects } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { taskRuntimeCandidateIdsSql } from "@/server/engine/runtime-candidates";
import { effectAgentIdIntegerSql } from "@/server/task-state/runtime-capacity";
import { RETRY_GIVE_UP_MS } from "@/server/retry-policy";
import type { TaskEffectKind } from "@/lib/task-state/effects";

/** Spawn demand includes socket-free owners which can wait before placement. */
function managedSpawnDemandSql(): SQL<boolean> {
  return sql`(task_effects.effect_kind IN ('runtime_spawn', 'runtime_wake', 'agent_spawn_request')
    OR (task_effects.effect_kind = 'db_repair' AND split_part(task_effects.payload->>'repairKey', ':', 1)
      IN ('conversation_revive', 'conversation_wake')))`;
}

/**
 * Frozen starts and explicit spawn requests retain their host; conversations may fall back.
 * `project` maps the aggregate start inside the one candidate subquery, so a
 * caller reading the start twice plans the candidate join once.
 */
function connectedCandidateStartSql(now?: Date, project = (start: SQL): SQL => start): SQL {
  const agentId = effectAgentIdIntegerSql(sql`coalesce(task_effects.agent_id,
    split_part(task_effects.target, ':', 1))`);
  const agentRuntime = sql`(SELECT a.runtime_id FROM agents a
    WHERE a.id = ${agentId} AND a.task_id = task_effects.task_id)`;
  const ownerId = competingSpawnOwnerIdSql({
    taskId: sql`task_effects.task_id`,
    agentId,
    executionGeneration: sql`coalesce(task_effects.execution_generation,
      CASE WHEN split_part(task_effects.target, ':', 2) ~ '^[0-9]{1,9}$'
        THEN split_part(task_effects.target, ':', 2)::integer END)`,
  });

  const reservation = sql`(SELECT v.reserved_runtime_id FROM validations v JOIN agents a
    ON a.id = v.validator_agent_id AND a.execution_generation = v.validator_execution_generation
    WHERE v.status = 'running' AND a.id = ${agentId}
      AND v.reserved_runtime_id IS NOT NULL LIMIT 1)`;
  const candidates = taskRuntimeCandidateIdsSql({
    presence: "connected",
    includeConnectedStart: true,
    taskId: sql`task_effects.task_id`,
    forcedRuntimeId: sql`CASE
      WHEN task_effects.effect_kind IN ('runtime_spawn', 'runtime_wake') THEN task_effects.runtime_id
      WHEN task_effects.effect_kind = 'agent_spawn_request' THEN
        CASE WHEN selected_owner.id IS NOT NULL THEN adopted_owner.runtime_id ELSE ${reservation} END END`,
    explicitRuntimeId: sql`CASE WHEN task_effects.effect_kind IN ('runtime_spawn', 'runtime_wake', 'agent_spawn_request')
      THEN ${agentRuntime} END`,
    placementAllowed: sql`task_effects.effect_kind <> 'agent_spawn_request'
      OR selected_owner.id IS NULL OR adopted_owner.runtime_id IS NOT NULL`,
    now,
  });
  // OFFSET 0 keeps the planner from inlining `ownerId` into each `selected_owner` reference.
  return sql`(SELECT ${project(sql`max(candidate.connected_start)`)}
    FROM (SELECT CASE WHEN task_effects.effect_kind = 'agent_spawn_request' THEN ${ownerId} END AS id OFFSET 0) selected_owner
    LEFT JOIN task_effects adopted_owner ON adopted_owner.id = selected_owner.id
    CROSS JOIN LATERAL (${candidates} OFFSET 0) candidate)`;
}

export function runtimeSpawnWaitingSql(now?: Date): SQL<boolean> {
  return sql<boolean>`task_effects.capacity_waiting_since IS NOT NULL OR (${managedSpawnDemandSql()} AND ${connectedCandidateStartSql(now)} IS NULL)`;
}

export function isLegacyFirstStartProvisionWait(row: TaskEffectRow): boolean {
  return (
    row.effectKind === "runtime_spawn" &&
    row.payload !== null &&
    typeof row.payload === "object" &&
    "firstStart" in row.payload &&
    row.payload.firstStart === true &&
    row.retryLastError === LEGACY_PROVISION_WAIT &&
    row.dispatchedAt === null &&
    row.dispatchConnectionSeq === null &&
    row.dispatchInstanceId === null &&
    row.attemptState !== "dispatched"
  );
}

/** Drop a historical dependency clock before it can charge a real runtime failure. */
export async function clearLegacyFirstStartProvisionWait(db: AppDbOrTx, effect: TaskEffectRow) {
  if (!isLegacyFirstStartProvisionWait(effect)) return effect;
  if (!effect.leaseToken) return undefined;
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Reset only retry metadata under the exact active no-send lease; no task entity fields change.
  const [row] = await db
    .update(taskEffects)
    .set({
      retryAttempts: 0,
      retryFirstFailedAt: null,
      retryNotBefore: null,
      retryGaveUpAt: null,
      retryLastError: null,
    })
    .where(
      and(
        eq(taskEffects.id, effect.id),
        eq(taskEffects.state, "leased"),
        eq(taskEffects.leaseToken, effect.leaseToken),
        eq(taskEffects.retryLastError, LEGACY_PROVISION_WAIT),
        sql`${taskEffects.leaseExpiresAt} > clock_timestamp()`,
        sql`${taskEffects.dispatchedAt} IS NULL AND ${taskEffects.dispatchConnectionSeq} IS NULL
        AND ${taskEffects.dispatchInstanceId} IS NULL AND ${taskEffects.attemptState} IS DISTINCT FROM 'dispatched'`,
      ),
    )
    .returning();
  return row;
}

/** No failure, offline waiting and capacity waiting have no exhaustion clock. */
function effectiveRuntimeRetryStartSql(
  now?: Date,
  kinds?: readonly TaskEffectKind[],
): SQL<Date | null> {
  // Routed statements already fence by effect_kind; unrelated rows never need
  // the placement query to determine their retry start.
  const managedSpawn =
    !kinds ||
    kinds.some(
      (kind) =>
        kind === "runtime_spawn" ||
        kind === "runtime_wake" ||
        kind === "agent_spawn_request" ||
        kind === "db_repair",
    );
  return sql<Date | null>`CASE WHEN task_effects.effect_kind IN ('memory_repair_coordinator', 'terminal_memory_repair', 'repository_mergeability_probe') THEN NULL
    WHEN task_effects.capacity_waiting_since IS NOT NULL THEN NULL
    WHEN task_effects.retry_first_failed_at IS NULL THEN NULL
    WHEN task_effects.effect_kind = 'runtime_spawn'
      AND task_effects.payload->>'firstStart' = 'true'
      AND task_effects.retry_last_error = ${LEGACY_PROVISION_WAIT}
      AND task_effects.dispatched_at IS NULL AND task_effects.dispatch_connection_seq IS NULL
      AND task_effects.dispatch_instance_id IS NULL AND task_effects.attempt_state IS DISTINCT FROM 'dispatched'
      THEN NULL
    ${
      managedSpawn
        ? sql`WHEN ${managedSpawnDemandSql()} THEN ${connectedCandidateStartSql(
            now,
            (start) => sql`CASE WHEN ${start} IS NULL THEN NULL
        ELSE greatest(task_effects.retry_first_failed_at, ${start}, task_effects.capacity_waited_until) END`,
          )}`
        : sql``
    }
    ELSE task_effects.retry_first_failed_at END`.mapWith(taskEffects.retryFirstFailedAt);
}

export function effectRetryExhaustedSql(
  now?: Date,
  kinds?: readonly TaskEffectKind[],
): SQL<boolean> {
  const clock = now ? sql`${now}::timestamptz` : sql`now()`;
  return sql<boolean>`coalesce(${effectiveRuntimeRetryStartSql(now, kinds)} +
    (${RETRY_GIVE_UP_MS} * interval '1 millisecond') <= ${clock}, false)`;
}

export async function readRuntimeRetryPolicy(db: AppDbOrTx, effectId: string, now?: Date) {
  const [policy] = await db
    .select({
      waiting: runtimeSpawnWaitingSql(now),
      firstFailedAt: effectiveRuntimeRetryStartSql(now),
    })
    .from(taskEffects)
    .where(eq(taskEffects.id, effectId))
    .limit(1);
  return policy ?? { waiting: false, firstFailedAt: null };
}
