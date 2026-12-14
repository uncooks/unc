import { afterEach, describe, expect, it } from "vitest";
import { e2eRouter } from "@/server/trpc/routers/e2e";
import { createTaskEntityMutationBoundary } from "@/server/task-state/entity-mutation";
import { getResidentTaskEntity, getTaskEntityStore } from "@/server/process-task-entity-store";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";

const previousE2eDb = process.env.E2E_DB;

afterEach(() => {
  if (previousE2eDb === undefined) delete process.env.E2E_DB;
  else process.env.E2E_DB = previousE2eDb;
});

function context(db: TestDb, fixture: ScaffoldResult) {
  const now = new Date();
  return {
    db,
    session: {
      session: {
        id: "sess-e2e-task-state-preset",
        userId: fixture.userId,
        expiresAt: new Date(now.getTime() + 86_400_000),
        token: "test",
        createdAt: now,
        updatedAt: now,
        activeOrganizationId: fixture.accountId,
      },
      user: {
        id: fixture.userId,
        name: "test",
        email: "test@example.com",
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      },
    },
  };
}

describe("E2E task-state preset entity boundary", () => {
  it("replaces a warmed setup entity with the preset post-image", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      process.env.E2E_DB = "pglite";
      const fixture = await scaffoldTask(db, { taskStatus: "created", withWorker: false });
      const reader = createTaskEntityMutationBoundary({
        db,
        store: getTaskEntityStore(),
        publish: () => undefined,
      });
      const before = await reader.settleFill(
        db.transaction((tx) => reader.fillInTransaction(tx, fixture.taskId)),
        fixture.taskId,
      );
      expect(before?.entity.phase).toBe("setup");

      await e2eRouter.createCaller(context(db, fixture)).setTaskStatePreset({
        projectId: fixture.projectId,
        taskId: fixture.taskId,
        preset: "executing",
      });

      const resident = getResidentTaskEntity(fixture.taskId);
      expect(resident?.entity.phase).toBe("execute");
      expect(resident?.entity.version).toBeGreaterThan(before?.entity.version ?? 0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it("updates source through the entity boundary and refuses foreign projects or non-e2e calls", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      process.env.E2E_DB = "pglite";
      const fixture = await scaffoldTask(db, { taskStatus: "created", withWorker: false });
      const foreign = await scaffoldTask(db);
      const caller = e2eRouter.createCaller(context(db, fixture));
      await expect(
        caller.setSidebarTaskSource({
          projectId: fixture.projectId,
          taskId: foreign.taskId,
          source: "slack",
        }),
      ).rejects.toThrow("Task not found");
      await caller.setSidebarTaskSource({
        projectId: fixture.projectId,
        taskId: fixture.taskId,
        source: "webhook",
      });
      expect(getResidentTaskEntity(fixture.taskId)?.entity.source).toBe("webhook");
      delete process.env.E2E_DB;
      await expect(
        caller.setSidebarTaskSource({
          projectId: fixture.projectId,
          taskId: fixture.taskId,
          source: "slack",
        }),
      ).rejects.toThrow("E2E-only endpoint");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
