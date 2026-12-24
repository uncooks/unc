import { activeDocumentTaskAttachmentSql } from "@/server/db/task-attachment-rows";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { parentFirstTaskOrder } from "@/server/task-state/task-batch-locks";
import { goalOwnedDescendantsSql } from "@/server/engine/goal-ownership";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  documentChangelog,
  documentProposals,
  goalDocumentHeads,
  documents,
  taskAttachments,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { productionTaskEntityMutationBoundary } from "@/server/engine/user-signals";
import type { TaskEntityDependencySource } from "@/server/task-state/entity-dependencies";

export interface DocumentTaskPublication {
  documentIds?: Iterable<string>;
  taskIds?: Iterable<string>;
  sources: Iterable<TaskEntityDependencySource>;
}

/**
 * Allocate task versions for a committed document-owner write.
 *
 * A document can appear on more task pages than its placement alone implies.
 * Active attachments, proposals, and changelog attribution all keep a task in
 * the publication set. The selects run together with the sorted task locks so
 * one publication observes one committed relationship set.
 */
export async function publishDocumentTaskChanges(
  db: AppDb,
  input: DocumentTaskPublication,
): Promise<void> {
  const documentIds = [...new Set(input.documentIds ?? [])].sort();
  const explicitTaskIds = [...new Set(input.taskIds ?? [])];
  const sources = [...new Set(input.sources)];
  if ((documentIds.length === 0 && explicitTaskIds.length === 0) || sources.length === 0) return;

  const boundary = productionTaskEntityMutationBoundary(db);
  let affectedTaskIds: string[] = [];
  const commit = await db.transaction(async (tx) => {
    const candidateTaskIds = new Set(explicitTaskIds);
    if (documentIds.length > 0) {
      const placementRows = await tx
        .select({ taskId: documents.taskId })
        .from(documents)
        .where(and(inArray(documents.id, documentIds), isNotNull(documents.taskId)));
      const attachmentRows = await tx
        .select({ taskId: taskAttachments.taskId })
        .from(taskAttachments)
        .where(
          and(
            inArray(taskAttachments.documentId, documentIds),
            activeDocumentTaskAttachmentSql(taskAttachments),
          ),
        );
      const proposalRows = await tx
        .select({ taskId: documentProposals.taskId })
        .from(documentProposals)
        .where(
          and(
            inArray(documentProposals.documentId, documentIds),
            isNotNull(documentProposals.taskId),
          ),
        );
      const changelogRows = await tx
        .select({ taskId: documentChangelog.taskId })
        .from(documentChangelog)
        .where(
          and(
            inArray(documentChangelog.documentIdSnapshot, documentIds),
            isNotNull(documentChangelog.taskId),
          ),
        );
      const headRows = await tx
        .select({ taskId: goalDocumentHeads.goalTaskId })
        .from(goalDocumentHeads)
        .where(inArray(goalDocumentHeads.documentId, documentIds));
      for (const row of headRows) candidateTaskIds.add(row.taskId);
      for (const row of [...placementRows, ...attachmentRows, ...proposalRows, ...changelogRows]) {
        if (row.taskId !== null) candidateTaskIds.add(row.taskId);
      }
    }

    const goals =
      candidateTaskIds.size === 0
        ? []
        : await tx
            .select({ id: tasks.id, projectId: tasks.projectId })
            .from(tasks)
            .where(and(inArray(tasks.id, [...candidateTaskIds]), eq(tasks.kind, "goal")));
    for (const goal of goals) {
      const owned = await tx.execute<{ id: string }>(
        sql`${goalOwnedDescendantsSql(goal.projectId, goal.id)} SELECT id FROM descendants`,
      );
      for (const row of owned.rows) candidateTaskIds.add(row.id);
    }
    if (candidateTaskIds.size === 0) return { value: null, installs: [] };
    const existingTasks = await tx
      .select({ id: tasks.id })
      .from(tasks)
      .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
      .where(inArray(tasks.id, [...candidateTaskIds]))
      .orderBy(...parentFirstTaskOrder)
      // Retention can delete a candidate after its document write commits.
      .for(TASK_ROW_LOCK, { of: tasks });
    affectedTaskIds = existingTasks.map((row) => row.id).sort();
    if (affectedTaskIds.length === 0) return { value: null, installs: [] };

    return boundary.mutateBatchInTransaction(tx, affectedTaskIds, () =>
      Promise.resolve({
        value: null,
        targets: affectedTaskIds.map((taskId) => ({ taskId, sources })),
      }),
    );
  });
  await boundary.settle(Promise.resolve(commit), affectedTaskIds);
}
