import { and, eq, sql, isNotNull } from "drizzle-orm";
import { pendingAgentInputs } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";

export class TaskTerminalLeaseBusyError extends Error {
  constructor(readonly taskId: string) {
    super(`task ${taskId} has an active pending-input delivery lease`);
    this.name = "TaskTerminalLeaseBusyError";
  }
}

/** A claimed pending-input send holds the task's terminal edge for this long. */
export const PENDING_INPUT_SEND_LEASE_MS = 10_000;

function activePendingInputSendLease(tx: Tx, taskId: string) {
  return tx
    .select({ id: pendingAgentInputs.id })
    .from(pendingAgentInputs)
    .where(
      and(
        eq(pendingAgentInputs.taskId, taskId),
        isNotNull(pendingAgentInputs.integrationDeliveryId),
        sql`${pendingAgentInputs.dispatchClaimedAt} > now() - (${PENDING_INPUT_SEND_LEASE_MS} * interval '1 millisecond')`,
      ),
    )
    .limit(1);
}

/** The same lease probe as a scalar for a caller's combined read. */
export function activePendingInputSendLeaseExistsSql(tx: Tx, taskId: string) {
  return sql<boolean>`exists (${activePendingInputSendLease(tx, taskId)})`;
}

/**
 * `busy` carries a probe the caller already ran through
 * `activePendingInputSendLeaseExistsSql` in this transaction; without it the
 * probe runs here.
 */
export async function assertNoActivePendingInputSendLease(
  tx: Tx,
  taskId: string,
  busy?: boolean,
): Promise<void> {
  const held = busy ?? (await activePendingInputSendLease(tx, taskId)).length > 0;
  if (held) throw new TaskTerminalLeaseBusyError(taskId);
}
