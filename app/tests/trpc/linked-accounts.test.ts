import * as cloudFetch from "@/server/unc-cloud/fetch";
import { encryptCloudCredentialToken } from "@/server/unc-cloud/credential";
import { encryptUncCloudSettingSecret } from "@/server/unc-cloud/settings";
import { resetServerEnvCache } from "@/env/server";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getAuth } from "@/server/auth/auth";
import { loadTenantLogin } from "@/server/auth/tenant-login";
import { getLoginProviderFlags } from "@/server/auth/login-provider-flags";
import { encryptGitlabInstanceSecret } from "@/server/app-secrets";
import {
  accountIntegrations,
  credentialAccounts,
  instanceSettings,
  members,
  sessions,
  uncCloudSync,
} from "@/server/db/schema";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { signUpAndCreateOrganization } from "../helpers/fixtures";

let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
let userId: string;
let accountId: string;
let headers: Headers;
let caller: ReturnType<typeof appRouter.createCaller>;
beforeEach(async () => {
  ({ db, pglite } = await createTestDatabase());
  const signedIn = await signUpAndCreateOrganization({
    auth: await getAuth(),
    email: "linked@example.com",
    password: "password12345",
    handle: "linked",
    organizationHandle: "linked-org",
  });
  userId = signedIn.userId;
  accountId = signedIn.organizationId;
  headers = signedIn.headers;
  caller = appRouter.createCaller(await createTRPCContext(headers));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await destroyTestDatabase(pglite);
});
async function instance(id = "instance") {
  await db.insert(accountIntegrations).values({
    id,
    accountId,
    provider: "gitlab_instance",
    displayName: "gitlab.corp",
    externalId: "gitlab.corp",
    config: {
      applicationId: "app",
      clientSecretCiphertext: encryptGitlabInstanceSecret(id, "client-secret"),
    },
  });
  return `gitlab:${id}`;
}

it("reports forge linking only for complete repository URLs and the selected member account", async () => {
  const availability = (repoUrl: string) =>
    caller.linkedAccounts.forgeLinkAvailability({ accountId, repoUrl });
  const repo = "https://gitlab.corp/group/subgroup/project";
  await expect(availability(repo)).resolves.toEqual({ available: false, provider: "gitlab" });
  await instance();
  await expect(availability(repo)).resolves.toEqual({ available: true, provider: "gitlab" });
  await expect(availability("https://other.corp/group/project")).resolves.toEqual({
    available: false,
    provider: "gitlab",
  });
  for (const url of [
    "https://",
    "https://github.com/acme",
    "https://gitlab.corp/group",
    "ftp://gitlab.corp/group/project",
  ]) {
    await expect(availability(url)).resolves.toBeNull();
  }
  await expect(
    caller.linkedAccounts.forgeLinkAvailability({
      accountId: "different-organization",
      repoUrl: repo,
    }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
});

it("evaluates cloud runtime visibility against the selected org and keeps account linking personal", async () => {
  vi.stubEnv("E2E_DB", "pglite");
  vi.stubEnv("UNC_CLOUD_URL", "https://localhost:9443");
  vi.stubEnv("UNC_PUBLIC_URL", "http://localhost:8080");
  vi.stubEnv("UNC_CLOUD_ACCESS", "runtimes");
  resetServerEnvCache();
  try {
    await db.insert(instanceSettings).values({
      key: "unc_cloud",
      value: {
        capabilities: {
          features: { account: true, runtimes: true, uncover: true },
          cloudRuntimeProtocolVersions: [],
          ttlSeconds: 86_400,
        },
        capabilities_fetched_at: new Date().toISOString(),
      },
    });
    await db.insert(credentialAccounts).values({
      id: "cloud-link",
      userId,
      providerId: "unc_cloud",
      accountId: "remote-sub",
      cloudOrgId: "remote-org",
      cloudOrgSlug: "cloud-acme",
      cloudScopes: ["unc.runtimes"],
    });

    const orgOwner = await caller.uncCloud.status({ accountId });
    expect(orgOwner).toEqual({
      account: { state: "enabled" },
      runtimes: { state: "enabled" },
      link: { orgSlug: "cloud-acme", scopes: ["unc.runtimes"], reauthRequired: false },
      uncover: { state: "disabled", reason: "access" },
      uncoverLink: { state: "disabled", reason: "access" },
    });
    expect(await db.select().from(uncCloudSync)).toHaveLength(1);
    expect(await caller.uncCloud.prepareLink({ reason: "uncover" })).toEqual({
      ready: false,
      reason: "access",
    });

    await db
      .update(members)
      .set({ role: "member" })
      .where(and(eq(members.userId, userId), eq(members.organizationId, accountId)));
    const member = await caller.uncCloud.status({ accountId });
    expect(member.account).toEqual({ state: "enabled" });
    expect(member.runtimes).toEqual({ state: "hidden" });
    await expect(
      caller.uncCloud.prepareLink({ reason: "runtimes", accountId }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller.uncCloud.billing({ accountId })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });

    const foreignId = "different-organization";
    await expect(caller.uncCloud.status({ accountId: foreignId })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(caller.uncCloud.billing({ accountId: foreignId })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(caller.uncCloud.prepareLink({ reason: "runtimes" })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
  } finally {
    vi.unstubAllEnvs();
    resetServerEnvCache();
  }
});

it("uses the linked user's bearer token only for authorized org billing and unlinks locally with dial-out off", async () => {
  const issuer = "https://localhost:9443";
  const publicOrigin = "http://localhost:8080";
  vi.stubEnv("E2E_DB", "pglite");
  vi.stubEnv("UNC_CLOUD_URL", issuer);
  vi.stubEnv("UNC_PUBLIC_URL", publicOrigin);
  vi.stubEnv("UNC_CLOUD_ACCESS", "runtimes");
  resetServerEnvCache();
  const fetch = vi
    .spyOn(cloudFetch, "uncCloudFetch")
    .mockResolvedValue(Response.json({ orgSlug: "cloud-acme", canProvision: true }));
  try {
    await db.insert(instanceSettings).values({
      key: "unc_cloud",
      value: {
        registration_state: "active",
        client_id: "cloud-client",
        client_secret_enc: encryptUncCloudSettingSecret("client_secret_enc", "secret"),
        registration_access_token_enc: encryptUncCloudSettingSecret(
          "registration_access_token_enc",
          "rat",
        ),
        registration_client_uri: `${issuer}/api/auth/oauth2/register/cloud-client`,
        registered_url: publicOrigin,
        registered_at: new Date().toISOString(),
        capabilities: {
          features: { account: true, runtimes: true, uncover: false },
          cloudRuntimeProtocolVersions: [],
          ttlSeconds: 86_400,
        },
        capabilities_fetched_at: new Date().toISOString(),
      },
    });
    const identity = { userId, providerId: "unc_cloud", accountId: "cloud-sub" };
    await db.insert(credentialAccounts).values({
      ...identity,
      id: "cloud-billing",
      cloudOrgId: "cloud-account",
      cloudOrgSlug: "cloud-acme",
      cloudScopes: ["openid"],
      cloudClientId: "cloud-client",
      cloudGrantId: "cloud-grant",
      cloudGrantAcked: true,
      accessToken: encryptCloudCredentialToken("accessToken", identity, "test-access-token"),
      refreshToken: encryptCloudCredentialToken("refreshToken", identity, "test-refresh-token"),
      accessTokenExpiresAt: new Date(Date.now() + 10 * 60_000),
    });
    expect(await caller.uncCloud.prepareLink({ reason: "runtimes", accountId })).toEqual({
      ready: true,
    });
    await expect(caller.uncCloud.billing({ accountId })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
    expect(fetch).not.toHaveBeenCalled();

    const link = eq(credentialAccounts.id, "cloud-billing");
    await db
      .update(credentialAccounts)
      .set({ cloudScopes: ["openid", "unc.runtimes"] })
      .where(link);
    expect(await caller.uncCloud.billing({ accountId })).toEqual({
      orgSlug: "cloud-acme",
      canProvision: true,
    });
    const call = fetch.mock.calls[0];
    expect(call?.[0]).toBe("runtimes");
    expect(String(call?.[1])).toBe(`${issuer}/api/cloud/v1/billing`);
    expect(new Headers(call?.[2]?.headers).get("Authorization")).toBe("Bearer test-access-token");

    vi.stubEnv("UNC_CLOUD_ACCESS", "none");
    resetServerEnvCache();
    expect(await caller.uncCloud.unlink()).toEqual({ ok: true });
    expect(await db.select().from(credentialAccounts).where(link)).toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect((await caller.linkedAccounts.list()).hasPassword).toBe(true);
  } finally {
    fetch.mockRestore();
    vi.unstubAllEnvs();
    resetServerEnvCache();
  }
});

it("lists eligible instances and existing links without exposing credentials, including after membership loss", async () => {
  const providerId = await instance();
  expect(await getLoginProviderFlags(db)).toEqual({
    github: false,
    gitlabCom: false,
    gitlabSelfHosted: true,
  });
  expect(await caller.linkedAccounts.list()).toMatchObject({
    hasPassword: true,
    rows: [
      {
        providerId,
        kind: "gitlab_self_hosted",
        host: "gitlab.corp",
        orgSlug: "linked-org",
        configured: true,
        link: null,
        canUnlink: false,
      },
    ],
  });
  await db
    .insert(credentialAccounts)
    .values({ id: "link", userId, providerId, accountId: "42", forgeLogin: "forge-user" });
  await db
    .delete(members)
    .where(and(eq(members.organizationId, accountId), eq(members.userId, userId)));
  const result = await caller.linkedAccounts.list();
  expect(result.rows).toHaveLength(1);
  expect(result.rows[0]).toMatchObject({
    providerId,
    orgSlug: "linked-org",
    link: { forgeLogin: "forge-user" },
    canUnlink: true,
  });
  expect(typeof result.rows[0]?.link?.linkedAt).toBe("string");
  expect(JSON.stringify(result)).not.toMatch(/client-secret|Ciphertext|accessToken|password12345/);
});

it("lists removed providers and counts every link as another sign-in method", async () => {
  await db.delete(credentialAccounts).where(eq(credentialAccounts.userId, userId));
  await db.insert(credentialAccounts).values([
    { id: "github", userId, providerId: "github", accountId: "42", forgeLogin: "gh-user" },
    { id: "other", userId, providerId: "gitlab", accountId: "43" },
  ]);
  const result = await caller.linkedAccounts.list();
  expect(result.hasPassword).toBe(false);
  expect(result.rows).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        providerId: "github",
        configured: false,
        canUnlink: true,
        canReconnect: false,
      }),
      expect.objectContaining({
        providerId: "gitlab",
        kind: "gitlab_com",
        configured: false,
        canUnlink: true,
      }),
    ]),
  );
  await db.delete(credentialAccounts).where(eq(credentialAccounts.id, "other"));
  expect((await caller.linkedAccounts.list()).rows[0]?.canUnlink).toBe(false);
});

it("propagates the request headers and sets a password only with the original session cookie", async () => {
  const context = await createTRPCContext(headers);
  expect(context.requestHeaders).toBe(headers);
  await db.delete(credentialAccounts).where(eq(credentialAccounts.userId, userId));
  const withoutHeaders = appRouter.createCaller({ db, session: context.session });
  await expect(
    withoutHeaders.linkedAccounts.setPassword({ newPassword: "a-new-password12" }),
  ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  const withoutCookie = appRouter.createCaller({
    db,
    session: context.session,
    requestHeaders: new Headers(),
  });
  await expect(
    withoutCookie.linkedAccounts.setPassword({ newPassword: "a-new-password12" }),
  ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  expect(await caller.linkedAccounts.setPassword({ newPassword: "a-new-password12" })).toEqual({
    ok: true,
  });
  expect((await caller.linkedAccounts.list()).hasPassword).toBe(true);
  await expect(
    caller.linkedAccounts.setPassword({ newPassword: "a-new-password12" }),
  ).rejects.toMatchObject({ code: "CONFLICT", message: "password_already_set" });
  const signedIn = await (
    await getAuth()
  ).api.signInEmail({
    body: { email: "linked@example.com", password: "a-new-password12" },
    asResponse: true,
  });
  expect(signedIn.ok).toBe(true);
});

it("loads only the tenant login's public GitLab fields and distinguishes an unknown account", async () => {
  const providerId = await instance();
  const policy = { canonicalOrigin: "https://unc.test", subdomains: true };
  expect(
    await loadTenantLogin(
      { policy: { ...policy, subdomains: false }, tenantSlug: "linked-org" },
      db,
    ),
  ).toBeNull();
  expect(await loadTenantLogin({ policy, tenantSlug: null }, db)).toBeNull();
  expect(await loadTenantLogin({ policy, tenantSlug: "linked-org" }, db)).toEqual({
    accountSlug: "linked-org",
    exists: true,
    gitlabInstances: [{ providerId, host: "gitlab.corp" }],
  });
  expect(await loadTenantLogin({ policy, tenantSlug: "unknown" }, db)).toEqual({
    accountSlug: "unknown",
    exists: false,
    gitlabInstances: [],
  });
});

it("resolves a self-hosted provider publicly with one generic refusal for every missing or invalid pair", async () => {
  const providerId = await instance();
  const publicCaller = appRouter.createCaller({ db, session: null });
  expect(
    await publicCaller.auth.resolveSelfHostedGitlab({
      orgSlug: "linked-org",
      host: "HTTPS://GitLab.Corp:443/",
    }),
  ).toEqual({ providerId });
  const expected = {
    code: "NOT_FOUND",
    message: "No self-hosted GitLab is registered for this organization and host",
  };
  for (const input of [
    { orgSlug: "unknown", host: "gitlab.corp" },
    { orgSlug: "linked-org", host: "other.corp" },
    { orgSlug: "linked-org", host: "http://gitlab.corp" },
  ])
    await expect(publicCaller.auth.resolveSelfHostedGitlab(input)).rejects.toMatchObject(expected);
});

it("throttles self-hosted provider lookups per client address", async () => {
  const providerId = await instance();
  // The suite runs with E2E_DB set, which disables limits like Better Auth's.
  vi.stubEnv("E2E_DB", "");
  const from = (source: string) =>
    appRouter.createCaller({
      db,
      session: null,
      requestHeaders: new Headers({ "x-unc-peer-source": source }),
    }).auth;
  const input = { orgSlug: "linked-org", host: "gitlab.corp" };
  const throttled = from("203.0.113.10");
  for (let attempt = 0; attempt < 10; attempt++)
    expect(await throttled.resolveSelfHostedGitlab(input)).toEqual({ providerId });
  await expect(throttled.resolveSelfHostedGitlab(input)).rejects.toMatchObject({
    code: "TOO_MANY_REQUESTS",
  });
  // Refusals count too, so guessing pairs from one address stops either way.
  await expect(
    throttled.resolveSelfHostedGitlab({ orgSlug: "unknown", host: "gitlab.corp" }),
  ).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
  expect(await from("203.0.113.11").resolveSelfHostedGitlab(input)).toEqual({ providerId });
});

it("does not throttle self-hosted provider lookups while E2E_DB disables limits", async () => {
  const providerId = await instance();
  const lookups = appRouter.createCaller({
    db,
    session: null,
    requestHeaders: new Headers({ "x-unc-peer-source": "203.0.113.20" }),
  }).auth;
  for (let attempt = 0; attempt < 12; attempt++)
    expect(
      await lookups.resolveSelfHostedGitlab({ orgSlug: "linked-org", host: "gitlab.corp" }),
    ).toEqual({ providerId });
});

it("unlinks through Better Auth with a real cookie, preserving password sign-in", async () => {
  await db.insert(credentialAccounts).values({
    id: "github-link",
    userId,
    providerId: "github",
    accountId: "42",
  });
  const context = await createTRPCContext(headers);
  const withoutCookie = appRouter.createCaller({ db, session: context.session });
  await expect(withoutCookie.linkedAccounts.unlink({ providerId: "github" })).rejects.toMatchObject(
    { code: "UNAUTHORIZED" },
  );
  expect(await caller.linkedAccounts.unlink({ providerId: "github" })).toEqual({ ok: true });
  const remaining = await db
    .select({ providerId: credentialAccounts.providerId })
    .from(credentialAccounts)
    .where(eq(credentialAccounts.userId, userId));
  expect(remaining).toEqual([{ providerId: "credential" }]);
});

it("serializes OAuth-only unlinks and refuses removal of the last sign-in method", async () => {
  await db.delete(credentialAccounts).where(eq(credentialAccounts.userId, userId));
  await db.insert(credentialAccounts).values([
    { id: "github-link", userId, providerId: "github", accountId: "42" },
    { id: "gitlab-link", userId, providerId: "gitlab", accountId: "43" },
  ]);
  expect(await caller.linkedAccounts.unlink({ providerId: "github" })).toEqual({ ok: true });
  await expect(caller.linkedAccounts.unlink({ providerId: "gitlab" })).rejects.toMatchObject({
    code: "PRECONDITION_FAILED",
    message: "last_sign_in_method",
  });
  expect((await caller.linkedAccounts.list()).rows).toMatchObject([
    { providerId: "gitlab", canUnlink: false },
  ]);
});

it("omits unsupported provider IDs from the view while counting them in the unlink guard", async () => {
  await db.delete(credentialAccounts).where(eq(credentialAccounts.userId, userId));
  await db.insert(credentialAccounts).values([
    { id: "github-link", userId, providerId: "github", accountId: "42" },
    { id: "other-link", userId, providerId: "retired-provider", accountId: "43" },
  ]);
  expect((await caller.linkedAccounts.list()).rows).toMatchObject([
    { providerId: "github", canUnlink: true },
  ]);
  expect((await caller.linkedAccounts.list()).rows).toHaveLength(1);
  expect(await caller.linkedAccounts.unlink({ providerId: "github" })).toEqual({ ok: true });
  await expect(
    caller.linkedAccounts.unlink({ providerId: "retired-provider" }),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "last_sign_in_method" });
});

it("keeps Better Auth's fresh-session refusal and rolls back the unlink", async () => {
  await db.insert(credentialAccounts).values({
    id: "github-link",
    userId,
    providerId: "github",
    accountId: "42",
  });
  await db
    .update(sessions)
    .set({ createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000) })
    .where(eq(sessions.userId, userId));
  const staleCaller = appRouter.createCaller(await createTRPCContext(headers));
  await expect(staleCaller.linkedAccounts.unlink({ providerId: "github" })).rejects.toMatchObject({
    code: "FORBIDDEN",
    message: "SESSION_NOT_FRESH",
  });
  expect((await caller.linkedAccounts.list()).rows[0]?.link).not.toBeNull();
});

it("cannot unlink another user's account", async () => {
  const other = await signUpAndCreateOrganization({
    auth: await getAuth(),
    email: "other@example.com",
    password: "password12345",
    handle: "other",
    organizationHandle: "other-org",
  });
  await db.insert(credentialAccounts).values({
    id: "other-link",
    userId: other.userId,
    providerId: "github",
    accountId: "42",
  });
  await expect(caller.linkedAccounts.unlink({ providerId: "github" })).rejects.toMatchObject({
    code: "NOT_FOUND",
    message: "linked_account_not_found",
  });
  const links = await db
    .select({ id: credentialAccounts.id })
    .from(credentialAccounts)
    .where(eq(credentialAccounts.id, "other-link"));
  expect(links).toEqual([{ id: "other-link" }]);
});

it.each([null, ""])(
  "refuses the last OAuth unlink when the credential password is %j",
  async (password) => {
    await db
      .update(credentialAccounts)
      .set({ password })
      .where(
        and(eq(credentialAccounts.userId, userId), eq(credentialAccounts.providerId, "credential")),
      );
    await db.insert(credentialAccounts).values({
      id: "github-link",
      userId,
      providerId: "github",
      accountId: "42",
    });
    expect((await caller.linkedAccounts.list()).hasPassword).toBe(false);
    await expect(caller.linkedAccounts.unlink({ providerId: "github" })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: "last_sign_in_method",
    });
  },
);

it("exposes the cloud link separately without counting it as a sign-in method or allowing generic unlink", async () => {
  vi.stubEnv("E2E_DB", "pglite");
  vi.stubEnv("UNC_CLOUD_URL", "https://localhost:9443");
  vi.stubEnv("UNC_CLOUD_ACCESS", "all");
  resetServerEnvCache();
  try {
    await db.delete(credentialAccounts).where(eq(credentialAccounts.userId, userId));
    await db.insert(credentialAccounts).values([
      { id: "forge", userId, providerId: "github", accountId: "42", forgeLogin: "gh" },
      {
        id: "cloud",
        userId,
        providerId: "unc_cloud",
        accountId: "cloud-sub",
        cloudOrgId: "org",
        cloudOrgSlug: "cloud-team",
        cloudScopes: ["openid", "unc.runtimes"],
        cloudReauthRequiredAt: new Date(),
      },
    ]);
    await db.insert(instanceSettings).values({
      key: "unc_cloud",
      value: {
        capabilities: {
          features: { account: true, runtimes: true, uncover: true },
          cloudRuntimeProtocolVersions: [31],
          ttlSeconds: 86_400,
        },
        capabilities_fetched_at: new Date().toISOString(),
      },
    });
    const list = await caller.linkedAccounts.list();
    expect(list).toMatchObject({
      hasPassword: false,
      rows: [{ providerId: "github", canUnlink: false }],
      uncCloud: {
        visibility: { state: "enabled" },
        link: { orgSlug: "cloud-team", scopes: ["openid", "unc.runtimes"], reauthRequired: true },
      },
    });
    expect(await db.select().from(uncCloudSync)).toHaveLength(1);
    await expect(caller.linkedAccounts.unlink({ providerId: "github" })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: "last_sign_in_method",
    });
    await expect(caller.linkedAccounts.unlink({ providerId: "unc_cloud" })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(await db.select().from(credentialAccounts)).toHaveLength(2);
  } finally {
    vi.unstubAllEnvs();
    resetServerEnvCache();
  }
});
