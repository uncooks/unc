/**
 * Preview proxy — forwards HTTP requests and WebSocket connections from the
 * browser (on the isolated preview subdomain) through the tunnel WS to the
 * runtime dev server.
 *
 * Auth flow (HTTP):
 *   1. If `preview-session` cookie is present → verify JWT → proceed.
 *   2. Else if `?preview_token=<jwt>` is present → verify JWT → Set-Cookie →
 *      302 redirect (strip token from URL so it doesn't appear in browser history).
 *   3. Otherwise → 401.
 *
 * Auth flow (WS upgrade):
 *   Same cookie check only (no token-in-URL redirect for WS).
 *
 * Hop-by-hop headers stripped in both directions:
 *   connection, keep-alive, proxy-authenticate, proxy-authorization,
 *   te, trailers, transfer-encoding, upgrade, proxy-connection.
 *
 * Caching is forced off in both directions (`stripCachingHeaders` on responses,
 * `stripConditionalHeaders` on requests): a preview shows a live dev server, so
 * neither the browser nor any CDN in front of the control plane may serve it
 * from a cache — see those functions for why the dev server's own headers
 * cannot be trusted here.
 */

import type { IncomingMessage, ServerResponse, IncomingHttpHeaders } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { ulid } from "ulid";
import { eq } from "drizzle-orm";
import { filterPreviewResponseCookies, stripInstanceAuthCookies } from "./auth-cookie-filter";
import { withPreviewAgentForUser } from "./access";
import { getDb } from "@/server/db/client";
import { ensureE2ePgliteBeforeDb } from "@/server/db/e2e-pglite";
import { agents } from "@/server/db/schema";
import { parsePreviewHost } from "@/server/preview/host";
import type { PreviewService } from "@/server/preview/host";
import { encodeFrame, rawDataToBuffer } from "@/server/preview/frame";
import type {
  StreamClose,
  TunnelHandle,
  TunnelStreamHandler,
} from "@/server/preview/tunnel-registry";
import { previewCoordinator } from "@/server/preview";
import {
  verifyPreviewToken,
  parsePreviewCookie,
  serializePreviewCookie,
  previewCookieName,
  PREVIEW_TOKEN_PARAM,
} from "@/server/preview/token";
import { withSpan, recordError, type Span } from "@/server/tracing";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailers",
  "transfer-encoding",
  "upgrade",
  "proxy-connection",
]);

/**
 * Headers that belong to the browser's own WS handshake and must NOT be
 * forwarded to the upstream (runtime) WebSocket connection. Sending them
 * would produce a malformed/duplicate handshake in tungstenite.
 *
 * App-meaningful headers (`sec-websocket-protocol`, `origin`, `cookie`) are
 * intentionally kept so the upstream can honour subprotocol negotiation and
 * auth cookies.
 */
const WS_HANDSHAKE_STRIP = new Set([
  "host",
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-accept",
  "sec-websocket-extensions",
]);

const TUNNEL_CONNECT_TIMEOUT_MS = 15_000;
/**
 * First-byte timeout: max time to wait for the FIRST response frame
 * (`httpResHead` / `httpResEnd` / `httpError`) after sending `httpReq`.
 * Guards a runtime/dev-server that accepts the request but never replies.
 */
const HTTP_FIRST_BYTE_TIMEOUT_MS = 30_000;
/**
 * Idle timeout: max gap between response frames AFTER the head has arrived.
 * Re-armed on every `httpResBody`. Guards a stream that starts then stalls
 * (the original indefinite-hang failure mode — headers cleared the only timer,
 * leaving the body stream unbounded).
 */
const HTTP_IDLE_TIMEOUT_MS = 30_000;
/**
 * Absolute hard cap on a single proxied HTTP request, regardless of activity.
 * Final backstop so no preview request can ever hang to client-close.
 */
const HTTP_OVERALL_TIMEOUT_MS = 120_000;
/** Bounded wait for `wsOpenAck` before giving up on a proxied WebSocket. */
const WS_OPEN_ACK_TIMEOUT_MS = TUNNEL_CONNECT_TIMEOUT_MS;
/** Cap on browser frames buffered while waiting for `wsOpenAck`. */
const WS_PENDING_BYTES_MAX = 4 * 1024 * 1024;

// noServer WS server for completing browser-side WS upgrades
const browserWss = new WebSocketServer({ noServer: true });

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function filterHeaders(headers: IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (HOP_BY_HOP.has(lower)) continue;
    if (Array.isArray(v)) {
      out[lower] = v.join(", ");
    } else if (typeof v === "string") {
      out[lower] = v;
    }
  }
  return out;
}

/**
 * Strip headers that would block the browser from rendering the dev server's
 * response inside an iframe:
 *   - `x-frame-options` (any value — DENY/SAMEORIGIN both block cross-origin iframes).
 *   - `frame-ancestors` CSP directive (drop just that directive; keep the rest).
 *
 * Mutates `headers` in-place and returns it for chaining.
 * Exported for unit-testing.
 */
export function stripFramingHeaders(headers: Record<string, string>): Record<string, string> {
  Reflect.deleteProperty(headers, "x-frame-options");
  const csp = headers["content-security-policy"];
  if (csp) {
    const stripped = csp
      .split(";")
      .map((d) => d.trim())
      .filter((d) => d.length > 0 && !d.toLowerCase().startsWith("frame-ancestors"))
      .join("; ");
    if (stripped) {
      headers["content-security-policy"] = stripped;
    } else {
      Reflect.deleteProperty(headers, "content-security-policy");
    }
  }
  return headers;
}

/**
 * Force every proxied response to be uncacheable.
 *
 * The dev server's own cache headers reach the browser (and any CDN in front of
 * the control plane) verbatim, and they are written for a deployed app, not for
 * a live-editing session. Next's dev server serves `/_next/static/*` with
 * `max-age=14400, must-revalidate`: `must-revalidate` only bites once the entry
 * is already stale, so for four hours the browser reuses the old chunk without
 * asking anyone and edits simply do not appear (the symptom is "works with
 * devtools cache disabled"). Vite is worse for a different reason — its
 * prebundled deps carry `max-age=31536000, immutable` with no revalidation at
 * all, which a CDN may serve as a true HIT without ever consulting the origin,
 * and the origin is where the preview cookie is checked.
 *
 * So this is not a per-framework workaround: whatever the agent chooses to run,
 * a preview must never be served from a cache. `no-store` alone is not enough —
 * the validators have to go too, or the browser can still issue a conditional
 * request and be handed a 304.
 *
 * Mutates `headers` in-place and returns it for chaining.
 * Exported for unit-testing.
 */
export function stripCachingHeaders(headers: Record<string, string>): Record<string, string> {
  headers["cache-control"] = "no-store";
  Reflect.deleteProperty(headers, "etag");
  Reflect.deleteProperty(headers, "last-modified");
  Reflect.deleteProperty(headers, "expires");
  Reflect.deleteProperty(headers, "age");
  return headers;
}

/**
 * Drop the browser's cache validators from an outgoing preview request.
 *
 * Without this, a browser that cached an asset BEFORE `stripCachingHeaders`
 * landed still holds an etag, so once its entry goes stale it sends
 * `If-None-Match`, the dev server answers 304, and the browser goes on serving
 * the very bytes we are trying to get rid of. Forcing a full 200 makes the
 * replacement deterministic instead of leaving it to per-browser 304 handling.
 *
 * The cost is that previews never 304 — full bodies every time. That is the
 * right trade for loopback traffic through a tunnel that exists to show edits.
 *
 * Mutates `headers` in-place and returns it for chaining.
 * Exported for unit-testing.
 */
export function stripConditionalHeaders(headers: Record<string, string>): Record<string, string> {
  Reflect.deleteProperty(headers, "if-none-match");
  Reflect.deleteProperty(headers, "if-modified-since");
  return headers;
}

/**
 * Get or start a preview tunnel for the given agent.
 * Returns the TunnelHandle on success, or null if setup fails.
 *
 * Single-flight: concurrent HTTP requests for the same agent await the same
 * start promise instead of each minting a separate tunnelId and racing.
 */
/**
 * Return the live TunnelHandle for `agentId` if it exists and its WS is OPEN.
 * If the entry exists but the WS is no longer OPEN, evict it via `removeTunnel`
 * and return null so the caller falls through to start a fresh tunnel.
 */
/** Emit a span event when a span is present; no-op otherwise. */
function ev(
  span: Span | undefined,
  name: string,
  attrs?: Record<string, string | number | boolean>,
): void {
  span?.addEvent(name, attrs);
}

async function ensureTunnel(
  agentId: string,
  service: PreviewService,
  span?: Span,
): Promise<TunnelHandle | null> {
  try {
    const coordinator = previewCoordinator();
    const existing = await coordinator.lookup(agentId, service);
    if (existing) return existing;
    await ensureE2ePgliteBeforeDb();
    const [agent] = await getDb()
      .select({ runtimeId: agents.runtimeId })
      .from(agents)
      .where(eq(agents.id, Number(agentId)))
      .limit(1);
    if (!agent?.runtimeId) return null;
    await coordinator.ensure(agentId, service, agent.runtimeId);
    return await coordinator.lookup(agentId, service);
  } catch (error) {
    ev(span, "ensureTunnel.start_failed", {
      reason: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * Authenticate a request to the preview subdomain.
 * Returns the agentId on success, or null on auth failure.
 * For HTTP, if a `preview_token` query param is present and the cookie is
 * absent, sends a Set-Cookie + 302 redirect and returns the sentinel "redirect".
 */
async function authenticatePreviewHttp(
  agentId: string,
  service: PreviewService,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<"ok" | "redirect" | "fail"> {
  const cookieName = previewCookieName(service);
  const cookieHeader = req.headers.cookie ?? "";
  const cookieToken = parsePreviewCookie(cookieHeader, cookieName);

  if (cookieToken) {
    try {
      const p = await verifyPreviewToken(cookieToken);
      if (p.agentId !== agentId || p.service !== service) return "fail";
      await withPreviewAgentForUser(getDb(), Number(agentId), p.userId, () => Promise.resolve());
      return "ok";
    } catch {
      // expired / tampered → fall through to redirect path if token param present
    }
  }

  // No valid cookie — check query param
  const rawUrl = req.url ?? "/";
  const host = req.headers.host ?? "localhost";
  const parsedUrl = new URL(rawUrl, `http://${host}`);
  const queryToken = parsedUrl.searchParams.get(PREVIEW_TOKEN_PARAM);

  if (!queryToken) return "fail";

  try {
    const p = await verifyPreviewToken(queryToken);
    if (p.agentId !== agentId || p.service !== service) return "fail";
    await withPreviewAgentForUser(getDb(), Number(agentId), p.userId, () => Promise.resolve());
  } catch {
    return "fail";
  }

  // Exchange query param for a cookie, then redirect to strip the token
  parsedUrl.searchParams.delete(PREVIEW_TOKEN_PARAM);
  const redirectPath = parsedUrl.pathname + (parsedUrl.search || "");

  res.writeHead(302, {
    "Set-Cookie": serializePreviewCookie(queryToken, cookieName),
    Location: redirectPath,
    "Cache-Control": "no-store",
  });
  res.end();
  return "redirect";
}

async function authenticatePreviewWs(
  agentId: string,
  service: PreviewService,
  cookieHeader: string,
): Promise<boolean> {
  const cookieName = previewCookieName(service);
  const cookieToken = parsePreviewCookie(cookieHeader, cookieName);
  if (!cookieToken) return false;
  try {
    const p = await verifyPreviewToken(cookieToken);
    if (p.agentId !== agentId || p.service !== service) return false;
    await withPreviewAgentForUser(getDb(), Number(agentId), p.userId, () => Promise.resolve());
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// HTTP proxy
// ---------------------------------------------------------------------------

export async function handlePreviewRequest(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const host = req.headers.host ?? "";
  const parsed = parsePreviewHost(host);
  if (!parsed) {
    res.writeHead(400);
    res.end("Bad preview host");
    return;
  }
  const { agentId, service } = parsed;

  const method = req.method ?? "GET";
  const path = req.url ?? "/";

  // The whole request runs inside a span so the preview path is queryable in
  // otel_traces (it executes before Next instrumentation, so nothing else
  // traces it). The try/catch is the top-level guard: it GUARANTEES the
  // response is terminated even on an unexpected throw — without it, the
  // `void handlePreviewRequest(...)` call site would swallow the rejection and
  // leave the socket open forever (an observed indefinite-hang vector).
  await withSpan(
    "preview.http",
    {
      "preview.agent_id": agentId,
      "preview.service": service,
      "preview.host": host,
      "http.method": method,
      "http.target": path,
    },
    async (span) => {
      try {
        const authResult = await authenticatePreviewHttp(agentId, service, req, res);
        ev(span, "auth", { result: authResult });
        if (authResult === "redirect") return; // response already sent
        if (authResult === "fail") {
          res.writeHead(401, { "Content-Type": "text/plain" });
          res.end("Unauthorized — open the preview from the agent panel");
          return;
        }

        const tunnel = await ensureTunnel(agentId, service, span);
        if (!tunnel) {
          ev(span, "tunnel.unavailable");
          res.writeHead(502, { "Content-Type": "text/plain" });
          res.end("Preview tunnel unavailable");
          return;
        }

        const streamId = ulid();
        span.setAttribute("preview.stream_id", streamId);
        span.setAttribute("preview.tunnel_id", tunnel.tunnelId);
        await proxyHttpRequest(tunnel, streamId, req, res, span);
      } catch (err) {
        recordError(span, err as Error, "preview HTTP proxy failed");
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "text/plain" });
          res.end("Preview proxy error");
        } else {
          try {
            res.end();
          } catch {
            /* already closed */
          }
        }
      }
    },
  );
}

export function proxyHttpRequest(
  tunnel: TunnelHandle,
  streamId: string,
  req: IncomingMessage,
  res: ServerResponse,
  span?: Span,
): Promise<void> {
  return new Promise<void>((resolve) => {
    let resHeadWritten = false;
    let done = false;
    let reqAborted = false;
    let bodyBytes = 0;

    // Three independent guards, all cleared in finish():
    //   firstByteTimer — no first response frame within HTTP_FIRST_BYTE_TIMEOUT_MS
    //   idleTimer      — gap between frames after head exceeds HTTP_IDLE_TIMEOUT_MS
    //   overallTimer   — absolute cap on the whole request
    let firstByteTimer: ReturnType<typeof setTimeout> | null = null;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let overallTimer: ReturnType<typeof setTimeout> | null = null;

    const clearIdle = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };
    const clearAllTimers = () => {
      if (firstByteTimer) {
        clearTimeout(firstByteTimer);
        firstByteTimer = null;
      }
      clearIdle();
      if (overallTimer) {
        clearTimeout(overallTimer);
        overallTimer = null;
      }
    };

    const finish = (event?: string) => {
      if (done) return;
      done = true;
      if (event) ev(span, event, { body_bytes: bodyBytes });
      clearAllTimers();
      tunnel.unregisterStream(streamId);
      resolve();
    };

    /** Terminate on a timeout: 504 if nothing sent yet, else just end the (truncated) body. */
    const timeoutTerminate = (event: string) => {
      ev(span, event, { body_bytes: bodyBytes });
      if (!resHeadWritten) {
        resHeadWritten = true;
        res.writeHead(504, { "Content-Type": "text/plain" });
        res.end("Gateway Timeout");
      } else {
        res.end();
      }
      finish();
    };

    const armIdle = () => {
      clearIdle();
      idleTimer = setTimeout(() => {
        timeoutTerminate("timeout.idle");
      }, HTTP_IDLE_TIMEOUT_MS);
    };

    firstByteTimer = setTimeout(() => {
      timeoutTerminate("timeout.first_byte");
    }, HTTP_FIRST_BYTE_TIMEOUT_MS);
    overallTimer = setTimeout(() => {
      timeoutTerminate("timeout.overall");
    }, HTTP_OVERALL_TIMEOUT_MS);

    const handler: TunnelStreamHandler = {
      onFrame(header, payload) {
        switch (header.type) {
          case "httpResHead": {
            // First byte arrived: cancel the first-byte timer and start the
            // idle timer so a stream that stalls after the head still gets cut.
            if (firstByteTimer) {
              clearTimeout(firstByteTimer);
              firstByteTimer = null;
            }
            armIdle();
            if (!resHeadWritten) {
              resHeadWritten = true;
              ev(span, "res.head", { status: header.status });
              // Strip framing-blocking headers so the iframe can render, then force
              // the response uncacheable so edits show up on reload.
              const responseHeaders = stripCachingHeaders(
                stripFramingHeaders(filterHeaders(header.headers)),
              );
              res.writeHead(header.status, filterPreviewResponseCookies(responseHeaders));
            }
            break;
          }
          case "httpResBody": {
            armIdle(); // re-arm idle timer on every body chunk
            // Defensive: a body frame before the head is a protocol violation.
            // Writing it would trigger Node's implicit 200 and desync
            // resHeadWritten (a later timeout writeHead(504) would then throw).
            if (resHeadWritten && payload.length > 0) {
              bodyBytes += payload.length;
              if (res.writableLength + payload.length > 4 * 1024 * 1024) {
                res.destroy(new Error("Preview response buffer exceeded"));
                finish("res.buffer_exceeded");
                return;
              }
              res.write(payload);
            }
            break;
          }
          case "httpResEnd": {
            if (firstByteTimer) {
              clearTimeout(firstByteTimer);
              firstByteTimer = null;
            }
            if (!resHeadWritten) {
              resHeadWritten = true;
              res.writeHead(200);
            }
            res.end();
            finish("res.end");
            break;
          }
          case "httpError": {
            if (firstByteTimer) {
              clearTimeout(firstByteTimer);
              firstByteTimer = null;
            }
            if (!resHeadWritten) {
              resHeadWritten = true;
              res.writeHead(502, { "Content-Type": "text/plain" });
              ev(span, "http.error", { reason: header.message });
              res.end("Preview request failed");
            } else {
              res.end();
            }
            finish("res.error");
            break;
          }
          default:
            break;
        }
      },
      onClose() {
        if (!resHeadWritten) {
          resHeadWritten = true;
          res.writeHead(502, { "Content-Type": "text/plain" });
          res.end("Preview tunnel closed");
        } else {
          res.end();
        }
        finish("tunnel.closed");
      },
    };

    tunnel.registerStream(streamId, handler);

    // Abort on genuine client disconnect. We listen ONLY on res "close":
    // it fires when the response socket drops, and `res.writableFinished`
    // distinguishes a real premature disconnect (false) from the normal
    // close that follows res.end() (true).
    //
    // We must NOT listen on req "close": Node emits it on normal request
    // completion (right after "end") for body-less requests — long before the
    // response is written. Treating that as a disconnect sent a spurious
    // httpAbort, deleted the stream handler, and resolved this promise without
    // ending the response, so every proxied GET hung until timeout.
    const onClientClose = () => {
      if (done) return;
      // A normal res.end() is followed by a res "close"; the response already
      // finished, so this is not a disconnect.
      if (res.writableFinished) return;
      reqAborted = true;
      if (tunnel.isAlive()) {
        try {
          tunnel.send(encodeFrame({ type: "httpAbort", id: streamId }));
        } catch {
          // ignore
        }
      }
      finish("client.close");
    };
    res.on("close", onClientClose);

    // Send httpReq frame
    const method = req.method ?? "GET";
    const path = req.url ?? "/";
    const headers = stripConditionalHeaders(filterHeaders(req.headers));
    stripInstanceAuthCookies(headers);

    try {
      tunnel.send(encodeFrame({ type: "httpReq", id: streamId, method, path, headers }));
      ev(span, "req.sent", { method, path });
    } catch (_err) {
      res.writeHead(502, { "Content-Type": "text/plain" });
      res.end("Tunnel send error");
      finish("req.send_error");
      return;
    }

    // Pipe request body
    req.on("data", (chunk: Buffer | string) => {
      if (done || reqAborted) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      try {
        tunnel.send(encodeFrame({ type: "httpReqBody", id: streamId }, buf));
      } catch {
        handler.onClose();
      }
    });

    req.on("end", () => {
      if (done || reqAborted) return;
      try {
        tunnel.send(encodeFrame({ type: "httpReqEnd", id: streamId }));
      } catch {
        handler.onClose();
      }
    });
  });
}

// ---------------------------------------------------------------------------
// WebSocket proxy
// ---------------------------------------------------------------------------

export function handlePreviewUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
  const host = req.headers.host ?? "";
  void withSpan(
    "preview.ws",
    { "preview.host": host, "http.target": req.url ?? "/" },
    async (span) => {
      try {
        const parsed = parsePreviewHost(host);
        if (!parsed) {
          ev(span, "bad_host");
          socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
          socket.destroy();
          return;
        }
        const { agentId, service } = parsed;
        span.setAttribute("preview.agent_id", agentId);
        span.setAttribute("preview.service", service);

        const authed = await authenticatePreviewWs(agentId, service, req.headers.cookie ?? "");
        ev(span, "auth", { ok: authed });
        if (!authed) {
          socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
          socket.destroy();
          return;
        }

        const tunnel = await ensureTunnel(agentId, service, span);
        if (!tunnel) {
          ev(span, "tunnel.unavailable");
          socket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
          socket.destroy();
          return;
        }
        span.setAttribute("preview.tunnel_id", tunnel.tunnelId);

        // Complete browser-side WS handshake
        browserWss.handleUpgrade(req, socket, head, (browserWs) => {
          void proxyWsStream(tunnel, req, browserWs, span);
        });
      } catch (err) {
        recordError(span, err as Error, "preview WS upgrade failed");
        try {
          if (!socket.destroyed) {
            socket.write("HTTP/1.1 500 Internal Server Error\r\n\r\n");
            socket.destroy();
          }
        } catch {
          /* already gone */
        }
      }
    },
  );
}

/** Exported for unit tests. */
export async function proxyWsStream(
  tunnel: TunnelHandle,
  req: IncomingMessage,
  browserWs: WebSocket,
  span?: Span,
): Promise<void> {
  const streamId = ulid();
  span?.setAttribute("preview.stream_id", streamId);
  let cleanedUp = false;
  // Browser frames received before `wsOpenAck` (e.g. a subscribe sent from the
  // app's `onopen`), flushed in order once the upstream is open. Null afterwards.
  let pending: { payload: Buffer; binary: boolean }[] | null = [];
  let pendingBytes = 0;

  let openAckResolve: (() => void) | null = null;
  let openAckReject: ((e: Error) => void) | null = null;
  let openAckTimeoutId: ReturnType<typeof setTimeout> | null = null;

  const clearOpenAckTimeout = () => {
    if (openAckTimeoutId !== null) {
      clearTimeout(openAckTimeoutId);
      openAckTimeoutId = null;
    }
  };

  /** Settle the `wsOpenAck` wait, if still pending. */
  const settleOpenAck = (err?: Error) => {
    clearOpenAckTimeout();
    const resolve = openAckResolve;
    const reject = openAckReject;
    openAckResolve = null;
    openAckReject = null;
    if (err) reject?.(err);
    else resolve?.();
  };

  /** `close` is the stream's terminal close sent upstream (default 1001). */
  const cleanup = (close?: StreamClose) => {
    if (cleanedUp) return;
    cleanedUp = true;
    pending = null;
    tunnel.unregisterStream(streamId, close);
    settleOpenAck(new Error("Preview stream closed"));
  };

  const forward = (payload: Buffer, binary: boolean) => {
    try {
      tunnel.send(encodeFrame({ type: "wsData", id: streamId, binary }, payload));
    } catch {
      cleanup();
      browserWs.close(1011, "Preview send failed");
    }
  };

  /** Flush frames buffered before `wsOpenAck`, then forward new ones directly. */
  const openBridge = () => {
    const queued = pending ?? [];
    pending = null;
    for (const frame of queued) {
      if (cleanedUp) return;
      forward(frame.payload, frame.binary);
    }
  };

  try {
    tunnel.registerStream(streamId, {
      onFrame(header, payload) {
        switch (header.type) {
          case "wsOpenAck": {
            ev(span, "ws.open_ack");
            settleOpenAck();
            break;
          }
          case "wsOpenErr": {
            ev(span, "ws.open_err", { reason: header.message });
            cleanup();
            browserWs.close(1014, "Preview connection failed");
            break;
          }
          case "wsData": {
            if (browserWs.readyState !== WebSocket.OPEN) break;
            if (browserWs.bufferedAmount + payload.length > 4 * 1024 * 1024) {
              cleanup();
              browserWs.close(1011, "Preview buffer exceeded");
              break;
            }
            if (header.binary) {
              browserWs.send(payload);
            } else {
              browserWs.send(payload.toString("utf8"));
            }
            break;
          }
          case "wsClose": {
            cleanup();
            browserWs.close(header.code ?? 1000, header.reason ?? "");
            break;
          }
          default:
            break;
        }
      },
      onClose() {
        cleanup();
        if (browserWs.readyState === WebSocket.OPEN) {
          browserWs.close(1001, "Tunnel closed");
        }
      },
    });
  } catch (err) {
    ev(span, "ws.register_failed", { error: err instanceof Error ? err.message : String(err) });
    browserWs.close(1013, "Preview unavailable");
    return;
  }

  // Bridge browser → tunnel. Attached before anything is awaited so frames sent
  // right after the browser's open are buffered rather than dropped.
  browserWs.on("message", (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => {
    if (cleanedUp) return;
    const payload = rawDataToBuffer(data);
    if (pending) {
      pendingBytes += payload.length;
      if (pendingBytes > WS_PENDING_BYTES_MAX) {
        cleanup();
        browserWs.close(1011, "Preview buffer exceeded");
        return;
      }
      pending.push({ payload, binary: isBinary });
      return;
    }
    if (!tunnel.isAlive()) return;
    forward(payload, isBinary);
  });

  browserWs.on("close", (code: number, reason: Buffer) => {
    // m3: 1005 (no status) and 1006 (abnormal closure) are internal browser
    // pseudo-codes that cannot appear in a real CloseFrame — omit the code so
    // the runtime sends a normal closure instead. The browser's close is the
    // stream's terminal close: the runtime honours only the first one it gets.
    const wireCode = code === 1005 || code === 1006 ? undefined : code;
    cleanup({ code: wireCode, reason: reason.toString("utf8") });
  });

  // Send wsOpen frame
  // B1: strip browser WS handshake headers — the runtime must initiate its own
  // fresh handshake with tungstenite; forwarding these causes a malformed/dup handshake.
  const path = req.url ?? "/";
  const headers = filterHeaders(req.headers);
  stripInstanceAuthCookies(headers);
  for (const k of WS_HANDSHAKE_STRIP) Reflect.deleteProperty(headers, k);
  try {
    tunnel.send(encodeFrame({ type: "wsOpen", id: streamId, path, headers }));
    ev(span, "ws.open_sent", { path });
  } catch (_err) {
    cleanup();
    browserWs.close(1011, "Tunnel send error");
    return;
  }

  // M3: Wait for wsOpenAck / wsOpenErr with a bounded timeout so a dead runtime
  // task (without closing the tunnel WS) does not hang the browser WS forever.
  // Any cleanup (browser close, tunnel close, wsOpenErr) settles the wait too.
  try {
    await new Promise<void>((resolve, reject) => {
      if (cleanedUp) {
        reject(new Error("Preview stream closed"));
        return;
      }
      openAckResolve = resolve;
      openAckReject = reject;
      openAckTimeoutId = setTimeout(() => {
        openAckTimeoutId = null;
        ev(span, "ws.open_ack_timeout");
        settleOpenAck(new Error("wsOpenAck timeout"));
      }, WS_OPEN_ACK_TIMEOUT_MS);
    });
  } catch {
    cleanup();
    browserWs.close(1001, "Tunnel did not acknowledge WebSocket open");
    return;
  }

  openBridge();
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

export { ensureTunnel, WS_HANDSHAKE_STRIP };
