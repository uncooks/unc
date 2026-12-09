import { sql } from "drizzle-orm";
import type { Tx } from "@/server/task-state/tx";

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
