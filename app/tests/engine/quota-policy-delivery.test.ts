import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import {
  agents,
  pendingAgentInputs,
  projects,
  runtimes,
  schedulerWakeups,
  taskEffects,
  tasks,
  todos,
} from "@/server/db/schema";
import { automaticRecoveryRefusal } from "@/server/db/lifecycle";
import {
  deliverOrQueueToAgent,
  dispatchPendingInputsForAgent,
  drainPendingInputsForRuntime,
} from "@/server/engine/delivery";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import { flushBackgroundWork } from "@/server/engine/background";
import { mutateProjectQuotaPolicy } from "@/server/engine/project-quota-policy";
import {
  resetCounterForUserAction,
  resetCounterForUserActionInTransaction,
} from "@/server/engine/system-input-counter";
import {
  agentSpawnRepairTarget,
  armAgentSpawnRepairInTransaction,
  dispatchManualAgentSpawn,
} from "@/server/engine/spawn-repair";
import { requestBrowserAgentRespawn } from "@/server/engine/browser-agent-actions";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { handleRuntimeSignal } from "@/server/runtime/signals";
import { testSignalContext } from "../helpers/runtime-signal";
import { rearmEffect } from "@/server/task-state/effects/rearm";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { prepareNewTodoTargetInTransaction } from "@/server/engine/todo-target-revival";
import { authorityForRuntime } from "@/server/runtime/connection";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { acceptRuntimeCommand, runSendBoundary } from "../helpers/runtime-command-mocks";

vi.mock("@/server/runtime/connection", async (orig) => ({
  ...(await orig<typeof import("@/server/runtime/connection")>()),
  isRuntimeConnected: vi.fn(() => true),
  authorityForRuntime: vi.fn(() => null),
  runtimeHasCapability: vi.fn(() => true),
}));
vi.mock("@/server/runtime/commands", async (orig) => {
  const { checkedRuntimeCommandMock, acceptRuntimeCommand } =
    await import("../helpers/runtime-command-mocks");
  return {
    ...(await orig<typeof import("@/server/runtime/commands")>()),
    sendRuntimeCommand: checkedRuntimeCommandMock(acceptRuntimeCommand),
  };
});

let database: Awaited<ReturnType<typeof createTestDatabase>>;
beforeEach(async () => {
  vi.clearAllMocks();
  vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
  database = await createTestDatabase();
});
afterEach(async () => {
  await destroyTestDatabase(database.pglite);
});

async function seed(
  db: TestDb,
  queued = false,
  retryReason: "quota_exceeded" | null = "quota_exceeded",
  withWorker = false,
) {
  const { runtimeId } = await createTestRuntime(db, { accountId: "quota" });
  const s = await scaffoldTask(db, {
    withRuntime: { coordinatorRuntimeId: runtimeId, workerRuntimeId: runtimeId },
    withWorker,
    coordinatorState: "errored",
  });
  const authority = sessionAuthority(runtimeId, "quota-delivery", 1);
  await db
    .update(runtimes)
    .set({
      accountId: s.accountId,
      status: "connected",
      connectionLeaseAt: new Date(),
      activeConnectionId: authority.connectionId,
      activeConnectionSeq: authority.activeConnectionSeq,
    })
    .where(eq(runtimes.id, runtimeId));
  vi.mocked(authorityForRuntime).mockReturnValue(authority);
  await db.update(projects).set({ autoResumeOnQuota: false }).where(eq(projects.id, s.projectId));
  // The reset is already due. Disabled policy must retain the user's recovery decision.
  const reset = new Date(Date.now() - 60_000);
  await db
    .update(agents)
    .set({
      pid: 4242,
      executionGeneration: 0,
      turnIncarnationId: crypto.randomUUID(),
      retryNotBefore: reset,
      retryReason,
      lastErrorKind: "quota_exceeded",
    })
    .where(eq(agents.id, s.coordinator.id));
  if (queued) {
  }
  return { ...s, runtimeId, authority, reset };
}

async function input(
  db: TestDb,
  s: Awaited<ReturnType<typeof seed>>,
  kind: "worker_exited" | "assignment_finished" | "review_notice" = "worker_exited",
) {
  return deliverOrQueueToAgent(
    db,
    {
      taskId: s.taskId,
      targetAgentId: s.coordinator.id,
      payload: `${kind} pending`,
      kind,
      interruptAfterInput: false,
    },
    s.authority,
  );
}

async function queuedRows(db: TestDb, agentId: number) {
  return db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.targetAgentId, agentId));
}

function userCaller(db: TestDb, s: Awaited<ReturnType<typeof seed>>) {
  return taskOrchestrationRouter.createCaller({
    db,
    session: {
      session: {
        id: "quota-user-session",
        userId: s.userId,
        expiresAt: new Date(Date.now() + 86_400_000),
        token: "test",
        createdAt: new Date(),
        updatedAt: new Date(),
        activeOrganizationId: s.accountId,
      },
      user: {
        id: s.userId,
        name: "Quota user",
        email: "quota@test.local",
        emailVerified: true,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    },
  });
}

async function stopQuotaAgent(
  db: TestDb,
  s: Awaited<ReturnType<typeof seed>>,
  agentId: number,
  reason: "quota_exceeded" | "network" | null = "quota_exceeded",
) {
  const reset = new Date(Date.now() + 60_000);
  await db
    .update(runtimes)
    .set({
      availableAdapters: [
        {
          id: "claude",
          name: "Claude",
          models: [
            { efforts: [], id: "sonnet" },
            { efforts: [], id: "opus" },
          ],
        },
      ],
    })
    .where(eq(runtimes.id, s.runtimeId));
  await connectTestRuntime(db, s.runtimeId);
  await db.update(tasks).set({ runtimeId: s.runtimeId }).where(eq(tasks.id, s.taskId));
  await db
    .update(agents)
    .set({
      state: "errored",
      pid: 4243,
      turnIncarnationId: crypto.randomUUID(),
      retryNotBefore: reset,
      retryReason: reason,
      lastErrorKind: reason ?? "quota_exceeded",
    })
    .where(eq(agents.id, agentId));
  await userCaller(db, s).stopAgent({
    commandId: ulid(),
    projectId: s.projectId,
    taskId: s.taskId,
    agentId,
  });
  await flushBackgroundWork();
  const [owner] = await db.select().from(agents).where(eq(agents.id, agentId));
  if (!owner?.turnIncarnationId) throw new Error("missing stopped incarnation");
  await handleRuntimeSignal(
    {
      type: "AgentExited",
      agentId: String(agentId),
      executionGeneration: owner.executionGeneration,
      spawnIncarnationId: owner.turnIncarnationId,
      exitCode: 0,
      signal: null,
      exitReason: "stopped",
    },
    testSignalContext({
      runtimeId: s.runtimeId,
      connectionId: s.authority.connectionId,
      sessionAuthority: s.authority,
      signalId: crypto.randomUUID(),
    }),
  );
  await flushBackgroundWork();
  const [stopped] = await db.select().from(agents).where(eq(agents.id, agentId));
  expect(stopped).toMatchObject({
    state: "unknown",
    pid: null,
    stopReason: "user_stop",
    retryNotBefore: reset,
    retryReason: reason,
  });
  vi.mocked(sendRuntimeCommand).mockClear();
  return reset;
}

async function spawnRequests(db: TestDb, agentId: number) {
  return db
    .select()
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.target, agentSpawnRepairTarget({ agentId, executionGeneration: 0 })),
        eq(taskEffects.effectKind, "agent_spawn_request"),
      ),
    );
}

describe("disabled quota policy holds automatic input", () => {
  it.each([false, true])(
    "holds due quota notices and results with queue membership %s",
    async (queued) => {
      const { db } = database;
      const s = await seed(db, queued);
      await db
        .update(agents)
        .set({ retryNotBefore: new Date(Date.now() + 60_000) })
        .where(eq(agents.id, s.coordinator.id));
      expect(await input(db, s, "worker_exited")).toEqual({ outcome: "queued" });
      expect(await input(db, s, "assignment_finished")).toEqual({ outcome: "queued" });
      await db
        .update(agents)
        .set({ retryNotBefore: s.reset })
        .where(eq(agents.id, s.coordinator.id));
      expect(await dispatchPendingInputsForAgent(db, s.coordinator.id)).toBe("queue");
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
      expect((await queuedRows(db, s.coordinator.id)).map((r) => r.dispatchClaimedAt)).toEqual([
        null,
        null,
      ]);
      const [agent] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      expect(agent?.retryNotBefore).toEqual(s.reset);
      expect(agent?.retryReason).toBe("quota_exceeded");
      if (!agent) throw new Error("missing agent");
      expect(automaticRecoveryRefusal(agent, new Date(), false)).toBe("quota_delay");
    },
  );

  it("holds a legacy NULL-reason quota marker past its reset", async () => {
    const { db } = database;
    const s = await seed(db, false, null);
    expect(await input(db, s)).toEqual({ outcome: "queued" });
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
  });

  it("delivers automatic input when the preference is enabled", async () => {
    const { db } = database;
    const s = await seed(db);
    await db.update(projects).set({ autoResumeOnQuota: true }).where(eq(projects.id, s.projectId));
    expect(await input(db, s)).toEqual({ outcome: "sent" });
    expect(sendRuntimeCommand).toHaveBeenCalledOnce();
  });

  it.each(["transaction", "direct"] as const)(
    "delivers user input after the %s user-action reset",
    async (mode) => {
      const { db } = database;
      const s = await seed(db);
      if (mode === "transaction") {
        await db.transaction(async (tx) => {
          const [agent] = await tx
            .select()
            .from(agents)
            .where(eq(agents.id, s.coordinator.id))
            .for("update");
          if (!agent) throw new Error("missing agent");
          await resetCounterForUserActionInTransaction(tx, agent);
        });
      } else await resetCounterForUserAction(db, s.coordinator.id);
      expect(await input(db, s, "review_notice")).toEqual({ outcome: "sent" });
      expect(sendRuntimeCommand).toHaveBeenCalledOnce();
      const [agent] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      expect(agent?.retryNotBefore).toBeNull();
      expect(agent?.retryReason).toBeNull();
    },
  );

  it.each(["due", "future"] as const)(
    "delivers authorized user chat with a %s reset while auto-resume stays disabled",
    async (when) => {
      const { db } = database;
      const s = await seed(db);
      if (when === "future")
        await db
          .update(agents)
          .set({ retryNotBefore: new Date(Date.now() + 60_000) })
          .where(eq(agents.id, s.coordinator.id));
      const caller = userCaller(db, s);
      await caller.sendCoordinatorInput({
        commandId: ulid(),
        projectId: s.projectId,
        taskId: s.taskId,
        text: "try again now",
      });
      await flushBackgroundWork();
      expect(sendRuntimeCommand).toHaveBeenCalledOnce();
      const [policy] = await db.select().from(projects).where(eq(projects.id, s.projectId));
      expect(policy?.autoResumeOnQuota).toBe(false);
    },
  );

  it("delivers an explicit user mention to a quota-parked worker", async () => {
    const { db } = database;
    const s = await seed(db, false, "quota_exceeded", true);
    if (!s.worker) throw new Error("missing worker");
    await db
      .update(agents)
      .set({
        state: "errored",
        pid: 4243,
        turnIncarnationId: crypto.randomUUID(),
        retryNotBefore: new Date(Date.now() + 60_000),
        retryReason: "quota_exceeded",
      })
      .where(eq(agents.id, s.worker.id));
    await userCaller(db, s).sendCoordinatorInput({
      commandId: ulid(),
      projectId: s.projectId,
      taskId: s.taskId,
      text: "[@worker](agent://worker) try again now",
    });
    await flushBackgroundWork();
    expect(
      vi
        .mocked(sendRuntimeCommand)
        .mock.calls.filter(
          ([, command]) => command.type === "SendInput" && command.agentId === String(s.worker?.id),
        ),
    ).toHaveLength(1);
    const [worker] = await db.select().from(agents).where(eq(agents.id, s.worker.id));
    expect(worker?.retryNotBefore).toBeNull();
    expect(worker?.retryReason).toBeNull();
  });

  it("releases quota when a user mention cancels a worker's queued shutdown", async () => {
    const { db } = database;
    const s = await seed(db, false, "quota_exceeded", true);
    if (!s.worker) throw new Error("missing worker");
    await db
      .update(agents)
      .set({
        state: "errored",
        pid: 4243,
        turnIncarnationId: crypto.randomUUID(),
        retryNotBefore: new Date(Date.now() + 60_000),
        retryReason: "quota_exceeded",
        dreamingQueuedAt: new Date(),
      })
      .where(eq(agents.id, s.worker.id));
    await userCaller(db, s).sendCoordinatorInput({
      commandId: ulid(),
      projectId: s.projectId,
      taskId: s.taskId,
      text: "[@worker](agent://worker) stay and retry",
    });
    await flushBackgroundWork();
    const [worker] = await db.select().from(agents).where(eq(agents.id, s.worker.id));
    expect(worker).toMatchObject({
      dreamingQueuedAt: null,
      retryNotBefore: null,
      retryReason: null,
    });
    expect(
      vi
        .mocked(sendRuntimeCommand)
        .mock.calls.filter(
          ([, command]) => command.type === "SendInput" && command.agentId === String(s.worker?.id),
        ),
    ).toHaveLength(1);
  });

  it("rolls back a stopped target's quota release when its assignment is rejected", async () => {
    const { db } = database;
    const s = await seed(db, false, "quota_exceeded", true);
    if (!s.worker) throw new Error("missing worker");
    const workerId = s.worker.id;
    const reset = await stopQuotaAgent(db, s, workerId);
    await expect(
      db.transaction(async (tx) => {
        const outcome = await prepareNewTodoTargetInTransaction(tx, {
          taskId: s.taskId,
          agentId: workerId,
          actor: "user",
          notificationId: ulid(),
        });
        expect(outcome).toMatchObject({ write: "clear_stop", reserve: true });
        const [worker] = await tx.select().from(agents).where(eq(agents.id, workerId));
        expect(worker?.retryNotBefore).toBeNull();
        throw new Error("assignment rejected");
      }),
    ).rejects.toThrow("assignment rejected");
    const [worker] = await db.select().from(agents).where(eq(agents.id, workerId));
    expect(worker).toMatchObject({
      retryNotBefore: reset,
      retryReason: "quota_exceeded",
      stopReason: "user_stop",
    });
    expect(await spawnRequests(db, workerId)).toHaveLength(0);
    expect(await queuedRows(db, workerId)).toHaveLength(0);
  });

  it("keeps stopped-coordinator chat stopped after releasing its disabled quota marker", async () => {
    const { db } = database;
    const s = await seed(db);
    await stopQuotaAgent(db, s, s.coordinator.id);
    await userCaller(db, s).sendCoordinatorInput({
      commandId: ulid(),
      projectId: s.projectId,
      taskId: s.taskId,
      text: "chat after Stop",
    });
    await flushBackgroundWork();
    const [coordinator] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
    expect(coordinator).toMatchObject({
      retryNotBefore: null,
      retryReason: null,
      stopReason: "user_stop",
      pid: null,
    });
    expect(await spawnRequests(db, s.coordinator.id)).toHaveLength(0);
    expect(await queuedRows(db, s.coordinator.id)).toHaveLength(0);
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
  });

  it("Start recovers a user-stopped coordinator under disabled quota policy once", async () => {
    const { db } = database;
    const s = await seed(db);
    await stopQuotaAgent(db, s, s.coordinator.id);
    const caller = userCaller(db, s);
    const request = {
      commandId: ulid(),
      projectId: s.projectId,
      taskId: s.taskId,
      agentId: s.coordinator.id,
    };
    await caller.respawnAgent(request);
    await flushBackgroundWork();
    await caller.respawnAgent(request);
    await flushBackgroundWork();
    const [coordinator] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
    expect(coordinator).toMatchObject({
      retryNotBefore: null,
      retryReason: null,
      stopReason: null,
    });
    expect(await spawnRequests(db, s.coordinator.id)).toHaveLength(1);
    expect(
      vi
        .mocked(sendRuntimeCommand)
        .mock.calls.filter(([, command]) => command.type === "SpawnAgent"),
    ).toHaveLength(1);
  });

  it.each(["quota_exceeded", null] as const)(
    "revives a user-stopped worker with quota reason %s and delivers its mention once",
    async (reason) => {
      const { db } = database;
      const s = await seed(db, false, "quota_exceeded", true);
      if (!s.worker) throw new Error("missing worker");
      const workerId = s.worker.id;
      await stopQuotaAgent(db, s, workerId, reason);
      const caller = userCaller(db, s);
      const request = {
        commandId: ulid(),
        projectId: s.projectId,
        taskId: s.taskId,
        text: "[@worker](agent://worker) try again after Stop",
      };
      await caller.sendCoordinatorInput(request);
      await flushBackgroundWork();
      await caller.sendCoordinatorInput(request);
      await flushBackgroundWork();
      const [worker] = await db.select().from(agents).where(eq(agents.id, workerId));
      expect(worker).toMatchObject({
        intentionalStopAt: null,
        stopReason: null,
        retryNotBefore: null,
        retryReason: null,
      });
      expect(await spawnRequests(db, workerId)).toHaveLength(1);
      expect((await queuedRows(db, workerId)).map((row) => row.kind)).toEqual(["assignment"]);
      expect(await db.select().from(todos).where(eq(todos.targetAgentId, workerId))).toHaveLength(
        1,
      );
      await runEffectSweep(db, { kinds: ["agent_spawn_request"] });
      await runEffectSweep(db, { kinds: ["runtime_spawn"] });
      expect(
        vi
          .mocked(sendRuntimeCommand)
          .mock.calls.filter(([, command]) => command.type === "SpawnAgent"),
      ).toHaveLength(1);
      const [spawning] = await db.select().from(agents).where(eq(agents.id, workerId));
      if (!spawning?.turnIncarnationId) throw new Error("missing spawn incarnation");
      await handleRuntimeSignal(
        {
          type: "AgentSpawned",
          agentId: String(workerId),
          executionGeneration: spawning.executionGeneration,
          spawnIncarnationId: spawning.turnIncarnationId,
          pid: 4343,
          turnEpoch: spawning.turnEpoch,
        },
        testSignalContext({
          runtimeId: s.runtimeId,
          connectionId: s.authority.connectionId,
          sessionAuthority: s.authority,
          signalId: crypto.randomUUID(),
        }),
      );
      await handleRuntimeSignal(
        {
          type: "AgentStateChanged",
          agentId: String(workerId),
          executionGeneration: spawning.executionGeneration,
          spawnIncarnationId: spawning.turnIncarnationId,
          turnEpoch: spawning.turnEpoch,
          state: { newState: "idle" },
        },
        testSignalContext({
          runtimeId: s.runtimeId,
          connectionId: s.authority.connectionId,
          sessionAuthority: s.authority,
          signalId: crypto.randomUUID(),
        }),
      );
      await flushBackgroundWork();
      await dispatchPendingInputsForAgent(db, workerId);
      await dispatchPendingInputsForAgent(db, workerId);
      const sent = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.filter(
          ([, command]) => command.type === "SendInput" && command.agentId === String(workerId),
        );
      expect(sent).toHaveLength(1);
      const command = sent[0]?.[1];
      if (command?.type !== "SendInput") throw new Error("missing assignment input");
      expect(command.text).toContain("try again after Stop");
      expect((await queuedRows(db, workerId))[0]?.dispatchClaimedAt).toBeInstanceOf(Date);
      expect(await spawnRequests(db, workerId)).toHaveLength(1);
    },
  );

  it.each([
    { enabled: true, reason: "quota_exceeded" },
    { enabled: true, reason: null },
    { enabled: false, reason: "network" },
  ] as const)(
    "retains a stopped worker retry on mention for policy $enabled and reason $reason",
    async ({ enabled, reason }) => {
      const { db } = database;
      const s = await seed(db, false, "quota_exceeded", true);
      if (!s.worker) throw new Error("missing worker");
      await db
        .update(projects)
        .set({ autoResumeOnQuota: enabled })
        .where(eq(projects.id, s.projectId));
      const reset = await stopQuotaAgent(db, s, s.worker.id, reason);
      await userCaller(db, s).sendCoordinatorInput({
        commandId: ulid(),
        projectId: s.projectId,
        taskId: s.taskId,
        text: "[@worker](agent://worker) keep the scheduled retry",
      });
      await flushBackgroundWork();
      const [worker] = await db.select().from(agents).where(eq(agents.id, s.worker.id));
      expect(worker?.retryNotBefore).toEqual(reset);
      expect(worker?.retryReason).toBe(reason);
      expect(await spawnRequests(db, s.worker.id)).toHaveLength(0);
      expect(await queuedRows(db, s.worker.id)).toHaveLength(1);
      expect(
        vi
          .mocked(sendRuntimeCommand)
          .mock.calls.filter(
            ([, command]) => "agentId" in command && command.agentId === String(s.worker?.id),
          ),
      ).toHaveLength(0);
    },
  );

  it.each([
    { enabled: true, reason: "quota_exceeded" },
    { enabled: true, reason: null },
    { enabled: false, reason: "overloaded" },
    { enabled: false, reason: "network" },
    { enabled: false, reason: "rate_limited" },
  ] as const)(
    "keeps the scheduled retry on user chat for policy $enabled and reason $reason",
    async ({ enabled, reason }) => {
      const { db } = database;
      const s = await seed(db);
      const reset = new Date(Date.now() + 60_000);
      await db
        .update(projects)
        .set({ autoResumeOnQuota: enabled })
        .where(eq(projects.id, s.projectId));
      await db
        .update(agents)
        .set({ retryNotBefore: reset, retryReason: reason })
        .where(eq(agents.id, s.coordinator.id));
      await userCaller(db, s).sendCoordinatorInput({
        commandId: ulid(),
        projectId: s.projectId,
        taskId: s.taskId,
        text: "user chat",
      });
      await flushBackgroundWork();
      const [agent] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      expect(agent?.retryNotBefore).toEqual(reset);
      expect(agent?.retryReason).toBe(reason);
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    },
  );

  it("rolls back a user quota release when its input transaction fails", async () => {
    const { db } = database;
    const s = await seed(db);
    await expect(
      db.transaction(async (tx) => {
        const [agent] = await tx
          .select()
          .from(agents)
          .where(eq(agents.id, s.coordinator.id))
          .for("update");
        if (!agent) throw new Error("missing agent");
        await resetCounterForUserActionInTransaction(tx, agent);
        throw new Error("input rejected");
      }),
    ).rejects.toThrow("input rejected");
    const [agent] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
    expect(agent?.retryNotBefore).toEqual(s.reset);
    expect(agent?.retryReason).toBe("quota_exceeded");
  });

  it("re-enable wakes dispatch and its existing runtime drain sends held input", async () => {
    const { db } = database;
    const s = await seed(db);
    await input(db, s, "assignment_finished");
    await db.delete(schedulerWakeups);
    await mutateProjectQuotaPolicy(db, s.projectId, true, async (tx) => {
      await tx
        .update(projects)
        .set({ autoResumeOnQuota: true })
        .where(eq(projects.id, s.projectId));
    });
    expect(await db.select().from(schedulerWakeups)).toHaveLength(1);
    await drainPendingInputsForRuntime(db, s.runtimeId);
    expect(sendRuntimeCommand).toHaveBeenCalledOnce();
    expect((await queuedRows(db, s.coordinator.id))[0]?.dispatchClaimedAt).toBeInstanceOf(Date);
  });

  it("rechecks policy after claiming and before the locked socket send", async () => {
    const { db } = database;
    const s = await seed(db);
    await input(db, s);
    await db.update(projects).set({ autoResumeOnQuota: true }).where(eq(projects.id, s.projectId));
    const socketSend = vi.fn();
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      await runSendBoundary(args, socketSend);
      return { v: RUNTIME_PROTOCOL_VERSION, kind: "commandAck", commandId: "test", accepted: true };
    });
    await dispatchPendingInputsForAgent(db, s.coordinator.id, {
      onClaimCommitted: async () => {
        await db
          .update(projects)
          .set({ autoResumeOnQuota: false })
          .where(eq(projects.id, s.projectId));
      },
    });
    expect(socketSend).not.toHaveBeenCalled();
    expect((await queuedRows(db, s.coordinator.id))[0]?.dispatchClaimedAt).toBeNull();
    const [agent] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
    expect(agent?.retryNotBefore).toEqual(s.reset);
  });

  it("does not arm a dead agent or convert an already-armed request under disabled policy", async () => {
    const { db } = database;
    const s = await seed(db);
    await db
      .update(agents)
      .set({ state: "unknown", pid: null, restartAttempts: 3, autoStartCount: 2 })
      .where(eq(agents.id, s.coordinator.id));
    expect(await input(db, s)).toEqual({ outcome: "queued" });
    expect(
      await db.select().from(taskEffects).where(eq(taskEffects.effectKind, "agent_spawn_request")),
    ).toHaveLength(0);
    const armed = await armAgentSpawnRepairInTransaction(db, {
      taskId: s.taskId,
      agentId: s.coordinator.id,
      executionGeneration: 0,
    });
    if (!armed) throw new Error("missing spawn request");
    const [effect] = await db
      .update(taskEffects)
      .set({
        state: "leased",
        attemptState: "claimed",
        leaseToken: "quota-lease",
        leaseExpiresAt: new Date(Date.now() + 60_000),
      })
      .where(eq(taskEffects.id, armed.effectId))
      .returning();
    if (!effect?.leaseExpiresAt) throw new Error("missing claimed effect");
    await connectTestRuntime(db, s.runtimeId, { session: s.authority });
    expect(
      await runEffectSweep(db, {
        claimedEffects: [
          {
            ...effect,
            state: "leased",
            leaseToken: "quota-lease",
            leaseExpiresAt: effect.leaseExpiresAt,
            attemptState: "claimed",
          },
        ],
      }),
    ).toMatchObject({ claimed: 1, failed: 1 });
    const [retained] = await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
    expect(retained).toMatchObject({ state: "pending", leaseToken: null, leaseExpiresAt: null });
    expect(retained?.lastError).toContain("quota_delay");
    expect(retained?.retryNotBefore?.getTime()).toBeGreaterThan(Date.now());
    expect(
      await db
        .select()
        .from(taskEffects)
        .where(and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "runtime_spawn"))),
    ).toHaveLength(0);
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
    const [agent] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
    expect(agent?.state).toBe("unknown");
    expect(agent?.retryNotBefore).toEqual(s.reset);
    const manualRequest = {
      projectId: s.projectId,
      taskId: s.taskId,
      agentId: s.coordinator.id,
      commandId: ulid(),
      userId: s.userId,
    };
    await requestBrowserAgentRespawn(db, manualRequest);
    await flushBackgroundWork();

    expect(
      (await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id)))[0],
    ).toMatchObject({
      state: "succeeded",
      payload: { restartBudget: "manual_reset" },
    });
    expect(
      await db
        .select()
        .from(taskEffects)
        .where(and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "runtime_spawn"))),
    ).toHaveLength(1);
    await requestBrowserAgentRespawn(db, manualRequest);
    await flushBackgroundWork();
    expect(
      vi
        .mocked(sendRuntimeCommand)
        .mock.calls.filter(([, command]) => command.type === "SpawnAgent"),
    ).toHaveLength(1);
    expect(
      (await db.select().from(agents).where(eq(agents.id, s.coordinator.id)))[0],
    ).toMatchObject({
      restartAttempts: 0,
      autoStartCount: 0,
      retryNotBefore: null,
      retryReason: null,
    });
  });
  it("lifts the exact pending physical start backoff without replacing its incarnation or retry episode", async () => {
    const { db } = database;
    const s = await seed(db);
    await db
      .update(agents)
      .set({ state: "unknown", pid: null })
      .where(eq(agents.id, s.coordinator.id));
    await dispatchManualAgentSpawn(db, {
      taskId: s.taskId,
      agentId: s.coordinator.id,
      executionGeneration: 0,
    });
    const [child] = await db
      .select()
      .from(taskEffects)
      .where(and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "runtime_spawn")));
    if (!child) throw new Error("physical owner missing");
    expect(child).toMatchObject({ state: "pending", attemptState: null });
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
    const retryAt = new Date(Date.now() + 60_000);
    const episodeAt = new Date();
    expect(
      await rearmEffect(db, child.id, {
        availableAt: retryAt,
        predicate: eq(taskEffects.state, "pending"),
        changes: {
          retryNotBefore: retryAt,
          retryAttempts: 1,
          retryFirstFailedAt: episodeAt,
          retryLastError: "retry episode",
        },
      }),
    ).toHaveLength(1);
    await connectTestRuntime(db, s.runtimeId, { session: s.authority });
    const request = {
      projectId: s.projectId,
      taskId: s.taskId,
      agentId: s.coordinator.id,
      commandId: ulid(),
      userId: s.userId,
    };
    await requestBrowserAgentRespawn(db, request);
    await flushBackgroundWork();
    const [after] = await db.select().from(taskEffects).where(eq(taskEffects.id, child.id));
    expect(after).toMatchObject({
      state: "ambiguous",
      spawnIncarnationId: child.spawnIncarnationId,
      retryNotBefore: null,
      retryAttempts: 1,
      retryFirstFailedAt: episodeAt,
    });
    await requestBrowserAgentRespawn(db, request);
    await flushBackgroundWork();
    expect(
      vi
        .mocked(sendRuntimeCommand)
        .mock.calls.filter(([, command]) => command.type === "SpawnAgent"),
    ).toHaveLength(1);
    expect(
      await db
        .select()
        .from(taskEffects)
        .where(and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "runtime_spawn"))),
    ).toHaveLength(1);
  });

  it.each([
    { kind: "agent_spawn_request", state: "leased", identity: "exact" },
    { kind: "agent_spawn_request", state: "ambiguous", identity: "exact" },
    { kind: "runtime_spawn", state: "leased", identity: "exact" },
    { kind: "runtime_spawn", state: "ambiguous", identity: "exact" },
    { kind: "runtime_spawn", state: "pending", identity: "wrong-runtime" },
    { kind: "runtime_spawn", state: "pending", identity: "wrong-incarnation" },
  ] as const)(
    "does not lift $kind $state backoff for $identity ownership",
    async ({ kind, state, identity }) => {
      const { db } = database;
      const s = await seed(db);
      await db
        .update(agents)
        .set({ state: "unknown", pid: null })
        .where(eq(agents.id, s.coordinator.id));
      await connectTestRuntime(db, s.runtimeId, { session: s.authority });
      const [owner] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      if (!owner?.turnIncarnationId) throw new Error("process identity missing");
      const runtime =
        identity === "wrong-runtime"
          ? (await createTestRuntime(db, { accountId: s.accountId })).runtimeId
          : s.runtimeId;
      const retryAt = new Date(Date.now() + 60_000);
      const id = ulid();
      const [effect] = await db
        .insert(taskEffects)
        .values({
          id,
          taskId: s.taskId,
          originKey: `test:${id}`,
          originCycle: 1,
          effectKind: kind,
          target:
            kind === "agent_spawn_request"
              ? `${owner.id}:${owner.executionGeneration}`
              : String(owner.id),
          state,
          availableAt: retryAt,
          retryNotBefore: retryAt,
          retryAttempts: 1,
          retryFirstFailedAt: new Date(),
          retryLastError: "quota_delay",
          payload: {
            restartBudget: "none",
            ...(kind === "runtime_spawn" ? { requestId: ulid() } : {}),
          },
          ...(kind === "runtime_spawn"
            ? {
                runtimeId: runtime,
                agentId: String(owner.id),
                executionGeneration: owner.executionGeneration,
                spawnIncarnationId:
                  identity === "wrong-incarnation" ? crypto.randomUUID() : owner.turnIncarnationId,
              }
            : {}),
          ...(state === "leased"
            ? { leaseToken: "held-manual-owner", leaseExpiresAt: retryAt, attemptState: "claimed" }
            : {}),
          ...(state === "ambiguous"
            ? { attemptState: "dispatched", dispatchedAt: new Date(), ambiguousAt: new Date() }
            : {}),
        })
        .returning();
      if (!effect) throw new Error("existing owner missing");
      await requestBrowserAgentRespawn(db, {
        projectId: s.projectId,
        taskId: s.taskId,
        agentId: owner.id,
        commandId: ulid(),
        userId: s.userId,
      });
      await flushBackgroundWork();
      const [after] = await db.select().from(taskEffects).where(eq(taskEffects.id, id));
      if (state !== "pending") expect(after).toEqual(effect);
      else
        expect(after).toMatchObject({
          state: effect.state,
          availableAt: effect.availableAt,
          retryNotBefore: effect.retryNotBefore,
          retryAttempts: effect.retryAttempts,
          retryFirstFailedAt: effect.retryFirstFailedAt,
          runtimeId: effect.runtimeId,
          executionGeneration: effect.executionGeneration,
          spawnIncarnationId: effect.spawnIncarnationId,
        });
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
      expect(
        (await db.select().from(projects).where(eq(projects.id, s.projectId)))[0]
          ?.autoResumeOnQuota,
      ).toBe(false);
    },
  );
});
