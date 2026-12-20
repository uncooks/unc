import { createHash, randomUUID, X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import path from "node:path";
import { jwtVerify } from "jose";
import { z } from "zod";
import type { JsonValue } from "@/lib/json-value";
import type { Page } from "@playwright/test";
import { createLoopbackTlsCertificate } from "./fake-gitlab";

export const FAKE_GITHUB_APP_ID = "123456";

const identitySchema = z.object({
  id: z.number().int().positive(),
  login: z.string().min(1),
  email: z.email().nullable(),
  verified: z.boolean().default(true),
  refuse: z.boolean().default(false),
  githubInstallationId: z.number().int().positive().default(42),
  additionalInstallationId: z.number().int().positive().optional(),
});
export type FakeForgeIdentity = z.input<typeof identitySchema>;
const permissionLevelSchema = z.enum(["read", "write"]);
const githubInstallationSchema = z.strictObject({
  failureStatus: z.union([z.literal(404), z.literal(503)]).optional(),
  installationId: z.number().int().positive(),
  permissions: z.record(z.string(), permissionLevelSchema),
  repositories: z
    .array(z.strictObject({ id: z.number().int().positive(), fullName: z.string().min(1) }))
    .min(1),
});
/**
 * A GitHub App installation the fake enforces: a token gets exactly the
 * permissions and repositories asked for, and only within this grant.
 */
export type FakeGithubInstallation = z.input<typeof githubInstallationSchema>;
type Installation = z.output<typeof githubInstallationSchema>;
const mintRequestSchema = z.object({
  repository_ids: z.array(z.number().int()).optional(),
  permissions: z.record(z.string(), permissionLevelSchema).optional(),
});
/** One token request for a registered installation, as the fake answered it. */
export interface FakeGithubMint {
  installationId: number;
  permissions: Record<string, "read" | "write"> | null;
  repositoryIds: number[] | null;
  status: 201 | 422;
}
/**
 * Tokens for a registered installation expire inside the minter's reuse
 * window, so every read mints its own and the log shows each one.
 */
const REGISTERED_TOKEN_LIFETIME_MS = 10 * 60_000;
type Identity = z.output<typeof identitySchema>;
interface Grant {
  identity: Identity;
  clientId: string;
  redirectUri: string;
  challenge: string;
  scope: string;
  github: boolean;
}
const IDENTITY_COOKIE = "unc_e2e_forge_identity";

/** One loopback fake for the app server and browser, with isolated, single-use grants. */
export async function startFakeForgeOAuth(caDirectory: string, port = 0, callbackOrigin?: string) {
  const directory = mkdtempSync(path.join(tmpdir(), "unc-e2e-forge-oauth-"));
  const tls = createLoopbackTlsCertificate(caDirectory, directory, Date.now());
  // The launcher configures the fixture App with this test CA's signing key.
  const appKey = new X509Certificate(readFileSync(path.join(caDirectory, "ca-cert.pem"))).publicKey;
  const identities = new Map<string, Identity>();
  const grants = new Map<string, Grant>();
  const tokens = new Map<string, Grant>();
  const installations = new Map<number, Installation>();
  const installationTokens = new Map<string, Installation>();
  const mints: FakeGithubMint[] = [];
  const server = createServer(tls, (request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", "https://127.0.0.1");
      const json = (status: number, body: JsonValue) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(body));
      };
      if (request.method === "POST" && url.pathname === "/__e2e/identities") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const identity = identitySchema.safeParse(JSON.parse(Buffer.concat(chunks).toString()));
        if (!identity.success) {
          json(400, { error: "invalid_identity" });
          return;
        }
        const key = randomUUID();
        identities.set(key, identity.data);
        {
          json(201, { key });
          return;
        }
      }
      if (request.method === "POST" && url.pathname === "/__e2e/github-installations") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const installation = githubInstallationSchema.safeParse(
          JSON.parse(Buffer.concat(chunks).toString()),
        );
        if (!installation.success) {
          json(400, { error: "invalid_installation" });
          return;
        }
        installations.set(installation.data.installationId, installation.data);
        json(201, { installationId: installation.data.installationId });
        return;
      }
      const mintLog = /^\/__e2e\/github-installations\/(\d+)\/mints$/.exec(url.pathname);
      if (request.method === "GET" && mintLog) {
        json(
          200,
          mints
            .filter((mint) => mint.installationId === Number(mintLog[1]))
            .map((mint) => ({ ...mint })),
        );
        return;
      }
      if (url.pathname === "/app" || url.pathname.startsWith("/app/installations/")) {
        const token = /^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1];
        try {
          await jwtVerify(token ?? "", appKey, {
            algorithms: ["RS256"],
            issuer: FAKE_GITHUB_APP_ID,
            requiredClaims: ["iat", "exp"],
          });
        } catch {
          json(401, { message: "Invalid App authentication" });
          return;
        }
      }
      const registered = installations.get(
        Number(/^\/app\/installations\/(\d+)/.exec(url.pathname)?.[1] ?? 0),
      );
      if (
        registered &&
        url.pathname === `/app/installations/${String(registered.installationId)}`
      ) {
        if (registered.failureStatus) {
          json(registered.failureStatus, { message: "Installation unavailable" });
          return;
        }
        json(200, {
          id: registered.installationId,
          account: { login: "e2e-owner", type: "Organization" },
          target_type: "Organization",
          repository_selection: "selected",
          suspended_at: null,
          permissions: registered.permissions,
          events: ["push"],
        });
        return;
      }
      if (
        registered &&
        request.method === "POST" &&
        url.pathname === `/app/installations/${String(registered.installationId)}/access_tokens`
      ) {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const raw = Buffer.concat(chunks).toString();
        const asked = mintRequestSchema.safeParse(raw ? JSON.parse(raw) : {});
        const permissions = asked.success ? (asked.data.permissions ?? null) : null;
        const repositoryIds = asked.success ? (asked.data.repository_ids ?? null) : null;
        const granted = new Set(registered.repositories.map(({ id }) => id));
        const allowed =
          asked.success &&
          (repositoryIds ?? []).every((id) => granted.has(id)) &&
          Object.entries(permissions ?? {}).every(([name, level]) => {
            const held = registered.permissions[name];
            return held === "write" || (held === "read" && level === "read");
          });
        mints.push({
          installationId: registered.installationId,
          permissions,
          repositoryIds,
          status: allowed ? 201 : 422,
        });
        if (!allowed) {
          json(422, {
            message: "The permissions requested are not granted to this installation.",
          });
          return;
        }
        const token = `e2e-installation-${String(registered.installationId)}-${randomUUID()}`;
        installationTokens.set(token, registered);
        json(201, {
          token,
          expires_at: new Date(Date.now() + REGISTERED_TOKEN_LIFETIME_MS).toISOString(),
          permissions: permissions ?? registered.permissions,
          repository_selection: "selected",
          repositories: (repositoryIds ?? [...granted]).map((id) => ({ id })),
        });
        return;
      }
      const listing = installationTokens.get(
        request.headers.authorization?.replace(/^Bearer /, "") ?? "",
      );
      if (listing && url.pathname === "/installation/repositories") {
        json(200, {
          total_count: listing.repositories.length,
          repositories: listing.repositories.map(({ id, fullName }) => ({
            id,
            full_name: fullName,
            private: true,
            default_branch: "main",
          })),
        });
        return;
      }
      const github = url.pathname.startsWith("/login/oauth/");
      if (url.pathname === "/login/oauth/authorize" || url.pathname === "/oauth/authorize") {
        const key = request.headers.cookie
          ?.split(";")
          .map((entry) => entry.trim())
          .find((entry) => entry.startsWith(`${IDENTITY_COOKIE}=`))
          ?.slice(IDENTITY_COOKIE.length + 1);
        const identity = key ? identities.get(key) : undefined;
        const redirectUri = url.searchParams.get("redirect_uri");
        const state = url.searchParams.get("state");
        const challenge = url.searchParams.get("code_challenge");
        const clientId = url.searchParams.get("client_id");
        if (
          !identity ||
          !redirectUri ||
          !state ||
          !challenge ||
          !clientId ||
          url.searchParams.get("code_challenge_method") !== "S256"
        ) {
          json(400, { error: "unscripted_authorization" });
          return;
        }
        const callback = new URL(redirectUri);
        if (
          !["http:", "https:"].includes(callback.protocol) ||
          (callbackOrigin
            ? callback.origin !== callbackOrigin
            : callback.hostname !== "127.0.0.1") ||
          !callback.pathname.startsWith("/api/auth/callback/")
        ) {
          json(400, { error: "invalid_redirect_uri" });
          return;
        }
        callback.searchParams.set("state", state);
        if (identity.refuse) callback.searchParams.set("error", "access_denied");
        else {
          const code = randomUUID();
          grants.set(code, {
            identity,
            clientId,
            redirectUri,
            challenge,
            scope: url.searchParams.get("scope") ?? "",
            github,
          });
          callback.searchParams.set("code", code);
        }
        response.writeHead(302, { location: callback.toString() });
        response.end();
        return;
      }
      if (
        request.method === "POST" &&
        (url.pathname === "/login/oauth/access_token" || url.pathname === "/oauth/token")
      ) {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const body = new URLSearchParams(Buffer.concat(chunks).toString());
        const code = body.get("code") ?? "";
        const grant = grants.get(code);
        grants.delete(code);
        const proof = createHash("sha256")
          .update(body.get("code_verifier") ?? "")
          .digest("base64url");
        if (
          !grant ||
          grant.github !== github ||
          grant.clientId !== body.get("client_id") ||
          grant.redirectUri !== body.get("redirect_uri") ||
          proof !== grant.challenge
        ) {
          json(400, { error: "invalid_grant" });
          return;
        }
        const token = randomUUID();
        tokens.set(token, grant);
        {
          json(200, {
            access_token: token,
            refresh_token: randomUUID(),
            token_type: "Bearer",
            expires_in: 3600,
            scope: grant.scope,
          });
          return;
        }
      }
      if (url.pathname === "/app") {
        json(200, {
          id: Number(FAKE_GITHUB_APP_ID),
          slug: "unc-e2e",
          name: "unc e2e",
          html_url: "https://github.com/apps/unc-e2e",
          owner: { login: "e2e-owner", type: "Organization" },
          permissions: { contents: "write", workflows: "write", metadata: "read" },
          events: ["push"],
        });
        return;
      }
      const installationMatch = /^\/app\/installations\/(\d+)$/.exec(url.pathname);
      if (installationMatch) {
        json(200, {
          id: Number(installationMatch[1]),
          account: { login: "e2e-owner", type: "Organization" },
          target_type: "Organization",
          repository_selection: "selected",
          suspended_at: null,
          permissions: { contents: "write", workflows: "write", metadata: "read" },
          events: ["push"],
        });
        return;
      }
      if (/^\/app\/installations\/\d+\/access_tokens$/.test(url.pathname)) {
        json(201, {
          token: "e2e-installation",
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
          permissions: { contents: "write", workflows: "write", metadata: "read" },
          repository_selection: "selected",
        });
        return;
      }
      if (
        url.pathname === "/installation/repositories" &&
        request.headers.authorization === "Bearer e2e-installation"
      ) {
        const repositories = [
          { id: 1, full_name: "e2e-owner/web-app", private: true, default_branch: "main" },
          { id: 2, full_name: "e2e-owner/api", private: false, default_branch: "develop" },
        ];
        json(200, { total_count: repositories.length, repositories });
        return;
      }
      const grant = tokens.get(request.headers.authorization?.replace(/^Bearer /, "") ?? "");
      if (!grant) {
        json(401, { error: "invalid_token" });
        return;
      }
      const identity = grant.identity;
      if (url.pathname === "/user/installations" && grant.github) {
        json(
          identity.login === "needs-reauth" ? 401 : 200,
          identity.login === "needs-reauth"
            ? { error: "invalid_token" }
            : {
                installations: [
                  {
                    id: identity.githubInstallationId,
                    account: { login: "e2e-owner", type: "Organization" },
                  },
                  ...(identity.additionalInstallationId
                    ? [
                        {
                          id: identity.additionalInstallationId,
                          account: { login: "e2e-other", type: "Organization" },
                        },
                      ]
                    : []),
                ],
              },
        );
        return;
      }
      if (url.pathname === "/user" && grant.github) {
        json(200, {
          id: identity.id,
          login: identity.login,
          name: identity.login,
          avatar_url: null,
        });
        return;
      }
      if (url.pathname === "/user/emails" && grant.github) {
        json(
          200,
          identity.email
            ? [{ email: identity.email, primary: true, verified: identity.verified }]
            : [],
        );
        return;
      }
      if (url.pathname === "/api/v4/user" && !grant.github) {
        json(200, {
          id: identity.id,
          username: identity.login,
          name: identity.login,
          email: identity.email,
          confirmed_at: identity.verified ? "2026-01-01T00:00:00Z" : null,
        });
        return;
      }
      {
        json(404, { error: "unknown_endpoint" });
        return;
      }
    })().catch(() => {
      response.writeHead(500);
      response.end("Fake forge request failed");
    });
  });
  // Playwright's request context keeps sockets alive with no idle limit of its own. A
  // server-side idle close can race a reused socket into ECONNRESET, so idle sockets
  // stay open until close() drops them.
  server.keepAliveTimeout = 0;
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Fake forge did not bind TCP");
  return {
    origin: `https://127.0.0.1:${String(address.port)}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        }),
      );
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

function forgeOrigin(): string {
  const origin = process.env.UNC_E2E_FORGE_OAUTH_ORIGIN;
  if (!origin) throw new Error("Run forge journeys through pnpm test:e2e");
  return origin;
}

/** A fixture call to the loopback fake; the launcher trusts its CA for this process. */
const FAKE_FORGE_FIXTURE_TIMEOUT_MS = 10_000;

/** Enforce an installation's grant on the fake GitHub App from now on. */
export async function registerGithubInstallation(
  installation: FakeGithubInstallation,
): Promise<void> {
  const response = await fetch(`${forgeOrigin()}/__e2e/github-installations`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(installation),
    signal: AbortSignal.timeout(FAKE_FORGE_FIXTURE_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Fake GitHub installation failed: ${String(response.status)}`);
}

/** Every token request the fake answered for a registered installation, in order. */
export async function readGithubMints(installationId: number): Promise<FakeGithubMint[]> {
  const response = await fetch(
    `${forgeOrigin()}/__e2e/github-installations/${String(installationId)}/mints`,
    { signal: AbortSignal.timeout(FAKE_FORGE_FIXTURE_TIMEOUT_MS) },
  );
  if (!response.ok) throw new Error(`Fake GitHub mints failed: ${String(response.status)}`);
  return (await response.json()) as FakeGithubMint[];
}

/** Browser cookies choose a script; OAuth codes bind that identity to one PKCE exchange. */
export async function scriptForgeIdentity(page: Page, identity: FakeForgeIdentity): Promise<void> {
  const origin = process.env.UNC_E2E_FORGE_OAUTH_ORIGIN;
  if (!origin) throw new Error("Run OAuth journeys through pnpm test:e2e");
  const response = await page.request.post(`${origin}/__e2e/identities`, { data: identity });
  if (!response.ok()) throw new Error(`Fake forge identity failed: ${String(response.status())}`);
  const { key } = z.object({ key: z.string() }).parse(await response.json());
  await page.context().addCookies([
    {
      name: IDENTITY_COOKIE,
      value: key,
      url: origin,
      secure: true,
      httpOnly: true,
      sameSite: "Lax",
    },
  ]);
}
