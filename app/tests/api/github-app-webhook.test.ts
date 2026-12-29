import { claimTestWebhookDelivery } from "../helpers/webhook-delivery-claim";
import { createSqlStatementCounter } from "../helpers/sql-budget";
import { instrumentPgliteStatements } from "../helpers/db";
import {
  clearExternalFailureCauses,
  externalCauseGate,
  externalFailureReport,
  recordExternalFailure,
} from "@/server/external-failure";
import { runForgeDueUnit } from "@/server/git/forge-retry";
import { GithubAppApiError, GithubAppNotConfiguredError } from "@/server/git/github-app/client";
import { createHash, createHmac } from "node:crypto";
import { githubAppCoverageEntries } from "@/server/db/json-types";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAuth } from "@/server/auth/auth";
import {
  externalFailureCauses,
  instanceSettings,
  accounts,
  users,
  accountKeys,
  members,
  sessions,
  accountIntegrations,
  credentialAccounts,
  githubAppInstallationReconciles,
  integrationChangeEvents,
  webhookDeliveries,
} from "@/server/db/schema";

import { drainForgeStateFacts } from "../helpers/forge-routing";
import { handleGithubAppWebhook } from "@/server/git/github-app/app-webhook";
import { GITHUB_APP_ROUTED_EVENTS } from "@/server/git/github-app/routed-events";
import { createAppHookRedeliverer } from "@/server/git/github-app/hook-redelivery";
import { finishWithoutEffect } from "@/server/git/github-app/installation-lifecycle";
import { bumpInstallationReconcile } from "@/server/git/github-app/reconcile-pending";
import {
  failWebhookDeliveryStandalone,
  WEBHOOK_CLAIM_LEASE_MS,
  type IncomingWebhookDelivery,
} from "@/server/git/webhook-deliveries";
import {
  executeDueWorkItem,
  registerDueWorkJob,
  idleDueWorkPollForTests,
} from "@/server/scheduler/due-work";
import { createGithubAppInstallationReconcileJob } from "@/server/scheduler/due-work-jobs";
import {
  createWebhookDeliveryRecoveryJob,
  claimWebhookRecoveries,
  registerWebhookRedeliverer,
  runWebhookRecoveryBatch,
} from "@/server/git/webhook-delivery-recovery";
import { syncInstallation } from "@/server/git/github-app/installation-sync";
import { GITHUB_APP_SYNC_FAILED } from "@/server/git/github-app/coverage";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { signUpAndCreateOrganization } from "../helpers/fixtures";
import { InAppForgeTokenMinter } from "@/server/git/forge-token-minter";

import { encryptGithubAppSecret } from "@/server/app-secrets";

vi.mock("@/server/runtime/connection", async (original) => {
  const actual = await original<typeof import("@/server/runtime/connection")>();
  const { currentRuntimeConnectionMock } = await import("../helpers/runtime-connection-mocks");
  return currentRuntimeConnectionMock(actual, {
    runtimeHasCapability: vi.fn(() => false),
  });
});
vi.mock("@/server/runtime/commands", async (original) => {
  const actual = await original<typeof import("@/server/runtime/commands")>();
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  return { ...actual, sendRuntimeCommand: checkedRuntimeCommandMock() };
});
import {
  createFakeGithubApp,
  fakeStoredGithubApp,
  FAKE_GITHUB_APP_CREDENTIALS,
  FAKE_GITHUB_API,
  stubFakeGithubAppEnv,
  type FakeGithubApp,
} from "../helpers/fake-github-app";

const SECRET = "webhook-secret";
const A = { id: 7, fullName: "acme/api" };
const B = { id: 8, fullName: "acme/web" };
const C = { id: 9, fullName: "acme/docs" };

let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
let accountId: string;
let userId: string;
let github: FakeGithubApp;
let deliveryCounter = 0;

interface Signed {
  body: string;
  signature: string;
}

function sign(payload: object): Signed {
  const body = JSON.stringify(payload);
  return { body, signature: `sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}` };
}

function lifecyclePayload(action: string, extra: object = {}) {
  return { action, installation: { id: 42, account: { login: "acme" } }, ...extra };
}

async function deliver(
  signed: Signed,
  headers: { event: string; id?: string; signature?: string | null },
  deps: Partial<Parameters<typeof handleGithubAppWebhook>[1]> = {},
) {
  const init = new Headers({ "content-type": "application/json" });
  init.set("x-github-event", headers.event);
  init.set("x-github-delivery", headers.id ?? `delivery-${String(++deliveryCounter)}`);
  const signature = headers.signature === undefined ? signed.signature : headers.signature;
  if (signature !== null) init.set("x-hub-signature-256", signature);
  const response = await handleGithubAppWebhook(
    new Request("https://unc.test/api/webhooks/github-app", {
      method: "POST",
      headers: init,
      body: signed.body,
    }),
    { db, github: github.deps, ...deps },
  );
  await drainForgeStateFacts(db);
  return response;
}

async function installationRow() {
  const [row] = await db
    .select()
    .from(accountIntegrations)
    .where(eq(accountIntegrations.provider, "github_app"));
  if (!row) throw new Error("installation row missing");
  return row;
}

async function coverageIds() {
  return githubAppCoverageEntries((await installationRow()).coverage).map((entry) =>
    Number(entry.repoId),
  );
}

async function receipts() {
  return db.select().from(webhookDeliveries).orderBy(webhookDeliveries.createdAt);
}

async function reconcileRow(installationId = "42") {
  const [row] = await db
    .select()
    .from(githubAppInstallationReconciles)
    .where(eq(githubAppInstallationReconciles.installationId, installationId));
  return row;
}

async function isPending(installationId = "42") {
  const row = await reconcileRow(installationId);
  return row !== undefined && row.generation > row.reconciledGeneration;
}

/** One pass of the reconcile job; returns the installation ids it ran. */
async function runReconcileJob(now = new Date()) {
  const job = createGithubAppInstallationReconcileJob(db, { github: github.deps });
  const items = await job.claim(db, { limit: 10, now });
  for (const item of items) await executeDueWorkItem(job, item);
  return items.map((item) => item.row.installationId);
}

function receiptInput(deliveryId: string, signed: Signed, event: string): IncomingWebhookDelivery {
  return {
    scope: "installation",
    installationId: "42",
    projectId: null,
    deliveryId,
    bodySha256: createHash("sha256").update(signed.body).digest("hex"),
    event,
    action: null,
  };
}

/** A claim held by a request that has not finished, bumped the way the route bumps. */
async function holdClaim(deliveryId: string, signed: Signed, event: string) {
  const claim = await claimTestWebhookDelivery(db, receiptInput(deliveryId, signed, event), {
    inClaim: (tx, result) =>
      bumpInstallationReconcile(tx, "42", {
        inlineReconcile: result.kind === "claimed" && event !== "ping",
      }),
  });
  if (claim.kind !== "claimed") throw new Error("expected a claim");
  return claim;
}

const later = (ms: number) => new Date(Date.now() + ms);

async function changeKinds() {
  return (await db.select().from(integrationChangeEvents).orderBy(integrationChangeEvents.id)).map(
    (event) => event.kind,
  );
}

// Immutable auth rows replay into each empty database; installation state stays case-local.
let replayIdentity:
  | ((target: TestDb) => Promise<Awaited<ReturnType<typeof signUpAndCreateOrganization>>>)
  | undefined;

async function authenticatedIdentity(target: TestDb) {
  // Initialize before nested hooks change the public origin and secure-cookie policy.
  const auth = await getAuth();
  if (replayIdentity) return replayIdentity(target);
  const signed = await signUpAndCreateOrganization({
    auth,
    email: "owner@example.com",
    password: "password12345",
    handle: "owner",
    organizationHandle: "acme-org",
  });
  const usersRows = await target.select().from(users);
  const accountsRows = await target.select().from(accounts);
  const accountKeysRows = await target.select().from(accountKeys);
  const credentialRows = await target.select().from(credentialAccounts);
  const membersRows = await target.select().from(members);
  const sessionRows = await target.select().from(sessions);
  replayIdentity = async (empty) => {
    await empty.transaction(async (tx) => {
      await tx.insert(users).values(usersRows);
      await tx.insert(accounts).values(accountsRows);
      await tx.insert(accountKeys).values(accountKeysRows);
      await tx.insert(credentialAccounts).values(credentialRows);
      await tx.insert(members).values(membersRows);
      await tx.insert(sessions).values(sessionRows);
    });
    return { ...signed, headers: new Headers(signed.headers) };
  };
  return { ...signed, headers: new Headers(signed.headers) };
}

beforeEach(async () => {
  ({ db, pglite } = await createTestDatabase());
  stubFakeGithubAppEnv(vi.stubEnv);
  const signed = await authenticatedIdentity(db);
  accountId = signed.organizationId;
  userId = signed.userId;
  github = createFakeGithubApp();
  github.install(42, { login: "acme", repos: [A, B] });
  const bound = await syncInstallation(db, {
    installationId: 42,
    trigger: "bind",
    bind: { accountId, userId },
    github: github.deps,
  });
  expect(bound.kind).toBe("bound");
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await destroyTestDatabase(pglite);
});

describe("GitHub App webhook receipt", () => {
  it("rejects unsigned, unconfigured and malformed requests without a receipt", async () => {
    const signed = sign(lifecyclePayload("suspend"));
    expect((await deliver(signed, { event: "installation", signature: null })).status).toBe(401);
    expect((await deliver(signed, { event: "installation", signature: "sha256=00" })).status).toBe(
      401,
    );
    const forged = sign(lifecyclePayload("deleted"));
    expect(
      (await deliver({ body: forged.body, signature: signed.signature }, { event: "installation" }))
        .status,
    ).toBe(401);
    expect(
      (
        await deliver(
          signed,
          { event: "installation" },
          {
            loadCredentials: () => Promise.resolve(null),
          },
        )
      ).status,
    ).toBe(503);
    expect((await deliver(signed, { event: "bad event!" })).status).toBe(400);
    expect((await deliver(signed, { event: "installation", id: "" })).status).toBe(400);
    const notJson = {
      body: "{nope",
      signature: `sha256=${createHmac("sha256", SECRET).update("{nope").digest("hex")}`,
    };
    expect((await deliver(notJson, { event: "installation" })).status).toBe(400);
    expect(await receipts()).toHaveLength(0);
  });

  it("applies one effect for the same id, body and event delivered twice", async () => {
    github.installations.get(42)?.repos.splice(1, 1);
    const signed = sign(lifecyclePayload("removed", { repositories_removed: [B] }));
    const first = await deliver(signed, { event: "installation_repositories", id: "dup-1" });
    expect(first.status).toBe(200);
    expect(await coverageIds()).toEqual([A.id]);
    const before = github.requests.length;
    const second = await deliver(signed, { event: "installation_repositories", id: "dup-1" });
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ status: "duplicate" });
    expect(github.requests.length).toBe(before);
    expect(await receipts()).toMatchObject([{ status: "done", deliveryId: "dup-1" }]);
    expect(await changeKinds()).toEqual(["bound", "lifecycle"]);
    // The duplicate still bumped; the job's fresh read finds nothing new.
    expect(await reconcileRow()).toMatchObject({ generation: 2, reconciledGeneration: 1 });
    expect(await runReconcileJob()).toEqual(["42"]);
    expect(await isPending()).toBe(false);
    expect(await changeKinds()).toEqual(["bound", "lifecycle"]);
  });

  it("bumps and clears an unbound installation without calling GitHub", async () => {
    const before = github.requests.length;
    const signed = sign({ action: "created", installation: { id: 99 } });
    expect((await deliver(signed, { event: "installation" })).status).toBe(200);
    expect((await deliver(signed, { event: "ping" })).status).toBe(200);
    expect(await reconcileRow("99")).toMatchObject({ generation: 2, reconciledGeneration: 1 });
    expect(await runReconcileJob()).toEqual(["99"]);
    expect(await isPending("99")).toBe(false);
    expect(github.requests.length).toBe(before);
  });
});

describe("GitHub App lifecycle reconcile", () => {
  it.each([
    ["inline", "removed"],
    ["scheduled", "removed"],
    ["inline", "replaced"],
    ["scheduled", "replaced"],
  ])("rejects a first lookup with no outbound request (%s, issuer %s)", async (mode, change) => {
    vi.unstubAllEnvs();
    const setting = fakeStoredGithubApp(userId);
    await db.insert(instanceSettings).values({ key: "github_app", value: setting });
    const before = github.requests.length;
    const minter = new InAppForgeTokenMinter({ db, fetch: github.fetch });
    const lookup = vi
      .spyOn(github.minter, "getInstallation")
      .mockImplementationOnce(async (id, signal) => {
        // The sync has read the stored generation, but the minter has not loaded its key.
        const app = eq(instanceSettings.key, "github_app");
        if (change === "removed") await db.delete(instanceSettings).where(app);
        else
          await db
            .update(instanceSettings)
            .set({ value: { ...setting, privateKeyCiphertext: "as1.replaced" } })
            .where(app);
        return minter.getInstallation(id, signal);
      });
    const response = await deliver(
      sign(lifecyclePayload("removed")),
      {
        event: mode === "inline" ? "installation_repositories" : "ping",
      },
      { loadCredentials: () => Promise.resolve(FAKE_GITHUB_APP_CREDENTIALS) },
    );
    if (mode === "inline") {
      expect(response.status).toBe(500);
      expect((await receipts())[0]).toMatchObject({ status: "failed", lastError: "sync_conflict" });
    } else {
      expect(response.status).toBe(200);
      expect(await runReconcileJob()).toEqual(["42"]);
      expect((await reconcileRow())?.retryLastError).toBe("sync_conflict");
    }
    expect(lookup).toHaveBeenCalledOnce();
    expect(github.requests).toHaveLength(before);
    expect(await coverageIds()).toEqual([A.id, B.id]);
    expect((await installationRow()).healthError).toBe(GITHUB_APP_SYNC_FAILED);
    expect(await isPending()).toBe(true);
    expect(await db.select().from(externalFailureCauses)).toEqual([]);
  });

  it.each([
    ["inline", "metadata"],
    ["scheduled", "metadata"],
    ["inline", "token"],
    ["scheduled", "token"],
  ])("allows restored metadata after local issuer removal (%s, before %s)", async (mode, stage) => {
    vi.unstubAllEnvs();
    const app = FAKE_GITHUB_APP_CREDENTIALS;
    const value = {
      ...fakeStoredGithubApp(userId),
      clientSecretCiphertext: encryptGithubAppSecret("clientSecret", app.clientSecret),
      privateKeyCiphertext: encryptGithubAppSecret("privateKey", app.privateKey),
      webhookSecretCiphertext: encryptGithubAppSecret("webhookSecret", SECRET),
    };
    const restore = () => db.insert(instanceSettings).values({ key: "github_app", value });
    await restore();
    github.deps.minter = new InAppForgeTokenMinter({
      db,
      fetch: github.fetch,
      apiOrigin: FAKE_GITHUB_API,
    });
    github.install(42, { repos: [A] });
    const before = github.requests.length;
    const installation = "/app/installations/42";
    const metadata = () =>
      Response.json({
        id: app.appId,
        slug: app.slug,
        name: "unc",
        html_url: value.htmlUrl,
        owner: null,
        permissions: {},
        events: ["push"],
      });
    github.setIntercept(async ({ path }) => {
      if (path === (stage === "metadata" ? installation : "/app"))
        await db.delete(instanceSettings).where(eq(instanceSettings.key, "github_app"));
      return path === "/app" ? metadata() : undefined;
    });
    const response = await deliver(sign(lifecyclePayload("removed")), {
      event: mode === "inline" ? "installation_repositories" : "ping",
    });
    if (mode === "inline") {
      expect(response.status).toBe(500);
      expect((await receipts())[0]).toMatchObject({ status: "failed", lastError: "sync_conflict" });
    } else {
      expect(response.status).toBe(200);
      expect(await runReconcileJob()).toEqual(["42"]);
      expect((await reconcileRow())?.retryLastError).toBe("sync_conflict");
    }
    expect(github.requests.slice(before).map((r) => r.path)).toEqual(
      stage === "metadata" ? [installation] : [installation, "/app"],
    );
    expect(await db.select().from(externalFailureCauses)).toEqual([]);
    expect(await coverageIds()).toEqual([A.id, B.id]);
    expect((await installationRow()).healthError).toBe(GITHUB_APP_SYNC_FAILED);
    expect(await isPending()).toBe(true);

    await restore();
    const retry = github.requests.length;
    github.setIntercept(({ path }) => (path === "/app" ? metadata() : undefined));
    expect(
      (await deliver(sign(lifecyclePayload("removed")), { event: "installation_repositories" }))
        .status,
    ).toBe(200);
    expect(github.requests.slice(retry).map((r) => r.path)).toContain("/app");
    expect((await installationRow()).config).toMatchObject({ capabilities: { events: ["push"] } });
    expect(await coverageIds()).toEqual([A.id]);
    expect(await isPending()).toBe(false);
  });

  it("records a real metadata denial independently of healthy coverage", async () => {
    github.install(42, { repos: [A] });
    github.setIntercept(({ path }) =>
      path === "/app" ? new Response("{}", { status: 403 }) : undefined,
    );
    expect(
      (await deliver(sign(lifecyclePayload("removed")), { event: "installation_repositories" }))
        .status,
    ).toBe(200);
    expect(await coverageIds()).toEqual([A.id]);
    expect((await installationRow()).healthError).toBeNull();
    const causes = await db.select().from(externalFailureCauses);
    expect(causes).toMatchObject([{ workKind: "github_app_installation:getApp", httpStatus: 403 }]);
    expect(causes[0]?.blockedAt).toBeInstanceOf(Date);
  });

  it.each(["inline", "scheduled"])(
    "keeps revoked held coverage out of the provider ledger (%s)",
    async (mode) => {
      github.install(42, { repos: [A] });
      const revoke = vi.fn(() => {
        vi.unstubAllEnvs();
        return Promise.reject(new GithubAppNotConfiguredError());
      });
      github.setIntercept(async (request) => {
        if (request.path === "/installation/repositories") {
          // Force diagnostic contention, then revoke after the retry reads its generation.
          await db
            .update(accountIntegrations)
            .set({ config: sql`${accountIntegrations.config} - 'capabilities'` });
          vi.spyOn(github.minter, "getInstallation").mockImplementationOnce(revoke);
        }
        return undefined;
      });
      const response = await deliver(sign(lifecyclePayload("removed")), {
        event: mode === "inline" ? "installation_repositories" : "ping",
      });
      if (mode === "inline") {
        expect(response.status).toBe(500);
        expect((await receipts())[0]).toMatchObject({
          status: "failed",
          lastError: "sync_conflict",
        });
      } else {
        expect(response.status).toBe(200);
        expect(await runReconcileJob()).toEqual(["42"]);
        expect((await reconcileRow())?.retryLastError).toBe("sync_conflict");
      }
      expect(revoke).toHaveBeenCalledOnce();
      expect(await coverageIds()).toEqual([A.id, B.id]);
      expect((await installationRow()).healthError).toBe(GITHUB_APP_SYNC_FAILED);
      expect(await isPending()).toBe(true);
      expect(
        await db
          .select()
          .from(externalFailureCauses)
          .where(eq(externalFailureCauses.workKind, "github_app_installation:getInstallation")),
      ).toEqual([]);
    },
  );

  it("settles installation access failures and admits new lifecycle deliveries without provider I/O", async () => {
    let reads = 0;
    github.setIntercept((request) => {
      if (request.path === "/app/installations/42") {
        reads++;
        return new Response("{}", { status: 403 });
      }
      return undefined;
    });
    expect(
      (
        await deliver(sign(lifecyclePayload("added")), {
          event: "installation_repositories",
          id: "blocked-installation-1",
        })
      ).status,
    ).toBe(500);
    expect(reads).toBe(1);
    expect((await reconcileRow())?.retryGaveUpAt).toBeInstanceOf(Date);
    expect(
      (
        await deliver(sign(lifecyclePayload("added")), {
          event: "installation_repositories",
          id: "blocked-installation-2",
        })
      ).status,
    ).toBe(200);
    expect(await runReconcileJob(later(86400000))).toEqual([]);
    expect(reads).toBe(1);
    const cause = (await db.select().from(externalFailureCauses)).find(
      (row) => row.workKind === "github_app_installation:getInstallation",
    );
    expect(cause?.blockedAt).toBeInstanceOf(Date);
    expect(cause?.integrationId).toBe((await installationRow()).id);
  });
  it("ends at GitHub's state when added and removed arrive reversed", async () => {
    const installation = github.installations.get(42);
    if (!installation) throw new Error("fake installation missing");
    // GitHub added B, then removed it; the removed event arrives first.
    installation.repos = [A];
    await deliver(sign(lifecyclePayload("removed", { repositories_removed: [B] })), {
      event: "installation_repositories",
    });
    expect(await coverageIds()).toEqual([A.id]);
    await deliver(sign(lifecyclePayload("added", { repositories_added: [B] })), {
      event: "installation_repositories",
    });
    expect(await coverageIds()).toEqual([A.id]);
  });

  it("follows All to Selected from the API, never from the payload", async () => {
    const installation = github.installations.get(42);
    if (!installation) throw new Error("fake installation missing");
    installation.selection = "selected";
    installation.repos = [A];
    await deliver(
      sign(
        lifecyclePayload("removed", {
          repository_selection: "selected",
          repositories_removed: [],
        }),
      ),
      { event: "installation_repositories" },
    );
    const row = await installationRow();
    expect(row.config).toMatchObject({ repositorySelection: "selected" });
    expect(await coverageIds()).toEqual([A.id]);
  });

  it("keeps the last coverage while suspended and lists fresh on unsuspend", async () => {
    const installation = github.installations.get(42);
    if (!installation) throw new Error("fake installation missing");
    installation.suspendedAt = "2026-10-19T00:00:00Z";
    await deliver(sign(lifecyclePayload("suspend")), { event: "installation" });
    expect((await installationRow()).config).toMatchObject({
      suspendedAt: "2026-10-19T00:00:00Z",
    });
    installation.repos = [A, C];
    await deliver(sign(lifecyclePayload("removed", { repositories_removed: [B] })), {
      event: "installation_repositories",
    });
    expect(await coverageIds()).toEqual([A.id, B.id]);
    installation.suspendedAt = null;
    await deliver(sign(lifecyclePayload("unsuspend")), { event: "installation" });
    expect((await installationRow()).config).toMatchObject({ suspendedAt: null });
    expect(await coverageIds()).toEqual([A.id, C.id]);
  });

  it("ends unsuspended when suspend arrives after unsuspend", async () => {
    // GitHub suspended then unsuspended; the events arrive reversed.
    await deliver(sign(lifecyclePayload("unsuspend")), { event: "installation" });
    await deliver(sign(lifecyclePayload("suspend")), { event: "installation" });
    expect((await installationRow()).config).toMatchObject({ suspendedAt: null });
    expect(await coverageIds()).toEqual([A.id, B.id]);
  });

  it("fails closed when GitHub fails and clears on the next successful reconcile", async () => {
    github.setIntercept((request) =>
      request.path === "/app/installations/42" ? new Response("{}", { status: 502 }) : undefined,
    );
    const failed = await deliver(sign(lifecyclePayload("added", { repositories_added: [C] })), {
      event: "installation_repositories",
      id: "flaky-1",
    });
    expect(failed.status).toBe(500);
    const row = await installationRow();
    expect(row.healthError).toBe(GITHUB_APP_SYNC_FAILED);
    expect(await coverageIds()).toEqual([A.id, B.id]);
    const [receipt] = await receipts();
    expect(receipt).toMatchObject({ status: "failed", lastError: "sync_github", retryAttempts: 1 });
    expect(receipt?.nextAttemptAt).toBeInstanceOf(Date);
    expect(await changeKinds()).toEqual(["bound", "sync_failed"]);
    expect(await isPending()).toBe(true);
    expect((await reconcileRow())?.dueAt).toBeInstanceOf(Date);

    github.setIntercept(null);
    await deliver(sign(lifecyclePayload("added", { repositories_added: [C] })), {
      event: "installation_repositories",
      id: "flaky-1",
    });
    expect((await installationRow()).healthError).toBeNull();
    expect((await receipts())[0]).toMatchObject({ status: "done", lastError: null });
    expect(await changeKinds()).toEqual(["bound", "sync_failed", "lifecycle"]);
    expect(await isPending()).toBe(false);
  });

  it("takes the sync_failed path when the sync overruns its total deadline", async () => {
    github.setIntercept(async (request) => {
      if (request.path === "/installation/repositories") {
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      return undefined;
    });
    const response = await deliver(
      sign(lifecyclePayload("added", { repositories_added: [C] })),
      { event: "installation_repositories" },
      { deadlineMs: 50 },
    );
    expect(response.status).toBe(500);
    expect((await installationRow()).healthError).toBe(GITHUB_APP_SYNC_FAILED);
    expect((await receipts())[0]).toMatchObject({ status: "failed", lastError: "sync_deadline" });
  });

  it("reconciles a change whose only claimed delivery carried a ping header", async () => {
    github.installations.get(42)?.repos.splice(1, 1);
    const signed = sign(lifecyclePayload("removed", { repositories_removed: [B] }));
    expect((await deliver(signed, { event: "ping", id: "hdr-1" })).status).toBe(200);
    expect(await coverageIds()).toEqual([A.id, B.id]);
    expect((await receipts())[0]).toMatchObject({ status: "done", event: "ping" });
    expect(await isPending()).toBe(true);

    // A different header cannot refresh demand or change the admitted event.
    const genuine = await deliver(signed, { event: "installation_repositories", id: "hdr-1" });
    expect(await genuine.json()).toEqual({ status: "duplicate" });
    expect(await coverageIds()).toEqual([A.id, B.id]);
    expect((await receipts())[0]).toMatchObject({ status: "done", event: "ping" });

    expect(await runReconcileJob()).toEqual(["42"]);
    expect(await coverageIds()).toEqual([A.id]);
    expect(await isPending()).toBe(false);
    expect(await changeKinds()).toEqual(["bound", "lifecycle"]);
  });

  it("recovers the genuine event when a ping-header replay holds the live claim", async () => {
    const signed = sign(lifecyclePayload("removed", { repositories_removed: [B] }));
    const replay = await holdClaim("live-1", signed, "ping");
    github.installations.get(42)?.repos.splice(1, 1);
    const genuine = await deliver(signed, { event: "installation_repositories", id: "live-1" });
    expect(genuine.status).toBe(202);
    expect(await reconcileRow()).toMatchObject({ generation: 1, reconciledGeneration: 0 });
    expect((await deliver(signed, { event: "ping", id: "live-1" })).status).toBe(202);
    expect(await finishWithoutEffect(db, replay.receiptId, replay.claimToken)).toBe("done");
    expect(await coverageIds()).toEqual([A.id, B.id]);
    expect(await reconcileRow()).toMatchObject({ generation: 2, reconciledGeneration: 0 });

    expect(await runReconcileJob()).toEqual(["42"]);
    expect(await coverageIds()).toEqual([A.id]);
    expect(await isPending()).toBe(false);
  });

  it("recovers a failed lifecycle delivery without accepting a changed event header", async () => {
    const signed = sign(lifecyclePayload("removed", { repositories_removed: [B] }));
    github.setIntercept((request) =>
      request.path === "/app/installations/42" ? new Response("{}", { status: 502 }) : undefined,
    );
    github.installations.get(42)?.repos.splice(1, 1);
    expect(
      (await deliver(signed, { event: "installation_repositories", id: "fail-1" })).status,
    ).toBe(500);
    expect((await installationRow()).healthError).toBe(GITHUB_APP_SYNC_FAILED);
    github.setIntercept(null);

    const before = await reconcileRow();
    expect((await deliver(signed, { event: "ping", id: "fail-1" })).status).toBe(202);
    expect(await reconcileRow()).toEqual(before);
    expect((await receipts())[0]).toMatchObject({
      status: "failed",
      event: "installation_repositories",
    });
    expect((await installationRow()).healthError).toBe(GITHUB_APP_SYNC_FAILED);
    expect(await isPending()).toBe(true);

    expect(await runReconcileJob()).toEqual(["42"]);
    expect((await installationRow()).healthError).toBeNull();
    expect(await coverageIds()).toEqual([A.id]);
    expect(await isPending()).toBe(false);
  });

  it("recovers an expired claim only with the original header", async () => {
    const signed = sign(lifecyclePayload("removed", { repositories_removed: [B] }));
    // The genuine request bumped and claimed, then died before reconciling.
    await holdClaim("crash-1", signed, "installation_repositories");
    github.installations.get(42)?.repos.splice(1, 1);
    expect(await runReconcileJob()).toEqual([]);
    await db
      .update(webhookDeliveries)
      .set({ leaseUntil: new Date(Date.now() - 1000) })
      .where(eq(webhookDeliveries.deliveryId, "crash-1"));

    const before = await reconcileRow();
    expect((await deliver(signed, { event: "ping", id: "crash-1" })).status).toBe(202);
    expect(await reconcileRow()).toEqual(before);
    expect((await receipts())[0]).toMatchObject({
      status: "claimed",
      event: "installation_repositories",
    });
    expect(await coverageIds()).toEqual([A.id, B.id]);
    expect(
      (await deliver(signed, { event: "installation_repositories", id: "crash-1" })).status,
    ).toBe(200);
    expect((await receipts())[0]).toMatchObject({
      status: "done",
      event: "installation_repositories",
    });
    expect(await coverageIds()).toEqual([A.id]);
    expect(await isPending()).toBe(false);
  });

  it("leaves pending set when a delivery bumps during the reconcile, then the job catches up", async () => {
    const installation = github.installations.get(42);
    if (!installation) throw new Error("fake installation missing");
    const response = await deliver(
      sign(lifecyclePayload("suspend")),
      { event: "installation", id: "slow-1" },
      {
        syncHooks: {
          afterFetch: async () => {
            if (installation.repos.length === 1) return;
            // GitHub changes after this reconcile read it, and says so under a ping header.
            installation.repos = [A];
            const bump = await deliver(sign(lifecyclePayload("removed")), {
              event: "ping",
              id: "during-1",
            });
            expect(bump.status).toBe(200);
          },
        },
      },
    );
    expect(response.status).toBe(200);
    expect(await coverageIds()).toEqual([A.id, B.id]);
    expect(await reconcileRow()).toMatchObject({ generation: 2, reconciledGeneration: 1 });

    expect(await runReconcileJob()).toEqual(["42"]);
    expect(await coverageIds()).toEqual([A.id]);
    expect(await reconcileRow()).toMatchObject({ generation: 2, reconciledGeneration: 2 });
  });

  it("drops a slower reconcile that a later-generation reconcile superseded", async () => {
    const installation = github.installations.get(42);
    if (!installation) throw new Error("fake installation missing");
    const fetches = () =>
      github.requests.filter((request) => request.path === "/app/installations/42").length;
    const before = fetches();
    const slow = await deliver(
      sign(lifecyclePayload("removed")),
      { event: "installation_repositories", id: "slow-2" },
      {
        syncHooks: {
          afterFetch: async () => {
            if (installation.repos.length === 1) return;
            installation.repos = [A];
            const fast = await deliver(sign(lifecyclePayload("removed")), {
              event: "installation_repositories",
              id: "fast-2",
            });
            expect(fast.status).toBe(200);
          },
        },
      },
    );
    expect(slow.status).toBe(200);
    expect(fetches() - before).toBe(2);
    expect(await coverageIds()).toEqual([A.id]);
    expect((await installationRow()).healthError).toBeNull();
    expect(await reconcileRow()).toMatchObject({ generation: 2, reconciledGeneration: 2 });
    expect(await receipts()).toMatchObject([{ status: "done" }, { status: "done" }]);
  });

  it("backs off failed job reconciles and gives up after 24 hours still failed closed", async () => {
    github.setIntercept((request) =>
      request.path === "/app/installations/42" ? new Response("{}", { status: 502 }) : undefined,
    );
    await deliver(sign(lifecyclePayload("removed")), { event: "ping" });
    const first = new Date();
    expect(await runReconcileJob(first)).toEqual(["42"]);
    expect((await installationRow()).healthError).toBe(GITHUB_APP_SYNC_FAILED);
    let row = await reconcileRow();
    expect(row).toMatchObject({ retryAttempts: 1, retryLastError: "sync_github" });
    expect(row?.retryNotBefore?.getTime()).toBeGreaterThan(first.getTime());
    expect(await runReconcileJob(first)).toEqual([]);

    await db
      .update(externalFailureCauses)
      .set({ firstFailedAt: new Date(Date.now() - 25 * 60 * 60_000) })
      .where(eq(externalFailureCauses.workKind, "github_app_installation:getInstallation"));
    const fetches = github.requests.length;
    expect(await runReconcileJob(later(10_000))).toEqual([]);
    row = await reconcileRow();
    expect(row?.retryGaveUpAt).toBeInstanceOf(Date);
    expect(row?.dueAt).toBeNull();
    expect(github.requests.length).toBe(fetches);
    expect((await installationRow()).healthError).toBe(GITHUB_APP_SYNC_FAILED);
    expect(await coverageIds()).toEqual([A.id, B.id]);

    // Fresh delivery demand cannot reopen an exhausted credential episode.
    await deliver(sign(lifecyclePayload("removed")), { event: "ping" });
    expect(await runReconcileJob(later(20_000))).toEqual([]);
    github.setIntercept(null);
    expect(
      (await deliver(sign(lifecyclePayload("unsuspend")), { event: "installation" })).status,
    ).toBe(200);
    expect((await installationRow()).healthError).toBe(GITHUB_APP_SYNC_FAILED);
    expect(github.requests.length).toBe(fetches);
    const cause = (await db.select().from(externalFailureCauses)).find(
      (row) => row.workKind === "github_app_installation:getInstallation",
    );
    if (!cause) throw new Error("missing exhausted installation cause");
    await clearExternalFailureCauses(db, { accountId, causeId: cause.id }, "manual_retry");
    expect(
      (await deliver(sign(lifecyclePayload("unsuspend")), { event: "installation" })).status,
    ).toBe(200);
    expect((await installationRow()).healthError).toBeNull();
    expect(await reconcileRow()).toMatchObject({
      retryAttempts: 0,
      retryGaveUpAt: null,
      dueAt: null,
    });
    expect(await isPending()).toBe(false);
  });

  it("settles lifecycle deliveries with exhausted domain history and no provider cause", async () => {
    await deliver(sign(lifecyclePayload("removed")), { event: "ping" });
    const start = new Date(Date.now() - 25 * 60 * 60_000);
    await db.update(githubAppInstallationReconciles).set({ retryFirstFailedAt: start });
    expect(await db.select().from(externalFailureCauses)).toEqual([]);
    const fetches = github.requests.length;
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(
        (
          await deliver(sign(lifecyclePayload("unsuspend")), {
            event: "installation",
            id: `aged-domain-${attempt}`,
          })
        ).status,
      ).toBe(200);
    }
    expect(github.requests).toHaveLength(fetches);
    expect(await db.select().from(externalFailureCauses)).toEqual([]);
    expect((await reconcileRow())?.retryFirstFailedAt).toEqual(start);
    expect(await isPending()).toBe(true);
  });

  it("stays at GitHub's state when body A is replayed under B's id before and after B", async () => {
    const installation = github.installations.get(42);
    if (!installation) throw new Error("fake installation missing");
    const warn = vi.mocked(console.warn);
    // A is an old signed `installation.suspend`; GitHub is unsuspended and dropped B.
    const bodyA = sign(lifecyclePayload("suspend"));
    installation.repos = [A];
    await deliver(bodyA, { event: "installation", id: "id-b" });
    expect((await installationRow()).config).toMatchObject({ suspendedAt: null });
    expect(await coverageIds()).toEqual([A.id]);
    const revision = (await installationRow()).lifecycleRevision;

    const bodyB = sign(lifecyclePayload("removed", { repositories_removed: [B] }));
    const replayed = await deliver(bodyB, { event: "installation_repositories", id: "id-b" });
    expect(await replayed.json()).toEqual({ status: "duplicate" });
    expect((await receipts())[0]).toMatchObject({
      status: "done",
      event: "installation",
      bodySha256: createHash("sha256").update(bodyA.body).digest("hex"),
    });
    expect(await runReconcileJob()).toEqual([]);
    expect(await coverageIds()).toEqual([A.id]);
    expect((await installationRow()).lifecycleRevision).toBe(revision);

    await deliver(bodyA, { event: "installation", id: "id-b" });
    expect(await runReconcileJob()).toEqual(["42"]);
    expect((await installationRow()).config).toMatchObject({ suspendedAt: null });
    expect(await coverageIds()).toEqual([A.id]);
    expect((await installationRow()).lifecycleRevision).toBe(revision);
    expect(await receipts()).toHaveLength(1);

    const mismatches = warn.mock.calls.filter(
      ([message]) => message === "[webhook] webhook_receipt_mismatch",
    );
    expect(mismatches).toHaveLength(1);
    for (const [, fields] of mismatches) {
      expect(JSON.stringify(fields)).not.toContain("repositories_removed");
      expect(fields).toMatchObject({ deliveryId: "id-b", bodyDiffers: true });
    }
  });

  it("treats installation.deleted as a trigger and uninstalls only on a 404", async () => {
    const deleted = sign(lifecyclePayload("deleted"));
    await deliver(deleted, { event: "installation", id: "del-1" });
    let row = await installationRow();
    expect(row.disabledAt).toBeNull();
    expect(await coverageIds()).toEqual([A.id, B.id]);

    github.installations.delete(42);
    await deliver(deleted, { event: "installation", id: "del-2" });
    row = await installationRow();
    expect(row.disabledReason).toBe("uninstalled");
    expect(row.disabledAt).toBeInstanceOf(Date);
    expect(row.coverage).toEqual([]);
    expect(await changeKinds()).toEqual(["bound", "uninstalled"]);
  });

  it("claims ping and github_app_authorization in app scope without touching links", async () => {
    await db.insert(credentialAccounts).values({
      id: "link-owner",
      userId,
      providerId: "github",
      accountId: "1001",
      scope: "",
    });
    const links = () =>
      db.select().from(credentialAccounts).where(eq(credentialAccounts.providerId, "github"));
    const linkBefore = await links();
    const before = github.requests.length;
    expect((await deliver(sign({ zen: "Keep it simple." }), { event: "ping" })).status).toBe(200);
    expect(
      (
        await deliver(sign({ action: "revoked", sender: { id: 1001, login: "owner" } }), {
          event: "github_app_authorization",
        })
      ).status,
    ).toBe(200);
    expect(github.requests.length).toBe(before);
    expect(await receipts()).toMatchObject([
      { scope: "app", installationId: null, event: "ping", status: "done" },
      { scope: "app", installationId: null, event: "github_app_authorization", status: "done" },
    ]);
    expect(await links()).toEqual(linkBefore);
    expect(await changeKinds()).toEqual(["bound"]);
    expect(await db.select().from(githubAppInstallationReconciles)).toEqual([
      expect.objectContaining({ installationId: "42", generation: 0 }),
    ]);
  });
});

describe("installation recovery admission budgets", () => {
  it("adds only the three reached operation reads to a healthy installation sync", async () => {
    vi.spyOn(github.minter, "getApp").mockResolvedValue({
      id: 4242,
      slug: "unc",
      name: "unc",
      html_url: "https://github.com/apps/unc",
      owner: null,
      events: [],
      permissions: {},
    });
    const counter = createSqlStatementCounter();
    const restore = instrumentPgliteStatements(pglite, counter);
    try {
      await counter.run({ key: "github_app_installation:42", lease: "sync" }, () =>
        runForgeDueUnit(db, "github_app_installation_reconciles", "42", async () => {
          expect(
            (
              await syncInstallation(db, {
                installationId: 42,
                trigger: "lifecycle",
                github: github.deps,
              })
            ).kind,
          ).toBe("synced");
          return { next: null };
        }),
      );
      expect(counter.counts()).toMatchObject({ statements: 11, reads: 7, writes: 2, locks: 3 });
      const ledger = counter.queries.filter((query) => /^\s*WITH external_key AS/i.test(query.sql));
      expect(ledger).toHaveLength(3);
      expect(
        ledger.every(
          (query) => !/\b(?:insert|update|delete|begin|commit|savepoint)\b/i.test(query.sql),
        ),
      ).toBe(true);
    } finally {
      restore();
    }
  });

  it("inherits an existing cause when demand inserts a new owner", async () => {
    await db.delete(githubAppInstallationReconciles);
    const integration = await installationRow();
    const admission = await externalCauseGate(db, {
      accountId,
      system: "github",
      scopeKey: `integration:${integration.id}`,
      credentialKey: `app:${integration.id}`,
      workKind: "github_app_installation:getInstallation",
    });
    await recordExternalFailure(
      db,
      externalFailureReport(admission, new GithubAppApiError("test", 502)),
    );
    await db.transaction((tx) => bumpInstallationReconcile(tx, "42", { inlineReconcile: false }));
    const [owner] = await db.select().from(githubAppInstallationReconciles);
    const [cause] = await db.select().from(externalFailureCauses);
    expect(owner?.retryFirstFailedAt).toEqual(cause?.firstFailedAt);
    expect(owner?.retryFirstFailedAt).toBeInstanceOf(Date);
  });

  it.each([false, true])("folds a healthy installation demand (reset=%s)", async (reset) => {
    if (reset) {
      const integration = await installationRow();
      const admission = await externalCauseGate(db, {
        accountId,
        system: "github",
        scopeKey: `integration:${integration.id}`,
        credentialKey: `app:${integration.id}`,
        workKind: "github_app_installation:getInstallation",
      });
      await recordExternalFailure(
        db,
        externalFailureReport(admission, new GithubAppApiError("test", 502)),
      );
      await clearExternalFailureCauses(
        db,
        { accountId, credentialKey: `app:${integration.id}` },
        "manual_retry",
      );
    }
    const counter = createSqlStatementCounter();
    const restore = instrumentPgliteStatements(pglite, counter);
    try {
      await counter.run({ key: "github_app_installation:42", lease: "producer" }, () =>
        db.transaction((tx) => bumpInstallationReconcile(tx, "42", { inlineReconcile: false })),
      );
      expect(counter.counts()).toMatchObject({ statements: 3, reads: 0, writes: 1, locks: 0 });
    } finally {
      restore();
    }
  });

  it.each([
    [1, 100],
    [3, 100],
    [3, 1],
  ])("admits each real log page for %s receipts (page size %s)", async (size, pageSize) => {
    github.setPageSize(pageSize);
    const now = later(60_000);
    for (let i = 0; i < size; i++) {
      const claim = await claimTestWebhookDelivery(
        db,
        receiptInput(`budget-${i}`, sign(lifecyclePayload("removed")), "push"),
      );
      if (claim.kind !== "claimed") throw new Error("missing claim");
      await failWebhookDeliveryStandalone(db, claim.receiptId, claim.claimToken, "test_failure");
      github.hookDeliveries.push({
        id: 100 + i,
        guid: `budget-${i}`,
        deliveredAt: new Date().toISOString(),
        event: "push",
        action: "",
        installationId: 42,
      });
    }
    await db.update(webhookDeliveries).set({ retryFirstFailedAt: null });
    const stop = registerWebhookRedeliverer(
      "installation",
      createAppHookRedeliverer({ db, minter: github.minter }),
    );
    try {
      const batches = await claimWebhookRecoveries(db, { now });
      const rows = batches.flatMap((batch) => batch.rows);
      expect(rows).toHaveLength(size);
      const counter = createSqlStatementCounter();
      const restore = instrumentPgliteStatements(pglite, counter);
      try {
        const results = await counter.run(
          { key: "github_app_hook_redelivery:42", lease: rows[0]?.recoveryClaimToken ?? "" },
          () => createAppHookRedeliverer({ db, minter: github.minter })(rows, { now }),
        );
        expect(
          [...results.values()].every(
            (result) => typeof result !== "string" && result.result === "requested",
          ),
        ).toBe(true);
        expect(counter.counts()).toMatchObject({
          statements: Math.ceil(size / pageSize) + size,
          reads: Math.ceil(size / pageSize) + size,
          writes: 0,
          locks: 0,
        });
      } finally {
        restore();
      }
    } finally {
      stop();
    }
  });
});

describe("webhook delivery recovery", () => {
  let unregister: (() => void)[] = [];

  beforeEach(() => {
    const redeliver = createAppHookRedeliverer({ minter: github.minter });
    unregister = [
      registerWebhookRedeliverer("installation", redeliver),
      registerWebhookRedeliverer("app", redeliver),
    ];
  });

  afterEach(() => {
    for (const stop of unregister) stop();
  });

  async function recover(now: Date) {
    const batches = await claimWebhookRecoveries(db, { now });
    for (const batch of batches) await runWebhookRecoveryBatch(db, batch);
    return batches.flatMap((batch) => batch.rows.map((row) => row.deliveryId));
  }

  function logDelivery(id: number, guid: string, deliveredAt = new Date()) {
    github.hookDeliveries.push({
      id,
      guid,
      deliveredAt: deliveredAt.toISOString(),
      event: "installation_repositories",
      action: "removed",
      installationId: 42,
    });
  }

  async function failOnce(id: string, signed: Signed) {
    github.setIntercept((request) =>
      request.path === "/app/installations/42" ? new Response("{}", { status: 502 }) : undefined,
    );
    expect((await deliver(signed, { event: "installation_repositories", id })).status).toBe(500);
    github.setIntercept(null);
  }

  it("returns each expired webhook recovery row independently, leaving the replaced token intact", async () => {
    const signed = sign(lifecyclePayload("removed"));
    await failOnce("release-one", signed);
    await failOnce("release-two", signed);
    const job = createWebhookDeliveryRecoveryJob(db);
    const [claimed] = await job.claim(db, { limit: 2, now: later(5000) });
    if (!claimed) throw new Error("missing recovery batch");
    const [first, sibling] = claimed.rows;
    const entries = job.release?.(claimed) ?? [];
    const [release, releaseSibling] = entries;
    if (!first || !sibling || !release || !releaseSibling)
      throw new Error("missing recovery rows or releases");
    expect(entries).toHaveLength(2);
    await db.update(webhookDeliveries).set({ recoveryClaimUntil: new Date(0) });
    await db
      .update(webhookDeliveries)
      .set({
        recoveryClaimToken: "replacement",
        recoveryClaimUntil: later(120_000),
      })
      .where(eq(webhookDeliveries.id, sibling.id));
    const read = async () => (await receipts()).sort((a, b) => a.id.localeCompare(b.id));
    const expired = await read();
    await db.transaction(release);
    await db.transaction(releaseSibling);
    expect(await read()).toEqual(
      expired.map((receipt) =>
        receipt.id === first.id
          ? { ...receipt, recoveryClaimToken: null, recoveryClaimUntil: null }
          : receipt,
      ),
    );
    const [reclaimed] = await job.claim(db, { limit: 2, now: later(5000) });
    expect(reclaimed?.rows).toMatchObject([{ id: first.id, retryAttempts: first.retryAttempts }]);
    expect(reclaimed?.rows[0]?.recoveryClaimToken).not.toBe(first.recoveryClaimToken);
    const replaced = await read();
    await db.transaction(release);
    expect(await read()).toEqual(replaced);
  });

  it("blocks redelivery siblings on access failure without another App request", async () => {
    for (const stop of unregister) stop();
    unregister = [
      registerWebhookRedeliverer(
        "installation",
        createAppHookRedeliverer({ db, minter: github.minter }),
      ),
    ];
    const failure = vi.fn(() => new Response("{}", { status: 403 }));
    github.setIntercept(({ path }) => (path === "/app/hook/deliveries" ? failure() : undefined));
    for (const id of ["blocked-redelivery-1", "blocked-redelivery-2"]) {
      const claim = await claimTestWebhookDelivery(
        db,
        receiptInput(id, sign(lifecyclePayload("removed")), "push"),
      );
      if (claim.kind !== "claimed") throw new Error("missing claim");
      await failWebhookDeliveryStandalone(db, claim.receiptId, claim.claimToken, "test_failure");
    }
    await recover(later(60000));
    expect(failure).toHaveBeenCalledOnce();
    expect(
      (await receipts())
        .filter((row) => row.deliveryId.startsWith("blocked-redelivery"))
        .every((row) => row.retryGaveUpAt !== null),
    ).toBe(true);
    const claim = await claimTestWebhookDelivery(
      db,
      receiptInput("blocked-redelivery-3", sign(lifecyclePayload("removed")), "push"),
    );
    if (claim.kind !== "claimed") throw new Error("missing claim");
    await failWebhookDeliveryStandalone(db, claim.receiptId, claim.claimToken, "test_failure");
    await recover(later(120000));
    expect(failure).toHaveBeenCalledOnce();
  });
  it("claims only routed installation failures through the filtered App redeliverer", async () => {
    for (const stop of unregister) stop();
    unregister = [
      registerWebhookRedeliverer(
        "installation",
        createAppHookRedeliverer({ minter: github.minter }),
        { events: [...GITHUB_APP_ROUTED_EVENTS] },
      ),
    ];
    for (const { id, event } of [
      { id: "lifecycle-failure", event: "installation_repositories" },
      { id: "routed-failure", event: "push" },
    ]) {
      const claim = await claimTestWebhookDelivery(
        db,
        receiptInput(id, sign(lifecyclePayload("removed")), event),
      );
      if (claim.kind !== "claimed") throw new Error("claim missing");
      await failWebhookDeliveryStandalone(db, claim.receiptId, claim.claimToken, "test_failure");
    }
    logDelivery(901, "routed-failure");
    expect(await recover(later(60_000))).toEqual(["routed-failure"]);
    expect(github.redeliveries).toEqual([901]);
    expect(
      (await receipts()).find((row) => row.deliveryId === "lifecycle-failure")?.retryAttempts,
    ).toBe(1);
  });

  it("expires an abandoned claim, redelivers it and lets the redelivered request finish it", async () => {
    github.installations.get(42)?.repos.splice(1, 1);
    const signed = sign(lifecyclePayload("removed", { repositories_removed: [B] }));
    const claim = await claimTestWebhookDelivery(db, {
      scope: "installation",
      installationId: "42",
      projectId: null,
      deliveryId: "lost-1",
      bodySha256: createHash("sha256").update(signed.body).digest("hex"),
      event: "installation_repositories",
      action: "removed",
    });
    expect(claim.kind).toBe("claimed");
    expect(await recover(later(60_000))).toEqual([]);
    expect((await receipts())[0]).toMatchObject({ status: "claimed" });

    const job = createWebhookDeliveryRecoveryJob(db);
    const stop = registerDueWorkJob(job);
    try {
      expect(
        await idleDueWorkPollForTests(db, job.name, later(WEBHOOK_CLAIM_LEASE_MS + 1000)),
      ).toBe(false);
    } finally {
      stop();
    }
    expect((await receipts())[0]).toMatchObject({
      status: "failed",
      lastError: "lease_expired",
      retryAttempts: 1,
      claimToken: null,
    });

    logDelivery(501, "lost-1");
    expect(await recover(later(WEBHOOK_CLAIM_LEASE_MS + 5000))).toEqual(["lost-1"]);
    expect(github.redeliveries).toEqual([501]);
    const [requested] = await receipts();
    expect(requested).toMatchObject({
      status: "failed",
      retryAttempts: 2,
      recoveryClaimToken: null,
    });
    expect(requested?.redeliveryRequestedAt).toBeInstanceOf(Date);

    expect(
      (await deliver(signed, { event: "installation_repositories", id: "lost-1" })).status,
    ).toBe(200);
    expect((await receipts())[0]).toMatchObject({ status: "done", nextAttemptAt: null });
    expect(await coverageIds()).toEqual([A.id]);
  });

  it("pages the App delivery log to find a failed receipt", async () => {
    github.setPageSize(2);
    await failOnce("page-1", sign(lifecyclePayload("removed", { repositories_removed: [B] })));
    logDelivery(600, "page-1");
    for (let id = 601; id <= 605; id += 1) logDelivery(id, `other-${String(id)}`);
    expect(await recover(later(500))).toEqual([]);
    expect(await recover(later(5000))).toEqual(["page-1"]);
    expect(github.redeliveries).toEqual([600]);
    const listed = github.requests.filter((request) => request.path === "/app/hook/deliveries");
    expect(listed).toHaveLength(3);
  });

  it("backs off unmatched receipts and gives up after 24 hours", async () => {
    await failOnce("gone-1", sign(lifecyclePayload("removed", { repositories_removed: [B] })));
    const causesBefore = await db.select().from(externalFailureCauses);
    // An old log entry ends paging before the whole log is read.
    logDelivery(700, "unrelated", new Date(Date.now() - 60 * 60_000));
    const firstRun = later(5000);
    expect(await recover(firstRun)).toEqual(["gone-1"]);
    let [row] = await receipts();
    expect(row).toMatchObject({
      status: "failed",
      lastError: "redelivery_unmatched",
      retryAttempts: 2,
    });
    expect(row?.nextAttemptAt?.getTime()).toBe(firstRun.getTime() + 2000);
    expect(await recover(new Date(firstRun.getTime() + 1000))).toEqual([]);

    await db
      .update(webhookDeliveries)
      .set({ retryFirstFailedAt: new Date(Date.now() - 25 * 60 * 60_000) });
    expect(await recover(later(10_000))).toEqual([]);
    [row] = await receipts();
    expect(row).toMatchObject({ status: "failed", nextAttemptAt: null });
    expect(row?.retryGaveUpAt).toBeInstanceOf(Date);
    expect(await db.select().from(externalFailureCauses)).toEqual(causesBefore);
    expect(await recover(later(3_600_000))).toEqual([]);
  });

  it("lets a webhook takeover during a recovery claim fence the job's write", async () => {
    const signed = sign(lifecyclePayload("removed", { repositories_removed: [B] }));
    await failOnce("race-1", signed);
    logDelivery(800, "race-1");
    const batches = await claimWebhookRecoveries(db, { now: later(5000) });
    expect(batches.flatMap((batch) => batch.rows)).toHaveLength(1);
    expect(
      (await deliver(signed, { event: "installation_repositories", id: "race-1" })).status,
    ).toBe(200);
    for (const batch of batches) await runWebhookRecoveryBatch(db, batch);
    expect((await receipts())[0]).toMatchObject({
      status: "done",
      retryAttempts: 0,
      nextAttemptAt: null,
      recoveryClaimToken: null,
      redeliveryRequestedAt: null,
    });
  });

  it("leaves rows of a scope without a redeliverer due", async () => {
    for (const stop of unregister) stop();
    unregister = [
      registerWebhookRedeliverer(
        "installation",
        createAppHookRedeliverer({ minter: github.minter }),
      ),
    ];
    const claim = await claimTestWebhookDelivery(db, {
      scope: "app",
      installationId: null,
      projectId: null,
      deliveryId: "app-1",
      bodySha256: "0".repeat(64),
      event: "ping",
      action: null,
    });
    if (claim.kind !== "claimed") throw new Error("expected a claim");
    await failWebhookDeliveryStandalone(db, claim.receiptId, claim.claimToken, "unexpected_error");
    const [before] = await receipts();
    expect(await recover(later(5000))).toEqual([]);
    const [after] = await receipts();
    expect(after).toMatchObject({
      status: "failed",
      retryAttempts: before?.retryAttempts,
      nextAttemptAt: before?.nextAttemptAt,
      recoveryClaimToken: null,
    });
  });
});
