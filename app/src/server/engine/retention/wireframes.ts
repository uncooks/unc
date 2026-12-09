import { and, asc, eq, exists, notInArray, or } from "drizzle-orm";
import { wireframes, taskWireframeAttachments } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";

/** Caller holds the task row before these identity locks, matching association writers. */
export async function deleteUnretainedWireframesForTask(
  tx: Tx,
  input: { projectId: string; taskId: string; deletingTaskIds?: string[] },
): Promise<void> {
  const deletingTaskIds = input.deletingTaskIds ?? [input.taskId];
  const candidates = await tx
    .select({
      id: wireframes.id,
      sourceTaskId: wireframes.sourceTaskId,
    })
    .from(wireframes)
    .where(
      and(
        eq(wireframes.projectId, input.projectId),
        or(
          eq(wireframes.sourceTaskId, input.taskId),
          exists(
            tx
              .select({ taskId: taskWireframeAttachments.taskId })
              .from(taskWireframeAttachments)
              .where(
                and(
                  eq(taskWireframeAttachments.taskId, input.taskId),
                  eq(taskWireframeAttachments.wireframeId, wireframes.id),
                ),
              ),
          ),
        ),
      ),
    )
    .orderBy(asc(wireframes.id))
    .for("update", { of: wireframes });

  for (const candidate of candidates) {
    if (candidate.sourceTaskId !== null && !deletingTaskIds.includes(candidate.sourceTaskId))
      continue;
    const [otherAssociation] = await tx
      .select({ taskId: taskWireframeAttachments.taskId })
      .from(taskWireframeAttachments)
      .where(
        and(
          eq(taskWireframeAttachments.wireframeId, candidate.id),
          notInArray(taskWireframeAttachments.taskId, deletingTaskIds),
        ),
      )
      .limit(1);
    if (otherAssociation) continue;
    await tx
      .delete(wireframes)
      .where(and(eq(wireframes.projectId, input.projectId), eq(wireframes.id, candidate.id)));
  }
}
