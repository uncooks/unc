import { beforeEach, describe, expect, it } from "vitest";
import WebSocket from "../helpers/runtime-test-websocket";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { agents, events, pendingAgentInputs, runtimes, taskEffects } from "@/server/db/schema";
import { admitClosedTaskInputsForReopen } from "@/server/engine/closed-task-input-admission";
import { insertPendingAgentInput } from "@/server/engine/pending-input-insert";
import {
  consumeDeliveredInput,
  purgeClosedTaskPendingInputOrphans,
  terminallyRemovePendingInput,
} from "@/server/engine/pending-input-outbox";
import { ensureAgentRunningForPendingInput } from "@/server/engine/dormancy-wake";
import { nudgePhaseAllows } from "@/server/engine/planning-nudges";
import { dispatchPendingInputsForAgent } from "@/server/engine/delivery";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { resolveTaskState } from "@/server/task-state/resolve";
import { createTestDatabase, destroyTestDatabase, observeTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { waitFor } from "../helpers/assert";
import { signalEnvelope } from "../helpers/runtime-signal";
import { startRuntimeWsTestServer } from "../helpers/runtime-ws-server";
import { isRuntimeConnected, resetRuntimeConnectionsForTests } from "@/server/runtime/connection";

beforeEach(() => {
  resetRuntimeConnectionsForTests();
});

async function connectRuntime(
  port: number,
  runtimeId: string,
  apiKey: string,
  connectionId: string,
): Promise<{ ws: WebSocket; sentCommands: number[] }> {
  const sentCommands: number[] = [];
  const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/runtime`);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  ws.on("message", () => sentCommands.push(1));
  ws.send(
    JSON.stringify(
      signalEnvelope({
        type: "Handshake",
        store: { encrypted: false, tokenKid: null },
        connectionId,
        runtimeId,
        apiKey,
        version: "test",
        availableAdapters: [
          { id: "claude", name: "Claude", models: [{ efforts: [], id: "opus" }] },
        ],
        capabilities: [],
      }),
    ),
  );
  await waitFor(() => isRuntimeConnected(runtimeId), {
    timeout: 5_000,
    message: "runtime did not finish its handshake",
  });
  return { ws, sentCommands };
}

function closeSocket(ws: WebSocket): Promise<void> {
  return new Promise((resolve) => {
    if (ws.readyState === WebSocket.CLOSED) {
      resolve();
      return;
    }
    ws.once("close", () => {
      resolve();
    });
    ws.terminate();
  });
}

describe("pending input lifecycle", () => {
  it.each(["consumed", "suppressed", "claimed"] as const)(
    "classifies an input already %s at the wake boundary",
    async (status) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const task = await scaffoldTask(db, {
          taskStatus: "running",
          withWorker: true,
          coordinatorState: "working",
        });
        const [agent] = await db.select().from(agents).where(eq(agents.id, task.coordinator.id));
        if (!agent) throw new Error("coordinator missing");
        const inputId = ulid();
        const deliveryAttemptId = ulid();
        const spawnIncarnationId = ulid();
        const expectedOwner = { taskId: task.taskId, targetAgentId: task.coordinator.id };
        await db.transaction(async (tx) => {
          await insertPendingAgentInput(
            tx,
            {
              id: inputId,
              ...expectedOwner,
              kind: "review_notice",
              payload: "notice with durable transcript coverage",
              dispatchClaimedAt: new Date(),
              deliveryAttemptId,
              sentSpawnIncarnationId: spawnIncarnationId,
            },
            { emit: { kind: "review_notice" } },
          );
        });
        // The prompt's transcript and pending row are committed before dispatch/consumption.
        expect(
          (await db.select().from(events).where(eq(events.eventType, "SystemInput"))).some(
            (event) =>
              event.payload.type === "SystemInput" &&
              event.payload.pendingInputId === inputId &&
              event.agentId === expectedOwner.targetAgentId &&
              event.taskId === expectedOwner.taskId,
          ),
        ).toBe(true);
        if (status === "consumed") {
          expect(
            await consumeDeliveredInput(db, {
              agentId: task.coordinator.id,
              executionGeneration: agent.executionGeneration,
              spawnIncarnationId,
              deliveryAttemptId,
            }),
          ).toBe(true);
        } else if (status === "suppressed") {
          expect(
            await terminallyRemovePendingInput(db, {
              identity: {
                id: inputId,
                deliveryAttemptId,
                sentSpawnIncarnationId: spawnIncarnationId,
              },
              reason: "dropped",
              runtimeCopySettled: true,
            }),
          ).toMatchObject({ removed: true });
        }
        const opts = { expectedOwner, redrainIfNotDormant: false };
        expect(await ensureAgentRunningForPendingInput(db, inputId, opts)).toMatchObject({
          verdict:
            status === "consumed" ? "settled" : status === "claimed" ? "in_flight" : "refused",
          resumed: false,
        });
        if (status === "consumed") {
          const observed = observeTestDatabase(pglite);
          const legacy = await ensureAgentRunningForPendingInput(observed.db, inputId);
          expect(observed.queries.some(({ sql }) => sql.includes('from "events"'))).toBe(false);
          expect(legacy).toMatchObject({ verdict: "refused" });
          expect(
            await ensureAgentRunningForPendingInput(db, inputId, {
              ...opts,
              expectedOwner: { ...expectedOwner, taskId: "foreign-task" },
            }),
          ).toMatchObject({ verdict: "refused" });
          expect(
            await ensureAgentRunningForPendingInput(db, inputId, {
              ...opts,
              expectedOwner: { ...expectedOwner, targetAgentId: task.worker?.id ?? -1 },
            }),
          ).toMatchObject({ verdict: "refused" });
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("keeps a claimed notice with an invalid goal-child source refused", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const task = await scaffoldTask(db, {
        taskStatus: "running",
        withWorker: false,
        coordinatorState: "working",
      });
      const inputId = ulid();
      await db.transaction(async (tx) => {
        await insertPendingAgentInput(
          tx,
          {
            id: inputId,
            taskId: task.taskId,
            targetAgentId: task.coordinator.id,
            kind: "goal_child_notice",
            sourceChildTaskId: task.taskId,
            payload: "invalid child source",
            dispatchClaimedAt: new Date(),
            deliveryAttemptId: ulid(),
            sentSpawnIncarnationId: ulid(),
          },
          { emit: { kind: "goal_child_notice" } },
        );
      });
      expect(
        await ensureAgentRunningForPendingInput(db, inputId, {
          expectedOwner: { taskId: task.taskId, targetAgentId: task.coordinator.id },
        }),
      ).toMatchObject({ verdict: "refused", resumed: false });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses an unknown or consumed-but-unwitnessed pending input", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      expect(await ensureAgentRunningForPendingInput(db, ulid())).toMatchObject({
        verdict: "refused",
      });
      const task = await scaffoldTask(db, {
        taskStatus: "running",
        withWorker: false,
        coordinatorState: "working",
      });
      const [agent] = await db.select().from(agents).where(eq(agents.id, task.coordinator.id));
      if (!agent) throw new Error("coordinator missing");
      const inputId = ulid();
      const deliveryAttemptId = ulid();
      const spawnIncarnationId = ulid();
      await db.insert(pendingAgentInputs).values({
        id: inputId,
        taskId: task.taskId,
        targetAgentId: task.coordinator.id,
        kind: "review_notice",
        payload: "legacy input with no transcript witness",
        dispatchClaimedAt: new Date(),
        deliveryAttemptId,
        sentSpawnIncarnationId: spawnIncarnationId,
      });
      expect(
        await consumeDeliveredInput(db, {
          agentId: task.coordinator.id,
          executionGeneration: agent.executionGeneration,
          spawnIncarnationId,
          deliveryAttemptId,
        }),
      ).toBe(true);
      expect(
        await ensureAgentRunningForPendingInput(db, inputId, {
          expectedOwner: { taskId: task.taskId, targetAgentId: task.coordinator.id },
        }),
      ).toMatchObject({ verdict: "refused" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("purges a completed task but keeps a failed task's outbox resumable", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const completed = await scaffoldTask(db, {
        withWorker: false,
        taskStatus: "running",
        taskNumber: 3101,
        taskSlug: "completed-pending-input",
      });
      const failed = await scaffoldTask(db, {
        withWorker: false,
        taskStatus: "running",
        taskNumber: 3102,
        taskSlug: "failed-pending-input",
      });
      const cancelled = await scaffoldTask(db, {
        withWorker: false,
        taskStatus: "running",
        taskNumber: 3103,
        taskSlug: "cancelled-pending-input",
      });
      await db.insert(pendingAgentInputs).values([
        {
          id: ulid(),
          taskId: completed.taskId,
          targetAgentId: completed.coordinator.id,
          payload: "obsolete after success",
          kind: "review_notice",
        },
        {
          id: ulid(),
          taskId: failed.taskId,
          targetAgentId: failed.coordinator.id,
          payload: "needed after failure resumes",
          kind: "review_notice",
        },
        {
          id: ulid(),
          taskId: cancelled.taskId,
          targetAgentId: cancelled.coordinator.id,
          payload: "obsolete after cancellation",
          kind: "review_notice",
        },
      ]);
      await db.insert(taskEffects).values([
        {
          id: ulid(),
          taskId: completed.taskId,
          effectKind: "agent_spawn_request",
          target: `${String(completed.coordinator.id)}:0`,
          originCycle: 1,
          payload: { restartBudget: "charge" },
        },
        {
          id: ulid(),
          taskId: completed.taskId,
          effectKind: "db_repair",
          target: "999:0",
          originCycle: 1,
          payload: { repairKey: "agent_spawn:999:0" },
        },
        {
          id: ulid(),
          taskId: failed.taskId,
          effectKind: "agent_spawn_request",
          target: `${String(failed.coordinator.id)}:0`,
          originCycle: 1,
          payload: { restartBudget: "charge" },
        },
        {
          id: ulid(),
          taskId: cancelled.taskId,
          effectKind: "agent_spawn_request",
          target: `${String(cancelled.coordinator.id)}:0`,
          originCycle: 1,
          payload: { restartBudget: "charge" },
        },
      ]);

      const completedState = await resolveTaskState(db, completed.taskId);
      const failedState = await resolveTaskState(db, failed.taskId);
      const cancelledState = await resolveTaskState(db, cancelled.taskId);
      if (!completedState || !failedState || !cancelledState) {
        throw new Error("task lifecycle state missing");
      }
      await claimTaskCloseTransition(db, completed.taskId, {
        status: "completed",
        cause: "user",
        commandId: `complete-with-outbox:${completed.taskId}`,
        ingress: "browser",
        expectedRevision: completedState.revision,
      });
      await claimTaskCloseTransition(db, failed.taskId, {
        status: "failed",
        cause: "runtime",
        commandId: `fail-with-outbox:${failed.taskId}`,
        ingress: "browser",
        expectedRevision: failedState.revision,
      });
      await claimTaskCloseTransition(db, cancelled.taskId, {
        status: "cancelled",
        cause: "user",
        commandId: `cancel-with-outbox:${cancelled.taskId}`,
        ingress: "browser",
        expectedRevision: cancelledState.revision,
      });

      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.taskId, completed.taskId)),
      ).toEqual([]);
      expect(
        await db
          .select({ payload: pendingAgentInputs.payload })
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.taskId, failed.taskId)),
      ).toEqual([{ payload: "needed after failure resumes" }]);
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.taskId, cancelled.taskId)),
      ).toEqual([]);
      expect(await resolveTaskState(db, failed.taskId)).toMatchObject({
        phase: "closed",
        outcome: "error",
      });
      expect(
        (await db.select().from(taskEffects).where(eq(taskEffects.taskId, completed.taskId)))
          .filter(
            (effect) =>
              effect.effectKind === "agent_spawn_request" || effect.effectKind === "db_repair",
          )
          .map((effect) => ({ state: effect.state, lastError: effect.lastError })),
      ).toEqual([
        { state: "succeeded", lastError: "task no longer permits delivery recovery" },
        { state: "succeeded", lastError: "task no longer permits delivery recovery" },
      ]);
      expect(
        (await db.select().from(taskEffects).where(eq(taskEffects.taskId, failed.taskId))).filter(
          (effect) => effect.effectKind === "agent_spawn_request",
        ),
      ).toMatchObject([{ state: "pending" }]);
      expect(
        (
          await db.select().from(taskEffects).where(eq(taskEffects.taskId, cancelled.taskId))
        ).filter((effect) => effect.effectKind === "agent_spawn_request"),
      ).toMatchObject([
        { state: "succeeded", lastError: "task no longer permits delivery recovery" },
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses inputs a closed task no longer owes and sweeps rows left behind", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const close = async (status: "completed" | "failed" | "cancelled", taskNumber: number) => {
        const scaffold = await scaffoldTask(db, {
          withWorker: false,
          taskStatus: "running",
          taskNumber,
          taskSlug: `closed-input-${status}`,
        });
        const state = await resolveTaskState(db, scaffold.taskId);
        if (!state) throw new Error("task lifecycle state missing");
        const options = {
          commandId: `close-input-guard:${scaffold.taskId}`,
          ingress: "browser" as const,
          expectedRevision: state.revision,
        };
        await claimTaskCloseTransition(
          db,
          scaffold.taskId,
          status === "failed"
            ? { ...options, status, cause: "runtime" }
            : { ...options, status, cause: "user" },
        );
        return scaffold;
      };
      const completed = await close("completed", 3111);
      const failed = await close("failed", 3112);
      const cancelled = await close("cancelled", 3113);
      const queue = (
        scaffold: Awaited<ReturnType<typeof close>>,
        kind: "incomplete_todos_nudge" | "memory_review",
        opts: { reopening?: boolean } = {},
      ) =>
        db.transaction(async (tx) => {
          if (opts.reopening) await admitClosedTaskInputsForReopen(tx, scaffold.taskId);
          return insertPendingAgentInput(
            tx,
            {
              id: ulid(),
              taskId: scaffold.taskId,
              targetAgentId: scaffold.coordinator.id,
              payload: `late ${kind}`,
              kind,
            },
            { emit: { kind } },
          );
        });
      const systemInputs = async (taskId: string) =>
        (
          await db
            .select({ type: events.eventType })
            .from(events)
            .where(and(eq(events.taskId, taskId), eq(events.eventType, "SystemInput")))
        ).length;

      // Completed and cancelled closes purged their queue: a late reminder is refused whole.
      for (const scaffold of [completed, cancelled]) {
        const before = await systemInputs(scaffold.taskId);
        expect(await queue(scaffold, "incomplete_todos_nudge")).toEqual({
          row: undefined,
          event: undefined,
          refused: "task_closed",
        });
        expect(await systemInputs(scaffold.taskId)).toBe(before);
      }
      // A failed task keeps its queue for the retry; a success close still owes its review.
      expect((await queue(failed, "incomplete_todos_nudge")).row).toBeDefined();
      expect((await queue(completed, "memory_review")).row).toBeDefined();
      expect((await queue(cancelled, "memory_review")).refused).toBe("task_closed");
      // A reopen writes its input before the new cycle projects.
      expect(
        (await queue(completed, "incomplete_todos_nudge", { reopening: true })).row,
      ).toBeDefined();
      // The marker is transaction-local.
      expect((await queue(completed, "incomplete_todos_nudge")).refused).toBe("task_closed");
      expect(nudgePhaseAllows("incomplete_todos_nudge", "closed", { consultationOnly: true })).toBe(
        false,
      );

      // Rows that predate the guard: the sweep removes what nobody owes.
      const orphanId = ulid();
      await db.insert(pendingAgentInputs).values({
        id: orphanId,
        taskId: cancelled.taskId,
        targetAgentId: cancelled.coordinator.id,
        payload: "legacy reminder",
        kind: "incomplete_todos_nudge",
      });
      await db.insert(events).values({
        id: ulid(),
        taskId: cancelled.taskId,
        agentId: cancelled.coordinator.id,
        eventType: "SystemInput",
        source: "system",
        payload: {
          type: "SystemInput",
          kind: "incomplete_todos_nudge",
          text: "legacy reminder",
          pendingInputId: orphanId,
        },
      });
      const kept = async () =>
        (
          await db
            .select({ taskId: pendingAgentInputs.taskId, kind: pendingAgentInputs.kind })
            .from(pendingAgentInputs)
        )
          .map(
            (row) =>
              `${row.taskId === completed.taskId ? "completed" : row.taskId === failed.taskId ? "failed" : "cancelled"}:${row.kind}`,
          )
          .sort();
      expect(await kept()).toEqual([
        "cancelled:incomplete_todos_nudge",
        "completed:incomplete_todos_nudge",
        "completed:memory_review",
        "failed:incomplete_todos_nudge",
      ]);
      expect(await purgeClosedTaskPendingInputOrphans(db)).toBe(2);
      expect(await kept()).toEqual(["completed:memory_review", "failed:incomplete_todos_nudge"]);
      expect(
        await db
          .select({ payload: events.payload })
          .from(events)
          .where(
            and(eq(events.taskId, cancelled.taskId), eq(events.eventType, "SystemInputSuppressed")),
          ),
      ).toMatchObject([
        { payload: { pendingInputId: orphanId, reason: "task_terminal", status: "not_delivered" } },
      ]);
      expect(await purgeClosedTaskPendingInputOrphans(db)).toBe(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("settles a real transport send when authority moves after claim commit", async () => {
    const { db, pglite } = await createTestDatabase();
    const server = await startRuntimeWsTestServer();
    let ws: WebSocket | null = null;
    try {
      const scaffold = await scaffoldTask(db, {
        withWorker: true,
        taskStatus: "running",
        coordinatorState: "idle",
        workerState: "idle",
      });
      const worker = scaffold.worker;
      if (!worker) throw new Error("worker fixture missing");
      const runtime = await createTestRuntime(db, {
        accountId: scaffold.accountId,
      });
      const connectionId = crypto.randomUUID();
      const connected = await connectRuntime(
        server.port,
        runtime.runtimeId,
        runtime.apiKey,
        connectionId,
      );
      ws = connected.ws;
      await db
        .update(agents)
        .set({
          runtimeId: runtime.runtimeId,
          state: "idle",
          pid: 42,
          turnIncarnationId: crypto.randomUUID(),
        })
        .where(eq(agents.id, worker.id));

      const revisionId = crypto.randomUUID();
      await db.insert(pendingAgentInputs).values({
        id: ulid(),
        taskId: scaffold.taskId,
        targetAgentId: worker.id,
        payload: "corrected",
        kind: "review_notice",
        refId: revisionId,
        notificationId: `input-correction:${revisionId}`,
      });

      const drain = dispatchPendingInputsForAgent(db, worker.id, {
        onClaimCommitted: async () => {
          await db
            .update(runtimes)
            .set({ activeConnectionId: crypto.randomUUID(), activeConnectionSeq: 2 })
            .where(eq(runtimes.id, runtime.runtimeId));
        },
      });
      const outcome = await Promise.race([
        drain.then((value) => ({ kind: "settled" as const, value })),
        new Promise<{ kind: "timed_out" }>((resolve) => {
          setTimeout(() => {
            resolve({ kind: "timed_out" });
          }, 2_000);
        }),
      ]);

      expect(outcome).toEqual({ kind: "settled", value: "failed" });
      expect(connected.sentCommands).toHaveLength(0);
      expect((await db.select().from(pendingAgentInputs))[0]).toEqual(
        expect.objectContaining({
          dispatchClaimedAt: null,
          deliveryAttemptId: null,
          sentSpawnIncarnationId: null,
        }),
      );
    } finally {
      if (ws) await closeSocket(ws);
      await server.close();
      await destroyTestDatabase(pglite);
    }
  });
});
