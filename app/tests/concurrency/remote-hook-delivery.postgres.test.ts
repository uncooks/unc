import { createHash, createHmac, randomUUID } from "node:crypto";
import { and, eq, like, ne } from "drizzle-orm";
import { gitTokenBinding } from "@/lib/sealed-secret";
import { taskCreationPolicy, withTaskExecutionPolicy } from "@/lib/task-policy";
import { ulid } from "ulid";
import type { JsonObject } from "@/lib/json-value";
import { encryptAppSecret } from "@/server/app-secrets";
import { setTestDb, type AppDb } from "@/server/db/client";
import { getForgeTokenMinter } from "@/server/git/forge-token-minter";
import { handleGithubAppWebhook } from "@/server/git/github-app/app-webhook";
import { createRemoteGithubAppInstallationReceiver } from "@/server/git/github-app/remote-webhook-fanout";
import { createGitPat } from "@/server/git/pat-lifecycle";
import { setDefaultProjectRemote } from "@/server/git/project-remotes";
import { lockRemoteCoverage, requireRemoteSelection } from "@/server/git/remote-connection";
import { receiveRemoteWebhook } from "@/server/git/remote-webhook-receiver";
import { WEBHOOK_EVENTS_VERSION } from "@/server/git/webhook-setup";
import {
  connectRemoteForgeAutomation,
  getRemoteForgeAutomationStatus,
} from "@/server/integrations/forge/automation";
import { forgeConnectionKey, forgeSeedSystemKey } from "@/server/integrations/forge/contracts";
import { prepareForgeRemoteAuthority } from "@/server/integrations/forge/remote-authority";
import { createForgeRemoteIngress } from "@/server/integrations/forge/remote-ingress";
import { forgeRoutingEvidenceSchema } from "@/server/integrations/forge/remote-ingress-contracts";
import { withForgeRemotePublication } from "@/server/integrations/forge/remote-publication";
import { setForgeRepositoryDefaultProject } from "@/server/integrations/routing/admission";
import { createLoop, publishLoopRevision } from "@/server/integrations/routing/loop-publication";
import {
  prepareLoopCreation,
  prepareLoopRevision,
  prepareLoopSeed,
} from "@/server/integrations/routing/metadata-authority";
import { processIntegrationDelivery } from "@/server/integrations/routing/processor";
import { ensureRoutingProviders } from "@/server/integrations/routing/providers";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { authorityForRuntime, markRuntimeReady } from "@/server/runtime/connection";
import {
  controlPlaneToRuntimeMessageSchema,
  RUNTIME_PROTOCOL_VERSION,
  type ProviderOperation,
} from "@/server/runtime/protocol";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  accountIntegrationProjects,
  accountIntegrations,
  accounts,
  agents,
  artifacts,
  credentialAccounts,
  gitPushRequests,
  integrationInbox,
  integrationInboxDeliveries,
  integrationReceipts,
  members,
  projects,
  projectGitRemotes,
  projectLoops,
  roles,
  taskChannels,
  taskEffects,
  taskInputMailbox,
  taskSubscriptions,
  tasks,
  users,
  webhookDeliveries,
  webhookInstallationTargets,
  workflows,
} from "@/server/db/schema";
import { lockAccountDeletionAuthority } from "@/server/db/account-deletion-authority";
import {
  expireRemoteHookDeliveries,
  recoverRemoteHookDeliveries,
  remoteHookDelivery,
} from "@/server/git/remote-hook-delivery";
import { legacyOriginId } from "@/server/git/legacy-authority";
import type {
  RemoteHookConsumer,
  RemoteHookInstallationEnvelope,
  RemoteHookRetryEnvelope,
  RemoteHookTarget,
} from "@/server/git/remote-hook-contracts";
import { WebhookDeliveryConflictError } from "@/server/git/webhook-deliveries";
import { RETRY_GIVE_UP_MS } from "@/server/retry-policy";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { must } from "../helpers/assert";
import { FAKE_GITHUB_APP_CREDENTIALS, stubFakeGithubAppEnv } from "../helpers/fake-github-app";
import { installTriggerGate } from "../helpers/postgres-lock-probes";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { signalEnvelope } from "../helpers/runtime-signal";
import WebSocket from "../helpers/runtime-test-websocket";
import { startRuntimeWsTestServer } from "../helpers/runtime-ws-server";
import { sealTestSecret } from "../helpers/secrets";

const accountId = "hook-account";
const now = () => new Date();
const generation = "00000000-0000-4000-8000-000000000033";
const hash = "a".repeat(64);

describePostgres("remote webhook transport", () => {
  let env: PostgresTestEnv;
  let first: PostgresSession;
  let second: PostgresSession;

  beforeEach(async () => {
    env = await createPostgresTestEnv({ label: "remote_hook_delivery", schema: { kind: "app" } });
    first = await env.session("first");
    second = await env.session("second");
    await first.db.insert(accounts).values({ id: accountId, slug: accountId, createdAt: now() });
  });

  afterEach(() => env.destroy());

  async function remote(
    projectId: string,
    remoteId: string,
    repo: string,
    provider: "github" | "gitlab" = "github",
    repoId = "100",
  ) {
    await first.db
      .insert(projects)
      .values({ id: projectId, accountId, slug: projectId })
      .onConflictDoNothing();
    const origin = provider === "github" ? "https://github.com" : "https://gitlab.com";
    const repoUrl = `${origin}/org/${repo}`;
    const target: RemoteHookTarget = {
      projectId,
      remoteId,
      accountId,
      repoUrl,
      origin,
      provider,
      forgeRepoId: repoId,
    };
    const isLegacy = legacyOriginId(target) === remoteId;
    const url = `https://unc.example/api/webhooks/${projectId}${isLegacy ? "" : `/${remoteId}`}`;
    await first.db.insert(projectGitRemotes).values({
      id: remoteId,
      projectId,
      accountId,
      repoUrl,
      origin,
      gitProvider: provider,
      forgeRepoId: repoId,
      defaultBranch: "main",
      name: `repo-${repo}`,
      repoUrlKey: new URL(repoUrl).host + new URL(repoUrl).pathname,
      state: "attached",
      webhookSecret: "opaque",
      webhookId: "1",
      webhookCallbackUrl: url,
      webhookRegistrarKind: "git_pat",
      webhookIntegrationId: "exact-registrar",
      webhookInstalledGeneration: generation,
      webhookCredentialWitness: {
        kind: "git_pat",
        integrationId: "exact-registrar",
        accessRevision: 0,
        lifecycleRevision: 0,
        slot: { secretId: "slot", updatedAt: now().toISOString(), kid: "key" },
      },
    });
    return { target, url, isLegacy };
  }

  function direct(
    row: Awaited<ReturnType<typeof remote>>,
    deliveryId = "same-id",
  ): RemoteHookRetryEnvelope {
    const { target, url, isLegacy } = row;
    return {
      version: 1,
      deliveryId,
      target,
      bodySha256: hash,
      event: "push",
      action: null,
      receivedAt: now().toISOString(),
      payload:
        target.provider === "github"
          ? { repository: { id: Number(target.forgeRepoId) } }
          : { project_id: Number(target.forgeRepoId) },
      source: {
        kind: "direct",
        hookId: "1",
        callback: { route: isLegacy ? "legacy" : "remote", url },
        installedGeneration: generation,
      },
    };
  }

  async function app(id = "installation", externalId = "42") {
    await first.db.insert(accountIntegrations).values({
      id,
      accountId,
      provider: "github_app",
      externalId,
      accessMode: "all_projects",
      displayName: "GitHub App",
      config: {
        targetLogin: "org",
        targetType: "Organization",
        repositorySelection: "selected",
        suspendedAt: null,
        boundByUserId: null,
        coverageSyncedAt: now().toISOString(),
        capabilities: {
          checkedAt: now().toISOString(),
          events: ["push"],
          appPermissions: null,
          permissions: { contents: "write", workflows: "write", metadata: "read" },
        },
      },
      coverage: [{ fullName: "org/shared", key: "org/shared", repoId: "100" }],
    });
  }

  function installation(
    deliveryId: string,
  ): RemoteHookInstallationEnvelope & { deliveryId: string } {
    return {
      version: 1,
      deliveryId,
      installationId: "42",
      event: "push",
      action: null,
      bodySha256: hash,
      payload: { installation: { id: 42 }, repository: { id: 100 } },
      receivedAt: now().toISOString(),
    };
  }

  function candidate(
    { installationId, ...envelope }: ReturnType<typeof installation>,
    target: RemoteHookTarget,
  ): RemoteHookRetryEnvelope {
    return {
      ...envelope,
      target,
      source: {
        kind: "installation",
        integrationId: "installation",
        installationId,
        lifecycleRevision: 0,
        accessRevision: 0,
      },
    };
  }

  const admit = (() => Promise.resolve("admitted")) satisfies RemoteHookConsumer;

  it("isolates matching direct IDs on GitHub and GitLab and rolls back a failed consumer", async () => {
    const original = legacyOriginId({ accountId, projectId: "p" });
    const github = await remote("p", original, "a");
    const gitlab = await remote("p", "r2", "b", "gitlab", "101");
    await first.db
      .update(projectGitRemotes)
      .set({ isDefault: true })
      .where(eq(projectGitRemotes.id, gitlab.target.remoteId));
    await first.db.insert(webhookDeliveries).values({
      id: "history",
      scope: "project",
      projectId: "p",
      deliveryId: "same-id",
      event: "push",
      bodySha256: hash,
      status: "done",
      completedAt: now(),
    });

    const fail: RemoteHookConsumer = async (tx) => {
      await tx.update(projects).set({ description: "not committed" }).where(eq(projects.id, "p"));
      throw new Error("consumer failed");
    };
    await expect(remoteHookDelivery.ingest(first.db, direct(github), fail)).rejects.toThrow(
      "consumer failed",
    );
    expect(
      await first.query<{ description: string | null }>(
        "SELECT description FROM projects WHERE id='p'",
      ),
    ).toEqual([{ description: null }]);
    expect(
      await first.db.transaction((tx) => remoteHookDelivery.hasPending(tx, github.target)),
    ).toBe(true);
    expect(
      await first.db.transaction((tx) => remoteHookDelivery.hasPending(tx, gitlab.target)),
    ).toBe(false);
    expect(await remoteHookDelivery.ingest(first.db, direct(gitlab), admit)).toBe("admitted");
    expect(await remoteHookDelivery.ingest(first.db, direct(github), admit)).toBe("admitted");
    expect(await remoteHookDelivery.ingest(first.db, direct(github), admit)).toBe("duplicate");
    await expect(
      remoteHookDelivery.ingest(first.db, { ...direct(github), bodySha256: "b".repeat(64) }, admit),
    ).rejects.toBeInstanceOf(WebhookDeliveryConflictError);
  });

  it("replays direct evidence with the same automation winner, and never expands a null witness", async () => {
    const a = await remote("a", "ra", "shared");
    const fail: RemoteHookConsumer = () => Promise.reject(new Error("pause admission"));
    const noWinner = {
      ...direct(a, "no-winner"),
      automationWitness: {
        kind: "github_app",
        integrationId: "installation",
        installationId: "42",
        lifecycleRevision: 0,
        accessRevision: 0,
      },
    } satisfies RemoteHookRetryEnvelope;
    await expect(remoteHookDelivery.ingest(first.db, noWinner, fail)).rejects.toThrow(
      "pause admission",
    );
    await app();
    expect(
      await remoteHookDelivery.ingest(first.db, noWinner, (_, delivery) => {
        expect(delivery.input.automationWitness).toBeNull();
        expect(delivery.automation).toBeNull();
        return Promise.resolve("admitted");
      }),
    ).toBe("admitted");

    const same = direct(a, "same-winner");
    await expect(remoteHookDelivery.ingest(first.db, same, fail)).rejects.toThrow(
      "pause admission",
    );
    await first.db
      .update(accountIntegrations)
      .set({ lifecycleRevision: 4, accessRevision: 6 })
      .where(eq(accountIntegrations.id, "installation"));
    const [sameReceipt] = await first.db
      .select()
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.deliveryId, same.deliveryId));
    const replayAt = must(sameReceipt?.nextAttemptAt, "same-winner replay");
    expect(
      await recoverRemoteHookDeliveries(
        first.db,
        (_, delivery) => {
          expect(delivery.input.automationWitness).toMatchObject({
            integrationId: "installation",
            lifecycleRevision: 0,
            accessRevision: 0,
          });
          expect(delivery.automation).toMatchObject({
            integrationId: "installation",
            lifecycleRevision: 4,
            accessRevision: 6,
          });
          return Promise.resolve("admitted");
        },
        { now: replayAt },
      ),
    ).toEqual({ retried: 1, failed: 0 });

    const lost = direct(a, "lost-winner");
    await expect(remoteHookDelivery.ingest(first.db, lost, fail)).rejects.toThrow(
      "pause admission",
    );
    await first.db.delete(accountIntegrations).where(eq(accountIntegrations.id, "installation"));
    await app("replacement", "43");
    const consumer = vi.fn(admit);
    expect(await remoteHookDelivery.ingest(first.db, lost, consumer)).toBe("rejected");
    expect(consumer).not.toHaveBeenCalled();
    const [rejected] = await first.db
      .select()
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.deliveryId, lost.deliveryId));
    expect(rejected).toMatchObject({ status: "done", remoteOutcome: "rejected" });
    expect(rejected?.remoteRetry?.automationWitness?.integrationId).toBe("installation");
  });

  it("does not rediscover a completed historical installation delivery", async () => {
    const envelope = installation("legacy-installation-receipt");
    await first.db.insert(webhookDeliveries).values({
      id: "legacy-installation-receipt",
      scope: "installation",
      installationId: envelope.installationId,
      deliveryId: envelope.deliveryId,
      event: envelope.event,
      bodySha256: envelope.bodySha256,
      status: "done",
      completedAt: now(),
    });
    const discovery = vi.fn(() =>
      Promise.reject(new Error("completed receipt must not rediscover")),
    );
    const consumer = vi.fn(admit);
    expect(await remoteHookDelivery.fanout(first.db, envelope, discovery, consumer)).toBe(
      "duplicate",
    );
    await expect(
      remoteHookDelivery.fanout(first.db, { ...envelope, event: "different" }, discovery, consumer),
    ).rejects.toBeInstanceOf(WebhookDeliveryConflictError);
    expect(discovery).not.toHaveBeenCalled();
    expect(consumer).not.toHaveBeenCalled();
    const [receipt] = await first.db.select().from(webhookDeliveries);
    expect(receipt?.installationFanout).toBeNull();
    expect(await first.db.select().from(webhookInstallationTargets)).toEqual([]);
  });

  it("keeps the first recipients during backoff and refreshes the same winning source on resend", async () => {
    await app();
    const a = await remote("a", "ra", "shared");
    const b = await remote("b", "rb", "shared");
    const envelope = installation("installation-delivery");
    const calls: string[] = [];
    await expect(
      remoteHookDelivery.fanout(
        first.db,
        envelope,
        [candidate(envelope, a.target), candidate(envelope, b.target)],
        (_, { input }) => {
          calls.push(input.target.remoteId);
          if (input.target.remoteId === "rb") return Promise.reject(new Error("target failed"));
          return Promise.resolve("admitted");
        },
      ),
    ).rejects.toThrow("target failed");
    expect(calls).toEqual(["ra", "rb"]);
    expect(await first.db.transaction((tx) => remoteHookDelivery.hasPending(tx, a.target))).toBe(
      false,
    );
    expect(await first.db.transaction((tx) => remoteHookDelivery.hasPending(tx, b.target))).toBe(
      true,
    );
    const [row] = await first.db.select().from(webhookDeliveries);
    const started = must(row?.retryFirstFailedAt, "bound failure");
    expect(
      await expireRemoteHookDeliveries(first.db, {
        now: new Date(started.getTime() + RETRY_GIVE_UP_MS - 1000),
      }),
    ).toBe(0);
    expect(await first.db.select().from(webhookInstallationTargets)).toHaveLength(2);

    await remote("new", "r-new", "shared");
    await first.db
      .update(accountIntegrations)
      .set({ lifecycleRevision: 4, accessRevision: 6 })
      .where(eq(accountIntegrations.id, "installation"));
    const discover = vi.fn(() => Promise.reject(new Error("redelivery must not rediscover")));
    const resumed: string[] = [];
    expect(
      await remoteHookDelivery.fanout(first.db, envelope, discover, (_, { input, automation }) => {
        resumed.push(input.target.remoteId);
        expect(automation).toMatchObject({
          kind: "github_app",
          integrationId: "installation",
          lifecycleRevision: 4,
          accessRevision: 6,
        });
        expect(input.source).toMatchObject({
          kind: "installation",
          lifecycleRevision: 4,
          accessRevision: 6,
        });
        return Promise.resolve("admitted");
      }),
    ).toBe("admitted");
    expect(discover).not.toHaveBeenCalled();
    expect(resumed).toEqual(["rb"]);
    const witness = must(
      (
        await first.db
          .select()
          .from(webhookInstallationTargets)
          .where(eq(webhookInstallationTargets.remoteId, "rb"))
      )[0],
      "saved target",
    );
    expect(witness.source.lifecycleRevision).toBe(0);
    expect(witness.sourceWitness?.lifecycleRevision).toBe(4);
  });

  it("compares immutable first inputs before a stale parent claim can be taken over", async () => {
    await app();
    const a = await remote("a", "ra", "shared");
    const envelope = installation("first-input");
    const entered = barrier();
    const release = barrier();
    const delivery = remoteHookDelivery.fanout(
      first.db,
      envelope,
      [candidate(envelope, a.target)],
      async () => {
        entered.release();
        await release.wait;
        return "admitted";
      },
    );
    await entered.wait;
    try {
      const discover = vi.fn(() => Promise.resolve([]));
      await expect(
        remoteHookDelivery.fanout(second.db, { ...envelope, event: "different" }, discover, admit),
      ).rejects.toBeInstanceOf(WebhookDeliveryConflictError);
      expect(discover).not.toHaveBeenCalled();
    } finally {
      release.release();
      await delivery;
    }
  });

  it("rejects mismatched takeover before the first target and cancels only one initial recipient", async () => {
    await app();
    const a = await remote("a", "ra", "shared");
    const b = await remote("b", "rb", "shared");
    const { deliveryId, ...envelope } = installation("expired-lease");
    await first.db.insert(webhookDeliveries).values({
      id: "bound-parent",
      scope: "installation",
      installationId: envelope.installationId,
      event: envelope.event,
      deliveryId,
      bodySha256: envelope.bodySha256,
      installationFanout: envelope,
      status: "claimed",
      claimToken: "abandoned",
      leaseUntil: new Date(0),
    });
    for (const { target } of [a, b]) {
      await first.db.insert(webhookInstallationTargets).values({
        receiptId: "bound-parent",
        installationId: envelope.installationId,
        accountId,
        projectId: target.projectId,
        remoteId: target.remoteId,
        target,
        source: {
          kind: "installation",
          installationId: envelope.installationId,
          integrationId: "installation",
          lifecycleRevision: 0,
          accessRevision: 0,
        },
      });
    }
    const seen: string[] = [];
    const consumer: RemoteHookConsumer = (_, { input }) => {
      seen.push(input.target.remoteId);
      return Promise.resolve("admitted");
    };
    const discover = vi.fn(() => Promise.reject(new Error("first binding already stored")));
    await expect(
      remoteHookDelivery.fanout(
        second.db,
        { ...envelope, deliveryId, bodySha256: "b".repeat(64) },
        discover,
        consumer,
      ),
    ).rejects.toBeInstanceOf(WebhookDeliveryConflictError);
    expect(seen).toEqual([]);

    await first.db.transaction(async (tx) => {
      await lockAccountDeletionAuthority(tx, accountId);
      await tx
        .update(projects)
        .set({ canvasDeletionStartedAt: now() })
        .where(eq(projects.id, a.target.projectId));
      await remoteHookDelivery.cancelForDeletion(tx, a.target);
      expect(await remoteHookDelivery.hasPending(tx, a.target)).toBe(false);
      expect(await remoteHookDelivery.hasPending(tx, b.target)).toBe(true);
    });
    await first.db.delete(projects).where(eq(projects.id, a.target.projectId));
    expect(
      await remoteHookDelivery.fanout(second.db, { ...envelope, deliveryId }, discover, consumer),
    ).toBe("admitted");
    expect(discover).not.toHaveBeenCalled();
    expect(seen).toEqual(["rb"]);
    expect(
      await first.query<{ remote_id: string; outcome: string; project_id: string | null }>(
        "SELECT remote_id, outcome, project_id FROM webhook_installation_targets ORDER BY remote_id",
      ),
    ).toEqual([
      { remote_id: "ra", outcome: "deletion_cancelled", project_id: null },
      { remote_id: "rb", outcome: "admitted", project_id: "b" },
    ]);
  });

  it("rejects a revoked original installation without substitution, and exhausts only due work", async () => {
    await app();
    const a = await remote("a", "ra", "shared");
    const fail: RemoteHookConsumer = () => Promise.reject(new Error("retry me"));
    const revoked = installation("revoke");
    await expect(
      remoteHookDelivery.fanout(first.db, revoked, [candidate(revoked, a.target)], fail),
    ).rejects.toThrow("retry me");
    await first.db
      .update(accountIntegrations)
      .set({ coverage: [], lifecycleRevision: 1 })
      .where(eq(accountIntegrations.id, "installation"));
    const never = vi.fn(admit);
    expect(await remoteHookDelivery.fanout(first.db, revoked, [], never)).toBe("rejected");
    expect(await remoteHookDelivery.fanout(first.db, revoked, [], never)).toBe("rejected");
    expect(never).not.toHaveBeenCalled();
    expect((await first.db.select().from(webhookInstallationTargets))[0]?.outcome).toBe("rejected");

    const b = await remote("b", "rb", "other", "gitlab", "105");
    await first.db
      .update(accountIntegrations)
      .set({
        coverage: [{ fullName: "org/shared", key: "org/shared", repoId: "100" }],
        lifecycleRevision: 2,
      })
      .where(eq(accountIntegrations.id, "installation"));
    const stranded = installation("stranded");
    await expect(
      remoteHookDelivery.fanout(first.db, stranded, [candidate(stranded, a.target)], fail),
    ).rejects.toThrow("retry me");
    await expect(remoteHookDelivery.ingest(first.db, direct(b), fail)).rejects.toThrow("retry me");
    const [row] = await first.db
      .select()
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.deliveryId, "stranded"));
    const started = must(row?.retryFirstFailedAt, "failed installation");
    const deadline = new Date(started.getTime() + RETRY_GIVE_UP_MS);
    await first.db
      .update(webhookDeliveries)
      .set({ nextAttemptAt: new Date(deadline.getTime() + 1000) })
      .where(eq(webhookDeliveries.deliveryId, "same-id"));

    expect(await recoverRemoteHookDeliveries(first.db, never, { now: deadline })).toEqual({
      retried: 1,
      failed: 0,
    });
    expect(never).not.toHaveBeenCalled();
    expect(await first.db.transaction((tx) => remoteHookDelivery.hasPending(tx, a.target))).toBe(
      false,
    );
    expect(await first.db.transaction((tx) => remoteHookDelivery.hasPending(tx, b.target))).toBe(
      true,
    );
    expect(await expireRemoteHookDeliveries(first.db, { now: deadline })).toBe(1); // only the earlier terminal delivery
    const [terminal] = await first.db
      .select()
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.deliveryId, "stranded"));
    expect(terminal?.remoteOutcome).toBe("exhausted");
    expect(await remoteHookDelivery.fanout(first.db, stranded, [], never)).toBe("rejected");
  });

  it("holds the remote retirement fence through replay, then rejects late enqueue", async () => {
    const a = await remote("a", "ra", "one");
    const payload = direct(a);
    await expect(
      remoteHookDelivery.ingest(first.db, payload, () => Promise.reject(new Error("first failed"))),
    ).rejects.toThrow("first failed");
    const [row] = await first.db.select().from(webhookDeliveries);
    const replayAt = must(row?.nextAttemptAt, "scheduled replay");
    const entered = barrier();
    const release = barrier();
    const replay = recoverRemoteHookDeliveries(
      first.db,
      async () => {
        entered.release();
        await release.wait;
        return "admitted";
      },
      { now: replayAt },
    );
    await entered.wait;
    const retiring = second.db.transaction(async (tx) => {
      await lockAccountDeletionAuthority(tx, accountId);
      expect(await remoteHookDelivery.hasPending(tx, a.target)).toBe(false);
      await tx
        .update(projectGitRemotes)
        .set({ state: "retiring" })
        .where(eq(projectGitRemotes.id, a.target.remoteId));
    });
    try {
      await env.waitUntilBlockedBy([second], first);
    } finally {
      release.release();
    }
    expect(await replay).toEqual({ retried: 1, failed: 0 });
    await retiring;
    const never = vi.fn(admit);
    expect(await remoteHookDelivery.ingest(first.db, direct(a, "late-delivery"), never)).toBe(
      "rejected",
    );
    expect(never).not.toHaveBeenCalled();
    expect(await first.db.select().from(webhookDeliveries)).toHaveLength(1);
  });

  it("serializes receipt admission with retirement and cancels only the deleted remote's work", async () => {
    const a = await remote("a", "ra", "one");
    const b = await remote("b", "rb", "two", "gitlab", "101");
    const entered = barrier();
    const release = barrier();
    const delivery = remoteHookDelivery.ingest(first.db, direct(a), async () => {
      entered.release();
      await release.wait;
      throw new Error("failed under owner lock");
    });
    const failed = expect(delivery).rejects.toThrow("failed under owner lock");
    await entered.wait;
    const retiring = second.db.transaction((tx) => remoteHookDelivery.hasPending(tx, a.target));
    try {
      await env.waitUntilBlockedBy([second], first);
    } finally {
      release.release();
    }
    await failed;
    expect(await retiring).toBe(true);
    await expect(
      remoteHookDelivery.ingest(first.db, direct(b), () =>
        Promise.reject(new Error("second failed")),
      ),
    ).rejects.toThrow("second failed");
    await first.db.transaction(async (tx) => {
      await lockAccountDeletionAuthority(tx, accountId);
      await tx
        .update(projects)
        .set({ canvasDeletionStartedAt: now() })
        .where(eq(projects.id, a.target.projectId));
      await remoteHookDelivery.cancelForDeletion(tx, a.target);
      expect(await remoteHookDelivery.hasPending(tx, a.target)).toBe(false);
    });
    expect(await remoteHookDelivery.ingest(first.db, direct(a), admit)).toBe("rejected");
    expect(await first.db.transaction((tx) => remoteHookDelivery.hasPending(tx, b.target))).toBe(
      true,
    );
  });

  describePostgres("composed Forge routing", () => {
    const userId = "forge-writer";
    const actor = { id: 77, login: userId, type: "User" };
    const repoUrl = "https://github.com/org/shared";
    const origin = new URL(repoUrl).origin;
    const repoId = "100";
    const directSecret = "signed-direct-test-secret";
    const headSha = "f".repeat(40);
    const baseBranch = "release/pr-base";
    const headBranch = "contributor/patch";
    const itemRepo = { id: Number(repoId), html_url: repoUrl, full_name: "org/shared" };
    const revisionTime = "2026-10-20T10:00:00.000Z";
    type Remote = Awaited<ReturnType<typeof remote>>;
    let consumer: ReturnType<typeof createForgeRemoteIngress>;
    let runtimeId: string;
    let closeRuntime: (() => Promise<void>) | undefined;
    let operations: { repoUrl: string; op: ProviderOperation }[];

    beforeEach(async () => {
      ensureRoutingProviders();
      stubFakeGithubAppEnv(vi.stubEnv);
      consumer = createForgeRemoteIngress();
      operations = [];
      await first.db.insert(users).values({
        id: userId,
        name: "Forge Writer",
        email: "forge-writer@example.test",
      });
      await first.db.insert(members).values({
        id: "forge-writer-member",
        organizationId: accountId,
        userId,
        role: "owner",
        createdAt: now(),
      });
      await first.db.insert(credentialAccounts).values({
        id: "forge-writer-linked",
        userId,
        accountId: String(actor.id),
        providerId: "github",
        forgeLogin: actor.login,
      });
      const runtime = await createTestRuntime(first.db, { accountId });
      runtimeId = runtime.runtimeId;
      setTestDb((await env.session("owning runtime")).db);
      vi.spyOn(getForgeTokenMinter(), "mintInstallationToken").mockImplementation(
        (_installation, options) =>
          Promise.resolve({
            token: "fake-installation-token",
            expiresAt: new Date(Date.now() + 60_000),
            permissions: {
              contents: "write",
              metadata: "read",
              pull_requests: "write",
              issues: "write",
            },
            repositorySelection: "selected",
            repositoryIds: [...(options?.repositoryIds ?? [Number(repoId)])],
          }),
      );
      const server = await startRuntimeWsTestServer();
      closeRuntime = server.close;
      const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws/runtime`);
      await new Promise<void>((resolve, reject) => {
        ws.once("open", resolve);
        ws.once("error", reject);
      });
      ws.on("message", (data) => {
        const bytes = Buffer.isBuffer(data)
          ? data
          : Array.isArray(data)
            ? Buffer.concat(data)
            : Buffer.from(data);
        const frame = controlPlaneToRuntimeMessageSchema.safeParse(
          JSON.parse(bytes.toString("utf8")),
        );
        if (!frame.success) return;
        const { command, commandId } = frame.data;
        if (command.type !== "ProviderOp") return;
        operations.push({ repoUrl: command.repoUrl, op: command.op });
        const op = command.op;
        const value =
          op.type === "verifyGitPatRepository"
            ? {
                gitProvider: "github",
                repoId,
                repoUrl,
                owner: { userId: String(actor.id), login: actor.login, email: null },
                expiresAt: null,
                membershipExpiresAt: null,
              }
            : op.type === "getCollaboratorPermission"
              ? {
                  permission: "write",
                  userId: String(actor.id),
                }
              : op.type === "getPullRequestTarget"
                ? {
                    id: "987",
                    number: op.number,
                    state: "open",
                    webUrl: `${repoUrl}/pull/${op.number}`,
                    mergeable: true,
                    targetBranch: baseBranch,
                    headBranch,
                    headSha,
                    headRepository: { id: repoId, fullPath: "org/shared" },
                    mergeCommitSha: null,
                    mergedAt: null,
                  }
                : null;
        ws.send(
          JSON.stringify({
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId,
            accepted: true,
            result: value
              ? { ok: true, value }
              : {
                  ok: false,
                  error: { class: "invalid", message: "unexpected fixture operation" },
                },
          }),
        );
      });
      ws.send(
        JSON.stringify(
          signalEnvelope({
            type: "Handshake",
            store: { encrypted: false, tokenKid: null },
            connectionId: randomUUID(),
            ...runtime,
            version: "test",
            availableAdapters: [
              { id: "claude", name: "Claude", models: [{ id: "sonnet", efforts: [] }] },
            ],
            capabilities: ["repository-bound-reads-v1"],
          }),
        ),
      );
      await ws.waitForAdmission();
      const session = must(authorityForRuntime(runtimeId), "ready owning runtime");
      markRuntimeReady(runtimeId, session.connectionId, session.activeConnectionSeq);
    });

    afterEach(async () => {
      try {
        await closeRuntime?.();
      } finally {
        closeRuntime = undefined;
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
        setTestDb(null);
      }
    });

    async function installApp(projectIds: string[], id = "installation", externalId = "42") {
      await app(id, externalId);
      await first.query(
        `UPDATE account_integrations SET access_mode='selected_projects',
            config=jsonb_set(config,'{capabilities,events}','["push","issue_comment","pull_request"]')
          WHERE id=$1`,
        [id],
      );
      await grantApp(projectIds, id);
    }

    async function grantApp(projectIds: string[], id = "installation") {
      await first.db
        .insert(accountIntegrationProjects)
        .values(
          projectIds.map((projectId) => ({ projectId, accountId, accountIntegrationId: id })),
        );
    }

    async function installPat(row: Remote) {
      const { projectId, remoteId } = row.target;
      const { integrationId } = await createGitPat(first.db, {
        accountId,
        actorUserId: userId,
        gitProvider: "github",
        repoUrls: [repoUrl],
        token: await sealTestSecret(
          first.db,
          accountId,
          "direct-test-pat",
          gitTokenBinding(origin),
        ),
        access: { mode: "selected_projects", projectIds: [projectId] },
      });
      const { anchor } = await requireRemoteSelection(first.db, { accountId, projectId, remoteId });
      expect(anchor.integrationId).toBe(integrationId);
      await first.db
        .update(projectGitRemotes)
        .set({
          webhookIntegrationId: integrationId,
          webhookCredentialWitness: {
            kind: "git_pat",
            integrationId,
            accessRevision: anchor.accessRevision,
            lifecycleRevision: anchor.lifecycleRevision,
            slot: must(anchor.slot, "verified PAT slot"),
          },
        })
        .where(eq(projectGitRemotes.id, remoteId));
      return integrationId;
    }

    async function activate(
      row: Remote,
      event: "comment.created" | "pr.updated" = "comment.created",
    ) {
      const { projectId, remoteId } = row.target;
      const ref = { projectId, accountId, remoteId };
      const roleId = `${projectId}-coordinator`;
      const workflowId = `${projectId}-code`;
      const converseWorkflowId = `${projectId}-converse`;
      await first.db.insert(roles).values({
        id: roleId,
        projectId,
        name: "Coordinator",
        description: "",
        systemPrompt: "",
        agent: { type: "claude", model: "sonnet" },
      });
      await first.db.insert(workflows).values([
        { id: workflowId, projectId, name: "Implement", coordinatorRoleId: roleId },
        {
          id: converseWorkflowId,
          projectId,
          name: "Converse",
          coordinatorRoleId: roleId,
          isCollabWorkflow: true,
        },
      ]);
      await first.db
        .update(projectGitRemotes)
        .set({
          isDefault: true,
          defaultBranch: `trunk-${projectId}`,
          webhookSecret: encryptAppSecret(
            { table: "project_git_remotes", column: "webhook_secret_ciphertext", rowId: remoteId },
            directSecret,
          ),
          webhookEventsVersion: WEBHOOK_EVENTS_VERSION,
        })
        .where(eq(projectGitRemotes.id, remoteId));
      const { status } = await getRemoteForgeAutomationStatus(first.db, ref, userId);
      const choices = {
        runtimeId,
        implementWorkflowId: workflowId,
        converseWorkflowId,
        runAsUserId: userId,
      };
      await connectRemoteForgeAutomation(
        first.db,
        {
          ...ref,
          ...choices,
          expectedEpoch: status.epoch,
          expectedAuthorityVersion: must(status.authorityVersion, "remote Forge grant"),
        },
        userId,
      );
      const published = await first.db.transaction(async (tx) => {
        await lockRemoteCoverage(tx, accountId);
        const frozen = must(await prepareForgeRemoteAuthority(tx, ref), "activated remote");
        const connection = {
          accountId,
          provider: frozen.provider,
          connectionKey: forgeConnectionKey(frozen.provider, frozen.config),
        };
        await prepareLoopSeed(tx, {
          projectId,
          createdBy: userId,
          connection,
          remoteAuthority: frozen,
        });
        const key = forgeSeedSystemKey(
          frozen.provider,
          connection.connectionKey,
          frozen.repository,
          `command:${event}:implement`,
        );
        const [seed] = await tx
          .select()
          .from(projectLoops)
          .where(and(eq(projectLoops.projectId, projectId), eq(projectLoops.systemKey, key)));
        const loopId = must(seed, "Connect-published Forge loop").id;
        const loop = await withForgeRemotePublication(tx, frozen, () =>
          publishLoopRevision(
            tx,
            {
              loopId,
              name: `Signed ${event} test loop`,
              action: "create",
              runAsUserId: userId,
              workflowId,
              runtimeId,
              runtimeRouting: "runtime",
              trigger: {
                provider: "github",
                eventTypes: [`github.${event}`],
                authorityConfig: {
                  ...frozen.config,
                  repository: { host: "github.com", id: repoId },
                },
                conditions: [{ path: "event.command.intent", op: "eq", value: "implement" }],
              },
              config: {
                title: "{payload.title}",
                content: "{payload.body}",
                product: "code",
                ...(event === "pr.updated" ? { workOn: "trigger_pr_head" as const } : {}),
                followups: {
                  repeats: { enabled: false, message: "" },
                  replies: { enabled: true, message: "{event.text}" },
                },
                channels: [{ triggerOrigin: true, result: true }],
              },
            },
            userId,
          ),
        );
        return { connection, revisionId: loop.revisionId };
      });
      return { ...row, ...published, workflowId, choices, ref };
    }

    function comment(number: number, id: number, body: string): JsonObject {
      return {
        action: "created",
        sender: actor,
        repository: itemRepo,
        issue: { number, title: `Issue ${number}`, html_url: `${repoUrl}/issues/${number}` },
        comment: { id, body, updated_at: revisionTime, user: actor },
      };
    }

    function pullRequest(): JsonObject {
      return {
        action: "synchronize",
        repository: itemRepo,
        sender: actor,
        pull_request: {
          id: 987,
          number: 39,
          state: "open",
          user: actor,
          body: "@unc implement this PR",
          title: "PR source must stay bound",
          html_url: `${repoUrl}/pull/39`,
          updated_at: revisionTime,
          base: { ref: baseBranch, repo: itemRepo },
          head: { ref: headBranch, sha: headSha, repo: itemRepo },
        },
      };
    }

    function signed(url: string, key: string, id: string, event: string, payload: JsonObject) {
      const body = JSON.stringify(payload);
      return new Request(url, {
        method: "POST",
        body,
        headers: {
          "x-github-event": event,
          "x-github-delivery": id,
          "x-hub-signature-256": `sha256=${createHmac("sha256", key).update(body).digest("hex")}`,
        },
      });
    }

    function signedDirect(row: Remote, id: string, payload: JsonObject, event = "issue_comment") {
      const { projectId, remoteId } = row.target;
      return receiveRemoteWebhook(
        signed(row.url, directSecret, id, event, payload),
        { kind: "remote", projectId, remoteId },
        {
          db: first.db,
          delivery: remoteHookDelivery,
          consumer,
          upgrade: () => {
            throw new Error("Fixture webhook already has current events");
          },
        },
      );
    }

    function signedNative(id: string, payload: JsonObject, installationId = 42) {
      return handleGithubAppWebhook(
        signed(
          "https://unc.example/api/webhooks/github-app",
          must(FAKE_GITHUB_APP_CREDENTIALS.webhookSecret, "fixture App webhook secret"),
          id,
          "issue_comment",
          { ...payload, installation: { id: installationId } },
        ),
        {
          db: first.db,
          loadCredentials: () => Promise.resolve(FAKE_GITHUB_APP_CREDENTIALS),
          receiveInstallation: createRemoteGithubAppInstallationReceiver({
            fanout: remoteHookDelivery.fanout,
            consumer,
          }),
        },
      );
    }

    async function receipt(id: string) {
      const [row] = await first.db
        .select()
        .from(webhookDeliveries)
        .where(and(eq(webhookDeliveries.deliveryId, id), ne(webhookDeliveries.scope, "project")));
      return must(row, id);
    }

    async function recover(id: string) {
      const row = await receipt(id);
      expect(row.status).toBe("failed");
      const at = must(row.nextAttemptAt, "persisted transport backoff");
      expect(await recoverRemoteHookDeliveries(first.db, consumer, { now: at })).toEqual({
        retried: 1,
        failed: 0,
      });
      expect(await receipt(id)).toMatchObject({ status: "done", id: row.id });
    }

    async function failAfterInboxInsert(body: () => Promise<void>, onlyRemote?: "rb") {
      // Throw after the actual prepared inbox insert, inside the transport target's transaction.
      await second.query(`
        CREATE FUNCTION forge_fail_admission() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF TG_ARGV[0] = '' OR
              new.access_target->'frozen'->'authority'->'anchor'->>'remoteId' = TG_ARGV[0] THEN
            RAISE EXCEPTION 'fixture admission rollback';
          END IF;
          RETURN NEW;
        END $$;
      `);
      await second.query(
        `CREATE TRIGGER forge_fail_admission AFTER INSERT ON integration_inbox
         FOR EACH ROW EXECUTE FUNCTION forge_fail_admission('${onlyRemote ?? ""}')`,
      );
      try {
        await body();
      } finally {
        await second.query("DROP TRIGGER forge_fail_admission ON integration_inbox");
        await second.query("DROP FUNCTION forge_fail_admission()");
      }
    }

    function deliveries() {
      return first.db.select().from(integrationInboxDeliveries);
    }

    async function processPending(db: AppDb = first.db) {
      for (const delivery of await deliveries())
        if (!delivery.decision) await processIntegrationDelivery(db, delivery.id);
    }

    function aliases() {
      return first.db
        .select()
        .from(integrationReceipts)
        .where(like(integrationReceipts.connectionKey, "forge-routing-repo-v1:%"));
    }

    async function reportDeliveries(db = first.db) {
      return JSON.stringify(
        await db
          .select({
            id: integrationInboxDeliveries.id,
            projectId: integrationInboxDeliveries.createProjectId,
            status: integrationInboxDeliveries.status,
            decision: integrationInboxDeliveries.decision,
            reason: integrationInboxDeliveries.reason,
            retryLastError: integrationInboxDeliveries.retryLastError,
            trace: integrationInboxDeliveries.routingTrace,
          })
          .from(integrationInboxDeliveries),
      );
    }

    async function assertCreated(binding: Awaited<ReturnType<typeof activate>>) {
      const { target, revisionId, workflowId, choices } = binding;
      const [task] = await first.db
        .select()
        .from(tasks)
        .where(eq(tasks.projectId, target.projectId));
      if (!task)
        throw new Error(`missing routed task for ${target.projectId}: ${await reportDeliveries()}`);
      expect(task).toMatchObject({
        projectId: target.projectId,
        remoteId: target.remoteId,
        loopRevisionId: revisionId,
        workflowId,
        runtimeId: choices.runtimeId,
        createdBy: choices.runAsUserId,
        deliveryCode: "required",
      });
      return task;
    }

    async function preparePinnedPrOwner(
      event: "comment.created" | "pr.updated",
      artifactSha: string,
    ) {
      const row = await remote("project", "b", "shared");
      await installPat(row);
      const b = await activate(row, event);
      const a = await remote("project", "a", "scalar", "github", "101");
      const [aRemote] = await first.db
        .select()
        .from(projectGitRemotes)
        .where(eq(projectGitRemotes.id, a.target.remoteId));
      await first.db.transaction((tx) =>
        setDefaultProjectRemote(tx, must(aRemote, "scalar default")),
      );
      await first.db
        .update(projects)
        .set({
          repoUrl: a.target.repoUrl,
          forgeRepoId: a.target.forgeRepoId,
          gitProvider: "github",
          defaultBranch: "main",
        })
        .where(eq(projects.id, b.target.projectId));
      const eventType = `github.${event}`;
      const revision = await first.db.transaction(async (tx) => {
        await lockRemoteCoverage(tx, accountId);
        const frozen = must(await prepareForgeRemoteAuthority(tx, b.ref), "active B authority");
        return withForgeRemotePublication(tx, frozen, async () => {
          const definition = {
            name: `Attach B ${eventType}`,
            action: "follow_up" as const,
            runAsUserId: userId,
            trigger: {
              provider: "github",
              eventTypes: [eventType],
              authorityConfig: { ...frozen.config, repository: { host: "github.com", id: repoId } },
            },
            config: {
              ownerResolver: "task_code",
              messages: { [eventType]: "B follow-up: {event.text}" },
              channelReplies: "{event.text}",
              attachAsChannel: true,
              afterClose: { mode: "stop" as const, ttlDays: 0 },
            },
          };
          if (event === "pr.updated") {
            const authored = { ...definition, projectId: b.target.projectId };
            await prepareLoopCreation(tx, authored);
            return createLoop(tx, authored, userId);
          }
          const key = forgeSeedSystemKey(
            frozen.provider,
            b.connection.connectionKey,
            frozen.repository,
            `follow-up:${event}`,
          );
          const [seed] = await tx
            .select({ id: projectLoops.id })
            .from(projectLoops)
            .where(
              and(eq(projectLoops.projectId, b.target.projectId), eq(projectLoops.systemKey, key)),
            );
          const loopId = must(seed, "Connect-published B comment follow-up").id;
          const authored = { ...definition, loopId };
          await prepareLoopRevision(tx, loopId, authored);
          return publishLoopRevision(tx, authored, userId);
        });
      });
      const taskId = ulid();
      const artifactId = randomUUID();
      await first.db.transaction((tx) =>
        createTaskWithLifecycle(tx, {
          task: withTaskExecutionPolicy({
            id: taskId,
            projectId: b.target.projectId,
            number: 1,
            slug: "pinned-b-pr-owner",
            title: "Existing ordinary B task",
            content: "Pinned repository owner fixture",
            kind: "regular",
            workflowId: b.workflowId,
            runtimeId,
            remoteId: b.target.remoteId,
            baseBranch,
            createdBy: userId,
            ...taskCreationPolicy({ product: "code" }),
          }),
          commandId: `fixture:b-owner:${taskId}`,
          ingress: "browser",
          receipt: { scope: "project", scopeId: b.target.projectId },
          beforeLifecycleEvent: async (ownerTx, task) => {
            const [agent] = await ownerTx
              .insert(agents)
              .values({
                taskId,
                runtimeId,
                roleId: `${b.target.projectId}-coordinator`,
                state: "unknown",
                agentConfig: { type: "claude", model: "sonnet" },
                worktreePath: "",
                branchName: headBranch,
                wireName: "coordinator",
              })
              .returning();
            const agentId = must(agent, "B coordinator").id;
            await ownerTx.insert(artifacts).values({
              id: artifactId,
              taskId,
              agentId,
              type: "pr",
              prNumber: 39,
              prUrl: `${repoUrl}/pull/39`,
              refData: { headSha: artifactSha, headBranch },
            });
            await ownerTx.insert(gitPushRequests).values({
              id: ulid(),
              taskId,
              projectId: task.projectId,
              runtimeId,
              coordinatorAgentId: agentId,
              repoUrl,
              forgeRepoId: repoId,
              gitProvider: "github",
              defaultBranch: baseBranch,
              branch: headBranch,
              headSha,
              origin: "manual",
              state: "succeeded",
              timeoutSeconds: 60,
              deadlineAt: now(),
              completedAt: now(),
            });
          },
        }),
      );
      expect(await first.db.select().from(tasks)).toMatchObject([
        { id: taskId, remoteId: b.target.remoteId, codeTarget: null, deliveryCode: "required" },
      ]);
      expect(await first.db.select().from(taskChannels)).toEqual([]);
      expect(await first.db.select().from(taskSubscriptions)).toEqual([]);
      return { b, taskId, artifactId, revisionId: revision.revisionId };
    }

    async function assertPinnedPrFollowUp(taskId: string, revisionId: string, text: string) {
      expect(await deliveries()).toMatchObject([
        { taskId, status: "settled", decision: "followup", selectedRevisionId: revisionId },
      ]);
      expect(await first.db.select().from(tasks)).toMatchObject([{ id: taskId, remoteId: "b" }]);
      const inputs = await first.db.select().from(taskInputMailbox);
      expect(inputs).toMatchObject([{ taskId }]);
      expect(inputs[0]?.payload).toContain(text);
    }

    it("attaches a number-only signed B PR comment to an ordinary pinned B owner", async () => {
      const { b, taskId, revisionId } = await preparePinnedPrOwner("comment.created", headSha);
      const payload = {
        ...comment(39, 700, "@unc implement this follow-up"),
        issue: {
          number: 39,
          title: "B pull request",
          html_url: `${repoUrl}/pull/39`,
          pull_request: { html_url: `${repoUrl}/pull/39` },
        },
      };
      expect((await signedDirect(b, "b-number-only-comment", payload)).status).toBe(200);
      await processPending();
      await assertPinnedPrFollowUp(taskId, revisionId, "this follow-up");
      expect(await first.db.select().from(taskChannels)).toMatchObject([
        {
          taskId,
          kind: "pr_comment",
          status: "active",
          coordinates: {
            repoId,
            number: 39,
            authority: { anchor: { remoteId: b.target.remoteId } },
          },
        },
      ]);
    });

    it("freezes an ordinary B owner while awaiting live H2 without an earlier H1 push", async () => {
      const h1 = "e".repeat(40);
      const { b, taskId, artifactId, revisionId } = await preparePinnedPrOwner("pr.updated", h1);
      expect(await first.db.select().from(gitPushRequests)).toMatchObject([{ taskId, headSha }]);
      expect((await signedDirect(b, "b-live-h2", pullRequest(), "pull_request")).status).toBe(200);
      const [inbox] = await first.db
        .select()
        .from(integrationInbox)
        .where(eq(integrationInbox.eventType, "github.pr.updated"));
      expect(
        forgeRoutingEvidenceSchema.parse(must(inbox, "staged PR").accessTarget.frozen),
      ).toMatchObject({
        routing: { owner: { taskId, remoteId: b.target.remoteId, headPending: true } },
      });
      expect(await first.db.select().from(artifacts)).toMatchObject([
        { id: artifactId, refData: { headSha: h1 } },
      ]);
      const before = operations.length;
      await processPending();
      await assertPinnedPrFollowUp(taskId, revisionId, "this PR");
      expect(operations.slice(before)).toContainEqual({
        repoUrl,
        op: { type: "getPullRequestTarget", expectedRepositoryId: repoId, number: 39 },
      });
    });

    it("creates once and follows a late holder when two distinct comments were bound before routing", async () => {
      const row = await remote("a", "ra", "shared");
      await installApp(["a"]);
      const a = await activate(row);
      expect(
        (
          await signedNative(
            "late-holder-first",
            comment(49, 501, "@unc implement the first comment"),
          )
        ).status,
      ).toBe(200);
      const [firstDelivery] = await deliveries();
      expect(
        (
          await signedNative(
            "late-holder-second",
            comment(49, 502, "@unc implement the second comment"),
          )
        ).status,
      ).toBe(200);
      const initial = await deliveries();
      expect(initial).toHaveLength(2);
      expect(initial.map(({ status }) => status)).toEqual(["pending", "pending"]);
      expect(await first.db.select().from(tasks)).toEqual([]);
      const snapshots = await first.db
        .select()
        .from(integrationInbox)
        .where(eq(integrationInbox.eventType, "github.comment.created"));
      expect(snapshots).toHaveLength(2);
      for (const inbox of snapshots)
        expect(
          forgeRoutingEvidenceSchema.parse(inbox.accessTarget.frozen).routing.owner,
        ).toBeNull();
      const original = must(firstDelivery, "first admitted comment");
      const continuation = must(
        initial.find(({ id }) => id !== original.id),
        "second admitted comment",
      );
      await processIntegrationDelivery(first.db, original.id);
      const task = await assertCreated(a);
      await processIntegrationDelivery(first.db, continuation.id);
      expect(await first.db.select().from(tasks)).toHaveLength(1);
      expect((await deliveries()).find(({ id }) => id === continuation.id)).toMatchObject({
        taskId: task.id,
        status: "settled",
        decision: "followup",
      });
      const inputs = await first.db.select().from(taskInputMailbox);
      expect(inputs).toMatchObject([{ taskId: task.id }]);
      expect(inputs[0]?.payload).toContain("the second comment");
      expect(await aliases()).toMatchObject([{ taskId: task.id }, { taskId: task.id }]);
    });

    it("retries a rolled-back signed PR against the frozen revision and head after switching Git default", async () => {
      const row = await remote("a", "ra", "shared");
      await installPat(row);
      const source = await activate(row, "pr.updated");
      const sibling = await remote("a", "r-sibling", "other", "github", "101");
      const payload = pullRequest();
      const id = "pr-retry";
      await first.db.insert(webhookDeliveries).values({
        id: "bare-project-receipt",
        scope: "project",
        projectId: source.target.projectId,
        deliveryId: id,
        event: "pull_request",
        bodySha256: createHash("sha256").update(JSON.stringify(payload)).digest("hex"),
        status: "done",
        completedAt: now(),
      });

      await failAfterInboxInsert(async () => {
        expect((await signedDirect(source, id, payload, "pull_request")).status).toBe(500);
      });
      const bound = await receipt(id);
      expect(bound).toMatchObject({
        scope: "remote",
        remoteId: source.target.remoteId,
        status: "failed",
      });
      expect(bound.remoteRetry?.forgeRouting).toBeDefined();
      expect(await first.db.select().from(integrationInbox)).toEqual([]);
      expect(await deliveries()).toEqual([]);
      expect(await aliases()).toEqual([]);
      expect(await first.db.select().from(tasks)).toEqual([]);

      await first.db.transaction((tx) =>
        setDefaultProjectRemote(tx, {
          accountId,
          projectId: sibling.target.projectId,
          id: sibling.target.remoteId,
        }),
      );
      await recover(id);
      await processPending();
      const task = await assertCreated(source);
      expect(task).toMatchObject({
        baseBranch,
        codeTarget: {
          branch: headBranch,
          initialHeadSha: headSha,
          baseBranch,
          repository: { forgeRepoId: repoId },
        },
      });
      expect(
        operations.some(
          ({ repoUrl: url, op }) =>
            url === repoUrl &&
            op.type === "getPullRequestTarget" &&
            op.expectedRepositoryId === repoId &&
            op.number === 39,
        ),
      ).toBe(true);
      expect(await aliases()).toMatchObject([{ ownerTaskId: task.id }]);
      expect(await first.db.select().from(tasks)).toHaveLength(1);
      expect(await (await signedDirect(source, id, payload, "pull_request")).json()).toEqual({
        status: "duplicate",
      });
      await processPending();
      expect(await first.db.select().from(tasks)).toHaveLength(1);
      expect(await first.db.select().from(taskInputMailbox)).toEqual([]);
    });

    it("retries only the failed native target and preserves its first routing default", async () => {
      const ra = await remote("a", "ra", "shared");
      const rb = await remote("b", "rb", "shared");
      await installApp(["a", "b"]);
      const a = await activate(ra);
      const b = await activate(rb);
      const repository = { origin, id: repoId };
      async function setDefault(projectId: string) {
        await first.db.transaction(async (tx) => {
          await lockRemoteCoverage(tx, accountId);
          await setForgeRepositoryDefaultProject(tx, a.connection, repository, projectId);
        });
      }
      await setDefault("a");
      const id = "fanout-retry";
      const payload = comment(40, 100, "@unc implement native retry");
      await failAfterInboxInsert(async () => {
        expect((await signedNative(id, payload)).status).toBe(500);
      }, "rb");
      const before = await receipt(id);
      const targets = () =>
        first.db
          .select()
          .from(webhookInstallationTargets)
          .where(eq(webhookInstallationTargets.receiptId, before.id))
          .orderBy(webhookInstallationTargets.remoteId);
      const originalTargets = await targets();
      expect(originalTargets).toMatchObject([
        { remoteId: "ra", outcome: "admitted" },
        { remoteId: "rb", outcome: null },
      ]);
      for (const recipient of originalTargets) expect(recipient.source.forgeRouting).toBeDefined();
      const [alreadyAdmitted] = await deliveries();
      const settledSibling = must(alreadyAdmitted, "settled sibling's sole admitted inbox");
      expect(settledSibling.createProjectId).toBe("a");
      expect(await deliveries()).toHaveLength(1);
      expect(await aliases()).toEqual([]);

      const rc = await remote("c", "rc", "shared");
      await grantApp(["c"]);
      await activate(rc);
      await setDefault(b.target.projectId);
      await recover(id);
      expect(await targets()).toMatchObject([
        { ...must(originalTargets[0], "settled first target"), outcome: "admitted" },
        {
          remoteId: "rb",
          outcome: "admitted",
          source: must(originalTargets[1], "frozen second target").source,
        },
      ]);
      const pending = await deliveries();
      expect(pending).toHaveLength(2);
      const resumed = must(
        pending.find((row) => row.id !== settledSibling.id),
        "recovered target inbox",
      );
      expect(resumed.createProjectId).toBe("a");
      await processIntegrationDelivery(first.db, resumed.id);
      await processIntegrationDelivery(first.db, settledSibling.id);
      const task = await assertCreated(a);
      expect(await first.db.select().from(tasks)).toHaveLength(1);
      expect(await aliases()).toMatchObject([{ ownerTaskId: task.id }]);
      expect(await (await signedNative(id, payload)).json()).toEqual({ status: "duplicate" });
      expect(await deliveries()).toHaveLength(2);
      expect(await first.db.select().from(taskInputMailbox)).toEqual([]);
    });

    async function splitCredentials() {
      const ra = await remote("a", "ra", "shared");
      const rb = await remote("b", "rb", "shared");
      await installApp(["a"]);
      await installPat(rb);
      const a = await activate(ra);
      const b = await activate(rb);
      expect(a.connection.connectionKey).not.toBe(b.connection.connectionKey);
      return { a, b };
    }

    it("does not reserve a designated PAT occurrence from the App key in either arrival order", async () => {
      const { b } = await splitCredentials();
      const mailbox = () => first.db.select().from(taskInputMailbox);
      for (const [index, [owner, nativeFirst]] of [
        [false, true],
        [false, false],
        [true, true],
        [true, false],
      ].entries()) {
        const number = 50 + index;
        const id = `matrix-${index}`;
        if (owner) {
          expect(
            (
              await signedDirect(
                b,
                `owner-${index}`,
                comment(number, 200 + index, "@unc b implement owner seed"),
              )
            ).status,
          ).toBe(200);
          await processPending();
        }
        const previousTasks = await first.db.select().from(tasks);
        const existingOwner = owner
          ? must(
              previousTasks.find((row) => row.title === `Issue ${number}`),
              "canonical B issue owner",
            )
          : null;
        const baseline = (await aliases()).length;
        const inputs = (await mailbox()).length;
        const payload = comment(number, 300 + index, "@unc b implement designated work");
        const native = async () => {
          expect((await signedNative(`app-${id}`, payload)).status).toBe(200);
          await processPending();
        };
        const directB = async () => {
          expect((await signedDirect(b, `pat-${id}`, payload)).status).toBe(200);
          await processPending();
        };
        if (nativeFirst) {
          await native();
          expect(await first.db.select().from(tasks)).toHaveLength(previousTasks.length);
          expect(await aliases()).toHaveLength(baseline);
          expect(await mailbox()).toHaveLength(inputs);
          await directB();
        } else {
          await directB();
          await native();
        }
        const allTasks = await first.db.select().from(tasks);
        const winningTask = allTasks.find((row) => row.title === `Issue ${number}`);
        if (!winningTask) throw new Error(`missing authorized B task: ${await reportDeliveries()}`);
        expect(allTasks).toHaveLength(previousTasks.length + (owner ? 0 : 1));
        expect(winningTask).toMatchObject({
          projectId: "b",
          remoteId: "rb",
          loopRevisionId: b.revisionId,
          workflowId: b.workflowId,
          ...(existingOwner ? { id: existingOwner.id } : {}),
        });
        expect(allTasks.every((row) => row.projectId === "b")).toBe(true);
        expect(await aliases()).toHaveLength(baseline + 1);
        const newInputs = (await mailbox()).filter((row) => row.taskId === winningTask.id);
        expect(newInputs).toHaveLength(owner ? 1 : 0);
        if (existingOwner) expect(newInputs[0]?.payload).toContain("designated work");
        expect(await mailbox()).toHaveLength(inputs + (owner ? 1 : 0));
      }
    });

    it("serializes two eligible keys into one repository occurrence", async () => {
      const { a, b } = await splitCredentials();
      const payload = comment(70, 401, "@unc implement exactly once");
      expect((await signedNative("race-app", payload)).status).toBe(200);
      expect((await signedDirect(b, "race-pat", payload)).status).toBe(200);
      const admitted = await deliveries();
      expect(admitted).toHaveLength(2);
      const native = must(
        admitted.find((row) => row.createProjectId === "a"),
        "eligible App attempt",
      );
      const directPat = must(
        admitted.find((row) => row.createProjectId === "b"),
        "eligible PAT attempt",
      );
      const keeper = await env.session("alias gate");
      const gate = await installTriggerGate(
        keeper,
        "integration_receipts",
        "INSERT",
        "new.connection_key LIKE 'forge-routing-repo-v1:%'",
      );
      await gate.close();
      const winner = processIntegrationDelivery(first.db, native.id);
      const running = [winner];
      try {
        expect(await env.waitUntilBlocked(first, { operation: winner })).toContain(keeper.pid);
        const contender = processIntegrationDelivery(second.db, directPat.id);
        running.push(contender);
        expect(await env.waitUntilBlocked(second, { operation: contender })).toContain(first.pid);
        expect(await keeper.db.select().from(tasks)).toEqual([]);
        expect(
          await keeper.db
            .select()
            .from(integrationReceipts)
            .where(like(integrationReceipts.connectionKey, "forge-routing-repo-v1:%")),
        ).toEqual([]);
      } catch (error) {
        throw new Error(`expected alias contention: ${await reportDeliveries(keeper.db)}`, {
          cause: error,
        });
      } finally {
        await gate.open();
        const results = await Promise.allSettled(running);
        await gate.drop();
        expect(results).toEqual(running.map(() => ({ status: "fulfilled", value: undefined })));
      }

      const task = await assertCreated(a);
      expect(task.content).toContain("exactly once");
      expect(await first.db.select().from(tasks)).toHaveLength(1);
      expect(await first.db.select().from(taskInputMailbox)).toEqual([]);
      expect(await aliases()).toMatchObject([
        {
          ownerTaskId: task.id,
          decision: "deduped",
          actionResult: { version: 1, receiptId: native.receiptId, projectId: "a", remoteId: "ra" },
        },
      ]);
      const settled = await deliveries();
      expect(settled.find((row) => row.id === native.id)).toMatchObject({
        decision: "created",
        taskId: task.id,
        selectedRevisionId: a.revisionId,
      });
      expect(settled.find((row) => row.id === directPat.id)).toMatchObject({
        decision: "deduped",
        reason: "forge_semantic_duplicate",
      });
      const effects = await first.db
        .select({
          id: taskEffects.id,
          taskId: taskEffects.taskId,
          effectKind: taskEffects.effectKind,
        })
        .from(taskEffects)
        .orderBy(taskEffects.id);
      expect(effects.filter((effect) => effect.taskId !== task.id)).toEqual([]);
      expect(await (await signedNative("race-app", payload)).json()).toEqual({
        status: "duplicate",
      });
      expect(await (await signedDirect(b, "race-pat", payload)).json()).toEqual({
        status: "duplicate",
      });
      await processPending();
      expect(await deliveries()).toHaveLength(2);
      expect(
        await first.db
          .select({
            id: taskEffects.id,
            taskId: taskEffects.taskId,
            effectKind: taskEffects.effectKind,
          })
          .from(taskEffects)
          .orderBy(taskEffects.id),
      ).toEqual(effects);
    });

    it("renews only the transport witness and never replaces or upgrades a frozen Forge grant", async () => {
      const row = await remote("a", "ra", "shared");
      await installApp(["a"]);
      const a = await activate(row);
      const renewal = comment(80, 501, "@unc implement do not upgrade this grant");
      const removed = comment(81, 502, "@unc implement do not replace this source");
      await failAfterInboxInsert(async () => {
        expect((await signedNative("renewal", renewal)).status).toBe(500);
        expect((await signedNative("replacement", removed)).status).toBe(500);
      });
      const renewed = await receipt("renewal");
      const replaced = await receipt("replacement");
      const renewalDue = must(renewed.nextAttemptAt, "renewal retry due");
      await first.db
        .update(webhookDeliveries)
        .set({ nextAttemptAt: new Date(renewalDue.getTime() + 1_000) })
        .where(eq(webhookDeliveries.id, replaced.id));
      await first.db
        .update(accountIntegrations)
        .set({ lifecycleRevision: 1, accessRevision: 1 })
        .where(eq(accountIntegrations.id, "installation"));
      await recover("renewal");
      const [sameSource] = await first.db
        .select()
        .from(webhookInstallationTargets)
        .where(eq(webhookInstallationTargets.receiptId, renewed.id));
      expect(sameSource).toMatchObject({
        source: { integrationId: "installation", lifecycleRevision: 0, accessRevision: 0 },
        sourceWitness: { integrationId: "installation", lifecycleRevision: 1, accessRevision: 1 },
      });
      await processPending();
      expect(await aliases()).toEqual([]);
      expect(await first.db.select().from(tasks)).toEqual([]);

      // A new signed attempt can bind the new revision. The refusal did not reserve the occurrence.
      expect((await signedNative("fresh-proof", renewal)).status).toBe(200);
      await processPending();
      const task = await assertCreated(a);

      const other = await remote("b", "rb", "shared");
      await first.db
        .update(accountIntegrations)
        .set({ disabledAt: now(), disabledReason: "uninstalled" })
        .where(eq(accountIntegrations.id, "installation"));
      await installApp(["a", "b"], "other-installation", "43");
      const b = await activate(other);
      // Select B for the replacement source without changing the signed occurrence.
      await first.db.transaction(async (tx) => {
        await lockRemoteCoverage(tx, accountId);
        await setForgeRepositoryDefaultProject(
          tx,
          b.connection,
          { origin, id: repoId },
          b.target.projectId,
        );
      });
      await recover("replacement");
      const [original] = await first.db
        .select()
        .from(webhookInstallationTargets)
        .where(eq(webhookInstallationTargets.receiptId, replaced.id));
      expect(original).toMatchObject({
        remoteId: "ra",
        outcome: "rejected",
        source: { integrationId: "installation", installationId: "42" },
      });
      await processPending();
      expect(await aliases()).toMatchObject([{ ownerTaskId: task.id }]);
      expect(await first.db.select().from(tasks)).toHaveLength(1);
      expect((await signedNative("fresh-installation", removed, 43)).status).toBe(200);
      await processPending();
      await assertCreated(b);
      expect(await first.db.select().from(tasks)).toHaveLength(2);
      expect(await first.db.select().from(taskInputMailbox)).toEqual([]);
    });
  });
});
