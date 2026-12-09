import { and, eq, isNotNull } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { agents, tasks } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";

export async function getCoordinatorAgentForTask(
  db: AppDb | Tx,
  taskId: string,
): Promise<typeof agents.$inferSelect | null> {
  // Resolve by the unique (task_id, wire_name) identity rather than by roleId.
  // `workflows.coordinatorRoleId` can change after the coordinator is spawned
  // (role re-version via workflow.update), which would make a roleId-based
  // lookup miss the live coordinator row. The coordinator's wireName is always
  // "coordinator", so this is the authoritative way to find the one coordinator.
  // A task without a workflow has no coordinator.
  const rows = await db
    .select({ agent: agents })
    .from(agents)
    .innerJoin(tasks, and(eq(tasks.id, agents.taskId), isNotNull(tasks.workflowId)))
    .where(and(eq(agents.taskId, taskId), eq(agents.wireName, "coordinator")))
    .limit(1);
  return rows[0]?.agent ?? null;
}
