import { createHmac, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as postLegacyCallback } from "@/app/api/webhooks/[projectId]/route";
import { POST as postRemoteCallback } from "@/app/api/webhooks/[projectId]/[remoteId]/route";
import { POST as postAppCallback } from "@/app/api/webhooks/github-app/route";
import { stubFakeGithubAppEnv } from "../helpers/fake-github-app";
import { resetServerEnvCache } from "@/env/server";
import { encryptAppSecret } from "@/server/app-secrets";
import {
  accountIntegrationProjects,
  accountIntegrations,
  accounts,
  githubAppInstallationReconciles,
  projectGitRemotes,
  projects,
  webhookDeliveries,
} from "@/server/db/schema";
import { handleGithubAppWebhook } from "@/server/git/github-app/app-webhook";
import { createRemoteGithubAppInstallationReceiver } from "@/server/git/github-app/remote-webhook-fanout";
import { legacyOriginId } from "@/server/git/legacy-authority";
import {
  remoteHookRetryEnvelopeSchema,
  type RemoteHookConsumer,
  type RemoteHookRetryEnvelope,
} from "@/server/git/remote-hook-contracts";
import { recoverRemoteHookDeliveries, remoteHookDelivery } from "@/server/git/remote-hook-delivery";
import { receiveRemoteWebhook } from "@/server/git/remote-webhook-receiver";
import { createForgeRepositoryAuthority } from "@/server/integrations/forge/authority";
import { prepareLoopCreation } from "@/server/integrations/routing/metadata-authority";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";

const site = "https://unc.example";
const owner = { accountId: "account", projectId: "project" };
const original = legacyOriginId(owner);
const other = "remote-2";
const hookGeneration = randomUUID();
const appSecret = "app-secret";
const originUrl = `${site}/api/webhooks/${owner.projectId}`;
const otherUrl = `${originUrl}/${other}`;
const signedKey = Buffer.from("gitlab-test-credential", "utf8");
const gitlabSecret = `whsec_${signedKey.toString("base64")}`;
const consumer: RemoteHookConsumer = () => Promise.resolve("admitted");
let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];

vi.mock("@/server/db/client", async (original) => ({
  ...(await original<typeof import("@/server/db/client")>()),
  getDb: () => db,
}));

beforeEach(async () => {
  ({ db, pglite } = await createTestDatabase());
  await db.insert(accounts).values([
    { id: owner.accountId, slug: owner.accountId, createdAt: new Date() },
    { id: "foreign-account", slug: "foreign-account", createdAt: new Date() },
  ]);
  await db.insert(projects).values([
    { id: owner.projectId, accountId: owner.accountId, slug: owner.projectId },
    { id: "ungranted-project", accountId: owner.accountId, slug: "ungranted-project" },
    { id: "foreign-project", accountId: "foreign-account", slug: "foreign-project" },
  ]);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  resetServerEnvCache();
  await destroyTestDatabase(pglite);
});

function secret(remoteId: string, value: string) {
  return encryptAppSecret(
    { table: "project_git_remotes", column: "webhook_secret_ciphertext", rowId: remoteId },
    value,
  );
}

function request(
  url: string,
  body: string,
  key: string,
  event = "push",
  delivery = "same-delivery",
) {
  return new Request(url, {
    method: "POST",
    body,
    headers: {
      "x-github-event": event,
      "x-github-delivery": delivery,
      "x-hub-signature-256": `sha256=${createHmac("sha256", key).update(body).digest("hex")}`,
    },
  });
}

function push(id: number, url: string) {
  return JSON.stringify({ repository: { id, html_url: url } });
}

async function seedDirect() {
  await db.insert(projectGitRemotes).values([
    {
      ...owner,
      id: original,
      name: "origin",
      isDefault: true,
      repoUrl: "https://github.com/acme/a",
      repoUrlKey: "github.com/acme/a",
      defaultBranch: "main",
      gitProvider: "github",
      origin: "https://github.com",
      forgeRepoId: "70",
      state: "attached",
      webhookSecret: secret(original, "original-secret"),
      webhookId: "10",
      webhookCallbackUrl: originUrl,
      webhookRegistrarKind: "git_pat",
      webhookIntegrationId: "pat",
      webhookCredentialWitness: {
        kind: "git_pat",
        integrationId: "pat",
        lifecycleRevision: 1,
        accessRevision: 2,
        slot: { secretId: "slot", updatedAt: new Date().toISOString(), kid: "kid" },
      },
      webhookInstalledGeneration: hookGeneration,
    },
    {
      ...owner,
      id: other,
      name: "second",
      repoUrl: "https://gitlab.example/team/b",
      repoUrlKey: "gitlab.example/team/b",
      defaultBranch: "main",
      gitProvider: "gitlab",
      origin: "https://gitlab.example",
      forgeRepoId: "70",
      state: "attached",
      webhookSecret: secret(other, gitlabSecret),
      webhookId: "10",
      webhookCallbackUrl: otherUrl,
      webhookRegistrarKind: "git_pat",
      webhookIntegrationId: "pat2",
      webhookCredentialWitness: {
        kind: "git_pat",
        integrationId: "pat2",
        lifecycleRevision: 1,
        accessRevision: 2,
        slot: { secretId: "slot2", updatedAt: new Date().toISOString(), kid: "kid" },
      },
      webhookInstalledGeneration: randomUUID(),
    },
  ]);
}

function gitlabRequest(origin: string, signed = true) {
  const body = JSON.stringify({ project_id: 70, project: { id: 70, web_url: `${origin}/team/b` } });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", signedKey)
    .update(`same-delivery.${timestamp}.${body}`)
    .digest("base64");
  return new Request(otherUrl, {
    method: "POST",
    body,
    headers: {
      "x-gitlab-event": "Push Hook",
      "x-gitlab-token": gitlabSecret,
      "webhook-id": "same-delivery",
      "webhook-timestamp": timestamp,
      ...(signed ? { "webhook-signature": `v1,${signature}` } : {}),
    },
  });
}

describe("verified direct remote receiver", () => {
  it("authenticates the migrated original after changing default and isolates the same GitLab delivery id", async () => {
    await seedDirect();
    await db.transaction(async (tx) => {
      await tx
        .update(projectGitRemotes)
        .set({ isDefault: false })
        .where(eq(projectGitRemotes.id, original));
      await tx
        .update(projectGitRemotes)
        .set({ isDefault: true })
        .where(eq(projectGitRemotes.id, other));
    });
    const ingest = vi
      .fn<
        (
          db: TestDb,
          input: RemoteHookRetryEnvelope,
          consumer: RemoteHookConsumer,
        ) => Promise<"admitted">
      >()
      .mockResolvedValue("admitted");
    const upgrade = vi.fn().mockResolvedValue(undefined);
    const deps = { db, delivery: { ingest }, upgrade, consumer };
    const a = await receiveRemoteWebhook(
      request(originUrl, push(70, "https://github.com/acme/a"), "original-secret"),
      { kind: "legacy", projectId: owner.projectId },
      deps,
    );
    const b = await receiveRemoteWebhook(
      gitlabRequest("https://gitlab.example"),
      { kind: "remote", projectId: owner.projectId, remoteId: other },
      deps,
    );
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(
      ingest.mock.calls.map(([, input]) => ({
        remoteId: input.target.remoteId,
        deliveryId: input.deliveryId,
        source: input.source,
      })),
    ).toMatchObject([
      {
        remoteId: original,
        deliveryId: "same-delivery",
        source: {
          kind: "direct",
          hookId: "10",
          installedGeneration: hookGeneration,
          callback: { route: "legacy", url: originUrl },
        },
      },
      {
        remoteId: other,
        deliveryId: "same-delivery",
        source: {
          kind: "direct",
          hookId: "10",
          callback: { route: "remote", url: otherUrl },
        },
      },
    ]);
    expect(upgrade).toHaveBeenCalledTimes(2);
  });

  it("does not fall back without an attached original or treat sibling callbacks as aliases", async () => {
    await seedDirect();
    const upgrade = vi.fn().mockResolvedValue(undefined);
    const ingest = vi.fn();
    const deps = { db, delivery: { ingest }, upgrade, consumer };
    const body = push(70, "https://github.com/acme/a");
    const wrongOwner = await receiveRemoteWebhook(
      request(`${site}/api/webhooks/foreign-project/${original}`, body, "original-secret"),
      { kind: "remote", projectId: "foreign-project", remoteId: original },
      deps,
    );
    const wrongPath = await receiveRemoteWebhook(
      request(`${originUrl}/${original}`, body, "original-secret"),
      { kind: "remote", projectId: owner.projectId, remoteId: original },
      deps,
    );
    await db
      .update(projectGitRemotes)
      .set({ state: "retired", isDefault: false })
      .where(eq(projectGitRemotes.id, original));
    const retired = await receiveRemoteWebhook(
      request(originUrl, body, "original-secret"),
      { kind: "legacy", projectId: owner.projectId },
      deps,
    );
    await db.delete(projectGitRemotes).where(eq(projectGitRemotes.id, original));
    const missing = await receiveRemoteWebhook(
      request(originUrl, body, "original-secret"),
      { kind: "legacy", projectId: owner.projectId },
      deps,
    );
    expect([wrongOwner.status, wrongPath.status, retired.status, missing.status]).toEqual([
      404, 404, 404, 404,
    ]);
    expect(upgrade).not.toHaveBeenCalled();
    expect(ingest).not.toHaveBeenCalled();
  });

  it("rejects wrong immutable identity and GitLab signing downgrade before any upgrade", async () => {
    await seedDirect();
    const upgrade = vi.fn();
    const ingest = vi.fn();
    const deps = { db, delivery: { ingest }, upgrade, consumer };
    const wrongId = await receiveRemoteWebhook(
      request(originUrl, push(71, "https://github.com/acme/a"), "original-secret"),
      { kind: "legacy", projectId: owner.projectId },
      deps,
    );
    const gitlab = { kind: "remote" as const, projectId: owner.projectId, remoteId: other };
    const wrongOrigin = await receiveRemoteWebhook(
      gitlabRequest("https://another.example"),
      gitlab,
      deps,
    );
    const downgrade = await receiveRemoteWebhook(
      gitlabRequest("https://gitlab.example", false),
      gitlab,
      deps,
    );
    expect([wrongId.status, wrongOrigin.status, downgrade.status]).toEqual([404, 404, 401]);
    expect(upgrade).not.toHaveBeenCalled();
    expect(ingest).not.toHaveBeenCalled();
  });

  it("does not acknowledge stale authority as admitted", async () => {
    await seedDirect();
    const upgrade = vi.fn().mockResolvedValue(undefined);
    const ingest = vi.fn().mockResolvedValue("rejected");
    const response = await receiveRemoteWebhook(
      request(originUrl, push(70, "https://github.com/acme/a"), "original-secret"),
      { kind: "legacy", projectId: owner.projectId },
      { db, delivery: { ingest }, upgrade, consumer },
    );
    expect(response.status).toBe(404);
  });
});

it("serves both original and qualified callbacks with isolated durable retries", async () => {
  await seedDirect();
  await db
    .update(projectGitRemotes)
    .set({ isDefault: false })
    .where(eq(projectGitRemotes.id, original));
  await db
    .update(projectGitRemotes)
    .set({ isDefault: true })
    .where(eq(projectGitRemotes.id, other));
  const projectId = owner.projectId;
  const legacy = () =>
    postLegacyCallback(
      request(originUrl, push(70, "https://github.com/acme/a"), "original-secret"),
      {
        params: Promise.resolve({ projectId }),
      },
    );
  const remote = () =>
    postRemoteCallback(gitlabRequest("https://gitlab.example"), {
      params: Promise.resolve({ projectId, remoteId: other }),
    });
  expect(await (await legacy()).json()).toEqual({ status: "admitted" });
  expect(await (await remote()).json()).toEqual({ status: "admitted" });
  expect(await (await legacy()).json()).toEqual({ status: "duplicate" });
  expect(await (await remote()).json()).toEqual({ status: "duplicate" });
  expect(
    await db
      .select({ scope: webhookDeliveries.scope, remote: webhookDeliveries.remoteId })
      .from(webhookDeliveries),
  ).toEqual(
    expect.arrayContaining([
      { scope: "remote", remote: original },
      { scope: "remote", remote: other },
    ]),
  );
});

async function seedNative() {
  const template = {
    repoUrl: "https://github.com/acme/a",
    repoUrlKey: "github.com/acme/a",
    defaultBranch: "main",
    gitProvider: "github" as const,
    origin: "https://github.com",
    forgeRepoId: "70",
    state: "attached" as const,
  };
  await db.insert(projectGitRemotes).values([
    { ...template, ...owner, id: "selected", name: "origin" },
    {
      ...template,
      ...owner,
      id: "sibling",
      name: "another",
      forgeRepoId: "71",
      repoUrl: "https://github.com/acme/b",
      repoUrlKey: "github.com/acme/b",
    },
    { ...template, ...owner, id: "ungranted", name: "origin", projectId: "ungranted-project" },
    {
      ...template,
      id: "foreign",
      name: "origin",
      accountId: "foreign-account",
      projectId: "foreign-project",
    },
  ]);
  await db.insert(accountIntegrations).values({
    id: "github-installation",
    accountId: owner.accountId,
    provider: "github_app",
    externalId: "100",
    accessMode: "selected_projects",
    displayName: "GitHub",
    config: {
      targetLogin: "acme",
      targetType: "Organization",
      repositorySelection: "selected",
      suspendedAt: null,
      boundByUserId: null,
      coverageSyncedAt: null,
      capabilities: {
        events: ["push"],
        permissions: { contents: "write", workflows: "write", metadata: "read" },
        appPermissions: null,
        checkedAt: new Date().toISOString(),
      },
    },
    coverage: [
      { repoId: "70", key: "acme/a", fullName: "acme/a" },
      { repoId: "71", key: "acme/b", fullName: "acme/b" },
    ],
  });
  await db.insert(accountIntegrationProjects).values({
    ...owner,
    accountIntegrationId: "github-installation",
  });
}

const appUrl = `${site}/api/webhooks/github-app`;
const appBody = JSON.stringify({
  installation: { id: 100 },
  repository: { id: 70, html_url: "https://github.com/acme/a" },
});

function receive(event: string, admit: RemoteHookConsumer = consumer) {
  return handleGithubAppWebhook(request(appUrl, appBody, appSecret, event), {
    db,
    loadCredentials: () =>
      Promise.resolve({
        source: "env",
        appId: 7,
        slug: "unc",
        clientId: "id",
        clientSecret: "client-only",
        privateKey: "key",
        webhookSecret: appSecret,
      }),
    receiveInstallation: createRemoteGithubAppInstallationReceiver({ consumer: admit }),
  });
}

it("serves one native installation receipt without rebinding a retry after a grant change", async () => {
  stubFakeGithubAppEnv(vi.stubEnv);
  vi.stubEnv("GITHUB_APP_WEBHOOK_SECRET", appSecret);
  resetServerEnvCache();
  await seedNative();
  const native = () => postAppCallback(request(appUrl, appBody, appSecret));
  expect(await (await native()).json()).toEqual({ status: "admitted" });
  await db.delete(accountIntegrationProjects);
  expect(await (await native()).json()).toEqual({ status: "duplicate" });
  expect(
    await db
      .select({ scope: webhookDeliveries.scope, status: webhookDeliveries.status })
      .from(webhookDeliveries),
  ).toEqual([{ scope: "installation", status: "done" }]);
});

it("prepares Forge loop metadata for the chosen repository, not the connection's default", async () => {
  stubFakeGithubAppEnv(vi.stubEnv);
  resetServerEnvCache();
  await seedNative();
  await db
    .update(projectGitRemotes)
    .set({ isDefault: true })
    .where(eq(projectGitRemotes.id, "selected"));
  const authority = createForgeRepositoryAuthority("github");
  const config = {
    via: "installation",
    integrationId: "github-installation",
    repository: { host: "github.com", id: "71" },
  };
  const draft = {
    projectId: owner.projectId,
    name: "Sibling follow-up",
    action: "follow_up" as const,
    trigger: {
      provider: "github",
      eventTypes: ["github.comment.created"],
      authorityConfig: config,
    },
    config: { ownerResolver: "pr_owner", messages: {} },
  };
  const check = {
    ...owner,
    provider: "github",
    subscriptionId: randomUUID(),
    config,
    stage: "publish" as const,
    placeholderContext: {
      event: { type: "object" as const },
      payload: { type: "object" as const },
    },
  };
  await db.transaction(async (tx) => {
    await expect(authority.validateSubscriptionConfig(tx, check)).resolves.toEqual({
      refused: "connection_unbound",
    });
    const options = await authority.listConnections?.(tx, owner);
    expect(options).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ authorityConfig: config }),
        expect.objectContaining({
          authorityConfig: { ...config, repository: { host: "github.com", id: "70" } },
        }),
      ]),
    );
    expect(
      await authority.listConnections?.(tx, { ...owner, projectId: "ungranted-project" }),
    ).toEqual([]);
    await prepareLoopCreation(tx, draft);
    await expect(authority.validateSubscriptionConfig(tx, check)).resolves.toMatchObject({
      ok: true,
      normalized: config,
    });
    await expect(
      authority.validateSubscriptionConfig(tx, {
        ...check,
        config: { ...config, repository: { ...config.repository, id: "70" } },
      }),
    ).resolves.toEqual({ refused: "repository_identity_mismatch" });
  });
  await db.delete(accountIntegrationProjects);
  await expect(db.transaction((tx) => prepareLoopCreation(tx, draft))).rejects.toThrow(
    "Forge connection is no longer available for this repository",
  );
});

describe("verified GitHub installation adapter", () => {
  it("admits matching grants once and rejects changed headers without refreshing demand", async () => {
    await seedNative();
    const installation = vi.fn<NonNullable<RemoteHookConsumer["installation"]>>(
      (_tx, deliveries) => {
        expect(deliveries.map((d) => remoteHookRetryEnvelopeSchema.parse(d.input))).toMatchObject([
          {
            event: "push",
            deliveryId: "same-delivery",
            target: { ...owner, remoteId: "selected", forgeRepoId: "70" },
            source: { installationId: "100", integrationId: "github-installation" },
          },
        ]);
        return Promise.resolve();
      },
    );
    const writer = Object.assign(consumer, { installation });
    expect((await receive("push", writer)).status).toBe(200);
    expect((await receive("push", writer)).status).toBe(200);
    expect((await receive("installation", writer)).status).toBe(409);
    expect(installation).toHaveBeenCalledOnce();
    expect((await db.select().from(githubAppInstallationReconciles))[0]?.generation).toBe(2);
  });
  it("keeps a direct snapshot after rollback and retries authenticated facts without the revoked winner", async () => {
    await seedNative();
    const remoteId = "selected";
    const url = `${originUrl}/${remoteId}`;
    await db
      .update(projectGitRemotes)
      .set({
        isDefault: true,
        webhookSecret: secret(remoteId, "direct-secret"),
        webhookId: "10",
        webhookCallbackUrl: url,
        webhookRegistrarKind: "git_pat",
        webhookIntegrationId: "pat",
        webhookCredentialWitness: {
          kind: "git_pat",
          integrationId: "pat",
          lifecycleRevision: 1,
          accessRevision: 2,
          slot: { secretId: "slot", updatedAt: new Date().toISOString(), kid: "kid" },
        },
        webhookInstalledGeneration: hookGeneration,
      })
      .where(eq(projectGitRemotes.id, remoteId));
    const snapshot = { version: 1 as const, authority: null, occurrences: [] };
    const firstBind = vi.fn<NonNullable<RemoteHookConsumer["firstBind"]>>((_tx, delivery) => {
      expect(delivery.automation?.integrationId).toBe("github-installation");
      return Promise.resolve(snapshot);
    });
    const consume = vi
      .fn<RemoteHookConsumer>()
      .mockImplementationOnce(async (tx) => {
        await tx
          .update(projects)
          .set({ description: "uncommitted" })
          .where(eq(projects.id, owner.projectId));
        throw new Error("simulate transaction rollback");
      })
      .mockImplementationOnce((_tx, delivery) => {
        expect(delivery.automation).toBeNull();
        expect(delivery.input.target.remoteId).toBe(remoteId);
        expect(delivery.input.forgeRouting).toEqual(snapshot);
        return Promise.resolve("admitted");
      });
    const bound = Object.assign(consume, { firstBind });
    const res = await receiveRemoteWebhook(
      request(url, push(70, "https://github.com/acme/a"), "direct-secret"),
      { kind: "remote", projectId: owner.projectId, remoteId },
      { db, delivery: remoteHookDelivery, consumer: bound, upgrade: () => Promise.resolve() },
    );
    expect(res.status).toBe(500);
    const [row] = await db.select().from(webhookDeliveries);
    expect({ ...row?.retryRepoSnapshot, ...row?.retryFence }).toMatchObject({
      forgeRouting: snapshot,
      automationWitness: { integrationId: "github-installation", slot: null },
    });
    const [project] = await db.select().from(projects).where(eq(projects.id, owner.projectId));
    expect(project?.description).not.toBe("uncommitted");
    await db.transaction(async (tx) => {
      await tx
        .update(projectGitRemotes)
        .set({ isDefault: false })
        .where(eq(projectGitRemotes.id, remoteId));
      await tx
        .update(projectGitRemotes)
        .set({ isDefault: true })
        .where(eq(projectGitRemotes.id, "sibling"));
      await tx
        .update(accountIntegrations)
        .set({ disabledAt: new Date(), disabledReason: "uninstalled" })
        .where(eq(accountIntegrations.id, "github-installation"));
    });
    await recoverRemoteHookDeliveries(db, bound, { now: new Date(Date.now() + 60 * 60_000) });
    expect(firstBind).toHaveBeenCalledOnce();
    expect(consume).toHaveBeenCalledTimes(2);
    expect((await db.select().from(webhookDeliveries))[0]?.lastError).toBeNull();
  });
});
