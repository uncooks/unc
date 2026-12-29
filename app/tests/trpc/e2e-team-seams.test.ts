import { afterEach, describe, expect, it, vi } from "vitest";
import { and, asc, eq } from "drizzle-orm";
import { ulid } from "ulid";
import {
  agents,
  events,
  members,
  projectGitRemotes,
  roles,
  runtimes,
  tasks,
  taskStates,
  workflows,
} from "@/server/db/schema";
import { e2eRouter } from "@/server/trpc/routers/e2e";
import { verifyAgentLifecycleProjection } from "../helpers/lifecycle-projection";

import { latestRuntimeIdleSince } from "@/server/engine/quiescence-nudges";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { TEST_EXECUTION_IDENTITY } from "../helpers/runtime-signal";

vi.mock("@/server/runtime/connection", async (importOriginal) => {
  const { acceptCommandWithAck, checkedCommandWithAckMock } =
    await import("../helpers/runtime-command-mocks");
  const { currentRuntimeConnectionMock } = await import("../helpers/runtime-connection-mocks");
  const actual = await importOriginal<typeof import("@/server/runtime/connection")>();
  return {
    ...currentRuntimeConnectionMock(actual),
    sendCommandWithAck: checkedCommandWithAckMock(acceptCommandWithAck),
    DEFAULT_COMMAND_TIMEOUT_MS: 5000,
  };
});
vi.mock("@/server/runtime/commands", async (importOriginal) => {
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  const actual = await importOriginal<typeof import("@/server/runtime/commands")>();
  return { ...actual, sendRuntimeCommand: checkedRuntimeCommandMock(acceptRuntimeCommand) };
});

const previousE2eDb = process.env.E2E_DB;
afterEach(() => {
  if (previousE2eDb === undefined) delete process.env.E2E_DB;
  else process.env.E2E_DB = previousE2eDb;
});

function ctx(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  scaffold: Awaited<ReturnType<typeof scaffoldTask>>,
) {
  return {
    db,
    session: {
      session: {
        id: "sess-e2e-plan-fixture",
        userId: scaffold.userId,
        expiresAt: new Date(Date.now() + 86_400_000),
        token: "test",
        createdAt: new Date(),
        updatedAt: new Date(),
        activeOrganizationId: scaffold.accountId,
      },
      user: {
        id: scaffold.userId,
        name: "test",
        email: "test@example.com",
        emailVerified: true,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    },
  };
}

describe("TEAM behavioral seams", () => {
  it("gates persisted runtime limits, authorizes the account, and clears to the default", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const other = await scaffoldTask(db);
      const own = await createTestRuntime(db, { accountId: s.accountId });
      const foreign = await createTestRuntime(db, {
        accountId: other.accountId,
      });
      const caller = e2eRouter.createCaller(ctx(db, s));
      const input = { projectId: s.projectId, runtimeId: own.runtimeId, maxAgents: 3 };
      delete process.env.E2E_DB;
      await expect(caller.setRuntimeMaxAgents(input)).rejects.toMatchObject({
        code: "FORBIDDEN",
        message: "E2E-only endpoint",
      });
      process.env.E2E_DB = "pglite";
      await expect(
        caller.setRuntimeMaxAgents({ ...input, runtimeId: foreign.runtimeId }),
      ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Runtime not found for this account" });
      await expect(
        caller.setRuntimeMaxAgents({ ...input, projectId: other.projectId }),
      ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Project not found" });
      await expect(caller.setRuntimeMaxAgents(input)).resolves.toEqual({ maxAgents: 3 });
      const [runtime] = await db.select().from(runtimes).where(eq(runtimes.id, own.runtimeId));
      if (!runtime) throw new Error("Runtime missing");
      expect(runtime.maxAgents).toBe(3);
      await expect(caller.setRuntimeMaxAgents({ ...input, maxAgents: null })).resolves.toEqual({
        maxAgents: null,
      });
      const [cleared] = await db.select().from(runtimes).where(eq(runtimes.id, own.runtimeId));
      expect(cleared?.maxAgents).toBeNull();
      for (const maxAgents of [0, 129, 1.5]) {
        await expect(caller.setRuntimeMaxAgents({ ...input, maxAgents })).rejects.toMatchObject({
          code: "BAD_REQUEST",
        });
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("ages the worker runtime history together and nudges at real time without changing the lease", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      process.env.E2E_DB = "pglite";
      const s = await scaffoldTask(db, {
        taskStatus: "running",
        coordinatorState: "idle",
        workerState: "idle",
      });
      if (!s.worker) throw new Error("Worker missing");
      const { runtimeId } = await createTestRuntime(db, {
        accountId: s.accountId,
      });
      await connectTestRuntime(db, runtimeId);
      await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, s.taskId));
      await db
        .update(agents)
        .set({
          runtimeId,
          pid: 42,
          executionGeneration: TEST_EXECUTION_IDENTITY.executionGeneration,
          turnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
          turnEpoch: TEST_EXECUTION_IDENTITY.turnEpoch,
        })
        .where(eq(agents.taskId, s.taskId));
      const now = new Date();
      const workingAt = new Date(now.getTime() - 2000);
      const idleAt = new Date(now.getTime() - 1000);
      const userEventId = ulid();
      const workerEventIds = [ulid(), ulid()] as const;
      await db.insert(events).values([
        {
          id: ulid(),
          taskId: s.taskId,
          agentId: s.coordinator.id,
          eventType: "AgentStateChanged",
          source: "runtime",
          payload: {
            type: "AgentStateChanged",
            agentId: String(s.coordinator.id),
            state: { newState: "idle" },
          },
          createdAt: now,
        },
        {
          id: workerEventIds[0],
          taskId: s.taskId,
          agentId: s.worker.id,
          eventType: "AgentStateChanged",
          source: "runtime",
          payload: {
            type: "AgentStateChanged",
            agentId: String(s.worker.id),
            state: { newState: "working" },
          },
          createdAt: workingAt,
        },
        {
          id: workerEventIds[1],
          taskId: s.taskId,
          agentId: s.worker.id,
          eventType: "AgentStateChanged",
          source: "runtime",
          payload: {
            type: "AgentStateChanged",
            agentId: String(s.worker.id),
            state: { newState: "idle" },
          },
          createdAt: idleAt,
        },
        {
          id: userEventId,
          taskId: s.taskId,
          agentId: s.worker.id,
          eventType: "AgentStateChanged",
          source: "system",
          payload: {
            type: "AgentStateChanged",
            agentId: String(s.worker.id),
            state: { newState: "working" },
          },
          createdAt: now,
        },
      ]);
      const [runtimeBefore] = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
      const agentsBefore = await db
        .select()
        .from(agents)
        .where(eq(agents.taskId, s.taskId))
        .orderBy(agents.id);
      const stateBefore = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
      const coordEventsBefore = await db
        .select()
        .from(events)
        .where(eq(events.agentId, s.coordinator.id));
      const caller = e2eRouter.createCaller(ctx(db, s));
      const input = {
        projectId: s.projectId,
        taskId: s.taskId,
        agentId: s.worker.id,
        ms: 11 * 60_000,
      };
      const first = await caller.ageAndNudgeLongIdleWorker(input);
      expect(first).toEqual({ idleSince: new Date(idleAt.getTime() - input.ms), fired: true });
      expect(await latestRuntimeIdleSince(db, s.worker.id)).toEqual({
        idle: true,
        since: first.idleSince,
      });
      const history = await db
        .select()
        .from(events)
        .where(
          and(
            eq(events.agentId, s.worker.id),
            eq(events.source, "runtime"),
            eq(events.eventType, "AgentStateChanged"),
          ),
        )
        .orderBy(asc(events.createdAt));
      expect(history.map((row) => ({ id: row.id, createdAt: row.createdAt }))).toEqual([
        { id: workerEventIds[0], createdAt: new Date(workingAt.getTime() - input.ms) },
        { id: workerEventIds[1], createdAt: first.idleSince },
      ]);
      expect(
        (await db.select().from(events).where(eq(events.id, userEventId)))[0]?.createdAt,
      ).toEqual(now);
      const [runtimeAfter] = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
      expect(runtimeAfter?.connectionLeaseAt).toEqual(runtimeBefore?.connectionLeaseAt);
      expect(
        await db.select().from(agents).where(eq(agents.taskId, s.taskId)).orderBy(agents.id),
      ).toEqual(agentsBefore);
      expect(await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId))).toEqual(
        stateBefore,
      );
      const coordEventsAfter = await db
        .select()
        .from(events)
        .where(and(eq(events.agentId, s.coordinator.id), eq(events.source, "runtime")));
      expect(coordEventsAfter).toEqual(coordEventsBefore.filter((row) => row.source === "runtime"));
      expect((await caller.ageAndNudgeLongIdleWorker(input)).fired).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses non-idle, validator, coordinator and foreign workers without aging events", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      process.env.E2E_DB = "pglite";
      const s = await scaffoldTask(db, { taskStatus: "running", workerState: "idle" });
      if (!s.worker) throw new Error("Worker missing");
      const other = await scaffoldTask(db);
      const caller = e2eRouter.createCaller(ctx(db, s));
      const input = { projectId: s.projectId, taskId: s.taskId, agentId: s.worker.id, ms: 660_000 };
      await expect(
        caller.ageAndNudgeLongIdleWorker({ ...input, taskId: other.taskId }),
      ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Task not found" });
      await expect(
        caller.ageAndNudgeLongIdleWorker({ ...input, agentId: other.coordinator.id }),
      ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Agent not found" });
      const [worker] = await db.select().from(agents).where(eq(agents.id, s.worker.id));
      if (!worker) throw new Error("Worker missing");
      await db.update(agents).set({ pid: 42 }).where(eq(agents.id, worker.id));
      const eventId = ulid();
      await db.insert(events).values({
        id: eventId,
        taskId: s.taskId,
        agentId: worker.id,
        eventType: "AgentStateChanged",
        source: "runtime",
        payload: {
          type: "AgentStateChanged",
          agentId: String(worker.id),
          state: { newState: "working" },
        },
      });
      const history = await db.select().from(events).where(eq(events.agentId, worker.id));
      for (const scenario of [
        "runtime-working",
        "validator",
        "working",
        "coordinator",
        "no-process",
      ] as const) {
        if (scenario === "validator") {
          await db
            .update(events)
            .set({
              payload: {
                type: "AgentStateChanged",
                agentId: String(worker.id),
                state: { newState: "idle" },
              },
            })
            .where(eq(events.id, eventId));
          await db.update(roles).set({ isValidator: true }).where(eq(roles.id, worker.roleId));
        } else if (scenario === "working") {
          await db.update(roles).set({ isValidator: false }).where(eq(roles.id, worker.roleId));
          await db.update(agents).set({ state: "working" }).where(eq(agents.id, worker.id));
        } else if (scenario === "no-process") {
          await db.update(agents).set({ state: "idle", pid: null }).where(eq(agents.id, worker.id));
        }
        await expect(
          caller.ageAndNudgeLongIdleWorker({
            ...input,
            agentId: scenario === "coordinator" ? s.coordinator.id : worker.id,
          }),
        ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
      }
      expect((await db.select().from(events).where(eq(events.id, eventId)))[0]?.createdAt).toEqual(
        history.find((row) => row.id === eventId)?.createdAt,
      );
      delete process.env.E2E_DB;
      await expect(caller.ageAndNudgeLongIdleWorker(input)).rejects.toMatchObject({
        code: "FORBIDDEN",
        message: "E2E-only endpoint",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("injectAgent lifecycle fixture", () => {
  it("projects every input shape through a replayable lifecycle chain", async () => {
    const { db, pglite } = await createTestDatabase();
    process.env.E2E_DB = "pglite";
    try {
      const s = await scaffoldTask(db);
      const { runtimeId } = await createTestRuntime(db, {
        accountId: s.accountId,
      });
      const caller = e2eRouter.createCaller(ctx(db, s));
      const base = { projectId: s.projectId, taskId: s.taskId, roleId: s.coordinatorRoleId };
      const incarnation = crypto.randomUUID();
      const cases = [
        { input: {}, expected: { state: "idle", runtimeId: null, pid: null } },
        { input: { state: "unknown" as const }, expected: { state: "unknown", runtimeId: null } },
        {
          input: { state: "errored" as const, runtimeId },
          expected: { state: "errored", runtimeId },
        },
        {
          input: { state: "idle" as const, runtimeId, pid: 4242 },
          expected: { state: "idle", runtimeId, pid: 4242, turnIncarnationId: null },
        },
        {
          input: {
            state: "idle" as const,
            runtimeId,
            pid: 4242,
            turnIncarnationId: incarnation,
            seedLifecycle: true,
          },
          expected: {
            state: "idle",
            runtimeId,
            pid: 4242,
            turnIncarnationId: incarnation,
            runtimeObservedState: "idle",
            runtimeObservedSpawnIncarnationId: incarnation,
          },
        },
        {
          input: { state: "working" as const, runtimeId, turnIncarnationId: crypto.randomUUID() },
          expected: { state: "working", runtimeId, pid: null, runtimeObservedState: null },
        },
      ];
      for (const [index, { input, expected }] of cases.entries()) {
        const { agentId } = await caller.injectAgent({
          ...base,
          wireName: `inject_${String(index)}`,
          ...input,
        });
        await db.transaction((tx) => verifyAgentLifecycleProjection(tx, s.taskId, agentId));
        const [row] = await db.select().from(agents).where(eq(agents.id, agentId));
        expect(row, JSON.stringify(input)).toMatchObject(expected);
      }
      await expect(
        caller.injectAgent({ ...base, wireName: "orphan_pid", pid: 4242 }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(
        caller.injectAgent({
          ...base,
          wireName: "orphan_incarnation",
          turnIncarnationId: incarnation,
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("Forge archived-workflow recovery fixture", () => {
  it("requires both gates and project admin authority, fences workflow ownership and is idempotent", async () => {
    const { db, pglite } = await createTestDatabase();
    const forgeFake = process.env.UNC_FORGE_FAKE;
    try {
      const own = await scaffoldTask(db);
      const other = await scaffoldTask(db);
      const caller = e2eRouter.createCaller(ctx(db, own));
      const input = { projectId: own.projectId, workflowId: own.workflowId };
      const read = async () =>
        (await db.select().from(workflows).where(eq(workflows.id, own.workflowId)))[0];
      const initial = await read();
      process.env.E2E_DB = "pglite";
      process.env.UNC_FORGE_FAKE = "0";
      await expect(caller.seedArchivedForgeWorkflow(input)).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      process.env.UNC_FORGE_FAKE = "1";
      delete process.env.E2E_DB;
      await expect(caller.seedArchivedForgeWorkflow(input)).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      process.env.E2E_DB = "pglite";
      await expect(
        caller.seedArchivedForgeWorkflow({ ...input, projectId: other.projectId }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        caller.seedArchivedForgeWorkflow({ ...input, workflowId: other.workflowId }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await db.insert(members).values({
        id: ulid(),
        organizationId: own.accountId,
        userId: other.userId,
        role: "member",
        createdAt: new Date(),
      });
      const member = e2eRouter.createCaller(ctx(db, { ...own, userId: other.userId }));
      await expect(member.seedArchivedForgeWorkflow(input)).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      const malformed = { ...input, extra: true };
      await expect(caller.seedArchivedForgeWorkflow(malformed)).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
      expect(await read()).toEqual(initial);
      await expect(caller.seedArchivedForgeWorkflow(input)).resolves.toEqual({ ok: true });
      const archived = await read();
      expect(archived?.deletedAt).toBeInstanceOf(Date);
      await expect(caller.seedArchivedForgeWorkflow(input)).resolves.toEqual({ ok: true });
      expect(await read()).toEqual(archived);
    } finally {
      if (forgeFake === undefined) delete process.env.UNC_FORGE_FAKE;
      else process.env.UNC_FORGE_FAKE = forgeFake;
      await destroyTestDatabase(pglite);
    }
  });
});

describe("Routed task auto-start fixture", () => {
  it("gates and authorizes a project-only sweep without aging its durable markers", async () => {
    const { db, pglite } = await createTestDatabase();
    const routing = await import("@/server/engine/routed-task-start");
    const start = vi.spyOn(routing, "startRoutedTask").mockResolvedValue("waiting");
    try {
      const own = await scaffoldTask(db);
      const other = await scaffoldTask(db);
      const at = new Date();
      await db.update(tasks).set({ autoStartRequestedAt: at });
      const caller = e2eRouter.createCaller(ctx(db, own));
      delete process.env.E2E_DB;
      await expect(
        caller.runRoutedTaskAutoStart({ projectId: own.projectId }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      process.env.E2E_DB = "pglite";
      await expect(
        caller.runRoutedTaskAutoStart({ projectId: other.projectId }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      const malformed = { projectId: own.projectId, extra: true };
      await expect(caller.runRoutedTaskAutoStart(malformed)).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
      expect(start).not.toHaveBeenCalled();
      await expect(caller.runRoutedTaskAutoStart({ projectId: own.projectId })).resolves.toEqual([
        { taskId: own.taskId, outcome: "waiting" },
      ]);
      expect(start).toHaveBeenCalledTimes(1);
      expect(start).toHaveBeenCalledWith(db, own.taskId);
      expect(
        (await db.select().from(tasks).where(eq(tasks.id, own.taskId)))[0]?.autoStartRequestedAt,
      ).toEqual(at);
      await db.update(tasks).set({ autoStartRequestedAt: null }).where(eq(tasks.id, own.taskId));
      await expect(caller.runRoutedTaskAutoStart({ projectId: own.projectId })).resolves.toEqual(
        [],
      );
      expect(start).toHaveBeenCalledTimes(1);
    } finally {
      start.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });
});

describe("Forge runtime connection fixture", () => {
  it("checks the runtime destination and leaves automation activation to explicit Connect", async () => {
    const { db, pglite } = await createTestDatabase();
    const forgeFake = process.env.UNC_FORGE_FAKE;
    try {
      const own = await scaffoldTask(db, { repository: false });
      const other = await scaffoldTask(db);
      const runtime = await createTestRuntime(db, { accountId: own.accountId });
      const foreign = await createTestRuntime(db, {
        accountId: other.accountId,
      });
      const caller = e2eRouter.createCaller(ctx(db, own));
      const input = {
        projectId: own.projectId,
        workflowId: own.workflowId,
        runtimeId: runtime.runtimeId,
        provider: "gitlab" as const,
        auth: "pat" as const,
        installationId: 1999,
        fixtureOrigin: "http://127.0.0.1:19999",
        repoPath: "fixture/api",
      };
      process.env.E2E_DB = "pglite";
      process.env.UNC_FORGE_FAKE = "0";
      await expect(caller.seedForgeConnection(input)).rejects.toMatchObject({ code: "FORBIDDEN" });
      process.env.UNC_FORGE_FAKE = "1";
      await expect(
        caller.seedForgeConnection({ ...input, runtimeId: foreign.runtimeId }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(
        caller.seedForgeConnection({ ...input, runtimeId: "missing" }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        caller.seedForgeConnection({ ...input, workflowId: other.workflowId }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      const seeded = await caller.seedForgeConnection(input);
      expect(seeded).toMatchObject({
        projectId: own.projectId,
        runtimeId: runtime.runtimeId,
        repoUrl: "https://gitlab.com/fixture/api",
        repoId: "7",
      });
      expect(
        (
          await db.select().from(projectGitRemotes).where(eq(projectGitRemotes.id, seeded.remoteId))
        )[0]?.forgeAutomation,
      ).toBeNull();
    } finally {
      if (forgeFake === undefined) delete process.env.UNC_FORGE_FAKE;
      else process.env.UNC_FORGE_FAKE = forgeFake;
      await destroyTestDatabase(pglite);
    }
  });
});
