import { and, eq, sql } from "drizzle-orm";
import { taskHandoffs, type pendingAgentInputs } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import type { PendingInputTerminalRemovalReason } from "./pending-input-outbox";

export const HANDOFF_RETURN_NOTIFICATION_PREFIX = "handoff-return:";
export function pendingHandoffId(
  row: Pick<typeof pendingAgentInputs.$inferSelect, "notificationId" | "refId">,
) {
  return row.refId && row.notificationId === `${HANDOFF_RETURN_NOTIFICATION_PREFIX}${row.refId}`
    ? row.refId
    : null;
}

/** No authority locks or content here: canonical removal atomically keeps the obligation repairable. */
export async function settleRemovedHandoffInput(
  tx: Tx,
  removed: typeof pendingAgentInputs.$inferSelect,
  reason: PendingInputTerminalRemovalReason,
  now: Date,
) {
  const id = pendingHandoffId(removed);
  if (!id) return;
  await tx
    .update(taskHandoffs)
    .set({
      returnState: reason === "consumed" ? "consumed" : "removed_before_consumption",
      deliveryAttemptId: removed.deliveryAttemptId,
      ...(reason === "consumed"
        ? { consumedAt: now, coordinatorNextAttemptAt: null }
        : { removedAt: now, removalReason: reason, coordinatorNextAttemptAt: now }),
      coordinatorClaimToken: null,
      coordinatorClaimUntil: null,
    })
    .where(
      and(
        eq(taskHandoffs.id, id),
        eq(taskHandoffs.sourceTaskIdentity, removed.taskId),
        eq(taskHandoffs.pendingInputId, removed.id),
        eq(taskHandoffs.returnState, "enqueued"),
      ),
    );
}

export function unsettledHandoffReturn() {
  return sql`${taskHandoffs.returnState} IN ('admitted', 'enqueued', 'removed_before_consumption')`;
}
/** Revocation rearms the channel leg even when the coordinator obligation is settled. */
export function handoffRevocationDemand(now = new Date()) {
  return {
    noticeDueAt: now,
    coordinatorNextAttemptAt: sql<Date | null>`case when ${unsettledHandoffReturn()} then ${now}::timestamptz else null end`,
  };
}
