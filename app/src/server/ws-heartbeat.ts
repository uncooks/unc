import { WebSocket, type WebSocketServer } from "ws";

const DEFAULT_HEARTBEAT_MS = 30_000;

/**
 * App-level keepalive frame, sent on every heartbeat tick alongside the
 * WS-protocol ping below. Browsers do NOT surface WS-protocol ping/pong frames
 * to JS, so a client cannot use that protocol ping for liveness detection — a
 * silently-severed connection (NAT/proxy/QUIC flap) never fires `close` and the
 * socket lingers OPEN forever, stranding it against the per-host connection cap
 * (NS_ERROR_NET_TIMEOUT). This text frame gives the client something observable
 * every tick so it can arm a watchdog and reconnect. Both UI WS parsers ignore
 * unknown message `type`s, so it is inert to normal message handling.
 */
export const WS_KEEPALIVE_FRAME = JSON.stringify({ type: "ping" });

export interface WsHeartbeatOptions {
  /**
   * App-level frame sent with each protocol ping, for peers that cannot observe
   * protocol pings. `null` sends only the protocol ping.
   */
  keepaliveFrame?: string | null;
  /** Sockets failing this are neither probed nor reaped. Defaults to every client. */
  eligible?: (ws: WebSocket) => boolean;
  /**
   * Keep the reaper unarmed for one more tick after a lazily tracked socket's
   * first probe. Default true (browser sockets); false reaps a socket that does
   * not answer its very first probe by the next tick.
   */
  firstProbeGrace?: boolean;
  /**
   * Count any inbound frame (message, ping) as liveness, besides a pong. For
   * peers that may write for longer than a tick before reading the probe.
   */
  anyFrameIsLive?: boolean;
  /** Runs just before a socket that missed its probe is terminated. */
  onReap?: (ws: WebSocket) => void;
}

/**
 * One heartbeat pass over `wss.clients`: ping every eligible client and
 * terminate any that did not pong since the previous pass. A socket with paused
 * reads is skipped, since its pong cannot be observed. The returned function
 * owns the per-socket liveness state, so call the same instance on every tick.
 */
export function createWsHeartbeatSweep(
  wss: WebSocketServer,
  {
    keepaliveFrame = WS_KEEPALIVE_FRAME,
    eligible = () => true,
    firstProbeGrace = true,
    anyFrameIsLive = false,
    onReap,
  }: WsHeartbeatOptions = {},
): () => void {
  const alive = new WeakMap<WebSocket, boolean>();

  // Attach the pong listener and seed liveness for a socket. Idempotent.
  //
  // We must NOT rely solely on the `connection` event: the production upgrade
  // handlers (`tryHandleUiUpgrade`, `tryHandleUserUpgrade`, the runtime
  // endpoint) call `wss.handleUpgrade(...)` with `noServer: true` and never
  // re-emit `'connection'`, so ws@8 does not fire it. Tracking lazily from the
  // sweep (below) covers those sockets; the `connection` listener still tracks
  // immediately for callers that do emit it (e.g. the test harness).
  const track = (ws: WebSocket): void => {
    if (alive.has(ws)) return;
    alive.set(ws, true);
    const live = () => alive.set(ws, true);
    ws.on("pong", live);
    if (anyFrameIsLive) {
      ws.on("message", live);
      ws.on("ping", live);
    }
  };

  wss.on("connection", track);

  // Protocol ping for the server-side reaper, plus the optional app-level frame
  // a browser can actually see (protocol pings are invisible to JS) — that
  // frame is what drives the client-side liveness watchdog.
  const probe = (ws: WebSocket): void => {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.ping();
      if (keepaliveFrame !== null) ws.send(keepaliveFrame);
    } catch {
      ws.terminate();
    }
  };

  return () => {
    for (const ws of wss.clients) {
      if (ws.readyState !== WebSocket.OPEN || !eligible(ws)) continue;
      if (ws.isPaused) {
        track(ws);
        alive.set(ws, true);
        continue;
      }
      // First time we see this socket (added via handleUpgrade without a
      // `connection` emit, or just turned eligible). Probe it on this tick: the
      // browser client arms its watchdog off the last inbound frame, so a
      // socket's first observable frame has to land within one tick of
      // connecting or the client reconnects a healthy connection. With
      // `firstProbeGrace`, `alive` stays true here, which is the one-tick grace
      // before a missing pong reaps it.
      if (!alive.has(ws)) {
        track(ws);
        if (!firstProbeGrace) alive.set(ws, false);
        probe(ws);
        continue;
      }
      if (alive.get(ws) === false) {
        onReap?.(ws);
        ws.terminate();
        continue;
      }
      alive.set(ws, false);
      probe(ws);
    }
  };
}

/**
 * Run a heartbeat sweep (by default {@link createWsHeartbeatSweep} over every
 * client of `wss`) each `intervalMs`. Keeps connections warm (so NAT/proxies
 * don't silently evict idle sockets, stranding them OPEN in the browser) and
 * reaps dead sockets server-side. Returns a stop() that clears the interval.
 *
 * `ws@8` does not initiate pings on its own — `WebSocketServer` only
 * auto-responds to incoming pings — so without this an idle browser socket
 * gets silently evicted by NAT/conntrack, lingers OPEN in the browser, and
 * eventually saturates the per-host connection cap (NS_ERROR_NET_TIMEOUT).
 */
export function startWsHeartbeat(
  wss: WebSocketServer,
  intervalMs: number = DEFAULT_HEARTBEAT_MS,
  sweep: () => void = createWsHeartbeatSweep(wss),
): () => void {
  const timer = setInterval(sweep, intervalMs);
  timer.unref();
  return () => {
    clearInterval(timer);
  };
}
