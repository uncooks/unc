import { fixtureCodePin } from "../helpers/fixtures";
import { updateTaskPolicy } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { describe, expect, it, beforeEach } from "vitest";

import { ulid } from "ulid";
import { tasks } from "@/server/db/schema";
import {
  descendantTaskIds,
  findOwningGoalTaskId,
  isDescendantTask,
} from "@/server/engine/task-tree";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import { createTaskWithLifecycle } from "@/server/task-state/create";

beforeEach(() => {
  process.env.VITEST = "true";
});

/** Insert a bare task with the given relations. Returns its id. */
async function insertTask(
  db: TestDb,
  s: ScaffoldResult,
  opts: {
    number: number;
    relatedTaskId?: string | null;
    goalTaskId?: string | null;
    kind?: "regular" | "goal";
  },
): Promise<string> {
  const id = ulid();
  const task = withTaskExecutionPolicy({
    ...(opts.goalTaskId ? await fixtureCodePin(db, s.projectId) : {}),
    id,
    projectId: s.projectId,
    number: opts.number,
    kind: opts.kind ?? "regular",
    slug: `t-${String(opts.number)}`,
    title: `t${String(opts.number)}`,
    content: "c",
    requirePlanApproval: false,
    relatedTaskId: opts.relatedTaskId ?? null,
    goalTaskId: opts.goalTaskId ?? null,
    parentTaskId: opts.goalTaskId ?? null,
    createdBy: s.userId,
    deliveryCode: "required",
    resultRequirement: "required",
  }) satisfies typeof tasks.$inferInsert;
  await createTaskWithLifecycle(db, {
    task: withTaskExecutionPolicy(task),
    commandId: `test:task-tree:${id}`,
    ingress: "browser",

    receipt: { scope: "project", scopeId: task.projectId },
  });
  return id;
}

describe("task-tree helpers", () => {
  it("descendantTaskIds returns direct children and transitive descendants, excluding the root", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, taskNumber: 1, taskSlug: "root" });
      const root = s.taskId;
      const child = await insertTask(db, s, { number: 2, relatedTaskId: root });
      const grandchild = await insertTask(db, s, { number: 3, relatedTaskId: child });
      const greatGrand = await insertTask(db, s, { number: 4, relatedTaskId: grandchild });
      // An unrelated task must never appear.
      await insertTask(db, s, { number: 5, relatedTaskId: null });

      const ids = (await descendantTaskIds(db, s.projectId, root)).sort();
      expect(ids).toEqual([child, grandchild, greatGrand].sort());
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("descendantTaskIds is empty for a childless task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, taskNumber: 1, taskSlug: "root" });
      const lonely = await insertTask(db, s, { number: 9, relatedTaskId: null });
      expect(await descendantTaskIds(db, s.projectId, lonely)).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("isDescendantTask is true for a transitive descendant and false otherwise", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, taskNumber: 1, taskSlug: "root" });
      const root = s.taskId;
      const child = await insertTask(db, s, { number: 2, relatedTaskId: root });
      const grandchild = await insertTask(db, s, { number: 3, relatedTaskId: child });
      const sibling = await insertTask(db, s, { number: 4, relatedTaskId: null });

      expect(await isDescendantTask(db, s.projectId, root, grandchild)).toBe(true);
      expect(await isDescendantTask(db, s.projectId, root, child)).toBe(true);
      expect(await isDescendantTask(db, s.projectId, root, sibling)).toBe(false);
      expect(await isDescendantTask(db, s.projectId, child, root)).toBe(false); // wrong direction
      expect(await isDescendantTask(db, s.projectId, root, root)).toBe(false); // not its own descendant
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("findOwningGoalTaskId resolves the goal through a direct child's goal_task_id", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, taskNumber: 1, taskSlug: "goal" });
      const goal = s.taskId;
      await updateTaskPolicy(db, goal, { kind: "goal" });
      // Direct goal child: related + goal both point at the goal.
      const child = await insertTask(db, s, { number: 2, relatedTaskId: goal, goalTaskId: goal });
      // Grandchild created by the child via create_task: goalTaskId null.
      const grandchild = await insertTask(db, s, {
        number: 3,
        relatedTaskId: child,
        goalTaskId: null,
      });
      const greatGrand = await insertTask(db, s, {
        number: 4,
        relatedTaskId: grandchild,
        goalTaskId: null,
      });

      expect(await findOwningGoalTaskId(db, s.projectId, child)).toBe(goal);
      expect(await findOwningGoalTaskId(db, s.projectId, grandchild)).toBe(goal);
      expect(await findOwningGoalTaskId(db, s.projectId, greatGrand)).toBe(goal);
      // The goal task itself resolves to itself (kind='goal').
      expect(await findOwningGoalTaskId(db, s.projectId, goal)).toBe(goal);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("findOwningGoalTaskId returns null for a task outside any goal", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, taskNumber: 1, taskSlug: "root" });
      const child = await insertTask(db, s, { number: 2, relatedTaskId: s.taskId });
      expect(await findOwningGoalTaskId(db, s.projectId, s.taskId)).toBeNull();
      expect(await findOwningGoalTaskId(db, s.projectId, child)).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("findOwningGoalTaskId stops at a preexisting cross-project relation", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const local = await scaffoldTask(db, { withWorker: false, taskNumber: 10 });
      const foreign = await scaffoldTask(db, { withWorker: false, taskNumber: 20 });
      await updateTaskPolicy(db, foreign.taskId, { kind: "goal" });
      const child = await insertTask(db, local, {
        number: 11,
        relatedTaskId: foreign.taskId,
        goalTaskId: foreign.taskId,
      });

      expect(await findOwningGoalTaskId(db, local.projectId, child)).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
