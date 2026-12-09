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

  it("backfills collisions and broken roles idempotently without rewriting agents", async () => {
    const { readFileSync } = await import("node:fs");
    const { eq } = await import("drizzle-orm");
    const { projects, roles, agents, workflowRoles } = await import("@/server/db/schema");
    const sql = readFileSync(
      new URL(
        "../../drizzle/migrations/20261111084124_seed_manager_workflows/migration.sql",
        import.meta.url,
      ),
      "utf8",
    );
    const { db, pglite } = await createTestDatabase({ fresh: true });
    try {
      const fixtures = [];
      for (const broken of ["null", "deleted", "foreign", "valid"]) {
        const s = await scaffoldTask(db);
        fixtures.push(s);
        await db.update(workflows).set({ name: "Manager" }).where(eq(workflows.id, s.workflowId));
        for (const name of ["Manager (custom)", "Manager (custom 2)"])
          await db.insert(workflows).values({
            id: ulid(),
            projectId: s.projectId,
            name,
            coordinatorRoleId: s.coordinatorRoleId,
          });
        let roleId: string | null = broken === "null" ? null : s.coordinatorRoleId;
        if (broken === "deleted")
          await db
            .update(roles)
            .set({ deletedAt: new Date() })
            .where(eq(roles.id, s.coordinatorRoleId));
        if (broken === "foreign") roleId = fixtures[0]?.coordinatorRoleId ?? null;
        await db
          .update(projects)
          .set({ managerRoleId: roleId })
          .where(eq(projects.id, s.projectId));
      }
      const beforeAgents = await db.select().from(agents);
      await pglite.exec(`
        ALTER TABLE workflows DROP CONSTRAINT workflows_goal_collab_exclusive;
        ALTER TABLE workflows DROP COLUMN is_manager_workflow CASCADE;
        ALTER TABLE workflows ADD CONSTRAINT workflows_goal_collab_exclusive CHECK (NOT (is_goal_workflow AND is_collab_workflow));
        DROP INDEX tasks_pat_host_per_user_uidx;
        CREATE UNIQUE INDEX tasks_manager_per_user_uidx ON tasks (project_id, created_by) WHERE kind = 'manager';
      `);
      const ddl = readFileSync(
        new URL(
          "../../drizzle/migrations/20261111084119_manager_workflow_identity/migration.sql",
          import.meta.url,
        ),
        "utf8",
      );
      await pglite.exec(ddl);
      await pglite.exec(sql);
      const after = await db.select().from(workflows).orderBy(workflows.id);
      for (const s of fixtures) {
        const [project] = await db.select().from(projects).where(eq(projects.id, s.projectId));
        if (!project?.managerRoleId) throw new Error("Manager role missing");
        const [role] = await db.select().from(roles).where(eq(roles.id, project.managerRoleId));
        if (!role) throw new Error("Manager role missing");
        expect(role).toMatchObject({ projectId: s.projectId, deletedAt: null });
        const reserved = after.filter((wf) => wf.projectId === s.projectId && wf.isManagerWorkflow);
        expect(reserved).toHaveLength(1);
        expect(reserved[0]).toMatchObject({ name: "Manager", coordinatorRoleId: role.id });
        expect(after.find((wf) => wf.id === s.workflowId)?.name).toBe("Manager (custom 3)");
        expect(
          await db
            .select()
            .from(workflowRoles)
            .where(eq(workflowRoles.workflowId, reserved[0]?.id ?? "")),
        ).toEqual([]);
      }
      await pglite.exec(sql);
      expect(await db.select().from(workflows).orderBy(workflows.id)).toEqual(after);
      expect(await db.select().from(agents)).toEqual(beforeAgents);
      const indexes = await pglite.query<{ indexname: string; indexdef: string }>(
        "SELECT indexname, indexdef FROM pg_indexes WHERE tablename IN ('tasks', 'workflows')",
      );
      expect(indexes.rows.some((row) => row.indexname === "tasks_manager_per_user_uidx")).toBe(
        false,
      );
      expect(
        indexes.rows.find((row) => row.indexname === "tasks_pat_host_per_user_uidx")?.indexdef,
      ).toContain("workflow_id IS NULL");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
