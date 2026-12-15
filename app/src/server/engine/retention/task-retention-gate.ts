/* oxlint-disable unc/no-owner-write-outside-task-boundary */
import { sql, type SQL } from "drizzle-orm";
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
 * row without either (reconcile spent or unsupported, dismissed, or parked on
 * an external cause) has no owner that would settle it, so it expires with its
 * task instead of pinning the group forever.
 */
export const outboxBlocksSql = (): SQL => sql`(
  ${integrationOutbox.status} = 'sending'
  OR ${integrationOutbox.providerDispatchLeaseUntil} > clock_timestamp()
  OR (
    ${integrationOutbox.status} = 'unconfirmed'
    AND ${integrationOutbox.resolution} IS DISTINCT FROM 'dismissed'
    AND (${integrationOutbox.reconcileDueAt} IS NOT NULL OR ${integrationOutbox.reconcileClaimToken} IS NOT NULL)
  )
)`;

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
  input: { ownerId: string; memberId: string; token: string; leaseMs: number; now?: Date },
): Promise<boolean> {
  const { ownerId, memberId, token } = input;
  const at = timestampAt(input.now);
  // The correlated row-locking subquery can run only after the materialized
  // lease supplies its owner, so these two probes share a round trip, not a
  // lock tier. Any lost member claim still fails closed.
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
      RETURNING t.id
    )
    SELECT renewed.id, tasks.task_data_retention_claim_until > fence.checked_at AS live
    FROM tasks CROSS JOIN fence LEFT JOIN renewed ON renewed.id = tasks.id
    WHERE tasks.id = ${ownerId}
  `);
  if (!gate.rows[0]?.live) throw new RetentionLeaseExpiredError("task-data-retention");
  return gate.rows[0].id !== null;
}
