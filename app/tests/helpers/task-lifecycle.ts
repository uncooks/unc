import { taskStateStatusLabel } from "@/lib/task-state/dashboard";
import type { LegacyTaskStatus } from "@/lib/task-state/events";
import { sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { taskStates, tasks } from "@/server/db/schema";
import { resolveTaskState } from "@/server/task-state/resolve";

export const taskStatusSql = sql<LegacyTaskStatus>`(
  select case
    when ${taskStates.phase} = 'setup' then 'created'
    when ${taskStates.phase} = 'plan' then 'planning'
    when ${taskStates.phase} = 'execute' then 'running'
    when ${taskStates.phase} = 'assess' then 'review'
    when ${taskStates.outcome} = 'success' then 'completed'
    when ${taskStates.outcome} = 'abandoned' then 'cancelled'
    else 'failed'
  end
  from ${taskStates}
  where ${taskStates.taskId} = ${tasks.id}
)`;

export async function readTaskStatus(
  db: AppDb,
  taskId: string | null | undefined,
): Promise<LegacyTaskStatus | undefined> {
  if (taskId == null) return undefined;
  const state = await resolveTaskState(db, taskId);
  return state === null ? undefined : taskStateStatusLabel(state);
}

export async function readTaskFinishedAt(
  db: AppDb,
  taskId: string | null | undefined,
): Promise<Date | null | undefined> {
  if (taskId == null) return undefined;
  return (await resolveTaskState(db, taskId))?.finishedAt;
}
