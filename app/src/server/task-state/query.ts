import { isNull, or, sql, type SQL } from "drizzle-orm";
import { InvalidTaskStateProjectionError, type TaskStatus } from "@/lib/task-state/dashboard";
import { taskStates } from "@/server/db/schema";

function requestedOwnerPredicates<T extends string>(
  requested: readonly T[] | undefined,
  predicates: Readonly<Record<T, SQL>>,
): SQL | undefined {
  if (requested === undefined || requested.length === 0) return undefined;
  return or(...requested.map((member) => predicates[member]));
}

const taskStatusPredicates: Readonly<Record<TaskStatus, SQL>> = {
  created: sql`${taskStates.phase} = 'setup'`,
  planning: sql`${taskStates.phase} = 'plan'`,
  running: sql`${taskStates.phase} = 'execute'`,
  review: sql`${taskStates.phase} = 'assess'`,
  completed: sql`(${taskStates.phase} = 'closed' AND ${taskStates.outcome} = 'success')`,
  cancelled: sql`(${taskStates.phase} = 'closed' AND ${taskStates.outcome} = 'abandoned')`,
  failed: sql`(${taskStates.phase} = 'closed' AND ${taskStates.outcome} = 'error')`,
};

/**
 * SQL equivalent of `taskStateStatusLabel(state)` being one of `statuses`.
 * Members are ORed; an empty list constrains nothing.
 */
export function taskStatusFilterSql(statuses: readonly TaskStatus[]): SQL | undefined {
  return requestedOwnerPredicates(statuses, taskStatusPredicates);
}

/** Keep missing storage rows visible to strict readers. */
export function taskStatePredicateOrMissing(predicate: SQL | undefined): SQL | undefined {
  return predicate === undefined ? undefined : or(isNull(taskStates.taskId), predicate);
}
export { InvalidTaskStateProjectionError };
