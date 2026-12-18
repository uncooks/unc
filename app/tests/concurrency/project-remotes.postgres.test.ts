import { defaultAgentBranchName } from "@/lib/branch-name-template";
import { COORDINATOR_WIRE_NAME } from "@/lib/task-status-agent";
import { createStagedForgeMailboxJob } from "@/server/integrations/routing/mailbox";
import { runtimeSpawnAttemptFromEffect } from "@/server/task-state/effects/runtime-spawn";
import {
  deferredPostCommitWork,
  type DeferredPostCommitWork,
  deferredPendingInputTargets,
} from "@/server/task-state/effects/deferred-dispatch";
import { startRoutedTask } from "@/server/engine/routed-task-start";
import { taskActionsContext } from "../helpers/action-envelope";
import { createRemoteAutomation } from "@/server/git/remote-automation";
import { closeRuntimeSession } from "@/server/runtime/signals";
import { CommandAckLostError, CommandNotDispatchedError } from "@/server/runtime/command-errors";
import { installRuntimeReplicaPort } from "@/server/replica/runtime-port";
import { appRouter } from "@/server/trpc/router";
import * as appSync from "@/server/git/github-app/installation-sync";
import { setGitlabHostOpsForTests } from "@/server/git/gitlab-bot/host-ops";
import * as observerInventory from "@/server/git/observer-inventory";
import {
  requireObserverWindow,
  freezeObservers,
  withObserverJournal,
  checkObserverRelease,
} from "@/server/git/observer-journal";
import { runObserverAction } from "@/server/git/observer-scan";
import { RuntimeGitProvider } from "@/server/git/provider";
import { migrateStoppedGit } from "@/server/git/upgrade-convert";
import { verifyUpgradeClearance } from "@/server/git/upgrade-clearance";
import { checkpoint, serializeUpgrade } from "@/server/git/upgrade-checkpoint";
import { startUpgradeVerification, verifyUpgradeConnections } from "@/server/git/upgrade-verify";
import { installUpgradeHold, maintenanceHttp } from "@/server/runtime/maintenance";
import { startScheduler } from "@/server/scheduler/runner";
import * as remoteConnection from "@/server/git/remote-connection";
import {
  projectRepositoryMetadata,
  defaultRepositoryConnections,
} from "@/server/git/project-repository-metadata";
import { projectRouter } from "@/server/trpc/routers/project";
import { playbookRouter } from "@/server/trpc/routers/playbook";
import { createHash, createHmac } from "node:crypto";
import { lockRemoteSettings, removalBlockers } from "@/server/git/remote-settings";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { projectRemotesRouter } from "@/server/trpc/routers/project-remotes";
import { ulid } from "ulid";
import type { JsonObject, JsonValue } from "@/lib/json-value";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { importExecutionRepoOwner } from "@/server/engine/execution-repo-owner-import";
import { flushBackgroundWork } from "@/server/engine/background";
import { requestHardDeletion } from "@/server/engine/hard-deletion";
import { offlineBackfill } from "@/server/git/offline-backfill";
import {
  digest,
  legacyOriginId,
  originalPatAuthority,
  originalWebhookRemote,
} from "@/server/git/legacy-authority";

import { transferSchema, offlineSignedPolicy } from "@/server/git/offline-signed-policy";
import { activateSignedPolicy } from "@/server/git/activate-signed-policy";
import { installSignedPolicyActivationSignal } from "@/server/git/signed-policy-activation-signal";
import { RuntimeReplicaRouter } from "@/server/replica/runtime";
import { ReplicaTransport } from "@/server/replica/transport";
import { replicaTestNetwork } from "../helpers/replica";
import { rotateAppSecrets } from "@/server/app-secrets/rotate";
import { fullGitShaSchema, taskCodeTargetSchema } from "@/server/db/json-types";
import {
  appendAndProjectTaskLifecycle,
  loadTaskLifecycleReplay,
} from "@/server/lifecycle/projector";
import { readCodeTargetRecoveryClosedOwner } from "@/server/engine/code-target-launch";
import {
  insertTaskWithBaselineState,
  insertPendingEffect,
  loadBaselineLifecycleEvent,
  repositoryPreflight,
  seedProjectFixture,
} from "../helpers/postgres-task-state";
import { resolveTargetConnection } from "@/server/git/connection";
import {
  lockRemoteCoverage,
  remoteConnections,
  type RemoteRef,
} from "@/server/git/remote-connection";
import {
  handoffStagedForgeRepositoryFact,
  hasPendingForgeRepositoryFacts,
} from "@/server/integrations/forge/state-facts";
import { cancelStagedForgeRepositoryFactsForDeletion } from "@/server/integrations/forge/staged-repository-facts";
import { FORGE_STAGED_FACT_CONNECTION_KEY } from "@/server/integrations/forge/staged-fact-namespace";
import { createForgeOccurrenceEnricher } from "@/server/integrations/forge/enrich";
import type { ForgeRoutingClientFactory } from "@/server/integrations/forge/client";
import { createPrReconcileJob } from "@/server/scheduler/due-work-jobs";
import { createForgeCiHeadJob } from "@/server/integrations/forge/ci-settle";
import {
  readAuthoritativeCiReadiness,
  readRemoteAuthoritativeCiReadiness,
} from "@/server/integrations/forge/ci-readiness";
import { runTasklessExpiry } from "@/server/scheduler/taskless-expiry";
import { ingestProjectWebhook, type ProjectWebhookIngestInput } from "@/server/git/webhook-ingest";
import {
  connectForgeAutomation,
  connectRemoteForgeAutomation,
  currentForgeConnection,
  getRemoteForgeAutomationStatus,
} from "@/server/integrations/forge/automation";
import { forgeConnectionKey, forgeSeedSystemKey } from "@/server/integrations/forge/contracts";
import { prepareForgeRemoteAuthority } from "@/server/integrations/forge/remote-authority";
import { createForgeRemoteIngress } from "@/server/integrations/forge/remote-ingress";
import { withForgeRemotePublication } from "@/server/integrations/forge/remote-publication";
import { publishLoopRevision } from "@/server/integrations/routing/loop-publication";
import { forgeSeedStorageKey } from "@/server/integrations/routing/seed-state";
import { forgeRepositoryDefaultKey } from "@/server/integrations/routing/forge-defaults";
import { prepareLoopSeed } from "@/server/integrations/routing/metadata-authority";
import { admitFrozenForgeOccurrence } from "@/server/integrations/routing/admission";
import {
  createIntegrationDeliveryJob,
  processIntegrationDelivery,
  processStagedForgeDelivery,
} from "@/server/integrations/routing/processor";
import { ensureRoutingProviders } from "@/server/integrations/routing/providers";
import { getForgeTokenMinter } from "@/server/git/forge-token-minter";
import {
  lockInstallationReconcile,
  recordInstallationReconciled,
} from "@/server/git/github-app/reconcile-pending";
import { handleGithubAppWebhook } from "@/server/git/github-app/app-webhook";
import { createRemoteGithubAppInstallationReceiver } from "@/server/git/github-app/remote-webhook-fanout";
import { assertRemoteCredential, prepareRemoteCredential } from "@/server/git/remote-credentials";
import {
  createGitPat,
  removeGitPat,
  replaceGitPat,
  setGitPatAccess,
} from "@/server/git/pat-lifecycle";
import { consumeGithubAppCutovers } from "@/server/git/github-app/project-cutover";
import { consumeGitlabBotChanges } from "@/server/git/project-webhook-reconcile";
import { createRemoteHookCleanup } from "@/server/git/remote-hook-cleanup";
import {
  expireRemoteHookDeliveries,
  recoverRemoteHookDeliveries,
  remoteHookDelivery,
} from "@/server/git/remote-hook-delivery";
import {
  remoteHookDispatch,
  resolveRemoteHookCleanupWitness,
} from "@/server/git/remote-hook-dispatch";
import {
  armRemoteHookReconcile,
  consumeRemoteHookChanges,
  createRemoteHookCleanupJob,
  createRemoteHookReconcileJob,
} from "@/server/git/remote-hook-jobs";
import { WEBHOOK_EVENTS_VERSION } from "@/server/git/webhook-setup";
import { createRemoteHookRegistration } from "@/server/git/remote-hook-registration";
import {
  receiveRemoteWebhook,
  type RemoteWebhookReceiverDeps,
} from "@/server/git/remote-webhook-receiver";
import type { RemoteHookConsumer } from "@/server/git/remote-hook-contracts";
import { authorityForRuntime, markRuntimeReady } from "@/server/runtime/connection";
import { runtimeLeaseFreshSql } from "@/server/runtime/connection-lease";
import * as runtimeConnections from "@/server/runtime/connection";
import {
  controlPlaneToRuntimeMessageSchema,
  REPOSITORY_BOUND_HOOKS_CAPABILITY,
  RUNTIME_PROTOCOL_VERSION,
  type ProviderOperation,
  type ControlPlaneToRuntimeMessage,
} from "@/server/runtime/protocol";
import { setTestDb } from "@/server/db/client";
import { and, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { gitTokenBinding } from "@/lib/sealed-secret";
import {
  accounts,
  hardDeletionRequests,
  members,
  projectHookCleanups,
  projectHookReconciles,
  projectBranchRules,
  projectWebhookRegistrations,
  agents,
  events,
  pendingAgentInputs,
  spawnCredentialWitnesses,
  taskAgentResumeOwners,
  taskEffects,
  gitPushRequests,
  accountIntegrations,
  accountIntegrationProjects,
  credentialAccounts,
  integrationChangeEvents,
  integrationConnectionDefaults,
  integrationLoopSeedDemands,
  integrationLoopSeedStates,
  integrationInbox,
  integrationInboxDeliveries,
  integrationOutbox,
  integrationReceipts,
  integrationSubjects,
  projectGitRemotes,
  projectLoops,
  projectLoopRevisions,
  projects,
  projectSubscriptions,
  remoteBranchRules,
  accountKeys,
  runtimeSignalReceipts,
  roles,
  runtimes,
  secrets,
  taskInputMailbox,
  tasks,
  users,
  webhookDeliveries,
  workflows,
} from "@/server/db/schema";
import {
  defaultProjectRemote,
  insertProjectRemote,
  readProjectRemote,
  repairProjectRemote,
  retireProjectRemote,
  setDefaultProjectRemote,
} from "@/server/git/project-remotes";
import { readEligibleAccountPats } from "@/server/git/pat-eligibility";
import { verifiedPatCoverage, patSecretTimestamp } from "@/server/git/pat-storage";
import { repositoryCoordinates, repositoryIdentityKey } from "@/server/git/repo-url";
import {
  historicalRepositoryCoordinates,
  readTaskPinnedRepository,
  recordRepositoryObservations,
  recordRepositoryObservationsInTransaction,
} from "@/server/git/repository-conflict";
import { getEnvelopeWithIdentity, putSealedSecret, SECRET_NAMES } from "@/server/kbs/secrets-store";
import { LocalKbsBroker } from "@/server/kbs/key-broker";
import { APP_SECRET_COLUMNS, appSecretColumnRef } from "@/server/app-secrets/columns";
import { decryptAppSecret, encryptAppSecret } from "@/server/app-secrets/aead";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  type PostgresTestEnv,
  type PostgresSession,
} from "../helpers/postgres";
import {
  openTestSecret,
  sealTestSecret,
  seedAccount,
  seedProjectGitToken,
  unverifiedPat,
} from "../helpers/secrets";
import {
  createFakeGithubApp,
  FAKE_GITHUB_APP_CREDENTIALS,
  stubFakeGithubAppEnv,
} from "../helpers/fake-github-app";
import { seedGitlabBot } from "../helpers/fake-gitlab-bot";
import { must } from "../helpers/assert";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { activeAgentsSignal, signalEnvelope } from "../helpers/runtime-signal";
import WebSocket from "../helpers/runtime-test-websocket";
import { socketCheckpoint, startRuntimeWsTestServer } from "../helpers/runtime-ws-server";
import { verifiedRepositoryOwnerSchema } from "@/server/git/verified-repository-owner";
import * as remoteCredentials from "@/server/git/remote-credentials";
import {
  recheckEditorBranchSigningRule,
  SIGNING_SETTLEMENT_ATTEMPTS,
} from "@/server/git/remote-branch-rules";
import { checkSelectedBaseBranch } from "@/server/engine/runtime-pinning";
import { readTaskRepositoryIdentity } from "@/server/git/task-repository";
import { CoverageChangedError } from "@/server/git/coverage-changed-error";
import { GitProviderError } from "@/server/git/errors";
import { signedCommitsBaseMessage } from "@/lib/connection-label";
import { REPOSITORY_NOT_READY } from "@/lib/task-repository-pair";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { commitSetupTaskEdit } from "@/server/task-state/setup-owner-mutation";
import { repositorySetup } from "@/server/trpc/task-repository-read";

const owner = { accountId: "account", projectId: "one" };

function signedRepositoryEvent(
  provider: "github" | "gitlab",
  url: string,
  body: string,
  key: string,
  deliveryId: string,
  event = provider === "github" ? "push" : "Push Hook",
) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const headers =
    provider === "github"
      ? {
          "x-github-event": event,
          "x-github-delivery": deliveryId,
          "x-hub-signature-256": `sha256=${createHmac("sha256", key).update(body).digest("hex")}`,
        }
      : {
          "x-gitlab-event": event,
          "webhook-id": deliveryId,
          "webhook-timestamp": timestamp,
          "webhook-signature": `v1,${createHmac("sha256", Buffer.from(key.slice(6), "base64"))
            .update(`${deliveryId}.${timestamp}.${body}`)
            .digest("base64")}`,
        };
  return new Request(url, { method: "POST", headers: new Headers(Object.entries(headers)), body });
}
const repo = {
  ...owner,
  gitProvider: "github" as const,
  origin: "https://github.com",
  repoUrl: "https://WWW.github.com:443/Team/Repo.git/",
  forgeRepoId: "42",
  defaultBranch: "feature/foo",
  state: "attached" as const,
};
const other = {
  ...repo,
  repoUrl: "https://github.com/team/other",
  forgeRepoId: "43",
  name: " Another ",
};
const gitlabBranchPages = ["/tree/main", "/-/tree/main"];
const invalidUrls = [
  "https:/github.com/team/archive/%2e%2e/repo",
  "https:/github.com/team/repo",
  "https:github.com/team/repo",
  "https:///github.com/team/repo",
  "https:////github.com/team/repo",
  "http:/gitlab.example/team/repo",
  "https://github.com/team/..git",
  "https://github.com/team/...git",
  "https://github.com/team/invalid+name",
  "https://github.com/-team/repo",
  "https://gitlab.example/team/-repo",
  "https://user:private@github.com/org/repo",
  "https://github.com/org/repo?private",
  "https://github.com/org/repo#private",
  "https://github.com/org/repo/tree/main",
  "http://github.com/org/repo",
  "https://github.com:8443/org/repo",
  "https://gitlab.example/team//repo",
  "https://gitlab.example/team/repo/-/tree/main",
];

interface HeldRuleRead {
  op: "branchRules" | "branchPolicyEvidence";
  branch: string;
  answer: (required: boolean | null) => void;
  fail: (error: Error) => void;
}

/**
 * A provider whose rule reads wait for the test to answer them, in the order
 * they are sent. A read is sent only after its caller's reservation commits,
 * so receiving one proves the reservation is in place.
 */
function heldRuleProvider(rejected = false) {
  const arrived: HeldRuleRead[] = [];
  const waiting: ((read: HeldRuleRead) => void)[] = [];
  let sent = 0;
  function hold(op: HeldRuleRead["op"], branch: string) {
    sent += 1;
    return new Promise<boolean | null>((resolve, reject) => {
      const read = { op, branch, answer: resolve, fail: reject };
      const waiter = waiting.shift();
      if (waiter) waiter(read);
      else arrived.push(read);
    });
  }
  return {
    provider: {
      branchRules: async (branch: string) => ({
        requiresSignedCommits: await hold("branchRules", branch),
        ...(rejected ? { credentialRejected: true as const } : {}),
      }),
      branchPolicyEvidence: async (branch: string) => {
        const required = await hold("branchPolicyEvidence", branch);
        return required === null ? null : { requiresSignedCommits: required };
      },
      checkBranch: () => Promise.resolve({ exists: true }),
      pushBranch: () => Promise.reject(new Error("A rule check never creates a branch")),
    },
    /** The next read sent to this provider; fails if `caller` settles first. */
    next(caller?: Promise<object>): Promise<HeldRuleRead> {
      const queued = arrived.shift();
      const read = queued
        ? Promise.resolve(queued)
        : new Promise<HeldRuleRead>((resolve) => {
            waiting.push(resolve);
          });
      if (!caller) return read;
      return Promise.race([
        read,
        caller.then(() => {
          throw new Error("The caller settled before sending its next rule read");
        }),
      ]);
    },
    sent: () => sent,
  };
}

const ruleReadTimeout = () => new GitProviderError("Provider read timed out", 504, "deadline");

describePostgres("project remote storage", () => {
  let env: PostgresTestEnv, first: PostgresSession;
  beforeEach(async () => {
    env = await createPostgresTestEnv({ label: "project_remotes", schema: { kind: "app" } });
    first = await env.session("first");
    const { db } = first;
    await seedAccount(db, { id: owner.accountId, slug: "org" });
    await seedAccount(db, { id: "other", slug: "other" });
    await db
      .insert(projects)
      .values(["one", "two"].map((id) => ({ id, slug: id, accountId: owner.accountId })));
  }, 120000);

  it("execution preflight reports paused launch lineage and unanchored reissue before and after pinning", async () => {
    const { db } = first;
    const fixture = await seedProjectFixture(first);
    const taskId = await insertTaskWithBaselineState(first, fixture, { number: 1 });
    const base = "main";
    await db
      .update(tasks)
      .set({
        deliveryCode: "not_required",
        baseBranch: base,
        codeTarget: taskCodeTargetSchema.parse({
          kind: "trigger_pr_head",
          repository: { repoUrl: repo.repoUrl, provider: "github", forgeRepoId: repo.forgeRepoId },
          branch: "pr-head",
          baseBranch: base,
          initialHeadSha: "1".repeat(40),
        }),
      })
      .where(eq(tasks.id, taskId));
    const { runtimeId } = await createTestRuntime(db, { accountId: fixture.accountId });
    const incarnation = crypto.randomUUID();
    const parkedIncarnation = crypto.randomUUID();
    const agentFields = {
      taskId,
      runtimeId,
      roleId: fixture.roleId,
      source: "runtime",
      state: "unknown",
      agentConfig: { type: "claude", model: "sonnet" },
      worktreePath: "",
      branchName: "work",
      executionGeneration: 1,
    } as const;
    const [agent, parked] = await db
      .insert(agents)
      .values([
        { ...agentFields, wireName: "coordinator", turnIncarnationId: incarnation },
        {
          ...agentFields,
          wireName: "worker",
          turnIncarnationId: parkedIncarnation,
          lastSpawnAt: new Date(),
        },
      ])
      .returning();
    if (!agent || !parked) throw new Error("Missing execution owners");

    const eventId = ulid();
    const commandId = ulid();
    await db.insert(events).values({
      id: eventId,
      taskId,
      eventType: "TaskPlanningStarted",
      source: "user",
      lifecycleSubjectKind: "task",
      lifecycleTaskId: taskId,
      previousLifecycleEventId: await loadBaselineLifecycleEvent(first, taskId),
      dedupeKey: `task-first-start:${commandId}`,
      payload: { type: "TaskPlanningStarted", cycle: 1 },
    });
    const provision = await insertPendingEffect(first, {
      taskId,
      lifecycleEventId: eventId,
      kind: "base_branch_provision",
      target: base,
    });
    const original = await insertPendingEffect(first, {
      taskId,
      lifecycleEventId: eventId,
      kind: "runtime_spawn",
      target: String(agent.id),
      agentId: String(agent.id),
      runtimeId,
      executionGeneration: 1,
    });
    const oldRequest = ulid();
    const recipe = {
      requestId: oldRequest,
      firstStart: true,
      firstStartProvisionEffectId: provision,
    };
    await db
      .update(taskEffects)
      .set({
        state: "dead",
        payload: recipe,
        spawnIncarnationId: incarnation,
      })
      .where(eq(taskEffects.id, original));
    await db.update(taskEffects).set({ state: "succeeded" }).where(eq(taskEffects.id, provision));
    const assignment = ulid();
    await db.insert(pendingAgentInputs).values({
      id: assignment,
      taskId,
      targetAgentId: agent.id,
      kind: "task_assignment",
      notificationId: `first-start-assignment:${taskId}:${commandId}`,
      payload: "Reserved assignment",
    });
    const pausedOwner = ulid();
    const parkedOwner = ulid();
    const resumeFields = {
      taskId,
      runtimeId,
      state: "remembered",
      predecessorExecutionGeneration: 1,
      stopProvenAt: new Date(),
      stopProofId: "test-stop-proof",
    } as const;
    await db.insert(taskAgentResumeOwners).values([
      {
        ...resumeFields,
        id: pausedOwner,
        agentId: agent.id,
        mode: "rearm",
        predecessorSpawnIncarnationId: incarnation,
        acceptedLaunch: recipe,
        demandOrderId: ulid(),
        continueNotificationId: ulid(),
      },
      {
        ...resumeFields,
        id: parkedOwner,
        agentId: parked.id,
        mode: "continue",
        predecessorSpawnIncarnationId: parkedIncarnation,
        demandOrderId: ulid(),
        continueNotificationId: ulid(),
      },
    ]);

    const wake = await insertPendingEffect(first, {
      taskId,
      lifecycleEventId: eventId,
      kind: "runtime_wake",
      target: String(parked.id),
      agentId: String(parked.id),
      runtimeId,
      executionGeneration: 1,
    });
    const root = ulid();
    const wakeCommand = ulid();
    await db
      .update(taskEffects)
      .set({
        state: "succeeded",
        spawnIncarnationId: parkedIncarnation,
        payload: { requestId: wakeCommand, credentialReissueRoot: root },
      })
      .where(eq(taskEffects.id, wake));
    await db.insert(spawnCredentialWitnesses).values({
      commandId: wakeCommand,
      rootCommandId: root,
      effectId: wake,
      taskId,
      agentId: parked.id,
      runtimeId,
      generation: 1,
      incarnation: parkedIncarnation,
      repoExpiries: [],
      reissued: true,
      kind: "wake",
    });

    const blockedPause = {
      reason: "resume_launch",
      owner_id: pausedOwner,
      original_launch_effect_id: original,
      provision_effect_id: provision,
      provision_state: "succeeded",
      assignment_input_id: assignment,
    };
    const checkpoint = async () => {
      const { execution_continuations, execution_blockers } = await repositoryPreflight(first);
      expect(execution_continuations).toBe(1);
      expect(execution_blockers).toEqual([expect.objectContaining(blockedPause)]);
    };
    await checkpoint();
    const attached = await db.transaction((tx) =>
      insertProjectRemote(tx, {
        ...repo,
        accountId: fixture.accountId,
        projectId: fixture.projectId,
      }),
    );
    await db.update(tasks).set({ remoteId: attached.id }).where(eq(tasks.id, taskId));
    await checkpoint();

    // A rearmed attempt has no current command witness yet; historical evidence
    // from a different incarnation cannot stand in for its missing original.
    const nextRoot = ulid();
    await db
      .update(taskEffects)
      .set({
        state: "pending",
        spawnIncarnationId: crypto.randomUUID(),
        payload: { requestId: ulid(), credentialReissueRoot: nextRoot },
      })
      .where(eq(taskEffects.id, wake));
    const preflight = await repositoryPreflight(first);
    expect(preflight.execution_continuations).toBe(2);
    expect(preflight.execution_blockers).toContainEqual(
      expect.objectContaining({
        reason: "credential_reissue",
        owner_id: wake,
        credential_root_id: nextRoot,
        witness_command_id: null,
      }),
    );
    expect(preflight.execution_blockers).toContainEqual(expect.objectContaining(blockedPause));
    expect(
      await db
        .select({ id: pendingAgentInputs.id })
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, taskId)),
    ).toEqual([{ id: assignment }]);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await env.destroy();
  });

  async function seedRemoteAdmin() {
    const id = "remote-admin";
    await first.db
      .insert(users)
      .values({ id, name: "Remote admin", email: "remote-admin@example.test" });
    await first.db.insert(members).values({
      id: "remote-admin-member",
      organizationId: owner.accountId,
      userId: id,
      createdAt: new Date(),
      role: "admin",
    });
    return id;
  }

  function remoteSettingsCaller(session: PostgresSession, userId: string) {
    const now = new Date();
    return projectRemotesRouter.createCaller({
      db: session.db,
      session: {
        session: {
          id: "remote-settings-test",
          userId,
          expiresAt: new Date(now.getTime() + 86_400_000),
          token: "test",
          createdAt: now,
          updatedAt: now,
          activeOrganizationId: owner.accountId,
        },
        user: {
          id: userId,
          name: "Remote admin",
          email: "remote-admin@example.test",
          emailVerified: true,
          image: null,
          createdAt: now,
          updatedAt: now,
        },
      },
    });
  }

  async function metadataFixture(session: PostgresSession) {
    await first.db
      .insert(users)
      .values({ id: "reader", name: "Reader", email: "reader@example.test" });
    await first.db.insert(members).values({
      id: "member",
      userId: "reader",
      organizationId: owner.accountId,
      role: "member",
      createdAt: new Date(),
    });
    const remote = await first.db.transaction((tx) => insertProjectRemote(tx, repo));
    const ctx = { db: session.db, session: { user: { id: "reader" }, session: {} } } as never;
    return {
      remote,
      browser: projectRouter.createCaller(ctx),
      library: playbookRouter.createCaller(ctx),
    };
  }

  it("rechecks playbook eligibility after waiting for last removal", async () => {
    const installer = await env.session("installer");
    const { remote, library } = await metadataFixture(installer);
    await first.db
      .update(projects)
      .set({ repoUrl: repo.repoUrl, defaultBranch: "main", gitProvider: "github" })
      .where(eq(projects.id, owner.projectId));
    const { operation } = await first.db.transaction(async (tx) => {
      await retireProjectRemote(tx, remote, "retiring");
      await retireProjectRemote(tx, remote, "retired");
      const operation = library.install({ projectId: owner.projectId, playbookId: "solo" });
      expect(await env.waitUntilBlocked(installer, { operation })).toContain(first.pid);
      return { operation };
    });
    await expect(operation).rejects.toThrow("needs a repository");
    expect(await first.query("select id from workflows union all select id from roles")).toEqual(
      [],
    );
  });

  it("holds install membership through role writes", async () => {
    const installer = await env.session("installer");
    const revoker = await env.session("revoker");
    const { library } = await metadataFixture(installer);
    await first.query(
      "insert into roles(id,project_id,name,description,system_prompt,agent) values ('role','one','role','','','{}')",
    );
    const { operation, revoke } = await first.db.transaction(async (tx) => {
      await tx.execute(sql`select id from roles for update`);
      const operation = library.install({ projectId: owner.projectId, playbookId: "solo" });
      expect(await env.waitUntilBlocked(installer, { operation })).toContain(first.pid);
      const revoke = revoker.db.delete(members).where(eq(members.id, "member")).execute();
      expect(await env.waitUntilBlocked(revoker, { operation: revoke })).toContain(installer.pid);
      return { operation, revoke };
    });
    await expect(operation).resolves.toEqual({ installed: ["solo"] });
    await revoke;
    await expect(library.listForProject({ projectId: owner.projectId })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("keeps the default and readiness in one snapshot and blocks conflicting identity despite healthy coverage", async () => {
    const reader = await env.session("reader");
    const { browser, remote, library } = await metadataFixture(reader);
    const { db } = first;
    const pat = await seedGithubPat([
      {
        repoUrl: remote.repoUrl,
        repoUrlKey: remote.repoUrlKey,
        forgeRepoId: repo.forgeRepoId,
        verifiedAt: new Date().toISOString(),
      },
    ]);
    await db.insert(accountIntegrationProjects).values({ ...owner, accountIntegrationId: pat.id });
    const get = () => browser.get({ id: owner.projectId });
    async function check(conflict: boolean) {
      const views = [
        await get(),
        ...(await browser.list()),
        ...(await browser.listForAccount({ accountId: owner.accountId })),
      ].filter((v) => v.id === owner.projectId);
      expect(views).toHaveLength(3);
      for (const row of views) {
        expect(row).toMatchObject({
          repoUrl: remote.repoUrl,
          defaultBranch: remote.defaultBranch,
          connection: { kind: "pat", ready: !conflict },
        });
        expect(row.connection?.problems.map((p) => p.code)).toEqual(
          conflict ? ["repository_identity_conflict"] : [],
        );
        if (conflict)
          expect(row.connection?.problems[0]?.message).toMatch(
            /restore the original repository.*reverify/,
          );
        expect(JSON.stringify(row)).not.toMatch(
          /github-token|ciphertext|verifiedSecret|coverageFence|sshReady|webhookSecret|repositoryConflictRevision|add a .*token/i,
        );
      }
    }
    await check(false);
    const sibling = await db.transaction((tx) =>
      insertProjectRemote(tx, { ...other, defaultBranch: "trunk" }),
    );
    await db.transaction((tx) => setDefaultProjectRemote(tx, sibling));
    expect(await get()).toMatchObject({
      repoUrl: sibling.repoUrl,
      defaultBranch: "trunk",
      connection: { ready: false },
    });
    expect((await browser.list()).find((row) => row.id === owner.projectId)).toMatchObject({
      repoUrl: sibling.repoUrl,
      connection: { ready: false },
    });
    await db.transaction((tx) => setDefaultProjectRemote(tx, remote));
    await recordRepositoryObservations(db, owner.accountId, [
      { gitProvider: "github", repoUrl: remote.repoUrl, repoId: "99" },
    ]);
    await check(true);
    const meta = await projectRepositoryMetadata(db, [owner.projectId], "remote-only");
    expect((await defaultRepositoryConnections(db, meta)).get(owner.projectId)).toMatchObject({
      ready: false,
      sshReady: false,
    });
    expect(
      (await library.listForProject({ projectId: owner.projectId })).some((p) => p.id === "solo"),
    ).toBe(true);
    await db
      .update(projectGitRemotes)
      .set({ repositoryConflictRevision: null })
      .where(eq(projectGitRemotes.id, remote.id));
    await check(false);

    const resolve = remoteConnection.remoteConnections;
    const spy = vi
      .spyOn(remoteConnection, "remoteConnections")
      .mockImplementationOnce(async (...args) => {
        await db.transaction(async (tx) => {
          await tx
            .update(projectGitRemotes)
            .set({ defaultBranch: "next" })
            .where(eq(projectGitRemotes.id, remote.id));
          await tx.insert(remoteBranchRules).values({
            projectId: owner.projectId,
            remoteId: remote.id,
            forgeRepoId: repo.forgeRepoId,
            branch: "next",
            requiresSignedCommits: true,
            checkedAt: new Date(),
          });
        });
        return resolve(...args);
      });
    try {
      expect(await get()).toMatchObject({
        defaultBranch: remote.defaultBranch,
        connection: { ready: true },
      });
      expect(await get()).toMatchObject({ defaultBranch: "next", connection: { ready: false } });
    } finally {
      spy.mockRestore();
    }
  });

  it("latches exact authenticated observations without grants and preserves frozen identity", async () => {
    const { db } = first;
    await db.insert(projects).values({ accountId: "other", id: "foreign", slug: "foreign" });
    const [remote, siblingProject, foreign, gitlab, legacyGitlab] = await db.transaction(
      async (tx) => [
        await insertProjectRemote(tx, repo),
        await insertProjectRemote(tx, { ...repo, projectId: "two" }),
        await insertProjectRemote(tx, { ...repo, accountId: "other", projectId: "foreign" }),
        await insertProjectRemote(tx, {
          ...owner,
          gitProvider: "gitlab",
          repoUrl: "https://forge.example:8443/Team/gitlab",
          origin: "https://forge.example:8443",
          forgeRepoId: "40",
          defaultBranch: "main",
          state: "attached",
          name: "gitlab",
        }),
        await insertProjectRemote(tx, {
          ...owner,
          ...repositoryCoordinates("http://forge.example:80/Team/legacy"),
          forgeRepoId: "41",
          defaultBranch: "main",
          state: "attached",
          name: "legacy",
        }),
      ],
    );
    await db.insert(users).values({ id: "owner", name: "Owner", email: "owner@example.test" });
    await first.query(
      "INSERT INTO tasks(id,project_id,slug,number,title,content,execution_policy,created_by) VALUES ('task','one','work',1,'Work','','{}','owner')",
    );
    await db.update(tasks).set({ remoteId: remote.id }).where(eq(tasks.id, "task"));
    const target = { ...owner, taskId: "task" };
    const frozen = { gitProvider: "github" as const, repoUrl: repo.repoUrl, repoId: "42" };
    const observation = { ...frozen, repoUrl: "https://github.com/team/repo" };
    const replacement = { ...observation, repoId: "99" };
    const pin = await readTaskPinnedRepository(db, target);
    expect(await readTaskPinnedRepository(db, { ...target, accountId: "other" })).toBeNull();
    expect(historicalRepositoryCoordinates(pin, frozen, observation)).toMatchObject({
      gitProvider: "github",
      repoId: "42",
      repoUrl: "https://github.com/team/repo",
    });
    expect(historicalRepositoryCoordinates(pin, frozen, null)).toBeNull();
    expect(historicalRepositoryCoordinates(pin, frozen, replacement)).toBeNull();
    expect(
      historicalRepositoryCoordinates(pin, { ...frozen, repoUrl: other.repoUrl }, observation),
    ).toBeNull();

    expect(
      await recordRepositoryObservations(db, owner.accountId, [
        observation,
        { ...replacement, repoUrl: "http://github.com/team/repo" },
        { ...replacement, repoId: "bad" },
        { gitProvider: "gitlab", repoUrl: "https://forge.example:8443/team/gitlab", repoId: "99" },
        { gitProvider: "gitlab", repoUrl: "https://forge.example/Team/gitlab", repoId: "99" },
        { gitProvider: "gitlab", repoUrl: "https://forge.example/Team/legacy", repoId: "99" },
      ]),
    ).toBe(0);
    expect(await readProjectRemote(db, { ...owner, id: gitlab.id })).toEqual(gitlab);

    const second = await env.session("second");
    await db.transaction(async (tx) => {
      expect(await readTaskPinnedRepository(tx, target, { lock: "share" })).toEqual(pin);
      await expect(
        second.db.transaction((writer) =>
          recordRepositoryObservationsInTransaction(
            writer,
            owner.accountId,
            [replacement],
            undefined,
            { noWait: true },
          ),
        ),
      ).rejects.toMatchObject({ cause: { code: "55P03" } });
    });
    expect(await recordRepositoryObservations(db, owner.accountId, [replacement])).toBe(2);
    const marked = await readTaskPinnedRepository(second.db, target);
    expect(marked?.repositoryConflictRevision).toEqual(expect.any(String));
    expect(marked).toEqual({
      ...pin,
      repositoryConflictRevision: marked?.repositoryConflictRevision,
    });
    expect(historicalRepositoryCoordinates(marked, frozen, observation)).toBeNull();
    expect(
      (await readProjectRemote(db, { ...owner, projectId: "two", id: siblingProject.id }))
        ?.repositoryConflictRevision,
    ).toEqual(expect.any(String));
    expect(
      await readProjectRemote(db, { accountId: "other", projectId: "foreign", id: foreign.id }),
    ).toEqual(foreign);
    expect(await recordRepositoryObservations(db, owner.accountId, [observation])).toBe(0);
    expect(await readTaskPinnedRepository(db, target)).toEqual(marked);
    expect(await recordRepositoryObservations(db, owner.accountId, [replacement])).toBe(2);
    expect((await readTaskPinnedRepository(db, target))?.repositoryConflictRevision).not.toBe(
      marked?.repositoryConflictRevision,
    );
    expect(
      await recordRepositoryObservations(db, owner.accountId, [
        {
          gitProvider: "gitlab",
          repoUrl: "https://forge.example:8443/Team/gitlab.git/",
          repoId: "99",
        },
        {
          gitProvider: "gitlab",
          repoUrl: "https://forge.example:80/Team/legacy",
          repoId: "99",
        },
      ]),
    ).toBe(2);
    const markedLegacy = await readProjectRemote(db, { ...owner, id: legacyGitlab.id });
    expect(markedLegacy?.repoUrl).toBe("http://forge.example:80/Team/legacy");
    expect(markedLegacy?.repositoryConflictRevision).toEqual(expect.any(String));
  });

  it("releases abandoned history after actual worktree cleanup without a user cleanup command", async () => {
    const fixture = await seedProjectFixture(first);
    const { db } = first;
    const remote = await db.transaction((tx) => insertProjectRemote(tx, { ...repo, ...fixture }));
    const taskId = await insertTaskWithBaselineState(first, fixture, { number: 1 });
    await first.query("update tasks set remote_id=$2 where id=$1", [taskId, remote.id]);
    await first.query(
      "update task_states set phase='closed', outcome='abandoned',closure_cause='user',finished_at=now() where task_id=$1",
      [taskId],
    );
    await db.insert(agents).values({
      taskId,
      roleId: fixture.roleId,
      state: "unknown",
      agentConfig: { type: "claude", model: "sonnet" },
      worktreePath: "/worktree",
      branchName: "local",
      wireName: "worker",
      executionProjectId: fixture.projectId,
      executionRepo: {
        kind: "git",
        projectId: fixture.projectId,
        repoUrl: remote.repoUrl,
        gitProvider: "github",
        defaultBranch: "trunk",
        readOnly: false,
      },
    });
    const blockers = () =>
      db.transaction(async (tx) => {
        await lockRemoteCoverage(tx, fixture.accountId);
        return removalBlockers(tx, await lockRemoteSettings(tx, fixture), remote);
      });
    expect(await blockers()).toContainEqual(expect.stringMatching(/workspace cleanup/));
    await db.update(agents).set({ worktreePath: "", pid: null }).where(eq(agents.taskId, taskId));
    expect(await blockers()).toEqual([]);
  });

  it("blocks only matching linked work, pending effects, hook ownership and suspended Forge", async () => {
    const { db } = first;
    const a = await db.transaction((tx) => insertProjectRemote(tx, repo));
    const b = await db.transaction((tx) => insertProjectRemote(tx, other));
    const check = (id: string) =>
      db.transaction(async (tx) => {
        await lockRemoteCoverage(tx, owner.accountId);
        const settings = await lockRemoteSettings(tx, owner);
        const row = settings.rows.find((r) => r.id === id);
        if (!row) throw new Error("Missing test remote");
        return removalBlockers(tx, settings, row);
      });
    const fixture = await seedProjectFixture(first);
    const taskId = await insertTaskWithBaselineState(first, fixture, { number: 1 });
    await db.insert(agents).values({
      taskId,
      roleId: fixture.roleId,
      state: "idle",
      agentConfig: { type: "claude", model: "sonnet" },
      worktreePath: "",
      branchName: "local",
      wireName: "reader",
      executionProjectId: owner.projectId,
      executionRepo: {
        kind: "git",
        projectId: owner.projectId,
        repoUrl: a.repoUrl,
        gitProvider: "github",
        defaultBranch: "trunk",
        readOnly: true,
      },
    });
    expect(await check(a.id)).toContainEqual(expect.stringMatching(/linked/));
    expect(await check(b.id)).toEqual([]);
    // A linked workspace retains its immutable owner even across a rename.
    await first.query(
      "update agents set execution_repo=execution_repo || $1::jsonb where task_id=$2",
      [
        JSON.stringify({
          repoUrl: b.repoUrl,
          effectiveRepoUrl: b.repoUrl,
          verifiedOwner: { provider: "github", forgeOrigin: a.origin, repositoryId: a.forgeRepoId },
        }),
        taskId,
      ],
    );
    expect(await check(a.id)).toContainEqual(expect.stringMatching(/linked/));
    expect(await check(b.id)).toEqual([]);
    await insertPendingEffect(first, {
      taskId,
      lifecycleEventId: await loadBaselineLifecycleEvent(first, taskId),
      kind: "runtime_wake",
      target: "reader",
    });
    expect(await check(a.id)).toContainEqual(expect.stringMatching(/pending task/));
    await first.query(
      "update project_git_remotes set webhook_id='99', forge_automation='{}' where id=$1",
      [b.id],
    );
    expect(await check(b.id)).toEqual([
      expect.stringMatching(/Disconnect Forge/),
      expect.stringMatching(/webhook/),
    ]);
    await first.query(
      "update project_git_remotes set webhook_id=null, forge_automation=null where id=$1",
      [b.id],
    );
    await first.query(
      "insert into project_hook_reconciles(project_id,due_at) values ('one',now())",
    );
    expect(await check(b.id)).toEqual([expect.stringMatching(/hook reconcile/)]);
  });
  it("drains both ends of a frozen route without blocking its unrelated sibling", async () => {
    const { db } = first;
    const a = await db.transaction((tx) => insertProjectRemote(tx, repo));
    const b = await db.transaction((tx) => insertProjectRemote(tx, { ...repo, projectId: "two" }));
    const c = await db.transaction((tx) => insertProjectRemote(tx, { ...other, projectId: "two" }));
    const anchor = (r: typeof a) => ({ projectId: r.projectId, remoteId: r.id });
    const routing = {
      destinations: [a, b].map((r) => ({ anchor: anchor(r) })),
      createProjectId: b.projectId,
      owner: null,
    };
    const userId = await seedRemoteAdmin();
    const admin = remoteSettingsCaller(first, userId);
    const input = async (r: typeof a) => {
      const ref = { accountId: r.accountId, projectId: r.projectId };
      return { ...ref, remoteId: r.id, version: (await admin.get(ref)).version };
    };
    // A suspended activation must disconnect even with no credential to use.
    await db
      .update(projectGitRemotes)
      .set({
        forgeAutomation: {
          runtimeId: null,
          implementWorkflowId: "implement",
          converseWorkflowId: "converse",
          runAsUserId: userId,
          provider: "github",
          connectionKey: "github_app:witness",
          host: "github.com",
          repositoryId: "42",
        },
      })
      .where(eq(projectGitRemotes.id, b.id));

    expect((await admin.removalPreflight(await input(b))).blockers).toContainEqual(
      expect.stringMatching(/Disconnect Forge/),
    );
    const connected = await admin.forgeAutomation({ ...anchor(b), accountId: b.accountId });
    const disconnected = await admin.disconnectForgeAutomation({
      ...anchor(b),
      accountId: b.accountId,
      expectedEpoch: connected.status.epoch,
    });
    expect(disconnected.epoch).not.toBe(connected.status.epoch);
    expect(await readProjectRemote(db, b)).toMatchObject({ forgeAutomation: null });
    const removeB = await input(b);

    const removeC = await input(c);
    const remover = await env.session("removal across handoff");
    const removeAcrossHandoff = remoteSettingsCaller(remover, userId);
    const denied = await db.transaction(async (tx) => {
      await lockRemoteCoverage(tx, a.accountId);
      const inserted = await tx.execute<{
        id: string;
      }>(sql`insert into integration_inbox(account_id,provider,connection_key,occurrence_id,payload_hash,
        event_class,event_type,actor,envelope,payload,access_target,received_at)
        values (${a.accountId},'github','github_app:witness','attempt',repeat('a',64),'fresh','github.pr.updated','{}','{}','{}',
          ${JSON.stringify({ kind: "github_repository", frozen: { authority: { anchor: anchor(a) }, routing } })}::jsonb,date_trunc('milliseconds', now())) returning id`);
      const id = must(inserted.rows[0], "frozen route inbox was not inserted").id;
      await tx.execute(sql`insert into integration_inbox_deliveries(account_id,inbox_id,create_project_id,destination_project_id)
        values (${a.accountId},${id},${b.projectId},${b.projectId})`);
      const removal = removeAcrossHandoff.remove(removeB);
      const outcome = Promise.allSettled([removal]);
      expect(await env.waitUntilBlocked(remover, { operation: removal })).toContain(first.pid);
      return { outcome };
    });
    const [postHandoff] = await denied.outcome;
    if (postHandoff.status !== "rejected") throw new Error("Removal bypassed the handoff");
    expect(postHandoff.reason).toMatchObject({ code: "PRECONDITION_FAILED" });
    if (!(postHandoff.reason instanceof Error)) throw new Error("Missing removal error");
    expect(postHandoff.reason.message).toMatch(/forge delivery/);
    expect(await readProjectRemote(db, b)).toMatchObject({ state: "attached" });
    expect((await admin.removalPreflight(await input(a))).blockers).toEqual([
      expect.stringMatching(/forge delivery/),
    ]);
    const outstanding = await db.select().from(integrationInboxDeliveries);
    expect(outstanding).toHaveLength(1);
    expect((await admin.remove(removeC)).retirement).toMatchObject({ kind: "settled" });
    expect(await readProjectRemote(db, c)).toMatchObject({ state: "retired" });
    expect(await db.select().from(integrationInboxDeliveries)).toEqual(outstanding);
    await db.transaction(async (tx) => {
      await lockRemoteCoverage(tx, owner.accountId);
      await tx
        .update(integrationInboxDeliveries)
        .set({ status: "settled", decision: "ignored" })
        .where(eq(integrationInboxDeliveries.id, must(outstanding[0], "frozen delivery").id));
    });
    expect((await admin.remove(await input(b))).retirement).toMatchObject({ kind: "settled" });
    expect(await readProjectRemote(db, b)).toMatchObject({ state: "retired" });
  });

  async function observationFixture(provider: "github" | "gitlab", rawFixture = false) {
    const { db } = first;
    const isGitlab = provider === "gitlab";
    const signingKey = isGitlab ? `whsec_${Buffer.alloc(32, 7).toString("base64")}` : "hook-value";
    const { manifest, proof } = await populated(
      null,
      isGitlab
        ? {
            origin: "https://gitlab.example",
            hookSecret: signingKey,
            membershipExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
          }
        : undefined,
    );
    await db
      .update(projects)
      .set({ forgeAutomation: null, webhookCutoverIntegrationId: null })
      .where(eq(projects.id, owner.projectId));
    const { baseline } = await offlineBackfill(db, manifest, dry);
    await offlineBackfill(db, manifest, { mode: "apply", baseline, cutoverReady: true });
    await offlineBackfill(db, manifest, { mode: "verify", baseline });
    const remote = must(await originalWebhookRemote(db, owner), "installed original hook");
    expect(remote.forgeAutomation).toBeNull();
    const actorUserId = await seedRemoteAdmin();
    const registrar = must(remote.webhookCredentialWitness, "migrated registrar");
    // The installed secret still authenticates facts when the PAT loses project access.
    await setGitPatAccess(db, {
      accountId: owner.accountId,
      actorUserId,
      integrationId: registrar.integrationId,
      lifecycleRevision: registrar.lifecycleRevision,
      accessRevision: registrar.accessRevision,
      access: { mode: "selected_projects", projectIds: ["two"] },
    });

    const { url } = proof.current.webhook.callback;
    const target = {
      ...owner,
      remoteId: remote.id,
      provider,
      origin: remote.origin,
      repoUrl: remote.repoUrl,
      forgeRepoId: "42",
    };
    const consumer = createForgeRemoteIngress();

    const send = (id: string, event: string, body: JsonValue, key = signingKey) =>
      receiveRemoteWebhook(
        signedRepositoryEvent(provider, url, JSON.stringify(body), key, id, event),
        { kind: "legacy", projectId: owner.projectId },
        {
          db,
          delivery: {
            ingest(db, input, handler) {
              // Exercise an authenticated GitLab receipt persisted without message evidence.
              if (rawFixture) delete input.signedGitlabMessage;
              return remoteHookDelivery.ingest(db, input, handler);
            },
          },
          consumer,
          upgrade: vi.fn().mockResolvedValue(undefined),
        },
      );
    const observedAt = new Date();
    const repoFields: JsonObject = isGitlab
      ? { project: { id: 42, web_url: remote.repoUrl } }
      : { repository: { id: 42, html_url: remote.repoUrl, pushed_at: observedAt.toISOString() } };
    const headSha = "a".repeat(40);
    const push = {
      ...repoFields,
      before: "b".repeat(40),
      after: headSha,
      checkout_sha: headSha,
      event_created_at: observedAt.toISOString(),
    };
    const tag = {
      ...repoFields,
      before: "0".repeat(40),
      after: headSha,
      checkout_sha: headSha,
      ref: "refs/tags/v1",
    };
    const tagEvent = isGitlab ? "Tag Push Hook" : "push";
    return {
      db,
      isGitlab,
      registrar,
      remote,
      actorUserId,
      target,
      send,
      observedAt,
      repoFields,
      headSha,
      push,
      tag,
      tagEvent,
    };
  }

  it("retains raw GitLab tag evidence only through temporary converter preflight and fact expiry", async () => {
    const { db, send, tag, tagEvent, target } = await observationFixture("gitlab", true);
    expect(await (await send("tag", tagEvent, tag)).json()).toEqual({ status: "admitted" });
    const [row] = await db.select().from(integrationInbox);
    const fact = must(row, "raw tag");
    const now = new Date(Date.now() + 25 * 3600000);
    const preflight = () =>
      first.query(readFileSync("scripts/gitlab-tag-replay-preflight.sql", "utf8"));
    for (const stage of ["pending", "handed_off"]) {
      if (stage === "handed_off")
        expect(
          await db.transaction((tx) =>
            handoffStagedForgeRepositoryFact(tx, target, fact.id, () => Promise.resolve()),
          ),
        ).toBe(true);
      expect(await expireRemoteHookDeliveries(db, { now })).toBe(0);
      expect(await db.$count(webhookDeliveries, eq(webhookDeliveries.deliveryId, "tag"))).toBe(1);
      expect(await preflight()).toEqual([]);
    }
    await first.query(
      "update webhook_deliveries set delivery_id='missing' where delivery_id='tag'",
    );
    expect(await preflight()).toEqual([{ id: fact.id, project_id: target.projectId }]);
    await first.query(
      "update webhook_deliveries set delivery_id='tag' where delivery_id='missing'",
    );
    expect((await runTasklessExpiry(db, { tables: ["integration_inbox"], now })).deleted).toBe(1);
    expect(await expireRemoteHookDeliveries(db, { now })).toBe(1);
  });

  it.each(["github", "gitlab"] as const)(
    "isolates signed %s tag, push and CI observations from scalar workers",
    async (provider) => {
      const {
        db,
        isGitlab,
        registrar,
        remote,
        actorUserId,
        target,
        send,
        observedAt,
        repoFields,
        headSha,
        push,
        tag,
        tagEvent,
      } = await observationFixture(provider);
      const invalidKey = isGitlab
        ? `whsec_${Buffer.alloc(32, 8).toString("base64")}`
        : "wrong secret";
      expect((await send("bad-tag", tagEvent, tag, invalidKey)).status).toBe(401);
      expect(await db.$count(integrationInbox)).toBe(0);
      expect(await (await send("tag", tagEvent, tag)).json()).toEqual({ status: "admitted" });
      expect(await (await send("tag", tagEvent, tag)).json()).toEqual({ status: "duplicate" });
      expect(
        await (
          await send("branch", isGitlab ? "Push Hook" : "push", { ...push, ref: "refs/heads/work" })
        ).json(),
      ).toEqual({ status: "admitted" });
      const ciEvent = isGitlab ? "Pipeline Hook" : "check_run";
      const ci: JsonObject = isGitlab
        ? {
            ...repoFields,
            object_attributes: { id: 91, status: "success", ref: "work", sha: headSha },
          }
        : {
            ...repoFields,
            action: "completed",
            check_run: { id: 91, status: "completed", conclusion: "success", head_sha: headSha },
          };
      expect(await (await send("ci", ciEvent, ci)).json()).toEqual({ status: "admitted" });

      const rows = await db.select().from(integrationInbox).orderBy(integrationInbox.eventType);
      expect(rows.map((row) => row.eventType)).toEqual([
        `${provider}.ci.state`,
        `${provider}.push.state`,
        `${provider}.tag.state`,
      ]);
      for (const row of rows)
        expect(row).toMatchObject({
          connectionKey: FORGE_STAGED_FACT_CONNECTION_KEY,
          eventClass: "provider_state_fact",
          accessTarget: {
            frozen: {
              target,
              source: {
                kind: "direct",
                hookId: "17",
                installedGeneration: remote.webhookInstalledGeneration,
              },
              completion: null,
            },
          },
        });
      const [ciFact, pushFact, tagFact] = rows;
      expect(ciFact?.payload).toMatchObject({ kind: "state", ci: { repoId: "42", headSha } });
      expect(pushFact?.payload).toMatchObject({
        kind: "state",
        event: isGitlab ? "Push Hook" : "push",
        cores: [{ kind: "push", payload: { branch: "work" } }],
      });
      const storedTag = must(tagFact, "signed tag fact");
      expect(storedTag.payload).toMatchObject({ kind: "tag", tag: "v1", headSha });

      expect(await db.$count(integrationInboxDeliveries)).toBe(0);
      const claim = { limit: 10, now: new Date() };
      expect(await createIntegrationDeliveryJob(db).claim(db, claim)).toEqual([]);
      expect(await createPrReconcileJob(db).claim(db, claim)).toEqual([]);
      const ciJob = createForgeCiHeadJob(db);
      expect(await ciJob.claim(db, claim)).toEqual([]);
      await ciJob.wakeSweep();
      expect(await first.query("select id from forge_tag_confirmations")).toEqual([]);
      expect(await first.query("select id from pr_reconciles")).toEqual([]);
      expect(await first.query("select id from forge_ci_head_states")).toEqual([]);

      const repository = {
        id: "42",
        host: new URL(remote.origin).host,
        url: remote.repoUrl,
        fullPath: "team/repo",
      };
      const publishedAt = new Date(observedAt.getTime() + 1000).toISOString();
      const resolveTagCommit = vi.fn().mockResolvedValue({ sha: headSha });
      const factory = vi.fn<ForgeRoutingClientFactory>().mockResolvedValue({
        resolveTagCommit,
        getPullRequestTarget: vi.fn(),
        listOpenPullRequestsByHead: vi.fn(),
        getCollaboratorPermission: vi.fn(),
        getMemberAccessLevel: vi.fn(),
      });
      const enrich = createForgeOccurrenceEnricher(factory);
      const release = {
        ...storedTag,
        connectionKey: `pat:${owner.projectId}`,
        eventClass: "fresh" as const,
        eventType: `${provider}.release`,
        envelope: { ...storedTag.envelope, type: `${provider}.release` },
        payload: {
          kind: "release",
          repository,
          tag: "v1",
          title: "",
          body: "",
          action: "published",
          url: null,
          headSha: null,
          branch: null,
          publishedAt,
          providerTime: null,
        },
        accessTarget: {
          kind: `${provider}_repository`,
          frozen: {
            accountId: owner.accountId,
            provider,
            repository,
            config: { via: "pat", projectId: owner.projectId },
            lifecycleRevision: null,
            accessRevision: null,
            secretId: null,
            secretUpdatedAt: null,
          },
        },
      };
      expect(
        await enrich(db, { inbox: release, signal: new AbortController().signal }),
      ).toMatchObject({
        payload: { headSha: null, routingRefusal: "tag_commit_unverified" },
      });
      expect(factory).not.toHaveBeenCalled();
      // A scalar tag with provider time remains usable for release verification.
      const scalarTagId = crypto.randomUUID();
      await db.insert(integrationInbox).values({
        ...storedTag,
        id: scalarTagId,
        payload: {
          ...z.record(z.string(), z.json()).parse(storedTag.payload),
          providerTime: observedAt.toISOString(),
        },
        connectionKey: release.connectionKey,
        eventClass: "fresh",
        eventType: `${provider}.tag`,
        envelope: { ...storedTag.envelope, type: `${provider}.tag` },
        accessTarget: release.accessTarget,
      });
      expect(
        await enrich(db, { inbox: release, signal: new AbortController().signal }),
      ).toMatchObject({
        payload: { headSha },
      });
      expect(resolveTagCommit).toHaveBeenLastCalledWith({ tag: "v1" });
      const { forgeRoutingEvidenceSchema } =
        await import("@/server/integrations/forge/remote-ingress-contracts");
      const authority = {
        mode: "remote",
        accountId: owner.accountId,
        provider,
        repository,
        config: { via: "pat", projectId: owner.projectId },
        anchor: {
          ...owner,
          remoteId: remote.id,
          purpose: "automation",
          kind: "pat",
          repoUrl: remote.repoUrl,
          provider,
          forgeRepoId: repository.id,
          defaultBranch: remote.defaultBranch,
          integrationId: registrar.integrationId,
          lifecycleRevision: registrar.lifecycleRevision,
          accessRevision: registrar.accessRevision,
          installationId: null,
          slot: null,
          patMembershipExpiresAt: null,
          grant: null,
          expiresAt: null,
        },
        activationEpoch: "retained-remote-epoch",
      };
      const frozen = forgeRoutingEvidenceSchema.parse({
        mode: "remote_ingress",
        authority,
        routing: {
          semanticId: "retained-remote-release",
          designation: null,
          destinations: [authority],
          createProjectId: owner.projectId,
          projectRefusal: null,
          ownerRefusal: null,
          owner: null,
          candidates: [],
        },
      });
      // Even with usable scalar evidence, frozen remote occurrences cannot fall back.
      factory.mockClear();
      for (const [eventType, payload] of [
        [release.eventType, release.payload],
        [
          `${provider}.tag`,
          { ...z.record(z.string(), z.json()).parse(storedTag.payload), headSha: null },
        ],
      ] as const) {
        expect(
          await enrich(db, {
            inbox: {
              ...release,
              eventType,
              envelope: { ...release.envelope, type: eventType, ignoredReason: undefined },
              payload,
              accessTarget: { kind: release.accessTarget.kind, frozen },
            },
            signal: new AbortController().signal,
          }),
        ).toMatchObject({ payload: { headSha: null, routingRefusal: "tag_commit_unverified" } });
      }
      expect(factory).not.toHaveBeenCalled();
      expect(await db.$count(integrationInboxDeliveries)).toBe(0);
      await db.delete(integrationInbox).where(eq(integrationInbox.id, scalarTagId));

      await first.query("update integration_inbox set created_at='2000-01-01'");
      const blockers = () =>
        db.transaction(async (tx) => {
          await lockRemoteCoverage(tx, owner.accountId);
          return removalBlockers(tx, await lockRemoteSettings(tx, owner), remote);
        });
      expect(await blockers()).toEqual([expect.stringMatching(/pending repository observations/)]);
      expect((await runTasklessExpiry(db, { tables: ["integration_inbox"] })).deleted).toBe(0);
      const handoff = (fail: boolean) =>
        db.transaction((tx) =>
          handoffStagedForgeRepositoryFact(tx, target, storedTag.id, async ({ frozen }) => {
            expect(frozen.target).toEqual(target);
            if (fail) throw new Error("force handoff rollback");
            await Promise.resolve();
          }),
        );
      const expireTransport = () =>
        expireRemoteHookDeliveries(db, { now: new Date(Date.now() + 25 * 3600000) });
      await expect(handoff(true)).rejects.toThrow("force handoff rollback");
      expect(await handoff(false)).toBe(true);
      expect(await handoff(false)).toBe(false);
      if (!isGitlab)
        expect(await (await send("tag-copy", tagEvent, tag)).json()).toEqual({
          status: "duplicate",
        });
      expect(
        (
          await send("delete", tagEvent, {
            ...tag,
            deleted: true,
            before: headSha,
            after: "0".repeat(40),
            checkout_sha: null,
          })
        ).status,
      ).toBe(200);
      const recreated = isGitlab
        ? tag
        : {
            ...tag,
            repository: {
              id: 42,
              html_url: remote.repoUrl,
              pushed_at: new Date(observedAt.getTime() + 2000).toISOString(),
            },
          };
      const recreate = async () =>
        z.json().parse(await (await send("recreate", tagEvent, recreated)).json());
      expect(await recreate()).toEqual({ status: "admitted" });
      expect(await recreate()).toEqual({ status: "duplicate" });
      await expireTransport();
      expect(await recreate()).toEqual({ status: "duplicate" });
      expect(await db.$count(integrationInbox)).toBe(4);

      const cancel = () =>
        db.transaction((tx) =>
          cancelStagedForgeRepositoryFactsForDeletion(tx, {
            ...target,
            requestId: owner.projectId,
          }),
        );
      await expect(cancel()).rejects.toThrow(/no deletion authority/);
      expect(await db.transaction((tx) => hasPendingForgeRepositoryFacts(tx, target))).toBe(true);
      await requestHardDeletion(db, {
        target: { kind: "project", ...owner },
        actorUserId,
        forceAbandonSlackCanvases: false,
        forceAbandonSlackTokens: false,
      });
      await cancel();
      const settled = await db.select().from(integrationInbox).orderBy(integrationInbox.eventType);
      expect(settled).toHaveLength(4);
      for (const row of settled)
        expect(row.accessTarget.frozen).toMatchObject({
          completion: { kind: row.id === storedTag.id ? "handed_off" : "deletion_cancelled" },
        });
      await cancel();
      expect(await db.select().from(integrationInbox).orderBy(integrationInbox.eventType)).toEqual(
        settled,
      );
      expect(await db.transaction((tx) => hasPendingForgeRepositoryFacts(tx, target))).toBe(false);
      expect((await runTasklessExpiry(db, { tables: ["integration_inbox"] })).deleted).toBe(0);
      expect(
        (
          await runTasklessExpiry(db, {
            tables: ["integration_inbox"],
            now: new Date(Date.now() + 25 * 60 * 60_000),
          })
        ).deleted,
      ).toBe(4);
      await expireTransport();
      expect(await db.$count(webhookDeliveries)).toBe(0);
    },
  );

  it("keeps scratch and scalar grace separate from repository verification", async () => {
    const { db } = first;
    const fixture = await seedProjectFixture(first);
    const id = await insertTaskWithBaselineState(first, fixture, { number: 1 });
    const anchor = new Date(0);
    const now = new Date();
    await first.query("update tasks set delivery_code='not_required' where id=$1", [id]);
    expect(await readRemoteAuthoritativeCiReadiness(db, id, {}, anchor, now)).toBe(true);
    await first.query("update tasks set delivery_code='required' where id=$1", [id]);
    expect(await readAuthoritativeCiReadiness(db, id, {}, anchor, now)).toBe(true);
    expect(await readRemoteAuthoritativeCiReadiness(db, id, {}, anchor, now)).toBe(false);
    const remote = await db.transaction((tx) =>
      insertProjectRemote(tx, {
        ...repo,
        projectId: fixture.projectId,
        accountId: fixture.accountId,
      }),
    );
    await first.query("update tasks set remote_id=$2 where id=$1", [id, remote.id]);
    expect(
      await readRemoteAuthoritativeCiReadiness(
        db,
        id,
        {
          repository: { provider: "github", host: "github.com", forgeRepoId: "43" },
          headSha: "a".repeat(40),
        },
        anchor,
        now,
      ),
    ).toBe(false);
  });

  it("serializes first attachments, default switch and retirement while retaining pinned history", async () => {
    const { db } = first;
    const second = await env.session("second");
    expect(await defaultProjectRemote(db, owner)).toBeNull();
    const [a, b] = await db.transaction(async (tx) => {
      const a = await insertProjectRemote(tx, repo);
      const operation = second.db.transaction((writer) => insertProjectRemote(writer, other));
      expect(await env.waitUntilBlocked(second, { operation })).toContain(first.pid);
      return [a, operation] as const;
    });
    const sibling = await b;
    expect(a).toMatchObject({
      name: "origin",
      repoUrlKey: "github.com/team/repo",
      isDefault: true,
      defaultBranch: "feature/foo",
    });
    expect(sibling).toMatchObject({ name: "another", isDefault: false });
    const elsewhere = await db.transaction((tx) =>
      insertProjectRemote(tx, { ...repo, projectId: "two" }),
    );
    expect(elsewhere.name).toBe("origin");
    expect(await readProjectRemote(db, { ...owner, id: elsewhere.id })).toBeNull();
    await expect(
      db.transaction((tx) => insertProjectRemote(tx, { ...repo, accountId: "other" })),
    ).rejects.toThrow("Project not found");
    await expect(
      db
        .update(projectGitRemotes)
        .set({ accountId: "other" })
        .where(eq(projectGitRemotes.id, a.id)),
    ).rejects.toMatchObject({ cause: { code: "23503" } });
    await db.insert(users).values({ id: "owner", name: "Owner", email: "owner@example.test" });
    await first.query(
      "INSERT INTO tasks(id,project_id,slug,number,title,content,execution_policy,created_by) VALUES ('task','one','work',1,'Work','','{}','owner')",
    );
    await expect(db.update(tasks).set({ remoteId: elsewhere.id })).rejects.toMatchObject({
      cause: { code: "23503" },
    });
    await db.update(tasks).set({ remoteId: a.id });
    for (const duplicate of [
      { ...other, name: "ORIGIN", repoUrl: "https://github.com/team/new", forgeRepoId: "44" },
      { ...repo, name: "new", repoUrl: "https://github.com/team/repo", forgeRepoId: "44" },
      { ...repo, name: "new", repoUrl: "https://github.com/team/new" },
    ])
      await expect(
        db.transaction((tx) => insertProjectRemote(tx, duplicate)),
      ).rejects.toMatchObject({ cause: { code: "23505" } });
    await expect(db.transaction((tx) => retireProjectRemote(tx, a, "retiring"))).rejects.toThrow(
      "Choose another",
    );
    const { retirement } = await db.transaction(async (tx) => {
      await setDefaultProjectRemote(tx, sibling);
      const retirement = second.db.transaction((writer) =>
        retireProjectRemote(writer, a, "retiring"),
      );
      expect(await env.waitUntilBlocked(second, { operation: retirement })).toContain(first.pid);
      return { retirement };
    });
    await retirement;
    expect(await defaultProjectRemote(db, owner)).toMatchObject({ id: sibling.id });
    await expect(
      db.transaction((tx) => insertProjectRemote(tx, { ...repo, name: "origin" })),
    ).rejects.toMatchObject({ cause: { code: "23505" } });
    await db.transaction((tx) => retireProjectRemote(tx, a, "retired"));
    expect(await readProjectRemote(db, a)).toMatchObject({ state: "retired", isDefault: false });
    await expect(
      db.delete(projectGitRemotes).where(eq(projectGitRemotes.id, a.id)),
    ).rejects.toMatchObject({ cause: { code: "23503" } });
    expect(await db.select({ remoteId: tasks.remoteId }).from(tasks)).toEqual([{ remoteId: a.id }]);
    await db.transaction((tx) => retireProjectRemote(tx, sibling, "retiring"));
    expect(await defaultProjectRemote(db, owner)).toBeNull();
    const replacement = await db.transaction((tx) =>
      insertProjectRemote(tx, { ...repo, name: "origin" }),
    );
    expect(replacement.id).not.toBe(a.id);
    await db.delete(projects).where(eq(projects.id, owner.projectId));
    expect(await db.select().from(projectGitRemotes)).toEqual([elsewhere]);
    await db.delete(accounts).where(eq(accounts.id, owner.accountId));
    expect(await db.select().from(projectGitRemotes)).toEqual([]);
  });

  it("keeps origin available for a nested GitLab clone and refuses page evidence", async () => {
    const { db } = first;
    const target = {
      ...repo,
      gitProvider: "gitlab" as const,
      origin: "https://gitlab.example",
      repoUrl: "https://gitlab.example/Team/Sub/App.git/",
    };
    const pages = gitlabBranchPages.map((suffix) => ({
      ...target,
      repoUrl: target.origin + "/Team/Sub/App" + suffix,
    }));
    const invalid = /^Expected a credential-free repository clone URL$/;
    for (const page of pages) {
      await expect(
        db.transaction((tx) =>
          insertProjectRemote(tx, { ...page, state: "quarantined", forgeRepoId: null }),
        ),
      ).rejects.toThrow(invalid);
      await expect(db.transaction((tx) => insertProjectRemote(tx, page))).rejects.toThrow(invalid);
    }
    const expected = {
      name: "origin",
      repoUrl: target.repoUrl,
      repoUrlKey: "gitlab.example/team/sub/app",
      isDefault: true,
    };
    expect(await db.transaction((tx) => insertProjectRemote(tx, target))).toMatchObject(expected);
    const known = await db.transaction((tx) =>
      insertProjectRemote(tx, { ...target, projectId: "two", state: "quarantined" }),
    );
    for (const page of pages) {
      await expect(db.transaction((tx) => repairProjectRemote(tx, known, page))).rejects.toThrow(
        invalid,
      );
    }
    expect(await readProjectRemote(db, known)).toEqual(known);
    await db.transaction((tx) => repairProjectRemote(tx, known, target));
    expect(await defaultProjectRemote(db, known)).toMatchObject({ ...expected, id: known.id });
  });

  it("reserves GitLab path case variants even when quarantine has no forge ID", async () => {
    const { db } = first;
    const target = {
      ...owner,
      gitProvider: "gitlab" as const,
      origin: "https://gitlab.com",
      defaultBranch: "main",
      repoUrl: "https://gitlab.com/GitLab-Org/GitLab.git",
    };
    const row = await db.transaction((tx) =>
      insertProjectRemote(tx, { ...target, state: "quarantined", forgeRepoId: null }),
    );
    expect(row).toMatchObject({
      name: "origin",
      repoUrl: target.repoUrl,
      repoUrlKey: "gitlab.com/gitlab-org/gitlab",
    });
    expect(repositoryIdentityKey(target.repoUrl, "gitlab")).toBe("gitlab.com/GitLab-Org/GitLab");
    await expect(
      db.transaction((tx) =>
        insertProjectRemote(tx, {
          ...target,
          state: "attached",
          name: "replacement",
          repoUrl: target.repoUrl.toLowerCase(),
          forgeRepoId: "278964",
        }),
      ),
    ).rejects.toMatchObject({
      cause: { code: "23505", constraint: "project_git_remotes_url_uidx" },
    });
    expect(await defaultProjectRemote(db, owner)).toBeNull();
    expect(await readProjectRemote(db, row)).toEqual(row);
  });

  it("keeps quarantine reserved, refuses path reuse and repairs only a known identity", async () => {
    const { db } = first;
    const legacy = await db.transaction((tx) =>
      insertProjectRemote(tx, { ...repo, state: "quarantined", forgeRepoId: null }),
    );
    expect(await defaultProjectRemote(db, owner)).toBeNull();
    await expect(db.transaction((tx) => repairProjectRemote(tx, legacy, repo))).rejects.toThrow(
      "identity",
    );
    await expect(db.transaction((tx) => setDefaultProjectRemote(tx, legacy))).rejects.toThrow(
      "not attached",
    );
    await expect(
      db.transaction((tx) => insertProjectRemote(tx, { ...other, name: "origin" })),
    ).rejects.toMatchObject({ cause: { code: "23505" } });
    expect(await db.transaction((tx) => insertProjectRemote(tx, other))).toMatchObject({
      isDefault: true,
      name: "another",
    });
    const known = await db.transaction((tx) =>
      insertProjectRemote(tx, { ...repo, projectId: "two", state: "quarantined" }),
    );
    await expect(db.transaction((tx) => repairProjectRemote(tx, known, other))).rejects.toThrow(
      "identity",
    );
    for (const repoUrl of invalidUrls) {
      for (const state of ["attached", "quarantined"] as const) {
        await expect(
          db.transaction((tx) => insertProjectRemote(tx, { ...repo, state, repoUrl })),
        ).rejects.toThrow(/^Expected a credential-free repository clone URL$/);
      }
      await expect(
        db.transaction((tx) => repairProjectRemote(tx, known, { ...repo, repoUrl })),
      ).rejects.toThrow(/^Expected a credential-free repository clone URL$/);
    }
    for (const mismatch of [
      { ...repo, origin: "https://other.example" },
      { ...repo, gitProvider: "gitlab" as const },
    ]) {
      await expect(db.transaction((tx) => insertProjectRemote(tx, mismatch))).rejects.toThrow(
        "authority mismatch",
      );
      await expect(
        db.transaction((tx) => repairProjectRemote(tx, known, mismatch)),
      ).rejects.toThrow("authority mismatch");
    }
    await db.transaction((tx) => repairProjectRemote(tx, known, repo));
    expect(await defaultProjectRemote(db, known)).toMatchObject({
      id: known.id,
      state: "attached",
    });
    const spec = APP_SECRET_COLUMNS.find((col) => col.table === "project_git_remotes");
    if (!spec) throw new Error("Missing rotation entry");
    const ref = appSecretColumnRef(spec, known.id);
    const old = encryptAppSecret({ ...ref, table: "projects", rowId: known.projectId }, "hook");
    expect(() => decryptAppSecret(ref, old)).toThrow();
    expect(decryptAppSecret(ref, encryptAppSecret(ref, "hook"))).toBe("hook");
  });

  async function seedGithubPat(
    coverage: { repoUrl: string; repoUrlKey: string; forgeRepoId: string; verifiedAt: string }[],
  ) {
    const { db } = first;
    const pat = unverifiedPat(owner.accountId);
    const config = { ...pat.config, provider: repo.gitProvider, origin: repo.origin };
    await db.insert(accountIntegrations).values({ ...pat, config });
    const slot = {
      accountId: owner.accountId,
      scope: "account" as const,
      scopeId: pat.id,
      name: SECRET_NAMES.gitPatToken,
    };
    await putSealedSecret(db, {
      ...slot,
      ...(await sealTestSecret(db, owner.accountId, "github-token")),
    });
    const stored = await getEnvelopeWithIdentity(db, slot);
    if (!stored) throw new Error("Missing GitHub PAT");
    await db
      .update(accountIntegrations)
      .set({
        config: {
          ...config,
          verifiedSecret: { id: stored.secretId, updatedAt: stored.secretUpdatedAt },
        },
        coverage,
      })
      .where(eq(accountIntegrations.id, pat.id));
    return pat;
  }

  it("attaches and repairs GitHub repositories with punctuation without invalidating mixed PAT coverage", async () => {
    const { db } = first;
    const dot = { ...repo, repoUrl: "https://github.com/octo-org/.github" };
    const privateDot = { ...other, repoUrl: "https://github.com/octo-org/.github-private.git" };
    const attached = await db.transaction((tx) => insertProjectRemote(tx, dot));
    const quarantined = await db.transaction((tx) =>
      insertProjectRemote(tx, { ...privateDot, state: "quarantined" }),
    );
    await db.transaction((tx) => repairProjectRemote(tx, quarantined, privateDot));
    expect(attached.repoUrlKey).toBe("github.com/octo-org/.github");
    expect(await readProjectRemote(db, quarantined)).toMatchObject({
      state: "attached",
      repoUrlKey: "github.com/octo-org/.github-private",
    });
    for (const path of [
      "../repo",
      "%2e%2e/repo",
      ".github/tree/main",
      ".github?token=private",
      ".github#private",
    ]) {
      expect(() => repositoryCoordinates("https://github.com/octo-org/" + path)).toThrow();
    }
    const coverage = [
      dot,
      privateDot,
      ...["app", "-repo", "..dots", "_repo", "42", "A_b..c-d", "...", "--", "_"].map(
        (name, index) => ({
          repoUrl: "https://github.com/octo-org/" + name + ".git/",
          forgeRepoId: String(44 + index),
        }),
      ),
    ].map(({ repoUrl, forgeRepoId }) => ({
      repoUrl,
      forgeRepoId,
      repoUrlKey: repositoryCoordinates(repoUrl).repoUrlKey,
      verifiedAt: new Date().toISOString(),
    }));
    const pat = await seedGithubPat(coverage);
    expect(await verifiedPatCoverage(db, owner.accountId, pat.id)).toEqual(coverage);
  });

  it("binds sealed PAT coverage to a single owner, origin and exact persisted generation", async () => {
    const { db } = first;
    const pat = unverifiedPat(owner.accountId);
    await db
      .insert(accountIntegrations)
      .values([
        pat,
        unverifiedPat(owner.accountId),
        { id: "slack", accountId: owner.accountId, provider: "slack", displayName: "Slack" },
      ]);
    await db.insert(accountIntegrationProjects).values({ ...owner, accountIntegrationId: pat.id });
    const slot = {
      accountId: owner.accountId,
      scope: "account" as const,
      scopeId: pat.id,
      name: SECRET_NAMES.gitPatToken,
    };
    const seal = (value: string) =>
      sealTestSecret(db, owner.accountId, value, gitTokenBinding(pat.config.origin));
    const input = { ...slot, ...(await seal("private-value")) };
    for (const invalid of [
      { ...input, scope: "project" as const },
      { ...input, scopeId: "slack" },
      {
        ...input,
        accountId: "other",
        ...(await sealTestSecret(db, "other", "private-value", gitTokenBinding(pat.config.origin))),
      },
      { ...input, ...(await sealTestSecret(db, owner.accountId, "wrong-host")) },
    ]) {
      await expect(putSealedSecret(db, invalid)).rejects.toThrow("Invalid account PAT");
    }
    expect(await getEnvelopeWithIdentity(db, slot)).toBeNull();
    await putSealedSecret(db, input);
    const stored = await getEnvelopeWithIdentity(db, slot);
    if (!stored) throw new Error("Missing secret");
    expect(await openTestSecret(db, owner.accountId, stored.envelope)).toBe("private-value");
    expect(stored.secretUpdatedAt).toMatch(/\.\d{6}Z$/);
    const read = () => verifiedPatCoverage(db, owner.accountId, pat.id);
    expect(await read()).toEqual([]);
    const config = {
      ...pat.config,
      verifiedSecret: { id: stored.secretId, updatedAt: stored.secretUpdatedAt },
    };
    const entry = {
      repoUrl: pat.config.origin + "/Team/Sub/App.git",
      repoUrlKey: "gitlab.example/team/sub/app",
      forgeRepoId: "42",
      verifiedAt: new Date().toISOString(),
    };
    const publish = (coverage: (typeof entry)[]) =>
      db
        .update(accountIntegrations)
        .set({ config, coverage })
        .where(eq(accountIntegrations.id, pat.id));
    const second = {
      ...entry,
      repoUrl: pat.config.origin + "/Team/Sub/Other",
      repoUrlKey: "gitlab.example/team/sub/other",
      forgeRepoId: "43",
    };
    await publish([entry, second]);
    expect(await read()).toEqual([entry, second]);
    for (const suffix of gitlabBranchPages) {
      await publish([
        entry,
        { ...second, repoUrl: second.repoUrl + suffix, repoUrlKey: second.repoUrlKey + suffix },
      ]);
      expect(await read()).toEqual([]);
    }
    await publish([entry]);
    expect(await read()).toEqual([entry]);
    expect(
      await resolveTargetConnection(
        db,
        { ...owner, provider: "gitlab", repoUrl: entry.repoUrl, forgeRepoId: entry.forgeRepoId },
        { hasPat: false },
      ),
    ).toMatchObject({ candidates: [], connection: { ready: false } });
    await db
      .update(accountIntegrations)
      .set({ config: { ...config, verifiedSecret: { ...config.verifiedSecret, id: "different" } } })
      .where(eq(accountIntegrations.id, pat.id));
    expect(await read()).toEqual([]);
    await publish([entry]);
    expect(await verifiedPatCoverage(db, "other", pat.id)).toEqual([]);
    const { envelope } = await seal("private-value");
    await db
      .update(secrets)
      .set({ ciphertext: envelope.enc + "." + envelope.ct })
      .where(eq(secrets.id, stored.secretId));
    expect(await read()).toEqual([entry]);
    for (const coverage of [
      [entry, { ...entry, repoUrl: entry.repoUrl.toLowerCase(), forgeRepoId: "43" }],
      [entry, { ...entry, repoUrl: entry.repoUrl + "2", repoUrlKey: entry.repoUrlKey + ".git2" }],
      [{ ...entry, repoUrlKey: "wrong" }],
      [{ ...entry, repoUrl: "https://elsewhere/team/app", repoUrlKey: "elsewhere/team/app" }],
      ...invalidUrls.map((repoUrl) => [{ ...entry, repoUrl }]),
      ...["?private", "#private"].map((suffix) => [{ ...entry, repoUrl: entry.repoUrl + suffix }]),
      [{ ...entry, repoUrl: "https://user:private@gitlab.example/team/sub/app" }],
    ]) {
      await publish(coverage);
      expect(await read()).toEqual([]);
    }
    expect(repositoryCoordinates(entry.repoUrl)).toMatchObject({ repoUrlKey: entry.repoUrlKey });
    await publish([entry]);
    await putSealedSecret(db, { ...slot, ...(await seal("replacement")) });
    expect(await read()).toEqual([]);
    await db.delete(secrets).where(eq(secrets.id, stored.secretId));
    expect(await read()).toEqual([]);
  });

  const root = {
    repoUrl: "https://github.com/team/repo.git",
    gitProvider: repo.gitProvider,
    origin: repo.origin,
    forgeRepoId: "42",
  };
  const secondRoot = { ...root, repoUrl: other.repoUrl, forgeRepoId: "43" };
  const prSibling = { ...root, repoUrl: "https://github.com/team/sibling", forgeRepoId: "44" };
  const prHead = "feature/shared-work";
  const prBase = "release/shared-base";
  const prNumber = 27;
  const prHeads = new Map([
    [root.forgeRepoId, "a".repeat(40)],
    [prSibling.forgeRepoId, "b".repeat(40)],
  ]);
  const commentAuthor = { id: 78, login: "forge-reviewer", type: "User" };
  const forgeActor = { id: 77, login: "forge-owner", type: "User" };
  const nativeIntegrationId = "legacy-native-app";
  const nativeInstallationId = 99;
  const verifiedAt = new Date().toISOString();
  const empty = { ...owner, projectId: "two", current: null, code: [] };
  const dry = { mode: "preflight" } as const;
  async function populated(
    expiresAt: string | null = null,
    gitlab?: { membershipExpiresAt: string; origin: string; hookSecret?: string },
  ) {
    const target = gitlab
      ? {
          ...root,
          gitProvider: "gitlab" as const,
          origin: gitlab.origin,
          repoUrl: gitlab.origin + "/team/repo.git",
        }
      : root;
    const { db } = first;
    const forgeAutomation = {
      runtimeId: null,
      implementWorkflowId: "implement",
      converseWorkflowId: "converse",
      runAsUserId: "owner",
      provider: target.gitProvider,
      connectionKey: "pat:one",
      host: new URL(target.origin).host,
      repositoryId: "42",
    };
    const ciphertext = encryptAppSecret(
      { table: "projects", column: "webhook_secret_ciphertext", rowId: "one" },
      gitlab?.hookSecret ?? "hook-value",
    );
    await db
      .update(projects)
      .set({
        repoUrl: target.repoUrl,
        gitProvider: target.gitProvider,
        forgeRepoId: "42",
        defaultBranch: "main",
        gitTokenLogin: "member",
        webhookId: "17",
        webhookSecret: ciphertext,
        webhookEventsVersion: 2,
        webhookCutoverIntegrationId: "app",
        forgeAutomation,
      })
      .where(eq(projects.id, "one"));
    await db.insert(projectWebhookRegistrations).values({
      id: "owned",
      projectId: "one",
      repoUrl: target.repoUrl,
      provider: target.gitProvider,
      webhookId: "17",
      state: "retired",
    });
    const source = { scope: "project" as const, scopeId: "one", name: SECRET_NAMES.gitToken };
    await putSealedSecret(db, {
      accountId: owner.accountId,
      ...source,
      ...(await sealTestSecret(db, owner.accountId, "legacy-pat", {
        purpose: "git-token",
        target: gitlab ? target.origin : "https://www.github.com",
        label: "",
      })),
    });
    await db.delete(projectHookReconciles);
    await first.query("update secrets set updated_at='2025-01-01 01:02:03.123456Z'");
    const [stored] = await db
      .select({ secret: secrets, stamp: patSecretTimestamp() })
      .from(secrets);
    if (!stored) throw new Error("Missing token");
    const {
      id,
      kid,
      bindPurpose,
      bindTarget,
      bindLabel,
      ciphertext: sealed,
      last4,
    } = stored.secret;
    const pat = {
      slot: "project/git_token",
      secretId: id,
      updatedAt: stored.stamp,
      sealedDigest: digest([kid, bindPurpose, bindTarget, bindLabel, sealed, last4]),
      owner: { login: "member", email: null },
      expiresAt,
      ...(gitlab && { membershipExpiresAt: gitlab.membershipExpiresAt }),
      tokenRepository: true,
      tokenWrite: true,
      principalPush: true,
    };
    const webhook = {
      callback: { route: "legacy" as const, url: "https://hooks.example/api/webhooks/one" },
      registrar: { kind: "git_pat" as const },
      administersHook: true as const,
    };
    const proof = {
      ...owner,
      current: { ...target, webhookId: "17", webhook, verifiedAt, pat },
      code: [],
    };
    const manifest = { snapshotId: "backup", snapshotAt: verifiedAt, projects: [proof, empty] };
    return { proof, manifest, source, stored, ciphertext, forgeAutomation };
  }

  /** Seed the scalar stack through Connect so retained revisions and subscriptions are real. */
  async function publishLegacyForgeBindings(runtimeId: string) {
    const { db } = first;
    const { proof, source, stored } = await populated();
    const nativeProjectId = empty.projectId;
    const userId = "forge-owner";
    await db
      .update(projects)
      .set({ forgeAutomation: null, webhookCutoverIntegrationId: null })
      .where(eq(projects.id, owner.projectId));
    await db
      .update(projects)
      .set({
        repoUrl: secondRoot.repoUrl,
        gitProvider: secondRoot.gitProvider,
        forgeRepoId: secondRoot.forgeRepoId,
        defaultBranch: "main",
      })
      .where(eq(projects.id, nativeProjectId));
    await db.insert(users).values({ id: userId, name: "Forge owner", email: "owner@example.test" });
    await db.insert(members).values({
      id: "forge-membership",
      organizationId: owner.accountId,
      userId,
      role: "admin",
      createdAt: new Date(),
    });
    await db.insert(credentialAccounts).values({
      id: "linked-forge-owner",
      providerId: "github",
      accountId: String(forgeActor.id),
      userId,
      forgeLogin: forgeActor.login,
    });
    await db.insert(accountIntegrations).values({
      id: nativeIntegrationId,
      accountId: owner.accountId,
      provider: "github_app",
      displayName: "Legacy GitHub App",
      externalId: String(nativeInstallationId),
      // The scalar inbox permission read precedes destination selection and
      // has no project id. Its App must be usable at that account-level seam.
      accessMode: "all_projects",
      config: {
        targetLogin: "team",
        targetType: "Organization",
        repositorySelection: "selected",
        suspendedAt: null,
        boundByUserId: userId,
        coverageSyncedAt: verifiedAt,
        capabilities: {
          checkedAt: verifiedAt,
          events: ["issues", "pull_request"],
          permissions: {
            contents: "write",
            workflows: "write",
            metadata: "read",
            issues: "read",
            pull_requests: "read",
          },
          appPermissions: null,
        },
      },
      coverage: [{ fullName: "team/other", key: "team/other", repoId: secondRoot.forgeRepoId }],
    });
    ensureRoutingProviders();
    const bindings = [];
    for (const [projectId, connectionKey] of [
      [owner.projectId, `pat:${owner.projectId}`],
      [nativeProjectId, `github_app:${nativeIntegrationId}`],
    ] as const) {
      const roleId = `${projectId}-forge-coordinator`;
      const implementWorkflowId = `${projectId}-forge-code`;
      const converseWorkflowId = `${projectId}-forge-converse`;
      await db.insert(roles).values({
        id: roleId,
        projectId,
        name: "Coordinator",
        description: "",
        systemPrompt: "",
        agent: { type: "claude", model: "sonnet" },
      });
      await db.insert(workflows).values([
        { id: implementWorkflowId, name: "Implement", projectId, coordinatorRoleId: roleId },
        {
          id: converseWorkflowId,
          name: "Converse",
          projectId,
          coordinatorRoleId: roleId,
          isCollabWorkflow: true,
        },
      ]);
      const current = must(await currentForgeConnection(db, projectId), "legacy connection");
      expect(current.connectionKey).toBe(connectionKey);
      const choices = {
        projectId,
        connectionKey,
        host: current.host,
        repositoryId: must(current.repositoryId, "legacy repository ID"),
        runtimeId,
        implementWorkflowId,
        converseWorkflowId,
        runAsUserId: userId,
      };
      await expect(connectForgeAutomation(db, choices, userId)).resolves.toEqual({
        configured: true,
      });
      const saved = must(await currentForgeConnection(db, projectId), "published binding");
      bindings.push({
        ...choices,
        provider: current.provider,
        epoch: saved.project.forgeAutomationEpoch,
      });
    }

    const legacy = must(await getEnvelopeWithIdentity(db, source), "original PAT slot");
    const witness = {
      ...owner,
      provider: root.gitProvider,
      repoUrl: root.repoUrl,
      forgeRepoId: root.forgeRepoId,
      secretId: legacy.secretId,
      secretUpdatedAt: legacy.secretUpdatedAt,
    };
    expect(witness.secretUpdatedAt).toBe(new Date(stored.stamp).toISOString());
    expect(proof.current.pat.updatedAt).toBe("2025-01-01T01:02:03.123456Z");

    const priorUrl = root.repoUrl.replace(/\.git$/, "");
    const priorPayload = {
      action: "opened",
      repository: { id: Number(root.forgeRepoId), html_url: priorUrl },
      sender: forgeActor,
      issue: {
        number: 17,
        html_url: `${priorUrl}/issues/17`,
        title: "Discuss migration readiness",
        body: "@unc discuss the readiness checklist",
        user: forgeActor,
        updated_at: verifiedAt,
      },
    };
    const delivery = (deliveryId: string, payload: typeof priorPayload) => {
      const body = JSON.stringify(payload);
      return {
        body,
        deliveryId,
        payload,
        payloadHash: createHash("sha256").update(body).digest("hex"),
      };
    };
    const priorDelivery = delivery("pre-cutover-issue", priorPayload);
    const bareDelivery = delivery("pre-cutover-transport-only", {
      ...priorPayload,
      issue: { ...priorPayload.issue, number: 18, html_url: `${priorUrl}/issues/18` },
    });
    async function settleLegacyIssue(
      repo: ProjectWebhookIngestInput["project"],
      event: ReturnType<typeof delivery>,
      connectionKey: string,
      fence?: NonNullable<ProjectWebhookIngestInput["fence"]>,
    ) {
      expect(
        await ingestProjectWebhook(db, {
          project: repo,
          route: fence ? "app" : "project",
          fence,
          event: "issues",
          payload: event.payload,
          payloadHash: event.payloadHash,
          deliveryId: event.deliveryId,
        }),
      ).toMatchObject({ outcome: "done" });
      const [prior] = await db
        .select({ inbox: integrationInbox, delivery: integrationInboxDeliveries })
        .from(integrationInbox)
        .innerJoin(
          integrationInboxDeliveries,
          eq(integrationInboxDeliveries.inboxId, integrationInbox.id),
        )
        .where(
          and(
            eq(integrationInbox.connectionKey, connectionKey),
            eq(integrationInbox.eventType, "github.issue.updated"),
          ),
        );
      const admitted = must(prior, "admitted scalar issue");
      await processIntegrationDelivery(db, admitted.delivery.id);
      const [settled] = await db
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.id, admitted.delivery.id));
      expect(
        {
          connectionKey,
          createProjectId: settled?.createProjectId,
          status: settled?.status,
          decision: settled?.decision,
          reason: settled?.reason,
          routingTrace: settled?.routingTrace,
        },
        "legacy issue routing through the published binding",
      ).toMatchObject({ status: "settled", decision: "created", reason: null });
      const taskId = must(settled?.taskId, "task created by scalar occurrence");
      const [receipt] = await db
        .select()
        .from(integrationReceipts)
        .where(
          and(
            eq(integrationReceipts.connectionKey, connectionKey),
            eq(integrationReceipts.occurrenceId, admitted.inbox.occurrenceId),
          ),
        );
      expect(receipt).toMatchObject({ taskId, decision: "created" });
      return { ...event, taskId, receipt: must(receipt, "scalar semantic receipt") };
    }

    const prior = await settleLegacyIssue(
      {
        id: owner.projectId,
        accountId: owner.accountId,
        gitProvider: root.gitProvider,
        repoUrl: root.repoUrl,
        forgeRepoId: root.forgeRepoId,
      },
      priorDelivery,
      `pat:${owner.projectId}`,
    );
    const legacyComment = {
      ...priorPayload,
      action: "created",
      comment: {
        id: 1701,
        body: "@unc discuss the migration checklist",
        html_url: `${priorUrl}/issues/17#issuecomment-1701`,
        user: forgeActor,
        updated_at: verifiedAt,
      },
    };
    const originalCommentBody = JSON.stringify(legacyComment);
    expect(
      await ingestProjectWebhook(db, {
        project: {
          id: owner.projectId,
          accountId: owner.accountId,
          gitProvider: root.gitProvider,
          repoUrl: root.repoUrl,
          forgeRepoId: root.forgeRepoId,
        },
        route: "project",
        event: "issue_comment",
        payload: legacyComment,
        payloadHash: createHash("sha256").update(originalCommentBody).digest("hex"),
        deliveryId: "pre-cutover-comment",
      }),
    ).toMatchObject({ outcome: "done" });
    const [commentDelivery] = await db
      .select({
        id: integrationInboxDeliveries.id,
        subjectKey: integrationInbox.subjectKey,
      })
      .from(integrationInboxDeliveries)
      .innerJoin(integrationInbox, eq(integrationInboxDeliveries.inboxId, integrationInbox.id))
      .where(eq(integrationInbox.eventType, "github.comment.created"));
    await processIntegrationDelivery(db, must(commentDelivery, "admitted scalar comment").id);
    const subjectKey = must(commentDelivery?.subjectKey, "legacy comment subject");
    const [commentSlot] = await db
      .select()
      .from(integrationSubjects)
      .where(eq(integrationSubjects.subjectKey, subjectKey));
    expect(commentSlot).toMatchObject({
      connectionKey: `pat:${owner.projectId}`,
      taskId: prior.taskId,
      canonicalDeliveryId: commentDelivery?.id,
      winningRevision: verifiedAt,
    });
    const legacySlot = must(commentSlot, "routed legacy comment subject");

    const nativePayload = {
      ...priorPayload,
      installation: { id: nativeInstallationId },
      repository: { id: Number(secondRoot.forgeRepoId), html_url: secondRoot.repoUrl },
      issue: {
        ...priorPayload.issue,
        html_url: `${secondRoot.repoUrl}/issues/17`,
        body: `@unc ${nativeProjectId} discuss the readiness checklist`,
      },
    };
    const [installation] = await db
      .select({
        integrationId: accountIntegrations.id,
        lifecycleRevision: accountIntegrations.lifecycleRevision,
        accessRevision: accountIntegrations.accessRevision,
      })
      .from(accountIntegrations)
      .where(eq(accountIntegrations.id, nativeIntegrationId));
    const nativePrior = await settleLegacyIssue(
      {
        id: nativeProjectId,
        accountId: owner.accountId,
        gitProvider: secondRoot.gitProvider,
        repoUrl: secondRoot.repoUrl,
        forgeRepoId: secondRoot.forgeRepoId,
        candidateRepoId: secondRoot.forgeRepoId,
      },
      delivery("pre-cutover-app-issue", nativePayload),
      `github_app:${nativeIntegrationId}`,
      must(installation, "original installation authority"),
    );
    // Let the remote adapter evaluate semantic dedupe; no already-done native
    // transport receipt short-circuits the original targets.
    // Both have transport receipts; only the first has a semantic winner.
    await db.insert(webhookDeliveries).values(
      [priorDelivery, bareDelivery].map(({ deliveryId, payloadHash }) => ({
        id: `legacy-transport:${deliveryId}`,
        projectId: owner.projectId,
        scope: "project" as const,
        deliveryId,
        bodySha256: payloadHash,
        event: "issues",
        status: "done" as const,
        completedAt: new Date(),
      })),
    );
    const manifest = {
      snapshotId: "published-forge-backup",
      snapshotAt: verifiedAt,
      projects: [
        proof,
        {
          ...empty,
          current: { ...secondRoot, webhookId: null, verifiedAt, pat: null },
        },
      ],
    };
    const readPublished = () =>
      db
        .select({
          loop: projectLoops,
          revision: projectLoopRevisions,
          subscription: projectSubscriptions,
        })
        .from(projectLoops)
        .innerJoin(
          projectLoopRevisions,
          eq(projectLoopRevisions.id, projectLoops.currentRevisionId),
        )
        .innerJoin(projectSubscriptions, eq(projectSubscriptions.loopId, projectLoops.id))
        .orderBy(projectLoops.id, projectSubscriptions.id);
    return {
      manifest,
      bindings,
      witness,
      patStamp: stored.stamp,
      legacyCallback: proof.current.webhook.callback.url,
      prior,
      nativePrior,
      bareDelivery,
      legacyComment,
      legacySlot,
      readPublished,
    };
  }

  async function verifyAndAdoptForge(
    fixture: Awaited<ReturnType<typeof publishLegacyForgeBindings>>,
  ) {
    const { db } = first;
    const defaults = integrationConnectionDefaults;
    const states = integrationLoopSeedStates;
    for (const { projectId, provider, connectionKey } of fixture.bindings) {
      await db
        .insert(defaults)
        .values({
          accountId: owner.accountId,
          provider,
          connectionKey,
          defaultProjectId: projectId,
        })
        .onConflictDoNothing();
      await db
        .insert(states)
        .values({
          projectId,
          provider,
          connectionKey,
          schemaVersion: 1,
          catalogVersion: 8,
        })
        .onConflictDoNothing();
    }
    const readState = async () => ({
      defaults: await db.select().from(defaults).orderBy(defaults.connectionKey),
      states: await db.select().from(states).orderBy(states.projectId, states.connectionKey),
    });
    const scalar = await readState();
    const scopedDemandCount = () =>
      db.$count(
        integrationLoopSeedDemands,
        sql`${integrationLoopSeedDemands.connectionKey} like '[%"forge-remote-seed-v1"%'`,
      );
    await db.insert(projectBranchRules).values(legacyAffirmative);
    const capture = await offlineSignedPolicy(db, [originalProof], "capture");
    const { baseline } = await offlineBackfill(db, fixture.manifest, dry);
    await offlineBackfill(db, fixture.manifest, { mode: "apply", baseline, cutoverReady: true });
    expect(await readState()).toEqual(scalar);
    expect(await scopedDemandCount()).toBe(0);
    await offlineBackfill(db, fixture.manifest, { mode: "verify", baseline });
    expect(await readState()).toEqual(scalar);
    expect(await scopedDemandCount()).toBe(0);
    const transfer = await offlineSignedPolicy(
      db,
      {
        kind: "legacy",
        capture,
        manifest: fixture.manifest,
        manifestBaseline: baseline,
      },
      "preflight",
    );
    const expected = fixture.bindings.map(
      ({ projectId, provider, connectionKey, repositoryId }) => ({
        scopedDefault: {
          ...forgeRepositoryDefaultKey(
            { accountId: owner.accountId, provider, connectionKey },
            {
              origin: root.origin,
              id: repositoryId,
            },
          ),
          defaultProjectId: projectId,
        },
        scopedState: {
          ...must(
            scalar.states.find(
              (row) => row.projectId === projectId && row.connectionKey === connectionKey,
            ),
            "scalar seed source",
          ),
          connectionKey: forgeSeedStorageKey(
            connectionKey,
            legacyOriginId({ ...owner, projectId }),
          ),
        },
      }),
    );
    const directory = mkdtempSync(join(tmpdir(), "forge-adoption-"));
    try {
      const file = join(directory, "manifest.json");
      writeFileSync(file, JSON.stringify(fixture.manifest), { mode: 0o600 });
      const runCli = promisify(execFile);
      const cli = (hash: string) =>
        runCli(
          process.execPath,
          [
            "--import",
            "tsx",
            "scripts/git-backfill.ts",
            "adopt-forge",
            file,
            hash,
            "--fenced-and-cutover-ready",
          ],
          {
            env: { ...process.env, DATABASE_URL: env.url },
            encoding: "utf8",
            timeout: 150_000,
          },
        );
      const adopt = (hash = baseline) =>
        offlineBackfill(db, fixture.manifest, {
          mode: "adopt-forge",
          baseline: hash,
          cutoverReady: true,
        });
      await expect(adopt("0".repeat(64))).rejects.toThrow(/baseline mismatch/);
      expect(await readState()).toEqual(scalar);

      writeFileSync(file, JSON.stringify({ ...fixture.manifest, snapshotId: "different-backup" }));
      const wrongManifest = cli(baseline);
      await expect(wrongManifest).rejects.toThrow(/baseline mismatch/);
      await expect(wrongManifest).rejects.toHaveProperty("code", 1);
      expect(await readState()).toEqual(scalar);
      writeFileSync(file, JSON.stringify(fixture.manifest));

      await first.query(`CREATE FUNCTION refuse_second_adoption() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.project_id = 'two' AND NEW.connection_key LIKE '[%"forge-remote-seed-v1"%' THEN
            RAISE SQLSTATE 'P0071' USING MESSAGE = 'fixture second project failed';
          END IF;
          RETURN NEW;
        END $$`);
      await first.query(`CREATE TRIGGER refuse_second_adoption BEFORE INSERT ON integration_loop_seed_states
        FOR EACH ROW EXECUTE FUNCTION refuse_second_adoption()`);
      try {
        await expect(adopt()).rejects.toMatchObject({ cause: { code: "P0071" } });
        expect(await readState()).toEqual(scalar);
      } finally {
        await first.query("DROP TRIGGER refuse_second_adoption ON integration_loop_seed_states");
        await first.query("DROP FUNCTION refuse_second_adoption()");
      }

      const [copyA] = expected;
      const { scopedDefault, scopedState } = must(copyA, "first project's adoption");
      await db.insert(defaults).values(scopedDefault);
      await expect(adopt()).rejects.toThrow(/partial Forge adoption/);
      await db.delete(defaults).where(eq(defaults.connectionKey, scopedDefault.connectionKey));

      const demandsBeforeAdoption = await scopedDemandCount();
      const applied = await cli(baseline);
      const adopted = await readState();
      expect(adopted.defaults).toHaveLength(scalar.defaults.length + expected.length);
      expect(adopted.states).toHaveLength(scalar.states.length + expected.length);
      for (const copy of expected) {
        expect(adopted.defaults).toContainEqual(copy.scopedDefault);
        expect(adopted.states).toContainEqual(copy.scopedState);
      }
      for (const row of scalar.defaults) expect(adopted.defaults).toContainEqual(row);
      for (const row of scalar.states) expect(adopted.states).toContainEqual(row);
      expect(await scopedDemandCount()).toBe(demandsBeforeAdoption);

      await db
        .update(states)
        .set({ catalogVersion: scopedState.catalogVersion + 1 })
        .where(eq(states.connectionKey, scopedState.connectionKey));
      await expect(adopt()).rejects.toThrow(/conflicting Forge seed state/);
      await db
        .update(states)
        .set({ catalogVersion: scopedState.catalogVersion })
        .where(eq(states.connectionKey, scopedState.connectionKey));

      await db
        .update(defaults)
        .set({ defaultProjectId: empty.projectId })
        .where(eq(defaults.connectionKey, scopedDefault.connectionKey));
      await expect(adopt()).rejects.toThrow(/conflicting Forge routing default/);
      await db
        .update(defaults)
        .set({ defaultProjectId: scopedDefault.defaultProjectId })
        .where(eq(defaults.connectionKey, scopedDefault.connectionKey));
      const legacyReceipt = fixture.prior.receipt;
      await db
        .update(integrationReceipts)
        .set({ reason: "unrelated inventory change" })
        .where(eq(integrationReceipts.id, legacyReceipt.id));
      await expect(adopt()).rejects.toThrow(/baseline mismatch/);
      await db
        .update(integrationReceipts)
        .set({ reason: legacyReceipt.reason })
        .where(eq(integrationReceipts.id, legacyReceipt.id));
      const repeated = await cli(baseline);
      expect(repeated.stdout).toEqual(applied.stdout);
      expect(await readState()).toEqual(adopted);
      expect(await offlineSignedPolicy(db, transfer, "apply")).toEqual({ verified: 1 });
      expect(await offlineSignedPolicy(db, transfer, "verify")).toEqual({ verified: 1 });
      expect(await readState()).toEqual(adopted);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }

  function pullRequestBody(
    repository: typeof root,
    intent: "implement" | "discuss",
    number = prNumber,
  ) {
    const url = repository.repoUrl.replace(/\.git$/, "");
    const providerRepo = {
      id: Number(repository.forgeRepoId),
      html_url: url,
      full_name: new URL(url).pathname.slice(1),
    };
    return JSON.stringify({
      action: "opened",
      number,
      installation: { id: nativeInstallationId },
      repository: providerRepo,
      sender: forgeActor,
      pull_request: {
        id: 501,
        number,
        html_url: `${url}/pull/${String(number)}`,
        state: "open",
        title: `Repository ${repository.forgeRepoId} PR ${String(number)}`,
        body: `@unc ${intent} the PR head changes`,
        updated_at: verifiedAt,
        user: forgeActor,
        head: {
          ref: prHead,
          sha: must(prHeads.get(repository.forgeRepoId), "fixture head"),
          repo: providerRepo,
        },
        base: { ref: prBase, repo: providerRepo },
      },
    });
  }

  function publishPrHeadRevision(
    ref: RemoteRef,
    product: "code" | "other",
    useFrozenDefault = false,
  ) {
    return first.db.transaction(async (tx) => {
      await lockRemoteCoverage(tx, ref.accountId);
      const frozen = must(await prepareForgeRemoteAuthority(tx, ref), "exact remote authority");
      const selected = must(
        await readProjectRemote(tx, { ...ref, id: ref.remoteId }),
        "attached remote",
      );
      const choices = must(selected.forgeAutomation, "remote automation choices");
      const connectionKey = forgeConnectionKey(frozen.provider, frozen.config);
      const intent = product === "code" ? "implement" : "converse";
      const systemKey = forgeSeedSystemKey(
        frozen.provider,
        connectionKey,
        frozen.repository,
        `command:pr.updated:${intent}`,
      );
      const [loop] = await tx
        .select({ id: projectLoops.id, name: projectLoops.name })
        .from(projectLoops)
        .where(
          and(eq(projectLoops.projectId, ref.projectId), eq(projectLoops.systemKey, systemKey)),
        );
      const selectedLoop = must(loop, "PR seed for the exact remote");
      await prepareLoopSeed(tx, {
        projectId: ref.projectId,
        connection: { accountId: ref.accountId, provider: frozen.provider, connectionKey },
        createdBy: choices.runAsUserId,
        remoteAuthority: frozen,
      });
      return withForgeRemotePublication(tx, frozen, () =>
        publishLoopRevision(
          tx,
          {
            loopId: selectedLoop.id,
            name: selectedLoop.name,
            action: "create",
            runAsUserId: choices.runAsUserId,
            workflowId:
              product === "code" ? choices.implementWorkflowId : choices.converseWorkflowId,
            runtimeId: choices.runtimeId,
            trigger: {
              provider: frozen.provider,
              eventTypes: [`${frozen.provider}.pr.updated`],
              authorityConfig: {
                ...frozen.config,
                repository: { host: frozen.repository.host, id: frozen.repository.id },
              },
              conditions: [{ path: "event.command.intent", op: "eq", value: intent }],
            },
            config: {
              title: "{payload.title}",
              content: "{payload.body}",
              product,
              ...(useFrozenDefault ? {} : { workOn: "trigger_pr_head" }),
            },
          },
          choices.runAsUserId,
        ),
      );
    });
  }

  const liveReplay = {
    status: "settled",
    decision: "ignored",
    reason: "subject_already_routed",
  } as const;

  async function processFreshForge(
    eventType: string,
    settlement?: Pick<
      typeof integrationInboxDeliveries.$inferSelect,
      "status" | "decision" | "reason"
    >,
  ) {
    const { db } = first;
    const pending = await db
      .select({ id: integrationInboxDeliveries.id })
      .from(integrationInboxDeliveries)
      .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
      .where(
        and(
          eq(integrationInbox.eventType, eventType),
          eq(integrationInbox.eventClass, "fresh"),
          eq(integrationInboxDeliveries.status, "pending"),
        ),
      )
      .orderBy(integrationInboxDeliveries.id);
    for (const { id } of pending) {
      await processStagedForgeDelivery(db, id);
      if (settlement) {
        const [settled] = await db
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.id, id));
        expect(settled).toMatchObject(settlement);
      }
    }
    return pending.length;
  }

  async function proveSignedCrossProjectDrain(
    intake: typeof projectGitRemotes.$inferSelect,
    nativeChoices: {
      runAsUserId: string;
      runtimeId: string;
      implementWorkflowId: string;
      converseWorkflowId: string;
    },
    issue: JsonObject,
  ) {
    const { db } = first;
    const receiver = await env.session("signed cross-project handoff");
    const remover = await env.session("settings across signed handoff");
    const destinationOwner = { ...owner, projectId: empty.projectId };
    const [destination, sibling] = await db.transaction(async (tx) => [
      await insertProjectRemote(tx, {
        ...destinationOwner,
        ...prSibling,
        name: "cross-project",
        defaultBranch: "main",
        state: "attached",
      }),
      await insertProjectRemote(tx, {
        ...destinationOwner,
        ...root,
        repoUrl: "https://github.com/team/unrelated",
        forgeRepoId: "46",
        name: "unrelated",
        defaultBranch: "main",
        state: "attached",
      }),
    ]);
    const destinationRef = { ...destinationOwner, remoteId: destination.id };
    const { status } = await getRemoteForgeAutomationStatus(
      db,
      destinationRef,
      nativeChoices.runAsUserId,
    );
    const { epoch } = await connectRemoteForgeAutomation(
      db,
      {
        ...destinationRef,
        runtimeId: nativeChoices.runtimeId,
        implementWorkflowId: nativeChoices.implementWorkflowId,
        converseWorkflowId: nativeChoices.converseWorkflowId,
        runAsUserId: nativeChoices.runAsUserId,
        expectedEpoch: status.epoch,
        expectedAuthorityVersion: must(status.authorityVersion, "destination authority version"),
      },
      nativeChoices.runAsUserId,
    );

    // The installed direct hook has its own real PAT witness. The App remains
    // the automation winner for both attached projects.
    const { integrationId } = await createGitPat(db, {
      accountId: intake.accountId,
      actorUserId: nativeChoices.runAsUserId,
      gitProvider: "github",
      repoUrls: [intake.repoUrl],
      token: await sealTestSecret(
        db,
        intake.accountId,
        "direct-intake-fixture-pat",
        gitTokenBinding(intake.origin),
      ),
      access: { mode: "selected_projects", projectIds: [intake.projectId] },
    });
    const [savedRegistrar] = await db
      .select()
      .from(accountIntegrations)
      .where(eq(accountIntegrations.id, integrationId));
    const registrar = must(savedRegistrar, "installed PAT registrar");
    const slot = must(
      await getEnvelopeWithIdentity(
        db,
        {
          scope: "account",
          scopeId: integrationId,
          name: SECRET_NAMES.gitPatToken,
        },
        { exactTimestamp: true },
      ),
      "installed PAT slot",
    );
    const callback = `https://hooks.example/api/webhooks/${intake.projectId}/${intake.id}`;
    const key = "test-intake-signing-key";
    await db
      .update(projectGitRemotes)
      .set({
        webhookId: "71",
        webhookRegistrarKind: "git_pat",
        webhookIntegrationId: integrationId,
        webhookCredentialWitness: {
          kind: "git_pat",
          integrationId,
          lifecycleRevision: registrar.lifecycleRevision,
          accessRevision: registrar.accessRevision,
          slot: {
            secretId: slot.secretId,
            updatedAt: slot.secretUpdatedAt,
            kid: slot.envelope.kid,
          },
        },

        webhookEventsVersion: WEBHOOK_EVENTS_VERSION,
        webhookInstalledGeneration: crypto.randomUUID(),
        webhookCallbackUrl: callback,
        webhookSecret: encryptAppSecret(
          {
            table: "project_git_remotes",
            column: "webhook_secret_ciphertext",
            rowId: intake.id,
          },
          key,
        ),
      })
      .where(eq(projectGitRemotes.id, intake.id));

    const consumer = createForgeRemoteIngress();
    const entered = barrier();
    const release = barrier();
    let interrupt = true;
    const composed: RemoteHookConsumer = Object.assign(
      async (...args: Parameters<RemoteHookConsumer>) => {
        const outcome = await consumer(...args);
        if (interrupt) throw new Error("fixture admission interruption");
        entered.release();
        await release.wait;
        return outcome;
      },
      { firstBind: consumer.firstBind },
    );
    const deliveryId = "cross-project-signed-drain";
    const body = JSON.stringify({
      action: "opened",
      repository: { id: Number(prSibling.forgeRepoId), html_url: prSibling.repoUrl },
      sender: forgeActor,
      issue: {
        ...issue,
        number: 78,
        html_url: `${prSibling.repoUrl}/issues/78`,
        body: "@unc two discuss routing across projects",
      },
    });
    const receipt = async () =>
      must(
        (
          await db
            .select()
            .from(webhookDeliveries)
            .where(eq(webhookDeliveries.deliveryId, deliveryId))
        )[0],
        "signed intake receipt",
      );
    const readPending = () =>
      db
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.status, "pending"));
    const tasksBefore = await db.$count(tasks);
    const failed = await receiveRemoteWebhook(
      signedRepositoryEvent("github", callback, body, key, deliveryId, "issues"),
      { kind: "remote", projectId: intake.projectId, remoteId: intake.id },
      {
        db: receiver.db,
        delivery: remoteHookDelivery,
        consumer: composed,
        upgrade: () => {
          throw new Error("current event version should not upgrade");
        },
      },
    );
    expect(failed.status).toBe(500);
    const bound = await receipt();
    expect(bound).toMatchObject({
      status: "failed",
      remoteId: intake.id,
      remoteRetry: {
        forgeRouting: { occurrences: [{ routing: { createProjectId: destination.projectId } }] },
      },
    });
    expect(await readPending()).toEqual([]);
    const admin = remoteSettingsCaller(first, nativeChoices.runAsUserId);
    const racingAdmin = remoteSettingsCaller(remover, nativeChoices.runAsUserId);
    const settingsInput = async (remoteId: string) => ({
      ...destinationOwner,
      remoteId,
      version: (await admin.get(destinationOwner)).version,
    });
    await admin.disconnectForgeAutomation({ ...destinationRef, expectedEpoch: epoch });
    const removeB = await settingsInput(destination.id);
    await expect(admin.remove(removeB)).rejects.toThrow(/delivery recovery/);
    const removeC = await settingsInput(sibling.id);
    expect((await admin.remove(removeC)).retirement).toMatchObject({ kind: "settled" });
    expect(await receipt()).toEqual(bound);

    interrupt = false;
    const removeAfterC = await settingsInput(destination.id);
    const recovery = recoverRemoteHookDeliveries(receiver.db, composed, {
      now: must(bound.nextAttemptAt, "persisted recovery time"),
    });
    const recoveryDone = Promise.allSettled([recovery]);
    try {
      await Promise.race([
        entered.wait,
        recovery.then(() => {
          throw new Error("Recovery finished without preparing the inbox handoff");
        }),
      ]);
      const removal = racingAdmin.remove(removeAfterC);
      const removalDone = Promise.allSettled([removal]);
      try {
        expect(await env.waitUntilBlocked(remover, { operation: removal })).toContain(receiver.pid);
      } finally {
        release.release();
        const [result] = await removalDone;
        expect(result.status).toBe("rejected");
        if (result.status !== "rejected" || !(result.reason instanceof Error))
          throw new Error("Missing fenced retirement refusal");
        expect(result.reason.message).toMatch(/forge delivery/);
      }
    } finally {
      release.release();
      await recoveryDone;
    }
    expect(await recovery).toEqual({ retried: 1, failed: 0 });
    expect(await receipt()).toMatchObject({ status: "done", remoteId: intake.id });
    const pending = await readPending();
    expect(pending).toHaveLength(1);
    const attempt = must(pending[0], "recovered staged delivery");
    expect(attempt.createProjectId).toBe(destination.projectId);
    await processStagedForgeDelivery(db, attempt.id);
    expect(
      await db
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.id, attempt.id)),
    ).toMatchObject([{ status: "settled", taskId: null }]);
    expect(await db.$count(tasks)).toBe(tasksBefore);
    expect((await admin.remove(await settingsInput(destination.id))).retirement).toMatchObject({
      kind: "settled",
    });
    expect(await readProjectRemote(db, destination)).toMatchObject({ state: "retired" });
  }

  async function assertSignedRemoteRouting(baseMode: "trigger head" | "frozen default") {
    stubFakeGithubAppEnv(vi.stubEnv);
    const mint = vi
      .spyOn(getForgeTokenMinter(), "mintInstallationToken")
      .mockImplementation((_installationId, options) =>
        Promise.resolve({
          token: "ghs_test_migrated_app",
          expiresAt: new Date(Date.now() + 3600_000),
          permissions: options?.permissions ?? {},
          repositorySelection: "selected",
          repositoryIds: options?.repositoryIds ? [...options.repositoryIds] : null,
        }),
      );
    const { db } = first;
    const { runtimeId, apiKey } = await createTestRuntime(db, owner);
    const runtime = await env.session("legacy Forge owning socket");
    setTestDb(runtime.db);
    const server = await startRuntimeWsTestServer();
    const operations: { repoUrl: string; op: ProviderOperation }[] = [];
    const frozenDefault = "release/original-default";
    const launches: {
      commandId: string;
      command: Extract<ControlPlaneToRuntimeMessage["command"], { type: "SpawnAgent" }>;
    }[] = [];
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws/runtime`);
      await new Promise<void>((resolve, reject) => {
        ws.once("open", resolve);
        ws.once("error", reject);
      });
      ws.on("message", (data) => {
        const bytes = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
        const frame = controlPlaneToRuntimeMessageSchema.safeParse(JSON.parse(bytes.toString()));
        if (!frame.success) return;
        if (frame.data.command.type === "SpawnAgent") {
          launches.push({ commandId: frame.data.commandId, command: frame.data.command });
          ws.send(
            JSON.stringify({
              v: RUNTIME_PROTOCOL_VERSION,
              kind: "commandAck",
              commandId: frame.data.commandId,
              accepted: true,
            }),
          );
          return;
        }
        if (frame.data.command.type !== "ProviderOp") return;
        const { op, repoUrl } = frame.data.command;
        operations.push({ repoUrl, op });
        const repository = [root, secondRoot, prSibling].find(
          (candidate) => candidate.repoUrl === repoUrl,
        );
        const value = (() => {
          switch (op.type) {
            case "checkBranch":
            case "branch_rules":
              if (
                !repository ||
                op.expectedRepositoryId !== repository.forgeRepoId ||
                op.branch !==
                  (baseMode === "frozen default" && repository === root ? frozenDefault : prBase)
              )
                return undefined;
              return op.type === "checkBranch"
                ? { exists: true }
                : { requiresSignedCommits: false };
            case "getCollaboratorPermission":
              return [forgeActor, commentAuthor].some(
                ({ login, id }) => login === op.login && String(id) === op.userId,
              )
                ? { permission: "write", userId: op.userId }
                : undefined;
            case "updateWebhookEvents":
              return null;
            case "verifyGitPatRepository":
              return (
                repository && {
                  gitProvider: "github",
                  repoId: repository.forgeRepoId,
                  repoUrl,
                  owner: { userId: "77", login: "forge-owner", email: null },
                  expiresAt: null,
                  membershipExpiresAt: null,
                }
              );
            case "getPullRequestTarget": {
              if (!repository) return undefined;
              const url = repository.repoUrl.replace(/\.git$/, "");
              return {
                id: "501",
                number: op.number,
                state: "open",
                webUrl: `${url}/pull/${String(op.number)}`,
                mergeable: true,
                targetBranch: op.number === prNumber ? prBase : "release/wrong-base",
                headBranch: prHead,
                headSha: prHeads.get(repository.forgeRepoId),
                headRepository: {
                  id: repository.forgeRepoId,
                  fullPath: new URL(url).pathname.slice(1),
                },
                mergeCommitSha: null,
                mergedAt: null,
              };
            }
            default:
              return undefined;
          }
        })();
        const result =
          value !== undefined
            ? { ok: true, value }
            : {
                ok: false,
                error: { class: "invalid", message: `Unexpected fixture operation: ${op.type}` },
              };
        ws.send(
          JSON.stringify({
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: frame.data.commandId,
            accepted: true,
            result,
          }),
        );
      });
      ws.send(
        JSON.stringify(
          signalEnvelope({
            type: "Handshake",
            store: { encrypted: false, tokenKid: null },
            connectionId: crypto.randomUUID(),
            runtimeId,
            apiKey,
            version: "test",
            availableAdapters: [
              { id: "claude", name: "Claude", models: [{ id: "sonnet", efforts: [] }] },
            ],
            capabilities: [
              REPOSITORY_BOUND_HOOKS_CAPABILITY,
              "repository-bound-reads-v1",
              "repository-bound-branches-v1",
              "settings-branch-proof-v1",
            ],
          }),
        ),
      );
      await ws.waitForAdmission();
      const authority = must(authorityForRuntime(runtimeId), "legacy runtime session");
      markRuntimeReady(runtimeId, authority.connectionId, authority.activeConnectionSeq);
      // Keep the real socket alive during the migration and its child CLI processes.
      heartbeat = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) ws.ping();
      }, 15_000);
      const renewLease = async () => {
        await socketCheckpoint(ws);
        await server.idle();
        const [holder] = await db
          .select({ leaseAt: runtimes.connectionLeaseAt })
          .from(runtimes)
          .where(
            and(
              eq(runtimes.id, runtimeId),
              eq(runtimes.activeConnectionId, authority.connectionId),
              eq(runtimes.activeConnectionSeq, authority.activeConnectionSeq),
              runtimeLeaseFreshSql(),
            ),
          );
        return must(holder?.leaseAt, "fresh lease for the owning runtime socket").getTime();
      };
      const initialLease = await renewLease();
      const fixture = await publishLegacyForgeBindings(runtimeId);
      // The offline inventory starts only after the scalar fixture's first starts settle.
      await flushBackgroundWork();
      expect(operations.map(({ op }) => op)).toContainEqual(
        expect.objectContaining({
          type: "getCollaboratorPermission",
          expectedRepositoryId: "42",
          userId: "77",
        }),
      );
      const published = await fixture.readPublished();
      for (const { projectId } of fixture.bindings)
        expect(published.filter(({ loop }) => loop.projectId === projectId).length).toBeGreaterThan(
          0,
        );
      expect(await originalPatAuthority(db, fixture.witness)).toBeNull();
      await verifyAndAdoptForge(fixture);
      expect(await renewLease()).toBeGreaterThan(initialLease);
      for (const { projectId, epoch, ...binding } of fixture.bindings)
        expect(await originalWebhookRemote(db, { ...owner, projectId })).toMatchObject({
          forgeAutomation: binding,
          forgeAutomationEpoch: epoch,
        });
      const migrated = must(await originalPatAuthority(db, fixture.witness), "migrated PAT slot");
      expect(migrated.remoteId).toBe((await originalWebhookRemote(db, owner))?.id);
      expect(
        await originalPatAuthority(db, {
          ...fixture.witness,
          repoUrl: secondRoot.repoUrl,
          forgeRepoId: secondRoot.forgeRepoId,
        }),
      ).toBeNull();
      const [moved] = await db
        .select({ secret: secrets, stamp: patSecretTimestamp() })
        .from(secrets)
        .where(eq(secrets.id, fixture.witness.secretId));
      expect(moved).toMatchObject({
        stamp: fixture.patStamp,
        secret: { scope: "account", scopeId: migrated.integrationId },
      });
      expect(await fixture.readPublished()).toEqual(published);
      const [retained] = await db
        .select()
        .from(integrationReceipts)
        .where(eq(integrationReceipts.id, fixture.prior.receipt.id));
      expect(retained).toEqual(fixture.prior.receipt);
      const [priorTask] = await db.select().from(tasks).where(eq(tasks.id, fixture.prior.taskId));
      expect(priorTask).toMatchObject({
        projectId: owner.projectId,
        deliveryCode: "not_required",
        remoteId: null,
      });

      vi.stubEnv("UNC_PUBLIC_URL", new URL(fixture.legacyCallback).origin);
      const consumer = createForgeRemoteIngress();
      const cleanup = createRemoteHookCleanup({
        dispatch: remoteHookDispatch,
        admission: remoteHookDelivery,
      });
      const registration = createRemoteHookRegistration(remoteHookDispatch, cleanup);
      const receiveInstallation = createRemoteGithubAppInstallationReceiver({
        consumer,
      });
      const direct = (event: string, body: string, deliveryId: string, key = "hook-value") =>
        receiveRemoteWebhook(
          signedRepositoryEvent("github", fixture.legacyCallback, body, key, deliveryId, event),
          { kind: "legacy", projectId: owner.projectId },
          {
            db,
            delivery: remoteHookDelivery,
            consumer,
            upgrade: (db, input) => registration.upgrade(db, input),
          },
        );
      const native = (event: string, body: string, deliveryId: string) =>
        handleGithubAppWebhook(
          signedRepositoryEvent(
            "github",
            "https://hooks.example/api/webhooks/github-app",
            body,
            must(FAKE_GITHUB_APP_CREDENTIALS.webhookSecret, "App signing secret"),
            deliveryId,
            event,
          ),
          { db, receiveInstallation },
        );

      const nativeBinding = must(
        fixture.bindings.find((binding) => binding.projectId === empty.projectId),
        "published native binding",
      );
      const { nativePrior } = fixture;
      expect((await native("issues", nativePrior.body, nativePrior.deliveryId)).status).toBe(200);
      expect(await processFreshForge("github.issue.updated", liveReplay)).toBe(1);
      const nativeTasks = await db.select().from(tasks).where(eq(tasks.projectId, empty.projectId));
      expect(nativeTasks).toHaveLength(1);
      expect(nativeTasks[0]).toMatchObject({
        id: nativePrior.taskId,
        deliveryCode: "not_required",
        remoteId: null,
        workflowId: nativeBinding.converseWorkflowId,
      });
      const nativeRevisions = published.filter(
        ({ subscription }) =>
          subscription.projectId === empty.projectId &&
          subscription.connectionKey === nativeBinding.connectionKey,
      );
      expect(nativeRevisions.map(({ revision }) => revision.id)).toContain(
        nativeTasks[0]?.loopRevisionId,
      );
      const [retainedNative] = await db
        .select()
        .from(integrationReceipts)
        .where(eq(integrationReceipts.id, nativePrior.receipt.id));
      expect(retainedNative).toEqual(nativePrior.receipt);
      expect(await fixture.readPublished()).toEqual(published);
      expect(
        await (await native("issues", nativePrior.body, nativePrior.deliveryId)).json(),
      ).toEqual({
        status: "duplicate",
      });
      expect(await processFreshForge("github.issue.updated")).toBe(0);
      const freshNative = JSON.stringify({
        ...fixture.prior.payload,
        installation: { id: nativeInstallationId },
        repository: { id: Number(secondRoot.forgeRepoId), html_url: secondRoot.repoUrl },
        issue: {
          ...fixture.nativePrior.payload.issue,
          number: 18,
          html_url: `${secondRoot.repoUrl}/issues/18`,
        },
      });
      const freshNativeResponse = await native("issues", freshNative, "new-native-issue");
      expect(freshNativeResponse.status).toBe(200);
      expect(await freshNativeResponse.json()).toEqual({ status: "admitted" });
      expect(
        await processFreshForge("github.issue.updated", {
          status: "settled",
          decision: "created",
          reason: null,
        }),
      ).toBe(1);
      const newNativeTasks = await db
        .select()
        .from(tasks)
        .where(eq(tasks.projectId, empty.projectId));
      expect(newNativeTasks).toHaveLength(2);
      expect(newNativeTasks.find(({ id }) => id !== nativePrior.taskId)).toMatchObject({
        deliveryCode: "not_required",
        remoteId: null,
        loopRevisionId: nativeTasks[0]?.loopRevisionId,
      });

      // Extend the installation to the sibling repository only. The original
      // repository keeps the migrated PAT despite All project access.
      const [app] = await db
        .select()
        .from(accountIntegrations)
        .where(eq(accountIntegrations.id, nativeIntegrationId));
      await db
        .update(accountIntegrations)
        .set({
          coverage: [
            ...must(app?.coverage, "legacy App coverage"),
            { fullName: "team/sibling", key: "team/sibling", repoId: prSibling.forgeRepoId },
          ],
        })
        .where(eq(accountIntegrations.id, nativeIntegrationId));
      const sibling = await db.transaction((tx) =>
        insertProjectRemote(tx, {
          ...owner,
          ...prSibling,
          name: "sibling",
          defaultBranch: "main",
          state: "attached",
        }),
      );
      const siblingRef = { ...owner, remoteId: sibling.id };
      const originalRef = { ...owner, remoteId: migrated.remoteId };
      const siblingPr = pullRequestBody(prSibling, "discuss");
      const unconfigured = must(
        await getRemoteForgeAutomationStatus(db, siblingRef, nativeBinding.runAsUserId),
        "unconfigured sibling",
      );
      expect(unconfigured.status).toMatchObject({ state: "unconfigured" });
      const readInputsAndReplies = async () => ({
        mailboxInputs: await db.$count(taskInputMailbox),
        pendingInputs: await db.$count(pendingAgentInputs),
        outboundOperations: await db.$count(integrationOutbox),
      });
      await flushBackgroundWork();
      expect(launches.at(-1)?.command.taskId).toBe(
        newNativeTasks.find(({ id }) => id !== nativePrior.taskId)?.id,
      );
      const beforeLaunch = launches.length;
      const beforeDisabled = await readInputsAndReplies();
      expect((await native("pull_request", siblingPr, "disabled-sibling")).status).toBe(200);
      expect(await db.transaction((tx) => hasPendingForgeRepositoryFacts(tx, siblingRef))).toBe(
        true,
      );
      expect(
        await processFreshForge("github.pr.updated", {
          status: "settled",
          decision: "ignored",
          reason: "forge_automation_not_configured",
        }),
      ).toBe(1);
      expect(
        await db.select().from(tasks).where(eq(tasks.projectId, owner.projectId)),
      ).toHaveLength(1);
      expect(await readInputsAndReplies()).toEqual(beforeDisabled);

      const unactivatedRepository = {
        id: Number(prSibling.forgeRepoId),
        html_url: prSibling.repoUrl,
      };
      const unactivatedHead = "e".repeat(40);
      const unactivatedPush = JSON.stringify({
        installation: { id: nativeInstallationId },
        repository: unactivatedRepository,
        before: "a".repeat(40),
        after: unactivatedHead,
        ref: "refs/heads/work",
        sender: forgeActor,
      });
      const unactivatedCi = JSON.stringify({
        installation: { id: nativeInstallationId },
        repository: unactivatedRepository,
        action: "completed",
        check_run: {
          id: 501,
          status: "completed",
          conclusion: "success",
          head_sha: unactivatedHead,
        },
      });
      expect((await native("push", unactivatedPush, "disabled-push")).status).toBe(200);
      expect((await native("check_run", unactivatedCi, "disabled-ci")).status).toBe(200);
      const [pushAttempt] = await db
        .select({ delivery: integrationInboxDeliveries })
        .from(integrationInboxDeliveries)
        .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
        .where(eq(integrationInbox.eventType, "github.push"));
      const pendingPush = must(pushAttempt, "unactivated staged push attempt").delivery;
      const pushId = pendingPush.id;
      const claim = { limit: 10, now: new Date() };
      expect(await createIntegrationDeliveryJob(db).claim(db, claim)).toEqual([]);
      await processIntegrationDelivery(db, pushId);
      expect(
        await db
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.id, pushId)),
      ).toEqual([pendingPush]);
      const factTypes = await db
        .select({ type: integrationInbox.eventType })
        .from(integrationInbox)
        .where(
          and(
            eq(integrationInbox.connectionKey, FORGE_STAGED_FACT_CONNECTION_KEY),
            sql`${integrationInbox.accessTarget}#>>'{frozen,target,remoteId}' = ${sibling.id}`,
          ),
        )
        .orderBy(integrationInbox.eventType);
      expect(factTypes.map(({ type }) => type)).toEqual([
        "github.ci.state",
        "github.pr.state",
        "github.push.state",
      ]);
      expect(await createPrReconcileJob(db).claim(db, claim)).toEqual([]);
      const ciJob = createForgeCiHeadJob(db);
      expect(await ciJob.claim(db, claim)).toEqual([]);
      await ciJob.wakeSweep();
      expect(await processFreshForge("github.push")).toBe(1);
      expect(
        await db
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.id, pushId)),
      ).toMatchObject([{ status: "settled", taskId: null }]);
      expect(await readInputsAndReplies()).toEqual(beforeDisabled);

      const patBinding = must(
        fixture.bindings.find((binding) => binding.projectId === owner.projectId),
        "published PAT binding",
      );
      await connectRemoteForgeAutomation(
        db,
        {
          ...siblingRef,
          expectedEpoch: unconfigured.status.epoch,
          expectedAuthorityVersion: must(
            unconfigured.status.authorityVersion,
            "sibling winner version",
          ),
          runtimeId: patBinding.runtimeId,
          implementWorkflowId: patBinding.implementWorkflowId,
          converseWorkflowId: patBinding.converseWorkflowId,
          runAsUserId: patBinding.runAsUserId,
        },
        patBinding.runAsUserId,
      );
      const useFrozenDefault = baseMode === "frozen default";
      if (useFrozenDefault)
        await db
          .update(projectGitRemotes)
          .set({ defaultBranch: frozenDefault })
          .where(eq(projectGitRemotes.id, originalRef.remoteId));
      const codeRevision = await publishPrHeadRevision(originalRef, "code", useFrozenDefault);
      const otherRevision = await publishPrHeadRevision(siblingRef, "other");

      const prId = "same-provider-pr-delivery";
      const originalPr = pullRequestBody(root, "implement");
      expect((await defaultProjectRemote(db, owner))?.id).toBe(originalRef.remoteId);
      expect((await direct("pull_request", originalPr, prId)).status).toBe(200);
      expect((await native("pull_request", siblingPr, prId)).status).toBe(200);
      expect(
        await db.select().from(tasks).where(eq(tasks.projectId, owner.projectId)),
      ).toHaveLength(1);
      const beforeRouting = operations.length;
      await db.transaction((tx) => setDefaultProjectRemote(tx, sibling));
      expect((await defaultProjectRemote(db, owner))?.id).toBe(sibling.id);
      expect((await direct("pull_request", siblingPr, "wrong-repo-on-original-route")).status).toBe(
        404,
      );
      expect(await processFreshForge("github.pr.updated")).toBe(2);
      const afterRouting = await db
        .select()
        .from(tasks)
        .where(eq(tasks.projectId, owner.projectId));
      expect(afterRouting).toHaveLength(3);
      const routes = [
        [originalRef, root, codeRevision, "required"],
        [siblingRef, prSibling, otherRevision, "not_required"],
      ] as const;
      const routeTask = (remoteId: string) =>
        must(
          afterRouting.find((task) => task.remoteId === remoteId),
          "remote task",
        );
      // Both human deliveries carry a Start key, including Other on a PR head.
      expect(launches).toHaveLength(beforeLaunch);
      for (const [ref, repository, revision, deliveryCode] of routes) {
        const task = routeTask(ref.remoteId);
        const trigger = !useFrozenDefault || repository !== root;
        const baseBranch = trigger ? prBase : frozenDefault;
        expect(task.autoStartRequestedAt).toBeInstanceOf(Date);
        expect(task).toMatchObject({
          deliveryCode,
          loopRevisionId: revision.revisionId,
          baseBranch,
          integrationProvenance: {
            forgeStart: { runtimeId, baseBranch, revisionId: revision.revisionId },
          },
          codeTarget: trigger
            ? {
                kind: "trigger_pr_head",
                repository: { provider: "github", forgeRepoId: repository.forgeRepoId },
                branch: prHead,
                baseBranch,
                initialHeadSha: prHeads.get(repository.forgeRepoId),
              }
            : null,
        });
      }
      async function checkLaunchedRoutes() {
        await flushBackgroundWork();
        const current = await db.select().from(tasks).where(eq(tasks.projectId, owner.projectId));
        expect(current.map(({ id }) => id).sort()).toEqual(afterRouting.map(({ id }) => id).sort());
        const assignments: string[] = [];
        for (const [ref, repository] of routes) {
          const task = routeTask(ref.remoteId);
          const started = current.find(({ id }) => id === task.id);
          expect(await startRoutedTask(db, task.id)).toBe("skipped");
          expect(started).toMatchObject({
            autoStartRequestedAt: null,
            remoteId: ref.remoteId,
            baseBranch: task.baseBranch,
          });
          const assignment = must(
            started?.integrationProvenance?.forgeAssignment?.pendingId,
            "PR assignment",
          );
          assignments.push(assignment);
          const spawns = await db
            .select()
            .from(taskEffects)
            .where(
              and(eq(taskEffects.taskId, task.id), eq(taskEffects.effectKind, "runtime_spawn")),
            );
          expect(spawns).toHaveLength(1);
          const spawn = must(spawns[0], "PR spawn");
          expect(
            await db
              .select()
              .from(pendingAgentInputs)
              .where(
                and(
                  eq(pendingAgentInputs.taskId, task.id),
                  eq(pendingAgentInputs.kind, "task_assignment"),
                ),
              ),
          ).toMatchObject([
            {
              id: assignment,
              dispatchGuard: {
                kind: "forge_assignment",
                deliveryId: task.integrationProvenance?.forgeStart?.deliveryId,
              },
            },
          ]);
          expect(launches.filter(({ command }) => command.taskId === task.id)).toMatchObject([
            {
              commandId: runtimeSpawnAttemptFromEffect(spawn).commandId,
              command: {
                agentId: spawn.agentId,
                gitConfig: {
                  repoUrl: repository.repoUrl,
                  verifiedOwner: {
                    provider: "github",
                    forgeOrigin: repository.origin,
                    repositoryId: repository.forgeRepoId,
                  },
                  worktree: {
                    type: "Branch",
                    branch: task.codeTarget
                      ? prHead
                      : defaultAgentBranchName(task, COORDINATOR_WIRE_NAME),
                    parentBranch: task.baseBranch,
                    ...(task.codeTarget
                      ? {
                          expectedRemoteHeadSha: prHeads.get(repository.forgeRepoId),
                        }
                      : {}),
                  },
                },
              },
            },
          ]);
        }
        await flushBackgroundWork();
        expect(launches).toHaveLength(beforeLaunch + routes.length);
        return assignments;
      }
      async function launchRoutes() {
        const execution = process.env.UNC_TASK_REPOSITORY_EXECUTION;
        vi.stubEnv("UNC_TASK_REPOSITORY_EXECUTION", "1");
        try {
          for (const [ref] of routes) {
            const task = routeTask(ref.remoteId);
            const work: DeferredPostCommitWork[] = [];
            expect(await deferredPostCommitWork.run(work, () => startRoutedTask(db, task.id))).toBe(
              "started",
            );
            for (const job of work) await job.run(db);
          }
          const assignments = await checkLaunchedRoutes();
          const originalReplay = await direct("pull_request", originalPr, prId);
          const siblingReplay = await native("pull_request", siblingPr, prId);
          const pending = await processFreshForge("github.pr.updated");
          expect(await checkLaunchedRoutes()).toEqual(assignments);
          expect(pending).toBe(0);
          for (const response of [originalReplay, siblingReplay]) {
            expect(response.status).toBe(200);
            expect(await response.json()).toEqual({ status: "duplicate" });
          }
        } finally {
          vi.stubEnv("UNC_TASK_REPOSITORY_EXECUTION", execution);
        }
      }
      if (useFrozenDefault) {
        const task = routeTask(originalRef.remoteId);
        expect((await defaultProjectRemote(db, owner))?.defaultBranch).not.toBe(frozenDefault);
        const [project] = await db
          .select({ base: projects.defaultBranch })
          .from(projects)
          .where(eq(projects.id, owner.projectId));
        expect(project?.base).not.toBe(frozenDefault);
        const [codeLoop] = await db
          .select({ config: projectLoopRevisions.config })
          .from(projectLoopRevisions)
          .where(eq(projectLoopRevisions.id, codeRevision.revisionId));
        expect(must(codeLoop, "code loop revision").config).toMatchObject({
          baseBranch: null,
          workOn: "new_branch",
        });
        expect(task).toMatchObject({
          remoteId: originalRef.remoteId,
          deliveryCode: "required",
          loopRevisionId: codeRevision.revisionId,
          baseBranch: frozenDefault,
          codeTarget: null,
          integrationProvenance: { forgeStart: { baseBranch: frozenDefault } },
        });
        const key = must(task.integrationProvenance?.forgeStart, "human Forge Start key");
        const { lockForgeStart } = await import("@/server/integrations/forge/start-authority");
        await db.transaction(async (tx) => {
          const authorize = must(
            await lockForgeStart(tx, task.id, key),
            "frozen Forge Start authority",
          );
          expect(authorize(task)).toBe(true);
          expect(authorize({ ...task, remoteId: siblingRef.remoteId })).toBe(false);
          expect(authorize({ ...task, baseBranch: prBase })).toBe(false);
        });

        // The original route is usable (it just created work), but frozen tag and
        // release occurrences must refuse even with a live runtime and sibling default.
        await flushBackgroundWork();
        const before = {
          tasks: await db.$count(tasks),
          work: await readInputsAndReplies(),
          operations: operations.length,
          tokens: mint.mock.calls.length,
        };
        for (const kind of ["release", "tag"] as const) {
          const type = `github.${kind}`;
          const occurrenceId = `frozen-original-${kind}`;
          await db.transaction(async (tx) => {
            await lockRemoteCoverage(tx, owner.accountId);
            const authority = must(
              await prepareForgeRemoteAuthority(tx, originalRef),
              "original remote after default switch",
            );
            const receivedAt = new Date();
            expect(
              await admitFrozenForgeOccurrence(
                tx,
                {
                  accountId: owner.accountId,
                  provider: "github",
                  connectionKey: forgeConnectionKey("github", authority.config),
                  occurrenceId,
                  payloadHash: createHash("sha256").update(occurrenceId).digest("hex"),
                  eventClass: "fresh",
                  receivedAt,
                  routingKeys: [],
                  envelope: {
                    provider: "github",
                    type,
                    actor: { providerUserId: String(forgeActor.id), isBot: false, machine: true },
                    subject: { tag: "v1" },
                    receivedAt: receivedAt.toISOString(),
                  },
                  payload: {
                    kind,
                    repository: authority.repository,
                    tag: "v1",
                    title: "v1",
                    body: "",
                    action: kind === "release" ? "published" : "created",
                    url: null,
                    headSha: kind === "tag" ? "a".repeat(40) : null,
                    branch: null,
                    publishedAt: kind === "release" ? receivedAt.toISOString() : null,
                    providerTime: receivedAt.toISOString(),
                  },
                },
                {
                  mode: "remote_ingress",
                  authority,
                  routing: {
                    semanticId: occurrenceId,
                    designation: null,
                    destinations: [authority],
                    createProjectId: owner.projectId,
                    projectRefusal: null,
                    ownerRefusal: null,
                    owner: null,
                    candidates: [],
                  },
                },
                [],
              ),
            ).toEqual({ duplicate: false, conflict: false });
          });
          expect(
            await createIntegrationDeliveryJob(db).claim(db, { limit: 10, now: new Date() }),
          ).toEqual([]);
          expect(
            await processFreshForge(type, {
              status: "settled",
              decision: "refused",
              reason: "tag_commit_unverified",
            }),
          ).toBe(1);
        }
        await flushBackgroundWork();
        expect({
          tasks: await db.$count(tasks),
          work: await readInputsAndReplies(),
          operations: operations.length,
          tokens: mint.mock.calls.length,
        }).toEqual(before);
        expect(launches).toHaveLength(beforeLaunch);
        await launchRoutes();
        return;
      }
      for (const [, repository] of routes) {
        const reads = operations
          .slice(beforeRouting)
          .filter(({ repoUrl }) => repoUrl === repository.repoUrl)
          .map(({ op }) => op);
        expect(reads).toContainEqual({
          type: "getPullRequestTarget",
          expectedRepositoryId: repository.forgeRepoId,
          number: prNumber,
        });
        expect(reads.find(({ type }) => type === "getCollaboratorPermission")).toMatchObject({
          expectedRepositoryId: repository.forgeRepoId,
          userId: "77",
        });
      }
      expect(mint.mock.calls.map(([id, options]) => [id, options?.repositoryIds])).toContainEqual([
        nativeInstallationId,
        [Number(prSibling.forgeRepoId)],
      ]);
      expect(mint.mock.calls.flatMap(([, options]) => options?.repositoryIds ?? [])).not.toContain(
        Number(root.forgeRepoId),
      );

      await launchRoutes();
      const beforePatReplay = await fixture.readPublished();
      expect(
        (await direct("issues", fixture.prior.body, fixture.prior.deliveryId, "wrong secret"))
          .status,
      ).toBe(401);
      expect((await direct("issues", fixture.prior.body, fixture.prior.deliveryId)).status).toBe(
        200,
      );
      expect(await processFreshForge("github.issue.updated", liveReplay)).toBe(1);
      expect(
        await db.select().from(tasks).where(eq(tasks.projectId, owner.projectId)),
      ).toHaveLength(3);
      const [oldWinner] = await db
        .select()
        .from(integrationReceipts)
        .where(eq(integrationReceipts.id, fixture.prior.receipt.id));
      expect(oldWinner).toEqual(fixture.prior.receipt);
      expect(await fixture.readPublished()).toEqual(beforePatReplay);
      expect(
        (await direct("issues", fixture.bareDelivery.body, fixture.bareDelivery.deliveryId)).status,
      ).toBe(200);
      expect(await processFreshForge("github.issue.updated")).toBe(1);
      const afterBare = await db.select().from(tasks).where(eq(tasks.projectId, owner.projectId));
      const scratch = afterBare.find((task) => !afterRouting.some((prior) => task.id === prior.id));
      expect(scratch).toMatchObject({
        deliveryCode: "not_required",
        remoteId: null,
        codeTarget: null,
      });
      expect(afterBare).toHaveLength(4);
      const siblingIssue = JSON.stringify({
        ...fixture.bareDelivery.payload,
        installation: { id: nativeInstallationId },
        repository: { id: Number(prSibling.forgeRepoId), html_url: prSibling.repoUrl },
        issue: {
          ...fixture.bareDelivery.payload.issue,
          html_url: `${prSibling.repoUrl}/issues/18`,
        },
      });
      expect((await native("issues", siblingIssue, fixture.bareDelivery.deliveryId)).status).toBe(
        200,
      );
      expect(await processFreshForge("github.issue.updated")).toBe(1);
      const afterBothIssues = await db
        .select()
        .from(tasks)
        .where(eq(tasks.projectId, owner.projectId));
      expect(afterBothIssues).toHaveLength(5);
      const siblingScratch = must(
        afterBothIssues.find((task) => !afterBare.some((prior) => task.id === prior.id)),
        "scratch issue task from the sibling",
      );
      expect(siblingScratch).toMatchObject({
        deliveryCode: "not_required",
        remoteId: null,
        codeTarget: null,
      });
      expect(siblingScratch.loopRevisionId).not.toBe(scratch?.loopRevisionId);

      await flushBackgroundWork();
      expect(
        launches
          .slice(beforeLaunch + routes.length)
          .map(({ command }) => command.taskId)
          .sort(),
      ).toEqual([scratch?.id, siblingScratch.id].sort());
      const beforeMismatchLaunches = launches.length;
      const beforeMismatch = await readInputsAndReplies();
      const mismatchNumber = prNumber + 1;
      const mismatches = [
        { repository: root, intent: "implement", deliver: direct },
        { repository: prSibling, intent: "discuss", deliver: native },
      ] as const;
      for (const { repository, intent, deliver } of mismatches) {
        const mismatchPr = pullRequestBody(repository, intent, mismatchNumber);
        expect((await deliver("pull_request", mismatchPr, "base-mismatch")).status).toBe(200);
        expect(await processFreshForge("github.pr.updated")).toBe(1);
        expect(operations).toContainEqual({
          repoUrl: repository.repoUrl,
          op: {
            type: "getPullRequestTarget",
            expectedRepositoryId: repository.forgeRepoId,
            number: mismatchNumber,
          },
        });
        expect(
          (
            await db
              .select({ id: tasks.id })
              .from(tasks)
              .where(eq(tasks.projectId, owner.projectId))
          )
            .map(({ id }) => id)
            .sort(),
        ).toEqual(afterBothIssues.map(({ id }) => id).sort());
        expect(await readInputsAndReplies()).toEqual(beforeMismatch);
      }

      await flushBackgroundWork();
      expect(launches).toHaveLength(beforeMismatchLaunches);
      const legacySlots = () =>
        db
          .select()
          .from(integrationSubjects)
          .where(eq(integrationSubjects.subjectKey, fixture.legacySlot.subjectKey));
      expect(await legacySlots()).toEqual([fixture.legacySlot]);
      const pendingId = must(fixture.legacySlot.pendingInputId, "retained pending comment");
      const originalInput = () =>
        db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, pendingId));
      expect(await originalInput()).toMatchObject([
        {
          taskId: fixture.prior.taskId,
          integrationDeliveryId: fixture.legacySlot.canonicalDeliveryId,
          dispatchClaimedAt: null,
        },
      ]);

      const editRevision = new Date(Date.parse(verifiedAt) + 60_000).toISOString();
      const deleteRevision = new Date(Date.parse(verifiedAt) + 120_000).toISOString();

      // A scalar subject has no frozen author for a new mailbox obligation.
      expect(fixture.legacySlot.winningContent?.routingBasis).not.toHaveProperty("originalUserId");
      const beforeLegacyEdit = await readInputsAndReplies();
      const retainedInput = await originalInput();
      const oldEdit = JSON.stringify({
        ...fixture.legacyComment,
        action: "edited",
        comment: {
          ...fixture.legacyComment.comment,
          body: "@unc discuss a legacy revision",
          updated_at: editRevision,
        },
      });
      expect((await direct("issue_comment", oldEdit, "legacy-edit")).status).toBe(200);
      async function processComment(action: string) {
        const pending = await db
          .select({ id: integrationInboxDeliveries.id, key: integrationInbox.subjectKey })
          .from(integrationInboxDeliveries)
          .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
          .where(
            and(
              eq(integrationInbox.eventType, `github.comment.${action}`),
              eq(integrationInboxDeliveries.status, "pending"),
            ),
          );
        expect(pending).toHaveLength(1);
        const { id, key } = must(pending[0], "signed comment");
        await processStagedForgeDelivery(db, id);
        const [delivery] = await db
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.id, id));
        return { key: must(key, "comment subject"), settled: must(delivery, "settled comment") };
      }
      const legacyEdit = await processComment("edited");
      expect(legacyEdit.key).toBe(fixture.legacySlot.subjectKey);
      expect(legacyEdit.settled).toMatchObject({
        status: "settled",
        decision: "ignored",
        reason: "context_only",
        taskId: null,
        pendingInputId: null,
      });
      expect(await legacySlots()).toEqual([fixture.legacySlot]);
      expect(await originalInput()).toEqual(retainedInput);
      expect(await readInputsAndReplies()).toEqual(beforeLegacyEdit);
      expect(launches).toHaveLength(beforeMismatchLaunches);

      // Admit a new signed comment to the same issue and keep its author through replacement.
      const authorId = "reviewer-member";
      expect(authorId).not.toBe(patBinding.runAsUserId);
      await db
        .insert(users)
        .values({ id: authorId, name: "Forge reviewer", email: "reviewer@example.test" });
      await db.insert(members).values({
        id: "reviewer-membership",
        organizationId: owner.accountId,
        userId: authorId,
        role: "member",
        createdAt: new Date(),
      });
      await db.insert(credentialAccounts).values({
        id: "linked-forge-reviewer",
        providerId: "github",
        accountId: String(commentAuthor.id),
        userId: authorId,
        forgeLogin: commentAuthor.login,
      });
      for (const drain of [false, true]) {
        const commentId = drain ? 1703 : 1702;
        const currentComment = {
          ...fixture.legacyComment,
          sender: commentAuthor,
          comment: {
            ...fixture.legacyComment.comment,
            user: commentAuthor,
            id: commentId,
            html_url: fixture.legacyComment.comment.html_url.replace("1701", String(commentId)),
          },
        };
        expect(
          (
            await direct(
              "issue_comment",
              JSON.stringify(currentComment),
              `current-comment-${String(commentId)}`,
            )
          ).status,
        ).toBe(200);
        const { key: commentKey, settled: created } = await processComment("created");
        expect(created).toMatchObject({
          status: "settled",
          decision: "followup",
          reason: null,
          taskId: fixture.prior.taskId,
          destinationProjectId: owner.projectId,
        });
        const commentSlots = () =>
          db
            .select()
            .from(integrationSubjects)
            .where(eq(integrationSubjects.subjectKey, commentKey));
        const [current] = await commentSlots();
        const currentSlot = must(current, "current comment");
        const canonicalId = created.id;
        expect(currentSlot.canonicalDeliveryId).toBe(canonicalId);
        expect(currentSlot).toMatchObject({
          taskId: fixture.prior.taskId,
          winningRevision: verifiedAt,
          winningContent: {
            routingBasis: { originalId: canonicalId, originalUserId: authorId },
          },
        });
        const originalMail = () =>
          db.select().from(taskInputMailbox).where(eq(taskInputMailbox.deliveryId, canonicalId));
        expect(await originalMail()).toMatchObject([
          { id: currentSlot.mailboxEntryId, taskId: fixture.prior.taskId, drainedAt: null },
        ]);
        let replacementId: string | undefined;
        for (const [action, revision, reason] of [
          ["edited", editRevision, "edited"],
          ["deleted", deleteRevision, "deleted"],
        ] as const) {
          const body = JSON.stringify({
            ...currentComment,
            action,
            comment: {
              ...currentComment.comment,
              body: "@unc unrelated-project implement a revised checklist",
              updated_at: revision,
            },
          });
          expect(
            (await direct("issue_comment", body, `current-comment-${String(commentId)}-${action}`))
              .status,
          ).toBe(200);
          const { key, settled } = await processComment(action);
          expect(key).toBe(commentKey);
          const mutationId = settled.id;
          expect(settled).toMatchObject({
            status: "settled",
            decision: "followup",
            reason,
            taskId: fixture.prior.taskId,
            canonicalDeliveryId: currentSlot.canonicalDeliveryId,
            destinationProjectId: owner.projectId,
          });
          const slots = await commentSlots();
          expect(slots).toMatchObject([
            {
              pendingInputId: null,
              connectionKey: currentSlot.connectionKey,
              taskId: fixture.prior.taskId,
              canonicalDeliveryId: currentSlot.canonicalDeliveryId,
              winningRevision: action === "deleted" ? `~deleted:${revision}` : revision,
              tombstone: action === "deleted",
            },
          ]);
          expect(await originalMail()).toEqual([]);
          expect(
            await db
              .select()
              .from(pendingAgentInputs)
              .where(eq(pendingAgentInputs.integrationDeliveryId, canonicalId)),
          ).toEqual([]);
          if (action === "edited")
            replacementId = must(slots[0]?.mailboxEntryId, "unmounted replacement input");
          else expect(slots[0]?.mailboxEntryId).toBeNull();
          const replacements = await db
            .select()
            .from(taskInputMailbox)
            .where(eq(taskInputMailbox.id, must(replacementId, "replacement input")));
          if (action === "deleted") expect(replacements).toEqual([]);
          else {
            expect(replacements).toMatchObject([
              {
                id: currentSlot.mailboxEntryId,
                taskId: fixture.prior.taskId,
                deliveryId: mutationId,
                dueAt: must(settled.settledAt, "edit transaction clock"),
                drainedAt: null,
                sender: { userId: authorId },
                presentation: {
                  obligation: { originalId: canonicalId, originalUserId: authorId },
                },
              },
            ]);
            expect(replacements[0]?.payload).toContain("revised checklist");
            const mailForEdit = () =>
              db.select().from(taskInputMailbox).where(eq(taskInputMailbox.deliveryId, mutationId));
            expect(await mailForEdit()).toEqual(replacements);
            if (drain) {
              const worker = createStagedForgeMailboxJob(db);
              const claim = () => worker.claim(db, { limit: 1 });
              const entry = must((await claim())[0], "edited mail wake");
              expect(entry.id).toBe(currentSlot.mailboxEntryId);
              const result = await deferredPendingInputTargets.run(new Set(), () =>
                worker.run(entry),
              );
              await worker.complete(entry, result);
              expect((await mailForEdit())[0]?.drainedAt).toBeInstanceOf(Date);
              const inputs = () =>
                db
                  .select()
                  .from(pendingAgentInputs)
                  .where(eq(pendingAgentInputs.integrationDeliveryId, mutationId));
              const delivered = await inputs();
              expect(delivered).toMatchObject([
                { taskId: fixture.prior.taskId, payload: replacements[0]?.payload },
              ]);
              await processStagedForgeDelivery(db, mutationId);
              expect(await claim()).toEqual([]);
              expect(await inputs()).toEqual(delivered);
              break;
            }
          }
        }
      }
      await flushBackgroundWork();
      expect(launches).toHaveLength(beforeMismatchLaunches);
      expect(
        await db.select().from(tasks).where(eq(tasks.projectId, owner.projectId)),
      ).toHaveLength(5);

      const [integration] = await db
        .select()
        .from(accountIntegrations)
        .where(eq(accountIntegrations.id, migrated.integrationId));
      await replaceGitPat(db, {
        accountId: owner.accountId,
        actorUserId: patBinding.runAsUserId,
        integrationId: migrated.integrationId,
        lifecycleRevision: must(integration, "migrated integration").lifecycleRevision,
        accessRevision: must(integration, "migrated integration").accessRevision,
        token: await sealTestSecret(
          db,
          owner.accountId,
          "replacement-pat",
          gitTokenBinding(root.origin),
        ),
      });
      expect(await originalPatAuthority(db, fixture.witness)).toBeNull();
      const replacementStatus = await getRemoteForgeAutomationStatus(
        db,
        originalRef,
        patBinding.runAsUserId,
      );
      expect(replacementStatus.status).toMatchObject({
        ready: true,
        state: "suspended",
        connectionKey: `git_pat:${migrated.integrationId}`,
        epoch: patBinding.epoch,
      });
      const beforeReplacementAttempt = await readInputsAndReplies();
      const beforeReplacementReads = operations.length;
      const afterRevocation = JSON.stringify({
        ...fixture.prior.payload,
        issue: {
          ...fixture.prior.payload.issue,
          number: 19,
          html_url: "https://github.com/team/repo/issues/19",
        },
      });
      expect((await direct("issues", afterRevocation, "after-pat-replacement")).status).toBe(200);
      expect(
        await processFreshForge("github.issue.updated", {
          status: "settled",
          decision: "ignored",
          reason: "forge_automation_not_configured",
        }),
      ).toBe(1);
      expect(
        await db.select().from(tasks).where(eq(tasks.projectId, owner.projectId)),
      ).toHaveLength(5);
      expect(await readInputsAndReplies()).toEqual(beforeReplacementAttempt);
      expect(
        operations
          .slice(beforeReplacementReads)
          .filter(({ op }) => op.type === "getCollaboratorPermission"),
      ).toEqual([]);
      // Settle the fixture's independent App reconcile demand before isolating
      // the signed transport and taskless routing retirement blockers.
      await db.transaction(async (tx) => {
        await lockRemoteCoverage(tx, owner.accountId);
        const installationId = String(nativeInstallationId);
        const pending = must(
          await lockInstallationReconcile(tx, installationId),
          "native reconcile demand",
        );
        await recordInstallationReconciled(tx, installationId, pending.generation);
      });
      await proveSignedCrossProjectDrain(sibling, nativeBinding, fixture.prior.payload.issue);
    } finally {
      clearInterval(heartbeat);
      mint.mockRestore();
      await server.close();
      setTestDb(null);
    }
  }

  it.each(["trigger head", "frozen default"] as const)(
    "migrates Forge authority and routes signed PRs to exact remotes through a default switch (%s)",
    assertSignedRemoteRouting,
    600_000,
  );

  const legacyAffirmative = {
    projectId: owner.projectId,
    repoUrl: "https://github.com/Team/Repo",
    gitProvider: "github",
    branch: "release/2026",
    requiresSignedCommits: true,
    checkedAt: new Date("2025-01-01T01:02:03.123Z"),
  } as const;
  const originalProof = {
    ...owner,
    repoUrl: legacyAffirmative.repoUrl,
    gitProvider: legacyAffirmative.gitProvider,
    branch: legacyAffirmative.branch,
    forgeRepoId: "42",
    checkedAt: "2025-01-01T01:02:03.123000Z",
  };

  async function startObservers(transfer: object, directory: string) {
    const { db } = first;
    vi.stubEnv("BETTER_AUTH_SECRET", "observer-test-secret".repeat(3));
    await db
      .insert(users)
      .values({ id: "observer", name: "Operator", email: "observer@example.test" });
    await db.insert(members).values({
      id: "observer",
      organizationId: owner.accountId,
      userId: "observer",
      role: "admin",
      createdAt: new Date(),
    });
    const pin = await freezeObservers(db, directory, transfer, null);
    vi.stubEnv("UNC_GIT_MAINTENANCE", "activation");
    vi.stubEnv("UNC_OBSERVER_DIR", directory);
    vi.stubEnv("UNC_OBSERVER_RUN", pin.runId);
    vi.stubEnv("UNC_OBSERVER_ORIGINAL", pin.original);
    return pin;
  }

  it("binds two consecutive exact ungranted PAT scans to current admin, run and deadlines", async () => {
    const { db } = first;
    const remote = await db.transaction((tx) =>
      insertProjectRemote(tx, { ...repo, repoUrl: root.repoUrl }),
    );
    const pat = await seedGithubPat(
      [root.repoUrl, secondRoot.repoUrl].map((repoUrl, i) => ({
        repoUrl,
        repoUrlKey: repositoryCoordinates(repoUrl).repoUrlKey,
        forgeRepoId: i ? "43" : "42",
        verifiedAt,
      })),
    );
    const directory = mkdtempSync(join(tmpdir(), "held-pat-"));
    const transfer = { test: true };
    let pin = await startObservers(transfer, directory);
    const action = (receiptId?: string) =>
      runObserverAction(db, "observer", {
        accountId: owner.accountId,
        integrationId: pat.id,
        runId: pin.runId,
        original: pin.original,
        ...(receiptId ? { action: "retire", receiptId } : { action: "scan" }),
      });
    const release = () =>
      withObserverJournal(directory, pin, "use", (state) =>
        db.transaction((tx) => checkObserverRelease(tx, state, transfer)),
      );
    const expiry = new Date(Date.now() + 3600000);
    let mode = "transient";
    const spy = vi
      .spyOn(RuntimeGitProvider.prototype, "verifyGitPatRepository")
      .mockImplementation(function (this: RuntimeGitProvider, expected) {
        const firstPath = expected === "42";
        const response = () => {
          const repositoryObservation = {
            gitProvider: "github" as const,
            repoUrl: this.repository.repoUrl,
            repoId: firstPath ? "77" : "43",
          };
          if (mode === "denyA" || mode === "denyB") {
            repositoryObservation.repoId = firstPath ? "42" : "43";
            if ((mode === "denyA") === firstPath)
              return {
                denied: "write_denied" as const,
                repositoryObservation,
                cutoverExpiresAt: expiry.toISOString(),
              };
            return {
              ...repositoryObservation,
              owner: { login: "member", userId: "1", email: null },
              expiresAt: null,
              membershipExpiresAt: null,
            };
          }
          if (firstPath)
            return {
              denied: "repository_identity_mismatch" as const,
              repositoryObservation,
              cutoverExpiresAt: expiry.toISOString(),
            };
          if (mode === "transient") return { denied: "transient" as const, repositoryObservation };
          if (mode === "missing") return { denied: "write_denied" as const, repositoryObservation };
          if (mode === "success")
            return {
              ...repositoryObservation,
              owner: { login: "member", userId: "1", email: null },
              expiresAt: null,
              membershipExpiresAt: null,
            };
          return {
            denied: "write_denied" as const,
            repositoryObservation,
            cutoverExpiresAt: expiry.toISOString(),
          };
        };
        return Promise.resolve(response());
      });
    try {
      const current = join(directory, "journal");
      await expect(release()).rejects.toThrow("incomplete");
      expect(await action()).toMatchObject({ status: "incomplete" });
      expect((await readProjectRemote(db, remote))?.repositoryConflictRevision).toBeTruthy();
      mode = "missing";
      expect(await action()).toMatchObject({ status: "incomplete" });
      for (const path of ["denyA", "denyB"]) {
        mode = path;
        expect(await action()).toMatchObject({ status: "denied" });
      }
      mode = "success";
      expect(await action()).toMatchObject({ status: "denied" });
      mode = "both";
      expect(await action()).toMatchObject({ status: "denied" });
      const prior = readFileSync(current);
      mode = "transient";
      expect(await action()).toMatchObject({ status: "incomplete" });
      const latest = readFileSync(current);
      writeFileSync(current, prior);
      await expect(action()).rejects.toThrow("differs");
      writeFileSync(current, latest);
      mode = "both";
      expect(await action()).toMatchObject({ status: "denied" });
      const old = must((await action()).receiptId, "proof");
      await expect(release()).rejects.toThrow("incomplete");
      const confirmed = readFileSync(current);
      // A retry can lose its process before any observer mutation commits.
      await withObserverJournal(directory, pin, "use", async (state, save) => {
        state.pending = { id: pat.id, attempt: crypto.randomUUID(), routes: [remote.id] };
        await save();
      });
      writeFileSync(current, confirmed);
      await expect(action(old)).rejects.toThrow("differs");
      rmSync(current);
      await expect(release()).rejects.toThrow();
      writeFileSync(current, "tampered");
      await expect(release()).rejects.toThrow("differs");
      pin = await freezeObservers(db, directory, transfer, pin);
      vi.stubEnv("UNC_OBSERVER_RUN", pin.runId);
      expect(await action()).toMatchObject({ status: "denied" });
      const receipt = must((await action()).receiptId, "new proof");
      await expect(action(old)).rejects.toThrow("stale");
      const revoke = async (role: string) =>
        db.update(members).set({ role }).where(eq(members.id, "observer"));
      await revoke("member");
      await expect(action(receipt)).rejects.toThrow("admin");
      await revoke("admin");
      const clock = vi
        .spyOn(observerInventory, "observerClock")
        .mockResolvedValue(expiry.getTime());
      await expect(action(receipt)).rejects.toThrow("expired");
      clock.mockRestore();
      expect(await action(receipt)).toEqual({ status: "retired", receiptId: receipt });
      const released = await release();
      expect(released).toMatchObject({ validUntil: expiry.toISOString() });
      const switchAt = (time: number) => () => {
        requireObserverWindow(
          Date.parse(released.checkedAt),
          Date.parse(must(released.validUntil, "exclusive deadline")),
          time,
        );
      };
      expect(switchAt(expiry.getTime() - 1)).not.toThrow();
      expect(switchAt(expiry.getTime())).toThrow("expired");
      await revoke("member");
      await expect(release()).rejects.toThrow("admin");
      await revoke("admin");
      await expect(action(receipt)).rejects.toThrow();
      const late = vi.spyOn(observerInventory, "observerClock").mockResolvedValue(expiry.getTime());
      await expect(release()).rejects.toThrow("expired");
      late.mockRestore();
      expect((await readProjectRemote(db, remote))?.repositoryConflictRevision).toBeTruthy();
      expect(readFileSync(current, "utf8")).not.toContain("github-token");
      await db
        .update(accountIntegrations)
        .set({ accessRevision: 2 })
        .where(eq(accountIntegrations.id, pat.id));
      await expect(release()).rejects.toThrow("generation");
      await expect(freezeObservers(db, directory, transfer, pin)).rejects.toThrow("generation");
    } finally {
      spy.mockRestore();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([
    "crash",
    "dropped reply",
    "no ready runtime",
    "disconnect after identity",
    "group failure",
    "secret unavailable",
  ] as const)(
    "distinguishes unsent and interrupted bot reads across restart and omission on the effective port: %s",
    async (failure) => {
      const { db } = first;
      const route = {
        ...owner,
        gitProvider: "gitlab" as const,
        defaultBranch: "main",
        state: "attached" as const,
        forgeRepoId: "42",
        origin: "http://forge.example:444",
        repoUrl: "http://forge.example:444/Team/Repo.git",
      };
      const remote = await db.transaction((tx) => insertProjectRemote(tx, route));
      await db.transaction((tx) =>
        insertProjectRemote(tx, {
          ...route,
          projectId: "two",
          origin: "http://forge.example:445",
          repoUrl: "http://forge.example:445/Team/Repo.git",
        }),
      );
      const integrationId = await seedGitlabBot(db, {
        ...owner,
        host: "forge.example:444",
        memberships: [],
        grants: [],
      });
      const directory = mkdtempSync(join(tmpdir(), "held-bot-"));
      const transfer = { bot: true };
      const original = await startObservers(transfer, directory);
      expect(original.observers[0]?.routes).toEqual([remote.id]);
      let pin = original;
      const scan = () =>
        runObserverAction(db, "observer", {
          action: "scan",
          accountId: owner.accountId,
          integrationId,
          original: pin.original,
          runId: pin.runId,
        });
      const release = () =>
        withObserverJournal(directory, pin, "use", (state) =>
          db.transaction((tx) => checkObserverRelease(tx, state, transfer)),
        );
      if (failure === "no ready runtime") {
        expect(await scan()).toMatchObject({ status: "incomplete", unresolved: 0 });
        await expect(release()).rejects.toThrow();
      } else if (failure !== "crash") {
        const replica = await activationReplica(transfer, failure);
        try {
          expect(await replica.scan(scan)).toMatchObject({
            status: "incomplete",
            unresolved: failure === "dropped reply" ? 1 : 0,
          });
          expect(replica.ops.map((op) => op.type)).toEqual(
            failure === "disconnect after identity"
              ? ["gitlabBotIdentity"]
              : ["gitlabBotIdentity", "gitlabBotCoverage"],
          );
          await expect(release()).rejects.toThrow();
        } finally {
          await replica.close();
        }
      } else {
        await withObserverJournal(directory, original, "use", async (state, save) => {
          state.pending = { id: integrationId, attempt: crypto.randomUUID(), routes: [remote.id] };
          await save();
        });
        // A kill during the following checkpoint can leave only an unlinked temporary file.
        writeFileSync(join(directory, crypto.randomUUID()), "partial checkpoint", { mode: 0o600 });
      }
      pin = await freezeObservers(db, directory, transfer, original);
      vi.stubEnv("UNC_OBSERVER_RUN", pin.runId);
      if (failure !== "crash" && failure !== "dropped reply") {
        const replica = await activationReplica(transfer);
        try {
          expect(await replica.scan(scan)).toMatchObject({ status: "complete", unresolved: 0 });
          expect(replica.ops.map((op) => op.type)).toEqual([
            "gitlabBotIdentity",
            "gitlabBotCoverage",
          ]);
          await release();
        } finally {
          await replica.close();
          rmSync(directory, { recursive: true, force: true });
        }
        return;
      }
      let visible = false;
      let proven = true;
      setGitlabHostOpsForTests(() => ({
        identity: () =>
          Promise.resolve({ userId: "901", bot: true, username: "svc", tokenExpiresAt: null }),
        coverage: () =>
          Promise.resolve({
            memberships: [],
            writeEvidence: { canPush: true, tokenExpiresAt: null },
            ...(proven ? { paginationComplete: true as const } : {}),
            repositoryObservations: visible
              ? [
                  {
                    gitProvider: "gitlab" as const,
                    repoUrl: "https://forge.example:444/Team/Repo",
                    repoId: "101",
                  },
                ]
              : [],
          }),
        lookup: () => Promise.reject(new Error()),
        projects: () => Promise.reject(new Error()),
      }));
      try {
        expect(await scan()).toMatchObject({ status: "incomplete", unresolved: 1 });
        await expect(release()).rejects.toThrow();
        proven = false;
        visible = true;
        expect(await scan()).toMatchObject({ status: "incomplete" });
        expect((await readProjectRemote(db, remote))?.repositoryConflictRevision).toBeTruthy();
        proven = true;
        visible = false;
        expect(await scan()).toMatchObject({ status: "incomplete", unresolved: 1 });
        visible = true;
        expect(await scan()).toMatchObject({ status: "complete" });
        expect((await readProjectRemote(db, remote))?.repositoryConflictRevision).toBeTruthy();
        await release();
      } finally {
        setGitlabHostOpsForTests(null);
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  it("rejects held multi-page and malformed App inventories without dropping valid sibling observations", async () => {
    const { db } = first;
    stubFakeGithubAppEnv(vi.stubEnv);
    const fake = createFakeGithubApp();
    fake.install(73);
    const remote = await db.transaction((tx) =>
      insertProjectRemote(tx, { ...repo, repoUrl: root.repoUrl }),
    );
    await db.insert(accountIntegrations).values({
      id: "installation",
      accountId: owner.accountId,
      provider: "github_app",
      externalId: "73",
      displayName: "installation",
      accessMode: "selected_projects",
      config: {
        targetLogin: "acme",
        targetType: "Organization",
        repositorySelection: "all",
        suspendedAt: null,
        boundByUserId: null,
        coverageSyncedAt: null,
      },
      coverage: [],
    });
    const directory = mkdtempSync(join(tmpdir(), "held-app-"));
    const transfer = { app: true };
    let pin = await startObservers(transfer, directory);
    expect(pin.observers[0]).toMatchObject({ lastReportedSize: null });
    const sync = appSync.syncInstallation;
    const firstPage = Array.from({ length: 100 }, (_, i) => ({
      id: i + 1,
      full_name: i === 0 ? "team/repo" : "other/r" + String(i),
    }));
    let mode = "overflow";
    const requests: string[] = [];
    const spy = vi.spyOn(appSync, "syncInstallation").mockImplementation((database, input) =>
      sync(database, {
        ...input,
        github: {
          ...fake.deps,
          fetch: (url) =>
            Promise.resolve().then(() => {
              requests.push(url);
              if (mode === "unauthorized") return new Response(null, { status: 401 });
              if (mode === "forbidden") return new Response(null, { status: 403 });
              if (mode === "limited")
                return new Response(
                  new ReadableStream({
                    start(controller) {
                      controller.error(new Error("body disconnected"));
                    },
                  }),
                  { status: 429 },
                );
              if (mode === "unavailable") return new Response(null, { status: 503 });
              if (mode === "truncated") return new Response('{"repositories":[');
              if (mode === "duplicate")
                return Response.json({
                  total_count: 2,
                  repositories: [firstPage[0], { id: 1, full_name: "other/second" }],
                });
              if (mode === "invalid")
                return Response.json({
                  total_count: 1,
                  repositories: [{ id: 1, full_name: "invalid" }],
                });
              if (mode === "full")
                return Response.json({ total_count: 100, repositories: firstPage });
              if (mode === "malformed")
                return Response.json({
                  total_count: 2,
                  repositories: [firstPage[0], { id: "bad" }],
                });
              if (mode === "overflow")
                return Response.json(
                  {
                    total_count: 200,
                    repositories: url.includes("&page=2")
                      ? Array.from({ length: 100 }, (_, i) => ({
                          id: i + 102,
                          full_name: "other/r" + String(i + 102),
                        }))
                      : firstPage,
                  },
                  {
                    headers: {
                      link: '<https://api.github.com/installation/repositories?per_page=100&page=2>; rel="next"',
                    },
                  },
                );
              return Response.json({ total_count: 0, repositories: [] });
            }),
        },
      }),
    );
    const facts = {
      id: 73,
      targetLogin: "acme",
      targetType: "Organization",
      repositorySelection: "all",
      suspendedAt: null,
      permissions: { metadata: "read" },
    } as const;
    const installation = vi.spyOn(fake.minter, "getInstallation").mockResolvedValue(facts);
    const scan = () =>
      runObserverAction(db, "observer", {
        action: "scan",
        accountId: owner.accountId,
        integrationId: "installation",
        original: pin.original,
        runId: pin.runId,
      });
    const release = () =>
      withObserverJournal(directory, pin, "use", (state) =>
        db.transaction((tx) => checkObserverRelease(tx, state, transfer)),
      );
    try {
      for (const invalid of [
        null,
        { ...facts, permissions: undefined },
        { ...facts, suspensionExplicit: false },
        { ...facts, suspendedAt: verifiedAt },
      ]) {
        installation.mockResolvedValueOnce(invalid);
        expect(await scan()).toMatchObject({ status: "incomplete" });
      }
      expect(requests).toEqual([]);
      // An authenticated partial response must not be replayed against a new grant revision.
      const revision = must((await db.select().from(accountIntegrations))[0], "App").accessRevision;
      const change = async (value: number) =>
        db
          .update(accountIntegrations)
          .set({ accessRevision: value })
          .where(eq(accountIntegrations.id, "installation"));
      installation.mockImplementationOnce(async () => {
        await change(revision + 1);
        return facts;
      });
      await expect(scan()).rejects.toThrow("generation");
      expect((await readProjectRemote(db, remote))?.repositoryConflictRevision).toBeNull();
      await expect(freezeObservers(db, directory, transfer, pin)).rejects.toThrow("generation");
      await change(revision);
      const restart = async () => {
        pin = await freezeObservers(db, directory, transfer, pin);
        vi.stubEnv("UNC_OBSERVER_RUN", pin.runId);
      };
      await restart();
      mode = "empty";
      expect(await scan()).toMatchObject({ status: "incomplete" });
      await expect(release()).rejects.toThrow("contradiction");
      requests.length = 0;
      mode = "overflow";
      expect(await scan()).toMatchObject({ status: "incomplete" });
      expect(requests).toHaveLength(1);
      await expect(release()).rejects.toThrow();
      const marker = (await readProjectRemote(db, remote))?.repositoryConflictRevision;
      expect(marker).toBeTruthy();
      mode = "empty";
      expect(await scan()).toMatchObject({ status: "complete", unresolved: 0 });
      await release();
      await restart();
      mode = "malformed";
      expect(await scan()).toMatchObject({ status: "incomplete", unresolved: 1 });
      expect((await readProjectRemote(db, remote))?.repositoryConflictRevision).not.toBe(marker);
      for (const invalid of ["invalid", "duplicate"]) {
        mode = invalid;
        expect(await scan()).toMatchObject({ status: "incomplete" });
      }
      mode = "empty";
      expect(await scan()).toMatchObject({ status: "incomplete", unresolved: 1 });
      await expect(release()).rejects.toThrow();
      mode = "full";
      expect(await scan()).toMatchObject({ status: "complete" });
      await restart();
      mode = "empty";
      expect(await scan()).toMatchObject({ status: "complete" });
      await release();
      await restart();
      expect(pin.observers[0]).toMatchObject({ lastReportedSize: 0 });
      for (const refusal of ["unauthorized", "forbidden", "limited", "unavailable"]) {
        mode = refusal;
        expect(await scan()).toMatchObject({ status: "incomplete", unresolved: 0 });
        await expect(release()).rejects.toThrow();
        mode = "empty";
        expect(await scan()).toMatchObject({ status: "complete", unresolved: 0 });
        await release();
        await restart();
      }
      mode = "truncated";
      expect(await scan()).toMatchObject({ status: "incomplete", unresolved: 1 });
      mode = "unauthorized";
      expect(await scan()).toMatchObject({ status: "incomplete", unresolved: 1 });
      mode = "empty";
      expect(await scan()).toMatchObject({ status: "incomplete", unresolved: 1 });
      await expect(release()).rejects.toThrow();
      mode = "full";
      expect(await scan()).toMatchObject({ status: "complete" });
      await release();
      await first.query(
        "UPDATE github_app_installation_reconciles SET generation=generation+1 WHERE installation_id='73'",
      );
      await expect(release()).rejects.toThrow("generation");
      await first.query(
        "UPDATE account_integrations SET coverage=coverage || coverage WHERE id='installation'",
      );
      await expect(restart()).rejects.toThrow("over 100");
      await db.delete(accountIntegrations);
      await expect(freezeObservers(db, directory, transfer, pin)).rejects.toThrow();
    } finally {
      installation.mockRestore();
      spy.mockRestore();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("reclaims an interrupted check on a matched replica and dispatches only the original PAT read", async () => {
    const { db } = first;
    await first.query("delete from instance_settings where key='git_upgrade'");
    await db
      .update(projects)
      .set({
        repoUrl: root.repoUrl,
        defaultBranch: "main",
        gitProvider: "github",
        forgeRepoId: "42",
      })
      .where(eq(projects.id, owner.projectId));
    await seedProjectGitToken(db, owner);
    const receipt = await db.transaction(migrateStoppedGit);
    vi.stubEnv("UNC_OBSERVER_RUN", undefined);
    vi.stubGlobal("__gitUpgradeRun", undefined);
    setTestDb(db);
    try {
      installUpgradeHold(receipt.run);
      expect(maintenanceHttp("POST", "/api/trpc/reconcileObserver", "127.0.0.1")).toBe(false);
      await verifyUpgradeConnections(db);
      await first.query(`update projects set git_upgrade=git_upgrade || jsonb_build_object(
        'status','checking','attempt',gen_random_uuid(),'until',1) where id='one'`);
      let now = await db.transaction(observerInventory.observerClock);
      const clock = vi
        .spyOn(observerInventory, "observerClock")
        .mockImplementation(() => Promise.resolve(now));
      const blocker = await env.session("pat-dispatch");
      let refuse = true;
      let busy = true;
      const replica = await activationReplica(
        {},
        "lost PAT ACK",
        undefined,
        async (_, dispatch) => {
          if (refuse) {
            refuse = false;
            throw new CommandNotDispatchedError("Socket unavailable before dispatch");
          }
          if (busy) {
            busy = false;
            return blocker.db.transaction(async (tx) => {
              await tx.execute(sql`select id from projects where id='one' for update`);
              await dispatch();
            });
          }
          await dispatch();
        },
      );
      try {
        const scan = () =>
          replica.scan(async () => {
            await verifyUpgradeConnections(db);
            return {};
          });
        const pending = async () =>
          (await db.transaction((tx) => checkpoint(tx, receipt))).owners.find(
            (o) => o.id === owner.projectId,
          )?.connection;
        for (let i = 0; i < 2; i++) {
          await scan();
          expect(replica.ops).toEqual([]);
          expect(await pending()).toBeUndefined();
        }
        await scan();
        const lost = await pending();
        expect(lost?.reply).toBeUndefined();
        expect(lost?.drain).toBe(now + 180000);
        now += 179999;
        await scan();
        expect(replica.ops).toHaveLength(1);
        expect(await pending()).toEqual(lost);
        now++;
        await scan();
        expect(await pending()).toBeUndefined();
        expect(replica.ops).toEqual(
          Array(2).fill({
            type: "verifyGitPatRepository",
            expectedRepositoryId: "42",
            cutoverExpiry: true,
          }),
        );
        expect(
          await first.query("select git_upgrade->>'status' status from projects where id='one'"),
        ).toEqual([{ status: "verified" }]);
      } finally {
        clock.mockRestore();
        await replica.close();
      }
    } finally {
      vi.unstubAllGlobals();
      setTestDb(null);
    }
  }, 120_000);

  it("rechecks an existing PAT through the maintenance relay without adding a grant", async () => {
    const { db } = first;
    await first.query("delete from instance_settings where key='git_upgrade'");
    const pat = await seedGithubPat([
      { repoUrl: root.repoUrl, repoUrlKey: "github.com/team/repo", forgeRepoId: "42", verifiedAt },
    ]);
    await first.query(
      `update account_integrations set config=jsonb_set(config,'{owner,login}','"member"') where id=$1`,
      [pat.id],
    );
    const baseline = await db.transaction(migrateStoppedGit);
    vi.stubEnv("UNC_OBSERVER_RUN", undefined);
    vi.stubGlobal("__gitUpgradeRun", undefined);
    setTestDb(db);
    try {
      installUpgradeHold(baseline.run);
      const replica = await activationReplica({});
      try {
        await replica.scan(async () => {
          const stop = startUpgradeVerification(db);
          try {
            await stop.initial;
          } finally {
            stop();
          }
          return {};
        });
        expect(replica.ops).toEqual([
          { type: "verifyGitPatRepository", expectedRepositoryId: "42", cutoverExpiry: true },
        ]);
        const proof = await db.transaction(async (tx) =>
          verifyUpgradeClearance(tx, {
            baseline,
            holds: (await tx.select().from(projects).orderBy(projects.id)).flatMap((p) =>
              p.gitUpgrade ? [{ id: p.id, git_upgrade: p.gitUpgrade }] : [],
            ),
          }),
        );
        expect(proof).not.toBeNull();
        expect(
          await first.query(
            "select project_id from account_integration_projects where account_integration_id=$1",
            [pat.id],
          ),
        ).toEqual([]);
      } finally {
        await replica.close();
      }
    } finally {
      vi.unstubAllGlobals();
      setTestDb(null);
    }
  }, 120000);

  it(
    "observes then signs through the maintenance socket owner on automatic reconnect",
    () => automaticReconnect(),
    120000,
  );

  it.each(["gitlabBotCoverage", "branch_rules"] as const)(
    "refuses automatic %s when the final account lock clears at exclusive expiry",
    (op) => automaticReconnect(op),
    120000,
  );

  it(
    "accounts for an automatic bot inventory expiring before the first socket clock check",
    () => automaticReconnect("checkpoint"),
    120000,
  );

  it.each(["contention", "lost ACK", "settlement", "settlement at drain"] as const)(
    "accounts for an automatic GitLab inventory across replica %s",
    (failure) => automaticReconnect(failure),
    120000,
  );

  async function automaticReconnect(
    stall?:
      | "checkpoint"
      | "gitlabBotCoverage"
      | "branch_rules"
      | "contention"
      | "lost ACK"
      | "settlement"
      | "settlement at drain",
  ) {
    const { db } = first;
    const origin = "http://forge.example:444";
    const repoUrl = origin + "/Team/Repo.git";
    const effective = "https://forge.example:444/Team/Repo.git";
    await first.query("delete from instance_settings where key='git_upgrade'");
    const remote = await db.transaction((tx) =>
      insertProjectRemote(tx, { ...repo, gitProvider: "gitlab", repoUrl, origin }),
    );
    // The bot's complete inventory omits this same-host ungranted attachment.
    const sibling = await db.transaction((tx) =>
      insertProjectRemote(tx, {
        ...repo,
        projectId: "two",
        gitProvider: "gitlab",
        origin,
        repoUrl: origin + "/Team/Sibling.git",
        forgeRepoId: "43",
      }),
    );
    await seedGitlabBot(db, {
      ...owner,
      host: "forge.example:444",
      memberships: [
        {
          kind: "project",
          path: "team/repo",
          accessLevel: 40,
          projectId: "42",
          membershipExpiresAt: null,
        },
      ],
      grants: [owner.projectId],
    });
    await db.insert(remoteBranchRules).values({
      projectId: owner.projectId,
      remoteId: remote.id,
      branch: "policy/exact",
      forgeRepoId: "42",
      requiresSignedCommits: true,
      checkedAt: legacyAffirmative.checkedAt,
    });
    const baseline = await db.transaction(migrateStoppedGit);
    vi.stubEnv("UNC_OBSERVER_RUN", undefined);
    vi.stubGlobal("__gitUpgradeRun", undefined);
    setTestDb(db);
    const start = async () => {
      const stop = startUpgradeVerification(db);
      try {
        await stop.initial;
      } finally {
        stop();
      }
      return {};
    };
    const proof = () =>
      db.transaction(async (tx) =>
        verifyUpgradeClearance(tx, {
          baseline,
          holds: (await tx.select().from(projects).orderBy(projects.id)).flatMap((p) =>
            p.gitUpgrade ? [{ id: p.id, git_upgrade: p.gitUpgrade }] : [],
          ),
        }),
      );
    try {
      installUpgradeHold(baseline.run);
      await start();
      expect(await proof()).toBeNull();
      const startAt = await db.transaction(observerInventory.observerClock);
      let now = startAt;
      const clock = vi
        .spyOn(observerInventory, "observerClock")
        .mockImplementation(() => Promise.resolve(now));
      const blocker = await env.session("socket-blocker");
      let blocked = false;
      const acquired = Promise.withResolvers<boolean>();
      const release = Promise.withResolvers<boolean>();
      let holding: Promise<void> | undefined;
      const afterSend = stall === "settlement" || stall === "settlement at drain";
      const target =
        afterSend || stall === "checkpoint" || stall === "contention" ? "gitlabBotCoverage" : stall;
      const replica = await activationReplica(
        {},
        stall === "lost ACK" ? "dropped reply" : undefined,
        effective,
        async (op, dispatch) => {
          if (blocked || op.type !== target) return dispatch();
          if (stall === "contention" || afterSend) {
            if (afterSend) await dispatch();
            holding = blocker.db.transaction(async (tx) => {
              await tx.execute(sql`lock table project_git_remotes in share update exclusive mode`);
              acquired.resolve(true);
              await release.promise;
            });
            blocked = await Promise.race([acquired.promise, holding.then(() => false)]);
            if (!afterSend) await dispatch();
            return;
          }
          const { operation } = await blocker.db.transaction(async (tx) => {
            if (stall === "checkpoint") await serializeUpgrade(tx);
            else
              await tx.execute(sql`select id from accounts where id=${owner.accountId} for update`);
            const operation = dispatch();
            const pids = await env.waitUntilBlocked(first, { operation });
            blocked = pids.includes(blocker.pid);
            now = startAt + 120000;
            return { operation };
          });
          await operation;
        },
      );
      try {
        replica.setRule(false);
        try {
          await replica.scan(start);
          if (afterSend) {
            const held = await db.transaction((tx) => checkpoint(tx, baseline));
            expect(held.pending[0]?.reply).toMatchObject({
              accounted: true,
              complete: true,
              seen: [remote.id],
            });
            expect(held.scans[0]?.proof).toBeNull();
            now = startAt + (stall === "settlement at drain" ? 275000 : 15000);
          } else if (stall === "contention") {
            const held = await db.transaction((tx) => checkpoint(tx, baseline));
            expect(held.pending).toEqual([]);
            now = startAt + 275000;
          }
        } finally {
          release.resolve(true);
          await holding;
        }
        if (stall === "lost ACK") {
          expect(replica.ops.map((o) => o.type)).toEqual([
            "gitlabBotIdentity",
            "gitlabBotCoverage",
          ]);
          const held = await db.transaction((tx) => checkpoint(tx, baseline));
          expect(held.scans[0]?.unknown).toContain(sibling.id);
          expect(await proof()).toBeNull();
          return;
        }
        if (stall) {
          expect(blocked).toBe(true);
          expect(replica.ops.map((o) => o.type)).toEqual(
            target === "gitlabBotCoverage" && !afterSend
              ? ["gitlabBotIdentity"]
              : ["gitlabBotIdentity", "gitlabBotCoverage"],
          );
          expect(await proof()).toBeNull();
          const held = await db.transaction((tx) => checkpoint(tx, baseline));
          expect(baseline.observers[0]?.routes).toContain(sibling.id);
          expect(held.scans[0]?.unknown).toEqual([]);
          if (stall !== "settlement") replica.ops.length = 0;
          await replica.scan(start);
        }
        expect(replica.ops.map((o) => o.type)).toEqual([
          "gitlabBotIdentity",
          "gitlabBotCoverage",
          "branch_rules",
        ]);
        expect(replica.signingUrls).toEqual([effective]);
        if (stall === "settlement") {
          const settled = await db.transaction((tx) => checkpoint(tx, baseline));
          expect(settled.scans[0]?.proof).toMatchObject({ at: startAt, until: startAt + 120000 });
        }
        expect(await proof()).not.toBeNull();
        expect(maintenanceHttp("POST", "/api/trpc/reconcileObserver", "127.0.0.1")).toBe(false);
        expect(runtimeConnections.readyRuntimeSessions()).toHaveLength(0);
      } finally {
        clock.mockRestore();
        await replica.close();
      }
    } finally {
      vi.unstubAllGlobals();
      setTestDb(null);
    }
  }

  function activationReply(op: ProviderOperation, observed: boolean | null) {
    switch (op.type) {
      case "verifyGitPatRepository":
        return {
          gitProvider: "github",
          repoUrl: op.expectedRepositoryId === "43" ? other.repoUrl : root.repoUrl,
          repoId: op.expectedRepositoryId ?? "42",
          owner: { userId: "1", login: "member", email: null },
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
          membershipExpiresAt: null,
        };
      case "gitlabBotIdentity":
        return { userId: "901", bot: true, username: "svc", tokenExpiresAt: null };
      case "gitlabBotCoverage":
        return {
          memberships: [],
          writeEvidence: { canPush: true, tokenExpiresAt: null },
          paginationComplete: true,
          repositoryObservations: [],
        };
      case "branch_rules":
        return { requiresSignedCommits: observed };
      default:
        throw new Error("unexpected command");
    }
  }

  async function activationReplica(
    transfer: object,
    failure?:
      | "lost PAT ACK"
      | "dropped reply"
      | "disconnect after identity"
      | "group failure"
      | "secret unavailable",
    gitlabProject?: string,
    aroundFence?: (op: ProviderOperation, dispatch: () => Promise<void>) => Promise<void>,
  ) {
    const { db } = first;
    const { runtimeId } = await createTestRuntime(db, owner);
    const presence = {
      runtimeId,
      connectionId: crypto.randomUUID(),
      activeConnectionSeq: 1,
      ready: !process.env.UNC_OBSERVER_RUN,
      maintenanceRun: process.env.UNC_OBSERVER_RUN,
      capabilities: ["repository-bound-reads-v1"],
    };
    await db
      .update(runtimes)
      .set({
        status: "connected",
        activeConnectionId: presence.connectionId,
        activeConnectionSeq: presence.activeConnectionSeq,
        connectionLeaseAt: new Date(),
      })
      .where(eq(runtimes.id, runtimeId));
    const network = replicaTestNetwork();
    const socketOwnerTransport = new ReplicaTransport(network.endpoint().io);
    const ops: ProviderOperation[] = [];
    const signingUrls: string[] = [];
    let stealReservation = false;
    let observed: boolean | null = null;
    let gate: { reached: () => void; released: Promise<void> } | null = null;
    const ownerReplica = new RuntimeReplicaRouter(db, socketOwnerTransport, {
      sessions: () => [presence],
      validate: () => Promise.resolve(true),
      async send(request) {
        const { command, commandId } = request.message;
        if (command.type !== "ProviderOp") throw new Error("Unexpected activation command");
        // Execute the real relayed owner fence at the socket send boundary, then
        // supply the provider response. The operator process has no local socket.
        const ready = vi
          .spyOn(runtimeConnections, "localReadySessions")
          .mockReturnValue([presence]);
        try {
          const dispatch = async () => {
            await request.dispatchFence?.(() => ops.push(command.op));
          };
          if (aroundFence) await aroundFence(command.op, dispatch);
          else await dispatch();
        } finally {
          ready.mockRestore();
        }
        if (command.op.type === "branch_rules") signingUrls.push(command.repoUrl);
        if (stealReservation && command.op.type === "branch_rules")
          await first.query(
            "update remote_branch_rules set checked_at=checked_at+interval '1 second'",
          );
        if (failure === "secret unavailable" && command.op.type === "gitlabBotCoverage")
          return {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId,
            accepted: false,
            error: "secret_unavailable",
          };
        if (
          (failure === "dropped reply" && command.op.type === "gitlabBotCoverage") ||
          (failure === "lost PAT ACK" &&
            command.op.type === "verifyGitPatRepository" &&
            ops.length === 1)
        )
          throw new CommandAckLostError({
            runtimeId,
            commandId,
            commandType: command.type,
            dispatchedAt: new Date(),
            message: "Socket closed after dispatch",
          });
        const held = gate;
        gate = null;
        if (held) {
          held.reached();
          await held.released;
        }
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId,
          accepted: true,
          result: {
            ok: true,
            value:
              failure === "group failure" && command.op.type === "gitlabBotCoverage"
                ? { denied: "transient", observationsAccounted: true, repositoryObservations: [] }
                : gitlabProject && command.op.type === "gitlabBotCoverage"
                  ? {
                      memberships: [
                        {
                          kind: "project",
                          path: "team/repo",
                          projectId: "42",
                          accessLevel: 40,
                          membershipExpiresAt: null,
                        },
                      ],
                      writeEvidence: { canPush: true, tokenExpiresAt: null },
                      paginationComplete: true,
                      repositoryObservations: [
                        { gitProvider: "gitlab", repoUrl: gitlabProject, repoId: "42" },
                      ],
                    }
                  : activationReply(command.op, observed),
          },
        };
      },
    });
    await socketOwnerTransport.start();
    await ownerReplica.start();
    return {
      ops,
      signingUrls,
      async scan(work: () => Promise<object>) {
        const transport = new ReplicaTransport(network.endpoint().io);
        const client = new RuntimeReplicaRouter(db, transport, {
          sessions: () => [],
          validate: () => Promise.resolve(false),
          send: () => Promise.reject(new Error()),
        });
        await transport.start();
        await client.start();
        if (failure === "disconnect after identity") {
          const send = client.send.bind(client);
          vi.spyOn(client, "send").mockImplementationOnce(async (request) => {
            const ack = await send(request);
            installRuntimeReplicaPort(undefined);
            return ack;
          });
        }
        installRuntimeReplicaPort(client);
        try {
          return await work();
        } finally {
          installRuntimeReplicaPort(undefined);
          await client.close();
          await transport.close();
        }
      },
      setRule(value: boolean) {
        observed = value;
      },
      /** Hold the next provider reply after its fence: `reached` once sent, answered on `release`. */
      hold() {
        const reached = barrier();
        const released = barrier();
        gate = {
          reached: () => {
            reached.release();
          },
          released: released.wait,
        };
        return {
          reached: reached.wait,
          release: () => {
            released.release();
          },
        };
      },
      activate(required: boolean | null, steal = false) {
        stealReservation = steal;
        observed = required;
        const file = join(
          must(process.env.UNC_OBSERVER_DIR, "activation directory"),
          "transfer.json",
        );
        writeFileSync(file, JSON.stringify(transfer), { mode: 0o600 });
        return activateSignedPolicy(
          db,
          ["activate", file, "--activation-ingress-held"],
          new ReplicaTransport(network.endpoint().io),
        );
      },
      async close() {
        await ownerReplica.close();
        await socketOwnerTransport.close();
        await db
          .update(runtimes)
          .set({ status: "disconnected", activeConnectionId: null, connectionLeaseAt: null })
          .where(eq(runtimes.id, runtimeId));
      },
    };
  }

  function stoppedRelease(scratch: string, transfer: object) {
    return (receipts: JsonValue) => {
      const file = join(scratch, "release.json");
      writeFileSync(file, JSON.stringify({ transfer, receipts }), { mode: 0o600 });
      return new Promise<{ status: number | string | null; stdout: string; stderr: string }>(
        (resolve) => {
          execFile(
            "pnpm",
            [
              "exec",
              "tsx",
              "scripts/git-signed-policy-cutover.ts",
              "release",
              file,
              "--writers-stopped",
            ],
            { encoding: "utf8", timeout: 30_000, env: { ...process.env, DATABASE_URL: env.url } },
            (error, stdout, stderr) => {
              resolve({ status: error ? (error.code ?? null) : 0, stdout, stderr });
            },
          );
        },
      );
    };
  }

  it.each(["no credential", "App permission"] as const)(
    "retains exact true only on settled access refusal: %s",
    async (access) => {
      const { db } = first;
      const remote = await db.transaction((tx) =>
        insertProjectRemote(tx, { ...repo, repoUrl: root.repoUrl }),
      );
      await db.insert(remoteBranchRules).values({
        projectId: owner.projectId,
        remoteId: remote.id,
        branch: repo.defaultBranch,
        forgeRepoId: "42",
        requiresSignedCommits: true,
        checkedAt: legacyAffirmative.checkedAt,
      });
      const capture = await offlineSignedPolicy(db, [], "capture");
      const transfer = transferSchema.parse(
        await offlineSignedPolicy(db, { kind: "attached", capture }, "preflight"),
      );
      await offlineSignedPolicy(db, transfer, "verify");
      const directory = mkdtempSync(join(tmpdir(), "held-access-"));
      const fake = createFakeGithubApp();
      if (access === "App permission") {
        stubFakeGithubAppEnv(vi.stubEnv);
        fake.install(73, { repos: [{ id: 42, fullName: "team/repo" }] });
        fake.setIntercept((request) => {
          if (request.path === "/app/installations/73")
            return Response.json({
              id: 73,
              account: { login: "acme", type: "Organization" },
              repository_selection: "all",
              suspended_at: null,
              permissions: {
                metadata: "read",
                contents: "write",
                workflows: "write",
                pull_requests: "write",
              },
            });
          if (request.path.endsWith("/access_tokens") && request.body.includes("administration"))
            return Response.json({}, { status: 422 });
          return undefined;
        });
        const sync = appSync.syncInstallation;
        vi.spyOn(appSync, "syncInstallation").mockImplementation((database, input) =>
          sync(database, { ...input, github: fake.deps }),
        );
        vi.spyOn(getForgeTokenMinter(), "mintInstallationToken").mockImplementation(
          fake.minter.mintInstallationToken.bind(fake.minter),
        );
        vi.spyOn(getForgeTokenMinter(), "getInstallation").mockImplementation(
          fake.minter.getInstallation.bind(fake.minter),
        );
        await db.insert(accountIntegrations).values({
          id: "installation",
          accountId: owner.accountId,
          provider: "github_app",
          externalId: "73",
          displayName: "installation",
          accessMode: "all_projects",
          config: {
            targetLogin: "acme",
            targetType: "Organization",
            repositorySelection: "all",
            suspendedAt: null,
            boundByUserId: null,
            coverageSyncedAt: null,
          },
          coverage: [],
        });
      }
      const pin = await startObservers(transfer, directory);
      const release = stoppedRelease(directory, transfer);
      const replica = await activationReplica(transfer);
      try {
        if (access === "App permission")
          expect(
            await runObserverAction(db, "observer", {
              action: "scan",
              accountId: owner.accountId,
              integrationId: "installation",
              runId: pin.runId,
              original: pin.original,
            }),
          ).toMatchObject({ status: "complete" });
        expect((await release([])).stderr).toContain("signing completion");
        const generations = () =>
          first.query("select generation from github_app_installation_reconciles");
        const before = await generations();
        expect(await replica.activate(false)).toEqual([]);
        if (access === "App permission") {
          expect(fake.requests.some((r) => r.body.includes("administration"))).toBe(true);
          expect(fake.requests.at(-1)?.path).toBe("/app/installations/73");
        }
        expect(await generations()).toEqual(before);
        expect(replica.ops).toEqual([]);
        const checked = await release([]);
        expect(checked.status, checked.stderr).toBe(0);
        expect((await db.select().from(remoteBranchRules))[0]?.requiresSignedCommits).toBe(true);
      } finally {
        vi.restoreAllMocks();
        await replica.close();
        rmSync(directory, { recursive: true, force: true });
      }
    },
    120_000,
  );

  it("transfers exact affirmative policy after legacy conversion without changing its manifest baseline rules", async () => {
    const { db } = first;
    const broker = new LocalKbsBroker(db);
    const kid = (await broker.publicKey(owner.accountId)).kid;
    await db.transaction((tx) => broker.rotateAccountKey(tx, owner.accountId));
    const { manifest } = await populated();
    await db
      .insert(projectBranchRules)
      .values([
        legacyAffirmative,
        { ...legacyAffirmative, branch: "main", requiresSignedCommits: false },
        { ...legacyAffirmative, branch: "unknown", requiresSignedCommits: null },
      ]);
    const capture = await offlineSignedPolicy(db, [originalProof], "capture");
    const { baseline } = await offlineBackfill(db, manifest, dry);
    const entry = { kind: "legacy", capture, manifest, manifestBaseline: baseline };
    await expect(offlineSignedPolicy(db, entry, "preflight")).rejects.toThrow("missing checkpoint");
    await offlineBackfill(db, manifest, { mode: "apply", baseline, cutoverReady: true });
    const verify = { mode: "verify", baseline } as const;
    await offlineBackfill(db, manifest, verify);
    const transfer = await offlineSignedPolicy(db, entry, "preflight");
    const remote = must(await originalWebhookRemote(db, owner), "converted origin");
    expect(await offlineSignedPolicy(db, transfer, "apply")).toEqual({ verified: 1 });
    expect(await offlineSignedPolicy(db, transfer, "apply")).toEqual({ verified: 1 });
    expect(await offlineSignedPolicy(db, transfer, "verify")).toEqual({ verified: 1 });
    expect(await db.select().from(remoteBranchRules)).toEqual([
      {
        projectId: owner.projectId,
        remoteId: remote.id,
        forgeRepoId: "42",
        branch: legacyAffirmative.branch,
        requiresSignedCommits: true,
        checkedAt: legacyAffirmative.checkedAt,
        readError: null,
      },
    ]);
    await expect(offlineBackfill(db, manifest, verify)).rejects.toThrow("baseline");

    const scratch = mkdtempSync(join(tmpdir(), "signed-policy-release-"));
    const botId = await seedGitlabBot(db, { ...owner, memberships: [], grants: [] });
    await db.insert(roles).values({
      id: "cold-role",
      projectId: owner.projectId,
      name: "cold",
      description: "",
      systemPrompt: "",
      agent: { type: "claude", model: "sonnet" },
    });
    let pin = await startObservers(transferSchema.parse(transfer), scratch);
    const replica = await activationReplica(transfer);
    const release = stoppedRelease(scratch, transfer);
    try {
      expect((await release([])).status).toBe(1);
      const input = {
        action: "scan" as const,
        runId: pin.runId,
        original: pin.original,
        accountId: owner.accountId,
        integrationId: must(
          pin.observers.find((o) => o.provider === "git_pat"),
          "PAT",
        ).id,
      };
      const caller = appRouter.createCaller({
        db,
        session: { user: { id: "observer" }, session: {} },
      } as never);
      vi.stubEnv("UNC_GIT_MAINTENANCE", "fenced");
      await startScheduler().stop();
      await expect(caller.reconcileObserver(input)).rejects.toThrow("blocked");
      vi.stubEnv("UNC_GIT_MAINTENANCE", "activation");
      await expect(caller.reconcileObserver({ ...input, accountId: "wrong" })).rejects.toThrow(
        "blocked",
      );
      await expect(
        caller.reconcileObserver({ ...input, runId: crypto.randomUUID() }),
      ).rejects.toThrow("blocked");
      expect(await replica.scan(() => caller.reconcileObserver(input))).toMatchObject({
        status: "complete",
      });
      expect(replica.ops.shift()).toMatchObject({
        type: "verifyGitPatRepository",
        cutoverExpiry: true,
      });
      const botResult = await replica.scan(() =>
        runObserverAction(db, "observer", { ...input, integrationId: botId }),
      );
      expect(replica.ops.shift()).toMatchObject({ type: "gitlabBotIdentity" });
      expect(replica.ops.shift()).toMatchObject({
        type: "gitlabBotCoverage",
        cutoverPagination: true,
      });
      expect(botResult).toMatchObject({ status: "complete" });
      expect((await release([])).stderr).toContain("signing completion");
      expect(await replica.activate(true)).toEqual([]);
      expect((await release([])).status).toBe(0);
      expect(replica.ops.shift()).toMatchObject({ type: "branch_rules" });
      await expect(replica.activate(true, true)).rejects.toThrow();
      expect(replica.ops.shift()).toMatchObject({ type: "branch_rules" });
      expect((await release([])).stderr).toContain("signing completion");
      await expect(replica.activate(null)).rejects.toThrow("signing observation incomplete");
      expect(replica.ops).toHaveLength(1);
      const held = await release([]);
      expect(held.status, held.stderr).toBe(1);
      expect(held.stderr).toContain("not definitively superseded");

      const receipts = await replica.activate(false);
      expect(receipts).toMatchObject([
        {
          ...owner,
          remoteId: remote.id,
          forgeRepoId: "42",
          branch: originalProof.branch,
          requiresSignedCommits: false,
        },
      ]);
      const allowed = await release(receipts);
      expect(allowed.status, allowed.stderr).toBe(0);
      expect(JSON.parse(allowed.stdout)).toMatchObject({ verified: 1, runId: pin.runId });
      expect(replica.ops).toEqual(
        Array.from({ length: 2 }, () => ({
          type: "branch_rules",
          branch: originalProof.branch,
          expectedRepositoryId: "42",
        })),
      );
    } finally {
      await replica.close();
    }

    let observed: boolean | null = null;
    pin = await freezeObservers(db, scratch, transferSchema.parse(transfer), pin);
    vi.stubEnv("UNC_OBSERVER_RUN", pin.runId);
    // Redis-free: the opt-in app signal enters the same worker that physically
    // owns the admitted runtime WebSocket, and publishes only completed receipts.
    const { runtimeId: localRuntimeId, apiKey } = await createTestRuntime(db, owner);
    const runtime = await env.session("local activation socket");
    setTestDb(runtime.db);
    let server = await startRuntimeWsTestServer();
    const directory = realpathSync(scratch);
    const receiptFile = join(directory, "activation-false-receipts.json");
    writeFileSync(join(directory, "transfer.json"), JSON.stringify(transfer), { mode: 0o600 });
    const dispose = await installSignedPolicyActivationSignal(db, directory);
    const localOps: ProviderOperation[] = [];
    const sent: ControlPlaneToRuntimeMessage[] = [];
    const streamEpoch = crypto.randomUUID();
    const capturedAt = new Date().toISOString();
    const retained = signalEnvelope({ type: "ClaudeUsageReport", capturedAt });
    const startup = async (ordinary = false) => {
      const [current] = await db.select().from(runtimes).where(eq(runtimes.id, localRuntimeId));
      expect(current?.storeKeyKid).toBe(kid);
      expect(current?.connectedAt).toEqual(ordinary ? expect.any(Date) : null);
      const [key] = await db.select().from(accountKeys).where(eq(accountKeys.id, kid));
      expect(key?.resealDueAt).toEqual(ordinary ? expect.any(Date) : null);
      const [role] = await db.select().from(roles).where(eq(roles.id, "cold-role"));
      expect(role?.agent.model).toBe(ordinary ? "opus" : "sonnet");
      expect(
        await db
          .select()
          .from(runtimeSignalReceipts)
          .where(eq(runtimeSignalReceipts.signalId, retained.signalId)),
      ).toHaveLength(ordinary ? 1 : 0);
      if (ordinary) expect(current?.lastUsage).toMatchObject({ claude: { capturedAt } });
      else expect(current?.lastUsage).toBeNull();
    };
    const connect = async () => {
      const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws/runtime`);
      await new Promise<void>((resolve, reject) => {
        ws.once("open", resolve);
        ws.once("error", reject);
      });
      ws.send(
        JSON.stringify(
          signalEnvelope({
            type: "Handshake",
            store: { encrypted: true, tokenKid: kid },
            connectionId: crypto.randomUUID(),
            runtimeId: localRuntimeId,
            instanceId: crypto.randomUUID(),
            apiKey,
            version: "test",
            availableAdapters: [
              { id: "claude", name: "Claude", models: [{ id: "opus", efforts: [] }] },
            ],
            capabilities: ["repository-bound-reads-v1"],
          }),
        ),
      );
      await ws.waitForAdmission();
      const authority = must(authorityForRuntime(localRuntimeId), "ready local socket");
      ws.send(
        JSON.stringify(
          signalEnvelope(
            activeAgentsSignal([], authority.connectionId, {
              streamEpoch,
              stateSequenceHighWater: 17,
            }),
          ),
        ),
      );
      ws.send(JSON.stringify(retained));
      await socketCheckpoint(ws);
      await server.settle();
      return { ws, authority };
    };
    try {
      const { ws, authority } = await connect();
      await startup();
      await startScheduler().stop();
      expect(maintenanceHttp("GET", "/api/health", "127.0.0.1")).toBe(true);
      expect(maintenanceHttp("GET", "/api/health", "172.20.0.2")).toBe(false);
      expect(maintenanceHttp("POST", "/api/trpc/reconcileObserver?batch=1", "127.0.0.1")).toBe(
        false,
      );
      expect(runtimeConnections.localReadySessions(pin.runId)).toHaveLength(1);
      expect(runtimeConnections.localReadySessions()).toHaveLength(0);
      expect(
        await first.query("select * from runtime_state_stream_cursors where runtime_id=$1", [
          localRuntimeId,
        ]),
      ).toHaveLength(0);
      let refuse = true;
      ws.on("message", (data) => {
        const bytes = Buffer.isBuffer(data)
          ? data
          : Array.isArray(data)
            ? Buffer.concat(data)
            : Buffer.from(data);
        const frame = controlPlaneToRuntimeMessageSchema.safeParse(
          JSON.parse(bytes.toString("utf8")),
        );
        if (!frame.success || frame.data.command.type !== "ProviderOp") return;
        sent.push(frame.data);
        localOps.push(frame.data.command.op);
        ws.send(
          JSON.stringify({
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: frame.data.commandId,
            accepted: true,
            result: {
              ok: true,
              value:
                refuse && frame.data.command.op.type === "gitlabBotCoverage"
                  ? { denied: "transient", observationsAccounted: true, repositoryObservations: [] }
                  : activationReply(frame.data.command.op, observed),
            },
          }),
        );
      });
      expect(
        await runObserverAction(db, "observer", {
          action: "scan",
          accountId: owner.accountId,
          integrationId: botId,
          original: pin.original,
          runId: pin.runId,
        }),
      ).toMatchObject({ status: "incomplete", unresolved: 0 });
      expect(localOps.splice(0).map((op) => op.type)).toEqual([
        "gitlabBotIdentity",
        "gitlabBotCoverage",
      ]);
      refuse = false;
      for (const row of pin.observers) {
        expect(
          await runObserverAction(db, "observer", {
            action: "scan",
            accountId: row.accountId,
            integrationId: row.id,
            original: pin.original,
            runId: pin.runId,
          }),
        ).toMatchObject({ status: "complete" });
      }
      expect(
        localOps
          .splice(0)
          .map((op) => op.type)
          .sort(),
      ).toEqual(["gitlabBotCoverage", "gitlabBotIdentity", "verifyGitPatRepository"]);
      const staleSend = () =>
        runtimeConnections.sendCommandWithAckLocal(
          localRuntimeId,
          must(sent[0], "observed provider frame"),
          1000,
          undefined,
          authority,
        );
      await expect(staleSend()).rejects.toThrow("Ordinary dispatch held");
      const localActivate = async (required: boolean | null) => {
        observed = required;
        rmSync(receiptFile, { force: true });
        process.kill(process.pid, "SIGUSR2");
        await vi.waitFor(
          () => {
            expect(existsSync(receiptFile)).toBe(true);
          },
          { timeout: 10_000 },
        );
        return z.json().parse(JSON.parse(readFileSync(receiptFile, "utf8")));
      };
      const retainedReceipts = await localActivate(true);
      expect(retainedReceipts).toEqual([]);
      expect((await release(retainedReceipts)).status).toBe(0);
      const dischargedReceipts = await localActivate(false);
      expect(dischargedReceipts).toMatchObject([
        {
          ...owner,
          remoteId: remote.id,
          forgeRepoId: "42",
          branch: originalProof.branch,
          requiresSignedCommits: false,
        },
      ]);
      ws.send(JSON.stringify(signalEnvelope({ type: "RuntimeDraining" })));
      await vi.waitFor(() => {
        expect(runtimeConnections.localReadySessions(pin.runId)).toHaveLength(0);
      });
      expect(ws.readyState).toBe(1);
      expect(
        runtimeConnections.localRuntimePresence().find((p) => p.runtimeId === localRuntimeId)
          ?.maintenanceRun,
      ).toBeUndefined();
      await expect(staleSend()).rejects.toThrow(/draining/i);
      expect(localOps).toEqual(
        Array.from({ length: 2 }, () => ({
          type: "branch_rules",
          branch: originalProof.branch,
          expectedRepositoryId: "42",
        })),
      );
      dispose();
      const stopHeld = async (session: typeof authority) => {
        runtimeConnections.rejectPendingCommandsForRuntime(localRuntimeId);
        expect(await closeRuntimeSession(db, localRuntimeId, session)).toBe("released");
        await server.close();
      };
      await stopHeld(authority);
      const allowed = await release(dischargedReceipts);
      expect(allowed.status, allowed.stderr).toBe(0);
      const check = z
        .object({
          original: z.literal(pin.original),
          runId: z.literal(pin.runId),
          checkedAt: z.iso.datetime(),
          validUntil: z.iso.datetime(),
        })
        .parse(JSON.parse(allowed.stdout));
      vi.stubEnv("UNC_GIT_MAINTENANCE", "fenced");
      for (const name of ["UNC_OBSERVER_DIR", "UNC_OBSERVER_RUN", "UNC_OBSERVER_ORIGINAL"])
        vi.stubEnv(name, undefined);
      server = await startRuntimeWsTestServer();
      const fenced = await connect();
      expect(fenced.authority.connectionId).not.toBe(authority.connectionId);
      const deadline = Date.parse(check.validUntil);
      const checked = Date.parse(check.checkedAt);
      const switchAt = (utc: number) => {
        requireObserverWindow(checked, deadline, utc + 1000);
      };
      expect(() => {
        switchAt(deadline - 1000);
      }).toThrow("expired");
      await startup();
      expect(runtimeConnections.localReadySessions()).toHaveLength(0);
      switchAt(checked);
      await stopHeld(fenced.authority);
      vi.stubEnv("UNC_GIT_MAINTENANCE", undefined);
      server = await startRuntimeWsTestServer();
      const normal = await connect();
      expect(normal.authority.connectionId).not.toBe(fenced.authority.connectionId);
      await startup(true);
      normal.ws.send(JSON.stringify(retained));
      await socketCheckpoint(normal.ws);
      await server.settle();
      await startup(true);
    } finally {
      dispose();
      await server.close();
      setTestDb(null);
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 120_000);

  it.each(["converted HTTP", "attached HTTP", "attached HTTPS"] as const)(
    "signs the exact GitLab pin over HTTPS without rewriting it: %s",
    async (entry) => {
      const { db } = first;
      const converted = entry === "converted HTTP";
      const secure = entry === "attached HTTPS";
      const origin = secure ? "https://forge.example:444" : "http://forge.example:444";
      const repoUrl = origin + "/Team/Repo.git";
      const effective = "https://forge.example:444/Team/Repo.git";
      const identity = { repoUrl, gitProvider: "gitlab" as const, forgeRepoId: "42" };
      const integrationId = await seedGitlabBot(db, {
        ...owner,
        host: "forge.example:444",
        memberships: [],
        grants: [owner.projectId],
      });
      const prepareTransfer = async () => {
        if (converted) {
          await db
            .update(projects)
            .set({ ...identity, defaultBranch: repo.defaultBranch })
            .where(eq(projects.id, owner.projectId));
          await db.insert(projectBranchRules).values({
            ...legacyAffirmative,
            repoUrl,
            gitProvider: identity.gitProvider,
            branch: repo.defaultBranch,
          });
          const capture = await offlineSignedPolicy(
            db,
            [{ ...originalProof, ...identity, branch: repo.defaultBranch }],
            "capture",
          );
          const current = { ...identity, origin, verifiedAt, webhookId: null, pat: null };
          const manifest = {
            snapshotId: "http-backup",
            snapshotAt: verifiedAt,
            projects: [{ ...owner, current, code: [] }, empty],
          };
          const { baseline } = await offlineBackfill(db, manifest, dry);
          await offlineBackfill(db, manifest, { mode: "apply", baseline, cutoverReady: true });
          await offlineBackfill(db, manifest, { mode: "verify", baseline });
          return { kind: "legacy", capture, manifest, manifestBaseline: baseline };
        }
        const remote = await db.transaction((tx) =>
          insertProjectRemote(tx, { ...repo, ...identity, origin }),
        );
        await db.insert(remoteBranchRules).values({
          projectId: owner.projectId,
          remoteId: remote.id,
          branch: repo.defaultBranch,
          forgeRepoId: "42",
          requiresSignedCommits: true,
          checkedAt: legacyAffirmative.checkedAt,
        });
        return { kind: "attached", capture: await offlineSignedPolicy(db, [], "capture") };
      };
      const transfer = transferSchema.parse(
        await offlineSignedPolicy(db, await prepareTransfer(), "preflight"),
      );
      await offlineSignedPolicy(db, transfer, "apply");
      await offlineSignedPolicy(db, transfer, "verify");
      const remote = must((await db.select().from(projectGitRemotes))[0], "transferred remote");
      const ref = { ...owner, remoteId: remote.id };
      const directory = mkdtempSync(join(tmpdir(), "held-http-"));
      const pin = await startObservers(transfer, directory);
      const replica = await activationReplica(transfer, undefined, effective);
      try {
        expect(
          await replica.scan(() =>
            runObserverAction(db, "observer", {
              action: "scan",
              accountId: owner.accountId,
              integrationId,
              original: pin.original,
              runId: pin.runId,
            }),
          ),
        ).toMatchObject({ status: "complete" });
        const ordinary = remoteConnection.remoteBranchRuleSelection(db, ref);
        if (secure) expect((await ordinary).anchor?.purpose).toBe("automation");
        else await expect(ordinary).rejects.toThrow();
        const receipts = await replica.activate(converted);
        expect(replica.signingUrls).toEqual([effective]);
        expect(replica.ops.at(-1)).toMatchObject({
          type: "branch_rules",
          branch: repo.defaultBranch,
          expectedRepositoryId: "42",
        });
        if (converted) {
          expect(receipts).toEqual([]);
          expect((await db.select().from(remoteBranchRules))[0]?.requiresSignedCommits).toBe(true);
        } else
          expect(receipts).toMatchObject([
            { ...ref, branch: repo.defaultBranch, forgeRepoId: "42", requiresSignedCommits: false },
          ]);
        const allowed = await stoppedRelease(directory, transfer)(receipts);
        expect(allowed.status, allowed.stderr).toBe(0);
        expect((await readProjectRemote(db, remote))?.repoUrl).toBe(repoUrl);
      } finally {
        await replica.close();
        rmSync(directory, { recursive: true, force: true });
      }
    },
    120_000,
  );

  it("holds release for an unreadable second remote with no scalar rule until exact settlement", async () => {
    const { db } = first;
    const remote = await db.transaction(async (tx) => {
      await insertProjectRemote(tx, repo);
      return insertProjectRemote(tx, other);
    });
    const { forgeRepoId, repoUrl, defaultBranch: branch } = other;
    const pat = await seedGithubPat([
      {
        repoUrl,
        forgeRepoId,
        repoUrlKey: repositoryCoordinates(repoUrl).repoUrlKey,
        verifiedAt: new Date().toISOString(),
      },
    ]);
    await db.insert(accountIntegrationProjects).values({ ...owner, accountIntegrationId: pat.id });
    const key = { projectId: owner.projectId, remoteId: remote.id, forgeRepoId, branch };
    await db.insert(remoteBranchRules).values({
      ...key,
      requiresSignedCommits: true,
      checkedAt: legacyAffirmative.checkedAt,
    });
    const capture = await offlineSignedPolicy(db, [], "capture");
    const transfer = await offlineSignedPolicy(db, { kind: "attached", capture }, "preflight");
    const release = (receipts: JsonValue) =>
      offlineSignedPolicy(db, { transfer, receipts }, "release");
    for (const step of ["apply", "verify"] as const)
      expect(await offlineSignedPolicy(db, transfer, step)).toEqual({ verified: 1 });
    expect(await release([])).toEqual({ verified: 1 });
    const directory = mkdtempSync(join(tmpdir(), "attached-transfer-"));
    const pin = await startObservers(transferSchema.parse(transfer), directory);
    const replica = await activationReplica(transfer);
    try {
      expect(
        await replica.scan(() =>
          runObserverAction(db, "observer", {
            action: "scan",
            accountId: owner.accountId,
            integrationId: pat.id,
            original: pin.original,
            runId: pin.runId,
          }),
        ),
      ).toMatchObject({ status: "complete" });
      replica.ops.length = 0;
      await expect(replica.activate(null)).rejects.toThrow("signing observation incomplete");
      await expect(release([])).rejects.toThrow("not definitively superseded");
      const receipts = await replica.activate(false);
      expect(replica.ops).toEqual(
        Array.from({ length: 2 }, () => ({
          type: "branch_rules",
          branch,
          expectedRepositoryId: forgeRepoId,
        })),
      );
      const [settled] = await first.query<{ stamp: string }>(
        `select to_char(checked_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as stamp from remote_branch_rules where requires_signed_commits is false`,
      );
      expect(receipts).toEqual([
        { ...owner, ...key, requiresSignedCommits: false, checkedAt: settled?.stamp },
      ]);
      await expect(release([])).rejects.toThrow("not definitively superseded");
      expect(await release(receipts)).toEqual({ verified: 1 });
    } finally {
      rmSync(directory, { recursive: true, force: true });
      await replica.close();
    }
  }, 120_000);

  it("holds a stopped release settlement to its own reservation through a superseding Recheck", async () => {
    const { db } = first;
    const remote = await db.transaction(async (tx) => {
      await insertProjectRemote(tx, repo);
      return insertProjectRemote(tx, other);
    });
    const { forgeRepoId, repoUrl, defaultBranch: branch } = other;
    const pat = await seedGithubPat([
      {
        repoUrl,
        forgeRepoId,
        repoUrlKey: repositoryCoordinates(repoUrl).repoUrlKey,
        verifiedAt: new Date().toISOString(),
      },
    ]);
    await db.insert(accountIntegrationProjects).values({ ...owner, accountIntegrationId: pat.id });
    const key = { projectId: owner.projectId, remoteId: remote.id, forgeRepoId, branch };
    await db.insert(remoteBranchRules).values({
      ...key,
      requiresSignedCommits: true,
      checkedAt: legacyAffirmative.checkedAt,
    });
    const capture = await offlineSignedPolicy(db, [], "capture");
    const transfer = await offlineSignedPolicy(db, { kind: "attached", capture }, "preflight");
    const release = (receipts: JsonValue) =>
      offlineSignedPolicy(db, { transfer, receipts }, "release");
    for (const step of ["apply", "verify"] as const)
      expect(await offlineSignedPolicy(db, transfer, step)).toEqual({ verified: 1 });
    const stored = async () =>
      (
        await db
          .select({ required: remoteBranchRules.requiresSignedCommits })
          .from(remoteBranchRules)
          .where(
            and(eq(remoteBranchRules.remoteId, remote.id), eq(remoteBranchRules.branch, branch)),
          )
      )[0]?.required;
    const directory = mkdtempSync(join(tmpdir(), "superseded-release-"));
    const pin = await startObservers(transferSchema.parse(transfer), directory);
    const replica = await activationReplica(transfer);
    const checker = await env.session("recheck");
    try {
      expect(
        await replica.scan(() =>
          runObserverAction(db, "observer", {
            action: "scan",
            accountId: owner.accountId,
            integrationId: pat.id,
            original: pin.original,
            runId: pin.runId,
          }),
        ),
      ).toMatchObject({ status: "complete" });
      replica.ops.length = 0;
      // A Recheck reserves while the release's read is out: the release's
      // clear cannot commit, so activation fails without a receipt and the
      // veto stays.
      const superseded = replica.hold();
      const activation = replica.activate(false);
      await superseded.reached;
      const rules = heldRuleProvider();
      vi.spyOn(remoteCredentials, "createRemoteProvider").mockImplementationOnce(() =>
        Promise.resolve(rules.provider as never),
      );
      const recheck = recheckEditorBranchSigningRule(
        checker.db,
        { ...owner, remoteId: remote.id },
        branch,
      );
      (await rules.next()).answer(null);
      (await rules.next(recheck)).fail(ruleReadTimeout());
      await expect(recheck).resolves.toEqual({
        requiresSignedCommits: true,
        signingRuleObserved: false,
      });
      superseded.release();
      await expect(activation).rejects.toBeInstanceOf(CoverageChangedError);
      expect(await stored()).toBe(true);

      // A held release read that keeps its reservation commits the clear; its
      // receipt passes the strict release schema.
      const held = replica.hold();
      const settling = replica.activate(false);
      await held.reached;
      held.release();
      const receipts = await settling;
      expect(receipts).toMatchObject([{ ...owner, ...key, requiresSignedCommits: false }]);
      expect(await release(z.json().parse(JSON.parse(JSON.stringify(receipts))))).toEqual({
        verified: 1,
      });
      expect(await stored()).toBe(false);
      expect(replica.ops).toHaveLength(2);
    } finally {
      vi.restoreAllMocks();
      rmSync(directory, { recursive: true, force: true });
      await replica.close();
    }
  }, 120_000);

  /**
   * Remote A (the default) and B, both covered by one PAT, with B's own
   * default `main`; tasks pinned to B. A start check and Rechecks of B/topic
   * through held rule reads.
   */
  async function pinnedPairFixture() {
    const { db } = first;
    await first.query(
      "insert into users(id,name,email) values ('member','member','member@example.org')",
    );
    await db.insert(members).values({
      id: "pair-member",
      organizationId: owner.accountId,
      userId: "member",
      role: "owner",
      createdAt: new Date(),
    });
    await first.query(
      "insert into roles(id,project_id,name,description,system_prompt,agent) values ('role','one','role','','','{}')",
    );
    await first.query(
      "insert into workflows(id,project_id,name,coordinator_role_id) values ('workflow','one','workflow','role')",
    );
    const [a, b] = await db.transaction(async (tx) => [
      await insertProjectRemote(tx, repo),
      await insertProjectRemote(tx, { ...other, defaultBranch: "main" }),
    ]);
    expect([a.isDefault, b.isDefault]).toEqual([true, false]);
    const coverage = [a, b].map(({ repoUrl, repoUrlKey, forgeRepoId }) => ({
      repoUrl,
      repoUrlKey,
      forgeRepoId: must(forgeRepoId, "forge repository id"),
      verifiedAt: new Date().toISOString(),
    }));
    const pat = await seedGithubPat(coverage);
    await db.insert(accountIntegrationProjects).values({ ...owner, accountIntegrationId: pat.id });
    let number = 0;
    async function task(kind: "goal" | "regular", baseBranch: string) {
      number += 1;
      const id = ulid();
      await createTaskWithLifecycle(db, {
        task: withTaskExecutionPolicy({
          id,
          projectId: owner.projectId,
          number,
          slug: `pair-${String(number)}`,
          kind,
          workflowId: "workflow",
          title: "Pair",
          content: "",
          createdBy: "member",
          deliveryCode: "required",
          resultRequirement: "required",
          remoteId: b.id,
          baseBranch,
        }),
        ingress: "browser",
        commandId: ulid(),
        receipt: { scope: "project", scopeId: owner.projectId },
      });
      const [row] = await db.select().from(tasks).where(eq(tasks.id, id));
      return must(row, "pair task");
    }
    const ref = { ...owner, remoteId: b.id };
    const branch = "topic";
    const selected = await readTaskRepositoryIdentity(db, await task("regular", branch));
    const starter = await env.session("start");
    const checker = await env.session("recheck");
    const selectBranchProvider = remoteCredentials.createSelectedBranchProvider;
    const rule = and(eq(remoteBranchRules.remoteId, b.id), eq(remoteBranchRules.branch, branch));
    return {
      a,
      b,
      pat,
      coverage,
      task,
      branch,
      /** The pinned first start's branch check, its rule read through `rules`. */
      start(rules: ReturnType<typeof heldRuleProvider>) {
        vi.spyOn(remoteCredentials, "createSelectedBranchProvider").mockImplementationOnce(
          async (db, selection, recipe) => ({
            anchor: (await selectBranchProvider(db, selection, recipe)).anchor,
            provider: rules.provider,
          }),
        );
        return checkSelectedBaseBranch(starter.db, selected);
      },
      /** A signing veto's Recheck of the same branch, its reads through `rules`. */
      recheck(rules: ReturnType<typeof heldRuleProvider>) {
        vi.spyOn(remoteCredentials, "createRemoteProvider").mockImplementationOnce(() =>
          Promise.resolve(rules.provider as never),
        );
        return recheckEditorBranchSigningRule(checker.db, ref, branch);
      },
      async stored() {
        const [row] = await db
          .select({
            required: remoteBranchRules.requiresSignedCommits,
            checkedAt: remoteBranchRules.checkedAt,
          })
          .from(remoteBranchRules)
          .where(rule);
        return must(row, "stored rule");
      },
      async save(required: boolean) {
        await db.delete(remoteBranchRules).where(rule);
        await db.insert(remoteBranchRules).values({
          projectId: owner.projectId,
          remoteId: b.id,
          forgeRepoId: must(b.forgeRepoId, "forge repository id"),
          branch,
          requiresSignedCommits: required,
          checkedAt: new Date("2025-01-01T00:00:00.000Z"),
        });
      },
    };
  }

  const clear = { requiresSignedCommits: false, signingRuleObserved: true };

  it("retains a signing veto when the other rules endpoint rejects Start credentials", async () => {
    const pair = await pinnedPairFixture();
    try {
      await pair.save(false);
      const rejected = heldRuleProvider(true);
      const first = pair.start(rejected);
      (await rejected.next(first)).answer(true);
      await expect(first).rejects.toMatchObject({ errorClass: "unauthorized" });
      expect((await pair.stored()).required).toBe(true);
      const restored = heldRuleProvider();
      const second = pair.start(restored);
      (await restored.next(second)).answer(null);
      await expect(second).rejects.toThrow(signedCommitsBaseMessage(pair.branch));
      const third = pair.start(restored);
      (await restored.next(third)).answer(false);
      await expect(third).resolves.toEqual({ exists: true });
    } finally {
      vi.restoreAllMocks();
    }
  });

  it.each(["start", "recheck"] as const)(
    "retries superseded inconclusive %s and stops retryably despite a stored clear",
    async (kind) => {
      const pair = await pinnedPairFixture();
      try {
        await pair.save(false);
        const rules = heldRuleProvider();
        const result = pair[kind](rules);
        void result.catch(() => undefined);
        for (let i = 0; i < SIGNING_SETTLEMENT_ATTEMPTS; i++) {
          const own = await rules.next(result);
          const other = heldRuleProvider();
          const newer = pair.recheck(other);
          (await other.next(newer)).answer(null);
          (await other.next(newer)).answer(null);
          await expect(newer).resolves.toEqual({
            requiresSignedCommits: false,
            signingRuleObserved: false,
          });
          own.answer(null);
          if (kind === "recheck") (await rules.next(result)).answer(null);
        }
        await expect(result).rejects.toMatchObject({ errorClass: "transient" });
        expect((await pair.stored()).required).toBe(false);
        const control = pair.start(rules);
        (await rules.next(control)).answer(null);
        await expect(control).resolves.toEqual({ exists: true });
      } finally {
        vi.restoreAllMocks();
      }
    },
  );

  it("clears a removed signing rule through overlapping Rechecks and starts that re-reserve", async () => {
    const pair = await pinnedPairFixture();
    try {
      // Overlapping Rechecks: each superseded one reserves again and clears.
      await pair.save(true);
      const [r1, r2] = [heldRuleProvider(), heldRuleProvider()];
      const firstRecheck = pair.recheck(r1);
      const r1Read = await r1.next();
      const secondRecheck = pair.recheck(r2);
      const r2Read = await r2.next();
      r1Read.answer(false);
      (await r1.next(firstRecheck)).answer(false);
      await expect(firstRecheck).resolves.toEqual(clear);
      r2Read.answer(false);
      (await r2.next(secondRecheck)).answer(false);
      await expect(secondRecheck).resolves.toEqual(clear);
      expect([r1.sent(), r2.sent()]).toEqual([2, 2]);
      expect((await pair.stored()).required).toBe(false);

      // A first start superseded by a pending Recheck reserves again, stores
      // its own clear and is admitted.
      await pair.save(true);
      const [s1, pending] = [heldRuleProvider(), heldRuleProvider()];
      const start = pair.start(s1);
      const s1Read = await s1.next();
      const pendingRecheck = pair.recheck(pending);
      const pendingRead = await pending.next();
      s1Read.answer(false);
      (await s1.next(start)).answer(false);
      await expect(start).resolves.toEqual({ exists: true });
      expect((await pair.stored()).required).toBe(false);
      pendingRead.answer(false);
      (await pending.next(pendingRecheck)).answer(false);
      await expect(pendingRecheck).resolves.toEqual(clear);

      // The same against a Recheck that already settled its clear.
      await pair.save(true);
      const [s2, settled] = [heldRuleProvider(), heldRuleProvider()];
      const afterSettled = pair.start(s2);
      const s2Read = await s2.next();
      const settledRecheck = pair.recheck(settled);
      (await settled.next()).answer(false);
      await expect(settledRecheck).resolves.toEqual(clear);
      s2Read.answer(false);
      (await s2.next(afterSettled)).answer(false);
      await expect(afterSettled).resolves.toEqual({ exists: true });
      expect(s2.sent()).toBe(2);
      expect((await pair.stored()).required).toBe(false);

      // Contention outlasting the bound: every own clear is superseded by an
      // inconclusive Recheck. The start is refused as retryable, not as lost
      // access, and the veto stays.
      await pair.save(true);
      const s3 = heldRuleProvider();
      const contended = pair.start(s3);
      void contended.catch(() => undefined);
      const contenders: { rules: ReturnType<typeof heldRuleProvider>; result: Promise<object> }[] =
        [];
      const contenderReads: HeldRuleRead[] = [];
      for (let attempt = 1; attempt <= SIGNING_SETTLEMENT_ATTEMPTS; attempt++) {
        const own = await s3.next(contended);
        const rules = heldRuleProvider();
        contenders.push({ rules, result: pair.recheck(rules) });
        contenderReads.push(await rules.next());
        own.answer(false);
      }
      await expect(contended).rejects.toBeInstanceOf(GitProviderError);
      await expect(contended).rejects.not.toBeInstanceOf(CoverageChangedError);
      await expect(contended).rejects.toMatchObject({ errorClass: "transient" });
      expect(s3.sent()).toBe(SIGNING_SETTLEMENT_ATTEMPTS);
      expect((await pair.stored()).required).toBe(true);
      for (const [index, { rules, result }] of contenders.entries()) {
        must(contenderReads[index], "contender read").answer(null);
        (await rules.next(result)).fail(ruleReadTimeout());
        // Earlier reservations must retry even when their answers are inconclusive.
        (await rules.next(result)).answer(null);
        (await rules.next(result)).fail(ruleReadTimeout());
        await expect(result).resolves.toEqual({
          requiresSignedCommits: true,
          signingRuleObserved: false,
        });
      }
      expect((await pair.stored()).required).toBe(true);

      // Genuine revocation while the start's read is out: lost access, the
      // start refused, nothing stored.
      await pair.save(true);
      const s4 = heldRuleProvider();
      const revoked = pair.start(s4);
      void revoked.catch(() => undefined);
      const s4Read = await s4.next();
      await first.db
        .update(accountIntegrations)
        .set({
          coverage: pair.coverage.filter(({ forgeRepoId }) => forgeRepoId !== other.forgeRepoId),
        })
        .where(eq(accountIntegrations.id, pair.pat.id));
      s4Read.answer(false);
      await expect(revoked).rejects.toBeInstanceOf(CoverageChangedError);
      expect(s4.sent()).toBe(1);
      expect((await pair.stored()).required).toBe(true);
    } finally {
      vi.restoreAllMocks();
    }
  }, 120_000);

  it("refuses a start on its own signing observation until a start of its own commits a clear", async () => {
    const pair = await pinnedPairFixture();
    const signing = signedCommitsBaseMessage(pair.branch);
    try {
      // Saved clear, signing now required. The start observes it while a
      // Recheck superseded its reservation; the Recheck's reads time out.
      await pair.save(false);
      const saved = await pair.stored();
      const [s1, r1] = [heldRuleProvider(), heldRuleProvider()];
      const pendingStart = pair.start(s1);
      void pendingStart.catch(() => undefined);
      const s1Read = await s1.next();
      const timingOut = pair.recheck(r1);
      const r1Read = await r1.next();
      // Recheck pending.
      s1Read.answer(true);
      await expect(pendingStart).rejects.toThrow(signing);
      expect(s1.sent()).toBe(1);
      r1Read.fail(ruleReadTimeout());
      (await r1.next(timingOut)).fail(ruleReadTimeout());
      await expect(timingOut).resolves.toEqual({
        requiresSignedCommits: false,
        signingRuleObserved: false,
      });
      const afterTimeout = await pair.stored();
      expect(afterTimeout.required).toBe(false);
      expect(afterTimeout.checkedAt.getTime()).toBeGreaterThan(saved.checkedAt.getTime());

      // Recheck already timed out when the start's observation arrives.
      const [s2, r2] = [heldRuleProvider(), heldRuleProvider()];
      const timedOutStart = pair.start(s2);
      void timedOutStart.catch(() => undefined);
      const s2Read = await s2.next();
      const timedOut = pair.recheck(r2);
      (await r2.next()).fail(ruleReadTimeout());
      (await r2.next(timedOut)).fail(ruleReadTimeout());
      await expect(timedOut).resolves.toEqual({
        requiresSignedCommits: false,
        signingRuleObserved: false,
      });
      s2Read.answer(true);
      await expect(timedOutStart).rejects.toThrow(signing);
      expect((await pair.stored()).required).toBe(false);

      // A Recheck settled its clear first: the start's own signing still refuses.
      const [s3, r3] = [heldRuleProvider(), heldRuleProvider()];
      const settledStart = pair.start(s3);
      void settledStart.catch(() => undefined);
      const s3Read = await s3.next();
      const settled = pair.recheck(r3);
      (await r3.next()).answer(false);
      await expect(settled).resolves.toEqual(clear);
      s3Read.answer(true);
      await expect(settledStart).rejects.toThrow(signing);
      expect(s3.sent()).toBe(1);

      // A separate start whose own read commits a clear is admitted.
      const s4 = heldRuleProvider();
      const admitted = pair.start(s4);
      (await s4.next()).answer(false);
      await expect(admitted).resolves.toEqual({ exists: true });
      expect((await pair.stored()).required).toBe(false);

      // A start whose last own clear cannot commit after a Recheck settled
      // signing is refused, and the signing rule stays.
      const s5 = heldRuleProvider();
      const lastClear = pair.start(s5);
      void lastClear.catch(() => undefined);
      const contenders: { rules: ReturnType<typeof heldRuleProvider>; result: Promise<object> }[] =
        [];
      const contenderReads: HeldRuleRead[] = [];
      for (let attempt = 1; attempt <= SIGNING_SETTLEMENT_ATTEMPTS; attempt++) {
        const own = await s5.next(lastClear);
        const rules = heldRuleProvider();
        contenders.push({ rules, result: pair.recheck(rules) });
        contenderReads.push(await rules.next());
        if (attempt === SIGNING_SETTLEMENT_ATTEMPTS) {
          must(contenderReads.pop(), "settling read").answer(true);
          await expect(must(contenders.pop(), "settling Recheck").result).resolves.toEqual({
            requiresSignedCommits: true,
            signingRuleObserved: true,
          });
        }
        own.answer(false);
      }
      await expect(lastClear).rejects.toBeInstanceOf(GitProviderError);
      await expect(lastClear).rejects.not.toBeInstanceOf(CoverageChangedError);
      expect((await pair.stored()).required).toBe(true);
      for (const [index, { rules, result }] of contenders.entries()) {
        must(contenderReads[index], "contender read").answer(null);
        (await rules.next(result)).fail(ruleReadTimeout());
        // Earlier reservations must retry even when their answers are inconclusive.
        (await rules.next(result)).answer(null);
        (await rules.next(result)).fail(ruleReadTimeout());
        await expect(result).resolves.toEqual({
          requiresSignedCommits: true,
          signingRuleObserved: false,
        });
      }
      expect((await pair.stored()).required).toBe(true);
    } finally {
      vi.restoreAllMocks();
    }
  }, 120_000);

  const mismatch = {
    gitProvider: "github" as const,
    repoUrl: other.repoUrl,
    repoId: "99",
  };

  function consent(
    db: PostgresSession["db"],
    goal: typeof tasks.$inferSelect,
    pair: Awaited<ReturnType<typeof pinnedPairFixture>>,
  ) {
    return commitSetupTaskEdit(
      db,
      { projectId: owner.projectId, taskId: goal.id, projectSupportsDeliverable: () => true },
      {
        goalBaseProvision: {
          actor: { userId: "member" },
          request: {
            kind: "create_if_missing",
            expectedCardChangeSeq: goal.cardChangeSeq,
            remoteId: pair.b.id,
            branch: must(goal.baseBranch, "goal base"),
            sourceRef: "main",
          },
        },
      },
    );
  }

  async function provisionIntents(taskId: string) {
    return first.db
      .select({ payload: events.payload })
      .from(events)
      .where(and(eq(events.taskId, taskId), eq(events.eventType, "GoalBaseProvisionIntent")));
  }

  it("orders goal base consent against an identity observation on the pinned remote row", async () => {
    const pair = await pinnedPairFixture();
    const consenter = await env.session("consent");
    const observer = await env.session("observer");
    const readiness = remoteConnection.remoteCredentialReadiness;
    try {
      // Consent holds the remote row shared while it checks credential
      // readiness: the observation waits, and lands after the grant.
      const granted = await pair.task("goal", "feat/x-y");
      const paused = barrier();
      const resume = barrier();
      vi.spyOn(remoteConnection, "remoteCredentialReadiness").mockImplementationOnce(
        async (...args) => {
          paused.release();
          await resume.wait;
          return readiness(...args);
        },
      );
      const granting = consent(consenter.db, granted, pair);
      void granting.catch(() => undefined);
      await paused.wait;
      const observing = recordRepositoryObservations(observer.db, owner.accountId, [mismatch]);
      void observing.catch(() => undefined);
      await env.waitUntilBlocked(observer, { operation: observing });
      resume.release();
      await granting;
      expect(await observing).toBe(1);
      expect(await provisionIntents(granted.id)).toMatchObject([
        { payload: { intent: { kind: "grant", remoteId: pair.b.id, branch: "feat/x-y" } } },
      ]);
      const setup = await repositorySetup(first.db, "member", {
        projectId: owner.projectId,
        taskId: granted.id,
      });
      expect(setup.remotes.find(({ id }) => id === pair.b.id)).toMatchObject({ ready: false });
      expect(setup.remotes.find(({ id }) => id === pair.a.id)).toMatchObject({ ready: true });

      // An open observation transaction has marked the conflict: consent
      // waits on the row, then refuses and records nothing.
      await first.db
        .update(projectGitRemotes)
        .set({ repositoryConflictRevision: null })
        .where(eq(projectGitRemotes.id, pair.b.id));
      const refusedGoal = await pair.task("goal", "feat/x-y");
      const marked = barrier();
      const commit = barrier();
      const marking = observer.db.transaction(async (tx) => {
        const count = await recordRepositoryObservationsInTransaction(tx, owner.accountId, [
          mismatch,
        ]);
        marked.release();
        await commit.wait;
        return count;
      });
      void marking.catch(() => undefined);
      await marked.wait;
      const refusing = consent(consenter.db, refusedGoal, pair);
      void refusing.catch(() => undefined);
      await env.waitUntilBlocked(consenter, { operation: refusing });
      commit.release();
      expect(await marking).toBe(1);
      await expect(refusing).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
        message: REPOSITORY_NOT_READY,
      });
      expect(await provisionIntents(refusedGoal.id)).toEqual([]);
    } finally {
      vi.restoreAllMocks();
    }
  }, 120_000);

  it("reports a pinned non-default remote's setup readiness from its credential and identity only", async () => {
    const pair = await pinnedPairFixture();
    const pinned = await pair.task("regular", "topic");
    const readiness = async () => {
      const { remotes } = await repositorySetup(first.db, "member", {
        projectId: owner.projectId,
        taskId: pinned.id,
      });
      return Object.fromEntries(
        remotes.map(({ id, ready }) => [id === pair.a.id ? "a" : "b", ready]),
      );
    };
    // B's own default branch requires signed commits: B is still ready.
    await first.db.insert(remoteBranchRules).values({
      projectId: owner.projectId,
      remoteId: pair.b.id,
      forgeRepoId: must(pair.b.forgeRepoId, "forge repository id"),
      branch: "main",
      requiresSignedCommits: true,
      checkedAt: new Date(),
    });
    expect(await readiness()).toEqual({ a: true, b: true });
    expect(await recordRepositoryObservations(first.db, owner.accountId, [mismatch])).toBe(1);
    expect(await readiness()).toEqual({ a: true, b: false });
    const { remotes } = await repositorySetup(first.db, "member", {
      projectId: owner.projectId,
      taskId: pinned.id,
    });
    expect(remotes.find(({ id }) => id === pair.b.id)?.problem).toMatch(
      /restore the original repository/,
    );
    await first.db
      .update(projectGitRemotes)
      .set({ repositoryConflictRevision: null })
      .where(eq(projectGitRemotes.id, pair.b.id));
    expect(await readiness()).toEqual({ a: true, b: true });
  });

  it("fences both attached capture sources and rejects drift before preflight", async () => {
    const { db } = first;
    const remote = await db.transaction((tx) => insertProjectRemote(tx, repo));
    const writer = await env.session("capture writer");
    for (const table of [projectGitRemotes, remoteBranchRules]) {
      await writer.db.transaction(async (tx) => {
        await tx.execute(sql`LOCK TABLE ${table} IN ROW EXCLUSIVE MODE`);
        await expect(offlineSignedPolicy(db, [], "capture")).rejects.toMatchObject({
          cause: { code: "55P03" },
        });
      });
    }
    await db.insert(projectBranchRules).values(legacyAffirmative);
    await first.query(
      `insert into remote_branch_rules
      (project_id, remote_id, forge_repo_id, branch, requires_signed_commits, checked_at)
      values ($1,$2,'42',$3,true,'2025-01-02T00:00:00.123456Z')`,
      [owner.projectId, remote.id, originalProof.branch],
    );
    const capture = await offlineSignedPolicy(db, [originalProof], "capture");
    const entry = { kind: "attached", capture };
    const transfer = await offlineSignedPolicy(db, entry, "preflight");
    expect(transfer).toMatchObject({
      tuples: [{ remoteId: remote.id, checkedAt: "2025-01-02T00:00:00.123456Z" }],
    });
    expect(await offlineSignedPolicy(db, transfer, "verify")).toEqual({ verified: 1 });
    await db.delete(remoteBranchRules);
    await expect(offlineSignedPolicy(db, entry, "preflight")).rejects.toThrow(
      "attached affirmative baseline changed",
    );
    await expect(offlineSignedPolicy(db, { transfer, receipts: [] }, "release")).rejects.toThrow(
      "not definitively superseded",
    );
  });

  it("validates the stopped attached entry and holds SSH on unknown post-activation policy", async () => {
    const { db } = first;
    await db.insert(projectBranchRules).values(legacyAffirmative);
    const [remote, sibling] = await db.transaction(async (tx) => [
      await insertProjectRemote(tx, repo),
      await insertProjectRemote(tx, other),
    ]);
    const wrongIdentity = await offlineSignedPolicy(
      db,
      [{ ...originalProof, forgeRepoId: "43" }],
      "capture",
    );
    await expect(
      offlineSignedPolicy(db, { kind: "attached", capture: wrongIdentity }, "preflight"),
    ).rejects.toThrow("original ID");
    const capture = await offlineSignedPolicy(db, [originalProof], "capture");
    const partial = {
      id: "two",
      repoUrl: "https://github.com/team/missing",
      gitProvider: "github" as const,
    };
    await db.update(projects).set(partial).where(eq(projects.id, partial.id));
    await expect(
      offlineSignedPolicy(db, { kind: "attached", capture }, "preflight"),
    ).rejects.toThrow("unconverted");
    await db
      .update(projects)
      .set({ repoUrl: null, gitProvider: null })
      .where(eq(projects.id, partial.id));
    const siblingRule = {
      projectId: owner.projectId,
      remoteId: sibling.id,
      forgeRepoId: "43",
      branch: originalProof.branch,
      requiresSignedCommits: false,
      checkedAt: legacyAffirmative.checkedAt,
    };
    await db.insert(remoteBranchRules).values(siblingRule);
    const entry = { kind: "attached", capture };
    const transfer = await offlineSignedPolicy(db, entry, "preflight");
    const holder = await env.session("activation-writer");
    await holder.db.transaction(async (tx) => {
      await tx.update(remoteBranchRules).set({ requiresSignedCommits: true });
      await expect(offlineSignedPolicy(db, transfer, "apply")).rejects.toMatchObject({
        cause: { code: "55P03" },
      });
    });
    await db.update(remoteBranchRules).set({ requiresSignedCommits: false });
    await offlineSignedPolicy(db, transfer, "apply");
    expect(
      await db.select().from(remoteBranchRules).where(eq(remoteBranchRules.remoteId, sibling.id)),
    ).toEqual([{ ...siblingRule, readError: null }]);
    const release = { transfer, receipts: [] };
    expect(await offlineSignedPolicy(db, release, "release")).toEqual({ verified: 1 });

    // An inventory can match even when a branch observation is unreadable.
    const stamp = new Date("2025-01-02T00:00:00.000Z");
    await db
      .update(remoteBranchRules)
      .set({ requiresSignedCommits: null, checkedAt: stamp })
      .where(eq(remoteBranchRules.remoteId, remote.id));
    const receipt = {
      ...owner,
      remoteId: remote.id,
      forgeRepoId: "42",
      branch: originalProof.branch,
      checkedAt: "2025-01-02T00:00:00.000000Z",
      requiresSignedCommits: false,
    };
    await expect(
      offlineSignedPolicy(db, { transfer, receipts: [receipt] }, "release"),
    ).rejects.toThrow("not definitively superseded");
    await db
      .update(remoteBranchRules)
      .set({ requiresSignedCommits: false })
      .where(eq(remoteBranchRules.remoteId, remote.id));
    await expect(offlineSignedPolicy(db, release, "release")).rejects.toThrow(
      "not definitively superseded",
    );
    expect(await offlineSignedPolicy(db, { transfer, receipts: [receipt] }, "release")).toEqual({
      verified: 1,
    });
  });

  it.each(["42", null])(
    "requires independent callback and original registrar evidence after conversion with scalar ID %s",
    async (scalarId) => {
      const { db } = first;
      const { proof: rawProof, manifest } = await populated();
      await db
        .update(projects)
        .set({ forgeRepoId: scalarId })
        .where(eq(projects.id, owner.projectId));
      const { evidenceSchema } = await import("@/server/git/backfill-evidence");
      const proof = evidenceSchema.shape.projects.element.parse(rawProof);
      if (!proof.current) throw new Error("Missing current repository");
      const { baseline } = await offlineBackfill(db, manifest, dry);
      await offlineBackfill(db, manifest, { mode: "apply", baseline, cutoverReady: true });
      const { inspectOriginalHook } = await import("@/server/git/backfill-hook");
      await db
        .update(projects)
        .set({ webhookCutoverIntegrationId: null })
        .where(eq(projects.id, owner.projectId));
      await db
        .update(projectGitRemotes)
        .set({ webhookCutoverIntegrationId: null })
        .where(eq(projectGitRemotes.projectId, owner.projectId));
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse(verifiedAt) + 3600000);
      try {
        expect(
          await inspectOriginalHook(db, {
            ...proof,
            current: { ...proof.current, webhook: undefined },
          }),
        ).toEqual({ kind: "held" });
        expect(await inspectOriginalHook(db, proof)).toMatchObject({
          kind: "proved",
          hookId: "17",
        });
      } finally {
        clock.mockRestore();
      }
      const { cleanup, residualHookCustody } = await import("@/server/git/remote-lifecycle");
      const { expireRemoteHookCleanup } = await import("@/server/git/remote-hook-cleanup");
      const residual = () => db.transaction((tx) => residualHookCustody(tx, [owner.projectId]));
      expect(await residual()).toBe(false);
      const remoteId = legacyOriginId(owner);
      await db.transaction((tx) => cleanup.beginRetirement(tx, { ...owner, remoteId }));
      const [claimed] = await db
        .update(projectHookCleanups)
        .set({
          claimToken: crypto.randomUUID(),
          claimUntil: sql`clock_timestamp()+interval '3 minutes'`,
        })
        .where(eq(projectHookCleanups.remoteId, remoteId))
        .returning();
      if (!claimed) throw new Error("Missing original cleanup");
      await cleanup.worker.complete(db, claimed, { next: null }, new Date());
      await db.transaction((tx) => retireProjectRemote(tx, { ...owner, id: remoteId }, "retired"));
      expect(
        await db.transaction((tx) =>
          expireRemoteHookCleanup(tx, claimed.id, sql`clock_timestamp()+interval '90 days'`),
        ),
      ).toBe(false);
      expect(await residual()).toBe(false);
      await db
        .update(projectHookCleanups)
        .set({ installedGeneration: crypto.randomUUID() })
        .where(eq(projectHookCleanups.id, claimed.id));
      expect(await residual()).toBe(true);
    },
  );

  it("audits hard deletion of a revoked hook registrar without waking a compatible runtime", async () => {
    const { db } = first;
    const { accountId, projectId } = owner;
    const { manifest } = await populated();
    const { baseline } = await offlineBackfill(db, manifest, dry);
    await offlineBackfill(db, manifest, { mode: "apply", baseline, cutoverReady: true });
    const remote = must(await originalWebhookRemote(db, owner), "installed original hook");
    const ref = { ...owner, remoteId: remote.id };
    const { credentialWitness } = await remoteHookDispatch.prepare(db, ref);
    expect(remote).toMatchObject({ webhookId: "17", webhookCredentialWitness: credentialWitness });
    await db.insert(runtimes).values({
      id: "asleep",
      accountId,
      name: "asleep",
      apiKeyHash: "fixture",
      status: "idle",
      type: "unc_cloud",
      capabilities: [REPOSITORY_BOUND_HOOKS_CAPABILITY],
    });
    const actorUserId = "hook-admin";
    await db
      .insert(users)
      .values({ id: actorUserId, name: "Hook admin", email: "hook-admin@example.test" });
    await db.insert(members).values({
      id: actorUserId,
      organizationId: accountId,
      userId: actorUserId,
      role: "admin",
      createdAt: new Date(),
    });
    const { integrationId, lifecycleRevision, accessRevision } = credentialWitness;
    await setGitPatAccess(db, {
      accountId,
      actorUserId,
      integrationId,
      lifecycleRevision,
      accessRevision,
      access: { mode: "selected_projects", projectIds: ["two"] },
    });
    await expect(remoteHookDispatch.prepare(db, ref)).rejects.toThrow(
      "Repository connection changed",
    );
    await requestHardDeletion(db, {
      target: { kind: "project", ...owner },
      actorUserId,
      forceAbandonSlackCanvases: false,
      forceAbandonSlackTokens: false,
    });
    const cleanup = createRemoteHookCleanup({
      dispatch: remoteHookDispatch,
      admission: remoteHookDelivery,
    });
    const teardown = () => cleanup.teardownForDeletion(db, { ...owner, requestId: projectId });
    expect(await teardown()).toEqual({ settled: true, notBefore: null });
    expect(await teardown()).toEqual({ settled: true, notBefore: null });

    const [journal] = await db
      .select()
      .from(projectHookCleanups)
      .where(eq(projectHookCleanups.remoteId, remote.id));
    expect(journal).toMatchObject({
      deletionRequestId: projectId,
      credentialWitness,
      forgeRepoId: remote.forgeRepoId,
      hookId: "17",
      providerDispatchStartedAt: null,
      outcome: "gave_up",
      retryLastError: "hook_credential_unavailable",
    });
    const [request] = await db
      .select()
      .from(hardDeletionRequests)
      .where(eq(hardDeletionRequests.id, projectId));
    expect(request?.abandonedHooks).toMatchObject([
      {
        projectId,
        remoteId: remote.id,
        repoUrl: remote.repoUrl,
        hookId: "17",
        reason: "hook_credential_unavailable",
      },
    ]);
    expect(await db.transaction((tx) => cleanup.settledForDeletion(tx, [projectId]))).toBe(true);
  });

  it.each([
    ["github", false],
    ["gitlab", false],
    ["github", true],
    ["gitlab", true],
    ["github", "late"],
    ["gitlab", "late"],
    ["github", "gap"],
    ["gitlab", "gap"],
  ] as const)(
    "composes migrated %s ingress, reconciliation, replay and retirement with repository-bound dispatch (ambiguous=%s)",
    async (provider, ambiguous) => {
      const { db } = first;
      const isGitlab = provider === "gitlab";
      const origin = isGitlab ? "https://gitlab.example" : "https://github.com";
      const legacySecret = isGitlab
        ? `whsec_${Buffer.alloc(32, 7).toString("base64")}`
        : "hook-value";
      const { manifest, proof } = await populated(
        null,
        isGitlab
          ? {
              origin,
              hookSecret: legacySecret,
              membershipExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
            }
          : undefined,
      );
      await db
        .update(projects)
        .set({ webhookCutoverIntegrationId: null })
        .where(eq(projects.id, owner.projectId));
      const legacyUrl = proof.current.webhook.callback.url;
      vi.stubEnv("UNC_PUBLIC_URL", new URL(legacyUrl).origin);
      const siblingUrl = `${origin}/team/other`;
      const push = (id: number, url: string) =>
        JSON.stringify(
          isGitlab
            ? { project_id: id, project: { id, web_url: url } }
            : { repository: { id, html_url: url } },
        );
      const originalBody = push(42, proof.current.repoUrl);
      const siblingBody = push(43, siblingUrl);
      const deliveryId = "overlapping-delivery";
      await db.insert(webhookDeliveries).values({
        id: "pre-cutover-receipt",
        projectId: owner.projectId,
        scope: "project",
        deliveryId,
        bodySha256: createHash("sha256").update(originalBody).digest("hex"),
        event: isGitlab ? "Push Hook" : "push",
        status: "done",
        completedAt: new Date(),
      });
      const { baseline } = await offlineBackfill(db, manifest, dry);
      await offlineBackfill(db, manifest, { mode: "apply", baseline, cutoverReady: true });
      await offlineBackfill(db, manifest, { mode: "verify", baseline });
      const a = must(await originalWebhookRemote(db, owner), "migrated original");
      const refA = { ...owner, remoteId: a.id };
      const integrationId = must(a.webhookIntegrationId, "migrated registrar");
      const b = await db.transaction((tx) =>
        insertProjectRemote(tx, {
          ...other,
          origin,
          repoUrl: siblingUrl,
          gitProvider: provider,
          defaultBranch: "main",
        }),
      );
      const refB = { ...owner, remoteId: b.id };
      await db.transaction((tx) => setDefaultProjectRemote(tx, b));
      const readSibling = () => readProjectRemote(db, b);
      await db.insert(users).values({ id: "admin", name: "Admin", email: "admin@example.test" });
      await db.insert(members).values({
        id: "hook-admin",
        organizationId: owner.accountId,
        userId: "admin",
        role: "owner",
        createdAt: new Date(),
      });
      const actor = { accountId: owner.accountId, actorUserId: "admin" };
      const { runtimeId, apiKey } = await createTestRuntime(db, owner);
      const runtime = await env.session("runtime socket");
      setTestDb(runtime.db);
      const server = await startRuntimeWsTestServer();
      const operations: { repoUrl: string; op: ProviderOperation }[] = [];
      let deleteCount = 0;
      const delay = typeof ambiguous === "string";
      const paused = Promise.withResolvers<() => void>();
      try {
        const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws/runtime`);
        await new Promise<void>((resolve, reject) => {
          ws.once("open", resolve);
          ws.once("error", reject);
        });
        ws.send(
          JSON.stringify(
            signalEnvelope({
              type: "Handshake",
              store: { encrypted: false, tokenKid: null },
              connectionId: crypto.randomUUID(),
              runtimeId,
              apiKey,
              version: "test",
              availableAdapters: [],
              capabilities: [REPOSITORY_BOUND_HOOKS_CAPABILITY, "repository-bound-reads-v1"],
            }),
          ),
        );
        await ws.waitForAdmission();
        const authority = must(authorityForRuntime(runtimeId), "ready socket");
        markRuntimeReady(runtimeId, authority.connectionId, authority.activeConnectionSeq);
        ws.on("message", (data) => {
          const bytes = Buffer.isBuffer(data)
            ? data
            : Array.isArray(data)
              ? Buffer.concat(data)
              : Buffer.from(data);
          const frame = controlPlaneToRuntimeMessageSchema.safeParse(
            JSON.parse(bytes.toString("utf8")),
          );
          if (!frame.success || frame.data.command.type !== "ProviderOp") return;
          const { op, repoUrl } = frame.data.command;
          operations.push({ repoUrl, op });
          let result;
          switch (op.type) {
            case "verifyGitPatRepository":
              result = {
                ok: true,
                value: {
                  gitProvider: provider,
                  repoId: repoUrl === siblingUrl ? "43" : "42",
                  repoUrl,
                  owner: { userId: "100", login: "member", email: null },
                  expiresAt: null,
                  membershipExpiresAt: null,
                },
              };
              break;
            case "registerWebhook":
              result = {
                ok: true,
                value: { id: "17", signed: isGitlab, pendingActivation: isGitlab },
              };
              break;
            case "updateWebhookEvents":
              result = { ok: true, value: null };
              break;
            case "deleteWebhook":
              result =
                ++deleteCount === 1 && !delay
                  ? {
                      ok: false,
                      error: {
                        class: "transient",
                        message: "provider unavailable",
                        httpStatus: 503,
                      },
                    }
                  : { ok: true, value: null };
              break;
            default:
              result = {
                ok: false,
                error: { class: "invalid", message: "unexpected fixture operation" },
              };
          }
          const ack = () => {
            ws.send(
              JSON.stringify({
                v: RUNTIME_PROTOCOL_VERSION,
                kind: "commandAck",
                commandId: frame.data.commandId,
                ...(op.type === "deleteWebhook" && deleteCount === 1 && !ambiguous
                  ? { accepted: false, error: "secret_unavailable" }
                  : { accepted: true, result }),
              }),
            );
          };
          if (delay && op.type === "deleteWebhook" && deleteCount === 1) paused.resolve(ack);
          else ack();
        });

        const { integrationId: siblingPat } = await createGitPat(db, {
          ...actor,
          gitProvider: provider,
          repoUrls: [siblingUrl],
          token: await sealTestSecret(db, owner.accountId, "sibling-pat", gitTokenBinding(origin)),
          access: { mode: "selected_projects", projectIds: [owner.projectId] },
        });
        const cleanup = createRemoteHookCleanup({
          dispatch: remoteHookDispatch,
          admission: remoteHookDelivery,
        });
        const registration = createRemoteHookRegistration(remoteHookDispatch, cleanup);
        const reconcile = createRemoteHookReconcileJob(db, { registration, cleanup });
        const readClaims = async () => {
          for (const claim of await reconcile.claim(db, { limit: 2 }))
            await reconcile.complete(claim, await reconcile.run(claim));
        };
        expect(await db.transaction((tx) => armRemoteHookReconcile(tx, refB))).toBe(true);
        await readClaims();
        const sibling = must(await readSibling(), "registered sibling");
        expect(sibling).toMatchObject({
          webhookId: "17",
          webhookIntegrationId: siblingPat,
          isDefault: true,
        });
        const callback = must(sibling.webhookCallbackUrl, "registered callback");
        const siblingSecret = decryptAppSecret(
          { table: "project_git_remotes", column: "webhook_secret_ciphertext", rowId: b.id },
          must(sibling.webhookSecret, "registered sibling secret"),
        );
        expect(callback).toBe(`${legacyUrl}/${b.id}`);
        expect(operations.filter(({ op }) => op.type === "registerWebhook")).toMatchObject([
          { repoUrl: b.repoUrl, op: { expectedRepositoryId: "43", webhookUrl: callback } },
        ]);
        await expect(
          remoteHookDispatch.prepare(db, { ...refB, accountId: "other" }),
        ).rejects.toThrow();
        await expect(
          remoteHookDispatch.prepare(db, { ...refB, projectId: "two" }),
        ).rejects.toThrow();

        vi.stubEnv(
          "APP_SECRETS_KEYRING",
          "crossflow:" + "36".repeat(32) + "," + process.env.APP_SECRETS_KEYRING,
        );
        await rotateAppSecrets(db);
        const failed = vi
          .fn<RemoteHookConsumer>()
          .mockRejectedValue(new Error("consumer unavailable"));
        const accept = vi.fn<RemoteHookConsumer>().mockResolvedValue("admitted");
        const legacyRoute = { kind: "legacy" as const, projectId: owner.projectId };
        const deps: Omit<RemoteWebhookReceiverDeps, "consumer"> = {
          db,
          delivery: remoteHookDelivery,
          upgrade: (db, input) => registration.upgrade(db, input),
        };
        const receiveOriginal = (
          consumer: RemoteHookConsumer,
          body = originalBody,
          key = legacySecret,
        ) =>
          receiveRemoteWebhook(
            signedRepositoryEvent(provider, legacyUrl, body, key, deliveryId),
            legacyRoute,
            { ...deps, consumer },
          );
        const receiveSibling = () =>
          receiveRemoteWebhook(
            signedRepositoryEvent(provider, callback, siblingBody, siblingSecret, deliveryId),
            { kind: "remote", projectId: owner.projectId, remoteId: b.id },
            { ...deps, consumer: accept },
          );
        expect((await receiveOriginal(accept, siblingBody)).status).toBe(404);
        expect((await receiveOriginal(accept, originalBody, siblingSecret)).status).toBe(401);
        expect(accept).not.toHaveBeenCalled();
        expect((await receiveOriginal(failed)).status).toBe(500);
        expect(failed).toHaveBeenCalledOnce();
        expect(failed.mock.calls[0]?.[1]).toMatchObject({
          input: { target: { remoteId: a.id, forgeRepoId: "42" } },
          automation: { integrationId, lifecycleRevision: 0 },
        });
        expect(
          operations.filter(
            ({ op }) => op.type === "updateWebhookEvents" && op.expectedRepositoryId === "42",
          ),
        ).toMatchObject([{ repoUrl: a.repoUrl, op: { webhookId: "17", webhookUrl: legacyUrl } }]);
        expect(await (await receiveSibling()).json()).toEqual({ status: "admitted" });
        expect(await db.transaction((tx) => cleanup.beginRetirement(tx, refA))).toEqual({
          kind: "pending",
          notBefore: null,
        });
        expect(await originalWebhookRemote(db, owner)).toMatchObject({ state: "attached" });

        await replaceGitPat(db, {
          ...actor,
          integrationId,
          lifecycleRevision: 0,
          accessRevision: 0,
          token: await sealTestSecret(db, owner.accountId, "rotated-pat", gitTokenBinding(origin)),
        });
        await consumeRemoteHookChanges(db, 20, {
          resolveCleanupWitness: resolveRemoteHookCleanupWitness,
        });
        await readClaims();
        expect(operations.filter(({ op }) => op.type === "registerWebhook")).toHaveLength(1);
        expect(await originalWebhookRemote(db, owner)).toMatchObject({
          webhookInstalledGeneration: a.webhookInstalledGeneration,
          webhookId: "17",
          webhookIntegrationId: integrationId,
        });
        const [receipt] = await db
          .select()
          .from(webhookDeliveries)
          .where(eq(webhookDeliveries.remoteId, a.id));
        expect(receipt).toMatchObject({ status: "failed", retryAttempts: 1 });
        const entered = barrier();
        const release = barrier();
        const replay = recoverRemoteHookDeliveries(
          db,
          async (tx, delivery) => {
            entered.release();
            await release.wait;
            return accept(tx, delivery);
          },
          { now: must(receipt?.nextAttemptAt, "replay due time") },
        );
        const remover = await env.session("retirement");
        let retiring: ReturnType<typeof cleanup.beginRetirement> | undefined;
        try {
          await Promise.race([
            entered.wait,
            replay.then(() => {
              throw new Error("Replay did not reach consumer");
            }),
          ]);
          retiring = remover.db.transaction((tx) => cleanup.beginRetirement(tx, refA));
          expect(await env.waitUntilBlocked(remover, { operation: retiring })).toContain(first.pid);
        } finally {
          release.release();
          await Promise.allSettled([replay, retiring]);
        }
        expect(await replay).toEqual({ retried: 1, failed: 0 });
        expect(await retiring).toMatchObject({ kind: "pending" });
        expect(
          accept.mock.calls.map(([, event]) => [
            event.input.target.remoteId,
            event.automation?.integrationId,
            event.automation?.lifecycleRevision,
          ]),
        ).toEqual([
          [b.id, siblingPat, 0],
          [a.id, integrationId, 1],
        ]);
        expect(await (await receiveSibling()).json()).toEqual({ status: "duplicate" });
        expect((await receiveOriginal(accept)).status).toBe(404);
        expect(accept).toHaveBeenCalledTimes(2);
        const receipts = await db
          .select()
          .from(webhookDeliveries)
          .where(eq(webhookDeliveries.deliveryId, deliveryId));
        expect(receipts).toHaveLength(3);
        expect(receipts).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              id: "pre-cutover-receipt",
              scope: "project",
              remoteId: null,
            }),
            expect.objectContaining({ scope: "remote", remoteId: a.id, remoteOutcome: "admitted" }),
            expect.objectContaining({ scope: "remote", remoteId: b.id, remoteOutcome: "admitted" }),
          ]),
        );

        const cleanupJob = createRemoteHookCleanupJob(db, cleanup.worker, {
          resolveCleanupWitness: resolveRemoteHookCleanupWitness,
        });
        const deleteDueHook = async (now?: Date) => {
          const claims = await cleanupJob.claim(db, { limit: 2, now });
          expect(claims.map(({ row }) => row.remoteId)).toEqual([a.id]);
          const claim = must(claims[0], "original cleanup");
          await cleanupJob.complete(claim, await cleanupJob.run(claim));
        };
        const ordinary = deleteDueHook();
        const sendAck = delay
          ? await Promise.race([
              paused.promise,
              ordinary.then(() => {
                throw new Error("Missing DELETE");
              }),
            ])
          : undefined;
        if (!delay) await ordinary;
        const [retry] = await db
          .select()
          .from(projectHookCleanups)
          .where(eq(projectHookCleanups.remoteId, a.id));
        if (ambiguous) {
          if (!delay)
            expect(retry).toMatchObject({
              outcome: null,
              retryLastError: "deletion_dispatch_unknown",
              manualBlock: { code: "cleanup_unconfirmed" },
            });
          await db
            .update(projectHookCleanups)
            .set({
              claimUntil: delay ? new Date(1) : null,
              providerDispatchLeaseUntil: new Date(1),
            })
            .where(eq(projectHookCleanups.remoteId, a.id));
          const restarted = createRemoteHookCleanupJob(db, cleanup.worker, {
            resolveCleanupWitness: resolveRemoteHookCleanupWitness,
          });
          expect(await restarted.claim(db, { limit: 2 })).toEqual([]);
          expect(
            await db.transaction((tx) => cleanup.settledForDeletion(tx, [owner.projectId])),
          ).toBe(false);
          expect(deleteCount).toBe(1);
          await first.query(
            "update project_webhook_registrations set provider_dispatch_lease_until=to_timestamp(1) where provider_dispatch_lease_until is not null",
          );
          const ctx = taskActionsContext(db, "admin", owner.accountId);
          const project = createRemoteAutomation(db).deletion.procedures;
          expect(
            await project.project
              .createCaller(ctx)
              .deleteForAccount({ ...owner, id: owner.projectId }),
          ).toEqual({ status: "deleting" });
          const scope = { ...owner, requestId: owner.projectId };
          const [parked] = await project.hooks.createCaller(ctx).deletionHookStatus(scope);
          if (!parked?.block || !("cleanupId" in parked)) throw new Error("Expected parked DELETE");
          expect(parked.block.generation).toEqual(
            delay ? expect.any(String) : retry?.manualBlock?.generation,
          );
          if (ambiguous === "gap")
            await db.update(hardDeletionRequests).set({
              claimToken: crypto.randomUUID(),
              claimUntil: sql`clock_timestamp()+interval '1 minute'`,
            });
          const api = createRemoteAutomation(remover.db).deletion.procedures;
          const restartedCtx = taskActionsContext(remover.db, "admin", owner.accountId);
          const remove = () =>
            api.account.createCaller(restartedCtx).delete({ accountId: owner.accountId });
          expect(await remove()).toEqual({ status: "deleting" });
          const hooks = api.hooks.createCaller(restartedCtx);
          const accountScope = { ...owner, requestId: owner.accountId };
          if (ambiguous !== "gap")
            expect(await hooks.deletionHookStatus(accountScope)).toContainEqual(parked);
          expect(await db.$count(accounts, eq(accounts.id, owner.accountId))).toBe(1);
          const targetDeletes = () =>
            operations.filter((x) => x.repoUrl === a.repoUrl && x.op.type === "deleteWebhook");
          expect(targetDeletes()).toHaveLength(1);
          if (sendAck) {
            const parkedParent = () =>
              db
                .select()
                .from(hardDeletionRequests)
                .where(eq(hardDeletionRequests.id, owner.projectId));
            const before = await parkedParent();
            expect(before[0]?.dueAt).toBeNull();
            sendAck();
            await ordinary;
            expect(await parkedParent()).toEqual(before);
            const [proof] = await db
              .select()
              .from(projectHookCleanups)
              .where(eq(projectHookCleanups.id, parked.cleanupId));
            expect(proof).toMatchObject({
              outcome: "deleted",
              deletionRequestId: ambiguous === "gap" ? owner.projectId : owner.accountId,
            });
            if (ambiguous === "gap")
              await db
                .update(hardDeletionRequests)
                .set({ claimUntil: new Date(1) })
                .where(eq(hardDeletionRequests.id, owner.projectId));
          } else {
            const key = {
              ...accountScope,
              kind: "cleanup" as const,
              remoteId: a.id,
              cleanupId: parked.cleanupId,
              generation: parked.block.generation,
            };
            await expect(hooks.retryDeletionHook(key)).rejects.toThrow();
            await hooks.acknowledgeDeletionHook({
              ...key,
              kind: "cleanup",
              evidence: "Verified manual removal",
            });
          }
          // The independent sibling DELETE retains its physical lease through acknowledgement.
          if (ambiguous === "gap") expect(await remove()).toEqual({ status: "deleting" });
          expect(
            operations.filter((x) => x.repoUrl === b.repoUrl && x.op.type === "deleteWebhook"),
          ).toHaveLength(1);
          await first.query(
            "update project_hook_cleanups set provider_dispatch_lease_until=to_timestamp(1) where outcome='deleted'",
          );
          await first.query(
            "update hard_deletion_requests set retry_not_before=null,due_at=to_timestamp(1) where kind='account'",
          );
          expect(await remove()).toEqual({ status: "deleted" });
          expect(await db.$count(accounts, eq(accounts.id, owner.accountId))).toBe(0);
          expect(targetDeletes()).toHaveLength(1);
          return;
        }
        expect(retry).toMatchObject({
          outcome: null,
          retryAttempts: 1,
          forgeRepoId: "42",
          credentialWitness: { integrationId, lifecycleRevision: 1 },
        });
        expect(await (await receiveSibling()).json()).toEqual({ status: "duplicate" });
        expect(await cleanupJob.claim(remover.db, { limit: 1 })).toEqual([]);
        // Advance only this acknowledged send's persisted time gates; no provider work is live.
        must(retry?.retryNotBefore, "cleanup due time");
        await db
          .update(projectHookCleanups)
          .set({
            providerDispatchLeaseUntil: sql`clock_timestamp() - interval '1 second'`,
            retryNotBefore: sql`clock_timestamp() - interval '1 second'`,
            dueAt: sql`clock_timestamp() - interval '1 second'`,
          })
          .where(eq(projectHookCleanups.id, must(retry, "retry row").id));
        await deleteDueHook();
        expect(operations.filter(({ op }) => op.type === "deleteWebhook")).toMatchObject(
          [0, 1].map(() => ({
            repoUrl: a.repoUrl,
            op: { expectedRepositoryId: "42", webhookId: "17", url: legacyUrl },
          })),
        );
        expect(await originalWebhookRemote(db, owner)).toMatchObject({
          state: "retiring",
          webhookId: null,
        });
        expect(await readSibling()).toMatchObject({
          state: "attached",
          isDefault: true,
          webhookId: "17",
          webhookInstalledGeneration: sibling.webhookInstalledGeneration,
        });
      } finally {
        await server.close();
        setTestDb(null);
      }
    },
  );

  // Cross-stack gate: build repo_store_preflight with Cargo, then invoke this
  // spec with UNC_REPO_STORE_PREFLIGHT_BIN set to the absolute binary path.
  const preflightBin = process.env.UNC_REPO_STORE_PREFLIGHT_BIN;
  it.skipIf(preflightBin === undefined)(
    "cuts over counted v35 SSH and a surviving parked alias before fencing the PAT baseline",
    async () => {
      if (!preflightBin || !isAbsolute(preflightBin))
        throw new Error(
          "UNC_REPO_STORE_PREFLIGHT_BIN must be the absolute path to the built binary",
        );
      const { db } = first;
      const { manifest, proof } = await populated();
      const fixture = { ...owner, userId: "member", roleId: "role", workflowId: "workflow" };
      await first.query(
        "insert into users(id,name,email) values ('member','member','owner@example.org')",
      );
      await first.query(
        "insert into roles(id,project_id,name,description,system_prompt,agent) values ('role','one','role','','','{}')",
      );
      await first.query(
        "insert into workflows(id,project_id,name,coordinator_role_id) values ('workflow','one','workflow','role')",
      );
      const taskId = await insertTaskWithBaselineState(first, fixture, { number: 1 });
      const { runtimeId } = await createTestRuntime(db, { accountId: owner.accountId });
      const bucket = "github.com-team-repo";
      const historicalOrigin = "https://github.com/team/repo";
      const repoOwner = {
        provider: "github",
        forgeOrigin: "https://github.com",
        repositoryId: "42",
      } as const;
      const snap = {
        kind: "git",
        projectId: owner.projectId,
        repoUrl: root.repoUrl,
        gitProvider: repoOwner.provider,
        readOnly: false,
        defaultBranch: "main",
      } as const;
      const temp = realpathSync(mkdtempSync(join(tmpdir(), "unc-alias-cutover-")));
      try {
        const volumeRoot = join(temp, "repos");
        const bare = join(volumeRoot, bucket + ".git");
        const worktrees = join(volumeRoot, "worktrees", bucket);
        mkdirSync(worktrees, { recursive: true });
        const spawnIncarnationId = crypto.randomUUID();
        const [agent] = await db
          .insert(agents)
          .values({
            taskId,
            runtimeId,
            roleId: fixture.roleId,
            source: "runtime",
            wireName: "coordinator",
            state: "unknown",
            agentConfig: { type: "claude", model: "sonnet" },
            worktreePath: "",
            branchName: "work",
            executionProjectId: owner.projectId,
            executionRepo: snap,
            executionGeneration: 3,
            turnIncarnationId: spawnIncarnationId,
          })
          .returning();
        if (!agent) throw new Error("Missing parked execution");
        const worktreePath = join(worktrees, String(agent.id));
        await db.update(agents).set({ worktreePath }).where(eq(agents.id, agent.id));
        await db.insert(gitPushRequests).values({
          id: "counted-v35-ssh",
          taskId,
          projectId: owner.projectId,
          runtimeId,
          coordinatorAgentId: agent.id,
          repoUrl: snap.repoUrl,
          forgeRepoId: repoOwner.repositoryId,
          gitProvider: snap.gitProvider,
          defaultBranch: snap.defaultBranch,
          branch: agent.branchName,
          origin: "ssh",
          state: "awaiting_result",
          sendAttempts: 1,
          dispatchInstanceId: "drained-v35-instance",
          timeoutSeconds: 30,
          deadlineAt: new Date(),
        });
        const backfillManifest = {
          ...manifest,
          projects: [
            {
              ...proof,
              code: [{ ...root, taskId, defaultBranch: "main", settled: false }],
            },
            empty,
          ],
        };
        // Negative control: an inventory captured before the two repair writes
        // must never authorize the migration.
        const early = await offlineBackfill(db, backfillManifest, dry);

        const v35 = (...args: string[]) =>
          execFileSync(
            process.execPath,
            ["--import", "tsx", "scripts/git-push-v35-cutover.ts", ...args],
            {
              env: { ...process.env, DATABASE_URL: env.url },
              encoding: "utf8",
              timeout: 30_000,
            },
          );
        const counted = JSON.parse(v35("inventory")) as JsonValue;
        expect(counted).toMatchObject({
          counted: [{ id: "counted-v35-ssh", sendAttempts: 1 }],
          classifiedUnknown: [],
        });
        const classification = join(temp, "classification.json");
        writeFileSync(
          classification,
          JSON.stringify({
            allOldAppRuntimeRelayWritersAndHooksStopped: true,
            originalQueuesAndVolumesDrainedAndExactReceiptsReconciled: true,
            inventory: counted,
          }),
        );
        expect(JSON.parse(v35("apply", classification))).toMatchObject({
          counted: [],
          classifiedUnknown: [
            { id: "counted-v35-ssh", state: "failed", failureCause: "runtime_no_report" },
          ],
        });

        // Make a network-free v35 store with a reciprocal Git registration.
        // The only surviving DB row points at .git, but separate historical
        // proof describes the sole origin without that suffix.
        const git = (...args: string[]) =>
          execFileSync("git", args, { cwd: temp, encoding: "utf8", timeout: 10_000 });
        const source = join(temp, "source");
        git("init", "-b", "main", source);
        writeFileSync(join(source, "tracked"), "committed");
        git("-C", source, "add", "tracked");
        git(
          "-C",
          source,
          "-c",
          "user.name=Cutover",
          "-c",
          "user.email=cutover@example.org",
          "-c",
          "commit.gpgSign=false",
          "commit",
          "-m",
          "origin commit",
        );
        git("clone", "--bare", source, bare);
        git("-C", bare, "remote", "set-url", "origin", historicalOrigin);
        git("-C", bare, "worktree", "add", "-b", "work", worktreePath, "main");
        writeFileSync(join(worktreePath, "tracked"), "parked change");
        const preflightInput = { action: "recordLegacy", ...repoOwner, bucket };
        const runPreflight = (repoUrl: string) =>
          spawnSync(preflightBin, [volumeRoot], {
            input: JSON.stringify({ ...preflightInput, repoUrl }),
            encoding: "utf8",
            timeout: 10_000,
          });
        const wrongSpelling = runPreflight(snap.repoUrl);
        expect(wrongSpelling.status).toBe(1);
        expect(wrongSpelling.stderr).toContain("exact frozen spelling");
        const recorded = runPreflight(historicalOrigin);
        expect(recorded.status, recorded.stderr).toBe(0);
        const result = z
          .object({
            marker: z.object({
              bucket: z.string(),
              originUrl: z.string(),
              owner: verifiedRepositoryOwnerSchema,
            }),
            worktreePaths: z.array(z.string()),
          })
          .parse(JSON.parse(recorded.stdout));
        expect(result).toMatchObject({
          marker: { bucket, originUrl: historicalOrigin, owner: repoOwner },
          worktreePaths: [worktreePath],
        });
        const evidence = {
          agentId: agent.id,
          taskId,
          runtimeId,
          spawnIncarnationId,
          worktreePath,
          executionGeneration: agent.executionGeneration,
          volume: {
            ...result.marker.owner,
            bucket: result.marker.bucket,
            originUrl: result.marker.originUrl,
            repoUrl: snap.repoUrl,
            worktreePaths: result.worktreePaths,
          },
        };
        await expect(importExecutionRepoOwner(db, evidence)).resolves.toBe("imported");
        await expect(importExecutionRepoOwner(db, evidence, true)).resolves.toBe("verified");
        expect(
          await env.readCommitted(
            "select worktree_path, execution_repo from agents where id = $1",
            [agent.id],
          ),
        ).toEqual([
          {
            worktree_path: worktreePath,
            execution_repo: { ...snap, effectiveRepoUrl: snap.repoUrl, verifiedOwner: repoOwner },
          },
        ]);
        expect(git("-C", worktreePath, "status", "--short").trim()).toBe("M tracked");

        const apply = { mode: "apply", cutoverReady: true } as const;
        await expect(
          offlineBackfill(db, backfillManifest, { ...apply, baseline: early.baseline }),
        ).rejects.toThrow("baseline");
        const report = await offlineBackfill(db, backfillManifest, dry);
        expect(report).toMatchObject({ projects: 2, remotes: 1, pats: 1 });
        expect(
          await offlineBackfill(db, backfillManifest, { ...apply, baseline: report.baseline }),
        ).toEqual(report);
        expect(
          await offlineBackfill(db, backfillManifest, {
            mode: "verify",
            baseline: report.baseline,
          }),
        ).toEqual(report);
      } finally {
        rmSync(temp, { recursive: true, force: true });
      }
    },
    120_000,
  );

  it("resumes only intact checkpoints, rebinds hooks and preserves the exact original authority", async () => {
    const { db } = first;
    const { proof, source, stored, ciphertext, forgeAutomation } = await populated();
    await db
      .update(projects)
      .set({
        repoUrl: other.repoUrl,
        gitProvider: repo.gitProvider,
        forgeRepoId: "43",
        defaultBranch: "prod",
      })
      .where(eq(projects.id, "two"));
    const manifest = {
      snapshotId: "backup",
      snapshotAt: verifiedAt,
      projects: [
        proof,
        { ...empty, current: { ...secondRoot, webhookId: null, verifiedAt, pat: null } },
      ],
    };
    const report = await offlineBackfill(db, manifest, dry);
    expect(report).toMatchObject({ projects: 2, remotes: 2, pats: 1 });
    const restoreClock = vi.spyOn(Date, "now").mockReturnValue(Date.parse(verifiedAt) + 3600000);
    try {
      await expect(offlineBackfill(db, manifest, dry)).rejects.toThrow("stale");
      expect(await offlineBackfill(db, manifest, { ...dry, baseline: report.baseline })).toEqual(
        report,
      );
      await expect(offlineBackfill(db, manifest, { ...dry, baseline: "invalid" })).rejects.toThrow(
        "baseline",
      );
    } finally {
      restoreClock.mockRestore();
    }
    expect(await db.select().from(projectGitRemotes)).toEqual([]);
    expect(await db.select().from(accountIntegrations)).toEqual([]);
    const legacy = await getEnvelopeWithIdentity(db, source);
    if (!legacy) throw new Error("missing legacy secret");
    const witness = {
      ...owner,
      provider: root.gitProvider,
      repoUrl: "https://github.com/Team/Repo",
      forgeRepoId: "42",
      secretId: legacy.secretId,
      secretUpdatedAt: legacy.secretUpdatedAt,
    };
    expect(legacy.envelope.bind.target).toBe("https://www.github.com");
    expect(witness.secretUpdatedAt).toBe("2025-01-01T01:02:03.123Z");
    const apply = { mode: "apply", baseline: report.baseline, cutoverReady: true } as const;
    const verify = { mode: "verify", baseline: report.baseline } as const;
    await expect(offlineBackfill(db, manifest, { ...apply, cutoverReady: false })).rejects.toThrow(
      "acknowledged",
    );
    await expect(offlineBackfill(db, manifest, { ...apply, baseline: "invalid" })).rejects.toThrow(
      "baseline",
    );
    await expect(
      offlineBackfill(db, manifest, {
        ...apply,
        onCommit() {
          throw new Error("interrupted");
        },
      }),
    ).rejects.toThrow("interrupted");
    await expect(offlineBackfill(db, manifest, verify)).rejects.toThrow("missing checkpoint");
    const replacement = await sealTestSecret(db, owner.accountId, "other-token");
    await db
      .update(secrets)
      .set({ ciphertext: replacement.envelope.enc + "." + replacement.envelope.ct });
    await expect(offlineBackfill(db, manifest, apply)).rejects.toThrow("PAT proof");
    await db.update(secrets).set({ ciphertext: stored.secret.ciphertext });
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse(verifiedAt) + 3600000);
    try {
      expect(await offlineBackfill(db, manifest, apply)).toEqual(report);
      expect(await offlineBackfill(db, manifest, verify)).toEqual(report);
    } finally {
      clock.mockRestore();
    }
    expect(await offlineBackfill(db, manifest, apply)).toEqual(report);
    expect(await offlineBackfill(db, manifest, verify)).toEqual(report);
    expect(
      await recordRepositoryObservations(db, owner.accountId, [
        {
          gitProvider: "github",
          repoUrl: root.repoUrl,
          repoId: "99",
        },
      ]),
    ).toBe(1);
    await expect(offlineBackfill(db, manifest, verify)).rejects.toThrow(
      "remote checkpoint mismatch",
    );
    await db.update(projectGitRemotes).set({ repositoryConflictRevision: null });
    expect(await offlineBackfill(db, manifest, verify)).toEqual(report);
    expect(await getEnvelopeWithIdentity(db, source)).toBeNull();
    const remote = await originalWebhookRemote(db, owner);
    if (!remote?.webhookSecret) throw new Error("missing hook");
    expect(remote).toMatchObject({
      name: "origin",
      webhookId: "17",
      webhookEventsVersion: 2,
      webhookCutoverIntegrationId: "app",
      forgeAutomation,
      webhookCallbackUrl: proof.current.webhook.callback.url,
      webhookRegistrarKind: "git_pat",
    });
    expect(remote.webhookSecret).not.toEqual(ciphertext);
    const ref = {
      table: "project_git_remotes",
      column: "webhook_secret_ciphertext",
      rowId: remote.id,
    };
    expect(() => decryptAppSecret(ref, ciphertext)).toThrow();
    expect(decryptAppSecret(ref, remote.webhookSecret)).toBe("hook-value");
    const [integration] = await db.select().from(accountIntegrations);
    if (!integration) throw new Error("missing integration");
    const accountIntegrationId = integration.id;
    expect(remote.webhookIntegrationId).toBe(accountIntegrationId);
    expect(remote.webhookCredentialWitness).toEqual({
      kind: "git_pat",
      integrationId: accountIntegrationId,
      lifecycleRevision: 0,
      accessRevision: 0,
      slot: { secretId: stored.secret.id, updatedAt: stored.stamp, kid: stored.secret.kid },
    });
    expect(remote.webhookInstalledGeneration).toMatch(/^[a-f0-9-]{36}$/);
    expect(integration.accessMode).toBe("selected_projects");
    expect(await db.select().from(accountIntegrationProjects)).toEqual([
      { ...owner, accountIntegrationId },
    ]);
    expect(await verifiedPatCoverage(db, owner.accountId, integration.id)).toEqual([
      expect.objectContaining({ forgeRepoId: "42", repoUrl: root.repoUrl }),
    ]);
    const slot = {
      scope: "account" as const,
      scopeId: integration.id,
      name: SECRET_NAMES.gitPatToken,
    };
    expect(await db.select().from(secrets)).toEqual([{ ...stored.secret, ...slot }]);
    expect(await getEnvelopeWithIdentity(db, slot)).toEqual({
      ...legacy,
      secretUpdatedAt: stored.stamp,
    });
    const migrated = { ...owner, remoteId: remote.id };
    expect(await remoteConnections(db, [migrated])).toMatchObject([
      { ready: true, kind: "pat", integrationId: accountIntegrationId },
    ]);
    const prepared = await prepareRemoteCredential(db, migrated, "fetch");
    expect(prepared.credential.envelope).toEqual(legacy.envelope);
    expect(await openTestSecret(db, owner.accountId, prepared.credential.envelope)).toBe(
      "legacy-pat",
    );
    for (const options of [undefined, { branchIndependent: true }] as const) {
      const current = await remoteConnection.currentRemoteSelection(db, prepared.anchor, options);
      expect(current.anchor).toEqual(prepared.anchor);
      expect(current.envelope).toEqual(legacy.envelope);
    }
    await db.transaction((tx) => assertRemoteCredential(tx, prepared));
    await db
      .insert(accountIntegrationProjects)
      .values({ ...owner, projectId: "two", accountIntegrationId });
    await expect(offlineBackfill(db, manifest, verify)).rejects.toThrow("PAT checkpoint");
    await db
      .delete(accountIntegrationProjects)
      .where(eq(accountIntegrationProjects.projectId, "two"));
    await db.update(accountIntegrations).set({ accessMode: "all_projects" });
    await expect(offlineBackfill(db, manifest, verify)).rejects.toThrow("PAT checkpoint");
    await db.update(accountIntegrations).set({ accessMode: "selected_projects" });
    const sibling = await db.transaction((tx) => insertProjectRemote(tx, other));
    await db.transaction((tx) => setDefaultProjectRemote(tx, sibling));
    expect(await originalWebhookRemote(db, owner)).toMatchObject({
      id: remote.id,
      isDefault: false,
      webhookId: "17",
      webhookSecret: remote.webhookSecret,
    });
    expect(await originalWebhookRemote(db, { ...owner, accountId: "other" })).toBeNull();
    const slotReads: string[] = [];
    const observer = await env.session("witness", {
      onQuery(sql) {
        if (sql.includes('"secrets"')) slotReads.push(sql);
      },
    });
    expect(await originalPatAuthority(observer.db, witness)).toEqual({
      remoteId: remote.id,
      integrationId: integration.id,
    });
    expect(slotReads).toHaveLength(1);
    for (const diff of [
      { accountId: "other" },
      { projectId: "two" },
      { forgeRepoId: "41" },
      { repoUrl: other.repoUrl },
      { repoUrl: other.repoUrl, forgeRepoId: "43" },
    ]) {
      expect(await originalPatAuthority(db, { ...witness, ...diff })).toBeNull();
    }
    vi.stubEnv(
      "APP_SECRETS_KEYRING",
      "rotated:" + "54".repeat(32) + "," + process.env.APP_SECRETS_KEYRING,
    );
    await rotateAppSecrets(db);
    const rotated = await originalWebhookRemote(db, owner);
    expect(rotated?.webhookSecret).toMatch(/^as1\.rotated\./);
    expect(decryptAppSecret(ref, rotated?.webhookSecret ?? "")).toBe("hook-value");
    expect(rotated?.webhookInstalledGeneration).toBe(remote.webhookInstalledGeneration);
    expect(rotated?.webhookCredentialWitness).toEqual(remote.webhookCredentialWitness);
    await db.transaction(async (tx) => {
      await putSealedSecret(tx, { accountId: owner.accountId, ...slot, ...replacement });
      await tx.execute(
        sql`update account_integrations set config=jsonb_set(config,'{verifiedSecret,updatedAt}',to_jsonb(${patSecretTimestamp()})) from secrets where account_integrations.id=secrets.scope_id`,
      );
    });
    expect(await verifiedPatCoverage(db, owner.accountId, integration.id)).toHaveLength(1);
    expect(await originalPatAuthority(db, witness)).toBeNull();
    const active = await db.transaction((tx) =>
      new LocalKbsBroker(tx).rotateAccountKey(tx, owner.accountId),
    );
    const { envelope } = await sealTestSecret(db, owner.accountId, "other-token");
    expect(envelope.kid).toBe(active.kid);
    await db
      .update(secrets)
      .set({ kid: envelope.kid, ciphertext: `${envelope.enc}.${envelope.ct}` })
      .where(eq(secrets.id, stored.secret.id));
    const rewrapped = await getEnvelopeWithIdentity(db, slot);
    expect(rewrapped?.envelope.kid).not.toBe(remote.webhookCredentialWitness?.slot.kid);
    expect(await openTestSecret(db, owner.accountId, envelope)).toBe("other-token");
    expect((await originalWebhookRemote(db, owner))?.webhookCredentialWitness).toEqual(
      remote.webhookCredentialWitness,
    );
  });

  it("blocks installed hooks with missing or mismatched callback and registrar proof", async () => {
    const { db } = first;
    const { manifest, proof } = await populated();
    const check = (webhook: (typeof proof.current)["webhook"] | undefined) =>
      offlineBackfill(
        db,
        { ...manifest, projects: [{ ...proof, current: { ...proof.current, webhook } }, empty] },
        dry,
      );
    await expect(check(undefined)).rejects.toThrow(
      "missing installed hook callback or registrar proof",
    );
    for (const url of [
      "https://hooks.example/api/webhooks/two",
      "https://hooks.example/api/webhooks/one/origin",
      "https://hooks.example/api/webhooks/one?token=forbidden",
      "https://credential@hooks.example/api/webhooks/one",
    ])
      await expect(
        check({ ...proof.current.webhook, callback: { route: "legacy", url } }),
      ).rejects.toThrow("legacy hook callback mismatch");
    await db
      .update(projects)
      .set({ webhookIntegrationId: "bot-not-proven" })
      .where(eq(projects.id, "one"));
    await expect(offlineBackfill(db, manifest, dry)).rejects.toThrow("unproven hook PAT registrar");
    expect(await db.select().from(projectGitRemotes)).toEqual([]);
  });

  async function installedBotHook(expiry?: {
    kind: "token" | "membership";
    deadline: string;
    sooner: string;
  }) {
    const { db } = first;
    const accountId = owner.accountId;
    const integrationId = await seedGitlabBot(db, {
      accountId,
      memberships: [
        {
          kind: "project",
          path: "team/app",
          projectId: "77",
          accessLevel: 40,
          membershipExpiresAt: expiry?.kind === "membership" ? expiry.deadline : null,
        },
        ...(expiry?.kind === "membership"
          ? [
              {
                kind: "group" as const,
                path: "team",
                accessLevel: 40,
                membershipExpiresAt: expiry.sooner,
              },
              { kind: "project" as const, path: "team/app", projectId: "78", accessLevel: 40 },
            ]
          : []),
      ],
      tokenExpiresAt: expiry?.kind === "token" ? expiry.deadline : null,
      grants: ["one"],
    });
    const slot = await getEnvelopeWithIdentity(
      db,
      {
        scope: "account",
        scopeId: integrationId,
        name: SECRET_NAMES.gitlabBotToken,
      },
      { exactTimestamp: true },
    );
    if (!slot) throw new Error("Missing bot slot");
    const repoUrl = "https://gitlab.example/team/app";
    const stampedAt = new Date().toISOString();
    const current = {
      repoUrl,
      gitProvider: "gitlab",
      origin: "https://gitlab.example",
      forgeRepoId: "77",
      webhookId: "17",
      verifiedAt: stampedAt,
      webhook: {
        callback: { route: "legacy", url: "https://hooks.example/api/webhooks/one" },
        registrar: {
          kind: "gitlab_bot",
          integrationId,
          lifecycleRevision: 0,
          accessRevision: 0,
          slot: {
            secretId: slot.secretId,
            updatedAt: slot.secretUpdatedAt,
            kid: slot.envelope.kid,
          },
        },
        administersHook: true,
      },
      pat: null,
    };
    const manifest = {
      snapshotId: "bot-backup",
      snapshotAt: stampedAt,
      projects: [{ ...owner, current, code: [] }, empty],
    };
    await db
      .update(projects)
      .set({
        repoUrl,
        gitProvider: "gitlab",
        forgeRepoId: "77",
        defaultBranch: "main",
        webhookId: "17",
        webhookIntegrationId: integrationId,
        webhookSecret: encryptAppSecret(
          { table: "projects", column: "webhook_secret_ciphertext", rowId: "one" },
          "hook-value",
        ),
      })
      .where(eq(projects.id, "one"));
    return { manifest, current, integrationId, slot };
  }

  it("binds a GitLab hook to its recorded bot and exact sealed generation", async () => {
    const { db } = first;
    const { accountId } = owner;
    const { manifest, current, integrationId, slot } = await installedBotHook();
    await db.update(secrets).set({ accountId: "other" }).where(eq(secrets.id, slot.secretId));
    await expect(offlineBackfill(db, manifest, dry)).rejects.toThrow("unproven hook bot registrar");
    await db.update(secrets).set({ accountId }).where(eq(secrets.id, slot.secretId));
    await db.delete(accountIntegrationProjects);
    await expect(offlineBackfill(db, manifest, dry)).rejects.toThrow("unproven hook bot registrar");
    await db
      .insert(accountIntegrationProjects)
      .values({ ...owner, accountIntegrationId: integrationId });
    const report = await offlineBackfill(db, manifest, dry);
    expect(
      await offlineBackfill(db, manifest, {
        mode: "apply",
        baseline: report.baseline,
        cutoverReady: true,
      }),
    ).toEqual(report);
    expect(await originalWebhookRemote(db, owner)).toMatchObject({
      webhookIntegrationId: integrationId,
      webhookRegistrarKind: "gitlab_bot",
      webhookCredentialWitness: current.webhook.registrar,
    });
    expect(await db.select().from(accountIntegrations)).toHaveLength(1);
  });

  it.each(["token", "membership"] as const)(
    "keeps frozen GitLab bot proof intact but blocks apply and verify after %s expiry",
    async (kind) => {
      const { db } = first;
      const sooner = Date.now() + 5 * 60_000;
      const deadline = sooner + 5 * 60_000;
      const { manifest } = await installedBotHook({
        kind,
        deadline: new Date(deadline).toISOString(),
        sooner: new Date(sooner).toISOString(),
      });
      const clock = vi.spyOn(Date, "now").mockReturnValue(sooner);
      try {
        const report = await offlineBackfill(db, manifest, dry);
        expect(report.expiredBotProjects).toEqual([]);
        const { baseline } = report;
        const apply = { mode: "apply", baseline, cutoverReady: true } as const;
        const verify = { mode: "verify", baseline } as const;
        const failure = `hook bot registrar ${kind} expired`;

        clock.mockReturnValue(deadline);
        expect(await offlineBackfill(db, manifest, { ...dry, baseline })).toEqual({
          ...report,
          expiredBotProjects: ["one"],
        });
        await expect(offlineBackfill(db, manifest, apply)).rejects.toThrow(failure);
        expect(await db.select().from(projectGitRemotes)).toEqual([]);

        clock.mockReturnValue(sooner);
        expect(await offlineBackfill(db, manifest, apply)).toEqual(report);
        expect(await offlineBackfill(db, manifest, verify)).toEqual(report);
        clock.mockReturnValue(deadline);
        await expect(offlineBackfill(db, manifest, verify)).rejects.toThrow(failure);
        await expect(offlineBackfill(db, manifest, apply)).rejects.toThrow(failure);
        expect(await originalWebhookRemote(db, owner)).toMatchObject({ webhookId: "17" });
      } finally {
        clock.mockRestore();
      }
    },
  );

  it("rejects a PAT root incompatible with account refresh and replacement", async () => {
    const { manifest } = await populated(null, {
      origin: "http://gitlab.example",
      membershipExpiresAt: new Date(Date.parse(verifiedAt) + 86400000).toISOString(),
    });
    await expect(offlineBackfill(first.db, manifest, dry)).rejects.toThrow("PAT proof");
  });

  it.each(["token", "membership"])(
    "reports outage %s expiry separately from restored integrity but refuses live use",
    async (kind) => {
      const { db } = first;
      const start = Date.parse(verifiedAt);
      const expiry = start + 10 * 60_000;
      const deadline = new Date(expiry).toISOString();
      const { manifest, proof, stored } =
        kind === "token"
          ? await populated(deadline)
          : await populated(null, {
              origin: "https://gitlab.example",
              membershipExpiresAt: deadline,
            });
      const clock = vi.spyOn(Date, "now").mockReturnValue(start);
      try {
        const report = await offlineBackfill(db, manifest, dry);
        expect(report.expiredPatProjects).toEqual([]);
        const apply = { mode: "apply", baseline: report.baseline, cutoverReady: true } as const;
        const restore = { ...dry, baseline: report.baseline };
        clock.mockReturnValue(expiry);
        expect(await offlineBackfill(db, manifest, restore)).toEqual({
          ...report,
          expiredPatProjects: ["one"],
        });
        await expect(
          offlineBackfill(db, manifest, { ...restore, baseline: "invalid" }),
        ).rejects.toThrow("baseline");
        await expect(offlineBackfill(db, manifest, dry)).rejects.toThrow("PAT expired");
        await expect(offlineBackfill(db, manifest, apply)).rejects.toThrow("PAT expired");
        expect(await db.select().from(projectGitRemotes)).toEqual([]);
        clock.mockReturnValue(start);
        await offlineBackfill(db, manifest, apply);
        const { gitProvider, origin, forgeRepoId } = proof.current;
        const candidate = { ...owner, provider: gitProvider, origin, forgeRepoId };
        expect(await readEligibleAccountPats(db, candidate)).toMatchObject([
          {
            secretId: stored.secret.id,
            secretUpdatedAt: stored.stamp,
            expiresAt: deadline,
            coverage: kind === "membership" ? { membershipExpiresAt: deadline } : { forgeRepoId },
          },
        ]);
        expect(await readEligibleAccountPats(db, { ...candidate, projectId: "two" })).toEqual([]);
        expect(
          await offlineBackfill(db, manifest, { mode: "verify", baseline: report.baseline }),
        ).toEqual(report);
        clock.mockReturnValue(expiry);
        await expect(
          offlineBackfill(db, manifest, { mode: "verify", baseline: report.baseline }),
        ).rejects.toThrow("PAT expired");
      } finally {
        clock.mockRestore();
      }
    },
  );

  it("blocks scheduled Forge resends and binds settled dedupe evidence to restore and retry", async () => {
    const { db } = first;
    const { manifest } = await populated();
    await first.query("update projects set branch_name_template='custom/{slug}' where id='one'");
    await first.query(`insert into integration_inbox(account_id,provider,connection_key,occurrence_id,payload_hash,
       event_class,event_type,actor,envelope,payload,access_target,received_at)
       select 'account','github','pat:one',occurrence,repeat('a',64),'fresh','issue_comment',
       '{}','{}','{"body":"private-comment"}','{}',now() from (values ('original'),('duplicate')) t(occurrence)`);
    await first.query(`insert into integration_inbox_deliveries(inbox_id,account_id,status)
       select id,account_id,'settled' from integration_inbox`);
    await first.query(`insert into integration_outbox(account_id,project_id,subject_kind,delivery_id,destination,op,payload,
       idempotency_key,status,resolution,resend_count,due_at)
       select 'account','one','pre_task',d.id,'{"provider":"github"}','post','{}','send','pending','resent',1,now()
       from integration_inbox_deliveries d join integration_inbox i on i.id=d.inbox_id where i.occurrence_id='original'`);
    await expect(offlineBackfill(db, manifest, dry)).rejects.toThrow("unresolved forge send");
    await first.query(
      "update integration_outbox set status='unconfirmed',resolution='dismissed',due_at=null",
    );
    await expect(offlineBackfill(db, manifest, dry)).rejects.toThrow("unresolved forge send");
    await first.query("update integration_outbox set resolved_at=now()");
    await first.query(`insert into webhook_deliveries(id,scope,project_id,delivery_id,body_sha256,event,status,completed_at)
       values ('receipt','project','one','original',repeat('a',64),'issue_comment','done',now())`);
    const report = await offlineBackfill(db, manifest, dry);
    expect(JSON.stringify(report)).not.toContain("private-comment");
    const restore = { ...dry, baseline: report.baseline };
    const apply = { mode: "apply", cutoverReady: true, baseline: report.baseline } as const;
    await first.query(
      "update integration_inbox set payload=payload where occurrence_id='original'",
    );
    expect(await offlineBackfill(db, manifest, restore)).toEqual(report);
    await first.query("update webhook_deliveries set delivery_id='other'");
    await expect(offlineBackfill(db, manifest, restore)).rejects.toThrow("baseline");
    await first.query("update webhook_deliveries set delivery_id='original'");
    await first.query("update projects set branch_name_template=null where id='one'");
    await expect(offlineBackfill(db, manifest, restore)).rejects.toThrow("baseline");
    await expect(offlineBackfill(db, manifest, apply)).rejects.toThrow("baseline");
    await first.query("update projects set branch_name_template='custom/{slug}' where id='one'");
    await first.query("update project_webhook_registrations set webhook_id='18'");
    await expect(offlineBackfill(db, manifest, restore)).rejects.toThrow("baseline");
    await first.query("update project_webhook_registrations set webhook_id='17'");
    await first.query(
      "create temporary table saved_occurrence as select * from integration_inbox where occurrence_id='duplicate'",
    );
    await first.query(
      "create temporary table saved_delivery as select * from integration_inbox_deliveries where inbox_id in (select id from saved_occurrence)",
    );
    await first.query("delete from integration_inbox where occurrence_id='duplicate'");
    await expect(offlineBackfill(db, manifest, restore)).rejects.toThrow("baseline");
    await first.query("insert into integration_inbox select * from saved_occurrence");
    await expect(offlineBackfill(db, manifest, restore)).rejects.toThrow("baseline");
    await first.query("insert into integration_inbox_deliveries select * from saved_delivery");
    expect(await offlineBackfill(db, manifest, restore)).toEqual(report);
    await expect(
      offlineBackfill(db, manifest, {
        ...apply,
        onCommit() {
          throw new Error("interrupted");
        },
      }),
    ).rejects.toThrow("interrupted");
    await first.query("delete from integration_inbox where occurrence_id='duplicate'");
    await expect(offlineBackfill(db, manifest, apply)).rejects.toThrow("baseline");
    await expect(
      offlineBackfill(db, manifest, { mode: "verify", baseline: report.baseline }),
    ).rejects.toThrow("baseline");
  });

  it("requires installation and downstream hook reconciliation even with a done receipt", async () => {
    const { db } = first;
    const { manifest } = await populated();
    await first.query(`insert into webhook_deliveries(id,scope,installation_id,delivery_id,body_sha256,event,status,completed_at)
       values ('receipt','installation','101','delivery',repeat('a',64),'push','done',now())`);
    await first.query(`insert into github_app_installation_reconciles(installation_id,generation,due_at)
       values ('101',1,now())`);
    const blocked = () =>
      expect(offlineBackfill(db, manifest, dry)).rejects.toThrow("installation reconcile");
    await blocked();
    await first.query("update github_app_installation_reconciles set due_at=null");
    await blocked();
    await first.query(
      "update github_app_installation_reconciles set reconciled_generation=1,due_at=now()",
    );
    await blocked();
    await first.query(
      "update github_app_installation_reconciles set due_at=null,claim_token='claim',claim_until=now()",
    );
    await blocked();
    await first.query(
      "update github_app_installation_reconciles set claim_token=null,claim_until=null,retry_gave_up_at=now()",
    );
    await blocked();
    await first.query("update github_app_installation_reconciles set retry_gave_up_at=null");
    await first.query(`insert into integration_change_events(account_id,integration_id,provider,kind,lifecycle_revision)
       values ('account','app','github_app','synced',1),('account','bot','gitlab_bot','removed',2)`);
    await expect(offlineBackfill(db, manifest, dry)).rejects.toThrow("hook eligibility change");
    await first.query(
      "update integration_change_events set consumed_at=now() where provider='github_app'",
    );
    await expect(offlineBackfill(db, manifest, dry)).rejects.toThrow("hook eligibility change");
    await first.query(
      "update integration_change_events set consumed_at=now() where provider='gitlab_bot'",
    );
    const { baseline } = await offlineBackfill(db, manifest, dry);
    await offlineBackfill(db, manifest, { mode: "apply", baseline, cutoverReady: true });
    await first.query("update github_app_installation_reconciles set generation=2");
    await expect(offlineBackfill(db, manifest, { mode: "verify", baseline })).rejects.toThrow(
      "installation reconcile",
    );
  });

  it("defers actual account PAT changes until cutover without losing their baseline evidence", async () => {
    const { db } = first;
    const { manifest } = await populated();
    const { accountId, projectId } = owner;
    const actorUserId = "pat-admin";
    await db
      .insert(users)
      .values({ id: actorUserId, name: "PAT administrator", email: "pat-admin@example.test" });
    await db.insert(members).values({
      id: "pat-admin-membership",
      organizationId: accountId,
      userId: actorUserId,
      role: "admin",
      createdAt: new Date(),
    });
    const pat = unverifiedPat(accountId);
    await db.insert(accountIntegrations).values(pat);
    await putSealedSecret(db, {
      accountId,
      scope: "account",
      scopeId: pat.id,
      name: SECRET_NAMES.gitPatToken,
      ...(await sealTestSecret(db, accountId, "account-pat", gitTokenBinding(pat.config.origin))),
    });
    const input = {
      actorUserId,
      accountId,
      integrationId: pat.id,
      lifecycleRevision: 0,
      accessRevision: 0,
    };
    await setGitPatAccess(db, {
      ...input,
      access: { mode: "selected_projects", projectIds: [projectId] },
    });
    // The account PAT itself is not a migrated legacy slot and still blocks preflight.
    await expect(offlineBackfill(db, manifest, dry)).rejects.toThrow(
      "unexpected PAT slots or integrations",
    );
    await removeGitPat(db, { ...input, accessRevision: 1 });
    expect(await consumeGithubAppCutovers(db)).toBe(0);
    expect(await consumeGitlabBotChanges(db)).toBe(0);
    const events = () =>
      db
        .select()
        .from(integrationChangeEvents)
        .where(eq(integrationChangeEvents.provider, "git_pat"))
        .orderBy(integrationChangeEvents.id);
    const deferred = await events();
    expect(deferred).toMatchObject([
      { integrationId: pat.id, kind: "access_changed", consumedAt: null },
      { integrationId: pat.id, kind: "removed", consumedAt: null },
    ]);

    const report = await offlineBackfill(db, manifest, dry);
    await expect(
      offlineBackfill(db, manifest, {
        mode: "apply",
        baseline: report.baseline,
        cutoverReady: true,
      }),
    ).resolves.toEqual(report);
    const verify = { mode: "verify", baseline: report.baseline } as const;
    await expect(offlineBackfill(db, manifest, verify)).resolves.toEqual(report);
    expect(await events()).toEqual(deferred);
    await db
      .update(integrationChangeEvents)
      .set({ consumedAt: new Date() })
      .where(eq(integrationChangeEvents.provider, "git_pat"));
    await expect(offlineBackfill(db, manifest, verify)).rejects.toThrow("baseline");
  });

  it("preserves historical receipt and branch namespaces", async () => {
    const { db } = first;
    const { manifest, proof } = await populated();
    const projectId = owner.projectId;
    const event = "push";
    const [receipt] = await db
      .insert(webhookDeliveries)
      .values([
        {
          id: "installation",
          scope: "installation",
          installationId: "101",
          deliveryId: "shared",
          bodySha256: "a".repeat(64),
          event,
          status: "done",
          completedAt: new Date(),
        },
        {
          id: "project",
          scope: "project",
          projectId,
          deliveryId: "shared",
          bodySha256: "b".repeat(64),
          event,
          status: "done",
          completedAt: new Date(),
        },
      ])
      .returning();
    if (!receipt) throw new Error("Missing installation receipt");
    const historicalReceipts = await db
      .select()
      .from(webhookDeliveries)
      .orderBy(webhookDeliveries.id);
    await db.insert(projectBranchRules).values({
      projectId,
      repoUrl: other.repoUrl,
      gitProvider: "github",
      branch: "main",
      requiresSignedCommits: true,
      checkedAt: new Date(),
    });
    const { baseline, inventoryVersion } = await offlineBackfill(db, manifest, dry);
    expect(inventoryVersion).toBe(2);
    const apply = { mode: "apply", baseline, cutoverReady: true } as const;
    await db.update(projectBranchRules).set({ requiresSignedCommits: false });
    await expect(offlineBackfill(db, manifest, apply)).rejects.toThrow("baseline");
    await db.update(projectBranchRules).set({ requiresSignedCommits: true });
    // The branch source is part of the NOWAIT writer fence, not just the dry fingerprint.
    const holder = await env.session("branch-observation-writer");
    await holder.db.transaction(async (tx) => {
      await tx.update(projectBranchRules).set({ requiresSignedCommits: false });
      await expect(offlineBackfill(db, manifest, apply)).rejects.toMatchObject({
        cause: { code: "55P03" },
      });
    });
    await db.update(projectBranchRules).set({ requiresSignedCommits: true });
    await offlineBackfill(db, manifest, apply);
    expect(await db.select().from(webhookDeliveries).orderBy(webhookDeliveries.id)).toEqual(
      historicalReceipts,
    );
    expect(await db.select().from(remoteBranchRules)).toEqual([]);
    const migrated = await originalWebhookRemote(db, owner);
    if (!migrated) throw new Error("Missing original remote");
    const verify = { mode: "verify", baseline } as const;
    await db.insert(remoteBranchRules).values({
      projectId,
      remoteId: migrated.id,
      forgeRepoId: proof.current.forgeRepoId,
      branch: "main",
      requiresSignedCommits: false,
      checkedAt: new Date(),
    });
    await expect(offlineBackfill(db, manifest, verify)).rejects.toThrow("baseline");
  });

  it("binds unchanged GitLab bot slots and GitHub App settings without exposing them", async () => {
    const { db } = first;
    const { proof } = await populated();
    const gitlab = {
      gitProvider: "gitlab" as const,
      repoUrl: "https://gitlab.example/team/app",
      forgeRepoId: "77",
    };
    await db
      .update(projects)
      .set({ ...gitlab, defaultBranch: "main" })
      .where(eq(projects.id, "two"));
    await seedGitlabBot(db, {
      accountId: owner.accountId,
      memberships: [{ kind: "group", path: "team", accessLevel: 30 }],
      grants: ["two"],
    });
    const current = {
      ...gitlab,
      origin: "https://gitlab.example",
      webhookId: null,
      verifiedAt,
      pat: null,
    };
    const manifest = {
      snapshotId: "backup",
      snapshotAt: verifiedAt,
      projects: [proof, { ...empty, current }],
    };
    await first.query(`insert into instance_settings(key,value) values ('github_app',
      '{"clientSecretCiphertext":"as1.client","privateKeyCiphertext":"as1.private"}')`);
    const report = await offlineBackfill(db, manifest, dry);
    const restore = { ...dry, baseline: report.baseline };
    const apply = { mode: "apply", baseline: report.baseline, cutoverReady: true } as const;
    const [bot] = await db
      .select()
      .from(secrets)
      .where(eq(secrets.name, SECRET_NAMES.gitlabBotToken));
    if (!bot) throw new Error("Missing bot slot");
    expect(JSON.stringify(report)).not.toContain(bot.ciphertext);
    expect(JSON.stringify(report)).not.toContain("as1.private");
    await first.query(
      "update instance_settings set value=value || jsonb_build_object('privateKeyCiphertext','as1.changed') where key='github_app'",
    );
    await expect(offlineBackfill(db, manifest, restore)).rejects.toThrow("baseline");
    await first.query(
      "update instance_settings set value=value || jsonb_build_object('privateKeyCiphertext','as1.private') where key='github_app'",
    );
    expect(await offlineBackfill(db, manifest, restore)).toEqual(report);
    await first.query(
      "create temporary table saved_bot as select * from secrets where name='gitlab_bot_token'",
    );
    await db.delete(secrets).where(eq(secrets.id, bot.id));
    await expect(offlineBackfill(db, manifest, restore)).rejects.toThrow("baseline");
    await expect(offlineBackfill(db, manifest, apply)).rejects.toThrow("baseline");
    await first.query("insert into secrets select * from saved_bot");
    await offlineBackfill(db, manifest, restore);
    await offlineBackfill(db, manifest, apply);
    await db.delete(secrets).where(eq(secrets.id, bot.id));
    await expect(
      offlineBackfill(db, manifest, { mode: "verify", baseline: report.baseline }),
    ).rejects.toThrow("baseline");
  });

  it("requires settled CI demand, not a cleared stall clock", async () => {
    const { manifest } = await populated();
    await first.query(`insert into forge_ci_head_states(account_id,provider,host,forge_repo_id,head_sha,authority,project_ids,inventory_status,covered_demand_revision,pending_since)
      values('account','github','github.com','42',repeat('a',40),'{}','{one}','pending',1,now())`);
    await expect(offlineBackfill(first.db, manifest, dry)).rejects.toThrow("forge CI");
    await first.query(
      "update forge_ci_head_states set last_outcome='passed',inventory_status='passed',terminal_demand=true",
    );
    await expect(offlineBackfill(first.db, manifest, dry)).rejects.toThrow("forge CI");
    await first.query("update forge_ci_head_states set terminal_demand=false");
    const { baseline } = await offlineBackfill(first.db, manifest, dry);
    await first.query(
      `update forge_ci_head_states set candidate_authorities='[{"secretId":"another"}]'`,
    );
    await expect(offlineBackfill(first.db, manifest, { ...dry, baseline })).rejects.toThrow(
      "baseline",
    );
  });

  it("blocks old cleanup, stale or read-only PAT proof, cross-account changes and invalid clone roots", async () => {
    const { db } = first;
    const { manifest, proof } = await populated();
    const pat = proof.current.pat;
    const stale = "2025-01-02T00:00:00.000Z";
    await expect(offlineBackfill(db, { ...manifest, snapshotAt: stale }, dry)).rejects.toThrow(
      "stale",
    );
    await expect(
      offlineBackfill(
        db,
        {
          ...manifest,
          projects: [{ ...proof, current: { ...proof.current, verifiedAt: stale } }, empty],
        },
        dry,
      ),
    ).rejects.toThrow("outside snapshot");
    for (const diff of [
      { tokenWrite: false },
      { tokenRepository: false },
      { principalPush: false },
      { updatedAt: "2025-01-01T01:02:03.123457Z" },
      { sealedDigest: "0".repeat(64) },
      { secretId: "another" },
    ]) {
      await expect(
        offlineBackfill(
          db,
          {
            ...manifest,
            projects: [
              { ...proof, current: { ...proof.current, pat: { ...pat, ...diff } } },
              empty,
            ],
          },
          dry,
        ),
      ).rejects.toThrow();
    }
    await db.update(secrets).set({ accountId: "other" });
    await expect(offlineBackfill(db, manifest, dry)).rejects.toThrow("account");
    await db.update(secrets).set({ accountId: owner.accountId });
    await db.update(projectWebhookRegistrations).set({ state: "ready" });
    await expect(offlineBackfill(db, manifest, dry)).rejects.toThrow("hook registration");
    await db.update(projectWebhookRegistrations).set({ state: "retired" });
    await db.insert(projectHookCleanups).values({
      ...owner,
      id: "cleanup",
      provider: "github",
      repoUrl: other.repoUrl,
      hookId: "12",
    });
    await expect(offlineBackfill(db, manifest, dry)).rejects.toThrow("hook cleanup");
    await db.update(projectHookCleanups).set({ completedAt: new Date(), outcome: "deleted" });
    await first.query(
      "insert into pr_reconciles(id,project_id,repo_id,pr_number,generation) values ('pr','one','43',1,1)",
    );
    await expect(offlineBackfill(db, manifest, dry)).rejects.toThrow("PR reconcile");
    await first.query("update pr_reconciles set reconciled_generation=generation");
    for (const repoUrl of [...invalidUrls, "https://gitlab.example/team/repo/issues/123"]) {
      await db.update(projects).set({ repoUrl }).where(eq(projects.id, "one"));
      await expect(offlineBackfill(db, manifest, dry)).rejects.toThrow("project identity mismatch");
    }
    expect(await db.select().from(accountIntegrations)).toEqual([]);
    expect(await db.select().from(projectGitRemotes)).toEqual([]);
  });

  async function prTask(projectRoot: typeof root) {
    const { db } = first;
    const fixture = await seedProjectFixture(first);
    const { accountId, projectId } = fixture;
    await db
      .update(projects)
      .set({
        repoUrl: projectRoot.repoUrl,
        gitProvider: projectRoot.gitProvider,
        forgeRepoId: projectRoot.forgeRepoId,
        defaultBranch: "main",
      })
      .where(eq(projects.id, projectId));
    const taskId = await insertTaskWithBaselineState(first, fixture, { number: 1 });
    await db
      .update(tasks)
      .set({
        codeTarget: {
          kind: "trigger_pr_head",
          repository: {
            provider: secondRoot.gitProvider,
            repoUrl: secondRoot.repoUrl,
            forgeRepoId: secondRoot.forgeRepoId,
          },
          branch: "feature/foo",
          baseBranch: "main",
          initialHeadSha: fullGitShaSchema.parse("a".repeat(40)),
        },
      })
      .where(eq(tasks.id, taskId));
    const current = { ...projectRoot, webhookId: null, verifiedAt, pat: null };
    const code = [{ ...secondRoot, taskId, defaultBranch: "main", settled: true }];
    const manifest = {
      snapshotId: "backup",
      snapshotAt: verifiedAt,
      projects: [{ ...empty, projectId: "one" }, empty, { accountId, projectId, current, code }],
    };
    return { taskId, manifest };
  }

  async function archivedPr(projectRoot: typeof root) {
    const { db } = first;
    const { taskId, manifest } = await prTask(projectRoot);
    await db
      .update(tasks)
      .set({ codeTargetPushRefusedAt: new Date(verifiedAt) })
      .where(eq(tasks.id, taskId));
    const cancel = async (recovery: boolean) => {
      const previousLifecycleEventId = await loadBaselineLifecycleEvent(first, taskId);
      await db.transaction((tx) =>
        appendAndProjectTaskLifecycle(tx, {
          taskId,
          previousLifecycleEventId,
          source: "user",
          dedupeKey: `cancel:${previousLifecycleEventId}`,
          payload: {
            type: "TaskCancelled",
            cycle: 1,
            cause: "user",
            ...(recovery ? { codeTargetRecoveryReopen: true as const } : {}),
          },
        }),
      );
    };
    await cancel(true);
    const recovery = await readCodeTargetRecoveryClosedOwner(db, taskId);
    if (!recovery) throw new Error("Missing recovery cancellation");
    return { taskId, manifest, cancel, recovery };
  }

  it("binds the successful PR close even when an obsolete event advances the cursor", async () => {
    const { db } = first;
    const { taskId, manifest } = await prTask(secondRoot);
    const previousLifecycleEventId = await loadBaselineLifecycleEvent(first, taskId);
    const closeTime = "2026-01-02T00:00:00.001Z";
    const mergeTime = "2026-01-02T00:00:00.002Z";
    const cancelled = await db.transaction((tx) =>
      appendAndProjectTaskLifecycle(tx, {
        taskId,
        previousLifecycleEventId,
        dedupeKey: "pr-close",
        source: "system",
        payload: {
          type: "TaskCancelled",
          cycle: 1,
          cause: "pr_closed",
          providerOccurredAt: closeTime,
        },
      }),
    );
    expect(cancelled.applied).toBe(true);
    const completed = await db.transaction((tx) =>
      appendAndProjectTaskLifecycle(tx, {
        taskId,
        previousLifecycleEventId: cancelled.event.id,
        dedupeKey: "pr-merge",
        source: "system",
        payload: {
          type: "TaskCompleted",
          cycle: 1,
          cause: "pr_merged",
          providerOccurredAt: mergeTime,
        },
      }),
    );
    expect(completed.applied).toBe(true);
    const obsolete = await db.transaction((tx) =>
      appendAndProjectTaskLifecycle(tx, {
        taskId,
        previousLifecycleEventId: completed.event.id,
        dedupeKey: "obsolete",
        source: "system",
        payload: { type: "TaskFailed", cycle: 1, cause: "agent_exit" },
      }),
    );
    expect(obsolete.applied).toBe(false);
    expect(await loadBaselineLifecycleEvent(first, taskId)).toBe(obsolete.event.id);

    const report = await offlineBackfill(db, manifest, dry);
    const restore = { ...dry, baseline: report.baseline };
    const apply = { mode: "apply", baseline: report.baseline, cutoverReady: true } as const;
    const verify = { mode: "verify", baseline: report.baseline } as const;
    const shiftCompletion = (milliseconds: number) =>
      first.query(
        "update events set created_at=created_at + $1 * interval '1 millisecond' where id=$2",
        [milliseconds, completed.event.id],
      );
    const setMergeTime = (time: string) =>
      first.query(
        "update events set payload=jsonb_set(payload,'{providerOccurredAt}',to_jsonb($1::text)) where id=$2",
        [time, completed.event.id],
      );
    const terminalId = async () =>
      (await loadTaskLifecycleReplay(db, taskId)).state.terminalOwner?.eventId;
    expect(await terminalId()).toBe(completed.event.id);
    // A provider tie leaves the cancellation in force despite the projected success.
    await setMergeTime(closeTime);
    expect(await terminalId()).toBe(cancelled.event.id);
    await expect(offlineBackfill(db, manifest, restore)).rejects.toThrow("baseline");
    await expect(offlineBackfill(db, manifest, apply)).rejects.toThrow("baseline");
    await setMergeTime(mergeTime);

    await shiftCompletion(1);
    expect(await terminalId()).toBe(completed.event.id);
    await expect(offlineBackfill(db, manifest, restore)).rejects.toThrow("baseline");
    await expect(offlineBackfill(db, manifest, apply)).rejects.toThrow("baseline");
    await shiftCompletion(-1);
    expect(await offlineBackfill(db, manifest, restore)).toEqual(report);
    expect(await offlineBackfill(db, manifest, apply)).toEqual(report);
    expect(await offlineBackfill(db, manifest, verify)).toEqual(report);
    await setMergeTime(closeTime);
    await expect(offlineBackfill(db, manifest, verify)).rejects.toThrow("baseline");
    await setMergeTime(mergeTime);
    await shiftCompletion(1);
    await expect(offlineBackfill(db, manifest, verify)).rejects.toThrow("baseline");
  });

  it("binds the applied recovery cancellation even when the PR stays attached", async () => {
    const { db } = first;
    const { taskId, manifest, recovery } = await archivedPr(secondRoot);
    const report = await offlineBackfill(db, manifest, dry);
    const restore = { ...dry, baseline: report.baseline };
    const apply = { mode: "apply", baseline: report.baseline, cutoverReady: true } as const;
    const shiftClosure = (milliseconds: number) =>
      first.query(
        "update task_states set phase_changed_at=phase_changed_at + $1 * interval '1 millisecond' where task_id=$2",
        [milliseconds, taskId],
      );
    await shiftClosure(1);
    expect(await readCodeTargetRecoveryClosedOwner(db, taskId)).toEqual(recovery);
    await expect(offlineBackfill(db, manifest, restore)).rejects.toThrow("baseline");
    await expect(offlineBackfill(db, manifest, apply)).rejects.toThrow("baseline");
    await shiftClosure(-1);
    expect(await offlineBackfill(db, manifest, restore)).toEqual(report);
    const loseRecovery = () =>
      first.query("update events set payload=payload-'codeTargetRecoveryReopen' where id=$1", [
        recovery.closedEventId,
      ]);
    await loseRecovery();
    expect(await readCodeTargetRecoveryClosedOwner(db, taskId)).toBeNull();
    await expect(offlineBackfill(db, manifest, restore)).rejects.toThrow("baseline");
    await expect(offlineBackfill(db, manifest, apply)).rejects.toThrow("baseline");
    expect(await db.select().from(projectGitRemotes)).toEqual([]);
    await first.query(
      `update events set payload=payload || '{"codeTargetRecoveryReopen":true}'::jsonb where id=$1`,
      [recovery.closedEventId],
    );
    expect(await offlineBackfill(db, manifest, restore)).toEqual(report);
    expect(await offlineBackfill(db, manifest, apply)).toEqual(report);
    expect(await readCodeTargetRecoveryClosedOwner(db, taskId)).toEqual(recovery);
    const verify = { mode: "verify", baseline: report.baseline } as const;
    await shiftClosure(1);
    await expect(offlineBackfill(db, manifest, verify)).rejects.toThrow("baseline");
    await shiftClosure(-1);
    expect(await offlineBackfill(db, manifest, verify)).toEqual(report);
    await loseRecovery();
    await expect(offlineBackfill(db, manifest, verify)).rejects.toThrow("baseline");
  });

  it("blocks retirement only while the applied PR cancellation authorizes recovery", async () => {
    const { db } = first;
    const { taskId, manifest, cancel } = await archivedPr(root);
    await db
      .update(tasks)
      .set(withTaskExecutionPolicy({ deliveryCode: "not_required" }))
      .where(eq(tasks.id, taskId));
    await expect(offlineBackfill(db, manifest, dry)).rejects.toThrow("reopenable PR recovery");
    expect(await db.select().from(projectGitRemotes)).toEqual([]);
    await cancel(false);
    expect(await readCodeTargetRecoveryClosedOwner(db, taskId)).toBeNull();
    await expect(offlineBackfill(db, manifest, dry)).resolves.toMatchObject({
      pins: 1,
      remotes: 2,
    });
  });

  it("pins proven PR-head Other but not scratch, keeps branches distinct and retires only settled history", async () => {
    const { db } = first;
    await db
      .update(projects)
      .set({
        repoUrl: root.repoUrl,
        gitProvider: root.gitProvider,
        forgeRepoId: "42",
        defaultBranch: "trunk",
      })
      .where(eq(projects.id, "one"));
    const fixture = { ...owner, userId: "member", roleId: "role", workflowId: "workflow" };
    await first.query(
      "insert into users(id,name,email) values ('member','member','owner@example.org')",
    );
    await first.query(
      "insert into roles(id,project_id,name,description,system_prompt,agent) values ('role','one','role','','','{}')",
    );
    await first.query(
      "insert into workflows(id,project_id,name,coordinator_role_id) values ('workflow','one','workflow','role')",
    );
    const live = await insertTaskWithBaselineState(first, fixture, { number: 1 });
    const past = await insertTaskWithBaselineState(first, fixture, { number: 2 });
    const scratch = await insertTaskWithBaselineState(first, fixture, { number: 3 });
    await db
      .update(tasks)
      .set(withTaskExecutionPolicy({ deliveryCode: "not_required" }))
      .where(eq(tasks.id, scratch));
    await db
      .update(tasks)
      .set(withTaskExecutionPolicy({ deliveryCode: "not_required" }))
      .where(eq(tasks.id, live));
    const target = {
      kind: "trigger_pr_head",
      repository: {
        repoUrl: "https://github.com/Team/Repo",
        forgeRepoId: "42",
        provider: "github",
      },
      branch: "feature/foo",
      baseBranch: "main",
      initialHeadSha: "a".repeat(40),
    };
    await first.query(
      "update tasks set code_target=$1::jsonb, base_branch='override' where id=$2",
      [JSON.stringify(target), live],
    );
    const agent = {
      roleId: "role",
      state: "idle" as const,
      agentConfig: { type: "claude" as const, model: "sonnet" },
      worktreePath: "",
      branchName: "local",
      wireName: "worker",
    };
    const snap = {
      kind: "git" as const,
      projectId: "one",
      repoUrl: root.repoUrl,
      gitProvider: root.gitProvider,
      readOnly: false,
      defaultBranch: "old-default",
    };
    await db.insert(agents).values([
      { ...agent, taskId: live, executionRepo: snap },
      {
        ...agent,
        taskId: scratch,
        executionRepo: { ...snap, projectId: "two", readOnly: true, repoUrl: other.repoUrl },
      },
    ]);
    const current = { ...root, webhookId: null, verifiedAt, pat: null };
    const code = [
      { ...root, taskId: live, defaultBranch: "old-default", settled: false },
      { ...secondRoot, taskId: past, defaultBranch: "historical-default", settled: true },
    ];
    const manifest = {
      snapshotId: "backup",
      snapshotAt: verifiedAt,
      projects: [{ ...owner, current, code }, empty],
    };
    await expect(
      offlineBackfill(
        db,
        {
          ...manifest,
          projects: [
            { ...owner, current: { ...current, verifiedAt: "2025-01-02T00:00:00.000Z" }, code },
            empty,
          ],
        },
        dry,
      ),
    ).rejects.toThrow("outside snapshot");
    await expect(offlineBackfill(db, manifest, dry)).rejects.toThrow("unsettled");
    await first.query(
      "update task_states set phase='closed', outcome='success',closure_cause='user',finished_at=now() where task_id=$1",
      [past],
    );
    await expect(offlineBackfill(db, manifest, dry)).rejects.toThrow("reopenable");
    await first.query("update task_states set outcome='abandoned' where task_id=$1", [past]);
    const effect = await insertPendingEffect(first, {
      taskId: past,
      lifecycleEventId: await loadBaselineLifecycleEvent(first, past),
      kind: "runtime_wake",
      target: "worker",
    });
    await first.query("update task_effects set state='dead' where id=$1", [effect]);
    await expect(offlineBackfill(db, manifest, dry)).rejects.toThrow("unsettled");
    await first.query(
      "update task_effects set last_error='Task paused by user.',ambiguous_at=now() where id=$1",
      [effect],
    );
    await expect(offlineBackfill(db, manifest, dry)).rejects.toThrow("unsettled");
    await first.query("update task_effects set ambiguous_at=null where id=$1", [effect]);
    const withoutTargetProof = {
      ...owner,
      current,
      code: code.filter((item) => item.taskId !== live),
    };
    await expect(
      offlineBackfill(db, { ...manifest, projects: [withoutTargetProof, empty] }, dry),
    ).rejects.toThrow("missing or unexpected task proof");
    const conflicting = code.map((item) =>
      item.taskId === live ? { ...item, forgeRepoId: "99" } : item,
    );
    await expect(
      offlineBackfill(
        db,
        { ...manifest, projects: [{ ...owner, current, code: conflicting }, empty] },
        dry,
      ),
    ).rejects.toThrow("code target mismatch");
    const reused = structuredClone(manifest);
    for (const p of reused.projects)
      for (const item of p.code) if (item.taskId === past) item.repoUrl = root.repoUrl;
    await expect(offlineBackfill(db, reused, dry)).rejects.toThrow("reused");
    for (const diff of [{ projectId: "two" }, { repoUrl: other.repoUrl }]) {
      await db
        .update(agents)
        .set({ executionRepo: { ...snap, ...diff } })
        .where(eq(agents.taskId, live));
      await expect(offlineBackfill(db, manifest, dry)).rejects.toThrow("writable execution");
    }
    await db.update(agents).set({ executionRepo: snap }).where(eq(agents.taskId, live));
    const lease = {
      codeTargetRemoteHeadSha: "b".repeat(40),
      codeTargetAdoptFromSha: null,
      codeTargetPushRefusedAt: null,
      codeTargetEpoch: 2,
    };
    await db.update(tasks).set(lease).where(eq(tasks.id, live));
    const report = await offlineBackfill(db, manifest, dry);
    expect(report).toMatchObject({ projects: 2, remotes: 2, pats: 0, tasks: 3, pins: 2 });
    const restore = { ...dry, baseline: report.baseline };
    for (const drift of [
      { codeTargetRemoteHeadSha: null },
      { codeTargetAdoptFromSha: target.initialHeadSha },
      { codeTargetPushRefusedAt: new Date(verifiedAt) },
      { codeTargetEpoch: 3 },
    ]) {
      await db
        .update(tasks)
        .set({ ...lease, ...drift })
        .where(eq(tasks.id, live));
      await expect(offlineBackfill(db, manifest, restore)).rejects.toThrow("baseline");
    }
    await db.update(tasks).set(lease).where(eq(tasks.id, live));
    expect(await offlineBackfill(db, manifest, restore)).toEqual(report);
    await db.update(tasks).set({ baseBranch: "drift" }).where(eq(tasks.id, live));
    const apply = { mode: "apply", baseline: report.baseline, cutoverReady: true } as const;
    await expect(offlineBackfill(db, manifest, apply)).rejects.toThrow("baseline");
    await db.update(tasks).set({ baseBranch: "override" }).where(eq(tasks.id, live));
    const before = await db.select().from(tasks).orderBy(tasks.id);
    await offlineBackfill(db, manifest, apply);
    const origin = await originalWebhookRemote(db, owner);
    const [historical] = await db
      .select()
      .from(projectGitRemotes)
      .where(eq(projectGitRemotes.state, "retired"));
    expect(historical).toMatchObject({
      isDefault: false,
      defaultBranch: "historical-default",
      repoUrl: other.repoUrl,
    });
    expect(origin).toMatchObject({ defaultBranch: "trunk", isDefault: true });
    expect(await db.select().from(tasks).orderBy(tasks.id)).toEqual(
      before.map((row) => ({
        ...row,
        remoteId: row.id === live ? origin?.id : row.id === past ? historical?.id : null,
      })),
    );
    expect(await originalWebhookRemote(db, empty)).toBeNull();
    await db.update(tasks).set({ codeTargetRemoteHeadSha: null }).where(eq(tasks.id, live));
    await expect(
      offlineBackfill(db, manifest, { mode: "verify", baseline: report.baseline }),
    ).rejects.toThrow("baseline");
  });
});
