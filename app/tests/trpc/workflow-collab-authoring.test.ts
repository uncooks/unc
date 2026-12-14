import { createTestRuntime } from "../helpers/runtime-fixtures";
import { seedTaskOwners } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { encryptSlackInstallationSecrets } from "@/server/app-secrets";
import { describe, expect, it } from "vitest";
import { ulid } from "ulid";
import { eq } from "drizzle-orm";
import {
  accountIntegrations,
  projectIntegrations,
  projectLinks,
  projects,
  slackInstallationSecrets,
  slackProjectBindingSettings,
  tasks,
  workflows,
} from "@/server/db/schema";
import { childConfigKey } from "@/lib/child-workflow-keys";
import { workflowRouter } from "@/server/trpc/routers/workflow";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";

describe("workflow collab identity authoring", () => {
  it("rejects goal+collab at the database and tRPC boundaries", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      await expect(
        db.insert(workflows).values({
          id: ulid(),
          projectId: s.projectId,
          name: "Impossible",
          coordinatorRoleId: s.coordinatorRoleId,
          isGoalWorkflow: true,
          isCollabWorkflow: true,
        }),
      ).rejects.toThrow();

      const caller = workflowRouter.createCaller({
        db,
        session: { user: { id: s.userId }, session: {} },
      } as never);
      await expect(
        caller.create({
          projectId: s.projectId,
          name: "also-impossible",
          coordinatorRoleId: s.coordinatorRoleId,
          isGoalWorkflow: true,
          isCollabWorkflow: true,
        }),
      ).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: "A workflow cannot be both a goal workflow and a collab workflow",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("blocks incompatible identity flips and permits an unused standard workflow to become collab", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const caller = workflowRouter.createCaller({
        db,
        session: { user: { id: s.userId }, session: {} },
      } as never);

      await expect(
        caller.update({
          projectId: s.projectId,
          id: s.workflowId,
          isCollabWorkflow: true,
        }),
      ).rejects.toThrow(
        "1 incompatible task is already using this workflow — create a separate collab workflow instead",
      );

      const unused = await caller.create({
        projectId: s.projectId,
        name: "Facilitation",
        coordinatorRoleId: s.coordinatorRoleId,
        isCollabWorkflow: true,
      });
      expect(unused?.isCollabWorkflow).toBe(true);
      expect(unused?.isGoalWorkflow).toBe(false);

      const standard = await caller.update({
        projectId: s.projectId,
        id: unused?.id ?? "",
        isCollabWorkflow: false,
      });
      expect(standard?.isCollabWorkflow).toBe(false);
      const collabAgain = await caller.update({
        projectId: s.projectId,
        id: unused?.id ?? "",
        isCollabWorkflow: true,
      });
      expect(collabAgain?.isCollabWorkflow).toBe(true);

      await expect(
        caller.update({
          projectId: s.projectId,
          id: unused?.id ?? "",
          isGoalWorkflow: true,
        }),
      ).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: "A workflow cannot be both a goal workflow and a collab workflow",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps an unbound workflow free while reporting Slack and goal-policy blockers", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const caller = workflowRouter.createCaller({
        db,
        session: { user: { id: s.userId }, session: {} },
      } as never);

      const slackWorkflowId = ulid();
      const policyWorkflowId = ulid();
      const unboundWorkflowId = ulid();
      await db.insert(workflows).values([
        {
          id: slackWorkflowId,
          projectId: s.projectId,
          name: "Slack standard",
          coordinatorRoleId: s.coordinatorRoleId,
        },
        {
          id: policyWorkflowId,
          projectId: s.projectId,
          name: "Goal child standard",
          coordinatorRoleId: s.coordinatorRoleId,
        },
        {
          id: unboundWorkflowId,
          projectId: s.projectId,
          name: "Unbound standard",
          coordinatorRoleId: s.coordinatorRoleId,
        },
      ]);
      const runtimeId = ulid();
      await createTestRuntime(db, {
        id: runtimeId,
        accountId: s.accountId,
        name: "Slack",
      });
      const accountIntegrationId = ulid();
      await db.insert(accountIntegrations).values({
        id: accountIntegrationId,
        accountId: s.accountId,
        provider: "slack",
        displayName: "T_BLOCK",
        createdBy: s.userId,
      });
      await db.insert(slackInstallationSecrets).values({
        accountIntegrationId,
        accountId: s.accountId,
        provider: "slack",
        externalWorkspaceId: "T_BLOCK",
        ...encryptSlackInstallationSecrets(accountIntegrationId, "xoxb-test", "secret"),
        botUserId: "U_BOT",
        selfServeClaimEnabled: true,
      });
      const bindingId = ulid();
      await db.insert(projectIntegrations).values({
        id: bindingId,
        accountId: s.accountId,
        accountIntegrationId,
        projectId: s.projectId,
        runtimeId,
        workflowId: slackWorkflowId,
        createdBy: s.userId,
      });
      await db.insert(slackProjectBindingSettings).values({
        projectIntegrationId: bindingId,
        projectId: s.projectId,
        taskNotificationsEnabled: true,
        rosterScanState: "pending",
        rosterScanTruncated: false,
        rosterWarningsOverflow: 0,
        rosterWarnings: [],
      });
      await db.insert(tasks).values(
        withTaskExecutionPolicy({
          id: ulid(),
          projectId: s.projectId,
          number: 2,
          kind: "goal",
          slug: "goal-policy",
          title: "Goal policy",
          content: "",
          workerAgentOverrides: {
            [childConfigKey(policyWorkflowId, s.coordinatorRoleId)]: {
              type: "claude",
              model: "sonnet",
            },
          },
          createdBy: s.userId,
        }),
      );
      await seedTaskOwners(db);

      await expect(
        caller.update({
          projectId: s.projectId,
          id: slackWorkflowId,
          isGoalWorkflow: true,
        }),
      ).rejects.toThrow(
        "1 Slack integration depends on this conversation-capable workflow — create a separate goal workflow instead",
      );
      await expect(
        caller.update({
          projectId: s.projectId,
          id: unboundWorkflowId,
          isCollabWorkflow: true,
        }),
      ).resolves.toMatchObject({ isCollabWorkflow: true });
      await expect(
        caller.update({
          projectId: s.projectId,
          id: policyWorkflowId,
          isCollabWorkflow: true,
        }),
      ).rejects.toThrow(
        "1 child workflow policy references this workflow — create a separate collab workflow instead",
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("protected Manager identity", () => {
  it("blocks identity flips a current collab child policy would stop matching", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const t = await scaffoldTask(db, {
        accountId: s.accountId,
        userId: s.userId,
        withWorker: false,
        taskNumber: 1,
      });
      const caller = workflowRouter.createCaller({
        db,
        session: { user: { id: s.userId }, session: {} },
      } as never);
      const linkedWf = ulid();
      const repoLessWf = ulid();
      const ownWf = ulid();
      await db.insert(workflows).values([
        {
          id: linkedWf,
          projectId: t.projectId,
          name: "Linked",
          coordinatorRoleId: t.coordinatorRoleId,
        },
        {
          id: repoLessWf,
          projectId: t.projectId,
          name: "Repo-less",
          coordinatorRoleId: t.coordinatorRoleId,
        },
        { id: ownWf, projectId: s.projectId, name: "Own", coordinatorRoleId: s.coordinatorRoleId },
      ]);
      const cfg = { type: "claude" as const, model: "sonnet" };
      await db.insert(tasks).values(
        withTaskExecutionPolicy({
          id: ulid(),
          projectId: s.projectId,
          number: 2,
          kind: "collab",
          slug: "collab-policy",
          title: "Collab policy",
          content: "",
          workerAgentOverrides: {
            [childConfigKey(linkedWf, t.coordinatorRoleId)]: cfg,
            [childConfigKey(repoLessWf, t.coordinatorRoleId)]: cfg,
            [childConfigKey(ownWf, s.coordinatorRoleId)]: cfg,
          },
          createdBy: s.userId,
        }),
      );
      await seedTaskOwners(db);
      const flip = (
        projectId: string,
        id: string,
        patch: { isGoalWorkflow?: boolean; isCollabWorkflow?: boolean },
      ) => caller.update({ projectId, id, ...patch });

      // A collab may run goal children where the project has a repository.
      await expect(flip(s.projectId, ownWf, { isGoalWorkflow: true })).resolves.toMatchObject({
        isGoalWorkflow: true,
      });
      // Not linked: the key no longer applies, so it blocks nothing.
      await expect(flip(t.projectId, linkedWf, { isCollabWorkflow: true })).resolves.toMatchObject({
        isCollabWorkflow: true,
      });
      await flip(t.projectId, linkedWf, { isCollabWorkflow: false });
      await db.insert(projectLinks).values({
        id: ulid(),
        accountId: s.accountId,
        sourceProjectId: s.projectId,
        targetProjectId: t.projectId,
      });
      await expect(flip(t.projectId, linkedWf, { isCollabWorkflow: true })).rejects.toThrow(
        "1 child workflow policy references this workflow",
      );
      await db
        .update(projects)
        .set({ repoUrl: null, defaultBranch: null, gitProvider: null })
        .where(eq(projects.id, t.projectId));
      await expect(flip(t.projectId, repoLessWf, { isGoalWorkflow: true })).rejects.toThrow(
        "1 child workflow policy references this workflow",
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("maps manager identity and separates manager tasks from PAT hosts", async () => {
    const {
      resolveTaskKindForWorkflow,
      isTaskKindCompatibleWithWorkflow,
      assertWorkflowKindFlags,
    } = await import("@/server/engine/workflow-kind");
    const { isManagerTask, isPatHost } = await import("@/lib/manager-task");
    const flags = { isGoalWorkflow: false, isCollabWorkflow: false, isManagerWorkflow: true };
    expect(resolveTaskKindForWorkflow(flags)).toBe("manager");
    expect(isTaskKindCompatibleWithWorkflow("manager", flags)).toBe(true);
    expect(isTaskKindCompatibleWithWorkflow("regular", flags)).toBe(false);
    expect(() => {
      assertWorkflowKindFlags({ ...flags, isGoalWorkflow: true });
    }).toThrow();
    expect(() => {
      assertWorkflowKindFlags({ ...flags, isCollabWorkflow: true });
    }).toThrow();
    expect(isManagerTask({ kind: "manager", workflowId: "wf" })).toBe(true);
    expect(isManagerTask({ kind: "manager", workflowId: null })).toBe(false);
    expect(isPatHost({ kind: "manager", workflowId: null })).toBe(true);
    expect(isPatHost({ kind: "regular", workflowId: null })).toBe(false);
  });

  it("protects CRUD and general task admission, synchronizes roles and enforces constraints", async () => {
    const { seedManagerWorkflow, setProjectManagerRole } =
      await import("@/server/engine/manager-workflow");
    const { taskRouter } = await import("@/server/trpc/routers/task");
    const { forgeAutomationChoiceErrors } = await import("@/server/integrations/forge/automation");
    const { roles } = await import("@/server/db/schema");
    const { eq } = await import("drizzle-orm");
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const id = await db.transaction((tx) => seedManagerWorkflow(tx, s.projectId));
      expect(await db.transaction((tx) => seedManagerWorkflow(tx, s.projectId))).toBe(id);
      const ctx = { db, session: { user: { id: s.userId }, session: {} } } as never;
      const caller = workflowRouter.createCaller(ctx);
      for (const input of [
        { name: "Renamed" },
        { isGoalWorkflow: true },
        { isCollabWorkflow: true },
        { roleIds: [s.coordinatorRoleId] },
      ])
        await expect(caller.update({ projectId: s.projectId, id, ...input })).rejects.toThrow(
          "Manager workflow is protected",
        );
      await expect(caller.delete({ projectId: s.projectId, id })).rejects.toThrow(
        "Manager workflow is protected",
      );
      expect(
        (await caller.list({ projectId: s.projectId, includeDeleted: true })).some(
          (wf) => wf.id === id,
        ),
      ).toBe(false);
      expect((await caller.get({ projectId: s.projectId, id }))?.isManagerWorkflow).toBe(true);
      const taskCaller = taskRouter.createCaller(ctx);
      await expect(
        taskCaller.create({
          projectId: s.projectId,
          workflowId: id,
          slug: "manager-attempt",
          title: "x",
          content: "x",
        }),
      ).rejects.toThrow("Manager workflow is protected");
      await expect(
        taskCaller.createQuick({ projectId: s.projectId, workflowId: id, brief: "x" }),
      ).rejects.toThrow("Manager workflow is protected");
      const reasons = await forgeAutomationChoiceErrors(db, s.projectId, {
        runtimeId: "missing",
        implementWorkflowId: id,
        converseWorkflowId: id,
        runAsUserId: s.userId,
        provider: "github",
        connectionKey: "test",
        host: "github.com",
        repositoryId: "1",
      });
      expect(reasons.implementWorkflow).toContain("wrong kind");
      expect(reasons.converseWorkflow).toContain("wrong kind");
      for (const [number, workflowId] of [
        [80, null],
        [81, id],
        [82, id],
      ] as const) {
        await db.insert(tasks).values(
          withTaskExecutionPolicy({
            id: ulid(),
            projectId: s.projectId,
            number,
            workflowId,
            kind: "manager",
            slug: `manager-${String(number)}`,
            title: "",
            content: "",
            createdBy: s.userId,
          }),
        );
      }
      await expect(
        db.insert(tasks).values(
          withTaskExecutionPolicy({
            id: ulid(),
            projectId: s.projectId,
            number: 83,
            workflowId: null,
            kind: "manager",
            slug: "duplicate-host",
            title: "",
            content: "",
            createdBy: s.userId,
          }),
        ),
      ).rejects.toThrow();
      const roleId = ulid();
      await db.insert(roles).values({
        id: roleId,
        projectId: s.projectId,
        name: "New manager",
        description: "",
        systemPrompt: "",
        agent: { type: "claude", model: "sonnet" },
      });
      await db.transaction((tx) => setProjectManagerRole(tx, s.projectId, roleId));
      expect(
        (await db.select().from(workflows).where(eq(workflows.id, id)))[0]?.coordinatorRoleId,
      ).toBe(roleId);
      await expect(
        db.insert(workflows).values({
          id: ulid(),
          projectId: s.projectId,
          name: "Second manager",
          coordinatorRoleId: roleId,
          isManagerWorkflow: true,
        }),
      ).rejects.toThrow();
      await expect(
        db.update(workflows).set({ isCollabWorkflow: true }).where(eq(workflows.id, id)),
      ).rejects.toThrow();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses the Manager role as coordinator or participant of a non-Manager workflow", async () => {
    const { roles, workflowRoles } = await import("@/server/db/schema");
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const managerRoleId = ulid();
      await db.insert(roles).values({
        id: managerRoleId,
        projectId: s.projectId,
        name: "Manager",
        description: "Manager",
        systemPrompt: "",
        agent: { type: "claude", model: "opus" },
      });
      await db.update(projects).set({ managerRoleId }).where(eq(projects.id, s.projectId));
      const caller = workflowRouter.createCaller({
        db,
        session: { user: { id: s.userId }, session: {} },
      } as never);
      const refusal = {
        code: "BAD_REQUEST",
        message: "The Manager role can only coordinate the Manager workflow",
      };
      const before = await db.select().from(workflows).orderBy(workflows.id);
      await expect(
        caller.create({ projectId: s.projectId, name: "led", coordinatorRoleId: managerRoleId }),
      ).rejects.toMatchObject(refusal);
      await expect(
        caller.create({
          projectId: s.projectId,
          name: "joined",
          coordinatorRoleId: s.coordinatorRoleId,
          roleIds: [managerRoleId],
        }),
      ).rejects.toMatchObject(refusal);
      await expect(
        caller.update({
          projectId: s.projectId,
          id: s.workflowId,
          coordinatorRoleId: managerRoleId,
        }),
      ).rejects.toMatchObject(refusal);
      await expect(
        caller.update({
          projectId: s.projectId,
          id: s.workflowId,
          roleIds: [s.workerRoleId, managerRoleId],
        }),
      ).rejects.toMatchObject(refusal);
      expect(await db.select().from(workflows).orderBy(workflows.id)).toEqual(before);

      const archived = ulid();
      await db.insert(workflows).values({
        id: archived,
        projectId: s.projectId,
        name: "archived",
        coordinatorRoleId: s.coordinatorRoleId,
        deletedAt: new Date(),
      });
      await db.insert(workflowRoles).values({ workflowId: archived, roleId: managerRoleId });
      await expect(caller.restore({ projectId: s.projectId, id: archived })).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: `Cannot restore this workflow: ${refusal.message}`,
      });
      expect(
        (await db.select().from(workflows).where(eq(workflows.id, archived)))[0]?.deletedAt,
      ).not.toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
