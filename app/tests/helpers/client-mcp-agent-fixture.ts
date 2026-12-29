import { eq, max } from "drizzle-orm";
import type { AgentConfig } from "@/server/db/json-types";
import type { AppDb } from "@/server/db/client";
import { agents } from "@/server/db/schema";
import { seedAgentLifecycleProjection } from "./lifecycle";

export async function seedClientMcpAgent(
  db: AppDb,
  opts: { taskId: string; roleId: string; agentConfig: AgentConfig },
) {
  const [identity] = await db
    .select({ index: max(agents.instanceIndex) })
    .from(agents)
    .where(eq(agents.taskId, opts.taskId));
  const instanceIndex = (identity?.index ?? 0) + 1;
  const [agent] = await db
    .insert(agents)
    .values({
      ...opts,
      instanceIndex,
      wireName: `pat_${String(instanceIndex)}`,
      runtimeId: null,
      state: "unknown",
      worktreePath: "",
      branchName: "",
      source: "client_mcp",
    })
    .returning();
  if (!agent) throw new Error("Missing client MCP agent");
  await seedAgentLifecycleProjection(db, agent.id);
  return agent;
}
