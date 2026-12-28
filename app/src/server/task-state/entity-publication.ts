import { eq } from "drizzle-orm";
import {
  serializeTaskEntityChangeFrame,
  taskEntityChangeFrameSchema,
  type TaskEntityChangeFrame,
} from "@/lib/task-entity-frame";
import { projects, tasks } from "@/server/db/schema";
import { memoizeInPublicationBatch } from "@/server/replica/publication-batch";
import type { AppDb } from "@/server/db/client";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { seedPublicationMemo } from "@/server/scheduler/dispatch-collection";
import type { TaskEntityMutationFrame } from "@/server/task-state/entity-mutation";
import { publishUiTaskRaw } from "@/server/ui/hub";
import { hasAnyUserSubscribers, publishUserSignal } from "@/server/ui/user-hub";

export interface TaskEntityDeletionFrame {
  taskId: string;
  projectId: string;
  fromVersion: number | null;
  toVersion: number;
  entity: null;
  lazySlices?: never;
  actions?: never;
}

export function taskEntityChangeFrameFromMutation(
  frame: TaskEntityMutationFrame | TaskEntityDeletionFrame,
): TaskEntityChangeFrame {
  if (frame.entity === null) {
    return taskEntityChangeFrameSchema.parse({
      type: "TaskEntityChanged",
      taskId: frame.taskId,
      projectId: frame.projectId,
      fromVersion: frame.fromVersion,
      toVersion: frame.toVersion,
      entity: null,
      lazySlices: [],
      actions: [],
    });
  }
  const entity = { ...frame.entity };
  delete entity.version;
  return taskEntityChangeFrameSchema.parse({
    type: "TaskEntityChanged",
    taskId: frame.taskId,
    projectId: frame.projectId,
    fromVersion: frame.fromVersion,
    toVersion: frame.toVersion,
    entity,
    lazySlices: frame.lazySlices,
    actions: frame.actions,
    ...(frame.agentPatch === undefined ? {} : { agentPatch: frame.agentPatch }),
  });
}

interface TaskOwner {
  projectId: string;
  accountId: string;
}

/** Hand the commit's publication group the task owner this transaction already read. */
export function seedTaskOwnerForPublication(tx: AppDbOrTx, taskId: string, owner: TaskOwner): void {
  seedPublicationMemo(tx, `task-owner:${taskId}`, owner);
}

/** Task → project → account never changes: one lookup per publication group. */
export function getProjectAndAccountForTask(
  db: AppDbOrTx,
  taskId: string,
): Promise<TaskOwner | null> {
  return memoizeInPublicationBatch(`task-owner:${taskId}`, async () => {
    const [row] = await db
      .select({ projectId: tasks.projectId, accountId: projects.accountId })
      .from(tasks)
      .innerJoin(projects, eq(tasks.projectId, projects.id))
      .where(eq(tasks.id, taskId))
      .limit(1);
    return row ? { projectId: row.projectId, accountId: row.accountId } : null;
  });
}

/** A live task's frame shares the group's task-owner lookup; a deleted task's reads its project. */
async function accountIdForFrame(
  db: AppDb,
  frame: { taskId: string; projectId: string; entity: object | null },
): Promise<string> {
  if (frame.entity !== null) {
    const owner = await getProjectAndAccountForTask(db, frame.taskId);
    if (owner?.projectId === frame.projectId) return owner.accountId;
  }
  return accountIdForProject(db, frame.projectId);
}

async function accountIdForProject(db: AppDb, projectId: string): Promise<string> {
  const [project] = await db
    .select({ accountId: projects.accountId })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  if (project === undefined) throw new Error(`project ${projectId} not found for entity frame`);
  return project.accountId;
}

/**
 * Tells the open pages of `taskIds` to read their entity again, because a frame
 * for a committed change could not be sent. It names no project, so it works
 * without a database read of the task. A failure is logged: the version gap in
 * the next frame starts the same read.
 */
export async function publishTaskEntityReread(
  db: AppDb,
  taskIds: readonly string[],
): Promise<void> {
  await Promise.all(
    taskIds.map((taskId) =>
      publishUiTaskRaw(db, taskId, JSON.stringify({ type: "TaskEntityChanged", taskId })).catch(
        (error: Error) => {
          console.error(`[task-entity] reread request failed for ${taskId}:`, error);
        },
      ),
    ),
  );
}

/** Serialize once and independently attempt both authorized websocket sends. */
export async function publishTaskEntityMutationFrame(
  db: AppDb,
  input: TaskEntityMutationFrame | TaskEntityDeletionFrame,
): Promise<void> {
  const frame = taskEntityChangeFrameFromMutation(input);
  const text = serializeTaskEntityChangeFrame(frame);
  const uiPublish = publishUiTaskRaw(db, frame.taskId, text);
  const userPublish = hasAnyUserSubscribers()
    ? accountIdForFrame(db, frame).then((accountId) => publishUserSignal(db, accountId, frame))
    : Promise.resolve();
  const outcomes = await Promise.allSettled([uiPublish, userPublish]);
  if (outcomes.some((outcome) => outcome.status === "rejected")) {
    throw new Error(`task entity frame publication failed for ${frame.taskId}`);
  }
}
