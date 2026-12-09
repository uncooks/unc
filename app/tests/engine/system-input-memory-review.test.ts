import { flushBackgroundWork } from "@/server/engine/background";
import type { RawData } from "ws";
import { drainPendingInputsForRuntime } from "@/server/engine/delivery";
import {
  activeAgentsSignal,
  signalEnvelope,
  testSignalContext,
  TEST_CONNECTION_ID,
  TEST_EXECUTION_IDENTITY,
  TEST_RUNTIME_INSTANCE_ID,
  TEST_SPAWN_INCARNATION_ID,
} from "../helpers/runtime-signal";
import { describe, expect, it, beforeEach, vi } from "vitest";
import WebSocket from "../helpers/runtime-test-websocket";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { isRuntimeConnected, resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import {
  RUNTIME_PROTOCOL_VERSION,
  controlPlaneToRuntimeMessageSchema,
} from "@/server/runtime/protocol";
import {
  agents,
  events,
  memories,
  memoryChangelog,
  memoryKinds,
  MEMORY_VISIBILITY_ALL,
  pendingAgentInputs,
  pendingInputCancellations,
  taskEffects,
  tasks,
  todos,
} from "@/server/db/schema";
import {
  initiateAgentShutdown,
  initiateCoordinatorDreaming,
  dispatchNextWorkerDream,
  settleAbandonedWorkerDream,
  sweepAbandonedWorkerDreams,
} from "@/server/engine/lifecycle";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { createTestRuntime, seedWorkflowWithTwoAgents } from "../helpers/runtime-fixtures";
import { startRuntimeWsTestServer } from "../helpers/runtime-ws-server";
import { waitFor } from "../helpers/assert";
import * as runtimeCommands from "@/server/runtime/commands";
import * as runtimeConnection from "@/server/runtime/connection";
import { seedAbandonedWorkerDream, dreamAgent } from "../helpers/idle-dream-wake";
import { sessionAuthority } from "@/server/runtime/session-authority";
import * as dreamMetrics from "@/server/engine/memory/dream-metrics";
import { SessionSupersededError } from "@/server/runtime/session-authority";
import { defaultDormancyDeps, runDormancySweepForTask } from "@/server/engine/dormancy";
import { seedDreamReview } from "../helpers/dream-review";
import { ensureDeliverableReviewFixture } from "../helpers/task-review-state";
import { seedAgentLifecycleProjection } from "../helpers/lifecycle";
import { acceptRuntimeCommand, checkedSpyOn } from "../helpers/runtime-command-mocks";
import { handleRuntimeSignal } from "@/server/runtime/signals";

beforeEach(() => {
  process.env.VITEST = "true";
  resetRuntimeConnectionsForTests();
});

function wsRawToUtf8(raw: RawData): string {
  if (typeof raw === "string") return raw;
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString("utf8");
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  return Buffer.from(raw).toString("utf8");
}

function handshakeMessage(runtimeId: string, apiKey: string, connectionId = TEST_CONNECTION_ID) {
  return JSON.stringify(
    signalEnvelope({
      connectionId,
      type: "Handshake",
      store: { encrypted: false, tokenKid: null },
      instanceId: TEST_RUNTIME_INSTANCE_ID,
      runtimeId,
      apiKey,
      version: "test",
      availableAdapters: [{ id: "claude", name: "Claude", models: [] }],
      capabilities: [],
    }),
  );
}

interface CapturedCommand {
  commandId: string;
  command: { type: string; agentId?: string; text?: string };
}

async function connectAndHandshake(
  port: number,
  runtimeId: string,
  apiKey: string,
  options: { connectionId?: string; ackSendInput?: boolean } = {},
): Promise<{ ws: WebSocket; sentCommands: CapturedCommand[] }> {
  const sentCommands: CapturedCommand[] = [];
  const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/runtime`);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => {
      resolve();
    });
    ws.once("error", reject);
  });
  ws.on("message", (raw) => {
    const text = wsRawToUtf8(raw);
    try {
      const parsed = controlPlaneToRuntimeMessageSchema.safeParse(JSON.parse(text));
      if (parsed.success) {
        const cmd = {
          commandId: parsed.data.commandId,
          command: parsed.data.command as CapturedCommand["command"],
        };
        sentCommands.push(cmd);
        if (cmd.command.type === "SendInput" && options.ackSendInput === false) return;
        ws.send(
          JSON.stringify({
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: parsed.data.commandId,
            accepted: true,
          }),
        );
      }
    } catch {
      /* ignore */
    }
  });
  ws.send(handshakeMessage(runtimeId, apiKey, options.connectionId));
  // Registration is what every caller below actually needs — `initiateAgentShutdown`
  // and friends THROW "target runtime not connected" rather than asserting, so a
  // fixed sleep here turns CI load into a failure in an unrelated assertion.
  await waitFor(() => isRuntimeConnected(runtimeId), {
    timeout: 5000,
    message: `runtime ${runtimeId} never registered as connected after its handshake`,
  });
  return { ws, sentCommands };
}

function closeWs(ws: WebSocket): Promise<void> {
  return new Promise<void>((resolve) => {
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

describe("SystemInput memory_review event emission", () => {
  describe("initiateAgentShutdown", () => {
    it("emits SystemInput event with memory_review kind when agent shuts down", async () => {
      const { db, pglite } = await createTestDatabase();
      const { port, close, idle } = await startRuntimeWsTestServer();
      let ws: WebSocket | null = null;
      try {
        const accountId = crypto.randomUUID();
        const { runtimeId, apiKey } = await createTestRuntime(db, {
          accountId,
        });
        const { workerAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
          workerRuntimeId: runtimeId,
          coordinatorRuntimeId: runtimeId,
        });
        const result = await connectAndHandshake(port, runtimeId, apiKey);
        ws = result.ws;
        result.sentCommands.length = 0;

        const worker = (
          await db.select().from(agents).where(eq(agents.id, workerAgentId)).limit(1)
        )[0];
        if (!worker) throw new Error("worker not found");

        await initiateAgentShutdown(db, worker);
        await flushBackgroundWork();
        await idle();

        // Verify SystemInput event with memory_review kind was created
        const systemInputEvents = await db.select().from(events).where(eq(events.taskId, taskId));

        const memoryReviewEvents = systemInputEvents.filter((e) => {
          return (
            e.eventType === "SystemInput" &&
            e.payload.type === "SystemInput" &&
            e.payload.kind === "memory_review"
          );
        });

        expect(memoryReviewEvents.length).toBeGreaterThanOrEqual(1);
        const ev = memoryReviewEvents[0];
        if (!ev) throw new Error("memory_review event not found");
        expect(ev.source).toBe("system");
        expect(ev.agentId).toBe(worker.id);
        if (ev.payload.type !== "SystemInput") throw new Error("not a SystemInput payload");
        expect(ev.payload.text).toMatch(/memory/i);
      } finally {
        if (ws) await closeWs(ws);
        await close();
        await destroyTestDatabase(pglite);
      }
    });
  });

  it.each(["review", "dormancy"] as const)(
    "retains an in-flight %s dream when a replacement socket invalidates its dispatch socket",
    async (path) => {
      const { db, pglite } = await createTestDatabase();
      const { port, close } = await startRuntimeWsTestServer();
      let first: Awaited<ReturnType<typeof connectAndHandshake>> | undefined;
      let replacement: Awaited<ReturnType<typeof connectAndHandshake>> | undefined;
      const observed: { error: Error | null } = { error: null };
      const send = runtimeCommands.sendRuntimeCommand;
      const dispatch = checkedSpyOn(runtimeCommands, "sendRuntimeCommand").mockImplementation(
        async (...args) => {
          try {
            return await send(...args);
          } catch (error) {
            if (error instanceof Error) observed.error = error;
            throw error;
          }
        },
      );
      try {
        const fixture = await seedDreamReview(db, { runtimeConnected: false });
        first = await connectAndHandshake(port, fixture.runtimeId, fixture.apiKey, {
          ackSendInput: false,
        });
        const now = new Date();
        await db.update(tasks).set({ dormancyStartedAt: now }).where(eq(tasks.id, fixture.taskId));
        const deps = { ...defaultDormancyDeps, now: () => now };
        const run = () =>
          path === "review"
            ? initiateCoordinatorDreaming(db, fixture.coordinator)
            : runDormancySweepForTask(db, fixture.taskId, deps);
        const inFlight = (async () => {
          await run();
          await drainPendingInputsForRuntime(db, fixture.runtimeId);
        })();
        const dispatched = first;
        await waitFor(
          () => dispatched.sentCommands.some((entry) => entry.command.type === "SendInput"),
          { timeout: 5000, message: "runtime never received memory-review SendInput" },
        );
        // The peer has received the command and deliberately withholds its ACK.
        replacement = await connectAndHandshake(port, fixture.runtimeId, fixture.apiKey, {
          connectionId: crypto.randomUUID(),
        });
        await waitFor(() => dispatched.ws.readyState === WebSocket.CLOSED, {
          timeout: 5000,
          message: "replacement did not invalidate the dispatch socket",
        });
        await inFlight;
        expect(observed.error).toBeInstanceOf(SessionSupersededError);
        expect(observed.error?.name).toBe("CommandAckLostError");
        const [claimed] = await db
          .select()
          .from(agents)
          .where(eq(agents.id, fixture.coordinator.id));
        expect(claimed?.dreamingRequestedAt).toBeInstanceOf(Date);
        expect(claimed?.lastDreamCompletedAt).toBeNull();
        expect(isRuntimeConnected(fixture.runtimeId)).toBe(true);
        await run();
        expect(
          dispatched.sentCommands.filter((entry) => entry.command.type === "SendInput"),
        ).toHaveLength(1);
        expect(
          replacement.sentCommands.filter((entry) => entry.command.type === "SendInput"),
        ).toHaveLength(0);
      } finally {
        dispatch.mockRestore();
        if (first) await closeWs(first.ws);
        if (replacement) await closeWs(replacement.ws);
        await close();
        await destroyTestDatabase(pglite);
      }
    },
  );

  describe("initiateCoordinatorDreaming guards", () => {
    it("skips dreaming when there is an open user-target question todo", async () => {
      const { db, pglite } = await createTestDatabase();
      const { port, close, idle } = await startRuntimeWsTestServer();
      let ws: WebSocket | null = null;
      try {
        const accountId = crypto.randomUUID();
        const { runtimeId, apiKey } = await createTestRuntime(db, {
          accountId,
        });
        const { coordinatorAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
          workerRuntimeId: runtimeId,
          coordinatorRuntimeId: runtimeId,
        });
        const result = await connectAndHandshake(port, runtimeId, apiKey);
        ws = result.ws;
        result.sentCommands.length = 0;

        // Insert an open user-target question todo (coordinator asked user, awaiting answer).
        // `createdByAgentId` must be set to the coord — the dreaming guard is
        // per-agent ("is THIS agent waiting on a reply?") and matches against it.
        await db.insert(todos).values({
          id: ulid(),
          taskId,
          seq: 1,
          content: "What should I do about the merge conflict?",
          completed: false,
          kind: "question",
          targetType: "user",
          targetUser: "testuser",
          createdByAgentId: coordinatorAgentId,
        });

        const coord = (
          await db.select().from(agents).where(eq(agents.id, coordinatorAgentId)).limit(1)
        )[0];
        if (!coord) throw new Error("coordinator not found");

        await initiateCoordinatorDreaming(db, coord);
        await flushBackgroundWork();
        await idle();

        // No AgentDreamingStarted event should be emitted
        const taskEvents = await db.select().from(events).where(eq(events.taskId, taskId));
        const dreamingEvents = taskEvents.filter((e) => e.eventType === "AgentDreamingStarted");
        expect(dreamingEvents).toHaveLength(0);

        // dreamingRequestedAt must remain null
        const coordAfter = (
          await db.select().from(agents).where(eq(agents.id, coordinatorAgentId)).limit(1)
        )[0];
        expect(coordAfter?.dreamingRequestedAt).toBeNull();
      } finally {
        if (ws) await closeWs(ws);
        await close();
        await destroyTestDatabase(pglite);
      }
    });

    it("skips dreaming when the coordinator has completed its review", async () => {
      const { db, pglite } = await createTestDatabase();
      const { port, close, idle } = await startRuntimeWsTestServer();
      let ws: WebSocket | null = null;
      try {
        const accountId = crypto.randomUUID();
        const { runtimeId, apiKey } = await createTestRuntime(db, {
          accountId,
        });
        const { coordinatorAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
          workerRuntimeId: runtimeId,
          coordinatorRuntimeId: runtimeId,
        });
        const result = await connectAndHandshake(port, runtimeId, apiKey);
        ws = result.ws;
        result.sentCommands.length = 0;

        await expect(ensureDeliverableReviewFixture(db, taskId)).resolves.toMatchObject({
          eligible: true,
        });
        await db
          .update(agents)
          .set({ lastDreamCompletedAt: new Date() })
          .where(eq(agents.id, coordinatorAgentId));
        // Completed review retains its started event for the transcript.
        await db.insert(events).values({
          id: ulid(),
          taskId,
          agentId: coordinatorAgentId,
          eventType: "AgentDreamingStarted",
          source: "system",
          payload: { type: "AgentDreamingStarted", agentId: "coordinator" },
        });

        const coord = (
          await db.select().from(agents).where(eq(agents.id, coordinatorAgentId)).limit(1)
        )[0];
        if (!coord) throw new Error("coordinator not found");

        await initiateCoordinatorDreaming(db, coord);
        await flushBackgroundWork();
        await idle();

        // Still only one AgentDreamingStarted event (the pre-inserted one, not a new one)
        const taskEvents = await db.select().from(events).where(eq(events.taskId, taskId));
        const dreamingEvents = taskEvents.filter((e) => e.eventType === "AgentDreamingStarted");
        expect(dreamingEvents).toHaveLength(1);

        // dreamingRequestedAt must remain null
        const coordAfter = (
          await db.select().from(agents).where(eq(agents.id, coordinatorAgentId)).limit(1)
        )[0];
        expect(coordAfter?.dreamingRequestedAt).toBeNull();
      } finally {
        if (ws) await closeWs(ws);
        await close();
        await destroyTestDatabase(pglite);
      }
    });
  });

  describe("sequential worker dreaming", () => {
    it("queues a worker stopped while a sibling is dreaming, then dispatches it on completion", async () => {
      const { db, pglite } = await createTestDatabase();
      const { port, close, idle } = await startRuntimeWsTestServer();
      let ws: WebSocket | null = null;
      try {
        const accountId = crypto.randomUUID();
        const { runtimeId, apiKey } = await createTestRuntime(db, {
          accountId,
        });
        const { workerAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
          workerRuntimeId: runtimeId,
          coordinatorRuntimeId: runtimeId,
        });

        const workerA = (
          await db.select().from(agents).where(eq(agents.id, workerAgentId)).limit(1)
        )[0];
        if (!workerA) throw new Error("worker A not found");

        // Insert a second worker in the same task, mirroring worker A's role.
        const [workerBRow] = await db
          .insert(agents)
          .values({
            taskId,
            runtimeId,
            roleId: workerA.roleId,
            state: "working",
            agentConfig: workerA.agentConfig,
            worktreePath: "/w2",
            branchName: "main",
            wireName: "worker_2",
            instanceIndex: 2,
            executionGeneration: TEST_EXECUTION_IDENTITY.executionGeneration,
            turnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
            turnEpoch: TEST_EXECUTION_IDENTITY.turnEpoch,
          })
          .returning({ id: agents.id });
        if (!workerBRow) throw new Error("worker B insert failed");
        const workerBId = workerBRow.id;
        await seedAgentLifecycleProjection(db, workerBId);

        const result = await connectAndHandshake(port, runtimeId, apiKey);
        ws = result.ws;
        result.sentCommands.length = 0;

        // Worker A is already mid-dream — it holds the per-task dreaming slot.
        const dreamStart = new Date();
        await db
          .update(agents)
          .set({ dreamingRequestedAt: dreamStart, shutdownRequestedAt: dreamStart })
          .where(eq(agents.id, workerAgentId));

        // Stopping worker B must NOT start a second concurrent dream.
        const workerB = (
          await db.select().from(agents).where(eq(agents.id, workerBId)).limit(1)
        )[0];
        if (!workerB) throw new Error("worker B not found");
        await initiateAgentShutdown(db, workerB);
        await flushBackgroundWork();
        await idle();

        const workerBQueued = (
          await db.select().from(agents).where(eq(agents.id, workerBId)).limit(1)
        )[0];
        expect(workerBQueued?.dreamingQueuedAt).not.toBeNull();
        expect(workerBQueued?.dreamingRequestedAt).toBeNull();

        const isForWorkerB = (e: {
          eventType: string;
          agentId: number | null;
          payload: { type: string; kind?: string };
        }) => e.agentId === workerBId;
        let taskEvents = await db.select().from(events).where(eq(events.taskId, taskId));
        expect(
          taskEvents.filter((e) => e.eventType === "AgentDreamingStarted").filter(isForWorkerB),
        ).toHaveLength(0);
        expect(
          taskEvents
            .filter(
              (e) =>
                e.eventType === "SystemInput" &&
                e.payload.type === "SystemInput" &&
                e.payload.kind === "memory_review",
            )
            .filter(isForWorkerB),
        ).toHaveLength(0);

        // Worker A finishes dreaming → the slot frees → worker B is promoted.
        await db
          .update(agents)
          .set({ dreamingRequestedAt: null, shutdownRequestedAt: null })
          .where(eq(agents.id, workerAgentId));
        await dispatchNextWorkerDream(db, taskId);
        await flushBackgroundWork();
        await idle();

        const workerBDreaming = (
          await db.select().from(agents).where(eq(agents.id, workerBId)).limit(1)
        )[0];
        expect(workerBDreaming?.dreamingRequestedAt).not.toBeNull();
        expect(workerBDreaming?.dreamingQueuedAt).toBeNull();

        taskEvents = await db.select().from(events).where(eq(events.taskId, taskId));
        expect(
          taskEvents.filter((e) => e.eventType === "AgentDreamingStarted").filter(isForWorkerB)
            .length,
        ).toBeGreaterThanOrEqual(1);
        expect(
          taskEvents
            .filter(
              (e) =>
                e.eventType === "SystemInput" &&
                e.payload.type === "SystemInput" &&
                e.payload.kind === "memory_review",
            )
            .filter(isForWorkerB).length,
        ).toBeGreaterThanOrEqual(1);
      } finally {
        if (ws) await closeWs(ws);
        await close();
        await destroyTestDatabase(pglite);
      }
    });

    it("does not let a dreamer that died mid-dream (state unknown) pin the queue", async () => {
      const { db, pglite } = await createTestDatabase();
      const { port, close, idle } = await startRuntimeWsTestServer();
      let ws: WebSocket | null = null;
      try {
        const accountId = crypto.randomUUID();
        const { runtimeId, apiKey } = await createTestRuntime(db, {
          accountId,
        });
        const { workerAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
          workerRuntimeId: runtimeId,
          coordinatorRuntimeId: runtimeId,
        });

        const workerA = (
          await db.select().from(agents).where(eq(agents.id, workerAgentId)).limit(1)
        )[0];
        if (!workerA) throw new Error("worker A not found");

        const [workerBRow] = await db
          .insert(agents)
          .values({
            taskId,
            runtimeId,
            roleId: workerA.roleId,
            state: "working",
            agentConfig: workerA.agentConfig,
            worktreePath: "/w2",
            branchName: "main",
            wireName: "worker_2",
            instanceIndex: 2,
            executionGeneration: TEST_EXECUTION_IDENTITY.executionGeneration,
            turnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
            turnEpoch: TEST_EXECUTION_IDENTITY.turnEpoch,
          })
          .returning({ id: agents.id });
        if (!workerBRow) throw new Error("worker B insert failed");
        const workerBId = workerBRow.id;
        await seedAgentLifecycleProjection(db, workerBId);

        const result = await connectAndHandshake(port, runtimeId, apiKey);
        ws = result.ws;
        result.sentCommands.length = 0;

        // Worker A holds a STALE dreaming marker but crashed mid-dream → state unknown.
        await db
          .update(agents)
          .set({
            dreamingRequestedAt: new Date(),
            shutdownRequestedAt: new Date(),
            state: "unknown",
          })
          .where(eq(agents.id, workerAgentId));

        // Queue + dispatch worker B — the live-state guard must ignore the dead
        // dreamer and promote B rather than jamming behind the stale marker.
        const workerB = (
          await db.select().from(agents).where(eq(agents.id, workerBId)).limit(1)
        )[0];
        if (!workerB) throw new Error("worker B not found");
        await initiateAgentShutdown(db, workerB);
        await flushBackgroundWork();
        await idle();

        const workerBAfter = (
          await db.select().from(agents).where(eq(agents.id, workerBId)).limit(1)
        )[0];
        expect(workerBAfter?.dreamingRequestedAt).not.toBeNull();
        expect(workerBAfter?.dreamingQueuedAt).toBeNull();
      } finally {
        if (ws) await closeWs(ws);
        await close();
        await destroyTestDatabase(pglite);
      }
    });
  });

  describe("initiateCoordinatorDreaming", () => {
    it("emits SystemInput event with memory_review kind during coordinator dreaming", async () => {
      const { db, pglite } = await createTestDatabase();
      const { port, close, idle } = await startRuntimeWsTestServer();
      let ws: WebSocket | null = null;
      try {
        const accountId = crypto.randomUUID();
        const { runtimeId, apiKey } = await createTestRuntime(db, {
          accountId,
        });
        const { coordinatorAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
          workerRuntimeId: runtimeId,
          coordinatorRuntimeId: runtimeId,
          workerState: "idle",
        });
        // Coordinator dreaming only fires while the task is settled at review
        // (Guard 3: live coord state idle + deliverable assessment).
        await expect(ensureDeliverableReviewFixture(db, taskId)).resolves.toMatchObject({
          eligible: true,
        });
        const result = await connectAndHandshake(port, runtimeId, apiKey);
        ws = result.ws;
        result.sentCommands.length = 0;

        await db.update(agents).set({ pid: 4400 }).where(eq(agents.id, coordinatorAgentId));
        const coord = (
          await db.select().from(agents).where(eq(agents.id, coordinatorAgentId)).limit(1)
        )[0];
        if (!coord) throw new Error("coordinator not found");

        await initiateCoordinatorDreaming(db, coord);
        await flushBackgroundWork();
        await idle();

        // Verify SystemInput event with memory_review kind was created
        const systemInputEvents = await db.select().from(events).where(eq(events.taskId, taskId));

        const memoryReviewEvents = systemInputEvents.filter((e) => {
          return (
            e.eventType === "SystemInput" &&
            e.payload.type === "SystemInput" &&
            e.payload.kind === "memory_review"
          );
        });

        expect(memoryReviewEvents.length).toBeGreaterThanOrEqual(1);
        const ev = memoryReviewEvents[0];
        if (!ev) throw new Error("memory_review event not found");
        expect(ev.source).toBe("system");
        expect(ev.agentId).toBe(coord.id);
        if (ev.payload.type !== "SystemInput") throw new Error("not a SystemInput payload");
        expect(ev.payload.text).toMatch(/memory|audit/i);
      } finally {
        if (ws) await closeWs(ws);
        await close();
        await destroyTestDatabase(pglite);
      }
    });

    // A CI fix or follow-up after the first review brings new workers whose
    // dreams change memory. The coordinator reviews again, over those changes only.
    it("reviews again for another agent's memory changes after its last review", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const fixture = await seedDreamReview(db, { workerState: "unknown" });
        const worker = fixture.worker;
        if (!worker) throw new Error("missing worker");
        const kindId = ulid();
        await db
          .insert(memoryKinds)
          .values({ id: kindId, projectId: fixture.projectId, name: "general", description: "g" });
        const seedMemory = async (seq: number, description: string) => {
          const id = ulid();
          await db.insert(memories).values({
            id,
            projectId: fixture.projectId,
            seq,
            description,
            kindId,
            content: description,
            readOnly: false,
            visibility: MEMORY_VISIBILITY_ALL,
            createdByAgentId: null,
          });
          return id;
        };
        const logCreate = async (
          memoryId: string,
          agentId: number,
          description: string,
          createdAt: Date,
        ) => {
          await db.insert(memoryChangelog).values({
            id: ulid(),
            memoryId,
            taskId: fixture.taskId,
            agentId,
            action: "memory-created",
            diff: { type: "memory", description: { old: null, new: description } },
            rationale: "test",
            createdAt,
          });
        };
        const reviewedAt = new Date(Date.now() - 60_000);
        await logCreate(
          await seedMemory(1, "reviewed worker change"),
          worker.id,
          "reviewed worker change",
          new Date(reviewedAt.getTime() - 1_000),
        );
        await logCreate(
          await seedMemory(2, "coordinator own change"),
          fixture.coordinator.id,
          "coordinator own change",
          new Date(reviewedAt.getTime() + 1_000),
        );
        await db
          .update(agents)
          .set({ lastDreamCompletedAt: reviewedAt })
          .where(eq(agents.id, fixture.coordinator.id));
        const readCoordinator = async () => {
          const [row] = await db
            .select()
            .from(agents)
            .where(eq(agents.id, fixture.coordinator.id))
            .limit(1);
          if (!row) throw new Error("missing coordinator");
          return row;
        };

        // Its own later change does not re-arm the review.
        await initiateCoordinatorDreaming(db, await readCoordinator());
        expect((await readCoordinator()).dreamingRequestedAt).toBeNull();

        await logCreate(
          await seedMemory(3, "follow-up worker change"),
          worker.id,
          "follow-up worker change",
          new Date(reviewedAt.getTime() + 2_000),
        );
        await initiateCoordinatorDreaming(db, await readCoordinator());
        expect((await readCoordinator()).dreamingRequestedAt).not.toBeNull();
        const [prompt] = await db
          .select({ payload: pendingAgentInputs.payload })
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.kind, "memory_review"));
        const changes = prompt?.payload
          .split("Memory changes during this task:")[1]
          ?.split("Memory gardening candidates:")[0];
        expect(changes).toContain("[3] [applied] created: follow-up worker change");
        expect(changes).toContain("[2] [applied] created: coordinator own change");
        expect(changes).not.toContain("reviewed worker change");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    // The settlement notice and in-flight input guards decline every dream
    // attempt they see, so they run before the prompt inputs are loaded.
    it.each([
      {
        held: "an unsent validation settlement notice",
        deliveryAttemptId: null,
        notificationId: "validation-round:held-round:settlement",
      },
      {
        held: "an input sent but not started",
        deliveryAttemptId: "attempt",
        notificationId: null,
      },
    ])("declines before building the prompt while $held waits", async (pending) => {
      const { db, pglite } = await createTestDatabase();
      const zeroResult = vi.spyOn(dreamMetrics, "loadZeroResultQueries");
      const gardening = vi.spyOn(dreamMetrics, "loadGardeningCandidates");
      try {
        const fixture = await seedDreamReview(db);
        const coordinatorAgentId = fixture.coordinator.id;
        const heldId = ulid();
        await db.insert(pendingAgentInputs).values({
          id: heldId,
          taskId: fixture.taskId,
          targetAgentId: coordinatorAgentId,
          payload: "Validation settled",
          kind: "review_notice",
          notificationId: pending.notificationId,
          ...(pending.deliveryAttemptId
            ? {
                dispatchClaimedAt: new Date(),
                deliveryAttemptId: crypto.randomUUID(),
                sentSpawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
              }
            : {}),
        });
        const coord = fixture.coordinator;
        await initiateCoordinatorDreaming(db, coord);

        expect(zeroResult.mock.calls.length).toBe(0);
        expect(gardening.mock.calls.length).toBe(0);
        const [after] = await db
          .select()
          .from(agents)
          .where(eq(agents.id, coordinatorAgentId))
          .limit(1);
        expect(after?.dreamingRequestedAt).toBeNull();

        // The same coordinator builds the prompt once the held row is gone.
        await db.delete(pendingAgentInputs).where(eq(pendingAgentInputs.id, heldId));
        await initiateCoordinatorDreaming(db, coord);
        expect(zeroResult.mock.calls.length).toBe(1);
        expect(gardening.mock.calls.length).toBe(1);
      } finally {
        zeroResult.mockRestore();
        gardening.mockRestore();
        await destroyTestDatabase(pglite);
      }
    });

    // The runtime dispatches an input it queued mid-turn right after the turn's
    // Idle. Claiming the dream on that Idle would let the queued turn's own
    // Idle complete the dream before the review prompt is sent.
    it("waits while an input sent to the coordinator has not started", async () => {
      const { db, pglite } = await createTestDatabase();
      const { port, close } = await startRuntimeWsTestServer();
      let ws: WebSocket | null = null;
      try {
        const accountId = crypto.randomUUID();
        const { runtimeId, apiKey } = await createTestRuntime(db, {
          accountId,
        });
        const { coordinatorAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
          workerRuntimeId: runtimeId,
          coordinatorRuntimeId: runtimeId,
          workerState: "idle",
        });
        await expect(ensureDeliverableReviewFixture(db, taskId)).resolves.toMatchObject({
          eligible: true,
        });
        const result = await connectAndHandshake(port, runtimeId, apiKey);
        ws = result.ws;
        result.sentCommands.length = 0;

        await db.update(agents).set({ pid: 4400 }).where(eq(agents.id, coordinatorAgentId));
        const inFlightId = ulid();
        await db.insert(pendingAgentInputs).values({
          id: inFlightId,
          taskId,
          targetAgentId: coordinatorAgentId,
          payload: "Validation round cancelled",
          kind: "review_notice",
          dispatchClaimedAt: new Date(),
          deliveryAttemptId: crypto.randomUUID(),
          sentSpawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
        });
        const readCoord = async () => {
          const [row] = await db
            .select()
            .from(agents)
            .where(eq(agents.id, coordinatorAgentId))
            .limit(1);
          if (!row) throw new Error("coordinator not found");
          return row;
        };
        const memoryReviews = async () =>
          (await db.select().from(events).where(eq(events.taskId, taskId))).filter(
            (e) =>
              e.eventType === "SystemInput" &&
              e.payload.type === "SystemInput" &&
              e.payload.kind === "memory_review",
          );

        await initiateCoordinatorDreaming(db, await readCoord());
        expect((await readCoord()).dreamingRequestedAt).toBeNull();
        expect(await memoryReviews()).toHaveLength(0);

        // The runtime's started proof consumes the row; the next Idle claims.
        await db.delete(pendingAgentInputs).where(eq(pendingAgentInputs.id, inFlightId));
        await initiateCoordinatorDreaming(db, await readCoord());
        expect((await readCoord()).dreamingRequestedAt).not.toBeNull();
        expect(await memoryReviews()).toHaveLength(1);
      } finally {
        if (ws) await closeWs(ws);
        await close();
        await destroyTestDatabase(pglite);
      }
    });

    it("waits while a retry replacement's continue has not started", async () => {
      const { db, pglite } = await createTestDatabase();
      const { port, close } = await startRuntimeWsTestServer();
      let ws: WebSocket | null = null;
      try {
        const accountId = crypto.randomUUID();
        const { runtimeId, apiKey } = await createTestRuntime(db, {
          accountId,
        });
        const { coordinatorAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
          workerRuntimeId: runtimeId,
          coordinatorRuntimeId: runtimeId,
          workerState: "idle",
        });
        await expect(ensureDeliverableReviewFixture(db, taskId)).resolves.toMatchObject({
          eligible: true,
        });
        const result = await connectAndHandshake(port, runtimeId, apiKey);
        ws = result.ws;
        result.sentCommands.length = 0;

        await db
          .update(agents)
          .set({ pid: 4400, turnEpoch: 0 })
          .where(eq(agents.id, coordinatorAgentId));
        const readCoord = async () => {
          const [row] = await db
            .select()
            .from(agents)
            .where(eq(agents.id, coordinatorAgentId))
            .limit(1);
          if (!row) throw new Error("coordinator not found");
          return row;
        };
        const coord = await readCoord();
        // The replacement's Continue: ACKed, but its turn has not started.
        await db.insert(taskEffects).values({
          id: ulid(),
          taskId,
          effectKind: "runtime_input",
          target: String(coordinatorAgentId),
          originKey: `retry_resume:${ulid()}`,
          originCycle: 1,
          state: "succeeded",
          payload: { input: "continue" },
          runtimeId,
          agentId: String(coordinatorAgentId),
          executionGeneration: coord.executionGeneration,
          spawnIncarnationId: coord.turnIncarnationId,
        });
        const memoryReviews = async () =>
          (await db.select().from(events).where(eq(events.taskId, taskId))).filter(
            (e) =>
              e.eventType === "SystemInput" &&
              e.payload.type === "SystemInput" &&
              e.payload.kind === "memory_review",
          );

        await initiateCoordinatorDreaming(db, coord);
        expect((await readCoord()).dreamingRequestedAt).toBeNull();
        expect(await memoryReviews()).toHaveLength(0);

        // The Continue turn ran; its closing Idle claims the review.
        await db.update(agents).set({ turnEpoch: 1 }).where(eq(agents.id, coordinatorAgentId));
        await initiateCoordinatorDreaming(db, await readCoord());
        expect((await readCoord()).dreamingRequestedAt).not.toBeNull();
        expect(await memoryReviews()).toHaveLength(1);
      } finally {
        if (ws) await closeWs(ws);
        await close();
        await destroyTestDatabase(pglite);
      }
    });
  });
});

describe("abandoned worker dream settlement guards", () => {
  it.each([
    "pending_prompt",
    "claimed_prompt",
    "generation",
    "incarnation",
    "request",
    "old_idle",
    "same_idle",
    "missing_idle",
    "observed_incarnation",
    "working",
    "grace",
    "dormancy_cancellation",
  ] as const)("retains the dream when blocked by %s", async (blockedBy) => {
    const { db, pglite } = await createTestDatabase();
    const connected = vi.spyOn(runtimeConnection, "isRuntimeConnected").mockReturnValue(true);
    try {
      const s = await seedAbandonedWorkerDream(db, blockedBy !== "dormancy_cancellation");
      const worker = s.abandonedWorker;
      if (!worker.turnIncarnationId) throw new Error("missing incarnation");
      if (blockedBy === "pending_prompt" || blockedBy === "claimed_prompt") {
        await db.insert(pendingAgentInputs).values({
          id: ulid(),
          taskId: s.taskId,
          targetAgentId: worker.id,
          kind: "memory_review",
          payload: "review still owed",
          ...(blockedBy === "claimed_prompt"
            ? {
                dispatchClaimedAt: new Date(),
                deliveryAttemptId: crypto.randomUUID(),
                sentSpawnIncarnationId: worker.turnIncarnationId,
              }
            : {}),
        });
      } else if (blockedBy === "generation") {
        await db
          .update(agents)
          .set({ executionGeneration: worker.executionGeneration + 1 })
          .where(eq(agents.id, worker.id));
      } else if (blockedBy === "incarnation") {
        await db
          .update(agents)
          .set({ turnIncarnationId: crypto.randomUUID() })
          .where(eq(agents.id, worker.id));
      } else if (blockedBy === "request") {
        await db
          .update(agents)
          .set({ dreamingRequestedAt: new Date(s.requestedAt.getTime() - 1_000) })
          .where(eq(agents.id, worker.id));
      } else if (blockedBy === "old_idle") {
        await db
          .update(agents)
          .set({ runtimeObservedAt: new Date(s.requestedAt.getTime() - 1) })
          .where(eq(agents.id, worker.id));
      } else if (blockedBy === "same_idle" || blockedBy === "missing_idle") {
        await db
          .update(agents)
          .set({ runtimeObservedAt: blockedBy === "same_idle" ? s.requestedAt : null })
          .where(eq(agents.id, worker.id));
      } else if (blockedBy === "observed_incarnation") {
        await db
          .update(agents)
          .set({ runtimeObservedSpawnIncarnationId: crypto.randomUUID() })
          .where(eq(agents.id, worker.id));
      } else if (blockedBy === "working") {
        await db.update(agents).set({ state: "working" }).where(eq(agents.id, worker.id));
      } else if (blockedBy === "dormancy_cancellation") {
        await db.insert(pendingInputCancellations).values({
          id: ulid(),
          agentId: worker.id,
          runtimeId: s.runtimeId,
          spawnIncarnationId: worker.turnIncarnationId,
          deliveryAttemptId: crypto.randomUUID(),
        });
      }
      const before = await dreamAgent(db, worker.id);
      const snapshot =
        blockedBy === "grace"
          ? { ...worker, dreamingRequestedAt: new Date(s.now.getTime() - 60_000) }
          : worker;
      if (blockedBy === "grace") {
        await db
          .update(agents)
          .set({
            dreamingRequestedAt: snapshot.dreamingRequestedAt,
            runtimeObservedAt: new Date(s.now.getTime() - 10_000),
          })
          .where(eq(agents.id, worker.id));
      }
      const checkpoint = blockedBy === "grace" ? await dreamAgent(db, worker.id) : before;
      expect(
        await settleAbandonedWorkerDream(
          db,
          ["generation", "incarnation", "request"].includes(blockedBy) ? snapshot : checkpoint,
          {
            now: s.now,
            authority: sessionAuthority(s.runtimeId, `test:${s.runtimeId}`, 1),
          },
        ),
      ).toBe(false);
      expect(await dreamAgent(db, worker.id)).toEqual(checkpoint);
      if (blockedBy === "pending_prompt" || blockedBy === "claimed_prompt")
        expect(await db.select().from(pendingAgentInputs)).toHaveLength(1);
    } finally {
      connected.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });

  it("settles a shutdown dream whose Idle a reconnect snapshot superseded", async () => {
    const { db, pglite } = await createTestDatabase();
    const connected = vi.spyOn(runtimeConnection, "isRuntimeConnected").mockReturnValue(true);
    const send = checkedSpyOn(runtimeCommands, "sendRuntimeCommand").mockImplementation(
      acceptRuntimeCommand,
    );
    try {
      const s = await seedAbandonedWorkerDream(db);
      const worker = s.abandonedWorker;
      if (!worker.turnIncarnationId || worker.pid === null) throw new Error("missing identity");
      // The dream turn was running when the socket dropped; its Idle never landed.
      await db
        .update(agents)
        .set({
          state: "working",
          runtimeObservedState: "working",
          runtimeObservedAt: new Date(s.requestedAt.getTime() - 1),
        })
        .where(eq(agents.id, worker.id));
      const connectionId = `test:${s.runtimeId}`;
      await handleRuntimeSignal(
        activeAgentsSignal(
          [
            {
              agentId: String(worker.id),
              state: "idle",
              pid: worker.pid,
              executionGeneration: worker.executionGeneration,
              spawnIncarnationId: worker.turnIncarnationId,
            },
          ],
          connectionId,
        ),
        testSignalContext({
          runtimeId: s.runtimeId,
          connectionId,
          sessionAuthority: sessionAuthority(s.runtimeId, connectionId, 1),
          signalId: crypto.randomUUID(),
        }),
      );
      // The snapshot leaves a shutdown dream to the abandoned-dream sweep.
      expect((await dreamAgent(db, worker.id)).dreamingRequestedAt).toEqual(s.requestedAt);

      await sweepAbandonedWorkerDreams(db, {
        taskId: s.taskId,
        authority: sessionAuthority(s.runtimeId, connectionId, 1),
      });
      const after = await dreamAgent(db, worker.id);
      expect(after.dreamingRequestedAt).toBeNull();
      expect(after.lastDreamCompletedAt).toBeInstanceOf(Date);
      expect(
        await db
          .select({ kind: taskEffects.effectKind, target: taskEffects.target })
          .from(taskEffects)
          .where(eq(taskEffects.taskId, s.taskId)),
      ).toContainEqual({ kind: "runtime_stop", target: String(worker.id) });
    } finally {
      send.mockRestore();
      connected.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });

  it("settles a dormancy dream without StopAgent and leaves the worker idle", async () => {
    const { db, pglite } = await createTestDatabase();
    const connected = vi.spyOn(runtimeConnection, "isRuntimeConnected").mockReturnValue(true);
    const send = checkedSpyOn(runtimeCommands, "sendRuntimeCommand");
    try {
      const s = await seedAbandonedWorkerDream(db, false);
      expect(
        await settleAbandonedWorkerDream(db, s.abandonedWorker, {
          now: s.now,
          authority: sessionAuthority(s.runtimeId, `test:${s.runtimeId}`, 1),
        }),
      ).toBe(true);
      const after = await dreamAgent(db, s.abandonedWorker.id);
      expect(after.state).toBe("idle");
      expect(after.dreamingRequestedAt).toBeNull();
      expect(after.dreamingQueuedAt).toBeNull();
      expect(after.lastDreamCompletedAt).not.toBeNull();
      expect(after.shutdownRequestedAt).toBeNull();
      expect(send.mock.calls.some((call) => call[1].type === "StopAgent")).toBe(false);
    } finally {
      send.mockRestore();
      connected.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });
});
