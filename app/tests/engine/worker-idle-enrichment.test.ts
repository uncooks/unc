import { describe, expect, it, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import { agents, pendingAgentInputs, runtimes, tasks, todos } from "@/server/db/schema";
import { maybeNotifyCoordinatorForWorkerSignal } from "@/server/runtime/signals/agent-state";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { ulid } from "ulid";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { readTaskStatus } from "../helpers/task-lifecycle";
import { RETIRED_STOP_REASON } from "@/server/db/lifecycle";
import { resolveTaskState } from "@/server/task-state/resolve";

beforeEach(() => {
  process.env.VITEST = "true";
});

describe("worker-idle enrichment", () => {
  it("emits nothing when a worker goes idle after completing a kind='todo' (nudge removed)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "working", workerState: "working" });
      if (!s.worker) throw new Error("worker scaffold");

      const todoId = ulid();
      await db.insert(todos).values({
        id: todoId,
        taskId: s.taskId,
        seq: 1,
        content: "research question X",
        completed: true,
        resolution: "the answer is 42",
        createdByAgentId: s.worker.id,
        completedAt: new Date(),
        kind: "todo",
        targetType: "agent",
        targetAgentId: s.worker.id,
      });

      await maybeNotifyCoordinatorForWorkerSignal({
        type: "AgentStateChanged",
        agentId: String(s.worker.id),
        state: { newState: "idle" },
      });

      // The worker_todo_completed nudge was removed — a worker going idle,
      // even right after completing a todo, no longer notifies the coordinator.
      const pending = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, s.coordinator.id));
      expect(pending.length).toBe(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("emits nothing when the only recent completion is a blocker todo (has its own delivery path)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "working", workerState: "working" });
      if (!s.worker) throw new Error("worker scaffold");

      const blockerTodoId = ulid();
      await db.insert(todos).values({
        id: blockerTodoId,
        taskId: s.taskId,
        seq: 1,
        content: "BLOCKER TASK: unblock peer",
        completed: true,
        resolution: "unblocked",
        createdByAgentId: s.coordinator.id,
        completedAt: new Date(),
        kind: "blocker",
        targetType: "agent",
        targetAgentId: s.worker.id,
      });

      await maybeNotifyCoordinatorForWorkerSignal({
        type: "AgentStateChanged",
        agentId: String(s.worker.id),
        state: { newState: "idle" },
      });

      // No kind='todo' completion to enrich, and the bare worker-idle nudge is
      // suppressed — the coordinator must receive nothing.
      const pending = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, s.coordinator.id));
      expect(pending.length).toBe(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("emits nothing for assignment todos (parentTodoId set)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "working", workerState: "working" });
      if (!s.worker) throw new Error("worker scaffold");

      const parentId = ulid();
      const delegatedId = ulid();
      await db.insert(todos).values([
        {
          id: parentId,
          taskId: s.taskId,
          seq: 1,
          content: "BLOCKER TASK: parent",
          completed: false,
          createdByAgentId: s.worker.id,
          kind: "blocker",
          targetType: "agent",
          targetAgentId: s.coordinator.id,
        },
        {
          id: delegatedId,
          taskId: s.taskId,
          seq: 2,
          content: "delegated child",
          completed: true,
          resolution: "done",
          parentTodoId: parentId,
          createdByAgentId: s.coordinator.id,
          completedAt: new Date(),
          kind: "assignment",
          targetType: "agent",
          targetAgentId: s.worker.id,
        },
      ]);

      await maybeNotifyCoordinatorForWorkerSignal({
        type: "AgentStateChanged",
        agentId: String(s.worker.id),
        state: { newState: "idle" },
      });

      // Only an assignment completion exists (its own delivery path), and the
      // bare worker-idle nudge is suppressed — coordinator receives nothing.
      const pending = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, s.coordinator.id));
      expect(pending.length).toBe(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("worker-exit coordinator notification", () => {
  it("emits worker_exited only on error exits", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "working", workerState: "working" });
      if (!s.worker) throw new Error("worker scaffold");

      await maybeNotifyCoordinatorForWorkerSignal({
        type: "AgentExited",
        agentId: String(s.worker.id),
        exitCode: 1,
        signal: null,
        exitReason: "error",
      });

      const pending = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, s.coordinator.id));
      expect(pending.length).toBe(1);
      expect(pending[0]?.kind).toBe("worker_exited");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("reports a dropped exit notice as undelivered, and throws when durable delivery is required", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "unknown", workerState: "working" });
      if (!s.worker) throw new Error("worker scaffold");
      await db
        .update(agents)
        .set({ pid: null, intentionalStopAt: new Date(), stopReason: RETIRED_STOP_REASON })
        .where(eq(agents.id, s.coordinator.id));
      const exited = {
        type: "AgentExited" as const,
        agentId: String(s.worker.id),
        exitCode: 1,
        signal: null,
        exitReason: "error" as const,
      };

      await expect(
        maybeNotifyCoordinatorForWorkerSignal(exited, undefined, db, {
          notificationId: "runtime-agent-exit:retired-coordinator",
          throwOnFailure: true,
        }),
      ).rejects.toThrow(/Coordinator notification not delivered: .* is retired/);
      expect(await maybeNotifyCoordinatorForWorkerSignal(exited, undefined, db)).toBe(false);
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, s.coordinator.id)),
      ).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("suppresses the notification for clean exits", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "working", workerState: "working" });
      if (!s.worker) throw new Error("worker scaffold");

      await maybeNotifyCoordinatorForWorkerSignal({
        type: "AgentExited",
        agentId: String(s.worker.id),
        exitCode: 0,
        signal: null,
        exitReason: "clean",
      });

      const pending = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, s.coordinator.id));
      expect(pending.length).toBe(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("suppresses the notification for stopped (user-initiated) exits", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "working", workerState: "working" });
      if (!s.worker) throw new Error("worker scaffold");

      await maybeNotifyCoordinatorForWorkerSignal({
        type: "AgentExited",
        agentId: String(s.worker.id),
        exitCode: null,
        signal: "SIGTERM",
        exitReason: "stopped",
      });

      const pending = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, s.coordinator.id));
      expect(pending.length).toBe(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("worker signal preserves a queue-released review task", () => {
  it("queues the error notice without releasing assessment ownership", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // Task parked in review with its coordinator shut down to free the queue slot.
      const s = await scaffoldTask(db, {
        taskStatus: "review",
        coordinatorState: "unknown",
        workerState: "errored",
      });
      if (!s.worker) throw new Error("worker scaffold");
      const { runtimeId } = await createTestRuntime(db, {
        accountId: s.accountId,
      });
      const connectionId = crypto.randomUUID();
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: connectionId,
          activeConnectionSeq: 1,
        })
        .where(eq(runtimes.id, runtimeId));
      await db
        .update(agents)
        .set({
          runtimeId,
          executionGeneration: 4,
          turnIncarnationId: crypto.randomUUID(),
          state: "unknown",
          pid: null,
        })
        .where(eq(agents.id, s.coordinator.id));
      await db
        .update(agents)
        .set({
          runtimeId,
          executionGeneration: 7,
          turnIncarnationId: crypto.randomUUID(),
          state: "errored",
          pid: null,
        })
        .where(eq(agents.id, s.worker.id));
      const releasedAt = new Date();
      await db
        .update(tasks)
        .set({ runtimeId, dormantReleasedAt: releasedAt })
        .where(eq(tasks.id, s.taskId));
      const assessing = await resolveTaskState(db, s.taskId);
      if (!assessing) throw new Error("assessment fixture missing");

      await expect(
        maybeNotifyCoordinatorForWorkerSignal(
          {
            type: "AgentStateChanged",
            agentId: String(s.worker.id),
            state: { newState: "errored", errorType: "crash" },
          },
          sessionAuthority(runtimeId, connectionId, 1),
          db,
        ),
      ).resolves.toBe(true);

      const task = (await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1))[0];
      expect(task?.dormantReleasedAt).toEqual(releasedAt);
      expect(await readTaskStatus(db, task?.id)).toBe("review");
      expect(await resolveTaskState(db, s.taskId)).toMatchObject({
        revision: assessing.revision,
        phase: "assess",
        assessMode: "deliverable",
      });
      const notices = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, s.coordinator.id));
      expect(notices).toHaveLength(1);
      expect(notices[0]).toMatchObject({ kind: "worker_errored" });
      expect(notices[0]?.payload).toContain(s.worker.wireName);
      const [worker] = await db.select().from(agents).where(eq(agents.id, s.worker.id));
      expect(worker?.errorCoordinatorNotifiedAt).toBeInstanceOf(Date);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
