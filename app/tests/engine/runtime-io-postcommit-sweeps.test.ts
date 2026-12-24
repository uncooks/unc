import { currentRuntimeConnectionMock } from "../helpers/runtime-connection-mocks";
import * as runtimeConnection from "@/server/runtime/connection";
import * as runtimeCommands from "@/server/runtime/commands";
import { updateTaskPolicy } from "../helpers/fixtures";
/* eslint-disable @typescript-eslint/no-restricted-types -- production mutation callbacks pass their transaction handle as AppDb. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import {
  agentDataRemovals,
  agents,
  pendingAgentInputs,
  taskEffects,
  tasks,
} from "@/server/db/schema";
import { assertRuntimeIoOutsideTransaction } from "@/server/db/transaction-scope";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { cancelCreatedTask } from "@/server/engine/task-cancel";
import { ensurePendingInputsDrainableForTask } from "@/server/engine/delivery";
import { ensureAgentRunningForPendingInput } from "@/server/engine/dormancy-wake";
import { mcpAskUser } from "@/server/engine/todo-create";
import { mcpSetTaskProgress } from "@/server/engine/goal-tools";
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
import { acceptRuntimeCommand, checkedSpyOn } from "../helpers/runtime-command-mocks";

vi.mock("@/server/runtime/connection", { spy: true });
vi.mock("@/server/runtime/commands", { spy: true });
vi.mock("@/server/task-state/effects/dispatcher", { spy: true });
const runtimeCommand = checkedSpyOn(runtimeCommands, "sendRuntimeCommand");

let database: Awaited<ReturnType<typeof createTestDatabase>>;
beforeEach(async () => {
  const runtimeFixture = currentRuntimeConnectionMock(runtimeConnection);
  vi.mocked(runtimeConnection.isRuntimeConnected).mockReturnValue(true);
  vi.mocked(runtimeConnection.runtimeHasCapability).mockReturnValue(false);
  vi.mocked(runtimeConnection.authorityForRuntime).mockImplementation(
    runtimeFixture.authorityForRuntime,
  );
  database = await createTestDatabase();
  vi.mocked(runEffectSweep).mockClear();
  vi.stubEnv("WORKTREE_SWEEP_DISABLED", "true");
  runtimeCommand.mockReset().mockImplementation(async (...args) => {
    assertRuntimeIoOutsideTransaction(args[1].type);
    const ack = await acceptRuntimeCommand(...args);
    return args[1].type === "RemoveCheckout" ? { ...ack, result: { done: true } } : ack;
  });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await destroyTestDatabase(database.pglite);
});

describe("fenced runtime sweeps", () => {
  it.each([1, MAX_EFFECT_INTENTS + 1])(
    "cancel_task records every removal in the closing transaction for %s goal owners",
    async (count) => {
      const { db } = database;
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskStatus: "created",
        coordinatorState: "unknown",
      });
      await updateTaskPolicy(db, s.taskId, { kind: "goal" });
      const { runtimeId } = await createTestRuntime(db, {
        accountId: s.accountId,
      });
      const session = await connectTestRuntime(db, runtimeId);
      await db
        .update(agents)
        .set({ runtimeId, turnIncarnationId: crypto.randomUUID() })
        .where(eq(agents.id, s.coordinator.id));
      if (count > 1) {
        await db.insert(agents).values(
          Array.from({ length: count - 1 }, (_, index) => ({
            taskId: s.taskId,
            roleId: s.coordinatorRoleId,
            runtimeId,
            state: "unknown" as const,
            turnIncarnationId: crypto.randomUUID(),
            worktreePath: "",
            branchName: "child",
            wireName: `owner_${String(index + 1)}`,
            instanceIndex: index + 2,
            agentConfig: { type: "claude", model: "sonnet" } as const,
          })),
        );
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
          const requests = await tx
            .select()
            .from(agentDataRemovals)
            .where(eq(agentDataRemovals.runtimeId, runtimeId));
          expect(requests).toHaveLength(count);
          expect(requests.every((row) => row.scope === "checkout")).toBe(true);
          expect(runEffectSweep).not.toHaveBeenCalled();
          expect(sendRuntimeCommand).not.toHaveBeenCalled();
        }),
      );
      expect(queued).toHaveLength(0);
      const before = await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId));
      expect(
        before.filter(
          (effect) => effect.effectKind === "worktree_cleanup" || effect.effectKind === "db_repair",
        ),
      ).toEqual([]);
      if (count > 1) return;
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
          .mock.calls.filter(([, command]) => command.type === "RemoveCheckout")
          .map(([, command]) => command),
      ).toEqual([{ type: "RemoveCheckout", agentId: s.coordinator.id }]);
      expect(await db.select().from(agentDataRemovals)).toEqual([]);
    },
  );

  it("keeps a queued worker shutdown when task closure cannot reach a runtime", async () => {
    const { db } = database;
    const s = await scaffoldTask(db, { taskStatus: "running", withWorker: true });
    if (!s.worker) throw new Error("worker missing");
    const agentId = s.worker.id;
    const queuedAt = new Date();
    await db
      .update(agents)
      .set({
        runtimeId: null,
        dreamingQueuedAt: queuedAt,
        shutdownRequestedAt: null,
        turnIncarnationId: crypto.randomUUID(),
        worktreePath: "/tmp/worker-without-runtime",
      })
      .where(eq(agents.id, agentId));

    expect(
      await claimTaskCloseTransition(db, s.taskId, {
        status: "cancelled",
        cause: "user",
        commandId: "cancel-with-queued-worker-shutdown",
        ingress: "browser",
      }),
    ).not.toBeNull();

    const [worker] = await db.select().from(agents).where(eq(agents.id, agentId));
    expect(worker).toMatchObject({
      shutdownRequestedAt: queuedAt,
      dreamingQueuedAt: null,
      turnIncarnationId: null,
      worktreePath: "",
    });
    expect(
      await db.select().from(agentDataRemovals).where(eq(agentDataRemovals.agentId, agentId)),
    ).toEqual([]);
  });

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
