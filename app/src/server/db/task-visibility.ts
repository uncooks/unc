import {
  taskVisibleToUserSql as visibilitySql,
  taskWritableByHumanSql as writableSql,
} from "@/lib/manager-task";
import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { tasks, uploads } from "@/server/db/schema";

/** Browser visibility adapter with the canonical tasks table as default. */
export function taskVisibleToUserSql(
  userId: string | SQLWrapper,
  task: { kind: SQLWrapper; workflowId: SQLWrapper; createdBy: SQLWrapper } = tasks,
): SQL {
  return visibilitySql(userId, task);
}

/** Engine-level human writes: refuses another user's manager-kind task, keeps the user's own PAT host. */
export function taskWritableByHumanSql(
  userId: string | SQLWrapper,
  task: { kind: SQLWrapper; createdBy: SQLWrapper } = tasks,
): SQL {
  return writableSql(userId, task);
}

/** Draft uploads, or uploads whose owning task the user can see. */
export function uploadTaskVisibleToUserSql(
  userId: string | SQLWrapper,
  upload: { taskId: SQLWrapper } = uploads,
): SQL {
  return sql`(${upload.taskId} IS NULL OR EXISTS (
    SELECT 1 FROM tasks AS visible_task
    WHERE visible_task.id = ${upload.taskId}
      AND ${visibilitySql(userId, {
        kind: sql`visible_task.kind`,
        workflowId: sql`visible_task.workflow_id`,
        createdBy: sql`visible_task.created_by`,
      })}
  ))`;
}
