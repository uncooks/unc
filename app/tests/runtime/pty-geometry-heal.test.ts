import * as runtimeConnection from "@/server/runtime/connection";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
/**
 * Telling a runtime that nobody is watching an agent's PTY.
 *
 * A browser terminal dialog registers a stream and sizes the agent's PTY to its
 * own window. That detach can be lost — the browser closes while the runtime's
 * command channel is down, and `/ws/ui` unregisters in `finally` either way —
 * leaving the runtime holding a stream id the control plane can no longer name.
 * It keeps shipping `PtyOutput` nobody reads and never restores the
 * geometry, so the agent can remain stuck at
 * 46 columns where Claude hard-breaks long tokens and delivery could not be
 * proven.
 *
 * Only the control plane can tell that nobody is watching, so it says so: on a
 * reconnect snapshot, and when a pending stream start ends without registering.
 * A runtime too old for the detach still gets the geometry half.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { WebSocket } from "ws";
import { runtimes } from "@/server/db/schema";
import { addPtyStreamer, removePtyStreamer, reservePtyStart } from "@/server/ui/hub";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { seedAgentLifecycleProjection } from "../helpers/lifecycle";
import {
  activeAgentsSignal,
  TEST_CONNECTION_ID,
  TEST_SPAWN_INCARNATION_ID,
  testSignalContext,
} from "../helpers/runtime-signal";
import { checkedCommandWithAckMock, runSendBoundary } from "../helpers/runtime-command-mocks";

vi.mock("@/server/runtime/connection", { spy: true });

const dispatched: { type: string; agentId?: string; rows?: number; cols?: number }[] = [];
/** What the runtime under test advertises, per case. */
/** Whether the runtime's socket is up, per case. */
const runtimeConnected = { value: true };
/** Runs before each send, inside the dispatch fence — the race hook. */
const beforeSend = {
  fn: () => {
    /* no hook installed */
  },
};

const { handleRuntimeSignal } = await import("@/server/runtime/signals");
const { dropOrphanPtyViewers } = await import("@/server/runtime/commands");

interface Fixture {
  db: TestDb;
  pglite: Parameters<typeof destroyTestDatabase>[0];
  taskId: string;
  agentId: number;
  runtimeId: string;
}

let fixture: Fixture;

function openSocket(): WebSocket {
  return { readyState: WebSocket.OPEN } as Partial<WebSocket> as WebSocket;
}

function witnessFor(agentId: number, runtimeId: string) {
  return {
    agentId: String(agentId),
    runtimeId,
    executionGeneration: 0,
    turnIncarnationId: TEST_SPAWN_INCARNATION_ID,
  };
}

function healTargetFor(agentId: number, runtimeId: string) {
  return {
    agentId: String(agentId),
    runtimeId,
    executionGeneration: 0,
    spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
  };
}

beforeEach(async () => {
  vi.mocked(runtimeConnection.isRuntimeConnected).mockImplementation(() => runtimeConnected.value);
  vi.mocked(runtimeConnection.sendCommandWithAck)
    .mockReset()
    .mockImplementation(
      checkedCommandWithAckMock(
        async (...args: Parameters<typeof runtimeConnection.sendCommandWithAck>) => {
          beforeSend.fn();
          await runSendBoundary(args, () => {
            const command = args[1].command as {
              type: string;
              agentId?: string;
              rows?: number;
              cols?: number;
            };
            dispatched.push({
              type: command.type,
              agentId: command.agentId,
              rows: command.rows,
              cols: command.cols,
            });
          });
          return {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: "pty-geometry-test",
            accepted: true,
          };
        },
      ),
    );
  dispatched.length = 0;
  runtimeConnected.value = true;
  beforeSend.fn = () => {
    /* no hook installed */
  };
  const { db, pglite } = await createTestDatabase();
  const scaffold = await scaffoldTask(db, { withWorker: false, coordinatorState: "working" });
  const { runtimeId } = await createTestRuntime(db, {
    accountId: scaffold.accountId,
  });
  await db
    .update(runtimes)
    .set({
      status: "connected",
      activeConnectionId: TEST_CONNECTION_ID,
      activeConnectionSeq: 0,
    })
    .where(eq(runtimes.id, runtimeId));
  await seedAgentLifecycleProjection(db, scaffold.coordinator.id);
  fixture = {
    db,
    pglite,
    taskId: scaffold.taskId,
    agentId: scaffold.coordinator.id,
    runtimeId,
  };
});

afterEach(async () => {
  await destroyTestDatabase(fixture.pglite);
});

describe("dropOrphanPtyViewers", () => {
  it("drops every stream an unwatched agent still has open", async () => {
    await dropOrphanPtyViewers(healTargetFor(fixture.agentId, fixture.runtimeId));

    expect(dispatched).toEqual([{ type: "PtyStreamStopAll", agentId: String(fixture.agentId) }]);
  });

  it("says nothing to a runtime whose socket is down", async () => {
    // The reported failure: the browser closes during an outage. Nothing can be
    // delivered here, and the runtime's reconnect snapshot is what heals it.
    runtimeConnected.value = false;

    await dropOrphanPtyViewers(healTargetFor(fixture.agentId, fixture.runtimeId));

    expect(dispatched).toEqual([]);
  });

  it("leaves an agent alone while a viewer is registered", async () => {
    const ws = openSocket();
    addPtyStreamer(fixture.taskId, ws, witnessFor(fixture.agentId, fixture.runtimeId), "stream-1");

    await dropOrphanPtyViewers(healTargetFor(fixture.agentId, fixture.runtimeId));

    expect(dispatched).toEqual([]);
    removePtyStreamer(fixture.taskId, ws, {
      ...witnessFor(fixture.agentId, fixture.runtimeId),
      streamId: "stream-1",
    });
  });

  it("leaves an agent alone while a viewer is still being admitted", async () => {
    const ws = openSocket();
    const release = reservePtyStart(ws, witnessFor(fixture.agentId, fixture.runtimeId));

    await dropOrphanPtyViewers(healTargetFor(fixture.agentId, fixture.runtimeId));
    expect(dispatched).toEqual([]);

    // Releasing without a registration is the failed admission: nothing else
    // will notice this agent has no viewer, so the release heals it.
    release();
    await dropOrphanPtyViewers(healTargetFor(fixture.agentId, fixture.runtimeId));
    expect(dispatched).toHaveLength(1);
  });

  it("refuses at the send boundary when a viewer reserved in the meantime", async () => {
    const ws = openSocket();
    let release = () => {
      /* replaced by the hook below */
    };
    beforeSend.fn = () => {
      release = reservePtyStart(ws, witnessFor(fixture.agentId, fixture.runtimeId));
    };

    await dropOrphanPtyViewers(healTargetFor(fixture.agentId, fixture.runtimeId));

    expect(dispatched).toEqual([]);
    release();
  });
});

describe("ActiveAgents", () => {
  it("heals every agent in the snapshot that has no viewer", async () => {
    await handleRuntimeSignal(
      activeAgentsSignal([
        {
          agentId: String(fixture.agentId),
          state: "working",
          pid: 4242,
          turnEpoch: 0,
          worktreePath: "/w",
        },
      ]),
      testSignalContext({ runtimeId: fixture.runtimeId, connectionId: TEST_CONNECTION_ID }),
    );
    await vi.waitFor(() => {
      expect(dispatched.filter((command) => command.type === "PtyStreamStopAll")).toEqual([
        { type: "PtyStreamStopAll", agentId: String(fixture.agentId) },
      ]);
    });
  });

  it("leaves a watched agent alone across a reconnect snapshot", async () => {
    const ws = openSocket();
    addPtyStreamer(fixture.taskId, ws, witnessFor(fixture.agentId, fixture.runtimeId), "stream-1");

    await handleRuntimeSignal(
      activeAgentsSignal([
        {
          agentId: String(fixture.agentId),
          state: "working",
          pid: 4242,
          turnEpoch: 0,
          worktreePath: "/w",
        },
      ]),
      testSignalContext({ runtimeId: fixture.runtimeId, connectionId: TEST_CONNECTION_ID }),
    );

    expect(dispatched.filter((command) => command.type === "PtyStreamStopAll")).toEqual([]);
    removePtyStreamer(fixture.taskId, ws, {
      ...witnessFor(fixture.agentId, fixture.runtimeId),
      streamId: "stream-1",
    });
  });
});
