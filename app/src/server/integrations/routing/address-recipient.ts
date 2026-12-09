import { and, desc, eq, isNull } from "drizzle-orm";
import { agents, roles } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";

export type AgentAddressToken = { kind: "bot" } | { kind: "role"; name: string };

/** Resolve ordered @role/@unc candidates without owning side-channel or delivery policy. */
export async function resolveAddressedInputRecipient(
  tx: Tx,
  {
    tokens,
    task,
    coordinatorId,
  }: {
    tokens: AgentAddressToken[];
    task: { id: string; projectId: string };
    coordinatorId: number;
  },
): Promise<{ addressed: boolean; agentId: number | null }> {
  let addressed = false;
  for (const token of tokens) {
    if (token.kind === "bot") return { addressed: true, agentId: coordinatorId };
    const [role] = await tx
      .select({ id: roles.id })
      .from(roles)
      .where(
        and(
          eq(roles.projectId, task.projectId),
          eq(roles.name, token.name),
          isNull(roles.deletedAt),
        ),
      );
    if (!role) continue;
    addressed = true;
    const [agent] = await tx
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.taskId, task.id), eq(agents.roleId, role.id)))
      .orderBy(desc(agents.createdAt), desc(agents.id))
      .limit(1);
    if (agent) return { addressed: true, agentId: agent.id };
  }
  return { addressed, agentId: null };
}
