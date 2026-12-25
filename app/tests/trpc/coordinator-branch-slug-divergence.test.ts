import { mockFixtureGitProbe } from "../helpers/verified-git-execution";
import { allocateAgentBranchNames, agentBranchName } from "@/server/engine/branch-names";
import { projects, gitPushRequests, taskLabels } from "@/server/db/schema";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { flushBackgroundWork } from "@/server/engine/background";
import { connectTestRuntime } from "../helpers/runtime-fixtures";
import { describe, expect, it, beforeEach, vi, afterEach } from "vitest";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { agents, roles, runtimes, tasks, workflows } from "@/server/db/schema";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { actionCredentials } from "../helpers/action-envelope";

/**
 * Coordinator branch authority. For brief-only tasks the coordinator agent row
 * is inserted at spawn with a branch computed from the (truncated) auto-slug.
 * The coordinator later calls `fill_task_details`, which rewrites `tasks.slug`
 * but NOT `agents.branchName`. Any respawn that recomputes the branch from the
 * current slug would diverge from the agent's real branch — and a coordinator
 * lookup that misses the live row (e.g. after `workflows.coordinatorRoleId`
 * drifts) would fall through to an INSERT and 500 on the (task_id, wire_name)
 * unique index. Both paths must reuse the existing coordinator row + branchName.
 */

const authorityState = vi.hoisted(() => ({ connectionId: "branch-connection", sequence: 1 }));
vi.mock("@/server/runtime/connection", { spy: true });
vi.mock("@/server/runtime/commands", { spy: true });
vi.mock("@/server/engine/lifecycle", { spy: true });

import * as connection from "@/server/runtime/connection";
import * as commands from "@/server/runtime/commands";
import { buildCoordinatorInitialPrompt, buildInitialPrompt } from "@/server/engine/lifecycle";
import { sessionAuthority } from "@/server/runtime/session-authority";
import {
  acceptCommandWithAck,
  acceptRuntimeCommand,
  checkedSpyOn,
} from "../helpers/runtime-command-mocks";

vi.mock("@/server/mcp/auth", () => ({
  signMcpJwt: vi.fn(() => Promise.resolve("test-jwt-token")),
  getMcpJwtSecret: vi.fn(() => "test-secret"),
}));

import { executeSpawnWorker } from "@/server/engine/lifecycle";
import { sendRuntimeCommand } from "@/server/runtime/commands";

beforeEach(async () => {
  await mockFixtureGitProbe();
  vi.mocked(connection.isRuntimeConnected).mockReturnValue(true);
  vi.mocked(connection.runtimeHasCapability).mockReturnValue(true);
  vi.mocked(connection.authorityForRuntime).mockImplementation((runtimeId) =>
    sessionAuthority(runtimeId, authorityState.connectionId, authorityState.sequence),
  );
  checkedSpyOn(connection, "sendCommandWithAck").mockImplementation(acceptCommandWithAck);
  checkedSpyOn(commands, "sendRuntimeCommand").mockImplementation(acceptRuntimeCommand);
  vi.mocked(executeSpawnWorker).mockResolvedValue(undefined);
  vi.mocked(buildCoordinatorInitialPrompt).mockResolvedValue("test-initial-prompt");
  vi.mocked(buildInitialPrompt).mockResolvedValue("test-initial-prompt");
  process.env.VITEST = "true";
});

afterEach(() => {
  vi.mocked(executeSpawnWorker).mockReset();
  vi.mocked(executeSpawnWorker).mockResolvedValue(undefined);
});

function ctxFor(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  userId: string,
  accountId: string,
) {
  return {
    db,
    session: {
      session: {
        id: "sess-test",
        userId,
        expiresAt: new Date(Date.now() + 86400_000),
        token: "t",
        createdAt: new Date(),
        updatedAt: new Date(),
        activeOrganizationId: accountId,
      },
      user: {
        id: userId,
        name: "testuser",
        email: "u@test.local",
        emailVerified: true,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    },
  };
}

async function setupConnectedRuntime(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  accountId: string,
  coordinatorId: number,
  taskId: string,
) {
  const { runtimeId } = await createTestRuntime(db, { accountId: accountId });
  await db
    .update(runtimes)
    .set({
      status: "connected",
      activeConnectionId: authorityState.connectionId,
      activeConnectionSeq: authorityState.sequence,
      availableAdapters: [
        {
          id: "claude",
          name: "Claude",
          models: [
            { efforts: [], id: "opus" },
            { efforts: [], id: "sonnet" },
          ],
        },
      ],
    })
    .where(eq(runtimes.id, runtimeId));
  await connectTestRuntime(db, runtimeId);
  await db.update(agents).set({ runtimeId }).where(eq(agents.id, coordinatorId));
  await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, taskId));
  return runtimeId;
}

describe("spawnCoordinator — branch authority across slug rename / role drift", () => {
  it("reuses the existing coordinator branch after the task slug is renamed", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        freezeGitExecution: true,
        taskStatus: "created",
        coordinatorState: "unknown",
        withWorker: false,
      });
      // Branch was cut from the original (truncated) auto-slug at spawn.
      const originalBranch = "unc/show-errored-tasks-unfiltered-i-1/coordinator";
      await setupConnectedRuntime(db, s.accountId, s.coordinator.id, s.taskId);
      await db
        .update(agents)
        .set({ branchName: originalBranch, sessionId: "sess-abc", pid: null })
        .where(eq(agents.id, s.coordinator.id));

      // fill_task_details later rewrites the slug to a non-truncated value.
      await db
        .update(tasks)
        .set({ slug: "show-errored-tasks-unfiltered" })
        .where(eq(tasks.id, s.taskId));

      const caller = taskOrchestrationRouter.createCaller(ctxFor(db, s.userId, s.accountId));
      await caller.spawnCoordinator({
        ...(await actionCredentials(db, s.taskId, "start_task", "test-first-start-9")),
        projectId: s.projectId,
        taskId: s.taskId,
        adapterType: "claude",
        model: "opus",
      });

      // Stored branch is untouched by the slug rename...
      const row = (
        await db.select().from(agents).where(eq(agents.id, s.coordinator.id)).limit(1)
      )[0];
      expect(row?.branchName).toBe(originalBranch);

      // ...and the runtime is told to use that exact branch, not a slug recompute.
      await flushBackgroundWork();
      const command = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.find(([, body]) => body.type === "SpawnAgent")?.[1];
      expect(command).toMatchObject({
        type: "SpawnAgent",
        gitConfig: { worktree: { type: "Branch", branch: originalBranch } },
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("reuses the existing coordinator row when coordinatorRoleId drifted (no unique-constraint 500)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        freezeGitExecution: true,
        taskStatus: "created",
        coordinatorState: "unknown",
        withWorker: false,
      });
      const originalBranch = "unc/task-1-1/coordinator";
      await setupConnectedRuntime(db, s.accountId, s.coordinator.id, s.taskId);
      await db
        .update(agents)
        .set({ branchName: originalBranch, sessionId: "sess-def", pid: null })
        .where(eq(agents.id, s.coordinator.id));

      // Role re-version: a new coordinator role becomes the workflow's coordinator.
      // The live agent keeps its original roleId, so a roleId-based lookup misses it.
      const newCoordRoleId = ulid();
      await db.insert(roles).values({
        id: newCoordRoleId,
        projectId: s.projectId,
        name: "coordinator-v2",
        description: "Coordinator v2",
        systemPrompt: "c2",
        agent: { type: "claude", model: "sonnet" },
      });
      await db
        .update(workflows)
        .set({ coordinatorRoleId: newCoordRoleId })
        .where(eq(workflows.id, s.workflowId));

      const caller = taskOrchestrationRouter.createCaller(ctxFor(db, s.userId, s.accountId));
      // Must not throw an agents_task_wire_name_unique violation.
      await expect(
        caller.spawnCoordinator({
          ...(await actionCredentials(db, s.taskId, "start_task", "test-first-start-10")),
          projectId: s.projectId,
          taskId: s.taskId,
          adapterType: "claude",
          model: "opus",
        }),
      ).resolves.toBeDefined();

      // Exactly one coordinator agent row, branch preserved.
      const coordRows = await db
        .select()
        .from(agents)
        .where(and(eq(agents.taskId, s.taskId), eq(agents.wireName, "coordinator")));
      expect(coordRows).toHaveLength(1);
      expect(coordRows[0]?.id).toBe(s.coordinator.id);
      expect(coordRows[0]?.branchName).toBe(originalBranch);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("fresh branch allocation conflicts", () => {
  it("checks all project refs, including own and earlier cycles, while allowing siblings", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        freezeGitExecution: true,
        taskNumber: 1,
        taskSlug: "existing",
        withWorker: false,
      });
      const taskId = crypto.randomUUID();
      await createTaskWithLifecycle(db, {
        ingress: "browser",
        commandId: "collision-task",
        task: withTaskExecutionPolicy({
          id: taskId,
          projectId: s.projectId,
          workflowId: s.workflowId,
          number: 2,
          slug: "login",
          title: "Login",
          content: "",
          createdBy: s.userId,
          deliveryCode: "required",
          resultRequirement: "required",
        }),
        receipt: { scope: "project", scopeId: s.projectId },
      });
      const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
      if (!task) throw new Error("missing task");
      const changeTemplate = async (template: string) =>
        db
          .update(projects)
          .set({ branchNameTemplate: template })
          .where(eq(projects.id, s.projectId));
      const setExisting = async (branch: string) =>
        db.update(agents).set({ branchName: branch }).where(eq(agents.id, s.coordinator.id));
      await changeTemplate("work/1-{number}");
      await setExisting("work/1-2");
      expect(await agentBranchName(db, task, "coordinator")).toBe("unc/login-2/coordinator");
      const [ownTask] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
      if (!ownTask) throw new Error("missing own task");
      await changeTemplate("work/{number}/x");
      await setExisting("work/1");
      expect(await agentBranchName(db, ownTask, "coordinator", "-followup-2")).toBe(
        "unc/existing-1/coordinator-followup-2",
      );
      expect(await agentBranchName(db, ownTask, "ts")).toBe("unc/existing-1/ts");
      await changeTemplate("feat/{number}-{slug}");
      await setExisting("feat/1-existing");
      expect(await agentBranchName(db, ownTask, "ts")).toBe("feat/1-existing-ts");
      await changeTemplate("work/{number}/x");
      await setExisting("work/2");
      expect(await agentBranchName(db, task, "coordinator", "-followup-2")).toBe(
        "unc/login-2/coordinator-followup-2",
      );
      expect(await agentBranchName(db, task, "ts")).toBe("unc/login-2/ts");
      await changeTemplate("work/{number}");
      await setExisting("work/2/x");
      expect(await agentBranchName(db, task, "coordinator")).toBe("unc/login-2/coordinator");
      await setExisting("branch-unrelated");
      await db.insert(gitPushRequests).values({
        id: crypto.randomUUID(),
        taskId,
        projectId: s.projectId,
        runtimeId: "rt",
        coordinatorAgentId: s.coordinator.id,
        repoUrl: "https://github.com/o/r",
        gitProvider: "github",
        defaultBranch: "main",
        branch: "work/2",
        origin: "manual",
        timeoutSeconds: 30,
        deadlineAt: new Date(),
        state: "succeeded",
        completedAt: new Date(),
      });
      expect(await agentBranchName(db, task, "coordinator")).toBe("unc/login-2/coordinator");
      expect(await agentBranchName(db, task, "ts")).toBe("work/2-ts");
      await changeTemplate("feat/{number}-{slug}");
      await setExisting("feat/2-login");
      expect(await agentBranchName(db, task, "ts")).toBe("feat/2-login-ts");
      const query = vi.spyOn(pglite, "query");
      try {
        expect(
          await allocateAgentBranchNames(db, task, [
            { wireName: "coordinator", suffix: "-checkpoint-id" },
            { wireName: "ts", suffix: "-checkpoint-id" },
            { wireName: "ts", suffix: "-checkpoint-id" },
          ]),
        ).toEqual([
          "feat/2-login-checkpoint-id",
          "feat/2-login-ts-checkpoint-id",
          "unc/login-2/ts-checkpoint-id",
        ]);
        expect(query).toHaveBeenCalledTimes(2);
      } finally {
        query.mockRestore();
      }
      const labelId = ulid();
      await db
        .insert(taskLabels)
        .values({ id: labelId, projectId: s.projectId, name: "Feature Work", description: "" });
      await changeTemplate("{label}/{number}-{slug}");
      await db.update(tasks).set({ labelId }).where(eq(tasks.id, task.id));
      const labeled = { ...task, labelId };
      expect(await agentBranchName(db, labeled, "ts")).toBe("feature-work/2-login-ts");
      await db.update(taskLabels).set({ name: "Next Sprint" }).where(eq(taskLabels.id, labelId));
      expect(await agentBranchName(db, labeled, "ts")).toBe("next-sprint/2-login-ts");
      // Render-time guard when the actual task slug produces a reserved name.
      await changeTemplate("unc/{slug}-{number}");
      expect(await agentBranchName(db, task, "ts")).toBe("unc/login-2/ts");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
