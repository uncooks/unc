import { agents, runtimes, taskStates } from "@/server/db/schema";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import type { LocalReadySession } from "@/server/runtime/connection";
import { RUNTIME_PROTOCOL_VERSION, serializeControlPlaneMessage } from "@/server/runtime/protocol";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { runRuntimePass } from "@/server/scheduler/runtime-pass";
import { claimDueWakeups, completeWakeup, requestDispatch } from "@/server/scheduler/wakeups";
import { SCHEDULER_PASS_SLOTS } from "@/server/scheduler/worker";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { scaffoldTask } from "../helpers/fixtures";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { acceptRuntimeCommand } from "../helpers/runtime-command-mocks";
import { NOW, at, seedSchedulerRuntime } from "../helpers/scheduler-foundation";
import { seedQueuedApprovedPlan } from "../helpers/scheduler-queue";

vi.mock("@/server/runtime/connection", async (original) => {
  const { currentRuntimeConnectionMock } = await import("../helpers/runtime-connection-mocks");
  return currentRuntimeConnectionMock(
    await original<typeof import("@/server/runtime/connection")>(),
    { authorityForRuntime: (id) => sessionAuthority(id, `${id}-connection`, 1) },
  );
});
vi.mock("@/server/runtime/commands", async (original) => {
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  return {
    ...(await original<typeof import("@/server/runtime/commands")>()),
    sendRuntimeCommand: checkedRuntimeCommandMock(
      async (...args: Parameters<typeof sendRuntimeCommand>) => {
        serializeControlPlaneMessage({
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "command",
          commandId: args[4] ?? ulid(),
          command: args[1],
        });
        const ack = await acceptRuntimeCommand(...args);
        return args[1].type === "ListWorktrees"
          ? {
              ...ack,
              result: {
                entries: [],
                unparsed: [],
                nextCursor: null,
                missingPaths: [],
                artifactFreePaths: [],
              },
            }
          : ack;
      },
    ),
  };
});

let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
beforeEach(async () => {
  ({ db, pglite } = await createTestDatabase());
  vi.stubEnv("WORKTREE_SWEEP_DISABLED", "true");
  vi.clearAllMocks();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await destroyTestDatabase(pglite);
});

describe("runtime maintenance wake deadlines", () => {
  it.each([NOW, at(60_000)])("omits a disabled worktree sweep due at %s", async (dueAt) => {
    const session = await seedSchedulerRuntime(db, "idle-runtime");
    await db
      .update(runtimes)
      .set({ worktreeSweepDueAt: dueAt })
      .where(eq(runtimes.id, session.runtimeId));
    await requestDispatch(db, session.runtimeId, { now: NOW });
    const [wakeup] = await claimDueWakeups(db, { localSessions: [session], limit: 1, now: NOW });
    if (!wakeup) throw new Error("missing idle wakeup");
    const outcomes: (Date | null)[] = [];
    const result = await runRuntimePass(wakeup, {
      db,
      now: () => NOW,
      afterStage: (_index, outcome) => {
        outcomes.push(outcome.nextDueAt);
        return Promise.resolve();
      },
    });
    expect(outcomes).toEqual([null, null, null, null]);
    expect(result).toEqual({ more: false, nextDueAt: null, selfRearm: false });
    await completeWakeup(db, session.runtimeId, wakeup.leaseToken, {
      now: NOW,
      nextDueAt: result.nextDueAt,
      failed: false,
    });
    expect(
      await claimDueWakeups(db, { localSessions: [session], limit: 1, now: NOW }),
    ).toHaveLength(0);
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
  });

  it("four older idle runtimes leave claim slots for the fifth runtime's wake", async () => {
    const sessions: LocalReadySession[] = [];
    for (let index = 0; index <= SCHEDULER_PASS_SLOTS; index++) {
      const session = await seedSchedulerRuntime(db, `runtime-${String(index)}`);
      sessions.push(session);
      await db
        .update(runtimes)
        .set({ worktreeSweepDueAt: NOW })
        .where(eq(runtimes.id, session.runtimeId));
      await requestDispatch(db, session.runtimeId, { now: at(index - SCHEDULER_PASS_SLOTS) });
    }
    const runBatch = async () => {
      const claimed = await claimDueWakeups(db, {
        localSessions: sessions,
        limit: SCHEDULER_PASS_SLOTS,
        now: NOW,
      });
      for (const wakeup of claimed) {
        const result = await runRuntimePass(wakeup, { db, now: () => NOW });
        await completeWakeup(db, wakeup.runtimeId, wakeup.leaseToken, {
          now: NOW,
          nextDueAt: result.nextDueAt,
          failed: false,
        });
      }
      return claimed.map((wakeup) => wakeup.runtimeId);
    };
    expect(await runBatch()).toEqual(["runtime-0", "runtime-1", "runtime-2", "runtime-3"]);
    expect(await runBatch()).toEqual(["runtime-4"]);
    expect(await runBatch()).toEqual([]);
  });

  it("keeps an assess coordinator's process through runtime housekeeping", async () => {
    const session = await seedSchedulerRuntime(db, "assess-runtime");
    const fixture = await scaffoldTask(db, {
      withWorker: false,
      taskStatus: "review",
      coordinatorState: "idle",
      withRuntime: { coordinatorRuntimeId: session.runtimeId, workerRuntimeId: session.runtimeId },
    });
    await db
      .update(agents)
      .set({ pid: 4242, turnIncarnationId: crypto.randomUUID(), runtimeIdleSince: NOW })
      .where(eq(agents.id, fixture.coordinator.id));
    await requestDispatch(db, session.runtimeId, { now: NOW });
    const [wakeup] = await claimDueWakeups(db, { localSessions: [session], limit: 1, now: NOW });
    if (!wakeup) throw new Error("missing assess wakeup");
    await runRuntimePass(wakeup, { db, now: () => NOW });
    const [coordinator] = await db
      .select()
      .from(agents)
      .where(eq(agents.id, fixture.coordinator.id));
    const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, fixture.taskId));
    expect(state).toMatchObject({ phase: "assess", assessMode: "deliverable" });
    expect(coordinator).toMatchObject({ state: "idle", pid: 4242, stopReason: null });
    expect(
      vi
        .mocked(sendRuntimeCommand)
        .mock.calls.filter(([, command]) => command.type === "StopAgent"),
    ).toEqual([]);
  });

  it("a due usage probe runs without releasing a legacy queued approved Plan", async () => {
    const session = await seedSchedulerRuntime(db, "probe-runtime");
    const task = await seedQueuedApprovedPlan(db, {
      sourceRuntimeId: session.runtimeId,
      targetRuntimeId: session.runtimeId,
    });
    await db
      .update(runtimes)
      .set({
        accountId: task.accountId,
        assigneeUserId: null,
        usageProbeDueAt: NOW,
        usageProbeTaskId: task.taskId,
        usageProbeSeq: 1,
      })
      .where(eq(runtimes.id, session.runtimeId));
    await requestDispatch(db, session.runtimeId, { now: NOW });
    const [wakeup] = await claimDueWakeups(db, { localSessions: [session], limit: 1, now: NOW });
    if (!wakeup) throw new Error("missing probe wakeup");
    const stages: number[] = [];
    await runRuntimePass(wakeup, {
      db,
      now: () => NOW,
      afterStage: (index) => {
        stages.push(index);
        return Promise.resolve();
      },
    });
    expect(stages).toEqual([1, 2, 3, 4]);
    expect(vi.mocked(sendRuntimeCommand).mock.calls.map(([, command]) => command.type)).toEqual([
      "ListWorktrees",
      "QueryClaudeUsage",
    ]);
    const [runtime] = await db.select().from(runtimes).where(eq(runtimes.id, session.runtimeId));
    expect(runtime?.usageProbeDueAt).toBeNull();
    expect(runtime?.lastUsageProbeAt).toEqual(NOW);
    const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, task.taskId));
    expect(state?.phase).toBe("plan");
    expect(state?.planGate).toBe("approved_release_pending");
  });
});
