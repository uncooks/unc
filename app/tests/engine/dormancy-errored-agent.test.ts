import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { agents, runtimes, taskEffects, tasks } from "@/server/db/schema";
import {
  classifyDormancyAgent,
  fireNudgesBeforeRest,
  runDormancySweepForTask,
  type DormancySweepDeps,
} from "@/server/engine/dormancy";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";

const NOW = new Date("2026-08-30T12:00:00Z");
const LONG_AGO = new Date(NOW.getTime() - 60 * 60 * 1000);
const INCARNATION = "00000000-0000-4000-8000-000000000099";

function dormancyDeps(connected: boolean): DormancySweepDeps {
  return {
    now: () => NOW,
    ttlMs: 10 * 60 * 1000,
    dreamTimeoutMs: 5 * 60 * 1000,
    maxDreamsPerPass: 1,
    isRuntimeConnected: () => connected,
    sendDreamPrompt: () => Promise.resolve(),
    hasOpenExternalQuestion: () => Promise.resolve(false),
    nudgeBeforeRest: fireNudgesBeforeRest,
    drain: () => Promise.resolve(false),
  };
}

describe("classifyDormancyAgent: errored", () => {
  it("blocks on a live errored process whether or not its runtime is connected", () => {
    const agent = { state: "errored" as const, pid: 123, runtimeId: "r" };
    expect(classifyDormancyAgent(agent, () => true)).toBe("blocking");
    // Right after a control-plane restart no runtime has reconnected yet, but
    // the process behind this row is alive and still errored.
    expect(classifyDormancyAgent(agent, () => false)).toBe("blocking");
  });

  it("parks an errored row with no process", () => {
    const agent = { state: "errored" as const, pid: null, runtimeId: "r" };
    expect(classifyDormancyAgent(agent, () => true)).toBe("parkable");
    expect(classifyDormancyAgent(agent, () => false)).toBe("parkable");
  });
});

describe("dormancy sweep: errored coordinator before its runtime reconnects", () => {
  it("leaves a live errored coordinator running and records it as unreachable", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, {
        coordinatorState: "idle",
        withWorker: false,
        taskNumber: 2290,
        taskSlug: "errored-restart-window",
      });
      const runtime = await createTestRuntime(db, {
        accountId: scaffold.accountId,
      });
      await db
        .update(runtimes)
        .set({ status: "connected" })
        .where(eq(runtimes.id, runtime.runtimeId));
      await db
        .update(tasks)
        .set({ runtimeId: runtime.runtimeId, updatedAt: LONG_AGO })
        .where(eq(tasks.id, scaffold.taskId));
      await db
        .update(agents)
        .set({
          state: "errored",
          pid: 4490,
          runtimeId: runtime.runtimeId,
          turnIncarnationId: INCARNATION,
          lastErrorKind: "insufficient_credits",
          lastDreamCompletedAt: NOW,
        })
        .where(eq(agents.id, scaffold.coordinator.id));

      const result = await runDormancySweepForTask(db, scaffold.taskId, dormancyDeps(false));
      expect(result).toMatchObject({
        phase: "skipped",
        reason: "agent_unreachable",
        detail: "coordinator=errored (no connected runtime)",
      });

      const [coordinator] = await db
        .select()
        .from(agents)
        .where(eq(agents.id, scaffold.coordinator.id));
      expect(coordinator?.state).toBe("errored");
      expect(coordinator?.pid).toBe(4490);
      const stops = await db
        .select()
        .from(taskEffects)
        .where(
          and(eq(taskEffects.taskId, scaffold.taskId), eq(taskEffects.effectKind, "runtime_stop")),
        );
      expect(stops).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
