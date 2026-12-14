import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import path from "node:path";
import { z } from "zod";
import type { JsonValue } from "@/lib/json-value";
import type { Page } from "@playwright/test";
import { createLoopbackTlsCertificate } from "./fake-gitlab";

const identitySchema = z.object({
  id: z.number().int().positive(),
  login: z.string().min(1),
  email: z.email().nullable(),
  verified: z.boolean().default(true),
  refuse: z.boolean().default(false),
  githubInstallationId: z.number().int().positive().default(42),
});
export type FakeForgeIdentity = z.input<typeof identitySchema>;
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
  const identities = new Map<string, Identity>();
  const grants = new Map<string, Grant>();
  const tokens = new Map<string, Grant>();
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
          id: 1,
          slug: "unc-e2e",
          name: "unc e2e",
          html_url: "https://github.com/apps/unc-e2e",
          owner: { login: "e2e-owner", type: "Organization" },
          permissions: { contents: "write", metadata: "read" },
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
          permissions: { contents: "write", metadata: "read" },
          events: ["push"],
        });
        return;
      }
      if (/^\/app\/installations\/\d+\/access_tokens$/.test(url.pathname)) {
        json(201, {
          token: "e2e-installation",
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
          permissions: { contents: "write", metadata: "read" },
          repository_selection: "selected",
        });
        return;
      }
      if (
        url.pathname === "/installation/repositories" &&
        request.headers.authorization === "Bearer e2e-installation"
      ) {
        json(200, {
          repositories: [
            { id: 1, full_name: "e2e-owner/web-app", private: true, default_branch: "main" },
            { id: 2, full_name: "e2e-owner/api", private: false, default_branch: "develop" },
          ],
        });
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
