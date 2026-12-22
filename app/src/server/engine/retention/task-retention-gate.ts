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
import { RetentionLeaseExpiredError } from "@/server/scheduler/retention-lease";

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
 * Revalidate one operation at READ COMMITTED. The lock order is initiating
 * lease, current member claim, witness. The witness represents all other
 * members and dependencies; their writes dirty it transactionally.
 *
 * A caller must abort the batch on false or lock contention. These locks are
 * released before the cleanup operation, and no new proof is enrolled here.
 */
export async function renewThroughCleanupGate(
  tx: Tx,
  input: {
    ownerId: string;
    memberId: string;
    taskIds: string[];
    token: string;
    leaseMs: number;
    now?: Date;
  },
): Promise<boolean> {
  const { ownerId, memberId, token } = input;
  const at = timestampAt(input.now);
  // The materialized CTE locks the initiating lease before the lateral probe locks the member claim.
  const ownership = await tx.execute<{ live: boolean; member_id: string | null }>(sql`
    WITH owner_lease AS MATERIALIZED (
      SELECT id, coalesce(task_data_retention_claim_until > ${at}, false) AS live
      FROM ${tasks} WHERE id = ${ownerId} AND task_data_retention_claim_token = ${token}
      FOR NO KEY UPDATE
    )
    SELECT lease.live, member.task_id AS member_id
    FROM owner_lease lease
    LEFT JOIN LATERAL (
      SELECT c.task_id FROM task_retention_claims c
      WHERE lease.live AND c.task_id = ${memberId}
        AND c.token = ${token}
        AND coalesce(c.lease_owner_task_id, c.task_id) = lease.id
      FOR SHARE NOWAIT
    ) member ON true
  `);
  const authority = ownership.rows[0];
  if (!authority) return false;
  if (!authority.live) throw new RetentionLeaseExpiredError("task-data-retention");
  if (authority.member_id === null) return false;

  const witness = await tx.execute<{ owner_id: string }>(sql`
    SELECT owner_id FROM task_retention_cleanup_witnesses
    WHERE owner_id = ${ownerId} AND token = ${token}
    FOR SHARE NOWAIT
  `);
  if (!witness.rows.length) return false;

  // A fresh snapshot under the three locks, including a fresh lease clock.
  // UPDATE only the initiating scheduler lease, not the proof's expiry.
  const gate = await tx.execute<{ id: string | null; live: boolean }>(sql`
    WITH fence AS MATERIALIZED (
      SELECT ${at} AS checked_at
    ), renewed AS (
      UPDATE tasks t SET task_data_retention_claim_until = greatest(
        t.task_data_retention_claim_until, fence.checked_at + make_interval(secs => ${input.leaseMs / 1000})
      )
      FROM fence, task_retention_cleanup_witnesses w
      WHERE t.id = ${ownerId}
        AND t.task_data_retention_claim_until > fence.checked_at
        AND w.owner_id = ${ownerId} AND w.token = ${token}
        AND NOT w.dirty AND w.expires_at > fence.checked_at
        AND NOT ${pendingTaskRequestSql(input.taskIds)}
        AND NOT EXISTS (
          SELECT 1 FROM ${integrationOutbox}
          WHERE ${inArray(integrationOutbox.taskId, input.taskIds)} AND ${unresolvedRemoteSendSql}
        )
      RETURNING t.id
    )
    SELECT renewed.id, tasks.task_data_retention_claim_until > fence.checked_at AS live
    FROM tasks CROSS JOIN fence LEFT JOIN renewed ON renewed.id = tasks.id
    WHERE tasks.id = ${ownerId}
  `);
  if (!gate.rows[0]?.live) throw new RetentionLeaseExpiredError("task-data-retention");
  return gate.rows[0].id !== null;
}
