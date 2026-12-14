import { BlockList } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  Agent,
  Headers as UndiciHeaders,
  Response as UndiciResponse,
  fetch as undiciFetch,
} from "undici";
import { publicFetch, isPublicHttpUrl } from "@/server/network/public-fetch";
import { discoverServerOAuth } from "@/server/mcp/oauth-discovery";
import {
  exchangeAuthorization,
  refreshAuthorization,
  registerClient,
} from "@modelcontextprotocol/sdk/client/auth.js";
import { pinnedLookup } from "@/server/network/public-address";

const mockLookup = vi.hoisted(() =>
  vi.fn<(host: string, options: { all: true }) => Promise<{ address: string; family: number }[]>>(),
);
vi.mock("node:dns/promises", () => ({ lookup: mockLookup }));
vi.mock("undici", async (importOriginal) => ({
  ...(await importOriginal<typeof import("undici")>()),
  fetch: vi.fn(),
}));

beforeEach(() => {
  mockLookup.mockResolvedValue([{ address: "8.8.8.8", family: 4 }]);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(undiciFetch).mockReset();
  vi.useRealTimers();
});

function respond(body: string | ReadableStream<Uint8Array> | null, status = 200) {
  vi.mocked(undiciFetch).mockResolvedValue(new UndiciResponse(body, { status }));
}

describe("public HTTP admission", () => {
  it.each([
    "127.0.0.1",
    "127.1",
    "2130706433",
    "0x7f000001",
    "10.0.0.1",
    "172.16.0.1",
    "192.168.0.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "224.0.0.1",
    "198.51.100.1",
    "203.0.113.1",
    "[::1]",
    "[::]",
    "[fc00::1]",
    "[fe80::1]",
    "[::ffff:127.0.0.1]",
    "[0:0:0:0:0:ffff:7f00:1]",
    "[2001:db8::1]",
    "[64:ff9b::7f00:1]",
    "[2002:7f00:1::]",
  ])("rejects literal %s without a socket", async (host) => {
    await expect(publicFetch(`http://${host}/mcp`)).rejects.toThrow("allowed HTTP(S)");
    expect(undiciFetch).not.toHaveBeenCalled();
  });
  it.each(["file:///etc/passwd", "ftp://example.com", "https://user:secret@example.com"])(
    "rejects URL %s",
    (url) => {
      expect(isPublicHttpUrl(url)).toBe(false);
    },
  );
  it("rejects mixed DNS answers before sending authorization", async () => {
    mockLookup.mockResolvedValue([
      { address: "8.8.8.8", family: 4 },
      { address: "10.0.0.1", family: 4 },
    ]);
    await expect(
      publicFetch("https://provider.example/mcp", { headers: { Authorization: "secret" } }),
    ).rejects.toThrow("allowed HTTP(S)");
    expect(undiciFetch).not.toHaveBeenCalled();
  });
  it("rejects denied public literals and every DNS answer before opening a socket", async () => {
    const deniedCidrs = new BlockList();
    deniedCidrs.addSubnet("8.8.8.0", 24, "ipv4");
    await expect(publicFetch("https://8.8.8.8/proof", {}, { deniedCidrs })).rejects.toThrow(
      "allowed HTTP(S)",
    );
    await expect(
      publicFetch("https://[::ffff:808:808]/proof", {}, { deniedCidrs }),
    ).rejects.toThrow("allowed HTTP(S)");
    mockLookup.mockResolvedValue([
      { address: "1.1.1.1", family: 4 },
      { address: "8.8.8.4", family: 4 },
    ]);
    await expect(publicFetch("https://proof.example/proof", {}, { deniedCidrs })).rejects.toThrow(
      "allowed HTTP(S)",
    );
    expect(undiciFetch).not.toHaveBeenCalled();
  });
  it("pins both lookup calling conventions without another DNS query", () => {
    const callback = vi.fn();
    const pinned = pinnedLookup("8.8.8.8", 4);
    pinned("provider.example", {}, callback);
    expect(callback).toHaveBeenLastCalledWith(null, "8.8.8.8", 4);
    pinned("provider.example", { all: true }, callback);
    expect(callback).toHaveBeenLastCalledWith(null, [{ address: "8.8.8.8", family: 4 }], 4);
  });
  it("keeps hostname and TLS identity, forces manual redirects and releases completed bodies", async () => {
    respond("ok");
    const destroy = vi.spyOn(Agent.prototype, "destroy");
    const response = await publicFetch("https://provider.example/mcp", {
      redirect: "follow",
      headers: { Host: "internal.invalid" },
    });
    expect(await response.text()).toBe("ok");
    expect(undiciFetch).toHaveBeenCalledWith(
      new URL("https://provider.example/mcp"),
      expect.objectContaining({ redirect: "manual" }),
    );
    expect(vi.mocked(undiciFetch).mock.calls[0]?.[1]?.dispatcher).toBeInstanceOf(Agent);
    expect(vi.mocked(undiciFetch).mock.calls[0]?.[1]?.headers).toContainEqual([
      "host",
      "provider.example",
    ]);
    expect(destroy).toHaveBeenCalled();
  });
  it("refuses redirects and never requests their target", async () => {
    respond(null, 302);
    await expect(publicFetch("https://provider.example/mcp")).rejects.toThrow("allowed HTTP(S)");
    expect(undiciFetch).toHaveBeenCalledTimes(1);
  });
  it("keeps SSE open after headers and releases on cancellation", async () => {
    vi.useFakeTimers();
    vi.spyOn(Agent.prototype, "close").mockResolvedValue(undefined);
    const cancel = vi.fn();
    respond(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("data: hello\n\n"));
        },
        cancel,
      }),
    );
    const destroy = vi.spyOn(Agent.prototype, "destroy");
    const response = await publicFetch("https://provider.example/mcp");
    if (!response.body) throw new Error("missing stream");
    const reader = response.body.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("data: hello\n\n");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(destroy).not.toHaveBeenCalled();
    await reader.cancel();
    expect(cancel).toHaveBeenCalled();
    expect(destroy).toHaveBeenCalled();
  });
  it("releases transport after fetch failure and caller abort", async () => {
    const destroy = vi.spyOn(Agent.prototype, "destroy");
    vi.mocked(undiciFetch).mockRejectedValue(new Error("internal DNS secret"));
    await expect(publicFetch("https://provider.example")).rejects.toThrow(
      "Upstream endpoint request failed",
    );
    expect(destroy).toHaveBeenCalled();
    respond(new ReadableStream());
    const abort = new AbortController();
    const response = await publicFetch("https://provider.example", { signal: abort.signal });
    const before = destroy.mock.calls.length;
    abort.abort();
    expect(destroy.mock.calls.length).toBeGreaterThan(before);
    await expect(response.text()).rejects.toThrow("timed out or aborted");
  });
  it("bounds DNS/header admission without a lifetime deadline on response streams", async () => {
    vi.useFakeTimers();
    mockLookup.mockImplementation(() => new Promise(() => undefined));
    const result = expect(publicFetch("https://provider.example")).rejects.toThrow(
      "request failed",
    );
    await vi.advanceTimersByTimeAsync(10_001);
    await result;
    expect(undiciFetch).not.toHaveBeenCalled();
  });
});

describe("OAuth network phases", () => {
  it("uses public admission for discovery, registration, exchange and refresh", async () => {
    mockLookup.mockResolvedValue([{ address: "10.0.0.1", family: 4 }]);
    await expect(discoverServerOAuth("https://provider.example/mcp")).rejects.toThrow();
    const metadata = {
      issuer: "https://provider.example",
      authorization_endpoint: "https://provider.example/authorize",
      token_endpoint: "https://provider.example/token",
      registration_endpoint: "https://provider.example/register",
      response_types_supported: ["code"],
    };
    await expect(
      registerClient(metadata.issuer, {
        metadata,
        clientMetadata: { redirect_uris: ["https://app.example/callback"] },
        fetchFn: publicFetch,
      }),
    ).rejects.toThrow();
    await expect(
      exchangeAuthorization(metadata.issuer, {
        metadata,
        clientInformation: { client_id: "client" },
        authorizationCode: "secret",
        codeVerifier: "verifier",
        redirectUri: "https://app.example/callback",
        fetchFn: publicFetch,
      }),
    ).rejects.toThrow();
    await expect(
      refreshAuthorization(metadata.issuer, {
        metadata,
        clientInformation: { client_id: "client" },
        refreshToken: "secret",
        fetchFn: publicFetch,
      }),
    ).rejects.toThrow();
    expect(undiciFetch).not.toHaveBeenCalled();
  });
});

describe("self-hosted forge admission", () => {
  it("canonicalizes HTTPS authorities and preserves non-default ports", async () => {
    const { canonicalizeGitlabHost } = await import("@/server/integrations/gitlab-instance/host");
    expect(canonicalizeGitlabHost(" HTTPS://GitLab.Example.COM:443/ ")).toBe("gitlab.example.com");
    expect(canonicalizeGitlabHost("GitLab.Example.COM:8443")).toBe("gitlab.example.com:8443");
  });

  it("validates exact private-host rules without including values in errors", async () => {
    const { assertValidPrivateForgeHosts } =
      await import("@/server/network/private-forge-host-rules");
    expect(() => {
      assertValidPrivateForgeHosts([
        { hostname: "gitlab.corp", cidrs: ["10.0.0.0/8", "fd00::/8"] },
        { hostname: "forge.internal", cidrs: [] },
      ]);
    }).not.toThrow();
    for (const hostname of [
      "GitLab.corp",
      "*.corp",
      "gitlab.corp:8443",
      "https://gitlab.corp",
      "",
      " gitlab.corp",
      "gitlab.corp?",
      "gitlab..corp",
      "gitlab.corp.",
    ]) {
      expect(() => {
        assertValidPrivateForgeHosts([{ hostname, cidrs: [] }]);
      }, hostname).toThrow("Private GitLab host rules are invalid");
    }
    for (const cidr of ["", "10.0.0.0/33", "10.0.0.0", "::/129"]) {
      expect(() => {
        assertValidPrivateForgeHosts([{ hostname: "gitlab.corp", cidrs: [cidr] }]);
      }, cidr).toThrow("Private GitLab host rules are invalid");
    }
    const rule = { hostname: "gitlab.corp", cidrs: [] };
    expect(() => {
      assertValidPrivateForgeHosts([rule, rule]);
    }).toThrow("Private GitLab host rules are invalid");
  });

  it("checks every DNS answer and limits private admission to the operator rule", async () => {
    const { assertForgeHostAddressesAllowed, assertGitlabInstanceHostAllowed } =
      await import("@/server/network/private-forge-hosts");
    const cidrs = [{ hostname: "gitlab.corp", cidrs: ["10.0.0.0/8", "fd00::/8"] }];
    expect(() => {
      assertForgeHostAddressesAllowed("gitlab.corp", ["10.1.2.3", "fd00::1"], cidrs);
    }).not.toThrow();
    expect(() => {
      assertForgeHostAddressesAllowed("gitlab.corp", ["10.1.2.3", "8.8.8.8"], cidrs);
    }).toThrow("private_host_not_allowed");
    expect(() => {
      assertForgeHostAddressesAllowed("other.corp", ["10.1.2.3"], cidrs);
    }).toThrow("private_host_not_allowed");
    const unrestricted = [{ hostname: "gitlab.corp", cidrs: [] }];
    expect(() => {
      assertForgeHostAddressesAllowed("gitlab.corp", ["10.1.2.3", "8.8.8.8"], unrestricted);
    }).not.toThrow();
    for (const address of ["127.1.2.3", "169.254.169.254", "::1", "fe80::1", "::ffff:127.0.0.1"]) {
      expect(() => {
        assertForgeHostAddressesAllowed("gitlab.corp", [address], unrestricted);
      }, address).toThrow("private_host_not_allowed");
    }
    expect(() => {
      assertForgeHostAddressesAllowed(
        "gitlab.corp",
        ["127.0.0.1"],
        [{ hostname: "gitlab.corp", cidrs: ["127.0.0.0/8"] }],
      );
    }).not.toThrow();
    await expect(assertGitlabInstanceHostAllowed("10.1.2.3", [])).rejects.toThrow(
      "private_host_not_allowed",
    );
    await expect(
      assertGitlabInstanceHostAllowed("10.1.2.3", [
        { hostname: "10.1.2.3", cidrs: ["10.0.0.0/8"] },
      ]),
    ).resolves.toBeUndefined();
  });

  it("requires both GitLab.com environment credentials without leaking their values", async () => {
    const { readGitlabComOAuthCredentials } =
      await import("@/server/integrations/gitlab-instance/config");
    expect(readGitlabComOAuthCredentials({})).toBeNull();
    expect(
      readGitlabComOAuthCredentials({
        GITLAB_COM_OAUTH_CLIENT_ID: "id",
        GITLAB_COM_OAUTH_CLIENT_SECRET: "secret",
      }),
    ).toEqual({ clientId: "id", clientSecret: "secret" });
    expect(() =>
      readGitlabComOAuthCredentials({ GITLAB_COM_OAUTH_CLIENT_SECRET: "sensitive" }),
    ).toThrow("GITLAB_COM_OAUTH_CLIENT_ID");
    try {
      readGitlabComOAuthCredentials({ GITLAB_COM_OAUTH_CLIENT_SECRET: "sensitive" });
    } catch (error) {
      expect(String(error)).not.toContain("sensitive");
    }
  });
});

describe("bounded forge HTTP", () => {
  it("requires HTTPS before DNS or a request", async () => {
    await expect(
      publicFetch("http://provider.example/token", undefined, { httpsOnly: true }),
    ).rejects.toThrow("allowed HTTP(S)");
    expect(mockLookup).not.toHaveBeenCalled();
    expect(undiciFetch).not.toHaveBeenCalled();
  });
  it("keeps form bodies and JSON headers through the Undici path", async () => {
    respond('{"access_token":"token"}');
    const result = await publicFetch(
      "https://provider.example/token",
      {
        method: "POST",
        headers: { Accept: "application/json" },
        body: new URLSearchParams({ code: "c & d", client_secret: "secret" }),
      },
      { httpsOnly: true, maxBodyBytes: 1024, totalDeadlineMs: 1000 },
    );
    expect(await result.json()).toEqual({ access_token: "token" });
    const init = vi.mocked(undiciFetch).mock.calls[0]?.[1];
    expect(new UndiciHeaders(init?.headers).get("accept")).toBe("application/json");
    expect(new UndiciHeaders(init?.headers).get("content-type")).toContain(
      "application/x-www-form-urlencoded",
    );
    if (!(init?.body instanceof ArrayBuffer)) throw new Error("Missing form body");
    expect(new TextDecoder().decode(init.body)).toBe("code=c+%26+d&client_secret=secret");
  });
  it("aborts a stalled body after headers and destroys its socket", async () => {
    vi.useFakeTimers();
    vi.spyOn(Agent.prototype, "close").mockResolvedValue(undefined);
    const destroy = vi.spyOn(Agent.prototype, "destroy");
    const cancel = vi.fn();
    respond(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"prefix":'));
        },
        cancel,
      }),
    );
    const response = await publicFetch("https://provider.example/token", undefined, {
      totalDeadlineMs: 1000,
    });
    const rejected = expect(response.text()).rejects.toThrow("timed out or aborted");
    await vi.advanceTimersByTimeAsync(1001);
    await rejected;
    expect(cancel).toHaveBeenCalled();
    expect(destroy).toHaveBeenCalled();
  });
  it("caps streamed bodies without Content-Length and cancels the source", async () => {
    const cancel = vi.fn();
    respond(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(9));
        },
        cancel,
      }),
    );
    const response = await publicFetch("https://provider.example/token", undefined, {
      maxBodyBytes: 8,
    });
    await expect(response.arrayBuffer()).rejects.toThrow("exceeds limit");
    expect(cancel).toHaveBeenCalled();
  });
  it("shares the total deadline with DNS and headers and clears it at EOF", async () => {
    vi.useFakeTimers();
    mockLookup.mockImplementation(() => new Promise(() => undefined));
    const rejected = expect(
      publicFetch("https://provider.example", undefined, { totalDeadlineMs: 100 }),
    ).rejects.toThrow("request failed");
    await vi.advanceTimersByTimeAsync(101);
    await rejected;
    mockLookup.mockResolvedValue([{ address: "8.8.8.8", family: 4 }]);
    respond("ok");
    const response = await publicFetch("https://provider.example", undefined, {
      totalDeadlineMs: 100,
    });
    expect(await response.text()).toBe("ok");
    expect(vi.getTimerCount()).toBe(0);
  });
  it("admits only the private host and CIDRs passed by the caller", async () => {
    const privateHostAllowlist = [{ hostname: "forge.corp", cidrs: ["10.0.0.0/8"] }];
    mockLookup.mockResolvedValue([{ address: "10.1.2.3", family: 4 }]);
    respond("ok");
    expect(
      await (
        await publicFetch("https://forge.corp/token", undefined, { privateHostAllowlist })
      ).text(),
    ).toBe("ok");
    await expect(
      publicFetch("https://other.corp/token", undefined, { privateHostAllowlist }),
    ).rejects.toThrow("allowed HTTP(S)");
    mockLookup.mockResolvedValue([
      { address: "10.1.2.3", family: 4 },
      { address: "8.8.8.8", family: 4 },
    ]);
    await expect(
      publicFetch("https://forge.corp/token", undefined, { privateHostAllowlist }),
    ).rejects.toThrow("allowed HTTP(S)");
    await expect(
      publicFetch("https://127.0.0.1/token", undefined, { privateHostAllowlist }),
    ).rejects.toThrow("allowed HTTP(S)");
  });
  it("refuses a redirect with private-host permission and never requests its Location", async () => {
    respond(null, 302);
    await expect(
      publicFetch("https://10.1.2.3/token", undefined, {
        privateHostAllowlist: [{ hostname: "10.1.2.3", cidrs: ["10.0.0.0/8"] }],
      }),
    ).rejects.toThrow("allowed HTTP(S)");
    expect(undiciFetch).toHaveBeenCalledTimes(1);
  });
});

it("pins the admitted address despite a later private DNS answer", async () => {
  const addresses = await import("@/server/network/public-address");
  const pinned = vi.spyOn(addresses, "pinnedLookup");
  mockLookup.mockResolvedValueOnce([{ address: "8.8.8.8", family: 4 }]);
  vi.mocked(undiciFetch).mockImplementationOnce(() => {
    mockLookup.mockResolvedValue([{ address: "10.0.0.1", family: 4 }]);
    return Promise.resolve(new UndiciResponse("ok"));
  });
  expect(await (await publicFetch("https://forge.example/token")).text()).toBe("ok");
  expect(pinned).toHaveBeenCalledWith("8.8.8.8", 4);
  expect(mockLookup).toHaveBeenCalledTimes(1);
});
it("caps a declared large body before returning it and bounds stalled headers", async () => {
  const cancel = vi.fn();
  vi.mocked(undiciFetch).mockResolvedValueOnce(
    new UndiciResponse(new ReadableStream({ cancel }), { headers: { "content-length": "10000" } }),
  );
  await expect(
    publicFetch("https://forge.example/token", undefined, { maxBodyBytes: 8 }),
  ).rejects.toThrow("request failed");
  expect(cancel).toHaveBeenCalled();
  vi.useFakeTimers();
  vi.mocked(undiciFetch).mockImplementationOnce(() => new Promise(() => undefined));
  const pending = expect(
    publicFetch("https://forge.example/token", undefined, { totalDeadlineMs: 100 }),
  ).rejects.toThrow("request failed");
  await vi.advanceTimersByTimeAsync(101);
  await pending;
});

it("redacts a response cancellation failure", async () => {
  respond(
    new ReadableStream({
      cancel() {
        throw new Error("private provider body and secret URL");
      },
    }),
  );
  const response = await publicFetch("https://forge.example/token", undefined, {
    totalDeadlineMs: 1000,
  });
  if (!response.body) throw new Error("Missing response body");
  await expect(response.body.cancel()).rejects.toThrow("Upstream response cancellation failed");
});
