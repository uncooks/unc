import { updateTaskPolicy } from "../helpers/fixtures";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import type { TestDb } from "../helpers/db";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { TASK_BRIEF_EXCERPT_MAX_LENGTH, taskEntitySchema } from "@/lib/task-state/entity";
import { agents, projects, tasks } from "@/server/db/schema";
import { applyDormancyPark } from "@/server/task-state/seams/dormancy";
import { taskRouter } from "@/server/trpc/routers/task";

function ctxFor(db: TestDb, userId: string, accountId: string) {
  const now = new Date();
  return {
    db,
    session: {
      session: {
        id: crypto.randomUUID(),
        userId,
        expiresAt: new Date(now.getTime() + 86_400_000),
        token: "test",
        createdAt: now,
        updatedAt: now,
        activeOrganizationId: accountId,
      },
      user: {
        id: userId,
        name: "test",
        email: `${userId}@test.local`,
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      },
    },
  };
}

let cleanup: (() => Promise<void>) | null = null;

afterEach(async () => {
  await cleanup?.();
  cleanup = null;
});

describe("canonical task entity reads", () => {
  it("maps a list row to the strict entity and bounds the Markdown fallback", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = async () => destroyTestDatabase(pglite);
    const fixture = await scaffoldTask(db, { withWorker: false, taskStatus: "created" });
    const brief = `# ${"😀".repeat(250)} trailing`;
    await db.update(tasks).set({ title: "", brief }).where(eq(tasks.id, fixture.taskId));

    const caller = taskRouter.createCaller(ctxFor(db, fixture.userId, fixture.accountId));
    const rows = await caller.list({
      projectId: fixture.projectId,
      includeArchived: false,
    });
    const entity = rows.find((row) => row.id === fixture.taskId);
    const direct = await caller.entity({ projectId: fixture.projectId, id: fixture.taskId });
    expect(entity).toBeDefined();
    expect(taskEntitySchema.parse(entity)).toEqual(entity);
    expect(JSON.stringify(direct)).toBe(JSON.stringify(entity));
    expect(entity?.title).toBe("");
    expect(Array.from(entity?.briefExcerpt ?? "")).toHaveLength(TASK_BRIEF_EXCERPT_MAX_LENGTH);
    expect(entity?.briefExcerpt?.startsWith("# 😀")).toBe(true);
    expect(entity).not.toHaveProperty("brief");
    expect(entity).not.toHaveProperty("state");
  });

  it("returns null for an empty fallback", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = async () => destroyTestDatabase(pglite);
    const fixture = await scaffoldTask(db, { withWorker: false, taskStatus: "created" });
    await db.update(tasks).set({ title: "", brief: "   " }).where(eq(tasks.id, fixture.taskId));
    const caller = taskRouter.createCaller(ctxFor(db, fixture.userId, fixture.accountId));

    const rows = await caller.list({ projectId: fixture.projectId });
    expect(rows.find((row) => row.id === fixture.taskId)?.briefExcerpt).toBeNull();
  });
});

describe("task.actions", () => {
  it.each(["execute", "dormant"] as const)(
    "offers no member completion for an ordinary answer in %s",
    async (phase) => {
      const { db, pglite } = await createTestDatabase();
      cleanup = async () => destroyTestDatabase(pglite);
      const fixture = await scaffoldTask(db, {
        withWorker: false,
        taskStatus: "running",
        coordinatorState: "unknown",
      });
      await db.update(projects).set({ repoUrl: null }).where(eq(projects.id, fixture.projectId));
      await updateTaskPolicy(db, fixture.taskId, {
        deliveryCode: "not_required",
        resultRequirement: "optional",
        validationEffort: "off",
      });
      const caller = taskRouter.createCaller(ctxFor(db, fixture.userId, fixture.accountId));
      const owner = { projectId: fixture.projectId, taskId: fixture.taskId };
      const action = { kind: "complete_task", ownerKind: "task", ownerId: null };
      expect((await caller.actions(owner))?.availableActions).not.toContainEqual(action);
      if (phase === "dormant") {
        const anchor = new Date();
        await db
          .update(tasks)
          .set({ dormancyStartedAt: anchor })
          .where(eq(tasks.id, fixture.taskId));
        const owners = await db.select().from(agents).where(eq(agents.taskId, fixture.taskId));
        expect(
          await applyDormancyPark(db, {
            taskId: fixture.taskId,
            anchor,
            now: anchor,
            agents: owners,
          }),
        ).toMatchObject({ parked: true });
      }
      const entity = await caller.entity({ projectId: fixture.projectId, id: fixture.taskId });
      expect(entity).toMatchObject(
        phase === "dormant" ? { phase: "assess", assessMode: "dormant" } : { phase: "execute" },
      );
      expect((await caller.actions(owner))?.availableActions).not.toContainEqual(action);
    },
  );

  it("returns exact actions fenced by the current entity version", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = async () => destroyTestDatabase(pglite);
    const fixture = await scaffoldTask(db, { withWorker: false, taskStatus: "created" });
    const [task] = await db
      .select({ version: tasks.cardChangeSeq })
      .from(tasks)
      .where(eq(tasks.id, fixture.taskId));
    const caller = taskRouter.createCaller(ctxFor(db, fixture.userId, fixture.accountId));

    const result = await caller.actions({
      projectId: fixture.projectId,
      taskId: fixture.taskId,
    });
    expect(result?.viewVersion).toBe(task?.version);
    expect(result?.availableActions).toContainEqual({
      kind: "start_task",
      ownerKind: "task",
      ownerId: null,
    });
    expect(result?.availableActions.every((action) => !("expectedRevision" in action))).toBe(true);
  });
});
