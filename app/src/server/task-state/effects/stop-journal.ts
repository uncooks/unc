import { and, desc, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { agents, events, taskEffects } from "@/server/db/schema";
import { CUTOVER_EVENT_ID_PREFIX } from "@/server/engine/event-id";
import { effectAgentIdIntegerSql } from "@/server/task-state/effect-agent-id-sql";
import type { Tx } from "@/server/task-state/tx";
import type { TaskEffectRow } from "./claim";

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

function reconciled(address: Address) {
  return sql`${journalAddress(address)} AND ${events.eventType} = 'AgentLifecycleReconciled'`;
}
const listing = () => sql`${events.payload}->>'processAbsent' IS DISTINCT FROM 'true'`;

const effectAddress = () => ({
  taskId: taskEffects.taskId,
  agentId: effectAgentIdIntegerSql(taskEffects.agentId),
  runtimeId: taskEffects.runtimeId,
  spawnIncarnationId: taskEffects.spawnIncarnationId,
});

export async function readStopListing(
  db: AppDb | Tx,
  effect: Pick<TaskEffectRow, "taskId" | "agentId" | "runtimeId" | "spawnIncarnationId">,
) {
  const [row] = await db
    .select({ id: events.id, payload: events.payload })
    .from(events)
    .where(
      and(
        reconciled({
          taskId: sql`${effect.taskId}`,
          agentId: sql`${Number(effect.agentId)}`,
          runtimeId: sql`${effect.runtimeId}`,
          spawnIncarnationId: sql`${effect.spawnIncarnationId}`,
        }),
        listing(),
      ),
    )
    .orderBy(desc(events.id))
    .limit(1);
  return row ?? null;
}

type Progress = Extract<
  NonNullable<TaskEffectRow["result"]>,
  { invalidation: object }
>["invalidation"];

export function hasInvalidationStopProof(progress: Progress | undefined, listingId: string | null) {
  return (
    progress?.stopAccepted === true &&
    progress.stopListingId === listingId &&
    (progress.dispatchedWitnessId ?? null) === (progress.witness?.eventId ?? null)
  );
}

const cleanup = () => sql`${taskEffects.payload}->'executionInvalidationCleanup'`;
const progress = () => sql`${taskEffects.result}->'invalidation'`;
const supersedingGeneration = () => sql`${cleanup()}->>'supersedingExecutionGeneration'`;
const witnessId = () => sql`${progress()} #>> '{witness,eventId}'`;

export function isUnexcludedStopSql() {
  return sql`(${taskEffects.payload} ?| ARRAY[
    'taskPause','validatorRecycleToken','goalAcceptanceFreezeToken','manualReplacement','conversationRolloverId'
  ]) IS NOT TRUE`;
}

function latestListingLateral() {
  return sql`LATERAL (
    SELECT ${events.id} AS id FROM ${events}
    WHERE ${reconciled(effectAddress())} AND ${listing()}
    ORDER BY ${events.id} DESC LIMIT 1
  ) newest_listing`;
}

/** Same bounded history and payload selection as latestInvalidationStopEffect. */
function newestInvalidationOwnerSql(requireCurrentAddress: boolean) {
  return sql`EXISTS (
    SELECT 1 FROM LATERAL (
      SELECT * FROM ${agents} WHERE ${agents.id} = ${effectAddress().agentId} LIMIT 1
    ) stop_owner
    WHERE stop_owner.task_id = ${taskEffects.taskId}
      AND stop_owner.runtime_id = ${taskEffects.runtimeId}
      AND stop_owner.turn_incarnation_id = ${taskEffects.spawnIncarnationId}
      AND stop_owner.execution_generation::text = (${supersedingGeneration()})
      AND stop_owner.error_type = 'execution_repo_invalidated'
      ${
        requireCurrentAddress
          ? sql`AND stop_owner.worktree_path =
        coalesce(${progress()} #>> '{witness,worktreePath}', ${cleanup()}->>'worktreePath')`
          : sql.empty()
      }
      AND ${taskEffects.id} = (
        SELECT recent.id FROM (
          SELECT prior.id, prior.payload, prior.created_at FROM task_effects prior
          WHERE prior.task_id = ${taskEffects.taskId}
            AND prior.effect_kind = 'runtime_stop' AND prior.agent_id = ${taskEffects.agentId}
          ORDER BY prior.created_at DESC, prior.id DESC LIMIT 32
        ) recent
        WHERE recent.payload #>> '{executionInvalidationCleanup,supersedingExecutionGeneration}'
          = stop_owner.execution_generation::text
          AND jsonb_typeof(recent.payload #> '{executionInvalidationCleanup,supersedingExecutionGeneration}') = 'number'
          AND jsonb_typeof(recent.payload #> '{executionInvalidationCleanup,worktreePath}') = 'string'
          AND jsonb_typeof(recent.payload #> '{executionInvalidationCleanup,repoUrl}') IN ('null','string')
          AND jsonb_typeof(recent.payload #> '{executionInvalidationCleanup,purgeSession}') = 'boolean'
          AND (recent.payload #> '{executionInvalidationCleanup,reconciliationWitnessId}' IS NULL
            OR jsonb_typeof(recent.payload #> '{executionInvalidationCleanup,reconciliationWitnessId}') = 'string')
        ORDER BY recent.created_at DESC, recent.id DESC LIMIT 1
      )
  )`;
}

function exactExitSql(exitId?: string) {
  return sql`EXISTS (
    SELECT 1 FROM ${events}
    WHERE ${journalAddress(effectAddress())}
      AND ${events.eventType} = 'AgentLifecycleExited' AND ${events.source} = 'runtime'
      AND (${events.payload}->>'executionGeneration' = ${taskEffects.executionGeneration}::text
        OR (${cleanup()} IS NOT NULL AND ${events.payload}->>'executionGeneration' = (${supersedingGeneration()})))
      ${exitId === undefined ? sql.empty() : sql`AND ${events.id} = ${exitId}`}
      AND (newest_listing.id IS NULL OR (
        ${events.id} > newest_listing.id
        AND (${events.payload}->>'streamObsoleteReason' IS NULL
          OR ${events.payload}->>'streamObsoleteReason' NOT IN ('sequence_superseded', 'stale_or_duplicate')
          OR EXISTS (
            SELECT 1 FROM ${events} newer_reconciliation
            WHERE newer_reconciliation.lifecycle_agent_id = ${effectAddress().agentId}
              AND newer_reconciliation.task_id = ${taskEffects.taskId}
              AND newer_reconciliation.payload->>'runtimeId' = ${taskEffects.runtimeId}
              AND newer_reconciliation.payload->>'spawnIncarnationId' = ${taskEffects.spawnIncarnationId}
              AND newer_reconciliation.event_type = 'AgentLifecycleReconciled'
              AND newer_reconciliation.id > newest_listing.id
              AND newer_reconciliation.id < ${CUTOVER_EVENT_ID_PREFIX}
          ))
      ))
  )`;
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

function resumeSql() {
  // The legacy timestamp is enough to justify a new exact stop, not proof of
  // a completed one: the previous wire id could have replayed an older ACK.
  const eventMs = sql`(SELECT sum((strpos('0123456789ABCDEFGHJKMNPQRSTVWXYZ',
    substr(newest_listing.id, i + 1, 1)) - 1)::bigint << (5 * (9 - i)))
    FROM generate_series(0, 9) i)`;
  return sql`(${progress()}->>'stopAccepted' = 'true'
    OR (newest_listing.id IS NOT NULL AND (
      CASE WHEN ${progress()} ? 'dispatchedListingId'
        THEN (${progress()}->>'dispatchedListingId') IS DISTINCT FROM newest_listing.id
        ELSE ${eventMs} >= extract(epoch from ${taskEffects.dispatchedAt}) * 1000 END
    )))`;
}

/** The candidate scan and the locked settlement use the same journal predicates. */
export function stoppedRuntimeEvidenceSql(
  kind: "exit" | "resume" | "either",
  exitId?: string,
): SQL {
  return sql`(${isUnexcludedStopSql()} AND CASE
    WHEN ${cleanup()} IS NULL THEN ${
      kind === "resume"
        ? sql`false`
        : sql`
      ${eligiblePlainStopSql()} AND EXISTS (
        SELECT 1 FROM (VALUES (NULL::text)) newest_listing(id) WHERE ${exactExitSql(exitId)}
      )`
    }
    ELSE EXISTS (
      SELECT 1 FROM (VALUES (1)) anchor
      LEFT JOIN ${latestListingLateral()} ON true
      WHERE (
        ${
          kind === "resume"
            ? sql`false`
            : sql`(${newestInvalidationOwnerSql(false)}
          AND (${progress()}->>'dispatchedWitnessId') IS NOT DISTINCT FROM (${witnessId()})
          AND ${exactExitSql(exitId)})`
        }
        ${kind === "exit" ? sql.empty() : sql`OR (${newestInvalidationOwnerSql(true)} AND ${resumeSql()})`}
      )
    ) END)`;
}

/** Caller holds the task and this effect row; snapshots cannot change the journal here. */
export async function invalidationStopShouldResume(db: AppDb | Tx, id: string) {
  const [row] = await db
    .select({ id: taskEffects.id })
    .from(taskEffects)
    .where(and(sql`${taskEffects.id} = ${id}`, stoppedRuntimeEvidenceSql("resume")));
  return row !== undefined;
}
