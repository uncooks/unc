import { updateTaskPolicy } from "./fixtures";
import { eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { agents, tasks, taskStates } from "@/server/db/schema";
import { applyDormancyPark } from "@/server/task-state/seams/dormancy";
import { runTaskDataRetention } from "@/server/engine/retention/task-data-retention";
import { taskDataRetentionColumns } from "@/server/scheduler/due-work-jobs";
import { expect } from "vitest";
import { scaffoldTask, type ScaffoldOpts, type ScaffoldResult } from "./fixtures";
import { must } from "./assert";
import { armForTest, claimRetention, DAY_MS, RETENTION_NOW, shifted } from "./retention-due-work";

export async function seedArchivedRetentionTask(
  db: AppDb,
  status: "completed" | "failed" = "completed",
  scaffold: Omit<ScaffoldOpts, "taskStatus" | "withWorker"> = {},
) {
  const s = await scaffoldTask(db, { ...scaffold, withWorker: false, taskStatus: status });
  // An archived fixture has no runtime workspace to purge. A nonempty
  // placeholder path would independently block the provider-retention gate.
  await db.update(agents).set({ worktreePath: "" }).where(eq(agents.taskId, s.taskId));
  await db
    .update(taskStates)
    .set({ finishedAt: shifted(-30 * DAY_MS) })
    .where(eq(taskStates.taskId, s.taskId));
  await db.update(tasks).set({ taskDataRetentionDueAt: null }).where(eq(tasks.id, s.taskId));
  return s;
}
/** Deletes a `seedArchivedRetentionTask` task through the real task data retention runner. */
export async function retainArchivedTask(db: AppDb, taskId: string): Promise<void> {
  await armForTest(db, taskDataRetentionColumns, taskId);
  const row = await claimRetention(db, taskDataRetentionColumns, taskId);
  expect(await runTaskDataRetention(db, row, RETENTION_NOW)).toBeNull();
  expect(await db.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, taskId))).toEqual([]);
}
export async function prepareRetentionPark(
  db: AppDb,
  s: ScaffoldResult,
  parkedAt = shifted(-90 * DAY_MS),
) {
  const anchor = new Date(parkedAt.getTime() - 1);
  await updateTaskPolicy(db, s.taskId, {
    kind: "collab",
    deliveryCode: "not_required",
    origin: "channel",
    dormancyStartedAt: anchor,
    dormantReleasedAt: null,
    conversationRetentionDueAt: null,
  });
  await db.update(agents).set({ state: "unknown", pid: null }).where(eq(agents.taskId, s.taskId));
  return {
    taskId: s.taskId,
    now: parkedAt,
    anchor,
    agents: await db.select().from(agents).where(eq(agents.taskId, s.taskId)),
  };
}
export async function seedParkedRetentionTask(db: AppDb, parkedAt = shifted(-90 * DAY_MS)) {
  const s = await scaffoldTask(db, { withWorker: false, taskStatus: "running" });
  const input = await prepareRetentionPark(db, s, parkedAt);
  const result = await applyDormancyPark(db, input);
  if (!result.parked) throw new Error("retention fixture did not park");
  await db.update(tasks).set({ conversationRetentionDueAt: null }).where(eq(tasks.id, s.taskId));
  return s;
}
export const loadRetentionTask = async (db: AppDb, id: string) =>
  must((await db.select().from(tasks).where(eq(tasks.id, id)))[0], "retention task");
export const loadRetentionState = async (db: AppDb, id: string) =>
  must((await db.select().from(taskStates).where(eq(taskStates.taskId, id)))[0], "retention state");
export { DAY_MS, RETENTION_NOW, shifted };
