import { agents, runtimes, schedulerWakeups } from "@/server/db/schema";
import { IDLE_AGENT_PROCESS_TTL_MS, isReversibleIdleRest } from "@/server/engine/idle-agent-park";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { runtimeFutureDeadline } from "@/server/scheduler/runtime-pass";
import type { RuntimeStageContext } from "@/server/scheduler/types";
import { requestDispatch } from "@/server/scheduler/wakeups";
import { startSchedulerWorker } from "@/server/scheduler/worker";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { NOW, at, seedSchedulerRuntime } from "../helpers/scheduler-foundation";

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
      (...args: Parameters<typeof import("@/server/runtime/commands").sendRuntimeCommand>) =>
        acceptRuntimeCommandWithProcessEvidence(db, ...args),
    ),
  };
});

let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
beforeEach(async () => {
  ({ db, pglite } = await createTestDatabase());
  vi.stubEnv("WORKTREE_SWEEP_DISABLED", "true");
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await destroyTestDatabase(pglite);
});
const load = (id: string) =>
  db.select().from(schedulerWakeups).where(eq(schedulerWakeups.runtimeId, id));

it.each(["available_at", "idle-TTL"] as const)(
  "a future %s deadline re-arms B's own pass through the default worker",
  async (kind) => {
    const { taskEffects } = await import("@/server/db/schema");
    const { sendRuntimeCommand } = await import("@/server/runtime/commands");
    const a = await seedSchedulerRuntime(db, "a", NOW, { maxAgents: 1 }),
      b = await seedSchedulerRuntime(db, "b", NOW, { maxAgents: 1 });
    const full = await scaffoldTask(db, {
      withWorker: false,
      taskStatus: "created",
      withRuntime: { coordinatorRuntimeId: "b" },
    });
    await db.update(runtimes).set({ safetyCheckAt: null });
    const boundary = kind === "available_at" ? 2000 : IDLE_AGENT_PROCESS_TTL_MS;
    const incarnation = crypto.randomUUID();
    await db
      .update(agents)
      .set({ pid: 42, turnIncarnationId: incarnation })
      .where(eq(agents.id, full.coordinator.id));
    const firstEffect = ulid(),
      laterEffect = ulid();
    for (const [id, availableAt] of (kind === "available_at"
      ? [
          [firstEffect, at(boundary)],
          [laterEffect, at(boundary + 2000)],
        ]
      : [[laterEffect, at(boundary + 2000)]]) as [string, Date][])
      await db.insert(taskEffects).values({
        id,
        taskId: full.taskId,
        effectKind: kind === "idle-TTL" ? "input_interrupt" : "runtime_stop",
        target: String(full.coordinator.id),
        runtimeId: "b",
        agentId: String(full.coordinator.id),
        executionGeneration: 0,
        spawnIncarnationId: incarnation,
        originCycle: 1,
        availableAt,
        payload: kind === "idle-TTL" ? { pendingInputId: "future-input" } : { reason: "manual" },
      });
    if (kind === "idle-TTL") {
      await db
        .update(agents)
        .set({
          state: "idle",
          runtimeObservedState: "idle",
          runtimeObservedAt: NOW,
          runtimeObservedSpawnIncarnationId: incarnation,
          runtimeObservedTurnEpoch: 0,
          turnEpoch: 0,
          runtimeIdleSince: NOW,
        })
        .where(eq(agents.id, full.coordinator.id));
    }
    await db.delete(schedulerWakeups);
    vi.mocked(sendRuntimeCommand).mockClear();
    let now = NOW;
    const seen: string[] = [],
      errors: Error[] = [];
    const worker = startSchedulerWorker(db, {
      now: () => now,
      localSessions: () => [a, b],
      slots: 1,
      onError: (error) => {
        errors.push(error);
      },
      deps: {
        beforeStage: (index, ctx) => {
          if (index === 1) seen.push(ctx.runtimeId);
          return Promise.resolve();
        },
      },
    });
    const poll = async () => {
      await db.update(runtimes).set({ connectionLeaseAt: now });
      await vi.advanceTimersByTimeAsync(1000);
      await worker.poll();
      await vi.waitFor(async () => {
        expect(
          (await db.select().from(schedulerWakeups)).every((row) => row.leaseToken === null),
        ).toBe(true);
      });
      expect(
        errors.map((error) => (error.cause instanceof Error ? error.cause.message : error.message)),
      ).toEqual([]);
    };
    const stops = () =>
      vi
        .mocked(sendRuntimeCommand)
        .mock.calls.filter(([, command]) => command.type === "StopAgent");
    try {
      await worker.poll();
      // A task pinned to B dispatches only from B's pass, so A's pass waits on nobody.
      await requestDispatch(db, "a", { now });
      await poll();
      expect(await load("b")).toEqual([]);
      await requestDispatch(db, "b", { now });
      await poll();
      expect((await load("b"))[0]?.dueAt).toEqual(at(boundary));
      const passCount = seen.length;
      now = at(boundary - 1);
      await poll();
      expect(seen).toHaveLength(passCount);
      expect(stops()).toEqual([]);
      now = at(boundary);
      await poll();
      if (kind === "idle-TTL" && stops().length === 0) {
        // Arming the stop re-arms B's pass; the stop goes out once its 1 s gate opens.
        now = at(boundary + 1000);
        await poll();
      }
      expect(stops()).toHaveLength(1);
      if (kind === "idle-TTL") {
        const [parked] = await db.select().from(agents).where(eq(agents.id, full.coordinator.id));
        if (!parked) throw new Error("idle process owner missing");
        expect(isReversibleIdleRest(parked)).toBe(true);
      }
      if (kind === "available_at")
        expect(
          (await db.select().from(taskEffects).where(eq(taskEffects.id, firstEffect)))[0],
        ).toMatchObject({ state: "succeeded", attempts: 1 });
      expect(
        (await db.select().from(taskEffects).where(eq(taskEffects.id, laterEffect)))[0],
      ).toMatchObject({ state: "pending", attempts: 0 });
      expect((await load("b"))[0]?.waitingRuntimeIds).toEqual([]);
      await poll();
      await poll();
      expect((await load("b"))[0]?.dueAt).toEqual(at(boundary + 2000));
      expect(seen[passCount]).toBe("b");
      expect(seen.slice(passCount)).not.toContain("a");
    } finally {
      await worker.stop();
    }
  },
);

it("preserves both idle-process and future-runtime boundaries in the combined deadline read", async () => {
  const a = await seedSchedulerRuntime(db, "a", NOW, { maxAgents: 1 });
  const fixture = await scaffoldTask(db, {
    withWorker: false,
    withRuntime: { coordinatorRuntimeId: "a" },
  });
  const incarnation = ulid();
  await db
    .update(agents)
    .set({
      state: "idle",
      pid: 99,
      runtimeId: "a",
      turnIncarnationId: incarnation,
      runtimeObservedState: "idle",
      runtimeObservedSpawnIncarnationId: incarnation,
      runtimeObservedTurnEpoch: 0,
      turnEpoch: 0,
      runtimeIdleSince: at(10_000 - IDLE_AGENT_PROCESS_TTL_MS),
    })
    .where(eq(agents.id, fixture.coordinator.id));
  await db
    .update(runtimes)
    .set({ usageProbeDueAt: at(20_000), worktreeSweepDueAt: null })
    .where(eq(runtimes.id, "a"));
  const context: RuntimeStageContext = {
    db,
    runtimeId: "a",
    now: NOW,
    passStartedAt: NOW,
    leaseNow: () => NOW,
    leaseToken: "read-only",
    authority: sessionAuthority("a", a.connectionId, 1),
  };
  expect((await runtimeFutureDeadline(context)).nextDueAt).toEqual(at(10_000));
  await db
    .update(agents)
    .set({ runtimeIdleSince: at(30_000 - IDLE_AGENT_PROCESS_TTL_MS) })
    .where(eq(agents.id, fixture.coordinator.id));
  expect((await runtimeFutureDeadline(context)).nextDueAt).toEqual(at(20_000));
});
