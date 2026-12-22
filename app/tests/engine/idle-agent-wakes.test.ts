import { defaultDormancyDeps } from "@/server/engine/dormancy";
import { fixtureCodePin } from "../helpers/fixtures";
import { drainPendingInputsForRuntime, deliverOrQueueToAgent } from "@/server/engine/delivery";
import { IDLE_AGENT_PROCESS_TTL_MS } from "@/server/engine/idle-agent-rest";
import * as forkBatch from "@/server/engine/fork-batch";
import { seedSlackIntegration, bindTaskToSlackConversation } from "../helpers/slack";
import { readSchedulerLongIdleWorkersCandidates } from "@/server/scheduler/tick";
import { updateTaskPolicy, scaffoldTask } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { effectRetryClock } from "../helpers/effect-retry-clock";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import {
  agents,
  artifacts,
  events,
  forkSpawnAttempts,
  pendingAgentInputs,
  projects,
  projectModels,
  runtimes,
  roles,
  taskEffects,
  tasks,
  todos,
} from "@/server/db/schema";
import {
  authorityForRuntime,
  isRuntimeConnected,
  runtimeHasCapability,
} from "@/server/runtime/connection";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { RuntimeCloseAbortedError } from "@/server/runtime/close-aborted-error";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import * as runtimeCommands from "@/server/runtime/commands";
import { flushBackgroundWork } from "@/server/engine/background";
import { runEffectSweep as runEffectStage } from "@/server/task-state/effects/dispatcher";
import {
  continueDreamWakeAfterIdle as rearmDreamWakeAfterIdle,
  readDreamWakeOwners,
  dreamWakeDemandFromEffect,
  recoverDreamWake,
  hasPendingForkTarget,
} from "@/server/engine/dream-wake";
import * as dreamMetrics from "@/server/engine/memory/dream-metrics";
import { claimEffects } from "@/server/task-state/effects/claim";
import { sweepExpiredLeases } from "@/server/task-state/effects/recovery";
import { handleTaskQuiescence } from "@/server/engine/review";
import {
  loadResultAssessmentSafetyFacts,
  resultAssessmentSafetyBlocker,
} from "@/server/engine/results/assessment-safety";
import {
  maybeFireLongIdleWorkersNudge,
  nextLongIdleWorkersDeadline,
} from "@/server/engine/long-idle-workers";
import { LONG_IDLE_WORKERS_NUDGE_THROTTLE_MS } from "@/lib/nudge-timings";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";
import * as lifecycle from "@/server/engine/lifecycle";
import { settleAbandonedWorkerDream } from "@/server/engine/lifecycle";
import { runRuntimePass } from "@/server/scheduler/runtime-pass";
import { requestDispatch, claimDueWakeups } from "@/server/scheduler/wakeups";
import {
  mcpStopAgent,
  mcpForkAgent,
  recoverForkBatch,
  failDeferredForkBatch,
} from "@/server/engine/plan";
import {
  acceptRuntimeCommand,
  checkedSpyOn,
  runSendBoundary,
} from "../helpers/runtime-command-mocks";
import {
  createTestDatabase,
  destroyTestDatabase,
  observeTestDatabase,
  type TestDb,
} from "../helpers/db";
import { buildMcpSession } from "../helpers/fixtures";
import { seedSubmittedResultV2 } from "../helpers/result-fixtures";
import {
  seedIdleDreamTask,
  seedAbandonedWorkerDream,
  restDreamAgents,
  appendDreamLifecycle,
  dreamAgent,
  reportDreamSpawned,
  reportDreamIdle,
  reportDreamSpawnFailed,
} from "../helpers/idle-dream-wake";
import { RUNTIME_PROTOCOL_VERSION, type RuntimeCommandBody } from "@/server/runtime/protocol";
import { sweepIdleAgentProcesses } from "@/server/engine/idle-agent-park";
import { resetTaskStateStoreForTests } from "@/server/process-task-entity-store";
import { reconcileActiveAgents } from "@/server/task-state/seams/runtime-reconciliation";
import {
  resolveForkContext,
  waitForForkContext,
  completeForkContext,
  rejectForkContextsForRuntime,
  pendingForkContextWaiterCount,
} from "@/server/runtime/fork-context-waiter";
import { activeAgentsSignal } from "../helpers/runtime-signal";

vi.mock("@/server/runtime/connection", { spy: true });
vi.mock("@/server/runtime/commands", { spy: true });
const runtimeCommand = checkedSpyOn(runtimeCommands, "sendRuntimeCommand");

describe("idle-agent-dream-wake", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  beforeEach(async () => {
    ({ db, pglite } = await createTestDatabase());
    runtimeCommand.mockReset().mockImplementation(acceptRuntimeCommand);
    vi.mocked(isRuntimeConnected).mockReturnValue(true);
    vi.mocked(runtimeHasCapability).mockReturnValue(true);
    vi.mocked(authorityForRuntime).mockImplementation((id) =>
      sessionAuthority(id, `test:${id}`, 1),
    );
  });
  afterEach(async () => {
    await flushBackgroundWork();
    await destroyTestDatabase(pglite);
  });
  it("terminates a cancelled capture waiter and ignores late capture and disconnect writers", async () => {
    const seeded = await seedIdleDreamTask(db);
    const source = await dreamAgent(db, seeded.coordinator.id);
    if (!source.runtimeId || !source.turnIncarnationId) throw new Error("source identity absent");
    const attemptId = ulid();
    const owner = {
      attemptId,
      taskId: seeded.taskId,
      runtimeId: source.runtimeId,
      agentId: source.id,
      generation: source.executionGeneration,
      incarnation: source.turnIncarnationId,
    };
    await db.insert(forkSpawnAttempts).values({
      ...owner,
      rootAttemptId: attemptId,
      sourceAgentId: source.id,
      sourceSessionId: source.sessionId ?? "source-session",
      runtimeCommandId: ulid(),
      repoExpiries: [],
      state: "cancelled",
      captureError: "cancelled: task paused",
    });
    await expect(
      waitForForkContext(db, owner, Promise.resolve(), Date.now() + 330_000),
    ).rejects.toThrow("cancelled: task paused");
    for (const error of [undefined, "late capture failure"]) {
      await completeForkContext(db, source.runtimeId, { attemptId, agentId: source.id, error });
    }
    await rejectForkContextsForRuntime(db, source.runtimeId);
    const [attempt] = await db
      .select()
      .from(forkSpawnAttempts)
      .where(eq(forkSpawnAttempts.attemptId, attemptId));
    expect(attempt).toMatchObject({ state: "cancelled", captureError: "cancelled: task paused" });
    expect(await dreamAgent(db, source.id)).toEqual(source);
    expect(await db.select().from(pendingAgentInputs)).toEqual([]);
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
  });

  for (const sent of [false, true]) {
    it(`cancels a fork barrier retaining ${sent ? "sent" : "unsent"} source evidence`, async () => {
      const seeded = await seedIdleDreamTask(db);
      if (!seeded.worker) throw new Error("worker absent");
      const source = await dreamAgent(db, seeded.worker.id);
      const runtimeId = source.runtimeId;
      const incarnation = source.turnIncarnationId;
      if (!runtimeId || !incarnation) throw new Error("source identity absent");
      const batchId = ulid();
      const rootAttemptId = ulid();
      const survivor = ulid();
      const wakeId = ulid();
      const childId = ulid();
      const demand = {
        mode: "fork_source" as const,
        batchId,
        agentId: source.id,
        executionGeneration: source.executionGeneration,
        witness: new Date().toISOString(),
        batch: [{ agentId: seeded.coordinator.id, wireName: "target", assignment: "work" }],
      };
      const batch = {
        batchId,
        sourceAgentId: source.id,
        sourceGeneration: source.executionGeneration,
        sourceRuntimeId: runtimeId,
        sourceOwner: {
          lifecycleEventId: source.lastLifecycleEventId,
          incarnationId: incarnation,
          sessionId: source.sessionId,
        },
        assignerAgentId: seeded.coordinator.id,
        assignerWire: "coordinator",
        sourceAssignment: "abandoned source work",
        memberRootAttemptIds: [rootAttemptId, survivor],
        deferredCapture: true,
        preparing: false,
        failures: [],
        callerMode: "deferred_source" as const,
        sourceReserved: true,
        wakeEffectId: wakeId,
        demand,
      };
      const effectId = await forkBatch.armForkBatch(db, seeded.taskId, batch);
      await db.insert(taskEffects).values([
        {
          id: wakeId,
          taskId: seeded.taskId,
          originCycle: 1,
          effectKind: "db_repair",
          target: String(source.id),
          payload: { repairKey: `dream_wake:${batchId}`, dreamWake: demand },
        },
        {
          id: childId,
          taskId: seeded.taskId,
          originCycle: 1,
          effectKind: "runtime_wake",
          target: String(source.id),
          agentId: String(source.id),
          runtimeId,
          executionGeneration: source.executionGeneration,
          spawnIncarnationId: incarnation,
          state: sent ? "ambiguous" : "pending",
          dispatchedAt: sent ? new Date() : null,
          payload: { reason: `dream wake:${wakeId}` },
        },
      ]);
      const result = await db.transaction((tx) =>
        forkBatch.cancelForkBatchForPauseInTransaction(tx, {
          taskId: seeded.taskId,
          heldSources: [source],
          attempts: [
            {
              attemptId: rootAttemptId,
              rootAttemptId,
              batchId,
              taskId: seeded.taskId,
              agentId: seeded.coordinator.id,
              runtimeId,
              generation: 0,
              incarnation: crypto.randomUUID(),
            },
          ],
        }),
      );
      expect(result.captureWaiters).toEqual([
        { attemptId: rootAttemptId, agentId: seeded.coordinator.id },
      ]);
      expect(result.sourceWakeChildren).toMatchObject([
        { effectId: childId, disposition: sent ? "sent_or_ambiguous" : "proved_unsent" },
      ]);
      const [child] = await db.select().from(taskEffects).where(eq(taskEffects.id, childId));
      if (!child) throw new Error("child absent");
      expect(child.state).toBe(sent ? "ambiguous" : "dead");
      expect(child.dispatchedAt === null).toBe(!sent);
      expect(await dreamAgent(db, source.id)).toEqual(source);
      const cancelled = await forkBatch.readForkBatch(db, batchId);
      expect(cancelled?.effect.state).toBe("succeeded");
      expect(cancelled?.batch).toMatchObject({
        sourceReserved: false,
        sourceAssignmentCancelled: true,
        cancelledRootAttemptIds: [rootAttemptId],
        memberRootAttemptIds: [survivor],
      });
      expect(cancelled?.batch.sourceAssignment).toBeUndefined();
      await forkBatch.writeForkBatch(db, effectId, batch);
      expect(await forkBatch.readForkBatch(db, batchId)).toEqual(cancelled);
      await expect(forkBatch.reserveForkBatchSource(db, batchId, rootAttemptId)).rejects.toThrow(
        "cancelled: task paused",
      );
      if (!cancelled) throw new Error("batch absent");
      expect(await recoverForkBatch(db, cancelled.effect)).toEqual({ outcome: "succeeded" });
      await failDeferredForkBatch(db, cancelled.effect, demand, "late failure");
      expect(await db.select().from(pendingAgentInputs)).toEqual([]);
      const replay = await db.transaction((tx) =>
        forkBatch.cancelForkBatchForPauseInTransaction(tx, {
          taskId: seeded.taskId,
          heldSources: [source],
          attempts: [
            {
              attemptId: rootAttemptId,
              rootAttemptId,
              batchId,
              taskId: seeded.taskId,
              agentId: seeded.coordinator.id,
              runtimeId,
              generation: 0,
              incarnation: crypto.randomUUID(),
            },
          ],
        }),
      );
      expect(replay.sourceWakeChildren).toEqual(result.sourceWakeChildren);
    });
  }

  it("prepares long-idle task, lifecycle and coordinator in one advisory read", async () => {
    const seeded = await scaffoldTask(db, { taskStatus: "planning", coordinatorState: "working" });
    const observed = observeTestDatabase(pglite);
    expect(await maybeFireLongIdleWorkersNudge(observed.db, seeded.taskId, new Date())).toBe(false);
    expect(observed.queries).toHaveLength(1);
    expect(observed.queries[0]?.sql).toContain('left join "task_states"');
    expect(observed.queries[0]?.sql).toContain('left join "agents"');
  });

  const commands = (type: string) =>
    vi
      .mocked(sendRuntimeCommand)
      .mock.calls.filter(([, c]) => c.type === type)
      .map(([, c]) => c);
  async function runEffectSweep(db: TestDb, options: Parameters<typeof runEffectStage>[1]) {
    const result = await runEffectStage(db, {
      ...options,
      now: options?.now ?? (await effectRetryClock(db, options)),
    });
    if (options?.kinds?.some((kind) => kind === "db_repair" || kind === "agent_spawn_request")) {
      await runEffectStage(db, { kinds: ["runtime_spawn", "runtime_wake"] });
    }
    return result;
  }
  async function continueDreamWakeAfterIdle(...args: Parameters<typeof rearmDreamWakeAfterIdle>) {
    const result = await rearmDreamWakeAfterIdle(...args);
    await runEffectSweep(db, { kinds: ["db_repair"] });
    const target = await dreamAgent(db, args[1]);
    if (target.runtimeId) {
      await drainPendingInputsForRuntime(db, target.runtimeId);
    }
    return result;
  }
  async function systemInputs(taskId: string, kind: string) {
    return (await db.select().from(events).where(eq(events.taskId, taskId))).filter(
      (e) =>
        e.eventType === "SystemInput" &&
        e.payload.type === "SystemInput" &&
        e.payload.kind === kind,
    );
  }
  async function driveIdle(id: number) {
    const agent = await signalResumedIdle(id);
    await continueDreamWakeAfterIdle(db, id, agent.executionGeneration, agent.turnIncarnationId);
  }
  async function signalResumedIdle(id: number) {
    await reportDreamSpawned(db, id);
    const agent = await dreamAgent(db, id);
    if (!agent.turnIncarnationId || !agent.runtimeId) throw new Error("missing incarnation");
    const { handleRuntimeSignal } = await import("@/server/runtime/signals");
    const { identifiedRuntimeSignal, testSignalContext } =
      await import("../helpers/runtime-signal");
    await handleRuntimeSignal(
      identifiedRuntimeSignal({
        type: "AgentStateChanged",
        agentId: String(id),
        executionGeneration: agent.executionGeneration,
        spawnIncarnationId: agent.turnIncarnationId,
        state: { newState: "idle" },
        turnEpoch: agent.turnEpoch,
      }),
      testSignalContext({
        runtimeId: agent.runtimeId,
        connectionId: `test:${agent.runtimeId}`,
        signalId: crypto.randomUUID(),
        sessionAuthority: sessionAuthority(agent.runtimeId, `test:${agent.runtimeId}`, 1),
      }),
    );
    return {
      executionGeneration: agent.executionGeneration,
      turnIncarnationId: agent.turnIncarnationId,
    };
  }

  describe("rested worker review safety", () => {
    it.each([false, true])(
      "queues one stop_agent reminder with rested coordinator=%s",
      async (restCoordinator) => {
        const s = await seedIdleDreamTask(db);
        if (!s.worker) throw new Error("missing worker");
        await seedSubmittedResultV2(db, s.taskId);
        await restDreamAgents(
          db,
          restCoordinator ? [s.worker.id, s.coordinator.id] : [s.worker.id],
        );
        expect(await loadResultAssessmentSafetyFacts(db, s.taskId, s.coordinator.id)).toMatchObject(
          {
            liveUnstoppedWorkerCount: 1,
            idleUnstoppedWorkerCount: 1,
            pendingWorkerDream: false,
          },
        );
        expect(
          await resultAssessmentSafetyBlocker(db, {
            taskId: s.taskId,
            coordinatorAgentId: s.coordinator.id,
          }),
        ).toBe("worker_not_stopped");
        await handleTaskQuiescence(db, s.taskId);
        await handleTaskQuiescence(db, s.taskId);
        const notices = await systemInputs(s.taskId, "workers_idle_unstopped_nudge");
        expect(notices).toHaveLength(1);
        expect(JSON.stringify(notices[0]?.payload)).toContain("stop_agent");
        expect(JSON.stringify(notices[0]?.payload)).not.toMatch(/alive, not stopped|live workers/);
        if (restCoordinator) {
          await runEffectSweep(db, { kinds: ["agent_spawn_request", "db_repair"] });
          await vi.waitFor(() => {
            expect(commands("SpawnAgent")).toHaveLength(1);
          });
          expect(commands("SpawnAgent")[0]).toMatchObject({
            agentId: String(s.coordinator.id),
            sessionId: `session-${String(s.coordinator.id)}`,
          });
          expect(
            (await db.select().from(pendingAgentInputs)).some((p) =>
              p.payload.includes("stop_agent"),
            ),
          ).toBe(true);
        } else {
          await drainPendingInputsForRuntime(db, s.runtimeId);
          expect(commands("SendInput")).toHaveLength(1);
        }
      },
    );

    it("counts queued shutdown wakes as dream pending", async () => {
      const s = await seedIdleDreamTask(db);
      if (!s.worker) throw new Error("missing worker");
      await restDreamAgents(db, [s.worker.id]);
      await mcpStopAgent(db, buildMcpSession(s, "coordinator"), s.worker.wireName);
      expect(await loadResultAssessmentSafetyFacts(db, s.taskId, s.coordinator.id)).toMatchObject({
        pendingWorkerDream: true,
      });
      expect(
        await resultAssessmentSafetyBlocker(db, {
          taskId: s.taskId,
          coordinatorAgentId: s.coordinator.id,
        }),
      ).toBe("worker_dream_pending");
      expect(
        (await readDreamWakeOwners(db, s.taskId)).map(dreamWakeDemandFromEffect),
      ).toMatchObject([{ mode: "worker_shutdown" }]);
    });

    it.each([false, true])(
      "includes a rested worker's frozen idle duration with rested coordinator=%s",
      async (restCoordinator) => {
        const s = await seedIdleDreamTask(db);
        if (!s.worker) throw new Error("missing worker");
        await restDreamAgents(
          db,
          restCoordinator ? [s.worker.id, s.coordinator.id] : [s.worker.id],
        );
        expect(await maybeFireLongIdleWorkersNudge(db, s.taskId, new Date())).toBe(true);
        expect(await maybeFireLongIdleWorkersNudge(db, s.taskId, new Date())).toBe(false);
        const notices = await systemInputs(s.taskId, "long_idle_workers_nudge");
        expect(notices).toHaveLength(1);
        expect(JSON.stringify(notices[0]?.payload)).toContain(s.worker.wireName);
        expect(JSON.stringify(notices[0]?.payload)).not.toMatch(/runtime slot|not running|stopped/);
      },
    );

    it("reminds a goalie about its own rested worker while a goal child is live", async () => {
      const s = await seedIdleDreamTask(db);
      if (!s.worker) throw new Error("missing worker");
      await updateTaskPolicy(db, s.taskId, { kind: "goal" });
      const childId = ulid();
      await createTaskWithLifecycle(db, {
        task: withTaskExecutionPolicy({
          ...(await fixtureCodePin(db, s.projectId)),
          id: childId,
          projectId: s.projectId,
          number: s.taskNumber + 1,
          workflowId: s.workflowId,
          slug: "goal-child",
          title: "Goal child",
          content: "d",
          deliveryCode: "required",
          resultRequirement: "required",
          requirePlanApproval: false,
          createdBy: s.userId,
          goalTaskId: s.taskId,
          parentTaskId: s.taskId,
          relatedTaskId: s.taskId,
        }),
        commandId: `test:goal-child:${childId}`,
        ingress: "browser",
        receipt: { scope: "project", scopeId: s.projectId },
      });
      await installLegacyTaskStatusPreset(db, childId, "running");
      await restDreamAgents(db, [s.worker.id]);
      const now = new Date();
      expect(await maybeFireLongIdleWorkersNudge(db, s.taskId, now)).toBe(true);
      expect(await maybeFireLongIdleWorkersNudge(db, s.taskId, new Date())).toBe(false);
      const notices = await systemInputs(s.taskId, "long_idle_workers_nudge");
      expect(notices).toHaveLength(1);
      expect(notices[0]?.agentId).toBe(s.coordinator.id);
      expect(JSON.stringify(notices[0]?.payload)).toContain(s.worker.wireName);
      const sentAt = notices[0]?.createdAt;
      if (!sentAt) throw new Error("missing nudge time");
      expect(await nextLongIdleWorkersDeadline(db, s.runtimeId, now)).toEqual(
        new Date(sentAt.getTime() + LONG_IDLE_WORKERS_NUDGE_THROTTLE_MS),
      );
    });
  });

  it.each(["retired", "validator"] as const)(
    "assessment excludes a %s worker from the shutdown count",
    async (kind) => {
      const s = await seedIdleDreamTask(db);
      if (!s.worker) throw new Error("missing worker");
      await restDreamAgents(db, [s.worker.id]);
      if (kind === "retired")
        await db.update(agents).set({ stopReason: "retired" }).where(eq(agents.id, s.worker.id));
      else await db.update(roles).set({ isValidator: true }).where(eq(roles.id, s.workerRoleId));
      expect(await loadResultAssessmentSafetyFacts(db, s.taskId, s.coordinator.id)).toMatchObject({
        liveUnstoppedWorkerCount: 0,
        idleUnstoppedWorkerCount: 0,
        pendingWorkerDream: false,
      });
      expect(
        await resultAssessmentSafetyBlocker(db, {
          taskId: s.taskId,
          coordinatorAgentId: s.coordinator.id,
        }),
      ).toBeNull();
    },
  );

  it("keeps Slack conversations eligible for the long-idle scheduler scan and deadline", async () => {
    const s = await seedIdleDreamTask(db);
    if (!s.worker) throw new Error("missing worker");
    const future = new Date(s.now.getTime() + LONG_IDLE_WORKERS_NUDGE_THROTTLE_MS + 60_000);
    const candidates = () =>
      readSchedulerLongIdleWorkersCandidates(db, {
        runtimeId: s.runtimeId,
        now: future,
        after: null,
      });
    expect((await candidates()).map((row) => row.taskId)).toContain(s.taskId);
    await db.insert(events).values({
      id: ulid(s.now.getTime()),
      taskId: s.taskId,
      eventType: "SystemInput",
      source: "system",
      createdAt: s.now,
      payload: { type: "SystemInput", kind: "long_idle_workers_nudge", text: "Idle reminder." },
    });
    expect(await nextLongIdleWorkersDeadline(db, s.runtimeId, s.now)).toEqual(
      new Date(s.now.getTime() + LONG_IDLE_WORKERS_NUDGE_THROTTLE_MS),
    );
    const slack = await seedSlackIntegration(db, s);
    await bindTaskToSlackConversation(db, s, slack.binding, { kind: "regular" });
    const [conversation] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
    expect(conversation?.integrationOriginChannelKey).not.toBeNull();
    expect(conversation?.executionPolicy.retention).toBe("conversation");
    expect((await candidates()).map((row) => row.taskId)).toContain(s.taskId);
    expect(await nextLongIdleWorkersDeadline(db, s.runtimeId, s.now)).toEqual(
      new Date(s.now.getTime() + LONG_IDLE_WORKERS_NUDGE_THROTTLE_MS),
    );
    await db
      .update(runtimes)
      .set({ connectionLeaseAt: future })
      .where(eq(runtimes.id, s.runtimeId));
    await db.insert(events).values({
      id: ulid(s.idleSince.getTime()),
      taskId: s.taskId,
      agentId: s.worker.id,
      eventType: "AgentStateChanged",
      source: "runtime",
      createdAt: s.idleSince,
      payload: {
        type: "AgentStateChanged",
        agentId: String(s.worker.id),
        state: { newState: "idle" },
      },
    });
    expect(await maybeFireLongIdleWorkersNudge(db, s.taskId, future)).toBe(false);
    await db.insert(artifacts).values({
      seq: 2,
      id: ulid(),
      taskId: s.taskId,
      agentId: s.worker.id,
      type: "commit",
      title: "worker update",
      refData: { branch: "dev", sha: "a".repeat(40), message: "worker update" },
      createdAt: new Date(s.now.getTime() + 1),
    });
    expect(await maybeFireLongIdleWorkersNudge(db, s.taskId, future)).toBe(true);
  });

  it("declines the long-idle reminder when a rested worker has only crossed the process TTL", async () => {
    const s = await seedIdleDreamTask(db, {}, IDLE_AGENT_PROCESS_TTL_MS + 1_000);
    if (!s.worker) throw new Error("missing worker");
    await restDreamAgents(db, [s.worker.id]);
    expect(await maybeFireLongIdleWorkersNudge(db, s.taskId, new Date())).toBe(false);
    expect(await systemInputs(s.taskId, "long_idle_workers_nudge")).toHaveLength(0);
  });

  describe("rested shutdown and coordinator review", () => {
    it("stop_agent resumes the worker, waits for Idle, dreams once, then stops", async () => {
      const s = await seedIdleDreamTask(db);
      if (!s.worker) throw new Error("missing worker");
      const id = s.worker.id;
      await db.insert(todos).values({
        id: ulid(),
        taskId: s.taskId,
        seq: 1,
        content: "unfinished",
        kind: "assignment",
        targetType: "agent",
        targetAgentId: id,
        createdByAgentId: s.coordinator.id,
      });
      await restDreamAgents(db, [id]);
      expect(await mcpStopAgent(db, buildMcpSession(s, "coordinator"), s.worker.wireName)).toEqual({
        ok: true,
        retired: false,
      });
      await runEffectSweep(db, { kinds: ["db_repair"] });
      await vi.waitFor(() => {
        expect(commands("SpawnAgent")).toHaveLength(1);
      });
      const [child] = (await db.select().from(taskEffects)).filter(
        (e) => e.effectKind === "runtime_wake",
      );
      expect(child).toMatchObject({ state: "ambiguous", payload: { restartBudget: "none" } });
      expect(await dreamAgent(db, id)).toMatchObject({
        dreamingRequestedAt: null,
        shutdownRequestedAt: null,
        lastDreamCompletedAt: null,
      });
      expect((await db.select().from(todos))[0]?.completed).toBe(true);
      await reportDreamSpawned(db, id);
      expect(await dreamAgent(db, id)).toMatchObject({
        dreamingRequestedAt: null,
        lastDreamCompletedAt: null,
      });
      const beforeClaim = Date.now();
      await reportDreamIdle(db, id);
      const agent = await dreamAgent(db, id);
      if (!agent.turnIncarnationId) throw new Error("missing incarnation");
      await continueDreamWakeAfterIdle(db, id, 0, agent.turnIncarnationId);
      expect((await dreamAgent(db, id)).dreamingRequestedAt?.getTime()).toBeGreaterThanOrEqual(
        beforeClaim,
      );
      expect(await systemInputs(s.taskId, "memory_review")).toHaveLength(1);
      expect((await dreamAgent(db, id)).lastDreamCompletedAt).toBeNull();
      expect(commands("StopAgent")).toHaveLength(0);
      // The review turn starts from the delivered prompt, then its Idle
      // follows the dream completion signal path.
      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      const { identifiedRuntimeSignal, testSignalContext } =
        await import("../helpers/runtime-signal");
      const [review] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.kind, "memory_review"));
      if (!review?.deliveryAttemptId) throw new Error("review prompt was not sent");
      for (const newState of ["working", "idle"] as const)
        await handleRuntimeSignal(
          identifiedRuntimeSignal({
            type: "AgentStateChanged",
            agentId: String(id),
            executionGeneration: 0,
            spawnIncarnationId: agent.turnIncarnationId,
            state: { newState },
            turnEpoch: 1,
            ...(newState === "working" ? { startedDeliveryId: review.deliveryAttemptId } : {}),
          }),
          testSignalContext({
            runtimeId: s.runtimeId,
            connectionId: `test:${s.runtimeId}`,
            signalId: crypto.randomUUID(),
            sessionAuthority: sessionAuthority(s.runtimeId, `test:${s.runtimeId}`, 1),
          }),
        );
      expect(commands("StopAgent")).toHaveLength(1);
      expect((await dreamAgent(db, id)).lastDreamCompletedAt).not.toBeNull();
    });

    it.each(["memory_disabled", "validator"] as const)("%s stops without a wake", async (kind) => {
      const s = await seedIdleDreamTask(db);
      if (!s.worker) throw new Error("missing worker");
      await restDreamAgents(db, [s.worker.id]);
      if (kind === "validator")
        await db.update(roles).set({ isValidator: true }).where(eq(roles.id, s.workerRoleId));
      else
        await db.update(projects).set({ memoryEnabled: false }).where(eq(projects.id, s.projectId));
      expect(
        (await mcpStopAgent(db, buildMcpSession(s, "coordinator"), s.worker.wireName)).ok,
      ).toBe(true);
      await runEffectSweep(db, { kinds: ["db_repair"] });
      expect(commands("SpawnAgent")).toHaveLength(0);
      expect(await readDreamWakeOwners(db, s.taskId)).toHaveLength(0);
      expect(await systemInputs(s.taskId, "memory_review")).toHaveLength(0);
    });

    it("rested coordinator review wakes to dream before Result assessment", async () => {
      const s = await seedIdleDreamTask(db, { withWorker: false });
      await db.insert(artifacts).values({
        seq: 3,
        id: ulid(),
        taskId: s.taskId,
        agentId: s.coordinator.id,
        type: "commit",
        title: "integrated",
        refData: { sha: "a".repeat(40), branch: "test", message: "integrated" },
      });
      await seedSubmittedResultV2(db, s.taskId);
      await restDreamAgents(db, [s.coordinator.id]);
      expect(
        await resultAssessmentSafetyBlocker(db, {
          taskId: s.taskId,
          coordinatorAgentId: s.coordinator.id,
        }),
      ).toBe("coordinator_dream_pending");
      await handleTaskQuiescence(db, s.taskId);
      await runEffectSweep(db, { kinds: ["db_repair"] });
      await vi.waitFor(() => {
        expect(commands("SpawnAgent")).toHaveLength(1);
      });
      await driveIdle(s.coordinator.id);
      expect(await systemInputs(s.taskId, "memory_review")).toHaveLength(1);
      expect((await dreamAgent(db, s.coordinator.id)).lastDreamCompletedAt).toBeNull();
      await db
        .update(agents)
        .set({ dreamingRequestedAt: null, lastDreamCompletedAt: new Date() })
        .where(eq(agents.id, s.coordinator.id));
      expect(
        await resultAssessmentSafetyBlocker(db, {
          taskId: s.taskId,
          coordinatorAgentId: s.coordinator.id,
        }),
      ).toBeNull();
    });

    it("a failed coordinator dream start propagates only to a durable quiescence caller", async () => {
      const s = await seedIdleDreamTask(db, { withWorker: false });
      await db.insert(artifacts).values({
        seq: 4,
        id: ulid(),
        taskId: s.taskId,
        agentId: s.coordinator.id,
        type: "commit",
        title: "integrated",
        refData: { sha: "a".repeat(40), branch: "test", message: "integrated" },
      });
      await seedSubmittedResultV2(db, s.taskId);
      await restDreamAgents(db, [s.coordinator.id]);
      const start = vi
        .spyOn(lifecycle, "initiateCoordinatorDreaming")
        .mockRejectedValue(new Error("transient database failure"));
      try {
        await expect(handleTaskQuiescence(db, s.taskId)).resolves.toBeUndefined();
        await expect(handleTaskQuiescence(db, s.taskId, { propagateErrors: true })).rejects.toThrow(
          "transient database failure",
        );
        expect(start).toHaveBeenCalledTimes(2);
      } finally {
        start.mockRestore();
      }
    });
  });

  describe("coordinator review dream wake lease", () => {
    async function restedReviewCoordinator() {
      const s = await seedIdleDreamTask(db, { withWorker: false });
      await db.insert(artifacts).values({
        seq: 5,
        id: ulid(),
        taskId: s.taskId,
        agentId: s.coordinator.id,
        type: "commit",
        title: "integrated",
        refData: { sha: "a".repeat(40), branch: "test", message: "integrated" },
      });
      await seedSubmittedResultV2(db, s.taskId);
      await restDreamAgents(db, [s.coordinator.id]);
      await handleTaskQuiescence(db, s.taskId);
      await runEffectSweep(db, { kinds: ["db_repair"] });
      await vi.waitFor(() => {
        expect(commands("SpawnAgent")).toHaveLength(1);
      });
      return s;
    }
    const dreamWakes = async (taskId: string) =>
      (await db.select().from(taskEffects).where(eq(taskEffects.taskId, taskId))).filter(
        (effect) =>
          effect.effectKind === "db_repair" &&
          (effect.payload as { repairKey?: string }).repairKey?.startsWith("dream_wake:"),
      );

    it("a failed dream child waits until the agent retry marker before another wake", async () => {
      const s = await restedReviewCoordinator();
      await reportDreamSpawnFailed(db, s.coordinator.id);
      const failed = await dreamAgent(db, s.coordinator.id);
      if (!failed.retryNotBefore) throw new Error("missing network retry marker");
      const [parent] = await dreamWakes(s.taskId);
      if (!parent) throw new Error("missing dream parent");
      const children = () =>
        db.select().from(taskEffects).where(eq(taskEffects.effectKind, "runtime_wake"));
      expect((await children()).filter((e) => e.taskId === s.taskId)).toMatchObject([
        { state: "dead" },
      ]);
      // Run the waiting continuation before the marker without advancing its gate.
      await runEffectStage(db, { effectIds: [parent.id], now: parent.availableAt });
      const [waiting] = await dreamWakes(s.taskId);
      expect(waiting?.availableAt).toEqual(failed.retryNotBefore);
      await runEffectStage(db, {
        effectIds: [parent.id],
        now: new Date(failed.retryNotBefore.getTime() - 1),
      });
      expect(commands("SpawnAgent")).toHaveLength(1);
      expect(await systemInputs(s.taskId, "memory_review")).toEqual([]);
      const { resumeRetryParkedAgent } = await import("@/server/engine/scheduled-dispatch");
      await resumeRetryParkedAgent(db, {
        agentId: s.coordinator.id,
        now: new Date(failed.retryNotBefore.getTime() + 1),
      });
      await runEffectStage(db, { kinds: ["runtime_wake"] });
      expect(commands("SpawnAgent")).toHaveLength(2);
      await driveIdle(s.coordinator.id);
      expect(await systemInputs(s.taskId, "memory_review")).toHaveLength(1);
    });

    it("a permanent dream child failure settles the parent without another wake", async () => {
      const s = await restedReviewCoordinator();
      await reportDreamSpawnFailed(db, s.coordinator.id, "permanent");
      const failed = await dreamAgent(db, s.coordinator.id);
      expect(failed).toMatchObject({ state: "errored", pid: null, retryNotBefore: null });
      expect(failed.restartAttempts).toBe(0);
      const [parent] = await dreamWakes(s.taskId);
      if (!parent) throw new Error("missing dream parent");
      await runEffectStage(db, { effectIds: [parent.id], now: parent.availableAt });
      await runEffectStage(db, { kinds: ["runtime_wake"] });
      expect(commands("SpawnAgent")).toHaveLength(1);
      expect(await dreamWakes(s.taskId)).toMatchObject([
        { state: "dead", lastError: "dream wake spawn failed without a retry" },
      ]);
      expect((await dreamAgent(db, s.coordinator.id)).restartAttempts).toBe(0);
    });

    it("stops waking the dream child after the retry budget runs out", async () => {
      const s = await restedReviewCoordinator();
      for (let failure = 1; failure <= 4; failure++) {
        await reportDreamSpawnFailed(db, s.coordinator.id);
        const failed = await dreamAgent(db, s.coordinator.id);
        const [parent] = await dreamWakes(s.taskId);
        if (!parent) throw new Error("missing dream parent");
        if (failure < 4) {
          expect(failed.restartAttempts).toBe(failure);
          if (!failed.retryNotBefore) throw new Error("missing network retry marker");
          await runEffectStage(db, { effectIds: [parent.id], now: parent.availableAt });
          const [waiting] = await dreamWakes(s.taskId);
          expect(waiting?.availableAt).toEqual(failed.retryNotBefore);
          // The backoff elapses: the marker is in the past when the parent runs.
          await db
            .update(agents)
            .set({ retryNotBefore: new Date(Date.now() - 1000) })
            .where(eq(agents.id, s.coordinator.id));
          await runEffectStage(db, {
            effectIds: [parent.id],
            now: new Date(failed.retryNotBefore.getTime() + 1),
          });
          await runEffectStage(db, { kinds: ["runtime_wake"] });
          expect(commands("SpawnAgent")).toHaveLength(failure + 1);
        } else {
          expect(failed.restartAttempts).toBe(3);
          await runEffectStage(db, { effectIds: [parent.id], now: parent.availableAt });
          await runEffectStage(db, { kinds: ["runtime_wake"] });
        }
      }
      await runRetrySchedulerPass(s.coordinator.id);
      expect(commands("SpawnAgent")).toHaveLength(4);
      expect(await dreamWakes(s.taskId)).toMatchObject([{ state: "dead" }]);
      expect(await dreamAgent(db, s.coordinator.id)).toMatchObject({
        restartAttempts: 3,
        retryNotBefore: null,
      });
      expect(await systemInputs(s.taskId, "memory_review")).toEqual([]);
    });

    it("a permanent failure after a transient retry leaves no due marker behind", async () => {
      const s = await restedReviewCoordinator();
      await reportDreamSpawnFailed(db, s.coordinator.id);
      const failed = await dreamAgent(db, s.coordinator.id);
      if (!failed.retryNotBefore) throw new Error("missing network retry marker");
      const [parent] = await dreamWakes(s.taskId);
      if (!parent) throw new Error("missing dream parent");
      await db
        .update(agents)
        .set({ retryNotBefore: new Date(Date.now() - 1000) })
        .where(eq(agents.id, s.coordinator.id));
      await runEffectStage(db, {
        effectIds: [parent.id],
        now: new Date(failed.retryNotBefore.getTime() + 1),
      });
      await runEffectStage(db, { kinds: ["runtime_wake"] });
      expect(commands("SpawnAgent")).toHaveLength(2);
      expect((await dreamAgent(db, s.coordinator.id)).retryNotBefore).toBeNull();
      await reportDreamSpawnFailed(db, s.coordinator.id, "permanent");
      await runEffectStage(db, { effectIds: [parent.id], now: new Date(Date.now() + 60 * 60_000) });
      await runRetrySchedulerPass(s.coordinator.id);
      expect(commands("SpawnAgent")).toHaveLength(2);
      expect(await dreamWakes(s.taskId)).toMatchObject([{ state: "dead" }]);
      expect((await dreamAgent(db, s.coordinator.id)).retryNotBefore).toBeNull();
    });

    async function runRetrySchedulerPass(agentId: number) {
      const { resumeRetryParkedAgent } = await import("@/server/engine/scheduled-dispatch");
      await resumeRetryParkedAgent(db, { agentId, now: new Date(Date.now() + 60 * 60_000) });
      await runEffectStage(db, { kinds: ["runtime_wake", "runtime_spawn"] });
    }

    it("keeps its lease through a prompt build longer than the claim lease", async () => {
      const s = await restedReviewCoordinator();
      const recovery: Awaited<ReturnType<typeof sweepExpiredLeases>>[] = [];
      const load = dreamMetrics.loadZeroResultQueries;
      const spy = vi
        .spyOn(dreamMetrics, "loadZeroResultQueries")
        .mockImplementation(async (...args) => {
          // The recovery job polls 40s after the claim while the prompt builds.
          recovery.push(await sweepExpiredLeases(db, { now: new Date(Date.now() + 40_000) }));
          return load(...args);
        });
      try {
        await driveIdle(s.coordinator.id);
      } finally {
        spy.mockRestore();
      }
      expect(recovery).toEqual([expect.objectContaining({ rearmed: 0 })]);
      expect(await systemInputs(s.taskId, "memory_review")).toHaveLength(1);
      const wakes = await dreamWakes(s.taskId);
      expect(wakes).toHaveLength(1);
      expect(wakes[0]).toMatchObject({ state: "succeeded", retryAttempts: 0, lastError: null });
    });

    it("does no dream work after losing its lease", async () => {
      const s = await restedReviewCoordinator();
      const zeroResult = vi.spyOn(dreamMetrics, "loadZeroResultQueries");
      const gardening = vi.spyOn(dreamMetrics, "loadGardeningCandidates");
      try {
        const agent = await signalResumedIdle(s.coordinator.id);
        await rearmDreamWakeAfterIdle(
          db,
          s.coordinator.id,
          agent.executionGeneration,
          agent.turnIncarnationId,
        );
        const [owner] = await readDreamWakeOwners(db, s.taskId);
        if (!owner) throw new Error("missing dream wake");
        const [claimed] = await claimEffects(db, { effectIds: [owner.id], limit: 1 });
        if (!claimed) throw new Error("dream wake not claimed");
        await db
          .update(taskEffects)
          .set({ leaseToken: ulid() })
          .where(eq(taskEffects.id, claimed.id));

        expect(await recoverDreamWake(db, claimed)).toEqual({ outcome: "lost_lease" });
        expect(zeroResult.mock.calls.length).toBe(0);
        expect(gardening.mock.calls.length).toBe(0);
      } finally {
        zeroResult.mockRestore();
        gardening.mockRestore();
      }
      expect((await dreamAgent(db, s.coordinator.id)).dreamingRequestedAt).toBeNull();
      expect(await systemInputs(s.taskId, "memory_review")).toHaveLength(0);
    });
  });

  describe("durable dormancy dream wake", () => {
    beforeEach(() => {
      // Route the default dependency through the runtime spy that this test configures.
      const realLiveness = defaultDormancyDeps.isRuntimeConnected;
      defaultDormancyDeps.isRuntimeConnected = isRuntimeConnected;
      onTestFinished(() => {
        defaultDormancyDeps.isRuntimeConnected = realLiveness;
      });
    });

    async function dormantFixture() {
      const s = await seedIdleDreamTask(db);
      if (!s.worker) throw new Error("missing worker");
      await restDreamAgents(db, [s.worker.id, s.coordinator.id]);
      const anchor = new Date();
      await db.update(tasks).set({ dormancyStartedAt: anchor }).where(eq(tasks.id, s.taskId));
      return { ...s, worker: s.worker, anchor };
    }
    async function sweep(taskId: string, now = new Date()) {
      const { runDormancySweepForTask } = await import("@/server/engine/dormancy");
      const { dreamDormancyDeps } = await import("../helpers/dream-review");
      // The fixture's worker has been idle 12 minutes, which the long-idle nudge
      // would claim first (`stopped-worker-close-reopen.test.ts`). These specs drive the
      // wake that follows a dream decision.
      return runDormancySweepForTask(db, taskId, {
        ...dreamDormancyDeps(
          () => now,
          () => Promise.resolve(),
        ),
        nudgeBeforeRest: () => Promise.resolve(false),
      });
    }
    async function readyOwners(taskId: string) {
      for (const owner of await readDreamWakeOwners(db, taskId)) {
        await db
          .update(taskEffects)
          .set({ availableAt: new Date() })
          .where(eq(taskEffects.id, owner.id));
      }
      await runEffectSweep(db, { kinds: ["db_repair"] });
      await flushBackgroundWork();
    }

    it("wakes workers before coordinator and starts the five-minute timeout at the dream claim", async () => {
      const s = await dormantFixture();
      expect(await sweep(s.taskId)).toMatchObject({ phase: "waiting", agentIds: [s.worker.id] });
      await readyOwners(s.taskId);
      await vi.waitFor(() => {
        expect(commands("SpawnAgent")).toHaveLength(1);
      });
      expect(await dreamAgent(db, s.worker.id)).toMatchObject({
        dreamingRequestedAt: null,
        lastDreamCompletedAt: null,
      });
      expect(await sweep(s.taskId, new Date(s.anchor.getTime() + 6 * 60_000))).toMatchObject({
        phase: "waiting",
        reason: "dream_wake_pending",
      });
      await driveIdle(s.worker.id);
      const claim = (await dreamAgent(db, s.worker.id)).dreamingRequestedAt;
      if (!claim) throw new Error("missing dream claim");
      expect((await dreamAgent(db, s.worker.id)).lastDreamCompletedAt).toBeNull();
      expect(await systemInputs(s.taskId, "memory_review")).toHaveLength(1);
      expect(await sweep(s.taskId, new Date(claim.getTime() + 5 * 60_000 - 1))).toMatchObject({
        phase: "waiting",
        reason: "dream_in_flight",
      });
      expect((await dreamAgent(db, s.worker.id)).lastDreamCompletedAt).toBeNull();
      expect(await sweep(s.taskId, new Date(claim.getTime() + 5 * 60_000))).toMatchObject({
        phase: "waiting",
        agentIds: [s.coordinator.id],
      });
      expect((await dreamAgent(db, s.worker.id)).lastDreamCompletedAt).not.toBeNull();
      await readyOwners(s.taskId);
      expect(commands("SpawnAgent")).toHaveLength(2);
      await driveIdle(s.coordinator.id);
      expect(await systemInputs(s.taskId, "memory_review")).toHaveLength(2);
    });

    it("external input cancels dormancy while waking and drains after startup Idle", async () => {
      const s = await dormantFixture();
      await sweep(s.taskId);
      await readyOwners(s.taskId);
      const { deliverOrQueueToAgent, dispatchPendingInputsForAgent } =
        await import("@/server/engine/delivery");
      await deliverOrQueueToAgent(db, {
        taskId: s.taskId,
        targetAgentId: s.worker.id,
        payload: "external follow-up",
        kind: "review_notice",
        interruptAfterInput: false,
      });
      expect(await sweep(s.taskId)).toMatchObject({ phase: "aborted" });
      expect(
        (await db.select().from(tasks).where(eq(tasks.id, s.taskId)))[0]?.dormancyStartedAt,
      ).toBeNull();
      await driveIdle(s.worker.id);
      await dispatchPendingInputsForAgent(db, s.worker.id);
      expect(await systemInputs(s.taskId, "memory_review")).toHaveLength(0);
      expect(
        commands("SendInput").filter(
          (c) => c.type === "SendInput" && c.text === "external follow-up",
        ),
      ).toHaveLength(1);
      await vi.waitFor(() => {
        expect(commands("SpawnAgent")).toHaveLength(1);
      });
    });

    it.each(["no_send", "rejected", "lost_ack"] as const)(
      "recovery distinguishes %s without duplicate wakes",
      async (failure) => {
        const s = await dormantFixture();
        const { CommandAckRejectedError } = await import("@/server/runtime/commands");
        const { CommandNotDispatchedError, CommandAckLostError } =
          await import("@/server/runtime/connection");
        const { runSendBoundary } = await import("../helpers/runtime-command-mocks");
        let failed = false;
        vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
          if (args[1].type === "SpawnAgent" && !failed) {
            failed = true;
            if (failure === "no_send")
              throw new CommandNotDispatchedError("test transport refused before send");
            await runSendBoundary(args);
            if (failure === "rejected")
              throw new CommandAckRejectedError("wake-rejected", "spawn reservation refused");
            throw new CommandAckLostError({
              runtimeId: s.runtimeId,
              commandId: "wake-lost",
              commandType: "SpawnAgent",
              dispatchedAt: new Date(),
              message: "wake ACK lost",
            });
          }
          return acceptRuntimeCommand(...args);
        });
        await sweep(s.taskId);
        await readyOwners(s.taskId);
        const first = (await db.select().from(taskEffects)).find(
          (e) => e.effectKind === "runtime_wake",
        );
        expect(first?.state).toBe(
          failure === "rejected" ? "dead" : failure === "no_send" ? "pending" : "ambiguous",
        );
        if (failure === "no_send" && first) {
          await db
            .update(taskEffects)
            .set({ availableAt: new Date() })
            .where(eq(taskEffects.id, first.id));
          await runEffectSweep(db, { effectIds: [first.id] });
        }
        await readyOwners(s.taskId);
        const children = (await db.select().from(taskEffects)).filter(
          (e) => e.effectKind === "runtime_wake",
        );
        expect(children).toHaveLength(failure === "rejected" ? 2 : 1);
        expect(commands("SpawnAgent")).toHaveLength(failure === "lost_ack" ? 1 : 2);
        expect(await systemInputs(s.taskId, "memory_review")).toHaveLength(0);
        await driveIdle(s.worker.id);
        expect(await systemInputs(s.taskId, "memory_review")).toHaveLength(1);
        await readyOwners(s.taskId);
        expect(commands("SpawnAgent")).toHaveLength(failure === "lost_ack" ? 1 : 2);
      },
    );
  });

  it("shutdown dream wake retries a rejected child", async () => {
    const s = await seedIdleDreamTask(db);
    if (!s.worker) throw new Error("missing worker");
    await restDreamAgents(db, [s.worker.id]);
    const { CommandAckRejectedError } = await import("@/server/runtime/commands");
    const { runSendBoundary } = await import("../helpers/runtime-command-mocks");
    let rejected = false;
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      if (args[1].type === "SpawnAgent" && !rejected) {
        rejected = true;
        await runSendBoundary(args);
        throw new CommandAckRejectedError("wake-rejected", "spawn reservation refused");
      }
      return acceptRuntimeCommand(...args);
    });
    await mcpStopAgent(db, buildMcpSession(s, "coordinator"), s.worker.wireName);
    await flushBackgroundWork();
    await runEffectSweep(db, { kinds: ["db_repair"] });
    const children = (await db.select().from(taskEffects)).filter(
      (effect) => effect.effectKind === "runtime_wake",
    );
    expect(children).toHaveLength(1);
    expect(children[0]?.state).toBe("dead");
    expect(await dreamAgent(db, s.worker.id)).toMatchObject({ state: "errored", stopReason: null });
    const owners = await readDreamWakeOwners(db, s.taskId);
    expect(owners).toHaveLength(1);
    for (const owner of owners) {
      expect(dreamWakeDemandFromEffect(owner).noSendChildId).toBe(children[0]?.id);
      await db
        .update(taskEffects)
        .set({ availableAt: new Date() })
        .where(eq(taskEffects.id, owner.id));
    }
    await runEffectSweep(db, { kinds: ["db_repair"] });
    const retried = (await db.select().from(taskEffects)).filter(
      (effect) => effect.effectKind === "runtime_wake",
    );
    expect(retried).toHaveLength(2);
    const fresh = retried.find((effect) => effect.id !== children[0]?.id);
    expect(fresh?.spawnIncarnationId).not.toBe(children[0]?.spawnIncarnationId);
    expect(commands("SpawnAgent")).toHaveLength(2);
    expect(await systemInputs(s.taskId, "memory_review")).toHaveLength(0);
    await driveIdle(s.worker.id);
    expect(await systemInputs(s.taskId, "memory_review")).toHaveLength(1);
    expect((await dreamAgent(db, s.worker.id)).dreamingQueuedAt).toBeNull();
    await runEffectSweep(db, { kinds: ["db_repair"] });
    expect(commands("SpawnAgent")).toHaveLength(2);
  });

  it("shutdown wake survives an ordinary notice and sends the dream before that queued input", async () => {
    const s = await seedIdleDreamTask(db);
    if (!s.worker) throw new Error("missing worker");
    await restDreamAgents(db, [s.worker.id]);
    await mcpStopAgent(db, buildMcpSession(s, "coordinator"), s.worker.wireName);
    await flushBackgroundWork();
    expect(
      await deliverOrQueueToAgent(db, {
        taskId: s.taskId,
        targetAgentId: s.worker.id,
        payload: "ordinary notice during shutdown",
        kind: "review_notice",
        interruptAfterInput: false,
      }),
    ).toMatchObject({ outcome: "queued" });
    // Dispatch detaches after durable admission; startup evidence must name its replacement.
    await flushBackgroundWork();
    const waking = await dreamAgent(db, s.worker.id);
    expect(commands("SpawnAgent")).toHaveLength(1);
    expect(commands("SpawnAgent")[0]).toMatchObject({
      executionGeneration: waking.executionGeneration,
      spawnIncarnationId: waking.turnIncarnationId,
    });
    expect(commands("SendInput")).toHaveLength(0);
    await driveIdle(s.worker.id);
    expect(await systemInputs(s.taskId, "memory_review")).toHaveLength(1);
    expect(commands("SpawnAgent")).toHaveLength(1);
    expect(commands("SendInput")).toHaveLength(1);
    expect(
      commands("SendInput").some(
        (command) =>
          command.type === "SendInput" && command.text === "ordinary notice during shutdown",
      ),
    ).toBe(false);
    expect(
      (await db.select().from(pendingAgentInputs)).some(
        (p) => p.payload === "ordinary notice during shutdown",
      ),
    ).toBe(true);
  });

  it("the runtime sweep stops a legacy abandoned dream and admits the queued successor once", async () => {
    const s = await seedAbandonedWorkerDream(db);
    const [next] = await db
      .insert(agents)
      .values({
        taskId: s.taskId,
        roleId: s.abandonedWorker.roleId,
        state: "idle",
        wireName: "worker_2",
        instanceIndex: 2,
        runtimeId: s.runtimeId,
        pid: 902,
        turnIncarnationId: crypto.randomUUID(),
        agentConfig: s.abandonedWorker.agentConfig,
        dreamingQueuedAt: new Date(s.now.getTime() - 60_000),
        worktreePath: "/test/next-dream",
        branchName: "test/next-dream",
      })
      .returning();
    if (!next) throw new Error("missing queued successor");
    vi.mocked(sendRuntimeCommand).mockClear();
    await db
      .update(agents)
      .set({ state: "working", runtimeObservedState: "working" })
      .where(eq(agents.id, s.coordinator.id));
    await db
      .update(runtimes)
      .set({ worktreeSweepDueAt: new Date(s.now.getTime() + 60 * 60_000) })
      .where(eq(runtimes.id, s.runtimeId));
    await requestDispatch(db, s.runtimeId, { now: s.now });
    const [wakeup] = await claimDueWakeups(db, {
      now: s.now,
      limit: 1,
      localSessions: [
        { runtimeId: s.runtimeId, connectionId: `test:${s.runtimeId}`, activeConnectionSeq: 1 },
      ],
    });
    if (!wakeup) throw new Error("missing runtime maintenance wakeup");
    await runRuntimePass(wakeup, {
      db,
      now: () => s.now,
      isRuntimeConnected: () => Promise.resolve(true),
    });
    const settled = await dreamAgent(db, s.abandonedWorker.id);
    expect(settled.dreamingRequestedAt).toBeNull();
    expect(settled.dreamingQueuedAt).toBeNull();
    expect(settled.lastDreamCompletedAt).not.toBeNull();
    expect(settled.shutdownRequestedAt).toEqual(s.requestedAt);
    expect(
      commands("StopAgent").filter(
        (c) => c.type === "StopAgent" && c.agentId === String(s.abandonedWorker.id),
      ),
    ).toEqual([
      expect.objectContaining({
        agentId: String(settled.id),
        expectedExecutionGeneration: s.abandonedWorker.executionGeneration,
        expectedSpawnIncarnationId: s.abandonedWorker.turnIncarnationId,
      }),
    ]);
    const successor = await dreamAgent(db, next.id);
    expect(successor.dreamingRequestedAt).not.toBeNull();
    const pending = await db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.targetAgentId, next.id));
    expect(pending).toHaveLength(1);
    expect(pending[0]?.kind).toBe("memory_review");
    expect(
      await settleAbandonedWorkerDream(db, s.abandonedWorker, {
        now: s.now,
        authority: sessionAuthority(s.runtimeId, `test:${s.runtimeId}`, 1),
      }),
    ).toBe(false);
    expect(
      commands("StopAgent").filter(
        (c) => c.type === "StopAgent" && c.agentId === String(s.abandonedWorker.id),
      ),
    ).toHaveLength(1);
    expect((await dreamAgent(db, next.id)).dreamingRequestedAt).toEqual(
      successor.dreamingRequestedAt,
    );
  });

  it("a cancellable settlement leaves the armed stop to the effect runner", async () => {
    const s = await seedAbandonedWorkerDream(db);
    vi.mocked(sendRuntimeCommand).mockClear();
    expect(
      await settleAbandonedWorkerDream(db, s.abandonedWorker, {
        now: s.now,
        authority: sessionAuthority(s.runtimeId, `test:${s.runtimeId}`, 1),
        signal: new AbortController().signal,
      }),
    ).toBe(true);
    await flushBackgroundWork();
    expect(commands("StopAgent")).toHaveLength(0);
    const stops = (
      await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId))
    ).filter((effect) => effect.effectKind === "runtime_stop");
    expect(stops.map((effect) => effect.state)).toEqual(["pending"]);
  });

  it("an abort that lands while the settlement waits for its locks rolls it back", async () => {
    const s = await seedAbandonedWorkerDream(db);
    vi.mocked(sendRuntimeCommand).mockClear();
    const controller = new AbortController();
    // The signal is live when the settlement starts and aborts as its transaction opens.
    const transaction = db.transaction.bind(db);
    vi.spyOn(db, "transaction").mockImplementationOnce((fn, config) => {
      controller.abort();
      return transaction(fn, config);
    });
    await expect(
      settleAbandonedWorkerDream(db, s.abandonedWorker, {
        now: s.now,
        authority: sessionAuthority(s.runtimeId, `test:${s.runtimeId}`, 1),
        signal: controller.signal,
      }),
    ).rejects.toBeInstanceOf(RuntimeCloseAbortedError);
    await flushBackgroundWork();
    const after = await dreamAgent(db, s.abandonedWorker.id);
    expect(after.dreamingRequestedAt).toEqual(s.abandonedWorker.dreamingRequestedAt);
    expect(after.lastDreamCompletedAt).toEqual(s.abandonedWorker.lastDreamCompletedAt);
    expect(commands("StopAgent")).toHaveLength(0);
    expect(
      (await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId))).filter(
        (effect) => effect.effectKind === "runtime_stop",
      ),
    ).toEqual([]);
  });

  it.each(["disconnect", "lost_ack"] as const)(
    "retains the durable abandoned-dream stop after %s",
    async (failure) => {
      const s = await seedAbandonedWorkerDream(db);
      const { CommandNotDispatchedError, CommandAckLostError } =
        await import("@/server/runtime/connection");
      const { runSendBoundary } = await import("../helpers/runtime-command-mocks");
      vi.mocked(sendRuntimeCommand).mockClear();
      let failed = false;
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        if (args[1].type === "StopAgent" && !failed) {
          failed = true;
          if (failure === "disconnect")
            throw new CommandNotDispatchedError("stop transport disconnected");
          await runSendBoundary(args);
          throw new CommandAckLostError({
            runtimeId: s.runtimeId,
            commandId: args[4] ?? "stop",
            commandType: "StopAgent",
            dispatchedAt: new Date(),
            message: "stop ACK lost",
          });
        }
        return acceptRuntimeCommand(...args);
      });
      expect(
        await settleAbandonedWorkerDream(db, s.abandonedWorker, {
          now: s.now,
          authority: sessionAuthority(s.runtimeId, `test:${s.runtimeId}`, 1),
        }),
      ).toBe(true);
      const [effect] = (await db.select().from(taskEffects)).filter(
        (e) => e.effectKind === "runtime_stop",
      );
      expect(effect?.state).toBe(failure === "disconnect" ? "pending" : "ambiguous");
      expect(effect?.payload).toMatchObject({
        abandonedDreamShutdown: { shutdownRequestedAt: s.requestedAt.toISOString() },
      });
      if (!effect) throw new Error("missing durable shutdown stop");
      expect((await dreamAgent(db, s.abandonedWorker.id)).dreamingRequestedAt).toBeNull();
      const retryAt = new Date(s.now.getTime() + 60_000);
      await db
        .update(runtimes)
        .set({ status: "connected", connectionLeaseAt: retryAt })
        .where(eq(runtimes.id, s.runtimeId));
      await runEffectSweep(db, { effectIds: [effect.id], now: retryAt });
      if (failure === "lost_ack") {
        expect(commands("StopAgent")).toHaveLength(1);
        expect(
          (await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id)))[0],
        ).toEqual(effect);
        const owner = await dreamAgent(db, s.abandonedWorker.id);
        expect(owner.dreamingRequestedAt).toBeNull();
        expect(owner.dreamingQueuedAt).toBeNull();
        expect(owner.lastDreamCompletedAt).not.toBeNull();
        expect(
          await settleAbandonedWorkerDream(db, s.abandonedWorker, {
            now: retryAt,
            authority: sessionAuthority(s.runtimeId, `test:${s.runtimeId}`, 1),
          }),
        ).toBe(false);
        return;
      }
      expect(commands("StopAgent")).toHaveLength(2);
      const [retried] = await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
      expect(retried?.state).toBe("succeeded");
      const sends = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.filter((call) => call[1].type === "StopAgent");
      expect(sends[0]?.[4]).toBe(effect.id);
      expect(sends[1]?.[4]).toBe(effect.id);
    },
  );

  it.each(["revived", "new_dream"] as const)(
    "the durable stop fence protects a same-incarnation worker that is %s",
    async (change) => {
      const s = await seedAbandonedWorkerDream(db);
      const { runSendBoundary } = await import("../helpers/runtime-command-mocks");
      let writes = 0;
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        if (args[1].type === "StopAgent") {
          await db
            .update(agents)
            .set(
              change === "revived"
                ? { shutdownRequestedAt: null, state: "working" }
                : { dreamingRequestedAt: new Date(s.now.getTime() + 1_000) },
            )
            .where(eq(agents.id, s.abandonedWorker.id));
          await runSendBoundary(args, () => {
            writes++;
          });
        }
        return acceptRuntimeCommand(...args);
      });
      expect(
        await settleAbandonedWorkerDream(db, s.abandonedWorker, {
          now: s.now,
          authority: sessionAuthority(s.runtimeId, `test:${s.runtimeId}`, 1),
        }),
      ).toBe(true);
      const after = await dreamAgent(db, s.abandonedWorker.id);
      expect(after.executionGeneration).toBe(s.abandonedWorker.executionGeneration);
      expect(after.turnIncarnationId).toBe(s.abandonedWorker.turnIncarnationId);
      expect(writes).toBe(0);
      const stops = (await db.select().from(taskEffects)).filter(
        (e) => e.effectKind === "runtime_stop",
      );
      expect(stops).toHaveLength(1);
      expect(stops[0]?.state).toBe("dead");
    },
  );
});

describe("idle-agent-fork-wake", () => {
  let sourceStopCause = "idle_ttl";
  type Spawn = Extract<RuntimeCommandBody, { type: "SpawnAgent" }>;
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  const supervisors = new Set<string>();
  const captures: Spawn[] = [];
  let capturesDispatched: PromiseWithResolvers<undefined>;
  let runtimeId: string;
  beforeEach(async () => {
    ({ db, pglite } = await createTestDatabase());
    supervisors.clear();
    captures.length = 0;
    capturesDispatched = Promise.withResolvers<undefined>();
    vi.mocked(authorityForRuntime).mockImplementation((id) =>
      sessionAuthority(id, `test:${id}`, 1),
    );
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      const command = args[1];
      if (command.type === "SpawnAgent" && command.forkFrom) {
        await runSendBoundary(args, () => {
          if (!supervisors.has(command.forkFrom?.agentId ?? ""))
            throw new Error("fork source supervisor is not live");
        });
        captures.push(command);
        if (captures.length === 2) capturesDispatched.resolve(undefined);
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: "fork",
          accepted: true,
        };
      }
      return acceptRuntimeCommand(...args);
    });
  });
  afterEach(async () => {
    if (runtimeId) await rejectForkContextsForRuntime(db, runtimeId);
    expect(pendingForkContextWaiterCount()).toBe(0);
    await flushBackgroundWork();
    await destroyTestDatabase(pglite);
  });
  async function runEffectSweep(db: TestDb, options: Parameters<typeof runEffectStage>[1]) {
    const result = await runEffectStage(db, options);
    if (options?.kinds?.some((kind) => kind === "db_repair" || kind === "agent_spawn_request")) {
      await runEffectStage(db, { kinds: ["runtime_spawn", "runtime_wake"] });
    }
    return result;
  }
  async function continueDreamWakeAfterIdle(...args: Parameters<typeof rearmDreamWakeAfterIdle>) {
    const result = await rearmDreamWakeAfterIdle(...args);
    await runEffectSweep(db, { kinds: ["db_repair"] });
    return result;
  }
  async function setup() {
    const s = await seedIdleDreamTask(db);
    runtimeId = s.runtimeId;
    if (!s.worker) throw new Error("missing source worker");
    supervisors.add(String(s.coordinator.id));
    await restDreamAgents(db, [s.worker.id]);
    if (sourceStopCause !== "idle_ttl")
      await db
        .update(agents)
        .set({
          stopReason: sourceStopCause,
          shutdownRequestedAt: sourceStopCause === "shutdown" ? new Date() : null,
          workspaceCleanedAt: sourceStopCause === "retired" ? new Date() : null,
        })
        .where(eq(agents.id, s.worker.id));
    return { ...s, worker: s.worker };
  }
  async function request(
    s: Awaited<ReturnType<typeof setup>>,
    sourceAssignment: string | null = "source work after capture",
    recover = true,
  ) {
    const result = await mcpForkAgent(
      db,
      buildMcpSession(s, "coordinator", { requirePlanApproval: false }),
      {
        source_agent_id: s.worker.wireName,
        n: 2,
        assignments: ["first target work", "second target work"],
        ...(sourceAssignment === null ? {} : { source_assignment: sourceAssignment }),
      },
    );
    await flushBackgroundWork();
    if (!recover) return result;
    await runEffectSweep(db, { kinds: ["db_repair"] });
    const children = (await db.select().from(taskEffects)).filter(
      (e) => e.effectKind === "runtime_wake",
    );
    expect(children).toHaveLength(1);
    expect(children[0]?.state).toBe("ambiguous");
    return result;
  }
  async function sourceTodos(id: number) {
    return db.select().from(todos).where(eq(todos.targetAgentId, id));
  }
  async function startCapture(id: number, live = true) {
    await reportDreamSpawned(db, id);
    if (live) supervisors.add(String(id));
    await reportDreamIdle(db, id);
    const source = await dreamAgent(db, id);
    if (!source.turnIncarnationId) throw new Error("missing source incarnation");
    return {
      continuation: continueDreamWakeAfterIdle(
        db,
        id,
        source.executionGeneration,
        source.turnIncarnationId,
      ),
    };
  }
  async function capture(command: Spawn) {
    if (!command.forkFrom) throw new Error("missing capture attempt");
    await completeForkContext(db, runtimeId, {
      attemptId: command.forkFrom.attemptId,
      agentId: Number(command.agentId),
    });
    resolveForkContext(command.forkFrom.attemptId, Number(command.agentId));
  }

  /** A completed continuation without the expected step is an immediate failure. */
  async function waitForContinuationStep(step: Promise<void>, continuation: Promise<boolean>) {
    await Promise.race([
      step,
      continuation.then(() => {
        throw new Error("fork continuation finished before the expected capture step");
      }),
    ]);
  }

  describe.each(["idle_ttl", "user_stop", "retired", "shutdown"])(
    "%s source fork continuation",
    (cause) => {
      beforeEach(() => {
        sourceStopCause = cause;
      });
      it("holds targets and source assignment until every live-source capture settles", async () => {
        const s = await setup();
        const result = await request(s);
        expect(result.forks.map((fork) => fork.agent_id)).toHaveLength(2);
        expect(captures).toHaveLength(0);
        expect(await sourceTodos(s.worker.id)).toHaveLength(0);
        const targets = (await db.select().from(agents)).filter((a) =>
          result.forks.map((fork) => fork.agent_id).includes(a.wireName),
        );
        expect(targets).toHaveLength(2);
        for (const target of targets) {
          expect(target).toMatchObject({ pid: null });
          expect(await hasPendingForkTarget(db, s.taskId, target.id)).toBe(true);
        }
        expect(
          (
            await sweepIdleAgentProcesses(new Date(), {
              db,
              isRuntimeConnected: () => true,
              dispatch: () => Promise.resolve(),
            })
          ).parkedAgentIds,
        ).not.toContain(s.worker.id);
        const firstCaptureSettled = Promise.withResolvers<undefined>();
        const settleForkAgentSpawn = lifecycle.settleForkAgentSpawn;
        const settlement = vi
          .spyOn(lifecycle, "settleForkAgentSpawn")
          .mockImplementation(async (...args) => {
            const result = await settleForkAgentSpawn(...args);
            firstCaptureSettled.resolve(undefined);
            return result;
          });
        const { continuation } = await startCapture(s.worker.id);
        try {
          await waitForContinuationStep(capturesDispatched.promise, continuation);
          expect(captures).toHaveLength(2);
          expect(await sourceTodos(s.worker.id)).toHaveLength(0);
          const [first, second] = captures;
          if (!first || !second) throw new Error("missing fork commands");
          await capture(first);
          await waitForContinuationStep(firstCaptureSettled.promise, continuation);
          expect((await dreamAgent(db, Number(first.agentId))).forkCleanupAttemptId).toBeNull();
          expect(await sourceTodos(s.worker.id)).toHaveLength(0);
          await capture(second);
          await continuation;
          const assignments = await sourceTodos(s.worker.id);
          expect(assignments).toHaveLength(1);
          expect(assignments[0]?.content).toBe("source work after capture");
          expect(
            vi
              .mocked(sendRuntimeCommand)
              .mock.calls.filter(
                ([, c]) => c.type === "SendInput" && c.agentId === String(s.worker.id),
              ),
          ).toHaveLength(1);
          await runEffectSweep(db, { kinds: ["db_repair"] });
          await continueDreamWakeAfterIdle(
            db,
            s.worker.id,
            0,
            (await dreamAgent(db, s.worker.id)).turnIncarnationId ?? "",
          );
          expect(await sourceTodos(s.worker.id)).toHaveLength(1);
          expect(captures).toHaveLength(2);
        } finally {
          await rejectForkContextsForRuntime(db, s.runtimeId);
          try {
            await continuation;
          } finally {
            settlement.mockRestore();
          }
        }
      });

      it("recovers durable demand after restart while waiting for source Idle", async () => {
        const s = await setup();
        await request(s);
        await reportDreamSpawned(db, s.worker.id);
        supervisors.add(String(s.worker.id));
        expect(
          await deliverOrQueueToAgent(db, {
            taskId: s.taskId,
            targetAgentId: s.worker.id,
            payload: "input before source Idle",
            kind: "review_notice",
            interruptAfterInput: false,
          }),
        ).toMatchObject({ outcome: "queued" });
        resetTaskStateStoreForTests();
        const [owner] = await readDreamWakeOwners(db, s.taskId);
        if (!owner) throw new Error("missing persisted fork demand");
        await db
          .update(taskEffects)
          .set({ availableAt: new Date() })
          .where(eq(taskEffects.id, owner.id));
        await runEffectSweep(db, { effectIds: [owner.id] });
        expect(captures).toHaveLength(0);
        expect(await sourceTodos(s.worker.id)).toHaveLength(0);
        await reportDreamIdle(db, s.worker.id);
        const source = await dreamAgent(db, s.worker.id);
        const continuing = continueDreamWakeAfterIdle(
          db,
          source.id,
          0,
          source.turnIncarnationId ?? "",
        );
        try {
          await waitForContinuationStep(capturesDispatched.promise, continuing);
          expect(captures).toHaveLength(2);
          for (const command of captures) await capture(command);
          await continuing;
          expect(await sourceTodos(s.worker.id)).toHaveLength(1);
          expect(
            vi
              .mocked(sendRuntimeCommand)
              .mock.calls.filter(([, c]) => c.type === "SpawnAgent" && !c.forkFrom),
          ).toHaveLength(1);
        } finally {
          await rejectForkContextsForRuntime(db, s.runtimeId);
          await continuing;
        }
      });

      it("reconnect cleans unsettled fork attempts and emits one failure without source_assignment", async () => {
        const s = await setup();
        await request(s);
        const { continuation } = await startCapture(s.worker.id);
        try {
          await waitForContinuationStep(capturesDispatched.promise, continuation);
          expect(captures).toHaveLength(2);
          const rows = await db.select().from(agents);
          const snapshot = activeAgentsSignal(
            rows
              .filter((a) => a.intentionalStopAt === null)
              .map((a) => ({
                agentId: String(a.id),
                state:
                  a.id === s.worker.id || a.id === s.coordinator.id
                    ? ("idle" as const)
                    : ("working" as const),
                pid: a.pid ?? 700 + a.id,
                executionGeneration: a.executionGeneration,
                spawnIncarnationId: a.turnIncarnationId ?? "",
                turnEpoch: a.turnEpoch,
              })),
            `test:${s.runtimeId}`,
          );
          await reconcileActiveAgents(db, {
            runtimeId: s.runtimeId,
            signal: snapshot,
            authority: sessionAuthority(s.runtimeId, `test:${s.runtimeId}`, 1),
            refireExecutionInvalidationFence: () => Promise.resolve(),
          });
          await rejectForkContextsForRuntime(db, s.runtimeId);
          await continuation;
          await runEffectSweep(db, { kinds: ["db_repair"] });
          // Repeated recovery of the persisted dispatched owner keeps the failure receipt unique.
          const [owner] = (await db.select().from(taskEffects)).filter(
            (e) =>
              e.effectKind === "db_repair" &&
              typeof e.payload === "object" &&
              e.payload !== null &&
              "dreamWake" in e.payload,
          );
          if (!owner) throw new Error("missing fork owner");
          await db
            .update(taskEffects)
            .set({
              state: "pending",
              availableAt: new Date(),
              leaseToken: null,
              leaseExpiresAt: null,
            })
            .where(eq(taskEffects.id, owner.id));
          resetTaskStateStoreForTests();
          await runEffectSweep(db, { effectIds: [owner.id] });
          expect(captures).toHaveLength(2);
          expect(await sourceTodos(s.worker.id)).toHaveLength(0);
          const failed = (await db.select().from(events)).filter(
            (e) =>
              e.eventType === "SystemInput" &&
              e.payload.type === "SystemInput" &&
              e.payload.text.startsWith("Fork request failed"),
          );
          expect(failed).toHaveLength(1);
          for (const command of captures)
            expect((await dreamAgent(db, Number(command.agentId))).stopReason).toBe(
              "fork_setup_failed",
            );
          expect(
            (await db.select().from(pendingAgentInputs)).filter(
              (p) => p.targetAgentId === s.worker.id,
            ),
          ).toHaveLength(0);
        } finally {
          await rejectForkContextsForRuntime(db, s.runtimeId);
          await continuation;
        }
      });

      it.each(["user_stop", "retired", "generation"])(
        "%s after admission prevents the source wake",
        async (change) => {
          const s = await setup();
          await request(s, "source work", false);
          await db
            .update(agents)
            .set(
              change === "generation"
                ? { executionGeneration: 1 }
                : { intentionalStopAt: new Date(), stopReason: change },
            )
            .where(eq(agents.id, s.worker.id));
          await runEffectSweep(db, { kinds: ["db_repair"] });
          expect(captures).toHaveLength(0);
          expect(
            (await db.select().from(taskEffects)).filter((e) => e.effectKind === "runtime_wake"),
          ).toHaveLength(0);
          expect(await sourceTodos(s.worker.id)).toHaveLength(0);
          expect(await readDreamWakeOwners(db, s.taskId)).toHaveLength(0);
        },
      );

      it.each(["user_stop", "retired"])("%s after Idle prevents capture", async (reason) => {
        const s = await setup();
        await request(s);
        await reportDreamSpawned(db, s.worker.id);
        await reportDreamIdle(db, s.worker.id);
        const source = await dreamAgent(db, s.worker.id);
        await db
          .update(agents)
          .set({ intentionalStopAt: new Date(), stopReason: reason })
          .where(eq(agents.id, source.id));
        await continueDreamWakeAfterIdle(
          db,
          source.id,
          source.executionGeneration,
          source.turnIncarnationId ?? "",
        );
        expect(captures).toHaveLength(0);
        expect(await sourceTodos(source.id)).toHaveLength(0);
        expect((await dreamAgent(db, source.id)).stopReason).toBe(reason);
        expect(await readDreamWakeOwners(db, s.taskId)).toHaveLength(0);
      });

      it.each([
        "session",
        "provisional",
        "cap",
        "nudge_loop",
        "spawn_failed",
        "execution_repo_invalidated",
        "validator",
      ])("%s refusal rolls back admission", async (failure) => {
        const s = await setup();
        // Rest is already admitted by its own owner; these checks exercise stopped activation.
        await db
          .update(agents)
          .set({
            stopReason: "retired",
            workspaceCleanedAt: new Date(),
            ...(failure === "session" ? { sessionId: null } : {}),
            ...(failure === "provisional" ? { sessionProvisional: true } : {}),
            ...(["nudge_loop", "spawn_failed", "execution_repo_invalidated"].includes(failure)
              ? { errorType: failure }
              : {}),
          })
          .where(eq(agents.id, s.worker.id));
        if (failure === "cap")
          await db.insert(projectModels).values({
            id: ulid(),
            projectId: s.projectId,
            modelMatch: "",
            autoCompactTokens: 200000,
            maxCompactions: 1,
          });
        if (failure === "validator")
          await db
            .update(roles)
            .set({ isValidator: true })
            .where(eq(roles.id, (await dreamAgent(db, s.worker.id)).roleId));
        if (failure === "cap")
          await db.insert(events).values({
            id: ulid(),
            taskId: s.taskId,
            agentId: s.worker.id,
            eventType: "ContextLength",
            source: "runtime",
            payload: {
              type: "ContextLength",
              agentId: String(s.worker.id),
              tokensUsed: 0,
              tokensMax: 200000,
              compactions: 1,
            },
          });
        const before = await dreamAgent(db, s.worker.id);
        const rows = await db.select().from(agents);
        await expect(request(s, "source work", false)).rejects.toThrow();
        expect(await dreamAgent(db, s.worker.id)).toEqual(before);
        expect(await db.select().from(agents)).toHaveLength(rows.length);
        expect(await readDreamWakeOwners(db, s.taskId)).toHaveLength(0);
      });

      it("retries a proven rejected wake with a fresh incarnation before capturing", async () => {
        const s = await setup();
        const { CommandAckRejectedError } = await import("@/server/runtime/commands");
        const send = vi.mocked(sendRuntimeCommand).getMockImplementation();
        let reject = true;
        vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
          if (args[1].type === "SpawnAgent" && !args[1].forkFrom && reject) {
            reject = false;
            await runSendBoundary(args);
            throw new CommandAckRejectedError("wake-rejected", "spawn reservation refused");
          }
          if (!send) throw new Error("missing runtime send fixture");
          return send(...args);
        });
        await request(s, "source work", false);
        await runEffectSweep(db, { kinds: ["db_repair"] });
        const children = (await db.select().from(taskEffects)).filter(
          (e) => e.effectKind === "runtime_wake",
        );
        expect(children).toHaveLength(1);
        expect(children[0]?.state).toBe("dead");
        for (const owner of await readDreamWakeOwners(db, s.taskId))
          await db
            .update(taskEffects)
            .set({ availableAt: new Date() })
            .where(eq(taskEffects.id, owner.id));
        await runEffectSweep(db, { kinds: ["db_repair"] });
        const retried = (await db.select().from(taskEffects)).filter(
          (e) => e.effectKind === "runtime_wake",
        );
        expect(retried).toHaveLength(2);
        expect(retried.find((e) => e.id !== children[0]?.id)?.spawnIncarnationId).not.toBe(
          children[0]?.spawnIncarnationId,
        );
        const { continuation } = await startCapture(s.worker.id);
        try {
          await waitForContinuationStep(capturesDispatched.promise, continuation);
          for (const command of captures) await capture(command);
          await continuation;
          expect(await sourceTodos(s.worker.id)).toHaveLength(1);
        } finally {
          await rejectForkContextsForRuntime(db, s.runtimeId);
          await continuation;
        }
      });

      it("a queued shutdown during capture is not cancelled by the source assignment", async () => {
        const s = await setup();
        await request(s);
        const { continuation } = await startCapture(s.worker.id);
        try {
          await waitForContinuationStep(capturesDispatched.promise, continuation);
          const queuedAt = new Date();
          await db
            .update(agents)
            .set({ dreamingQueuedAt: queuedAt })
            .where(eq(agents.id, s.worker.id));
          for (const command of captures) await capture(command);
          await continuation;
          expect(await sourceTodos(s.worker.id)).toHaveLength(0);
          expect((await dreamAgent(db, s.worker.id)).dreamingQueuedAt).toEqual(queuedAt);
        } finally {
          await rejectForkContextsForRuntime(db, s.runtimeId);
          await continuation;
        }
      });

      it("rolls back marker clears and fork inserts if the durable continuation cannot arm", async () => {
        const s = await setup();
        const before = await dreamAgent(db, s.worker.id);
        const rows = await db.select().from(agents);
        const arm = vi
          .spyOn(forkBatch, "armForkBatch")
          .mockRejectedValueOnce(new Error("cannot persist continuation"));
        try {
          await expect(request(s, "source work", false)).rejects.toThrow(
            "cannot persist continuation",
          );
          expect(await dreamAgent(db, s.worker.id)).toEqual(before);
          expect(await db.select().from(agents)).toHaveLength(rows.length);
          expect(await readDreamWakeOwners(db, s.taskId)).toHaveLength(0);
        } finally {
          arm.mockRestore();
        }
      });

      it("a stop then marker clear cannot authorize the old source assignment", async () => {
        const s = await setup();
        await request(s);
        const { continuation } = await startCapture(s.worker.id);
        try {
          await waitForContinuationStep(capturesDispatched.promise, continuation);
          const source = await dreamAgent(db, s.worker.id);
          await appendDreamLifecycle(db, source.id, {
            type: "AgentLifecycleStopRequested",
            agentId: source.id,
            runtimeId: s.runtimeId,
            executionGeneration: source.executionGeneration,
            spawnIncarnationId: source.turnIncarnationId ?? "",
            reason: "user_stop",
          });
          await db
            .update(agents)
            .set({ intentionalStopAt: null, stopReason: null, shutdownRequestedAt: null })
            .where(eq(agents.id, source.id));
          for (const command of captures) await capture(command);
          await continuation;
          expect(await sourceTodos(source.id)).toHaveLength(0);
          expect(
            (await db.select().from(events)).some(
              (e) =>
                e.payload.type === "SystemInput" &&
                e.payload.text.includes("was stopped during the fork"),
            ),
          ).toBe(true);
        } finally {
          await rejectForkContextsForRuntime(db, s.runtimeId);
          await continuation;
        }
      });

      it("captures without source_assignment and leaves the source idle", async () => {
        const s = await setup();
        await request(s, null);
        const { continuation } = await startCapture(s.worker.id);
        try {
          await waitForContinuationStep(capturesDispatched.promise, continuation);
          for (const command of captures) await capture(command);
          await continuation;
          expect(await sourceTodos(s.worker.id)).toHaveLength(0);
          expect(await dreamAgent(db, s.worker.id)).toMatchObject({
            state: "idle",
            stopReason: null,
            intentionalStopAt: null,
            workspaceCleanedAt: null,
          });
        } finally {
          await rejectForkContextsForRuntime(db, s.runtimeId);
          await continuation;
        }
      });

      it.each(["user_stop", "retired"])(
        "a new %s during capture wins over source_assignment",
        async (reason) => {
          const s = await setup();
          await request(s);
          const { continuation } = await startCapture(s.worker.id);
          try {
            await waitForContinuationStep(capturesDispatched.promise, continuation);
            const stoppedAt = new Date();
            await db
              .update(agents)
              .set({
                intentionalStopAt: stoppedAt,
                stopReason: reason,
                state: "unknown",
                pid: null,
              })
              .where(eq(agents.id, s.worker.id));
            for (const command of captures) await capture(command);
            await continuation;
            expect(await sourceTodos(s.worker.id)).toHaveLength(0);
            expect(await dreamAgent(db, s.worker.id)).toMatchObject({
              intentionalStopAt: stoppedAt,
              stopReason: reason,
              pid: null,
            });
            const notices = (await db.select().from(events)).filter(
              (e) =>
                e.payload.type === "SystemInput" &&
                e.payload.text.includes("was stopped during the fork"),
            );
            expect(notices).toHaveLength(1);
          } finally {
            await rejectForkContextsForRuntime(db, s.runtimeId);
            await continuation;
          }
        },
      );

      it("runtime refusal of a missing live supervisor ends the batch without source_assignment", async () => {
        const s = await setup();
        await request(s);
        const { continuation } = await startCapture(s.worker.id, false);
        await continuation;
        expect(captures).toHaveLength(0);
        expect(await sourceTodos(s.worker.id)).toHaveLength(0);
        const notices = (await db.select().from(events)).filter(
          (e) =>
            e.eventType === "SystemInput" &&
            e.payload.type === "SystemInput" &&
            e.payload.text.startsWith("Fork request failed") &&
            e.payload.text.includes("Internal server error"),
        );
        expect(notices).toHaveLength(1);
      });
    },
  );
});
