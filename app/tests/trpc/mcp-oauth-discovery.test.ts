import { describe, expect, it, vi } from "vitest";
import {
  discoverServerOAuth,
  resolveOAuthScope,
  resolveResourceUrl,
} from "@/server/mcp/oauth-discovery";

const ORIGIN = "https://mb.tf1.photo-test.link";
const SERVER_URL = `${ORIGIN}/api/metabase-mcp`;

type JsonValue = string | string[] | boolean;

/** Build a mock fetch from a url→response map. Unmapped urls 404. */
function mockFetch(
  routes: Record<string, { status?: number; json?: Record<string, JsonValue>; html?: string }>,
) {
  const calls: string[] = [];
  const impl = ((input: string | URL) => {
    const url = typeof input === "string" ? input : input.href;
    calls.push(url);
    const route = routes[url];
    if (!route) {
      return Promise.resolve(new Response("not found", { status: 404 }));
    }
    const status = route.status ?? 200;
    if (route.html !== undefined) {
      return Promise.resolve(
        new Response(route.html, { status, headers: { "content-type": "text/html" } }),
      );
    }
    return Promise.resolve(
      new Response(JSON.stringify(route.json ?? {}), {
        status,
        headers: { "content-type": "application/json" },
      }),
    );
  }) as typeof fetch;
  return { impl, calls };
}

// PRM advertises only the resource-specific agent scopes (NOT mb:full).
const PRM_SCOPES = ["agent:query", "agent:search", "agent:sql:execute"];
// AS metadata advertises the same scopes PLUS the AS-wide `mb:full`.
const AS_SCOPES = [...PRM_SCOPES, "mb:full"];

const AS_METADATA = {
  issuer: ORIGIN,
  authorization_endpoint: `${ORIGIN}/oauth/authorize`,
  token_endpoint: `${ORIGIN}/oauth/token`,
  registration_endpoint: `${ORIGIN}/oauth/register`,
  response_types_supported: ["code"],
  scopes_supported: AS_SCOPES,
  grant_types_supported: ["authorization_code", "refresh_token"],
  code_challenge_methods_supported: ["S256"],
};

const PRM_URL = `${ORIGIN}/.well-known/oauth-protected-resource/api/metabase-mcp`;
const AS_URL = `${ORIGIN}/.well-known/oauth-authorization-server`;

describe("discoverServerOAuth", () => {
  it("resolves a path-based server via RFC 9728 PRM + RFC 8414 AS metadata at origin root", async () => {
    const { impl, calls } = mockFetch({
      [PRM_URL]: {
        json: {
          resource: SERVER_URL,
          authorization_servers: [ORIGIN],
          scopes_supported: PRM_SCOPES,
        },
      },
      [AS_URL]: { json: AS_METADATA },
    });

    const { authorizationServerUrl, metadata, resourceMetadata } = await discoverServerOAuth(
      SERVER_URL,
      impl,
    );

    expect(authorizationServerUrl).toBe(ORIGIN);
    expect(metadata.authorization_endpoint).toBe(`${ORIGIN}/oauth/authorize`);
    expect(metadata.token_endpoint).toBe(`${ORIGIN}/oauth/token`);
    expect(metadata.registration_endpoint).toBe(`${ORIGIN}/oauth/register`);
    expect(resourceMetadata?.scopes_supported).toEqual(PRM_SCOPES);

    // Must NOT have queried the full-path well-known that 401'd in the original bug.
    expect(calls).not.toContain(`${SERVER_URL}/.well-known/openid-configuration`);
    expect(calls).not.toContain(`${SERVER_URL}/.well-known/oauth-authorization-server`);
  });

  it("falls back to treating the server origin as the AS when PRM is absent", async () => {
    const { impl } = mockFetch({
      // No protected-resource metadata served.
      [AS_URL]: { json: AS_METADATA },
    });

    const { authorizationServerUrl, metadata, resourceMetadata } = await discoverServerOAuth(
      SERVER_URL,
      impl,
    );
    expect(authorizationServerUrl).toBe(`${ORIGIN}/`);
    expect(metadata.token_endpoint).toBe(`${ORIGIN}/oauth/token`);
    expect(resourceMetadata).toBeUndefined();
  });

  it("ignores 200 HTML responses (SPA) and continues discovery", async () => {
    const { impl } = mockFetch({
      [PRM_URL]: { html: "<!doctype html><html><body>Metabase</body></html>" },
      [`${ORIGIN}/.well-known/oauth-protected-resource`]: {
        html: "<!doctype html><html><body>Metabase</body></html>",
      },
      [AS_URL]: { json: AS_METADATA },
    });

    const { metadata } = await discoverServerOAuth(SERVER_URL, impl);
    expect(metadata.token_endpoint).toBe(`${ORIGIN}/oauth/token`);
  });

  it("throws when no metadata can be discovered", async () => {
    const { impl } = mockFetch({});
    await expect(discoverServerOAuth(SERVER_URL, impl)).rejects.toThrow(
      /Could not discover OAuth metadata/,
    );
  });

  it("rejects an authorization server on a different origin (SSRF guard)", async () => {
    const { impl } = mockFetch({
      [PRM_URL]: {
        json: { resource: SERVER_URL, authorization_servers: ["https://evil.internal"] },
      },
    });
    await expect(discoverServerOAuth(SERVER_URL, impl)).rejects.toThrow(
      /does not match server origin/,
    );
  });

  it("rejects an endpoint on a different origin (SSRF guard)", async () => {
    const { impl } = mockFetch({
      [PRM_URL]: { json: { resource: SERVER_URL, authorization_servers: [ORIGIN] } },
      [AS_URL]: {
        json: {
          issuer: ORIGIN,
          authorization_endpoint: "https://evil.internal/authorize",
          token_endpoint: `${ORIGIN}/oauth/token`,
          response_types_supported: ["code"],
        },
      },
    });
    await expect(discoverServerOAuth(SERVER_URL, impl)).rejects.toThrow(
      /does not match server origin/,
    );
  });
});

describe("resolveOAuthScope (SEP-835)", () => {
  const prm = { resource: SERVER_URL, scopes_supported: PRM_SCOPES };

  it("prefers PRM scopes over the AS-wide list — excludes mb:full", () => {
    const scope = resolveOAuthScope(null, prm);
    expect(scope).toBe(PRM_SCOPES.join(" "));
    expect(scope).not.toContain("mb:full");
  });

  it("uses user-configured scopes when set (overrides PRM)", () => {
    expect(resolveOAuthScope("agent:query agent:custom", prm)).toBe("agent:query agent:custom");
  });

  it("falls back to PRM scopes when configured scopes are blank", () => {
    expect(resolveOAuthScope("   ", prm)).toBe(PRM_SCOPES.join(" "));
  });

  it("passes through offline_access when the resource advertises it", () => {
    const withOffline = {
      resource: SERVER_URL,
      scopes_supported: [...PRM_SCOPES, "offline_access"],
    };
    expect(resolveOAuthScope(null, withOffline)).toContain("offline_access");
  });

  it("returns undefined when there is nothing to request", () => {
    expect(resolveOAuthScope(null, undefined)).toBeUndefined();
    expect(resolveOAuthScope("", { resource: SERVER_URL })).toBeUndefined();
  });
});

describe("resolveResourceUrl", () => {
  it("prefers the PRM-advertised canonical resource", () => {
    const url = resolveResourceUrl(SERVER_URL, {
      resource: SERVER_URL,
      scopes_supported: PRM_SCOPES,
    });
    expect(url.href).toBe(SERVER_URL);
  });

  it("derives the resource from the server URL when PRM is absent", () => {
    const url = resolveResourceUrl(SERVER_URL, undefined);
    expect(url.href).toBe(SERVER_URL);
  });

  it("strips a trailing slash in the PRM-absent fallback", () => {
    const url = resolveResourceUrl(`${SERVER_URL}/`, undefined);
    expect(url.href).toBe(SERVER_URL);
  });

  it("rejects a cross-origin PRM resource (SSRF guard)", () => {
    expect(() => resolveResourceUrl(SERVER_URL, { resource: "https://evil.internal/api" })).toThrow(
      /does not match server origin/,
    );
  });
});

describe("mcpOAuthFetch", () => {
  it("uses a body-inclusive publicFetch deadline and preserves caller options", async () => {
    const network = await import("@/server/network/public-fetch");
    const { mcpOAuthFetch, MCP_OAUTH_HTTP_TIMEOUT_MS } = await import("@/server/mcp/oauth-http");
    const response = new Response("ok");
    const fetch = vi.spyOn(network, "publicFetch").mockResolvedValue(response);
    const signal = new AbortController().signal;
    const init = { method: "POST", signal };
    try {
      expect(await mcpOAuthFetch(SERVER_URL, init)).toBe(response);
      expect(fetch).toHaveBeenCalledWith(SERVER_URL, init, {
        totalDeadlineMs: MCP_OAUTH_HTTP_TIMEOUT_MS,
      });
      fetch.mockRejectedValue(new Error("Upstream request aborted"));
      await expect(mcpOAuthFetch(SERVER_URL)).rejects.toThrow("MCP OAuth HTTP request failed");
    } finally {
      fetch.mockRestore();
    }
  });
});
