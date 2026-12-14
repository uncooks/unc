import type { AppDb } from "@/server/db/client";
import { deferAfterCommit } from "@/server/task-state/effects/deferred-dispatch";
import { startRoutedTask } from "./routed-task-start";

/**
 * Request a routed task's automatic first start once the surrounding fence
 * commits. Inside an MCP generation fence the caller's own transaction is only
 * a savepoint: starting there would take the runtime lock under held task
 * owners. Without an active collector the start runs immediately.
 */
export async function requestRoutedTaskStart(db: AppDb, taskId: string): Promise<void> {
  if (
    deferAfterCommit(`routed task start ${taskId}`, async (root) => {
      await startRoutedTask(root, taskId);
    })
  )
    return;
  await startRoutedTask(db, taskId);
}

/** After a setup edit: start a parent-managed child whose durable start demand is armed. */
export async function requestArmedChildStart(
  db: AppDb,
  task: {
    id: string;
    parentTaskId: string | null;
    userManaged: boolean;
    autoStartRequestedAt: Date | null;
  },
): Promise<void> {
  if (task.parentTaskId === null || task.userManaged || task.autoStartRequestedAt === null) return;
  await requestRoutedTaskStart(db, task.id);
}
