import { and, eq, inArray, max } from "drizzle-orm";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { AgentConfig, WorkflowAgentOverrides } from "@/server/db/json-types";
import { roles, workflows } from "@/server/db/schema";

/** Append after the project's existing general workflows, including archived rows. */
export async function nextWorkflowPosition(db: AppDbOrTx, projectId: string): Promise<number> {
  const [last] = await db
    .select({ position: max(workflows.position) })
    .from(workflows)
    .where(and(eq(workflows.projectId, projectId), eq(workflows.isManagerWorkflow, false)));
  return (last?.position ?? -1) + 1;
}

function sameAgentConfig(a: AgentConfig, b: AgentConfig): boolean {
  return a.type === b.type && a.model === b.model && a.effort === b.effort;
}

/**
 * Keep workflow overrides scoped to its effective membership and store only
 * genuine differences from the role defaults. This also prunes stale entries
 * when a participant is removed or the coordinator changes.
 */
export async function normalizeAgentOverrides(
  db: AppDbOrTx,
  projectId: string,
  coordinatorRoleId: string,
  roleIds: string[],
  overrides: WorkflowAgentOverrides | null | undefined,
): Promise<WorkflowAgentOverrides | null> {
  if (!overrides) return null;
  const allowedIds = [...new Set([coordinatorRoleId, ...roleIds])];
  const roleRows = await db
    .select({
      id: roles.id,
      projectId: roles.projectId,
      deletedAt: roles.deletedAt,
      agent: roles.agent,
    })
    .from(roles)
    .where(inArray(roles.id, allowedIds));
  const roleById = new Map(roleRows.map((role) => [role.id, role]));
  const normalized: Record<string, AgentConfig> = {};
  for (const [roleId, config] of Object.entries(overrides)) {
    const role = roleById.get(roleId);
    if (
      !role ||
      role.projectId !== projectId ||
      role.deletedAt !== null ||
      !allowedIds.includes(roleId)
    ) {
      continue;
    }
    if (!sameAgentConfig(config, role.agent)) normalized[roleId] = config;
  }
  return Object.keys(normalized).length > 0 ? normalized : null;
}
