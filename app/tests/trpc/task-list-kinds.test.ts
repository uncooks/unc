import { proveTask } from "@/server/engine/diff-snapshots/read";
import { must } from "../helpers/assert";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
/**
 * Tests for `task.list`'s `kinds` scoping — callers name the task kinds they
 * want (default `["regular","goal","collab"]`), each sidebar mode-rail pane
 * asking for its own set. Manager rows additionally require viewer ownership.
 */
import { describe, expect, it } from "vitest";
import { taskRouter } from "@/server/trpc/routers/task";
import { members, tasks } from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";
import type { TestDb } from "../helpers/db";

async function createListedTask(
  db: TestDb,
  task: Omit<typeof tasks.$inferInsert, "executionPolicy">,
  status: "created" | "completed" = "created",
): Promise<void> {
  await createTaskWithLifecycle(db, {
    task: withTaskExecutionPolicy({
      ...task,
      deliveryCode: task.deliveryCode ?? "required",
      resultRequirement:
        task.resultRequirement ?? (task.kind === "collab" ? "optional" : "required"),
    }),
    commandId: `test:task-list-kinds:${task.id}`,
    ingress: "browser",

    receipt: {
      scope: "project",
      scopeId: {
        ...task,
        deliveryCode: task.deliveryCode ?? "required",
        resultRequirement:
          task.resultRequirement ?? (task.kind === "collab" ? "optional" : "required"),
      }.projectId,
    },
  });
  if (status === "completed") {
    await installLegacyTaskStatusPreset(db, task.id, status);
  }
}

function ctxFor(db: TestDb, userId: string, accountId: string) {
  return {
    db,
    session: {
      session: {
        id: "sess-test",
        userId,
        expiresAt: new Date(Date.now() + 86_400_000),
        token: "test",
        createdAt: new Date(),
        updatedAt: new Date(),
        activeOrganizationId: accountId,
      },
      user: {
        id: userId,
        name: "testuser",
        email: "test@test.local",
        emailVerified: true,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    },
  };
}

describe("task.list — kinds scoping", () => {
  it("keeps two owner manager tasks private across lists, slices, mutations and recovery; hides PAT hosts", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const a = await scaffoldTask(db, { taskNumber: 1 });
      const b = await scaffoldTask(db);
      await db.insert(members).values({
        id: crypto.randomUUID(),
        userId: b.userId,
        organizationId: a.accountId,
        role: "member",
        createdAt: new Date(),
      });
      const ids: string[] = [];
      for (const number of [2, 3, 4]) {
        const id = crypto.randomUUID();
        ids.push(id);
        await createListedTask(db, {
          id,
          projectId: a.projectId,
          number,
          slug: `private-${number}`,
          title: "private",
          content: "",
          kind: "manager",
          workflowId: number === 4 ? null : a.workflowId,
          createdBy: a.userId,
          source: "webhook",
        });
      }
      const owner = taskRouter.createCaller(ctxFor(db, a.userId, a.accountId));
      const other = taskRouter.createCaller(ctxFor(db, b.userId, a.accountId));
      const input = { projectId: a.projectId, kinds: ["manager"] as const };
      expect(
        (await owner.list({ ...input, kinds: [...input.kinds] })).map((r) => r.id).sort(),
      ).toEqual(ids.slice(0, 2).sort());
      expect(await other.list({ ...input, kinds: [...input.kinds] })).toEqual([]);
      expect((await owner.sidebarSources({ projectId: a.projectId })).sources).toContain("webhook");
      expect((await other.sidebarSources({ projectId: a.projectId })).sources).not.toContain(
        "webhook",
      );
      for (const id of ids) {
        await expect(
          proveTask(db, b.userId, { projectId: a.projectId, taskId: id }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
        expect(await other.get({ projectId: a.projectId, id })).toBeNull();
        expect(await other.entity({ projectId: a.projectId, id })).toBeNull();
        await expect(other.snapshot({ projectId: a.projectId, taskId: id })).rejects.toMatchObject({
          code: "NOT_FOUND",
        });
        await expect(other.planSlice({ projectId: a.projectId, taskId: id })).rejects.toMatchObject(
          { code: "NOT_FOUND" },
        );
        await expect(
          other.update({ projectId: a.projectId, taskId: id, title: "stolen" }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
      }
      expect(await owner.get({ projectId: a.projectId, id: must(ids[2], "PAT host") })).toBeNull();
      expect(
        (await owner.get({ projectId: a.projectId, id: must(ids[0], "manager task") }))?.id,
      ).toBe(ids[0]);
      expect(
        (await other.listCardChanges({ projectId: a.projectId, afterCursor: 0 })).items.some((r) =>
          ids.includes(r.id),
        ),
      ).toBe(false);
      expect(
        (await owner.listCardChanges({ projectId: a.projectId, afterCursor: 0 })).items.filter(
          (r) => ids.includes(r.id),
        ),
      ).toHaveLength(2);
      for (const id of ids.slice(0, 2)) await installLegacyTaskStatusPreset(db, id, "completed");
      expect(
        (await owner.listDone({ ...input, kinds: [...input.kinds] })).map((r) => r.id).sort(),
      ).toEqual(ids.slice(0, 2).sort());
      expect(await other.listDone({ ...input, kinds: [...input.kinds] })).toEqual([]);
      expect(
        await owner.countDone({ ...input, kinds: [...input.kinds], participantUserId: b.userId }),
      ).toMatchObject({ total: 2, scoped: 0 });
      expect(await other.countDone({ ...input, kinds: [...input.kinds] })).toMatchObject({
        total: 0,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("includes webhook-source tasks by their regular workflow kind", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "running", taskNumber: 1, taskSlug: "t-1" });
      const webhookTaskId = crypto.randomUUID();
      await createListedTask(db, {
        id: webhookTaskId,
        projectId: s.projectId,
        number: 2,
        workflowId: s.workflowId,
        kind: "regular",
        slug: "t-2",
        title: "webhook task",
        source: "webhook",
        content: "c",
        requirePlanApproval: false,
        createdBy: s.userId,
      });

      const caller = taskRouter.createCaller(ctxFor(db, s.userId, s.accountId));
      const rows = await caller.list({ projectId: s.projectId });

      expect(rows.some((r) => r.id === s.taskId)).toBe(true);
      expect(rows.some((r) => r.id === webhookTaskId)).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("includes webhook-source tasks in an explicit regular-kind filter", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "running", taskNumber: 1, taskSlug: "t-1" });
      const webhookTaskId = crypto.randomUUID();
      await createListedTask(db, {
        id: webhookTaskId,
        projectId: s.projectId,
        number: 2,
        workflowId: s.workflowId,
        kind: "regular",
        slug: "t-2",
        title: "webhook task",
        source: "webhook",
        content: "c",
        requirePlanApproval: false,
        createdBy: s.userId,
      });

      const caller = taskRouter.createCaller(ctxFor(db, s.userId, s.accountId));
      const rows = await caller.list({ projectId: s.projectId, kinds: ["regular", "goal"] });

      expect(rows.some((r) => r.id === s.taskId)).toBe(true);
      expect(rows.some((r) => r.id === webhookTaskId)).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("surfaces kind='goal' tasks by default but never leaks kind='manager'", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "running", taskNumber: 1, taskSlug: "t-1" });
      const goalTaskId = crypto.randomUUID();
      await createListedTask(db, {
        id: goalTaskId,
        projectId: s.projectId,
        number: 3,
        kind: "goal",
        slug: "t-3",
        title: "goal task",
        content: "",
        baseBranch: "goal/3",
        createdBy: s.userId,
      });
      const managerTaskId = crypto.randomUUID();
      await createListedTask(db, {
        id: managerTaskId,
        projectId: s.projectId,
        number: 4,
        kind: "manager",
        slug: "t-4",
        title: "manager task",
        content: "",
        createdBy: s.userId,
      });

      const caller = taskRouter.createCaller(ctxFor(db, s.userId, s.accountId));
      // Goal tasks are in the default kinds set — they head their own card in the
      // Goals pane regardless of whether a child is running.
      const rows = await caller.list({ projectId: s.projectId });
      expect(rows.some((r) => r.id === goalTaskId)).toBe(true);
      expect(rows.some((r) => r.id === managerTaskId)).toBe(false);

      // Widening the kinds doesn't change either verdict — and `manager` can't even
      // be asked for.
      const widened = await caller.list({
        projectId: s.projectId,
        kinds: ["regular", "goal"],
      });
      expect(widened.some((r) => r.id === goalTaskId)).toBe(true);
      expect(widened.some((r) => r.id === managerTaskId)).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("hides an archived (completed) goal unless includeArchived is set", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "running", taskNumber: 1, taskSlug: "t-1" });
      const goalTaskId = crypto.randomUUID();
      await createListedTask(
        db,
        {
          id: goalTaskId,
          projectId: s.projectId,
          number: 3,
          kind: "goal",
          slug: "t-3",
          title: "goal task",
          content: "",
          baseBranch: "goal/3",
          createdBy: s.userId,
        },
        "completed",
      );

      const caller = taskRouter.createCaller(ctxFor(db, s.userId, s.accountId));
      const defaultRows = await caller.list({ projectId: s.projectId });
      expect(defaultRows.some((r) => r.id === goalTaskId)).toBe(false);

      const withArchived = await caller.list({ projectId: s.projectId, includeArchived: true });
      expect(withArchived.some((r) => r.id === goalTaskId)).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("an archived webhook-source task requires includeArchived independently of its regular kind", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "running", taskNumber: 1, taskSlug: "t-1" });
      const webhookTaskId = crypto.randomUUID();
      await createListedTask(
        db,
        {
          id: webhookTaskId,
          projectId: s.projectId,
          number: 2,
          workflowId: s.workflowId,
          kind: "regular",
          slug: "t-2",
          title: "webhook task",
          source: "webhook",
          content: "c",
          requirePlanApproval: false,
          createdBy: s.userId,
        },
        "completed",
      );

      const caller = taskRouter.createCaller(ctxFor(db, s.userId, s.accountId));
      const regularOnly = await caller.list({ projectId: s.projectId, kinds: ["regular"] });
      expect(regularOnly.some((r) => r.id === webhookTaskId)).toBe(false);

      const withBoth = await caller.list({
        projectId: s.projectId,
        kinds: ["regular"],
        includeArchived: true,
      });
      expect(withBoth.some((r) => r.id === webhookTaskId)).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
