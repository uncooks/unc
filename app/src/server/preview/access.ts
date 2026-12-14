import type { Tx } from "@/server/task-state/tx";
import { eq } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import type { AppDb } from "@/server/db/client";
import { agents, tasks } from "@/server/db/schema";
import { getTaskForUser, withProjectForUser } from "@/server/trpc/access";

/** Preview credentials identify a viewer, but never replace current project access. */
export async function withPreviewAgentForUser<T>(
  db: AppDb,
  agentId: number,
  userId: string,
  run: (tx: Tx, agent: { taskId: string; runtimeId: string | null }) => Promise<T>,
): Promise<T> {
  const [discovered] = await db
    .select({ projectId: tasks.projectId })
    .from(agents)
    .innerJoin(tasks, eq(tasks.id, agents.taskId))
    .where(eq(agents.id, agentId));
  if (!discovered) throw new TRPCError({ code: "NOT_FOUND", message: "Agent not found" });
  return withProjectForUser(db, userId, discovered.projectId, async (tx) => {
    const [agent] = await tx
      .select({ taskId: agents.taskId, runtimeId: agents.runtimeId })
      .from(agents)
      .where(eq(agents.id, agentId));
    if (!agent) throw new TRPCError({ code: "NOT_FOUND", message: "Agent not found" });
    const { task } = await getTaskForUser(tx, userId, agent.taskId);
    if (task.projectId !== discovered.projectId)
      throw new TRPCError({ code: "NOT_FOUND", message: "Agent not found" });
    return run(tx, agent);
  });
}
