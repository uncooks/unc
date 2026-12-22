import { fixtureCodePin } from "../helpers/fixtures";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { pauseTaskExecution, resumeTaskExecution } from "@/server/engine/task-pause";
import { applyDormancyPark } from "@/server/task-state/seams/dormancy";
import { setTestDb } from "@/server/db/client";
import { handleRuntimeSignal } from "@/server/runtime/signals";
import { flushBackgroundWork } from "@/server/engine/background";
import {
  identifiedRuntimeSignal,
  testSignalContext,
  TEST_STREAM_EPOCH,
} from "../helpers/runtime-signal";
import { seedTaskOwners } from "../helpers/fixtures";
import { updateTaskPolicy } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { TEST_CONNECTION_ID } from "../helpers/runtime-signal";
import { dispatchPendingInputsForAgent } from "@/server/engine/delivery";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { ulid } from "ulid";
import {
  agents,
  events,
  taskStates,
  runtimeSignalReceipts,
  pendingAgentInputs,
  runtimes,
  taskDormantEpisodeOwners,
  taskEffects,
  tasks,
} from "@/server/db/schema";
import { initiateCoordinatorDreaming } from "@/server/engine/lifecycle";
import { initiateDormancyDream, runDormancySweepForTask } from "@/server/engine/dormancy";
import {
  ensureAgentRunningForPendingInput,
  recoverDormantConversationWake,
} from "@/server/engine/dormancy-wake";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { resolveTaskState } from "@/server/task-state/resolve";
import { loadTaskLifecycleReplay } from "@/server/lifecycle/projector";
import { dreamDormancyDeps, seedDreamReview } from "../helpers/dream-review";
import {
  createPostgresTestEnv,
  gateBeforeCommit,
  describePostgres,
  type PostgresTestEnv,
  type PostgresSession,
} from "../helpers/postgres";

const hook = vi.hoisted(() => ({ pauseNext: undefined as (() => Promise<void>) | undefined }));
vi.mock("@/server/engine/memory/dream-metrics", async (original) => {
  const actual = await original<typeof import("@/server/engine/memory/dream-metrics")>();
  return {
    ...actual,
    loadGardeningCandidates: async (...args: Parameters<typeof actual.loadGardeningCandidates>) => {
      const pause = hook.pauseNext;
      hook.pauseNext = undefined;
      const result = await actual.loadGardeningCandidates(...args);
      await pause?.();
      return result;
    },
  };
});
vi.mock("@/server/runtime/connection", async (original) => ({
  ...(await original<typeof import("@/server/runtime/connection")>()),
  isRuntimeConnected: vi.fn(() => true),
  runtimeHasCapability: vi.fn(() => true),
  authorityForRuntime: vi.fn((id: string) => sessionAuthority(id, TEST_CONNECTION_ID, 0)),
}));
vi.mock("@/server/runtime/commands", async (original) => {
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  return {
    ...(await original<typeof import("@/server/runtime/commands")>()),
    sendRuntimeCommand: checkedRuntimeCommandMock(
      async (
        ...args: Parameters<typeof import("@/server/runtime/commands").sendRuntimeCommand>
      ) => {
        const { acceptRuntimeCommand } = await import("../helpers/runtime-command-mocks");
        return acceptRuntimeCommand(...args);
      },
    ),
  };
});

function latch() {
  let release: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

describePostgres("review and dormancy dream claims", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;
  let first: PostgresSession;
  let second: PostgresSession;
  let blocker: PostgresSession;
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "review_dream", schema: { kind: "app" } });
    seeder = await env.session("seeder");
    first = await env.session("first");
    second = await env.session("second");
    blocker = await env.session("blocker");
  }, 180_000);
  afterAll(async () => {
    await flushBackgroundWork();
    setTestDb(null);
    await env.destroy();
  });
  beforeEach(() => {
    setTestDb(seeder.db);
    vi.mocked(sendRuntimeCommand).mockClear();
    hook.pauseNext = undefined;
  });

  it.each(["pause_first", "park_first"] as const)(
    "the final park and user pause serialize in %s order",
    async (order) => {
      const f = await seedDreamReview(seeder.db);
      const now = new Date();
      await seeder.db.update(tasks).set({ dormancyStartedAt: now }).where(eq(tasks.id, f.taskId));
      const parkInput = { taskId: f.taskId, now, anchor: now, agents: [f.coordinator] };
      const gate = gateBeforeCommit(order === "pause_first" ? second : first);
      let pause: ReturnType<typeof pauseTaskExecution>;
      let park: ReturnType<typeof applyDormancyPark>;
      if (order === "pause_first") {
        pause = pauseTaskExecution(gate.db, {
          taskId: f.taskId,
          userId: f.userId,
          commandId: ulid(),
        });
        const pauseDrained = Promise.allSettled([pause]);
        try {
          await gate.entered;
          park = applyDormancyPark(first.db, parkInput);
          const parkDrained = Promise.allSettled([park]);
          try {
            expect(await env.waitUntilBlocked(first, { operation: park })).toContain(second.pid);
          } finally {
            gate.release();
            await parkDrained;
          }
        } finally {
          gate.release();
          await pauseDrained;
        }
      } else {
        park = applyDormancyPark(gate.db, parkInput);
        const parkDrained = Promise.allSettled([park]);
        try {
          await gate.entered;
          pause = pauseTaskExecution(second.db, {
            taskId: f.taskId,
            userId: f.userId,
            commandId: ulid(),
          });
          const pauseDrained = Promise.allSettled([pause]);
          try {
            expect(await env.waitUntilBlocked(second, { operation: pause })).toContain(first.pid);
          } finally {
            gate.release();
            await pauseDrained;
          }
        } finally {
          gate.release();
          await parkDrained;
        }
      }
      await pause;
      expect((await park).parked).toBe(order === "park_first");
      const [state] = await seeder.db
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, f.taskId));
      expect(state?.pausedAt).not.toBeNull();
      expect(state).toMatchObject({
        phase: "assess",
        assessMode: order === "park_first" ? "dormant" : "deliverable",
      });
      const dormant = await seeder.db
        .select()
        .from(taskDormantEpisodeOwners)
        .where(eq(taskDormantEpisodeOwners.taskId, f.taskId));
      expect(dormant).toHaveLength(order === "park_first" ? 1 : 0);
      expect(
        await seeder.db
          .select()
          .from(events)
          .where(and(eq(events.taskId, f.taskId), eq(events.eventType, "TaskBecameDormant"))),
      ).toHaveLength(order === "park_first" ? 1 : 0);
      if (order === "pause_first") {
        await resumeTaskExecution(second.db, {
          taskId: f.taskId,
          userId: f.userId,
          commandId: ulid(),
        });
        const [fresh] = await seeder.db
          .select()
          .from(agents)
          .where(eq(agents.id, f.coordinator.id));
        if (!fresh) throw new Error("missing resumed park candidate");
        await expect(
          applyDormancyPark(first.db, { ...parkInput, agents: [fresh] }),
        ).resolves.toMatchObject({ parked: true });
      }
      expect(
        vi
          .mocked(sendRuntimeCommand)
          .mock.calls.filter(
            (args) => args[1].type === "SpawnAgent" || args[1].type === "SendInput",
          ),
      ).toEqual([]);
    },
  );

  it.each(["dream", "park"] as const)(
    "a pid-null teammate's retry commits while the final %s waits for the task lock",
    async (operation) => {
      const f = await seedDreamReview(seeder.db, { workerState: "errored" });
      const worker = f.worker;
      if (!worker) throw new Error("missing teammate");
      const now = new Date(Date.now() + 20 * 60 * 1000);
      const [snapshot] = await seeder.db
        .update(tasks)
        .set({ dormancyStartedAt: now })
        .where(eq(tasks.id, f.taskId))
        .returning();
      if (!snapshot) throw new Error("missing task snapshot");
      const deps = dreamDormancyDeps(
        () => now,
        () => Promise.resolve(),
      );
      const gate = gateBeforeCommit(second);
      const mark = gate.db.transaction(async (tx) => {
        await tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.id, f.taskId))
          .for(TASK_ROW_LOCK);
        await tx
          .update(agents)
          .set({ retryNotBefore: now, retryReason: "quota_exceeded" })
          .where(eq(agents.id, worker.id));
      });
      const markDrained = Promise.allSettled([mark]);

      const attempt = async () => {
        if (operation === "dream")
          return initiateDormancyDream(first.db, f.coordinator, snapshot, now, deps);
        const park = await applyDormancyPark(first.db, {
          taskId: f.taskId,
          now,
          anchor: now,
          agents: [f.coordinator],
        });
        return park.parked;
      };

      try {
        await Promise.race([gate.entered, mark]);
        const rest = attempt();
        const restDrained = Promise.allSettled([rest]);
        try {
          expect(await env.waitUntilBlocked(first, { operation: rest })).toContain(second.pid);
        } finally {
          gate.release();
          await restDrained;
        }
        await mark;
        await expect(rest).resolves.toBe(false);
      } finally {
        gate.release();
        await markDrained;
      }

      const [owner] = await seeder.db.select().from(agents).where(eq(agents.id, worker.id));
      expect(owner).toMatchObject({ pid: null, state: "errored", retryNotBefore: now });
      const [coordinator] = await seeder.db
        .select()
        .from(agents)
        .where(eq(agents.id, f.coordinator.id));
      expect(coordinator?.dreamingRequestedAt).toBeNull();
      const transcript = await seeder.db.select().from(events).where(eq(events.taskId, f.taskId));
      expect(
        transcript.filter(
          ({ payload }) =>
            payload.type === "TaskBecameDormant" ||
            (payload.type === "SystemInput" && payload.kind === "memory_review"),
        ),
      ).toEqual([]);
    },
  );

  it("a pause committed at final dormant wake keeps the exact owning input and dormant episode", async () => {
    const f = await seedDreamReview(seeder.db);
    const anchor = new Date();
    await seeder.db.update(tasks).set({ dormancyStartedAt: anchor }).where(eq(tasks.id, f.taskId));
    await expect(
      applyDormancyPark(seeder.db, {
        taskId: f.taskId,
        now: anchor,
        anchor,
        agents: [f.coordinator],
      }),
    ).resolves.toMatchObject({ parked: true });
    const episodes = await seeder.db
      .select()
      .from(taskDormantEpisodeOwners)
      .where(eq(taskDormantEpisodeOwners.taskId, f.taskId));
    const pendingInputId = ulid();
    await seeder.db.insert(pendingAgentInputs).values({
      id: pendingInputId,
      taskId: f.taskId,
      targetAgentId: f.coordinator.id,
      kind: "user_chat",
      payload: "retained dormant owning input",
    });
    const [before] = await seeder.db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.id, pendingInputId));
    const gate = gateBeforeCommit(second);
    const pause = pauseTaskExecution(gate.db, {
      taskId: f.taskId,
      userId: f.userId,
      commandId: ulid(),
    });
    const pauseDrained = Promise.allSettled([pause]);
    let wake: ReturnType<typeof ensureAgentRunningForPendingInput> | undefined;
    let drained: Promise<object> | undefined;
    try {
      await gate.entered;
      wake = ensureAgentRunningForPendingInput(first.db, pendingInputId);
      drained = Promise.allSettled([wake]);
      expect(await env.waitUntilBlocked(first, { operation: wake })).toContain(second.pid);
    } finally {
      gate.release();
      await pauseDrained;
      await drained;
    }
    await pause;
    await expect(wake).resolves.toMatchObject({ resumed: false, verdict: "deferred" });
    expect(
      (
        await seeder.db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.id, pendingInputId))
      )[0],
    ).toEqual(before);
    expect(
      await seeder.db
        .select()
        .from(taskDormantEpisodeOwners)
        .where(eq(taskDormantEpisodeOwners.taskId, f.taskId)),
    ).toEqual(episodes);
    await expect(resolveTaskState(seeder.db, f.taskId)).resolves.toMatchObject({
      phase: "assess",
      assessMode: "dormant",
    });
    expect(
      await seeder.db
        .select()
        .from(events)
        .where(and(eq(events.taskId, f.taskId), eq(events.eventType, "TaskResumed"))),
    ).toEqual([]);
    expect(
      vi
        .mocked(sendRuntimeCommand)
        .mock.calls.filter((args) => args[1].type === "SpawnAgent" || args[1].type === "SendInput"),
    ).toEqual([]);
  });

  it("a dream prepared before pause cannot claim or nudge the paused review", async () => {
    const f = await seedDreamReview(seeder.db);
    const entered = latch();
    const release = latch();
    hook.pauseNext = async () => {
      entered.release();
      await release.promise;
    };
    const dream = initiateCoordinatorDreaming(first.db, f.coordinator);
    const dreamDrained = Promise.allSettled([dream]);
    const gate = gateBeforeCommit(second);
    let pause: ReturnType<typeof pauseTaskExecution> | undefined;
    let pauseDrained: Promise<object> | undefined;
    try {
      await Promise.race([
        entered.promise,
        dream.then(() => {
          throw new Error("dream did not reach preparation barrier");
        }),
      ]);
      pause = pauseTaskExecution(gate.db, {
        taskId: f.taskId,
        userId: f.userId,
        commandId: ulid(),
      });
      pauseDrained = Promise.allSettled([pause]);
      await gate.entered;
      release.release();
      expect(await env.waitUntilBlocked(first, { operation: dream })).toContain(second.pid);
    } finally {
      gate.release();
      release.release();
      await pauseDrained;
      await dreamDrained;
    }
    await pause;
    await expect(dream).resolves.toBeUndefined();
    const [agent] = await seeder.db.select().from(agents).where(eq(agents.id, f.coordinator.id));
    expect(agent?.dreamingRequestedAt).toBeNull();
    expect(
      await seeder.db
        .select()
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.taskId, f.taskId),
            eq(pendingAgentInputs.kind, "memory_review"),
          ),
        ),
    ).toEqual([]);
    await expect(resolveTaskState(seeder.db, f.taskId)).resolves.toMatchObject({
      phase: "assess",
      assessMode: "deliverable",
    });
    expect(
      vi
        .mocked(sendRuntimeCommand)
        .mock.calls.filter((args) => args[1].type === "SendInput" || args[1].type === "SpawnAgent"),
    ).toEqual([]);
  });

  it.each([false, true])(
    "late Idle remains readable but cannot quiesce paused review; outstanding dream=%s",
    async (dreaming) => {
      const f = await seedDreamReview(seeder.db);
      if (dreaming) await initiateCoordinatorDreaming(seeder.db, f.coordinator);
      const pendingBefore = await seeder.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, f.taskId));
      const gate = gateBeforeCommit(second);
      const pause = pauseTaskExecution(gate.db, {
        taskId: f.taskId,
        userId: f.userId,
        commandId: ulid(),
      });
      const pauseDrained = Promise.allSettled([pause]);
      const callbacks: (() => Promise<void>)[] = [];
      const signalId = crypto.randomUUID();
      setTestDb(first.db);
      let signal: ReturnType<typeof handleRuntimeSignal> | undefined;
      let drained: Promise<object> | undefined;
      try {
        await gate.entered;
        signal = handleRuntimeSignal(
          identifiedRuntimeSignal({
            type: "AgentStateChanged",
            agentId: String(f.coordinator.id),
            executionGeneration: f.coordinator.executionGeneration,
            spawnIncarnationId: f.coordinator.turnIncarnationId,
            turnEpoch: f.coordinator.turnEpoch,
            state: { newState: "idle" },
            streamEpoch: TEST_STREAM_EPOCH,
            stateSequence: 1,
          }),
          testSignalContext({
            runtimeId: f.runtimeId,
            connectionId: TEST_CONNECTION_ID,
            signalId,
            sessionAuthority: sessionAuthority(f.runtimeId, TEST_CONNECTION_ID, 0),
            scheduleBackground: (work) => {
              callbacks.push(work);
            },
          }),
        );
        drained = Promise.allSettled([signal]);
        expect(await env.waitUntilBlocked(first, { operation: signal })).toContain(second.pid);
      } finally {
        gate.release();
        await pauseDrained;
        await drained;
      }
      await pause;
      await signal;
      for (const callback of callbacks) await callback();
      await flushBackgroundWork();
      const [state] = await seeder.db
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, f.taskId));
      expect(state).toMatchObject({ phase: "assess", assessMode: "deliverable" });
      expect(state?.pausedAt).not.toBeNull();
      expect(
        await seeder.db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.taskId, f.taskId)),
      ).toEqual(pendingBefore);
      const [receipt] = await seeder.db
        .select()
        .from(runtimeSignalReceipts)
        .where(
          and(
            eq(runtimeSignalReceipts.runtimeId, f.runtimeId),
            eq(runtimeSignalReceipts.signalId, signalId),
          ),
        );
      expect(receipt?.result).toBe("completed");
      const newInputs = await seeder.db
        .select()
        .from(events)
        .where(and(eq(events.taskId, f.taskId), eq(events.eventType, "SystemInput")));
      expect(newInputs).toHaveLength(dreaming ? 1 : 0);
      expect(
        vi
          .mocked(sendRuntimeCommand)
          .mock.calls.filter(
            (args) => args[1].type === "SpawnAgent" || args[1].type === "SendInput",
          ),
      ).toEqual([]);
    },
  );

  it.each(["review", "dormancy"] as const)(
    "allows only one prompt when %s races a dormancy sweep",
    async (path) => {
      const fixture = await seedDreamReview(seeder.db);
      const now = new Date(Date.now() + 20 * 60 * 1000);
      await seeder.db
        .update(tasks)
        .set({ dormancyStartedAt: now })
        .where(eq(tasks.id, fixture.taskId));
      const sendDream = vi.fn(() => Promise.resolve(undefined));
      const deps = dreamDormancyDeps(() => now, sendDream);
      await blocker.query("BEGIN");
      await blocker.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [fixture.taskId]);
      const a =
        path === "review"
          ? initiateCoordinatorDreaming(first.db, fixture.coordinator)
          : runDormancySweepForTask(first.db, fixture.taskId, deps);
      const b = runDormancySweepForTask(second.db, fixture.taskId, deps);
      try {
        await env.waitUntilBlockedBy([first, second], blocker);
      } finally {
        await blocker.query("COMMIT");
      }
      await Promise.all([a, b]);
      await expect(dispatchPendingInputsForAgent(first.db, fixture.coordinator.id)).resolves.toBe(
        "sent",
      );
      expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
      expect(
        await env.readCommitted(
          "SELECT id FROM events WHERE task_id = $1 AND event_type = 'SystemInput' AND payload->>'kind' = 'memory_review'",
          [fixture.taskId],
        ),
      ).toHaveLength(1);
      expect(
        await env.readCommitted(
          "SELECT id FROM pending_agent_inputs WHERE task_id = $1 AND kind = 'memory_review'",
          [fixture.taskId],
        ),
      ).toHaveLength(1);
      await runDormancySweepForTask(first.db, fixture.taskId, deps);
      expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
      expect(
        await env.readCommitted(
          "SELECT id FROM events WHERE task_id = $1 AND event_type = 'SystemInput' AND payload->>'kind' = 'memory_review'",
          [fixture.taskId],
        ),
      ).toHaveLength(1);
    },
  );

  it.each(["review", "dormancy", "conversation"] as const)(
    "declines a delayed %s claim after another caller's dream completes",
    async (path) => {
      const fixture = await seedDreamReview(seeder.db);
      if (path === "conversation") {
        await updateTaskPolicy(seeder.db, fixture.taskId, { kind: "collab" });
      }
      const now = new Date(Date.now() + 20 * 60 * 1000);
      await seeder.db
        .update(tasks)
        .set({ dormancyStartedAt: now })
        .where(eq(tasks.id, fixture.taskId));
      const sendDream = vi.fn(() => Promise.resolve(undefined));
      const deps = dreamDormancyDeps(() => now, sendDream);
      const entered = latch();
      const resume = latch();
      hook.pauseNext = async () => {
        entered.release();
        await resume.promise;
      };
      const delayed =
        path === "review"
          ? initiateCoordinatorDreaming(first.db, fixture.coordinator)
          : runDormancySweepForTask(first.db, fixture.taskId, deps);
      await entered.promise;
      try {
        expect(await runDormancySweepForTask(second.db, fixture.taskId, deps)).toMatchObject({
          phase: "dreamed",
        });
        await expect(
          dispatchPendingInputsForAgent(second.db, fixture.coordinator.id),
        ).resolves.toBe("sent");
        // Commit the completion marker while the first caller holds its pre-completion snapshot.
        await second.db
          .update(agents)
          .set({ dreamingRequestedAt: null, lastDreamCompletedAt: now })
          .where(eq(agents.id, fixture.coordinator.id));
      } finally {
        resume.release();
      }
      await delayed;
      expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
      expect(
        await env.readCommitted(
          "SELECT id FROM pending_agent_inputs WHERE task_id = $1 AND kind = 'memory_review'",
          [fixture.taskId],
        ),
      ).toHaveLength(1);
      expect(
        await env.readCommitted(
          "SELECT id FROM events WHERE task_id = $1 AND event_type = 'SystemInput' AND payload->>'kind' = 'memory_review'",
          [fixture.taskId],
        ),
      ).toHaveLength(1);
    },
  );

  it("settles a coordinator notice reparented after its deferred wake commits", async () => {
    const childTaskId = ulid();
    const fixture = await seedDreamReview(seeder.db, {
      beforeResult: async (scaffold) => {
        await createTaskWithLifecycle(seeder.db, {
          task: withTaskExecutionPolicy({
            id: childTaskId,
            projectId: scaffold.projectId,
            ...(await fixtureCodePin(seeder.db, scaffold.projectId)),
            number: 20_001,
            kind: "regular",
            workflowId: scaffold.workflowId,
            slug: `child-${childTaskId.slice(-20)}`,
            title: "Deferred child",
            content: "Child result",
            createdBy: scaffold.userId,
            deliveryCode: "required",
            resultRequirement: "required",
            goalTaskId: scaffold.taskId,
            parentTaskId: scaffold.taskId,
            relatedTaskId: scaffold.taskId,
          }),
          commandId: `test:reparented-child:${childTaskId}`,
          ingress: "browser",
          receipt: { scope: "project", scopeId: scaffold.projectId },
        });
        // A dormant goal has no live children; its child notice reports a closed child.
        await installLegacyTaskStatusPreset(seeder.db, childTaskId, "failed");
      },
    });
    const now = new Date(Date.now() + 20 * 60 * 1000);
    await updateTaskPolicy(seeder.db, fixture.taskId, { kind: "goal", dormancyStartedAt: now });
    await seeder.db
      .update(agents)
      .set({ lastDreamCompletedAt: now })
      .where(eq(agents.id, fixture.coordinator.id));
    const parked = await runDormancySweepForTask(
      seeder.db,
      fixture.taskId,
      dreamDormancyDeps(
        () => now,
        () => Promise.resolve(),
      ),
    );
    expect(parked).toMatchObject({ phase: "parked" });
    const [episode] = await seeder.db
      .select()
      .from(taskDormantEpisodeOwners)
      .where(eq(taskDormantEpisodeOwners.taskId, fixture.taskId));
    if (!episode) throw new Error("dormant episode missing");

    await seedTaskOwners(seeder.db);
    const owner = (await loadTaskLifecycleReplay(seeder.db, childTaskId)).state.terminalOwner;
    if (!owner) throw new Error("closed child has no terminal owner");
    const pendingInputId = ulid();
    await seeder.db.insert(pendingAgentInputs).values({
      id: pendingInputId,
      taskId: fixture.taskId,
      targetAgentId: fixture.coordinator.id,
      payload: "child failed",
      kind: "child_status_notice",
      sourceChildTaskId: childTaskId,
      refId: `child-status:${childTaskId}:closed:${owner.eventId}`,
    });
    // With no connected runtime the wake stays deferred past its admission.
    const [task] = await seeder.db
      .select({ runtimeId: tasks.runtimeId })
      .from(tasks)
      .where(eq(tasks.id, fixture.taskId));
    const runtimeStatus = (status: "connected" | "disconnected") =>
      seeder.db
        .update(runtimes)
        .set({ status })
        .where(eq(runtimes.id, task?.runtimeId ?? ""));
    await runtimeStatus("disconnected");
    await expect(
      ensureAgentRunningForPendingInput(seeder.db, pendingInputId),
    ).resolves.toMatchObject({ verdict: "deferred" });
    await runtimeStatus("connected");

    await updateTaskPolicy(seeder.db, childTaskId, { goalTaskId: null, relatedTaskId: null });
    await seeder.db
      .update(taskEffects)
      .set({ state: "succeeded" })
      .where(
        and(eq(taskEffects.taskId, fixture.taskId), eq(taskEffects.effectKind, "runtime_stop")),
      );
    await seeder.db
      .update(agents)
      .set({ state: "errored", pid: null })
      .where(eq(agents.id, fixture.coordinator.id));
    const [repair] = await seeder.db
      .select({ payload: taskEffects.payload })
      .from(taskEffects)
      .where(and(eq(taskEffects.taskId, fixture.taskId), eq(taskEffects.effectKind, "db_repair")));
    const repairKey =
      typeof repair?.payload === "object" &&
      repair.payload !== null &&
      "repairKey" in repair.payload &&
      typeof repair.payload.repairKey === "string"
        ? repair.payload.repairKey
        : null;
    if (repairKey === null) throw new Error("conversation wake repair missing");

    await expect(
      recoverDormantConversationWake(seeder.db, {
        taskId: fixture.taskId,
        targetAgentId: fixture.coordinator.id,
        repairKey,
      }),
    ).resolves.toBe("retryable_inadmissible");
    expect(
      await seeder.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.id, pendingInputId)),
    ).toEqual([]);
    await expect(resolveTaskState(seeder.db, fixture.taskId)).resolves.toMatchObject({
      phase: "assess",
      assessMode: "dormant",
    });
  });
});
