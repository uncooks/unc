// Proactive `/ws/user` reconcile on tab visibility / network regain.
//
// The account-scoped `/ws/user` socket carries non-replayable signals (no
// `?after=` catch-up, unlike `/ws/ui`), so a reconnect has to pay for a full
// catch-up: `onResync` reconciles the task lists and invalidates the rest of
// the cache. That makes "should we reconnect?" a question worth answering
// precisely rather than defensively.
//
// Hiding a tab does not lose frames. The browser buffers what arrives on a
// backgrounded socket and delivers it on return; a signal is only lost when the
// socket is dead, and the common death is a NAT/proxy eviction that leaves
// `readyState` reading `OPEN` forever. What separates the two is silence: the
// server sends its `WS_KEEPALIVE_FRAME` every 30s, so a socket that produced
// a frame recently is demonstrably alive and has missed nothing, whatever the
// tab was doing. Time since the last inbound frame is therefore the signal
// these decisions read.
//
// Kept side-effect-free for unit testing; the hook maps the live `WebSocket`,
// tracks the last frame, and wires the DOM listeners.

export type WsReadyState = "connecting" | "open" | "closing" | "closed" | "none";

/** Map a live socket (or `null`) to a coarse readyState label. */
export function readyStateOf(ws: { readonly readyState: number } | null): WsReadyState {
  if (ws === null) return "none";
  switch (ws.readyState) {
    case WebSocket.CONNECTING:
      return "connecting";
    case WebSocket.OPEN:
      return "open";
    case WebSocket.CLOSING:
      return "closing";
    default:
      return "closed";
  }
}

/**
 * Silence that means a socket is dead rather than idle. The server sends an
 * app-level keepalive every 30s, so this tolerates one missed tick plus slack.
 * The `/ws/user` hook arms its liveness watchdog on the same number — one
 * definition of "too quiet", used both to detect a half-open socket and to
 * decide whether a returning tab has anything to catch up on.
 */
export const KEEPALIVE_SILENCE_TOLERANCE_MS = 45_000;

export interface VisibilityReconcileInput {
  /** Time since the last frame arrived on the socket, in ms. Any frame counts:
   *  the server's keepalive is there precisely so an idle connection still
   *  proves itself. */
  msSinceLastFrame: number;
  /** Current `/ws/user` socket readyState. */
  socketState: WsReadyState;
}

/**
 * Should the tab-visible transition force a `/ws/user` reconnect?
 *  - `connecting` — a reconnect is already in flight; let it settle.
 *  - `open` — reconnect only when the socket has gone quiet past the keepalive
 *    tolerance, which means it is half-open rather than idle. A socket still
 *    receiving keepalives has missed nothing, so tearing it down would buy a
 *    whole-cache catch-up for a gap that never happened.
 *  - `closing | closed | none` — always reconnect; the socket is unusable.
 *
 * How long the tab was hidden does not appear here, deliberately. It says
 * nothing about whether frames were lost.
 */
export function shouldReconnectOnVisible({
  msSinceLastFrame,
  socketState,
}: VisibilityReconcileInput): boolean {
  switch (socketState) {
    case "connecting":
      return false;
    case "open":
      return msSinceLastFrame >= KEEPALIVE_SILENCE_TOLERANCE_MS;
    default:
      return true;
  }
}

/**
 * Should a network `online` event force a `/ws/user` reconnect? Reconnect when
 * the socket is not already open or mid-connect — a connection that dropped
 * while offline may not have fired `close` yet.
 */
export function shouldReconnectOnOnline(socketState: WsReadyState): boolean {
  return socketState !== "open" && socketState !== "connecting";
}
