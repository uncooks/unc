/* oxlint-disable unc/no-owner-write-outside-task-boundary -- Caller holds the complete task-pause owner boundary for this DB-only helper. */
import { and, eq, inArray, isNull, or } from "drizzle-orm";
import { ulid } from "ulid";
import { agents, taskPauseForkCancellations } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { EmittedSystemInputs, insertPendingAgentInput } from "./pending-input-insert";
import { formatTaskPauseForkCancellationNotice } from "./messages";

/** Caller has admitted Resume and holds all selected tasks and coordinator owners. */
export async function enqueueTaskPauseForkCancellationNotices(
  tx: Tx,
  input: {
    selectedTaskIds: readonly string[];
    lockedAgents: readonly (typeof agents.$inferSelect)[];
    commandId: string;
    invalidState: (message: string) => Error;
  },
): Promise<void> {
  if (input.selectedTaskIds.length === 0) return;
  const cancellations = await tx
    .select()
    .from(taskPauseForkCancellations)
    .where(
      and(
        inArray(taskPauseForkCancellations.taskId, [...input.selectedTaskIds]),
        isNull(taskPauseForkCancellations.noticeEnqueuedAt),
      ),
    )
    .for("update");
  const groups = new Map<string, typeof cancellations>();
  for (const receipt of cancellations) {
    const group = groups.get(receipt.taskId) ?? [];
    group.push(receipt);
    groups.set(receipt.taskId, group);
  }
  // Validate the complete recipient set before writing any inputs or receipts.
  const recipients = new Map<string, number>();
  for (const taskId of groups.keys()) {
    const coordinator = input.lockedAgents.find(
      (agent) =>
        agent.taskId === taskId &&
        agent.wireName === "coordinator" &&
        agent.stopReason !== "retired",
    );
    if (!coordinator)
      throw input.invalidState(
        `Cannot resume task ${taskId}: its fork cancellation notice requires its own coordinator.`,
      );
    recipients.set(taskId, coordinator.id);
  }
  const emitted = new EmittedSystemInputs();
  for (const [taskId, receipts] of groups) {
    const coordinatorId = recipients.get(taskId);
    if (coordinatorId === undefined) throw new Error("Missing validated fork notice recipient.");
    const notificationId = `pause-forks:${input.commandId}:${taskId}`;
    const roots = new Map(receipts.map((receipt) => [receipt.rootAttemptId, receipt]));
    const notice = await insertPendingAgentInput(
      tx,
      {
        id: ulid(),
        taskId,
        targetAgentId: coordinatorId,
        payload: formatTaskPauseForkCancellationNotice(
          [...roots.values()].sort((a, b) => a.rootAttemptId.localeCompare(b.rootAttemptId)),
        ),
        kind: "fork_failure_notice",
        notificationId,
      },
      { emit: { kind: "task_notice" } },
      { ignoreConflict: true },
    );
    emitted.add(notice.event);
    await tx
      .update(taskPauseForkCancellations)
      .set({ notificationId, noticeEnqueuedAt: new Date() })
      .where(
        and(
          eq(taskPauseForkCancellations.taskId, taskId),
          isNull(taskPauseForkCancellations.noticeEnqueuedAt),
          or(
            ...receipts.map((receipt) =>
              and(
                eq(taskPauseForkCancellations.pauseEventId, receipt.pauseEventId),
                eq(taskPauseForkCancellations.rootAttemptId, receipt.rootAttemptId),
              ),
            ),
          ),
        ),
      );
  }
  emitted.collectIn(tx);
}
