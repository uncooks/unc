import { ulid } from "ulid";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { tasks, memoryKinds, memoryStages, taskEffects } from "@/server/db/schema";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { abandonActionCredentials } from "../helpers/action-envelope";
import { readTaskStatus } from "../helpers/task-lifecycle";
function makeCtx(scaffold: { userId: string; accountId: string }, db: TestDb) {
  return {
    db,
    session: {
      session: {
        id: "sess-test",
        userId: scaffold.userId,
        expiresAt: new Date(Date.now() + 86400_000),
        token: "test",
        createdAt: new Date(),
        updatedAt: new Date(),
        activeOrganizationId: scaffold.accountId,
      },
      user: {
        id: scaffold.userId,
        name: "test",
        email: "test@test.local",
        emailVerified: true,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    },
  };
}

describe("clean goal abandonment is idempotent through the router (task_489)", () => {
  it("replays the same exact abandon action without a second mutation", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const goal = await scaffoldTask(db, { withWorker: false, taskNumber: 1, taskSlug: "goal-1" });
      await db.update(tasks).set({ kind: "goal" }).where(eq(tasks.id, goal.taskId));
      const kindId = ulid();
      await db.insert(memoryKinds).values({
        id: kindId,
        projectId: goal.projectId,
        name: "entity",
        description: "Reusable knowledge",
      });
      await db.insert(memoryStages).values({
        id: ulid(),
        projectId: goal.projectId,
        ownerTaskId: goal.taskId,
        cycle: 1,
        seq: 1,
        op: "create",
        baseKind: "none",
        description: "Cancelled goal knowledge",
        content: "Durable knowledge proposed by the goal",
        kindId,
      });
      const caller = taskOrchestrationRouter.createCaller(makeCtx(goal, db));
      const exactAction = await abandonActionCredentials(db, goal.taskId);
      const request = {
        projectId: goal.projectId,
        id: goal.taskId,
        ...exactAction,
      };
      await caller.updateStatus(request);
      expect(await readTaskStatus(db, goal.taskId)).toBe("cancelled");

      // Same command and rendered action is an ambiguous-retry replay.
      await caller.updateStatus(request);
      expect(await readTaskStatus(db, goal.taskId)).toBe("cancelled");
      expect(
        await db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, goal.taskId),
              eq(taskEffects.effectKind, "memory_stage_discard"),
            ),
          ),
      ).toHaveLength(1);
      await runEffectSweep(db, { kinds: ["memory_stage_discard"], limit: 4 });
      expect((await db.select().from(memoryStages))[0]?.status).toBe("discarded");
    } finally {
      await destroyTestDatabase(pglite);
    }
  }, 60_000);
});
