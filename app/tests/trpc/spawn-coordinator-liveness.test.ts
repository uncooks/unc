import { mockFixtureGitStart } from "../helpers/verified-git-execution";
import * as connectionModule from "@/server/runtime/connection";
import * as commandsModule from "@/server/runtime/commands";
import * as lifecycleModule from "@/server/engine/lifecycle";
import {
  acceptCommandWithAck,
  acceptRuntimeCommand,
  checkedSpyOn,
} from "../helpers/runtime-command-mocks";
import { flushBackgroundWork } from "@/server/engine/background";
import { connectTestRuntime } from "../helpers/runtime-fixtures";
/**
 * `spawnCoordinator` liveness gate.
 *
 * The "already alive" short-circuit uses the codebase's canonical liveness
 * definition: a non-`unknown`, non-`errored` state on a connected runtime. It
 * deliberately does NOT gate on `pid != null`. A coordinator row is written
 * `state:"working", pid:null` mid-spawn (before the runtime's pid ack lands);
 * gating on `pid != null` would misread that live mid-spawn coordinator as dead
 * and respawn it → duplicate coordinator on a race. A genuinely dead
 * (`unknown`/`errored`) coordinator must still respawn.
 */
import { describe, expect, it, beforeEach, vi, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import {
  agents,
  pendingAgentInputs,
  runtimes,
  taskEffects,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import type { AppDb } from "@/server/db/client";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";

vi.mock("@/server/runtime/connection", { spy: true });

vi.mock("@/server/runtime/commands", { spy: true });

vi.mock("@/server/engine/lifecycle", { spy: true });

vi.mock("@/server/mcp/auth", () => ({
  signMcpJwt: vi.fn(() => Promise.resolve("test-jwt-token")),
  getMcpJwtSecret: vi.fn(() => "test-secret"),
}));

import { executeSpawnWorker } from "@/server/engine/lifecycle";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { actionCredentials } from "../helpers/action-envelope";

beforeEach(async () => {
  await mockFixtureGitStart();
  vi.mocked(connectionModule.isRuntimeConnected).mockReturnValue(true);
  checkedSpyOn(connectionModule, "sendCommandWithAck").mockImplementation(acceptCommandWithAck);
  checkedSpyOn(commandsModule, "sendRuntimeCommand").mockImplementation(acceptRuntimeCommand);
  vi.mocked(lifecycleModule.buildCoordinatorInitialPrompt).mockResolvedValue("test-initial-prompt");
  vi.mocked(lifecycleModule.buildInitialPrompt).mockResolvedValue("test-initial-prompt");
  vi.mocked(connectionModule.authorityForRuntime).mockImplementation((runtimeId: string) => ({
    runtimeId,
    connectionId: "browser-connection-a",
    activeConnectionSeq: 1,
    assertHeld: vi.fn(() => Promise.resolve()),
    runFenced: <T>(db: AppDb, fn: (tx: AppDbOrTx) => Promise<T>) => db.transaction(fn),
  }));
  vi.mocked(connectionModule.runtimeHasCapability).mockReturnValue(true);
  vi.mocked(lifecycleModule.executeSpawnWorker).mockImplementation(async (opts) => {
    await opts.beforeSpawnDispatch?.();
    await opts.spawnDispatchFence?.(() => {
      /* stands in for ws.send */
    }, []);
  });

  process.env.VITEST = "true";
  vi.mocked(sendRuntimeCommand).mockClear();
});

afterEach(() => {
  vi.mocked(executeSpawnWorker).mockReset();
  vi.mocked(executeSpawnWorker).mockImplementation(async (opts) => {
    await opts.beforeSpawnDispatch?.();
    await opts.spawnDispatchFence?.(() => {
      /* stands in for ws.send */
    }, []);
  });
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
      activeConnectionId: "browser-connection-a",
      activeConnectionSeq: 1,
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

describe("spawnCoordinator — liveness gate (task_123)", () => {
  it("replays a committed canonical first start before the already-started liveness paths", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        freezeGitExecution: true,
        taskStatus: "created",
        coordinatorState: "unknown",
        withWorker: false,
      });
      const runtimeId = await setupConnectedRuntime(db, s.accountId, s.coordinator.id, s.taskId);
      const baseAdapters = [
        {
          id: "claude" as const,
          name: "Claude",
          models: [
            { efforts: [], id: "opus" },
            { efforts: [], id: "sonnet" },
          ],
        },
      ];
      await db
        .update(runtimes)
        .set({
          activeConnectionId: "browser-connection-a",
          activeConnectionSeq: 1,
          availableAdapters: baseAdapters,
        })
        .where(eq(runtimes.id, runtimeId));
      const caller = taskOrchestrationRouter.createCaller(ctxFor(db, s.userId, s.accountId));
      const input = {
        ...(await actionCredentials(db, s.taskId, "start_task", "browser-canonical-replay")),
        projectId: s.projectId,
        taskId: s.taskId,
        adapterType: "claude" as const,
        model: "opus",
        effort: "medium",
      };

      await expect(caller.spawnCoordinator(input)).resolves.toMatchObject({
        agentId: s.coordinator.id,
        spawned: true,
      });
      const [effect] = await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId));
      expect(effect?.payload).toMatchObject({
        effectiveLaunch: {
          handshakeConnectionId: "browser-connection-a",
          handshakeConnectionSeq: 1,
          adapterType: "claude",
          model: "opus",
          effort: null,
        },
      });
      await db
        .update(runtimes)
        .set({ activeConnectionId: "browser-connection-b", activeConnectionSeq: 2 })
        .where(eq(runtimes.id, runtimeId));
      await expect(caller.spawnCoordinator(input)).resolves.toMatchObject({
        agentId: s.coordinator.id,
        spawned: true,
      });
      await db
        .update(runtimes)
        .set({
          availableAdapters: [
            {
              id: "claude",
              name: "Claude",
              models: [
                { id: "opus", efforts: ["medium"] },
                { efforts: [], id: "sonnet" },
              ],
            },
          ],
        })
        .where(eq(runtimes.id, runtimeId));
      await expect(caller.spawnCoordinator(input)).resolves.toMatchObject({
        commandOutcome: { replayed: true },
      });
      await db
        .update(runtimes)
        .set({ availableAdapters: baseAdapters })
        .where(eq(runtimes.id, runtimeId));
      await expect(caller.spawnCoordinator({ ...input, model: "sonnet" })).rejects.toThrow(
        /different browser request/,
      );
      await expect(caller.spawnCoordinator(input)).resolves.toMatchObject({
        agentId: s.coordinator.id,
        spawned: true,
      });

      expect(
        await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId)),
      ).toHaveLength(1);
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, s.taskId)),
      ).toHaveLength(1);
      // First-start revision owns the provisional coordinator; the exact
      // before-dispatch transition advances once more when it installs the
      // live owner projection.
      expect(
        (await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId)))[0]
          ?.lifecycleVersion,
      ).toBe(2);
      expect(
        (await db.select().from(agents).where(eq(agents.id, s.coordinator.id)))[0]
          ?.executionGeneration,
      ).toBe(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses a new command when the coordinator is already starting", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // scaffoldTask defaults to coordinatorState:"working" and inserts the
      // coordinator with no pid/sessionId (both null) — exactly the mid-spawn
      // row spawnCoordinator writes before the runtime's pid ack lands.
      const s = await scaffoldTask(db, {
        freezeGitExecution: true,
        taskStatus: "created",
        withWorker: false,
      });
      await setupConnectedRuntime(db, s.accountId, s.coordinator.id, s.taskId);

      const preRow = (
        await db.select().from(agents).where(eq(agents.id, s.coordinator.id)).limit(1)
      )[0];
      expect(preRow?.state).toBe("working");
      expect(preRow?.pid).toBeNull();

      const caller = taskOrchestrationRouter.createCaller(ctxFor(db, s.userId, s.accountId));
      await expect(
        caller.spawnCoordinator({
          ...(await actionCredentials(db, s.taskId, "start_task", "test-first-start-5")),
          projectId: s.projectId,
          taskId: s.taskId,
          adapterType: "claude",
          model: "opus",
          effort: "medium",
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(vi.mocked(executeSpawnWorker)).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("respawns a genuinely dead (state='unknown') coordinator on a connected runtime", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        freezeGitExecution: true,
        taskStatus: "created",
        coordinatorState: "unknown",
        withWorker: false,
      });
      await setupConnectedRuntime(db, s.accountId, s.coordinator.id, s.taskId);

      const caller = taskOrchestrationRouter.createCaller(ctxFor(db, s.userId, s.accountId));
      const result = await caller.spawnCoordinator({
        ...(await actionCredentials(db, s.taskId, "start_task", "test-first-start-6")),
        projectId: s.projectId,
        taskId: s.taskId,
        adapterType: "claude",
        model: "opus",
        effort: "medium",
      });

      await flushBackgroundWork();
      expect(result).toMatchObject({ agentId: s.coordinator.id, spawned: true });
      expect(
        vi
          .mocked(sendRuntimeCommand)
          .mock.calls.some(([, command]) => command.type === "SpawnAgent"),
      ).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
