import { setRuntimeStateStream } from "../helpers/runtime-fixtures";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import type { WebSocket } from "ws";
import { agents, events, runtimes } from "@/server/db/schema";
import { parseUiEventWireJson } from "@/lib/ui-event-wire";
import { uiEventWireFromRowOrNull } from "@/server/ui/event-wire";
import { registerUiTaskSubscriber } from "@/server/ui/hub";
import { handleRuntimeSignal } from "@/server/runtime/signals";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { flushBackgroundWork } from "@/server/engine/background";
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
  const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "unknown" });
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
    .where(eq(agents.id, s.coordinator.id));
  await seedAgentLifecycleProjection(db, s.coordinator.id);
  const socket = new UiSocket();
  registerUiTaskSubscriber(s.taskId, socket as Partial<WebSocket> as WebSocket, "verbose", s);
  const context = testSignalContext({
    runtimeId,
    connectionId,
    signalId: crypto.randomUUID(),
    sessionAuthority: sessionAuthority(runtimeId, connectionId, 1),
  });
  return { db, ...s, runtimeId, spawnIncarnationId, socket, context };
}

describe("AgentExited presentation journal", () => {
  it.each([
    { exitCode: 23, signal: null, exitReason: "error" },
    { exitCode: null, signal: "SIGKILL", exitReason: "error" },
    { exitCode: 0, signal: null, exitReason: "clean" },
    { exitCode: null, signal: "SIGTERM", exitReason: "stopped" },
  ] as const)("keeps replay and live exit evidence identical: %j", async (exit) => {
    const s = await setup();
    const signal = identifiedRuntimeSignal({
      type: "AgentExited",
      agentId: String(s.coordinator.id),
      executionGeneration: 0,
      spawnIncarnationId: s.spawnIncarnationId,
      ...exit,
    });
    await handleRuntimeSignal(signal, s.context);
    await flushBackgroundWork();
    const rows = await s.db
      .select()
      .from(events)
      .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "AgentExited")));
    expect(rows).toHaveLength(1);
    const row = rows[0];
    if (!row) throw new Error("Exit journal row missing");
    expect(row.payload).toMatchObject({ type: "AgentExited", ...exit });
    const lifecycleRows = await s.db
      .select()
      .from(events)
      .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "AgentLifecycleExited")));
    expect(lifecycleRows).toHaveLength(1);
    const lifecycle = lifecycleRows[0];
    if (!lifecycle) throw new Error("Exit lifecycle row missing");
    expect(uiEventWireFromRowOrNull(lifecycle)).toBeNull();
    const replay = uiEventWireFromRowOrNull(row);
    expect(replay?.payload).toMatchObject({
      type: "AgentExited",
      ...exit,
      exitCode: exit.exitCode === null ? null : String(exit.exitCode),
    });
    const live = () =>
      s.socket.messages.flatMap((message) => {
        const wire = parseUiEventWireJson(message);
        return wire?.payload.type === "AgentExited" ? [wire] : [];
      });
    await expect.poll(live).toHaveLength(1);
    expect(live()).toEqual([replay]);
    await handleRuntimeSignal(signal, s.context);
    await flushBackgroundWork();
    expect(
      await s.db
        .select()
        .from(events)
        .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "AgentExited"))),
    ).toHaveLength(1);
    expect(live()).toEqual([replay]);
  });

  it("keeps an exit from a replaced incarnation out of the presentation journal", async () => {
    const s = await setup();
    await handleRuntimeSignal(
      identifiedRuntimeSignal({
        type: "AgentExited",
        agentId: String(s.coordinator.id),
        executionGeneration: 0,
        spawnIncarnationId: crypto.randomUUID(),
        exitCode: 23,
        signal: null,
        exitReason: "error",
      }),
      s.context,
    );
    await flushBackgroundWork();
    expect(
      await s.db
        .select()
        .from(events)
        .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "AgentExited"))),
    ).toHaveLength(0);
    expect(
      s.socket.messages
        .map(parseUiEventWireJson)
        .filter((wire) => wire?.payload.type === "AgentExited"),
    ).toHaveLength(0);
  });
});
