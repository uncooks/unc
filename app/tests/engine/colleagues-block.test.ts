import { attachFixtureRepository } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { seedAccount, seedProjectGitToken } from "../helpers/secrets";
import { describe, expect, it, beforeEach } from "vitest";
import { ulid } from "ulid";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { hostExecutionTarget, updateTaskPolicy } from "../helpers/fixtures";
import { members, projects, roles, users, workflows, workflowRoles } from "@/server/db/schema";
import { preCreateWorkflowAgents } from "@/server/engine/plan";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { buildCoordinatorInitialPrompt, buildInitialPrompt } from "@/server/engine/lifecycle";

beforeEach(() => {
  process.env.VITEST = "true";
});

describe("colleagues block format with wire_name", () => {
  it("formats colleagues block with [wire_name] @role (description) format", async () => {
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
      const tsRoleId = ulid();

      await db.insert(roles).values([
        {
          id: coordRoleId,
          projectId,
          name: "Coordinator",
          description: "Coordinates the task",
          systemPrompt: "c",
          agent: { type: "claude", model: "sonnet" },
        },
        {
          id: tsRoleId,
          projectId,
          name: "TypeScript",
          description: "Handles TypeScript code",
          systemPrompt: "ts",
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
        { workflowId: wfId, roleId: tsRoleId },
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

      // Pre-create agents so they have wire_names
      await preCreateWorkflowAgents(db, taskId);

      // Build coordinator's initial prompt
      const coordPrompt = await buildCoordinatorInitialPrompt(db, {
        taskId,
        projectId,
        roleId: coordRoleId,
        adapterType: "claude",
        executionTarget: await hostExecutionTarget(db, projectId),
      });

      // The colleagues block lists the workers in wire_name format, not the coordinator.
      expect(coordPrompt).toContain(
        "Your colleagues (workers) on this task:\n- [typescript] @TypeScript (Handles TypeScript code)",
      );
      expect(coordPrompt).not.toContain("[coordinator] @Coordinator (Coordinates the task)");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("omits the coordinator's own row, and the block itself while it is alone", async () => {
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
          description: "Coordinates the task",
          systemPrompt: "c",
          agent: { type: "claude", model: "sonnet" },
        },
        {
          id: workerRoleId,
          projectId,
          name: "Dev",
          description: "Does the work",
          systemPrompt: "d",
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

      const build = async () =>
        buildCoordinatorInitialPrompt(db, {
          taskId,
          projectId,
          roleId: coordRoleId,
          adapterType: "claude",
          executionTarget: await hostExecutionTarget(db, projectId),
        });

      // No colleague yet: neither the coordinator nor the goalie gets the block.
      expect(await build()).not.toContain("Your colleagues (workers) on this task:");
      await updateTaskPolicy(db, taskId, { kind: "goal" });
      expect(await build()).not.toContain("Your colleagues on this task:");
      await updateTaskPolicy(db, taskId, { kind: "regular" });

      await preCreateWorkflowAgents(db, taskId);
      const coordPrompt = await build();
      expect(coordPrompt).toContain(
        "Your colleagues (workers) on this task:\n- [dev] @Dev (Does the work)\n\n",
      );
      expect(coordPrompt).not.toContain("- [coordinator]");
      await updateTaskPolicy(db, taskId, { kind: "goal" });
      const goaliePrompt = await build();
      expect(goaliePrompt).toContain(
        "Your colleagues on this task:\n- [dev] @Dev (Does the work)\n\n",
      );
      expect(goaliePrompt).not.toContain("- [coordinator]");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("formats worker's prompt with colleagues including themselves", async () => {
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
      const testRoleId = ulid();

      await db.insert(roles).values([
        {
          id: coordRoleId,
          projectId,
          name: "Coordinator",
          description: "Coordinates the task",
          systemPrompt: "c",
          agent: { type: "claude", model: "sonnet" },
        },
        {
          id: testRoleId,
          projectId,
          name: "Test",
          description: "Runs tests",
          systemPrompt: "test",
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
        { workflowId: wfId, roleId: testRoleId },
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

      // Pre-create agents
      await preCreateWorkflowAgents(db, taskId);

      // Build worker's initial prompt
      const workerPrompt = await buildInitialPrompt(db, {
        taskId,
        projectId,
        roleId: testRoleId,
        adapterType: "claude",
        executionTarget: await hostExecutionTarget(db, projectId),
      });

      // Worker should see themselves and coordinator
      expect(workerPrompt).toContain("[test]");
      expect(workerPrompt).toContain("[coordinator]");
      expect(workerPrompt).toContain("@Test");
      expect(workerPrompt).toContain("@Coordinator");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("uses underscore wire_name for multi-word roles in colleagues block", async () => {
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
          description: "Coordinates the task",
          systemPrompt: "c",
          agent: { type: "claude", model: "sonnet" },
        },
        {
          id: codeReviewRoleId,
          projectId,
          name: "Code Review Specialist",
          description: "Reviews code",
          systemPrompt: "review",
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

      // Pre-create agents
      await preCreateWorkflowAgents(db, taskId);

      // Build prompt
      const prompt = await buildCoordinatorInitialPrompt(db, {
        taskId,
        projectId,
        roleId: coordRoleId,
        adapterType: "claude",
        executionTarget: await hostExecutionTarget(db, projectId),
      });

      // Should use underscore wire_name format
      expect(prompt).toContain("[code_review_specialist]");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
