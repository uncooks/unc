import { agents, tasks } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { requestDispatch } from "@/server/scheduler/wakeups";
import { inArray } from "drizzle-orm";

/** Read task and agent hosts before an owner mutation moves a process. */
export async function taskDispatchRuntimeIds(
  tx: AppDbOrTx,
  taskIds: string | readonly string[],
): Promise<(string | null)[]> {
  const ids = typeof taskIds === "string" ? [taskIds] : [...new Set(taskIds)];
  if (ids.length === 0) return [];
  const rows = await tx
    .select({ runtimeId: tasks.runtimeId })
    .from(tasks)
    .where(inArray(tasks.id, ids))
    .unionAll(
      tx.select({ runtimeId: agents.runtimeId }).from(agents).where(inArray(agents.taskId, ids)),
    );
  return rows.map((row) => row.runtimeId);
}

/** Wake task and retained process hosts in the producer transaction. */
export async function requestTaskDispatch(
  tx: AppDbOrTx,
  taskIds: string | readonly string[],
  options: { dueAt?: Date; now?: Date; runtimeIds?: readonly (string | null)[] } = {},
): Promise<void> {
  await requestDispatch(
    tx,
    [...(await taskDispatchRuntimeIds(tx, taskIds)), ...(options.runtimeIds ?? [])],
    options,
  );
}
