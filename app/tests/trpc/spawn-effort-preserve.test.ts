import { seedClientMcpAgent } from "../helpers/client-mcp-agent-fixture";
import { mockFixtureGitProbe } from "../helpers/verified-git-execution";
import { setProjectManagerRole, seedManagerWorkflow } from "@/server/engine/manager-workflow";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import { updateTaskPolicy } from "../helpers/fixtures";
import { insertTaskEventRow } from "@/server/engine/events";
import { defaultDormancyDeps, evaluateDormancyForTask } from "@/server/engine/dormancy";
import { wakeConversationalTaskInTransaction } from "@/server/engine/dormancy-wake";
import { transitionAgentToLiveAtomically } from "@/server/task-state/runtime-capacity";
import type { SessionAuthority } from "@/server/runtime/session-authority";
import * as connectionModule from "@/server/runtime/connection";
import * as commandsModule from "@/server/runtime/commands";
import * as lifecycleModule from "@/server/engine/lifecycle";
import { checkedSpyOn } from "../helpers/runtime-command-mocks";
import { flushBackgroundWork } from "@/server/engine/background";
import { connectTestRuntime } from "../helpers/runtime-fixtures";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
/**
 * Effort must be exactly as immutable as model across a session-resume
 * respawn — mirrors `tests/trpc/spawn-coordinator-model-preserve.test.ts`'s
 * coverage of the model-preservation guard, extended to
 * `effort`. `spawnCoordinator` only applies the
 * caller-supplied `input.effort` on a fresh start (no existing agent, or
 * `sessionId === null`); when resuming a live CLI session they preserve the
 * stored `agentConfig` — including `effort` — and ignore a differing
 * `input.effort`.
 */
import { describe, expect, it, beforeEach, vi, afterEach } from "vitest";
import { eq, and } from "drizzle-orm";
import {
  agents,
  events,
  projects,
  runtimes,
  tasks,
  userApiTokens,
  userProjectRuntimePrefs,
} from "@/server/db/schema";
import { tokensRouter } from "@/server/trpc/routers/tokens";
import { ensureManagerTask, issueClientMcpPat } from "@/server/engine/manager-provisioning";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";

vi.mock("@/server/runtime/connection", { spy: true });

vi.mock("@/server/runtime/commands", { spy: true });

vi.mock("@/server/engine/lifecycle", { spy: true });

vi.mock("@/server/engine/runtime-pinning", { spy: true });

vi.mock("@/server/mcp/auth", () => ({
  signMcpJwt: vi.fn(() => Promise.resolve("test-jwt-token")),
  getMcpJwtSecret: vi.fn(() => "test-secret"),
}));

import { executeSpawnWorker } from "@/server/engine/lifecycle";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { actionCredentials } from "../helpers/action-envelope";

beforeEach(async () => {
  await mockFixtureGitProbe();
  vi.mocked(connectionModule.isRuntimeConnected).mockReturnValue(true);
  checkedSpyOn(commandsModule, "sendRuntimeCommand").mockImplementation(
    async (
      _runtimeId,
      _command,
      _timeoutMs,
      _authority,
      commandId,
      beforeDispatch,
      dispatchFence,
    ) => {
      await beforeDispatch?.();
      await dispatchFence?.(() => undefined);
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: commandId ?? "test",
        accepted: true,
      };
    },
  );
  vi.mocked(lifecycleModule.buildCoordinatorInitialPrompt).mockResolvedValue("test-initial-prompt");
  vi.mocked(lifecycleModule.buildInitialPrompt).mockResolvedValue("test-initial-prompt");
  vi.mocked(connectionModule.authorityForRuntime).mockImplementation(
    (runtimeId: string): SessionAuthority => ({
      runtimeId,
      connectionId: "00000000-0000-4000-8000-000000000002",
      activeConnectionSeq: 1,
      assertHeld: () => Promise.resolve(),
      runFenced: (db, fn) => db.transaction(fn),
    }),
  );

  process.env.VITEST = "true";
  vi.mocked(executeSpawnWorker).mockReset();
  vi.mocked(executeSpawnWorker).mockImplementation(async (opts) => {
    await opts.beforeSpawnDispatch?.();
    await opts.spawnDispatchFence?.(() => {
      /* stands in for ws.send */
    }, []);
    await opts.db
      .update(agents)
      .set({ pid: 4242, turnIncarnationId: opts.spawnIncarnationId ?? null })
      .where(
        and(
          eq(agents.id, opts.workerAgentId),
          eq(agents.executionGeneration, opts.executionGeneration),
        ),
      );
  });
});

afterEach(() => {
  vi.mocked(executeSpawnWorker).mockReset();
});

function lastSpawnCommand() {
  return vi
    .mocked(sendRuntimeCommand)
    .mock.calls.map((call) => call[1])
    .filter((command) => command.type === "SpawnAgent")
    .at(-1);
}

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
      activeConnectionId: "00000000-0000-4000-8000-000000000002",
      activeConnectionSeq: 1,
      availableAdapters: [
        {
          id: "claude",
          name: "Claude",
          models: [
            { id: "opus", efforts: ["low", "medium", "high"] },
            { id: "sonnet", efforts: ["low", "medium", "high"] },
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

describe("spawnCoordinator — effort immutable on session resume", () => {
  it("preserves the existing effort when resuming a session (ignores caller's differing effort)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        freezeGitExecution: true,
        taskStatus: "created",
        coordinatorState: "unknown",
        withWorker: false,
      });
      // Give the coordinator a stored effort and a live session.
      await db
        .update(agents)
        .set({
          agentConfig: { type: "claude", model: "opus", effort: "high" },
          sessionId: "sess-abc",
          pid: null,
        })
        .where(eq(agents.id, s.coordinator.id));
      await setupConnectedRuntime(db, s.accountId, s.coordinator.id, s.taskId);

      const caller = taskOrchestrationRouter.createCaller(ctxFor(db, s.userId, s.accountId));
      await caller.spawnCoordinator({
        ...(await actionCredentials(db, s.taskId, "start_task", "test-first-start-20")),
        projectId: s.projectId,
        taskId: s.taskId,
        adapterType: "claude",
        model: "opus",
        effort: "low", // stale/differing — must be ignored on resume
      });

      const row = (
        await db.select().from(agents).where(eq(agents.id, s.coordinator.id)).limit(1)
      )[0];
      expect(row?.agentConfig.effort).toBe("high");

      await flushBackgroundWork();
      const call = lastSpawnCommand();
      expect(call?.config.effort).toBe("high");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("preserves the ABSENCE of an effort on resume even when the caller now supplies one", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        freezeGitExecution: true,
        taskStatus: "created",
        coordinatorState: "unknown",
        withWorker: false,
      });
      // Existing agentConfig has no effort at all.
      await db
        .update(agents)
        .set({ agentConfig: { type: "claude", model: "opus" }, sessionId: "sess-abc", pid: null })
        .where(eq(agents.id, s.coordinator.id));
      await setupConnectedRuntime(db, s.accountId, s.coordinator.id, s.taskId);

      const caller = taskOrchestrationRouter.createCaller(ctxFor(db, s.userId, s.accountId));
      await caller.spawnCoordinator({
        ...(await actionCredentials(db, s.taskId, "start_task", "test-first-start-21")),
        projectId: s.projectId,
        taskId: s.taskId,
        adapterType: "claude",
        model: "opus",
        effort: "high", // must NOT leak onto the preserved agentConfig
      });

      const row = (
        await db.select().from(agents).where(eq(agents.id, s.coordinator.id)).limit(1)
      )[0];
      expect(row?.agentConfig.effort).toBeUndefined();

      await flushBackgroundWork();
      const call = lastSpawnCommand();
      expect(call?.config.effort).toBeUndefined();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("applies the caller's effort on a fresh start (no session)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        freezeGitExecution: true,
        taskStatus: "created",
        coordinatorState: "unknown",
        withWorker: false,
      });
      await db
        .update(agents)
        .set({ sessionId: null, pid: null })
        .where(eq(agents.id, s.coordinator.id));
      await setupConnectedRuntime(db, s.accountId, s.coordinator.id, s.taskId);

      const caller = taskOrchestrationRouter.createCaller(ctxFor(db, s.userId, s.accountId));
      await caller.spawnCoordinator({
        ...(await actionCredentials(db, s.taskId, "start_task", "test-first-start-22")),
        projectId: s.projectId,
        taskId: s.taskId,
        adapterType: "claude",
        model: "opus",
        effort: "medium",
      });

      const row = (
        await db.select().from(agents).where(eq(agents.id, s.coordinator.id)).limit(1)
      )[0];
      expect(row?.agentConfig.effort).toBe("medium");

      await flushBackgroundWork();
      const call = lastSpawnCommand();
      expect(call?.config.effort).toBe("medium");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("stores but does not send an effort the selected runtime does not advertise", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        freezeGitExecution: true,
        taskStatus: "created",
        coordinatorState: "unknown",
        withWorker: false,
      });
      await db
        .update(agents)
        .set({ sessionId: null, pid: null })
        .where(eq(agents.id, s.coordinator.id));
      await setupConnectedRuntime(db, s.accountId, s.coordinator.id, s.taskId);

      const caller = taskOrchestrationRouter.createCaller(ctxFor(db, s.userId, s.accountId));
      await caller.spawnCoordinator({
        ...(await actionCredentials(db, s.taskId, "start_task", "test-first-start-23")),
        projectId: s.projectId,
        taskId: s.taskId,
        adapterType: "claude",
        model: "opus",
        effort: "ultra",
      });

      const row = (
        await db.select().from(agents).where(eq(agents.id, s.coordinator.id)).limit(1)
      )[0];
      expect(row?.agentConfig).toEqual({ type: "claude", model: "opus", effort: "ultra" });
      await flushBackgroundWork();
      const call = lastSpawnCommand();
      expect(call).toMatchObject({ adapterType: "claude", config: { model: "opus" } });
      expect(call?.config.effort).toBeUndefined();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("manager coordinator reset and placement", () => {
  async function fixture(db: Awaited<ReturnType<typeof createTestDatabase>>["db"]) {
    const s = await scaffoldTask(db, {
      freezeGitExecution: true,
      taskStatus: "running",
      withWorker: false,
    });
    const workflowId = await db.transaction(async (tx) => {
      await setProjectManagerRole(tx, s.projectId, s.coordinatorRoleId);
      return seedManagerWorkflow(tx, s.projectId);
    });
    await updateTaskPolicy(db, s.taskId, {
      kind: "manager",
      workflowId,
      creationCommandScope: "project",
      creationCommandScopeId: s.projectId,
      creationCommandId: `manager-fixture:${s.userId}`,
      creationRequestHash: hashTaskStatePayload({
        kind: "legacy_manager_surface",
        projectId: s.projectId,
        userId: s.userId,
      }),
    });
    const a = await setupConnectedRuntime(db, s.accountId, s.coordinator.id, s.taskId);
    const { runtimeId: b } = await createTestRuntime(db, {
      accountId: s.accountId,
    });
    await connectTestRuntime(db, b);
    await db
      .update(agents)
      .set({ state: "idle", sessionId: "session-on-a", pid: 111, executionGeneration: 2 })
      .where(eq(agents.id, s.coordinator.id));
    const caller = taskOrchestrationRouter.createCaller(ctxFor(db, s.userId, s.accountId));
    return { s, a, b, caller };
  }

  it("resets the normal coordinator while preserving its runtime pin and saved preference", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await fixture(db);
      await db
        .insert(userProjectRuntimePrefs)
        .values({ userId: f.s.userId, projectId: f.s.projectId, runtimeId: f.b });
      const chat = await insertTaskEventRow(db, {
        taskId: f.s.taskId,
        agentId: f.s.coordinator.id,
        eventType: "UserChat",
        source: "user",
        payload: { type: "UserChat", userId: f.s.userId, text: "before reset" },
      });
      vi.mocked(lifecycleModule.executeStopAgent).mockResolvedValue(undefined);
      await f.caller.resetConversation({ projectId: f.s.projectId, taskId: f.s.taskId });
      const [agent] = await db.select().from(agents).where(eq(agents.id, f.s.coordinator.id));
      expect(agent).toMatchObject({
        runtimeId: f.a,
        sessionId: null,
        pid: null,
        state: "unknown",
        executionGeneration: 3,
      });
      const [task] = await db.select().from(tasks).where(eq(tasks.id, f.s.taskId));
      expect(task).toMatchObject({ runtimeId: f.a, eventsVisibleAfterId: chat?.id });
      const [preference] = await db
        .select()
        .from(userProjectRuntimePrefs)
        .where(eq(userProjectRuntimePrefs.userId, f.s.userId));
      expect(preference?.runtimeId).toBe(f.b);
      const resets = await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, f.s.taskId), eq(events.eventType, "ConversationReset")));
      expect(resets).toHaveLength(1);
      expect(resets[0]?.agentId).toBe(f.s.coordinator.id);
      expect(vi.mocked(lifecycleModule.executeStopAgent)).toHaveBeenCalledWith(
        expect.objectContaining({ id: f.s.coordinator.id, runtimeId: f.a, executionGeneration: 2 }),
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("cannot reset another owner's private manager", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await fixture(db);
      const foreign = await scaffoldTask(db, { freezeGitExecution: true, withWorker: false });
      const before = await db.select().from(agents).where(eq(agents.id, f.s.coordinator.id));
      await expect(
        taskOrchestrationRouter
          .createCaller(ctxFor(db, foreign.userId, foreign.accountId))
          .resetConversation({ projectId: f.s.projectId, taskId: f.s.taskId }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(await db.select().from(agents).where(eq(agents.id, f.s.coordinator.id))).toEqual(
        before,
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("PAT hosts", () => {
  it("blocks shared live admission, auto-resume, fenced dispatch, sweep and wake", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldTask(db, { freezeGitExecution: true, withWorker: false });
      const runtimeId = await setupConnectedRuntime(db, f.accountId, f.coordinator.id, f.taskId);
      await db
        .update(tasks)
        .set({ kind: "manager", workflowId: null })
        .where(eq(tasks.id, f.taskId));
      const mutate = vi.fn(() => Promise.resolve({ ok: true }));
      expect(
        await transitionAgentToLiveAtomically(
          db,
          {
            runtimeId,
            agentId: f.coordinator.id,
            expectedExecutionGeneration: 0,
            values: {},
            capacity: { kind: "unreserved" },
          },
          mutate,
        ),
      ).toMatchObject({ kind: "blocked", reason: "pat_host" });
      expect(mutate).not.toHaveBeenCalled();
      const dispatch = vi.fn();
      await expect(
        lifecycleModule.dispatchSpawnFenced(
          db,
          {
            agentId: f.coordinator.id,
            taskId: f.taskId,
            executionGeneration: 0,
          },
          dispatch,
        ),
      ).rejects.toThrow("PAT hosts cannot run agents");
      expect(dispatch).not.toHaveBeenCalled();
      await db
        .update(agents)
        .set({ state: "unknown", sessionId: "legacy-session" })
        .where(eq(agents.id, f.coordinator.id));
      expect(
        await lifecycleModule.autoResumeCandidatesQuery(db, {
          runtimeId,
          now: new Date(),
          limit: 10,
        }),
      ).toEqual([]);
      expect(await lifecycleModule.tryAutoRespawn(db, f.coordinator.id)).toEqual({
        ok: false,
        refused: "retired",
      });
      expect(await evaluateDormancyForTask(db, f.taskId, defaultDormancyDeps)).toMatchObject({
        phase: "skipped",
      });
      expect(
        await db.transaction((tx) => wakeConversationalTaskInTransaction(tx, f.taskId, new Date())),
      ).toMatchObject({ verdict: "refused", resumed: false });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("creates an agent-free host beside workflow-backed managers and reuses it for tokens", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldTask(db, { freezeGitExecution: true, withWorker: false });
      await db.update(tasks).set({ kind: "manager" }).where(eq(tasks.id, f.taskId));
      await db
        .update(projects)
        .set({ managerRoleId: f.coordinatorRoleId })
        .where(eq(projects.id, f.projectId));
      const host = await ensureManagerTask(db, { userId: f.userId, projectId: f.projectId });
      expect(host.id).not.toBe(f.taskId);
      expect(host.workflowId).toBeNull();
      expect(await db.select().from(agents).where(eq(agents.taskId, host.id))).toEqual([]);
      const caller = tokensRouter.createCaller(ctxFor(db, f.userId, f.accountId));
      const first = await caller.create({ projectId: f.projectId, label: "first" });
      const second = await caller.create({ projectId: f.projectId, label: "second" });
      const tokens = await db
        .select()
        .from(userApiTokens)
        .where(eq(userApiTokens.projectId, f.projectId));
      expect(tokens.map((t) => t.id).sort()).toEqual([first.id, second.id].sort());
      const rows = await db.select().from(agents).where(eq(agents.taskId, host.id));
      expect(rows.map((a) => a.wireName).sort()).toEqual(["pat_1", "pat_2"]);
      expect(rows.every((a) => a.source === "client_mcp" && a.runtimeId === null)).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("preserves legacy identities and avoids occupied PAT names", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldTask(db, { freezeGitExecution: true, withWorker: false });
      const host = await ensureManagerTask(db, { userId: f.userId, projectId: f.projectId });
      const legacy = await seedClientMcpAgent(db, {
        taskId: host.id,
        roleId: f.coordinatorRoleId,
        agentConfig: { type: "claude", model: "none" },
      });
      await db
        .update(agents)
        .set({ wireName: "manager_2", instanceIndex: 2 })
        .where(eq(agents.id, legacy.id));
      const tokenId = crypto.randomUUID();
      const issued = await issueClientMcpPat(db, {
        taskId: host.id,
        roleId: f.coordinatorRoleId,
        membershipId: f.membershipId,
        token: {
          id: tokenId,
          userId: f.userId,
          accountId: f.accountId,
          projectId: f.projectId,
          label: "next",
          tokenPrefix: "test",
          tokenLastFour: "next",
          tokenHash: crypto.randomUUID(),
        },
      });
      expect(issued).not.toBeNull();
      const [next] = await db
        .select({ wireName: agents.wireName })
        .from(userApiTokens)
        .innerJoin(agents, eq(agents.id, userApiTokens.agentId))
        .where(eq(userApiTokens.id, tokenId));
      expect(next?.wireName).toBe("pat_3");
      expect((await db.select().from(agents).where(eq(agents.id, legacy.id)))[0]?.wireName).toBe(
        "manager_2",
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses respawn for every agent source in a host", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldTask(db, { freezeGitExecution: true, withWorker: false });
      await db
        .update(tasks)
        .set({ kind: "manager", workflowId: null })
        .where(eq(tasks.id, f.taskId));
      for (const source of ["runtime", "client_mcp"] as const) {
        await db.update(agents).set({ source }).where(eq(agents.id, f.coordinator.id));
        await expect(lifecycleModule.respawnAgent(db, f.coordinator.id)).rejects.toThrow(
          "PAT hosts cannot run agents",
        );
      }
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
