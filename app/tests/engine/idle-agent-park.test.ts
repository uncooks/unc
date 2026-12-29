import { AUTO_START_MAX } from "@/server/engine/auto-start-budget";
import { presentedAgentState } from "@/server/engine/idle-agent-rest";
import { flushBackgroundWork } from "@/server/engine/background";
import { promoteToManagerTask, seedCoveringUserChat, updateTaskPolicy } from "../helpers/fixtures";
import { classifyAgentAudience } from "@/server/engine/agent-rule-prompts";
import { setRuntimeStateStream } from "../helpers/runtime-fixtures";
import { resetCounterForUserAction } from "@/server/engine/system-input-counter";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, desc, eq } from "drizzle-orm";
import { ulid } from "ulid";
import type { AgentLifecycleEventPayload } from "@/lib/lifecycle-events";
import {
  agents,
  events,
  validations,
  pendingAgentInputs,
  runtimes,
  schedulerWakeups,
  taskEffects,
  taskStates,
  tasks,
  todos,
  roles,
  projectSerials,
} from "@/server/db/schema";
import {
  exactIdleRestStop,
  idleAgentProcessDeadline,
  idleProcessEligible,
  sweepIdleAgentProcesses,
} from "@/server/engine/idle-agent-park";
import { publicAgentState } from "@/server/engine/idle-agent-rest";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import {
  LifecycleProjectionMismatchError,
  verifyAgentLifecycleProjection,
} from "../helpers/lifecycle-projection";
import { deliverOrQueueToAgent } from "@/server/engine/delivery";
import * as runtimeCommands from "@/server/runtime/commands";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import {
  authorityForRuntime,
  isRuntimeConnected,
  markRuntimeReady,
  resetRuntimeConnectionsForTests,
  runtimeHasCapability,
} from "@/server/runtime/connection";
import { CommandAckLostError } from "@/server/runtime/command-errors";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { collectCommitEffects } from "@/server/task-state/effects/deferred-dispatch";
import { flushCommitEffects } from "@/server/engine/spawn-repair";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, buildMcpSession, type ScaffoldOpts } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import {
  acceptRuntimeCommand,
  checkedSpyOn,
  runSendBoundary,
} from "../helpers/runtime-command-mocks";
import {
  testSignalContext,
  identifiedRuntimeSignal,
  TEST_STREAM_EPOCH,
} from "../helpers/runtime-signal";
import { dispatchRuntimeSpawnEffectById } from "@/server/task-state/effects/runtime-spawn";
import { settleExactRuntimeSpawnEffectFromEvidence } from "@/server/task-state/effects/runtime-spawn-settlement";
import {
  dispatchPendingInputsForAgent,
  drainPendingInputsForRuntime,
  ensurePendingInputsDrainable,
} from "@/server/engine/delivery";
import { resolveAgents } from "@/server/engine/task-views";
import { mcpAssign, mcpAskAgent } from "@/server/engine/todo-create";
import { consumeDeliveredInput } from "@/server/engine/pending-input-outbox";
import { newTodoTargetDecision } from "@/server/engine/todo-target-revival";
import { validatorAdmissionRefusal } from "@/server/engine/validator-selection";
import { prepareFrozenDocumentManifestRefs } from "@/server/engine/document-manifest";
import { releaseTodosForRetiredAgent } from "@/server/engine/agent-retire";
import { findDormancyCandidates } from "@/server/engine/dormancy";
import { REVIEW_PREVIEW_IDLE_CAP_MS } from "@/server/engine/review-preview-hold";

vi.mock("@/server/runtime/connection", { spy: true });
vi.mock("@/server/runtime/commands", { spy: true });

// Spy on the actual export so cached cyclic imports observe the same fault-injection seam.
vi.mock("@/server/engine/document-manifest", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/engine/document-manifest")>();
  return {
    ...actual,
    prepareFrozenDocumentManifestRefs: vi.spyOn(actual, "prepareFrozenDocumentManifestRefs"),
  };
});

let sharedAdmissionFixture: Awaited<ReturnType<typeof seed>> | undefined;
let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
const runtimeCommand = checkedSpyOn(runtimeCommands, "sendRuntimeCommand");

beforeEach(async () => {
  resetRuntimeConnectionsForTests();
  vi.mocked(authorityForRuntime).mockImplementation((id) => sessionAuthority(id, `test:${id}`, 1));
  vi.mocked(isRuntimeConnected).mockReturnValue(true);
  vi.mocked(runtimeHasCapability).mockReturnValue(true);
  if (!sharedAdmissionFixture) {
    ({ db, pglite } = await createTestDatabase());
  } else {
    markRuntimeReady(
      sharedAdmissionFixture.runtimeId,
      `test:${sharedAdmissionFixture.runtimeId}`,
      1,
    );
  }
  runtimeCommand.mockReset().mockImplementation(acceptRuntimeCommand);
});
afterEach(async () => {
  await flushBackgroundWork();
  if (!sharedAdmissionFixture) await destroyTestDatabase(pglite);
});

async function row(id: number) {
  const [agent] = await db.select().from(agents).where(eq(agents.id, id));
  if (!agent) throw new Error("missing agent");
  return agent;
}
async function append(id: number, payload: AgentLifecycleEventPayload) {
  const agent = await row(id);
  return db.transaction((tx) =>
    appendAndProjectAgentLifecycle(tx, {
      taskId: agent.taskId,
      agentId: id,
      previousLifecycleEventId: agent.lastLifecycleEventId,
      dedupeKey: ulid(),
      source: "system",
      payload,
    }),
  );
}
async function seed(opts: ScaffoldOpts = {}) {
  const { runtimeId } = await createTestRuntime(db, { accountId: "test" });
  const fixture = await scaffoldTask(db, {
    freezeGitExecution: true,
    coordinatorState: "unknown",
    workerState: "unknown",
    withRuntime: { coordinatorRuntimeId: runtimeId, workerRuntimeId: runtimeId },
    ...opts,
  });
  await db
    .update(runtimes)
    .set({
      accountId: fixture.accountId,
      status: "connected",
      connectionLeaseAt: new Date(),
      activeConnectionId: `test:${runtimeId}`,
      activeConnectionSeq: 1,
      lastUsageProbeAt: new Date(),
    })
    .where(eq(runtimes.id, runtimeId));
  await setRuntimeStateStream(db, runtimeId, { epoch: TEST_STREAM_EPOCH, sequence: 0 });
  markRuntimeReady(runtimeId, `test:${runtimeId}`, 1);
  await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, fixture.taskId));
  const now = new Date();
  const idleSince = new Date(now.getTime() - 121_000);
  for (const agent of [fixture.coordinator, fixture.worker].filter((a) => a !== undefined)) {
    const identity = {
      agentId: agent.id,
      runtimeId,
      executionGeneration: 0,
      spawnIncarnationId: crypto.randomUUID(),
    };
    await append(agent.id, { type: "AgentLifecycleSpawnRequested", ...identity });
    await append(agent.id, {
      type: "AgentLifecycleSpawned",
      ...identity,
      pid: 123 + agent.id,
      turnEpoch: 1,
    });
    await append(agent.id, {
      type: "AgentLifecycleStateChanged",
      ...identity,
      state: "idle",
      turnEpoch: 1,
      runtimeObservedAt: idleSince.toISOString(),
    });
    await db
      .update(agents)
      .set({
        sessionId: `session-${String(agent.id)}`,
        promptSnapshot: `immutable prompt for ${agent.wireName}`,
        promptSnapshotFingerprint: {
          version: 1,
          audience: agent.id === fixture.coordinator.id ? "coordinator" : "worker",
          agentConfig: { type: "claude", model: "opus", effort: null },
        },
      })
      .where(eq(agents.id, agent.id));
  }
  return { ...fixture, runtimeId, now, idleSince };
}
function sweep(now: Date, dispatch = vi.fn(() => Promise.resolve())) {
  return sweepIdleAgentProcesses(now, { db, isRuntimeConnected: () => true, dispatch });
}
async function effects(taskId: string) {
  return db
    .select()
    .from(taskEffects)
    .where(and(eq(taskEffects.taskId, taskId), eq(taskEffects.effectKind, "runtime_stop")));
}

describe("idle process rest admission", () => {
  it.each([
    { taskStatus: "created", validator: false },
    { taskStatus: "created", validator: true },
    { taskStatus: "planning", validator: false },
    { taskStatus: "running", validator: false },
    { taskStatus: "review", validator: false },
    { taskStatus: "planning", validator: true },
    { taskStatus: "running", validator: true },
    { taskStatus: "review", validator: true },
  ] as const)(
    "parks coordinator and worker in $taskStatus without consuming their work, validator=$validator",
    async ({ taskStatus, validator }) => {
      const s = await seed({ taskStatus });
      if (!s.worker) throw new Error("missing worker");
      await db.update(roles).set({ isValidator: validator }).where(eq(roles.id, s.workerRoleId));
      await db.insert(todos).values({
        id: ulid(),
        taskId: s.taskId,
        seq: 1,
        content: "Await this answer",
        kind: "question",
        targetType: "agent",
        targetAgentId: s.coordinator.id,
        createdByAgentId: s.worker.id,
      });
      const beforeTodos = await db.select().from(todos);
      const [beforeState] = await db
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, s.taskId));
      const before = await row(s.worker.id);
      const dispatch = vi.fn(() => Promise.resolve());
      const result = await sweep(s.now, dispatch);
      expect(result.parkedAgentIds.sort()).toEqual([s.coordinator.id, s.worker.id].sort());
      expect(dispatch).toHaveBeenCalledTimes(2);
      expect(await db.select().from(todos)).toEqual(beforeTodos);
      const [afterState] = await db
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, s.taskId));
      expect(afterState?.phase).toBe(beforeState?.phase);
      expect(afterState?.cycle).toBe(beforeState?.cycle);
      expect(await row(s.worker.id)).toMatchObject({
        state: "idle",
        pid: before.pid,
        stopReason: "idle_ttl",
        sessionId: before.sessionId,
        promptSnapshot: before.promptSnapshot,
        promptSnapshotFingerprint: before.promptSnapshotFingerprint,
        worktreePath: before.worktreePath,
        branchName: before.branchName,
        executionGeneration: 0,
        intentionalStopAt: s.now,
      });
      const stops = await effects(s.taskId);
      expect(stops).toHaveLength(2);
      expect(stops.find((e) => e.agentId === String(before.id))).toMatchObject({
        spawnIncarnationId: before.turnIncarnationId,
        executionGeneration: 0,
        payload: {
          reason: "idle_ttl",
          idleRest: {
            idleSince: s.idleSince.toISOString(),
            turnEpoch: 1,
            requestedAt: s.now.toISOString(),
          },
        },
      });
      expect((await sweep(s.now)).parkedAgentIds).toEqual([]);
      expect(await effects(s.taskId)).toHaveLength(2);
      await db.transaction((tx) => verifyAgentLifecycleProjection(tx, s.taskId, before.id));
    },
  );

  it("dispatches a freshly armed stop when the injected clock precedes the database clock", async () => {
    const s = await seed({ withWorker: false });
    const now = new Date(s.now.getTime() - 5000);
    const idleSince = new Date(now.getTime() - 121_000);
    await db
      .update(agents)
      .set({ runtimeIdleSince: idleSince, runtimeObservedAt: idleSince })
      .where(eq(agents.id, s.coordinator.id));
    const wire = vi.fn();
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      await runSendBoundary(args, () => {
        wire(args[1]);
      });
      return { v: RUNTIME_PROTOCOL_VERSION, kind: "commandAck", commandId: "test", accepted: true };
    });

    const result = await sweepIdleAgentProcesses(now, { db, isRuntimeConnected: () => true });
    expect(result.parkedAgentIds).toEqual([s.coordinator.id]);
    const [stop] = await effects(s.taskId);
    if (!stop) throw new Error("missing idle stop");
    expect(result.effectIds).toEqual([stop.id]);
    expect(stop.createdAt.getTime()).toBeGreaterThan(now.getTime());
    expect(stop.availableAt).toEqual(now);
    expect(stop).toMatchObject({
      state: "succeeded",
      attempts: 1,
      payload: { idleRest: { requestedAt: now.toISOString() } },
    });
    expect(wire).toHaveBeenCalledTimes(1);
    expect(wire).toHaveBeenCalledWith(
      expect.objectContaining({ type: "StopAgent", agentId: String(s.coordinator.id) }),
    );
  });

  it("honors the exact 120-second boundary", async () => {
    const s = await seed({ withWorker: false });
    expect((await sweep(new Date(s.idleSince.getTime() + 119_999))).parkedAgentIds).toEqual([]);
    expect((await sweep(new Date(s.idleSince.getTime() + 120_000))).parkedAgentIds).toEqual([
      s.coordinator.id,
    ]);
  });

  it("uses the host timeout for the deadline, candidate, and locked park check", async () => {
    const s = await seed({ withWorker: false });
    await db
      .update(runtimes)
      .set({ agentIdleTimeoutSeconds: 45 })
      .where(eq(runtimes.id, s.runtimeId));
    const deadline = new Date(s.idleSince.getTime() + 45_000);
    const before = new Date(deadline.getTime() - 1);

    expect(await idleAgentProcessDeadline(db, s.runtimeId, before)).toEqual(deadline);
    expect((await sweep(before)).parkedAgentIds).toEqual([]);
    expect((await sweep(deadline)).parkedAgentIds).toEqual([s.coordinator.id]);
  });

  it("schedules a projected idle observation using the host timeout", async () => {
    const s = await seed({ withWorker: false });
    const agent = await row(s.coordinator.id);
    const identity = {
      agentId: agent.id,
      runtimeId: s.runtimeId,
      executionGeneration: agent.executionGeneration,
      spawnIncarnationId: agent.turnIncarnationId,
      turnEpoch: 2,
    };
    await db
      .update(runtimes)
      .set({ agentIdleTimeoutSeconds: 45 })
      .where(eq(runtimes.id, s.runtimeId));
    await append(agent.id, {
      ...identity,
      type: "AgentLifecycleStateChanged",
      state: "working",
      runtimeObservedAt: s.now.toISOString(),
    });
    await db.delete(schedulerWakeups).where(eq(schedulerWakeups.runtimeId, s.runtimeId));
    const idleSince = new Date(s.now.getTime() + 1);
    await append(agent.id, {
      ...identity,
      type: "AgentLifecycleStateChanged",
      state: "idle",
      runtimeObservedAt: idleSince.toISOString(),
    });
    const [wake] = await db
      .select({ dueAt: schedulerWakeups.dueAt })
      .from(schedulerWakeups)
      .where(eq(schedulerWakeups.runtimeId, s.runtimeId));
    expect(wake?.dueAt).toEqual(new Date(idleSince.getTime() + 45_000));
  });

  describe("review preview cap", () => {
    const CAP = REVIEW_PREVIEW_IDLE_CAP_MS;

    async function seedPreview(opts: ScaffoldOpts = {}) {
      const s = await seed({ taskStatus: "review", ...opts });
      const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
      expect(state?.phase).toBe("assess");
      await db.update(tasks).set({ runDevServer: true }).where(eq(tasks.id, s.taskId));
      await db
        .update(agents)
        .set({ devServerUrl: "https://preview.example" })
        .where(eq(agents.id, s.coordinator.id));
      return s;
    }

    it("keeps a review coordinator's preview for 30 idle minutes, then rests it", async () => {
      const s = await seedPreview({ withWorker: false });
      const due = new Date(s.idleSince.getTime() + CAP);

      expect(await idleAgentProcessDeadline(db, s.runtimeId, s.now)).toEqual(due);
      expect((await sweep(s.now)).parkedAgentIds).toEqual([]);
      expect((await sweep(new Date(due.getTime() - 1))).parkedAgentIds).toEqual([]);
      expect((await sweep(due)).parkedAgentIds).toEqual([s.coordinator.id]);
    });

    it("takes the earliest per-agent deadline across preview and normal agents", async () => {
      const s = await seedPreview();
      if (!s.worker) throw new Error("missing worker");
      const clock = s.now;
      await db
        .update(agents)
        .set({ runtimeIdleSince: new Date(clock.getTime() - 60_000) })
        .where(eq(agents.id, s.coordinator.id));
      await db
        .update(agents)
        .set({ runtimeIdleSince: new Date(clock.getTime() - 30_000) })
        .where(eq(agents.id, s.worker.id));

      expect(await idleAgentProcessDeadline(db, s.runtimeId, clock)).toEqual(
        new Date(clock.getTime() + 90_000),
      );
    });

    it("rests at the runtime timeout once the preview is gone", async () => {
      const s = await seedPreview({ withWorker: false });
      await db.update(agents).set({ devServerUrl: null }).where(eq(agents.id, s.coordinator.id));

      expect(await idleAgentProcessDeadline(db, s.runtimeId, s.idleSince)).toEqual(
        new Date(s.idleSince.getTime() + 120_000),
      );
      expect((await sweep(s.now)).parkedAgentIds).toEqual([s.coordinator.id]);
    });

    it("refuses an unsent stop armed before the preview started, and rearms at the cap", async () => {
      const s = await seed({ taskStatus: "review", withWorker: false });
      const result = await sweep(s.now);
      expect(result.parkedAgentIds).toEqual([s.coordinator.id]);
      await db.update(tasks).set({ runDevServer: true }).where(eq(tasks.id, s.taskId));
      await db
        .update(agents)
        .set({ devServerUrl: "https://preview.example" })
        .where(eq(agents.id, s.coordinator.id));
      const wireSend = vi.fn();
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        await runSendBoundary(args, wireSend);
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: "test",
          accepted: true,
        };
      });

      await runEffectSweep(db, { effectIds: result.effectIds });
      expect(wireSend).not.toHaveBeenCalled();
      expect(await effects(s.taskId)).toMatchObject([
        {
          state: "dead",
          dispatchedAt: null,
          lastError: "runtime_stop owner or eligibility changed before dispatch",
        },
      ]);
      expect(await row(s.coordinator.id)).toMatchObject({
        stopReason: null,
        intentionalStopAt: null,
      });

      const due = new Date(s.idleSince.getTime() + CAP);
      expect((await sweep(new Date(due.getTime() - 1))).parkedAgentIds).toEqual([]);
      expect((await sweep(due)).parkedAgentIds).toEqual([s.coordinator.id]);
    });
  });

  describe("idle admission rejection matrix", () => {
    let baseline: typeof agents.$inferSelect;
    let baselineOwners: Awaited<ReturnType<typeof owners>>;
    async function owners() {
      if (!sharedAdmissionFixture) throw new Error("shared admission fixture missing");
      return db
        .select({ task: tasks, state: taskStates, runtime: runtimes })
        .from(tasks)
        .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
        .innerJoin(runtimes, eq(runtimes.id, tasks.runtimeId))
        .where(eq(tasks.id, sharedAdmissionFixture.taskId));
    }
    beforeAll(async () => {
      ({ db, pglite } = await createTestDatabase());
      sharedAdmissionFixture = await seed({ withWorker: false });
      baseline = await row(sharedAdmissionFixture.coordinator.id);
      baselineOwners = await owners();
    });
    beforeEach(async () => {
      // Every variant rejects before reserving an effect. Only the agent row
      // changes; the task and runtime stay shared and the agent is restored.
      await db.update(agents).set(baseline).where(eq(agents.id, baseline.id));
    });
    afterEach(async () => {
      expect(await owners()).toEqual(baselineOwners);
    });
    afterAll(async () => {
      sharedAdmissionFixture = undefined;
      await destroyTestDatabase(pglite);
    });
    it.each([
      ["working", { state: "working" }],
      ["missing pid", { pid: null }],
      ["missing runtime", { runtimeId: null }],
      ["missing incarnation", { turnIncarnationId: null }],
      ["non-idle observation", { runtimeObservedState: "working" }],
      ["stale observation incarnation", { runtimeObservedSpawnIncarnationId: crypto.randomUUID() }],
      ["stale observation turn", { runtimeObservedTurnEpoch: 0 }],
      ["missing clock", { runtimeIdleSince: null }],
      ["dream request", { dreamingRequestedAt: new Date() }],
      ["shutdown request", { shutdownRequestedAt: new Date() }],
      ["intentional stop", { intentionalStopAt: new Date(), stopReason: "user_stop" }],
      ["pending recycle", { validatorRecycleToken: "recycle" }],
      ["invalid execution repository", { errorType: "execution_repo_invalidated" }],
      // Relative to the sweep's clock: this table is built when the file loads,
      // long before the sweep runs on a slow runner.
      ["quota retry", (now: Date) => ({ retryNotBefore: new Date(now.getTime() + 60_000) })],
    ] satisfies [
      string,
      Partial<typeof agents.$inferSelect> | ((now: Date) => Partial<typeof agents.$inferSelect>),
    ][])("rejects %s", async (_name, change) => {
      const s = sharedAdmissionFixture;
      if (!s) throw new Error("shared admission fixture missing");
      await db
        .update(agents)
        .set(typeof change === "function" ? change(s.now) : change)
        .where(eq(agents.id, s.coordinator.id));
      expect((await sweep(s.now)).parkedAgentIds).toEqual([]);
      expect(await effects(s.taskId)).toEqual([]);
    });
  });

  it("rejects a disconnected runtime and a closed task", async () => {
    const s = await seed({ withWorker: false, taskStatus: "completed" });
    expect(idleProcessEligible(await row(s.coordinator.id), 120, s.now, () => false)).toBe(false);
    expect((await sweep(s.now)).parkedAgentIds).toEqual([]);
  });

  it.each([false, true])(
    "parks on deadline while preserving queued input, claimed=%s",
    async (claimed) => {
      const s = await seed({ withWorker: false });
      const agent = await row(s.coordinator.id);
      await db.insert(pendingAgentInputs).values({
        id: ulid(),
        taskId: s.taskId,
        targetAgentId: agent.id,
        payload: "new work",
        kind: "review_notice",
        ...(claimed
          ? {
              dispatchClaimedAt: new Date(),
              deliveryAttemptId: ulid(),
              sentSpawnIncarnationId: agent.turnIncarnationId,
            }
          : {}),
      });
      expect((await sweep(s.now)).parkedAgentIds).toEqual([agent.id]);
      expect(await effects(s.taskId)).toHaveLength(1);
      expect(await db.select().from(pendingAgentInputs)).toHaveLength(1);
    },
  );

  it.each(["runtime_spawn", "runtime_wake", "runtime_stop", "agent_spawn_request"] as const)(
    "refuses a live %s owner",
    async (effectKind) => {
      const s = await seed({ withWorker: false });
      const agent = await row(s.coordinator.id);
      await db.insert(taskEffects).values({
        id: ulid(),
        taskId: s.taskId,
        originCycle: 1,
        effectKind,
        target: effectKind === "agent_spawn_request" ? `${String(agent.id)}:0` : String(agent.id),
        runtimeId: s.runtimeId,
        agentId: String(agent.id),
        executionGeneration: 0,
        spawnIncarnationId: agent.turnIncarnationId,
      });
      expect((await sweep(s.now)).parkedAgentIds).toEqual([]);
    },
  );
});

describe("idle process rest stop identity", () => {
  it.each(["generation", "incarnation"] as const)(
    "refuses stale %s before sending",
    async (replacement) => {
      const s = await seed({ withWorker: false });
      const agent = await row(s.coordinator.id);
      const result = await sweep(s.now);
      await db
        .update(agents)
        .set(
          replacement === "generation"
            ? { executionGeneration: 1 }
            : { turnIncarnationId: crypto.randomUUID() },
        )
        .where(eq(agents.id, agent.id));
      expect(await exactIdleRestStop(db, await row(agent.id))).toBeUndefined();
      await runEffectSweep(db, { effectIds: result.effectIds });
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
      expect((await effects(s.taskId))[0]?.state).toBe("dead");
    },
  );

  it("sends one exact stop", async () => {
    const s = await seed({ withWorker: false });
    const agent = await row(s.coordinator.id);
    const result = await sweep(s.now);
    await runEffectSweep(db, { effectIds: result.effectIds });
    expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendRuntimeCommand).mock.calls[0]?.[1]).toMatchObject({
      type: "StopAgent",
      agentId: String(agent.id),
      reason: "idle_ttl",
      expectedExecutionGeneration: 0,
      expectedSpawnIncarnationId: agent.turnIncarnationId,
    });
  });

  it("settles a superseded idle stop once and admits the next park", async () => {
    const s = await seed({ withWorker: false });
    const old = await row(s.coordinator.id);
    if (!old.turnIncarnationId) throw new Error("Missing execution");
    const first = await sweep(s.now);
    const [oldStop] = first.effectIds;
    if (!oldStop) throw new Error("Missing park effect");
    runtimeCommand.mockImplementationOnce(async (...args) => {
      await runSendBoundary(args);
      throw new CommandAckLostError({
        runtimeId: s.runtimeId,
        commandId: String(args[4]),
        commandType: "StopAgent",
        dispatchedAt: new Date(),
        message: "lost stop ACK",
      });
    });
    await runEffectSweep(db, { effectIds: [oldStop] });
    expect((await effects(s.taskId)).find((e) => e.id === oldStop)?.state).toBe("ambiguous");

    const next = {
      agentId: old.id,
      runtimeId: s.runtimeId,
      executionGeneration: old.executionGeneration,
      spawnIncarnationId: crypto.randomUUID(),
    };
    await append(old.id, {
      type: "AgentLifecycleSpawnRequested",
      ...next,
      replacesStoppedIncarnationId: old.turnIncarnationId,
    });
    await append(old.id, { type: "AgentLifecycleSpawned", ...next, pid: 987, turnEpoch: 0 });
    await append(old.id, {
      type: "AgentLifecycleStateChanged",
      ...next,
      state: "idle",
      turnEpoch: 0,
      runtimeObservedAt: s.idleSince.toISOString(),
    });
    await db
      .update(agents)
      .set({ intentionalStopAt: null, stopReason: null })
      .where(eq(agents.id, old.id));
    const replacement = await row(old.id);
    expect(replacement.turnIncarnationId).toBe(next.spawnIncarnationId);
    expect((await sweep(s.now)).effectIds).toEqual([]);

    const { handleRuntimeSignal } = await import("@/server/runtime/signals");
    const lateExit = async (id: string, incarnation: string, stateSequence: number) =>
      handleRuntimeSignal(
        identifiedRuntimeSignal({
          stateSequence,
          type: "AgentExited",
          agentId: String(old.id),
          executionGeneration: old.executionGeneration,
          spawnIncarnationId: incarnation,
          exitCode: 0,
          signal: null,
          exitReason: "stopped",
        }),
        testSignalContext({
          runtimeId: s.runtimeId,
          signalId: id,
          connectionId: `test:${s.runtimeId}`,
          sessionAuthority: sessionAuthority(s.runtimeId, `test:${s.runtimeId}`, 1),
        }),
      );
    const clearTaskDueWork = () =>
      db
        .update(tasks)
        .set({ conditionCheckDueAt: null, reviewNotifyDueAt: null })
        .where(eq(tasks.id, s.taskId));
    const taskDueWork = async () =>
      (
        await db
          .select({
            conditionCheckDueAt: tasks.conditionCheckDueAt,
            reviewNotifyDueAt: tasks.reviewNotifyDueAt,
          })
          .from(tasks)
          .where(eq(tasks.id, s.taskId))
      )[0];
    await clearTaskDueWork();
    await lateExit(crypto.randomUUID(), crypto.randomUUID(), 1);
    expect(await taskDueWork()).toEqual({ conditionCheckDueAt: null, reviewNotifyDueAt: null });
    expect((await effects(s.taskId)).find((e) => e.id === oldStop)?.state).toBe("ambiguous");
    const signalId = crypto.randomUUID();
    await lateExit(signalId, old.turnIncarnationId, 2);
    const settled = (await effects(s.taskId)).find((e) => e.id === oldStop);
    expect(settled).toMatchObject({ state: "succeeded", ambiguousAt: null, ambiguityDetail: null });
    const armed = await taskDueWork();
    expect(armed?.conditionCheckDueAt).toBeInstanceOf(Date);
    expect(armed?.reviewNotifyDueAt).toBeInstanceOf(Date);
    await clearTaskDueWork();
    await lateExit(signalId, old.turnIncarnationId, 2);
    await lateExit(crypto.randomUUID(), old.turnIncarnationId, 3);
    expect((await effects(s.taskId)).find((e) => e.id === oldStop)).toEqual(settled);
    expect(await taskDueWork()).toEqual({ conditionCheckDueAt: null, reviewNotifyDueAt: null });
    expect(await row(old.id)).toMatchObject({
      turnIncarnationId: next.spawnIncarnationId,
      executionGeneration: old.executionGeneration,
      pid: replacement.pid,
      state: replacement.state,
    });

    runtimeCommand.mockClear();
    const later = await sweep(s.now);
    expect(later.effectIds).toHaveLength(1);
    await runEffectSweep(db, { effectIds: later.effectIds });
    expect(runtimeCommand).toHaveBeenCalledTimes(1);
    expect(runtimeCommand.mock.calls[0]?.[1]).toMatchObject({
      type: "StopAgent",
      expectedSpawnIncarnationId: next.spawnIncarnationId,
    });
  });

  it("hands a dispatched stop off to one start owner when input arrives", async () => {
    const s = await seed({ withWorker: false });
    const agent = await row(s.coordinator.id);
    const parked = await sweep(s.now);
    await runEffectSweep(db, { effectIds: parked.effectIds });
    vi.mocked(sendRuntimeCommand).mockClear();
    expect(
      await deliverOrQueueToAgent(db, {
        taskId: s.taskId,
        targetAgentId: agent.id,
        payload: "resume work",
        kind: "review_notice",
        interruptAfterInput: false,
      }),
    ).toEqual({ outcome: "queued" });
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
    expect(await row(agent.id)).toMatchObject({
      state: "unknown",
      pid: null,
      stopReason: "idle_ttl",
      turnIncarnationId: agent.turnIncarnationId,
    });
    const requests = () =>
      db
        .select()
        .from(taskEffects)
        .then((rows) => rows.filter((e) => e.effectKind === "agent_spawn_request"));
    expect(await requests()).toHaveLength(1);
    // A second input and the late exit of the stopped process reuse that owner.
    await deliverOrQueueToAgent(db, {
      taskId: s.taskId,
      targetAgentId: agent.id,
      payload: "more work",
      kind: "review_notice",
      interruptAfterInput: false,
    });
    await exit(agent.id);
    expect(await requests()).toHaveLength(1);
    const pending = await db.select().from(pendingAgentInputs);
    expect(pending).toHaveLength(2);
    expect(pending.every((p) => p.dispatchClaimedAt === null)).toBe(true);
  });

  it("starts input for a rest whose dispatched stop was killed, and ignores its late exit", async () => {
    const s = await seed({ withWorker: false });
    const agent = await row(s.coordinator.id);
    await db
      .update(agents)
      .set({ restartAttempts: 2, autoStartCount: AUTO_START_MAX })
      .where(eq(agents.id, agent.id));
    const parked = await sweep(s.now);
    await runEffectSweep(db, { effectIds: parked.effectIds });
    // Seeded invariant: a dispatched idle stop is dead while the row still
    // names its process identity.
    await db
      .update(taskEffects)
      .set({ state: "dead", lastError: "runtime lost the target process" })
      .where(eq(taskEffects.id, parked.effectIds[0] ?? ""));
    expect((await row(agent.id)).pid).not.toBeNull();
    await deliverOrQueueToAgent(db, {
      taskId: s.taskId,
      targetAgentId: agent.id,
      payload: "resume after a killed stop",
      kind: "review_notice",
      interruptAfterInput: false,
    });
    await flushBackgroundWork();
    await runEffectSweep(db, { kinds: ["agent_spawn_request"] });
    await runEffectSweep(db, { kinds: ["runtime_spawn"] });
    const spawns = vi
      .mocked(sendRuntimeCommand)
      .mock.calls.filter(([, c]) => c.type === "SpawnAgent");
    expect(spawns).toHaveLength(1);
    expect(spawns[0]?.[1]).toMatchObject({ sessionId: agent.sessionId });
    const started = await row(agent.id);
    expect(started.turnIncarnationId).not.toBe(agent.turnIncarnationId);
    expect(started.processUnconfirmedAt).toBeInstanceOf(Date);
    expect(started.processUnconfirmedIncarnationId).toBe(agent.turnIncarnationId);
    expect(started).toMatchObject({
      restartAttempts: 2,
      autoStartCount: AUTO_START_MAX,
      stopReason: null,
      errorType: null,
    });
    // The stopped process's exit arrives after its replacement started.
    await exit(agent.id, "stopped", agent.turnIncarnationId ?? undefined);
    expect(await row(agent.id)).toMatchObject({
      turnIncarnationId: started.turnIncarnationId,
      processUnconfirmedAt: null,
      processUnconfirmedIncarnationId: null,
      restartAttempts: 2,
      autoStartCount: AUTO_START_MAX,
      errorType: null,
    });
    expect(
      (await db.select().from(taskEffects)).filter((e) => e.effectKind === "agent_spawn_request"),
    ).toHaveLength(1);
    expect(
      vi.mocked(sendRuntimeCommand).mock.calls.filter(([, c]) => c.type === "SpawnAgent"),
    ).toHaveLength(1);
  });

  it("maps only fully rested unknown agents to public idle and preserves physical state", async () => {
    const s = await seed({ withWorker: false });
    const physical = {
      ...(await row(s.coordinator.id)),
      state: "unknown" as const,
      pid: null,
      stopReason: "idle_ttl",
    };
    expect(publicAgentState(physical)).toBe("idle");
    expect(physical.state).toBe("unknown");
    expect(presentedAgentState(physical)).toBe("idle");
    expect(presentedAgentState({ ...physical, stopReason: null })).toBe("stopped");
    expect(presentedAgentState({ ...physical, stopReason: null, pid: 42 })).toBe("unknown");
    expect(presentedAgentState({ ...physical, state: "errored" })).toBe("errored");
    expect(presentedAgentState({ ...physical, stopReason: "dormancy_park" })).toBe("stopped");
    expect(publicAgentState({ ...physical, stopReason: "user_stop" })).toBe("unknown");
    expect(publicAgentState({ ...physical, pid: 42 })).toBe("unknown");
    expect(publicAgentState({ ...physical, state: "errored" })).toBe("errored");
  });
});

async function exit(
  id: number,
  reason: "stopped" | "error" = "stopped",
  spawnIncarnationId?: string,
) {
  const agent = await row(id);
  if (!agent.runtimeId) throw new Error("missing runtime");
  const { handleRuntimeSignal } = await import("@/server/runtime/signals");
  await handleRuntimeSignal(
    identifiedRuntimeSignal({
      type: "AgentExited",
      agentId: String(id),
      executionGeneration: agent.executionGeneration,
      spawnIncarnationId: spawnIncarnationId ?? agent.turnIncarnationId,
      exitCode: reason === "error" ? 1 : 0,
      signal: null,
      exitReason: reason,
    }),
    testSignalContext({
      runtimeId: agent.runtimeId,
      connectionId: `test:${agent.runtimeId}`,
      signalId: crypto.randomUUID(),
      sessionAuthority: sessionAuthority(agent.runtimeId, `test:${agent.runtimeId}`, 1),
    }),
  );
}

describe("idle process rest exit and resume", () => {
  it("settles a coordinator crash before queued input can replace it", async () => {
    const s = await seed({ withWorker: false, taskStatus: "running" });
    const agent = await row(s.coordinator.id);
    await db.insert(pendingAgentInputs).values({
      id: ulid(),
      taskId: s.taskId,
      targetAgentId: agent.id,
      payload: "queued before crash",
      kind: "review_notice",
    });
    await exit(agent.id, "error");
    expect((await row(agent.id)).turnIncarnationId).toBe(agent.turnIncarnationId);
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
    await runEffectSweep(db, { kinds: ["db_repair"] });
    const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
    expect(state).toMatchObject({ phase: "closed", outcome: "error" });
    expect((await row(agent.id)).turnIncarnationId).toBe(agent.turnIncarnationId);
    expect(
      vi
        .mocked(sendRuntimeCommand)
        .mock.calls.filter(
          ([, command]) => command.type === "SpawnAgent" || command.type === "SendInput",
        ),
    ).toEqual([]);
  });

  it.each(["coordinator", "validator"] as const)(
    "keeps todos, task and cross-task validation passes after a late error exit of the %s",
    async (role) => {
      const s = await seed();
      if (!s.worker) throw new Error("missing worker");
      const id = role === "coordinator" ? s.coordinator.id : s.worker.id;
      await db.update(roles).set({ isValidator: true }).where(eq(roles.id, s.workerRoleId));
      const foreign = await scaffoldTask(db, {
        accountId: s.accountId,
        userId: s.userId,
        withWorker: false,
      });
      const passIds = [ulid(), ulid()] as const;
      await db.insert(projectSerials).values([
        { projectId: s.projectId, kind: "validation", value: 1 },
        { projectId: foreign.projectId, kind: "validation", value: 1 },
      ]);
      await db.insert(validations).values([
        {
          id: passIds[0],
          taskId: s.taskId,
          projectId: s.projectId,
          number: 1,
          kind: "result",
          status: "running",
          validatorAgentId: id,
          validatorExecutionGeneration: 0,
        },
        {
          id: passIds[1],
          taskId: foreign.taskId,
          projectId: foreign.projectId,
          number: 1,
          kind: "result",
          status: "running",
          validatorAgentId: id,
          validatorExecutionGeneration: 0,
        },
      ]);
      await db.insert(todos).values([
        {
          id: ulid(),
          taskId: s.taskId,
          seq: 1,
          kind: "assignment",
          content: "unfinished assignment",
          targetType: "agent",
          targetAgentId: id,
          createdByAgentId: s.coordinator.id,
        },
        {
          id: ulid(),
          taskId: s.taskId,
          seq: 2,
          kind: "question",
          content: "awaited answer",
          targetType: "agent",
          targetAgentId: s.coordinator.id,
          createdByAgentId: id,
        },
      ]);
      const originalTodos = await db.select().from(todos);
      const originalPasses = await db.select().from(validations);
      await sweep(s.now);
      await exit(id, "error");
      await runEffectSweep(db, { kinds: ["db_repair"] });
      expect(await row(id)).toMatchObject({
        state: "unknown",
        pid: null,
        sessionId: `session-${String(id)}`,
        stopReason: "idle_ttl",
        runtimeIdleSince: null,
      });
      const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
      expect(state).toMatchObject({ phase: "execute", outcome: null });
      expect(await db.select().from(todos)).toEqual(originalTodos);
      expect(await db.select().from(validations)).toEqual(originalPasses);
      expect(await db.select().from(pendingAgentInputs)).toEqual([]);
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
      const browserAgents = await resolveAgents(db, s.taskId);
      expect(browserAgents.find((a) => a.id === id)?.state).toBe("unknown");
      const lifecycle = await db
        .select()
        .from(events)
        .where(and(eq(events.agentId, id), eq(events.eventType, "AgentLifecycleExited")));
      expect(lifecycle).toHaveLength(1);
      expect(lifecycle[0]?.payload).not.toHaveProperty("streamObsoleteReason");
    },
  );

  it.each([
    { lostAck: false, input: "during_stop" },
    { lostAck: true, input: "during_stop" },
    { lostAck: false, input: "late_queued" },
    { lostAck: false, input: "uncertain_claim" },
    { lostAck: false, input: "preparation_failure" },
    { lostAck: false, input: "runtime_effect" },
  ])(
    "resumes the same session once without restart charge, input=$input, lost stop ACK=$lostAck",
    async ({ lostAck, input }) => {
      const s = await seed();
      if (!s.worker) throw new Error("missing worker");
      const id = s.worker.id;
      await db
        .update(agents)
        .set({ restartAttempts: 3, autoStartCount: AUTO_START_MAX })
        .where(eq(agents.id, id));
      const stopped = await row(id);
      if (input !== "during_stop" && input !== "runtime_effect") {
        await db.insert(pendingAgentInputs).values({
          id: ulid(),
          taskId: s.taskId,
          targetAgentId: id,
          payload: "resume this assignment",
          kind: "review_notice",
          createdAt: new Date(s.idleSince.getTime() + 90_000),
          ...(input === "preparation_failure" ? { documentManifest: [] } : {}),
          ...(input === "uncertain_claim"
            ? {
                dispatchClaimedAt: new Date(s.idleSince.getTime() + 95_000),
                deliveryAttemptId: ulid(),
                sentSpawnIncarnationId: stopped.turnIncarnationId,
              }
            : {}),
        });
      }
      if (input === "preparation_failure") {
        vi.mocked(prepareFrozenDocumentManifestRefs).mockRejectedValueOnce(
          new Error("preparation unavailable"),
        );
        expect(await dispatchPendingInputsForAgent(db, id)).toBe("failed");
      }
      if (input === "runtime_effect") {
        await db.insert(taskEffects).values({
          id: ulid(),
          taskId: s.taskId,
          originCycle: 1,
          target: String(id),
          effectKind: "runtime_input",
          runtimeId: s.runtimeId,
          agentId: String(id),
          executionGeneration: 0,
          spawnIncarnationId: stopped.turnIncarnationId,
          payload: { input: "resume this assignment" },
        });
      }
      const stopAt = new Date(s.idleSince.getTime() + 130_000);
      const result = await sweep(stopAt);
      if (lostAck) {
        vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
          await runSendBoundary(args);
          throw new CommandAckLostError({
            runtimeId: args[0],
            commandId: args[4] ?? "test",
            commandType: args[1].type,
            dispatchedAt: new Date(),
            message: "lost stop ACK",
          });
        });
        await runEffectSweep(db, { effectIds: result.effectIds, now: stopAt });
        expect((await effects(s.taskId)).every((e) => e.state === "ambiguous")).toBe(true);
        vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
      }
      // Hold postcommit dispatch so the predecessor exit cannot race its successor's send.
      const countBeforeExit = vi.mocked(sendRuntimeCommand).mock.calls.length;
      const collected = await collectCommitEffects("scope", async () => {
        if (input === "during_stop") {
          if (!lostAck) await runEffectSweep(db, { effectIds: result.effectIds, now: stopAt });
          expect(
            await deliverOrQueueToAgent(db, {
              taskId: s.taskId,
              targetAgentId: id,
              payload: "resume this assignment",
              kind: "review_notice",
              interruptAfterInput: false,
            }),
          ).toEqual({ outcome: "queued" });
          expect(
            (await db.select().from(taskEffects)).filter(
              (e) => e.effectKind === "agent_spawn_request" && e.state === "pending",
            ),
          ).toHaveLength(1);
        }
        await exit(id);
        expect(
          vi
            .mocked(sendRuntimeCommand)
            .mock.calls.slice(countBeforeExit)
            .filter(([, c]) => c.type === "SendInput"),
        ).toHaveLength(0);
      });
      if (!collected.ok) collected.rethrow();
      await flushCommitEffects(db, collected.effects, {
        awaitStarted: true,
        retainSettledConversationRevive: true,
      });
      await flushBackgroundWork();
      await runEffectSweep(db, { kinds: ["db_repair", "agent_spawn_request"] });
      await flushBackgroundWork();
      const all = await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId));
      const requests = all.filter((e) => e.effectKind === "agent_spawn_request");
      expect(requests).toHaveLength(1);
      expect(requests[0]?.payload).toMatchObject({ restartBudget: "none" });
      const children = all.filter((e) => e.effectKind === "runtime_spawn");
      expect(children).toHaveLength(1);
      const child = children[0];
      if (!child?.spawnIncarnationId) throw new Error("missing child incarnation");
      expect(child).toMatchObject({ payload: { restartBudget: "none" }, autoStartChargedAt: null });
      if (child.state === "pending") {
        expect(await dispatchRuntimeSpawnEffectById(db, child.id)).toBe("accepted_unsettled");
      } else {
        expect(child.state).toBe("ambiguous");
      }
      expect(await dispatchRuntimeSpawnEffectById(db, child.id)).toBe("stale");
      const spawns = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.filter(([, c]) => c.type === "SpawnAgent");
      expect(spawns).toHaveLength(1);
      expect(spawns[0]?.[1]).toMatchObject({
        sessionId: stopped.sessionId,
        initialPrompt: stopped.promptSnapshot,
      });
      expect(await row(id)).toMatchObject({
        restartAttempts: 3,
        autoStartCount: AUTO_START_MAX,
        intentionalStopAt: null,
        stopReason: null,
        executionGeneration: 0,
      });
      expect((await effects(s.taskId)).find((e) => e.agentId === String(id))?.state).toBe(
        "succeeded",
      );
      await append(id, {
        type: "AgentLifecycleSpawned",
        agentId: id,
        runtimeId: s.runtimeId,
        executionGeneration: 0,
        spawnIncarnationId: child.spawnIncarnationId,
        pid: 555,
        turnEpoch: 0,
      });
      expect(
        await settleExactRuntimeSpawnEffectFromEvidence(db, child.id, {
          runtimeId: s.runtimeId,
          agentId: id,
          executionGeneration: 0,
          spawnIncarnationId: child.spawnIncarnationId,
        }),
      ).toBe(true);
      await append(id, {
        type: "AgentLifecycleStateChanged",
        agentId: id,
        runtimeId: s.runtimeId,
        executionGeneration: 0,
        spawnIncarnationId: child.spawnIncarnationId,
        state: "idle",
        turnEpoch: 0,
      });
      await dispatchPendingInputsForAgent(db, id);
      await dispatchPendingInputsForAgent(db, id);
      const sends = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.filter(([, c]) => c.type === "SendInput");
      expect(sends).toHaveLength(1);
      expect(sends[0]?.[1]).toMatchObject({
        text: "resume this assignment",
        expectedSpawnIncarnationId: child.spawnIncarnationId,
      });
      const pending = await db.select().from(pendingAgentInputs);
      expect(pending).toHaveLength(1);
      if (!pending[0]?.deliveryAttemptId) throw new Error("input not claimed for delivery");
      expect(
        await consumeDeliveredInput(db, {
          agentId: id,
          executionGeneration: 0,
          spawnIncarnationId: child.spawnIncarnationId,
          deliveryAttemptId: pending[0].deliveryAttemptId,
        }),
      ).toBe(true);
      await dispatchPendingInputsForAgent(db, id);
      expect(await db.select().from(pendingAgentInputs)).toEqual([]);
      expect(
        vi.mocked(sendRuntimeCommand).mock.calls.filter(([, c]) => c.type === "SendInput"),
      ).toHaveLength(1);
    },
  );

  it.each([false, true])(
    "arms a rested conversation coordinator's revive only for owed input, owed=%s",
    async (owed) => {
      const s = await seed({ withWorker: false });
      await updateTaskPolicy(db, s.taskId, { kind: "collab" });
      const id = s.coordinator.id;
      await db
        .update(agents)
        .set({
          promptSnapshotFingerprint: {
            version: 1,
            audience: "collab",
            agentConfig: { type: "claude", model: "opus", effort: null },
          },
        })
        .where(eq(agents.id, id));
      const stopped = await row(id);
      if (owed) {
        await db.insert(pendingAgentInputs).values({
          id: ulid(),
          taskId: s.taskId,
          targetAgentId: id,
          payload: "a new message in the thread",
          kind: "review_notice",
          createdAt: new Date(s.idleSince.getTime() + 125_000),
        });
      }
      const result = await sweep(new Date(s.idleSince.getTime() + 130_000));
      expect(result.parkedAgentIds).toEqual([id]);
      await runEffectSweep(db, { effectIds: result.effectIds });
      await exit(id);
      const spawns = () =>
        vi.mocked(sendRuntimeCommand).mock.calls.filter(([, c]) => c.type === "SpawnAgent");
      await runEffectSweep(db, { kinds: ["db_repair", "agent_spawn_request"] });
      await runEffectSweep(db, { kinds: ["db_repair", "agent_spawn_request"] });
      const session = {
        runtimeId: s.runtimeId,
        connectionId: `test:${s.runtimeId}`,
        activeConnectionSeq: 1,
      };
      await db
        .update(runtimes)
        .set({ connectionLeaseAt: new Date() })
        .where(eq(runtimes.id, s.runtimeId));
      markRuntimeReady(session.runtimeId, session.connectionId, session.activeConnectionSeq);
      await drainPendingInputsForRuntime(db, s.runtimeId);
      await flushBackgroundWork();
      const runtimeLane = {
        lane: "runtime" as const,
        runtimeId: s.runtimeId,
        localSessions: [session],
      };
      await runEffectSweep(db, runtimeLane);
      await runEffectSweep(db, runtimeLane);

      const all = await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId));
      expect(all.filter((e) => e.effectKind === "agent_spawn_request")).toEqual([]);
      if (owed) {
        expect(spawns()).toHaveLength(1);
        expect(spawns()[0]?.[1]).toMatchObject({
          sessionId: stopped.sessionId,
          initialPrompt: stopped.promptSnapshot,
        });
        return;
      }
      expect(all.filter((e) => e.originKey.startsWith("conversation_revive:"))).toEqual([]);
      expect(spawns()).toEqual([]);
      expect(await row(id)).toMatchObject({
        state: "unknown",
        pid: null,
        stopReason: "idle_ttl",
        executionGeneration: stopped.executionGeneration,
      });
    },
  );

  // Collab, goal and plain regular tasks reach Plan through their own policy;
  // manager and integration-origin regular cover the conversation retention route.
  it.each(
    (
      [
        { shape: "collab", retention: "conversation" },
        { shape: "goal", retention: "standard" },
        { shape: "regular", retention: "standard" },
        { shape: "integration-origin regular", retention: "conversation" },
        { shape: "manager", retention: "conversation" },
      ] as const
    ).flatMap((shape) =>
      [0, AUTO_START_MAX].map((autoStartCount) => ({ ...shape, autoStartCount })),
    ),
  )(
    "wakes a rested plan-phase $shape coordinator in its session for user chat, autoStartCount=$autoStartCount",
    async ({ shape, retention, autoStartCount }) => {
      const s = await seed({
        withWorker: false,
        taskStatus: "planning",
        requirePlanApproval: true,
      });
      const id = s.coordinator.id;
      if (shape === "collab")
        await updateTaskPolicy(db, s.taskId, { kind: "collab", requirePlanApproval: true });
      else if (shape === "goal") await updateTaskPolicy(db, s.taskId, { kind: "goal" });
      else if (shape === "integration-origin regular")
        await updateTaskPolicy(db, s.taskId, {
          origin: "channel",
          integrationOriginChannelKey: `slack:T1:C1:${s.taskId}`,
        });
      else if (shape === "manager") await promoteToManagerTask(db, s);
      const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
      if (!task) throw new Error("Missing task");
      expect(task.executionPolicy.retention).toBe(retention);
      await db
        .update(agents)
        .set({
          autoStartCount,
          restartAttempts: 2,
          promptSnapshotFingerprint: {
            version: 1,
            audience: classifyAgentAudience({
              isManager: shape === "manager",
              isCoordinator: true,
              isValidator: false,
              taskKind: task.kind,
            }),
            agentConfig: { type: "claude", model: "opus", effort: null },
          },
        })
        .where(eq(agents.id, id));
      const lifecycle = async () => {
        const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
        return { phase: state?.phase, planGate: state?.planGate, cycle: state?.cycle };
      };
      const planning = await lifecycle();
      expect(planning).toMatchObject({ phase: "plan", planGate: "authoring" });

      const result = await sweep(new Date(s.idleSince.getTime() + 130_000));
      expect(result.parkedAgentIds).toEqual([id]);
      await runEffectSweep(db, { effectIds: result.effectIds });
      await exit(id);
      const rested = await row(id);
      expect(rested).toMatchObject({ state: "unknown", pid: null, stopReason: "idle_ttl" });

      const chat = "Are you still planning?";
      await deliverOrQueueToAgent(db, {
        kind: "user_chat",
        taskId: s.taskId,
        targetAgentId: id,
        payload: chat,
        interruptAfterInput: false,
        recordSystemInput: false,
        triggeringEventId: await seedCoveringUserChat(db, s.taskId, chat),
      });
      await flushBackgroundWork();
      await runEffectSweep(db, { kinds: ["db_repair", "agent_spawn_request"] });
      const runtimeLane = {
        lane: "runtime" as const,
        runtimeId: s.runtimeId,
        localSessions: [
          { runtimeId: s.runtimeId, connectionId: `test:${s.runtimeId}`, activeConnectionSeq: 1 },
        ],
      };
      await runEffectSweep(db, runtimeLane);
      await flushBackgroundWork();

      const calls = () => vi.mocked(sendRuntimeCommand).mock.calls.map(([, command]) => command);
      const spawns = () =>
        calls().flatMap((c) => (c.type === "SpawnAgent" && c.agentId === String(id) ? [c] : []));
      const inputs = () =>
        calls().flatMap((c) => (c.type === "SendInput" && c.agentId === String(id) ? [c] : []));
      expect(spawns()).toHaveLength(1);
      expect(spawns()[0]).toMatchObject({
        sessionId: rested.sessionId,
        initialPrompt: rested.promptSnapshot,
      });
      const starts = (await db.select().from(taskEffects)).filter(
        (effect) =>
          effect.taskId === s.taskId &&
          effect.agentId === String(id) &&
          (effect.effectKind === "runtime_spawn" || effect.effectKind === "runtime_wake") &&
          effect.spawnIncarnationId !== rested.turnIncarnationId,
      );
      expect(starts).toHaveLength(1);
      expect(starts[0]?.payload).toMatchObject({ restartBudget: "none" });
      // The accepted spawn holds the chat until the new process reports ready.
      expect(inputs()).toEqual([]);

      await signalWakeStarted(id);
      const woken = await row(id);
      expect(woken.turnIncarnationId).toBe(starts[0]?.spawnIncarnationId);
      expect(inputs()).toHaveLength(1);
      expect(inputs()[0]).toMatchObject({ expectedSpawnIncarnationId: woken.turnIncarnationId });
      expect(inputs()[0]?.text).toContain(chat);
      expect(await lifecycle()).toEqual(planning);
      expect(woken).toMatchObject({ autoStartCount, restartAttempts: 2 });
    },
  );

  it("keeps the dormancy clock through an idle rest and its exit", async () => {
    const s = await seed({ withWorker: false });
    const id = s.coordinator.id;
    const lastActivity = new Date(s.idleSince.getTime() - 1_000);
    await db.update(tasks).set({ updatedAt: lastActivity }).where(eq(tasks.id, s.taskId));
    const result = await sweep(new Date(s.idleSince.getTime() + 130_000));
    expect(result.parkedAgentIds).toEqual([id]);
    await runEffectSweep(db, { effectIds: result.effectIds });
    await exit(id);
    await runEffectSweep(db, { kinds: ["db_repair"] });
    expect(await row(id)).toMatchObject({ state: "unknown", pid: null, stopReason: "idle_ttl" });
    const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
    expect(task?.updatedAt).toEqual(lastActivity);

    const ttlMs = 10 * 60 * 1000;
    const deps = (now: Date) => ({ now: () => now, ttlMs });
    expect(
      await findDormancyCandidates(db, deps(new Date(lastActivity.getTime() + ttlMs - 1_000))),
    ).not.toContain(s.taskId);
    expect(
      await findDormancyCandidates(db, deps(new Date(lastActivity.getTime() + ttlMs + 1_000))),
    ).toContain(s.taskId);
  });

  it("advances the activity clock when a working process exits", async () => {
    const s = await seed({ withWorker: false });
    const id = s.coordinator.id;
    const agent = await row(id);
    await append(id, {
      type: "AgentLifecycleStateChanged",
      agentId: id,
      runtimeId: s.runtimeId,
      executionGeneration: agent.executionGeneration,
      spawnIncarnationId: agent.turnIncarnationId ?? "",
      state: "working",
      turnEpoch: 2,
    });
    const lastActivity = new Date(s.idleSince.getTime() - 1_000);
    await db.update(tasks).set({ updatedAt: lastActivity }).where(eq(tasks.id, s.taskId));
    await exit(id, "error");
    const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
    expect(task?.updatedAt.getTime()).toBeGreaterThan(lastActivity.getTime());
  });

  it("cancels an unsent stop and clears its markers when Working arrives after admission", async () => {
    const s = await seed({ withWorker: false });
    const before = await row(s.coordinator.id);
    const result = await sweep(s.now);
    if (!before.turnIncarnationId) throw new Error("missing incarnation");
    await append(before.id, {
      type: "AgentLifecycleStateChanged",
      agentId: before.id,
      runtimeId: s.runtimeId,
      executionGeneration: 0,
      spawnIncarnationId: before.turnIncarnationId,
      turnEpoch: 2,
      state: "working",
    });
    const wireSend = vi.fn();
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      await runSendBoundary(args, wireSend);
      return { v: RUNTIME_PROTOCOL_VERSION, kind: "commandAck", commandId: "test", accepted: true };
    });
    await runEffectSweep(db, { effectIds: result.effectIds });
    expect(wireSend).not.toHaveBeenCalled();
    expect((await effects(s.taskId))[0]?.state).toBe("dead");
    expect(await row(before.id)).toMatchObject({
      state: "working",
      runtimeIdleSince: null,
      stopReason: null,
      intentionalStopAt: null,
    });
  });

  it("queues retirement cancellation notices for a rested counterpart", async () => {
    const s = await seed();
    if (!s.worker) throw new Error("missing worker");
    await sweep(s.now);
    await exit(s.coordinator.id);
    await db.insert(todos).values({
      id: ulid(),
      taskId: s.taskId,
      seq: 1,
      kind: "assignment",
      content: "retiring worker",
      targetType: "agent",
      targetAgentId: s.worker.id,
      createdByAgentId: s.coordinator.id,
    });
    const retired = await row(s.worker.id);
    await db
      .update(agents)
      .set({ intentionalStopAt: new Date(), stopReason: "retired", state: "unknown", pid: null })
      .where(eq(agents.id, retired.id));
    expect(
      await releaseTodosForRetiredAgent(db, {
        taskId: s.taskId,
        agent: await row(retired.id),
        reason: "retired by coordinator",
        notify: true,
      }),
    ).toEqual({ releasedCount: 1 });
    const notices = await db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.targetAgentId, s.coordinator.id));
    expect(notices).toHaveLength(1);
    expect(notices[0]?.payload).toContain("retired by coordinator");
    expect(notices[0]?.notificationId).toContain("todo-retirement-cancelled:");
  });
});

describe("idle rest preserves durable input", () => {
  it.each(["pending", "leased"] as const)(
    "transfers a never-dispatched %s runtime_input into one pending row",
    async (state) => {
      const s = await seed({ withWorker: false });
      const agent = await row(s.coordinator.id);
      const inputId = ulid();
      await db.insert(taskEffects).values({
        id: inputId,
        taskId: s.taskId,
        originCycle: 1,
        target: String(agent.id),
        effectKind: "runtime_input",
        state,
        runtimeId: s.runtimeId,
        agentId: String(agent.id),
        executionGeneration: 0,
        spawnIncarnationId: agent.turnIncarnationId,
        payload: { input: "continue after retry" },
        ...(state === "leased"
          ? { leaseToken: ulid(), leaseExpiresAt: new Date(Date.now() + 60_000) }
          : {}),
      });
      expect((await sweep(s.now)).parkedAgentIds).toEqual([agent.id]);
      const [transferred] = await db.select().from(taskEffects).where(eq(taskEffects.id, inputId));
      expect(transferred).toMatchObject({
        state: "dead",
        dispatchedAt: null,
        leaseToken: null,
        leaseExpiresAt: null,
      });
      const pending = await db.select().from(pendingAgentInputs);
      expect(pending).toHaveLength(1);
      expect(pending[0]).toMatchObject({
        payload: "continue after retry",
        targetAgentId: agent.id,
        notificationId: `idle-rest-input:${inputId}`,
      });
      await sweep(s.now);
      expect(await db.select().from(pendingAgentInputs)).toHaveLength(1);
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    },
  );

  it("keeps a dispatched ambiguous runtime_input unresolved without replay or a wake demand", async () => {
    const s = await seed({ withWorker: false });
    const agent = await row(s.coordinator.id);
    const inputId = ulid();
    await db.insert(taskEffects).values({
      id: inputId,
      taskId: s.taskId,
      originCycle: 1,
      target: String(agent.id),
      effectKind: "runtime_input",
      state: "ambiguous",
      runtimeId: s.runtimeId,
      agentId: String(agent.id),
      executionGeneration: 0,
      spawnIncarnationId: agent.turnIncarnationId,
      dispatchedAt: new Date(),
      attemptState: "dispatched",
      payload: { input: "possibly consumed nudge" },
    });
    const [before] = await db.select().from(taskEffects).where(eq(taskEffects.id, inputId));
    expect((await sweep(s.now)).parkedAgentIds).toEqual([agent.id]);
    await exit(agent.id);
    await runEffectSweep(db, { kinds: ["db_repair"] });
    const [after] = await db.select().from(taskEffects).where(eq(taskEffects.id, inputId));
    expect(after).toEqual(before);
    expect(await db.select().from(pendingAgentInputs)).toEqual([]);
    expect(
      (await db.select().from(taskEffects)).filter(
        (e) =>
          e.effectKind === "runtime_spawn" ||
          e.effectKind === "runtime_wake" ||
          (e.effectKind === "agent_spawn_request" && e.state !== "succeeded"),
      ),
    ).toEqual([]);
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
  });

  it("keeps a late preparation-failing row while admitting park at the original deadline", async () => {
    const s = await seed({ withWorker: false });
    const id = s.coordinator.id;
    await db.insert(pendingAgentInputs).values({
      id: ulid(),
      taskId: s.taskId,
      targetAgentId: id,
      kind: "review_notice",
      payload: "prepare later",
      documentManifest: [],
      createdAt: new Date(s.idleSince.getTime() + 90_000),
    });
    vi.mocked(prepareFrozenDocumentManifestRefs).mockRejectedValueOnce(
      new Error("preparation unavailable"),
    );
    expect(await dispatchPendingInputsForAgent(db, id)).toBe("failed");
    const pending = await db.select().from(pendingAgentInputs);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.dispatchClaimedAt).toBeNull();
    expect((await sweep(new Date(s.idleSince.getTime() + 120_000))).parkedAgentIds).toEqual([id]);
    expect(await db.select().from(pendingAgentInputs)).toEqual(pending);
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
  });

  it("accepts new todo targets and validator availability for both pending and completed TTL rest", async () => {
    const s = await seed();
    if (!s.worker) throw new Error("missing worker");
    await sweep(s.now);
    expect(newTodoTargetDecision(await row(s.worker.id), "agent")).toEqual({ kind: "unchanged" });
    await exit(s.worker.id);
    const rested = await row(s.worker.id);
    expect(newTodoTargetDecision(rested, "agent")).toEqual({ kind: "unchanged" });
    expect(await validatorAdmissionRefusal(db, rested)).toBeNull();
  });
});

describe("idle rest projection and sequential send refusals", () => {
  it("verifies the persisted idle clock against lifecycle history", async () => {
    const s = await seed({ withWorker: false });
    const id = s.coordinator.id;
    const original = await row(id);
    if (!original.turnIncarnationId) throw new Error("missing incarnation");
    await append(id, {
      type: "AgentLifecycleStateChanged",
      agentId: id,
      runtimeId: s.runtimeId,
      executionGeneration: 0,
      spawnIncarnationId: original.turnIncarnationId,
      turnEpoch: 1,
      state: "idle",
    });
    expect((await row(id)).runtimeIdleSince).toEqual(s.idleSince);
    await db.transaction((tx) => verifyAgentLifecycleProjection(tx, s.taskId, id));
    await db.update(agents).set({ runtimeIdleSince: null }).where(eq(agents.id, id));
    await expect(
      db.transaction((tx) => verifyAgentLifecycleProjection(tx, s.taskId, id)),
    ).rejects.toBeInstanceOf(LifecycleProjectionMismatchError);
  });

  it("keeps conversation and in-progress dormancy phases eligible", async () => {
    const s = await seed({ taskStatus: "review", withWorker: false });
    await updateTaskPolicy(db, s.taskId, { kind: "collab", dormancyStartedAt: new Date() });
    expect((await sweep(s.now)).parkedAgentIds).toEqual([s.coordinator.id]);
    const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
    expect(state?.phase).toBe("assess");
    expect(state?.outcome).toBeNull();
  });

  it("preserves and unclaims input when a committed park intent wins its final send recheck", async () => {
    const s = await seed({ withWorker: false });
    const wireSend = vi.fn();
    let parked = false;
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      if (args[1].type === "SendInput" && !parked) {
        parked = true;
        expect((await sweep(s.now)).parkedAgentIds).toEqual([s.coordinator.id]);
      }
      await runSendBoundary(args, wireSend);
      return { v: RUNTIME_PROTOCOL_VERSION, kind: "commandAck", commandId: "test", accepted: true };
    });
    const result = await deliverOrQueueToAgent(db, {
      taskId: s.taskId,
      targetAgentId: s.coordinator.id,
      payload: "preserve this input",
      kind: "review_notice",
      interruptAfterInput: false,
    });
    expect(result.outcome).toBe("queued");
    expect(wireSend).not.toHaveBeenCalled();
    const pending = await db.select().from(pendingAgentInputs);
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      payload: "preserve this input",
      dispatchClaimedAt: null,
      deliveryAttemptId: null,
      sentSpawnIncarnationId: null,
    });
  });

  async function claimOnLiveIncarnation(agentId: number, claimedAt: Date) {
    const agent = await row(agentId);
    const id = ulid();
    await db.insert(pendingAgentInputs).values({
      id,
      taskId: agent.taskId,
      targetAgentId: agent.id,
      payload: "already sent to the live process",
      kind: "review_notice",
      dispatchClaimedAt: claimedAt,
      deliveryAttemptId: ulid(),
      sentSpawnIncarnationId: agent.turnIncarnationId,
    });
    return id;
  }
  const spawnRequests = (taskId: string) =>
    db
      .select()
      .from(taskEffects)
      .where(
        and(eq(taskEffects.taskId, taskId), eq(taskEffects.effectKind, "agent_spawn_request")),
      );
  const disconnects = (agentId: number) =>
    db
      .select()
      .from(events)
      .where(and(eq(events.agentId, agentId), eq(events.eventType, "AgentLifecycleDisconnected")));

  it("cancels an unsent stop when the live process was already sent input, and drains to it", async () => {
    const s = await seed({ withWorker: false });
    const agent = await row(s.coordinator.id);
    const claimId = await claimOnLiveIncarnation(agent.id, new Date());
    const parked = await sweep(s.now);
    expect(parked.parkedAgentIds).toEqual([agent.id]);
    const unclaimedId = ulid();
    await db.insert(pendingAgentInputs).values({
      id: unclaimedId,
      taskId: s.taskId,
      targetAgentId: agent.id,
      payload: "queued behind the in-flight input",
      kind: "review_notice",
    });
    const wakeupSeq = async () =>
      (
        await db
          .select({ seq: schedulerWakeups.seq })
          .from(schedulerWakeups)
          .where(eq(schedulerWakeups.runtimeId, s.runtimeId))
      )[0]?.seq ?? 0;
    const seqBefore = await wakeupSeq();
    await ensurePendingInputsDrainable(db, agent.id);
    await flushBackgroundWork();
    // The cancellation requests the runtime pass that sends the remaining input.
    expect(await wakeupSeq()).toBeGreaterThan(seqBefore);
    const kept = await row(agent.id);
    expect(kept).toMatchObject({
      pid: agent.pid,
      turnIncarnationId: agent.turnIncarnationId,
      stopReason: null,
      intentionalStopAt: null,
    });
    expect(kept.idleRestInputGraceUntil).toBeInstanceOf(Date);
    expect(await effects(s.taskId)).toMatchObject([{ state: "dead", dispatchedAt: null }]);
    expect(await spawnRequests(s.taskId)).toEqual([]);
    expect(await disconnects(agent.id)).toEqual([]);
    // Stands in for the woken runtime pass's pending-input stage.
    await drainPendingInputsForRuntime(db, s.runtimeId);
    const sends = vi
      .mocked(sendRuntimeCommand)
      .mock.calls.filter(([, c]) => c.type === "SendInput" || c.type === "StopAgent");
    expect(sends).toHaveLength(1);
    expect(sends[0]?.[1]).toMatchObject({
      type: "SendInput",
      expectedSpawnIncarnationId: agent.turnIncarnationId,
    });
    expect(JSON.stringify(sends[0]?.[1])).toContain("queued behind the in-flight input");
    const pending = await db.select().from(pendingAgentInputs);
    expect(pending.find((p) => p.id === claimId)?.dispatchClaimedAt).toBeInstanceOf(Date);
    expect(pending.find((p) => p.id === unclaimedId)?.dispatchClaimedAt).toBeInstanceOf(Date);
  });

  it("refuses a leased stop at its final fence once in-flight input cancels it", async () => {
    const s = await seed({ withWorker: false });
    const agent = await row(s.coordinator.id);
    await claimOnLiveIncarnation(agent.id, new Date());
    const parked = await sweep(s.now);
    const wireSend = vi.fn();
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      if (args[1].type === "StopAgent") {
        expect(await effects(s.taskId)).toMatchObject([{ state: "leased", dispatchedAt: null }]);
        await ensurePendingInputsDrainable(db, agent.id);
        expect((await row(agent.id)).stopReason).toBeNull();
      }
      await runSendBoundary(args, wireSend);
      return { v: RUNTIME_PROTOCOL_VERSION, kind: "commandAck", commandId: "test", accepted: true };
    });
    await runEffectSweep(db, { effectIds: parked.effectIds });
    expect(wireSend).not.toHaveBeenCalled();
    expect(await row(agent.id)).toMatchObject({ pid: agent.pid, stopReason: null });
    expect((await effects(s.taskId))[0]).toMatchObject({ state: "dead", dispatchedAt: null });
    expect(await spawnRequests(s.taskId)).toEqual([]);
  });

  it("lets one in-flight claim cancel a stop only once; the next rest hands off", async () => {
    const s = await seed({ withWorker: false });
    const agent = await row(s.coordinator.id);
    await claimOnLiveIncarnation(agent.id, new Date());
    await sweep(s.now);
    await ensurePendingInputsDrainable(db, agent.id);
    const graceUntil = (await row(agent.id)).idleRestInputGraceUntil;
    if (!graceUntil) throw new Error("missing grace");
    const second = await sweep(graceUntil);
    expect(second.parkedAgentIds).toEqual([agent.id]);
    // The same claim predates the grace grant, so the admitted stop is handed off.
    await ensurePendingInputsDrainable(db, agent.id);
    expect(await row(agent.id)).toMatchObject({
      pid: null,
      stopReason: "idle_ttl",
      idleRestInputGraceUntil: graceUntil,
    });
    expect(await disconnects(agent.id)).toHaveLength(1);
    expect(await spawnRequests(s.taskId)).toHaveLength(1);
  });

  it("cancels an unsent stop that Working evidence made stale instead of orphaning the process", async () => {
    const s = await seed({ withWorker: false });
    const agent = await row(s.coordinator.id);
    if (!agent.runtimeIdleSince) throw new Error("missing idle evidence");
    await claimOnLiveIncarnation(agent.id, new Date(agent.runtimeIdleSince.getTime() - 10_000));
    await sweep(s.now);
    await runtimeState(agent.id, "working");
    expect(await row(agent.id)).toMatchObject({ runtimeIdleSince: null, stopReason: "idle_ttl" });
    await ensurePendingInputsDrainable(db, agent.id);
    await flushBackgroundWork();
    expect(await row(agent.id)).toMatchObject({
      pid: agent.pid,
      turnIncarnationId: agent.turnIncarnationId,
      stopReason: null,
      intentionalStopAt: null,
    });
    expect(await effects(s.taskId)).toMatchObject([{ state: "dead", dispatchedAt: null }]);
    expect(await spawnRequests(s.taskId)).toEqual([]);
    expect(await disconnects(agent.id)).toEqual([]);
  });
});

async function runtimeState(id: number, next: "working" | "errored") {
  const agent = await row(id);
  if (!agent.runtimeId) throw new Error("missing runtime");
  const { handleRuntimeSignal } = await import("@/server/runtime/signals");
  await handleRuntimeSignal(
    identifiedRuntimeSignal({
      type: "AgentStateChanged",
      agentId: String(id),
      executionGeneration: agent.executionGeneration,
      spawnIncarnationId: agent.turnIncarnationId,
      turnEpoch: agent.turnEpoch,
      state:
        next === "working"
          ? { newState: "working" }
          : {
              newState: "errored",
              errorType: "unknown",
              errorMessage: "provider stopped during TTL teardown",
            },
    }),
    testSignalContext({
      runtimeId: agent.runtimeId,
      connectionId: `test:${agent.runtimeId}`,
      signalId: crypto.randomUUID(),
      sessionAuthority: sessionAuthority(agent.runtimeId, `test:${agent.runtimeId}`, 1),
    }),
  );
}

describe("TTL teardown evidence", () => {
  it("ignores teardown Errored and late error exit without sending worker-error notices", async () => {
    const s = await seed();
    if (!s.worker) throw new Error("missing worker");
    await sweep(s.now);
    const original = await row(s.worker.id);
    await runtimeState(s.worker.id, "errored");
    expect(await row(s.worker.id)).toMatchObject({
      state: "idle",
      pid: original.pid,
      runtimeIdleSince: original.runtimeIdleSince,
      lastErrorKind: null,
      lastErrorMessage: null,
    });
    expect(await db.select().from(pendingAgentInputs)).toEqual([]);
    await exit(s.worker.id, "error");
    await runEffectSweep(db, { kinds: ["db_repair"] });
    expect(await row(s.worker.id)).toMatchObject({
      state: "unknown",
      pid: null,
      stopReason: "idle_ttl",
    });
    expect(await db.select().from(pendingAgentInputs)).toEqual([]);
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
  });

  it("resumes an interrupted consumed input with one continue nudge instead of replaying the assignment", async () => {
    const s = await seed();
    if (!s.worker) throw new Error("missing worker");
    const id = s.worker.id;
    await deliverOrQueueToAgent(db, {
      taskId: s.taskId,
      targetAgentId: id,
      payload: "already consumed assignment",
      kind: "review_notice",
      interruptAfterInput: false,
    });
    const [input] = await db.select().from(pendingAgentInputs);
    const initial = await row(id);
    if (!input?.deliveryAttemptId || !initial.turnIncarnationId)
      throw new Error("input not dispatched");
    const result = await sweep(s.now);
    await runEffectSweep(db, { effectIds: result.effectIds });
    expect(
      await consumeDeliveredInput(db, {
        agentId: id,
        executionGeneration: 0,
        spawnIncarnationId: initial.turnIncarnationId,
        deliveryAttemptId: input.deliveryAttemptId,
      }),
    ).toBe(true);
    await runtimeState(id, "working");
    await exit(id);
    await runEffectSweep(db, { kinds: ["db_repair", "agent_spawn_request"] });
    const pending = await db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.targetAgentId, id));
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ payload: "continue" });
    expect(pending[0]?.notificationId).toContain("idle-rest-resume:");
    const children = (await db.select().from(taskEffects)).filter(
      (e) => e.effectKind === "runtime_spawn" && e.agentId === String(id),
    );
    expect(children).toHaveLength(1);
    expect(children[0]?.payload).toMatchObject({ restartBudget: "none" });
    // The accepted spawn ACK alone sends nothing; the committed AgentSpawned does.
    expect(
      vi
        .mocked(sendRuntimeCommand)
        .mock.calls.flatMap(([, c]) => (c.type === "SendInput" ? [c.text] : [])),
    ).toEqual(["already consumed assignment"]);
    await signalWakeStarted(id);
    const delivered = vi
      .mocked(sendRuntimeCommand)
      .mock.calls.flatMap(([, c]) => (c.type === "SendInput" ? [c] : []));
    expect(delivered.map((c) => c.text)).toEqual(["already consumed assignment", "continue"]);
    expect(delivered[1]?.expectedSpawnIncarnationId).toBe(children[0]?.spawnIncarnationId);
  });
});

describe("new work is transparent to idle rest", () => {
  it.each([
    { tool: "assign", rested: false },
    { tool: "ask_agent", rested: false },
    { tool: "assign", rested: true },
    { tool: "ask_agent", rested: true },
  ])(
    "accepts $tool while rested=$rested without stopped or shutting-down errors",
    async ({ tool, rested }) => {
      const s = await seed();
      if (!s.worker) throw new Error("missing worker");
      await sweep(s.now);
      if (rested) await exit(s.worker.id);
      const session = buildMcpSession(s, "coordinator");
      const create = tool === "assign" ? mcpAssign : mcpAskAgent;
      const result = await create(db, session, {
        agent_id: s.worker.wireName,
        content: "new work while logically idle",
      });
      // Delivery returns after admission, before background wake dispatch and input drain.
      await flushBackgroundWork();
      expect(result.queued).toBe(rested);
      if (rested) {
        // The wake's accepted ACK holds input until AgentSpawned commits.
        expect(
          vi
            .mocked(sendRuntimeCommand)
            .mock.calls.filter(([, command]) => command.type === "SendInput"),
        ).toEqual([]);
        await signalWakeStarted(s.worker.id);
      }
      const created = await db.select().from(todos).where(eq(todos.id, result.todoId));
      expect(created).toHaveLength(1);
      expect(created[0]).toMatchObject({ targetAgentId: s.worker.id, completed: false });
      const pending = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, s.worker.id));
      expect(pending).toHaveLength(1);
      expect(pending[0]?.payload).toContain("new work while logically idle");
      const inputs = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.flatMap(([, command]) => (command.type === "SendInput" ? [command] : []));
      expect(inputs).toHaveLength(1);
      if (rested) {
        expect(inputs[0]).toMatchObject({
          agentId: String(s.worker.id),
          expectedSpawnIncarnationId: (await row(s.worker.id)).turnIncarnationId,
          deliveryAttemptId: pending[0]?.deliveryAttemptId,
        });
        expect(pending[0]?.dispatchClaimedAt).toEqual(expect.any(Date));
      }
      const requests = (await db.select().from(taskEffects)).filter(
        (e) => e.effectKind === "agent_spawn_request",
      );
      if (rested) {
        expect(
          requests.filter((e) => e.lastError !== "no undelivered input is waiting"),
        ).toHaveLength(1);
        expect(
          requests.every(
            (e) =>
              typeof e.payload === "object" &&
              e.payload !== null &&
              "restartBudget" in e.payload &&
              e.payload.restartBudget === "none",
          ),
        ).toBe(true);
        expect(
          vi.mocked(sendRuntimeCommand).mock.calls.filter(([, c]) => c.type === "SpawnAgent"),
        ).toHaveLength(1);
      } else {
        expect(requests).toEqual([]);
        expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
        expect((await row(s.worker.id)).stopReason).toBeNull();
      }
    },
  );
});

async function failedWakeFixture(coordinator = false) {
  const s = await seed({ withWorker: !coordinator });
  if (!coordinator && !s.worker) throw new Error("missing wake worker");
  const id = coordinator ? s.coordinator.id : s.worker?.id;
  if (id === undefined) throw new Error("missing wake agent");
  const parked = await sweep(s.now);
  await runEffectSweep(db, { effectIds: parked.effectIds });
  await exit(id);
  await runEffectSweep(db, { kinds: ["db_repair"] });
  await deliverOrQueueToAgent(db, {
    taskId: s.taskId,
    targetAgentId: id,
    payload: "assignment surviving failed wake",
    kind: "review_notice",
    interruptAfterInput: false,
  });
  await runEffectSweep(db, { kinds: ["agent_spawn_request"] });
  await runEffectSweep(db, { kinds: ["runtime_spawn", "runtime_wake"] });
  await flushBackgroundWork();
  const child = (await db.select().from(taskEffects)).find(
    (e) => e.agentId === String(id) && ["runtime_spawn", "runtime_wake"].includes(e.effectKind),
  );
  if (!child?.spawnIncarnationId) throw new Error("missing dispatched wake");
  expect(child).toMatchObject({ state: "ambiguous", attemptState: "dispatched" });
  return { ...s, id, child };
}
async function failWake(
  id: number,
  errorClass?: "transient" | "permanent" | "shutdown_cancelled",
  incarnation?: string,
) {
  const agent = await row(id);
  if (!agent.runtimeId) throw new Error("missing runtime");
  const { handleRuntimeSignal } = await import("@/server/runtime/signals");
  await handleRuntimeSignal(
    identifiedRuntimeSignal({
      type: "SpawnFailed",
      agentId: String(id),
      executionGeneration: agent.executionGeneration,
      spawnIncarnationId: incarnation ?? agent.turnIncarnationId,
      error: "git fetch origin failed: unexpected http status code: 503",
      errorClass,
    }),
    testSignalContext({
      runtimeId: agent.runtimeId,
      connectionId: `test:${agent.runtimeId}`,
      signalId: crypto.randomUUID(),
      sessionAuthority: sessionAuthority(agent.runtimeId, `test:${agent.runtimeId}`, 1),
    }),
  );
}
async function signalWakeStarted(id: number) {
  const agent = await row(id);
  if (!agent.runtimeId) throw new Error("missing runtime");
  const runtimeId = agent.runtimeId;
  const { handleRuntimeSignal } = await import("@/server/runtime/signals");
  const context = () =>
    testSignalContext({
      runtimeId: agent.runtimeId,
      connectionId: `test:${agent.runtimeId}`,
      signalId: crypto.randomUUID(),
      sessionAuthority: sessionAuthority(runtimeId, `test:${runtimeId}`, 1),
    });
  const identity = {
    agentId: String(id),
    executionGeneration: agent.executionGeneration,
    spawnIncarnationId: agent.turnIncarnationId,
    turnEpoch: 0,
  };
  await handleRuntimeSignal(
    identifiedRuntimeSignal({ type: "AgentSpawned", ...identity, pid: 555 }),
    context(),
  );
  await handleRuntimeSignal(
    identifiedRuntimeSignal({
      type: "AgentStateChanged",
      ...identity,
      state: { newState: "idle" },
    }),
    context(),
  );
  await dispatchPendingInputsForAgent(db, id);
  await dispatchPendingInputsForAgent(db, id);
}
async function failureEvents(id: number) {
  return db
    .select()
    .from(events)
    .where(and(eq(events.agentId, id), eq(events.eventType, "AgentLifecycleSpawnFailed")));
}
async function latestSpawnFailed(id: number) {
  const rows = await db
    .select({ payload: events.payload })
    .from(events)
    .where(and(eq(events.agentId, id), eq(events.eventType, "SpawnFailed")))
    .orderBy(desc(events.id))
    .limit(1);
  return rows[0]?.payload as { errorClass?: string; retryAt?: string } | undefined;
}
async function wakeEffect(id: string) {
  return (await db.select().from(taskEffects).where(eq(taskEffects.id, id)))[0];
}

describe("idle-rest wake spawn failure recovery", () => {
  it.each([false, true])(
    "retries the 1151/1161 failed wake and delivers once to the started retry, coordinator=%s",
    async (coordinator) => {
      const s = await failedWakeFixture(coordinator);
      await failWake(s.id, "transient");
      expect(
        (
          await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.targetAgentId, s.id))
        )[0],
      ).toMatchObject({
        dispatchClaimedAt: null,
        deliveryAttemptId: null,
        sentSpawnIncarnationId: null,
      });
      expect((await failureEvents(s.id))[0]?.payload).not.toHaveProperty("streamObsoleteReason");
      expect(await wakeEffect(s.child.id)).toMatchObject({
        state: "dead",
        leaseToken: null,
        leaseExpiresAt: null,
      });
      const failed = await row(s.id);
      expect(failed).toMatchObject({
        state: "errored",
        pid: null,
        retryReason: "network",
        restartAttempts: 1,
      });
      if (!failed.stoppedAt) throw new Error("missing failed wake stop timestamp");
      expect(retryMarker(failed).getTime() - failed.stoppedAt.getTime()).toBe(30_000);
      expect(
        (await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId)))[0]?.outcome,
      ).toBeNull();
      expect(
        (await db.select().from(events)).filter(
          (e) => e.payload.type === "SystemInput" && e.payload.kind === "worker_spawn_failed",
        ),
      ).toEqual([]);
      const { resumeRetryParkedAgent } = await import("@/server/engine/scheduled-dispatch");
      await resumeRetryParkedAgent(db, {
        agentId: s.id,
        now: new Date(retryMarker(failed).getTime() - 1),
      });
      expect((await row(s.id)).turnIncarnationId).toBe(s.child.spawnIncarnationId);
      await resumeRetryParkedAgent(db, {
        agentId: s.id,
        now: new Date(retryMarker(failed).getTime() + 1),
      });
      expect((await row(s.id)).turnIncarnationId).not.toBe(s.child.spawnIncarnationId);
      await runEffectSweep(db, { kinds: ["runtime_wake"] });
      await signalWakeStarted(s.id);
      const inputs = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.flatMap(([, command]) =>
          command.type === "SendInput" && command.agentId === String(s.id) ? [command] : [],
        );
      // The failed reservation never received input: only the started retry does.
      expect(inputs).toHaveLength(1);
      expect(inputs[0]).toMatchObject({
        expectedSpawnIncarnationId: (await row(s.id)).turnIncarnationId,
      });
      expect(inputs[0]?.expectedSpawnIncarnationId).not.toBe(s.child.spawnIncarnationId);
      expect((await row(s.id)).restartAttempts).toBe(1);
    },
  );

  it("keeps a stale-incarnation failure obsolete without killing the current wake", async () => {
    const s = await failedWakeFixture();
    const before = await row(s.id);
    await failWake(s.id, "transient", crypto.randomUUID());
    expect((await failureEvents(s.id))[0]?.payload).toHaveProperty("streamObsoleteReason");
    expect(await row(s.id)).toMatchObject({
      state: before.state,
      turnIncarnationId: before.turnIncarnationId,
      retryNotBefore: null,
    });
    expect((await wakeEffect(s.child.id))?.state).toBe("ambiguous");
  });

  it("honors a user stop after wake admission, kills the effect and unclaims input", async () => {
    const s = await failedWakeFixture();
    await db
      .update(agents)
      .set({ intentionalStopAt: new Date(), stopReason: "user_stop" })
      .where(eq(agents.id, s.id));
    await db
      .update(pendingAgentInputs)
      .set({
        dispatchClaimedAt: new Date(),
        deliveryAttemptId: ulid(),
        sentSpawnIncarnationId: s.child.spawnIncarnationId,
      })
      .where(eq(pendingAgentInputs.targetAgentId, s.id));
    await failWake(s.id, "transient");
    expect((await failureEvents(s.id))[0]?.payload).toHaveProperty("streamObsoleteReason");
    expect((await wakeEffect(s.child.id))?.state).toBe("dead");
    expect(
      (
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.targetAgentId, s.id))
      )[0],
    ).toMatchObject({
      dispatchClaimedAt: null,
      deliveryAttemptId: null,
      sentSpawnIncarnationId: null,
    });
    const { sweepOwnerlessPendingInputs } = await import("@/server/engine/pending-input-outbox");
    const count = vi.mocked(sendRuntimeCommand).mock.calls.length;
    await sweepOwnerlessPendingInputs(db);
    await runEffectSweep(db, { kinds: ["agent_spawn_request", "runtime_spawn", "runtime_wake"] });
    expect(vi.mocked(sendRuntimeCommand).mock.calls).toHaveLength(count);
    expect((await row(s.id)).retryNotBefore).toBeNull();
  });

  it("a user stop on a retry-parked agent prevents scheduled resume", async () => {
    const s = await failedWakeFixture();
    await failWake(s.id, "transient");
    const failed = await row(s.id);
    const { requestBrowserAgentStop } = await import("@/server/engine/browser-agent-actions");
    await requestBrowserAgentStop(db, {
      projectId: s.projectId,
      taskId: s.taskId,
      agentId: s.id,
      userId: s.userId,
      commandId: ulid(),
    });
    const { resumeRetryParkedAgent } = await import("@/server/engine/scheduled-dispatch");
    await resumeRetryParkedAgent(db, {
      agentId: s.id,
      now: new Date(retryMarker(failed).getTime() + 1),
    });
    expect(await row(s.id)).toMatchObject({
      turnIncarnationId: failed.turnIncarnationId,
      retryNotBefore: null,
      stopReason: "user_stop",
      pid: null,
    });
  });

  it.each(["permanent", undefined] as const)(
    "a %s failure fences automatic input until user recovery",
    async (errorClass) => {
      const s = await failedWakeFixture();
      await failWake(s.id, errorClass);
      expect(await row(s.id)).toMatchObject({ state: "errored", retryNotBefore: null });
      expect((await wakeEffect(s.child.id))?.state).toBe("dead");
      await deliverOrQueueToAgent(db, {
        taskId: s.taskId,
        targetAgentId: s.id,
        payload: "fresh input",
        kind: "review_notice",
        interruptAfterInput: false,
      });
      await runEffectSweep(db, { kinds: ["agent_spawn_request"] });
      expect((await row(s.id)).turnIncarnationId).toBe(s.child.spawnIncarnationId);
      expect((await row(s.id)).errorType).toBe("spawn_failed");
      expect(
        (await db.select().from(taskEffects)).filter(
          (e) => e.effectKind === "agent_spawn_request" && e.target === `${String(s.id)}:0`,
        ),
      ).toHaveLength(1);
      await resetCounterForUserAction(db, s.id);
      const { sweepOwnerlessPendingInputs } = await import("@/server/engine/pending-input-outbox");
      await sweepOwnerlessPendingInputs(db);
      await runEffectSweep(db, { kinds: ["agent_spawn_request"] });
      expect((await row(s.id)).turnIncarnationId).not.toBe(s.child.spawnIncarnationId);
      expect(
        (await db.select().from(taskEffects)).filter(
          (e) => e.effectKind === "agent_spawn_request" && e.target === `${String(s.id)}:0`,
        ),
      ).toHaveLength(2);
    },
  );

  it("a permanent coordinator wake failure fails the task and leaves the agent errored", async () => {
    const s = await failedWakeFixture(true);
    await failWake(s.id, "permanent");
    expect(await row(s.id)).toMatchObject({ state: "errored", retryNotBefore: null });
    expect(
      (await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId)))[0],
    ).toMatchObject({ phase: "closed", outcome: "error" });
  });

  it("a permanent worker wake failure notifies the coordinator", async () => {
    const s = await failedWakeFixture();
    await failWake(s.id, "permanent");
    expect(await row(s.id)).toMatchObject({ state: "errored", retryNotBefore: null });
    expect((await wakeEffect(s.child.id))?.state).toBe("dead");
    expect(
      (await db.select().from(events)).filter(
        (e) => e.payload.type === "SystemInput" && e.payload.kind === "worker_spawn_failed",
      ),
    ).toHaveLength(1);
  });

  it("bounds transient wake retries at three until a user resets the counter", async () => {
    const s = await failedWakeFixture();
    const { resumeRetryParkedAgent } = await import("@/server/engine/scheduled-dispatch");
    for (let attempt = 1; attempt <= 4; attempt++) {
      await failWake(s.id, "transient");
      const failed = await row(s.id);
      expect(failed).toMatchObject({
        restartAttempts: Math.min(attempt, 3),
        autoStartCount: attempt - 1,
      });
      if (attempt === 4) {
        expect(failed.retryNotBefore).toBeNull();
        // An exhausted budget schedules nothing, so the status line shows no retry.
        expect(await latestSpawnFailed(s.id)).not.toHaveProperty("retryAt");
        break;
      }
      expect((await latestSpawnFailed(s.id))?.retryAt).toBe(retryMarker(failed).toISOString());
      await resumeRetryParkedAgent(db, {
        agentId: s.id,
        now: new Date(retryMarker(failed).getTime() + 1),
      });
      await runEffectSweep(db, { kinds: ["runtime_wake"] });
    }
    const failedInputs = vi
      .mocked(sendRuntimeCommand)
      .mock.calls.flatMap(([, command]) => (command.type === "SendInput" ? [command] : []));
    // Failed reservations never reached AgentSpawned, so none received input.
    expect(failedInputs).toEqual([]);
    const recoveryBaseline = vi.mocked(sendRuntimeCommand).mock.calls.length;
    await resetCounterForUserAction(db, s.id);
    expect((await row(s.id)).restartAttempts).toBe(0);
    await deliverOrQueueToAgent(db, {
      taskId: s.taskId,
      targetAgentId: s.id,
      payload: "manual recovery",
      kind: "review_notice",
      interruptAfterInput: false,
    });
    await runEffectSweep(db, { kinds: ["agent_spawn_request"] });
    await runEffectSweep(db, { kinds: ["runtime_spawn"] });
    await signalWakeStarted(s.id);
    // The user reset drops the transient streak. The retained idle-rest
    // recovery does not charge another slot.
    expect(await row(s.id)).toMatchObject({ restartAttempts: 0, autoStartCount: 0 });
    const inputs = vi
      .mocked(sendRuntimeCommand)
      .mock.calls.slice(recoveryBaseline)
      .flatMap(([, command]) =>
        command.type === "SendInput" && command.agentId === String(s.id) ? [command.text] : [],
      );
    expect(inputs).toHaveLength(2);
    expect(inputs).toEqual(
      expect.arrayContaining([
        expect.stringContaining("assignment surviving failed wake"),
        expect.stringContaining("manual recovery"),
      ]),
    );
  });
});

describe("shutdown-cancelled wake", () => {
  it("parks due at once, then charges the scheduled replacement once", async () => {
    const s = await failedWakeFixture();
    const before = Date.now();
    const beforeCount = (await row(s.id)).autoStartCount;
    await failWake(s.id, "shutdown_cancelled");
    const failed = await row(s.id);
    expect(failed).toMatchObject({
      state: "errored",
      restartAttempts: 0,
      autoStartCount: beforeCount,
      retryReason: "network",
    });
    expect(retryMarker(failed).getTime()).toBeGreaterThanOrEqual(before);
    expect(retryMarker(failed).getTime()).toBeLessThanOrEqual(Date.now());
    expect(await latestSpawnFailed(s.id)).toMatchObject({ errorClass: "shutdown_cancelled" });
    expect(await latestSpawnFailed(s.id)).not.toHaveProperty("retryAt");
    expect(
      (await db.select().from(events)).filter(
        (e) => e.payload.type === "SystemInput" && e.payload.kind === "worker_spawn_failed",
      ),
    ).toHaveLength(0);
    const { resumeRetryParkedAgent } = await import("@/server/engine/scheduled-dispatch");
    const spawnsBefore = vi
      .mocked(sendRuntimeCommand)
      .mock.calls.filter(([, command]) => command.type === "SpawnAgent").length;
    await resumeRetryParkedAgent(db, { agentId: s.id, now: new Date() });
    await runEffectSweep(db, { kinds: ["runtime_wake"] });
    expect(
      vi
        .mocked(sendRuntimeCommand)
        .mock.calls.filter(([, command]) => command.type === "SpawnAgent").length,
    ).toBe(spawnsBefore + 1);
    expect(await row(s.id)).toMatchObject({ restartAttempts: 0, autoStartCount: beforeCount + 1 });
    await resumeRetryParkedAgent(db, { agentId: s.id, now: new Date() });
    await runEffectSweep(db, { kinds: ["runtime_wake"] });
    expect((await row(s.id)).autoStartCount).toBe(beforeCount + 1);
  });
});

function retryMarker(agent: typeof agents.$inferSelect) {
  if (!agent.retryNotBefore) throw new Error("missing retry marker");
  return agent.retryNotBefore;
}
