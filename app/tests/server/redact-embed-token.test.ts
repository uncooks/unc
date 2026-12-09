import { once } from "node:events";
import { getHyperDXHTTPInstrumentationConfig } from "@hyperdx/node-opentelemetry/build/src/instrumentations/http";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { NodeNextRequest, NodeNextResponse } from "next/dist/server/base-http/node";
import { ignoreLoggingIncomingRequests, logRequests } from "next/dist/server/dev/log-requests";
import nextConfig from "../../next.config";
import { GITHUB_APP_CALLBACK_PATHS } from "@/server/git/github-app/paths";
import { trace, SpanStatusCode } from "@opentelemetry/api";
import { NodeSDK } from "@opentelemetry/sdk-node";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { describe, expect, it, vi } from "vitest";
import {
  EmbedTokenRedactingSpanProcessor,
  REDACTED_BEARER,
  REDACTED_EMBED_PATH,
  REDACTED_MANIFEST_CONVERSION_PATH,
  REDACTED_CALLBACK_QUERY,
  REDACTED_TOKEN,
  installEmbedTokenRedaction,
  installEmbedTokenRedactionOnGlobalProvider,
  redactEmbedToken,
  redactTelemetryString,
} from "@/server/tracing/redact-embed-token";

/** 43 base64url characters, the shape of `randomBytes(32).toString("base64url")`. */
const TOKEN = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde";

describe("embed token redaction", () => {
  it("rewrites the embed path at the start of a path, a full URL or a span name", () => {
    expect(redactEmbedToken(`/embed/slack/result/${TOKEN}`)).toBe(REDACTED_EMBED_PATH);
    expect(redactEmbedToken(`/embed/slack/result/${TOKEN}?_rsc=1`)).toBe(
      `${REDACTED_EMBED_PATH}?_rsc=1`,
    );
    expect(redactEmbedToken(`https://unc.sh/embed/slack/result/${TOKEN}`)).toBe(
      `https://unc.sh${REDACTED_EMBED_PATH}`,
    );
    expect(redactEmbedToken(`http://127.0.0.1:3000/embed/slack/result/${TOKEN}/`)).toBe(
      `http://127.0.0.1:3000${REDACTED_EMBED_PATH}/`,
    );
    expect(redactEmbedToken(`GET /embed/slack/result/${TOKEN}`)).toBe(`GET ${REDACTED_EMBED_PATH}`);
    expect(redactEmbedToken(`RSC GET /embed/slack/result/${TOKEN}`)).toBe(
      `RSC GET ${REDACTED_EMBED_PATH}`,
    );
    expect(redactEmbedToken(REDACTED_EMBED_PATH)).toBe(REDACTED_EMBED_PATH);
  });

  it("leaves the decision API and other paths unchanged", () => {
    for (const value of [
      "/api/embed/slack/result/decision",
      "/api/embed/slack/result",
      "https://unc.sh/api/embed/slack/result/decision",
      "POST /api/embed/slack/result/decision",
      "/home",
      `/other/embed/slack/result/${TOKEN}`,
    ]) {
      expect(redactEmbedToken(value)).toBe(value);
    }
  });

  it("redacts attributes and names set at start and before end on a real provider", async () => {
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
    installEmbedTokenRedaction(provider);
    installEmbedTokenRedaction(provider);

    const tracer = provider.getTracer("test");
    const span = tracer.startSpan(`GET /embed/slack/result/${TOKEN}`, {
      attributes: {
        "http.target": `/embed/slack/result/${TOKEN}`,
        "url.full": `https://unc.sh/embed/slack/result/${TOKEN}`,
        "http.status_code": 200,
      },
    });
    span.setAttribute("url.path", `/embed/slack/result/${TOKEN}`);
    span.setAttribute("http.url", "https://unc.sh/api/embed/slack/result/decision");
    span.end();
    await provider.forceFlush();

    const [finished] = exporter.getFinishedSpans();
    expect(finished?.name).toBe(`GET ${REDACTED_EMBED_PATH}`);
    expect(finished?.attributes).toEqual({
      "http.target": REDACTED_EMBED_PATH,
      "url.full": `https://unc.sh${REDACTED_EMBED_PATH}`,
      "url.path": REDACTED_EMBED_PATH,
      "http.url": "https://unc.sh/api/embed/slack/result/decision",
      "http.status_code": 200,
    });
    expect(JSON.stringify(finished?.attributes)).not.toContain(TOKEN);
  });

  it("redacts Bearer values and token-shaped runs anywhere in a string", () => {
    expect(TOKEN).toHaveLength(43);
    expect(redactTelemetryString(`Bearer ${TOKEN}`)).toBe(REDACTED_BEARER);
    expect(redactTelemetryString(`authorization=bearer ${TOKEN}, x=1`)).toBe(
      `authorization=${REDACTED_BEARER}, x=1`,
    );
    expect(redactTelemetryString(`fetch failed for ${TOKEN}: ECONNRESET`)).toBe(
      `fetch failed for ${REDACTED_TOKEN}: ECONNRESET`,
    );
    expect(redactTelemetryString(`/other/embed/slack/result/${TOKEN}`)).toBe(
      `/other/embed/slack/result/${REDACTED_TOKEN}`,
    );
    expect(redactTelemetryString(`GET /embed/slack/result/${TOKEN}`)).toBe(
      `GET ${REDACTED_EMBED_PATH}`,
    );
    // Ids of other lengths stay: a git sha, a sha256, a ULID, a UUID, a 44-char run.
    for (const value of [
      "9d17e4e49c5ec5a21af2b9b0e2e8b33865626e42",
      "a".repeat(64),
      "01M3TJSSD2SDXZS26P0S4QQW97",
      "4f5c218c-e56f-6f2e-955d-95f5779f5b3a",
      `${TOKEN}x`,
      REDACTED_BEARER,
    ]) {
      expect(redactTelemetryString(value)).toBe(value);
    }
  });

  it("redacts HyperDX captured headers and token substrings on any span", async () => {
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
    installEmbedTokenRedaction(provider);
    const span = provider.getTracer("test").startSpan("POST", {
      attributes: { "http.target": "/api/embed/slack/result/decision" },
    });
    // HyperDX advanced network capture sets headers as string arrays from its
    // request hook, after the span started.
    span.setAttributes({
      "http.request.header.authorization": [`Bearer ${TOKEN}`],
      "http.response.header.www-authenticate": [`Bearer realm="x", token=${TOKEN}`],
      "http.request.header.accept": ["application/json"],
      "http.request.header.x-ports": [80, 443],
      "exception.message": `capability ${TOKEN} expired`,
    });
    span.end();
    await provider.forceFlush();

    const [finished] = exporter.getFinishedSpans();
    expect(finished?.attributes).toEqual({
      "http.target": "/api/embed/slack/result/decision",
      "http.request.header.authorization": [REDACTED_BEARER],
      // The Bearer rule takes the challenge's first parameter too; over-redacting is fine.
      "http.response.header.www-authenticate": [`${REDACTED_BEARER}"x", token=${REDACTED_TOKEN}`],
      "http.request.header.accept": ["application/json"],
      "http.request.header.x-ports": [80, 443],
      "exception.message": `capability ${REDACTED_TOKEN} expired`,
    });
    expect(JSON.stringify([finished?.name, finished?.attributes])).not.toContain(TOKEN);
  });

  it("keeps GitHub App manifest codes out of inbound and outbound spans", async () => {
    const code = "a1b2c3d4e5f6a7b8c9d0";
    const state = "eyJ2IjoxfQ.c2lnbmF0dXJl";
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
    installEmbedTokenRedaction(provider);
    const tracer = provider.getTracer("test");
    const inbound = tracer.startSpan(
      `GET /api/admin/github-app/manifest/callback?code=${code}&state=${state}`,
      {
        attributes: {
          "http.target": `/api/admin/github-app/manifest/callback?code=${code}&state=${state}`,
          "http.url": `https://unc.test/api/admin/github-app/manifest/callback?state=${state}&code=${code}`,
        },
      },
    );
    inbound.end();
    const outbound = tracer.startSpan("POST", {
      attributes: {
        "url.full": `https://api.github.com/app-manifests/${code}/conversions`,
        "url.path": `/app-manifests/${code}/conversions`,
      },
    });
    outbound.end();
    await provider.forceFlush();

    const [first, second] = exporter.getFinishedSpans();
    expect(first?.name).toBe(
      `GET /api/admin/github-app/manifest/callback${REDACTED_CALLBACK_QUERY}`,
    );
    expect(first?.attributes).toEqual({
      "http.target": `/api/admin/github-app/manifest/callback${REDACTED_CALLBACK_QUERY}`,
      "http.url": `https://unc.test/api/admin/github-app/manifest/callback${REDACTED_CALLBACK_QUERY}`,
    });
    expect(second?.attributes).toEqual({
      "url.full": `https://api.github.com${REDACTED_MANIFEST_CONVERSION_PATH}`,
      "url.path": REDACTED_MANIFEST_CONVERSION_PATH,
    });
    const exported = JSON.stringify(
      exporter.getFinishedSpans().map((span) => [span.name, span.attributes]),
    );
    expect(exported).not.toContain(code);
    expect(exported).not.toContain(state);
  });

  describe("GitHub App callback query under every HTTP semconv mode", () => {
    const code = "a1b2c3d4e5f6a7b8c9d0";
    const state = "eyJ2IjoxfQ.c2lnbmF0dXJl";
    const queries = [`code=${code}&state=${state}`, `state=${state}&code=${code}`];
    const paths = [
      "/api/admin/github-app/manifest/callback",
      "/api/integrations/github-app/setup",
      "/api/auth/oauth2/callback/github",
      "/api/auth/callback/github",
      "/api/auth/callback/gitlab",
      "/api/auth/callback/gitlab:instance-id",
      "/api/auth/callback/gitlab%3Ainstance-id",
    ];
    // Attribute sets the HTTP server instrumentation emits for
    // OTEL_SEMCONV_STABILITY_OPT_IN unset (old), `http` (stable) and `http/dup`.
    const modes = {
      old: (path: string, query: string) => ({
        "http.target": `${path}?${query}`,
        "http.url": `https://unc.test${path}?${query}`,
        "http.route": path,
      }),
      stable: (path: string, query: string) => ({
        "url.path": path,
        "url.query": query,
        "url.scheme": "https",
      }),
      dup: (path: string, query: string) => ({
        "http.target": `${path}?${query}`,
        "http.url": `https://unc.test${path}?${query}`,
        "url.path": path,
        "url.query": query,
      }),
    };
    const cases = paths.flatMap((path) =>
      queries.flatMap((query) =>
        Object.entries(modes).map(([mode, attributes]) => ({ mode, path, query, attributes })),
      ),
    );

    it.each(cases)("$mode $path ?$query", async ({ path, query, attributes }) => {
      const exporter = new InMemorySpanExporter();
      const provider = new BasicTracerProvider({
        spanProcessors: [new SimpleSpanProcessor(exporter)],
      });
      installEmbedTokenRedaction(provider);
      const span = provider
        .getTracer("test")
        .startSpan(`GET ${path}?${query}`, { attributes: attributes(path, query) });
      span.end();
      await provider.forceFlush();

      const [finished] = exporter.getFinishedSpans();
      expect(finished?.name).toBe(`GET ${path}${REDACTED_CALLBACK_QUERY}`);
      const exported = JSON.stringify(finished?.attributes);
      expect(exported).not.toContain(code);
      expect(exported).not.toContain(state);
      if ("url.query" in (finished?.attributes ?? {})) {
        expect(finished?.attributes["url.query"]).toBe(REDACTED_TOKEN);
      }
      if ("url.path" in (finished?.attributes ?? {})) {
        expect(finished?.attributes["url.path"]).toBe(path);
      }
    });

    it("redacts a url.query set before the path is known", async () => {
      const exporter = new InMemorySpanExporter();
      const provider = new BasicTracerProvider({
        spanProcessors: [new SimpleSpanProcessor(exporter)],
      });
      installEmbedTokenRedaction(provider);
      const span = provider
        .getTracer("test")
        .startSpan("GET", { attributes: { "url.query": queries[0] ?? "" } });
      span.setAttribute("http.route", paths[0] ?? "");
      span.end();
      await provider.forceFlush();
      expect(exporter.getFinishedSpans()[0]?.attributes["url.query"]).toBe(REDACTED_TOKEN);
    });

    it("leaves url.query on other routes alone", async () => {
      const exporter = new InMemorySpanExporter();
      const provider = new BasicTracerProvider({
        spanProcessors: [new SimpleSpanProcessor(exporter)],
      });
      installEmbedTokenRedaction(provider);
      const span = provider.getTracer("test").startSpan("GET", {
        attributes: { "url.path": "/api/auth/callbackish/github", "url.query": "page=2" },
      });
      span.end();
      await provider.forceFlush();
      expect(exporter.getFinishedSpans()[0]?.attributes["url.query"]).toBe("page=2");
    });
  });

  describe("attributes that arrive or change after start", () => {
    const finish = (
      start: Record<string, string | string[]>,
      late: Record<string, string | string[]>,
      name = "HTTP",
    ) => {
      const exporter = new InMemorySpanExporter();
      const provider = new BasicTracerProvider({
        spanProcessors: [new EmbedTokenRedactingSpanProcessor(), new SimpleSpanProcessor(exporter)],
      });
      const span = provider.getTracer("test").startSpan(name, { attributes: start });
      for (const [key, value] of Object.entries(late)) span.setAttribute(key, value);
      span.end();
      return exporter.getFinishedSpans()[0]?.attributes;
    };

    it.each(["https://unc.sh/api/hooks/github", "https://github.com/login/oauth/access_token"])(
      "drops an unchanged body once %s arrives",
      (url) => {
        expect(finish({ "http.request.body": '{"secret":"value"}' }, { "url.full": url })).toEqual({
          "url.full": url,
        });
      },
    );

    it("redacts url.query when a callback path arrives after start", () => {
      const path = GITHUB_APP_CALLBACK_PATHS[0] ?? "";
      expect(finish({ "url.query": "installation=42" }, { "url.path": path })).toEqual({
        "url.query": REDACTED_TOKEN,
        "url.path": path,
      });
    });

    it("re-redacts a string changed between start and end, and keeps an unchanged one", () => {
      expect(
        finish(
          { "http.target": "/home", "url.full": `https://unc.sh/embed/slack/result/${TOKEN}` },
          { "http.target": `/embed/slack/result/${TOKEN}` },
        ),
      ).toEqual({
        "http.target": REDACTED_EMBED_PATH,
        "url.full": `https://unc.sh${REDACTED_EMBED_PATH}`,
      });
      expect(
        finish({ "http.target": `/embed/slack/result/${TOKEN}` }, { "http.target": `/x/${TOKEN}` }),
      ).toEqual({ "http.target": `/x/${REDACTED_TOKEN}` });
      expect(finish({ note: REDACTED_BEARER }, { note: `Bearer ${TOKEN}` })).toEqual({
        note: REDACTED_BEARER,
      });
    });

    it("re-redacts an array attribute changed after start", () => {
      expect(
        finish(
          { "http.request.header.authorization": ["Basic x"] },
          { "http.request.header.authorization": [`Bearer ${TOKEN}`] },
        ),
      ).toEqual({ "http.request.header.authorization": [REDACTED_BEARER] });
    });
  });

  it("refuses a provider without the processor list it installs into", () => {
    expect(() => {
      installEmbedTokenRedaction(trace.getTracerProvider());
    }).toThrow(/span processor list/);
  });

  it("is a no-op processor outside the embed path", () => {
    const processor = new EmbedTokenRedactingSpanProcessor();
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({
      spanProcessors: [processor, new SimpleSpanProcessor(exporter)],
    });
    provider
      .getTracer("test")
      .startSpan("GET /home", { attributes: { "http.target": "/home" } })
      .end();
    expect(exporter.getFinishedSpans()[0]?.attributes).toEqual({ "http.target": "/home" });
  });

  it("installs into the provider a NodeSDK registers globally, as the HyperDX SDK does", async () => {
    process.env.OTEL_LOGS_EXPORTER = "none";
    process.env.OTEL_METRICS_EXPORTER = "none";
    const exporter = new InMemorySpanExporter();
    const sdk = new NodeSDK({
      serviceName: "redaction-test",
      spanProcessors: [new SimpleSpanProcessor(exporter)],
      instrumentations: [],
    });
    sdk.start();
    try {
      installEmbedTokenRedactionOnGlobalProvider();
      trace
        .getTracer("next.js")
        .startSpan("GET", { attributes: { "http.target": `/embed/slack/result/${TOKEN}` } })
        .end();
      // NodeSDK exports once its async resource detection settles.
      await vi.waitFor(() => {
        expect(exporter.getFinishedSpans()[0]?.attributes["http.target"]).toBe(REDACTED_EMBED_PATH);
      });
    } finally {
      await sdk.shutdown();
      trace.disable();
      delete process.env.OTEL_LOGS_EXPORTER;
      delete process.env.OTEL_METRICS_EXPORTER;
    }
  });
});

it("scrubs raw and encoded OAuth query values in every string attribute", async () => {
  const secrets = ["short-state-secret", "short-code-secret", "short-verifier-secret"];
  const raw = `https://github.com/login/oauth/authorize?client_id=public&state=${secrets[0]}&code=${secrets[1]}&code_verifier=${secrets[2]}&keep=1`;
  const encoded = encodeURIComponent(raw);
  for (const value of [
    raw,
    encoded,
    `state=${secrets[0]}&code=${secrets[1]}`,
    `https://x/?%73tate=${secrets[0]}`,
  ]) {
    const result = redactTelemetryString(value);
    for (const secret of secrets) expect(result).not.toContain(secret);
  }
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({
    spanProcessors: [new EmbedTokenRedactingSpanProcessor(), new SimpleSpanProcessor(exporter)],
  });
  provider
    .getTracer("test")
    .startSpan("POST /api/auth/link-social", {
      attributes: {
        "http.response.header.location": [raw],
        "error.message": encoded,
        "http.response.body": JSON.stringify({ url: raw }),
        "http.request.header.Cookie": "unrelated=secret",
        "http.response.header.Set-Cookie": ["unrelated=secret"],
        other: "__Secure-better-auth.state=opaque-secret",
        keep: "visible",
      },
    })
    .end();
  await provider.forceFlush();
  const attributes = exporter.getFinishedSpans()[0]?.attributes ?? {};
  expect(attributes).not.toHaveProperty("http.request.header.Cookie");
  expect(attributes).not.toHaveProperty("http.response.header.Set-Cookie");
  expect(attributes).not.toHaveProperty("http.response.body");
  expect(attributes).not.toHaveProperty("other");
  expect(attributes.keep).toBe("visible");
  for (const secret of [...secrets, "unrelated=secret", "opaque-secret"])
    expect(JSON.stringify(attributes)).not.toContain(secret);
  await provider.shutdown();
});

it("drops captured bodies on outbound forge token exchanges", async () => {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({
    spanProcessors: [new EmbedTokenRedactingSpanProcessor(), new SimpleSpanProcessor(exporter)],
  });
  for (const url of [
    "https://github.com/login/oauth/access_token",
    "https://gitlab.corp/oauth/token",
  ]) {
    provider
      .getTracer("test")
      .startSpan("POST", {
        attributes: {
          "url.full": url,
          "http.request.body": "code=exchange-secret&client_secret=client-secret",
          "http.response.body": "access_token=token-secret",
        },
      })
      .end();
  }
  await provider.forceFlush();
  const exported = JSON.stringify(exporter.getFinishedSpans().map((span) => span.attributes));
  expect(exported).not.toContain("exchange-secret");
  expect(exported).not.toContain("client-secret");
  expect(exported).not.toContain("token-secret");
  await provider.shutdown();
});

it("scrubs OAuth query credentials from exception events and status messages", async () => {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({
    spanProcessors: [new EmbedTokenRedactingSpanProcessor(), new SimpleSpanProcessor(exporter)],
  });
  const span = provider.getTracer("test").startSpan("OAuth exchange");
  const message = "https://forge.test/oauth/token?code=event-code-secret&state=event-state-secret";
  span.recordException(new Error(message));
  span.setStatus({ code: SpanStatusCode.ERROR, message });
  span.end();
  await provider.forceFlush();
  const exported = JSON.stringify(
    exporter
      .getFinishedSpans()
      .map((finished) => ({ status: finished.status, events: finished.events })),
  );
  expect(exported).not.toContain("event-code-secret");
  expect(exported).not.toContain("event-state-secret");
  await provider.shutdown();
});

describe("development callback request logging", () => {
  it.each(
    GITHUB_APP_CALLBACK_PATHS.flatMap((path) => [
      path,
      `${path}?installation_id=42&state=SYNTHETIC_SETUP_STATE`,
    ]),
  )("keeps %s out of the Next request logger", (url) => {
    const logging = nextConfig.logging;
    if (!logging) throw new Error("Expected configured development request logging");
    const socket = new Socket();
    const incoming = new IncomingMessage(socket);
    incoming.url = url;
    incoming.method = "GET";
    const request = new NodeNextRequest(incoming);
    const response = new NodeNextResponse(new ServerResponse(incoming));
    response.statusCode = 303;
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      expect(ignoreLoggingIncomingRequests(request, logging)).toBe(true);
      logRequests(
        request,
        response,
        logging,
        BigInt(0),
        BigInt(1_000_000),
        undefined,
        undefined,
        undefined,
        undefined,
      );
      expect(stdout).not.toHaveBeenCalled();
    } finally {
      stdout.mockRestore();
      socket.destroy();
    }
  });

  it("preserves the embed and generic OAuth exclusions and ordinary request logging", () => {
    const logging = nextConfig.logging;
    if (!logging) throw new Error("Expected configured development request logging");
    const socket = new Socket();
    const incoming = new IncomingMessage(socket);
    incoming.method = "GET";
    const request = new NodeNextRequest(incoming);
    const response = new NodeNextResponse(new ServerResponse(incoming));
    response.statusCode = 200;
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      for (const url of [
        "/embed/slack/result/synthetic-capability",
        "/api/auth/callback/gitlab?state=synthetic",
        "/api/auth/callback/gitlab%3Ainstance?state=synthetic",
      ]) {
        request.url = url;
        expect(ignoreLoggingIncomingRequests(request, logging)).toBe(true);
        logRequests(
          request,
          response,
          logging,
          BigInt(0),
          BigInt(1_000_000),
          undefined,
          undefined,
          undefined,
          undefined,
        );
      }
      expect(stdout).not.toHaveBeenCalled();
      for (const url of ["/home?page=2", "/api/integrations/github-app/setupish?page=2"]) {
        request.url = url;
        expect(ignoreLoggingIncomingRequests(request, logging)).toBe(false);
        logRequests(
          request,
          response,
          logging,
          BigInt(0),
          BigInt(1_000_000),
          undefined,
          undefined,
          undefined,
          undefined,
        );
        expect(stdout.mock.calls.flat().join(" ")).toContain(url);
      }
    } finally {
      stdout.mockRestore();
      socket.destroy();
    }
  });
});

it.each([
  { path: "/api/hooks/w/opaque-endpoint", status: 200 },
  { path: "/api/hooks/w/opaque-endpoint", status: 500 },
  { path: "/api/hooks/github/account", status: 202 },
  { path: "/api/hooks/slack/events", status: 400 },
  { path: "/api/auth/sign-in/email", status: 200 },
  { path: "/api/auth/sign-in/email", status: 500 },
  { path: "/api/trpc/outgoingWebhooks.create", status: 200 },
  { path: "/api/trpc/outgoingWebhooks.create", status: 500 },
  { path: "/api/trpc/loop.list,outgoingWebhooks.create?batch=1", status: 200 },
  { path: "/api/trpc/loop.list,outgoingWebhooks.create?batch=1", status: 500 },
  { path: "/mcp", status: 200, batch: false },
  { path: "/mcp", status: 500, batch: false },
  { path: "/mcp", status: 200, batch: true },
  { path: "/mcp", status: 500, batch: true },
  { path: "/ordinary", status: 200 },
])(
  "filters SDK-captured bodies for $path status=$status batch=$batch before export",
  async ({ path, status, batch }) => {
    const post = {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "post_to_channel",
        arguments: {
          channel: "11111111-1111-4111-8111-111111111111",
          text: "CONFIDENTIAL_WEBHOOK_DATA",
        },
      },
    };
    const body = JSON.stringify(
      path === "/mcp"
        ? batch
          ? [{ jsonrpc: "2.0", id: 2, method: "tools/list" }, post]
          : post
        : { customer: "Alice", diagnosis: "CONFIDENTIAL_WEBHOOK_DATA" },
    );
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({
      spanProcessors: [new EmbedTokenRedactingSpanProcessor(), new SimpleSpanProcessor(exporter)],
    });
    const request = new IncomingMessage(new Socket());
    const response = new ServerResponse(request);
    const span = provider
      .getTracer("sdk-hook-probe")
      .startSpan(path === "/mcp" ? "POST /mcp" : "POST", {
        attributes: { "url.path": path, "http.request.body.customer": "Alice" },
      });
    const capture = vi.spyOn(span, "setAttribute");
    try {
      request.url = path;
      request.headers["content-type"] = "application/json";
      // These are the actual hooks enabled by HDX_NODE_ADVANCED_NETWORK_CAPTURE.
      // No HTTP request or exporter connection is needed to exercise their stream capture.
      const hooks = getHyperDXHTTPInstrumentationConfig({});
      hooks.requestHook(span, request);
      hooks.responseHook(span, response);
      const ended = once(request, "end");
      request.push(Buffer.from(body));
      request.push(null);
      request.resume();
      await ended;
      await new Promise<void>((resolve) => setImmediate(resolve));
      response.setHeader("Content-Type", "application/json");
      response.statusCode = status;
      response.end(body);
      expect(capture).toHaveBeenCalledWith("http.request.body", body);
      expect(capture).toHaveBeenCalledWith("http.response.body", body);
      span.setAttribute("http.response.body.diagnosis", "CONFIDENTIAL_WEBHOOK_DATA");
      span.setAttribute("http.status_code", status);
      if (status >= 400) span.setStatus({ code: SpanStatusCode.ERROR, message: "request_failed" });
      span.addEvent("network.capture", { "http.request.body.customer": "Alice" });
      span.end();
      await provider.forceFlush();
      const [finished] = exporter.getFinishedSpans();
      expect(finished?.attributes["http.status_code"]).toBe(status);
      if (path === "/mcp") expect(finished?.name).toBe("POST /mcp");
      if (path === "/ordinary") {
        expect(finished?.attributes["http.request.body"]).toBe(body);
        expect(finished?.attributes["http.response.body"]).toBe(body);
      } else {
        expect(finished?.attributes).not.toHaveProperty("http.request.body");
        expect(finished?.attributes).not.toHaveProperty("http.response.body");
        expect(finished?.attributes).not.toHaveProperty("http.request.body.customer");
        expect(finished?.attributes).not.toHaveProperty("http.response.body.diagnosis");
        expect(JSON.stringify(finished?.attributes)).not.toContain("CONFIDENTIAL_WEBHOOK_DATA");
        if (path.startsWith("/api/hooks/")) {
          expect(JSON.stringify(finished?.events)).not.toContain("Alice");
          expect(JSON.stringify(finished?.attributes)).not.toContain("Alice");
        }
      }
    } finally {
      capture.mockRestore();
      request.destroy();
      response.destroy();
      await provider.shutdown();
    }
  },
);

it.each([200, 500])(
  "drops outgoing webhook and targeted MCP bodies on status %s",
  async (status) => {
    const sentinel = "credential-not-token-shaped!";
    const unrelated = JSON.stringify({
      jsonrpc: "2.0",
      method: "tools/call",
      params: { name: "read", arguments: { ref: "unc://demo/task/1" } },
    });
    const post = {
      jsonrpc: "2.0",
      method: "tools/call",
      params: { name: "post_to_channel", arguments: { text: sentinel } },
    };
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({
      spanProcessors: [new EmbedTokenRedactingSpanProcessor(), new SimpleSpanProcessor(exporter)],
    });
    const tracer = provider.getTracer("outgoing-probe");
    try {
      for (const probe of [
        { path: "/api/trpc/outgoingWebhooks.create", body: sentinel, drop: true },
        {
          path: "/api/trpc/loop.list,outgoingWebhooks.create?batch=1",
          body: sentinel,
          drop: true,
        },
        { path: "/mcp", body: JSON.stringify(post), drop: true },
        { path: "/mcp", body: JSON.stringify([JSON.parse(unrelated), post]), drop: true },
        { path: "/mcp", body: "{unparseable", drop: true },
        { path: "/mcp", body: "x".repeat(65537), drop: true },
        { path: "/mcp", body: unrelated, drop: false },
        { path: "mcp.tool.post_to_channel", body: sentinel, drop: true },
        { path: "outgoing_webhook.send", body: sentinel, drop: true },
      ]) {
        const outbound = probe.path === "outgoing_webhook.send";
        const span = tracer.startSpan(probe.path, { attributes: { "url.path": probe.path } });
        span.setAttributes({
          "http.status_code": status,
          "http.request.body": probe.body,
          "http.response.body": sentinel,
          "http.request.body.text": sentinel,
        });
        if (outbound) span.setAttribute("http.request.header.x-auth", sentinel);
        span.addEvent("capture", {
          "http.request.body.text": sentinel,
          ...(outbound ? { "http.request.header.x-auth": sentinel } : {}),
        });
        if (status >= 400)
          span.setStatus({ code: SpanStatusCode.ERROR, message: "request_failed" });
        span.end();
        await provider.forceFlush();
        const finished = exporter.getFinishedSpans().at(-1);
        if (probe.drop) {
          expect(JSON.stringify(finished?.attributes)).not.toContain(sentinel);
          expect(JSON.stringify(finished?.events)).not.toContain(sentinel);
          expect(finished?.attributes).not.toHaveProperty("http.request.body");
        } else expect(finished?.attributes["http.request.body"]).toBe(unrelated);
      }
    } finally {
      await provider.shutdown();
    }
  },
);
