import type { PgColumn } from "drizzle-orm/pg-core";
import { and, eq, ne, sql, getTableName, getColumnTable, type Table } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { agents, roles } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";

/** Task colleagues count in every state; validators and the coordinator do not. */
export async function isSoloTask(db: AppDb | Tx, taskId: string): Promise<boolean> {
  const colleagues = await db
    .select({ id: agents.id })
    .from(agents)
    .innerJoin(roles, eq(agents.roleId, roles.id))
    .where(
      and(
        eq(agents.taskId, taskId),
        ne(agents.wireName, "coordinator"),
        eq(roles.isValidator, false),
      ),
    )
    .limit(1);
  return colleagues.length === 0;
}

/** Correlated metadata read for callers already selecting the task. */
export function soloTaskSql(taskId: PgColumn) {
  return sql<boolean>`NOT EXISTS (
    SELECT 1 FROM agents solo_agent
    INNER JOIN roles solo_role ON solo_role.id = solo_agent.role_id
    WHERE solo_agent.task_id = ${sql.identifier(getTableName(getColumnTable<Table>(taskId)))}.${sql.identifier(taskId.name)}
      AND solo_agent.wire_name <> 'coordinator'
      AND solo_role.is_validator = false
  )`;
}
