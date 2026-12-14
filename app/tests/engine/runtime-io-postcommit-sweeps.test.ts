import { updateTaskPolicy } from "../helpers/fixtures";
/* eslint-disable @typescript-eslint/no-restricted-types -- production mutation callbacks pass their transaction handle as AppDb. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import { agents, pendingAgentInputs, taskEffects, tasks } from "@/server/db/schema";
import { assertRuntimeIoOutsideTransaction } from "@/server/db/transaction-scope";
import { cancelCreatedTask } from "@/server/engine/task-cancel";
import { ensurePendingInputsDrainableForTask } from "@/server/engine/delivery";
import { ensureAgentRunningForPendingInput } from "@/server/engine/dormancy-wake";
import { mcpAskUser } from "@/server/engine/todo-create";
import { mcpSetTaskProgress } from "@/server/engine/goal-tools";
import { terminalTeardownBackfillKey } from "@/server/engine/terminal-teardown-backfill";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { MAX_EFFECT_INTENTS } from "@/server/task-state/inert-input";
import {
  deferredPostCommitWork,
  deferredPendingInputTargets,
  type DeferredPostCommitWork,
} from "@/server/task-state/effects/deferred-dispatch";
import { runRuntimeServicePass } from "@/server/scheduler/runtime-service-pass";
import { claimDueWakeups, completeWakeup } from "@/server/scheduler/wakeups";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { buildMcpSession, scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime, connectTestRuntime } from "../helpers/runtime-fixtures";
import { acceptRuntimeCommand } from "../helpers/runtime-command-mocks";

vi.mock("@/server/runtime/connection", async (original) => {
  const { currentRuntimeConnectionMock } = await import("../helpers/runtime-connection-mocks");
  return currentRuntimeConnectionMock(
    await original<typeof import("@/server/runtime/connection")>(),
  );
});
vi.mock("@/server/runtime/commands", async (original) => {
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  return {
    ...(await original<typeof import("@/server/runtime/commands")>()),
    sendRuntimeCommand: checkedRuntimeCommandMock(),
  };
});
vi.mock("@/server/task-state/effects/dispatcher", async (original) => {
  const actual = await original<typeof import("@/server/task-state/effects/dispatcher")>();
  return { ...actual, runEffectSweep: vi.fn(actual.runEffectSweep) };
});

let database: Awaited<ReturnType<typeof createTestDatabase>>;
beforeEach(async () => {
  database = await createTestDatabase();
  vi.mocked(runEffectSweep).mockClear();
  vi.stubEnv("WORKTREE_SWEEP_DISABLED", "true");
  vi.mocked(sendRuntimeCommand)
    .mockReset()
    .mockImplementation(async (...args) => {
      assertRuntimeIoOutsideTransaction(args[1].type);
      return acceptRuntimeCommand(...args);
    });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await destroyTestDatabase(database.pglite);
});

describe("fenced runtime sweeps", () => {
  it.each([1, MAX_EFFECT_INTENTS + 1])(
    "cancel_task defers cleanup and the teardown continuation for %s owners",
    async (count) => {
      const { db } = database;
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskStatus: "created",
        coordinatorState: "unknown",
      });
      const { runtimeId } = await createTestRuntime(db, {
        accountId: s.accountId,
      });
      const session = await connectTestRuntime(db, runtimeId);
      await db
        .update(agents)
        .set({ runtimeId, turnIncarnationId: crypto.randomUUID() })
        .where(eq(agents.id, s.coordinator.id));
      for (let index = 1; index < count; index++) {
        await db.insert(agents).values({
          taskId: s.taskId,
          roleId: s.coordinatorRoleId,
          runtimeId,
          state: "unknown",
          turnIncarnationId: crypto.randomUUID(),
          worktreePath: `/tree/${index}`,
          branchName: "child",
          wireName: `owner_${index}`,
          instanceIndex: index + 1,
          agentConfig: { type: "claude", model: "sonnet" },
        });
      }
      const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
      if (!task) throw new Error("task missing");
      const queued: DeferredPostCommitWork[] = [];
      await deferredPostCommitWork.run(queued, () =>
        db.transaction(async (tx) => {
          await cancelCreatedTask(tx as unknown as AppDb, {
            task,
            projectId: s.projectId,
            agentId: s.coordinator.id,
          });
          expect(runEffectSweep).not.toHaveBeenCalled();
          expect(sendRuntimeCommand).not.toHaveBeenCalled();
        }),
      );
      expect(queued).toHaveLength(1);
      const before = await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId));
      const continuation = before.find(
        (effect) =>
          effect.effectKind === "db_repair" &&
          JSON.stringify(effect.payload).includes(terminalTeardownBackfillKey(s.taskId)),
      );
      if (count > MAX_EFFECT_INTENTS) expect(continuation).toBeDefined();
      await queued[0]?.run(db);
      const options = vi.mocked(runEffectSweep).mock.calls[0]?.[1];
      if (continuation) expect(options?.effectIds).toContain(continuation.id);
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
      const now = new Date();
      const [wake] = await claimDueWakeups(db, {
        lane: "service",
        localSessions: [session],
        limit: 1,
        now,
      });
      if (!wake) throw new Error("missing durable cleanup wake");
      const result = await runRuntimeServicePass(wake, { db, now: () => now });
      expect(
        await completeWakeup(db, runtimeId, wake.leaseToken, {
          ...result,
          lane: "service",
          failed: false,
          now,
        }),
      ).toBe(true);

      expect(
        vi
          .mocked(sendRuntimeCommand)
          .mock.calls.some(([, command]) => command.type === "RemoveWorktree"),
      ).toBe(true);
      const after = await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId));
      expect(after.filter((effect) => effect.effectKind === "worktree_cleanup")).toHaveLength(
        count,
      );
    },
  );

  it("set_task_progress runs its persisted goal_reached_publish effect after commit", async () => {
    const { db } = database;
    const s = await scaffoldTask(db, {
      withWorker: false,
      taskStatus: "running",
      coordinatorState: "working",
    });
    await updateTaskPolicy(db, s.taskId, { kind: "goal" });

    const session = buildMcpSession(s, "coordinator", {
      taskKind: "goal",
      isGoalie: true,
      scopeTaskId: s.taskId,
    });
    const queued: DeferredPostCommitWork[] = [];
    await deferredPostCommitWork.run(queued, () =>
      db.transaction(async (tx) => {
        await mcpSetTaskProgress(tx as unknown as AppDb, session, { pct: 100, note: "Reached" });
        expect(runEffectSweep).not.toHaveBeenCalled();
        expect(sendRuntimeCommand).not.toHaveBeenCalled();
      }),
    );
    const [effect] = (
      await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId))
    ).filter((effect) => effect.effectKind === "goal_reached_publish");
    expect(effect).toBeDefined();
    expect(queued).toHaveLength(1);
    await queued[0]?.run(db);
    expect(runEffectSweep).toHaveBeenCalledOnce();
    expect(vi.mocked(runEffectSweep).mock.calls[0]?.[1]?.effectIds).toEqual([effect?.id]);
    assertRuntimeIoOutsideTransaction("after goal publication");
  });

  it("not_dormant redrain and resumed fan-out queue distinct targets under a fence", async () => {
    const { db } = database;
    const s = await scaffoldTask(db, {
      withWorker: true,
      taskStatus: "running",
      coordinatorState: "working",
      workerState: "working",
    });
    if (!s.worker) throw new Error("worker missing");
    const ids = [s.coordinator.id, s.worker.id];
    const inputIds = [ulid(), ulid()];
    for (const [index, agentId] of ids.entries())
      await db.insert(pendingAgentInputs).values({
        id: inputIds[index] ?? ulid(),
        taskId: s.taskId,
        targetAgentId: agentId,
        kind: "review_notice",
        payload: "Wake",
      });
    const targets = new Set<number>();
    await deferredPendingInputTargets.run(targets, () =>
      db.transaction(async (tx) => {
        const result = await ensureAgentRunningForPendingInput(
          tx as unknown as AppDb,
          inputIds[0] ?? "missing",
        );
        expect(result.verdict).toBe("not_dormant");
        // The transaction's own collector holds the targets until commit.
        const queued = deferredPendingInputTargets.getStore();
        expect([...(queued ?? [])]).toEqual([s.coordinator.id]);
        await ensurePendingInputsDrainableForTask(tx as unknown as AppDb, s.taskId);
        expect([...(queued ?? [])].sort()).toEqual([...ids].sort());
        expect(targets.size).toBe(0);
        expect(sendRuntimeCommand).not.toHaveBeenCalled();
      }),
    );
    // Committed, the transaction hands them to the surrounding capture.
    expect([...targets].sort()).toEqual([...ids].sort());
    expect(
      await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, s.taskId)),
    ).toHaveLength(2);
  });
  it("goal-child ask_user durably arms the goalie notice and dispatches it after commit", async () => {
    const { db } = database;
    const goal = await scaffoldTask(db, {
      withWorker: false,
      taskStatus: "running",
      coordinatorState: "working",
    });
    await updateTaskPolicy(db, goal.taskId, { kind: "goal" });
    const child = await scaffoldTask(db, {
      accountId: goal.accountId,
      userId: goal.userId,
      withWorker: false,
      taskStatus: "running",
      coordinatorState: "working",
      taskNumber: 2,
    });
    await updateTaskPolicy(db, child.taskId, {
      projectId: goal.projectId,
      goalTaskId: goal.taskId,
      relatedTaskId: goal.taskId,
    });
    child.projectId = goal.projectId;
    const { runtimeId } = await createTestRuntime(db, {
      accountId: goal.accountId,
    });
    await db
      .update(agents)
      .set({ runtimeId, pid: 42, turnIncarnationId: crypto.randomUUID() })
      .where(eq(agents.id, goal.coordinator.id));
    await connectTestRuntime(db, runtimeId);
    const session = buildMcpSession(child, "coordinator", { scopeTaskId: goal.taskId });
    const queued: DeferredPostCommitWork[] = [];
    await deferredPostCommitWork.run(queued, () =>
      db.transaction(async (tx) => {
        await mcpAskUser(tx as unknown as AppDb, session, {
          user: "testuser",
          questions: [{ content: "Approve the child?" }],
        });
        expect(runEffectSweep).not.toHaveBeenCalled();
        expect(sendRuntimeCommand).not.toHaveBeenCalled();
      }),
    );
    expect(queued).toHaveLength(1);
    const [notice] = (
      await db.select().from(taskEffects).where(eq(taskEffects.taskId, child.taskId))
    ).filter((effect) => effect.effectKind === "db_repair" && effect.state === "pending");
    if (!notice) throw new Error("missing durable goalie notice");
    const repairKey =
      notice.payload && typeof notice.payload === "object" && "repairKey" in notice.payload
        ? notice.payload.repairKey
        : null;
    expect(repairKey).toEqual(expect.stringContaining("goal_question_notice:"));
    await queued[0]?.run(db);
    expect(runEffectSweep).toHaveBeenCalledOnce();
    expect(vi.mocked(runEffectSweep).mock.calls[0]?.[1]?.effectIds).toEqual([notice.id]);
    const pending = await db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.targetAgentId, goal.coordinator.id));
    expect(pending).toHaveLength(1);
    expect(pending[0]?.payload).toContain("A goal child escalated a question");
  });
});
