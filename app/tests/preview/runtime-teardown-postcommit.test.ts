import * as runtimeConnection from "@/server/runtime/connection";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { EventEmitter } from "node:events";
import type WebSocket from "ws";
import { agents } from "@/server/db/schema";
import { assertRuntimeIoOutsideTransaction } from "@/server/db/transaction-scope";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { handleRuntimeSignal } from "@/server/runtime/signals";
import type { SessionAuthority } from "@/server/runtime/session-authority";
import { resetTunnelRegistryForTests } from "@/server/preview/tunnel-registry";
import { previewCoordinator, setPreviewCoordinatorForTests } from "@/server/preview";
import type { PreviewRecord } from "@/server/preview/state";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { TEST_SPAWN_INCARNATION_ID, testSignalContext } from "../helpers/runtime-signal";
import { acceptRuntimeCommand } from "../helpers/runtime-command-mocks";

vi.mock("@/server/runtime/commands", { spy: true });
import { checkedRuntimeCommandMock } from "../helpers/runtime-command-mocks";

vi.mock("@/server/runtime/connection", { spy: true });
class TunnelSocket extends EventEmitter {
  readyState = 1;
  close() {
    this.readyState = 3;
  }
  terminate() {
    this.close();
  }
  ping() {
    this.emit("pong");
  }
  send() {
    return;
  }
}
const tunnelSocket = () => new TunnelSocket() as never as WebSocket;
beforeEach(() => {
  vi.mocked(runtimeConnection.isRuntimeConnected).mockReturnValue(true);
  resetTunnelRegistryForTests();
  vi.mocked(sendRuntimeCommand).mockReset();
  vi.mocked(sendRuntimeCommand).mockImplementation(checkedRuntimeCommandMock(acceptRuntimeCommand));
});
afterEach(async () => {
  await previewCoordinator().close();
  setPreviewCoordinatorForTests(undefined);
  resetTunnelRegistryForTests();
});

async function install(agentId: string, runtimeId: string) {
  const coordinator = previewCoordinator();
  const { record } = await coordinator.state.begin(agentId, "dev-server", runtimeId);
  const admission = await coordinator.state.admit(record);
  if (!admission) throw new Error("missing admission");
  await coordinator.install(admission, tunnelSocket());
  return record;
}

it.each(["DevServerStopped", "DevServerFailed"] as const)(
  "%s sends after runFenced with its captured tunnel id",
  async (type) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "working" });
      const { runtimeId } = await createTestRuntime(db, {
        accountId: s.accountId,
      });
      const agentId = String(s.coordinator.id);
      await db
        .update(agents)
        .set({
          runtimeId,
          turnIncarnationId: TEST_SPAWN_INCARNATION_ID,
          devServerId: "dev-1",
          devServerUrl: "http://localhost:3100",
        })
        .where(eq(agents.id, s.coordinator.id));
      const captured = await install(agentId, runtimeId);
      let replacement: PreviewRecord | undefined;
      let capturedFenceCommitted = false;
      const authority: SessionAuthority = {
        runtimeId,
        connectionId: "preview-test",
        activeConnectionSeq: 1,
        assertHeld: () => Promise.resolve(),
        runFenced: async (root, body) => {
          const result = await root.transaction(body);
          if (
            result === captured ||
            (typeof result === "object" &&
              result !== null &&
              "tunnelId" in result &&
              result.tunnelId === captured.tunnelId)
          ) {
            capturedFenceCommitted = true;
            const current = await previewCoordinator().state.read(agentId, "dev-server");
            if (current) await previewCoordinator().remove(current);
            replacement = await install(agentId, runtimeId);
          }
          return result;
        },
      };
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        assertRuntimeIoOutsideTransaction(args[1].type);
        expect(capturedFenceCommitted).toBe(true);
        return acceptRuntimeCommand(...args);
      });
      await handleRuntimeSignal(
        type === "DevServerFailed"
          ? {
              type,
              agentId,
              executionGeneration: 0,
              spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
              devServerId: "dev-1",
              error: "failed",
            }
          : {
              type,
              agentId,
              executionGeneration: 0,
              spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
              devServerId: "dev-1",
            },
        testSignalContext({
          runtimeId,
          connectionId: authority.connectionId,
          sessionAuthority: authority,
          signalId: crypto.randomUUID(),
        }),
      );
      const commands = vi.mocked(sendRuntimeCommand).mock.calls.map(([, command]) => command);
      expect(commands).toContainEqual({
        type: "StopPreviewTunnel",
        agentId,
        tunnelId: captured.tunnelId,
        service: "dev-server",
        expectedExecutionGeneration: 0,
      });
      expect((await previewCoordinator().state.read(agentId, "dev-server"))?.tunnelId).toBe(
        replacement?.tunnelId,
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  },
);
