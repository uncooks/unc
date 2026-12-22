import { updateTaskPolicy } from "../helpers/fixtures";
/**
 * The user's preferred validation effort (`users.uiPrefs.validationEffort`,
 * default `light`) lands on a task whose effort is `off` when a browser user
 * creates it with, or switches it to, a workflow with a validator. Creation
 * (`createQuick`), workflow change (`setWorkflowId`) and kind change
 * (`setTaskKind`) share `preferredValidationEffort`.
 */
import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { taskRouter } from "@/server/trpc/routers/task";
import { preferredValidationEffort } from "@/server/engine/preferred-validation-effort";
import { roles, tasks, users, workflowRoles, workflows } from "@/server/db/schema";
import type { UiPrefs } from "@/lib/ui-theme";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";

type Scaffold = Awaited<ReturnType<typeof scaffoldTask>>;

function buildCtx(db: TestDb, s: Scaffold) {
  return {
    db,
    session: {
      session: {
        id: "sess-test",
        userId: s.userId,
        expiresAt: new Date(Date.now() + 86400_000),
        token: "test",
        createdAt: new Date(),
        updatedAt: new Date(),
        activeOrganizationId: s.accountId,
      },
      user: {
        id: s.userId,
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

async function taskRow(db: TestDb, taskId: string) {
  const [row] = await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
  return row;
}

async function setPrefs(db: TestDb, userId: string, prefs: UiPrefs): Promise<void> {
  await db.update(users).set({ uiPrefs: prefs }).where(eq(users.id, userId));
}

/** A regular workflow whose only participant is a fresh validator role. */
async function insertWorkflow(
  db: TestDb,
  s: Scaffold,
  opts: { validator: boolean; goal?: boolean; position?: number },
): Promise<string> {
  const workflowId = ulid();
  await db.insert(workflows).values({
    id: workflowId,
    projectId: s.projectId,
    name: `wf-${workflowId.slice(-6)}`,
    coordinatorRoleId: s.coordinatorRoleId,
    isGoalWorkflow: opts.goal ?? false,
    ...(opts.position !== undefined ? { position: opts.position } : {}),
  });
  if (opts.validator) {
    const roleId = ulid();
    await db.insert(roles).values({
      id: roleId,
      projectId: s.projectId,
      name: `validator-${roleId.slice(-6)}`,
      description: "v",
      systemPrompt: "v",
      agent: { type: "claude", model: "sonnet" },
      isValidator: true,
    });
    await db.insert(workflowRoles).values({ workflowId, roleId });
  }
  return workflowId;
}

async function withDb(fn: (db: TestDb) => Promise<void>): Promise<void> {
  const { db, pglite } = await createTestDatabase();
  try {
    await fn(db);
  } finally {
    await destroyTestDatabase(pglite);
  }
}

describe("preferred validation effort", () => {
  describe("setWorkflowId", () => {
    it("writes the default preference and clears a stored re-verification cutoff", async () => {
      await withDb(async (db) => {
        const s = await scaffoldTask(db, { taskStatus: "created", withWorker: false });
        await db
          .update(tasks)
          .set({ automaticReverificationCutoffValidationNumber: 7 })
          .where(eq(tasks.id, s.taskId));
        const workflowId = await insertWorkflow(db, s, { validator: true });

        await taskRouter
          .createCaller(buildCtx(db, s))
          .setWorkflowId({ projectId: s.projectId, taskId: s.taskId, workflowId });

        const row = await taskRow(db, s.taskId);
        expect(row?.workflowId).toBe(workflowId);
        expect(row?.validationEffort).toBe("light");
        expect(row?.automaticReverificationCutoffValidationNumber).toBeNull();
      });
    });

    it("uses the stored preference", async () => {
      await withDb(async (db) => {
        const s = await scaffoldTask(db, { taskStatus: "created", withWorker: false });
        await setPrefs(db, s.userId, { validationEffort: "full" });
        const workflowId = await insertWorkflow(db, s, { validator: true });

        await taskRouter
          .createCaller(buildCtx(db, s))
          .setWorkflowId({ projectId: s.projectId, taskId: s.taskId, workflowId });

        expect((await taskRow(db, s.taskId))?.validationEffort).toBe("full");
      });
    });

    it("leaves effort off when the preference is off or the workflow has no validator", async () => {
      await withDb(async (db) => {
        const s = await scaffoldTask(db, { taskStatus: "created", withWorker: false });
        const caller = taskRouter.createCaller(buildCtx(db, s));

        const plain = await insertWorkflow(db, s, { validator: false });
        await caller.setWorkflowId({ projectId: s.projectId, taskId: s.taskId, workflowId: plain });
        expect((await taskRow(db, s.taskId))?.validationEffort).toBe("off");

        await setPrefs(db, s.userId, { validationEffort: "off" });
        const validated = await insertWorkflow(db, s, { validator: true });
        await caller.setWorkflowId({
          projectId: s.projectId,
          taskId: s.taskId,
          workflowId: validated,
        });
        expect((await taskRow(db, s.taskId))?.validationEffort).toBe("off");
      });
    });

    it("keeps an effort the task already has, and its cutoff", async () => {
      await withDb(async (db) => {
        const s = await scaffoldTask(db, { taskStatus: "created", withWorker: false });
        await setPrefs(db, s.userId, { validationEffort: "full" });
        await db
          .update(tasks)
          .set({ validationEffort: "medium", automaticReverificationCutoffValidationNumber: 3 })
          .where(eq(tasks.id, s.taskId));
        const workflowId = await insertWorkflow(db, s, { validator: true });

        await taskRouter
          .createCaller(buildCtx(db, s))
          .setWorkflowId({ projectId: s.projectId, taskId: s.taskId, workflowId });

        const row = await taskRow(db, s.taskId);
        expect(row?.validationEffort).toBe("medium");
        expect(row?.automaticReverificationCutoffValidationNumber).toBe(3);
      });
    });

    it("writes the preference onto an Other task", async () => {
      await withDb(async (db) => {
        const s = await scaffoldTask(db, { taskStatus: "created", withWorker: false });
        await setPrefs(db, s.userId, { validationEffort: "full" });
        await updateTaskPolicy(db, s.taskId, {
          deliveryCode: "not_required",
          resultRequirement: "optional",
        });
        const workflowId = await insertWorkflow(db, s, { validator: true });

        await taskRouter
          .createCaller(buildCtx(db, s))
          .setWorkflowId({ projectId: s.projectId, taskId: s.taskId, workflowId });

        expect((await taskRow(db, s.taskId))?.validationEffort).toBe("full");
      });
    });

    it.each(["not_required", "required"] as const)(
      "leaves a Manager task off (deliveryCode %s)",
      async (deliveryCode) => {
        await withDb(async (db) => {
          const s = await scaffoldTask(db, { taskStatus: "created", withWorker: false });
          await setPrefs(db, s.userId, { validationEffort: "full" });
          await updateTaskPolicy(db, s.taskId, {
            kind: "manager",
            deliveryCode,
            resultRequirement: "optional",
          });
          expect(
            await preferredValidationEffort(db, {
              userId: s.userId,
              taskId: s.taskId,
              kind: "manager",
              deliveryCode,
              currentEffort: "off",
              workflowId: await insertWorkflow(db, s, { validator: true }),
            }),
          ).toBeNull();
        });
      },
    );
  });

  describe("setTaskKind", () => {
    it("writes the preference when a goal task becomes regular on a validator workflow", async () => {
      await withDb(async (db) => {
        const s = await scaffoldTask(db, { taskStatus: "created", withWorker: false });
        await setPrefs(db, s.userId, { validationEffort: "medium" });
        const regular = await insertWorkflow(db, s, { validator: true });
        const goal = await insertWorkflow(db, s, { validator: false, goal: true });
        await updateTaskPolicy(db, s.taskId, {
          kind: "goal",
          workflowId: goal,
          automaticReverificationCutoffValidationNumber: 2,
        });
        // Archived, so `regular` is the only candidate `setTaskKind` can pick.
        await db
          .update(workflows)
          .set({ deletedAt: new Date() })
          .where(eq(workflows.id, s.workflowId));

        await taskRouter.createCaller(buildCtx(db, s)).setTaskKind({
          projectId: s.projectId,
          taskId: s.taskId,
          kind: "regular",
          expectedCardChangeSeq: (await taskRow(db, s.taskId))?.cardChangeSeq ?? undefined,
        });

        const row = await taskRow(db, s.taskId);
        expect(row?.kind).toBe("regular");
        expect(row?.workflowId).toBe(regular);
        expect(row?.validationEffort).toBe("medium");
        expect(row?.automaticReverificationCutoffValidationNumber).toBeNull();
      });
    });

    it("keeps an off effort when only the product changes on the same workflow", async () => {
      await withDb(async (db) => {
        const s = await scaffoldTask(db, { taskStatus: "created", withWorker: false });
        await setPrefs(db, s.userId, { validationEffort: "medium" });
        const workflowId = await insertWorkflow(db, s, { validator: true });
        await updateTaskPolicy(db, s.taskId, { workflowId, validationEffort: "off" });
        const caller = taskRouter.createCaller(buildCtx(db, s));
        const { id } = await caller.createQuick({
          projectId: s.projectId,
          brief: "Do the thing",
          workflowId,
        });
        await updateTaskPolicy(db, id, { validationEffort: "off" });

        await caller.setTaskKind({
          projectId: s.projectId,
          taskId: id,
          kind: "regular",
          workflowId,
          deliverable: "answer",
          expectedCardChangeSeq: (await taskRow(db, id))?.cardChangeSeq ?? undefined,
        });

        const row = await taskRow(db, id);
        expect(row?.deliveryCode).toBe("not_required");
        expect(row?.workflowId).toBe(workflowId);
        expect(row?.validationEffort).toBe("off");
      });
    });
  });

  describe("createQuick", () => {
    it("creates a code task with the preference on a validator workflow", async () => {
      await withDb(async (db) => {
        const s = await scaffoldTask(db, { taskStatus: "created", withWorker: false });
        const workflowId = await insertWorkflow(db, s, { validator: true });
        const created = await taskRouter
          .createCaller(buildCtx(db, s))
          .createQuick({ projectId: s.projectId, brief: "Do the thing", workflowId });

        expect((await taskRow(db, created.id))?.validationEffort).toBe("light");
      });
    });

    it("creates with the preference on a workflow with two validators and a default", async () => {
      await withDb(async (db) => {
        const s = await scaffoldTask(db, { taskStatus: "created", withWorker: false });
        const workflowId = await insertWorkflow(db, s, { validator: true });
        const [first] = await db
          .select({ roleId: workflowRoles.roleId })
          .from(workflowRoles)
          .where(eq(workflowRoles.workflowId, workflowId));
        const secondId = ulid();
        await db.insert(roles).values({
          id: secondId,
          projectId: s.projectId,
          name: `validator-${secondId.slice(-6)}`,
          description: "v",
          systemPrompt: "v",
          agent: { type: "claude", model: "sonnet" },
          isValidator: true,
        });
        await db.insert(workflowRoles).values({ workflowId, roleId: secondId });
        await db
          .update(workflows)
          .set({ defaultValidatorRoleId: first?.roleId ?? null })
          .where(eq(workflows.id, workflowId));

        const created = await taskRouter
          .createCaller(buildCtx(db, s))
          .createQuick({ projectId: s.projectId, brief: "Do the thing", workflowId });

        expect((await taskRow(db, created.id))?.validationEffort).toBe("light");
      });
    });

    it("creates off without a validator or with the preference off, and applies it to an Other task", async () => {
      await withDb(async (db) => {
        const s = await scaffoldTask(db, { taskStatus: "created", withWorker: false });
        const caller = taskRouter.createCaller(buildCtx(db, s));
        const plain = await insertWorkflow(db, s, { validator: false });
        const validated = await insertWorkflow(db, s, { validator: true });

        const noValidator = await caller.createQuick({
          projectId: s.projectId,
          brief: "No validator",
          workflowId: plain,
        });
        expect((await taskRow(db, noValidator.id))?.validationEffort).toBe("off");

        await setPrefs(db, s.userId, { validationEffort: "medium" });
        const answer = await caller.createQuick({
          projectId: s.projectId,
          brief: "An answer",
          workflowId: validated,
          deliverable: "answer",
        });
        expect((await taskRow(db, answer.id))?.validationEffort).toBe("medium");

        await setPrefs(db, s.userId, { validationEffort: "off" });
        const prefOff = await caller.createQuick({
          projectId: s.projectId,
          brief: "Pref off",
          workflowId: validated,
        });
        expect((await taskRow(db, prefOff.id))?.validationEffort).toBe("off");
      });
    });
  });
});
