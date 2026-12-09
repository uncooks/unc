import { releaseApprovedPlan } from "@/server/engine/plan";
import { plans, runtimes, schedulerWakeups, taskStates } from "@/server/db/schema";
import { settleRoundIfTerminal } from "@/server/engine/validation-rounds";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { startSchedulerWorker } from "@/server/scheduler/worker";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { NOW, seedSchedulerRuntime } from "../helpers/scheduler-foundation";
import { seedAutomaticPlanRound, seedQueuedApprovedPlan } from "../helpers/scheduler-queue";

vi.mock("@/server/runtime/connection", async (original) => {
  const { currentRuntimeConnectionMock } = await import("../helpers/runtime-connection-mocks");
  return currentRuntimeConnectionMock(
    await original<typeof import("@/server/runtime/connection")>(),
    {
      authorityForRuntime: vi.fn((id: string) => sessionAuthority(id, `${id}-connection`, 1)),
      runtimeHasCapability: vi.fn(() => false),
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
      (...args: Parameters<typeof sendRuntimeCommand>) =>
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

it.each([0, 1000])(
  "releases non-live coordinators immediately after auto approval despite %i unrelated retry candidates",
  async (backlog) => {
    const session = await seedSchedulerRuntime(db, "a");
    const first = await seedQueuedApprovedPlan(db, { sourceRuntimeId: "a", targetRuntimeId: "a" });
    const second = await seedQueuedApprovedPlan(db, {
      sourceRuntimeId: "a",
      targetRuntimeId: "a",
      project: first,
    });

    await db
      .update(runtimes)
      .set({
        accountId: first.accountId,
        assigneeUserId: null,
        safetyCheckAt: null,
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
    if (backlog) {
      const { seedSlackTaskChannelusedSchedulerBacklog } =
        await import("../helpers/scheduler-backlog");
      await seedSlackTaskChannelusedSchedulerBacklog(db, "a", backlog);
    }
    const round = await seedAutomaticPlanRound(db, first);
    const laterRound = await seedAutomaticPlanRound(db, second);
    await db.delete(schedulerWakeups);
    const errors: Error[] = [];
    const stages: string[] = [];
    const worker = startSchedulerWorker(db, {
      now: () => NOW,
      localSessions: () => [session],
      slots: 1,
      onError: (error) => {
        errors.push(error);
      },
      deps: {
        afterStage: (index) => {
          stages.push(String(index));
          return Promise.resolve();
        },
      },
    });
    const phase = async (taskId: string) =>
      (await db.select().from(taskStates).where(eq(taskStates.taskId, taskId)))[0]?.phase;
    try {
      await worker.poll();
      expect(stages).toEqual([]);
      await settleRoundIfTerminal(db, {
        validationId: round.validationId,
        status: "completed",
        summary: "PASS",
      });
      await settleRoundIfTerminal(db, {
        validationId: laterRound.validationId,
        status: "completed",
        summary: "PASS",
      });
      // A validator-completion driver releases the settled Plan directly, without a scheduler task claim.
      await releaseApprovedPlan(db, { taskId: first.taskId });
      await releaseApprovedPlan(db, { taskId: second.taskId });
      expect(
        (await db.select().from(plans).where(eq(plans.id, round.planId)))[0]?.approvalStatus,
      ).toBe("approved");
      expect(await phase(first.taskId)).toBe("execute");
      expect(await phase(second.taskId)).toBe("execute");
      await vi.advanceTimersByTimeAsync(999);
      expect(stages).toEqual([]);
      expect(await phase(first.taskId)).toBe("execute");
      await vi.advanceTimersByTimeAsync(1);
      await worker.poll();
      // stop() resolves once the claimed pass and its wakeup completion finish.
      await worker.stop();
      expect((await db.select().from(schedulerWakeups))[0]?.leaseToken ?? null).toBeNull();
      expect(
        errors.map((error) => (error.cause instanceof Error ? error.cause.message : error.message)),
      ).toEqual([]);
      expect(await phase(first.taskId)).toBe("execute");
      expect(await phase(second.taskId)).toBe("execute");
    } finally {
      await worker.stop();
    }
  },
);
