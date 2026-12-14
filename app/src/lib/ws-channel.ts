// One browser WebSocket channel (`/ws/user`, `/ws/ui?taskId=…`) with reconnect.
//
// The invariant: a channel owns at most one socket that is CONNECTING or OPEN,
// and only that socket's events can change state or schedule a reconnect.
// Browsers let one WebSocket per host sit in CONNECTING; every other handshake
// to that host queues behind it. So a second socket built while the first is
// still handshaking shows up as a pending row and delays every other channel.
//
// - `open` refuses to build a socket while the current one is CONNECTING/OPEN.
// - Handlers are bound to their own socket and return early once it is replaced.
// - A CONNECTING socket is never closed by the channel. `close()` from JS does
//   not cancel the browser's handshake request, which keeps running until the
//   browser's own open timeout; a replacement built then would overlap it on
//   the wire. Past `connectStallMs` the channel only reports the stall; the
//   next socket is built after the browser fails this one (`close`).
// - There is one retry timer slot; scheduling clears the previous timer.
// - With `reachability`, a retry that comes due while the server is unreachable
//   builds no socket: the channel parks until reachability returns, then
//   connects at once. A socket that closes before it ever opened reports a
//   connect failure, which starts health probing on a page sending no HTTP.

import type { ServerReachabilityGate } from "@/lib/server-reachability";

/** `WebSocket.readyState` values, inlined so tests can run without a DOM. */
const CONNECTING = 0;
const OPEN = 1;

/** The part of `WebSocket` the channel uses. */
export interface WsChannelSocket {
  readonly readyState: number;
  onopen: ((ev: Event) => void) | null;
  onmessage: ((ev: MessageEvent) => void) | null;
  onclose: ((ev: CloseEvent) => void) | null;
  onerror: ((ev: Event) => void) | null;
  close(code?: number, reason?: string): void;
}

export interface WsChannelOptions<S extends WsChannelSocket> {
  /** Read at every connect, so query params like `?after=` stay current. */
  url: () => string;
  createSocket: (url: string) => S;
  /** No inbound frame for this long on an OPEN socket means it is dead. */
  watchdogMs: number;
  /** A socket still CONNECTING after this long is reported as stalled. */
  connectStallMs?: number;
  /** A socket was just built. `isInitial` is true only for the first one. */
  onConnecting?: (isInitial: boolean) => void;
  /** The current socket has been CONNECTING for `connectStallMs`. It stays. */
  onConnectStalled?: () => void;
  /**
   * The current socket opened. `isInitial` is true only for the first socket,
   * and only when it opened within `connectStallMs`: a stalled first socket
   * opens as a reconnect, since frames sent while it handshook were missed.
   */
  onOpen?: (isInitial: boolean) => void;
  onMessage: (data: string) => void;
  /**
   * The current socket is gone. `code` is the close code, or `null` when the
   * channel abandoned an OPEN socket itself (watchdog). Return
   * the delay before the next connect, or `null` to stop reconnecting.
   */
  onDisconnect: (code: number | null) => number | null;
  /** Gates reconnects on server reachability; see the header. */
  reachability?: ServerReachabilityGate | null;
}

/** Policy close: the server answered and refused, which says nothing about reachability. */
const POLICY_CLOSE = 1008;

export interface WsChannel<S extends WsChannelSocket> {
  start(): void;
  /** Replace the socket now, unless a retry is scheduled or parked, or one is connecting. */
  forceReconnect(): void;
  dispose(): void;
  socket(): S | null;
  /** When the current connection last opened or received a frame (ms epoch). */
  lastFrameAt(): number;
}

export const WS_CONNECT_STALL_MS = 10_000;

export function createWsChannel<S extends WsChannelSocket>(
  options: WsChannelOptions<S>,
): WsChannel<S> {
  const connectStallMs = options.connectStallMs ?? WS_CONNECT_STALL_MS;
  let current: S | null = null;
  let disposed = false;
  let started = false;
  let lastFrameAt = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let watchdogTimer: ReturnType<typeof setTimeout> | null = null;
  let connectTimer: ReturnType<typeof setTimeout> | null = null;
  /** Unsubscribe of a retry parked until the server is reachable again. */
  let parked: (() => void) | null = null;
  const reachability = options.reachability ?? null;

  const clearRetry = () => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (parked !== null) {
      parked();
      parked = null;
    }
  };

  /** Connect now, or park until reachability returns when the server is down. */
  const reconnect = () => {
    if (disposed) return;
    if (reachability && !reachability.isReachable()) {
      const unsubscribe = reachability.subscribe((reachable) => {
        if (!reachable || parked !== unsubscribe) return;
        parked = null;
        unsubscribe();
        open(false);
      });
      parked = unsubscribe;
      return;
    }
    open(false);
  };
  const clearWatchdog = () => {
    if (watchdogTimer !== null) {
      clearTimeout(watchdogTimer);
      watchdogTimer = null;
    }
  };
  const clearConnect = () => {
    if (connectTimer !== null) {
      clearTimeout(connectTimer);
      connectTimer = null;
    }
  };

  const scheduleRetry = (delay: number | null) => {
    clearRetry();
    if (delay === null || disposed) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      reconnect();
    }, delay);
  };

  /** Detach and close `socket`. Its events can no longer reach the channel. */
  const discard = (socket: S) => {
    socket.onopen = null;
    socket.onmessage = null;
    socket.onclose = null;
    socket.onerror = null;
    try {
      socket.close();
    } catch {
      /* already gone */
    }
  };

  /** Drop the current OPEN socket from the client side and reconnect per policy. */
  const abandon = (socket: S) => {
    if (disposed || socket !== current) return;
    clearWatchdog();
    clearConnect();
    current = null;
    discard(socket);
    scheduleRetry(options.onDisconnect(null));
  };

  const armWatchdog = (socket: S) => {
    clearWatchdog();
    watchdogTimer = setTimeout(() => {
      watchdogTimer = null;
      abandon(socket);
    }, options.watchdogMs);
  };

  const open = (isInitial: boolean) => {
    if (disposed) return;
    clearRetry();
    if (current !== null) {
      if (current.readyState === CONNECTING || current.readyState === OPEN) return;
      discard(current);
      current = null;
    }
    clearWatchdog();
    clearConnect();

    const socket = options.createSocket(options.url());
    current = socket;
    const isCurrent = () => !disposed && socket === current;
    let stalled = false;
    let opened = false;

    connectTimer = setTimeout(() => {
      connectTimer = null;
      if (!isCurrent() || socket.readyState !== CONNECTING) return;
      stalled = true;
      options.onConnectStalled?.();
    }, connectStallMs);

    socket.onopen = () => {
      if (!isCurrent()) return;
      opened = true;
      clearConnect();
      lastFrameAt = Date.now();
      armWatchdog(socket);
      options.onOpen?.(isInitial && !stalled);
    };
    socket.onmessage = (ev) => {
      if (!isCurrent()) return;
      lastFrameAt = Date.now();
      armWatchdog(socket);
      options.onMessage(ev.data as string);
    };
    socket.onerror = () => {
      if (!isCurrent()) return;
      // The browser follows with `close`; closing here covers engines that don't.
      socket.close();
    };
    socket.onclose = (ev) => {
      if (!isCurrent()) return;
      clearWatchdog();
      clearConnect();
      current = null;
      if (!opened && ev.code !== POLICY_CLOSE) reachability?.reportConnectFailure();
      scheduleRetry(options.onDisconnect(ev.code));
    };

    options.onConnecting?.(isInitial);
  };

  return {
    start() {
      if (started) return;
      started = true;
      open(true);
    },
    forceReconnect() {
      if (disposed || retryTimer !== null || parked !== null) return;
      if (current !== null) {
        if (current.readyState === CONNECTING) return;
        clearWatchdog();
        clearConnect();
        discard(current);
        current = null;
      }
      open(false);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearRetry();
      clearWatchdog();
      clearConnect();
      if (current !== null) {
        discard(current);
        current = null;
      }
    },
    socket: () => current,
    lastFrameAt: () => lastFrameAt,
  };
}
