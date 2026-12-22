import { updateTaskPolicy } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { formatTaskRef } from "@/lib/unc-ref";
import {
  agents,
  artifacts,
  events,
  pendingAgentInputs,
  pollGuardrailEpisodes,
  resultAttempts,
  validations,
  runtimes,
  schedulerWakeups,
  taskEffects,
  tasks,
  todos,
} from "@/server/db/schema";
import {
  markRuntimeReady,
  markRuntimeUnready,
  registerStubRuntimeSocket,
  resetRuntimeConnectionsForTests,
  stubRuntimeSocketForTests,
  type LocalReadySession,
} from "@/server/runtime/connection";
import WebSocket from "ws";
import { RUNTIME_PROTOCOL_VERSION, serializeControlPlaneMessage } from "@/server/runtime/protocol";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { startSchedulerWorker } from "@/server/scheduler/worker";
import { requestDispatch } from "@/server/scheduler/wakeups";
import { observePersistedPollEpisode } from "@/server/mcp/poll-loop";
import {
  tryIncrementAndMaybeError,
  SYSTEM_INPUT_LOOP_THRESHOLD,
} from "@/server/engine/system-input-counter";
import {
  maybeFireGoalIdleNudge,
  maybeFireWorkerWorkUnintegratedNudge,
} from "@/server/engine/quiescence-nudges";
import { drainPendingInputsForRuntime } from "@/server/engine/delivery";
import { EmittedSystemInputs } from "@/server/engine/pending-input-insert";
import {
  appendAgentCreatedBaseline,
  appendAndProjectTaskLifecycle,
} from "@/server/lifecycle/projector";
import { taskStates } from "@/server/db/schema";
import { armFollowupRepair } from "@/server/scheduler/due-work-producers";
import { registerSchedulerDueWorkJobs } from "@/server/scheduler/due-work-jobs";
import { startDueWorkRunner } from "@/server/scheduler/due-work";
import { appendDreamLifecycle, reportDreamSpawned } from "../helpers/idle-dream-wake";
import { reserveDreamInput } from "@/server/engine/dream-input";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, mcpTaskState, createValidatorTopology } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { acceptRuntimeCommand } from "../helpers/runtime-command-mocks";
import { armAgentSpawnRepairInTransaction } from "@/server/engine/spawn-repair";
import { runSocketFreeEffects } from "@/server/task-state/effects/dispatcher";
import {
  dispatchArmedRuntimeSpawn,
  runtimeSpawnAttemptFromEffect,
} from "@/server/task-state/effects/runtime-spawn";
import { commitResultSubmission } from "@/server/engine/results/submission";
import { retryResultPublication } from "@/server/engine/results/publication";
import { invalidateChangedFrozenResultInputs } from "@/server/engine/results/invalidation";
import { seedProjectGitToken } from "../helpers/secrets";
import { hostExecutionTarget, type TestRepository } from "../helpers/fixtures";
import { prepareValidatorInstance } from "@/server/engine/goal-validator-instances";
import { openRound } from "@/server/engine/validation-rounds";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";
import { seedSubmittedResultV2 } from "../helpers/result-fixtures";
import { NOW, at } from "../helpers/scheduler-foundation";

const sessions: LocalReadySession[] = [];
const capabilities = [
  "mcp-stdio-v1",
  "repository-bound-reads-v1",
  "repository-bound-push-v1",
  "pinned-publication-v1",
  "pinned-merge-v1",
];
function exposeLocalSession(selected: LocalReadySession) {
  // Both replicas' sessions remain current in PostgreSQL. Only the replica
  // under test may see its socket and execute a local pass.
  for (const session of sessions) {
    const { runtimeId, connectionId, activeConnectionSeq } = session;
    const socket = stubRuntimeSocketForTests(runtimeId);
    if (!socket) throw new Error("Missing replica's test socket");
    const local = session === selected;
    Object.defineProperty(socket, "readyState", {
      value: local ? WebSocket.OPEN : WebSocket.CLOSED,
    });
    if (local) markRuntimeReady(runtimeId, connectionId, activeConnectionSeq);
    else markRuntimeUnready(runtimeId, connectionId, activeConnectionSeq);
  }
}
vi.mock("@/server/runtime/commands", async (original) => {
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  return {
    ...(await original<typeof import("@/server/runtime/commands")>()),
    sendRuntimeCommand: checkedRuntimeCommandMock(),
  };
});
let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
beforeEach(async () => {
  ({ db, pglite } = await createTestDatabase());
  sessions.length = 0;
  resetRuntimeConnectionsForTests();
  vi.mocked(sendRuntimeCommand).mockReset();
  vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
    serializeControlPlaneMessage({
      v: RUNTIME_PROTOCOL_VERSION,
      kind: "command",
      commandId: args[4] ?? ulid(),
      command: args[1],
    });
    const ack = await acceptRuntimeCommand(...args);
    return args[1].type === "InterruptAgent"
      ? { ...ack, result: { status: "applied" as const } }
      : ack;
  });
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  vi.setSystemTime(NOW);
});
afterEach(async () => {
  sessions.length = 0;
  resetRuntimeConnectionsForTests();
  vi.useRealTimers();
  await destroyTestDatabase(pglite);
});

async function fixture(withWorker = false, repository?: TestRepository | false) {
  const f = await scaffoldTask(db, {
    withWorker,
    coordinatorState: "idle",
    workerState: "idle",
    requirePlanApproval: false,
    repository,
  });
  for (let replica = 0; replica < 2; replica++) {
    const { runtimeId } = await createTestRuntime(db, {
      accountId: f.accountId,
    });
    const session = registerStubRuntimeSocket(runtimeId, capabilities);
    await db
      .update(runtimes)
      .set({
        status: "connected",
        activeConnectionId: session.connectionId,
        activeConnectionSeq: session.activeConnectionSeq,
        connectionLeaseAt: NOW,
        capabilities,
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
        lastUsageProbeAt: NOW,
        worktreeSweepDueAt: at(3_600_000),
        safetyCheckAt: null,
      })
      .where(eq(runtimes.id, runtimeId));
    sessions.push(session);
  }
  const a = sessions[0],
    b = sessions[1];
  if (!a || !b) throw new Error("missing sessions");
  const execution = await hostExecutionTarget(db, f.projectId);
  await db
    .update(agents)
    .set({ executionRepo: execution.snapshot, executionProjectId: execution.project.id })
    .where(eq(agents.taskId, f.taskId));
  const incarnation = crypto.randomUUID();
  await db
    .update(agents)
    .set({
      runtimeId: b.runtimeId,
      pid: 42,
      sessionId: "coordinator-session",
      turnIncarnationId: incarnation,
      turnEpoch: 3,
    })
    .where(eq(agents.id, f.coordinator.id));
  await db.update(tasks).set({ runtimeId: b.runtimeId }).where(eq(tasks.id, f.taskId));
  const [coordinator] = await db.select().from(agents).where(eq(agents.id, f.coordinator.id));
  if (!coordinator) throw new Error("missing coordinator");
  await db.delete(schedulerWakeups);
  exposeLocalSession(a);
  return { ...f, a, b, coordinator, incarnation };
}
async function poll(session: LocalReadySession, now = NOW) {
  exposeLocalSession(session);
  const errors: Error[] = [],
    logs: string[] = [];
  const worker = startSchedulerWorker(db, {
    now: () => now,
    localSessions: () => [session],
    deps: {
      log: (message) => {
        logs.push(message);
      },
    },
    onError: (error) => {
      errors.push(error);
    },
  });
  try {
    await worker.poll();
  } finally {
    await worker.stop();
  }
  expect(errors).toEqual([]);
  expect(logs.filter((message) => message.includes("failed"))).toEqual([]);
}
async function goal(f: Awaited<ReturnType<typeof fixture>>) {
  await updateTaskPolicy(db, f.taskId, {
    kind: "goal",
    content: "Ship the feature",
    progressPct: 60,
  });
  const id = ulid();

  return id;
}
async function expectRemoteInput(f: Awaited<ReturnType<typeof fixture>>) {
  const [input] = await db
    .select()
    .from(pendingAgentInputs)
    .where(eq(pendingAgentInputs.targetAgentId, f.coordinator.id));
  expect(input).toMatchObject({ dispatchClaimedAt: null, deliveryAttemptId: null });
  expect(sendRuntimeCommand).not.toHaveBeenCalled();
  await drainPendingInputsForRuntime(db, f.a.runtimeId);
  expect(sendRuntimeCommand).not.toHaveBeenCalled();
  expect(
    (
      await db.select().from(schedulerWakeups).where(eq(schedulerWakeups.runtimeId, f.b.runtimeId))
    )[0]?.dueAt,
  ).not.toBeNull();
  await poll(f.b);
  expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
  expect(vi.mocked(sendRuntimeCommand).mock.calls[0]?.[0]).toBe(f.b.runtimeId);
  expect(
    (
      await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.id, input?.id ?? "missing"))
    )[0]?.dispatchClaimedAt,
  ).not.toBeNull();
}

describe("committed producers wake the socket owner without a safety scan", () => {
  it("a poll threshold crossed after a pass arms B's exact interrupt deadline", async () => {
    const f = await fixture(true);
    if (!f.worker) throw new Error("missing worker");
    await db.update(agents).set({ state: "working" }).where(eq(agents.id, f.coordinator.id));
    await db.insert(todos).values({
      id: ulid(),
      taskId: f.taskId,
      seq: 1,
      content: "answer",
      kind: "question",
      targetType: "agent",
      targetAgentId: f.worker.id,
      createdByAgentId: f.coordinator.id,
      completed: false,
    });
    await requestDispatch(db, f.b.runtimeId, { now: NOW });
    await poll(f.b);
    vi.mocked(sendRuntimeCommand).mockClear();
    const wire = formatTaskRef(f.projectSlug, 1);
    const session = {
      agentId: f.coordinator.id,
      taskId: f.taskId,
      taskWire: wire,
      projectId: f.projectId,
      role: "coordinator" as const,
      taskKind: "regular" as const,
      requirePlanApproval: false,
      taskState: mcpTaskState("running"),
      validationEffort: "off" as const,
    };
    for (let count = 0; count < 8; count++)
      await observePersistedPollEpisode(db, session, "read", { ref: wire });
    const [episode] = await db
      .select()
      .from(pollGuardrailEpisodes)
      .where(eq(pollGuardrailEpisodes.agentId, f.coordinator.id));
    if (!episode?.interruptDueAt) throw new Error("missing interrupt deadline");
    const due = episode.interruptDueAt;
    expect(
      (
        await db
          .select()
          .from(schedulerWakeups)
          .where(eq(schedulerWakeups.runtimeId, f.b.runtimeId))
      )[0]?.dueAt,
    ).toEqual(due);
    await poll(f.a, due);
    await poll(f.b, new Date(due.getTime() - 1));
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
    await poll(f.b, due);
    expect(
      vi
        .mocked(sendRuntimeCommand)
        .mock.calls.filter(([, command]) => command.type === "InterruptAgent"),
    ).toHaveLength(1);
    expect(
      (
        await db
          .select()
          .from(pollGuardrailEpisodes)
          .where(eq(pollGuardrailEpisodes.id, episode.id))
      )[0]?.actions.interrupt?.status,
    ).toBe("applied");
  });

  it("the nudge-loop breaker on A stops B's process through B's durable wakeup", async () => {
    const f = await fixture();
    await db
      .update(agents)
      .set({ systemInputCount: SYSTEM_INPUT_LOOP_THRESHOLD - 1 })
      .where(eq(agents.id, f.coordinator.id));
    expect(
      await tryIncrementAndMaybeError(db, {
        taskId: f.taskId,
        agentId: f.coordinator.id,
        kind: "incomplete_todos_nudge",
        expectedExecutionGeneration: 0,
      }),
    ).toEqual({ allowed: true, errored: true });
    const [effect] = await db
      .select()
      .from(taskEffects)
      .where(eq(taskEffects.effectKind, "runtime_stop"));
    expect(effect).toMatchObject({
      runtimeId: f.b.runtimeId,
      state: "pending",
      attempts: 0,
      leaseToken: null,
    });
    await poll(f.a);
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
    await poll(f.b);
    expect(
      vi
        .mocked(sendRuntimeCommand)
        .mock.calls.filter(([, command]) => command.type === "StopAgent"),
    ).toHaveLength(1);
    expect(
      (
        await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.id, effect?.id ?? "missing"))
      )[0]?.state,
    ).toBe("succeeded");
  });

  it("the goal-idle nudge reserved on A is delivered by B", async () => {
    const f = await fixture();
    await goal(f);
    expect(await maybeFireGoalIdleNudge(db, f.taskId, f.coordinator)).toBe(true);
    expect(await maybeFireGoalIdleNudge(db, f.taskId, f.coordinator)).toBe(false);
    await expectRemoteInput(f);
  });

  it("the unintegrated-worker nudge reserved on A is delivered by B", async () => {
    const f = await fixture(true);
    if (!f.worker) throw new Error("missing worker");
    await db.insert(artifacts).values({
      seq: 2,
      id: ulid(),
      taskId: f.taskId,
      agentId: f.worker.id,
      type: "commit",
      title: "worker commit",
      refData: { sha: "a".repeat(40), branch: "worker", message: "unintegrated" },
      createdAt: NOW,
    });
    // The nudge requires the runtime's own idle report for the coordinator.
    await db.insert(events).values({
      id: ulid(),
      taskId: f.taskId,
      agentId: f.coordinator.id,
      eventType: "AgentStateChanged",
      source: "runtime",
      payload: {
        type: "AgentStateChanged",
        agentId: String(f.coordinator.id),
        state: { newState: "idle" },
      },
    });
    expect(await maybeFireWorkerWorkUnintegratedNudge(db, f.taskId, f.coordinator)).toBe(true);
    await expectRemoteInput(f);
  });

  it("B drops a queued dream prompt after its owner changes between reservation and drain", async () => {
    const f = await fixture();
    const dreamingAt = NOW;
    await db
      .update(agents)
      .set({ dreamingRequestedAt: dreamingAt })
      .where(eq(agents.id, f.coordinator.id));
    const [dreaming] = await db.select().from(agents).where(eq(agents.id, f.coordinator.id));
    if (!dreaming) throw new Error("missing dream owner");
    await db.transaction((tx) =>
      reserveDreamInput(tx, dreaming, "dream prompt", new EmittedSystemInputs()),
    );
    expect(await db.select().from(pendingAgentInputs)).toHaveLength(1);
    await db
      .update(agents)
      .set({ executionGeneration: 1, turnIncarnationId: crypto.randomUUID() })
      .where(eq(agents.id, f.coordinator.id));
    await poll(f.b);
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
    expect(await db.select().from(pendingAgentInputs)).toEqual([]);
  });
});

describe("socket-free follow-up source recovery", () => {
  it("the B job repairs a committed source with no later reopen or cleanup producer", async () => {
    const f = await fixture();
    const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, f.taskId));
    if (!state) throw new Error("missing task state");
    const closed = await db.transaction((tx) =>
      appendAndProjectTaskLifecycle(tx, {
        taskId: f.taskId,
        previousLifecycleEventId: state.lastLifecycleEventId,
        dedupeKey: "followup-close",
        source: "user",
        payload: { type: "TaskCompleted", cycle: 1, cause: "user" },
      }),
    );
    expect(closed.applied).toBe(true);
    await appendDreamLifecycle(db, f.coordinator.id, {
      type: "AgentLifecycleExited",
      agentId: f.coordinator.id,
      runtimeId: f.b.runtimeId,
      executionGeneration: 0,
      spawnIncarnationId: f.incarnation,
      exitCode: 0,
      signal: null,
      reason: "stopped",
    });
    await db.insert(taskEffects).values({
      id: ulid(),
      taskId: f.taskId,
      originCycle: 1,
      originKey: `lifecycle:${closed.event.id}`,
      effectKind: "worktree_cleanup",
      target: String(f.coordinator.id),
      state: "succeeded",
      payload: {
        worktreePath: f.coordinator.worktreePath,
        runtimeId: f.b.runtimeId,
        executionGeneration: 0,
        spawnIncarnationId: f.incarnation,
      },
    });
    const sourceId = ulid();
    await db.transaction(async (tx) => {
      await tx.insert(events).values({
        id: sourceId,
        taskId: f.taskId,
        eventType: "UserChat",
        source: "user",
        payload: {
          type: "UserChat",
          userId: f.userId,
          text: "Continue from this source alone",
          followupIntent: { kind: "closed_success_followup", cycle: 1 },
        },
      });
      await armFollowupRepair(tx, sourceId, { now: NOW });
    });
    expect(await db.select().from(pendingAgentInputs)).toEqual([]);
    const unregister = registerSchedulerDueWorkJobs(db);
    const errors: string[] = [];
    const runner = startDueWorkRunner(db, {
      now: () => NOW,
      onError: (name, error) => {
        errors.push(`${name}: ${error.message}`);
      },
    });
    try {
      await runner.poll();
    } finally {
      await runner.stop();
      unregister();
    }
    expect(errors).toEqual([]);
    expect(
      (await db.select().from(events).where(eq(events.id, sourceId)))[0]?.followupInputEnqueuedAt,
    ).not.toBeNull();
    const [input] = await db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.triggeringEventId, sourceId));
    expect(input).toMatchObject({ targetAgentId: f.coordinator.id, dispatchClaimedAt: null });
    expect(input?.payload).toContain("Continue from this source alone");
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
    expect(
      (await db.select().from(taskStates).where(eq(taskStates.taskId, f.taskId)))[0],
    ).toMatchObject({ phase: "execute", cycle: 2 });
    await poll(f.b);
    expect(
      vi
        .mocked(sendRuntimeCommand)
        .mock.calls.some(([id, command]) => id === f.b.runtimeId && command.type === "SpawnAgent"),
    ).toBe(true);
  });
});

describe("foreign manual spawn handoff", () => {
  it("DB conversion and child adoption on A preserve B's unattempted spawn until B runs", async () => {
    const f = await fixture(true);
    if (!f.worker) throw new Error("missing worker");
    await db
      .update(agents)
      .set({ state: "unknown", pid: null, runtimeId: f.b.runtimeId })
      .where(eq(agents.id, f.worker.id));
    const request = {
      taskId: f.taskId,
      agentId: f.worker.id,
      executionGeneration: 0,
      restartBudget: "manual_reset" as const,
    };
    const parent = await armAgentSpawnRepairInTransaction(db, request);
    if (!parent) throw new Error("missing spawn repair");
    expect(
      await runSocketFreeEffects(db, {
        effectIds: [parent.effectId],
        localSessions: [f.a],
        now: NOW,
      }),
    ).toMatchObject({ claimed: 1, failed: 0 });
    const [child] = await db
      .select()
      .from(taskEffects)
      .where(eq(taskEffects.effectKind, "runtime_spawn"));
    if (!child) throw new Error("missing child");
    expect(child).toMatchObject({
      runtimeId: f.b.runtimeId,
      state: "pending",
      attempts: 0,
      leaseToken: null,
    });
    expect((await armAgentSpawnRepairInTransaction(db, request))?.effectId).toBe(child.id);
    expect(await dispatchArmedRuntimeSpawn(db, runtimeSpawnAttemptFromEffect(child))).toBe(
      "handed_off",
    );
    expect((await db.select().from(taskEffects).where(eq(taskEffects.id, child.id)))[0]).toEqual(
      child,
    );
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
    await poll(f.b);
    expect(
      vi
        .mocked(sendRuntimeCommand)
        .mock.calls.filter(([, command]) => command.type === "SpawnAgent"),
    ).toHaveLength(1);
    expect(
      (await db.select().from(taskEffects).where(eq(taskEffects.id, child.id)))[0]?.state,
    ).toBe("ambiguous");
    await reportDreamSpawned(db, f.worker.id);
    expect(
      (await db.select().from(taskEffects).where(eq(taskEffects.id, child.id)))[0]?.state,
    ).toBe("succeeded");
  });
});

describe("foreign recovery producers commit their wakeups", () => {
  it("explicit publication retry on A wakes B, rolls back with its caller, and B publishes", async () => {
    const f = await fixture(false, { repoUrl: "https://github.com/o/r", forgeRepoId: "7" });
    await seedProjectGitToken(db, f);
    const execution = await hostExecutionTarget(db, f.projectId);
    await db
      .update(agents)
      .set({
        executionRepo: execution.snapshot,
        worktreePath: "/tmp/foreign-publication",
      })
      .where(eq(agents.id, f.coordinator.id));
    const headSha = "a".repeat(40);
    await updateTaskPolicy(db, f.taskId, {
      deliveryCode: "required",
      resultRequirement: "required",
      validationEffort: "off",
    });
    await db.insert(artifacts).values({
      seq: 3,
      id: ulid(),
      taskId: f.taskId,
      projectId: f.projectId,
      agentId: f.coordinator.id,
      type: "commit",
      title: "Frozen head",
      refData: { branch: f.coordinator.branchName, sha: headSha },
    });
    const result = await commitResultSubmission(db, {
      taskId: f.taskId,
      projectId: f.projectId,
      coordinatorAgentId: f.coordinator.id,
      executionGeneration: 0,
      expectedCycle: 1,
      request: { commandId: "foreign-publication", summary: "Publish this head", include: [] },
      repository: {
        kind: "repository_snapshot",
        branch: f.coordinator.branchName,
        headSha,
        provider: "github",
        prNumber: null,
        prUrl: null,
        mergeCommitSha: null,
        providerReceipt: null,
      },
    });
    const [armed] = await db
      .select()
      .from(taskEffects)
      .where(eq(taskEffects.effectKind, "result_publish"));
    if (!armed) throw new Error("missing publication owner");
    await db
      .update(taskEffects)
      .set({
        state: "dead",
        attempts: 5,
        lastError: "provider unavailable",
        availableAt: at(60_000),
      })
      .where(eq(taskEffects.id, armed.id));
    await db.delete(schedulerWakeups);
    await requestDispatch(db, f.b.runtimeId, { now: NOW, dueAt: at(60_000) });
    const beforeEffect = (
      await db.select().from(taskEffects).where(eq(taskEffects.id, armed.id))
    )[0];
    const beforeWake = (
      await db.select().from(schedulerWakeups).where(eq(schedulerWakeups.runtimeId, f.b.runtimeId))
    )[0];
    const retry = {
      projectId: f.projectId,
      taskId: f.taskId,
      resultId: result.resultId,
      attemptId: result.attemptId,
    };
    await expect(
      db.transaction(async (tx) => {
        // The entry owns a savepoint inside the caller's rollback boundary.
        // eslint-disable-next-line @typescript-eslint/no-restricted-types -- AppDb and Tx share the query and transaction methods used by this entry.
        await retryResultPublication(tx as unknown as TestDb, retry);
        expect(
          (await tx.select().from(taskEffects).where(eq(taskEffects.id, armed.id)))[0],
        ).toMatchObject({ state: "pending", attempts: 0, lastError: null });
        expect(
          (
            await tx
              .select()
              .from(schedulerWakeups)
              .where(eq(schedulerWakeups.runtimeId, f.b.runtimeId))
          )[0]?.dueAt,
        ).toEqual(beforeWake?.dueAt);
        throw new Error("rollback retry");
      }),
    ).rejects.toThrow("rollback retry");
    expect((await db.select().from(taskEffects).where(eq(taskEffects.id, armed.id)))[0]).toEqual(
      beforeEffect,
    );
    expect(
      (
        await db
          .select()
          .from(schedulerWakeups)
          .where(eq(schedulerWakeups.runtimeId, f.b.runtimeId))
      )[0],
    ).toEqual(beforeWake);
    await expect(retryResultPublication(db, retry)).resolves.toMatchObject({ replayed: false });
    expect(
      (
        await db
          .select()
          .from(schedulerWakeups)
          .where(eq(schedulerWakeups.runtimeId, f.b.runtimeId))
      )[0]?.dueAt,
    ).toEqual(NOW);
    await poll(f.a);
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      const ack = await acceptRuntimeCommand(...args);
      const command = args[1];
      if (command.type !== "ProviderOp") return ack;
      expect(command.op).toMatchObject({ expectedRepositoryId: "7" });
      if (command.op.type === "findPullRequests")
        return { ...ack, result: { ok: true, value: [] } };
      if (command.op.type === "createPullRequest")
        return {
          ...ack,
          result: {
            ok: true,
            value: {
              id: "foreign-pr",
              number: 73,
              webUrl: "https://github.com/o/r/pull/73",
              sourceRepositoryId: "7",
              targetRepositoryId: "7",
              headSha,
            },
          },
        };
      if (command.op.type === "getPullRequest")
        return {
          ...ack,
          result: {
            ok: true,
            value: {
              id: "foreign-pr",
              number: 73,
              webUrl: "https://github.com/o/r/pull/73",
              state: "open",
              headBranch: f.coordinator.branchName,
              targetBranch: "main",
              sourceRepositoryId: "7",
              targetRepositoryId: "7",
              headSha,
              mergeable: null,
              mergeCommitSha: null,
              mergedAt: null,
            },
          },
        };
      throw new Error("Unexpected provider operation");
    });
    await poll(f.b);
    expect(
      vi
        .mocked(sendRuntimeCommand)
        .mock.calls.some(([id, command]) => id === f.b.runtimeId && command.type === "GitPush"),
    ).toBe(true);
    expect(
      (await db.select().from(taskEffects).where(eq(taskEffects.id, armed.id)))[0],
    ).toMatchObject({ state: "succeeded", lastError: null });
  });

  it("Result invalidation on A rolls back its B recovery owner and B wakeup together", async () => {
    const f = await fixture(false, false);
    await updateTaskPolicy(db, f.taskId, {
      deliveryCode: "not_required",
      resultRequirement: "required",
      validationEffort: "off",
    });
    const result = await commitResultSubmission(db, {
      taskId: f.taskId,
      projectId: f.projectId,
      coordinatorAgentId: f.coordinator.id,
      executionGeneration: 0,
      expectedCycle: 1,
      request: { commandId: "foreign-invalidation", summary: "Review output", include: [] },
      repository: null,
    });
    await db
      .update(agents)
      .set({ state: "unknown", pid: null })
      .where(eq(agents.id, f.coordinator.id));
    const [attempt] = await db
      .select()
      .from(resultAttempts)
      .where(eq(resultAttempts.id, result.attemptId));
    if (!attempt) throw new Error("missing attempt");
    await db.insert(artifacts).values({
      seq: 4,
      id: ulid(),
      taskId: f.taskId,
      projectId: f.projectId,
      type: "file",
      title: "New output",
      refData: { filename: "new-output" },
      createdAt: new Date(attempt.submittedAt.getTime() + 1000),
    });
    await db.delete(schedulerWakeups);
    const beforeEffects = await db.select().from(taskEffects);
    await expect(
      db.transaction(async (tx) => {
        expect(
          await invalidateChangedFrozenResultInputs(tx, { taskId: f.taskId, postcommit: [] }),
        ).toBe(true);
        expect(
          (
            await tx
              .select()
              .from(schedulerWakeups)
              .where(eq(schedulerWakeups.runtimeId, f.b.runtimeId))
          )[0]?.dueAt,
        ).toBeUndefined();
        expect(
          await tx
            .select()
            .from(taskEffects)
            .where(eq(taskEffects.effectKind, "agent_spawn_request")),
        ).toHaveLength(1);
        throw new Error("rollback invalidation");
      }),
    ).rejects.toThrow("rollback invalidation");
    expect(await db.select().from(taskEffects)).toEqual(beforeEffects);
    expect(await db.select().from(schedulerWakeups)).toEqual([]);
    expect(
      (await db.select().from(resultAttempts).where(eq(resultAttempts.id, result.attemptId)))[0]
        ?.state,
    ).toBe("submitted");
    expect(await invalidateChangedFrozenResultInputs(db, { taskId: f.taskId })).toBe(true);
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
    expect(
      (
        await db
          .select()
          .from(schedulerWakeups)
          .where(eq(schedulerWakeups.runtimeId, f.b.runtimeId))
      )[0]?.dueAt,
    ).toEqual(NOW);
    await poll(f.b);
    expect(
      vi
        .mocked(sendRuntimeCommand)
        .mock.calls.some(([id, command]) => id === f.b.runtimeId && command.type === "SpawnAgent"),
    ).toBe(true);
  });

  it("a validation reservation converts on A without its socket and B executes the child", async () => {
    const f = await fixture();
    const topology = await createValidatorTopology(db, f, {
      count: 1,
      runtimeIds: [f.b.runtimeId],
      state: "unknown",
    });
    const validator = topology.validators[0];
    if (!validator) throw new Error("missing validator");
    await updateTaskPolicy(db, f.taskId, { kind: "goal" });
    const remote = (await hostExecutionTarget(db, f.projectId)).pinnedRepository;
    if (!remote) throw new Error("Missing exact goal child repository");
    const child = { taskId: ulid() };
    await createTaskWithLifecycle(db, {
      task: withTaskExecutionPolicy({
        id: child.taskId,
        projectId: f.projectId,
        workflowId: f.workflowId,
        number: 2,
        slug: "reserved-child",
        deliveryCode: "required",
        resultRequirement: "required",
        title: "Child",
        content: "",
        brief: "",
        remoteId: remote.ref.remoteId,
        baseBranch: remote.baseBranch,
        goalTaskId: f.taskId,
        parentTaskId: f.taskId,
        createdBy: f.userId,
        requirePlanApproval: false,
      }),
      commandId: `test:reserved-child:${child.taskId}`,
      ingress: "browser",
      receipt: { scope: "project", scopeId: f.projectId },
    });
    await installLegacyTaskStatusPreset(db, child.taskId, "running");
    const [childCoordinator] = await db
      .insert(agents)
      .values({
        taskId: child.taskId,
        roleId: f.coordinator.roleId,
        wireName: "coordinator",
        instanceIndex: 1,
        state: "idle",
        agentConfig: f.coordinator.agentConfig,
        branchName: "reserved-child",
        worktreePath: "/tmp/reserved-child",
        executionRepo: (await hostExecutionTarget(db, f.projectId)).snapshot,
      })
      .returning();
    if (!childCoordinator) throw new Error("missing child coordinator");
    await db.transaction((tx) =>
      appendAgentCreatedBaseline(tx, {
        taskId: child.taskId,
        agentId: childCoordinator.id,
        executionGeneration: 0,
        source: "system",
      }),
    );
    const prepared = await prepareValidatorInstance(db, {
      targetTaskId: child.taskId,
      ownerTaskId: f.taskId,
    });
    await db
      .update(agents)
      .set({
        executionRepo: prepared.executionRepo,
        executionProjectId: prepared.executionRepo.projectId,
      })
      .where(eq(agents.id, validator.agent.id));
    const result = await seedSubmittedResultV2(db, child.taskId);
    await openRound(db, {
      target: {
        kind: "result",
        taskId: child.taskId,
        resultId: result.resultId,
        attemptId: result.attemptId,
      },
      requester: {
        kind: "goalie",
        validatorOwnerTaskId: f.taskId,
        requestedByAgentId: f.coordinator.id,
      },
      passes: [{ assignment: "Review the foreign child" }],
    });
    const [pass] = await db.select().from(validations).where(eq(validations.taskId, child.taskId));
    expect(pass).toMatchObject({
      status: "running",
      reservedRuntimeId: f.b.runtimeId,
      validatorAgentId: validator.agent.id,
    });
    await runSocketFreeEffects(db, { localSessions: [f.a], now: NOW });
    const [spawn] = await db
      .select()
      .from(taskEffects)
      .where(eq(taskEffects.effectKind, "runtime_spawn"));
    if (!spawn) throw new Error("missing reserved spawn child");
    expect(spawn).toMatchObject({
      runtimeId: f.b.runtimeId,
      state: "pending",
      attempts: 0,
      leaseToken: null,
      agentId: String(validator.agent.id),
    });
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
    await poll(f.a);
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
    expect(
      (await db.select().from(taskEffects).where(eq(taskEffects.id, spawn.id)))[0]?.attempts,
    ).toBe(0);
    await poll(f.b);
    expect(
      vi
        .mocked(sendRuntimeCommand)
        .mock.calls.some(
          ([id, command]) =>
            id === f.b.runtimeId &&
            command.type === "SpawnAgent" &&
            Number(command.agentId) === validator.agent.id,
        ),
    ).toBe(true);
    await reportDreamSpawned(db, validator.agent.id);
    expect(
      (await db.select().from(taskEffects).where(eq(taskEffects.id, spawn.id)))[0]?.state,
    ).toBe("succeeded");
  });
});
