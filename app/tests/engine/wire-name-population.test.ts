import { attachFixtureRepository } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { seedAccount, seedProjectGitToken } from "../helpers/secrets";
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

describe("wire_name population at agent insert", () => {
  it("creates agents with correct wire_name and instanceIndex = 1", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = ulid();
      await seedAccount(db, {
        id: accountId,
        slug: "acct",
        createdAt: new Date(),
      });

      const userId = ulid();
      await db.insert(users).values({
        id: userId,
        name: "U",
        email: "u@test.local",
      });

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
        slug: "proj",
        accountId,
      });
      await attachFixtureRepository(
        db,
        { accountId: accountId, projectId: projectId },
        { repoUrl: "https://github.com/x/y", defaultBranch: "main", forgeRepoId: "123" },
      );
      await seedProjectGitToken(db, { accountId: accountId, projectId: projectId, plaintext: "t" });

      const coordRoleId = ulid();
      const workerRoleId = ulid();

      await db.insert(roles).values([
        {
          id: coordRoleId,
          projectId,
          name: "Coordinator",
          description: "Coordinator",
          systemPrompt: "c",
          agent: { type: "claude", model: "sonnet" },
        },
        {
          id: workerRoleId,
          projectId,
          name: "TypeScript",
          description: "TypeScript Worker",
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
      });

      await db.insert(workflowRoles).values([
        { workflowId: wfId, roleId: coordRoleId },
        { workflowId: wfId, roleId: workerRoleId },
      ]);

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

      // Call preCreateWorkflowAgents
      await preCreateWorkflowAgents(db, taskId);

      // Check that agents were created with correct wire_name
      const agentRows = await db.select().from(agents).where(eq(agents.taskId, taskId));

      expect(agentRows).toHaveLength(2);

      const coordAgent = agentRows.find((a) => a.roleId === coordRoleId);
      expect(coordAgent).toBeDefined();
      expect(coordAgent?.wireName).toBe("coordinator");
      expect(coordAgent?.instanceIndex).toBe(1);

      const workerAgent = agentRows.find((a) => a.roleId === workerRoleId);
      expect(workerAgent).toBeDefined();
      expect(workerAgent?.wireName).toBe("typescript");
      expect(workerAgent?.instanceIndex).toBe(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("slugifies multi-word role names with underscores", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = ulid();
      await seedAccount(db, {
        id: accountId,
        slug: "acct",
        createdAt: new Date(),
      });

      const userId = ulid();
      await db.insert(users).values({
        id: userId,
        name: "U",
        email: "u@test.local",
      });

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
        slug: "proj",
        accountId,
      });
      await attachFixtureRepository(
        db,
        { accountId: accountId, projectId: projectId },
        { repoUrl: "https://github.com/x/y", defaultBranch: "main", forgeRepoId: "123" },
      );
      await seedProjectGitToken(db, { accountId: accountId, projectId: projectId, plaintext: "t" });

      const coordRoleId = ulid();
      const codeReviewRoleId = ulid();

      await db.insert(roles).values([
        {
          id: coordRoleId,
          projectId,
          name: "Coordinator",
          description: "Coordinator",
          systemPrompt: "c",
          agent: { type: "claude", model: "sonnet" },
        },
        {
          id: codeReviewRoleId,
          projectId,
          name: "Code Review",
          description: "Code Review Specialist",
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
      });

      await db.insert(workflowRoles).values([
        { workflowId: wfId, roleId: coordRoleId },
        { workflowId: wfId, roleId: codeReviewRoleId },
      ]);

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

      const agentRows = await db.select().from(agents).where(eq(agents.taskId, taskId));

      const codeReviewAgent = agentRows.find((a) => a.roleId === codeReviewRoleId);
      expect(codeReviewAgent).toBeDefined();
      expect(codeReviewAgent?.wireName).toBe("code_review");
      expect(codeReviewAgent?.instanceIndex).toBe(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("applies per-role worker agent config overrides, leaving others at their default", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = ulid();
      await seedAccount(db, { id: accountId, slug: "acct", createdAt: new Date() });

      const userId = ulid();
      await db.insert(users).values({ id: userId, name: "U", email: "u@test.local" });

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
        slug: "proj",
        accountId,
      });
      await attachFixtureRepository(
        db,
        { accountId: accountId, projectId: projectId },
        { repoUrl: "https://github.com/x/y", defaultBranch: "main", forgeRepoId: "123" },
      );
      await seedProjectGitToken(db, { accountId: accountId, projectId: projectId, plaintext: "t" });

      const coordRoleId = ulid();
      const overriddenRoleId = ulid();
      const defaultRoleId = ulid();

      await db.insert(roles).values([
        {
          id: coordRoleId,
          projectId,
          name: "Coordinator",
          description: "Coordinator",
          systemPrompt: "c",
          agent: { type: "claude", model: "sonnet" },
        },
        {
          id: overriddenRoleId,
          projectId,
          name: "TypeScript",
          description: "TypeScript Worker",
          systemPrompt: "w",
          agent: { type: "claude", model: "sonnet" },
        },
        {
          id: defaultRoleId,
          projectId,
          name: "Docs",
          description: "Docs Worker",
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
      });

      await db.insert(workflowRoles).values([
        { workflowId: wfId, roleId: overriddenRoleId },
        { workflowId: wfId, roleId: defaultRoleId },
      ]);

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
          // Override the TypeScript worker to a different adapter + model.
          workerAgentOverrides: { [overriddenRoleId]: { type: "codex", model: "gpt-5-codex" } },
        }),
        commandId: `test-create:${taskId}`,
        ingress: "browser",
        receipt: { scope: "project", scopeId: projectId },
      });

      await preCreateWorkflowAgents(db, taskId);

      const agentRows = await db.select().from(agents).where(eq(agents.taskId, taskId));

      const overridden = agentRows.find((a) => a.roleId === overriddenRoleId);
      expect(overridden?.agentConfig).toEqual({ type: "codex", model: "gpt-5-codex" });

      const defaulted = agentRows.find((a) => a.roleId === defaultRoleId);
      expect(defaulted?.agentConfig).toEqual({ type: "claude", model: "sonnet" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
