import { hasRuntimeDueWork } from "@/server/runtime/idle";
import { allocateProjectArtifactSerial } from "@/server/artifacts/project-serial";
import { directoryRouter } from "@/server/trpc/routers/directory";
import { instanceSettings } from "@/server/db/schema";
import { fakeStoredGithubApp } from "../helpers/fake-github-app";
import { encryptGithubAppSecret } from "@/server/app-secrets";
import {
  armLinkedPublication,
  branchProbe,
  tagReservationProbes,
  machineHistory,
  machinePlans,
  machineProbes,
} from "../helpers/machine-plans";
import { createForgeMachineJobs } from "@/server/integrations/forge/machine-jobs";
import { createForgeMachine as scheduledMachine } from "@/server/integrations/forge/machine";
import { executeDueWorkItem as executeMachine } from "@/server/scheduler/due-work";
import { createRepositoryRoot } from "@/server/trpc/repository-root";
import { readEnvelope } from "@/server/git/remote-hook-delivery";
import {
  expectMailboxRanges,
  expectTupleLock,
  expectExpiryAction,
  installRepairIndexes,
  measureRepair,
  reportCoverage,
  reportAdmission,
  measureDelivery,
  deliveryHistory,
  exhaustionHistory,
} from "../helpers/staged-repair-plans";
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
import { flushBackgroundWork } from "@/server/engine/background";
import { dispatchPendingInputsForAgent } from "@/server/engine/delivery";
import { settleTransportReceipt } from "@/server/engine/input-transport";
import { wakeScalarSuccessors } from "@/server/integrations/routing/owed-input";
import { withStagedDeliveryRunner } from "../helpers/staged-delivery-runner";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { and, eq, inArray, like, ne, sql } from "drizzle-orm";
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
import { WEBHOOK_EVENTS_VERSION } from "@/server/git/hook-policy";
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
import { taskRouter } from "@/server/trpc/routers/task";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import {
  drainTaskInputMailbox,
  createIntegrationMailboxJob,
  createStagedForgeMailboxJob,
} from "@/server/integrations/routing/mailbox";
import {
  runtimeSpawnAttemptFromEffect,
  runtimeWakeAttemptFromEffect,
} from "@/server/task-state/effects/runtime-spawn";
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
  PINNED_START_BRANCH_CHECK_CAPABILITY,
  type ControlPlaneToRuntimeMessage,
  controlPlaneToRuntimeMessageSchema,
  RUNTIME_PROTOCOL_VERSION,
  type ProviderOperation,
} from "@/server/runtime/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  accountIntegrationProjects,
  accountIntegrations,
  accounts,
  agents,
  artifacts,
  credentialAccounts,
  gitPushRequests,
  type InputTransportAttempt,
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
  workflows,
} from "@/server/db/schema";
import { lockAccountDeletionAuthority } from "@/server/db/account-deletion-authority";
import {
  expireRemoteHookDeliveries,
  recoverRemoteHookDeliveries,
  remoteHookDelivery,
} from "@/server/git/remote-hook-delivery";
import { canonicalJson } from "@/server/task-state/effective-launch";
import { handoffStagedForgeRepositoryFact } from "@/server/integrations/forge/staged-repository-facts";
import { digest, legacyOriginId } from "@/server/git/legacy-authority";
import type {
  RemoteHookConsumer,
  RemoteHookRetryEnvelope,
  RemoteHookTarget,
} from "@/server/git/remote-hook-contracts";
import { WebhookDeliveryConflictError } from "@/server/git/webhook-deliveries";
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

  // Prune HOT chains before building the probe indexes. Otherwise indcheckxmin
  // can keep them invisible while another database has an older snapshot.
  async function installInboxProbes(ddl: string) {
    await first.query("vacuum integration_inbox");
    await first.query(ddl);
  }

  async function remote(
    projectId: string,
    remoteId: string,
    repo: string,
    provider: "github" | "gitlab" = "github",
    repoId = "100",
    ownerId = accountId,
    gitlabOrigin = "https://gitlab.com",
  ) {
    await first.db
      .insert(projects)
      .values({ id: projectId, accountId: ownerId, slug: projectId })
      .onConflictDoNothing();
    const origin = provider === "github" ? "https://github.com" : gitlabOrigin;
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
    expect(rejected).toMatchObject({ status: "done", lastError: "rejected" });
    expect(rejected && readEnvelope(rejected).automationWitness?.integrationId).toBe(
      "installation",
    );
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
    const tagCommits = new Map<string, string>();
    let runtimeCommands: string[];
    let signingPermission: boolean;
    let launches:
      | {
          commandId: string;
          runtimeId: string;
          command: Extract<ControlPlaneToRuntimeMessage["command"], { type: "SpawnAgent" }>;
        }[]
      | undefined;
    let holdChecks:
      | { entered: ReturnType<typeof barrier>; resume: ReturnType<typeof barrier> }
      | undefined;
    let inputFrames: {
      runtimeId: string;
      command: Extract<ControlPlaneToRuntimeMessage["command"], { type: "SendInput" }>;
    }[];
    const inputTexts = () => inputFrames.map(({ command }) => command.text);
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
    let reconnect: (host?: Awaited<ReturnType<typeof createTestRuntime>>) => Promise<void>;
    let operations: { repoUrl: string; op: ProviderOperation }[];

    beforeEach(async () => {
      ensureRoutingProviders();
      stubFakeGithubAppEnv(vi.stubEnv);
      liveTag = headSha;
      tagCommits.clear();
      consumer = createForgeRemoteIngress();
      holdChecks = undefined;
      operations = [];
      pauseIdentity = undefined;
      acknowledgePost = false;
      visibility = "public";
      nextComment = undefined;
      markerResult = "found";
      runtimeCommands = [];
      signingPermission = false;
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
              ...(signingPermission ? { administration: "read" as const } : {}),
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
      reconnect = async (host = runtime) => {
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
            if (command.type === "SpawnAgent")
              launches?.push({ command, commandId, runtimeId: host.runtimeId });
            if (command.type === "SendInput")
              inputFrames.push({ runtimeId: host.runtimeId, command });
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
                ? {
                    sha: tagCommits.get(must(op.objectSha, "signed tag object")) ?? readHeadSha,
                    annotated: true,
                  }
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
                                  gitProvider:
                                    new URL(command.repoUrl).hostname === "gitlab.com"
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
                                    : op.type === "checkStartBranch"
                                      ? {
                                          signing:
                                            op.credentialMode === "existenceOnly"
                                              ? null
                                              : {
                                                  ok: true,
                                                  value: { requiresSignedCommits: false },
                                                },
                                          existence:
                                            op.credentialMode === "signingOnly"
                                              ? null
                                              : { ok: true, value: { exists: true } },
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
              ...host,
              version: "test",
              availableAdapters: [
                { id: "claude", name: "Claude", models: [{ id: "sonnet", efforts: [] }] },
              ],
              capabilities: [
                "repository-bound-reads-v1",
                "repository-bound-branches-v1",
                "settings-branch-proof-v1",
                ...PINNED_GITLAB_CI,
                PINNED_START_BRANCH_CHECK_CAPABILITY,
              ],
            }),
          ),
        );
        await ws.waitForAdmission();
        disconnectRuntime = async () => {
          ws.close();
          await socketClosed;
        };
        const session = must(authorityForRuntime(host.runtimeId), "ready test runtime");
        markRuntimeReady(host.runtimeId, session.connectionId, session.activeConnectionSeq);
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

    async function dispatchToPeer(agentId: number) {
      const outcome = await deferredPostCommitWork.run([], () =>
        dispatchPendingInputsForAgent(second.db, agentId, { throwOnDirectFailure: true }),
      );
      // "sent" means framed. The peer records SendInput before ACK, which settles in background.
      await flushBackgroundWork();
      return outcome;
    }

    async function settleReceived(attempt: InputTransportAttempt, verdict: "started" | "dropped") {
      const { runtimeId, command } = must(inputFrames.at(-1), "received SendInput");
      expect(command.agentId).toBe(String(attempt.agentId));
      const receipt = {
        runtimeId,
        agentId: Number(command.agentId),
        attemptId: must(command.deliveryAttemptId, "received delivery attempt"),
        executionGeneration: command.expectedExecutionGeneration,
        incarnation: command.expectedSpawnIncarnationId,
      };
      expect(attempt).toMatchObject({ ...receipt, phase: "possible_send" });
      await first.db.transaction((tx) => settleTransportReceipt(tx, { ...receipt, verdict }));
    }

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
      if (projectIds.length) await grantApp(projectIds, id);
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

    // Keep provider reads live while the selected execution host cannot admit Start.
    function offlineExecution() {
      return createTestRuntime(first.db, { accountId });
    }

    async function releaseExecution(
      host: Awaited<ReturnType<typeof offlineExecution>>,
      taskId: string,
    ) {
      expect(
        await first.query(
          "select s.phase,t.runtime_id,t.auto_start_requested_at is not null as requested from tasks t join task_states s on s.task_id=t.id where t.id=$1",
          [taskId],
        ),
      ).toEqual([{ phase: "setup", runtime_id: host.runtimeId, requested: true }]);
      expect(await first.db.$count(taskEffects, eq(taskEffects.taskId, taskId))).toBe(0);
      expect(await first.db.$count(agents, eq(agents.taskId, taskId))).toBe(0);
      await disconnectRuntime();
      await reconnect(host);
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
      ["Pipeline Hook", "history100"],
      ["Pipeline Hook", "history10000"],
      ["Pipeline Hook", "cleanup"],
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
        const add = async (number: number, mr: number, owner = binding) => {
          const id = ulid();
          await first.db.transaction((tx) =>
            createTaskWithLifecycle(tx, {
              task: withTaskExecutionPolicy({
                id,
                projectId: owner.target.projectId,
                number,
                slug: "owner-" + number,
                title: "MR owner",
                content: "CI recovery",
                kind: "regular",
                workflowId: owner.workflowId,
                runtimeId,
                remoteId: owner.target.remoteId,
                baseBranch,
                createdBy: userId,
                ...taskCreationPolicy({ product: "code" }),
              }),
              commandId: "create:" + id,
              ingress: "browser",
              receipt: { scope: "project", scopeId: owner.target.projectId },
              beforeLifecycleEvent: async (ownerTx) => {
                await ownerTx.insert(artifacts).values({
                  ...(await allocateProjectArtifactSerial(ownerTx, id)),
                  id: randomUUID(),
                  taskId: id,
                  type: "pr",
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
        if (mode === "history100" || mode === "history10000") {
          const size = mode === "history100" ? 100 : 10000;
          consumer = createForgeRemoteIngress({ stageVerified });
          const { reconcilePinnedCiDemand } = await import("@/server/integrations/forge/ci-demand");
          await reconcilePinnedCiDemand(first.db, original);
          await first.query(
            `update artifacts set ref_data=jsonb_set(ref_data,'{headSha}',to_jsonb(repeat('b',40))) where task_id=$1`,
            [peerTask],
          );
          const sibling = await remote("b", "rb", "shared", "gitlab");
          await installPat(sibling);
          const other = await activate(sibling);
          const observer = await add(3, 12, other);
          const { seedSubmittedResult } = await import("../helpers/result-fixtures");
          const { resultItems, resultAttemptPublications } = await import("@/server/db/schema");
          await first.db.insert(agents).values({
            taskId: observer,
            runtimeId,
            roleId: "b-coordinator",
            state: "unknown",
            agentConfig: { type: "claude", model: "sonnet" },
            worktreePath: "",
            branchName: headBranch,
            wireName: "coordinator",
          });
          await first.query("update task_states set phase='execute' where task_id=$1", [observer]);
          const { resultId, attemptId } = await seedSubmittedResult(first.db, observer, "ready");
          const linkedBranch = 'review/"quoted"-é';
          const primaryItemId = randomUUID();
          await first.db.insert(resultItems).values({
            id: primaryItemId,
            projectId: "b",
            attemptId,
            position: 0,
            registeredType: "repository_snapshot",
            role: "primary",
            title: "code",
            displayMetadata: {},
            snapshotSourceTaskId: observer,
            snapshotBranch: linkedBranch,
            snapshotHeadSha: headSha,
            snapshotProvider: "gitlab",
          });
          await first.db.insert(resultAttemptPublications).values({
            id: randomUUID(),
            projectId: "b",
            taskId: observer,
            resultId,
            attemptId,
            primaryItemId,
            provider: "gitlab",
            providerPullRequestId: "112",
            providerPullRequestNumber: 12,
            providerPullRequestUrl: row.target.repoUrl + "/-/merge_requests/12",
            baseBranch,
            headBranch: linkedBranch,
            submittedHeadSha: headSha,
            publicationCommandId: randomUUID(),
          });
          const linked = await armLinkedPublication(
            first,
            accountId,
            observer,
            sibling.target.repoUrl,
          );
          await first.query(
            `update integration_inbox i set access_target=jsonb_set(i.access_target,'{frozen,gitlabCiProof}',jsonb_build_object('head',h.id,'mr',12,'requestId','112','revision',h.demand_revision,'pipelineId','98'))
           from integration_inbox_deliveries d,forge_ci_head_states h where d.id=$1 and d.inbox_id=i.id and h.head_sha=$2`,
            [linked, headSha],
          );
          await first.query(
            `update artifacts a set ref_data=jsonb_set(ref_data,'{gitlabCiProof}',jsonb_build_object('head',h.id,'mr',a.pr_number,'requestId',a.ref_data->>'providerId','revision',h.demand_revision,'pipelineId','99')) from forge_ci_head_states h where a.task_id=$1`,
            [observer],
          );
          await first.query(
            `insert into tasks(id,slug,project_id,number,workflow_id,title,content,execution_policy,created_by,remote_id)
            select 'hist-'||n,'hist-'||n,project_id,n+100,workflow_id,title,content,execution_policy,created_by,remote_id from tasks cross join generate_series(1,$1::int)n where id=$2`,
            [size, original],
          );
          await first.query(
            `with e as (
            insert into events(id,task_id,event_type,source,payload,lifecycle_subject_kind,lifecycle_task_id)
            select lpad((20000000+n)::text,26,'0'),'hist-'||n,'TaskStateChanged','system','{}','task','hist-'||n from generate_series(1,$1::int)n returning id,task_id)
            insert into task_states(task_id,lifecycle_version,cycle,phase,outcome,closure_cause,plan_gate,assess_mode,phase_changed_at,finished_at,last_lifecycle_event_id,last_lifecycle_subject_kind)
            select e.task_id,1,1,'closed','abandoned','user',s.plan_gate,s.assess_mode,now(),now(),e.id,'task' from e cross join task_states s where s.task_id=$2`,
            [size, original],
          );
          await first.query(
            `with reserved as (
             update project_artifact_serials set value=value+$1::int
             where project_id=(select project_id from artifacts where task_id=$2)
             returning project_id,value
           )
           insert into artifacts(id,task_id,project_id,seq,type,pr_number,pr_url,ref_data)
           select 'hist-'||n,'hist-'||n,project_id,value-n+1,type,pr_number,pr_url,ref_data from artifacts join reserved using(project_id) cross join generate_series(1,$1::int)n where task_id=$2`,
            [size, original],
          );
          await first.query(
            `insert into forge_ci_head_states select (jsonb_populate_record(null::forge_ci_head_states,to_jsonb(h)||jsonb_build_object('id',gen_random_uuid(),'head_sha',md5(n::text)||'00000000'))).* from forge_ci_head_states h cross join generate_series(1,$1::int)n where h.head_sha=$2`,
            [size, headSha],
          );
          await first.query(
            `insert into integration_inbox(account_id,provider,connection_key,occurrence_id,payload_hash,event_class,event_type,actor,envelope,payload,received_at,access_target,task_id)
          select $1,'gitlab','forge_machine:request:v1','hist-'||n,repeat('a',64),'provider_state_fact','gitlab.pr.state','{}','{}',
            jsonb_build_object('remoteId','ra','sha',$2::text,'designationId','old-'||n,'number',12,'requestId','112'),now(),
            jsonb_build_object('frozen',jsonb_build_object('gitlabCiProof',jsonb_build_object('pipelineId','past-'||n))),'hist-'||n
            from generate_series(1,$3::int)n`,
            [accountId, headSha, size],
          );
          for (const indexed of [false, true]) {
            if (indexed)
              await installInboxProbes(`
            create index probe_request_pipeline on integration_inbox(account_id,(access_target#>>'{frozen,gitlabCiProof,pipelineId}')) where connection_key='forge_machine:request:v1' and provider='gitlab';
            create index probe_request_clock on integration_inbox(account_id,(access_target#>>'{frozen,gitlabCiProof,clockId}')) where connection_key='forge_machine:request:v1' and provider='gitlab';
            create index probe_witness on forge_ci_head_states using gin(pr_witnesses jsonb_path_ops);
            create index probe_pipeline on artifacts((ref_data#>>'{gitlabCiProof,pipelineId}')) where type='pr';
            create index probe_clock on artifacts((ref_data#>>'{gitlabCiProof,clockId}')) where type='pr';`);
            await first.query(
              "analyze tasks; analyze task_states; analyze artifacts; analyze forge_ci_head_states; analyze integration_inbox",
            );
            const tagLabel = "gitlab-tag-" + size + "-" + indexed;
            const tag = await measureRepair(first, "hosted", () =>
              signedDirect(
                row,
                tagLabel,
                {
                  project: { id: 100, web_url: row.target.repoUrl },
                  ref: "refs/tags/" + tagLabel,
                  after: "e".repeat(40),
                  checkout_sha: "e".repeat(40),
                },
                "Tag Push Hook",
              ),
            );
            expect(tag.result.status).toBe(200);
            reportAdmission(tag.plans, tagLabel, indexed && size === 10000);
            for (const test of ["miss", "proof", "linked", "fallback"]) {
              const id =
                test === "linked" ? 98 : test === "proof" ? 99 : test === "fallback" ? 101 : 102;
              const sha = test === "fallback" ? headSha : "d".repeat(40);
              const raw = {
                project_id: 100,
                project: { id: 100, web_url: row.target.repoUrl },
                object_kind: "pipeline",
                object_attributes: {
                  id,
                  sha,
                  ...(test === "miss" ? { source_sha: sha } : {}),
                  status: "failed",
                  ref: headBranch,
                },
              };
              const label = ["pipeline", size, indexed, test].join("-");
              if (indexed)
                await first.query(
                  "delete from integration_inbox where connection_key='forge_staged_fact:v1'",
                );
              const { result, plans } = await measureRepair(first, "hosted", () =>
                signedDirect(row, label, raw, "Pipeline Hook"),
              );
              expect(result.status).toBe(200);
              reportAdmission(plans, label, indexed && size === 10000);
              const [fact] = await first.query<{ recipients: { taskId: string }[] }>(
                "select access_target#>'{frozen,machine,recipients}' recipients from integration_inbox where connection_key='forge_staged_fact:v1' and access_target#>'{frozen,machine}' is not null order by created_at desc limit 1",
              );
              expect(fact?.recipients.map((r) => r.taskId).sort()).toEqual(
                test === "miss"
                  ? []
                  : test === "fallback"
                    ? [original, peerTask].sort()
                    : [original],
              );
              if (test === "linked" || test === "proof")
                expect(fact?.recipients).toMatchObject([
                  {
                    taskId: original,
                    sha: headSha,
                    requests: [{ number: 12, requestId: "112" }],
                    pipelineBinding: { id: String(id), mr: 12, requestId: "112" },
                  },
                ]);
            }
          }
          return;
        }
        const { observeCiView } = await import("../helpers/forge-state");
        if (resident) {
          const { reconcilePinnedCiDemand } = await import("@/server/integrations/forge/ci-demand");
          await reconcilePinnedCiDemand(first.db, original);
          await first.query(`update forge_ci_head_states set covered_demand_revision=demand_revision, due_at=null, inventory_status='failed',
            pr_witnesses='[{"prNumber":12,"pipelineSha":null},{"prNumber":13,"pipelineSha":null}]'`);
          await first.query(
            `update artifacts a set ref_data=jsonb_set(ref_data,'{gitlabCiProof}',jsonb_build_object('head',h.id,'mr',a.pr_number,'requestId',a.ref_data->>'providerId','revision',h.demand_revision,'status','failed')) from forge_ci_head_states h where a.type='pr'`,
          );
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
          const { reconcilePinnedCiDemand } = await import("@/server/integrations/forge/ci-demand");
          await reconcilePinnedCiDemand(first.db, original);
          await first.query(
            `update artifacts a set ref_data=jsonb_set(ref_data,'{gitlabCiProof}',jsonb_build_object('head',h.id,'mr',a.pr_number,'requestId',a.ref_data->>'providerId','revision',h.demand_revision,'pipelineId','99')) from forge_ci_head_states h where a.type='pr' and (a.pr_number=12 or $1)`,
            [mode === "ambiguous"],
          );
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
                ...(["common", "cleanup", "missing-mr"].includes(mode)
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
        if (mode === "cleanup") {
          expect((await send()).status).toBe(200);
          const fact = () =>
            first.query(
              "select access_target#>'{frozen,machine,recipients}' recipients, access_target#>>'{frozen,completion,kind}' completion from integration_inbox where connection_key='forge_staged_fact:v1'",
            );
          expect(await fact()).toMatchObject([
            {
              recipients: [original, peerTask].sort().map((taskId) => ({ taskId })),
              completion: null,
            },
          ]);
          await add(3, 14);
          const requests = () =>
            first.query(
              "select task_id from integration_inbox where connection_key='forge_machine:request:v1'",
            );
          for (const closed of [false, true]) {
            if (closed)
              await first.query(
                "update task_states set phase='closed', outcome='abandoned', closure_cause='user', finished_at=now() where task_id=$1",
                [original],
              );
            await second.query("begin");
            try {
              await second.query("select id from tasks where id=$1 for update", [original]);
              await recoverMachineFacts(first.db);
              expect(await fact()).toMatchObject([{ completion: closed ? "handed_off" : null }]);
              expect(await requests()).toEqual(closed ? [{ task_id: peerTask }] : []);
              expect(
                await first.query("select head_sha,terminal_demand from forge_ci_head_states"),
              ).toEqual(closed ? [{ head_sha: headSha, terminal_demand: false }] : []);
            } finally {
              await second.query("rollback");
            }
          }
          await recoverMachineFacts(first.db);
          expect(await requests()).toEqual([{ task_id: peerTask }]);
          return;
        }
        const expires = mode.includes("expired-");
        const expire = () =>
          first.query(
            "update account_integrations set config=jsonb_set(config,'{expiresAt}',to_jsonb('2000-01-01T00:00:00.000Z'::text)) where id=$1",
            [patId],
          );
        if (expires) {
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
            await first.query("update artifacts set ref_data=ref_data-'gitlabCiProof'");
          consumer = current;
        } else expect((await send()).status).toBe(200);
        await add(3, 12);
        if (expires)
          await first.query(
            "update account_integrations set config=jsonb_set(config,'{expiresAt}','null'::jsonb) where id=$1",
            [patId],
          );
        else if (exact) await recover("gitlab-local:" + digest([generation, "synthetic"]));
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
            expect(
              await (
                await import("@/server/integrations/forge/ci-gitlab")
              ).signedHints(first.db, claim.row),
            ).toMatchObject([{ id: "97", mr: 12, mrPipelineRequestId: "112" }]);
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
          const sent = await peerView.fresh();
          expect(sent?.ciOutcomeHandoff).toEqual({ headSha, stage: "sending" });
          expect(peerView.frames).toMatchObject([
            {
              fromVersion: peerView.initial?.version,
              toVersion: sent?.version,
              entity: { ciOutcomeHandoff: sent?.ciOutcomeHandoff },
            },
          ]);
          expect(
            await first.query(
              "select ref_data#>>'{gitlabCiScope,status}' status from artifacts where task_id=$1",
              [original],
            ),
          ).toEqual([{ status: "success" }]);
          return;
        }
        if (mode === "common" || exact) {
          expect(
            await first.query("select terminal_demand,pr_witnesses from forge_ci_head_states"),
          ).toMatchObject([
            { terminal_demand: false, pr_witnesses: [{ prNumber: 12, pipelineSha: null }] },
          ]);
          expect(
            await first.query(
              "select access_target#>>'{frozen,machine,terminalPipelineId}' id,access_target#>>'{frozen,machine,ciHint,mr}' mr from integration_inbox where connection_key='forge_staged_fact:v1'",
            ),
          ).toEqual([{ id: "99", mr: mode === "common" ? null : "12" }]);
        } else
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
          expect(result?.terminal_demand).toBe(false);
          expect(
            await first.query(
              "select id from integration_inbox where access_target#>'{frozen,machine,ciHint}' is not null",
            ),
          ).toHaveLength(1);
          expect(result?.due_at).toBeInstanceOf(Date);
          const peer = await first.query(
            "select pr_number from artifacts where ref_data#>>'{gitlabCiProof,status}'='empty'",
          );
          if (mode === "common") {
            expect(peer).toEqual([]);
            expect(operations.map((r) => r.op)).toContainEqual(
              expect.objectContaining({
                type: "readCommitChecks",
                pullRequestNumber: 13,
                retainedPipelineIds: ["99"],
              }),
            );
          } else expect(peer).toEqual([{ pr_number: 13 }]);
        }
      },
    );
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
      // The provider socket stays available for signed recovery while the
      // loop's pinned execution host is genuinely disconnected.
      const execution = await createTestRuntime(first.db, { accountId });
      const binding = await activate(row, "comment.created", { runtimeId: execution.runtimeId });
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
      await recover("gitlab-local:" + digest([generation, "91"]));
      await processPending();
      expect(await first.db.$count(tasks), await reportDeliveries()).toBe(1);
      const task = await assertCreated(binding);
      expect(task.autoStartRequestedAt).not.toBeNull();
      expect(await first.db.$count(agents)).toBe(0);
      expect(await first.db.$count(pendingAgentInputs)).toBe(0);
      await disconnectRuntime();
      launches = [];
      await reconnect(execution);
      const startWork: DeferredPostCommitWork[] = [];
      expect(
        await deferredPostCommitWork.run(startWork, () => startRoutedTask(second.db, task.id)),
      ).toBe("started");
      for (const work of startWork) await work.run(first.db);
      expect(launches).toMatchObject([
        {
          runtimeId: execution.runtimeId,
          command: {
            taskId: task.id,
            gitConfig: { repoUrl: row.target.repoUrl, verifiedOwner: { repositoryId: repoId } },
          },
        },
      ]);
      expect(await first.db.select().from(pendingAgentInputs)).toMatchObject([
        { taskId: task.id, dispatchGuard: { kind: "forge_assignment" } },
      ]);
      expect((await note(92)).status).toBe(200);
      await processPending();
      expect(await first.db.$count(taskInputMailbox), await reportDeliveries()).toBe(1);
      expect(await first.db.$count(tasks)).toBe(1);
    });

    function signedDirect(
      row: Remote,
      id: string,
      payload: JsonObject,
      event = "issue_comment",
      db = first.db,
    ) {
      const { projectId, remoteId } = row.target;
      const request =
        row.target.provider === "github"
          ? signed(row.url, directSecret, id, event, payload)
          : signedGitlab(row.url, id, event, payload);
      return receiveRemoteWebhook(
        request,
        row.isLegacy ? { kind: "legacy", projectId } : { kind: "remote", projectId, remoteId },
        {
          db,
          delivery: remoteHookDelivery,
          consumer,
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
      db: AppDb = first.db,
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
          db,
          loadCredentials: () => Promise.resolve(FAKE_GITHUB_APP_CREDENTIALS),
          receiveInstallation: createRemoteGithubAppInstallationReceiver({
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

    async function failAfterInboxInsert(body: () => Promise<void>, onlyRemote?: string) {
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
        runtimeId?: string;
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

    for (const provider of ["github", "gitlab"] as const) {
      it.each([
        "pre",
        "unsent",
        "sent",
        "recover",
        "takeover",
        "revoked",
        ...(provider === "github" ? ["withdraw" as const] : []),
      ] as const)("repository deletion " + provider + " %s prompt", async (mode) => {
        const h = await identityFixture(provider, { beforeArm: mode === "pre" });
        const id = mode === "recover" || mode === "unsent" || mode === "withdraw" ? "b" : "a";
        if (mode === "withdraw")
          await failAfterInboxInsert(async () => {
            expect((await h.send(872, "deleted")).status).toBe(500);
          });
        if (mode === "sent") await h.dispatch();
        if (mode === "recover" || mode === "revoked" || mode === "takeover") {
          await h.dispatch(false);
          await socketClosed;
          await reconnect();
          markerResult = "found";
          await first.query(
            "update integration_outbox set provider_checkpoint=jsonb_set(provider_checkpoint,'{reconcileAfter}','1'),reconcile_due_at=to_timestamp(1),provider_dispatch_lease_until=null,reconcile_retry_after=null",
          );
          if (mode === "revoked")
            await first.query(
              "update account_integrations set access_mode='selected_projects',access_revision=access_revision+1 where provider in ('github_app','git_pat'); delete from account_integration_projects where project_id='a'",
            );
        }
        await detachHook("r" + id);
        await first.query("update integration_outbox set provider_dispatch_lease_until=null");
        const remove = () =>
          createRemoteAutomation(first.db)
            .deletion.procedures.project.createCaller(browserContext())
            .deleteForAccount({ accountId, id });
        if (mode === "takeover") {
          await first.query(
            "update integration_outbox set provider_dispatch_lease_until=now()+interval '10 minutes'",
          );
          expect(await remove()).toEqual({ status: "deleting" });
          for (const remoteId of ["rb", "rc"]) await detachHook(remoteId);
          const take = () =>
            createRemoteAutomation(first.db)
              .deletion.procedures.account.createCaller(browserContext())
              .delete({ accountId });
          expect(await take()).toEqual({ status: "deleting" });
          await first.query(
            "update integration_outbox set provider_dispatch_lease_until=null,reconcile_retry_after=null; update hard_deletion_requests set due_at=to_timestamp(1),retry_not_before=null",
          );
          const reconciled = await take();
          if (reconciled.status === "deleting") {
            expect(
              await first.query("select status from integration_outbox"),
              JSON.stringify(operations.map((x) => x.op.type)),
            ).toEqual([{ status: "sent" }]);
            // Positive recovery still owns its read lease until the frame window closes.
            await first.query(
              "update integration_outbox set provider_dispatch_lease_until=null; update hard_deletion_requests set due_at=to_timestamp(1),retry_not_before=null",
            );
            expect(await take()).toEqual({ status: "deleted" });
          }
          expect(operations.filter((x) => x.op.type === "postComment")).toHaveLength(1);
          expect(operations.filter((x) => x.op.type === "findCommentByMarker")).toHaveLength(1);
          expect(
            await first.query(
              "select id from forge_identity_prompts union all select id from integration_outbox",
            ),
          ).toEqual([]);
          return;
        }
        let result = await remove();
        if (mode === "revoked") {
          expect(result.status).toBe("deleting");
          expect((await h.journal()).status).toBe("unconfirmed");
          expect(operations.some((x) => x.op.type === "findCommentByMarker")).toBe(false);
          return;
        }
        if (result.status === "deleting") {
          await first.query(
            "update integration_outbox set provider_dispatch_lease_until=null,reconcile_retry_after=null",
          );
          await first.query(
            "update hard_deletion_requests set due_at=to_timestamp(1),retry_not_before=null",
          );
          result = await remove();
        }
        expect(
          result,
          JSON.stringify({
            ops: operations.map((x) => x.op.type),
            work: await first.query("select status,last_error_code from integration_outbox"),
          }),
        ).toEqual({ status: "deleted" });
        const posted = mode === "sent" || mode === "recover";
        expect(operations.filter((x) => x.op.type === "postComment")).toHaveLength(posted ? 1 : 0);
        expect(await first.query("select id from integration_outbox")).toEqual([]);
        expect(
          await first.query("select id from integration_inbox where id=$1", [h.held.inboxId]),
        ).toEqual([]);
        expect(
          await first.query("select state,coordinates,outbox_op_id from forge_identity_prompts"),
        ).toEqual(
          posted
            ? [
                {
                  state: "sent",
                  coordinates: { retired: provider, expiresAt: expect.any(String) as string },
                  outbox_op_id: null,
                },
              ]
            : [],
        );
        expect(
          await first.query(
            "select tombstone from integration_subjects where winning_content ? 'retiredOriginal'",
          ),
        ).toEqual(mode === "pre" ? [] : [{ tombstone: mode === "withdraw" }]);
        if (id === "a" && mode !== "pre") {
          expect((await h.send(872, "create", h.c, undefined, "another-copy")).status).toBe(200);
          await processPending();
          expect(await first.query("select id from integration_outbox")).toEqual([]);
        }
      });
    }

    it("retires only the unelected destination without a withdrawal", async () => {
      const h = await identityFixture("github", { beforeArm: true });
      await h.elect("c");
      expect((await h.send(872, "create", h.c, undefined, "independent")).status).toBe(200);
      expect((await deliveries()).map((d) => d.createProjectId).sort()).toEqual(["b", "c"]);
      await detachHook("rb");
      const remove = createRemoteAutomation(first.db).deletion.procedures.project.createCaller(
        browserContext(),
      );
      expect(await remove.deleteForAccount({ accountId, id: "b" })).toEqual({ status: "deleted" });
      await h.link();
      await processPending(second.db);
      await processPending();
      expect(await first.query("select project_id from tasks"), await reportDeliveries()).toEqual([
        { project_id: "c" },
      ]);
    });

    it.each(["author", "revision", "destination", "withdrawal worker first"] as const)(
      "limits pending withdrawal proof by %s",
      async (field) => {
        const h = await identityFixture("github", { beforeArm: true });
        const { hasRetraction } = await import("@/server/integrations/routing/mutation-origin");
        const deletion = deletionPayload();
        expect((await signedNative("withdraw", deletion)).status).toBe(200);
        const body = "@unc implement held command";
        const other = field === "author" ? { id: 78, login: "another", type: "User" } : actor;
        const changedDestination = field === "destination" || field === "withdrawal worker first";
        if (changedDestination) await h.elect("c");
        expect(
          (
            await signedDirect(h.b, "other-copy", {
              ...comment(65, 872, body),
              sender: other,
              comment: {
                body,
                id: 872,
                user: other,
                updated_at: field === "revision" ? "2026-10-20T10:00:15.000Z" : revisionTime,
              },
            })
          ).status,
        ).toBe(200);
        const proved = await first.db.transaction(async (tx) => {
          const originals = await tx
            .select({ i: integrationInbox, d: integrationInboxDeliveries })
            .from(integrationInbox)
            .innerJoin(
              integrationInboxDeliveries,
              eq(integrationInboxDeliveries.inboxId, integrationInbox.id),
            )
            .where(eq(integrationInbox.eventClass, "fresh"));
          const proofs = [];
          for (const row of originals) {
            proofs.push({
              original: row.d.id === h.held.id,
              withdrawn: await hasRetraction(tx, row),
            });
          }
          return proofs;
        });
        expect(proved).toEqual(
          expect.arrayContaining([
            { original: true, withdrawn: true },
            { original: false, withdrawn: false },
          ]),
        );
        if (changedDestination) {
          if (field === "withdrawal worker first") {
            const withdrawals = await first.query<{ id: string }>(
              "select d.id from integration_inbox_deliveries d join integration_inbox i on i.id=d.inbox_id where i.is_delete",
            );
            expect(withdrawals.length).toBeGreaterThan(0);
            for (const { id } of withdrawals) await processStagedForgeDelivery(second.db, id);
            expect((await deliveries()).find((d) => d.id === h.held.id)?.reason).toBe(
              "deleted_before_identity",
            );
          } else {
            await detachHook("ra");
            const remove = createRemoteAutomation(
              first.db,
            ).deletion.procedures.project.createCaller(browserContext());
            expect(await remove.deleteForAccount({ accountId, id: "a" })).toEqual({
              status: "deleted",
            });
          }
          await h.link();
          await processPending(second.db);
          await processPending();
          expect(
            await first.query("select project_id from tasks"),
            await reportDeliveries(),
          ).toEqual([{ project_id: "c" }]);
        }
      },
    );

    it.each(["remove-source", "withdraw-first", "original-first", "deletion-first"] as const)(
      "signed copies before workers: %s",
      async (mode) => {
        const h = await identityFixture("github", { beforeArm: true });
        const original = comment(65, 872, "@unc implement held command");
        expect((await signedNative("copies", original)).status).toBe(200);
        const pending = await deliveries();
        expect(pending.length).toBeGreaterThanOrEqual(3);
        if (mode !== "remove-source")
          expect((await signedNative("withdraw", deletionPayload())).status).toBe(200);
        if (mode === "original-first") {
          for (const row of pending) await processStagedForgeDelivery(second.db, row.id);
        }
        if (mode === "withdraw-first") await processPending();
        await detachHook("ra");
        const reconcile = () =>
          first.query("select * from github_app_installation_reconciles order by installation_id");
        const demand = await reconcile();
        const remove = createRemoteAutomation(first.db).deletion.procedures.project.createCaller(
          browserContext(),
        );
        expect(await remove.deleteForAccount({ accountId, id: "a" })).toEqual({
          status: "deleted",
        });
        expect(
          await first.query("select id from integration_inbox_deliveries where id=$1", [h.held.id]),
        ).toEqual([]);
        expect(await reconcile()).toEqual(demand);
        await h.link();
        await processPending(second.db);
        await processPending();
        if (mode === "remove-source") await assertCreated(h.selected);
        expect(await first.db.$count(tasks), await reportDeliveries()).toBe(
          mode === "remove-source" ? 1 : 0,
        );
        expect(await first.query("select id from integration_outbox")).toEqual([]);
      },
    );

    it.each(["github", "gitlab"] as const)("identity journey %s", async (provider) => {
      const host = await offlineExecution();
      const h = await identityFixture(provider, { runtimeId: host.runtimeId });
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
      await releaseExecution(host, task.id);
      launches = [];
      const work: DeferredPostCommitWork[] = [];
      expect(
        await deferredPostCommitWork.run(work, () => startRoutedTask(second.db, task.id)),
      ).toBe("started");
      expect(await first.db.select().from(pendingAgentInputs)).toMatchObject([
        { taskId: task.id, kind: "task_assignment", dispatchGuard: { kind: "forge_assignment" } },
      ]);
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
    it.each([
      ["original", "b"],
      ["deletion", "b"],
      ["original", "c"],
      ["deletion", "c"],
    ] as const)(
      "identity journey deletion before arm, %s first, frozen retry at %s",
      async (order, destination) => {
        const h = await identityFixture("github", { beforeArm: true });
        expect((await h.send(872, "deleted")).status).toBe(200);
        const deletion = must(
          (await deliveries()).find((d) => d.id !== h.held.id),
          "delete",
        );
        if (destination === "c") await h.elect("c");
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
          await first.query(
            "select tombstone from integration_subjects where winning_content ? 'retiredOriginal'",
          ),
          await reportDeliveries(),
        ).toEqual([{ tombstone: true }]);
        await agePrompts();
        await first.query("update integration_subjects set created_at=now()-interval '2 days'");
        await runTasklessExpiry(first.db, { tables: ["integration_subjects"] });
        await h.link();
        await recover("copy");
        await processPending();
        await runPrompt();
        expect(await first.query("select project_id from tasks"), await reportDeliveries()).toEqual(
          destination === "b" ? [] : [{ project_id: "c" }],
        );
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
        if (transport === "native")
          expect((await signedNative("deleted872", deletionPayload())).status).toBe(200);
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
        if (transport === "direct") await recover("deleted872");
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
        if (timing === "retry") {
          await failAfterInboxInsert(async () => {
            expect((await signedNative("del", deletionPayload())).status).toBe(500);
          });
          expect(
            await first.query("select id from webhook_deliveries where delivery_id='del'"),
          ).toEqual([]);
          expect((await signedNative("del", deletionPayload())).status).toBe(200);
        } else expect((await h.send(872, "deleted")).status).toBe(200);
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
          if (retry)
            await recover(
              provider === "github"
                ? "refused-copy"
                : "gitlab-local:" + digest([generation, "refused-copy"]),
            );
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
    it.each([
      { timing: "before", size: 0 },
      { timing: "after", size: 0 },
      { timing: "after", size: 100 },
      { timing: "after", size: 10000 },
    ])(
      "identity journey GitHub deletion admitted $timing expiry preserves the terminal receipt ($size)",
      async ({ timing, size }) => {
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
        if (size) expect(await first.db.$count(integrationOutbox)).toBe(1);
        await agePrompts();
        await first.query(
          "update integration_inbox_deliveries set due_at=now()-interval '1 second' where status='pending'",
        );
        if (size) {
          await repairHistory(size - 2);
          await measureRepair(second, size + " retained deletion", () =>
            processStagedForgeDelivery(second.db, deletion.id),
          );
          expect(
            await first.db.$count(
              integrationInboxDeliveries,
              eq(integrationInboxDeliveries.accountId, accountId),
            ),
          ).toBe(3);
        } else await processStagedForgeDelivery(second.db, deletion.id);
        await expectDisposition(copy, withdrawn);
        await expectDisposition(deletion, withdrawn);
        await expectDisposition(h.held, { decision: "refused", reason: "identity_expired" });
        expect(
          (await first.db.select().from(integrationSubjects))[0]?.winningContent?.retractedOriginal,
        ).toBeTruthy();
        await h.link();
        if (size) {
          expect(await first.db.$count(integrationOutbox)).toBe(0);
          expect(await first.db.$count(tasks, eq(tasks.projectId, "b"))).toBe(0);
          expect(await first.db.$count(tasks, eq(tasks.projectId, "c"))).toBe(0);
        } else {
          await processPending();
          expect(await first.db.$count(tasks)).toBe(0);
        }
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
        if (ordering === "native retry")
          expect((await signedNative("deleted872", deletionPayload())).status).toBe(200);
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
          if (ordering === "direct retry") await recover("deleted872");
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
    it.each([
      ["original", "github"],
      ["replacement", "gitlab"],
      ["task lock", "github"],
      ["delivery lock", "gitlab"],
    ] as const)("identity journey fences confirmed root %s on %s", async (mode, provider) => {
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
          while (!(await expired())) await new Promise<void>((resolve) => setImmediate(resolve));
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
    });
    it.each(["active", "already consumed"] as const)(
      "registered staged inbox observes a committed wake with %s work",
      async (kind) => {
        const h = await identityFixture("github", { beforeArm: true });
        await h.link();
        const { insertTaskWithBaselineState } = await import("../helpers/postgres-task-state");
        const taskId = await insertTaskWithBaselineState(
          first,
          { accountId, projectId: "b", userId, roleId: "b-coordinator", workflowId: "b-code" },
          { number: 99 },
        );
        // Put a real admitted occurrence in the durable scalar-predecessor deferral state.
        const [parked] = await first.db
          .update(integrationInboxDeliveries)
          .set({
            dueAt: null,
            failureOwnerTaskId: taskId,
            routingTrace: [{ step: "deferred", reason: "scalar_predecessor" }],
          })
          .where(eq(integrationInboxDeliveries.id, h.held.id))
          .returning();
        expect(parked?.status).toBe("pending");
        const read = async () => {
          const [row] = await second.db
            .select()
            .from(integrationInboxDeliveries)
            .where(eq(integrationInboxDeliveries.id, h.held.id));
          return must(row, "staged delivery");
        };
        await withStagedDeliveryRunner(env, async (worker) => {
          await worker.advance(1000);
          await worker.advance(2000);
          const rolledBack = new Error("producer rolled back");
          await expect(
            first.db.transaction(async (tx) => {
              expect(await wakeScalarSuccessors(tx, taskId)).toBe(true);
              throw rolledBack;
            }),
          ).rejects.toBe(rolledBack);
          await worker.advance(1000);
          expect((await read()).dueAt).toBeNull();
          expect(worker.scheduled).toEqual([1000, 3000]);

          const staged = barrier();
          const allowCommit = barrier();
          const producer = first.db.transaction(async (tx) => {
            expect(await wakeScalarSuccessors(tx, taskId)).toBe(true);
            staged.release();
            await allowCommit.wait;
          });
          const producerDone = Promise.allSettled([producer]);
          try {
            await Promise.race([staged.wait, producer]);
            await worker.advance(250);
            expect(worker.scheduled).toEqual([1000, 3000]);
            expect((await read()).dueAt).toBeNull();
          } finally {
            allowCommit.release();
            await producerDone;
          }
          await producer;
          expect((await read()).dueAt).not.toBeNull();
          expect(worker.scheduled).toEqual([1000, 3000]);
          const active = kind === "active";
          if (!active) {
            // A second owner may consume the armed row before the scheduled poll.
            await processStagedForgeDelivery(second.db, h.held.id);
            expect(await read()).toMatchObject({ status: "settled", claimToken: null });
          }
          await worker.advance(1);
          expect(worker.scheduled).toEqual([1000, 3000, 4250]);
          expect(worker.turns.at(-1)).toMatchObject({
            source: "scheduled",
            at: 4250,
            claimed: active ? [h.held.id] : [],
          });
          if (active) {
            await worker.firstCompletion;
            expect(await read()).toMatchObject({ status: "settled", claimToken: null });
            expect(worker.turns.at(-1)?.lockedClaim).toBe(true);
          }
          expect(worker.ran).toEqual(active ? [h.held.id] : []);
          expect(worker.completed).toEqual(worker.ran);
          if (active) await worker.advance(999);
          await worker.advance(2000);
          expect(worker.scheduled).toEqual(
            active ? [1000, 3000, 4250, 5250, 7250] : [1000, 3000, 4250, 6250],
          );
          expect(worker.turns.slice(1).map(({ source, at }) => [source, at])).toEqual(
            worker.scheduled.map((at) => ["scheduled", at]),
          );
          expect(worker.turns.at(-1)).toMatchObject({ source: "scheduled", claimed: [] });
          console.info("LIVE_STAGED_INBOX", kind, JSON.stringify(worker.turns));
        });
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
            const created = await createLoop(tx, authored, userId);
            if (event === "pr.updated") {
              const loops = await tx
                .select()
                .from(projectLoops)
                .where(eq(projectLoops.projectId, b.target.projectId))
                .orderBy(projectLoops.priority);
              const order = [
                created.id,
                ...loops.map((l) => l.id).filter((id) => id !== created.id),
              ];
              for (const [priority, id] of order.entries())
                await tx.update(projectLoops).set({ priority }).where(eq(projectLoops.id, id));
            }
            return created;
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
      pushSha = headSha,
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
        ...(await allocateProjectArtifactSerial(ownerTx, taskId)),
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
        headSha: pushSha,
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
      remoteId = "b",
    ) {
      const row = await remote("project", remoteId, "shared");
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
      const a = await remote("project", "a", "default", "github", "101");
      const [aRemote] = await first.db
        .select()
        .from(projectGitRemotes)
        .where(eq(projectGitRemotes.id, a.target.remoteId));
      await first.db.transaction((tx) =>
        setDefaultProjectRemote(tx, must(aRemote, "sibling default")),
      );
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

    it.each([100, 10000])(
      "hosted tag birth and interrupted reservation %i",
      { timeout: 180000 },
      async (size) => {
        const { b } = await preparePinnedPrOwner("comment.created", headSha);
        const live = createForgeRemoteIngress({ stageVerified });
        consumer = live;
        const { recoverTagReservations } = await import("@/server/integrations/forge/tag-stage");
        expect((await signedDirect(b, "seed", githubTag(), "push")).status).toBe(200);
        await first.query(
          `insert into integration_inbox(account_id,provider,connection_key,occurrence_id,payload_hash,event_class,event_type,actor,envelope,payload,received_at,access_target)
        select account_id,provider,connection_key,'past-'||n,payload_hash,event_class,event_type,actor,envelope,
          jsonb_set(payload,'{tag}',to_jsonb('past-'||n)),received_at,
          jsonb_set(jsonb_set(jsonb_set(access_target,'{frozen,interval}',to_jsonb(n+1)),'{frozen,revision,base}',to_jsonb('past-'||n)),'{frozen,completion}','{"kind":"handed_off","retainThroughMs":1}')
        from integration_inbox cross join generate_series(1,$1::int)n where event_type='github.tag.state'`,
          [size],
        );
        await first.query(
          `insert into integration_inbox(account_id,provider,connection_key,occurrence_id,subject_key,payload_hash,event_class,event_type,actor,envelope,payload,received_at,access_target)
        select account_id,provider,'forge-tag-prior:v1','change-'||n,access_target#>>'{frozen,repo}',payload_hash,event_class,event_type,actor,envelope,
          jsonb_build_object('interval',n),received_at,access_target
        from (select * from integration_inbox where event_type='github.tag.state' limit 1)s cross join generate_series(1,$1::int)n`,
          [size],
        );
        await first.query(
          `insert into webhook_deliveries(id,scope,remote_id,project_id,delivery_id,body_sha256,event,status,retry_repo_snapshot)
        select 'similar-'||n,'remote',remote_id,project_id,'similar-'||n,body_sha256,event,'failed',
         jsonb_set(retry_repo_snapshot,'{forgeRouting,machine,binding}',to_jsonb(gen_random_uuid()))
        from webhook_deliveries cross join generate_series(1,$1::int)n where delivery_id='seed'`,
          [size],
        );
        for (const indexed of [false, true]) {
          if (indexed)
            await installInboxProbes(`
          create index probe_stage_interval on integration_inbox((access_target#>>'{frozen,repo}'),((access_target#>>'{frozen,interval}')::int) desc nulls last) where connection_key='forge_staged_fact:v1';
          create index probe_change_interval on integration_inbox(subject_key,((payload->>'interval')::int) desc nulls last) where connection_key='forge-tag-prior:v1';
          create index probe_stage_base on integration_inbox(account_id,(access_target#>>'{frozen,revision,base}')) where connection_key='forge_staged_fact:v1';
          ${tagReservationProbes}`);
          await first.query("analyze integration_inbox; analyze webhook_deliveries");
          const label = "tags-" + size + "-" + indexed;
          const tag = (id: string) =>
            signedDirect(b, id, { ...githubTag(), ref: "refs/tags/" + id }, "push");
          consumer = Object.assign(() => Promise.reject(Error("stop after bind")), {
            firstBind: live.firstBind,
          });
          const orphan = label + "-orphan";
          const born = await measureRepair(first, "hosted", () => tag(label));
          expect(born.result.status).toBe(500);
          reportAdmission(born.plans, label + "-birth", indexed);
          expect((await tag(orphan)).status).toBe(500);
          await first.query("delete from webhook_deliveries where delivery_id=$1", [orphan]);
          const recovery = await measureRepair(first, "hosted", () =>
            recoverTagReservations(first.db),
          );
          reportAdmission(recovery.plans, label + "-recover", indexed);
          const state = (id: string) =>
            first.query(
              "select access_target#>>'{frozen,state}' state from integration_inbox where connection_key='forge_staged_fact:v1' and payload->>'tag'=$1",
              [id],
            );
          expect(await state(label)).toEqual([{ state: "reserved" }]);
          expect(await state(orphan)).toEqual([{ state: "discarded" }]);
          consumer = live;
          expect((await tag(label)).status).toBe(200);
          expect(await state(label)).toEqual([{ state: "admitted" }]);
          const release = githubRelease();
          release.release.target_commitish = "main";
          release.release.id = indexed ? 201 : 202;
          const released = await measureRepair(first, "hosted", () =>
            signedDirect(b, "release-" + label, release, "release"),
          );
          expect(released.result.status).toBe(200);
          reportAdmission(released.plans, label + "-release", indexed);
          expect(released.plans.some((p) => p.sql.includes("frozen,target,origin"))).toBe(true);
        }
      },
    );
    it("held tag preserves the history high-water mark beyond the newest stage tombstone", async () => {
      consumer = createForgeRemoteIngress({ stageVerified });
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
        expect((await signedDirect(b, tag, raw, "push")).status).toBe(200);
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

    describe.each(["provider", "scheduled"] as const)("%s retry succeeds first", (retry) => {
      it.each(["bare", "machine"] as const)(
        "signed GitLab %s retries the original bind independently of raw history",
        async (mode) => {
          const row = await remote("a", "ra", "shared", "gitlab");
          await installPat(row);
          await activate(row);
          const live =
            mode === "machine"
              ? createForgeRemoteIngress({ stageVerified })
              : createForgeRemoteIngress();
          const firstBind = vi.fn(must(live.firstBind, "first bind"));
          const id = "shared-id",
            event = "Tag Push Hook";
          const payload = {
            project: { id: 100, web_url: row.target.repoUrl },
            ref: "refs/tags/v1",
            after: headSha,
            checkout_sha: headSha,
            before: "0".repeat(40),
          };
          const raw = {
            ...direct(row, id),
            event,
            payload,
            bodySha256: createHash("sha256").update(JSON.stringify(payload)).digest("hex"),
          };
          expect(await remoteHookDelivery.ingest(first.db, raw, admit)).toBe("admitted");
          const history = await receipt(id);
          expect(await recoverRemoteHookDeliveries(first.db, live)).toEqual({
            retried: 0,
            failed: 0,
          });
          expect(await first.db.$count(integrationInbox)).toBe(0);
          consumer = Object.assign(() => Promise.reject(Error("stop after bind")), { firstBind });
          const send = () => signedDirect(row, id, payload, event);
          expect((await send()).status).toBe(500);
          const key = "gitlab-local:" + digest([generation, id]);
          const failed = await receipt(key);
          expect(failed.status).toBe("failed");
          expect(readEnvelope(failed)).toMatchObject({
            deliveryId: id,
            signedGitlabMessage: true,
            source: raw.source,
          });
          expect(readEnvelope(failed).forgeRouting).toBeDefined();
          expect((await send()).status).toBe(500);
          const retryable = await receipt(key);
          expect(retryable).toMatchObject({
            id: failed.id,
            retryRepoSnapshot: failed.retryRepoSnapshot,
            retryFence: failed.retryFence,
            retryAttempts: 2,
          });
          const admission = vi.fn(live);
          consumer = Object.assign(admission, { firstBind });
          if (retry === "provider") {
            expect(await (await send()).json()).toEqual({ status: "admitted" });
            expect(
              await recoverRemoteHookDeliveries(first.db, consumer, {
                now: must(retryable.nextAttemptAt, "scheduled retry time"),
              }),
            ).toEqual({ retried: 0, failed: 0 });
          } else await recover(key);
          expect(await receipt(key)).toMatchObject({
            id: failed.id,
            retryRepoSnapshot: failed.retryRepoSnapshot,
            retryFence: failed.retryFence,
            lastError: null,
          });
          expect(await (await send()).json()).toEqual({ status: "duplicate" });
          expect(firstBind).toHaveBeenCalledTimes(1);
          expect(admission).toHaveBeenCalledTimes(1);
          const admitted = must(admission.mock.calls[0], "admission")[1];
          expect(admitted.input).toEqual(readEnvelope(failed));
          expect(admitted.automation).toEqual(
            must(firstBind.mock.calls[0], "binding")[1].automation,
          );
          expect(admitted.automation).not.toBeNull();
          expect(
            (await signedDirect(row, id, { ...payload, event_created_at: revisionTime }, event))
              .status,
          ).toBe(409);
          expect(await receipt(id)).toEqual(history);
          expect(await first.db.$count(webhookDeliveries)).toBe(2);
          expect(await first.db.$count(integrationInbox)).toBe(1);
          expect(
            await expireRemoteHookDeliveries(first.db, {
              now: new Date(Date.now() + 26 * 3600000),
            }),
          ).toBe(2);
          expect(await first.db.$count(webhookDeliveries)).toBe(0);
        },
      );
    });

    it.each(["tag", "release"] as const)(
      "signed GitLab %s admits new proof over conflicting raw history",
      async (kind) => {
        const row = await remote("a", "ra", "shared", "gitlab");
        await installPat(row);
        await activate(row);
        consumer = createForgeRemoteIngress({ stageVerified });
        const project = { id: 100, web_url: row.target.repoUrl };
        const event = kind === "tag" ? "Tag Push Hook" : "Release Hook";
        const payload: JsonObject =
          kind === "tag"
            ? {
                project,
                ref: "refs/tags/v1",
                after: headSha,
                checkout_sha: headSha,
                before: "0".repeat(40),
                event_created_at: revisionTime,
              }
            : {
                project,
                tag: "v1",
                action: "create",
                commit: { id: headSha },
                released_at: revisionTime,
              };
        const id = "prior";
        expect(
          await remoteHookDelivery.ingest(first.db, { ...direct(row, id), event }, admit),
        ).toBe("admitted");
        const history = await receipt(id);
        const send = () => signedDirect(row, id, payload, event);
        expect(await (await send()).json()).toEqual({ status: "admitted" });
        const proof = await first.db.select().from(integrationInbox);
        expect(proof).toMatchObject([{ eventType: "gitlab." + kind + ".state" }]);
        expect(await (await send()).json()).toEqual({ status: "duplicate" });
        const changed = { ...payload };
        if (kind === "tag") delete changed.event_created_at;
        else changed.action = "update";
        expect((await signedDirect(row, id, changed, event)).status).toBe(409);
        expect(await first.db.select().from(integrationInbox)).toEqual(proof);
        expect(await receipt(id)).toEqual(history);
        expect(await first.db.$count(webhookDeliveries)).toBe(2);
      },
    );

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

    async function gitlabReleaseOwner(
      original?: "github" | "gitlab",
      legacy = !!original,
      gitlabOrigin?: string,
    ) {
      const projectId = "project";
      const provider = original ?? "gitlab";
      const row = await remote(
        projectId,
        legacy ? legacyOriginId({ accountId, projectId }) : "b",
        "shared",
        provider,
        "100",
        accountId,
        gitlabOrigin,
      );
      const pat = await installPat(row);
      if (legacy) {
        const { legacyPatId } = await import("@/server/git/legacy-authority");
        const { anchor } = await requireRemoteSelection(first.db, row.target);
        const slot = must(anchor.slot, "PAT");
        const mapped = legacyPatId(row.target, {
          secretId: slot.secretId,
          secretUpdatedAt: new Date(slot.updatedAt).toISOString(),
        });
        await first.query(
          "delete from account_integration_projects where account_integration_id=$1",
          [pat],
        );
        await first.query("update account_integrations set id=$1 where id=$2", [mapped, pat]);
        await first.query("update secrets set scope_id=$1 where scope_id=$2", [mapped, pat]);
        await grantApp([projectId], mapped);
        await first.query(
          "update project_git_remotes set webhook_integration_id=$1,webhook_credential_witness=jsonb_set(webhook_credential_witness,'{integrationId}',to_jsonb($1::text)) where id=$2",
          [mapped, row.target.remoteId],
        );
      }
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
            remoteId: row.target.remoteId,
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
              .set({ gitProvider: provider, repoUrl: b.target.repoUrl })
              .where(eq(gitPushRequests.taskId, taskId));
          },
        }),
      );
      return { b, taskId };
    }

    const githubTag = (pushed = revisionTime) => ({
      repository: { ...itemRepo, pushed_at: pushed },
      sender: actor,
      ref: "refs/tags/build/v1",
      after: "d".repeat(40),
      before: "0".repeat(40),
    });
    const githubRelease = () => ({
      repository: itemRepo,
      sender: actor,
      action: "published",
      release: {
        id: 100,
        name: "v1",
        tag_name: "build/v1",
        target_commitish: headSha,
        published_at: "2026-10-20T10:01:00Z",
      },
    });

    it.each(["same", "different"])(
      "held tag recreated GitHub objects resolve to the %s commit",
      async (mode) => {
        const { b, taskId } = await preparePinnedPrOwner("comment.created", headSha);
        await publishPinnedPrFollowup(b, "release", true);
        await first.query(
          "update project_subscriptions set enabled=false where 'github.tag'=any(event_types)",
        );
        const { createForgeMachine } = await import("@/server/integrations/forge/machine");
        const machine = createForgeMachine(second.db, { upgrade: () => Promise.resolve() });
        consumer = machine.consumer;
        const objects = ["d".repeat(40), "e".repeat(40)];
        if (mode === "different") tagCommits.set("e".repeat(40), "a".repeat(40));
        for (const after of objects)
          expect((await signedDirect(b, after, { ...githubTag(), after }, "push")).status).toBe(
            200,
          );
        const { tags } = machine;
        await tags.drain();
        const before = operations.length;
        expect((await signedDirect(b, "release", githubRelease(), "release")).status).toBe(200);
        await tags.drain();
        const reads = operations
          .slice(before)
          .flatMap(({ op }) =>
            op.type === "resolveTagCommit" ? ["objectSha" in op ? op.objectSha : op.tag] : [],
          );
        expect(reads.slice(0, 2).sort()).toEqual(objects);
        expect(reads.slice(2)).toEqual(mode === "same" ? ["build/v1"] : []);
        await processPending();
        const inputs = await first.db.select().from(taskInputMailbox);
        expect(inputs, await reportDeliveries()).toMatchObject(mode === "same" ? [{ taskId }] : []);
      },
    );

    it.each(["current", "skew", "missing", "late", "mismatch", "damaged", "disabled"] as const)(
      "held tag immediate pinned release with %s observation",
      async (mode) => {
        const { b, taskId } = await preparePinnedPrOwner("comment.created", headSha);
        await publishPinnedPrFollowup(b, "release", true);
        await first.query(
          "update project_subscriptions set enabled=false where 'github.tag'=any(event_types)",
        );
        const { createForgeMachine } = await import("@/server/integrations/forge/machine");
        const machine = () => createForgeMachine(second.db, { upgrade: () => Promise.resolve() });
        consumer = machine().consumer;
        if (mode !== "missing") {
          expect(
            (
              await signedDirect(
                b,
                "push",
                githubTag(mode === "late" ? "2026-10-20T10:02:00Z" : revisionTime),
                "push",
              )
            ).status,
          ).toBe(200);
          if (mode === "damaged")
            await first.query(
              "update integration_inbox set payload_hash=repeat('0',64) where event_type='github.tag.state'",
            );
        }
        const body = githubRelease();
        if (mode === "skew") body.release.published_at = "2099-01-01T00:00:00Z";
        const release = () => signedDirect(b, "release", body, "release");
        expect((await release()).status).toBe(200);
        if (mode === "mismatch") liveTag = "e".repeat(40);
        if (mode === "disabled")
          await first.query("update project_subscriptions set enabled=false");
        await machine().restart();
        expect((await release()).status).toBe(200);
        await machine().replay();
        await machine().tags.drain();
        if (mode === "current" || mode === "skew") {
          const adapter = await import("@/server/integrations/forge/tag-delivery");
          const settle = adapter.settleTagDelivery;
          const expireEvidence = async () => {
            await first.query(
              "update integration_inbox set created_at=clock_timestamp()-interval '2 days',access_target=jsonb_set(access_target,'{frozen,completion,retainThroughMs}','1') where connection_key='forge_staged_fact:v1' and event_type in ('github.tag.state','github.release.state')",
            );
            await runTasklessExpiry(first.db, { tables: ["integration_inbox"] });
            expect(
              await first.query(
                "select id from integration_inbox where connection_key='forge_staged_fact:v1' and event_type in ('github.tag.state','github.release.state')",
              ),
            ).toHaveLength(2);
          };
          await expireEvidence();
          const guarded: string[] = [];
          const spy = vi.spyOn(adapter, "settleTagDelivery").mockImplementation(async (...args) => {
            await settle(...args);
            for (const type of ["github.tag.state", "github.release.state"]) {
              await expect(
                second.query(
                  "select id from integration_inbox where event_type=$1 and connection_key='forge_staged_fact:v1' for update nowait",
                  [type],
                ),
              ).rejects.toMatchObject({ code: "55P03" });
              guarded.push(type);
            }
          });
          try {
            await processPending();
          } finally {
            spy.mockRestore();
          }
          expect(guarded).toEqual(["github.tag.state", "github.release.state"]);
          await expireEvidence();
        } else await processPending();
        const inputs = await first.db.select().from(taskInputMailbox);
        expect(inputs, await reportDeliveries()).toHaveLength(
          mode === "current" || mode === "skew" ? 1 : 0,
        );
        if (mode === "current" || mode === "skew") expect(inputs[0]).toMatchObject({ taskId });
        if (mode === "disabled" || mode === "current" || mode === "skew")
          expect(
            await first.query(
              "select task_id from integration_inbox where connection_key='forge-confirmed-tag:v1'",
            ),
          ).toEqual([{ task_id: taskId }]);
      },
    );

    it.each(["single", "inferred", "ambiguous", "mismatch"] as const)(
      "held tag GitLab release verifies %s commit without a waiting period",
      async (mode) => {
        const { b, taskId } = await gitlabReleaseOwner();
        const project = { id: 100, web_url: b.target.repoUrl },
          tag = "build/v1";
        const other = await remote("project", "other", "scalar", "gitlab", "101");
        await first.db.transaction((tx) =>
          setDefaultProjectRemote(tx, {
            accountId,
            projectId: "project",
            id: other.target.remoteId,
          }),
        );
        for (const sha of mode === "ambiguous"
          ? [headSha, "e".repeat(40)]
          : mode === "inferred"
            ? [headSha]
            : []) {
          expect(
            (
              await signedDirect(
                b,
                sha,
                {
                  project,
                  ref: "refs/tags/" + tag,
                  after: sha,
                  checkout_sha: sha,
                  event_created_at: revisionTime,
                },
                "Tag Push Hook",
              )
            ).status,
          ).toBe(200);
        }
        await tagJob(second.db).drain();
        await processPending();
        const before = operations.length;
        if (mode === "mismatch") liveTag = "e".repeat(40);
        const raw = {
          project,
          tag,
          name: "v1",
          action: "create",
          released_at: mode === "inferred" ? "2026-10-20T10:01:00Z" : revisionTime,
          ...(mode === "ambiguous" || mode === "inferred" ? {} : { commit: { id: headSha } }),
        };
        expect((await signedDirect(b, "release", raw, "Release Hook")).status).toBe(200);
        await tagJob(second.db).drain();
        await processPending();
        if (mode === "ambiguous") expect(operations.slice(before)).toEqual([]);
        const accepted = await first.query(
          "select d.task_id from integration_inbox i join integration_inbox_deliveries d on i.id=d.inbox_id where i.payload->>'kind'='release' and d.decision='followup'",
        );
        expect(accepted, await reportDeliveries()).toEqual(
          mode === "single" || mode === "inferred" ? [{ task_id: taskId }] : [],
        );
        if (mode === "inferred") {
          const proof = { repoUrl: b.target.repoUrl, op: { tag, expectedRepositoryId: "100" } };
          expect(
            operations.slice(before).filter(({ op }) => op.type === "resolveTagCommit"),
          ).toMatchObject([proof, proof]);
          const inputs = () =>
            first.query(
              "select m.task_id, m.id from task_input_mailbox m join integration_inbox_deliveries d on d.id=m.delivery_id join integration_inbox i on i.id=d.inbox_id where i.payload->>'kind'='release'",
            );
          const delivered = await inputs();
          expect(delivered).toMatchObject([{ task_id: taskId }]);
          expect((await signedDirect(b, "release", raw, "Release Hook")).status).toBe(200);
          await tagJob(second.db).drain();
          await processPending();
          expect(await inputs()).toEqual(delivered);
        }
      },
    );

    it("held tag refuses a covered copy after a credential-less birth and later first witness", async () => {
      const row = await remote("a", "ra", "shared");
      await installApp(["a"]);
      const source = await activate(row);
      consumer = createForgeRemoteIngress({ stageVerified });
      await first.query("delete from account_integration_projects where project_id='a'");
      expect((await signedDirect(source, "original", githubTag(), "push")).status).toBe(200);
      const stages = () =>
        first.query(
          "select access_target#>>'{frozen,state}' state, access_target#>>'{frozen,refusal}' refusal, access_target#>>'{frozen,authority}' is not null covered from integration_inbox where event_type='github.tag.state' order by covered",
        );
      const original = { state: "admitted", refusal: "not_eligible", covered: false };
      expect(await stages()).toEqual([original]);
      const { b } = await preparePinnedPrOwner("comment.created", headSha);
      expect((await signedDirect(b, "later", githubTag(), "push")).status).toBe(200);
      await tagJob(second.db).drain();
      expect(await stages()).toEqual([original, { ...original, covered: true }]);
      expect(
        await first.query(
          "select id from integration_inbox where connection_key='forge-confirmed-tag:v1'",
        ),
      ).toHaveLength(0);
      expect(await deliveries()).toHaveLength(0);
    });

    it("held tag rolls back input and winner when the claim expires after the proof check", async () => {
      const { b } = await preparePinnedPrOwner("comment.created", headSha);
      await publishPinnedPrFollowup(b, "tag", true);
      consumer = createForgeRemoteIngress({ stageVerified });
      expect((await signedDirect(b, "push", githubTag(), "push")).status).toBe(200);
      await tagJob(second.db).drain();
      await first.query("create schema expired_proof");
      await first.query(
        "create function expired_proof.clock_timestamp() returns timestamptz language sql as $$ select pg_catalog.clock_timestamp() + interval '1 hour' $$",
      );
      const adapter = await import("@/server/integrations/forge/tag-delivery");
      const settle = adapter.settleTagDelivery;
      const spy = vi.spyOn(adapter, "settleTagDelivery").mockImplementationOnce(async (...args) => {
        await settle(...args);
        await args[0].execute(sql`set local search_path to expired_proof, public, pg_catalog`);
      });
      try {
        await expect(processPending()).rejects.toThrow("integration_routing_failed");
        expect(spy).toHaveBeenCalledOnce();
      } finally {
        spy.mockRestore();
      }
      expect(await deliveries()).toMatchObject([{ status: "pending", decision: null }]);
      expect(await first.db.select().from(taskInputMailbox)).toHaveLength(0);
      expect(await aliases()).toHaveLength(0);
      await first.query("update integration_inbox_deliveries set claim_until=to_timestamp(1)");
      await processPending();
      expect(await deliveries()).toMatchObject([
        { status: "pending", retryLastError: "lease_expired", decision: null },
      ]);
      await first.query(
        "update integration_inbox_deliveries set due_at=to_timestamp(1),retry_not_before=null",
      );
      await processPending();
      expect(await first.db.select().from(taskInputMailbox)).toHaveLength(1);
      expect(await aliases()).toHaveLength(1);
    });

    it.each(["unlock", "defer"])(
      "held tag retries only DB settlement on an evidence lock (%s)",
      async (mode) => {
        const { b, taskId } = await preparePinnedPrOwner("comment.created", headSha);
        await publishPinnedPrFollowup(b, "tag", true);
        consumer = createForgeRemoteIngress({ stageVerified });
        expect((await signedDirect(b, "push", githubTag(), "push")).status).toBe(200);
        await tagJob(second.db).drain();
        const adapter = await import("@/server/integrations/forge/tag-delivery");
        const prepare = adapter.prepareTagDelivery;
        const settle = adapter.settleTagDelivery;
        const locker = await env.session("locked proof");
        const tokens: (string | null)[] = [];
        const before = operations.length;
        const reads = () =>
          operations.slice(before).filter((o) => o.op.type === "resolveTagCommit" && "tag" in o.op);
        await locker.query("begin");
        const prepared = vi
          .spyOn(adapter, "prepareTagDelivery")
          .mockImplementationOnce(async (...args) => {
            const ready = await prepare(...args);
            expect(
              await locker.query(
                "select id from integration_inbox where event_type='github.tag.state' for update",
              ),
            ).toHaveLength(1);
            return ready;
          });
        const settled = vi
          .spyOn(adapter, "settleTagDelivery")
          .mockImplementation(async (...args) => {
            tokens.push(args[2].claimToken);
            if (mode === "unlock" && tokens.length === 2) {
              expect(await second.db.select().from(taskInputMailbox)).toHaveLength(0);
              await locker.query("rollback");
            }
            await settle(...args);
          });
        try {
          await processPending();
          expect(prepared).toHaveBeenCalledOnce();
          expect(reads()).toHaveLength(1);
          expect(tokens).toHaveLength(mode === "unlock" ? 2 : 3);
          expect(tokens[0]).toBeTruthy();
          expect(new Set(tokens).size).toBe(1);
          if (mode === "defer") {
            expect(await deliveries()).toMatchObject([
              {
                status: "pending",
                decision: null,
                claimToken: null,
                retryLastError: "deferred:delivery_deferred",
              },
            ]);
            expect(await first.db.select().from(taskInputMailbox)).toHaveLength(0);
            await locker.query("rollback");
            await first.query(
              "update integration_inbox_deliveries set due_at=to_timestamp(1), retry_not_before=null where status='pending'",
            );
            await processPending();
            expect(tokens.at(-1)).not.toBe(tokens[0]);
            expect(reads()).toHaveLength(2);
          }
          expect(await deliveries()).toMatchObject([{ decision: "followup", taskId }]);
          expect(await first.db.select().from(taskInputMailbox)).toMatchObject([{ taskId }]);
        } finally {
          prepared.mockRestore();
          settled.mockRestore();
          await locker.query("rollback");
        }
      },
    );

    it.each(["before", "during", "delivery", "birth"] as const)(
      "held tag locks and checks the signed hash (%s)",
      async (mode) => {
        const { b } = await preparePinnedPrOwner("comment.created", headSha);
        await publishPinnedPrFollowup(b, "tag", true);
        consumer = createForgeRemoteIngress({ stageVerified });
        const corrupt = () =>
          first.query(
            "update integration_inbox set payload_hash=repeat('0',64) where event_type='github.tag.state' and id::text=access_target#>>'{frozen,birth}'",
          );
        expect((await signedDirect(b, "push", githubTag(), "push")).status).toBe(200);
        if (mode === "birth") {
          const c = await remote("copy", "rc", "shared");
          const { anchor } = await requireRemoteSelection(first.db, b.target);
          await grantApp(["copy"], anchor.integrationId);
          await activate(c);
          expect((await signedDirect(c, "copy", githubTag(), "push")).status).toBe(200);
          expect(
            await first.query(
              "select id from integration_inbox where event_type='github.tag.state' and id::text<>access_target#>>'{frozen,birth}' and access_target#>>'{frozen,completion}' is null",
            ),
          ).toHaveLength(1);
        }
        if (mode === "before" || mode === "birth") await corrupt();
        const { createForgeRoutingRuntimeClient } =
          await import("@/server/integrations/forge/runtime-client");
        await tagJob(second.db, async (...args) => {
          const client = await createForgeRoutingRuntimeClient(...args);
          return {
            ...client,
            resolveTagCommit: async (input) => {
              const response = await client.resolveTagCommit(input);
              if (mode === "during" && "tag" in input) await corrupt();
              return response;
            },
          };
        }).drain();
        const confirmations = await first.query(
          "select id from integration_inbox where connection_key='forge-confirmed-tag:v1'",
        );
        expect(confirmations).toHaveLength(mode === "delivery" ? 1 : 0);
        if (mode === "delivery") {
          const adapter = await import("@/server/integrations/forge/tag-delivery");
          const prepare = adapter.prepareTagDelivery;
          const spy = vi
            .spyOn(adapter, "prepareTagDelivery")
            .mockImplementation(async (...args) => {
              const ready = await prepare(...args);
              await corrupt();
              return ready;
            });
          try {
            await processPending();
            expect(spy).toHaveBeenCalledOnce();
          } finally {
            spy.mockRestore();
          }
        } else {
          await publishPinnedPrFollowup(b, "release", true);
          expect((await signedDirect(b, "derived", githubRelease(), "release")).status).toBe(200);
          await tagJob(first.db).drain();
          await processPending();
        }
        expect(await aliases()).toHaveLength(0);
        expect(await first.db.select().from(taskInputMailbox)).toHaveLength(0);
      },
    );

    it.each(["github", "gitlab"] as const)(
      "held tag dedupes a second signed %s sibling at routing",
      async (provider) => {
        const { b, taskId } = await gitlabReleaseOwner(provider, false);
        const sibling = await remote("peer", "peer-hook", "shared", provider);
        const { anchor } = await requireRemoteSelection(first.db, b.target);
        await grantApp(["peer"], anchor.integrationId);
        const peer = await activate(sibling);
        const send = (source: Remote, id: string) =>
          provider === "github"
            ? signedDirect(source, id, githubTag(), "push")
            : signedDirect(
                source,
                id,
                {
                  project: { id: 100, web_url: b.target.repoUrl },
                  tag: "build/v1",
                  name: "release",
                  action: "create",
                  released_at: revisionTime,
                  commit: { id: headSha },
                },
                "Release Hook",
              );
        for (const [source, id] of [
          [b, "first"],
          [peer, "second"],
        ] as const) {
          expect((await send(source, id)).status).toBe(200);
          await tagJob(second.db).drain();
          await processPending();
        }
        expect(
          (await deliveries()).map((d) => d.decision).sort(),
          await reportDeliveries(),
        ).toEqual(["deduped", "followup"]);
        expect((await deliveries()).find((d) => d.decision === "deduped")?.reason).toBe(
          "forge_semantic_duplicate",
        );
        expect(await aliases()).toHaveLength(1);
        expect(await first.db.select().from(taskInputMailbox)).toMatchObject([{ taskId }]);
      },
    );

    async function matchingScalarFollowup(
      inboxId: string,
      taskId: string,
      via: "pat" | "installation",
    ) {
      const [event] = await first.db
        .select()
        .from(integrationInbox)
        .where(eq(integrationInbox.id, inboxId));
      const row = must(event, "routed occurrence");
      const evidence = forgeRoutingEvidenceSchema.parse(row.accessTarget.frozen);
      const { authority, routing } = evidence;
      const { provider, anchor } = authority;
      expect(authority.config.via).toBe(via);
      const slot = anchor.slot;
      const frozen = {
        accountId,
        provider,
        repository: authority.repository,
        config: authority.config,
        lifecycleRevision: slot ? null : anchor.lifecycleRevision,
        accessRevision: slot ? null : anchor.accessRevision,
        secretId: slot?.secretId ?? null,
        secretUpdatedAt: slot ? new Date(slot.updatedAt).toISOString() : null,
      };
      const id = randomUUID(),
        receiptId = randomUUID();
      const key = {
        accountId,
        provider,
        connectionKey: forgeConnectionKey(provider, authority.config),
        occurrenceId: routing.semanticId,
        payloadHash: row.payloadHash,
      };
      await first.db
        .insert(integrationInbox)
        .values({ ...row, ...key, id, accessTarget: { kind: "forge", frozen } });
      const [old] = await first.db
        .insert(integrationReceipts)
        .values({ ...key, id: receiptId, taskId, ownerTaskId: taskId, decision: "followup" })
        .returning();
      await first.db.insert(integrationInboxDeliveries).values({
        inboxId: id,
        receiptId,
        taskId,
        accountId,
        destinationProjectId: anchor.projectId,
        status: "settled",
        decision: "followup",
        settledAt: now(),
      });
      const { verifyRetainedForgeRoutingOrigin } =
        await import("@/server/integrations/forge/remote-routing-owner");
      await first.db.transaction(async (tx) => {
        await lockRemoteCoverage(tx, accountId);
        expect(
          await verifyRetainedForgeRoutingOrigin(tx, authority, {
            ...key,
            projectId: anchor.projectId,
            remoteId: anchor.remoteId,
            accessTarget: { kind: "forge", frozen },
          }),
        ).toBe(true);
      });
      return { receiptId, old };
    }

    it.each(["pr.updated", "comment.created"] as const)(
      "signed %s routes to the pinned owner over a settled scalar follow-up",
      async (event) => {
        const remoteId = legacyOriginId({ accountId, projectId: "project" });
        const { b, taskId, revisionId } = await preparePinnedPrOwner(
          event,
          headSha,
          false,
          true,
          false,
          remoteId,
        );
        const pr = event === "pr.updated";
        const payload = pr ? pullRequest() : prComment(700, "@unc implement this follow-up");
        const type = pr ? "pull_request" : "issue_comment";
        const directCopy = () => signedDirect(b, "direct", payload, type);
        const appCopy = () => signedNative("native", payload, 42, type);
        const [send, copy] = pr
          ? ([appCopy, directCopy] as const)
          : ([directCopy, appCopy] as const);
        expect((await send()).status).toBe(200);
        const live = must((await deliveries())[0], "fresh attempt");
        const { old, receiptId } = await matchingScalarFollowup(
          live.inboxId,
          taskId,
          "installation",
        );
        expect(await aliases()).toHaveLength(0);
        await processPending();
        expect(
          (await deliveries()).find((d) => d.id === live.id),
          await reportDeliveries(),
        ).toMatchObject({
          taskId,
          status: "settled",
          decision: "followup",
          selectedRevisionId: revisionId,
        });
        expect((await send()).status).toBe(200);
        expect((await copy()).status).toBe(200);
        await processPending();
        expect(await aliases()).toMatchObject([
          { taskId, actionResult: { receiptId: live.receiptId } },
        ]);
        expect(await first.db.select().from(tasks)).toMatchObject([{ id: taskId, remoteId }]);
        expect(await first.db.select().from(taskInputMailbox)).toMatchObject([
          { taskId, deliveryId: live.id },
        ]);
        expect(
          await first.db
            .select()
            .from(integrationReceipts)
            .where(eq(integrationReceipts.id, receiptId)),
        ).toEqual([old]);
      },
    );

    it.each(["github", "gitlab"] as const)(
      "held tag live %s winner ignores a matching scalar follow-up",
      async (provider) => {
        const { b, taskId } = await gitlabReleaseOwner(provider);
        const send = (source: Remote, id: string) =>
          provider === "github"
            ? signedDirect(source, id, githubTag(), "push")
            : signedDirect(
                source,
                id,
                {
                  project: { id: 100, web_url: b.target.repoUrl },
                  tag: "build/v1",
                  name: "release",
                  action: "create",
                  released_at: revisionTime,
                  commit: { id: headSha },
                },
                "Release Hook",
              );
        expect((await send(b, "signed-one")).status).toBe(200);
        await tagJob(first.db).drain();
        const [live] = await deliveries();
        const { old, receiptId } = await matchingScalarFollowup(
          must(live, "live event").inboxId,
          taskId,
          "pat",
        );
        expect(await aliases()).toHaveLength(0);
        await processPending();
        expect(await aliases(), await reportDeliveries()).toHaveLength(1);
        expect((await send(b, "signed-two")).status).toBe(200);
        await tagJob(second.db).drain();
        expect(
          await first.query(
            "select id from integration_inbox where access_target#>>'{frozen,refusal}'='duplicate'",
          ),
        ).toHaveLength(1);
        expect((await send(b, "signed-one")).status).toBe(200);
        await processPending(second.db);
        expect(await aliases(), await reportDeliveries()).toHaveLength(1);
        expect(await first.db.select().from(taskInputMailbox)).toMatchObject([{ taskId }]);
        expect(
          await first.db
            .select()
            .from(integrationReceipts)
            .where(eq(integrationReceipts.id, receiptId)),
        ).toEqual([old]);
      },
    );

    it("held tag GitLab signed release uses only the retained MR on a logical TLS pin", async () => {
      const { b, taskId } = await gitlabReleaseOwner("gitlab", true, "https://gitlab.com:80");
      const logical = "http://gitlab.com:80/org/shared";
      await first.query("delete from git_push_requests where task_id=$1", [taskId]);
      await first.db
        .update(projectGitRemotes)
        .set({ repoUrl: logical })
        .where(eq(projectGitRemotes.id, b.target.remoteId));
      await first.db
        .update(tasks)
        .set({
          codeTarget: taskCodeTargetSchema.parse({
            kind: "trigger_pr_head",
            repository: { repoUrl: logical, provider: "gitlab", forgeRepoId: repoId },
            branch: headBranch,
            baseBranch,
            initialHeadSha: headSha,
          }),
        })
        .where(eq(tasks.id, taskId));
      const { tagOwner } = await import("@/server/integrations/forge/tag-owner");
      const tag = "build/v1";
      const proof = () => first.db.transaction((tx) => tagOwner(tx, b.target, tag, headSha));
      await first.db
        .update(artifacts)
        .set({ prUrl: "https://gitlab.com/org/shared/-/merge_requests/39" })
        .where(eq(artifacts.taskId, taskId));
      expect(await proof()).toBeNull();
      await first.db
        .update(artifacts)
        .set({ prUrl: b.target.repoUrl + "/-/merge_requests/39" })
        .where(eq(artifacts.taskId, taskId));
      expect(await proof()).toMatchObject({ taskId });
      const raw = {
        project: { id: 100, web_url: logical },
        tag,
        action: "update",
        released_at: revisionTime,
        commit: { id: headSha },
        name: "v1",
      };
      expect((await signedDirect(b, "release", raw, "Release Hook")).status).toBe(200);
      await tagJob(second.db).drain();
      await processPending();
      expect(await deliveries(), await reportDeliveries()).toMatchObject([
        { taskId, decision: "followup" },
      ]);
    });

    it("held tag GitLab signed commit matches the live tag and same-generation recreation is independent", async () => {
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

    async function departing() {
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
      return { owner, a, host };
    }
    function stopAtAdmission(
      machine: ReturnType<typeof import("@/server/integrations/forge/machine").createForgeMachine>,
    ) {
      return Object.assign(() => Promise.reject(Error("stop after bind")), {
        firstBind: machine.consumer.firstBind,
      });
    }
    it.each([
      "page",
      "admission",
      "reservation",
      "credential",
      "account",
      "repository",
      "task",
      "commit",
    ] as const)("held tag restart crosses a contended %s barrier", async (mode) => {
      const { createForgeMachine } = await import("@/server/integrations/forge/machine");
      const machine = createForgeMachine(second.db, { upgrade: () => Promise.resolve() });
      const { owner, a, host } = await departing();
      const reserved = ["page", "admission", "reservation", "commit", "task"].includes(mode);
      consumer = reserved ? stopAtAdmission(machine) : machine.consumer;
      for (let i = 0; i < (mode === "page" ? 20 : 1); i++) {
        const response = await signedDirect(
          a,
          "busy" + i,
          { ...githubTag(), ref: "refs/tags/busy" + i },
          "push",
        );
        expect(response.status === 200).toBe(!reserved);
      }
      const healthy = await stageHealthyTagAndCi(mode === "page");
      await first.query(
        "update webhook_deliveries set next_attempt_at=case when $1='reservation' then clock_timestamp()+interval '1 hour' else to_timestamp(1) end, updated_at=case when remote_id=$2 then to_timestamp(2) else to_timestamp(1) end where status='failed'",
        [mode, healthy.b.target.remoteId],
      );
      const taskId = ulid();
      if (["reservation", "credential", "task"].includes(mode)) {
        await first.query(
          `update account_integrations set config=jsonb_set(config,'{capabilities,permissions}',(config#>'{capabilities,permissions}') || '{"pull_requests":"write","statuses":"read","checks":"read","actions":"read"}'::jsonb) where id='departing'`,
        );
        await first.db.transaction((tx) =>
          createTaskWithLifecycle(tx, {
            task: withTaskExecutionPolicy({
              id: taskId,
              projectId: "a",
              number: 1,
              slug: "busy",
              title: "busy",
              content: "busy",
              kind: "regular",
              workflowId: a.workflowId,
              runtimeId: host.runtimeId,
              remoteId: "ra",
              baseBranch,
              createdBy: userId,
              ...taskCreationPolicy({ product: "code" }),
            }),
            commandId: "fixture:busy:" + taskId,
            ingress: "browser",
            receipt: { scope: "project", scopeId: "a" },
            beforeLifecycleEvent:
              mode === "task"
                ? undefined
                : (child) => insertPrProof(child, taskId, "a", randomUUID(), headSha),
          }),
        );
        await machine.committed(taskId);
        if (mode !== "task")
          expect(
            await first.query("select id from forge_ci_head_states where account_id=$1", [owner]),
          ).toHaveLength(1);
      }
      const snapshot = () =>
        first.query(
          "select id,access_target from integration_inbox where account_id=$1 and event_type='github.tag.state' order by id",
          [owner],
        );
      const original = await snapshot(),
        journal = await receipt("busy0");
      const locker = await env.session("contended");
      await locker.query("begin");
      try {
        if (mode === "page" || mode === "commit")
          await locker.query(
            "update projects set canvas_deletion_started_at=clock_timestamp() where id='a'",
          );
        else if (mode === "admission")
          await locker.query("select id from integration_inbox where account_id=$1 for update", [
            owner,
          ]);
        else if (mode === "account")
          await locker.query("select id from accounts where id=$1 for update", [owner]);
        else if (mode === "task")
          await locker.query("select id from tasks where id=$1 for update", [taskId]);
        else if (mode === "repository") {
          const { tagRepoKey } = await import("@/server/integrations/forge/tag-identity");
          await locker.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
            "tag-owner:" + tagRepoKey(a.target),
          ]);
        } else
          await locker.query("select id from account_integrations where id='departing' for update");
        await machine.restart();
        await expectHealthyTagAndCi(healthy);
        if (mode !== "task") {
          expect(await snapshot()).toEqual(original);
          expect(await receipt("busy0")).toEqual(journal);
        }
      } finally {
        await locker.query(mode === "commit" ? "commit" : "rollback");
      }
      if (mode === "reservation")
        await first.query(
          "update webhook_deliveries set next_attempt_at=to_timestamp(1) where delivery_id='busy0'",
        );
      await machine.replay();
      await machine.replay();
      expect((await receipt("busy0")).status).toBe(mode === "commit" ? "failed" : "done");
      if (mode === "commit") expect(await snapshot()).toEqual(original);
      else expect((await snapshot()).length).toBe(original.length);
    });

    it("held tag restart reports failed direct admission after healthy siblings progress", async () => {
      const { createForgeMachine } = await import("@/server/integrations/forge/machine");
      const machine = createForgeMachine(second.db, { upgrade: () => Promise.resolve() });
      const { a, owner } = await departing();
      consumer = stopAtAdmission(machine);
      expect((await signedDirect(a, "broken", githubTag(), "push")).status).toBe(500);
      const healthy = await stageHealthyTagAndCi(true);
      await first.query(
        "update integration_inbox set access_target=jsonb_set(access_target,'{frozen,body}',to_jsonb(repeat('0',64))) where account_id=$1 and event_type='github.tag.state'",
        [owner],
      );
      await first.query(
        "update webhook_deliveries set next_attempt_at=to_timestamp(1), updated_at=case when delivery_id='broken' then to_timestamp(1) else to_timestamp(2) end where status='failed'",
      );
      const attempts = (await receipt("broken")).retryAttempts;
      const failure = await machine.restart().catch((error: Error) => error);
      expect(failure).toBeInstanceOf(AggregateError);
      if (failure instanceof AggregateError)
        expect(failure.errors[0]).toBeInstanceOf(WebhookDeliveryConflictError);
      await expectHealthyTagAndCi(healthy);
      const retry = await receipt("broken");
      expect(retry).toMatchObject({ status: "failed", retryAttempts: attempts + 1 });
      expect(
        await recoverRemoteHookDeliveries(first.db, machine.consumer, {
          now: must(retry.nextAttemptAt, "retry"),
        }),
      ).toEqual({ retried: 1, failed: 1 });
    });

    it("held tag restart passes a locked legacy installation parent before due direct work", async () => {
      const { createForgeMachine } = await import("@/server/integrations/forge/machine");
      const healthy = await stageHealthyTagAndCi(true);
      const direct = await first.query<{ delivery_id: string }>(
        "update webhook_deliveries set next_attempt_at=to_timestamp(1) where remote_id=$1 and status='failed' returning delivery_id",
        [healthy.b.target.remoteId],
      );
      expect(direct).toHaveLength(1);
      const directId = must(direct[0], "direct receipt").delivery_id;
      const deliveryId = "legacy";
      await first.db.insert(webhookDeliveries).values({
        id: "legacy-parent",
        scope: "installation",
        installationId: "42",
        event: "push",
        deliveryId,
        bodySha256: "a".repeat(64),
        status: "claimed",
        claimToken: "abandoned",
        leaseUntil: new Date(0),
        updatedAt: new Date(0),
      });
      const original = await receipt(deliveryId);
      const locker = await env.session("legacy parent");
      await locker.query("begin");
      try {
        await locker.query("select id from webhook_deliveries where id='legacy-parent' for update");
        await createForgeMachine(second.db, { upgrade: () => Promise.resolve() }).restart();
        expect((await receipt(directId)).status).toBe("done");
        await expectHealthyTagAndCi(healthy);
        expect(await receipt(deliveryId)).toEqual(original);
      } finally {
        await locker.query("rollback");
      }
    });

    async function checkDeletionIsolation(mode: "drain" | "restart") {
      const { createForgeMachine } = await import("@/server/integrations/forge/machine");
      const { AccountDeletionStartedError } =
        await import("@/server/db/account-deletion-authority");
      const machine = createForgeMachine(second.db, { upgrade: () => Promise.resolve() });
      consumer = machine.consumer;
      const { owner, a } = await departing();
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
            id: readEnvelope(journal).forgeRouting?.machine?.binding,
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

    it.each([100, 10000].flatMap((size) => [false, true].map((indexed) => ({ size, indexed }))))(
      "bounded Forge reached signed release and retention over $size unrelated observations (indexed: $indexed)",
      async ({ size, indexed }) => {
        // Build the probe paths before any stage updates. Each planner
        // comparison runs in a fresh database with the same signed input.
        if (indexed) await first.query(machineProbes);
        const { b } = await preparePinnedPrOwner("comment.created", headSha);
        await publishPinnedPrFollowup(b, "release", true);
        await first.query(
          "update project_subscriptions set enabled=false where 'github.tag'=any(event_types)",
        );
        const s = scheduler();
        consumer = s.machine.consumer;
        expect((await signedDirect(b, "tag", githubTag(), "push")).status).toBe(200);
        await s.tick("tags");
        expect(
          await first.query(
            "select id from integration_inbox where connection_key='forge-tag-prior:v1'",
          ),
        ).toEqual([]);
        expect((await signedDirect(b, "release", githubRelease(), "release")).status).toBe(200);
        const { tagEvidenceNeeded, tagObservations } =
          await import("@/server/integrations/forge/tag-stage");
        const [tag] = await first.db
          .select()
          .from(integrationInbox)
          .where(eq(integrationInbox.eventType, "github.tag.state"));
        await machineHistory(first, accountId, size);
        const [unreferenced] = await first.db
          .select()
          .from(integrationInbox)
          .where(eq(integrationInbox.occurrenceId, "2"));
        async function inspect() {
          for (const lane of ["tags", "direct", "facts", "reservations", "delivery"])
            await s.claim(lane);
          await second.db.transaction(async (tx) => {
            expect(await tagObservations(tx, b.target, "absent")).toEqual([]);
            expect(await tagEvidenceNeeded(tx, must(tag, "signed tag"))).toBe(true);
            expect(await tagEvidenceNeeded(tx, must(unreferenced, "absent route"))).toBe(false);
          });
        }
        const visits = await machinePlans(second, async () => {
          await inspect();
          const before = operations.length;
          expect(await s.tick("tags")).toHaveLength(1);
          expect(
            operations.slice(before).filter((o) => o.op.type === "resolveTagCommit"),
          ).toHaveLength(2);
        });
        console.info("Forge release plans", { size, indexed, visits });
        for (const key of ["discovery", "observations", "retention"]) {
          expect(visits[key], key).toBeDefined();
          if (indexed && size > 100) expect(visits[key], key).toBeLessThan(200);
        }
      },
    );
    function scheduler() {
      const machine = scheduledMachine(second.db, { upgrade: () => Promise.resolve() });
      const api = createForgeMachineJobs(second.db, machine);
      const job = (lane: string) =>
        must(
          api.jobs.find((j) => j.name === "forge-pinned-" + lane),
          lane,
        );
      const claim = (lane: string, limit = 4) => job(lane).claim(second.db, { limit });
      async function tick(lane: string) {
        const items = await claim(lane);
        for (const item of items)
          expect(await executeMachine(job(lane), item)).toEqual({ next: null });
        return items;
      }
      return { job, claim, tick, api, machine };
    }
    it("bounded Forge restart reclaims direct and CI leases; tags wait for reconnect", async () => {
      const healthy = await stageHealthyTagAndCi(true);
      await first.query(
        "update webhook_deliveries set next_attempt_at=to_timestamp(1) where status='failed'",
      );
      await first.query(
        "update forge_ci_head_states set claim_token=gen_random_uuid(),claim_until=to_timestamp(1),due_at=null",
      );
      const s = scheduler();
      expect(await s.tick("direct")).toHaveLength(1);
      expect(await first.query("select status from webhook_deliveries")).toEqual([
        { status: "done" },
      ]);
      const [runtime] = await first.query<{ status: string }>(
        "select status from runtimes where id=$1",
        [runtimeId],
      );
      await first.query("update runtimes set status='idle' where id=$1", [runtimeId]);
      for (const lane of [
        "tags",
        "ciLease",
        "ci",
        "direct",
        "delivery",
        "deliveryLease",
        "reservations",
        "facts",
        "parked",
        "retention",
      ])
        expect(await s.claim(lane), lane).toEqual([]);
      await first.query("update forge_ci_head_states set eligible_checked_at=null");
      expect(await s.tick("ciLeaseWake")).toHaveLength(1);
      expect(await s.claim("ciLeaseWake")).toEqual([]);
      await first.query("update runtimes set status=$2 where id=$1", [
        runtimeId,
        must(runtime, "runtime").status,
      ]);
      const fresh = scheduler();
      expect(await fresh.tick("tags")).toHaveLength(1);
      expect(await fresh.tick("ciLease")).toHaveLength(1);
      await expectHealthyTagAndCi(healthy);
      await first.query(
        "update webhook_deliveries set created_at=now()-interval '25 hours', completed_at=now()-interval '24 hours'",
      );
      expect(await fresh.tick("retention")).toHaveLength(1);
      expect(await first.query("select id from webhook_deliveries")).toHaveLength(0);
    });

    it("bounded Forge CI admits a later capable account ahead of sleeping readers", async () => {
      await stageHealthyTagAndCi();
      const sleep = await createTestRuntime(first.db, { accountId: "sleeping" });
      await first.query(
        "update runtimes set status='idle',capabilities=(select capabilities from runtimes where id=$1) where id=$2",
        [runtimeId, sleep.runtimeId],
      );
      await first.query(
        `insert into forge_ci_head_states(account_id,provider,host,forge_repo_id,head_sha,authority,project_ids,due_at)
        select 'sleeping',provider,host,forge_repo_id,md5(n::text)||'12345678',authority,project_ids,to_timestamp(0)
        from forge_ci_head_states cross join generate_series(1,6)n where account_id=$1`,
        [accountId],
      );
      const s = scheduler();
      expect(await s.tick("ci")).toHaveLength(1);
      expect(operations.filter(({ op }) => op.type === "readCommitChecks")).toHaveLength(1);
      expect(await s.claim("ci")).toEqual([]);
    });

    it("bounded Forge sleeping signed proofs do not occupy a ready slot", async () => {
      const { b } = await stageHealthyTagAndCi();
      const s = scheduler();
      consumer = s.machine.consumer;
      for (let n = 0; n < 6; n++) {
        const tag = "v" + (n + 2);
        expect(
          (
            await signedDirect(
              b,
              tag,
              {
                ref: "refs/tags/" + tag,
                after: headSha,
                project: { id: 100, web_url: b.target.repoUrl },
                checkout_sha: headSha,
              },
              "Tag Push Hook",
            )
          ).status,
        ).toBe(200);
      }
      await first.query("update runtimes set status='idle'");
      expect(await s.claim("tags")).toEqual([]);
      const [last] = await first.query<{ id: string }>(
        `update integration_inbox set access_target=jsonb_set(jsonb_set(access_target,'{frozen,failed}','1'),'{frozen,due}','100') where payload->>'tag'='v7' returning id`,
      );
      expect(await s.tick("tags")).toMatchObject([{ id: must(last, "expired").id }]);
      expect(await s.claim("tags")).toEqual([]);
    });
    it("bounded Forge discards late discovery after abort and wraps maintenance under arrivals", async () => {
      await stageHealthyTagAndCi();
      await first.query(
        "update webhook_deliveries set created_at=to_timestamp(4),completed_at=to_timestamp(4)",
      );
      await first.query(`insert into webhook_deliveries(id,scope,delivery_id,event,body_sha256,status,created_at,completed_at)
      select 'old'||n,'app','old'||n,'push',repeat('0',64),'done',to_timestamp(2),to_timestamp(2) from generate_series(1,10000)n`);
      const s = scheduler();
      const job = s.job("retention");
      const held = await second.db.$client.connect();
      const abort = new AbortController();
      const late = job.claim(second.db, { limit: 1 }, abort.signal);
      abort.abort();
      try {
        expect(await job.claim(first.db, { limit: 1 })).toEqual([]);
        await first.query(`insert into webhook_deliveries(id,scope,project_id,remote_id,delivery_id,event,body_sha256,status,created_at,completed_at)
        select 'behind',scope,project_id,remote_id,'behind',event,body_sha256,status,to_timestamp(1),to_timestamp(1) from webhook_deliveries where scope='remote'`);
        s.api.committed("retention", "behind");
      } finally {
        held.release();
      }
      await expect(late).rejects.toThrow();
      expect(await s.claim("retention", 1)).toMatchObject([{ id: "behind", source: "hint" }]);
      for (let n = 2; n <= 313; n++) {
        if (n % 50 === 0)
          await first.query(
            "insert into webhook_deliveries(id,scope,delivery_id,event,body_sha256,status,created_at,completed_at) values ($1,'app',$1,'push',repeat('0',64),'done',to_timestamp(6),to_timestamp(6))",
            ["arrival" + n],
          );
        const page = await s.claim("retention");
        expect(page, n.toString()).toHaveLength(n === 313 ? 1 : 0);
      }
      expect(await s.claim("retention")).toMatchObject([{ id: "behind", source: "page" }]);
    }, 60000);
    it("bounded Forge offline expired proof settles without a provider", async () => {
      await stageHealthyTagAndCi();
      await first.query("update runtimes set status='idle'");
      await first.query(
        "update integration_inbox set access_target=jsonb_set(access_target,'{frozen,failed}','1') where event_type='gitlab.tag.state'",
      );
      const reads = operations.length;
      expect(await scheduler().tick("tags")).toHaveLength(1);
      expect(operations).toHaveLength(reads);
      expect(
        await first.query(
          "select access_target#>>'{frozen,refusal}' reason from integration_inbox where event_type='gitlab.tag.state'",
        ),
      ).toEqual([{ reason: "tag_proof_expired" }]);
    });

    it.each([100, 10000])(
      "bounded Forge reservation recovers an orphan only after loss of the pending binding among %i other receipts",
      async (size) => {
        await stageHealthyTagAndCi(true);
        const s = scheduler();
        expect(await s.tick("reservations")).toHaveLength(0);
        await first.query(
          "update webhook_deliveries set status='done', completed_at=clock_timestamp(),last_error='rejected'",
        );
        await first.query(
          `insert into webhook_deliveries(id,scope,project_id,remote_id,delivery_id,event,body_sha256,status,next_attempt_at,retry_repo_snapshot)
        select 'else'||n,scope,project_id,remote_id,'else'||n,event,body_sha256,'failed',now()+interval '1 hour',
          jsonb_build_object('forgeRouting',jsonb_build_object('machine',jsonb_build_object('binding',gen_random_uuid())))
        from webhook_deliveries cross join generate_series(1,$1::int)n where scope='remote'`,
          [size],
        );
        await first.query("analyze webhook_deliveries");
        const baseline = await machinePlans(second, async () => {
          expect(await scheduler().claim("reservations")).toHaveLength(1);
        });
        await first.query(machineProbes);
        const indexed = await machinePlans(second, async () => {
          expect(await s.tick("reservations")).toHaveLength(1);
        });
        console.info("Forge binding plans", { size, baseline, indexed });
        if (size > 100) expect(indexed.discovery).toBeLessThan(200);
        expect(await s.claim("reservations")).toHaveLength(0);
        expect(
          await first.query(
            "select access_target#>>'{frozen,refusal}' reason from integration_inbox where event_type='gitlab.tag.state'",
          ),
        ).toEqual([{ reason: "lost_admission" }]);
      },
    );

    it("bounded Forge rechecks a contended middle direct receipt at one free slot", async () => {
      await stageHealthyTagAndCi(true);
      const [row] = await first.query<{ id: string }>(
        "update webhook_deliveries set next_attempt_at=to_timestamp(5) returning id",
      );
      const id = must(row, "direct").id;
      await first.query(
        `insert into webhook_deliveries(id,scope,project_id,remote_id,delivery_id,event,body_sha256,status,next_attempt_at)
      select 'busy'||n,scope,project_id,remote_id,'busy'||n,event,body_sha256,'failed',to_timestamp(case when n<=45 then 1 else 9 end)
      from webhook_deliveries cross join generate_series(1,90)n where id=$1`,
        [id],
      );
      const s = scheduler();
      s.api.committed("direct", id);
      const item = must((await s.claim("direct", 1))[0], "hint");
      expect(item.id).toBe(id);
      const locker = await env.session("locked");
      await locker.query("begin");
      try {
        await locker.query("select id from webhook_deliveries where id=$1 for update", [id]);
        expect(await executeMachine(s.job("direct"), item)).toEqual({ next: null });
      } finally {
        await locker.query("rollback");
      }
      for (let i = 0; i < 5; i++) {
        await first.query(
          `insert into webhook_deliveries(id,scope,project_id,remote_id,delivery_id,event,body_sha256,status,next_attempt_at)
          select $2,scope,project_id,remote_id,$2,event,body_sha256,'failed',to_timestamp(10)
          from webhook_deliveries where id=$1`,
          [id, "fresh" + i],
        );
        s.api.committed("direct", "fresh" + i);
        const [candidate] = await s.claim("direct", 1);
        if (candidate?.id === id) {
          expect(candidate.source).toBe("retry");
          expect(await executeMachine(s.job("direct"), candidate)).toEqual({ next: null });
          break;
        }
      }
      expect(await first.query("select status from webhook_deliveries where id=$1", [id])).toEqual([
        { status: "done" },
      ]);
    });
    async function stageHealthyTagAndCi(defer = false) {
      const { reconcilePinnedCiDemand } = await import("@/server/integrations/forge/ci-demand");
      const { b, taskId } = await gitlabReleaseOwner();
      if (defer) {
        const { createForgeMachine } = await import("@/server/integrations/forge/machine");
        consumer = stopAtAdmission(
          createForgeMachine(first.db, { upgrade: () => Promise.resolve() }),
        );
      }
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
      ).toBe(defer ? 500 : 200);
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

    it("hosted tag worker confirms the original owner under an unrelated grant lock", async () => {
      const { createForgeMachine } = await import("@/server/integrations/forge/machine");
      const machine = createForgeMachine(second.db, { upgrade: () => Promise.resolve() });
      consumer = machine.consumer;
      const healthy = await stageHealthyTagAndCi();
      await remote("other", "ro", "other", "gitlab", "101");
      const { anchor } = await requireRemoteSelection(first.db, healthy.b.target);
      await grantApp(["other"], anchor.integrationId);
      const locker = await env.session("sibling");
      await locker.query("begin");
      try {
        expect(
          await locker.query(
            "select project_id from account_integration_projects where project_id='other' for update",
          ),
        ).toHaveLength(1);
        await machine.restart();
        await expectHealthyTagAndCi(healthy);
      } finally {
        await locker.query("rollback");
      }
    });
    it.each([100, 10000])(
      "bounded Forge tag birth and prior expiry across %i old pushes",
      async (size) => {
        const { b, taskId } = await preparePinnedPrOwner("comment.created", headSha);
        const s = scheduler();
        consumer = s.machine.consumer;
        const send = async (tag: string) => {
          expect(
            (await signedDirect(b, tag, { ...githubTag(), ref: "refs/tags/" + tag }, "push"))
              .status,
          ).toBe(200);
        };
        await first.query(
          `insert into git_push_requests(id,task_id,project_id,coordinator_agent_id,runtime_id,repo_url,git_provider,forge_repo_id,default_branch,branch,origin,timeout_seconds,state,head_sha,deadline_at,completed_at,created_at)
        select 'earlier-'||n,task_id,project_id,coordinator_agent_id,runtime_id,repo_url,git_provider,forge_repo_id,default_branch,branch,origin,timeout_seconds,state,md5(n::text)||'12345678',deadline_at,completed_at,to_timestamp(n)
        from git_push_requests cross join generate_series(1,$1::int)n where task_id=$2`,
          [size, taskId],
        );
        await machineHistory(first, accountId, size);
        await first.query("analyze git_push_requests");
        const snapshot = () =>
          first.query<{ heads: number; bytes: number }>(
            "select jsonb_array_length(payload->'heads') heads,octet_length(payload::text) bytes from integration_inbox where connection_key='forge-tag-prior:v1'",
          );
        const one = async () => {
          const [stage] = await s.claim("tags", 1);
          expect(await executeMachine(s.job("tags"), must(stage, "live tag"))).toEqual({
            next: null,
          });
        };
        await send("first");
        const base = await machinePlans(second, one);
        expect(await snapshot()).toEqual([]);
        expect(base.pages).toBeUndefined();
        expect(
          await first.query(
            "select task_id from integration_inbox where connection_key='forge-confirmed-tag:v1'",
          ),
        ).toEqual([{ task_id: taskId }]);
        const { tagEvidenceNeeded } = await import("@/server/integrations/forge/tag-stage");
        const [tag] = await first.db
          .select()
          .from(integrationInbox)
          .where(eq(integrationInbox.connectionKey, "forge-confirmed-tag:v1"));
        async function expiry(expected: boolean) {
          const row = must(tag, "repo");
          expect(
            await second.db.transaction((tx) =>
              tagEvidenceNeeded(tx, { ...row, connectionKey: "forge-tag-prior:v1" }),
            ),
          ).toBe(expected);
        }
        const absent = await machinePlans(second, () => expiry(false));
        await installInboxProbes(`create index probe_open_repo on integration_inbox((access_target#>>'{frozen,repo}'))
        where connection_key='forge_staged_fact:v1' and access_target#>>'{frozen,completion}' is null;
        create index probe_tag_head on git_push_requests((lower(head_sha)),task_id) where state='succeeded' and head_sha is not null;
        ${branchProbe}
        analyze integration_inbox; analyze git_push_requests`);
        const indexed = await machinePlans(second, () => expiry(false));
        await send("second");
        await send("other");
        const shared = await machinePlans(second, async () => {
          await one();
          await expiry(true);
        });
        await one();
        await expiry(false);
        const prior = await snapshot();
        expect(prior).toEqual([]);
        expect(shared.pages).toBeUndefined();
        const { atBirth, nextInterval } = await import("@/server/integrations/forge/tag-owner");
        const visible = async (n: number) =>
          second.db.transaction(async (tx) => {
            const tags = [];
            for await (const h of atBirth(tx, b.target, n, { head: headSha }))
              if (h.tag) tags.push(h.tag);
            return tags.sort();
          });
        expect(await visible(3)).toEqual(["first"]);
        await processPending();
        await first.query("update task_input_mailbox set drained_at=now() where task_id=$1", [
          taskId,
        ]);
        await first.query(`drop index probe_open_repo,probe_tag_head,probe_push;
          update integration_inbox set created_at=clock_timestamp()-interval '2 days',
          access_target=jsonb_set(access_target,'{frozen,completion,retainThroughMs}','1')
          where connection_key='forge_staged_fact:v1' and event_type='github.tag.state' and payload->>'tag' in ('first','second','other')`);
        const swept = await runTasklessExpiry(first.db, { tables: ["integration_inbox"] });
        expect(swept.deleted).toBe(3);
        expect(
          await first.query(
            "select id from integration_inbox where connection_key='forge_staged_fact:v1' and payload->>'tag' in ('first','second','other')",
          ),
        ).toEqual([]);
        const fresh = await second.db.transaction((tx) => nextInterval(tx, b.target));
        expect(fresh).toBe(4);
        expect(await visible(fresh)).toEqual(["first", "other", "second"]);
        // Same repository, older confirmations. Only the retained high cut
        // can fence the new signed birth after all three stages expire.
        await first.query(
          `insert into integration_inbox(account_id,task_id,provider,connection_key,occurrence_id,subject_key,payload_hash,event_class,event_type,actor,envelope,payload,received_at,access_target)
          select account_id,task_id,provider,connection_key,'confirmed-'||n,subject_key,payload_hash,event_class,event_type,actor,envelope,
          payload || jsonb_build_object('tag','confirmed-'||n,'head',md5(n::text)||'12345678'),received_at,access_target
          from integration_inbox cross join generate_series(1,$1::int)n where connection_key='forge-confirmed-tag:v1' and payload->>'tag'='first'`,
          [size],
        );
        expect(
          await first.query(
            "select count(*)::int n,max((payload->>'cut')::int) cut from integration_inbox where connection_key='forge-confirmed-tag:v1'",
          ),
        ).toEqual([{ n: size + 3, cut: 3 }]);
        await first.query("analyze integration_inbox");
        const birth = async (name: string, interval: number) => {
          const costs = await machinePlans(first, () => send(name));
          expect(
            await first.query(
              "select (access_target#>>'{frozen,interval}')::int n from integration_inbox where connection_key='forge_staged_fact:v1' and event_type='github.tag.state' and payload->>'tag'=$1",
              [name],
            ),
          ).toEqual([{ n: interval }]);
          return must(costs.interval, "signed birth interval");
        };
        const actual = await birth("fresh", fresh);
        await installInboxProbes(
          `create index probe_stage_interval on integration_inbox((access_target#>>'{frozen,repo}'),((access_target#>>'{frozen,interval}')::int) desc nulls last) where connection_key='forge_staged_fact:v1'; analyze integration_inbox`,
        );
        const stageOnly = await birth("stage-only", fresh + 1);
        await installInboxProbes(
          `create index probe_cut on integration_inbox(subject_key,((payload->>'cut')::int) desc nulls last) where connection_key='forge-confirmed-tag:v1'; analyze integration_inbox`,
        );
        const ordered = await birth("ordered", fresh + 2);
        console.info("Signed intervals", { size, actual, stageOnly, ordered });
        expect(ordered).toBeLessThanOrEqual(100);
        console.info("Forge prior", JSON.stringify({ size, base, absent, indexed, shared, prior }));
        if (size > 100) {
          expect(indexed.priorExpiry).toBeLessThan(20);
          expect(shared.headWitness).toBeLessThan(100);
        }
      },
      120000,
    );
    it.each(["preparation", "dispatch"])(
      "bounded Forge reoffers a release exactly after %s contention",
      async (phase) => {
        const { b } = await preparePinnedPrOwner("comment.created", headSha);
        await publishPinnedPrFollowup(b, "release", true);
        await first.query(
          "update project_subscriptions set enabled=false where 'github.tag'=any(event_types)",
        );
        const s = scheduler();
        consumer = s.machine.consumer;
        expect((await signedDirect(b, "tag", githubTag(), "push")).status).toBe(200);
        await s.tick("tags");
        expect((await signedDirect(b, "release", githubRelease(), "release")).status).toBe(200);
        const [proof] = await first.query<{
          id: string;
        }>(`update integration_inbox set access_target=jsonb_set(access_target,'{frozen,due}','5')
        where connection_key='forge_staged_fact:v1' and access_target#>>'{frozen,completion}' is null returning id`);
        const id = must(proof, "release").id;
        await first.query(
          `insert into integration_inbox(account_id,provider,connection_key,occurrence_id,payload_hash,event_class,event_type,actor,envelope,payload,access_target,received_at)
        select account_id,provider,connection_key,'busy-'||n,payload_hash,event_class,event_type,actor,envelope,payload,
        jsonb_set(access_target,'{frozen,due}',to_jsonb(case when n<=50 then 1 else 9 end)),received_at
        from integration_inbox cross join generate_series(1,100)n where id=$1`,
          [id],
        );
        const jobs = scheduler();
        jobs.api.committed("tags", id);
        const [item] = await jobs.claim("tags", 1);
        expect(item).toMatchObject({ id, source: "hint" });
        const locker = await env.session("coverage");
        const commands = await import("@/server/runtime/commands");
        const send = commands.sendRuntimeCommand;
        const claim = jobs.machine.tags.claim;
        async function hold() {
          await locker.query("begin");
          expect(
            (
              await locker.query(
                "select id from account_integrations where account_id=$1 for update",
                [accountId],
              )
            ).length,
          ).toBeGreaterThan(0);
        }
        const claimSpy = vi.spyOn(jobs.machine.tags, "claim").mockImplementation(async (key) => {
          const c = await claim(key);
          if (phase === "preparation") await hold();
          return c;
        });
        const spy = checkedSpyOn(commands, "sendRuntimeCommand").mockImplementation(
          async (...args) => {
            if (
              phase === "dispatch" &&
              args[1].type === "ProviderOp" &&
              args[1].op.type === "resolveTagCommit"
            )
              await hold();
            return send(...args);
          },
        );
        const before = operations.length;
        try {
          expect(await executeMachine(jobs.job("tags"), must(item, "hint"))).toEqual({
            next: null,
          });
          expect(spy).toHaveBeenCalledTimes(phase === "dispatch" ? 1 : 0);
          expect(operations.slice(before).filter((o) => o.op.type === "resolveTagCommit")).toEqual(
            [],
          );
        } finally {
          spy.mockRestore();
          claimSpy.mockRestore();
          await locker.query("rollback");
        }
        expect(
          await first.query("select access_target from integration_inbox where id=$1", [id]),
        ).toMatchObject([{ access_target: { frozen: { claim: null, failed: null, due: 5 } } }]);
        const retry = await jobs.claim("tags", 1);
        expect(retry).toMatchObject([{ id, source: "retry" }]);
        await first.query("delete from integration_inbox where occurrence_id like 'busy-%'");
        expect(await executeMachine(jobs.job("tags"), must(retry[0], "retry"))).toEqual({
          next: null,
        });
        expect(
          operations.slice(before).filter((o) => o.op.type === "resolveTagCommit"),
        ).toHaveLength(2);
        expect(await jobs.claim("tags")).toEqual([]);
      },
    );
    it("held tag restart yields after claim at physical dispatch without starting a retry episode", async () => {
      const { b, taskId } = await gitlabReleaseOwner();
      const { createForgeMachine } = await import("@/server/integrations/forge/machine");
      const m = createForgeMachine(second.db, { upgrade: () => Promise.resolve() });
      consumer = m.consumer;
      expect(
        (
          await signedDirect(
            b,
            "tag",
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
      const snapshot = () =>
        first.query(
          "select access_target from integration_inbox where connection_key='forge_staged_fact:v1'",
        );
      const locker = await env.session("dispatch");
      const commands = await import("@/server/runtime/commands");
      const send = commands.sendRuntimeCommand;
      const spy = checkedSpyOn(commands, "sendRuntimeCommand").mockImplementation(
        async (...args) => {
          if (args[1].type === "ProviderOp" && args[1].op.type === "resolveTagCommit") {
            await locker.query("begin");
            await locker.query("select id from accounts where id=$1 for update", [accountId]);
          }
          return send(...args);
        },
      );
      try {
        await m.restart();
        expect(spy).toHaveBeenCalledOnce();
        expect(operations.filter((o) => o.op.type === "resolveTagCommit")).toEqual([]);
      } finally {
        spy.mockRestore();
        await locker.query("rollback");
      }
      expect(await snapshot()).toMatchObject([
        {
          access_target: {
            frozen: { failed: null, claim: { token: expect.any(String) as string } },
          },
        },
      ]);
      await first.query(
        "update integration_inbox set access_target=jsonb_set(access_target,'{frozen,claim,until}','1') where connection_key='forge_staged_fact:v1'",
      );
      await m.restart();
      expect(
        await first.query(
          "select task_id from integration_inbox where connection_key='forge-confirmed-tag:v1'",
        ),
      ).toEqual([{ task_id: taskId }]);
      expect(operations.filter((o) => o.op.type === "resolveTagCommit")).toHaveLength(1);
    });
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
      await first.query("update runtimes set status='idle' where id=$1", [runtimeId]);
      const [proof] = await first.query<{ id: string }>(
        "select id from integration_inbox where event_type='gitlab.release.state'",
      );
      expect(await m.tags.claim(must(proof, "proof").id)).toBeUndefined();
      expect(await scheduler().claim("tags")).toEqual([]);
      await m.tags.drain();
      expect(await wake()).toBe(true);
      await first.query("update project_subscriptions set enabled=false");
      expect(await wake()).toBe(false);
      const reads = operations.length;
      expect(await scheduler().tick("tags")).toHaveLength(1);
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
      "batch unchanged",
      "batch tied",
    ])("held tag demand is bound for proof and delivery-only waits (%s)", async (scenario) => {
      const mode = scenario.replace("batch ", "");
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
        (await first.db.execute(sql`select ${runtimeRepositoryInFlightSql(id)} as busy`)).rows[0]
          ?.busy;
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
      expect(await hasRuntimeDueWork(first.db, runtimeId)).toBe(true);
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
        expect(await wake(runtimeId, "candidate")).toBe(true);
        expect(await hasRuntimeDueWork(first.db, runtimeId)).toBe(active);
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
        const { createStagedForgeDeliveryJob } =
          await import("@/server/integrations/routing/processor");
        const batchJob = createStagedForgeDeliveryJob(second.db);
        if (scenario === mode) await processPending(second.db);
        else {
          const offline = await measureDelivery(second, batchJob, 1);
          expect(offline).toHaveLength(active ? 0 : 1);
          for (const row of offline) await batchJob.complete(row, await batchJob.run(row));
          expect((await deliveries())[0]?.claimToken).toBeNull();
        }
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
          if (scenario === mode) await processPending(second.db);
          else {
            const ready = must((await measureDelivery(second, batchJob))[0], "online");
            await batchJob.complete(ready, await batchJob.run(ready));
          }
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
        expect(await wake(runtimeId, "candidate")).toBe(true);
        expect(await hasRuntimeDueWork(first.db, runtimeId)).toBe(false);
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

    it.each([
      "survivor",
      "departing",
      "cancelled",
      "retention",
      "candidate",
      "eligible",
      "different revision",
      "account",
    ])(
      "held tag preserves a disappearing competing project at the first-bind boundary (%s)",
      async (mode) => {
        const eligible = mode === "eligible" || mode === "different revision";
        const candidate = mode === "candidate" || eligible;
        consumer = createForgeRemoteIngress({ stageVerified });
        const { b, taskId: survivor } = await preparePinnedPrOwner("comment.created", headSha);
        if (candidate) await publishPinnedPrFollowup(b, "tag", true);
        const c = await remote("departing", "depart", "shared");
        if (mode === "survivor" || mode === "account") await installApp(["departing"]);
        else {
          const { anchor } = await requireRemoteSelection(first.db, b.target);
          await grantApp(["departing"], anchor.integrationId);
        }
        const taskId = ulid();
        const other = await activate(c);
        const departingHead = eligible ? "a".repeat(40) : headSha;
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
              insertPrProof(
                ownerTx,
                taskId,
                task.projectId,
                randomUUID(),
                departingHead,
                undefined,
                departingHead,
              ),
          }),
        );
        await first.query("delete from project_subscriptions where project_id='departing'");
        // These evidence-only agents have no workspace or session to purge.
        if (candidate || mode === "account")
          await first.db
            .update(agents)
            .set({ runtimeId: null })
            .where(inArray(agents.taskId, [taskId, survivor]));
        const raw = {
          repository: { ...itemRepo, pushed_at: revisionTime },
          sender: actor,
          ref: "refs/tags/build/v1",
          after: "d".repeat(40),
        };
        if (candidate || mode === "account" || mode === "departing" || mode === "cancelled")
          expect((await signedDirect(c, "first-before-delete", raw, "push")).status).toBe(200);
        expect((await signedDirect(b, "held-before-delete", raw, "push")).status).toBe(200);
        if (mode === "retention") {
          const { retainArchivedTask, shifted, DAY_MS } =
            await import("../helpers/task-retention-due-work");
          await installLegacyTaskStatusPreset(first.db, taskId, "completed");
          await first.db
            .update(taskStates)
            .set({ finishedAt: shifted(-30 * DAY_MS) })
            .where(eq(taskStates.taskId, taskId));
          const worktree = await import("@/server/engine/worktree-cleanup");
          const cleanup = vi
            .spyOn(worktree, "cleanupTaskWorktrees")
            .mockImplementation(async (_db, _id, _repo, options) => {
              await options?.beforeCleanup?.();
            });
          try {
            await retainArchivedTask(first.db, taskId);
          } finally {
            cleanup.mockRestore();
          }
          expect(await first.query("select id from tasks where id=$1", [survivor])).toHaveLength(1);
          expect(
            await first.query(
              "select task_id from integration_inbox where connection_key='forge-tag-prior:v1' and payload->>'taskId'=$1 and jsonb_array_length(payload->'heads')>0",
              [taskId],
            ),
          ).toEqual([{ task_id: null }]);
          await tagJob(second.db).drain();
          expect((await signedDirect(b, "held-before-delete", raw, "push")).status).toBe(200);
          await tagJob(second.db).drain();
          await processPending();
          expect(
            await first.query(
              "select id from integration_inbox where connection_key='forge-confirmed-tag:v1'",
            ),
          ).toHaveLength(0);
          expect(await deliveries()).toHaveLength(0);
          expect(await first.db.select().from(taskInputMailbox)).toHaveLength(0);
          return;
        }
        if (candidate || mode === "account") {
          const root = createRepositoryRoot(first.db);
          const caller = root.router.createCaller(browserContext());
          const facts = await import("@/server/integrations/forge/staged-repository-facts");
          using spy = vi.spyOn(facts, "guardTagBirthsBeforeProjectCascade");
          await detachHook("depart");
          if (mode === "account") {
            for (const { id } of await first.db
              .select({ id: projectGitRemotes.id })
              .from(projectGitRemotes))
              await detachHook(id);
            expect(await caller.account.delete({ accountId })).toEqual({ status: "deleted" });
            expect(spy).not.toHaveBeenCalled();
            expect(await first.query("select id from integration_inbox")).toEqual([]);
            return;
          }
          const { HardDeleteCleanupPending } = await import("@/server/engine/hard-delete");
          const evidence = () =>
            first.query(
              "select id, access_target#>'{frozen,excluded}' as excluded from integration_inbox where event_type='github.tag.state' order by id",
            );
          const before = await evidence();
          expect(before).toHaveLength(2);
          // Fail the cascade itself: an exclusion committed during the earlier drain would survive.
          const wave = await import("@/server/db/wave1-deletion");
          const preDelete = wave.preDeleteWave1ProjectData;
          using cascade = vi.spyOn(wave, "preDeleteWave1ProjectData");
          cascade.mockImplementation(async (...args) => {
            await preDelete(...args);
            throw new HardDeleteCleanupPending();
          });
          expect(await caller.project.deleteForAccount({ accountId, id: "departing" })).toEqual({
            status: "deleting",
          });
          expect(spy).toHaveBeenCalledTimes(1);
          expect(spy).toHaveBeenCalledBefore(cascade);
          expect(spy.mock.calls[0]?.[0]).toBe(cascade.mock.calls[0]?.[0]);
          expect(await evidence()).toEqual(before);
          expect(await first.query("select id from tasks where id=$1", [taskId])).toHaveLength(1);
          expect(
            await first.query(
              "select id,blocked_reason,claim_token,due_at is not null as scheduled from hard_deletion_requests",
            ),
          ).toEqual([
            { id: "departing", blocked_reason: null, claim_token: null, scheduled: true },
          ]);
          cascade.mockRestore();
          await first.query(
            "update hard_deletion_requests set due_at=to_timestamp(1),retry_not_before=null where id='departing'",
          );
          const worker = root.automation.jobs.deletion;
          const item = must((await worker.claim(first.db, { limit: 1 }))[0], "retry");
          expect(item.row.id).toBe("departing");
          await worker.run(item);
          expect(spy).toHaveBeenCalledTimes(2);
          expect(await first.query("select id from projects where id='departing'")).toEqual([]);
          expect(
            await first.query(
              "select birth.access_target#>>'{frozen,state}' as state, birth.access_target#>>'{frozen,completion,kind}' as completion from integration_inbox copy join integration_inbox birth on birth.id::text=copy.access_target#>>'{frozen,birth}' where copy.access_target#>>'{frozen,target,remoteId}'='b' and birth.access_target#>>'{frozen,target,remoteId}'='depart'",
            ),
          ).toEqual([{ state: "discarded", completion: "deletion_cancelled" }]);
          expect(await evidence()).not.toEqual(before);
        } else {
          const {
            guardTagBirthsBeforeProjectCascade,
            cancelStagedForgeRepositoryFactsForDeletion,
          } = await import("@/server/integrations/forge/staged-repository-facts");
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
          await first.query(
            "update hard_deletion_requests set claim_token=$1 where id='departing'",
            [replacement],
          );
          await expect(run(claim.claimToken)).rejects.toThrow("displaced");
          await expect(run(replacement, true)).rejects.toThrow("rollback");
          await run(replacement);
        }
        expect(
          await first.query(
            "select id from integration_inbox where event_type='github.tag.state' and access_target#>>'{frozen,target,remoteId}'='b' and access_target#>>'{frozen,completion}' is null and jsonb_array_length(access_target#>'{frozen,route,routing,candidates}')>0",
          ),
        ).toHaveLength(1);
        await tagJob(second.db).drain();
        expect(
          await first.query(
            "select access_target#>>'{frozen,refusal}' reason from integration_inbox where event_type='github.tag.state' and access_target#>>'{frozen,target,remoteId}'='b'",
          ),
        ).toEqual([{ reason: eligible ? null : "owner_changed" }]);
        await processPending();
        const followup = { taskId: survivor, status: "settled", decision: "followup" };
        expect(await deliveries(), await reportDeliveries()).toMatchObject(
          eligible ? [followup] : [],
        );
        expect(await first.db.select().from(taskInputMailbox)).toMatchObject(
          eligible ? [{ taskId: survivor }] : [],
        );
        if (!candidate) return;

        if (mode === "different revision") {
          // A different signed push of the same object cannot replace the lost admission.
          await first.query(
            "delete from integration_inbox where event_type='github.tag.state' and access_target#>>'{frozen,target,remoteId}'='b'",
          );
          const next = githubTag("2026-10-20T10:00:30Z");
          expect((await signedDirect(b, "different", next, "push")).status).toBe(200);
          await tagJob(second.db).drain();
          await processPending();
        }
        await publishPinnedPrFollowup(b, "release", true);
        const beforeRelease = await deliveries();
        expect((await signedDirect(b, "after-delete", githubRelease(), "release")).status).toBe(
          200,
        );
        await tagJob(second.db).drain();
        const allowed = mode === "eligible";
        expect(
          await first.query(
            "select access_target#>>'{frozen,refusal}' reason from integration_inbox where event_type='github.release.state'",
          ),
        ).toEqual([{ reason: allowed ? null : "tag_history_incomplete" }]);
        await processPending();
        const released = (await deliveries()).filter(
          (d) => !beforeRelease.some((prior) => prior.id === d.id),
        );
        expect(released, await reportDeliveries()).toMatchObject(allowed ? [followup] : []);
        if (allowed) {
          expect(
            await first.query(
              "select i.event_type, m.task_id from task_input_mailbox m join integration_inbox_deliveries d on d.id=m.delivery_id join integration_inbox i on i.id=d.inbox_id order by m.sequence",
            ),
          ).toEqual([
            { event_type: "github.tag", task_id: survivor },
            { event_type: "github.release", task_id: survivor },
          ]);
        }
      },
    );

    it.each(["native", "direct"] as const)(
      "held tag %s before Connect cannot gain a route from another signed copy",
      async (order) => {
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

    async function browserStart(projectId: string, taskId: string, executionId = runtimeId) {
      const caller = taskRouter.createCaller(browserContext());
      const read = () => caller.repositorySetup({ projectId, taskId });
      const { cardChangeSeq } = await read();
      const command = {
        projectId,
        taskId,
        runtimeId: executionId,
        expectedCardChangeSeq: cardChangeSeq,
        adapterType: "claude",
        model: "sonnet",
        action: { kind: "start_task", ownerKind: "task", ownerId: null },
        commandId: randomUUID(),
      } as const;
      return { read, cardChangeSeq, start: () => caller.startTask(command) };
    }

    async function expectForgeRefusalAndRetry(
      start: Awaited<ReturnType<typeof browserStart>>["start"],
    ) {
      for (let attempt = 0; attempt < 2; attempt++) {
        await expect(start()).rejects.toMatchObject({
          code: "PRECONDITION_FAILED",
          message: "Forge start authority is no longer available",
        });
        expect(await first.db.$count(agents)).toBe(0);
        expect(await first.db.$count(pendingAgentInputs)).toBe(0);
      }
    }

    async function confirmResolverCheckout(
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
      const kind = launchEpoch ? "runtime_wake" : "runtime_spawn";
      const effect = must(
        (
          await first.db
            .select()
            .from(taskEffects)
            .where(
              and(
                eq(taskEffects.taskId, taskId),
                eq(taskEffects.effectKind, kind),
                eq(taskEffects.spawnIncarnationId, must(agent.turnIncarnationId, "incarnation")),
              ),
            )
        )[0],
        "checkout effect",
      );
      const attempt = launchEpoch
        ? runtimeWakeAttemptFromEffect(effect)
        : runtimeSpawnAttemptFromEffect(effect);
      const readEffect = async () =>
        must(
          (await first.db.select().from(taskEffects).where(eq(taskEffects.id, effect.id)))[0],
          "launch",
        );
      if (effect.state === "pending") {
        await runEffectSweep(first.db, { kinds: [kind], effectIds: [effect.id], limit: 1 });
      }
      const ack = await readEffect();
      expect(ack, JSON.stringify([runtimeCommands, ack.state, ack.lastError])).toMatchObject({
        state: "ambiguous",
        ambiguityDetail: { kind: "spawn_ack_without_evidence" },
      });
      const { command } = must(
        launches?.find((row) => row.commandId === attempt.commandId),
        "checkout command",
      );
      expect(command).toMatchObject({
        taskId,
        agentId: String(agent.id),
        executionGeneration: agent.executionGeneration,
        spawnIncarnationId: agent.turnIncarnationId,
        gitConfig: {
          repoUrl,
          verifiedOwner: {
            provider: "github",
            forgeOrigin: "https://github.com",
            repositoryId: repoId,
          },
          worktree: {
            type: "Branch",
            branch: headBranch,
            ...(launchEpoch
              ? { adoptRemoteHead: true, adoptLocalExpectedSha: headSha }
              : { expectedRemoteHeadSha: headSha }),
          },
        },
      });
      const identity = {
        agentId: command.agentId,
        executionGeneration: command.executionGeneration,
        spawnIncarnationId: command.spawnIncarnationId,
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
      else expect((await readTask())?.codeTargetRemoteHeadSha).toBeNull();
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
      expect((await readEffect()).state).toBe("succeeded");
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
        const { b, taskId, artifactId, revisionId } = await preparePinnedPrOwner(
          "comment.created",
          headSha,
          true,
        );
        launches = [];
        const initial = mode === "post-start first reopen";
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
              codeTargetRemoteHeadSha: initial ? null : headSha,
            })
            .where(eq(tasks.id, taskId));
        }
        const { start } = await browserStart(b.target.projectId, taskId);
        await deferredPostCommitWork.run([], start);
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
        const initialReceipt = initial ? await confirmResolverCheckout(taskId, headSha, 0) : null;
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
        const started =
          initialReceipt ??
          (postStart ? await confirmResolverCheckout(taskId, headSha, originalEpoch) : null);
        if (mode === "checkout before drain") await confirmResolverCheckout(taskId, headSha);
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
          await confirmResolverCheckout(
            taskId,
            mode === "different checkout" ? "e".repeat(40) : headSha,
          );
        } else if (!postStart && mode !== "checkout before drain") {
          await first.db
            .update(agents)
            .set({ state: "idle", pid: 42, turnIncarnationId: randomUUID() })
            .where(eq(agents.taskId, taskId));
          await first.db
            .update(taskEffects)
            .set({ state: "succeeded" })
            .where(eq(taskEffects.taskId, taskId));
        }
        await dispatchToPeer(assignment.targetAgentId);
        if (mode === "unrelated epoch" || mode === "different checkout") {
          expect(inputFrames).toHaveLength(0);
          expect(await first.db.$count(pendingAgentInputs)).toBe(0);
        } else {
          expect(inputFrames).toHaveLength(1);
          expect(inputTexts()[0]).toContain(mode === "open" || postStart ? text : "edited text");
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
            receipt = await confirmResolverCheckout(taskId, headSha, originalEpoch + 1, 3);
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
          await dispatchToPeer(assignment.targetAgentId);
          expect(inputFrames).toHaveLength(2);
          expect(inputTexts()[1]).toContain("source message edited: edited text");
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
      const b = await activate(rb, "comment.created", await offlineExecution());
      const followup = await publishPinnedPrFollowup(b, "pr.updated");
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
      const frozen = forgeRoutingEvidenceSchema.parse(must(inbox, "staged PR").accessTarget.frozen);
      expect(frozen).toMatchObject({
        authority: { anchor: { remoteId: c.target.remoteId } },
        routing: { owner: null, createProjectId: a.target.projectId },
      });
      expect(frozen.routing.candidates).toContainEqual(
        expect.objectContaining({
          projectId: b.target.projectId,
          action: "follow_up",
          revisionId: followup.revisionId,
        }),
      );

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
        // The late continuation takes precedence over the frozen PR candidate.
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
              const a = await activate(row, "comment.created", await offlineExecution());
              return { a, b: a };
            })()
          : await splitCredentials("comment.created", await offlineExecution());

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
        const { a, b } = await splitCredentials("comment.created", await offlineExecution());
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
        if (kind === "direct")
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

    async function signedReviewOwners() {
      const row = await remote("a", "ra", "shared");
      await installApp(["a"]);
      await first.query(
        `update account_integrations set config=jsonb_set(config,'{capabilities,permissions}',(config#>'{capabilities,permissions}') || '{"pull_requests":"write","statuses":"read","checks":"read","actions":"read"}'::jsonb) where id='installation'`,
      );
      const binding = await activate(row);
      const add = async (number: number, base = baseBranch, distinct = false) => {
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
              baseBranch: base,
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
                  ...(distinct
                    ? { prNumber: number, prUrl: row.target.repoUrl + "/pull/" + number }
                    : {}),
                  refData: {
                    headSha,
                    headBranch,
                    providerTargetBranch: base,
                    providerId: distinct ? String(1000 + number) : "987",
                    repository: { provider: "github", host: "github.com", forgeRepoId: repoId },
                  },
                })
                .where(eq(artifacts.id, artifact));
            },
          }),
        );
        return id;
      };

      return { row, add };
    }
    it("machine signed base push commits 128 urgent requests then resumes the original suffix", async () => {
      const { add } = await signedReviewOwners();
      const owners: string[] = [];
      for (let n = 1; n <= 129; n++) owners.push(await add(n, baseBranch, true));
      await add(130, "other-base", true);
      consumer = createForgeRemoteIngress({ stageVerified: (_, d) => Promise.resolve(d.binding) });
      const send = () =>
        signedNative(
          "busy-base",
          {
            repository: itemRepo,
            sender: actor,
            ref: "refs/heads/" + baseBranch,
            after: "c".repeat(40),
            before: "1".repeat(40),
          },
          42,
          "push",
        );
      const measured = instrumentPostgresPool(first.db.$client);
      try {
        measured.start();
        const started = performance.now();
        expect((await send()).status).toBe(200);
        measured.stop();
        console.info("base push admission", {
          statements: measured.queries.length,
          elapsed: performance.now() - started,
        });
        expect(measured.checkouts).toHaveLength(1);
        expect(measured.queries.filter((q) => /^begin/i.test(q.sql))).toHaveLength(1);
        expect(measured.queries.at(-1)?.sql.toLowerCase()).toContain("commit");
      } finally {
        measured.restore();
      }
      const fact = async () =>
        must(
          (
            await first.query<{ recipients: { taskId: string }[]; done: string | null }>(
              "select access_target#>'{frozen,machine,recipients}' recipients,access_target#>>'{frozen,completion,kind}' done from integration_inbox where connection_key='forge_staged_fact:v1'",
            )
          )[0],
          "frozen push",
        );
      const work = () =>
        first.query<{ task_id: string; version: string }>(
          "select i.task_id,d.xmin::text as version from integration_inbox i join integration_inbox_deliveries d on d.inbox_id=i.id where i.connection_key='forge_machine:request:v1' and d.status='pending' and d.due_at is not null order by i.task_id",
        );
      owners.sort();
      expect((await fact()).recipients.map((r) => r.taskId)).toEqual(owners);
      await recoverMachineFacts(first.db);
      const batch = await work();
      expect(batch.map((r) => r.task_id)).toEqual(owners.slice(0, 128));
      expect(await fact()).toMatchObject({ done: null, recipients: [{ taskId: owners[128] }] });
      await add(131, baseBranch, true);
      expect((await send()).status).toBe(200);
      await recoverMachineFacts(second.db);
      expect((await fact()).done).toBe("handed_off");
      const all = await work();
      expect(all.map((r) => r.task_id)).toEqual(owners);
      expect(all.slice(0, 128)).toEqual(batch);
      expect((await send()).status).toBe(200);
      await recoverMachineFacts(first.db);
      expect(await work()).toEqual(all);
    }, 120000);
    it.each(["direct", "installation", "pr"] as const)(
      "machine signed %s freezes two B owners and rolls back interrupted fanout",
      async (firstCopy) => {
        const { row, add } = await signedReviewOwners();
        const owners = [await add(1), await add(2)];
        const original = createForgeRemoteIngress({
          stageVerified: (_, d) => Promise.resolve(d.binding),
        });
        consumer = Object.assign(() => Promise.reject(Error("stop after bind")), {
          firstBind: original.firstBind,
        });
        const event = firstCopy === "pr" ? "pull_request" : "push";
        const raw =
          firstCopy === "pr"
            ? pullRequest()
            : {
                repository: itemRepo,
                sender: actor,
                ref: "refs/heads/" + headBranch,
                after: "c".repeat(40),
                before: "1".repeat(40),
              };
        const direct = () => signedDirect(row, firstCopy, raw, event);
        const native = () => signedNative("installation", raw, 42, event);
        const appFirst = firstCopy === "installation";
        if (appFirst) {
          consumer = original;
          expect((await native()).status).toBe(200);
        } else expect((await direct()).status).not.toBe(200);
        const [fact] = await first.query<{ recipients: { taskId: string; sha: string }[] }>(
          "select access_target#>'{frozen,machine,recipients}' recipients from integration_inbox where connection_key='forge_staged_fact:v1'",
        );
        expect(fact?.recipients.map(({ taskId, sha }) => ({ taskId, sha }))).toEqual(
          [...owners].sort().map((taskId) => ({ taskId, sha: headSha })),
        );
        await add(3);
        consumer = original;
        expect((await (appFirst ? direct() : native())).status).toBe(200);
        if (!appFirst) await recover(firstCopy);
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

    it.each(["direct", "installation"])(
      "bare %s first admits one machine fact per attachment",
      async (firstCopy) => {
        const a = await remote("a", "ra", "shared");
        const b = await remote("b", "rb", "shared");
        await installApp(["a", "b"]);
        await activate(a);
        await activate(b);
        const { githubWebhookPayload } = await import("../helpers/fake-forge-webhooks");
        const raw = {
          ...githubWebhookPayload("check_run", { headSha }),
          repository: itemRepo,
          sender: actor,
        };
        const app = () => signedNative("app-copy", raw, 42, "check_run");
        const direct = () => signedDirect(a, "direct-copy", raw, "check_run");
        for (const send of firstCopy === "direct" ? [direct, app, app] : [app, direct, app])
          expect((await send()).status).toBe(200);
        const facts = () =>
          first.query(
            "select access_target#>>'{frozen,target,remoteId}' id,access_target#>>'{frozen,machine,state}' state,access_target#>>'{frozen,completion,kind}' completion from integration_inbox where connection_key='forge_staged_fact:v1' order by 1",
          );
        expect(await facts()).toEqual(
          ["ra", "rb"].map((id) => ({ id, state: "admitted", completion: null })),
        );
        await recoverMachineFacts(first.db);
        await recoverMachineFacts(second.db);
        expect(await facts()).toEqual(
          ["ra", "rb"].map((id) => ({ id, state: "admitted", completion: "handed_off" })),
        );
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
        if (appFirst) {
          consumer = original;
          expect((await native()).status).toBe(200);
        } else expect((await direct()).status).not.toBe(200);
        const fact = async () =>
          first.query(
            "select access_target#>'{frozen,machine}' machine,access_target#>>'{frozen,completion,kind}' completion from integration_inbox where connection_key='forge_staged_fact:v1'",
          );
        if (!appFirst) {
          await recoverMachineFacts(first.db);
          expect(await fact()).toMatchObject([
            { machine: { state: "reserved", recipients: [] }, completion: null },
          ]);
        } else expect(await fact()).toMatchObject([{ machine: { state: "admitted", copies: [] } }]);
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
        if (kind === "direct") await recover("machine-direct");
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
        const host = await offlineExecution();
        const binding = await activate(ra, "comment.created", host);

        expect(
          (await signedNative("scratch-browser", comment(71, 457, "@unc discuss a scratch task")))
            .status,
        ).toBe(200);
        await processPending();
        const task = must((await first.db.select().from(tasks))[0], "scratch task");
        expect(task.remoteId).toBeNull();
        expect(task.autoStartRequestedAt).not.toBeNull();
        await releaseExecution(host, task.id);
        const { start, read, cardChangeSeq } = await browserStart("a", task.id, host.runtimeId);
        if (mode === "current") {
          const admitted = await start();
          expect(admitted.commandOutcome).toMatchObject({
            state: "accepted",
            replayed: false,
            eventId: expect.any(String) as string,
            attemptId: expect.any(String) as string,
          });
          expect((await read()).cardChangeSeq).toBeGreaterThan(cardChangeSeq);
          expect(await start()).toMatchObject({
            agentId: admitted.agentId,
            commandOutcome: {
              replayed: true,
              state: "accepted",
              eventId: admitted.commandOutcome.eventId,
              attemptId: admitted.commandOutcome.attemptId,
            },
          });
          expect(await first.db.$count(agents)).toBe(1);
          expect(
            await first.db.$count(taskEffects, eq(taskEffects.effectKind, "runtime_spawn")),
          ).toBe(1);
          expect(await first.db.select().from(pendingAgentInputs)).toMatchObject([
            { taskId: task.id, dispatchGuard: { kind: "forge_assignment" } },
          ]);
          return;
        }
        if (mode === "disconnected") {
          await disconnect(binding.ref);
        } else {
          const launch = scheduled.spawnCoordinatorAndDeliverTask;
          const race = vi
            .spyOn(scheduled, "spawnCoordinatorAndDeliverTask")
            .mockImplementationOnce(async (db, options) => {
              await second.db
                .delete(accountIntegrationProjects)
                .where(eq(accountIntegrationProjects.projectId, "a"));
              return launch(db, options);
            });
          expect(await routed.startRoutedTask(first.db, task.id)).toBe("skipped");
          expect(race).toHaveBeenCalledOnce();
        }
        await expectForgeRefusalAndRetry(start);
        expect(await first.db.select().from(tasks)).toMatchObject([
          { id: task.id, autoStartRequestedAt: null },
        ]);
      },
    );

    it("previews the connected destination locally and retires only its disconnected demand", async () => {
      const ra = await remote("a", "ra", "shared");
      const rb = await remote("b", "rb", "shared");
      await installApp(["a", "b"]);
      const a = await activate(ra);
      const execution = await createTestRuntime(first.db, { accountId });
      const b = await activate(rb, "comment.created", { runtimeId: execution.runtimeId });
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
    it.each([
      [100, false],
      [10000, false],
      [100, true],
      [10000, true],
    ] as const)("reached staged delivery history %i foreign=%s", async (size, foreign) => {
      const { createStagedForgeDeliveryJob } =
        await import("@/server/integrations/routing/processor");
      const row = await remote("a", "ra", "shared");
      await installApp(["a"]);
      const binding = await activate(row);
      expect(
        (await signedNative("history", comment(64, 355, "@unc implement healthy"))).status,
      ).toBe(200);
      const target = must((await deliveries())[0], "target");
      await deliveryHistory(
        second,
        createStagedForgeDeliveryJob,
        accountId,
        target.id,
        size,
        foreign,
      );
      expect((await assertCreated(binding)).integrationProvenance?.forgeStart?.deliveryId).toBe(
        target.id,
      );
    });

    it.each(["coverage", "canonical", "receipt"] as const)(
      "runs a healthy staged delivery while an exhausted %s lock is busy",
      async (lock) => {
        const row = await remote("a", "ra", "shared");
        await installApp(["a"]);
        const binding = await activate(row);
        expect(
          (await signedNative("busy", comment(63, 354, "@unc implement blocked"))).status,
        ).toBe(200);
        const busy = must((await deliveries())[0], "exhausted");
        await first.query(
          "update integration_inbox_deliveries set retry_gave_up_at=now(), due_at=null where id=$1",
          [busy.id],
        );
        expect(
          (await signedNative("healthy", comment(64, 355, "@unc implement healthy"))).status,
        ).toBe(200);
        const healthy = must(
          (await deliveries()).find((d) => d.id !== busy.id),
          "healthy",
        );
        if (lock === "coverage") {
          await first.db.insert(accounts).values({ id: "busy", slug: "busy", createdAt: now() });
          await first.query(
            `update integration_inbox set account_id='busy',
            access_target=replace(access_target::text,$2,'busy')::jsonb where id=$1`,
            [busy.inboxId, accountId],
          );
          await first.query(
            "update integration_inbox_deliveries set account_id='busy' where id=$1",
            [busy.id],
          );
        }
        const origin = must(
          (
            await first.db
              .select()
              .from(integrationInbox)
              .where(eq(integrationInbox.id, busy.inboxId))
          )[0],
          "busy origin",
        );
        const { authority, routing } = forgeRoutingEvidenceSchema.parse(origin.accessTarget.frozen);
        const { createStagedForgeDeliveryJob } =
          await import("@/server/integrations/routing/processor");
        // Observe just this sweep; unrelated background work includes runtime ACKs.
        const watchdog = await import("@/server/lib/tick-watchdog");
        const watch = watchdog.runWithTickWatchdog;
        let sweep: ReturnType<typeof watch> | undefined;
        const releaseSweep = barrier();
        const tick = vi.spyOn(watchdog, "runWithTickWatchdog").mockImplementation((options, fn) => {
          if (options.name !== "routing exhausted sweep") return watch(options, fn);
          // A slow sweep must not hold back the already committed healthy lease.
          sweep = watch(options, async (signal) => {
            if (lock === "receipt") await releaseSweep.wait;
            return fn(signal);
          });
          return sweep;
        });
        await second.query("begin");
        try {
          if (lock === "coverage")
            await second.query("select id from accounts where id=$1 for update", [
              authority.accountId,
            ]);
          else if (lock === "receipt") {
            expect(
              await second.query("select id from integration_receipts where id=$1 for update", [
                must(busy.receiptId, "busy receipt"),
              ]),
            ).toHaveLength(1);
          } else {
            const key = JSON.stringify([
              "forge-routing-v1",
              authority.accountId,
              authority.provider,
              new URL(authority.repository.url).origin,
              authority.repository.id,
              "occurrence",
              routing.semanticId,
            ]);
            await second.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [key]);
          }
          const job = createStagedForgeDeliveryJob(first.db);
          const claimed = await job.claim(first.db, { limit: 2 });
          expect(claimed.map((d) => d.id)).toEqual([healthy.id]);
          releaseSweep.release();
          const ready = must(claimed[0], "leased healthy delivery");
          await job.complete(ready, await job.run(ready));
          expect((await assertCreated(binding)).integrationProvenance?.forgeStart?.deliveryId).toBe(
            healthy.id,
          );
          // Finish the post-lease sweep while the conflicting lock is still held.
          expect(sweep).toBeDefined();
          await sweep;
          expect((await deliveries()).find((d) => d.id === busy.id)).toMatchObject({
            status: "pending",
            decision: null,
          });
        } finally {
          releaseSweep.release();
          tick.mockRestore();
          await second.query("rollback");
        }
        await createStagedForgeDeliveryJob(first.db).claim(first.db, { limit: 2 });
        expect((await deliveries()).find((d) => d.id === busy.id)).toMatchObject({
          status: "settled",
          reason: "dead_letter",
        });
      },
    );

    async function cancelLeaseWrites<T extends { id: string }>(
      job: import("@/server/scheduler/due-work").DueWorkJob<T>,
      table: "integration_inbox_deliveries" | "task_input_mailbox",
      id: string,
    ) {
      const scheduler = await import("@/server/scheduler/due-work");
      const keeper = await env.session("lease gate");
      const gate = await installTriggerGate(
        keeper,
        table,
        "UPDATE",
        "new.claim_token is not null AND old.claim_token is null",
        "AFTER",
      );
      const done = barrier();
      const dispatch = vi.fn(job.run);
      const complete = vi.fn(async (...args: Parameters<typeof job.complete>) => {
        await job.complete(...args);
        done.release();
      });
      const healthy = barrier();
      const claim = vi.fn(job.claim);
      const unregister = scheduler.registerDueWorkJob({ ...job, claim, run: dispatch, complete });
      const state = () =>
        first.query(
          `select claim_token,claim_until,due_at,retry_attempts,retry_first_failed_at,retry_not_before,retry_gave_up_at from ${table} where id=$1`,
          [id],
        );
      const before = await state();
      const controller = new AbortController();
      const probe = vi
        .spyOn(scheduler.DueClaim.prototype, "idleMiss")
        .mockImplementationOnce(() => {
          controller.abort();
          return Promise.resolve(false);
        });
      try {
        await expect(job.claim(second.db, { limit: 1 }, controller.signal)).rejects.toThrow();
        expect(await state()).toEqual(before);
      } finally {
        probe.mockRestore();
      }
      await second.query("select 1");
      const db = second.db;
      let runner: ReturnType<typeof scheduler.startDueWorkRunner> | undefined;
      try {
        for (const mode of ["batch", "runner"]) {
          await gate.close();
          vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
          const pending =
            mode === "batch"
              ? scheduler.runDueWorkJobBatch(db, job.name).catch((error: Error) => error)
              : undefined;
          if (!pending) runner = scheduler.startDueWorkRunner(db, { onError: () => undefined });
          for (;;) {
            const [row] = await first.query<{ blocked: boolean }>(
              "select $1=any(pg_blocking_pids($2)) blocked",
              [keeper.pid, second.pid],
            );
            if (row?.blocked) break;
            await new Promise<void>((resolve) => setImmediate(resolve));
          }
          // Hold only the healthy timer pass until the rolled-back state is observed.
          if (runner)
            claim.mockImplementationOnce(async (...args) => {
              await healthy.wait;
              return job.claim(...args);
            });
          const work = claim.mock.results.at(-1)?.value as Promise<T[]>;
          await vi.advanceTimersByTimeAsync(scheduler.DUE_WORK_CLAIM_WATCHDOG_MS);
          if (pending) expect(await pending).toBeInstanceOf(Error);
          await gate.open();
          await expect(work).rejects.toThrow();
          expect(await state()).toEqual(before);
          expect(dispatch).not.toHaveBeenCalled();
          expect(complete).not.toHaveBeenCalled();
          if (!runner) {
            vi.useRealTimers();
            continue;
          }
          // At the watchdog deadline the same runner already starts its next timer claim.
          expect(claim).toHaveBeenCalledTimes(3);
          healthy.release();
          vi.useRealTimers();
          await done.wait;
          expect(dispatch).toHaveBeenCalledTimes(1);
          expect(dispatch.mock.calls[0]?.[0].id).toBe(id);
          expect(complete).toHaveBeenCalledTimes(1);
          expect(await state()).toMatchObject([{ claim_token: null, claim_until: null }]);
        }
      } finally {
        vi.useRealTimers();
        healthy.release();
        await gate.open();
        await runner?.stop();
        unregister();
        await gate.drop();
      }
    }

    it("staged recovery rolls back delivery lease writes and resumes on the next timer", async () => {
      const h = await identityFixture("github", { beforeArm: true });
      const { createStagedForgeDeliveryJob } =
        await import("@/server/integrations/routing/processor");
      await cancelLeaseWrites(
        createStagedForgeDeliveryJob(second.db),
        "integration_inbox_deliveries",
        h.held.id,
      );
      expect((await deliveries())[0]?.status).toBe("awaiting_identity");
      expect(await first.db.$count(integrationOutbox)).toBe(1);
    });
    async function repairHistory(size: number) {
      const { scaffoldTask } = await import("../helpers/fixtures");
      const history = await scaffoldTask(first.db, { withWorker: false });
      await first.query(
        `WITH origins AS (
        INSERT INTO integration_inbox(id,account_id,provider,connection_key,occurrence_id,
          payload_hash,event_class,event_type,actor,envelope,payload,access_target,received_at)
        SELECT lpad(n::text,32,'0')::uuid,$1,'github','history',n::text,'hash','fresh','test','{}','{}','{}',
          '{"frozen":{"mode":"scalar"}}', now() FROM generate_series(1,$2::int) n RETURNING id, account_id
        ), deliveries AS (
          INSERT INTO integration_inbox_deliveries(id,account_id,inbox_id,status,identity_key,identity_expires_at)
          SELECT id,account_id,id,'settled','history:'||id,now() FROM origins
        ), pending AS (
          INSERT INTO pending_agent_inputs(id,task_id,target_agent_id,payload,kind,integration_delivery_id)
          SELECT id::text,$3,$4,'history','integration_delivery',id FROM origins
        )
        INSERT INTO task_input_mailbox(id, task_id,delivery_id,sequence,payload,sender)
        SELECT id,$3,id,-1,'history','{}' FROM origins`,
        [history.accountId, size - 1, history.taskId, history.coordinator.id],
      );
      await installRepairIndexes(first);
      return history;
    }

    it.each([100, 10000].flatMap((size) => ["idle", "per-task"].map((path) => ({ size, path }))))(
      "staged recovery scalar $path eligible original $size",
      async ({ size, path }) => {
        await repairHistory(size);
        const { scaffoldTask } = await import("../helpers/fixtures");
        const ready = await scaffoldTask(first.db, { withWorker: false });
        const db = second.db;
        const { registerFixtureProvider, fixtureOccurrence, admitPreparedInboxOccurrence } =
          await import("../helpers/fixture-provider");
        const { insertFixtureCredential } = await import("../helpers/fixture-authority");
        registerFixtureProvider();
        const key = randomUUID();
        await insertFixtureCredential(first.db, {
          id: key,
          label: "late",
          projectId: ready.projectId,
        });
        const input = fixtureOccurrence(ready.accountId, key);
        const admitted = await first.db.transaction((tx) =>
          admitPreparedInboxOccurrence(tx, input),
        );
        const id = must(admitted.deliveryId, "late scalar delivery");
        await first.query("update task_states set phase='plan' where task_id=$1", [ready.taskId]);
        await first.query(
          "update integration_inbox_deliveries set status='settled',settled_at=now(),due_at=null,task_id=$2,destination_project_id=$3,decision='followup' where id=$1",
          [id, ready.taskId, ready.projectId],
        );
        await first.query(
          "update integration_receipts set decision='followup',task_id=$2 where id=$1",
          [admitted.receiptId, ready.taskId],
        );
        await first.query(
          `insert into task_input_mailbox(id,task_id,delivery_id,sequence,payload,sender,due_at)
          values($1,$2,$1,100001,'late scalar input','{}',now()-interval '1 minute')`,
          [id, ready.taskId],
        );
        await installRepairIndexes(first);
        const job = createIntegrationMailboxJob(db);
        let leased: Awaited<ReturnType<typeof job.claim>> = [];
        const probe = async (...args: Parameters<typeof job.claim>) => {
          leased = await job.claim(...args);
          return leased;
        };
        const scheduler = await import("@/server/scheduler/due-work");
        const unregister = scheduler.registerDueWorkJob({ ...job, claim: probe });
        try {
          const measured = await measureRepair(second, size + " scalar " + path + " hit", () =>
            deferredPendingInputTargets.run(new Set(), async () => {
              if (path === "per-task") return drainTaskInputMailbox(ready.taskId, db);
              expect(await scheduler.idleDueWorkPollForTests(db, job.name, new Date())).toBe(true);

              const head = must(leased[0], "head");
              expect(head.id).toBe(id);
              await job.complete(head, await job.run(head));
            }),
          );
          expect(measured.plans.find((p) => /claimed as/i.test(p.sql))?.plan["Actual Rows"]).toBe(
            1,
          );
        } finally {
          unregister();
        }
        expect(
          await first.query(
            "select id from task_input_mailbox where id=$1 and drained_at is not null and claim_token is null and due_at is null",
            [id],
          ),
        ).toEqual([{ id }]);
        expect(
          await first.query(
            `select p.payload from integration_inbox_deliveries d join pending_agent_inputs p
          on p.id=d.pending_input_id and p.integration_delivery_id=d.id where d.id=$1 and d.decision='followup'`,
            [id],
          ),
        ).toEqual([{ payload: "late scalar input" }]);
      },
    );
    it.each([100, 10000])("staged recovery plans: mailbox %i", async (size) => {
      const { scaffoldTask } = await import("../helpers/fixtures");
      const ready = await scaffoldTask(first.db, { withWorker: false });
      const history = await repairHistory(size);
      const db = second.db;
      const job = createStagedForgeMailboxJob(db);
      const scalar = createIntegrationMailboxJob(db);
      const poll = () => job.claim(db, { limit: 4 });
      const measure = <T>(name: string, run: () => Promise<T>) =>
        measureRepair(second, size + " " + name, run);
      const miss = await measure("mail miss", poll);
      expect(miss.result).toEqual([]);
      expect(miss.pages.size).toBe(2);
      const id = "ffffffff-ffff-ffff-ffff-ffffffffffff";
      await first.query(
        `INSERT INTO integration_inbox(id,account_id,provider,connection_key,occurrence_id,
        payload_hash,event_class,event_type,actor,envelope,payload,access_target,received_at)
        VALUES($1,$2,'github','late','late','hash','fresh','test','{}','{}','{}','{"frozen":{"mode":"remote_ingress"}}',now())`,
        [id, ready.accountId],
      );
      await first.query(
        "insert into integration_inbox_deliveries(id,account_id,inbox_id,status) values($1,$2,$1,'settled')",
        [id, ready.accountId],
      );
      await first.query("update task_states set phase='plan' where task_id=$1", [ready.taskId]);
      await first.query(
        `INSERT INTO task_input_mailbox(id,task_id,delivery_id,sequence,payload,sender,presentation)
        VALUES ($1,$2,$1,100001,'late','{}','{"obligation":{}}')`,
        [id, ready.taskId],
      );
      await installRepairIndexes(first);
      const late = await measure("mail late", poll);
      expect(late.result.map((r) => r.id)).toEqual([id]);
      expectTupleLock(
        must(
          late.plans.find(
            (p) => p.plan["Node Type"] === "LockRows" && p.sql.includes("task_input_mailbox"),
          ),
          "late lock",
        ),
        "task_input_mailbox",
      );
      expect(
        late.plans.some(
          (p) =>
            /UPDATE task_input_mailbox m SET due_at/i.test(p.sql) &&
            nodes(p.plan).some(
              (n) => n["Relation Name"] === "integration_inbox" && n["Actual Rows"] > 0,
            ),
        ),
      ).toBe(true);
      await first.query(
        "update task_input_mailbox set presentation=null,claim_token=null,claim_until=null,due_at=now()-interval '1 minute' where id=$1",
        [id],
      );
      const scalarPoll = () => scalar.claim(db, { limit: 4 });
      expect((await measure("scalar miss", scalarPoll)).result).toEqual([]);
      const scheduler = await import("@/server/scheduler/due-work");
      const unregister = scheduler.registerDueWorkJob(scalar);
      try {
        expect(
          (
            await measure("scalar idle", () =>
              scheduler.idleDueWorkPollForTests(db, scalar.name, new Date()),
            )
          ).result,
        ).toBe(false);
      } finally {
        unregister();
      }
      await measure("scalar per-task", () => drainTaskInputMailbox(ready.taskId, db));
      // Keep the older staged original due. The last scalar origin in the
      // history must win only after its own delivery and inbox are checked.
      const owner = must(
        (
          await first.query<{ id: string }>(
            "select id from task_input_mailbox where task_id=$1 order by id desc limit 1",
            [history.taskId],
          )
        )[0],
        "scalar owner",
      );
      await first.query("delete from pending_agent_inputs where integration_delivery_id=$1", [
        owner.id,
      ]);
      await first.query(
        "update task_input_mailbox set sequence=-2,due_at=now()-interval '1 second' where id=$1",
        [owner.id],
      );
      const scalarLate = await measure("scalar late", scalarPoll);
      expect(scalarLate.result.map((row) => row.id)).toEqual([owner.id]);

      // Genuine orphans have no original and still require scalar retirement.
      await first.query(
        "update task_input_mailbox set drained_at=now(),claim_token=null,claim_until=null where task_id=$1",
        [history.taskId],
      );
      await first.query(
        "insert into task_input_mailbox(task_id,delivery_id,payload,sender,due_at,sequence) values($1,$2,'orphan','{}',now()-interval '1 second',-2)",
        [history.taskId, randomUUID()],
      );
      const orphan = must((await scalarPoll())[0], "scalar orphan");
      expect(orphan.taskId).toBe(history.taskId);
      await scalar.complete(orphan, await scalar.run(orphan));
      expect(
        await first.query(
          "select id from task_input_mailbox where id=$1 and drained_at is not null",
          [orphan.id],
        ),
      ).toHaveLength(1);
      expect((await poll()).map((r) => r.id)).toEqual([id]);

      // Another transaction can lease a discovered entry before the arm gets its lock.
      await first.query(
        `update task_input_mailbox set presentation='{"obligation":{}}',
        claim_token=null,claim_until=null,due_at=null where id=$1`,
        [id],
      );
      const repair = await import("@/server/integrations/routing/staged-repair");
      const act = repair.repairCandidate;
      const race = vi.spyOn(repair, "repairCandidate").mockImplementationOnce(async (...args) => {
        await first.query(
          "update task_input_mailbox set claim_token='active', claim_until=now()+interval '1 hour' where id=$1",
          [id],
        );
        await act(...args);
      });
      try {
        expect(await poll()).toEqual([]);
        expect(
          await first.query("select due_at,claim_token from task_input_mailbox where id=$1", [id]),
        ).toEqual([{ due_at: null, claim_token: "active" }]);
      } finally {
        race.mockRestore();
      }
    });

    it.each([100, 10000])(
      "staged recovery plans: pending prompt after linked input rearm %i",
      (size) => exerciseDrain("github", "rearm", undefined, size),
    );

    async function padReceipts() {
      await first.query(`insert into integration_receipts
            (id,account_id,provider,connection_key,occurrence_id,payload_hash,event_class)
            select id,account_id,provider,connection_key,occurrence_id,payload_hash,event_class
            from integration_inbox where connection_key='history'`);
      await first.query("analyze integration_receipts");
    }

    it.each([100, 150, 151, 10000])(
      "staged recovery plans: held retry and future-due expiry %i",
      async (size) => {
        const h = await identityFixture("github", { beforeArm: true });
        const midsize = size === 150 || size === 151;
        await repairHistory(size);
        if (midsize) {
          // Pad both the receipt write and the partial prompt index before
          // admission. A large delivery table alone proves neither plan.
          await padReceipts();
          await first.query(`insert into integration_outbox
            (account_id,subject_kind,recipient_provider_user_id,identity_hold_id,destination,op,payload,idempotency_key,status)
            select account_id,'connection_user','other',id,'{}','identity_prompt','{}',id::text,'sent'
            from integration_inbox_deliveries where identity_key like 'history:%'`);
          await first.query("analyze integration_outbox");
          expect(await first.db.$count(integrationInboxDeliveries)).toBe(size);
          expect(await first.db.$count(integrationInbox)).toBe(size);
          expect(await first.db.$count(integrationReceipts)).toBe(size);
          expect(await first.db.$count(integrationOutbox)).toBe(size - 1);
        }
        const db = second.db;
        const { createStagedForgeDeliveryJob } =
          await import("@/server/integrations/routing/processor");
        const job = createStagedForgeDeliveryJob(db);
        const poll = () => job.claim(db, { limit: 4 });
        const measure = <T>(name: string, run: () => Promise<T>) =>
          measureRepair(second, size + " " + name, run);
        const state = async () =>
          must(
            (
              await first.db
                .select()
                .from(integrationInboxDeliveries)
                .where(eq(integrationInboxDeliveries.id, h.held.id))
            )[0],
            "held original",
          );
        const attempt = async (name: string) => {
          const row = must((await measure(name + " lease", poll)).result[0], "leased");
          expect(row.id).toBe(h.held.id);
          const run = async () => job.complete(row, await job.run(row));
          await measureRepair(second, size + " " + name, run, midsize ? "prompt" : "worker");
        };
        await attempt("initial hold");
        const hold = await state();
        expect(hold.status).toBe("awaiting_identity");
        await first.query("update integration_inbox_deliveries set due_at=now() where id=$1", [
          hold.id,
        ]);
        if (midsize) await first.query("analyze integration_outbox");
        await attempt("unlinked retry");
        expect((await state()).identityExpiresAt).toEqual(hold.identityExpiresAt);
        expect(await first.db.$count(integrationOutbox)).toBe(midsize ? size : 1);
        expect(
          await first.db.$count(integrationOutbox, eq(integrationOutbox.identityHoldId, hold.id)),
        ).toBe(1);
        if (midsize) await first.query("analyze integration_receipts; analyze integration_outbox");
        const miss = await measure("expiry miss", poll);
        expect(miss.result).toEqual([]);
        expect(miss.pages.get("expiry")).toHaveLength(1);
        await first.query(
          "update integration_inbox_deliveries set identity_expires_at=now()-interval '1 minute', due_at=now()+interval '1 day', retry_not_before=now()+interval '2 days' where id=$1",
          [hold.id],
        );
        if (midsize) await first.query("analyze integration_inbox_deliveries");
        const late = await measure("expiry late", poll);
        if (midsize) expectExpiryAction(late.plans);
        expect(late.result).toEqual([]);
        expect(
          late.plans.some(
            (p) =>
              /identity_expires_at.*clock_timestamp/i.test(p.sql) && p.plan["Actual Rows"] === 1,
          ),
        ).toBe(true);
        expect(await state()).toMatchObject({
          id: hold.id,
          receiptId: hold.receiptId,
          status: "settled",
          decision: "refused",
          reason: "identity_expired",
        });
        expect(
          await first.query("select decision,reason from integration_receipts where id=$1", [
            must(hold.receiptId, "held receipt"),
          ]),
        ).toEqual([{ decision: "refused", reason: "identity_expired" }]);
        expect(await first.db.$count(integrationOutbox)).toBe(midsize ? size : 1);
        expect(
          await first.db.$count(integrationOutbox, eq(integrationOutbox.identityHoldId, hold.id)),
        ).toBe(1);
        if (midsize) {
          expect(
            await first.query(
              "select id from integration_receipts where connection_key='history' and (decision is not null or reason is not null)",
            ),
          ).toEqual([]);
          expect(
            await first.query(
              "select id from integration_inbox_deliveries where identity_key like 'history:%' and (status <> 'settled' or reason is not null)",
            ),
          ).toEqual([]);
        }
        // The inherited lease still evaluates due foreign rows. Keep this
        // cost separate from discovery over the same unrelated history.
        await first.query(
          "update integration_inbox_deliveries set status='pending', due_at=now() where id<>$1",
          [hold.id],
        );
        await first.query("analyze integration_inbox_deliveries");
        const foreign = await measure("foreign due", () =>
          createStagedForgeDeliveryJob(db).claim(db, { limit: 4 }),
        );
        expect(foreign.result).toEqual([]);
        expect(foreign.plans.some((p) => /claimed as/i.test(p.sql))).toBe(true);
        expect(
          await first.query(
            "select id from integration_inbox_deliveries where claim_token is not null",
          ),
        ).toEqual([]);
      },
    );

    it.each([100, 151, 10000])(
      "staged recovery plans: edit and retract held copies %i",
      async (size) => {
        const h = await identityFixture("github");
        await repairHistory(size - 3);
        if (size === 151) await padReceipts();
        const db = second.db;
        const mutation = async (action: "update" | "deleted") => {
          expect((await h.send(872, action)).status).toBe(200);
          const row = must(
            (
              await first.db
                .select()
                .from(integrationInboxDeliveries)
                .where(eq(integrationInboxDeliveries.accountId, accountId))
            ).find((d) => d.status === "pending" && d.createProjectId === "b"),
            "mutation",
          );
          await measureRepair(
            second,
            size + " " + action,
            () => processStagedForgeDelivery(db, row.id),
            size === 151 ? "mutation" : "worker",
          );
          return row;
        };
        const edit = await mutation("update");
        await expectDisposition(edit, { decision: "followup", reason: "edited" });
        await h.elect("c");
        expect(
          (await signedDirect(h.b, "copy", comment(65, 872, "@unc implement held command"))).status,
        ).toBe(200);
        const [copy] = await first.db
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.createProjectId, "c"));
        const deletion = await mutation("deleted");
        for (const row of [h.held, must(copy, "copy"), deletion])
          await expectDisposition(row, withdrawn);
        expect(await first.db.$count(integrationOutbox)).toBe(1);
        expect(
          await first.db.$count(
            integrationInboxDeliveries,
            eq(integrationInboxDeliveries.accountId, accountId),
          ),
        ).toBe(4);
        expect(await first.db.$count(tasks, eq(tasks.projectId, "b"))).toBe(0);
      },
    );

    it.each(["offline", "retry"] as const)(
      "staged recovery expires linked pending before preparation: %s",
      async (mode) => {
        const h = await identityFixture("github");
        await h.link();
        await h.poll();
        const db = second.db;
        const linked = must((await deliveries())[0], "linked");
        expect(linked.status).toBe("pending");
        await repairHistory(101);
        // A full expired page belongs to neither the linked row nor the staged lane.
        await first.query(
          `update integration_inbox_deliveries set status='pending',identity_key='forge-hold:'||id,
       identity_expires_at='2020-01-01',due_at=now()+interval '1 day' where account_id<>$1`,
          [accountId],
        );
        await second.query(`create function public.clock_timestamp() returns timestamptz language sql volatile as $$
        select pg_catalog.clock_timestamp()+coalesce(current_setting('test.clock',true),'0')::interval $$;
        set search_path=public,pg_catalog`);
        const advance = () => second.query("set test.clock='2 days'");
        if (mode === "offline") {
          await disconnectRuntime();
          await advance();
        }
        const { createStagedForgeDeliveryJob } =
          await import("@/server/integrations/routing/processor");
        const job = createStagedForgeDeliveryJob(db);
        const row = must((await job.claim(db, { limit: 1 }))[0], "pending lease");
        expect(row.id).toBe(linked.id);
        const { getIntegrationProvider } = await import("@/server/integrations/routing/registry");
        const { RoutingIdentityChanged } =
          await import("@/server/integrations/routing/settlement-errors");
        const witness = vi.spyOn(getIntegrationProvider("github"), "permissionWitness");
        if (mode === "retry")
          witness.mockImplementationOnce(async () => {
            await advance();
            throw new RoutingIdentityChanged("identity_changed");
          });
        const calls = operations.length;
        await job.complete(row, await job.run(row));
        expect(witness).toHaveBeenCalledTimes(mode === "retry" ? 1 : 0);
        if (mode === "offline") expect(operations).toHaveLength(calls);
        await expectDisposition(linked, { decision: "refused", reason: "identity_expired" });
        expect(
          (
            await first.db
              .select()
              .from(integrationInboxDeliveries)
              .where(eq(integrationInboxDeliveries.id, linked.id))
          )[0]?.identityExpiresAt,
        ).toEqual(linked.identityExpiresAt);
        expect(await first.db.$count(integrationOutbox)).toBe(1);
      },
    );

    it.each(["deletion", "contention"])(
      "staged recovery skips %s in both preflights",
      async (mode) => {
        const h = await identityFixture("github");
        const { scaffoldTask } = await import("../helpers/fixtures");
        const ready = await scaffoldTask(first.db, { withWorker: false });
        const original = must(
          (
            await first.db
              .select()
              .from(integrationInbox)
              .where(eq(integrationInbox.id, h.held.inboxId))
          )[0],
          "original",
        );
        const id = randomUUID();
        await first.db
          .insert(integrationInbox)
          .values({ ...original, id, occurrenceId: id, accountId: ready.accountId });
        await first.db
          .insert(integrationInboxDeliveries)
          .values({ id, accountId: ready.accountId, inboxId: id, dueAt: new Date(0) });
        await first.query(
          "update integration_inbox_deliveries set identity_expires_at=now()-interval '1 minute',due_at=null where id=$1",
          [h.held.id],
        );
        const keeper = await env.session("retirement gate");
        if (mode === "contention") {
          await keeper.query("begin");
          await keeper.query("select id from accounts where id=$1 for update", [accountId]);
        } else
          await first.query("update accounts set deletion_started_at=now() where id=$1", [
            accountId,
          ]);
        const { createStagedForgeDeliveryJob } =
          await import("@/server/integrations/routing/processor");
        const db = second.db;
        expect(
          (await createStagedForgeDeliveryJob(db).claim(db, { limit: 2 })).map((d) => d.id),
        ).toEqual([id]);
        expect((await deliveries()).find((d) => d.id === h.held.id)?.status).toBe(
          "awaiting_identity",
        );
        if (mode === "contention") {
          await keeper.query("rollback");
          expect(await createStagedForgeDeliveryJob(db).claim(db, { limit: 1 })).toEqual([]);
          await expectDisposition(h.held, { decision: "refused", reason: "identity_expired" });
        }
        await first.query(
          "update integration_inbox_deliveries set status='settled',identity_hold_active=false,claim_token=null,claim_until=null where id in ($1,$2)",
          [h.held.id, id],
        );
        await first.query(
          `insert into task_input_mailbox(task_id,delivery_id,payload,sender,sequence,due_at,retry_gave_up_at)
        values($1,$2,'x','{}',1,now(),null),($1,$3,'y','{}',2,null,now())`,
          [ready.taskId, id, h.held.id],
        );
        if (mode === "contention") {
          await first.query("update task_states set phase='plan' where task_id=$1", [ready.taskId]);
          await first.query(
            `update task_input_mailbox set presentation='{"obligation":{}}',retry_gave_up_at=null where delivery_id=$1`,
            [h.held.id],
          );
          await keeper.query("begin");
          await keeper.query("select id from task_input_mailbox where delivery_id=$1 for update", [
            h.held.id,
          ]);
        }
        expect(
          (await createStagedForgeMailboxJob(db).claim(db, { limit: 1 })).map((m) => m.deliveryId),
        ).toEqual([id]);
        expect(
          await first.query(
            "select id from task_input_mailbox where delivery_id=$1 and drained_at is null and due_at is null",
            [h.held.id],
          ),
        ).toHaveLength(1);
        if (mode === "contention") {
          await keeper.query("rollback");
          await createStagedForgeMailboxJob(db).claim(db, { limit: 1 });
          expect(
            await first.query(
              "select id from task_input_mailbox where delivery_id=$1 and due_at is not null",
              [h.held.id],
            ),
          ).toHaveLength(1);
        }
      },
    );

    it("staged recovery fills four slots at a busy remote gate then releases healthy work", async () => {
      const h = await identityFixture("github");
      for (const n of [873, 874, 875]) expect((await h.send(n)).status).toBe(200);
      await processPending();
      const holds = await deliveries();
      expect(holds.map((d) => d.status)).toEqual(Array(4).fill("awaiting_identity"));
      await first.query(
        "update integration_inbox_deliveries set identity_expires_at=now()-interval '1 minute',due_at='2020-01-01'",
      );
      expect((await h.send(876)).status).toBe(200);
      const healthy = must(
        (await deliveries()).find((d) => d.status === "pending"),
        "healthy",
      );
      const { createStagedForgeDeliveryJob } =
        await import("@/server/integrations/routing/processor");
      const db = second.db;
      const job = createStagedForgeDeliveryJob(db);
      const keeper = await env.session("busy remote");
      await keeper.query("begin");
      await keeper.query("select id from accounts where id=$1 for update", [accountId]);
      const batch = await job.claim(db, { limit: 4 });
      expect(batch.map((d) => d.id).sort()).toEqual(holds.map((d) => d.id).sort());
      const run = Promise.all(batch.map(async (d) => job.complete(d, await job.run(d))));
      try {
        expect(await env.waitUntilBlocked(second, { operation: run })).toContain(keeper.pid);
        expect((await deliveries()).find((d) => d.id === healthy.id)?.claimToken).toBeNull();
      } finally {
        await keeper.query("rollback");
      }
      await run;
      for (const d of holds)
        await expectDisposition(d, { decision: "refused", reason: "identity_expired" });
      const ready = must((await job.claim(db, { limit: 4 }))[0], "ready");
      expect(ready.id).toBe(healthy.id);
      await job.complete(ready, await job.run(ready));
      expect((await deliveries()).find((d) => d.id === healthy.id)?.status).toBe(
        "awaiting_identity",
      );
    });
    it.each(["mail", "expiry"])(
      "staged recovery discards a late aborted %s page across newer polls",
      async (source) => {
        await repairHistory(251);
        await first.query(
          source === "mail"
            ? `update task_input_mailbox set presentation='{"obligation":{}}'`
            : `update integration_inbox_deliveries set identity_expires_at='2020-01-01',identity_key='forge-hold:'||id,status='pending',due_at=null`,
        );
        await installRepairIndexes(first);
        const { createStagedForgeDeliveryJob } =
          await import("@/server/integrations/routing/processor");
        const create =
          source === "mail" ? createStagedForgeMailboxJob : createStagedForgeDeliveryJob;
        const db = second.db;
        const job = create(db);
        const entered = barrier(),
          resume = barrier();
        const execute = db.execute.bind(db);
        const spy = vi.spyOn(db, "execute").mockImplementationOnce((q) => {
          const page = execute(q);
          const load = page.execute.bind(page);
          page.execute = async (...args) => {
            const rows = await load(...args);
            entered.release();
            await resume.wait;
            return rows;
          };
          return page;
        });
        const controller = new AbortController();
        const stale = job.claim(db, { limit: 1 }, controller.signal);
        const poll = async () => {
          expect(await job.claim(db, { limit: 1 })).toEqual([]);
        };
        try {
          await entered.wait;
          controller.abort();
          await poll();
          await poll();
        } finally {
          resume.release();
          spy.mockRestore();
        }
        await expect(stale).rejects.toThrow();
        const resumed = (await measureRepair(second, source + " resume", poll)).pages.get(source);
        expect(resumed).toHaveLength(1);
        expect(resumed?.[0]?.plan["Actual Rows"]).toBe(100);
        expect(resumed?.[0]?.binds).toContain("00000000-0000-0000-0000-000000000200");
        const restart = create(first.db);
        const fresh = (
          await measureRepair(first, source + " restart", async () => {
            expect(await restart.claim(first.db, { limit: 1 })).toEqual([]);
          })
        ).pages.get(source);
        expect(fresh).toHaveLength(1);
        expect(fresh?.[0]?.binds).toEqual([100]);
      },
    );

    it.each([100, 10000])(
      "staged recovery bounds competing expiry inbox checks %i",
      async (size) => {
        await repairHistory(size + 1);
        await first.query(
          `update integration_inbox_deliveries set identity_expires_at='2020-01-01',
          identity_key='forge-hold:'||id,status='pending',due_at=null
          where id in (select id from integration_inbox_deliveries order by id limit 100)`,
        );
        await installRepairIndexes(first);
        const { createStagedForgeDeliveryJob } =
          await import("@/server/integrations/routing/processor");
        const db = second.db;
        const reached = await measureRepair(second, size + " skew expiry", () =>
          createStagedForgeDeliveryJob(db).claim(db, { limit: 4 }),
        );
        expect(reached.result).toEqual([]);
        const page = must(reached.pages.get("expiry")?.[0], "expiry page");
        expect(page.plan["Actual Rows"]).toBe(100);
        expect(
          nodes(page.plan).some(
            (node) => node["Relation Name"] === "integration_inbox" && node["Actual Loops"] > 0,
          ),
        ).toBe(true);
      },
    );

    it.each([100, 10000])(
      "staged recovery bounds competing pages with skewed children %i",
      async (size) => {
        const history = await repairHistory(size + 1);
        const { seedProjectFixture, insertTaskWithBaselineState } =
          await import("../helpers/postgres-task-state");
        const project = await seedProjectFixture(first);
        const owners = [history.taskId];
        for (let number = 1; number < 12; number++)
          owners.push(await insertTaskWithBaselineState(first, project, { number }));
        await first.query("update task_states set phase='plan'");
        await first.query("truncate pending_agent_inputs");
        await first.query(
          `insert into pending_agent_inputs(id,task_id,target_agent_id,payload,kind,integration_delivery_id)
        select n::text,$1,$2,'other','integration_delivery',gen_random_uuid() from generate_series(1,10)n`,
          [history.taskId, history.coordinator.id],
        );
        await first.query(
          `update task_input_mailbox m set task_id=$1::jsonb->>((i.occurrence_id::int-1)%12),
        sequence=i.occurrence_id::int,presentation='{"obligation":{}}'
        from integration_inbox i where m.delivery_id=i.id and i.occurrence_id::int<=100`,
          [JSON.stringify(owners)],
        );
        await first.query(
          `update integration_inbox set access_target='{"frozen":{"mode":"remote_ingress"}}' where occurrence_id::int<=100`,
        );
        const db = second.db;
        const mail = createStagedForgeMailboxJob(db);
        const compete = async (source: string, expected: number) => {
          await installRepairIndexes(first);
          const reached = await measureRepair(second, size + " skew " + source, () =>
            mail.claim(db, { limit: 1 }),
          );
          expect(reached.result).toHaveLength(1);
          const page = must(reached.pages.get(source)?.[0], "competing page");
          expect(page.plan["Actual Rows"]).toBe(100);
          for (const table of [
            "task_states",
            "pending_agent_inputs",
            "integration_inbox",
            "integration_inbox_deliveries",
          ])
            expect(
              nodes(page.plan).some(
                (node) => node["Relation Name"] === table && node["Actual Loops"] > 0,
              ),
              table,
            ).toBe(true);
          expect(
            await first.query(
              "select id from task_input_mailbox where due_at is not null or claim_token is not null",
            ),
          ).toHaveLength(expected);
        };
        await compete("mail", 32);
        await first.query(
          "update task_input_mailbox set presentation=null,due_at=null,claim_token=null,claim_until=null",
        );
        // A raw page can outlive most of its delivery and inbox history.
        await first.query("delete from integration_inbox where occurrence_id::int>10");
        await compete("fallback", 10);
      },
    );

    it.each([
      ...[12, 150, 151, 250, 500, 10000].map((size) => ({ size, base: 10000, extra: 9895 })),
      ...[150, 151, 10000].map((base) => ({ base, size: 151, extra: Math.min(300, base - 105) })),
    ])(
      "staged recovery bounds first and wrapped mail and live arms with $size children, $base mail and $extra unrelated",
      async ({ size, base, extra }) => {
        const history = await repairHistory(base + 1);
        if (105 + extra < base)
          await first.query("update task_input_mailbox set drained_at=now() where id > $1", [
            String(105 + extra).padStart(32, "0"),
          ]);
        const { seedProjectFixture, insertTaskWithBaselineState } =
          await import("../helpers/postgres-task-state");
        const project = await seedProjectFixture(first);
        const owners = [history.taskId];
        for (let number = 1; number < 12; number++)
          owners.push(await insertTaskWithBaselineState(first, project, { number }));
        // Keep real owners. Clone the migrated child indexes on the worker
        // connection to add unrelated states without 10k task lifecycles.
        await second.query(`create temp table task_states (like public.task_states including all);
          insert into task_states select * from public.task_states;
          create temp table pending_agent_inputs (like public.pending_agent_inputs including all)`);
        await second.query(
          `insert into task_states(task_id,lifecycle_version,cycle,phase,plan_gate,assess_mode,
           phase_changed_at,last_lifecycle_event_id,last_lifecycle_subject_kind)
           select lpad(n::text,26,'0'),1,1,'setup','auto','auto',now(),'x','task'
           from generate_series(13,$1::int) n`,
          [size],
        );
        await first.query(
          `update task_input_mailbox m set task_id=$1::jsonb->>(
             case when i.occurrence_id::int=1 then 11 when i.occurrence_id::int<=75 then 1 else 2+i.occurrence_id::int%9 end),
           sequence=i.occurrence_id::int,presentation='{"obligation":{}}'
           from integration_inbox i where m.delivery_id=i.id and i.occurrence_id::int<=105`,
          [JSON.stringify(owners)],
        );
        await first.query(
          `update integration_inbox set access_target='{"frozen":{"mode":"remote_ingress"}}' where occurrence_id::int<=105`,
        );
        await installRepairIndexes(first);
        const db = second.db;
        const job = createStagedForgeMailboxJob(db);
        const setup = size === 12 || size === 151;
        const poll = async (name: "first" | "wrap" | "single" | "busy") => {
          await second.query("analyze task_states; analyze pending_agent_inputs");
          const reached = await measureRepair(
            second,
            [base, extra, "fanout", size, name].join(" "),
            () => job.claim(db, { limit: 1 }),
          );
          const pages = must(reached.pages.get("mail"), "mail pages");
          expect(pages).toHaveLength(1);
          const page = must(pages[0], "page");
          expectMailboxRanges(page, false, name !== "first");
          const fallback = reached.pages.get("fallback")?.[0];
          if (size === 151) expect(fallback).toBeDefined();
          if (fallback) expectMailboxRanges(fallback, true, name !== "first");
          expect(page.plan["Actual Rows"]).toBe(100);
          const scans = nodes(page.plan).filter((node) => node["Actual Loops"] > 0);
          expect(scans.some((node) => node["Relation Name"] === "task_states")).toBe(true);
          if (!setup || name === "single" || (name === "wrap" && size === 12))
            expect(scans.some((node) => node["Relation Name"] === "pending_agent_inputs")).toBe(
              true,
            );
          if (name === "wrap") {
            expect(page.binds).toContain("100");
            const append = must(
              nodes(page.plan).find(
                (n) => n["Node Type"] === "Append" && n["Subplan Name"] === "CTE page",
              ),
              "combined page",
            );
            expect(append.Plans?.map((n) => n["Actual Rows"])).toEqual([5, 95]);
          }
          return reached;
        };
        const unrelated = async (count: number) => {
          await second.query(
            `insert into pending_agent_inputs(id,task_id,target_agent_id,payload,kind,integration_delivery_id)
            select n::text,$1,1,'other','integration_delivery',gen_random_uuid() from generate_series(1,$2::int)n`,
            [history.taskId, count],
          );
        };
        if (setup) {
          await second.query("update task_states set phase='setup'");
          await unrelated(size);
        } else {
          await second.query("update task_states set phase='plan'");
          await second.query(`insert into pending_agent_inputs(id,task_id,target_agent_id,payload,kind,integration_delivery_id)
            select id::text,task_id,1,'existing','integration_delivery',delivery_id from task_input_mailbox where sequence>0`);
          await unrelated(size - 105);
        }
        expect((await poll("first")).result).toEqual([]);
        // Repeat the all-setup 5+95 miss before opening just one slot.
        const single = size === 151;
        if (single) {
          expect((await poll("wrap")).result).toEqual([]);
          await second.query("update task_states set phase='plan' where task_id=$1", [
            must(owners[11], "single owner"),
          ]);
        } else {
          await second.query("update task_states set phase='plan'; truncate pending_agent_inputs");
          await unrelated(size);
        }
        if (single) {
          await first.query("begin");
          try {
            await first.query("select id from task_input_mailbox where sequence=1 for update");
            const busy = await poll("busy");
            expect(busy.result).toEqual([]);
            expectTupleLock(
              must(
                busy.plans.find(
                  (p) => p.plan["Node Type"] === "LockRows" && p.sql.includes("task_input_mailbox"),
                ),
                "busy",
              ),
              "task_input_mailbox",
              true,
            );
            expect(
              busy.plans.some((p) => /UPDATE task_input_mailbox m SET due_at/i.test(p.sql)),
            ).toBe(false);
          } finally {
            await first.query("rollback");
          }
        }
        const wrapped = await poll(single ? "single" : "wrap");
        expect(wrapped.result).toHaveLength(1);
        const updates = wrapped.plans.filter((p) =>
          /UPDATE task_input_mailbox m SET due_at/i.test(p.sql),
        );
        expect(updates).toHaveLength(single ? 1 : 32);
        const locks = wrapped.plans.filter(
          (p) => p.plan["Node Type"] === "LockRows" && p.sql.includes("task_input_mailbox"),
        );
        expect(locks).toHaveLength(updates.length);
        for (const lock of locks) expectTupleLock(lock, "task_input_mailbox");
        for (const update of updates) {
          for (const child of ["pending_agent_inputs", "task_states"])
            expect(
              nodes(update.plan).some((n) => n["Relation Name"] === child && n["Actual Loops"] > 0),
              child,
            ).toBe(true);
        }
        expect(
          await first.query(
            "select sequence::int from task_input_mailbox where due_at is not null or claim_token is not null order by sequence",
          ),
        ).toEqual(
          (single
            ? [1]
            : [...Array.from({ length: 27 }, (_, i) => i + 1), 101, 102, 103, 104, 105]
          ).map((sequence) => ({ sequence })),
        );
      },
    );

    it.each([151, 250, 10000])(
      "staged recovery shares one arm budget across exhausted heads, tied repairs and leased rows %i",
      async (size) => {
        const { seedProjectFixture, insertTaskWithBaselineState } =
          await import("../helpers/postgres-task-state");
        const project = await seedProjectFixture(first);
        const owners: string[] = [];
        for (let number = 1; number <= 32; number++)
          owners.push(await insertTaskWithBaselineState(first, project, { number }));
        await first.query("update task_states set phase='plan'");
        await first.query(
          `WITH origins AS (
        INSERT INTO integration_inbox(id,account_id,provider,connection_key,occurrence_id,
          payload_hash,event_class,event_type,actor,envelope,payload,access_target,received_at)
        SELECT lpad(n::text,32,'0')::uuid,$1,'github','x',n::text,'hash','fresh','test','{}','{}','{}',
          '{"frozen":{"mode":"remote_ingress"}}', now() FROM generate_series(1,$3::int) n RETURNING id, account_id, occurrence_id::int n
        ), deliveries AS (
          INSERT INTO integration_inbox_deliveries(id,account_id,inbox_id,status)
          SELECT id,account_id,id,'settled' FROM origins
        )
        INSERT INTO task_input_mailbox(id,task_id,delivery_id,sequence,payload,sender,presentation,drained_at,retry_gave_up_at,claim_token,claim_until)
        SELECT id,($2::jsonb->>((n-1)%32)),id,CASE WHEN n<=32 THEN -1 WHEN n<=36 THEN 0 WHEN n<=68 THEN 1 ELSE 2 END,
          'entry','{}',case when n not in (35,36) then '{"obligation":{}}'::jsonb end,
          CASE WHEN n>100 THEN now() END, CASE WHEN n<=32 THEN now() END, CASE WHEN n BETWEEN 33 AND 36 THEN 'leased' END,
          CASE WHEN n IN (33,35) THEN now()+interval '1 hour' WHEN n IN (34,36) THEN now()-interval '1 hour' END FROM origins`,
          [project.accountId, JSON.stringify(owners), size],
        );
        await installRepairIndexes(first);
        const db = second.db;
        const job = createStagedForgeMailboxJob(db);
        const poll = () => job.claim(db, { limit: 1 });
        const stats = () =>
          first.query(`select count(*) filter(where sequence=-1 and drained_at is not null)::int dead,
        count(*) filter(where sequence>0 and due_at is not null)::int ready,
        count(*) filter(where sequence=0 and claim_token='leased' and due_at is null)::int leased from task_input_mailbox`);
        // Expired claims keep NULLS FIRST priority over freshly armed work.
        const audit = await measureRepair(second, "exhaustion", poll);
        expect(audit.result).toEqual([]);
        const beforeRepair = audit.plans.slice(
          0,
          audit.plans.indexOf(must(audit.pages.get("mail")?.[0], "repair")),
        );
        const exhausted = must(beforeRepair[0], "exhausted page");
        expect(exhausted.plan["Actual Rows"]).toBe(32);
        for (const table of ["integration_inbox", "integration_inbox_deliveries"])
          expect(
            nodes(exhausted.plan).some(
              (n) => n["Relation Name"] === table && n["Actual Loops"] > 0,
            ),
          ).toBe(true);
        for (const table of ["task_input_mailbox", "integration_inbox_deliveries"]) {
          expect(
            beforeRepair.filter(
              (p) =>
                p.plan["Node Type"] === "LockRows" &&
                p.sql.includes('from "' + table + '"') &&
                p.plan["Actual Rows"] === 1 &&
                p.sql.includes("skip locked"),
            ),
          ).toHaveLength(32);
          expect(
            beforeRepair.filter((p) => p.sql.startsWith('update "' + table + '"')).length,
          ).toBeGreaterThanOrEqual(32);
        }
        expect(await stats()).toEqual([{ dead: 32, ready: 32, leased: 3 }]);
        expect(await poll()).toEqual([]);
        expect(await stats()).toEqual([{ dead: 32, ready: 64, leased: 2 }]);
        expect((await poll())[0]?.sequence).toBe(1);
      },
    );

    it("staged recovery resumes tied pages and wraps a behind-cursor arrival on the next timer", async () => {
      const history = await repairHistory(10000);
      const scheduler = await import("@/server/scheduler/due-work");
      const db = second.db;
      const job = createStagedForgeMailboxJob(db);
      await first.query(`update task_input_mailbox set presentation='{"obligation":{}}' where id in
       (select id from task_input_mailbox order by id limit 100)`);
      await installRepairIndexes(first);
      const times: number[] = [];
      const results: string[][] = [];
      const timer = barrier();
      let tick = barrier();
      const start = Date.now();
      const unregister = scheduler.registerDueWorkJob({
        ...job,
        claim: async (...args) => {
          times.push(Date.now() - start);
          const { result } = await measureRepair(second, "timer " + times.length, () =>
            job.claim(...args),
          );
          results.push(result.map((x) => x.id));
          tick.release();
          return result;
        },
        run: () => Promise.resolve({ next: null }),
        complete: () => {
          timer.release();
          return Promise.resolve();
        },
      });
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: start });
      const runner = scheduler.startDueWorkRunner(db);
      try {
        await tick.wait;
        for (const gap of [1000, 2000, 4000, 8000]) {
          await new Promise<void>((resolve) => setImmediate(resolve));
          tick = barrier();
          if (gap === 8000) {
            await first.query("update task_states set phase='plan' where task_id=$1", [
              history.taskId,
            ]);
            await first.query(
              "delete from pending_agent_inputs where integration_delivery_id=(select min(id::text)::uuid from task_input_mailbox)",
            );
            await first.query(`update integration_inbox set access_target='{"frozen":{"mode":"remote_ingress"}}'
              where id=(select min(id::text)::uuid from task_input_mailbox)`);
            await first.query(
              "update task_input_mailbox set drained_at=now() where id<>(select min(id::text)::uuid from task_input_mailbox)",
            );
          }
          await vi.advanceTimersByTimeAsync(gap);
          await tick.wait;
        }
        await timer.wait;
        expect(times).toEqual([0, 1000, 3000, 7000, 15000]);
        expect(results).toEqual([[], [], [], [], ["00000000-0000-0000-0000-000000000001"]]);
      } finally {
        vi.useRealTimers();
        await runner.stop();
        unregister();
      }
    });
    it("arms a healthy staged head without stamping an exhausted backlog", async () => {
      const { seedProjectFixture, insertTaskWithBaselineState } =
        await import("../helpers/postgres-task-state");
      const project = await seedProjectFixture(first);
      const backlog = await insertTaskWithBaselineState(first, project, { number: 1 });
      const ready = await insertTaskWithBaselineState(first, project, { number: 2 });
      await first.query("update task_states set phase='plan' where task_id in ($1,$2)", [
        backlog,
        ready,
      ]);
      // The first exhaustion page is scalar. The remaining 32 dead letters
      // belong to the staged lane but cannot take any of its arming budget.
      await first.query(
        `WITH origins AS (
        INSERT INTO integration_inbox(id,account_id,provider,connection_key,occurrence_id,
          payload_hash,event_class,event_type,actor,envelope,payload,access_target,received_at)
        SELECT lpad(n::text,32,'0')::uuid,$1,'github','x',n::text,'hash','fresh','test','{}','{}','{}',
          CASE WHEN n<=32 THEN '{}'::jsonb ELSE '{"frozen":{"mode":"remote_ingress"}}'::jsonb END, now()
          FROM generate_series(1,65) n RETURNING id, account_id, occurrence_id::int n
      ), deliveries AS (
        INSERT INTO integration_inbox_deliveries(id,account_id,inbox_id,status)
        SELECT id,account_id,id,'settled' FROM origins
      )
      INSERT INTO task_input_mailbox(task_id, delivery_id, sequence, payload,sender,retry_gave_up_at)
      SELECT CASE WHEN n=65 THEN $3 ELSE $2 END,id,n,'entry','{}',CASE WHEN n<=64 THEN now() END FROM origins`,
        [project.accountId, backlog, ready],
      );
      const claims = await createStagedForgeMailboxJob(second.db).claim(second.db, { limit: 1 });
      expect(claims.map((m) => m.taskId)).toEqual([ready]);
      expect(
        await first.query(
          "select id from task_input_mailbox where retry_gave_up_at is not null and due_at is not null",
        ),
      ).toEqual([]);
    });

    it.each(["scalar", "staged"] as const)(
      "%s sweep rechecks and settles only its own expired claim",
      async (lane) => {
        const row = await remote("a", "ra", "shared");
        await installApp(["a"]);
        await activate(row);
        expect(
          (await signedNative("expired-worker", comment(63, 354, "@unc implement staged only")))
            .status,
        ).toBe(200);
        const staged = must((await deliveries())[0], "staged delivery");
        const [inbox] = await first.db
          .select()
          .from(integrationInbox)
          .where(eq(integrationInbox.id, staged.inboxId));
        const inboxId = randomUUID();
        await first.db.insert(integrationInbox).values({
          ...must(inbox, "staged inbox"),
          id: inboxId,
          occurrenceId: "scalar-expired-control",
          accessTarget: { kind: "fixture", frozen: {} },
        });
        const scalarId = randomUUID();
        await first.db
          .insert(integrationInboxDeliveries)
          .values({ id: scalarId, accountId, inboxId });
        await first.query(
          `UPDATE integration_inbox_deliveries SET retry_attempts=100, retry_gave_up_at=now(),
            claim_token='expired', claim_until='2020-01-01'
            WHERE id IN ($1,$2)`,
          [staged.id, scalarId],
        );
        const target = lane === "scalar" ? scalarId : staged.id;
        const other = (await deliveries()).find((d) => d.id !== target);
        expect(other).toMatchObject({ status: "pending", claimToken: "expired" });
        const { createStagedForgeDeliveryJob } =
          await import("@/server/integrations/routing/processor");
        expect(staged.decisionSequence).toBeNull();
        // A whole page ahead of both targets belongs to the opposite lane or
        // to neither worker. The remote marker alone forbids scalar fallback.
        await first.query(
          `WITH prefix AS (
            INSERT INTO integration_inbox(id, account_id, provider, connection_key, occurrence_id,
              payload_hash, event_class, event_type, actor, envelope, payload, access_target, received_at)
            SELECT lpad(n::text,32,'0')::uuid, account_id,provider,connection_key,'prefix-'||n,
              payload_hash,event_class,event_type,actor,envelope,payload,
              jsonb_build_object('frozen',jsonb_build_object('mode',
                CASE WHEN n=1 THEN 'pinned_machine' ELSE $2::text END)),received_at
            FROM integration_inbox CROSS JOIN generate_series(1,100) n WHERE id=$1
            RETURNING id,account_id
          )
          INSERT INTO integration_inbox_deliveries(id,inbox_id,account_id,retry_gave_up_at,claim_token,claim_until)
          SELECT id,id,account_id,now(),'expired','2020-01-01' FROM prefix`,
          [inboxId, lane === "scalar" ? "remote_ingress" : "scalar"],
        );
        const poll = (db: typeof first.db) =>
          (lane === "scalar"
            ? createIntegrationDeliveryJob(db)
            : createStagedForgeDeliveryJob(db)
          ).claim(db, { limit: 4 });
        // A new database handle starts at the head and can progress independently.
        for (const db of [second.db, first.db]) {
          expect(await poll(db)).toEqual([]);
          expect((await deliveries()).every((d) => d.status === "pending")).toBe(true);
        }
        const recheck = (sql: string) =>
          /retry_gave_up_at[\s\S]*is not distinct from[\s\S]*for update of "integration_inbox_deliveries"/i.test(
            sql,
          );
        const recorder = instrumentPostgresPool(first.db.$client, { captureParameters: recheck });
        try {
          recorder.start();
          expect(await poll(first.db)).toEqual([]);
          recorder.stop();
          const locked = recorder.queries.filter((q) => recheck(q.sql));
          expect(locked).toHaveLength(1);
          expect(locked[0]?.parameters).toContain(target);
          expect(locked[0]?.rowCount).toBe(1);
        } finally {
          recorder.restore();
        }
        const after = await deliveries();
        expect(after.find((d) => d.id === target)).toMatchObject({
          status: "settled",
          decision: "refused",
          reason: lane === "scalar" ? "receipt_expired" : "dead_letter",
        });
        expect(after.find((d) => d.id === other?.id)).toEqual(other);
        expect(after.filter((d) => d.status === "pending")).toHaveLength(101);
      },
    );

    it("starts a staged Forge task only through its own processor", async () => {
      const row = await remote("a", "ra", "shared");
      await installApp(["a"]);
      const a = await activate(row);
      expect(
        (await signedNative("staged-worker", comment(63, 354, "@unc implement staged only")))
          .status,
      ).toBe(200);
      const pending = must((await deliveries())[0], "staged delivery");
      const genericWorker = createIntegrationDeliveryJob(first.db);
      expect(await genericWorker.claim(first.db, { limit: 10 })).toEqual([]);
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

      const genericId = ulid();
      await first.db.transaction(async (tx) => {
        await createTaskWithLifecycle(tx, {
          task: withTaskExecutionPolicy({
            id: genericId,
            projectId: a.target.projectId,
            number: task.number + 1,
            slug: "generic-start-control",
            title: "Generic start control",
            content: "Eligible for the normal routed start scan",
            kind: "regular",
            workflowId: a.choices.converseWorkflowId,
            createdBy: userId,
            ...taskCreationPolicy({ product: "other" }),
          }),
          commandId: `fixture:generic-start:${genericId}`,
          ingress: "browser",
          receipt: { scope: "project", scopeId: a.target.projectId },
        });
        await setCreatedTaskRouting(tx, genericId, runtimeId, { autoStart: true });
      });
      const swept = await startRoutedTaskBatch(
        first.db,
        { afterTaskId: null },
        10,
        new Date(Date.now() + 60_000),
      );
      expect(swept.outcomes).toEqual(["started"]);
      expect(await first.db.select().from(agents).where(eq(agents.taskId, genericId))).toHaveLength(
        1,
      );
      expect(
        await first.db
          .select()
          .from(taskEffects)
          .where(
            and(eq(taskEffects.taskId, genericId), eq(taskEffects.effectKind, "runtime_spawn")),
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
        const a = await activate(row, "comment.created", await offlineExecution());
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
    it.each([200, 201, 220])("exhausted short tail after restart and wire settlement %i", (size) =>
      exerciseDrain("github", "exhaustedReceipt", undefined, size),
    );
    it("hosted assignment checks again after caller admission", () =>
      exerciseDrain("github", "callerRace"));
    it("hosted assignment denies a revision changed behind the task lock", () =>
      exerciseDrain("github", "revisionRace"));
    it.each([151, 10000])("exhausted receipt rollback and wire settlement %i", (size) =>
      exerciseDrain("github", "exhaustedReceipt", undefined, size),
    );
    it.each([
      [151, 1],
      [151, 120],
      [151, 2],
      [10000, 1],
      [10000, 120],
    ])("hosted grant regression %i with %i grants", (size, grants) =>
      exerciseDrain("github", "exhaustedReceipt", undefined, size, grants),
    );
    it.each(["matching", "moved"])(
      "exhausted retained edit wrap and wire settlement %s",
      (pointer) =>
        exerciseDrain("github", "retainedEdit", pointer === "moved" ? "moved" : undefined, 151),
    );
    it.each(["ready", "revoked", "exhaustion", "missingEvidence", "cancelLease"] as const)(
      "drains the staged FIFO head once: %s",
      async (mode) => {
        await exerciseDrain("github", mode);
      },
    );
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
    // Both ingress paths feed the same FIFO. Exercise each downstream order
    // once, keeping both providers for distinct grant and reconciliation paths.
    it.each([
      ["started", "before", "github"],
      ["started", "during", "gitlab"],
      ["started", "after", "github"],
      ["dropped", "before", "gitlab"],
      ["dropped", "during", "github"],
      ["dropped", "after", "gitlab"],
    ] as const)(
      "orders a Slack verdict %s %s retry against frozen Forge: %s",
      (result, timing, provider) => exerciseDrain(provider, timing, result),
    );
    it.each([
      ["started", "github"],
      ["dropped", "gitlab"],
      ["snapshot", "github"],
    ] as const)("retains guarded assignment across close for late %s: %s", (outcome, provider) =>
      exerciseDrain(provider, outcome),
    );
    it.each(["github", "gitlab"] as const)("deletion revokedGrant on %s", (provider) =>
      exerciseDrain(provider, "revokedGrant"),
    );
    it.each([
      ["deleteReply", "github"],
      ["deleteReplyParked", "gitlab"],
      ["replyBacklog", "github"],
      ["localBacklog", "gitlab"],
      ["lateReply", "github"],
      ["lateUnsent", "gitlab"],
      ["lateMismatch", "github"],
      ["editDelete", "github"],
      ["editDeleteStart", "gitlab"],
    ] as const)("deletion %s on %s", (mode, provider) => exerciseDrain(provider, mode));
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
    it("serializes the interrupted agent reply with removal and continuation on github", () =>
      exerciseDrain("github", "overlap"));
    it("reclaims an interrupted agent reply before the marker checkpoint on gitlab", () =>
      exerciseDrain("gitlab", "lease"));
    it("leaves legacy null claims to scalar recovery ahead of github", () =>
      exerciseDrain("github", "after", "legacy"));
    it("reopens claimed original and correction closeFirst on github", () =>
      exerciseDrain("github", "closeFirst"));
    it("reopens claimed original and correction clearFirst on gitlab", () =>
      exerciseDrain("gitlab", "clearFirst"));
    it("rebuilds the missing assignment ahead of drained mail: github", () =>
      exerciseDrain("github", "rebuild"));
    it("delivers staged mail after retiring a superseded assignment: gitlab", () =>
      exerciseDrain("gitlab", "superseded"));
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

    it.each([
      ["editAuto", "github"],
      ["editBrowser", "gitlab"],
      ["editSend", "github"],
      ["editReplay", "gitlab"],
      ["editRetry", "github"],
      ["editRace", "gitlab"],
    ] as const)("protects early edit through %s on %s", (mode, provider) =>
      exerciseDrain(provider, mode),
    );

    it.each([
      ["scalarSend", "github"],
      ["scalarEditBeforeClose", "gitlab"],
      ["scalarCorrection", "github"],
      ["scalarCorrectionRefuse", "gitlab"],
      ["scalarCorrectionLeased", "github"],
      ["scalarRefuse", "gitlab"],
      ["scalarExhaust", "github"],
    ] as const)("defers behind terminal Slack requeue %s on %s", (mode, provider) =>
      exerciseDrain(provider, mode),
    );

    const resultModes = [
      "terminalDelete",
      "shareDelete",
      "shareQueued",
      "shareLate",
      "shareMarker",
      "shareSent",
    ] as const;
    it.each(resultModes)("Forge Result receipt %s", (mode) => exerciseDrain("github", mode));

    async function exerciseDrain(
      provider: "github" | "gitlab",
      mode:
        | (typeof resultModes)[number]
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
        | "superseded"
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
        | "rearm"
        | "missingEvidence"
        | "cancelLease"
        | "exhaustedReceipt"
        | "retainedEdit"
        | "exhaustion"
        | "ready"
        | "revoked"
        | "restart"
        | "send"
        | "refuse"
        | "callerRace"
        | "revisionRace"
        | "assignment"
        | "started"
        | "dropped"
        | "snapshot"
        | "before"
        | "during"
        | "after",
      result?: "started" | "dropped" | "legacy" | "moved",
      historySize?: number,
      grantCount?: number,
    ) {
      const row = await remote("a", "ra", "shared", provider);
      const resultMode = resultModes.some((v) => v === mode);
      const replying =
        resultMode ||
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
      const waiting = mode === "editDeleteStart" || mode === "editAuto" || mode === "editBrowser";
      const execution = waiting ? await offlineExecution() : null;
      const binding = dest
        ? await activate(dest, "comment.created", { reopen: true, runtimeId: execution?.runtimeId })
        : a;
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
                "select outcome from project_hook_cleanups where remote_id='rc' and deletion_request_id='c'",
              ),
            ).toMatchObject([{ outcome: "gave_up" }]);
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
            status: "deleted",
          });
          expect(await first.db.$count(pendingAgentInputs)).toBe(0);
          const [remaining] = await first.db.select().from(tasks).where(eq(tasks.id, task.id));
          expect(remaining?.autoStartRequestedAt).toBeNull();
          if (!waiting)
            expect(remaining?.integrationProvenance?.forgeAssignment?.refused).toBe(true);
          return;
        }
        if (waiting) {
          const host = must(execution, "held execution");
          await releaseExecution(host, task.id);
          const browser =
            mode === "editBrowser" ? await browserStart("b", task.id, host.runtimeId) : null;
          await disconnect(must(editorBinding, "C").ref);
          if (browser) {
            await expectForgeRefusalAndRetry(browser.start);
          } else expect(await routed.startRoutedTask(second.db, task.id)).toBe("skipped");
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
        await dispatchToPeer(agentId);
        const guard = (await first.db.select().from(pendingAgentInputs))[0]?.dispatchGuard;
        if (guard?.kind !== "forge_assignment" || !guard.attempt)
          throw new Error("Missing assignment before reply");
        await settleReceived(guard.attempt, "started");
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
        let revokeShare: (() => Promise<void>) | undefined;
        if (resultMode) {
          const { seedSubmittedResult } = await import("../helpers/result-fixtures");
          const summary = "Verified release Result";
          await first.query("update task_states set phase='execute' where task_id=$1", [task.id]);
          const { attemptId } = await seedSubmittedResult(first.db, task.id, summary);
          const { armChannelTerminalResult } =
            await import("@/server/integrations/outbound/lifecycle");
          const { createDisclosureGrant, enqueueDisclosureOutbox, revokeDisclosureGrant } =
            await import("@/server/integrations/outbound/disclosure-grants");
          await first.db.transaction(async (tx) => {
            if (mode === "terminalDelete") {
              await armChannelTerminalResult(
                tx,
                task,
                "release",
                { status: "completed", summary },
                { hasResult: true, attemptId },
              );
              return;
            }
            const destination = randomUUID();
            await tx
              .update(taskChannels)
              .set({ privacy: "private", ownerUserId: userId })
              .where(eq(taskChannels.id, channel.id));
            await tx.insert(taskChannels).values({
              ...channel,
              id: destination,
              logicalKey: "shared-pr",
              result: true,
              kind: "pr_comment",
              coordinates: { ...channel.coordinates, targetKind: "pr" },
            });
            const grant = await createDisclosureGrant(tx, {
              taskId: task.id,
              ownerUserId: userId,
              sourceChannelId: channel.id,
              generation: 1,
              purpose: "result",
              target: { kind: "result_attempt", id: attemptId, revision: "1" },
              coveredEntities: [],
              consentSnapshot: {
                taskTitle: task.title,
                resultSummary: summary,
                hasDocumentProposals: false,
                documents: [],
              },
              destinationChannelIds: [destination],
              idempotencyKey: "share:" + attemptId,
            });
            const disclosure = { grantId: grant.id, generation: grant.generation };
            await enqueueDisclosureOutbox(tx, {
              subject: { taskId: task.id, channelId: destination },
              op: "result_card",
              payload: { op: "result_card", phase: "review", attemptId, text: summary },
              actor: { kind: "system" },
              idempotencyKey: "result-disclosure:" + grant.id + ":" + destination,
              disclosure,
            });
            revokeShare = () =>
              second.db.transaction(async (ownerTx) => {
                await revokeDisclosureGrant(ownerTx, { ...disclosure, ownerUserId: userId });
              });
          });
        } else await invoke();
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
        if (resultMode) {
          expect(op.op).toBe("result_card");
          const posts = () => operations.filter((x) => x.op.type === "postComment");
          const markers = () => operations.filter((x) => x.op.type === "findCommentByMarker");
          if (mode === "shareQueued") {
            await revokeShare?.();
            await job.complete(claimed, await job.run(claimed));
            expect((await journal()).status).toBe("superseded");
            expect(posts()).toHaveLength(0);
            return;
          }
          if (mode === "shareLate" || mode === "shareSent") {
            acknowledgePost = true;
            const paused = Promise.withResolvers<() => void>();
            pausePost = paused.resolve;
            const running = job.run(claimed);
            const ack = await Promise.race([
              paused.promise,
              running.then(() => {
                throw Error("no Share POST");
              }),
            ]);
            try {
              if (mode === "shareLate") await revokeShare?.();
            } finally {
              ack();
              await job.complete(claimed, await running);
            }
            if (mode === "shareSent") await revokeShare?.();
          } else {
            await job.complete(claimed, await job.run(claimed));
            expect(await journal(), JSON.stringify(operations)).toMatchObject({
              status: "unconfirmed",
              providerCheckpoint: { opId: op.id },
            });
            await socketClosed;
            await reconnect();
            await revokeShare?.();
            const ready = () =>
              first.query(
                "update integration_outbox set provider_checkpoint=jsonb_set(provider_checkpoint,'{reconcileAfter}','1'),reconcile_due_at=to_timestamp(1),provider_dispatch_lease_until=null,reconcile_retry_after=null",
              );
            await ready();
            if (mode === "shareMarker") {
              const recovery = createStagedForgeOutboxReconcileJob(second.db, op.id);
              const item = must((await recovery.claim(second.db, { limit: 1 }))[0], "Share marker");
              await recovery.complete(item, await recovery.run(item));
            } else {
              await first.query(
                "update project_git_remotes set webhook_id=null,webhook_secret_ciphertext=null,webhook_installed_generation=null,webhook_credential_witness=null,webhook_integration_id=null,webhook_registrar_kind=null,webhook_callback_url=null where project_id='a'",
              );
              markerResult = "ambiguous";
              expect(await remove()).toEqual({ status: "deleting" });
              expect(markers()).toHaveLength(1);
              expect(await journal()).toMatchObject({
                status: "unconfirmed",
                providerMessageId: null,
              });
              expect(await first.db.$count(forgeChannelComments)).toBe(0);
              await ready();
              markerResult = "found";
              await first.query(
                "update hard_deletion_requests set retry_not_before=null,due_at=to_timestamp(1)",
              );
              const worker = createRemoteAutomation(second.db).jobs.deletion;
              await worker.run(
                must((await worker.claim(second.db, { limit: 1 }))[0], "Result recovery"),
              );
              expect(markers()).toHaveLength(2);
            }
          }
          expect(await journal()).toMatchObject({
            id: op.id,
            status: "sent",
            providerMessageId: "851",
            resendCount: 0,
          });
          expect(await first.db.$count(forgeChannelComments)).toBe(1);
          expect(await first.db.$count(integrationOutbox)).toBe(1);
          expect(await job.claim(first.db, { limit: 1 })).toEqual([]);
          expect(posts()).toHaveLength(1);
          return;
        }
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
          const replay = comment(81, 811, "@unc b implement duplicate");
          if (provider === "github") {
            for (const id of ["accepted", "unfinished"])
              expect((await signedNative(id, replay)).status).toBe(200);
            await first.query(
              "update webhook_deliveries set status='failed' where delivery_id='unfinished'",
            );
          }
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
          if (provider === "github") {
            const state = async () =>
              Promise.all([
                first.query("select * from webhook_deliveries order by id"),
                first.query("select * from github_app_installation_reconciles"),
                deliveries(),
              ]);
            const before = await state();
            const duplicate = await signedNative("accepted", replay);
            expect(duplicate.status).toBe(200);
            expect(await duplicate.json()).toEqual({ status: "duplicate" });
            expect((await signedNative("accepted", replay, 42, "installation")).status).toBe(409);
            expect((await signedNative("accepted", comment(81, 811, "changed"))).status).toBe(409);
            for (const id of ["new", "unfinished"])
              expect((await signedNative(id, replay)).status).toBe(500);
            expect(await state()).toEqual(before);
          }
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
          await worker.run(item);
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
              expect(changed).toHaveBeenCalledWith(second.db, accountId, "a");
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
          await worker.run(item);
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
          if (!parked)
            expect(
              await second.query(
                "select d.due_at=greatest(o.reconcile_retry_after,o.provider_dispatch_lease_until) and d.retry_not_before=d.due_at as backed_off from hard_deletion_requests d cross join integration_outbox o where d.id='a'",
              ),
            ).toEqual([{ backed_off: true }]);
          if (parked) {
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
            await worker.run(item);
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
      const dispatch = () => dispatchToPeer(agentId);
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
        await settleReceived(must(guard.attempt, "attempt"), outcome);
      };
      if (mode === "superseded") {
        const { reopenCompletedTaskForAgent } = await import("@/server/engine/review");
        const { retireUnsent } = await import("@/server/engine/input-transport");
        await close();
        await finishClose(task.id);
        const [closed] = await first.db.select().from(agents).where(eq(agents.id, agentId));
        await deferredPendingInputTargets.run(new Set(), () =>
          deferredPostCommitWork.run([], () =>
            reopenCompletedTaskForAgent(first.db, task.id, must(closed, "closed agent"), {
              source: "user",
              userId,
            }),
          ),
        );
        await first.db.transaction((tx) => retireUnsent(tx, assignment));
        expect((await first.db.select().from(tasks))[0]).toMatchObject({
          initialAssignmentHandedOffAt: null,
          integrationProvenance: { forgeAssignment: { refused: true } },
        });
        expect((await first.db.select().from(taskStates))[0]).toMatchObject({
          cycle: 2,
          phase: "execute",
        });
        await post(357, "fresh review");
        await drainStagedHead();
        const [next] = await first.db.select().from(pendingAgentInputs);
        expect(next).toMatchObject({
          taskId: task.id,
          dispatchGuard: { kind: "integration_input", staged: true },
        });
        await first.db
          .update(agents)
          .set({ state: "idle", pid: 42, turnIncarnationId: incarnation })
          .where(eq(agents.id, agentId));
        await first.db
          .update(taskEffects)
          .set({ state: "succeeded" })
          .where(eq(taskEffects.taskId, task.id));
        await dispatch();
        expect(inputTexts()).toEqual([expect.stringContaining("fresh review")]);
        await verdict(must(next, "fresh review").id, "started");
        expect(await first.db.$count(pendingAgentInputs)).toBe(0);
        return;
      }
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
          expect(inputTexts()).toEqual([]);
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
        expect(inputTexts()).toEqual([expect.stringContaining("get your assignment")]);
        await verdict(assignment.id, "started");
        await dispatch();
        expect(inputTexts()).toEqual([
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
        mode === "missingEvidence" ||
        mode === "exhaustedReceipt" ||
        mode === "retainedEdit" ||
        mode === "rearm" ||
        mode === "maintainer" ||
        mode === "refuse" ||
        mode === "callerRace" ||
        mode === "revisionRace" ||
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
        if (mode === "callerRace") {
          await remote("other", "rother", "other", "github", "101");
          let reached = false;
          await deferredPostCommitWork.run([], () =>
            dispatchPendingInputsForAgent(second.db, agentId, {
              dispatchFence: async (send) => {
                expect(await access(first, "other", 0, true)).toMatchObject({ accessRevision: 1 });
                reached = true;
                send();
              },
            }),
          );
          expect(reached).toBe(true);
          expect(inputFrames).toHaveLength(0);
          expect(await first.db.$count(pendingAgentInputs)).toBe(0);
          return;
        }
        if (mode === "revisionRace") {
          await remote("other", "rother", "other", "github", "101");
          const start = await import("@/server/integrations/forge/start-authority");
          const lock = start.lockForgeStart;
          const keeper = await env.session("task keeper");
          await keeper.query("begin");
          const reached = barrier();
          const spy = vi.spyOn(start, "lockForgeStart").mockImplementation(async (...args) => {
            const verify = await lock(...args);
            if (args[3] && verify) {
              await keeper.query("select id from tasks where id=$1 for update", [task.id]);
              reached.release();
            }
            return verify;
          });
          const operation = dispatch();
          try {
            await Promise.race([
              reached.wait,
              operation.then(() => {
                throw Error("not checked");
              }),
            ]);
            expect(await env.waitUntilBlocked(second, { operation })).toContain(keeper.pid);
            expect(await access(first, "other", 0, true)).toMatchObject({ accessRevision: 1 });
          } finally {
            spy.mockRestore();
            await keeper.query("rollback");
          }
          await operation;
          expect(inputFrames).toHaveLength(0);
          expect(await first.db.$count(pendingAgentInputs)).toBe(0);
          expect(
            (await first.db.select().from(tasks))[0]?.integrationProvenance?.forgeAssignment
              ?.refused,
          ).toBe(true);
          return;
        }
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
            expect(inputTexts()[1]).toContain(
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
          if (memberReopen || mode === "scalarEditBeforeClose") {
            if (refuseCorrection) await ready();
            await drainStagedHead();
            const [appended] = await first.db.select().from(pendingAgentInputs);
            expect(appended?.integrationDeliveryId).toBe(frozen.id);
            expect(await dispatch()).toBe("sent");
            await verdict(must(appended, "Forge successor").id, "started");
            if (mode === "scalarEditBeforeClose") {
              expect(inputTexts()).toEqual([
                expect.stringContaining("get your assignment"),
                expect.stringContaining("Edited Slack predecessor"),
                expect.stringContaining("first"),
              ]);
            } else {
              expect(inputFrames).toHaveLength(mode === "scalarCorrection" ? 3 : 2);
              expect(inputTexts().at(-1)).toContain("owner correction");
            }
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
        if (mode === "after") await receipt();
        await flushBackgroundWork();
        if (mode === "after") {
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
        expect(inputTexts().filter((x) => x === "Slack predecessor")).toHaveLength(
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
      if (mode === "rearm") {
        const [writer] = await first.db
          .delete(credentialAccounts)
          .where(eq(credentialAccounts.id, "forge-writer-linked"))
          .returning();
        await post(357, "held continuation");
        const held = must(
          (await deliveries()).find((d) => d.status === "awaiting_identity"),
          await reportDeliveries(),
        );
        const journal = async () =>
          must(
            (
              await first.db
                .select()
                .from(integrationOutbox)
                .where(eq(integrationOutbox.identityHoldId, held.id))
            )[0],
            "pending prompt",
          );
        expect((await journal()).status).toBe("pending");
        await first.db.insert(credentialAccounts).values(must(writer, "writer"));
        for (const status of ["awaiting_identity", "pending"]) {
          expect(
            await first.query(
              "update integration_inbox_deliveries set due_at=now()-interval '1 second' where id=$1 and status=$2 returning id",
              [held.id, status],
            ),
          ).toEqual([{ id: held.id }]);
          await deferredPostCommitWork.run([], () =>
            processStagedForgeDelivery(second.db, held.id),
          );
        }
        const get = async () =>
          must(
            (
              await first.db
                .select()
                .from(integrationInboxDeliveries)
                .where(eq(integrationInboxDeliveries.id, held.id))
            )[0],
            "continuation",
          );
        const linked = await get();
        expect(linked.identityKey).toMatch(/^forge-hold:/);
        expect(linked, await reportDeliveries()).toMatchObject({
          status: "settled",
          taskId: task.id,
        });
        await close();
        await finishClose(task.id);
        expect((await get()).inputRearmedAt).toBeInstanceOf(Date);
        expect(await get()).toMatchObject({
          status: "pending",
          identityKey: linked.identityKey,
        });
        const prompt = await journal();
        expect(prompt.status).toBe("pending");
        const size = must(historySize, "history size");
        await repairHistory(size - 1);
        const { promptLinkingUnavailable } = await import("@/server/integrations/forge/prompt");
        const db = second.db;
        const lookup = await measureRepair(second, size + " rearmed prompt", () =>
          promptLinkingUnavailable(db, prompt),
        );
        expect(lookup.result).toBe(false);
        expect(lookup.plans).toHaveLength(1);
        expect(lookup.plans[0]?.binds[0]).toBe(held.id);
        expect(lookup.plans[0]?.plan["Actual Rows"]).toBe(1);
        const before = operations.length;
        const worker = createStagedForgeOutboxDispatchJob(db);
        await measureRepair(second, size + " prompt disposition", async () => {
          for (const op of await worker.claim(db, { limit: 1 })) {
            expect(op.id).toBe(prompt.id);
            await worker.complete(op, await worker.run(op));
          }
        });
        expect(await journal()).toMatchObject({ id: prompt.id, status: "superseded" });
        expect(
          await first.db.$count(integrationOutbox, eq(integrationOutbox.identityHoldId, held.id)),
        ).toBe(1);
        expect(operations.slice(before).filter((x) => x.op.type === "postComment")).toEqual([]);
        expect(inputFrames).toHaveLength(1);
        return;
      }
      await post(357, "first");
      if (mode === "retainedEdit") await post(357, prefix + "edited", true, true);
      if (mode === "maintainer") {
        await drainStagedHead();
        await dispatch();
        expect(inputTexts()[1]).toContain("first");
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
        expect(await dispatch()).toBe("sent");
        await verdict(
          must((await first.db.select().from(pendingAgentInputs))[0], "correction").id,
          "started",
        );
        expect(inputTexts()).toEqual([
          expect.stringContaining("get your assignment"),
          expect.stringContaining("first"),
          expect.stringMatching(/delet/i),
        ]);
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
      if (mode === "exhaustedReceipt" || mode === "retainedEdit") {
        const wrap = mode === "retainedEdit";
        const head = must(entries[0], "head");
        const next = must(entries[1], "successor");
        await post(359, "later");
        const later = must((await rows())[2], "later");
        const target = must(
          (await deliveries()).find((d) => d.id === head.deliveryId),
          "exhausted delivery",
        );
        const receipt = must(target.receiptId, "receipt");
        const original = must(head.presentation?.obligation?.originalId, "original");
        if (wrap) {
          expect(original).not.toBe(head.deliveryId);
          // Retained credentials keep their original connection key across an edit.
          expect(
            await first.query(
              `update integration_subjects s set connection_key=i.connection_key
            from integration_inbox i join integration_inbox_deliveries d on d.inbox_id=i.id
            where s.canonical_delivery_id=d.id and d.id=$1 and s.mailbox_entry_id=$2 returning s.handoff`,
              [original, head.id],
            ),
          ).toHaveLength(1);
        }
        const pointer = async () =>
          must(
            (
              await first.query<{ mailbox_entry_id: string | null; handoff: string }>(
                "select mailbox_entry_id,handoff from integration_subjects where canonical_delivery_id=$1",
                [original],
              )
            )[0],
            "slot",
          );
        if (result === "moved")
          await first.query(
            "update integration_subjects set mailbox_entry_id=$1 where canonical_delivery_id=$2",
            [later.id, original],
          );
        const before = await pointer();
        expect(before.mailbox_entry_id).toBe(result === "moved" ? later.id : head.id);
        await first.query("update task_input_mailbox set due_at=null where task_id=$1", [task.id]);
        await first.query(
          "update integration_inbox_deliveries set status='pending',decision=null,settled_at=null,input_rearmed_at=now(),due_at=null where id in ($1,$2)",
          [next.deliveryId, later.deliveryId],
        );
        await first.query(
          "update integration_receipts set decision=null where id in (select receipt_id from integration_inbox_deliveries where id in ($1,$2))",
          [next.deliveryId, later.deliveryId],
        );
        const exhaust = () =>
          first.query(
            "update task_input_mailbox set sequence=$2,retry_gave_up_at=now(),due_at=null,claim_token=null,claim_until=null where id=$1",
            [head.id, wrap ? -2 : -1],
          );
        if (!wrap) await exhaust();
        else
          await first.query(
            "update task_input_mailbox set claim_token='busy',claim_until=now()+interval '1 hour' where id=$1",
            [head.id],
          );
        await exhaustionHistory(first, task.id, accountId, must(historySize, "history"), wrap);
        if (!wrap) {
          // A non-Forge grant on the same project must remain writable.
          await first.query(
            `insert into account_integrations(id,account_id,provider,display_name,access_mode)
            values ('chat',$1,'slack','chat','selected_projects')`,
            [accountId],
          );
          await grantApp(["a"], "chat");
        }
        if (grantCount) {
          await first.query(
            "insert into accounts(id,slug,created_at) values ('elsewhere','elsewhere',now())",
          );
          await app("outside", "99", "elsewhere");
          await first.query(
            "update account_integrations set access_mode='selected_projects' where id='outside'",
          );
          const extra = Array.from({ length: grantCount - 1 }, (_, i) => "selected-" + i);
          if (extra.length) {
            await first.db
              .insert(projects)
              .values(extra.map((id) => ({ id, slug: id, accountId })));
            await grantApp(extra);
          }
          await first.query(
            `with foreign_projects as (
            insert into projects(id,slug,account_id)
            select 'foreign-'||n,'foreign-'||n,'elsewhere' from generate_series(1,$1::int)n returning id)
            insert into account_integration_projects(account_id,account_integration_id,project_id)
            select 'elsewhere','outside',id from foreign_projects`,
            [must(historySize, "history")],
          );
          await first.query(
            "analyze account_integrations; analyze account_integration_projects; analyze projects",
          );
        }
        const writers: ReturnType<typeof access>[] = [];
        if (grantCount === 2) await installApp([], "competitor", "43");
        const race = async () => {
          const sibling = await env.session("sibling access");
          await sibling.query("set lock_timeout='2s'");
          expect(await access(sibling, "selected-0", 0, false)).toMatchObject({
            accessRevision: 1,
          });
          expect(await access(sibling, "selected-0", 1, true)).toMatchObject({ accessRevision: 2 });
          for (const [id, grant, revision] of [
            ["installation", false, 2],
            ["competitor", true, 0],
          ] as const) {
            const same = await env.session("same " + id);
            const operation = access(same, "a", revision, grant, id);
            writers.push(operation);
            void operation.catch(() => undefined);
            await env.waitUntilBlocked(same, { operation });
          }
        };
        const inspect = async (
          session: PostgresSession,
          count: number,
          grantObserver?: PostgresSession,
        ) => {
          const job = createStagedForgeMailboxJob(session.db);
          const audit = await measureRepair(
            session,
            "exhaustion",
            () => job.claim(session.db, { limit: 1 }),
            "worker",
            grantObserver,
            grantCount === 2 ? race : undefined,
          );
          expect(audit.result).toEqual([]);
          const discovery = must(audit.plans[0], "exhaustion discovery").plan;
          expect(discovery["Actual Rows"]).toBe(count);
          if (count === 1) {
            const tail = nodes(discovery).filter(
              (n) => n["Relation Name"] === "task_input_mailbox" && n["Actual Loops"],
            );
            expect(tail[0]?.["Index Cond"]).toContain("ROW(sequence, id) > ");
            expect(tail).toMatchObject([
              {
                "Index Name": "task_input_mailbox_exhausted_idx",
                "Actual Loops": 1,
                "Actual Rows": 1,
              },
            ]);
          }
          return audit.plans;
        };
        const state = () =>
          first.query(
            `select d.decision,r.decision receipt,m.drained_at is not null drained,d.due_at is not null due
          from integration_inbox_deliveries d join integration_receipts r on r.id=d.receipt_id join task_input_mailbox m on m.delivery_id=d.id where m.task_id=$1 order by m.sequence`,
            [task.id],
          );
        await inspect(second, 32);
        const fresh = await env.session("restarted exhaustion");
        if (wrap) {
          await exhaust();
          await inspect(second, 1);
          expect((await state())[0]?.drained).toBe(false);
        } else {
          const initial = await state();
          const keeper = await env.session("receipt keeper");
          const recorder = instrumentPostgresPool(second.db.$client);
          await keeper.query("begin");
          try {
            await keeper.query("select id from integration_receipts where id=$1 for update", [
              receipt,
            ]);
            recorder.start();
            expect(
              await createStagedForgeMailboxJob(second.db).claim(second.db, { limit: 1 }),
            ).toEqual([]);
            recorder.stop();
            expect(
              recorder.queries.filter((q) => q.sql.startsWith('update "integration_receipts"')),
            ).toMatchObject([{ errorCode: "55P03" }]);
            expect(
              recorder.queries.some(
                (q) =>
                  q.sql.startsWith('update "integration_inbox_deliveries"') && q.rowCount === 1,
              ),
            ).toBe(true);
          } finally {
            recorder.restore();
            await keeper.query("rollback");
          }
          expect(await state()).toEqual(initial);
          expect(await pointer()).toEqual(before);
          await inspect(fresh, 32);
        }
        const plans = await inspect(wrap ? second : fresh, wrap ? 32 : 1, wrap ? undefined : first);
        if (grantCount === 2) await Promise.all(writers);
        if (grantCount)
          reportCoverage(plans, "worker-" + String(historySize) + "-" + String(grantCount));
        for (const pattern of [/^update "integration_receipts"/i, /^with head as materialized/i])
          expect(
            plans.filter((p) => pattern.test(p.sql)).map((p) => p.plan["Actual Rows"]),
          ).toEqual([1]);
        expect(await state()).toMatchObject([
          { decision: "refused", receipt: "refused", drained: true },
          { decision: null, receipt: null, due: true, drained: false },
          { decision: null, receipt: null, due: false, drained: false },
        ]);
        expect(await pointer()).toEqual({
          mailbox_entry_id: result === "moved" ? later.id : null,
          handoff: wrap ? before.handoff : "routed",
        });
        expect(
          await first.query("select id from events where task_id=$1 and dedupe_key=$2", [
            task.id,
            "integration-delivery-failed:" + head.deliveryId,
          ]),
        ).toHaveLength(1);
        expect(await first.db.$count(pendingAgentInputs)).toBe(0);
        if (grantCount === 2) {
          expect(writers).toHaveLength(2);
          expect(
            await first.query(
              "select account_integration_id from account_integration_projects where project_id='a' order by 1",
            ),
          ).toEqual([{ account_integration_id: "chat" }, { account_integration_id: "competitor" }]);
          return;
        }
        const { createStagedForgeDeliveryJob } =
          await import("@/server/integrations/routing/processor");
        const worker = createStagedForgeDeliveryJob(second.db);
        const leased = await worker.claim(second.db, { limit: 4 });
        expect(leased.map((d) => d.id)).toEqual([next.deliveryId]);
        const delivery = must(leased[0], "leased successor");
        await deferredPostCommitWork.run([], async () =>
          worker.complete(delivery, await worker.run(delivery)),
        );
        await drainEntry(next.id);
        const pending = await first.db.select().from(pendingAgentInputs);
        expect(pending.map((p) => p.integrationDeliveryId)).toEqual([next.deliveryId]);
        expect(await dispatch()).toBe("sent");
        await verdict(must(pending[0], "successor").id, "started");
        expect(inputTexts()).toEqual([
          expect.stringContaining("get your assignment"),
          expect.stringContaining("second"),
        ]);
        expect(await first.db.$count(pendingAgentInputs)).toBe(0);
        expect(await state()).toMatchObject([
          { decision: "refused" },
          { decision: "followup", receipt: "followup", drained: true },
          { decision: null, drained: false },
        ]);
        return;
      }
      if (mode === "cancelLease") {
        const head = must(entries[0], "head");
        await first.query("update task_input_mailbox set due_at=now() where id=$1", [head.id]);
        await deferredPendingInputTargets.run(new Set(), () =>
          cancelLeaseWrites(createStagedForgeMailboxJob(second.db), "task_input_mailbox", head.id),
        );
        expect((await rows())[0]?.drainedAt).toBeInstanceOf(Date);
        return;
      }
      if (mode === "missingEvidence") {
        const head = must(entries[0], "head");
        const next = must(entries[1], "successor");
        const db = second.db;
        const scalar = createIntegrationMailboxJob(db);
        const job = createStagedForgeMailboxJob(db);
        const original = must(
          (await deliveries()).find((d) => d.id === head.deliveryId),
          "original",
        );
        expect(original.destinationProjectId).toBe(task.projectId);
        expect(original.receiptId).not.toBeNull();
        await first.query(
          "update task_input_mailbox set presentation=presentation-'obligation', due_at=null where id=$1",
          [head.id],
        );
        await disconnectRuntime();
        const calls = operations.length;
        // Interleave after the arm commits and before the lease transaction.
        const other = await env.session("scalar poll");
        const { DueClaim } = await import("@/server/scheduler/due-work");
        const probe = vi.spyOn(DueClaim.prototype, "idleMiss").mockImplementationOnce(async () => {
          expect((await rows())[0]?.dueAt).toBeInstanceOf(Date);
          expect(await createIntegrationMailboxJob(other.db).claim(other.db, { limit: 4 })).toEqual(
            [],
          );
          await drainTaskInputMailbox(task.id, other.db);
          expect((await rows())[0]?.claimToken).toBeNull();
          return false;
        });
        const lease = must(
          (
            await job.claim(db, { limit: 1 }).finally(() => {
              probe.mockRestore();
            })
          )[0],
          "missing head",
        );
        expect(lease.id).toBe(head.id);
        await first.query(`create function fail_refusal() returns trigger language plpgsql as $$
          begin raise exception 'retry refusal' using errcode='40001'; end $$;
          create trigger fail_refusal before update on task_input_mailbox
          for each row when(new.drained_at is not null) execute function fail_refusal()`);
        const { executeDueWorkItem } = await import("@/server/scheduler/due-work");
        const outcome = await executeDueWorkItem(job, lease);
        expect(outcome).toHaveProperty("retryable");
        await first.query("drop trigger fail_refusal on task_input_mailbox");
        expect((await rows())[0]?.retryAttempts).toBe(1);
        await first.query(
          "update task_input_mailbox set retry_not_before=now(),due_at=now() where id=$1",
          [head.id],
        );
        expect(await scalar.claim(db, { limit: 4 })).toEqual([]);
        await drainTaskInputMailbox(task.id, db);
        await drainEntry(head.id);
        expect((await deliveries()).find((d) => d.id === head.deliveryId)).toMatchObject({
          decision: "refused",
          reason: "owner_unauthorized",
        });
        expect(operations).toHaveLength(calls);
        expect(
          await first.db.$count(
            pendingAgentInputs,
            eq(pendingAgentInputs.integrationDeliveryId, head.deliveryId),
          ),
        ).toBe(0);
        await reconnect();
        await first.db
          .update(agents)
          .set({ state: "idle", pid: 42, turnIncarnationId: incarnation })
          .where(eq(agents.id, agentId));
        await drainEntry(next.id);
        expect(
          await first.db.$count(
            pendingAgentInputs,
            eq(pendingAgentInputs.integrationDeliveryId, next.deliveryId),
          ),
        ).toBe(1);
        expect(await job.claim(db, { limit: 4 })).toEqual([]);
        const successor = must((await first.db.select().from(pendingAgentInputs))[0], "successor");
        expect(successor.integrationDeliveryId).toBe(next.deliveryId);
        expect(await dispatch()).toBe("sent");
        await verdict(successor.id, "started");
        expect(await first.db.$count(pendingAgentInputs)).toBe(0);
        await dispatch();
        expect(inputTexts()).toEqual([
          expect.stringContaining("get your assignment"),
          expect.stringContaining("second"),
        ]);
        expect(inputTexts().join(" ")).not.toContain("implement first");
        return;
      }
      if (mode === "exhaustion") {
        const { exerciseMailboxRecovery } = await import("../helpers/mailbox-recovery");
        await exerciseMailboxRecovery(
          env,
          second,
          "staged",
          must(entries[0], "head").deliveryId,
          must(entries[1], "successor").deliveryId,
          agentId,
        );
        expect(
          (
            await first.db
              .select()
              .from(pendingAgentInputs)
              .where(eq(pendingAgentInputs.kind, "integration_delivery"))
          ).map((p) => p.integrationDeliveryId),
        ).toEqual([entries[1]?.deliveryId]);
        return;
      }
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
            await dispatchToPeer(must(current, "reopened").id);
            await verdict(input.id, "started");
          }
          expect(inputTexts().slice(1)).toEqual([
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
          expect(inputTexts()[1]).toContain("first");
          await verdict(must(pending[0], "first").id, "started");
          await dispatch();
          expect(inputTexts()[2]).toContain("second");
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
      const a = await activate(row, "comment.created", {
        reopen: true,
        runtimeId: (await offlineExecution()).runtimeId,
      });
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
      const snapshots = must(
        readEnvelope(bound).forgeRouting,
        "frozen direct snapshot",
      ).occurrences;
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

    it.each(["current", "rebound"] as const)(
      "signals a delayed signed inbox mint refusal only for the %s incarnation",
      async (mode) => {
        const row = await remote("a", "ra", "shared");
        await installApp(["a"]);
        await activate(row);
        expect((await signedNative("mint", comment(40, 100, "@unc implement"))).status).toBe(200);
        const entered = barrier(),
          release = barrier();
        const { GithubAppApiError } = await import("@/server/git/github-app/client");
        vi.spyOn(getForgeTokenMinter(), "mintInstallationToken").mockImplementationOnce(
          async () => {
            entered.release();
            await release.wait;
            throw new GithubAppApiError("mint", 422);
          },
        );
        const processing = processPending(second.db);
        await Promise.race([
          entered.wait,
          processing.then(() => {
            throw Error("no token request");
          }),
        ]);
        const state = () => first.query("select * from github_app_installation_reconciles");
        if (mode === "rebound") {
          const github = createFakeGithubApp();
          github.install(42, { login: "org", repos: [{ id: 100, fullName: "org/shared" }] });
          expect(
            (
              await syncInstallation(first.db, {
                installationId: 42,
                trigger: "bind",
                bind: { accountId, userId },
                github: github.deps,
              })
            ).kind,
          ).toBe("bound");
        }
        const before = await state();
        release.release();
        await processing;
        if (mode === "rebound") expect(await state()).toEqual(before);
        else expect(await state()).not.toEqual(before);
      },
    );
    it("restarts one deferred App attempt without repeating its settled sibling", async () => {
      const a = await remote("a", "ra", "shared"),
        b = await remote("b", "rb", "shared");
      await installApp(["a", "b"]);
      await activate(a);
      const selected = await activate(b);
      const raw = comment(40, 100, "@unc b implement once");
      expect((await signedNative("worker-restart", raw)).status).toBe(200);
      const bySource = async () =>
        first.query<{
          id: string;
          status: string;
          source: string;
          retry_last_error: string | null;
        }>(
          `select d.id,d.status,d.retry_last_error,i.access_target#>>'{frozen,authority,anchor,remoteId}' source from integration_inbox i join integration_inbox_deliveries d on i.id=d.inbox_id order by source`,
        );
      const [left, right] = await bySource();
      if (left?.source !== "ra" || right?.source !== "rb") throw Error("missing original sources");
      await processStagedForgeDelivery(second.db, right.id, {
        beforeCreateApplication: () => Promise.reject(new RoutingDeferred("runtime_offline")),
      });
      expect((await bySource())[1]).toMatchObject({
        status: "pending",
        retry_last_error: "deferred:runtime_offline",
      });
      await processStagedForgeDelivery(first.db, left.id);
      const [settled] = await bySource();
      expect(settled?.status).toBe("settled");
      const winner = await assertCreated(selected);
      await first.query(
        "update integration_inbox_deliveries set due_at=to_timestamp(1),retry_not_before=null where id=$1",
        [right.id],
      );
      await processPending(second.db);
      expect(await bySource()).toMatchObject([settled, { status: "settled", id: right.id }]);
      expect((await assertCreated(selected)).id).toBe(winner.id);
      expect(await first.db.$count(tasks)).toBe(1);
      expect(await first.db.$count(taskInputMailbox)).toBe(0);
    });
    function access(
      session: { db: AppDb },
      projectId: string,
      accessRevision: number,
      grant: boolean,
      accountIntegrationId = "installation",
    ) {
      const caller = directoryRouter.createCaller({ ...browserContext(), db: session.db });
      const input = { projectId, accessRevision, accountIntegrationId };
      return grant ? caller.grantProjectAccess(input) : caller.revokeProjectAccess(input);
    }

    it("hosted recovery permits sibling Selected edits across expiry, claim and settlement", async () => {
      await remote("a", "ra", "shared");
      await remote("b", "rb", "other", "github", "101");
      await installApp(["a"]);
      const { claimWebhookDelivery } = await import("@/server/git/webhook-deliveries");
      const { claimWebhookRecoveries, runWebhookRecoveryBatch, registerWebhookRedeliverer } =
        await import("@/server/git/webhook-delivery-recovery");
      const { gateBeforeCommit } = await import("../helpers/postgres");
      const unregister = registerWebhookRedeliverer("installation", (rows) =>
        Promise.resolve(new Map(rows.map((row) => [row.id, "requested" as const]))),
      );
      await second.query("set lock_timeout='2s'");
      const concurrent = async <T>(run: (db: AppDb) => Promise<T>, revision: number) => {
        const gate = gateBeforeCommit(first);
        const running = run(gate.db);
        try {
          await Promise.race([
            gate.entered,
            running.then(() => {
              throw Error("recovery skipped");
            }),
          ]);
          expect(await access(second, "b", revision, revision % 2 === 0)).toMatchObject({
            accessRevision: revision + 1,
          });
        } finally {
          gate.release();
        }
        return running;
      };
      try {
        expect(
          (
            await claimWebhookDelivery(first.db, {
              scope: "installation",
              installationId: "42",
              projectId: null,
              deliveryId: "expired",
              event: "push",
              bodySha256: "a".repeat(64),
              action: null,
            })
          ).kind,
        ).toBe("claimed");
        await first.query("update webhook_deliveries set lease_until=now()-interval '1 minute'");
        await concurrent((db) => claimWebhookRecoveries(db), 0);
        await first.query(
          "update webhook_deliveries set next_attempt_at=to_timestamp(1) where status='failed'",
        );
        const [batch] = await concurrent((db) => claimWebhookRecoveries(db), 1);
        expect(
          await concurrent((db) => runWebhookRecoveryBatch(db, must(batch, "due recovery")), 2),
        ).toMatchObject({ requested: 1 });
        expect(await first.query("select recovery_claim_token from webhook_deliveries")).toEqual([
          { recovery_claim_token: null },
        ]);
      } finally {
        unregister();
      }
    });

    function grantAll(db: AppDb, accountIntegrationId: string) {
      return directoryRouter.createCaller({ ...browserContext(), db }).setIntegrationAccess({
        accountIntegrationId,
        accessRevision: 0,
        mode: "all_projects",
        projects: [],
      });
    }

    it.each(["grant", "revoke", "All competitor"] as const)(
      "hosted %s first fences matching intake until commit",
      async (mode) => {
        const a = await remote("a", "ra", "shared");
        await remote("b", "rb", "other", "github", "101");
        await installApp(["a", "b"]);
        await activate(a);
        await installApp([], "candidate", "43");
        const { gateBeforeCommit } = await import("../helpers/postgres");
        await second.query("select 1");
        const gate = gateBeforeCommit(second);
        const granting = mode === "grant";
        const operation =
          mode === "All competitor"
            ? grantAll(gate.db, "candidate")
            : access({ db: gate.db }, "a", 0, granting, granting ? "candidate" : "installation");
        try {
          await Promise.race([
            gate.entered,
            operation.then(() => {
              throw Error("writer skipped");
            }),
          ]);
          expect((await signedNative("busy", comment(45, 99, "@unc implement"))).status).toBe(500);
          expect(await deliveries()).toHaveLength(0);
          expect(await first.db.$count(webhookDeliveries)).toBe(0);
        } finally {
          gate.release();
        }
        await operation;
        expect((await signedNative("busy", comment(45, 99, "@unc implement"))).status).toBe(200);
        expect(await deliveries()).toHaveLength(0);
      },
    );

    async function addSharedAttachments(count: number) {
      await first.query(
        `insert into projects(id,account_id,slug) select 'other-'||n,$1,'other-'||n from generate_series(1,$2::int)n`,
        [accountId, count],
      );
      await first.query(
        `insert into project_git_remotes
       (id,account_id,project_id,repo_url,repo_url_key,git_provider,origin,forge_repo_id,default_branch,name,state)
       select 'remote-'||n,$1,'other-'||n,'https://github.com/org/shared','github.com/org/shared','github','https://github.com','100','main','origin','attached'
       from generate_series(1,$2::int)n`,
        [accountId, count],
      );
    }

    it.each(["native", "legacy", "remote"])(
      "hosted All %s ranks 7282 shared attachments with one untied winner",
      { timeout: 120000 },
      async (kind) => {
        const winner = await remote(
          "winner",
          kind === "legacy" ? legacyOriginId({ accountId, projectId: "winner" }) : "rw",
          "shared",
        );
        await installApp([]);
        await grantAll(first.db, "installation");
        await activate(winner);
        // Nine binds per attachment would exceed the protocol limit. The sole
        // winner sorts last; the other attachments have two equal App grants.
        await addSharedAttachments(7281);
        await installApp([], "competitor", "43");
        await first.query(
          `insert into account_integration_projects(account_id,account_integration_id,project_id)
           select $1,'competitor','other-'||n from generate_series(1,7281)n`,
          [accountId],
        );
        await first.query(
          "analyze projects; analyze project_git_remotes; analyze account_integration_projects",
        );
        const payload = comment(45, 99, "@unc implement");
        const send = () =>
          kind === "native" ? signedNative("all", payload) : signedDirect(winner, "all", payload);
        expect((await send()).status).toBe(200);
        expect((await send()).status).toBe(200);
        expect(await deliveries()).toMatchObject([{ createProjectId: "winner" }]);
        expect(operations).toEqual([]);
      },
    );

    it.each(["native", "legacy", "remote"])(
      "hosted App intake %s skips an ineligible same-repository PAT attachment during a Selected edit",
      async (kind) => {
        const a = await remote(
          "a",
          kind === "legacy" ? legacyOriginId({ accountId, projectId: "a" }) : "ra",
          "shared",
        );
        const b = await remote("b", "rb", "shared");
        await installApp(["a"]);
        const pat = await installPat(b);
        await activate(a);
        await activate(b);
        await addSharedAttachments(513);
        await first.query("create index test_designation on projects(account_id,lower(slug))");
        await first.query(
          "analyze projects; analyze project_git_remotes; analyze account_integration_projects",
        );
        await installApp([], "other-app", "43");
        const { gateBeforeCommit } = await import("../helpers/postgres");
        const gate = gateBeforeCommit(second);
        const edit = access({ db: gate.db }, "b", 0, true, "other-app");
        const holder = await env.session("PAT grant");
        await holder.query("begin");
        const payload = comment(45, 99, "@unc a implement");
        const send = () =>
          kind === "native"
            ? signedNative("eligible", payload)
            : signedDirect(a, "eligible", payload);
        try {
          await Promise.race([
            gate.entered,
            edit.then(() => {
              throw Error("writer skipped");
            }),
          ]);
          expect(
            await holder.query(
              "select project_id from account_integration_projects where project_id='b' and account_integration_id=$1 for update",
              [pat],
            ),
          ).toHaveLength(1);
          const { result, plans } = await measureRepair(first, "hosted", send);
          expect(result.status).toBe(200);
          reportAdmission(plans, "negative-" + kind);
          reportCoverage(plans, "negative-" + kind);
          expect(await deliveries()).toHaveLength(1);
        } finally {
          await holder.query("rollback");
          gate.release();
        }
        await edit;
        expect((await send()).status).toBe(200);
        expect(await deliveries()).toHaveLength(1);
      },
    );

    it.each(["overlap", "exhaust", "consume"])("hosted direct NOWAIT %s", async (mode) => {
      const a = await remote("a", legacyOriginId({ accountId, projectId: "a" }), "shared");
      const b = await remote("b", "rb", "shared");
      await installApp(["a", "b"]);
      await activate(a);
      await activate(b);
      const bind = must(consumer.firstBind, "bind");
      const held = barrier();
      const refused = barrier();
      let attempts = 0;
      const hold = async () => {
        await second.query("begin");
        await second.query("select id from project_git_remotes where id='rb' for update");
      };
      consumer.firstBind = async (tx, d) => {
        if (d.input.target.projectId === "b") {
          held.release();
          await refused.wait;
          return bind(tx, d);
        }
        attempts++;
        try {
          const result = await bind(tx, d);
          return result;
        } catch (e) {
          refused.release();
          await other;
          throw e;
        }
      };
      if (mode === "consume") {
        const current = consumer;
        consumer = Object.assign(
          async (...args: Parameters<typeof current>) => {
            consumer = current;
            await hold();
            return current(...args);
          },
          { firstBind: current.firstBind },
        );
      }
      if (mode === "exhaust") await hold();
      const other =
        mode === "overlap"
          ? signedDirect(
              b,
              "other",
              comment(43, 101, "@unc b implement"),
              "issue_comment",
              second.db,
            )
          : null;
      if (other) await held.wait;
      try {
        const res = await signedDirect(a, "bound", comment(42, 100, "@unc a implement"));
        expect(res.status).toBe(other ? 200 : 500);
        if (other) expect((await other).status).toBe(200);
      } finally {
        refused.release();
        if (!other) await second.query("rollback");
      }
      if (mode === "consume") {
        expect(attempts).toBe(1);
        await recover("bound");
        expect(attempts).toBe(1);
      } else expect(attempts).toBeGreaterThan(1);
      expect(await first.db.$count(webhookDeliveries)).toBe(other ? 2 : mode === "consume" ? 1 : 0);
    });

    function afterTransaction(key: string, run: () => Promise<void>) {
      return new Proxy(first.db, {
        get(source, prop, receiver): AppDb[keyof AppDb] {
          if (prop !== "transaction")
            return Reflect.get(source, prop, receiver) as AppDb[keyof AppDb];
          return async <T>(body: (tx: never) => Promise<T>) => {
            const result = await source.transaction((tx) => body(tx as never));
            if (result && typeof result === "object" && key in result) await run();
            return result;
          };
        },
      });
    }
    it.each(["native", "direct"])("hosted revision commit across %s admission", async (kind) => {
      const a = await remote("a", "ra", "shared");
      await remote("b", "rb", "other", "github", "101");
      await installApp(["a"]);
      await activate(a);
      const raw = comment(45, 99, "@unc implement");
      const send = () =>
        kind === "native" ? signedNative("revision", raw) : signedDirect(a, "revision", raw);
      const original = consumer;
      const edit = async () => {
        await access(second, "b", 0, true);
      };
      if (kind === "native") {
        const installation = must(original.installation, "installation");
        consumer = Object.assign(original.bind(null), {
          installation: async (...args: Parameters<typeof installation>) => {
            await installation(...args);
            await edit();
          },
        });
      }
      const response =
        kind === "native"
          ? await send()
          : await signedDirect(
              a,
              "revision",
              raw,
              "issue_comment",
              afterTransaction("claimed", edit),
            );
      expect(response.status).toBe(kind === "native" ? 500 : 404);
      expect(await deliveries()).toHaveLength(0);
      expect(await first.db.$count(webhookDeliveries)).toBe(kind === "native" ? 0 : 1);
      consumer = original;
      await send();
      await send();
      expect(await first.db.$count(webhookDeliveries)).toBe(1);
      expect(await deliveries()).toHaveLength(kind === "native" ? 1 : 0);
    });
    it.each([100, 10000])("hosted human ownership %i", { timeout: 120000 }, async (size) => {
      const a = await remote("a", "ra", "shared");
      await installApp(["a"]);
      const binding = await activate(a);
      expect((await signedDirect(a, "own", comment(45, 99, "@unc a implement"))).status).toBe(200);
      await processPending();
      const seeded = await assertCreated(binding);
      await first.query(
        `insert into projects(id,account_id,slug) select 'other-'||n,$1,'other-'||n from generate_series(1,$2::int)n`,
        [accountId, size],
      );
      await first.query(
        `insert into integration_subjects(account_id,provider,connection_key,subject_key)
      select $1,'github','other-'||n,'other-'||n from generate_series(1,$2::int)n`,
        [accountId, size],
      );
      await first.query(
        `insert into task_subscriptions(account_id,project_id,task_id,trigger_provider,loop_revision_id,purpose,followup_row,key_scope,key,acceptance)
      select account_id,project_id,task_id,'github',loop_revision_id,purpose,followup_row,'legacy-'||n,'other-'||n,acceptance from
      (select * from task_subscriptions where purpose='continuation' limit 1)s cross join generate_series(1,$1::int)n`,
        [size],
      );
      expect(
        await first.query(
          "select count(*)::int n from task_subscriptions where key_scope like 'legacy-%'",
        ),
      ).toEqual([{ n: size }]);
      let id = 100;
      for (const indexed of ["existing", "isolated", "mixed"]) {
        // Record default plans on small standalone tables too. A hosted
        // account also retains unrelated provider and repository history.
        if (indexed === "mixed") {
          await first.query(
            `insert into projects(id,account_id,slug) select 'foreign-'||n,$1,'foreign-'||n from generate_series(1,1000)n`,
            [accountId],
          );
          await first.query(
            `insert into integration_subjects(account_id,provider,connection_key,subject_key)
          select $1,'gitlab','foreign-'||n,'other-'||n from generate_series(1,1000)n`,
            [accountId],
          );
          await first.query(`insert into task_subscriptions(account_id,project_id,task_id,trigger_provider,loop_revision_id,purpose,followup_row,key_scope,key,acceptance)
          select account_id,project_id,task_id,'gitlab',loop_revision_id,purpose,followup_row,'foreign-'||n,'other-'||n,acceptance from
          (select * from task_subscriptions where purpose='continuation' limit 1)s cross join generate_series(1,1000)n`);
        }

        if (indexed === "isolated")
          await first.query(`create index test_designation on projects(account_id,lower(slug));
        create index test_claim on task_subscriptions(account_id,trigger_provider,key);
        create index test_subject on integration_subjects(account_id,provider,subject_key)`);
        await first.query(
          "analyze projects; analyze integration_subjects; analyze task_subscriptions",
        );
        for (const hit of [false, true]) {
          const previous = new Set((await deliveries()).map((d) => d.id));
          const raw = comment(hit ? 45 : id, id++, "@unc A implement");
          const { result, plans } = await measureRepair(first, "hosted", () =>
            signedDirect(a, "comment-" + id, raw),
          );
          expect(result.status).toBe(200);
          await processPending();
          const added = (await deliveries()).filter((d) => !previous.has(d.id));
          expect(added).toMatchObject([
            hit
              ? { decision: "followup", taskId: seeded.id }
              : { decision: "created", destinationProjectId: "a" },
          ]);
          const stats = reportAdmission(plans, ["human", size, indexed, hit].join("-"));
          if (indexed === "mixed")
            for (const key of ["projects", "integration_subjects", "task_subscriptions"])
              expect(stats[key]?.peak, key).toBeLessThanOrEqual(100);
        }
      }
      await first.query("insert into projects(id,account_id,slug) values ('twin',$1,'A')", [
        accountId,
      ]);
      expect((await signedDirect(a, "twin", comment(888, 889, "@unc a implement"))).status).toBe(
        200,
      );
      expect(
        await first.query(
          "select access_target#>>'{frozen,routing,designation,status}' status from integration_inbox where access_target#>>'{frozen,routing,designation,status}'='ambiguous'",
        ),
      ).toEqual([{ status: "ambiguous" }]);
    });
    it(
      "hosted true fanout freezes every activated winner and matching candidate",
      { timeout: 180000 },
      async () => {
        const a = await remote("a", "ra", "shared");
        await installApp(["a"]);
        await activate(a);
        await first.query(
          `insert into projects(id,account_id,slug) select 'other-'||n,$1,'other-'||n from generate_series(1,512)n`,
          [accountId],
        );
        await first.query(`insert into project_git_remotes
       (id,account_id,project_id,repo_url,repo_url_key,git_provider,origin,forge_repo_id,default_branch,name,state,forge_automation)
       select 'remote-'||n,account_id,'other-'||n,repo_url,repo_url_key,git_provider,origin,forge_repo_id,default_branch,name,state,forge_automation
       from project_git_remotes cross join generate_series(1,512)n where id='ra'`);
        await grantApp(Array.from({ length: 512 }, (_, i) => "other-" + (i + 1)));
        await first.query(`with seed as materialized (
       select s.*,l.created_by,l.current_revision_id,l.action from project_subscriptions s join project_loops l on l.id=s.loop_id
       where s.project_id='a' and l.current_revision_id is not null and l.action='create' and 'github.comment.created'=any(s.event_types) limit 1
      ), copies as (
       insert into project_loops(account_id,project_id,name,action,current_revision_id,created_by)
       select account_id,project_id,'copy-'||n,action,current_revision_id,created_by from seed cross join generate_series(1,10000)n returning id
      )
      insert into project_subscriptions(account_id,project_id,loop_id,provider,authority_kind,authority_config,connection_key,event_types,payload_schemas)
      select account_id,project_id,copies.id,provider,authority_kind,authority_config,connection_key,event_types,payload_schemas from copies cross join seed`);
        const send = () => signedDirect(a, "big", comment(45, 99, "@unc a implement"));
        await failAfterInboxInsert(async () => {
          expect((await send()).status).toBe(500);
        });
        expect(await deliveries()).toEqual([]);
        const frozen = must(
          readEnvelope(await receipt("big")).forgeRouting?.occurrences[0]?.routing,
          "first-bound route",
        );
        expect(frozen.destinations).toHaveLength(513);
        expect(frozen.candidates.length).toBeGreaterThanOrEqual(10000);
        await recover("big");
        const rows = await deliveries();
        expect(rows).toHaveLength(1);
        const delivery = must(rows[0], "recovered delivery");
        expect(delivery.createProjectId).toBe("a");
        expect(delivery.candidates).toEqual(frozen.candidates);
        const [inbox] = await first.db
          .select()
          .from(integrationInbox)
          .where(eq(integrationInbox.id, delivery.inboxId));
        expect(forgeRoutingEvidenceSchema.parse(inbox?.accessTarget.frozen).routing).toEqual(
          frozen,
        );
        expect((await send()).status).toBe(200);
        expect(await first.db.$count(integrationInboxDeliveries)).toBe(1);
      },
    );
    it("hosted independent workers settle separate repositories under one installation", async () => {
      const a = await remote("a", "ra", "shared");
      const b = await remote("b", "rb", "other", "github", "101");
      await installApp(["a", "b"]);
      await first.query(
        `update account_integrations set coverage=coverage||'[{"fullName":"org/other","key":"org/other","repoId":"101"}]'::jsonb where id='installation'`,
      );
      const left = await activate(a);
      const right = await activate(b);
      expect((await signedNative("a", comment(45, 99, "@unc implement first"))).status).toBe(200);
      expect(
        (
          await signedNative("b", {
            ...comment(46, 100, "@unc implement second"),
            repository: { id: 101, full_name: "org/other", html_url: b.target.repoUrl },
          })
        ).status,
      ).toBe(200);
      const rows = await deliveries();
      const id = (project: string) =>
        must(
          rows.find((d) => d.createProjectId === project),
          project,
        ).id;
      const settlement = await import("@/server/integrations/routing/settlement");
      const settle = settlement.settleRoutingDelivery;
      const reached = barrier(),
        resume = barrier();
      const spy = vi
        .spyOn(settlement, "settleRoutingDelivery")
        .mockImplementation(async (...args) => {
          if (args[1].id === id("a") && args[2] === "created") {
            reached.release();
            await resume.wait;
          }
          await settle(...args);
        });
      const work = processStagedForgeDelivery(second.db, id("a"));
      let all: ReturnType<typeof grantAll> | undefined;
      try {
        await Promise.race([
          reached.wait,
          work.then(() => {
            throw Error("A did not reach settlement");
          }),
        ]);
        await first.query("set lock_timeout='2s'");
        await processStagedForgeDelivery(first.db, id("b"));
        await assertCreated(right);
        const replacing = await env.session("replace access");
        all = grantAll(replacing.db, "installation");
        void all.catch(() => undefined);
        expect(await env.waitUntilBlocked(replacing, { operation: all })).toContain(second.pid);
      } finally {
        resume.release();
        spy.mockRestore();
        await work;
      }
      expect(await all).toMatchObject({ accessRevision: 1 });
      await assertCreated(left);
      expect((await deliveries()).map((d) => d.decision)).toEqual(["created", "created"]);
      expect(await first.db.$count(tasks)).toBe(2);
    });

    it("hosted grant writer rejects a logically deleted project without changing coverage", async () => {
      await remote("a", "ra", "shared");
      await installApp([]);
      await first.query("update projects set canvas_deletion_started_at=now() where id='a'");
      await expect(access(second, "a", 0, true)).rejects.toThrow("Project is being deleted");
      expect(await first.db.$count(accountIntegrationProjects)).toBe(0);
      expect(
        await first.query(
          "select access_revision from account_integrations where id='installation'",
        ),
      ).toEqual([{ access_revision: 0 }]);
    });

    it.each(["native", "legacy", "remote"] as const)(
      "hosted signed %s reaches only repository participants",
      async (kind) => {
        const row = await remote(
          "a",
          kind === "legacy" ? legacyOriginId({ accountId, projectId: "a" }) : "ra",
          "shared",
        );
        await installApp(["a"]);
        await activate(row);
        await first.query(
          `insert into projects(id,account_id,slug)
       select 'other-'||n,$1,'other-'||n from generate_series(1,10000)n`,
          [accountId],
        );
        await first.query(
          `insert into project_git_remotes
       (id,account_id,project_id,repo_url,repo_url_key,git_provider,origin,forge_repo_id,default_branch,name,state)
       select 'remote-'||n,$1,'other-'||n,'https://github.com/org/other-'||n,'github.com/org/other-'||n,'github','https://github.com',(100+n)::text,'main','origin','attached'
       from generate_series(1,10000)n`,
          [accountId],
        );
        await grantApp(Array.from({ length: 119 }, (_, i) => "other-" + String(i + 1)));
        await first.query(
          `update account_integrations set coverage=coverage||(select jsonb_agg(jsonb_build_object('fullName','org/other-'||n,'key','org/other-'||n,'repoId',(100+n)::text)) from generate_series(1,119)n) where id='installation'`,
        );
        await first.query(
          "analyze projects; analyze project_git_remotes; analyze account_integrations; analyze account_integration_projects",
        );
        await second.query("begin");
        try {
          await second.query("select id from projects where id='other-1' for update");
          await second.query(
            "select project_id from account_integration_projects where project_id='other-1' for update",
          );
          const raw = comment(45, 101, "@unc implement");
          const { result, plans } = await measureRepair(first, "hosted", () =>
            kind === "native" ? signedNative("scoped", raw) : signedDirect(row, "scoped", raw),
          );
          expect(result.status).toBe(200);
          expect(await deliveries()).toHaveLength(1);
          expect(operations).toEqual([]);
          reportCoverage(plans, kind);
        } finally {
          await second.query("rollback");
        }
      },
    );

    it.each(["remove", "replace", "rotate", "issuer"] as const)(
      "hosted signer %s after verification cannot accept a fresh receipt",
      async (change) => {
        const row = await remote("a", "ra", "shared");
        await installApp(["a"]);
        await activate(row);
        vi.unstubAllEnvs();
        const app = FAKE_GITHUB_APP_CREDENTIALS;
        const secret = must(app.webhookSecret, "webhook");
        const value = {
          ...fakeStoredGithubApp(userId),
          clientSecretCiphertext: encryptGithubAppSecret("clientSecret", app.clientSecret),
          privateKeyCiphertext: encryptGithubAppSecret("privateKey", app.privateKey),
          webhookSecretCiphertext: encryptGithubAppSecret("webhookSecret", secret),
        };
        const restore = () =>
          first.db.insert(instanceSettings).values({ key: "github_app", value });
        await restore();
        const send = (db: AppDb, id: string) =>
          handleGithubAppWebhook(
            signed("https://unc.example/api/webhooks/github-app", secret, id, "issue_comment", {
              ...comment(32, 45, "@unc implement"),
              installation: { id: 42 },
            }),
            { db, receiveInstallation: createRemoteGithubAppInstallationReceiver({ consumer }) },
          );
        expect((await send(first.db, "done")).status).toBe(200);
        const before = await deliveries();
        for (const id of ["fresh", "done"]) {
          const entered = barrier(),
            release = barrier();
          const db = new Proxy(second.db, {
            get(target, key, receiver) {
              if (key !== "transaction")
                return Reflect.get(target, key, receiver) as AppDb[keyof AppDb];
              return async <T>(body: (tx: never) => Promise<T>) => {
                entered.release();
                await release.wait;
                return target.transaction((tx) => body(tx as never));
              };
            },
          });
          const op = send(db, id);
          await Promise.race([
            entered.wait,
            op.then(() => {
              throw Error("no verification");
            }),
          ]);
          try {
            await first.db.delete(instanceSettings).where(eq(instanceSettings.key, "github_app"));
            if (change !== "remove")
              await first.db.insert(instanceSettings).values({
                key: "github_app",
                value:
                  change === "replace"
                    ? { ...value, appId: 999 }
                    : change === "issuer"
                      ? {
                          ...value,
                          privateKeyCiphertext: encryptGithubAppSecret(
                            "privateKey",
                            app.privateKey,
                          ),
                        }
                      : {
                          ...value,
                          webhookSecretCiphertext: encryptGithubAppSecret(
                            "webhookSecret",
                            "changed",
                          ),
                        },
              });
          } finally {
            release.release();
          }
          expect((await op).status).toBe(id === "done" ? 200 : 401);
          await first.db.delete(instanceSettings).where(eq(instanceSettings.key, "github_app"));
          await restore();
        }
        expect(await deliveries()).toEqual(before);
        expect(await first.db.$count(webhookDeliveries)).toBe(1);
        expect(operations).toEqual([]);
      },
    );

    it("commits once under concurrent redelivery and never elects later attachments", async () => {
      const ra = await remote("a", "ra", "shared");
      const rb = await remote("b", "rb", "shared");
      await remote("a", "other", "other", "github", "101");
      await installApp(["a", "b"]);
      const a = await activate(ra);
      const b = await activate(rb);
      const setDefault = (id: string) =>
        first.db.transaction(async (tx) => {
          await lockRemoteCoverage(tx, accountId);
          await setForgeRepositoryDefaultProject(tx, a.connection, { origin, id: repoId }, id);
        });
      await setDefault("b");
      const raw = comment(40, 100, "@unc implement once");
      const entered = barrier(),
        release = barrier();
      const write = must(consumer.installation, "App ingress");
      consumer.installation = async (...args) => {
        await write(...args);
        entered.release();
        await release.wait;
      };
      const send = (db: AppDb) => signedNative("once", raw, 42, "issue_comment", db);
      const pending = send(first.db);
      await entered.wait;
      const duplicate = send(second.db);
      try {
        expect(await env.waitUntilBlocked(second, { operation: duplicate })).toContain(first.pid);
      } finally {
        release.release();
      }
      expect((await pending).status).toBe(200);
      expect(await (await duplicate).json()).toEqual({ status: "duplicate" });
      expect(await deliveries()).toHaveLength(2);
      const rc = await remote("c", "rc", "shared");
      await grantApp(["c"]);
      await activate(rc);
      await setDefault("a");
      expect(await (await send(second.db)).json()).toEqual({ status: "duplicate" });
      expect(await deliveries()).toHaveLength(2);
      expect((await signedDirect(a, "once", raw)).status).toBe(200);
      const attempts = await deliveries();
      expect(attempts).toHaveLength(3);
      for (const row of attempts.filter((d) => d.createProjectId === "b"))
        await processStagedForgeDelivery(second.db, row.id);
      await processPending();
      await assertCreated(b);
      expect(await first.db.$count(tasks)).toBe(1);
      expect(await aliases()).toHaveLength(1);
      expect(await first.db.$count(taskInputMailbox)).toBe(0);
    });

    it.each(["revoke", "late", "replace", "diagnosis", "busy", "control"])(
      "hosted blocked Start %s",
      async (mode) => {
        const source = await remote("a", "ra", "shared");
        const dest = await remote("b", "rb", "shared");
        await remote("c", "rc", "unrelated", "github", "101");
        await installApp(["a", "b", "c"]);
        await activate(source);
        const execution = await createTestRuntime(first.db, { accountId });
        const binding = await activate(dest, "comment.created", { runtimeId: execution.runtimeId });
        expect(
          (await signedDirect(source, "blocked", comment(65, 356, "@unc b implement owner")))
            .status,
        ).toBe(200);
        await processPending();
        const task = await assertCreated(binding);
        expect(task.autoStartRequestedAt).not.toBeNull();
        const [runtime] = await first.query<{ adapters: string }>(
          "select available_adapters::text adapters from runtimes where id=$1",
          [task.runtimeId],
        );
        await first.query("update runtimes set available_adapters='[]' where id=$1", [
          task.runtimeId,
        ]);
        const close = await import("@/server/engine/close-transition");
        const { registerRootFinalCheck } = await import("@/server/task-state/card-cursor-intents");
        const claim = close.claimTaskCloseTransition;
        let late = false;
        const spy = vi
          .spyOn(close, "claimTaskCloseTransition")
          .mockImplementationOnce(async (db, id, input) => {
            if (mode === "revoke" || mode === "replace") await access(second, "a", 0, false);
            if (mode === "replace")
              await second.query(
                "update tasks set auto_start_requested_at=auto_start_requested_at+interval '1 minute' where id=$1",
                [id],
              );
            if (mode === "diagnosis")
              await second.query("update runtimes set available_adapters=$1 where id=$2", [
                must(runtime, "runtime").adapters,
                task.runtimeId,
              ]);
            if (mode === "busy") {
              await second.query("begin");
              await second.query("select id from project_git_remotes where id='ra' for update");
            }
            return claim(db, id, {
              ...input,
              beforeTaskLock: async (tx) => {
                await input.beforeTaskLock?.(tx);
                if (mode === "late")
                  registerRootFinalCheck(tx, async (writer) => {
                    const [state] = await writer
                      .select()
                      .from(taskStates)
                      .where(eq(taskStates.taskId, id));
                    expect(state?.phase).toBe("closed");
                    await access(second, "c", 0, false);
                    late = true;
                  });
              },
            });
          });
        const effects = await first.db.$count(taskEffects);
        try {
          expect(await startRoutedTask(first.db, task.id)).toBe(
            mode === "control" ? "failed" : mode === "busy" ? "waiting" : "skipped",
          );
          expect(spy).toHaveBeenCalledOnce();
        } finally {
          spy.mockRestore();
          if (mode === "busy") await second.query("rollback");
        }
        expect(late).toBe(mode === "late");
        const [live] = await first.db.select().from(tasks).where(eq(tasks.id, task.id));
        const [state] = await first.db
          .select()
          .from(taskStates)
          .where(eq(taskStates.taskId, task.id));
        expect(state?.phase).toBe(mode === "control" ? "closed" : "setup");
        expect(live?.autoStartRequestedAt === null).toBe(
          ["control", "revoke", "late"].includes(mode),
        );
        if (mode !== "control") expect(await first.db.$count(taskEffects)).toBe(effects);
      },
    );
    it.each(["launch", "armed", "marked", "regranted"] as const)(
      "hosted routed spawn: %s",
      async (mode) => {
        signingPermission = true;
        const source = await remote("a", "ra", "shared");
        const dest = await remote("b", "rb", "shared");
        await remote("c", "rc", "unrelated", "github", "101");
        await installApp(["a", "b", "c"]);
        await activate(source);
        const execution = await createTestRuntime(first.db, { accountId });
        const binding = await activate(dest, "comment.created", { runtimeId: execution.runtimeId });
        expect(
          (await signedDirect(source, "routed", comment(65, 356, "@unc b implement owner"))).status,
        ).toBe(200);
        await processPending();
        const task = await assertCreated(binding);
        expect(task.autoStartRequestedAt).not.toBeNull();
        await disconnectRuntime();
        launches = [];
        await reconnect(execution);
        const keeper = await env.session("sibling");
        await keeper.query("begin");
        try {
          expect(
            await keeper.query(
              "select project_id from account_integration_projects where project_id='c' for update",
            ),
          ).toHaveLength(1);
          operations.length = 0;
          expect(
            await deferredPostCommitWork.run([], () => startRoutedTask(second.db, task.id)),
          ).toBe("started");
          expect(operations.map((o) => o.op.type)).toContain("checkStartBranch");
          const effect = must(
            (
              await first.db
                .select()
                .from(taskEffects)
                .where(eq(taskEffects.effectKind, "runtime_spawn"))
            )[0],
            "armed",
          );
          const revoke = async () => {
            expect(await access(first, "a", 0, false)).toMatchObject({ accessRevision: 1 });
          };
          if (mode === "armed" || mode === "regranted") await revoke();
          if (mode === "regranted")
            expect(await access(first, "a", 1, true)).toMatchObject({ accessRevision: 2 });
          let marked = false;
          await runEffectSweep(second.db, {
            kinds: ["runtime_spawn"],
            effectIds: [effect.id],
            limit: 1,
            afterRuntimeDispatchMarked: async () => {
              marked = true;
              if (mode === "marked") await revoke();
            },
          });
          const [live] = await first.db
            .select()
            .from(taskEffects)
            .where(eq(taskEffects.id, effect.id));
          expect(marked, JSON.stringify([live?.state, live?.lastError])).toBe(
            mode !== "armed" && mode !== "regranted",
          );
          expect(launches).toHaveLength(mode === "launch" ? 1 : 0);
          if (mode === "launch")
            expect(launches).toMatchObject([
              { runtimeId: execution.runtimeId, command: { taskId: task.id, projectSlug: "b" } },
            ]);
        } finally {
          await keeper.query("rollback");
        }
      },
    );

    it.each([6, 50])(
      "commits all %i signed attachments in one transaction after full rollback",
      // Allow for 50 real activation and publication transactions on a shared
      // runner. Bound lock waits separately during the actual intake.
      { timeout: 180_000 },
      async (size) => {
        const ids = Array.from({ length: size }, (_, i) => "proj" + String(i).padStart(2, "0"));
        const rows = [];
        for (const id of ids) rows.push(await remote(id, "r" + id, "shared"));
        await remote("other", "rother", "other", "github", "101");
        await installApp([...ids, "other"]);
        for (const row of rows) await activate(row);
        const measured = instrumentPostgresPool(first.db.$client);
        const payload = comment(40, 100, "@unc implement");
        const run = async (phase: string, id: string, status: number) => {
          measured.start();
          const started = performance.now();
          const response = await signedNative(id, payload);
          const elapsed = performance.now() - started;
          measured.stop();
          const { queries, checkouts } = measured;
          console.info("APP measurement", {
            size,
            phase,
            elapsed,
            statements: queries.length,
            rows: queries.reduce((sum, q) => sum + (q.rowCount ?? 0), 0),
            checkouts: checkouts.length,
          });
          expect(response.status).toBe(status);
          expect(checkouts).toHaveLength(1);
          expect(queries.filter((q) => /^begin/i.test(q.sql))).toHaveLength(1);
          expect(queries.filter((q) => q.sql.includes("SELECT t.idx"))).toHaveLength(
            phase === "duplicate" ? 0 : 1,
          );
          expect(queries.at(-1)?.sql.toLowerCase()).toContain(
            status === 500 ? "rollback" : "commit",
          );
        };
        await first.query("set lock_timeout='2s'");
        const keeper = await env.session("foreign grant");
        await keeper.query("begin");
        try {
          expect(
            await keeper.query(
              "select project_id from account_integration_projects where project_id='other' for update",
            ),
          ).toHaveLength(1);
          await failAfterInboxInsert(
            () => run("rollback", "retry", 500),
            "r" + must(ids.at(-1), "last"),
          );
          expect(await first.query("select id from webhook_deliveries")).toEqual([]);
          expect(await deliveries()).toHaveLength(0);
          expect(await first.query("select * from github_app_installation_reconciles")).toEqual([]);
          await run("retry", "retry", 200);
          expect(await deliveries()).toHaveLength(size);
          expect(await first.query("select status from webhook_deliveries")).toEqual([
            { status: "done" },
          ]);
          expect(
            await first.query("select generation::int from github_app_installation_reconciles"),
          ).toEqual([{ generation: 1 }]);
          await run("duplicate", "retry", 200);
          expect(await deliveries()).toHaveLength(size);
          await run("fresh", "fresh", 200);
          expect(await deliveries()).toHaveLength(2 * size);
        } finally {
          measured.restore();
          await keeper.query("rollback");
        }
      },
    );

    async function splitCredentials(
      event: "comment.created" | "pr.updated" = "comment.created",
      execution?: { runtimeId: string },
    ) {
      const ra = await remote("a", "ra", "shared");
      const rb = await remote("b", "rb", "shared");
      await installApp(["a"]);
      await installPat(rb);
      const a = await activate(ra, event, execution);
      const b = await activate(rb, event, execution);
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

    it("ignores SHA-only history and dedupes live signed tag revisions", async () => {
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
      expect(await facts()).toHaveLength(1);
      expect((await signedNative("first-revision", original, 42, "push")).status).toBe(200);
      const live = must(
        (await facts()).find((f) => f.id !== fact.id),
        "live revision",
      );
      expect(live.payload).toEqual(fact.payload);
      expect(live.payload).toMatchObject({
        providerTime: new Date(1792490400 * 1000).toISOString(),
      });
      expect(await facts()).toHaveLength(2);
      for (const stage of ["pending", "completed"]) {
        if (stage === "completed")
          expect(
            await first.db.transaction((tx) =>
              handoffStagedForgeRepositoryFact(tx, target, live.id, () => Promise.resolve()),
            ),
          ).toBe(true);
        expect((await signedDirect(row, stage, original, "push")).status).toBe(200);
        expect((await facts()).map((f) => f.id).sort()).toEqual([fact.id, live.id].sort());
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
      expect(await facts()).toHaveLength(3);
      const latest = must(
        (await facts()).find((f) => f.id !== fact.id && f.id !== live.id),
        "new revision",
      );
      expect(latest.payload).toMatchObject({
        providerTime: new Date(1792490500 * 1000).toISOString(),
      });
      expect((await signedDirect(row, "new-copy", next, "push")).status).toBe(200);
      expect(await facts()).toHaveLength(3);
    });

    it("tracks direct and native attempts independently on the same App key across an activation change", async () => {
      const row = await remote("a", "ra", "shared");
      await installApp(["a"]);
      const a = await activate(row, "comment.created", await offlineExecution());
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
      const a = await activate(ra, "pr.updated", await offlineExecution());
      const b = await activate(rb, "pr.updated", await offlineExecution());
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
        // A late child wake must not race the account that supersedes it.
        await first.query(
          "update hard_deletion_requests set retry_not_before=null,due_at=to_timestamp(1) where kind='project'",
        );
        const job = createRepositoryRoot(first.db).automation.jobs.deletion;
        expect(
          await job.claim(first.db, {
            limit: 1,
            target: { kind: "project", accountId, projectId: id },
          }),
        ).toEqual([]);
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

    it("candidate settings block claimed direct delivery until settlement", async () => {
      const a = await remote("a", "ra", "alpha");
      await first.query("update project_git_remotes set is_default=true where id='ra'");
      const api = createRepositoryRoot(first.db).router.createCaller(
        browserContext(),
      ).projectRemotes;
      const owner = { accountId, projectId: "a" };
      const payload = direct(a);
      await expect(
        remoteHookDelivery.ingest(first.db, payload, () => Promise.reject(Error("retry"))),
      ).rejects.toThrow("retry");
      await first.db.update(webhookDeliveries).set({
        status: "claimed",
        claimToken: randomUUID(),
        leaseUntil: new Date(Date.now() + 60000),
      });
      const input = { ...owner, remoteId: "ra", version: (await api.get(owner)).version };
      expect((await api.removalPreflight(input)).blockers).toContain(
        "Finish pending repository deliveries before removal.",
      );
      await expect(api.remove(input)).rejects.toThrow(/pending repository deliveries/);
      await first.query("update webhook_deliveries set lease_until=to_timestamp(1)");
      expect(await remoteHookDelivery.ingest(first.db, payload, admit)).toBe("admitted");
      await detachHook("ra");
      const fresh = { ...input, version: (await api.get(owner)).version };
      expect((await api.removalPreflight(fresh)).blockers).toEqual([]);
      expect((await api.remove(fresh)).retirement).toMatchObject({ kind: "settled" });
    });

    it("drops the failed installation receipt blocker only on reconnect", async () => {
      const a = await remote("a", "ra", "shared");
      await installApp(["a"]);
      const github = createFakeGithubApp();
      github.install(42, { login: "org", repos: [{ id: 100, fullName: "org/shared" }] });
      github.setIntercept(({ path }) =>
        path === "/app/installations/42" ? new Response("{}", { status: 503 }) : undefined,
      );
      const response = await handleGithubAppWebhook(
        signed(
          "https://unc.example/api/webhooks/github-app",
          must(FAKE_GITHUB_APP_CREDENTIALS.webhookSecret, "App secret"),
          "failed-inline",
          "installation_repositories",
          { installation: { id: 42 }, action: "added" },
        ),
        {
          db: first.db,
          github: github.deps,
          loadCredentials: () => Promise.resolve(FAKE_GITHUB_APP_CREDENTIALS),
        },
      );
      expect(response.status).toBe(500);
      expect(await blockersFor(a)).toContain(
        "Finish or reconcile pending delivery recovery before removal.",
      );
      github.setIntercept(null);
      await syncInstallation(first.db, {
        installationId: 42,
        trigger: "bind",
        bind: { accountId, userId },
        github: github.deps,
      });
      expect((await receipt("failed-inline")).status).toBe("failed");
      expect(await blockersFor(a)).toEqual([]);
      await removeUnhooked(a);
    });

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
        ).toBe(lane === "direct");
        await first.query(
          "update project_git_remotes set webhook_id=null,webhook_secret_ciphertext=null,webhook_installed_generation=null,webhook_credential_witness=null,webhook_integration_id=null,webhook_registrar_kind=null,webhook_callback_url=null where project_id='b'",
        );
        expect(
          await createRemoteAutomation(first.db)
            .deletion.procedures.project.createCaller(browserContext())
            .deleteForAccount({ accountId, id: "b" }),
        ).toEqual({ status: "deleted" });
        if (lane === "direct") await recover(id);
        else expect((await send()).status).toBe(200);
        const facts = () =>
          first.db.$count(integrationInbox, sql`access_target#>>'{frozen,target,remoteId}'='ra'`);
        expect(await facts()).toBe(1);
        expect((await send()).status).toBe(200);
        expect(await facts()).toBe(1);
        expect((await deliveries()).filter((d) => d.createProjectId === "b")).toEqual([]);
      },
    );
    it("blocks only committed inbox work on the owning attachment", async () => {
      const ra = await remote("a", "ra", "shared");
      const gitlab = await remote("a", "gl", "other", "gitlab", "101");
      await installApp(["a"]);
      await activate(ra);
      await failAfterInboxInsert(async () => {
        expect((await signedNative("owned", comment(31, 300, "@unc implement"))).status).toBe(500);
      });
      expect(await blockersFor(ra)).not.toContain(
        "Finish or reconcile pending forge delivery before removal.",
      );
      expect(await blockersFor(gitlab)).toEqual([]);
      expect((await signedNative("owned", comment(31, 300, "@unc implement"))).status).toBe(200);
      const blockers = await blockersFor(ra);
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
        const { a, b } = await splitCredentials("comment.created", await offlineExecution());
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
      const a = await activate(row, "comment.created", await offlineExecution());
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
        const { a, b } = await splitCredentials(event, await offlineExecution());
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

    it("never replaces or upgrades an admitted Forge grant", async () => {
      const row = await remote("a", "ra", "shared");
      await installApp(["a"]);
      const a = await activate(row);
      const renewal = comment(80, 501, "@unc implement do not upgrade this grant");
      const removed = comment(81, 502, "@unc implement do not replace this source");
      expect((await signedNative("renewal", renewal)).status).toBe(200);
      expect((await signedNative("replacement", removed)).status).toBe(200);
      await first.db
        .update(accountIntegrations)
        .set({ lifecycleRevision: 1, accessRevision: 1 })
        .where(eq(accountIntegrations.id, "installation"));
      expect(await (await signedNative("renewal", renewal)).json()).toEqual({
        status: "duplicate",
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
      expect(await (await signedNative("replacement", removed)).json()).toEqual({
        status: "duplicate",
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
