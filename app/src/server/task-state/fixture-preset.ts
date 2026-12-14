import { e2eFixturesEnabled } from "@/lib/e2e-mode";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { and, eq } from "drizzle-orm";
import type { TaskLifecycleEventPayload } from "@/lib/lifecycle-events";
import type { LegacyTaskStatus } from "@/lib/task-state/events";
import { hasConversationRetention, startsPlanless } from "@/lib/task-policy";
import type { AppDb } from "@/server/db/client";
import { events, taskStates, tasks } from "@/server/db/schema";
import { appendAndProjectTaskLifecycle } from "@/server/lifecycle/projector";
import { registerTaskCardUpsert } from "./card-cursor";
import {
  taskStateFromRow,
  taskStateToRow,
  type TaskStateProjection,
} from "@/server/task-state/row";
import type { Tx } from "@/server/task-state/tx";

export const taskStateFixturePresetEnum = [
  "plan_authoring",
  "executing",
  "assessing",
  "closed_success",
  "closed_abandoned",
  "closed_error",
] as const;
export type TaskStateFixturePreset = (typeof taskStateFixturePresetEnum)[number];

function assertFixtureEnvironment(): void {
  if (!e2eFixturesEnabled() && process.env.DEV_SEED !== "1") {
    throw new Error(
      "task-state fixture presets are disabled outside test and development seed environments",
    );
  }
}

export function taskStateFixturePresetForLegacyStatus(
  status: Exclude<LegacyTaskStatus, "created">,
): TaskStateFixturePreset {
  switch (status) {
    case "planning":
      return "plan_authoring";
    case "running":
      return "executing";
    case "review":
      return "assessing";
    case "completed":
      return "closed_success";
    case "cancelled":
      return "closed_abandoned";
    case "failed":
      return "closed_error";
  }
}

function presetPayloads(
  preset: TaskStateFixturePreset,
  task: typeof tasks.$inferSelect,
  cycle: number,
): TaskLifecycleEventPayload[] {
  if (preset === "plan_authoring") {
    if (startsPlanless(task)) throw new Error("plan_authoring fixture requires a finite task");
    return [{ type: "TaskPlanningStarted", cycle }];
  }
  const execution: TaskLifecycleEventPayload = {
    type: "TaskExecutionStarted",
    cycle,
    planId: null,
  };
  if (preset === "executing") return [execution];
  if (preset === "assessing") {
    const assessment: TaskLifecycleEventPayload = {
      type: "TaskAssessmentStarted",
      cycle,
      resultId: null,
    };
    return hasConversationRetention(task)
      ? [execution, assessment, { type: "TaskBecameDormant", cycle, phase: "assess" }]
      : [execution, assessment];
  }
  const terminal: TaskLifecycleEventPayload =
    preset === "closed_success"
      ? { type: "TaskCompleted", cycle, cause: "user" }
      : preset === "closed_abandoned"
        ? { type: "TaskCancelled", cycle, cause: "user" }
        : { type: "TaskFailed", cycle, cause: "other" };
  return [execution, terminal];
}

/**
 * Test-only semantic lifecycle setup. The caller owns the environment and
 * tenant gates; this function owns one coherent task/state/history/cursor
 * transaction and refuses to overwrite anything beyond revision-1 setup.
 */
export async function installTaskStateFixturePreset(
  db: AppDb,
  input: {
    taskId: string;
    preset: TaskStateFixturePreset;
    expectedRevision?: 1;
  },
): Promise<{ revision: number; replayed: boolean }> {
  assertFixtureEnvironment();
  const result = await db.transaction((tx) =>
    installTaskStateFixturePresetInTransaction(tx, input),
  );
  return { revision: result.revision, replayed: result.replayed };
}

export async function installTaskStateFixturePresetInTransaction(
  tx: Tx,
  input: {
    taskId: string;
    preset: TaskStateFixturePreset;
    expectedRevision?: 1;
  },
): Promise<{
  revision: number;
  replayed: boolean;
  publication: {
    taskId: string;
    eventId: string;
    transitionId: string;
    revision: number;
  } | null;
}> {
  assertFixtureEnvironment();
  const commandId = `e2e-task-state:${input.taskId}:${input.preset}`;
  const [owner] = await tx
    .select({ projectId: tasks.projectId })
    .from(tasks)
    .where(eq(tasks.id, input.taskId))
    .limit(1);
  if (!owner) throw new Error("task-state fixture owner is missing");
  const [task] = await tx
    .select()
    .from(tasks)
    .where(eq(tasks.id, input.taskId))
    .for(TASK_ROW_LOCK)
    .limit(1);
  const [stateRow] = await tx
    .select()
    .from(taskStates)
    .where(eq(taskStates.taskId, input.taskId))
    .for("update")
    .limit(1);
  if (!task || !stateRow) throw new Error("task-state fixture owner is missing");

  const current = taskStateFromRow(stateRow);
  const [recorded] = await tx
    .select({ id: events.id })
    .from(events)
    .where(and(eq(events.taskId, input.taskId), eq(events.dedupeKey, `${commandId}:0`)))
    .limit(1);
  if (recorded !== undefined) {
    return { revision: current.revision, replayed: true, publication: null };
  }

  const expectedRevision = input.expectedRevision ?? 1;
  if (current.revision !== expectedRevision || current.phase !== "setup") {
    throw new Error(
      `task-state fixture requires revision-1 setup (revision ${String(current.revision)}, phase ${current.phase})`,
    );
  }

  let lifecycleHead = stateRow.lastLifecycleEventId;
  for (const [index, payload] of presetPayloads(input.preset, task, current.cycle).entries()) {
    const appended = await appendAndProjectTaskLifecycle(tx, {
      taskId: task.id,
      dedupeKey: `${commandId}:${String(index)}`,
      previousLifecycleEventId: lifecycleHead,
      source: "system",
      payload,
    });
    if (!appended.applied) throw new Error(`fixture lifecycle fact ${payload.type} is obsolete`);
    lifecycleHead = appended.event.id;
  }
  const [projectedRow] = await tx
    .select()
    .from(taskStates)
    .where(eq(taskStates.taskId, task.id))
    .limit(1);
  if (!projectedRow) throw new Error("task-state fixture projection is missing");
  const projected = taskStateFromRow(projectedRow);
  const next: TaskStateProjection = {
    ...projected,
    revision: current.revision + 1,
  };
  const nextRow: typeof taskStates.$inferInsert = {
    ...taskStateToRow(task.id, next),
    lastLifecycleSubjectKind: next.lastLifecycleSubjectKind,
    projectionUpdatedAt: next.projectionUpdatedAt,
  };
  const [updatedState] = await tx
    .update(taskStates)
    .set(nextRow)
    .where(and(eq(taskStates.taskId, task.id), eq(taskStates.lifecycleVersion, expectedRevision)))
    .returning();
  if (!updatedState) throw new Error("task-state fixture lost its revision CAS");
  registerTaskCardUpsert(tx, { projectId: task.projectId, taskId: task.id });
  return {
    revision: next.revision,
    replayed: false,
    publication: {
      taskId: task.id,
      eventId: lifecycleHead,
      transitionId: lifecycleHead,
      revision: next.revision,
    },
  };
}
