import { and, asc, eq, exists, inArray, isNull, not, notInArray, or } from "drizzle-orm";
import { activeTaskAttachmentSql } from "@/server/db/task-attachment-rows";
import { wireframes, taskAttachments } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";

/** Caller fences candidate projects and deleting tasks before locking the wireframe identities. */
export async function deleteUnretainedWireframes(
  tx: Tx,
  input: { wireframeIds: readonly string[]; deletingTaskIds: readonly string[] },
): Promise<void> {
  if (!input.wireframeIds.length) return;
  const candidates = await tx
    .select({ id: wireframes.id })
    .from(wireframes)
    .where(inArray(wireframes.id, input.wireframeIds))
    .orderBy(asc(wireframes.id))
    .for("update", { of: wireframes });
  if (!candidates.length) return;
  // This fresh snapshot is taken after the identity locks: a concurrent citation
  // that won the identity fence must count, including exact revision citations.
  await tx.delete(wireframes).where(
    and(
      inArray(
        wireframes.id,
        candidates.map(({ id }) => id),
      ),
      or(isNull(wireframes.sourceTaskId), inArray(wireframes.sourceTaskId, input.deletingTaskIds)),
      not(
        exists(
          tx
            .select({ id: taskAttachments.id })
            .from(taskAttachments)
            .where(
              and(
                eq(taskAttachments.wireframeId, wireframes.id),
                activeTaskAttachmentSql(taskAttachments),
                notInArray(taskAttachments.taskId, [...input.deletingTaskIds]),
              ),
            ),
        ),
      ),
    ),
  );
}

/** Task-only callers fence their own project. Group callers capture all projects as one batch. */
export async function deleteUnretainedWireframesForTask(
  tx: Tx,
  input: { projectId: string; taskId: string; deletingTaskIds?: string[] },
): Promise<void> {
  const candidates = await tx
    .select({ id: wireframes.id })
    .from(wireframes)
    .where(
      and(
        eq(wireframes.projectId, input.projectId),
        or(
          eq(wireframes.sourceTaskId, input.taskId),
          exists(
            tx
              .select({ id: taskAttachments.id })
              .from(taskAttachments)
              .where(
                and(
                  eq(taskAttachments.taskId, input.taskId),
                  eq(taskAttachments.wireframeId, wireframes.id),
                  activeTaskAttachmentSql(taskAttachments),
                ),
              ),
          ),
        ),
      ),
    );
  await deleteUnretainedWireframes(tx, {
    wireframeIds: candidates.map(({ id }) => id),
    deletingTaskIds: input.deletingTaskIds ?? [input.taskId],
  });
}
