/* oxlint-disable unc/no-owner-write-outside-task-boundary */
import type { AppDb } from "@/server/db/client";
import { publishCommittedTaskMutationWithoutPreImage } from "@/server/engine/user-signals";

/** Publish task views whose validator agents changed during a committed cancellation. */
export async function publishValidationCancellationOwnerTasks(
  db: AppDb,
  taskIds: readonly string[],
  excludedTaskIds: readonly string[] = [],
): Promise<void> {
  const ownerTaskIds = [...new Set(taskIds)].sort();
  const excluded = new Set(excludedTaskIds);
  for (const taskId of ownerTaskIds) {
    if (excluded.has(taskId)) continue;
    await publishCommittedTaskMutationWithoutPreImage(db, {
      taskId,
      signals: [{ tag: "taskChanged" }, { tag: "validationChanged" }, { tag: "todoChanged" }],
    });
  }
}
