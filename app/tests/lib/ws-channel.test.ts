import { onlineManager } from "@tanstack/react-query";
import { resetClientCacheGeneration } from "@/lib/client-cache/generation";
import {
  getServerSyncStatus,
  getSyncStatus,
  registerSyncSource,
  subscribeSyncStatus,
} from "@/lib/sync-status";
import { createPreviewSessionLifecycle, type PreviewSessionState } from "@/lib/preview-session";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWsChannel, WS_CONNECT_STALL_MS, type WsChannelSocket } from "@/lib/ws-channel";
import type { ServerReachabilityGate } from "@/lib/server-reachability";
import {
  shouldReconnectOnVisible,
  shouldReconnectOnOnline,
  KEEPALIVE_SILENCE_TOLERANCE_MS,
  type WsReadyState,
} from "@/lib/ws-visibility";

describe("ws-channel", () => {
  class FakeSocket implements WsChannelSocket {
    readyState = 0;
    onopen: ((ev: Event) => void) | null = null;
    onmessage: ((ev: MessageEvent) => void) | null = null;
    onclose: ((ev: CloseEvent) => void) | null = null;
    onerror: ((ev: Event) => void) | null = null;
    closeCalls = 0;

    constructor(readonly url: string) {}

    close(): void {
      this.closeCalls += 1;
      if (this.readyState < 2) this.readyState = 2;
    }

    // Server/browser side of the socket, driven by the test.
    serverOpen(): void {
      this.readyState = 1;
      this.onopen?.(new Event("open"));
    }
    serverMessage(data: string): void {
      this.onmessage?.({ data } as MessageEvent);
    }
    serverError(): void {
      this.onerror?.(new Event("error"));
    }
    serverClose(code = 1006): void {
      this.readyState = 3;
      this.onclose?.({ code } as CloseEvent);
    }
  }

  function defined<T>(value: T | null | undefined): T {
    if (value === null || value === undefined) throw new Error("expected a value");
    return value;
  }

  const WATCHDOG_MS = 45_000;
  const RETRY_MS = 2_000;

  function setup(
    onDisconnect: (code: number | null) => number | null = () => RETRY_MS,
    reachability?: ServerReachabilityGate,
  ) {
    const sockets: FakeSocket[] = [];
    const onOpen = vi.fn<(isInitial: boolean) => void>();
    const onMessage = vi.fn<(data: string) => void>();
    const onConnectStalled = vi.fn<() => void>();
    const disconnect = vi.fn(onDisconnect);
    let n = 0;
    const channel = createWsChannel({
      url: () => `ws://test/ws/user?n=${n++}`,
      createSocket: (url) => {
        const socket = new FakeSocket(url);
        sockets.push(socket);
        return socket;
      },
      watchdogMs: WATCHDOG_MS,
      onOpen,
      onConnectStalled,
      onMessage,
      onDisconnect: disconnect,
      reachability,
    });
    const live = () => sockets.filter((s) => s.readyState === 0 || s.readyState === 1);
    return { channel, sockets, live, onOpen, onConnectStalled, onMessage, disconnect };
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("preview dialog sessions", () => {
    it.each(["dev-server", "playwright"] as const)(
      "recovers expired %s registrations and keeps idle channels alive",
      async (service) => {
        const sockets: FakeSocket[] = [];
        const states: PreviewSessionState[] = [];
        const close = vi.fn();
        let created = 0;
        const lifecycle = createPreviewSessionLifecycle({
          agentId: 42,
          service,
          create: () =>
            Promise.resolve({
              sessionId: String(++created),
              url: "https://preview/" + String(created),
            }),
          close,
          changed: (state) => states.push(state),
          socketUrl: () => "ws://example/ws/preview-viewer",
          createSocket: (url) => {
            const socket = new FakeSocket(url);
            sockets.push(socket);
            return socket;
          },
        });
        lifecycle.start();
        await vi.advanceTimersByTimeAsync(0);
        const first = defined(sockets[0]);
        first.serverOpen();
        for (let n = 0; n < 5; n++) {
          await vi.advanceTimersByTimeAsync(30_000);
          first.serverMessage('{"type":"previewViewerRenewed"}');
        }
        expect(created).toBe(1);
        expect(sockets).toHaveLength(1);
        first.serverClose(1012);
        await vi.advanceTimersByTimeAsync(2000);
        const reconnect = defined(sockets[1]);
        reconnect.serverOpen();
        expect(new URL(reconnect.url).searchParams.get("sessionId")).toBe("1");
        reconnect.serverClose(4004);
        await vi.advanceTimersByTimeAsync(0);
        expect(created).toBe(2);
        expect(states.at(-1)?.iframeUrl).toBe("https://preview/2");
        expect(new URL(defined(sockets[2]).url).searchParams.get("sessionId")).toBe("2");
        expect(close).toHaveBeenCalledWith("1");
        lifecycle.dispose();
        expect(close).toHaveBeenCalledWith("2");
        await vi.advanceTimersByTimeAsync(180_000);
        expect(created).toBe(2);
      },
    );
    it.each(["dev-server", "playwright"] as const)(
      "releases a late %s create response after dialog close",
      async (service) => {
        const response = Promise.withResolvers<{ sessionId: string; url: string }>();
        const close = vi.fn(),
          socket = vi.fn((url: string) => new FakeSocket(url));
        const lifecycle = createPreviewSessionLifecycle({
          agentId: 42,
          service,
          create: () => response.promise,
          close,
          socketUrl: () => "ws://example/ws/preview-viewer",
          createSocket: socket,
          changed: vi.fn(),
        });
        lifecycle.start();
        lifecycle.dispose();
        response.resolve({ sessionId: "late", url: "https://preview/" });
        await vi.advanceTimersByTimeAsync(0);
        expect(close).toHaveBeenCalledExactlyOnceWith("late");
        expect(socket).not.toHaveBeenCalled();
      },
    );
  });

  describe("createWsChannel", () => {
    it("builds no second socket while the first is connecting", () => {
      const { channel, sockets } = setup();
      channel.start();
      channel.start();
      channel.forceReconnect();
      vi.advanceTimersByTime(WS_CONNECT_STALL_MS - 1);
      expect(sockets).toHaveLength(1);
      expect(defined(sockets[0]).closeCalls).toBe(0);
    });

    it("reads the url at every connect", () => {
      const { channel, sockets } = setup();
      channel.start();
      defined(sockets[0]).serverClose();
      vi.advanceTimersByTime(RETRY_MS);
      expect(sockets.map((s) => s.url)).toEqual(["ws://test/ws/user?n=0", "ws://test/ws/user?n=1"]);
    });

    it("keeps a hung handshake and reports the stall instead of overlapping it", () => {
      const { channel, sockets, live, disconnect, onConnectStalled } = setup();
      channel.start();
      vi.advanceTimersByTime(WS_CONNECT_STALL_MS - 1);
      expect(onConnectStalled).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(onConnectStalled).toHaveBeenCalledTimes(1);
      expect(defined(sockets[0]).closeCalls).toBe(0);
      expect(disconnect).not.toHaveBeenCalled();

      channel.forceReconnect();
      vi.advanceTimersByTime(WS_CONNECT_STALL_MS * 6);
      expect(sockets).toHaveLength(1);
      expect(live()).toHaveLength(1);
      expect(onConnectStalled).toHaveBeenCalledTimes(1);
    });

    it("builds one replacement only after the browser fails the hung handshake", () => {
      const { channel, sockets, live, disconnect } = setup();
      channel.start();
      vi.advanceTimersByTime(WS_CONNECT_STALL_MS * 4);
      defined(sockets[0]).serverError();
      defined(sockets[0]).serverClose(1006);
      expect(disconnect).toHaveBeenCalledExactlyOnceWith(1006);

      vi.advanceTimersByTime(RETRY_MS - 1);
      expect(sockets).toHaveLength(1);
      vi.advanceTimersByTime(1);
      expect(sockets).toHaveLength(2);
      expect(live()).toHaveLength(1);
    });

    it("opens a stalled first socket as a reconnect, so callers reconcile", () => {
      const { channel, sockets, onOpen } = setup();
      channel.start();
      vi.advanceTimersByTime(WS_CONNECT_STALL_MS);
      defined(sockets[0]).serverOpen();
      expect(onOpen).toHaveBeenCalledExactlyOnceWith(false);
    });

    it("opens a prompt first socket as initial", () => {
      const { channel, sockets, onOpen, onConnectStalled } = setup();
      channel.start();
      vi.advanceTimersByTime(WS_CONNECT_STALL_MS - 1);
      defined(sockets[0]).serverOpen();
      vi.advanceTimersByTime(WS_CONNECT_STALL_MS);
      expect(onOpen).toHaveBeenCalledExactlyOnceWith(true);
      expect(onConnectStalled).not.toHaveBeenCalled();
    });

    it("keeps an opened socket past the connect stall", () => {
      const { channel, sockets, onOpen } = setup();
      channel.start();
      defined(sockets[0]).serverOpen();
      expect(onOpen).toHaveBeenCalledWith(true);
      vi.advanceTimersByTime(WS_CONNECT_STALL_MS * 2);
      expect(sockets).toHaveLength(1);
      expect(defined(sockets[0]).closeCalls).toBe(0);
    });

    it("ignores late events from a replaced socket", () => {
      const { channel, sockets, live, disconnect, onMessage } = setup();
      channel.start();
      const first = defined(sockets[0]);
      // Keep references to the first socket's handlers, as a browser event
      // already queued before the channel detached them would.
      const lateError = defined(first.onerror);
      const lateClose = defined(first.onclose);
      const lateMessage = defined(first.onmessage);
      first.serverOpen();
      vi.advanceTimersByTime(WATCHDOG_MS);
      vi.advanceTimersByTime(RETRY_MS);
      const second = defined(sockets[1]);
      second.serverOpen();
      disconnect.mockClear();

      lateError(new Event("error"));
      lateClose({ code: 1006 } as CloseEvent);
      lateMessage({ data: "stale" } as MessageEvent);

      expect(second.closeCalls).toBe(0);
      expect(disconnect).not.toHaveBeenCalled();
      expect(onMessage).not.toHaveBeenCalled();
      vi.advanceTimersByTime(RETRY_MS * 5);
      expect(sockets).toHaveLength(2);
      expect(live()).toEqual([second]);
    });

    it("closes the socket an error fired on", () => {
      const { channel, sockets } = setup();
      channel.start();
      defined(sockets[0]).serverError();
      expect(defined(sockets[0]).closeCalls).toBe(1);
    });

    it("reconnects once when an open socket goes silent", () => {
      const { channel, sockets, live, onMessage, onOpen } = setup();
      channel.start();
      defined(sockets[0]).serverOpen();
      vi.advanceTimersByTime(WATCHDOG_MS - 1);
      defined(sockets[0]).serverMessage("keepalive");
      expect(onMessage).toHaveBeenCalledWith("keepalive");
      vi.advanceTimersByTime(WATCHDOG_MS - 1);
      expect(sockets).toHaveLength(1);
      vi.advanceTimersByTime(1);
      expect(defined(sockets[0]).closeCalls).toBe(1);
      vi.advanceTimersByTime(RETRY_MS);
      expect(sockets).toHaveLength(2);
      defined(sockets[1]).serverOpen();
      expect(onOpen).toHaveBeenLastCalledWith(false);
      expect(live()).toEqual([sockets[1]]);
    });

    it("keeps a single retry timer across repeated drops", () => {
      const { channel, sockets, live } = setup();
      channel.start();
      for (let i = 0; i < 20; i++) {
        const socket = defined(sockets[sockets.length - 1]);
        socket.serverError();
        socket.serverClose();
        // A visibility/online nudge during the backoff must not jump it.
        channel.forceReconnect();
        vi.advanceTimersByTime(RETRY_MS);
        expect(live()).toHaveLength(1);
      }
      expect(sockets).toHaveLength(21);
    });

    it("forceReconnect replaces an open socket at once", () => {
      const { channel, sockets, live } = setup();
      channel.start();
      defined(sockets[0]).serverOpen();
      channel.forceReconnect();
      expect(sockets).toHaveLength(2);
      expect(defined(sockets[0]).closeCalls).toBe(1);
      expect(live()).toEqual([sockets[1]]);
    });

    it("honors the delay onDisconnect returns", () => {
      const { channel, sockets } = setup((code) => (code === 1008 ? 30_000 : RETRY_MS));
      channel.start();
      defined(sockets[0]).serverClose(1008);
      vi.advanceTimersByTime(29_999);
      expect(sockets).toHaveLength(1);
      vi.advanceTimersByTime(1);
      expect(sockets).toHaveLength(2);
    });

    it("stops reconnecting when onDisconnect returns null", () => {
      const { channel, sockets } = setup(() => null);
      channel.start();
      defined(sockets[0]).serverClose(1008);
      vi.advanceTimersByTime(60_000);
      expect(sockets).toHaveLength(1);
      expect(channel.socket()).toBeNull();
    });

    it("dispose closes the socket and silences every timer and handler", () => {
      const { channel, sockets, disconnect, onOpen } = setup();
      channel.start();
      const first = defined(sockets[0]);
      const lateOpen = defined(first.onopen);
      const lateClose = defined(first.onclose);
      channel.dispose();
      expect(first.closeCalls).toBe(1);
      lateOpen(new Event("open"));
      lateClose({ code: 1006 } as CloseEvent);
      channel.forceReconnect();
      channel.start();
      vi.advanceTimersByTime(120_000);
      expect(sockets).toHaveLength(1);
      expect(disconnect).not.toHaveBeenCalled();
      expect(onOpen).not.toHaveBeenCalled();
      expect(channel.socket()).toBeNull();
    });

    it("dispose cancels a pending retry", () => {
      const { channel, sockets } = setup();
      channel.start();
      defined(sockets[0]).serverClose();
      channel.dispose();
      vi.advanceTimersByTime(RETRY_MS * 10);
      expect(sockets).toHaveLength(1);
    });
  });

  describe("server reachability gate", () => {
    function fakeReachability(initial = true) {
      let reachable = initial;
      const listeners = new Set<(reachable: boolean) => void>();
      const reportConnectFailure = vi.fn(() => {
        reachable = false;
      });
      const gate: ServerReachabilityGate = {
        isReachable: () => reachable,
        subscribe: (listener) => {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
        reportConnectFailure,
      };
      const set = (next: boolean) => {
        reachable = next;
        for (const listener of [...listeners]) listener(next);
      };
      return { gate, set, reportConnectFailure, listenerCount: () => listeners.size };
    }

    it("parks a due retry while unreachable and connects once when reachability returns", () => {
      const reach = fakeReachability();
      const { channel, sockets } = setup(undefined, reach.gate);
      channel.start();
      defined(sockets[0]).serverOpen();
      reach.set(false);
      defined(sockets[0]).serverClose(1006);
      vi.advanceTimersByTime(RETRY_MS * 10);
      expect(sockets).toHaveLength(1);
      channel.forceReconnect();
      expect(sockets).toHaveLength(1);
      reach.set(true);
      expect(sockets).toHaveLength(2);
      reach.set(false);
      reach.set(true);
      expect(sockets).toHaveLength(2);
      expect(reach.listenerCount()).toBe(0);
    });

    it("reports a socket that closed before opening, but not a policy close or a close after open", () => {
      const reach = fakeReachability();
      const { channel, sockets } = setup(() => RETRY_MS, reach.gate);
      channel.start();
      defined(sockets[0]).serverOpen();
      reach.set(true);
      defined(sockets[0]).serverClose(1006);
      expect(reach.reportConnectFailure).not.toHaveBeenCalled();
      vi.advanceTimersByTime(RETRY_MS);
      defined(sockets[1]).serverClose(1008);
      expect(reach.reportConnectFailure).not.toHaveBeenCalled();
      vi.advanceTimersByTime(RETRY_MS);
      defined(sockets[2]).serverClose(1006);
      expect(reach.reportConnectFailure).toHaveBeenCalledOnce();
      vi.advanceTimersByTime(RETRY_MS);
      expect(sockets).toHaveLength(3);
    });

    it("drops a parked retry's subscription on dispose", () => {
      const reach = fakeReachability(false);
      const { channel, sockets } = setup(undefined, reach.gate);
      channel.start();
      defined(sockets[0]).serverClose(1006);
      vi.advanceTimersByTime(RETRY_MS);
      expect(reach.listenerCount()).toBe(1);
      channel.dispose();
      expect(reach.listenerCount()).toBe(0);
      reach.set(true);
      expect(sockets).toHaveLength(1);
    });
  });
});

describe("ws-visibility", () => {
  describe("shouldReconnectOnVisible", () => {
    it("does not reconnect while a connect is already in flight", () => {
      expect(
        shouldReconnectOnVisible({ msSinceLastFrame: 60_000, socketState: "connecting" }),
      ).toBe(false);
    });

    it("reconnects when the socket is unusable, however recent the last frame", () => {
      for (const socketState of ["closing", "closed", "none"] as const) {
        expect(shouldReconnectOnVisible({ msSinceLastFrame: 0, socketState })).toBe(true);
        expect(shouldReconnectOnVisible({ msSinceLastFrame: 500, socketState })).toBe(true);
      }
    });

    // The reported case: a tab switch of any length over a connection that kept
    // receiving keepalives. Nothing was missed, so nothing needs catching up.
    it("leaves an open socket alone while keepalives are still arriving", () => {
      for (const msSinceLastFrame of [0, 3_000, 30_000, KEEPALIVE_SILENCE_TOLERANCE_MS - 1]) {
        expect(shouldReconnectOnVisible({ msSinceLastFrame, socketState: "open" })).toBe(false);
      }
    });

    it("reconnects an open socket that has gone quiet past the tolerance", () => {
      expect(
        shouldReconnectOnVisible({
          msSinceLastFrame: KEEPALIVE_SILENCE_TOLERANCE_MS,
          socketState: "open",
        }),
      ).toBe(true);
      expect(
        shouldReconnectOnVisible({
          msSinceLastFrame: KEEPALIVE_SILENCE_TOLERANCE_MS + 10_000,
          socketState: "open",
        }),
      ).toBe(true);
    });

    it("tolerates one missed 30s keepalive", () => {
      expect(KEEPALIVE_SILENCE_TOLERANCE_MS).toBeGreaterThan(30_000);
      expect(KEEPALIVE_SILENCE_TOLERANCE_MS).toBeLessThan(60_000);
    });
  });

  describe("shouldReconnectOnOnline", () => {
    it("reconnects only when the socket is not open or connecting", () => {
      const expectations: Record<WsReadyState, boolean> = {
        connecting: false,
        open: false,
        closing: true,
        closed: true,
        none: true,
      };
      for (const [state, expected] of Object.entries(expectations)) {
        expect(shouldReconnectOnOnline(state as WsReadyState)).toBe(expected);
      }
    });
  });
});

describe("sync status", () => {
  afterEach(() => {
    resetClientCacheGeneration();
    onlineManager.setOnline(true);
  });

  it("prioritizes offline, reconnecting, recovering, and then tracked work", async () => {
    const user = registerSyncSource("user");
    const task = registerSyncSource("task");
    const work = Promise.withResolvers<string>();
    const notify = vi.fn();
    const unsubscribe = subscribeSyncStatus(notify);
    try {
      user.report("open");
      task.report("open");
      expect(getSyncStatus()).toEqual({ status: "live", reason: null });
      expect(user.track(work.promise)).toBe(work.promise);
      expect(getSyncStatus()).toEqual({ status: "updating", reason: "syncing" });
      user.report("recovering");
      expect(getSyncStatus()).toEqual({ status: "updating", reason: "recovering" });
      task.report("reconnecting");
      expect(getSyncStatus()).toEqual({ status: "disconnected", reason: "reconnecting" });
      notify.mockClear();
      onlineManager.setOnline(false);
      expect(notify).toHaveBeenCalledOnce();
      expect(getSyncStatus()).toEqual({ status: "disconnected", reason: "offline" });
      expect(getServerSyncStatus()).toEqual({ status: "live", reason: null });
      onlineManager.setOnline(true);
      task.report("open");
      user.report("open");
      expect(getSyncStatus()).toEqual({ status: "updating", reason: "syncing" });
      work.resolve("delivered");
      await expect(work.promise).resolves.toBe("delivered");
      expect(getSyncStatus()).toEqual({ status: "live", reason: null });
    } finally {
      unsubscribe();
      user.dispose();
      task.dispose();
    }
  });

  it.each(["dispose", "auth reset"])("drops old source state and work on %s", async (reset) => {
    const outgoing = registerSyncSource("task");
    const obsolete = Promise.withResolvers<string>();
    outgoing.report("reconnecting");
    void outgoing.track(obsolete.promise);
    if (reset === "dispose") outgoing.dispose();
    else resetClientCacheGeneration();
    expect(getSyncStatus()).toEqual({ status: "live", reason: null });

    const incoming = registerSyncSource("task");
    const current = Promise.withResolvers<string>();
    void incoming.track(current.promise);
    outgoing.report("reconnecting");
    obsolete.resolve("stale");
    await obsolete.promise;
    expect(getSyncStatus()).toEqual({ status: "updating", reason: "syncing" });
    const failure = new Error("read failed");
    current.reject(failure);
    await expect(current.promise).rejects.toBe(failure);
    expect(getSyncStatus()).toEqual({ status: "live", reason: null });
  });
});
