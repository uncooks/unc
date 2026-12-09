import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { lockTaskOwner, OwnerContext } from "@/server/task-state/owner-context";
import { eq, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { projectSerials, projects, tasks, type ProjectSerialKind } from "@/server/db/schema";

type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];
type Db = AppDb | Tx;
type ProjectOwnedSerialKind = Extract<
  ProjectSerialKind,
  "task" | "document" | "observation" | "wireframe"
>;
type TaskOwnedSerialKind = Exclude<ProjectSerialKind, ProjectOwnedSerialKind>;

async function incrementProjectSerial(
  tx: Db,
  projectId: string,
  kind: ProjectSerialKind,
): Promise<number> {
  const [allocated] = await tx
    .insert(projectSerials)
    .values({ projectId, kind, value: 1 })
    .onConflictDoUpdate({
      target: [projectSerials.projectId, projectSerials.kind],
      set: { value: sql`${projectSerials.value} + 1` },
    })
    .returning();
  const value = allocated?.value;
  if (!value) throw new Error(`${kind} serial allocation failed`);
  return value;
}

/** Take the project insert fence before creating a project-owned entity. */
export async function lockProjectInsertFence(tx: Tx, projectId: string): Promise<void> {
  const [project] = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.id, projectId))
    .for("key share")
    .limit(1);
  if (!project) throw new Error("serial owner project not found");
}

/**
 * Allocate after the caller has locked the project insert fence or the complete
 * non-task owner chain. The counter must remain the last lock in that chain.
 */
export async function allocateProjectOwnedSerial(
  tx: Db,
  projectId: string,
  kind: ProjectOwnedSerialKind,
): Promise<number> {
  return incrementProjectSerial(tx, projectId, kind);
}

/**
 * Allocate for an entity owned by a task. This takes the task row lock
 * before the counter, and therefore may also follow an existing task lock.
 */
export async function allocateTaskOwnedProjectSerial(
  tx: Db,
  taskId: string,
  kind: TaskOwnedSerialKind,
): Promise<{ projectId: string; number: number }> {
  const owners = OwnerContext.bound(tx);
  const retained = owners?.held(tx, "task", taskId, {
    lock: "share",
    fields: ["projectId"],
  });
  const task =
    retained ??
    (owners && !("$client" in tx)
      ? await lockTaskOwner(tx, owners, taskId, "no_key_update")
      : (
          await tx
            .select({ projectId: tasks.projectId })
            .from(tasks)
            .where(eq(tasks.id, taskId))
            .for(TASK_ROW_LOCK)
            .limit(1)
        )[0]);
  if (!task) throw new Error("serial owner task not found");
  return {
    projectId: task.projectId,
    number: await incrementProjectSerial(tx, task.projectId, kind),
  };
}
