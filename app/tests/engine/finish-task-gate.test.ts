import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { resultAttempts, taskResults } from "@/server/db/schema";
import { handleTaskQuiescence } from "@/server/engine/review";
import { resolveTaskState } from "@/server/task-state/resolve";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { seedSubmittedResult } from "../helpers/result-fixtures";

beforeEach(() => {
  process.env.VITEST = "true";
});

describe("Result-owned completion admission", () => {
  it("does not invent a Result when required work becomes quiescent", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const task = await scaffoldTask(db, {
        withWorker: false,
        coordinatorState: "idle",
        taskStatus: "running",
      });

      await handleTaskQuiescence(db, task.taskId);

      expect(
        await db.select().from(resultAttempts).where(eq(resultAttempts.taskId, task.taskId)),
      ).toEqual([]);
      expect(await resolveTaskState(db, task.taskId)).toMatchObject({
        phase: "execute",
        deliverableReviewOwner: null,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps assessment owned by the exact submitted Result attempt", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const task = await scaffoldTask(db, {
        withWorker: false,
        coordinatorState: "idle",
        taskStatus: "running",
      });
      const submitted = await seedSubmittedResult(db, task.taskId, "Exact submitted output");

      await handleTaskQuiescence(db, task.taskId);

      expect(await resolveTaskState(db, task.taskId)).toMatchObject({
        phase: "assess",
        assessMode: "deliverable",
        deliverableReviewOwner: { kind: "result_attempt", id: submitted.attemptId },
      });
      const [result] = await db
        .select({ currentAttemptId: taskResults.currentAttemptId })
        .from(taskResults)
        .where(eq(taskResults.id, submitted.resultId));
      expect(result?.currentAttemptId).toBe(submitted.attemptId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
