import { must } from "../helpers/assert";
import { describe, expect, it, vi, beforeEach } from "vitest";
import { createServer } from "node:http";
import { once } from "node:events";
import { isPrivateOrReservedIp } from "@/server/network/public-address";
import { postPinnedWebhook, resolveWebhookAddress } from "@/server/network/webhook-transport";
import {
  validateOutgoingWebhookUrl,
  isValidOutgoingWebhookAuthPair,
} from "@/server/integrations/outgoing-webhook/destination";
import { classifyWebhookResponse } from "@/server/integrations/outgoing-webhook/provider";

interface LookupAddress {
  address: string;
  family: number;
}
const mockLookup = vi.fn<(host: string, opts: { all: true }) => Promise<LookupAddress[]>>();
vi.mock("node:dns/promises", () => ({
  lookup: (host: string, opts: { all: true }) => mockLookup(host, opts),
}));

interface MockFetchResponse {
  status: number;
  body: ReadableStream<Uint8Array> | null;
  headers: Headers;
}
const mockFetch = vi.fn<(url: URL, init: RequestInit) => Promise<MockFetchResponse>>();
vi.mock("undici", async () => {
  const actual = await vi.importActual<typeof import("undici")>("undici");
  return {
    ...actual,
    fetch: (url: URL, init: RequestInit) => mockFetch(url, init),
    Agent: actual.Agent,
  };
});

beforeEach(() => {
  mockLookup.mockReset();
  mockFetch.mockReset();
});

describe("isPrivateOrReservedIp", () => {
  it.each([
    ["10.0.0.1"],
    ["127.0.0.1"],
    ["169.254.169.254"], // cloud metadata
    ["172.16.0.1"],
    ["192.168.0.1"],
    ["100.64.0.1"],
    ["0.0.0.0"],
    ["198.18.0.1"], // benchmarking
    ["224.0.0.1"], // multicast
    ["255.255.255.255"],
  ])("flags private/reserved IPv4 %s", (ip) => {
    expect(isPrivateOrReservedIp(ip)).toBe(true);
  });

  it.each([["8.8.8.8"], ["1.1.1.1"], ["93.184.216.34"]])("does not flag public IPv4 %s", (ip) => {
    expect(isPrivateOrReservedIp(ip)).toBe(false);
  });

  it.each([["::1"], ["::"], ["fe80::1"], ["fc00::1"], ["fd12::1"], ["ff02::1"]])(
    "flags private/reserved IPv6 %s",
    (ip) => {
      expect(isPrivateOrReservedIp(ip)).toBe(true);
    },
  );

  it("does not flag a public IPv6 address", () => {
    expect(isPrivateOrReservedIp("2001:4860:4860::8888")).toBe(false);
  });

  it("treats an unparseable string as unsafe", () => {
    expect(isPrivateOrReservedIp("not-an-ip")).toBe(true);
  });

  // `new URL(...)` canonicalizes an IPv4-mapped IPv6 literal into pure hex
  // groups (e.g. `::ffff:169.254.169.254` → `::ffff:a9fe:a9fe`) before this
  // guard sees it. `isPrivateV6` now decodes the hex-group form back to the
  // embedded v4 (169.254.169.254) and flags it, so the mapped metadata address
  // is correctly rejected at fire time.
  it("flags a v4-mapped IPv6 metadata address in canonical hex form", () => {
    expect(isPrivateOrReservedIp("::ffff:a9fe:a9fe")).toBe(true);
  });
});

describe("outgoing webhook destination and pinned delivery", () => {
  const body = JSON.stringify({ event: "result", seq: 7, result: { summary: "done" } });
  it.each(["ftp://example.com/hook", "https://user:secret@example.com/hook"])(
    "rejects invalid URL %s before DNS without echoing credentials",
    async (url) => {
      const delivery = validateOutgoingWebhookUrl(url);
      await expect(delivery).rejects.toMatchObject({ code: "ssrf_refused" });
      await expect(delivery).rejects.not.toThrow("secret");
      expect(mockLookup).not.toHaveBeenCalled();
      expect(mockFetch).not.toHaveBeenCalled();
    },
  );
  it.each([
    [{ address: "10.0.0.5", family: 4 }],
    [
      { address: "8.8.8.8", family: 4 },
      { address: "127.0.0.1", family: 4 },
    ],
  ])("rejects every private DNS answer before dispatch: %j", async (...answers) => {
    mockLookup.mockResolvedValue(answers);
    await expect(validateOutgoingWebhookUrl("https://public.example/hook")).rejects.toMatchObject({
      code: "ssrf_refused",
    });
    expect(mockFetch).not.toHaveBeenCalled();
  });
  it("posts to a public resolved address with pinned lookup and exact body and authentication", async () => {
    mockLookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    mockFetch.mockResolvedValue({ status: 200, body: null, headers: new Headers() });
    const { url, address } = await validateOutgoingWebhookUrl("http://public.example/hook");
    const headers = {
      "content-type": "application/json",
      "X-Secret": "abc123",
      "Idempotency-Key": "delivery-1",
    };
    await expect(
      postPinnedWebhook({
        url,
        address,
        headers,
        body,
        signal: AbortSignal.timeout(1000),
        sensitive: true,
      }),
    ).resolves.toEqual({ status: 200, retryAfter: null });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [urlArg, initArg] = must(mockFetch.mock.calls[0], "webhook request");
    expect(urlArg.href).toBe(url.href);
    expect(initArg).toMatchObject({ method: "POST", redirect: "manual", body, headers });
    expect(initArg).toHaveProperty("dispatcher");
  });
  it("omits optional authentication and preserves the outgoing payload", async () => {
    mockFetch.mockResolvedValue({ status: 204, body: null, headers: new Headers() });
    await postPinnedWebhook({
      url: new URL("http://public.example/hook"),
      address: { address: "93.184.216.34", family: 4 },
      headers: { "content-type": "application/json", "Idempotency-Key": "delivery-1" },
      body,
      signal: AbortSignal.timeout(1000),
    });
    expect(
      Object.keys(must(must(mockFetch.mock.calls[0], "webhook request")[1].headers, "headers")),
    ).toEqual(["content-type", "Idempotency-Key"]);
  });
  it.each([401, 403, 408, 425, 429, 500, 504, 302])(
    "classifies HTTP %s without exposing its body or following redirects",
    async (status) => {
      mockFetch.mockResolvedValue({ status, body: null, headers: new Headers() });
      const response = await postPinnedWebhook({
        url: new URL("http://public.example/hook"),
        address: { address: "93.184.216.34", family: 4 },
        headers: {},
        body,
        signal: AbortSignal.timeout(1000),
      });
      const expected =
        status >= 500
          ? { ambiguous: true }
          : status === 429
            ? { rate_limited: true }
            : { rejected: true, code: status < 400 ? "redirect_refused" : "http_rejected" };
      expect(classifyWebhookResponse(response.status, response.retryAfter)).toEqual(expected);
      expect(mockFetch.mock.calls[0]?.[1].redirect).toBe("manual");
    },
  );
  it("refuses an empty DNS answer", async () => {
    mockLookup.mockResolvedValue([]);
    await expect(
      resolveWebhookAddress(new URL("https://nowhere.example/hook")),
    ).rejects.toMatchObject({ code: "not_sent" });
  });
  it.each([
    ["X-Secret\n", "opaque"],
    ["X-Secret", "opaque\r\nInjected: yes"],
    ["Host", "opaque"],
    ["Content-Length", "opaque"],
    ["X-Secret", null],
    [null, "opaque"],
  ])("rejects invalid auth %j", (name, value) => {
    expect(isValidOutgoingWebhookAuthPair(name, value)).toBe(false);
    expect(mockLookup).not.toHaveBeenCalled();
  });
  it("uses the actual Undici manual mode to expose a redirect response", async () => {
    const requests: string[] = [];
    const server = createServer((request, response) => {
      requests.push(request.url ?? "");
      if (request.url === "/redirect") {
        response.writeHead(302, { location: "/target" }).end();
        return;
      }
      response.writeHead(200).end("followed");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("server port missing");
      const actualUndici = await vi.importActual<typeof import("undici")>("undici");
      const response = await actualUndici.fetch(
        `http://127.0.0.1:${String(address.port)}/redirect`,
        { redirect: "manual" },
      );
      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toBe("/target");
      expect(requests).toEqual(["/redirect"]);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      });
    }
  });

  it("covers header names that the actual Undici sender rejects", async () => {
    const requests: string[] = [];
    const server = createServer((request, response) => {
      requests.push(request.url ?? "");
      response.writeHead(200).end("unexpected");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("server port missing");
      const actualUndici = await vi.importActual<typeof import("undici")>("undici");
      const endpoint = `http://127.0.0.1:${String(address.port)}/hook`;
      for (const [name, value] of [
        ["Content-Length", "999"],
        ["Transfer-Encoding", "chunked"],
        ["Expect", "100-continue"],
        ["Upgrade", "websocket"],
        ["Keep-Alive", "timeout=5"],
      ] as const) {
        await expect(
          actualUndici.fetch(endpoint, {
            method: "POST",
            headers: { [name]: value },
            body: "{}",
          }),
        ).rejects.toThrow("fetch failed");
      }
      expect(requests).toEqual([]);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      });
    }
  });
});

describe("outgoing pinned webhook transport", () => {
  it("classifies response and proven pre-byte failures without retaining raw errors", async () => {
    const { postPinnedWebhook, resolveWebhookAddress } =
      await import("@/server/network/webhook-transport");
    const { classifyWebhookResponse, webhookFailure } =
      await import("@/server/integrations/outgoing-webhook/provider");
    const url = new URL("https://public.example/hook");
    mockLookup.mockResolvedValue([{ address: "8.8.8.8", family: 4 }]);
    const address = await resolveWebhookAddress(url);
    for (const [status, header, expected] of [
      [204, null, { sent: true }],
      [302, null, { rejected: true, code: "redirect_refused" }],
      [429, "2", { rate_limited: true, retryAfterMs: 2000 }],
      [429, null, { rate_limited: true }],
      [429, "soon", { rate_limited: true }],
      [401, null, { rejected: true, code: "http_rejected" }],
      [500, null, { ambiguous: true }],
    ] as const) {
      expect(classifyWebhookResponse(status, header)).toEqual(expected);
    }
    const send = () =>
      postPinnedWebhook({
        url,
        address,
        headers: { "Content-Type": "application/json" },
        body: "{}",
        signal: AbortSignal.timeout(1000),
        sensitive: true,
      });
    for (const [code, expected] of [
      ["ECONNREFUSED", { not_sent: true, retryable: true }],
      ["UND_ERR_CONNECT_TIMEOUT", { not_sent: true, retryable: true }],
      ["ECONNRESET", { ambiguous: true }],
    ] as const) {
      mockFetch.mockRejectedValue(
        new TypeError("credential-sentinel", {
          cause: Object.assign(new Error("body-sentinel"), { code }),
        }),
      );
      try {
        await send();
        throw new Error("Expected failure");
      } catch (error) {
        expect(error).not.toHaveProperty("cause");
        expect(String(error)).not.toContain("sentinel");
        expect(webhookFailure(error instanceof Error ? error : null)).toEqual(expected);
      }
    }
    mockLookup.mockResolvedValue([
      { address: "8.8.8.8", family: 4 },
      { address: "169.254.169.254", family: 4 },
    ]);
    await expect(resolveWebhookAddress(url)).rejects.toMatchObject({ code: "ssrf_refused" });
    mockLookup.mockRejectedValue(new Error("credential-sentinel"));
    await expect(resolveWebhookAddress(url)).rejects.toMatchObject({ code: "not_sent" });
    mockFetch.mockImplementation(() => new Promise(() => undefined));
    const controller = new AbortController();
    const pending = postPinnedWebhook({
      url,
      address,
      headers: {},
      body: "{}",
      signal: controller.signal,
      sensitive: true,
    });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "ambiguous" });
  });

  it("suppresses auto-instrumented capture but exports its fixed-metadata span", async () => {
    const { context, trace } = await import("@opentelemetry/api");
    const { isTracingSuppressed } = await import("@opentelemetry/core");
    const { NodeSDK } = await import("@opentelemetry/sdk-node");
    const { InMemorySpanExporter, SimpleSpanProcessor } =
      await import("@opentelemetry/sdk-trace-base");
    const { EmbedTokenRedactingSpanProcessor } =
      await import("@/server/tracing/redact-embed-token");
    const { postPinnedWebhook } = await import("@/server/network/webhook-transport");
    const exporter = new InMemorySpanExporter();
    const sdk = new NodeSDK({
      serviceName: "outgoing-webhook-test",
      resourceDetectors: [],
      spanProcessors: [new EmbedTokenRedactingSpanProcessor(), new SimpleSpanProcessor(exporter)],
    });
    sdk.start();
    try {
      mockFetch.mockImplementation(() => {
        expect(isTracingSuppressed(context.active())).toBe(true);
        return Promise.resolve({ status: 204, body: null, headers: new Headers() });
      });
      await postPinnedWebhook({
        url: new URL("https://public.example/hook"),
        address: { address: "8.8.8.8", family: 4 },
        headers: { "X-Auth": "credential-sentinel" },
        body: "body-sentinel",
        signal: AbortSignal.timeout(1000),
        sensitive: true,
      });
      const spans = exporter.getFinishedSpans();
      expect(spans).toHaveLength(1);
      expect(spans[0]?.name).toBe("outgoing_webhook.send");
      expect(spans[0]?.attributes).toEqual({ "unc.outgoing_webhook": true });
      expect(
        JSON.stringify(
          spans.map((span) => ({
            name: span.name,
            attributes: span.attributes,
            events: span.events,
          })),
        ),
      ).not.toContain("sentinel");
    } finally {
      await sdk.shutdown();
      trace.disable();
    }
  });
});

describe("cross-module webhook E2E transport", () => {
  it("shares activation, receiver evidence and lost-ACK injection between route and scheduler copies", async () => {
    vi.stubEnv("E2E_DB", "pglite");
    vi.resetModules();
    const route = await import("@/server/network/webhook-transport");
    vi.resetModules();
    const scheduler = await import("@/server/network/webhook-transport");
    expect(route.postPinnedWebhook).not.toBe(scheduler.postPinnedWebhook);
    const url = new URL(`https://${crypto.randomUUID()}.webhook.e2e.test/result`);
    const other = new URL(`https://${crypto.randomUUID()}.webhook.e2e.test/result`);
    try {
      route.setWebhookTransportFakeForE2e(true);
      route.webhookReceiverForE2e(url, true);
      route.webhookReceiverForE2e(other);
      const address = await scheduler.resolveWebhookAddress(url);
      expect(address).toEqual({ address: "93.184.216.34", family: 4 });
      expect(mockLookup).not.toHaveBeenCalled();
      const body = JSON.stringify({ event: "result", seq: 7, result: { summary: "done" } });
      const send = () =>
        scheduler.postPinnedWebhook({
          url,
          address,
          headers: { "Idempotency-Key": "shared-result-op" },
          body,
          signal: AbortSignal.timeout(1000),
        });
      await expect(send()).rejects.toMatchObject({ code: "ambiguous" });
      expect(route.webhookReceiverForE2e(url)).toEqual({
        lost: 1,
        armed: false,
        calls: [{ body, idempotencyKey: "shared-result-op" }],
      });
      expect(scheduler.webhookReceiverForE2e(url)).toEqual(route.webhookReceiverForE2e(url));
      expect(route.webhookReceiverForE2e(other)).toEqual({ lost: 0, armed: false, calls: [] });
      await expect(send()).resolves.toEqual({ status: 200, retryAfter: null });
      expect(route.webhookReceiverForE2e(url).calls).toHaveLength(2);
      expect(mockFetch).not.toHaveBeenCalled();

      scheduler.setWebhookTransportFakeForE2e(false);
      expect(() => route.webhookReceiverForE2e(url)).toThrow("E2E-only webhook receiver");
      mockLookup.mockResolvedValue([{ address: "8.8.8.8", family: 4 }]);
      await expect(route.resolveWebhookAddress(url)).resolves.toEqual({
        address: "8.8.8.8",
        family: 4,
      });
      expect(mockLookup).toHaveBeenCalledTimes(1);

      route.setWebhookTransportFakeForE2e(true);
      vi.stubEnv("E2E_DB", "vitest");
      expect(() => {
        scheduler.setWebhookTransportFakeForE2e(true);
      }).toThrow("E2E-only webhook transport");
      expect(() => scheduler.webhookReceiverForE2e(url)).toThrow("E2E-only webhook receiver");
      await expect(scheduler.resolveWebhookAddress(url)).resolves.toEqual({
        address: "8.8.8.8",
        family: 4,
      });
      expect(mockLookup).toHaveBeenCalledTimes(2);
    } finally {
      vi.stubEnv("E2E_DB", "pglite");
      route.setWebhookTransportFakeForE2e(false);
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });
});
