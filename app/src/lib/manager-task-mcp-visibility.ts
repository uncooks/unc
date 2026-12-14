import { sql, type SQL, type SQLWrapper } from "drizzle-orm";

/**
 * MCP task metadata is shared only for non-manager tasks or the exact session task.
 * Browser creator ownership is a separate policy. Project authority still applies.
 */
export function mcpTaskVisibleSql(
  sessionTaskId: string,
  task: { id: SQLWrapper; kind: SQLWrapper },
): SQL<boolean> {
  return sql`(${task.kind} <> 'manager' OR ${task.id} = ${sessionTaskId})`;
}
