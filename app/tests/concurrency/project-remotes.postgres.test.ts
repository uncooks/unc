import { mintTaskEventId } from "@/server/engine/events";
import { defaultAgentBranchName } from "@/lib/branch-name-template";
import { COORDINATOR_WIRE_NAME } from "@/lib/task-status-agent";
import { createStagedForgeMailboxJob } from "@/server/integrations/routing/mailbox";
import { runtimeSpawnAttemptFromEffect } from "@/server/task-state/effects/runtime-spawn";
import {
  deferredPostCommitWork,
  type DeferredPostCommitWork,
  deferredPendingInputTargets,
} from "@/server/task-state/effects/deferred-dispatch";
import * as routedStart from "@/server/engine/routed-task-start";
import { startRoutedTask } from "@/server/engine/routed-task-start";

import { cp, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { conversionProjects } from "../../scripts/conversion-project";
import { runMigrations } from "../../scripts/db-migrate";
import { forgeSeedDefinitions } from "@/server/integrations/forge/seed-definitions";
import { scopedKey, type NormalizedOccurrence } from "@/server/integrations/routing/registry";
import { normalizeGithub } from "@/server/integrations/forge/github/normalize";
import { createLoopInput } from "@/server/trpc/routers/loop-input";
import { channelLogicalKey } from "@/server/integrations/routing/channel-identity";
import { deriveExecutionPolicy } from "@/lib/task-policy";

import * as remoteConnection from "@/server/git/remote-connection";
import * as remoteSettingsLock from "@/server/git/remote-settings-lock";
import * as providerDispatch from "@/server/git/provider";
import * as accountDeletion from "@/server/db/account-deletion-authority";
import { describeDbError } from "@/server/db/error";
import { SHARED_CONTENTION_RETRY } from "@/server/db/retry";
import { useFakeContentionClock, withSpentContentionBudget } from "../helpers/contention-clock";
import { heldDelivery, holdLocks } from "../helpers/postgres-lock-probes";
import {
  projectRepositoryMetadata,
  defaultRepositoryConnections,
} from "@/server/git/project-repository-metadata";
import { projectRouter } from "@/server/trpc/routers/project";
import { playbookRouter } from "@/server/trpc/routers/playbook";
import { createHash, createHmac } from "node:crypto";
import { lockRemoteSettings, removalBlockers } from "@/server/git/remote-settings";

import { z } from "zod";
import { projectRemotesRouter } from "@/server/trpc/routers/project-remotes";
import { ulid } from "ulid";
import type { JsonObject, JsonValue } from "@/lib/json-value";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { flushBackgroundWork } from "@/server/engine/background";
import { requestHardDeletion } from "@/server/engine/hard-deletion";
import {
  digest,
  legacyOriginId,
  originalPatAuthority,
  originalWebhookRemote,
} from "@/server/git/legacy-authority";

import {
  insertTaskWithBaselineState,
  insertPendingEffect,
  loadBaselineLifecycleEvent,
  seedProjectFixture,
} from "../helpers/postgres-task-state";
import { lockRemoteCoverage, type RemoteRef } from "@/server/git/remote-connection";
import {
  cancelStagedForgeRepositoryFactsForDeletion,
  handoffStagedForgeRepositoryFact,
  hasPendingForgeRepositoryFacts,
} from "@/server/integrations/forge/staged-repository-facts";
import { FORGE_STAGED_FACT_CONNECTION_KEY } from "@/server/integrations/forge/staged-fact-namespace";
import { createForgeOccurrenceEnricher } from "@/server/integrations/forge/enrich";
import type { ForgeRoutingClientFactory } from "@/server/integrations/forge/client";
import { readRemoteAuthoritativeCiReadiness } from "@/server/integrations/forge/ci-readiness";
import { getScheduledForgeJobs } from "@/server/scheduler/repository-jobs";
import { runTasklessExpiry } from "@/server/scheduler/taskless-expiry";
import {
  connectRemoteForgeAutomation,
  getRemoteForgeAutomationStatus,
} from "@/server/integrations/forge/automation";
import {
  forgeAuthorityKind,
  forgeConnectionKey,
  forgeSeedSystemKey,
  type ForgeFrozenAuthority,
} from "@/server/integrations/forge/contracts";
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
import { getForgeTokenMinter } from "@/server/git/forge-token-minter";
import {
  lockInstallationReconcile,
  recordInstallationReconciled,
} from "@/server/git/github-app/reconcile-pending";
import { handleGithubAppWebhook } from "@/server/git/github-app/app-webhook";
import { createRemoteGithubAppInstallationReceiver } from "@/server/git/github-app/remote-webhook-fanout";

import { createGitPat, replaceGitPat, setGitPatAccess } from "@/server/git/pat-lifecycle";

import { createRemoteHookCleanup } from "@/server/git/remote-hook-cleanup";
import {
  expireRemoteHookDeliveries,
  recoverRemoteHookDeliveries,
  remoteHookDelivery,
} from "@/server/git/remote-hook-delivery";
import { remoteHookDispatch } from "@/server/git/remote-hook-dispatch";

import { WEBHOOK_EVENTS_VERSION } from "@/server/git/hook-policy";
import { createRemoteHookRegistration } from "@/server/git/remote-hook-registration";
import { receiveRemoteWebhook } from "@/server/git/remote-webhook-receiver";
import type { RemoteHookConsumer } from "@/server/git/remote-hook-contracts";
import { authorityForRuntime, markRuntimeReady } from "@/server/runtime/connection";
import { runtimeLeaseFreshSql } from "@/server/runtime/connection-lease";

import {
  controlPlaneToRuntimeMessageSchema,
  REPOSITORY_BOUND_HOOKS_CAPABILITY,
  RUNTIME_PROTOCOL_VERSION,
  type ProviderOperation,
  type ControlPlaneToRuntimeMessage,
  providerOpErrorSchema,
} from "@/server/runtime/protocol";
import { proveBotWriteAccess, seedGitlabBot } from "../helpers/fake-gitlab-bot";
import { setTestDb } from "@/server/db/client";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { gitTokenBinding } from "@/lib/sealed-secret";
import {
  accounts,
  members,
  projectHookCleanups,
  projectHookReconciles,
  projectBranchRules,
  projectWebhookRegistrations,
  agents,
  events,
  pendingAgentInputs,
  taskEffects,
  accountIntegrations,
  accountIntegrationProjects,
  credentialAccounts,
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
  roles,
  runtimes,
  secrets,
  taskChannels,
  taskSubscriptions,
  taskStates,
  taskParticipants,
  projectSerials,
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
  retireProjectRemote,
  setDefaultProjectRemote,
} from "@/server/git/project-remotes";

import { verifiedPatCoverage, patSecretTimestamp } from "@/server/git/pat-storage";
import { repositoryCoordinates, repositoryIdentityKey } from "@/server/git/repo-url";
import {
  historicalRepositoryCoordinates,
  readTaskPinnedRepository,
  recordRepositoryObservationsInTransaction,
} from "@/server/git/repository-conflict";
import { getEnvelopeWithIdentity, putSealedSecret, SECRET_NAMES } from "@/server/kbs/secrets-store";

import { APP_SECRET_COLUMNS, appSecretColumnRef } from "@/server/app-secrets/columns";
import { decryptAppSecret, encryptAppSecret } from "@/server/app-secrets/aead";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  type PostgresTestEnv,
  type PostgresSession,
} from "../helpers/postgres";
import { openTestSecret, sealTestSecret, seedAccount, unverifiedPat } from "../helpers/secrets";
import { FAKE_GITHUB_APP_CREDENTIALS, stubFakeGithubAppEnv } from "../helpers/fake-github-app";

import { must } from "../helpers/assert";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { signalEnvelope } from "../helpers/runtime-signal";
import WebSocket from "../helpers/runtime-test-websocket";
import type { RawData } from "ws";
import { socketCheckpoint, startRuntimeWsTestServer } from "../helpers/runtime-ws-server";

import * as remoteCredentials from "@/server/git/remote-credentials";
import { refreshAsMember } from "../helpers/remote-branch-rules";
import {
  settleSelectedMissingBranchPolicy,
  SIGNING_SETTLEMENT_ATTEMPTS,
} from "@/server/git/remote-branch-rules";
import { checkSelectedBaseBranch } from "@/server/engine/runtime-pinning";
import { readTaskRepositoryIdentity } from "@/server/git/task-repository";
import { CoverageChangedError } from "@/server/git/coverage-changed-error";
import { GitProviderError } from "@/server/git/errors";
import { signedCommitsBaseMessage } from "@/lib/connection-label";
import { createTaskWithLifecycle } from "@/server/task-state/create";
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
    next(caller?: Promise<object> | Promise<void>): Promise<HeldRuleRead> {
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
    await seedFixtureProjects();
  }, 120000);

  async function seedFixtureProjects() {
    const { db } = first;
    await seedAccount(db, { id: owner.accountId, slug: "org" });
    await seedAccount(db, { id: "other", slug: "other" });
    await db
      .insert(projects)
      .values(["one", "two"].map((id) => ({ id, slug: id, accountId: owner.accountId })));
  }

  async function resetToPublishedPrefix() {
    await env.destroy();
    env = await createPostgresTestEnv({
      label: "project_remotes_prefix",
      schema: { kind: "app" },
      templateBuild: {
        name: "unc_pgtest_tpl_project_remotes_published",
        bootstrap: async (databaseUrl) => {
          const migrations = fileURLToPath(new URL("../../drizzle/migrations/", import.meta.url));
          const prefix = await mkdtemp(join(tmpdir(), "unc-project-remotes-"));
          try {
            for (const name of (await readdir(migrations)).sort()) {
              if (name > "20261215134903_task_retention_point_guard_locks") break;
              await cp(join(migrations, name), join(prefix, name), { recursive: true });
            }
            await runMigrations({ databaseUrl, migrationsFolder: prefix });
          } finally {
            await rm(prefix, { recursive: true, force: true });
          }
        },
      },
    });
    first = await env.session("first");
    await seedFixtureProjects();
  }

  function migrateHistoricalRows() {
    return runMigrations({ databaseUrl: env.url });
  }

  async function saveHistoricalRegistration(
    row: Pick<
      typeof projectWebhookRegistrations.$inferInsert,
      | "id"
      | "projectId"
      | "provider"
      | "repoUrl"
      | "state"
      | "webhookId"
      | "createdAt"
      | "providerDispatchStartedAt"
      | "providerDispatchLeaseUntil"
    >,
  ) {
    await first.db.execute(sql`
      INSERT INTO project_webhook_registrations
        (id, project_id, provider, repo_url, state, webhook_id, created_at,
         provider_dispatch_started_at, provider_dispatch_lease_until)
      VALUES (${row.id}, ${row.projectId}, ${row.provider}, ${row.repoUrl}, ${row.state},
              ${row.webhookId ?? null}, ${row.createdAt?.toISOString() ?? new Date().toISOString()},
              ${row.providerDispatchStartedAt?.toISOString() ?? null},
              ${
                typeof row.providerDispatchLeaseUntil === "object" &&
                row.providerDispatchLeaseUntil instanceof Date
                  ? row.providerDispatchLeaseUntil.toISOString()
                  : null
              })
    `);
  }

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

  it("keeps historical task bases across default changes and a repository repoint", async () => {
    await resetToPublishedPrefix();
    const f = await seedProjectFixture(first);
    const { db } = first;
    const repoUrl = "https://github.com/team/previous";
    const snap = {
      kind: "git" as const,
      projectId: f.projectId,
      repoUrl,
      effectiveRepoUrl: repoUrl,
      gitProvider: "github" as const,
      readOnly: false,
      verifiedOwner: {
        provider: "github" as const,
        forgeOrigin: "https://github.com",
        repositoryId: "41",
      },
    };
    const expected = [];
    for (const [index, defaultBranch] of ["main", "develop"].entries()) {
      const taskId = crypto.randomUUID();
      await first.query(
        `INSERT INTO tasks
           (id, project_id, workflow_id, created_by, number, slug, title, content,
            base_branch, delivery_code, execution_policy)
         VALUES ($1,$2,$3,$4,$5,left($1::text,31),'Historical task','Historical task',$6,'required','{}')`,
        [taskId, f.projectId, f.workflowId, f.userId, index + 1, defaultBranch],
      );
      await db.insert(agents).values({
        taskId,
        roleId: f.roleId,
        state: "unknown",
        agentConfig: { type: "claude", model: "sonnet" },
        worktreePath: "/worktree",
        branchName: "local",
        wireName: "worker",
        executionProjectId: f.projectId,
        executionRepo: { ...snap, defaultBranch },
      });
      expected.push({ id: taskId, baseBranch: defaultBranch });
    }
    await db
      .update(conversionProjects)
      .set({
        repoUrl: "https://github.com/team/current",
        gitProvider: "github",
        forgeRepoId: "42",
        defaultBranch: "trunk",
      })
      .where(eq(conversionProjects.id, f.projectId));
    await migrateHistoricalRows();
    const history = await db
      .select()
      .from(projectGitRemotes)
      .where(eq(projectGitRemotes.repoUrl, repoUrl));
    expect(history).toMatchObject([{ state: "retired", isDefault: false, forgeRepoId: "41" }]);
    const pinned = await db
      .select({ id: tasks.id, baseBranch: tasks.baseBranch })
      .from(tasks)
      .where(eq(tasks.remoteId, must(history[0], "retained repository").id))
      .orderBy(tasks.number);
    expect(pinned).toEqual(expected);
  });

  it.each([80, 443])(
    "uses the exact TLS port %i for a converted logical GitLab PAT and signed callback",
    async (port) => {
      await resetToPublishedPrefix();
      vi.stubEnv("UNC_PUBLIC_URL", "https://control.test");
      const { db } = first;
      const logical = `http://gitlab.example:${port}/team/repo`;
      const tls = new URL(logical.replace("http:", "https:")).href;
      const key = `whsec_${Buffer.alloc(32, 7).toString("base64")}`;
      const callback = "https://control.test/api/webhooks/one";
      for (const projectId of ["one", "two"]) {
        await db
          .update(conversionProjects)
          .set({
            repoUrl: logical,
            gitProvider: "gitlab",
            forgeRepoId: "42",
            forgeAutomation: {
              runtimeId: null,
              implementWorkflowId: "implement",
              converseWorkflowId: "converse",
              runAsUserId: "owner",
              provider: "gitlab",
              connectionKey: "pat:" + projectId,
              host: new URL(logical).host,
              repositoryId: "42",
            },
            defaultBranch: "main",
            ...(projectId === "one"
              ? {
                  webhookId: "17",
                  webhookSecret: encryptAppSecret(
                    { table: "projects", column: "webhook_secret_ciphertext", rowId: projectId },
                    key,
                  ),
                }
              : {}),
          })
          .where(eq(conversionProjects.id, projectId));
        await putSealedSecret(db, {
          accountId: owner.accountId,
          scope: "project",
          scopeId: projectId,
          name: SECRET_NAMES.gitToken,
          ...(await sealTestSecret(
            db,
            owner.accountId,
            "legacy-token",
            gitTokenBinding(projectId === "one" ? tls : logical),
          )),
        });
      }
      const createdBy = await seedRemoteAdmin();
      const connection = {
        accountId: owner.accountId,
        provider: "gitlab" as const,
        connectionKey: "pat:one",
      };
      const seed = {
        provider: connection.provider,
        connectionKey: connection.connectionKey,
        projectId: "one",
      };
      await db
        .insert(integrationConnectionDefaults)
        .values({ ...connection, defaultProjectId: "one" });
      await db
        .insert(integrationLoopSeedStates)
        .values({ ...seed, schemaVersion: 1, catalogVersion: 7 });
      await db.insert(projectLoops).values({
        ...owner,
        createdBy,
        name: "Customized release",
        action: "follow_up",
        priority: 21,
        enabled: false,
      });
      const loops = await db.select().from(projectLoops);
      await db
        .insert(integrationLoopSeedDemands)
        .values({ ...seed, createdAt: new Date("2025-01-03Z") });
      const demand = () =>
        db.select().from(integrationLoopSeedDemands).orderBy(integrationLoopSeedDemands.id);
      const pending = await demand();
      const [before] = await db.select().from(secrets).where(eq(secrets.scopeId, "one"));
      await migrateHistoricalRows();
      const original = must(await originalWebhookRemote(db, owner), "logical selection");
      expect(original.repoUrl).toBe(logical);
      const admin = remoteSettingsCaller(first, createdBy);
      using dispatch = vi.spyOn(remoteHookDispatch, "send");
      expect(
        await admin.registerHook({
          ...owner,
          remoteId: original.id,
          version: (await admin.get(owner)).version,
        }),
      ).toEqual({ outcome: "failed" });
      expect(dispatch).not.toHaveBeenCalled();
      expect(original.forgeAutomation).toMatchObject({
        host: new URL(tls).host,
        connectionKey: "pat:one",
        repositoryId: "42",
      });
      const scoped = forgeSeedStorageKey("pat:one", original.id);
      expect(await db.select().from(integrationConnectionDefaults)).toContainEqual({
        ...forgeRepositoryDefaultKey(connection, { origin: new URL(tls).origin, id: "42" }),
        defaultProjectId: "one",
      });
      expect(await db.select().from(integrationLoopSeedStates)).toMatchObject([
        { ...seed, connectionKey: scoped, catalogVersion: 7 },
      ]);
      expect(await demand()).toEqual(
        pending.map((d) =>
          d.projectId === "one" && d.provider === "gitlab" && d.connectionKey === "pat:one"
            ? { ...d, connectionKey: scoped }
            : d,
        ),
      );
      expect(await db.select().from(projectLoops)).toEqual(loops);
      const ref = { ...owner, remoteId: original.id };
      const other = { ...owner, projectId: "two" };
      for (const purpose of ["automation", "publication", "recovery"] as const) {
        const { anchor } = await remoteConnection.requireRemoteSelection(db, ref, purpose);
        expect(anchor).toMatchObject({
          repoUrl: tls,
          forgeRepoId: "42",
          slot: { secretId: before?.id },
        });
        await remoteConnection.currentRemoteSelection(db, anchor);
        expect(
          await db.select().from(secrets).where(eq(secrets.scopeId, anchor.integrationId)),
        ).toMatchObject([{ ciphertext: before?.ciphertext, bindTarget: new URL(tls).origin }]);
        await expect(
          remoteConnection.requireRemoteSelection(
            db,
            { ...other, remoteId: legacyOriginId(other) },
            purpose,
          ),
        ).rejects.toThrow();
      }
      const { getAccountGitPat, previewAccountGitPatImpact } =
        await import("@/server/git/pat-projections");
      const { readPatCoverage } = await import("../helpers/pat-coverage");
      const { anchor } = await remoteConnection.requireRemoteSelection(db, ref);
      const adminTarget = {
        actorUserId: createdBy,
        accountId: owner.accountId,
        integrationId: anchor.integrationId,
      };
      const detail = await getAccountGitPat(db, adminTarget);
      expect(detail).toMatchObject({
        status: "unverified",
        coverage: [{ verifiedAt: null }],
        impact: [{ projectId: "one", remoteId: original.id, repoUrl: logical }],
      });
      const { prepareForgeRemoteAuthority } =
        await import("@/server/integrations/forge/remote-authority");
      const { discoverDestinations } = await import("@/server/integrations/forge/remote-ingress");
      const authority = must(await prepareForgeRemoteAuthority(db, ref), "converted automation");
      await remoteConnection.currentRemoteSelection(db, authority.anchor, {
        branchIndependent: true,
      });
      const routing = await db.transaction((tx) =>
        discoverDestinations(
          tx,
          { ...ref, provider: "gitlab", origin: new URL(tls).origin, forgeRepoId: "42" },
          authority,
        ),
      );
      expect([...routing.destinations.keys()]).toEqual(["one"]);
      const consumer = vi.fn<RemoteHookConsumer>(() => Promise.resolve("admitted" as const));
      const receive = (webUrl: string, id = 42, signingKey = key) =>
        receiveRemoteWebhook(
          signedRepositoryEvent(
            "gitlab",
            callback,
            JSON.stringify({ project: { id, web_url: webUrl } }),
            signingKey,
            webUrl === logical ? "original" : "message-1",
          ),
          { kind: "legacy", projectId: "one" },
          { db, consumer, delivery: remoteHookDelivery, upgrade: vi.fn() },
        );
      for (const url of [
        port === 80 ? "https://gitlab.example/team/repo" : "https://gitlab.example:80/team/repo",
        "https://other.example:80/team/repo",
        logical.replace("/team/", "/other/"),
        logical.replace(":" + port, port === 80 ? ":443" : ":80"),
      ])
        expect((await receive(url)).status).toBe(404);
      expect((await receive(logical, 43)).status).toBe(404);
      expect(
        (await receive(logical, 42, "whsec_" + Buffer.alloc(32, 8).toString("base64"))).status,
      ).toBe(401);
      expect(await (await receive(logical)).json()).toEqual({ status: "admitted" });
      expect(await (await receive(logical)).json()).toEqual({ status: "duplicate" });
      expect((await receive(tls, 43)).status).toBe(404);
      expect(await (await receive(tls)).json()).toEqual({ status: "admitted" });
      expect(await (await receive(tls)).json()).toEqual({ status: "duplicate" });
      expect(consumer).toHaveBeenCalledTimes(2);
      for (const [, delivery] of consumer.mock.calls)
        expect(delivery.input.target).toMatchObject({ repoUrl: tls, origin: new URL(tls).origin });
      const selected = { mode: "selected_projects" as const, projectIds: ["one", "two"] };
      for (const access of [
        { mode: "selected_projects" as const, projectIds: ["two"] },
        { mode: "all_projects" as const },
      ]) {
        const revoke = await previewAccountGitPatImpact(db, { ...adminTarget, access });
        expect(revoke).toMatchObject({ current: detail.impact, lost: detail.impact, proposed: [] });
        await setGitPatAccess(db, {
          ...adminTarget,
          access,
          lifecycleRevision: revoke.lifecycleRevision,
          accessRevision: revoke.accessRevision,
        });
        expect((await getAccountGitPat(db, adminTarget)).impact).toEqual([]);
        await expect(remoteConnection.requireRemoteSelection(db, ref)).rejects.toThrow();
        const restore = await previewAccountGitPatImpact(db, { ...adminTarget, access: selected });
        expect(restore).toMatchObject({ current: [], lost: [], proposed: detail.impact });
        await setGitPatAccess(db, {
          ...adminTarget,
          access: selected,
          lifecycleRevision: restore.lifecycleRevision,
          accessRevision: restore.accessRevision,
        });
        expect((await getAccountGitPat(db, adminTarget)).impact).toEqual(restore.proposed);
        expect((await remoteConnection.requireRemoteSelection(db, ref)).anchor.integrationId).toBe(
          anchor.integrationId,
        );
        await expect(
          remoteConnection.requireRemoteSelection(db, {
            ...other,
            remoteId: legacyOriginId(other),
          }),
        ).rejects.toThrow();
        expect(
          await readPatCoverage(db, {
            accountId: owner.accountId,
            projectId: null,
            provider: "gitlab",
            origin: new URL(tls).origin,
            forgeRepoId: "42",
          }),
        ).toEqual([]);
      }
    },
  );

  it("authenticates the original callback across the drain and explicitly abandons unproved custody", async () => {
    await resetToPublishedPrefix();
    const { db } = first;
    vi.stubEnv("UNC_PUBLIC_URL", "https://control.test");
    const callback = "https://control.test/api/webhooks/one";
    const repoUrl = "https://github.com/team/app";
    const secret = "signed-hook";
    const body = JSON.stringify({
      repository: { id: 42, full_name: "team/app", html_url: repoUrl },
    });
    const signed = () => signedRepositoryEvent("github", callback, body, secret, "same-id", "ping");
    const api = remoteSettingsCaller(first, await seedRemoteAdmin());
    await db
      .update(conversionProjects)
      .set({
        repoUrl,
        gitProvider: "github",
        forgeRepoId: "42",
        defaultBranch: "main",
        webhookSecret: encryptAppSecret(
          { table: "projects", column: "webhook_secret_ciphertext", rowId: "one" },
          secret,
        ),
        webhookId: "17",
        webhookEventsVersion: 99,
      })
      .where(eq(conversionProjects.id, "one"));
    await first.query(
      `INSERT INTO webhook_deliveries
         (id, project_id, scope, delivery_id, event, status, body_sha256)
       VALUES ('old','one','project','same-id','ping','failed',$1)`,
      [createHash("sha256").update(body).digest("hex")],
    );
    await expect(migrateHistoricalRows()).rejects.toThrow("Drain webhook deliveries");
    await first.query(
      "UPDATE webhook_deliveries SET status='done', completed_at=now() WHERE id='old'",
    );
    const scalar = async () =>
      first.query(
        "SELECT to_jsonb(d)-'remote_id' AS delivery FROM webhook_deliveries d WHERE scope='project'",
      );
    const history = await scalar();
    expect(history).toMatchObject([{ delivery: { delivery_id: "same-id", status: "done" } }]);
    await saveHistoricalRegistration({
      id: crypto.randomUUID(),
      projectId: "one",
      provider: "github",
      repoUrl,
      state: "unknown",
      providerDispatchStartedAt: new Date(1),
      providerDispatchLeaseUntil: new Date(Date.now() + 600_000),
    });
    await migrateHistoricalRows();
    const remote = must(await originalWebhookRemote(db, owner), "mapped callback");
    expect(remote).toMatchObject({
      webhookCredentialWitness: null,
      webhookRegistrarKind: null,
      webhookCallbackUrl: callback,
    });
    const consumer = vi.fn(() => Promise.resolve("admitted" as const));
    const receive = () =>
      receiveRemoteWebhook(
        signed(),
        { kind: "legacy", projectId: "one" },
        { db, consumer, delivery: remoteHookDelivery, upgrade: vi.fn() },
      );
    expect(await (await receive()).json()).toEqual({ status: "admitted" });
    expect(await (await receive()).json()).toEqual({ status: "duplicate" });
    expect(consumer).toHaveBeenCalledOnce();
    expect(await scalar()).toEqual(history);
    const target = async () => ({
      ...owner,
      remoteId: remote.id,
      version: (await api.get(owner)).version,
    });
    await db.insert(webhookDeliveries).values({
      id: "live",
      scope: "remote",
      remoteId: remote.id,
      projectId: "one",
      status: "failed",
      bodySha256: "0".repeat(64),
      event: "push",
      deliveryId: "unsettled",
    });
    expect((await api.removalPreflight(await target())).blockers.length).toBeGreaterThan(0);
    await db
      .update(webhookDeliveries)
      .set({ retryGaveUpAt: new Date() })
      .where(eq(webhookDeliveries.id, "live"));
    expect(await api.remove(await target())).toMatchObject({ retirement: { kind: "pending" } });
    expect((await receive()).status).toBe(404);
    await db.update(projectWebhookRegistrations).set({ providerDispatchLeaseUntil: new Date(2) });
    const restarted = remoteSettingsCaller(await env.session("resumed removal"), "remote-admin");
    expect(await restarted.removalPreflight(await target())).toMatchObject({
      retirement: { kind: "pending" },
    });
    expect(await restarted.remove(await target())).toMatchObject({
      retirement: { kind: "settled", orphan: true },
    });
    expect(await api.get(owner)).toMatchObject({ orphanedHooks: [remote.name] });
    expect(await api.remove(await target())).toMatchObject({
      retirement: { kind: "settled", orphan: true },
    });
    expect(await first.query("select state from project_webhook_registrations")).toEqual([
      { state: "retired" },
    ]);
    expect(
      await first.query(
        "select outcome from project_hook_cleanups where orphan_reported_at is not null",
      ),
    ).toEqual([{ outcome: "gave_up" }, { outcome: "gave_up" }]);
  });

  it("registers converted GitLab jobs and browser requests on the original TLS port", async () => {
    await resetToPublishedPrefix();
    vi.stubEnv("UNC_PUBLIC_URL", "https://control.test");
    const { db } = first;
    const logical = "http://gitlab.example:80/team/repo";
    const tls = "https://gitlab.example:80/team/repo";
    const admin = await seedRemoteAdmin();
    const api = remoteSettingsCaller(first, admin);
    for (const projectId of ["one", "two"]) {
      await db
        .update(conversionProjects)
        .set({ repoUrl: logical, gitProvider: "gitlab", forgeRepoId: "42", defaultBranch: "main" })
        .where(eq(conversionProjects.id, projectId));
      await putSealedSecret(db, {
        accountId: owner.accountId,
        scope: "project",
        scopeId: projectId,
        name: SECRET_NAMES.gitToken,
        ...(await sealTestSecret(db, owner.accountId, "legacy-token", gitTokenBinding(tls))),
      });
    }
    for (const projectId of ["one", "two"]) {
      await saveHistoricalRegistration({
        id: "unsent-" + projectId,
        projectId,
        provider: "gitlab",
        repoUrl: logical,
        state: "creating",
      });
    }
    await first.query(
      "insert into project_webhook_reconciles(project_id,due_at) values('one',now()) on conflict(project_id) do update set due_at=now()",
    );
    await migrateHistoricalRows();
    const runtime = await env.session("hook socket");
    const { runtimeId, apiKey } = await createTestRuntime(db, owner);
    setTestDb(runtime.db);
    const server = await startRuntimeWsTestServer();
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
      const session = must(authorityForRuntime(runtimeId), "hook socket");
      markRuntimeReady(runtimeId, session.connectionId, session.activeConnectionSeq);
      const sent: string[] = [];
      ws.on("message", (raw) => {
        const bytes = Buffer.isBuffer(raw)
          ? raw
          : Array.isArray(raw)
            ? Buffer.concat(raw)
            : Buffer.from(raw);
        const frame = controlPlaneToRuntimeMessageSchema.safeParse(JSON.parse(bytes.toString()));
        if (!frame.success || frame.data.command.type !== "ProviderOp") return;
        const { command } = frame.data;
        expect(command.repoUrl).toBe(tls);
        expect(command.op).toMatchObject({ expectedRepositoryId: "42" });
        sent.push(command.op.type);
        ws.send(
          JSON.stringify({
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: frame.data.commandId,
            accepted: true,
            result: {
              ok: true,
              value: command.op.type === "registerWebhook" ? { id: String(sent.length) } : null,
            },
          }),
        );
      });
      const { createRemoteHookReconcileJob, createRemoteHookCleanupJob } =
        await import("@/server/git/remote-hook-jobs");
      const { remoteLifecycle } = await import("@/server/git/remote-lifecycle");
      const { registration, cleanup } = remoteLifecycle();
      const restarted = await env.session("hook restart");
      const job = createRemoteHookReconcileJob(restarted.db, { registration, cleanup });
      const live = must((await job.claim(restarted.db, { limit: 1 }))[0], "converted demand");
      const wait = await job.run(live);
      expect(wait).toMatchObject({ preserveRetry: true });
      expect("next" in wait && wait.next).toBeInstanceOf(Date);
      await job.complete(live, wait);
      expect(sent).toEqual([]);
      const two = { ...owner, projectId: "two" };
      const secondRef = { ...two, remoteId: legacyOriginId(two) };
      expect(await api.hookStatus(secondRef)).toMatchObject({
        registrationPending: true,
        canRegister: false,
      });
      const waiting = await api.registerHook({
        ...secondRef,
        version: (await api.get(two)).version,
      });
      expect(waiting.outcome).toBe("pending");
      expect("notBefore" in waiting && waiting.notBefore).toBeInstanceOf(Date);
      expect(sent).toEqual([]);
      await first.query(
        "update project_webhook_registrations set created_at=now()-interval '10 minutes' where remote_id is null; update project_hook_reconciles set due_at=now() where project_id='one'",
      );
      expect(await api.hookStatus(secondRef)).toMatchObject({
        registrationPending: false,
        canRegister: true,
      });
      expect(
        await first.query(
          "select state from project_webhook_registrations where remote_id is null",
        ),
      ).toEqual([{ state: "creating" }, { state: "creating" }]);
      const claim = must((await job.claim(restarted.db, { limit: 1 }))[0], "resumed demand");
      await job.complete(claim, await job.run(claim));
      expect(sent).toEqual(["registerWebhook"]);
      const input = async (projectId: string) => {
        const ref = { ...owner, projectId };
        return { ...ref, remoteId: legacyOriginId(ref), version: (await api.get(ref)).version };
      };
      expect(await api.registerHook(await input("two"))).toEqual({ outcome: "registered" });
      expect(sent).toEqual(["registerWebhook", "registerWebhook"]);
      expect(
        await first.query(
          "select state from project_webhook_registrations where remote_id is null",
        ),
      ).toEqual([{ state: "retired" }, { state: "retired" }]);
      for (const projectId of ["one", "two"]) {
        expect(await originalWebhookRemote(db, { ...owner, projectId })).toMatchObject({
          repoUrl: logical,
          webhookId: projectId === "one" ? "1" : "2",
          webhookRegistrarKind: "git_pat",
        });
      }
      expect(await api.remove(await input("one"))).toMatchObject({
        retirement: { kind: "pending" },
      });
      const cleanupJob = createRemoteHookCleanupJob(db, cleanup.worker);
      expect(await cleanupJob.claim(db, { limit: 1 })).toEqual([]);
      await first.query(
        "update project_webhook_registrations set provider_dispatch_started_at=now()-interval '10 minutes', provider_dispatch_lease_until=now()-interval '1 minute' where project_id='one'",
      );
      expect(await api.remove(await input("one"))).toMatchObject({
        retirement: { kind: "pending" },
      });
      const item = must((await cleanupJob.claim(db, { limit: 1 }))[0], "owned DELETE");
      await cleanupJob.complete(item, await cleanupJob.run(item));
      expect(sent).toEqual(["registerWebhook", "registerWebhook", "deleteWebhook"]);
      await first.query(
        "update project_hook_cleanups set provider_dispatch_started_at=now()-interval '10 minutes', provider_dispatch_lease_until=now()-interval '1 minute' where project_id='one'",
      );
      expect(await api.remove(await input("one"))).toMatchObject({
        retirement: { kind: "settled", orphan: false },
      });
    } finally {
      await server.close();
      setTestDb(null);
    }
  });

  async function withHookSetupSocket(
    provider: "github" | "gitlab",
    loseAck: boolean,
    run: (fixture: {
      input: RemoteRef & { version: string };
      api: ReturnType<typeof remoteSettingsCaller>;
      integrationId: string;
      runtimeId: string;
      frames: string[];
      /** Runs after the runtime received a command and before it answers. */
      onFrame: {
        current?: (type: string) => Promise<void>;
        /** Refuse the command, or close the socket without an answer. */
        fail?: Partial<Record<string, z.input<typeof providerOpErrorSchema> | "lost">>;
        /** The ID of the next created hook. */
        hookId?: string;
      };
    }) => Promise<void>,
  ) {
    vi.stubEnv("UNC_PUBLIC_URL", "https://control.test");
    const { db } = first;
    const origin = provider === "github" ? "https://github.com" : "https://gitlab.example";
    const repo = repositoryCoordinates(origin + "/team/hooks");
    const forgeRepoId = "42";
    const remote = await db.transaction((tx) =>
      insertProjectRemote(tx, {
        ...owner,
        ...repo,
        forgeRepoId,
        defaultBranch: "main",
        state: "attached",
      }),
    );
    const pat = unverifiedPat(owner.accountId);
    const config = { ...pat.config, provider, origin };
    await db.insert(accountIntegrations).values({ ...pat, accessMode: "all_projects", config });
    await putSealedSecret(db, {
      accountId: owner.accountId,
      scope: "account",
      scopeId: pat.id,
      name: SECRET_NAMES.gitPatToken,
      ...(await sealTestSecret(db, owner.accountId, "hook-test-token", gitTokenBinding(origin))),
    });
    const [slot] = await db
      .select({ id: secrets.id, updatedAt: patSecretTimestamp() })
      .from(secrets)
      .where(eq(secrets.scopeId, pat.id));
    await db
      .update(accountIntegrations)
      .set({
        config: { ...config, verifiedSecret: must(slot, "PAT slot") },
        coverage: [
          {
            forgeRepoId,
            repoUrl: repo.repoUrl,
            repoUrlKey: repo.repoUrlKey,
            verifiedAt: new Date().toISOString(),
          },
        ],
      })
      .where(eq(accountIntegrations.id, pat.id));
    const api = remoteSettingsCaller(first, await seedRemoteAdmin());
    const input = { ...owner, remoteId: remote.id, version: (await api.get(owner)).version };
    const runtime = await env.session("hook socket");
    const { runtimeId, apiKey } = await createTestRuntime(db, owner);
    setTestDb(runtime.db);
    const server = await startRuntimeWsTestServer();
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
            capabilities: [REPOSITORY_BOUND_HOOKS_CAPABILITY],
          }),
        ),
      );
      await ws.waitForAdmission();
      const session = must(authorityForRuntime(runtimeId), "hook socket");
      markRuntimeReady(runtimeId, session.connectionId, session.activeConnectionSeq);
      const frames: string[] = [];
      const onFrame: HookSocketRun["onFrame"] = {};
      const answer = async (raw: RawData) => {
        const bytes = Buffer.isBuffer(raw)
          ? raw
          : Array.isArray(raw)
            ? Buffer.concat(raw)
            : Buffer.from(raw);
        const frame = controlPlaneToRuntimeMessageSchema.safeParse(JSON.parse(bytes.toString()));
        if (!frame.success || frame.data.command.type !== "ProviderOp") return;
        const { op } = frame.data.command;
        const type =
          op.type === "updateWebhookEvents" ? (op.disabled ? "disable" : "enable") : op.type;
        frames.push(type);
        await onFrame.current?.(op.type);
        const failure = loseAck ? "lost" : onFrame.fail?.[type];
        if (failure === "lost") {
          ws.terminate();
          return;
        }
        ws.send(
          JSON.stringify({
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: frame.data.commandId,
            accepted: true,
            result: failure
              ? { ok: false, error: failure }
              : {
                  ok: true,
                  value:
                    op.type === "registerWebhook"
                      ? {
                          id: onFrame.hookId ?? "17",
                          ...(provider === "gitlab"
                            ? { signed: true, pendingActivation: true }
                            : {}),
                        }
                      : null,
                },
          }),
        );
      };
      ws.on("message", (raw) => void answer(raw));
      await run({ api, input, integrationId: pat.id, runtimeId, frames, onFrame });
    } finally {
      await server.close();
      setTestDb(null);
    }
  }

  const hookSetupBusy = {
    settings: 1,
    "attempt reservation": 2,
    "command preparation": 4,
    "command reservation": 5,
    permissions: 0,
    checkpoint: 0,
    install: 0,
  } as const;
  type HookSetupBusy = keyof typeof hookSetupBusy;
  const contentionCases = (Object.keys(hookSetupBusy) as HookSetupBusy[]).flatMap((point) => [
    { point, exhaust: false },
    { point, exhaust: true },
  ]);
  it.each<{ point: HookSetupBusy | "consume" | "send" | "unsent create"; exhaust: boolean }>([
    ...contentionCases,
    { point: "consume", exhaust: false },
    { point: "consume", exhaust: true },
    { point: "send", exhaust: false },
    { point: "send", exhaust: true },
    { point: "unsent create", exhaust: true },
  ])(
    "handles webhook registration lock at $point (exhaust: $exhaust)",
    async ({ point, exhaust }) => {
      const provider = point === "unsent create" ? "github" : "gitlab";
      await withHookSetupSocket(
        provider,
        false,
        async ({ input, api, runtimeId, integrationId, frames }) => {
          const lockHolder = await env.session("hook contention holder");
          const clock = useFakeContentionClock();
          const advance = must(clock.sleep.getMockImplementation(), "fake sleep");
          const refusal: { from?: string; code?: string } = {};
          let held = false;
          let injected = false;
          let preparing = 0;
          let runtimeChecks = 0;
          interface Lease {
            started: string;
            until: string;
          }
          const readLease = async () =>
            (
              await env.readCommitted<Lease>(
                `select provider_dispatch_started_at::text as started, provider_dispatch_lease_until::text as until
             from project_webhook_registrations where remote_id=$1`,
                [input.remoteId],
              )
            )[0];
          let leaseAtRefusal: Lease | undefined;
          async function releaseHolder() {
            if (!held) return;
            await lockHolder.query("rollback");
            held = false;
          }
          async function refuse<T>(from: string, sql: string, id: string, real: () => Promise<T>) {
            injected = true;
            await lockHolder.query("begin");
            held = true;
            await lockHolder.query(sql, [id]);
            try {
              return await real();
            } catch (error) {
              refusal.from = from;
              refusal.code = describeDbError(error)?.code;
              throw error;
            }
          }
          clock.sleep.mockImplementation(async (ms) => {
            await advance(ms);
            if (held && (!exhaust || clock.elapsed() === SHARED_CONTENTION_RETRY.budgetMs)) {
              await releaseHolder();
            }
          });
          const lockAccount = accountDeletion.lockAccountDeletionAuthority;
          const account = vi
            .spyOn(accountDeletion, "lockAccountDeletionAuthority")
            .mockImplementation(async (...args) => {
              // Release the permission holder when compensation requests account authority.
              if (point === "permissions" && refusal.from === "checkHookActor" && !args[2])
                await releaseHolder();
              return lockAccount(...args);
            });
          const cover = remoteConnection.lockRemoteCoverage;
          const coverage = vi
            .spyOn(remoteConnection, "lockRemoteCoverage")
            .mockImplementation((...args) => {
              if (injected || args[2]?.sessionGate) return cover(...args);
              // Settings, two coverage checks in reserve, then prepare and reserve the CREATE command.
              if (!frames.length) preparing += 1;
              if (
                (point === "checkpoint" && frames.length === 2) ||
                (point === "install" && frames.length === 3) ||
                (!frames.length &&
                  point in hookSetupBusy &&
                  preparing === hookSetupBusy[point as HookSetupBusy])
              ) {
                return refuse(
                  "coverage",
                  "select id from account_integrations where id=$1 for update",
                  integrationId,
                  () => cover(...args),
                );
              }
              return cover(...args);
            });
          const checkActor = remoteSettingsLock.checkHookActor;
          const actor = vi
            .spyOn(remoteSettingsLock, "checkHookActor")
            .mockImplementation((...args) =>
              point === "permissions" && !injected && frames.length === 2 && args[3]
                ? refuse(
                    "checkHookActor",
                    "select id from projects where id=$1 for update",
                    input.projectId,
                    () => checkActor(...args),
                  )
                : checkActor(...args),
            );
          const assertRuntime = providerDispatch.assertProviderRuntime;
          const runtime = vi
            .spyOn(providerDispatch, "assertProviderRuntime")
            .mockImplementation(async (...args) => {
              if ((point === "unsent create" && !frames.length) || frames.length === 2) {
                runtimeChecks += 1;
                if (
                  !injected &&
                  (((point === "consume" || point === "unsent create") && runtimeChecks === 1) ||
                    (point === "send" && runtimeChecks === 2))
                ) {
                  leaseAtRefusal = await readLease();
                  return refuse(
                    "assertProviderRuntime",
                    "select id from runtimes where id=$1 for update",
                    runtimeId,
                    () => assertRuntime(...args),
                  );
                }
              }
              return assertRuntime(...args);
            });

          try {
            const result = api.registerHook(input);
            if (exhaust) {
              const settings = point === "settings";
              await expect(result).rejects.toMatchObject({
                code: settings ? "CONFLICT" : "PRECONDITION_FAILED",
                message: settings
                  ? "busy, try again"
                  : "Hook setup could not finish. Refresh repository settings.",
              });
              expect(clock.elapsed()).toBe(SHARED_CONTENTION_RETRY.budgetMs);
            } else {
              await expect(result).resolves.toEqual({ outcome: "registered" });
              expect(clock.sleep).toHaveBeenCalledOnce();
            }
            expect(refusal).toEqual({
              code: "55P03",
              from:
                point === "permissions"
                  ? "checkHookActor"
                  : point === "consume" || point === "send" || point === "unsent create"
                    ? "assertProviderRuntime"
                    : "coverage",
            });

            const installed = () =>
              env.readCommitted(
                "select webhook_id, webhook_events_version, webhook_installed_generation from project_git_remotes where id=$1",
                [input.remoteId],
              );
            const cleanups = () =>
              env.readCommitted("select hook_id from project_hook_cleanups where remote_id=$1", [
                input.remoteId,
              ]);
            if (exhaust) {
              const sent =
                point === "checkpoint" ||
                point === "permissions" ||
                point === "consume" ||
                point === "send" ||
                point === "install"
                  ? ["registerWebhook", "disable", ...(point === "install" ? ["enable"] : [])]
                  : [];
              expect(frames).toEqual(sent);
              expect(await installed()).toEqual([expect.objectContaining({ webhook_id: null })]);
              expect(await cleanups()).toEqual(sent.length ? [{ hook_id: "17" }] : []);
              if (point !== "unsent create") return;
              expect(
                await env.readCommitted(
                  "select state, webhook_id from project_webhook_registrations where remote_id=$1",
                  [input.remoteId],
                ),
              ).toEqual([{ state: "retired", webhook_id: null }]);
              await expect(
                api.registerHook({ ...input, version: (await api.get(owner)).version }),
              ).resolves.toEqual({ outcome: "registered" });
            }
            expect(frames).toEqual(
              provider === "github"
                ? ["registerWebhook"]
                : ["registerWebhook", "disable", "enable"],
            );
            const rows = await installed();
            expect(rows).toHaveLength(1);
            expect(rows[0]).toMatchObject({
              webhook_id: "17",
              webhook_events_version: WEBHOOK_EVENTS_VERSION,
            });
            expect(rows[0]?.webhook_installed_generation).toEqual(expect.any(String));
            expect(await cleanups()).toEqual([]);
            if (point === "consume" || point === "send") {
              expect(runtimeChecks).toBe(3);
              const before = must(leaseAtRefusal, "lease at runtime refusal");
              const settled = must(await readLease(), "settled lease");
              expect(settled.until).toBe(before.until);
              if (point === "send") expect(settled.started).toBe(before.started);
              else expect(settled.started).not.toBe(before.started);
            }
          } finally {
            await releaseHolder();
            clock.restore();
            runtime.mockRestore();
            actor.mockRestore();
            coverage.mockRestore();
            account.mockRestore();
          }
        },
      );
    },
  );

  type HookHold = "delivery" | "remote" | "account";
  type HookSocketRun = Parameters<Parameters<typeof withHookSetupSocket>[2]>[0];

  /** The scheduler's hook jobs over the real dispatcher, and one row holder beside them. */
  async function withHookJobs(
    provider: "github" | "gitlab",
    run: (
      fixture: HookSocketRun & {
        reconcile: (beforeCompletion?: () => Promise<void>) => Promise<void>;
        cleanup: () => Promise<void>;
        /** Hold until `release`, also when the test fails. */
        hold: (kind: HookHold, remoteId?: string) => Promise<void>;
        release: () => Promise<void>;
        /** Hold in the dispatch fence, after the reservation and before the send. */
        holdBeforeSend: (kind: HookHold) => void;
        /** End the reservation of every earlier provider call. */
        expireDispatchLeases: () => Promise<void>;
        /** Hold when the journal is reserved, before the dispatcher prepares its call. */
        holdBeforePreparation: (kind: HookHold) => void;
        demand: () => Promise<typeof projectHookReconciles.$inferSelect>;
        attempts: () => Promise<{ state: string; webhook_id: string | null }[]>;
        cleanups: () => Promise<(typeof projectHookCleanups.$inferSelect)[]>;
      },
    ) => Promise<void>,
  ) {
    const jobs = await import("@/server/git/remote-hook-jobs");
    const { remoteLifecycle } = await import("@/server/git/remote-lifecycle");
    const holder = await env.session("hook row holder");
    await withHookSetupSocket(provider, false, async (fixture) => {
      const { db } = first;
      const { remoteId } = fixture.input;
      const lifecycle = remoteLifecycle();
      let held: ReturnType<typeof holdLocks> | undefined;
      const release = async () => {
        await held?.end();
        held = undefined;
      };
      const hold = async (kind: HookHold, id = remoteId) => {
        held =
          kind === "delivery"
            ? heldDelivery(holder, { ...owner, remoteId: id })
            : holdLocks(holder, async (tx) => {
                if (kind === "account")
                  await accountDeletion.lockAccountDeletionAuthority(tx, owner.accountId, "update");
                else
                  await tx.execute(
                    sql`select id from project_git_remotes where id = ${id} for update`,
                  );
              });
        await held.ready;
      };
      const spies: { mockRestore: () => void }[] = [];
      const reconcileJob = jobs.createRemoteHookReconcileJob(db, lifecycle);
      const cleanupJob = jobs.createRemoteHookCleanupJob(db, lifecycle.cleanup.worker);
      try {
        await db.transaction((tx) => jobs.armRemoteHookReconcile(tx, { ...owner, remoteId }));
        await run({
          ...fixture,
          hold,
          release,
          holdBeforeSend: (kind) => {
            const assertRuntime = providerDispatch.assertProviderRuntime;
            const spy = vi
              .spyOn(providerDispatch, "assertProviderRuntime")
              .mockImplementationOnce(async (...args) => {
                await hold(kind);
                return assertRuntime(...args);
              });
            spies.push(spy);
          },
          holdBeforePreparation: (kind) => {
            const send = remoteHookDispatch.send.bind(remoteHookDispatch);
            const spy = vi
              .spyOn(remoteHookDispatch, "send")
              .mockImplementationOnce(async (...args) => {
                await hold(kind);
                return send(...args);
              });
            spies.push(spy);
          },
          expireDispatchLeases: async () => {
            for (const table of ["project_webhook_registrations", "project_hook_cleanups"])
              await first.query(
                `update ${table} set provider_dispatch_lease_until=now()-interval '1 minute'
                 where provider_dispatch_lease_until is not null`,
              );
          },
          reconcile: async (beforeCompletion) => {
            await first.query(
              "update project_hook_reconciles set due_at=now()-interval '1 minute' where due_at is not null",
            );
            const item = must((await reconcileJob.claim(db, { limit: 1 }))[0], "due reconcile");
            const outcome = await withSpentContentionBudget(() => reconcileJob.run(item));
            await beforeCompletion?.();
            await reconcileJob.complete(item, outcome);
          },
          cleanup: async () => {
            await first.query(
              "update project_hook_cleanups set due_at=now()-interval '1 minute' where due_at is not null",
            );
            const item = must((await cleanupJob.claim(db, { limit: 1 }))[0], "due cleanup");
            await cleanupJob.complete(item, await cleanupJob.run(item));
          },
          demand: async () =>
            must(
              (
                await db
                  .select()
                  .from(projectHookReconciles)
                  .where(eq(projectHookReconciles.remoteId, remoteId))
              )[0],
              "hook demand",
            ),
          attempts: () =>
            first.query(
              "select state, webhook_id from project_webhook_registrations where remote_id=$1 order by created_at",
              [remoteId],
            ),
          cleanups: () =>
            db.select().from(projectHookCleanups).where(eq(projectHookCleanups.remoteId, remoteId)),
        });
      } finally {
        await release();
        for (const spy of spies) spy.mockRestore();
      }
    });
  }

  type HookJobsRun = Parameters<Parameters<typeof withHookJobs>[1]>[0];
  const forbidden = { class: "forbidden", message: "Forbidden", httpStatus: 403 } as const;
  const uncharged = {
    claimToken: null,
    claimUntil: null,
    dueAt: expect.any(Date) as Date,
    retryAttempts: 0,
    retryFirstFailedAt: null,
    retryLastError: null,
    retryGaveUpAt: null,
  };
  const installedHook = async (remoteId: string) =>
    (
      await first.query<{ webhook_id: string | null }>(
        "select webhook_id from project_git_remotes where id=$1",
        [remoteId],
      )
    )[0]?.webhook_id;

  it("reconciles a hook while deliveries of another repository hold the project", async () => {
    await withHookJobs("gitlab", async (f) => {
      const sibling = await first.db.transaction((tx) =>
        insertProjectRemote(tx, {
          ...owner,
          ...repositoryCoordinates("https://gitlab.example/team/sibling"),
          forgeRepoId: "43",
          name: "sibling",
          defaultBranch: "main",
          state: "attached",
        }),
      );
      await f.hold("delivery", sibling.id);
      await f.reconcile();
      expect(f.frames).toEqual(["registerWebhook", "disable", "enable"]);
      expect(await installedHook(f.input.remoteId)).toBe("17");
      expect(await f.demand()).toMatchObject({ claimToken: null, dueAt: null, retryAttempts: 0 });
    });
  });

  it.each(["delivery", "remote", "account"] as const)(
    "leaves a hook reconcile due and uncharged while its repository is held by %s",
    async (kind) => {
      await withHookJobs("gitlab", async (f) => {
        await f.hold(kind);
        await f.reconcile();
        expect(await f.demand()).toMatchObject(uncharged);
        expect(f.frames).toEqual([]);
        await f.release();
        await f.reconcile();
        expect(await installedHook(f.input.remoteId)).toBe("17");
        expect(await f.demand()).toMatchObject({ claimToken: null, dueAt: null });
      });
    },
  );

  it("completes a hook reconcile while a delivery of its own repository is running", async () => {
    await withHookJobs("gitlab", async (f) => {
      await f.reconcile();
      expect(await installedHook(f.input.remoteId)).toBe("17");
      const { armRemoteHookReconcile, createRemoteHookReconcileJob } =
        await import("@/server/git/remote-hook-jobs");
      await first.db.transaction((tx) => armRemoteHookReconcile(tx, f.input));
      const { remoteLifecycle } = await import("@/server/git/remote-lifecycle");
      const job = createRemoteHookReconcileJob(first.db, remoteLifecycle());
      const item = must((await job.claim(first.db, { limit: 1 }))[0], "due reconcile");
      const outcome = await job.run(item);
      await f.hold("delivery");
      await job.complete(item, outcome);
      expect(await f.demand()).toMatchObject({ claimToken: null, dueAt: null, retryAttempts: 0 });
      expect(f.frames).toEqual(["registerWebhook", "disable", "enable"]);
    });
  });

  it.each(
    (["github", "gitlab"] as const).flatMap((provider) =>
      (["preparation", "send"] as const).map((point) => ({ provider, point })),
    ),
  )(
    "retires an unsent $provider hook CREATE refused before its $point",
    async ({ provider, point }) => {
      await withHookJobs(provider, async (f) => {
        if (point === "send") f.holdBeforeSend("remote");
        else f.holdBeforePreparation("remote");
        await f.reconcile();
        expect(f.frames).toEqual([]);
        expect(await f.attempts()).toEqual([{ state: "retired", webhook_id: null }]);
        expect(await f.demand()).toMatchObject(uncharged);
        await f.release();
        await f.reconcile();
        expect(f.frames.filter((type) => type === "registerWebhook")).toHaveLength(1);
        expect(await installedHook(f.input.remoteId)).toBe("17");
        expect(await f.demand()).toMatchObject({ claimToken: null, dueAt: null });
      });
    },
  );

  it.each(["github", "gitlab"] as const)(
    "keeps the ID of a created %s hook while its repository is held, then cleans the hook up",
    async (provider) => {
      await withHookJobs(provider, async (f) => {
        f.onFrame.current = async (type) => {
          if (type === "registerWebhook") await f.hold("remote");
        };
        await f.reconcile();
        expect(f.frames).toEqual(["registerWebhook"]);
        expect(await f.attempts()).toEqual([{ state: "ready", webhook_id: "17" }]);
        expect(await f.demand()).toMatchObject(uncharged);
        expect(await f.cleanups()).toEqual([]);
        await f.release();
        f.onFrame.current = undefined;
        await f.expireDispatchLeases();
        await f.reconcile();
        expect(await f.cleanups()).toMatchObject([{ hookId: "17", completedAt: null }]);
        await f.cleanup();
        expect(f.frames).toEqual(["registerWebhook", "deleteWebhook"]);
        expect(await f.cleanups()).toMatchObject([{ outcome: "deleted", dueAt: null }]);
      });
    },
  );

  it.each(
    (["github", "gitlab"] as const).flatMap((provider) =>
      (["delivery", "remote", "account"] as const).map((kind) => ({ provider, kind })),
    ),
  )(
    "records a $provider hook CREATE that lost its answer while its repository is held by $kind",
    async ({ provider, kind }) => {
      await withHookJobs(provider, async (f) => {
        f.onFrame.current = () => f.hold(kind);
        f.onFrame.fail = { registerWebhook: "lost" };
        // The holder outlives the pass and its completion.
        await f.reconcile();
        expect(f.frames).toEqual(["registerWebhook"]);
        expect(await f.attempts()).toEqual([{ state: "unknown", webhook_id: null }]);
        // GitLab can look the hook up by its registration, so the failure is charged.
        if (provider === "gitlab") {
          expect(await f.demand()).toMatchObject({
            claimToken: null,
            dueAt: expect.any(Date) as Date,
            retryAttempts: 1,
            retryFirstFailedAt: expect.any(Date) as Date,
            retryNotBefore: expect.any(Date) as Date,
            retryLastError: "ambiguous",
          });
          return;
        }
        // GitHub cannot, so a person decides once a pass can settle the demand.
        await f.release();
        if (kind !== "delivery") {
          expect(await f.demand()).toMatchObject(uncharged);
          await f.reconcile();
        }
        expect(f.frames).toEqual(["registerWebhook"]);
        expect(await f.demand()).toMatchObject({ ...uncharged, dueAt: null });
      });
    },
  );

  it("does not charge a newer demand for a hook failure observed before it", async () => {
    await withHookJobs("gitlab", async (f) => {
      f.onFrame.fail = { registerWebhook: "lost" };
      f.onFrame.current = async () => {
        await first.query(
          `update project_hook_reconciles
           set demand_generation=demand_generation+1, due_at='2020-01-01T00:00:00Z'`,
        );
        await f.hold("remote");
      };
      await f.reconcile();
      expect(await f.attempts()).toEqual([{ state: "unknown", webhook_id: null }]);
      expect(await f.demand()).toMatchObject({
        ...uncharged,
        dueAt: new Date("2020-01-01T00:00:00Z"),
      });
    });
  });

  it("does not charge a blocked forge that a hook reconcile did not ask", async () => {
    await withHookJobs("gitlab", async (f) => {
      const { armRemoteHookReconcile } = await import("@/server/git/remote-hook-jobs");
      const parked = { claimToken: null, dueAt: null, retryLastError: "external_cause_blocked" };
      f.onFrame.fail = { registerWebhook: forbidden };
      await f.reconcile();
      expect(await f.demand()).toMatchObject(parked);
      await first.db.transaction((tx) => armRemoteHookReconcile(tx, f.input));
      await f.reconcile(() => f.hold("remote"));
      expect(await f.demand()).toMatchObject(uncharged);
      await f.release();
      await f.reconcile();
      expect(await f.demand()).toMatchObject(parked);
      expect(f.frames).toEqual(["registerWebhook"]);
    });
  });

  const withRefusingBot = (run: (f: HookJobsRun, bot: string) => Promise<void>) =>
    withHookJobs("gitlab", async (f) => {
      const bot = await seedGitlabBot(first.db, {
        accountId: owner.accountId,
        memberships: [{ kind: "group", path: "team", accessLevel: 40, membershipExpiresAt: null }],
      });
      await proveBotWriteAccess(first.db, bot);
      await run(f, bot);
    });
  const registrar = (remoteId: string) =>
    first.query(
      `select webhook_id, webhook_integration_id, webhook_bot_denied
       from project_git_remotes where id=$1`,
      [remoteId],
    );

  it("asks a bot again after a delivery held its repository during a refused CREATE", async () => {
    await withRefusingBot(async (f, bot) => {
      f.onFrame.fail = { registerWebhook: forbidden };
      f.onFrame.current = () => f.hold("delivery");
      await f.reconcile();
      expect(f.frames).toEqual(["registerWebhook"]);
      expect(await f.attempts()).toEqual([{ state: "retired", webhook_id: null }]);
      expect(await f.demand()).toMatchObject(uncharged);
      await f.release();
      f.onFrame.current = f.onFrame.fail = undefined;
      await f.expireDispatchLeases();
      await f.reconcile();
      expect(await registrar(f.input.remoteId)).toEqual([
        { webhook_id: "17", webhook_integration_id: bot, webhook_bot_denied: null },
      ]);
    });
  });

  it.each([
    { starter: "job", finder: "next pass" },
    { starter: "job", finder: "journal sweep" },
    { starter: "job", finder: "registration" },
    { starter: "person", finder: "next pass" },
  ])(
    "registers with a PAT after the $finder found the hook a bot could not enable for a $starter, nor delete",
    async ({ starter, finder }) => {
      await withRefusingBot(async (f, bot) => {
        f.onFrame.fail = { enable: forbidden, deleteWebhook: forbidden };
        f.onFrame.current = async () => {
          if (f.frames.at(-1) !== "enable") return;
          await f.hold("delivery");
          // A person waits for the delivery until the statement ends.
          if (starter === "person") await first.query("set statement_timeout='2s'");
        };
        if (starter === "person") {
          const { version } = await f.api.get(owner);
          try {
            await expect(f.api.registerHook({ ...f.input, version })).rejects.toThrow(
              "Hook setup could not finish",
            );
          } finally {
            await first.query("reset statement_timeout");
          }
        } else await f.reconcile();
        expect(f.frames).toEqual(["registerWebhook", "disable", "enable"]);
        expect(await f.attempts()).toEqual([{ state: "ready", webhook_id: "17" }]);
        expect(await f.demand()).toMatchObject(uncharged);
        expect(await f.cleanups()).toEqual([]);
        await f.release();
        f.onFrame.current = undefined;

        if (finder === "registration") {
          // The reservation of the refused attempt ends after the pass has looked for it.
          const prepare = remoteHookDispatch.prepare.bind(remoteHookDispatch);
          const spy = vi
            .spyOn(remoteHookDispatch, "prepare")
            .mockImplementationOnce(async (...args) => {
              spy.mockRestore();
              await f.expireDispatchLeases();
              return prepare(...args);
            });
        } else await f.expireDispatchLeases();
        if (finder === "journal sweep") {
          const { recoverHookJournals } = await import("@/server/git/remote-hook-cleanup");
          expect(await recoverHookJournals(first.db, 10)).toBe(true);
        } else await f.reconcile();
        const denied = { integrationId: bot, lifecycleRevision: expect.any(Number) as number };
        expect(await registrar(f.input.remoteId)).toEqual([
          { webhook_id: null, webhook_integration_id: null, webhook_bot_denied: denied },
        ]);
        expect(await f.demand()).toMatchObject(uncharged);

        await f.cleanup();
        expect(f.frames.at(-1)).toBe("deleteWebhook");
        expect(await f.cleanups()).toMatchObject([
          { hookId: "17", completedAt: null, retryLastError: "hook_admin_denied" },
        ]);
        await f.expireDispatchLeases();
        f.onFrame.fail = undefined;
        f.onFrame.hookId = "18";
        await f.reconcile();
        expect(await registrar(f.input.remoteId)).toEqual([
          { webhook_id: "18", webhook_integration_id: f.integrationId, webhook_bot_denied: denied },
        ]);
        expect(await f.demand()).toMatchObject({ claimToken: null, dueAt: null });
      });
    },
  );

  it("charges a failed hook activation while a delivery runs", async () => {
    await withHookJobs("gitlab", async (f) => {
      f.onFrame.fail = {
        enable: { class: "transient", message: "Service Unavailable", httpStatus: 503 },
      };
      f.onFrame.current = async () => {
        if (f.frames.at(-1) === "enable") await f.hold("delivery");
      };
      await f.reconcile();
      expect(await f.attempts()).toEqual([{ state: "ready", webhook_id: "17" }]);
      expect(await f.demand()).toMatchObject({
        claimToken: null,
        retryAttempts: 1,
        retryLastError: "transient",
      });
      await f.release();
      f.onFrame.current = f.onFrame.fail = undefined;
      await f.expireDispatchLeases();
      await first.query("update project_hook_reconciles set retry_not_before=null");
      await f.reconcile();
      expect(await f.cleanups()).toMatchObject([{ hookId: "17", completedAt: null }]);
    });
  });

  it.each([
    { point: "preparation", kind: "account" },
    { point: "send", kind: "remote" },
  ] as const)(
    "leaves an unsent hook DELETE due and uncharged when the $kind is held before its $point",
    async ({ point, kind }) => {
      await withHookJobs("gitlab", async (f) => {
        await f.reconcile();
        await f.expireDispatchLeases();
        const { version } = await f.api.get(owner);
        expect(await f.api.remove({ ...f.input, version })).toMatchObject({
          retirement: { kind: "pending" },
        });
        f.frames.length = 0;
        if (point === "send") f.holdBeforeSend(kind);
        else f.holdBeforePreparation(kind);
        await f.cleanup();
        expect(f.frames).toEqual([]);
        expect(await f.cleanups()).toMatchObject([
          { ...uncharged, hookId: "17", outcome: null, completedAt: null },
        ]);
        await f.release();
        await f.expireDispatchLeases();
        await f.cleanup();
        expect(f.frames).toEqual(["deleteWebhook"]);
        expect(await f.cleanups()).toMatchObject([{ outcome: "deleted", dueAt: null }]);
      });
    },
  );

  it("does not resend webhook registration when the socket loses its acknowledgment", async () => {
    await withHookSetupSocket("github", true, async ({ input, api, frames }) => {
      const clock = useFakeContentionClock();
      try {
        await expect(api.registerHook(input)).resolves.toEqual({ outcome: "failed" });
        expect(await api.hookStatus({ ...owner, remoteId: input.remoteId })).toMatchObject({
          registrationFailed: true,
          canRegister: false,
          isSet: false,
        });
        expect(
          await env.readCommitted(
            "select state, webhook_id from project_webhook_registrations where remote_id=$1",
            [input.remoteId],
          ),
        ).toEqual([{ state: "unknown", webhook_id: null }]);
        await expect(api.registerHook(input)).resolves.toEqual({ outcome: "failed" });
        expect(frames).toEqual(["registerWebhook"]);
        expect(clock.sleep).not.toHaveBeenCalled();
      } finally {
        clock.restore();
      }
    });
  });

  it.each([
    "github",
    "gitlab",
    "restore",
    "lost-create",
    "repoint",
    "legacy-lost",
    "legacy-unsent",
  ] as const)(
    "runs only the live %s hook episode after both original lease deadlines",
    async (mode) => {
      await resetToPublishedPrefix();
      const { db } = first;
      vi.stubEnv("UNC_PUBLIC_URL", "https://control.test");
      const gitProvider = mode === "gitlab" ? "gitlab" : "github";
      const repoUrl =
        gitProvider === "gitlab"
          ? "https://gitlab.example/team/app"
          : "https://github.com/team/app";
      await db
        .update(conversionProjects)
        .set({
          repoUrl,
          gitProvider,
          forgeRepoId: "42",
          defaultBranch: "main",
          webhookCutoverIntegrationId: mode === "restore" ? "removed-app" : null,
        })
        .where(eq(conversionProjects.id, "one"));
      await putSealedSecret(db, {
        accountId: owner.accountId,
        scope: "project",
        scopeId: "one",
        name: SECRET_NAMES.gitToken,
        ...(await sealTestSecret(db, owner.accountId, "project-token", gitTokenBinding(repoUrl))),
      });
      await first.query(
        "delete from project_webhook_reconciles;delete from project_hook_reconciles",
      );
      await first.query(`insert into project_webhook_reconciles(project_id,due_at,claim_token,claim_until,retry_first_failed_at,retry_attempts,retry_gave_up_at)
       values('one',now(),'ordinary',now()+interval '20 minutes',now()-interval '2 days',10,now());
       insert into project_hook_reconciles(project_id,due_at,claim_token,claim_until,demand_generation)
       values('one',now(),'app',now()+interval '10 minutes',8)`);
      if (mode === "restore") {
        await first.query("update project_hook_reconciles set due_at=now()+interval '1 hour'");
      } else {
        await first.query(
          "update project_webhook_reconciles set retry_gave_up_at=null,retry_attempts=2,retry_first_failed_at=now()",
        );
        await first.query(
          "update project_hook_reconciles set retry_gave_up_at=now(),retry_attempts=12",
        );
      }
      if (mode === "legacy-lost" || mode === "legacy-unsent") {
        const lost = mode === "legacy-lost";
        await saveHistoricalRegistration({
          id: "prior",
          projectId: "one",
          provider: "github",
          repoUrl: repoUrl + ".git",
          state: lost ? "unknown" : "creating",
          createdAt: new Date(1),
          providerDispatchStartedAt: lost ? new Date(2) : null,
          providerDispatchLeaseUntil: lost ? new Date(3) : null,
        });
        await saveHistoricalRegistration({
          id: "other",
          projectId: "one",
          provider: "github",
          repoUrl: repoUrl + "-different",
          state: "unknown",
          createdAt: new Date(1),
          providerDispatchStartedAt: new Date(2),
          providerDispatchLeaseUntil: new Date(3),
        });
      }
      const deadline = new Date(Date.now() + 600000);
      if (mode === "repoint") {
        for (const [i, url] of [repoUrl + ".git", repoUrl + "-different.git"].entries()) {
          await first.query(
            `INSERT INTO project_hook_cleanups
               (id, account_id, project_id, repo_url, provider, hook_id,
                provider_dispatch_started_at, provider_dispatch_lease_until)
             VALUES ($1,$2,$3,$4,'github','17',$5,$6)`,
            ["prior" + i, owner.accountId, owner.projectId, url, new Date(1), deadline],
          );
        }
      }
      await migrateHistoricalRows();
      const remoteId = legacyOriginId(owner);
      const [active] = await db
        .select()
        .from(projectHookReconciles)
        .where(eq(projectHookReconciles.remoteId, remoteId));
      expect(active).toMatchObject({
        claimToken: "ordinary",
        retryGaveUpAt: null,
        retryAttempts: mode === "restore" ? 0 : 2,
        demandGeneration: 9,
      });
      const { createRemoteHookReconcileJob } = await import("@/server/git/remote-hook-jobs");
      const { remoteLifecycle } = await import("@/server/git/remote-lifecycle");
      const { cleanup } = remoteLifecycle();
      const register = vi.fn(() => Promise.resolve("registered" as const));
      const work = createRemoteHookReconcileJob(db, {
        registration: { register, status: vi.fn() },
        cleanup,
      });
      expect(await work.claim(db, { limit: 1 })).toEqual([]);
      await first.query(
        "update project_hook_reconciles set claim_until=now()-interval '1 minute' where claim_token is not null",
      );
      expect(
        await first.query(
          "select project_id from project_webhook_reconciles where project_id='one'",
        ),
      ).toEqual([]);
      if (mode === "restore") {
        expect(await work.claim(db, { limit: 1 })).toEqual([]);
        await first.query("update project_hook_reconciles set due_at=now()-interval '1 minute'");
      }
      const claim = must((await work.claim(db, { limit: 1 }))[0], "due live work");
      await work.complete(claim, await work.run(claim));
      expect(register).toHaveBeenCalledOnce();
      expect(register).toHaveBeenCalledWith(
        db,
        expect.objectContaining({ remoteId }),
        expect.objectContaining({ marker: mode === "restore" ? "removed-app" : null }),
      );
      expect(await work.claim(db, { limit: 1 })).toEqual([]);
      if (mode === "legacy-lost" || mode === "legacy-unsent") {
        const admin = await seedRemoteAdmin();
        const api = remoteSettingsCaller(await env.session("registration restart"), admin);
        const ref = { ...owner, remoteId };
        const input = async () => ({ ...ref, version: (await api.get(owner)).version });
        using send = vi.spyOn(remoteHookDispatch, "send").mockResolvedValue({ id: "71" });
        if (mode === "legacy-lost") {
          const failed = {
            registrationFailed: true,
            registrationPending: false,
            isSet: false,
            canRegister: false,
          };
          expect(await api.hookStatus(ref)).toMatchObject(failed);
          expect(await api.registerHook(await input())).toEqual({ outcome: "failed" });
          expect(await remoteSettingsCaller(first, admin).hookStatus(ref)).toMatchObject(failed);
          expect(await api.remove(await input())).toMatchObject({
            retirement: { kind: "settled", orphan: true },
          });
          expect(send).not.toHaveBeenCalled();
          const replacement = await db.transaction((tx) =>
            insertProjectRemote(tx, { ...repo, repoUrl, name: "replacement" }),
          );
          const pat = await seedGithubPat([
            {
              repoUrl,
              repoUrlKey: replacement.repoUrlKey,
              forgeRepoId: "42",
              verifiedAt: new Date().toISOString(),
            },
          ]);
          await db
            .insert(accountIntegrationProjects)
            .values({ ...owner, accountIntegrationId: pat.id });
          const next = async () => ({ ...(await input()), remoteId: replacement.id });
          expect(await api.registerHook(await next())).toEqual({ outcome: "registered" });
          expect(await api.remove(await next())).toMatchObject({ retirement: { kind: "pending" } });
          const { createRemoteHookCleanupJob } = await import("@/server/git/remote-hook-jobs");
          const job = createRemoteHookCleanupJob(db, cleanup.worker);
          const claim = must((await job.claim(db, { limit: 1 }))[0], "replacement cleanup");
          await job.complete(claim, await job.run(claim));
          expect(send.mock.calls.map(([, call]) => call.operation.type)).toEqual([
            "registerWebhook",
            "deleteWebhook",
          ]);
          expect(
            await first.query("select outcome from project_hook_cleanups where remote_id=$1", [
              replacement.id,
            ]),
          ).toEqual([{ outcome: "deleted" }]);
          expect(await api.remove(await next())).toMatchObject({
            retirement: { kind: "settled", orphan: false },
          });
          expect(await api.get(owner)).toMatchObject({
            orphanedHooks: ["origin (previous attachment)"],
          });
          await db.insert(projectHookCleanups).values({
            ...owner,
            id: "history",
            repoUrl: repoUrl + "-different",
            provider: "github",
            hookId: "75",
            completedAt: new Date(),
            outcome: "gave_up",
            orphanReportedAt: new Date(),
          });
          expect(await api.get(owner)).toMatchObject({
            orphanedHooks: ["origin (previous attachment)", "historical project hooks"],
          });
          expect(await api.remove(await next())).toMatchObject({
            retirement: { kind: "settled", orphan: false },
          });
        } else {
          expect(await api.hookStatus(ref)).toMatchObject({ canRegister: true });
          expect(await api.registerHook(await input())).toEqual({ outcome: "registered" });
          expect(send).toHaveBeenCalledOnce();
        }
        expect(
          await first.query(
            "select id,state from project_webhook_registrations where remote_id is null order by id",
          ),
        ).toEqual([
          { id: "other", state: "unknown" },
          { id: "prior", state: "retired" },
        ]);
      }
      if (mode === "repoint") {
        const admin = await seedRemoteAdmin();
        const api = remoteSettingsCaller(first, admin);
        const input = async () => ({ ...owner, remoteId, version: (await api.get(owner)).version });
        using send = vi.spyOn(remoteHookDispatch, "send");
        expect(await api.registerHook(await input())).toEqual({ outcome: "failed" });
        expect(await api.remove(await input())).toMatchObject({
          retirement: { kind: "pending", notBefore: deadline },
        });
        const restarted = remoteSettingsCaller(await env.session("repoint"), admin);
        expect(await restarted.removalPreflight(await input())).toMatchObject({
          retirement: { kind: "pending", notBefore: deadline },
        });
        await first.query(
          "update project_hook_cleanups set provider_dispatch_lease_until=now()-interval '1 minute' where id='prior0'",
        );
        expect(await restarted.removalPreflight(await input())).toMatchObject({
          blockers: [],
          retirement: { kind: "pending", notBefore: null, canFinish: true },
        });
        expect(
          await first.query(
            "select outcome,orphan_reported_at from project_hook_cleanups where id='prior0'",
          ),
        ).toEqual([{ outcome: null, orphan_reported_at: null }]);
        expect(await restarted.remove(await input())).toMatchObject({
          retirement: { kind: "settled", orphan: true },
        });
        expect(await restarted.get(owner)).toMatchObject({ orphanedHooks: ["origin"] });
        expect(
          await first.query("select id,outcome from project_hook_cleanups order by id"),
        ).toEqual([
          { id: "prior0", outcome: "gave_up" },
          { id: "prior1", outcome: null },
        ]);
        expect(send).not.toHaveBeenCalled();
      }
      if (mode === "lost-create") {
        const admin = await seedRemoteAdmin();
        const api = remoteSettingsCaller(first, admin);
        const ref = { ...owner, remoteId };
        const input = async () => ({ ...ref, version: (await api.get(owner)).version });
        using send = vi.spyOn(remoteHookDispatch, "send").mockImplementation(async () => {
          await first.query(
            "update project_webhook_registrations set provider_dispatch_started_at=now(),provider_dispatch_lease_until=now()+interval '10 minutes' where remote_id=$1",
            [remoteId],
          );
          throw new GitProviderError("Lost ack", null, "deadline");
        });
        expect(await api.registerHook(await input())).toEqual({ outcome: "failed" });
        const resumed = remoteSettingsCaller(await env.session("lost create"), admin);
        expect(await resumed.hookStatus(ref)).toMatchObject({
          registrationFailed: true,
          registrationPending: false,
          canRegister: false,
          isSet: false,
        });
        expect(await resumed.remove(await input())).toMatchObject({
          retirement: { kind: "pending" },
        });
        await first.query(
          "update project_webhook_registrations set provider_dispatch_started_at=now()-interval '10 minutes', provider_dispatch_lease_until=now()-interval '1 minute' where remote_id=$1",
          [remoteId],
        );
        expect(await resumed.remove(await input())).toMatchObject({
          retirement: { kind: "settled", orphan: true },
        });
        expect(await api.get(owner)).toMatchObject({ remotes: [], orphanedHooks: ["origin"] });
        expect(await api.remove(await input())).toMatchObject({
          retirement: { kind: "settled", orphan: true },
        });
        expect(send).toHaveBeenCalledOnce();
        await db.update(members).set({ role: "member" }).where(eq(members.userId, admin));
        expect(await api.get(owner)).not.toHaveProperty("orphanedHooks");
      }
      if (mode === "github") {
        const { createRemoteHookCleanupJob } = await import("@/server/git/remote-hook-jobs");
        const { credentialWitness } = await remoteHookDispatch.prepare(db, { ...owner, remoteId });
        await db
          .update(projectGitRemotes)
          .set({
            webhookId: "17",
            webhookRegistrarKind: "git_pat",
            webhookIntegrationId: credentialWitness.integrationId,
            webhookCredentialWitness: credentialWitness,
            webhookInstalledGeneration: crypto.randomUUID(),
            webhookEventsVersion: WEBHOOK_EVENTS_VERSION,
            webhookCallbackUrl: "https://control.test/api/webhooks/one/" + remoteId,
            webhookSecret: encryptAppSecret(
              {
                table: "project_git_remotes",
                column: "webhook_secret_ciphertext",
                rowId: remoteId,
              },
              "hook",
            ),
          })
          .where(eq(projectGitRemotes.id, remoteId));
        const admin = await seedRemoteAdmin();
        const api = remoteSettingsCaller(first, admin);
        const input = async () => ({ ...owner, remoteId, version: (await api.get(owner)).version });
        expect(await api.remove(await input())).toMatchObject({ retirement: { kind: "pending" } });
        using send = vi.spyOn(remoteHookDispatch, "send").mockImplementation(async () => {
          await first.query(
            "update project_hook_cleanups set provider_dispatch_started_at=now(),provider_dispatch_lease_until=now()+interval '10 minutes' where remote_id=$1",
            [remoteId],
          );
          throw Error("lost reply");
        });
        const job = createRemoteHookCleanupJob(db, cleanup.worker);
        const deletion = must((await job.claim(db, { limit: 1 }))[0], "standalone cleanup");
        await job.complete(deletion, await job.run(deletion));
        expect(send.mock.calls[0]?.[1].operation.type).toBe("deleteWebhook");
        const restart = await env.session("resumed standalone teardown");
        const resumed = remoteSettingsCaller(restart, admin);
        const snapshot = async () => ({
          remote: await db
            .select()
            .from(projectGitRemotes)
            .where(eq(projectGitRemotes.id, remoteId)),
          work: await db
            .select()
            .from(projectHookCleanups)
            .where(eq(projectHookCleanups.remoteId, remoteId)),
        });
        const live = await snapshot();
        const deadline = must(live.work[0]?.providerDispatchLeaseUntil, "DELETE deadline");
        expect((await resumed.removalPreflight(await input())).retirement).toEqual({
          kind: "pending",
          notBefore: deadline,
        });
        expect(await snapshot()).toEqual(live);
        expect(await resumed.remove(await input())).toMatchObject({
          retirement: { kind: "pending" },
        });
        await restart.query(
          "update project_hook_cleanups set provider_dispatch_lease_until=now()-interval '1 minute',provider_dispatch_started_at=now()-interval '5 minutes',claim_token='worker',claim_until=now()+interval '1 minute' where remote_id=$1",
          [remoteId],
        );
        const claimed = await snapshot();
        expect((await resumed.removalPreflight(await input())).retirement).toEqual({
          kind: "pending",
          notBefore: must(claimed.work[0]?.claimUntil, "worker lease"),
        });
        await restart.query(
          "update project_hook_cleanups set claim_until=now()-interval '1 minute' where remote_id=$1",
          [remoteId],
        );
        const setGeneration = (webhookInstalledGeneration: string) =>
          db
            .update(projectGitRemotes)
            .set({ webhookInstalledGeneration })
            .where(eq(projectGitRemotes.id, remoteId));
        await setGeneration(crypto.randomUUID());
        expect((await resumed.removalPreflight(await input())).retirement).toEqual({
          kind: "pending",
          notBefore: null,
        });
        await setGeneration(
          must(live.remote[0]?.webhookInstalledGeneration, "installed generation"),
        );
        const expired = await snapshot();
        expect(await resumed.removalPreflight(await input())).toMatchObject({
          blockers: [],
          retirement: { kind: "pending", canFinish: true, notBefore: null },
        });
        expect(await snapshot()).toEqual(expired);
        expect(send).toHaveBeenCalledOnce();
        expect(await job.claim(db, { limit: 1 })).toEqual([]);
        expect(await resumed.remove(await input())).toMatchObject({
          retirement: { kind: "settled", orphan: true },
        });
        expect((await snapshot()).work).toMatchObject([
          { outcome: "gave_up", orphanReportedAt: expect.any(Date) as Date },
        ]);
        expect(await api.get(owner)).toMatchObject({ orphanedHooks: ["origin"] });
        expect(send).toHaveBeenCalledOnce();
      }
      if (mode === "gitlab") {
        const { recoverHookJournals } = await import("@/server/git/remote-hook-cleanup");
        const { createRemoteHookCleanupJob } = await import("@/server/git/remote-hook-jobs");
        const restart = await env.session("journal recovery");
        const { credentialWitness } = await remoteHookDispatch.prepare(db, { ...owner, remoteId });
        const attempt = {
          projectId: "one",
          remoteId,
          provider: gitProvider,
          repoUrl,
          forgeRepoId: "42",
          state: "unknown" as const,
          credentialWitness,
          callbackUrl: "https://control.test/api/webhooks/one/" + remoteId,
          providerDispatchStartedAt: new Date(1),
          providerDispatchLeaseUntil: new Date(2),
        } as const;
        const sibling = await db.transaction((tx) =>
          insertProjectRemote(tx, { ...repo, projectId: "two", state: "attached" }),
        );
        const eligible = crypto.randomUUID();
        await db.delete(projectHookReconciles);
        await db.insert(projectWebhookRegistrations).values([
          {
            ...attempt,
            id: crypto.randomUUID(),
            createdAt: new Date(1),
            remoteId: sibling.id,
            projectId: "two",
            provider: "github",
            repoUrl: sibling.repoUrl,
          },
          {
            ...attempt,
            id: crypto.randomUUID(),
            createdAt: new Date(2),
            credentialWitness: { ...credentialWitness, accessRevision: 17 },
          },
          { ...attempt, id: eligible, createdAt: new Date(3) },
        ]);
        expect(await recoverHookJournals(restart.db, 1)).toBe(true);
        expect(await recoverHookJournals(db, 1)).toBe(false);
        const job = createRemoteHookCleanupJob(db, cleanup.worker);
        const readback = must((await job.claim(db, { limit: 1 }))[0], "exact readback");
        expect(readback.row.registrationId).toBe(eligible);
        using send = vi.spyOn(remoteHookDispatch, "send").mockResolvedValue({ id: "39" });
        await job.complete(readback, await job.run(readback));
        expect(send.mock.calls[0]?.[1].operation).toMatchObject({
          type: "findWebhookRegistration",
          registrationId: eligible,
        });
      }
    },
  );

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
    await db.transaction((tx) =>
      recordRepositoryObservationsInTransaction(tx, owner.accountId, [
        { gitProvider: "github", repoUrl: remote.repoUrl, repoId: "99" },
      ]),
    );
    await check(true);
    const meta = await projectRepositoryMetadata(db, [owner.projectId], {
      accountId: owner.accountId,
    });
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
          await tx.insert(projectBranchRules).values({
            projectId: owner.projectId,
            remoteId: remote.id,
            repoUrl: remote.repoUrl,
            gitProvider: remote.gitProvider,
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
      await db.transaction((tx) =>
        recordRepositoryObservationsInTransaction(tx, owner.accountId, [
          observation,
          { ...replacement, repoUrl: "http://github.com/team/repo" },
          { ...replacement, repoId: "bad" },
          {
            gitProvider: "gitlab",
            repoUrl: "https://forge.example:8443/team/gitlab",
            repoId: "99",
          },
          { gitProvider: "gitlab", repoUrl: "https://forge.example/Team/gitlab", repoId: "99" },
          { gitProvider: "gitlab", repoUrl: "https://forge.example/Team/legacy", repoId: "99" },
        ]),
      ),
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
    expect(
      await db.transaction((tx) =>
        recordRepositoryObservationsInTransaction(tx, owner.accountId, [replacement]),
      ),
    ).toBe(2);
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
    expect(
      await db.transaction((tx) =>
        recordRepositoryObservationsInTransaction(tx, owner.accountId, [observation]),
      ),
    ).toBe(0);
    expect(await readTaskPinnedRepository(db, target)).toEqual(marked);
    expect(
      await db.transaction((tx) =>
        recordRepositoryObservationsInTransaction(tx, owner.accountId, [replacement]),
      ),
    ).toBe(2);
    expect((await readTaskPinnedRepository(db, target))?.repositoryConflictRevision).not.toBe(
      marked?.repositoryConflictRevision,
    );
    expect(
      await db.transaction((tx) =>
        recordRepositoryObservationsInTransaction(tx, owner.accountId, [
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
      ),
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
    expect(await check(b.id)).toEqual([expect.stringMatching(/Disconnect Forge/)]);
    await first.query(
      "update project_git_remotes set webhook_id=null, forge_automation=null where id=$1",
      [b.id],
    );
    await first.query(
      "insert into project_hook_reconciles(project_id,due_at) values ('one',now())",
    );
    expect(await check(b.id)).toEqual([]);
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
    await resetToPublishedPrefix();
    const { db } = first;
    const isGitlab = provider === "gitlab";
    const signingKey = isGitlab ? `whsec_${Buffer.alloc(32, 7).toString("base64")}` : "hook-value";
    const { proof } = await populated(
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
      .update(conversionProjects)
      .set({ forgeAutomation: null, webhookCutoverIntegrationId: null })
      .where(eq(conversionProjects.id, owner.projectId));
    await migrateHistoricalRows();
    const remote = must(await originalWebhookRemote(db, owner), "installed original hook");
    expect(remote.forgeAutomation).toBeNull();
    const actorUserId = await seedRemoteAdmin();
    expect(remote.webhookCredentialWitness).toBeNull();
    const [converted] = await db
      .select()
      .from(accountIntegrations)
      .where(eq(accountIntegrations.provider, "git_pat"));
    const registrar = {
      ...must(converted, "moved PAT"),
      integrationId: must(converted, "moved PAT").id,
    };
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

  it.each(["github", "gitlab"] as const)(
    "keeps signed %s tag, push and CI observations inert without exact owners",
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
      const { jobs } = getScheduledForgeJobs(db);
      for (const name of ["forge-pinned-delivery", "forge-pinned-ciWake", "forge-pinned-ci"]) {
        const job = must(
          jobs.find((candidate) => candidate.name === name),
          `registered ${name}`,
        );
        expect(await job.claim(db, claim)).toEqual([]);
      }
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
      // Retained scalar evidence must not authorize present-day tag or release work.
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
        payload: { headSha: null, routingRefusal: "tag_commit_unverified" },
      });
      expect(resolveTagCommit).not.toHaveBeenCalled();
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
      // Frozen but ungranted remote occurrences cannot use retained scalar evidence.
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

  it("keeps scratch grace separate from a missing pin or mismatched repository", async () => {
    const { db } = first;
    const fixture = await seedProjectFixture(first);
    const id = await insertTaskWithBaselineState(first, fixture, { number: 1 });
    const anchor = new Date(0);
    const now = new Date();
    expect(await readRemoteAuthoritativeCiReadiness(db, id, {}, anchor, now)).toBe(true);
    const remote = await db.transaction((tx) =>
      insertProjectRemote(tx, {
        ...repo,
        projectId: fixture.projectId,
        accountId: fixture.accountId,
      }),
    );
    expect(await readRemoteAuthoritativeCiReadiness(db, id, {}, anchor, now)).toBe(true);
    await first.query("update tasks set delivery_code='required' where id=$1", [id]);
    expect(await readRemoteAuthoritativeCiReadiness(db, id, {}, anchor, now)).toBe(false);
    await first.query("update tasks set remote_id=$2, base_branch=$3 where id=$1", [
      id,
      remote.id,
      remote.defaultBranch,
    ]);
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
    const quarantined = await db.transaction((tx) =>
      insertProjectRemote(tx, {
        ...target,
        projectId: "two",
        state: "quarantined",
        forgeRepoId: null,
      }),
    );
    expect(await readProjectRemote(db, quarantined)).toMatchObject({
      ...expected,
      state: "quarantined",
      isDefault: false,
    });
    expect(await defaultProjectRemote(db, quarantined)).toBeNull();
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

  it("reserves quarantined remotes without making them defaults and validates remote inserts", async () => {
    const { db } = first;
    const legacy = await db.transaction((tx) =>
      insertProjectRemote(tx, { ...repo, state: "quarantined", forgeRepoId: null }),
    );
    expect(await defaultProjectRemote(db, owner)).toBeNull();
    await expect(db.transaction((tx) => setDefaultProjectRemote(tx, legacy))).rejects.toThrow(
      "not attached",
    );
    await expect(
      db.transaction((tx) => insertProjectRemote(tx, { ...other, name: "origin" })),
    ).rejects.toMatchObject({ cause: { code: "23505" } });
    const attached = await db.transaction((tx) => insertProjectRemote(tx, other));
    expect(attached).toMatchObject({ isDefault: true, name: "another" });
    for (const repoUrl of invalidUrls) {
      for (const state of ["attached", "quarantined"] as const) {
        await expect(
          db.transaction((tx) => insertProjectRemote(tx, { ...repo, state, repoUrl })),
        ).rejects.toThrow(/^Expected a credential-free repository clone URL$/);
      }
    }
    for (const mismatch of [
      { ...repo, origin: "https://other.example" },
      { ...repo, gitProvider: "gitlab" as const },
    ]) {
      await expect(db.transaction((tx) => insertProjectRemote(tx, mismatch))).rejects.toThrow(
        "authority mismatch",
      );
    }
    const spec = APP_SECRET_COLUMNS.find((col) => col.table === "project_git_remotes");
    if (!spec) throw new Error("Missing rotation entry");
    const ref = appSecretColumnRef(spec, attached.id);
    const old = encryptAppSecret({ ...ref, table: "projects", rowId: attached.projectId }, "hook");
    expect(() => decryptAppSecret(ref, old)).toThrow();
    expect(decryptAppSecret(ref, encryptAppSecret(ref, "hook"))).toBe("hook");
  });

  it("keeps the state rules when a row without a repository ID retires", async () => {
    const { db } = first;
    const row = await db.transaction((tx) =>
      insertProjectRemote(tx, { ...repo, state: "quarantined", forgeRepoId: null }),
    );
    await first.query("update project_git_remotes set forge_automation='{}' where id=$1", [row.id]);
    for (const change of [
      "state='attached'",
      "state='unknown'",
      "is_default=true",
      "state='retired',is_default=true",
    ])
      await expect(
        first.query("update project_git_remotes set " + change + " where id=$1", [row.id]),
        change,
      ).rejects.toMatchObject({ code: "23514", constraint: "project_git_remotes_state_check" });
    await expect(db.transaction((tx) => retireProjectRemote(tx, row, "retired"))).rejects.toThrow(
      "Invalid remote transition",
    );
    await db.transaction((tx) => retireProjectRemote(tx, row, "retiring"));
    const retiring = await readProjectRemote(db, row);
    expect(retiring).toMatchObject({ state: "retiring", forgeAutomation: null });
    expect(retiring?.forgeAutomationEpoch).not.toBe(row.forgeAutomationEpoch);
    await db.transaction((tx) => retireProjectRemote(tx, row, "retired"));
    expect(await readProjectRemote(db, row)).toMatchObject({ state: "retired", forgeRepoId: null });
  });

  describe("removes a converted quarantine", () => {
    type Fixture = Awaited<ReturnType<typeof seedProjectFixture>>;
    const clone = "https://github.com/team/repo.git";
    let fixture: Fixture;
    let ref: { accountId: string; projectId: string };
    let number = 0;
    beforeEach(async () => {
      fixture = await seedProjectFixture(first);
      ref = { accountId: fixture.accountId, projectId: fixture.projectId };
      await first.db.insert(members).values({
        id: "quarantine-member",
        organizationId: fixture.accountId,
        userId: fixture.userId,
        createdAt: new Date(),
        role: "admin",
      });
    });
    const api = () => remoteSettingsCaller(first, fixture.userId);

    /** The row the settings conversion writes when it cannot prove the repository. */
    async function quarantine(
      repoUrl: string,
      set: Partial<typeof projectGitRemotes.$inferInsert> = {},
    ) {
      const id = legacyOriginId(ref);
      let known;
      try {
        known = repositoryCoordinates(repoUrl);
      } catch {
        known = null;
      }
      await first.db.insert(projectGitRemotes).values({
        ...ref,
        id,
        name: "origin",
        state: "quarantined",
        repoUrl,
        repoUrlKey: known?.repoUrlKey ?? id,
        origin: known?.origin ?? id,
        gitProvider: "github",
        defaultBranch: "main",
        ...set,
      });
      return id;
    }
    async function history(repoUrl = clone, forgeRepoId = "42") {
      const id = "11111111-1111-4111-8111-111111111111";
      await first.db.insert(projectGitRemotes).values({
        ...ref,
        ...repositoryCoordinates(repoUrl),
        id,
        name: "history-" + id,
        state: "retired",
        forgeRepoId,
        defaultBranch: "main",
      });
      return id;
    }
    /** `pin` or `url` is what the task still records of its repository. */
    async function task(evidence: { pin?: string; url?: string }) {
      const id = await insertTaskWithBaselineState(first, fixture, { number: ++number });
      await first.query("update tasks set remote_id=$2, code_target=$3 where id=$1", [
        id,
        evidence.pin ?? null,
        evidence.url
          ? JSON.stringify({ repository: { provider: "github", repoUrl: evidence.url } })
          : null,
      ]);
      return id;
    }
    const finish = (id: string) =>
      first.query(
        "update task_states set phase='closed', outcome='success', closure_cause='user', finished_at=now() where task_id=$1",
        [id],
      );
    async function target(remoteId: string) {
      return { ...ref, remoteId, version: (await api().get(ref)).version };
    }
    const state = async (id: string) => (await readProjectRemote(first.db, { ...ref, id }))?.state;
    const settled = { blockers: [], retirement: { kind: "settled" } };
    const open = /Close live, queued or resumable tasks/;

    it("with saved automation, an old webhook and finished work, and tells every member about the hook", async () => {
      const done = await task({ url: clone });
      const id = await quarantine(clone, { webhookId: "77" });
      await first.query("update project_git_remotes set forge_automation='{}' where id=$1", [id]);
      const edit = await target(id);
      expect(await api().removalPreflight(edit)).toMatchObject({
        blockers: [expect.stringMatching(open)],
      });
      await expect(api().remove(edit)).rejects.toThrow(open);
      expect(await target(id)).toEqual(edit);
      await finish(done);

      await first.query("update members set role='member' where user_id=$1", [fixture.userId]);
      await expect(api().remove(edit)).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(await target(id)).toEqual(edit);
      await first.query("update members set role='admin' where user_id=$1", [fixture.userId]);
      await expect(api().remove({ ...edit, version: "stale" })).rejects.toMatchObject({
        code: "CONFLICT",
      });
      expect(await api().removalPreflight(edit)).toEqual({ blockers: [], retirement: null });
      expect(await api().remove(edit)).toMatchObject({
        ...settled,
        retirement: { orphan: true },
      });
      expect(await readProjectRemote(first.db, { ...ref, id })).toMatchObject({
        state: "retired",
        webhookId: null,
        forgeAutomation: null,
      });

      // Other abandoned hooks stay with the people who can act on them.
      await first.db.insert(projectHookCleanups).values({
        ...ref,
        id: "unassigned",
        repoUrl: clone + "-different",
        provider: "github",
        hookId: "78",
        completedAt: new Date(),
        outcome: "gave_up",
        orphanReportedAt: new Date(),
      });
      expect((await api().get(ref)).orphanedHooks).toEqual(["origin", "historical project hooks"]);
      await first.query("update members set role='member' where user_id=$1", [fixture.userId]);
      expect((await api().get(ref)).orphanedHooks).toEqual(["origin"]);
      await first.query("update project_git_remotes set forge_repo_id='42' where id=$1", [id]);
      expect(await api().get(ref)).not.toHaveProperty("orphanedHooks");
    });

    it.each([
      ["https://github.com/team/repo.git", "https://github.com/Team/repo"],
      ["http://github.com/team/repo", "https://github.com/team/repo.git"],
    ])(
      "only after open work recorded under another spelling closes (%s, %s)",
      async (saved, url) => {
        const queued = await task({ url });
        const elsewhere = await task({ url: "https://github.com/team/unrelated" });
        const id = await quarantine(saved);
        expect((await api().removalPreflight(await target(id))).blockers).toEqual([
          expect.stringMatching(open),
        ]);
        await finish(queued);
        expect(await api().remove(await target(id))).toMatchObject(settled);
        expect(
          await first.query("select phase from task_states where task_id=$1", [elsewhere]),
        ).not.toEqual([{ phase: "closed" }]);
      },
    );

    it.each(["legacy", "proven"] as const)(
      "only after a leftover worktree of an HTTP repository is cleaned (%s checkout)",
      async (evidence) => {
        const taskId = await task({});
        await finish(taskId);
        const id = await quarantine("http://github.com/team/repo");
        await first.db.insert(agents).values({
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
            repoUrl: "https://github.com/team/repo.git",
            gitProvider: "github",
            defaultBranch: "main",
            readOnly: false,
            ...(evidence === "proven" && {
              effectiveRepoUrl: "https://github.com/team/repo.git",
              verifiedOwner: {
                provider: "github",
                forgeOrigin: "https://github.com",
                repositoryId: "42",
              },
            }),
          },
        });
        await expect(api().remove(await target(id))).rejects.toThrow(/workspace cleanup/);
        expect(await state(id)).toBe("quarantined");
        await first.query("update agents set worktree_path='', pid=null where task_id=$1", [
          taskId,
        ]);
        expect(await api().remove(await target(id))).toMatchObject(settled);
      },
    );

    it("only after open work pinned to its migrated history closes", async () => {
      const pin = await history();
      const pinned = await task({ pin });
      const id = await quarantine("http://github.com/team/repo");
      const edit = await target(id);
      expect((await api().removalPreflight(edit)).blockers).toEqual([expect.stringMatching(open)]);
      await expect(api().remove(edit)).rejects.toThrow(open);
      await finish(pinned);
      expect(await api().remove(edit)).toMatchObject(settled);
    });

    it("without relaxing the closed-task rule for an attached repository", async () => {
      const { id } = await first.db.transaction((tx) =>
        insertProjectRemote(tx, { ...repo, ...ref }),
      );
      await finish(await task({ pin: id }));
      await expect(api().remove(await target(id))).rejects.toThrow(open);
      expect(await state(id)).toBe("attached");
    });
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

  it("attaches GitHub repositories with punctuation without invalidating mixed PAT coverage", async () => {
    const { db } = first;
    const dot = { ...repo, repoUrl: "https://github.com/octo-org/.github" };
    const privateDot = { ...other, repoUrl: "https://github.com/octo-org/.github-private.git" };
    const attached = await db.transaction((tx) => insertProjectRemote(tx, dot));
    const attachedPrivate = await db.transaction((tx) => insertProjectRemote(tx, privateDot));
    expect(attached.repoUrlKey).toBe("github.com/octo-org/.github");
    expect(await readProjectRemote(db, attachedPrivate)).toMatchObject({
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
    const exact = {
      ...owner,
      gitProvider: "gitlab" as const,
      origin: pat.config.origin,
      repoUrl: entry.repoUrl,
      forgeRepoId: entry.forgeRepoId,
      defaultBranch: "main",
      state: "attached" as const,
    };
    const [granted, ungranted, wrongId] = await db.transaction(async (tx) => [
      await insertProjectRemote(tx, exact),
      await insertProjectRemote(tx, { ...exact, projectId: "two" }),
      await insertProjectRemote(tx, {
        ...exact,
        name: "wrong-id",
        repoUrl: second.repoUrl,
        forgeRepoId: "999",
      }),
    ]);
    await publish([entry, second]);
    expect(
      await remoteConnection.remoteConnections(
        db,
        [granted, ungranted, wrongId].map(({ id: remoteId, projectId, accountId }) => ({
          remoteId,
          projectId,
          accountId,
        })),
      ),
    ).toMatchObject([{ ready: true }, { ready: false }, { ready: false }]);
    await publish([entry]);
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
      .update(conversionProjects)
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
      .where(eq(conversionProjects.id, "one"));
    await saveHistoricalRegistration({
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
    return { proof, source, stored, ciphertext, forgeAutomation };
  }

  /** Restore saved scalar bindings, published revisions and already-settled deliveries. */
  async function publishLegacyForgeBindings(runtimeId: string) {
    const { db } = first;
    const { proof, source, stored } = await populated();
    const nativeProjectId = empty.projectId;
    const userId = "forge-owner";
    await db
      .update(conversionProjects)
      .set({ forgeAutomation: null, webhookCutoverIntegrationId: null })
      .where(eq(conversionProjects.id, owner.projectId));
    await db
      .update(conversionProjects)
      .set({
        repoUrl: secondRoot.repoUrl,
        gitProvider: secondRoot.gitProvider,
        forgeRepoId: secondRoot.forgeRepoId,
        defaultBranch: "main",
      })
      .where(eq(conversionProjects.id, nativeProjectId));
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
      const source = projectId === owner.projectId ? root : secondRoot;
      const config =
        projectId === owner.projectId
          ? { via: "pat" as const, projectId }
          : { via: "installation" as const, integrationId: nativeIntegrationId };
      const repository = {
        host: new URL(source.origin).host,
        id: source.forgeRepoId,
        fullPath: new URL(source.repoUrl).pathname.slice(1).replace(/\.git$/, ""),
        url: source.repoUrl.replace(/\.git$/, ""),
      };
      const choices = {
        provider: "github" as const,
        connectionKey,
        host: repository.host,
        repositoryId: repository.id,
        runtimeId,
        implementWorkflowId,
        converseWorkflowId,
        runAsUserId: userId,
      };
      const [saved] = await db
        .update(conversionProjects)
        .set({ forgeAutomation: choices })
        .where(eq(conversionProjects.id, projectId))
        .returning({ epoch: conversionProjects.forgeAutomationEpoch });
      bindings.push({ projectId, ...choices, epoch: must(saved, "saved binding").epoch });
      const definitions = new Map(
        forgeSeedDefinitions(
          "github",
          { id: projectId },
          choices,
          repository,
          config,
          connectionKey,
        ).map(({ definition, options }) => [must(options.systemKey, "saved seed key"), definition]),
      );
      for (const [priority, [systemKey, definition]] of [...definitions].entries()) {
        const input = createLoopInput.parse(definition);
        const loopId = crypto.randomUUID();
        const revisionId = crypto.randomUUID();
        const trigger = {
          provider: input.trigger.provider,
          connectionKey,
          eventTypes: input.trigger.eventTypes,
          conditions: input.trigger.conditions,
          filter: input.trigger.filter ?? {},
          payloadSchemas: {},
        };
        await db.insert(projectLoops).values({
          ...owner,
          projectId,
          id: loopId,
          name: input.name,
          action: input.action,
          systemKey,
          priority,
          createdBy: userId,
        });
        await db.insert(projectLoopRevisions).values({
          id: revisionId,
          loopId,
          projectId,
          revisionNumber: 1,
          action: input.action,
          config:
            input.action === "create"
              ? {
                  ...input.config,
                  baseBranch: input.config.baseBranch ?? null,
                  trigger,
                  action: "create",
                }
              : { ...input.config, trigger, action: "follow_up" },
          ...(input.action === "create"
            ? {
                workflowId: input.workflowId,
                runtimeId: input.runtimeId,
                workflowKind:
                  input.workflowId === converseWorkflowId
                    ? ("collab" as const)
                    : ("regular" as const),
              }
            : {}),
          runAsUserId: userId,
          createdBy: userId,
        });
        await db.insert(projectSubscriptions).values({
          ...owner,
          ...trigger,
          projectId,
          loopId,
          authorityKind: forgeAuthorityKind("github"),
          authorityConfig: input.trigger.authorityConfig,
        });
        await db
          .update(projectLoops)
          .set({ currentRevisionId: revisionId })
          .where(eq(projectLoops.id, loopId));
      }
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
    const app = must(
      (
        await db
          .select()
          .from(accountIntegrations)
          .where(eq(accountIntegrations.id, nativeIntegrationId))
      )[0],
      "historical GitHub App",
    );
    function authorityFor(projectId: string): ForgeFrozenAuthority {
      const source = projectId === owner.projectId ? root : secondRoot;
      const url = source.repoUrl.replace(/\.git$/, "");
      const isPat = projectId === owner.projectId;
      return {
        accountId: owner.accountId,
        provider: "github",
        repository: {
          host: new URL(url).host,
          fullPath: new URL(url).pathname.slice(1),
          id: source.forgeRepoId,
          url,
        },
        config: isPat ? { via: "pat", projectId } : { via: "installation", integrationId: app.id },
        secretId: isPat ? legacy.secretId : null,
        secretUpdatedAt: isPat ? legacy.secretUpdatedAt : null,
        lifecycleRevision: isPat ? null : app.lifecycleRevision,
        accessRevision: isPat ? null : app.accessRevision,
      };
    }

    async function saveHistoricalInbox(
      item: NormalizedOccurrence,
      authority: ForgeFrozenAuthority,
      projectId: string,
      taskId: string,
      decision: "created" | "followup",
      receiptId?: string,
    ) {
      const subjectKey = must(item.subjectKey, "saved subject");
      const [inbox] = await db
        .insert(integrationInbox)
        .values({
          accountId: owner.accountId,
          provider: item.provider,
          connectionKey: item.connectionKey,
          occurrenceId: item.occurrenceId,
          payloadHash: item.payloadHash,
          taskId,
          eventClass: "fresh",
          eventType: item.envelope.type,
          eventSubtype: item.envelope.subtype,
          subjectKey,
          conversationKey: item.conversationKey,
          subjectRevision: item.subjectRevision,
          routingKeys: item.routingKeys,
          actor: item.envelope.actor,
          envelope: item.envelope,
          payload: item.payload,
          receivedAt: item.receivedAt,
          accessTarget: { kind: forgeAuthorityKind("github"), frozen: authority },
        })
        .returning();
      const id = crypto.randomUUID();
      await first.query(
        `INSERT INTO integration_inbox_deliveries
           (id,inbox_id,account_id,task_id,create_project_id,destination_project_id,
            status,settled_at,subject_key,decision,receipt_id)
         VALUES ($1,$2,$3,$4,$5,$5,'settled',$6,$7,$8,$9)`,
        [
          id,
          must(inbox, "saved inbox").id,
          owner.accountId,
          taskId,
          projectId,
          item.receivedAt,
          subjectKey,
          decision,
          receiptId ?? null,
        ],
      );
      return { id, subjectKey };
    }

    async function saveHistoricalIssue(projectId: string, event: ReturnType<typeof delivery>) {
      const authority = authorityFor(projectId);
      const occurrence = must(
        normalizeGithub("issues", event.payload, {
          authority,
          receivedAt: new Date(verifiedAt),
          deliveryId: event.deliveryId,
          projectSlugs: [owner.projectId, nativeProjectId],
        }).find(({ eventClass }) => eventClass === "fresh"),
        "saved issue occurrence",
      );
      const [loop] = await db
        .select()
        .from(projectLoops)
        .where(
          and(
            eq(projectLoops.projectId, projectId),
            eq(
              projectLoops.systemKey,
              forgeSeedSystemKey(
                "github",
                occurrence.connectionKey,
                authority.repository,
                "command:issue.updated:converse",
              ),
            ),
          ),
        );
      const revisionId = must(loop?.currentRevisionId, "saved converse revision");
      const taskId = crypto.randomUUID();
      const coordinates = {
        connectionKey: occurrence.connectionKey,
        host: authority.repository.host,
        repoId: authority.repository.id,
        repoPath: authority.repository.fullPath,
        targetKind: "issue" as const,
        number: event.payload.issue.number,
        confidential: false,
        authority,
      };
      const logicalKey = channelLogicalKey({
        provider: "github",
        kind: "issue_comment",
        destination: coordinates,
        triggerOrigin: true,
        result: true,
      });
      const policy = deriveExecutionPolicy({
        mode: "loop",
        workflowKind: "collab",
        product: "other",
        planApproval: false,
      });
      await first.query(
        `INSERT INTO tasks
           (id, project_id, workflow_id, created_by, number, slug, title, content,
            delivery_code, result_requirement, execution_policy, kind, source, loop_revision_id,
            integration_origin_channel_key)
         VALUES ($1,$2,$3,$4,1,'legacy-discussion',$5,$6,'not_required',$7,$8,'collab','github',$9,$10)`,
        [
          taskId,
          projectId,
          `${projectId}-forge-converse`,
          userId,
          event.payload.issue.title,
          event.payload.issue.body,
          policy.resultRequirement,
          JSON.stringify(policy),
          revisionId,
          logicalKey,
        ],
      );
      const eventId = mintTaskEventId();
      await db.insert(events).values({
        id: eventId,
        taskId,
        eventType: "TaskCreated",
        source: "system",
        payload: { type: "TaskCreated", cycle: 1 },
        lifecycleSubjectKind: "task",
        lifecycleTaskId: taskId,
      });
      const startEventId = mintTaskEventId();
      await db.insert(events).values({
        id: startEventId,
        taskId,
        eventType: "TaskExecutionStarted",
        source: "system",
        payload: { type: "TaskExecutionStarted", cycle: 1, planId: null },
        lifecycleSubjectKind: "task",
        lifecycleTaskId: taskId,
        previousLifecycleEventId: eventId,
      });
      await db.insert(taskStates).values({
        taskId,
        lifecycleVersion: 2,
        cycle: 1,
        phase: "execute",
        planGate: "none",
        assessMode: "none",
        phaseChangedAt: new Date(verifiedAt),
        lastLifecycleEventId: startEventId,
        lastLifecycleSubjectKind: "task",
      });
      await db.insert(taskParticipants).values({ taskId, userId, role: "owner" });
      const [channel] = await db
        .insert(taskChannels)
        .values({
          taskId,
          loopRevisionId: revisionId,
          provider: "github",
          kind: "issue_comment",
          logicalKey,
          coordinates,
        })
        .returning();
      const [receipt] = await db
        .insert(integrationReceipts)
        .values({
          accountId: owner.accountId,
          provider: "github",
          connectionKey: occurrence.connectionKey,
          occurrenceId: occurrence.occurrenceId,
          payloadHash: occurrence.payloadHash,
          eventClass: occurrence.eventClass,
          ownerTaskId: taskId,
          subjectKey: occurrence.subjectKey,
          taskId,
          decision: "created",
        })
        .returning();
      const channelId = must(channel, "saved channel").id;
      const savedReceipt = must(receipt, "saved scalar semantic receipt");
      const canonical = await saveHistoricalInbox(
        occurrence,
        authority,
        projectId,
        taskId,
        "created",
        savedReceipt.id,
      );
      await db.insert(integrationSubjects).values({
        accountId: owner.accountId,
        provider: "github",
        connectionKey: occurrence.connectionKey,
        subjectKey: canonical.subjectKey,
        taskId,
        canonicalDeliveryId: canonical.id,
        handoff: "routed",
        winningRevision: occurrence.subjectRevision,
        winningContent: {
          routingBasis: { revisionId, admittedAt: verifiedAt, sourceChannelId: channelId },
        },
      });
      const replyTypes = ["github.comment.created"];
      await db.insert(taskSubscriptions).values({
        ...owner,
        projectId,
        taskId,
        channelId,
        loopId: must(loop, "saved loop").id,
        loopRevisionId: revisionId,
        triggerProvider: "github",
        triggerConnectionKey: occurrence.connectionKey,
        triggerEventTypes: replyTypes,
        purpose: "continuation",
        followupRow: "replies",
        keyScope: scopedKey(occurrence, "conversation", "issue_comment"),
        key: must(occurrence.conversationKey, "saved conversation"),
        acceptance: { eventTypes: replyTypes },
      });
      await db.insert(projectSerials).values({ projectId, kind: "task", value: 1 });
      return {
        ...event,
        taskId,
        revisionId,
        channelId,
        receipt: savedReceipt,
      };
    }

    const prior = await saveHistoricalIssue(owner.projectId, priorDelivery);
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
    const commentAuthority = authorityFor(owner.projectId);
    const comment = must(
      normalizeGithub("issue_comment", legacyComment, {
        authority: commentAuthority,
        receivedAt: new Date(verifiedAt),
        deliveryId: "pre-cutover-comment",
        projectSlugs: [owner.projectId, nativeProjectId],
      }).find(({ eventClass }) => eventClass === "fresh"),
      "saved comment occurrence",
    );
    const { id: deliveryId, subjectKey } = await saveHistoricalInbox(
      comment,
      commentAuthority,
      owner.projectId,
      prior.taskId,
      "followup",
    );
    const [agent] = await db
      .insert(agents)
      .values({
        taskId: prior.taskId,
        roleId: `${owner.projectId}-forge-coordinator`,
        wireName: COORDINATOR_WIRE_NAME,
        state: "unknown",
        agentConfig: { type: "claude", model: "sonnet" },
        worktreePath: "/worktree",
        branchName: "legacy-discussion",
      })
      .returning({ id: agents.id });
    const pendingInputId = crypto.randomUUID();
    await db.insert(pendingAgentInputs).values({
      id: pendingInputId,
      taskId: prior.taskId,
      targetAgentId: must(agent, "saved coordinator").id,
      payload: legacyComment.comment.body,
      kind: "integration_delivery",
      integrationDeliveryId: deliveryId,
      dispatchGuard: { kind: "integration_input", slotId: null, deliveryId, staged: false },
    });
    const [legacySlot] = await db
      .insert(integrationSubjects)
      .values({
        accountId: owner.accountId,
        provider: "github",
        connectionKey: comment.connectionKey,
        subjectKey,
        taskId: prior.taskId,
        pendingInputId,
        canonicalDeliveryId: deliveryId,
        winningRevision: verifiedAt,
        handoff: "routed",
        winningContent: {
          routingBasis: {
            revisionId: prior.revisionId,
            admittedAt: verifiedAt,
            sourceChannelId: prior.channelId,
          },
        },
      })
      .returning();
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
    const nativePrior = await saveHistoricalIssue(
      nativeProjectId,
      delivery("pre-cutover-app-issue", nativePayload),
    );
    // Both have transport receipts; only the first has a semantic winner.
    for (const { deliveryId, payloadHash } of [priorDelivery, bareDelivery]) {
      await first.query(
        `INSERT INTO webhook_deliveries
           (id, project_id, scope, delivery_id, body_sha256, event, status, completed_at)
         VALUES ($1,$2,'project',$3,$4,'issues','done',now())`,
        [`legacy-transport:${deliveryId}`, owner.projectId, deliveryId, payloadHash],
      );
    }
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
      bindings,
      witness,
      patStamp: stored.stamp,
      legacyCallback: proof.current.webhook.callback.url,
      prior,
      nativePrior,
      bareDelivery,
      legacyComment,
      legacySlot: must(legacySlot, "saved comment subject"),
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
        .insert(integrationLoopSeedDemands)
        .values({ projectId, provider, connectionKey })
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
    const demands = () =>
      db.select().from(integrationLoopSeedDemands).orderBy(integrationLoopSeedDemands.id);
    const pending = await demands();
    expect(pending.length).toBeGreaterThan(0);
    await migrateHistoricalRows();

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
    const moved = await readState();
    for (const entry of expected) {
      expect(moved.defaults).toContainEqual(entry.scopedDefault);
      expect(moved.states).toContainEqual(entry.scopedState);
    }
    expect(await demands()).toEqual(
      pending.map((d) => {
        const match = fixture.bindings.find(
          (b) =>
            b.projectId === d.projectId &&
            b.provider === d.provider &&
            b.connectionKey === d.connectionKey,
        );
        return match
          ? {
              ...d,
              connectionKey: forgeSeedStorageKey(
                d.connectionKey,
                legacyOriginId({ ...owner, projectId: d.projectId }),
              ),
            }
          : d;
      }),
    );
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
      retryRepoSnapshot: {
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
    await resetToPublishedPrefix();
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
      expect(operations).toEqual([]);
      const published = await fixture.readPublished();
      for (const { projectId } of fixture.bindings)
        expect(published.filter(({ loop }) => loop.projectId === projectId).length).toBeGreaterThan(
          0,
        );
      expect(
        await first.query("SELECT to_regclass('public.project_git_remotes') AS remotes"),
      ).toEqual([{ remotes: null }]);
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
      const { jobs } = getScheduledForgeJobs(db);
      for (const name of ["forge-pinned-delivery", "forge-pinned-ciWake", "forge-pinned-ci"]) {
        const job = must(
          jobs.find((candidate) => candidate.name === name),
          `registered ${name}`,
        );
        expect(await job.claim(db, claim)).toEqual([]);
      }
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
      // Stop after materialization but before dispatch to exercise durable first-start replay.
      const stopAtStart = vi.spyOn(routedStart, "startRoutedTask").mockResolvedValue("skipped");
      try {
        expect(await processFreshForge("github.pr.updated")).toBe(2);
        expect(stopAtStart).toHaveBeenCalledTimes(2);
      } finally {
        stopAtStart.mockRestore();
      }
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
      }
      if (useFrozenDefault) {
        const task = routeTask(originalRef.remoteId);
        expect((await defaultProjectRemote(db, owner))?.defaultBranch).not.toBe(frozenDefault);
        expect(
          await first.query(
            "SELECT column_name FROM information_schema.columns WHERE table_name='projects' AND column_name='default_branch'",
          ),
        ).toEqual([]);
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
            ).toEqual({
              duplicate: false,
              conflict: false,
              deliveryId: expect.any(String) as string,
            });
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
      expect(
        await (await direct("issues", fixture.prior.body, fixture.prior.deliveryId)).json(),
      ).toEqual({ status: "duplicate" });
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

  /**
   * Remote A (the default) and B, both covered by one PAT, with B's own
   * default `main`; a task pinned to B/topic. Its branch guard and the guard
   * before creating B/topic run on their own sessions, through held rule reads.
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
    const branch = "topic";
    const selected = await readTaskRepositoryIdentity(db, await task("regular", branch));
    const starter = await env.session("start");
    const creator = await env.session("create");
    const selectBranchProvider = remoteCredentials.createSelectedBranchProvider;
    const rule = and(eq(projectBranchRules.remoteId, b.id), eq(projectBranchRules.branch, branch));
    return {
      a,
      b,
      pat,
      coverage,
      task,
      branch,
      /** The selected branch guard, with its signing read held by the test. */
      start(rules: ReturnType<typeof heldRuleProvider>) {
        vi.spyOn(remoteCredentials, "createSelectedBranchProvider").mockImplementationOnce(
          async (db, selection, recipe) => ({
            anchor: (await selectBranchProvider(db, selection, recipe)).anchor,
            provider: rules.provider,
          }),
        );
        return checkSelectedBaseBranch(starter.db, selected);
      },
      /** The guard before creating the same branch, its reads through `rules`. */
      create(rules: ReturnType<typeof heldRuleProvider>) {
        const result = selectBranchProvider(creator.db, selected).then(({ anchor }) =>
          settleSelectedMissingBranchPolicy(
            creator.db,
            { anchor, provider: rules.provider },
            branch,
          ),
        );
        // Settles while a test answers other reads; every caller asserts it.
        void result.catch(() => undefined);
        return result;
      },
      async stored() {
        const [row] = await db
          .select({
            required: projectBranchRules.requiresSignedCommits,
            checkedAt: projectBranchRules.checkedAt,
          })
          .from(projectBranchRules)
          .where(rule);
        return must(row, "stored rule");
      },
      async save(required: boolean) {
        await db.delete(projectBranchRules).where(rule);
        await db.insert(projectBranchRules).values({
          projectId: owner.projectId,
          remoteId: b.id,
          repoUrl: b.repoUrl,
          gitProvider: b.gitProvider,
          branch,
          requiresSignedCommits: required,
          checkedAt: new Date("2025-01-01T00:00:00.000Z"),
        });
      },
    };
  }

  /**
   * A Settings refresh of B's default `main` and its other base `topic`, both
   * saved as signed, with every rule read held by the test.
   */
  async function refreshFixture() {
    const pair = await pinnedPairFixture();
    const { b } = pair;
    const row = (branch: string) => ({
      projectId: owner.projectId,
      remoteId: b.id,
      repoUrl: b.repoUrl,
      gitProvider: b.gitProvider,
      branch,
      requiresSignedCommits: true,
      checkedAt: new Date("2025-01-01T00:00:00.000Z"),
    });
    await first.db.insert(projectBranchRules).values([row("main"), row(pair.branch)]);
    const rules = heldRuleProvider();
    const provider = vi
      .spyOn(remoteCredentials, "createSettingsRuleProvider")
      .mockReturnValue(rules.provider);
    const refresher = await env.session("refresh");
    return {
      ...pair,
      rules,
      provider,
      refresher,
      refresh() {
        const result = refreshAsMember(refresher.db, { ...owner, remoteId: b.id });
        void result.catch(() => undefined);
        return result;
      },
      async saved() {
        const rows = await first.db
          .select()
          .from(projectBranchRules)
          .where(eq(projectBranchRules.remoteId, b.id));
        return Object.fromEntries(rows.map((r) => [r.branch, r.requiresSignedCommits]));
      },
    };
  }

  const refreshLosses = {
    member: () => first.db.delete(members).where(eq(members.userId, "member")),
    conflict: (remoteId: string) =>
      first.db
        .update(projectGitRemotes)
        .set({ repositoryConflictRevision: crypto.randomUUID() })
        .where(eq(projectGitRemotes.id, remoteId)),
    setup: (remoteId: string) =>
      first.db
        .update(projectGitRemotes)
        .set({ updatedAt: sql`clock_timestamp()` })
        .where(eq(projectGitRemotes.id, remoteId)),
    project: () =>
      first.db
        .update(projects)
        .set({ canvasDeletionStartedAt: new Date() })
        .where(eq(projects.id, owner.projectId)),
    account: () =>
      first.db
        .update(accounts)
        .set({ deletionStartedAt: new Date() })
        .where(eq(accounts.id, owner.accountId)),
  };

  it.each(["member", "conflict", "project", "account"] as const)(
    "a rule refresh keeps the cleared default and drops a read held across %s loss",
    async (loss) => {
      const f = await refreshFixture();
      try {
        const result = f.refresh();
        (await f.rules.next(result)).answer(false);
        const held = await f.rules.next(result);
        await refreshLosses[loss](f.b.id);
        held.answer(false);
        await expect(result).resolves.toEqual({
          unread: [],
          stopped: loss === "member" ? "member" : "changed",
        });
        expect(f.rules.sent()).toBe(2);
        expect(await f.saved()).toEqual({ main: false, topic: true });
      } finally {
        vi.restoreAllMocks();
      }
    },
  );

  it("a rule refresh reads no further branch once the setup changed between two", async () => {
    const f = await refreshFixture();
    try {
      // Each branch starts by reading the clock, outside any transaction.
      const execute = f.refresher.db.execute.bind(f.refresher.db);
      vi.spyOn(f.refresher.db, "execute").mockImplementation(((query: SQL) =>
        f.provider.mock.calls.length === 1
          ? refreshLosses.setup(f.b.id).then(() => execute(query))
          : execute(query)) as never);
      const result = f.refresh();
      (await f.rules.next(result)).answer(false);
      await expect(result).resolves.toEqual({ unread: [], stopped: "changed" });
      expect(f.rules.sent()).toBe(1);
      expect(await f.saved()).toEqual({ main: false, topic: true });
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("a rule refresh leaves a branch with a held rule row unread and settles the next", async () => {
    const f = await refreshFixture();
    const holder = await env.session("rule holder");
    try {
      await holder.query("begin");
      await holder.query(
        "select 1 from project_branch_rules where remote_id=$1 and branch='main' for update",
        [f.b.id],
      );
      const result = f.refresh();
      const read = await f.rules.next(result);
      expect(read.branch).toBe("topic");
      read.answer(false);
      await expect(result).resolves.toEqual({ unread: ["main"], stopped: null });
      expect(await f.saved()).toEqual({ main: true, topic: false });
    } finally {
      await holder.query("rollback");
      vi.restoreAllMocks();
    }
  });

  it("a rule refresh lists a branch superseded by newer reads and continues", async () => {
    const f = await refreshFixture();
    try {
      await first.db
        .update(projectBranchRules)
        .set({ requiresSignedCommits: false })
        .where(eq(projectBranchRules.remoteId, f.b.id));
      const result = f.refresh();
      // Its own required rule is superseded before it could be stored.
      const main = await f.rules.next(result);
      await first.db
        .update(projectBranchRules)
        .set({ checkedAt: sql`clock_timestamp()` })
        .where(and(eq(projectBranchRules.remoteId, f.b.id), eq(projectBranchRules.branch, "main")));
      main.answer(true);
      // Newer creation checks supersede every attempt on the next one.
      for (let attempt = 0; attempt < SIGNING_SETTLEMENT_ATTEMPTS; attempt++) {
        const own = await f.rules.next(result);
        expect(own.branch).toBe("topic");
        const other = heldRuleProvider();
        const newer = f.create(other);
        (await other.next(newer)).answer(false);
        await expect(newer).resolves.toBeUndefined();
        own.answer(false);
      }
      await expect(result).resolves.toEqual({ unread: ["main", "topic"], stopped: null });
      expect(await f.saved()).toEqual({ main: false, topic: false });
    } finally {
      vi.restoreAllMocks();
    }
  });

  /** The creation guard read nothing definitive. */
  const undecided = { errorClass: "transient" };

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

  it.each(["start", "create"] as const)(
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
          const newer = pair.create(other);
          (await other.next(newer)).answer(null);
          (await other.next(newer)).answer(null);
          await expect(newer).rejects.toMatchObject(undecided);
          own.answer(null);
          if (kind === "create") (await rules.next(result)).answer(null);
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

  it("clears a removed signing rule through overlapping branch creations and starts that re-reserve", async () => {
    const pair = await pinnedPairFixture();
    try {
      // Overlapping creations: each superseded one reserves again and clears.
      await pair.save(true);
      const [r1, r2] = [heldRuleProvider(), heldRuleProvider()];
      const firstCreate = pair.create(r1);
      const r1Read = await r1.next();
      const secondCreate = pair.create(r2);
      const r2Read = await r2.next();
      r1Read.answer(false);
      (await r1.next(firstCreate)).answer(false);
      await expect(firstCreate).resolves.toBeUndefined();
      r2Read.answer(false);
      (await r2.next(secondCreate)).answer(false);
      await expect(secondCreate).resolves.toBeUndefined();
      expect([r1.sent(), r2.sent()]).toEqual([2, 2]);
      expect((await pair.stored()).required).toBe(false);

      // A first start superseded by a pending creation reserves again, stores
      // its own clear and is admitted.
      await pair.save(true);
      const [s1, pending] = [heldRuleProvider(), heldRuleProvider()];
      const start = pair.start(s1);
      const s1Read = await s1.next();
      const pendingCreate = pair.create(pending);
      const pendingRead = await pending.next();
      s1Read.answer(false);
      (await s1.next(start)).answer(false);
      await expect(start).resolves.toEqual({ exists: true });
      expect((await pair.stored()).required).toBe(false);
      pendingRead.answer(false);
      (await pending.next(pendingCreate)).answer(false);
      await expect(pendingCreate).resolves.toBeUndefined();

      // The same against a creation that already settled its clear.
      await pair.save(true);
      const [s2, settled] = [heldRuleProvider(), heldRuleProvider()];
      const afterSettled = pair.start(s2);
      const s2Read = await s2.next();
      const settledCreate = pair.create(settled);
      (await settled.next()).answer(false);
      await expect(settledCreate).resolves.toBeUndefined();
      s2Read.answer(false);
      (await s2.next(afterSettled)).answer(false);
      await expect(afterSettled).resolves.toEqual({ exists: true });
      expect(s2.sent()).toBe(2);
      expect((await pair.stored()).required).toBe(false);

      // Contention outlasting the bound: every own clear is superseded by an
      // inconclusive creation. The start is refused as retryable, not as lost
      // access, and the veto stays.
      await pair.save(true);
      const s3 = heldRuleProvider();
      const contended = pair.start(s3);
      void contended.catch(() => undefined);
      const contenders: { rules: ReturnType<typeof heldRuleProvider>; result: Promise<void> }[] =
        [];
      const contenderReads: HeldRuleRead[] = [];
      for (let attempt = 1; attempt <= SIGNING_SETTLEMENT_ATTEMPTS; attempt++) {
        const own = await s3.next(contended);
        const rules = heldRuleProvider();
        contenders.push({ rules, result: pair.create(rules) });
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
        await expect(result).rejects.toMatchObject(undecided);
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
      // creation superseded its reservation; the creation's reads time out.
      await pair.save(false);
      const saved = await pair.stored();
      const [s1, r1] = [heldRuleProvider(), heldRuleProvider()];
      const pendingStart = pair.start(s1);
      void pendingStart.catch(() => undefined);
      const s1Read = await s1.next();
      const timingOut = pair.create(r1);
      const r1Read = await r1.next();
      // Creation pending.
      s1Read.answer(true);
      await expect(pendingStart).rejects.toThrow(signing);
      expect(s1.sent()).toBe(1);
      r1Read.fail(ruleReadTimeout());
      (await r1.next(timingOut)).fail(ruleReadTimeout());
      await expect(timingOut).rejects.toMatchObject(undecided);
      const afterTimeout = await pair.stored();
      expect(afterTimeout.required).toBe(false);
      expect(afterTimeout.checkedAt.getTime()).toBeGreaterThan(saved.checkedAt.getTime());

      // Creation already timed out when the start's observation arrives.
      const [s2, r2] = [heldRuleProvider(), heldRuleProvider()];
      const timedOutStart = pair.start(s2);
      void timedOutStart.catch(() => undefined);
      const s2Read = await s2.next();
      const timedOut = pair.create(r2);
      (await r2.next()).fail(ruleReadTimeout());
      (await r2.next(timedOut)).fail(ruleReadTimeout());
      await expect(timedOut).rejects.toMatchObject(undecided);
      s2Read.answer(true);
      await expect(timedOutStart).rejects.toThrow(signing);
      expect((await pair.stored()).required).toBe(false);

      // A creation settled its clear first: the start's own signing still refuses.
      const [s3, r3] = [heldRuleProvider(), heldRuleProvider()];
      const settledStart = pair.start(s3);
      void settledStart.catch(() => undefined);
      const s3Read = await s3.next();
      const settled = pair.create(r3);
      (await r3.next()).answer(false);
      await expect(settled).resolves.toBeUndefined();
      s3Read.answer(true);
      await expect(settledStart).rejects.toThrow(signing);
      expect(s3.sent()).toBe(1);

      // A separate start whose own read commits a clear is admitted.
      const s4 = heldRuleProvider();
      const admitted = pair.start(s4);
      (await s4.next()).answer(false);
      await expect(admitted).resolves.toEqual({ exists: true });
      expect((await pair.stored()).required).toBe(false);

      // A start whose last own clear cannot commit after a creation settled
      // signing is refused, and the signing rule stays.
      const s5 = heldRuleProvider();
      const lastClear = pair.start(s5);
      void lastClear.catch(() => undefined);
      const contenders: { rules: ReturnType<typeof heldRuleProvider>; result: Promise<void> }[] =
        [];
      const contenderReads: HeldRuleRead[] = [];
      for (let attempt = 1; attempt <= SIGNING_SETTLEMENT_ATTEMPTS; attempt++) {
        const own = await s5.next(lastClear);
        const rules = heldRuleProvider();
        contenders.push({ rules, result: pair.create(rules) });
        contenderReads.push(await rules.next());
        if (attempt === SIGNING_SETTLEMENT_ATTEMPTS) {
          must(contenderReads.pop(), "settling read").answer(true);
          await expect(must(contenders.pop(), "settling creation").result).rejects.toThrow(signing);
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
        await expect(result).rejects.toMatchObject(undecided);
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
    await first.db.insert(projectBranchRules).values({
      projectId: owner.projectId,
      remoteId: pair.b.id,
      repoUrl: pair.b.repoUrl,
      gitProvider: pair.b.gitProvider,
      branch: "main",
      requiresSignedCommits: true,
      checkedAt: new Date(),
    });
    expect(await readiness()).toEqual({ a: true, b: true });
    expect(
      await first.db.transaction((tx) =>
        recordRepositoryObservationsInTransaction(tx, owner.accountId, [mismatch]),
      ),
    ).toBe(1);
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
});
