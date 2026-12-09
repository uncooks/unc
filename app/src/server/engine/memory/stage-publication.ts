import { eq } from "drizzle-orm";
import type { Tx } from "@/server/task-state/tx";
import { projects } from "@/server/db/schema";
import { collectPostcommitPublication } from "@/server/scheduler/dispatch-collection";
import { publishUserSignal } from "@/server/ui/user-hub";
import { normalWorkProjectAccount } from "@/server/db/normal-work-authority";

/** Stage/application writers collect this in their owning transaction. */
export function collectMemoryChangesPublication(
  tx: Tx,
  projectId: string,
  taskIds: readonly string[],
): void {
  // A project held by this transaction cannot change account before commit.
  const heldAccountId = normalWorkProjectAccount(tx, projectId);
  for (const taskId of new Set(taskIds)) {
    collectPostcommitPublication(tx, `memory-changes:${taskId}`, async (db) => {
      const [project] = heldAccountId
        ? [{ accountId: heldAccountId }]
        : await db
            .select({ accountId: projects.accountId })
            .from(projects)
            .where(eq(projects.id, projectId));
      if (project)
        await publishUserSignal(db, project.accountId, {
          type: "memoryChanged",
          projectId,
          taskId,
        });
    });
  }
}
