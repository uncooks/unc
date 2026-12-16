import { generateKeyPairSync } from "node:crypto";
import { z } from "zod";
import type { GithubAppSettingValue } from "@/server/db/json-types";
import type { JsonValue } from "@/lib/json-value";
import { InAppForgeTokenMinter } from "@/server/git/forge-token-minter";
import type { GithubAppCredentials } from "@/server/git/github-app/config";

export const FAKE_GITHUB_API = "https://api.github.test";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

export const FAKE_GITHUB_APP_CREDENTIALS: GithubAppCredentials = {
  source: "db",
  appId: 4242,
  slug: "unc-test",
  clientId: "Iv1.test",
  clientSecret: "client-secret",
  privateKey: privateKey.export({ type: "pkcs1", format: "pem" }),
  webhookSecret: "webhook-secret",
};

/** Issuer identity fixture only; the placeholder ciphertext cannot mint tokens. */
export function fakeStoredGithubApp(createdByUserId: string): GithubAppSettingValue {
  return {
    appId: 4242,
    slug: "unc-test",
    name: "unc",
    clientId: "Iv1.test",
    ownerLogin: "acme",
    ownerType: "Organization",
    htmlUrl: "https://github.com/apps/unc-test",
    permissions: {},
    events: [],
    createdByUserId,
    createdAt: new Date().toISOString(),
    clientSecretCiphertext: "as1.fake",
    privateKeyCiphertext: "as1.fake",
    webhookSecretCiphertext: null,
  };
}

export interface FakeInstallation {
  login: string;
  type: "User" | "Organization";
  selection: "all" | "selected";
  suspendedAt: string | null;
  repos: { id: number; fullName: string; private?: boolean; defaultBranch?: string }[];
}

export interface FakeHookDelivery {
  id: number;
  guid: string;
  deliveredAt: string;
  event: string;
  action: string | null;
  installationId: number | null;
}

export interface FakeRequest {
  method: string;
  path: string;
  search: URLSearchParams;
  authorization: string | null;
  body: string;
}

export type FakeGithubPermissions = Readonly<Record<string, "read" | "write">>;

export interface FakeInstallationToken {
  token: string;
  installationId: number;
  repositoryIds: number[] | null;
  permissions: FakeGithubPermissions;
  expiresAt: Date;
}

export class FakeGithubAuthError extends Error {
  constructor(
    readonly status: 401 | 403 | 404,
    message: string,
  ) {
    super(message);
  }
}

const mintBodySchema = z
  .object({
    repository_ids: z.array(z.number().int().positive()).optional(),
    permissions: z.record(z.string(), z.enum(["read", "write"])).optional(),
  })
  .strict();

/**
 * In-memory api.github.com for installation, repository, user-installation and
 * App hook-delivery routes. `intercept` runs before routing; returning a
 * Response short-circuits, awaiting lets a test interleave other work.
 */
export function createFakeGithubApp(
  options: { now?: () => number; tokenLifetimeMs?: number } = {},
) {
  const now = options.now ?? Date.now;
  let tokenLifetimeMs = options.tokenLifetimeMs ?? 60 * 60_000;
  const installations = new Map<number, FakeInstallation>();
  const userTokens = new Map<string, number[]>();
  const installationTokens = new Map<string, number>();
  const mintedTokens = new Map<string, FakeInstallationToken>();
  const hookDeliveries: FakeHookDelivery[] = [];
  const redeliveries: number[] = [];
  const requests: FakeRequest[] = [];
  const mintBodies: { installationId: number; body: JsonValue }[] = [];
  let pageSize = 100;
  let tokenCounter = 0;
  let intercept:
    | ((request: FakeRequest) => Promise<Response | undefined> | Response | undefined)
    | null = null;

  const json = (value: JsonValue, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(value), {
      status,
      headers: { "content-type": "application/json", ...headers },
    });

  const page = <T>(
    items: T[],
    request: FakeRequest,
  ): { slice: T[]; link: Record<string, string> } => {
    const number = Number(request.search.get("page") ?? "1");
    const slice = items.slice((number - 1) * pageSize, number * pageSize);
    if (number * pageSize >= items.length) return { slice, link: {} };
    const next = new URLSearchParams(request.search);
    next.set("page", String(number + 1));
    return {
      slice,
      link: { link: `<${FAKE_GITHUB_API}${request.path}?${next.toString()}>; rel="next"` },
    };
  };

  const installationJson = (id: number, installation: FakeInstallation) => ({
    id,
    account: { login: installation.login, type: installation.type },
    target_type: installation.type,
    repository_selection: installation.selection,
    suspended_at: installation.suspendedAt,
  });

  function route(request: FakeRequest): Response {
    const bearer = request.authorization?.replace(/^Bearer /, "") ?? "";
    let match = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(request.path);
    if (match && request.method === "POST") {
      const id = Number(match[1]);
      mintBodies.push({ installationId: id, body: JSON.parse(request.body || "{}") as JsonValue });
      const installation = installations.get(id);
      if (!installation) return json({ message: "Not Found" }, 404);
      if (installation.suspendedAt) return json({ message: "suspended" }, 403);
      const parsed = mintBodySchema.safeParse(JSON.parse(request.body || "{}"));
      if (!parsed.success) return json({ message: "invalid token scope" }, 422);
      const repositoryIds = parsed.data.repository_ids ?? installation.repos.map((repo) => repo.id);
      if (repositoryIds.some((repoId) => !installation.repos.some((repo) => repo.id === repoId))) {
        return json({ message: "repository outside installation" }, 422);
      }
      const permissions = { ...parsed.data.permissions, metadata: "read" as const };
      const token = `ghs_fake_${String(id)}_${String(++tokenCounter)}`;
      installationTokens.set(token, id);
      const expiresAt = new Date(now() + tokenLifetimeMs);
      mintedTokens.set(token, {
        token,
        installationId: id,
        repositoryIds: parsed.data.repository_ids ?? null,
        permissions,
        expiresAt,
      });
      return json(
        {
          token,
          expires_at: expiresAt.toISOString(),
          permissions,
          repositories: installation.repos
            .filter((repo) => repositoryIds.includes(repo.id))
            .map((repo) => ({
              id: repo.id,
              full_name: repo.fullName,
              private: repo.private ?? true,
              default_branch: repo.defaultBranch ?? "main",
            })),
        },
        201,
      );
    }
    match = /^\/app\/installations\/(\d+)$/.exec(request.path);
    if (match && request.method === "GET") {
      const id = Number(match[1]);
      const installation = installations.get(id);
      return installation ? json(installationJson(id, installation)) : json({}, 404);
    }
    if (request.path === "/user/installations") {
      const ids = userTokens.get(bearer);
      if (!ids) return json({ message: "Bad credentials" }, 401);
      const visible = ids.filter((id) => installations.has(id));
      const { slice, link } = page(visible, request);
      return json(
        {
          total_count: visible.length,
          installations: slice.map((id) => {
            const installation = installations.get(id);
            return installation ? installationJson(id, installation) : { id };
          }),
        },
        200,
        link,
      );
    }
    if (request.path === "/installation/repositories") {
      const id = installationTokens.get(bearer);
      const installation = id === undefined ? undefined : installations.get(id);
      if (!installation) return json({ message: "Bad credentials" }, 401);
      const minted = mintedTokens.get(bearer);
      if (!minted || minted.expiresAt.getTime() <= now()) return json({ message: "expired" }, 401);
      if (installation.suspendedAt) return json({ message: "suspended" }, 403);
      const visible = installation.repos.filter(
        (repo) => minted.repositoryIds === null || minted.repositoryIds.includes(repo.id),
      );
      const { slice, link } = page(visible, request);
      return json(
        {
          total_count: visible.length,
          repositories: slice.map((repo) => ({
            id: repo.id,
            full_name: repo.fullName,
            private: repo.private ?? true,
            default_branch: repo.defaultBranch ?? "main",
          })),
        },
        200,
        link,
      );
    }
    if (request.path === "/app/hook/deliveries" && request.method === "GET") {
      const ordered = [...hookDeliveries].sort((a, b) => b.id - a.id);
      const cursor = Number(request.search.get("cursor") ?? "0");
      const slice = ordered.slice(cursor, cursor + pageSize);
      const headers: Record<string, string> =
        cursor + pageSize < ordered.length
          ? {
              link: `<${FAKE_GITHUB_API}/app/hook/deliveries?per_page=100&cursor=${String(cursor + pageSize)}>; rel="next"`,
            }
          : {};
      return json(
        slice.map((delivery) => ({
          id: delivery.id,
          guid: delivery.guid,
          delivered_at: delivery.deliveredAt,
          redelivery: false,
          status_code: 500,
          event: delivery.event,
          action: delivery.action,
          installation_id: delivery.installationId,
        })),
        200,
        headers,
      );
    }
    match = /^\/app\/hook\/deliveries\/(\d+)\/attempts$/.exec(request.path);
    if (match && request.method === "POST") {
      redeliveries.push(Number(match[1]));
      return json({}, 202);
    }
    return json({ message: "unexpected" }, 599);
  }

  const fetch = async (input: string, init: RequestInit): Promise<Response> => {
    const url = new URL(input);
    if (url.origin !== FAKE_GITHUB_API) throw new Error(`unexpected origin ${url.origin}`);
    const headers = new Headers(init.headers);
    const request: FakeRequest = {
      method: init.method ?? "GET",
      path: url.pathname,
      search: url.searchParams,
      authorization: headers.get("authorization"),
      body: typeof init.body === "string" ? init.body : "",
    };
    requests.push(request);
    init.signal?.throwIfAborted();
    const intercepted = intercept ? await intercept(request) : undefined;
    init.signal?.throwIfAborted();
    return intercepted ?? route(request);
  };

  const minter = new InAppForgeTokenMinter({
    now,
    fetch,
    apiOrigin: FAKE_GITHUB_API,
    loadCredentials: () => Promise.resolve(FAKE_GITHUB_APP_CREDENTIALS),
  });

  return {
    installations,
    userTokens,
    hookDeliveries,
    redeliveries,
    requests,
    mintBodies,
    mintedTokens,
    fetch,
    minter,
    deps: { minter, fetch, apiOrigin: FAKE_GITHUB_API },
    setTokenLifetimeMs(value: number) {
      tokenLifetimeMs = value;
    },
    /** Check the opened runtime credential independently of CP operation policy. */
    authorizeRepositoryToken(token: string, repoId: number, required: FakeGithubPermissions) {
      const minted = mintedTokens.get(token);
      if (!minted || minted.expiresAt.getTime() <= now()) {
        throw new FakeGithubAuthError(401, "unknown or expired installation token");
      }
      const installation = installations.get(minted.installationId);
      if (!installation || installation.suspendedAt) {
        throw new FakeGithubAuthError(403, "installation unavailable");
      }
      if (
        (minted.repositoryIds !== null && !minted.repositoryIds.includes(repoId)) ||
        !installation.repos.some((repo) => repo.id === repoId)
      ) {
        throw new FakeGithubAuthError(404, "repository outside installation token scope");
      }
      for (const [permission, level] of Object.entries(required)) {
        const granted = minted.permissions[permission];
        if (!granted || (level === "write" && granted !== "write")) {
          throw new FakeGithubAuthError(403, `missing ${permission}:${level}`);
        }
      }
      return minted;
    },
    setPageSize(size: number) {
      pageSize = size;
    },
    setIntercept(next: typeof intercept) {
      intercept = next;
    },
    install(id: number, installation: Partial<FakeInstallation> = {}) {
      const value: FakeInstallation = {
        login: "acme",
        type: "Organization",
        selection: "all",
        suspendedAt: null,
        repos: [],
        ...installation,
      };
      installations.set(id, value);
      return value;
    },
  };
}

export type FakeGithubApp = ReturnType<typeof createFakeGithubApp>;

/** Stub the env override so `loadGithubAppCredentials` returns the fake App. */
export function stubFakeGithubAppEnv(stubEnv: (key: string, value: string) => void): void {
  stubEnv("GITHUB_APP_ID", String(FAKE_GITHUB_APP_CREDENTIALS.appId));
  stubEnv("GITHUB_APP_SLUG", FAKE_GITHUB_APP_CREDENTIALS.slug);
  stubEnv("GITHUB_APP_CLIENT_ID", FAKE_GITHUB_APP_CREDENTIALS.clientId);
  stubEnv("GITHUB_APP_CLIENT_SECRET", FAKE_GITHUB_APP_CREDENTIALS.clientSecret);
  stubEnv("GITHUB_APP_PRIVATE_KEY", FAKE_GITHUB_APP_CREDENTIALS.privateKey);
  stubEnv("GITHUB_APP_WEBHOOK_SECRET", FAKE_GITHUB_APP_CREDENTIALS.webhookSecret ?? "");
}
