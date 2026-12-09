import { IDLE_TODOS_NUDGE_GRACE_MS, STALE_BLOCKER_MIN_AGE_MS } from "@/lib/nudge-timings";
import { ulid } from "ulid";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runDormancySweep } from "@/server/engine/dormancy";
import { probeRuntimeSlotRelease } from "@/server/scheduler/runtime-probes";
import { runRuntimePass } from "@/server/scheduler/runtime-pass";
import { claimDueWakeups, requestDispatch } from "@/server/scheduler/wakeups";
import { resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import { agents, events, tasks, todos } from "@/server/db/schema";
import { DORMANCY_IDLE_TTL_MS } from "@/server/task-state/dormancy-policy";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask, updateTaskPolicy } from "../helpers/fixtures";
import { NOW, at, seedSchedulerRuntime } from "../helpers/scheduler-foundation";

vi.mock("@/server/engine/dormancy", async (original) => ({
  ...(await original<typeof import("@/server/engine/dormancy")>()),
  runDormancySweep: vi.fn(() => Promise.resolve({ more: false, nextDueAt: null })),
}));

afterEach(() => {
  resetRuntimeConnectionsForTests();
  vi.unstubAllEnvs();
  vi.mocked(runDormancySweep).mockClear();
});

async function runOnePass(): Promise<void> {
  const { db, pglite } = await createTestDatabase();
  try {
    const session = await seedSchedulerRuntime(db, "dormancy-gate-runtime", NOW);
    // A quiet task on the runtime, so the pass has dormancy work to sweep.
    const fixture = await scaffoldTask(db, {
      withWorker: false,
      withRuntime: { coordinatorRuntimeId: session.runtimeId },
    });
    await db
      .update(tasks)
      .set({ updatedAt: new Date(NOW.getTime() - 2 * DORMANCY_IDLE_TTL_MS) })
      .where(eq(tasks.id, fixture.taskId));
    await requestDispatch(db, session.runtimeId, { now: NOW });
    const [wakeup] = await claimDueWakeups(db, { localSessions: [session], limit: 1, now: NOW });
    if (!wakeup) throw new Error("expected runtime wakeup");
    await runRuntimePass(wakeup, { db, now: () => NOW });
  } finally {
    await destroyTestDatabase(pglite);
  }
}

describe("runtime pass dormancy gate", () => {
  it("leaves the dormancy sweep to e2e.runDormancySweep under Playwright", async () => {
    vi.stubEnv("WORKTREE_SWEEP_DISABLED", "true");
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("E2E_DB", "pglite");
    await runOnePass();
    expect(runDormancySweep).not.toHaveBeenCalled();
  });

  it("stands down under vitest", async () => {
    vi.stubEnv("WORKTREE_SWEEP_DISABLED", "true");
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("E2E_DB", "");
    await runOnePass();
    expect(runDormancySweep).not.toHaveBeenCalled();
  });

  it("runs the sweep outside tests", async () => {
    vi.stubEnv("WORKTREE_SWEEP_DISABLED", "true");
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("E2E_DB", "");
    await runOnePass();
    expect(runDormancySweep).toHaveBeenCalledOnce();
  });
});

it("returns simultaneous slot-release demand and each independent future deadline", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const { runtimeId } = await seedSchedulerRuntime(db, "slot-vector", NOW);
    const fixture = (options: Parameters<typeof scaffoldTask>[1]) =>
      scaffoldTask(db, {
        withWorker: false,
        taskStatus: "running",
        withRuntime: { coordinatorRuntimeId: runtimeId },
        ...options,
      });
    const team = await fixture({ withWorker: true, coordinatorState: "idle", workerState: "idle" });
    const worker = team.worker;
    if (!worker) throw new Error("expected a worker");
    const workerIdleAt = at(-600_000 + 1000);
    await db.insert(events).values({
      id: ulid(workerIdleAt.getTime()),
      taskId: team.taskId,
      agentId: worker.id,
      eventType: "AgentStateChanged",
      source: "runtime",
      createdAt: workerIdleAt,
      payload: {
        type: "AgentStateChanged",
        agentId: String(worker.id),
        state: { newState: "idle" },
      },
    });
    for (const [index, age] of [
      STALE_BLOCKER_MIN_AGE_MS,
      STALE_BLOCKER_MIN_AGE_MS - 2000,
    ].entries()) {
      await db.insert(todos).values({
        id: ulid(),
        taskId: team.taskId,
        seq: index + 1,
        content: "Need help",
        createdByAgentId: worker.id,
        kind: "blocker",
        targetType: "agent",
        targetAgentId: team.coordinator.id,
        createdAt: at(-age),
      });
    }
    for (const offset of [-1000, 3000]) {
      const idle = await fixture({ coordinatorState: "idle" });
      await db
        .update(agents)
        .set({
          runtimeObservedState: "idle",
          runtimeObservedAt: at(-IDLE_TODOS_NUDGE_GRACE_MS + offset),
        })
        .where(eq(agents.id, idle.coordinator.id));
      await db.insert(todos).values({
        id: ulid(),
        taskId: idle.taskId,
        seq: 1,
        content: "Open work",
        kind: "assignment",
        targetType: "agent",
        targetAgentId: idle.coordinator.id,
      });
    }
    const ttlMs = 3_600_000;
    for (const offset of [-1000, 4000]) {
      const idle = await fixture({ coordinatorState: "unknown" });
      const [task] = await db.select().from(tasks).where(eq(tasks.id, idle.taskId));
      if (!task) throw new Error("expected a task");
      await updateTaskPolicy(db, idle.taskId, {
        executionPolicy: { ...task.executionPolicy, dormancy: "enabled" },
        updatedAt: at(-ttlMs + offset),
      });
    }
    const result = await probeRuntimeSlotRelease(
      { db, runtimeId, now: NOW, connectedRuntimeIds: new Set([runtimeId]) },
      { now: () => NOW, ttlMs, dreamTimeoutMs: 60_000 },
    );
    expect(result).toEqual({
      longIdleWorkers: true,
      longIdleWorkersAt: at(1000),
      staleBlockers: true,
      staleBlockersAt: at(2000),
      strandedIdleTodos: true,
      strandedIdleTodosAt: at(3000),
      dormancy: true,
      dormancyAt: at(4000),
    });
  } finally {
    await destroyTestDatabase(pglite);
  }
});
