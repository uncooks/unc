import { updateTaskPolicy } from "../helpers/fixtures";
/* eslint-disable @typescript-eslint/no-restricted-types -- socket test double */
import type WebSocket from "ws";
import { eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { TaskEntityCache } from "@/lib/task-entity-cache";
import { taskEntityChangeFrameSchema, type TaskEntityChangeFrame } from "@/lib/task-entity-frame";
import { tasks, taskStates } from "@/server/db/schema";
import { commitResultSubmission } from "@/server/engine/results/submission";
import {
  compositeTaskEntitySelect,
  materializeSelectedTaskEntity,
} from "@/server/task-state/card-projection";
import { getTaskEntityStore } from "@/server/process-task-entity-store";
import { registerUiTaskSubscriber, resetUiHubForTests } from "@/server/ui/hub";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { createValidatorTopology, scaffoldTask } from "../helpers/fixtures";

vi.mock("@/server/engine/background", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/engine/background")>()),
  runInBackground: vi.fn(),
}));

it("captures Result submission lifecycle fields before a cold-store round starts", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const s = await scaffoldTask(db, { taskStatus: "running", withWorker: false });
    await updateTaskPolicy(db, s.taskId, {
      validationEffort: "light",
      resultRequirement: "required",
      deliveryCode: "not_required",
    });
    await createValidatorTopology(db, s, { count: 1 });
    const read = async () => {
      const [row] = await db
        .select(compositeTaskEntitySelect)
        .from(tasks)
        .leftJoin(taskStates, eq(taskStates.taskId, tasks.id))
        .where(eq(tasks.id, s.taskId));
      if (!row) throw new Error("task missing");
      return materializeSelectedTaskEntity(row);
    };
    const before = await read();
    expect(before.phase).toBe("execute");
    const cache = new TaskEntityCache();
    cache.retainEntities("open tab", [before]);
    getTaskEntityStore().evict(s.taskId);
    const frames: TaskEntityChangeFrame[] = [];
    const socket = {
      readyState: 1,
      send(text: string) {
        const parsed = taskEntityChangeFrameSchema.safeParse(JSON.parse(text));
        if (parsed.success) frames.push(parsed.data);
      },
    } as unknown as WebSocket;
    registerUiTaskSubscriber(s.taskId, socket, "verbose", {
      membershipId: s.membershipId,
      accountId: s.accountId,
      userId: s.userId,
      projectId: s.projectId,
    });
    await commitResultSubmission(db, {
      taskId: s.taskId,
      projectId: s.projectId,
      coordinatorAgentId: s.coordinator.id,
      executionGeneration: 0,
      expectedCycle: 1,
      request: { commandId: "cold-result", summary: "Result for review", include: [] },
      repository: null,
    });
    expect(frames.length).toBeGreaterThan(0);
    for (const frame of frames) {
      expect(frame.fromVersion).toBe(cache.get(s.taskId)?.version);
      expect(cache.applyFrame(frame)).toBe("applied");
    }
    const fresh = await read();
    expect(fresh).toMatchObject({
      phase: "assess",
      assessMode: "deliverable",
      codeValidationRunning: true,
    });
    expect(cache.get(s.taskId)?.version).toBe(fresh.version);
    expect(cache.get(s.taskId)).toEqual(fresh);
  } finally {
    resetUiHubForTests();
    await destroyTestDatabase(pglite);
  }
}, 120_000);
