import { describe, expect, it, beforeEach, afterEach, vi, assert } from "vitest";
import { WebSocket } from "ws";
import {
  registerTunnel,
  getTunnelForAgent,
  getTunnelById,
  removeTunnel,
  resetTunnelRegistryForTests,
  addViewerSession,
  removeViewerSession,
  getViewerSessionCount,
} from "@/server/preview/tunnel-registry";
import { encodeFrame, type FrameHeader } from "@/server/preview/frame";

describe("tunnel-registry", () => {
  /**
   * Mock WebSocket for testing. Provides a minimal test double that can be
   * safely cast to WebSocket.
   */
  class MockWebSocket {
    readyState: number = WebSocket.OPEN;
    binaryType = "nodebuffer";
    bufferedAmount = 0;
    private listeners = new Map<string, Set<(data?: Buffer | ArrayBuffer | Buffer[]) => void>>();

    on(event: string, handler: (data?: Buffer | ArrayBuffer | Buffer[]) => void): this {
      if (!this.listeners.has(event)) {
        this.listeners.set(event, new Set());
      }
      const handlers = this.listeners.get(event);
      if (handlers) {
        handlers.add(handler);
      }
      return this;
    }

    off(event: string, handler: (data?: Buffer | ArrayBuffer | Buffer[]) => void): this {
      const handlers = this.listeners.get(event);
      if (handlers) {
        handlers.delete(handler);
      }
      return this;
    }

    emit(event: string, data?: Buffer | ArrayBuffer | Buffer[]): boolean {
      const handlers = this.listeners.get(event);
      if (!handlers) return false;
      for (const handler of handlers) {
        handler(data);
      }
      return true;
    }

    send(_data: string | Buffer, callback?: (error?: Error) => void): void {
      if (callback) {
        callback();
      }
    }

    ping(): void {
      /* no-op in tests */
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

  describe("tunnel registry", () => {
    beforeEach(() => {
      resetTunnelRegistryForTests();
    });

    afterEach(() => {
      resetTunnelRegistryForTests();
    });

    describe("registerTunnel / getTunnelForAgent / getTunnelById", () => {
      it("registers a tunnel and retrieves by agent", () => {
        const ws = createMockWebSocket();
        registerTunnel("tunnel-1", "42", "dev-server", ws);

        const entry = getTunnelForAgent("42", "dev-server");
        expect(entry).toBeDefined();
        expect(entry?.tunnelId).toBe("tunnel-1");
        expect(entry?.agentId).toBe("42");
        expect(entry?.ws).toBe(ws);
      });

      it("retrieves tunnel by tunnel ID", () => {
        const ws = createMockWebSocket();
        registerTunnel("tunnel-abc", "100", "dev-server", ws);

        const entry = getTunnelById("tunnel-abc");
        expect(entry).toBeDefined();
        expect(entry?.agentId).toBe("100");
      });

      it("returns undefined for unknown agentId", () => {
        expect(getTunnelForAgent("nonexistent", "dev-server")).toBeUndefined();
      });

      it("returns undefined for unknown tunnelId", () => {
        expect(getTunnelById("nonexistent")).toBeUndefined();
      });

      it("allows registration of multiple tunnels for different agents", () => {
        const ws1 = createMockWebSocket();
        const ws2 = createMockWebSocket();
        registerTunnel("t1", "1", "dev-server", ws1);
        registerTunnel("t2", "2", "dev-server", ws2);

        expect(getTunnelForAgent("1", "dev-server")?.tunnelId).toBe("t1");
        expect(getTunnelForAgent("2", "dev-server")?.tunnelId).toBe("t2");
      });
    });

    describe("removeTunnel", () => {
      it("removes a tunnel by ID", () => {
        const ws = createMockWebSocket();
        registerTunnel("tunnel-1", "42", "dev-server", ws);

        expect(getTunnelForAgent("42", "dev-server")).toBeDefined();
        removeTunnel("tunnel-1");
        expect(getTunnelForAgent("42", "dev-server")).toBeUndefined();
        expect(getTunnelById("tunnel-1")).toBeUndefined();
      });

      it("is idempotent — removing nonexistent tunnel is no-op", () => {
        expect(() => {
          removeTunnel("nonexistent");
        }).not.toThrow();
      });

      it("terminates the underlying WebSocket", () => {
        const ws = createMockWebSocket();
        registerTunnel("t1", "1", "dev-server", ws);

        removeTunnel("t1");
        expect(ws.readyState).toBe(WebSocket.CLOSED);
      });

      it("notifies all stream handlers via onClose", () => {
        const ws = createMockWebSocket();
        registerTunnel("t1", "1", "dev-server", ws);
        const entry = getTunnelForAgent("1", "dev-server");
        assert(entry);

        const handler1 = { onFrame: vi.fn(), onClose: vi.fn() };
        const handler2 = { onFrame: vi.fn(), onClose: vi.fn() };
        entry.streams.set("s1", handler1);
        entry.streams.set("s2", handler2);

        removeTunnel("t1");
        expect(handler1.onClose).toHaveBeenCalledOnce();
        expect(handler2.onClose).toHaveBeenCalledOnce();
      });

      it("clears the streams map", () => {
        const ws = createMockWebSocket();
        registerTunnel("t1", "1", "dev-server", ws);
        const entry = getTunnelForAgent("1", "dev-server");
        assert(entry);
        entry.streams.set("s1", { onFrame: vi.fn(), onClose: vi.fn() });

        removeTunnel("t1");
        expect(entry.streams.size).toBe(0);
      });
    });

    describe("tunnel replacement", () => {
      it("closes previous tunnel when registering for same agent", () => {
        const ws1 = createMockWebSocket();
        const ws2 = createMockWebSocket();
        registerTunnel("t1", "42", "dev-server", ws1);

        registerTunnel("t2", "42", "dev-server", ws2);

        // Old tunnel should be removed
        expect(getTunnelById("t1")).toBeUndefined();
        // New tunnel should be live
        expect(getTunnelForAgent("42", "dev-server")?.tunnelId).toBe("t2");
      });

      it("does not replace if registering same tunnel ID again", () => {
        const ws = createMockWebSocket();
        registerTunnel("t1", "42", "dev-server", ws);

        registerTunnel("t1", "42", "dev-server", ws);

        expect(getTunnelForAgent("42", "dev-server")?.tunnelId).toBe("t1");
      });
    });

    describe("frame demultiplexing", () => {
      it("routes frames to matching stream by ID", () => {
        const ws = createMockWebSocket();
        registerTunnel("t1", "1", "dev-server", ws);
        const entry = getTunnelForAgent("1", "dev-server");
        assert(entry);

        const handler = { onFrame: vi.fn(), onClose: vi.fn() };
        entry.streams.set("stream-1", handler);

        const header: FrameHeader = {
          type: "httpResHead",
          id: "stream-1",
          status: 200,
          headers: { "content-type": "text/html" },
        };
        const encoded = encodeFrame(header);
        ws.emit("message", encoded);

        expect(handler.onFrame).toHaveBeenCalledWith(header, expect.any(Buffer));
      });

      it("ignores frames for unknown stream ID", () => {
        const ws = createMockWebSocket();
        registerTunnel("t1", "1", "dev-server", ws);
        const entry = getTunnelForAgent("1", "dev-server");
        assert(entry);

        const handler = { onFrame: vi.fn(), onClose: vi.fn() };
        entry.streams.set("stream-1", handler);

        const header: FrameHeader = {
          type: "httpResHead",
          id: "stream-2",
          status: 200,
          headers: {},
        };
        const encoded = encodeFrame(header);
        ws.emit("message", encoded);

        expect(handler.onFrame).not.toHaveBeenCalled();
      });

      it("handles binary payloads correctly", () => {
        const ws = createMockWebSocket();
        registerTunnel("t1", "1", "dev-server", ws);
        const entry = getTunnelForAgent("1", "dev-server");
        assert(entry);

        const handler = { onFrame: vi.fn(), onClose: vi.fn() };
        entry.streams.set("s1", handler);

        const header: FrameHeader = { type: "httpResBody", id: "s1" };
        const payload = Buffer.from([0x01, 0x02, 0x03]);
        const encoded = encodeFrame(header, payload);
        ws.emit("message", encoded);

        expect(handler.onFrame).toHaveBeenCalledWith(header, expect.objectContaining(payload));
      });

      it("handles ArrayBuffer input", () => {
        const ws = createMockWebSocket();
        registerTunnel("t1", "1", "dev-server", ws);
        const entry = getTunnelForAgent("1", "dev-server");
        assert(entry);

        const handler = { onFrame: vi.fn(), onClose: vi.fn() };
        entry.streams.set("s1", handler);

        const header: FrameHeader = { type: "httpResBody", id: "s1" };
        const payload = Buffer.from([1, 2, 3]);
        const encoded = encodeFrame(header, payload);
        const ab = encoded.buffer.slice(
          encoded.byteOffset,
          encoded.byteOffset + encoded.length,
        ) as ArrayBuffer;

        ws.emit("message", ab);

        expect(handler.onFrame).toHaveBeenCalled();
      });

      it("handles Buffer[] input", () => {
        const ws = createMockWebSocket();
        registerTunnel("t1", "1", "dev-server", ws);
        const entry = getTunnelForAgent("1", "dev-server");
        assert(entry);

        const handler = { onFrame: vi.fn(), onClose: vi.fn() };
        entry.streams.set("s1", handler);

        const header: FrameHeader = { type: "httpResBody", id: "s1" };
        const payload = Buffer.from([1, 2, 3]);
        const encoded = encodeFrame(header, payload);

        ws.emit("message", [encoded.subarray(0, 10), encoded.subarray(10)]);

        expect(handler.onFrame).toHaveBeenCalled();
      });

      it("ignores malformed frames silently", () => {
        const ws = createMockWebSocket();
        registerTunnel("t1", "1", "dev-server", ws);
        const entry = getTunnelForAgent("1", "dev-server");
        assert(entry);

        const handler = { onFrame: vi.fn(), onClose: vi.fn() };
        entry.streams.set("s1", handler);

        // Send a buffer that is too short
        ws.emit("message", Buffer.from([1, 2]));

        expect(handler.onFrame).not.toHaveBeenCalled();
      });

      it("ignores frames with missing stream ID gracefully", () => {
        const ws = createMockWebSocket();
        registerTunnel("t1", "1", "dev-server", ws);
        const entry = getTunnelForAgent("1", "dev-server");
        assert(entry);

        const handler = { onFrame: vi.fn(), onClose: vi.fn() };
        entry.streams.set("s1", handler);

        // Create a frame with null id (invalid JSON)
        const invalidJson = Buffer.from('{"type":"httpResBody"}');
        const lenBuf = Buffer.allocUnsafe(4);
        lenBuf.writeUInt32BE(invalidJson.length, 0);
        ws.emit("message", Buffer.concat([lenBuf, invalidJson]));

        // Should not crash
        expect(handler.onFrame).not.toHaveBeenCalled();
      });
    });

    describe("WS close handling", () => {
      it("notifies all streams when tunnel WS closes", () => {
        const ws = createMockWebSocket();
        registerTunnel("t1", "1", "dev-server", ws);
        const entry = getTunnelForAgent("1", "dev-server");
        assert(entry);

        const handler1 = { onFrame: vi.fn(), onClose: vi.fn() };
        const handler2 = { onFrame: vi.fn(), onClose: vi.fn() };
        entry.streams.set("s1", handler1);
        entry.streams.set("s2", handler2);

        ws.emit("close");

        expect(handler1.onClose).toHaveBeenCalledOnce();
        expect(handler2.onClose).toHaveBeenCalledOnce();
      });

      it("removes tunnel from registry when WS closes", () => {
        const ws = createMockWebSocket();
        registerTunnel("t1", "1", "dev-server", ws);

        ws.emit("close");

        expect(getTunnelForAgent("1", "dev-server")).toBeUndefined();
        expect(getTunnelById("t1")).toBeUndefined();
      });

      it("clears streams map when WS closes", () => {
        const ws = createMockWebSocket();
        registerTunnel("t1", "1", "dev-server", ws);
        const entry = getTunnelForAgent("1", "dev-server");
        assert(entry);
        entry.streams.set("s1", { onFrame: vi.fn(), onClose: vi.fn() });

        ws.emit("close");

        expect(entry.streams.size).toBe(0);
      });

      it("survives errors in stream onClose handlers", () => {
        const ws = createMockWebSocket();
        registerTunnel("t1", "1", "dev-server", ws);
        const entry = getTunnelForAgent("1", "dev-server");
        assert(entry);

        const badHandler = {
          onFrame: vi.fn(),
          onClose: () => {
            throw new Error("handler error");
          },
        };
        const goodHandler = { onFrame: vi.fn(), onClose: vi.fn() };
        entry.streams.set("s1", badHandler);
        entry.streams.set("s2", goodHandler);

        expect(() => ws.emit("close")).not.toThrow();
        expect(goodHandler.onClose).toHaveBeenCalled();
      });
    });

    describe("stream registration", () => {
      it("allows multiple streams per tunnel", () => {
        const ws = createMockWebSocket();
        registerTunnel("t1", "1", "dev-server", ws);
        const entry = getTunnelForAgent("1", "dev-server");
        assert(entry);

        const h1 = { onFrame: vi.fn(), onClose: vi.fn() };
        const h2 = { onFrame: vi.fn(), onClose: vi.fn() };
        entry.streams.set("s1", h1);
        entry.streams.set("s2", h2);

        expect(entry.streams.size).toBe(2);
      });

      it("allows removing a single stream", () => {
        const ws = createMockWebSocket();
        registerTunnel("t1", "1", "dev-server", ws);
        const entry = getTunnelForAgent("1", "dev-server");
        assert(entry);

        const handler = { onFrame: vi.fn(), onClose: vi.fn() };
        entry.streams.set("s1", handler);
        entry.streams.delete("s1");

        expect(entry.streams.size).toBe(0);
      });
    });

    describe("resetTunnelRegistryForTests", () => {
      it("clears all tunnels and agents", () => {
        const ws1 = createMockWebSocket();
        const ws2 = createMockWebSocket();
        registerTunnel("t1", "1", "dev-server", ws1);
        registerTunnel("t2", "2", "dev-server", ws2);

        resetTunnelRegistryForTests();

        expect(getTunnelForAgent("1", "dev-server")).toBeUndefined();
        expect(getTunnelForAgent("2", "dev-server")).toBeUndefined();
        expect(getTunnelById("t1")).toBeUndefined();
        expect(getTunnelById("t2")).toBeUndefined();
      });

      it("closes all WS connections", () => {
        const ws1 = createMockWebSocket();
        const ws2 = createMockWebSocket();
        registerTunnel("t1", "1", "dev-server", ws1);
        registerTunnel("t2", "2", "dev-server", ws2);

        resetTunnelRegistryForTests();

        expect(ws1.readyState).toBe(WebSocket.CLOSED);
        expect(ws2.readyState).toBe(WebSocket.CLOSED);
      });

      it("is idempotent", () => {
        resetTunnelRegistryForTests();
        expect(() => {
          resetTunnelRegistryForTests();
        }).not.toThrow();
      });
    });

    describe("keepalive ping/pong (with fake timers)", () => {
      beforeEach(() => {
        vi.useFakeTimers();
      });

      afterEach(() => {
        vi.restoreAllMocks();
        resetTunnelRegistryForTests();
      });

      it("terminates WS if no pong received within the interval", () => {
        const ws = createMockWebSocket();
        registerTunnel("t1", "1", "dev-server", ws);

        // WS should be OPEN initially
        expect(ws.readyState).toBe(WebSocket.OPEN);

        // Advance 30 seconds: first tick sends ping, expects pong
        vi.advanceTimersByTime(30_000);
        expect(ws.readyState).toBe(WebSocket.OPEN); // Still open after first ping

        // Advance another 30 seconds without receiving pong:
        // next tick sees pongSeen===false and terminates
        vi.advanceTimersByTime(30_000);
        expect(ws.readyState).toBe(WebSocket.CLOSED);
      });

      it("keeps WS alive when pong is received", () => {
        const ws = createMockWebSocket();
        registerTunnel("t2", "2", "dev-server", ws);

        expect(ws.readyState).toBe(WebSocket.OPEN);

        // Advance 30 seconds: first tick sends ping
        vi.advanceTimersByTime(30_000);

        // Simulate receiving pong from the remote (WS would emit "pong" event)
        ws.emit("pong");

        // Advance another 30 seconds:
        // next tick sees pongSeen===true (from the prior emit) and stays open
        vi.advanceTimersByTime(30_000);
        expect(ws.readyState).toBe(WebSocket.OPEN);
      });

      it("restarts the keepalive cycle after a successful pong", () => {
        const ws = createMockWebSocket();
        registerTunnel("t3", "3", "dev-server", ws);

        // Tick 1: ping sent (30s)
        vi.advanceTimersByTime(30_000);
        expect(ws.readyState).toBe(WebSocket.OPEN);

        // Simulate pong
        ws.emit("pong");

        // Tick 2: no termination because pongSeen was reset (30s more)
        vi.advanceTimersByTime(30_000);
        expect(ws.readyState).toBe(WebSocket.OPEN);

        // Tick 3: if pong was received, stays alive; if not, terminates
        // Simulate another pong to keep it alive
        ws.emit("pong");
        vi.advanceTimersByTime(30_000);
        expect(ws.readyState).toBe(WebSocket.OPEN);
      });

      it("clears the interval when the WS closes naturally", () => {
        const ws = createMockWebSocket();
        registerTunnel("t4", "4", "dev-server", ws);
        const entry = getTunnelForAgent("4", "dev-server");
        assert(entry);

        const initialHandle = entry.intervalHandle;
        const clearIntervalSpy = vi.spyOn(global, "clearInterval");

        // Simulate natural close
        ws.emit("close");

        expect(clearIntervalSpy).toHaveBeenCalledWith(initialHandle);
      });

      it("clears the interval when removeTunnel is called", () => {
        const ws = createMockWebSocket();
        registerTunnel("t5", "5", "dev-server", ws);
        const entry = getTunnelForAgent("5", "dev-server");
        assert(entry);

        const initialHandle = entry.intervalHandle;
        const clearIntervalSpy = vi.spyOn(global, "clearInterval");

        removeTunnel("t5");

        expect(clearIntervalSpy).toHaveBeenCalledWith(initialHandle);
      });
    });
  });
});

describe("tunnel-registry-refcount", () => {
  /**
   * Targeted unit tests for the viewer session tracking in tunnel-registry.ts.
   * Verifies that closeSession semantics (remove session → only remove tunnel at 0) work
   * independently of the WS/tRPC stack.
   *
   * NOTE: This file was updated to use the new per-session API
   * (addViewerSession / removeViewerSession / getViewerSessionCount)
   * replacing the old numeric refcount API.
   */

  /** Create a minimal fake WS that satisfies the ws.WebSocket interface enough for registry use. */
  function makeFakeWs(): WebSocket {
    const listeners: Record<string, (() => void)[]> = {};
    let state = WebSocket.OPEN as number;
    const ws = {
      get readyState() {
        return state;
      },
      on(event: string, fn: () => void) {
        (listeners[event] ??= []).push(fn);
        return ws;
      },
      terminate() {
        state = WebSocket.CLOSED;
        listeners.close?.forEach((fn) => {
          fn();
        });
      },
      send() {
        /* no-op */
      },
      ping() {
        /* no-op */
      },
    } as never as WebSocket;
    return ws;
  }

  beforeEach(() => {
    resetTunnelRegistryForTests();
  });

  describe("viewer session tracking basics", () => {
    it("starts at 0", () => {
      expect(getViewerSessionCount("agent-1", "dev-server")).toBe(0);
    });

    it("adds sessions", () => {
      addViewerSession("agent-1", "dev-server", "s1");
      expect(getViewerSessionCount("agent-1", "dev-server")).toBe(1);
      addViewerSession("agent-1", "dev-server", "s2");
      expect(getViewerSessionCount("agent-1", "dev-server")).toBe(2);
    });

    it("removes sessions", () => {
      addViewerSession("agent-1", "dev-server", "s1");
      addViewerSession("agent-1", "dev-server", "s2");
      expect(removeViewerSession("agent-1", "dev-server", "s1")).toBe(1);
      expect(removeViewerSession("agent-1", "dev-server", "s2")).toBe(0);
      expect(getViewerSessionCount("agent-1", "dev-server")).toBe(0);
    });

    it("double-close is a no-op (returns 0)", () => {
      expect(removeViewerSession("agent-1", "dev-server", "unknown-session")).toBe(0);
      addViewerSession("agent-1", "dev-server", "s1");
      removeViewerSession("agent-1", "dev-server", "s1");
      expect(removeViewerSession("agent-1", "dev-server", "s1")).toBe(0);
    });
  });

  describe("viewer sessions + tunnel teardown semantics", () => {
    it("closing with 2 viewers keeps the tunnel alive", () => {
      const ws = makeFakeWs();
      registerTunnel("tun-1", "agent-2", "dev-server", ws);

      addViewerSession("agent-2", "dev-server", "s1");
      addViewerSession("agent-2", "dev-server", "s2");
      expect(getViewerSessionCount("agent-2", "dev-server")).toBe(2);

      // First viewer closes — 1 session remains, tunnel must still be live
      const remaining = removeViewerSession("agent-2", "dev-server", "s1");
      expect(remaining).toBe(1);
      // Caller should NOT call removeTunnel when remaining > 0
      expect(getTunnelForAgent("agent-2", "dev-server")).toBeDefined();
    });

    it("closing the last viewer removes the tunnel", () => {
      const ws = makeFakeWs();
      registerTunnel("tun-2", "agent-3", "dev-server", ws);

      addViewerSession("agent-3", "dev-server", "s1");
      addViewerSession("agent-3", "dev-server", "s2");

      removeViewerSession("agent-3", "dev-server", "s1"); // 1 remaining
      const remaining = removeViewerSession("agent-3", "dev-server", "s2"); // 0 remaining
      expect(remaining).toBe(0);

      // Simulate what closeSession does at remaining === 0
      const tunnel = getTunnelForAgent("agent-3", "dev-server");
      expect(tunnel).toBeDefined();
      if (tunnel) removeTunnel(tunnel.tunnelId);

      expect(getTunnelForAgent("agent-3", "dev-server")).toBeUndefined();
      expect(getViewerSessionCount("agent-3", "dev-server")).toBe(0);
    });

    it("removeTunnel clears all viewer sessions", () => {
      const ws = makeFakeWs();
      registerTunnel("tun-3", "agent-4", "dev-server", ws);
      addViewerSession("agent-4", "dev-server", "s1");
      addViewerSession("agent-4", "dev-server", "s2");
      expect(getViewerSessionCount("agent-4", "dev-server")).toBe(2);

      removeTunnel("tun-3");
      expect(getViewerSessionCount("agent-4", "dev-server")).toBe(0);
      expect(getTunnelForAgent("agent-4", "dev-server")).toBeUndefined();
    });

    it("tunnel socket close clears all viewer sessions", () => {
      const ws = makeFakeWs();
      registerTunnel("tun-4", "agent-5", "dev-server", ws);
      addViewerSession("agent-5", "dev-server", "s1");
      addViewerSession("agent-5", "dev-server", "s2");
      expect(getViewerSessionCount("agent-5", "dev-server")).toBe(2);

      // Simulate socket close
      ws.terminate();

      expect(getViewerSessionCount("agent-5", "dev-server")).toBe(0);
      expect(getTunnelForAgent("agent-5", "dev-server")).toBeUndefined();
    });
  });
});
