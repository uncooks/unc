import { resolveTaskState } from "@/server/task-state/resolve";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { removalPending, requestAgentDataRemoval } from "@/server/engine/agent-data-removal";
import { reopenCompletedTaskForAgent } from "@/server/engine/review";
import {
  sessionExportCheckout,
  sessionExportDispatchPolicy,
} from "@/server/engine/session-export-dispatch";
import { authorityForRuntime } from "@/server/runtime/connection";
import type { AppDb } from "@/server/db/client";
import {
  armOriginKeyEffects,
  preallocateEffectIntents,
  stableTaskEffectOriginKey,
} from "@/server/task-state/effects/arm";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { AsyncLocalStorage } from "node:async_hooks";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import type { RawData } from "ws";
import WebSocket from "../helpers/runtime-test-websocket";
import { setTestDb } from "@/server/db/client";
import { flushBackgroundWork } from "@/server/engine/background";
import {
  agents,
  agentDataRemovals,
  pendingAgentInputs,
  projects,
  runtimes,
  taskEffects,
  taskStates,
  tasks,
} from "@/server/db/schema";
import {
  claimPendingInputDispatchRow,
  deliverOrQueueToAgent,
  dispatchPendingInputsForAgent,
  drainPendingInputsForRuntime,
  ensurePendingInputsDrainable,
  PENDING_INPUT_FLUSH_BATCH_ROWS,
  requestPendingInputDrain,
} from "@/server/engine/delivery";
import { armAgentSpawnRepairInTransaction } from "@/server/engine/spawn-repair";
import { ensureAgentRunningForPendingInput } from "@/server/engine/dormancy-wake";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";
import { pauseTaskExecution } from "@/server/engine/task-pause";
import { withRuntimeSignalReceiptRetry } from "@/server/runtime/signals";
import {
  drainLaneTestHooks,
  parkedDrainJobsForTests,
  drainLanesIdleForTests,
  releasePendingInputReservation,
  reservePendingInputForOwner,
  resetDrainLanesForTests,
} from "@/server/engine/pending-input-drain-lanes";
import {
  collectCommitEffects,
  deferPendingInputDrain,
  deferPublication,
} from "@/server/task-state/effects/deferred-dispatch";
import { EFFECT_HANDLERS } from "@/server/task-state/effects/routing";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { loadTaskLifecycleReplay } from "@/server/lifecycle/projector";
import {
  controlPlaneToRuntimeMessageSchema,
  RUNTIME_PROTOCOL_VERSION,
  type RuntimeCommandBody,
} from "@/server/runtime/protocol";
import { localReadySessions, resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import { installRuntimeReplicaPort, runtimeReplicaPort } from "@/server/replica/runtime-port";
import { runRuntimePass } from "@/server/scheduler/runtime-pass";
import { withSchedulerAdmission } from "@/server/scheduler/admission-context";
import { WakeupLeaseLostError } from "@/server/scheduler/wakeup-lease-lost-error";
import { startSchedulerWorker } from "@/server/scheduler/worker";
import { childStatusEffects, scaffoldTask, updateTaskPolicy } from "../helpers/fixtures";
import {
  barrier,
  gateBeforeCommit,
  createPostgresTestEnv,
  runPostgresCleanup,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { waitFor } from "../helpers/assert";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { signalEnvelope, TEST_RUNTIME_INSTANCE_ID } from "../helpers/runtime-signal";
import { socketCheckpoint, startRuntimeWsTestServer } from "../helpers/runtime-ws-server";

interface Gate {
  reached: Promise<void>;
  release: () => void;
}

function gate(): Gate {
  let release!: () => void;
  const reached = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { reached, release };
}

interface LiveRuntimeSession {
  ws: WebSocket;
  connectionId: string;
  sendInputAttempts: string[];
  commands: RuntimeCommandBody[];
}

async function connectRuntime(
  port: number,
  runtimeId: string,
  apiKey: string,
  /** Returns a promise to hold that command's ACK until it settles. */
  holdAck?: (command: RuntimeCommandBody) => Promise<void> | undefined,
): Promise<LiveRuntimeSession> {
  const connectionId = crypto.randomUUID();
  const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/runtime`);
  const sendInputAttempts: string[] = [];
  const commands: RuntimeCommandBody[] = [];
  await new Promise<void>((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  ws.on("message", (raw: RawData) => {
    const text = Buffer.isBuffer(raw)
      ? raw.toString("utf8")
      : Array.isArray(raw)
        ? Buffer.concat(raw).toString("utf8")
        : Buffer.from(raw).toString("utf8");
    const parsed = controlPlaneToRuntimeMessageSchema.safeParse(JSON.parse(text));
    if (!parsed.success) return;
    commands.push(parsed.data.command);
    if (parsed.data.command.type === "SendInput") {
      sendInputAttempts.push(parsed.data.command.deliveryAttemptId ?? "missing");
    }
    const ack = JSON.stringify({
      v: RUNTIME_PROTOCOL_VERSION,
      kind: "commandAck",
      commandId: parsed.data.commandId,
      accepted: true,
    });
    const held = holdAck?.(parsed.data.command);
    if (held === undefined) ws.send(ack);
    else
      void held.then(() => {
        ws.send(ack);
      });
  });
  ws.send(
    JSON.stringify(
      signalEnvelope({
        type: "Handshake",
        store: { encrypted: false, tokenKid: null },
        instanceId: TEST_RUNTIME_INSTANCE_ID,
        runtimeId,
        connectionId,
        apiKey,
        version: "test",
        capabilities: [],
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
      }),
    ),
  );
  await ws.waitForAdmission();
  return { ws, connectionId, sendInputAttempts, commands };
}

describePostgres("pending input conditional claims", () => {
  let env: PostgresTestEnv;
  // Only the database is shared. Each race owns all of its actors through teardown.
  const actors: PostgresSession[] = [];
  async function caseSession(name: string) {
    const actor = await env.session(name);
    actors.push(actor);
    return actor;
  }

  afterEach(async () => {
    await runPostgresCleanup([
      flushBackgroundWork,
      () => {
        setTestDb(null);
      },
      ...actors.splice(0).map((actor) => () => actor.end()),
    ]);
  });

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "pending_input_claim", schema: { kind: "app" } });
  }, 180_000);

  beforeEach(() => {
    resetRuntimeConnectionsForTests();
    resetDrainLanesForTests();
  });

  afterAll(async () => {
    resetRuntimeConnectionsForTests();
    setTestDb(null);
    await env.destroy();
  });

  it("serializes enqueue against terminal success and cancellation but admits failed tasks", async () => {
    const seeder = await caseSession("enqueue terminal seeder");
    const closer = await caseSession("enqueue terminal closer");
    const producer = await caseSession("enqueue terminal producer");

    for (const [index, outcome] of (["success", "abandoned"] as const).entries()) {
      const scaffold = await scaffoldTask(seeder.db, {
        taskStatus: "running",
        taskNumber: 9_100 + index,
        taskSlug: `terminal-enqueue-${outcome}`,
      });
      await closer.query("BEGIN");
      await closer.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [scaffold.taskId]);
      await closer.query(
        `UPDATE task_states
            SET phase = 'closed', outcome = $2, closure_cause = 'user', finished_at = now()
          WHERE task_id = $1`,
        [scaffold.taskId, outcome],
      );

      const notificationId = `terminal-race:${outcome}`;
      const enqueue = deliverOrQueueToAgent(producer.db, {
        kind: "review_notice",
        taskId: scaffold.taskId,
        targetAgentId: scaffold.coordinator.id,
        payload: `must not survive ${outcome}`,
        interruptAfterInput: false,
        notificationId,
        forceQueue: true,
      });
      expect(await env.waitUntilBlocked(producer)).toContain(closer.pid);
      await closer.query("COMMIT");
      await enqueue;
      expect(
        await env.readCommitted<{ id: string }>(
          "SELECT id FROM pending_agent_inputs WHERE notification_id = $1",
          [notificationId],
        ),
      ).toEqual([]);
    }

    const failed = await scaffoldTask(seeder.db, {
      taskStatus: "running",
      taskNumber: 9_102,
      taskSlug: "terminal-enqueue-error",
    });
    await seeder.query(
      `UPDATE task_states
          SET phase = 'closed', outcome = 'error', closure_cause = 'runtime', finished_at = now()
        WHERE task_id = $1`,
      [failed.taskId],
    );
    await deliverOrQueueToAgent(producer.db, {
      kind: "review_notice",
      taskId: failed.taskId,
      targetAgentId: failed.coordinator.id,
      payload: "resume the failed task",
      interruptAfterInput: false,
      notificationId: "terminal-race:error",
      forceQueue: true,
    });
    expect(
      await env.readCommitted<{ notification_id: string }>(
        "SELECT notification_id FROM pending_agent_inputs WHERE notification_id = $1",
        ["terminal-race:error"],
      ),
    ).toEqual([{ notification_id: "terminal-race:error" }]);
  });

  it.each(["interrupt", "ordinary"] as const)(
    "does not let a claimed %s row block the later row",
    async (claimedKind) => {
      const seeder = await caseSession(`claimed ${claimedKind} seeder`);
      setTestDb(seeder.db);
      const { port, close } = await startRuntimeWsTestServer();
      const sockets: WebSocket[] = [];
      try {
        const scaffold = await scaffoldTask(seeder.db, {
          taskStatus: "running",
          coordinatorState: "working",
        });
        const { runtimeId, apiKey } = await createTestRuntime(seeder.db, {
          accountId: scaffold.accountId,
        });
        const incarnationId = crypto.randomUUID();
        await seeder.db
          .update(agents)
          .set({ runtimeId, pid: 4100, turnIncarnationId: incarnationId, turnEpoch: 7 })
          .where(eq(agents.id, scaffold.coordinator.id));
        const firstInterrupts = claimedKind === "interrupt";
        await seeder.db.insert(pendingAgentInputs).values([
          {
            id: ulid(),
            taskId: scaffold.taskId,
            targetAgentId: scaffold.coordinator.id,
            kind: "review_notice",
            payload: "claimed first",
            interruptAfterInput: firstInterrupts,
            createdAt: new Date(1_000),
          },
          {
            id: ulid(),
            taskId: scaffold.taskId,
            targetAgentId: scaffold.coordinator.id,
            kind: "review_notice",
            payload: "later row",
            interruptAfterInput: !firstInterrupts,
            createdAt: new Date(2_000),
          },
        ]);
        const runtime = await connectRuntime(port, runtimeId, apiKey);
        sockets.push(runtime.ws);
        await waitFor(
          async () =>
            (await seeder.db.select().from(runtimes).where(eq(runtimes.id, runtimeId)).limit(1))[0]
              ?.activeConnectionId === runtime.connectionId,
          { message: "runtime session never took authority" },
        );

        await connectTestRuntime(seeder.db, runtimeId);

        const firstClaimed = gate();
        const releaseFirst = gate();
        const firstDrain = dispatchPendingInputsForAgent(seeder.db, scaffold.coordinator.id, {
          onClaimCommitted: async () => {
            firstClaimed.release();
            await releaseFirst.reached;
          },
        });
        const settledFirstDrain = Promise.allSettled([firstDrain]);
        try {
          await firstClaimed.reached;

          // Lanes serialize passes inside one process; a second replica's pass
          // still races through the durable claim, which is what this covers.
          resetDrainLanesForTests();
          await expect(
            dispatchPendingInputsForAgent(seeder.db, scaffold.coordinator.id),
          ).resolves.toBe("sent");
          await socketCheckpoint(runtime.ws);
          expect(
            runtime.commands.some(
              (command) => command.type === "SendInput" && command.text === "later row",
            ),
          ).toBe(true);

          releaseFirst.release();
          await expect(firstDrain).resolves.toBe("sent");
          await runEffectSweep(seeder.db, { kinds: ["input_interrupt"], runtimeId });
          await socketCheckpoint(runtime.ws);
          const interruptInput = firstInterrupts ? "claimed first" : "later row";
          const interruptInputIndex = runtime.commands.findIndex(
            (command) => command.type === "SendInput" && command.text === interruptInput,
          );
          const interruptIndex = runtime.commands.findIndex(
            (command) => command.type === "InterruptAgent",
          );
          expect(interruptInputIndex).toBeGreaterThanOrEqual(0);
          expect(interruptIndex).toBeGreaterThan(interruptInputIndex);
        } finally {
          releaseFirst.release();
          await settledFirstDrain;
        }
      } finally {
        for (const socket of sockets) socket.terminate();
        await close();
        setTestDb(null);
      }
    },
  );

  it("lets exactly one of two independent dispatch owners claim and send the row", async () => {
    const seeder = await caseSession("pending claim seeder");
    const holder = await caseSession("pending claim holder");
    const first = await caseSession("pending claim first owner");
    const second = await caseSession("pending claim second owner");
    const scaffold = await scaffoldTask(seeder.db, { taskStatus: "running" });
    const rowId = ulid();
    const incarnationId = crypto.randomUUID();
    await seeder.db.insert(pendingAgentInputs).values({
      id: rowId,
      taskId: scaffold.taskId,
      targetAgentId: scaffold.coordinator.id,
      kind: "review_notice",
      payload: "claim me once",
    });

    await holder.query("BEGIN");
    await holder.query("SELECT id FROM pending_agent_inputs WHERE id = $1 FOR UPDATE", [rowId]);

    const wireSends: string[] = [];
    const claim = (owner: "first" | "second", db: typeof first.db) =>
      claimPendingInputDispatchRow(db, {
        id: rowId,
        deliveryAttemptId: crypto.randomUUID(),
        executionGeneration: 0,
        spawnIncarnationId: incarnationId,
      }).then((row) => {
        if (row) wireSends.push(owner);
        return row;
      });
    const firstClaim = claim("first", first.db);
    const secondClaim = claim("second", second.db);
    await env.waitUntilBlockedBy([first, second], holder);

    await holder.query("COMMIT");
    const claims = await Promise.all([firstClaim, secondClaim]);
    expect(claims.filter((row) => row !== null)).toHaveLength(1);
    expect(wireSends).toHaveLength(1);
    const loser = claims[0] === null ? first : second;

    const [observed] = await loser.db
      .select({
        dispatchClaimedAt: pendingAgentInputs.dispatchClaimedAt,
        deliveryAttemptId: pendingAgentInputs.deliveryAttemptId,
        sentSpawnIncarnationId: pendingAgentInputs.sentSpawnIncarnationId,
      })
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.id, rowId));
    expect(observed?.dispatchClaimedAt).toBeInstanceOf(Date);
    expect(typeof observed?.deliveryAttemptId).toBe("string");
    expect(observed?.sentSpawnIncarnationId).toBe(incarnationId);
  });

  it("moves a claimed row to the replacement incarnation without a stale wire send", async () => {
    const seeder = await caseSession("takeover claim seeder");
    setTestDb(seeder.db);
    const { port, close } = await startRuntimeWsTestServer();
    const sockets: WebSocket[] = [];
    try {
      const scaffold = await scaffoldTask(seeder.db, {
        taskStatus: "running",
        coordinatorState: "working",
      });
      const { runtimeId, apiKey } = await createTestRuntime(seeder.db, {
        accountId: scaffold.accountId,
      });
      const oldIncarnationId = crypto.randomUUID();
      await seeder.db
        .update(agents)
        .set({
          runtimeId,
          pid: 4101,
          turnIncarnationId: oldIncarnationId,
        })
        .where(eq(agents.id, scaffold.coordinator.id));
      const rowId = ulid();
      await seeder.db.insert(pendingAgentInputs).values({
        id: rowId,
        taskId: scaffold.taskId,
        targetAgentId: scaffold.coordinator.id,
        kind: "review_notice",
        payload: "survive authority takeover",
      });

      const oldSession = await connectRuntime(port, runtimeId, apiKey);
      sockets.push(oldSession.ws);
      await waitFor(
        async () =>
          (await seeder.db.select().from(runtimes).where(eq(runtimes.id, runtimeId)).limit(1))[0]
            ?.activeConnectionId === oldSession.connectionId,
        { message: "old runtime session never took authority" },
      );
      await connectTestRuntime(seeder.db, runtimeId);
      const firstClaimCommitted = gate();
      const takeoverCommitted = gate();
      let oldAttemptId: string | null = null;
      let claimCount = 0;
      const draining = dispatchPendingInputsForAgent(seeder.db, scaffold.coordinator.id, {
        onClaimCommitted: async (claim) => {
          claimCount += 1;
          if (claimCount !== 1) return;
          oldAttemptId = claim.deliveryAttemptId;
          firstClaimCommitted.release();
          await takeoverCommitted.reached;
        },
      });
      await firstClaimCommitted.reached;

      const replacement = await connectRuntime(port, runtimeId, apiKey);
      sockets.push(replacement.ws);
      await waitFor(
        async () =>
          (await seeder.db.select().from(runtimes).where(eq(runtimes.id, runtimeId)).limit(1))[0]
            ?.activeConnectionId === replacement.connectionId,
        { message: "replacement runtime session never took authority" },
      );
      await connectTestRuntime(seeder.db, runtimeId);
      const replacementIncarnationId = crypto.randomUUID();
      await seeder.db
        .update(agents)
        .set({ turnIncarnationId: replacementIncarnationId, pid: 4102 })
        .where(eq(agents.id, scaffold.coordinator.id));
      takeoverCommitted.release();

      await expect(draining).resolves.toBe("sent");
      await waitFor(() =>
        replacement.sendInputAttempts.length === 1 ? replacement.sendInputAttempts : null,
      );
      expect(oldSession.sendInputAttempts).toEqual([]);
      expect(replacement.sendInputAttempts).toHaveLength(1);

      const [claimed] = await seeder.db
        .select({
          deliveryAttemptId: pendingAgentInputs.deliveryAttemptId,
          sentSpawnIncarnationId: pendingAgentInputs.sentSpawnIncarnationId,
          dispatchClaimedAt: pendingAgentInputs.dispatchClaimedAt,
        })
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.id, rowId));
      expect(claimed?.dispatchClaimedAt).toBeInstanceOf(Date);
      expect(claimed?.sentSpawnIncarnationId).toBe(replacementIncarnationId);
      expect(claimed?.deliveryAttemptId).toBe(replacement.sendInputAttempts[0]);
      expect(claimed?.deliveryAttemptId).not.toBe(oldAttemptId);
    } finally {
      for (const socket of sockets) socket.terminate();
      await close();
      setTestDb(null);
    }
  });

  /** One runtime with a live, auto-ACKing peer and two agents bound to it. */
  async function withLiveAgents(
    label: string,
    holdAck: ((command: RuntimeCommandBody) => Promise<void> | undefined) | undefined,
    run: (live: {
      db: PostgresSession["db"];
      runtimeId: string;
      runtime: LiveRuntimeSession;
      agentIds: [number, number];
      taskId: string;
      userId: string;
      insertRow: (agentId: number, payload: string, createdAt?: Date) => Promise<string>;
    }) => Promise<void>,
    setup: "running" | "review" | "dormant" = "running",
  ): Promise<void> {
    const dormant = setup === "dormant";
    const seeder = await caseSession(`${label} seeder`);
    setTestDb(seeder.db);
    const { port, close } = await startRuntimeWsTestServer();
    const sockets: WebSocket[] = [];
    try {
      const scaffold = await scaffoldTask(seeder.db, {
        taskStatus: dormant ? "created" : setup,
        coordinatorState: "working",
        withWorker: true,
        workerState: "working",
      });
      if (!scaffold.worker) throw new Error("worker missing");
      if (dormant) {
        await updateTaskPolicy(seeder.db, scaffold.taskId, { kind: "collab" });
        await installLegacyTaskStatusPreset(seeder.db, scaffold.taskId, "review");
      }
      const { runtimeId, apiKey } = await createTestRuntime(seeder.db, {
        accountId: scaffold.accountId,
      });
      const agentIds: [number, number] = [scaffold.coordinator.id, scaffold.worker.id];
      for (const [index, agentId] of agentIds.entries()) {
        await seeder.db
          .update(agents)
          .set({ runtimeId, pid: 4200 + index, turnIncarnationId: crypto.randomUUID() })
          .where(eq(agents.id, agentId));
      }
      const runtime = await connectRuntime(port, runtimeId, apiKey, holdAck);
      sockets.push(runtime.ws);
      await waitFor(
        async () =>
          (await seeder.db.select().from(runtimes).where(eq(runtimes.id, runtimeId)).limit(1))[0]
            ?.activeConnectionId === runtime.connectionId,
        { message: "runtime session never took authority" },
      );
      await connectTestRuntime(seeder.db, runtimeId);
      const insertRow = async (agentId: number, payload: string, createdAt?: Date) => {
        const id = ulid();
        await seeder.db.insert(pendingAgentInputs).values({
          id,
          taskId: scaffold.taskId,
          targetAgentId: agentId,
          kind: "review_notice",
          payload,
          ...(createdAt ? { createdAt } : {}),
        });
        return id;
      };
      await run({
        db: seeder.db,
        runtimeId,
        runtime,
        agentIds,
        taskId: scaffold.taskId,
        userId: scaffold.userId,
        insertRow,
      });
      // Requests made inside a pass and framed ACKs run detached; let them
      // finish on this database.
      await flushBackgroundWork();
      await waitFor(() => (drainLanesIdleForTests() ? true : null), {
        message: "a drain lane never went idle",
      });
    } finally {
      for (const socket of sockets) socket.terminate();
      await close();
      setTestDb(null);
    }
  }

  const sentTexts = (runtime: LiveRuntimeSession) =>
    runtime.commands.flatMap((command) => (command.type === "SendInput" ? [command.text] : []));

  function requestRemoval(
    db: AppDb,
    taskId: string,
    agentId: number,
    runtimeId: string,
    scope: "checkout" | "agent" = "checkout",
  ) {
    return db.transaction(async (tx) => {
      await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, taskId)).for(TASK_ROW_LOCK);
      await tx.select({ id: agents.id }).from(agents).where(eq(agents.id, agentId)).for("update");
      await requestAgentDataRemoval(tx, [{ agentId, runtimeId, scope }]);
    });
  }

  it.each(["message first", "removal first"] as const)(
    "arbitrates a new message against removal: %s",
    async (order) => {
      await withLiveAgents(
        order,
        undefined,
        async ({ db, runtime, runtimeId, agentIds, taskId, insertRow }) => {
          const [agentId] = agentIds;
          const rowId = await insertRow(agentId, order);
          const sender = await caseSession("message sender");
          const writer = await caseSession("removal writer");
          const sendReached = barrier();
          const releaseSend = barrier();
          const send = dispatchPendingInputsForAgent(sender.db, agentId, {
            ...(order === "message first"
              ? {
                  dispatchFence: async (dispatch: () => void) => {
                    sendReached.release();
                    await releaseSend.wait;
                    dispatch();
                  },
                }
              : {
                  onClaimCommitted: async () => {
                    sendReached.release();
                    await releaseSend.wait;
                  },
                }),
          });
          const sendSettled = Promise.allSettled([send]);
          let removalSettled: Promise<PromiseSettledResult<void>[]> | undefined;
          const writerGate = gateBeforeCommit(writer);
          try {
            await Promise.race([
              sendReached.wait,
              send.then(() => {
                throw new Error("message finished before its fence");
              }),
            ]);
            const removal = requestRemoval(
              order === "message first" ? writer.db : writerGate.db,
              taskId,
              agentId,
              runtimeId,
            );
            removalSettled = Promise.allSettled([removal]);
            if (order === "message first") {
              await env.waitUntilBlocked(writer, { operation: removal });
              expect(await removalPending(db, runtimeId, agentId)).toBeUndefined();
            } else {
              await writerGate.entered;
              releaseSend.release();
              await env.waitUntilBlocked(sender, { operation: send });
            }
          } finally {
            releaseSend.release();
            writerGate.release();
            await Promise.all([sendSettled, removalSettled]);
          }
          expect((await removalSettled)[0]).toMatchObject({ status: "fulfilled" });
          await socketCheckpoint(runtime.ws);
          expect(await send).toBe(order === "message first" ? "sent" : "queue");
          expect(sentTexts(runtime)).toEqual(order === "message first" ? [order] : []);
          if (order === "removal first")
            expect(
              (
                await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, rowId))
              )[0],
            ).toMatchObject({ dispatchClaimedAt: null, deliveryAttemptId: null, payload: order });
        },
      );
    },
  );

  it.each(["export first", "removal first"] as const)(
    "arbitrates a session export against removal: %s",
    async (order) => {
      await withLiveAgents(order, undefined, async ({ db, runtimeId, agentIds, taskId }) => {
        const [agentId] = agentIds;
        const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
        if (!task) throw new Error("export task missing");
        const [agent] = await db
          .update(agents)
          .set({
            executionProjectId: task.projectId,
            executionRepo: { kind: "scratch", projectId: task.projectId, readOnly: false },
          })
          .where(eq(agents.id, agentId))
          .returning();
        const authority = authorityForRuntime(runtimeId);
        if (!agent || !authority) throw new Error("export owner missing");
        const checkout = sessionExportCheckout(agent);
        if (!checkout) throw new Error("export repository missing");
        const sender = await caseSession("export sender");
        const writer = await caseSession("export removal writer");
        const gate = gateBeforeCommit(order === "export first" ? sender : writer);
        const dispatched = vi.fn();
        const send = () =>
          Promise.resolve(
            sessionExportDispatchPolicy.fence(
              { db: order === "export first" ? gate.db : sender.db, authority },
              {
                ...checkout,
                agentId,
                taskId,
                projectId: task.projectId,
                runtimeId,
                sessionId: agent.sessionId,
                adapter: agent.agentConfig.type,
                executionGeneration: agent.executionGeneration,
                spawnIncarnationId: agent.turnIncarnationId,
                worktreePath: agent.worktreePath,
              },
            )(dispatched),
          );
        const first =
          order === "export first" ? send() : requestRemoval(gate.db, taskId, agentId, runtimeId);
        const firstSettled = Promise.allSettled([first]);
        let secondSettled: Promise<PromiseSettledResult<void>[]> | undefined;
        try {
          await Promise.race([
            gate.entered,
            first.then(() => {
              throw new Error("first operation skipped its commit gate");
            }),
          ]);
          const second =
            order === "export first"
              ? requestRemoval(writer.db, taskId, agentId, runtimeId)
              : send();
          secondSettled = Promise.allSettled([second]);
          await env.waitUntilBlocked(order === "export first" ? writer : sender, {
            operation: second,
          });
          expect(await removalPending(db, runtimeId, agentId)).toBeUndefined();
          expect(dispatched).toHaveBeenCalledTimes(order === "export first" ? 1 : 0);
        } finally {
          gate.release();
          await Promise.all([firstSettled, secondSettled]);
        }
        expect((await firstSettled)[0]).toMatchObject({ status: "fulfilled" });
        expect((await secondSettled)[0]).toMatchObject(
          order === "export first"
            ? { status: "fulfilled" }
            : {
                status: "rejected",
                reason: { name: "AgentDataRemovalPendingError" },
              },
        );
        expect(dispatched).toHaveBeenCalledTimes(order === "export first" ? 1 : 0);
      });
    },
  );

  it.each(["checkout", "expired checkout", "agent"] as const)(
    "delivers the closing review dream only inside a checkout removal hold: %s",
    async (mode) => {
      await withLiveAgents(
        mode,
        undefined,
        async ({ db, runtime, runtimeId, agentIds, taskId, userId }) => {
          const [agentId] = agentIds;
          const state = await resolveTaskState(db, taskId);
          if (!state) throw new Error("task state missing");
          await claimTaskCloseTransition(db, taskId, {
            status: "completed",
            cause: "user",
            commandId: ulid(),
            ingress: "browser",
            expectedRevision: state.revision,
            eagerDevNotification: false,
          });
          await requestRemoval(
            db,
            taskId,
            agentId,
            runtimeId,
            mode === "agent" ? "agent" : "checkout",
          );
          if (mode === "expired checkout")
            await db
              .update(agentDataRemovals)
              .set({ createdAt: new Date(0) })
              .where(
                and(
                  eq(agentDataRemovals.runtimeId, runtimeId),
                  eq(agentDataRemovals.agentId, agentId),
                ),
              );
          await db
            .update(agents)
            .set({ dreamingRequestedAt: new Date() })
            .where(eq(agents.id, agentId));
          const dream = "closing review dream";
          await db.insert(pendingAgentInputs).values({
            id: ulid(),
            taskId,
            targetAgentId: agentId,
            kind: "memory_review",
            payload: dream,
          });
          await dispatchPendingInputsForAgent(db, agentId);
          await socketCheckpoint(runtime.ws);
          expect(sentTexts(runtime)).toEqual(mode === "checkout" ? [dream] : []);
          if (mode === "checkout") {
            const [coordinator] = await db.select().from(agents).where(eq(agents.id, agentId));
            if (!coordinator) throw new Error("coordinator missing");
            await expect(
              reopenCompletedTaskForAgent(db, taskId, coordinator, { userId, source: "user" }),
            ).resolves.toMatchObject({ outcome: "blocked_pending_disposition", reopened: false });
            expect(await resolveTaskState(db, taskId)).toMatchObject({
              phase: "closed",
              cycle: state.cycle,
            });
          }
        },
      );
    },
  );

  it("defers durable input if a removal lands after its dispatch marker", async () => {
    await withLiveAgents(
      "marked input removal",
      undefined,
      async ({ db, runtime, runtimeId, agentIds, taskId }) => {
        const [agentId] = agentIds;
        const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
        const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, taskId));
        if (!agent?.turnIncarnationId || !state) throw new Error("input owner missing");
        const [effect] = await db.transaction((tx) =>
          armOriginKeyEffects(
            tx,
            {
              taskId,
              originCycle: state.cycle,
              originKey: stableTaskEffectOriginKey("removal_input_test", ulid()),
            },
            preallocateEffectIntents([
              {
                kind: "runtime_input",
                target: String(agentId),
                runtimeOwner: {
                  agentId: String(agentId),
                  runtimeId,
                  executionGeneration: agent.executionGeneration,
                  spawnIncarnationId: agent.turnIncarnationId ?? undefined,
                },
                payload: { input: "durable input waits for removal" },
              },
            ]),
          ),
        );
        if (!effect) throw new Error("input effect missing");
        const writer = await caseSession("durable input removal writer");
        const sender = await caseSession("durable input sender");
        const result = await runEffectSweep(sender.db, {
          effectIds: [effect.id],
          localSessions: localReadySessions(),
          afterRuntimeDispatchMarked: async () => {
            expect(
              (await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id)))[0]
                ?.dispatchedAt,
            ).not.toBeNull();
            await requestRemoval(writer.db, taskId, agentId, runtimeId);
          },
        });
        expect(result).toMatchObject({ claimed: 1, failed: 0, completed: 0 });
        await socketCheckpoint(runtime.ws);
        expect(sentTexts(runtime)).toEqual([]);
        expect(
          (await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id)))[0],
        ).toMatchObject({ state: "pending", dispatchedAt: null, retryAttempts: 0 });
      },
    );
  });

  /** Count concurrently running passes per agent through the lane hooks. */
  function trackPasses() {
    const active = new Map<number, number>();
    const starts = new Map<number, number>();
    let maxConcurrent = 0;
    drainLaneTestHooks.onPassStart = (agentId) => {
      const now = (active.get(agentId) ?? 0) + 1;
      active.set(agentId, now);
      starts.set(agentId, (starts.get(agentId) ?? 0) + 1);
      maxConcurrent = Math.max(maxConcurrent, now);
    };
    const exit = drainLaneTestHooks.beforeLaneExit;
    drainLaneTestHooks.beforeLaneExit = async (agentId) => {
      active.set(agentId, (active.get(agentId) ?? 1) - 1);
      await exit?.(agentId);
    };
    return { starts, maxConcurrent: () => maxConcurrent };
  }

  it("runs one pass at a time for two producers committing concurrently and sends each row once", async () => {
    await withLiveAgents("lane producers", undefined, async ({ runtime, agentIds, taskId }) => {
      const passes = trackPasses();
      const [agentId] = agentIds;
      const producerA = await caseSession("lane producer a");
      const producerB = await caseSession("lane producer b");
      const produce = (producer: typeof producerA, payload: string) =>
        producer.db.transaction(async (tx) => {
          await tx.insert(pendingAgentInputs).values({
            id: ulid(),
            taskId,
            targetAgentId: agentId,
            kind: "review_notice",
            payload,
          });
          deferPendingInputDrain(agentId);
        });
      await Promise.all([produce(producerA, "from a"), produce(producerB, "from b")]);
      await waitFor(() => (sentTexts(runtime).length === 2 ? true : null), {
        message: "both rows were never sent",
      });
      await socketCheckpoint(runtime.ws);
      expect(sentTexts(runtime).sort()).toEqual(["from a", "from b"]);
      expect(passes.maxConcurrent()).toBe(1);
    });
  });

  it("delivers input committed while a pass exits with one more pass and no sweep", async () => {
    await withLiveAgents(
      "lane exit",
      undefined,
      async ({ db, runtime, agentIds, taskId, insertRow }) => {
        const [agentId] = agentIds;
        await insertRow(agentId, "first");
        const passes = trackPasses();
        const atExit = gate();
        const resume = gate();
        let exits = 0;
        const exit = drainLaneTestHooks.beforeLaneExit;
        drainLaneTestHooks.beforeLaneExit = async (exiting) => {
          await exit?.(exiting);
          exits += 1;
          if (exits !== 1) return;
          atExit.release();
          await resume.reached;
        };
        const first = requestPendingInputDrain(db, agentId, { kind: "ensure" });
        try {
          await atExit.reached;
          // The second input commits and requests a drain while the first pass is exiting.
          await db.transaction(async (tx) => {
            await tx.insert(pendingAgentInputs).values({
              id: ulid(),
              taskId,
              targetAgentId: agentId,
              kind: "review_notice",
              payload: "second",
            });
            deferPendingInputDrain(agentId);
          });
        } finally {
          resume.release();
          await expect(first).resolves.toBe("sent");
        }
        await waitFor(() => (sentTexts(runtime).length === 2 ? true : null), {
          message: "the second input was never sent",
        });
        await waitFor(() => (exits === 2 ? true : null));
        await socketCheckpoint(runtime.ws);
        expect(sentTexts(runtime)).toEqual(["first", "second"]);
        expect(passes.starts.get(agentId)).toBe(2);
      },
    );
  });

  it("never waits on another lane from inside a pass when two agents request each other", async () => {
    await withLiveAgents(
      "lane reciprocal",
      undefined,
      async ({ db, runtime, agentIds, insertRow }) => {
        const passes = trackPasses();
        const [a, b] = agentIds;
        await insertRow(a, "to a");
        await insertRow(b, "to b");
        const bothClaimed = { a: gate(), b: gate() };
        const inner: string[] = [];
        const passFor = (self: number, other: number, mine: Gate, theirs: Gate) =>
          dispatchPendingInputsForAgent(db, self, {
            onClaimCommitted: async () => {
              mine.release();
              await theirs.reached;
              // A direct request for the other lane, made inside this pass.
              inner.push(await ensurePendingInputsDrainable(db, other));
            },
          });
        const [outcomeA, outcomeB] = await Promise.all([
          passFor(a, b, bothClaimed.a, bothClaimed.b),
          passFor(b, a, bothClaimed.b, bothClaimed.a),
        ]);
        expect(outcomeA).toBe("sent");
        expect(outcomeB).toBe("sent");
        expect(inner).toEqual(["queue", "queue"]);
        await socketCheckpoint(runtime.ws);
        expect(sentTexts(runtime).sort()).toEqual(["to a", "to b"]);
        expect(passes.maxConcurrent()).toBe(1);
      },
    );
  });

  it("rejects a direct waiter whose pass throws and runs the next request", async () => {
    await withLiveAgents("lane throw", undefined, async ({ db, runtime, agentIds, insertRow }) => {
      const [agentId] = agentIds;
      await insertRow(agentId, "survives");
      await expect(
        dispatchPendingInputsForAgent(db, agentId, {
          onCommandBuilt: () => {
            throw new Error("preflight failed");
          },
        }),
      ).rejects.toThrow("preflight failed");
      await expect(requestPendingInputDrain(db, agentId, { kind: "dispatch" })).resolves.toBe(
        "sent",
      );
      await socketCheckpoint(runtime.ws);
      expect(sentTexts(runtime)).toEqual(["survives"]);
    });
  });

  it("moves past a stalled pass after the watchdog while the runtime sweep still progresses", async () => {
    await withLiveAgents(
      "lane watchdog",
      undefined,
      async ({ db, runtime, runtimeId, agentIds, insertRow }) => {
        drainLaneTestHooks.watchdogMs = 200;
        const [a, b] = agentIds;
        await insertRow(a, "stalled", new Date(1_000));
        await insertRow(a, "after stall", new Date(2_000));
        await insertRow(b, "other agent");
        const claimed = gate();
        const unstall = gate();
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const stalled = dispatchPendingInputsForAgent(db, a, {
          onClaimCommitted: async (claim) => {
            if (claim.row.payload !== "stalled") return;
            claimed.release();
            await unstall.reached;
          },
        });
        const settledStalled = Promise.allSettled([stalled]);
        try {
          await claimed.reached;
          await waitFor(() => (warn.mock.calls.length > 0 ? true : null), {
            message: "the lane watchdog never fired",
          });
          // Past the watchdog, a later request runs: the claimed row is skipped.
          await expect(requestPendingInputDrain(db, a, { kind: "dispatch" })).resolves.toBe("sent");
          await drainPendingInputsForRuntime(db, runtimeId);
          await socketCheckpoint(runtime.ws);
          expect(sentTexts(runtime).sort()).toEqual(["after stall", "other agent"]);
          unstall.release();
          await expect(stalled).resolves.toBe("sent");
          await socketCheckpoint(runtime.ws);
          expect(sentTexts(runtime)).toContain("stalled");
        } finally {
          unstall.release();
          await settledStalled;
          warn.mockRestore();
        }
      },
    );
  });

  it("flushes a receipt's drain request before its publications", async () => {
    await withLiveAgents("receipt order", undefined, async ({ db, runtime, agentIds, taskId }) => {
      const [agentId] = agentIds;
      const order: string[] = [];
      drainLaneTestHooks.onPassStart = () => order.push("drain");
      await withRuntimeSignalReceiptRetry(db, () =>
        db.transaction(async (tx) => {
          await tx.insert(pendingAgentInputs).values({
            id: ulid(),
            taskId,
            targetAgentId: agentId,
            kind: "review_notice",
            payload: "receipt input",
          });
          deferPendingInputDrain(agentId);
          deferPublication("receipt publication", () => {
            order.push("publication");
            return Promise.resolve();
          });
        }),
      );
      expect(order).toEqual(["drain", "publication"]);
      await waitFor(() => (sentTexts(runtime).length === 1 ? true : null));
      await socketCheckpoint(runtime.ws);
      expect(sentTexts(runtime)).toEqual(["receipt input"]);
    });
  });

  it("discards a failed receipt attempt's drain request and publications", async () => {
    await withLiveAgents(
      "receipt discard",
      undefined,
      async ({ db, runtime, agentIds, taskId }) => {
        const [agentId] = agentIds;
        const order: string[] = [];
        drainLaneTestHooks.onPassStart = () => order.push("drain");
        await expect(
          withRuntimeSignalReceiptRetry(db, () =>
            db.transaction(async (tx) => {
              await tx.insert(pendingAgentInputs).values({
                id: ulid(),
                taskId,
                targetAgentId: agentId,
                kind: "review_notice",
                payload: "rolled back",
              });
              deferPendingInputDrain(agentId);
              deferPublication("discarded publication", () => {
                order.push("publication");
                return Promise.resolve();
              });
              throw new Error("receipt handler failed");
            }),
          ),
        ).rejects.toThrow("receipt handler failed");
        expect(order).toEqual([]);
        expect(drainLanesIdleForTests()).toBe(true);
        await socketCheckpoint(runtime.ws);
        expect(sentTexts(runtime)).toEqual([]);
      },
    );
  });

  it("returns from a receipt while its drain's SendInput ACK is held", async () => {
    const onWire = gate();
    const releaseAck = gate();
    await withLiveAgents(
      "receipt held ack",
      (command) => {
        if (command.type !== "SendInput") return undefined;
        onWire.release();
        return releaseAck.reached;
      },
      async ({ db, runtime, agentIds, taskId }) => {
        const [agentId] = agentIds;
        try {
          await withRuntimeSignalReceiptRetry(db, () =>
            db.transaction(async (tx) => {
              await tx.insert(pendingAgentInputs).values({
                id: ulid(),
                taskId,
                targetAgentId: agentId,
                kind: "review_notice",
                payload: "held on the wire",
              });
              deferPendingInputDrain(agentId);
            }),
          );
          await onWire.reached;
          // The lane is free once the frame is written; the claim waits for the ACK.
          const [claimed] = await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.targetAgentId, agentId));
          expect(claimed?.dispatchClaimedAt).toBeInstanceOf(Date);
        } finally {
          releaseAck.release();
        }
        await waitFor(() => (drainLanesIdleForTests() ? true : null));
        await socketCheckpoint(runtime.ws);
        expect(sentTexts(runtime)).toEqual(["held on the wire"]);
      },
    );
  });

  it("refuses at the final fence when the owner snapshot moves after the admission commits", async () => {
    await withLiveAgents(
      "fence stale snapshot",
      undefined,
      async ({ db, runtime, agentIds, insertRow }) => {
        const [agentId] = agentIds;
        const rowId = await insertRow(agentId, "admitted against a moved owner");
        const writer = await caseSession("fence stale snapshot writer");
        const attempts: string[] = [];
        const outcome = await dispatchPendingInputsForAgent(db, agentId, {
          onClaimCommitted: async (claim) => {
            attempts.push(claim.deliveryAttemptId);
            if (attempts.length !== 1) return;
            // A concurrent owner change commits between the admission and the fence.
            await writer.db
              .update(agents)
              .set({ executionGeneration: sql`${agents.executionGeneration} + 1` })
              .where(eq(agents.id, agentId));
          },
        });
        await flushBackgroundWork();
        await socketCheckpoint(runtime.ws);
        expect(attempts.length).toBeGreaterThanOrEqual(1);
        const [stale] = attempts;
        // The admitted attempt never reached the socket.
        expect(runtime.sendInputAttempts).not.toContain(stale);
        const [row] = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.id, rowId));
        expect(row?.deliveryAttemptId).not.toBe(stale);
        if (outcome === "sent") {
          // A re-admitted attempt carries the moved generation.
          const [owner] = await db.select().from(agents).where(eq(agents.id, agentId));
          expect(runtime.sendInputAttempts).toEqual([row?.deliveryAttemptId]);
          expect(
            runtime.commands.flatMap((command) =>
              command.type === "SendInput" ? [command.expectedExecutionGeneration] : [],
            ),
          ).toEqual([owner?.executionGeneration]);
        } else {
          expect(row).toMatchObject({ dispatchClaimedAt: null, deliveryAttemptId: null });
          expect(runtime.sendInputAttempts).toEqual([]);
        }
      },
    );
  });

  it("refuses a claimed preview nudge at the final fence once Run dev server is off, then drops it", async () => {
    await withLiveAgents(
      "preview off fence",
      undefined,
      async ({ db, runtime, agentIds, taskId }) => {
        const [coordinatorId] = agentIds;
        await db.update(tasks).set({ runDevServer: true }).where(eq(tasks.id, taskId));
        const rowId = ulid();
        await db.insert(pendingAgentInputs).values({
          id: rowId,
          taskId,
          targetAgentId: coordinatorId,
          kind: "run_dev_server_nudge",
          payload: "preview instruction",
          dispatchGuard: { kind: "nudge", nudgeKind: "run_dev_server_nudge" },
        });
        const sender = await caseSession("preview off sender");
        const writer = await caseSession("preview off writer");
        const claims: string[] = [];
        await dispatchPendingInputsForAgent(sender.db, coordinatorId, {
          onClaimCommitted: async (claim) => {
            claims.push(claim.deliveryAttemptId);
            // Turning preview off withdraws only unclaimed rows; this one is claimed.
            await writer.db.update(tasks).set({ runDevServer: false }).where(eq(tasks.id, taskId));
          },
        });
        await dispatchPendingInputsForAgent(db, coordinatorId);
        await flushBackgroundWork();
        await socketCheckpoint(runtime.ws);
        expect(claims).toHaveLength(1);
        expect(sentTexts(runtime)).not.toContain("preview instruction");
        expect(
          await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, rowId)),
        ).toEqual([]);
      },
      "review",
    );
  });

  // The sender can already be parked when the marker read or pause setup fails.
  async function pauseAtFence<T>(
    sender: PostgresSession,
    writer: PostgresSession,
    start: (park: () => Promise<void>) => Promise<T>,
    checkMarker: () => Promise<void>,
    input: { taskId: string; userId: string },
  ) {
    const marker = barrier();
    const fence = barrier();
    const operation = start(async () => {
      marker.release();
      await fence.wait;
    });
    const settled = Promise.allSettled([operation]);
    try {
      await Promise.race([
        marker.wait,
        operation.then(() => {
          throw new Error("input handler finished without dispatch marker");
        }),
      ]);
      await checkMarker();
      const gate = gateBeforeCommit(writer);
      const pause = pauseTaskExecution(gate.db, { ...input, commandId: ulid() });
      const pauseSettled = Promise.allSettled([pause]);
      try {
        await Promise.race([
          gate.entered,
          pause.then(() => {
            throw new Error("pause finished without reaching the commit gate");
          }),
        ]);
        fence.release();
        await env.waitUntilBlocked(sender, { operation });
      } finally {
        gate.release();
        await pauseSettled;
      }
      expect((await pauseSettled)[0].status).toBe("fulfilled");
    } finally {
      fence.release();
      await settled;
    }
    return (await settled)[0];
  }

  for (const scope of ["recipient", "independent source"] as const)
    it(`pause of ${scope} after pending claim wins the final socket fence`, async () => {
      await withLiveAgents(
        `pause pending ${scope}`,
        undefined,
        async ({ db, runtime, agentIds, taskId, insertRow }) => {
          const agentId = agentIds[0];
          const rowId = await insertRow(agentId, "original retained input");
          const [recipient] = await db.select().from(tasks).where(eq(tasks.id, taskId));
          if (!recipient) throw new Error("recipient absent");
          const source =
            scope === "recipient"
              ? { taskId, userId: recipient.createdBy }
              : await scaffoldTask(db, { withWorker: false, taskStatus: "running" });
          if (scope !== "recipient")
            await db
              .update(pendingAgentInputs)
              .set({ taskId: source.taskId })
              .where(eq(pendingAgentInputs.id, rowId));
          const sender = await caseSession(`paused ${scope} sender`);
          const writer = await caseSession(`paused ${scope} writer`);
          const result = await pauseAtFence(
            sender,
            writer,
            (park) => dispatchPendingInputsForAgent(sender.db, agentId, { onClaimCommitted: park }),
            async () => {
              expect(
                (
                  await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, rowId))
                )[0]?.deliveryAttemptId,
              ).not.toBeNull();
            },
            { taskId: source.taskId, userId: source.userId },
          );
          expect(result).toMatchObject({ status: "fulfilled", value: "queue" });
          await flushBackgroundWork();
          await socketCheckpoint(runtime.ws);
          expect(sentTexts(runtime)).not.toContain("original retained input");
          expect(
            (await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, rowId)))[0],
          ).toMatchObject({
            id: rowId,
            payload: "original retained input",
            kind: "review_notice",
            dispatchClaimedAt: null,
            deliveryAttemptId: null,
            sentSpawnIncarnationId: null,
          });
          if (scope !== "recipient")
            expect(
              (await db.select().from(taskStates).where(eq(taskStates.taskId, taskId)))[0]
                ?.pausedAt,
            ).toBeNull();
          expect(
            (await db.select().from(agents).where(eq(agents.id, agentId)))[0]?.restartAttempts,
          ).toBe(0);
        },
      );
    });

  it("pause after a durable runtime_input mark refuses its final frame without charging retry", async () => {
    await withLiveAgents(
      "pause durable input",
      undefined,
      async ({ db, runtime, agentIds, taskId }) => {
        const agentId = agentIds[0];
        const [a] = await db.select().from(agents).where(eq(agents.id, agentId));
        const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
        const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, taskId));
        if (!a?.runtimeId || !task || !state) throw new Error("input owner absent");
        const [effect] = await db.transaction((tx) =>
          armOriginKeyEffects(
            tx,
            {
              taskId,
              originCycle: state.cycle,
              originKey: stableTaskEffectOriginKey("pause_input_test", ulid()),
            },
            preallocateEffectIntents([
              {
                kind: "runtime_input",
                target: String(agentId),
                runtimeOwner: {
                  agentId: String(agentId),
                  runtimeId: a.runtimeId ?? "missing",
                  executionGeneration: a.executionGeneration,
                  spawnIncarnationId: a.turnIncarnationId ?? undefined,
                },
                payload: { input: "owed durable payload" },
              },
            ]),
          ),
        );
        if (!effect) throw new Error("durable input absent");
        const id = effect.id;
        const sender = await caseSession("marked input sender");
        const writer = await caseSession("marked input pause");
        const result = await pauseAtFence(
          sender,
          writer,
          (park) =>
            runEffectSweep(sender.db, {
              effectIds: [id],
              localSessions: localReadySessions(),
              afterRuntimeDispatchMarked: park,
            }),
          async () => {
            expect(
              (await db.select().from(taskEffects).where(eq(taskEffects.id, id)))[0]?.dispatchedAt,
            ).not.toBeNull();
          },
          { taskId, userId: task.createdBy },
        );
        expect(result).toMatchObject({
          status: "fulfilled",
          value: { claimed: 1, failed: 0, completed: 0 },
        });
        await flushBackgroundWork();
        await socketCheckpoint(runtime.ws);
        expect(sentTexts(runtime)).not.toContain("owed durable payload");
        expect(
          (await db.select().from(taskEffects).where(eq(taskEffects.id, id)))[0],
        ).toMatchObject({
          state: "pending",
          dispatchedAt: null,
          retryAttempts: 0,
          payload: { input: "owed durable payload" },
        });
      },
    );
  });

  it("a wire-sent durable input retains prior ambiguity and retry budget across pause", async () => {
    const framed = barrier();
    const ack = barrier();
    await withLiveAgents(
      "paused ambiguous input",
      (command) => {
        if (command.type === "SendInput" && command.text === "already on the wire") {
          framed.release();
          return ack.wait;
        }
        return undefined;
      },
      async ({ db, runtime, agentIds, taskId }) => {
        const agentId = agentIds[0];
        const [a] = await db.select().from(agents).where(eq(agents.id, agentId));
        const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
        const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, taskId));
        if (!a?.runtimeId || !task || !state) throw new Error("input owner absent");
        const [effect] = await db.transaction((tx) =>
          armOriginKeyEffects(
            tx,
            {
              taskId,
              originCycle: state.cycle,
              originKey: stableTaskEffectOriginKey("sent_input_test", ulid()),
            },
            preallocateEffectIntents([
              {
                kind: "runtime_input",
                target: String(agentId),
                runtimeOwner: {
                  agentId: String(agentId),
                  runtimeId: a.runtimeId ?? "missing",
                  executionGeneration: a.executionGeneration,
                  spawnIncarnationId: a.turnIncarnationId ?? undefined,
                },
                payload: { input: "already on the wire" },
              },
            ]),
          ),
        );
        if (!effect) throw new Error("input absent");
        const send = runEffectSweep(db, {
          effectIds: [effect.id],
          localSessions: localReadySessions(),
        });
        const settled = Promise.allSettled([send]);
        await Promise.race([
          framed.wait,
          send.then(() => {
            throw new Error("input did not reach the socket");
          }),
        ]);
        runtime.ws.terminate();
        try {
          expect((await settled)[0]).toMatchObject({
            status: "fulfilled",
            value: { ambiguous: 1 },
          });
        } finally {
          ack.release();
        }
        const [before] = await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
        if (!before) throw new Error("sent effect absent");
        expect(before.state).toBe("ambiguous");
        expect(before.dispatchedAt).toBeInstanceOf(Date);
        expect(runtime.sendInputAttempts).toHaveLength(1);
        const pauser = await caseSession("sent input pause");
        await pauseTaskExecution(pauser.db, { taskId, userId: task.createdBy, commandId: ulid() });
        await runEffectSweep(pauser.db, {
          effectIds: [effect.id],
          localSessions: localReadySessions(),
        });
        const [after] = await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
        expect(after).toMatchObject({
          id: effect.id,
          state: "ambiguous",
          dispatchedAt: before.dispatchedAt,
          retryAttempts: before.retryAttempts,
          payload: { input: "already on the wire" },
        });
        expect(runtime.sendInputAttempts).toHaveLength(1);
      },
    );
  });

  it("a late ownerless spawn repair cannot drain original input while paused", async () => {
    await withLiveAgents(
      "ownerless paused repair",
      undefined,
      async ({ db, runtime, agentIds, taskId, insertRow }) => {
        const agentId = agentIds[0];
        const rowId = await insertRow(agentId, "ownerless original");
        const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
        if (!task) throw new Error("task absent");
        const writer = await caseSession("ownerless repair pause");
        await pauseTaskExecution(writer.db, { taskId, userId: task.createdBy, commandId: ulid() });
        const [a] = await db.select().from(agents).where(eq(agents.id, agentId));
        if (!a) throw new Error("agent absent");
        const before = {
          restartAttempts: a.restartAttempts,
          executionGeneration: a.executionGeneration,
          turnIncarnationId: a.turnIncarnationId,
        };
        const repair = await writer.db.transaction((tx) =>
          armAgentSpawnRepairInTransaction(tx, {
            taskId,
            agentId,
            executionGeneration: a.executionGeneration,
            purpose: "pending_input",
            restartBudget: "none",
          }),
        );
        if (repair) await runEffectSweep(writer.db, { effectIds: [repair.effectId], limit: 1 });
        expect(await ensurePendingInputsDrainable(writer.db, agentId)).toBe("queue");
        await flushBackgroundWork();
        await socketCheckpoint(runtime.ws);
        expect(
          runtime.commands.filter((c) => c.type === "SpawnAgent" || c.type === "SendInput"),
        ).toEqual([]);
        expect(
          (await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, rowId)))[0],
        ).toMatchObject({
          payload: "ownerless original",
          dispatchClaimedAt: null,
          deliveryAttemptId: null,
        });
        expect((await db.select().from(agents).where(eq(agents.id, agentId)))[0]).toMatchObject(
          before,
        );
      },
    );
  });

  it("a dormant owning-input wake cannot bypass a user pause", async () => {
    await withLiveAgents(
      "dormant paused input",
      undefined,
      async ({ db, runtime, agentIds, taskId, insertRow }) => {
        const agentId = agentIds[0];
        const rowId = await insertRow(agentId, "dormant owning input");
        const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
        if (!task) throw new Error("task absent");
        expect(
          (await db.select().from(taskStates).where(eq(taskStates.taskId, taskId)))[0],
        ).toMatchObject({ phase: "assess", assessMode: "dormant" });
        const writer = await caseSession("dormant paused wake");
        await pauseTaskExecution(writer.db, { taskId, userId: task.createdBy, commandId: ulid() });
        const before = (await db.select().from(agents).where(eq(agents.id, agentId)))[0];
        if (!before) throw new Error("agent absent");
        expect(await ensureAgentRunningForPendingInput(writer.db, rowId)).toMatchObject({
          resumed: false,
        });
        expect(await ensurePendingInputsDrainable(writer.db, agentId)).toBe("queue");
        await flushBackgroundWork();
        await socketCheckpoint(runtime.ws);
        expect(
          runtime.commands.filter((c) => c.type === "SpawnAgent" || c.type === "SendInput"),
        ).toEqual([]);
        expect(
          (await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, rowId)))[0],
        ).toMatchObject({
          payload: "dormant owning input",
          dispatchClaimedAt: null,
          deliveryAttemptId: null,
        });
        expect((await db.select().from(agents).where(eq(agents.id, agentId)))[0]).toMatchObject({
          executionGeneration: before.executionGeneration,
          turnIncarnationId: before.turnIncarnationId,
          restartAttempts: before.restartAttempts,
        });
        expect(
          (await db.select().from(taskStates).where(eq(taskStates.taskId, taskId)))[0],
        ).toMatchObject({ phase: "assess", assessMode: "dormant", pausedBy: task.createdBy });
      },
      "dormant",
    );
  });

  it("restarts without a claim when an earlier row replaces the tentative head under the lock", async () => {
    await withLiveAgents(
      "tentative head moved",
      undefined,
      async ({ db, runtime, agentIds, insertRow }) => {
        const [agentId] = agentIds;
        const tentative = await insertRow(agentId, "tentative head", new Date(2_000));
        let earlier: string | undefined;
        const claimed: string[] = [];
        const outcome = await dispatchPendingInputsForAgent(db, agentId, {
          onCommandBuilt: async (row) => {
            if (earlier !== undefined || row.id !== tentative) return;
            // An earlier row commits after the unlocked read prepared the tentative head.
            earlier = await insertRow(agentId, "earlier head", new Date(1_000));
          },
          onClaimCommitted: (claim) => {
            claimed.push(claim.id);
            return Promise.resolve();
          },
        });
        expect(outcome).toBe("sent");
        await flushBackgroundWork();
        expect(earlier).toBeDefined();
        // The tentative head was never claimed ahead of the earlier row.
        expect(claimed).toEqual([earlier, tentative]);
        await socketCheckpoint(runtime.ws);
        expect(sentTexts(runtime)).toEqual(["earlier head", "tentative head"]);
      },
    );
  });

  it("parks a reserved-row owner without pendingInputId behind an earlier owner's row, then sends once", async () => {
    await withLiveAgents(
      "reserved owner lane",
      undefined,
      async ({ db, runtime, agentIds, taskId, insertRow }) => {
        const [agentId] = agentIds;
        const earlier = await insertRow(agentId, "earlier owner's row", new Date(1_000));
        const earlierReservation = reservePendingInputForOwner(agentId, earlier);
        const ownId = ulid();
        await db.insert(pendingAgentInputs).values({
          id: ownId,
          taskId,
          targetAgentId: agentId,
          kind: "review_notice",
          payload: "own reserved row",
          notificationId: "reserved-owner:own",
          createdAt: new Date(2_000),
        });
        const ownReservation = reservePendingInputForOwner(agentId, ownId);
        const passes: ("direct" | "background")[] = [];
        drainLaneTestHooks.onPassStart = (_agent, kind) => {
          passes.push(kind);
        };
        // Hold the lane after a first pass so the next requests queue behind it.
        const atExit = gate();
        const resumeExit = gate();
        let exits = 0;
        drainLaneTestHooks.beforeLaneExit = async () => {
          exits += 1;
          if (exits !== 1) return;
          atExit.release();
          await resumeExit.reached;
        };
        const busy = requestPendingInputDrain(db, agentId, { kind: "dispatch" });
        let delivery: ReturnType<typeof deliverOrQueueToAgent> | undefined;
        let settled = false;
        try {
          try {
            await atExit.reached;
            await expect(requestPendingInputDrain(db, agentId, { kind: "dispatch" })).resolves.toBe(
              "queue",
            );
            delivery = deliverOrQueueToAgent(db, {
              kind: "review_notice",
              taskId,
              targetAgentId: agentId,
              payload: "own reserved row",
              interruptAfterInput: false,
              reservedNotificationId: "reserved-owner:own",
              reservation: ownReservation,
              throwOnDirectFailure: true,
            }).finally(() => {
              settled = true;
            });
          } finally {
            resumeExit.release();
            await expect(busy).resolves.toBe("queue");
          }
          // The owner's direct job parks at the earlier owner's row; it never
          // yields to its own row, and the coalesced unowned pass sends nothing.
          await waitFor(() => (parkedDrainJobsForTests(agentId) === 1 ? true : null));
          expect(passes.filter((kind) => kind === "direct").length).toBeGreaterThanOrEqual(2);
          expect(settled).toBe(false);
          await socketCheckpoint(runtime.ws);
          expect(sentTexts(runtime)).toEqual([]);
        } finally {
          releasePendingInputReservation(earlierReservation);
          if (delivery) await delivery;
          else releasePendingInputReservation(ownReservation);
        }
        await expect(delivery).resolves.toEqual({ outcome: "sent" });
        await flushBackgroundWork();
        await socketCheckpoint(runtime.ws);
        expect(sentTexts(runtime)).toEqual(["earlier owner's row", "own reserved row"]);
        const [own] = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.id, ownId));
        expect(
          runtime.sendInputAttempts.filter((attempt) => attempt === own?.deliveryAttemptId),
        ).toHaveLength(1);
      },
    );
  });

  it("resumes a scheduler pass's reserved-head yield after that pass's wakeup lease ends", async () => {
    await withLiveAgents(
      "yield under scheduler admission",
      undefined,
      async ({ db, runtimeId, runtime, agentIds, insertRow }) => {
        const [agentId] = agentIds;
        const head = await insertRow(agentId, "reserved head");
        const reservation = reservePendingInputForOwner(agentId, head);
        let leaseHeld = true;
        const admitted = withSchedulerAdmission(db, {
          beforeCommit: () =>
            leaseHeld ? Promise.resolve() : Promise.reject(new WakeupLeaseLostError(runtimeId)),
        });
        // The scheduler pass meets the owner's reserved head and stops there.
        await expect(dispatchPendingInputsForAgent(admitted, agentId)).resolves.toBe("queue");
        await socketCheckpoint(runtime.ws);
        expect(sentTexts(runtime)).toEqual([]);

        // The pass ends; the owner then releases its row without sending it.
        leaseHeld = false;
        const errors = vi.spyOn(console, "error");
        try {
          releasePendingInputReservation(reservation);
          await flushBackgroundWork();
          await socketCheckpoint(runtime.ws);
          expect(sentTexts(runtime)).toEqual(["reserved head"]);
          expect(
            errors.mock.calls.flat().filter((arg) => arg instanceof WakeupLeaseLostError),
          ).toEqual([]);
        } finally {
          errors.mockRestore();
        }
      },
    );
  });

  it("frames a second input to the same agent while the first ACK is held", async () => {
    const firstOnWire = gate();
    const releaseAck = gate();
    let held = false;
    await withLiveAgents(
      "held ack second frame",
      (command) => {
        if (command.type !== "SendInput" || held) return undefined;
        held = true;
        firstOnWire.release();
        return releaseAck.reached;
      },
      async ({ db, runtime, agentIds, insertRow }) => {
        const [agentId] = agentIds;
        try {
          const first = await insertRow(agentId, "first, ACK held");
          // The direct caller resolves at the frame write, not at the ACK.
          await expect(dispatchPendingInputsForAgent(db, agentId)).resolves.toBe("sent");
          await firstOnWire.reached;
          const [heldClaim] = await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.id, first));
          expect(heldClaim?.dispatchClaimedAt).toBeInstanceOf(Date);
          expect(heldClaim?.deliveryAttemptId).toBe(runtime.sendInputAttempts[0]);

          await insertRow(agentId, "second, framed meanwhile");
          await expect(dispatchPendingInputsForAgent(db, agentId)).resolves.toBe("sent");
          await waitFor(() => (sentTexts(runtime).length === 2 ? true : null), {
            message: "the second input was never framed",
          });
          await socketCheckpoint(runtime.ws);
          expect(sentTexts(runtime)).toEqual(["first, ACK held", "second, framed meanwhile"]);
          // The ACK-held claim is untouched by the second pass.
          const [still] = await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.id, first));
          expect(still).toMatchObject({
            dispatchClaimedAt: heldClaim?.dispatchClaimedAt,
            deliveryAttemptId: heldClaim?.deliveryAttemptId,
            sentSpawnIncarnationId: heldClaim?.sentSpawnIncarnationId,
          });
        } finally {
          releaseAck.release();
        }
        await flushBackgroundWork();
        expect(runtime.sendInputAttempts).toHaveLength(2);
      },
    );
  });

  it("hands input sent on a non-owning replica to the owner's scheduler pass, which frames it FIFO within a poll", async () => {
    // One process plays both replicas. The origin's async context sees the
    // runtime's socket on another replica; the scheduler worker, started
    // outside it, is the socket owner's.
    const originContext = new AsyncLocalStorage<true>();
    const relayed: string[] = [];
    const frameAt = new Map<string, number>();
    const previous = runtimeReplicaPort();
    await withLiveAgents(
      "hand-off to the owner replica",
      (command) => {
        if (command.type === "SendInput") frameAt.set(command.text, performance.now());
        return undefined;
      },
      async ({ db, runtimeId, runtime, agentIds, insertRow }) => {
        const [agentId] = agentIds;
        const [row] = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
        const ownerPresence = {
          runtimeId,
          connectionId: runtime.connectionId,
          activeConnectionSeq: (row?.activeConnectionSeq ?? 0) + 1,
          capabilities: [],
          ready: true,
        };
        installRuntimeReplicaPort({
          changed: () => undefined,
          remote: (id) =>
            originContext.getStore() === true && id === runtimeId ? ownerPresence : undefined,
          remoteIds: () => (originContext.getStore() === true ? [runtimeId] : []),
          presenceComplete: () => true,
          send: (request) => {
            relayed.push(request.message.command.type);
            return Promise.reject(new Error("the origin never relays"));
          },
        });
        const pickups: number[] = [];
        const originMs: number[] = [];
        try {
          for (let round = 0; round < 5; round += 1) {
            const texts = [`round ${String(round)} first`, `round ${String(round)} second`];
            for (const [index, text] of texts.entries())
              await insertRow(agentId, text, new Date(Date.now() + index));
            const started = performance.now();
            await expect(
              originContext.run(true, () => dispatchPendingInputsForAgent(db, agentId)),
            ).resolves.toBe("queue");
            const returned = performance.now();
            originMs.push(returned - started);
            expect(
              texts.filter((text) => frameAt.has(text)),
              "framed by the origin",
            ).toEqual([]);
            // Drive the first eligible owner poll explicitly. Event-loop
            // starvation under concurrent load is not a scheduler interval.
            let eligible = false;
            let claimedPasses = 0;
            let passStartedAt = 0;
            let passFinishedAt = 0;
            const worker = startSchedulerWorker(db, {
              pollMs: 60_000,
              localSessions: () => (eligible ? localReadySessions() : []),
              runPass: async (wakeup) => {
                claimedPasses += 1;
                expect(wakeup.runtimeId).toBe(runtimeId);
                passStartedAt = performance.now();
                try {
                  return await runRuntimePass(wakeup, { db });
                } finally {
                  passFinishedAt = performance.now();
                }
              },
            });
            try {
              await worker.poll();
              expect(claimedPasses).toBe(0);
              eligible = true;
              await worker.poll();
              expect(claimedPasses, "demand claimed on the first eligible poll").toBe(1);
              await waitFor(() => (texts.every((text) => frameAt.has(text)) ? true : null), {
                timeout: 5_000,
                message: `round ${String(round)} was never framed by the owner`,
              });
            } finally {
              await worker.stop();
            }
            expect(claimedPasses).toBe(1);
            for (const text of texts) {
              expect(frameAt.get(text)).toBeGreaterThanOrEqual(passStartedAt);
              expect(frameAt.get(text)).toBeLessThanOrEqual(passFinishedAt);
            }
            pickups.push((frameAt.get(texts[0] ?? "") ?? Infinity) - returned);
          }
        } finally {
          installRuntimeReplicaPort(previous);
        }
        expect(relayed).toEqual([]);
        // Each pair framed once, first before second, by the owner alone.
        await socketCheckpoint(runtime.ws);
        expect(sentTexts(runtime)).toEqual(
          [0, 1, 2, 3, 4].flatMap((round) => [
            `round ${String(round)} first`,
            `round ${String(round)} second`,
          ]),
        );
        const sorted = [...pickups].sort((a, b) => a - b);
        console.info("[hand-off] owner pickup ms", {
          min: sorted[0],
          p50: sorted[Math.floor(sorted.length / 2)],
          max: sorted.at(-1),
          originMaxMs: Math.max(...originMs),
        });
      },
    );
  }, 60_000);

  it("reports more behind a busy lane when the backlog exceeds two bounded passes", async () => {
    const onWire = gate();
    const releaseAck = gate();
    let held = false;
    await withLiveAgents(
      "runtime sweep more",
      (command) => {
        if (command.type !== "SendInput" || held) return undefined;
        held = true;
        onWire.release();
        return releaseAck.reached;
      },
      async ({ db, runtime, runtimeId, agentIds, insertRow }) => {
        const [agentId] = agentIds;
        const backlog = 2 * PENDING_INPUT_FLUSH_BATCH_ROWS + 8;
        for (let index = 0; index < backlog; index++) {
          await insertRow(agentId, `backlog ${String(index)}`, new Date(1_000 + index));
        }
        const busy = requestPendingInputDrain(db, agentId, { kind: "dispatch" });
        await onWire.reached;
        const sweep = drainPendingInputsForRuntime(db, runtimeId);
        releaseAck.release();
        await expect(busy).resolves.toBe("sent");
        await expect(sweep).resolves.toEqual({ more: true, continuation: true, nextDueAt: null });
        await socketCheckpoint(runtime.ws);
        expect(sentTexts(runtime)).toHaveLength(2 * PENDING_INPUT_FLUSH_BATCH_ROWS);
        // The rearmed pass drains the rest.
        await expect(drainPendingInputsForRuntime(db, runtimeId)).resolves.toEqual({
          more: false,
          nextDueAt: null,
        });
        await socketCheckpoint(runtime.ws);
        expect(sentTexts(runtime)).toHaveLength(backlog);
      },
    );
  });
  describe("superseded child closed notices", () => {
    /** Make the live task a goal and give it a direct child closed by a member cancel. */
    async function cancelledGoalChild(db: PostgresSession["db"], goalTaskId: string) {
      await updateTaskPolicy(db, goalTaskId, { kind: "goal" });
      const [goal] = await db
        .select({
          projectId: tasks.projectId,
          createdBy: tasks.createdBy,
          accountId: projects.accountId,
        })
        .from(tasks)
        .innerJoin(projects, eq(projects.id, tasks.projectId))
        .where(eq(tasks.id, goalTaskId));
      if (!goal) throw new Error("goal missing");
      const child = await scaffoldTask(db, {
        accountId: goal.accountId,
        userId: goal.createdBy,
        withWorker: false,
        taskNumber: 2,
        coordinatorState: "working",
      });
      await updateTaskPolicy(db, child.taskId, {
        projectId: goal.projectId,
        goalTaskId,
        relatedTaskId: goalTaskId,
      });
      await claimTaskCloseTransition(db, child.taskId, {
        status: "cancelled",
        cause: "user",
        commandId: ulid(),
        ingress: "browser",
      });
      return child.taskId;
    }

    async function currentCloseNotice(db: PostgresSession["db"], childTaskId: string) {
      const owner = (await loadTaskLifecycleReplay(db, childTaskId)).state.terminalOwner;
      const notice = (await childStatusEffects(db, childTaskId)).find(
        (row) => row.status === "closed" && row.discriminator === owner?.eventId,
      );
      if (!notice) throw new Error("closed notice was not armed");
      return notice;
    }

    /** Deliver the notice and drop its post-commit wake: the test owns dispatch. */
    async function admitWithoutWake(
      db: PostgresSession["db"],
      notice: Awaited<ReturnType<typeof currentCloseNotice>>,
    ) {
      const collected = await collectCommitEffects("root", async () =>
        EFFECT_HANDLERS.db_repair(notice.effect, { db }),
      );
      if (!collected.ok) return collected.rethrow();
      expect(collected.value).toMatchObject({ outcome: "succeeded" });
      const [row] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.refId, notice.refId));
      if (!row) throw new Error("closed notice input missing");
      return row;
    }

    const providerClosed = (db: PostgresSession["db"], childTaskId: string) =>
      claimTaskCloseTransition(db, childTaskId, {
        status: "cancelled",
        cause: "pr_closed",
        commandId: ulid(),
        ingress: "git_webhook",
        providerOccurredAt: new Date(Date.now() + 60_000),
      });

    it("refuses a claimed copy superseded before its final fence and delivers the newer notice", async () => {
      await withLiveAgents(
        "superseded claimed notice",
        undefined,
        async ({ db, runtime, agentIds, taskId }) => {
          const [goalieId] = agentIds;
          const childTaskId = await cancelledGoalChild(db, taskId);
          const userCancel = await currentCloseNotice(db, childTaskId);
          const stale = await admitWithoutWake(db, userCancel);
          const writer = await caseSession("superseding provider close");
          const attempts: string[] = [];
          await dispatchPendingInputsForAgent(db, goalieId, {
            onClaimCommitted: async (claim) => {
              attempts.push(claim.deliveryAttemptId);
              if (attempts.length !== 1) return;
              expect(claim.id).toBe(stale.id);
              // The provider's close commits between the claim and the final fence.
              await providerClosed(writer.db, childTaskId);
            },
          });
          await flushBackgroundWork();
          await socketCheckpoint(runtime.ws);
          expect(attempts).toHaveLength(1);
          expect(runtime.sendInputAttempts).not.toContain(attempts[0]);
          expect(
            await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, stale.id)),
          ).toEqual([]);

          const providerCancel = await currentCloseNotice(db, childTaskId);
          expect(providerCancel.refId).not.toBe(userCancel.refId);
          const fresh = await admitWithoutWake(db, providerCancel);
          expect(fresh.payload).toBe(stale.payload);
          expect(await dispatchPendingInputsForAgent(db, goalieId)).toBe("sent");
          await flushBackgroundWork();
          await socketCheckpoint(runtime.ws);
          expect(sentTexts(runtime)).toEqual([fresh.payload]);
        },
      );
    });

    it("leaves an outstanding dispatched copy untouched when its reserved effect replays after supersession", async () => {
      const ackHeld = gate();
      const acks = gate();
      await withLiveAgents(
        "superseded dispatched notice",
        (command) => {
          if (command.type !== "SendInput") return undefined;
          ackHeld.release();
          return acks.reached;
        },
        async ({ db, runtime, agentIds, taskId }) => {
          const [goalieId] = agentIds;
          const childTaskId = await cancelledGoalChild(db, taskId);
          const userCancel = await currentCloseNotice(db, childTaskId);
          const row = await admitWithoutWake(db, userCancel);
          try {
            expect(await dispatchPendingInputsForAgent(db, goalieId)).toBe("sent");
            await ackHeld.reached;
            const [dispatched] = await db
              .select()
              .from(pendingAgentInputs)
              .where(eq(pendingAgentInputs.id, row.id));
            expect(dispatched?.dispatchClaimedAt).not.toBeNull();
            expect(dispatched?.deliveryAttemptId).not.toBeNull();

            await providerClosed(db, childTaskId);
            expect((await currentCloseNotice(db, childTaskId)).refId).not.toBe(userCancel.refId);
            expect(await EFFECT_HANDLERS.db_repair(userCancel.effect, { db })).toMatchObject({
              outcome: "succeeded",
            });
            expect(
              (
                await db
                  .select({ result: taskEffects.result })
                  .from(taskEffects)
                  .where(eq(taskEffects.id, userCancel.effect.id))
              )[0]?.result,
            ).toEqual({ childStatusNoticeDelivery: { refId: userCancel.refId } });
            expect(
              await db
                .select()
                .from(pendingAgentInputs)
                .where(
                  and(
                    eq(pendingAgentInputs.id, row.id),
                    eq(pendingAgentInputs.deliveryAttemptId, dispatched?.deliveryAttemptId ?? ""),
                  ),
                ),
            ).toEqual([dispatched]);
            expect(sentTexts(runtime)).toEqual([row.payload]);
          } finally {
            acks.release();
          }
        },
      );
    });
  });
});
