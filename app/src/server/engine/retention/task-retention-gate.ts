import { unresolvedRemoteSendSql } from "@/server/integrations/outbound/forge-lane";
/* oxlint-disable unc/no-owner-write-outside-task-boundary */
import { pinnedWritePendingSql } from "@/server/engine/results/pinned-pr-key";
import { inArray, sql, type SQL } from "drizzle-orm";
import {
  integrationOutbox,
  providerEventReceipts,
  resultMemberMergeCommands,
  taskEffects,
  tasks,
} from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { wave1TaskRetentionUnpinnedSql } from "@/server/db/wave1-deletion";
import { taskRetentionNeighborsSql } from "@/server/db/task-retention-group";

const DAY_MS = 86_400_000;

export interface CapturedState {
  cycle: number;
  phase: string;
  outcome: string | null;
  finishedAt: Date | null;
  archiveAt: Date | null;
}
export type CapturedGroup = Map<string, CapturedState>;
export interface CleanupGateGroup {
  project: { id: string };
  taskIds: string[];
  snapshots: CapturedGroup;
}

export const timestampAt = (at?: Date): SQL =>
  at ? sql`${at}::timestamptz` : sql`clock_timestamp()`;

/** Provider receipts still pending, unresolved, due for repair or under a live repair claim. */
export const receiptBlocksSql = (at: SQL): SQL => sql`(
  ${providerEventReceipts.resolution} = 'pending'
  OR ${providerEventReceipts.resolvedAt} IS NULL
  OR ${providerEventReceipts.repairDueAt} IS NOT NULL
  OR (${providerEventReceipts.repairClaimToken} IS NOT NULL AND ${providerEventReceipts.repairClaimUntil} > ${at})
)`;
export const reconcileBlocksSql = (): SQL =>
  sql`(${taskEffects.effectKind} IN ('provider_merge_reconcile', 'pr_close') AND ${taskEffects.state} IN ('pending', 'leased', 'ambiguous'))`;
export const mergeBlocksSql = (): SQL =>
  sql`(${resultMemberMergeCommands.state} IN ('pending', 'reconciling'))`;
/** Why a mature, unpinned group is still waiting: the retry code retention reports. */
export type RetentionBlocker = "provider_receipt_work_pending" | "integration_outbox_work_pending";

/**
 * Outbox work that is still live: a send in flight, a live dispatch lease, or
 * an unconfirmed row whose reconcile is scheduled or claimed. An unconfirmed
 * scalar row without either (reconcile spent or unsupported, dismissed, or parked on
 * an external cause) has no owner that would settle it, so it expires with its
 * task instead of pinning the group forever.
 */
export const outboxBlocksSql = (): SQL => sql`(
  ${unresolvedRemoteSendSql} OR ${integrationOutbox.status} = 'sending'
  OR ${integrationOutbox.providerDispatchLeaseUntil} > clock_timestamp()
  OR (
    ${integrationOutbox.status} = 'unconfirmed'
    AND ${integrationOutbox.resolution} IS DISTINCT FROM 'dismissed'
    AND (${integrationOutbox.reconcileDueAt} IS NOT NULL OR ${integrationOutbox.reconcileClaimToken} IS NOT NULL)
  )
)`;

const idList = (taskIds: string[]) =>
  sql.join(
    taskIds.map((id) => sql`${id}`),
    sql`, `,
  );

/** A reporting timeout is not a terminal push receipt, including SSH. */
const unresolvedDispatchSql = sql`(send_attempts>0 and failure_cause='runtime_no_report'
 and not exists(select from git_push_requests proof
 where git_push_requests.credential_fence ? 'checkout'
 and proof.id=git_push_requests.credential_fence->>'recoveredByPushId'
 and proof.task_id=git_push_requests.task_id and proof.project_id=git_push_requests.project_id
 and proof.origin in ('manual','ssh') and proof.state='succeeded' and proof.head_sha is not null))`;

/** Link changes keep active pushes waiting; the flag can survive a terminal receipt. */
export const pendingRepositoryPushSql = sql`(state not in ('succeeded','failed') or ${unresolvedDispatchSql})`;

export function pendingTaskRequestSql(taskIds: string[]) {
  return sql`(exists(select from git_push_requests where task_id in (${idList(taskIds)}) and ${unresolvedDispatchSql}) or exists(select from forge_self_operations op where op.task_id in (${idList(taskIds)}) and ${pinnedWritePendingSql()})
    or exists(select from pending_agent_inputs p where p.task_id in (${idList(taskIds)})
      and (p.dispatch_guard->>'kind'='forge_assignment' or p.dispatch_guard->>'staged'='true'))
    or exists(select from task_input_mailbox m where m.task_id in (${idList(taskIds)})
      and m.drained_at is null and m.presentation->'obligation' is not null))`;
}

/**
 * Cleanup-gate statement 1: the full inspection's lock set (project, parent-first
 * members, Results, attempts, their items, reviews, states) without waiting.
 * False when any row is held: a writer, an incoming reference's FK KEY SHARE
 * included, is in flight.
 */
export async function acquireCleanupGateFences(tx: Tx, group: CleanupGateGroup): Promise<boolean> {
  const ids = idList(group.taskIds);
  const n = group.taskIds.length;
  // oxlint-disable-next-line unc/no-task-row-for-update -- Retention fences task-referencing inserts; SKIP LOCKED never waits.
  const result = await tx.execute<{ fenced: boolean }>(sql`
    WITH policy AS (
      SELECT id FROM projects WHERE id = ${group.project.id} FOR KEY SHARE SKIP LOCKED
    ),
    locked AS (
      SELECT id FROM tasks
      WHERE project_id = ${group.project.id} AND id IN (${ids})
      ORDER BY CASE WHEN kind = 'collab' AND parent_task_id IS NULL AND goal_task_id IS NULL THEN 0 WHEN kind = 'goal' THEN 1 ELSE 2 END, id
      FOR UPDATE SKIP LOCKED
    ),
    results AS (
      SELECT id FROM task_results WHERE task_id IN (${ids}) ORDER BY id FOR UPDATE SKIP LOCKED
    ),
    attempts AS (
      SELECT id FROM result_attempts WHERE task_id IN (${ids}) ORDER BY id FOR UPDATE SKIP LOCKED
    ),
    items AS (
      SELECT id FROM result_items
      WHERE attempt_id IN (SELECT id FROM result_attempts WHERE task_id IN (${ids}))
      ORDER BY id FOR UPDATE SKIP LOCKED
    ),
    reviews AS (
      SELECT id FROM result_reviews WHERE task_id IN (${ids}) ORDER BY id FOR UPDATE SKIP LOCKED
    ),
    states AS (
      SELECT task_id FROM task_states WHERE task_id IN (${ids}) ORDER BY task_id FOR UPDATE SKIP LOCKED
    )
    SELECT (SELECT count(*) FROM policy) = 1
      AND (SELECT count(*) FROM locked) = ${n}
      AND (SELECT count(*) FROM states) = ${n}
      AND (SELECT count(*) FROM results) = (SELECT count(*) FROM task_results WHERE task_id IN (${ids}))
      AND (SELECT count(*) FROM attempts) = (SELECT count(*) FROM result_attempts WHERE task_id IN (${ids}))
      AND (SELECT count(*) FROM items) = (
        SELECT count(*) FROM result_items
        WHERE attempt_id IN (SELECT id FROM result_attempts WHERE task_id IN (${ids}))
      )
      AND (SELECT count(*) FROM reviews) = (SELECT count(*) FROM result_reviews WHERE task_id IN (${ids}))
      AS fenced
  `);
  return result.rows[0]?.fenced === true;
}

/**
 * Cleanup-gate statement 2, on a snapshot taken after statement 1's locks: renew
 * the owner lease only while the token and every claim still belong to the
 * owner, policy keeps the captured group mature, lifecycle anchors are
 * unchanged, no neighbor lies outside the group, and no pin or provider work is
 * present.
 */
export async function renewThroughCleanupGate(
  tx: Tx,
  input: { ownerId: string; token: string; leaseMs: number; now?: Date },
  group: CleanupGateGroup,
): Promise<boolean> {
  const at = timestampAt(input.now);
  const { taskIds } = group;
  const ids = idList(taskIds);
  let latestAnchor = 0;
  const anchors = [...group.snapshots].map(([taskId, state]) => {
    const finishedAt = state.finishedAt?.getTime() ?? 0;
    latestAnchor = Math.max(latestAnchor, finishedAt, state.archiveAt?.getTime() ?? finishedAt);
    return {
      task_id: taskId,
      cycle: state.cycle,
      phase: state.phase,
      outcome: state.outcome,
      finished_at: state.finishedAt?.toISOString() ?? null,
      archive_at: state.archiveAt?.toISOString() ?? null,
    };
  });
  // Captured timestamps are millisecond Dates; stored ones keep microseconds.
  const drifted = (stored: SQL, captured: SQL) =>
    sql`((${stored} IS NULL) <> (${captured} IS NULL) OR abs(extract(epoch FROM ${stored} - ${captured})) >= 0.001)`;
  const result = await tx.execute<{ id: string }>(sql`
    WITH anchors AS (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(anchors)}::jsonb)
        AS a(task_id text, cycle integer, phase text, outcome text, finished_at timestamptz, archive_at timestamptz)
    ),
    pins AS (
      SELECT bool_and(${wave1TaskRetentionUnpinnedSql(tasks.id)}) AS unpinned
      FROM ${tasks}
      WHERE ${inArray(tasks.id, taskIds)}
    )
    UPDATE tasks
    SET task_data_retention_claim_until = greatest(
      task_data_retention_claim_until, ${at} + make_interval(secs => ${input.leaseMs / 1000})
    )
    WHERE tasks.id = ${input.ownerId}
      AND tasks.task_data_retention_claim_token = ${input.token}
      AND tasks.task_data_retention_claim_until > ${at}
      AND (
        SELECT count(*) FROM task_retention_claims c
        WHERE c.task_id IN (${ids}) AND c.token = ${input.token}
          AND coalesce(c.lease_owner_task_id, c.task_id) = ${input.ownerId}
      ) = ${taskIds.length}
      AND EXISTS (
        SELECT 1 FROM projects p
        WHERE p.id = ${group.project.id} AND p.task_data_retention_days > 0
          AND ${new Date(latestAnchor)}::timestamptz
            + make_interval(secs => p.task_data_retention_days * ${DAY_MS / 1000}) <= ${at}
      )
      AND NOT EXISTS (
        SELECT 1 FROM anchors a
        LEFT JOIN task_states s ON s.task_id = a.task_id
        LEFT JOIN tasks m ON m.id = a.task_id
        WHERE s.task_id IS NULL OR m.id IS NULL
          OR s.cycle <> a.cycle OR s.phase <> a.phase
          OR s.outcome IS DISTINCT FROM a.outcome
          OR ${drifted(sql`s.finished_at`, sql`a.finished_at`)}
          OR ${drifted(sql`m.error_archived_at`, sql`a.archive_at`)}
      )
      AND NOT EXISTS (
        SELECT 1 FROM (${taskRetentionNeighborsSql(group.project.id, taskIds)}) n
        WHERE n.id IS NOT NULL AND n.id NOT IN (${ids})
      )
      AND (SELECT unpinned FROM pins)
      AND NOT ${pendingTaskRequestSql(taskIds)}
      AND NOT EXISTS (
        SELECT 1 FROM ${providerEventReceipts}
        WHERE ${inArray(providerEventReceipts.taskId, taskIds)} AND ${receiptBlocksSql(at)}
      )
      AND NOT EXISTS (
        SELECT 1 FROM ${taskEffects}
        WHERE ${inArray(taskEffects.taskId, taskIds)} AND ${reconcileBlocksSql()}
      )
      AND NOT EXISTS (
        SELECT 1 FROM ${resultMemberMergeCommands}
        WHERE ${inArray(resultMemberMergeCommands.taskId, taskIds)} AND ${mergeBlocksSql()}
      )
      AND NOT EXISTS (
        SELECT 1 FROM ${integrationOutbox}
        WHERE ${inArray(integrationOutbox.taskId, taskIds)} AND ${outboxBlocksSql()}
      )
    RETURNING tasks.id
  `);
  return result.rows.length > 0;
}
