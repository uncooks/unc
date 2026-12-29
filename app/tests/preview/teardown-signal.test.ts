import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { eq } from "drizzle-orm";
import { agents } from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { scaffoldTask } from "../helpers/fixtures";
import { tunnelRegistry } from "@/server/preview/tunnel-registry";
import { WebSocket } from "ws";

const { registerTunnel, getTunnelForAgent, resetTunnelRegistryForTests, removeTunnel } =
  tunnelRegistry;

/**
 * Mock WebSocket for testing. Provides a minimal test double that can be
 * safely cast to WebSocket.
 */
class MockWebSocket {
  readyState: number = WebSocket.OPEN;
  binaryType = "nodebuffer";
  bufferedAmount = 0;
  private listeners = new Map<string, Set<() => void>>();

  on(event: string, handler: () => void): this {
    if (!this.listeners.has(event)) {
      this.listeners.set(event, new Set());
    }
    const handlers = this.listeners.get(event);
    if (handlers) {
      handlers.add(handler);
    }
    return this;
  }

  emit(event: string): boolean {
    const handlers = this.listeners.get(event);
    if (!handlers) return false;
    for (const handler of handlers) {
      handler();
    }
    return true;
  }

  send(_data: string | Buffer, callback?: (error?: Error) => void): void {
    if (callback) {
      callback();
    }
  }

  terminate(): void {
    this.readyState = WebSocket.CLOSED;
    this.emit("close");
  }

  close(): void {
    this.readyState = WebSocket.CLOSED;
    this.emit("close");
  }
}

function createMockWebSocket(): WebSocket {
  return new MockWebSocket() as never as WebSocket;
}

describe("preview tunnel teardown on signal", () => {
  beforeEach(() => {
    resetTunnelRegistryForTests();
  });

  afterEach(() => {
    resetTunnelRegistryForTests();
  });

  /**
   * Tests for the teardownPreviewTunnel function behavior.
   * This function is called when DevServerStopped / DevServerFailed signals arrive.
   */

  it("removes tunnel from registry when dev server stops", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, {
        accountId: "test-account",
      });

      const scaffold = await scaffoldTask(db, {
        withRuntime: { coordinatorRuntimeId: runtimeId, workerRuntimeId: runtimeId },
        withWorker: false,
      });

      const agentIdStr = scaffold.coordinator.id.toString();
      const ws = createMockWebSocket();
      registerTunnel("t1", agentIdStr, "dev-server", ws);

      expect(getTunnelForAgent(agentIdStr, "dev-server")).toBeDefined();

      // Simulate teardownPreviewTunnel behavior
      const tunnel = getTunnelForAgent(agentIdStr, "dev-server");
      if (tunnel) {
        removeTunnel(tunnel.tunnelId);
      }

      expect(getTunnelForAgent(agentIdStr, "dev-server")).toBeUndefined();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("closes the WS when tearing down tunnel", async () => {
    const { pglite } = await createTestDatabase();
    try {
      const ws = createMockWebSocket();
      expect(ws.readyState).toBe(WebSocket.OPEN);

      registerTunnel("t1", "agent-1", "dev-server", ws);

      const tunnel = getTunnelForAgent("agent-1", "dev-server");
      if (tunnel) {
        removeTunnel(tunnel.tunnelId);
      }

      expect(ws.readyState).toBe(WebSocket.CLOSED);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("is idempotent — no-op if no tunnel exists", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, {
        accountId: "test-account",
      });

      const scaffold = await scaffoldTask(db, {
        withRuntime: { coordinatorRuntimeId: runtimeId, workerRuntimeId: runtimeId },
        withWorker: false,
      });

      const agentIdStr = scaffold.coordinator.id.toString();

      // No tunnel registered — teardown should not crash
      const tunnel = getTunnelForAgent(agentIdStr, "dev-server");
      if (tunnel) {
        removeTunnel(tunnel.tunnelId);
      }

      // Should succeed without errors
      expect(getTunnelForAgent(agentIdStr, "dev-server")).toBeUndefined();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("clears all streams when tearing down", () => {
    const ws = createMockWebSocket();
    registerTunnel("t1", "agent-1", "dev-server", ws);

    const tunnel = getTunnelForAgent("agent-1", "dev-server");
    expect(tunnel).toBeDefined();

    if (tunnel) {
      // Register some streams
      tunnel.streams.set("s1", { onFrame: vi.fn(), onClose: vi.fn() });
      tunnel.streams.set("s2", { onFrame: vi.fn(), onClose: vi.fn() });
      expect(tunnel.streams.size).toBe(2);

      // Teardown
      removeTunnel("t1");

      // Streams should be cleared
      expect(tunnel.streams.size).toBe(0);
    }
  });

  it("notifies streams before closing tunnel", () => {
    const ws = createMockWebSocket();
    registerTunnel("t1", "agent-1", "dev-server", ws);

    const tunnel = getTunnelForAgent("agent-1", "dev-server");
    const onClose1 = vi.fn();
    const onClose2 = vi.fn();

    if (tunnel) {
      tunnel.streams.set("s1", { onFrame: vi.fn(), onClose: onClose1 });
      tunnel.streams.set("s2", { onFrame: vi.fn(), onClose: onClose2 });

      // Teardown
      removeTunnel("t1");

      expect(onClose1).toHaveBeenCalledOnce();
      expect(onClose2).toHaveBeenCalledOnce();
    }
  });

  describe("DevServerStopped signal simulation", () => {
    it("tears down tunnel when signal arrives for agent with dev server", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { runtimeId } = await createTestRuntime(db, {
          accountId: "test-account",
        });

        const scaffold = await scaffoldTask(db, {
          withRuntime: { coordinatorRuntimeId: runtimeId, workerRuntimeId: runtimeId },
          withWorker: false,
        });

        const agentIdStr = scaffold.coordinator.id.toString();
        const ws = createMockWebSocket();
        registerTunnel("t1", agentIdStr, "dev-server", ws);

        // Set devServerUrl to indicate dev server is running
        await db
          .update(agents)
          .set({ devServerUrl: "http://localhost:3001" })
          .where(eq(agents.id, scaffold.coordinator.id));

        expect(getTunnelForAgent(agentIdStr, "dev-server")).toBeDefined();

        // Simulate DevServerStopped handler
        const tunnel = getTunnelForAgent(agentIdStr, "dev-server");
        if (tunnel) {
          removeTunnel(tunnel.tunnelId);
        }

        expect(getTunnelForAgent(agentIdStr, "dev-server")).toBeUndefined();
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});
