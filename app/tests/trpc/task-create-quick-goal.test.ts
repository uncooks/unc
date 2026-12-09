import { deleteSecrets, SECRET_NAMES } from "@/server/kbs/secrets-store";
import { seedProjectGitToken } from "../helpers/secrets";
/**
 * Tests for `task.createQuick`'s goal variant (Goals B1 step 5):
 *  - `kind: 'goal'` requires a goal workflow (`isGoalWorkflow: true`) and
 *    vice versa — rejected at the tRPC boundary, mirroring
 *    `resolveWorkflowList`'s read-side `isGoalWorkflow` filter
 *    (task-views.ts / tests/engine/resolve-workflow-list.test.ts).
 *  - A successful goal create: `kind='goal'`, `title`/`content` stay empty
 *    (brief-as-seed, filled later by the goalie via the normal
 *    `fill_task_details` — no goal-specific fill variant), `brief` is the
 *    seed text, and the task has no placement membership.
 */
import { describe, expect, it } from "vitest";
import { ulid } from "ulid";
import { eq } from "drizzle-orm";
import { getAuth } from "@/server/auth/auth";
import {
  projects,
  roles,
  tasks,
  taskParticipants,
  workflowRoles,
  workflows,
} from "@/server/db/schema";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { must } from "../helpers/assert";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { signUpAndCreateOrganization } from "../helpers/fixtures";

/** Seed a bare project, a coordinator role, and one workflow of each kind. */
async function scaffoldProjectWithWorkflows(
  db: TestDb,
  opts: { accountId: string; userId: string },
): Promise<{ projectId: string; regularWorkflowId: string; goalWorkflowId: string }> {
  const projectId = ulid();
  await db.insert(projects).values({
    id: projectId,
    slug: `p-${projectId.slice(0, 8)}`,
    accountId: opts.accountId,
    repoUrl: "https://github.com/o/r",
    defaultBranch: "main",
    gitProvider: "github",
  });
  await seedProjectGitToken(db, {
    accountId: opts.accountId,
    projectId,
    plaintext: "t",
  });
  const coordRoleId = ulid();
  await db.insert(roles).values({
    id: coordRoleId,
    projectId,
    name: "coordinator",
    description: "c",
    systemPrompt: "c",
    agent: { type: "claude", model: "sonnet" },
  });
  const regularWorkflowId = ulid();
  const goalWorkflowId = ulid();
  await db.insert(workflows).values([
    {
      id: regularWorkflowId,
      projectId,
      name: "Regular",
      coordinatorRoleId: coordRoleId,
      isGoalWorkflow: false,
    },
    {
      id: goalWorkflowId,
      projectId,
      name: "Goal",
      coordinatorRoleId: coordRoleId,
      isGoalWorkflow: true,
    },
  ]);
  await db.insert(workflowRoles).values([
    { workflowId: regularWorkflowId, roleId: coordRoleId },
    { workflowId: goalWorkflowId, roleId: coordRoleId },
  ]);
  return { projectId, regularWorkflowId, goalWorkflowId };
}

async function setup(email: string, handle: string) {
  const auth = await getAuth();
  const { headers, organizationId, userId } = await signUpAndCreateOrganization({
    auth,
    email,
    password: "password12345",
    handle,
    organizationHandle: `${handle}-org`,
  });
  return { headers, organizationId, userId };
}

describe("task.createQuick — goal variant", () => {
  it("derives planless Other collab tasks and rejects explicit Code in both UI writers", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId, userId } = await setup("cqc@example.com", "cqc");
      const { projectId, regularWorkflowId } = await scaffoldProjectWithWorkflows(db, {
        accountId: organizationId,
        userId,
      });
      await db
        .update(workflows)
        .set({ isCollabWorkflow: true })
        .where(eq(workflows.id, regularWorkflowId));
      await db
        .update(projects)
        .set({ repoUrl: null, defaultBranch: null, gitProvider: null })
        .where(eq(projects.id, projectId));
      await deleteSecrets(db, "project", projectId, [SECRET_NAMES.gitToken]);
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      const full = await caller.task.create({
        projectId,
        workflowId: regularWorkflowId,
        slug: "collab-full",
        title: "Collab full",
        content: "Discuss",
      });
      const quick = await caller.task.createQuick({
        projectId,
        workflowId: regularWorkflowId,
        brief: "Collab quick",
      });

      for (const task of [full, quick]) {
        expect(task).toMatchObject({
          kind: "collab",
          deliveryCode: "not_required",
          resultRequirement: "optional",
          origin: "ui",
          integrationOriginChannelKey: null,
          requirePlanApproval: false,
        });
      }

      await expect(
        caller.task.create({
          projectId,
          workflowId: regularWorkflowId,
          slug: "collab-code-full",
          title: "Collab code full",
          content: "Should reject",
          deliverable: "code",
        }),
      ).rejects.toThrow(/Collab workflows require an answer deliverable/);
      await expect(
        caller.task.createQuick({
          projectId,
          workflowId: regularWorkflowId,
          brief: "Collab code quick",
          deliverable: "code",
        }),
      ).rejects.toThrow(/Collab workflows require an answer deliverable/);
      // A given kind is exact: a workflow whose kind differs refuses the create.
      await expect(
        caller.task.createQuick({
          projectId,
          workflowId: regularWorkflowId,
          brief: "Expected regular",
          deliverable: "answer",
          kind: "regular",
        }),
      ).rejects.toThrow(/is a collab workflow, not a regular workflow/);
      const exact = await caller.task.createQuick({
        projectId,
        workflowId: regularWorkflowId,
        brief: "Expected collab",
        kind: "collab",
      });
      expect(exact).toMatchObject({ kind: "collab", requirePlanApproval: false });
      await db
        .update(workflows)
        .set({ isCollabWorkflow: false })
        .where(eq(workflows.id, regularWorkflowId));
      await expect(
        caller.task.createQuick({
          projectId,
          workflowId: regularWorkflowId,
          brief: "Expected collab again",
          deliverable: "answer",
          kind: "collab",
        }),
      ).rejects.toThrow(/is a regular workflow, not a collab workflow/);

      expect(await db.select().from(tasks).where(eq(tasks.projectId, projectId))).toHaveLength(3);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects kind:'goal' against a non-goal workflow", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId, userId } = await setup("cqg1@example.com", "cqg1");
      const { projectId, regularWorkflowId } = await scaffoldProjectWithWorkflows(db, {
        accountId: organizationId,
        userId,
      });
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      await expect(
        caller.task.createQuick({
          projectId,
          brief: "Ship the thing",
          workflowId: regularWorkflowId,
          kind: "goal",
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects kind:'regular' (default) against a goal workflow", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId, userId } = await setup("cqg2@example.com", "cqg2");
      const { projectId, goalWorkflowId } = await scaffoldProjectWithWorkflows(db, {
        accountId: organizationId,
        userId,
      });
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      await expect(
        caller.task.createQuick({
          projectId,
          brief: "Ship the thing",
          workflowId: goalWorkflowId,
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("creates a kind='goal' task with brief-as-seed, empty title/content, and no queueId", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId, userId } = await setup("cqg3@example.com", "cqg3");
      const { projectId, goalWorkflowId } = await scaffoldProjectWithWorkflows(db, {
        accountId: organizationId,
        userId,
      });
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      const task = must(
        await caller.task.createQuick({
          projectId,
          brief: "Grow weekly active users by 10%",
          workflowId: goalWorkflowId,
          kind: "goal",
        }),
        "task",
      );

      expect(task.kind).toBe("goal");
      expect(task.title).toBe("");
      expect(task.content).toBe("");
      expect(task.brief).toBe("Grow weekly active users by 10%");
      expect(task.state.phase).toBe("setup");
      expect(task).not.toHaveProperty("queueId");
      expect(
        await db
          .select({ userId: taskParticipants.userId, role: taskParticipants.role })
          .from(taskParticipants)
          .where(eq(taskParticipants.taskId, task.id)),
      ).toEqual([{ userId, role: "owner" }]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("createQuick without kind still defaults to a regular task against a regular workflow", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId, userId } = await setup("cqg4@example.com", "cqg4");
      const { projectId, regularWorkflowId } = await scaffoldProjectWithWorkflows(db, {
        accountId: organizationId,
        userId,
      });
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      const task = must(
        await caller.task.createQuick({
          projectId,
          brief: "Fix the flaky test",
          workflowId: regularWorkflowId,
        }),
        "task",
      );
      expect(task.kind).toBe("regular");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

/**
 * The other tRPC surfaces that can bind a task to a workflow. None of them
 * writes `kind`, so each has to uphold the pairing itself — `createQuick`
 * enforcing it alone left these open.
 */
describe("task.create — goal pairing", () => {
  it("rejects a goal workflow (it only ever creates kind='regular')", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId, userId } = await setup("tcg1@example.com", "tcg1");
      const { projectId, goalWorkflowId } = await scaffoldProjectWithWorkflows(db, {
        accountId: organizationId,
        userId,
      });
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      await expect(
        caller.task.create({
          projectId,
          workflowId: goalWorkflowId,
          slug: "sneaky",
          title: "Sneaky",
          content: "Do it",
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("still creates a regular task against a regular workflow", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId, userId } = await setup("tcg2@example.com", "tcg2");
      const { projectId, regularWorkflowId } = await scaffoldProjectWithWorkflows(db, {
        accountId: organizationId,
        userId,
      });
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      const task = must(
        await caller.task.create({
          projectId,
          workflowId: regularWorkflowId,
          slug: "normal",
          title: "Normal",
          content: "Do it",
        }),
        "task",
      );
      expect(task.kind).toBe("regular");
      expect(task.workflowId).toBe(regularWorkflowId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("task.setWorkflowId — goal pairing", () => {
  it("refuses to point a regular task at a goal workflow, or a goal at a regular one", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId, userId } = await setup("swf1@example.com", "swf1");
      const { projectId, regularWorkflowId, goalWorkflowId } = await scaffoldProjectWithWorkflows(
        db,
        { accountId: organizationId, userId },
      );
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      const regular = must(
        await caller.task.createQuick({
          projectId,
          brief: "Fix it",
          workflowId: regularWorkflowId,
        }),
        "regular task",
      );
      const goal = must(
        await caller.task.createQuick({
          projectId,
          brief: "Ship it",
          workflowId: goalWorkflowId,
          kind: "goal",
        }),
        "goal task",
      );

      // Re-pointing must not smuggle in the divergence createQuick blocks.
      await expect(
        caller.task.setWorkflowId({ projectId, taskId: regular.id, workflowId: goalWorkflowId }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(
        caller.task.setWorkflowId({ projectId, taskId: goal.id, workflowId: regularWorkflowId }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });

      const rows = await db.select().from(tasks).where(eq(tasks.projectId, projectId));
      const byId = new Map(rows.map((t) => [t.id, t]));
      expect(byId.get(regular.id)?.workflowId).toBe(regularWorkflowId);
      expect(byId.get(goal.id)?.workflowId).toBe(goalWorkflowId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("allows a same-kind swap", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId, userId } = await setup("swf2@example.com", "swf2");
      const { projectId, regularWorkflowId } = await scaffoldProjectWithWorkflows(db, {
        accountId: organizationId,
        userId,
      });
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      // A second regular workflow to swap onto.
      const otherWorkflowId = ulid();
      const wfRows = await db
        .select()
        .from(workflows)
        .where(eq(workflows.id, regularWorkflowId))
        .limit(1);
      await db.insert(workflows).values({
        id: otherWorkflowId,
        projectId,
        name: "Regular2",
        coordinatorRoleId: must(wfRows[0], "regular workflow").coordinatorRoleId,
        isGoalWorkflow: false,
      });

      const task = must(
        await caller.task.createQuick({
          projectId,
          brief: "Fix it",
          workflowId: regularWorkflowId,
        }),
        "task",
      );
      await caller.task.setWorkflowId({ projectId, taskId: task.id, workflowId: otherWorkflowId });

      const rows = await db.select().from(tasks).where(eq(tasks.id, task.id)).limit(1);
      expect(rows[0]?.workflowId).toBe(otherWorkflowId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
