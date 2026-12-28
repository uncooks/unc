import { eq } from "drizzle-orm";
import type { Tx } from "@/server/task-state/tx";
import { projects } from "@/server/db/schema";
import { collectPostcommitPublication } from "@/server/scheduler/dispatch-collection";
import { publishUserSignal } from "@/server/ui/user-hub";
import type { UserSignal } from "@/lib/user-event-wire";
import { normalWorkProjectAccount } from "@/server/db/normal-work-authority";

/** Reads the project's account after commit, unless this transaction holds it. */
function collectProjectSignal(tx: Tx, key: string, projectId: string, signal: UserSignal): void {
  // A project held by this transaction cannot change account before commit.
  const heldAccountId = normalWorkProjectAccount(tx, projectId);
  collectPostcommitPublication(tx, key, async (db) => {
    const [project] = heldAccountId
      ? [{ accountId: heldAccountId }]
      : await db
          .select({ accountId: projects.accountId })
          .from(projects)
          .where(eq(projects.id, projectId));
    if (project) await publishUserSignal(db, project.accountId, signal);
  });
}

/** Stage/application writers collect this in their owning transaction. */
export function collectMemoryChangesPublication(
  tx: Tx,
  projectId: string,
  taskIds: readonly string[],
): void {
  for (const taskId of new Set(taskIds))
    collectProjectSignal(tx, `memory-changes:${taskId}`, projectId, {
      type: "memoryChanged",
      projectId,
      taskId,
    });
}

/**
 * Collected by every transaction that changes what a shared memory number is
 * described as: a new description, a deletion, or a staged memory that becomes
 * shared under the number it was staged with.
 */
export function collectProjectMemoryPublication(tx: Tx, projectId: string): void {
  collectProjectSignal(tx, `project-memory:${projectId}`, projectId, {
    type: "projectMemoryChanged",
    projectId,
  });
}
