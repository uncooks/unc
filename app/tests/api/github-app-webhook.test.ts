import { CommandNotDispatchedError } from "@/server/runtime/command-errors";
import { createSqlStatementCounter } from "../helpers/sql-budget";
import { instrumentPgliteStatements } from "../helpers/db";
import {
  clearExternalFailureCauses,
  externalCauseGate,
  externalFailureReport,
  recordExternalFailure,
} from "@/server/external-failure";
import { runForgeDueUnit, projectForgeFailureKey } from "@/server/git/forge-retry";
import { externalFailureBlockedWork } from "@/server/db/schema";
import { GithubAppApiError, GithubAppNotConfiguredError } from "@/server/git/github-app/client";
import { forgeCiHeadStates } from "@/server/db/schema";
import { FORGE_SEED_CATALOG_VERSION } from "@/server/integrations/forge/loop-seeds";
import { LOOP_SEED_SCHEMA_VERSION } from "@/server/integrations/routing/seed-state";
import { readStateFactSubjects } from "../helpers/forge-state";
import { createHash, createHmac } from "node:crypto";
import { githubAppCoverageEntries } from "@/server/db/json-types";
import { eq, sql } from "drizzle-orm";
import { readCiRun } from "@/lib/ci-status";
import { ulid } from "ulid";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAuth } from "@/server/auth/auth";
import {
  externalFailureCauses,
  instanceSettings,
  integrationLoopSeedDemands,
  integrationLoopSeedStates,
  tasks,
  codeOwnershipRecords,
  projectLoops,
  integrationOutbox,
  workflows,
  integrationInbox,
  integrationInboxDeliveries,
  integrationSubjects,
  taskChannels,
  taskInputMailbox,
  todos,
  artifacts,
  events,
  pendingAgentInputs,
  prReconciles,
  taskEffects,
  accounts,
  users,
  accountKeys,
  members,
  sessions,
  accountIntegrations,
  accountIntegrationProjects,
  projects,
  agents,
  projectHookCleanups,
  projectHookReconciles,
  credentialAccounts,
  githubAppInstallationReconciles,
  integrationChangeEvents,
  webhookDeliveries,
} from "@/server/db/schema";

import { object } from "@/server/integrations/forge/normalize";
import { drainForgeStateFacts, forgeGithubComment } from "../helpers/forge-routing";
import {
  connectForgeAutomation,
  currentForgeConnection,
} from "@/server/integrations/forge/automation";
import { resumeIdentityHolds } from "@/server/integrations/routing/identity-holds";
import { processIntegrationDelivery } from "@/server/integrations/routing/processor";
import { FAKE_GITHUB_ROUTED_EVENTS } from "../helpers/fake-forge-webhooks";
import { handleGithubAppWebhook } from "@/server/git/github-app/app-webhook";
import { GITHUB_APP_ROUTED_EVENTS } from "@/server/git/github-app/project-fanout";
import { createAppHookRedeliverer } from "@/server/git/github-app/hook-redelivery";
import { finishWithoutEffect } from "@/server/git/github-app/installation-lifecycle";
import { bumpInstallationReconcile } from "@/server/git/github-app/reconcile-pending";
import {
  claimWebhookDelivery,
  failWebhookDeliveryStandalone,
  WEBHOOK_CLAIM_LEASE_MS,
  type IncomingWebhookDelivery,
} from "@/server/git/webhook-deliveries";
import {
  executeDueWorkItem,
  registerDueWorkJob,
  idleDueWorkPollForTests,
} from "@/server/scheduler/due-work";
import {
  createPrReconcileJob,
  createGithubAppInstallationReconcileJob,
} from "@/server/scheduler/due-work-jobs";
import {
  createWebhookDeliveryRecoveryJob,
  createProjectWebhookReplayer,
  claimWebhookRecoveries,
  registerWebhookRedeliverer,
  runWebhookRecoveryBatch,
} from "@/server/git/webhook-delivery-recovery";
import {
  GITHUB_APP_SYNC_FAILED,
  syncInstallation,
} from "@/server/git/github-app/installation-sync";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, signUpAndCreateOrganization } from "../helpers/fixtures";
import { FAKE_GITHUB_SHA, createFakeGithubProvider } from "../helpers/fake-github-provider";
import { githubWebhookPayload, signGithubWebhook } from "../helpers/fake-forge-webhooks";
import { openTestSecret, sealTestSecret, seedProjectGitToken } from "../helpers/secrets";
import * as runtimeConnections from "@/server/runtime/connection";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { getForgeTokenMinter, InAppForgeTokenMinter } from "@/server/git/forge-token-minter";
import * as publicNetwork from "@/server/network/public-fetch";

import { sendTaskFetchRepo } from "@/server/engine/repo-fetch";
import { resolveRepoRuntimeTarget } from "@/server/engine/repo-runtime";
import { resolveGitCredential } from "@/server/git/credentials";
import { acceptRuntimeCommand, wireEnvelopeOf } from "../helpers/runtime-command-mocks";
import { CommandAckRejectedError, sendRuntimeCommand } from "@/server/runtime/commands";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { POST as postAppWebhook } from "@/app/api/webhooks/github-app/route";
import { POST as postProjectWebhook } from "@/app/api/webhooks/[projectId]/route";
import { encryptAppSecret, decryptAppSecret, encryptGithubAppSecret } from "@/server/app-secrets";
import { WEBHOOK_EVENTS_VERSION } from "@/server/git/webhook-setup";
import * as webhookSetup from "@/server/git/webhook-setup";
import {
  armProjectHookReconcile,
  consumeGithubAppCutovers,
  createProjectHookCleanupJob,
  createProjectHookReconcileJob,
  loadProjectHookMode,
} from "@/server/git/github-app/project-cutover";
import type { DueWorkJob, DueWorkOutcome } from "@/server/scheduler/due-work";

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
let authHeaders: Headers;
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
  const claim = await claimWebhookDelivery(db, receiptInput(deliveryId, signed, event), {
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
  authHeaders = signed.headers;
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

describe("GitHub App project fan-out", () => {
  let backend: ReturnType<typeof createFakeGithubProvider>;
  const fixtures = new Map<string, Awaited<ReturnType<typeof scaffoldTask>>>();
  afterEach(async () => {
    await pglite.exec(
      "DROP TRIGGER IF EXISTS reject_fanout_input ON integration_inbox; DROP FUNCTION IF EXISTS reject_fanout_input(); DROP TRIGGER IF EXISTS reject_recovery_input ON integration_inbox; DROP FUNCTION IF EXISTS reject_recovery_input();",
    );
  });
  beforeEach(async () => {
    fixtures.clear();
    github = createFakeGithubApp({ now: () => Date.now() });
    github.install(42, { login: "acme", repos: [A, B] });
    backend = createFakeGithubProvider({ github, db, accountId });
    const repo = backend.seedRepository(A.id, A.fullName);
    for (const login of ["alice", "another[bot]", "unc-test[bot]"])
      repo.collaboratorPermissions.set(login, { permission: "write", userId: "1" });
    await db
      .insert(credentialAccounts)
      .values({ id: ulid(), userId, providerId: "github", accountId: "1" })
      .onConflictDoNothing();
    backend.seedRepository(B.id, B.fullName);
    await createTestRuntime(db, {
      id: "fanout-runtime",
      accountId: accountId,
      availableAdapters: [
        {
          id: "claude",
          name: "Claude",
          models: [
            { efforts: [], id: "sonnet" },
            { efforts: [], id: "opus" },
          ],
        },
      ],
    });
    await connectTestRuntime(db, "fanout-runtime");
    vi.mocked(sendRuntimeCommand).mockImplementation(backend.send);
    vi.spyOn(getForgeTokenMinter(), "getInstallation").mockImplementation(
      github.minter.getInstallation.bind(github.minter),
    );
    vi.spyOn(getForgeTokenMinter(), "mintInstallationToken").mockImplementation(
      github.minter.mintInstallationToken.bind(github.minter),
    );
    vi.spyOn(publicNetwork, "publicFetch").mockImplementation((url, init) =>
      github.fetch(String(url).replace("https://api.github.com", FAKE_GITHUB_API), init ?? {}),
    );
  });
  async function project(input: Partial<typeof projects.$inferInsert> = {}) {
    if (input.accountId && input.accountId !== accountId) {
      const [other] = await db
        .insert(projects)
        .values({
          id: ulid(),
          slug: `other-${String(++deliveryCounter)}`,
          accountId: input.accountId,
          repoUrl: "https://github.com/acme/api",
          defaultBranch: "main",
          gitProvider: "github",
          forgeRepoId: "7",
        })
        .returning();
      if (!other) throw new Error("other project missing");
      return other;
    }
    const f = await scaffoldTask(db, {
      accountId,
      userId,
      withWorker: false,
      coordinatorState: "working",
    });
    fixtures.set(f.projectId, f);
    const [row] = await db
      .update(projects)
      .set({
        repoUrl: "https://github.com/acme/api",
        forgeRepoId: "7",
        webhookSecret: encryptAppSecret(
          { table: "projects", column: "webhook_secret_ciphertext", rowId: f.projectId },
          SECRET,
        ),
        webhookEventsVersion: WEBHOOK_EVENTS_VERSION,
        ...input,
      })
      .where(eq(projects.id, f.projectId))
      .returning();
    if (!row) throw new Error("project missing");
    await db.insert(artifacts).values({
      id: ulid(),
      taskId: f.taskId,
      agentId: f.coordinator.id,
      type: "pr",
      prNumber: 1,
      prUrl: "https://github.com/acme/api/pull/1",
      refData: {
        providerId: "101",
        headSha: FAKE_GITHUB_SHA,
        headBranch: "feature/test",
        repository: { provider: "github", host: "github.com", forgeRepoId: "7" },
      },
    });
    return row;
  }
  const inputs = () => db.select().from(pendingAgentInputs);
  const effects = () =>
    db.select().from(taskEffects).where(eq(taskEffects.effectKind, "webhook_ci_completion"));
  const demands = () => db.select().from(prReconciles);
  async function routeDeliver(message: Signed, headers: { event: string; id?: string }) {
    const response = await postAppWebhook(
      new Request("https://unc.test/api/webhooks/github-app", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": headers.event,
          "x-github-delivery": headers.id ?? `real-fanout-${String(++deliveryCounter)}`,
          "x-hub-signature-256": message.signature,
        },
        body: message.body,
      }),
    );
    await drainForgeStateFacts(db);
    return response;
  }
  async function oldHook(
    target: typeof projects.$inferSelect,
    payload: object,
    event: string,
    id: string,
  ) {
    const body = JSON.stringify(payload);
    const response = await postProjectWebhook(
      new Request(`https://unc.test/api/webhooks/${target.id}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": event,
          "x-github-delivery": id,
          "x-hub-signature-256": `sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}`,
        },
        body,
      }),
      { params: Promise.resolve({ projectId: target.id }) },
    );
    await drainForgeStateFacts(db);
    return response;
  }

  it.each([false, true])(
    "skips per-project hook upgrades with cutover marker %s",
    async (cutover) => {
      const target = await project({
        webhookId: "legacy-hook",
        webhookEventsVersion: 0,
        webhookCutoverIntegrationId: cutover ? (await installationRow()).id : null,
        repoUrl: cutover ? "https://github.com/acme/docs" : "https://github.com/acme/api",
        forgeRepoId: cutover ? "9" : "7",
      });
      await seedProjectGitToken(db, { accountId, projectId: target.id });
      expect((await loadProjectHookMode(db, target.id))?.mode).toBe(cutover ? "restore" : "app");
      const upgrade = vi.spyOn(webhookSetup, "upgradeProjectWebhookEvents");
      const payload = githubWebhookPayload("pull_request", {
        repoId: cutover ? 9 : 7,
        fullName: cutover ? "acme/docs" : "acme/api",
      });
      expect((await oldHook(target, payload, "pull_request", "legacy-upgrade")).status).toBe(200);
      expect(upgrade).not.toHaveBeenCalled();
      expect(await demands()).toMatchObject([{ projectId: target.id, generation: 1 }]);
    },
  );

  it("keeps hook upgrades out of App fan-out before cutover", async () => {
    const target = await project({ webhookId: "legacy-hook", webhookEventsVersion: 0 });
    const upgrade = vi.spyOn(webhookSetup, "upgradeProjectWebhookEvents");
    const response = await routeDeliver(sign(githubWebhookPayload("pull_request")), {
      event: "pull_request",
    });
    expect(response.status).toBe(200);
    expect(upgrade).not.toHaveBeenCalled();
    expect(await demands()).toMatchObject([{ projectId: target.id, generation: 1 }]);
  });

  it("fans out through real PR cores before cutover, including a key-resolved repo", async () => {
    const one = await project();
    const two = await project({ forgeRepoId: null });
    await project({ repoUrl: "https://github.com/acme/web", forgeRepoId: "8" });
    await project({ repoUrl: "https://github.com/acme/docs", forgeRepoId: "9" });
    expect(
      (await routeDeliver(sign(githubWebhookPayload("pull_request")), { event: "pull_request" }))
        .status,
    ).toBe(200);
    expect((await demands()).map((row) => row.projectId).sort()).toEqual([one.id, two.id].sort());
    expect((await demands()).every((row) => row.generation === 1)).toBe(true);
    expect((await receipts()).filter((row) => row.scope === "project")).toHaveLength(0);
    expect((await receipts()).every((row) => row.status === "done")).toBe(true);
    expect(one.webhookCutoverIntegrationId).toBeNull();
    expect(two.webhookCutoverIntegrationId).toBeNull();
    expect(backend.calls).toEqual([]);
  });

  it("writes nothing for a different account, repo, installation, ungranted project or ambiguous selection", async () => {
    await project();
    const otherAccount = ulid();
    await db
      .insert(accounts)
      .values({ id: otherAccount, slug: `other-${otherAccount}`, createdAt: new Date() });
    await project({ accountId: otherAccount });
    const row = await installationRow();
    await db
      .update(accountIntegrations)
      .set({ accessMode: "selected_projects" })
      .where(eq(accountIntegrations.id, row.id));
    const allowed = await project();
    await db
      .insert(accountIntegrationProjects)
      .values({ accountIntegrationId: row.id, projectId: allowed.id, accountId });
    await routeDeliver(sign(githubWebhookPayload("pull_request", { repoId: 8 })), {
      event: "pull_request",
    });
    await routeDeliver(sign(githubWebhookPayload("pull_request", { installationId: 99 })), {
      event: "pull_request",
    });
    expect(await demands()).toEqual([]);
    await routeDeliver(sign(githubWebhookPayload("pull_request")), { event: "pull_request" });
    expect(await demands()).toEqual([
      expect.objectContaining({ projectId: allowed.id, generation: 1 }),
    ]);
    github.install(43, { login: "other", repos: [A] });
    await syncInstallation(db, {
      installationId: 43,
      trigger: "bind",
      bind: { accountId, userId },
      github: github.deps,
    });
    await routeDeliver(sign(githubWebhookPayload("pull_request")), { event: "pull_request" });
    expect(await demands()).toEqual([
      expect.objectContaining({ projectId: allowed.id, generation: 1 }),
    ]);
    expect(await inputs()).toEqual([]);
    expect(await effects()).toEqual([]);
  });

  async function commandProject(existing?: Awaited<ReturnType<typeof project>>) {
    const target = existing ?? (await project());
    const f = fixtures.get(target.id);
    if (!f) throw new Error("Command fixture missing");
    await db.update(workflows).set({ name: "solo" }).where(eq(workflows.id, f.workflowId));
    const [code] = await db.select().from(workflows).where(eq(workflows.id, f.workflowId));
    if (!code) throw new Error("Missing workflow");
    const converseWorkflowId = ulid();
    await db.insert(workflows).values({
      ...code,
      id: converseWorkflowId,
      name: "App conversation",
      isCollabWorkflow: true,
    });
    const current = await currentForgeConnection(db, target.id);
    if (!current?.repositoryId) throw new Error("Missing App repository");
    await connectForgeAutomation(
      db,
      {
        projectId: target.id,
        connectionKey: current.connectionKey,
        host: current.host,
        repositoryId: current.repositoryId,
        runtimeId: "fanout-runtime",
        implementWorkflowId: f.workflowId,
        converseWorkflowId,
        runAsUserId: userId,
      },
      userId,
    );
    return { target, fixture: f };
  }

  it.each([
    { outage: false, pendingDemand: false },
    { outage: true, pendingDemand: false },
    { outage: true, pendingDemand: true },
  ])(
    "seed settlement: discovery-to-execution health loss retains upgrades (outage=$outage, demand=$pendingDemand)",
    async ({ outage, pendingDemand }) => {
      const { reconcileIntegrationLoopSeeds } =
        await import("@/server/integrations/routing/loop-seeds");
      const { getIntegrationProvider } = await import("@/server/integrations/routing/registry");
      const publication = await import("@/server/integrations/routing/loop-publication");
      const { recordInstallationSyncFailure } =
        await import("@/server/git/github-app/installation-sync");
      const actualCatalog = publication.seedProjectLoopCatalog;
      const legacy = vi
        .spyOn(publication, "seedProjectLoopCatalog")
        .mockImplementation((tx, definitions, createdBy) =>
          // Install the preceding catalog with its genuine untouched v2 CI definition.
          actualCatalog(
            tx,
            definitions.filter((entry) => entry.options.version !== 3),
            createdBy,
          ),
        );
      let connected: Awaited<ReturnType<typeof commandProject>>;
      try {
        connected = await commandProject();
      } finally {
        legacy.mockRestore();
      }
      const { target, fixture } = connected;
      const ciVersion = async () =>
        (await db.select().from(projectLoops).where(eq(projectLoops.projectId, target.id))).find(
          (head) => head.systemKey?.endsWith("follow-up:ci"),
        )?.seedVersion;
      const state = async () =>
        (
          await db
            .select()
            .from(integrationLoopSeedStates)
            .where(eq(integrationLoopSeedStates.projectId, target.id))
        )[0];
      const demandIds = async () =>
        (await db.select().from(integrationLoopSeedDemands)).map((demand) => demand.id).sort();
      expect(await ciVersion()).toBe(2);
      await db
        .update(integrationLoopSeedStates)
        .set({ schemaVersion: 0, catalogVersion: 0 })
        .where(eq(integrationLoopSeedStates.projectId, target.id));
      if (pendingDemand)
        await db
          .update(workflows)
          .set({ description: "Pending seed input" })
          .where(eq(workflows.id, fixture.workflowId));
      const outstanding = await demandIds();
      expect(outstanding).toHaveLength(pendingDemand ? 1 : 0);
      const installation = await installationRow();
      const provider = getIntegrationProvider("github");
      const list = provider.listSeedTargets?.bind(provider);
      if (!list) throw new Error("missing seed lister");
      let interrupted = false;
      const discovery = vi
        .spyOn(provider, "listSeedTargets")
        .mockImplementation(async (database, input) => {
          const page = await list(database, input);
          if (
            outage &&
            !interrupted &&
            page.targets.some((candidate) => candidate.projectId === target.id)
          ) {
            interrupted = true;
            expect(
              await recordInstallationSyncFailure(database, { installationId: 42 }),
            ).toMatchObject({ integrationId: installation.id, lostClaim: false });
          }
          return page;
        });
      try {
        expect(await reconcileIntegrationLoopSeeds(db, { maxMs: 60_000 })).toEqual({
          attempted: 1,
          failed: outage ? 1 : 0,
        });
      } finally {
        discovery.mockRestore();
      }
      expect(interrupted).toBe(outage);
      // Neither applied version may advance or demand disappear without completed publication.
      expect(await state()).toMatchObject({
        schemaVersion: outage ? 0 : LOOP_SEED_SCHEMA_VERSION,
        catalogVersion: outage ? 0 : FORGE_SEED_CATALOG_VERSION,
        retryAfter: null,
      });
      expect(await ciVersion()).toBe(outage ? 2 : 5);
      expect(await demandIds()).toEqual(outage ? outstanding : []);
      expect((await installationRow()).healthError).toBe(outage ? GITHUB_APP_SYNC_FAILED : null);
      expect(
        await syncInstallation(db, { installationId: 42, trigger: "refresh", github: github.deps }),
      ).toMatchObject({ kind: "synced" });
      expect((await installationRow()).coverage).toEqual(installation.coverage);
      expect((await installationRow()).healthError).toBeNull();
      // The healthy unchanged refresh enqueues nothing: existing recovery work must suffice.
      expect(await demandIds()).toEqual(outage ? outstanding : []);
      expect(await reconcileIntegrationLoopSeeds(db, { maxMs: 60_000 })).toEqual({
        attempted: outage ? 1 : 0,
        failed: 0,
      });
      expect(await ciVersion()).toBe(5);
      expect(await state()).toMatchObject({
        schemaVersion: LOOP_SEED_SCHEMA_VERSION,
        catalogVersion: FORGE_SEED_CATALOG_VERSION,
        retryAfter: null,
      });
      expect(await demandIds()).toEqual([]);
      expect(await reconcileIntegrationLoopSeeds(db)).toEqual({ attempted: 0, failed: 0 });
    },
  );

  it.each(["repository removal", "permission change"] as const)(
    "seed semantics: real webhook coverage rechecks stay clean until a %s",
    async (change) => {
      let issuesPermission: "read" | "write" = "write";
      github.setIntercept((request) =>
        request.path === "/app/installations/42" && request.method === "GET"
          ? new Response(
              JSON.stringify({
                id: 42,
                account: { login: "acme", type: "Organization" },
                target_type: "Organization",
                repository_selection: "all",
                suspended_at: null,
                permissions: {
                  metadata: "read",
                  contents: "read",
                  issues: issuesPermission,
                  pull_requests: "write",
                },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            )
          : undefined,
      );
      await syncInstallation(db, { installationId: 42, trigger: "refresh", github: github.deps });
      const first = await commandProject();
      const second = await commandProject(
        await project({ repoUrl: "https://github.com/acme/web", forgeRepoId: "8" }),
      );
      const pending = async () =>
        (
          await db
            .selectDistinct({ projectId: integrationLoopSeedDemands.projectId })
            .from(integrationLoopSeedDemands)
        )
          .map((row) => row.projectId)
          .sort();
      expect(await db.select().from(integrationLoopSeedStates)).toHaveLength(2);
      expect(await pending()).toEqual([]);
      const recheck = async () => {
        const response = await deliver(
          sign({
            action: "edited",
            installation: { id: 42 },
            repository: { id: A.id, full_name: A.fullName },
          }),
          { event: "repository" },
        );
        expect(response.status).toBe(200);
        expect(await isPending()).toBe(true);
        expect(await runReconcileJob()).toEqual(["42"]);
        expect(await isPending()).toBe(false);
      };
      for (let refresh = 0; refresh < 2; refresh++) {
        github.installations.get(42)?.repos.reverse();
        await recheck();
        expect(await pending()).toEqual([]);
      }
      if (change === "repository removal") {
        const installation = github.installations.get(42);
        if (!installation) throw new Error("missing installation");
        installation.repos = [A];
      } else issuesPermission = "read";
      await recheck();
      expect(await pending()).toEqual(
        (change === "repository removal"
          ? [second.target.id]
          : [first.target.id, second.target.id]
        ).sort(),
      );
    },
  );

  function issueCommand(body: string, commentId = 100, issueNumber = 42) {
    return {
      ...forgeGithubComment(body),
      action: "created",
      issue: { number: issueNumber, title: "Repair test", body: "Issue context" },
      comment: {
        id: commentId,
        body,
        updated_at: "2026-10-20T10:00:00.000Z",
        user: { id: 1, login: "alice", type: "User" },
      },
    };
  }

  async function admitSignedComment(payload: object, id: string) {
    expect((await routeDeliver(sign(payload), { event: "issue_comment", id })).status).toBe(200);
    const [admitted] = await db
      .select()
      .from(integrationInboxDeliveries)
      .where(eq(integrationInboxDeliveries.status, "pending"));
    if (!admitted) throw new Error("Missing signed comment delivery");
    return admitted;
  }

  async function settleSignedComment(id: string) {
    await processIntegrationDelivery(db, id);
    const [settled] = await db
      .select()
      .from(integrationInboxDeliveries)
      .where(eq(integrationInboxDeliveries.id, id));
    if (!settled) throw new Error("Missing settled comment delivery");
    return settled;
  }

  async function reconnectCommandProject(projectId: string) {
    const current = await currentForgeConnection(db, projectId);
    const saved = current?.project.forgeAutomation;
    if (!current?.repositoryId || !saved?.runtimeId) throw new Error("Missing saved activation");
    await connectForgeAutomation(
      db,
      {
        projectId,
        connectionKey: current.connectionKey,
        host: current.host,
        repositoryId: current.repositoryId,
        runtimeId: saved.runtimeId,
        implementWorkflowId: saved.implementWorkflowId,
        converseWorkflowId: saved.converseWorkflowId,
        runAsUserId: saved.runAsUserId,
      },
      userId,
    );
  }

  it.each(["edited", "deleted"] as const)(
    "an admitted original owns mutation selection before its identity hold is installed: %s",
    async (action) => {
      const first = await commandProject();
      const other = await commandProject();
      await db.delete(credentialAccounts).where(eq(credentialAccounts.providerId, "github"));
      const original = await admitSignedComment(
        issueCommand(`@unc ${first.fixture.projectSlug} fix original held content`, 999),
        "unprocessed-original",
      );
      const mutation = issueCommand(
        `@unc ${other.fixture.projectSlug} fix replacement content`,
        999,
      );
      mutation.action = action;
      mutation.comment.updated_at = "2026-10-20T10:03:00.000Z";
      await routeDeliver(sign(mutation), { event: "issue_comment", id: "unprocessed-mutation" });
      const admitted = (await db.select().from(integrationInboxDeliveries)).find(
        (row) => row.id !== original.id,
      );
      if (!admitted) throw new Error("Missing mutation");
      expect(admitted.createProjectId).toBe(first.target.id);
      expect(await settleSignedComment(original.id)).toMatchObject({ status: "awaiting_identity" });
      expect(await settleSignedComment(admitted.id)).toMatchObject({
        decision: action === "deleted" ? "ignored" : "followup",
        reason: action === "deleted" ? "deleted_before_identity" : "edited",
        destinationProjectId: first.target.id,
      });
    },
  );

  it("a delayed mutation follows the original that becomes selected after its admission", async () => {
    const first = await commandProject();
    const other = await commandProject();
    const mutation = issueCommand(`@unc ${other.fixture.projectSlug} fix replacement content`, 999);
    mutation.action = "edited";
    mutation.comment.updated_at = "2026-10-20T10:03:00.000Z";
    const admitted = await admitSignedComment(mutation, "delayed-origin-mutation");
    expect(admitted.createProjectId).toBe(other.target.id);
    await db.delete(credentialAccounts).where(eq(credentialAccounts.providerId, "github"));
    await routeDeliver(
      sign(issueCommand(`@unc ${first.fixture.projectSlug} fix original held content`, 999)),
      { event: "issue_comment", id: "delayed-origin-original" },
    );
    const original = (await db.select().from(integrationInboxDeliveries)).find(
      (row) => row.id !== admitted.id,
    );
    if (!original) throw new Error("Missing original");
    expect(await settleSignedComment(original.id)).toMatchObject({ status: "awaiting_identity" });
    expect(await settleSignedComment(admitted.id)).toMatchObject({
      decision: "followup",
      reason: "edited",
      createProjectId: first.target.id,
      destinationProjectId: first.target.id,
    });
    const [slot] = await db.select().from(integrationSubjects);
    expect(slot?.winningContent?.stagingAuthority).toMatchObject({ projectId: first.target.id });
  });

  it.each(
    (["edited", "deleted"] as const).flatMap((action) =>
      [false, true].map((moved) => ({ action, moved })),
    ),
  )(
    "held mutations follow origin despite replacement designation: $action, moved=$moved",
    async ({ action, moved }) => {
      const first = await commandProject();
      const other = await commandProject();
      await db.delete(credentialAccounts).where(eq(credentialAccounts.providerId, "github"));
      const original = await admitSignedComment(
        issueCommand(`@unc ${first.fixture.projectSlug} fix original held content`, 999),
        "held-origin",
      );
      expect(await settleSignedComment(original.id)).toMatchObject({
        status: "awaiting_identity",
        createProjectId: first.target.id,
      });
      const reader = appRouter.createCaller(await createTRPCContext(authHeaders));
      if (moved)
        await reader.project.update({
          id: first.target.id,
          repoUrl: "https://github.com/acme/web",
        });
      const mutation = issueCommand(
        `@unc ${other.fixture.projectSlug} fix replacement content`,
        999,
      );
      mutation.action = action;
      mutation.comment.updated_at = "2026-10-20T10:03:00.000Z";
      const admitted = await admitSignedComment(mutation, "held-mutation");
      expect(admitted.createProjectId).toBe(first.target.id);
      expect(
        admitted.candidates.every((candidate) => candidate.projectId === first.target.id),
      ).toBe(true);
      const beforeOutbound = await db.select().from(integrationOutbox);
      const beforeTasks = await db.select().from(tasks);
      const settled = await settleSignedComment(admitted.id);
      expect(settled).toMatchObject({
        decision: action === "deleted" || moved ? "ignored" : "followup",
        reason:
          action === "deleted"
            ? "deleted_before_identity"
            : moved
              ? "forge_automation_not_configured"
              : "edited",
        createProjectId: first.target.id,
        destinationProjectId: first.target.id,
        taskId: null,
      });
      expect(await db.select().from(tasks)).toEqual(beforeTasks);
      expect(await db.select().from(taskInputMailbox)).toEqual([]);
      expect(await db.select().from(pendingAgentInputs)).toEqual([]);
      expect(await db.select().from(integrationOutbox)).toEqual(beforeOutbound);
      const originFeed = await reader.loop.listProjectForgeEvents({
        projectId: first.target.id,
      });
      const otherFeed = await reader.loop.listProjectForgeEvents({
        projectId: other.target.id,
      });
      expect(originFeed.events).toContainEqual(expect.objectContaining({ id: admitted.id }));
      expect(otherFeed.events).not.toContainEqual(expect.objectContaining({ id: admitted.id }));
      const [slot] = await db.select().from(integrationSubjects);
      expect(slot?.tombstone).toBe(action === "deleted");
      if (action === "deleted") {
        const [retired] = await db
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.id, original.id));
        expect(retired).toMatchObject({
          status: "settled",
          decision: "ignored",
          reason: "deleted_before_identity",
          identityHoldActive: false,
          taskId: null,
        });
      } else if (moved) {
        expect(slot?.winningContent?.text ?? "").not.toContain("replacement content");
      } else {
        expect(slot?.winningContent?.stagingAuthority).toMatchObject({
          projectId: first.target.id,
        });
      }
      if (moved) {
        await reader.project.update({
          id: first.target.id,
          repoUrl: "https://github.com/acme/api",
        });
        await reconnectCommandProject(first.target.id);
      }
      await db.insert(credentialAccounts).values({
        id: ulid(),
        userId,
        providerId: "github",
        accountId: "1",
      });
      const [source] = await db
        .select()
        .from(integrationInbox)
        .where(eq(integrationInbox.id, original.inboxId));
      if (!source) throw new Error("Missing held original");
      await resumeIdentityHolds(db, source, "1");
      const [resumed] = await db
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.id, original.id));
      if (action === "deleted") {
        expect(resumed).toMatchObject({
          decision: "ignored",
          reason: "deleted_before_identity",
          taskId: null,
        });
        expect(await db.select().from(tasks)).toEqual(beforeTasks);
        const afterRetirement = issueCommand(
          `@unc ${other.fixture.projectSlug} fix resurrection attempt`,
          999,
        );
        afterRetirement.action = "edited";
        afterRetirement.comment.updated_at = "2026-10-20T10:04:00.000Z";
        const laterEdit = await admitSignedComment(afterRetirement, "retired-original-edit");
        expect(await settleSignedComment(laterEdit.id)).toMatchObject({
          decision: "ignored",
          reason: "deleted_before_identity",
          destinationProjectId: first.target.id,
        });
        expect(await db.select().from(tasks)).toEqual(beforeTasks);
        expect((await db.select().from(integrationSubjects))[0]?.tombstone).toBe(true);
      } else {
        expect(resumed).toMatchObject({
          decision: "created",
          destinationProjectId: first.target.id,
        });
        const [task] = await db
          .select()
          .from(tasks)
          .where(eq(tasks.id, resumed?.taskId ?? ""));
        expect(task?.content).toContain(moved ? "original held content" : "replacement content");
        expect(task?.projectId).toBe(first.target.id);
      }
      expect(
        (await db.select().from(tasks)).filter((task) => task.projectId === other.target.id),
      ).toEqual(beforeTasks.filter((task) => task.projectId === other.target.id));
    },
  );

  it.each(
    (["edited", "deleted"] as const).flatMap((action) =>
      [false, true].map((moved) => ({ action, moved })),
    ),
  )("staged mutations retain their origin: $action, moved=$moved", async ({ action, moved }) => {
    const first = await commandProject();
    const other = await commandProject();
    const early = issueCommand(`@unc ${first.fixture.projectSlug} fix staged A content`, 999);
    early.action = "edited";
    early.comment.updated_at = "2026-10-20T10:02:00.000Z";
    const firstEdit = await admitSignedComment(early, "first-staged-edit");
    expect(await settleSignedComment(firstEdit.id)).toMatchObject({
      decision: "followup",
      reason: "staged_awaiting_original",
    });
    const reader = appRouter.createCaller(await createTRPCContext(authHeaders));
    if (moved)
      await reader.project.update({ id: first.target.id, repoUrl: "https://github.com/acme/web" });
    const mutation = issueCommand(
      `@unc ${other.fixture.projectSlug} fix replacement B content`,
      999,
    );
    mutation.action = action;
    mutation.comment.updated_at = "2026-10-20T10:03:00.000Z";
    const admitted = await admitSignedComment(mutation, "next-staged-mutation");
    expect(admitted.createProjectId).toBe(first.target.id);
    expect(await settleSignedComment(admitted.id)).toMatchObject({
      decision: moved ? "ignored" : "followup",
      reason: moved ? "forge_automation_not_configured" : "staged_awaiting_original",
      destinationProjectId: first.target.id,
    });
    const [slot] = await db.select().from(integrationSubjects);
    expect(slot?.winningContent?.stagingAuthority).toMatchObject({ projectId: first.target.id });
    expect(slot?.tombstone).toBe(!moved && action === "deleted");
    if (moved) expect(slot?.winningContent?.text).toContain("staged A content");
    expect(
      (await reader.loop.listProjectForgeEvents({ projectId: other.target.id })).events,
    ).not.toContainEqual(expect.objectContaining({ id: admitted.id }));
  });

  it.each(
    (["edited", "deleted"] as const).flatMap((action) =>
      [false, true].map((reconnectDuringLookup) => ({ action, reconnectDuringLookup })),
    ),
  )(
    "unknown mutation rechecks a repository change during permission lookup: $action, reconnect=$reconnectDuringLookup",
    async ({ action, reconnectDuringLookup }) => {
      const { target, fixture } = await commandProject();
      const reader = appRouter.createCaller(await createTRPCContext(authHeaders));
      const mutation = issueCommand(`@unc ${fixture.projectSlug} fix stale injected edit`, 999);
      mutation.action = action;
      mutation.comment.updated_at = "2026-10-20T10:03:00.000Z";
      const admitted = await admitSignedComment(mutation, "in-flight-edit");
      const beforeOutbound = await db.select().from(integrationOutbox);
      let changed = false;
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        const result = await backend.send(...args);
        const command = args[1];
        if (
          !changed &&
          command.type === "ProviderOp" &&
          command.op.type === "getCollaboratorPermission"
        ) {
          changed = true;
          await reader.project.update({ id: target.id, repoUrl: "https://github.com/acme/web" });
          if (reconnectDuringLookup) {
            await reader.project.update({ id: target.id, repoUrl: "https://github.com/acme/api" });
            await reconnectCommandProject(target.id);
          }
        }
        return result;
      });
      expect(await settleSignedComment(admitted.id)).toMatchObject({
        decision: "ignored",
        reason: "forge_automation_not_configured",
      });
      expect(changed).toBe(true);
      expect(await db.select().from(integrationSubjects)).toEqual([]);
      expect(await db.select().from(taskInputMailbox)).toEqual([]);
      expect(await db.select().from(pendingAgentInputs)).toEqual([]);
      expect(await db.select().from(integrationOutbox)).toEqual(beforeOutbound);
      vi.mocked(sendRuntimeCommand).mockImplementation(backend.send);
      await reader.project.update({ id: target.id, repoUrl: "https://github.com/acme/api" });
      await reconnectCommandProject(target.id);
      const late = await admitSignedComment(
        issueCommand(`@unc ${fixture.projectSlug} fix original content`, 999),
        "in-flight-late-original",
      );
      const settled = await settleSignedComment(late.id);
      expect(settled).toMatchObject({ decision: "created", destinationProjectId: target.id });
      const [task] = await db
        .select()
        .from(tasks)
        .where(eq(tasks.id, settled.taskId ?? ""));
      expect(task?.content).toContain("original content");
      expect(task?.content).not.toContain("stale injected edit");
    },
  );

  it.each(["edited", "deleted"] as const)(
    "unknown mutation cannot stage a rejected explicit project through another activation: %s",
    async (action) => {
      const first = await commandProject();
      const other = await commandProject();
      const reader = appRouter.createCaller(await createTRPCContext(authHeaders));
      await reader.project.update({ id: first.target.id, repoUrl: "https://github.com/acme/web" });
      const mutation = issueCommand(`@unc ${first.fixture.projectSlug} fix stale A edit`, 999);
      mutation.action = action;
      mutation.comment.updated_at = "2026-10-20T10:03:00.000Z";
      const admitted = await admitSignedComment(mutation, "stale-project-edit");
      expect(admitted.createProjectId).toBeNull();
      expect(admitted.routingTrace).toContainEqual({
        step: "project_selection",
        reason: "invalid_project",
      });
      expect(await settleSignedComment(admitted.id)).toMatchObject({
        decision: "ignored",
        reason: "forge_automation_not_configured",
      });
      expect(await db.select().from(integrationSubjects)).toEqual([]);
      const late = await admitSignedComment(
        issueCommand(`@unc ${other.fixture.projectSlug} fix original content`, 999),
        "other-project-original",
      );
      const settled = await settleSignedComment(late.id);
      expect(settled).toMatchObject({ decision: "created", destinationProjectId: other.target.id });
      const [task] = await db
        .select()
        .from(tasks)
        .where(eq(tasks.id, settled.taskId ?? ""));
      expect(task?.content).toContain("original content");
      expect(task?.content).not.toContain("stale A edit");
    },
  );

  it.each(
    (["edited", "deleted"] as const).flatMap((action) =>
      (["reconnect", "other destination", "unmarked"] as const).map((change) => ({
        action,
        change,
      })),
    ),
  )(
    "staged Forge mutation authority is discarded after $change: $action",
    async ({ action, change }) => {
      const first = await commandProject();
      const other = change === "other destination" ? await commandProject() : first;
      const reader = appRouter.createCaller(await createTRPCContext(authHeaders));
      const beforeTasks = await db.select().from(tasks);
      const mutation = issueCommand(
        `@unc ${first.fixture.projectSlug} fix obsolete staged edit`,
        999,
      );
      mutation.action = action;
      mutation.comment.updated_at = "2026-10-20T10:03:00.000Z";
      const admitted = await admitSignedComment(mutation, "epoch-staged-edit");
      expect(await settleSignedComment(admitted.id)).toMatchObject({
        decision: "followup",
        reason: "staged_awaiting_original",
      });
      const [staged] = await db.select().from(integrationSubjects);
      const saved = await currentForgeConnection(db, first.target.id);
      expect(staged?.winningContent?.stagingAuthority).toEqual({
        projectId: first.target.id,
        activationEpoch: saved?.project.forgeAutomationEpoch,
      });
      if (change === "reconnect") {
        await reader.project.update({
          id: first.target.id,
          repoUrl: "https://github.com/acme/web",
        });
        await reader.project.update({
          id: first.target.id,
          repoUrl: "https://github.com/acme/api",
        });
        await reconnectCommandProject(first.target.id);
        expect(
          (await currentForgeConnection(db, first.target.id))?.project.forgeAutomationEpoch,
        ).not.toBe(saved?.project.forgeAutomationEpoch);
      } else if (change === "unmarked") {
        await db.update(integrationSubjects).set({
          winningContent: sql`${integrationSubjects.winningContent} - 'stagingAuthority'`,
        });
      }
      const late = await admitSignedComment(
        issueCommand(`@unc ${other.fixture.projectSlug} fix original content`, 999),
        "epoch-late-original",
      );
      const settled = await settleSignedComment(late.id);
      expect(settled).toMatchObject({ decision: "created", destinationProjectId: other.target.id });
      const [task] = await db
        .select()
        .from(tasks)
        .where(eq(tasks.id, settled.taskId ?? ""));
      expect(task?.content).toContain("original content");
      expect(task?.content).not.toContain("obsolete staged edit");
      expect(await db.select().from(tasks)).toHaveLength(beforeTasks.length + 1);
      const [subject] = await db.select().from(integrationSubjects);
      expect(subject).toMatchObject({ taskId: settled.taskId, tombstone: false });
      expect(subject?.winningContent?.stagingAuthority).toBeUndefined();
    },
  );

  it.each(["edited", "deleted"] as const)(
    "prepared staged mutation rechecks epoch after its sender lookup: %s",
    async (action) => {
      const { target, fixture } = await commandProject();
      const mutation = issueCommand(`@unc ${fixture.projectSlug} fix obsolete prepared edit`, 999);
      mutation.action = action;
      mutation.comment.updated_at = "2026-10-20T10:03:00.000Z";
      const admitted = await admitSignedComment(mutation, "prepared-staged-edit");
      expect(await settleSignedComment(admitted.id)).toMatchObject({
        reason: "staged_awaiting_original",
      });
      let lookups = 0;
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        const result = await backend.send(...args);
        const command = args[1];
        if (command.type === "ProviderOp" && command.op.type === "getCollaboratorPermission") {
          lookups += 1;
          if (lookups === 2) await reconnectCommandProject(target.id);
        }
        return result;
      });
      const late = await admitSignedComment(
        issueCommand(`@unc ${fixture.projectSlug} fix original content`, 999),
        "prepared-late-original",
      );
      const settled = await settleSignedComment(late.id);
      expect(lookups).toBeGreaterThanOrEqual(2);
      expect(settled).toMatchObject({ decision: "created", destinationProjectId: target.id });
      const [task] = await db
        .select()
        .from(tasks)
        .where(eq(tasks.id, settled.taskId ?? ""));
      expect(task?.content).toContain("original content");
      expect(task?.content).not.toContain("obsolete prepared edit");
    },
  );

  it.each(
    (["edited", "deleted"] as const).flatMap((action) =>
      [false, true].flatMap((delayed) =>
        [false, true].map((explicit) => ({ action, delayed, explicit })),
      ),
    ),
  )(
    "unknown mutation activation: $action, delayed=$delayed, explicit=$explicit",
    async ({ action, delayed, explicit }) => {
      const { target: connected } = await commandProject();
      const selected = await project();
      const selectedFixture = fixtures.get(selected.id);
      if (!selectedFixture) throw new Error("Missing selected project fixture");
      if (delayed) await commandProject(selected);
      const savedActivation = (await currentForgeConnection(db, selected.id))?.project
        .forgeAutomation;
      const reader = appRouter.createCaller(await createTRPCContext(authHeaders));
      const current = await currentForgeConnection(db, connected.id);
      if (!current) throw new Error("Missing shared connection");
      await reader.loop.setConnectionDefaultProject({
        projectId: explicit ? connected.id : selected.id,
        provider: "github",
        connectionKey: current.connectionKey,
      });
      const original = issueCommand(`@unc ${selectedFixture.projectSlug} fix original text`, 999);
      const mutation = issueCommand(
        explicit
          ? `@unc ${selectedFixture.projectSlug} fix early edited text`
          : "An early edit without a recorded subject",
        999,
      );
      mutation.action = action;
      mutation.comment.updated_at = "2026-10-20T10:03:00.000Z";
      const before = {
        subjects: await db.select().from(integrationSubjects),
        tasks: await db.select().from(tasks),
        mailbox: await db.select().from(taskInputMailbox),
        pending: await db.select().from(pendingAgentInputs),
        outbound: await db.select().from(integrationOutbox),
      };
      const admitted = await admitSignedComment(mutation, "unknown-mutation");
      expect(admitted.createProjectId).toBe(selected.id);
      if (!delayed) expect(admitted.candidates).toEqual([]);
      if (delayed)
        await db
          .update(projects)
          .set({ forgeAutomation: null })
          .where(eq(projects.id, selected.id));
      expect(await settleSignedComment(admitted.id)).toMatchObject({
        status: "settled",
        decision: "ignored",
        reason: "forge_automation_not_configured",
        taskId: null,
        appliedRevision: null,
        canonicalDeliveryId: null,
        identityHoldActive: false,
        preparedOccurrence: null,
      });
      expect(await db.select().from(integrationSubjects)).toEqual(before.subjects);
      expect(await db.select().from(tasks)).toEqual(before.tasks);
      expect(await db.select().from(taskInputMailbox)).toEqual(before.mailbox);
      expect(await db.select().from(pendingAgentInputs)).toEqual(before.pending);
      expect(await db.select().from(integrationOutbox)).toEqual(before.outbound);

      // Connecting later cannot revive a rejected edit or tombstone.
      if (savedActivation?.runtimeId)
        await connectForgeAutomation(
          db,
          {
            projectId: selected.id,
            connectionKey: savedActivation.connectionKey,
            host: savedActivation.host,
            repositoryId: savedActivation.repositoryId,
            runtimeId: savedActivation.runtimeId,
            implementWorkflowId: savedActivation.implementWorkflowId,
            converseWorkflowId: savedActivation.converseWorkflowId,
            runAsUserId: savedActivation.runAsUserId,
          },
          userId,
        );
      else await commandProject(selected);
      const late = await admitSignedComment(original, "unknown-late-original");
      const created = await settleSignedComment(late.id);
      expect(created).toMatchObject({ decision: "created", destinationProjectId: selected.id });
      const [task] = await db
        .select()
        .from(tasks)
        .where(eq(tasks.id, created.taskId ?? ""));
      expect(task?.content).toContain("original text");
      expect(task?.content).not.toContain("early edited text");
      const [subject] = await db.select().from(integrationSubjects);
      expect(subject).toMatchObject({ taskId: created.taskId, tombstone: false });
    },
  );

  it.each(
    (["edited", "deleted"] as const).flatMap((action) =>
      [false, true].map((explicit) => ({ action, explicit })),
    ),
  )(
    "unknown mutation after sole selected repository changes: $action, explicit=$explicit",
    async ({ action, explicit }) => {
      const { target, fixture } = await commandProject();
      const reader = appRouter.createCaller(await createTRPCContext(authHeaders));
      const mutation = issueCommand(
        explicit
          ? `@unc ${fixture.projectSlug} fix early edited text`
          : "An early edit without a recorded subject",
        999,
      );
      mutation.action = action;
      mutation.comment.updated_at = "2026-10-20T10:03:00.000Z";
      const admitted = await admitSignedComment(mutation, "unknown-before-repository-change");
      expect(admitted.createProjectId).toBe(target.id);
      await reader.project.update({ id: target.id, repoUrl: "https://github.com/acme/web" });
      expect(await reader.project.forgeAutomation({ projectId: target.id })).toMatchObject({
        status: { state: "stale" },
      });
      const before = {
        subjects: await db.select().from(integrationSubjects),
        tasks: await db.select().from(tasks),
        mailbox: await db.select().from(taskInputMailbox),
        pending: await db.select().from(pendingAgentInputs),
        outbound: await db.select().from(integrationOutbox),
      };
      expect(await settleSignedComment(admitted.id)).toMatchObject({
        status: "settled",
        decision: "ignored",
        reason: "forge_automation_not_configured",
        taskId: null,
        appliedRevision: null,
        canonicalDeliveryId: null,
        identityHoldActive: false,
        preparedOccurrence: null,
      });
      expect(await db.select().from(integrationSubjects)).toEqual(before.subjects);
      expect(await db.select().from(tasks)).toEqual(before.tasks);
      expect(await db.select().from(taskInputMailbox)).toEqual(before.mailbox);
      expect(await db.select().from(pendingAgentInputs)).toEqual(before.pending);
      expect(await db.select().from(integrationOutbox)).toEqual(before.outbound);
    },
  );

  it.each(
    (["edited", "deleted"] as const).flatMap((action) =>
      [false, true].map((activationLost) => ({ action, activationLost })),
    ),
  )(
    "configured unknown mutation: $action, activation lost before original=$activationLost",
    async ({ action, activationLost }) => {
      const { target, fixture } = await commandProject();
      const other = await project();
      const reader = appRouter.createCaller(await createTRPCContext(authHeaders));
      const current = await currentForgeConnection(db, target.id);
      if (!current) throw new Error("Missing shared connection");
      await reader.loop.setConnectionDefaultProject({
        projectId: other.id,
        provider: "github",
        connectionKey: current.connectionKey,
      });
      const beforeTasks = await db.select().from(tasks);
      const beforeOutbound = await db.select().from(integrationOutbox);
      const original = issueCommand(`@unc ${fixture.projectSlug} fix original text`, 999);
      const mutation = issueCommand(`@unc ${fixture.projectSlug} fix winning edited text`, 999);
      mutation.action = action;
      mutation.comment.updated_at = "2026-10-20T10:03:00.000Z";
      const admitted = await admitSignedComment(mutation, "configured-unknown");
      expect(admitted.createProjectId).toBe(target.id);
      expect(await settleSignedComment(admitted.id)).toMatchObject({
        decision: "followup",
        reason: "staged_awaiting_original",
        taskId: null,
      });
      const [staged] = await db.select().from(integrationSubjects);
      expect(staged).toMatchObject({
        handoff: "awaiting_original",
        canonicalDeliveryId: null,
        taskId: null,
        tombstone: action === "deleted",
        winningContent: { text: mutation.comment.body },
      });
      expect(await db.select().from(tasks)).toEqual(beforeTasks);
      expect(await db.select().from(taskInputMailbox)).toEqual([]);
      expect(await db.select().from(pendingAgentInputs)).toEqual([]);
      expect(await db.select().from(integrationOutbox)).toEqual(beforeOutbound);

      const late = await admitSignedComment(original, "configured-late-original");
      if (activationLost) {
        // Another connected project cannot authorize this delayed original either.
        await commandProject(other);
        await db.update(projects).set({ forgeAutomation: null }).where(eq(projects.id, target.id));
      }
      const settled = await settleSignedComment(late.id);
      if (activationLost || action === "deleted") {
        expect(settled).toMatchObject({
          decision: "ignored",
          reason: activationLost ? "forge_automation_not_configured" : "tombstoned",
          taskId: null,
        });
        expect(await db.select().from(tasks)).toEqual(beforeTasks);
        expect(await db.select().from(taskInputMailbox)).toEqual([]);
        expect(await db.select().from(pendingAgentInputs)).toEqual([]);
        expect(await db.select().from(integrationOutbox)).toEqual(beforeOutbound);
        if (activationLost) expect(await db.select().from(integrationSubjects)).toEqual([staged]);
      } else {
        expect(settled).toMatchObject({ decision: "created", destinationProjectId: target.id });
        const [task] = await db
          .select()
          .from(tasks)
          .where(eq(tasks.id, settled.taskId ?? ""));
        expect(task?.content).toContain("winning edited text");
        expect(task?.content).not.toContain("original text");
        const [subject] = await db.select().from(integrationSubjects);
        expect(subject).toMatchObject({
          taskId: settled.taskId,
          canonicalDeliveryId: late.id,
          winningRevision: staged?.winningRevision,
          winningContent: { text: mutation.comment.body },
        });
        expect(await db.select().from(tasks)).toHaveLength(beforeTasks.length + 1);
      }
      const after = {
        subjects: await db.select().from(integrationSubjects),
        tasks: await db.select().from(tasks),
        mailbox: await db.select().from(taskInputMailbox),
        pending: await db.select().from(pendingAgentInputs),
        outbound: await db.select().from(integrationOutbox),
      };
      await settleSignedComment(late.id);
      expect(await db.select().from(integrationSubjects)).toEqual(after.subjects);
      expect(await db.select().from(tasks)).toEqual(after.tasks);
      expect(await db.select().from(taskInputMailbox)).toEqual(after.mailbox);
      expect(await db.select().from(pendingAgentInputs)).toEqual(after.pending);
      expect(await db.select().from(integrationOutbox)).toEqual(after.outbound);
    },
  );

  it.each([
    { configuredDefault: true, staleOwner: false },
    { configuredDefault: false, staleOwner: false },
    { configuredDefault: true, staleOwner: true },
  ])(
    "canonical mutation owner: default configured=$configuredDefault, stale owner=$staleOwner",
    async ({ configuredDefault, staleOwner }) => {
      const { target, fixture } = await commandProject();
      const other = await project();
      const otherFixture = fixtures.get(other.id);
      if (!otherFixture) throw new Error("Missing default project fixture");
      if (configuredDefault) await commandProject(other);
      const reader = appRouter.createCaller(await createTRPCContext(authHeaders));
      const current = await currentForgeConnection(db, target.id);
      if (!current) throw new Error("Missing shared connection");
      await reader.loop.setConnectionDefaultProject({
        projectId: other.id,
        provider: "github",
        connectionKey: current.connectionKey,
      });
      async function processSigned(payload: object, id: string) {
        expect((await routeDeliver(sign(payload), { event: "issue_comment", id })).status).toBe(
          200,
        );
        const [admitted] = await db
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.status, "pending"));
        if (!admitted) throw new Error("Missing signed comment delivery");
        await processIntegrationDelivery(db, admitted.id);
        const [settled] = await db
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.id, admitted.id));
        if (!settled) throw new Error("Missing settled comment delivery");
        return settled;
      }
      const created = await processSigned(
        issueCommand(`@unc ${fixture.projectSlug} fix tests`),
        "mutation-original",
      );
      expect(created, JSON.stringify(created.routingTrace)).toMatchObject({
        decision: "created",
        destinationProjectId: target.id,
      });
      // Keep provider permission reads live while holding task input before physical send.
      const dispatch = vi.mocked(sendRuntimeCommand).getMockImplementation();
      if (!dispatch) throw new Error("Missing runtime command implementation");
      vi.mocked(sendRuntimeCommand).mockImplementation((...args) => {
        if (args[1].type === "SendInput")
          throw new CommandNotDispatchedError("Hold mutable follow-up");
        return dispatch(...args);
      });
      const followed = await processSigned(
        issueCommand("The original follow-up", 101),
        "mutation-reply",
      );
      expect(followed).toMatchObject({
        decision: "followup",
        taskId: created.taskId,
        destinationProjectId: target.id,
      });
      const [originalInput] = (await db.select().from(pendingAgentInputs)).filter(
        (row) => row.integrationDeliveryId === followed.id,
      );
      if (!originalInput) throw new Error("Missing original live follow-up input");
      expect(originalInput).toMatchObject({
        taskId: created.taskId,
        integrationDeliveryId: followed.id,
      });
      expect(originalInput.payload).toContain("The original follow-up");
      if (staleOwner) {
        await reader.project.update({ id: target.id, repoUrl: "https://github.com/acme/web" });
        expect(await reader.project.forgeAutomation({ projectId: target.id })).toMatchObject({
          status: { state: "stale" },
        });
      }
      const edited = issueCommand(
        `@unc ${otherFixture.projectSlug} implement the corrected follow-up`,
        101,
      );
      edited.action = "edited";
      edited.comment.updated_at = "2026-10-20T10:01:00.000Z";
      const edit = await processSigned(edited, "mutation-edit");
      expect(edit.candidates).toEqual([]);
      expect(edit).toMatchObject(
        staleOwner
          ? {
              decision: "ignored",
              reason: "forge_automation_not_configured",
              taskId: null,
            }
          : {
              decision: "followup",
              reason: "edited",
              taskId: created.taskId,
              destinationProjectId: target.id,
            },
      );
      const replacements = (await db.select().from(pendingAgentInputs)).filter(
        (row) => row.taskId === created.taskId && row.kind === "integration_delivery",
      );
      expect(replacements).toHaveLength(1);
      const [replacement] = replacements;
      expect(replacement).toMatchObject({
        taskId: created.taskId,
        integrationDeliveryId: staleOwner ? followed.id : edit.id,
      });
      if (staleOwner) expect(replacement?.id).toBe(originalInput.id);
      else expect(replacement?.id).not.toBe(originalInput.id);
      expect(replacement?.payload).toContain(
        staleOwner ? "The original follow-up" : "the corrected follow-up",
      );
      if (!staleOwner) expect(replacement?.payload).not.toContain("The original follow-up");
      const deleted = issueCommand(edited.comment.body, 101);
      deleted.action = "deleted";
      deleted.comment.updated_at = "2026-10-20T10:02:00.000Z";
      expect(await processSigned(deleted, "mutation-delete")).toMatchObject(
        staleOwner
          ? {
              decision: "ignored",
              reason: "forge_automation_not_configured",
              taskId: null,
            }
          : {
              decision: "followup",
              reason: "deleted",
              taskId: created.taskId,
              destinationProjectId: target.id,
            },
      );
      expect(
        (await db.select().from(pendingAgentInputs)).filter(
          (row) => row.taskId === created.taskId && row.kind === "integration_delivery",
        ),
      ).toEqual(staleOwner ? [originalInput] : []);
      if (!configuredDefault) {
        const outbound = await db.select().from(integrationOutbox);
        const pendingBeforeIgnored = await db.select().from(pendingAgentInputs);
        const unknown = issueCommand("An edit without a recorded subject", 999);
        unknown.action = "edited";
        unknown.comment.updated_at = "2026-10-20T10:03:00.000Z";
        for (const [payload, id] of [
          [unknown, "mutation-unknown"],
          [
            issueCommand(`@unc ${otherFixture.projectSlug} implement fresh B work`, 102, 99),
            "mutation-fresh-b",
          ],
        ] as const)
          expect(await processSigned(payload, id)).toMatchObject({
            decision: "ignored",
            reason: "forge_automation_not_configured",
            taskId: null,
          });
        expect(await db.select().from(taskInputMailbox)).toEqual([]);
        expect(await db.select().from(pendingAgentInputs)).toEqual(pendingBeforeIgnored);
        expect(await db.select().from(integrationOutbox)).toEqual(outbound);
        expect(
          await db.select().from(projectLoops).where(eq(projectLoops.projectId, other.id)),
        ).toEqual([]);
        const [defaultProject] = await db.select().from(projects).where(eq(projects.id, other.id));
        expect(defaultProject?.forgeAutomation).toBeNull();
      }
      expect(await db.select().from(tasks)).toHaveLength(3);
    },
  );

  it.each([
    { kind: "deployment", unconfiguredDefault: false, owner: "configured", enabled: true },
    { kind: "deployment", unconfiguredDefault: true, owner: "configured", enabled: true },
    { kind: "deployment", unconfiguredDefault: true, owner: "unknown", enabled: true },
    { kind: "deployment", unconfiguredDefault: true, owner: "unconfigured", enabled: true },
    { kind: "deployment", unconfiguredDefault: true, owner: "configured", enabled: false },
    { kind: "tag", unconfiguredDefault: true, owner: "configured", enabled: true },
    { kind: "release", unconfiguredDefault: true, owner: "configured", enabled: true },
  ] as const)(
    "machine readiness: $kind, unconfigured default=$unconfiguredDefault, owner=$owner, enabled=$enabled",
    async ({ kind, unconfiguredDefault, owner, enabled }) => {
      const { target, fixture } = await commandProject();
      const other = await project();
      const otherFixture = fixtures.get(other.id);
      if (!otherFixture) throw new Error("Missing unconfigured project fixture");
      const reader = appRouter.createCaller(await createTRPCContext(authHeaders));
      const current = await currentForgeConnection(db, target.id);
      if (!current) throw new Error("Missing configured connection");
      await reader.loop.setConnectionDefaultProject({
        projectId: unconfiguredDefault ? other.id : target.id,
        provider: "github",
        connectionKey: current.connectionKey,
      });
      const sha = "d".repeat(40);
      if (owner !== "unknown")
        await db.insert(codeOwnershipRecords).values({
          accountId,
          host: "github.com",
          forgeRepoId: "7",
          commitSha: sha,
          ...(kind === "deployment"
            ? { kind: "merge" as const }
            : { kind: "tag" as const, refName: "v1" }),
          taskId: owner === "configured" ? fixture.taskId : otherFixture.taskId,
          evidenceRef: "machine-readiness-merge",
        });
      if (!enabled) {
        const heads = await db
          .select()
          .from(projectLoops)
          .where(eq(projectLoops.projectId, target.id));
        for (const head of heads.filter((head) => head.action === "follow_up"))
          await reader.loop.setEnabled({ loopId: head.id, enabled: false });
      }
      const tagCalls: string[] = [];
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        const command = args[1];
        if (command.type !== "ProviderOp" || command.op.type !== "resolveTagCommit")
          return backend.send(...args);
        tagCalls.push(command.op.tag ?? command.op.objectSha ?? "");
        return {
          ...(await acceptRuntimeCommand(...args)),
          result: { ok: true, value: { sha, annotated: true } },
        };
      });
      const tagPayload = {
        ...githubWebhookPayload("push", { headSha: sha }),
        ref: "refs/tags/v1",
        repository: {
          ...object(githubWebhookPayload("push").repository),
          pushed_at: "2026-10-28T08:00:00Z",
        },
      };
      if (kind === "release")
        expect(
          (await routeDeliver(sign(tagPayload), { event: "push", id: "release-tag-evidence" }))
            .status,
        ).toBe(200);
      const payload =
        kind === "tag"
          ? tagPayload
          : kind === "release"
            ? {
                ...githubWebhookPayload("push"),
                action: "published",
                release: { id: 55, tag_name: "v1", published_at: "2026-10-28T09:00:00Z" },
              }
            : {
                ...githubWebhookPayload("push"),
                deployment: { id: 123, sha, ref: "main", environment: "production" },
                deployment_status: {
                  id: 456,
                  state: "success",
                  updated_at: "2026-10-28T09:00:00Z",
                },
              };
      expect(
        (
          await routeDeliver(sign(payload), {
            event: kind === "tag" ? "push" : kind === "release" ? "release" : "deployment_status",
            id: "machine-readiness",
          })
        ).status,
      ).toBe(200);
      const [admitted] = await db
        .select({ delivery: integrationInboxDeliveries, inbox: integrationInbox })
        .from(integrationInboxDeliveries)
        .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
        .where(eq(integrationInbox.eventType, `github.${kind}`));
      if (!admitted) throw new Error("Missing machine delivery");
      expect(admitted.delivery.createProjectId).toBe(unconfiguredDefault ? other.id : target.id);
      expect(
        admitted.delivery.candidates.some(
          (candidate) =>
            candidate.projectId === target.id &&
            candidate.action === "follow_up" &&
            candidate.enabled,
        ),
      ).toBe(enabled);
      await processIntegrationDelivery(db, admitted.delivery.id);
      const [settled] = await db
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.id, admitted.delivery.id));
      const follows = owner === "configured" && enabled;
      expect(settled).toMatchObject(
        follows
          ? {
              decision: "followup",
              taskId: fixture.taskId,
              destinationProjectId: target.id,
            }
          : {
              decision: "ignored",
              reason: "forge_automation_not_configured",
              taskId: null,
            },
      );
      expect(await db.select().from(taskInputMailbox)).toEqual([]);
      const delivered = await db.select().from(pendingAgentInputs);
      expect(delivered).toHaveLength(follows ? 1 : 0);
      if (follows)
        expect(delivered[0]).toMatchObject({
          taskId: fixture.taskId,
          integrationDeliveryId: admitted.delivery.id,
        });
      expect(await db.select().from(tasks)).toHaveLength(2);
      expect(
        await db.select().from(projectLoops).where(eq(projectLoops.projectId, other.id)),
      ).toEqual([]);
      const [unconfigured] = await db.select().from(projects).where(eq(projects.id, other.id));
      expect(unconfigured?.forgeAutomation).toBeNull();
      expect(await db.select().from(integrationOutbox)).toEqual([]);
      if (kind === "release") {
        expect(object(admitted.inbox.payload).headSha).toBeNull();
        expect(tagCalls).toContain("v1");
      }
    },
  );

  it.each([true, false])(
    "routes shared-installation commands and preserves owners; other configured=%s",
    async (configureOther) => {
      const { target, fixture } = await commandProject();
      const other = await project();
      const otherFixture = fixtures.get(other.id);
      if (!otherFixture) throw new Error("Missing second project fixture");
      if (configureOther) await commandProject(other);
      const payload = issueCommand(`@unc ${fixture.projectSlug} fix tests`);
      expect(
        (await routeDeliver(sign(payload), { event: "issue_comment", id: "command-app" })).status,
      ).toBe(200);
      expect((await oldHook(other, payload, "issue_comment", "command-old")).status).toBe(200);
      expect(
        (await routeDeliver(sign(payload), { event: "issue_comment", id: "command-app" })).status,
      ).toBe(200);
      const inbox = await db.select().from(integrationInbox);
      expect(inbox).toHaveLength(1);
      const deliveries = await db.select().from(integrationInboxDeliveries);
      expect(deliveries).toHaveLength(1);
      const delivery = deliveries[0];
      if (!delivery) throw new Error("Missing routing delivery");
      await processIntegrationDelivery(db, delivery.id);
      const [routed] = await db.select().from(integrationInboxDeliveries);
      expect(routed?.reason).toBeNull();
      expect(routed).toMatchObject({
        status: "settled",
        decision: "created",
        destinationProjectId: target.id,
      });
      expect(await db.select().from(tasks)).toHaveLength(3);
      expect(await db.select().from(taskChannels)).toEqual([
        expect.objectContaining({ taskId: routed?.taskId, kind: "issue_comment" }),
      ]);
      expect(
        (
          await routeDeliver(
            sign(issueCommand(`@unc ${otherFixture.projectSlug} implement in B instead`, 101)),
            {
              event: "issue_comment",
              id: "command-followup",
            },
          )
        ).status,
      ).toBe(200);
      const followup = (await db.select().from(integrationInboxDeliveries)).find(
        (row) => row.id !== delivery.id,
      );
      if (!followup) throw new Error("Missing follow-up delivery");
      await processIntegrationDelivery(db, followup.id);
      expect(
        (await db.select().from(pendingAgentInputs)).filter(
          (row) => row.integrationDeliveryId === followup.id,
        ),
      ).toEqual([
        expect.objectContaining({
          taskId: routed?.taskId,
          integrationDeliveryId: followup.id,
          kind: "integration_delivery",
        }),
      ]);
      expect(await db.select().from(tasks)).toHaveLength(3);
      const reader = appRouter.createCaller(await createTRPCContext(authHeaders));
      const feed = await reader.loop.listProjectForgeEvents({ projectId: other.id });
      expect(feed.events).toContainEqual(
        expect.objectContaining({ taskId: routed?.taskId, destinationProjectId: target.id }),
      );
      if (!routed?.taskId) throw new Error("Missing routed task");
      expect(await reader.task.entity({ projectId: other.id, id: routed.taskId })).toBeNull();
      expect(await reader.task.entity({ projectId: target.id, id: routed.taskId })).not.toBeNull();
      if (!configureOther) {
        const fresh = issueCommand(
          `@unc ${otherFixture.projectSlug} implement fresh unconfigured work`,
          999,
          40,
        );
        await routeDeliver(sign(fresh), { event: "issue_comment", id: "unconfigured-fresh-b" });
        const [unconfigured] = await db
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.status, "pending"));
        if (!unconfigured) throw new Error("Missing unconfigured delivery");
        await processIntegrationDelivery(db, unconfigured.id);
        expect(
          (
            await db
              .select()
              .from(integrationInboxDeliveries)
              .where(eq(integrationInboxDeliveries.id, unconfigured.id))
          )[0],
        ).toMatchObject({
          decision: "ignored",
          reason: "forge_automation_not_configured",
          taskId: null,
        });
        expect(await db.select().from(tasks)).toHaveLength(3);
        expect(
          (await db.select().from(projects).where(eq(projects.id, other.id)))[0]?.forgeAutomation,
        ).toBeNull();
        await commandProject(other);
      }
      const bPayload = issueCommand(
        `@unc ${otherFixture.projectSlug.toUpperCase()} implement fresh work`,
        102,
        43,
      );
      expect(
        (await routeDeliver(sign(bPayload), { event: "issue_comment", id: "command-b" })).status,
      ).toBe(200);
      expect((await oldHook(target, bPayload, "issue_comment", "command-b-old")).status).toBe(200);
      const bDelivery = (await db.select().from(integrationInboxDeliveries)).find(
        (row) => row.status === "pending",
      );
      if (!bDelivery) throw new Error("Missing project B delivery");
      await processIntegrationDelivery(db, bDelivery.id);
      expect(
        await db
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.id, bDelivery.id)),
      ).toMatchObject([{ decision: "created", destinationProjectId: other.id }]);
      expect(await db.select().from(tasks)).toHaveLength(4);
      expect(await db.select().from(taskChannels)).toHaveLength(2);
      for (const [index, reason] of ["invalid_project", "ambiguous_project"].entries()) {
        if (reason === "ambiguous_project")
          await db
            .update(projects)
            .set({ slug: fixture.projectSlug.toUpperCase() })
            .where(eq(projects.id, other.id));
        const slug = reason === "invalid_project" ? "unknown-project" : fixture.projectSlug;
        expect(
          (
            await routeDeliver(
              sign(issueCommand(`@unc ${slug} implement refused work`, 103 + index, 44 + index)),
              { event: "issue_comment", id: `designation-${reason}` },
            )
          ).status,
        ).toBe(200);
        const refused = (await db.select().from(integrationInboxDeliveries)).find(
          (row) => row.status === "pending",
        );
        if (!refused) throw new Error("Missing refused designation delivery");
        await processIntegrationDelivery(db, refused.id);
        expect(
          await db
            .select()
            .from(integrationInboxDeliveries)
            .where(eq(integrationInboxDeliveries.id, refused.id)),
        ).toMatchObject([{ status: "settled", decision: "refused", reason, taskId: null }]);
        expect(await db.select().from(tasks)).toHaveLength(4);
        expect(
          (await db.select().from(pendingAgentInputs)).filter(
            (row) => row.integrationDeliveryId === followup.id,
          ),
        ).toHaveLength(1);
      }
      expect(await db.select().from(todos)).toEqual([]);
      expect(
        (await inputs())
          .filter((row) => row.integrationDeliveryId !== null)
          .map((row) => row.integrationDeliveryId),
      ).toEqual([followup.id]);
      expect((await receipts()).every((row) => row.status === "done")).toBe(true);
    },
  );

  it("admits comments without performing legacy permission reads or delivering legacy inputs", async () => {
    const { target } = await commandProject();
    const before = backend.calls.length;
    expect(
      (await oldHook(target, issueCommand("@unc fix tests"), "issue_comment", "permission-later"))
        .status,
    ).toBe(200);
    expect(await db.select().from(integrationInbox)).toHaveLength(1);
    expect(await db.select().from(integrationInboxDeliveries)).toMatchObject([
      { status: "pending" },
    ]);
    expect(backend.calls).toHaveLength(before);
    expect(await db.select().from(tasks)).toHaveLength(1);
    expect(await inputs()).toEqual([]);
  });

  it("rolls back failed inbox admission and dedupes all project replays", async () => {
    await project();
    await project();
    await pglite.exec(
      `CREATE FUNCTION reject_fanout_input() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'target inbox fault'; RETURN NEW; END $$; CREATE TRIGGER reject_fanout_input BEFORE INSERT ON integration_inbox FOR EACH ROW EXECUTE FUNCTION reject_fanout_input();`,
    );
    const signed = sign(forgeGithubComment());
    const delivery = { event: "issue_comment", id: "partial-failure" };
    expect((await routeDeliver(signed, delivery)).status).toBe(500);
    expect(
      (await receipts())
        .filter((row) => row.scope === "project")
        .every((row) => row.status === "failed"),
    ).toBe(true);
    expect(await inputs()).toHaveLength(0);
    expect(await readStateFactSubjects(db)).toHaveLength(0);
    await pglite.exec(
      "DROP TRIGGER reject_fanout_input ON integration_inbox; DROP FUNCTION reject_fanout_input();",
    );
    expect((await routeDeliver(signed, { event: "issue_comment", id: "newer-copy" })).status).toBe(
      200,
    );
    expect(await db.select().from(integrationInbox)).toHaveLength(1);
    expect((await routeDeliver(signed, delivery)).status).toBe(200);
    expect(await db.select().from(integrationInbox)).toHaveLength(1);
    expect((await receipts()).every((row) => row.status === "done")).toBe(true);
    expect(
      (await db.select().from(events)).filter((row) => row.eventType === "WebhookComment"),
    ).toHaveLength(0);
  });

  it.each(["unchanged", "discovery", "revoke", "repoint", "known_id_repoint"] as const)(
    "replays stored App authority after a real ingest failure with %s",
    async (change) => {
      const target = await project({ forgeRepoId: change === "discovery" ? null : "7" });
      await pglite.exec(
        "CREATE FUNCTION reject_recovery_input() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'recovery input fault'; END $$; CREATE TRIGGER reject_recovery_input BEFORE INSERT ON integration_inbox FOR EACH ROW EXECUTE FUNCTION reject_recovery_input();",
      );
      const message = sign(forgeGithubComment());
      const delivery = { event: "issue_comment", id: `recovery-${change}` };
      expect((await routeDeliver(message, delivery)).status).toBe(500);
      const failed = (await receipts()).find((row) => row.projectId === target.id);
      expect(failed).toMatchObject({
        status: "failed",
        retryRoute: "app",
        retryEvent: "issue_comment",
        retryPayload: forgeGithubComment(),
        retryRepoSnapshot: {
          repoUrl: target.repoUrl,
          forgeRepoId: change === "discovery" ? null : "7",
          candidateRepoId: "7",
        },
      });
      expect(failed?.retryFence?.integrationId).toBe((await installationRow()).id);
      expect(await inputs()).toEqual([]);
      expect(await readStateFactSubjects(db)).toEqual([]);
      await pglite.exec(
        "DROP TRIGGER reject_recovery_input ON integration_inbox; DROP FUNCTION reject_recovery_input();",
      );
      if (change === "revoke")
        await db
          .update(accountIntegrations)
          .set({ accessMode: "selected_projects", accessRevision: 99 })
          .where(eq(accountIntegrations.accountId, accountId));
      if (change === "repoint")
        await db
          .update(projects)
          .set({ repoUrl: "https://github.com/acme/web", forgeRepoId: "8" })
          .where(eq(projects.id, target.id));
      if (change === "discovery" || change === "known_id_repoint")
        await db
          .update(projects)
          .set({ forgeRepoId: change === "discovery" ? "7" : "8" })
          .where(eq(projects.id, target.id));
      if (!failed?.nextAttemptAt) throw new Error("retry missing");
      const stop = registerWebhookRedeliverer("project", createProjectWebhookReplayer(db));
      try {
        for (const batch of await claimWebhookRecoveries(db, { now: failed.nextAttemptAt }))
          if (batch.scope === "project") await runWebhookRecoveryBatch(db, batch);
      } finally {
        stop();
      }
      expect((await receipts()).find((row) => row.projectId === target.id)).toMatchObject({
        status: "done",
        retryPayload: null,
        retryFence: null,
        retryRepoSnapshot: null,
      });
      expect(await inputs()).toHaveLength(0);
      expect(await db.select().from(integrationInbox)).toHaveLength(
        change === "unchanged" || change === "discovery" ? 1 : 0,
      );
      expect(await readStateFactSubjects(db)).toHaveLength(0);
      expect(
        (await db.select().from(events)).filter((row) => row.eventType === "WebhookComment"),
      ).toHaveLength(0);
    },
  );

  it("records bot comments for routing audit without legacy delivery", async () => {
    await project();
    const payload = forgeGithubComment();
    payload.comment = {
      ...object(payload.comment),
      user: { id: 1, login: "unc-test[bot]", type: "Bot" },
    };
    payload.sender = { id: 1, login: "unc-test[bot]", type: "Bot" };
    await routeDeliver(sign(payload), { event: "issue_comment" });
    expect(await inputs()).toEqual([]);
    expect(await db.select().from(integrationInbox)).toMatchObject([
      { envelope: { actor: { isBot: true }, ignoredReason: "self_actor" } },
    ]);
    expect(await readStateFactSubjects(db)).toHaveLength(0);
    const human = forgeGithubComment();
    human.comment = { ...object(human.comment), id: 101 };
    await routeDeliver(sign(human), { event: "issue_comment" });
    expect(await inputs()).toEqual([]);
    expect(await db.select().from(integrationInbox)).toHaveLength(2);
    expect(await db.select().from(events).where(eq(events.eventType, "WebhookComment"))).toEqual(
      [],
    );
  });

  it.each(
    FAKE_GITHUB_ROUTED_EVENTS.flatMap((event) =>
      [true, false].map((appFirst) => ({ event, appFirst })),
    ),
  )(
    "applies real $event cores once across copies with appFirst=$appFirst",
    async ({ event, appFirst }) => {
      const target = await project();
      if (event === "workflow_job") {
        const f = fixtures.get(target.id);
        if (!f) throw new Error("workflow task missing");
        await db.insert(artifacts).values({
          id: ulid(),
          taskId: f.taskId,
          agentId: f.coordinator.id,
          type: "branch-pushed",
          title: "feature/test",
          refData: {
            sha: FAKE_GITHUB_SHA,
            headSha: FAKE_GITHUB_SHA,
            repository: { provider: "github", host: "github.com", forgeRepoId: "7" },
          },
        });
      }
      const payload = githubWebhookPayload(event);
      const projectPayload = { ...payload };
      delete projectPayload.installation;
      const app = () => routeDeliver(sign(payload), { event, id: `app-${event}` });
      const old = () => oldHook(target, projectPayload, event, `old-${event}`);
      expect((await (appFirst ? app() : old())).status).toBe(200);
      expect((await (appFirst ? old() : app())).status).toBe(200);
      expect((await app()).status).toBe(200);
      expect((await old()).status).toBe(200);
      const semantic = ["check_run", "workflow_job"].includes(event);
      expect(await readStateFactSubjects(db)).toHaveLength(semantic ? 1 : 0);
      expect(await inputs()).toHaveLength(0);
      expect(await effects()).toHaveLength(0);
      const pr = await demands();
      expect(pr).toHaveLength(event.startsWith("pull_request") ? 1 : 0);
      if (event.startsWith("pull_request")) expect(pr[0]?.generation).toBe(1);
      if (event === "pull_request") {
        const liveHead = "b".repeat(40);
        const repo = backend.repositories.get(A.fullName);
        if (!repo) throw new Error("fake repo missing");
        repo.pullRequests.set(1, {
          id: "101",
          number: 1,
          title: "PR",
          body: "",
          author: "unc-test[bot]",
          state: "open",
          webUrl: "https://github.com/acme/api/pull/1",
          headBranch: "feature/test",
          headSha: liveHead,
          targetBranch: "main",
          mergeable: true,
          mergeCommitSha: null,
          mergedAt: null,
          closedAt: null,
        });
        const job = createPrReconcileJob(db);
        const now = new Date("2035-01-01");
        const [item] = await job.claim(db, { limit: 1, now });
        if (!item) throw new Error("PR demand missing");
        await job.complete(item, await job.run(item));
        expect(await job.claim(db, { limit: 1, now })).toEqual([]);
        expect((await demands())[0]).toMatchObject({ generation: 1, reconciledGeneration: 1 });
        expect(backend.calls.filter((call) => call.operation === "getPullRequest")).toHaveLength(1);
        const applied = await db
          .select({ head: artifacts.refData, ciHead: artifacts.ciReconcileHead })
          .from(artifacts);
        expect(applied).toHaveLength(1);
        expect(applied[0]).toMatchObject({ head: { headSha: liveHead }, ciHead: null });
        {
          const heads = await db
            .select()
            .from(forgeCiHeadStates)
            .where(eq(forgeCiHeadStates.headSha, liveHead));
          expect(heads).toHaveLength(1);
          expect(heads[0]?.dueAt).toBeInstanceOf(Date);
        }
      }
      if (event === "workflow_job" || event === "check_run") {
        const [artifact] = await db.select().from(artifacts).where(eq(artifacts.type, "pr"));
        const run = artifact ? readCiRun(artifact.refData) : null;
        expect(run).not.toBeNull();
        expect(Object.values(run?.jobs ?? {}).map((job) => job.status)).toEqual(["success"]);
        if (event === "check_run") expect(artifact?.refData.ci_tests).toBe("success");
      }

      if (event.startsWith("pull_request_review")) {
        expect(await db.select().from(taskEffects)).toEqual([]);
        expect(
          await db.select().from(events).where(eq(events.eventType, "WebhookComment")),
        ).toHaveLength(0);
      }
      expect((await receipts()).filter((row) => row.scope === "project")).toHaveLength(0);
      expect((await receipts()).every((row) => row.status === "done")).toBe(true);
    },
  );

  it("reads a synchronized PR with a repository-scoped App token and arms CI for the live head", async () => {
    const target = await project();
    const liveHead = "c".repeat(40);
    const repo = backend.repositories.get(A.fullName);
    if (!repo) throw new Error("fake repo missing");
    repo.pullRequests.set(1, {
      id: "101",
      number: 1,
      title: "Live PR",
      body: "",
      author: "unc-test[bot]",
      state: "open",
      webUrl: "https://github.com/acme/api/pull/1",
      headBranch: "feature/test",
      headSha: liveHead,
      targetBranch: "main",
      mergeable: true,
      mergeCommitSha: null,
      mergedAt: null,
      closedAt: null,
    });
    expect(
      (await routeDeliver(sign(githubWebhookPayload("pull_request")), { event: "pull_request" }))
        .status,
    ).toBe(200);
    const job = createPrReconcileJob(db);
    const [item] = await job.claim(db, { limit: 10, now: new Date("2035-01-01") });
    if (!item) throw new Error("PR demand missing");
    await job.complete(item, await job.run(item));
    const f = fixtures.get(target.id);
    if (!f) throw new Error("task missing");
    const [artifact] = await db.select().from(artifacts).where(eq(artifacts.taskId, f.taskId));
    expect(artifact).toMatchObject({
      refData: { headSha: liveHead },
      ciReconcileHead: null,
    });
    expect(artifact?.ciNextCheckAt).toBeNull();
    {
      const heads = await db
        .select()
        .from(forgeCiHeadStates)
        .where(eq(forgeCiHeadStates.headSha, liveHead));
      expect(heads).toHaveLength(1);
      expect(heads[0]?.dueAt).toBeInstanceOf(Date);
    }
    expect(backend.calls).toHaveLength(1);
    expect(backend.calls[0]).toMatchObject({
      operation: "getPullRequest",
      principal: "github_app",
      required: { pull_requests: "read" },
      status: 200,
    });
    expect(github.mintBodies.at(-1)?.body).toEqual({
      repository_ids: [7],
      permissions: { pull_requests: "read", metadata: "read" },
    });
    expect((await demands())[0]).toMatchObject({
      generation: 1,
      reconciledGeneration: 1,
      claimToken: null,
    });
  });
  it.each([false, true])(
    "reissues an expired App FetchRepo token once with secondRejection=%s",
    async (secondRejection) => {
      const target = await project();
      const f = fixtures.get(target.id);
      if (!f) throw new Error("fetch task missing");
      const repository = {
        repoUrl: "https://github.com/acme/api",
        verifiedOwner: {
          provider: "github" as const,
          forgeOrigin: "https://github.com",
          repositoryId: String(A.id),
        },
      };
      await db.update(tasks).set({ runtimeId: "fanout-runtime" }).where(eq(tasks.id, f.taskId));
      await db
        .update(agents)
        .set({
          runtimeId: "fanout-runtime",
          executionProjectId: target.id,
          executionRepo: {
            kind: "git",
            projectId: target.id,
            repoUrl: repository.repoUrl,
            effectiveRepoUrl: repository.repoUrl,
            verifiedOwner: repository.verifiedOwner,
            gitProvider: "github",
            defaultBranch: "main",
            readOnly: false,
          },
        })
        .where(eq(agents.id, f.coordinator.id));
      const [task] = await db.select().from(tasks).where(eq(tasks.id, f.taskId));
      if (!task) throw new Error("fetch task missing");
      // Resolve against an actual registered socket, with the same session in PostgreSQL.
      const session = runtimeConnections.registerStubRuntimeSocket("fanout-runtime");
      await connectTestRuntime(db, "fanout-runtime", { session });
      const authority = vi.mocked(runtimeConnections.authorityForRuntime);
      const testAuthority = authority.getMockImplementation();
      vi.spyOn(runtimeConnections, "authorityForRuntime").mockImplementation((runtimeId) =>
        runtimeId === session.runtimeId ? session : (testAuthority?.(runtimeId) ?? null),
      );
      const host = await resolveRepoRuntimeTarget(db, task);
      if (host.outcome !== "available")
        throw new Error(`Fetch runtime unavailable: ${host.reason}`);
      github.setTokenLifetimeMs(1000);
      const credential = await resolveGitCredential(db, {
        projectId: target.id,
        op: "fetch",
        actor: null,
      });
      const expiresAt = credential.expiresAt;
      if (!expiresAt) throw new Error("App expiry missing");
      const before = github.mintBodies.length;
      const tokens: string[] = [];
      const commandIds: string[] = [];
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        const command = args[1];
        if (command.type !== "FetchRepo") return backend.send(...args);
        expect(command).toMatchObject(repository);
        const ack = await acceptRuntimeCommand(...args);
        if (!command.gitToken) throw new Error("App fetch credential missing");
        const token = await openTestSecret(db, accountId, command.gitToken);
        tokens.push(token);
        commandIds.push(wireEnvelopeOf(args).commandId);
        if (tokens.length === 1) {
          vi.spyOn(Date, "now").mockReturnValue(expiresAt.getTime() + 1);
          github.setTokenLifetimeMs(3600000);
        }
        if (tokens.length === 1 || secondRejection) {
          if (tokens.length === 1)
            expect(() =>
              github.authorizeRepositoryToken(token, 7, { contents: "read", metadata: "read" }),
            ).toThrow();
          throw new CommandAckRejectedError(
            wireEnvelopeOf(args).commandId,
            "installation token refused",
            undefined,
            "auth_rejected",
          );
        }
        github.authorizeRepositoryToken(token, 7, { contents: "read", metadata: "read" });
        return ack;
      });
      const fetch = sendTaskFetchRepo(db, host.target, {
        agentId: String(f.coordinator.id),
        repository,
        credential,
      });
      if (secondRejection) await expect(fetch).rejects.toBeInstanceOf(CommandAckRejectedError);
      else await expect(fetch).resolves.toMatchObject({ accepted: true });
      expect(tokens).toHaveLength(2);
      expect(new Set(tokens).size).toBe(2);
      expect(new Set(commandIds).size).toBe(2);
      expect(backend.calls.filter((call) => call.operation === "probe")).toHaveLength(2);
      expect(github.mintBodies.slice(before)).toEqual([
        {
          installationId: 42,
          body: { repository_ids: [7], permissions: { contents: "read", metadata: "read" } },
        },
      ]);
    },
  );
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
      const claim = await claimWebhookDelivery(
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
      const claim = await claimWebhookDelivery(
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
    const claim = await claimWebhookDelivery(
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
      const claim = await claimWebhookDelivery(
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
    const claim = await claimWebhookDelivery(db, {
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

    unregister.push(registerWebhookRedeliverer("project", createProjectWebhookReplayer(db)));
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
    const claim = await claimWebhookDelivery(db, {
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

describe("GitHub App hook transitions through signed routes and due work", () => {
  let caller: ReturnType<typeof appRouter.createCaller>;
  let backend: ReturnType<typeof createFakeGithubProvider>;
  let repo: ReturnType<typeof backend.seedRepository>;
  let clock: Date;
  const repoUrl = "https://github.com/acme/api";
  const pat = "ghp_hook_transition_token";

  beforeEach(async () => {
    clock = new Date("2035-01-01T00:00:00Z");
    vi.stubEnv("UNC_PUBLIC_URL", "https://unc.test");
    backend = createFakeGithubProvider({ github, db, accountId });
    repo = backend.seedRepository(A.id, A.fullName);
    backend.seedRepository(B.id, B.fullName);
    backend.seedRepository(C.id, C.fullName);
    backend.registerPat(pat, [A.id, B.id, C.id]);
    await createTestRuntime(db, {
      id: "hook-flow-runtime",
      accountId: accountId,
    });
    await connectTestRuntime(db, "hook-flow-runtime");
    vi.mocked(sendRuntimeCommand).mockImplementation(backend.send);
    vi.spyOn(getForgeTokenMinter(), "getInstallation").mockImplementation(
      github.minter.getInstallation.bind(github.minter),
    );
    vi.spyOn(getForgeTokenMinter(), "mintInstallationToken").mockImplementation(
      github.minter.mintInstallationToken.bind(github.minter),
    );
    vi.spyOn(publicNetwork, "publicFetch").mockImplementation((url, init) =>
      github.fetch(String(url).replace("https://api.github.com", FAKE_GITHUB_API), init ?? {}),
    );
    caller = appRouter.createCaller(await createTRPCContext(authHeaders));
  });

  async function lifecycle(
    action: string,
    installationId = 42,
    event: "installation" | "installation_repositories" = "installation_repositories",
  ) {
    const message = signGithubWebhook({
      event,
      payload: { action, installation: { id: installationId } },
    });
    const response = await postAppWebhook(message.request());
    expect(response.status).toBe(200);
    await consumeGithubAppCutovers(db);
    return message.deliveryId;
  }
  async function run<I>(job: DueWorkJob<I>, select: (item: I) => boolean) {
    clock = new Date(clock.getTime() + 600_000);
    const item = (await job.claim(db, { limit: 100, now: clock })).find(select);
    if (!item) throw new Error(`Missing ${job.name} demand`);
    let outcome: DueWorkOutcome;
    try {
      outcome = await job.run(item);
    } catch (error) {
      outcome = { retryable: error instanceof Error ? error.message : String(error) };
    }
    await job.complete(item, outcome);
    return outcome;
  }
  const reconcile = (id: string) =>
    run(createProjectHookReconcileJob(db), (item) => item.row.projectId === id);
  const cleanup = (id: string) =>
    run(createProjectHookCleanupJob(db), (item) => item.row.projectId === id);
  async function project(id: string) {
    const [row] = await db.select().from(projects).where(eq(projects.id, id));
    if (!row) throw new Error("hook flow project missing");
    return row;
  }
  const cleanups = (id: string) =>
    db.select().from(projectHookCleanups).where(eq(projectHookCleanups.projectId, id));
  async function startPatProject() {
    const installation = github.installations.get(42);
    if (!installation) throw new Error("installation missing");
    installation.repos = [];
    await lifecycle("removed");
    const token = await sealTestSecret(db, accountId, pat);
    const created = await caller.project.createForAccount({
      accountId,
      slug: "hook-flow",
      repoUrl,
      defaultBranch: "main",
      gitProvider: "github",
      gitToken: token,
    });
    if (!created) throw new Error("project creation returned no row");
    const row = await project(created.id);
    expect(row.webhookId).not.toBeNull();
    expect(row.webhookSecret).not.toBeNull();
    return row;
  }
  async function coverProject() {
    const before = await startPatProject();
    const installation = github.installations.get(42);
    if (!installation) throw new Error("installation missing");
    installation.repos = [A, B];
    await lifecycle("added");
    expect(await reconcile(before.id)).toMatchObject({ next: null });
    return { before, after: await project(before.id), integrationId: (await installationRow()).id };
  }

  it("keeps App-mode database reconciliation outside a blocked PAT restore cause", async () => {
    const { before } = await coverProject();
    await db.transaction((tx) => armProjectHookReconcile(tx, [before.id]));
    const key = await projectForgeFailureKey(
      db,
      before.id,
      "forge_webhook_admin",
      "registerWebhook",
      { forcePat: true },
    );
    if (!key) throw new Error("missing PAT restore key");
    const admission = await externalCauseGate(db, key, { projectId: before.id });
    const persistedCause = await recordExternalFailure(
      db,
      externalFailureReport(admission, { errorClass: "forbidden" }),
    );
    if (!persistedCause) throw new Error("missing recorded PAT restore cause");
    expect(
      (
        await db
          .select()
          .from(projectHookReconciles)
          .where(eq(projectHookReconciles.projectId, before.id))
      )[0]?.retryGaveUpAt,
    ).toBeNull();
    await db.insert(externalFailureBlockedWork).values({
      causeId: persistedCause.id,
      workKind: "project_hook_reconciles",
      workId: before.id,
      projectId: before.id,
      blockedAt: clock,
    });
    await db
      .update(projectHookReconciles)
      .set({ dueAt: null, retryGaveUpAt: clock, retryLastError: "external_cause_blocked" })
      .where(eq(projectHookReconciles.projectId, before.id));
    await db.transaction((tx) => armProjectHookReconcile(tx, [before.id]));
    const calls = backend.calls.length;
    expect(await reconcile(before.id)).toMatchObject({ next: null });
    expect(backend.calls).toHaveLength(calls);
    expect(
      (
        await db
          .select()
          .from(externalFailureCauses)
          .where(eq(externalFailureCauses.id, persistedCause.id))
      )[0]?.blockedAt,
    ).not.toBeNull();
    expect(
      await db
        .select()
        .from(externalFailureBlockedWork)
        .where(eq(externalFailureBlockedWork.workId, before.id)),
    ).toEqual([]);
  });

  it("cuts over with the PAT retained, accepts the old secret until cleanup, then clears the hook", async () => {
    const { before, after, integrationId } = await coverProject();
    expect(after).toMatchObject({
      webhookId: before.webhookId,
      webhookSecret: before.webhookSecret,
      webhookCutoverIntegrationId: integrationId,
      forgeRepoId: String(A.id),
    });
    expect(await caller.project.getWebhookStatus({ id: before.id })).toEqual({
      isSet: true,
      source: "github_app",
    });
    const secret = decryptAppSecret(
      { table: "projects", column: "webhook_secret_ciphertext", rowId: before.id },
      before.webhookSecret ?? "",
    );

    const payload = githubWebhookPayload("issue_comment", {
      commentBody: "ordinary provider comment",
    });
    const legacy = signGithubWebhook({
      event: "issue_comment",
      payload,
      projectId: before.id,
      secret,
    });
    expect(
      (
        await postProjectWebhook(legacy.request(), {
          params: Promise.resolve({ projectId: before.id }),
        })
      ).status,
    ).toBe(200);

    expect(await cleanup(before.id)).toMatchObject({ next: null });
    expect(await project(before.id)).toMatchObject({
      webhookId: null,
      webhookSecret: null,
      webhookEventsVersion: 0,
      webhookCutoverIntegrationId: integrationId,
    });
    expect(repo.hooks.has(before.webhookId ?? "")).toBe(false);
    expect(backend.calls.filter((call) => call.method === "DELETE")).toMatchObject([
      { principal: "pat", path: `/repos/acme/api/hooks/${before.webhookId ?? ""}` },
    ]);
    expect(
      (
        await postProjectWebhook(legacy.request(), {
          params: Promise.resolve({ projectId: before.id }),
        })
      ).status,
    ).toBe(404);

    await db.transaction((tx) => armProjectHookReconcile(tx, [before.id]));
    await reconcile(before.id);
    expect(await cleanups(before.id)).toHaveLength(1);
    expect((await cleanups(before.id))[0]?.completedAt).not.toBeNull();
  });

  it.each([404, 401, 503])(
    "bounds HTTP %s cleanup failures by disposition and 24 hours",
    async (status) => {
      const { before } = await coverProject();
      const report = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const attempts = status === 401 ? 1 : 8;
      for (let attempt = 1; attempt <= attempts; attempt++) {
        backend.failNext("DELETE", `/repos/acme/api/hooks/${before.webhookId ?? ""}`, status);
        expect(await cleanup(before.id)).toHaveProperty("retryable");
        const [row] = await cleanups(before.id);
        expect(row?.retryAttempts).toBe(attempt);
        expect(row?.orphanReportedAt).not.toBeNull();
        expect(Boolean(row?.completedAt)).toBe(status === 401);
      }
      if (status !== 401) {
        const deletes = backend.calls.filter((call) => call.method === "DELETE").length;
        clock = new Date(clock.getTime() + 86400000);
        const claimed = await createProjectHookCleanupJob(db).claim(db, { limit: 100, now: clock });
        expect(claimed.filter((item) => item.row.projectId === before.id)).toEqual([]);
        expect(backend.calls.filter((call) => call.method === "DELETE")).toHaveLength(deletes);
      }
      expect(report).toHaveBeenCalled();
      const [row] = await cleanups(before.id);
      expect(row?.retryGaveUpAt).not.toBeNull();
      expect(row?.dueAt).toBeNull();
      expect((await project(before.id)).webhookSecret).toBeNull();
      expect(repo.hooks.has(before.webhookId ?? "")).toBe(true);
    },
  );

  it("restores the PAT hook after suspend and protects it from the old cleanup", async () => {
    const { before, integrationId } = await coverProject();
    const installation = github.installations.get(42);
    if (!installation) throw new Error("installation missing");
    installation.suspendedAt = new Date().toISOString();
    await lifecycle("suspend", 42, "installation");
    expect(await reconcile(before.id)).toMatchObject({ next: null });
    const restored = await project(before.id);
    expect(restored.webhookId).not.toBe(before.webhookId);
    expect(restored.webhookCutoverIntegrationId).toBeNull();
    expect(restored.webhookEventsVersion).toBe(WEBHOOK_EVENTS_VERSION);
    expect(await caller.project.getWebhookStatus({ id: before.id })).toEqual({
      isSet: true,
      source: "project",
    });
    // The restore deletes the cutover's PAT hook through its cleanup row, so
    // the old cleanup settles as deleted and cannot clear the restored hook.
    expect(await cleanups(before.id)).toContainEqual(
      expect.objectContaining({
        hookId: before.webhookId,
        outcome: "deleted",
        dueAt: null,
        completedAt: expect.any(Date) as Date,
      }),
    );
    await expect(cleanup(before.id)).rejects.toThrow("Missing project-hook-cleanup demand");
    expect(await project(before.id)).toMatchObject({
      webhookId: restored.webhookId,
      webhookSecret: restored.webhookSecret,
    });
    installation.suspendedAt = null;
    await lifecycle("unsuspend", 42, "installation");
    await reconcile(before.id);
    expect((await project(before.id)).webhookCutoverIntegrationId).toBe(integrationId);
  });

  it("waits after uninstall without a PAT and restores after a PAT arrives", async () => {
    const { before, integrationId } = await coverProject();
    const { deleteSecrets, SECRET_NAMES } = await import("@/server/kbs/secrets-store");
    await db.transaction((tx) => deleteSecrets(tx, "project", before.id, [SECRET_NAMES.gitToken]));
    github.installations.delete(42);
    await lifecycle("deleted", 42, "installation");
    await reconcile(before.id);
    expect((await project(before.id)).webhookCutoverIntegrationId).toBe(integrationId);
    expect((await caller.project.get({ id: before.id })).connection?.ready).toBe(false);
    await seedProjectGitToken(db, { accountId, projectId: before.id, plaintext: pat });
    const [demand] = await db
      .select()
      .from(projectHookReconciles)
      .where(eq(projectHookReconciles.projectId, before.id));
    expect(demand?.dueAt).not.toBeNull();
    await reconcile(before.id);
    expect((await project(before.id)).webhookCutoverIntegrationId).toBeNull();
    expect(await caller.project.getWebhookStatus({ id: before.id })).toEqual({
      isSet: true,
      source: "project",
    });
  });

  it("moves the App marker on repoint and restores a PAT hook on an uncovered repository", async () => {
    const { before, integrationId } = await coverProject();
    github.install(43, { repos: [C] });
    await syncInstallation(db, {
      installationId: 43,
      trigger: "bind",
      bind: { accountId, userId },
      github: github.deps,
    });
    const [other] = await db
      .select()
      .from(accountIntegrations)
      .where(eq(accountIntegrations.externalId, "43"));
    if (!other) throw new Error("second installation missing");
    await caller.project.update({ id: before.id, repoUrl: "https://github.com/acme/docs" });
    await reconcile(before.id);
    expect(await project(before.id)).toMatchObject({
      webhookCutoverIntegrationId: other.id,
      forgeRepoId: String(C.id),
    });
    expect(other.id).not.toBe(integrationId);
    const uncovered = backend.seedRepository(10, "acme/uncovered");
    backend.registerPat(pat, [A.id, B.id, C.id, uncovered.id]);
    await caller.project.update({ id: before.id, repoUrl: "https://github.com/acme/uncovered" });
    await reconcile(before.id);
    const restored = await project(before.id);
    expect(restored.webhookCutoverIntegrationId).toBeNull();
    expect(uncovered.hooks.has(restored.webhookId ?? "")).toBe(true);
    expect(
      backend.calls
        .filter((call) => call.method === "POST" && call.path.endsWith("/hooks"))
        .every((call) => call.principal === "pat"),
    ).toBe(true);
  });
});
