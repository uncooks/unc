import type { AgentExecutionRepo } from "@/server/db/schema";

/**
 * The ONE derivation of "which project is this agent advisory to", for every
 * consumer: the MCP session, the prompt's memories, the prompt's rules, and the
 * MCP server set.
 *
 * It reads the agent's immutable `executionRepo` snapshot and NOTHING else — in
 * particular not `roles.scopeProjectId`. That is the whole point. `role.update`
 * writes `scopeProjectId` with no invalidation fence, so a role repointed at a
 * different project used to move a LIVE agent's rules onto that project while
 * its memories, its checkout and its MCP session all stayed on the frozen
 * snapshot. In the unscoped→scoped direction it was worse: an agent holding a
 * writable host snapshot picked up another project's rule text as prompt
 * instructions, which is exactly what the immutable execution target exists to
 * prevent. `roles.scopeProjectId` keeps its one legitimate job — choosing the
 * target when an agent row is BORN, in `resolveNewAgentExecutionTarget`.
 *
 * Three cases, and the third is the subtle one:
 *  - read-only snapshot → its project (the advisory target)
 *  - writable snapshot → null (the host owns it)
 *  - NO snapshot → null. A legacy row predating the snapshot migration is
 *    always pinned to the task's writable host, never to the role's current
 *    scope; `resolveStoredAgentExecutionTarget` backfills it as such on the
 *    next spawn.
 *
 * Returning a project id here is not authorization. Callers still validate the
 * directed host→target `project_links` edge (`resolveMemoryReadProject`) before
 * acting on it.
 */
export function agentScopeProjectId(
  executionRepo: AgentExecutionRepo | null | undefined,
): string | null {
  if (!executionRepo) return null;
  return executionRepo.readOnly ? executionRepo.projectId : null;
}
