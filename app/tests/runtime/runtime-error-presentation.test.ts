import { setRuntimeStateStream } from "../helpers/runtime-fixtures";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import type { WebSocket } from "ws";
import { agents, events, runtimes } from "@/server/db/schema";
import { mapUiEventWireToTranscriptEvent } from "@/lib/chat-transcript-events";
import { parseUiEventWireJson } from "@/lib/ui-event-wire";
import { uiEventWireFromRowOrNull } from "@/server/ui/event-wire";
import { registerUiTaskSubscriber } from "@/server/ui/hub";
import { handleRuntimeSignal, handleRuntimeSocketClosed } from "@/server/runtime/signals";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { flushBackgroundWork } from "@/server/engine/background";
import { EXECUTION_REPO_INVALIDATED } from "@/server/engine/agent-execution-repo";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { seedAgentLifecycleProjection } from "../helpers/lifecycle";
import {
  identifiedRuntimeSignal,
  testSignalContext,
  TEST_STREAM_EPOCH,
} from "../helpers/runtime-signal";

vi.mock("@/server/runtime/connection", async (original) => ({
  ...(await original<typeof import("@/server/runtime/connection")>()),
  isRuntimeConnected: vi.fn(() => false),
  runtimeHasCapability: vi.fn(() => true),
}));

class UiSocket {
  readyState = 1;
  messages: string[] = [];
  send(text: string) {
    this.messages.push(text);
  }
  close() {
    this.readyState = 3;
  }
}
const databases: Awaited<ReturnType<typeof createTestDatabase>>[] = [];
beforeEach(() => {
  vi.clearAllMocks();
});
afterEach(async () => {
  await flushBackgroundWork();
  await Promise.all(databases.splice(0).map(({ pglite }) => destroyTestDatabase(pglite)));
});
async function setup() {
  const testDb = await createTestDatabase();
  databases.push(testDb);
  const { db } = testDb;
  const s = await scaffoldTask(db, {
    withWorker: true,
    workerState: "unknown",
    coordinatorState: "unknown",
  });
  if (!s.worker) throw new Error("Worker missing");
  const workerId = s.worker.id;
  const { runtimeId } = await createTestRuntime(db, { accountId: s.accountId });
  const connectionId = crypto.randomUUID();
  const spawnIncarnationId = crypto.randomUUID();
  await db
    .update(runtimes)
    .set({
      status: "connected",
      activeConnectionId: connectionId,
      activeConnectionSeq: 1,
    })
    .where(eq(runtimes.id, runtimeId));
  await setRuntimeStateStream(db, runtimeId, { epoch: TEST_STREAM_EPOCH, sequence: 0 });
  await db
    .update(agents)
    .set({
      runtimeId,
      turnIncarnationId: spawnIncarnationId,
      pid: null,
    })
    .where(eq(agents.id, workerId));
  await seedAgentLifecycleProjection(db, workerId);
  const socket = new UiSocket();
  registerUiTaskSubscriber(s.taskId, socket as Partial<WebSocket> as WebSocket, "verbose", s);
  const context = testSignalContext({
    runtimeId,
    connectionId,
    signalId: crypto.randomUUID(),
    sessionAuthority: sessionAuthority(runtimeId, connectionId, 1),
  });
  return { db, ...s, workerId, runtimeId, spawnIncarnationId, socket, context };
}

function liveEvents(socket: UiSocket, type: string) {
  return socket.messages.flatMap((message) => {
    const wire = parseUiEventWireJson(message);
    return wire?.payload.type === type ? [wire] : [];
  });
}
async function journal(s: Awaited<ReturnType<typeof setup>>, eventType: string) {
  return s.db
    .select()
    .from(events)
    .where(and(eq(events.taskId, s.taskId), eq(events.eventType, eventType)));
}

describe("runtime error presentation journal", () => {
  it.each(["permanent", "transient", undefined] as const)(
    "publishes one replayable SpawnFailed carrier for %s failure",
    async (errorClass) => {
      const s = await setup();
      const error = "child stdio closed before listen URL appeared";
      const signal = identifiedRuntimeSignal({
        type: "SpawnFailed",
        agentId: String(s.workerId),
        executionGeneration: 0,
        spawnIncarnationId: s.spawnIncarnationId,
        error,
        ...(errorClass === undefined ? {} : { errorClass }),
      });
      await handleRuntimeSignal(signal, s.context);
      await flushBackgroundWork();
      const rows = await journal(s, "SpawnFailed");
      expect(rows).toHaveLength(1);
      const row = rows[0];
      if (!row) throw new Error("Spawn failure journal row missing");
      expect(row.payload).toMatchObject({ type: "SpawnFailed", error });
      expect(row.lifecycleSubjectKind).toBeNull();
      const lifecycleRows = await journal(s, "AgentLifecycleSpawnFailed");
      expect(lifecycleRows).toHaveLength(1);
      const lifecycle = lifecycleRows[0];
      if (!lifecycle) throw new Error("Spawn failure lifecycle row missing");
      expect(uiEventWireFromRowOrNull(lifecycle)).toBeNull();
      const replay = uiEventWireFromRowOrNull(row);
      if (!replay) throw new Error("Spawn failure replay missing");
      if (replay.payload.type !== "SpawnFailed") throw new Error("Spawn failure replay mistyped");
      expect(replay.payload.errorClass).toBe(errorClass);
      // Only the transient failure arms an automatic retry, so only it carries
      // `retryAt` and renders as the amber retrying row.
      const retryAt = replay.payload.retryAt;
      expect(retryAt !== undefined).toBe(errorClass === "transient");
      const at = retryAt
        ? new Date(retryAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
        : null;
      expect(mapUiEventWireToTranscriptEvent(replay)).toMatchObject(
        at === null
          ? { kind: "error", message: `Agent failed to start: ${error}` }
          : { kind: "warning", message: `Agent failed to start, retrying at ${at}: ${error}` },
      );
      await expect.poll(() => liveEvents(s.socket, "SpawnFailed")).toEqual([replay]);
      await handleRuntimeSignal(signal, s.context);
      await flushBackgroundWork();
      expect(await journal(s, "SpawnFailed")).toHaveLength(1);
      expect(liveEvents(s.socket, "SpawnFailed")).toEqual([replay]);
    },
  );

  it.each(["already exists", "replaced incarnation"] as const)(
    "suppresses the SpawnFailed carrier for %s",
    async (kind) => {
      const s = await setup();
      await handleRuntimeSignal(
        identifiedRuntimeSignal({
          type: "SpawnFailed",
          agentId: String(s.workerId),
          executionGeneration: 0,
          spawnIncarnationId:
            kind === "already exists" ? s.spawnIncarnationId : crypto.randomUUID(),
          error:
            kind === "already exists"
              ? `agent already exists: ${s.workerId}`
              : "child stdio closed before listen URL appeared",
          errorClass: "permanent",
        }),
        s.context,
      );
      await flushBackgroundWork();
      expect(await journal(s, "SpawnFailed")).toHaveLength(0);
      expect(liveEvents(s.socket, "SpawnFailed")).toHaveLength(0);
      const [owner] = await s.db.select().from(agents).where(eq(agents.id, s.workerId));
      expect(owner?.state).toBe("unknown");
    },
  );

  it("publishes one disconnected carrier for a working owner and leaves parked owners silent", async () => {
    const s = await setup();
    await s.db.update(agents).set({ state: "working", pid: 123 }).where(eq(agents.id, s.workerId));
    await seedAgentLifecycleProjection(s.db, s.workerId);
    await s.db
      .update(agents)
      .set({ runtimeId: s.runtimeId })
      .where(eq(agents.id, s.coordinator.id));
    await handleRuntimeSocketClosed(s.runtimeId, s.context.sessionAuthority ?? undefined);
    await flushBackgroundWork();
    const rows = await journal(s, "RuntimeDisconnected");
    expect(rows).toHaveLength(1);
    const row = rows[0];
    if (!row) throw new Error("Disconnect journal row missing");
    expect(row.agentId).toBe(s.workerId);
    expect(row.payload).toMatchObject({ type: "RuntimeDisconnected", runtimeId: s.runtimeId });
    const lifecycleRows = await journal(s, "AgentLifecycleDisconnected");
    expect(lifecycleRows).toHaveLength(1);
    const lifecycle = lifecycleRows[0];
    if (!lifecycle) throw new Error("Disconnect lifecycle row missing");
    expect(uiEventWireFromRowOrNull(lifecycle)).toBeNull();
    const replay = uiEventWireFromRowOrNull(row);
    if (!replay) throw new Error("Disconnect replay missing");
    expect(mapUiEventWireToTranscriptEvent(replay)).toMatchObject({
      kind: "error",
      message: "Runtime disconnected",
    });
    await expect.poll(() => liveEvents(s.socket, "RuntimeDisconnected")).toEqual([replay]);
    await handleRuntimeSocketClosed(s.runtimeId, s.context.sessionAuthority ?? undefined);
    await flushBackgroundWork();
    expect(await journal(s, "RuntimeDisconnected")).toHaveLength(1);
    expect(liveEvents(s.socket, "RuntimeDisconnected")).toEqual([replay]);
  });
  it.each(["idle", "errored"] as const)(
    "posts no disconnected carrier for an %s owner with a process",
    async (state) => {
      const s = await setup();
      await s.db.update(agents).set({ state, pid: 123 }).where(eq(agents.id, s.workerId));
      await seedAgentLifecycleProjection(s.db, s.workerId);
      await handleRuntimeSocketClosed(s.runtimeId, s.context.sessionAuthority ?? undefined);
      await flushBackgroundWork();
      expect(await journal(s, "AgentLifecycleDisconnected")).toHaveLength(1);
      expect(await journal(s, "RuntimeDisconnected")).toHaveLength(0);
      expect(liveEvents(s.socket, "RuntimeDisconnected")).toHaveLength(0);
      const [owner] = await s.db.select().from(agents).where(eq(agents.id, s.workerId));
      expect(owner).toMatchObject({ state: "unknown", pid: null });
    },
  );
  it("posts no disconnected carrier for a fenced errored owner without a process, on any close", async () => {
    const s = await setup();
    await s.db
      .update(agents)
      .set({
        state: "errored",
        pid: null,
        errorType: EXECUTION_REPO_INVALIDATED,
        stopReason: EXECUTION_REPO_INVALIDATED,
      })
      .where(eq(agents.id, s.workerId));
    await seedAgentLifecycleProjection(s.db, s.workerId);
    await handleRuntimeSocketClosed(s.runtimeId, s.context.sessionAuthority ?? undefined);
    await flushBackgroundWork();
    // A redeploy: the runtime reconnects on a new socket, which closes again.
    const reconnect = crypto.randomUUID();
    await s.db
      .update(runtimes)
      .set({ status: "connected", activeConnectionId: reconnect, activeConnectionSeq: 2 })
      .where(eq(runtimes.id, s.runtimeId));
    await handleRuntimeSocketClosed(s.runtimeId, sessionAuthority(s.runtimeId, reconnect, 2));
    await flushBackgroundWork();
    expect(await journal(s, "AgentLifecycleDisconnected")).toHaveLength(2);
    expect(await journal(s, "RuntimeDisconnected")).toHaveLength(0);
    expect(liveEvents(s.socket, "RuntimeDisconnected")).toHaveLength(0);
    const [owner] = await s.db.select().from(agents).where(eq(agents.id, s.workerId));
    expect(owner).toMatchObject({ state: "errored", errorType: EXECUTION_REPO_INVALIDATED });
  });
});
