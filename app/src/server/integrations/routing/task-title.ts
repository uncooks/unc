import { slugFromBrief } from "@/lib/quick-create-brief";
import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { tasks } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import type { TaskEntityMutationCommit } from "@/server/task-state/entity-mutation";
import {
  productionTaskEntityMutationBoundary,
  publishCommittedTaskMutation,
} from "@/server/engine/user-signals";
import { textSeqIncrement } from "@/server/task-state/text-seq";
import { getIntegrationProvider, type RoutingTask } from "./registry";
import type { RoutingStageContext } from "./processor";

export interface RoutingTitleProposal {
  expectedTitle: string;
  title: string;
  settle(tx: Tx, applied: boolean): Promise<void>;
}
export type RoutingTitleMutation = TaskEntityMutationCommit<boolean>;

/** Adapter policy proposes; the neutral task/card owner performs the exact-title CAS. */
export async function promoteIntegrationTaskTitle(
  db: AppDb,
  tx: Tx,
  context: RoutingStageContext,
  task: RoutingTask,
): Promise<void> {
  if (context.inbox.eventClass !== "fresh") return;
  const policy = getIntegrationProvider(context.inbox.provider).eventTypes[context.inbox.eventType]
    ?.taskTitle;
  const proposal = await policy?.promote?.(tx, {
    inbox: context.inbox,
    delivery: context.delivery,
    task,
  });
  if (!proposal) return;
  const title = proposal.title.trim().slice(0, 200);
  if (!title) return;
  const mutation = await productionTaskEntityMutationBoundary(db).mutateInTransaction(
    tx,
    task.id,
    async (ownerTx) => {
      const rows =
        title === proposal.expectedTitle
          ? []
          : await ownerTx
              .update(tasks)
              .set({
                title,
                slug: slugFromBrief(title),
                ...(task.integrationProvenance
                  ? {
                      integrationProvenance: {
                        ...task.integrationProvenance,
                        title: [{ text: title, trusted: false }],
                      },
                    }
                  : {}),
                ...textSeqIncrement(),
              })
              .where(and(eq(tasks.id, task.id), eq(tasks.title, proposal.expectedTitle)))
              .returning({ id: tasks.id });
      const changed = rows.length > 0;
      await proposal.settle(ownerTx, changed);
      return { value: changed, sources: changed ? ["tasks", "tasks.text"] : [] };
    },
  );
  (context.titleMutations ??= []).push(mutation);
}

export async function publishIntegrationTaskTitles(
  db: AppDb,
  context: RoutingStageContext,
  taskId: string,
): Promise<void> {
  const boundary = productionTaskEntityMutationBoundary(db);
  for (const mutation of context.titleMutations ?? []) {
    const settlement = await boundary.settleForPublication(Promise.resolve(mutation), [taskId]);
    if (mutation.value)
      await publishCommittedTaskMutation(db, {
        taskId,
        settlement,
        signals: [{ tag: "taskChanged" }, { tag: "taskListChanged" }],
      });
  }
  context.titleMutations = [];
}
