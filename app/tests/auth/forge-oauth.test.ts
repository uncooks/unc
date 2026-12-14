import { POST as trpcPost } from "@/app/api/trpc/[trpc]/route";
import { POST as signupWithInvitation } from "@/app/api/invitations/[token]/sign-up/route";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { handleUncCloudCallback } from "@/server/unc-cloud/callback";
import { UNC_CLOUD_PATHS } from "@/server/unc-cloud/protocol";
import { encryptUncCloudSettingSecret } from "@/server/unc-cloud/settings";
import { getUncCloudAccessToken } from "@/server/unc-cloud/user-token";
import { instanceSettings, members } from "@/server/db/schema";
import {
  externalCauseGate,
  recordExternalFailure,
  externalFailureReport,
  registerExternalWorkKind,
} from "@/server/external-failure";
import { GitProviderError } from "@/server/git/errors";
import { externalFailureCauses } from "@/server/db/schema";
import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthGetter, getAuth, type AppAuth } from "@/server/auth/auth";
import type { JsonValue } from "@/lib/json-value";
import { manualSignUp } from "@/server/auth/manual-signup";
import { verificationUrl } from "@/server/email/auth-emails";
import type { BetterAuthPlugin } from "better-auth";
import {
  registerAuthExtension,
  type AccessGate,
  type AccessGateDecision,
  type OAuthSignupHook,
  type VerifiedForgeOAuth,
} from "@/server/auth/extensions";
import {
  readVerifiedForgeOAuth,
  runWithForgeOAuthContext,
} from "@/server/auth/forge-oauth-context";
import { buildForgeOAuthProviders } from "@/server/auth/forge-oauth-providers";
import {
  getForgeTokenMinter,
  InAppForgeTokenMinter,
  type ForgeOAuthProvider,
  type ForgeUserToken,
} from "@/server/git/forge-token-minter";
import { storeGithubAppConversion } from "@/server/git/github-app/manifest";
import { encryptGitlabInstanceSecret } from "@/server/app-secrets";
import { bumpAuthConfigRevision } from "@/server/auth/auth-config-revision";
import {
  accountIntegrations,
  credentialAccounts,
  users,
  sessions,
  onboardingProgress,
  emailOutbox,
  verifications,
} from "@/server/db/schema";
import { resetServerEnvCache } from "@/env/server";
import { appRouter } from "@/server/trpc/router";
import { createTRPCContext } from "@/server/trpc/context";
import {
  handleGithubAppSetupCallback,
  startGithubAppInstall,
} from "@/server/git/github-app/install";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import {
  createFakeGithubApp,
  FAKE_GITHUB_API,
  FAKE_GITHUB_APP_CREDENTIALS,
} from "../helpers/fake-github-app";
import { signUpAndCreateOrganization } from "../helpers/fixtures";

const fetchProfile = vi.hoisted(() =>
  vi.fn<typeof import("@/server/network/public-fetch").publicFetch>(),
);
vi.mock(import("@/server/network/public-fetch"), async (original) => ({
  ...(await original()),
  publicFetch: fetchProfile,
}));
let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
let auth: AppAuth;
let headers: Headers;
let userId: string;
let organizationId: string;
let forgeEmail: string | null;
let verified: boolean;
let login: string;
let grantedScope: string | null;
let forgeUserId: number;
let gitlabUserId: number;
let githubCreatedAt: string | undefined;
let restoreRegistry: (() => void) | undefined;
const instanceId = "b07b74ad-dd0f-49c9-9c94-e8682f387491";
const selfHosted = `gitlab:${instanceId}`;
const origin = "http://localhost:3000";

beforeEach(async () => {
  ({ db, pglite } = await createTestDatabase());
  ({ headers, userId, organizationId } = await signUpAndCreateOrganization({
    auth: await getAuth(),
    email: "local@example.com",
    password: "password12345",
    handle: "local",
    organizationHandle: "local-org",
  }));
  vi.stubEnv("GITLAB_COM_OAUTH_CLIENT_ID", "gitlab-client");
  vi.stubEnv("GITLAB_COM_OAUTH_CLIENT_SECRET", "gitlab-secret");
  resetServerEnvCache();
  await storeGithubAppConversion(
    db,
    githubAppConversion(FAKE_GITHUB_APP_CREDENTIALS.appId, FAKE_GITHUB_APP_CREDENTIALS.clientId),
    userId,
  );
  await db.transaction(async (tx) => {
    await tx.insert(accountIntegrations).values({
      id: instanceId,
      accountId: organizationId,
      provider: "gitlab_instance",
      displayName: "GitLab",
      externalId: "gitlab.example.com",
      config: {
        applicationId: "self-client",
        clientSecretCiphertext: encryptGitlabInstanceSecret(instanceId, "self-secret"),
      },
    });
    await bumpAuthConfigRevision(tx);
  });
  forgeEmail = "local@example.com";
  verified = true;
  login = "forge-login";
  grantedScope = "openid email read_user write_repository";
  forgeUserId = 101;
  gitlabUserId = 202;
  githubCreatedAt = undefined;
  vi.spyOn(getForgeTokenMinter(), "exchangeOAuthCode").mockImplementation(({ provider }) =>
    exchanged(provider, {
      accessToken: "fresh-access-token",
      refreshToken: "fresh-refresh-token",
      accessTokenExpiresAt: new Date(Date.now() + 3600_000),
      refreshTokenExpiresAt: new Date(Date.now() + 86400_000),
      scope: grantedScope,
    }),
  );
  fetchProfile.mockImplementation((input) => {
    const url = String(input);
    if (new URL(url).pathname === "/user/emails")
      return Promise.resolve(
        Response.json(forgeEmail ? [{ email: forgeEmail, primary: true, verified }] : []),
      );
    if (url.includes("api.github.com"))
      return Promise.resolve(
        Response.json({
          id: forgeUserId,
          login,
          name: "Forge User",
          avatar_url: "https://avatars.example.com/user",
          created_at: githubCreatedAt,
        }),
      );
    return Promise.resolve(
      Response.json({
        id: gitlabUserId,
        username: login,
        name: "Forge User",
        email: forgeEmail,
        confirmed_at: verified ? "2026-01-01T00:00:00Z" : null,
      }),
    );
  });
  auth = await getAuth();
});
afterEach(async () => {
  restoreRegistry?.();
  restoreRegistry = undefined;
  vi.restoreAllMocks();
  fetchProfile.mockReset();
  vi.unstubAllEnvs();
  resetServerEnvCache();
  await destroyTestDatabase(pglite);
});

/** The fake App's key signs App JWTs; the fake GitHub API does not verify them. */
function githubAppConversion(appId: number, clientId: string) {
  return {
    id: appId,
    slug: `unc-${String(appId)}`,
    name: "unc",
    client_id: clientId,
    client_secret: FAKE_GITHUB_APP_CREDENTIALS.clientSecret,
    webhook_secret: null,
    pem: FAKE_GITHUB_APP_CREDENTIALS.privateKey,
    html_url: `https://github.com/apps/unc-${String(appId)}`,
    owner: { login: "unc", type: "Organization" as const },
    permissions: {},
    events: [],
  };
}
/** A code exchange performed by the OAuth client configured in `beforeEach`. */
function exchanged(
  provider: ForgeOAuthProvider,
  token: Omit<ForgeUserToken, "clientId">,
): Promise<ForgeUserToken> {
  const clientId =
    provider === "github"
      ? FAKE_GITHUB_APP_CREDENTIALS.clientId
      : provider === "gitlab"
        ? "gitlab-client"
        : "self-client";
  return Promise.resolve({ clientId, ...token });
}
function handle(request: Request) {
  return runWithForgeOAuthContext(() => auth.handler(request));
}
async function begin(
  provider: string,
  link = false,
  additionalData?: Record<string, string>,
  urls: { callbackURL: string; errorCallbackURL: string } = {
    callbackURL: `${origin}/done`,
    errorCallbackURL: `${origin}/login?provider=${provider}`,
  },
  extraBody?: Record<string, JsonValue>,
) {
  const response = await handle(
    new Request(`${origin}/api/auth/${link ? "link-social" : "sign-in/social"}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: origin,
        ...(link ? { Cookie: headers.get("cookie") ?? "" } : {}),
      },
      body: JSON.stringify({
        provider,
        callbackURL: urls.callbackURL,
        errorCallbackURL: urls.errorCallbackURL,
        additionalData,
        ...extraBody,
      }),
    }),
  );
  expect(response.status).toBe(200);
  const payload = (await response.json()) as { url: string };
  const authorize = new URL(payload.url);
  const state = authorize.searchParams.get("state");
  if (!state) throw new Error("Missing OAuth state");
  const cookie = [
    ...response.headers.getSetCookie().map((value) => value.split(";")[0]),
    ...(link ? [headers.get("cookie") ?? ""] : []),
  ].join("; ");
  return { state, cookie, authorize };
}
function callback(provider: string, state: string, cookie: string, code = "callback-code") {
  return handle(
    new Request(`${origin}/api/auth/callback/${provider}?${new URLSearchParams({ code, state })}`, {
      headers: { Cookie: cookie },
    }),
  );
}
async function roundTrip(provider: string, link = false) {
  const started = await begin(provider, link);
  return callback(provider, started.state, started.cookie);
}
async function linkRows() {
  return db
    .select()
    .from(credentialAccounts)
    .where(and(eq(credentialAccounts.userId, userId), eq(credentialAccounts.providerId, "github")));
}

it("builds each configured provider with PKCE, sign-up refusal, correct scopes and callback URI", async () => {
  const providers = (await auth.$context).socialProviders;
  expect(providers.map((provider) => provider.id)).toEqual(["github", "gitlab", selfHosted]);
  const started = await begin("gitlab");
  expect(started.authorize.searchParams.get("scope")?.split(" ").sort()).toEqual([
    "email",
    "openid",
    "read_user",
    "write_repository",
  ]);
  expect(started.authorize.searchParams.get("redirect_uri")).toBe(
    `${origin}/api/auth/callback/gitlab`,
  );
  expect(started.authorize.searchParams.get("code_challenge_method")).toBe("S256");
  expect(started.authorize.searchParams.get("code_challenge")).toBeTruthy();
  expect(
    buildForgeOAuthProviders({
      github: null,
      gitlabCom: null,
      gitlabInstances: [],
      privateForgeHosts: [],
    }),
  ).toEqual([]);
});

it("rebuilds the cached GitLab profile policy when an instance admin saves rules", async () => {
  vi.stubEnv("UNC_INSTANCE_ADMIN_EMAILS", "local@example.com");
  resetServerEnvCache();
  const admin = appRouter.createCaller(await createTRPCContext(headers));
  await admin.instanceAdmin.privateForgeHosts.set({
    rules: [{ hostname: "gitlab.example.com", cidrs: ["10.0.0.0/8"] }],
  });
  const getCachedAuth = createAuthGetter(db);
  auth = await getCachedAuth();
  await roundTrip(selfHosted, true);
  expect(fetchProfile).toHaveBeenLastCalledWith(
    "https://gitlab.example.com/api/v4/user",
    expect.anything(),
    expect.objectContaining({
      privateHostAllowlist: [{ hostname: "gitlab.example.com", cidrs: ["10.0.0.0/8"] }],
    }),
  );

  await admin.instanceAdmin.privateForgeHosts.set({ rules: [] });
  const rebuilt = await getCachedAuth();
  expect(rebuilt).not.toBe(auth);
  auth = rebuilt;
  await roundTrip(selfHosted);
  expect(fetchProfile).toHaveBeenLastCalledWith(
    "https://gitlab.example.com/api/v4/user",
    expect.anything(),
    expect.objectContaining({ privateHostAllowlist: [] }),
  );
});

it("resolves the minter policy with the supplied executor and refreshes with no reread", async () => {
  const minter = new InAppForgeTokenMinter();
  const rules = [{ hostname: "gitlab.example.com", cidrs: ["10.20.0.0/16"] }];
  const client = await db.transaction(async (tx) => {
    await tx.insert(instanceSettings).values({ key: "private_forge_hosts", value: { rules } });
    return minter.resolveOAuthClient(selfHosted, tx);
  });
  await db.delete(instanceSettings).where(eq(instanceSettings.key, "private_forge_hosts"));
  fetchProfile.mockResolvedValueOnce(Response.json({ access_token: "next-access-token" }));
  await expect(
    minter.refreshOAuthToken({ client, refreshToken: "refresh-token" }),
  ).resolves.toMatchObject({
    accessToken: "next-access-token",
  });
  expect(fetchProfile).toHaveBeenLastCalledWith(
    "https://gitlab.example.com/oauth/token",
    expect.anything(),
    expect.objectContaining({ privateHostAllowlist: rules }),
  );
});

describe("forge admission through Better Auth callbacks", () => {
  it("stores GitHub account creation time and preserves it when the profile omits it", async () => {
    githubCreatedAt = "2011-01-25T18:44:36Z";
    const createdAt = new Date(githubCreatedAt);
    expect((await roundTrip("github", true)).headers.get("location")).toBe(`${origin}/done`);
    expect((await linkRows())[0]?.forgeCreatedAt).toEqual(createdAt);

    githubCreatedAt = undefined;
    expect((await roundTrip("github")).headers.get("location")).toBe(`${origin}/done`);
    expect((await linkRows())[0]?.forgeCreatedAt).toEqual(createdAt);
  });

  it("sets GitHub account creation time on an existing link and ignores invalid dates", async () => {
    expect((await roundTrip("github", true)).headers.get("location")).toBe(`${origin}/done`);
    expect((await linkRows())[0]?.forgeCreatedAt).toBeNull();

    githubCreatedAt = "2011-01-25T18:44:36Z";
    const createdAt = new Date(githubCreatedAt);
    expect((await roundTrip("github")).headers.get("location")).toBe(`${origin}/done`);
    expect((await linkRows())[0]?.forgeCreatedAt).toEqual(createdAt);

    githubCreatedAt = "not-a-date";
    expect((await roundTrip("github")).headers.get("location")).toBe(`${origin}/done`);
    expect((await linkRows())[0]?.forgeCreatedAt).toEqual(createdAt);
  });

  it.each(["github", "gitlab"])(
    "requires an explicit first %s link and encrypts the returned tokens",
    async (provider) => {
      const refused = await roundTrip(provider);
      expect(new URL(refused.headers.get("location") ?? origin).searchParams.get("error")).toBe(
        "no_linked_user",
      );
      expect(
        await db
          .select()
          .from(credentialAccounts)
          .where(eq(credentialAccounts.providerId, provider)),
      ).toEqual([]);
      const response = await roundTrip(provider, true);
      expect(response.headers.get("location")).toBe(`${origin}/done`);
      const rows = await db
        .select()
        .from(credentialAccounts)
        .where(eq(credentialAccounts.providerId, provider));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        userId,
        accountId: provider === "github" ? "101" : "202",
        forgeLogin: login,
      });
      expect(rows[0]?.accessToken).toMatch(/^as1\./);
      expect(rows[0]?.refreshToken).toMatch(/^as1\./);
      expect(await db.select().from(users)).toHaveLength(1);
    },
  );
  it.each(["github", "gitlab", selfHosted])(
    "refuses an unverified or untrusted implicit identity from %s",
    async (provider) => {
      verified = provider === selfHosted;
      const response = await roundTrip(provider);
      expect(new URL(response.headers.get("location") ?? origin).searchParams.get("error")).toBe(
        "no_linked_user",
      );
      expect(
        await db
          .select()
          .from(credentialAccounts)
          .where(eq(credentialAccounts.providerId, provider)),
      ).toHaveLength(0);
      expect(await db.select().from(users)).toHaveLength(1);
    },
  );
  it.each(["user.create", "emailed invitation"])(
    "cannot provision a password via %s before forge sign-in",
    async (entry) => {
      const caller = appRouter.createCaller(await createTRPCContext(headers));
      const email = "invitee@example.com";
      const password = "not-the-invitees-password";
      if (entry === "user.create") {
        const requestHeaders = new Headers(headers);
        requestHeaders.set("content-type", "application/json");
        const response = await trpcPost(
          new Request(`${origin}/api/trpc/user.create`, {
            method: "POST",
            headers: requestHeaders,
            body: JSON.stringify({ json: { email, password, handle: "invitee", role: "member" } }),
          }),
        );
        expect(response.status).toBe(404);
      } else {
        vi.stubEnv("EMAIL_BACKEND", "log");
        vi.stubEnv("EMAIL_FROM", "unc@example.com");
        resetServerEnvCache();
        const invite = await caller.invitation.create({
          accountId: organizationId,
          identifier: email,
          role: "member",
        });
        expect(invite.emailed).toBe(true);
        const response = await signupWithInvitation(
          new Request(origin, {
            method: "POST",
            body: JSON.stringify({ password, handle: "invitee" }),
          }),
          { params: Promise.resolve({ token: invite.id }) },
        );
        expect(response.status).toBe(404);
      }
      forgeEmail = email;
      const before = await db.select().from(sessions);
      const callback = await roundTrip("github");
      expect(new URL(callback.headers.get("location") ?? origin).searchParams.get("error")).toBe(
        "signup_disabled",
      );
      await expect(auth.api.signInEmail({ body: { email, password } })).rejects.toMatchObject({
        status: "UNAUTHORIZED",
      });
      expect(await linkRows()).toHaveLength(0);
      expect(await db.select().from(users).where(eq(users.email, email))).toEqual([]);
      expect(await db.select().from(sessions)).toEqual(before);
    },
  );
  it("keeps Better Auth's local email-verification gate", async () => {
    await db.update(users).set({ emailVerified: false }).where(eq(users.id, userId));
    const response = await roundTrip("github");
    expect(new URL(response.headers.get("location") ?? origin).searchParams.get("error")).toBe(
      "account_not_linked",
    );
    expect(await linkRows()).toHaveLength(0);
  });
  it.each(["github", "gitlab", selfHosted])(
    "explicitly links %s with no forge email",
    async (provider) => {
      forgeEmail = null;
      verified = false;
      const response = await roundTrip(provider, true);
      expect(response.headers.get("location")).toBe(`${origin}/done`);
      expect(
        await db
          .select()
          .from(credentialAccounts)
          .where(eq(credentialAccounts.providerId, provider)),
      ).toHaveLength(1);
      expect((await db.select().from(users))[0]?.email).toBe("local@example.com");
    },
  );
  it.each([
    ["github", null],
    ["github", "changed@example.com"],
    ["gitlab", null],
    ["gitlab", "changed@example.com"],
  ] as const)(
    "signs into an existing %s link with fresh unverified email %s",
    async (provider, email) => {
      expect((await roundTrip(provider, true)).headers.get("location")).toBe(`${origin}/done`);
      forgeEmail = email;
      verified = false;
      login = "renamed-login";
      expect((await roundTrip(provider)).headers.get("location")).toBe(`${origin}/done`);
      const [linked] = await db
        .select()
        .from(credentialAccounts)
        .where(eq(credentialAccounts.providerId, provider));
      expect(linked?.forgeLogin).toBe(login);
      expect(linked?.accountId).toBe(provider === "github" ? "101" : "202");
      expect((await db.select().from(users))[0]?.email).toBe("local@example.com");
    },
  );
  it.each([
    ["github", null],
    ["github", "new@example.com"],
    ["gitlab", null],
    ["gitlab", "new@example.com"],
  ] as const)(
    "refuses a new %s identity with email %s and creates no user, link or session",
    async (provider, email) => {
      forgeEmail = email;
      const beforeSessions = await db.select().from(sessions);
      const response = await roundTrip(provider);
      expect(new URL(response.headers.get("location") ?? origin).searchParams.get("error")).toBe(
        "signup_disabled",
      );
      expect(
        await db
          .select()
          .from(credentialAccounts)
          .where(eq(credentialAccounts.providerId, provider)),
      ).toHaveLength(0);
      expect(await db.select().from(users)).toHaveLength(1);
      expect(await db.select().from(sessions)).toEqual(beforeSessions);
      expect(
        response.headers
          .getSetCookie()
          .some((cookie) => cookie.startsWith("better-auth.session_token=")),
      ).toBe(false);
    },
  );
  it("refuses a removed self-hosted instance even on a prepared auth instance", async () => {
    const started = await begin(selfHosted, true);
    await db.delete(accountIntegrations).where(eq(accountIntegrations.id, instanceId));
    const response = await callback(selfHosted, started.state, started.cookie);
    expect(new URL(response.headers.get("location") ?? origin).searchParams.get("error")).toBe(
      "no_linked_user",
    );
  });
});

it("stores the latest grant on creation, narrower re-sign-in and relink, after Better Auth's scope merge", async () => {
  await roundTrip("gitlab", true);
  const row = () =>
    db.select().from(credentialAccounts).where(eq(credentialAccounts.providerId, "gitlab"));
  expect((await row())[0]?.scope).toBe("email,openid,read_user,write_repository");
  grantedScope = "read_user";
  await roundTrip("gitlab");
  expect((await row())[0]?.scope).toBe("read_user");
  grantedScope = "email";
  await roundTrip("gitlab", true);
  expect((await row())[0]?.scope).toBe("email");
  grantedScope = null;
  await roundTrip("gitlab");
  expect((await row())[0]?.scope).toBe("email,openid,read_user,write_repository");
});

it("binds state to the provider before token exchange and ignores client additionalData", async () => {
  const exchange = vi.spyOn(getForgeTokenMinter(), "exchangeOAuthCode");
  let started = await begin(selfHosted, false, { providerId: "github", serverContext: "github" });
  let response = await callback("github", started.state, started.cookie);
  expect(new URL(response.headers.get("location") ?? origin).searchParams.get("error")).toBe(
    "invalid_code",
  );
  expect(exchange).not.toHaveBeenCalled();
  started = await begin("github", true, { providerId: selfHosted });
  response = await callback(selfHosted, started.state, started.cookie);
  expect(new URL(response.headers.get("location") ?? origin).searchParams.get("error")).toBe(
    "invalid_code",
  );
  expect(exchange).not.toHaveBeenCalled();
  started = await begin("github", true, { providerId: selfHosted });
  response = await callback("github", started.state, started.cookie);
  expect(response.headers.get("location")).toBe(`${origin}/done`);
  expect(exchange).toHaveBeenCalledTimes(1);
  const verifier = exchange.mock.calls[0]?.[0].codeVerifier;
  if (!verifier) throw new Error("Missing exchanged proof key");
  expect(createHash("sha256").update(verifier).digest("base64url")).toBe(
    started.authorize.searchParams.get("code_challenge"),
  );
  expect(exchange.mock.calls[0]?.[0]).toMatchObject({
    provider: "github",
    redirectUri: `${origin}/api/auth/callback/github`,
  });
});

it("refuses replayed or modified state without another token exchange", async () => {
  const exchange = vi.spyOn(getForgeTokenMinter(), "exchangeOAuthCode");
  const started = await begin("github", true);
  const wrong = await callback("github", `${started.state}changed`, started.cookie);
  expect(wrong.headers.get("location")).not.toBe(`${origin}/done`);
  expect(exchange).not.toHaveBeenCalled();
  expect((await callback("github", started.state, started.cookie)).headers.get("location")).toBe(
    `${origin}/done`,
  );
  const replayed = await callback("github", started.state, started.cookie);
  expect(replayed.headers.get("location")).not.toBe(`${origin}/done`);
  expect(exchange).toHaveBeenCalledTimes(1);
});

it.each(["get-access-token", "refresh-token", "account-info", "unlink-account", "update-user"])(
  "disables the public %s endpoint",
  async (path) => {
    for (const method of ["GET", "POST"])
      expect((await handle(new Request(`${origin}/api/auth/${path}`, { method }))).status).toBe(
        404,
      );
  },
);

it("refuses a signed-in avatar write through update-user, leaving users.image alone", async () => {
  const res = await handle(
    new Request(`${origin}/api/auth/update-user`, {
      method: "POST",
      headers: { ...Object.fromEntries(headers), "content-type": "application/json", origin },
      body: JSON.stringify({ image: "https://external.example/avatar.svg", name: "renamed" }),
    }),
  );
  expect(res.status).toBe(404);
  const [row] = await db
    .select({ image: users.image, name: users.name })
    .from(users)
    .where(eq(users.id, userId));
  expect(row?.image).toBeNull();
  expect(row?.name).not.toBe("renamed");
});

it("refreshes two independent warm caches after instance creation and organization deletion", async () => {
  const first = createAuthGetter(db);
  const second = createAuthGetter(db);
  const warmFirst = await first();
  const warmSecond = await second();
  expect(warmFirst).not.toBe(warmSecond);
  expect(
    (await warmSecond.$context).socialProviders.some((provider) => provider.id === selfHosted),
  ).toBe(true);
  const caller = appRouter.createCaller(await createTRPCContext(headers));
  const prepared = await caller.accountGitlabInstance.prepare({ accountId: organizationId });
  await caller.accountGitlabInstance.create({
    accountId: organizationId,
    id: prepared.id,
    hostUrl: "8.8.8.8",
    applicationId: "another-client",
    clientSecret: "another-secret",
  });
  expect(
    (await (await first()).$context).socialProviders.some(
      (provider) => provider.id === `gitlab:${prepared.id}`,
    ),
  ).toBe(true);
  expect(
    (await (await second()).$context).socialProviders.some(
      (provider) => provider.id === `gitlab:${prepared.id}`,
    ),
  ).toBe(true);
  await caller.account.delete({ accountId: organizationId });
  expect((await (await first()).$context).socialProviders.map((provider) => provider.id)).toEqual([
    "github",
    "gitlab",
  ]);
  expect((await (await second()).$context).socialProviders.map((provider) => provider.id)).toEqual([
    "github",
    "gitlab",
  ]);
});

it("refuses implicit linking to a user whose address equals the missing-email placeholder", async () => {
  forgeEmail = null;
  await db.update(users).set({ email: "101@github.forge.invalid" }).where(eq(users.id, userId));
  const response = await roundTrip("github");
  expect(new URL(response.headers.get("location") ?? origin).searchParams.get("error")).toBe(
    "no_linked_user",
  );
  expect(await linkRows()).toHaveLength(0);
});

it("records an empty GitHub App scope without adding OAuth scopes", async () => {
  grantedScope = "";
  const started = await begin("github", true);
  expect(started.authorize.searchParams.get("scope")).toBeNull();
  expect((await callback("github", started.state, started.cookie)).headers.get("location")).toBe(
    `${origin}/done`,
  );
  expect((await linkRows())[0]?.scope).toBe("");
});

it.each(["github", "gitlab"])(
  "preserves user A's %s identity when user B attempts to link it",
  async (provider) => {
    expect((await roundTrip(provider, true)).headers.get("location")).toBe(`${origin}/done`);
    const before = await db
      .select()
      .from(credentialAccounts)
      .where(eq(credentialAccounts.providerId, provider));
    const other = await signUpAndCreateOrganization({
      auth,
      email: "other@example.com",
      password: "password12345",
      handle: "other",
      organizationHandle: "other-org",
    });
    headers = other.headers;
    const response = await roundTrip(provider, true);
    expect(new URL(response.headers.get("location") ?? origin).searchParams.get("error")).toBe(
      "account_already_linked_to_different_user",
    );
    expect(
      await db.select().from(credentialAccounts).where(eq(credentialAccounts.providerId, provider)),
    ).toEqual(before);
    expect(
      await db
        .select()
        .from(credentialAccounts)
        .where(
          and(
            eq(credentialAccounts.providerId, provider),
            eq(credentialAccounts.userId, other.userId),
          ),
        ),
    ).toEqual([]);
  },
);

it("admits only one concurrent callback for a single state before code exchange", async () => {
  await roundTrip("github", true);
  const exchange = vi.spyOn(getForgeTokenMinter(), "exchangeOAuthCode");
  exchange.mockClear();
  const started = await begin("github");
  const beforeSessions = await db.select().from(sessions);
  const responses = await Promise.all([
    callback("github", started.state, started.cookie, "first-code"),
    callback("github", started.state, started.cookie, "second-code"),
  ]);
  expect(exchange).toHaveBeenCalledTimes(1);
  expect(
    responses.filter((response) => response.headers.get("location") === `${origin}/done`),
  ).toHaveLength(1);
  const loser = responses.find((response) => response.headers.get("location") !== `${origin}/done`);
  expect(new URL(loser?.headers.get("location") ?? origin).searchParams.get("error")).toBe(
    "state_mismatch",
  );
  expect(
    responses.filter((response) =>
      response.headers
        .getSetCookie()
        .some((cookie) => cookie.startsWith("better-auth.session_token=")),
    ),
  ).toHaveLength(1);
  expect(await db.select().from(sessions)).toHaveLength(beforeSessions.length + 1);
});

it("reconnects a revoked, unexpired GitHub token and then installs the App", async () => {
  const github = createFakeGithubApp();
  github.install(42, { login: "acme", repos: [{ id: 7, fullName: "acme/api" }] });
  expect((await roundTrip("github", true)).headers.get("location")).toBe(`${origin}/done`);
  const [linked] = await linkRows();
  expect(linked?.accessTokenExpiresAt?.getTime()).toBeGreaterThan(Date.now());
  const session = await auth.api.getSession({ headers });
  const sessionId = session?.session.id ?? "";
  const setup = async () => {
    const url = await startGithubAppInstall(db, {
      accountId: organizationId,
      userId,
      sessionId,
      slug: "unc",
    });
    return handleGithubAppSetupCallback({
      db,
      session: { userId, sessionId },
      installationId: "42",
      setupAction: "install",
      state: new URL(url).searchParams.get("state"),
      github: github.deps,
    });
  };
  // GitHub revoked the authorization; the stored token has not expired.
  expect(await setup()).toBe(
    "/home?accountSlug=local-org&settings=org-integrations&githubApp=link_reauth",
  );
  expect(
    await db
      .select()
      .from(accountIntegrations)
      .where(eq(accountIntegrations.provider, "github_app")),
  ).toEqual([]);

  const reconnectUrls = {
    callbackURL: `${origin}/home?accountSlug=local-org&settings=org-integrations&githubApp=linked`,
    errorCallbackURL: `${origin}/home?accountSlug=local-org&settings=org-integrations&githubApp=link_failed`,
  };
  forgeUserId = 303;
  let started = await begin("github", true, undefined, reconnectUrls);
  const refused = await callback("github", started.state, started.cookie);
  expect(refused.headers.get("location")).toContain("githubApp=link_failed");
  expect(await linkRows()).toEqual([linked]);

  forgeUserId = 101;
  vi.spyOn(getForgeTokenMinter(), "exchangeOAuthCode").mockImplementation(({ provider }) =>
    exchanged(provider, {
      accessToken: "reconnected-access-token",
      refreshToken: "reconnected-refresh-token",
      accessTokenExpiresAt: new Date(Date.now() + 3600_000),
      refreshTokenExpiresAt: new Date(Date.now() + 86400_000),
      scope: "",
    }),
  );
  github.userTokens.set("reconnected-access-token", [42]);
  started = await begin("github", true, undefined, reconnectUrls);
  expect((await callback("github", started.state, started.cookie)).headers.get("location")).toBe(
    reconnectUrls.callbackURL,
  );
  const [reconnected] = await linkRows();
  expect(reconnected?.id).toBe(linked?.id);
  expect(reconnected?.accountId).toBe("101");
  expect(reconnected?.accessToken).not.toBe(linked?.accessToken);

  expect(await setup()).toBe(
    "/home?accountSlug=local-org&settings=org-integrations&githubApp=installed&githubAppLogin=acme",
  );
  expect(
    await db
      .select()
      .from(accountIntegrations)
      .where(eq(accountIntegrations.provider, "github_app")),
  ).toHaveLength(1);
});

it("asks to reconnect a link issued by a replaced GitHub App, then installs the new App", async () => {
  const github = createFakeGithubApp();
  github.install(42, { login: "acme", repos: [{ id: 7, fullName: "acme/api" }] });
  expect((await roundTrip("github", true)).headers.get("location")).toBe(`${origin}/done`);
  const [original] = await linkRows();
  if (!original) throw new Error("Missing link");
  expect(original.oauthClientId).toBe(FAKE_GITHUB_APP_CREDENTIALS.clientId);
  // A link stored before issuers were recorded: unexpired access token, old refresh token.
  await db
    .update(credentialAccounts)
    .set({ oauthClientId: null })
    .where(eq(credentialAccounts.id, original.id));
  expect(original.accessTokenExpiresAt?.getTime()).toBeGreaterThan(Date.now());
  await db.transaction(async (tx) => {
    await tx.delete(instanceSettings).where(eq(instanceSettings.key, "github_app"));
    await bumpAuthConfigRevision(tx);
  });
  await storeGithubAppConversion(db, githubAppConversion(4243, "Iv1.replacement"), userId);
  auth = await getAuth();
  // The previous App's token reaches only the previous App's installations.
  github.userTokens.set("fresh-access-token", []);
  const tokenRequests: URLSearchParams[] = [];
  // The replacement App comes from the effective credential loader, not a fixed fake.
  const minter = new InAppForgeTokenMinter({
    db,
    apiOrigin: FAKE_GITHUB_API,
    fetch: (input, init) => {
      if (new URL(input).origin !== "https://github.com") return github.fetch(input, init);
      if (!(init.body instanceof URLSearchParams)) throw new Error("Unexpected token request");
      tokenRequests.push(init.body);
      return Promise.resolve(Response.json({ error: "bad_refresh_token" }));
    },
  });
  const session = await auth.api.getSession({ headers });
  const sessionId = session?.session.id ?? "";
  const setup = async () => {
    const url = await startGithubAppInstall(db, {
      accountId: organizationId,
      userId,
      sessionId,
      slug: "unc-4243",
    });
    return handleGithubAppSetupCallback({
      db,
      session: { userId, sessionId },
      installationId: "42",
      setupAction: "install",
      state: new URL(url).searchParams.get("state"),
      github: { ...github.deps, minter },
    });
  };
  expect(await setup()).toBe(
    "/home?accountSlug=local-org&settings=org-integrations&githubApp=link_reauth",
  );
  expect(tokenRequests.map((body) => [body.get("client_id"), body.get("refresh_token")])).toEqual([
    ["Iv1.replacement", "fresh-refresh-token"],
  ]);
  expect(github.requests.filter((request) => request.path === "/user/installations")).toEqual([]);

  // The replacement App issues non-expiring tokens: nothing of the previous grant survives.
  vi.spyOn(getForgeTokenMinter(), "exchangeOAuthCode").mockResolvedValue({
    clientId: "Iv1.replacement",
    accessToken: "replacement-access-token",
    refreshToken: null,
    accessTokenExpiresAt: null,
    refreshTokenExpiresAt: null,
    scope: "",
  });
  github.userTokens.set("replacement-access-token", [42]);
  const reconnectUrls = {
    callbackURL: `${origin}/home?accountSlug=local-org&settings=org-integrations&githubApp=linked`,
    errorCallbackURL: `${origin}/home?accountSlug=local-org&settings=org-integrations&githubApp=link_failed`,
  };
  const started = await begin("github", true, undefined, reconnectUrls);
  expect((await callback("github", started.state, started.cookie)).headers.get("location")).toBe(
    reconnectUrls.callbackURL,
  );
  const [reconnected] = await linkRows();
  expect(reconnected).toMatchObject({
    id: original.id,
    oauthClientId: "Iv1.replacement",
    refreshToken: null,
    accessTokenExpiresAt: null,
    refreshTokenExpiresAt: null,
  });

  expect(await setup()).toBe(
    "/home?accountSlug=local-org&settings=org-integrations&githubApp=installed&githubAppLogin=acme",
  );
  expect(tokenRequests).toHaveLength(1);
  expect(
    await db
      .select()
      .from(accountIntegrations)
      .where(eq(accountIntegrations.provider, "github_app")),
  ).toHaveLength(1);
});

it("records onboarding failure only after session-bound OAuth validation and clears reauth on credential write", async () => {
  await roundTrip("github", true);
  const originalLink = await linkRows();
  await db.insert(onboardingProgress).values({
    userId,
    accountId: organizationId,
    step: "git",
    lastGithubOutcome: { step: "link", code: "link_reauth" },
  });
  const progress = async () => (await db.select().from(onboardingProgress))[0];
  const before = await progress();
  for (const state of ["", "invalid-state"]) {
    await callback("github", state, headers.get("cookie") ?? "");
    expect(await progress()).toEqual(before);
  }
  const started = await begin("github", true);
  const denied = (state: string, cookie: string) =>
    handle(
      new Request(
        `${origin}/api/auth/callback/github?${new URLSearchParams({ state, error: "access_denied" })}`,
        { headers: { Cookie: cookie } },
      ),
    );
  await denied(started.state, headers.get("cookie") ?? "");
  expect(await progress()).toEqual(before);
  const wrongSession = await begin("github", true);
  const otherSession = await auth.api.signInEmail({
    body: { email: "local@example.com", password: "password12345" },
    asResponse: true,
  });
  const otherCookie = otherSession.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
  const stateCookies = wrongSession.cookie
    .split("; ")
    .filter((part) => !part.startsWith("better-auth.session_token="));
  await denied(wrongSession.state, [...stateCookies, otherCookie].join("; "));
  expect(await progress()).toEqual(before);
  const valid = await begin("github", true);
  await denied(valid.state, valid.cookie);
  expect((await progress())?.lastGithubOutcome).toEqual({
    step: "link",
    code: "link_reauth",
    linkFailed: true,
  });
  expect(await linkRows()).toEqual(originalLink);
  const failed = await progress();
  await denied(valid.state, valid.cookie);
  expect(await progress()).toEqual(failed);
  const relink = await begin("github", true);
  await callback("github", relink.state, relink.cookie);
  expect((await progress())?.lastGithubOutcome).toBeNull();
});

// https://docs.github.com/en/rest/users/emails#list-email-addresses-for-the-authenticated-user
describe("GitHub email pagination", () => {
  function githubProvider() {
    const provider = buildForgeOAuthProviders({
      github: FAKE_GITHUB_APP_CREDENTIALS,
      gitlabCom: null,
      gitlabInstances: [],
      privateForgeHosts: [],
    })[0];
    if (!provider?.getUserInfo) throw new Error("Missing GitHub profile reader");
    return provider.getUserInfo;
  }
  function emailPages(next: (page: number) => string | null, primaryOnSecond = false) {
    fetchProfile.mockImplementation((input) => {
      const url = new URL(String(input));
      if (url.pathname === "/user")
        return Promise.resolve(Response.json({ id: 101, login: "forge-login" }));
      expect(url.searchParams.get("per_page")).toBe("100");
      const page = Number(url.searchParams.get("page") ?? "1");
      const link = next(page);
      return Promise.resolve(
        Response.json(
          page === 2 && primaryOnSecond
            ? [{ email: "local@example.com", primary: true, verified: true }]
            : [{ email: "unverified@example.com", primary: true, verified: false }],
          {
            headers: link
              ? {
                  link: `<${link}>; rel="next", <https://api.github.com/user/emails?page=2>; rel="last"`,
                }
              : {},
          },
        ),
      );
    });
  }

  it("reads a verified primary from the second page without linking implicitly", async () => {
    emailPages((page) => (page === 1 ? "https://api.github.com/user/emails?page=2" : null), true);
    const response = await roundTrip("github");
    expect(new URL(response.headers.get("location") ?? origin).searchParams.get("error")).toBe(
      "no_linked_user",
    );
    expect(await linkRows()).toHaveLength(0);
    expect(
      fetchProfile.mock.calls.filter(([url]) => new URL(String(url)).pathname === "/user/emails"),
    ).toHaveLength(2);
  });

  it.each([
    "https://evil.test/user/emails?page=2",
    "http://api.github.com/user/emails?page=2",
    "https://user:pass@api.github.com/user/emails?page=2",
    "https://api.github.com/other?page=2",
    "https://api.github.com/user/emails?page=2#fragment",
  ])("refuses a next link before forwarding the token: %s", async (next) => {
    emailPages(() => next);
    await expect(githubProvider()({ accessToken: "secret-access-token" })).rejects.toThrow(
      "Forge profile is invalid",
    );
    expect(fetchProfile).toHaveBeenCalledTimes(2);
    expect(
      fetchProfile.mock.calls.every(
        ([url]) => new URL(String(url)).origin === "https://api.github.com",
      ),
    ).toBe(true);
  });

  it("rejects a pagination cycle", async () => {
    emailPages(() => "https://api.github.com/user/emails?per_page=100");
    await expect(githubProvider()({ accessToken: "secret-access-token" })).rejects.toThrow(
      "Forge profile is invalid",
    );
    expect(fetchProfile).toHaveBeenCalledTimes(2);
  });

  it("fails closed after ten pages with a next link", async () => {
    emailPages((page) => `https://api.github.com/user/emails?page=${String(page + 1)}`);
    await expect(githubProvider()({ accessToken: "secret-access-token" })).rejects.toThrow(
      "Forge profile is invalid",
    );
    expect(fetchProfile).toHaveBeenCalledTimes(11);
  });
});

it("clears linked-user external blocks on reauthorization and fences stale failures", async () => {
  await roundTrip("github", true);
  const [link] = await db
    .select()
    .from(credentialAccounts)
    .where(eq(credentialAccounts.providerId, "github"));
  if (!link) throw new Error("Missing linked user");
  registerExternalWorkKind("forge_publish", {
    settleOutstanding: () => Promise.resolve(),
    unblock: () => Promise.resolve(),
  });
  const admission = await externalCauseGate(db, {
    accountId: organizationId,
    system: "github",
    scopeKey: "repo:github:github.com:123",
    credentialKey: `user:${link.id}`,
    workKind: "forge_publish:push",
  });
  const report = externalFailureReport(
    admission,
    new GitProviderError("private", 403, "forbidden"),
  );
  await recordExternalFailure(db, report);
  expect((await db.select().from(externalFailureCauses))[0]?.blockedAt).not.toBeNull();
  await roundTrip("github", true);
  expect((await db.select().from(externalFailureCauses))[0]).toMatchObject({
    blockedAt: null,
    firstFailedAt: null,
  });
  expect(await recordExternalFailure(db, report)).toBeNull();
});

describe("unc cloud linking through Better Auth", () => {
  const cloud = "https://localhost:9443";
  const provider = "unc_cloud";
  const intent = { reason: "account" };
  const returns = {
    callbackURL: `${origin}/home?settings=account-linked-accounts&cloudLink=1`,
    errorCallbackURL: `${origin}/home?settings=account-linked-accounts&cloudLinkError=1`,
  };

  beforeEach(async () => {
    vi.stubEnv("E2E_DB", "pglite");
    vi.stubEnv("UNC_CLOUD_URL", cloud);
    vi.stubEnv("UNC_CLOUD_ACCESS", "all");
    resetServerEnvCache();
    await db.transaction(async (tx) => {
      await tx.insert(instanceSettings).values({
        key: "unc_cloud",
        value: {
          registration_state: "active",
          client_id: "cloud-client",
          client_secret_enc: encryptUncCloudSettingSecret("client_secret_enc", "cloud-secret"),
          registration_access_token_enc: encryptUncCloudSettingSecret(
            "registration_access_token_enc",
            "cloud-rat",
          ),
          registration_client_uri: `${cloud}${UNC_CLOUD_PATHS.register}/cloud-client`,
          registered_url: origin,
          registered_at: new Date().toISOString(),
          capabilities: {
            features: { account: true, runtimes: true, uncover: true },
            cloudRuntimeProtocolVersions: [31],
            ttlSeconds: 86_400,
          },
          capabilities_fetched_at: new Date().toISOString(),
          capabilities_client_id: "cloud-client",
        },
      });
      await bumpAuthConfigRevision(tx);
    });
    auth = await getAuth();
    fetchProfile.mockClear();
  });

  function start(path: string, data: Record<string, string | string[] | Record<string, string>>) {
    return handle(
      new Request(`${origin}/api/auth/${path}`, {
        method: "POST",
        headers: {
          Origin: origin,
          "Content-Type": "application/json",
          Cookie: headers.get("cookie") ?? "",
        },
        body: JSON.stringify({ provider, ...returns, ...data }),
      }),
    );
  }

  function finish(started: Awaited<ReturnType<typeof begin>>, params: Record<string, string>) {
    const query = new URLSearchParams({ state: started.state, ...params });
    return handleUncCloudCallback(() =>
      auth.handler(
        new Request(`${origin}${UNC_CLOUD_PATHS.callback}?${query}`, {
          headers: { Cookie: started.cookie },
        }),
      ),
    );
  }

  it("refuses sign-in and direct token input, and replaces untrusted scopes with authorized intent", async () => {
    expect((await start("sign-in/social", {})).status).toBe(403);
    expect(
      (await start("link-social", { additionalData: intent, idToken: { token: "untrusted" } }))
        .status,
    ).toBe(400);
    const valid = await start("link-social", {
      additionalData: { reason: "runtimes", accountId: organizationId },
      scopes: ["not-authorized"],
    });
    expect(valid.status).toBe(200);
    const payload = (await valid.json()) as { url: string };
    expect(new URL(payload.url).searchParams.get("scope")).toBe(
      "openid profile email offline_access unc.runtimes",
    );
    await db.update(members).set({ role: "member" }).where(eq(members.userId, userId));
    expect(
      (
        await start("link-social", {
          additionalData: { reason: "runtimes", accountId: organizationId },
        })
      ).status,
    ).toBe(403);
    expect((await start("link-social", { additionalData: intent })).status).toBe(200);
    expect(fetchProfile).not.toHaveBeenCalled();
  });

  it("maps provider refusals and a changed dial-out gate without exchanging a code", async () => {
    const noRole = await begin(provider, true, intent, returns);
    const refused = await finish(noRole, {
      error: "access_denied",
      error_description: "insufficient_org_role",
    });
    expect(refused.headers.get("location")).toBe(
      `${returns.errorCallbackURL}&error=cloud_insufficient_org_role`,
    );
    const cancel = await begin(provider, true, intent, returns);
    expect(
      (
        await finish(cancel, {
          error: "access_denied",
          error_description: "never expose raw provider copy",
        })
      ).headers.get("location"),
    ).toBe(`${returns.errorCallbackURL}&error=cloud_canceled`);
    const denied = await begin(provider, true, intent, returns);
    vi.stubEnv("UNC_CLOUD_ACCESS", "none");
    resetServerEnvCache();
    const changed = await finish(denied, { code: "valid-code" });
    expect(changed.headers.get("location")).toBe(
      `${returns.errorCallbackURL}&error=cloud_access_denied`,
    );
    expect(fetchProfile).not.toHaveBeenCalled();
    expect(
      await db.select().from(credentialAccounts).where(eq(credentialAccounts.providerId, provider)),
    ).toEqual([]);
  });

  it("verifies the signed grant, commits it encrypted, retries ack on use, and refuses a different sub", async () => {
    const { privateKey, publicKey } = await generateKeyPair("ES256");
    const jwk = { ...(await exportJWK(publicKey)), kid: "cloud-key", alg: "ES256" };
    let sub = "first-sub";
    let orgSlug = "team-cloud";
    let attempt = 0;
    let ackAttempt = 0;
    fetchProfile.mockImplementation(async (input) => {
      const path = new URL(input).pathname;
      if (path === UNC_CLOUD_PATHS.token) {
        const gen = ++attempt;
        const gid = `grant-${gen}`;
        const jwt = await new SignJWT({
          unc_org: "cloud-org",
          unc_org_slug: orgSlug,
          gid,
          gen,
        })
          .setIssuer(cloud)
          .setAudience("cloud-client")
          .setSubject(sub)
          .setExpirationTime("1h")
          .setProtectedHeader({ alg: "ES256", kid: "cloud-key" })
          .sign(privateKey);
        return Response.json({
          access_token: `access-${gen}`,
          token_type: "Bearer",
          expires_in: 3600,
          refresh_token: `refresh-${gen}`,
          id_token: jwt,
          scope: "openid profile email offline_access",
          gid,
          gen,
        });
      }
      if (path === UNC_CLOUD_PATHS.jwks) return Response.json({ keys: [jwk] });
      if (path === UNC_CLOUD_PATHS.ack("grant-1"))
        return new Response(null, { status: ++ackAttempt === 1 ? 503 : 200 });
      if (path === UNC_CLOUD_PATHS.ack("grant-2") || path === UNC_CLOUD_PATHS.revoke)
        return new Response(null, { status: 200 });
      throw new Error("Unexpected unc cloud request");
    });
    const linked = await finish(await begin(provider, true, intent, returns), { code: "code-1" });
    expect(linked.headers.get("location")).toBe(returns.callbackURL);
    const rows = () =>
      db.select().from(credentialAccounts).where(eq(credentialAccounts.providerId, provider));
    const [row] = await rows();
    expect(row).toMatchObject({
      accountId: "first-sub",
      cloudOrgSlug: "team-cloud",
      cloudSub: "first-sub",
      cloudClientId: "cloud-client",
      cloudGrantId: "grant-1",
      cloudGrantGen: 1,
      cloudGrantAcked: false,
    });
    expect(row?.accessToken).toMatch(/^as1\./);
    expect(row?.refreshToken).toMatch(/^as1\./);
    expect(await getUncCloudAccessToken(userId, db)).toBe("access-1");
    expect((await rows())[0]?.cloudGrantAcked).toBe(true);

    orgSlug = "new-cloud-org";
    const reconnected = await finish(await begin(provider, true, intent, returns), {
      code: "code-2",
    });
    expect(reconnected.headers.get("location")).toBe(returns.callbackURL);
    expect((await rows())[0]).toMatchObject({
      id: row?.id,
      cloudOrgSlug: "new-cloud-org",
      cloudGrantId: "grant-2",
      cloudGrantGen: 2,
      cloudGrantAcked: true,
    });

    sub = "second-sub";
    const refusal = await finish(await begin(provider, true, intent, returns), { code: "code-3" });
    expect(refusal.headers.get("location")).toBe(
      `${returns.errorCallbackURL}&error=cloud_unlink_first`,
    );
    expect((await rows())[0]?.cloudGrantId).toBe("grant-2");
    expect(fetchProfile.mock.calls.map(([input]) => new URL(input).pathname).at(-1)).toBe(
      UNC_CLOUD_PATHS.revoke,
    );
  });
});

/** Install a fresh registry after the normal fixture has provisioned its user.
 * The independent auth getter builds options with the test extension. */
async function registerTestExtension(extension: Parameters<typeof registerAuthExtension>[0]) {
  if (restoreRegistry) throw new Error("test registry already replaced");
  const key = Symbol.for("unc.auth.extensions");
  const previous = Object.getOwnPropertyDescriptor(globalThis, key);
  Reflect.deleteProperty(globalThis, key);
  restoreRegistry = () => {
    Reflect.deleteProperty(globalThis, key);
    if (previous) Object.defineProperty(globalThis, key, previous);
  };
  registerAuthExtension(extension);
  auth = await createAuthGetter(db)();
}

const extensionEmail = "extension-user@example.com";
const serverName = "server-selected-name";

async function enableTestSignup(provider: string, accessGate?: AccessGate) {
  let bound = true;
  let admitted = true;
  const evidence: VerifiedForgeOAuth[] = [];
  const admit = vi.fn<OAuthSignupHook["admit"]>(({ providerId, serverContext }) =>
    Promise.resolve(
      admitted &&
        providerId === provider &&
        JSON.stringify(serverContext) === JSON.stringify({ testAdmission: true }),
    ),
  );
  const plugin: BetterAuthPlugin = {
    id: "test-signup-user-hook",
    init: () => ({
      options: {
        databaseHooks: {
          user: {
            create: {
              before: (user) => {
                const proof = readVerifiedForgeOAuth();
                if (proof?.action !== "create-user" || !proof.admitted) return Promise.resolve();
                evidence.push(proof);
                return Promise.resolve({ data: { ...user, name: serverName } });
              },
            },
          },
        },
      },
    }),
  };
  await registerTestExtension({
    id: "test-signup",
    oauthSignup: {
      allowsProvider: (providerId) => providerId === provider,
      bindStartContext: () => Promise.resolve(bound ? { testAdmission: true } : undefined),
      admit,
    },
    plugins: () => [plugin],
    accessGate,
  });
  forgeEmail = extensionEmail;
  return {
    admit,
    evidence,
    setBound(value: boolean) {
      bound = value;
    },
    setAdmitted(value: boolean) {
      admitted = value;
    },
  };
}

function createdUsers() {
  return db.select().from(users).where(eq(users.email, extensionEmail));
}
async function credentialsOf(id: string) {
  return db.select().from(credentialAccounts).where(eq(credentialAccounts.userId, id));
}
async function sessionsOf(id: string) {
  return db.select().from(sessions).where(eq(sessions.userId, id));
}
async function assertNoCredentialOrSession(id: string) {
  expect(await credentialsOf(id)).toEqual([]);
  expect(await sessionsOf(id)).toEqual([]);
}

describe("optional OAuth signup extension", () => {
  it.each(["github", "gitlab"])(
    "keeps %s signup closed without an extension even with requestSignUp",
    async (provider) => {
      forgeEmail = extensionEmail;
      const started = await begin(provider, false, { testAdmission: "true" }, undefined, {
        requestSignUp: true,
      });
      const refused = await callback(provider, started.state, started.cookie);
      expect(new URL(refused.headers.get("location") ?? origin).searchParams.get("error")).toBe(
        "signup_disabled",
      );
      expect(await createdUsers()).toEqual([]);
      expect(await db.select().from(users)).toHaveLength(1);
    },
  );

  it.each(["github", "gitlab"])(
    "admits opted-in %s only with server context and includes the plugin-selected name in the first insert",
    async (provider) => {
      const access = vi.fn<AccessGate>(() => ({ kind: "allow" }));
      const extension = await enableTestSignup(provider, access);
      // Explicitly demonstrate that client hints cannot authorize signup.
      extension.setBound(false);
      const forged = await begin(provider, false, { testAdmission: "true" }, undefined, {
        requestSignUp: true,
        serverContext: { testAdmission: true },
        name: "client-name",
      });
      expect(
        (await callback(provider, forged.state, forged.cookie)).headers.get("location"),
      ).not.toBe(`${origin}/done`);
      expect(extension.admit).not.toHaveBeenCalled();
      extension.setBound(true);
      const revoked = await begin(provider);
      extension.setAdmitted(false);
      expect(
        (await callback(provider, revoked.state, revoked.cookie)).headers.get("location"),
      ).not.toBe(`${origin}/done`);
      expect(await createdUsers()).toEqual([]);
      extension.setAdmitted(true);

      const otherProvider = provider === "github" ? "gitlab" : "github";
      expect((await roundTrip(otherProvider)).headers.get("location")).not.toBe(`${origin}/done`);
      expect(await createdUsers()).toEqual([]);

      await pglite.exec(`ALTER TABLE users ADD CONSTRAINT test_signup_original_insert
        CHECK (email <> 'extension-user@example.com' OR name = 'server-selected-name')`);
      try {
        const started = await begin(provider, false, { name: "client-selected-name" });
        const result = await callback(provider, started.state, started.cookie);
        expect(result.headers.get("location")).toBe(`${origin}/done`);
        const [created, ...duplicates] = await createdUsers();
        expect(duplicates).toEqual([]);
        expect(created).toMatchObject({ name: serverName });
        if (!created) throw new Error("signup user missing");
        const providerAccountId = provider === "github" ? "101" : "202";
        expect(extension.admit).toHaveBeenLastCalledWith(
          expect.objectContaining({
            action: "create-user",
            providerId: provider,
            providerAccountId,
            serverContext: { testAdmission: true },
          }),
        );
        expect(extension.admit.mock.calls.at(-1)?.[0].profile).toMatchObject({
          name: "Forge User",
        });
        expect(extension.evidence).toEqual([
          expect.objectContaining({
            action: "create-user",
            providerId: provider,
            providerAccountId,
            admitted: true,
          }),
        ]);
        expect(await credentialsOf(created.id)).toMatchObject([
          { providerId: provider, accountId: providerAccountId },
        ]);
        expect(await sessionsOf(created.id)).toHaveLength(1);
        // The plugin sees the admitted creation before INSERT. Later writes
        // must receive that same evidence bound to the actual inserted user ID.
        for (const operation of ["credential-create", "session-create"] as const) {
          expect(authOperationCalls(access, created.id)).toContainEqual(
            expect.objectContaining({
              kind: "auth-operation",
              operation,
              oauth: {
                action: "create-user",
                providerId: provider,
                providerAccountId,
                userId: created.id,
                admitted: true,
              },
            }),
          );
        }
        expect(await db.select().from(members).where(eq(members.userId, created.id))).toEqual([]);
        expect(readVerifiedForgeOAuth()).toBeUndefined();
        const normal = await manualSignUp(db, {
          email: "manual@example.com",
          handle: "manual",
          password: "password12345",
        });
        expect((await db.select().from(users).where(eq(users.id, normal.userId)))[0]?.name).toBe(
          "manual",
        );
      } finally {
        await pglite.exec("ALTER TABLE users DROP CONSTRAINT test_signup_original_insert");
      }
    },
  );

  it("leaves the plugin-selected name committed even when credential insertion fails", async () => {
    const extension = await enableTestSignup("github");
    await pglite.exec(`ALTER TABLE users ADD CONSTRAINT test_signup_original_insert
      CHECK (email <> 'extension-user@example.com' OR name = 'server-selected-name');
      ALTER TABLE credential_accounts ADD CONSTRAINT test_signup_credential_failure
      CHECK (provider_id <> 'github');`);
    try {
      const failed = await roundTrip("github");
      expect(failed.headers.get("location")).not.toBe(`${origin}/done`);
      expect(
        failed.headers
          .getSetCookie()
          .some((value) => value.startsWith("better-auth.session_token=")),
      ).toBe(false);
    } finally {
      await pglite.exec(`ALTER TABLE credential_accounts DROP CONSTRAINT test_signup_credential_failure;
        ALTER TABLE users DROP CONSTRAINT test_signup_original_insert;`);
    }
    const [remaining, ...duplicates] = await createdUsers();
    expect(duplicates).toEqual([]);
    expect(remaining).toMatchObject({ name: serverName });
    if (!remaining) throw new Error("expected the separately committed user row");
    await assertNoCredentialOrSession(remaining.id);
    expect(extension.evidence).toHaveLength(1);
  });

  it.each(["github", "gitlab"])(
    "requires admission to link a %s identity to a user without credentials, but preserves explicit linking",
    async (provider) => {
      const target = "no-credential-user";
      await db.insert(users).values({
        id: target,
        name: "existing",
        email: extensionEmail,
        emailVerified: true,
      });
      forgeEmail = extensionEmail;
      expect((await roundTrip(provider)).headers.get("location")).not.toBe(`${origin}/done`);
      await assertNoCredentialOrSession(target);

      const access = vi.fn<AccessGate>(() => ({ kind: "allow" }));
      const extension = await enableTestSignup(provider, access);
      extension.setBound(false);
      expect((await roundTrip(provider)).headers.get("location")).not.toBe(`${origin}/done`);
      await assertNoCredentialOrSession(target);
      extension.setBound(true);
      extension.setAdmitted(false);
      expect((await roundTrip(provider)).headers.get("location")).not.toBe(`${origin}/done`);
      await assertNoCredentialOrSession(target);
      expect(extension.admit).toHaveBeenLastCalledWith(
        expect.objectContaining({
          action: "link-account",
          targetUserId: target,
          providerId: provider,
          providerAccountId: provider === "github" ? "101" : "202",
        }),
      );

      extension.setAdmitted(true);
      expect((await roundTrip(provider)).headers.get("location")).toBe(`${origin}/done`);
      expect(await createdUsers()).toMatchObject([{ id: target, name: "existing" }]);
      expect(await credentialsOf(target)).toMatchObject([{ providerId: provider }]);
      expect(await sessionsOf(target)).toHaveLength(1);
      for (const operation of ["credential-create", "session-create"] as const) {
        expect(authOperationCalls(access, target)).toContainEqual(
          expect.objectContaining({
            kind: "auth-operation",
            operation,
            oauth: {
              action: "link-account",
              providerId: provider,
              providerAccountId: provider === "github" ? "101" : "202",
              userId: target,
              admitted: true,
            },
          }),
        );
      }
      expect(extension.evidence).toEqual([]);

      // An existing credential-bearing account is not an implicit signup
      // candidate even with an admitted context.
      forgeEmail = "local@example.com";
      forgeUserId = 404;
      gitlabUserId = 405;
      extension.admit.mockClear();
      expect((await roundTrip(provider)).headers.get("location")).not.toBe(`${origin}/done`);
      expect(extension.admit).not.toHaveBeenCalled();
      expect((await credentialsOf(userId)).map((row) => row.providerId)).not.toContain(provider);

      extension.setAdmitted(false);
      expect((await roundTrip(provider, true)).headers.get("location")).toBe(`${origin}/done`);
      expect(extension.admit).not.toHaveBeenCalled();
      expect((await credentialsOf(userId)).map((row) => row.providerId)).toContain(provider);
    },
  );
});

type AuthOperation = Extract<
  import("@/server/auth/extensions").AccessGateSurface,
  { kind: "auth-operation" }
>["operation"];

function targetGate(
  target: string,
  denied: Set<AuthOperation>,
  refusal: AccessGateDecision = { kind: "deny" },
) {
  return vi.fn<AccessGate>(({ userId, surface }) =>
    userId === target && surface.kind === "auth-operation" && denied.has(surface.operation)
      ? refusal
      : { kind: "allow" },
  );
}

function authOperationCalls(gate: ReturnType<typeof targetGate>, target: string) {
  return gate.mock.calls.flatMap(([input]) =>
    input.userId === target && input.surface.kind === "auth-operation" ? [input.surface] : [],
  );
}

async function postAuth(path: string, body: Record<string, JsonValue>, cookie?: string) {
  return handle(
    new Request(`${origin}/api/auth/${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: origin,
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: JSON.stringify(body),
    }),
  );
}

describe("optional access extension for verified auth targets", () => {
  it.each([
    { kind: "deny" },
    { kind: "redirect", url: "https://example.test/account-denied" },
  ] as const)(
    "refuses recovery issuance, redemption and verification for a $kind target without changing normal recovery",
    async (refusal) => {
      vi.stubEnv("EMAIL_BACKEND", "log");
      vi.stubEnv("EMAIL_FROM", "unc@example.com");
      resetServerEnvCache();
      auth = await createAuthGetter(db)();

      const { userId: target } = await manualSignUp(db, {
        email: extensionEmail,
        handle: "recovery-target",
        password: "password12345",
      });
      // Mint a legitimate token before registering the access extension, so
      // redemption tests prove an existing token is subject to the target gate.
      await auth.api.requestPasswordReset({ body: { email: extensionEmail } });
      const [mail] = await db
        .select()
        .from(emailOutbox)
        .where(eq(emailOutbox.toAddress, extensionEmail));
      const token = /\/reset-password\?token=([^\s"&]+)/.exec(mail?.textBody ?? "")?.[1];
      if (!token) throw new Error("reset token missing");
      const denied = new Set<AuthOperation>([
        "password-reset-request",
        "password-reset-redeem",
        "verification-email",
        "verify-email",
      ]);
      const gate = targetGate(target, denied, refusal);
      await registerTestExtension({ id: "test-access", accessGate: gate });
      await db.update(users).set({ emailVerified: false }).where(eq(users.id, target));
      const before = await db.select().from(emailOutbox);
      const beforeTokens = await db.select().from(verifications);
      const beforeCredentials = await credentialsOf(target);

      // Unverified token inputs cannot identify a target for the extension.
      const invalidReset = await postAuth("reset-password", {
        token: "invalid-reset-token",
        newPassword: "new-password-12345",
        userId: target,
      });
      expect(invalidReset.status).toBeGreaterThanOrEqual(400);
      const invalidVerification = new URL(await verificationUrl(extensionEmail, target));
      invalidVerification.searchParams.set("token", "not-a-valid-token");
      expect((await handle(new Request(invalidVerification))).headers.get("location")).toContain(
        "error=",
      );
      expect(authOperationCalls(gate, target)).toEqual([]);

      const reset = await postAuth("request-password-reset", { email: extensionEmail, userId });
      const absent = await postAuth("request-password-reset", { email: "absent@example.com" });
      expect(reset.status).toBe(absent.status);
      expect(await reset.json()).toEqual(await absent.json());
      expect(authOperationCalls(gate, target)).toContainEqual(
        expect.objectContaining({
          kind: "auth-operation",
          operation: "password-reset-request",
        }),
      );

      const verification = await postAuth("send-verification-email", {
        email: extensionEmail,
        callbackURL: "/login",
      });
      expect(verification.status).toBeLessThan(500);
      expect(authOperationCalls(gate, target)).toContainEqual(
        expect.objectContaining({
          kind: "auth-operation",
          operation: "verification-email",
        }),
      );
      expect(await db.select().from(emailOutbox)).toEqual(before);
      expect(await db.select().from(verifications)).toEqual(beforeTokens);

      const link = await handle(
        new Request(`${origin}/api/auth/reset-password/${token}?callbackURL=%2Freset-password`),
      );
      expect(link.headers.get("location")).toContain("error=INVALID_TOKEN");
      expect(link.headers.get("location")).not.toContain(token);
      expect(authOperationCalls(gate, target)).toContainEqual(
        expect.objectContaining({ kind: "auth-operation", operation: "password-reset-redeem" }),
      );
      gate.mockClear();
      const consumed = await postAuth("reset-password", {
        token,
        newPassword: "new-password-12345",
        userId,
      });
      expect(consumed.status).toBeGreaterThanOrEqual(400);
      expect(authOperationCalls(gate, target)).toContainEqual(
        expect.objectContaining({
          kind: "auth-operation",
          operation: "password-reset-redeem",
        }),
      );

      const verified = await handle(new Request(await verificationUrl(extensionEmail, target)));
      expect(verified.headers.get("location")).toContain("error=");
      expect(authOperationCalls(gate, target)).toContainEqual(
        expect.objectContaining({ kind: "auth-operation", operation: "verify-email" }),
      );
      expect((await db.select().from(users).where(eq(users.id, target)))[0]?.emailVerified).toBe(
        false,
      );
      expect(await credentialsOf(target)).toEqual(beforeCredentials);
      expect(await sessionsOf(target)).toEqual([]);

      const normalEmail = "local@example.com";
      expect((await postAuth("request-password-reset", { email: normalEmail })).ok).toBe(true);
      const [normalMail] = await db
        .select()
        .from(emailOutbox)
        .where(eq(emailOutbox.toAddress, normalEmail));
      const normalToken = /\/reset-password\?token=([^\s"&]+)/.exec(
        normalMail?.textBody ?? "",
      )?.[1];
      if (!normalToken) throw new Error("normal reset token missing");
      const normalLink = await handle(
        new Request(
          `${origin}/api/auth/reset-password/${normalToken}?callbackURL=%2Freset-password`,
        ),
      );
      expect(
        new URL(normalLink.headers.get("location") ?? origin, origin).searchParams.get("token"),
      ).toBe(normalToken);
      expect(
        (
          await postAuth("reset-password", {
            token: normalToken,
            newPassword: "new-password-12345",
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await auth.api.signInEmail({
            body: { email: normalEmail, password: "new-password-12345" },
          })
        ).user.id,
      ).toBe(userId);

      await db.update(users).set({ emailVerified: false }).where(eq(users.id, userId));
      const normalVerified = await handle(new Request(await verificationUrl(normalEmail, userId)));
      expect(normalVerified.headers.get("location")).toBe("/login");
      expect((await db.select().from(users).where(eq(users.id, userId)))[0]?.emailVerified).toBe(
        true,
      );
    },
  );

  it("checks credential and session writes independently and supplies verified linked OAuth evidence", async () => {
    const denied = new Set<AuthOperation>(["credential-create"]);
    const gate = targetGate(userId, denied);
    await registerTestExtension({ id: "test-auth-writes", accessGate: gate });
    const originalCredentials = await credentialsOf(userId);
    expect((await roundTrip("github", true)).headers.get("location")).not.toBe(`${origin}/done`);
    expect(await credentialsOf(userId)).toEqual(originalCredentials);
    expect(authOperationCalls(gate, userId)).toContainEqual(
      expect.objectContaining({
        kind: "auth-operation",
        operation: "credential-create",
        providerId: "github",
        providerAccountId: "101",
      }),
    );

    denied.clear();
    expect((await roundTrip("github", true)).headers.get("location")).toBe(`${origin}/done`);
    const originalGitHubLink = await linkRows();
    expect(originalGitHubLink).toHaveLength(1);

    denied.add("credential-update");
    gate.mockClear();
    login = "different-forge-login";
    await roundTrip("github");
    expect(await linkRows()).toEqual(originalGitHubLink);
    expect(authOperationCalls(gate, userId)).toContainEqual(
      expect.objectContaining({
        kind: "auth-operation",
        operation: "credential-update",
        providerId: "github",
        providerAccountId: "101",
      }),
    );
    const passwordRows = (await credentialsOf(userId)).filter(
      (row) => row.providerId === "credential",
    );
    const changed = await postAuth(
      "change-password",
      {
        currentPassword: "password12345",
        newPassword: "new-password-12345",
        revokeOtherSessions: false,
      },
      headers.get("cookie") ?? "",
    );
    expect(changed.status).toBeGreaterThanOrEqual(400);
    expect((await credentialsOf(userId)).filter((row) => row.providerId === "credential")).toEqual(
      passwordRows,
    );
    expect(authOperationCalls(gate, userId)).toContainEqual(
      expect.objectContaining({
        kind: "auth-operation",
        operation: "credential-update",
        providerId: "credential",
      }),
    );

    denied.clear();
    denied.add("session-create");
    gate.mockClear();
    const before = await sessionsOf(userId);
    expect((await roundTrip("github")).headers.get("location")).not.toBe(`${origin}/done`);
    expect(await sessionsOf(userId)).toEqual(before);
    expect(authOperationCalls(gate, userId)).toContainEqual(
      expect.objectContaining({
        kind: "auth-operation",
        operation: "session-create",
        oauth: {
          action: "sign-in",
          providerId: "github",
          providerAccountId: "101",
          userId,
          admitted: false,
        },
      }),
    );
    const signIn = await postAuth("sign-in/email", {
      email: "local@example.com",
      password: "password12345",
    });
    expect(signIn.status).toBeGreaterThanOrEqual(400);
    expect(await sessionsOf(userId)).toEqual(before);

    denied.clear();
    expect((await roundTrip("github")).headers.get("location")).toBe(`${origin}/done`);
    expect(await sessionsOf(userId)).toHaveLength(before.length + 1);
    expect(
      (await postAuth("sign-in/email", { email: "local@example.com", password: "password12345" }))
        .ok,
    ).toBe(true);
  });
});
