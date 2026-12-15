import { and, eq } from "drizzle-orm";
import { activeDocumentTaskAttachmentSql } from "@/server/db/task-attachment-rows";
import { taskAttachments } from "@/server/db/schema";
import {
  collectPrecommitPreparation,
  hasPrecommitPreparation,
  collectPostcommitPublication,
  takeTaskEntitySources,
} from "@/server/scheduler/dispatch-collection";
import {
  productionTaskEntityMutationBoundary,
  publishCommittedTaskMutation,
} from "@/server/engine/user-signals";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "./tx";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { TaskEntityMutationTarget } from "./entity-mutation";
import { taskEntityDependencySourceEnum } from "./entity-dependencies";

/** Initial owner events share the creation snapshot and compatibility card. */
export function hasTaskCreationPublication(tx: AppDbOrTx, taskId: string): boolean {
  return hasPrecommitPreparation(tx, `task-creation:${taskId}`);
}

/** Register only a newly inserted task. The outer transaction owns final capture and publication. */
export function registerTaskCreationPublication(
  tx: Tx,
  taskId: string,
  additionalTargets: readonly TaskEntityMutationTarget[] = [],
): void {
  const collected = collectPrecommitPreparation(
    tx,
    `task-creation:${taskId}`,
    async (ownerTx, root) => {
      const [attachment] = await ownerTx
        .select({ id: taskAttachments.id })
        .from(taskAttachments)
        .where(
          and(eq(taskAttachments.taskId, taskId), activeDocumentTaskAttachmentSql(taskAttachments)),
        )
        .limit(1);
      const targets: TaskEntityMutationTarget[] = [
        {
          taskId,
          sources: ["tasks", "reducer", ...(attachment ? ["task_attachments" as const] : [])],
        },
        ...additionalTargets.map((target) => ({ ...target })),
      ];
      for (const target of targets) {
        const declared = takeTaskEntitySources(ownerTx, target.taskId);
        target.sources = [
          ...target.sources,
          ...taskEntityDependencySourceEnum.filter((source) => declared.includes(source)),
        ];
      }
      const ids = targets.map((target) => target.taskId);
      const boundary = productionTaskEntityMutationBoundary(root);
      const publication = await boundary.captureCommittedBatchInTransaction(ownerTx as Tx, targets);
      for (const install of publication.installs) {
        const entity = install.snapshot.entity;
        const publish = async (db: AppDb, list: boolean): Promise<void> => {
          const settlement = await productionTaskEntityMutationBoundary(db).settleForPublication(
            Promise.resolve(publication),
            ids,
          );
          await publishCommittedTaskMutation(db, {
            taskId: entity.id,
            projectId: entity.projectId,
            signals: [{ tag: list ? "taskListChanged" : "taskChanged" }],
            settlement,
          });
        };
        collectPostcommitPublication(ownerTx, `task-entity:${entity.id}:zz-created-card`, (db) =>
          publish(db, false),
        );
        collectPostcommitPublication(ownerTx, `task-list-created:${entity.projectId}`, (db) =>
          publish(db, true),
        );
      }
    },
  );
  if (!collected) throw new Error("Task creation requires a collecting transaction");
}
