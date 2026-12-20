import { seedProjectGitToken } from "../helpers/secrets";
import { attachFixtureRepository } from "../helpers/fixtures";
import { CommandAckLostError } from "@/server/runtime/command-errors";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { applyDormancyPark } from "@/server/task-state/seams/dormancy";
import { resolveAgentCommandAttempts } from "@/server/engine/agent-command-attempts";
import { updateTaskPolicy } from "../helpers/fixtures";
import { installTestCodeTarget } from "../helpers/code-target";
import { effectRetryClock } from "../helpers/effect-retry-clock";
import { dispatchManualAgentSpawn } from "@/server/engine/spawn-repair";
import { acceptRuntimeCommand, runSendBoundary } from "../helpers/runtime-command-mocks";
import { eq, sql } from "drizzle-orm";
import { eligibleRuntimeStartDemandSql } from "@/server/task-state/runtime-start-demand";
import { afterEach, expect, it, vi } from "vitest";
import {
  agents,
  events,
  projectGitRemotes,
  projects,
  roles,
  projectLinks,
  runtimes,
  taskEffects,
  tasks,
  taskStates,
} from "@/server/db/schema";
import {
  invalidateAgentExecutionTargets,
  requireExecutionInvalidationTeardown,
  resolveNewAgentExecutionTarget,
} from "@/server/engine/agent-execution-repo";
import { flushBackgroundWork } from "@/server/engine/background";
import { requestBrowserAgentRespawn } from "@/server/engine/browser-agent-actions";
import { RuntimeGitProvider } from "@/server/git/provider";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import {
  registerStubRuntimeSocket,
  resetRuntimeConnectionsForTests,
} from "@/server/runtime/connection";
import { handleRuntimeSignal } from "@/server/runtime/signals";
import { readSchedulerRetryResumeCandidates } from "@/server/scheduler/tick";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { must } from "../helpers/assert";
import { seedAgentLifecycleProjection } from "../helpers/lifecycle";
import {
  connectTestRuntime,
  createTestRuntime,
  setRuntimeStateStream,
} from "../helpers/runtime-fixtures";
import {
  identifiedRuntimeSignal,
  testSignalContext,
  TEST_STREAM_EPOCH,
} from "../helpers/runtime-signal";
import { FIXTURE_GIT_ROUTE, scaffoldVerifiedGitTask } from "../helpers/verified-git-execution";

vi.mock("@/server/runtime/commands", async (importOriginal) => {
  const { checkedRuntimeCommandMock, acceptRuntimeCommand } =
    await import("../helpers/runtime-command-mocks");
  return {
    ...(await importOriginal<typeof import("@/server/runtime/commands")>()),
    sendRuntimeCommand: checkedRuntimeCommandMock(acceptRuntimeCommand),
  };
});

afterEach(() => {
  resetRuntimeConnectionsForTests();
  vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

async function fixture(db: TestDb, options: { withWorker?: boolean; scoped?: boolean } = {}) {
  const { withWorker = false, scoped = false } = options;
  const s = await scaffoldVerifiedGitTask(db, {
    withWorker: withWorker || scoped,
    workerState: "unknown",
  });
  const agentId = scoped ? must(s.worker, "scoped worker").id : s.coordinator.id;
  const executionProjectId = scoped ? crypto.randomUUID() : s.projectId;
  if (scoped) {
    await db.insert(projects).values({
      id: executionProjectId,
      accountId: s.accountId,
      slug: "scope",
    });
    await attachFixtureRepository(
      db,
      { accountId: s.accountId, projectId: executionProjectId },
      { repoUrl: "https://github.com/o/scope", defaultBranch: "main", forgeRepoId: "432" },
    );
    await seedProjectGitToken(db, { accountId: s.accountId, projectId: executionProjectId });
    await db.insert(projectLinks).values({
      id: crypto.randomUUID(),
      accountId: s.accountId,
      sourceProjectId: s.projectId,
      targetProjectId: executionProjectId,
    });
    await db
      .update(roles)
      .set({ scopeProjectId: executionProjectId })
      .where(eq(roles.id, s.workerRoleId));
    const task = must((await db.select().from(tasks).where(eq(tasks.id, s.taskId)))[0], "task");
    const { snapshot } = await resolveNewAgentExecutionTarget(
      db,
      s.projectId,
      s.workerRoleId,
      task.deliveryCode,
      task,
    );
    expect(snapshot).toMatchObject({
      kind: "git",
      readOnly: true,
      verifiedOwner: { repositoryId: "432" },
    });
    await db
      .update(agents)
      .set({ executionProjectId, executionRepo: snapshot })
      .where(eq(agents.id, agentId));
  }
  const { runtimeId } = await createTestRuntime(db, { accountId: s.accountId });
  const connect = async () => {
    const session = registerStubRuntimeSocket(runtimeId);
    await connectTestRuntime(db, runtimeId, { session });
    return session;
  };
  await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, s.taskId));
  const incarnation = crypto.randomUUID();
  await db
    .update(agents)
    .set({
      runtimeId,
      executionGeneration: 3,
      turnIncarnationId: incarnation,
      pid: 4242,
      sessionId: "old-session",
      worktreePath: "/old",
    })
    .where(eq(agents.id, agentId));
  await seedAgentLifecycleProjection(db, agentId);
  const owner = async () =>
    must((await db.select().from(agents).where(eq(agents.id, agentId)))[0], "owner");
  const effects = () => db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId));
  const invalidate = async () => {
    if (scoped)
      await db
        .update(projectGitRemotes)
        .set({ forgeRepoId: "433" })
        .where(eq(projectGitRemotes.projectId, executionProjectId));
    else await db.update(tasks).set({ baseBranch: "replacement" }).where(eq(tasks.id, s.taskId));
    await invalidateAgentExecutionTargets(db, { executionProjectId });
  };
  const input = {
    taskId: s.taskId,
    projectId: s.projectId,
    agentId,
    userId: s.userId,
    commandId: crypto.randomUUID(),
  };
  const start = async () => {
    await expect(requestBrowserAgentRespawn(db, input)).resolves.toEqual({ ok: true });
    await flushBackgroundWork();
  };
  vi.spyOn(RuntimeGitProvider.prototype, "probe").mockResolvedValue({
    gitProvider: "github",
    defaultBranch: "replacement",
    repoId: FIXTURE_GIT_ROUTE.verifiedOwner.repositoryId,
  });
  return {
    agentId,
    runtimeId,
    incarnation,
    owner,
    effects,
    invalidate,
    start,
    connect,
    input,
    worker: s.worker,
    accountId: s.accountId,
  };
}

function commands() {
  return vi.mocked(sendRuntimeCommand).mock.calls.map(([, body]) => body);
}

it("cancels the provider retry and tears down only its exact execution on repeated invalidation", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const f = await fixture(db);
    const sessionAuthority = await f.connect();
    await setRuntimeStateStream(db, f.runtimeId, { epoch: TEST_STREAM_EPOCH, sequence: 0 });
    await handleRuntimeSignal(
      identifiedRuntimeSignal({
        type: "AgentStateChanged",
        agentId: String(f.agentId),
        executionGeneration: 3,
        spawnIncarnationId: f.incarnation,
        state: {
          newState: "errored",
          errorType: "overloaded",
          providerCode: "serverOverloaded",
          errorMessage: "Selected model is at capacity.",
        },
      }),
      testSignalContext({
        runtimeId: f.runtimeId,
        connectionId: sessionAuthority.connectionId,
        sessionAuthority,
      }),
    );
    await flushBackgroundWork();
    const due = must((await f.owner()).retryNotBefore, "provider retry");
    const selected = () =>
      readSchedulerRetryResumeCandidates(db, {
        after: null,
        now: new Date(due.getTime() + 1),
        runtimeId: f.runtimeId,
      });
    expect(await selected()).toMatchObject([{ agentId: f.agentId }]);
    await f.invalidate();
    await f.invalidate();
    expect(await f.owner()).toMatchObject({
      executionGeneration: 4,
      turnIncarnationId: f.incarnation,
      errorType: "execution_repo_invalidated",
      retryNotBefore: null,
      retryReason: null,
      worktreePath: "",
      sessionId: null,
    });
    expect(await selected()).toEqual([]);
    expect((await f.effects()).filter((e) => e.effectKind === "runtime_stop")).toMatchObject([
      {
        state: "succeeded",
        runtimeId: f.runtimeId,
        executionGeneration: 3,
        spawnIncarnationId: f.incarnation,
      },
    ]);
    expect(commands()).toMatchObject([
      {
        type: "StopAgent",
        expectedExecutionGeneration: 3,
        expectedSpawnIncarnationId: f.incarnation,
      },
      {
        type: "RemoveWorktree",
        worktreePath: "/old",
        expectedExecutionGeneration: 3,
        expectedSpawnIncarnationId: f.incarnation,
      },
      {
        type: "PurgeAgentSession",
        worktreePath: "/old",
        expectedExecutionGeneration: 3,
        expectedSpawnIncarnationId: f.incarnation,
        ...FIXTURE_GIT_ROUTE,
      },
    ]);
  } finally {
    await destroyTestDatabase(pglite);
  }
});

it("refuses a stale observation when only the incarnation changes", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const f = await fixture(db);
    await f.connect();
    const observed = await f.owner();
    await db
      .update(agents)
      .set({ turnIncarnationId: crypto.randomUUID() })
      .where(eq(agents.id, f.agentId));
    const winner = await f.owner();
    const effects = await f.effects();
    await expect(requireExecutionInvalidationTeardown(db, observed)).rejects.toMatchObject({
      name: "TaskOwnerMutationConflictError",
      diff: { diverged: ["turnIncarnationId"] },
    });
    expect(await f.owner()).toEqual(winner);
    expect(await f.effects()).toEqual(effects);
    expect(commands()).toEqual([]);
  } finally {
    await destroyTestDatabase(pglite);
  }
});

it.each(["pending", "succeeded"])(
  "browser Start and replay with %s cleanup dispatch one replacement",
  async (state) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await fixture(db);
      if (state === "succeeded") await f.connect();
      await f.invalidate();
      expect((await f.effects()).filter((e) => e.effectKind === "runtime_stop")).toMatchObject([
        { state },
      ]);
      if (state === "pending") await f.connect();
      await f.start();
      await f.start();
      expect(commands().map((c) => c.type)).toEqual([
        "StopAgent",
        "RemoveWorktree",
        "PurgeAgentSession",
        "SpawnAgent",
      ]);
      const owner = await f.owner();
      expect(owner).toMatchObject({
        runtimeId: f.runtimeId,
        executionGeneration: 5,
        errorType: null,
        executionRepo: { ...FIXTURE_GIT_ROUTE, defaultBranch: "replacement" },
      });
      expect(owner.turnIncarnationId).not.toBe(f.incarnation);
      expect(commands()[3]).toMatchObject({
        agentId: String(f.agentId),
        executionGeneration: 5,
        spawnIncarnationId: owner.turnIncarnationId,
      });
      const rows = await f.effects();
      const children = rows.filter((e) => e.effectKind === "runtime_spawn");
      expect(children).toMatchObject([
        { executionGeneration: 5, spawnIncarnationId: owner.turnIncarnationId },
      ]);
      expect(rows.filter((e) => e.effectKind === "agent_spawn_request")).toMatchObject([
        {
          state: "succeeded",
          result: {
            childEffectId: children[0]?.id,
            executionGeneration: 5,
            spawnIncarnationId: owner.turnIncarnationId,
          },
        },
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  },
);

it.each(["resume", "incarnation", "checkout", "revoked", "offline revoked", "reconnect"])(
  "the original deferred browser request checks its cleanup and checkout on sweep: %s",
  async (mode) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const revoked = mode === "revoked" || mode === "offline revoked";
      const resumes = mode === "resume" || mode === "reconnect";
      const f = await fixture(db, { scoped: revoked });
      await f.invalidate();
      await f.start();
      await f.start();
      const parent = must(
        (await f.effects()).find((e) => e.effectKind === "agent_spawn_request"),
        "manual request",
      );
      expect(parent.state).toBe("pending");
      expect(await f.owner()).toMatchObject({
        turnIncarnationId: f.incarnation,
        executionGeneration: 4,
        worktreePath: "/old",
      });
      expect(commands()).toEqual([]);
      if (mode === "revoked")
        await db.delete(projectLinks).where(eq(projectLinks.sourceProjectId, f.input.projectId));
      await f.connect();
      await requireExecutionInvalidationTeardown(db, await f.owner());
      if (mode === "offline revoked" || mode === "reconnect") {
        resetRuntimeConnectionsForTests();
        await db
          .update(runtimes)
          .set({ status: "disconnected" })
          .where(eq(runtimes.id, f.runtimeId));
        if (mode === "offline revoked")
          await db.delete(projectLinks).where(eq(projectLinks.sourceProjectId, f.input.projectId));
      }
      if (mode === "incarnation")
        await db
          .update(agents)
          .set({ turnIncarnationId: crypto.randomUUID() })
          .where(eq(agents.id, f.agentId));
      if (mode === "checkout")
        await db.update(tasks).set({ baseBranch: "unrelated" }).where(eq(tasks.id, f.input.taskId));
      const before = await f.owner();
      const sweep = async (id: string, availableAt?: Date) => {
        const effectIds = [id];
        const retry = await effectRetryClock(db, { effectIds });
        await runEffectSweep(db, {
          effectIds,
          now: availableAt && availableAt > retry ? availableAt : retry,
        });
      };
      await sweep(parent.id);
      if (mode === "reconnect") {
        const waiting = await f.effects();
        const deferred = must(
          waiting.find((e) => e.id === parent.id),
          "waiting for runtime",
        );
        expect(deferred).toMatchObject({
          state: "pending",
          result: null,
        });
        expect(waiting.some((e) => e.effectKind === "runtime_spawn")).toBe(false);
        expect(await f.owner()).toEqual(before);
        await f.connect();
        await sweep(parent.id, deferred.availableAt);
      }
      const rows = await f.effects();
      const requests = rows.filter((e) => e.effectKind === "agent_spawn_request");
      expect(requests).toMatchObject([{ id: parent.id, state: "succeeded" }]);
      const children = rows.filter((e) => e.effectKind === "runtime_spawn");
      if (!resumes) {
        if (revoked) expect(requests[0]?.lastError).toMatch(/checkout.*check project access/i);
        expect(children).toHaveLength(0);
        expect(await f.owner()).toEqual(before);
      } else {
        expect(children).toHaveLength(1);
        const child = must(children[0], "child");
        expect(requests[0]?.result).toEqual({
          childEffectId: child.id,
          executionGeneration: 5,
          spawnIncarnationId: child.spawnIncarnationId,
        });
        await db
          .update(projectGitRemotes)
          .set({ defaultBranch: "changed-after-conversion" })
          .where(eq(projectGitRemotes.projectId, f.input.projectId));
        await sweep(child.id);
        expect(commands().at(-1)).toMatchObject({
          type: "SpawnAgent",
          gitConfig: { worktree: { parentBranch: "replacement" } },
        });
      }
      await f.start();
      if (mode === "offline revoked") {
        const replayed = await f.effects();
        expect(replayed.filter((e) => e.effectKind === "agent_spawn_request")).toEqual(requests);
        expect(replayed.some((e) => e.effectKind === "runtime_spawn")).toBe(false);
        expect(await resolveAgentCommandAttempts(db, f.input.taskId, [parent.id])).toMatchObject([
          { state: "dead", reason: requests[0]?.lastError },
        ]);
        expect(await f.owner()).toEqual(before);
        // A disconnected runtime masks demand even for open requests.
        await f.connect();
        const demand = eligibleRuntimeStartDemandSql({
          runtimeId: f.runtimeId,
          now: new Date(),
          ready: false,
        });
        expect((await db.execute(sql`SELECT * FROM (${demand}) d`)).rows).toHaveLength(0);
      }
      expect(commands().map((c) => c.type)).toEqual([
        "StopAgent",
        "RemoveWorktree",
        "PurgeAgentSession",
        ...(resumes ? ["SpawnAgent"] : []),
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  },
);

it("settles Start with a manual cleanup reason on lost stop ACK even when the runtime disconnects", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const f = await fixture(db);
    await f.invalidate();
    await f.connect();
    vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
      await runSendBoundary(args);
      await db.update(runtimes).set({ status: "disconnected" }).where(eq(runtimes.id, f.runtimeId));
      resetRuntimeConnectionsForTests();
      throw new CommandAckLostError({
        runtimeId: f.runtimeId,
        commandId: String(args[4]),
        commandType: "StopAgent",
        dispatchedAt: new Date(),
        message: "stop ACK lost",
      });
    });
    await f.start();
    await f.start();
    const rows = await f.effects();
    expect(rows.filter((e) => e.effectKind === "runtime_stop")).toMatchObject([
      { state: "ambiguous" },
    ]);
    const parent = must(
      rows.find((e) => e.effectKind === "agent_spawn_request"),
      "manual request",
    );
    const attempts = await resolveAgentCommandAttempts(db, f.input.taskId, [parent.id]);
    expect(attempts).toMatchObject([{ state: "dead" }]);
    expect(attempts[0]?.reason).toContain("new task");
    expect(rows.filter((e) => e.effectKind === "runtime_spawn")).toHaveLength(0);
    expect(await f.owner()).toMatchObject({
      turnIncarnationId: f.incarnation,
      executionGeneration: 4,
      worktreePath: "/old",
    });
    expect(commands().map((c) => c.type)).toEqual(["StopAgent"]);
  } finally {
    await destroyTestDatabase(pglite);
  }
});

it.each(["coordinator", "worker"])(
  "recovers a dormant %s Start after invalidating an outstanding park stop",
  async (mode) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await fixture(db, { withWorker: mode === "worker" });
      const { taskId } = f.input;
      const anchor = new Date("2026-07-01T11:59:00Z");
      await updateTaskPolicy(db, taskId, {
        kind: "collab",
        origin: "channel",
        dormancyStartedAt: anchor,
      });
      const parked = await applyDormancyPark(db, {
        taskId,
        anchor,
        now: new Date("2026-07-01T12:00:00Z"),
        agents: await db.select().from(agents),
      });
      expect(parked.parked).toBe(true);

      await f.invalidate();
      await f.connect();
      const input = { ...f.input, agentId: f.worker?.id ?? f.agentId };
      await requestBrowserAgentRespawn(db, input);
      await flushBackgroundWork();
      await requestBrowserAgentRespawn(db, input);
      await flushBackgroundWork();
      expect(await f.owner()).toMatchObject({
        runtimeId: f.runtimeId,
        executionGeneration: 5,
        errorType: null,
      });
      expect((await f.effects()).filter((e) => e.effectKind === "runtime_wake")).toHaveLength(1);
      expect(
        commands().filter((c) => c.type === "SpawnAgent" && c.agentId === String(f.agentId)),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  },
);

it.each(["coordinator", "worker", "code target"])(
  "refuses unsafe Start before any reset or wake: %s",
  async (mode) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await fixture(db, { withWorker: mode === "worker" });
      const { taskId } = f.input;
      if (mode === "code target") {
        const { task, target } = await installTestCodeTarget(db, taskId);
        await db
          .update(tasks)
          .set({
            codeTarget: {
              ...target,
              baseBranch: "replacement",
              repository: {
                ...target.repository,
                forgeRepoId: FIXTURE_GIT_ROUTE.verifiedOwner.repositoryId,
              },
            },
          })
          .where(eq(tasks.id, task.id));
      } else {
        const anchor = new Date("2026-07-01T11:59:00Z");
        await updateTaskPolicy(db, taskId, {
          kind: "collab",
          origin: "channel",
          dormancyStartedAt: anchor,
        });
        const parked = await applyDormancyPark(db, {
          taskId,
          anchor,
          now: new Date("2026-07-01T12:00:00Z"),
          agents: await db.select().from(agents),
        });
        expect(parked.parked).toBe(true);
        const other = await createTestRuntime(db, { accountId: f.accountId });
        await db.update(tasks).set({ runtimeId: other.runtimeId }).where(eq(tasks.id, taskId));
      }
      await f.invalidate();
      if (mode === "code target") {
        const task = must((await db.select().from(tasks).where(eq(tasks.id, taskId)))[0], "task");
        expect(
          (
            await resolveNewAgentExecutionTarget(
              db,
              task.projectId,
              (await f.owner()).roleId,
              "required",
              task,
            )
          ).snapshot,
        ).toMatchObject(FIXTURE_GIT_ROUTE);
      }
      const snapshot = async () => ({
        owners: await db.select().from(agents).orderBy(agents.id),
        effects: await f.effects().orderBy(taskEffects.id),
        events: await db.select().from(events).orderBy(events.id),
        states: await db.select().from(taskStates),
        tasks: await db.select().from(tasks),
      });
      const before = await snapshot();
      await expect(
        requestBrowserAgentRespawn(db, { ...f.input, agentId: f.worker?.id ?? f.agentId }),
      ).rejects.toThrow(mode === "code target" ? /code target checkout/ : /dormant task/);
      await flushBackgroundWork();
      expect(await snapshot()).toEqual(before);
      expect(commands()).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  },
);

it("a bound Start waiting for stop ACK does not reserve the last slot ahead of a ready spawn", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const f = await fixture(db);
    await f.invalidate();
    await f.connect();
    await db.update(runtimes).set({ maxAgents: 1 }).where(eq(runtimes.id, f.runtimeId));
    const later = await scaffoldVerifiedGitTask(db, {
      accountId: f.accountId,
      userId: f.input.userId,
      taskNumber: 2,
      taskSlug: "ready",
      withWorker: false,
      coordinatorState: "unknown",
    });
    await db.update(tasks).set({ runtimeId: f.runtimeId }).where(eq(tasks.id, later.taskId));
    await db
      .update(agents)
      .set({ runtimeId: f.runtimeId })
      .where(eq(agents.id, later.coordinator.id));
    const sent: ReturnType<typeof commands> = [];
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      const ack = await acceptRuntimeCommand(...args);
      sent.push(args[1]);
      if (args[1].type !== "StopAgent") return ack;
      await dispatchManualAgentSpawn(db, {
        taskId: later.taskId,
        agentId: later.coordinator.id,
        executionGeneration: 0,
      });
      return ack;
    });
    await f.start();
    expect(sent).toMatchObject([
      { type: "StopAgent", agentId: String(f.agentId) },
      { type: "SpawnAgent", agentId: String(later.coordinator.id) },
      { type: "RemoveWorktree" },
      { type: "PurgeAgentSession" },
    ]);
  } finally {
    await destroyTestDatabase(pglite);
  }
});
