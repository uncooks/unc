import { describe, expect, it, afterEach, beforeEach, vi } from "vitest";
import {
  WS_HANDSHAKE_STRIP,
  stripCachingHeaders,
  stripConditionalHeaders,
  stripFramingHeaders,
  proxyHttpRequest,
  proxyWsStream,
} from "@/server/preview/proxy";
import { createHmac } from "node:crypto";
import { resetServerEnvCache } from "@/env/server";
import { EventEmitter } from "node:events";
import { WebSocket } from "ws";
import { createTunnelRegistry, type TunnelStreamHandler } from "@/server/preview/tunnel-registry";
import { decodeFrame, type FrameHeader } from "@/server/preview/frame";
import { PreviewTestSocket } from "../helpers/preview";

const SESSION_NAME = "better-auth.session_token";
const INSTANCE_SECRET = "preview-filter-test-instance-secret";
const PREVIEW_SECRET = "preview-filter-test-isolated-secret";
const ROTATED_SECRET = "preview-filter-test-versioned-secret";

function signedSession(token: string, secret: string): string {
  return `${SESSION_NAME}=${encodeURIComponent(`${token}.${createHmac("sha256", secret).update(token).digest("base64")}`)}`;
}

function previewCookieConfig(subdomains: boolean) {
  vi.stubEnv("BETTER_AUTH_SECRET", INSTANCE_SECRET);
  vi.stubEnv("BETTER_AUTH_SECRETS", `1:${ROTATED_SECRET}`);
  vi.stubEnv("UNC_PUBLIC_URL", "https://app.example.test");
  vi.stubEnv("UNC_ACCOUNT_SUBDOMAINS", String(subdomains));
  vi.stubEnv("BETTER_AUTH_TRUSTED_ORIGINS", undefined);
  resetServerEnvCache();
  const previewSession = signedSession("preview-token", PREVIEW_SECRET);
  const ownSession = signedSession("instance-token", INSTANCE_SECRET);
  const rotatedSession = signedSession("rotated-token", ROTATED_SECRET);
  const preserved = `${previewSession}; app=value`;
  return { forwarded: `${previewSession}; ${ownSession}; app=value; ${rotatedSession}`, preserved };
}

afterEach(() => {
  vi.unstubAllEnvs();
  resetServerEnvCache();
});

describe("proxy", () => {
  /**
   * Unit tests for proxy.ts constants / helpers that do NOT require a live
   * tunnel WS or database (those paths are covered by e2e tests).
   */

  describe("WS_HANDSHAKE_STRIP (B1)", () => {
    it("strips browser WS handshake headers", () => {
      // These must be stripped before forwarding to the runtime
      const mustStrip = [
        "host",
        "sec-websocket-key",
        "sec-websocket-version",
        "sec-websocket-accept",
        "sec-websocket-extensions",
      ];
      for (const h of mustStrip) {
        expect(WS_HANDSHAKE_STRIP.has(h), `${h} should be in WS_HANDSHAKE_STRIP`).toBe(true);
      }
    });

    it("preserves app-meaningful WS headers", () => {
      // These carry real application meaning and must NOT be stripped
      const mustKeep = ["sec-websocket-protocol", "origin", "cookie"];
      for (const h of mustKeep) {
        expect(WS_HANDSHAKE_STRIP.has(h), `${h} must NOT be stripped`).toBe(false);
      }
    });

    it("does not bleed into HOP_BY_HOP (no double-strip)", () => {
      // HOP_BY_HOP already handles connection/upgrade; WS_HANDSHAKE_STRIP is separate
      const hopByHopOwned = ["connection", "upgrade", "keep-alive", "transfer-encoding"];
      for (const h of hopByHopOwned) {
        expect(
          WS_HANDSHAKE_STRIP.has(h),
          `${h} belongs to HOP_BY_HOP, not WS_HANDSHAKE_STRIP`,
        ).toBe(false);
      }
    });
  });

  describe("stripFramingHeaders (MINOR — iframe rendering)", () => {
    it("removes x-frame-options", () => {
      const h = stripFramingHeaders({ "x-frame-options": "DENY", "content-type": "text/html" });
      expect(h["x-frame-options"]).toBeUndefined();
      expect(h["content-type"]).toBe("text/html");
    });

    it("removes frame-ancestors directive from CSP, keeps other directives", () => {
      const h = stripFramingHeaders({
        "content-security-policy": "default-src 'self'; frame-ancestors 'none'; script-src 'self'",
      });
      const csp = h["content-security-policy"];
      expect(csp).toBeDefined();
      expect(csp).not.toContain("frame-ancestors");
      expect(csp).toContain("default-src 'self'");
      expect(csp).toContain("script-src 'self'");
    });

    it("removes CSP header entirely when frame-ancestors is the only directive", () => {
      const h = stripFramingHeaders({ "content-security-policy": "frame-ancestors 'none'" });
      expect(h["content-security-policy"]).toBeUndefined();
    });

    it("leaves CSP unchanged when frame-ancestors is absent", () => {
      const h = stripFramingHeaders({ "content-security-policy": "default-src 'self'" });
      expect(h["content-security-policy"]).toBe("default-src 'self'");
    });

    it("is a no-op when neither blocking header is present", () => {
      const h = stripFramingHeaders({ "content-type": "text/plain" });
      expect(h).toEqual({ "content-type": "text/plain" });
    });

    it("handles case-insensitive frame-ancestors detection", () => {
      const h = stripFramingHeaders({
        "content-security-policy": "Frame-Ancestors 'self'; default-src 'self'",
      });
      expect(h["content-security-policy"]).not.toContain("Frame-Ancestors");
      expect(h["content-security-policy"]).toContain("default-src 'self'");
    });
  });

  describe("stripCachingHeaders (preview must never be served from a cache)", () => {
    it("overrides the dev server's max-age with no-store", () => {
      // Next's dev server really does send this on /_next/static/*: four hours of
      // browser-side freshness, which is why edits stopped showing up.
      const h = stripCachingHeaders({ "cache-control": "max-age=14400, must-revalidate" });
      expect(h["cache-control"]).toBe("no-store");
    });

    it("overrides immutable/long-lived caching (Vite prebundled deps)", () => {
      const h = stripCachingHeaders({ "cache-control": "public, max-age=31536000, immutable" });
      expect(h["cache-control"]).toBe("no-store");
    });

    it("sets no-store even when the dev server sends no cache-control at all", () => {
      // Otherwise a CDN applies its own default TTL by file extension.
      const h = stripCachingHeaders({ "content-type": "application/javascript" });
      expect(h["cache-control"]).toBe("no-store");
    });

    it("drops the validators, so a conditional request cannot yield a 304", () => {
      const h = stripCachingHeaders({
        etag: 'W/"b9ff09-19f8e304171"',
        "last-modified": "Thu, 23 Jul 2026 08:19:45 GMT",
        expires: "Thu, 23 Jul 2026 12:19:45 GMT",
        age: "42",
      });
      expect(h.etag).toBeUndefined();
      expect(h["last-modified"]).toBeUndefined();
      expect(h.expires).toBeUndefined();
      expect(h.age).toBeUndefined();
    });

    it("leaves unrelated headers alone", () => {
      const h = stripCachingHeaders({ "content-type": "text/html", "x-custom": "keep" });
      expect(h["content-type"]).toBe("text/html");
      expect(h["x-custom"]).toBe("keep");
    });
  });

  describe("stripConditionalHeaders (evict caches poisoned before the fix)", () => {
    it("drops if-none-match and if-modified-since", () => {
      const h = stripConditionalHeaders({
        "if-none-match": 'W/"b9ff09-19f8e304171"',
        "if-modified-since": "Thu, 23 Jul 2026 08:19:45 GMT",
        cookie: "__Secure-preview-session=jwt",
      });
      expect(h["if-none-match"]).toBeUndefined();
      expect(h["if-modified-since"]).toBeUndefined();
    });

    it("preserves the preview auth cookie", () => {
      // The origin is where preview auth is enforced — never strip this.
      const h = stripConditionalHeaders({ cookie: "__Secure-preview-session=jwt" });
      expect(h.cookie).toBe("__Secure-preview-session=jwt");
    });

    it("is a no-op on a request with no validators", () => {
      const h = stripConditionalHeaders({ accept: "*/*" });
      expect(h).toEqual({ accept: "*/*" });
    });
  });

  describe("WS close code normalisation (m3)", () => {
    // Encodes the invariant tested indirectly: codes 1005 and 1006 must not be
    // forwarded as wire codes. This test documents the mapping as a pure logic
    // check (the actual proxy code is exercised by e2e tests).
    function normalizeCloseCode(code: number): number | undefined {
      return code === 1005 || code === 1006 ? undefined : code;
    }

    it("maps 1005 (no status received) to undefined", () => {
      expect(normalizeCloseCode(1005)).toBeUndefined();
    });

    it("maps 1006 (abnormal closure) to undefined", () => {
      expect(normalizeCloseCode(1006)).toBeUndefined();
    });

    it("preserves normal close codes", () => {
      expect(normalizeCloseCode(1000)).toBe(1000);
      expect(normalizeCloseCode(1001)).toBe(1001);
      expect(normalizeCloseCode(1008)).toBe(1008);
      expect(normalizeCloseCode(4000)).toBe(4000);
    });
  });
});

describe("proxy-timeouts", () => {
  /**
   * Unit tests for proxyHttpRequest's timeout + termination guarantees.
   *
   * These exercise the core invariant behind the "preview GET / hangs forever"
   * fix: a proxied HTTP request must ALWAYS terminate the response within a
   * bounded time, whatever the runtime/dev-server does (no frames, head then
   * stall, error, or normal completion).
   */

  function makeReq(): EventEmitter & {
    method: string;
    url: string;
    headers: Record<string, string>;
  } {
    const req = new EventEmitter() as EventEmitter & {
      method: string;
      url: string;
      headers: Record<string, string>;
    };
    req.method = "GET";
    req.url = "/";
    req.headers = {};
    return req;
  }

  interface MockRes extends EventEmitter {
    writeHead: ReturnType<typeof vi.fn>;
    write: ReturnType<typeof vi.fn>;
    end: ReturnType<typeof vi.fn>;
    headersSent: boolean;
    writableFinished: boolean;
  }

  function makeRes(): MockRes {
    const res = new EventEmitter() as MockRes;
    res.headersSent = false;
    res.writableFinished = false;
    res.writeHead = vi.fn(() => {
      res.headersSent = true;
      return res;
    });
    res.write = vi.fn(() => true);
    res.end = vi.fn(() => {
      // Mirror Node: writableFinished flips true once the response is ended,
      // and a "close" follows. The proxy uses this to tell a normal end-of-
      // response close apart from a genuine premature client disconnect.
      res.writableFinished = true;
      return res;
    });
    return res;
  }

  function makeTunnel(): {
    tunnel: never;
    streams: Map<string, TunnelStreamHandler>;
    send: ReturnType<typeof vi.fn>;
  } {
    const send = vi.fn();
    const streams = new Map<string, TunnelStreamHandler>();
    const tunnel = {
      tunnelId: "tunnel-1",
      agentId: "1",
      isAlive: () => true,
      send,
      registerStream: (id: string, handler: TunnelStreamHandler) => streams.set(id, handler),
      unregisterStream: (id: string) => streams.delete(id),
      streams,
    };
    // proxyHttpRequest only touches `ws` + `streams`; cast through `never` to
    // satisfy the TunnelEntry param without constructing a real ws.WebSocket.
    return { tunnel: tunnel as never, streams, send };
  }

  const STREAM_ID = "stream-test-1";
  const frame = (h: Partial<FrameHeader> & { type: string }): FrameHeader => h as FrameHeader;

  describe("proxyHttpRequest — termination guarantees", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it.each([false, true])(
      "filters instance auth cookies on tunnel HTTP (enabled=%s)",
      async (enabled) => {
        const { forwarded, preserved } = previewCookieConfig(enabled);
        const { tunnel, streams, send } = makeTunnel();
        const req = makeReq();
        req.headers.cookie = forwarded;
        const res = makeRes();
        const done = proxyHttpRequest(tunnel, STREAM_ID, req as never, res as never);
        const header = decodeFrame(send.mock.calls[0]?.[0] as Buffer).header;
        if (header.type !== "httpReq") throw new Error("Expected an HTTP tunnel request");
        expect(header.headers.cookie).toBe(preserved);

        const handler = streams.get(STREAM_ID);
        const scoped = "upstream=1; Path=/; dOmAiN = app.example.test";
        const hostOnly = "app=2; Expires=Wed, 21 Oct 2037 07:28:00 GMT; Path=/";
        handler?.onFrame(
          frame({
            type: "httpResHead",
            status: 200,
            headers: {
              "Set-Cookie": `${scoped}, ${hostOnly}`,
            },
          }),
          Buffer.alloc(0),
        );
        handler?.onFrame(frame({ type: "httpResEnd" }), Buffer.alloc(0));
        await done;
        expect(res.writeHead).toHaveBeenCalledWith(200, {
          "cache-control": "no-store",
          "set-cookie": enabled ? [hostOnly] : `${scoped}, ${hostOnly}`,
        });
      },
    );

    it("504s when the runtime never sends any response frame (first-byte timeout)", async () => {
      const { tunnel, streams } = makeTunnel();
      const req = makeReq();
      const res = makeRes();

      const p = proxyHttpRequest(tunnel, STREAM_ID, req as never, res as never);
      expect(streams.has(STREAM_ID)).toBe(true);

      await vi.advanceTimersByTimeAsync(30_000);
      await p;

      expect(res.writeHead).toHaveBeenCalledWith(504, expect.anything());
      expect(res.end).toHaveBeenCalled();
      expect(streams.has(STREAM_ID)).toBe(false);
    });

    it("ends the response when the body stalls after the head (idle timeout)", async () => {
      const { tunnel, streams } = makeTunnel();
      const req = makeReq();
      const res = makeRes();

      const p = proxyHttpRequest(tunnel, STREAM_ID, req as never, res as never);
      const handler = streams.get(STREAM_ID);
      expect(handler).toBeDefined();

      // Head arrives, then one body chunk, then the upstream goes silent.
      handler?.onFrame(frame({ type: "httpResHead", status: 200, headers: {} }), Buffer.alloc(0));
      handler?.onFrame(frame({ type: "httpResBody" }), Buffer.from("partial"));
      expect(res.writeHead).toHaveBeenCalledWith(200, expect.anything());

      // Less than the idle window: still open.
      await vi.advanceTimersByTimeAsync(29_000);
      expect(res.end).not.toHaveBeenCalled();

      // Cross the idle window → response is ended (truncated) rather than hanging.
      await vi.advanceTimersByTimeAsync(2_000);
      await p;
      expect(res.end).toHaveBeenCalled();
      expect(streams.has(STREAM_ID)).toBe(false);
    });

    it("completes normally on head → body → end without any timeout firing", async () => {
      const { tunnel, streams } = makeTunnel();
      const req = makeReq();
      const res = makeRes();

      const p = proxyHttpRequest(tunnel, STREAM_ID, req as never, res as never);
      const handler = streams.get(STREAM_ID);

      handler?.onFrame(frame({ type: "httpResHead", status: 200, headers: {} }), Buffer.alloc(0));
      handler?.onFrame(frame({ type: "httpResBody" }), Buffer.from("hello"));
      handler?.onFrame(frame({ type: "httpResEnd" }), Buffer.alloc(0));
      await p;

      expect(res.write).toHaveBeenCalledWith(Buffer.from("hello"));
      expect(res.end).toHaveBeenCalled();
      // No 504 — the request did not time out.
      expect(res.writeHead).toHaveBeenCalledWith(200, expect.anything());
      expect(res.writeHead).not.toHaveBeenCalledWith(504, expect.anything());
    });

    it("502s when the runtime reports an upstream error before the head", async () => {
      const { tunnel, streams } = makeTunnel();
      const req = makeReq();
      const res = makeRes();

      const p = proxyHttpRequest(tunnel, STREAM_ID, req as never, res as never);
      const handler = streams.get(STREAM_ID);
      handler?.onFrame(
        frame({ type: "httpError", message: "connection refused" }),
        Buffer.alloc(0),
      );
      await p;

      expect(res.writeHead).toHaveBeenCalledWith(502, expect.anything());
      expect(res.end).toHaveBeenCalledWith("Preview request failed");
    });

    it("502s when the tunnel WS closes mid-flight", async () => {
      const { tunnel, streams } = makeTunnel();
      const req = makeReq();
      const res = makeRes();

      const p = proxyHttpRequest(tunnel, STREAM_ID, req as never, res as never);
      streams.get(STREAM_ID)?.onClose();
      await p;

      expect(res.writeHead).toHaveBeenCalledWith(502, expect.anything());
      expect(res.end).toHaveBeenCalled();
    });

    it("502s immediately when the tunnel send throws", async () => {
      const { tunnel, streams, send } = makeTunnel();
      send.mockImplementation(() => {
        throw new Error("socket gone");
      });
      const req = makeReq();
      const res = makeRes();

      const p = proxyHttpRequest(tunnel, STREAM_ID, req as never, res as never);
      await p;

      expect(res.writeHead).toHaveBeenCalledWith(502, expect.anything());
      expect(res.end).toHaveBeenCalledWith("Tunnel send error");
      expect(streams.has(STREAM_ID)).toBe(false);
    });

    // Regression: Node emits req "close" right after "end" on a body-less GET —
    // i.e. on normal request completion, NOT a client disconnect. The proxy must
    // not treat that as an abort (it previously sent a spurious httpAbort, dropped
    // the stream, and left the response hanging — every preview GET hung forever).
    it("does not abort when the request completes (end→close) before any response frame", async () => {
      const { tunnel, streams, send } = makeTunnel();
      const req = makeReq();
      const res = makeRes();

      const p = proxyHttpRequest(tunnel, STREAM_ID, req as never, res as never);
      expect(streams.has(STREAM_ID)).toBe(true);

      // Simulate Node's body-less GET lifecycle: data drains, then end (which
      // legitimately sends an httpReqEnd frame), then the request stream closes —
      // all before the upstream replies.
      req.emit("end");
      req.emit("close");

      // The request lifecycle must NOT have produced an httpAbort; the stream is
      // still registered and the response is still open.
      expect(
        send.mock.calls.some(
          ([buf]) => Buffer.isBuffer(buf) && buf.toString("utf8").includes("httpAbort"),
        ),
      ).toBe(false);
      expect(streams.has(STREAM_ID)).toBe(true);
      expect(res.end).not.toHaveBeenCalled();

      // The upstream response then arrives and completes normally.
      const handler = streams.get(STREAM_ID);
      handler?.onFrame(frame({ type: "httpResHead", status: 200, headers: {} }), Buffer.alloc(0));
      handler?.onFrame(frame({ type: "httpResEnd" }), Buffer.alloc(0));
      await p;

      expect(res.writeHead).toHaveBeenCalledWith(200, expect.anything());
      expect(res.end).toHaveBeenCalled();
      expect(streams.has(STREAM_ID)).toBe(false);
    });

    it("aborts on a genuine premature client disconnect (res close before writableFinished)", async () => {
      const { tunnel, streams, send } = makeTunnel();
      const req = makeReq();
      const res = makeRes();

      const p = proxyHttpRequest(tunnel, STREAM_ID, req as never, res as never);
      expect(streams.has(STREAM_ID)).toBe(true);

      // Client drops the connection before the response finished: res "close"
      // fires while writableFinished is still false → real disconnect.
      res.emit("close");
      await p;

      expect(
        send.mock.calls.some(
          ([buf]) => Buffer.isBuffer(buf) && buf.toString("utf8").includes("httpAbort"),
        ),
      ).toBe(true);
      expect(streams.has(STREAM_ID)).toBe(false);
    });
  });
});

describe("proxyWsStream", () => {
  class BrowserSocket extends EventEmitter {
    readyState: number = WebSocket.OPEN;
    bufferedAmount = 0;
    readonly sent: (Buffer | string)[] = [];
    send(data: Buffer | string): void {
      this.sent.push(data);
    }
    close(code?: number, reason?: string): void {
      if (this.readyState === WebSocket.CLOSED) return;
      this.readyState = WebSocket.CLOSED;
      this.emit("close", code ?? 1005, Buffer.from(reason ?? ""));
    }
  }

  const upgradeReq = { url: "/ws", headers: {} } as never;

  function streamFrames(socket: PreviewTestSocket) {
    return socket.sent.map((buf) => decodeFrame(buf));
  }

  function openStream(cookie?: string) {
    const registry = createTunnelRegistry();
    const socket = new PreviewTestSocket();
    const tunnel = registry.registerTunnel("tunnel-1", "1", "dev-server", socket.ws());
    const browser = new BrowserSocket();
    const done = proxyWsStream(
      tunnel,
      cookie ? ({ url: "/ws", headers: { cookie } } as never) : upgradeReq,
      browser as never,
    );
    const open = streamFrames(socket).find((f) => f.header.type === "wsOpen");
    if (!open) throw new Error("wsOpen not sent");
    return { registry, socket, browser, done, id: open.header.id };
  }

  it.each([false, true])(
    "filters instance auth cookies on tunnel WS (enabled=%s)",
    async (enabled) => {
      const { forwarded, preserved } = previewCookieConfig(enabled);
      const { registry, socket, browser, done, id } = openStream(forwarded);
      try {
        const open = streamFrames(socket).find((f) => f.header.type === "wsOpen");
        expect(open?.header.type === "wsOpen" ? open.header.headers.cookie : null).toBe(preserved);
        socket.receive({ type: "wsOpenAck", id });
        await done;
      } finally {
        browser.close();
        registry.resetTunnelRegistryForTests();
      }
    },
  );

  it("forwards browser frames sent before wsOpenAck once the ack arrives, in order", async () => {
    const { registry, socket, browser, done, id } = openStream();
    try {
      // A preview app subscribing from its onopen handler: frames arrive before the ack.
      browser.emit("message", Buffer.from("subscribe"), false);
      browser.emit("message", Buffer.from([1, 2, 3]), true);
      socket.receive({ type: "wsOpenAck", id });
      await done;
      browser.emit("message", Buffer.from("after"), false);

      const data = streamFrames(socket).filter((f) => f.header.type === "wsData");
      expect(
        data.map((f) => [f.payload.toString("hex"), (f.header as { binary: boolean }).binary]),
      ).toEqual([
        [Buffer.from("subscribe").toString("hex"), false],
        ["010203", true],
        [Buffer.from("after").toString("hex"), false],
      ]);
    } finally {
      registry.resetTunnelRegistryForTests();
    }
  });

  it("forwards the browser's close code and reason as the stream's only close", async () => {
    const { registry, socket, browser, done, id } = openStream();
    try {
      socket.receive({ type: "wsOpenAck", id });
      await done;
      browser.close(4001, "bye");

      const closes = streamFrames(socket).filter(
        (f) => f.header.type === "wsClose" && f.header.id === id,
      );
      expect(closes.map((f) => f.header)).toEqual([
        { type: "wsClose", id, code: 4001, reason: "bye" },
      ]);
    } finally {
      registry.resetTunnelRegistryForTests();
    }
  });

  it("forwards a browser close that arrives before wsOpenAck and stops waiting for the ack", async () => {
    const { registry, socket, browser, done, id } = openStream();
    try {
      browser.close(4002, "early");
      await done;

      const closes = streamFrames(socket).filter(
        (f) => f.header.type === "wsClose" && f.header.id === id,
      );
      expect(closes.map((f) => f.header)).toEqual([
        { type: "wsClose", id, code: 4002, reason: "early" },
      ]);
    } finally {
      registry.resetTunnelRegistryForTests();
    }
  });
});
