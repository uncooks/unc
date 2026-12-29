import { githubAppCoverageSource } from "@/server/git/github-app/coverage-source";
import { githubAppInstallationConfigSchema } from "@/server/db/json-types";
import { changedRemotes } from "@/server/integrations/change-events";
import * as hub from "@/server/ui/user-hub";
import type { JsonValue } from "@/lib/json-value";
import { registerForgeE2eOrigin } from "@/server/e2e/forge-network";
import { clearGithubAppMetadataCache, githubAppPublicView } from "@/server/git/github-app/view";
import { githubAppEventAvailability } from "@/server/git/github-app/capabilities";
import { remoteConnections } from "@/server/git/remote-connection";
import { syncInstallation } from "@/server/git/github-app/installation-sync";
import { reconcilePendingInstallation } from "@/server/git/github-app/installation-lifecycle";
import { credentialAccountTokenRef } from "@/server/app-secrets/credential-accounts";
import { randomUUID } from "node:crypto";
import { users, workflows } from "@/server/db/schema";
import { projectGitRemotes, projectLoops } from "@/server/db/schema";
import { reconcileIntegrationLoopSeeds } from "@/server/integrations/routing/loop-seeds";
import { forgeAutomationChoices } from "../helpers/forge-routing";
import { GET as setupRoute } from "@/app/api/integrations/github-app/setup/route";
import { GET as manifestRoute } from "@/app/api/admin/github-app/manifest/callback/route";
import { GET as linkErrorRoute } from "@/app/api/onboarding/github/link-error/route";
import { signManifestState } from "@/server/git/github-app/manifest";
import { onboardingGithubReturn } from "@/server/onboarding/github-return";
import { readOnboarding } from "@/server/onboarding/progress";
import {
  runWithForgeOAuthContext,
  recordForgeOAuthExchange,
  forgeAccountCommitted,
  forgeOAuthCredentialWritten,
} from "@/server/auth/forge-oauth-context";
import { and, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encryptAppSecret } from "@/server/app-secrets";
import { getAuth } from "@/server/auth/auth";
import {
  accountIntegrationProjects,
  accountIntegrations,
  credentialAccounts,
  githubAppInstallationReconciles,
  githubAppInstallStates,
  integrationChangeEvents,
  members,
  onboardingProgress,
} from "@/server/db/schema";
import { githubAppCoverageContainsSql } from "@/server/git/github-app/coverage";
import {
  handleGithubAppSetupCallback,
  startGithubAppInstall,
  verifyInstallState,
} from "@/server/git/github-app/install";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { setAccountGithubAppDepsForTests } from "@/server/trpc/routers/account-github-app";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, signUpAndCreateOrganization } from "../helpers/fixtures";
import {
  createFakeGithubApp,
  FAKE_GITHUB_APP_CREDENTIALS,
  stubFakeGithubAppEnv,
  type FakeGithubApp,
} from "../helpers/fake-github-app";

function accessRef(userId: string, accountId = "1001") {
  return credentialAccountTokenRef("access_token_ciphertext", {
    userId,
    providerId: "github",
    accountId,
  });
}

let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
let accountId: string;
let userId: string;
let sessionId: string;
let headers: Headers;
let caller: ReturnType<typeof appRouter.createCaller>;
let github: FakeGithubApp;

async function linkGithub(
  forUserId: string,
  token: string,
  forgeAccountId = "1001",
  oauthClientId = FAKE_GITHUB_APP_CREDENTIALS.clientId,
) {
  await db.insert(credentialAccounts).values({
    id: `link-${forUserId}`,
    userId: forUserId,
    providerId: "github",
    accountId: forgeAccountId,
    oauthClientId,
    accessToken: encryptAppSecret(accessRef(forUserId, forgeAccountId), token),
    accessTokenExpiresAt: null,
    scope: "",
  });
}

async function addUser(email: string, role: "member" | "admin") {
  const signed = await signUpAndCreateOrganization({
    auth: await getAuth(),
    email,
    password: "password12345",
    handle: email.split("@")[0] ?? "user",
    organizationHandle: "acme-org",
  });
  await db
    .update(members)
    .set({ role })
    .where(and(eq(members.userId, signed.userId), eq(members.organizationId, accountId)));
  return { ...signed, caller: appRouter.createCaller(await createTRPCContext(signed.headers)) };
}

async function stateFor(input: { accountId?: string; userId?: string; sessionId?: string } = {}) {
  const url = await startGithubAppInstall(db, {
    accountId: input.accountId ?? accountId,
    userId: input.userId ?? userId,
    sessionId: input.sessionId ?? sessionId,
    slug: "unc-test",
  });
  return new URL(url).searchParams.get("state") ?? "";
}

async function setup(
  state: string | null,
  installationId: string | null = "42",
  overrides: Partial<Parameters<typeof handleGithubAppSetupCallback>[0]> = {},
) {
  return handleGithubAppSetupCallback({
    db,
    session: { userId, sessionId },
    installationId,
    setupAction: "install",
    state,
    github: github.deps,
    ...overrides,
  });
}

async function rows() {
  return db
    .select()
    .from(accountIntegrations)
    .where(eq(accountIntegrations.provider, "github_app"));
}

beforeEach(async () => {
  ({ db, pglite } = await createTestDatabase());
  stubFakeGithubAppEnv(vi.stubEnv);
  const signed = await signUpAndCreateOrganization({
    auth: await getAuth(),
    email: "owner@example.com",
    password: "password12345",
    handle: "owner",
    organizationHandle: "acme-org",
  });
  accountId = signed.organizationId;
  userId = signed.userId;
  headers = signed.headers;
  const session = await (await getAuth()).api.getSession({ headers });
  sessionId = session?.session.id ?? "";
  caller = appRouter.createCaller(await createTRPCContext(headers));
  github = createFakeGithubApp();
  github.install(42, {
    login: "acme",
    repos: [
      { id: 7, fullName: "acme/api" },
      { id: 8, fullName: "acme/web" },
    ],
  });
  github.userTokens.set("gho_owner", [42]);
});

afterEach(async () => {
  setAccountGithubAppDepsForTests(null);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await destroyTestDatabase(pglite);
});

function appCoverage(repoId: string) {
  return db.execute(
    githubAppCoverageSource.candidatesSql({
      accountId: sql`${accountId}::text`,
      projectId: sql`NULL::text`,
      repoUrl: sql`'https://github.com/acme/api'::text`,
      provider: sql`'github'::text`,
      forgeRepoId: sql`${repoId}::text`,
    }),
  );
}

describe("GitHub App install", () => {
  it("reports install status and builds a signed single-use install URL", async () => {
    expect(await caller.accountGithubApp.installStatus({ accountId })).toEqual({
      appConfigured: true,
      githubLinked: false,
      appCreation: null,
    });
    await linkGithub(userId, "gho_owner");
    expect((await caller.accountGithubApp.installStatus({ accountId })).githubLinked).toBe(true);
    const { url } = await caller.accountGithubApp.startInstall({ accountId });
    const parsed = new URL(url);
    expect(`${parsed.origin}${parsed.pathname}`).toBe(
      "https://github.com/apps/unc-test/installations/new",
    );
    expect(parsed.searchParams.get("state")).toMatch(/^[\w-]+\.[\w-]+$/);
    expect(await db.select().from(githubAppInstallStates)).toHaveLength(1);
  });

  it("binds an accessible installation with config, complete coverage and a change event", async () => {
    await linkGithub(userId, "gho_owner");
    const path = await setup(await stateFor());
    expect(path).toBe(
      "/home?accountSlug=acme-org&settings=org-integrations&githubApp=installed&githubAppLogin=acme",
    );
    const [row] = await rows();
    expect(row).toMatchObject({
      accountId,
      externalId: "42",
      displayName: "acme",
      coverage: [
        { repoId: "7", fullName: "acme/api", key: "acme/api" },
        { repoId: "8", fullName: "acme/web", key: "acme/web" },
      ],
    });
    expect(row?.config).toMatchObject({
      targetLogin: "acme",
      targetType: "Organization",
      repositorySelection: "all",
      suspendedAt: null,
      boundByUserId: userId,
    });
    const events = await db.select().from(integrationChangeEvents);
    expect(events).toMatchObject([
      { integrationId: row?.id, kind: "bound", provider: "github_app" },
    ]);
    expect(await db.select().from(githubAppInstallStates)).toHaveLength(0);
    // GitHub's metadata is read after the bind snapshot, never from the verification listing.
    const paths = github.requests.map((request) => request.path);
    expect(paths.indexOf("/app/installations/42")).toBeGreaterThan(
      paths.indexOf("/user/installations"),
    );
  });

  it("finds coverage through the GIN containment lookup", async () => {
    await linkGithub(userId, "gho_owner");
    await setup(await stateFor());
    expect((await appCoverage("8")).rows).toHaveLength(1);
    expect((await appCoverage("9")).rows).toHaveLength(0);
    const query = db
      .select({ id: accountIntegrations.id })
      .from(accountIntegrations)
      .where(githubAppCoverageContainsSql("8"))
      .toSQL();
    expect(query.sql).toContain(
      `"account_integrations"."coverage" @> jsonb_build_array(jsonb_build_object('repoId', $1::text))`,
    );
    await pglite.exec("SET enable_seqscan = off");
    const plan = await pglite.query<{ "QUERY PLAN": string }>(
      `EXPLAIN SELECT id FROM account_integrations WHERE coverage @> jsonb_build_array(jsonb_build_object('repoId', '8'::text))`,
    );
    expect(plan.rows.map((line) => line["QUERY PLAN"]).join("\n")).toContain(
      "account_integrations_coverage_gin",
    );
  });

  it("rebinds the same account's installation and refuses one bound to another account", async () => {
    await linkGithub(userId, "gho_owner");
    await setup(await stateFor());
    github.install(42, { login: "acme-renamed", repos: [{ id: 7, fullName: "acme/api" }] });
    expect(await setup(await stateFor())).toContain("githubApp=installed");
    const [row] = await rows();
    expect(row?.displayName).toBe("acme-renamed");
    expect(row?.coverage).toEqual([{ repoId: "7", fullName: "acme/api", key: "acme/api" }]);

    const other = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "other@example.com",
      password: "password12345",
      handle: "other",
      organizationHandle: "other-org",
    });
    const otherSession = await (await getAuth()).api.getSession({ headers: other.headers });
    await linkGithub(other.userId, "gho_other", "2002");
    github.userTokens.set("gho_other", [42]);
    const path = await handleGithubAppSetupCallback({
      db,
      session: { userId: other.userId, sessionId: otherSession?.session.id ?? "" },
      installationId: "42",
      setupAction: "install",
      state: await stateFor({
        accountId: other.organizationId,
        userId: other.userId,
        sessionId: otherSession?.session.id ?? "",
      }),
      github: github.deps,
    });
    expect(path).toBe(
      "/home?accountSlug=other-org&settings=org-integrations&githubApp=bound_elsewhere",
    );
    expect(await rows()).toHaveLength(1);
  });

  it("refuses forged, expired, replayed and other-session states without writing a row", async () => {
    await linkGithub(userId, "gho_owner");
    const state = await stateFor();
    const [payload, mac] = state.split(".");
    expect(
      await setup(`${payload ?? ""}.${(mac ?? "").replace(/^./, (c) => (c === "A" ? "B" : "A"))}`),
    ).toBe("/home?githubApp=invalid_state");
    expect(await setup(state, "42", { nowMs: Date.now() + 31 * 60_000 })).toBe(
      "/home?githubApp=invalid_state",
    );
    expect(await setup(state, "42", { session: { userId, sessionId: "another-session" } })).toBe(
      "/home?githubApp=invalid_state",
    );
    expect(await setup(state, "42", { session: null })).toBe("/home?githubApp=invalid_state");
    expect(await setup(state)).toContain("githubApp=installed");
    await db.delete(accountIntegrations);
    expect(await setup(state)).toBe("/home?githubApp=invalid_state");
    expect(await rows()).toHaveLength(0);
  });

  it("maps every pre-bind refusal to its code with no row", async () => {
    const fail = (code: string) =>
      `/home?accountSlug=acme-org&settings=org-integrations&githubApp=${code}`;
    expect(await setup(await stateFor())).toBe(fail("link_required"));
    await linkGithub(userId, "gho_revoked");
    expect(await setup(await stateFor())).toBe(fail("link_reauth"));
    await db
      .update(credentialAccounts)
      .set({ accessToken: encryptAppSecret(accessRef(userId), "gho_owner") });
    expect(await setup(await stateFor(), "abc")).toBe(fail("invalid_installation"));
    github.install(43);
    expect(await setup(await stateFor(), "43")).toBe(fail("installation_not_accessible"));
    github.setIntercept((request) =>
      request.path === "/user/installations" ? new Response("{}", { status: 502 }) : undefined,
    );
    expect(await setup(await stateFor())).toBe(fail("verification_failed"));
    github.setIntercept(null);
    await db.update(members).set({ role: "member" }).where(eq(members.userId, userId));
    expect(await setup(await stateFor())).toBe(fail("forbidden"));
    expect(await rows()).toHaveLength(0);
    expect(
      await handleGithubAppSetupCallback({
        db,
        session: null,
        installationId: "42",
        setupAction: "request",
        state: null,
      }),
    ).toBe("/login?next=%2Fapi%2Fintegrations%2Fgithub-app%2Fsetup%3Finstallation_id%3D42");
    expect(
      await handleGithubAppSetupCallback({
        db,
        session: null,
        installationId: "42",
        setupAction: "update",
        state: null,
      }),
    ).toBe("/login?next=%2Fapi%2Fintegrations%2Fgithub-app%2Fsetup%3Finstallation_id%3D42");
  });

  it("asks to reconnect a link issued by a replaced App without listing installations", async () => {
    await linkGithub(userId, "gho_owner", "1001", "Iv1.previous-app");
    expect(await setup(await stateFor())).toBe(
      "/home?accountSlug=acme-org&settings=org-integrations&githubApp=link_reauth",
    );
    await expect(
      caller.accountGithubApp.connectInstallation({ accountId, installationId: "42" }),
    ).rejects.toThrow("link_reauth");
    await expect(caller.accountGithubApp.listAvailableInstallations({ accountId })).rejects.toThrow(
      "link_reauth",
    );
    expect(github.requests.filter((request) => request.path === "/user/installations")).toEqual([]);
    expect(await rows()).toHaveLength(0);
  });

  it("refuses with not_configured when the App env is gone at callback time", async () => {
    await linkGithub(userId, "gho_owner");
    const state = await stateFor();
    vi.unstubAllEnvs();
    expect(await setup(state)).toBe(
      "/home?accountSlug=acme-org&settings=org-integrations&githubApp=not_configured",
    );
  });

  it("forbids members from installStatus and startInstall", async () => {
    const member = await addUser("member@example.com", "member");
    await expect(member.caller.accountGithubApp.installStatus({ accountId })).rejects.toMatchObject(
      {
        code: "FORBIDDEN",
      },
    );
    await expect(member.caller.accountGithubApp.startInstall({ accountId })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });
});

describe("GitHub App management", () => {
  async function bind() {
    await linkGithub(userId, "gho_owner");
    expect(await setup(await stateFor())).toContain("githubApp=installed");
    const [row] = await rows();
    if (!row) throw new Error("installation row missing");
    setAccountGithubAppDepsForTests(github.deps);
    return row;
  }

  async function kinds() {
    return (
      await db.select().from(integrationChangeEvents).orderBy(integrationChangeEvents.id)
    ).map((event) => event.kind);
  }

  afterEach(() => {
    setAccountGithubAppDepsForTests(null);
  });

  it("All projects coverage and reconciliation activate only the explicitly connected project", async () => {
    const one = await scaffoldTask(db, {
      accountId,
      userId,
      repository: { repoUrl: "https://github.com/acme/api", forgeRepoId: "7" },
    });
    const two = await scaffoldTask(db, {
      accountId,
      userId,
      repository: { repoUrl: "https://github.com/acme/web", forgeRepoId: "8" },
    });
    const status = (projectId: string) =>
      db.select().from(projectGitRemotes).where(eq(projectGitRemotes.projectId, projectId));
    const integration = await bind();
    const selected = await caller.directory.setIntegrationAccess({
      accountIntegrationId: integration.id,
      mode: "selected_projects",
      projects: [{ projectId: one.projectId, runtimeId: null, workflowId: null }],
      accessRevision: integration.accessRevision,
    });
    await caller.directory.setIntegrationAccess({
      accountIntegrationId: integration.id,
      mode: "all_projects",
      projects: [],
      accessRevision: selected.accessRevision,
    });
    await caller.accountGithubApp.refreshCoverage({ integrationId: integration.id });
    const [snapshot] = await rows();
    const config = githubAppInstallationConfigSchema.parse(snapshot?.config);
    // Exact automation requires fresh push capability from the installation.
    await db
      .update(accountIntegrations)
      .set({
        config: {
          ...config,
          capabilities: {
            events: null,
            appPermissions: null,
            permissions: { contents: "write", workflows: "write", metadata: "read" },
            checkedAt: new Date().toISOString(),
          },
        },
      })
      .where(eq(accountIntegrations.id, integration.id));
    await reconcileIntegrationLoopSeeds(db);
    for (const id of [one.projectId, two.projectId]) {
      expect((await status(id))[0]?.forgeAutomation).toBeNull();
      expect(
        await db.select().from(projectLoops).where(eq(projectLoops.projectId, id)),
      ).toHaveLength(0);
    }
    const explicitMember = randomUUID(),
      explicitCode = randomUUID();
    await db.insert(users).values({
      id: explicitMember,
      name: "Chosen member",
      email: `${explicitMember}@example.test`,
    });
    await db.insert(members).values({
      id: randomUUID(),
      organizationId: accountId,
      userId: explicitMember,
      role: "member",
      createdAt: new Date(),
    });
    const [originalCode] = await db
      .select()
      .from(workflows)
      .where(eq(workflows.id, one.workflowId));
    if (!originalCode) throw new Error("Missing code workflow");
    await db.insert(workflows).values({ ...originalCode, id: explicitCode, name: "Chosen-code" });
    const choices = await forgeAutomationChoices(db, {
      ...one,
      userId: explicitMember,
      workflowId: explicitCode,
    });
    const remoteId = (await status(one.projectId))[0]?.id;
    if (!remoteId) throw new Error("Missing exact fixture repository");
    const ref = { accountId, projectId: one.projectId, remoteId };
    const { status: options } = await caller.projectRemotes.forgeAutomation(ref);
    if (!options.authorityVersion) throw new Error("Missing exact fixture authority");
    await caller.projectRemotes.connectForgeAutomation({
      ...ref,
      ...choices,
      expectedEpoch: options.epoch,
      expectedAuthorityVersion: options.authorityVersion,
    });
    await caller.accountGithubApp.refreshCoverage({ integrationId: integration.id });
    await reconcileIntegrationLoopSeeds(db);
    const seeded = await caller.loop.list({ projectId: one.projectId });
    expect(seeded).toHaveLength(15);
    for (const seed of seeded) {
      expect(seed.revision?.runAsUserId).toBe(choices.runAsUserId);
      if (seed.action === "create")
        expect(seed.revision).toMatchObject({
          runtimeId: choices.runtimeId,
          workflowId: seed.systemKey?.endsWith(":converse")
            ? choices.converseWorkflowId
            : choices.implementWorkflowId,
        });
    }
    expect((await status(two.projectId))[0]?.forgeAutomation).toBeNull();
    expect(await caller.loop.list({ projectId: two.projectId })).toHaveLength(0);
  });

  it("refreshes coverage and capability freshness without bumping unchanged authority", async () => {
    const row = await bind();
    github.install(42, { login: "acme", repos: [{ id: 7, fullName: "acme/api" }] });
    expect(await caller.accountGithubApp.refreshCoverage({ integrationId: row.id })).toEqual({
      repoCount: 1,
      suspended: false,
    });
    const [changed] = await rows();
    expect(changed?.coverage).toEqual([{ repoId: "7", fullName: "acme/api", key: "acme/api" }]);
    expect(changed?.lifecycleRevision).toBe(row.lifecycleRevision + 1);
    expect(await kinds()).toEqual(["bound", "synced"]);

    await new Promise((resolve) => setTimeout(resolve, 5));
    await caller.accountGithubApp.refreshCoverage({ integrationId: row.id });
    const [same] = await rows();
    expect(same?.lifecycleRevision).toBe(changed?.lifecycleRevision);
    expect(same?.coverage).toEqual(changed?.coverage);
    const before = changed?.config as {
      coverageSyncedAt: string;
      capabilities: { checkedAt: string };
    };
    const after = same?.config as { coverageSyncedAt: string; capabilities: { checkedAt: string } };
    expect(after.coverageSyncedAt > before.coverageSyncedAt).toBe(true);
    expect(after.capabilities.checkedAt > before.capabilities.checkedAt).toBe(true);
    expect({
      ...after,
      coverageSyncedAt: null,
      capabilities: { ...after.capabilities, checkedAt: null },
    }).toEqual({
      ...before,
      coverageSyncedAt: null,
      capabilities: { ...before.capabilities, checkedAt: null },
    });
    expect(await kinds()).toEqual(["bound", "synced"]);
  });

  it("fails closed on a GitHub failure and clears on the next refresh", async () => {
    const row = await bind();
    github.setIntercept((request) =>
      request.path === "/installation/repositories"
        ? new Response("{}", { status: 502 })
        : undefined,
    );
    await expect(
      caller.accountGithubApp.refreshCoverage({ integrationId: row.id }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "github_unreachable" });
    expect((await rows())[0]?.healthError).toBe("sync_failed");
    expect((await appCoverage("7")).rows).toHaveLength(0);
    const listed = await caller.directory.listAccountIntegrations({ accountId });
    expect(listed.find((entry) => entry.id === row.id)).toMatchObject({ status: "sync_failed" });

    github.setIntercept(null);
    await caller.accountGithubApp.refreshCoverage({ integrationId: row.id });
    expect((await rows())[0]?.healthError).toBeNull();
    expect(await kinds()).toEqual(["bound", "sync_failed", "synced"]);
  });

  it("fails a refresh whose fence never settles closed and reports coverage_changed", async () => {
    const row = await bind();
    github.setIntercept(async (request) => {
      if (request.path === "/installation/repositories") {
        await db
          .update(accountIntegrations)
          .set({ lifecycleRevision: sql`${accountIntegrations.lifecycleRevision} + 1` });
      }
      return undefined;
    });
    await expect(
      caller.accountGithubApp.refreshCoverage({ integrationId: row.id }),
    ).rejects.toMatchObject({ code: "CONFLICT", message: "coverage_changed" });
    const [after] = await rows();
    expect(after?.healthError).toBe("sync_failed");
    // Three fence bumps from the intercept, one from the failure write.
    expect(after?.lifecycleRevision).toBe(row.lifecycleRevision + 4);
    expect((await appCoverage("7")).rows).toHaveLength(0);
    expect((await kinds()).at(-1)).toBe("sync_failed");
  });

  it("refuses to refresh an uninstalled installation and reports a suspended one", async () => {
    const row = await bind();
    const installation = github.installations.get(42);
    if (!installation) throw new Error("fake installation missing");
    installation.suspendedAt = "2026-10-19T00:00:00Z";
    expect(await caller.accountGithubApp.refreshCoverage({ integrationId: row.id })).toEqual({
      repoCount: 2,
      suspended: true,
    });
    const listed = await caller.directory.listAccountIntegrations({ accountId });
    expect(listed.find((entry) => entry.id === row.id)).toMatchObject({ status: "suspended" });

    github.installations.delete(42);
    await expect(
      caller.accountGithubApp.refreshCoverage({ integrationId: row.id }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "uninstalled" });
    expect((await rows())[0]).toMatchObject({ disabledReason: "uninstalled", coverage: [] });
    await expect(
      caller.accountGithubApp.refreshCoverage({ integrationId: row.id }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "uninstalled" });
    const after = await caller.directory.listAccountIntegrations({ accountId });
    expect(after.find((entry) => entry.id === row.id)).toMatchObject({ status: "uninstalled" });
  });

  it("projects installation fields, lists project wake-bot settings and removes it", async () => {
    const row = await bind();
    const { projectId } = await scaffoldTask(db, { accountId, userId, withWorker: false });
    const listed = await caller.directory.listAccountIntegrations({ accountId });
    expect(listed.find((entry) => entry.id === row.id)).toMatchObject({
      provider: "github_app",
      status: "connected",
      githubApp: {
        installationId: "42",
        targetLogin: "acme",
        targetType: "Organization",
        repositorySelection: "all",
        repoCount: 2,
        suspendedAt: null,
        boundBy: "owner",
        settingsUrl: "https://github.com/organizations/acme/settings/installations/42",
      },
    });
    const detail = await caller.directory.getAccountIntegration({ id: row.id });
    expect(detail.githubAppCoverage).toEqual([
      { repoId: "7", fullName: "acme/api", key: "acme/api" },
      { repoId: "8", fullName: "acme/web", key: "acme/web" },
    ]);
    expect(await caller.directory.listProjectIntegrations({ projectId })).toMatchObject({
      integrations: [{ id: row.id, provider: "github_app", wakeBots: [] }],
      totalAccountIntegrations: 1,
    });

    await caller.directory.setIntegrationAccess({
      accountIntegrationId: row.id,
      mode: "selected_projects",
      projects: [{ projectId, runtimeId: null, workflowId: null }],
      accessRevision: row.accessRevision,
    });
    await caller.accountGithubApp.remove({ integrationId: row.id });
    expect(await rows()).toHaveLength(0);
    expect(
      await db
        .select()
        .from(accountIntegrationProjects)
        .where(eq(accountIntegrationProjects.accountIntegrationId, row.id)),
    ).toHaveLength(0);
    const events = await db
      .select()
      .from(integrationChangeEvents)
      .orderBy(integrationChangeEvents.id);
    expect(events.at(-1)).toMatchObject({ kind: "removed", integrationId: row.id });
    expect(github.installations.has(42)).toBe(true);
  });

  it("projects boundBy as null once the binding user is gone", async () => {
    const row = await bind();
    await db
      .update(accountIntegrations)
      .set({
        config: sql`jsonb_set(${accountIntegrations.config}, '{boundByUserId}', '"gone-user"')`,
      })
      .where(eq(accountIntegrations.id, row.id));
    const listed = await caller.directory.listAccountIntegrations({ accountId });
    expect(listed.find((entry) => entry.id === row.id)?.githubApp).toMatchObject({
      boundBy: null,
    });
  });

  it("emits access_changed from every grant writer and refuses unsupported procedures", async () => {
    const row = await bind();
    const { projectId } = await scaffoldTask(db, {
      accountId,
      userId,
      withWorker: false,
      repository: { repoUrl: "https://github.com/acme/api", forgeRepoId: "7" },
    });
    const [remote] = await db
      .select()
      .from(projectGitRemotes)
      .where(eq(projectGitRemotes.projectId, projectId));
    if (!remote) throw new Error("Missing exact fixture repository");
    const set = await caller.directory.setIntegrationAccess({
      accountIntegrationId: row.id,
      mode: "selected_projects",
      projects: [],
      accessRevision: row.accessRevision,
    });
    const granted = await caller.directory.grantProjectAccess({
      accountIntegrationId: row.id,
      projectId,
      accessRevision: set.accessRevision,
    });
    const revoked = await caller.directory.revokeProjectAccess({
      accountIntegrationId: row.id,
      projectId,
      accessRevision: granted.accessRevision,
    });
    const access = (
      await db.select().from(integrationChangeEvents).orderBy(integrationChangeEvents.id)
    ).filter((event) => changedRemotes(event.kind) !== undefined);
    expect(access.map((event) => event.accessRevision)).toEqual([
      set.accessRevision,
      granted.accessRevision,
      revoked.accessRevision,
    ]);

    expect(access.map((event) => changedRemotes(event.kind))).toEqual([
      [remote.id],
      [remote.id],
      [remote.id],
    ]);
    await expect(
      caller.directory.grantProjectAccess({
        accountIntegrationId: row.id,
        projectId,
        accessRevision: revoked.accessRevision,
        binding: {
          runtimeId: "q",
          workflowId: "w",
          taskNotificationsEnabled: true,
        },
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: `github_app integration ${row.id} does not take a Slack binding`,
    });
    const notSupported = {
      code: "BAD_REQUEST",
      message: "GitHub App integrations have no credentials or Slack settings to manage here",
    };
    await expect(
      caller.directory.disconnectIntegration({ accountIntegrationId: row.id }),
    ).rejects.toMatchObject(notSupported);
    await expect(
      caller.directory.reconnectIntegration({ accountIntegrationId: row.id, lifecycleRevision: 0 }),
    ).rejects.toMatchObject(notSupported);
    await expect(
      caller.directory.rotateIntegrationCredentials({
        accountIntegrationId: row.id,
        botToken: "xoxb",
        signingSecret: "secret",
      }),
    ).rejects.toMatchObject(notSupported);
    await expect(
      caller.directory.checkIntegrationHealth({ accountIntegrationId: row.id }),
    ).rejects.toMatchObject(notSupported);
  });

  it.each(["failure", "success"] as const)(
    "never writes to a replacement binding rebound mid-refresh (%s path)",
    async (path) => {
      const row = await bind();
      const other = await signUpAndCreateOrganization({
        auth: await getAuth(),
        email: "other@example.com",
        password: "password12345",
        handle: "other",
        organizationHandle: "other-org",
      });
      const replacementId = "replacement-row";
      let rebound = false;
      github.setIntercept(async (request) => {
        if (rebound || request.path !== "/app/installations/42") return undefined;
        rebound = true;
        await db.delete(accountIntegrations).where(eq(accountIntegrations.id, row.id));
        await db.insert(accountIntegrations).values({
          ...row,
          id: replacementId,
          accountId: other.organizationId,
          lifecycleRevision: 0,
          accessRevision: 0,
        });
        return path === "failure"
          ? new Response(JSON.stringify({ message: "boom" }), { status: 502 })
          : undefined;
      });
      const before = await db.select().from(integrationChangeEvents);
      await expect(
        caller.accountGithubApp.refreshCoverage({ integrationId: row.id }),
      ).rejects.toMatchObject({ code: "NOT_FOUND", message: "integration_not_found" });
      const [replacement] = await rows();
      expect(replacement).toMatchObject({
        id: replacementId,
        accountId: other.organizationId,
        healthError: null,
        lifecycleRevision: 0,
        coverage: row.coverage,
      });
      expect(await db.select().from(integrationChangeEvents)).toHaveLength(before.length);
    },
  );

  it("forbids members from refresh, remove and grants", async () => {
    const row = await bind();
    const member = await addUser("member@example.com", "member");
    const forbidden = { code: "FORBIDDEN" };
    await expect(
      member.caller.accountGithubApp.refreshCoverage({ integrationId: row.id }),
    ).rejects.toMatchObject(forbidden);
    await expect(
      member.caller.accountGithubApp.remove({ integrationId: row.id }),
    ).rejects.toMatchObject(forbidden);
    await expect(
      member.caller.directory.setIntegrationAccess({
        accountIntegrationId: row.id,
        mode: "selected_projects",
        projects: [],
        accessRevision: row.accessRevision,
      }),
    ).rejects.toMatchObject(forbidden);
    await expect(
      member.caller.directory.disconnectIntegration({ accountIntegrationId: row.id }),
    ).rejects.toMatchObject(forbidden);
    expect(await rows()).toHaveLength(1);
  });

  it("offers Reconnect for the linked GitHub account", async () => {
    await linkGithub(userId, "gho_owner");
    const listed = await caller.linkedAccounts.list();
    expect(listed.rows.find((row) => row.providerId === "github")).toMatchObject({
      configured: true,
      canReconnect: true,
    });
  });
});

describe("e2e.seedGithubAppInstallation", () => {
  const seedInput = {
    installationId: 77,
    targetLogin: "acme-inc",
    targetType: "Organization" as const,
    repositorySelection: "selected" as const,
    repositories: ["acme-inc/web", "acme-inc/api"],
    state: "active" as const,
  };

  it("refuses without E2E_DB=pglite before touching the database", async () => {
    vi.stubEnv("E2E_DB", "");
    const context = await createTRPCContext(headers);
    const untouchable = new Proxy(
      {},
      {
        get() {
          throw new Error("db used before the E2E gate");
        },
      },
    );
    const gated = appRouter.createCaller({ ...context, db: untouchable as typeof context.db });
    await expect(
      gated.e2e.seedGithubAppInstallation({ accountId, ...seedInput }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("refuses a member and seeds for an admin", async () => {
    vi.stubEnv("E2E_DB", "pglite");
    const member = await addUser("member@example.com", "member");
    await expect(
      member.caller.e2e.seedGithubAppInstallation({ accountId, ...seedInput }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await rows()).toHaveLength(0);
    const { integrationId } = await caller.e2e.seedGithubAppInstallation({
      accountId,
      ...seedInput,
    });
    const listed = await caller.directory.getAccountIntegration({ id: integrationId });
    expect(listed.githubApp).toMatchObject({ targetLogin: "acme-inc", repoCount: 2 });
    expect(listed.githubAppCoverage?.map((entry) => entry.fullName)).toEqual([
      "acme-inc/api",
      "acme-inc/web",
    ]);
  });
});

it("does not report OAuth invalidation complete after a postcommit database failure", async () => {
  const linkId = randomUUID();
  await db
    .insert(credentialAccounts)
    .values({ id: linkId, userId, accountId: "github-user", providerId: "github", scope: "repo" });
  const failure = new Error("invalidation database unavailable");
  const transaction = vi.spyOn(db, "transaction").mockRejectedValueOnce(failure);
  try {
    await runWithForgeOAuthContext(async () => {
      recordForgeOAuthExchange("github", "repo", "github-client");
      await expect(forgeAccountCommitted(db, { providerId: "github", userId })).rejects.toBe(
        failure,
      );
      expect(forgeOAuthCredentialWritten()).toBe(false);
    });
  } finally {
    transaction.mockRestore();
  }
  expect(
    (await db.select().from(credentialAccounts).where(eq(credentialAccounts.id, linkId)))[0]?.scope,
  ).toBe("repo");
});

it("persists onboarding outcomes and clears reauthorization only after a GitHub exchange write", async () => {
  await db.insert(onboardingProgress).values({
    userId,
    accountId,
    step: "git",
    sources: { github: true, gitlab: false, pat: false },
  });
  expect(await onboardingGithubReturn(db, userId, "/home?githubApp=link_reauth", "install")).toBe(
    "/onboarding",
  );
  expect((await readOnboarding(db, userId))?.lastGithubOutcome).toEqual({
    step: "link",
    code: "link_reauth",
  });
  await forgeAccountCommitted(db, { providerId: "github", userId });
  expect((await readOnboarding(db, userId))?.lastGithubOutcome?.code).toBe("link_reauth");
  await runWithForgeOAuthContext(async () => {
    recordForgeOAuthExchange("github", "repo", "github-client");
    await forgeAccountCommitted(db, { providerId: "github", userId });
  });
  expect((await readOnboarding(db, userId))?.lastGithubOutcome).toBeNull();
  expect(
    await onboardingGithubReturn(
      db,
      userId,
      "/home?settings=instance-github-app&created=1",
      "create",
    ),
  ).toBe("/onboarding");
  expect((await readOnboarding(db, userId))?.lastGithubOutcome).toEqual({
    step: "create",
    code: "created",
  });
  expect(
    await onboardingGithubReturn(
      db,
      userId,
      "/home?settings=instance-github-app&error=github_exchange_failed",
      "create",
    ),
  ).toBe("/onboarding");
  expect((await readOnboarding(db, userId))?.lastGithubOutcome).toEqual({
    step: "create",
    code: "github_exchange_failed",
  });
  await db.update(onboardingProgress).set({ completedAt: new Date() });
  expect(
    await onboardingGithubReturn(
      db,
      userId,
      "/home?settings=instance-github-app&created=1",
      "create",
    ),
  ).toBe("/home?settings=instance-github-app&created=1");
  expect(await onboardingGithubReturn(db, userId, "/home?githubApp=installed", "install")).toBe(
    "/home?githubApp=installed",
  );
});

describe("onboarding callback route admission", () => {
  beforeEach(async () => {
    await linkGithub(userId, "gho_owner");
    await db.insert(onboardingProgress).values({
      userId,
      accountId,
      step: "git",
      lastGithubOutcome: { step: "link", code: "link_reauth" },
    });
  });
  it.each([
    { state: null, reauth: false },
    { state: "invalid-state", reauth: false },
    { state: null, reauth: true },
    { state: "invalid-state", reauth: true },
  ])("ignores unsolicited callback routes for %j", async ({ state, reauth }) => {
    if (!reauth) await db.update(onboardingProgress).set({ lastGithubOutcome: null });
    for (const [path, route] of [
      ["/api/integrations/github-app/setup?setup_action=request", setupRoute],
      ["/api/admin/github-app/manifest/callback?code=untrusted", manifestRoute],
      ["/api/onboarding/github/link-error?error=denied", linkErrorRoute],
    ] as const) {
      const before = await readOnboarding(db, userId);
      const url = new URL(path, "http://localhost:3000");
      if (state) url.searchParams.set("state", state);
      const response = await route(new Request(url, { headers }));
      expect(response.status).toBe(303);
      const destination = new URL(response.headers.get("location") ?? "");
      expect(destination.pathname).toBe("/onboarding");
      expect(destination.searchParams.get("githubNotice")).toBe(
        path.includes("/setup")
          ? state === null
            ? null
            : "install_expired"
          : path.includes("/manifest/")
            ? "create_expired"
            : null,
      );
      expect(await readOnboarding(db, userId)).toEqual(before);
    }
  });
  it("returns a tenant GitHub link refusal to onboarding on the same tenant", async () => {
    vi.stubEnv("UNC_ACCOUNT_SUBDOMAINS", "true");
    vi.stubEnv("UNC_PUBLIC_URL", "https://unc.test");
    const path = "/api/onboarding/github/link-error?error=denied";
    const tenantHeaders = new Headers(headers);
    tenantHeaders.set("host", "acme.unc.test");
    const response = await linkErrorRoute(
      new Request(`https://acme.unc.test${path}`, { headers: tenantHeaders }),
    );
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("https://acme.unc.test/onboarding");
    tenantHeaders.set("host", "acme.unc.test.evil.test");
    const foreign = await linkErrorRoute(
      new Request(`https://acme.unc.test${path}`, { headers: tenantHeaders }),
    );
    expect(foreign.headers.get("location")).toBe("https://unc.test/onboarding");
  });
  it("returns expired signed callbacks with display-only notices and preserves reauthorization", async () => {
    const nowMs = Date.now() - 31 * 60_000;
    const installUrl = await startGithubAppInstall(
      db,
      { accountId, userId, sessionId, slug: "unc-test" },
      { nowMs },
    );
    const installState = new URL(installUrl).searchParams.get("state") ?? "";
    const manifestState = signManifestState({ userId, sessionId }, { nowMs });
    const before = await readOnboarding(db, userId);
    for (const [path, state, route, notice] of [
      [
        "/api/integrations/github-app/setup?setup_action=request",
        installState,
        setupRoute,
        "install_expired",
      ],
      [
        "/api/admin/github-app/manifest/callback?code=unspent",
        manifestState,
        manifestRoute,
        "create_expired",
      ],
    ] as const) {
      const url = new URL(path, "http://localhost:3000");
      url.searchParams.set("state", state);
      const response = await route(new Request(url, { headers }));
      const destination = new URL(response.headers.get("location") ?? "");
      expect(destination.pathname + destination.search).toBe(`/onboarding?githubNotice=${notice}`);
      expect(await readOnboarding(db, userId)).toEqual(before);
    }
  });
  it.each(["project", "completed", "absent"])(
    "keeps rejection fallback routes for %s progress",
    async (state) => {
      if (state === "absent") await db.delete(onboardingProgress);
      else
        await db
          .update(onboardingProgress)
          .set(state === "completed" ? { completedAt: new Date() } : { step: "project" });
      for (const [path, route, fallback] of [
        [
          "/api/integrations/github-app/setup?setup_action=request",
          setupRoute,
          "/home?settings=org-integrations&githubApp=connect",
        ],
        [
          "/api/admin/github-app/manifest/callback?code=unspent",
          manifestRoute,
          "/home?settings=instance-github-app&error=invalid_state",
        ],
      ] as const) {
        const before = await readOnboarding(db, userId);
        const response = await route(
          new Request(new URL(path, "http://localhost:3000"), { headers }),
        );
        const destination = new URL(response.headers.get("location") ?? "");
        expect(destination.pathname + destination.search).toBe(fallback);
        expect(await readOnboarding(db, userId)).toEqual(before);
      }
    },
  );
  it("requires single-use session-bound install state and preserves reauthorization for verified outcomes", async () => {
    const state = await stateFor();
    const before = await readOnboarding(db, userId);
    const request = (value: string) =>
      new Request(
        `http://localhost:3000/api/integrations/github-app/setup?setup_action=request&state=${encodeURIComponent(value)}`,
        { headers },
      );
    await setupRoute(request(await stateFor({ sessionId: "foreign-session" })));
    expect(await readOnboarding(db, userId)).toEqual(before);
    await setupRoute(request(state));
    expect(await readOnboarding(db, userId)).toEqual(before);
    const payload = verifyInstallState(state, { userId, sessionId });
    if (!payload) throw new Error("Expected signed test state");
    expect(
      await db
        .select()
        .from(githubAppInstallStates)
        .where(eq(githubAppInstallStates.nonce, payload.nonce)),
    ).toHaveLength(1);
    await setupRoute(request(state));
    expect(await readOnboarding(db, userId)).toEqual(before);
    const manifestState = signManifestState({ userId, sessionId });
    await manifestRoute(
      new Request(
        `http://localhost:3000/api/admin/github-app/manifest/callback?code=unspent&state=${encodeURIComponent(manifestState)}`,
        { headers },
      ),
    );
    expect(await readOnboarding(db, userId)).toEqual(before);
    await db.update(onboardingProgress).set({ lastGithubOutcome: null });
    await setupRoute(request(await stateFor()));
    expect((await readOnboarding(db, userId))?.lastGithubOutcome?.code).toBe("install_requested");
    const other = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "other-account@example.com",
      password: "password12345",
      handle: "other-account",
      organizationHandle: "other-account",
    });
    const scopedBefore = await readOnboarding(db, userId);
    await setupRoute(request(await stateFor({ accountId: other.organizationId })));
    expect(await readOnboarding(db, userId)).toEqual(scopedBefore);
  });
});

describe("Connect existing GitHub App installation", () => {
  beforeEach(() => {
    setAccountGithubAppDepsForTests(github.deps);
  });

  it.each(["install", "request", "update", null])(
    "routes no-state %s without binding",
    async (setupAction) => {
      const before = await db.select().from(githubAppInstallStates);
      expect(await setup(null, "42", { setupAction })).toBe(
        "/home?settings=org-integrations&githubApp=connect&installationId=42",
      );
      expect(await setup(null, "forged", { setupAction })).toBe(
        "/home?settings=org-integrations&githubApp=connect",
      );
      expect(await rows()).toHaveLength(0);
      expect(await db.select().from(githubAppInstallStates)).toEqual(before);
      expect(github.requests).toHaveLength(0);
      expect(await setup("", "42", { setupAction })).toBe("/home?githubApp=invalid_state");
    },
  );

  it("lists every user-visible page with metadata and binds only on confirmation", async () => {
    await linkGithub(userId, "gho_owner");
    github.install(43, { login: "personal", type: "User" });
    github.userTokens.set("gho_owner", [42, 43]);
    github.setPageSize(1);
    expect(await caller.accountGithubApp.listAvailableInstallations({ accountId })).toEqual([
      { id: "42", login: "acme", type: "Organization", boundElsewhere: false },
      { id: "43", login: "personal", type: "User", boundElsewhere: false },
    ]);
    expect(await rows()).toHaveLength(0);
    const result = await caller.accountGithubApp.connectInstallation({
      accountId,
      installationId: "43",
    });
    expect(result.targetLogin).toBe("personal");
    expect((await rows())[0]).toMatchObject({ accountId, externalId: "43" });
    expect(await db.select().from(integrationChangeEvents)).toHaveLength(1);
    // Visibility is checked again after listing.
    github.userTokens.set("gho_owner", []);
    await expect(
      caller.accountGithubApp.connectInstallation({ accountId, installationId: "42" }),
    ).rejects.toThrow("installation_not_accessible");
  });

  it("refuses malformed ids, inaccessible installations, missing links and wrong local roles", async () => {
    await expect(caller.accountGithubApp.listAvailableInstallations({ accountId })).rejects.toThrow(
      "link_required",
    );
    await expect(
      caller.accountGithubApp.connectInstallation({ accountId, installationId: "42" }),
    ).rejects.toThrow("link_required");
    await linkGithub(userId, "gho_owner");
    for (const installationId of ["abc", "0", "9007199254740992", "-42"]) {
      await expect(
        caller.accountGithubApp.connectInstallation({ accountId, installationId }),
      ).rejects.toThrow();
    }
    await expect(
      caller.accountGithubApp.connectInstallation({ accountId, installationId: "43" }),
    ).rejects.toThrow("installation_not_accessible");
    const member = await addUser("member-connect@example.com", "member");
    await expect(
      member.caller.accountGithubApp.connectInstallation({ accountId, installationId: "42" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      member.caller.accountGithubApp.listAvailableInstallations({ accountId }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      caller.accountGithubApp.connectInstallation({ accountId: "foreign", installationId: "42" }),
    ).rejects.toThrow();
    expect(await rows()).toHaveLength(0);
  });

  it("labels and refuses installations bound to another unc organization", async () => {
    await linkGithub(userId, "gho_owner");
    await caller.accountGithubApp.connectInstallation({ accountId, installationId: "42" });
    const other = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "connect-other@example.com",
      password: "password12345",
      handle: "connect-other",
      organizationHandle: "connect-other",
    });
    await linkGithub(other.userId, "gho_owner", "1002");
    const otherCaller = appRouter.createCaller(await createTRPCContext(other.headers));
    expect(
      (
        await otherCaller.accountGithubApp.listAvailableInstallations({
          accountId: other.organizationId,
        })
      )[0]?.boundElsewhere,
    ).toBe(true);
    await expect(
      otherCaller.accountGithubApp.connectInstallation({
        accountId: other.organizationId,
        installationId: "42",
      }),
    ).rejects.toThrow("bound_elsewhere");
    expect(await rows()).toHaveLength(1);
    expect((await rows())[0]?.accountId).toBe(accountId);
  });

  it("keeps a signed nonce through link-required, request, malformed id and transient failures", async () => {
    const state = await stateFor();
    expect(await setup(state)).toContain("githubApp=link_required");
    await linkGithub(userId, "gho_owner");
    expect(await setup(state, "42", { setupAction: "request" })).toContain(
      "githubApp=install_requested",
    );
    expect(await setup(state, "invalid")).toContain("githubApp=invalid_installation");
    for (const path of ["/user/installations", "/installation/repositories"]) {
      github.setIntercept((request) =>
        request.path === path ? new Response("{}", { status: 502 }) : undefined,
      );
      expect(await setup(state)).toContain("githubApp=verification_failed");
      expect(await rows()).toHaveLength(0);
      expect(await db.select().from(githubAppInstallStates)).toHaveLength(1);
    }
    github.setIntercept(null);
    expect(await setup(state)).toContain("githubApp=installed");
    expect(await setup(state)).toBe("/home?githubApp=invalid_state");
    expect(await db.select().from(githubAppInstallStates)).toHaveLength(0);
  });

  it("consumes the nonce in the bind transaction after GitHub reads", async () => {
    await linkGithub(userId, "gho_owner");
    const state = await stateFor();
    expect(
      await setup(state, "42", {
        syncHooks: {
          afterFetch: async () => {
            await db.delete(githubAppInstallStates);
          },
        },
      }),
    ).toBe("/home?githubApp=invalid_state");
    expect(await rows()).toHaveLength(0);
    expect(await db.select().from(integrationChangeEvents)).toHaveLength(0);
  });

  it("routes onboarding hints without progress writes and retains anonymous return targets", async () => {
    await db.insert(onboardingProgress).values({ userId, accountId, step: "git" });
    const before = await readOnboarding(db, userId);
    const path = "/api/integrations/github-app/setup?installation_id=42&setup_action=update";
    const response = await setupRoute(
      new Request(new URL(path, "http://localhost:3000"), { headers }),
    );
    expect(response.status).toBe(303);
    expect(
      new URL(response.headers.get("location") ?? "").pathname +
        new URL(response.headers.get("location") ?? "").search,
    ).toBe("/onboarding?githubApp=connect&installationId=42");
    expect(await readOnboarding(db, userId)).toEqual(before);
    const anonymous = await setupRoute(new Request(new URL(path, "http://localhost:3000")));
    const login = new URL(anonymous.headers.get("location") ?? "");
    expect(login.pathname).toBe("/login");
    expect(login.searchParams.get("next")).toBe(
      "/api/integrations/github-app/setup?installation_id=42",
    );
  });
});

it("refuses anonymous Connect calls and retries token failures without binding", async () => {
  setAccountGithubAppDepsForTests(github.deps);
  const anonymous = appRouter.createCaller({ db, session: null });
  await expect(
    anonymous.accountGithubApp.connectInstallation({ accountId, installationId: "42" }),
  ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  await expect(
    anonymous.accountGithubApp.listAvailableInstallations({ accountId }),
  ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  await linkGithub(userId, "gho_owner");
  for (const status of [401, 502]) {
    github.setIntercept((request) =>
      request.path === "/user/installations" ? new Response("{}", { status }) : undefined,
    );
    const message = status === 401 ? "link_reauth" : "verification_failed";
    await expect(caller.accountGithubApp.listAvailableInstallations({ accountId })).rejects.toThrow(
      message,
    );
    await expect(
      caller.accountGithubApp.connectInstallation({ accountId, installationId: "42" }),
    ).rejects.toThrow(message);
    expect(await rows()).toHaveLength(0);
  }
  github.setIntercept(null);
  await expect(
    caller.accountGithubApp.connectInstallation({ accountId, installationId: "42" }),
  ).resolves.toMatchObject({ targetLogin: "acme" });
});

it("rechecks local role after GitHub reads before a connection commits", async () => {
  setAccountGithubAppDepsForTests(github.deps);
  await linkGithub(userId, "gho_owner");
  github.setIntercept(async (request) => {
    if (request.path === "/installation/repositories") {
      await db.update(members).set({ role: "member" }).where(eq(members.userId, userId));
    }
    return undefined;
  });
  await expect(
    caller.accountGithubApp.connectInstallation({ accountId, installationId: "42" }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(await rows()).toHaveLength(0);
});

it("records only fixed callback reason codes", async () => {
  const log = vi.spyOn(console, "info").mockImplementation(() => undefined);
  await setup(null);
  await setup(null, "42", { session: null });
  await setup("forged-state");
  await linkGithub(userId, "gho_owner");
  const state = await stateFor();
  await setup(state);
  await setup(state);
  const setupLogs = log.mock.calls.filter((entry) => entry[0] === "[github-app] setup");
  expect(setupLogs).toEqual([
    ["[github-app] setup", { reason: "missing_state" }],
    ["[github-app] setup", { reason: "missing_state" }],
    ["[github-app] setup", { reason: "no_session" }],
    ["[github-app] setup", { reason: "bad_state" }],
    ["[github-app] setup", { reason: "bound" }],
    ["[github-app] setup", { reason: "nonce_missing" }],
  ]);
});

/**
 * Two writers stand in for two replicas over one database: their provider
 * requests are interleaved at the fake GitHub, so each step is deterministic.
 */
describe("GitHub App capability snapshots across replicas", () => {
  let events: string[];
  let permissions: Record<string, string>;
  let appFails: boolean;
  let installationFails: boolean;
  let installationForbidden: boolean;
  let onRepositories: (() => Promise<void>) | null;
  let holds: Map<string, { reached: () => void; release: Promise<void> }>;

  function hold(path: string) {
    let reached!: () => void;
    let release!: () => void;
    const reachedPromise = new Promise<void>((resolve) => (reached = resolve));
    const releasePromise = new Promise<void>((resolve) => (release = resolve));
    holds.set(path, { reached, release: releasePromise });
    return { reached: reachedPromise, release };
  }

  beforeEach(() => {
    clearGithubAppMetadataCache();
    events = [];
    permissions = {};
    appFails = false;
    installationFails = false;
    installationForbidden = false;
    onRepositories = null;
    holds = new Map();
    github.setIntercept(async (req) => {
      const held = holds.get(req.path);
      if (held) {
        holds.delete(req.path);
        held.reached();
        await held.release;
      }
      if (req.path === "/app") {
        if (appFails) return Response.json({ message: "unavailable" }, { status: 503 });
        return Response.json({
          id: 1,
          slug: "unc-test",
          name: "unc-test",
          html_url: "https://github.com/apps/unc-test",
          owner: { login: "acme", type: "Organization" },
          events,
          permissions: {},
        });
      }
      if (req.path === "/app/installations/42" && req.method === "GET" && installationFails)
        return Response.json({ message: "unavailable" }, { status: 503 });
      if (req.path === "/app/installations/42" && req.method === "GET" && installationForbidden)
        return Response.json({ message: "Resource not accessible" }, { status: 403 });
      if (req.path === "/installation/repositories" && onRepositories) {
        const run = onRepositories;
        onRepositories = null;
        await run();
      }
      if (req.path === "/app/installations/42" && req.method === "GET")
        return Response.json({
          id: 42,
          account: { login: "acme", type: "Organization" },
          target_type: "Organization",
          repository_selection: "all",
          suspended_at: null,
          permissions,
        });
      return undefined;
    });
  });

  const view = (now = Date.now()) => githubAppPublicView(db, { ...github.deps, now: () => now });
  const sync = (hooks?: { afterFetch?: () => Promise<void> }) =>
    syncInstallation(db, {
      installationId: 42,
      trigger: "refresh",
      github: github.deps,
      ...(hooks ? { hooks } : {}),
    });
  async function installation() {
    const [row] = await rows();
    if (!row) throw new Error("missing installation");
    return row;
  }
  const availability = async (event: string) =>
    githubAppEventAvailability(await installation(), event);
  async function bind() {
    await linkGithub(userId, "gho_owner");
    await setup(await stateFor());
  }

  it("publishes only committed push admission changes from diagnostics and unchanged-coverage sync", async () => {
    await bind();
    const row = await installation();
    const publish = vi.spyOn(hub, "publishUserSignal");
    const signals = () =>
      publish.mock.calls.flatMap(([, , signal]) =>
        signal.type === "repositoryCoverageChanged" ? [signal] : [],
      );
    try {
      permissions = { contents: "write", workflows: "write", metadata: "read" };
      await sync();
      expect(signals()).toEqual([{ type: "repositoryCoverageChanged", accountId: row.accountId }]);
      await sync();
      expect(signals()).toHaveLength(1);
      // A focused form can still display the grant after its 24h deadline.
      const expired = "2001-01-01T00:00:00Z";
      await db
        .update(accountIntegrations)
        .set({
          config: sql`jsonb_set(${accountIntegrations.config}, '{capabilities,permissionsCheckedAt}', to_jsonb(${expired}::text))`,
        })
        .where(eq(accountIntegrations.id, row.id));
      permissions = { contents: "read", metadata: "read" };
      const pause = hold("/app/installations/42");
      const pending = view();
      await pause.reached;
      await db
        .update(accountIntegrations)
        .set({ lifecycleRevision: row.lifecycleRevision + 1 })
        .where(eq(accountIntegrations.id, row.id));
      pause.release();
      await pending;
      expect(signals()).toHaveLength(1);
      await view();
      expect(signals()).toHaveLength(2);
      await view();
      expect(signals()).toHaveLength(2);
      expect((await installation()).lifecycleRevision).toBe(row.lifecycleRevision + 1);
    } finally {
      publish.mockRestore();
    }
  });

  it("keeps instance metadata on the launcher and pairs installation diagnostics by ID", async () => {
    await bind();
    vi.stubEnv("E2E_DB", "pglite");
    vi.stubEnv("UNC_FORGE_FAKE", "1");
    const launcher = "https://127.0.0.1:9443";
    vi.stubEnv("UNC_E2E_FORGE_OAUTH_ORIGIN", launcher);
    const origin = "http://127.0.0.1:9800";
    registerForgeE2eOrigin(42, origin);
    registerForgeE2eOrigin(43, "http://127.0.0.1:9801");
    const requests: { url: string; authenticated: boolean }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requests.push({ url, authenticated: new Headers(init?.headers).has("authorization") });
      if (url === origin + "/app/installations/42") {
        return Promise.resolve(
          Response.json({
            id: 42,
            account: { login: "acme", type: "Organization" },
            repository_selection: "selected",
            suspended_at: null,
            permissions: { checks: "read" },
          }),
        );
      }
      if (url !== origin + "/app" && url !== launcher + "/app")
        return Promise.reject(new Error("Unexpected fixture request"));
      const instance = url === launcher + "/app";
      return Promise.resolve(
        Response.json({
          id: 1,
          slug: "fixture",
          owner: { login: "acme", type: "Organization" },
          name: instance ? "Launcher" : "Registered Forge",
          html_url: "https://github.com/apps/fixture",
          events: instance ? ["push"] : ["pull_request", "issues", "check_run"],
          permissions: instance ? { contents: "write" } : { checks: "read" },
        }),
      );
    });

    expect(await githubAppPublicView(db)).toMatchObject({
      name: "Launcher",
      events: ["push"],
      metadataError: null,
    });
    expect(requests).toEqual([
      { url: launcher + "/app", authenticated: true },
      { url: origin + "/app/installations/42", authenticated: false },
      { url: origin + "/app", authenticated: false },
    ]);
    expect((await installation()).config).toMatchObject({
      capabilities: {
        events: ["pull_request", "issues", "check_run"],
        appPermissions: { checks: "read" },
        permissions: { checks: "read" },
      },
    });
  });

  it("a fresh sync is not undone by a later view (audit F18)", async () => {
    await bind();
    await view();
    expect(await availability("repository")).toMatchObject({
      reasonCode: "github_app_event_missing",
    });
    events = ["repository"];
    await sync();
    expect(await availability("repository")).toMatchObject({ state: "available" });
    await view(Date.now() + 1000);
    expect(await availability("repository")).toMatchObject({ state: "available" });
  });

  it("a view holding older App metadata loses to a newer view", async () => {
    await bind();
    const a = hold("/app/installations/42");
    const viewA = view();
    await a.reached;
    events = ["repository"];
    await view();
    expect(await availability("repository")).toMatchObject({ state: "available" });
    const written = (await installation()).config;
    a.release();
    await viewA;
    expect((await installation()).config).toEqual(written);
  });

  it("a sync holding older App metadata refetches after a newer view commits", async () => {
    await bind();
    const a = hold("/installation/repositories");
    const syncA = sync();
    await a.reached;
    events = ["repository"];
    await view();
    a.release();
    expect(await syncA).toMatchObject({ kind: "synced" });
    expect(await availability("repository")).toMatchObject({ state: "available" });
  });

  it("a sync refetches after an older view commits first", async () => {
    await bind();
    const a = hold("/app/installations/42");
    const viewA = view();
    await a.reached;
    events = ["repository"];
    const b = hold("/installation/repositories");
    const syncB = sync();
    await b.reached;
    a.release();
    await viewA;
    expect(await availability("repository")).toMatchObject({
      reasonCode: "github_app_event_missing",
    });
    b.release();
    expect(await syncB).toMatchObject({ kind: "synced" });
    expect(await availability("repository")).toMatchObject({ state: "available" });
  });

  it("a sync holding older installation grants keeps a newer view's grant", async () => {
    events = ["check_run"];
    await bind();
    expect(await availability("check_run")).toMatchObject({
      reasonCode: "github_app_permission_missing",
    });
    // Sync reads the installation first, then waits before `/app`.
    const a = hold("/app");
    const syncA = sync();
    await a.reached;
    permissions = { checks: "read" };
    await view();
    expect(await availability("check_run")).toMatchObject({ state: "available" });
    a.release();
    await syncA;
    expect(await availability("check_run")).toMatchObject({ state: "available" });
  });

  it("keeps known App metadata through a failed App read and replaces unknown metadata", async () => {
    appFails = true;
    events = ["repository"];
    await bind();
    expect(await availability("repository")).toMatchObject({
      reasonCode: "capabilities_unchecked",
    });
    appFails = false;
    await view();
    expect(await availability("repository")).toMatchObject({ state: "available" });
    appFails = true;
    permissions = { checks: "read" };
    await sync();
    expect(await availability("repository")).toMatchObject({ state: "available" });
    const config = (await installation()).config as { capabilities?: { permissions?: JsonValue } };
    expect(config.capabilities?.permissions).toEqual({ checks: "read" });
  });

  it("refreshes remote push eligibility without renewing expired App metadata when /app fails", async () => {
    events = ["repository"];
    await bind();
    const row = await installation();
    const stale = "2001-01-01T00:00:00Z";
    await db
      .update(accountIntegrations)
      .set({
        config: sql`jsonb_set(${accountIntegrations.config}, '{capabilities,checkedAt}', to_jsonb(${stale}::text))`,
      })
      .where(eq(accountIntegrations.id, row.id));
    const target = { accountId, projectId: null, repoUrl: "https://github.com/acme/api" };
    expect(await remoteConnections(db, [target])).toMatchObject([{ ready: false }]);
    appFails = true;
    permissions = { metadata: "read", contents: "write", workflows: "write" };
    expect(await sync()).toMatchObject({ kind: "synced" });
    expect((await installation()).config).toMatchObject({
      capabilities: { checkedAt: stale, permissions },
    });
    expect(await availability("repository")).toMatchObject({
      reasonCode: "capabilities_unchecked",
    });
    expect(await remoteConnections(db, [target])).toMatchObject([
      { ready: true, kind: "github_app", integrationId: row.id },
    ]);
  });

  it("shows cached App metadata after a failed fresh read without writing it", async () => {
    events = ["repository"];
    await bind();
    const t = Date.now();
    expect(await view(t)).toMatchObject({ events: ["repository"], metadataError: null });
    const written = (await installation()).config;
    appFails = true;
    events = [];
    expect(await view(t + 1000)).toMatchObject({ events: ["repository"], metadataError: null });
    expect((await installation()).config).toEqual(written);
    const expired = await view(t + 300_001);
    expect(expired).toMatchObject({ events: [] });
    expect(expired).not.toMatchObject({ metadataError: null });
  });

  it("commits the fetched state when a diagnostic refetch fails", async () => {
    events = ["repository"];
    await bind();
    const outcome = await sync({
      afterFetch: async () => {
        if (installationFails) return;
        await view();
        // The deadline or GitHub fails the refetch the contention asked for.
        installationFails = true;
      },
    });
    expect(outcome).toMatchObject({ kind: "synced" });
    expect(await installation()).toMatchObject({ healthError: null, disabledAt: null });
    const [pending] = await db.select().from(githubAppInstallationReconciles);
    expect(pending && pending.generation > pending.reconciledGeneration).toBe(true);
  });

  it("settles the scheduled reconcile when a denied diagnostic refetch follows a committed fetch", async () => {
    events = ["repository"];
    await bind();
    onRepositories = async () => {
      await view();
      installationForbidden = true;
    };
    const outcome = await reconcilePendingInstallation(db, "42", { github: github.deps });
    expect(outcome).not.toHaveProperty("retryable");
    expect(await installation()).toMatchObject({ healthError: null, disabledAt: null });
    const [pending] = await db.select().from(githubAppInstallationReconciles);
    expect(pending && pending.generation > pending.reconciledGeneration).toBe(true);
  });

  it("never fails a sync over diagnostic contention and leaves a refresh pending", async () => {
    events = ["repository"];
    await bind();
    const outcome = await sync({ afterFetch: async () => void (await view()) });
    expect(outcome).toMatchObject({ kind: "synced" });
    const row = await installation();
    expect(row).toMatchObject({ healthError: null, disabledAt: null });
    const viewWritten = (row.config as { capabilities?: JsonValue }).capabilities;
    const [pending] = await db.select().from(githubAppInstallationReconciles);
    expect(pending && pending.generation > pending.reconciledGeneration).toBe(true);
    expect(await sync()).toMatchObject({ kind: "synced" });
    expect(
      ((await installation()).config as { capabilities?: JsonValue }).capabilities,
    ).not.toEqual(viewWritten);
    const [settled] = await db.select().from(githubAppInstallationReconciles);
    expect(settled?.generation).toBe(settled?.reconciledGeneration);
  });
});
