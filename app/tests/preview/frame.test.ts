import { describe, expect, it, beforeEach, afterEach } from "vitest";
import {
  encodeFrame,
  decodeFrame,
  rawDataToBuffer,
  type FrameHeader,
} from "@/server/preview/frame";
import {
  isPreviewHost,
  parsePreviewHost,
  resolvePreviewBaseHost,
  buildPreviewOrigin,
  _resetPreviewBaseHostCache,
} from "@/server/preview/host";
import {
  signPreviewToken,
  verifyPreviewToken,
  signTunnelToken,
  verifyTunnelToken,
  serializePreviewCookie,
  parsePreviewCookie,
  previewCookieName,
  PREVIEW_COOKIE_NAME,
} from "@/server/preview/token";

describe("frame", () => {
  describe("frame codec", () => {
    it("round-trips httpReq without payload", () => {
      const header: FrameHeader = {
        type: "httpReq",
        id: "stream-1",
        method: "GET",
        path: "/hello",
        headers: { accept: "text/html" },
      };
      const buf = encodeFrame(header);
      const { header: h, payload } = decodeFrame(buf);
      expect(h).toEqual(header);
      expect(payload.length).toBe(0);
    });

    it("round-trips httpResBody with payload", () => {
      const header: FrameHeader = { type: "httpResBody", id: "stream-2" };
      const body = Buffer.from("Hello, World!");
      const buf = encodeFrame(header, body);
      const { header: h, payload } = decodeFrame(buf);
      expect(h).toEqual(header);
      expect(payload.equals(body)).toBe(true);
    });

    it("round-trips wsData binary payload", () => {
      const header: FrameHeader = { type: "wsData", id: "ws-1", binary: true };
      const data = Buffer.from([0x01, 0x02, 0x03, 0x04]);
      const buf = encodeFrame(header, data);
      const { header: h, payload } = decodeFrame(buf);
      expect(h).toEqual(header);
      expect(payload.equals(data)).toBe(true);
    });

    it("round-trips httpResHead (no payload)", () => {
      const header: FrameHeader = {
        type: "httpResHead",
        id: "s3",
        status: 200,
        headers: { "content-type": "application/json" },
      };
      const buf = encodeFrame(header);
      const { header: h, payload } = decodeFrame(buf);
      expect(h).toEqual(header);
      expect(payload.length).toBe(0);
    });

    it("round-trips wsClose with optional fields", () => {
      const header: FrameHeader = { type: "wsClose", id: "ws-2", code: 1001, reason: "Going away" };
      const buf = encodeFrame(header);
      const { header: h } = decodeFrame(buf);
      expect(h).toEqual(header);
    });

    it("throws on buffer too short", () => {
      expect(() => decodeFrame(Buffer.alloc(3))).toThrow("too short");
    });

    it("throws on truncated frame", () => {
      const header: FrameHeader = { type: "httpReqEnd", id: "x" };
      const encoded = encodeFrame(header);
      // Slice off last byte
      expect(() => decodeFrame(encoded.subarray(0, encoded.length - 1))).toThrow();
    });

    it("rawDataToBuffer handles Buffer", () => {
      const b = Buffer.from("abc");
      expect(rawDataToBuffer(b)).toBe(b);
    });

    it("rawDataToBuffer handles ArrayBuffer", () => {
      const ab = new ArrayBuffer(3);
      new Uint8Array(ab).set([1, 2, 3]);
      const result = rawDataToBuffer(ab);
      expect(result[0]).toBe(1);
      expect(result[2]).toBe(3);
    });

    it("rawDataToBuffer handles Buffer[]", () => {
      const parts = [Buffer.from([1, 2]), Buffer.from([3, 4])];
      const result = rawDataToBuffer(parts);
      expect(result).toEqual(Buffer.from([1, 2, 3, 4]));
    });

    it("preserves large payloads faithfully", () => {
      const header: FrameHeader = { type: "httpReqBody", id: "large" };
      const payload = Buffer.allocUnsafe(64 * 1024);
      payload.fill(0xab);
      const encoded = encodeFrame(header, payload);
      const decoded = decodeFrame(encoded);
      expect(decoded.payload.length).toBe(payload.length);
      expect(decoded.payload.equals(payload)).toBe(true);
    });

    describe("all frame types", () => {
      it("round-trips httpReqBody", () => {
        const header: FrameHeader = { type: "httpReqBody", id: "s1" };
        const buf = encodeFrame(header);
        const { header: h } = decodeFrame(buf);
        expect(h.type).toBe("httpReqBody");
        expect(h.id).toBe("s1");
      });

      it("round-trips httpReqEnd", () => {
        const header: FrameHeader = { type: "httpReqEnd", id: "s2" };
        const buf = encodeFrame(header);
        const { header: h } = decodeFrame(buf);
        expect(h.type).toBe("httpReqEnd");
      });

      it("round-trips httpAbort", () => {
        const header: FrameHeader = { type: "httpAbort", id: "s3" };
        const buf = encodeFrame(header);
        const { header: h } = decodeFrame(buf);
        expect(h.type).toBe("httpAbort");
      });

      it("round-trips httpResEnd", () => {
        const header: FrameHeader = { type: "httpResEnd", id: "s4" };
        const buf = encodeFrame(header);
        const { header: h } = decodeFrame(buf);
        expect(h.type).toBe("httpResEnd");
      });

      it("round-trips httpError", () => {
        const header: FrameHeader = { type: "httpError", id: "s5", message: "Server error" };
        const buf = encodeFrame(header);
        const { header: h } = decodeFrame(buf);
        expect(h.type).toBe("httpError");
        expect((h as { message: string }).message).toBe("Server error");
      });

      it("round-trips wsOpen with headers", () => {
        const header: FrameHeader = {
          type: "wsOpen",
          id: "ws1",
          path: "/ws",
          headers: { "sec-websocket-protocol": "custom" },
        };
        const buf = encodeFrame(header);
        const { header: h } = decodeFrame(buf);
        expect(h.type).toBe("wsOpen");
        expect((h as { path: string }).path).toBe("/ws");
      });

      it("round-trips wsOpenAck", () => {
        const header: FrameHeader = { type: "wsOpenAck", id: "ws2" };
        const buf = encodeFrame(header);
        const { header: h } = decodeFrame(buf);
        expect(h.type).toBe("wsOpenAck");
      });

      it("round-trips wsOpenErr", () => {
        const header: FrameHeader = { type: "wsOpenErr", id: "ws3", message: "Auth failed" };
        const buf = encodeFrame(header);
        const { header: h } = decodeFrame(buf);
        expect(h.type).toBe("wsOpenErr");
        expect((h as { message: string }).message).toBe("Auth failed");
      });

      it("round-trips wsData text", () => {
        const header: FrameHeader = { type: "wsData", id: "ws4", binary: false };
        const payload = Buffer.from("Hello WS");
        const buf = encodeFrame(header, payload);
        const { header: h, payload: p } = decodeFrame(buf);
        expect(h.type).toBe("wsData");
        expect(p.toString()).toBe("Hello WS");
      });

      it("round-trips wsClose without optional fields", () => {
        const header: FrameHeader = { type: "wsClose", id: "ws6" };
        const buf = encodeFrame(header);
        const { header: h } = decodeFrame(buf);
        expect(h.type).toBe("wsClose");
        expect((h as { code?: number }).code).toBeUndefined();
        expect((h as { reason?: string }).reason).toBeUndefined();
      });
    });

    describe("edge cases", () => {
      it("handles empty headers object", () => {
        const header: FrameHeader = {
          type: "httpReq",
          id: "s1",
          method: "GET",
          path: "/",
          headers: {},
        };
        const buf = encodeFrame(header);
        const { header: h } = decodeFrame(buf);
        expect((h as { headers: Record<string, string> }).headers).toEqual({});
      });

      it("handles headers with special characters", () => {
        const header: FrameHeader = {
          type: "httpReq",
          id: "s1",
          method: "POST",
          path: "/api",
          headers: {
            "content-type": "application/json; charset=utf-8",
            "x-custom": "value with spaces & symbols!",
          },
        };
        const buf = encodeFrame(header);
        const { header: h } = decodeFrame(buf);
        expect((h as { headers: Record<string, string> }).headers["content-type"]).toBe(
          "application/json; charset=utf-8",
        );
      });

      it("handles empty payload (no payload argument)", () => {
        const header: FrameHeader = { type: "httpResBody", id: "s1" };
        const buf = encodeFrame(header);
        const { payload } = decodeFrame(buf);
        expect(payload.length).toBe(0);
      });

      it("handles payload with null bytes", () => {
        const header: FrameHeader = { type: "httpResBody", id: "s1" };
        const payload = Buffer.from([0x00, 0x01, 0x02, 0x00, 0x03]);
        const buf = encodeFrame(header, payload);
        const { payload: p } = decodeFrame(buf);
        expect(p).toEqual(payload);
      });

      it("rejects frame with header length exceeding buffer", () => {
        const lenBuf = Buffer.allocUnsafe(4);
        lenBuf.writeUInt32BE(1000, 0); // claim 1000 bytes of header
        const shortData = Buffer.from("short");
        expect(() => decodeFrame(Buffer.concat([lenBuf, shortData]))).toThrow();
      });

      it("handles very long stream ID", () => {
        const longId = "s".repeat(10000);
        const header: FrameHeader = { type: "httpResBody", id: longId };
        const buf = encodeFrame(header);
        const { header: h } = decodeFrame(buf);
        expect(h.id).toBe(longId);
      });

      it("handles numeric status codes", () => {
        const header: FrameHeader = {
          type: "httpResHead",
          id: "s1",
          status: 404,
          headers: {},
        };
        const buf = encodeFrame(header);
        const { header: h } = decodeFrame(buf);
        expect((h as { status: number }).status).toBe(404);
      });

      it("handles status code 0 (edge case)", () => {
        const header: FrameHeader = {
          type: "httpResHead",
          id: "s1",
          status: 0,
          headers: {},
        };
        const buf = encodeFrame(header);
        const { header: h } = decodeFrame(buf);
        expect((h as { status: number }).status).toBe(0);
      });
    });
  });
});

describe("host", () => {
  function withEnv(vars: Record<string, string | undefined>, fn: () => void): void {
    const saved: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(vars)) {
      saved[k] = process.env[k];
      if (v === undefined) {
        Reflect.deleteProperty(process.env, k);
      } else {
        process.env[k] = v;
      }
    }
    try {
      fn();
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) Reflect.deleteProperty(process.env, k);
        else process.env[k] = v;
      }
    }
  }

  beforeEach(() => {
    _resetPreviewBaseHostCache();
  });

  afterEach(() => {
    _resetPreviewBaseHostCache();
  });

  describe("resolvePreviewBaseHost", () => {
    it("returns PREVIEW_BASE_HOST when set", () => {
      withEnv({ PREVIEW_BASE_HOST: "app.example.com" }, () => {
        expect(resolvePreviewBaseHost()).toBe("app.example.com");
      });
    });

    it("derives from UNC_PUBLIC_URL", () => {
      withEnv({ PREVIEW_BASE_HOST: undefined, UNC_PUBLIC_URL: "https://unc.example.com" }, () => {
        _resetPreviewBaseHostCache();
        expect(resolvePreviewBaseHost()).toBe("unc.example.com");
      });
    });

    it("uses the development localhost default when nothing is configured", () => {
      withEnv(
        {
          PREVIEW_BASE_HOST: undefined,
          UNC_PUBLIC_URL: undefined,
        },
        () => {
          _resetPreviewBaseHostCache();
          expect(resolvePreviewBaseHost()).toBe("localhost");
        },
      );
    });
  });

  describe("isPreviewHost", () => {
    beforeEach(() => {
      process.env.PREVIEW_BASE_HOST = "app.example.com";
      _resetPreviewBaseHostCache();
    });

    it("returns agentId for valid preview host", () => {
      expect(isPreviewHost("42.app.example.com")).toBe("42");
    });

    it("strips port before matching", () => {
      expect(isPreviewHost("42.app.example.com:3000")).toBe("42");
    });

    it("returns null for main app host", () => {
      expect(isPreviewHost("app.example.com")).toBeNull();
    });

    it("returns null for non-numeric label", () => {
      expect(isPreviewHost("abc.app.example.com")).toBeNull();
    });

    it("returns null for nested subdomain", () => {
      expect(isPreviewHost("a.42.app.example.com")).toBeNull();
    });

    it("returns null for zero agentId", () => {
      expect(isPreviewHost("0.app.example.com")).toBeNull();
    });

    it("returns null for different base host", () => {
      expect(isPreviewHost("42.other.com")).toBeNull();
    });

    it("returns null when feature is disabled", () => {
      delete process.env.PREVIEW_BASE_HOST;
      _resetPreviewBaseHostCache();
      expect(isPreviewHost("42.app.example.com")).toBeNull();
    });

    it("accepts large valid agent ids", () => {
      expect(isPreviewHost("99999.app.example.com")).toBe("99999");
    });
  });

  describe("parsePreviewHost", () => {
    beforeEach(() => {
      process.env.PREVIEW_BASE_HOST = "app.example.com";
      _resetPreviewBaseHostCache();
    });

    it("returns dev-server service for plain agentId subdomain", () => {
      const result = parsePreviewHost("42.app.example.com");
      expect(result).toEqual({ agentId: "42", service: "dev-server" });
    });

    it("returns playwright service for -playwright subdomain", () => {
      const result = parsePreviewHost("42-playwright.app.example.com");
      expect(result).toEqual({ agentId: "42", service: "playwright" });
    });

    it("strips port before matching dev-server pattern", () => {
      const result = parsePreviewHost("42.app.example.com:3000");
      expect(result).toEqual({ agentId: "42", service: "dev-server" });
    });

    it("strips port before matching playwright pattern", () => {
      const result = parsePreviewHost("42-playwright.app.example.com:8080");
      expect(result).toEqual({ agentId: "42", service: "playwright" });
    });

    it("returns null for non-numeric agentId in dev-server pattern", () => {
      expect(parsePreviewHost("abc.app.example.com")).toBeNull();
    });

    it("returns null for non-numeric agentId in playwright pattern", () => {
      expect(parsePreviewHost("abc-playwright.app.example.com")).toBeNull();
    });

    it("returns null for agentId zero in dev-server pattern", () => {
      expect(parsePreviewHost("0.app.example.com")).toBeNull();
    });

    it("returns null for agentId zero in playwright pattern", () => {
      expect(parsePreviewHost("0-playwright.app.example.com")).toBeNull();
    });

    it("returns null for nested subdomain in playwright pattern", () => {
      expect(parsePreviewHost("a.42-playwright.app.example.com")).toBeNull();
    });

    it("returns null when feature is disabled", () => {
      delete process.env.PREVIEW_BASE_HOST;
      _resetPreviewBaseHostCache();
      expect(parsePreviewHost("42-playwright.app.example.com")).toBeNull();
    });

    it("returns null for the base host itself (no subdomain)", () => {
      expect(parsePreviewHost("app.example.com")).toBeNull();
    });

    it("returns null for a different base host", () => {
      expect(parsePreviewHost("42-playwright.other.com")).toBeNull();
    });

    it("accepts large agentIds in playwright pattern", () => {
      const result = parsePreviewHost("99999-playwright.app.example.com");
      expect(result).toEqual({ agentId: "99999", service: "playwright" });
    });
  });

  describe("buildPreviewOrigin", () => {
    beforeEach(() => {
      process.env.PREVIEW_BASE_HOST = "app.example.com";
      _resetPreviewBaseHostCache();
    });

    it("builds http origin in dev (dev-server default)", () => {
      const origin = buildPreviewOrigin("42");
      expect(origin).toBe("http://42.app.example.com");
    });

    it("builds playwright subdomain for service=playwright", () => {
      const origin = buildPreviewOrigin("42", "playwright");
      expect(origin).toBe("http://42-playwright.app.example.com");
    });

    it("builds explicit dev-server subdomain", () => {
      const origin = buildPreviewOrigin("42", "dev-server");
      expect(origin).toBe("http://42.app.example.com");
    });

    it("builds https origin when UNC_PUBLIC_URL is https", () => {
      const saved = process.env.UNC_PUBLIC_URL;
      process.env.UNC_PUBLIC_URL = "https://app.example.com";
      expect(buildPreviewOrigin("42")).toBe("https://42.app.example.com");
      if (saved === undefined) delete process.env.UNC_PUBLIC_URL;
      else process.env.UNC_PUBLIC_URL = saved;
    });

    it("uses development localhost when not configured", () => {
      withEnv(
        {
          PREVIEW_BASE_HOST: undefined,
          UNC_PUBLIC_URL: undefined,
        },
        () => {
          _resetPreviewBaseHostCache();
          expect(buildPreviewOrigin("42")).toBe("http://42.localhost");
        },
      );
    });
  });
});

describe("token", () => {
  // BETTER_AUTH_SECRET is required by serverEnv(); provide a test value.
  process.env.BETTER_AUTH_SECRET = "test-better-auth-secret-at-least-32-chars!!";

  describe("preview session token", () => {
    it("round-trips successfully", async () => {
      const payload = { userId: "user-1", agentId: "42", service: "dev-server" as const };
      const token = await signPreviewToken(payload);
      const result = await verifyPreviewToken(token);
      expect(result.userId).toBe("user-1");
      expect(result.agentId).toBe("42");
    });

    it("rejects expired token", async () => {
      // Pass an already-expired epoch (jose supports number = epoch seconds)
      const expiredAt = Math.floor(Date.now() / 1000) - 10;
      const token = await signPreviewToken(
        { userId: "u", agentId: "1", service: "dev-server" },
        expiredAt,
      );
      await expect(verifyPreviewToken(token)).rejects.toThrow();
    });

    it("rejects a tunnel token as preview token", async () => {
      const tunnelToken = await signTunnelToken({
        attempt: "attempt-1",
        tunnelId: "t1",
        agentId: "1",
        service: "dev-server",
      });
      await expect(verifyPreviewToken(tunnelToken)).rejects.toThrow();
    });
  });

  describe("tunnel token", () => {
    it("round-trips successfully", async () => {
      const payload = {
        attempt: "attempt-1",
        tunnelId: "tunnel-abc",
        agentId: "99",
        service: "dev-server" as const,
      };
      const token = await signTunnelToken(payload);
      const result = await verifyTunnelToken(token);
      expect(result.tunnelId).toBe("tunnel-abc");
      expect(result.agentId).toBe("99");
    });

    it("rejects a preview token as tunnel token", async () => {
      const previewToken = await signPreviewToken({
        userId: "u",
        agentId: "1",
        service: "dev-server",
      });
      await expect(verifyTunnelToken(previewToken)).rejects.toThrow();
    });
  });

  describe("cookie helpers", () => {
    it("serializePreviewCookie produces a Set-Cookie string", async () => {
      const token = await signPreviewToken({ userId: "u", agentId: "1", service: "dev-server" });
      const cookieStr = serializePreviewCookie(token);
      expect(cookieStr).toContain(PREVIEW_COOKIE_NAME);
      expect(cookieStr).toContain("HttpOnly");
      expect(cookieStr).toContain("SameSite=Lax");
      expect(cookieStr).toContain("Path=/");
    });

    it("parsePreviewCookie extracts the token", async () => {
      const token = await signPreviewToken({ userId: "u", agentId: "1", service: "dev-server" });
      // Simulate what the browser sends back (not the Set-Cookie value)
      const cookieHeader = `${PREVIEW_COOKIE_NAME}=${token}; other=value`;
      expect(parsePreviewCookie(cookieHeader)).toBe(token);
    });

    it("parsePreviewCookie returns null when cookie absent", () => {
      expect(parsePreviewCookie("session=abc; foo=bar")).toBeNull();
    });

    it("parsePreviewCookie handles cookie at end of list", async () => {
      const token = await signPreviewToken({ userId: "u", agentId: "1", service: "dev-server" });
      const cookieHeader = `other=value; ${PREVIEW_COOKIE_NAME}=${token}`;
      expect(parsePreviewCookie(cookieHeader)).toBe(token);
    });

    it("parsePreviewCookie handles multiple cookies", async () => {
      const token = await signPreviewToken({ userId: "u", agentId: "1", service: "dev-server" });
      const cookieHeader = `a=b; ${PREVIEW_COOKIE_NAME}=${token}; c=d`;
      expect(parsePreviewCookie(cookieHeader)).toBe(token);
    });

    it("parsePreviewCookie is case-sensitive", async () => {
      const token = await signPreviewToken({ userId: "u", agentId: "1", service: "dev-server" });
      const cookieHeader = `${PREVIEW_COOKIE_NAME.toUpperCase()}=${token}`;
      expect(parsePreviewCookie(cookieHeader)).toBeNull();
    });
  });

  describe("service discriminator — playwright", () => {
    it("preview token: service=playwright round-trips through sign/verify", async () => {
      const payload = { userId: "user-pw", agentId: "42", service: "playwright" as const };
      const token = await signPreviewToken(payload);
      const result = await verifyPreviewToken(token);
      expect(result.service).toBe("playwright");
      expect(result.agentId).toBe("42");
      expect(result.userId).toBe("user-pw");
    });

    it("tunnel token: service=playwright round-trips through sign/verify", async () => {
      const payload = {
        attempt: "attempt-1",
        tunnelId: "t-pw",
        agentId: "42",
        service: "playwright" as const,
      };
      const token = await signTunnelToken(payload);
      const result = await verifyTunnelToken(token);
      expect(result.service).toBe("playwright");
      expect(result.tunnelId).toBe("t-pw");
      expect(result.agentId).toBe("42");
    });

    it("service=dev-server round-trips through preview sign/verify", async () => {
      const payload = { userId: "u", agentId: "1", service: "dev-server" as const };
      const token = await signPreviewToken(payload);
      const result = await verifyPreviewToken(token);
      expect(result.service).toBe("dev-server");
    });

    it("service=dev-server round-trips through tunnel sign/verify", async () => {
      const payload = {
        attempt: "attempt-1",
        tunnelId: "t1",
        agentId: "1",
        service: "dev-server" as const,
      };
      const token = await signTunnelToken(payload);
      const result = await verifyTunnelToken(token);
      expect(result.service).toBe("dev-server");
    });
  });

  describe("previewCookieName", () => {
    it("returns the default cookie name for dev-server", () => {
      expect(previewCookieName("dev-server")).toBe(PREVIEW_COOKIE_NAME);
    });

    it("returns a distinct cookie name for playwright", () => {
      const name = previewCookieName("playwright");
      expect(name).not.toBe(PREVIEW_COOKIE_NAME);
      expect(name).toContain("playwright");
    });

    it("playwright cookie name does not collide with dev-server cookie name", () => {
      expect(previewCookieName("playwright")).not.toBe(previewCookieName("dev-server"));
    });
  });

  describe("token audience validation", () => {
    it("tampering is detected", async () => {
      const token = await signPreviewToken({ userId: "u", agentId: "1", service: "dev-server" });
      // Tamper a character in the PAYLOAD segment (not the signature). The
      // signature is recomputed over the literal `header.payload` string, so any
      // change to the payload always invalidates it. Flipping the signature's
      // trailing base64url char is unreliable: HS256's 32-byte signature ends on
      // a char whose low bits are unused padding, so a flip there can decode to
      // the same bytes and verify successfully.
      const parts = token.split(".");
      if (parts.length !== 3) throw new Error("expected a three-segment JWT");
      const [header, payload, signature] = parts as [string, string, string];
      const flipped = payload.startsWith("A") ? `B${payload.slice(1)}` : `A${payload.slice(1)}`;
      const tampered = `${header}.${flipped}.${signature}`;
      await expect(verifyPreviewToken(tampered)).rejects.toThrow();
    });

    it("expiry is enforced — expired tunnel token", async () => {
      const expiredAt = Math.floor(Date.now() / 1000) - 1;
      const token = await signTunnelToken(
        { attempt: "attempt-1", tunnelId: "t1", agentId: "1", service: "dev-server" },
        expiredAt,
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
      await expect(verifyTunnelToken(token)).rejects.toThrow();
    });
  });
});
