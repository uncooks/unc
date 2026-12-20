import { IDLE_AGENT_PROCESS_TTL_MS } from "@/server/engine/idle-agent-rest";
import { schedulerServiceWakeups } from "@/server/db/schema";
import {
  agents,
  events,
  pollGuardrailEpisodes,
  runtimes,
  schedulerWakeups,
} from "@/server/db/schema";
import { requestDispatch } from "@/server/scheduler/wakeups";
import { setTaskEventClockForTest } from "@/server/engine/event-id";
import { startSchedulerWorker } from "@/server/scheduler/worker";
import { and, eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, updateTaskPolicy } from "../helpers/fixtures";
import { NOW, at, seedSchedulerRuntime } from "../helpers/scheduler-foundation";

import { DEFAULT_POLL_GUARDRAIL_SETTINGS } from "@/lib/guardrails";
import type { AgentLifecycleEventPayload } from "@/lib/lifecycle-events";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { sessionAuthority } from "@/server/runtime/session-authority";

vi.mock("@/server/runtime/connection", async (original) => {
  const { currentRuntimeConnectionMock } = await import("../helpers/runtime-connection-mocks");
  return currentRuntimeConnectionMock(
    await original<typeof import("@/server/runtime/connection")>(),
    {
      authorityForRuntime: vi.fn((id: string) => sessionAuthority(id, `${id}-connection`, 1)),
    },
  );
});
vi.mock("@/server/runtime/commands", async (original) => {
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  const { acceptRuntimeCommandWithProcessEvidence } =
    await import("../helpers/runtime-command-lifecycle");
  return {
    ...(await original<typeof import("@/server/runtime/commands")>()),
    sendRuntimeCommand: checkedRuntimeCommandMock(
      async (...args: Parameters<typeof sendRuntimeCommand>) => {
        const ack = await acceptRuntimeCommandWithProcessEvidence(db, ...args);
        if (args[1].type === "InterruptAgent") return { ...ack, result: { status: "applied" } };
        return args[1].type === "ListWorktrees"
          ? { ...ack, result: { entries: [], unparsed: [], nextCursor: null } }
          : ack;
      },
    ),
  };
});

// Delivery remains queued so this test measures the persisted nudge cooldown.
vi.mock("@/server/engine/delivery", async (original) => ({
  ...(await original<typeof import("@/server/engine/delivery")>()),
  deliverOrQueueToAgent: vi.fn(() => Promise.resolve({ outcome: "queued" as const })),
  dispatchPendingInputsForAgent: vi.fn(() => Promise.resolve(false)),
  drainPendingInputsForRuntime: vi.fn(() => Promise.resolve({ more: false, nextDueAt: null })),
}));

let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
beforeEach(async () => {
  ({ db, pglite } = await createTestDatabase());
  vi.stubEnv("WORKTREE_SWEEP_DISABLED", "true");
  vi.mocked(sendRuntimeCommand).mockClear();
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
});
afterEach(async () => {
  setTaskEventClockForTest(null);
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await destroyTestDatabase(pglite);
});

it("re-arms a conversation long-idle nudge at the exact persisted cooldown deadline without a safety scan", async () => {
  const session = await seedSchedulerRuntime(db, "a");
  await db.update(runtimes).set({ safetyCheckAt: null }).where(eq(runtimes.id, "a"));
  const fixture = await scaffoldTask(db, {
    taskStatus: "running",
    coordinatorState: "idle",
    workerState: "idle",
    withRuntime: { coordinatorRuntimeId: "a", workerRuntimeId: "a" },
  });
  if (!fixture.worker) throw new Error("missing worker");
  // A dormancy-disabled conversation retains the repeat throttle after an ignored reminder.
  await updateTaskPolicy(db, fixture.taskId, { kind: "collab", autonomous: true });
  for (const agentId of [fixture.coordinator.id, fixture.worker.id]) {
    await db.update(agents).set({ pid: 42 }).where(eq(agents.id, agentId));
    await db.insert(events).values({
      id: ulid(at(-600_000).getTime()),
      taskId: fixture.taskId,
      agentId,
      eventType: "AgentStateChanged",
      source: "runtime",
      createdAt: at(-600_000),
      payload: { type: "AgentStateChanged", agentId: String(agentId), state: { newState: "idle" } },
    });
  }
  let now = NOW;
  // Event ids take their time from the DB clock, which this test drives with `now`.
  setTaskEventClockForTest(now.getTime());
  const errors: Error[] = [];
  const worker = startSchedulerWorker(db, {
    now: () => now,
    localSessions: () => [session],
    onError: (error) => {
      errors.push(error);
    },
  });
  const wakeup = async () =>
    (await db.select().from(schedulerWakeups).where(eq(schedulerWakeups.runtimeId, "a")))[0];
  const nudges = () =>
    db
      .select({ id: events.id })
      .from(events)
      .where(
        and(
          eq(events.taskId, fixture.taskId),
          eq(events.eventType, "SystemInput"),
          sql`${events.payload}->>'kind' = 'long_idle_workers_nudge'`,
        ),
      );
  const poll = async () => {
    await vi.advanceTimersByTimeAsync(1000);
    await worker.poll();
    await vi.waitFor(
      async () => {
        expect((await wakeup())?.leaseToken ?? null).toBeNull();
      },
      { timeout: 5000 },
    );
    expect(
      errors.map((error) => (error.cause instanceof Error ? error.cause.message : error.message)),
    ).toEqual([]);
  };
  try {
    await worker.poll();
    await requestDispatch(db, "a", { now });
    await poll();
    expect(await nudges()).toHaveLength(1);
    // The first nudge is also a producer, so the pass re-armed itself behind the 1 s gate.
    expect((await wakeup())?.retryNotBefore).toEqual(at(1_000));
    now = at(1_000);
    setTaskEventClockForTest(now.getTime());
    await db.update(runtimes).set({ connectionLeaseAt: now }).where(eq(runtimes.id, "a"));
    await poll();
    expect((await wakeup())?.dueAt).toEqual(at(1_800_000));
    now = at(1_799_999);
    setTaskEventClockForTest(now.getTime());
    await db.update(runtimes).set({ connectionLeaseAt: now }).where(eq(runtimes.id, "a"));
    await poll();
    expect(await nudges()).toHaveLength(1);
    expect((await wakeup())?.dueAt).toEqual(at(1_800_000));
    now = at(1_800_000);
    setTaskEventClockForTest(now.getTime());
    await db.update(runtimes).set({ connectionLeaseAt: now }).where(eq(runtimes.id, "a"));
    await poll();
    expect(await nudges()).toHaveLength(2);
    now = at(1_801_000);
    setTaskEventClockForTest(now.getTime());
    await db.update(runtimes).set({ connectionLeaseAt: now }).where(eq(runtimes.id, "a"));
    await poll();
    expect((await wakeup())?.dueAt).toEqual(at(3_600_000));
  } finally {
    await worker.stop();
  }
});

it("sweeps worktrees on the connected runtime's first wake and re-arms exactly six hours later, leaving the other runtime untouched", async () => {
  vi.stubEnv("WORKTREE_SWEEP_DISABLED", "false");
  const session = await seedSchedulerRuntime(db, "a");
  await seedSchedulerRuntime(db, "b");
  await db.update(runtimes).set({ safetyCheckAt: null });
  let now = NOW;
  const errors: Error[] = [];
  const worker = startSchedulerWorker(db, {
    now: () => now,
    localSessions: () => [session],
    onError: (error) => {
      errors.push(error);
    },
  });
  const scans = () =>
    vi
      .mocked(sendRuntimeCommand)
      .mock.calls.filter(([, command]) => command.type === "ListWorktrees")
      .map(([id]) => id);
  const row = async () =>
    (
      await db
        .select()
        .from(schedulerServiceWakeups)
        .where(eq(schedulerServiceWakeups.runtimeId, "a"))
    )[0];
  const poll = async () => {
    await vi.advanceTimersByTimeAsync(1000);
    await worker.poll();
    await vi.waitFor(
      async () => {
        expect((await row())?.leaseToken ?? null).toBeNull();
      },
      { timeout: 5000 },
    );
    expect(
      errors.map((error) => (error.cause instanceof Error ? error.cause.message : error.message)),
    ).toEqual([]);
  };
  try {
    await worker.poll();
    await requestDispatch(db, "a", { lane: "service", now });
    await poll();
    expect(scans()).toEqual(["a"]);
    expect((await row())?.dueAt).toEqual(at(21_600_000));
    expect(
      (await db.select().from(runtimes).where(eq(runtimes.id, "b")))[0]?.worktreeSweepDueAt,
    ).toBeNull();
    now = at(21_599_999);
    await db.update(runtimes).set({ connectionLeaseAt: now }).where(eq(runtimes.id, "a"));
    await poll();
    expect(scans()).toEqual(["a"]);
    expect((await row())?.dueAt).toEqual(at(21_600_000));
    now = at(21_600_000);
    await db.update(runtimes).set({ connectionLeaseAt: now }).where(eq(runtimes.id, "a"));
    await poll();
    expect(scans()).toEqual(["a", "a"]);
    expect((await row())?.dueAt).toEqual(at(43_200_000));
    expect(
      (await db.select().from(runtimes).where(eq(runtimes.id, "b")))[0]?.worktreeSweepDueAt,
    ).toBeNull();
  } finally {
    await worker.stop();
  }
});

it("persists interrupt_due_at and sends the guardrail interrupt at the exact boundary for only the woken runtime", async () => {
  const a = await seedSchedulerRuntime(db, "a");
  await seedSchedulerRuntime(db, "b");
  await db.update(runtimes).set({ safetyCheckAt: null });
  const fixtures: { episodeId: string; runtimeId: string }[] = [];
  for (const runtimeId of ["a", "b"]) {
    const fixture = await scaffoldTask(db, {
      withWorker: false,
      withRuntime: { coordinatorRuntimeId: runtimeId },
    });
    const incarnation = crypto.randomUUID();
    await db
      .update(agents)
      .set({
        pid: 42,
        sessionId: `session-${runtimeId}`,
        turnIncarnationId: incarnation,
        turnEpoch: 3,
      })
      .where(eq(agents.id, fixture.coordinator.id));
    const episodeId = ulid();
    await db.insert(pollGuardrailEpisodes).values({
      id: episodeId,
      taskId: fixture.taskId,
      agentId: fixture.coordinator.id,
      audience: "coordinator",
      waitingReason: "question",
      sessionId: `session-${runtimeId}`,
      turnIncarnationId: incarnation,
      turnEpoch: 3,
      settingsSnapshot: DEFAULT_POLL_GUARDRAIL_SETTINGS,
      firstPollAt: NOW,
      lastPollAt: NOW,
      consecutivePolls: 8,
      interruptDueAt: at(2000),
      actions: {
        interrupt: {
          version: 1,
          status: "pending",
          requestedAt: NOW.toISOString(),
          triggerEventId: null,
          runLength: 8,
          runtimeId,
          pid: 42,
          claimAttempts: 0,
        },
      },
    });
    fixtures.push({ episodeId, runtimeId });
  }
  let now = NOW;
  const errors: Error[] = [];
  const worker = startSchedulerWorker(db, {
    now: () => now,
    localSessions: () => [a],
    onError: (error) => {
      errors.push(error);
    },
  });
  const poll = async () => {
    await vi.advanceTimersByTimeAsync(1000);
    await worker.poll();
    await vi.waitFor(
      async () => {
        expect(
          (await db.select().from(schedulerWakeups).where(eq(schedulerWakeups.runtimeId, "a")))[0]
            ?.leaseToken ?? null,
        ).toBeNull();
      },
      { timeout: 5000 },
    );
    expect(
      errors.map((error) => (error.cause instanceof Error ? error.cause.message : error.message)),
    ).toEqual([]);
  };
  const interrupts = () =>
    vi
      .mocked(sendRuntimeCommand)
      .mock.calls.filter(([, command]) => command.type === "InterruptAgent")
      .map(([id]) => id);
  try {
    await worker.poll();
    await requestDispatch(db, "a", { now });
    await poll();
    expect(
      (await db.select().from(schedulerWakeups).where(eq(schedulerWakeups.runtimeId, "a")))[0]
        ?.dueAt,
    ).toEqual(at(2000));
    now = at(1999);
    await poll();
    expect(interrupts()).toEqual([]);
    now = at(2000);
    await poll();
    expect(interrupts()).toEqual(["a"]);
    const episodes = await db.select().from(pollGuardrailEpisodes);
    expect(
      episodes.find((episode) => episode.id === fixtures[0]?.episodeId)?.actions.interrupt,
    ).toMatchObject({ status: "applied", outcome: "applied" });
    expect(
      episodes.find((episode) => episode.id === fixtures[1]?.episodeId)?.actions.interrupt,
    ).toMatchObject({ status: "pending", claimAttempts: 0 });
    expect(
      episodes.find((episode) => episode.id === fixtures[1]?.episodeId)?.interruptDueAt,
    ).toEqual(at(2000));
  } finally {
    await worker.stop();
  }
});

it("parks an idle process at its persisted TTL through the runtime pass and leaves the other host live", async () => {
  const a = await seedSchedulerRuntime(db, "a");
  await seedSchedulerRuntime(db, "b");
  await db.update(runtimes).set({ safetyCheckAt: null });
  const agentIds: number[] = [];
  for (const runtimeId of ["a", "b"]) {
    const fixture = await scaffoldTask(db, {
      withWorker: false,
      taskStatus: "created",
      coordinatorState: "unknown",
      withRuntime: { coordinatorRuntimeId: runtimeId },
    });
    await db
      .update(runtimes)
      .set({ accountId: fixture.accountId, assigneeUserId: null })
      .where(eq(runtimes.id, runtimeId));
    const identity = {
      agentId: fixture.coordinator.id,
      runtimeId,
      executionGeneration: 0,
      spawnIncarnationId: crypto.randomUUID(),
    };
    const payloads: AgentLifecycleEventPayload[] = [
      { type: "AgentLifecycleSpawnRequested", ...identity },
      { type: "AgentLifecycleSpawned", ...identity, pid: 42, turnEpoch: 1 },
      {
        type: "AgentLifecycleStateChanged",
        ...identity,
        state: "idle",
        turnEpoch: 1,
        runtimeObservedAt: NOW.toISOString(),
      },
    ];
    for (const payload of payloads)
      await db.transaction(async (tx) => {
        const [agent] = await tx.select().from(agents).where(eq(agents.id, fixture.coordinator.id));
        if (!agent) throw new Error("missing idle process");
        await appendAndProjectAgentLifecycle(tx, {
          taskId: fixture.taskId,
          agentId: agent.id,
          previousLifecycleEventId: agent.lastLifecycleEventId,
          dedupeKey: ulid(),
          source: "runtime",
          payload,
        });
      });
    await db
      .update(agents)
      .set({
        runtimeIdleSince: NOW,
        runtimeObservedAt: NOW,
        runtimeObservedSpawnIncarnationId: identity.spawnIncarnationId,
        runtimeObservedTurnEpoch: 1,
      })
      .where(eq(agents.id, fixture.coordinator.id));
    agentIds.push(fixture.coordinator.id);
  }
  await db.delete(schedulerWakeups);
  let now = NOW;
  const errors: Error[] = [];
  const worker = startSchedulerWorker(db, {
    now: () => now,
    localSessions: () => [a],
    onError: (error) => {
      errors.push(error);
    },
  });
  const poll = async () => {
    await vi.advanceTimersByTimeAsync(1000);
    await worker.poll();
    await vi.waitFor(
      async () => {
        expect(
          (await db.select().from(schedulerWakeups).where(eq(schedulerWakeups.runtimeId, "a")))[0]
            ?.leaseToken ?? null,
        ).toBeNull();
      },
      { timeout: 5000 },
    );
    expect(
      errors.map((error) => (error.cause instanceof Error ? error.cause.message : error.message)),
    ).toEqual([]);
  };
  const stops = () =>
    vi
      .mocked(sendRuntimeCommand)
      .mock.calls.filter(([, command]) => command.type === "StopAgent")
      .map(([id]) => id);
  try {
    await worker.poll();
    await requestDispatch(db, "a", { now });
    await poll();
    expect(
      (await db.select().from(schedulerWakeups).where(eq(schedulerWakeups.runtimeId, "a")))[0]
        ?.dueAt,
    ).toEqual(at(IDLE_AGENT_PROCESS_TTL_MS));
    now = at(IDLE_AGENT_PROCESS_TTL_MS - 1);
    await db.update(runtimes).set({ connectionLeaseAt: now }).where(eq(runtimes.id, "a"));
    await poll();
    expect(stops()).toEqual([]);
    now = at(IDLE_AGENT_PROCESS_TTL_MS);
    await db.update(runtimes).set({ connectionLeaseAt: now }).where(eq(runtimes.id, "a"));
    await poll();
    // Arming the stop re-arms the pass; the stop goes out once the 1 s gate opens.
    expect(stops()).toEqual([]);
    now = at(IDLE_AGENT_PROCESS_TTL_MS + 1_000);
    await db.update(runtimes).set({ connectionLeaseAt: now }).where(eq(runtimes.id, "a"));
    await poll();
    expect(stops()).toEqual(["a"]);
    const rows = await db.select().from(agents);
    expect(rows.find((agent) => agent.id === agentIds[0])).toMatchObject({
      state: "unknown",
      pid: null,
      stopReason: "idle_ttl",
    });
    expect(rows.find((agent) => agent.id === agentIds[1])).toMatchObject({
      state: "idle",
      pid: 42,
      stopReason: null,
    });
  } finally {
    await worker.stop();
  }
});

it("resumes the exact retry_not_before generation at its boundary and preserves the later retry deadline", async () => {
  const session = await seedSchedulerRuntime(db, "a");
  const fixture = await scaffoldTask(db, {
    freezeGitExecution: true,
    taskStatus: "running",
    withWorker: true,
    coordinatorState: "unknown",
    workerState: "unknown",
    withRuntime: { coordinatorRuntimeId: "a", workerRuntimeId: "a" },
  });
  if (!fixture.worker) throw new Error("missing second retry owner");
  await db
    .update(runtimes)
    .set({
      safetyCheckAt: null,
      accountId: fixture.accountId,
      assigneeUserId: null,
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
    })
    .where(eq(runtimes.id, "a"));
  const ids = [fixture.coordinator.id, fixture.worker.id];
  for (const [index, agentId] of ids.entries()) {
    const identity = {
      agentId,
      runtimeId: "a",
      executionGeneration: 0,
      spawnIncarnationId: crypto.randomUUID(),
    };
    const payloads: AgentLifecycleEventPayload[] = [
      { type: "AgentLifecycleSpawnRequested", ...identity },
      { type: "AgentLifecycleSpawned", ...identity, pid: 42, turnEpoch: 0 },
      {
        type: "AgentLifecycleExited",
        ...identity,
        state: "errored",
        reason: "error",
        exitCode: 1,
        signal: null,
      },
    ];
    for (const payload of payloads)
      await db.transaction(async (tx) => {
        const [agent] = await tx.select().from(agents).where(eq(agents.id, agentId));
        if (!agent) throw new Error("missing retry owner");
        await appendAndProjectAgentLifecycle(tx, {
          taskId: fixture.taskId,
          agentId,
          previousLifecycleEventId: agent.lastLifecycleEventId,
          dedupeKey: ulid(),
          source: "runtime",
          payload,
        });
      });
    await db
      .update(agents)
      .set({ retryNotBefore: at((index + 1) * 2000) })
      .where(eq(agents.id, agentId));
  }
  await db.delete(schedulerWakeups);
  let now = NOW;
  const errors: Error[] = [];
  const worker = startSchedulerWorker(db, {
    now: () => now,
    localSessions: () => [session],
    onError: (error) => {
      errors.push(error);
    },
  });
  const poll = async () => {
    await vi.advanceTimersByTimeAsync(1000);
    await worker.poll();
    await vi.waitFor(
      async () => {
        expect((await db.select().from(schedulerWakeups))[0]?.leaseToken ?? null).toBeNull();
      },
      { timeout: 5000 },
    );
    expect(
      errors.map((error) => (error.cause instanceof Error ? error.cause.message : error.message)),
    ).toEqual([]);
  };
  const first = async () =>
    (await db.select().from(agents).where(eq(agents.id, fixture.coordinator.id)))[0];
  try {
    await worker.poll();
    await requestDispatch(db, "a", { now });
    await poll();
    expect((await db.select().from(schedulerWakeups))[0]?.dueAt).toEqual(at(2000));
    now = at(1999);
    await poll();
    expect(await first()).toMatchObject({
      state: "errored",
      retryNotBefore: at(2000),
      executionGeneration: 0,
    });
    expect(
      vi
        .mocked(sendRuntimeCommand)
        .mock.calls.filter(([, command]) => command.type === "SpawnAgent"),
    ).toEqual([]);
    now = at(2000);
    await poll();
    expect(await first()).toMatchObject({ retryNotBefore: null, executionGeneration: 1 });
    // That pass re-armed itself; the replacement spawn goes out once the 1 s gate opens.
    now = at(3000);
    await poll();
    // The replacement spawn pins the task and requests an immediate dispatch on
    // the DB clock, which can land after the pass. Settle that demand before
    // reading the deadline the next pass keeps.
    await vi.waitFor(() => {
      expect(
        vi
          .mocked(sendRuntimeCommand)
          .mock.calls.filter(
            ([, command]) =>
              command.type === "SpawnAgent" && command.agentId === String(fixture.coordinator.id),
          ),
      ).toHaveLength(1);
    });
    await poll();
    expect(
      (await db.select().from(agents).where(eq(agents.id, fixture.worker.id)))[0],
    ).toMatchObject({ retryNotBefore: at(4000), executionGeneration: 0 });
    expect((await db.select().from(schedulerWakeups))[0]?.dueAt).toEqual(at(4000));
  } finally {
    await worker.stop();
  }
});
