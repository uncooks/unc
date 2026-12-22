import {
  dispatchPendingInputsForAgent,
  drainPendingInputsForRuntime,
} from "@/server/engine/delivery";
import { RuntimeGitProvider } from "@/server/git/provider";
import {
  fixtureGitProbe,
  seedVerifiedGitAgents,
  seedVerifiedGitTaskAgents,
} from "../helpers/verified-git-execution";
import { updateTaskPolicy } from "../helpers/fixtures";
import { promptSnapshotFingerprint } from "@/lib/agent-rules";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  agents,
  events,
  taskEffects,
  artifacts,
  pendingAgentInputs,
  runtimeSignalReceipts,
  tasks,
} from "@/server/db/schema";
import { authorityForRuntime } from "@/server/runtime/connection";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { handleRuntimeSignal } from "@/server/runtime/signals";
import { flushBackgroundWork } from "@/server/engine/background";
import { mcpStopAgent } from "@/server/engine/plan";
import { mcpAssign } from "@/server/engine/todo-create";
import { resumeInterruptedAgents } from "@/server/engine/lifecycle";
import { reopenCompletedTaskForAgent, handleTaskQuiescence } from "@/server/engine/review";
import * as reviewEngine from "@/server/engine/review";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { cleanupTaskWorktrees } from "@/server/engine/worktree-cleanup";
import { listIdleTaskWorkers } from "@/server/engine/delegated-work";
import { maybeFireLongIdleWorkersNudge } from "@/server/engine/long-idle-workers";
import { maybeFireWorkersIdleUnstoppedNudge } from "@/server/engine/quiescence-nudges";
import { resolveTaskState } from "@/server/task-state/resolve";
import {
  runEffectSweep,
  runEffectSweep as runEffectStage,
} from "@/server/task-state/effects/dispatcher";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { buildMcpSession } from "../helpers/fixtures";
import {
  appendDreamLifecycle,
  dreamAgent,
  reportDreamSpawned,
  seedIdleDreamTask,
  restDreamAgents,
} from "../helpers/idle-dream-wake";
import { acceptRuntimeCommand, runSendBoundary } from "../helpers/runtime-command-mocks";
import { identifiedRuntimeSignal, testSignalContext } from "../helpers/runtime-signal";
import { seedSubmittedResultV2 } from "../helpers/result-fixtures";
import { ulid } from "ulid";
import { restedIdleSince } from "@/server/engine/idle-agent-park";
import { maybeFireUnsubmittedResultNudge } from "@/server/engine/unsubmitted-result-nudge";
import { runDormancySweepForTask, type DormancySweepDeps } from "@/server/engine/dormancy";
import { readTaskLifecycleState } from "@/server/engine/task-lifecycle-state";
import { dreamDormancyDeps } from "../helpers/dream-review";

vi.mock("@/server/runtime/connection", async (original) => {
  const { currentRuntimeConnectionMock } = await import("../helpers/runtime-connection-mocks");
  return currentRuntimeConnectionMock(
    await original<typeof import("@/server/runtime/connection")>(),
    { runtimeHasCapability: vi.fn(() => true) },
  );
});

vi.mock("@/server/runtime/commands", async (original) => {
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  return {
    ...(await original<typeof import("@/server/runtime/commands")>()),
    sendRuntimeCommand: checkedRuntimeCommandMock(acceptRuntimeCommand),
  };
});

function verifyFixtureCheckout() {
  const probe = vi.spyOn(RuntimeGitProvider.prototype, "probe").mockImplementation(fixtureGitProbe);
  onTestFinished(() => {
    probe.mockRestore();
  });
}

describe("stopped-worker-close-reopen", () => {
  /**
   * A worker the coordinator stopped must stay stopped across a
   * successful close, its terminal worktree cleanup, a follow-up reopen and the
   * next runtime reconnect. The stop record is `shutdownRequestedAt`; terminal
   * cleanup keeps it, and promotes a queued (not yet dreamed) stop into it before
   * the runtime StopAgent can produce an exit that clears the queue marker.
   */

  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  beforeEach(async () => {
    ({ db, pglite } = await createTestDatabase());
    vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
    vi.mocked(authorityForRuntime).mockImplementation((id) =>
      sessionAuthority(id, `test:${id}`, 1),
    );
  });
  afterEach(async () => {
    await flushBackgroundWork();
    await destroyTestDatabase(pglite);
  });

  type Fixture = Awaited<ReturnType<typeof seedIdleDreamTask>>;

  async function signal(runtimeId: string, value: Parameters<typeof identifiedRuntimeSignal>[0]) {
    await handleRuntimeSignal(
      identifiedRuntimeSignal(value),
      testSignalContext({
        runtimeId,
        connectionId: `test:${runtimeId}`,
        signalId: crypto.randomUUID(),
        sessionAuthority: sessionAuthority(runtimeId, `test:${runtimeId}`, 1),
      }),
    );
  }

  /** A second live, idle worker with a provider session, like `seedIdleDreamTask`'s. */
  async function seedLiveWorker(s: Fixture, wireName: string, instanceIndex: number) {
    const loop = await dreamAgent(db, s.worker?.id ?? -1);
    const [row] = await db
      .insert(agents)
      .values({
        taskId: s.taskId,
        roleId: loop.roleId,
        state: "unknown",
        wireName,
        instanceIndex,
        runtimeId: s.runtimeId,
        agentConfig: loop.agentConfig,
        worktreePath: `/test/${wireName}`,
        branchName: `test/${wireName}`,
      })
      .returning();
    if (!row) throw new Error("missing seeded worker");
    const identity = {
      agentId: row.id,
      runtimeId: s.runtimeId,
      executionGeneration: 0,
      spawnIncarnationId: crypto.randomUUID(),
    };
    await appendDreamLifecycle(db, row.id, {
      type: "AgentLifecycleCreated",
      agentId: row.id,
      executionGeneration: 0,
    });
    await appendDreamLifecycle(db, row.id, { type: "AgentLifecycleSpawnRequested", ...identity });
    await appendDreamLifecycle(db, row.id, {
      type: "AgentLifecycleSpawned",
      ...identity,
      pid: 100 + row.id,
      turnEpoch: 1,
    });
    await appendDreamLifecycle(db, row.id, {
      type: "AgentLifecycleStateChanged",
      ...identity,
      state: "idle",
      turnEpoch: 1,
      runtimeObservedAt: s.idleSince.toISOString(),
    });
    await db
      .update(agents)
      .set({
        sessionId: `session-${String(row.id)}`,
        promptSnapshot: loop.promptSnapshot,
        promptSnapshotFingerprint: loop.promptSnapshotFingerprint,
      })
      .where(eq(agents.id, row.id));
    return dreamAgent(db, row.id);
  }

  /**
   * Runtime evidence for one turn: Working, then Idle. A review turn starts
   * from the delivered memory review prompt, so its Working carries that
   * delivery's correlation id.
   */
  async function runtimeTurn(runtimeId: string, id: number, startsReview = false) {
    const agent = await dreamAgent(db, id);
    const [review] = startsReview
      ? await db
          .select()
          .from(pendingAgentInputs)
          .where(
            and(
              eq(pendingAgentInputs.targetAgentId, id),
              eq(pendingAgentInputs.kind, "memory_review"),
            ),
          )
      : [];
    if (startsReview && !review?.deliveryAttemptId) throw new Error("review prompt was not sent");
    const identity = {
      agentId: String(id),
      executionGeneration: agent.executionGeneration,
      spawnIncarnationId: agent.turnIncarnationId,
    };
    const turnEpoch = agent.turnEpoch + 1;
    for (const newState of ["working", "idle"] as const) {
      await signal(runtimeId, {
        type: "AgentStateChanged",
        ...identity,
        state: { newState },
        turnEpoch,
        ...(newState === "working" && review?.deliveryAttemptId
          ? { startedDeliveryId: review.deliveryAttemptId }
          : {}),
      });
    }
  }

  async function runtimeExit(runtimeId: string, id: number) {
    const agent = await dreamAgent(db, id);
    await signal(runtimeId, {
      type: "AgentExited",
      agentId: String(id),
      executionGeneration: agent.executionGeneration,
      spawnIncarnationId: agent.turnIncarnationId,
      exitCode: 0,
      signal: null,
      exitReason: "stopped",
    });
  }

  async function closeSuccessfully(s: Fixture) {
    const open = await resolveTaskState(db, s.taskId);
    if (!open) throw new Error("open state missing");
    await claimTaskCloseTransition(db, s.taskId, {
      status: "completed",
      cause: "user",
      commandId: `browser:close:${s.taskId}`,
      ingress: "browser",
      expectedRevision: open.revision,
      eagerDevNotification: false,
    });
    await flushBackgroundWork();
  }

  /**
   * Run the closure's terminal effects, then report the exits the runtime sends
   * for every process those StopAgents ended.
   */
  async function runCleanups(s: Fixture, liveIds: readonly number[]) {
    await runEffectSweep(db, { lane: "runtime", kinds: ["runtime_stop", "worktree_cleanup"] });
    await runEffectSweep(db, { kinds: ["runtime_stop", "worktree_cleanup", "db_repair"] });
    for (const id of liveIds) await runtimeExit(s.runtimeId, id);
    await flushBackgroundWork();
  }

  async function spawnOwners(agentId: number) {
    return db
      .select()
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.agentId, String(agentId)),
          inArray(taskEffects.effectKind, ["agent_spawn_request", "runtime_spawn", "runtime_wake"]),
        ),
      );
  }

  async function systemInputs(taskId: string, kind: string) {
    return (await db.select().from(events).where(eq(events.taskId, taskId))).filter(
      (e) => e.payload.type === "SystemInput" && e.payload.kind === kind,
    );
  }

  const nudgeText = (event: typeof events.$inferSelect | undefined) =>
    (event?.payload as { text?: string } | undefined)?.text ?? "";

  describe("a stopped worker stays stopped across close, reopen and reconnect", () => {
    it("does not respawn or nudge about the stopped worker, and a new todo still revives it", async () => {
      const s = await seedIdleDreamTask(db);
      if (!s.worker) throw new Error("missing worker");
      const stopped = s.worker;
      const control = await seedLiveWorker(s, "worker_2", 2);
      await seedVerifiedGitAgents(db, s, [s.coordinator.id, stopped.id, control.id]);
      verifyFixtureCheckout();

      // Cycle 1: the coordinator stops the worker, it dreams, then exits.
      expect((await mcpStopAgent(db, buildMcpSession(s, "coordinator"), stopped.wireName)).ok).toBe(
        true,
      );
      await flushBackgroundWork();
      expect((await dreamAgent(db, stopped.id)).dreamingRequestedAt).not.toBeNull();
      await dispatchPendingInputsForAgent(db, stopped.id);
      await runtimeTurn(s.runtimeId, stopped.id, true);
      await flushBackgroundWork();
      const dreamed = await dreamAgent(db, stopped.id);
      expect(dreamed.dreamingRequestedAt).toBeNull();
      expect(dreamed.lastDreamCompletedAt).not.toBeNull();
      expect(dreamed.shutdownRequestedAt).not.toBeNull();
      await runtimeExit(s.runtimeId, stopped.id);
      const shutdownAt = (await dreamAgent(db, stopped.id)).shutdownRequestedAt;
      expect(await dreamAgent(db, stopped.id)).toMatchObject({ state: "unknown", pid: null });

      // Merge-close and its terminal worktree cleanup.
      await closeSuccessfully(s);
      await runCleanups(s, [s.coordinator.id, control.id]);
      const cleanups = (await db.select().from(taskEffects)).filter(
        (e) => e.effectKind === "worktree_cleanup",
      );
      expect(cleanups.length).toBeGreaterThan(0);
      expect(cleanups.every((e) => e.state === "succeeded")).toBe(true);
      expect(await dreamAgent(db, stopped.id)).toMatchObject({
        state: "unknown",
        worktreePath: "",
        shutdownRequestedAt: shutdownAt,
      });
      expect((await dreamAgent(db, control.id)).shutdownRequestedAt).toBeNull();

      // Follow-up reopen, then the runtime reconnects.
      const coordinator = await dreamAgent(db, s.coordinator.id);
      await expect(
        reopenCompletedTaskForAgent(db, s.taskId, coordinator, {
          userId: s.userId,
          source: "user",
        }),
      ).resolves.toMatchObject({ reopened: true });
      expect(await resolveTaskState(db, s.taskId)).toMatchObject({ phase: "execute", cycle: 2 });
      await resumeInterruptedAgents(db, s.runtimeId, {
        authority: sessionAuthority(s.runtimeId, `test:${s.runtimeId}`, 1),
      });
      await runEffectSweep(db, { kinds: ["agent_spawn_request", "db_repair"] });
      await runEffectSweep(db, { lane: "runtime", kinds: ["runtime_spawn", "runtime_wake"] });
      await flushBackgroundWork();

      expect(await spawnOwners(stopped.id)).toHaveLength(0);
      expect(await dreamAgent(db, stopped.id)).toMatchObject({
        state: "unknown",
        pid: null,
        shutdownRequestedAt: shutdownAt,
      });
      // Positive control: the never-stopped worker is an interrupted one.
      expect((await spawnOwners(control.id)).length).toBeGreaterThan(0);

      // Bring the coordinator and the control worker up idle, the control worker
      // idle long enough for the long-idle reminder.
      await reportDreamSpawned(db, s.coordinator.id);
      await runtimeTurn(s.runtimeId, s.coordinator.id);
      await reportDreamSpawned(db, control.id);
      await runtimeTurn(s.runtimeId, control.id);
      // Age the control worker's runtime idle evidence past the long-idle threshold.
      await db
        .update(events)
        .set({ createdAt: new Date(Date.now() - 12 * 60_000) })
        .where(
          and(
            eq(events.agentId, control.id),
            eq(events.eventType, "AgentStateChanged"),
            eq(events.source, "runtime"),
          ),
        );
      await flushBackgroundWork();

      const idle = await listIdleTaskWorkers(db, {
        taskId: s.taskId,
        coordinatorAgentId: s.coordinator.id,
      });
      expect(idle.map((w) => w.id)).toEqual([control.id]);

      expect(await maybeFireLongIdleWorkersNudge(db, s.taskId, new Date())).toBe(true);
      const [longIdle] = await systemInputs(s.taskId, "long_idle_workers_nudge");
      expect(nudgeText(longIdle)).toContain(`\`${control.wireName}\``);
      expect(nudgeText(longIdle)).not.toContain(`\`${stopped.wireName}\``);

      await seedSubmittedResultV2(db, s.taskId);
      expect(
        await maybeFireWorkersIdleUnstoppedNudge(
          db,
          s.taskId,
          await dreamAgent(db, s.coordinator.id),
          1,
        ),
      ).toBe(true);
      const [review] = await systemInputs(s.taskId, "workers_idle_unstopped_nudge");
      expect(nudgeText(review)).toContain("1 worker is idle and was never stopped");
      expect(nudgeText(review)).toContain(`\`${control.wireName}\``);
      expect(nudgeText(review)).not.toContain(`\`${stopped.wireName}\``);
    });

    it("a new assignment still revives the stopped worker after close and reopen", async () => {
      const s = await seedIdleDreamTask(db);
      await seedVerifiedGitTaskAgents(db, s);
      verifyFixtureCheckout();
      if (!s.worker) throw new Error("missing worker");
      const stopped = s.worker;
      await mcpStopAgent(db, buildMcpSession(s, "coordinator"), stopped.wireName);
      await flushBackgroundWork();
      await runtimeTurn(s.runtimeId, stopped.id);
      await flushBackgroundWork();
      await runtimeExit(s.runtimeId, stopped.id);
      await closeSuccessfully(s);
      await runCleanups(s, [s.coordinator.id]);
      const coordinator = await dreamAgent(db, s.coordinator.id);
      await expect(
        reopenCompletedTaskForAgent(db, s.taskId, coordinator, {
          userId: s.userId,
          source: "user",
        }),
      ).resolves.toMatchObject({ reopened: true });
      expect((await dreamAgent(db, stopped.id)).shutdownRequestedAt).not.toBeNull();

      await mcpAssign(db, buildMcpSession(s, "coordinator"), {
        agent_id: stopped.wireName,
        content: "one more pass",
      });
      await flushBackgroundWork();

      expect(await dreamAgent(db, stopped.id)).toMatchObject({
        shutdownRequestedAt: null,
        dreamingRequestedAt: null,
        dreamingQueuedAt: null,
      });
      expect((await spawnOwners(stopped.id)).length).toBeGreaterThan(0);
    });
  });

  describe("a queued stop survives an exit that commits before cleanup's final write", () => {
    async function queuedStopFixture() {
      const s = await seedIdleDreamTask(db);
      if (!s.worker) throw new Error("missing worker");
      const dreamer = await seedLiveWorker(s, "worker_2", 2);
      await mcpStopAgent(db, buildMcpSession(s, "coordinator"), dreamer.wireName);
      await mcpStopAgent(db, buildMcpSession(s, "coordinator"), s.worker.wireName);
      await flushBackgroundWork();
      const queued = await dreamAgent(db, s.worker.id);
      expect((await dreamAgent(db, dreamer.id)).dreamingRequestedAt).not.toBeNull();
      expect(queued).toMatchObject({ shutdownRequestedAt: null, dreamingRequestedAt: null });
      expect(queued.dreamingQueuedAt).not.toBeNull();
      expect(queued.pid).not.toBeNull();

      // The runtime reports the exit before StopAgent's acknowledgement returns.
      let exited = false;
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        const command = args[1];
        if (command.type === "StopAgent" && command.agentId === String(queued.id) && !exited) {
          exited = true;
          await runSendBoundary(args);
          args[5] = undefined;
          args[6] = undefined;
          await runtimeExit(s.runtimeId, queued.id);
          expect((await dreamAgent(db, queued.id)).pid).toBeNull();
        }
        return acceptRuntimeCommand(...args);
      });
      return { s, queued, wasExited: () => exited };
    }

    it.each(["worktree_cleanup effect", "eager cleanupTaskWorktrees"] as const)(
      "%s keeps the queued stop as the shutdown marker",
      async (path) => {
        const { s, queued, wasExited } = await queuedStopFixture();
        if (path === "worktree_cleanup effect") {
          await closeSuccessfully(s);
          await runCleanups(s, [s.coordinator.id]);
        } else {
          await cleanupTaskWorktrees(db, s.taskId, null);
        }

        expect(wasExited()).toBe(true);
        expect(await dreamAgent(db, queued.id)).toMatchObject({
          state: "unknown",
          pid: null,
          worktreePath: "",
          shutdownRequestedAt: queued.dreamingQueuedAt,
          dreamingQueuedAt: null,
          dreamingRequestedAt: null,
        });
      },
    );
  });

  describe("a worker stopped mid-turn reviews its memories before it stops", () => {
    const stopCommands = (id: number) =>
      vi
        .mocked(sendRuntimeCommand)
        .mock.calls.filter(
          ([, command]) => command.type === "StopAgent" && command.agentId === String(id),
        );
    const reviewRows = (id: number) =>
      db
        .select()
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.targetAgentId, id),
            eq(pendingAgentInputs.kind, "memory_review"),
          ),
        );

    async function queueNextDream() {
      const s = await seedIdleDreamTask(db);
      if (!s.worker) throw new Error("missing dreaming worker");
      const sibling = await seedLiveWorker(s, "worker_2", 2);
      const worker = await dreamAgent(db, s.worker.id);
      const requestedAt = new Date();
      await db
        .update(agents)
        .set({ dreamingRequestedAt: requestedAt, shutdownRequestedAt: requestedAt })
        .where(eq(agents.id, worker.id));
      await db
        .update(agents)
        .set({ dreamingQueuedAt: requestedAt })
        .where(eq(agents.id, sibling.id));
      const signalId = crypto.randomUUID();
      const idle = identifiedRuntimeSignal({
        type: "AgentStateChanged",
        agentId: String(worker.id),
        executionGeneration: worker.executionGeneration,
        spawnIncarnationId: worker.turnIncarnationId,
        turnEpoch: worker.turnEpoch,
        state: { newState: "idle" },
      });
      const ctx = testSignalContext({
        runtimeId: s.runtimeId,
        connectionId: `test:${s.runtimeId}`,
        signalId,
        sessionAuthority: sessionAuthority(s.runtimeId, `test:${s.runtimeId}`, 1),
      });
      const read = async () => ({
        receipt: (
          await db
            .select({ result: runtimeSignalReceipts.result })
            .from(runtimeSignalReceipts)
            .where(
              and(
                eq(runtimeSignalReceipts.runtimeId, s.runtimeId),
                eq(runtimeSignalReceipts.signalId, signalId),
              ),
            )
        )[0],
        worker: await dreamAgent(db, worker.id),
        sibling: await dreamAgent(db, sibling.id),
        reservation: await reviewRows(sibling.id),
      });
      return { s, worker, idle, ctx, read };
    }

    function expectCommittedDream(
      snapshot: Awaited<ReturnType<Awaited<ReturnType<typeof queueNextDream>>["read"]>>,
    ) {
      expect(snapshot.receipt?.result).toBe("completed");
      expect(snapshot.worker).toMatchObject({
        state: "idle",
        dreamingRequestedAt: null,
      });
      expect(snapshot.worker.lastDreamCompletedAt).toBeInstanceOf(Date);
      expect(snapshot.sibling).toMatchObject({
        dreamingQueuedAt: null,
      });
      expect(snapshot.sibling.dreamingRequestedAt).toBeInstanceOf(Date);
      expect(snapshot.sibling.shutdownRequestedAt).toBeInstanceOf(Date);
      expect(snapshot.reservation).toHaveLength(1);
    }

    it("commits shutdown and claims the next dream when quiescence SQL fails", async () => {
      const f = await queueNextDream();
      const quiesce = vi
        .spyOn(reviewEngine, "handleTaskQuiescence")
        .mockImplementationOnce(async (writer) => {
          await writer.execute(sql`select 1/0`);
        });
      try {
        const outcome = await handleRuntimeSignal(f.idle, f.ctx);
        expect(outcome.ack).toBe("completed");
        await flushBackgroundWork();
        expect(quiesce).toHaveBeenCalledExactlyOnceWith(db, f.s.taskId);
        expectCommittedDream(await f.read());
        expect(stopCommands(f.worker.id)).toHaveLength(1);
      } finally {
        quiesce.mockRestore();
      }
    });

    it("commits the next dream reservation before post-commit quiescence", async () => {
      const f = await queueNextDream();
      const realQuiesce = reviewEngine.handleTaskQuiescence;
      const release = Promise.withResolvers<undefined>();
      const committed = Promise.withResolvers<undefined>();
      const quiesce = vi
        .spyOn(reviewEngine, "handleTaskQuiescence")
        .mockImplementation(async (writer, taskId, options) => {
          if (writer === db) await release.promise;
          return realQuiesce(writer, taskId, options);
        });
      const onReceiptCommitted = vi.fn(() => {
        committed.resolve(undefined);
      });
      const handling = handleRuntimeSignal(f.idle, {
        ...f.ctx,
        deferReceiptEffects: true,
        onReceiptCommitted,
      });
      const drained = Promise.allSettled([handling]);
      try {
        await Promise.race([committed.promise, handling]);
        expect(onReceiptCommitted).toHaveBeenCalledExactlyOnceWith("completed");
        expectCommittedDream(await f.read());
      } finally {
        release.resolve(undefined);
        await drained;
        quiesce.mockRestore();
      }
      const outcome = await handling;
      await outcome.effects?.();
    });

    it.each(["unsent", "sent"] as const)(
      "the running turn's Idle with the review %s does not complete the dream",
      async (delivery) => {
        const s = await seedIdleDreamTask(db);
        if (!s.worker) throw new Error("missing worker");
        const worker = await dreamAgent(db, s.worker.id);
        const identity = {
          agentId: String(worker.id),
          executionGeneration: worker.executionGeneration,
          spawnIncarnationId: worker.turnIncarnationId,
        };
        const runningTurn = worker.turnEpoch + 1;
        await signal(s.runtimeId, {
          type: "AgentStateChanged",
          ...identity,
          state: { newState: "working" },
          turnEpoch: runningTurn,
        });
        vi.mocked(sendRuntimeCommand).mockClear();

        expect(
          (await mcpStopAgent(db, buildMcpSession(s, "coordinator"), worker.wireName)).ok,
        ).toBe(true);
        await flushBackgroundWork();
        expect((await dreamAgent(db, worker.id)).dreamingRequestedAt).not.toBeNull();
        if (delivery === "sent") await dispatchPendingInputsForAgent(db, worker.id);
        const [reserved] = await reviewRows(worker.id);
        expect(reserved?.deliveryAttemptId === null).toBe(delivery === "unsent");

        // The turn that was running when stop_agent landed ends.
        await signal(s.runtimeId, {
          type: "AgentStateChanged",
          ...identity,
          state: { newState: "idle" },
          turnEpoch: runningTurn,
        });
        await flushBackgroundWork();
        expect(stopCommands(worker.id)).toHaveLength(0);
        expect(await dreamAgent(db, worker.id)).toMatchObject({
          state: "idle",
          lastDreamCompletedAt: null,
        });
        expect((await dreamAgent(db, worker.id)).dreamingRequestedAt).not.toBeNull();
        expect(await reviewRows(worker.id)).toHaveLength(1);

        // The runtime's dispatch demand drains the outbox.
        await drainPendingInputsForRuntime(db, s.runtimeId);
        await flushBackgroundWork();
        const [review] = await reviewRows(worker.id);
        if (!review?.deliveryAttemptId) throw new Error("review prompt was not sent");
        if (delivery === "sent") expect(review.deliveryAttemptId).toBe(reserved?.deliveryAttemptId);
        expect(
          vi
            .mocked(sendRuntimeCommand)
            .mock.calls.filter(
              ([, command]) =>
                command.type === "SendInput" && command.agentId === String(worker.id),
            ),
        ).toHaveLength(1);

        // The review turn starts from the delivered prompt and completes.
        await runtimeTurn(s.runtimeId, worker.id, true);
        await flushBackgroundWork();
        expect(stopCommands(worker.id)).toHaveLength(1);
        const dreamed = await dreamAgent(db, worker.id);
        expect(dreamed.dreamingRequestedAt).toBeNull();
        expect(dreamed.lastDreamCompletedAt).not.toBeNull();
        expect(await reviewRows(worker.id)).toHaveLength(0);
      },
    );
  });
});

describe("dormancy-nudge-first", () => {
  /**
   * Coordinator reminders go before the dormancy dream.
   *
   * Fixture: an idle worker, a coordinator whose process the idle timeout
   * stopped, a commit, no Result. The unsubmitted-Result nudge must reach the
   * rested coordinator, and the dormancy sweep must try both reminders before it
   * dreams anyone. The dream runs only once a reminder was ignored.
   */

  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  beforeEach(async () => {
    ({ db, pglite } = await createTestDatabase());
    vi.mocked(sendRuntimeCommand).mockClear();
    vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
    vi.mocked(authorityForRuntime).mockImplementation((id) =>
      sessionAuthority(id, `test:${id}`, 1),
    );
  });
  afterEach(async () => {
    await flushBackgroundWork();
    await destroyTestDatabase(pglite);
  });

  const MINUTE = 60_000;
  const commands = (type: string) =>
    vi
      .mocked(sendRuntimeCommand)
      .mock.calls.filter(([, c]) => c.type === type)
      .map(([, c]) => c);

  async function runEffectSweep(db: TestDb, options: Parameters<typeof runEffectStage>[1]) {
    const result = await runEffectStage(db, options);
    if (options?.kinds?.some((kind) => kind === "db_repair" || kind === "agent_spawn_request")) {
      await runEffectStage(db, { kinds: ["runtime_spawn", "runtime_wake"] });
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

  async function queued(taskId: string) {
    return db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, taskId));
  }

  /** A commit artifact on the agent's assigned branch. */
  async function seedCommit(taskId: string, agentId: number) {
    const { branchName: branch } = await dreamAgent(db, agentId);
    await db.insert(artifacts).values({
      seq: 1,
      id: ulid(),
      taskId,
      agentId,
      type: "commit",
      title: "work",
      refData: { branch, sha: ulid().toLowerCase().padEnd(40, "0"), message: "work" },
    });
  }

  /** The runtime's idle report for an agent, as long-idle reads its idle clock. */
  async function runtimeIdleEvent(taskId: string, agentId: number, createdAt = new Date()) {
    await db.insert(events).values({
      id: ulid(),
      taskId,
      agentId,
      eventType: "AgentStateChanged",
      source: "runtime",
      createdAt,
      payload: {
        type: "AgentStateChanged",
        agentId: String(agentId),
        state: { newState: "idle" },
      },
    });
  }

  /** The runtime's own state report, through the real signal handler. */
  async function signalState(id: number, state: "idle" | "working", startedDeliveryId?: string) {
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
        state: { newState: state },
        turnEpoch: agent.turnEpoch,
        ...(startedDeliveryId ? { startedDeliveryId } : {}),
      }),
      testSignalContext({
        runtimeId: agent.runtimeId,
        connectionId: `test:${agent.runtimeId}`,
        signalId: crypto.randomUUID(),
        sessionAuthority: sessionAuthority(agent.runtimeId, `test:${agent.runtimeId}`, 1),
      }),
    );
    await flushBackgroundWork();
  }

  /** Wake the rested coordinator for its queued reminder and let it read it. */
  async function wakeAndDeliver(coordinatorId: number) {
    await runEffectSweep(db, { kinds: ["agent_spawn_request", "db_repair"] });
    await flushBackgroundWork();
    await vi.waitFor(() => {
      expect(commands("SpawnAgent").length).toBeGreaterThan(0);
    });
    await reportDreamSpawned(db, coordinatorId);
    await signalState(coordinatorId, "idle");
    await dispatchPendingInputsForAgent(db, coordinatorId);
    await flushBackgroundWork();
  }

  /** The coordinator starts the turn that consumes its delivered reminder. */
  async function consumeReminder(coordinatorId: number) {
    const [row] = await db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.targetAgentId, coordinatorId));
    if (!row?.deliveryAttemptId) throw new Error("reminder was not delivered");
    await signalState(coordinatorId, "working", row.deliveryAttemptId);
  }

  /**
   * Move the task's clock back by `ms`: its events, commits and `updatedAt` all
   * age together, so repeated calls add up the way real waiting does.
   */
  async function ageHistory(taskId: string, ms: number) {
    const shift = sql`make_interval(secs => ${ms / 1000})`;
    await db
      .update(events)
      .set({ createdAt: sql`${events.createdAt} - ${shift}` })
      .where(eq(events.taskId, taskId));
    await db
      .update(artifacts)
      .set({ createdAt: sql`${artifacts.createdAt} - ${shift}` })
      .where(eq(artifacts.taskId, taskId));
    await db
      .update(tasks)
      .set({ updatedAt: sql`${tasks.updatedAt} - ${shift}` })
      .where(eq(tasks.id, taskId));
  }

  /**
   * The task has been quiet for `ms`. Sweeps run at the real clock, because a
   * dream's completion stamp is written at the real clock too.
   */
  async function quietFor(taskId: string, ms: number) {
    await db
      .update(tasks)
      .set({ updatedAt: new Date(Date.now() - ms) })
      .where(eq(tasks.id, taskId));
  }

  function deps(now: Date, overrides: Partial<DormancySweepDeps> = {}): DormancySweepDeps {
    return {
      ...dreamDormancyDeps(
        () => now,
        () => Promise.resolve(),
      ),
      ...overrides,
    };
  }

  async function sweep(taskId: string, now: Date, overrides: Partial<DormancySweepDeps> = {}) {
    const result = await runDormancySweepForTask(db, taskId, deps(now, overrides));
    if (result.phase === "dreamed") {
      for (const agentId of result.agentIds ?? []) {
        await dispatchPendingInputsForAgent(db, agentId);
        const [prompt] = await db
          .select()
          .from(pendingAgentInputs)
          .where(
            and(
              eq(pendingAgentInputs.targetAgentId, agentId),
              eq(pendingAgentInputs.kind, "memory_review"),
            ),
          );
        if (!prompt?.deliveryAttemptId) throw new Error("dream prompt was not delivered");
        await signalState(agentId, "working", prompt.deliveryAttemptId);
      }
    }
    return result;
  }

  /** Worker idle, coordinator rested by the idle timeout, one commit, no Result. */
  async function seedRestedCoordinatorTask(idleMs?: number) {
    const s = await seedIdleDreamTask(db, {}, idleMs);
    await seedVerifiedGitTaskAgents(db, s);
    verifyFixtureCheckout();
    if (!s.worker) throw new Error("missing worker");
    await seedCommit(s.taskId, s.coordinator.id);
    await restDreamAgents(db, [s.coordinator.id]);
    return { ...s, worker: s.worker };
  }

  describe("unsubmitted-Result nudge for a coordinator the idle timeout stopped", () => {
    it("fires on the frozen idle proof and wakes the coordinator to deliver it", async () => {
      const s = await seedRestedCoordinatorTask();
      const coordinator = await dreamAgent(db, s.coordinator.id);
      expect(coordinator).toMatchObject({ state: "unknown", pid: null, stopReason: "idle_ttl" });

      expect(
        await maybeFireUnsubmittedResultNudge(db, s.taskId, coordinator, "ordinary_task"),
      ).toBe(true);
      expect(await systemInputs(s.taskId, "unsubmitted_result_nudge")).toHaveLength(1);
      expect(await queued(s.taskId)).toHaveLength(1);
      await runEffectSweep(db, { kinds: ["agent_spawn_request", "db_repair"] });
      await vi.waitFor(() => {
        expect(commands("SpawnAgent")).toHaveLength(1);
      });
      expect(commands("SpawnAgent")[0]).toMatchObject({ agentId: String(s.coordinator.id) });
    });

    it("declines without the exact TTL stop that carries the idle proof", async () => {
      const s = await seedRestedCoordinatorTask();
      await db
        .update(taskEffects)
        .set({ state: "dead" })
        .where(
          and(
            eq(taskEffects.agentId, String(s.coordinator.id)),
            eq(taskEffects.effectKind, "runtime_stop"),
          ),
        );
      const coordinator = await dreamAgent(db, s.coordinator.id);
      expect(
        await maybeFireUnsubmittedResultNudge(db, s.taskId, coordinator, "ordinary_task"),
      ).toBe(false);
      expect(await systemInputs(s.taskId, "unsubmitted_result_nudge")).toHaveLength(0);
    });
  });

  describe("dormancy sweep defers to reminders", () => {
    it("quiescence fires the reminder and no dream starts before it is read", async () => {
      const s = await seedRestedCoordinatorTask();
      await handleTaskQuiescence(db, s.taskId);
      expect(await systemInputs(s.taskId, "unsubmitted_result_nudge")).toHaveLength(1);
      expect(await queued(s.taskId)).toHaveLength(1);

      const later = new Date(Date.now() + 11 * MINUTE);
      for (const at of [later, new Date(later.getTime() + MINUTE)]) {
        expect(await sweep(s.taskId, at)).toMatchObject({
          phase: "aborted",
          reason: "pending_input",
        });
      }
      expect(await systemInputs(s.taskId, "memory_review")).toHaveLength(0);
      for (const id of [s.worker.id, s.coordinator.id]) {
        expect(await dreamAgent(db, id)).toMatchObject({
          dreamingRequestedAt: null,
          lastDreamCompletedAt: null,
        });
      }
      expect(
        (await db.select().from(tasks).where(eq(tasks.id, s.taskId)))[0]?.dormancyStartedAt,
      ).toBe(null);
    });

    it("an ignored reminder still dreams and parks when the TTL outlasts the throttle", async () => {
      const s = await seedRestedCoordinatorTask();
      const ttlMs = 60 * MINUTE;

      await quietFor(s.taskId, ttlMs + MINUTE);
      expect(await sweep(s.taskId, new Date(), { ttlMs })).toMatchObject({
        phase: "aborted",
        reason: "nudge_sent",
      });
      expect(await systemInputs(s.taskId, "unsubmitted_result_nudge")).toHaveLength(1);

      // The coordinator wakes, reads it, and goes idle again with no commit.
      await wakeAndDeliver(s.coordinator.id);
      expect(commands("SendInput").some((c) => "text" in c && c.text.includes("Result"))).toBe(
        true,
      );
      await consumeReminder(s.coordinator.id);
      await signalState(s.coordinator.id, "idle");
      expect(await queued(s.taskId)).toHaveLength(0);

      // A full TTL later the 30-minute throttle has long expired.
      await ageHistory(s.taskId, ttlMs + MINUTE);
      expect(await sweep(s.taskId, new Date(), { ttlMs })).toMatchObject({
        phase: "dreamed",
        agentIds: [s.worker.id],
      });
      // The Idle that ends the dream is a quiescence signal. With the throttle
      // expired it must not reopen the reminder the sweep already decided past.
      await signalState(s.worker.id, "idle");
      expect((await dreamAgent(db, s.worker.id)).lastDreamCompletedAt).not.toBeNull();

      expect(await sweep(s.taskId, new Date(), { ttlMs })).toMatchObject({
        phase: "dreamed",
        agentIds: [s.coordinator.id],
      });
      await signalState(s.coordinator.id, "idle");
      expect((await dreamAgent(db, s.coordinator.id)).lastDreamCompletedAt).not.toBeNull();

      expect(await sweep(s.taskId, new Date(), { ttlMs })).toMatchObject({ phase: "parked" });
      expect(await systemInputs(s.taskId, "unsubmitted_result_nudge")).toHaveLength(1);
      expect(await systemInputs(s.taskId, "long_idle_workers_nudge")).toHaveLength(0);
      expect(await readTaskLifecycleState(db, s.taskId)).toMatchObject({ assessMode: "dormant" });
    });

    it("a commit after the reminder earns one more reminder instead of the dream", async () => {
      const s = await seedRestedCoordinatorTask();
      const ttlMs = 60 * MINUTE;
      await quietFor(s.taskId, ttlMs + MINUTE);
      expect(await sweep(s.taskId, new Date(), { ttlMs })).toMatchObject({ reason: "nudge_sent" });
      await wakeAndDeliver(s.coordinator.id);
      await consumeReminder(s.coordinator.id);
      // It acts on the reminder, merging a worker's commit, then goes idle.
      await seedCommit(s.taskId, s.coordinator.id);
      await signalState(s.coordinator.id, "idle");
      expect(await systemInputs(s.taskId, "unsubmitted_result_nudge")).toHaveLength(1);

      // A full TTL of quiet later, the commit is newer than the reminder.
      await ageHistory(s.taskId, ttlMs + MINUTE);
      expect(await sweep(s.taskId, new Date(), { ttlMs })).toMatchObject({
        phase: "aborted",
        reason: "nudge_sent",
      });
      expect(await systemInputs(s.taskId, "unsubmitted_result_nudge")).toHaveLength(2);
      expect(await systemInputs(s.taskId, "memory_review")).toHaveLength(0);
    });

    it("periodic long-idle passes stay quiet after an ignored reminder until the task rests", async () => {
      const s = await seedRestedCoordinatorTask();
      await runtimeIdleEvent(s.taskId, s.worker.id);
      const ttlMs = 60 * MINUTE;
      await quietFor(s.taskId, ttlMs + MINUTE);
      expect(await sweep(s.taskId, new Date(), { ttlMs })).toMatchObject({ reason: "nudge_sent" });
      await wakeAndDeliver(s.coordinator.id);
      await consumeReminder(s.coordinator.id);
      await signalState(s.coordinator.id, "idle");

      // Two scheduler passes, each past the 30-minute throttle, before the TTL.
      for (let pass = 0; pass < 2; pass++) {
        await ageHistory(s.taskId, 31 * MINUTE);
        expect(await maybeFireLongIdleWorkersNudge(db, s.taskId, new Date())).toBe(false);
        await handleTaskQuiescence(db, s.taskId);
        expect(await queued(s.taskId)).toHaveLength(0);
        if (pass === 0) {
          expect(await sweep(s.taskId, new Date(), { ttlMs })).toMatchObject({
            phase: "skipped",
            reason: "ttl_not_elapsed",
          });
        }
      }
      expect(await sweep(s.taskId, new Date(), { ttlMs })).toMatchObject({
        phase: "dreamed",
        agentIds: [s.worker.id],
      });
      expect(await systemInputs(s.taskId, "unsubmitted_result_nudge")).toHaveLength(1);
      expect(await systemInputs(s.taskId, "long_idle_workers_nudge")).toHaveLength(0);
    });

    it("a worker commit after an ignored reminder earns one long-idle reminder", async () => {
      const s = await seedRestedCoordinatorTask();
      await runtimeIdleEvent(s.taskId, s.worker.id);
      const ttlMs = 60 * MINUTE;
      await quietFor(s.taskId, ttlMs + MINUTE);
      expect(await sweep(s.taskId, new Date(), { ttlMs })).toMatchObject({ reason: "nudge_sent" });
      await wakeAndDeliver(s.coordinator.id);
      await consumeReminder(s.coordinator.id);
      await signalState(s.coordinator.id, "idle");

      await seedCommit(s.taskId, s.worker.id);
      await ageHistory(s.taskId, 31 * MINUTE);
      expect(await maybeFireLongIdleWorkersNudge(db, s.taskId, new Date())).toBe(true);
      expect(await systemInputs(s.taskId, "long_idle_workers_nudge")).toHaveLength(1);
      await db.delete(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, s.taskId));

      await ageHistory(s.taskId, 31 * MINUTE);
      expect(await maybeFireLongIdleWorkersNudge(db, s.taskId, new Date())).toBe(false);
      expect(await systemInputs(s.taskId, "long_idle_workers_nudge")).toHaveLength(1);
    });

    it("the long-idle reminder wins the tie at equal ten-minute thresholds", async () => {
      // No commit, so no Result reminder: only the idle worker is news. The
      // worker's process rested, so its idle clock is the one frozen at the stop.
      const s = await seedIdleDreamTask(db, {}, 10 * MINUTE);
      if (!s.worker) throw new Error("missing worker");
      await restDreamAgents(db, [s.worker.id]);
      const worker = await dreamAgent(db, s.worker.id);
      expect(worker).toMatchObject({ state: "unknown", pid: null, stopReason: "idle_ttl" });
      expect(await restedIdleSince(db, worker)).toEqual(s.idleSince);
      await db.update(tasks).set({ updatedAt: s.idleSince }).where(eq(tasks.id, s.taskId));
      expect(await sweep(s.taskId, s.now)).toMatchObject({
        phase: "aborted",
        reason: "nudge_sent",
      });
      expect(await systemInputs(s.taskId, "long_idle_workers_nudge")).toHaveLength(1);
      expect(await systemInputs(s.taskId, "memory_review")).toHaveLength(0);
      expect((await dreamAgent(db, s.worker.id)).dreamingRequestedAt).toBeNull();
      expect(
        (await db.select().from(tasks).where(eq(tasks.id, s.taskId)))[0]?.dormancyStartedAt,
      ).toBe(null);
    });

    it("a standard-retention goal never asks for pre-rest reminders", async () => {
      const s = await seedIdleDreamTask(db);
      await updateTaskPolicy(db, s.taskId, { kind: "goal" });
      const nudgeBeforeRest = vi.fn(() => Promise.resolve(true));
      await sweep(s.taskId, new Date(Date.now() + 11 * MINUTE), { nudgeBeforeRest });
      expect(nudgeBeforeRest).not.toHaveBeenCalled();
    });

    it("delivers long-idle only to a rested conversation coordinator and parks after it is ignored", async () => {
      const ttlMs = 60 * MINUTE;
      const s = await seedRestedCoordinatorTask(ttlMs);
      await updateTaskPolicy(db, s.taskId, { kind: "collab" });
      const coordinator = await dreamAgent(db, s.coordinator.id);
      await db
        .update(agents)
        .set({
          promptSnapshotFingerprint: promptSnapshotFingerprint("collab", coordinator.agentConfig),
        })
        .where(eq(agents.id, coordinator.id));
      await ageHistory(s.taskId, MINUTE);
      await runtimeIdleEvent(s.taskId, s.worker.id, s.idleSince);
      await db.update(tasks).set({ updatedAt: s.idleSince }).where(eq(tasks.id, s.taskId));
      await db.insert(events).values({
        id: ulid(),
        taskId: s.taskId,
        agentId: s.coordinator.id,
        eventType: "SystemInput",
        source: "system",
        createdAt: s.now,
        payload: {
          type: "SystemInput",
          kind: "unsubmitted_result_nudge",
          text: "A prior Result reminder",
        },
      });
      expect(await sweep(s.taskId, s.now, { ttlMs })).toMatchObject({ reason: "nudge_sent" });
      expect(await systemInputs(s.taskId, "long_idle_workers_nudge")).toHaveLength(1);
      expect(await systemInputs(s.taskId, "unsubmitted_result_nudge")).toHaveLength(1);

      await wakeAndDeliver(s.coordinator.id);
      const [delivered] = await queued(s.taskId);
      expect(delivered).toMatchObject({ kind: "long_idle_workers_nudge" });
      expect(delivered?.deliveryAttemptId).toEqual(expect.any(String));
      await consumeReminder(s.coordinator.id);
      await signalState(s.coordinator.id, "idle");
      expect(await queued(s.taskId)).toHaveLength(0);

      await ageHistory(s.taskId, ttlMs + MINUTE);
      expect(await maybeFireLongIdleWorkersNudge(db, s.taskId, new Date())).toBe(false);
      for (let i = 0; i < 2; i++) {
        const result = await sweep(s.taskId, new Date(), { ttlMs });
        expect(result.phase).toBe("dreamed");
        const dreamer = result.agentIds?.[0];
        if (dreamer === undefined) throw new Error("missing dreamer");
        await signalState(dreamer, "idle");
      }
      expect(await sweep(s.taskId, new Date(), { ttlMs })).toMatchObject({ phase: "parked" });
      expect(await systemInputs(s.taskId, "long_idle_workers_nudge")).toHaveLength(1);
    });

    it.each([
      { kind: "regular", dormancy: "enabled", autonomous: true },
      { kind: "regular", dormancy: "disabled", autonomous: false },
      { kind: "collab", dormancy: "enabled", autonomous: true },
      { kind: "collab", dormancy: "disabled", autonomous: false },
    ] as const)(
      "uses dormancy=$dormancy, not autonomous=$autonomous, for repeated $kind reminders",
      async ({ kind, ...axes }) => {
        const s = await seedIdleDreamTask(db);
        if (!s.worker) throw new Error("missing worker");
        const [task] = await updateTaskPolicy(db, s.taskId, { kind });
        if (!task) throw new Error("missing task");
        await updateTaskPolicy(db, s.taskId, {
          executionPolicy: { ...task.executionPolicy, ...axes },
        });
        await runtimeIdleEvent(s.taskId, s.worker.id, s.idleSince);
        expect(await maybeFireLongIdleWorkersNudge(db, s.taskId, s.now)).toBe(true);
        await consumeReminder(s.coordinator.id);
        await signalState(s.coordinator.id, "idle");
        await ageHistory(s.taskId, 31 * MINUTE);
        expect(await maybeFireLongIdleWorkersNudge(db, s.taskId, new Date())).toBe(
          axes.dormancy === "disabled",
        );
        if (axes.dormancy === "enabled") {
          await seedCommit(s.taskId, s.worker.id);
          expect(await maybeFireLongIdleWorkersNudge(db, s.taskId, new Date())).toBe(true);
        }
        expect(await systemInputs(s.taskId, "long_idle_workers_nudge")).toHaveLength(2);
      },
    );

    it("does not mistake an unknown conversation worker for an idle worker", async () => {
      const s = await seedIdleDreamTask(db);
      if (!s.worker) throw new Error("missing worker");
      await updateTaskPolicy(db, s.taskId, { kind: "collab" });
      await runtimeIdleEvent(s.taskId, s.worker.id, s.idleSince);
      await db
        .update(agents)
        .set({ state: "unknown", pid: null })
        .where(eq(agents.id, s.worker.id));
      expect(await maybeFireLongIdleWorkersNudge(db, s.taskId, s.now)).toBe(false);
      expect(await systemInputs(s.taskId, "long_idle_workers_nudge")).toHaveLength(0);
    });
  });

  it("the dream claim refuses while a reminder is queued", async () => {
    const s = await seedIdleDreamTask(db);
    const anchor = new Date();
    await db.update(tasks).set({ dormancyStartedAt: anchor }).where(eq(tasks.id, s.taskId));
    await db.insert(pendingAgentInputs).values({
      id: ulid(),
      taskId: s.taskId,
      targetAgentId: s.coordinator.id,
      payload: "reminder",
      kind: "review_notice",
    });
    const { initiateDormancyDream } = await import("@/server/engine/dormancy");
    const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
    if (!task) throw new Error("missing task");
    expect(
      await initiateDormancyDream(
        db,
        await dreamAgent(db, s.coordinator.id),
        task,
        anchor,
        deps(new Date()),
      ),
    ).toBe(false);
    expect(
      (await db.select().from(agents).where(eq(agents.id, s.coordinator.id)))[0],
    ).toMatchObject({
      dreamingRequestedAt: null,
    });
  });
});
