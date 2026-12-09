import * as instanceAdmin from "@/server/auth/instance-admin";
import * as authExtensions from "@/server/auth/extensions";
import * as cloudFetch from "@/server/unc-cloud/fetch";
import { encryptUncCloudSettingSecret } from "@/server/unc-cloud/settings";
import { resetServerEnvCache } from "@/env/server";
import { markSent, readTelemetrySettings } from "@/server/telemetry/settings";
import { z } from "zod";
import { readAuthConfigRevision } from "@/server/auth/auth-config-revision";
import { githubAppSettingSchema } from "@/server/db/json-types";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decryptGithubAppSecret } from "@/server/app-secrets";
import { getAuth } from "@/server/auth/auth";
import { instanceAdminEmails, isInstanceAdmin } from "@/server/auth/instance-admin";
import { credentialAccounts, instanceSettings, uncCloudSync, users } from "@/server/db/schema";
import { assertGithubAppEnv, loadGithubAppCredentials } from "@/server/git/github-app/config";
import { handleGithubAppManifestCallback } from "@/server/git/github-app/manifest-callback";
import {
  buildGithubAppManifest,
  signManifestState,
  readManifestState,
  githubAppManifestInputSchema,
  verifyManifestState,
} from "@/server/git/github-app/manifest";
import { clearGithubAppMetadataCache } from "@/server/git/github-app/view";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { signUpAndCreateOrganization } from "../helpers/fixtures";

const page = vi.hoisted(() => ({
  session: null as { user: { id: string; email: string } } | null,
}));

vi.mock("@/server/auth/session", () => ({
  getSessionCached: () => Promise.resolve(page.session),
}));

// The proxy stamps the page a signed-out visit asked for; the gate returns there.
vi.mock("next/headers", () => ({
  headers: () => Promise.resolve(new Headers({ "x-unc-return-path": "/admin?tab=hosts" })),
}));

vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`redirect:${to}`);
  },
  forbidden: () => {
    throw new Error("forbidden");
  },
}));

const { requireInstanceAdminPage } = await import("@/server/auth/instance-admin-page");

const PEM = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
  type: "pkcs1",
  format: "pem",
});

const CONVERSION = {
  id: 1048213,
  slug: "unc-acme",
  name: "unc-acme",
  node_id: "A_1",
  client_id: "Iv1.client",
  client_secret: "client-secret-value",
  webhook_secret: "webhook-secret-value",
  pem: PEM,
  html_url: "https://github.com/apps/unc-acme",
  owner: { login: "acme-inc", type: "Organization" },
  permissions: { contents: "write", metadata: "read" },
  events: ["push"],
};

interface Signed {
  caller: ReturnType<typeof appRouter.createCaller>;
  userId: string;
  sessionId: string;
  organizationId: string;
  email: string;
}

async function signIn(db: TestDb, email: string, handle: string): Promise<Signed> {
  const { headers, userId, organizationId } = await signUpAndCreateOrganization({
    auth: await getAuth(),
    email,
    password: "password12345",
    handle,
    organizationHandle: `${handle}-org`,
  });
  const ctx = await createTRPCContext(headers);
  ctx.db = db;
  if (!ctx.session) throw new Error("fixture: no session");
  return {
    caller: appRouter.createCaller(ctx),
    userId,
    sessionId: ctx.session.session.id,
    organizationId,
    email,
  };
}

function conversionFetch(status = 201) {
  return vi.fn((_url: string, _init: RequestInit) => {
    return Promise.resolve(
      new Response(JSON.stringify(CONVERSION), {
        status,
        headers: { "content-type": "application/json" },
      }),
    );
  });
}

function setEnvApp() {
  vi.stubEnv("GITHUB_APP_ID", "77");
  vi.stubEnv("GITHUB_APP_SLUG", "env-app");
  vi.stubEnv("GITHUB_APP_CLIENT_ID", "Iv1.env");
  vi.stubEnv("GITHUB_APP_CLIENT_SECRET", "env-client-secret");
  vi.stubEnv("GITHUB_APP_PRIVATE_KEY", PEM.replace(/\n/g, "\\n"));
  vi.stubEnv("GITHUB_APP_WEBHOOK_SECRET", "env-webhook-secret");
}

let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];

beforeEach(async () => {
  ({ db, pglite } = await createTestDatabase());
  clearGithubAppMetadataCache();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  resetServerEnvCache();
  vi.unstubAllGlobals();
  page.session = null;
  await destroyTestDatabase(pglite);
});

describe("unc cloud administration", () => {
  it("guards every private entry when the client is disabled, even with stored cloud data", async () => {
    const admin = await signIn(db, "cloud-admin@example.com", "cloud-admin");
    vi.stubEnv("E2E_DB", "pglite");
    vi.stubEnv("UNC_CLOUD_ACCESS", "all");
    vi.stubEnv("UNC_CLOUD_URL", "https://localhost:9443");
    vi.stubEnv("UNC_PUBLIC_URL", "http://localhost:8080");
    resetServerEnvCache();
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
        registration_client_uri: "https://localhost:9443/api/auth/oauth2/register/cloud-client",
        registered_url: "http://localhost:8080",
        registered_at: new Date().toISOString(),
      },
    });
    await db.insert(credentialAccounts).values({
      id: "cloud-link",
      providerId: "unc_cloud",
      accountId: "remote-user",
      userId: admin.userId,
      cloudOrgId: "org-cloud",
      cloudOrgSlug: "cloud-slug",
      cloudScopes: ["unc.runtimes"],
    });
    const registered = await db.select().from(instanceSettings);
    const links = await db.select().from(credentialAccounts);
    const veto = vi.spyOn(authExtensions, "uncCloudClientEnabled").mockReturnValue(false);
    const fetch = vi.spyOn(cloudFetch, "uncCloudFetch");
    try {
      const cloud = admin.caller.uncCloud;
      expect(await cloud.status({ accountId: admin.organizationId })).toEqual({
        account: { state: "hidden" },
        runtimes: { state: "hidden" },
        link: null,
        uncover: { state: "hidden" },
        uncoverLink: { state: "hidden" },
      });
      for (const invoke of [
        () => cloud.prepareLink({ reason: "account" }),
        () => cloud.billing({ accountId: admin.organizationId }),
        () => cloud.unlink(),
        () => cloud.admin.status(),
        () => cloud.admin.refreshCapabilities(),
        () => cloud.admin.reregister(),
      ]) {
        await expect(invoke()).rejects.toMatchObject({ code: "NOT_FOUND" });
      }
      expect(fetch).not.toHaveBeenCalled();
      expect(await db.select().from(uncCloudSync)).toEqual([]);
      expect(await db.select().from(instanceSettings)).toEqual(registered);
      expect(await db.select().from(credentialAccounts)).toEqual(links);
    } finally {
      veto.mockRestore();
      fetch.mockRestore();
    }
  });

  it("returns a failed Re-register outcome when the replacement DCR is unavailable", async () => {
    const admin = await signIn(db, "cloud-ops@example.com", "cloud-ops");
    vi.stubEnv("E2E_DB", "pglite");
    vi.stubEnv("UNC_CLOUD_ACCESS", "runtimes");
    vi.stubEnv("UNC_CLOUD_URL", "https://localhost:9443");
    vi.stubEnv("UNC_PUBLIC_URL", "http://localhost:8080");
    resetServerEnvCache();
    const fetch = vi
      .spyOn(cloudFetch, "uncCloudFetch")
      .mockResolvedValueOnce(Response.json({ error: "unavailable" }, { status: 503 }));
    try {
      expect(await admin.caller.uncCloud.admin.reregister()).toEqual({
        state: "registration_failed",
      });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(
        await db.select().from(instanceSettings).where(eq(instanceSettings.key, "unc_cloud")),
      ).toEqual([]);
    } finally {
      fetch.mockRestore();
    }
  });

  it("skips refresh-only instance admin lookups when dial-out is denied", async () => {
    const admin = await signIn(db, "cloud-ops@example.com", "cloud-ops");
    vi.stubEnv("UNC_CLOUD_ACCESS", "none");
    resetServerEnvCache();
    const lookup = vi.spyOn(instanceAdmin, "isInstanceAdmin");
    try {
      await admin.caller.uncCloud.status();
      await admin.caller.linkedAccounts.list();
      expect(lookup).not.toHaveBeenCalled();
      expect(await db.select().from(uncCloudSync)).toEqual([]);
    } finally {
      lookup.mockRestore();
    }
  });

  it("lets only instance admins inspect and schedule cloud capability discovery", async () => {
    const admin = await signIn(db, "cloud-ops@example.com", "cloud-ops");
    const member = await signIn(db, "cloud-member@example.com", "cloud-member");
    vi.stubEnv("UNC_INSTANCE_ADMIN_EMAILS", admin.email);
    vi.stubEnv("E2E_DB", "pglite");
    vi.stubEnv("UNC_CLOUD_ACCESS", "runtimes");
    vi.stubEnv("UNC_CLOUD_URL", "https://localhost:9443");
    vi.stubEnv("UNC_PUBLIC_URL", "http://localhost:8080");
    resetServerEnvCache();
    await expect(member.caller.uncCloud.admin.status()).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(member.caller.uncCloud.admin.refreshCapabilities()).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(member.caller.uncCloud.admin.reregister()).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(await db.select().from(uncCloudSync)).toEqual([]);
    expect(await admin.caller.uncCloud.admin.status()).toEqual({
      registrationState: null,
      invalidReason: null,
      capabilitiesFetchedAt: null,
      features: null,
      canRefresh: true,
      canReregister: true,
    });
    expect(await admin.caller.uncCloud.admin.refreshCapabilities()).toEqual({ scheduled: true });
    expect(await admin.caller.uncCloud.admin.refreshCapabilities()).toEqual({ scheduled: false });
  });
});

describe("instance admin", () => {
  it("parses the allowlist case-insensitively and falls back to the oldest user", async () => {
    expect([...instanceAdminEmails(" A@x.com, ,b@X.com ")]).toEqual(["a@x.com", "b@x.com"]);
    const first = await signIn(db, "first@example.com", "first");
    const second = await signIn(db, "second@example.com", "second");
    await db
      .update(users)
      .set({ createdAt: new Date(Date.now() + 60_000) })
      .where(eq(users.id, second.userId));
    expect(await isInstanceAdmin(db, { id: first.userId, email: first.email })).toBe(true);
    expect(await isInstanceAdmin(db, { id: second.userId, email: second.email })).toBe(false);

    vi.stubEnv("UNC_INSTANCE_ADMIN_EMAILS", "SECOND@example.com");
    expect(await isInstanceAdmin(db, { id: first.userId, email: first.email })).toBe(false);
    expect(await isInstanceAdmin(db, { id: second.userId, email: second.email })).toBe(true);
    expect(await second.caller.instanceAdmin.status()).toEqual({ isInstanceAdmin: true });
    expect(await first.caller.instanceAdmin.status()).toEqual({ isInstanceAdmin: false });
  });

  it("refuses non-admins on every GitHub App procedure", async () => {
    await signIn(db, "admin@example.com", "admin");
    const member = await signIn(db, "member@example.com", "member");
    const forbidden = { code: "FORBIDDEN" };
    await expect(member.caller.instanceAdmin.githubApp.get()).rejects.toMatchObject(forbidden);
    await expect(
      member.caller.instanceAdmin.githubApp.startManifest({ type: "user" }),
    ).rejects.toMatchObject(forbidden);
    await expect(member.caller.instanceAdmin.githubApp.remove()).rejects.toMatchObject(forbidden);
  });

  it("page gate redirects without a session and answers 403 to non-admins", async () => {
    const admin = await signIn(db, "admin@example.com", "admin");
    const member = await signIn(db, "member@example.com", "member");
    await expect(requireInstanceAdminPage()).rejects.toThrow(
      "redirect:/login?next=%2Fadmin%3Ftab%3Dhosts",
    );
    page.session = { user: { id: member.userId, email: member.email } };
    await expect(requireInstanceAdminPage()).rejects.toThrow("forbidden");
    page.session = { user: { id: admin.userId, email: admin.email } };
    await expect(requireInstanceAdminPage()).resolves.toBeUndefined();
  });
});

describe("instance admin private GitLab hosts", () => {
  it("gates access, rejects invalid rules, and atomically updates the settings revision", async () => {
    const admin = await signIn(db, "ops@example.com", "ops");
    const other = await signIn(db, "other@example.com", "other");
    const anonymous = appRouter.createCaller(await createTRPCContext(new Headers()));
    vi.stubEnv("UNC_INSTANCE_ADMIN_EMAILS", admin.email);

    const rules = [{ hostname: "gitlab.corp", cidrs: ["10.0.0.0/8", "fd00::/8"] }];
    await expect(anonymous.instanceAdmin.privateForgeHosts.get()).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
    await expect(anonymous.instanceAdmin.privateForgeHosts.set({ rules })).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
    await expect(other.caller.instanceAdmin.privateForgeHosts.get()).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(other.caller.instanceAdmin.privateForgeHosts.set({ rules })).rejects.toMatchObject(
      {
        code: "FORBIDDEN",
      },
    );

    const settings = admin.caller.instanceAdmin.privateForgeHosts;
    const revision = await readAuthConfigRevision(db);
    for (const invalid of [
      [{ hostname: "*.corp", cidrs: [] }],
      [{ hostname: "GitLab.corp", cidrs: [] }],
      [{ hostname: "gitlab.corp:8443", cidrs: [] }],
      [{ hostname: "gitlab.corp", cidrs: ["10.0.0.0/33"] }],
      [{ hostname: "gitlab.corp", cidrs: [""] }],
      [...rules, ...rules],
    ]) {
      await expect(settings.set({ rules: invalid })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
    expect(await readAuthConfigRevision(db)).toBe(revision);
    expect(await settings.get()).toEqual({ rules: [], source: "default" });

    expect(await settings.set({ rules })).toEqual({ rules, source: "stored" });
    expect(await readAuthConfigRevision(db)).toBe(revision + 1);
    expect(await settings.get()).toEqual({ rules, source: "stored" });

    expect(await settings.get()).toEqual({ rules, source: "stored" });
    expect(await settings.set({ rules: [] })).toEqual({ rules: [], source: "stored" });
    expect(await readAuthConfigRevision(db)).toBe(revision + 2);
    expect(await settings.get()).toEqual({ rules: [], source: "stored" });
  });
});

describe("instance admin telemetry", () => {
  function telemetryEndpoint(endpoint: string) {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("UNC_PUBLIC_URL", "https://unc.example");
    vi.stubEnv("E2E_DB", undefined);
    vi.stubEnv("DO_NOT_TRACK", undefined);
    vi.stubEnv("UNC_CLOUD_ACCESS", undefined);
    vi.stubEnv("UNC_TELEMETRY_ENDPOINT", endpoint);
    resetServerEnvCache();
  }

  it("reports only the public setting and redacted endpoint; a toggle changes only the stored preference", async () => {
    const admin = await signIn(db, "admin@example.com", "admin");
    vi.stubEnv("UNC_INSTANCE_ADMIN_EMAILS", admin.email);
    const telemetry = admin.caller.instanceAdmin.telemetry;
    telemetryEndpoint("https://telemetry.example.test/h?token=s#hidden");

    expect(await telemetry.get()).toEqual({
      enabled: true,
      envDisabledReason: null,
      lastSentAt: null,
      endpoint: "https://telemetry.example.test/h",
    });
    expect(await readTelemetrySettings(db)).toBeNull();
    expect(await telemetry.setEnabled({ enabled: true })).toEqual({ enabled: true });
    await markSent(db, "2026-11-18");
    const before = await readTelemetrySettings(db);
    expect(before?.last_sent_day).toBe("2026-11-18");
    expect(before?.last_sent_at).toBeTypeOf("string");

    expect(await telemetry.setEnabled({ enabled: false })).toEqual({ enabled: false });
    expect(await readTelemetrySettings(db)).toEqual({ ...before, enabled: false });
    expect(await telemetry.get()).toEqual({
      enabled: false,
      envDisabledReason: null,
      lastSentAt: before?.last_sent_at,
      endpoint: "https://telemetry.example.test/h",
    });

    vi.stubEnv("UNC_CLOUD_ACCESS", "none");
    resetServerEnvCache();
    expect(await telemetry.setEnabled({ enabled: true })).toEqual({ enabled: true });
    expect(await readTelemetrySettings(db)).toEqual(before);
    expect(await telemetry.get()).toEqual({
      enabled: true,
      envDisabledReason: "UNC_CLOUD_ACCESS excludes telemetry",
      lastSentAt: before?.last_sent_at,
      endpoint: "https://telemetry.example.test/h",
    });
  });

  it.each([
    "https://secret-user:secret-password@telemetry.example.test/h",
    "http://telemetry.example.test/secret",
  ])("does not expose the invalid override %s", async (endpoint) => {
    const admin = await signIn(db, "admin@example.com", "admin");
    vi.stubEnv("UNC_INSTANCE_ADMIN_EMAILS", admin.email);
    telemetryEndpoint(endpoint);
    expect(await admin.caller.instanceAdmin.telemetry.get()).toEqual({
      enabled: true,
      envDisabledReason: "invalid UNC_TELEMETRY_ENDPOINT",
      lastSentAt: null,
      endpoint: "<invalid>",
    });
  });

  it("refuses both procedures to an account owner who is not an instance administrator", async () => {
    const admin = await signIn(db, "admin@example.com", "admin");
    const owner = await signIn(db, "owner@example.com", "owner");
    vi.stubEnv("UNC_INSTANCE_ADMIN_EMAILS", admin.email);
    const telemetry = owner.caller.instanceAdmin.telemetry;
    const forbidden = { code: "FORBIDDEN" };
    await expect(telemetry.get()).rejects.toMatchObject(forbidden);
    await expect(telemetry.setEnabled({ enabled: false })).rejects.toMatchObject(forbidden);
    expect(await readTelemetrySettings(db)).toBeNull();
  });
});

describe("GitHub App manifest flow", () => {
  it("starts the manifest for an organization with signed, session-bound state", async () => {
    const admin = await signIn(db, "admin@example.com", "admin");
    const started = await admin.caller.instanceAdmin.githubApp.startManifest({
      type: "organization",
      login: "acme-inc",
    });
    const action = new URL(started.actionUrl);
    expect(`${action.origin}${action.pathname}`).toBe(
      "https://github.com/organizations/acme-inc/settings/apps/new",
    );
    const state = action.searchParams.get("state") ?? "";
    expect(verifyManifestState(state, { userId: admin.userId, sessionId: admin.sessionId })).toBe(
      true,
    );
    expect(verifyManifestState(state, { userId: admin.userId, sessionId: "other" })).toBe(false);
    const manifest = buildGithubAppManifest({ type: "organization", login: "acme-inc" });
    expect(JSON.parse(started.manifest)).toEqual(manifest);
    expect(manifest).toMatchObject({
      name: "unc-acme-inc",
      public: true,
      request_oauth_on_install: false,
      setup_on_update: true,
      default_permissions: {
        contents: "write",
        pull_requests: "write",
        issues: "write",
        metadata: "read",
        administration: "read",
        checks: "read",
        actions: "read",
        workflows: "write",
        emails: "read",
        members: "read",
      },
    });
    expect(manifest.default_permissions).not.toHaveProperty("email_addresses");
    const personal = await admin.caller.instanceAdmin.githubApp.startManifest({ type: "user" });
    const personalManifest = buildGithubAppManifest({ type: "user" });
    expect(JSON.parse(personal.manifest)).toEqual(personalManifest);
    expect(personalManifest.default_permissions).toEqual({
      deployments: "read",
      statuses: "read",
      contents: "write",
      pull_requests: "write",
      issues: "write",
      metadata: "read",
      administration: "read",
      checks: "read",
      actions: "read",
      workflows: "write",
      emails: "read",
    });
    expect(personalManifest.default_permissions).not.toHaveProperty("email_addresses");
    expect(manifest.callback_urls).toEqual([
      `${new URL(manifest.redirect_url).origin}/api/auth/callback/github`,
    ]);
    expect(manifest.redirect_url).toMatch(/\/api\/admin\/github-app\/manifest\/callback$/);
    expect(manifest.setup_url).toMatch(/\/api\/integrations\/github-app\/setup$/);
    expect(manifest.hook_attributes.url).toMatch(/\/api\/webhooks\/github-app$/);
    expect(manifest.default_events).not.toContain("installation");
    await expect(
      admin.caller.instanceAdmin.githubApp.startManifest({ type: "organization", login: "-bad" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it.each([{ type: "user" as const }, { type: "organization" as const, login: "acme-inc" }])(
    "changes only manifest visibility for $type owners",
    async (owner) => {
      const admin = await signIn(db, "admin@example.com", "admin");
      const publicManifest = buildGithubAppManifest({ ...owner, public: true });
      const privateManifest = buildGithubAppManifest({ ...owner, public: false });
      expect(privateManifest).toEqual({ ...publicManifest, public: false });
      expect(buildGithubAppManifest(owner)).toEqual(publicManifest);
      for (const isPublic of [true, false]) {
        const started = await admin.caller.instanceAdmin.githubApp.startManifest({
          ...owner,
          public: isPublic,
        });
        expect(JSON.parse(started.manifest)).toEqual({ ...publicManifest, public: isPublic });
        expect(
          readManifestState(new URL(started.actionUrl).searchParams.get("state") ?? "", admin),
        ).toEqual({ public: isPublic });
      }
      for (const value of ["false", 0, null, {}]) {
        expect(githubAppManifestInputSchema.safeParse({ ...owner, public: value }).success).toBe(
          false,
        );
      }
    },
  );

  it.each([true, false])(
    "stores verified public=%s through the callback and install projection",
    async (isPublic) => {
      const admin = await signIn(db, "admin@example.com", "admin");
      const started = await admin.caller.instanceAdmin.githubApp.startManifest({
        type: "user",
        public: isPublic,
      });
      const state = new URL(started.actionUrl).searchParams.get("state");
      expect(
        await handleGithubAppManifestCallback({
          db,
          session: admin,
          code: "visibility",
          state,
          fetch: conversionFetch(),
        }),
      ).toContain("created=1");
      const [row] = await db
        .select()
        .from(instanceSettings)
        .where(eq(instanceSettings.key, "github_app"));
      expect(githubAppSettingSchema.parse(row?.value).public).toBe(isPublic);
      expect(await admin.caller.instanceAdmin.githubApp.get()).toMatchObject({
        createdPublic: isPublic,
      });
      const accounts = await admin.caller.account.listMine();
      const accountId = accounts[0]?.id;
      if (!accountId) throw new Error("fixture account missing");
      expect(await admin.caller.accountGithubApp.installStatus({ accountId })).toMatchObject({
        appCreation: { public: isPublic, ownerLogin: "acme-inc" },
      });
      await db.execute(
        sql`UPDATE instance_settings SET value = value - 'public' WHERE key = 'github_app'`,
      );
      expect(await admin.caller.instanceAdmin.githubApp.get()).toMatchObject({
        createdPublic: false,
      });
      expect(await admin.caller.accountGithubApp.installStatus({ accountId })).toMatchObject({
        appCreation: { public: false },
      });
    },
  );

  it("verifies legacy state as private and refuses visibility tampering", () => {
    const binding = { userId: "admin", sessionId: "session" };
    const state = signManifestState(binding);
    const payload = state.split(".")[0] ?? "";
    const decoded = z
      .record(z.string(), z.unknown())
      .parse(JSON.parse(Buffer.from(payload, "base64url").toString()));
    delete decoded.public;
    const legacy = Buffer.from(JSON.stringify(decoded)).toString("base64url");
    const mac = createHmac("sha256", process.env.BETTER_AUTH_SECRET ?? "")
      .update(`unc/github-app-manifest-state/v1\0${legacy}`)
      .digest("base64url");
    expect(readManifestState(`${legacy}.${mac}`, binding)).toEqual({ public: false });
    const tampered = Buffer.from(JSON.stringify({ ...decoded, public: false })).toString(
      "base64url",
    );
    expect(readManifestState(`${tampered}.${state.split(".")[1]}`, binding)).toBeNull();
  });

  it("stores only ciphertext from the conversion, then refuses a second App", async () => {
    const admin = await signIn(db, "admin@example.com", "admin");
    const session = { userId: admin.userId, sessionId: admin.sessionId, email: admin.email };
    const fetch = conversionFetch();
    const state = signManifestState(session);
    const path = await handleGithubAppManifestCallback({
      db,
      session,
      code: "abc123",
      state,
      fetch,
    });
    expect(path).toBe("/home?settings=instance-github-app&created=1");
    expect(await readAuthConfigRevision(db)).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]?.[0]).toBe(
      "https://api.github.com/app-manifests/abc123/conversions",
    );

    const [raw] = await db
      .execute<{ value: string }>(
        sql`SELECT value::text AS value FROM instance_settings WHERE key = 'github_app'`,
      )
      .then((result) => result.rows);
    for (const secret of ["client-secret-value", "webhook-secret-value", "PRIVATE KEY"]) {
      expect(raw?.value).not.toContain(secret);
    }
    const [row] = await db
      .select()
      .from(instanceSettings)
      .where(eq(instanceSettings.key, "github_app"));
    const value = githubAppSettingSchema.parse(row?.value);
    expect(value.privateKeyCiphertext).toMatch(/^as1\./);
    expect(decryptGithubAppSecret("privateKey", value.privateKeyCiphertext)).toBe(PEM);
    expect(await loadGithubAppCredentials(db)).toMatchObject({
      source: "db",
      appId: 1048213,
      clientSecret: "client-secret-value",
      webhookSecret: "webhook-secret-value",
    });
    expect(await admin.caller.instanceAdmin.githubApp.get()).toMatchObject({
      configured: true,
      source: "db",
      slug: "unc-acme",
      ownerLogin: "acme-inc",
      permissions: { contents: "write", metadata: "read" },
    });
    const view = JSON.stringify(await admin.caller.instanceAdmin.githubApp.get());
    expect(view).not.toContain("secret-value");
    expect(view).not.toContain("Ciphertext");

    const again = await handleGithubAppManifestCallback({
      db,
      session,
      code: "second",
      state: signManifestState(session),
      fetch,
    });
    expect(again).toBe("/home?settings=instance-github-app&error=already_configured");
    expect(fetch).toHaveBeenCalledTimes(1);
    await expect(
      admin.caller.instanceAdmin.githubApp.startManifest({ type: "user" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    expect(await admin.caller.instanceAdmin.githubApp.remove()).toEqual({ removed: true });
    expect(await readAuthConfigRevision(db)).toBe(2);
    expect(await admin.caller.instanceAdmin.githubApp.get()).toMatchObject({ configured: false });
  });

  it("refuses tampered, expired, foreign-session and non-admin callbacks without spending the code", async () => {
    const admin = await signIn(db, "admin@example.com", "admin");
    const member = await signIn(db, "member@example.com", "member");
    const session = { userId: admin.userId, sessionId: admin.sessionId, email: admin.email };
    const fetch = conversionFetch();
    const state = signManifestState(session);
    const [payload = "", mac = ""] = state.split(".");
    const cases: [Parameters<typeof handleGithubAppManifestCallback>[0], string][] = [
      [{ db, session: null, code: "c", state, fetch }, "invalid_state"],
      [{ db, session, code: "c", state: `${payload}.${mac.slice(1)}A`, fetch }, "invalid_state"],
      [
        {
          db,
          session,
          code: "c",
          state: signManifestState(session, { nowMs: Date.now() - 31 * 60_000 }),
          fetch,
        },
        "invalid_state",
      ],
      [
        { db, session: { ...session, sessionId: "other" }, code: "c", state, fetch },
        "invalid_state",
      ],
      [
        {
          db,
          session: { userId: member.userId, sessionId: member.sessionId, email: member.email },
          code: "c",
          state: signManifestState({ userId: member.userId, sessionId: member.sessionId }),
          fetch,
        },
        "forbidden",
      ],
    ];
    for (const [input, error] of cases) {
      expect(await handleGithubAppManifestCallback(input)).toBe(
        `/home?settings=instance-github-app&error=${error}`,
      );
    }
    expect(fetch).not.toHaveBeenCalled();

    const failing = conversionFetch(404);
    expect(
      await handleGithubAppManifestCallback({ db, session, code: "c", state, fetch: failing }),
    ).toBe("/home?settings=instance-github-app&error=github_exchange_failed");
    expect(await db.select().from(instanceSettings)).toHaveLength(0);
  });

  it("the CHECK refuses plaintext secrets", async () => {
    await expect(
      db.execute(sql`INSERT INTO instance_settings (key, value) VALUES ('github_app',
        '{"clientSecretCiphertext":"as1.k.x","privateKeyCiphertext":"as1.k.x","privateKey":"pem"}'::jsonb)`),
    ).rejects.toThrow();
    await expect(
      db.execute(sql`INSERT INTO instance_settings (key, value) VALUES ('github_app',
        '{"clientSecretCiphertext":"plain","privateKeyCiphertext":"as1.k.x"}'::jsonb)`),
    ).rejects.toThrow();
  });
});

describe("GitHub App env override", () => {
  it("wins over the stored App, shows as env, and blocks start and remove", async () => {
    const admin = await signIn(db, "admin@example.com", "admin");
    const session = { userId: admin.userId, sessionId: admin.sessionId, email: admin.email };
    await handleGithubAppManifestCallback({
      db,
      session,
      code: "abc",
      state: signManifestState(session),
      fetch: conversionFetch(),
    });
    setEnvApp();
    const apiFetch = vi.fn((url: string) => {
      expect(url).toBe("https://api.github.com/app");
      return Promise.resolve(
        new Response(
          JSON.stringify({
            id: 77,
            slug: "env-app",
            name: "Env App",
            html_url: "https://github.com/apps/env-app",
            owner: { login: "env-owner", type: "Organization" },
            permissions: { contents: "write" },
            events: ["push"],
          }),
          { status: 200 },
        ),
      );
    });
    vi.stubGlobal("fetch", apiFetch);

    expect(await loadGithubAppCredentials(db)).toMatchObject({
      source: "env",
      appId: 77,
      clientSecret: "env-client-secret",
      privateKey: PEM,
    });
    expect(await admin.caller.instanceAdmin.githubApp.get()).toMatchObject({
      configured: true,
      source: "env",
      appId: 77,
      name: "Env App",
      createdPublic: null,
      ownerLogin: "env-owner",
      metadataError: null,
    });
    const precondition = { code: "PRECONDITION_FAILED" };
    await expect(
      admin.caller.instanceAdmin.githubApp.startManifest({ type: "user" }),
    ).rejects.toMatchObject(precondition);
    await expect(admin.caller.instanceAdmin.githubApp.remove()).rejects.toMatchObject(precondition);
    expect(
      await handleGithubAppManifestCallback({
        db,
        session,
        code: "abc",
        state: signManifestState(session),
        fetch: conversionFetch(),
      }),
    ).toBe("/home?settings=instance-github-app&error=env_override");
  });

  it("refuses a partial or malformed override at startup", () => {
    vi.stubEnv("GITHUB_APP_ID", "77");
    expect(() => {
      assertGithubAppEnv();
    }).toThrow(/partial.*GITHUB_APP_SLUG/);
    setEnvApp();
    vi.stubEnv("GITHUB_APP_PRIVATE_KEY", "not a key");
    expect(() => {
      assertGithubAppEnv();
    }).toThrow("GITHUB_APP_PRIVATE_KEY must be an RSA private key PEM");
    vi.stubEnv("GITHUB_APP_PRIVATE_KEY", PEM);
    expect(() => {
      assertGithubAppEnv();
    }).not.toThrow();
  });
});
