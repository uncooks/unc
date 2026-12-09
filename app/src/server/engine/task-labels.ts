import { and, asc, eq, inArray, max } from "drizzle-orm";
import { ulid } from "ulid";
import { z } from "zod";

import { labelFoldKey } from "@/lib/sidebar-fold-keys";
import type { AppDb } from "@/server/db/client";
import { isUniqueViolation } from "@/server/db/errors";
import { withDbRetry } from "@/server/db/retry";
import { taskLabels, tasks, userSidebarFolds } from "@/server/db/schema";
import { ProjectConfigError } from "@/server/engine/project-config-error";
import {
  productionTaskEntityMutationBoundary,
  publishCommittedTaskMutation,
} from "@/server/engine/user-signals";

/**
 * Project vocabulary that groups backlog drafts in the left sidebar's Tasks
 * pane (`task_labels`). Labels are ordered by `position`, then `created_at`.
 * Tasks point at a label through `tasks.label_id`; `task.setLabel` writes it.
 *
 * Shared by the `taskLabel` tRPC router and the manager MCP tools. Callers
 * publish `taskLabelChanged` after commit; `deleteTaskLabel` publishes the
 * un-labeled tasks' cards itself.
 */

export const TASK_LABEL_NAME_MAX = 48;
export const TASK_LABEL_DESCRIPTION_MAX = 500;

export const labelNameSchema = z.string().trim().min(1).max(TASK_LABEL_NAME_MAX);
export const labelDescriptionSchema = z.string().trim().min(1).max(TASK_LABEL_DESCRIPTION_MAX);

const labelColumns = {
  id: taskLabels.id,
  projectId: taskLabels.projectId,
  name: taskLabels.name,
  description: taskLabels.description,
  position: taskLabels.position,
  createdAt: taskLabels.createdAt,
};

export interface TaskLabelRow {
  id: string;
  projectId: string;
  name: string;
  description: string;
  position: number;
  createdAt: Date;
}

function duplicateName(name: string): ProjectConfigError {
  return new ProjectConfigError(
    "conflict",
    `A label named "${name}" already exists in this project.`,
  );
}

function notFound(): ProjectConfigError {
  return new ProjectConfigError("not_found", "Label not found");
}

export async function listTaskLabels(db: AppDb, projectId: string): Promise<TaskLabelRow[]> {
  return db
    .select(labelColumns)
    .from(taskLabels)
    .where(eq(taskLabels.projectId, projectId))
    .orderBy(asc(taskLabels.position), asc(taskLabels.createdAt));
}

/** Resolves a label by its project-unique name. */
export async function findTaskLabelByName(
  db: AppDb,
  projectId: string,
  name: string,
): Promise<TaskLabelRow> {
  const [row] = await db
    .select(labelColumns)
    .from(taskLabels)
    .where(and(eq(taskLabels.projectId, projectId), eq(taskLabels.name, name)))
    .limit(1);
  if (!row) throw new ProjectConfigError("not_found", `Label "${name}" not found`);
  return row;
}

async function readLabel(db: AppDb, id: string): Promise<TaskLabelRow> {
  const [row] = await db
    .select(labelColumns)
    .from(taskLabels)
    .where(eq(taskLabels.id, id))
    .limit(1);
  if (!row) throw notFound();
  return row;
}

/** Appends at `max(position) + 1`. A duplicate name is a conflict. */
export async function createTaskLabel(
  db: AppDb,
  projectId: string,
  fields: { name: string; description: string },
): Promise<TaskLabelRow> {
  const id = ulid();
  try {
    await db.transaction(async (tx) => {
      const [last] = await tx
        .select({ position: max(taskLabels.position) })
        .from(taskLabels)
        .where(eq(taskLabels.projectId, projectId));
      await tx.insert(taskLabels).values({
        id,
        projectId,
        name: fields.name,
        description: fields.description,
        position: (last?.position ?? -1) + 1,
      });
    });
  } catch (error) {
    if (error instanceof Error && isUniqueViolation(error)) throw duplicateName(fields.name);
    throw error;
  }
  return readLabel(db, id);
}

/** Rename and redescribe. Tasks hold the id, so a rename moves nothing. */
export async function updateTaskLabel(
  db: AppDb,
  projectId: string,
  id: string,
  fields: { name: string; description: string },
): Promise<TaskLabelRow> {
  let updated: { id: string }[];
  try {
    // A savepoint, so a duplicate-name refusal leaves a caller's outer
    // transaction usable.
    updated = await db.transaction((tx) =>
      tx
        .update(taskLabels)
        .set({ name: fields.name, description: fields.description })
        .where(and(eq(taskLabels.id, id), eq(taskLabels.projectId, projectId)))
        .returning({ id: taskLabels.id }),
    );
  } catch (error) {
    if (error instanceof Error && isUniqueViolation(error)) throw duplicateName(fields.name);
    throw error;
  }
  if (updated.length === 0) throw notFound();
  return readLabel(db, id);
}

/**
 * Delete a label and unlabel its tasks in one transaction.
 *
 * Lock order is label, then member tasks in id order, then the card counter,
 * the same order `task.setLabel` takes. `setLabel` holds the label `FOR
 * SHARE`, so once this holds it `FOR UPDATE` no task can join the label and
 * the member set read under the lock is final. Each member's card publishes
 * after commit.
 */
export async function deleteTaskLabel(
  db: AppDb,
  projectId: string,
  id: string,
): Promise<{ unlabeledTaskIds: string[] }> {
  const boundary = productionTaskEntityMutationBoundary(db);
  const committed = await withDbRetry(() =>
    db.transaction(async (tx) => {
      const [label] = await tx
        .select({ id: taskLabels.id })
        .from(taskLabels)
        .where(and(eq(taskLabels.id, id), eq(taskLabels.projectId, projectId)))
        .limit(1)
        .for("update");
      if (!label) throw notFound();
      const members = await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.labelId, id))
        .orderBy(asc(tasks.id));
      const memberIds = members.map((member) => member.id);
      // Fold keys carry no foreign key, so a deleted label's folds go here.
      await tx
        .delete(userSidebarFolds)
        .where(
          and(
            eq(userSidebarFolds.projectId, projectId),
            eq(userSidebarFolds.groupKey, labelFoldKey(id)),
          ),
        );
      if (memberIds.length === 0) {
        await tx.delete(taskLabels).where(eq(taskLabels.id, id));
        return { value: { taskIds: [] as string[] }, installs: [] };
      }
      return boundary.mutateBatchInTransaction(tx, memberIds, async (ownerTx) => {
        await ownerTx
          .update(tasks)
          .set({ labelId: null })
          .where(and(inArray(tasks.id, memberIds), eq(tasks.labelId, id)));
        await ownerTx.delete(taskLabels).where(eq(taskLabels.id, id));
        return {
          value: { taskIds: memberIds },
          targets: memberIds.map((taskId) => ({ taskId, sources: ["tasks.label" as const] })),
        };
      });
    }),
  );
  const settlement = await boundary.settleForPublication(
    Promise.resolve(committed),
    committed.value.taskIds,
  );
  for (const taskId of settlement.value.taskIds) {
    await publishCommittedTaskMutation(db, {
      taskId,
      projectId,
      signals: [{ tag: "taskChanged" }],
      settlement,
    });
  }
  return { unlabeledTaskIds: settlement.value.taskIds };
}

/**
 * Persist a new label order. Each id's position becomes its index among the
 * project's ids; ids outside the project are ignored.
 */
export async function reorderTaskLabels(
  db: AppDb,
  projectId: string,
  orderedIds: readonly string[],
): Promise<void> {
  await db.transaction(async (tx) => {
    const rows = await tx
      .select({ id: taskLabels.id })
      .from(taskLabels)
      .where(eq(taskLabels.projectId, projectId));
    const owned = new Set(rows.map((row) => row.id));
    let position = 0;
    for (const id of orderedIds) {
      if (!owned.has(id)) continue;
      await tx
        .update(taskLabels)
        .set({ position })
        .where(and(eq(taskLabels.id, id), eq(taskLabels.projectId, projectId)));
      position += 1;
    }
  });
}
