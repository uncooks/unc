import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { seedAccount, seedProjectGitToken } from "../helpers/secrets";
/**
 * `preCreateWorkflowAgents` snapshots `effort` onto the
 * pre-created worker row exactly like it already does for adapter+model —
 * `task.workerAgentOverrides?.[roleId] ?? role.agent`. Companion to the
 * override coverage in `tests/engine/wire-name-population.test.ts`, scoped to
 * the `effort` field specifically.
 */
import { describe, expect, it, beforeEach } from "vitest";
import { ulid } from "ulid";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import {
  members,
  projects,
  roles,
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
    repoUrl: "https://x/y",
    defaultBranch: "main",
    gitProvider: "github",
  });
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
