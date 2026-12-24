import { unresolvedRemoteSendSql } from "@/server/integrations/outbound/forge-lane";
import { pinnedWritePendingSql } from "@/server/engine/results/pinned-pr-key";
import { sql, type SQL } from "drizzle-orm";
import {
  integrationOutbox,
  providerEventReceipts,
  resultMemberMergeCommands,
  taskEffects,
} from "@/server/db/schema";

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
