import { eq, sql } from "drizzle-orm";
import { FOLLOWUP_REMOVAL_WAIT_CODE } from "@/server/engine/agent-data-removal-state";
import { integrationInbox, tasks } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import type { InboxDelivery } from "./registry";

export function waitsForRemoval(delivery: InboxDelivery): boolean {
  return delivery.routingTrace.at(-1)?.reason === FOLLOWUP_REMOVAL_WAIT_CODE;
}

/** Retention is independent of the committed route and the receipt's reported destination. */
export async function setInboxRetentionOwner(tx: Tx, inboxId: string, taskId: string | null) {
  await tx
    .update(integrationInbox)
    .set({ taskId: sql`(SELECT ${tasks.id} FROM ${tasks} WHERE ${tasks.id} = ${taskId})` })
    .where(eq(integrationInbox.id, inboxId));
}

/** The caller holds the task and the delivery fences before changing routing ownership. */
export async function setDeliveryTask(tx: Tx, deliveryId: string, taskId: string | null) {
  await tx.execute(sql`
    WITH delivery AS (
      UPDATE integration_inbox_deliveries SET task_id = ${taskId}
      WHERE id = ${deliveryId}
      RETURNING inbox_id, receipt_id, task_id
    ), inbox_owner AS (
      UPDATE integration_inbox i SET task_id = d.task_id
      FROM delivery d WHERE i.id = d.inbox_id
    )
    UPDATE integration_receipts r SET owner_task_id = d.task_id
    FROM delivery d WHERE r.id = d.receipt_id
  `);
}
