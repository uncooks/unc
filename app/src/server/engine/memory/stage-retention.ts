import { eq } from "drizzle-orm";
import { projects, tasks, taskStates } from "@/server/db/schema";
import { armTaskDataRetention } from "@/server/scheduler/due-work-producers";
import type { Tx } from "@/server/task-state/tx";
import type { TaskEffectKind } from "@/lib/task-state/effects";

export function isMemoryRetentionPinEffect(kind: TaskEffectKind): boolean {
  return (
    kind === "memory_stage_publish_direct" ||
    kind === "memory_stage_discard" ||
    kind === "result_document_apply" ||
    kind === "memory_repair_coordinator" ||
    kind === "terminal_memory_repair" ||
    kind === "memory_conflict_materialize"
  );
}

/** Call under the owner's task lock when a memory pin can disappear. */
export async function armMemoryRetentionAfterPinRelease(tx: Tx, taskId: string): Promise<void> {
  const [row] = await tx
    .select({
      phase: taskStates.phase,
      outcome: taskStates.outcome,
      finishedAt: taskStates.finishedAt,
      archived: tasks.errorArchivedAt,
      days: projects.taskDataRetentionDays,
    })
    .from(tasks)
    .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, taskId));
  if (
    row?.phase !== "closed" ||
    !row.finishedAt ||
    row.days === null ||
    row.days <= 0 ||
    !(
      row.outcome === "success" ||
      row.outcome === "abandoned" ||
      (row.outcome === "error" && row.archived !== null)
    )
  )
    return;
  await armTaskDataRetention(tx, taskId, { taskAlreadyLocked: true });
}
