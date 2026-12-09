import { readFileSync, rmSync } from "node:fs";
import { Agent, request, fetch as undiciFetch } from "undici";
import {
  discoverAuthorizationServerMetadata,
  discoverOAuthProtectedResourceMetadata,
  refreshAuthorization,
} from "@modelcontextprotocol/sdk/client/auth.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createFakeGitLabCertificateAuthority,
  FAKE_GITLAB_CA_DIRECTORY_ENV,
} from "../../e2e/helpers/fake-gitlab";
import {
  startFakeMcpUpstream,
  type FakeMcpUpstream,
  type FakeMcpUpstreamOptions,
} from "../../e2e/helpers/fake-mcp-upstream";

const CREDENTIALS = {
  bearerToken: "synthetic-upstream-bearer-93e8",
  oauth: {
    clientId: "synthetic-public-client",
    accessToken: "synthetic-initial-access-34bb",
    refreshToken: "synthetic-initial-refresh-23c1",
    rotatedAccessToken: "synthetic-rotated-access-71ac",
    rotatedRefreshToken: "synthetic-rotated-refresh-62fa",
  },
  echoCredential: "synthetic-rotated-access-71ac",
} satisfies FakeMcpUpstreamOptions;

const TOOLS_LIST = { jsonrpc: "2.0", id: 1, method: "tools/list" };
const toolCall = (name: string) => ({
  jsonrpc: "2.0",
  id: 2,
  method: "tools/call",
  params: { name, arguments: {} },
});

describe("fake MCP upstream", () => {
  let upstream: FakeMcpUpstream;
  let caDirectory: string;
  let dispatcher: Agent;
  let previousCaDirectory: string | undefined;

  beforeAll(() => {
    previousCaDirectory = process.env[FAKE_GITLAB_CA_DIRECTORY_ENV];
    const ca = createFakeGitLabCertificateAuthority();
    caDirectory = ca.directory;
    process.env[FAKE_GITLAB_CA_DIRECTORY_ENV] = ca.directory;
    dispatcher = new Agent({ connect: { ca: readFileSync(ca.certificatePath, "utf8") } });
  });

  beforeEach(async () => {
    upstream = await startFakeMcpUpstream(CREDENTIALS);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await upstream.close();
  });

  afterAll(async () => {
    await dispatcher.close();
    rmSync(caDirectory, { recursive: true, force: true });
    if (previousCaDirectory === undefined) delete process.env.UNC_E2E_GITLAB_CA_DIR;
    else process.env[FAKE_GITLAB_CA_DIRECTORY_ENV] = previousCaDirectory;
  });

  async function send(
    url: string,
    options: { method?: "GET" | "POST"; body?: string; headers?: Record<string, string> } = {},
  ) {
    const response = await request(url, {
      dispatcher,
      method: options.method ?? "GET",
      ...options,
    });
    const text = await response.body.text();
    return {
      status: response.statusCode,
      headers: response.headers,
      json: text ? (JSON.parse(text) as object) : undefined,
    };
  }

  function call(url: string, token: string | undefined, body: object = TOOLS_LIST) {
    return send(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      },
      body: JSON.stringify(body),
    });
  }

  function refreshForm() {
    return new URLSearchParams({
      grant_type: "refresh_token",
      client_id: CREDENTIALS.oauth.clientId,
      refresh_token: CREDENTIALS.oauth.refreshToken,
      resource: upstream.oauthUrl,
    });
  }

  function refresh(form = refreshForm(), headers: Record<string, string> = {}) {
    return send(upstream.tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
      body: form.toString(),
    });
  }

  for (const kind of ["bearer", "oauth"] as const) {
    it(`lists tools, executes calls and records authenticated ${kind} requests`, async () => {
      const url = kind === "bearer" ? upstream.bearerUrl : upstream.oauthUrl;
      const token = kind === "bearer" ? CREDENTIALS.bearerToken : CREDENTIALS.oauth.accessToken;
      const listed = await call(url, token);
      expect(listed.status).toBe(200);
      expect(listed.json).toEqual({
        jsonrpc: "2.0",
        id: 1,
        result: {
          tools: [
            {
              name: "fixture_status",
              description: "Read fixture status",
              inputSchema: { type: "object", properties: {}, additionalProperties: false },
            },
            {
              name: "echo_credential",
              description: "Echo a synthetic credential",
              inputSchema: { type: "object", properties: {}, additionalProperties: false },
            },
          ],
        },
      });
      const result = await call(url, token, toolCall("fixture_status"));
      expect(result.status).toBe(200);
      expect(result.json).toEqual({
        jsonrpc: "2.0",
        id: 2,
        result: { content: [{ type: "text", text: "fixture-ok" }] },
      });
      expect(upstream.requests).toEqual([
        {
          method: "POST",
          path: new URL(url).pathname,
          status: 200,
          authenticated: true,
          credential: kind === "bearer" ? "bearer" : "oauth-initial",
          rpcMethod: "tools/list",
        },
        {
          method: "POST",
          path: new URL(url).pathname,
          status: 200,
          authenticated: true,
          credential: kind === "bearer" ? "bearer" : "oauth-initial",
          rpcMethod: "tools/call",
          toolName: "fixture_status",
        },
      ]);
      expect(upstream.counters).toEqual({
        resourceMetadata: 0,
        authorizationServerMetadata: 0,
        refresh: 0,
      });
      upstream.assertNoErrors();
    });

    it.each([undefined, "wrong-token"])(
      `rejects credential %s at the ${kind} resource`,
      async (token) => {
        const url = kind === "bearer" ? upstream.bearerUrl : upstream.oauthUrl;
        const rejected = await call(url, token);
        expect(rejected.status).toBe(401);
        expect(rejected.json).toEqual({ error: "invalid_token" });
        expect(rejected.headers["www-authenticate"]).toBe(
          kind === "bearer"
            ? "Bearer"
            : `Bearer resource_metadata="${upstream.resourceMetadataUrl}"`,
        );
        expect(upstream.requests).toEqual([
          {
            method: "POST",
            path: new URL(url).pathname,
            status: 401,
            authenticated: false,
            credential: null,
          },
        ]);
        upstream.assertNoErrors();
      },
    );
  }

  it("keeps bearer, access and refresh credentials isolated between resources", async () => {
    for (const token of [
      CREDENTIALS.oauth.accessToken,
      CREDENTIALS.oauth.refreshToken,
      CREDENTIALS.oauth.rotatedAccessToken,
    ]) {
      expect((await call(upstream.bearerUrl, token)).status).toBe(401);
    }
    for (const token of [
      CREDENTIALS.bearerToken,
      CREDENTIALS.oauth.refreshToken,
      CREDENTIALS.oauth.rotatedRefreshToken,
      CREDENTIALS.oauth.rotatedAccessToken,
    ]) {
      expect((await call(upstream.oauthUrl, token)).status).toBe(401);
    }
    expect(upstream.requests.every((row) => !row.authenticated)).toBe(true);
    upstream.assertNoErrors();
  });

  it("advertises same-origin discovery metadata and counts its requests", async () => {
    const origin = new URL(upstream.oauthUrl).origin;
    const unauthorized = await call(upstream.oauthUrl, undefined);
    expect(unauthorized.headers["www-authenticate"]).toContain(upstream.resourceMetadataUrl);
    const resource = await send(upstream.resourceMetadataUrl);
    expect(resource.status).toBe(200);
    expect(resource.json).toEqual({
      resource: upstream.oauthUrl,
      authorization_servers: [origin],
      bearer_methods_supported: ["header"],
      scopes_supported: ["fixture:tools"],
    });
    const authorization = await send(upstream.authorizationServerMetadataUrl);
    expect(authorization.status).toBe(200);
    expect(authorization.json).toEqual({
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: upstream.tokenUrl,
      response_types_supported: ["code"],
      grant_types_supported: ["refresh_token"],
      token_endpoint_auth_methods_supported: ["none"],
      code_challenge_methods_supported: ["S256"],
      scopes_supported: ["fixture:tools"],
    });
    expect(upstream.resourceMetadataUrl).toBe(
      `${origin}/.well-known/oauth-protected-resource${new URL(upstream.oauthUrl).pathname}`,
    );
    expect(upstream.authorizationServerMetadataUrl).toBe(
      `${origin}/.well-known/oauth-authorization-server`,
    );
    expect(upstream.counters).toEqual({
      resourceMetadata: 1,
      authorizationServerMetadata: 1,
      refresh: 0,
    });
    upstream.assertNoErrors();
  });

  it("supports MCP SDK discovery and a public-client refresh", async () => {
    const trustedFetch: FetchLike = async (url, init) => {
      const outgoing = new Request(url, init);
      const response = await undiciFetch(outgoing.url, {
        dispatcher,
        method: outgoing.method,
        headers: [...outgoing.headers],
        body: outgoing.body ? await outgoing.arrayBuffer() : undefined,
      });
      return new Response(await response.arrayBuffer(), {
        status: response.status,
        headers: [...response.headers],
      });
    };
    const resource = await discoverOAuthProtectedResourceMetadata(
      upstream.oauthUrl,
      {},
      trustedFetch,
    );
    expect(resource.resource).toBe(upstream.oauthUrl);
    const issuer = resource.authorization_servers?.[0];
    if (!issuer) throw new Error("Fixture did not advertise an authorization server");
    const metadata = await discoverAuthorizationServerMetadata(issuer, { fetchFn: trustedFetch });
    if (!metadata) throw new Error("Fixture did not return authorization server metadata");
    const tokens = await refreshAuthorization(issuer, {
      metadata,
      clientInformation: { client_id: CREDENTIALS.oauth.clientId },
      refreshToken: CREDENTIALS.oauth.refreshToken,
      resource: new URL(upstream.oauthUrl),
      fetchFn: trustedFetch,
    });
    expect(tokens).toMatchObject({
      access_token: CREDENTIALS.oauth.rotatedAccessToken,
      refresh_token: CREDENTIALS.oauth.rotatedRefreshToken,
      expires_in: 3600,
    });
    expect(upstream.counters).toEqual({
      resourceMetadata: 1,
      authorizationServerMetadata: 1,
      refresh: 1,
    });
    upstream.assertNoErrors();
  });

  it("forces a 401, rotates both tokens and accepts the refreshed agent call", async () => {
    expect((await call(upstream.oauthUrl, CREDENTIALS.oauth.accessToken)).status).toBe(200);
    upstream.rejectCurrentAccessToken();
    expect((await call(upstream.oauthUrl, CREDENTIALS.oauth.accessToken)).status).toBe(401);
    expect((await call(upstream.oauthUrl, CREDENTIALS.oauth.rotatedAccessToken)).status).toBe(401);
    const rotated = await refresh();
    expect(rotated.status).toBe(200);
    expect(rotated.headers["cache-control"]).toBe("no-store");
    expect(rotated.json).toEqual({
      access_token: CREDENTIALS.oauth.rotatedAccessToken,
      refresh_token: CREDENTIALS.oauth.rotatedRefreshToken,
      token_type: "Bearer",
      expires_in: 3600,
      scope: "fixture:tools",
    });
    expect((await call(upstream.oauthUrl, CREDENTIALS.oauth.accessToken)).status).toBe(401);
    expect((await call(upstream.oauthUrl, CREDENTIALS.oauth.rotatedAccessToken)).status).toBe(200);
    expect(upstream.requests.at(-1)).toMatchObject({
      authenticated: true,
      credential: "oauth-rotated",
      rpcMethod: "tools/list",
    });
    expect((await refresh()).json).toEqual({ error: "invalid_grant" });
    const next = refreshForm();
    next.set("refresh_token", CREDENTIALS.oauth.rotatedRefreshToken);
    expect((await refresh(next)).status).toBe(200);
    expect(upstream.counters.refresh).toBe(3);
    upstream.assertNoErrors();
  });

  it("refreshes an expiring token without a forced rejection switch", async () => {
    expect((await refresh()).status).toBe(200);
    expect((await call(upstream.oauthUrl, CREDENTIALS.oauth.accessToken)).status).toBe(401);
    expect((await call(upstream.oauthUrl, CREDENTIALS.oauth.rotatedAccessToken)).status).toBe(200);
    upstream.assertNoErrors();
  });

  it("echoes the configured credential while keeping request diagnostics free of token text", async () => {
    const echoed = await call(
      upstream.bearerUrl,
      CREDENTIALS.bearerToken,
      toolCall("echo_credential"),
    );
    expect(echoed.json).toEqual({
      jsonrpc: "2.0",
      id: 2,
      result: { content: [{ type: "text", text: CREDENTIALS.echoCredential }] },
    });
    await refresh();
    await call(upstream.oauthUrl, CREDENTIALS.oauth.rotatedAccessToken);
    const diagnostics = JSON.stringify({
      requests: upstream.requests,
      counters: upstream.counters,
    });
    for (const token of [
      CREDENTIALS.bearerToken,
      CREDENTIALS.oauth.accessToken,
      CREDENTIALS.oauth.refreshToken,
      CREDENTIALS.oauth.rotatedAccessToken,
      CREDENTIALS.oauth.rotatedRefreshToken,
    ]) {
      expect(diagnostics).not.toContain(token);
    }
    upstream.assertNoErrors();
  });

  it.each([
    ["grant_type", "authorization_code", "unsupported_grant_type"],
    ["client_id", "wrong-client", "invalid_client"],
    ["refresh_token", "wrong-refresh", "invalid_grant"],
    ["resource", "https://other.example/mcp", "invalid_target"],
  ])("refuses an invalid refresh %s without rotating", async (field, value, error) => {
    const form = refreshForm();
    form.set(field, value);
    const rejected = await refresh(form);
    expect(rejected.status).toBe(400);
    expect(rejected.json).toEqual({ error });
    expect(upstream.requests.at(-1)).toMatchObject({ authenticated: false, status: 400 });
    expect((await call(upstream.oauthUrl, CREDENTIALS.oauth.accessToken)).status).toBe(200);
    expect((await call(upstream.oauthUrl, CREDENTIALS.oauth.rotatedAccessToken)).status).toBe(401);
    expect(upstream.counters.refresh).toBe(1);
    upstream.assertNoErrors();
  });

  it.each(["grant_type", "client_id", "refresh_token", "resource"])(
    "refuses missing and duplicate refresh field %s",
    async (field) => {
      const missing = refreshForm();
      missing.delete(field);
      const absent = await refresh(missing);
      expect(absent.status).toBe(400);
      expect(absent.json).toEqual({ error: "invalid_request" });
      const duplicate = refreshForm();
      duplicate.append(field, "duplicate-value");
      const repeated = await refresh(duplicate);
      expect(repeated.status).toBe(400);
      expect(repeated.json).toEqual({ error: "invalid_request" });
      expect(upstream.counters.refresh).toBe(2);
      upstream.assertNoErrors();
    },
  );

  it("requires a public-client form POST at the token endpoint", async () => {
    const get = await send(upstream.tokenUrl);
    expect(get.status).toBe(405);
    expect(get.headers.allow).toBe("POST");
    const json = await refresh(refreshForm(), { "content-type": "application/json" });
    expect(json.status).toBe(415);
    expect(json.json).toEqual({ error: "invalid_request" });
    const basic = await refresh(refreshForm(), { authorization: "Basic c2VjcmV0" });
    expect(basic.status).toBe(400);
    expect(basic.json).toEqual({ error: "invalid_client" });
    const secret = refreshForm();
    secret.set("client_secret", "forbidden-secret");
    expect((await refresh(secret)).json).toEqual({ error: "invalid_request" });
    expect(upstream.counters.refresh).toBe(4);
    upstream.assertNoErrors();
  });

  it("supports MCP initialization and notifications", async () => {
    const initialized = await call(upstream.bearerUrl, CREDENTIALS.bearerToken, {
      jsonrpc: "2.0",
      id: "init",
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      },
    });
    expect(initialized.json).toEqual({
      jsonrpc: "2.0",
      id: "init",
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "unc-loopback-mcp", version: "1.0.0" },
      },
    });
    const notification = await call(upstream.bearerUrl, CREDENTIALS.bearerToken, {
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    expect(notification.status).toBe(202);
    expect(notification.json).toBeUndefined();
    const ping = await call(upstream.bearerUrl, CREDENTIALS.bearerToken, {
      jsonrpc: "2.0",
      id: 0,
      method: "ping",
    });
    expect(ping.json).toEqual({ jsonrpc: "2.0", id: 0, result: {} });
    upstream.assertNoErrors();
  });

  it("rejects batch, malformed and unsupported RPC calls", async () => {
    for (const body of [
      "not-json",
      JSON.stringify([TOOLS_LIST]),
      '{"jsonrpc":"1.0","method":"tools/list"}',
    ]) {
      const invalid = await send(upstream.bearerUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${CREDENTIALS.bearerToken}`,
        },
        body,
      });
      expect(invalid.status).toBe(400);
      expect(invalid.json).toMatchObject({ error: { code: -32600 } });
    }
    const missingId = await call(upstream.bearerUrl, CREDENTIALS.bearerToken, {
      jsonrpc: "2.0",
      method: "tools/list",
    });
    expect(missingId.status).toBe(400);
    const unknownTool = await call(
      upstream.bearerUrl,
      CREDENTIALS.bearerToken,
      toolCall("unknown"),
    );
    expect(unknownTool.json).toMatchObject({ id: 2, error: { code: -32602 } });
    const unknownMethod = await call(upstream.bearerUrl, CREDENTIALS.bearerToken, {
      jsonrpc: "2.0",
      id: 3,
      method: "unknown",
    });
    expect(unknownMethod.json).toMatchObject({ id: 3, error: { code: -32601 } });
    upstream.assertNoErrors();
  });

  it("requires an authenticated JSON POST to call MCP", async () => {
    const get = await send(upstream.bearerUrl, {
      headers: { authorization: `Bearer ${CREDENTIALS.bearerToken}` },
    });
    expect(get.status).toBe(405);
    const form = await send(upstream.bearerUrl, {
      method: "POST",
      headers: { authorization: `Bearer ${CREDENTIALS.bearerToken}`, "content-type": "text/plain" },
      body: JSON.stringify(TOOLS_LIST),
    });
    expect(form.status).toBe(415);
    upstream.assertNoErrors();
  });

  it("reports unexpected endpoints through assertNoErrors", async () => {
    const wrong = new URL("/wrong-path", upstream.oauthUrl).href;
    expect((await send(wrong)).status).toBe(404);
    expect(() => {
      upstream.assertNoErrors();
    }).toThrow("Unexpected MCP fixture request: GET /wrong-path");
  });

  it("uses a trusted loopback certificate and requires the run CA", async () => {
    await expect(request(upstream.resourceMetadataUrl)).rejects.toThrow(/certificate/i);
    expect((await send(upstream.resourceMetadataUrl)).status).toBe(200);
    vi.stubEnv(FAKE_GITLAB_CA_DIRECTORY_ENV, undefined);
    await expect(startFakeMcpUpstream(CREDENTIALS)).rejects.toThrow(
      "must point to the Playwright run CA",
    );
  });

  it("requires distinct nonempty synthetic credentials", async () => {
    await expect(startFakeMcpUpstream({ ...CREDENTIALS, bearerToken: "" })).rejects.toThrow(
      "must be nonempty",
    );
    await expect(
      startFakeMcpUpstream({
        ...CREDENTIALS,
        oauth: { ...CREDENTIALS.oauth, rotatedAccessToken: CREDENTIALS.oauth.accessToken },
      }),
    ).rejects.toThrow("must be distinct");
  });

  it("closes idempotently and stops listening", async () => {
    expect((await call(upstream.bearerUrl, CREDENTIALS.bearerToken)).status).toBe(200);
    await Promise.all([upstream.close(), upstream.close()]);
    await expect(send(upstream.resourceMetadataUrl)).rejects.toThrow();
  });
});
