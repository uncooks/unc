import { lockAccountNotDeleting } from "@/server/db/account-deletion-authority";
import { createHmac } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST } from "@/app/api/webhooks/[projectId]/[remoteId]/route";
import { appSecretFingerprint } from "@/server/app-secrets/aead";
import * as secrets from "@/server/app-secrets";
import {
  accountIntegrations,
  members,
  projectGitRemotes,
  slackInstallationSecrets,
  userPushSubscriptions,
} from "@/server/db/schema";
import {
  createSlackInstallationStorage,
  loadSlackAccountIntegration,
  mergeSlackInstallation,
} from "@/server/integrations/slack/provider-storage";
import {
  loadSlackTokenHolders,
  previewSlackAccountTeardown,
  revokeSlackBindingToken,
} from "@/server/integrations/slack/teardown";
import { e2eRouter } from "@/server/trpc/routers/e2e";
import type { TRPCContext } from "@/server/trpc/init";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { attachFixtureRepository, scaffoldTask, seedFixtureRemoteHook } from "../helpers/fixtures";
import { seedSlackAccountIntegration } from "../helpers/slack";
import { must } from "../helpers/assert";

const TOKEN = "xoxb-synthetic-shared-secret";
const SIGNING = "synthetic-signing-secret";
const OLD = `old:${"56".repeat(32)}`;
const NEW = `new:${"78".repeat(32)},${OLD}`;
let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
let f: Awaited<ReturnType<typeof scaffoldTask>>;
beforeEach(async () => {
  ({ db, pglite } = await createTestDatabase());
  f = await scaffoldTask(db, { withWorker: false });
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await destroyTestDatabase(pglite);
});
function context(userId = f.userId): TRPCContext {
  const now = new Date();
  return {
    db,
    session: {
      session: {
        id: "synthetic",
        userId,
        token: "synthetic",
        createdAt: now,
        updatedAt: now,
        expiresAt: new Date(now.getTime() + 60_000),
      },
      user: {
        id: userId,
        name: "Synthetic",
        email: "synthetic@example.test",
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      },
    },
  };
}

it("creates Slack ciphertext and decrypts each secret once at the merge boundary", async () => {
  const [parent] = await db
    .insert(accountIntegrations)
    .values({
      id: "slack",
      accountId: f.accountId,
      provider: "slack",
      displayName: "Synthetic Slack",
    })
    .returning();
  await db.transaction(async (tx) => {
    await lockAccountNotDeleting(tx, f.accountId);
    return createSlackInstallationStorage(tx, {
      accountIntegrationId: "slack",
      accountId: f.accountId,
      externalWorkspaceId: "T_SYNTHETIC",
      externalWorkspaceName: null,
      botToken: TOKEN,
      signingSecret: SIGNING,
      botUserId: "U_BOT",
      healthCheckedAt: new Date(),
      selfServeClaimEnabled: true,
      createdAt: new Date(),
    });
  });
  const stored = must((await db.select().from(slackInstallationSecrets))[0], "Slack storage");
  expect(stored.botToken).toMatch(/^as1\.test\./);
  expect(stored.signingSecret).toMatch(/^as1\.test\./);
  expect(stored.botTokenFingerprint).toBe(appSecretFingerprint(TOKEN));
  const bot = vi.spyOn(secrets, "decryptSlackBotToken");
  const signing = vi.spyOn(secrets, "decryptSlackSigningSecret");
  const merged = mergeSlackInstallation(must(parent, "Slack parent"), stored);
  expect(merged).toMatchObject({ botToken: TOKEN, signingSecret: SIGNING });
  expect(bot).toHaveBeenCalledTimes(1);
  expect(signing).toHaveBeenCalledTimes(1);
  expect(stored.botToken).toMatch(/^as1\./);
  expect(await loadSlackAccountIntegration(db, "slack")).toMatchObject({
    botToken: TOKEN,
    signingSecret: SIGNING,
  });
  expect(() =>
    mergeSlackInstallation(must(parent, "Slack parent"), {
      ...stored,
      signingSecret: stored.botToken,
    }),
  ).toThrow(secrets.AppSecretError);
});

it("finds shared Slack tokens across accounts and kids and skips revoking a live holder", async () => {
  const other = await scaffoldTask(db, { withWorker: false, taskNumber: 2, taskSlug: "other" });
  vi.stubEnv("APP_SECRETS_KEYRING", OLD);
  const first = await seedSlackAccountIntegration(db, f, {
    botToken: TOKEN,
    signingSecret: SIGNING,
  });
  vi.stubEnv("APP_SECRETS_KEYRING", NEW);
  const second = await seedSlackAccountIntegration(db, other, {
    botToken: TOKEN,
    signingSecret: SIGNING,
  });
  const unrelated = await seedSlackAccountIntegration(db, f, {
    botToken: "different-token",
    externalWorkspaceId: "T_OTHER",
  });
  const holders = await loadSlackTokenHolders(db, TOKEN);
  expect(holders.map((row) => row.id).sort()).toEqual([first.id, second.id].sort());
  expect(holders.some((row) => row.id === unrelated.id)).toBe(false);
  expect(await previewSlackAccountTeardown(db, f.accountId)).toEqual({
    hasSlackBindings: true,
    willRevokeAllTokens: false,
  });
  await db
    .update(accountIntegrations)
    .set({ disabledAt: new Date(), disabledReason: "disconnected" })
    .where(eq(accountIntegrations.id, first.id));
  const factory = vi.fn(() => ({
    authRevoke: vi.fn(() => Promise.resolve({ revoked: true })),
  }));
  expect(await revokeSlackBindingToken(db, first, { clientFactory: factory })).toEqual({
    kind: "skipped_shared",
  });
  expect(factory).not.toHaveBeenCalled();
  await db
    .update(accountIntegrations)
    .set({ disabledAt: new Date(), disabledReason: "disconnected" })
    .where(eq(accountIntegrations.id, second.id));
  expect(await previewSlackAccountTeardown(db, f.accountId)).toEqual({
    hasSlackBindings: true,
    willRevokeAllTokens: true,
  });
  expect(await revokeSlackBindingToken(db, first, { clientFactory: factory })).toEqual({
    kind: "revoked",
  });
  expect(factory).toHaveBeenCalledOnce();
});

it.each(["github", "gitlab"] as const)(
  "verifies %s with the decrypted exact remote webhook secret and rejects wrong credentials",
  async (provider) => {
    const secret = "synthetic-forge-secret";
    const repoUrl =
      provider === "github" ? "https://github.com/o/secret" : "https://gitlab.com/o/secret";
    const remote = await attachFixtureRepository(db, f, {
      repoUrl,
      forgeRepoId: "7",
      name: "secret-hook",
    });
    const target = await seedFixtureRemoteHook(
      db,
      { accountId: f.accountId, projectId: f.projectId, remoteId: remote.id },
      secret,
    );
    const body = JSON.stringify(
      provider === "github"
        ? { repository: { id: 7, html_url: repoUrl } }
        : { project_id: 7, project: { id: 7, web_url: repoUrl } },
    );
    async function deliver(value: string) {
      const headers: Record<string, string> =
        provider === "github"
          ? {
              "x-github-event": "ping",
              "x-hub-signature-256": `sha256=${createHmac("sha256", value).update(body).digest("hex")}`,
            }
          : { "x-gitlab-event": "System Hook", "x-gitlab-token": value };
      return POST(
        new Request(target.url, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body,
        }),
        { params: Promise.resolve({ projectId: f.projectId, remoteId: remote.id }) },
      );
    }
    expect((await deliver(secret)).status).toBe(200);
    expect((await deliver("wrong-secret")).status).toBe(401);
    expect(
      (await db.select().from(projectGitRemotes).where(eq(projectGitRemotes.id, remote.id)))[0]
        ?.webhookSecret,
    ).toMatch(/^as1\.test\./);
  },
);

it("inspector requires PGlite mode, authentication, membership and matching project account", async () => {
  const caller = e2eRouter.createCaller(context());
  await expect(caller.inspectAppSecrets({ accountId: f.accountId })).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  vi.stubEnv("E2E_DB", "pglite");
  await expect(
    e2eRouter.createCaller({ db, session: null }).inspectAppSecrets({ accountId: f.accountId }),
  ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  const other = await scaffoldTask(db, { withWorker: false, taskNumber: 2, taskSlug: "other" });
  await expect(
    e2eRouter.createCaller(context(other.userId)).inspectAppSecrets({ accountId: f.accountId }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await db.insert(members).values({
    id: "cross-member",
    userId: f.userId,
    organizationId: other.accountId,
    role: "member",
    createdAt: new Date(),
  });
  await expect(
    caller.inspectAppSecrets({ accountId: f.accountId, projectId: other.projectId }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(
    caller.inspectAppSecrets({ accountId: f.accountId, projectId: "missing" }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  await seedSlackAccountIntegration(db, f, { botToken: TOKEN });
  for (const [id, userId] of [
    ["mine", f.userId],
    ["theirs", other.userId],
  ] as const) {
    const endpoint = `https://push.example.test/${id}`;
    await db.insert(userPushSubscriptions).values({
      id,
      userId,
      endpoint,
      p256dh: "public",
      auth: secrets.encryptPushAuth(endpoint, "synthetic-auth"),
    });
  }
  const inspected = await caller.inspectAppSecrets({
    accountId: f.accountId,
    projectId: f.projectId,
  });
  expect(inspected.slack[0]?.botToken).toMatch(/^as1\.test\./);
  expect(inspected.projects.map((row) => row.id)).toEqual([f.projectId]);
  expect(inspected.pushSubscriptions.map((row) => row.id)).toEqual(["mine"]);
});
