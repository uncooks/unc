import { VerifiedListener } from "@/server/git/verified-intake";
import { tagRepoKey, unboundTagKey } from "@/server/integrations/forge/tag-identity";
import { checkpoint as replyCheckpoint } from "@/server/integrations/forge/reply-fence";
import { checkedSpyOn } from "../helpers/runtime-command-mocks";
import { repositoryServingRuntimeSql } from "@/server/runtime/repository-reach";
import { replyDeletionDemand } from "@/server/integrations/forge/deletion-replies";
import { settleGitPush } from "@/server/engine/git-push-requests";
import { createRemoteAutomation } from "@/server/git/remote-automation";
import { createRepositoryDeletion } from "@/server/engine/repository-deletion";
import { taskCodeTargetSchema } from "@/server/db/json-types";
import { armForTest, claimRetention, RETENTION_NOW } from "../helpers/retention-due-work";
import { taskDataRetentionColumns } from "@/server/scheduler/due-work-jobs";
import { runTaskDataRetention } from "@/server/engine/retention/task-data-retention";
import { integrationOutboxRouter } from "@/server/trpc/routers/integration-outbox";
import { pruneIntegrationOutbox } from "@/server/integrations/outbound/retention";
import { outboxBlocksSql } from "@/server/engine/retention/task-retention-gate";
import { buildMcpSession } from "../helpers/fixtures";
import { registerChannelTools } from "@/server/mcp/channel-tools";
import { withRuntimeMcpMutationFence } from "@/server/mcp/mutation-authority";
import { okJson, type ToolRegistrar } from "@/server/mcp/register-tools";
import {
  createIntegrationOutboxDispatchJob,
  createIntegrationOutboxReconcileJob,
  createStagedForgeOutboxDispatchJob,
  createStagedForgeOutboxReconcileJob,
} from "@/server/integrations/outbound/processor";
import { integrationOutbox, forgeChannelComments } from "@/server/db/schema";
import { deferredPendingInputTargets } from "@/server/task-state/effects/deferred-dispatch";
import { dispatchPendingInputsForAgent } from "@/server/engine/delivery";
import { settleTransportReceipt } from "@/server/engine/input-transport";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { and, eq, like, ne, sql } from "drizzle-orm";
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
import { lockRemoteSettings, removalBlockers } from "@/server/git/remote-settings";
import { setDefaultProjectRemote } from "@/server/git/project-remotes";
import { lockRemoteCoverage, requireRemoteSelection } from "@/server/git/remote-connection";
import { receiveRemoteWebhook } from "@/server/git/remote-webhook-receiver";
import { WEBHOOK_EVENTS_VERSION } from "@/server/git/webhook-setup";
import {
  connectRemoteForgeAutomation,
  disconnectRemoteForgeAutomation,
  getRemoteForgeAutomationStatus,
} from "@/server/integrations/forge/automation";
import {
  forgeOccurrenceKey,
  forgeConnectionKey,
  forgeSeedSystemKey,
} from "@/server/integrations/forge/contracts";
import { prepareForgeRemoteAuthority } from "@/server/integrations/forge/remote-authority";
import { recoverMachineFacts } from "@/server/integrations/forge/staged-repository-facts";
import { tagJob } from "@/server/integrations/forge/tag-proof";
import {
  createForgeRemoteIngress,
  stageVerified,
} from "@/server/integrations/forge/remote-ingress";
import { forgeRoutingEvidenceSchema } from "@/server/integrations/forge/remote-ingress-contracts";
import { withForgeRemotePublication } from "@/server/integrations/forge/remote-publication";
import { setForgeRepositoryDefaultProject } from "@/server/integrations/routing/admission";
import { createLoop, publishLoopRevision } from "@/server/integrations/routing/loop-publication";
import {
  prepareLoopCreation,
  prepareLoopRevision,
  prepareLoopSeed,
} from "@/server/integrations/routing/metadata-authority";
import {
  createIntegrationDeliveryJob,
  planRouting,
  processIntegrationDelivery,
  processStagedForgeDelivery,
} from "@/server/integrations/routing/processor";
import { ensureRoutingProviders } from "@/server/integrations/routing/providers";
import { RoutingDeferred } from "@/server/integrations/routing/settlement-errors";
import type { Tx } from "@/server/task-state/tx";
import { createTaskWithLifecycle, setCreatedTaskRouting } from "@/server/task-state/create";
import * as routed from "@/server/engine/routed-task-start";
import * as scheduled from "@/server/engine/scheduled-dispatch";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import {
  createIntegrationMailboxJob,
  createStagedForgeMailboxJob,
} from "@/server/integrations/routing/mailbox";
import { runtimeSpawnAttemptFromEffect } from "@/server/task-state/effects/runtime-spawn";
import {
  deferredPostCommitWork,
  type DeferredPostCommitWork,
} from "@/server/task-state/effects/deferred-dispatch";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import { runGuardedTerminalCommand } from "@/server/task-state/terminal-writers";
import {
  terminallyRemovePendingInput,
  pendingInputTerminalRemovalIdentity,
} from "@/server/engine/pending-input-outbox";
import { loopRouter } from "@/server/trpc/routers/loop";
import { startRoutedTaskBatch, startRoutedTask } from "@/server/engine/routed-task-start";
import { runTasklessExpiry } from "@/server/scheduler/taskless-expiry";
import { authorityForRuntime, markRuntimeReady } from "@/server/runtime/connection";
import {
  PINNED_GITLAB_CI,
  type ControlPlaneToRuntimeMessage,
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
  pendingAgentInputs,
  integrationInbox,
  integrationInboxDeliveries,
  integrationReceipts,
  integrationSubjects,
  members,
  projects,
  projectGitRemotes,
  projectLoops,
  roles,
  taskChannels,
  taskEffects,
  taskInputMailbox,
  taskStates,
  taskFollowupCycleOwners,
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
import { canonicalJson } from "@/server/task-state/effective-launch";
import { handoffStagedForgeRepositoryFact } from "@/server/integrations/forge/state-facts";
import { digest, legacyOriginId } from "@/server/git/legacy-authority";
import type {
  RemoteHookConsumer,
  RemoteHookInstallationEnvelope,
  RemoteHookRetryEnvelope,
  RemoteHookTarget,
} from "@/server/git/remote-hook-contracts";
import { WebhookDeliveryConflictError } from "@/server/git/webhook-deliveries";
import { RETRY_GIVE_UP_MS } from "@/server/retry-policy";
import {
  instrumentPostgresPool,
  barrier,
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { nodes, type ExplainRow } from "../helpers/postgres-plan";
import { must } from "../helpers/assert";
import { projectRemotesRouter } from "@/server/trpc/routers/project-remotes";
import { syncInstallation } from "@/server/git/github-app/installation-sync";
import {
  createFakeGithubApp,
  FAKE_GITHUB_APP_CREDENTIALS,
  stubFakeGithubAppEnv,
} from "../helpers/fake-github-app";
import { installTriggerGate } from "../helpers/postgres-lock-probes";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import {
  testSignalContext,
  identifiedRuntimeSignal,
  signalEnvelope,
} from "../helpers/runtime-signal";
import WebSocket from "../helpers/runtime-test-websocket";
import { startRuntimeWsTestServer } from "../helpers/runtime-ws-server";
import { sealTestSecret } from "../helpers/secrets";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";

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
    ownerId = accountId,
  ) {
    await first.db
      .insert(projects)
      .values({ id: projectId, accountId: ownerId, slug: projectId })
      .onConflictDoNothing();
    const origin = provider === "github" ? "https://github.com" : "https://gitlab.com";
    const repoUrl = `${origin}/org/${repo}`;
    const target: RemoteHookTarget = {
      projectId,
      remoteId,
      accountId: ownerId,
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
      accountId: ownerId,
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

  async function app(id = "installation", externalId = "42", ownerId = accountId) {
    await first.db.insert(accountIntegrations).values({
      id,
      accountId: ownerId,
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
    const gitlabSecret = "whsec_" + Buffer.alloc(32, 9).toString("base64");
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
    let liveTag: string | null;
    let runtimeCommands: string[];
    let launches:
      | {
          commandId: string;
          command: Extract<ControlPlaneToRuntimeMessage["command"], { type: "SpawnAgent" }>;
        }[]
      | undefined;
    let holdChecks:
      | { entered: ReturnType<typeof barrier>; resume: ReturnType<typeof barrier> }
      | undefined;
    let inputFrames: string[];
    let pauseIdentity: ((ack: () => void) => void) | undefined;
    let refusePost = false;
    let pauseMarker: ((ack: () => void) => void) | undefined;
    let pausePost: ((ack: () => void) => void) | undefined;
    let acknowledgePost = false;
    let visibility: "public" | "private" | "disconnect" = "public";
    let nextComment: number | undefined;
    let markerResult: "found" | "wrong" | "incomplete" | "ambiguous";
    let socketClosed: Promise<void>;
    let disconnectRuntime: () => Promise<void>;
    let reconnect: () => Promise<void>;
    let operations: { repoUrl: string; op: ProviderOperation }[];

    beforeEach(async () => {
      ensureRoutingProviders();
      stubFakeGithubAppEnv(vi.stubEnv);
      liveTag = headSha;
      consumer = createForgeRemoteIngress();
      holdChecks = undefined;
      operations = [];
      pauseIdentity = undefined;
      acknowledgePost = false;
      visibility = "public";
      nextComment = undefined;
      markerResult = "found";
      runtimeCommands = [];
      launches = undefined;
      inputFrames = [];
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
      refusePost = false;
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
      let closed: PromiseWithResolvers<undefined>;
      const server = await startRuntimeWsTestServer({
        afterSocketClosed: () => {
          closed.resolve(undefined);
        },
      });
      closeRuntime = server.close;
      reconnect = async () => {
        closed = Promise.withResolvers<undefined>();
        socketClosed = closed.promise;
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
          runtimeCommands.push(command.type);
          if (
            (launches && command.type === "SpawnAgent") ||
            command.type === "SendInput" ||
            command.type === "StopAgent" ||
            command.type === "RemoveWorktree" ||
            command.type === "PurgeAgentSession"
          ) {
            if (command.type === "SpawnAgent") launches?.push({ command, commandId });
            if (command.type === "SendInput") inputFrames.push(command.text);
            ws.send(
              JSON.stringify({
                v: RUNTIME_PROTOCOL_VERSION,
                kind: "commandAck",
                commandId,
                accepted: true,
              }),
            );
          }
          if (command.type !== "ProviderOp") return;
          operations.push({ repoUrl: command.repoUrl, op: command.op });
          const op = command.op;
          const gitlabCi = command.repoUrl === "https://gitlab.com/org/shared";
          const readRepoId = command.repoUrl === repoUrl || gitlabCi ? repoId : "101";
          const readHeadSha = readRepoId === repoId ? headSha : "c".repeat(40);
          const fullPath = new URL(command.repoUrl).pathname.slice(1).replace(/\.git$/, "");
          const pipelineId =
            holdChecks && op.type === "readCommitChecks"
              ? op.pullRequestNumber === 12
                ? "99"
                : "98"
              : null;
          if (
            (op.type === "postComment" && !acknowledgePost) ||
            (op.type === "getCommentTarget" && visibility === "disconnect")
          ) {
            ws.close();
            return;
          }
          const value =
            op.type === "resolveTagCommit"
              ? "objectSha" in op
                ? { sha: readHeadSha, annotated: true }
                : liveTag
                  ? { sha: liveTag, annotated: false }
                  : { status: "notFound" }
              : op.type === "readCommitChecks" && gitlabCi
                ? {
                    status: "ok",
                    items: pipelineId
                      ? [
                          {
                            kind: "pipeline",
                            id: pipelineId,
                            name: "build",
                            attempt: null,
                            status: "completed",
                            conclusion: pipelineId === "99" ? "success" : "failure",
                            pipelineId,
                          },
                        ]
                      : [],
                    settlements: [],
                    failedJobs: [],
                    mrPipelineId: pipelineId,
                    commonPipelineIds: [],
                    excludedTagPipelineIds: [],
                  }
                : op.type === "postComment"
                  ? {
                      commentId: "851",
                      url: command.repoUrl + "/issues/65#issuecomment-851",
                      authorId: "81",
                    }
                  : op.type === "getCommentTarget"
                    ? { exists: true, confidential: visibility === "private", state: "open" }
                    : op.type === "getPostingIdentity"
                      ? { authorId: "81", login: "writer" }
                      : op.type === "findCommentByMarker"
                        ? markerResult === "incomplete" || markerResult === "ambiguous"
                          ? { status: markerResult }
                          : {
                              status: "found",
                              comment: {
                                commentId:
                                  nextComment === undefined ? "851" : String(nextComment++),
                                url: command.repoUrl + "/issues/65#issuecomment-851",
                                authorId: markerResult === "wrong" ? "19" : "81",
                              },
                            }
                        : op.type === "branch_rules"
                          ? { requiresSignedCommits: false }
                          : op.type === "checkBranch"
                            ? { exists: true }
                            : op.type === "verifyGitPatRepository"
                              ? {
                                  gitProvider: command.repoUrl.startsWith("https://gitlab.com/")
                                    ? "gitlab"
                                    : "github",
                                  repoId,
                                  repoUrl: command.repoUrl,
                                  owner: {
                                    userId: String(actor.id),
                                    login: actor.login,
                                    email: null,
                                  },
                                  expiresAt: null,
                                  membershipExpiresAt: null,
                                }
                              : op.type === "getMemberAccessLevel"
                                ? { accessLevel: 40 }
                                : op.type === "getCollaboratorPermission"
                                  ? {
                                      permission: "write",
                                      userId: op.userId,
                                    }
                                  : op.type === "getPullRequestTarget"
                                    ? {
                                        id: gitlabCi ? String(op.number + 100) : "987",
                                        number: op.number,
                                        state: "open",
                                        webUrl: gitlabCi
                                          ? command.repoUrl + "/-/merge_requests/" + op.number
                                          : `${command.repoUrl}/pull/${op.number}`,
                                        mergeable: true,
                                        targetBranch: baseBranch,
                                        headBranch,
                                        headSha: readHeadSha,
                                        headRepository: { id: readRepoId, fullPath },
                                        mergeCommitSha: null,
                                        mergedAt: null,
                                      }
                                    : null;
          const ack = () => {
            if (op.type === "postComment" && refusePost) {
              ws.send(
                JSON.stringify({
                  v: RUNTIME_PROTOCOL_VERSION,
                  kind: "commandAck",
                  commandId,
                  accepted: false,
                  error: "secret_unavailable",
                }),
              );
              return;
            }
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
          };
          if (op.type === "getPostingIdentity" && pauseIdentity) pauseIdentity(ack);
          else if (op.type === "findCommentByMarker" && pauseMarker) pauseMarker(ack);
          else if (op.type === "postComment" && pausePost) pausePost(ack);
          else if (holdChecks && op.type === "readCommitChecks" && op.pullRequestNumber === 12) {
            holdChecks.entered.release();
            void holdChecks.resume.wait.then(ack);
          } else ack();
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
              capabilities: [
                "repository-bound-reads-v1",
                "repository-bound-branches-v1",
                "settings-branch-proof-v1",
                ...PINNED_GITLAB_CI,
              ],
            }),
          ),
        );
        await ws.waitForAdmission();
        disconnectRuntime = async () => {
          ws.close();
          await socketClosed;
        };
        const session = must(authorityForRuntime(runtimeId), "ready owning runtime");
        markRuntimeReady(runtimeId, session.connectionId, session.activeConnectionSeq);
      };
      await reconnect();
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

    async function interruptHook(c: Remote) {
      const { cleanup } = await import("@/server/git/remote-lifecycle");
      const [installed] = await first.db
        .select()
        .from(projectGitRemotes)
        .where(eq(projectGitRemotes.id, c.target.remoteId));
      await first.db.transaction((tx) =>
        cleanup.recordTarget(tx, {
          target: c.target,
          hookId: "1",
          callback: { route: "remote", url: c.url },
          installedGeneration: generation,
          credentialWitness: must(installed?.webhookCredentialWitness, "registrar"),
        }),
      );
      await first.query(
        "update project_hook_cleanups set claim_token=$1,claim_until=to_timestamp(1),provider_dispatch_started_at=to_timestamp(1),provider_dispatch_lease_until=to_timestamp(2) where remote_id=$2",
        [randomUUID(), c.target.remoteId],
      );
    }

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

    async function installPat(
      row: Remote,
      projectIds = [row.target.projectId],
      binding = gitTokenBinding(row.target.origin),
    ) {
      const { projectId, remoteId } = row.target;
      const { integrationId } = await createGitPat(first.db, {
        accountId,
        actorUserId: userId,
        gitProvider: row.target.provider,
        repoUrls: [row.target.repoUrl],
        token: await sealTestSecret(first.db, accountId, "direct-test-pat", binding),
        access: { mode: "selected_projects", projectIds },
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
      options: { reopen?: boolean; anyComment?: boolean; runtimeId?: string } = {},
    ) {
      const { accountId, projectId, remoteId } = row.target;
      const ref = { projectId, accountId, remoteId };
      const roleId = `${projectId}-coordinator`;
      const workflowId = `${projectId}-code`;
      const converseWorkflowId = `${projectId}-converse`;
      await first.db
        .insert(roles)
        .values({
          id: roleId,
          projectId,
          name: "Coordinator",
          description: "",
          systemPrompt: "",
          agent: { type: "claude", model: "sonnet" },
        })
        .onConflictDoNothing();
      await first.db
        .insert(workflows)
        .values([
          { id: workflowId, projectId, name: "Implement", coordinatorRoleId: roleId },
          {
            id: converseWorkflowId,
            projectId,
            name: "Converse",
            coordinatorRoleId: roleId,
            isCollabWorkflow: true,
          },
        ])
        .onConflictDoNothing();
      const [currentDefault] = await first.db
        .select({ id: projectGitRemotes.id })
        .from(projectGitRemotes)
        .where(
          and(eq(projectGitRemotes.projectId, projectId), eq(projectGitRemotes.isDefault, true)),
        );
      await first.db
        .update(projectGitRemotes)
        .set({
          isDefault: !currentDefault || currentDefault.id === remoteId,
          defaultBranch: `trunk-${projectId}`,
          webhookSecret: encryptAppSecret(
            { table: "project_git_remotes", column: "webhook_secret_ciphertext", rowId: remoteId },
            row.target.provider === "github" ? directSecret : gitlabSecret,
          ),
          webhookEventsVersion: WEBHOOK_EVENTS_VERSION,
        })
        .where(eq(projectGitRemotes.id, remoteId));
      const choices = {
        runtimeId: options.runtimeId ?? runtimeId,
        implementWorkflowId: workflowId,
        converseWorkflowId,
        runAsUserId: userId,
      };
      await connect(ref, choices);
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
              runtimeId: choices.runtimeId,
              runtimeRouting: "runtime",
              trigger: {
                provider: frozen.provider,
                eventTypes: [`${frozen.provider}.${event}`],
                authorityConfig: {
                  ...frozen.config,
                  repository: { host: new URL(row.target.origin).host, id: row.target.forgeRepoId },
                },
                conditions: options.anyComment
                  ? []
                  : [{ path: "event.command.intent", op: "eq", value: "implement" }],
              },
              config: {
                title: "{payload.title}",
                content: "{payload.body}",
                product: "code",
                ...(options.reopen ? { afterClose: { mode: "reopen" as const, ttlDays: 7 } } : {}),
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
        return { connection, loopId, revisionId: loop.revisionId };
      });
      return { ...row, ...published, workflowId, choices, ref };
    }

    async function connect(
      ref: Pick<RemoteHookTarget, "projectId" | "accountId" | "remoteId">,
      choices: {
        runtimeId: string;
        implementWorkflowId: string;
        converseWorkflowId: string;
        runAsUserId: string;
      },
    ) {
      const { status } = await getRemoteForgeAutomationStatus(first.db, ref, userId);
      return connectRemoteForgeAutomation(
        first.db,
        {
          ...ref,
          ...choices,
          expectedEpoch: status.epoch,
          expectedAuthorityVersion: must(status.authorityVersion, "remote Forge grant"),
        },
        userId,
      );
    }

    async function disconnect(ref: Pick<RemoteHookTarget, "projectId" | "accountId" | "remoteId">) {
      const { status } = await getRemoteForgeAutomationStatus(first.db, ref, userId);
      return disconnectRemoteForgeAutomation(
        first.db,
        { ...ref, expectedEpoch: status.epoch },
        userId,
      );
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

    function pullRequest(
      target = itemRepo,
      sha = headSha,
      body = "@unc implement this PR",
    ): JsonObject {
      return {
        action: "synchronize",
        repository: target,
        sender: actor,
        pull_request: {
          id: 987,
          number: 39,
          state: "open",
          user: actor,
          body,
          title: "PR source must stay bound",
          html_url: `${target.html_url}/pull/39`,
          updated_at: revisionTime,
          base: { ref: baseBranch, repo: target },
          head: { ref: headBranch, sha, repo: target },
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

    function signedGitlab(url: string, id: string, event: string, payload: JsonObject) {
      const body = JSON.stringify(payload);
      const timestamp = String(Math.floor(Date.now() / 1000));
      const signature = createHmac("sha256", Buffer.from(gitlabSecret.slice(6), "base64"))
        .update(`${id}.${timestamp}.${body}`)
        .digest("base64");
      return new Request(url, {
        method: "POST",
        body,
        headers: {
          "x-gitlab-event": event,
          "webhook-id": id,
          "webhook-timestamp": timestamp,
          "webhook-signature": `v1,${signature}`,
        },
      });
    }

    it.each([
      ["Pipeline Hook", "direct"],
      ["Pipeline Hook", "expired-before"],
      ["Pipeline Hook", "expired-after"],
      ["Pipeline Hook", "resident-expired-before"],
      ["Pipeline Hook", "resident-expired-after"],
      ["Pipeline Hook", "retained"],
      ["Pipeline Hook", "ci-only"],
      ["Pipeline Hook", "skipped"],
      ["Pipeline Hook", "fork"],
      ["Pipeline Hook", "wrong-id"],
      ["Pipeline Hook", "wrong-target"],
      ["Pipeline Hook", "missing-id"],
      ["Pipeline Hook", "missing-target"],
      ["Pipeline Hook", "missing-mr"],
      ["Pipeline Hook", "historical"],
      ["Pipeline Hook", "running"],
      ["Pipeline Hook", "common"],
      ["Pipeline Hook", "witnessed"],
      ["Pipeline Hook", "unproved"],
      ["Pipeline Hook", "ambiguous"],
      ["Job Hook", "witnessed"],
    ] as const)(
      "machine signed GitLab %s %s refreshes only the original associated requests",
      async (event, mode) => {
        const resident = [
          "ci-only",
          "skipped",
          "running",
          "resident-expired-before",
          "resident-expired-after",
        ].includes(mode);
        const exact = event === "Pipeline Hook" && mode !== "unproved" && mode !== "ambiguous";
        const row = await remote("a", "ra", "shared", "gitlab");
        const patId = await installPat(row);
        const binding = await activate(row);
        const add = async (number: number, mr: number) => {
          const id = ulid();
          await first.db.transaction((tx) =>
            createTaskWithLifecycle(tx, {
              task: withTaskExecutionPolicy({
                id,
                projectId: "a",
                number,
                slug: "owner-" + number,
                title: "MR owner",
                content: "CI recovery",
                kind: "regular",
                workflowId: binding.workflowId,
                runtimeId,
                remoteId: "ra",
                baseBranch,
                createdBy: userId,
                ...taskCreationPolicy({ product: "code" }),
              }),
              commandId: "create:" + id,
              ingress: "browser",
              receipt: { scope: "project", scopeId: "a" },
              beforeLifecycleEvent: async (ownerTx) => {
                await ownerTx.insert(artifacts).values({
                  id: randomUUID(),
                  taskId: id,
                  type: "pr",
                  projectId: "a",
                  prNumber: mr,
                  prUrl: row.target.repoUrl + "/-/merge_requests/" + mr,
                  refData: {
                    headSha,
                    ...(resident
                      ? {
                          gitlabCiScope: {
                            status: "failure",
                            failures: [{ name: "build", error: "build" }],
                          },
                        }
                      : { headBranch }),
                    ...(mode === "retained" ? {} : { providerTargetBranch: baseBranch }),
                    providerId: String(mr + 100),
                    repository: { provider: "gitlab", host: "gitlab.com", forgeRepoId: repoId },
                  },
                });
              },
            }),
          );
          return id;
        };
        const original = await add(1, 12);
        const peerTask = await add(2, 13);
        consumer = createForgeRemoteIngress({
          stageVerified: (_, d) => Promise.resolve(d.binding),
        });
        const { observeCiView } = await import("../helpers/forge-state");
        if (resident) {
          vi.stubEnv("UNC_TASK_REPOSITORY_EXECUTION", "1");
          const { reconcilePinnedCiDemand } = await import("@/server/integrations/forge/ci-demand");
          await reconcilePinnedCiDemand(first.db, original);
          await first.query(`update forge_ci_head_states set covered_demand_revision=demand_revision, due_at=null, inventory_status='failed',
            pr_witnesses='[{"prNumber":12,"coveredMrId":"112","status":"failed","pipelineSha":null},{"prNumber":13,"coveredMrId":"113","status":"failed","pipelineSha":null}]'`);
        }
        const target = resident
          ? await observeCiView(first.db, original, "a", accountId, userId)
          : null;
        const peerView = resident
          ? await observeCiView(first.db, peerTask, "a", accountId, userId)
          : null;
        if (target) expect(target.initial?.ciOutcomeHandoff).toBeNull();
        const synthetic = ["witnessed", "unproved", "ambiguous"].includes(mode)
          ? "d".repeat(40)
          : headSha;
        if (mode === "witnessed" || mode === "common" || mode === "ambiguous") {
          vi.stubEnv("UNC_TASK_REPOSITORY_EXECUTION", "1");
          const { reconcilePinnedCiDemand } = await import("@/server/integrations/forge/ci-demand");
          await reconcilePinnedCiDemand(first.db, original);
          await first.query("update forge_ci_head_states set pr_witnesses=$1::jsonb", [
            JSON.stringify([
              {
                prNumber: 12,
                coveredMrId: "112",
                pipelineId: "99",
                pipelineSha: null,
                provenMrPipelineIds: mode === "ambiguous" ? undefined : ["99"],
              },
            ]),
          ]);
        }
        const unbound = [
          "fork",
          "wrong-id",
          "wrong-target",
          "missing-id",
          "missing-target",
          "missing-mr",
          "historical",
        ].includes(mode);
        const raw = {
          project_id: 100,
          project: { id: 100, web_url: row.target.repoUrl },
          ...(event === "Pipeline Hook"
            ? {
                object_kind: "pipeline",
                ...(["common", "missing-mr"].includes(mode)
                  ? {}
                  : {
                      merge_request: {
                        iid: 12,
                        ...(!["missing-id", "witnessed"].includes(mode) && {
                          id: ["fork", "wrong-id"].includes(mode) ? 912 : 112,
                        }),
                        ...(!["missing-target", "witnessed"].includes(mode) && {
                          target_project_id: ["fork", "wrong-target"].includes(mode) ? 200 : 100,
                        }),
                      },
                    }),
                object_attributes: {
                  id: mode === "skipped" ? 97 : 99,
                  ...((mode === "skipped" || unbound) && { source: "merge_request_event" }),
                  sha: synthetic,
                  status: mode === "running" ? "running" : "failed",
                  ref: headBranch,
                },
              }
            : {
                object_kind: "build",
                pipeline_id: 99,
                build_id: 31,
                build_status: "failed",
                ref: headBranch,
                sha: synthetic,
              }),
        };
        const send = () => signedDirect(row, "synthetic", raw, event);
        const expires = mode.includes("expired-");
        const expire = () =>
          first.query(
            "update account_integrations set config=jsonb_set(config,'{expiresAt}',to_jsonb('2000-01-01T00:00:00.000Z'::text)) where id=$1",
            [patId],
          );
        if (expires) {
          vi.stubEnv("UNC_TASK_REPOSITORY_EXECUTION", "1");
          if (mode.endsWith("expired-before")) await expire();
          expect((await send()).status).toBe(200);
          if (mode.endsWith("expired-after")) await expire();
          const { createForgeMachine } = await import("@/server/integrations/forge/machine");
          await createForgeMachine(first.db, {
            upgrade: () => Promise.reject(Error("no upgrade")),
          }).replay();
          expect(
            await first.query(
              "select access_target#>>'{frozen,machine,state}' state, access_target#>>'{frozen,completion,kind}' completion from integration_inbox where connection_key='forge_staged_fact:v1'",
            ),
          ).toEqual([{ state: "admitted", completion: null }]);
          if (target) {
            expect(target.frames).toEqual([]);
            expect((await target.fresh())?.version).toBe(target.initial?.version);
          } else expect(await first.query("select id from forge_ci_head_states")).toEqual([]);
          expect(
            await first.query("select id from forge_ci_head_states where due_at is not null"),
          ).toEqual([]);
          expect(
            await first.query(
              "select id from integration_inbox where connection_key='forge_machine:request:v1'",
            ),
          ).toEqual([]);
        } else if (exact) {
          vi.stubEnv("UNC_TASK_REPOSITORY_EXECUTION", "1");
          const current = consumer;
          consumer = Object.assign(() => Promise.reject(Error("stop after bind")), {
            firstBind: current.firstBind,
          });
          expect((await send()).status).not.toBe(200);
          expect(
            await first.query(
              "select payload#>>'{ci,terminalPipelineId}' id from integration_inbox where connection_key='forge_staged_fact:v1'",
            ),
          ).toEqual([{ id: null }]);
          if (mode === "witnessed")
            await first.query("update forge_ci_head_states set pr_witnesses='[]'");
          consumer = current;
        } else expect((await send()).status).toBe(200);
        await add(3, 12);
        if (expires)
          await first.query(
            "update account_integrations set config=jsonb_set(config,'{expiresAt}','null'::jsonb) where id=$1",
            [patId],
          );
        else if (exact) await recover("synthetic");
        expect((await send()).status).toBe(200);
        if (unbound) {
          if (mode === "historical")
            await first.query(
              "update integration_inbox set access_target=access_target #- '{frozen,machine,gitlabMr}' where connection_key='forge_staged_fact:v1'",
            );
          else
            expect(
              await first.query(
                "select access_target#>'{frozen,machine,recipients}' recipients from integration_inbox where connection_key='forge_staged_fact:v1'",
              ),
            ).toEqual([{ recipients: [] }]);
          await recoverMachineFacts(first.db);
          expect((await send()).status).toBe(200);
          await recoverMachineFacts(first.db);
          expect(await first.query("select id from forge_ci_head_states")).toEqual([]);
          expect(
            await first.query(
              "select task_id from integration_inbox where connection_key='forge_machine:request:v1'",
            ),
          ).toEqual([]);
          return;
        }
        if (mode === "ci-only") {
          await first.query(`create function reject_handoff() returns trigger language plpgsql as $$
            begin if new.access_target#>>'{frozen,completion,kind}'='handed_off' then
              if not exists (select from tasks where id='${original}' and card_change_seq>${target?.initial?.version}) then raise exception 'missing cursor'; end if;
              raise exception 'rollback with cursor'; end if; return new; end $$`);
          await first.query(
            "create constraint trigger reject_handoff after update on integration_inbox deferrable initially deferred for each row execute function reject_handoff()",
          );
          await expect(recoverMachineFacts(first.db)).rejects.toMatchObject({
            cause: { message: "rollback with cursor" },
          });
          await first.query("drop trigger reject_handoff on integration_inbox");
          expect(target?.frames).toEqual([]);
          expect((await target?.fresh())?.version).toBe(target?.initial?.version);
        }
        await recoverMachineFacts(first.db);
        await recoverMachineFacts(first.db);
        expect(
          await first.query(
            "select access_target#>>'{frozen,completion,kind}' completion from integration_inbox where connection_key='forge_staged_fact:v1'",
          ),
        ).toEqual([{ completion: "handed_off" }]);
        expect(
          await first.query(
            "select task_id from integration_inbox where connection_key='forge_machine:request:v1' order by task_id",
          ),
        ).toEqual(
          mode === "retained" || resident
            ? []
            : (mode === "common" ? [original, peerTask] : [original])
                .sort()
                .map((task_id) => ({ task_id })),
        );
        if (target && peerView) {
          const { pinnedCiJob } = await import("@/server/integrations/forge/ci-pinned-job");
          const { writeMachineCi } = await import("@/server/integrations/forge/machine-receipts");
          const ci = pinnedCiJob(first.db, writeMachineCi);
          const [head] = await first.query<{ id: string }>("select id from forge_ci_head_states");
          const claim = must(await ci.claim(must(head, "head").id), "claim");
          if (mode === "skipped")
            expect(claim.row.prWitnesses.find((w) => w.prNumber === 0)?.terminalHints).toEqual([
              { id: "97", mr: 12, mrPipelineRequestId: "112" },
            ]);
          holdChecks = { entered: barrier(), resume: barrier() };
          const run = ci.run(claim);
          try {
            await Promise.race([
              holdChecks.entered.wait,
              run.then(() => {
                throw Error("provider not held");
              }),
            ]);
            const preparing = (await import("@/server/task-state/entity-recompute"))
              .recomputeTaskEntityFields;
            const state = await second.db.transaction((tx) =>
              preparing(tx, original, {
                entityFields: ["version", "ciOutcomeHandoff"],
                internalFields: [],
              }),
            );
            expect(state?.entity.ciOutcomeHandoff).toEqual({ stage: "preparing", headSha });
            expect(target.frames).toMatchObject([
              {
                fromVersion: target.initial?.version,
                toVersion: state?.entity.version,
                entity: { ciOutcomeHandoff: state?.entity.ciOutcomeHandoff },
              },
            ]);
            expect(peerView.frames).toEqual([]);
            expect(
              await second.db.transaction((tx) =>
                preparing(tx, peerTask, {
                  entityFields: ["version", "ciOutcomeHandoff"],
                  internalFields: [],
                }),
              ),
            ).toMatchObject({
              entity: { ciOutcomeHandoff: null, version: peerView.initial?.version },
            });
          } finally {
            holdChecks.resume.release();
            await ci.complete(claim, await run);
          }
          const settled = await target.fresh();
          expect(settled?.ciOutcomeHandoff).toBeNull();
          expect(target.frames.at(-1)).toMatchObject({
            toVersion: settled?.version,
            entity: { ciOutcomeHandoff: null },
          });
          expect(await peerView.fresh()).toMatchObject({
            ciOutcomeHandoff: null,
            version: peerView.initial?.version,
          });
          expect(peerView.frames).toEqual([]);
          expect(
            await first.query(
              "select ref_data#>>'{gitlabCiScope,status}' status from artifacts where task_id=$1",
              [original],
            ),
          ).toEqual([{ status: "success" }]);
          return;
        }
        if (mode === "common")
          expect(
            await first.query("select terminal_demand,pr_witnesses from forge_ci_head_states"),
          ).toMatchObject([
            {
              terminal_demand: true,
              pr_witnesses: [{ prNumber: 12 }, { prNumber: 0, terminalHints: [{ id: "99" }] }],
            },
          ]);
        else if (exact)
          expect(
            await first.query("select terminal_demand,pr_witnesses from forge_ci_head_states"),
          ).toMatchObject([
            {
              terminal_demand: true,
              pr_witnesses: [{ prNumber: 12 }, { terminalHints: [{ id: "99", mr: 12 }] }],
            },
          ]);
        else
          expect(
            await first.query("select terminal_demand,settled_demand from forge_ci_head_states"),
          ).toEqual([{ terminal_demand: false, settled_demand: true }]);
        expect(
          await first.query("select head_sha,inventory_status from forge_ci_head_states"),
        ).toEqual([{ head_sha: headSha, inventory_status: null }]);
        if (exact) {
          const { pinnedCiJob } = await import("@/server/integrations/forge/ci-pinned-job");
          const { writeMachineCi } = await import("@/server/integrations/forge/machine-receipts");
          const ci = pinnedCiJob(first.db, writeMachineCi);
          const [head] = await first.query<{ id: string }>("select id from forge_ci_head_states");
          const claim = must(await ci.claim(must(head, "head").id), "claim");
          await ci.complete(claim, await ci.run(claim));
          expect(operations.map((r) => r.op)).toContainEqual(
            expect.objectContaining({
              type: "readCommitChecks",
              pullRequestNumber: 12,
              retainedPipelineIds: ["99"],
            }),
          );
          const [result] = await first.query(
            "select terminal_demand,pr_witnesses,due_at from forge_ci_head_states",
          );
          expect(result?.terminal_demand).toBe(true);
          expect(result?.due_at).toBeInstanceOf(Date);
          const peer = expect.objectContaining({ prNumber: 13, status: "empty" }) as object;
          if (mode === "common") {
            expect(result?.pr_witnesses).not.toContainEqual(peer);
            expect(operations.map((r) => r.op)).toContainEqual(
              expect.objectContaining({
                type: "readCommitChecks",
                pullRequestNumber: 13,
                retainedPipelineIds: ["99"],
              }),
            );
          } else expect(result?.pr_witnesses).toContainEqual(peer);
          expect(result?.pr_witnesses).not.toContainEqual(
            expect.objectContaining({ prNumber: 12, status: "empty" }),
          );
        }
      },
    );
    it("machine signed GitLab holds a timestamp-free tag after its direct proof disappears", async () => {
      const { migrateStoppedGit } = await import("@/server/git/upgrade-convert");
      const { transferStoppedMachine } =
        await import("@/server/integrations/forge/machine-transfer");
      await first.db.transaction((tx) => migrateStoppedGit(tx));
      const row = await remote("a", "ra", "shared", "gitlab");
      await installPat(row);
      await activate(row);
      consumer = createForgeRemoteIngress({ stageVerified: (_, d) => Promise.resolve(d.binding) });
      const raw = {
        project: { id: 100, web_url: row.target.repoUrl },
        ref: "refs/tags/v1",
        after: headSha,
        checkout_sha: headSha,
        before: "0".repeat(40),
      };
      expect((await signedDirect(row, "tag", raw, "Tag Push Hook")).status).toBe(200);
      // Restore the timestamp-free legacy identity that predates signed message keys.
      const legacy = forgeOccurrenceKey(
        { host: "gitlab.com", id: "100" },
        raw.ref + ":state",
        "pushed",
        headSha,
      );
      const [fact] = await first.db
        .select()
        .from(integrationInbox)
        .where(eq(integrationInbox.eventType, "gitlab.tag.state"));
      const t = row.target;
      const semantic = digest([t.accountId, t.provider, t.origin, t.forgeRepoId, legacy]);
      const hash = digest([legacy, canonicalJson(must(fact, "fact").payload)]);
      await first.query(
        "update integration_inbox set access_target=jsonb_set(jsonb_set(access_target,'{frozen,occurrence}',to_jsonb($1::text)),'{frozen,semanticKey}',to_jsonb($2::text)), occurrence_id=$3,payload_hash=$4 where event_type='gitlab.tag.state'",
        [legacy, semantic, digest([t.projectId, t.remoteId, semantic]), hash],
      );
      const migrate = () =>
        first.db.transaction(async (tx) => {
          await migrateStoppedGit(tx);
          await transferStoppedMachine(tx);
        });
      await first.query(
        "update webhook_deliveries set status='failed',remote_outcome=null where delivery_id='tag'",
      );
      await expect(migrate()).rejects.toThrow("Missing GitLab tag receipt");
      await first.query(
        "update webhook_deliveries set status='done',remote_outcome='admitted',event='wrong' where delivery_id='tag'",
      );
      await expect(migrate()).rejects.toThrow("Missing or ambiguous signed tag receipt");
      expect(
        await first.query("select key from instance_settings where key='git_machine'"),
      ).toEqual([]);
      await first.query(
        "update webhook_deliveries set event='Tag Push Hook' where delivery_id='tag'",
      );
      await migrate();
      expect(
        await first.query(
          "select access_target#>>'{frozen,legacy,message}' message from integration_inbox where event_type='gitlab.tag.state'",
        ),
      ).toEqual([{ message: "tag" }]);
      await first.query("delete from webhook_deliveries where delivery_id='tag'");
      await migrate();
    });
    it("recovers a rolled-back signed GitLab note and queues its follow-up", async () => {
      vi.stubEnv("GITLAB_COM_OAUTH_CLIENT_ID", "fixture-client");
      vi.stubEnv("GITLAB_COM_OAUTH_CLIENT_SECRET", "fixture-secret");
      const row = await remote("a", "ra", "shared", "gitlab");
      await first.db.insert(credentialAccounts).values({
        id: "gitlab-writer",
        userId,
        accountId: String(actor.id),
        providerId: "gitlab",
        forgeLogin: actor.login,
      });
      await installPat(row);
      const binding = await activate(row);
      const note = (id: number) =>
        signedDirect(
          row,
          String(id),
          {
            object_kind: "note",
            project: { id: 100, web_url: row.target.repoUrl },
            user: { id: actor.id, username: actor.login },
            issue: { iid: 10, title: "Issue" },
            object_attributes: {
              action: "create",
              noteable_type: "Issue",
              author_id: actor.id,
              id,
              note: "@unc implement note " + String(id),
              created_at: revisionTime,
            },
          },
          "Note Hook",
        );
      await failAfterInboxInsert(async () => {
        expect((await note(91)).status).toBe(500);
      });
      expect(await deliveries()).toEqual([]);
      await recover("91");
      await processPending();
      expect(await first.db.$count(tasks), await reportDeliveries()).toBe(1);
      const task = await assertCreated(binding);
      expect(task.autoStartRequestedAt).not.toBeNull();
      vi.stubEnv("UNC_TASK_REPOSITORY_EXECUTION", "1");
      expect(await startRoutedTask(second.db, task.id)).toBe("started");
      expect(await first.db.select().from(pendingAgentInputs)).toMatchObject([
        { taskId: task.id, dispatchGuard: { kind: "forge_assignment" } },
      ]);
      expect((await note(92)).status).toBe(200);
      await processPending();
      expect(await first.db.$count(taskInputMailbox), await reportDeliveries()).toBe(1);
      expect(await first.db.$count(tasks)).toBe(1);
    });

    function pauseBody() {
      const reading = barrier(),
        resume = barrier();
      return {
        reading: reading.wait,
        resume: () => {
          resume.release();
        },
        wrap(request: Request) {
          const original = request.body;
          Object.defineProperty(request, "body", {
            value: new ReadableStream(
              {
                async pull(controller) {
                  reading.release();
                  await resume.wait;
                  controller.enqueue(new Uint8Array(await new Response(original).arrayBuffer()));
                  controller.close();
                },
              },
              { highWaterMark: 0 },
            ),
          });
        },
      };
    }

    function signedDirect(
      row: Remote,
      id: string,
      payload: JsonObject,
      event = "issue_comment",
      listener?: VerifiedListener,
      pause?: ReturnType<typeof pauseBody>,
    ) {
      const { projectId, remoteId } = row.target;
      const request =
        row.target.provider === "github"
          ? signed(row.url, directSecret, id, event, payload)
          : signedGitlab(row.url, id, event, payload);
      pause?.wrap(request);
      return receiveRemoteWebhook(
        request,
        { kind: "remote", projectId, remoteId },
        {
          db: first.db,
          delivery: remoteHookDelivery,
          consumer,
          listener,
          upgrade: () => {
            throw new Error("Fixture webhook already has current events");
          },
        },
      );
    }

    function signedNative(
      id: string,
      payload: JsonObject,
      installationId = 42,
      event = "issue_comment",
      listener?: VerifiedListener,
    ) {
      return handleGithubAppWebhook(
        signed(
          "https://unc.example/api/webhooks/github-app",
          must(FAKE_GITHUB_APP_CREDENTIALS.webhookSecret, "fixture App webhook secret"),
          id,
          event,
          { ...payload, installation: { id: installationId } },
        ),
        {
          db: first.db,
          listener,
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

    async function identityFixture(
      provider: "github" | "gitlab",
      options: {
        beforeArm?: boolean;
        linkBeforeHold?: "arm" | "witness";
        anyComment?: boolean;
      } = {},
    ) {
      const a = await remote("a", "ra", "shared", provider);
      const b = await remote("b", "rb", "shared", provider);
      const c = await remote("c", "rc", "shared", provider);
      await first.query("delete from credential_accounts where id='forge-writer-linked'");
      if (provider === "github") await installApp(["a", "b", "c"]);
      else {
        vi.stubEnv("GITLAB_COM_OAUTH_CLIENT_ID", "fixture-client");
        vi.stubEnv("GITLAB_COM_OAUTH_CLIENT_SECRET", "fixture-secret");
        await installPat(a, ["a", "b", "c"]);
      }
      const source = await activate(a);
      const selected = await activate(b, "comment.created", options);
      await activate(c);
      async function elect(project: string) {
        await first.db.transaction(async (tx) => {
          await lockRemoteCoverage(tx, accountId);
          await setForgeRepositoryDefaultProject(
            tx,
            source.connection,
            { origin: new URL(a.target.repoUrl).origin, id: "100" },
            project,
          );
        });
      }
      await elect("b");
      async function send(
        id: number,
        action: "create" | "update" | "deleted" = "create",
        row = a,
        text?: string,
        transportId = action + id,
      ) {
        const body = text ?? "@unc implement " + (action === "update" ? "changed" : "held command");
        const changed = "2026-10-20T10:01:00.000Z";
        const payload: JsonObject =
          provider === "github"
            ? {
                ...comment(65, id, body),
                action: action === "create" ? "created" : action === "update" ? "edited" : action,
                comment: {
                  id,
                  body,
                  user: actor,
                  updated_at: action === "create" ? revisionTime : changed,
                },
                ...(action === "update"
                  ? { changes: { body: { from: "@unc implement held command" } } }
                  : {}),
              }
            : {
                object_kind: "note",
                project: { id: 100, web_url: a.target.repoUrl },
                user: { id: actor.id, username: actor.login },
                issue: { iid: 65, title: "Issue" },
                object_attributes: {
                  action,
                  noteable_type: "Issue",
                  author_id: actor.id,
                  id,
                  note: body,
                  created_at: revisionTime,
                  ...(action === "update" ? { updated_at: changed } : {}),
                },
              };
        return signedDirect(
          row,
          transportId,
          payload,
          provider === "github" ? "issue_comment" : "Note Hook",
        );
      }
      const link = async (id = actor.id) => {
        await second.db.insert(credentialAccounts).values({
          id: "link-" + id,
          userId,
          accountId: String(id),
          providerId: provider,
          forgeLogin: actor.login,
        });
      };
      expect((await send(872)).status).toBe(200);
      if (options.linkBeforeHold) {
        const { getIntegrationProvider } = await import("@/server/integrations/routing/registry");
        const spec = getIntegrationProvider(provider);
        if (options.linkBeforeHold === "witness") {
          const prepare = must(spec.permissionWitness?.bind(spec), "permission hook");
          vi.spyOn(spec, "permissionWitness").mockImplementationOnce(async (db, input) => {
            await link();
            return prepare(db, input);
          });
        } else {
          const arm = must(spec.armIdentityPending?.bind(spec), "hold hook");
          vi.spyOn(spec, "armIdentityPending").mockImplementationOnce(async (tx, input) => {
            await link();
            return arm(tx, input);
          });
        }
      }
      if (!options.beforeArm) await processPending();
      const held = must((await deliveries())[0], "identity hold");
      expect(held, await reportDeliveries()).toMatchObject({
        status: options.beforeArm
          ? "pending"
          : options.linkBeforeHold
            ? "settled"
            : "awaiting_identity",
        ...(options.beforeArm ? { createProjectId: "b" } : { destinationProjectId: "b" }),
      });
      async function poll(id = held.id) {
        await first.query(
          "update integration_inbox_deliveries set due_at=now()-interval '1 second' where status='awaiting_identity'",
        );
        await processStagedForgeDelivery(second.db, id);
      }
      const journal = async () =>
        must((await first.db.select().from(integrationOutbox))[0], "prompt");
      async function dispatch(ack = true) {
        acknowledgePost = ack;
        const job = createStagedForgeOutboxDispatchJob(second.db);
        const op = await journal();
        const claimed = must((await job.claim(second.db, { limit: 1 }))[0], "claimed prompt");
        await job.complete(claimed, await job.run(claimed));
        expect(await journal(), JSON.stringify(operations)).toMatchObject({
          id: op.id,
          status: ack ? "sent" : "unconfirmed",
        });
      }
      return { a, b, c, selected, elect, send, held, link, poll, journal, dispatch };
    }

    it.each(["github", "gitlab"] as const)("identity journey %s", async (provider) => {
      const h = await identityFixture(provider);
      await h.dispatch();
      await h.elect("c");
      await remote("b", "other", "different", provider, "101");
      await first.db.transaction((tx) =>
        setDefaultProjectRemote(tx, { accountId, projectId: "b", id: "other" }),
      );
      const copy = (id = "signed-copy") =>
        provider === "github"
          ? signedNative(id, comment(65, 872, "@unc implement held command"))
          : h.send(872, "create", h.b, undefined, id);
      expect((await copy()).status).toBe(200);
      const competing = (await deliveries()).filter((d) => d.id !== h.held.id);
      expect(competing.length).toBeGreaterThan(0);
      await h.link();
      for (const d of competing) {
        expect(d.createProjectId).toBe("c");
        await processStagedForgeDelivery(first.db, d.id);
      }
      expect(await first.db.$count(tasks), await reportDeliveries()).toBe(0);
      await h.poll();
      await processPending(second.db);
      const task = await assertCreated(h.selected);
      vi.stubEnv("UNC_TASK_REPOSITORY_EXECUTION", "1");
      launches = [];
      const work: DeferredPostCommitWork[] = [];
      expect(
        await deferredPostCommitWork.run(work, () => startRoutedTask(second.db, task.id)),
      ).toBe("started");
      for (const job of work) await job.run(first.db);
      const effects = await first.db
        .select()
        .from(taskEffects)
        .where(and(eq(taskEffects.effectKind, "runtime_spawn"), eq(taskEffects.taskId, task.id)));
      const effect = must(effects[0], "launch");
      expect(effects).toHaveLength(1);
      expect(
        effect.ambiguityDetail,
        JSON.stringify([runtimeCommands, effect.state, effect.lastError]),
      ).toMatchObject({ kind: "spawn_ack_without_evidence" });
      expect(launches).toMatchObject([
        {
          commandId: runtimeSpawnAttemptFromEffect(effect).commandId,
          command: {
            taskId: task.id,
            projectSlug: "b",
            gitConfig: {
              repoUrl: h.b.target.repoUrl,
              verifiedOwner: { repositoryId: "100" },
              worktree: { parentBranch: "trunk-b" },
            },
          },
        },
      ]);
      await disconnectRuntime();
      await reconnect();
      expect((await copy()).status).toBe(200);
      expect((await copy("restart-copy")).status).toBe(200);
      await processPending(first.db);
      expect(
        (await deliveries()).every((d) => d.status === "settled"),
        await reportDeliveries(),
      ).toBe(true);
      expect(await startRoutedTask(first.db, task.id)).toBe("skipped");
      expect(await first.db.$count(tasks)).toBe(1);
      expect(await first.db.$count(agents)).toBe(1);
      expect(launches).toHaveLength(1);
      expect(operations.filter((x) => x.op.type === "postComment")).toHaveLength(1);
    });
    async function identityBlockers(row: Remote) {
      return second.db.transaction(async (tx) => {
        await lockRemoteCoverage(tx, accountId);
        const settings = await lockRemoteSettings(tx, {
          accountId,
          projectId: row.target.projectId,
        });
        return (
          await removalBlockers(
            tx,
            settings,
            must(
              settings.rows.find((r) => r.id === row.target.remoteId),
              "attachment",
            ),
          )
        ).filter((r) => /forge (send|identity prompt|delivery)/.test(r));
      });
    }
    const agePrompts = async () => {
      await first.query("update forge_identity_prompts set created_at=now()-interval '2 days'");
      await first.query(
        "update integration_outbox set created_at=now()-interval '2 days',provider_dispatch_lease_until=null",
      );
      await first.query("update integration_inbox set created_at=now()-interval '2 days'");
      await runTasklessExpiry(first.db, {
        tables: ["integration_inbox", "integration_outbox", "forge_identity_prompts"],
      });
    };
    async function reconcilePrompt() {
      await first.query(
        "update integration_outbox set provider_checkpoint=jsonb_set(provider_checkpoint,'{reconcileAfter}','1'),reconcile_due_at=now()-interval '1 second',reconcile_retry_after=null",
      );
      const job = createStagedForgeOutboxReconcileJob(second.db);
      const op = must((await job.claim(second.db, { limit: 1 }))[0], "prompt read");
      await job.complete(op, await job.run(op));
    }
    for (const provider of ["github", "gitlab"] as const) {
      it("identity journey recovers lost prompt after linking " + provider, async () => {
        const h = await identityFixture(provider);
        await h.dispatch(false);
        await socketClosed;
        await reconnect();
        await h.link();
        await h.poll();
        await processPending();
        await assertCreated(h.selected);
        await first.query("update integration_outbox set reconcile_due_at=null");
        await agePrompts();
        expect((await h.journal()).status).toBe("unconfirmed");
        expect(await identityBlockers(h.a)).not.toEqual([]);
        expect(await identityBlockers(h.b)).not.toEqual([]);
        expect(await identityBlockers(h.c)).toEqual([]);
        if (provider === "gitlab") {
          visibility = "private";
          await reconcilePrompt();
          expect((await h.journal()).status).toBe("unconfirmed");
          expect(operations.some((x) => x.op.type === "findCommentByMarker")).toBe(false);
          visibility = "public";
        }
        markerResult = "wrong";
        await reconcilePrompt();
        expect((await h.journal()).status).toBe("unconfirmed");
        markerResult = "found";
        await reconcilePrompt();
        expect((await h.journal()).status, JSON.stringify(operations)).toBe("sent");
        expect(operations.filter((x) => x.op.type === "postComment")).toHaveLength(1);
        expect(await identityBlockers(h.a)).toEqual([]);
        expect(await identityBlockers(h.b)).toEqual([]);
      });
      it("identity journey retains sent proof across duplicate " + provider, async () => {
        const h = await identityFixture(provider);
        await h.dispatch();
        await agePrompts();
        expect(await first.query("select state from forge_identity_prompts")).toEqual([
          { state: "sent" },
        ]);
        expect((await h.send(873)).status).toBe(200);
        await processPending();
        await h.poll();
        const job = createStagedForgeOutboxDispatchJob(first.db);
        for (const row of await job.claim(first.db, { limit: 4 }))
          await job.complete(row, await job.run(row));
        expect(operations.filter((x) => x.op.type === "postComment")).toHaveLength(1);
        await first.query(
          "update integration_inbox_deliveries set identity_expires_at=now()-interval '1 minute'",
        );
        const { createStagedForgeDeliveryJob } =
          await import("@/server/integrations/routing/processor");
        await createStagedForgeDeliveryJob(first.db).claim(first.db, { limit: 4 });
        await first.query(
          "update forge_identity_prompts set coordinates=jsonb_set(coordinates,'{prompt,expiresAt}',to_jsonb('2000-01-01T00:00:00.000Z'::text))",
        );
        await agePrompts();
        expect(await first.query("select state from forge_identity_prompts")).toEqual([]);
      });
      it("identity journey retries privacy on reconnect " + provider, async () => {
        const h = await identityFixture(provider);
        await h.link();
        await h.poll();
        visibility = "disconnect";
        await processPending();
        await socketClosed;
        expect(await first.db.$count(tasks)).toBe(0);
        expect((await deliveries())[0]?.status, await reportDeliveries()).toBe("pending");
        visibility = "public";
        await reconnect();
        await first.query(
          "update integration_inbox_deliveries set due_at=now()-interval '1 second',retry_not_before=null",
        );
        await processPending(second.db);
        await assertCreated(h.selected);
        expect(operations.filter((x) => x.op.type === "getCommentTarget")).toHaveLength(2);
        expect(
          operations.filter(
            (x) =>
              x.op.type === "getMemberAccessLevel" || x.op.type === "getCollaboratorPermission",
          ).length,
        ).toBeGreaterThanOrEqual(3);
      });
      it("identity journey expires linked pending offline " + provider, async () => {
        const h = await identityFixture(provider);
        await h.link();
        await h.poll();
        visibility = "disconnect";
        await processPending();
        await socketClosed;
        const count = operations.length;
        await first.query(
          "update integration_inbox_deliveries set identity_expires_at=now()-interval '1 minute',due_at=now()+interval '1 hour'",
        );
        const { createStagedForgeDeliveryJob } =
          await import("@/server/integrations/routing/processor");
        await createStagedForgeDeliveryJob(first.db).claim(first.db, { limit: 1 });
        await createStagedForgeOutboxDispatchJob(first.db).claim(first.db, { limit: 1 });
        expect((await h.journal()).status).toBe("superseded");
        expect((await deliveries())[0]?.reason).toBe("identity_expired");
        for (const r of [h.a, h.b, h.c]) expect(await identityBlockers(r)).toEqual([]);
        expect(operations).toHaveLength(count);
      });
      it("identity journey edit after link " + provider, async () => {
        const h = await identityFixture(provider);
        await h.link();
        await h.poll();
        expect((await h.send(872, "update")).status).toBe(200);
        const edit = must(
          (await deliveries()).find((d) => d.id !== h.held.id),
          "edit",
        );
        await processStagedForgeDelivery(first.db, edit.id);
        await processPending(second.db);
        expect((await assertCreated(h.selected)).content, await reportDeliveries()).toContain(
          "changed",
        );
      });
    }
    it.each([
      ["github", "arm"],
      ["gitlab", "arm"],
      ["github", "witness"],
      ["gitlab", "witness"],
    ] as const)("identity journey link before hold %s at %s", async (provider, linkBeforeHold) => {
      const h = await identityFixture(provider, { linkBeforeHold });
      const task = await assertCreated(h.selected);
      expect(
        operations.filter(
          (x) =>
            x.op.type ===
            (provider === "github" ? "getCollaboratorPermission" : "getMemberAccessLevel"),
        ).length,
      ).toBeGreaterThanOrEqual(2);
      expect(await first.db.$count(integrationOutbox)).toBe(0);
      vi.stubEnv("UNC_TASK_REPOSITORY_EXECUTION", "1");
      await startRoutedTask(second.db, task.id);
      expect(await first.db.$count(agents)).toBe(1);
    });
    it.each(["github", "gitlab"] as const)(
      "identity journey removes address before dispatch %s",
      async (provider) => {
        const h = await identityFixture(provider, { anyComment: true });
        acknowledgePost = true;
        expect((await h.send(872, "update", h.a, "withdrawn")).status).toBe(200);
        await processPending();
        expect(
          (await first.db.select().from(integrationSubjects))[0]?.winningContent,
          await reportDeliveries(),
        ).toMatchObject({ text: "withdrawn" });
        const job = createStagedForgeOutboxDispatchJob(second.db);
        const op = must((await job.claim(second.db, { limit: 1 }))[0], "prompt");
        await job.complete(op, await job.run(op));
        expect(operations.some((x) => x.op.type === "postComment")).toBe(false);
        expect((await h.journal()).status).toBe("superseded");
        await h.link();
        await h.poll();
        await processPending();
        expect(await first.db.$count(tasks)).toBe(0);
      },
    );
    it("identity journey retries a sign-in outage without renewing the deadline", async () => {
      const h = await identityFixture("gitlab");
      vi.stubEnv("GITLAB_COM_OAUTH_CLIENT_ID", "");
      vi.stubEnv("GITLAB_COM_OAUTH_CLIENT_SECRET", "");
      await h.poll();
      expect((await deliveries())[0], await reportDeliveries()).toMatchObject({
        status: "awaiting_identity",
        identityKey: h.held.identityKey,
        identityExpiresAt: h.held.identityExpiresAt,
      });
      const job = createStagedForgeOutboxDispatchJob(second.db);
      const op = must((await job.claim(second.db, { limit: 1 }))[0], "prompt");
      await job.complete(op, await job.run(op));
      expect((await h.journal()).status).toBe("pending");
      expect(operations.some((x) => x.op.type === "postComment")).toBe(false);
      vi.stubEnv("GITLAB_COM_OAUTH_CLIENT_ID", "fixture-client");
      vi.stubEnv("GITLAB_COM_OAUTH_CLIENT_SECRET", "fixture-secret");
      await first.query("update integration_outbox set due_at=now()-interval '1 second'");
      await h.dispatch();
      await h.link();
      await h.poll();
      const linked = must((await deliveries())[0], "linked pending");
      expect(linked.status).toBe("pending");
      vi.stubEnv("GITLAB_COM_OAUTH_CLIENT_ID", "");
      vi.stubEnv("GITLAB_COM_OAUTH_CLIENT_SECRET", "");
      const reads = operations.length;
      await processPending();
      expect(await first.db.$count(tasks)).toBe(0);
      expect(operations).toHaveLength(reads);
      expect((await deliveries())[0], await reportDeliveries()).toMatchObject({
        status: "pending",
        identityKey: linked.identityKey,
        receiptId: h.held.receiptId,
        identityExpiresAt: h.held.identityExpiresAt,
        destinationProjectId: "b",
      });
      vi.stubEnv("GITLAB_COM_OAUTH_CLIENT_ID", "fixture-client");
      vi.stubEnv("GITLAB_COM_OAUTH_CLIENT_SECRET", "fixture-secret");
      await first.query("update integration_inbox_deliveries set due_at=now()-interval '1 second'");
      await processPending(second.db);
      const task = await assertCreated(h.selected);
      vi.stubEnv("UNC_TASK_REPOSITORY_EXECUTION", "1");
      await startRoutedTask(second.db, task.id);
      expect(await first.db.$count(agents)).toBe(1);
      expect(operations.filter((x) => x.op.type === "postComment")).toHaveLength(1);
    });
    function deletionPayload(id = 872) {
      const body = "@unc implement held command";
      return {
        ...comment(65, id, body),
        action: "deleted",
        comment: { id, body, user: actor, updated_at: "2026-10-20T10:01:00.000Z" },
      };
    }
    async function runPrompt() {
      const job = createStagedForgeOutboxDispatchJob(second.db);
      for (const op of await job.claim(second.db, { limit: 1 }))
        await job.complete(op, await job.run(op));
    }
    it.each(["original", "deletion"])(
      "identity journey deletion before arm, %s first",
      async (order) => {
        const h = await identityFixture("github", { beforeArm: true });
        expect((await h.send(872, "deleted")).status).toBe(200);
        const deletion = must(
          (await deliveries()).find((d) => d.id !== h.held.id),
          "delete",
        );
        await h.elect("c");
        await failAfterInboxInsert(async () => {
          expect(
            (await signedDirect(h.b, "copy", comment(65, 872, "@unc implement held command")))
              .status,
          ).toBe(500);
        });
        if (order === "original") {
          await processStagedForgeDelivery(first.db, h.held.id);
          await runPrompt();
          await agePrompts();
          expect(
            (await deliveries()).find((d) => d.id === h.held.id)?.status,
            await reportDeliveries(),
          ).toBe("settled");
        }
        await processStagedForgeDelivery(second.db, deletion.id);
        expect(
          (await first.db.select().from(integrationSubjects))[0]?.winningContent?.retractedOriginal,
          await reportDeliveries(),
        ).toBeTruthy();
        await agePrompts();
        await first.query("update integration_subjects set created_at=now()-interval '2 days'");
        await runTasklessExpiry(first.db, { tables: ["integration_subjects"] });
        await h.link();
        await recover("copy");
        await processPending();
        await runPrompt();
        expect(await first.db.$count(tasks), await reportDeliveries()).toBe(0);
        expect(operations.some((x) => x.op.type === "postComment")).toBe(false);
      },
    );
    it.each(["direct", "native", "inbox", "resumed retry", "before locked acceptance"])(
      "identity journey canonical veto %s",
      async (transport) => {
        const h = await identityFixture("github");
        await h.link();
        await h.poll();
        expect((await deliveries()).find((d) => d.id === h.held.id)?.status).toBe("pending");
        const admit = async () => {
          expect((await h.send(872, "deleted")).status).toBe(200);
        };
        const retry = transport === "direct" || transport === "native";
        if (transport === "resumed retry") {
          await processStagedForgeDelivery(second.db, h.held.id, {
            beforeCreateApplication: () => Promise.reject(new RoutingDeferred("runtime_offline")),
          });
          expect((await deliveries())[0]).toMatchObject({
            status: "pending",
            retryLastError: "deferred:runtime_offline",
          });
          await first.query(
            "update integration_inbox_deliveries set due_at=now()-interval '1 second',retry_not_before=null where id=$1",
            [h.held.id],
          );
        }
        if (transport === "inbox" || transport === "resumed retry") await admit();
        if (retry)
          await failAfterInboxInsert(async () => {
            const result =
              transport === "direct"
                ? await h.send(872, "deleted")
                : await signedNative("deleted872", deletionPayload());
            expect(result.status).toBe(500);
          });
        await processStagedForgeDelivery(
          second.db,
          h.held.id,
          transport === "before locked acceptance" ? { beforeCreateApplication: admit } : undefined,
        );
        expect(await first.db.$count(tasks), await reportDeliveries()).toBe(0);
        expect((await deliveries()).find((d) => d.id === h.held.id)).toMatchObject({
          status: "pending",
          claimToken: null,
          decision: null,
          ...(transport === "resumed retry" ? { retryAttempts: 1 } : {}),
        });
        if (retry) await recover("deleted872");
        const deletion = must(
          (await deliveries()).find((d) => d.id !== h.held.id),
          "delete",
        );
        await processStagedForgeDelivery(first.db, deletion.id);
        await expectDisposition(h.held, withdrawn);
        await expectDisposition(deletion, withdrawn);
        await processPending();
        await runPrompt();
        expect(operations.some((x) => x.op.type === "postComment")).toBe(false);
        expect(runtimeCommands).not.toContain("SpawnAgent");
        expect(await first.db.$count(tasks)).toBe(0);
        expect(
          (await first.db.select().from(integrationSubjects))[0]?.tombstone,
          await reportDeliveries(),
        ).toBe(true);
      },
    );
    it.each(["inbox", "retry", "claimed", "uncertain", "unrelated"])(
      "identity journey prompt veto %s",
      async (timing) => {
        const h = await identityFixture("github");
        if (timing === "uncertain") {
          await h.dispatch(false);
          await socketClosed;
          await reconnect();
        }
        if (timing === "unrelated") {
          expect(
            (
              await signedDirect(h.b, "wrong-author", {
                ...deletionPayload(),
                sender: { ...actor, id: 78 },
              })
            ).status,
          ).toBe(200);
          const deletion = deletionPayload();
          expect(
            (
              await signedNative("unverified-author", {
                ...deletion,
                comment: { ...deletion.comment, user: {} },
              })
            ).status,
          ).toBe(200);
          expect((await h.send(873, "deleted")).status).toBe(200);
          await h.dispatch();
          return;
        }
        const job = createStagedForgeOutboxDispatchJob(second.db);
        const claimed =
          timing === "claimed"
            ? must((await job.claim(second.db, { limit: 1 }))[0], "prompt")
            : null;
        if (timing === "retry")
          await failAfterInboxInsert(async () => {
            expect((await signedNative("del", deletionPayload())).status).toBe(500);
          });
        else expect((await h.send(872, "deleted")).status).toBe(200);
        if (timing === "uncertain") {
          await processPending();
          await agePrompts();
          expect(await identityBlockers(h.a)).not.toEqual([]);
          expect(await identityBlockers(h.b)).not.toEqual([]);
          markerResult = "found";
          await reconcilePrompt();
          expect((await h.journal()).status).toBe("sent");
          expect(operations.filter((x) => x.op.type === "postComment")).toHaveLength(1);
          return;
        }
        if (claimed) await job.complete(claimed, await job.run(claimed));
        else await runPrompt();
        expect(operations.some((x) => x.op.type === "postComment")).toBe(false);
        expect((await h.journal()).status).toBe("superseded");
        expect(await first.query("select state from forge_identity_prompts")).toEqual([]);
        if (timing === "inbox") {
          expect((await h.send(873)).status).toBe(200);
          await processPending();
          acknowledgePost = true;
          await runPrompt();
          expect(operations.filter((x) => x.op.type === "postComment")).toHaveLength(1);
          const sibling = must(
            (await deliveries()).find((d) => d.status === "awaiting_identity"),
            "sibling hold",
          );
          await h.link();
          await h.poll(sibling.id);
          await processPending();
          const task = await assertCreated(h.selected);
          expect((await deliveries()).find((d) => d.id === sibling.id)?.taskId).toBe(task.id);
          expect(await first.db.$count(tasks)).toBe(1);
          expect((await deliveries()).find((d) => d.id === h.held.id)?.reason).toBe(
            "deleted_before_identity",
          );
        }
      },
    );
    it("identity journey fences GitHub deletion after the post checkpoint", async () => {
      const h = await identityFixture("github");
      const cp = await import("@/server/integrations/outbound/checkpoints");
      const write = cp.writeProviderCheckpoint;
      let status: number | undefined;
      const spy = vi
        .spyOn(cp, "writeProviderCheckpoint")
        .mockImplementationOnce(async (...args) => {
          await write(...args);
          status = (await h.send(872, "deleted")).status;
        });
      try {
        await runPrompt();
      } finally {
        spy.mockRestore();
      }
      expect(status).toBe(200);
      expect(operations.some((x) => x.op.type === "postComment")).toBe(false);
      expect((await h.journal()).status).toBe("superseded");
      expect(await first.query("select state from forge_identity_prompts")).toEqual([]);
    });
    it("identity journey accepted before frozen GitHub deletion", async () => {
      const h = await identityFixture("github");
      await h.link();
      await h.poll();
      await processStagedForgeDelivery(second.db, h.held.id);
      expect((await h.send(872, "deleted")).status).toBe(200);
      const deletion = must(
        (await deliveries()).find((d) => d.id !== h.held.id),
        "delete",
      );
      const task = await assertCreated(h.selected);
      await processStagedForgeDelivery(first.db, deletion.id);
      expect(
        await first.db.select().from(taskInputMailbox),
        await reportDeliveries(),
      ).toMatchObject([{ taskId: task.id, deliveryId: deletion.id }]);
      expect((await first.db.select().from(integrationSubjects))[0]?.tombstone).toBe(true);
    });
    it("identity journey refuses public to confidential after prompt", async () => {
      const h = await identityFixture("gitlab");
      await h.dispatch();
      visibility = "private";
      await h.link();
      await h.poll();
      await processPending();
      expect(await first.db.$count(tasks)).toBe(0);
      expect((await deliveries())[0]?.decision).toBe("refused");
    });
    async function expectDisposition(
      delivery: typeof integrationInboxDeliveries.$inferSelect,
      outcome: { decision: string; reason: string | null },
    ) {
      expect(
        (await deliveries()).find((d) => d.id === delivery.id),
        await reportDeliveries(),
      ).toMatchObject({
        status: "settled",
        ...outcome,
      });
      const [receipt] = await first.db
        .select()
        .from(integrationReceipts)
        .where(eq(integrationReceipts.id, must(delivery.receiptId, "receipt")));
      expect(receipt).toMatchObject(outcome);
    }
    const withdrawn = { decision: "ignored", reason: "deleted_before_identity" };
    it.each(["poll first", "deletion first", "prior refusal", "saved retry"])(
      "identity journey GitHub withdrawal: %s",
      async (order) => {
        const h = await identityFixture("github");
        let expected = withdrawn;
        if (order === "prior refusal") {
          await first.db
            .update(projectLoops)
            .set({ enabled: false })
            .where(eq(projectLoops.id, h.selected.loopId));
          await h.poll();
          const prior = must(
            (await deliveries()).find((d) => d.id === h.held.id),
            "prior disposition",
          );
          expect(prior.decision, await reportDeliveries()).toBe("refused");
          expected = { decision: "refused", reason: must(prior.reason, "refusal reason") };
        }
        if (order === "saved retry") {
          await failAfterInboxInsert(async () => {
            expect((await h.send(872, "deleted")).status).toBe(500);
          });
          await h.poll();
          await runPrompt();
          await recover("deleted872");
        } else expect((await h.send(872, "deleted")).status).toBe(200);
        const deletion = must(
          (await deliveries()).find((d) => d.id !== h.held.id),
          "delete",
        );
        if (order === "poll first") await h.poll();
        await runPrompt();
        await processStagedForgeDelivery(second.db, deletion.id);
        if (order === "deletion first") await h.poll();
        await expectDisposition(h.held, expected);
        await expectDisposition(deletion, withdrawn);
        await h.link();
        await processPending();
        await runPrompt();
        expect(operations.some((x) => x.op.type === "postComment")).toBe(false);
        expect(await first.db.$count(tasks)).toBe(0);
        expect(runtimeCommands).not.toContain("SpawnAgent");
      },
    );
    it("identity journey GitHub delete after link and disconnect", async () => {
      const h = await identityFixture("github");
      await h.link();
      await h.poll();
      await h.elect("c");
      await disconnect(h.selected.ref);
      expect((await h.send(872, "deleted")).status).toBe(200);
      const deletion = must(
        (await deliveries()).find((d) => d.id !== h.held.id),
        "delete",
      );
      expect(deletion.createProjectId).toBe("b");
      await processStagedForgeDelivery(first.db, deletion.id);
      expect(
        (await deliveries()).find((d) => d.id === h.held.id)?.reason,
        await reportDeliveries(),
      ).toBe("deleted_before_identity");
      await processPending(second.db);
      expect(await first.db.$count(tasks)).toBe(0);
    });
    it.each(["github", "gitlab"] as const)(
      "identity journey refuses stale selection on %s",
      async (provider) => {
        const h = await identityFixture(provider);
        await first.db
          .update(projectLoops)
          .set({ enabled: false })
          .where(eq(projectLoops.id, h.selected.loopId));
        await h.elect("c");
        await h.link();
        await h.poll();
        await processPending();
        expect((await deliveries())[0]?.status, await reportDeliveries()).toBe("settled");
        expect(await first.db.$count(tasks)).toBe(0);
        const job = createStagedForgeOutboxDispatchJob(first.db);
        expect(await job.claim(first.db, { limit: 1 })).toEqual([]);
        expect((await h.journal()).status).toBe("superseded");
      },
    );
    for (const provider of ["github", "gitlab"] as const)
      it.each([true, false])(
        "identity journey refused " + provider + " stays frozen through cleanup, transport=%s",
        async (retry) => {
          const h = await identityFixture(provider);
          await h.dispatch();
          await h.elect("c");
          const copy = () => h.send(872, "create", h.b, undefined, "refused-copy");
          if (retry)
            await failAfterInboxInsert(async () => {
              expect((await copy()).status).toBe(500);
            });
          else expect((await copy()).status).toBe(200);
          await first.db
            .update(projectLoops)
            .set({ enabled: false })
            .where(eq(projectLoops.id, h.selected.loopId));
          await h.link();
          await h.poll();
          await processStagedForgeDelivery(second.db, h.held.id);
          expect(
            (await deliveries()).find((d) => d.id === h.held.id)?.status,
            await reportDeliveries(),
          ).toBe("settled");
          const sweep = async () => {
            await first.query("update integration_subjects set created_at=now()-interval '2 days'");
            await agePrompts();
            await runTasklessExpiry(first.db, { tables: ["integration_subjects"] });
          };
          await sweep();
          expect(await first.db.$count(integrationSubjects)).toBe(1);
          if (retry) await recover("refused-copy");
          await processPending(second.db);
          await runPrompt();
          expect(
            (await deliveries()).find((d) => d.createProjectId === "c")?.reason,
            await reportDeliveries(),
          ).toBe("forge_semantic_duplicate");
          expect(await first.db.$count(tasks)).toBe(0);
          expect(operations.filter((x) => x.op.type === "postComment")).toHaveLength(1);
          await sweep();
          expect(await first.db.$count(integrationSubjects)).toBe(0);
        },
      );
    it.each(["before", "after"] as const)(
      "identity journey GitHub deletion admitted %s expiry preserves the terminal receipt",
      async (timing) => {
        const h = await identityFixture("github");
        await h.elect("c");
        const raw = comment(65, 872, "@unc implement held command");
        expect((await signedDirect(h.b, "copy", raw)).status).toBe(200);
        const copy = must(
          (await deliveries()).find((d) => d.id !== h.held.id),
          "copy",
        );
        expect(copy.createProjectId).toBe("c");
        const admitDelete = async () => {
          expect((await h.send(872, "deleted")).status).toBe(200);
        };
        if (timing === "before") await admitDelete();
        await first.query("update integration_inbox_deliveries set due_at=now()+interval '1 hour'");
        await first.query(
          "update integration_inbox_deliveries set identity_expires_at=now()-interval '1 minute' where status='awaiting_identity'",
        );
        const { createStagedForgeDeliveryJob } =
          await import("@/server/integrations/routing/processor");
        await createStagedForgeDeliveryJob(first.db).claim(first.db, { limit: 1 });
        await createStagedForgeOutboxDispatchJob(first.db).claim(first.db, { limit: 1 });
        const original = async () => (await deliveries()).find((d) => d.id === h.held.id);
        expect(await original(), await reportDeliveries()).toMatchObject({
          status: "settled",
          reason: "identity_expired",
        });
        if (timing === "after") await admitDelete();
        const deletion = must(
          (await deliveries()).find((d) => d.id !== h.held.id && d.id !== copy.id),
          "delete",
        );
        expect(deletion.createProjectId).toBe("b");
        await agePrompts();
        await first.query(
          "update integration_inbox_deliveries set due_at=now()-interval '1 second' where status='pending'",
        );
        await processStagedForgeDelivery(second.db, deletion.id);
        await expectDisposition(copy, withdrawn);
        await expectDisposition(deletion, withdrawn);
        await expectDisposition(h.held, { decision: "refused", reason: "identity_expired" });
        expect(
          (await first.db.select().from(integrationSubjects))[0]?.winningContent?.retractedOriginal,
        ).toBeTruthy();
        await h.link();
        await processPending();
        expect(await first.db.$count(tasks)).toBe(0);
      },
    );
    it.each(["held", "copy first", "transport", "direct retry", "native retry"] as const)(
      "identity journey GitHub retains retraction authority through expiry: %s",
      async (ordering) => {
        const h = await identityFixture("github");
        await h.elect("c");
        const raw = comment(65, 872, "@unc implement held command");
        if (ordering === "transport") {
          await failAfterInboxInsert(async () => {
            expect((await signedDirect(h.b, "copy", raw)).status).toBe(500);
          });
        } else {
          expect((await signedDirect(h.b, "copy", raw)).status).toBe(200);
          if (ordering === "held") {
            await processPending();
            expect(
              (await deliveries()).find((d) => d.createProjectId === "c")?.reason,
              await reportDeliveries(),
            ).toBe("forge_semantic_duplicate");
            expect((await signedDirect(h.c, "pending-copy", raw)).status).toBe(200);
          }
        }
        await first.query("update integration_inbox_deliveries set due_at=now()+interval '1 hour'");
        await first.query(
          "update integration_inbox_deliveries set identity_expires_at=now()-interval '1 minute' where id=$1",
          [h.held.id],
        );
        const { createStagedForgeDeliveryJob } =
          await import("@/server/integrations/routing/processor");
        await createStagedForgeDeliveryJob(first.db).claim(first.db, { limit: 1 });
        await createStagedForgeOutboxDispatchJob(first.db).claim(first.db, { limit: 1 });
        await first.query("update integration_subjects set created_at=now()-interval '2 days'");
        await agePrompts();
        await runTasklessExpiry(first.db, { tables: ["integration_subjects"] });
        const original = async () => (await deliveries()).find((d) => d.id === h.held.id);
        expect((await original())?.reason, await reportDeliveries()).toBe("identity_expired");
        const retry = ordering.endsWith("retry");
        if (retry)
          await failAfterInboxInsert(async () => {
            const res =
              ordering === "native retry"
                ? await signedNative("deleted872", deletionPayload())
                : await h.send(872, "deleted");
            expect(res.status).toBe(500);
          });
        else expect((await h.send(872, "deleted")).status).toBe(200);
        if (ordering === "copy first" || retry) {
          await h.link();
          const copy = must(
            (await deliveries()).find((d) => d.createProjectId === "c"),
            "copy at C",
          );
          await first.query(
            "update integration_inbox_deliveries set due_at=now()-interval '1 second' where id=$1",
            [copy.id],
          );
          await processStagedForgeDelivery(first.db, copy.id);
          expect(
            (await deliveries()).find((d) => d.id === copy.id)?.reason,
            await reportDeliveries(),
          ).toBe("tombstoned");
          expect(await first.db.$count(tasks)).toBe(0);
        }
        if (retry) {
          await agePrompts();
          await recover("deleted872");
        }
        const deletion = must(
          (await deliveries()).find((d) => d.id !== h.held.id && d.createProjectId === "b"),
          "delete at B",
        );
        await processStagedForgeDelivery(second.db, deletion.id);
        expect(
          (await first.db.select().from(integrationSubjects))[0]?.winningContent?.retractedOriginal,
          await reportDeliveries(),
        ).toBeTruthy();
        if (ordering !== "copy first" && !retry) await h.link();
        if (ordering === "transport") await recover("copy");
        await first.query(
          "update integration_inbox_deliveries set due_at=now()-interval '1 second' where status<>'settled'",
        );
        for (const d of await deliveries())
          if (d.status !== "settled") await processStagedForgeDelivery(first.db, d.id);
        await processPending();
        expect(await first.db.$count(tasks), await reportDeliveries()).toBe(0);
        await agePrompts();
        expect(await original()).toBeUndefined();
      },
    );
    it("identity journey GitHub signed copy remains retracted through transport expiry", async () => {
      const h = await identityFixture("github");
      await h.elect("c");
      const raw = comment(65, 872, "@unc implement held command");
      expect((await signedDirect(h.b, "copy", raw)).status).toBe(200);
      await processPending();
      await failAfterInboxInsert(async () => {
        expect((await signedDirect(h.c, "late-copy", raw)).status).toBe(500);
      });
      expect((await h.send(872, "deleted")).status).toBe(200);
      await processPending();
      expect(
        (await deliveries()).filter((d) => d.reason === "deleted_before_identity").length,
        await reportDeliveries(),
      ).toBe(2);
      expect(
        (await deliveries()).filter((d) => d.reason === "forge_semantic_duplicate"),
      ).toHaveLength(1);
      await first.query("update integration_subjects set created_at=now()-interval '2 days'");
      const sweep = () => runTasklessExpiry(first.db, { tables: ["integration_subjects"] });
      await sweep();
      expect(await first.db.$count(integrationSubjects)).toBe(1);
      await h.link();
      expect((await h.send(872, "update", h.c)).status).toBe(200);
      await processPending();
      expect(
        (await deliveries()).some(
          (d) => d.createProjectId === "c" && d.reason === "stale_revision",
        ),
        await reportDeliveries(),
      ).toBe(true);
      await recover("late-copy");
      await processPending(second.db);
      expect(await first.db.$count(tasks), await reportDeliveries()).toBe(0);
      await sweep();
      expect(await first.db.$count(integrationSubjects)).toBe(0);
    });
    it("identity journey binds a claimless resolver without Run as", async () => {
      const { b, taskId, revisionId } = await preparePinnedPrOwner(
        "comment.created",
        headSha,
        true,
      );
      await first.db.transaction((tx) =>
        insertPrProof(tx, taskId, b.target.projectId, randomUUID(), headSha),
      );
      const [link] = await first.db
        .delete(credentialAccounts)
        .where(eq(credentialAccounts.id, "forge-writer-linked"))
        .returning();
      expect(
        (await signedDirect(b, "claimless", prComment(702, "@unc implement held follow-up")))
          .status,
      ).toBe(200);
      await processPending();
      const d = must((await deliveries())[0], "resolver");
      expect(d, await reportDeliveries()).toMatchObject({
        status: "awaiting_identity",
        selectedRevisionId: revisionId,
      });
      expect(await first.db.$count(taskSubscriptions)).toBe(0);
      await first.db.insert(credentialAccounts).values(must(link, "link"));
      await first.query("update integration_inbox_deliveries set due_at=now()-interval '1 second'");
      await processStagedForgeDelivery(second.db, d.id);
      await processPending();
      expect((await deliveries())[0], await reportDeliveries()).toMatchObject({
        taskId,
        decision: "followup",
        selectedRevisionId: revisionId,
      });
    });
    for (const mode of ["original", "replacement", "task lock", "delivery lock"] as const)
      it.each(["github", "gitlab"] as const)(
        "identity journey fences confirmed root " + mode + " on %s",
        async (provider) => {
          const replace = mode === "replacement";
          const h = await identityFixture(provider);
          await h.link();
          await h.poll();
          await processPending();
          await assertCreated(h.selected);
          expect((await h.send(873)).status).toBe(200);
          const d = must(
            (await deliveries()).find((x) => x.id !== h.held.id),
            "reply",
          );
          const [claim] = await first.db
            .select()
            .from(taskSubscriptions)
            .where(eq(taskSubscriptions.purpose, "continuation"));
          const root = must(claim, "root");
          const { scopedKey } = await import("@/server/integrations/routing/registry");
          const { confirmPendingRoot } = await import("@/server/integrations/routing/pending-root");
          const marker = "pending-comment";
          const scope = scopedKey(
            { accountId, provider, connectionKey: must(root.triggerConnectionKey, "connection") },
            "pending-root",
            marker,
          );
          await first.db
            .update(taskSubscriptions)
            .set({ key: marker, keyScope: scope, status: "pending_root" })
            .where(eq(taskSubscriptions.id, root.id));
          await first.db
            .update(integrationInbox)
            .set({ parentSubjectKey: marker })
            .where(eq(integrationInbox.id, d.inboxId));
          await first.db
            .update(integrationInboxDeliveries)
            .set({
              status: "held",
              reason: "parent_unresolved",
              holdUntil: new Date(Date.now() + 60000),
            })
            .where(eq(integrationInboxDeliveries.id, d.id));
          const confirm = () =>
            first.db.transaction((tx) =>
              confirmPendingRoot(tx, root.id, { scope: root.keyScope, key: root.key }),
            );
          if (mode === "task lock" || mode === "delivery lock") {
            await second.query(
              "update integration_inbox_deliveries set hold_until=clock_timestamp()+interval '2 seconds' where id=$1",
              [d.id],
            );
            const expired = async () =>
              must(
                (
                  await second.query<{ expired: boolean }>(
                    "select clock_timestamp()>=hold_until as expired from integration_inbox_deliveries where id=$1",
                    [d.id],
                  )
                )[0],
                "deadline",
              ).expired;
            await second.query("begin");
            let run: Promise<void> | undefined;
            try {
              if (mode === "task lock")
                await second.query("select id from tasks where id=$1 for update", [root.taskId]);
              else
                await second.query(
                  "select id from integration_inbox_deliveries where id=$1 for update",
                  [d.id],
                );
              run = confirm();
              expect(await env.waitUntilBlocked(first, { operation: run })).toContain(second.pid);
              expect(await expired()).toBe(false);
              while (!(await expired()))
                await new Promise<void>((resolve) => setImmediate(resolve));
            } finally {
              await second.query("rollback");
              await run;
            }
            expect((await deliveries()).find((x) => x.id === d.id)?.status).toBe("held");
            await processStagedForgeDelivery(second.db, d.id);
            expect(await first.db.$count(taskInputMailbox)).toBe(0);
            return;
          }
          await confirm();
          expect(
            (await deliveries()).find((x) => x.id === d.id)?.status,
            await reportDeliveries(),
          ).toBe("pending");
          if (replace)
            await first.db
              .update(taskSubscriptions)
              .set({ generation: root.generation + 1 })
              .where(eq(taskSubscriptions.id, root.id));
          await processStagedForgeDelivery(second.db, d.id);
          expect(
            (await deliveries()).find((x) => x.id === d.id)?.decision,
            await reportDeliveries(),
          ).toBe(replace ? "refused" : "followup");
          expect(await first.db.$count(taskInputMailbox)).toBe(replace ? 0 : 1);
        },
      );
    it.each(["runner", "batch"])(
      "does not claim after watchdog abort during staged expiry (%s)",
      async (mode) => {
        const h = await identityFixture("github");
        await first.query(
          "update integration_inbox_deliveries set identity_expires_at=now()-interval '1 minute'",
        );
        expect((await h.send(873)).status).toBe(200);
        const ready = must(
          (await deliveries()).find((row) => row.id !== h.held.id),
          "pending delivery",
        );
        const { loadEffectiveInbox } =
          await import("@/server/integrations/routing/occurrence-preparation");
        const { lockRemoteRouting } = await import("@/server/integrations/forge/remote-routing");
        const { createStagedForgeDeliveryJob } =
          await import("@/server/integrations/routing/processor");
        const { registerDueWorkJob, runDueWorkJobBatch, startDueWorkRunner } =
          await import("@/server/scheduler/due-work");
        const watchdog = await import("@/server/lib/tick-watchdog");
        const controller = new AbortController();
        const job = createStagedForgeDeliveryJob(second.db);
        const run = vi.spyOn(job, "run");
        const claim = vi.spyOn(job, "claim");
        const unregister = registerDueWorkJob({ ...job, pollMs: 60000 });
        const tick = vi
          .spyOn(watchdog, "runWithTickWatchdog")
          .mockImplementation(async (options, fn) => {
            if (options.name !== "due-work claim " + job.name) throw new Error("unrelated poll");
            return fn(controller.signal);
          });
        const stopped = new Error("claim expired");
        let pending: Promise<void> | undefined;
        try {
          await first.db.transaction(async (tx) => {
            await lockRemoteRouting(tx, must(await loadEffectiveInbox(tx, h.held), "inbox"));
            pending =
              mode === "batch"
                ? runDueWorkJobBatch(second.db, job.name).then(() => undefined)
                : startDueWorkRunner(second.db, { onError: () => undefined }).stop();
            void Promise.allSettled([pending]);
            expect(await env.waitUntilBlocked(second, { operation: pending })).toContain(first.pid);
            controller.abort(stopped);
          });
          await expect(claim.mock.results[0]?.value).rejects.toThrow("integration_routing_failed");
          expect(run).not.toHaveBeenCalled();
          expect((await deliveries()).find((row) => row.id === ready.id)).toMatchObject({
            claimToken: null,
            claimUntil: null,
          });
        } finally {
          if (pending) await Promise.allSettled([pending]);
          tick.mockRestore();
          unregister();
        }
        expect(await job.claim(second.db, { limit: 4 })).toEqual(
          expect.arrayContaining([expect.objectContaining({ id: ready.id })]),
        );
      },
    );

    it("identity journey rolls back the canonical writer waiting past cutoff", async () => {
      const h = await identityFixture("github");
      await h.link();
      await h.poll();
      const keeper = await env.session("identity cutoff gate");
      const gate = await installTriggerGate(
        keeper,
        "integration_receipts",
        "INSERT",
        "new.connection_key LIKE 'forge-routing-repo-v1:%'",
      );
      const { loadEffectiveInbox } =
        await import("@/server/integrations/routing/occurrence-preparation");
      const { lockRemoteRouting } = await import("@/server/integrations/forge/remote-routing");
      const { bindHeldRoute } = await import("@/server/integrations/forge/held-route");
      const deadline = await first.db.transaction(async (tx) => {
        const i = must(await loadEffectiveInbox(tx, h.held), "inbox");
        await lockRemoteRouting(tx, i);
        const end = new Date(Date.now() + 3000);
        const b = await bindHeldRoute(tx, i, {
          ...h.held,
          identityExpiresAt: end,
          identityKey: null,
        });
        await tx
          .update(integrationInboxDeliveries)
          .set({ identityKey: b.linkedKey, identityExpiresAt: end })
          .where(eq(integrationInboxDeliveries.id, h.held.id));
        return end.toISOString();
      });
      await gate.close();
      const run = processStagedForgeDelivery(second.db, h.held.id);
      try {
        expect(await env.waitUntilBlocked(second, { operation: run })).toContain(keeper.pid);
        const crossed = async () =>
          must(
            (
              await keeper.query<{ expired: boolean }>(
                "select clock_timestamp()>=$1::timestamptz as expired",
                [deadline],
              )
            )[0],
            "cutoff",
          ).expired;
        expect(await crossed()).toBe(false);
        while (!(await crossed())) await new Promise<void>((resolve) => setImmediate(resolve));
      } finally {
        await gate.open();
        await run;
        await gate.drop();
      }
      expect(await aliases()).toEqual([]);
      expect(await first.db.$count(tasks)).toBe(0);
      expect((await deliveries())[0]?.reason, await reportDeliveries()).toBe("identity_expired");
    });
    for (const provider of ["github", "gitlab"] as const) {
      it("identity journey suppresses only the staged credential " + provider, async () => {
        const h = await identityFixture(provider);
        const op = await h.journal();
        const { outboxExternalKey } =
          await import("@/server/integrations/outbound/external-failure");
        const key = must(outboxExternalKey(op, "getCommentTarget"), "credential");
        const { externalFailureCauses } = await import("@/server/db/schema");
        await first.db.insert(externalFailureCauses).values({
          ...key,
          id: "blocked-prompt",
          errorClass: "unauthorized",
          disposition: "access",
          firstFailedAt: now(),
          lastFailedAt: now(),
          blockedAt: now(),
          failureCount: 1,
        });
        const count = operations.length;
        const job = createStagedForgeOutboxDispatchJob(first.db);
        expect(await job.claim(first.db, { limit: 2 })).toEqual([]);
        expect((await h.journal()).status).toBe("superseded");
        expect(operations).toHaveLength(count);
        await h.link();
        await h.poll();
        await processPending();
        await assertCreated(h.selected);
      });
      it("identity journey parks uncertainty after original grant loss " + provider, async () => {
        const h = await identityFixture(provider);
        await h.dispatch(false);
        await socketClosed;
        await reconnect();
        await first.db
          .delete(accountIntegrationProjects)
          .where(eq(accountIntegrationProjects.projectId, "a"));
        const count = operations.length;
        await reconcilePrompt();
        expect(operations).toHaveLength(count);
        expect((await h.journal()).status).toBe("unconfirmed");
        expect(await identityBlockers(h.c)).toEqual([]);
        expect(await identityBlockers(h.b)).not.toEqual([]);
      });
    }
    it.each(["github", "gitlab"] as const)(
      "identity journey releases a certified unsent reservation on %s",
      async (provider) => {
        const h = await identityFixture(provider);
        const pause = Promise.withResolvers<() => void>();
        pauseIdentity = pause.resolve;
        const job = createStagedForgeOutboxDispatchJob(second.db);
        const op = must((await job.claim(second.db, { limit: 1 }))[0], "prompt");
        const running = job.run(op);
        const ack = await Promise.race([
          pause.promise,
          running.then(() => {
            throw new Error("posting identity not requested");
          }),
        ]);
        pauseIdentity = undefined;
        try {
          expect(await first.query("select state from forge_identity_prompts")).toEqual([
            { state: "reserved" },
          ]);
          await h.link();
          await h.poll();
        } finally {
          ack();
          await job.complete(op, await running);
        }
        expect(operations.some((x) => x.op.type === "postComment")).toBe(false);
        expect((await h.journal()).status).toBe("superseded");
        expect(await first.query("select state from forge_identity_prompts")).toEqual([]);
        await first.db
          .delete(credentialAccounts)
          .where(eq(credentialAccounts.accountId, String(actor.id)));
        await processPending();
        expect(await first.db.$count(tasks)).toBe(0);
        expect((await h.send(875)).status).toBe(200);
        await processPending();
        acknowledgePost = true;
        const next = must((await job.claim(second.db, { limit: 1 }))[0], "fresh address");
        await job.complete(next, await job.run(next));
        expect(operations.filter((x) => x.op.type === "postComment")).toHaveLength(1);
        expect(await first.query("select state from forge_identity_prompts")).toEqual([
          { state: "sent" },
        ]);
      },
    );
    function deliveries() {
      return first.db.select().from(integrationInboxDeliveries);
    }

    async function processPending(db: AppDb = first.db) {
      for (const delivery of await deliveries())
        if (!delivery.decision) await processStagedForgeDelivery(db, delivery.id);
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

    function publishPinnedPrFollowup(
      b: Awaited<ReturnType<typeof activate>>,
      event: "comment.created" | "pr.updated" | "tag" | "release",
      resolverOnly = false,
    ) {
      const eventType = `github.${event}`;
      return first.db.transaction(async (tx) => {
        await lockRemoteCoverage(tx, accountId);
        const frozen = must(await prepareForgeRemoteAuthority(tx, b.ref), "active B authority");
        return withForgeRemotePublication(tx, frozen, async () => {
          const definition = {
            name: `Attach B ${eventType}`,
            action: "follow_up" as const,
            ...(resolverOnly && event !== "tag" && event !== "release"
              ? {}
              : { runAsUserId: userId }),
            trigger: {
              provider: "github",
              eventTypes: [eventType],
              authorityConfig: { ...frozen.config, repository: { host: "github.com", id: repoId } },
            },
            config: {
              ownerResolver: "task_code",
              messages: { [eventType]: "B follow-up: {event.text}" },
              channelReplies: "{event.text}",
              attachAsChannel: !resolverOnly,
              afterClose: resolverOnly
                ? { mode: "reopen" as const, ttlDays: 7 }
                : { mode: "stop" as const, ttlDays: 0 },
            },
          };
          if (event !== "comment.created") {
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
    }

    async function insertPrProof(
      ownerTx: Tx,
      taskId: string,
      projectId: string,
      artifactId: string,
      artifactSha: string,
      coordinatorId?: number,
    ) {
      const [agent] = coordinatorId
        ? [{ id: coordinatorId }]
        : await ownerTx
            .insert(agents)
            .values({
              taskId,
              runtimeId,
              roleId: `${projectId}-coordinator`,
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
        projectId,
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
    }

    async function preparePinnedPrOwner(
      event: "comment.created" | "pr.updated",
      artifactSha: string,
      resolverOnly = false,
      native = false,
      www = false,
    ) {
      const row = await remote("project", "b", "shared");
      if (native) await installApp(["project"]);
      else
        await installPat(
          row,
          undefined,
          www
            ? { ...gitTokenBinding(row.target.origin), target: "https://www.github.com" }
            : undefined,
        );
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
      const revision = await publishPinnedPrFollowup(b, event, resolverOnly);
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
          beforeLifecycleEvent: resolverOnly
            ? undefined
            : (ownerTx, task) =>
                insertPrProof(ownerTx, taskId, task.projectId, artifactId, artifactSha),
        }),
      );
      expect(await first.db.select().from(tasks)).toMatchObject([
        { id: taskId, remoteId: b.target.remoteId, codeTarget: null, deliveryCode: "required" },
      ]);
      expect(await first.db.select().from(taskChannels)).toEqual([]);
      expect(await first.db.select().from(taskSubscriptions)).toEqual([]);
      return { b, taskId, artifactId, revisionId: revision.revisionId };
    }

    async function heldPeer() {
      const { migrateStoppedGit } = await import("@/server/git/upgrade-convert");
      const { releaseMachine, transferStoppedMachine } =
        await import("@/server/integrations/forge/machine-transfer");
      const { hashTaskStatePayload } = await import("@/server/task-state/payload-hash");
      await first.db.transaction(async (tx) => {
        await migrateStoppedGit(tx);
        await transferStoppedMachine(tx);
      });
      await first.db.transaction((tx) =>
        releaseMachine(tx, (_, v) => Promise.resolve(hashTaskStatePayload(v))),
      );
      const [row] = await first.query<{ id: string }>(
        "select value->>'clearance' id from instance_settings where key='git_release'",
      );
      const id = must(row, "clearance").id;
      const p = new VerifiedListener(first.db, id),
        q = new VerifiedListener(second.db, id);
      await p.start();
      await q.start();
      await p.checkpoint();
      consumer = createForgeRemoteIngress({ stageVerified });
      return { p, q, id };
    }

    async function coverDay(p: VerifiedListener, row: Remote) {
      const repo = tagRepoKey(row.target);
      await first.db.transaction((tx) => p.source(tx, row.target, "verified"));
      const past = Date.now() - 25 * 3600000;
      await first.query(
        "update instance_settings set value=jsonb_set(jsonb_set(jsonb_set(value,'{intake,gap}',to_jsonb($1::bigint)),array['intake','peers',$2,'start'],to_jsonb($1::bigint)),array['intake','sources',$3,'start'],to_jsonb($1::bigint)) where key='git_release'",
        [past, p.id, repo],
      );
      await p.checkpoint();
    }

    it.each([
      "complete",
      "first-day",
      "gap",
      "later",
      "join",
      "paused-push",
      "unbound-before",
      "unbound-after",
      "unbound-other",
      "legacy-unproved",
      "legacy-exact",
    ] as const)("held tag release: %s history across peer handoff", async (mode) => {
      const { p, q: initial, id } = await heldPeer();
      const q = mode === "join" ? new VerifiedListener(second.db, id) : initial;
      const { b, taskId } = await preparePinnedPrOwner("comment.created", headSha);
      await publishPinnedPrFollowup(b, "release", true);
      await first.query(
        "update project_subscriptions set enabled=false where 'github.tag'=any(event_types)",
      );
      if (mode !== "first-day") await coverDay(p, b);
      const tag = "build/v1",
        at = Date.now() - 60000;
      const raw = {
        repository: { ...itemRepo, pushed_at: new Date(at).toISOString() },
        sender: actor,
        ref: "refs/tags/" + tag,
        after: "d".repeat(40),
        before: "0".repeat(40),
      };
      const release = {
        repository: itemRepo,
        sender: actor,
        action: "published",
        release: {
          tag_name: tag,
          id: 100,
          name: tag,
          published_at: new Date(at + 1000).toISOString(),
        },
      };
      const paused = mode === "paused-push" ? pauseBody() : null;
      if (mode.startsWith("legacy-"))
        consumer = createForgeRemoteIngress({
          stageVerified: (_, d) => Promise.resolve(d.binding),
        });
      const pushed = signedDirect(b, "push-a", raw, "push", p, paused ?? undefined);
      if (paused) await paused.reading;
      else {
        expect((await pushed).status).toBe(200);
        if (mode.startsWith("legacy-")) {
          await first.query(
            `update integration_inbox set access_target=jsonb_set(access_target,'{frozen,completion}','{"kind":"handed_off","retainThroughMs":9999999999999}') where event_type='github.tag.state'`,
          );
          if (mode === "legacy-unproved") await first.query("delete from webhook_deliveries");
          const { transferSignedTags } = await import("@/server/integrations/forge/tag-transfer");
          await first.db.transaction((tx) => transferSignedTags(tx, "transfer"));
          consumer = createForgeRemoteIngress({ stageVerified });
        }
        await initial.run(() => tagJob(second.db).drain());
      }
      if (mode === "join") {
        await initial.stop();
        await q.start();
        // Establish an explicit unbridged order even at millisecond clock precision.
        await first.query(
          "update instance_settings set value=jsonb_set(value,array['intake','peers',$1,'through'],to_jsonb((value#>>array['intake','peers',$2,'start'])::bigint-1)) where key='git_release'",
          [p.id, q.id],
        );
      }
      const unboundPush = async (other = false) => {
        const repository = {
          ...itemRepo,
          id: other ? 101 : itemRepo.id,
          pushed_at: new Date().toISOString(),
        };
        expect((await signedNative("unbound", { ...raw, repository }, 999, "push", p)).status).toBe(
          404,
        );
        await first.query("delete from webhook_deliveries where delivery_id='unbound'");
      };
      if (mode === "unbound-before" || mode === "unbound-other")
        await unboundPush(mode === "unbound-other");
      expect((await signedDirect(b, "release-a", release, "release", q)).status).toBe(200);
      if (paused || mode === "join") {
        try {
          await q.run(() => tagJob(second.db).drain());
          expect(
            await first.query(
              "select access_target#>>'{frozen,completion}' done from integration_inbox where event_type='github.release.state'",
            ),
          ).toEqual([{ done: null }]);
          expect(await deliveries()).toHaveLength(0);
        } finally {
          if (paused) {
            paused.resume();
            expect((await pushed).status).toBe(200);
          } else await p.checkpoint();
        }
      }
      if (mode === "legacy-unproved") {
        await q.run(() => tagJob(second.db).drain());
        expect(
          await first.query(
            "select access_target#>>'{frozen,refusal}' reason from integration_inbox where event_type='github.release.state'",
          ),
        ).toEqual([{ reason: "tag_history_incomplete" }]);
        expect(await deliveries()).toHaveLength(0);
        return;
      }
      if (mode === "first-day" || mode === "unbound-before") {
        await coverDay(p, b);
        await first.query("delete from webhook_deliveries");
        await first.query("delete from integration_inbox where event_type='github.release.state'");
        expect((await signedDirect(b, "release-copy", release, "release", p)).status).toBe(200);
        expect(
          await first.query(
            "select action_result->>'skip' skip from integration_receipts where connection_key='forge-first-release:v1'",
          ),
        ).toEqual([{ skip: "first_day" }]);
        await q.run(() => tagJob(second.db).drain());
        expect(await deliveries()).toHaveLength(0);
        return;
      }
      const entered = barrier(),
        resume = barrier();
      const pending = p.enter(async () => {
        entered.release();
        await resume.wait;
        return new Response(null, { status: 401 });
      });
      await entered.wait;
      try {
        await q.run(() => tagJob(second.db).drain());
        expect(await deliveries()).toHaveLength(0);
      } finally {
        resume.release();
        await pending;
      }
      await first.query(
        "update integration_inbox set access_target=jsonb_set(access_target,'{frozen,due}','0') where event_type='github.release.state'",
      );
      await q.run(() => tagJob(second.db).drain());
      expect(
        await deliveries(),
        JSON.stringify(
          await first.query(
            "select access_target#>>'{frozen,refusal}' refusal from integration_inbox where event_type='github.release.state'",
          ),
        ),
      ).toHaveLength(1);
      if (mode === "unbound-after") {
        await unboundPush();
        // Sweep the anonymous marker. The original source still has to
        // reject delivery even when the parent itself has also expired.
        await first.query(
          "update instance_settings set value=jsonb_set(value,array['intake','unbound',$1],'0') where key='git_release'",
          [unboundTagKey(b.target)],
        );
        await p.checkpoint();
        expect(
          await first.query(
            "select value#>'{intake,unbound}' markers from instance_settings where key='git_release'",
          ),
        ).toEqual([{ markers: {} }]);
      }
      if (mode === "gap") await p.stop(true);
      if (mode === "later")
        expect(
          (
            await signedDirect(
              b,
              "later",
              { ...raw, repository: { ...itemRepo, pushed_at: new Date().toISOString() } },
              "push",
              p,
            )
          ).status,
        ).toBe(200);
      await q.run(() => processPending(second.db));
      const followups = (await deliveries()).filter((d) => d.decision === "followup");
      const succeeds = mode !== "gap" && mode !== "later" && mode !== "unbound-after";
      expect(followups, await reportDeliveries()).toHaveLength(succeeds ? 1 : 0);
      if (succeeds) expect(followups[0]?.taskId).toBe(taskId);
    });

    it("held tag binds the immutable source before a checkpoint prunes an unbound gap ahead of registration", async () => {
      const { p, q } = await heldPeer();
      const { b } = await preparePinnedPrOwner("comment.created", headSha);
      await publishPinnedPrFollowup(b, "release", true);
      await first.query(
        "update project_subscriptions set enabled=false where 'github.tag'=any(event_types)",
      );
      await coverDay(p, b);
      const ref = "refs/tags/v1";
      const at = Date.now() - 120000;
      const push = {
        repository: { ...itemRepo, pushed_at: new Date(at).toISOString() },
        sender: actor,
        ref,
        after: "d".repeat(40),
      };
      expect((await signedDirect(b, "prior", push, "push", p)).status).toBe(200);
      expect((await signedNative("no-installation", push, 999, "push", p)).status).toBe(404);
      const repo = tagRepoKey(b.target),
        key = unboundTagKey(b.target);
      const [gap] = await first.query<{ marker: string; source: string }>(
        "select value#>>array['intake','unbound',$1] marker,value#>>array['intake','sources',$2,'start'] source from instance_settings where key='git_release'",
        [key, repo],
      );
      expect(gap?.marker).toBeTypeOf("string");
      expect(gap?.source).toBe(gap?.marker);
      const owner = await env.session("registration fence");
      await owner.query("begin");
      // Age both copies of the same reset together. T is before its cutoff,
      // but the checkpoint gets the lock after it and before registration.
      const boundary = Date.now() - 30000;
      await owner.query(
        "update instance_settings set value=jsonb_set(jsonb_set(value,array['intake','unbound',$1],to_jsonb($3::bigint)),array['intake','sources',$2,'start'],to_jsonb($3::bigint)) where key='git_release'",
        [key, repo, boundary - 86400000],
      );
      const checkpoint = p.checkpoint();
      const enter = q.enter.bind(q);
      vi.spyOn(q, "enter").mockImplementationOnce((handle) =>
        enter(() => handle(new Date(boundary - 1))),
      );
      let waiting;
      try {
        expect(await env.waitUntilBlocked(first, { operation: checkpoint })).toContain(owner.pid);
        waiting = signedDirect(
          b,
          "before-expiry",
          {
            repository: itemRepo,
            sender: actor,
            action: "published",
            release: { id: 100, tag_name: "v1", published_at: new Date(at + 1000).toISOString() },
          },
          "release",
          q,
        );
        expect((await env.waitUntilBlocked(second, { operation: waiting })).length).toBeGreaterThan(
          0,
        );
      } finally {
        await owner.query("commit");
      }
      await checkpoint;
      expect((await waiting).status).toBe(200);
      expect(
        await first.query(
          "select value#>>array['intake','unbound',$1] marker from instance_settings where key='git_release'",
          [key],
        ),
      ).toEqual([{ marker: null }]);
      expect(
        await first.query(
          "select action_result->>'skip' reason from integration_receipts where connection_key='forge-first-release:v1'",
        ),
      ).toEqual([{ reason: "first_day" }]);
      await q.run(() => tagJob(second.db).drain());
      expect(
        await first.query(
          "select id from integration_inbox where connection_key='forge-confirmed-tag:v1'",
        ),
      ).toHaveLength(1);
      expect(await deliveries()).toHaveLength(0);
    });

    it("held tag pins unbound gaps through the oldest open entry", async () => {
      const { p, q } = await heldPeer();
      const b = await remote("project", "b", "shared");
      await coverDay(p, b);
      const key = unboundTagKey(b.target);
      const entered = barrier(),
        resume = barrier();
      const pending = q.enter(async () => {
        entered.release();
        await resume.wait;
        return new Response(null, { status: 401 });
      });
      await entered.wait;
      const marker = () =>
        first.query<{ marker: string | null }>(
          "select value#>>array['intake','unbound',$1] marker from instance_settings where key='git_release'",
          [key],
        );
      try {
        expect(
          (
            await signedNative(
              "unbound",
              { repository: itemRepo, ref: "refs/tags/v1", after: headSha, sender: actor },
              999,
              "push",
              p,
            )
          ).status,
        ).toBe(404);
        expect((await marker())[0]?.marker).toBeTypeOf("string");
        // Place the 24h horizon between entry and resolution without sleeping.
        await first.query(
          "update instance_settings set value=jsonb_set(jsonb_set(value,array['intake','peers',$3,'slots','0','at'],to_jsonb($2::bigint-60000)),array['intake','unbound',$1],to_jsonb($2::bigint-86400000-30000)) where key='git_release'",
          [key, Date.now(), q.id],
        );
        await p.checkpoint();
        expect((await marker())[0]?.marker).toBeTypeOf("string");
      } finally {
        resume.release();
        await pending;
      }
      expect(await marker()).toEqual([{ marker: null }]);
    });

    it.each(["rollback", "lost response", "lost generation"] as const)(
      "held tag registration failure: %s",
      async (mode) => {
        const { p, q } = await heldPeer();
        const b = await remote("project", "b", "shared");
        await coverDay(p, b);
        const cut = () => second.db.transaction((tx) => q.cut(tx, tagRepoKey(b.target)));
        const before = await cut();
        const transact = first.db.transaction.bind(first.db);
        const failure = new Error("registration connection dropped");
        const fault = vi.spyOn(first.db, "transaction");
        if (mode === "rollback") fault.mockRejectedValueOnce(failure);
        else
          fault.mockImplementationOnce(async (callback) => {
            await transact(callback);
            throw failure;
          });
        if (mode === "lost generation") fault.mockRejectedValueOnce(failure);
        const handle = vi.fn(() => Promise.resolve(new Response()));
        try {
          await expect(p.enter(handle)).rejects.toThrow("registration connection dropped");
        } finally {
          fault.mockRestore();
        }
        expect(handle).not.toHaveBeenCalled();
        if (mode === "lost generation") {
          await expect(p.checkpoint()).rejects.toThrow("Lost verified intake");
          expect((await cut()).blocked).toBe(true);
          await q.lostPeer(p.id);
        } else {
          await p.checkpoint();
          expect(
            (await first.db.transaction((tx) => p.cut(tx, tagRepoKey(b.target)))).blocked,
          ).toBe(false);
          expect((await p.enter(handle)).status).toBe(200);
        }
        const after = await cut();
        expect(after.since).toBeGreaterThan(before.since);
        expect(after.blocked).toBe(false);
      },
    );

    it("held tag closes rejected stream slots on both receivers without resetting verified coverage", async () => {
      const { p, q } = await heldPeer();
      const b = await remote("project", "b", "shared");
      await coverDay(p, b);
      const cut = () => second.db.transaction((tx) => q.cut(tx, tagRepoKey(b.target)));
      const before = await cut();
      function broken() {
        const request = new Request(b.url, { method: "POST" });
        Object.defineProperty(request, "body", {
          value: new ReadableStream({
            pull(controller) {
              controller.error(new Error("disconnected"));
            },
          }),
        });
        return request;
      }
      await expect(
        receiveRemoteWebhook(
          broken(),
          { kind: "remote", projectId: "project", remoteId: "b" },
          {
            db: first.db,
            delivery: remoteHookDelivery,
            consumer,
            listener: p,
            upgrade: () => Promise.resolve(),
          },
        ),
      ).rejects.toThrow("disconnected");
      await expect(handleGithubAppWebhook(broken(), { db: first.db, listener: p })).rejects.toThrow(
        "disconnected",
      );
      expect(await cut()).toEqual({ ...before, blocked: false });
      await expect(p.enter(() => Promise.reject(new Error("uncertain")))).rejects.toThrow(
        "uncertain",
      );
      const after = await cut();
      expect(after.blocked).toBe(false);
      expect(after.since).toBeGreaterThan(before.since);
    });

    it("held tag rotation after authentication resets only the verified repository", async () => {
      const { p, q } = await heldPeer();
      const { b: a } = await preparePinnedPrOwner("comment.created", headSha);
      const b = await remote("other", "other", "other", "github", "101");
      await coverDay(p, a);
      await coverDay(p, b);
      const cut = (row: Remote) => second.db.transaction((tx) => q.cut(tx, tagRepoKey(row.target)));
      const before = await cut(b),
        original = await cut(a);
      const ingest = remoteHookDelivery.ingest.bind(remoteHookDelivery);
      vi.spyOn(remoteHookDelivery, "ingest").mockImplementationOnce(async (...args) => {
        await second.db
          .update(projectGitRemotes)
          .set({ webhookInstalledGeneration: randomUUID() })
          .where(eq(projectGitRemotes.id, a.target.remoteId));
        return ingest(...args);
      });
      const result = await signedDirect(
        a,
        "rotate",
        {
          repository: itemRepo,
          ref: "refs/tags/v1",
          after: headSha,
          sender: actor,
        },
        "push",
        p,
      );
      expect(result.status).toBe(404);
      expect(await cut(b)).toEqual(before);
      expect((await cut(a)).since).toBeGreaterThan(original.since);
    });

    it("held tag scopes a zero-target native push gap to the installation repository", async () => {
      const { p, q } = await heldPeer();
      await app();
      const b = await remote("project", "b", "other", "github", "101");
      const absent = { ...b, target: { ...b.target, forgeRepoId: repoId } };
      await coverDay(p, b);
      await coverDay(p, absent);
      const cut = (row: Remote) => second.db.transaction((tx) => q.cut(tx, tagRepoKey(row.target)));
      const before = await cut(b),
        original = await cut(absent);
      expect(
        (
          await signedNative(
            "unattached",
            { repository: itemRepo, ref: "refs/tags/v1", after: headSha, sender: actor },
            42,
            "push",
            p,
          )
        ).status,
      ).toBe(404);
      expect(await cut(b)).toEqual(before);
      expect((await cut(absent)).since).toBeGreaterThan(original.since);
    });

    it("held tag preserves the history high-water mark beyond the newest stage tombstone", async () => {
      const { p } = await heldPeer();
      const { b, taskId } = await preparePinnedPrOwner("comment.created", "a".repeat(40));
      const { beforeTagOwnerChange, tagOwner } =
        await import("@/server/integrations/forge/tag-owner");
      await first.query("update git_push_requests set head_sha=$1", ["a".repeat(40)]);
      const send = async (tag: string) => {
        const raw = {
          repository: { ...itemRepo, pushed_at: revisionTime },
          ref: "refs/tags/" + tag,
          sender: actor,
          after: "d".repeat(40),
        };
        expect((await signedDirect(b, tag, raw, "push", p)).status).toBe(200);
      };
      await send("one");
      await send("two");
      await first.db.transaction(async (tx) => {
        await beforeTagOwnerChange(tx, [taskId]);
        await tx.update(gitPushRequests).set({ headSha }).where(eq(gitPushRequests.taskId, taskId));
      });
      await first.query(
        "delete from integration_inbox where event_type='github.tag.state' and payload->>'tag'='two'",
      );
      await send("three");
      expect(
        await first.query(
          "select access_target#>>'{frozen,interval}' n from integration_inbox where event_type='github.tag.state' order by n",
        ),
      ).toEqual([{ n: "1" }, { n: "3" }]);
      expect(
        await first.db.transaction((tx) => tagOwner(tx, b.target, "one", headSha, 1)),
      ).toBeNull();
      expect(
        await first.db.transaction((tx) => tagOwner(tx, b.target, "three", headSha, 3)),
      ).toMatchObject({ taskId });
    });

    it("held tag rejects a PR head superseded by a branch push unless independently confirmed", async () => {
      const { b, taskId } = await preparePinnedPrOwner("comment.created", headSha);
      const { confirmTag, tagOwner } = await import("@/server/integrations/forge/tag-owner");
      await first.db
        .update(tasks)
        .set({
          codeTarget: taskCodeTargetSchema.parse({
            kind: "trigger_pr_head",
            repository: { repoUrl, provider: "github", forgeRepoId: repoId },
            branch: headBranch,
            baseBranch,
            initialHeadSha: headSha,
          }),
          codeTargetRemoteHeadSha: headSha,
        })
        .where(eq(tasks.id, taskId));
      await first.query("update git_push_requests set code_target_epoch=0");
      await first.db.transaction(async (tx) => {
        const w = must(await tagOwner(tx, b.target, "proven", headSha), "prior witness");
        await confirmTag(tx, b.target, w, "proven", headSha, randomUUID());
        const [push] = await tx
          .select()
          .from(gitPushRequests)
          .where(eq(gitPushRequests.taskId, taskId));
        const old = must(push, "prior push");
        await tx.insert(gitPushRequests).values({
          ...old,
          id: ulid(),
          createdAt: new Date(+old.createdAt + 1000),
          headSha: "a".repeat(40),
          command: null,
        });
        expect(await tagOwner(tx, b.target, "stale", headSha)).toBeNull();
        expect(await tagOwner(tx, b.target, "proven", headSha)).toMatchObject({ taskId });
      });
    });

    it("held tag GitLab distinguishes recreation from cross-generation replay and refuses non-publications", async () => {
      const row = await remote("a", "ra", "shared", "gitlab");
      await installPat(row);
      const b = await activate(row);
      consumer = createForgeRemoteIngress({ stageVerified });
      const project = { id: 100, web_url: row.target.repoUrl };
      const tag = "build/v1";
      const raw = { project, ref: "refs/tags/" + tag, checkout_sha: headSha, after: headSha };
      for (const id of ["one", "one", "two"])
        expect((await signedDirect(b, id, raw, "Tag Push Hook")).status).toBe(200);
      await first.db
        .update(projectGitRemotes)
        .set({ webhookInstalledGeneration: randomUUID() })
        .where(eq(projectGitRemotes.id, "ra"));
      expect((await signedDirect(b, "one", raw, "Tag Push Hook")).status).toBe(200);
      expect(await first.query("select id from webhook_deliveries")).toHaveLength(3);
      expect(
        await first.query(
          "select distinct access_target#>>'{frozen,revision,key}' from integration_inbox where event_type='gitlab.tag.state'",
        ),
      ).toHaveLength(3);
      for (const action of ["delete", "unknown", "update", "create"]) {
        const body = {
          action,
          project,
          tag,
          commit: { id: headSha },
          released_at:
            action === "create"
              ? null
              : action === "update"
                ? "2099-01-01T00:00:00Z"
                : revisionTime,
        };
        expect((await signedDirect(b, "r-" + action, body, "Release Hook")).status).toBe(200);
      }
      expect(
        await first.query(
          "select id from integration_inbox where event_type='gitlab.release.state' and access_target#>>'{frozen,refusal}'='not_published'",
        ),
      ).toHaveLength(4);
      expect(await aliases()).toHaveLength(0);
    });

    it.each([
      "late",
      "independent",
      "delayed",
      "reset",
      "earlier-reset",
      "early-cutoff-reset",
    ] as const)(
      "held tag GitLab skip compares only independently early receipts (%s B)",
      async (order) => {
        const { p, q: initial, id: clearance } = await heldPeer();
        const a = await remote("a", "ra", "shared", "gitlab"),
          b = await remote("b", "rb", "shared", "gitlab");
        for (const row of [a, b])
          await first.db
            .update(projectGitRemotes)
            .set({
              webhookEventsVersion: WEBHOOK_EVENTS_VERSION,
              webhookSecret: encryptAppSecret(
                {
                  table: "project_git_remotes",
                  column: "webhook_secret_ciphertext",
                  rowId: row.target.remoteId,
                },
                gitlabSecret,
              ),
            })
            .where(eq(projectGitRemotes.id, row.target.remoteId));
        const payload = {
          project: { id: 100, web_url: a.target.repoUrl },
          tag: "v1",
          released_at: new Date(Date.now() - 120000).toISOString(),
          action: "update",
          name: "release",
        };
        const send = async (row: Remote, id: string, name = "release") => {
          expect(
            (await signedDirect(row, id, { ...payload, name }, "Release Hook", p)).status,
          ).toBe(200);
        };
        if (order === "delayed") {
          await coverDay(p, a);
          // The signed ID and signature time are unchanged. Only the server
          // entry clock is controlled to straddle the first-day cutoff.
          await first.query(
            "update instance_settings set value=jsonb_set(value,array['intake','sources',$1,'start'],to_jsonb($2::bigint)) where key='git_release'",
            [tagRepoKey(a.target), Date.now() - 86400000 - 30000],
          );
          const enter = p.enter.bind(p);
          vi.spyOn(p, "enter").mockImplementationOnce((handle) =>
            enter((time) => handle(new Date(+time - 60000))),
          );
          const paused = pauseBody();
          const pending = signedDirect(a, "early-a", payload, "Release Hook", p, paused);
          await paused.reading;
          try {
            await send(b, "b");
            expect(
              await first.query(
                "select action_result->>'skip' reason from integration_receipts where connection_key='forge-first-release:v1'",
              ),
            ).toEqual([{ reason: null }]);
          } finally {
            paused.resume();
            expect((await pending).status).toBe(200);
          }
          await send(b, "b");
          expect(
            await first.query(
              "select action_result->>'skip' reason from integration_receipts where connection_key='forge-first-release:v1' order by reason",
            ),
          ).toEqual([{ reason: "ambiguous_copy" }, { reason: "first_day" }]);
          expect(await aliases()).toHaveLength(0);
          await send(a, "new-a");
          expect(
            await first.query(
              "select id from integration_inbox where event_type='gitlab.release.state' and access_target#>>'{frozen,refusal}'='ambiguous_scope'",
            ),
          ).toEqual([]);
          return;
        }
        await send(a, "early-a");
        await first.query("delete from webhook_deliveries");
        await first.query("delete from integration_inbox");
        if (order !== "independent") await coverDay(p, a);
        if (order.endsWith("reset")) {
          await initial.stop();
          const pause = order === "reset" ? null : pauseBody();
          const earlierAt = Date.now() - 60000;
          if (order === "early-cutoff-reset") {
            await first.query(
              "update instance_settings set value=jsonb_set(value,array['intake','sources',$1,'start'],to_jsonb($2::bigint)) where key='git_release'",
              [tagRepoKey(b.target), earlierAt - 86400000 + 1],
            );
          }
          if (pause) {
            const enter = p.enter.bind(p);
            vi.spyOn(p, "enter").mockImplementationOnce((handle) =>
              enter(() => handle(new Date(earlierAt))),
            );
          }
          const earlier = pause ? signedDirect(b, "b", payload, "Release Hook", p, pause) : null;
          if (pause) await pause.reading;
          const q = new VerifiedListener(second.db, clearance);
          await q.start();
          await first.query(
            "update instance_settings set value=jsonb_set(value,array['intake','peers',$1,'through'],to_jsonb((value#>>array['intake','peers',$2,'start'])::bigint-1)) where key='git_release'",
            [p.id, q.id],
          );
          expect((await signedDirect(b, "b", payload, "Release Hook", q)).status).toBe(200);
          expect(
            await first.query(
              "select action_result->>'pending' pending from integration_receipts where connection_key='forge-first-release:v1' and action_result->>'skip' is null",
            ),
          ).toEqual([{ pending: "true" }]);
          // B has no Connect and no proof worker to resolve the overlap.
          await p.checkpoint();
          await q.stop(true);
          if (pause && earlier) {
            pause.resume();
            expect((await earlier).status).toBe(200);
            expect(
              await first.query(
                "select action_result->>'skip' reason from integration_receipts where connection_key='forge-first-release:v1' and action_result->>'at'=$1",
                [String(earlierAt)],
              ),
            ).toEqual([
              { reason: order === "early-cutoff-reset" ? "first_day" : "ambiguous_copy" },
            ]);
          }
          await send(b, "b");
          expect(
            await first.query(
              "select action_result->>'skip' reason from integration_receipts where connection_key='forge-first-release:v1' order by reason",
            ),
          ).toEqual([
            { reason: order === "early-cutoff-reset" ? "first_day" : "ambiguous_copy" },
            { reason: "first_day" },
          ]);
          await coverDay(p, a);
        } else await send(b, "b");
        if (order === "independent") await coverDay(p, a);
        await send(b, "b");
        await send(a, "new-a");
        await send(a, "changed", "distinct");
        const results = await first.query(
          "select action_result->>'skip' reason from integration_receipts where connection_key='forge-first-release:v1' order by created_at,id",
        );
        expect(results.filter((x) => x.reason === "first_day")).toHaveLength(
          order === "independent" || order === "early-cutoff-reset" ? 2 : 1,
        );
        expect(results.filter((x) => x.reason === "ambiguous_copy")).toHaveLength(1);
        expect(results.filter((x) => x.reason === null)).toHaveLength(
          order === "independent" || order === "early-cutoff-reset" ? 1 : 2,
        );
      },
    );

    it("held tag original native binding: zero targets, terminal replay, rebind, erasure and conflict", async () => {
      const { recordNativeReleaseReceipt } =
        await import("@/server/integrations/forge/tag-receipt");
      await app();
      const receivedAt = new Date().toISOString();
      const incoming = {
        version: 1 as const,
        deliveryId: "release",
        event: "release",
        bodySha256: "f".repeat(64),
        action: "published",
        installationId: "42",
        receivedAt,
        payload: {
          action: "published",
          repository: itemRepo,
          installation: { id: 42 },
          release: { id: 7, tag_name: "v1", published_at: revisionTime },
        },
      };
      const bound = {
        version: 1,
        terminal: true,
        receivedAt,
        originalBinding: { accountId, integrationId: "installation" },
      };
      const write = (installationFanout: JsonObject, bodySha256 = incoming.bodySha256) =>
        first.db.transaction((tx) =>
          recordNativeReleaseReceipt(
            tx,
            { ...incoming, bodySha256, scope: "installation", installationFanout },
            incoming,
          ),
        );
      const rows = () =>
        first.query(
          "select action_result->>'skip' reason from integration_receipts where connection_key='forge-first-release:v1'",
        );
      await expect(write(bound, "e".repeat(64))).rejects.toThrow();
      await write({ version: 1, terminal: true });
      await write({ ...bound, originalBinding: { accountId, integrationId: "other" } });
      await write({ ...incoming });
      expect(await rows()).toEqual([]);
      for (const state of ["disabled", "suspended", "teardown"]) {
        await first.query(
          `update account_integrations set
            disabled_at=case when $1='disabled' then now() end,
            disabled_reason=case when $1='disabled' then 'uninstalled'::account_integration_disabled_reason end,
            coverage='[]',
            config=config || jsonb_build_object('suspendedAt',case when $1='suspended' then now() end),
            teardown_pending_at=case when $1='teardown' then now() end
           where id='installation'`,
          [state],
        );
        await write(bound);
        expect(await rows(), state).toEqual([]);
      }
      await first.query(
        "update account_integrations set teardown_pending_at=null where id='installation'",
      );
      await write(bound);
      await write(bound);
      expect(await rows()).toEqual([{ reason: "first_day" }]);
      await first.query("update account_integrations set external_id='43' where id='installation'");
      await first.query("delete from integration_receipts");
      await write(bound);
      expect(await rows()).toEqual([]);
      expect(await deliveries()).toEqual([]);
    });

    async function gitlabReleaseOwner() {
      const row = await remote("project", "b", "shared", "gitlab");
      await installPat(row);
      const b = await activate(row);
      consumer = createForgeRemoteIngress({ stageVerified });
      const taskId = ulid();
      await first.db.transaction((tx) =>
        createTaskWithLifecycle(tx, {
          task: withTaskExecutionPolicy({
            id: taskId,
            projectId: b.target.projectId,
            number: 1,
            slug: "release-owner",
            title: "Release owner",
            content: "Release owner",
            kind: "regular",
            workflowId: b.workflowId,
            runtimeId,
            remoteId: "b",
            baseBranch,
            createdBy: userId,
            ...taskCreationPolicy({ product: "code" }),
          }),
          commandId: "fixture:release:" + taskId,
          ingress: "browser",
          receipt: { scope: "project", scopeId: b.target.projectId },
          beforeLifecycleEvent: async (ownerTx, task) => {
            await insertPrProof(ownerTx, taskId, task.projectId, randomUUID(), headSha);
            await ownerTx
              .update(gitPushRequests)
              .set({ gitProvider: "gitlab", repoUrl: b.target.repoUrl })
              .where(eq(gitPushRequests.taskId, taskId));
          },
        }),
      );
      return { b, taskId };
    }

    it.each([
      "reset before registration",
      "short source",
      "lost overlap",
      "short listener",
      "retry before original",
    ] as const)("held tag scheduled GitLab release after %s", async (mode) => {
      const { p, q, id } = await heldPeer();
      const { b: a, taskId } = await gitlabReleaseOwner();
      const b = await remote("sibling", "copy", "shared", "gitlab");
      await first.db
        .update(projectGitRemotes)
        .set({
          webhookEventsVersion: WEBHOOK_EVENTS_VERSION,
          webhookSecret: encryptAppSecret(
            {
              table: "project_git_remotes",
              column: "webhook_secret_ciphertext",
              rowId: b.target.remoteId,
            },
            gitlabSecret,
          ),
        })
        .where(eq(projectGitRemotes.id, b.target.remoteId));
      const project = { id: 100, web_url: a.target.repoUrl };
      const publication = Date.now() + 60000;
      const release = {
        project,
        tag: "build/v1",
        action: "update",
        name: "release",
        released_at: new Date(publication).toISOString(),
      };
      const send = (
        listener: VerifiedListener,
        row: Remote,
        key: string,
        pause?: ReturnType<typeof pauseBody>,
      ) => signedDirect(row, key, release, "Release Hook", listener, pause);
      function nextEntry(listener: VerifiedListener, at: number) {
        const enter = listener.enter.bind(listener);
        vi.spyOn(listener, "enter").mockImplementationOnce((handle) =>
          enter(() => handle(new Date(at))),
        );
      }
      async function expire() {
        await first.query("delete from webhook_deliveries");
        await first.query("delete from integration_inbox where event_type='gitlab.release.state'");
      }
      const skips = () =>
        first.query(
          "select action_result->>'skip' reason from integration_receipts where connection_key='forge-first-release:v1' order by reason",
        );
      expect((await send(p, a, "original-a")).status).toBe(200);
      expect(await skips()).toEqual([{ reason: "first_day" }]);
      await expire();
      await coverDay(p, a);
      let serving = p;
      if (
        mode === "reset before registration" ||
        mode === "short source" ||
        mode === "lost overlap"
      ) {
        if (mode === "short source")
          await second.db.transaction((tx) => q.source(tx, b.target, "recent"));
        const overlap = mode === "lost overlap";
        if (overlap) serving = q;
        const owner = await env.session("registration race");
        await owner.query("begin");
        await owner.query("select key from instance_settings where key='git_release' for update");
        const lost = overlap
          ? p.lostPeer(p.id)
          : mode === "short source"
            ? second.db.transaction((tx) => q.source(tx, b.target, "again"))
            : q.stop(true);
        let waiting;
        try {
          expect(
            await env.waitUntilBlocked(overlap ? first : second, { operation: lost }),
          ).toContain(owner.pid);
          if (mode === "reset before registration") nextEntry(p, Date.now() - 30000);
          waiting = send(serving, b, "b");
          expect(
            (await env.waitUntilBlocked(overlap ? second : first, { operation: waiting })).length,
          ).toBeGreaterThan(0);
        } finally {
          await owner.query("commit");
        }
        await lost;
        expect((await waiting).status).toBe(200);
      } else {
        if (mode === "short listener") {
          await q.stop();
          await p.stop();
          serving = new VerifiedListener(first.db, id);
          await serving.start();
        } else nextEntry(p, Date.now() - 30000);
        const pause = pauseBody();
        const original = send(serving, b, "b", pause);
        await pause.reading;
        try {
          if (mode === "short listener") {
            await first.db.transaction((tx) => serving.source(tx, b.target, "replacement"));
          } else {
            await q.stop(true);
            expect((await send(p, b, "b")).status).toBe(200);
            expect(await skips()).toEqual([{ reason: "first_day" }, { reason: "first_day" }]);
          }
        } finally {
          pause.resume();
          expect((await original).status).toBe(200);
        }
      }
      const independent = mode === "short listener" || mode === "short source";
      expect(await skips()).toEqual([
        { reason: independent ? "first_day" : "ambiguous_copy" },
        { reason: "first_day" },
      ]);
      await expire();
      await coverDay(serving, a);
      const push = {
        project,
        ref: "refs/tags/" + release.tag,
        after: headSha,
        checkout_sha: headSha,
        event_created_at: new Date().toISOString(),
      };
      expect((await signedDirect(a, "signed-tag", push, "Tag Push Hook", serving)).status).toBe(
        200,
      );
      await serving.run(() => tagJob(second.db).drain());
      await serving.run(() => processPending(second.db));
      expect(
        (await deliveries()).filter((d) => d.taskId === taskId && d.decision === "followup"),
      ).toHaveLength(1);
      // Same scheduled publication, now published and inside the proof window.
      nextEntry(serving, publication + 1000);
      expect((await send(serving, a, "new-a")).status).toBe(200);
      await serving.run(() => tagJob(second.db).drain());
      await serving.run(() => processPending(second.db));
      expect(
        (await deliveries()).filter((d) => d.taskId === taskId && d.decision === "followup"),
        JSON.stringify(
          await first.query(
            "select access_target#>>'{frozen,refusal}' reason from integration_inbox where event_type='gitlab.release.state'",
          ),
        ),
      ).toHaveLength(independent ? 1 : 2);
    });

    it.each(["clear", "absent", "token clear", "scalar token", "scalar signed"] as const)(
      "held tag GitLab guarded update: %s",
      async (mode) => {
        const { p } = await heldPeer();
        const { b, taskId } = await gitlabReleaseOwner();
        const scalar = mode.startsWith("scalar");
        const token = mode.includes("token");
        const project = { id: 100, web_url: b.target.repoUrl };
        const tag = "build/v1";
        const base = { project, tag, action: "update", released_at: new Date().toISOString() };
        const original = { ...base, name: "release", description: "notes" };
        const setSecret = async (row: Remote, secret: string) => {
          await first.db
            .update(projectGitRemotes)
            .set({
              webhookEventsVersion: WEBHOOK_EVENTS_VERSION,
              webhookSecret: encryptAppSecret(
                {
                  table: "project_git_remotes",
                  column: "webhook_secret_ciphertext",
                  rowId: row.target.remoteId,
                },
                secret,
              ),
            })
            .where(eq(projectGitRemotes.id, row.target.remoteId));
        };
        if (scalar) {
          const { tagRevision, releasePayload } =
            await import("@/server/integrations/forge/tag-identity");
          const { SCALAR_GUARD } = await import("@/server/integrations/forge/tag-history");
          const payload = must(
            releasePayload(
              "gitlab",
              { ...original, commit: { id: headSha } },
              {
                host: "gitlab.com",
                id: "100",
                url: b.target.repoUrl,
                fullPath: "org/shared",
              },
            ),
            "release",
          );
          const revision = tagRevision(b.target, payload);
          await first.db.insert(integrationReceipts).values({
            accountId,
            provider: "gitlab",
            connectionKey: SCALAR_GUARD,
            subjectKey: revision.base,
            occurrenceId: "scalar",
            payloadHash: "c".repeat(64),
            actionResult: { revision, until: Date.now() + 86400000 },
          });
        } else {
          const a = await remote("sibling", "copy", "shared", "gitlab");
          await setSecret(a, gitlabSecret);
          expect((await signedDirect(a, "original", original, "Release Hook", p)).status).toBe(200);
          await first.query("delete from webhook_deliveries");
          await first.query(
            "delete from integration_inbox where event_type='gitlab.release.state'",
          );
          await coverDay(p, b);
          expect(
            (
              await signedDirect(
                b,
                "tag",
                {
                  project,
                  ref: "refs/tags/" + tag,
                  after: headSha,
                  checkout_sha: headSha,
                  event_created_at: base.released_at,
                },
                "Tag Push Hook",
                p,
              )
            ).status,
          ).toBe(200);
          await p.run(() => tagJob(second.db).drain());
          await p.run(() => processPending(second.db));
        }
        const update = scalar
          ? { ...original, name: "changed", commit: { id: headSha } }
          : { ...base, name: "release", ...(mode === "absent" ? {} : { description: "" }) };
        if (token) {
          await setSecret(b, "token");
          const response = await receiveRemoteWebhook(
            new Request(b.url, {
              method: "POST",
              body: JSON.stringify(update),
              headers: {
                "x-gitlab-token": "token",
                "x-gitlab-event": "Release Hook",
                "webhook-id": "unsigned",
              },
            }),
            { kind: "remote", projectId: b.target.projectId, remoteId: b.target.remoteId },
            {
              db: first.db,
              delivery: remoteHookDelivery,
              consumer,
              listener: p,
              upgrade: () => Promise.resolve(),
            },
          );
          expect(response.status).toBe(200);
        } else
          expect((await signedDirect(b, "update", update, "Release Hook", p)).status).toBe(200);
        await p.run(() => tagJob(second.db).drain());
        await p.run(() => processPending(second.db));
        const refusal = token || mode === "absent";
        expect(
          await first.query(
            "select access_target#>>'{frozen,refusal}' reason from integration_inbox where event_type='gitlab.release.state'",
          ),
        ).toEqual([{ reason: refusal ? (scalar ? "ambiguous_scalar" : "ambiguous_copy") : null }]);
        expect(
          (await deliveries()).filter((d) => d.taskId === taskId && d.decision === "followup"),
          await reportDeliveries(),
        ).toHaveLength(Number(!scalar) + Number(!refusal));
      },
    );

    it("held tag GitLab signed commit bypasses first day and same-generation recreation is independent", async () => {
      const { b, taskId } = await gitlabReleaseOwner();
      const project = { id: 100, web_url: b.target.repoUrl },
        tag = "build/v1";
      for (const id of ["push", "push", "recreate"]) {
        expect(
          (
            await signedDirect(
              b,
              id,
              { project, ref: "refs/tags/" + tag, after: headSha, checkout_sha: headSha },
              "Tag Push Hook",
            )
          ).status,
        ).toBe(200);
      }
      await tagJob(first.db).drain();
      expect(await deliveries()).toHaveLength(2);
      await processPending();
      await first.query("update git_push_requests set head_sha=repeat('a',40)");
      const raw = {
        project,
        tag,
        action: "update",
        released_at: revisionTime,
        commit: { id: headSha },
        name: "v1",
      };
      expect((await signedDirect(b, "release", raw, "Release Hook")).status).toBe(200);
      await tagJob(second.db).drain();
      await processPending();
      expect(
        (await deliveries()).filter((d) => d.taskId === taskId && d.decision === "followup"),
        await reportDeliveries(),
      ).toHaveLength(3);
      expect(await aliases()).toHaveLength(3);
    });

    it("held tag failure during account deletion does not starve another tag or pinned CI", () =>
      checkDeletionIsolation("drain"));
    it("held tag restart leaves a deleting account's reservation intact and runs healthy work", () =>
      checkDeletionIsolation("restart"));

    async function checkDeletionIsolation(mode: "drain" | "restart") {
      vi.stubEnv("UNC_TASK_REPOSITORY_EXECUTION", "1");
      const { createForgeMachine } = await import("@/server/integrations/forge/machine");
      const { AccountDeletionStartedError } =
        await import("@/server/db/account-deletion-authority");
      const machine = createForgeMachine(second.db, { upgrade: () => Promise.resolve() });
      consumer = machine.consumer;
      const owner = "deleting";
      await first.db.insert(accounts).values({ id: owner, slug: owner, createdAt: now() });
      await first.db.insert(members).values({
        id: "deleting-member",
        organizationId: owner,
        userId,
        role: "owner",
        createdAt: now(),
      });
      const host = await createTestRuntime(first.db, { accountId: owner });
      const row = await remote("a", "ra", "shared", "github", repoId, owner);
      await app("departing", "42", owner);
      const a = await activate(row, "comment.created", { runtimeId: host.runtimeId });
      const tag = { ref: "refs/tags/v1", after: headSha };
      if (mode === "restart")
        consumer = Object.assign(() => Promise.reject(Error("stop after bind")), {
          firstBind: machine.consumer.firstBind,
        });
      const response = await signedDirect(
        a,
        "first",
        { ...tag, repository: { ...itemRepo, pushed_at: revisionTime }, sender: actor },
        "push",
      );
      if (mode === "restart") {
        expect(response.status).not.toBe(200);
        await first.query(
          "update webhook_deliveries set next_attempt_at=to_timestamp(1) where delivery_id='first'",
        );
      } else expect(response.status).toBe(200);
      await first.db
        .update(accounts)
        .set({ deletionStartedAt: now() })
        .where(eq(accounts.id, owner));

      const healthy = await stageHealthyTagAndCi();
      expect(
        await first.query(
          "select account_id from integration_inbox where event_type like '%.tag.state' and access_target#>>'{frozen,completion}' is null order by received_at,id",
        ),
      ).toEqual([{ account_id: owner }, { account_id: accountId }]);
      if (mode === "restart") {
        const journal = await receipt("first");
        expect(journal.status).toBe("failed");
        const reservation = () =>
          first.query(
            "select id,access_target from integration_inbox where account_id=$1 and event_type='github.tag.state'",
            [owner],
          );
        const before = await reservation();
        expect(before).toMatchObject([
          {
            id: journal.remoteRetry?.forgeRouting?.machine?.binding,
            access_target: { frozen: { state: "reserved", completion: null } },
          },
        ]);
        await machine.restart();
        expect(await reservation()).toEqual(before);
        expect(await receipt("first")).toEqual(journal);
      } else
        await expect(machine.drain()).rejects.toMatchObject({
          errors: [{ errors: [expect.any(AccountDeletionStartedError)] }],
        });
      await expectHealthyTagAndCi(healthy);
    }

    it("held tag restart skips an admitted pipeline on a deleting project in the same live account", () =>
      checkProjectDeletionIsolation("committed"));
    it("held tag restart defers a pipeline while project deletion is uncommitted and replays after rollback", () =>
      checkProjectDeletionIsolation("contended"));

    async function checkProjectDeletionIsolation(fence: "committed" | "contended") {
      vi.stubEnv("UNC_TASK_REPOSITORY_EXECUTION", "1");
      const { markProjectHardDeletionStarted } = await import("@/server/engine/hard-delete");
      const { createForgeMachine } = await import("@/server/integrations/forge/machine");
      const machine = createForgeMachine(second.db, { upgrade: () => Promise.resolve() });
      const healthy = await stageHealthyTagAndCi();
      const row = await remote("departing", "depart", "shared", "gitlab");
      const { anchor } = await requireRemoteSelection(first.db, healthy.b.target);
      await grantApp(["departing"], anchor.integrationId);
      await activate(row);
      consumer = machine.consumer;
      const pipeline = {
        project_id: 100,
        project: { id: 100, web_url: row.target.repoUrl },
        object_kind: "pipeline",
        object_attributes: { id: 99, sha: headSha, status: "failed", ref: headBranch },
      };
      expect((await signedDirect(row, "pending-pipeline", pipeline, "Pipeline Hook")).status).toBe(
        200,
      );
      const pending = () =>
        first.query(
          "select id,access_target from integration_inbox where account_id=$1 and access_target#>>'{frozen,target,remoteId}'='depart'",
          [accountId],
        );
      const before = await pending();
      expect(before).toMatchObject([
        {
          access_target: { frozen: { machine: { state: "admitted" }, completion: null } },
        },
      ]);
      const restart = async () => {
        await machine.restart();
        expect(await pending()).toEqual(before);
        await expectHealthyTagAndCi(healthy);
      };
      const deletion = await env.session("project-deletion");
      const mark = (tx: Tx) => markProjectHardDeletionStarted(tx, [row.target.projectId]);
      if (fence === "committed") {
        await deletion.db.transaction(mark);
        await restart();
        return;
      }
      const rollback = Error("roll back project deletion");
      const marked = barrier();
      const release = barrier();
      const deleting = deletion.db.transaction(async (tx) => {
        await mark(tx);
        marked.release();
        await release.wait;
        throw rollback;
      });
      try {
        await Promise.race([marked.wait, deleting]);
        await restart();
      } finally {
        release.release();
        await expect(deleting).rejects.toBe(rollback);
      }
      await machine.replay();
      expect(await pending()).toMatchObject([
        { access_target: { frozen: { completion: { kind: "handed_off" } } } },
      ]);
    }

    async function stageHealthyTagAndCi() {
      const { reconcilePinnedCiDemand } = await import("@/server/integrations/forge/ci-demand");
      const { b, taskId } = await gitlabReleaseOwner();
      await reconcilePinnedCiDemand(first.db, taskId);
      expect(
        (
          await signedDirect(
            b,
            "second",
            {
              ref: "refs/tags/v1",
              after: headSha,
              project: { id: 100, web_url: b.target.repoUrl },
              checkout_sha: headSha,
            },
            "Tag Push Hook",
          )
        ).status,
      ).toBe(200);
      expect(
        await first.query(
          "update forge_ci_head_states set due_at=to_timestamp(1) where due_at is not null returning account_id",
        ),
      ).toEqual([{ account_id: accountId }]);

      return { b, taskId };
    }

    async function expectHealthyTagAndCi({
      b,
      taskId,
    }: Awaited<ReturnType<typeof stageHealthyTagAndCi>>) {
      expect(
        await first.query(
          "select task_id from integration_inbox where connection_key='forge-confirmed-tag:v1'",
        ),
      ).toEqual([{ task_id: taskId }]);
      expect(operations.filter(({ op }) => op.type === "readCommitChecks")).toContainEqual(
        expect.objectContaining({ repoUrl: b.target.repoUrl }),
      );
      expect(
        await first.query(
          "select account_id from forge_ci_head_states where inventory_status is not null",
        ),
      ).toEqual([{ account_id: accountId }]);
    }

    it("held tag release revocation before proof settles without provider demand", async () => {
      const { b } = await gitlabReleaseOwner();
      const { createForgeMachine } = await import("@/server/integrations/forge/machine");
      const m = createForgeMachine(first.db, { upgrade: () => Promise.resolve() });
      consumer = m.consumer;
      const wake = async () =>
        (await first.db.execute(sql`select ${m.demand(runtimeId, undefined, "exact")} as wake`))
          .rows[0]?.wake;
      const release = {
        project: { id: 100, web_url: b.target.repoUrl },
        tag: "build/v1",
        action: "update",
        name: "release",
        commit: { id: headSha },
        released_at: revisionTime,
      };
      expect((await signedDirect(b, "pending", release, "Release Hook")).status).toBe(200);
      expect(await wake()).toBe(true);
      await first.query("update project_subscriptions set enabled=false");
      expect(await wake()).toBe(false);
      const reads = operations.length;
      await m.tags.drain();
      expect(operations).toHaveLength(reads);
      expect(
        await first.query(
          "select access_target#>>'{frozen,refusal}' reason from integration_inbox where event_type='gitlab.release.state' and access_target#>>'{frozen,completion}' is not null",
        ),
      ).toEqual([{ reason: "destination_access_revoked" }]);
      expect(await deliveries()).toHaveLength(0);
    });

    it.each([
      "expiry",
      "disabled",
      "config",
      "installation",
      "unchanged",
      "tied",
      "displaced",
      "permission",
      "nonwriter",
      "alias",
      "wrong origin",
      "wrong port",
      "changed owner",
    ])("held tag demand is bound for proof and delivery-only waits (%s)", async (mode) => {
      const native = ["installation", "unchanged", "tied", "permission"].includes(mode);
      const { b, taskId } = await preparePinnedPrOwner(
        "comment.created",
        headSha,
        false,
        native,
        mode === "alias",
      );
      const { currentRemoteSelection } = await import("@/server/git/remote-connection");
      const { CoverageChangedError } = await import("@/server/git/coverage-changed-error");
      const { anchor } = await requireRemoteSelection(first.db, b.target);
      const { createForgeMachine } = await import("@/server/integrations/forge/machine");
      const { runtimeRepositoryInFlightSql } = await import("@/server/runtime/repository-reach");
      const m = createForgeMachine(first.db, { upgrade: () => Promise.resolve() });
      consumer = m.consumer;
      const raw = {
        repository: { ...itemRepo, pushed_at: revisionTime },
        sender: actor,
        ref: "refs/tags/v1",
        after: headSha,
      };
      expect(
        (
          await (native
            ? signedNative("held-proof", raw, 42, "push")
            : signedDirect(b, "held-proof", raw, "push"))
        ).status,
      ).toBe(200);
      const other = await createTestRuntime(first.db, { accountId });
      const wake = async (id: string, mode: "exact" | "candidate" = "exact") =>
        (await first.db.execute(sql`select ${m.demand(id, undefined, mode)} is true as wake`))
          .rows[0]?.wake;
      const busy = async (id: string) =>
        (
          await first.db.execute(
            sql`select ${runtimeRepositoryInFlightSql(id, undefined, "external")} as busy`,
          )
        ).rows[0]?.busy;
      expect(await wake(runtimeId)).toBe(true);
      expect(await wake(other.runtimeId)).toBe(false);
      const [row] = await first.query<{ id: string }>(
        "select id from integration_inbox where event_type='github.tag.state'",
      );
      const c = must(await m.tags.claim(must(row, "stage").id), "proof claim");
      expect(await busy(runtimeId)).toBe(true);
      expect(await busy(other.runtimeId)).toBe(false);
      await m.tags.run(c);
      expect(await busy(runtimeId)).toBe(false);
      expect(await deliveries()).toHaveLength(1);
      const wait = JSON.stringify([
        "forge_runtime_wait",
        "github",
        "forge_inbound_tag_read:resolveTagCommit",
        "credential",
        "scope",
      ]);
      await first.query(
        "update integration_inbox_deliveries set retry_first_failed_at=clock_timestamp(),retry_last_error=$1",
        [wait],
      );
      expect(await wake(runtimeId)).toBe(true);
      expect(await wake(other.runtimeId)).toBe(false);
      expect(await wake(runtimeId, "candidate")).toBe(true);
      if (!["expiry", "disabled", "config", "installation"].includes(mode)) {
        if (mode === "wrong origin" || mode === "wrong port")
          await first.query("update secrets set bind_target=$1 where id=$2", [
            mode === "wrong port"
              ? "https://www.github.com:8443"
              : "https://www.github.com.invalid",
            must(anchor.slot, "PAT slot").secretId,
          ]);
        if (mode === "changed owner")
          await first.query("update secrets set scope_id='another-owner' where id=$1", [
            must(anchor.slot, "PAT slot").secretId,
          ]);
        if (mode === "tied" || mode === "displaced" || mode === "nonwriter")
          await installApp(["project"], "competitor", "43");
        if (mode === "permission" || mode === "nonwriter")
          await first.query(
            "update account_integrations set config=jsonb_set(config,'{capabilities,permissions,contents}','\"read\"') where provider='github_app'",
          );
        const active = mode === "unchanged" || mode === "nonwriter" || mode === "alias";
        if (mode === "displaced")
          expect((await requireRemoteSelection(second.db, b.target)).anchor.integrationId).toBe(
            "competitor",
          );
        else if (!active)
          await expect(requireRemoteSelection(second.db, b.target)).rejects.toBeInstanceOf(
            CoverageChangedError,
          );
        for (const options of [undefined, { branchIndependent: true }] as const) {
          const dispatch = currentRemoteSelection(second.db, anchor, options);
          if (active) {
            const selected = await dispatch;
            expect(selected.anchor).toEqual(anchor);
            if (mode === "alias")
              expect(selected.envelope?.bind.target).toBe("https://www.github.com");
          } else await expect(dispatch).rejects.toBeInstanceOf(CoverageChangedError);
        }
        expect(await wake(runtimeId)).toBe(active);
        expect(await wake(runtimeId, "candidate")).toBe(active);
        const { routingRuntimeNotHeldSql } = await import("@/server/runtime/repository-reach");
        await first.query(
          "update runtimes set capabilities=array_remove(capabilities,'repository-bound-reads-v1') where id=$1",
          [runtimeId],
        );
        expect(
          (
            await first.db.execute(
              sql`select ${routingRuntimeNotHeldSql("integration_inbox_deliveries")} as claimable from integration_inbox_deliveries`,
            )
          ).rows,
        ).toEqual([{ claimable: !active }]);
        const reads = operations.length;
        await processPending(second.db);
        expect(operations).toHaveLength(reads);
        expect(
          await first.query(
            "select task_id from integration_inbox where connection_key='forge-confirmed-tag:v1'",
          ),
        ).toEqual([{ task_id: taskId }]);
        if (active) {
          expect(await deliveries()).toMatchObject([{ decision: null }]);
          await first.query(
            "update runtimes set capabilities=array_append(capabilities,'repository-bound-reads-v1') where id=$1",
            [runtimeId],
          );
          await processPending(second.db);
          expect(
            operations.slice(reads).filter((o) => o.op.type === "resolveTagCommit"),
          ).toMatchObject([
            { repoUrl: b.target.repoUrl, op: { expectedRepositoryId: repoId, objectSha: headSha } },
            { repoUrl: b.target.repoUrl, op: { expectedRepositoryId: repoId, tag: "v1" } },
          ]);
          expect(await deliveries(), await reportDeliveries()).toMatchObject([
            { taskId, status: "settled", decision: "followup" },
          ]);
          expect(await aliases()).toHaveLength(1);
        } else {
          expect(await deliveries()).toMatchObject([
            { status: "settled", decision: "ignored", reason: "forge_automation_not_configured" },
          ]);
          expect(await aliases()).toHaveLength(0);
        }
        return;
      }
      if (mode === "expiry")
        await first.query(
          "update integration_inbox_deliveries set retry_first_failed_at=clock_timestamp()-interval '25 hours'",
        );
      else {
        if (native)
          await first.query(
            "update account_integrations set access_revision=access_revision+1 where provider='github_app'",
          );
        else if (mode === "disabled")
          await first.query("update project_subscriptions set enabled=false");
        else
          await first.query(
            "update project_subscriptions set authority_config=jsonb_set(authority_config,'{repository,id}','\"999\"')",
          );
        expect(await wake(runtimeId)).toBe(false);
        expect(await wake(runtimeId, "candidate")).toBe(false);
        await first.query(
          "update runtimes set capabilities=array_remove(capabilities,'repository-bound-reads-v1')",
        );
        const { routingRuntimeNotHeldSql } = await import("@/server/runtime/repository-reach");
        expect(
          (
            await first.db.execute(
              sql`select ${routingRuntimeNotHeldSql("integration_inbox_deliveries")} as claimable from integration_inbox_deliveries`,
            )
          ).rows,
        ).toEqual([{ claimable: true }]);
      }
      const reads = operations.length;
      await processPending(second.db);
      expect(operations).toHaveLength(reads);
      expect(await deliveries()).toMatchObject([
        native
          ? { status: "settled", decision: "ignored", reason: "forge_automation_not_configured" }
          : { status: "settled", decision: "refused" },
      ]);
      expect(await aliases()).toHaveLength(0);
    });

    it.each(["survivor", "departing", "cancelled"])(
      "held tag preserves a disappearing competing project at the first-bind boundary (%s)",
      async (mode) => {
        const { p } = await heldPeer();
        const { b } = await preparePinnedPrOwner("comment.created", headSha);
        const c = await remote("departing", "depart", "shared");
        if (mode === "survivor") await installApp(["departing"]);
        else {
          const { anchor } = await requireRemoteSelection(first.db, b.target);
          await grantApp(["departing"], anchor.integrationId);
        }
        const taskId = ulid();
        const other = await activate(c);
        await first.db.transaction((tx) =>
          createTaskWithLifecycle(tx, {
            task: withTaskExecutionPolicy({
              id: taskId,
              projectId: c.target.projectId,
              number: 1,
              slug: "competing",
              title: "Competing owner",
              content: "Competing owner",
              kind: "regular",
              workflowId: other.workflowId,
              runtimeId,
              remoteId: c.target.remoteId,
              baseBranch,
              createdBy: userId,
              ...taskCreationPolicy({ product: "code" }),
            }),
            commandId: "fixture:competing:" + taskId,
            ingress: "browser",
            receipt: { scope: "project", scopeId: c.target.projectId },
            beforeLifecycleEvent: (ownerTx, task) =>
              insertPrProof(ownerTx, taskId, task.projectId, randomUUID(), headSha),
          }),
        );
        await first.query("delete from project_subscriptions where project_id='departing'");
        const raw = {
          repository: { ...itemRepo, pushed_at: revisionTime },
          sender: actor,
          ref: "refs/tags/build/v1",
          after: "d".repeat(40),
        };
        if (mode !== "survivor")
          expect((await signedDirect(c, "first-before-delete", raw, "push", p)).status).toBe(200);
        expect((await signedDirect(b, "held-before-delete", raw, "push", p)).status).toBe(200);
        const { guardTagBirthsBeforeProjectCascade, cancelStagedForgeRepositoryFactsForDeletion } =
          await import("@/server/integrations/forge/staged-repository-facts");
        const claim = {
          accountId,
          requestId: "departing",
          projectId: "departing",
          claimToken: randomUUID(),
        };
        await first.query(
          "update projects set canvas_deletion_started_at=clock_timestamp() where id='departing'",
        );
        await first.query(
          "insert into hard_deletion_requests (id,kind,account_id,project_id,claim_token,claim_until) values ('departing','project',$1,'departing',$2,clock_timestamp()+interval '10 minutes')",
          [accountId, claim.claimToken],
        );
        const run = async (token: string, rollback = false) =>
          first.db.transaction(async (tx) => {
            if (mode === "cancelled")
              await cancelStagedForgeRepositoryFactsForDeletion(tx, {
                ...claim,
                claimToken: token,
                remoteId: c.target.remoteId,
              });
            await guardTagBirthsBeforeProjectCascade(tx, { ...claim, claimToken: token });
            if (rollback) throw Error("rollback");
            await tx.delete(gitPushRequests).where(eq(gitPushRequests.taskId, taskId));
            await tx.delete(artifacts).where(eq(artifacts.taskId, taskId));
          });
        const replacement = randomUUID();
        await first.query("update hard_deletion_requests set claim_token=$1 where id='departing'", [
          replacement,
        ]);
        await expect(run(claim.claimToken)).rejects.toThrow("displaced");
        await expect(run(replacement, true)).rejects.toThrow("rollback");
        await run(replacement);
        expect(
          await first.query(
            "select id from integration_inbox where event_type='github.tag.state' and access_target#>>'{frozen,target,remoteId}'='b' and access_target#>>'{frozen,completion}' is null and jsonb_array_length(access_target#>'{frozen,route,routing,candidates}')>0",
          ),
        ).toHaveLength(1);
        await tagJob(second.db).drain();
        expect(await deliveries()).toHaveLength(0);
        expect(
          await first.query(
            "select access_target#>>'{frozen,refusal}' reason from integration_inbox where event_type='github.tag.state' and access_target#>>'{frozen,target,remoteId}'='b'",
          ),
        ).toEqual([{ reason: "owner_changed" }]);
      },
    );

    it.each(["native", "direct"] as const)(
      "held tag %s before Connect cannot gain a route from another signed copy",
      async (order) => {
        await heldPeer();
        const a = await remote("a", "ra", "shared");
        const b = await remote("project", "b", "shared");
        await installApp(["a", "project"]);
        const source = await activate(a);
        consumer = createForgeRemoteIngress({ stageVerified });
        const tag = {
          repository: { ...itemRepo, pushed_at: revisionTime },
          sender: actor,
          ref: "refs/tags/v1",
          after: headSha,
        };
        const native = () => signedNative("native-a", tag, 42, "push");
        const direct = () => signedDirect(source, "direct-a", tag, "push");
        expect((await (order === "native" ? native() : direct())).status).toBe(200);
        const owner = await activate(b);
        const taskId = ulid();
        await first.db.transaction((tx) =>
          createTaskWithLifecycle(tx, {
            task: withTaskExecutionPolicy({
              id: taskId,
              projectId: b.target.projectId,
              number: 1,
              slug: "new-owner",
              title: "New owner",
              content: "New owner",
              kind: "regular",
              workflowId: owner.workflowId,
              runtimeId,
              remoteId: b.target.remoteId,
              baseBranch,
              createdBy: userId,
              ...taskCreationPolicy({ product: "code" }),
            }),
            commandId: "fixture:owner:" + taskId,
            ingress: "browser",
            receipt: { scope: "project", scopeId: b.target.projectId },
            beforeLifecycleEvent: (ownerTx, task) =>
              insertPrProof(ownerTx, taskId, task.projectId, randomUUID(), headSha),
          }),
        );
        expect((await (order === "native" ? direct() : native())).status).toBe(200);
        await tagJob(first.db).drain();
        expect(await deliveries()).toHaveLength(0);
        const changed = { ...tag, repository: { ...itemRepo, pushed_at: "2026-10-20T10:01:00Z" } };
        expect((await signedNative("new", changed, 42, "push")).status).toBe(200);
        await tagJob(second.db).drain();
        await processPending();
        expect(
          (await deliveries()).filter((d) => d.decision === "followup"),
          await reportDeliveries(),
        ).toMatchObject([{ taskId }]);
        expect(await aliases()).toHaveLength(1);
      },
    );

    it.each(["live", "moved", "deleted"] as const)(
      "held tag confirms an annotated slash tag on B and checks the named ref again (%s)",
      async (mode) => {
        const { b, taskId } = await preparePinnedPrOwner("comment.created", headSha);
        await publishPinnedPrFollowup(b, "tag", true);
        consumer = createForgeRemoteIngress({ stageVerified });
        const raw = {
          repository: { ...itemRepo, pushed_at: revisionTime },
          sender: actor,
          ref: "refs/tags/build/v1",
          after: "d".repeat(40),
          before: "0".repeat(40),
        };
        expect((await signedDirect(b, "tag", raw, "push")).status).toBe(200);
        expect((await signedDirect(b, "tag", raw, "push")).status).toBe(200);
        expect(await deliveries()).toHaveLength(0);
        await tagJob(second.db).drain();
        const stage = await first.query(
          "select access_target#>>'{frozen,refusal}' reason,access_target#>>'{frozen,head}' head,access_target#>>'{frozen,state}' state from integration_inbox where event_type='github.tag.state'",
        );
        expect(stage, JSON.stringify(operations)).toMatchObject([
          { state: "admitted", head: headSha, reason: null },
        ]);
        expect(
          await first.query(
            "select task_id from integration_inbox where connection_key='forge-confirmed-tag:v1'",
          ),
        ).toEqual([{ task_id: taskId }]);
        expect(await deliveries()).toHaveLength(1);
        liveTag = mode === "live" ? headSha : mode === "moved" ? "a".repeat(40) : null;
        await processPending();
        expect(
          (await deliveries()).filter((d) => d.decision === "followup"),
          await reportDeliveries(),
        ).toHaveLength(mode === "live" ? 1 : 0);
        expect(await aliases()).toHaveLength(mode === "live" ? 1 : 0);
        expect(
          operations.filter((o) => o.op.type === "resolveTagCommit" && "tag" in o.op),
        ).toHaveLength(2);
      },
    );

    async function assertPinnedPrFollowUp(taskId: string, revisionId: string, text: string) {
      expect(await deliveries()).toMatchObject([
        { taskId, status: "settled", decision: "followup", selectedRevisionId: revisionId },
      ]);
      expect(await first.db.select().from(tasks)).toMatchObject([{ id: taskId, remoteId: "b" }]);
      const inputs = await first.db.select().from(taskInputMailbox);
      expect(inputs).toMatchObject([{ taskId }]);
      expect(inputs[0]?.payload).toContain(text);
    }

    function prComment(id: number, body: string): JsonObject {
      return {
        ...comment(39, id, body),
        issue: {
          number: 39,
          title: "B pull request",
          html_url: `${repoUrl}/pull/39`,
          pull_request: { html_url: `${repoUrl}/pull/39` },
        },
      };
    }

    it("attaches a number-only signed B PR comment to an ordinary pinned B owner", async () => {
      const { b, taskId, revisionId } = await preparePinnedPrOwner("comment.created", headSha);
      const payload = prComment(700, "@unc implement this follow-up");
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

    async function confirmReopenCheckout(
      taskId: string,
      head: string,
      launchEpoch = 1,
      offset = 0,
    ) {
      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      const { activeAgentsSignal, TEST_STREAM_EPOCH } = await import("../helpers/runtime-signal");
      const { installActiveAgentsSnapshot } = await import("@/server/runtime/state-stream-order");
      const authority = must(authorityForRuntime(runtimeId), "runtime");
      const connectionId = authority.connectionId;
      if (!offset)
        await first.db.transaction((tx) =>
          installActiveAgentsSnapshot(tx, authority, activeAgentsSignal([], connectionId)),
        );
      const agent = must(
        (await first.db.select().from(agents).where(eq(agents.taskId, taskId)))[0],
        "reopened agent",
      );
      const identity = {
        agentId: String(agent.id),
        executionGeneration: agent.executionGeneration,
        spawnIncarnationId: must(agent.turnIncarnationId, "reopened incarnation"),
        streamEpoch: TEST_STREAM_EPOCH,
        turnEpoch: 0,
      };
      const context = () =>
        testSignalContext({
          runtimeId,
          sessionAuthority: authority,
          connectionId,
          signalId: randomUUID(),
          deferReceiptEffects: true,
        });
      const readTask = async () =>
        (await first.db.select().from(tasks).where(eq(tasks.id, taskId)))[0];
      if (launchEpoch) expect((await readTask())?.codeTargetAdoptFromSha).toBe(headSha);
      await handleRuntimeSignal(
        identifiedRuntimeSignal({
          ...identity,
          type: "AgentSpawned",
          stateSequence: offset + 1,
          pid: 42,
          worktreePath: agent.worktreePath,
          checkedOutHeadSha: head,
        }),
        context(),
      );
      expect(await readTask()).toMatchObject({
        codeTargetAdoptFromSha: null,
        codeTargetRemoteHeadSha: head,
        codeTargetEpoch: launchEpoch,
      });
      await handleRuntimeSignal(
        identifiedRuntimeSignal({
          ...identity,
          type: "AgentStateChanged",
          stateSequence: offset + 2,
          state: { newState: "idle" },
        }),
        context(),
      );
      return async (startedDeliveryId: string, stateSequence: number) => {
        await handleRuntimeSignal(
          identifiedRuntimeSignal({
            ...identity,
            type: "AgentStateChanged",
            stateSequence: offset + stateSequence,
            turnEpoch: stateSequence - 2,
            state: { newState: "working" },
            startedDeliveryId,
          }),
          context(),
        );
      };
    }

    const resolverMailScenarios = [
      "open",
      "reopen",
      "post-start edit",
      "post-start independent reopen",
      "post-start first reopen",
      "post-start changed head",
      "checkout before drain",
      "checkout before dispatch",
      "different checkout",
      "unrelated epoch",
    ] as const;
    it.each(resolverMailScenarios)(
      "drains resolver mail without Run as through checkout: %s",
      async (mode) => {
        vi.stubEnv("UNC_TASK_REPOSITORY_EXECUTION", "1");
        const { b, taskId, artifactId, revisionId } = await preparePinnedPrOwner(
          "comment.created",
          headSha,
          true,
        );
        if (mode !== "open") {
          await first.db
            .update(tasks)
            .set({
              codeTarget: taskCodeTargetSchema.parse({
                kind: "trigger_pr_head",
                repository: { repoUrl, provider: "github", forgeRepoId: repoId },
                branch: headBranch,
                baseBranch,
                initialHeadSha: headSha,
              }),
              codeTargetRemoteHeadSha: headSha,
            })
            .where(eq(tasks.id, taskId));
        }
        await deferredPostCommitWork.run([], () =>
          taskOrchestrationRouter.createCaller(browserContext()).startTask({
            projectId: b.target.projectId,
            taskId,
            runtimeId,
            adapterType: "claude",
            model: "sonnet",
            action: { kind: "start_task", ownerKind: "task", ownerId: null },
            commandId: randomUUID(),
          }),
        );
        const assignment = must(
          (await first.db.select().from(pendingAgentInputs))[0],
          "assignment",
        );
        await first.db.transaction(async (tx) => {
          await terminallyRemovePendingInput(tx, {
            identity: pendingInputTerminalRemovalIdentity(assignment),
            reason: "consumed",
          });
          await insertPrProof(
            tx,
            taskId,
            b.target.projectId,
            artifactId,
            headSha,
            assignment.targetAgentId,
          );
        });
        const closeOwner = async () => {
          const state = must((await first.db.select().from(taskStates))[0], "started");
          await deferredPostCommitWork.run([], () =>
            runGuardedTerminalCommand(first.db, {
              taskId,
              commandId: randomUUID(),
              ingress: "browser",
              actionOwner: { ownerKind: "task", ownerId: null },
              proposal: {
                type: "close",
                fromPhase: state.phase === "plan" ? "plan" : "execute",
                closure: { outcome: "success", cause: "user" },
              },
            }),
          );
          await finishClose(taskId);
        };
        if (mode !== "open") {
          await first.db
            .update(gitPushRequests)
            .set({ codeTargetEpoch: 0 })
            .where(eq(gitPushRequests.taskId, taskId));
          if (mode !== "post-start first reopen") await closeOwner();
        }
        const originalEpoch = mode === "post-start first reopen" ? 0 : 1;
        const postStart = mode.startsWith("post-start");
        const text = "@unc implement this follow-up";
        const payload = prComment(702, text);
        expect((await signedDirect(b, "resolver-follow", payload)).status).toBe(200);
        await deferredPostCommitWork.run([], () => processPending());
        expect(await first.db.$count(taskInputMailbox), await reportDeliveries()).toBe(1);
        await assertPinnedPrFollowUp(taskId, revisionId, text);
        expect(await first.db.$count(taskChannels)).toBe(0);
        if (mode !== "open" && originalEpoch) {
          const original = must((await first.db.select().from(taskInputMailbox))[0], "original");
          expect(original.presentation?.obligation?.targetProof).toMatchObject({
            slotId: original.id,
            epoch: 0,
            launchEpoch: 1,
          });
        }
        const edit = async () => {
          expect(
            (
              await signedDirect(b, "resolver-edit", {
                ...payload,
                action: "edited",
                changes: { body: { from: text } },
                comment: {
                  id: 702,
                  body: "edited text",
                  updated_at: "2026-10-20T10:01:00.000Z",
                  user: actor,
                },
              })
            ).status,
          ).toBe(200);
          await deferredPostCommitWork.run([], () => processPending());
        };
        if (mode !== "open" && !postStart) {
          const original = must((await first.db.select().from(taskInputMailbox))[0], "original");
          await edit();
          const edited = await first.db.select().from(taskInputMailbox);
          expect(edited, await reportDeliveries()).toHaveLength(1);
          expect(edited[0]?.id).toBe(original.id);
          expect(edited[0]?.deliveryId).not.toBe(original.deliveryId);
          expect(edited[0]?.payload).toContain("edited text");
        }
        const started = postStart
          ? await confirmReopenCheckout(taskId, headSha, originalEpoch)
          : null;
        if (mode === "checkout before drain") await confirmReopenCheckout(taskId, headSha);
        const before = operations.length;
        await drainStagedHead();
        const mail = await first.db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.kind, "integration_delivery"));
        expect(mail, await reportDeliveries()).toHaveLength(1);
        expect(mail[0]?.payload).toContain(mode === "open" || postStart ? text : "edited text");
        expect(
          operations.slice(before).filter(({ op }) => op.type === "getCollaboratorPermission"),
        ).toHaveLength(mode === "open" || postStart ? 1 : 2);
        if (mode === "unrelated epoch")
          await first.db.update(tasks).set({ codeTargetEpoch: 2 }).where(eq(tasks.id, taskId));
        if (mode === "checkout before dispatch" || mode === "different checkout") {
          await confirmReopenCheckout(
            taskId,
            mode === "different checkout" ? "e".repeat(40) : headSha,
          );
        } else if (!postStart && mode !== "checkout before drain")
          await first.db
            .update(agents)
            .set({ state: "idle", pid: 42, turnIncarnationId: randomUUID() })
            .where(eq(agents.taskId, taskId));
        await first.db
          .update(taskEffects)
          .set({ state: "succeeded" })
          .where(eq(taskEffects.taskId, taskId));
        await deferredPostCommitWork.run([], () =>
          dispatchPendingInputsForAgent(second.db, assignment.targetAgentId, {
            throwOnDirectFailure: true,
          }),
        );
        if (mode === "unrelated epoch" || mode === "different checkout") {
          expect(inputFrames).toHaveLength(0);
          expect(await first.db.$count(pendingAgentInputs)).toBe(0);
        } else {
          expect(inputFrames).toHaveLength(1);
          expect(inputFrames[0]).toContain(mode === "open" || postStart ? text : "edited text");
        }
        if (started) {
          let receipt = started;
          const consume = async (sequence: number) => {
            const [pending] = await first.db.select().from(pendingAgentInputs);
            const guard = pending?.dispatchGuard;
            if (guard?.kind !== "integration_input" || !guard.attempt)
              throw new Error("Missing frame");
            await receipt(guard.attempt.attemptId, sequence);
            expect(await first.db.$count(pendingAgentInputs)).toBe(0);
          };
          await consume(3);
          const independent =
            mode === "post-start independent reopen" || mode === "post-start first reopen";
          if (independent) {
            await closeOwner();
            const { reopenCompletedTaskForAgent } = await import("@/server/engine/review");
            const closed = must((await first.db.select().from(agents))[0], "closed agent");
            await deferredPendingInputTargets.run(new Set(), () =>
              deferredPostCommitWork.run([], () =>
                reopenCompletedTaskForAgent(first.db, taskId, closed, { source: "user", userId }),
              ),
            );
            receipt = await confirmReopenCheckout(taskId, headSha, originalEpoch + 1, 3);
            await first.db
              .update(taskEffects)
              .set({ state: "succeeded" })
              .where(eq(taskEffects.taskId, taskId));
          }
          if (mode === "post-start changed head")
            await first.db
              .update(tasks)
              .set({ codeTargetRemoteHeadSha: "d".repeat(40) })
              .where(eq(tasks.id, taskId));
          await edit();
          const slots = await first.db
            .select()
            .from(taskInputMailbox)
            .orderBy(taskInputMailbox.sequence);
          if (mode === "post-start changed head") {
            expect(slots).toHaveLength(1);
            expect(inputFrames).toHaveLength(1);
            return;
          }
          expect(slots, await reportDeliveries()).toHaveLength(2);
          const correction = must(slots[1], "correction");
          const [current] = await first.db
            .select({ eventId: taskFollowupCycleOwners.reopenedEventId })
            .from(taskFollowupCycleOwners)
            .innerJoin(
              taskStates,
              and(
                eq(taskStates.taskId, taskFollowupCycleOwners.taskId),
                eq(taskStates.cycle, taskFollowupCycleOwners.cycle),
              ),
            )
            .where(eq(taskStates.taskId, taskId));
          expect(correction.presentation?.obligation?.targetProof).toMatchObject({
            slotId: correction.id,
            originalId: slots[0]?.deliveryId,
            epoch: 0,
            launchEpoch: independent ? originalEpoch + 1 : 1,
            eventId: must(current, "current reopen").eventId,
          });
          if (independent) {
            const original = slots[0]?.presentation?.obligation?.targetProof;
            expect(original?.launchEpoch).toBe(originalEpoch || undefined);
            expect(correction.presentation?.obligation?.targetProof?.eventId).not.toBe(
              original?.eventId,
            );
          }
          await drainStagedHead();
          await deferredPostCommitWork.run([], () =>
            dispatchPendingInputsForAgent(second.db, assignment.targetAgentId, {
              throwOnDirectFailure: true,
            }),
          );
          expect(inputFrames).toHaveLength(2);
          expect(inputFrames[1]).toContain("source message edited: edited text");
          await consume(4);
          await edit();
          const unrelated = await signedDirect(
            b,
            "unrelated-comment",
            prComment(703, "@unc check this PR"),
          );
          expect(unrelated.status).toBe(200);
          await deferredPostCommitWork.run([], () => processPending());
          expect(await first.db.$count(taskInputMailbox), await reportDeliveries()).toBe(2);
          expect(
            await createStagedForgeMailboxJob(second.db).claim(second.db, { limit: 1 }),
          ).toEqual([]);
        }
      },
    );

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

    it("uses a late B PR owner for bound reads after disconnecting frozen create default A", async () => {
      const ra = await remote("a", "ra", "shared");
      const rb = await remote("b", "rb", "shared");
      const c = await remote("c", "rc", "shared");
      await installApp(["a", "b", "c"]);
      const a = await activate(ra, "pr.updated");
      const b = await activate(rb);
      await publishPinnedPrFollowup(b, "pr.updated");
      await first.db.transaction(async (tx) => {
        await lockRemoteCoverage(tx, accountId);
        await setForgeRepositoryDefaultProject(
          tx,
          a.connection,
          { origin, id: repoId },
          a.target.projectId,
        );
      });
      // The unactivated intake C stays authorized by the same installation.
      await first.db
        .update(projectGitRemotes)
        .set({
          webhookEventsVersion: WEBHOOK_EVENTS_VERSION,
          webhookSecret: encryptAppSecret(
            {
              table: "project_git_remotes",
              column: "webhook_secret_ciphertext",
              rowId: c.target.remoteId,
            },
            directSecret,
          ),
        })
        .where(eq(projectGitRemotes.id, c.target.remoteId));
      expect((await signedDirect(c, "before-b-owner", pullRequest(), "pull_request")).status).toBe(
        200,
      );
      const pr = must((await deliveries())[0], "PR bound before an owner");
      const [inbox] = await first.db
        .select()
        .from(integrationInbox)
        .where(eq(integrationInbox.id, pr.inboxId));
      expect(
        forgeRoutingEvidenceSchema.parse(must(inbox, "staged PR").accessTarget.frozen),
      ).toMatchObject({
        authority: { anchor: { remoteId: c.target.remoteId } },
        routing: { owner: null, createProjectId: a.target.projectId },
      });

      expect(
        (await signedDirect(b, "seed-b-owner", prComment(701, "@unc b implement owner"))).status,
      ).toBe(200);
      const ownerDelivery = must(
        (await deliveries()).find(({ id }) => id !== pr.id),
        "signed PR owner input",
      );
      await processStagedForgeDelivery(second.db, ownerDelivery.id);
      const task = await assertCreated(b);
      expect(await first.db.select().from(taskSubscriptions)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            taskId: task.id,
            purpose: "continuation",
            key: "github.com:100:pr:39",
          }),
        ]),
      );
      await first.db.transaction((tx) =>
        insertPrProof(tx, task.id, task.projectId, randomUUID(), "e".repeat(40)),
      );
      await disconnect(a.ref);
      const before = operations.length;
      await processStagedForgeDelivery(first.db, pr.id);
      expect((await deliveries()).find(({ id }) => id === pr.id)).toMatchObject({
        status: "settled",
        decision: "followup",
        taskId: task.id,
        destinationProjectId: b.target.projectId,
        selectedRevisionId: b.revisionId,
      });
      expect(operations.slice(before)).toContainEqual({
        repoUrl,
        op: { type: "getPullRequestTarget", expectedRepositoryId: repoId, number: 39 },
      });
      expect(await first.db.select().from(tasks)).toMatchObject([
        { id: task.id, remoteId: b.target.remoteId },
      ]);
      expect(await first.db.select().from(taskInputMailbox)).toMatchObject([
        { taskId: task.id, deliveryId: pr.id },
      ]);
      expect(await aliases()).toMatchObject([{ taskId: task.id }, { taskId: task.id }]);
      expect(await first.db.select().from(taskEffects)).toEqual([]);
    });

    it.each([true, false])(
      "settles the actual late owner after create planning (eligible=%s)",
      async (eligible) => {
        const { a, b } = eligible
          ? await (async () => {
              const row = await remote("a", "ra", "shared");
              await installApp(["a"]);
              const a = await activate(row);
              return { a, b: a };
            })()
          : await splitCredentials();

        const laterPayload = comment(49, 502, "@unc implement the later comment");
        expect((await signedNative("planned-first", laterPayload)).status).toBe(200);
        const [later] = await deliveries();
        const plannedDelivery = must(later, "already admitted delivery");
        const [inbox] = await first.db
          .select()
          .from(integrationInbox)
          .where(eq(integrationInbox.id, plannedDelivery.inboxId));
        const frozen = forgeRoutingEvidenceSchema.parse(
          must(inbox, "planned inbox").accessTarget.frozen,
        );
        expect(frozen.routing.owner).toBeNull();

        const ownerPayload = comment(49, 501, "@unc implement the owner");
        const response = eligible
          ? await signedNative("owner-won", ownerPayload)
          : await signedDirect(b, "owner-won", ownerPayload);
        expect(response.status).toBe(200);
        const created = must(
          (await deliveries()).find(({ id }) => id !== plannedDelivery.id),
          "competing owner delivery",
        );
        expect((await deliveries()).map(({ status }) => status)).toEqual(["pending", "pending"]);

        const entered = barrier();
        const resume = barrier();
        const processing = processStagedForgeDelivery(second.db, plannedDelivery.id, {
          beforeCreateApplication: async () => {
            entered.release();
            await resume.wait;
          },
        });
        const observed = Promise.allSettled([processing]);
        let taskId = "";
        try {
          await Promise.race([
            entered.wait,
            processing.then(() => {
              throw new Error("create application gate not reached");
            }),
          ]);
          expect(await first.db.select().from(tasks)).toEqual([]);
          await processStagedForgeDelivery(first.db, created.id);
          taskId = (await assertCreated(b)).id;
          expect(await aliases()).toMatchObject([{ taskId }]);
          expect(await first.db.select().from(taskInputMailbox)).toEqual([]);
        } finally {
          resume.release();
          expect(await observed).toEqual([{ status: "fulfilled", value: undefined }]);
        }
        expect(await first.db.select().from(tasks)).toMatchObject([
          { id: taskId, remoteId: b.target.remoteId },
        ]);
        const settled = must(
          (await deliveries()).find(({ id }) => id === plannedDelivery.id),
          "late application settlement",
        );
        const inputs = await first.db.select().from(taskInputMailbox);
        if (eligible) {
          expect(settled).toMatchObject({ taskId, status: "settled", decision: "followup" });
          expect(settled.routingTrace).toContainEqual(
            expect.objectContaining({ step: "authority", reason: "late_forge_owner" }),
          );
          expect(inputs).toMatchObject([{ taskId, deliveryId: plannedDelivery.id }]);
          expect(inputs[0]?.payload).toContain("the later comment");
          expect(await aliases()).toMatchObject([{ taskId }, { taskId }]);
        } else {
          expect(frozen.routing.destinations.map(({ anchor }) => anchor.projectId)).toEqual([
            a.target.projectId,
          ]);
          expect(settled).toMatchObject({
            status: "settled",
            decision: "refused",
            reason: "owner_unauthorized",
          });
          expect(inputs).toEqual([]);
          expect(await aliases()).toMatchObject([{ taskId }]);
        }
        expect(await first.db.select().from(taskEffects)).toEqual([]);
      },
    );

    it.each(["during the pause", "after the refusal"] as const)(
      "lets an eligible signed copy win %s",
      async (when) => {
        const { a, b } = await splitCredentials();
        const payload = comment(75, 601, "@unc implement through either eligible transport");
        expect((await signedNative("app-refused-copy", payload)).status).toBe(200);
        const refusing = must((await deliveries())[0], "App attempt");
        expect((await signedDirect(b, "pat-eligible-copy", payload)).status).toBe(200);
        const competing = must(
          (await deliveries()).find(({ id }) => id !== refusing.id),
          "PAT attempt",
        );
        expect([refusing.createProjectId, competing.createProjectId]).toEqual(["a", "b"]);

        const entered = barrier();
        const resume = barrier();
        const processing = processStagedForgeDelivery(second.db, refusing.id, {
          beforeCreateApplication: async () => {
            entered.release();
            await resume.wait;
          },
        });
        const observed = Promise.allSettled([processing]);
        try {
          await Promise.race([
            entered.wait,
            processing.then(() => {
              throw new Error("App attempt did not reach the live create barrier");
            }),
          ]);
          expect(await first.db.select().from(tasks)).toEqual([]);
          expect(await aliases()).toEqual([]);
          await disconnect(a.ref);
          if (when === "during the pause") {
            await processStagedForgeDelivery(first.db, competing.id);
            expect((await deliveries()).find(({ id }) => id === refusing.id)?.status).toBe(
              "pending",
            );
            expect((await deliveries()).find(({ id }) => id === competing.id)).toMatchObject({
              status: "settled",
              decision: "created",
            });
          }
        } finally {
          resume.release();
          expect(await observed).toEqual([{ status: "fulfilled", value: undefined }]);
        }
        const refused = must(
          (await deliveries()).find(({ id }) => id === refusing.id),
          "App settlement",
        );
        expect(refused).toMatchObject({ status: "settled", taskId: null });
        if (when === "after the refusal") {
          expect(refused).toMatchObject({ reason: "forge_automation_not_configured" });
          expect(await first.db.select().from(tasks)).toEqual([]);
          expect(await aliases()).toEqual([]);
          await processStagedForgeDelivery(first.db, competing.id);
        } else {
          expect([
            "owner_unauthorized",
            "forge_semantic_duplicate",
            "forge_automation_not_configured",
            "destination_access_revoked",
          ]).toContain(refused.reason);
        }

        const winner = await assertCreated(b);
        expect((await deliveries()).find(({ id }) => id === competing.id)).toMatchObject({
          status: "settled",
          decision: "created",
          taskId: winner.id,
          selectedRevisionId: b.revisionId,
        });
        expect(await first.db.select().from(tasks)).toMatchObject([
          { id: winner.id, projectId: "b" },
        ]);
        expect(await aliases()).toMatchObject([
          { taskId: winner.id, actionResult: { receiptId: competing.receiptId } },
        ]);
        expect(await first.db.select().from(integrationSubjects)).toMatchObject([
          { taskId: winner.id, canonicalDeliveryId: competing.id },
        ]);
        expect(await first.db.select().from(taskInputMailbox)).toEqual([]);
        expect(await first.db.select().from(taskEffects)).toEqual([]);
      },
    );

    it.each(["direct", "installation"] as const)(
      "machine signed %s refuses unwired input before acknowledgement and stages release",
      async (kind) => {
        const row = await remote("a", "ra", "shared");
        await installApp(["a"]);
        await activate(row);
        const id = "machine-" + kind;
        const send = (raw: JsonObject, event: string) =>
          kind === "direct" ? signedDirect(row, id, raw, event) : signedNative(id, raw, 42, event);
        consumer = createForgeRemoteIngress({});
        expect((await send(comment(63, 354, "@unc implement"), "issue_comment")).status).not.toBe(
          200,
        );
        expect(
          await first.query("select id from webhook_deliveries where delivery_id=$1", [id]),
        ).toEqual([]);
        const raw = {
          action: "published",
          sender: actor,
          repository: itemRepo,
          release: { id: 5, tag_name: "v1", published_at: revisionTime },
        };
        expect((await send(raw, "release")).status).not.toBe(200);
        await first.query(
          "create table staged_inputs (binding text primary key, source text, event text)",
        );
        try {
          consumer = createForgeRemoteIngress({
            stageVerified: async (tx, { input, binding }) => {
              await tx.execute(
                sql`insert into staged_inputs values (${binding},${input.source.kind},${input.event})`,
              );
              return binding;
            },
          });
          expect((await send(raw, "release")).status).toBe(200);
          expect((await send(raw, "release")).status).toBe(200);
          expect(await first.query("select source,event from staged_inputs")).toEqual([
            { source: kind, event: "release" },
          ]);
        } finally {
          await first.query("drop table staged_inputs");
        }
      },
    );

    it.each(["direct", "installation"] as const)(
      "machine signed %s freezes two B owners and rolls back interrupted fanout",
      async (firstCopy) => {
        const row = await remote("a", "ra", "shared");
        await installApp(["a"]);
        await first.query(
          `update account_integrations set config=jsonb_set(config,'{capabilities,permissions}',(config#>'{capabilities,permissions}') || '{"pull_requests":"write","statuses":"read","checks":"read","actions":"read"}'::jsonb) where id='installation'`,
        );
        const binding = await activate(row);
        const add = async (number: number) => {
          const id = ulid();
          const artifact = randomUUID();
          await first.db.transaction((tx) =>
            createTaskWithLifecycle(tx, {
              task: withTaskExecutionPolicy({
                id,
                projectId: "a",
                number,
                slug: "owner-" + number,
                title: "PR owner",
                content: "CI recovery",
                kind: "regular",
                workflowId: binding.workflowId,
                runtimeId,
                remoteId: "ra",
                baseBranch,
                createdBy: userId,
                ...taskCreationPolicy({ product: "code" }),
              }),
              commandId: "create:" + id,
              ingress: "browser",
              receipt: { scope: "project", scopeId: "a" },
              beforeLifecycleEvent: async (ownerTx) => {
                await insertPrProof(ownerTx, id, "a", artifact, headSha);
                await ownerTx
                  .update(artifacts)
                  .set({
                    projectId: "a",
                    refData: {
                      headSha,
                      headBranch,
                      providerTargetBranch: baseBranch,
                      providerId: "987",
                      repository: { provider: "github", host: "github.com", forgeRepoId: repoId },
                    },
                  })
                  .where(eq(artifacts.id, artifact));
              },
            }),
          );
          return id;
        };
        const owners = [await add(1), await add(2)];
        const original = createForgeRemoteIngress({
          stageVerified: (_, d) => Promise.resolve(d.binding),
        });
        consumer = Object.assign(() => Promise.reject(Error("stop after bind")), {
          firstBind: original.firstBind,
        });
        const raw = {
          repository: itemRepo,
          sender: actor,
          ref: "refs/heads/" + headBranch,
          after: headSha,
          before: "1".repeat(40),
        };
        const direct = () => signedDirect(row, "direct", raw, "push");
        const native = () => signedNative("installation", raw, 42, "push");
        const appFirst = firstCopy === "installation";
        expect((await (appFirst ? native() : direct())).status).not.toBe(200);
        await add(3);
        consumer = original;
        expect((await (appFirst ? direct() : native())).status).toBe(200);
        await recover(firstCopy);
        const work = async () =>
          first.query(
            "select task_id from integration_inbox where connection_key='forge_machine:request:v1' order by task_id",
          );
        await first.query(
          "update account_integrations set config=jsonb_set(config,'{capabilities,permissions,checks}','\"none\"') where id='installation'",
        );
        await recoverMachineFacts(first.db);
        expect(await work()).toEqual([]);
        await first.query(
          "update account_integrations set config=jsonb_set(config,'{capabilities,permissions,checks}','\"read\"') where id='installation'",
        );
        await first.query(
          "alter table integration_inbox add constraint no_second check (connection_key<>'forge_machine:request:v1' or task_id<>'" +
            owners[1] +
            "')",
        );
        await expect(recoverMachineFacts(first.db)).rejects.toThrow();
        expect(await work()).toEqual([]);
        await first.query("alter table integration_inbox drop constraint no_second");
        await recoverMachineFacts(first.db);
        await recoverMachineFacts(first.db);
        expect(await work()).toEqual(owners.sort().map((task_id) => ({ task_id })));
      },
    );

    it.each(["direct", "installation", "rotated", "expired"] as const)(
      "machine signed %s reserves before consume and never rematches",
      async (kind) => {
        const row = await remote("a", "ra", "shared");
        await installApp(["a"]);
        await activate(row);
        const original = createForgeRemoteIngress({
          stageVerified: (_, d) => Promise.resolve(d.binding),
        });
        consumer = Object.assign(() => Promise.reject(Error("stop after bind")), {
          firstBind: original.firstBind,
        });
        const raw = pullRequest();
        const direct = () => signedDirect(row, "machine-direct", raw, "pull_request");
        const native = () => signedNative("machine-native", raw, 42, "pull_request");
        const appFirst = kind === "installation";
        expect((await (appFirst ? native() : direct())).status).not.toBe(200);
        const fact = async () =>
          first.query(
            "select access_target#>'{frozen,machine}' machine,access_target#>>'{frozen,completion,kind}' completion from integration_inbox where connection_key='forge_staged_fact:v1'",
          );
        await recoverMachineFacts(first.db);
        expect(await fact()).toMatchObject([
          { machine: { state: "reserved", recipients: [] }, completion: null },
        ]);
        consumer = original;
        if (kind === "rotated" || kind === "expired") {
          if (kind === "expired")
            await first.query("delete from webhook_deliveries where delivery_id='machine-direct'");
          else {
            await first.db
              .update(projectGitRemotes)
              .set({ webhookInstalledGeneration: randomUUID() })
              .where(eq(projectGitRemotes.id, "ra"));
            await recover("machine-direct");
          }
          await recoverMachineFacts(first.db);
          expect(await fact()).toMatchObject([
            { machine: { state: "discarded" }, completion: null },
          ]);
        }
        expect((await (appFirst ? direct() : native())).status).toBe(200);
        await recoverMachineFacts(first.db);
        if (kind === "direct" || appFirst)
          await recover(appFirst ? "machine-native" : "machine-direct");
        await recoverMachineFacts(first.db);
        expect(await fact()).toMatchObject([
          { machine: { state: "admitted", recipients: [] }, completion: "handed_off" },
        ]);
      },
    );

    function browserContext() {
      return {
        db: first.db,
        session: {
          session: {
            id: "test-session",
            userId,
            expiresAt: new Date(Date.now() + 86400000),
            token: "test",
            createdAt: now(),
            updatedAt: now(),
            activeOrganizationId: accountId,
          },
          user: {
            id: userId,
            name: "test",
            email: "test@test.local",
            emailVerified: true,
            image: null,
            createdAt: now(),
            updatedAt: now(),
          },
        },
      };
    }
    it.each(["current", "disconnected", "revoked at commit"])(
      "guards scratch Start from task provenance: %s",
      async (mode) => {
        const ra = await remote("a", "ra", "shared");
        await installApp(["a"]);
        const binding = await activate(ra);
        vi.spyOn(routed, "startRoutedTask").mockResolvedValueOnce("waiting");
        expect(
          (await signedNative("scratch-browser", comment(71, 457, "@unc discuss a scratch task")))
            .status,
        ).toBe(200);
        await processPending();
        const task = must((await first.db.select().from(tasks))[0], "scratch task");
        expect(task.remoteId).toBeNull();
        expect(task.autoStartRequestedAt).not.toBeNull();
        const caller = taskOrchestrationRouter.createCaller(browserContext());
        const start = () =>
          caller.startTask({
            projectId: "a",
            taskId: task.id,
            runtimeId,
            adapterType: "claude",
            model: "sonnet",
            action: { kind: "start_task", ownerKind: "task", ownerId: null },
            commandId: randomUUID(),
          });
        if (mode === "current") {
          await start();
          expect(await first.db.select().from(pendingAgentInputs)).toMatchObject([
            { taskId: task.id, dispatchGuard: { kind: "forge_assignment" } },
          ]);
          return;
        }
        if (mode === "disconnected") {
          await disconnect(binding.ref);
          await expect(start()).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
        } else {
          const launch = scheduled.spawnCoordinatorAndDeliverTask;
          vi.spyOn(scheduled, "spawnCoordinatorAndDeliverTask").mockImplementationOnce(
            async (db, options) => {
              await second.db
                .delete(accountIntegrationProjects)
                .where(eq(accountIntegrationProjects.projectId, "a"));
              return launch(db, options);
            },
          );
          expect(await routed.startRoutedTask(first.db, task.id)).toBe("skipped");
        }
        expect(await first.db.select().from(tasks)).toMatchObject([
          { id: task.id, autoStartRequestedAt: null },
        ]);
        await expect(start()).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
        expect(await first.db.$count(agents)).toBe(0);
        expect(await first.db.$count(pendingAgentInputs)).toBe(0);
      },
    );

    it("previews the connected destination locally and retires only its disconnected demand", async () => {
      const ra = await remote("a", "ra", "shared");
      const rb = await remote("b", "rb", "shared");
      await installApp(["a", "b"]);
      const a = await activate(ra);
      const b = await activate(rb);
      await first.db.transaction(async (tx) => {
        await lockRemoteCoverage(tx, accountId);
        await setForgeRepositoryDefaultProject(tx, a.connection, { origin, id: repoId }, "a");
      });
      expect(
        (await signedDirect(a, "preview-b", comment(63, 354, "@unc b implement preview"))).status,
      ).toBe(200);
      const sample = must((await first.db.select().from(integrationInbox))[0], "input");
      const caller = loopRouter.createCaller(browserContext());
      const preview = () =>
        caller.testMatch({
          loopId: b.loopId,
          payload: sample.payload,
          sample: {
            actor: { providerUserId: String(actor.id), bot: false },
            text: sample.envelope.text,
          },
        });
      const before = operations.length;
      const result = await preview();
      expect(result).toMatchObject({ winningLoopId: b.loopId, pending: ["permission_witness"] });
      expect(operations).toHaveLength(before);
      expect(await first.db.$count(tasks)).toBe(0);
      expect(await deliveries()).toHaveLength(1);
      await processPending();
      const task = await assertCreated(b);
      expect(task.autoStartRequestedAt).not.toBeNull();
      const blocked = (binding: typeof b) =>
        first.db.transaction(async (tx) => {
          await lockRemoteCoverage(tx, accountId);
          const settings = await lockRemoteSettings(tx, binding.ref);
          return (
            await removalBlockers(
              tx,
              settings,
              must(
                settings.rows.find((r) => r.id === binding.target.remoteId),
                "attached",
              ),
            )
          ).some((x) => x.includes("pending Forge assignment"));
        });
      expect(await blocked(a)).toBe(true);
      expect(await blocked(b)).toBe(true);
      await disconnect(b.ref);
      const offline = operations.length;
      expect(await preview()).toMatchObject({ decision: "refused" });
      expect(await startRoutedTask(second.db, task.id)).toBe("skipped");
      expect(await blocked(a)).toBe(false);
      expect(await blocked(b)).toBe(false);
      expect(await first.db.$count(agents)).toBe(0);
      expect(operations).toHaveLength(offline);
    });
    it("leaves pending staged work to the staged processor and starts the winner only in the converted lane", async () => {
      vi.stubEnv("UNC_TASK_REPOSITORY_EXECUTION", "1");
      const row = await remote("a", "ra", "shared");
      await installApp(["a"]);
      const a = await activate(row);
      expect(
        (await signedNative("staged-worker", comment(63, 354, "@unc implement staged only")))
          .status,
      ).toBe(200);
      const pending = must((await deliveries())[0], "staged delivery");
      const scalarWorker = createIntegrationDeliveryJob(first.db);
      expect(await scalarWorker.claim(first.db, { limit: 10 })).toEqual([]);
      await processIntegrationDelivery(first.db, pending.id);
      expect(await deliveries()).toEqual([pending]);
      await processStagedForgeDelivery(first.db, pending.id);
      const task = await assertCreated(a);
      expect(task.autoStartRequestedAt).toBeNull();
      expect(task.integrationProvenance?.forgeStart?.deliveryId).toBe(pending.id);
      expect(await first.db.select().from(pendingAgentInputs)).toMatchObject([
        {
          id: task.integrationProvenance?.forgeAssignment?.pendingId,
          taskId: task.id,
          kind: "task_assignment",
          dispatchGuard: { kind: "forge_assignment", deliveryId: pending.id },
        },
      ]);
      const reasons = await first.db.transaction(async (tx) => {
        await lockRemoteCoverage(tx, accountId);
        const settings = await lockRemoteSettings(tx, a.ref);
        return removalBlockers(
          tx,
          settings,
          must(
            settings.rows.find((r) => r.id === a.target.remoteId),
            "source",
          ),
        );
      });
      expect(reasons).toContainEqual(expect.stringContaining("pending Forge assignment"));
      await processStagedForgeDelivery(first.db, pending.id);

      const scalarId = ulid();
      await first.db.transaction(async (tx) => {
        await createTaskWithLifecycle(tx, {
          task: withTaskExecutionPolicy({
            id: scalarId,
            projectId: a.target.projectId,
            number: task.number + 1,
            slug: "scalar-start-control",
            title: "Scalar start control",
            content: "Eligible for the normal routed start scan",
            kind: "regular",
            workflowId: a.choices.converseWorkflowId,
            createdBy: userId,
            ...taskCreationPolicy({ product: "other" }),
          }),
          commandId: `fixture:scalar-start:${scalarId}`,
          ingress: "browser",
          receipt: { scope: "project", scopeId: a.target.projectId },
        });
        await setCreatedTaskRouting(tx, scalarId, runtimeId, { autoStart: true });
      });
      const swept = await startRoutedTaskBatch(
        first.db,
        { afterTaskId: null },
        10,
        new Date(Date.now() + 60_000),
      );
      expect(swept.outcomes).toEqual(["started"]);
      expect(await first.db.select().from(agents).where(eq(agents.taskId, scalarId))).toHaveLength(
        1,
      );
      expect(
        await first.db
          .select()
          .from(taskEffects)
          .where(
            and(eq(taskEffects.taskId, scalarId), eq(taskEffects.effectKind, "runtime_spawn")),
          ),
      ).toHaveLength(1);
      expect(await first.db.select().from(agents).where(eq(agents.taskId, task.id))).toHaveLength(
        1,
      );
      expect(
        await first.db
          .select()
          .from(taskEffects)
          .where(and(eq(taskEffects.taskId, task.id), eq(taskEffects.effectKind, "runtime_spawn"))),
      ).toHaveLength(1);
    });

    it.each(["a", "b"])(
      "cancels frozen A to B intake on deletion of %s without processing unrelated work",
      async (projectId) => {
        const ra = await remote("a", "ra", "shared");
        const rb = await remote("b", "rb", "shared");
        await installApp(["a", "b"]);
        const a = await activate(ra);
        const b = await activate(rb);
        const survivor = projectId === "a" ? b : a;
        expect(
          (await signedDirect(a, "to-delete", comment(64, 355, "@unc b implement pending work")))
            .status,
        ).toBe(200);
        const firstPending = must((await deliveries())[0], "pending");
        expect(
          (await signedDirect(survivor, "survivor", comment(65, 356, "@unc implement independent")))
            .status,
        ).toBe(200);
        const other = must(
          (await deliveries()).find((d) => d.id !== firstPending.id),
          "sibling",
        );
        expect(await blockersFor(b)).toContainEqual(expect.stringContaining("forge delivery"));
        const { deletion } = createRemoteAutomation(first.db);
        const caller = deletion.procedures.project.createCaller(browserContext());
        expect(await caller.deleteForAccount({ accountId, id: projectId })).toMatchObject({
          status: "deleting",
        });
        expect((await deliveries()).find((d) => d.id === other.id)).toEqual(other);
        expect(
          (await deliveries()).filter((d) => d.id === firstPending.id && d.status !== "settled"),
        ).toEqual([]);
        expect(await first.db.select().from(tasks)).toEqual([]);
      },
    );

    it("retains an aged staged inbox and receipt until its destination drains", async () => {
      const ra = await remote("a", "ra", "shared");
      const rb = await remote("b", "rb", "shared");
      await installApp(["a", "b"]);
      const a = await activate(ra);
      const b = await activate(rb);
      expect(
        (await signedDirect(a, "staged-expiry", comment(64, 355, "@unc b implement pending work")))
          .status,
      ).toBe(200);
      const pending = must((await deliveries())[0], "pending staged work");
      expect(pending.createProjectId).toBe("b");
      const old = new Date(Date.now() - 3 * 24 * 60 * 60_000);
      const [inbox] = await first.db
        .update(integrationInbox)
        .set({ createdAt: old })
        .where(eq(integrationInbox.id, pending.inboxId))
        .returning();
      const scalarInboxId = randomUUID();
      await first.db.insert(integrationInbox).values({
        ...must(inbox, "staged inbox"),
        id: scalarInboxId,
        occurrenceId: "old-owner-free-scalar-control",
        accessTarget: { kind: "fixture", frozen: {} },
      });
      const receiptId = must(pending.receiptId, "attempt receipt");
      await first.db
        .update(integrationReceipts)
        .set({ createdAt: old })
        .where(eq(integrationReceipts.id, receiptId));
      await disconnect(b.ref);
      const blockers = () =>
        first.db.transaction(async (tx) => {
          await lockRemoteCoverage(tx, accountId);
          const settings = await lockRemoteSettings(tx, b.ref);
          return removalBlockers(
            tx,
            settings,
            must(
              settings.rows.find(({ id }) => id === b.target.remoteId),
              "destination row",
            ),
          );
        });
      const before = await blockers();
      expect(before).toContainEqual(expect.stringContaining("forge delivery"));
      const expiry = () =>
        runTasklessExpiry(first.db, { tables: ["integration_inbox", "integration_receipts"] });
      await expiry();
      expect(
        await first.db
          .select({ id: integrationInbox.id })
          .from(integrationInbox)
          .where(eq(integrationInbox.id, scalarInboxId)),
      ).toEqual([]);
      expect(await deliveries()).toEqual([pending]);
      expect(
        await first.db
          .select({ id: integrationReceipts.id })
          .from(integrationReceipts)
          .where(eq(integrationReceipts.id, receiptId)),
      ).toEqual([{ id: receiptId }]);
      expect(await blockers()).toEqual(before);

      await processStagedForgeDelivery(first.db, pending.id);
      expect(await deliveries()).toMatchObject([{ id: pending.id, status: "settled" }]);
      expect(await blockers()).toEqual([]);
      expect(await first.db.select().from(tasks)).toEqual([]);
      await expiry();
      expect(
        await first.db
          .select()
          .from(integrationInbox)
          .where(eq(integrationInbox.id, pending.inboxId)),
      ).toEqual([]);
    });

    it.each(["edited", "deleted"] as const)(
      "preserves an aged %s subject until its open staged original settles",
      async (action) => {
        const row = await remote("a", "ra", "shared");
        await installApp(["a"]);
        const a = await activate(row);
        const originalBody = "@unc implement obsolete text";
        const editedBody = "@unc implement amended text";
        const original = comment(76, 602, originalBody);
        expect((await signedNative("expiry-original", original)).status).toBe(200);
        const pending = must((await deliveries())[0], "original delivery");
        await processStagedForgeDelivery(first.db, pending.id, {
          beforeCreateApplication: () => Promise.reject(new RoutingDeferred("runtime_offline")),
        });
        expect((await deliveries())[0]).toMatchObject({
          status: "pending",
          claimToken: null,
          retryLastError: "deferred:runtime_offline",
        });
        expect(await first.db.select().from(tasks)).toEqual([]);

        const changed = {
          ...original,
          action,
          comment: {
            id: 602,
            body: action === "edited" ? editedBody : originalBody,
            updated_at: "2026-10-20T10:01:00.000Z",
            user: actor,
          },
          ...(action === "edited" ? { changes: { body: { from: originalBody } } } : {}),
        };
        expect((await signedDirect(a, "expiry-mutation", changed)).status).toBe(200);
        const mutation = must(
          (await deliveries()).find(({ id }) => id !== pending.id),
          "mutation delivery",
        );
        await processStagedForgeDelivery(first.db, mutation.id);
        expect((await deliveries()).find(({ id }) => id === mutation.id)?.status).toBe("settled");

        const old = new Date(Date.now() - 3 * 24 * 60 * 60_000);
        const [inbox] = await first.db
          .update(integrationInbox)
          .set({ createdAt: old })
          .where(eq(integrationInbox.id, pending.inboxId))
          .returning();
        const subjectKey = must(inbox?.subjectKey, "signed original subject");
        const receiptId = must(pending.receiptId, "original attempt receipt");
        await first.db
          .update(integrationReceipts)
          .set({ createdAt: old })
          .where(eq(integrationReceipts.id, receiptId));
        const aged = await first.db
          .update(integrationSubjects)
          .set({ createdAt: old })
          .where(eq(integrationSubjects.subjectKey, subjectKey))
          .returning();
        expect(aged).toMatchObject([{ taskId: null, tombstone: action === "deleted" }]);
        const slot = must(aged[0], "winning staged subject");
        if (action === "edited") expect(slot.winningContent?.text).toContain("amended text");

        // An equally old slot with no related open delivery is still eligible for expiry.
        await first.db.insert(integrationSubjects).values({
          accountId,
          provider: slot.provider,
          connectionKey: slot.connectionKey,
          subjectKey: "unrelated-expired-subject",
          createdAt: old,
        });
        const expire = () =>
          runTasklessExpiry(first.db, {
            tables: ["integration_subjects", "integration_inbox", "integration_receipts"],
          });
        const sweep = await expire();
        expect(sweep.byTable.integration_subjects).toBe(1);
        expect(await first.db.select().from(integrationSubjects)).toEqual([slot]);
        expect((await deliveries()).find(({ id }) => id === pending.id)).toMatchObject({
          status: "pending",
          receiptId,
          claimToken: null,
        });

        await first.db
          .update(integrationInboxDeliveries)
          .set({ dueAt: new Date(0), retryNotBefore: null })
          .where(eq(integrationInboxDeliveries.id, pending.id));
        await processStagedForgeDelivery(first.db, pending.id);
        expect((await deliveries()).find(({ id }) => id === pending.id)?.status).toBe("settled");
        if (action === "edited") {
          const task = await assertCreated(a);
          expect(task.content).toContain("amended text");
          expect(task.content).not.toContain("obsolete text");
          expect(await first.db.select().from(tasks)).toHaveLength(1);
          expect(await aliases()).toMatchObject([{ taskId: task.id, actionResult: { receiptId } }]);
        } else {
          expect(await first.db.select().from(tasks)).toEqual([]);
          expect(await aliases()).toEqual([]);
          await expire();
          expect(await first.db.select().from(integrationSubjects)).toEqual([]);
        }
        expect(await first.db.select().from(taskInputMailbox)).toEqual([]);
        expect(await first.db.select().from(taskEffects)).toEqual([]);
      },
    );

    it.each(["github", "gitlab"] as const)(
      "drains the staged FIFO head once: %s",
      async (provider) => {
        await exerciseDrain(provider, "restart");
      },
    );
    it.each(["ready", "revoked"] as const)("drains the staged FIFO head once: %s", async (mode) => {
      await exerciseDrain("github", mode);
    });
    it.each(["github", "gitlab"] as const)(
      "dispatches guarded staged inputs: %s",
      async (provider) => {
        await exerciseDrain(provider, "send");
      },
    );
    it.each(["github", "gitlab"] as const)(
      "refuses guarded staged inputs: %s",
      async (provider) => {
        await exerciseDrain(provider, "refuse");
      },
    );
    it.each(["github", "gitlab"] as const)(
      "refuses guarded staged inputs at assignment: %s",
      async (provider) => {
        await exerciseDrain(provider, "assignment");
      },
    );
    for (const result of ["started", "dropped"] as const)
      for (const timing of ["before", "during", "after"] as const) {
        it.each(["github", "gitlab"] as const)(
          "orders a Slack verdict " + result + " " + timing + " retry against frozen Forge: %s",
          async (provider) => {
            await exerciseDrain(provider, timing, result);
          },
        );
      }
    for (const outcome of ["started", "dropped", "snapshot"] as const) {
      it.each(["github", "gitlab"] as const)(
        "retains guarded assignment across close for late " + outcome + ": %s",
        async (provider) => {
          await exerciseDrain(provider, outcome);
        },
      );
    }
    for (const mode of [
      "deleteReply",
      "deleteReplyParked",
      "revokedGrant",
      "replyBacklog",
      "localBacklog",
      "lateReply",
      "lateUnsent",
      "lateMismatch",
      "editDelete",
      "editDeleteStart",
    ] as const)
      it.each(["github", "gitlab"] as const)("deletion " + mode + " on %s", (provider) =>
        exerciseDrain(provider, mode),
      );
    it.each(["github", "gitlab"] as const)(
      "reconciles an interrupted agent reply on %s",
      async (provider) => {
        await exerciseDrain(provider, "reply");
      },
    );
    it.each(["github", "gitlab"] as const)(
      "retains an interrupted agent reply after disconnect on %s",
      async (provider) => {
        await exerciseDrain(provider, "uncertain");
      },
    );
    it.each(["github", "gitlab"] as const)(
      "serializes the interrupted agent reply with removal and continuation on %s",
      async (provider) => {
        await exerciseDrain(provider, "overlap");
      },
    );
    it.each(["github", "gitlab"] as const)(
      "reclaims an interrupted agent reply before the marker checkpoint on %s",
      async (provider) => {
        await exerciseDrain(provider, "lease");
      },
    );
    it.each(["github", "gitlab"] as const)(
      "leaves legacy null claims to scalar recovery ahead of %s",
      (provider) => exerciseDrain(provider, "after", "legacy"),
    );
    for (const order of ["closeFirst", "clearFirst"] as const)
      it.each(["github", "gitlab"] as const)(
        "reopens claimed original and correction " + order + " on %s",
        (provider) => exerciseDrain(provider, order),
      );
    it.each(["github", "gitlab"] as const)(
      "rebuilds the missing assignment ahead of drained mail: %s",
      (provider) => exerciseDrain(provider, "rebuild"),
    );
    it("delivers a maintainer deletion after the writer's original", () =>
      exerciseDrain("github", "maintainer"));

    async function finishClose(taskId: string) {
      const agent = must((await first.db.select().from(agents))[0], "coordinator");
      await first.db.transaction((tx) =>
        appendAndProjectAgentLifecycle(tx, {
          taskId,
          agentId: agent.id,
          previousLifecycleEventId: agent.lastLifecycleEventId,
          dedupeKey: "close-exit:" + taskId + ":" + agent.executionGeneration,
          source: "runtime",
          payload: {
            type: "AgentLifecycleExited",
            agentId: agent.id,
            runtimeId,
            executionGeneration: agent.executionGeneration,
            spawnIncarnationId: agent.turnIncarnationId,
            exitCode: 0,
            signal: null,
            reason: "stopped",
          },
        }),
      );
      await first.db
        .update(taskEffects)
        .set({ state: "succeeded" })
        .where(eq(taskEffects.taskId, taskId));
    }

    async function drainStagedHead() {
      const job = createStagedForgeMailboxJob(second.db);
      const head = must((await job.claim(second.db, { limit: 1 }))[0], "staged head");
      await job.complete(
        head,
        await deferredPendingInputTargets.run(new Set(), () =>
          deferredPostCommitWork.run([], () => job.run(head)),
        ),
      );
    }

    for (const mode of [
      "editAuto",
      "editBrowser",
      "editSend",
      "editReplay",
      "editRetry",
      "editRace",
    ] as const)
      it.each(["github", "gitlab"] as const)(
        "protects early edit through " + mode + " on %s",
        (provider) => exerciseDrain(provider, mode),
      );

    for (const mode of [
      "scalarSend",
      "scalarEditBeforeClose",
      "scalarCorrection",
      "scalarCorrectionRefuse",
      "scalarCorrectionLeased",
      "scalarRefuse",
      "scalarExhaust",
    ] as const)
      it.each(["github", "gitlab"] as const)(
        "defers behind terminal Slack requeue " + mode + " on %s",
        (provider) => exerciseDrain(provider, mode),
      );

    async function exerciseDrain(
      provider: "github" | "gitlab",
      mode:
        | "scalarSend"
        | "scalarEditBeforeClose"
        | "scalarCorrection"
        | "scalarCorrectionRefuse"
        | "scalarCorrectionLeased"
        | "scalarRefuse"
        | "scalarExhaust"
        | "editDelete"
        | "editDeleteStart"
        | "editAuto"
        | "editBrowser"
        | "editSend"
        | "editReplay"
        | "editRetry"
        | "editRace"
        | "rebuild"
        | "maintainer"
        | "closeFirst"
        | "clearFirst"
        | "reply"
        | "deleteReply"
        | "deleteReplyParked"
        | "revokedGrant"
        | "replyBacklog"
        | "localBacklog"
        | "lateReply"
        | "lateUnsent"
        | "lateMismatch"
        | "uncertain"
        | "overlap"
        | "lease"
        | "ready"
        | "revoked"
        | "restart"
        | "send"
        | "refuse"
        | "assignment"
        | "started"
        | "dropped"
        | "snapshot"
        | "before"
        | "during"
        | "after",
      result?: "started" | "dropped" | "legacy",
    ) {
      vi.stubEnv("UNC_TASK_REPOSITORY_EXECUTION", "1");
      const row = await remote("a", "ra", "shared", provider);
      const replying =
        mode === "deleteReply" ||
        mode === "deleteReplyParked" ||
        mode === "revokedGrant" ||
        mode === "replyBacklog" ||
        mode === "localBacklog" ||
        mode === "lateReply" ||
        mode === "lateUnsent" ||
        mode === "lateMismatch" ||
        mode === "reply" ||
        mode === "uncertain" ||
        mode === "overlap" ||
        mode === "lease";
      const edited = mode.startsWith("edit");
      const sibling = replying || edited ? await remote("c", "rc", "shared", provider) : null;
      const dest = replying || edited ? await remote("b", "rb", "shared", provider) : null;
      const ids = edited ? ["a", "b", "c"] : replying ? ["a", "b"] : ["a"];
      if (provider === "github") await installApp(ids);
      else {
        vi.stubEnv("GITLAB_COM_OAUTH_CLIENT_ID", "fixture-client");
        vi.stubEnv("GITLAB_COM_OAUTH_CLIENT_SECRET", "fixture-secret");
        await first.db.insert(credentialAccounts).values({
          id: "gitlab-writer",
          userId,
          accountId: String(actor.id),
          providerId: "gitlab",
          forgeLogin: actor.login,
        });
        await installPat(row, ids);
        if (edited)
          await first.query(
            "update project_git_remotes set webhook_integration_id=a.webhook_integration_id,webhook_credential_witness=a.webhook_credential_witness from project_git_remotes a where a.id='ra' and project_git_remotes.id='rc'",
          );
      }
      const a = await activate(row, "comment.created", { reopen: true });
      const binding = dest ? await activate(dest, "comment.created", { reopen: true }) : a;
      const editorBinding =
        edited && sibling ? await activate(sibling, "comment.created", { reopen: true }) : null;
      const prefix = dest ? "@unc b implement " : "@unc implement ";
      const post = async (id: number, text: string, process = true, edit = false) => {
        const updated = "2026-10-20T10:01:00.000Z";
        const result =
          provider === "github"
            ? edit
              ? await (editorBinding && sibling ? signedDirect.bind(null, sibling) : signedNative)(
                  "edit-" + id,
                  {
                    ...comment(65, id, text),
                    action: "edited",
                    comment: { id, body: text, updated_at: updated, user: actor },
                    changes: { body: { from: prefix + "first" } },
                  },
                )
              : dest
                ? await signedDirect(row, "reply-" + id, comment(65, id, prefix + text))
                : await signedNative("drain-" + id, comment(65, id, prefix + text))
            : await signedDirect(
                edit && editorBinding && sibling ? sibling : row,
                (edit ? "edit-" : "") + String(id),
                {
                  object_kind: "note",
                  project: { id: 100, web_url: row.target.repoUrl },
                  user: { id: actor.id, username: actor.login },
                  issue: { iid: 65, title: "Issue" },
                  object_attributes: {
                    action: edit ? "update" : "create",
                    ...(edit ? { updated_at: updated } : {}),
                    noteable_type: "Issue",
                    author_id: actor.id,
                    id,
                    note: edit ? text : prefix + text,
                    created_at: revisionTime,
                  },
                },
                "Note Hook",
              );
        expect(result.status).toBe(200);
        if (process) await deferredPostCommitWork.run([], () => processPending());
      };
      const scheduler = await import("@/server/engine/scheduled-dispatch");
      const start =
        mode === "rebuild" || mode === "editReplay" || mode === "editRetry"
          ? vi.spyOn(scheduler, "spawnCoordinatorAndDeliverTask")
          : undefined;
      const early = async (id: number) => {
        await post(id, "first", false);
        const original = must(
          (await deliveries()).find((x) => !x.decision),
          "original",
        );
        await post(id, prefix + "edited winner", false, true);
        const change = must(
          (await deliveries()).find((x) => !x.decision && x.id !== original.id),
          "edit",
        );
        await settleDestinationCopy(change.id, first.db, "followup", "staged_awaiting_original");
        await deferredPostCommitWork.run([], () =>
          processStagedForgeDelivery(first.db, original.id),
        );
      };
      const holds = async (active: boolean) => {
        for (const target of [row, must(dest, "B"), must(sibling, "C")]) {
          expect(
            (await blockersFor(target)).some((x) => x.includes("pending Forge assignment")),
            target.target.projectId,
          ).toBe(active);
        }
      };
      const waiting = mode === "editDeleteStart" || mode === "editAuto" || mode === "editBrowser";
      if (waiting) vi.spyOn(routed, "startRoutedTask").mockResolvedValueOnce("waiting");
      if (edited && mode !== "editRace") await early(356);
      else await post(356, "owner");
      const task = await assertCreated(binding);
      if (edited && mode !== "editRace") {
        expect(task.content).toContain("edited winner");
        await holds(true);
        if (mode === "editDelete" || mode === "editDeleteStart") {
          const caller = createRemoteAutomation(first.db).deletion.procedures.project.createCaller(
            browserContext(),
          );
          await interruptHook(must(sibling, "editor hook"));
          const busy = await env.session("downstream");
          await busy.query("begin");
          try {
            if (waiting)
              await busy.query(
                "select pg_advisory_xact_lock(hashtextextended($1::text,$2::bigint))",
                [task.id, 0x43414e56],
              );
            else await busy.query("select id from tasks where id=$1 for no key update", [task.id]);
            expect(await caller.deleteForAccount({ accountId, id: "c" })).toMatchObject({
              status: "deleting",
            });
            expect(
              await env.readCommitted(
                "select manual_block from project_hook_cleanups where remote_id='rc' and deletion_request_id='c'",
              ),
            ).toMatchObject([{ manual_block: { generation: expect.any(String) as string } }]);
            if (waiting)
              expect(
                (await first.db.select().from(tasks).where(eq(tasks.id, task.id)))[0]
                  ?.autoStartRequestedAt,
              ).not.toBeNull();
            else expect(await first.db.$count(pendingAgentInputs)).toBe(1);
          } finally {
            await busy.query("rollback");
          }
          await first.query(
            "update hard_deletion_requests set retry_not_before=null,due_at=to_timestamp(1)",
          );
          expect(await caller.deleteForAccount({ accountId, id: "c" })).toMatchObject({
            status: "deleting",
          });
          expect(await first.db.$count(pendingAgentInputs)).toBe(0);
          const [remaining] = await first.db.select().from(tasks).where(eq(tasks.id, task.id));
          expect(remaining?.autoStartRequestedAt).toBeNull();
          if (!waiting)
            expect(remaining?.integrationProvenance?.forgeAssignment?.refused).toBe(true);
          return;
        }
        if (waiting) {
          await disconnect(must(editorBinding, "C").ref);
          if (mode === "editAuto")
            expect(await routed.startRoutedTask(second.db, task.id)).toBe("skipped");
          else
            await expect(
              taskOrchestrationRouter.createCaller(browserContext()).startTask({
                projectId: "b",
                taskId: task.id,
                runtimeId,
                adapterType: "claude",
                model: "sonnet",
                action: { kind: "start_task", ownerKind: "task", ownerId: null },
                commandId: randomUUID(),
              }),
            ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
          expect(await first.db.$count(agents)).toBe(0);
          expect(await first.db.$count(pendingAgentInputs)).toBe(0);
          await holds(false);
          return;
        }
      }
      const assignment = must((await first.db.select().from(pendingAgentInputs))[0], "assignment");
      const close = async () => {
        const [state] = await first.db.select().from(taskStates);
        await deferredPostCommitWork.run([], () =>
          runGuardedTerminalCommand(first.db, {
            taskId: task.id,
            commandId: randomUUID(),
            ingress: "browser",
            actionOwner: { ownerKind: "task", ownerId: null },
            proposal: {
              type: "close",
              fromPhase: state?.phase === "plan" ? "plan" : "execute",
              closure: { outcome: "success", cause: "user" },
            },
          }),
        );
      };
      const agentId = assignment.targetAgentId;
      if (replying && sibling && dest) {
        await first.db
          .update(agents)
          .set({ state: "idle", pid: 42, turnIncarnationId: randomUUID() })
          .where(eq(agents.id, agentId));
        await first.db
          .update(taskEffects)
          .set({ state: "succeeded" })
          .where(eq(taskEffects.taskId, task.id));
        await deferredPostCommitWork.run([], () =>
          dispatchPendingInputsForAgent(second.db, agentId, { throwOnDirectFailure: true }),
        );
        const guard = (await first.db.select().from(pendingAgentInputs))[0]?.dispatchGuard;
        if (guard?.kind !== "forge_assignment" || !guard.attempt)
          throw new Error("Missing assignment before reply");
        const attempt = guard.attempt;
        await first.db.transaction((tx) =>
          settleTransportReceipt(tx, { ...attempt, verdict: "started" }),
        );
        const agent = must(
          (await first.db.select().from(agents).where(eq(agents.id, agentId)))[0],
          "agent",
        );
        const session = buildMcpSession(
          {
            accountId,
            userId,
            projectId: task.projectId,
            membershipId: "forge-writer-member",
            taskId: task.id,
            taskNumber: task.number,
            taskTitle: task.title,
            workflowId: binding.workflowId,
            projectSlug: task.projectId,
            coordinatorRoleId: agent.roleId,
            workerRoleId: "",
            coordinator: agent,
          },
          "coordinator",
          { agent, runtimeId },
        );
        let handler:
          | ((
              input: { channel: string; text: string },
              extra: never,
            ) => Promise<ReturnType<typeof okJson>>)
          | undefined;
        const registrar: ToolRegistrar = {
          registerTool(name, _opts, fn) {
            if (name === "post_to_channel") handler = fn as never;
          },
        };
        registerChannelTools(
          registrar,
          first.db,
          session,
          () => Promise.resolve(okJson(null)),
          async (name, _input, fn, opts) =>
            okJson(
              (await withRuntimeMcpMutationFence(
                first.db,
                session,
                name,
                fn,
                opts,
              )) as import("@/lib/json-value").JsonValue,
            ),
        );
        const channel = must((await first.db.select().from(taskChannels))[0], "channel");
        const call = must(handler, "post");
        const args = { channel: channel.id, text: "Verified on release." };
        const extra = { requestId: randomUUID() } as never;
        const invoke = () => deferredPostCommitWork.run([], () => call(args, extra));
        const preflight = (db: AppDb, target: Remote["target"]) =>
          db.transaction(async (tx) => {
            await lockRemoteCoverage(tx, accountId);
            const settings = await lockRemoteSettings(tx, {
              accountId,
              projectId: target.projectId,
            });
            return removalBlockers(
              tx,
              settings,
              must(
                settings.rows.find((r) => r.id === target.remoteId),
                "attachment",
              ),
            );
          });
        if (mode === "overlap") {
          // A destination-only retained channel cannot post until a verified continuation binds it.
          await first.query("update task_channels set coordinates=coordinates-'sourceAuthority'");
          await expect(invoke()).rejects.toThrow();
          expect(await first.db.$count(integrationOutbox)).toBe(0);
          await post(357, "adopt");
          await post(358, "overlapping", false);
          const frozen = must(
            (await deliveries()).find((d) => !d.decision),
            "follow-up",
          );
          const keeper = await env.session("reply gate");
          const gate = await installTriggerGate(
            keeper,
            "integration_outbox",
            "INSERT",
            "new.op='post'",
          );
          await gate.close();
          const writing = invoke();
          const runs = [Promise.allSettled([writing.then((): void => undefined)])];
          try {
            expect(await env.waitUntilBlocked(first, { operation: writing })).toContain(keeper.pid);
            const writers = [first.pid];
            for (const target of [row.target, dest.target]) {
              const other = await env.session("remove " + target.projectId);
              const removing = preflight(other.db, target).then((): void => undefined);
              runs.push(Promise.allSettled([removing]));
              const blockers = await env.waitUntilBlocked(other, { operation: removing });
              expect(blockers.some((pid) => writers.includes(pid))).toBe(true);
              writers.push(other.pid);
            }
            const following = deferredPostCommitWork.run([], () =>
              processStagedForgeDelivery(second.db, frozen.id),
            );
            runs.push(Promise.allSettled([following]));
            expect(
              (await env.waitUntilBlocked(second, { operation: following })).length,
            ).toBeGreaterThan(0);
          } finally {
            await gate.open();
            const settled = (await Promise.all(runs)).flat();
            await gate.drop();
            expect(settled).toEqual(runs.map(() => ({ status: "fulfilled", value: undefined })));
          }
          await deferredPostCommitWork.run([], () => processPending());
          expect(await first.db.$count(taskInputMailbox)).toBe(2);
          expect(await first.db.$count(integrationOutbox)).toBe(1);
          return;
        }
        await invoke();
        const journal = async () =>
          must((await first.db.select().from(integrationOutbox))[0], "reply");
        const op = await journal();
        expect(
          await createIntegrationOutboxDispatchJob(first.db).claim(first.db, { limit: 2 }),
        ).toEqual([]);
        const job = createStagedForgeOutboxDispatchJob(first.db);
        const claimed = must((await job.claim(first.db, { limit: 1 }))[0], "claimed dispatch");
        const remove = () =>
          createRepositoryDeletion(second.db).remove({
            target: { kind: "project", accountId, projectId: "a" },
            actorUserId: userId,
            forceAbandonSlackCanvases: false,
            forceAbandonSlackTokens: false,
          });
        if (mode === "lateReply" || mode === "lateUnsent" || mode === "lateMismatch") {
          refusePost = mode === "lateUnsent";
          acknowledgePost = true;
          const paused = Promise.withResolvers<() => void>();
          pausePost = paused.resolve;
          const running = job.run(claimed);
          const ack = await Promise.race([
            paused.promise,
            running.then(() => {
              throw new Error("no POST");
            }),
          ]);
          pausePost = undefined;
          try {
            await second.query(
              "update integration_outbox set claim_expires_at=now()-interval '1 minute'",
            );
            expect(await remove()).toEqual({ status: "deleting" });
            const caller = createRemoteAutomation(
              first.db,
            ).deletion.procedures.account.createCaller(browserContext());
            expect(await caller.delete({ accountId })).toMatchObject({ status: "deleting" });
            if (mode === "lateMismatch")
              await second.query(
                "update integration_outbox set provider_checkpoint=jsonb_set(provider_checkpoint,'{opId}',to_jsonb('different'::text))",
              );
          } finally {
            const busy = await env.session("reply recipient");
            const inventory = await env.session("credential writer");
            await inventory.query("begin");
            await busy.query("begin");
            try {
              // This credential writer outlives settlement, including the
              // wait on the recipient. No retry timer can resolve it.
              const coverage = await inventory.query(
                "select id from account_integrations where account_id=$1 for update",
                [accountId],
              );
              await busy.query("select id from tasks where id=$1 for no key update", [task.id]);
              ack();
              expect(coverage.length).toBeGreaterThan(0);
              await Promise.race([
                env.waitUntilBlockedBy([first], busy),
                running.then(() => {
                  throw new Error("settlement dropped instead of waiting");
                }),
              ]);
            } finally {
              await busy.query("rollback");
              try {
                await job.complete(claimed, await running);
              } finally {
                await inventory.query("rollback");
              }
            }
          }
          if (mode === "lateMismatch") {
            expect(await journal()).toMatchObject({ status: "sending", providerMessageId: null });
            expect(await second.db.$count(forgeChannelComments)).toBe(0);
            expect(operations.filter((x) => x.op.type === "postComment")).toHaveLength(1);
            return;
          }
          expect(await journal()).toMatchObject(
            refusePost
              ? { status: "superseded", providerMessageId: null }
              : { status: "sent", providerMessageId: "851" },
          );
          expect(operations.filter((x) => x.op.type === "findCommentByMarker")).toHaveLength(0);
          return;
        }
        if (mode === "lease") {
          const pause = Promise.withResolvers<() => void>();
          pauseIdentity = pause.resolve;
          const running = job.run(claimed);
          const ack = await Promise.race([
            pause.promise,
            running.then(() => {
              throw new Error("identity did not dispatch");
            }),
          ]);
          pauseIdentity = undefined;
          expect(await journal()).toMatchObject({
            status: "sending",
            providerCheckpoint: { stage: "reply_preflight" },
          });
          await second.query(
            "update integration_outbox set claim_expires_at=now()-interval '1 minute',provider_dispatch_lease_until=null",
          );
          expect(
            await createIntegrationOutboxDispatchJob(second.db).claim(second.db, { limit: 1 }),
          ).toEqual([]);
          const retry = must((await job.claim(second.db, { limit: 1 }))[0], "reclaimed");
          ack();
          await job.complete(claimed, await running);
          expect(operations.some((x) => x.op.type === "postComment")).toBe(false);
          acknowledgePost = true;
          await job.complete(retry, await job.run(retry));
          expect(await journal()).toMatchObject({
            id: op.id,
            status: "sent",
            resendCount: 0,
            providerMessageId: "851",
          });
          expect(operations.filter((x) => x.op.type === "postComment")).toHaveLength(1);
          return;
        }
        await job.complete(claimed, await job.run(claimed));
        const lost = await journal();
        expect(lost, JSON.stringify(operations)).toMatchObject({
          status: "unconfirmed",
          resendCount: 0,
          providerCheckpoint: { opId: op.id, authorId: "81" },
        });
        await socketClosed;
        await reconnect();
        await deferredPostCommitWork.run([], () => call(args, extra));
        expect(await second.db.$count(integrationOutbox)).toBe(1);
        await first.query(
          "update integration_outbox set provider_checkpoint=jsonb_set(provider_checkpoint,'{reconcileAfter}','1'),reconcile_due_at=now()-interval '1 second',reconcile_retry_after=null",
        );
        expect(
          await createIntegrationOutboxReconcileJob(second.db, op.id).claim(second.db, {
            limit: 2,
          }),
        ).toEqual([]);
        const recovery = createStagedForgeOutboxReconcileJob(second.db, op.id);
        const check = async () => {
          const entry = must((await recovery.claim(second.db, { limit: 1 }))[0], "claimed marker");
          await recovery.complete(entry, await recovery.run(entry));
        };
        const admin = integrationOutboxRouter.createCaller(browserContext());
        const ref = { opId: op.id };
        const protectedActions = async () => {
          const rows = await admin.listForLoop({ loopId: binding.loopId });
          expect(rows).toMatchObject([
            { id: op.id, actions: { retry: false, resend: false, dismiss: false } },
          ]);
          for (const method of ["retry", "resend", "dismiss"] as const)
            await expect(admin[method](ref)).rejects.toThrow(/cannot be/);
        };
        const holds = async (held: boolean) => {
          await first.query("update integration_outbox set provider_dispatch_lease_until=null");
          expect(await first.db.$count(integrationOutbox, outboxBlocksSql())).toBe(held ? 1 : 0);
          for (const target of [row.target, dest.target, sibling.target]) {
            const reasons = await preflight(second.db, target);
            expect(
              reasons.some((reason) => reason.includes("forge send")),
              JSON.stringify(reasons),
            ).toBe(held && target !== sibling.target);
          }
        };
        for (const result of ["incomplete", "ambiguous", "wrong"] as const) {
          markerResult = result;
          await check();
          expect(await journal()).toMatchObject({
            status: "unconfirmed",
            reconcileDueAt: null,
            resendCount: 0,
          });
          await protectedActions();
          await holds(true);
          if (result !== "wrong") await admin.checkIfSent(ref);
        }
        if (mode === "revokedGrant") {
          const change = async (projectIds: string[]) => {
            const integration = must(
              (
                await first.db
                  .select()
                  .from(accountIntegrations)
                  .where(
                    eq(
                      accountIntegrations.provider,
                      provider === "github" ? "github_app" : "git_pat",
                    ),
                  )
              )[0],
              "original grant",
            );
            const { id, accessRevision, lifecycleRevision } = integration;
            if (provider === "github") {
              const { directoryRouter } = await import("@/server/trpc/routers/directory");
              return directoryRouter.createCaller(browserContext()).setIntegrationAccess({
                accountIntegrationId: id,
                accessRevision,
                mode: "selected_projects",
                projects: projectIds.map((projectId) => ({
                  projectId,
                  runtimeId: null,
                  workflowId: null,
                })),
              });
            }
            const { accountGitPatRouter } = await import("@/server/trpc/routers/account-git-pat");
            return accountGitPatRouter.createCaller(browserContext()).setAccess({
              accountId,
              integrationId: id,
              accessRevision,
              lifecycleRevision,
              access: { mode: "selected_projects", projectIds },
            });
          };
          await change(["b"]);
          await detachHook("ra");
          await detachHook("rb");
          await detachHook("rc");
          markerResult = "found";
          const frames = operations.length;
          expect(await remove()).toEqual({ status: "deleting" });
          const account = createRemoteAutomation(first.db).deletion.procedures.account.createCaller(
            browserContext(),
          );
          expect(await account.delete({ accountId })).toEqual({ status: "deleting" });
          await expect(change(["a", "b"])).rejects.toThrow();
          const restart = createRemoteAutomation(second.db);
          await first.query(
            "update integration_outbox set reconcile_retry_after=null,provider_dispatch_lease_until=null",
          );
          await first.query(
            "update hard_deletion_requests set retry_not_before=null,due_at=to_timestamp(1) where kind='account'",
          );
          await first.query("update integration_outbox set reconcile_due_at=to_timestamp(1)");
          expect(await restart.idle.hasRuntimeDueWork(second.db, runtimeId)).toBe(false);
          await first.query("update integration_outbox set reconcile_due_at=null");
          expect(await restart.idle.hasRuntimeDueWork(second.db, runtimeId)).toBe(false);
          const worker = restart.jobs.deletion;
          const item = must((await worker.claim(second.db, { limit: 1 }))[0], "account recovery");
          expect(item.row.id).toBe(accountId);
          await worker.complete(item, await worker.run(item));
          expect(await journal()).toMatchObject({
            status: "unconfirmed",
            reconcileDueAt: null,
            reconcileRetryAfter: expect.any(Date) as Date,
            resendCount: 0,
            providerCheckpoint: { opId: op.id },
          });
          expect(operations).toHaveLength(frames);
          expect(await first.db.$count(tasks, eq(tasks.id, task.id))).toBe(1);
          return;
        }
        if (mode === "replyBacklog" || mode === "localBacklog") {
          const local = mode === "localBacklog";
          await interruptHook(row);
          markerResult = "found";
          nextComment = 900;
          const source = await journal();
          for (let index = 0; index < (local ? 33 : 4); index++) {
            const id = randomUUID();
            await first.db.insert(integrationOutbox).values({
              ...source,
              id,
              idempotencyKey: id,
              quotaCapKey: null,
              status: local ? "pending" : "unconfirmed",
              providerCheckpoint: local
                ? null
                : {
                    ...must(replyCheckpoint(source), "checkpoint"),
                    opId: id,
                    marker: "<!-- unc:outbox:" + id + " -->",
                  },
              claimToken: null,
              claimExpiresAt: null,
              dueAt: local ? new Date(1) : null,
              reconcileRetryAfter: null,
              providerDispatchLeaseUntil: null,
            });
          }
          if (local)
            await first.query(
              "update integration_outbox set reconcile_retry_after=now()+interval '10 minutes' where status='unconfirmed'",
            );
          const notices = await import("@/server/engine/user-signals");
          using changed = vi.spyOn(notices, "publishProjectListChanged");
          const api = createRemoteAutomation(second.db);
          const project = api.deletion.procedures.project.createCaller({
            ...browserContext(),
            db: second.db,
          });
          const paused = Promise.withResolvers<() => void>();
          if (!local)
            pauseMarker = (ack) => {
              pauseMarker = undefined;
              paused.resolve(ack);
            };
          const deleting = project.deleteForAccount({ accountId, id: "a" });
          if (!local) {
            const ack = await Promise.race([
              paused.promise,
              deleting.then(() => {
                throw Error("Read did not start");
              }),
            ]);
            try {
              expect(changed).toHaveBeenCalledWith(second.db, accountId);
            } finally {
              ack();
            }
          }
          expect(await deleting).toEqual({ status: "deleting" });
          const count = () =>
            first.db.$count(
              integrationOutbox,
              eq(integrationOutbox.status, local ? "superseded" : "sent"),
            );
          expect(await count()).toBe(local ? 32 : 4);
          expect(await api.idle.hasRuntimeDueWork(second.db, runtimeId)).toBe(!local);
          const worker = createRemoteAutomation(first.db).jobs.deletion;
          const item = must((await worker.claim(first.db, { limit: 1 }))[0], "remaining work");
          await worker.complete(item, await worker.run(item));
          expect(await count()).toBe(local ? 33 : 5);
          expect(operations.filter((x) => x.op.type === "postComment")).toHaveLength(1);
          expect(
            await first.query(
              "select id from hard_deletion_requests where due_at>clock_timestamp() and id='a'",
            ),
          ).toHaveLength(1);
          return;
        }
        if (mode === "deleteReply" || mode === "deleteReplyParked") {
          const parked = mode === "deleteReplyParked";
          if (parked) await interruptHook(row);
          else
            await first.query(
              "update project_git_remotes set webhook_id=null,webhook_secret_ciphertext=null,webhook_installed_generation=null,webhook_credential_witness=null,webhook_integration_id=null,webhook_registrar_kind=null,webhook_callback_url=null where project_id='a'",
            );
          expect(await remove()).toEqual({ status: "deleting" });
          expect(await journal()).toMatchObject({
            status: "unconfirmed",
            reconcileRetryAfter: expect.any(Date) as Date,
          });
          const scope = { accountId, projectId: "a", requestId: "a" };
          const hooks = createRemoteAutomation(first.db).deletion.procedures.hooks.createCaller(
            browserContext(),
          );
          const manual = parked ? await hooks.deletionHookStatus(scope) : [];
          if (!parked)
            expect(
              await second.query(
                "select d.due_at=greatest(o.reconcile_retry_after,o.provider_dispatch_lease_until) and d.retry_not_before=d.due_at as backed_off from hard_deletion_requests d cross join integration_outbox o where d.id='a'",
              ),
            ).toEqual([{ backed_off: true }]);
          if (parked) {
            expect(manual).toMatchObject([
              { remoteId: "ra", block: { code: "cleanup_unconfirmed" } },
            ]);
            expect(
              await second.query(`select due_at=retry_not_before and due_at=greatest(o.reconcile_retry_after,o.provider_dispatch_lease_until) as first
            from hard_deletion_requests d cross join (select reconcile_retry_after, provider_dispatch_lease_until from integration_outbox) o where d.id='a'`),
            ).toEqual([{ first: true }]);
          }
          markerResult = "found";
          await first.query(
            "update integration_outbox set provider_dispatch_lease_until=null,reconcile_retry_after=null",
          );
          await first.query(
            "update hard_deletion_requests set retry_not_before=null,due_at=to_timestamp(1)",
          );
          const recoveryOwner = createRemoteAutomation(second.db);
          const runDeletion = async () => {
            const worker = recoveryOwner.jobs.deletion;
            const item = must((await worker.claim(second.db, { limit: 1 }))[0], "due deletion");
            await worker.complete(item, await worker.run(item));
            expect(
              await second.query("select blocked_reason from hard_deletion_requests where id='a'"),
            ).toEqual([{ blocked_reason: null }]);
          };
          await disconnectRuntime();
          expect(authorityForRuntime(runtimeId)).toBeNull();
          // No hosted target to wake: preserve normal read-failure backoff.
          await runDeletion();
          expect(await journal()).toMatchObject({
            status: "unconfirmed",
            reconcileRetryAfter: expect.any(Date) as Date,
          });
          await first.query(
            "update integration_outbox set provider_dispatch_lease_until=null,reconcile_retry_after=null",
          );
          await first.query(
            "update hard_deletion_requests set retry_not_before=null,due_at=to_timestamp(1)",
          );
          await first.query("update runtimes set status='idle' where id=$1", [runtimeId]);
          const frames = operations.length;
          // Even if the worker wins every due boundary, a recoverable read
          // remains available for the hosted poll to wake the sleeping sender.
          const incapable = await createTestRuntime(first.db, { accountId });
          await connectTestRuntime(first.db, incapable.runtimeId, { localReady: false });
          const waiting = await journal();
          await runDeletion();
          expect(await journal()).toEqual(waiting);
          expect(operations).toHaveLength(frames);
          expect(await recoveryOwner.idle.hasRuntimeDueWork(second.db, runtimeId)).toBe(true);
          expect(await recoveryOwner.idle.hasRuntimeDueWork(second.db, incapable.runtimeId)).toBe(
            false,
          );
          await reconnect();
          await recoveryOwner.reconnect(runtimeId);
          const paused = Promise.withResolvers<() => void>();
          pauseMarker = paused.resolve;
          const reading = runDeletion();
          const release = await Promise.race([
            paused.promise,
            reading.then(() => {
              throw new Error("Missing marker read");
            }),
          ]);
          pauseMarker = undefined;
          try {
            const preferred = await createTestRuntime(first.db, {
              accountId,
              id: "00000000000000000000000001",
            });
            await first.query(
              "update runtimes set capabilities=array['repository-bound-reads-v1'] where id=$1",
              [preferred.runtimeId],
            );
            await connectTestRuntime(first.db, preferred.runtimeId, { localReady: false });
            const clock = new Date();
            const choice = await first.db.execute<{ id: string }>(
              sql`select ${repositoryServingRuntimeSql(sql`${accountId}`, null, clock, "repository-bound-reads-v1")} id`,
            );
            expect(choice.rows[0]?.id).toBe(preferred.runtimeId);
            const demand = (id: string, quiet: boolean) =>
              first.db.transaction((tx) => replyDeletionDemand(tx, id, clock, quiet));
            expect(await demand(runtimeId, true)).toBe(true);
            expect(await demand(incapable.runtimeId, true)).toBe(false);
            expect(await demand(runtimeId, false)).toBe(false);
            expect(await recoveryOwner.idle.isRuntimeQuiet(first.db, runtimeId, clock)).toBe(false);
          } finally {
            release();
            await reading;
          }
          expect(await journal(), JSON.stringify(operations.slice(-2))).toMatchObject({
            status: "sent",
            providerMessageId: "851",
          });
          await first.query("update integration_outbox set provider_dispatch_lease_until=null");
          if (parked) {
            expect(await hooks.deletionHookStatus(scope)).toEqual(manual);
            expect(
              await second.query(
                "select due_at=retry_not_before and due_at>clock_timestamp()+interval '50 minutes' as parked from hard_deletion_requests where id='a'",
              ),
            ).toEqual([{ parked: true }]);
            const child = manual[0];
            if (!child?.block || !("cleanupId" in child))
              throw new Error("Missing parked generation");
            await hooks.acknowledgeDeletionHook({
              ...scope,
              kind: "cleanup",
              remoteId: "ra",
              cleanupId: child.cleanupId,
              generation: child.block.generation,
              evidence: "Verified manual removal",
            });
            expect(operations.some((x) => x.op.type === "deleteWebhook")).toBe(false);
          } else
            await first.query(
              "update hard_deletion_requests set retry_not_before=null,due_at=to_timestamp(1)",
            );
          expect(await remove()).toEqual({ status: "deleted" });
          expect(operations.filter((x) => x.op.type === "postComment")).toHaveLength(1);
          expect(await first.db.$count(tasks, eq(tasks.id, task.id))).toBe(1);
          return;
        }
        markerResult = "found";
        await close();
        await first.db
          .update(taskEffects)
          .set({ state: "succeeded" })
          .where(eq(taskEffects.taskId, task.id));
        await first.db
          .update(projects)
          .set({ taskDataRetentionDays: 7 })
          .where(eq(projects.id, task.projectId));
        await first.query(
          "update integration_outbox set reconcile_first_failed_at=now()-interval '25 hours'",
        );
        await armForTest(second.db, taskDataRetentionColumns, task.id);
        const retention = await claimRetention(second.db, taskDataRetentionColumns, task.id);
        const collect = () => runTaskDataRetention(second.db, retention, RETENTION_NOW);
        expect(
          await collect(),
          JSON.stringify(await first.db.select().from(pendingAgentInputs)),
        ).toEqual({ retryable: "integration_outbox_work_pending" });
        expect(await first.db.$count(tasks)).toBe(1);
        const parked = await journal();
        expect(parked.reconcileDueAt).toBeNull();
        await admin.checkIfSent(ref);
        const rearmed = await journal();
        expect(rearmed.reconcileFirstFailedAt).toBeNull();
        expect(rearmed.providerCheckpoint).toEqual(parked.providerCheckpoint);
        expect(rearmed.resendCount).toBe(parked.resendCount);
        if (mode === "uncertain") {
          await disconnect(binding.ref);
          const count = operations.length;
          await check();
          await protectedActions();
          await pruneIntegrationOutbox(first.db, { now: new Date(Date.now() + 90 * 86400000) });
          expect(await journal()).toMatchObject({
            status: "unconfirmed",
            resendCount: 0,
            providerCheckpoint: { opId: op.id, authorId: "81" },
          });
          await holds(true);
          expect(await collect()).toEqual({ retryable: "integration_outbox_work_pending" });
          expect(operations).toHaveLength(count);
          expect(operations.filter((x) => x.op.type === "postComment")).toHaveLength(1);
          return;
        }
        await first.query(
          `insert into git_push_requests(id,task_id,project_id,runtime_id,coordinator_agent_id,repo_url,git_provider,default_branch,branch,origin,timeout_seconds,deadline_at,completed_at,state,failure_cause,send_attempts)
          select 'missing-report',id,project_id,$2,$3,$4,$5,'main','work','ssh',60,now(),now(),'failed','runtime_no_report',1 from tasks where id=$1`,
          [task.id, runtimeId, agentId, dest.target.repoUrl, provider],
        );
        await first.query(
          "update git_push_requests set link_change_pending=true where id='missing-report'",
        );
        const publicationHeld = async () =>
          (await preflight(first.db, dest.target)).some((reason) =>
            reason.includes("pending task publication"),
          );
        await check();
        await holds(false);
        expect(await journal(), JSON.stringify(operations)).toMatchObject({
          status: "sent",
          providerMessageId: "851",
          resendCount: 0,
        });
        expect(await second.db.$count(forgeChannelComments)).toBe(1);
        expect(operations.filter((x) => x.op.type === "postComment")).toMatchObject([
          {
            op: {
              expectedRepositoryId: repoId,
              body: args.text + "\n\n<!-- unc:outbox:" + op.id + " -->",
            },
          },
        ]);
        expect(await collect()).toMatchObject({ retryable: "provider_receipt_work_pending" });
        // A reopenable subscription is an independent removal blocker.
        await first.db
          .update(taskSubscriptions)
          .set({ status: "closed", closedAt: now() })
          .where(eq(taskSubscriptions.taskId, task.id));
        expect(await publicationHeld()).toBe(true);
        expect(
          await settleGitPush(first.db, {
            pushId: "missing-report",
            runtimeId,
            authenticatedReport: { branch: "work", receiptReplay: true },
            outcome: { state: "succeeded", headSha: "a".repeat(40) },
          }),
        ).toMatchObject({ settled: true });
        expect(await publicationHeld()).toBe(false);
        expect(await collect()).toBeNull();
        expect(await first.db.$count(tasks)).toBe(0);
        return;
      }
      const incarnation = randomUUID();
      const dispatch = () =>
        deferredPostCommitWork.run([], () =>
          dispatchPendingInputsForAgent(second.db, agentId, { throwOnDirectFailure: true }),
        );
      const verdict = async (id: string, outcome: "started" | "dropped") => {
        const live = must(
          (
            await first.db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, id))
          )[0],
          "pending",
        );
        const guard = live.dispatchGuard;
        if (guard?.kind !== "integration_input" && guard?.kind !== "forge_assignment")
          throw new Error("transport guard missing");
        const attempt = must(guard.attempt, "attempt");
        expect(attempt.phase).toBe("possible_send");
        await first.db.transaction((tx) =>
          settleTransportReceipt(tx, { ...attempt, verdict: outcome }),
        );
      };
      if (start) {
        const opts = must(start.mock.calls[0], "routed first start")[1];
        start.mockRestore();
        await post(357, "first");
        await drainStagedHead();
        expect(await first.db.$count(pendingAgentInputs)).toBe(2);
        await first.db.delete(pendingAgentInputs).where(eq(pendingAgentInputs.id, assignment.id));
        if (mode === "editRetry") {
          const eligibility = await import("@/server/integrations/routing/eligibility");
          const prepare = eligibility.prepareRoutingWitness;
          const witness = vi
            .spyOn(eligibility, "prepareRoutingWitness")
            .mockImplementationOnce(prepare)
            .mockRejectedValueOnce(new Error("temporary edit permission outage"));
          try {
            await expect(
              deferredPostCommitWork.run([], () =>
                scheduler.spawnCoordinatorAndDeliverTask(first.db, opts),
              ),
            ).rejects.toThrow("temporary edit permission outage");
            await holds(true);
            expect(await first.db.$count(pendingAgentInputs)).toBe(1);
          } finally {
            witness.mockRestore();
          }
        }
        if (mode === "editReplay") {
          const grants = await first.db
            .delete(accountIntegrationProjects)
            .where(eq(accountIntegrationProjects.projectId, "c"))
            .returning();
          expect(grants.length).toBeGreaterThan(0);
          const replay = () =>
            deferredPostCommitWork.run([], () =>
              scheduler.spawnCoordinatorAndDeliverTask(first.db, opts),
            );
          await expect(replay()).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
          expect((await first.db.select().from(taskStates))[0]).toMatchObject({
            phase: "closed",
            outcome: "error",
          });
          expect(
            (await first.db.select().from(tasks))[0]?.integrationProvenance?.forgeAssignment
              ?.refused,
          ).toBe(true);
          await holds(false);
          await first.db.insert(accountIntegrationProjects).values(grants);
          await expect(replay()).rejects.toThrow();
          expect(await first.db.$count(pendingAgentInputs)).toBe(0);
          expect(inputFrames).toEqual([]);
          return;
        }
        await deferredPostCommitWork.run([], () =>
          scheduler.spawnCoordinatorAndDeliverTask(first.db, opts),
        );
        const rows = await first.db
          .select()
          .from(pendingAgentInputs)
          .orderBy(pendingAgentInputs.createdAt);
        expect(rows).toMatchObject([{ kind: "integration_delivery" }, { id: assignment.id }]);
        await first.db
          .update(agents)
          .set({ state: "idle", pid: 42, turnIncarnationId: incarnation })
          .where(eq(agents.id, agentId));
        await first.db
          .update(taskEffects)
          .set({ state: "succeeded" })
          .where(eq(taskEffects.taskId, task.id));
        await dispatch();
        expect(inputFrames).toEqual([expect.stringContaining("get your assignment")]);
        await verdict(assignment.id, "started");
        await dispatch();
        expect(inputFrames).toEqual([
          expect.stringContaining("get your assignment"),
          expect.stringContaining("first"),
        ]);
        await verdict(must(rows[0], "follow-up").id, "started");
        expect(await first.db.$count(pendingAgentInputs)).toBe(0);
        return;
      }
      const correction = mode === "closeFirst" || mode === "clearFirst";
      const race = mode === "before" || mode === "during" || mode === "after";
      const late = mode === "started" || mode === "dropped" || mode === "snapshot";
      if (
        mode === "send" ||
        mode === "maintainer" ||
        mode === "refuse" ||
        mode === "assignment" ||
        edited ||
        mode.startsWith("scalar") ||
        race ||
        late ||
        correction
      ) {
        await first.db
          .update(agents)
          .set({ state: "idle", pid: 42, turnIncarnationId: incarnation })
          .where(eq(agents.id, agentId));
        await first.db
          .update(taskEffects)
          .set({ state: "succeeded" })
          .where(eq(taskEffects.taskId, task.id));
        if (mode === "assignment" || mode === "editSend") {
          await disconnect(editorBinding?.ref ?? a.ref);
          await dispatch();
          expect(inputFrames).toHaveLength(0);
          if (edited) await holds(false);
          expect(await first.db.$count(pendingAgentInputs)).toBe(0);
          expect((await first.db.select().from(tasks))[0]).toMatchObject({
            initialAssignmentHandedOffAt: null,
            integrationProvenance: { forgeAssignment: { refused: true } },
          });
          expect((await first.db.select().from(taskStates))[0]?.phase).toBe("closed");
          return;
        }
        expect(await dispatch()).toBe("sent");
        expect(inputFrames).toHaveLength(1);
        if (late) {
          await close();
          const [current] = await first.db.select().from(pendingAgentInputs);
          const guard = current?.dispatchGuard;
          if (guard?.kind !== "forge_assignment" || !guard.attempt)
            throw new Error("Missing guarded assignment");
          const { executionGeneration, attemptId } = guard.attempt;
          const { handleRuntimeSignal } = await import("@/server/runtime/signals");
          const { activeAgentsSignal, TEST_STREAM_EPOCH } =
            await import("../helpers/runtime-signal");
          const authority = must(authorityForRuntime(runtimeId), "runtime");
          const connectionId = authority.connectionId;
          const context = () =>
            testSignalContext({
              runtimeId,
              sessionAuthority: authority,
              connectionId,
              signalId: randomUUID(),
              deferReceiptEffects: true,
            });
          const identity = {
            agentId: String(agentId),
            executionGeneration,
            spawnIncarnationId: incarnation,
          };
          await first.db
            .update(agents)
            .set({ turnIncarnationId: randomUUID() })
            .where(eq(agents.id, agentId));
          const snapshot = activeAgentsSignal(
            mode === "snapshot"
              ? [
                  {
                    ...identity,
                    state: "working",
                    pid: 42,
                    turnEpoch: 1,
                    deliveryDispositions: [{ id: attemptId, disposition: "dropped" }],
                  },
                ]
              : [],
            connectionId,
            { streamEpoch: TEST_STREAM_EPOCH, stateSequenceHighWater: 10 },
          );
          await handleRuntimeSignal(snapshot, context());
          if (mode !== "snapshot") {
            expect(await first.db.$count(pendingAgentInputs)).toBe(1);
            const signal = identifiedRuntimeSignal(
              mode === "started"
                ? {
                    ...identity,
                    type: "AgentStateChanged",
                    streamEpoch: TEST_STREAM_EPOCH,
                    stateSequence: 7,
                    turnEpoch: 1,
                    state: { newState: "working" },
                    startedDeliveryId: attemptId,
                  }
                : { ...identity, type: "InputDeliveryDropped", deliveryAttemptIds: [attemptId] },
            );
            const ctx = context();
            await handleRuntimeSignal(signal, ctx);
            await handleRuntimeSignal(signal, ctx);
          }
          expect(await first.db.$count(pendingAgentInputs)).toBe(0);
          expect(inputFrames).toHaveLength(1);
          const [settled] = await first.db.select().from(tasks);
          expect(!!settled?.initialAssignmentHandedOffAt).toBe(mode === "started");
          expect(!!settled?.integrationProvenance?.forgeAssignment?.refused).toBe(
            mode !== "started",
          );
          expect((await first.db.select().from(taskStates))[0]?.outcome).toBe("success");
          return;
        }
        await verdict(assignment.id, "started");
      } else
        await first.db.transaction((tx) =>
          terminallyRemovePendingInput(tx, {
            identity: pendingInputTerminalRemovalIdentity(assignment),
            reason: "consumed",
          }),
        );
      if (mode.startsWith("scalar")) {
        const { createSlackCoreHarness, slackCoreMessage, SLACK_CORE } =
          await import("../helpers/slack-core");
        const slack = await createSlackCoreHarness(first.db, {
          existing: {
            runtimeId,
            scaffold: {
              accountId,
              userId,
              projectId: "a",
              projectSlug: "a",
              workflowId: binding.workflowId,
              taskId: task.id,
              taskNumber: task.number,
              taskTitle: task.title,
              membershipId: "forge-writer-member",
              workerRoleId: "",
              coordinatorRoleId: "a-coordinator",
              coordinator: { id: agentId, wireName: "coordinator" },
            },
          },
        });
        try {
          await slack.publishSeed("mention", { afterClose: { mode: "reopen", ttlDays: 1 } });
          const sendSlack = async (event: ReturnType<typeof slackCoreMessage>) => {
            slack.seedRemoteMessage(event);
            await slack.receive(event);
            await deferredPostCommitWork.run([], () =>
              deferredPendingInputTargets.run(new Set(), () => slack.inboxPass()),
            );
          };
          vi.spyOn(routed, "startRoutedTask").mockResolvedValueOnce("waiting");
          await sendSlack(slackCoreMessage());
          // Seed an attached Slack thread on the assigned task with a real reopenable claim.
          const root = must((await slack.createdTasks())[0], await reportDeliveries());
          await first.db
            .update(taskChannels)
            .set({ taskId: task.id })
            .where(eq(taskChannels.taskId, root.id));
          await first.db
            .update(taskSubscriptions)
            .set({ taskId: task.id })
            .where(eq(taskSubscriptions.taskId, root.id));
          await sendSlack(
            slackCoreMessage({
              ts: "1800000001.000100",
              thread_ts: SLACK_CORE.rootTs,
              text: "<@UCOREBOT> Slack predecessor",
            }),
          );
          const pending = must(
            (await first.db.select().from(pendingAgentInputs))[0],
            await reportDeliveries(),
          );
          expect(pending.taskId).toBe(task.id);
          const editReply = async (previous: typeof pending) => {
            const { slackMessageChangedEvent } = await import("../helpers/slack");
            await sendSlack(
              slackMessageChangedEvent({
                channel: SLACK_CORE.channelId,
                messageTs: "1800000001.000100",
                threadTs: SLACK_CORE.rootTs,
                userId: SLACK_CORE.humanUserId,
                revisionTs: "1800000002.000100",
                text: "<@UCOREBOT> Edited Slack predecessor",
              }),
            );
            const [replacement] = await first.db.select().from(pendingAgentInputs);
            const editedReply = must(replacement, await reportDeliveries());
            expect(editedReply.id).not.toBe(previous.id);
            expect(editedReply.integrationDeliveryId).not.toBe(previous.integrationDeliveryId);
            return editedReply;
          };
          const owed = mode === "scalarEditBeforeClose" ? await editReply(pending) : pending;
          const slackId = must(owed.integrationDeliveryId, "Slack input");
          await close();
          await finishClose(task.id);
          expect(await first.db.$count(pendingAgentInputs)).toBe(0);
          expect(await first.db.$count(taskInputMailbox)).toBe(0);
          const lookup = async (id: string) =>
            must(
              (await deliveries()).find((x) => x.id === id),
              "delivery",
            );
          expect((await lookup(slackId)).status).toBe("pending");
          expect((await lookup(slackId)).inputRearmedAt).toBeInstanceOf(Date);
          const heldClaim = mode === "scalarCorrectionLeased";
          const refuseCorrection = mode === "scalarCorrectionRefuse" || heldClaim;
          const memberReopen = mode === "scalarCorrection" || refuseCorrection;
          if (memberReopen) {
            const { reopenCompletedTaskForAgent } = await import("@/server/engine/review");
            const [closed] = await first.db.select().from(agents).where(eq(agents.id, agentId));
            await deferredPendingInputTargets.run(new Set(), () =>
              deferredPostCommitWork.run([], () =>
                reopenCompletedTaskForAgent(first.db, task.id, must(closed, "closed agent"), {
                  source: "user",
                  userId,
                }),
              ),
            );
            await post(356, prefix + "owner correction", !heldClaim, true);
          } else await post(357, "first");
          const frozen = must(
            (await deliveries()).find((x) => x.id !== slackId && !x.decision),
            await reportDeliveries(),
          );
          const deferred = async () => {
            expect(await lookup(frozen.id), await reportDeliveries()).toMatchObject({
              status: "pending",
              retryAttempts: 0,
              failureOwnerTaskId: task.id,
            });
            expect((await lookup(frozen.id)).routingTrace.at(-1)).toEqual({
              step: "deferred",
              reason: "scalar_predecessor",
            });
            expect(await first.db.$count(taskInputMailbox)).toBe(0);
          };
          const ready = async () => {
            await first.db
              .update(agents)
              .set({ state: "idle", pid: 42, turnIncarnationId: randomUUID() })
              .where(eq(agents.id, agentId));
            await first.db
              .update(taskEffects)
              .set({ state: "succeeded" })
              .where(eq(taskEffects.taskId, task.id));
          };
          const runHeldClaim = async () => {
            const { createStagedForgeDeliveryJob } =
              await import("@/server/integrations/routing/processor");
            const job = createStagedForgeDeliveryJob(second.db);
            const claim = must((await job.claim(second.db, { limit: 1 }))[0], "leased correction");
            expect(claim.id).toBe(frozen.id);
            const outcome = await deferredPostCommitWork.run([], () => job.run(claim));
            expect(outcome).toMatchObject({ preserveRetry: true });
            return async () => {
              expect((await lookup(frozen.id)).claimToken).toBe(claim.claimToken);
              await job.complete(claim, outcome);
              expect(await lookup(frozen.id)).toMatchObject({
                status: "pending",
                claimToken: null,
                retryAttempts: 0,
              });
            };
          };
          const completeClaim = heldClaim ? await runHeldClaim() : undefined;
          await deferred();
          expect(
            (await first.db.select().from(taskStates).where(eq(taskStates.taskId, task.id)))[0]
              ?.phase,
          ).toBe(memberReopen ? "execute" : "closed");
          if (mode === "scalarExhaust") {
            await first.db
              .update(integrationInboxDeliveries)
              .set({
                retryGaveUpAt: now(),
                dueAt: null,
                retryAttempts: 10,
                retryLastError: "deferred:runtime_offline",
                retryFirstFailedAt: now(),
              })
              .where(eq(integrationInboxDeliveries.id, slackId));
            await (
              await import("@/server/integrations/routing/processor")
            ).settleExhaustedRoutingDeliveries(first.db);
          } else {
            if (mode === "scalarRefuse" || refuseCorrection)
              await first.db
                .delete(accountIntegrationProjects)
                .where(eq(accountIntegrationProjects.accountIntegrationId, slack.installation.id));
            await deferredPostCommitWork.run([], () =>
              deferredPendingInputTargets.run(new Set(), () =>
                processIntegrationDelivery(first.db, slackId),
              ),
            );
          }
          if (
            mode === "scalarSend" ||
            mode === "scalarEditBeforeClose" ||
            mode === "scalarCorrection"
          ) {
            const next = must(
              (await first.db.select().from(pendingAgentInputs))[0],
              await reportDeliveries(),
            );
            expect(next.integrationDeliveryId).toBe(slackId);
            expect((await lookup(slackId)).inputRearmedAt).toBeNull();
            expect(next.dispatchGuard).toMatchObject({ scalarRequeue: true });
            const retryForge = async () => {
              await first.db
                .update(integrationInboxDeliveries)
                .set({ dueAt: now() })
                .where(eq(integrationInboxDeliveries.id, frozen.id));
              await processStagedForgeDelivery(second.db, frozen.id);
              await deferred();
            };
            await retryForge();
            let editedReply = next;
            if (mode === "scalarSend") {
              editedReply = await editReply(next);
              expect(editedReply.dispatchGuard).toMatchObject({ scalarRequeue: true });
              await retryForge();
            }
            await ready();
            await dispatch();
            expect(inputFrames[1]).toContain(
              memberReopen ? "Slack predecessor" : "Edited Slack predecessor",
            );
            await verdict(editedReply.id, "started");
          } else
            expect(await lookup(slackId), await reportDeliveries()).toMatchObject({
              status: "settled",
              decision: "refused",
            });
          await completeClaim?.();
          await deferredPostCommitWork.run([], () =>
            processStagedForgeDelivery(second.db, frozen.id),
          );
          expect(await lookup(frozen.id), await reportDeliveries()).toMatchObject({
            status: "settled",
            decision: "followup",
            taskId: task.id,
          });
          expect(await first.db.$count(taskInputMailbox)).toBe(1);
          if (memberReopen) {
            if (refuseCorrection) await ready();
            await drainStagedHead();
            const [appended] = await first.db.select().from(pendingAgentInputs);
            expect(appended?.integrationDeliveryId).toBe(frozen.id);
            await dispatch();
            await verdict(must(appended, "correction input").id, "started");
            expect(inputFrames).toHaveLength(mode === "scalarCorrection" ? 3 : 2);
            expect(inputFrames.at(-1)).toContain("owner correction");
            expect(await first.db.$count(pendingAgentInputs)).toBe(0);
          }
        } finally {
          slack.dispose();
        }
        return;
      }
      if (mode === "editRace" && editorBinding && sibling && dest) {
        await early(357);
        await drainStagedHead();
        expect((await first.db.select().from(pendingAgentInputs))[0]?.payload).toContain(
          "edited winner",
        );
        await disconnect(editorBinding.ref);
        const { pendingRemoteDependencies } = await import("@/server/git/remote-lifecycle");
        const held = () =>
          second.db.transaction(async (tx) => {
            await lockRemoteCoverage(tx, accountId);
            return pendingRemoteDependencies(tx, accountId, ["c"], () => Promise.resolve(false));
          });
        expect(await held()).toBe(true);
        const keeper = await env.session("closing mail");
        const gate = await installTriggerGate(
          keeper,
          "task_input_mailbox",
          "UPDATE",
          "old.drained_at is not null and new.drained_at is null",
        );
        await gate.close();
        const closing = close();
        try {
          expect(await env.waitUntilBlocked(first, { operation: closing })).toContain(keeper.pid);
          const reads = instrumentPostgresPool(second.db.$client);
          try {
            reads.start();
            expect(await held()).toBe(true);
            reads.stop();
            const mailReads = reads.queries.filter((q) => q.sql.includes("task_input_mailbox"));
            expect(mailReads).toHaveLength(1);
            expect(mailReads[0]?.sql).toContain("pending_agent_inputs");
          } finally {
            reads.restore();
          }
        } finally {
          await gate.open();
          await closing;
          await gate.drop();
        }
        await finishClose(task.id);
        for (const target of [row, dest, sibling])
          expect(await blockersFor(target)).toContainEqual(
            expect.stringContaining("queued Forge mailbox"),
          );
        const admin = settingsCaller();
        const { version } = await admin.get({ accountId, projectId: "c" });
        await expect(admin.remove({ ...editorBinding.ref, version })).rejects.toThrow(
          "queued Forge mailbox",
        );
        const mail = must((await first.db.select().from(taskInputMailbox))[0], "restored");
        await processStagedForgeDelivery(second.db, mail.deliveryId);
        expect(await held()).toBe(false);
        await removeUnhooked(sibling);
        return;
      }
      if (race) {
        const authority = must(authorityForRuntime(runtimeId), "runtime");
        const { activeAgentsSignal } = await import("../helpers/runtime-signal");
        const { installActiveAgentsSnapshot } = await import("@/server/runtime/state-stream-order");
        expect(
          await first.db.transaction((tx) =>
            installActiveAgentsSnapshot(
              tx,
              authority,
              activeAgentsSignal([], authority.connectionId),
            ),
          ),
        ).toBe(true);
        const id = randomUUID(),
          deliveryId = randomUUID();
        await first.db.insert(pendingAgentInputs).values({
          id,
          taskId: task.id,
          targetAgentId: agentId,
          payload: "Slack predecessor",
          kind: "integration_delivery",
          notificationId: "integration:" + deliveryId,
          integrationDeliveryId: deliveryId,
          dispatchGuard: { kind: "integration_input", staged: false, slotId: null, deliveryId },
        });
        await dispatch();
        const guard = (
          await first.db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, id))
        )[0]?.dispatchGuard;
        if (guard?.kind !== "integration_input" || !guard.attempt)
          throw new Error("Missing Slack claim");
        const prior = guard.attempt;
        const { unclaimPendingInputsForIncarnation } =
          await import("@/server/engine/pending-input-outbox");
        await first.db
          .update(agents)
          .set({ turnIncarnationId: randomUUID() })
          .where(eq(agents.id, agentId));
        expect(await unclaimPendingInputsForIncarnation(first.db, agentId, incarnation)).toBe(1);
        const { handleRuntimeSignal } = await import("@/server/runtime/signals");
        if (result === "legacy")
          await first.db
            .update(pendingAgentInputs)
            .set({ dispatchGuard: null })
            .where(eq(pendingAgentInputs.id, id));
        const receipt = async () => {
          const authority = must(authorityForRuntime(runtimeId), "runtime");
          await handleRuntimeSignal(
            identifiedRuntimeSignal(
              result === "started"
                ? {
                    type: "AgentStateChanged",
                    agentId: String(agentId),
                    executionGeneration: prior.executionGeneration,
                    spawnIncarnationId: prior.incarnation,
                    stateSequence: 1,
                    streamEpoch: (await import("../helpers/runtime-signal")).TEST_STREAM_EPOCH,
                    turnEpoch: 1,
                    state: { newState: "working" },
                    startedDeliveryId: prior.attemptId,
                  }
                : {
                    type: "InputDeliveryDropped",
                    agentId: String(agentId),
                    executionGeneration: prior.executionGeneration,
                    spawnIncarnationId: prior.incarnation,
                    deliveryAttemptIds: [prior.attemptId],
                  },
            ),
            testSignalContext({
              runtimeId,
              sessionAuthority: authority,
              connectionId: authority.connectionId,
              signalId: randomUUID(),
              deferReceiptEffects: true,
            }),
          );
        };
        await post(357, "first", result !== "started");
        const frozen = must(
          (await deliveries()).find((d) => d.decision !== "created"),
          "frozen",
        );
        expect(frozen, await reportDeliveries()).toMatchObject({
          status: "pending",
          retryAttempts: 0,
        });
        if (mode === "before") await receipt();
        await dispatchPendingInputsForAgent(second.db, agentId, {
          onClaimCommitted: mode === "during" ? receipt : undefined,
        });
        if (mode === "after") {
          await receipt();
          expect(await first.db.$count(pendingAgentInputs)).toBe(1);
          if (result === "legacy") {
            const pending = must((await first.db.select().from(pendingAgentInputs))[0], "scalar");
            const { consumeDeliveredInput } = await import("@/server/engine/pending-input-outbox");
            expect(
              await consumeDeliveredInput(first.db, {
                agentId,
                executionGeneration: prior.executionGeneration,
                deliveryAttemptId: must(pending.deliveryAttemptId, "delivery"),
                spawnIncarnationId: must(pending.sentSpawnIncarnationId, "incarnation"),
              }),
            ).toBe(true);
          } else await verdict(id, "started");
        }
        expect(inputFrames.filter((x) => x === "Slack predecessor")).toHaveLength(
          mode === "after" ? 2 : 1,
        );
        expect(await first.db.$count(pendingAgentInputs)).toBe(0);
        await deferredPostCommitWork.run([], () =>
          processStagedForgeDelivery(second.db, frozen.id),
        );
        await deferredPostCommitWork.run([], () =>
          processStagedForgeDelivery(second.db, frozen.id),
        );
        expect(
          await first.db.select().from(taskInputMailbox),
          await reportDeliveries(),
        ).toMatchObject([{ deliveryId: frozen.id }]);
        return;
      }
      await post(357, "first");
      if (mode === "maintainer") {
        await drainStagedHead();
        await dispatch();
        expect(inputFrames[1]).toContain("first");
        await verdict(
          must((await first.db.select().from(pendingAgentInputs))[0], "original").id,
          "started",
        );
        const editor = { id: 78, login: "maintainer", type: "User" };
        await first.db
          .insert(users)
          .values({ id: editor.login, name: "Maintainer", email: "maintainer@example.test" });
        await first.db.insert(members).values({
          id: "maintainer-member",
          organizationId: accountId,
          userId: editor.login,
          role: "member",
          createdAt: now(),
        });
        await first.db.insert(credentialAccounts).values({
          id: "maintainer-linked",
          userId: editor.login,
          accountId: String(editor.id),
          providerId: "github",
          forgeLogin: editor.login,
        });
        const deleted = await signedNative("maintainer-delete", {
          ...comment(65, 357, prefix + "first"),
          action: "deleted",
          sender: editor,
          comment: {
            id: 357,
            body: prefix + "first",
            user: actor,
            updated_at: "2026-10-20T10:01:00.000Z",
          },
        });
        expect(deleted.status).toBe(200);
        await deferredPostCommitWork.run([], () => processPending());
        expect(
          (await first.db.select().from(taskInputMailbox).orderBy(taskInputMailbox.sequence))[1],
          await reportDeliveries(),
        ).toMatchObject({ sender: { userId: editor.login } });
        const before = operations.length;
        await drainStagedHead();
        const reads = operations
          .slice(before)
          .filter(({ op }) => op.type === "getCollaboratorPermission");
        expect(
          reads
            .map(({ op }) => (op.type === "getCollaboratorPermission" ? op.userId : null))
            .sort(),
        ).toEqual(["77", "78"]);
        await dispatch();
        expect(inputFrames[2]).toMatch(/delet/i);
        await verdict(
          must((await first.db.select().from(pendingAgentInputs))[0], "correction").id,
          "started",
        );
        expect(await first.db.$count(pendingAgentInputs)).toBe(0);
        return;
      }
      if (correction) {
        const job = createStagedForgeMailboxJob(second.db);
        const head = must((await job.claim(second.db, { limit: 1 }))[0], "original");
        await job.complete(
          head,
          await deferredPendingInputTargets.run(new Set(), () =>
            deferredPostCommitWork.run([], () => job.run(head)),
          ),
        );
        const { sweepLostPendingInputDeliveries } =
          await import("@/server/engine/pending-input-outbox");
        const stop = new AbortController();
        await dispatchPendingInputsForAgent(second.db, agentId, {
          signal: stop.signal,
          onClaimCommitted: async () => {
            await post(357, "second", true, true);
            expect(await first.db.$count(taskInputMailbox), await reportDeliveries()).toBe(2);
            if (mode === "closeFirst") await close();
            await sweepLostPendingInputDeliveries(first.db, {
              runtimeId,
              now: new Date(Date.now() + 120000),
            });
            if (mode === "clearFirst") await close();
            stop.abort();
          },
        });
        expect(inputFrames).toHaveLength(1);
        expect(await first.db.$count(pendingAgentInputs)).toBe(0);
      } else await post(358, "second");
      const rows = () =>
        first.db.select().from(taskInputMailbox).orderBy(taskInputMailbox.sequence);
      const entries = await rows();
      expect(entries, await reportDeliveries()).toHaveLength(2);
      expect(entries[0]?.presentation?.obligation?.claim).toBeDefined();
      expect(await createIntegrationMailboxJob(first.db).claim(first.db, { limit: 2 })).toEqual([]);
      if (mode === "restart" || correction) {
        if (!correction) {
          const keeper = await env.session("local close gate");
          const gate = await installTriggerGate(
            keeper,
            "task_states",
            "UPDATE",
            "new.phase='closed' AND old.phase<>'closed'",
          );
          await gate.close();
          const closing = close();
          let removing: Promise<string[]> | undefined;
          try {
            expect(await env.waitUntilBlocked(first, { operation: closing })).toContain(keeper.pid);
            removing = second.db.transaction(async (tx) => {
              await lockRemoteCoverage(tx, accountId);
              const settings = await lockRemoteSettings(tx, a.ref);
              return removalBlockers(
                tx,
                settings,
                must(
                  settings.rows.find((r) => r.id === row.target.remoteId),
                  "closing attachment",
                ),
              );
            });
            expect(await env.waitUntilBlocked(second, { operation: removing })).toContain(
              first.pid,
            );
          } finally {
            await gate.open();
            try {
              await Promise.all([closing, removing]);
            } finally {
              await gate.drop();
            }
          }
          expect(await removing).toContainEqual(expect.stringContaining("queued Forge mailbox"));
        }
        await finishClose(task.id);
        expect((await rows()).map((x) => x.id)).toEqual(entries.map((x) => x.id));
      }
      if (mode === "revoked") await disconnect(a.ref);
      for (const entry of entries) {
        if (mode === "restart" || correction)
          await deferredPostCommitWork.run([], () =>
            processStagedForgeDelivery(second.db, entry.deliveryId),
          );
        const job = createStagedForgeMailboxJob(second.db);
        const claimed = await job.claim(second.db, { limit: 2 });
        expect(claimed, await reportDeliveries()).toMatchObject([{ id: entry.id }]);
        const head = must(claimed[0], "head");
        const result = await deferredPendingInputTargets.run(new Set(), () =>
          deferredPostCommitWork.run([], () => job.run(head)),
        );
        await job.complete(head, result);
      }
      const pending = await first.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.kind, "integration_delivery"))
        .orderBy(pendingAgentInputs.createdAt);
      expect(pending, await reportDeliveries()).toHaveLength(mode === "revoked" ? 0 : 2);
      if (mode !== "revoked") {
        expect(pending[0]?.payload).toContain("first");
        expect(pending[1]?.payload).toContain("second");
        if (correction) {
          expect((await first.db.select().from(taskStates))[0]?.cycle).toBe(2);
          const [current] = await first.db
            .update(agents)
            .set({ state: "idle", pid: 42, turnIncarnationId: randomUUID() })
            .where(eq(agents.taskId, task.id))
            .returning();
          await first.db
            .update(taskEffects)
            .set({ state: "succeeded" })
            .where(eq(taskEffects.taskId, task.id));
          for (const input of pending) {
            await deferredPostCommitWork.run([], () =>
              dispatchPendingInputsForAgent(second.db, must(current, "reopened").id, {
                throwOnDirectFailure: true,
              }),
            );
            await verdict(input.id, "started");
          }
          expect(inputFrames.slice(1)).toEqual([
            expect.stringContaining("first"),
            expect.stringContaining("second"),
          ]);
        }
        if (mode === "refuse") {
          await disconnect(a.ref);
          await dispatch();
          expect(inputFrames).toHaveLength(1);
          expect(await first.db.$count(pendingAgentInputs)).toBe(0);
        }
        if (mode === "send") {
          const { sweepLostPendingInputDeliveries } =
            await import("@/server/engine/pending-input-outbox");
          const expire = () =>
            sweepLostPendingInputDeliveries(first.db, {
              runtimeId,
              now: new Date(Date.now() + 120_000),
            });
          const abort = new AbortController();
          let expired = false;
          await dispatchPendingInputsForAgent(second.db, agentId, {
            signal: abort.signal,
            onClaimCommitted: async ({ row }) => {
              expect(row.dispatchGuard).toMatchObject({ attempt: { phase: "pre_frame" } });
              const other = await createTestRuntime(first.db, { accountId });
              const [target] = await first.db
                .insert(agents)
                .values({
                  taskId: task.id,
                  runtimeId: other.runtimeId,
                  roleId: "a-coordinator",
                  state: "unknown",
                  agentConfig: { type: "claude", model: "sonnet" },
                  worktreePath: "",
                  branchName: "other",
                  wireName: "other",
                })
                .returning();
              const otherId = must(target, "other runtime agent").id;
              await first.query(
                `insert into pending_agent_inputs
                (id,task_id,target_agent_id,payload,kind,dispatch_claimed_at,delivery_attempt_id,sent_spawn_incarnation_id)
                select 'foreign-'||n,$1,$2,'other','integration_delivery',now(),'foreign-'||n,'other'
                from generate_series(1,1024) n`,
                [task.id, otherId],
              );
              const recorder = instrumentPostgresPool(first.db.$client, {
                captureParameters: (q) => q.includes("pre_frame") && /join lateral/i.test(q),
              });
              try {
                recorder.start();
                await expire();
                recorder.stop();
                const read = must(
                  recorder.queries.find(
                    (q) => q.sql.includes("pre_frame") && /join lateral/i.test(q.sql),
                  ),
                  "frame recovery",
                );
                const [result] = await first.query<ExplainRow>(
                  "explain (analyze,format json) " + read.sql,
                  read.parameters,
                );
                const root = must(result?.["QUERY PLAN"][0], "frame plan").Plan;
                expect(read.rowCount).toBe(1);
                expect(nodes(root).some((n) => n["Index Cond"]?.includes("target_agent_id"))).toBe(
                  true,
                );
                expect(
                  nodes(root).some(
                    (n) =>
                      n["Relation Name"] === "pending_agent_inputs" &&
                      n["Node Type"] === "Seq Scan",
                  ),
                ).toBe(false);
              } finally {
                recorder.restore();
                await first.db.delete(agents).where(eq(agents.id, otherId));
              }
              expired = true;
              abort.abort();
            },
          });
          expect(expired).toBe(true);
          expect(inputFrames).toHaveLength(1);
          await dispatch();
          await expire();
          expect(inputFrames).toHaveLength(2);
          expect(inputFrames[1]).toContain("first");
          await verdict(must(pending[0], "first").id, "started");
          await dispatch();
          expect(inputFrames[2]).toContain("second");
          await verdict(must(pending[1], "second").id, "dropped");
          expect(await first.db.$count(pendingAgentInputs)).toBe(0);
        }
      }
      expect(await createStagedForgeMailboxJob(second.db).claim(second.db, { limit: 2 })).toEqual(
        [],
      );
    }

    it("does not reopen, wake, or replace a staged owner without canonical closure evidence", async () => {
      const row = await remote("a", "ra", "shared");
      await installApp(["a"]);
      const a = await activate(row, "comment.created", { reopen: true });
      expect(
        (await signedNative("reopen-owner", comment(65, 356, "@unc implement owner"))).status,
      ).toBe(200);
      await processPending();
      const task = await assertCreated(a);
      await installLegacyTaskStatusPreset(first.db, task.id, "completed");
      const reopenedClaims = await first.db
        .update(taskSubscriptions)
        .set({
          status: "reopenable",
          closedAt: now(),
          expiresAt: new Date(Date.now() + 60 * 60_000),
        })
        .where(
          and(eq(taskSubscriptions.taskId, task.id), eq(taskSubscriptions.purpose, "continuation")),
        )
        .returning();
      expect(reopenedClaims.length).toBeGreaterThan(0);
      const [closed] = await first.db
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, task.id));
      expect(closed?.phase).toBe("closed");
      const effects = await first.db.select().from(taskEffects);
      const before = runtimeCommands.length;
      expect(
        (await signedNative("do-not-reopen", comment(65, 357, "@unc implement again"))).status,
      ).toBe(200);
      await processPending();
      expect((await deliveries()).filter((row) => row.decision !== "created")).toMatchObject([
        { status: "settled", reason: "owner_unauthorized" },
      ]);
      expect(
        await first.db.select().from(taskStates).where(eq(taskStates.taskId, task.id)),
      ).toEqual([closed]);
      expect(await first.db.select().from(tasks)).toMatchObject([
        { id: task.id, autoStartRequestedAt: task.autoStartRequestedAt },
      ]);
      expect(await first.db.select().from(taskInputMailbox)).toEqual([]);
      expect(await first.db.select().from(taskEffects)).toEqual(effects);
      expect(runtimeCommands.slice(before).every((type) => type === "ProviderOp")).toBe(true);
      expect(await aliases()).toMatchObject([{ taskId: task.id }]);
    });

    function settingsCaller() {
      const createdAt = now();
      return projectRemotesRouter.createCaller({
        db: first.db,
        session: {
          session: {
            id: "settings",
            userId,
            expiresAt: new Date(createdAt.getTime() + 86400000),
            token: "test",
            createdAt,
            updatedAt: createdAt,
            activeOrganizationId: accountId,
          },
          user: {
            id: userId,
            name: userId,
            email: "forge-writer@example.test",
            emailVerified: true,
            image: null,
            createdAt,
            updatedAt: createdAt,
          },
        },
      });
    }

    async function saveBranch({ projectId, remoteId }: Remote["target"], defaultBranch: string) {
      const admin = settingsCaller();
      const { version } = await admin.get({ accountId, projectId });
      await admin.updateBranch({ accountId, projectId, remoteId, version, defaultBranch });
      expect(
        operations.some(
          ({ op }) =>
            op.type === "checkBranch" &&
            op.branch === defaultBranch &&
            op.expectedRepositoryId === repoId,
        ),
      ).toBe(true);
      const { anchor } = await requireRemoteSelection(first.db, { accountId, projectId, remoteId });
      expect(anchor.defaultBranch).toBe(defaultBranch);
    }

    it.each(["receipt", "inbox"] as const)(
      "keeps a signed PR's frozen destination and base across verified branch saves after %s binding",
      async (boundary) => {
        const ra = await remote("a", "ra", "shared");
        const rb = await remote("b", "rb", "shared");
        await installApp(["a", "b"]);
        const source = await activate(ra, "pr.updated");
        const destination = await activate(rb, "pr.updated");
        await first.db.transaction(async (tx) => {
          await lockRemoteCoverage(tx, accountId);
          await setForgeRepositoryDefaultProject(
            tx,
            source.connection,
            { origin, id: repoId },
            "b",
          );
        });
        const id = "pr-branch";
        const payload = pullRequest();
        const send = () => signedDirect(source, id, payload, "pull_request");
        if (boundary === "receipt") {
          await failAfterInboxInsert(async () => {
            expect((await send()).status).toBe(500);
          });
          expect(await deliveries()).toEqual([]);
        } else {
          expect((await send()).status).toBe(200);
          expect(await deliveries()).toMatchObject([{ status: "pending", createProjectId: "b" }]);
        }
        await saveBranch(source.target, "next-a");
        await saveBranch(destination.target, "next-b");
        if (boundary === "receipt") await recover(id);
        const attempt = must((await deliveries())[0], "admitted PR");
        const [inbox] = await first.db
          .select()
          .from(integrationInbox)
          .where(eq(integrationInbox.id, attempt.inboxId));
        const frozen = forgeRoutingEvidenceSchema.parse(inbox?.accessTarget.frozen);
        expect(frozen.authority.anchor.defaultBranch).toBe("trunk-a");
        expect(
          frozen.routing.destinations.find((d) => d.anchor.projectId === "b")?.anchor.defaultBranch,
        ).toBe("trunk-b");
        await processPending();
        const task = await assertCreated(destination);
        expect(task).toMatchObject({
          baseBranch,
          codeTarget: { branch: headBranch, baseBranch, initialHeadSha: headSha },
        });
        expect(await (await send()).json()).toEqual({ status: "duplicate" });
        await processPending();
        expect(await deliveries()).toMatchObject([{ decision: "created", taskId: task.id }]);
        expect(await first.db.$count(tasks)).toBe(1);
        expect(await first.db.$count(taskInputMailbox)).toBe(0);
      },
    );

    it("keeps a pinned PAT comment on its task across verified branch saves and replay", async () => {
      const { b, taskId, revisionId } = await preparePinnedPrOwner("comment.created", headSha);
      const payload = prComment(700, "@unc implement this follow-up");
      const send = () => signedDirect(b, "pinned-comment", payload);
      expect((await send()).status).toBe(200);
      await saveBranch(b.target, "next-b");
      await processPending();
      await assertPinnedPrFollowUp(taskId, revisionId, "this follow-up");
      expect(await (await send()).json()).toEqual({ status: "duplicate" });
      await processPending();
      await assertPinnedPrFollowUp(taskId, revisionId, "this follow-up");
    });

    it("preserves the launch base and staged text for an accepted comment across verified branch saves", async () => {
      const ra = await remote("a", "ra", "shared");
      const rb = await remote("b", "rb", "shared");
      await installApp(["a", "b"]);
      const a = await activate(ra);
      const b = await activate(rb);
      const body = "@unc b implement original";
      const raw = comment(52, 501, body);
      const original = await directAttempt(a, "second", raw);
      const change = {
        ...raw,
        action: "edited",
        changes: { body: { from: body } },
        comment: {
          id: 501,
          body: "@unc b implement revised",
          updated_at: "2026-10-20T10:01:00.000Z",
          user: actor,
        },
      };
      const edit = await directAttempt(a, "edit", change);
      await saveBranch(a.target, "next-a");
      await saveBranch(b.target, "next-b");
      await settleDestinationCopy(edit.id, first.db, "followup", "staged_awaiting_original");
      await settleDestinationCopy(original.id, first.db, "created", null);
      expect(await assertCreated(b)).toMatchObject({
        baseBranch: "trunk-b",
        content: change.comment.body,
      });
      expect((await signedDirect(a, "edit", change)).status).toBe(200);
      expect((await signedDirect(a, "second", raw)).status).toBe(200);
      await processPending();
      expect(await deliveries()).toHaveLength(2);
      expect(await first.db.$count(tasks)).toBe(1);
      expect(await first.db.$count(taskInputMailbox)).toBe(0);
    });

    it("retries a rolled-back signed PR against the frozen revision and head after switching Git default", async () => {
      const row = await remote("a", "ra", "shared");
      const rb = await remote("b", "rb", "shared");
      await installApp(["a", "b"]);
      const source = await activate(row, "pr.updated");
      const alternate = await activate(rb, "pr.updated");
      const choose = (projectId: string) =>
        first.db.transaction(async (tx) => {
          await lockRemoteCoverage(tx, accountId);
          await setForgeRepositoryDefaultProject(
            tx,
            source.connection,
            { origin, id: repoId },
            projectId,
          );
        });
      await choose(source.target.projectId);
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
      const snapshots = must(bound.remoteRetry?.forgeRouting, "frozen direct snapshot").occurrences;
      expect(snapshots.find(({ envelope }) => envelope.type === "github.pr.updated")).toMatchObject(
        {
          routing: { createProjectId: source.target.projectId },
        },
      );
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
      await choose(alternate.target.projectId);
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
      await processStagedForgeDelivery(first.db, resumed.id);
      await processStagedForgeDelivery(first.db, settledSibling.id);
      const task = await assertCreated(a);
      expect(await first.db.select().from(tasks)).toHaveLength(1);
      expect(await aliases()).toMatchObject([{ ownerTaskId: task.id }]);
      expect(await (await signedNative(id, payload)).json()).toEqual({ status: "duplicate" });
      expect(await deliveries()).toHaveLength(2);
      expect(await first.db.select().from(taskInputMailbox)).toEqual([]);
    });

    async function splitCredentials(event: "comment.created" | "pr.updated" = "comment.created") {
      const ra = await remote("a", "ra", "shared");
      const rb = await remote("b", "rb", "shared");
      await installApp(["a"]);
      await installPat(rb);
      const a = await activate(ra, event);
      const b = await activate(rb, event);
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

    it("does not bypass an existing PAT owner for a new undesignated App comment", async () => {
      const { b } = await splitCredentials();
      const issue = 61;
      expect(
        (await signedDirect(b, "pat-owner", comment(issue, 351, "@unc implement owner"))).status,
      ).toBe(200);
      await processPending();
      const task = await assertCreated(b);
      expect(
        (await signedNative("app-new-comment", comment(issue, 352, "@unc implement not mine")))
          .status,
      ).toBe(200);
      await processPending();
      expect(await first.db.select().from(tasks)).toMatchObject([
        { id: task.id, remoteId: b.target.remoteId },
      ]);
      expect((await deliveries()).filter((row) => row.decision !== "created")).toMatchObject([
        { status: "settled", reason: "owner_unauthorized" },
      ]);
      expect(await aliases()).toMatchObject([{ taskId: task.id }]);
      expect(await first.db.select().from(taskInputMailbox)).toEqual([]);
    });

    it("matches retained tag revisions across signed direct and native copies", async () => {
      const row = await remote("a", "ra", "shared");
      await installApp(["a"]);
      const { target } = await activate(row);
      const tag = (pushed_at: number) => ({
        repository: { ...itemRepo, pushed_at },
        sender: actor,
        ref: "refs/tags/v1",
        after: headSha,
        before: "0".repeat(40),
      });
      const facts = () =>
        first.db
          .select()
          .from(integrationInbox)
          .where(eq(integrationInbox.eventType, "github.tag.state"));
      const original = tag(1792490400);
      expect((await signedDirect(row, "initial", original, "push")).status).toBe(200);
      const fact = must((await facts())[0], "direct tag");
      // Seed the retained SHA-only identity using the exact authenticated body.
      const key = forgeOccurrenceKey(
        { host: "github.com", id: repoId },
        "refs/tags/v1:state",
        "pushed",
        headSha,
      );
      const semanticKey = digest([accountId, "github", origin, repoId, key]);
      const frozen = fact.accessTarget.frozen;
      if (!frozen || typeof frozen !== "object" || Array.isArray(frozen))
        throw new Error("Missing tag evidence");
      await first.db
        .update(integrationInbox)
        .set({
          occurrenceId: digest([target.projectId, target.remoteId, semanticKey]),
          payloadHash: digest([key, canonicalJson(fact.payload)]),
          accessTarget: {
            ...fact.accessTarget,
            frozen: { ...frozen, occurrence: key, semanticKey },
          },
        })
        .where(eq(integrationInbox.id, fact.id));
      for (const stage of ["pending", "completed"]) {
        if (stage === "completed")
          expect(
            await first.db.transaction((tx) =>
              handoffStagedForgeRepositoryFact(tx, target, fact.id, async () => {
                await Promise.resolve();
              }),
            ),
          ).toBe(true);
        expect((await signedNative(stage, original, 42, "push")).status).toBe(200);
        expect(await facts()).toMatchObject([{ id: fact.id }]);
      }
      expect(
        (
          await signedDirect(
            row,
            "delete",
            { ...original, before: headSha, after: "0".repeat(40), deleted: true },
            "push",
          )
        ).status,
      ).toBe(200);
      const next = tag(1792490500);
      expect((await signedNative("new", next, 42, "push")).status).toBe(200);
      expect(await facts()).toHaveLength(2);
      expect((await signedDirect(row, "new-copy", next, "push")).status).toBe(200);
      expect(await facts()).toHaveLength(2);
    });

    it("tracks direct and native attempts independently on the same App key across an activation change", async () => {
      const row = await remote("a", "ra", "shared");
      await installApp(["a"]);
      const a = await activate(row);
      const id = "shared-provider-delivery";
      const payload = comment(62, 353, "@unc implement after reactivation");
      expect((await signedDirect(a, id, payload)).status).toBe(200);
      const [old] = await deliveries();
      const stale = must(old, "direct attempt");
      await disconnect(a.ref);
      await connect(a.ref, a.choices);
      await processStagedForgeDelivery(first.db, stale.id);
      expect(await deliveries()).toMatchObject([
        { id: stale.id, status: "settled", reason: "forge_automation_not_configured" },
      ]);
      expect(await aliases()).toEqual([]);
      expect(await first.db.select().from(tasks)).toEqual([]);

      expect((await signedNative(id, payload)).status).toBe(200);
      await processPending();
      const settled = await deliveries();
      const winner = must(
        settled.find(({ id }) => id !== stale.id),
        "native attempt",
      );
      const [task] = await first.db.select().from(tasks);
      expect(settled).toHaveLength(2);
      expect(winner.receiptId).not.toBe(stale.receiptId);
      expect(
        (
          await first.db
            .select()
            .from(webhookDeliveries)
            .where(eq(webhookDeliveries.deliveryId, id))
        )
          .map(({ scope }) => scope)
          .sort(),
      ).toEqual(["installation", "remote"]);
      expect(winner).toMatchObject({
        taskId: task?.id,
        decision: "created",
        selectedRevisionId: a.revisionId,
        status: "settled",
      });
      expect(task).toMatchObject({ projectId: a.target.projectId, remoteId: a.target.remoteId });
      expect(await aliases()).toMatchObject([
        { taskId: task?.id, actionResult: { receiptId: winner.receiptId } },
      ]);
      expect(await (await signedDirect(a, id, payload)).json()).toEqual({ status: "duplicate" });
      expect(await (await signedNative(id, payload)).json()).toEqual({ status: "duplicate" });
      await processPending();
      expect(await deliveries()).toEqual(settled);
      expect(await first.db.select().from(tasks)).toHaveLength(1);
      expect(await first.db.select().from(taskInputMailbox)).toEqual([]);
      expect(await first.db.select().from(taskEffects)).toEqual([]);
    });

    it("isolates equal signed direct PRs on two attached sibling repositories across a Git default switch", async () => {
      const ra = await remote("a", "ra", "shared");
      const rb = await remote("a", "rb", "sibling", "github", "101");
      await installApp(["a"]);
      await first.db
        .update(accountIntegrations)
        .set({
          coverage: [
            { fullName: "org/shared", key: "org/shared", repoId },
            { fullName: "org/sibling", key: "org/sibling", repoId: "101" },
          ],
        })
        .where(eq(accountIntegrations.id, "installation"));
      const a = await activate(ra, "pr.updated");
      const b = await activate(rb, "pr.updated");
      const sibling = { id: 101, html_url: b.target.repoUrl, full_name: "org/sibling" };
      const siblingHead = "c".repeat(40);
      const id = "same-both-remotes";
      expect((await signedDirect(a, id, pullRequest(), "pull_request")).status).toBe(200);
      expect(
        (await signedDirect(b, id, pullRequest(sibling, siblingHead), "pull_request")).status,
      ).toBe(200);
      expect(await deliveries()).toHaveLength(2);
      expect(await first.db.select().from(tasks)).toEqual([]);
      await first.db.transaction((tx) =>
        setDefaultProjectRemote(tx, { ...b.ref, id: b.target.remoteId }),
      );
      await processPending();
      const all = await first.db.select().from(tasks);
      expect(all).toHaveLength(2);
      for (const [binding, sha] of [
        [a, headSha],
        [b, siblingHead],
      ] as const) {
        expect(all.find(({ remoteId }) => remoteId === binding.target.remoteId)).toMatchObject({
          baseBranch,
          loopRevisionId: binding.revisionId,
          codeTarget: {
            branch: headBranch,
            initialHeadSha: sha,
            baseBranch,
            repository: { forgeRepoId: binding.target.forgeRepoId },
          },
        });
        expect(operations).toContainEqual({
          repoUrl: binding.target.repoUrl,
          op: {
            type: "getPullRequestTarget",
            expectedRepositoryId: binding.target.forgeRepoId,
            number: 39,
          },
        });
      }
      expect(await aliases()).toHaveLength(2);
      expect(await (await signedDirect(a, id, pullRequest(), "pull_request")).json()).toEqual({
        status: "duplicate",
      });
      expect(
        await (await signedDirect(b, id, pullRequest(sibling, siblingHead), "pull_request")).json(),
      ).toEqual({ status: "duplicate" });
      expect(await deliveries()).toHaveLength(2);
      expect(await first.db.select().from(taskInputMailbox)).toEqual([]);
      expect(await first.db.select().from(taskEffects)).toEqual([]);
    });

    it("dedupes a signed copy even when the recipient interprets the project token differently", async () => {
      const { b } = await splitCredentials();
      const payload = comment(66, 358, "@unc a discuss the same payload");
      expect((await signedNative("interpreted-app", payload)).status).toBe(200);
      const native = must((await deliveries())[0], "App attempt");
      expect((await signedDirect(b, "interpreted-pat", payload)).status).toBe(200);
      const pat = must(
        (await deliveries()).find(({ id }) => id !== native.id),
        "PAT attempt",
      );
      const inboxes = await first.db
        .select()
        .from(integrationInbox)
        .where(eq(integrationInbox.eventType, "github.comment.created"));
      expect(inboxes.find(({ id }) => id === native.inboxId)?.payload).toMatchObject({
        command: { intent: "converse", projectSlug: "a" },
      });
      const patPayload = inboxes.find(({ id }) => id === pat.inboxId)?.payload;
      expect(patPayload).toMatchObject({ command: { intent: "converse" } });
      expect(patPayload).not.toMatchObject({ command: { projectSlug: "a" } });
      await processStagedForgeDelivery(first.db, native.id);
      await processStagedForgeDelivery(second.db, pat.id);
      expect(await first.db.select().from(tasks)).toMatchObject([
        { projectId: "a", remoteId: null },
      ]);
      const settled = await deliveries();
      expect(settled.find(({ id }) => id === native.id)).toMatchObject({ decision: "created" });
      expect(settled.find(({ id }) => id === pat.id)).toMatchObject({
        decision: "deduped",
        reason: "forge_semantic_duplicate",
      });
      expect(await aliases()).toMatchObject([{ actionResult: { receiptId: native.receiptId } }]);
      expect(await first.db.select().from(taskInputMailbox)).toEqual([]);
    });

    it.each(["before projection", "after projection"] as const)(
      "routes the eligible original when a signed edit loses authority %s",
      async (when) => {
        const ra = await remote("a", "ra", "shared");
        const rb = await remote("b", "rb", "shared");
        await installApp(["a", "b"]);
        const a = await activate(ra);
        const b = await activate(rb);
        const originalText = "@unc a implement the original checklist";
        const editText = "@unc a implement the amended checklist";
        const raw = comment(991, 990, originalText);
        expect((await signedDirect(a, "revoked-edit-original", raw)).status).toBe(200);
        const original = must((await deliveries())[0], "original attempt");
        expect(original.createProjectId).toBe("a");
        expect(
          (
            await signedDirect(b, "revoked-edit-mutation", {
              ...raw,
              action: "edited",
              comment: {
                id: 990,
                body: editText,
                updated_at: "2026-10-20T10:01:00.000Z",
                user: actor,
              },
              changes: { body: { from: originalText } },
            })
          ).status,
        ).toBe(200);
        const mutation = must(
          (await deliveries()).find(({ id }) => id !== original.id),
          "edit",
        );
        expect(mutation.createProjectId).toBe("a");
        await processStagedForgeDelivery(first.db, mutation.id);
        expect((await deliveries()).find(({ id }) => id === mutation.id)).toMatchObject({
          status: "settled",
          decision: "followup",
        });
        const stagedSlots = await first.db.select().from(integrationSubjects);
        expect(stagedSlots).toMatchObject([{ taskId: null }]);
        expect(stagedSlots[0]?.winningContent?.text).toContain("amended checklist");

        if (when === "before projection") await disconnect(b.ref);
        let applications = 0;
        await processStagedForgeDelivery(second.db, original.id, {
          beforeCreateApplication: async () => {
            applications++;
            if (when === "after projection" && applications === 1) await disconnect(b.ref);
          },
        });
        expect((await deliveries()).find(({ id }) => id === original.id)).toMatchObject({
          status: "settled",
          decision: "created",
          reason: null,
        });
        expect(applications).toBe(when === "after projection" ? 2 : 1);
        const task = await assertCreated(a);
        expect(task.content).toContain("original checklist");
        expect([task.title, task.brief, task.content].join("\n")).not.toContain(
          "amended checklist",
        );
        const [slot] = await first.db.select().from(integrationSubjects);
        expect(slot).toMatchObject({
          taskId: task.id,
          canonicalDeliveryId: original.id,
        });
        expect(slot?.winningContent?.text).toContain("original checklist");
        expect(await aliases()).toMatchObject([
          { taskId: task.id, actionResult: { version: 2, receiptId: original.receiptId } },
        ]);

        expect((await signedDirect(a, "revoked-edit-copy", raw)).status).toBe(200);
        const copy = must(
          (await deliveries()).find(({ id }) => id !== original.id && id !== mutation.id),
          "semantic copy",
        );
        await processStagedForgeDelivery(first.db, copy.id);
        expect((await deliveries()).find(({ id }) => id === copy.id)).toMatchObject({
          status: "settled",
          decision: "deduped",
          reason: "forge_semantic_duplicate",
        });
        expect(await first.db.select({ id: tasks.id }).from(tasks)).toEqual([{ id: task.id }]);
        expect(await aliases()).toHaveLength(1);
        expect(await first.db.select().from(taskInputMailbox)).toEqual([]);
      },
    );

    it.each([
      ["edited", "a"],
      ["deleted", "a"],
      ["edited", "b"],
    ] as const)(
      "projects an out-of-order B %s mutation only for its frozen destination (original %s)",
      async (action, projectId) => {
        const { a, b } = await splitCredentials();
        const originalText = "@unc implement the original checklist";
        const editText = "@unc implement the amended checklist";
        const raw = comment(991, 990, originalText);
        expect(
          (
            await signedDirect(b, "destination-mutation-first", {
              ...raw,
              action,
              comment: {
                id: 990,
                body: action === "edited" ? editText : originalText,
                updated_at: "2026-10-20T10:01:00.000Z",
                user: actor,
              },
              ...(action === "edited" ? { changes: { body: { from: originalText } } } : {}),
            })
          ).status,
        ).toBe(200);
        const mutation = must((await deliveries())[0], "B-only mutation");
        expect(mutation.createProjectId).toBe("b");
        await processStagedForgeDelivery(first.db, mutation.id);
        expect((await deliveries()).find(({ id }) => id === mutation.id)).toMatchObject({
          status: "settled",
          decision: "followup",
        });
        const slots = await first.db.select().from(integrationSubjects);
        expect(slots).toMatchObject([{ taskId: null, tombstone: action === "deleted" }]);
        if (action === "edited")
          expect(slots[0]?.winningContent?.text).toContain("amended checklist");

        const signed =
          projectId === "a"
            ? signedNative("destination-original-second", raw)
            : signedDirect(b, "destination-original-second", raw);
        expect((await signed).status).toBe(200);
        const original = must(
          (await deliveries()).find(({ id }) => id !== mutation.id),
          "original",
        );
        expect(original.createProjectId).toBe(projectId);
        const kept = projectId === "a" ? "original checklist" : "amended checklist";
        const ignored = projectId === "a" ? "amended checklist" : "original checklist";
        const preview = await first.db.transaction((tx) =>
          planRouting(tx, original, { dryRun: true }),
        );
        expect(preview).toMatchObject({ decision: "created", candidate: { projectId } });
        expect(preview.renderedIntent?.content?.text).toContain(kept);
        expect(preview.renderedIntent?.content?.text).not.toContain(ignored);

        let applications = 0;
        await processStagedForgeDelivery(second.db, original.id, {
          beforeCreateApplication: async () => {
            applications++;
            expect(await first.db.select().from(integrationSubjects)).toEqual(slots);
          },
        });
        expect((await deliveries()).find(({ id }) => id === original.id)).toMatchObject({
          status: "settled",
          decision: "created",
          reason: null,
        });
        expect(applications).toBe(1);
        const task = await assertCreated(projectId === "a" ? a : b);
        expect(task.content).toContain(kept);
        expect([task.title, task.brief, task.content].join("\n")).not.toContain(ignored);
        expect(await first.db.select({ id: tasks.id }).from(tasks)).toEqual([{ id: task.id }]);
        expect(await aliases()).toMatchObject([
          { taskId: task.id, actionResult: { version: 2, receiptId: original.receiptId } },
        ]);
      },
    );

    function blockersFor({ target }: Remote) {
      return first.db.transaction(async (tx) => {
        await lockRemoteCoverage(tx, accountId);
        const settings = await lockRemoteSettings(tx, target);
        return removalBlockers(
          tx,
          settings,
          must(
            settings.rows.find((row) => row.id === target.remoteId),
            "attached remote",
          ),
        );
      });
    }

    async function detachHook(remoteId: string) {
      await first.db
        .update(projectGitRemotes)
        .set({
          webhookId: null,
          webhookSecret: null,
          webhookCallbackUrl: null,
          webhookIntegrationId: null,
          webhookRegistrarKind: null,
          webhookCredentialWitness: null,
          webhookInstalledGeneration: null,
          webhookEventsVersion: 0,
        })
        .where(eq(projectGitRemotes.id, remoteId));
    }

    it.each(["permanent", "open", "pending", "afterStop", "beforePurge"] as const)(
      "fences workspace %s at the physical send",
      async (mode) => {
        const { scaffoldTask } = await import("../helpers/fixtures");
        const commands = await import("@/server/runtime/commands");
        const invalidation = await import("@/server/engine/agent-execution-repo");
        if (mode === "pending") await disconnectRuntime();
        const host = await scaffoldTask(first.db, {
          accountId,
          userId,
          withWorker: false,
          withRuntime: { coordinatorRuntimeId: runtimeId },
        });
        const linked = mode !== "permanent" && mode !== "open";
        const id = linked ? "linked" : host.projectId;
        if (linked) await first.db.insert(projects).values({ id, accountId, slug: id });
        await first.db
          .update(agents)
          .set({
            turnIncarnationId: randomUUID(),
            executionGeneration: 3,
            executionProjectId: id,
            executionRepo: {
              kind: "git",
              gitProvider: "github",
              repoUrl: "https://github.com/o/r",
              defaultBranch: "main",
              projectId: id,
              readOnly: linked,
              ...(linked
                ? {}
                : {
                    effectiveRepoUrl: "https://github.com/o/r",
                    verifiedOwner: {
                      provider: "github" as const,
                      forgeOrigin: "https://github.com",
                      repositoryId: "333",
                    },
                  }),
            },
            worktreePath: "/workspace",
          })
          .where(eq(agents.id, host.coordinator.id))
          .returning();
        const project = createRemoteAutomation(first.db).deletion.procedures.project.createCaller(
          browserContext(),
        );
        const remove = () => project.deleteForAccount({ accountId, id });
        const account = createRemoteAutomation(second.db).deletion.procedures.account.createCaller({
          ...browserContext(),
          db: second.db,
        });
        const frames = () =>
          runtimeCommands.filter((x) =>
            ["StopAgent", "RemoveWorktree", "PurgeAgentSession"].includes(x),
          );
        if (mode === "open") {
          expect(await remove()).toEqual({ status: "deleted" });
          expect(frames()).toEqual(["StopAgent", "RemoveWorktree", "PurgeAgentSession"]);
          return;
        }
        if (mode === "pending") {
          expect(await remove()).toEqual({ status: "deleting" });
          expect(
            await first.query("select state from task_effects where effect_kind='runtime_stop'"),
          ).toEqual([{ state: "pending" }]);
          await first.query(
            "update hard_deletion_requests set retry_not_before=null,due_at=to_timestamp(1)",
          );
          await reconnect();
        }
        const at =
          mode === "afterStop"
            ? "RemoveWorktree"
            : mode === "beforePurge"
              ? "PurgeAgentSession"
              : "StopAgent";
        const send = commands.sendRuntimeCommand;
        let tookOver = false;
        using spy = checkedSpyOn(commands, "sendRuntimeCommand").mockImplementation(
          async (...args) => {
            if (args[1].type === at && !tookOver) {
              tookOver = true;
              expect(await account.delete({ accountId })).toEqual({ status: "deleting" });
            }
            return send(...args);
          },
        );
        expect(await remove()).toEqual({ status: "deleting" });
        expect(tookOver).toBe(true);
        expect(spy).toHaveBeenCalled();
        const before =
          mode === "afterStop"
            ? ["StopAgent"]
            : mode === "beforePurge"
              ? ["StopAgent", "RemoveWorktree"]
              : [];
        expect(frames()).toEqual(before);
        if (linked) {
          const [current] = await first.db
            .select()
            .from(agents)
            .where(eq(agents.id, host.coordinator.id));
          await invalidation.ensureExecutionInvalidationTeardown(
            first.db,
            must(current, "linked execution"),
          );
          expect(frames()).toEqual(before);
        }
        expect(
          await first.query("select due_at from hard_deletion_requests where kind='project'"),
        ).toEqual([{ due_at: null }]);
        await first.query(
          "update hard_deletion_requests set claim_until=to_timestamp(1) where kind='project'",
        );
        await first.query(
          "update hard_deletion_requests set retry_not_before=null,due_at=to_timestamp(1) where kind='account'",
        );
        const result = await account.delete({ accountId });
        expect(
          result,
          JSON.stringify({
            frames: frames(),
            effects: await first.query(
              "select state,last_error from task_effects where effect_kind='runtime_stop'",
            ),
          }),
        ).toEqual({ status: "deleted" });
        expect(frames()).toContain("PurgeAgentSession");
      },
    );

    it("displaces project hook teardown without reporting an error", async () => {
      await remote("a", "ra", "alpha");
      const { cleanup } = await import("@/server/git/remote-lifecycle");
      const run = cleanup.teardownForDeletion;
      const account = createRemoteAutomation(second.db).deletion.procedures.account.createCaller({
        ...browserContext(),
        db: second.db,
      });
      using spy = vi
        .spyOn(cleanup, "teardownForDeletion")
        .mockImplementationOnce(async (...args) => {
          expect(await account.delete({ accountId })).toEqual({ status: "deleting" });
          return run(...args);
        });
      const project = createRemoteAutomation(first.db).deletion.procedures.project.createCaller(
        browserContext(),
      );
      expect(await project.deleteForAccount({ accountId, id: "a" })).toEqual({
        status: "deleting",
      });
      expect(spy).toHaveBeenCalledOnce();
      expect(operations.some((x) => x.op.type === "deleteWebhook")).toBe(false);
      expect(
        await first.query(
          "select due_at,blocked_reason from hard_deletion_requests where kind='project'",
        ),
      ).toEqual([{ due_at: null, blocked_reason: null }]);
    });

    it("holds only frozen machine CI recipients during deletion", async () => {
      await remote("a", "ra", "alpha");
      await remote("b", "rb", "beta", "github", "101");
      await detachHook("ra");
      await detachHook("rb");
      const { CI_KEY, insertMachineWork } =
        await import("@/server/integrations/forge/machine-inbox");
      const { delivery } = await first.db.transaction((tx) =>
        insertMachineWork(tx, {
          accountId,
          provider: "github",
          connectionKey: CI_KEY,
          occurrenceId: "pending-ci",
          payload: {},
          evidence: {
            head: "pending",
            recipients: [
              { projectId: "a", remoteId: "ra", taskId: "pending", disposition: "pending" },
            ],
          },
        }),
      );
      const caller = createRemoteAutomation(first.db).deletion.procedures.project.createCaller(
        browserContext(),
      );
      expect(await caller.deleteForAccount({ accountId, id: "b" })).toEqual({ status: "deleted" });
      expect(await caller.deleteForAccount({ accountId, id: "a" })).toEqual({ status: "deleting" });
      expect(await deliveries()).toEqual([delivery]);
    });

    async function removeUnhooked({ target: { projectId, remoteId } }: Remote) {
      await detachHook(remoteId);
      const admin = settingsCaller();
      const { version } = await admin.get({ accountId, projectId });
      expect(
        (await admin.remove({ accountId, projectId, remoteId, version })).retirement,
      ).toMatchObject({ kind: "settled" });
    }

    it("keeps native refresh and its unconsumed App change independent of both attachments", async () => {
      const ra = await remote("a", "ra", "shared");
      const gitlab = await remote("a", "gl", "other", "gitlab", "101");
      await installApp(["a"]);
      expect((await signedNative("refresh", comment(31, 300, "@unc implement"))).status).toBe(200);
      expect(await blockersFor(ra)).toContain(
        "Finish or reconcile pending forge delivery before removal.",
      );
      await processPending();
      expect(
        await first.query(
          "select installation_id from github_app_installation_reconciles where generation<>reconciled_generation",
        ),
      ).toEqual([{ installation_id: "42" }]);
      expect(await blockersFor(ra)).toEqual([]);
      expect(await blockersFor(gitlab)).toEqual([]);
      const github = createFakeGithubApp();
      github.install(42, {
        login: "org",
        repos: [
          { id: 100, fullName: "org/shared" },
          { id: 102, fullName: "org/added" },
        ],
      });
      expect(
        await syncInstallation(first.db, {
          installationId: 42,
          trigger: "refresh",
          github: github.deps,
        }),
      ).toMatchObject({ kind: "synced" });
      expect(
        await first.query(
          "select kind from integration_change_events where provider='github_app' and consumed_at is null",
        ),
      ).toContainEqual({ kind: "synced" });
      expect(await blockersFor(ra)).toEqual([]);
      expect(await blockersFor(gitlab)).toEqual([]);
      await removeUnhooked(gitlab);
      await removeUnhooked(ra);
    });

    it.each(["native", "direct"])(
      "keeps the %s source fact after dropping only B routing",
      async (lane) => {
        const a = await remote("a", "ra", "shared");
        const b = await remote("b", "rb", "shared");
        await installApp(["a", "b"]);
        await activate(a, "pr.updated");
        await activate(b, "pr.updated");
        const id = "parked-pr";
        const payload = pullRequest(itemRepo, headSha, "@unc b implement this PR");
        const send = () =>
          lane === "native"
            ? signedNative(id, payload, 42, "pull_request")
            : signedDirect(a, id, payload, "pull_request");
        await failAfterInboxInsert(async () => {
          expect((await send()).status).toBe(500);
        });
        expect(
          (await blockersFor(b)).some(
            (reason) => reason.includes("admission") || reason.includes("delivery recovery"),
          ),
        ).toBe(true);
        await first.query(
          "update project_git_remotes set webhook_id=null,webhook_secret_ciphertext=null,webhook_installed_generation=null,webhook_credential_witness=null,webhook_integration_id=null,webhook_registrar_kind=null,webhook_callback_url=null where project_id='b'",
        );
        expect(
          await createRemoteAutomation(first.db)
            .deletion.procedures.project.createCaller(browserContext())
            .deleteForAccount({ accountId, id: "b" }),
        ).toEqual({ status: "deleted" });
        await recover(id);
        const facts = () =>
          first.db.$count(integrationInbox, sql`access_target#>>'{frozen,target,remoteId}'='ra'`);
        expect(await facts()).toBe(1);
        expect((await send()).status).toBe(200);
        expect(await facts()).toBe(1);
        expect((await deliveries()).filter((d) => d.createProjectId === "b")).toEqual([]);
      },
    );
    it("blocks only the owning attachment while native hook admission awaits recovery", async () => {
      const ra = await remote("a", "ra", "shared");
      const gitlab = await remote("a", "gl", "other", "gitlab", "101");
      await installApp(["a"]);
      await activate(ra);
      await failAfterInboxInsert(async () => {
        expect((await signedNative("owned", comment(31, 300, "@unc implement"))).status).toBe(500);
      });
      const admission = "Finish or reconcile pending installation target admission before removal.";
      expect(await blockersFor(ra)).toContain(admission);
      expect(await blockersFor(gitlab)).toEqual([]);
      await recover("owned");
      const blockers = await blockersFor(ra);
      expect(blockers).not.toContain(admission);
      expect(blockers).toContain("Finish or reconcile pending forge delivery before removal.");
      expect(await blockersFor(gitlab)).toEqual([]);
    });

    async function drainEntry(id: string) {
      const worker = createStagedForgeMailboxJob(second.db);
      const entry = must((await worker.claim(second.db, { limit: 1 }))[0], "armed mailbox head");
      expect(entry.id).toBe(id);
      const result = await deferredPendingInputTargets.run(new Set(), () => worker.run(entry));
      await worker.complete(entry, result);
      expect(
        (await first.db.select().from(taskInputMailbox).where(eq(taskInputMailbox.id, id)))[0]
          ?.drainedAt,
      ).toBeInstanceOf(Date);
    }
    it.each([
      ["early", false],
      ["replacement", false],
      ["pending", false],
      ["early", true],
      ["replacement", true],
      ["pending", true],
    ] as const)(
      "holds all accepted mailbox sources and only the actual destination (%s edit, deletion=%s)",
      async (timing, deleting) => {
        vi.stubEnv("UNC_TASK_REPOSITORY_EXECUTION", "1");
        const ra = await remote("a", "ra", "shared");
        const rb = await remote("b", "rb", "shared");
        const rc = await remote("c", "rc", "shared");
        const rd = await remote("d", "rd", "shared");
        await installApp(["a", "b", "c", "d"]);
        const a = await activate(ra),
          b = await activate(rb),
          c = await activate(rc),
          d = await activate(rd);
        const body = "@unc d implement followup";
        const raw = comment(52, 502, body);
        const queued = await directAttempt(a, "second", raw);
        expect(queued.createProjectId).toBe("d");
        const root = await directAttempt(
          b,
          "root",
          comment(52, 501, timing === "early" ? "@unc b discuss" : "@unc b implement root"),
        );
        await settleDestinationCopy(root.id, first.db, "created", null);
        expect(await first.db.select().from(tasks)).toMatchObject([
          { projectId: "b", remoteId: timing === "early" ? null : "rb" },
        ]);
        const edit = async () => {
          const changed = await directAttempt(c, "edit", {
            ...raw,
            action: "edited",
            changes: { body: { from: body } },
            comment: {
              id: 502,
              body: "@unc d implement updated text",
              updated_at: "2026-10-20T10:01:00.000Z",
              user: actor,
            },
          });
          await settleDestinationCopy(
            changed.id,
            first.db,
            "followup",
            timing === "early" ? "staged_awaiting_original" : "edited",
          );
          return changed;
        };
        const early = timing === "early" ? await edit() : null;
        await processStagedForgeDelivery(first.db, queued.id);
        expect(
          (await deliveries()).find((x) => x.id === queued.id),
          await reportDeliveries(),
        ).toMatchObject({
          status: "settled",
          destinationProjectId: "b",
          decision: "followup",
        });
        const change = early ?? (await edit());
        const [mail] = await first.db.select().from(taskInputMailbox);
        expect(mail).toMatchObject({ deliveryId: early ? queued.id : change.id, drainedAt: null });
        expect(mail?.payload).toContain("updated text");
        await disconnect(d.ref);
        await removeUnhooked(d);
        if (early) await disconnect(a.ref);
        const blocker = "Drain or cancel queued Forge mailbox input before removal.";
        for (const row of [a, b, c])
          expect(await blockersFor(row), row.target.projectId).toContainEqual(blocker);
        if (deleting) {
          if (timing === "pending") await drainEntry(must(mail, "pending").id);
          const caller = createRemoteAutomation(first.db).deletion.procedures.project.createCaller(
            browserContext(),
          );
          expect(await caller.deleteForAccount({ accountId, id: "c" })).toMatchObject({
            status: "deleting",
          });
          expect(
            await first.db.$count(
              pendingAgentInputs,
              eq(pendingAgentInputs.kind, "integration_delivery"),
            ),
          ).toBe(0);
          expect(await first.db.$count(taskInputMailbox, sql`drained_at is null`)).toBe(0);
          for (const row of [a, b]) expect(await blockersFor(row)).not.toContainEqual(blocker);
          expect(await first.db.$count(tasks, eq(tasks.projectId, "b"))).toBe(1);
          return;
        }
        if (early) {
          await drainEntry(must(mail, "early mail").id);
          expect(
            await first.db.$count(
              pendingAgentInputs,
              eq(pendingAgentInputs.kind, "integration_delivery"),
            ),
          ).toBe(0);
        } else if (timing === "pending") {
          await drainEntry(must(mail, "edited mail").id);
          const pending = must(
            (
              await first.db
                .select()
                .from(pendingAgentInputs)
                .where(eq(pendingAgentInputs.kind, "integration_delivery"))
            )[0],
            "pending mail",
          );
          expect(pending.payload).toContain("updated text");
          const pendingBlocker = "Settle pending Forge agent input before removal.";
          for (const row of [a, b, c])
            expect(await blockersFor(row)).toContainEqual(pendingBlocker);
          await first.db.transaction((tx) =>
            terminallyRemovePendingInput(tx, {
              identity: pendingInputTerminalRemovalIdentity(pending),
              reason: "dropped",
            }),
          );
          for (const row of [a, b, c])
            expect(await blockersFor(row)).not.toContainEqual(pendingBlocker);
        } else {
          const deletion = await directAttempt(c, "cancel", {
            ...raw,
            action: "deleted",
            comment: { id: 502, body, updated_at: "2026-10-20T10:02:00.000Z", user: actor },
          });
          await settleDestinationCopy(deletion.id, first.db, "followup", "deleted");
          expect(await first.db.$count(taskInputMailbox)).toBe(0);
        }
        for (const row of [a, b, c]) expect(await blockersFor(row)).not.toContainEqual(blocker);
      },
    );

    async function directAttempt(row: Remote, id: string, raw: JsonObject) {
      const known = new Set((await deliveries()).map((d) => d.id));
      expect((await signedDirect(row, id, raw)).status).toBe(200);
      const added = (await deliveries()).filter((d) => !known.has(d.id));
      expect(added).toHaveLength(1);
      return must(added[0], id);
    }

    it.each([
      ["existing owner", "deleted"],
      ["existing owner", "edited"],
      ["before mutation admission", "deleted"],
      ["before mutation admission", "edited"],
      ["before mutation processing", "deleted"],
      ["before mutation processing", "edited"],
      ["after mutation processing", "deleted"],
      ["after mutation processing", "edited"],
      ["before mutation admission", "control"],
      ["separate grant", "deleted"],
      ["separate grant", "edited"],
    ] as const)("projects signed changes when B wins (%s, %s)", async (timing, action) => {
      const separate = timing === "separate grant";
      const ra = await remote("a", "ra", "shared");
      const rb = await remote("b", "rb", "shared");
      await installApp(separate ? ["a"] : ["a", "b"]);
      if (separate) await installPat(rb);
      const a = await activate(ra);
      const b = await activate(rb);
      const create = async () => {
        const root = await directAttempt(b, "root", comment(55, 500, "@unc b implement root"));
        await settleDestinationCopy(root.id, first.db, "created", null);
      };
      if (timing === "existing owner") await create();
      const raw = comment(55, 501, "@unc a implement followup");
      const original = await directAttempt(a, "second", raw);
      const [inbox] = await first.db
        .select()
        .from(integrationInbox)
        .where(eq(integrationInbox.id, original.inboxId));
      const evidence = forgeRoutingEvidenceSchema.parse(inbox?.accessTarget.frozen);
      expect(evidence.routing.destinations.some((d) => d.anchor.projectId === "b")).toBe(!separate);
      if (timing !== "existing owner") expect(original.createProjectId).toBe("a");
      if (timing === "before mutation admission") await create();
      const edited = action === "edited";
      const change = {
        ...raw,
        action,
        ...(edited ? { changes: { body: { from: "@unc a implement followup" } } } : {}),
        comment: {
          id: 501,
          body: edited ? "@unc a implement revised" : "@unc a implement followup",
          updated_at: "2026-10-20T10:01:00.000Z",
          user: actor,
        },
      };
      if (action !== "control") {
        const mutation = await directAttempt(a, "mutation", change);
        const alreadyOwned = timing === "existing owner" || timing === "before mutation admission";
        const projectId = alreadyOwned ? "b" : "a";
        expect(mutation.createProjectId).toBe(projectId);
        if (timing === "before mutation processing" || separate) await create();
        if (separate) {
          await settleDestinationCopy(mutation.id, first.db, "refused", "owner_unauthorized");
          expect(
            (await first.db.select().from(integrationSubjects)).filter((s) => !s.taskId),
          ).toEqual([]);
        } else {
          await settleDestinationCopy(
            mutation.id,
            first.db,
            "followup",
            "staged_awaiting_original",
          );
          expect(
            (await first.db.select().from(integrationSubjects)).find((s) => !s.taskId),
          ).toMatchObject({
            tombstone: !edited,
            winningContent: { stagingAuthority: { projectId } },
          });
        }
        if (timing === "after mutation processing") await create();
      }
      if (separate)
        await settleDestinationCopy(original.id, first.db, "refused", "owner_unauthorized");
      else if (action === "deleted")
        await settleDestinationCopy(original.id, first.db, "ignored", "tombstoned");
      else await settleDestinationCopy(original.id, first.db, "followup", null);
      if (action !== "control")
        expect((await signedDirect(a, "mutation", change)).status).toBe(200);
      expect((await signedDirect(a, "second", raw)).status).toBe(200);
      await processPending();
      expect(await deliveries()).toHaveLength(action === "control" ? 2 : 3);
      const mail = await first.db.select().from(taskInputMailbox);
      if (!separate && action !== "deleted") {
        expect(mail).toMatchObject([{ deliveryId: original.id }]);
        expect(mail[0]?.payload).toContain(edited ? "implement revised" : "implement followup");
      } else expect(mail).toEqual([]);
      expect(await first.db.select().from(tasks)).toMatchObject([{ projectId: "b" }]);
    });

    it.each([
      ["queued", "deleted"],
      ["queued", "edited"],
      ["pending", "edited"],
      ["consumed", "deleted"],
      ["consumed", "edited"],
      ["different task", "deleted"],
      ["staged before replacement", "edited"],
      ["staged before replacement", "deleted"],
      ["different grant", "edited"],
    ] as const)(
      "checks signed changes against B's committed comment (%s, %s)",
      async (mode, action) => {
        const separate = mode === "different grant";
        if (mode === "consumed" || mode === "pending")
          vi.stubEnv("UNC_TASK_REPOSITORY_EXECUTION", "1");
        const staged = mode === "staged before replacement";
        const replaced = staged || mode === "different task";
        const ra = await remote("a", "ra", "shared");
        const rb = await remote("b", "rb", "shared");
        await installApp(separate ? ["a"] : ["a", "b"]);
        if (separate) await installPat(rb);
        const a = await activate(ra);
        const b = await activate(rb);
        const root = async (id: number) => {
          const admitted = await directAttempt(
            b,
            "root-" + id,
            comment(55, id, "@unc b implement root"),
          );
          const created = await settleDestinationCopy(admitted.id, first.db, "created", null);
          return must(created.taskId, "owner");
        };
        const body = separate ? "@unc implement followup" : "@unc a implement followup";
        const raw = comment(55, 501, body);
        const original = await directAttempt(a, "second", raw);
        expect(original.createProjectId).toBe("a");
        const initialOwner = replaced ? await root(500) : null;
        const edited = action === "edited";
        const change = {
          ...raw,
          action,
          ...(edited ? { changes: { body: { from: body } } } : {}),
          comment: {
            id: 501,
            body: edited ? "@unc implement revised" : body,
            updated_at: "2026-10-20T10:01:00.000Z",
            user: actor,
          },
        };
        const mutation = await directAttempt(a, "mutation", change);
        expect(mutation.createProjectId).toBe(replaced ? "b" : "a");
        const [inbox] = await first.db
          .select()
          .from(integrationInbox)
          .where(eq(integrationInbox.id, mutation.inboxId));
        const frozen = forgeRoutingEvidenceSchema.parse(inbox?.accessTarget.frozen);
        expect(frozen.routing.destinations.some((d) => d.anchor.projectId === "b")).toBe(!separate);
        expect(frozen.routing.owner?.taskId ?? null).toBe(initialOwner);
        if (staged) {
          await settleDestinationCopy(
            mutation.id,
            first.db,
            "followup",
            "staged_awaiting_original",
          );
          expect(
            (await first.db.select().from(integrationSubjects)).find((s) => !s.taskId),
          ).toMatchObject({
            tombstone: !edited,
            winningContent: { stagingAuthority: { projectId: "b" } },
          });
        }
        if (initialOwner) {
          // Release the conversation so a different task on the same attachment can win.
          await first.db
            .update(taskSubscriptions)
            .set({ status: "closed", closedAt: now() })
            .where(eq(taskSubscriptions.taskId, initialOwner));
        }
        const taskId = await root(502);
        expect(taskId).not.toBe(initialOwner);
        const accepted = separate ? await directAttempt(b, "pat-copy", raw) : original;
        await settleDestinationCopy(accepted.id, first.db, "followup", null);
        const queued = must((await first.db.select().from(taskInputMailbox))[0], "undrained input");
        expect(queued).toMatchObject({ deliveryId: accepted.id, taskId, drainedAt: null });
        const subject = async () =>
          must(
            (
              await first.db
                .select()
                .from(integrationSubjects)
                .where(eq(integrationSubjects.canonicalDeliveryId, accepted.id))
            )[0],
            "committed subject",
          );
        expect(await subject()).toMatchObject({ taskId, mailboxEntryId: queued.id });
        if (mode === "pending" || mode === "consumed") await drainEntry(queued.id);
        if (mode === "consumed") {
          const originalInput = must(
            (
              await first.db
                .select()
                .from(pendingAgentInputs)
                .where(eq(pendingAgentInputs.integrationDeliveryId, accepted.id))
            )[0],
            "original",
          );
          await first.db.transaction((tx) =>
            terminallyRemovePendingInput(tx, {
              identity: pendingInputTerminalRemovalIdentity(originalInput),
              reason: "consumed",
            }),
          );
        }
        if (staged) {
          expect(queued.payload).toContain(body);
          expect(queued.payload).not.toContain("implement revised");
          expect((await subject()).tombstone).toBe(false);
        } else if (separate || replaced) {
          await settleDestinationCopy(
            mutation.id,
            first.db,
            "refused",
            separate ? "owner_unauthorized" : "owner_changed",
          );
        } else {
          const result = await settleDestinationCopy(mutation.id, first.db, "followup", action);
          expect(result).toMatchObject({
            taskId,
            createProjectId: "a",
            destinationProjectId: "b",
            canonicalDeliveryId: accepted.id,
          });
          expect(await subject()).toMatchObject({ taskId, tombstone: !edited });
        }
        const count = (await deliveries()).length;
        expect((await signedDirect(a, "mutation", change)).status).toBe(200);
        expect((await signedDirect(a, "second", raw)).status).toBe(200);
        await processPending();
        expect(await deliveries()).toHaveLength(count);
        const mail = await first.db.select().from(taskInputMailbox);
        const pending = mail.filter((row) => !row.drainedAt);
        if (separate || replaced) expect(mail).toEqual([queued]);
        else if (mode === "consumed") {
          expect(mail).toHaveLength(2);
          expect(mail.find((row) => row.id === queued.id)?.payload).toBe(queued.payload);
          expect(pending).toMatchObject([{ taskId, deliveryId: mutation.id }]);
          expect(pending[0]?.payload).toContain(
            edited ? "source message edited:" : "source message deleted",
          );
          if (edited) expect(pending[0]?.payload).toContain("implement revised");
        } else if (edited) {
          expect(mail).toMatchObject([
            {
              taskId,
              id: queued.id,
              sequence: queued.sequence,
              deliveryId: mutation.id,
              drainedAt: null,
            },
          ]);
          expect(mail[0]?.payload).toContain("implement revised");
          expect(mail[0]?.payload).not.toContain("implement followup");
        } else {
          expect(mail).toEqual([]);
          expect((await subject()).mailboxEntryId).toBeNull();
        }
        expect(await first.db.$count(tasks)).toBe(replaced ? 2 : 1);
      },
    );

    function destinationCopies(b: Remote) {
      return async (projectId: "a" | "b", key: string, payload: JsonObject) => {
        const existing = new Set((await deliveries()).map(({ id }) => id));
        const id = `${key}-${projectId}`;
        const signed = projectId === "a" ? signedNative(id, payload) : signedDirect(b, id, payload);
        expect((await signed).status).toBe(200);
        const admitted = (await deliveries()).filter((row) => !existing.has(row.id));
        expect(admitted).toMatchObject([{ status: "pending", createProjectId: projectId }]);
        return must(admitted[0], id);
      };
    }

    async function settleDestinationCopy(
      id: string,
      db: AppDb,
      decision: "followup" | "ignored" | "created" | "deduped" | "refused",
      reason: string | null,
    ) {
      await deferredPostCommitWork.run([], () => processStagedForgeDelivery(db, id));
      const result = must(
        (await deliveries()).find((row) => row.id === id),
        "processed delivery",
      );
      expect(result).toMatchObject({ status: "settled", decision, reason });
      return result;
    }

    it.each([
      ["a", false],
      ["b", false],
      ["a", true],
      ["b", true],
    ] as const)(
      "stages each signed retraction before routing (%s retracts first, other queued: %s)",
      async (firstDestination, queued) => {
        const { b } = await splitCredentials();
        const send = destinationCopies(b);
        const secondDestination = firstDestination === "a" ? "b" : "a";
        const body = "@unc implement before retraction";
        const raw = comment(991, 990, body);
        const retraction = {
          ...raw,
          action: "deleted",
          comment: { id: 990, body, updated_at: "2026-10-20T10:01:00.000Z", user: actor },
        };
        const early = queued ? await send(secondDestination, "delayed-original", raw) : null;
        const firstDelete = await send(firstDestination, "retraction", retraction);
        await settleDestinationCopy(
          firstDelete.id,
          first.db,
          "followup",
          "staged_awaiting_original",
        );
        const secondDelete = await send(secondDestination, "retraction", retraction);
        await settleDestinationCopy(
          secondDelete.id,
          second.db,
          "followup",
          "staged_awaiting_original",
        );
        expect(await first.db.select().from(integrationSubjects)).toMatchObject([
          { taskId: null, canonicalDeliveryId: null, tombstone: true },
        ]);
        expect(await aliases()).toEqual([]);
        expect(await first.db.select().from(tasks)).toEqual([]);

        const secondOriginal = early ?? (await send(secondDestination, "delayed-original", raw));
        const firstOriginal = await send(firstDestination, "delayed-original", raw);
        await settleDestinationCopy(firstOriginal.id, first.db, "ignored", "tombstoned");
        await settleDestinationCopy(secondOriginal.id, second.db, "ignored", "tombstoned");
        expect(await deliveries()).toHaveLength(4);
        expect(await first.db.select().from(integrationSubjects)).toMatchObject([
          { taskId: null, canonicalDeliveryId: null, tombstone: true },
        ]);
        expect(await first.db.select().from(tasks)).toEqual([]);
        expect(await aliases()).toEqual([]);
        expect(await first.db.select().from(taskInputMailbox)).toEqual([]);
        expect(await first.db.select().from(taskEffects)).toEqual([]);
      },
    );

    it.each(["a", "b"] as const)(
      "preserves the sibling pre-original retraction on deletion of %s",
      async (deleted) => {
        const { b } = await splitCredentials();
        const send = destinationCopies(b);
        const body = "@unc implement task";
        const raw = comment(991, 990, body);
        for (const destination of ["a", "b"] as const) {
          const copy = await send(destination, "retract", {
            ...raw,
            action: "deleted",
            comment: { id: 990, body, updated_at: "2026-10-20T10:01:00.000Z", user: actor },
          });
          await settleDestinationCopy(copy.id, first.db, "followup", "staged_awaiting_original");
        }
        const survivor = deleted === "a" ? "b" : "a";
        const original = await send(survivor, "survivor", raw);
        const caller = createRemoteAutomation(first.db).deletion.procedures.project.createCaller(
          browserContext(),
        );
        expect(await caller.deleteForAccount({ accountId, id: deleted })).toMatchObject({
          status: "deleting",
        });
        const [slot] = await first.db.select().from(integrationSubjects);
        expect(slot?.winningContent?.stagingAuthority).toMatchObject({ projectId: survivor });
        expect(slot?.winningContent?.otherForgeMutations).toBeUndefined();
        await settleDestinationCopy(original.id, second.db, "ignored", "tombstoned");
        expect(await first.db.$count(tasks)).toBe(0);
      },
    );

    it.each(["a", "b"] as const)(
      "applies only the latest signed edit for the destination that wins the original (%s)",
      async (winner) => {
        const { a, b } = await splitCredentials();
        const send = destinationCopies(b);
        const other = winner === "a" ? "b" : "a";
        const originalBody = "@unc implement the original checklist";
        const winnerBody = "@unc implement the winning destination's checklist";
        const otherBody = "@unc implement the other destination's newer checklist";
        const staleBody = "@unc implement the winning destination's superseded checklist";
        const raw = comment(991, 990, originalBody);
        function edit(body: string, minute: number, previous: string): JsonObject {
          return {
            ...raw,
            action: "edited",
            comment: { id: 990, body, updated_at: `2026-10-20T10:0${minute}:00.000Z`, user: actor },
            changes: { body: { from: previous } },
          };
        }

        const copy = await send(other, "original", raw);
        const foreignEdit = await send(
          other,
          "newest-foreign-edit",
          edit(otherBody, 3, winnerBody),
        );
        await settleDestinationCopy(
          foreignEdit.id,
          first.db,
          "followup",
          "staged_awaiting_original",
        );
        const ownEdit = await send(winner, "latest-local-edit", edit(winnerBody, 2, staleBody));
        const accepted = await settleDestinationCopy(
          ownEdit.id,
          second.db,
          "followup",
          "staged_awaiting_original",
        );
        const acceptedRevision = must(accepted.appliedRevision, "staged local revision");
        const staleEdit = await send(winner, "stale-local-edit", edit(staleBody, 1, originalBody));
        await settleDestinationCopy(staleEdit.id, first.db, "ignored", "stale_revision");
        expect(await first.db.select().from(integrationSubjects)).toMatchObject([
          { taskId: null, canonicalDeliveryId: null, tombstone: false },
        ]);
        expect(await aliases()).toEqual([]);
        expect(await first.db.select().from(tasks)).toEqual([]);

        const original = await send(winner, "original", raw);
        const created = await settleDestinationCopy(original.id, first.db, "created", null);
        const task = await assertCreated(winner === "a" ? a : b);
        expect(created.taskId).toBe(task.id);
        expect(task.content).toBe(winnerBody);
        await settleDestinationCopy(copy.id, second.db, "deduped", "forge_semantic_duplicate");
        expect(await deliveries()).toHaveLength(5);
        expect(await first.db.select({ id: tasks.id, content: tasks.content }).from(tasks)).toEqual(
          [{ id: task.id, content: winnerBody }],
        );
        expect(await first.db.select().from(integrationSubjects)).toMatchObject([
          {
            taskId: task.id,
            canonicalDeliveryId: original.id,
            winningRevision: acceptedRevision,
            tombstone: false,
          },
        ]);
        expect(await aliases()).toMatchObject([
          { taskId: task.id, actionResult: { version: 2, receiptId: original.receiptId } },
        ]);
        expect(await first.db.select().from(taskInputMailbox)).toEqual([]);
        expect(await first.db.select().from(taskEffects)).toEqual([]);
      },
    );

    function arbitrationKey(kind: "conversation" | "subject" | "occurrence", value: string) {
      return JSON.stringify(["forge-routing-v1", accountId, "github", origin, repoId, kind, value]);
    }

    it("locks the mutable subject before the occurrence while a signed edit races the original", async () => {
      const row = await remote("a", "ra", "shared");
      await installApp(["a"]);
      const a = await activate(row);
      const raw = comment(67, 359, "@unc implement original text");
      expect((await signedNative("original-inbound", raw)).status).toBe(200);
      const original = must((await deliveries())[0], "original attempt");
      const edit = {
        ...raw,
        action: "edited",
        comment: {
          id: 359,
          user: actor,
          body: "@unc implement amended text",
          updated_at: "2026-10-20T10:01:00.000Z",
        },
        changes: { body: { from: "@unc implement original text" } },
      };
      expect((await signedDirect(a, "edited-inbound", edit)).status).toBe(200);
      const edited = must(
        (await deliveries()).find(({ id }) => id !== original.id),
        "edit attempt",
      );
      const [rowEvidence] = await first.db
        .select()
        .from(integrationInbox)
        .where(eq(integrationInbox.id, edited.inboxId));
      const inbox = must(rowEvidence, "edit inbox");
      const editedEvidence = forgeRoutingEvidenceSchema.parse(inbox.accessTarget.frozen);
      const [originalEvidence] = await first.db
        .select()
        .from(integrationInbox)
        .where(eq(integrationInbox.id, original.inboxId));
      expect(originalEvidence).toMatchObject({
        subjectKey: inbox.subjectKey,
        conversationKey: inbox.conversationKey,
      });
      const subject = arbitrationKey("subject", must(inbox.subjectKey, "stable mutable subject"));
      const conversation = arbitrationKey(
        "conversation",
        must(inbox.conversationKey, "repository conversation"),
      );
      const occurrence = arbitrationKey("occurrence", editedEvidence.routing.semanticId);
      const keeper = await env.session("mutable subject gate");
      await keeper.query("select pg_advisory_lock(hashtextextended($1, 0))", [subject]);
      const processingEdit = processStagedForgeDelivery(first.db, edited.id);
      const editResult = Promise.allSettled([processingEdit]);
      const finishEdit = barrier();
      let originalResult: Promise<PromiseSettledResult<void>[]> | undefined;
      try {
        expect(await env.waitUntilBlocked(first, { operation: processingEdit })).toContain(
          keeper.pid,
        );
        const [proof] = await env.readCommitted<{
          advisory: boolean;
          conversation_free: boolean;
          occurrence_free: boolean;
        }>(
          `select wait_event='advisory' and query ilike '%pg_advisory_xact_lock%' as advisory,
            pg_try_advisory_xact_lock(hashtextextended($2, 0)) as conversation_free,
            pg_try_advisory_xact_lock(hashtextextended($3, 0)) as occurrence_free
            from pg_stat_activity where pid=$1`,
          [first.pid, conversation, occurrence],
        );
        expect(proof).toEqual({ advisory: true, conversation_free: false, occurrence_free: true });
        const processingOriginal = processStagedForgeDelivery(second.db, original.id, {
          beforeCreateApplication: () => finishEdit.wait,
        });
        originalResult = Promise.allSettled([processingOriginal]);
        expect(await env.waitUntilBlocked(second, { operation: processingOriginal })).toContain(
          first.pid,
        );
      } finally {
        await keeper.query("select pg_advisory_unlock(hashtextextended($1, 0))", [subject]);
        const results = await editResult;
        finishEdit.release();
        if (originalResult)
          expect(await originalResult).toEqual([{ status: "fulfilled", value: undefined }]);
        expect(results).toEqual([{ status: "fulfilled", value: undefined }]);
      }
      const task = await assertCreated(a);
      expect(task.content).toContain("amended text");
      expect(await first.db.select().from(tasks)).toHaveLength(1);
      expect(await first.db.select().from(integrationSubjects)).toMatchObject([
        { taskId: task.id, tombstone: false },
      ]);
      expect(await first.db.select().from(taskInputMailbox)).toEqual([]);
      expect(await first.db.select().from(taskEffects)).toEqual([]);
      expect(await aliases()).toMatchObject([{ taskId: task.id }]);
    });

    it.each(["comment.created", "pr.updated"] as const)(
      "serializes two eligible keys into one repository occurrence (%s)",
      async (event) => {
        const { a, b } = await splitCredentials(event);
        const payload =
          event === "pr.updated"
            ? pullRequest(itemRepo, headSha, "@unc implement exactly once")
            : comment(70, 401, "@unc implement exactly once");
        const transportEvent = event === "pr.updated" ? "pull_request" : "issue_comment";
        expect((await signedNative("race-app", payload, 42, transportEvent)).status).toBe(200);
        expect((await signedDirect(b, "race-pat", payload, transportEvent)).status).toBe(200);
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
        const winnerInbox = must(
          (
            await first.db
              .select()
              .from(integrationInbox)
              .where(eq(integrationInbox.id, native.inboxId))
          )[0],
          "winner inbox",
        );
        const evidence = forgeRoutingEvidenceSchema.parse(winnerInbox.accessTarget.frozen);
        const locks = [
          arbitrationKey("conversation", must(winnerInbox.conversationKey, "conversation")),
          ...(winnerInbox.subjectKey ? [arbitrationKey("subject", winnerInbox.subjectKey)] : []),
          arbitrationKey("occurrence", evidence.routing.semanticId),
        ];
        const keeper = await env.session("alias gate");
        const gate = await installTriggerGate(
          keeper,
          "integration_receipts",
          "INSERT",
          "new.connection_key LIKE 'forge-routing-repo-v1:%'",
        );
        await gate.close();
        const winner = processStagedForgeDelivery(first.db, native.id);
        const running = [Promise.allSettled([winner])];
        try {
          expect(await env.waitUntilBlocked(first, { operation: winner })).toContain(keeper.pid);
          // The account row cannot explain holders on these advisory keys.
          expect(
            await keeper.query<{ acquired: boolean }>(
              "select pg_try_advisory_xact_lock(hashtextextended(key, 0)) as acquired from jsonb_array_elements_text($1::jsonb) as k(key)",
              [JSON.stringify(locks)],
            ),
          ).toEqual(locks.map(() => ({ acquired: false })));
          const contender = processStagedForgeDelivery(second.db, directPat.id);
          running.push(Promise.allSettled([contender]));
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
          const results = (await Promise.all(running)).flat();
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
            actionResult: {
              version: 2,
              receiptId: native.receiptId,
              projectId: "a",
              remoteId: "ra",
            },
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
        expect(effects).toEqual([]);
        expect(await (await signedNative("race-app", payload, 42, transportEvent)).json()).toEqual({
          status: "duplicate",
        });
        expect(await (await signedDirect(b, "race-pat", payload, transportEvent)).json()).toEqual({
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
      },
    );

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
