import { prepareValidatorInstanceForRole } from "@/server/engine/goal-validator-instances";
import { buildCoordinatorInitialPrompt } from "@/server/engine/lifecycle";
import { resolveNewAgentExecutionTarget } from "@/server/engine/agent-execution-repo";
import { resolveFollowupBase } from "@/server/engine/followup-base";
import { insertProjectRemote, setDefaultProjectRemote } from "@/server/git/project-remotes";
import { attachFixtureRepository, scaffoldTask, updateTaskPolicy } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { seedAccount, seedProjectGitToken } from "../helpers/secrets";
/**
 * `preCreateWorkflowAgents` snapshots `effort` onto the
 * pre-created worker row exactly like it already does for adapter+model —
 * `task.workerAgentOverrides?.[roleId] ?? role.agent`. Companion to the
 * override coverage in `tests/engine/wire-name-population.test.ts`, scoped to
 * the `effort` field specifically.
 */
import { describe, expect, it, beforeEach, vi } from "vitest";
import { ulid } from "ulid";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import {
  members,
  projects,
  roles,
  tasks,
  users,
  workflows,
  workflowRoles,
  agents,
} from "@/server/db/schema";
import { preCreateWorkflowAgents } from "@/server/engine/plan";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { eq } from "drizzle-orm";

beforeEach(() => {
  process.env.VITEST = "true";
});

async function seedBase(db: Awaited<ReturnType<typeof createTestDatabase>>["db"]) {
  const accountId = ulid();
  await seedAccount(db, {
    id: accountId,
    slug: `acct-${accountId.slice(0, 8)}`,
    createdAt: new Date(),
  });
  const userId = ulid();
  await db
    .insert(users)
    .values({ id: userId, name: "U", email: `u-${userId.slice(0, 8)}@test.local` });
  await db.insert(members).values({
    id: ulid(),
    organizationId: accountId,
    userId,
    role: "admin",
    createdAt: new Date(),
  });
  const projectId = ulid();
  await db.insert(projects).values({
    id: projectId,
    slug: `proj-${accountId.slice(0, 8)}`,
    accountId,
  });
  await attachFixtureRepository(
    db,
    { accountId, projectId },
    {
      repoUrl: "https://github.com/acme/effort-fixture",
      forgeRepoId: "612",
    },
  );
  await seedProjectGitToken(db, { accountId: accountId, projectId: projectId, plaintext: "t" });
  return { accountId, userId, projectId };
}

describe("preCreateWorkflowAgents — effort snapshot", () => {
  it("snapshots effort from the per-role override onto the pre-created worker row", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { userId, projectId } = await seedBase(db);
      const coordRoleId = ulid();
      const workerRoleId = ulid();
      await db.insert(roles).values([
        {
          id: coordRoleId,
          projectId,
          name: "Coordinator",
          description: "c",
          systemPrompt: "c",
          agent: { type: "claude", model: "sonnet" },
        },
        // Role default has no effort at all.
        {
          id: workerRoleId,
          projectId,
          name: "TypeScript",
          description: "w",
          systemPrompt: "w",
          agent: { type: "claude", model: "sonnet" },
        },
      ]);
      const wfId = ulid();
      await db.insert(workflows).values({
        id: wfId,
        projectId,
        name: "W",
        coordinatorRoleId: coordRoleId,
        agentOverrides: { [workerRoleId]: { type: "codex", model: "gpt-5.2", effort: "medium" } },
      });
      await db.insert(workflowRoles).values([{ workflowId: wfId, roleId: workerRoleId }]);

      const taskId = ulid();
      await createTaskWithLifecycle(db, {
        task: withTaskExecutionPolicy({
          id: taskId,
          projectId,
          number: 1,
          workflowId: wfId,
          slug: "task-1",
          title: "d",
          content: "d",
          createdBy: userId,
          deliveryCode: "required",
          resultRequirement: "required",
          workerAgentOverrides: {
            [workerRoleId]: { type: "claude", model: "opus", effort: "high" },
          },
        }),
        commandId: `test-create:${taskId}`,
        ingress: "browser",
        receipt: { scope: "project", scopeId: projectId },
      });

      await preCreateWorkflowAgents(db, taskId);

      const workerAgent = (await db.select().from(agents).where(eq(agents.taskId, taskId))).find(
        (a) => a.roleId === workerRoleId,
      );
      expect(workerAgent?.agentConfig).toEqual({ type: "claude", model: "opus", effort: "high" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("uses the workflow override when the task has no override for that worker", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { userId, projectId } = await seedBase(db);
      const coordRoleId = ulid();
      const workerRoleId = ulid();
      await db.insert(roles).values([
        {
          id: coordRoleId,
          projectId,
          name: "Coordinator",
          description: "c",
          systemPrompt: "c",
          agent: { type: "claude", model: "sonnet" },
        },
        {
          id: workerRoleId,
          projectId,
          name: "TypeScript",
          description: "w",
          systemPrompt: "w",
          agent: { type: "claude", model: "sonnet" },
        },
      ]);
      const wfId = ulid();
      await db.insert(workflows).values({
        id: wfId,
        projectId,
        name: "W",
        coordinatorRoleId: coordRoleId,
        agentOverrides: { [workerRoleId]: { type: "codex", model: "gpt-5.2", effort: "high" } },
      });
      await db.insert(workflowRoles).values({ workflowId: wfId, roleId: workerRoleId });
      const taskId = ulid();
      await createTaskWithLifecycle(db, {
        task: withTaskExecutionPolicy({
          id: taskId,
          projectId,
          number: 1,
          workflowId: wfId,
          slug: "task-1",
          title: "d",
          content: "d",
          createdBy: userId,
          deliveryCode: "required",
          resultRequirement: "required",
        }),
        commandId: `test-create:${taskId}`,
        ingress: "browser",
        receipt: { scope: "project", scopeId: projectId },
      });

      await preCreateWorkflowAgents(db, taskId);

      const workerAgent = (await db.select().from(agents).where(eq(agents.taskId, taskId))).find(
        (a) => a.roleId === workerRoleId,
      );
      expect(workerAgent?.agentConfig).toEqual({ type: "codex", model: "gpt-5.2", effort: "high" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("snapshots effort from role.agent when no override is present for that role", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { userId, projectId } = await seedBase(db);
      const coordRoleId = ulid();
      const workerRoleId = ulid();
      await db.insert(roles).values([
        {
          id: coordRoleId,
          projectId,
          name: "Coordinator",
          description: "c",
          systemPrompt: "c",
          agent: { type: "claude", model: "sonnet" },
        },
        // Role default itself carries an effort.
        {
          id: workerRoleId,
          projectId,
          name: "Docs",
          description: "w",
          systemPrompt: "w",
          agent: { type: "claude", model: "sonnet", effort: "medium" },
        },
      ]);
      const wfId = ulid();
      await db
        .insert(workflows)
        .values({ id: wfId, projectId, name: "W", coordinatorRoleId: coordRoleId });
      await db.insert(workflowRoles).values([{ workflowId: wfId, roleId: workerRoleId }]);

      const taskId = ulid();
      await createTaskWithLifecycle(db, {
        task: withTaskExecutionPolicy({
          id: taskId,
          projectId,
          number: 1,
          workflowId: wfId,
          slug: "task-1",
          title: "d",
          content: "d",
          createdBy: userId,
          deliveryCode: "required",
          resultRequirement: "required",
          // No workerAgentOverrides at all.
        }),
        commandId: `test-create:${taskId}`,
        ingress: "browser",
        receipt: { scope: "project", scopeId: projectId },
      });

      await preCreateWorkflowAgents(db, taskId);

      const workerAgent = (await db.select().from(agents).where(eq(agents.taskId, taskId))).find(
        (a) => a.roleId === workerRoleId,
      );
      expect(workerAgent?.agentConfig).toEqual({
        type: "claude",
        model: "sonnet",
        effort: "medium",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("a role/override with no effort produces a worker agentConfig with no effort key", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { userId, projectId } = await seedBase(db);
      const coordRoleId = ulid();
      const workerRoleId = ulid();
      await db.insert(roles).values([
        {
          id: coordRoleId,
          projectId,
          name: "Coordinator",
          description: "c",
          systemPrompt: "c",
          agent: { type: "claude", model: "sonnet" },
        },
        {
          id: workerRoleId,
          projectId,
          name: "Docs",
          description: "w",
          systemPrompt: "w",
          agent: { type: "claude", model: "sonnet" },
        },
      ]);
      const wfId = ulid();
      await db
        .insert(workflows)
        .values({ id: wfId, projectId, name: "W", coordinatorRoleId: coordRoleId });
      await db.insert(workflowRoles).values([{ workflowId: wfId, roleId: workerRoleId }]);

      const taskId = ulid();
      await createTaskWithLifecycle(db, {
        task: withTaskExecutionPolicy({
          id: taskId,
          projectId,
          number: 1,
          workflowId: wfId,
          slug: "task-1",
          title: "d",
          content: "d",
          createdBy: userId,
          deliveryCode: "required",
          resultRequirement: "required",
        }),
        commandId: `test-create:${taskId}`,
        ingress: "browser",
        receipt: { scope: "project", scopeId: projectId },
      });

      await preCreateWorkflowAgents(db, taskId);

      const workerAgent = (await db.select().from(agents).where(eq(agents.taskId, taskId))).find(
        (a) => a.roleId === workerRoleId,
      );
      expect(workerAgent?.agentConfig.effort).toBeUndefined();
      expect(Object.keys(workerAgent?.agentConfig ?? {})).not.toContain("effort");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("worker and validator repository capture", () => {
  it.each(["pinned", "scratch"] as const)(
    "shares the %s task target across capture and follow-up",
    async (mode) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const fixture = await scaffoldTask(db, { withWorker: false, taskStatus: "created" });
        const attach = (name: string, forgeRepoId: string) =>
          db.transaction((tx) =>
            insertProjectRemote(tx, {
              accountId: fixture.accountId,
              projectId: fixture.projectId,
              state: "attached",
              name,
              repoUrl: `https://github.com/acme/${name}`,
              origin: "https://github.com",
              gitProvider: "github",
              defaultBranch: "main",
              forgeRepoId,
            }),
          );
        const original = await attach("original", "610");
        const selected = await attach("product", "611");
        await db.transaction((tx) =>
          setDefaultProjectRemote(tx, {
            accountId: fixture.accountId,
            projectId: fixture.projectId,
            id: selected.id,
          }),
        );
        if (mode === "pinned") {
          await db
            .update(tasks)
            .set({ remoteId: selected.id, baseBranch: "task-base" })
            .where(eq(tasks.id, fixture.taskId));
        } else {
          await updateTaskPolicy(db, fixture.taskId, {
            deliveryCode: "not_required",
            resultRequirement: "optional",
          });
        }
        await db.transaction((tx) =>
          setDefaultProjectRemote(tx, {
            accountId: fixture.accountId,
            projectId: fixture.projectId,
            id: original.id,
          }),
        );
        const [task] = await db.select().from(tasks).where(eq(tasks.id, fixture.taskId));
        if (!task) throw new Error("Missing task");
        await preCreateWorkflowAgents(db, task.id);
        const worker = (await db.select().from(agents).where(eq(agents.taskId, task.id))).find(
          (a) => a.roleId === fixture.workerRoleId,
        );
        const validator = await prepareValidatorInstanceForRole(db, {
          ownerTaskId: task.id,
          role: { id: fixture.workerRoleId, name: "Validator", slug: "validator" },
        });
        const executionTarget = await resolveNewAgentExecutionTarget(
          db,
          task.projectId,
          fixture.coordinatorRoleId,
          task.deliveryCode,
          task,
        );
        expect(worker?.executionRepo).toEqual(executionTarget.snapshot);
        expect(validator.executionRepo).toEqual(executionTarget.snapshot);
        const prompt = await buildCoordinatorInitialPrompt(db, {
          taskId: task.id,
          projectId: task.projectId,
          roleId: fixture.coordinatorRoleId,
          adapterType: "claude",
          executionTarget,
        });
        const followUpBase = await resolveFollowupBase(db, task, executionTarget.project);
        if (mode === "pinned") {
          expect(executionTarget.snapshot).toMatchObject({
            kind: "git",
            repoUrl: selected.repoUrl,
            defaultBranch: "task-base",
          });
          expect(prompt).toContain("Project remote: product. In this checkout it is named origin.");
          expect(prompt).toContain("Main branch (rebase target): origin/task-base");
          expect(followUpBase).toMatchObject({
            defaultBranch: "task-base",
            projectRemoteName: "product",
          });
        } else {
          expect(executionTarget.snapshot.kind).toBe("scratch");
          expect(prompt).not.toContain("gitStatus:");
          expect(prompt).not.toContain("Project remote:");
          expect(followUpBase.defaultBranch).toBeNull();
        }
      } finally {
        vi.unstubAllEnvs();
        await destroyTestDatabase(pglite);
      }
    },
  );
});
