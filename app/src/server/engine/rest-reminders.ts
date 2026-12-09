import { sql } from "drizzle-orm";
import { type TaskConsumerIdentity } from "@/lib/task-policy";
import type { AppDb } from "@/server/db/client";
import { artifacts, events } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";

export type PreRestReminderMode = "none" | "long_idle_only" | "result_then_long_idle";

export function preRestReminderMode(task: TaskConsumerIdentity): PreRestReminderMode {
  if (task.executionPolicy.dormancy !== "enabled") return "none";
  if (task.executionPolicy.retention === "conversation") return "long_idle_only";
  return task.kind === "regular" ? "result_then_long_idle" : "none";
}

/**
 * True when the newest reminder for this mode is newer than the task's newest
 * commit artifact, whoever recorded it.
 *
 * Nothing was committed since that reminder: the coordinator read it, or will,
 * and nothing moved. Another reminder says the same thing again, and every
 * reminder turn bumps `tasks.updatedAt`, so a task whose dormancy TTL outlasts
 * the 30-minute throttles would never rest. A commit is news: the coordinator
 * acted, or a worker finished something the coordinator may not know about.
 * Each commit earns at most one more reminder. Stopping or reassigning the idle
 * worker drops it from the long-idle candidates, and a submitted Result leaves
 * `execute`, so neither needs its own progress fact.
 */
export function preRestReminderIgnoredSql(taskId: string, mode: PreRestReminderMode) {
  if (mode === "none") return sql<boolean>`false`;
  const kinds =
    mode === "long_idle_only"
      ? sql`('long_idle_workers_nudge')`
      : sql`('unsubmitted_result_nudge', 'long_idle_workers_nudge')`;
  return sql<boolean>`coalesce((select not exists (
    select 1 from ${artifacts} where ${artifacts.taskId} = ${taskId}
      and ${artifacts.type} = 'commit' and ${artifacts.createdAt} > reminder.created_at
  ) from (select ${events.createdAt} as created_at from ${events}
    where ${events.taskId} = ${taskId} and ${events.eventType} = 'SystemInput'
      and ${events.payload}->>'kind' in ${kinds}
    order by ${events.id} desc limit 1) reminder), false)`;
}

export async function preRestReminderIgnored(
  db: AppDb | Tx,
  taskId: string,
  mode: Exclude<PreRestReminderMode, "none">,
): Promise<boolean> {
  const result = await db.execute<{ ignored: boolean }>(
    sql`select ${preRestReminderIgnoredSql(taskId, mode)} as ignored`,
  );
  return result.rows[0]?.ignored === true;
}

/**
 * Reminders stop repeating once ignored if the dormancy sweep owns them.
 * Tasks outside its pre-rest modes keep the plain repeat throttle.
 */
export async function restOwnsIgnoredReminders(
  tx: AppDb | Tx,
  task: TaskConsumerIdentity & { id: string },
  ignored?: boolean,
): Promise<boolean> {
  const mode = preRestReminderMode(task);
  return mode !== "none" && (ignored ?? (await preRestReminderIgnored(tx, task.id, mode)));
}
