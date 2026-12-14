import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
/** Structural identities shared by control-plane readers and writers. */
interface ManagerTaskIdentity {
  kind: string;
  workflowId: string | null;
}

export function isManagerTask(task: ManagerTaskIdentity): boolean {
  return task.kind === "manager" && task.workflowId !== null;
}

export function isPatHost(task: ManagerTaskIdentity): boolean {
  return task.kind === "manager" && task.workflowId === null;
}

/** Kind-only consumers intentionally include both conversations and PAT hosts. */
export function isManagerKind(task: { kind: string }): boolean {
  return task.kind === "manager";
}

/** Project membership remains a separate requirement at each ingress. */
export function isTaskVisibleToUser(
  task: ManagerTaskIdentity & { createdBy: string },
  userId: string,
): boolean {
  return task.kind !== "manager" || (isManagerTask(task) && task.createdBy === userId);
}

/** SQL equivalent of isTaskVisibleToUser, applied before filtering and pagination. */
export function taskVisibleToUserSql(
  userId: string | SQLWrapper,
  task: { kind: SQLWrapper; workflowId: SQLWrapper; createdBy: SQLWrapper },
): SQL {
  return sql`(${task.kind} <> 'manager' OR (${task.workflowId} IS NOT NULL AND ${task.createdBy} = ${userId}))`;
}

/**
 * Human write authority below the browser: any non-manager task, or the user's
 * own manager conversation or PAT host. Another user's manager-kind task is private.
 */
export function taskWritableByHumanSql(
  userId: string | SQLWrapper,
  task: { kind: SQLWrapper; createdBy: SQLWrapper },
): SQL {
  return sql`(${task.kind} <> 'manager' OR ${task.createdBy} = ${userId})`;
}

/** SQL kind-only identity for consumers whose contract includes PAT hosts. */
export function managerKindSql(kind: SQLWrapper): SQL {
  return sql`${kind} = 'manager'`;
}

/** Workflow-less, non-runnable token host identity. */
export function patHostSql(task: { kind: SQLWrapper; workflowId: SQLWrapper }): SQL {
  return sql`(${managerKindSql(task.kind)} AND ${task.workflowId} IS NULL)`;
}
