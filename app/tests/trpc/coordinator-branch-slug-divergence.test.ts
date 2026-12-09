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

beforeEach(() => {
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
