import { userCredentialFence } from "@/server/git/user-credential-fence";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AppSecretError,
  decryptAppSecret,
  encryptAppSecret,
  encryptGitlabInstanceSecret,
} from "@/server/app-secrets";
import { credentialAccountTokenRef } from "@/server/app-secrets/credential-accounts";
import {
  ForgeLinkMissingError,
  ForgeLinkNeedsReauthError,
  getForgeUserAccessToken,
} from "@/server/auth/forge-user-token";
import {
  ForgeOAuthTokenError,
  ForgeProviderNotConfiguredError,
  InAppForgeTokenMinter,
  type ForgeOAuthProvider,
} from "@/server/git/forge-token-minter";
import { storeGithubAppConversion } from "@/server/git/github-app/manifest";
import { GITHUB_APP_ENV_KEYS } from "@/server/git/github-app/config";
import {
  accountIntegrations,
  accounts,
  credentialAccounts,
  instanceSettings,
  users,
} from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { FAKE_GITHUB_APP_CREDENTIALS } from "../helpers/fake-github-app";

const NOW = Date.UTC(2026, 9, 18, 12);
const USER = "forge-user";
function accessRef(providerId: string, userId = USER, accountId = "42") {
  return credentialAccountTokenRef("access_token_ciphertext", { userId, providerId, accountId });
}
function refreshRef(providerId: string) {
  return credentialAccountTokenRef("refresh_token_ciphertext", {
    userId: USER,
    providerId,
    accountId: "42",
  });
}
let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
let minter: InAppForgeTokenMinter;
const fetch = vi.fn<(input: string, init: RequestInit) => Promise<Response>>();
beforeEach(async () => {
  for (const key of GITHUB_APP_ENV_KEYS) vi.stubEnv(key, undefined);
  vi.stubEnv("UNC_E2E_FORGE_OAUTH_ORIGIN", undefined);
  ({ db, pglite } = await createTestDatabase());
  await db.insert(users).values({ id: USER, name: "Forge user", email: "forge@example.test" });
  await db.insert(accounts).values({ id: "account", slug: "forge-account", createdAt: new Date() });
  await storeGithubAppConversion(
    db,
    {
      id: 1,
      slug: "unc",
      name: "unc",
      client_id: "github-client-id",
      client_secret: "github-client-secret",
      webhook_secret: null,
      pem: "synthetic-private-key",
      html_url: "https://github.com/apps/unc",
      owner: { login: "unc", type: "Organization" },
      permissions: {},
      events: [],
    },
    USER,
  );
  await db.insert(accountIntegrations).values({
    id: "instance",
    accountId: "account",
    provider: "gitlab_instance",
    displayName: "gitlab.example.com",
    externalId: "gitlab.example.com",
    config: {
      applicationId: "gitlab-client-id",
      clientSecretCiphertext: encryptGitlabInstanceSecret("instance", "gitlab-client-secret"),
    },
  });
  fetch.mockReset();
  fetch.mockImplementation(() =>
    Promise.resolve(
      new Response(
        JSON.stringify({
          access_token: "new-access",
          refresh_token: "new-refresh",
          expires_in: 3600,
          refresh_token_expires_in: 86_400,
          scope: "read_user write_repository",
        }),
      ),
    ),
  );
  // Real config loaders execute on PGlite. A pooled read inside the refresh lock would deadlock.
  minter = new InAppForgeTokenMinter({ db, fetch, now: () => NOW });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await destroyTestDatabase(pglite);
});

/** The OAuth client configured for each provider in `beforeEach`. */
function configuredClient(provider: ForgeOAuthProvider) {
  return provider === "github" ? "github-client-id" : "gitlab-client-id";
}
interface LinkOptions {
  oauthClientId?: string | null;
  accessToken?: string | null;
  refreshToken?: string | null;
  accessTokenExpiresAt?: Date | null;
  refreshTokenExpiresAt?: Date | null;
  scope?: string;
}
async function link(provider: ForgeOAuthProvider, overrides: LinkOptions = {}) {
  const access = overrides.accessToken === undefined ? "old-access" : overrides.accessToken;
  const refresh = overrides.refreshToken === undefined ? "old-refresh" : overrides.refreshToken;
  await db.insert(credentialAccounts).values({
    id: "link",
    userId: USER,
    accountId: "42",
    providerId: provider,
    oauthClientId:
      overrides.oauthClientId === undefined ? configuredClient(provider) : overrides.oauthClientId,
    accessToken: access === null ? null : encryptAppSecret(accessRef(provider), access),
    refreshToken: refresh === null ? null : encryptAppSecret(refreshRef(provider), refresh),
    accessTokenExpiresAt:
      overrides.accessTokenExpiresAt === undefined
        ? new Date(NOW - 1000)
        : overrides.accessTokenExpiresAt,
    refreshTokenExpiresAt:
      overrides.refreshTokenExpiresAt === undefined
        ? new Date(NOW + 864_000_000)
        : overrides.refreshTokenExpiresAt,
    scope: overrides.scope ?? "email,read_user,write_repository",
  });
}
async function row() {
  const [result] = await db
    .select()
    .from(credentialAccounts)
    .where(eq(credentialAccounts.id, "link"));
  if (!result) throw new Error("Link missing");
  return result;
}
function get(provider: ForgeOAuthProvider, minRemaining = 0) {
  return getForgeUserAccessToken(db, USER, provider, { minRemaining, minter, now: () => NOW });
}

describe.each(["github", "gitlab:instance"] as const)("forge token %s", (provider) => {
  it("refuses an unconfigured provider before opening a transaction", async () => {
    await link(provider);
    if (provider === "github")
      await db.delete(instanceSettings).where(eq(instanceSettings.key, "github_app"));
    else await db.delete(accountIntegrations).where(eq(accountIntegrations.id, "instance"));
    const transaction = vi.spyOn(db, "transaction");
    await expect(get(provider)).rejects.toBeInstanceOf(ForgeProviderNotConfiguredError);
    expect(transaction).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
  it("exchanges an authorization code using production credential loaders", async () => {
    const token = await minter.exchangeOAuthCode({
      provider,
      code: "one-use-code",
      codeVerifier: "pkce",
      redirectUri: `http://localhost:3000/api/auth/callback/${provider}`,
    });
    expect(token.accessToken).toBe("new-access");
    const body = oauthForm(fetch.mock.calls[0]?.[1].body);
    expect(body.get("code")).toBe("one-use-code");
    expect(body.get("code_verifier")).toBe("pkce");
    expect(body.get("client_secret")).toBe(
      provider === "github" ? "github-client-secret" : "gitlab-client-secret",
    );
  });
  it("refuses a missing link", async () => {
    await expect(get(provider)).rejects.toBeInstanceOf(ForgeLinkMissingError);
    expect(fetch).not.toHaveBeenCalled();
  });
  it("decrypts a fresh access token using milliseconds for the remaining lifetime", async () => {
    await link(provider, { accessTokenExpiresAt: new Date(NOW + 60_001) });
    expect(await get(provider, 60_000)).toBe("old-access");
    expect(fetch).not.toHaveBeenCalled();
  });
  it("refuses another user's access token ciphertext copied into this link", async () => {
    await db.insert(users).values({ id: "other-user", name: "Other", email: "other@example.test" });
    const foreign = encryptAppSecret(accessRef(provider, "other-user", "77"), "other-access");
    await db.insert(credentialAccounts).values({
      id: "other-link",
      userId: "other-user",
      accountId: "77",
      providerId: provider,
      accessToken: foreign,
    });
    await link(provider, { accessTokenExpiresAt: null });
    await db
      .update(credentialAccounts)
      .set({ accessToken: foreign })
      .where(eq(credentialAccounts.id, "link"));
    await expect(get(provider)).rejects.toBeInstanceOf(AppSecretError);
    expect(fetch).not.toHaveBeenCalled();
  });
  it("returns a token without an expiry even without a refresh token", async () => {
    await link(provider, { accessTokenExpiresAt: null, refreshToken: null });
    expect(await get(provider, 60_000)).toBe("old-access");
    expect(fetch).not.toHaveBeenCalled();
  });
  it("refreshes under the row lock with real config loaders and persists encrypted tokens and exact scopes", async () => {
    await link(provider);
    expect(await get(provider, 60_000)).toBe("new-access");
    const updated = await row();
    expect(decryptAppSecret(accessRef(provider), updated.accessToken ?? "")).toBe("new-access");
    expect(decryptAppSecret(refreshRef(provider), updated.refreshToken ?? "")).toBe("new-refresh");
    expect(updated.accessTokenExpiresAt).toEqual(new Date(NOW + 3_600_000));
    expect(updated.refreshTokenExpiresAt).toEqual(new Date(NOW + 86_400_000));
    expect(updated.scope).toBe("read_user,write_repository");
    expect(updated.oauthClientId).toBe(configuredClient(provider));
    expect(JSON.stringify(updated)).not.toContain("new-access");
    expect(JSON.stringify(updated)).not.toContain("new-refresh");
    const request = fetch.mock.calls[0];
    expect(request?.[0]).toBe(
      provider === "github"
        ? "https://github.com/login/oauth/access_token"
        : "https://gitlab.example.com/oauth/token",
    );
    const body = oauthForm(request?.[1].body);
    expect(body.get("grant_type")).toBe("refresh_token");
    expect(body.get("refresh_token")).toBe("old-refresh");
    expect(body.get("client_id")).toBe(
      provider === "github" ? "github-client-id" : "gitlab-client-id",
    );
    expect(body.get("redirect_uri")).toBe(
      provider === "github" ? null : "http://localhost:3000/api/auth/callback/gitlab:instance",
    );
    expect(await get(provider, 60_000)).toBe("new-access");
    expect(fetch).toHaveBeenCalledTimes(1);
  }, 5000);
  it("keeps old refresh tokens, expiries and scopes when the response omits them", async () => {
    await link(provider);
    const before = await row();
    fetch.mockResolvedValue(new Response('{"access_token":"new-access"}'));
    expect(await get(provider)).toBe("new-access");
    const after = await row();
    expect(after.refreshToken).toBe(before.refreshToken);
    expect(after.accessTokenExpiresAt).toEqual(before.accessTokenExpiresAt);
    expect(after.refreshTokenExpiresAt).toEqual(before.refreshTokenExpiresAt);
    expect(after.scope).toBe(before.scope);
  });
  it("stores an empty response scope and returns a refreshed token whose lifetime is shorter than requested", async () => {
    await link(provider);
    fetch.mockResolvedValue(
      new Response('{"access_token":"new-access","expires_in":1,"scope":""}'),
    );
    expect(await get(provider, 60_000)).toBe("new-access");
    expect((await row()).scope).toBe("");
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("keeps the row unchanged when a refresh is rejected", async () => {
    await link(provider);
    const before = await row();
    fetch.mockResolvedValue(
      new Response(
        JSON.stringify({
          error: "invalid_grant",
          error_description: "secret token and response body",
        }),
        { status: 400 },
      ),
    );
    await expect(get(provider)).rejects.toBeInstanceOf(ForgeLinkNeedsReauthError);
    expect(await row()).toEqual(before);
  });
  it("redacts a transport failure and rolls back without treating it as revoked", async () => {
    await link(provider);
    const before = await row();
    fetch.mockRejectedValue(new Error("private token body or request URL"));
    await expect(get(provider)).rejects.toMatchObject({
      name: "ForgeOAuthTokenError",
      reason: "request_failed",
    });
    expect(await row()).toEqual(before);
  });
  it("requires relinking when the refresh token is absent or expired", async () => {
    await link(provider, { refreshToken: null });
    await expect(get(provider)).rejects.toBeInstanceOf(ForgeLinkNeedsReauthError);
    await db
      .update(credentialAccounts)
      .set({
        refreshToken: encryptAppSecret(refreshRef(provider), "expired-refresh"),
        refreshTokenExpiresAt: new Date(NOW - 1),
      })
      .where(and(eq(credentialAccounts.id, "link"), eq(credentialAccounts.providerId, provider)));
    await expect(get(provider)).rejects.toBeInstanceOf(ForgeLinkNeedsReauthError);
    expect(fetch).not.toHaveBeenCalled();
  });
  it("requires reconnecting a link issued by another OAuth client without contacting the provider", async () => {
    await link(provider, { oauthClientId: "previous-client", accessTokenExpiresAt: null });
    const before = await row();
    await expect(get(provider)).rejects.toBeInstanceOf(ForgeLinkNeedsReauthError);
    expect(await row()).toEqual(before);
    expect(fetch).not.toHaveBeenCalled();
  });
  it("verifies an unexpired link without a recorded issuer by refreshing with the configured client", async () => {
    await link(provider, { oauthClientId: null, accessTokenExpiresAt: new Date(NOW + 3600_000) });
    expect(await get(provider)).toBe("new-access");
    expect(oauthForm(fetch.mock.calls[0]?.[1].body).get("client_id")).toBe(
      configuredClient(provider),
    );
    expect((await row()).oauthClientId).toBe(configuredClient(provider));
    expect(await get(provider)).toBe("new-access");
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("requires reconnecting a link without a recorded issuer or refresh token", async () => {
    await link(provider, { oauthClientId: null, accessTokenExpiresAt: null, refreshToken: null });
    await expect(get(provider)).rejects.toBeInstanceOf(ForgeLinkNeedsReauthError);
    expect(fetch).not.toHaveBeenCalled();
  });
  it("leaves ciphertext untouched when the token JSON is malformed", async () => {
    await link(provider);
    const before = await row();
    fetch.mockResolvedValue(new Response("secret malformed body"));
    await expect(get(provider)).rejects.toBeInstanceOf(ForgeOAuthTokenError);
    expect(await row()).toEqual(before);
  });
});

describe("GitHub App replacement", () => {
  it("requires reconnecting after an env override swaps the App's OAuth client", async () => {
    await link("github", { accessTokenExpiresAt: null });
    vi.stubEnv("GITHUB_APP_ID", "2");
    vi.stubEnv("GITHUB_APP_SLUG", "unc-env");
    vi.stubEnv("GITHUB_APP_CLIENT_ID", "env-client-id");
    vi.stubEnv("GITHUB_APP_CLIENT_SECRET", "env-client-secret");
    vi.stubEnv("GITHUB_APP_PRIVATE_KEY", FAKE_GITHUB_APP_CREDENTIALS.privateKey);
    vi.stubEnv("GITHUB_APP_WEBHOOK_SECRET", "env-webhook-secret");
    await expect(get("github")).rejects.toBeInstanceOf(ForgeLinkNeedsReauthError);
    expect(fetch).not.toHaveBeenCalled();
  });
  it("keeps links when only the App's client secret rotates", async () => {
    await link("github", { accessTokenExpiresAt: null });
    await db.delete(instanceSettings).where(eq(instanceSettings.key, "github_app"));
    await storeGithubAppConversion(
      db,
      {
        id: 1,
        slug: "unc",
        name: "unc",
        client_id: "github-client-id",
        client_secret: "rotated-client-secret",
        webhook_secret: null,
        pem: "synthetic-private-key",
        html_url: "https://github.com/apps/unc",
        owner: { login: "unc", type: "Organization" },
        permissions: {},
        events: [],
      },
      USER,
    );
    expect(await get("github")).toBe("old-access");
    expect(fetch).not.toHaveBeenCalled();
  });
});

function oauthForm(body: RequestInit["body"]): URLSearchParams {
  if (!(body instanceof URLSearchParams)) throw new Error("Missing OAuth form body");
  return body;
}

it("refreshes through an outer transaction and returns the locked identity and expiry", async () => {
  await link("gitlab:instance");
  const { getForgeUserToken } = await import("@/server/auth/forge-user-token");
  const token = await db.transaction((tx) =>
    getForgeUserToken(tx, USER, "gitlab:instance", { minter, now: () => NOW }),
  );
  expect(token).toMatchObject({ accessToken: "new-access", expiresAt: new Date(NOW + 3600_000) });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("refreshes a rejected credential on fresh re-resolution and retains user identity", async () => {
  await link("github", { accessTokenExpiresAt: new Date(NOW + 3600_000) });
  const replaces = userCredentialFence(await row());
  await db.update(credentialAccounts).set({ scope: "changed-metadata" });
  const options = { minter, now: () => NOW, fresh: true, replaces };
  expect(await getForgeUserAccessToken(db, USER, "github", options)).toBe("new-access");
  expect(await getForgeUserAccessToken(db, USER, "github", options)).toBe("new-access");
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("requires reauthentication for a rejected token without a refresh credential", async () => {
  await link("github", { accessTokenExpiresAt: null, refreshToken: null });
  await expect(
    getForgeUserAccessToken(db, USER, "github", {
      minter,
      now: () => NOW,
      fresh: true,
      replaces: userCredentialFence(await row()),
    }),
  ).rejects.toBeInstanceOf(ForgeLinkNeedsReauthError);
  expect(fetch).not.toHaveBeenCalled();
});

it("refuses forced refresh without the rejected version", async () => {
  await link("github");
  await expect(
    getForgeUserAccessToken(db, USER, "github", { minter, fresh: true }),
  ).rejects.toBeInstanceOf(ForgeLinkNeedsReauthError);
  expect(fetch).not.toHaveBeenCalled();
});
