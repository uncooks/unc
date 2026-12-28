import { defaultDormancyDeps } from "@/server/engine/dormancy";
import { IDLE_AGENT_PROCESS_TTL_MS } from "@/server/engine/idle-agent-rest";
import { updateTaskPolicy } from "../helpers/fixtures";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import {
  agentLifecycleEventPayloadSchema,
  type AgentLifecycleEventPayload,
} from "@/lib/lifecycle-events";
import {
  agents,
  artifacts,
  events,
  pendingAgentInputs,
  resultAttempts,
  resultValidationLinks,
  taskEffects,
  tasks,
  taskStates,
  validations,
} from "@/server/db/schema";
import {
  authorityForRuntime,
  isRuntimeConnected,
  runtimeHasCapability,
} from "@/server/runtime/connection";
import { CommandAckLostError } from "@/server/runtime/command-errors";
import * as runtimeCommands from "@/server/runtime/commands";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { publishUiTaskEvent } from "@/server/ui/hub";
import {
  isReviewedRestedWorker,
  settleIdleRestStopFromExit,
  sweepIdleAgentProcesses,
} from "@/server/engine/idle-agent-park";
import {
  loadResultAssessmentSafetyFacts,
  resultAssessmentSafetyBlocker,
} from "@/server/engine/results/assessment-safety";
import * as resultReview from "@/server/engine/results/review";
import { maybeNotifyGoalieOfResultAttempt } from "@/server/engine/results/review";
import { listIdleTaskWorkers } from "@/server/engine/delegated-work";
import * as review from "@/server/engine/review";
import { drainTaskQuiescenceJobs } from "@/server/engine/task-quiescence-job";
import { handleTaskQuiescence } from "@/server/engine/review";
import { armDreamWakeInTransaction, readDreamWakeOwners } from "@/server/engine/dream-wake";
import * as delivery from "@/server/engine/delivery";
import { deliverOrQueueToAgent, dispatchPendingInputsForAgent } from "@/server/engine/delivery";
import { maybeFireLongIdleWorkersNudge } from "@/server/engine/long-idle-workers";
import { maybeFireWorkersIdleUnstoppedNudge } from "@/server/engine/quiescence-nudges";
import { flushBackgroundWork } from "@/server/engine/background";
import { handleRuntimeSignal } from "@/server/runtime/signals";
import { runRuntimePass } from "@/server/scheduler/runtime-pass";
import { claimDueWakeups, completeWakeup } from "@/server/scheduler/wakeups";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import {
  seedIdleDreamTask,
  dreamAgent,
  appendDreamLifecycle,
  restDreamAgents,
  reportDreamSpawned,
  reportDreamIdle,
} from "../helpers/idle-dream-wake";
import {
  acceptRuntimeCommand,
  checkedSpyOn,
  runSendBoundary,
} from "../helpers/runtime-command-mocks";
import {
  activeAgentsSignal,
  identifiedRuntimeSignal,
  testSignalContext,
  TEST_STREAM_EPOCH,
} from "../helpers/runtime-signal";
import { seedSubmittedGoalChildResult, seedSubmittedResultV2 } from "../helpers/result-fixtures";
import { scaffoldTask } from "../helpers/fixtures";

vi.mock("@/server/runtime/connection", { spy: true });
vi.mock("@/server/runtime/commands", { spy: true });
vi.mock("@/server/ui/hub", async (original) => {
  const actual = await original<typeof import("@/server/ui/hub")>();
  return { ...actual, publishUiTaskEvent: vi.fn(actual.publishUiTaskEvent) };
});
/** Commands whose send boundary passed; a refused attempt still records a mock call. */
let accepted: Parameters<typeof acceptRuntimeCommand>[1][] = [];
const acceptAndRecord: typeof acceptRuntimeCommand = async (...args) => {
  const ack = await acceptRuntimeCommand(...args);
  accepted.push(args[1]);
  return ack;
};
let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
const runtimeCommand = checkedSpyOn(runtimeCommands, "sendRuntimeCommand");
beforeEach(async () => {
  ({ db, pglite } = await createTestDatabase());
  accepted = [];
  runtimeCommand.mockReset().mockImplementation(acceptAndRecord);
  vi.mocked(isRuntimeConnected).mockReturnValue(true);
  vi.mocked(runtimeHasCapability).mockReturnValue(true);
  // Route the default dependency through the runtime spy that this test configures.
  const realLiveness = defaultDormancyDeps.isRuntimeConnected;
  defaultDormancyDeps.isRuntimeConnected = isRuntimeConnected;
  onTestFinished(() => {
    defaultDormancyDeps.isRuntimeConnected = realLiveness;
  });
  vi.mocked(authorityForRuntime).mockImplementation((id) => sessionAuthority(id, `test:${id}`, 1));
  vi.mocked(publishUiTaskEvent).mockImplementation(() => Promise.resolve());
});
afterEach(async () => {
  await flushBackgroundWork();
  await destroyTestDatabase(pglite);
});
const commands = (type: string) =>
  vi
    .mocked(sendRuntimeCommand)
    .mock.calls.filter(([, c]) => c.type === type)
    .map(([, c]) => c);
const sentInputs = () => accepted.filter((c) => c.type === "SendInput");
async function stopFixture() {
  const s = await seedIdleDreamTask(db, { withWorker: false });
  const original = await dreamAgent(db, s.coordinator.id);
  const parked = await sweepIdleAgentProcesses(new Date(), {
    db,
    isRuntimeConnected: () => true,
    dispatch: () => Promise.resolve(),
  });
  const stopId = parked.effectIds[0];
  if (!stopId) throw new Error("missing TTL stop");
  vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
    if (args[1].type !== "StopAgent") return acceptAndRecord(...args);
    await runSendBoundary(args);
    throw new CommandAckLostError({
      runtimeId: s.runtimeId,
      commandId: args[4] ?? "lost-ttl-stop",
      commandType: "StopAgent",
      dispatchedAt: new Date(),
      message: "TTL stop ACK lost",
    });
  });
  await runEffectSweep(db, { effectIds: [stopId] });
  expect(await state(stopId)).toBe("ambiguous");
  vi.mocked(sendRuntimeCommand).mockImplementation(acceptAndRecord);
  const identity = {
    agentId: original.id,
    runtimeId: s.runtimeId,
    executionGeneration: original.executionGeneration,
    spawnIncarnationId: original.turnIncarnationId,
  };
  return { ...s, original, stopId, identity };
}
async function state(id: string) {
  return (await db.select().from(taskEffects).where(eq(taskEffects.id, id)))[0]?.state;
}
async function signal(
  s: { runtimeId: string },
  value: Parameters<typeof identifiedRuntimeSignal>[0],
  signalId = crypto.randomUUID(),
) {
  await handleRuntimeSignal(
    identifiedRuntimeSignal(value),
    testSignalContext({
      runtimeId: s.runtimeId,
      connectionId: `test:${s.runtimeId}`,
      signalId,
      sessionAuthority: sessionAuthority(s.runtimeId, `test:${s.runtimeId}`, 1),
    }),
  );
}
async function inputRows(id: number) {
  return db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.targetAgentId, id));
}

describe("snapshot-covered TTL stop evidence", () => {
  it.each(["snapshot", "covered_exit"] as const)(
    "settles exact %s absence and clears only its unconsumed claims",
    async (proof) => {
      const s = await stopFixture();
      const prior = await dreamAgent(db, s.coordinator.id);
      await appendDreamLifecycle(db, prior.id, {
        type: "AgentLifecycleDisconnected",
        ...s.identity,
        state: "unknown",
      });
      const claims = [s.original.turnIncarnationId, crypto.randomUUID()];
      for (const incarnation of claims)
        await db.insert(pendingAgentInputs).values({
          id: ulid(),
          taskId: s.taskId,
          targetAgentId: prior.id,
          payload: "unconsumed claim",
          kind: "review_notice",
          dispatchClaimedAt: new Date(),
          deliveryAttemptId: crypto.randomUUID(),
          sentSpawnIncarnationId: incarnation,
        });
      const payload: AgentLifecycleEventPayload =
        proof === "snapshot"
          ? {
              type: "AgentLifecycleReconciled",
              ...s.identity,
              state: "unknown",
              pid: null,
              turnEpoch: null,
              runtimeObservedState: "unknown",
              runtimeObservedTurnEpoch: null,
              runtimeObservedAt: new Date().toISOString(),
            }
          : {
              type: "AgentLifecycleExited",
              ...s.identity,
              exitCode: 0,
              signal: null,
              reason: "stopped",
              streamObsoleteReason: "sequence_superseded",
            };
      const appended = await appendDreamLifecycle(db, prior.id, payload);
      await db.update(events).set({ source: "runtime" }).where(eq(events.id, appended.event.id));
      expect(await settleIdleRestStopFromExit(db, await dreamAgent(db, prior.id))).toBe(true);
      expect(await state(s.stopId)).toBe("succeeded");
      const rows = await inputRows(prior.id);
      expect(
        rows.find((p) => p.sentSpawnIncarnationId === claims[1])?.dispatchClaimedAt,
      ).not.toBeNull();
      expect(rows.filter((p) => p.sentSpawnIncarnationId === null)).toMatchObject([
        { dispatchClaimedAt: null, deliveryAttemptId: null },
      ]);
    },
  );

  it.each([
    "before_stop",
    "wrong_runtime",
    "wrong_generation",
    "wrong_incarnation",
    "live_state",
    "live_pid",
    "live_turn",
    "obsolete_snapshot",
    "system_snapshot",
    "obsolete_exit",
  ] as const)(
    "rejects %s evidence without settling the stop or clearing claims",
    async (invalid) => {
      const s = await stopFixture();
      await appendDreamLifecycle(db, s.coordinator.id, {
        type: "AgentLifecycleDisconnected",
        ...s.identity,
        state: "unknown",
      });
      await db.insert(pendingAgentInputs).values({
        id: ulid(),
        taskId: s.taskId,
        targetAgentId: s.coordinator.id,
        payload: "retain claim",
        kind: "review_notice",
        dispatchClaimedAt: new Date(),
        deliveryAttemptId: crypto.randomUUID(),
        sentSpawnIncarnationId: s.identity.spawnIncarnationId,
      });
      const payload: AgentLifecycleEventPayload =
        invalid === "obsolete_exit"
          ? {
              type: "AgentLifecycleExited",
              ...s.identity,
              exitCode: 0,
              signal: null,
              reason: "stopped",
              streamObsoleteReason: "spawn_incarnation_mismatch",
            }
          : {
              type: "AgentLifecycleReconciled",
              ...s.identity,
              state: "unknown",
              pid: null,
              turnEpoch: null,
              runtimeObservedState: "unknown",
              runtimeObservedTurnEpoch: null,
              runtimeObservedAt: new Date().toISOString(),
            };
      const appended = await appendDreamLifecycle(db, s.coordinator.id, payload);
      const corrupt = {
        ...payload,
        ...(invalid === "wrong_runtime" ? { runtimeId: crypto.randomUUID() } : {}),
        ...(invalid === "wrong_generation" ? { executionGeneration: 1 } : {}),
        ...(invalid === "wrong_incarnation" ? { spawnIncarnationId: crypto.randomUUID() } : {}),
        ...(invalid === "live_state" ? { state: "idle", runtimeObservedState: "idle" } : {}),
        ...(invalid === "live_pid" ? { pid: 77 } : {}),
        ...(invalid === "live_turn" ? { turnEpoch: 1 } : {}),
        ...(invalid === "obsolete_snapshot" ? { streamObsoleteReason: "sequence_superseded" } : {}),
      };
      const stop = (await db.select().from(taskEffects).where(eq(taskEffects.id, s.stopId)))[0];
      if (!stop) throw new Error("missing stop");
      await db
        .update(events)
        .set({
          source: invalid === "system_snapshot" ? "system" : "runtime",
          payload: agentLifecycleEventPayloadSchema.parse(corrupt),
          ...(invalid === "before_stop"
            ? { createdAt: new Date(stop.createdAt.getTime() - 1) }
            : {}),
        })
        .where(eq(events.id, appended.event.id));
      expect(await settleIdleRestStopFromExit(db, await dreamAgent(db, s.coordinator.id))).toBe(
        false,
      );
      expect(await state(s.stopId)).toBe("ambiguous");
      expect((await inputRows(s.coordinator.id))[0]?.dispatchClaimedAt).not.toBeNull();
    },
  );

  it.each([
    { demand: "input", disconnected: false },
    { demand: "input", disconnected: true },
    { demand: "dream", disconnected: false },
    { demand: "dream", disconnected: true },
    { demand: "none", disconnected: false },
    { demand: "none", disconnected: true },
  ] as const)(
    "empty snapshot then covered exit recovers $demand, disconnected=$disconnected",
    async ({ demand, disconnected }) => {
      const s = await stopFixture();
      if (demand === "input")
        await db.insert(pendingAgentInputs).values({
          id: ulid(),
          taskId: s.taskId,
          targetAgentId: s.coordinator.id,
          payload: "recover snapshot-covered input",
          kind: "review_notice",
          dispatchClaimedAt: new Date(),
          deliveryAttemptId: crypto.randomUUID(),
          sentSpawnIncarnationId: s.identity.spawnIncarnationId,
        });
      if (demand === "dream") {
        const anchor = new Date();
        await db.update(tasks).set({ dormancyStartedAt: anchor }).where(eq(tasks.id, s.taskId));
        await armDreamWakeInTransaction(db, s.taskId, {
          mode: "dormancy",
          agentId: s.coordinator.id,
          executionGeneration: 0,
          witness: anchor.toISOString(),
        });
      }
      if (disconnected)
        await appendDreamLifecycle(db, s.coordinator.id, {
          type: "AgentLifecycleDisconnected",
          ...s.identity,
          state: "unknown",
        });
      await signal(
        s,
        activeAgentsSignal([], `test:${s.runtimeId}`, {
          streamEpoch: TEST_STREAM_EPOCH,
          stateSequenceHighWater: 100,
        }),
      );
      const afterSnapshot = await dreamAgent(db, s.coordinator.id);
      const replay = {
        type: "AgentExited",
        agentId: String(s.coordinator.id),
        executionGeneration: 0,
        spawnIncarnationId: s.identity.spawnIncarnationId,
        exitCode: 0,
        signal: null,
        exitReason: "stopped",
        streamEpoch: TEST_STREAM_EPOCH,
        stateSequence: 99,
      };
      const replayId = crypto.randomUUID();
      await signal(s, replay, replayId);
      await signal(s, replay, replayId);
      for (const owner of await readDreamWakeOwners(db, s.taskId))
        await db
          .update(taskEffects)
          .set({ availableAt: new Date() })
          .where(eq(taskEffects.id, owner.id));
      await runEffectSweep(db, { kinds: ["db_repair", "agent_spawn_request"] });
      await runEffectSweep(db, { lane: "runtime", kinds: ["runtime_spawn", "runtime_wake"] });
      await flushBackgroundWork();
      expect(await state(s.stopId)).toBe("succeeded");
      if (demand === "none") {
        expect(commands("SpawnAgent")).toHaveLength(0);
        expect(await dreamAgent(db, s.coordinator.id)).toMatchObject({
          state: afterSnapshot.state,
          pid: afterSnapshot.pid,
          stopReason: afterSnapshot.stopReason,
          turnIncarnationId: afterSnapshot.turnIncarnationId,
        });
        return;
      }
      expect(commands("SpawnAgent")).toHaveLength(1);
      const children = (await db.select().from(taskEffects)).filter(
        (e) => e.effectKind === "runtime_wake" || e.effectKind === "runtime_spawn",
      );
      expect(children).toHaveLength(1);
      expect(children[0]).toMatchObject({
        effectKind: demand === "dream" ? "runtime_wake" : "runtime_spawn",
        state: "ambiguous",
        payload: { restartBudget: "none" },
      });
      const pending = await inputRows(s.coordinator.id);
      if (demand === "input") {
        // The accepted spawn's drain is a background pass behind the snapshot's
        // own reconciliation, which can end that reservation first. The row is
        // then delivered on the first Idle instead.
        expect(pending).toHaveLength(1);
        const claimed = pending[0]?.dispatchClaimedAt != null;
        expect(sentInputs()).toHaveLength(claimed ? 1 : 0);
        if (claimed)
          expect(pending[0]?.sentSpawnIncarnationId).toBe(
            (await dreamAgent(db, s.coordinator.id)).turnIncarnationId,
          );
      } else {
        // The dream-wake continuation holds input until the resumed first Idle.
        expect(pending.every((p) => p.dispatchClaimedAt === null)).toBe(true);
        expect(commands("SendInput")).toHaveLength(0);
      }
      await reportDreamSpawned(db, s.coordinator.id);
      const agent = await dreamAgent(db, s.coordinator.id);
      await signal(s, {
        type: "AgentStateChanged",
        agentId: String(agent.id),
        executionGeneration: 0,
        spawnIncarnationId: agent.turnIncarnationId,
        turnEpoch: 0,
        state: { newState: "idle" },
        streamEpoch: TEST_STREAM_EPOCH,
        stateSequence: 101,
      });
      await runEffectSweep(db, { kinds: ["db_repair"] });
      await dispatchPendingInputsForAgent(db, agent.id);
      const sends = sentInputs();
      expect(sends).toHaveLength(1);
      if (demand === "input")
        expect(sends[0]).toMatchObject({ text: "recover snapshot-covered input" });
      else {
        expect((await dreamAgent(db, agent.id)).dreamingRequestedAt).not.toBeNull();
        expect((await dreamAgent(db, agent.id)).lastDreamCompletedAt).toBeNull();
      }
      await signal(s, replay);
      expect(commands("SpawnAgent")).toHaveLength(1);
      expect(sentInputs()).toHaveLength(1);
    },
  );
});

describe("input held by a succeeded wake", () => {
  /**
   * The wake's start was accepted but its process never reported, so the agent
   * is unknown without a pid and the reconnect snapshot journals no absence.
   * Without a session, reconnect recovery starts nothing on its own.
   */
  async function heldWakeFixture() {
    const s = await seedIdleDreamTask(db, { withWorker: false });
    const original = await dreamAgent(db, s.coordinator.id);
    const identity = {
      agentId: original.id,
      runtimeId: s.runtimeId,
      executionGeneration: original.executionGeneration,
    };
    await appendDreamLifecycle(db, original.id, {
      type: "AgentLifecycleExited",
      ...identity,
      spawnIncarnationId: original.turnIncarnationId,
      exitCode: 0,
      signal: null,
      reason: "stopped",
    });
    const spawnIncarnationId = crypto.randomUUID();
    await appendDreamLifecycle(db, original.id, {
      type: "AgentLifecycleSpawnRequested",
      ...identity,
      spawnIncarnationId,
    });
    await db.update(agents).set({ sessionId: null }).where(eq(agents.id, original.id));
    await db.insert(taskEffects).values({
      id: ulid(),
      taskId: s.taskId,
      effectKind: "runtime_wake",
      target: String(original.id),
      state: "succeeded",
      attemptState: "acked",
      originCycle: 1,
      originKey: ulid(),
      runtimeId: s.runtimeId,
      agentId: String(original.id),
      executionGeneration: original.executionGeneration,
      spawnIncarnationId,
      createdAt: new Date(Date.now() - 60_000),
      payload: {},
    });
    const queueInput = async () => {
      await deliverOrQueueToAgent(db, {
        taskId: s.taskId,
        targetAgentId: original.id,
        payload: "waiting for the process",
        interruptAfterInput: false,
        kind: "review_notice",
        notificationId: ulid(),
      });
      await startOwedProcess();
    };
    const startOwedProcess = async () => {
      await flushBackgroundWork();
      await runEffectSweep(db, { kinds: ["db_repair", "agent_spawn_request"] });
      await runEffectSweep(db, { lane: "runtime", kinds: ["runtime_spawn", "runtime_wake"] });
      await flushBackgroundWork();
    };
    const runRequestedPass = async () => {
      const [wakeup] = await claimDueWakeups(db, {
        limit: 1,
        localSessions: [
          { runtimeId: s.runtimeId, connectionId: `test:${s.runtimeId}`, activeConnectionSeq: 1 },
        ],
      });
      if (!wakeup) return false;
      const outcome = await runRuntimePass(wakeup, {
        db,
        isRuntimeConnected: () => Promise.resolve(true),
      });
      await completeWakeup(db, s.runtimeId, wakeup.leaseToken, { ...outcome, failed: false });
      await startOwedProcess();
      return true;
    };
    let stateSequence = 90;
    const exit = (incarnation = spawnIncarnationId) =>
      signal(s, {
        type: "AgentExited",
        agentId: String(original.id),
        executionGeneration: original.executionGeneration,
        spawnIncarnationId: incarnation,
        exitCode: 0,
        signal: null,
        exitReason: "stopped",
        streamEpoch: TEST_STREAM_EPOCH,
        stateSequence: ++stateSequence,
      });
    await signal(
      s,
      activeAgentsSignal([], `test:${s.runtimeId}`, {
        streamEpoch: TEST_STREAM_EPOCH,
        stateSequenceHighWater: 100,
      }),
    );
    await startOwedProcess();
    while (await runRequestedPass());
    expect(await dreamAgent(db, original.id)).toMatchObject({
      state: "unknown",
      pid: null,
      processUnconfirmedAt: null,
      turnIncarnationId: spawnIncarnationId,
    });
    expect(commands("SpawnAgent")).toHaveLength(0);
    return {
      ...s,
      identity: { ...identity, spawnIncarnationId },
      queueInput,
      runRequestedPass,
      exit,
    };
  }

  it("starts one process for input already waiting when the exit arrives after the snapshot", async () => {
    const s = await heldWakeFixture();
    await s.queueInput();
    while (await s.runRequestedPass());
    expect(commands("SpawnAgent")).toHaveLength(0);
    await s.exit();
    expect(await s.runRequestedPass()).toBe(true);
    expect(commands("SpawnAgent")).toHaveLength(1);
    await s.exit();
    while (await s.runRequestedPass());
    expect(commands("SpawnAgent")).toHaveLength(1);
  });

  it("starts one process for input that arrives after the exit", async () => {
    const s = await heldWakeFixture();
    await s.exit();
    expect(commands("SpawnAgent")).toHaveLength(0);
    await s.queueInput();
    expect(commands("SpawnAgent")).toHaveLength(1);
  });

  it.each(["other incarnation", "other obsolete reason", "covered spawn failure"] as const)(
    "keeps holding input after %s",
    async (fact) => {
      const s = await heldWakeFixture();
      await s.queueInput();
      if (fact === "other incarnation") await s.exit(crypto.randomUUID());
      else
        await appendDreamLifecycle(
          db,
          s.identity.agentId,
          fact === "other obsolete reason"
            ? {
                type: "AgentLifecycleExited",
                ...s.identity,
                exitCode: 0,
                signal: null,
                reason: "stopped",
                streamObsoleteReason: "stale_incarnation",
              }
            : {
                type: "AgentLifecycleSpawnFailed",
                ...s.identity,
                error: "never started",
                streamObsoleteReason: "sequence_superseded",
              },
        );
      while (await s.runRequestedPass());
      expect(commands("SpawnAgent")).toHaveLength(0);
    },
  );
});

describe("idle worker notices survive coordinator rest", () => {
  it.each([
    { kind: "long_idle", boundary: "publication" },
    { kind: "long_idle", boundary: "send_fence" },
    { kind: "review", boundary: "publication" },
    { kind: "review", boundary: "send_fence" },
  ] as const)("$kind notice survives park at $boundary", async ({ kind, boundary }) => {
    const s = await seedIdleDreamTask(db);
    if (!s.worker) throw new Error("missing worker");
    await restDreamAgents(db, [s.worker.id]);
    if (kind === "review") await seedSubmittedResultV2(db, s.taskId);
    const noticeKind =
      kind === "review" ? "workers_idle_unstopped_nudge" : "long_idle_workers_nudge";
    let parked = false;
    const park = async () => {
      if (parked) return;
      parked = true;
      expect(await inputRows(s.coordinator.id)).toHaveLength(1);
      const coordinator = await dreamAgent(db, s.coordinator.id);
      await sweepIdleAgentProcesses(new Date(), {
        db,
        isRuntimeConnected: () => true,
        dispatch: () => Promise.resolve(),
      });
      await signal(s, {
        type: "AgentExited",
        agentId: String(coordinator.id),
        executionGeneration: coordinator.executionGeneration,
        spawnIncarnationId: coordinator.turnIncarnationId,
        exitCode: 0,
        signal: null,
        exitReason: "stopped",
      });
    };
    if (boundary === "publication")
      vi.mocked(publishUiTaskEvent).mockImplementation(async (_writer, event) => {
        if (event.payload.type === "SystemInput" && event.payload.kind === noticeKind) await park();
      });
    const wireInputs: string[] = [];
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      if (boundary === "send_fence" && args[1].type === "SendInput" && !parked) {
        await args[5]?.();
        args[5] = undefined;
        await park();
      }
      const ack = await acceptRuntimeCommand(...args);
      if (args[1].type === "SendInput") wireInputs.push(args[1].text);
      return ack;
    });
    const fired =
      kind === "long_idle"
        ? await maybeFireLongIdleWorkersNudge(db, s.taskId, new Date())
        : await maybeFireWorkersIdleUnstoppedNudge(
            db,
            s.taskId,
            await dreamAgent(db, s.coordinator.id),
            1,
          );
    // A send parked at its fence goes stale; the review notice then waits for
    // the replacement's committed AgentSpawned rather than its accepted ACK.
    expect(fired).toBe(kind === "long_idle");
    expect(parked).toBe(true);
    await runEffectSweep(db, { kinds: ["db_repair", "agent_spawn_request"] });
    await runEffectSweep(db, { lane: "runtime", kinds: ["runtime_spawn", "runtime_wake"] });
    await flushBackgroundWork();
    expect(commands("SpawnAgent")).toHaveLength(1);
    // The accepted reservation alone receives nothing.
    expect(wireInputs).toEqual([]);
    expect((await inputRows(s.coordinator.id))[0]?.dispatchClaimedAt).toBeNull();
    const reserved = await dreamAgent(db, s.coordinator.id);
    await reportDreamSpawned(db, s.coordinator.id);
    await reportDreamIdle(db, s.coordinator.id);
    await dispatchPendingInputsForAgent(db, s.coordinator.id);
    await dispatchPendingInputsForAgent(db, s.coordinator.id);
    // Only the started replacement receives the notice, once; the retiring
    // process is fenced out by the publication/send-boundary park above.
    expect(wireInputs).toHaveLength(1);
    const claimedInputs = await inputRows(s.coordinator.id);
    expect(claimedInputs).toHaveLength(1);
    expect(claimedInputs[0]?.dispatchClaimedAt).toBeInstanceOf(Date);
    expect(claimedInputs[0]?.sentSpawnIncarnationId).toBe(reserved.turnIncarnationId);
    expect(wireInputs[0]).toBe(claimedInputs[0]?.payload);
    const noticeEvents = (await db.select().from(events).where(eq(events.taskId, s.taskId))).filter(
      (e) => e.payload.type === "SystemInput" && e.payload.kind === noticeKind,
    );
    expect(noticeEvents).toHaveLength(1);
    const [pending] = await inputRows(s.coordinator.id);
    expect(pending?.triggeringEventId).toBe(noticeEvents[0]?.id);
  });

  it("execute-phase notice is refused after planning admission even when initially admitted live", async () => {
    const s = await seedIdleDreamTask(db);
    if (!s.worker) throw new Error("missing worker");
    await restDreamAgents(db, [s.worker.id]);
    let changed = false;
    const sent: string[] = [];
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      if (args[1].type === "SendInput" && !changed) {
        changed = true;
        await db.update(taskStates).set({ phase: "plan" }).where(eq(taskStates.taskId, s.taskId));
      }
      await runSendBoundary(args, () => {
        if (args[1].type === "SendInput") sent.push(args[1].text);
      });
      return { v: RUNTIME_PROTOCOL_VERSION, kind: "commandAck", commandId: "test", accepted: true };
    });
    await maybeFireLongIdleWorkersNudge(db, s.taskId, new Date());
    await dispatchPendingInputsForAgent(db, s.coordinator.id);
    expect(changed).toBe(true);
    expect(sent).toEqual([]);
    const [pending] = await inputRows(s.coordinator.id);
    expect(pending?.triggeringEventId).not.toBeNull();
  });
});

it.each(["snapshot", "covered_exit"] as const)(
  "resumes a consumed interrupted TTL turn from %s with one free wake and continue nudge",
  async (proof) => {
    const s = await seedIdleDreamTask(db, { withWorker: false });
    const consumedText = "consumed work before TTL stop";
    await deliverOrQueueToAgent(db, {
      taskId: s.taskId,
      targetAgentId: s.coordinator.id,
      payload: consumedText,
      kind: "review_notice",
      interruptAfterInput: false,
    });
    const [input] = await inputRows(s.coordinator.id);
    if (!input?.deliveryAttemptId) throw new Error("input not sent");
    const original = await dreamAgent(db, s.coordinator.id);
    const parked = await sweepIdleAgentProcesses(new Date(), {
      db,
      isRuntimeConnected: () => true,
      dispatch: () => Promise.resolve(),
    });
    const stopId = parked.effectIds[0];
    if (!stopId) throw new Error("missing TTL stop");
    await runEffectSweep(db, { effectIds: parked.effectIds });
    await signal(s, {
      type: "AgentStateChanged",
      agentId: String(original.id),
      executionGeneration: original.executionGeneration,
      spawnIncarnationId: original.turnIncarnationId,
      state: { newState: "working" },
      turnEpoch: 2,
      startedDeliveryId: input.deliveryAttemptId,
      streamEpoch: TEST_STREAM_EPOCH,
      stateSequence: 1,
    });
    expect(await inputRows(original.id)).toHaveLength(0);
    expect((await dreamAgent(db, original.id)).state).toBe("working");
    if (proof === "covered_exit") {
      await appendDreamLifecycle(db, original.id, {
        type: "AgentLifecycleDisconnected",
        agentId: original.id,
        runtimeId: s.runtimeId,
        executionGeneration: original.executionGeneration,
        spawnIncarnationId: original.turnIncarnationId,
        state: "unknown",
      });
      await db.update(agents).set({ resumeNudgePending: true }).where(eq(agents.id, original.id));
    }
    let recoveryPublished = false;
    vi.mocked(publishUiTaskEvent).mockImplementation(async (_db, event) => {
      if (event.payload.type !== "SystemInput" || event.payload.kind !== "resume_continue_nudge")
        return;
      recoveryPublished = true;
      expect(await inputRows(original.id)).toMatchObject([{ payload: "continue" }]);
      expect(
        (await db.select().from(taskEffects)).filter((e) => e.effectKind === "agent_spawn_request"),
      ).toMatchObject([{ payload: { restartBudget: "none" } }]);
    });
    await signal(
      s,
      activeAgentsSignal([], `test:${s.runtimeId}`, {
        streamEpoch: TEST_STREAM_EPOCH,
        stateSequenceHighWater: 100,
      }),
    );
    // Durable spawn dispatch runs in background work after reconnect admission.
    await flushBackgroundWork();
    expect(commands("SpawnAgent")).toHaveLength(1);
    const snapshotOwner = await dreamAgent(db, original.id);
    expect(snapshotOwner.runtimeSpawnTerminalIncarnationId).toBe(original.turnIncarnationId);
    expect(snapshotOwner.turnIncarnationId).not.toBe(original.turnIncarnationId);
    expect(
      (await db.select().from(taskEffects)).find((effect) => effect.id === stopId),
    ).toMatchObject({
      state: "succeeded",
      runtimeId: s.runtimeId,
      executionGeneration: original.executionGeneration,
      spawnIncarnationId: original.turnIncarnationId,
    });
    const absentFacts = (
      await db.select().from(events).where(eq(events.agentId, original.id))
    ).filter((event) => event.eventType === "AgentLifecycleReconciled");
    expect(absentFacts).toHaveLength(1);
    expect(absentFacts[0]?.payload).toMatchObject({
      runtimeId: s.runtimeId,
      executionGeneration: original.executionGeneration,
      spawnIncarnationId: original.turnIncarnationId,
      processAbsent: true,
    });
    expect(absentFacts[0]?.payload).not.toHaveProperty("streamObsoleteReason");
    const replay = {
      type: "AgentExited",
      agentId: String(original.id),
      executionGeneration: original.executionGeneration,
      spawnIncarnationId: original.turnIncarnationId,
      exitCode: 0,
      signal: null,
      exitReason: "stopped",
      streamEpoch: TEST_STREAM_EPOCH,
      stateSequence: 99,
    };
    await signal(s, replay);
    await signal(s, replay);
    await runEffectSweep(db, { kinds: ["db_repair", "agent_spawn_request"] });
    await runEffectSweep(db, { lane: "runtime", kinds: ["runtime_spawn", "runtime_wake"] });
    await flushBackgroundWork();
    expect(recoveryPublished).toBe(true);
    expect((await dreamAgent(db, original.id)).turnIncarnationId).toBe(
      snapshotOwner.turnIncarnationId,
    );
    expect(await state(stopId)).toBe("succeeded");
    expect(commands("SpawnAgent")).toHaveLength(1);
    expect(commands("SpawnAgent")[0]).toMatchObject({ sessionId: original.sessionId });
    const children = (await db.select().from(taskEffects)).filter(
      (e) => e.effectKind === "runtime_spawn" || e.effectKind === "runtime_wake",
    );
    expect(children).toHaveLength(1);
    expect(children[0]).toMatchObject({ payload: { restartBudget: "none" } });
    expect(await inputRows(original.id)).toMatchObject([{ payload: "continue" }]);
    expect(
      (await db.select().from(events)).filter(
        (e) => e.payload.type === "SystemInput" && e.payload.kind === "resume_continue_nudge",
      ),
    ).toHaveLength(1);
    await reportDreamSpawned(db, original.id);
    const resumed = await dreamAgent(db, original.id);
    await signal(s, {
      type: "AgentStateChanged",
      agentId: String(resumed.id),
      executionGeneration: resumed.executionGeneration,
      spawnIncarnationId: resumed.turnIncarnationId,
      turnEpoch: 0,
      state: { newState: "idle" },
      streamEpoch: TEST_STREAM_EPOCH,
      stateSequence: 101,
    });
    await dispatchPendingInputsForAgent(db, resumed.id);
    await dispatchPendingInputsForAgent(db, resumed.id);
    const sends = sentInputs();
    expect(sends).toHaveLength(2);
    expect(sends.filter((c) => c.text === consumedText)).toHaveLength(1);
    expect(sends.filter((c) => c.text === "continue")).toHaveLength(1);
    expect((await dreamAgent(db, resumed.id)).restartAttempts).toBe(0);
  },
);

describe("input consumed during resume warm-up (task #1058)", () => {
  // The runtime acknowledges consumption with `startedDeliveryId` on a working
  // frame. A resumed agent's first turn ran before its first Idle, and the
  // runtime used to withhold that frame there. With no receipt the row stays
  // owed, so the idle-TTL stop that follows respawns the agent and delivers the
  // same input again.
  it.each([
    { acknowledged: true, sends: 1, spawns: 0 },
    { acknowledged: false, sends: 2, spawns: 1 },
  ])(
    "acknowledged=$acknowledged delivers the input $sends time(s) across an idle-TTL rest",
    async ({ acknowledged, sends, spawns }) => {
      const s = await seedIdleDreamTask(db, { withWorker: false });
      const text = "[assignment #77 finished] by ts_8: done";
      await deliverOrQueueToAgent(db, {
        taskId: s.taskId,
        targetAgentId: s.coordinator.id,
        payload: text,
        kind: "review_notice",
        interruptAfterInput: false,
      });
      const [input] = await inputRows(s.coordinator.id);
      if (!input?.deliveryAttemptId) throw new Error("input not sent");
      const original = await dreamAgent(db, s.coordinator.id);
      const identity = {
        agentId: String(original.id),
        executionGeneration: original.executionGeneration,
        spawnIncarnationId: original.turnIncarnationId,
        streamEpoch: TEST_STREAM_EPOCH,
      };
      await signal(s, {
        type: "AgentStateChanged",
        ...identity,
        state: { newState: "working" },
        turnEpoch: 2,
        ...(acknowledged ? { startedDeliveryId: input.deliveryAttemptId } : {}),
        stateSequence: 1,
      });
      await signal(s, {
        type: "AgentStateChanged",
        ...identity,
        state: { newState: "idle" },
        turnEpoch: 2,
        stateSequence: 2,
      });
      expect(await inputRows(original.id)).toHaveLength(acknowledged ? 0 : 1);

      // Age the idle clock past the default rest threshold; the stop's dispatch
      // fence rechecks eligibility against the wall clock.
      await db
        .update(agents)
        .set({ runtimeIdleSince: new Date(Date.now() - IDLE_AGENT_PROCESS_TTL_MS - 1_000) })
        .where(eq(agents.id, original.id));
      const parked = await sweepIdleAgentProcesses(new Date(), {
        db,
        isRuntimeConnected: () => true,
        dispatch: () => Promise.resolve(),
      });
      expect(parked.effectIds).toHaveLength(1);
      await runEffectSweep(db, { effectIds: parked.effectIds });
      expect(await state(parked.effectIds[0] ?? "")).toBe("succeeded");
      expect(commands("StopAgent")).toHaveLength(1);
      await signal(s, {
        type: "AgentExited",
        ...identity,
        exitCode: 0,
        signal: null,
        exitReason: "stopped",
        stateSequence: 3,
      });
      await runEffectSweep(db, { kinds: ["db_repair", "agent_spawn_request"] });
      await runEffectSweep(db, { lane: "runtime", kinds: ["runtime_spawn", "runtime_wake"] });
      await flushBackgroundWork();

      expect(commands("SpawnAgent")).toHaveLength(spawns);
      if (spawns > 0) {
        await reportDreamSpawned(db, original.id);
        const resumed = await dreamAgent(db, original.id);
        await signal(s, {
          type: "AgentStateChanged",
          agentId: String(resumed.id),
          executionGeneration: resumed.executionGeneration,
          spawnIncarnationId: resumed.turnIncarnationId,
          turnEpoch: 0,
          state: { newState: "idle" },
          streamEpoch: TEST_STREAM_EPOCH,
          stateSequence: 101,
        });
        await dispatchPendingInputsForAgent(db, resumed.id);
      }
      expect(
        commands("SendInput").filter((c) => c.type === "SendInput" && c.text === text),
      ).toHaveLength(sends);
    },
  );
});

describe("reviewed rested worker and the goalie notice (task #1293)", () => {
  type Seeded = Awaited<ReturnType<typeof seedIdleDreamTask>> & {
    worker: NonNullable<Awaited<ReturnType<typeof seedIdleDreamTask>>["worker"]>;
    attemptId: string;
    resultId: string;
  };
  let sequence = 0;
  const nextSequence = () => (sequence += 1);
  beforeEach(() => {
    sequence = 0;
  });

  /** A goal child whose coordinator and one worker are idle on a live runtime, with a submitted Result. */
  async function seedGoalChild(): Promise<Seeded> {
    const s = await seedIdleDreamTask(db);
    if (!s.worker) throw new Error("missing worker");
    const goal = await scaffoldTask(db, {
      accountId: s.accountId,
      userId: s.userId,
      withWorker: false,
      taskNumber: 900,
      taskSlug: "goal-1",
      coordinatorState: "working",
    });
    // The child keeps its project, whose runtime owns the agents' effects.
    await updateTaskPolicy(db, goal.taskId, { kind: "goal", projectId: s.projectId });
    await updateTaskPolicy(db, s.taskId, { goalTaskId: goal.taskId, relatedTaskId: goal.taskId });
    const submitted = await seedSubmittedGoalChildResult(db, s.taskId);
    await db
      .update(resultAttempts)
      .set({ coordinatorAgentId: s.coordinator.id })
      .where(eq(resultAttempts.id, submitted.attempt_id));
    return {
      ...s,
      worker: s.worker,
      attemptId: submitted.attempt_id,
      resultId: submitted.result_id,
    };
  }

  async function stampDream(id: number) {
    await db.update(agents).set({ lastDreamCompletedAt: new Date() }).where(eq(agents.id, id));
  }

  /** Admit and dispatch the TTL stops of every idle agent past the threshold. */
  async function admitRest() {
    const parked = await sweepIdleAgentProcesses(new Date(), {
      db,
      isRuntimeConnected: () => true,
      dispatch: () => Promise.resolve(),
    });
    await runEffectSweep(db, { effectIds: parked.effectIds });
    return parked;
  }

  /** The exact exit of the agent's current incarnation, then its exit followup. */
  async function exitAgent(s: Seeded, id: number) {
    const agent = await dreamAgent(db, id);
    await signal(s, {
      type: "AgentExited",
      agentId: String(id),
      executionGeneration: agent.executionGeneration,
      spawnIncarnationId: agent.turnIncarnationId,
      exitCode: 0,
      signal: null,
      exitReason: "stopped",
      streamEpoch: TEST_STREAM_EPOCH,
      stateSequence: nextSequence(),
    });
    await runEffectSweep(db, { kinds: ["db_repair"] });
    await flushBackgroundWork();
    expect((await drainTaskQuiescenceJobs(db, { taskId: s.taskId })).failed).toBe(0);
  }

  async function requireRunningOwnValidation(s: Seeded): Promise<string> {
    await db
      .update(resultAttempts)
      .set({ validationRequired: true })
      .where(eq(resultAttempts.id, s.attemptId));
    const validationId = ulid();
    await db.insert(validations).values({
      id: validationId,
      taskId: s.taskId,
      projectId: s.projectId,
      number: 20_001,
      kind: "result",
      status: "running",
    });
    await db.insert(resultValidationLinks).values({
      id: ulid(),
      projectId: s.projectId,
      taskId: s.taskId,
      validationTaskId: s.taskId,
      resultId: s.resultId,
      attemptId: s.attemptId,
      validationId,
    });
    return validationId;
  }

  async function goalieNoticeQueued(attemptId: string): Promise<boolean> {
    const rows = await db
      .select({ id: pendingAgentInputs.id })
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.notificationId, `goal-result-review:${attemptId}`));
    return rows.length > 0;
  }

  const blocker = (s: Seeded) =>
    resultAssessmentSafetyBlocker(db, {
      taskId: s.taskId,
      coordinatorAgentId: s.coordinator.id,
      attemptId: s.attemptId,
    });

  it("a dreamed worker resting on idle_ttl lets the notice through once validation settles", async () => {
    const s = await seedGoalChild();
    const validationId = await requireRunningOwnValidation(s);
    await stampDream(s.worker.id);
    await admitRest();
    await exitAgent(s, s.worker.id);
    await exitAgent(s, s.coordinator.id);

    expect(await loadResultAssessmentSafetyFacts(db, s.taskId, s.coordinator.id)).toMatchObject({
      liveUnstoppedWorkerCount: 0,
      idleUnstoppedWorkerCount: 0,
      pendingWorkerDream: false,
    });
    expect(await blocker(s)).toBeNull();
    expect(
      await db.transaction((tx) =>
        listIdleTaskWorkers(tx, { taskId: s.taskId, coordinatorAgentId: s.coordinator.id }),
      ),
    ).toEqual([]);
    expect(
      await maybeNotifyGoalieOfResultAttempt(db, { taskId: s.taskId, attemptId: s.attemptId }),
    ).toBe("deferred");
    expect(await goalieNoticeQueued(s.attemptId)).toBe(false);

    await db
      .update(validations)
      .set({ status: "completed", completedAt: new Date() })
      .where(eq(validations.id, validationId));
    await maybeNotifyGoalieOfResultAttempt(db, { taskId: s.taskId, attemptId: s.attemptId });
    expect(await goalieNoticeQueued(s.attemptId)).toBe(true);
  });

  it("an undreamed rest blocks; the rest exit after its dream queues the notice", async () => {
    const s = await seedGoalChild();
    await admitRest();
    await exitAgent(s, s.worker.id);
    await exitAgent(s, s.coordinator.id);
    expect(await blocker(s)).toBe("worker_not_stopped");
    await maybeNotifyGoalieOfResultAttempt(db, { taskId: s.taskId, attemptId: s.attemptId });
    expect(await goalieNoticeQueued(s.attemptId)).toBe(false);

    // The dormancy sweep wakes the rested worker to dream.
    const anchor = new Date();
    await db.update(tasks).set({ dormancyStartedAt: anchor }).where(eq(tasks.id, s.taskId));
    await armDreamWakeInTransaction(db, s.taskId, {
      mode: "dormancy",
      agentId: s.worker.id,
      executionGeneration: 0,
      witness: anchor.toISOString(),
    });
    await runEffectSweep(db, { kinds: ["db_repair", "agent_spawn_request"] });
    await runEffectSweep(db, { lane: "runtime", kinds: ["runtime_spawn", "runtime_wake"] });
    await reportDreamSpawned(db, s.worker.id);
    const woken = await dreamAgent(db, s.worker.id);
    const identity = {
      agentId: String(woken.id),
      executionGeneration: woken.executionGeneration,
      spawnIncarnationId: woken.turnIncarnationId,
      streamEpoch: TEST_STREAM_EPOCH,
    };
    await signal(s, {
      type: "AgentStateChanged",
      ...identity,
      turnEpoch: 0,
      state: { newState: "idle" },
      stateSequence: nextSequence(),
    });
    await runEffectSweep(db, { kinds: ["db_repair"] });
    await dispatchPendingInputsForAgent(db, woken.id);
    const [review] = await inputRows(woken.id);
    if (!review?.deliveryAttemptId) throw new Error("dream prompt not sent");
    expect((await dreamAgent(db, woken.id)).dreamingRequestedAt).not.toBeNull();
    await signal(s, {
      type: "AgentStateChanged",
      ...identity,
      turnEpoch: 1,
      state: { newState: "working" },
      startedDeliveryId: review.deliveryAttemptId,
      stateSequence: nextSequence(),
    });
    await signal(s, {
      type: "AgentStateChanged",
      ...identity,
      turnEpoch: 1,
      state: { newState: "idle" },
      stateSequence: nextSequence(),
    });
    await flushBackgroundWork();
    expect(await dreamAgent(db, woken.id)).toMatchObject({ dreamingRequestedAt: null });
    expect((await dreamAgent(db, woken.id)).lastDreamCompletedAt).not.toBeNull();
    // Dreamed, but its process is still running.
    expect(await blocker(s)).toBe("worker_not_stopped");
    expect(await goalieNoticeQueued(s.attemptId)).toBe(false);

    await db
      .update(agents)
      .set({ runtimeIdleSince: new Date(Date.now() - IDLE_AGENT_PROCESS_TTL_MS - 1_000) })
      .where(eq(agents.id, woken.id));
    expect((await admitRest()).parkedAgentIds).toEqual([woken.id]);
    await exitAgent(s, woken.id);
    expect(await goalieNoticeQueued(s.attemptId)).toBe(true);
  });

  it("a socket close before the rested process dies still blocks", async () => {
    const s = await seedGoalChild();
    await stampDream(s.worker.id);
    await sweepIdleAgentProcesses(new Date(), {
      db,
      isRuntimeConnected: () => true,
      dispatch: () => Promise.resolve(),
    });
    const worker = await dreamAgent(db, s.worker.id);
    expect(worker.stopReason).toBe("idle_ttl");
    await appendDreamLifecycle(db, worker.id, {
      type: "AgentLifecycleDisconnected",
      agentId: worker.id,
      runtimeId: s.runtimeId,
      executionGeneration: worker.executionGeneration,
      spawnIncarnationId: worker.turnIncarnationId,
      state: "unknown",
    });
    const disconnected = await dreamAgent(db, worker.id);
    expect(disconnected).toMatchObject({ state: "unknown", pid: null, stopReason: "idle_ttl" });
    expect(await isReviewedRestedWorker(db, disconnected)).toBe(false);
    expect(await blocker(s)).toBe("worker_not_stopped");
    await maybeNotifyGoalieOfResultAttempt(db, { taskId: s.taskId, attemptId: s.attemptId });
    expect(await goalieNoticeQueued(s.attemptId)).toBe(false);
  });

  it("an ActiveAgents-consumed input rearms the review stamp before the next rest", async () => {
    const s = await seedGoalChild();
    await stampDream(s.worker.id);
    await deliverOrQueueToAgent(db, {
      taskId: s.taskId,
      targetAgentId: s.worker.id,
      payload: "new assignment",
      kind: "review_notice",
      interruptAfterInput: false,
    });
    const [input] = await inputRows(s.worker.id);
    if (!input?.deliveryAttemptId) throw new Error("input not sent");
    const worker = await dreamAgent(db, s.worker.id);
    const coordinator = await dreamAgent(db, s.coordinator.id);
    const highWater = nextSequence();
    await signal(
      s,
      activeAgentsSignal(
        [
          {
            agentId: String(coordinator.id),
            spawnIncarnationId: coordinator.turnIncarnationId ?? undefined,
            state: "idle",
            pid: coordinator.pid ?? undefined,
            turnEpoch: coordinator.turnEpoch,
          },
          {
            agentId: String(worker.id),
            spawnIncarnationId: worker.turnIncarnationId ?? undefined,
            state: "working",
            pid: worker.pid ?? undefined,
            turnEpoch: worker.turnEpoch + 1,
            deliveryDispositions: [{ id: input.deliveryAttemptId, disposition: "started" }],
          },
        ],
        `test:${s.runtimeId}`,
        { streamEpoch: TEST_STREAM_EPOCH, stateSequenceHighWater: highWater },
      ),
    );
    expect(await inputRows(worker.id)).toHaveLength(0);
    expect((await dreamAgent(db, worker.id)).lastDreamCompletedAt).toBeNull();

    // The covered Working frame finds the input consumed; the worker then finishes and rests.
    await signal(s, {
      type: "AgentStateChanged",
      agentId: String(worker.id),
      executionGeneration: worker.executionGeneration,
      spawnIncarnationId: worker.turnIncarnationId,
      streamEpoch: TEST_STREAM_EPOCH,
      turnEpoch: worker.turnEpoch + 1,
      state: { newState: "idle" },
      stateSequence: nextSequence(),
    });
    await db
      .update(agents)
      .set({ runtimeIdleSince: new Date(Date.now() - IDLE_AGENT_PROCESS_TTL_MS - 1_000) })
      .where(eq(agents.id, worker.id));
    await admitRest();
    await exitAgent(s, worker.id);
    expect(await dreamAgent(db, worker.id)).toMatchObject({
      state: "unknown",
      pid: null,
      stopReason: "idle_ttl",
      lastDreamCompletedAt: null,
    });
    expect(await blocker(s)).toBe("worker_not_stopped");
  });

  it.each([false, true])(
    "the settling rest proof queues the notice, disconnected=%s",
    async (disconnected) => {
      const s = await seedGoalChild();
      await stampDream(s.worker.id);
      await admitRest();
      const worker = await dreamAgent(db, s.worker.id);
      if (disconnected)
        for (const id of [s.worker.id, s.coordinator.id]) {
          const agent = await dreamAgent(db, id);
          await appendDreamLifecycle(db, id, {
            type: "AgentLifecycleDisconnected",
            agentId: id,
            runtimeId: s.runtimeId,
            executionGeneration: agent.executionGeneration,
            spawnIncarnationId: agent.turnIncarnationId,
            state: "unknown",
          });
        }
      await signal(
        s,
        activeAgentsSignal([], `test:${s.runtimeId}`, {
          streamEpoch: TEST_STREAM_EPOCH,
          stateSequenceHighWater: 100,
        }),
      );
      await runEffectSweep(db, { kinds: ["db_repair"] });
      await flushBackgroundWork();
      expect((await drainTaskQuiescenceJobs(db, { taskId: s.taskId })).failed).toBe(0);
      // Authoritative absence settles the exact stop even after socket disconnection.
      for (const id of [s.worker.id, s.coordinator.id]) {
        const owner = await dreamAgent(db, id);
        expect(owner).toMatchObject({ state: "unknown", pid: null, stopReason: "idle_ttl" });
        expect(owner.runtimeSpawnTerminalIncarnationId).toBe(owner.turnIncarnationId);
        expect(owner.turnIncarnationId).not.toBeNull();
        const facts = (await db.select().from(events).where(eq(events.agentId, id))).filter(
          (event) => event.eventType === "AgentLifecycleReconciled",
        );
        expect(facts).toHaveLength(1);
        expect(facts[0]?.payload).toMatchObject({
          runtimeId: s.runtimeId,
          executionGeneration: owner.executionGeneration,
          spawnIncarnationId: owner.turnIncarnationId,
          processAbsent: true,
        });
        expect(facts[0]?.payload).not.toHaveProperty("streamObsoleteReason");
        expect(
          (await db.select().from(taskEffects)).filter(
            (effect) => effect.effectKind === "runtime_stop" && effect.agentId === String(id),
          ),
        ).toMatchObject([
          {
            state: "succeeded",
            runtimeId: s.runtimeId,
            executionGeneration: owner.executionGeneration,
            spawnIncarnationId: owner.turnIncarnationId,
          },
        ]);
      }
      expect(await goalieNoticeQueued(s.attemptId)).toBe(true);
      const noticeBeforeReplay = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.notificationId, `goal-result-review:${s.attemptId}`));
      expect(noticeBeforeReplay).toHaveLength(1);
      const replay = {
        type: "AgentExited",
        agentId: String(worker.id),
        executionGeneration: worker.executionGeneration,
        spawnIncarnationId: worker.turnIncarnationId,
        exitCode: 0,
        signal: null,
        exitReason: "stopped",
        streamEpoch: TEST_STREAM_EPOCH,
        stateSequence: 99,
      };
      await signal(s, replay);
      await runEffectSweep(db, { kinds: ["db_repair"] });
      await flushBackgroundWork();
      expect((await drainTaskQuiescenceJobs(db, { taskId: s.taskId })).failed).toBe(0);
      expect(await blocker(s)).toBeNull();
      expect(await goalieNoticeQueued(s.attemptId)).toBe(true);
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.notificationId, `goal-result-review:${s.attemptId}`)),
      ).toEqual(noticeBeforeReplay);
      expect(commands("SpawnAgent")).toHaveLength(0);
      expect((await dreamAgent(db, worker.id)).restartAttempts).toBe(worker.restartAttempts);
    },
  );

  it.each([
    ["snapshot", "quiescence"],
    ["covered_exit", "quiescence"],
    ["snapshot", "notice"],
    ["covered_exit", "notice"],
    ["snapshot", "delivery"],
    ["covered_exit", "delivery"],
  ] as const)(
    "a %s rest followup whose %s step fails retries from durable quiescence demand",
    async (proof, failure) => {
      const s = await seedGoalChild();
      await stampDream(s.worker.id);
      await admitRest();
      const worker = await dreamAgent(db, s.worker.id);
      if (proof === "covered_exit")
        for (const id of [s.worker.id, s.coordinator.id]) {
          const agent = await dreamAgent(db, id);
          await appendDreamLifecycle(db, id, {
            type: "AgentLifecycleDisconnected",
            agentId: id,
            runtimeId: s.runtimeId,
            executionGeneration: agent.executionGeneration,
            spawnIncarnationId: agent.turnIncarnationId,
            state: "unknown",
          });
        }
      const quiescence =
        failure === "quiescence"
          ? vi
              .spyOn(review, "handleTaskQuiescence")
              .mockRejectedValueOnce(new Error("transient database failure"))
          : failure === "notice"
            ? vi
                .spyOn(resultReview, "maybeNotifyGoalieOfResultAttempt")
                .mockRejectedValueOnce(new Error("transient database failure"))
            : vi
                .spyOn(delivery, "deliverOrQueueToAgent")
                .mockRejectedValueOnce(new Error("transient database failure"));
      try {
        await signal(
          s,
          activeAgentsSignal([], `test:${s.runtimeId}`, {
            streamEpoch: TEST_STREAM_EPOCH,
            stateSequenceHighWater: 100,
          }),
        );
        const replay = {
          type: "AgentExited",
          agentId: String(worker.id),
          executionGeneration: worker.executionGeneration,
          spawnIncarnationId: worker.turnIncarnationId,
          exitCode: 0,
          signal: null,
          exitReason: "stopped",
          streamEpoch: TEST_STREAM_EPOCH,
          stateSequence: 99,
        };
        const replayId = crypto.randomUUID();
        await signal(s, replay, replayId);
        await runEffectSweep(db, { kinds: ["db_repair"] });
        await flushBackgroundWork();
        const firstRunAt = new Date(Date.now() + 60_000);
        const failed = await drainTaskQuiescenceJobs(db, { taskId: s.taskId, now: firstRunAt });
        expect(failed).toMatchObject({ claimed: 1, failed: 1 });
        expect(failed.errors.map((error) => error.message)).toEqual(["transient database failure"]);
        expect(quiescence).toHaveBeenCalled();
        expect(await goalieNoticeQueued(s.attemptId)).toBe(false);

        // Redelivery and another snapshot reserve no new rest followup.
        // The completed repair handed off to durable task-scoped retry demand.
        await signal(s, replay, replayId);
        await signal(
          s,
          activeAgentsSignal([], `test:${s.runtimeId}`, {
            streamEpoch: TEST_STREAM_EPOCH,
            stateSequenceHighWater: 101,
          }),
        );
        const followups = (await db.select().from(taskEffects)).filter(
          (e) =>
            e.effectKind === "db_repair" &&
            (e.payload as { repairKey?: string }).repairKey?.startsWith("reviewed_worker_rest:"),
        );
        expect(followups).toHaveLength(1);
        expect(followups[0]?.state).toBe("succeeded");
        const [retry] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
        expect(retry).toMatchObject({
          quiescenceClaimToken: null,
          quiescenceRetryAttempts: 1,
          // Durable retry diagnostics store the public-safe error.
          quiescenceRetryLastError: "Internal server error",
        });
        expect(retry?.quiescenceDueAt).toBeInstanceOf(Date);
        expect(retry?.quiescenceRetryNotBefore).toBeInstanceOf(Date);
        // The backoff gate owns the retry, independent of the completed repair.
        expect(
          await drainTaskQuiescenceJobs(db, { taskId: s.taskId, now: firstRunAt }),
        ).toMatchObject({ claimed: 0, failed: 0 });
        if (!retry?.quiescenceRetryNotBefore) throw new Error("quiescence backoff missing");
        expect(
          await drainTaskQuiescenceJobs(db, {
            taskId: s.taskId,
            now: retry.quiescenceRetryNotBefore,
          }),
        ).toMatchObject({ claimed: 1, failed: 0 });
        expect(await goalieNoticeQueued(s.attemptId)).toBe(true);
        const [completed] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
        expect(completed).toMatchObject({
          quiescenceDueAt: null,
          quiescenceClaimToken: null,
          quiescenceRetryAttempts: 0,
          quiescenceRetryFirstFailedAt: null,
          quiescenceRetryNotBefore: null,
          quiescenceRetryLastError: null,
        });
      } finally {
        quiescence.mockRestore();
      }
    },
  );

  it("a kept worker woken after its rest that commits after the snapshot invalidates the attempt", async () => {
    const s = await seedGoalChild();
    await requireRunningOwnValidation(s);
    await stampDream(s.worker.id);
    await admitRest();
    await exitAgent(s, s.worker.id);
    expect(await blocker(s)).toBeNull();
    // Woken by new input: live again, and the consumed input cleared the stamp.
    await db
      .update(agents)
      .set({
        state: "working",
        pid: 4321,
        stopReason: null,
        intentionalStopAt: null,
        lastDreamCompletedAt: null,
      })
      .where(eq(agents.id, s.worker.id));
    await db.insert(artifacts).values({
      seq: 1,
      id: ulid(),
      taskId: s.taskId,
      agentId: s.worker.id,
      type: "commit",
      title: "late work",
      refData: { sha: "b".repeat(40), branch: "worker", message: "late work" },
      createdAt: new Date(Date.now() + 1_000),
    });
    expect(
      await maybeNotifyGoalieOfResultAttempt(db, { taskId: s.taskId, attemptId: s.attemptId }),
    ).toBe("not_applicable");
    const [attempt] = await db
      .select({ state: resultAttempts.state })
      .from(resultAttempts)
      .where(eq(resultAttempts.id, s.attemptId));
    expect(attempt?.state).not.toBe("submitted");
    expect(await goalieNoticeQueued(s.attemptId)).toBe(false);
  });

  it("a live idle worker blocks, even dreamed, and the stop reminder fires once", async () => {
    const s = await seedIdleDreamTask(db);
    if (!s.worker) throw new Error("missing worker");
    await seedSubmittedResultV2(db, s.taskId);
    await stampDream(s.worker.id);
    expect(
      await resultAssessmentSafetyBlocker(db, {
        taskId: s.taskId,
        coordinatorAgentId: s.coordinator.id,
      }),
    ).toBe("worker_not_stopped");
    await handleTaskQuiescence(db, s.taskId);
    await handleTaskQuiescence(db, s.taskId);
    const nudges = (await db.select().from(events).where(eq(events.taskId, s.taskId))).filter(
      (e) =>
        e.eventType === "SystemInput" &&
        e.payload.type === "SystemInput" &&
        e.payload.kind === "workers_idle_unstopped_nudge",
    );
    expect(nudges).toHaveLength(1);
    expect(JSON.stringify(nudges[0]?.payload)).toContain(s.worker.wireName);
  });
});
