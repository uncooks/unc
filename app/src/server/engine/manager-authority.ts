import { eq, sql, getTableName, getColumnTable, type Table } from "drizzle-orm";
import { hasManagerAuthority, managerAuthorityRole } from "@/lib/manager-authority";
import type { Tx } from "@/server/task-state/tx";
import type { AppDb } from "@/server/db/client";
import { agents, projects, roles, tasks } from "@/server/db/schema";

/** Reload authority from the principal's current project, role and task. */
export async function loadAgentManagerAuthority(db: AppDb | Tx, agentId: number): Promise<boolean> {
  const [row] = await db
    .select({
      source: agents.source,
      wireName: agents.wireName,
      roleId: agents.roleId,
      managerRoleId: projects.managerRoleId,
      taskKind: tasks.kind,
      workflowId: tasks.workflowId,
      isValidator: roles.isValidator,
    })
    .from(agents)
    .innerJoin(tasks, eq(tasks.id, agents.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .innerJoin(roles, eq(roles.id, agents.roleId))
    .where(eq(agents.id, agentId))
    .limit(1);
  return (
    row !== undefined &&
    hasManagerAuthority({
      ...row,
      role: managerAuthorityRole(row),
    })
  );
}

/** Current persisted principal facts, folded into an existing owner read. */
export function agentManagerAuthoritySql(agentId: typeof agents.id) {
  const owner = sql.identifier(getTableName(getColumnTable<Table>(agentId)));
  // Locked reads evaluate principal fields from the outer row's lock recheck.
  const principal = (name: string) => sql`${owner}.${sql.identifier(name)}`;
  return sql<boolean>`EXISTS (
    SELECT 1 FROM tasks manager_task
    INNER JOIN projects manager_project ON manager_project.id = manager_task.project_id
    INNER JOIN roles manager_role ON manager_role.id = ${principal("role_id")}
    WHERE manager_task.id = ${principal("task_id")} AND (
      ${principal("source")} = 'client_mcp' OR (
        NOT manager_role.is_validator
        AND (${principal("wire_name")} = 'coordinator' OR (
          ${principal("source")} = 'runtime' AND ${principal("wire_name")} = 'manager'
          AND manager_task.kind = 'manager' AND manager_task.workflow_id IS NULL
        ))
        AND (manager_project.manager_role_id = ${principal("role_id")} OR (
          ${principal("wire_name")} = 'coordinator' AND manager_task.kind = 'manager'
          AND manager_task.workflow_id IS NOT NULL
        ))
      )
    )
  )`;
}
