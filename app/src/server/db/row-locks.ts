/**
 * Row lock for every `tasks` writer except task deletion and retention.
 *
 * FOR NO KEY UPDATE serializes task writers with each other and still admits
 * the KEY SHARE a foreign-key check takes on its parent row. A goal child's
 * second write in one transaction rechecks `tasks_goal_task_id_fkey`, and any
 * insert that references a task takes the same KEY SHARE, so neither waits on
 * a transaction that holds the goal or the task as an ordinary writer.
 * Deletion keeps FOR UPDATE to block those inserts. `unc/no-task-row-for-update`
 * enforces this.
 */
export const TASK_ROW_LOCK = "no key update" as const;
