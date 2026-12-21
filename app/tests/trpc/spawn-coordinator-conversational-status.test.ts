import { mockFixtureGitStart } from "../helpers/verified-git-execution";
import { updateTaskPolicy } from "../helpers/fixtures";
import { connectTestRuntime } from "../helpers/runtime-fixtures";
/**
 * `task.spawnCoordinator` — post-spawn status by task lifecycle (W4a).
 *
 * This is the chat-composer first-spawn path, and it writes the status itself
 * rather than going through `spawnCoordinatorAndDeliverTask`. Both sites share
 * `initialStatusAfterSpawn`, because a conversational task left in `planning`
 * never reaches quiescence at all (only `running` is ever evaluated there) and
 * would sit there forever — `requirePlanApproval:false` auto-approves a plan, it
 * does not skip the status.
 */
import { describe, expect, it, beforeEach, vi, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import { agents, runtimes, tasks } from "@/server/db/schema";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";

vi.mock("@/server/runtime/connection", async (importOriginal) => {
  const { acceptCommandWithAck, checkedCommandWithAckMock } =
    await import("../helpers/runtime-command-mocks");
  return {
    ...(await importOriginal<typeof import("@/server/runtime/connection")>()),
    isRuntimeConnected: vi.fn(() => true),
    sendCommandWithAck: checkedCommandWithAckMock(acceptCommandWithAck),
    DEFAULT_COMMAND_TIMEOUT_MS: 5000,
  };
});

vi.mock("@/server/runtime/commands", async () => {
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  const actual = await vi.importActual<typeof import("@/server/runtime/commands")>(
    "@/server/runtime/commands",
  );
  return {
    ...actual,
    sendRuntimeCommand: checkedRuntimeCommandMock(acceptRuntimeCommand),
  };
});

vi.mock("@/server/engine/lifecycle", async () => {
  const actual = await vi.importActual<typeof import("@/server/engine/lifecycle")>(
    "@/server/engine/lifecycle",
  );
  return {
    ...actual,
    executeSpawnWorker: vi.fn(() => Promise.resolve()),
    buildCoordinatorInitialPrompt: vi.fn(() => Promise.resolve("test-initial-prompt")),
    buildInitialPrompt: vi.fn(() => Promise.resolve("test-initial-prompt")),
  };
});

vi.mock("@/server/mcp/auth", () => ({
  signMcpJwt: vi.fn(() => Promise.resolve("test-jwt-token")),
  getMcpJwtSecret: vi.fn(() => "test-secret"),
}));

import { executeSpawnWorker } from "@/server/engine/lifecycle";
import { actionCredentials } from "../helpers/action-envelope";
import { readTaskStatus } from "../helpers/task-lifecycle";

beforeEach(async () => {
  await mockFixtureGitStart();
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

/** A `created` task with a dead coordinator row on a connected runtime, ready to spawn. */
async function setupCreatedTask(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  code = true,
) {
  const s = await scaffoldTask(db, {
    freezeGitExecution: code,
    ...(code ? {} : { repository: false as const }),
    taskStatus: "created",
    withWorker: false,
    coordinatorState: "unknown",
  });
  const { runtimeId } = await createTestRuntime(db, { accountId: s.accountId });
  await db
    .update(runtimes)
    .set({
      status: "connected",
      availableAdapters: [{ id: "claude", name: "Claude", models: [{ efforts: [], id: "opus" }] }],
    })
    .where(eq(runtimes.id, runtimeId));
  await connectTestRuntime(db, runtimeId);
  await db.update(agents).set({ runtimeId }).where(eq(agents.id, s.coordinator.id));
  await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, s.taskId));
  return s;
}

describe("spawnCoordinator — post-spawn status", () => {
  it("a CONVERSATIONAL task lands in 'running'", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setupCreatedTask(db, false);
      await updateTaskPolicy(db, s.taskId, {
        kind: "collab",
        deliveryCode: "not_required",
        origin: "channel",
      });

      const caller = taskOrchestrationRouter.createCaller(ctxFor(db, s.userId, s.accountId));
      await caller.spawnCoordinator({
        ...(await actionCredentials(db, s.taskId, "start_task", "test-first-start-7")),
        projectId: s.projectId,
        taskId: s.taskId,
        adapterType: "claude",
        model: "opus",
        effort: "medium",
      });

      const task = (await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1))[0];
      expect(await readTaskStatus(db, task?.id)).toBe("running");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("regression: a finite task still lands in 'planning'", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setupCreatedTask(db);

      const caller = taskOrchestrationRouter.createCaller(ctxFor(db, s.userId, s.accountId));
      await caller.spawnCoordinator({
        ...(await actionCredentials(db, s.taskId, "start_task", "test-first-start-8")),
        projectId: s.projectId,
        taskId: s.taskId,
        adapterType: "claude",
        model: "opus",
        effort: "medium",
      });

      const task = (await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1))[0];
      expect(await readTaskStatus(db, task?.id)).toBe("planning");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
