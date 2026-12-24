import { mockFixtureGitProbe } from "../helpers/verified-git-execution";
import * as connectionModule from "@/server/runtime/connection";
import * as commandsModule from "@/server/runtime/commands";
import * as lifecycleModule from "@/server/engine/lifecycle";
import {
  acceptCommandWithAck,
  acceptRuntimeCommand,
  checkedSpyOn,
} from "../helpers/runtime-command-mocks";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { flushBackgroundWork } from "@/server/engine/background";
import { connectTestRuntime } from "../helpers/runtime-fixtures";
import { describe, expect, it, beforeEach, vi, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import { agents, runtimes, tasks } from "@/server/db/schema";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { actionCredentials } from "../helpers/action-envelope";

/**
 * Model identity must be immutable across a session-resume respawn. The composer
 * locks the adapter/model selectors whenever a coordinator session exists, so an
 * `input.model` sent for a resume (e.g. a stale/default "sonnet" after the
 * composer prefs drifted) must never overwrite the running agent's real model.
 *
 * `spawnCoordinator` preserves `existingAgent.agentConfig` when `sessionId != null`
 * and only applies the caller-supplied model on a fresh start (`sessionId === null`).
 */

const authorityState = vi.hoisted(() => ({ connectionId: "model-connection", sequence: 1 }));
vi.mock("@/server/runtime/connection", { spy: true });

vi.mock("@/server/runtime/commands", { spy: true });

vi.mock("@/server/engine/lifecycle", { spy: true });

vi.mock("@/server/mcp/auth", () => ({
  signMcpJwt: vi.fn(() => Promise.resolve("test-jwt-token")),
  getMcpJwtSecret: vi.fn(() => "test-secret"),
}));

import { executeSpawnWorker } from "@/server/engine/lifecycle";
import { sendRuntimeCommand } from "@/server/runtime/commands";

beforeEach(async () => {
  await mockFixtureGitProbe();
  vi.mocked(connectionModule.isRuntimeConnected).mockReturnValue(true);
  checkedSpyOn(connectionModule, "sendCommandWithAck").mockImplementation(acceptCommandWithAck);
  checkedSpyOn(commandsModule, "sendRuntimeCommand").mockImplementation(acceptRuntimeCommand);
  vi.mocked(lifecycleModule.buildCoordinatorInitialPrompt).mockResolvedValue("test-initial-prompt");
  vi.mocked(lifecycleModule.buildInitialPrompt).mockResolvedValue("test-initial-prompt");
  vi.mocked(connectionModule.authorityForRuntime).mockImplementation((runtimeId: string) =>
    sessionAuthority(runtimeId, authorityState.connectionId, authorityState.sequence),
  );
  vi.mocked(connectionModule.runtimeHasCapability).mockReturnValue(true);
  vi.mocked(lifecycleModule.executeSpawnWorker).mockResolvedValue(undefined);

  process.env.VITEST = "true";
  vi.mocked(sendRuntimeCommand).mockClear();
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

describe("spawnCoordinator — model immutable on session resume", () => {
  it("preserves the existing model when resuming a session (ignores caller's sonnet)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // Scaffold seeds the coordinator with agentConfig { type: claude, model: opus }.
      const s = await scaffoldTask(db, {
        freezeGitExecution: true,
        taskStatus: "created",
        coordinatorState: "unknown",
        withWorker: false,
      });
      await setupConnectedRuntime(db, s.accountId, s.coordinator.id, s.taskId);
      // Give it a live CLI session so the resume guard engages.
      await db
        .update(agents)
        .set({ sessionId: "sess-abc", pid: null })
        .where(eq(agents.id, s.coordinator.id));

      const caller = taskOrchestrationRouter.createCaller(ctxFor(db, s.userId, s.accountId));
      await caller.spawnCoordinator({
        ...(await actionCredentials(db, s.taskId, "start_task", "test-first-start-18")),
        projectId: s.projectId,
        taskId: s.taskId,
        adapterType: "claude",
        model: "sonnet", // stale/default — must be ignored on resume
      });

      const row = (
        await db.select().from(agents).where(eq(agents.id, s.coordinator.id)).limit(1)
      )[0];
      expect(row?.agentConfig.model).toBe("opus");

      await flushBackgroundWork();
      const command = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.find(([, body]) => body.type === "SpawnAgent")?.[1];
      expect(command).toMatchObject({ type: "SpawnAgent", config: { model: "opus" } });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("applies the caller's model on a fresh start (no session)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        freezeGitExecution: true,
        taskStatus: "created",
        coordinatorState: "unknown",
        withWorker: false,
      });
      await setupConnectedRuntime(db, s.accountId, s.coordinator.id, s.taskId);
      // No session — e.g. after /clear: the user may switch the model.
      await db
        .update(agents)
        .set({ sessionId: null, pid: null })
        .where(eq(agents.id, s.coordinator.id));

      const caller = taskOrchestrationRouter.createCaller(ctxFor(db, s.userId, s.accountId));
      await caller.spawnCoordinator({
        ...(await actionCredentials(db, s.taskId, "start_task", "test-first-start-19")),
        projectId: s.projectId,
        taskId: s.taskId,
        adapterType: "claude",
        model: "sonnet",
      });

      const row = (
        await db.select().from(agents).where(eq(agents.id, s.coordinator.id)).limit(1)
      )[0];
      expect(row?.agentConfig.model).toBe("sonnet");

      await flushBackgroundWork();
      const command = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.find(([, body]) => body.type === "SpawnAgent")?.[1];
      expect(command).toMatchObject({ type: "SpawnAgent", config: { model: "sonnet" } });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
