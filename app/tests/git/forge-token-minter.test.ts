import { generateKeyPairSync } from "node:crypto";
import { decodeProtectedHeader, jwtVerify } from "jose";
import { describe, expect, it, vi } from "vitest";
import {
  fencedGithubAppFetch,
  ForgeProviderNotConfiguredError,
  InAppForgeTokenMinter,
  type ForgeTokenMinter,
} from "@/server/git/forge-token-minter";
import { FORGE_OAUTH_MAX_BODY_BYTES } from "@/server/auth/forge-oauth-endpoints";
import {
  GITHUB_APP_MAX_BODY_BYTES,
  GithubAppApiError,
  GithubAppNotConfiguredError,
  githubAppFetchOptions,
} from "@/server/git/github-app/client";
import type { GithubAppCredentials } from "@/server/git/github-app/config";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs1", format: "pem" });
const NOW_MS = Date.UTC(2026, 9, 18, 12, 0, 0);

const CREDENTIALS: GithubAppCredentials = {
  source: "db",
  appId: 4242,
  slug: "unc-test",
  clientId: "Iv1.test",
  clientSecret: "secret",
  privateKey: PEM,
  webhookSecret: null,
};

interface Call {
  url: string;
  init: RequestInit;
}

function tokenResponse() {
  return new Response(
    JSON.stringify({
      token: "ghs_installation",
      expires_at: "2026-10-18T13:00:00Z",
      permissions: { contents: "write" },
      repository_selection: "selected",
      repositories: [{ id: 11 }, { id: 12 }],
    }),
    { status: 201 },
  );
}

/** The full repository object GitHub returns inside an installation token response. */
function fullRepository(id: number) {
  const name = `service-${String(id).padStart(4, "0")}`;
  const repo = `https://api.github.com/repos/acme/${name}`;
  const owner = {
    login: "acme",
    id: 9001,
    node_id: "O_kgDOBexample",
    avatar_url: "https://avatars.githubusercontent.com/u/9001?v=4",
    gravatar_id: "",
    url: "https://api.github.com/users/acme",
    html_url: "https://github.com/acme",
    followers_url: "https://api.github.com/users/acme/followers",
    following_url: "https://api.github.com/users/acme/following{/other_user}",
    gists_url: "https://api.github.com/users/acme/gists{/gist_id}",
    starred_url: "https://api.github.com/users/acme/starred{/owner}{/repo}",
    subscriptions_url: "https://api.github.com/users/acme/subscriptions",
    organizations_url: "https://api.github.com/users/acme/orgs",
    repos_url: "https://api.github.com/users/acme/repos",
    events_url: "https://api.github.com/users/acme/events{/privacy}",
    received_events_url: "https://api.github.com/users/acme/received_events",
    type: "Organization",
    user_view_type: "public",
    site_admin: false,
  };
  const templated = [
    "forks",
    "keys{/key_id}",
    "collaborators{/collaborator}",
    "teams",
    "hooks",
    "issues/events{/number}",
    "events",
    "assignees{/user}",
    "branches{/branch}",
    "tags",
    "git/blobs{/sha}",
    "git/tags{/sha}",
    "git/refs{/sha}",
    "git/trees{/sha}",
    "statuses/{sha}",
    "languages",
    "stargazers",
    "contributors",
    "subscribers",
    "subscription",
    "commits{/sha}",
    "git/commits{/sha}",
    "comments{/number}",
    "issues/comments{/number}",
    "contents/{+path}",
    "compare/{base}...{head}",
    "merges",
    "{archive_format}{/ref}",
    "downloads",
    "issues{/number}",
    "pulls{/number}",
    "milestones{/number}",
    "notifications{?since,all,participating}",
    "labels{/name}",
    "releases{/id}",
    "deployments",
  ];
  return {
    id,
    node_id: `R_kgDOexample${String(id)}`,
    name,
    full_name: `acme/${name}`,
    private: true,
    owner,
    html_url: `https://github.com/acme/${name}`,
    description: "Internal service maintained by the platform team.",
    fork: false,
    url: repo,
    ...Object.fromEntries(
      templated.map((path) => [
        `${path.replace(/[{/].*$/, "").replace(/\W/g, "_") || "archive"}_url`,
        `${repo}/${path}`,
      ]),
    ),
    created_at: "2021-03-04T10:00:00Z",
    updated_at: "2026-10-01T10:00:00Z",
    pushed_at: "2026-10-17T10:00:00Z",
    git_url: `git://github.com/acme/${name}.git`,
    ssh_url: `git@github.com:acme/${name}.git`,
    clone_url: `https://github.com/acme/${name}.git`,
    svn_url: `https://github.com/acme/${name}`,
    homepage: null,
    size: 48_213,
    stargazers_count: 3,
    watchers_count: 3,
    language: "TypeScript",
    has_issues: true,
    has_projects: false,
    has_downloads: true,
    has_wiki: false,
    has_pages: false,
    has_discussions: false,
    forks_count: 0,
    mirror_url: null,
    archived: false,
    disabled: false,
    open_issues_count: 7,
    license: null,
    allow_forking: false,
    is_template: false,
    web_commit_signoff_required: false,
    topics: ["backend", "platform"],
    visibility: "private",
    forks: 0,
    open_issues: 7,
    watchers: 3,
    default_branch: "main",
  };
}

function minterWith(responses: (() => Response)[], nowMs = NOW_MS) {
  const calls: Call[] = [];
  const fetch = vi.fn((url: string, init: RequestInit) => {
    calls.push({ url, init });
    const next = responses.shift();
    if (!next) throw new Error("unexpected fetch");
    return Promise.resolve(next());
  });
  const minter = new InAppForgeTokenMinter({
    fetch,
    now: () => nowMs,
    loadCredentials: () => Promise.resolve(CREDENTIALS),
  });
  return { minter, calls };
}

function bodyText(call: Call | undefined): string {
  const body = call?.init.body;
  return typeof body === "string" ? body : "";
}

function bearer(call: Call | undefined): string {
  const headers = new Headers(call?.init.headers);
  return (headers.get("authorization") ?? "").replace(/^Bearer /, "");
}

async function claims(jwt: string) {
  return (
    await jwtVerify(jwt, publicKey, {
      algorithms: ["RS256"],
      currentDate: new Date(NOW_MS),
      clockTolerance: 3600,
    })
  ).payload;
}

describe("InAppForgeTokenMinter", () => {
  it("mints a narrowed installation token with an RS256 App JWT", async () => {
    const { minter, calls } = minterWith([tokenResponse]);
    const token = await minter.mintInstallationToken(99, {
      repositoryIds: [11, 12],
      permissions: { contents: "write" },
    });
    expect(token).toEqual({
      token: "ghs_installation",
      expiresAt: new Date("2026-10-18T13:00:00Z"),
      permissions: { contents: "write" },
      repositorySelection: "selected",
      repositoryIds: [11, 12],
    });
    expect(calls[0]?.url).toBe("https://api.github.com/app/installations/99/access_tokens");
    expect(calls[0]?.init.method).toBe("POST");
    expect(JSON.parse(bodyText(calls[0]))).toEqual({
      repository_ids: [11, 12],
      permissions: { contents: "write" },
    });

    const jwt = bearer(calls[0]);
    expect(decodeProtectedHeader(jwt).alg).toBe("RS256");
    const payload = await claims(jwt);
    const nowSeconds = NOW_MS / 1000;
    expect(payload.iss).toBe("4242");
    expect(payload.iat).toBe(nowSeconds - 60);
    expect((payload.exp ?? 0) - nowSeconds).toBeLessThanOrEqual(600);
    expect((payload.exp ?? 0) - (payload.iat ?? 0)).toBe(600);
  });

  it("reads installations, hook deliveries and requests redelivery with the App JWT", async () => {
    const installation = {
      id: 31,
      account: { login: "acme", type: "Organization" },
      repository_selection: "selected",
      suspended_at: "2026-10-01T00:00:00Z",
    };
    const { minter, calls } = minterWith([
      () => new Response(JSON.stringify(installation), { status: 200 }),
      () => new Response("{}", { status: 404 }),
      () =>
        new Response(
          JSON.stringify([
            {
              id: 5,
              guid: "guid-5",
              delivered_at: "2026-10-18T11:00:00Z",
              redelivery: false,
              status_code: 500,
              event: "installation",
              action: "suspend",
              installation_id: 31,
            },
          ]),
          {
            status: 200,
            headers: {
              link: '<https://api.github.com/app/hook/deliveries?per_page=100&cursor=abc>; rel="next"',
            },
          },
        ),
      () => new Response(null, { status: 202 }),
    ]);
    expect(await minter.getInstallation(31)).toEqual({
      id: 31,
      targetLogin: "acme",
      targetType: "Organization",
      repositorySelection: "selected",
      suspendedAt: "2026-10-01T00:00:00Z",
    });
    expect(await minter.getInstallation(32)).toBeNull();
    const page = await minter.listAppHookDeliveries(null);
    expect(page.nextCursor).toBe("abc");
    expect(page.deliveries[0]?.guid).toBe("guid-5");
    await minter.redeliverAppHookDelivery(5);
    expect(calls.map((call) => `${call.init.method ?? ""} ${call.url}`)).toEqual([
      "GET https://api.github.com/app/installations/31",
      "GET https://api.github.com/app/installations/32",
      "GET https://api.github.com/app/hook/deliveries?per_page=100",
      "POST https://api.github.com/app/hook/deliveries/5/attempts",
    ]);
    for (const call of calls) expect((await claims(bearer(call))).iss).toBe("4242");
  });

  it("accepts a 250-repository token response over 1 MiB and refuses one over the 4 MiB cap", async () => {
    const body = (count: number) =>
      JSON.stringify({
        token: "ghs_metadata",
        expires_at: "2026-10-18T13:00:00Z",
        permissions: { metadata: "read" },
        repository_selection: "selected",
        repositories: Array.from({ length: count }, (_, index) => fullRepository(1000 + index)),
      });
    const realistic = body(250);
    expect(Buffer.byteLength(realistic)).toBeGreaterThan(FORGE_OAUTH_MAX_BODY_BYTES);
    const oversized = body(1000);
    expect(Buffer.byteLength(oversized)).toBeGreaterThan(GITHUB_APP_MAX_BODY_BYTES);
    const { minter } = minterWith([
      () => new Response(realistic, { status: 201 }),
      () => new Response(oversized, { status: 201 }),
    ]);
    const token = await minter.mintInstallationToken(99, { permissions: { metadata: "read" } });
    expect(token.repositoryIds).toHaveLength(250);
    await expect(minter.mintInstallationToken(99)).rejects.toBeInstanceOf(GithubAppApiError);
    expect(GITHUB_APP_MAX_BODY_BYTES).toBe(4 * 1024 * 1024);
    expect(githubAppFetchOptions("https://api.github.com/app").maxBodyBytes).toBe(
      GITHUB_APP_MAX_BODY_BYTES,
    );
  });

  it("sends an empty body when not narrowed", async () => {
    const { minter, calls } = minterWith([tokenResponse]);
    await minter.mintInstallationToken(5);
    expect(JSON.parse(bodyText(calls[0]))).toEqual({});
  });

  it("re-signs once on GitHub's clock after a skewed 401", async () => {
    const serverMs = NOW_MS + 5 * 60_000;
    const { minter, calls } = minterWith([
      () =>
        new Response("{}", { status: 401, headers: { date: new Date(serverMs).toUTCString() } }),
      tokenResponse,
    ]);
    await minter.mintInstallationToken(7);
    expect(calls).toHaveLength(2);
    const first = await claims(bearer(calls[0]));
    const second = await claims(bearer(calls[1]));
    expect(second.iat).toBe(serverMs / 1000 - 60);
    expect((second.iat ?? 0) - (first.iat ?? 0)).toBe(300);
  });

  it("distinguishes App mint throttling from permission refusal and retains only the wait", async () => {
    const limited = (headers: Record<string, string>) => () =>
      new Response("private", { status: 403, headers });
    const { minter } = minterWith([
      limited({ "retry-after": "90" }),
      limited({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(NOW_MS / 1000 + 120) }),
      limited({ "x-ratelimit-remaining": "0" }),
      limited({}),
      tokenResponse,
    ]);
    for (const retryAfterMs of [90_000, 120_000, 60_000, null]) {
      await expect(minter.mintInstallationToken(7)).rejects.toMatchObject({
        status: 403,
        retryAfterMs,
      });
    }
    await expect(minter.mintInstallationToken(7)).resolves.toMatchObject({
      repositoryIds: [11, 12],
    });
  });

  it("recognizes a message-only secondary limit without exposing provider text", async () => {
    const message = "You have exceeded a secondary rate limit. private details";
    const forbidden = (payload: object) => () =>
      Response.json(payload, {
        status: 403,
        headers: { "x-ratelimit-remaining": "15" },
      });
    const { minter } = minterWith([
      forbidden({ message: "Resource not accessible", other: message }),
      forbidden({ message: message.repeat(1000) }),
      forbidden({ message }),
      tokenResponse,
    ]);
    for (const retryAfterMs of [null, null, 60_000]) {
      const error = await minter.mintInstallationToken(7).catch((e: Error) => e);
      expect(error).toMatchObject({
        status: 403,
        retryAfterMs,
        message: "GitHub installation token failed with HTTP 403",
      });
      expect(JSON.stringify(error)).not.toContain("private details");
    }
    await expect(minter.mintInstallationToken(7)).resolves.toMatchObject({
      repositoryIds: [11, 12],
    });
  });

  it("distinguishes incomplete installation replies from confirmed denials", async () => {
    const { minter } = minterWith([
      ...[401, 403, 404, 422].map(
        (status) => () => new Response("short", { status, headers: { "content-length": "80" } }),
      ),
      () => Response.json({ message: "Forbidden" }, { status: 403 }),
      () => new Response(null, { status: 404 }),
    ]);
    for (const status of [401, 403, 404, 422])
      await expect(minter.getInstallation(7)).rejects.toMatchObject({
        status,
        retryAfterMs: 60000,
      });
    await expect(minter.getInstallation(7)).rejects.toMatchObject({
      status: 403,
      retryAfterMs: null,
    });
    await expect(minter.getInstallation(7)).resolves.toBeNull();
  });

  it("keeps interrupted 403 mint responses retryable without exposing stream failures", async () => {
    const headers = { "x-ratelimit-remaining": "15" };
    const { minter } = minterWith([
      () =>
        new Response('{"message":', {
          status: 403,
          headers: { ...headers, "content-length": "80" },
        }),
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"message":'));
            },
            pull(controller) {
              controller.error(new Error("private stream failure"));
            },
          }),
          { status: 403, headers },
        ),
      tokenResponse,
    ]);
    for (let i = 0; i < 2; i++) {
      const error = await minter.mintInstallationToken(7).catch((e: Error) => e);
      expect(error).toMatchObject({
        status: 403,
        retryAfterMs: 60_000,
        message: "GitHub installation token failed with HTTP 403",
      });
      expect(JSON.stringify(error)).not.toContain("private stream failure");
    }
    await expect(minter.mintInstallationToken(7)).resolves.toMatchObject({
      repositoryIds: [11, 12],
    });
  });

  it("does not retry a 401 without skew and never leaks the token in errors", async () => {
    const { minter, calls } = minterWith([
      () => new Response("{}", { status: 401, headers: { date: new Date(NOW_MS).toUTCString() } }),
    ]);
    const error = await minter.mintInstallationToken(7).catch((e: Error) => e);
    expect(error).toBeInstanceOf(GithubAppApiError);
    expect(error).toMatchObject({
      name: "GithubAppApiError",
      message: "GitHub installation token failed with HTTP 401",
    });
    expect(calls).toHaveLength(1);
  });

  it("refuses when no App is configured and rejects the unimplemented OAuth methods", async () => {
    const minter: ForgeTokenMinter = new InAppForgeTokenMinter({
      loadCredentials: () => Promise.resolve(null),
    });
    await expect(minter.mintInstallationToken(1)).rejects.toBeInstanceOf(
      GithubAppNotConfiguredError,
    );
    await expect(
      minter.exchangeOAuthCode({ provider: "github", code: "c", redirectUri: "https://x" }),
    ).rejects.toBeInstanceOf(ForgeProviderNotConfiguredError);
    await expect(minter.resolveOAuthClient("github")).rejects.toBeInstanceOf(
      ForgeProviderNotConfiguredError,
    );
  });
});

describe("forge OAuth exchange and refresh", () => {
  it("exchanges a GitHub App user code with PKCE, preserves both expiries and returns an opaque client", async () => {
    const { minter, calls } = minterWith([
      () =>
        new Response(
          JSON.stringify({
            access_token: "ghu_user",
            refresh_token: "ghr_refresh",
            expires_in: 28800,
            refresh_token_expires_in: 15897600,
            scope: "",
          }),
        ),
      () => new Response('{"access_token":"refreshed","expires_in":60}'),
    ]);
    const token = await minter.exchangeOAuthCode({
      provider: "github",
      code: "authorization-secret",
      redirectUri: "https://unc.example/api/auth/callback/github",
      codeVerifier: "pkce-secret",
    });
    expect(token).toEqual({
      clientId: "Iv1.test",
      accessToken: "ghu_user",
      refreshToken: "ghr_refresh",
      accessTokenExpiresAt: new Date(NOW_MS + 28_800_000),
      refreshTokenExpiresAt: new Date(NOW_MS + 15_897_600_000),
      scope: "",
    });
    expect(calls[0]?.url).toBe("https://github.com/login/oauth/access_token");
    expect(new Headers(calls[0]?.init.headers).get("accept")).toBe("application/json");
    expect(oauthForm(calls[0]?.init.body)).toEqual(
      new URLSearchParams({
        grant_type: "authorization_code",
        code: "authorization-secret",
        redirect_uri: "https://unc.example/api/auth/callback/github",
        code_verifier: "pkce-secret",
        client_id: "Iv1.test",
        client_secret: "secret",
      }),
    );
    const client = await minter.resolveOAuthClient("github");
    // The handle carries only the public client id; the secret stays inside the minter.
    expect(JSON.stringify(client)).toBe('{"provider":"github","clientId":"Iv1.test"}');
    expect(await minter.refreshOAuthToken({ client, refreshToken: "ghr_refresh" })).toMatchObject({
      clientId: "Iv1.test",
      accessToken: "refreshed",
      refreshToken: null,
      scope: null,
    });
  });
  it("exchanges GitLab.com codes and includes the configured redirect URI on refresh", async () => {
    vi.stubEnv("GITLAB_COM_OAUTH_CLIENT_ID", "gitlab-app");
    vi.stubEnv("GITLAB_COM_OAUTH_CLIENT_SECRET", "gitlab-secret");
    try {
      const { minter, calls } = minterWith([
        () => new Response('{"access_token":"gitlab-access","scope":"read_user write_repository"}'),
        () => new Response('{"access_token":"gitlab-refresh"}'),
      ]);
      expect(
        await minter.exchangeOAuthCode({
          provider: "gitlab",
          code: "code",
          redirectUri: "http://localhost:3000/api/auth/callback/gitlab",
        }),
      ).toMatchObject({ scope: "read_user write_repository" });
      const client = await minter.resolveOAuthClient("gitlab");
      await minter.refreshOAuthToken({ client, refreshToken: "r" });
      expect(calls[0]?.url).toBe("https://gitlab.com/oauth/token");
      const body = oauthForm(calls[1]?.init.body);
      expect(body.get("redirect_uri")).toBe("http://localhost:3000/api/auth/callback/gitlab");
      expect(body.get("client_id")).toBe("gitlab-app");
      expect(body.get("client_secret")).toBe("gitlab-secret");
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it.each([400, 401, 200])("redacts OAuth error responses with status %s", async (status) => {
    const { minter } = minterWith([
      () =>
        new Response(
          '{"error":"invalid_grant","error_description":"secret authorization code, token and private body"}',
          { status },
        ),
    ]);
    try {
      await minter.exchangeOAuthCode({
        provider: "github",
        code: "authorization-secret",
        redirectUri: "https://unc.example/callback?secret",
      });
      throw new Error("Expected rejection");
    } catch (error) {
      expect(error).toMatchObject({
        name: "ForgeOAuthTokenError",
        reason: "rejected",
        reauthRequired: true,
        status,
      });
      expect(String(error)).not.toMatch(/authorization-secret|private body|unc.example|token and/);
      expect(JSON.stringify(error)).not.toMatch(
        /authorization-secret|private body|unc.example|token and/,
      );
    }
  });
  it("redacts invalid success responses and transport errors", async () => {
    const { minter } = minterWith([() => new Response('{"access_token":123,"secret":"body"}')]);
    await expect(
      minter.exchangeOAuthCode({
        provider: "github",
        code: "code",
        redirectUri: "https://unc.example/callback",
      }),
    ).rejects.toMatchObject({ reason: "invalid_response" });
    const broken = new InAppForgeTokenMinter({
      loadCredentials: () => Promise.resolve(CREDENTIALS),
      fetch: () => Promise.reject(new Error("https://private.example/token?code=secret")),
    });
    await expect(
      broken.exchangeOAuthCode({
        provider: "github",
        code: "code",
        redirectUri: "https://unc.example/callback",
      }),
    ).rejects.toMatchObject({
      reason: "request_failed",
      message: "Forge OAuth token request failed: request_failed",
    });
  });
});

describe("forge OAuth endpoint seam", () => {
  it("only sends authenticated App inventory to the exact launcher origin inside the fence", async () => {
    const origin = "https://127.0.0.1:9443";
    const path = "/installation/repositories?per_page=100";
    const init = { headers: { authorization: "Bearer fixture-installation" } };
    const transport = vi.fn(() => Promise.resolve(new Response("{}")));
    vi.stubGlobal("fetch", transport);
    vi.stubEnv("E2E_DB", "pglite");
    vi.stubEnv("UNC_FORGE_FAKE", "1");
    vi.stubEnv("UNC_E2E_FORGE_OAUTH_ORIGIN", origin);
    const fence = (send: () => void) => {
      expect(transport).not.toHaveBeenCalled();
      send();
      return Promise.resolve();
    };
    try {
      await expect(
        fencedGithubAppFetch("https://127.0.0.1:9444" + path, init, fence),
      ).rejects.toThrow("Missing GitHub App fixture");
      await expect(
        fencedGithubAppFetch(origin + path, init, () => Promise.resolve()),
      ).rejects.toThrow("Dispatch refused");
      await fencedGithubAppFetch(origin + path, init, fence);
      expect(transport).toHaveBeenCalledExactlyOnceWith(origin + path, {
        ...init,
        redirect: "error",
      });
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it("is ignored without E2E_DB and applies to every public authorize/token/profile endpoint in E2E", async () => {
    const { forgeOAuthEndpoints, forgeOAuthFetchOptions } =
      await import("@/server/auth/forge-oauth-endpoints");
    vi.stubEnv("UNC_E2E_FORGE_OAUTH_ORIGIN", "https://127.0.0.1:9443");
    vi.stubEnv("E2E_DB", undefined);
    try {
      expect(forgeOAuthEndpoints("github").tokenUrl).toBe(
        "https://github.com/login/oauth/access_token",
      );
      vi.stubEnv("UNC_E2E_FORGE_OAUTH_ORIGIN", "http://unsafe.invalid");
      expect(forgeOAuthEndpoints("gitlab").tokenUrl).toBe("https://gitlab.com/oauth/token");
      vi.stubEnv("E2E_DB", "vitest");
      vi.stubEnv("UNC_E2E_FORGE_OAUTH_ORIGIN", "https://127.0.0.1:9443");
      const github = forgeOAuthEndpoints("github");
      const gitlab = forgeOAuthEndpoints("gitlab");
      for (const endpoint of [
        github.authorizationUrl,
        github.tokenUrl,
        github.userUrl,
        github.emailsUrl,
        gitlab.authorizationUrl,
        gitlab.tokenUrl,
        gitlab.userUrl,
      ])
        expect(endpoint).toMatch(/^https:\/\/127.0.0.1:9443\//);
      const fake = forgeOAuthFetchOptions("github", github.tokenUrl);
      expect(fake).toMatchObject({
        httpsOnly: true,
        totalDeadlineMs: 10000,
        maxBodyBytes: 1024 * 1024,
        privateHostAllowlist: [{ hostname: "127.0.0.1", cidrs: ["127.0.0.1/32"] }],
      });
      expect(
        forgeOAuthFetchOptions("github", "https://127.0.0.1:9444/token").privateHostAllowlist,
      ).toEqual([]);
      expect(forgeOAuthEndpoints("gitlab:instance", "gitlab.corp:8443").tokenUrl).toBe(
        "https://gitlab.corp:8443/oauth/token",
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it.each([
    "https://example.com",
    "http://127.0.0.1",
    "https://127.0.0.1/path",
    "https://user@127.0.0.1",
    "https://127.0.0.1?code=secret",
    "https://127.0.0.1#",
    "invalid",
  ])("refuses malformed or non-loopback E2E origin %s", async (origin) => {
    const { forgeOAuthTestOrigin } = await import("@/server/auth/forge-oauth-endpoints");
    vi.stubEnv("E2E_DB", "vitest");
    vi.stubEnv("UNC_E2E_FORGE_OAUTH_ORIGIN", origin);
    try {
      expect(() => forgeOAuthTestOrigin()).toThrow(
        "UNC_E2E_FORGE_OAUTH_ORIGIN must be an HTTPS loopback origin",
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("keeps private-host permissions scoped to self-hosted GitLab", async () => {
    const { forgeOAuthFetchOptions, encodeForgeScope } =
      await import("@/server/auth/forge-oauth-endpoints");
    const rules = [{ hostname: "gitlab.corp", cidrs: ["10.0.0.0/8"] }];
    expect(
      forgeOAuthFetchOptions("github", "https://github.com/token", rules).privateHostAllowlist,
    ).toEqual([]);
    expect(
      forgeOAuthFetchOptions("gitlab", "https://gitlab.com/token", rules).privateHostAllowlist,
    ).toEqual([]);
    expect(
      forgeOAuthFetchOptions("gitlab:instance", "https://gitlab.corp/token", rules)
        .privateHostAllowlist,
    ).toEqual(rules);
    expect(encodeForgeScope("write_repository email read_user,email")).toBe(
      "email,read_user,write_repository",
    );
  });
});

function oauthForm(body: RequestInit["body"]): URLSearchParams {
  if (!(body instanceof URLSearchParams)) throw new Error("Missing OAuth form body");
  return body;
}

describe("installation token reuse", () => {
  function minter(fetch: typeof globalThis.fetch, now: () => number = () => NOW_MS) {
    return new InAppForgeTokenMinter({
      loadCredentials: () => Promise.resolve(CREDENTIALS),
      fetch,
      now,
    });
  }
  it("reuses identical normalized scopes, refreshes at exactly 15 minutes, and bypasses with fresh", async () => {
    let now = NOW_MS;
    const fetch = vi.fn(() => Promise.resolve(tokenResponse()));
    const tokens = minter(fetch, () => now);
    const first = await tokens.mintInstallationToken(42, {
      repositoryIds: [12, 11],
      permissions: { contents: "read", metadata: "read" },
    });
    expect(
      await tokens.mintInstallationToken(42, {
        repositoryIds: [11, 12],
        permissions: { metadata: "read", contents: "read" },
      }),
    ).toBe(first);
    now += 45 * 60_000;
    const next = await tokens.mintInstallationToken(42, {
      repositoryIds: [11, 12],
      permissions: { contents: "read", metadata: "read" },
    });
    expect(next).not.toBe(first);
    await tokens.mintInstallationToken(42, {
      repositoryIds: [11, 12],
      permissions: { contents: "read", metadata: "read" },
      fresh: true,
    });
    expect(fetch).toHaveBeenCalledTimes(3);
  });
  it("separates installation, repository, permission and App config identities", async () => {
    let credentials = CREDENTIALS;
    const fetch = vi.fn(() => Promise.resolve(tokenResponse()));
    const tokens = new InAppForgeTokenMinter({
      loadCredentials: () => Promise.resolve(credentials),
      fetch,
      now: () => NOW_MS,
    });
    await tokens.mintInstallationToken(42, {
      repositoryIds: [11],
      permissions: { contents: "read" },
    });
    await tokens.mintInstallationToken(43, {
      repositoryIds: [11],
      permissions: { contents: "read" },
    });
    await tokens.mintInstallationToken(42, {
      repositoryIds: [12],
      permissions: { contents: "read" },
    });
    await tokens.mintInstallationToken(42, {
      repositoryIds: [11],
      permissions: { contents: "write" },
    });
    credentials = { ...credentials, appId: 4243 };
    await tokens.mintInstallationToken(42, {
      repositoryIds: [11],
      permissions: { contents: "read" },
    });
    credentials = { ...credentials, webhookSecret: "rotated-config" };
    await tokens.mintInstallationToken(42, {
      repositoryIds: [11],
      permissions: { contents: "read" },
    });
    expect(fetch).toHaveBeenCalledTimes(6);
  });
  it("coalesces in-flight mints and retries a failed mint", async () => {
    const fetch = vi.fn(() => Promise.resolve(tokenResponse()));
    const tokens = minter(fetch);
    const [first, second] = await Promise.all([
      tokens.mintInstallationToken(42),
      tokens.mintInstallationToken(42),
    ]);
    expect(first).toBe(second);
    expect(fetch).toHaveBeenCalledTimes(1);
    fetch.mockRejectedValueOnce(new Error("offline"));
    await expect(tokens.mintInstallationToken(43)).rejects.toThrow();
    await expect(tokens.mintInstallationToken(43)).resolves.toMatchObject({
      token: "ghs_installation",
    });
    expect(fetch).toHaveBeenCalledTimes(3);
  });
  it("keeps a fresh mint when an older in-flight request finishes later", async () => {
    let finishFirst: (response: Response) => void = () => {
      throw new Error("request missing");
    };
    let started: () => void = () => {
      throw new Error("start missing");
    };
    const didStart = new Promise<void>((resolve) => {
      started = resolve;
    });
    const fetch = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            finishFirst = resolve;
            started();
          }),
      )
      .mockImplementation(() => Promise.resolve(tokenResponse()));
    const tokens = minter(fetch);
    const pending = tokens.mintInstallationToken(42);
    await didStart;
    const fresh = await tokens.mintInstallationToken(42, { fresh: true });
    finishFirst(tokenResponse());
    const old = await pending;
    expect(old).not.toBe(fresh);
    expect(await tokens.mintInstallationToken(42)).toBe(fresh);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it("rejects only the caller whose signal aborts a shared in-flight mint", async () => {
    let finish: (response: Response) => void = () => {
      throw new Error("request missing");
    };
    let started: () => void = () => {
      throw new Error("start missing");
    };
    const didStart = new Promise<void>((resolve) => {
      started = resolve;
    });
    const fetch = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
          started();
        }),
    );
    const tokens = minter(fetch);
    const controller = new AbortController();
    const abandoned = tokens.mintInstallationToken(42, {}, controller.signal);
    const waiting = tokens.mintInstallationToken(42);
    await didStart;
    controller.abort(new Error("deadline"));
    await expect(abandoned).rejects.toThrow("deadline");
    finish(tokenResponse());
    await expect(waiting).resolves.toMatchObject({ token: "ghs_installation" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("stops waiting on the App credential lookup at abort and never starts the mint", async () => {
    let release: () => void = () => {
      throw new Error("lookup missing");
    };
    let lookupStarted: () => void = () => {
      throw new Error("lookup start missing");
    };
    const didLookup = new Promise<void>((resolve) => {
      lookupStarted = resolve;
    });
    const fetch = vi.fn(() => Promise.resolve(tokenResponse()));
    const tokens = new InAppForgeTokenMinter({
      loadCredentials: () =>
        new Promise((resolve) => {
          release = () => {
            resolve(CREDENTIALS);
          };
          lookupStarted();
        }),
      fetch,
      now: () => NOW_MS,
    });
    const controller = new AbortController();
    const minted = tokens.mintInstallationToken(42, {}, controller.signal);
    await didLookup;
    controller.abort(new Error("deadline"));
    await expect(minted).rejects.toThrow("deadline");
    release();
    await expect(
      tokens.mintInstallationToken(42, {}, AbortSignal.abort(new Error("late"))),
    ).rejects.toThrow("late");
    expect(fetch).not.toHaveBeenCalled();
  });
});
