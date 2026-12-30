import { repositoryDeletionProcedures } from "../helpers/repository-procedures";
import { allocateProjectArtifactSerial } from "@/server/artifacts/project-serial";
import { must } from "../helpers/assert";
import {
  deliveryBacklog,
  measureDeliveryClaim,
  machineHistory,
  machinePlans,
  machineProbes,
  probeRequestCard,
  probeLinkedHandoff,
  probeGitlabOwners,
  seedGitlabHistory,
  armLinkedPublication,
} from "../helpers/machine-plans";
import { accessChanged, placeableAccount } from "@/server/integrations/forge/machine-access";
import { runtimeRepositoryDemandSql } from "@/server/runtime/repository-reach";
import { createForgeMachineJobs } from "@/server/integrations/forge/machine-jobs";
import { executeDueWorkItem as executeMachine } from "@/server/scheduler/due-work";
import { proofOwners, signedHints } from "@/server/integrations/forge/ci-gitlab";
import { lockRemoteSettings, removalBlockers } from "@/server/git/remote-settings";
import * as connection from "@/server/runtime/connection";
import { socketOwnerTestReplicas } from "../helpers/replica";
import { signalEnvelope, TEST_RUNTIME_INSTANCE_ID } from "../helpers/runtime-signal";
import { startRuntimeWsTestServer } from "../helpers/runtime-ws-server";
import WebSocket from "../helpers/runtime-test-websocket";
import {
  controlPlaneToRuntimeMessageSchema,
  type ControlPlaneToRuntimeMessage,
} from "@/server/runtime/protocol";
import type { RuntimeRelayRequest } from "@/server/replica/runtime-port";
import { recover, pinnedBody } from "@/server/engine/results/pinned-request";
import {
  preparePinnedFence,
  lockPinnedPublication,
} from "@/server/engine/results/pinned-publication-fence";
import {
  pinnedEvidence,
  lockPrTask,
  releasePinnedAttempt,
} from "@/server/engine/results/pr-operation-ledger";
import {
  armPrCleanup,
  armLatePrCleanup,
  handlePrCloseEffect,
} from "@/server/engine/results/pr-cleanup";
import { externalFailureCauses, resultAttempts, taskResults } from "@/server/db/schema";
import { classifySelfActivity } from "@/server/integrations/routing/self-activity";
import { flushBackgroundWork } from "@/server/engine/background";
import { continuePinnedPublication } from "@/server/engine/push";
import {
  insertPendingEffect,
  insertTaskWithBaselineState,
  loadBaselineLifecycleEvent,
} from "../helpers/postgres-task-state";
import { withProviderEffectDispatch } from "@/server/task-state/effects/provider-dispatch";
import { projectGitRemotes, forgeSelfOperations, forgeCiHeadStates } from "@/server/db/schema";
import { text } from "node:stream/consumers";
import { contentionRetryClock } from "@/server/db/retry";
import { getFileStorage } from "@/server/storage";
import { fileBlobs, uploads, validationRounds, taskStates } from "@/server/db/schema";
import { restoreRuntimeRelayError } from "@/server/replica/runtime";
import { GITHUB_APP_ENV_KEYS, loadGithubAppCredentials } from "@/server/git/github-app/config";
import { storeGithubAppConversion } from "@/server/git/github-app/manifest";
import { FAKE_GITHUB_APP_CREDENTIALS } from "../helpers/fake-github-app";
import { recordRepositoryObservationsInTransaction } from "@/server/git/repository-conflict";
import * as userSignals from "@/server/engine/user-signals";
import { ulid } from "ulid";
import { branchUrlFor } from "@/lib/git-urls";
import { jsonValueSchema } from "@/lib/json-value";
import { createServer } from "node:http";
import * as network from "@/server/network/public-fetch";
import * as trpcContext from "@/server/trpc/context";
import { taskRouter } from "@/server/trpc/routers/task";
import { POST } from "@/app/api/trpc/[trpc]/route";
import { randomUUID } from "node:crypto";
import { pinnedCiJob } from "@/server/integrations/forge/ci-pinned-job";
import type { PinnedCiReceiptWriter } from "@/server/integrations/forge/ci-pinned-settle";
import { demandPinnedCi, reconcilePinnedCiDemand } from "@/server/integrations/forge/ci-demand";
import { readPinnedReviewReadiness } from "@/server/engine/review-readiness";
import {
  GITLAB_CI_PROOF,
  SCOPED_GITLAB_CI,
  PINNED_GITLAB_CI,
  REPOSITORY_BOUND_PROVISION_CAPABILITIES,
  GITHUB_BRANCH_POLICY_EVIDENCE_CAPABILITY,
} from "@/server/runtime/protocol";
import {
  forgeCiHeadStates as heads,
  integrationInbox,
  integrationInboxDeliveries,
  resultItems,
  resultAttemptPublications,
} from "@/server/db/schema";
import { createForgeMachine } from "@/server/integrations/forge/machine";
import { ensureRoutingProviders } from "@/server/integrations/routing/providers";
import { prepareForgeRemoteAuthority } from "@/server/integrations/forge/remote-authority";
import { forgeConnectionKey } from "@/server/integrations/forge/contracts";
import { verifyRetainedForgeRoutingOrigin } from "@/server/integrations/forge/remote-routing-owner";
import { withForgeRemotePublication } from "@/server/integrations/forge/remote-publication";
import { createLoop } from "@/server/integrations/routing/loop-publication";
import { prepareLoopCreation } from "@/server/integrations/routing/metadata-authority";
import { projectMembers } from "@/server/db/schema";
import { seedSubmittedResult } from "../helpers/result-fixtures";
import { projectRemotesRouter } from "@/server/trpc/routers/project-remotes";
import { onboardingDraftSchema } from "@/lib/onboarding";
import {
  remoteConnections,
  requireRemoteSelection,
  lockRemoteCoverage,
  finishRemoteFence,
} from "@/server/git/remote-connection";
import {
  prepareRemoteCredential,
  renewRemoteCredential,
  createRemoteProvider,
  confirmRemoteProbe,
  probeRemote,
} from "@/server/git/remote-credentials";
import { currentHistoricalRepositorySource } from "@/server/git/source-authority";
import { getForgeTokenMinter, InAppForgeTokenMinter } from "@/server/git/forge-token-minter";
import { executeDispatchPolicy, validateDispatchPolicy } from "@/server/runtime/dispatch-policy";
import { registerStubRuntimeSocket, runtimeHasCapability } from "@/server/runtime/connection";
import { proveBotWriteAccess, seedGitlabBot } from "../helpers/fake-gitlab-bot";
import { and, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { gitTokenBinding, sshKeyBinding } from "@/lib/sealed-secret";
import { setTestDb, type AppDb } from "@/server/db/client";
import { gitPatConfigSchema, gitPatCoverageSchema } from "@/server/db/json-types";
import {
  onboardingProgress,
  accountIntegrationProjects,
  accountIntegrations,
  accounts,
  agents,
  artifacts,
  events,
  gitPushRequests,
  members,
  pendingAgentInputs,
  projectHookReconciles,
  projects,
  projectBranchRules,
  instanceSettings,
  roles,
  runtimes,
  secrets,
  taskEffects,
  tasks,
  users,
} from "@/server/db/schema";
import {
  driveGitPush,
  prepareGitPushCredentialRenewal,
  sendGitPushCredentialRenewal,
  applyGitPushOutcome,
  loadGitPushRequest,
  REMOTE_HEAD_MOVED_NOTICE,
  runOwnerEffects,
  sendGitPushSshPermission,
  startCoordinatorPush,
} from "@/server/engine/git-push-requests";
import { observeSelectedSigningRule } from "../helpers/remote-branch-rules";
import { effectiveGitRepoUrl, repositoryCoordinates } from "@/server/git/repo-url";
import { readPatCoverage } from "../helpers/pat-coverage";
import {
  createGitPat,
  refreshGitPat,
  removeGitPat,
  replaceGitPat,
  setGitPatAccess,
} from "@/server/git/pat-lifecycle";
import { getAccountGitPat } from "@/server/git/pat-projections";
import { legacyOriginId, legacyPatId, originalWebhookRemote } from "@/server/git/legacy-authority";
import { convertPins, validateRoot } from "../../scripts/convert-pins";
import { verifiedPatCoverage } from "@/server/git/pat-storage";
import {
  insertProjectRemote,
  readProjectRemote,
  setDefaultProjectRemote,
} from "@/server/git/project-remotes";
import { rotateTestAccountKey } from "../helpers/kbs-rotation";
import { getEnvelopeWithIdentity, putSealedSecret, SECRET_NAMES } from "@/server/kbs/secrets-store";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import {
  RUNTIME_PROTOCOL_VERSION,
  runtimeSignalSchema,
  type RuntimeCommandBody,
  type RuntimeSignal,
} from "@/server/runtime/protocol";
import { handleRuntimeSignal } from "@/server/runtime/signals";
import { lockExternalCauseMutation } from "@/server/external-failure/mutation-fence";
import { actionCredentials, taskActionsContext } from "../helpers/action-envelope";
import {
  withSpentContentionBudget,
  useFakeContentionClock,
  gateContentionBackoffs,
  FORGE_MEASURED_BACKOFFS,
  expectForgeProbeBudget,
} from "../helpers/contention-clock";
import { createSqlStatementCounter } from "../helpers/sql-budget";
import { installAttemptCounter, isTaskRowLock, nowaitProbe } from "../helpers/postgres-lock-probes";
import { awaitGateBeforeSettle, makeGate } from "../helpers/db-gate";
import {
  assertSessionConnectionFree,
  createPostgresTestEnv,
  describePostgres,
  gateBeforeCommit,
  instrumentPostgresPool,
  pgErrorInfo,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import {
  capturePushWithoutAck,
  expectFrozenPush,
  wireEnvelopeOf,
  acceptRuntimeCommand,
  runSendBoundary,
  checkedSpyOn,
} from "../helpers/runtime-command-mocks";
import { installTestCodeTarget } from "../helpers/code-target";
import { scaffoldTask } from "../helpers/fixtures";
import { TEST_STREAM_EPOCH, testSignalContext } from "../helpers/runtime-signal";
import {
  connectTestRuntime,
  createTestRuntime,
  setRuntimeStateStream,
} from "../helpers/runtime-fixtures";
import { openTestSecret, sealTestSecret, seedAccount } from "../helpers/secrets";

vi.mock("@/server/runtime/commands", async (original) => {
  const actual = await original<typeof import("@/server/runtime/commands")>();
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  return { ...actual, sendRuntimeCommand: checkedRuntimeCommandMock() };
});

const mintLookup = vi.hoisted(() => vi.fn<() => Promise<{ address: string; family: number }[]>>());
vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:dns/promises")>();
  return {
    ...actual,
    lookup: (host: string, options: { all: true }) =>
      host === "mint.test" ? mintLookup() : actual.lookup(host, options),
  };
});

const ORIGIN = "https://github.com";
const REPO = `${ORIGIN}/team/app`;
const OTHER_REPO = `${ORIGIN}/team/other`;
const LOGICAL_GITLAB = "http://gitlab.example:80/team/subgroup/app";
const PINNED_GITLAB = "https://gitlab.com/team/subgroup/app";
const GITLAB_ORIGIN = "https://gitlab.example";
const GITLAB_REPO = `${GITLAB_ORIGIN}/team/subgroup/app`;
const GITLAB_SIBLING = `${GITLAB_ORIGIN}/team/subgroup/other`;
const PROJECT = "pat-project";
const OTHER_PROJECT = "pat-other-project";
const TOKEN = "synthetic-pat-first";
const REPLACEMENT = "synthetic-pat-second";
const accountId = "pat-org";
const actorUserId = "pat-admin";
const conflict = { code: "CONFLICT", message: "git_pat_changed" };
const forbidden = { code: "FORBIDDEN", message: "git_pat_admin_required" };

type Denial = "write_denied" | "public_write_unverified";
type Verification =
  | { denied: Denial }
  | {
      denied: "repository_identity_mismatch";
      repositoryObservation: { gitProvider: "github"; repoUrl: string; repoId: string };
    }
  | { denied: "membership_expired"; repoId: string; membershipExpiresAt: string }
  | {
      expiresAt: string | null;
      membershipExpiresAt: string | null;
    };

async function seedApp(
  writer: PostgresSession,
  accountId: string,
  externalId: string,
  write = true,
  covered = true,
) {
  const config = {
    targetLogin: "team",
    targetType: "Organization" as const,
    repositorySelection: "selected" as const,
    suspendedAt: null,
    boundByUserId: null,
    coverageSyncedAt: null,
    capabilities: {
      events: null,
      appPermissions: null,
      permissions: { metadata: "read", contents: "write", workflows: write ? "write" : "read" },
      checkedAt: new Date().toISOString(),
    },
  };
  await writer.db.insert(accountIntegrations).values({
    id: externalId,
    externalId,
    accountId,
    provider: "github_app",
    displayName: "team",
    config,
    coverage: covered ? [{ repoId: "41", key: "team/app", fullName: "team/app" }] : [],
  });
}

// The socket is simulated here; the runtime transport suite verifies the actual
// hook and upload-pack/receive-pack boundary using the same permission messages.
function settingsCaller(db: AppDb, userId: string) {
  return projectRemotesRouter.createCaller(callerContext(db, userId));
}

function callerContext(db: AppDb, userId: string) {
  const now = new Date();
  return {
    db,
    session: {
      session: {
        id: "remote",
        userId,
        expiresAt: new Date(now.getTime() + 3600000),
        token: "test",
        createdAt: now,
        updatedAt: now,
      },
      user: {
        id: userId,
        email: "pat-admin@fixtures.test",
        name: "admin",
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      },
    },
  };
}

const verified = { status: "verified" };
const deniedRecovery = { code: "FORBIDDEN", message: "You cannot reverify this remote." };
const unresolved = {
  code: "PRECONDITION_FAILED",
  message:
    "Could not verify the original repository. Check the repository, Integrations and runtime, then reload.",
};

/** Insert the exact persisted output shape of a migrated PAT. */
async function seedMigratedPat(
  db: AppDb,
  owner: { accountId: string; projectId: string },
  url: string,
  seal: Awaited<ReturnType<typeof sealTestSecret>>,
  stamp = "2025-01-01T01:02:03.123456Z",
) {
  const repository = repositoryCoordinates(effectiveGitRepoUrl(url));
  const secretId = randomUUID();
  const secretUpdatedAt = new Date(stamp).toISOString();
  const integrationId = legacyPatId(owner, { secretId, secretUpdatedAt });
  const { envelope, last4 } = seal;
  await db.transaction(async (tx) => {
    await tx.insert(accountIntegrations).values({
      id: integrationId,
      accountId: owner.accountId,
      provider: "git_pat",
      displayName: "Migrated project PAT",
      accessMode: "selected_projects",
      config: {
        provider: repository.gitProvider,
        origin: repository.origin,
        refreshSeq: 0,
        verifiedSecret: { id: secretId, updatedAt: stamp },
        owner: { login: null, email: null },
        expiresAt: null,
      },
      coverage: [
        {
          repoUrl: repository.repoUrl,
          repoUrlKey: repository.repoUrlKey,
          forgeRepoId: "41",
          verifiedAt: null,
        },
      ],
    });
    await tx
      .insert(accountIntegrationProjects)
      .values({ ...owner, accountIntegrationId: integrationId });
    await tx.insert(secrets).values({
      id: secretId,
      accountId: owner.accountId,
      scope: "account",
      scopeId: integrationId,
      name: SECRET_NAMES.gitPatToken,
      kid: envelope.kid,
      ciphertext: envelope.enc + "." + envelope.ct,
      bindPurpose: envelope.bind.purpose,
      bindTarget: envelope.bind.target,
      bindLabel: envelope.bind.label,
      last4,
      updatedAt: sql`${stamp}::timestamptz`,
    });
  });
  return { secretId, secretUpdatedAt, stamp };
}

describePostgres("SSH final permission against repository replacement and signed policy", () => {
  type Permission = Extract<RuntimeCommandBody, { type: "SetGitPushSshPermission" }>;
  type SshStart = Extract<RuntimeCommandBody, { type: "GitPushSsh" }>;
  type SendArgs = Parameters<typeof sendRuntimeCommand>;

  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let request: PostgresSession;
  let writer: PostgresSession;
  let sent: (SshStart | Permission | Extract<RuntimeCommandBody, { type: "GitPush" }>)[];
  let atPermissionBoundary: ((args: SendArgs) => Promise<void>) | undefined;
  let atRenewalBoundary: ((args: SendArgs) => Promise<void>) | undefined;
  let atStartBoundary: ((args: SendArgs) => Promise<void>) | undefined;
  let atStartAck: (() => Promise<void>) | undefined;
  let atRuleAck: (() => Promise<void>) | undefined;
  let atReplacementAck: (() => Promise<void>) | undefined;
  let prBase: string;
  let patReplacement: boolean;

  beforeEach(async () => {
    // Exercise the real branch-policy writer even in the fixture server mode.
    vi.stubEnv("UNC_E2E_REAL_GIT", "1");
    resetRuntimeConnectionsForTests();
    env = await createPostgresTestEnv({ label: "ssh_route_permission", schema: { kind: "app" } });
    seed = await env.session("SSH fixture and admission");
    request = await env.session("SSH receipt and final permission");
    writer = await env.session("PAT refresh or signed-policy writer");
    setTestDb(request.db);
    sent = [];
    atPermissionBoundary = undefined;
    atRenewalBoundary = undefined;
    atStartBoundary = undefined;
    atStartAck = undefined;
    atRuleAck = undefined;
    atReplacementAck = undefined;
    prBase = "maintenance/v1";
    patReplacement = false;
    vi.mocked(sendRuntimeCommand).mockReset();
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      const command = args[1];
      if (command.type === "RenewGitPushCredential" && atRenewalBoundary) {
        await atRenewalBoundary(args);
      } else if (command.type === "SetGitPushSshPermission") {
        if (atPermissionBoundary) await atPermissionBoundary(args);
        else
          await runSendBoundary(args, () => {
            sent.push(command);
          });
      } else if ((command.type === "GitPushSsh" || command.type === "GitPush") && atStartBoundary) {
        await atStartBoundary(args);
      } else {
        await runSendBoundary(args, () => {
          if (command.type === "GitPushSsh" || command.type === "GitPush") sent.push(command);
        });
      }
      const ack = {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck" as const,
        commandId: args[4] ?? "test",
        accepted: true,
      };
      if (command.type === "GitPushSsh" || command.type === "GitPush") {
        await atStartAck?.();
        return { ...ack, result: { pushId: command.pushId, started: true } };
      }
      if (
        command.type === "RenewGitPushCredential" ||
        command.type === "RefuseGitPushCredentialRenewal"
      )
        return ack;
      if (command.type === "FetchRepo") {
        expect(command).toMatchObject({ repoUrl: REPO, branch: "stable/v2" });
        return ack;
      }
      if (command.type === "SetGitPushSshPermission" || command.type === "SpawnAgent") return ack;
      if (command.type !== "ProviderOp")
        throw new Error(`Unexpected SSH fixture command: ${command.type}`);
      if (command.op.type === "checkBranch") {
        const converted = command.op.branch === "maintenance/v1";
        expect(command.repoUrl).toBe(
          command.provider === "github"
            ? REPO
            : converted
              ? effectiveGitRepoUrl(LOGICAL_GITLAB)
              : PINNED_GITLAB,
        );
        expect(command.op).toMatchObject({
          branch: converted ? "maintenance/v1" : "stable/v2",
          expectedRepositoryId: "41",
        });
        return { ...ack, result: { ok: true, value: { exists: true } } };
      }
      if (command.op.type === "branch_rules") {
        expect(command.repoUrl).toBe(
          command.provider === "github"
            ? REPO
            : command.op.branch === "maintenance/v1"
              ? effectiveGitRepoUrl(LOGICAL_GITLAB)
              : PINNED_GITLAB,
        );
        if (command.op.branch === "maintenance/v1" || command.op.branch === "stable/v2") {
          expect(command.op.expectedRepositoryId).toBe("41");
          return { ...ack, result: { ok: true, value: { requiresSignedCommits: false } } };
        }
        expect(command.op).toMatchObject({ branch: "main", expectedRepositoryId: "41" });
        await atRuleAck?.();
        return { ...ack, result: { ok: true, value: { requiresSignedCommits: true } } };
      }
      if (command.op.type === "probe")
        return {
          ...ack,
          result: {
            ok: true,
            value: { gitProvider: command.provider, defaultBranch: "main", repoId: "41" },
          },
        };
      if (
        command.op.type === "findPullRequests" ||
        command.op.type === "createPullRequest" ||
        command.op.type === "getPullRequest"
      ) {
        expect(command.repoUrl).toBe(REPO);
        const status = {
          id: "500",
          number: 3,
          webUrl: REPO + "/pull/3",
          state: "open",
          headSha: "b".repeat(40),
          headBranch: "b1",
          targetBranch: prBase,
          mergeable: true,
          mergeCommitSha: null,
          mergedAt: null,
          sourceRepositoryId: "41",
          targetRepositoryId: "41",
        };
        if (command.op.type === "createPullRequest") {
          expect(command.op).toMatchObject({
            headBranch: "b1",
            baseBranch: prBase,
            expectedHeadSha: status.headSha,
          });
          const { id, number, webUrl, headSha, sourceRepositoryId, targetRepositoryId } = status;
          return {
            ...ack,
            result: {
              ok: true,
              value: { id, number, webUrl, headSha, sourceRepositoryId, targetRepositoryId },
            },
          };
        }
        return {
          ...ack,
          result: { ok: true, value: command.op.type === "findPullRequests" ? [] : status },
        };
      }
      if (command.op.type !== "verifyGitPatRepository")
        throw new Error(`Unexpected SSH fixture provider operation: ${command.op.type}`);
      expect(command.repoUrl).toBe(command.provider === "github" ? REPO : PINNED_GITLAB);
      if (patReplacement) {
        expect(command.op.expectedRepositoryId).toBe("41");
        await atReplacementAck?.();
        return {
          ...ack,
          result: {
            ok: true,
            value: {
              denied: "repository_identity_mismatch",
              repositoryObservation: { gitProvider: command.provider, repoUrl: REPO, repoId: "42" },
            },
          },
        };
      }
      return {
        ...ack,
        result: {
          ok: true,
          value: {
            gitProvider: command.provider,
            repoId: "41",
            repoUrl: command.repoUrl,
            owner: { userId: "100", login: "operator", email: null },
            expiresAt: null,
            membershipExpiresAt: null,
          },
        },
      };
    });
  }, 120_000);

  afterEach(async () => {
    vi.unstubAllEnvs();
    resetRuntimeConnectionsForTests();
    setTestDb(null);
    await env.destroy();
  });

  async function sshFixture(
    options: {
      pinUrl?: string;
      gitProvider?: "github" | "gitlab";
      convert?: true;
      missingBase?: true;
      inherited?: boolean;
    } = {},
  ) {
    const gitProvider = options.gitProvider ?? "github";
    const convertedLab = options.convert && gitProvider === "gitlab";
    const s = await scaffoldTask(seed.db, {
      withWorker: false,
      repository: false,
      coordinatorState: options.convert ? "unknown" : "idle",
    });
    const instanceId = crypto.randomUUID();
    const { runtimeId } = await createTestRuntime(seed.db, { accountId: s.accountId });
    const authority = registerStubRuntimeSocket(runtimeId, [
      "pinned-publication-v1",
      "repository-bound-reads-v1",
      "repository-bound-branches-v1",
      "settings-branch-proof-v1",
      "pinned_push_v1",
    ]);
    await connectTestRuntime(seed.db, runtimeId, { session: authority });
    await seed.db
      .update(runtimes)
      .set({ activeInstanceId: instanceId })
      .where(eq(runtimes.id, runtimeId));
    const repoUrl = convertedLab ? LOGICAL_GITLAB : (options.pinUrl ?? REPO);
    const owner = { accountId: s.accountId, projectId: s.projectId };
    if (convertedLab)
      await seedMigratedPat(
        seed.db,
        owner,
        repoUrl,
        await sealTestSecret(
          seed.db,
          s.accountId,
          TOKEN,
          gitTokenBinding(effectiveGitRepoUrl(repoUrl)),
        ),
      );
    await seed.db
      .update(agents)
      .set({
        runtimeId,
        turnIncarnationId: crypto.randomUUID(),
        executionProjectId: s.projectId,
        executionGeneration: options.missingBase ? 1 : 0,
        executionRepo: {
          kind: "git",
          projectId: s.projectId,
          repoUrl,
          effectiveRepoUrl: effectiveGitRepoUrl(repoUrl),
          defaultBranch: options.inherited ? "maintenance/v1" : "main",
          gitProvider,
          readOnly: false,
          verifiedOwner: {
            provider: gitProvider,
            forgeOrigin: new URL(effectiveGitRepoUrl(repoUrl)).origin,
            repositoryId: "41",
          },
        },
      })
      .where(eq(agents.id, s.coordinator.id));
    const repo = { repoUrl, origin: new URL(repoUrl).origin, gitProvider, forgeRepoId: "41" };
    if (options.inherited) {
      await seed.db.insert(gitPushRequests).values({
        id: randomUUID(),
        projectId: s.projectId,
        taskId: s.taskId,
        runtimeId,
        coordinatorAgentId: s.coordinator.id,
        repoUrl,
        gitProvider,
        forgeRepoId: "41",
        defaultBranch: "main",
        branch: "b1",
        origin: "manual",
        state: "succeeded",
        headSha: "a".repeat(40),
        timeoutSeconds: 60,
        deadlineAt: new Date(),
        completedAt: new Date(),
      });
    }
    const remote = options.convert
      ? await convertCheckout(
          owner,
          s.taskId,
          runtimeId,
          {
            ...repositoryCoordinates(convertedLab ? LOGICAL_GITLAB : REPO),
            forgeRepoId: options.pinUrl ? "42" : "41",
            defaultBranch: "main",
          },
          options.missingBase || options.inherited ? null : "maintenance/v1",
        )
      : await seed.db.transaction((tx) =>
          insertProjectRemote(tx, { ...owner, ...repo, state: "attached", defaultBranch: "main" }),
        );
    if (!options.convert)
      await seed.db
        .update(tasks)
        .set({
          runtimeId,
          remoteId: remote.id,
          baseBranch: "main",
          deliveryCode: "required",
          dirty: true,
        })
        .where(eq(tasks.id, s.taskId));
    const key = await sealTestSecret(
      seed.db,
      s.accountId,
      "synthetic-ssh-key",
      sshKeyBinding(convertedLab ? REPO : repoUrl),
    );
    return { ...s, runtimeId, authority, instanceId, remote, key };
  }

  async function convertCheckout(
    owner: { accountId: string; projectId: string },
    taskId: string,
    runtimeId: string,
    root: NonNullable<Parameters<typeof convertPins>[3]>,
    baseBranch: string | null,
  ) {
    await seed.db
      .update(tasks)
      .set({ runtimeId, baseBranch, deliveryCode: "required", dirty: true })
      .where(eq(tasks.id, taskId));
    await seed.db.transaction(async (tx) => {
      await tx.insert(projectGitRemotes).values({
        ...owner,
        id: legacyOriginId(owner),
        name: "origin",
        state: "attached",
        isDefault: true,
        ...root,
      });
      await convertPins(tx, owner.accountId, owner.projectId, root);
    });
    const remote = await originalWebhookRemote(seed.db, owner);
    if (!remote) throw new Error("Missing converted repository");
    return remote;
  }

  type SshFixture = Awaited<ReturnType<typeof sshFixture>>;

  async function admit(f: SshFixture) {
    const result = await startCoordinatorPush(seed.db, { taskId: f.taskId, origin: "ssh" });
    if (!result.started) throw new Error(`SSH admission refused: ${result.reason}`);
    return result;
  }

  function drive(f: SshFixture, pushId: string) {
    return driveGitPush(seed.db, pushId, {
      credential: { kind: "ssh", privateKey: f.key.envelope },
    });
  }

  function signal(f: SshFixture, signal: RuntimeSignal, signalId = randomUUID()) {
    return handleRuntimeSignal(
      runtimeSignalSchema.parse(signal),
      testSignalContext({
        runtimeId: f.runtimeId,
        connectionId: f.authority.connectionId,
        sessionAuthority: f.authority,
        signalId,
      }),
    );
  }

  function startPermission(f: SshFixture, pushId: string) {
    const permissionId = crypto.randomUUID();
    const signalId = randomUUID();
    return {
      permissionId,
      send: () =>
        signal(f, { type: "GitPushSshPermissionRequested", pushId, permissionId }, signalId),
    };
  }

  function physicalPermissions() {
    return sent.filter((command) => command.type === "SetGitPushSshPermission");
  }

  function expectNoAllow() {
    expect(physicalPermissions().filter((command) => command.allowed)).toEqual([]);
  }

  async function createObserver(f: SshFixture, granted: boolean) {
    const { integrationId } = await createGitPat(seed.db, {
      accountId: f.accountId,
      actorUserId: f.userId,
      gitProvider: f.remote.gitProvider,
      repoUrls: [f.remote.gitProvider === "github" ? REPO : PINNED_GITLAB],
      token: await sealTestSecret(seed.db, f.accountId, TOKEN, gitTokenBinding(f.remote.origin)),
      access: { mode: "selected_projects", projectIds: granted ? [f.projectId] : [] },
    });
    return { accountId: f.accountId, actorUserId: f.userId, integrationId };
  }

  async function readObserver(id: string) {
    const [row] = await seed.db
      .select()
      .from(accountIntegrations)
      .where(eq(accountIntegrations.id, id));
    if (!row) throw new Error("Missing observer integration");
    return row;
  }

  async function expectConflict(f: SshFixture) {
    const [row] = await env.readCommitted<{
      forge_repo_id: string;
      repository_conflict_revision: string | null;
    }>(
      "SELECT forge_repo_id, repository_conflict_revision FROM project_git_remotes WHERE id = $1",
      [f.remote.id],
    );
    expect(row?.forge_repo_id).toBe("41");
    expect(row?.repository_conflict_revision).toMatch(/^[a-f0-9-]{36}$/);
  }

  async function expectNoSecondPush(
    f: SshFixture,
    prior?: { pushId: string; effectId: string },
    reason:
      | "code_target_repository_mismatch"
      | "code_target_push_blocked" = "code_target_repository_mismatch",
  ) {
    const fresh = await env.session("fresh admission reader");
    expect(await startCoordinatorPush(fresh.db, { taskId: f.taskId, origin: "ssh" })).toMatchObject(
      { started: false, reason },
    );
    const [pushes, effects, published] = await Promise.all([
      fresh.db
        .select({ id: gitPushRequests.id })
        .from(gitPushRequests)
        .where(eq(gitPushRequests.taskId, f.taskId)),
      fresh.db
        .select({ id: taskEffects.id })
        .from(taskEffects)
        .where(and(eq(taskEffects.taskId, f.taskId), eq(taskEffects.effectKind, "git_push"))),
      fresh.db.select().from(artifacts).where(eq(artifacts.taskId, f.taskId)),
    ]);
    expect(pushes).toEqual(prior ? [{ id: prior.pushId }] : []);
    expect(effects).toEqual(prior ? [{ id: prior.effectId }] : []);
    expect(published).toEqual([]);
    expect(sent.filter((command) => command.type === "GitPushSsh")).toHaveLength(prior ? 1 : 0);
  }

  it.each([
    { ownership: "current", failure: "permission refused" },
    { ownership: "current", failure: "remote head moved" },
    { ownership: "stale checkout", failure: "remote head moved" },
    { ownership: "changed lease", failure: "remote head moved" },
  ] as const)(
    "settles $failure during held replacement for $ownership and retains the veto after observer removal",
    async ({ ownership, failure }) => {
      const f = await sshFixture();
      const branchMoved = failure === "remote head moved";
      const initialHeadSha = "a".repeat(40);
      const newerHeadSha = "c".repeat(40);
      if (branchMoved) await installTestCodeTarget(seed.db, f.taskId, { initialHeadSha });
      const observer = await createObserver(f, true);
      const original = await readObserver(observer.integrationId);
      const push = await admit(f);
      expect(await drive(f, push.pushId)).toMatchObject({
        state: "running",
        sendAttempts: 1,
        command: null,
      });
      if (branchMoved)
        expect(sent).toEqual([
          expect.objectContaining({ type: "GitPushSsh", expectedRemoteHeadSha: initialHeadSha }),
        ]);
      const readTask = async () => {
        const [task] = await env.readCommitted<{
          dirty: boolean;
          code_target_push_refused_at: Date | null;
          code_target_remote_head_sha: string | null;
        }>(
          "SELECT dirty, code_target_push_refused_at, code_target_remote_head_sha FROM tasks WHERE id = $1",
          [f.taskId],
        );
        return task;
      };
      expect(await readTask()).toMatchObject({
        dirty: false,
        code_target_push_refused_at: null,
        code_target_remote_head_sha: branchMoved ? initialHeadSha : null,
      });
      await signal(f, {
        type: "PrePushHookStarted",
        pushId: push.pushId,
        branch: "b1",
        timeoutSecs: 60,
      });

      // The lease probe after the hook can refuse before requesting write permission.
      const hook = makeGate();
      const challenge = branchMoved ? null : startPermission(f, push.pushId);
      const finishHook = (async () => {
        hook.arrive();
        await hook.released;
        return challenge?.send();
      })();
      try {
        await hook.reached;
        patReplacement = true;
        await expect(refreshGitPat(writer.db, { ...observer, ...original })).rejects.toMatchObject({
          message: "repository_identity_mismatch",
        });
        await expectConflict(f);
        const refreshed = await readObserver(observer.integrationId);
        expect(refreshed.coverage).toEqual(original.coverage);
        expect(
          await seed.db
            .select({ projectId: accountIntegrationProjects.projectId })
            .from(accountIntegrationProjects)
            .where(eq(accountIntegrationProjects.accountIntegrationId, observer.integrationId)),
        ).toEqual([{ projectId: f.projectId }]);
        hook.release();
        const reply = await finishHook;
        if (challenge) {
          expect(reply).toMatchObject({ ack: "completed" });
          expect(physicalPermissions()).toEqual([
            {
              type: "SetGitPushSshPermission",
              pushId: push.pushId,
              permissionId: challenge.permissionId,
              allowed: false,
            },
          ]);
        } else {
          expect(physicalPermissions()).toEqual([]);
        }
        if (ownership === "stale checkout")
          await writer.db
            .update(agents)
            .set({ turnIncarnationId: crypto.randomUUID() })
            .where(eq(agents.id, f.coordinator.id));
        if (ownership === "changed lease")
          await writer.db
            .update(tasks)
            .set({ codeTargetRemoteHeadSha: newerHeadSha })
            .where(eq(tasks.id, f.taskId));
        const report: RuntimeSignal = {
          type: "GitPushFinished",
          pushId: push.pushId,
          branch: "b1",
          error: branchMoved
            ? "ExpectedRemoteRefMoved: external head"
            : "SSH push permission refused",
          errorClass: branchMoved ? "remote_head_moved" : "permanent",
        };
        const reportId = randomUUID();
        expect(await signal(f, report, reportId)).toMatchObject({ ack: "completed" });
        const [settled] = await env.readCommitted<{
          state: string;
          head_sha: string | null;
          error_class: string;
        }>("SELECT state, head_sha, error_class FROM git_push_requests WHERE id = $1", [
          push.pushId,
        ]);
        expect(settled).toMatchObject({
          state: "failed",
          head_sha: null,
          error_class: report.errorClass,
        });
        const refused = branchMoved && ownership === "current";
        const settledTask = await readTask();
        expect(settledTask).toMatchObject({
          dirty: ownership === "current",
          code_target_remote_head_sha:
            ownership === "changed lease" ? newerHeadSha : branchMoved ? initialHeadSha : null,
        });
        if (refused) expect(settledTask?.code_target_push_refused_at).toBeInstanceOf(Date);
        else expect(settledTask?.code_target_push_refused_at).toBeNull();
        if (branchMoved) {
          const readNotices = () =>
            seed.db
              .select({ id: events.id, payload: events.payload })
              .from(events)
              .where(
                and(
                  eq(events.taskId, f.taskId),
                  sql`${events.payload}->>'type' = 'SystemInput'`,
                  sql`${events.payload}->>'text' = ${REMOTE_HEAD_MOVED_NOTICE}`,
                ),
              );
          const notices = await readNotices();
          expect(notices).toHaveLength(refused ? 1 : 0);
          if (refused)
            expect(notices[0]?.payload).toMatchObject({
              type: "SystemInput",
              kind: "git_push_request",
            });
          await signal(f, report, reportId);
          await signal(f, report); // The same terminal result may arrive in a new receipt.
          expect(await readTask()).toEqual(settledTask);
          expect(await readNotices()).toEqual(notices);
          if (!refused)
            expect(
              await seed.db
                .select({ id: pendingAgentInputs.id })
                .from(pendingAgentInputs)
                .where(
                  eq(
                    pendingAgentInputs.notificationId,
                    `git-push-remote-head-moved:${push.pushId}`,
                  ),
                ),
            ).toEqual([]);
        }

        await removeGitPat(writer.db, { ...refreshed, ...observer });
        expect(
          await seed.db
            .select()
            .from(accountIntegrations)
            .where(eq(accountIntegrations.id, observer.integrationId)),
        ).toEqual([]);
        await expectConflict(f);
        resetRuntimeConnectionsForTests();
        await connectTestRuntime(seed.db, f.runtimeId, {
          session: registerStubRuntimeSocket(f.runtimeId),
        });
        await expectNoSecondPush(
          f,
          push,
          refused ? "code_target_push_blocked" : "code_target_repository_mismatch",
        );
      } finally {
        hook.release();
        await Promise.allSettled([finishHook]);
      }
    },
  );

  it("permits a no-grant request while start ACK is in flight, without replaying the permission", async () => {
    const f = await sshFixture();
    const push = await admit(f);
    const ack = makeGate();
    atStartAck = async () => {
      ack.arrive();
      await ack.released;
    };
    const driving = drive(f, push.pushId);
    try {
      await awaitGateBeforeSettle(ack, driving, "SSH start ACK");
      const [current] = await env.readCommitted<{
        state: string;
        dispatch_instance_id: string | null;
      }>("SELECT state, dispatch_instance_id FROM git_push_requests WHERE id = $1", [push.pushId]);
      expect(current).toMatchObject({ state: "dispatching", dispatch_instance_id: f.instanceId });
      const challenge = startPermission(f, push.pushId);
      await challenge.send();
      await challenge.send();
      expect(physicalPermissions()).toEqual([
        {
          type: "SetGitPushSshPermission",
          pushId: push.pushId,
          permissionId: challenge.permissionId,
          allowed: true,
        },
      ]);
      expect(vi.mocked(sendRuntimeCommand).mock.calls.map(([, command]) => command.type)).toEqual([
        "GitPushSsh",
        "SetGitPushSshPermission",
      ]);
      ack.release();
      expect(await driving).toMatchObject({ state: "running" });
    } finally {
      ack.release();
      await Promise.allSettled([driving]);
    }
  });
  async function seedRule(f: SshFixture, existing: "false" | "absent") {
    if (existing === "false")
      await seed.db.insert(projectBranchRules).values({
        projectId: f.projectId,
        remoteId: f.remote.id,
        repoUrl: sql`(select repo_url from project_git_remotes where id=${f.remote.id})`,
        gitProvider: sql`(select git_provider from project_git_remotes where id=${f.remote.id})`,
        branch: "main",
        requiresSignedCommits: false,
        checkedAt: new Date(),
      });
  }

  function publishRule(f: SshFixture) {
    const { accountId, projectId } = f;
    return observeSelectedSigningRule(
      writer.db,
      { accountId, projectId, remoteId: f.remote.id },
      "main",
    );
  }

  async function readRule(f: SshFixture) {
    const [rule] = await env.readCommitted<{ requires_signed_commits: boolean }>(
      `SELECT requires_signed_commits FROM project_branch_rules r join project_git_remotes g on g.id=r.remote_id
       WHERE r.project_id = $1 AND remote_id = $2 AND g.forge_repo_id = '41' AND branch = 'main'`,
      [f.projectId, f.remote.id],
    );
    return rule?.requires_signed_commits;
  }

  function permissionArgs(f: SshFixture, pushId: string) {
    return {
      runtimeId: f.runtimeId,
      connectionId: f.authority.connectionId,
      activeConnectionSeq: f.authority.activeConnectionSeq,
      pushId,
      permissionId: crypto.randomUUID(),
    };
  }

  async function physicalBoundary(args: SendArgs, db: AppDb, relay: boolean) {
    const [, command, , authority, , before, fence] = args;
    if (
      command.type !== "SetGitPushSshPermission" &&
      command.type !== "GitPushSsh" &&
      command.type !== "GitPush" &&
      command.type !== "RenewGitPushCredential"
    )
      throw new Error("Missing push dispatch command");
    const write = () => {
      if (command.type === "RenewGitPushCredential")
        throw new Error("stale renewal reached socket");
      sent.push(command);
    };
    if (!relay) return runSendBoundary(args, write);
    if (!authority || !fence?.policy) throw new Error("Missing serializable SSH dispatch");
    const policy = structuredClone(fence.policy);
    validateDispatchPolicy(policy);
    await before?.();
    await executeDispatchPolicy({ db, authority }, policy, write);
  }

  function settleWithoutLockWait<T>(session: PostgresSession, operation: Promise<T>) {
    return Promise.race([
      operation,
      env.waitUntilBlocked(session, { operation }).then((pids) => {
        throw new Error(
          `Expected NOWAIT; operation waited for PostgreSQL sessions ${pids.join(", ")}`,
        );
      }),
    ]);
  }

  it("a linked creator's push uses the project credential without an access check", async () => {
    const f = await pinnedFixture();
    const { seedTestUserCredentialFence } = await import("../helpers/secrets");
    await seedTestUserCredentialFence(writer.db, f.userId);
    await writer.query("UPDATE credential_accounts SET forge_login='writer' WHERE id='link'");
    const start = await startCoordinatorPush(seed.db, { taskId: f.taskId, origin: "auto" });
    if (!start.started) throw new Error(start.reason);
    expect(
      await driveGitPush(seed.db, start.pushId, { credential: { kind: "token" } }),
    ).toMatchObject({
      state: "running",
      sendAttempts: 1,
      credentialPrincipal: "pat",
      credentialUserFence: null,
    });
    expect(sent).toMatchObject([{ type: "GitPush", pushId: start.pushId }]);
    expect(
      vi
        .mocked(sendRuntimeCommand)
        .mock.calls.filter(
          ([, cmd]) => cmd.type === "ProviderOp" && cmd.op.type === "checkUserPushAccess",
        ),
    ).toEqual([]);
  });

  it("pinned token keeps the winning driver's refund through concurrent observation", async () => {
    const { UnsentDispatchContentionError } =
      await import("@/server/db/unsent-dispatch-contention");
    const f = await pinnedFixture();
    const start = await startCoordinatorPush(seed.db, { taskId: f.taskId, origin: "auto" });
    if (!start.started) throw new Error(start.reason);
    const gate = makeGate();
    atStartBoundary = async () => {
      gate.arrive();
      await gate.released;
      throw new UnsentDispatchContentionError("dispatch", "55P03");
    };
    const run = driveGitPush(seed.db, start.pushId, { credential: { kind: "token" } });
    try {
      await awaitGateBeforeSettle(gate, run, "pinned count");
      expect(
        await driveGitPush(writer.db, start.pushId, { credential: { kind: "token" } }),
      ).toMatchObject({ state: "dispatching", sendAttempts: 1 });
    } finally {
      gate.release();
    }
    await expect(run).rejects.toBeInstanceOf(UnsentDispatchContentionError);
    expect(await loadGitPushRequest(seed.db, start.pushId)).toMatchObject({
      state: "dispatching",
      sendAttempts: 0,
    });
    atStartBoundary = undefined;
    await savePinnedDefault(f);
    expect(
      await driveGitPush(seed.db, start.pushId, { credential: { kind: "token" } }),
    ).toMatchObject({ state: "running", sendAttempts: 1 });
    expect(sent).toHaveLength(1);
  });

  async function replaceSession(f: SshFixture) {
    f.authority = registerStubRuntimeSocket(f.runtimeId, [
      "repository-bound-reads-v1",
      "pinned_push_v1",
    ]);
    await connectTestRuntime(writer.db, f.runtimeId, { session: f.authority });
  }

  const sessionLossModes = ["local", "relay draining", "foreign session", "lost ACK"];

  it.each(sessionLossModes)(
    "pinned token counts only the automatic send after session loss (%s)",
    async (mode) => {
      const f = await pinnedFixture();
      const { pushCoordinatorIfDirty } = await import("@/server/engine/push");
      const { runEffectSweep } = await import("@/server/task-state/effects/dispatcher");
      const { effectRetryClock } = await import("../helpers/effect-retry-clock");
      const { socketOwnerTestReplicas } = await import("../helpers/replica");
      const {
        sendCommandWithAckLocal,
        CommandAckLostError,
        markRuntimeDraining,
        isRuntimeSocketDraining,
        stubRuntimeSocketForTests,
      } = await import("@/server/runtime/connection");
      const withdraw = mode.endsWith("draining");
      const socket = stubRuntimeSocketForTests(f.runtimeId);
      if (!socket) throw new Error("Missing selected socket");
      const writes = vi.spyOn(socket, "send");
      const beforeWrite = () => {
        if (mode.endsWith("draining")) markRuntimeDraining(f.runtimeId, f.authority.connectionId);
      };
      const pair = mode.startsWith("relay")
        ? await socketOwnerTestReplicas(request.db, f.runtimeId, beforeWrite)
        : undefined;
      try {
        if (pair)
          await vi.waitFor(() => {
            expect(pair.caller.remote(f.runtimeId)?.connectionId).toBe(f.authority.connectionId);
          });
        atStartBoundary = async (args) => {
          const [runtimeId, command, , authority, commandId, , dispatchFence] = args;
          if (!commandId || command.type !== "GitPush") throw new Error("Missing start");
          expect(
            await driveGitPush(writer.db, commandId, { credential: { kind: "token" } }),
          ).toMatchObject({ state: "dispatching", sendAttempts: 1 });
          if (mode === "foreign session") {
            if (!authority) throw new Error("Missing session authority");
            // Durable takeover while the old socket is still installed locally.
            await writer.db
              .update(runtimes)
              .set({
                activeConnectionId: randomUUID(),
                activeConnectionSeq: authority.activeConnectionSeq + 1,
              })
              .where(eq(runtimes.id, runtimeId));
            const held = authority.assertHeld.bind(authority);
            vi.spyOn(authority, "assertHeld").mockImplementation(async (...input) => {
              try {
                await held(...input);
              } catch (error) {
                if (error instanceof Error) Object.setPrototypeOf(error, Error.prototype);
                throw error;
              }
              throw new Error("Superseded authority admitted the old session");
            });
            await physicalBoundary(args, request.db, false);
            return;
          }
          if (mode.endsWith("lost ACK")) {
            await physicalBoundary(args, request.db, false);
            await replaceSession(f);
            const lostAck = new CommandAckLostError({
              runtimeId,
              commandId,
              commandType: "GitPush",
              dispatchedAt: new Date(),
              message: "Socket replaced",
            });

            throw lostAck;
          }
          const message = {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "command",
            commandId,
            command,
          } as const;
          if (pair) {
            // Keep the advertised socket while another replica wins the durable session.
            if (!withdraw)
              await writer.db
                .update(runtimes)
                .set({
                  activeConnectionId: randomUUID(),
                  activeConnectionSeq: f.authority.activeConnectionSeq + 1,
                })
                .where(eq(runtimes.id, runtimeId));
            const router = pair.caller;
            await router.send({
              runtimeId,
              message,
              authority,
              dispatchFence,
              timeoutMs: 10000,
              requiredCapabilities: ["pinned_push_v1"],
            });
          } else if (withdraw && dispatchFence) {
            await sendCommandWithAckLocal(
              runtimeId,
              message,
              10000,
              [],
              authority,
              undefined,
              (send) =>
                dispatchFence(() => {
                  beforeWrite();
                  send();
                }),
            );
          } else {
            await replaceSession(f);
            await physicalBoundary(args, request.db, false);
          }
        };
        expect(await pushCoordinatorIfDirty(seed.db, f.taskId)).toEqual({ started: true });
        const [row] = await seed.db
          .select()
          .from(gitPushRequests)
          .where(eq(gitPushRequests.taskId, f.taskId));
        if (!row?.ownerEffectId) throw new Error("Missing owner");
        const lost = mode.endsWith("lost ACK");
        expect(row).toMatchObject({
          state: lost ? "awaiting_result" : "dispatching",
          sendAttempts: lost ? 1 : 0,
        });
        expect(sent).toHaveLength(lost ? 1 : 0);
        if (pair) expect(pair.admitted).toHaveLength(0);
        expect(writes).not.toHaveBeenCalled();

        if (mode.endsWith("draining")) expect(isRuntimeSocketDraining(socket)).toBe(true);
        const captureRetry = withdraw || mode === "foreign session";
        if (captureRetry || pair) await replaceSession(f);
        const capture = captureRetry ? await capturePushWithoutAck(f.runtimeId) : undefined;
        atStartBoundary = capture
          ? async (args) => {
              await capture.send(...args);
            }
          : undefined;
        const effectIds = [row.ownerEffectId];
        await runEffectSweep(seed.db, {
          effectIds,
          kinds: ["git_push"],
          limit: 1,
          now: await effectRetryClock(seed.db, { effectIds }),
        });
        expect(await loadGitPushRequest(seed.db, row.id)).toMatchObject({
          state: lost || captureRetry ? "awaiting_result" : "running",
          sendAttempts: 1,
          command: row.command,
        });
        if (capture) {
          expect(capture.frames).toHaveLength(1);
          expectFrozenPush(capture.frames[0], row);
        } else {
          expect(sent).toMatchObject([{ type: "GitPush", pushId: row.id }]);
          const calls = vi
            .mocked(sendRuntimeCommand)
            .mock.calls.filter(([, cmd]) => cmd.type === "GitPush");
          expect(calls).toHaveLength(lost ? 1 : 2);
          const last = calls.at(-1);
          if (!last) throw new Error("Missing automatic send");
          expectFrozenPush(wireEnvelopeOf(last), row);
        }
      } finally {
        await pair?.close();
      }
    },
  );

  it("a frozen linked GitLab push keeps its probe and retries after an unlink refuses its renewal", async () => {
    const f = await pinnedFixture(true);
    const { credentialAccounts } = await import("@/server/db/schema");
    const { freezeLinkedPush, seedTestUserCredentialFence } = await import("../helpers/secrets");
    await seedTestUserCredentialFence(writer.db, f.userId);
    await writer.db
      .update(credentialAccounts)
      .set({ providerId: "gitlab", forgeLogin: "writer" })
      .where(eq(credentialAccounts.id, "link"));
    const start = await startCoordinatorPush(seed.db, { taskId: f.taskId, origin: "auto" });
    if (!start.started) throw new Error(start.reason);
    await freezeLinkedPush(seed.db, start.pushId);
    const row = await driveGitPush(seed.db, start.pushId, { credential: { kind: "token" } });
    expect(row).toMatchObject({
      state: "running",
      credentialPrincipal: "user:link",
      command: {
        repoUrl: PINNED_GITLAB,
        authScheme: "gitlab_oauth",
        probeCredential: { authScheme: "gitlab_private_token" },
      },
    });
    const input = { pushId: start.pushId, runtimeId: f.runtimeId, renewalId: randomUUID() };
    expect(await seed.db.transaction((tx) => prepareGitPushCredentialRenewal(tx, input))).toBe(
      true,
    );
    await writer.db.delete(credentialAccounts).where(eq(credentialAccounts.id, "link"));
    await sendGitPushCredentialRenewal(seed.db, input);
    const reply = vi.mocked(sendRuntimeCommand).mock.calls.at(-1)?.[1];
    expect(reply?.type).toBe("RefuseGitPushCredentialRenewal");
    await signal(f, {
      type: "GitPushFinished",
      branch: "b1",
      pushId: start.pushId,
      error: "git command failed: git credential renewal refused",
      errorClass: "transient",
    });
    expect(await loadGitPushRequest(writer.db, start.pushId)).toMatchObject({
      state: "failed",
      errorClass: "transient",
    });
    await runOwnerEffects(seed.db, [start.effectId]);
    expect(
      await writer.db.select().from(taskEffects).where(eq(taskEffects.id, start.effectId)),
    ).toMatchObject([{ state: "pending", payload: { autoRetry: 1, retryOf: start.pushId } }]);
    expect(sent).toHaveLength(1);
  });

  async function pinnedFixture(gitlab = false) {
    const f = await sshFixture(gitlab ? { pinUrl: PINNED_GITLAB, gitProvider: "gitlab" } : {});
    const observer = await createObserver(f, true);
    await seed.db.transaction(async (tx) => {
      const owner = { accountId: f.accountId, projectId: f.projectId };
      const a = await insertProjectRemote(tx, {
        ...owner,
        name: "other",
        repoUrl: OTHER_REPO,
        origin: ORIGIN,
        gitProvider: "github",
        forgeRepoId: "42",
        state: "attached",
        defaultBranch: "main",
      });
      await setDefaultProjectRemote(tx, { ...owner, id: a.id });
    });
    return { ...f, observer };
  }

  async function savePinnedDefault(f: SshFixture) {
    const api = settingsCaller(writer.db, f.userId);
    const target = { accountId: f.accountId, projectId: f.projectId };
    const { version } = await api.get(target);
    await api.updateBranch({
      ...target,
      version,
      remoteId: f.remote.id,
      defaultBranch: "stable/v2",
    });
    expect(await readProjectRemote(writer.db, { ...target, id: f.remote.id })).toMatchObject({
      defaultBranch: "stable/v2",
      forgeRepoId: "41",
    });
    expect(
      await writer.db
        .select({ base: tasks.baseBranch, remote: tasks.remoteId })
        .from(tasks)
        .where(eq(tasks.id, f.taskId)),
    ).toEqual([{ base: "main", remote: f.remote.id }]);
  }

  it("pinned token driver keeps B through count, concurrent observer and landing (relay true)", async () => {
    const f = await pinnedFixture(true);
    const push = await startCoordinatorPush(seed.db, {
      taskId: f.taskId,
      origin: "manual",
      actorUserId: f.userId,
    });
    if (!push.started) throw new Error(push.reason);
    const gate = makeGate();
    atStartBoundary = async (args) => {
      gate.arrive();
      await gate.released;
      await physicalBoundary(args, request.db, true);
    };
    const run = driveGitPush(seed.db, push.pushId, { credential: { kind: "token" } });
    try {
      await awaitGateBeforeSettle(gate, run, "pinned count");
      expect(
        await driveGitPush(writer.db, push.pushId, { credential: { kind: "token" } }),
      ).toMatchObject({ state: "dispatching", sendAttempts: 1 });
    } finally {
      gate.release();
    }
    expect(await run).toMatchObject({
      state: "running",
      forgeRepoId: "41",
      repoUrl: f.remote.repoUrl,
    });
    expect(sent).toMatchObject([
      { type: "GitPush", repoUrl: f.remote.repoUrl, branch: "b1", pinned: { taskId: f.taskId } },
    ]);
    const headSha = "a".repeat(40);
    await signal(f, { type: "GitPushFinished", branch: "b1", pushId: push.pushId, headSha });
    const landed = await loadGitPushRequest(seed.db, push.pushId);
    if (!landed) throw new Error("Missing landing");
    expect(landed).toMatchObject({ state: "succeeded", headSha });
    await applyGitPushOutcome(seed.db, landed);
    expect(
      await env.readCommitted(
        "SELECT ref_data FROM artifacts WHERE task_id=$1 AND type='branch-pushed'",
        [f.taskId],
      ),
    ).toMatchObject([
      { ref_data: { branch: "b1", sha: headSha, repository: { forgeRepoId: "41" } } },
    ]);
    expect(sent).toHaveLength(1);
  });

  const policyRaces = [
    { existing: "false", relay: false },
    { existing: "absent", relay: true },
  ] as const;

  it.each(policyRaces)(
    "rechecks signed policy when $existing becomes true before the physical reply (relay=$relay)",
    async ({ existing, relay }) => {
      const f = await sshFixture();
      await createObserver(f, true);
      await seedRule(f, existing);
      const push = await admit(f);
      expect(await drive(f, push.pushId)).toMatchObject({ state: "running" });

      const dispatch = makeGate();
      atPermissionBoundary = async (args) => {
        expect(args[1]).toMatchObject({ type: "SetGitPushSshPermission", allowed: true });
        dispatch.arrive();
        await dispatch.released;
        await physicalBoundary(args, request.db, relay);
      };
      const allowing = startPermission(f, push.pushId).send();
      try {
        await awaitGateBeforeSettle(dispatch, allowing, "signed-policy race before socket fence");
        await expect(publishRule(f)).resolves.toBe(true);
        expect(await readRule(f)).toBe(true);
        dispatch.release();
        await allowing;
        expectNoAllow();
      } finally {
        dispatch.release();
        await Promise.allSettled([allowing]);
      }
    },
  );

  it("orders policy publication after the allow and settles a landed push (initial absent, relay=true, changed lease)", async () => {
    const f = await sshFixture();
    const initialHeadSha = "a".repeat(40);
    const landedHeadSha = "b".repeat(40);
    const newerHeadSha = "c".repeat(40);
    await installTestCodeTarget(seed.db, f.taskId, { initialHeadSha });
    await createObserver(f, true);
    await seedRule(f, "absent");
    const push = await admit(f);
    expect(await drive(f, push.pushId)).toMatchObject({ state: "running" });
    expect(sent).toEqual([
      expect.objectContaining({
        type: "GitPushSsh",
        pushId: push.pushId,
        expectedRemoteHeadSha: initialHeadSha,
      }),
    ]);
    const args = permissionArgs(f, push.pushId);
    const replyGate = gateBeforeCommit(request);
    atPermissionBoundary = (boundary) => physicalBoundary(boundary, replyGate.db, true);

    let allow: Promise<void> | undefined;
    let refresh: ReturnType<typeof publishRule> | undefined;
    try {
      allow = sendGitPushSshPermission(request.db, args);
      await Promise.race([
        replyGate.entered,
        allow.then(() => {
          throw new Error("Permission returned before the socket transaction gate");
        }),
      ]);
      expect(physicalPermissions()).toEqual([
        {
          type: "SetGitPushSshPermission",
          pushId: push.pushId,
          permissionId: args.permissionId,
          allowed: true,
        },
      ]);

      // The branch has no rule row yet, and its reservation still waits for the send.
      refresh = publishRule(f);
      expect(await env.waitUntilBlocked(writer, { operation: refresh })).toContain(request.pid);
      expect(await readRule(f)).toBe(undefined);
      replyGate.release();
      await allow;
      expect(await refresh).toBe(true);
      expect(await readRule(f)).toBe(true);

      const readLease = async () => {
        const [task] = await env.readCommitted<{ code_target_remote_head_sha: string | null }>(
          "SELECT code_target_remote_head_sha FROM tasks WHERE id = $1",
          [f.taskId],
        );
        return task?.code_target_remote_head_sha;
      };
      expect(await readLease()).toBe(initialHeadSha);

      await writer.db
        .update(tasks)
        .set({ codeTargetRemoteHeadSha: newerHeadSha })
        .where(eq(tasks.id, f.taskId));

      expect(
        await signal(f, {
          type: "GitPushFinished",
          pushId: push.pushId,
          branch: "b1",
          headSha: landedHeadSha,
        }),
      ).toMatchObject({ ack: "completed" });
      const [settled] = await env.readCommitted<{ state: string; head_sha: string | null }>(
        "SELECT state, head_sha FROM git_push_requests WHERE id = $1",
        [push.pushId],
      );
      expect(settled).toMatchObject({ state: "succeeded", head_sha: landedHeadSha });
      expect(await readLease()).toBe(newerHeadSha);
    } finally {
      replyGate.release();
      await Promise.allSettled([allow, refresh]);
    }
  });

  it("refuses physical start when an affirmative rule is published after SSH admission", async () => {
    const f = await sshFixture();
    await createObserver(f, true);
    const push = await admit(f);
    const dispatch = makeGate();
    atStartBoundary = async (args) => {
      dispatch.arrive();
      await dispatch.released;
      await physicalBoundary(args, seed.db, false);
    };
    const driving = drive(f, push.pushId);
    try {
      await awaitGateBeforeSettle(dispatch, driving, "SSH start before socket fence");
      await expect(publishRule(f)).resolves.toBe(true);
      expect(await readRule(f)).toBe(true);
      dispatch.release();
      expect(await driving).toMatchObject({ state: "failed" });
      expect(sent).toEqual([]);
    } finally {
      dispatch.release();
      await Promise.allSettled([driving]);
    }
  });

  it("settles a certified-unsent SSH start under publisher contention for a current checkout", async () => {
    const f = await sshFixture();
    await seedRule(f, "false");
    const push = await admit(f);
    const held = makeGate();
    // The row lock of a rule reservation and of its settlement. Hold only that
    // lock so contention cannot come from credential or runtime rows.
    const holding = writer.db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT 1 FROM project_branch_rules WHERE remote_id = ${f.remote.id} FOR NO KEY UPDATE`,
      );
      held.arrive();
      await held.released;
    });
    let driving: ReturnType<typeof drive> | undefined;
    let effects: ReturnType<typeof runOwnerEffects> | undefined;
    try {
      await awaitGateBeforeSettle(held, holding, "publisher's rule row");
      atStartBoundary = async (args) => {
        try {
          await physicalBoundary(args, seed.db, false);
        } catch (error) {
          throw error;
        }
      };
      driving = drive(f, push.pushId);
      expect(await settleWithoutLockWait(seed, driving)).toMatchObject({
        state: "failed",
        headSha: null,
        errorClass: "transient",
      });
      expect(sent).toEqual([]);
      // The inline SSH caller runs the terminal owner's effects before returning.
      effects = runOwnerEffects(seed.db, [push.effectId]);
      await settleWithoutLockWait(seed, effects);
      const [requestRow] = await env.readCommitted<{ state: string }>(
        "SELECT state FROM git_push_requests WHERE id = $1",
        [push.pushId],
      );
      expect(requestRow?.state).toBe("failed");
      const [task] = await env.readCommitted<{ dirty: boolean }>(
        "SELECT dirty FROM tasks WHERE id = $1",
        [f.taskId],
      );
      expect(task?.dirty).toBe(true);

      held.release();
      await holding;
      atStartBoundary = undefined;
      const fresh = await admit(f);
      expect(fresh.pushId).not.toBe(push.pushId);
      expect(await drive(f, fresh.pushId)).toMatchObject({ state: "running" });
      expect(sent).toEqual([expect.objectContaining({ type: "GitPushSsh", pushId: fresh.pushId })]);
    } finally {
      held.release();
      await Promise.allSettled([holding, driving, effects]);
    }
  });

  it("holds the conflict writer's remote row through a physical permission reply", async () => {
    const f = await sshFixture();
    const observer = await createObserver(f, false);
    const original = await readObserver(observer.integrationId);
    const push = await admit(f);
    expect(await drive(f, push.pushId)).toMatchObject({ state: "running" });
    const args = permissionArgs(f, push.pushId);
    const replyGate = gateBeforeCommit(request);
    const providerAck = makeGate();
    atReplacementAck = async () => {
      providerAck.arrive();
      await providerAck.released;
    };
    patReplacement = true;
    const refresh = refreshGitPat(writer.db, { ...original, ...observer });
    let approval: Promise<void> | undefined;
    try {
      // The verification command has already sent. Only its DB settlement,
      // not a shared runtime-session fence, can block after releasing the ACK.
      await awaitGateBeforeSettle(providerAck, refresh, "PAT replacement ACK");
      const allow = (approval = sendGitPushSshPermission(replyGate.db, args));
      await Promise.race([
        replyGate.entered,
        allow.then(() => {
          throw new Error("Permission returned before the socket transaction gate");
        }),
      ]);
      expect(physicalPermissions()).toEqual([
        {
          type: "SetGitPushSshPermission",
          pushId: push.pushId,
          permissionId: args.permissionId,
          allowed: true,
        },
      ]);
      providerAck.release();
      expect(await env.waitUntilBlocked(writer, { operation: refresh })).toContain(request.pid);
      const [remote] = await env.readCommitted<{ repository_conflict_revision: string | null }>(
        "SELECT repository_conflict_revision FROM project_git_remotes WHERE id = $1",
        [f.remote.id],
      );
      expect(remote?.repository_conflict_revision).toBeNull();
      replyGate.release();
      await allow;
      await expect(refresh).rejects.toMatchObject({ message: "repository_identity_mismatch" });
      await expectConflict(f);
    } finally {
      replyGate.release();
      providerAck.release();
      await Promise.allSettled([approval, refresh]);
    }
  });
});

describePostgres("account Git PAT authority races", () => {
  const defaultHead = "b".repeat(40);
  const sha = defaultHead;
  const later = "c".repeat(40);
  const clock = new Date("2031-01-01");
  const inventory = (conclusion: "failure" | "success" | null = "success", name = "build") => ({
    status: "ok",
    items: [
      {
        kind: "run",
        id: "9",
        attempt: null,
        name,
        status: conclusion ? "completed" : "in_progress",
        conclusion,
      },
    ],
    settlements: [
      conclusion
        ? {
            kind: "completed",
            succeeded: conclusion === "success" ? [name] : [],
            failed: conclusion === "failure" ? [name] : [],
            cleared: [],
            failedJobs: [],
          }
        : { kind: "running", running: [name] },
    ],
    failedJobs: conclusion === "failure" ? [{ jobId: "9", checkName: name, name }] : [],
  });
  const pipeline = (
    pipelineId: number,
    jobId = pipelineId,
    conclusion: "success" | "failure" = "success",
    name = "build",
  ) => {
    const result = inventory(conclusion, name);
    return {
      ...result,
      mrPipelineId: String(pipelineId),
      items: result.items.map((item) => ({ ...item, kind: "pipeline", id: String(pipelineId) })),
      settlements: result.settlements.map((s) => ({
        ...s,
        progress: {
          pipelineId,
          jobs: [{ key: name, name, id: jobId, status: conclusion }],
        },
      })),
    };
  };
  const failedPipeline = (id: number) => {
    const sample = pipeline(id, id, "failure");
    return {
      ...sample,
      failedJobs: sample.failedJobs.map((job) => ({ ...job, jobId: String(id) })),
    };
  };
  const withPush = (mr: ReturnType<typeof pipeline>, push: ReturnType<typeof pipeline>) => ({
    ...mr,
    items: [...mr.items, ...push.items],
    settlements: [...mr.settlements, ...push.settlements],
  });
  const empty = { status: "ok", items: [], settlements: [], failedJobs: [] };
  const denied = {
    ok: false,
    error: { class: "forbidden", httpStatus: 403, message: "forbidden" },
  };
  const vanished = { ok: false, error: { class: "not_found", httpStatus: 404, message: "gone" } };
  it("pinned CI holds a green result through a live validation round", async () => {
    const f = await pinnedFixture();
    const a = await f.attempt();
    await f.run();
    await f.db.insert(validationRounds).values({
      id: randomUUID(),
      projectId: f.projectId,
      taskId: f.taskId,
      targetKind: "result",
      resultId: a.publication.resultId,
      attemptId: a.attemptId,
      status: "running",
    });
    expect(await a.ready()).toBe(false);
  });

  it("pinned CI releases committed green under a task lock (push only: true, new demand: true)", async () => {
    const f = await pinnedFixture("github", { pushOnly: true });
    const claim = await f.claim();
    const response = await f.job.run(claim);
    const green = await f.read();
    expect(green).toMatchObject({
      inventoryStatus: "passed",
      coveredDemandRevision: green.demandRevision,
      retryAttempts: 0,
      claimToken: claim.row.claimToken,
      dueAt: null,
    });
    if (!green.claimUntil) throw Error("missing green lease");
    expect(await f.demand()).toBe(true);
    const before = await f.read();

    expect(before.demandRevision).toBeGreaterThan(green.demandRevision);
    expect(before.dueAt).toBeInstanceOf(Date);

    await holder.query("begin");
    let failure;
    try {
      await holder.query("select id from tasks where id=$1 for update", [f.taskId]);
      failure = await f.job.complete(claim, response).catch(pgErrorInfo);
    } finally {
      await holder.query("rollback");
    }
    const released = await f.read();
    const pastLease = new Date(
      Math.max(green.claimUntil.getTime(), before.dueAt?.getTime() ?? 0) + 1,
    );
    const fresh = await f.job.claim(f.id, pastLease);
    expect(await f.read()).toMatchObject({
      inventoryStatus: "passed",
      retryAttempts: 0,
      retryLastError: null,
      retryNotBefore: null,
    });
    expect(failure).toBeUndefined();
    expect(released).toEqual({ ...before, claimToken: null, claimUntil: null });
    expect(f.sends).toEqual(["readCommitChecks"]);

    if (!fresh) throw Error("lost fresh demand");
    await f.job.complete(fresh, await f.job.run(fresh));
    expect(f.sends).toEqual(["readCommitChecks", "readCommitChecks"]);
    expect(await f.job.claim(f.id, pastLease)).toBeNull();

    expect(await f.read()).toMatchObject({
      inventoryStatus: "passed",
      coveredDemandRevision: before.demandRevision,
      retryAttempts: 0,
      claimToken: null,
      dueAt: null,
    });
    expect(await f.db.select().from(integrationInbox)).toHaveLength(1);
  });

  it.each([
    ["project", true, "live"],
    ["head", false, "live"],
    ["account", false, "live"],
    ["credential", false, "live"],
    ["project", false, "replaced"],
    ["project", false, "rollback"],
    ["project", false, "shared retry"],
  ] as const)(
    "pinned CI ordinary drain fences green release after a short %s lock (new demand: %s, %s)",
    async (lock, renew, state) => {
      const f = await pinnedFixture("github", { pushOnly: true });
      const peer =
        lock === "project"
          ? await pinnedFixture("github", { otherToken: true, skipDemand: true })
          : null;
      const request = peer && (await armFixtureRequest(peer));
      const sends = (peer ?? f).sends;
      const survivor = state === "shared retry";
      const shared = survivor || state === "rollback";
      const deleting = survivor;
      const priorFailure = state === "shared retry";
      if (shared && peer) {
        if (priorFailure)
          await writer.query(
            "update account_integration_projects set account_integration_id=$1 where account_integration_id=$2 and project_id=$3",
            [f.baseline.integrationId, peer.baseline.integrationId, peer.projectId],
          );
        expect(await peer.demand()).toBe(true);
        expect(await f.demand()).toBe(true);
        if (priorFailure) {
          peer.replies.push({
            ok: false,
            error: { class: "transient", httpStatus: 503, message: "unavailable" },
          });
          expect(await f.run()).toMatchObject({ retryAttempts: 1 });
          await writer.query("update forge_ci_head_states set retry_not_before=to_timestamp(1)");
        }
      }
      const causes = () => f.db.select().from(externalFailureCauses);
      const evidence = await causes();
      if (priorFailure) expect(evidence).toMatchObject([{ failureCount: 1, episode: 0 }]);
      const initialSends = sends.length;
      await writer.query("update forge_ci_head_states set due_at=to_timestamp(1)");
      const m = machine();
      const committed = makeGate(),
        retry = makeGate(),
        independent = makeGate();
      const complete = m.ci.complete.bind(m.ci);
      vi.spyOn(m.ci, "complete").mockImplementationOnce(async (...args) => {
        expect(args[0].reader.projectId).toBe(f.projectId);
        expect(args[0].owners).toHaveLength(shared ? 2 : 1);
        committed.arrive();
        await committed.released;
        await complete(...args);
      });
      const poll = await import("@/server/integrations/forge/request-work");
      const actual = poll.pollRequest;
      const spy = vi.spyOn(poll, "pollRequest").mockImplementation(async (db, id) => {
        const result = await actual(db, id);
        if (result && id === request) independent.arrive();
        return result;
      });
      const pause = vi.spyOn(contentionRetryClock, "sleep").mockImplementation(() => {
        retry.arrive();
        return retry.released;
      });
      const pass = m.drain();
      let before: Awaited<ReturnType<typeof f.read>>;
      try {
        await awaitGateBeforeSettle(committed, pass, "green committed");
        const green = await f.read();
        expect(green.inventoryStatus).toBe("passed");
        if (renew) expect(await (shared && peer ? peer : f).demand()).toBe(true);
        before = await f.read();
        if (renew) {
          expect(before.demandRevision).toBeGreaterThan(green.demandRevision);
          expect(before.dueAt).toBeInstanceOf(Date);
        }
        await holder.query("begin");
        if (lock === "project")
          await holder.query("select id from projects where id=$1 for update", [f.projectId]);
        else if (lock === "head")
          await holder.query("select id from forge_ci_head_states where id=$1 for update", [f.id]);
        else if (lock === "account")
          await holder.query("select id from accounts where id=$1 for update", [accountId]);
        else
          await holder.query("select id from account_integrations where id=$1 for update", [
            f.baseline.integrationId,
          ]);
        committed.release();
        if (request) {
          await awaitGateBeforeSettle(independent, pass, "independent PR poll committed");
          expect(sends.slice(initialSends)).toEqual(["readCommitChecks", "getPullRequest"]);
        }
        await awaitGateBeforeSettle(retry, pass, "release yielded");
        expect(await f.read()).toEqual(before);
        if (deleting || state === "rollback") {
          await holder.query(
            "update projects set canvas_deletion_started_at=clock_timestamp() where id=$1",
            [f.projectId],
          );
        } else if (state !== "live") {
          await writer.query(
            "update forge_ci_head_states set claim_token='successor' where id=$1",
            [f.id],
          );
          before = await f.read();
        }
      } finally {
        await holder.query(deleting ? "commit" : "rollback");
        committed.release();
        retry.release();
        await pass.finally(() => {
          spy.mockRestore();
          pause.mockRestore();
        });
      }
      if (!before.claimUntil) throw Error("missing green lease");
      const released = await f.read();
      if (!shared && state !== "live") {
        expect(released).toEqual(before);
        expect(sends.filter((op) => op === "readCommitChecks")).toHaveLength(1);
        return;
      }
      const pastLease = new Date(
        Math.max(before.claimUntil.getTime(), before.dueAt?.getTime() ?? 0) + 1,
      );
      const next = await m.ci.claim(f.id, pastLease);
      expect(await f.read()).toMatchObject({
        retryAttempts: before.retryAttempts,
        retryLastError: before.retryLastError,
        retryNotBefore: before.retryNotBefore,
      });
      expect(released).toEqual({
        ...before,
        claimToken: null,
        claimUntil: null,
        dueAt: survivor && !renew ? (expect.any(Date) as Date) : before.dueAt,
      });
      if (priorFailure) expect(await causes()).toEqual(evidence);
      if (renew || survivor) {
        if (!next) throw Error("lost fresh demand");
        if (shared) expect(next.reader.projectId).toBe(peer?.projectId);
        if (survivor) expect(next.owners.map((o) => o.taskId)).toEqual([peer?.taskId]);
        await m.ci.complete(next, await m.ci.run(next));
        expect(await m.ci.claim(f.id, pastLease)).toBeNull();
      } else expect(next).toBeNull();
      if (priorFailure)
        expect(await causes()).toMatchObject([
          { id: evidence[0]?.id, failureCount: 0, episode: 1 },
        ]);
      expect(sends.slice(initialSends).filter((op) => op === "readCommitChecks")).toHaveLength(
        renew || survivor ? 2 : 1,
      );
      expect(await f.read()).toMatchObject({
        inventoryStatus: "passed",
        coveredDemandRevision: before.demandRevision,
        retryAttempts: 0,
        claimToken: null,
        dueAt: null,
      });
    },
  );

  it("pinned CI fences project deletion on release without treating lock contention as failure", async () => {
    const f = await pinnedFixture("github", { pushOnly: true });
    const claim = await f.claim();
    const response = await f.job.run(claim);
    const green = await f.read();
    expect(green.inventoryStatus).toBe("passed");
    await holder.query("begin");
    try {
      await holder.query("select id from projects where id=$1 for update", [f.projectId]);
      expect(await f.job.complete(claim, response).catch(pgErrorInfo)).toMatchObject({
        code: "55P03",
      });
      expect(await f.read()).toEqual(green);
    } finally {
      await holder.query("rollback");
    }
    await f.job.complete(claim, response);
    expect(await f.read()).toEqual({ ...green, claimToken: null, claimUntil: null });
    expect(f.sends).toEqual(["readCommitChecks"]);
  });

  it("pinned CI rejects stale lease at settlement", async () => {
    const f = await pinnedFixture();
    await f.attempt();
    f.hooks.after = async () => {
      await f.db.update(heads).set({ claimUntil: new Date(0) });
    };
    expect(await f.run()).toMatchObject({ generation: 0, inventoryStatus: null });
    expect(await f.pr()).not.toHaveProperty("ci_build");
    expect(await f.db.select().from(integrationInbox)).toHaveLength(0);
  });

  it("pinned CI refuses a superseded credential before socket send", async () => {
    const f = await pinnedFixture();
    f.hooks.before = async () => {
      await f.db
        .update(accountIntegrations)
        .set({ accessRevision: f.baseline.accessRevision + 1 })
        .where(eq(accountIntegrations.id, f.baseline.integrationId));
    };
    expect(await f.run()).toMatchObject({ generation: 0, dueAt: expect.any(Date) as Date });
    expect(f.sends).toHaveLength(0);
    expect(await f.db.select().from(externalFailureCauses)).toHaveLength(0);
  });

  it("pinned CI retains suppression until verified same-slot replacement and retries only the DB save", async () => {
    const f = await pinnedFixture();
    f.replies.push(denied);
    expect(await f.run()).toMatchObject({ retryLastError: "external_cause_blocked", dueAt: null });
    await f.demand();
    expect(await f.job.claim(f.id, clock)).toBeNull();
    const secret = (await snapshot(f.baseline.integrationId)).secret;
    const before = vi.mocked(sendRuntimeCommand).mock.calls.length;
    await holder.query("BEGIN");
    await holder.query("SELECT pg_advisory_xact_lock(hashtextextended($1,1163412307))", [
      JSON.stringify(accountId),
    ]);
    const sleep = vi.spyOn(contentionRetryClock, "sleep").mockImplementationOnce(async () => {
      await holder.query("ROLLBACK");
    });
    try {
      await replaceGitPat(f.db, { ...f.baseline, token: await sign(REPLACEMENT) });
      expect(sleep).toHaveBeenCalledOnce();
    } finally {
      sleep.mockRestore();
      await holder.query("ROLLBACK");
    }
    expect(
      vi
        .mocked(sendRuntimeCommand)
        .mock.calls.slice(before)
        .filter(([, cmd]) => cmd.type === "ProviderOp" && cmd.op.type === "verifyGitPatRepository"),
    ).toHaveLength(2);
    expect((await snapshot(f.baseline.integrationId)).secret?.id).toBe(secret?.id);
    const { createExternalFailureUnblockSweepJob } =
      await import("@/server/external-failure/unblock-sweep");
    const recovery = createExternalFailureUnblockSweepJob(f.db);
    for (const item of await recovery.claim(f.db, { now: clock, limit: 10 }))
      await recovery.run(item);
    expect(await f.run()).toMatchObject({ inventoryStatus: "passed" });
  });

  it("pinned CI preserves shared retry after reader loss (restart, new demand: true)", async () => {
    const b = await pinnedFixture("github", { pushOnly: true });
    const a = await pinnedFixture("github", { pushOnly: true, otherToken: true });
    // Both pins use the same credential, so B can clear A's exact cause.
    await writer.query(
      "update account_integration_projects set account_integration_id=$1 where account_integration_id=$2 and project_id=$3",
      [a.baseline.integrationId, b.baseline.integrationId, b.projectId],
    );
    const causes = () => a.db.select().from(externalFailureCauses);
    a.replies.push({
      ok: false,
      error: { class: "transient", httpStatus: 503, message: "unavailable" },
    });
    const initial = await a.claim();
    expect(initial.reader.projectId).toBe(a.projectId);
    expect(initial.owners).toHaveLength(2);
    await a.job.complete(initial, await a.job.run(initial));
    const episode = await causes();
    expect(episode).toMatchObject([{ episode: 0, failureCount: 1, disposition: "transient" }]);
    expect(episode[0]?.firstFailedAt).toBeInstanceOf(Date);
    await writer.query(
      "update forge_ci_head_states set retry_not_before=to_timestamp(1), due_at=to_timestamp(1) where id=$1",
      [a.id],
    );
    const before = await a.read();
    expect(before.retryAttempts).toBe(1);
    const remove = async () => {
      await writer.query(
        "update projects set canvas_deletion_started_at=clock_timestamp() where id=$1",
        [a.projectId],
      );
      await b.demand();
      return a.read();
    };
    let captured: Awaited<ReturnType<typeof a.read>> | undefined;
    a.hooks.after = async () => {
      a.hooks.after = undefined;
      captured = await remove();
    };
    await machine().restart();
    if (!captured) throw Error("missing reader loss barrier");
    expect(a.sends).toEqual(["readCommitChecks", "readCommitChecks"]);
    expect(await causes()).toEqual(episode);
    const after = await b.read();
    expect(after).toMatchObject({
      inventoryStatus: null,
      generation: captured.generation,
      demandRevision: captured.demandRevision,
      retryAttempts: before.retryAttempts,
      retryNotBefore: before.retryNotBefore,
      retryFirstFailedAt: before.retryFirstFailedAt,
      retryLastError: before.retryLastError,
    });

    expect(captured.dueAt).toBeInstanceOf(Date);
    expect(after.dueAt).toEqual(captured.dueAt);

    // Advance the abandoned lease and any fresh demand past its trailing edge.
    await writer.query(
      "update forge_ci_head_states set claim_until=case when claim_token is not null then to_timestamp(1) end, due_at=case when due_at is not null then to_timestamp(1) end where id=$1",
      [a.id],
    );
    await machine().restart();

    expect(a.sends).toHaveLength(3);
    expect(await b.read()).toMatchObject({
      inventoryStatus: "passed",
      claimToken: null,
      retryAttempts: 0,
      retryNotBefore: null,
    });
    expect(await causes()).toMatchObject([
      { id: episode[0]?.id, episode: 1, failureCount: 0, firstFailedAt: null },
    ]);
  });

  it("pinned CI rolls back receipt refusal and retains one readable failure log on replay", async () => {
    const f = await pinnedFixture();
    const a = await f.attempt();
    f.replies.push(inventory("failure"), inventory("failure"), inventory("failure"));
    const count = async () => (await f.db.select().from(events)).length;
    const before = await count();
    const c = await f.claim();
    await expect(pinnedCiJob(reader.db, () => Promise.resolve(false)).run(c)).rejects.toThrow(
      "receipt refused",
    );
    expect(await count()).toBe(before);
    expect(await f.pr()).not.toHaveProperty("ci_build");
    expect(await f.db.select().from(uploads)).toHaveLength(0);
    expect(await f.read()).toMatchObject({
      generation: 0,
      pendingAttempts: [{ attemptId: a.attemptId, projectId: f.projectId, taskId: f.taskId }],
    });
    await f.job.complete(c, await f.job.run(c));
    const [upload] = await f.db
      .select({ id: uploads.id, key: fileBlobs.objectKey, task: uploads.taskId })
      .from(uploads)
      .innerJoin(fileBlobs, eq(fileBlobs.id, uploads.blobId));
    if (!upload) throw Error("missing task log");
    expect(upload.task).toBe(f.taskId);
    expect(await text(await getFileStorage().read(upload.key))).toContain("failed build output");
    expect((await f.db.select().from(integrationInbox))[0]?.payload).toMatchObject({
      uploadRefs: expect.stringContaining(upload.id) as string,
    });
    await a.request();
    expect(await f.run()).toMatchObject({ generation: 1 });
    expect(await f.db.select().from(uploads)).toHaveLength(1);
    expect(await f.db.select().from(integrationInbox)).toHaveLength(1);
    const { taskResults } = await import("@/server/db/schema");
    const id = randomUUID(),
      primaryItemId = randomUUID();
    await f.db.transaction(async (tx) => {
      const [old] = await tx
        .update(resultAttempts)
        .set({ state: "changes_requested" })
        .where(eq(resultAttempts.id, a.attemptId))
        .returning();
      const [item] = await tx
        .select()
        .from(resultItems)
        .where(eq(resultItems.id, a.publication.primaryItemId));
      if (!old || !item) throw Error("missing snapshot");
      await tx.insert(resultAttempts).values({
        ...old,
        id,
        state: "submitted",
        attemptNumber: 2,
        commandId: randomUUID(),
        requestHash: "f".repeat(64),
      });
      await tx.insert(resultItems).values({ ...item, id: primaryItemId, attemptId: id });
      await tx
        .update(taskResults)
        .set({ currentAttemptId: id })
        .where(eq(taskResults.id, old.resultId));
      await tx.insert(resultAttemptPublications).values({
        ...a.publication,
        id: randomUUID(),
        attemptId: id,
        primaryItemId,
        publicationCommandId: randomUUID(),
      });
    });
    expect(await a.request()).toBe(false);
    expect(
      await f.db.transaction((tx) => demandPinnedCi(tx, { taskId: f.taskId, sha, attemptId: id })),
    ).toBe(true);
    const sends = f.sends.length;
    f.replies.push(inventory("failure"));
    expect(await f.run()).toMatchObject({ generation: 2 });
    expect(f.sends.slice(sends)).toEqual(["readCommitChecks"]);
    expect(await f.db.select().from(uploads)).toHaveLength(1);
    expect(await f.db.select().from(integrationInbox)).toHaveLength(2);
  });
  type Fixture = Awaited<ReturnType<typeof pinnedFixture>>;
  async function watchCi(f: Fixture) {
    const { observeCiView } = await import("../helpers/forge-state");
    return observeCiView(f.db, f.taskId, f.projectId, accountId, actorUserId);
  }
  async function pipelineIds(row: Awaited<ReturnType<Fixture["read"]>>) {
    expect(row.prWitnesses).toEqual(
      row.prWitnesses.map((w) => ({ prNumber: w.prNumber, pipelineSha: null })),
    );
    return [
      ...new Set(
        (await proofOwners(reader.db, row))
          .flatMap((o) => [o.proof?.pipelineId, o.proof?.clockId])
          .filter(Boolean),
      ),
    ].sort();
  }
  async function stagedHint(
    h: Awaited<ReturnType<Fixture["read"]>>,
    id: string,
    mr?: number,
    requestId?: string,
    mrPipeline = false,
  ) {
    const actor = { providerUserId: "", isBot: true, machine: true };
    const receivedAt = new Date();
    await reader.db.insert(integrationInbox).values({
      accountId: h.accountId,
      provider: "gitlab",
      occurrenceId: randomUUID(),
      payload: {},
      receivedAt,
      connectionKey: "forge_staged_fact:v1",
      payloadHash: "a".repeat(64),
      eventClass: "provider_state_fact",
      eventType: "state",
      actor,
      envelope: {
        provider: "gitlab",
        type: "state",
        actor,
        subject: {},
        receivedAt: receivedAt.toISOString(),
      },
      accessTarget: {
        kind: "forge_staged_fact:v1",
        frozen: {
          completion: { kind: "handed_off", retainThroughMs: 0 },
          machine: {
            terminalPipelineId: id,
            ciHint: {
              head: h.id,
              ...(mr ? { mr } : {}),
              ...(requestId ? { requestId } : {}),
              mrPipeline,
            },
          },
        },
      },
    });
  }
  async function exactRefresh(
    f: Pick<Fixture, "db" | "projectId" | "read">,
    terminalPipelineId?: string,
    { terminalMrPipeline = false, prNumber = 7, signedRequestId = "501" } = {},
  ) {
    const { mergeCiHeadDemand } = await import("@/server/integrations/forge/ci-demand");
    const { lockPinnedCiProjection } = await import("@/server/integrations/forge/ci-handoff");
    const row = await f.read();
    if (terminalPipelineId)
      await stagedHint(row, terminalPipelineId, prNumber, signedRequestId, terminalMrPipeline);
    await f.db.transaction(async (tx) => {
      await lockRemoteCoverage(tx, accountId);
      const publish = await lockPinnedCiProjection(tx, [row]);
      await mergeCiHeadDemand(tx, {
        authority: row.authority,
        sha: row.headSha,
        projectIds: [f.projectId],
        prNumber,
        signedRequestId,
        terminalMrPipeline,
        terminal: false,
        terminalPipelineId,
        observation: true,
        settled: true,
      });
      await publish();
    });
  }

  async function armFixtureRequest(f: Fixture, head = sha) {
    const { armRequest } = await import("@/server/integrations/forge/request-work");
    const { requestsFor } = await import("@/server/integrations/forge/request-fence");
    return f.db.transaction(async (tx) => {
      const { lockedCiTask } = await import("@/server/integrations/forge/ci-pinned-owners");
      const owner = await lockedCiTask(tx, f.taskId, head);
      const r = owner && requestsFor(owner, head, "main")[0];
      if (!r) throw Error("missing request");
      const id = await armRequest(tx, r, true);
      if (!id) throw Error("missing work");
      return id;
    });
  }

  async function tickReview(db: Fixture["db"], taskId: string, now: Date) {
    const { createReviewReadyNotificationJob } = await import("@/server/scheduler/due-work-jobs");

    const job = createReviewReadyNotificationJob(db);
    const item = (await job.claim(db, { now, limit: 10 })).find((t) => t.row.id === taskId);
    if (!item) throw Error("missing reviewer claim");
    const outcome = await job.run(item);
    await job.complete(item, outcome);
    return outcome;
  }

  async function parkArtifactReview(f: Fixture) {
    const { ensureDeliverableReviewFixture } = await import("../helpers/task-review-state");
    await f.db.delete(artifacts).where(eq(artifacts.id, f.sibling));
    const attempt = await f.attempt();
    expect((await ensureDeliverableReviewFixture(f.db, f.taskId)).eligible).toBe(true);
    return attempt;
  }

  async function retainPipeline(f: Fixture, id: number) {
    await f.db
      .update(artifacts)
      .set({ refData: { ...(await f.pr()), ciRun: { pipelineId: id, jobs: {} } } })
      .where(eq(artifacts.id, f.artifactId));
  }

  async function installCiHook(f: Fixture, secret: string) {
    const { encryptAppSecret } = await import("@/server/app-secrets");
    const { WEBHOOK_EVENTS_VERSION } = await import("@/server/git/hook-policy");
    const { db, projectId, remoteId } = f;
    const { anchor } = await requireRemoteSelection(db, { projectId, accountId, remoteId });
    if (!anchor.slot) throw Error("missing reader slot");
    const url = "https://unc.example/api/webhooks/" + projectId + "/" + remoteId;
    await db
      .update(projectGitRemotes)
      .set({
        webhookId: "1",
        webhookInstalledGeneration: randomUUID(),
        webhookCallbackUrl: url,
        webhookSecret: encryptAppSecret(
          { table: "project_git_remotes", column: "webhook_secret_ciphertext", rowId: remoteId },
          secret,
        ),
        webhookEventsVersion: WEBHOOK_EVENTS_VERSION,
        webhookRegistrarKind: "git_pat",
        webhookIntegrationId: f.baseline.integrationId,
        webhookCredentialWitness: {
          kind: "git_pat",
          integrationId: f.baseline.integrationId,
          accessRevision: anchor.accessRevision,
          lifecycleRevision: anchor.lifecycleRevision,
          slot: anchor.slot,
        },
      })
      .where(eq(projectGitRemotes.id, remoteId));
    return url;
  }
  async function signedPipeline(f: Fixture) {
    const { createHmac } = await import("node:crypto");
    const { db, projectId, remoteId } = f;
    const key = Buffer.alloc(32, 9);
    const url = await installCiHook(f, "whsec_" + key.toString("base64"));
    return (
      id: number,
      head = sha,
      branchOnly = false,
      hook: { mr?: number; request?: number; status?: string; source?: string } = {},
    ) => {
      const delivery = "pipeline-" + id;
      const body = JSON.stringify({
        project_id: 41,
        project: { id: 41, web_url: GITLAB_REPO },
        object_kind: "pipeline",
        merge_request: branchOnly
          ? undefined
          : { iid: hook.mr ?? 7, id: hook.request ?? 501, target_project_id: 41 },
        object_attributes: {
          id,
          source: branchOnly ? "push" : "merge_request_event",
          status: hook.status ?? (id === 15 ? "failed" : "success"),
          sha: head,
          source_sha: hook.source,
          ref: "b1",
        },
      });
      const stamp = String(Math.floor(Date.now() / 1000));
      const signature = createHmac("sha256", key)
        .update(delivery + "." + stamp + "." + body)
        .digest("base64");
      return createForgeMachine(db, {
        upgrade: () => {
          throw Error("unexpected upgrade");
        },
      }).receive(
        new Request(url, {
          method: "POST",
          body,
          headers: {
            "x-gitlab-event": "Pipeline Hook",
            "webhook-id": delivery,
            "webhook-timestamp": stamp,
            "webhook-signature": "v1," + signature,
          },
        }),
        { kind: "remote", projectId, remoteId },
      );
    };
  }
  function jobless(id: number) {
    const sample = pipeline(id);
    return {
      ...sample,
      items: sample.items.map((item) => ({ ...item, conclusion: "skipped" })),
      settlements: [],
    };
  }

  /** Links the task to the request whose event created it. */
  async function linkTriggerRequest(
    db: AppDb,
    link: {
      projectId: string;
      taskId: string;
      remoteId: string;
      repoUrl: string;
      number: number;
      url: string;
      branch: string;
      sha: string;
    },
  ) {
    const { projectId, taskId, remoteId, repoUrl, number, url, branch, sha } = link;
    const inboxId = randomUUID(),
      deliveryId = randomUUID(),
      receivedAt = new Date();
    const actor = { providerUserId: "7", isBot: false, machine: false };
    const { prepareForgeRemoteAuthority } =
      await import("@/server/integrations/forge/remote-authority");
    const { forgeAuthorityKind } = await import("@/server/integrations/forge/contracts");
    const authority = await prepareForgeRemoteAuthority(db, {
      accountId,
      projectId,
      remoteId,
    });
    if (!authority) throw new Error("Missing linked inbox authority");
    const { provider, repository } = authority;
    await db.insert(integrationInbox).values({
      id: inboxId,
      accountId,
      provider,
      receivedAt,
      connectionKey: forgeConnectionKey(provider, authority.config),
      occurrenceId: randomUUID(),
      payloadHash: "a".repeat(64),
      actor,
      eventClass: "provider_state_fact",
      eventType: "pr",
      envelope: {
        provider,
        type: "pr",
        actor,
        subject: {},
        receivedAt: receivedAt.toISOString(),
      },
      accessTarget: {
        kind: forgeAuthorityKind(provider),
        frozen: {
          mode: "remote_ingress",
          authority,
          routing: {
            semanticId: inboxId,
            designation: null,
            destinations: [authority],
            createProjectId: projectId,
            projectRefusal: null,
            ownerRefusal: null,
            owner: null,
            candidates: [],
          },
        },
      },
      payload: {
        kind: "pr",
        target: { kind: "pr", number },
        action: "opened",
        title: "work",
        body: "",
        labels: [],
        confidential: false,
        command: null,
        repository,
        headRepository: repository,
        url,
        headBranch: branch,
        baseBranch: "main",
        headSha: sha,
      },
    });
    await db.insert(integrationInboxDeliveries).values({
      id: deliveryId,
      inboxId,
      accountId,
      taskId,
      createProjectId: projectId,
      status: "settled",
      decision: "created",
    });
    const { taskCodeTargetSchema } = await import("@/server/db/json-types");
    await db
      .update(tasks)
      .set({
        inboxDeliveryId: deliveryId,
        codeTargetRemoteHeadSha: sha,
        codeTarget: taskCodeTargetSchema.parse({
          kind: "trigger_pr_head",
          repository: { forgeRepoId: "41", provider, repoUrl },
          branch,
          baseBranch: "main",
          initialHeadSha: sha,
        }),
      })
      .where(eq(tasks.id, taskId));
  }

  /** A terminal Pipeline Hook arrives, then the task's evidence for its commit commits. */
  async function latePipeline(
    kind: string,
    hook: NonNullable<Parameters<Awaited<ReturnType<typeof signedPipeline>>>[3]> = {},
    branchOnly = kind === "an unfinished push",
  ) {
    const { recoverMachineFacts } =
      await import("@/server/integrations/forge/staged-repository-facts");
    const { admitEvidence, prelockEvidenceAccount } =
      await import("@/server/integrations/forge/ci-demand");
    const push = kind === "an unfinished push";
    const f = await pinnedFixture("gitlab", { pushOnly: push });
    const send = await signedPipeline(f);
    const announce = async () => {
      expect(
        (await send(21, push ? sha : "c".repeat(40), branchOnly, { source: sha, ...hook })).status,
      ).toBe(200);
    };
    // The fixture arms its head on creation. Withdraw it with the evidence behind it.
    await f.db.delete(heads);
    const evidence = (tx: Pick<Fixture["db"], "update">, headSha: string) =>
      tx
        .update(artifacts)
        .set({ refData: { ...f.data, headSha } })
        .where(eq(artifacts.id, f.artifactId));
    if (push) {
      await f.db.update(gitPushRequests).set({ state: "running", completedAt: null });
      await announce();
      await f.db.update(gitPushRequests).set({ state: "succeeded", completedAt: new Date() });
      expect(await f.demand()).toBe(true);
    } else if (kind === "a linked publication") {
      await f.db.delete(artifacts).where(eq(artifacts.taskId, f.taskId));
      await linkTriggerRequest(f.db, {
        projectId: f.projectId,
        taskId: f.taskId,
        remoteId: f.remoteId,
        repoUrl: GITLAB_REPO,
        number: 7,
        url: GITLAB_REPO + "/-/merge_requests/7",
        branch: "b1",
        sha,
      });
      const { publish, request } = await f.publishing();
      await announce();
      await publish();
      expect(await request()).toBe(true);
    } else {
      await evidence(f.db, "e".repeat(40));
      if (kind === "a busy owner") {
        const gate = gateBeforeCommit(holder);
        const moving = gate.db.transaction(async (tx) => {
          await prelockEvidenceAccount(tx, f.projectId);
          await tx.select().from(tasks).where(eq(tasks.id, f.taskId)).for("update");
          await evidence(tx, sha);
          expect(await admitEvidence(tx, { taskId: f.taskId, sha, artifactId: f.artifactId })).toBe(
            true,
          );
        });
        try {
          await Promise.race([
            gate.entered,
            moving.then(() => {
              throw Error("owner writer was not held");
            }),
          ]);
          await announce();
        } finally {
          gate.release();
          await moving;
        }
      } else {
        await announce();
        await evidence(f.db, sha);
        expect(await f.demand()).toBe(true);
      }
    }
    await recoverMachineFacts(f.db);
    expect(await signedHints(f.db, await f.read())).toEqual([]);
    return { f, recover: () => recoverMachineFacts(f.db) };
  }

  it.each(["an unfinished push", "an older MR head", "a linked publication", "a busy owner"])(
    "pinned CI waits for a pipeline announced before %s recorded its commit",
    async (kind) => {
      const { f, recover } = await latePipeline(kind);
      expect(await signedHints(f.db, await f.read(), true)).toMatchObject([
        { id: "21", unattached: true },
      ]);
      const push = kind === "an unfinished push";
      f.replies.push(push ? empty : { ...empty, mrPipelineId: null });
      const held = await f.run();
      expect(held).toMatchObject({ inventoryStatus: "unknown", generation: 0 });
      expect(held.dueAt).not.toBeNull();
      f.replies.push(push ? { ...pipeline(21), mrPipelineId: undefined } : pipeline(21));
      const settled = await f.run();
      expect(settled).toMatchObject({ inventoryStatus: "passed", generation: 1, dueAt: null });
      await recover();
      expect(await machineTick("ci")).toEqual([]);
      expect(await f.read()).toEqual(settled);
    },
  );

  it.each([
    ["another MR", { mr: 8, request: 502 }],
    ["another request", { request: 999 }],
    ["another commit", { source: later }],
    ["another repository", {}],
    ["a running pipeline", { status: "running" }],
    ["an expired fact", {}],
    ["a tag pipeline", {}],
    ["a listed pipeline", {}],
  ])("pinned CI settles without waiting for %s", async (scenario, hook) => {
    const { f, recover } = await latePipeline(
      "an older MR head",
      hook,
      scenario === "a tag pipeline",
    );
    if (scenario === "another repository")
      await f.db.execute(
        sql`update integration_inbox set payload=jsonb_set(payload,'{repository,id}','"42"') where connection_key='forge_staged_fact:v1'`,
      );
    if (scenario === "an expired fact")
      await f.db.execute(
        sql`update integration_inbox set created_at=created_at-interval '24 hours' where connection_key='forge_staged_fact:v1'`,
      );
    const listed = scenario === "a listed pipeline";
    f.replies.push(
      listed
        ? pipeline(20)
        : scenario === "a tag pipeline"
          ? { ...empty, mrPipelineId: null, excludedTagPipelineIds: ["21"] }
          : { ...empty, mrPipelineId: null },
    );
    const fact = () =>
      f.db.execute(
        sql`select xmin::text,access_target from integration_inbox where connection_key='forge_staged_fact:v1'`,
      );
    const stored = (await fact()).rows;
    expect(stored).toHaveLength(1);
    const settled = await f.run();
    expect((await fact()).rows).toEqual(stored);
    expect(settled).toMatchObject({
      inventoryStatus: listed ? "passed" : "empty",
      dueAt: null,
    });
    await recover();
    expect(await machineTick("ci")).toEqual([]);
    expect(await f.read()).toEqual(settled);
  });

  it("pinned CI shared MR retains both clocks through jobless restart (15 first: true)", async () => {
    const a = await pinnedFixture("gitlab");
    const b = await pinnedFixture("gitlab", { otherToken: true });
    expect(a.projectId).not.toBe(b.projectId);
    const { pollRequest } = await import("@/server/integrations/forge/request-work");
    const { recoverMachineFacts } =
      await import("@/server/integrations/forge/staged-repository-facts");
    const { maybeNotifyTaskReview } = await import("@/server/engine/review-notify");
    const send = await signedPipeline(a);
    b.hooks.mergeable = true;
    const owners = [];
    const earlier = a.taskId < b.taskId ? a : b;
    for (const f of [a, b]) {
      const attempt = await parkArtifactReview(f);
      const poll = await armFixtureRequest(f);
      expect(await pollRequest(reader.db, poll)).toBe(true);
      owners.push({
        f,
        attempt,
        poll,
        view: await watchCi(f),
        clock: f === earlier ? 15 : 14,
      });
    }
    b.replies.push(pipeline(14));
    await b.run();
    for (const o of owners) {
      expect(await o.attempt.ready()).toBe(true);
      await retainPipeline(o.f, o.clock);
    }
    for (const id of [15, 17]) {
      if (id === 17) {
        expect((await send(14, "d".repeat(40))).status).toBe(200);
        await recoverMachineFacts(a.db);
        expect(await signedHints(a.db, await a.read())).toMatchObject([
          { id: "14", mr: 7, mrPipelineRequestId: "501" },
        ]);
        b.replies.push(jobless(16));
        expect(await pipelineIds(await b.run())).toEqual(["14", "15", "16"]);
      }
      expect((await send(id)).status).toBe(200);
      expect(await machineTick("facts")).not.toHaveLength(0);
      for (const { f, attempt, poll, view } of owners) {
        if (f === a) expect(await pollRequest(reader.db, poll)).toBe(true);
        expect(await attempt.ready()).toBe(false);
        expect(view.frames.at(-1)?.entity?.reviewChecksPending).toBe(true);
      }
      b.replies.push(id === 15 ? jobless(16) : pipeline(17));
      const settled = await b.run();
      expect(settled).toMatchObject({
        terminalDemand: false,
        inventoryStatus: "passed",
        prWitnesses: [{ prNumber: 7, pipelineSha: null }],
      });
      expect((await a.pr())?.gitlabCiProof).toMatchObject({
        mr: 7,
        requestId: "501",
        pipelineId: id === 15 ? "16" : "17",
        status: "passed",
      });
      for (const { f, attempt, view, clock: retained } of owners) {
        expect(await f.pr()).toMatchObject({
          ciRun: { pipelineId: id === 15 ? retained : 17 },
          gitlabCiScope: { status: "success" },
        });
        expect(await attempt.ready()).toBe(true);
        expect(view.frames.at(-1)).toMatchObject({
          toVersion: (await view.fresh())?.version,
          entity: { reviewChecksPending: false },
        });
        await maybeNotifyTaskReview(f.db, f.taskId, clock, { machine: true });
        expect(
          await writer.query("select id from user_notifications where subject_ref=$1", [
            "review:" + f.taskId,
          ]),
        ).toHaveLength(1);
      }
      await machine().restart();
      expect(await pipelineIds(await b.read())).toEqual(id === 15 ? ["14", "15", "16"] : ["17"]);
    }
    await exactRefresh(a);
    b.replies.push(jobless(18));
    expect(await pipelineIds(await b.run())).toEqual(["17", "18"]);
    await a.db.delete(artifacts).where(eq(artifacts.id, a.artifactId));
    await exactRefresh(b);
    b.replies.push({ status: "unknown" });
    expect(await pipelineIds(await b.run())).toEqual(["17", "18"]);
    await exactRefresh(b);
    b.hooks.after = async () => {
      b.hooks.after = undefined;
      await retainPipeline(b, 18);
    };
    b.replies.push({ status: "unknown" });
    expect(await pipelineIds(await b.run())).toEqual(["18"]);
  });

  it("pinned CI holds exact review through signed pipeline replacement: failure", async () => {
    const conclusion = "failure";
    const a = await pinnedFixture("gitlab");
    const attempt = await parkArtifactReview(a);
    const { pollRequest } = await import("@/server/integrations/forge/request-work");
    const { machineReviewReady } = await import("@/server/engine/review-readiness");
    a.hooks.mergeable = true;
    expect(await pollRequest(reader.db, await armFixtureRequest(a))).toBe(true);
    const ready = () =>
      a.db.transaction((tx) => machineReviewReady(tx, a.taskId, new Date(0), clock));
    const notifications = () =>
      writer.query("select id from user_notifications where subject_ref=$1", [
        "review:" + a.taskId,
      ]);
    const b = await pinnedFixture("gitlab", { otherToken: true, mr: 8 });
    b.replies.push(pipeline(14), pipeline(20));
    await b.run();
    expect(await attempt.ready()).toBe(true);
    expect(await ready()).toBe(true);

    const view = await watchCi(a);
    await exactRefresh(a, "15", { terminalMrPipeline: true });
    expect(view.frames.at(-1)?.entity?.reviewChecksPending).toBe(true);
    const future = new Date(Date.now() + 900000);
    {
      const current = pipeline(14);
      b.replies.push(current, pipeline(21));
      const partial = await b.run();
      expect(await signedHints(a.db, partial)).toHaveLength(1);
      expect((await a.pr())?.gitlabCiProof).not.toMatchObject({
        revision: partial.demandRevision,
        status: "passed",
      });
      expect((await b.pr())?.gitlabCiProof).toMatchObject({
        pipelineId: "21",
        status: "passed",
      });
      expect(await ready()).toBe(false);

      expect(await tickReview(a.db, a.taskId, future)).toHaveProperty("next");
      expect(await notifications()).toHaveLength(0);
      expect(await attempt.ready()).toBe(false);
      expect((await view.fresh())?.reviewChecksPending).toBe(true);
      expect(view.frames.at(-1)?.entity?.reviewChecksPending).toBe(true);
    }
    const next = 15;
    b.replies.push(pipeline(next, next, conclusion), pipeline(21));
    expect(await signedHints(a.db, await b.run())).toHaveLength(0);
    expect((await view.fresh())?.reviewChecksPending).toBe(false);
    expect(view.frames.at(-1)?.entity?.reviewChecksPending).toBe(false);
    expect(await attempt.ready()).toBe(false);
    expect(await ready()).toBe(false);
    await tickReview(a.db, a.taskId, new Date(future.getTime() + 86400000));
    expect(await notifications()).toHaveLength(0);
  });

  it("pinned CI holds a moved MR without blocking its peer and resumes on return", async () => {
    const first = await pinnedFixture("gitlab");
    const a = await first.attempt();
    const other = await pinnedFixture("gitlab", { otherToken: true, mr: 8 });
    const b = await other.attempt();
    other.hooks.movedMr = 8;
    other.replies.push(pipeline(12));
    const held = await other.run();
    expect(held.pendingAttempts).toHaveLength(1);
    expect(held.dueAt).not.toBeNull();
    expect(await a.ready()).toBe(true);
    expect(await b.ready()).toBe(false);
    other.hooks.movedMr = undefined;
    other.replies.push(pipeline(12), pipeline(13));
    expect((await other.run()).pendingAttempts).toEqual([]);
    expect(await b.ready()).toBe(true);
  });

  it("pinned CI clears each MR Sending on its own final verdict including an off-list reader", async () => {
    const a = await pinnedFixture("gitlab");
    const b = await pinnedFixture("gitlab", { mr: 8, otherToken: true });
    const peer = await pinnedFixture("gitlab", { skipDemand: true });
    await a.activate();
    await b.activate();
    await writer.query(
      "update account_integrations set disabled_at=now(),disabled_reason='disconnected' where id=$1",
      [peer.baseline.integrationId],
    );
    const views = [await watchCi(a), await watchCi(b), await watchCi(peer)];
    peer.replies.push(failedPipeline(12), failedPipeline(13));
    const { ci } = machine();
    const c = await b.claim();
    await ci.complete(c, await ci.run(c));
    expect(peer.mrReads).toEqual([7, 8]);
    const sending = async () =>
      Promise.all(views.map(async (v) => (await v.fresh())?.ciOutcomeHandoff?.stage ?? null));
    expect(await sending()).toEqual(["sending", "sending", "sending"]);
    await machine().drain();
    const inputs = (await b.db.select().from(pendingAgentInputs)).filter(
      (i) => i.integrationDeliveryId,
    );
    expect(inputs).toHaveLength(2);
    const { settleTransportReceipt } = await import("@/server/engine/input-transport");
    for (const f of [a, b]) {
      const input = inputs.find((i) => i.taskId === f.taskId);
      if (!input) throw Error("missing exact MR input");
      const sent = await sendMachineInput(f, input);
      await f.db.transaction((tx) => settleTransportReceipt(tx, { ...sent, verdict: "started" }));
      expect(await sending()).toEqual([null, f === a ? "sending" : null, null]);
    }
    for (const view of views)
      expect(view.frames.at(-1)).toMatchObject({
        toVersion: (await view.fresh())?.version,
        entity: { ciOutcomeHandoff: null },
      });
  });

  async function installRecoveryClock(now: number) {
    const advance = await installReadClock(now);
    await writer.query(`
      CREATE FUNCTION pat_test_clock.now() RETURNS timestamptz LANGUAGE SQL AS
      $$ SELECT pat_test_clock.clock_timestamp() $$
    `);
    return advance;
  }

  // Exercise the last millisecond of the actual retry floor regardless of
  // how long delivery and assertions take.
  async function restartBeforeRetry(floor: Date | null) {
    if (!floor) throw Error("missing retry floor");
    await installRecoveryClock(floor.getTime() - 1);
    try {
      await machine().restart();
      await machine().drain();
    } finally {
      await reader.query("RESET search_path");
    }
  }

  it("pinned CI settles a signed failure independently of a busy transient-first sibling", async () => {
    const prNumber = 8;
    const a = await pinnedFixture("gitlab", { mr: prNumber });
    const b = await pinnedFixture("gitlab", { mr: 7, otherToken: true });
    await a.activate();
    const { attemptId } = await a.attempt();

    await b.attempt();
    await machine().committed(b.taskId);
    await writer.query("update forge_ci_head_states set terminal_demand=true");
    await exactRefresh(a, "14", {
      terminalMrPipeline: true,
      prNumber,
      signedRequestId: a.data.providerId,
    });
    const reply = {
      ok: false,
      error: { class: "transient", httpStatus: 502, message: "jobs unavailable" },
    };
    const pair = (other: object) => [other, failedPipeline(14)];
    b.replies.push(...pair(reply));
    const { ci } = machine();
    const c = await b.claim();
    await ci.complete(c, await ci.run(c));
    const partial = await a.read();
    expect(partial.terminalDemand).toBe(true);
    expect(partial.dueAt).not.toBeNull();

    expect(partial.retryAttempts).toBe(1);
    expect(partial.retryNotBefore).not.toBeNull();
    expect(b.mrReads).toEqual([7, 8]);

    expect(await signedHints(a.db, partial)).toEqual([]);
    expect(await a.pr()).toMatchObject({
      gitlabCiScope: { status: "failure" },
      gitlabCiProof: { status: "failed" },
    });
    const [delivery] = await writer.query<{ id: string }>(
      "select d.id from integration_inbox i join integration_inbox_deliveries d on d.inbox_id=i.id where i.connection_key='forge_machine:ci:v1' and i.access_target#>>'{frozen,mr}'=$1",
      [String(prNumber)],
    );
    if (!delivery) throw Error("missing signed delivery");
    const { deliverMachineCi } = await import("@/server/integrations/forge/machine-receipts");
    await holder.query("begin");
    try {
      await holder.query("select id from tasks where id=$1 for update", [b.taskId]);
      expect(await deliverMachineCi(a.db, delivery.id)).toBe(1);
    } finally {
      await holder.query("rollback");
    }
    const inputs = () =>
      writer.query("select id from pending_agent_inputs where integration_delivery_id=$1", [
        delivery.id,
      ]);
    expect(await inputs()).toHaveLength(1);
    expect(
      await writer.query("select state from result_attempts where id=$1", [attemptId]),
    ).toEqual([{ state: "changes_requested" }]);
    await restartBeforeRetry(partial.retryNotBefore);
    expect(await inputs()).toHaveLength(1);
    expect(await deliverMachineCi(a.db, delivery.id)).toBe(0);
    {
      expect((await a.read()).terminalDemand).toBe(true);
      expect((await a.read()).retryNotBefore).toEqual(partial.retryNotBefore);
      b.replies.push(...pair(pipeline(15)));
      const next = await b.claim();
      await ci.complete(next, await ci.run(next));
      expect(await a.read()).toMatchObject({
        terminalDemand: false,
        retryAttempts: 0,
        retryNotBefore: null,
      });
      expect(b.mrReads).toEqual([7, 8, 7, 8]);
      expect(await inputs()).toHaveLength(1);
    }
  });

  it("pinned CI stops immediately on GitLab rate limit and resumes after cooldown (first: true)", async () => {
    const a = await pinnedFixture("gitlab", { mr: 8 });
    await pinnedFixture("gitlab", { mr: 7, otherToken: true });
    const f = await pinnedFixture("gitlab", { mr: 9 });
    await a.activate();
    const { attemptId } = await a.attempt();
    await writer.query("update forge_ci_head_states set terminal_demand=true");
    await exactRefresh(a, "14", {
      terminalMrPipeline: true,
      prNumber: 8,
      signedRequestId: a.data.providerId,
    });

    f.replies.push({
      ok: false,
      error: { class: "rate_limited", httpStatus: 429, message: "cooldown" },
    });
    const run = async () => {
      const claim = await f.claim();
      const { ci } = machine();
      await ci.complete(claim, await ci.run(claim));
    };
    await run();
    const partial = await f.read();
    expect(partial.terminalDemand).toBe(true);
    expect(partial.retryNotBefore).not.toBeNull();
    expect(f.mrReads).toEqual([7]);
    expect(f.sends).not.toContain("readFailedJobDetails");
    expect(await signedHints(a.db, partial)).toHaveLength(1);
    expect((await a.pr())?.gitlabCiProof).toBeUndefined();
    const reads = [...f.mrReads];
    const inputs = () =>
      writer.query(
        "select id from pending_agent_inputs where integration_delivery_id is not null and task_id=$1",
        [a.taskId],
      );
    await restartBeforeRetry(partial.retryNotBefore);
    expect(f.mrReads).toEqual(reads);
    expect((await f.read()).retryNotBefore).toEqual(partial.retryNotBefore);
    expect(await inputs()).toHaveLength(0);
    f.replies.push(...[pipeline(15), failedPipeline(14)], pipeline(16));
    await run();
    expect(f.mrReads).toEqual([...reads, 7, 8, 9]);
    await machine().drain();
    const done = await f.read();
    expect(done).toMatchObject({ terminalDemand: false, retryNotBefore: null, dueAt: null });
    expect(await signedHints(a.db, done)).toEqual([]);
    expect(await inputs()).toHaveLength(1);
    expect(
      await writer.query("select state from result_attempts where id=$1", [attemptId]),
    ).toEqual([{ state: "changes_requested" }]);
  });

  function devPending(jobId = 502) {
    const sample = pipeline(71);
    return {
      ...sample,
      items: sample.items.map((i) => ({ ...i, conclusion: null, status: "in_progress" })),
      settlements: [
        {
          kind: "running",
          running: ["tests"],
          progress: {
            pipelineId: 71,
            jobs: [{ key: "tests", name: "tests", id: jobId, status: "running" }],
          },
        },
      ],
    };
  }

  async function settleHeldPair(f: Fixture, reverse: boolean, pending = false) {
    const { ci } = machine();
    const sample = pipeline(13);
    const pair = [
      pipeline(11),
      pending
        ? {
            ...sample,
            items: sample.items.map((i) => ({ ...i, conclusion: null, status: "in_progress" })),
            settlements: [],
          }
        : failedPipeline(14),
    ];
    f.replies.push(...(reverse ? pair.reverse() : pair));
    const claim = await f.claim();
    await ci.complete(claim, await ci.run(claim));
  }

  it.each([
    { mode: "peer", reverse: false },
    { mode: "superseded", reverse: true },
  ])(
    "pinned CI catches up after publication on a held PR ($mode, reverse $reverse)",
    async ({ mode, reverse }) => {
      const mr = reverse ? 7 : 8;
      await pinnedFixture("gitlab", { mr: reverse ? 8 : 7 });
      const held = await pinnedFixture("gitlab", { mr, otherToken: true });
      const old = mode === "peer" ? await held.attempt() : null;
      await writer.query(
        "update forge_ci_head_states set last_outcome='failed',last_fingerprint='failed:dev',generation=3,inventory_status='failed'",
      );
      const m = machine();
      await settleHeldPair(held, reverse, true);
      expect((await held.pr())?.gitlabCiProof).toMatchObject({ status: "unknown" });
      const f = mode === "peer" ? await pinnedFixture("gitlab", { mr }) : held;
      await f.activate();
      const later = await f.publishing();
      const inputs = async () =>
        (await f.db.select().from(pendingAgentInputs))
          .filter((i) => i.integrationDeliveryId)
          .map((i) => i.taskId);
      const state = async (id: string) =>
        (await f.db.select().from(resultAttempts).where(eq(resultAttempts.id, id)))[0]?.state;
      const receipts = () =>
        writer.query(
          `select i.payload#>'{settlement,attempts}' links,d.decision from integration_inbox i
        join integration_inbox_deliveries d on d.inbox_id=i.id
        where i.connection_key='forge_machine:ci:v1' and i.access_target#>>'{frozen,mr}'=$1
        order by (i.payload#>>'{settlement,generation}')::int`,
          [String(mr)],
        );
      const baseline = {
        links: old ? [{ taskId: held.taskId, attemptId: old.attemptId }] : [],
        decision: "ignored",
      };
      await settleHeldPair(f, reverse);
      await m.drain();
      expect(await receipts()).toEqual([baseline]);
      expect(await inputs()).toEqual([]);
      expect(await state(later.attemptId)).toBe("submitted");
      if (mode === "superseded") {
        await m.committed(f.taskId);
        await m.drain();
        expect(await inputs()).toEqual([]);
        expect(await receipts()).toEqual([baseline]);
      }
      const current = mode === "superseded" ? await f.publishing(later.attemptId) : later;
      if (mode === "superseded") {
        expect(current.attemptId).not.toBe(later.attemptId);
        expect(await state(later.attemptId)).toBe("changes_requested");
      }
      await current.publish();
      expect((await f.read()).pendingAttempts).toEqual([]);
      await m.committed(f.taskId);
      const link = { taskId: f.taskId, attemptId: current.attemptId };
      const armed = await f.read();
      expect(armed.pendingAttempts).toEqual([{ ...link, projectId: f.projectId }]);
      expect(armed.dueAt).toBeInstanceOf(Date);
      await settleHeldPair(f, reverse);
      const catchUp = await receipts();
      expect(catchUp).toMatchObject([baseline, { links: [link] }]);
      expect(await state(current.attemptId)).toBe("submitted");
      expect(await current.request()).toBe(true);
      expect((await f.read()).pendingAttempts).toEqual([]);
      await settleHeldPair(f, reverse);
      expect(await receipts()).toEqual(catchUp);

      // Restart drains unclaimed deliveries. Keep the attempt live through replay.
      const token = randomUUID();
      const claimed = await writer.query(
        `update integration_inbox_deliveries d set claim_token=$1,claim_until=now()+interval '1 day'
         from integration_inbox i where i.id=d.inbox_id and d.status='pending'
           and i.connection_key='forge_machine:ci:v1' and i.payload#>'{settlement,attempts}'=$2::jsonb
         returning d.id`,
        [token, JSON.stringify([link])],
      );
      expect(claimed).toHaveLength(1);
      await m.restart();
      expect(await state(current.attemptId)).toBe("submitted");
      expect((await f.read()).pendingAttempts).toEqual([]);
      expect(await receipts()).toEqual(catchUp);
      expect(await inputs()).toEqual([]);
      await writer.query(
        "update integration_inbox_deliveries set claim_token=null,claim_until=null where claim_token=$1",
        [token],
      );
      await m.drain();
      expect(await inputs()).toEqual([f.taskId]);
      expect(await state(current.attemptId)).toBe("changes_requested");
      if (old) expect(await state(old.attemptId)).toBe("submitted");
      const delivered = await receipts();
      expect(delivered).toMatchObject([baseline, { links: [link] }]);
      await f.demand();
      await settleHeldPair(f, reverse);
      await m.restart();
      expect(await receipts()).toEqual(delivered);
      expect(await inputs()).toEqual([f.taskId]);
    },
  );

  it("pinned CI binds silence to the held submission on the same PR (original, reverse true)", async () => {
    const mr = 7;
    await pinnedFixture("gitlab", { mr: 8 });
    const c = await pinnedFixture("gitlab", { mr, otherToken: true });
    await c.activate();
    const old = await c.attempt();
    await writer.query(
      "update forge_ci_head_states set last_outcome='failed',last_fingerprint='failed:dev',generation=3,inventory_status='failed'",
    );
    await settleHeldPair(c, true, true);
    expect((await c.pr())?.gitlabCiProof).toMatchObject({ status: "unknown" });
    const current = old;
    await machine().restart();
    await settleHeldPair(c, true);
    await machine().restart();
    await machine().drain();
    const inputs = (await c.db.select().from(pendingAgentInputs)).filter(
      (i) => i.integrationDeliveryId,
    );
    expect(inputs.map((i) => i.taskId)).toEqual([]);
    expect(
      await writer.query("select state from result_attempts where id=$1", [current.attemptId]),
    ).toEqual([{ state: "submitted" }]);
    expect(
      await writer.query(
        "select payload#>'{settlement,attempts}' links from integration_inbox where connection_key='forge_machine:ci:v1' and access_target#>>'{frozen,mr}'=$1",
        [String(mr)],
      ),
    ).toEqual([{ links: [{ taskId: c.taskId, attemptId: current.attemptId }] }]);
  });

  it("pinned CI replays independent MR watermarks and keeps push failures in the aggregate", async () => {
    const first = await pinnedFixture("gitlab");
    const a = await first.attempt();
    const other = await pinnedFixture("gitlab", { otherToken: true, mr: 8 });
    const b = await other.attempt();
    const mr7 = pipeline(12);
    const mr8 = pipeline(13);
    for (const pass of [1, 2]) {
      if (pass === 2) await a.request();
      other.replies.push(mr7, mr8);
      expect(await other.run()).toMatchObject({ generation: 1, inventoryStatus: "passed" });
      expect(await a.ready()).toBe(true);
      expect(await b.ready()).toBe(true);
      expect(await first.pr()).toMatchObject({ ciRun: { pipelineId: 12 } });
      expect(await other.pr()).toMatchObject({ ciRun: { pipelineId: 13 } });
    }
    await a.request();
    const push = pipeline(14, 14, "failure");
    other.replies.push(withPush(mr7, push), withPush(mr8, push));
    expect(await other.run()).toMatchObject({ generation: 2, inventoryStatus: "failed" });
    expect(await a.ready()).toBe(false);
    expect(await first.pr()).toMatchObject({ ciRun: { pipelineId: 12 }, ci_build: "success" });
    expect(await other.pr()).toMatchObject({ ciRun: { pipelineId: 13 }, ci_build: "success" });
  });

  it("pinned CI acknowledges only applied MR progress and scopes job retries by pipeline", async () => {
    const f = await pinnedFixture("gitlab");
    const where = eq(artifacts.id, f.artifactId);
    const reconcile = async () =>
      (await f.db.select().from(artifacts).where(where))[0]?.ciReconcileHead;
    await f.db
      .update(artifacts)
      .set({
        ciReconcileHead: sha,
        refData: {
          ...f.data,
          ciRun: { pipelineId: 12, jobs: { build: { id: 99, name: "build", status: "running" } } },
        },
      })
      .where(where);
    f.replies.push(
      pipeline(12, 98),
      withPush({ ...pipeline(13, 50), settlements: [] }, pipeline(14)),
      pipeline(13, 50),
    );
    expect(await f.run()).toMatchObject({ inventoryStatus: "unknown" });
    expect(await reconcile()).toBe(sha);
    expect(await f.run()).toMatchObject({ inventoryStatus: "passed" });
    expect(await reconcile()).toBe(sha);
    await f.demand();
    expect(await f.run()).toMatchObject({ inventoryStatus: "passed" });
    expect(await f.pr()).toMatchObject({
      ciRun: { pipelineId: 13, jobs: { build: { id: 50, status: "success" } } },
    });
    expect(await reconcile()).toBeNull();
  });

  it("pinned CI github repolls B until the exact request is mergeable", async () => {
    const f = await pinnedFixture("github");
    await f.attempt();
    await f.run();
    const { machineReviewReady } = await import("@/server/engine/review-readiness");
    const { pollRequest } = await import("@/server/integrations/forge/request-work");
    const claim = () => armFixtureRequest(f);
    const ready = () =>
      f.db.transaction((tx) => machineReviewReady(tx, f.taskId, new Date(0), clock));
    const id = await claim();
    expect(await pollRequest(reader.db, id)).toBe(true);
    expect(await ready()).toBe(false);
    f.hooks.mergeable = true;
    expect(await claim()).toBe(id);
    expect(await pollRequest(reader.db, id)).toBe(true);
    expect(await ready()).toBe(true);
    expect(await f.pr(f.sibling)).not.toHaveProperty("merge_conflict");
    const sources = await import("@/server/task-state/entity-source-declarations");
    const publish = vi.spyOn(sources, "declareTaskEntitySources");
    await writer.query(
      "update integration_inbox_deliveries set due_at='2001-01-01' where status='pending'",
    );
    f.hooks.denyMr = true;
    await expect(pollRequest(reader.db, id)).rejects.toThrow();
    expect(publish).toHaveBeenCalledWith(expect.anything(), f.taskId, [
      "integration_inbox_deliveries",
    ]);
    expect(await ready()).toBe(false);
  });
  async function consumeMachineInput(f: Awaited<ReturnType<typeof pinnedFixture>>) {
    const inputs = (await f.db.select().from(pendingAgentInputs)).filter(
      (r) => r.integrationDeliveryId,
    );
    expect(inputs).toHaveLength(1);
    const [item] = inputs;
    if (!item) throw Error("missing queued input");
    const { settleTransportReceipt } = await import("@/server/engine/input-transport");
    const attempt = await sendMachineInput(f, item);
    await f.db.transaction((tx) => settleTransportReceipt(tx, { ...attempt, verdict: "started" }));
  }
  async function sendMachineInput(
    f: Pick<Fixture, "taskId" | "db" | "connect">,
    item: typeof pendingAgentInputs.$inferSelect,
  ) {
    const current = await dispatchMachineInput(f, item);
    const guard = current?.dispatchGuard;
    if (guard?.kind !== "integration_input" || guard.attempt?.phase !== "possible_send")
      throw Error("Missing guarded send: " + JSON.stringify(guard));
    return guard.attempt;
  }
  async function dispatchMachineInput(
    f: Pick<Fixture, "taskId" | "db" | "connect">,
    item: typeof pendingAgentInputs.$inferSelect,
    beforeFence?: () => Promise<void>,
    expectClaim = false,
    frames?: string[],
  ) {
    const { deferredPostCommitWork } =
      await import("@/server/task-state/effects/deferred-dispatch");
    const { dispatchPendingInputsForAgent } = await import("@/server/engine/delivery");
    const runtimeId = await f.connect();
    await f.db
      .update(agents)
      .set({ runtimeId, state: "idle", pid: 42, turnIncarnationId: randomUUID() })
      .where(eq(agents.id, item.targetAgentId));
    await f.db
      .update(taskEffects)
      .set({ state: "succeeded" })
      .where(eq(taskEffects.taskId, f.taskId));
    const original = vi.mocked(sendRuntimeCommand).getMockImplementation();
    const socket = vi.fn();
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      if (args[1].type === "ProviderOp" && original) return original(...args);
      if ((beforeFence || frames) && args[1].type === "SendInput") {
        const fence = args[6];
        if (!fence) throw Error("missing send fence");
        const text = args[1].text;
        args[6] = () =>
          fence(() => {
            if (frames) frames.push(text);
            else socket();
          });
      }
      return acceptRuntimeCommand(...args);
    });
    const dispatch = deferredPostCommitWork.run([], () =>
      dispatchPendingInputsForAgent(reader.db, item.targetAgentId, {
        throwOnDirectFailure: true,
        onClaimCommitted: beforeFence,
      }),
    );
    if (beforeFence && expectClaim) {
      const { PendingInputPreDispatchStaleError } = await import("@/server/engine/delivery");
      await expect(dispatch).rejects.toBeInstanceOf(PendingInputPreDispatchStaleError);
    } else await dispatch;
    const [current] = await f.db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.id, item.id));
    expect(socket).not.toHaveBeenCalled();
    return current;
  }
  function mockAppMint() {
    vi.spyOn(getForgeTokenMinter(), "mintInstallationToken").mockResolvedValue({
      token: "synthetic-installation",
      expiresAt: new Date(Date.now() + 3600000),
      permissions: {
        metadata: "read",
        contents: "write",
        pull_requests: "write",
        actions: "read",
        statuses: "read",
        checks: "read",
        workflows: "write",
      },
      repositoryIds: [41],
      repositorySelection: "selected",
    });
  }

  it.each(["uninstalled", "suspended"] as const)(
    "native CI App-only recipient %s before enqueue and at dispatch",
    async (state) => {
      const f = await pinnedFixture("github", { appReader: true });
      await f.activate();
      mockAppMint();
      const { ci } = machine();
      const poll = async (outcome: "failure" | "success") => {
        await f.demand();
        const c = await f.claim();
        f.replies.push(inventory(outcome));
        await ci.complete(c, await ci.run(c));
      };
      await poll("failure");
      const { db } = f;
      const inputs = async () =>
        (await db.select().from(pendingAgentInputs)).filter((i) => i.integrationDeliveryId);
      const deliveries = () => db.select().from(integrationInboxDeliveries);
      const [app] = await db
        .select()
        .from(accountIntegrations)
        .where(eq(accountIntegrations.id, "99"));
      if (!app) throw Error("missing original App");
      await writer.query(
        "delete from account_integration_projects where account_integration_id=$1",
        [f.baseline.integrationId],
      );
      const disable = async () => {
        if (state === "uninstalled") {
          const { createFakeGithubApp, stubFakeGithubAppEnv } =
            await import("../helpers/fake-github-app");
          const { syncInstallation } = await import("@/server/git/github-app/installation-sync");
          const { currentBinding } = await import("@/server/git/github-app/installation-binding");
          const binding = () => db.transaction((tx) => currentBinding(tx, "99"));
          const original = await binding();
          expect(original).toMatchObject({ accountId, integrationId: app.id });
          stubFakeGithubAppEnv(vi.stubEnv);
          const github = createFakeGithubApp();
          expect(
            await syncInstallation(db, {
              installationId: 99,
              trigger: "lifecycle",
              github: github.deps,
            }),
          ).toMatchObject({ kind: "uninstalled", integrationId: app.id });
          expect(await binding()).toEqual(original);
        } else {
          await writer.query(
            "update account_integrations set config=jsonb_set(config,'{suspendedAt}',to_jsonb(now())) where id='99'",
          );
        }
        expect(
          await prepareForgeRemoteAuthority(db, {
            accountId,
            remoteId: f.remoteId,
            projectId: f.projectId,
          }),
        ).toBeNull();
      };
      const restore = async () => {
        if (state === "uninstalled") {
          const { bumpCredentialEpoch } = await import("@/server/external-failure");
          await db.transaction((tx) => bumpCredentialEpoch(tx, accountId, "app:99"));
        }
        await db
          .update(accountIntegrations)
          .set({
            disabledAt: null,
            disabledReason: null,
            healthError: null,
            coverage: app.coverage,
            config: app.config,
          })
          .where(eq(accountIntegrations.id, "99"));
      };
      const view = await watchCi(f);
      expect(view.initial?.ciOutcomeHandoff?.stage).toBe("sending");
      await disable();
      await machine().drain();
      expect(await inputs()).toHaveLength(0);
      if (state === "uninstalled") {
        expect(await deliveries()).toMatchObject([{ status: "settled", decision: "ignored" }]);
        expect(view.frames.at(-1)?.entity).toMatchObject({ ciOutcomeHandoff: null });
        expect((await db.select().from(integrationInbox))[0]?.accessTarget.frozen).toMatchObject({
          recipients: [{ disposition: "stale" }],
        });
        await restore();
        await poll("success");
        await poll("failure");
      } else {
        expect(await deliveries()).toMatchObject([{ status: "pending" }]);
        await restore();
      }
      await machine().drain();
      const [item] = await inputs();
      if (!item) throw Error("missing live input");
      await disable();
      if (state === "uninstalled") {
        const frames: string[] = [];
        expect(await dispatchMachineInput(f, item, undefined, false, frames)).toBeUndefined();
        expect(frames).toEqual([]);
        expect(await inputs()).toHaveLength(0);
        expect(await deliveries()).toContainEqual(
          expect.objectContaining({
            id: item.integrationDeliveryId,
            status: "settled",
            decision: "ignored",
          }),
        );
        await restore();
        await poll("success");
        await poll("failure");
        await machine().drain();
        expect((await inputs())[0]?.id).not.toBe(item.id);
      } else {
        await expect(dispatchMachineInput(f, item)).rejects.toThrow(
          "installation_temporarily_unavailable",
        );
        expect(await inputs()).toMatchObject([{ id: item.id, dispatchClaimedAt: null }]);
        await restore();
      }
      await consumeMachineInput(f);
      expect(await inputs()).toHaveLength(0);
      expect((await deliveries()).filter((d) => d.decision === "followup")).toHaveLength(1);
    },
  );

  it.each(["before enqueue", "queued"] as const)(
    "native CI disconnect during App suspension retires the recipient (%s)",
    async (timing) => {
      const { disconnectRemoteForgeAutomation } =
        await import("@/server/integrations/forge/automation");
      const f = await pinnedFixture("github", { appReader: true });
      await f.activate();
      mockAppMint();
      const { ci } = machine();
      await f.demand();
      const claim = await f.claim();
      f.replies.push(inventory("failure"));
      await ci.complete(claim, await ci.run(claim));
      const ref = { accountId, projectId: f.projectId, remoteId: f.remoteId };
      const grant = await prepareForgeRemoteAuthority(f.db, ref);
      if (grant?.anchor.kind !== "github_app") throw Error("missing original App");
      const view = await watchCi(f);
      expect(view.initial?.ciOutcomeHandoff?.stage).toBe("sending");
      if (timing === "queued") await machine().drain();
      await writer.query(
        "delete from account_integration_projects where account_integration_id=$1",
        [f.baseline.integrationId],
      );
      await writer.query(
        "update account_integrations set config=jsonb_set(config,'{suspendedAt}',to_jsonb(now())) where id='99'",
      );
      expect(await prepareForgeRemoteAuthority(f.db, ref)).toBeNull();
      const frames: string[] = [];
      const [item] = (await f.db.select().from(pendingAgentInputs)).filter(
        (i) => i.integrationDeliveryId,
      );
      if (timing === "queued") {
        if (!item) throw Error("missing queued recipient");
        await f.db.insert(pendingAgentInputs).values({
          id: ulid(),
          taskId: f.taskId,
          targetAgentId: item.targetAgentId,
          kind: "review_notice",
          payload: "next coordinator message",
          createdAt: new Date(item.createdAt.getTime() + 1),
        });
        await expect(dispatchMachineInput(f, item, undefined, false, frames)).rejects.toThrow(
          "installation_temporarily_unavailable",
        );
        expect(frames).toEqual([]);
      } else {
        expect(item).toBeUndefined();
        await machine().drain();
        expect(await f.db.select().from(pendingAgentInputs)).toHaveLength(0);
      }
      expect(await f.db.select().from(integrationInboxDeliveries)).toMatchObject([
        { status: "pending" },
      ]);
      const result = await disconnectRemoteForgeAutomation(
        f.db,
        { ...ref, expectedEpoch: grant.activationEpoch },
        actorUserId,
      );
      expect(result.epoch).not.toBe(grant.activationEpoch);
      if (item)
        expect(await dispatchMachineInput(f, item, undefined, false, frames)).toBeUndefined();
      else {
        await machine().drain();
        expect(await f.db.select().from(pendingAgentInputs)).toHaveLength(0);
      }
      expect(frames).toEqual(timing === "queued" ? ["next coordinator message"] : []);
      expect(await f.db.select().from(integrationInboxDeliveries)).toMatchObject([
        { status: "settled", decision: "ignored" },
      ]);
      expect((await f.db.select().from(integrationInbox))[0]?.accessTarget.frozen).toMatchObject({
        recipients: [{ disposition: "stale" }],
      });
      expect(view.frames.at(-1)?.entity).toMatchObject({ ciOutcomeHandoff: null });
    },
  );
  it.each(["refresh", "reconnect"] as const)("native CI App grant after %s", async (change) => {
    const f = await pinnedFixture("github", { appReader: true });
    await f.activate();
    await f.attempt();
    mockAppMint();
    const { ci } = machine();
    const c = await f.claim();
    f.replies.push(inventory("failure"));
    await ci.complete(c, await ci.run(c));
    await machine().drain();
    const [item] = (await f.db.select().from(pendingAgentInputs)).filter(
      (r) => r.integrationDeliveryId,
    );
    if (!item) throw Error("missing queued App recipient");
    const [source] = await f.db.select().from(integrationInbox);
    expect(source?.accessTarget.frozen).toMatchObject({
      recipients: [
        { grant: { authority: { anchor: { kind: "github_app", integrationId: "99" } } } },
      ],
    });
    await writer.query(
      `update account_integrations set lifecycle_revision=lifecycle_revision+1, coverage=coverage||'[{"repoId":"199","key":"team/else","fullName":"team/else"}]'::jsonb where id='99'`,
    );
    if (change === "refresh") await consumeMachineInput(f);
    else {
      const { bumpCredentialEpoch } = await import("@/server/external-failure");
      await f.db.transaction((tx) => bumpCredentialEpoch(tx, accountId, "app:99"));
      expect(await dispatchMachineInput(f, item)).toBeUndefined();
    }
    expect(await f.db.select().from(integrationInboxDeliveries)).toMatchObject([
      { status: "settled", decision: change === "refresh" ? "followup" : "ignored" },
    ]);
  });
  it("native CI replacement before socket cannot adopt a queued grant", async () => {
    const f = await pinnedFixture();
    await f.activate();
    await f.attempt();
    const { ci } = machine();
    const claim = await f.claim();
    f.replies.push(inventory("failure"));
    await ci.complete(claim, await ci.run(claim));
    await machine().drain();
    const [item] = (await f.db.select().from(pendingAgentInputs)).filter(
      (i) => i.integrationDeliveryId,
    );
    if (!item) throw Error("missing queued recipient");
    const replace = vi.fn(async () => {
      await replaceGitPat(f.db, { ...f.baseline, token: await sign(REPLACEMENT) });
      expect(
        await prepareForgeRemoteAuthority(f.db, {
          accountId,
          remoteId: f.remoteId,
          projectId: f.projectId,
        }),
      ).not.toBeNull();
    });
    const read = () => f.db.select().from(integrationInboxDeliveries);
    {
      const gate = vi.fn(async () => {
        expect(
          (
            await f.db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, item.id))
          )[0]?.dispatchGuard,
        ).toMatchObject({ attempt: { phase: "pre_frame" } });
        await replace();
      });
      expect(await dispatchMachineInput(f, item, gate, true)).toBeUndefined();
      expect(gate).toHaveBeenCalledTimes(1);
    }
    expect(replace).toHaveBeenCalledOnce();
    expect(await read()).toMatchObject([{ status: "settled", decision: "ignored" }]);
    expect((await f.db.select().from(integrationInbox))[0]?.accessTarget.frozen).toMatchObject({
      recipients: [{ disposition: "stale" }],
    });
  });
  it("native shared CI clears resident sending only on committed final verdict (replace before drain: false)", async () => {
    const a = await pinnedFixture(),
      b = await pinnedFixture("github", { otherToken: true });
    await a.activate();
    await b.activate();
    await a.attempt();
    await b.attempt();
    const { ci } = machine();
    const c = await b.claim();
    b.replies.push(inventory("failure"));
    await ci.complete(c, await ci.run(c));

    await machine().drain();
    const inputs = (await a.db.select().from(pendingAgentInputs)).filter(
      (i) => i.integrationDeliveryId,
    );
    expect(inputs).toHaveLength(2);
    const { settleTransportReceipt } = await import("@/server/engine/input-transport");
    const attempts = [];
    for (const f of [b, a]) {
      const item = inputs.find((i) => i.taskId === f.taskId);
      if (!item) throw Error("missing live input");
      attempts.push(await sendMachineInput(f, item));
    }
    await writer.query(
      "update account_integrations set config=jsonb_set(config,'{expiresAt}',to_jsonb('2000-01-01T00:00:00.000Z'::text)) where id=$1",
      [a.baseline.integrationId],
    );
    expect(
      await prepareForgeRemoteAuthority(a.db, {
        accountId,
        projectId: a.projectId,
        remoteId: a.remoteId,
      }),
    ).toBeNull();
    const views = [await watchCi(a), await watchCi(b)];
    for (const v of views) expect(v.initial?.ciOutcomeHandoff?.stage).toBe("sending");
    const last = attempts.pop();
    if (!last) throw Error("no verdict");
    for (const attempt of attempts)
      await b.db.transaction((tx) =>
        settleTransportReceipt(tx, { ...attempt, verdict: "started" }),
      );
    const finish = (rollback: boolean) =>
      a.db.transaction(async (tx) => {
        await settleTransportReceipt(tx, { ...last, verdict: "started" });
        if (rollback) throw Error("rollback final verdict");
      });
    await expect(finish(true)).rejects.toThrow("rollback final verdict");
    for (const v of views) {
      expect(v.frames.some((frame) => frame.entity?.ciOutcomeHandoff === null)).toBe(false);
      expect((await v.fresh())?.ciOutcomeHandoff?.stage).toBe("sending");
    }
    await finish(false);
    for (const v of views)
      expect(v.frames.at(-1)?.entity).toMatchObject({ ciOutcomeHandoff: null });
    expect(await a.db.select().from(integrationInboxDeliveries)).toMatchObject([
      { status: "settled", decision: "followup" },
    ]);
  });
  it("shared CI verdict bypasses a deleting first recipient during restart (started)", async () => {
    const verdict = "started";
    const first = await pinnedFixture();
    const second = await pinnedFixture("github", { otherToken: true });
    for (const f of [first, second]) {
      await f.activate();
      await f.attempt();
    }
    const m = machine();
    const c = await second.claim();
    second.replies.push(inventory("failure"));
    await m.ci.complete(c, await m.ci.run(c));
    const { machineReceiptSchema } = await import("@/server/integrations/forge/machine-progress");
    const [row] = await first.db.select().from(integrationInbox);
    if (!row) throw Error("missing shared verdict");
    const recipients = machineReceiptSchema.parse(row.accessTarget.frozen).recipients;
    const [a, b] = recipients[0]?.taskId === first.taskId ? [first, second] : [second, first];
    expect(recipients).toMatchObject([
      { taskId: a.taskId, disposition: "pending" },
      { taskId: b.taskId, disposition: "pending" },
    ]);
    const delivery = () =>
      first.db
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.inboxId, row.id));
    const inputs = async () =>
      (await b.db.select().from(pendingAgentInputs)).filter((i) => i.integrationDeliveryId);
    expect(await inputs()).toEqual([]);
    await writer.query(
      "update projects set canvas_deletion_started_at=clock_timestamp() where id=$1",
      [a.projectId],
    );
    await holder.query("begin");
    try {
      await holder.query("select id from tasks where id=$1 for update", [a.taskId]);
      // Restart refreshes inventory before draining the committed verdict.
      second.replies.push(inventory("failure"));
      await m.restart();
      expect((await b.read()).inventoryStatus).toBe("failed");
      const [input] = await inputs();
      if (!input) throw Error("missing surviving input");
      expect(await inputs()).toMatchObject([{ taskId: b.taskId }]);
      expect(await delivery()).toMatchObject([
        { id: input.integrationDeliveryId, status: "pending", decision: null },
      ]);
      const sent = await sendMachineInput(b, input);
      await m.drain();
      expect(await inputs()).toMatchObject([{ id: input.id, deliveryAttemptId: sent.attemptId }]);
      const { settleTransportReceipt } = await import("@/server/engine/input-transport");
      await b.db.transaction((tx) => settleTransportReceipt(tx, { ...sent, verdict }));
      expect(await inputs()).toEqual([]);
      expect(await delivery()).toMatchObject([{ status: "pending", decision: null }]);
    } finally {
      await holder.query("rollback");
    }
    {
      const { drainMachine } = await import("@/server/integrations/forge/machine-deletion");
      await b.db.transaction((tx) => drainMachine(tx, accountId, [a.projectId]));
    }
    await m.drain();
    second.replies.push(inventory("failure"));
    await m.restart();
    expect(await inputs()).toEqual([]);
    expect(await delivery()).toMatchObject([{ status: "settled", decision: "followup" }]);
  });

  it.each(["unsent", "started", "served-first"] as const)(
    "shared machine dispatch and project deletion: %s",
    async (mode) => {
      const { settleTransportReceipt } = await import("@/server/engine/input-transport");
      const delivery = await import("@/server/engine/delivery");
      const wake = vi.spyOn(delivery, "ensurePendingInputsDrainableForTask");
      const a = await pinnedFixture();
      const loop = await a.activate();
      const b = await pinnedFixture("github", { otherToken: true });
      await b.activate();
      await a.attempt();
      await b.attempt();
      const { ci } = machine();
      const c = await b.claim();
      b.replies.push(inventory("failure"));
      await ci.complete(c, await ci.run(c));
      await machine().drain();
      const inputs = async () =>
        (await b.db.select().from(pendingAgentInputs)).filter((row) => row.integrationDeliveryId);
      const items = await inputs();
      const first = items.find((row) => row.taskId === a.taskId),
        second = items.find((row) => row.taskId === b.taskId);
      if (!first || !second || !first.integrationDeliveryId) throw Error("missing inputs");
      expect(first.integrationDeliveryId).toBe(second.integrationDeliveryId);
      expect(wake.mock.calls.map(([, id]) => id).sort()).toEqual([a.taskId, b.taskId].sort());
      wake.mockRestore();
      const deliveryId = first.integrationDeliveryId;
      const read = async () =>
        (
          await b.db
            .select()
            .from(integrationInboxDeliveries)
            .where(eq(integrationInboxDeliveries.id, deliveryId))
        )[0];
      const attempt = mode === "unsent" ? null : await sendMachineInput(a, first);
      await a.revise(loop.id);
      await machine().drain();
      expect((await inputs()).map((i) => i.id).sort()).toEqual(items.map((i) => i.id).sort());
      expect((await read())?.status).toBe("pending");
      if (attempt && mode === "served-first")
        await a.db.transaction((tx) =>
          settleTransportReceipt(tx, { ...attempt, verdict: "started" }),
        );
      await noWorkspace(a.taskId);
      const remove = () =>
        repositoryDeletionProcedures(a.db)
          .project.createCaller(callerContext(a.db, actorUserId))
          .deleteForAccount({ accountId, id: a.projectId });
      const uncertain = mode === "started";
      expect((await remove()).status).toBe(uncertain ? "deleting" : "deleted");
      if (!uncertain) expect(await read()).toMatchObject({ status: "pending", dueAt: null });
      const other = await sendMachineInput(b, second);
      await b.db.transaction((tx) =>
        settleTransportReceipt(tx, {
          ...other,
          verdict: mode === "unsent" ? "started" : "dropped",
        }),
      );
      if (attempt && uncertain) {
        await b.db.transaction((tx) =>
          settleTransportReceipt(tx, { ...attempt, incarnation: randomUUID(), verdict: "started" }),
        );
        expect((await read())?.status).toBe("pending");
        expect(await inputs()).toMatchObject([
          { id: first.id, deliveryAttemptId: attempt.attemptId },
        ]);
        await b.db.transaction((tx) => settleTransportReceipt(tx, { ...attempt, verdict: mode }));
        await writer.query(
          "update hard_deletion_requests set due_at=to_timestamp(1),retry_not_before=null",
        );
        expect((await remove()).status).toBe("deleted");
      }
      await b.db.transaction((tx) => settleTransportReceipt(tx, { ...other, verdict: "started" }));
      expect(await inputs()).toEqual([]);
      expect(await read()).toMatchObject({
        status: "settled",
        decision: "followup",
      });
    },
  );
  const noWorkspace = async (taskId: string) => {
    // The pinned fixture also seeds scalar hook demand, outside the remote pipeline.
    for (const table of ["project_hook_reconciles", "project_webhook_reconciles"])
      await writer.query(
        `delete from ${table} where project_id=(select project_id from tasks where id=$1)`,
        [taskId],
      );
    await writer.db
      .update(agents)
      .set({
        worktreePath: "",
        runtimeId: null,
        pid: null,
        sessionId: null,
        turnIncarnationId: null,
      })
      .where(eq(agents.taskId, taskId));
  };
  async function underSiblingGrant(f: Fixture, run: () => Promise<void>) {
    const sibling = randomUUID();
    await f.db.insert(projects).values({ id: sibling, slug: sibling, accountId });
    await f.db
      .insert(accountIntegrationProjects)
      .values({ accountId, projectId: sibling, accountIntegrationId: f.baseline.integrationId });
    const held = await env.session("unrelated credential grant");
    await held.query("begin");
    try {
      expect(
        await held.query(
          "select project_id from account_integration_projects where project_id=$1 for update",
          [sibling],
        ),
      ).toHaveLength(1);
      await run();
    } finally {
      await held.query("rollback");
    }
  }

  it("hosted pinned CI signed failure drains through physical input under sibling grant", async () => {
    const f = await pinnedFixture("gitlab");
    await f.activate();
    await f.attempt();
    const send = await signedPipeline(f);
    expect(await f.db.$count(integrationInbox)).toBe(0);
    const before = (await f.read()).demandRevision;
    await underSiblingGrant(f, async () => {
      expect((await send(15)).status).toBe(200);
      const m = machine();
      const { recoverMachineFacts } =
        await import("@/server/integrations/forge/staged-repository-facts");
      await recoverMachineFacts(f.db);
      expect((await f.read()).demandRevision).toBeGreaterThan(before);
      f.replies.push(pipeline(15, 503, "failure", "tests"));
      await m.drain();
      // A revision bump alone must not retire an unchanged machine winner.
      await writer.query(
        "update account_integrations set access_revision=access_revision+1 where id=$1",
        [f.baseline.integrationId],
      );
      await consumeMachineInput(f);
      expect(
        (await f.db.select().from(integrationInbox))
          .filter((i) => i.connectionKey === "forge_machine:ci:v1")
          .map((i) => i.accessTarget.frozen),
      ).toMatchObject([{ recipients: [{ disposition: "served" }] }]);
    });
  });

  async function linkDesignation(f: Fixture) {
    return armLinkedPublication(writer, accountId, f.taskId, GITLAB_REPO);
  }

  it("bounded Forge MR refusal opens only possible target readers on the same credential", async () => {
    const f = await pinnedFixture("gitlab");
    await f.push(sha);
    const { instrumentPostgresPool } = await import("../helpers/postgres");
    const selection = (q: string) =>
      /AS id FROM "forge_ci_head_states".*account_id.*IS NOT NULL OR/i.test(q);
    const recorder = instrumentPostgresPool(reader.db.$client, { captureParameters: selection });
    f.hooks.denyMr = true;
    try {
      recorder.start();
      expect(await f.run()).toMatchObject({ retryLastError: "external_cause_blocked" });
    } finally {
      recorder.stop();
      recorder.restore();
    }
    expect(f.sends).toEqual(["getPullRequestTarget"]);
    const query = recorder.queries.find((q) => selection(q.sql));
    if (!query) throw Error("missing access propagation");
    const candidates = () => writer.query(query.sql, query.parameters);
    await writer.query("update forge_ci_head_states set due_at=now() where id=$1", [f.id]);
    expect(await candidates()).toEqual([{ id: f.id }]);
    await armFixtureRequest(f);
    const { publication } = await f.attempt();
    await writer.query("update artifacts set ref_data=ref_data-'providerId' where id=$1", [
      f.artifactId,
    ]);
    expect(await candidates()).toEqual([]);
    await f.db.delete(artifacts).where(eq(artifacts.id, f.artifactId));
    await f.db.delete(resultAttemptPublications);
    expect(await candidates()).toEqual([]);
    await f.db.insert(resultAttemptPublications).values(publication);
    const request = await linkDesignation(f);
    expect(await candidates()).toEqual([{ id: f.id }]);
    await writer.query(
      `update integration_inbox i set access_target=jsonb_set(i.access_target,'{frozen,status}','"retargeted"')
      from integration_inbox_deliveries d where d.id=$1 and d.inbox_id=i.id`,
      [request],
    );
    expect(await candidates()).toEqual([]);
  });

  it("bounded Forge reached access refusal excludes other repositories", async () => {
    const f = await pinnedFixture();
    await writer.query("update forge_ci_head_states set due_at=to_timestamp(1)");
    const { instrumentPostgresPool } = await import("../helpers/postgres");
    const recorder = instrumentPostgresPool(reader.db.$client, {
      captureParameters: (q) =>
        /AS id FROM "forge_ci_head_states".*account_id.*IS NOT NULL OR/i.test(q),
    });
    f.replies.push(denied);
    try {
      recorder.start();
      expect(await machineTick("ci")).toHaveLength(1);
      expect(await f.read()).toMatchObject({ retryLastError: "external_cause_blocked" });
    } finally {
      recorder.stop();
      recorder.restore();
    }
    const query = recorder.queries.find((q) =>
      /AS id FROM "forge_ci_head_states".*account_id.*IS NOT NULL OR/i.test(q.sql),
    );
    if (!query) throw Error("missing access propagation");
    for (const size of [100, 10000]) {
      await writer.query(
        `insert into forge_ci_head_states(account_id,provider,host,forge_repo_id,head_sha,authority,project_ids,due_at)
      select account_id,provider,host,'other-'||n,head_sha,jsonb_set(authority,'{repository,id}',to_jsonb('other-'||n)),project_ids,now()
      from forge_ci_head_states cross join generate_series(1,$1::int)n where id=$2 on conflict do nothing`,
        [size, f.id],
      );
      await writer.query("analyze forge_ci_head_states");
      const [row] = await writer.query<import("../helpers/postgres-plan").ExplainRow>(
        "explain (analyze,buffers,format json) " + query.sql,
        query.parameters,
      );
      // Each candidate invokes a locked owner recheck.
      console.info("Forge propagation", {
        size,
        owners: row?.["QUERY PLAN"][0]?.Plan["Actual Rows"],
      });
      expect(row?.["QUERY PLAN"][0]?.Plan["Actual Rows"]).toBe(0);
    }
  });
  it.each([100, 10000])(
    "bounded Forge no-hint sibling recovery among %i blocked heads",
    async (size) => {
      const a = await pinnedFixture();
      const b = await pinnedFixture("github", { otherToken: true });
      const row = await integrationRow(b.baseline.integrationId);
      if (!row) throw Error("missing reader");
      await b.db
        .update(accountIntegrations)
        .set({
          config: { ...gitPatConfigSchema.parse(row.config), expiresAt: new Date(0).toISOString() },
        })
        .where(eq(accountIntegrations.id, row.id));
      b.replies.push(denied);
      expect(await b.run()).toMatchObject({
        retryLastError: "external_cause_blocked",
        dueAt: null,
      });
      const blocked = await a.read();
      await writer.query(
        `insert into forge_ci_head_states(account_id,provider,host,forge_repo_id,head_sha,authority,project_ids,retry_last_error,retry_gave_up_at)
    select account_id,provider,host,'other-'||n,md5(n::text)||'12345678',authority,project_ids,retry_last_error,retry_gave_up_at from forge_ci_head_states cross join generate_series(1,$1::int)n where id=$2`,
        [size, blocked.id],
      );
      await writer.query(
        "create index probe_blocked_repo on forge_ci_head_states(account_id,provider,host,forge_repo_id,id) where retry_last_error='external_cause_blocked' and due_at is null and claim_token is null; analyze forge_ci_head_states",
      );
      expect(await machineTick("ci")).toEqual([]);
      const cost = await machinePlans(writer, () =>
        b.db.transaction(async (tx) => {
          await tx
            .update(accountIntegrations)
            .set({ config: row.config })
            .where(eq(accountIntegrations.id, row.id));
          await accessChanged(tx, { ...blocked, projectId: b.projectId, remoteId: b.remoteId });
        }),
      );
      expect(cost.blocked).toBeLessThan(200);
      expect((await b.read()).dueAt).not.toBeNull();
      expect(await machineTick("ci")).toMatchObject([{ id: blocked.id }]);
      expect(await a.read()).toMatchObject({ inventoryStatus: "passed" });
      expect(
        (await b.db.select().from(externalFailureCauses)).some((c) => c.blockedAt !== null),
      ).toBe(true);
    },
  );

  it.each(
    [100, 10000].flatMap((size) => [
      { size, probes: false },
      { size, probes: true },
    ]),
  )(
    "bounded Forge reached CI FIFO, push, hints and expiry over $size unrelated rows (probes: $probes)",
    async ({ size, probes }) => {
      const f = await pinnedFixture();
      await f.activate();
      await f.attempt();
      await f.push(sha);
      await writer.query(
        `insert into git_push_requests(id,task_id,project_id,coordinator_agent_id,runtime_id,repo_url,git_provider,forge_repo_id,default_branch,branch,origin,timeout_seconds,state,head_sha,deadline_at,completed_at,created_at)
    select 'earlier-'||n,task_id,project_id,coordinator_agent_id,runtime_id,repo_url,git_provider,forge_repo_id,default_branch,branch,origin,timeout_seconds,state,md5(n::text)||'12345678',deadline_at,completed_at,to_timestamp(0)
    from git_push_requests cross join generate_series(1,$1::int)n where task_id=$2`,
        [size, f.taskId],
      );
      await machineHistory(writer, accountId, size);
      // These inputs are already owned by other coordinators. They remain pending
      // for FIFO and retention but cannot compete for delivery slots.
      await writer.query(
        `with handed_off as (
        insert into integration_inbox(account_id,provider,connection_key,occurrence_id,payload_hash,event_class,event_type,actor,envelope,payload,access_target,received_at,created_at)
        select $1,'github','forge_machine:ci:v1',n::text,'hash','provider_state_fact','forge_machine:ci:v1','{}','{}','{}',
        jsonb_build_object('frozen',jsonb_build_object('mode','pinned_machine','head','other-'||n,'recipients',jsonb_build_array(
        jsonb_build_object('taskId','unrelated-'||n,'inputId','queued-'||n,'disposition','pending')))),now(),to_timestamp(1)
        from generate_series(1,$2::int)n returning id,account_id)
        insert into integration_inbox_deliveries(account_id,inbox_id,due_at,machine_kind)
        select account_id,id,null,'ci' from handed_off`,
        [accountId, size],
      );
      await writer.query(
        "analyze git_push_requests;analyze integration_inbox;analyze integration_inbox_deliveries",
      );
      const head = await f.read();
      async function probe() {
        const { lockedCiTask } = await import("@/server/integrations/forge/ci-pinned-owners");
        await reader.db.transaction(async (tx) => {
          expect(await lockedCiTask(tx, f.taskId, sha)).toBeTruthy();
          expect(await signedHints(tx, { ...head, provider: "gitlab" })).toEqual([]);
        });
      }
      if (probes) await writer.query(machineProbes);
      await writer.query("update forge_ci_head_states set due_at=to_timestamp(1)");
      f.replies.push(inventory("failure"));
      const visits = await machinePlans(reader, async () => {
        await probe();
        expect(await machineTick("ci")).toHaveLength(1);
        expect(await machineTick("delivery")).toHaveLength(1);
        expect(await machineTick("delivery")).toHaveLength(0);
        await writer.query(
          "update task_states set phase='closed', outcome='abandoned',closure_cause='user',finished_at=now() where task_id=$1",
          [f.taskId],
        );
        const { sql } = await import("drizzle-orm");
        await reader.db.transaction((tx) =>
          machine().expireHead(
            tx,
            { keys: [f.id], created: "2001-01-01" },
            {
              now: sql`clock_timestamp()`,
              lock: () => Promise.resolve(true),
              delete: () => Promise.resolve(false),
            },
          ),
        );
      });
      console.info("Forge CI plans", { size, probes, visits });
      for (const key of ["fifo", "hints", "push", "expiry"]) {
        expect(visits[key], key).toBeDefined();
        if (probes && size > 100) expect(visits[key], key).toBeLessThan(200);
      }
    },
    60000,
  );

  it.each(
    [100, 10000].flatMap((size) => [
      { size, provider: "github" as const, designated: false },
      { size, provider: "gitlab" as const, designated: false },
      { size, provider: "gitlab" as const, designated: true },
    ]),
  )(
    "bounded Forge retries only the failed $provider poll with $size retained requests (past designations: $designated)",
    async ({ size, provider, designated }) => {
      const f = await pinnedFixture(provider);
      if (designated) {
        // Both PRs have the same number. Make the reviewed repository's PR newest.
        await writer.query("update artifacts set created_at=to_timestamp(1) where id=$1", [
          f.sibling,
        ]);
        await f.attempt();
        const { ensureDeliverableReviewFixture } = await import("../helpers/task-review-state");
        expect((await ensureDeliverableReviewFixture(f.db, f.taskId)).eligible).toBe(true);
      }
      const id = await armFixtureRequest(f);
      await writer.query(
        `with history as (
      insert into integration_inbox(account_id,task_id,provider,connection_key,occurrence_id,payload_hash,event_class,event_type,actor,envelope,payload,access_target,received_at)
      select i.account_id,i.task_id,i.provider,i.connection_key,'past-'||n,i.payload_hash,i.event_class,i.event_type,i.actor,i.envelope,
        case when $3 then i.payload || jsonb_build_object('artifactId',null,'designationId','old-'||n)
        else jsonb_set(i.payload,'{sha}',to_jsonb(md5(n::text)||'12345678')) end,i.access_target,i.received_at
      from integration_inbox i join integration_inbox_deliveries d on d.inbox_id=i.id
      cross join generate_series(1,$2::int)n where d.id=$1 returning id,account_id,task_id)
      insert into integration_inbox_deliveries(inbox_id,account_id,task_id,status,decision,settled_at,due_at,machine_kind)
      select id,account_id,task_id,'settled','ignored',now(),null,'request' from history`,
        [id, size, designated],
      );
      await writer.query("analyze integration_inbox;analyze integration_inbox_deliveries");
      const job = createForgeMachineJobs(reader.db, machine()).jobs.find(
        (j) => j.name === "forge-pinned-delivery",
      );
      if (!job) throw Error("missing delivery job");
      const [item] = await job.claim(reader.db, { limit: 1 });
      if (!item || item.id !== id) throw Error("missing request");
      f.hooks.before = () => Promise.reject(Error("request unavailable"));
      const { instrumentPostgresPool } = await import("../helpers/postgres");
      const writes = (q: string) => /^update "integration_inbox(_deliveries)?"/i.test(q);
      const card = (q: string) =>
        q.includes("current_request.occurrence_id") && q.includes("handoff_head.stage");
      const parked = (q: string) =>
        q.includes("review_anchor") && !q.includes("handoff_head.stage");
      const { recomputeTaskEntityFields } = await import("@/server/task-state/entity-recompute");
      const pending = () =>
        reader.db.transaction(
          async (tx) =>
            (
              await recomputeTaskEntityFields(tx, f.taskId, {
                entityFields: ["reviewChecksPending"],
                internalFields: [],
              })
            )?.entity.reviewChecksPending,
        );
      const recorder = instrumentPostgresPool(reader.db.$client, {
        captureParameters: (q) => writes(q) || card(q) || parked(q),
      });
      try {
        recorder.start();
        expect(await executeMachine(job, item)).toHaveProperty("retryable");
        if (designated) {
          await writer.query(
            `update artifacts a set ref_data=jsonb_set(ref_data,'{gitlabCiProof}',jsonb_build_object('head',h.id,'mr',a.pr_number,'requestId',a.ref_data->>'providerId','revision',h.demand_revision,'status','passed')) from forge_ci_head_states h where a.id=$1 and h.id=$2`,
            [f.artifactId, f.id],
          );
          expect(await pending()).toBe(true);
          await writer.query(
            "update integration_inbox i set access_target=jsonb_set(access_target,'{frozen,status}','\"mergeable\"') from integration_inbox_deliveries d where d.id=$1 and i.id=d.inbox_id",
            [id],
          );
          expect(await pending()).toBe(false);
        }
      } finally {
        recorder.stop();
        recorder.restore();
      }
      expect(
        await writer.query(
          "select status,claim_token,due_at>now() as retry from integration_inbox_deliveries where id=$1",
          [id],
        ),
      ).toEqual([{ status: "pending", claim_token: null, retry: true }]);
      const changes = recorder.queries.filter((q) => writes(q.sql));
      expect(changes.some((q) => q.sql.includes("gitlabCiProof"))).toBe(false);
      const retirement = changes.find((q) =>
        q.sql.includes("EXISTS (SELECT 1 FROM integration_inbox i"),
      );
      if (!retirement) throw Error("missing selected retirement check");
      const { nodes } = await import("../helpers/postgres-plan");
      const [plan] = await writer.query<import("../helpers/postgres-plan").ExplainRow>(
        "explain (analyze,buffers,format json) " + retirement.sql,
        retirement.parameters,
      );
      const root = plan?.["QUERY PLAN"][0]?.Plan;
      if (!root) throw Error("missing retirement plan");
      const visits = nodes(root)
        .filter((n) => n["Relation Name"]?.startsWith("integration_inbox"))
        .reduce(
          (sum, n) =>
            sum + (n["Actual Rows"] + (n["Rows Removed by Filter"] ?? 0)) * n["Actual Loops"],
          0,
        );
      console.info("Forge selected retirement", { size, visits });
      expect(visits).toBeLessThan(10);
      const handoff = recorder.queries.find((q) => card(q.sql));
      if (!handoff) throw Error("missing handoff recomputation");
      const review = recorder.queries.findLast((q) => parked(q.sql));
      if (designated && !review) throw Error("missing parked review");
      await probeRequestCard(
        writer,
        handoff,
        { size, provider, designated },
        designated ? review : undefined,
      );
    },
  );

  it("bounded Forge a slow request read leaves capacity for an expired sibling", async () => {
    const a = await pinnedFixture();
    const b = await pinnedFixture("github", { otherToken: true });
    const old = await armFixtureRequest(a);
    const later = await armFixtureRequest(b);
    await writer.query(
      "update integration_inbox_deliveries set due_at=null,claim_token=gen_random_uuid(),claim_until=to_timestamp(1) where id=$1",
      [later],
    );
    const gate = makeGate();
    b.hooks.before = async () => {
      b.hooks.before = undefined;
      gate.arrive();
      await gate.released;
    };
    const pending = machineTick("delivery");
    try {
      await awaitGateBeforeSettle(gate, pending, "first request");
      expect(await machineTick("deliveryLease")).toMatchObject([{ id: later }]);
      expect(b.sends).toEqual(["getPullRequest"]);
    } finally {
      gate.release();
      expect(await pending).toMatchObject([{ id: old }]);
    }
    expect(b.sends).toEqual(["getPullRequest", "getPullRequest"]);
    expect(await machineTick("deliveryLease")).toHaveLength(0);
  });

  it.each([
    [100, 100, 100],
    [10000, 10000, 10000],
    [100, 10, 100],
    [100, 100, 20],
    // PG18.7 can scan both full windows with a direct lease limit at this ratio.
    [100, 100, 10],
  ])(
    "bounded Forge machine ranges isolate %i unrelated rows with %i future deadlines and %i live leases",
    async (size, deadlines, leases) => {
      const f = await pinnedFixture();
      await deliveryBacklog(writer, accountId, size, deadlines, leases);
      async function probe(lane: "delivery" | "deliveryLease", label: string, id?: string) {
        const job = requestJobs().job(lane);
        const items = await measureDeliveryClaim(
          reader,
          size + " " + lane + " " + label,
          () => job.claim(reader.db, { limit: 1 }),
          id ? 1 : 0,
          label === "request" ? f.remoteId : undefined,
        );
        if (!id) {
          expect(items).toEqual([]);
          return;
        }
        expect(items).toMatchObject([{ id, source: "page" }]);
        const [item] = items;
        if (!item) throw Error("missing hit");
        const { instrumentPostgresPool } = await import("../helpers/postgres");
        const run = instrumentPostgresPool(reader.db.$client);
        try {
          run.start();
          expect(await executeMachine(job, item)).toEqual({ next: null });
        } finally {
          run.stop();
          run.restore();
        }
        expect(
          await measureDeliveryClaim(
            reader,
            size + " " + lane + " re-poll",
            () => job.claim(reader.db, { limit: 1 }),
            0,
          ),
        ).toEqual([]);
        console.info("Forge delivery execution", {
          size,
          lane,
          label,
          statements: run.queries.filter((q) => q.kind === "statement").length,
        });
      }
      await probe("delivery", "miss");
      await probe("deliveryLease", "miss");
      const id = await armFixtureRequest(f);
      for (const expired of [false, true]) {
        await readyPoll(id, expired);
        await probe(expired ? "delivery" : "deliveryLease", "wrong range");
        await probe(expired ? "deliveryLease" : "delivery", "request", id);
        expect(await pollState(id)).toMatchObject({
          token: null,
          lease: null,
          future: true,
          status: "pending",
        });
      }
      expect(f.sends).toEqual(["getPullRequest", "getPullRequest"]);
      await f.activate();
      await f.attempt();
      await writer.query("update forge_ci_head_states set due_at=to_timestamp(1)");
      f.replies.push(inventory("failure"));
      expect(await machineTick("ci")).toHaveLength(1);
      const [ci] = await writer.query<{ id: string }>(
        "select id from integration_inbox_deliveries where machine_kind='ci' and status='pending'",
      );
      if (!ci) throw Error("missing CI delivery");
      await readyPoll(ci.id);
      await probe("delivery", "ci", ci.id);
      expect(
        await writer.query(
          "select d.status,d.due_at from integration_inbox_deliveries d join pending_agent_inputs p on p.integration_delivery_id=d.id where d.id=$1",
          [ci.id],
        ),
      ).toEqual([{ status: "pending", due_at: null }]);
      await probe("delivery", "handed off");
    },
    60000,
  );
  it.each([false, true])(
    "bounded Forge continues a short request page (expired: %s)",
    async (expired) => {
      const a = await pinnedFixture();
      const b = await pinnedFixture("github", { otherToken: true });
      const first = await armFixtureRequest(a);
      const second = await armFixtureRequest(b);
      await deliveryBacklog(writer, accountId, 100, 100, 10);
      await readyPoll(first, expired);
      await readyPoll(second, expired);
      await writer.query(
        expired
          ? "update integration_inbox_deliveries set claim_until=to_timestamp(6) where id=$1"
          : "update integration_inbox_deliveries set due_at=to_timestamp(6) where id=$1",
        [second],
      );
      const lane = expired ? "deliveryLease" : "delivery";
      const job = requestJobs().job(lane);
      const claim = () => job.claim(reader.db, { limit: 1 });
      const [item] = await claim();
      if (!item) throw Error("missing first poll");
      expect(item).toMatchObject({ id: first, source: "page" });
      expect(await executeMachine(job, item)).toEqual({ next: null });
      expect(
        await measureDeliveryClaim(reader, lane + " continuation", claim, 1, b.remoteId, first),
      ).toMatchObject([{ id: second, source: "front" }]);
    },
  );

  it.each(["live", "replaced"] as const)(
    "bounded Forge releases an interrupted CI read after reconnect snapshot contention (%s lease)",
    async (lease) => {
      const f = await pinnedFixture();
      const { reconcileActiveAgents } =
        await import("@/server/task-state/seams/runtime-reconciliation");
      const { activeAgentsSignal } = await import("../helpers/runtime-signal");
      const { recoverMachineFacts } =
        await import("@/server/integrations/forge/staged-repository-facts");
      const { createHmac } = await import("node:crypto");
      const key = "test-check-secret";
      const url = await installCiHook(f, key);
      const { runtimeId } = await createTestRuntime(f.db, { accountId });
      const authority = registerStubRuntimeSocket(runtimeId);
      await connectTestRuntime(f.db, runtimeId, { session: authority });
      await setRuntimeStateStream(f.db, runtimeId, { epoch: TEST_STREAM_EPOCH, sequence: 0 });
      await f.db.update(tasks).set({ runtimeId }).where(eq(tasks.id, f.taskId));
      const incarnation = randomUUID();
      const [agent] = await f.db
        .update(agents)
        .set({ runtimeId, turnIncarnationId: incarnation, pid: 42 })
        .where(eq(agents.id, f.coordinatorId))
        .returning();
      if (!agent) throw Error("Missing reconnect owner");
      await writer.query("update forge_ci_head_states set due_at=to_timestamp(1) where id=$1", [
        f.id,
      ]);
      const m = machine();
      const job = createForgeMachineJobs(reader.db, m).jobs.find(
        (j) => j.name === "forge-pinned-ci",
      );
      if (!job) throw Error("Missing scheduled CI job");
      const [item] = await job.claim(reader.db, { limit: 1 });
      if (!item) throw Error("Missing initial observation");
      const snapshot = gateBeforeCommit(holder);
      let reconnect: ReturnType<typeof reconcileActiveAgents> | undefined;
      const run = m.ci.run;
      vi.spyOn(m.ci, "run").mockImplementationOnce(async (claim, scheduled) => {
        expect((await f.read()).claimToken).toBe(claim.fence.claimToken);
        reconnect = reconcileActiveAgents(snapshot.db, {
          runtimeId,
          authority,
          signal: activeAgentsSignal(
            [
              {
                agentId: String(agent.id),
                state: "working",
                pid: 42,
                executionGeneration: agent.executionGeneration,
                spawnIncarnationId: incarnation,
                turnEpoch: 0,
              },
            ],
            authority.connectionId,
          ),
        });
        await Promise.race([
          snapshot.entered,
          reconnect.then(() => {
            throw Error("Snapshot missed gate");
          }),
        ]);
        return run(claim, scheduled);
      });
      const body = JSON.stringify({
        repository: { id: 41, html_url: REPO },
        action: "completed",
        check_run: { id: 9, status: "completed", conclusion: "success", head_sha: sha },
      });
      const send = () =>
        m.receive(
          new Request(url, {
            method: "POST",
            body,
            headers: {
              "x-github-event": "check_run",
              "x-github-delivery": "reconnected-check",
              "x-hub-signature-256":
                "sha256=" + createHmac("sha256", key).update(body).digest("hex"),
            },
          }),
          { kind: "remote", projectId: f.projectId, remoteId: f.remoteId },
        );
      const retry = makeGate();
      using pause = vi.spyOn(contentionRetryClock, "sleep").mockImplementationOnce(() => {
        retry.arrive();
        return retry.released;
      });
      const pending = withSpentContentionBudget(() => executeMachine(job, item));
      let before: Awaited<ReturnType<typeof f.read>>;
      try {
        await awaitGateBeforeSettle(retry, pending, "interrupted CI settlement");
        expect(f.sends).toEqual(["readCommitChecks"]);
        expect(pause).toHaveBeenCalledOnce();
        snapshot.release();
        expect(await reconnect).toMatchObject({ accepted: true });
        const held = await f.read();
        expect(held.claimToken).toBeTruthy();
        expect(held).toMatchObject({
          coveredDemandRevision: null,
          inventoryStatus: null,
          generation: 0,
        });
        const response = await send();
        expect(await response.json()).toMatchObject({ status: "admitted" });
        await recoverMachineFacts(f.db);
        if (lease !== "live")
          await writer.query(
            "update forge_ci_head_states set claim_token='successor' where id=$1",
            [f.id],
          );
        before = await f.read();
        expect(before.demandRevision).toBeGreaterThan(held.demandRevision);
        expect(before.dueAt).toBeInstanceOf(Date);
      } finally {
        snapshot.release();
        retry.release();
        await Promise.all([pending, reconnect]);
      }
      expect(f.sends).toEqual(["readCommitChecks"]);
      const released = await f.read();
      if (lease !== "live") {
        expect(released).toEqual(before);
        return;
      }
      expect(released).toEqual({ ...before, claimToken: null, claimUntil: null });
      expect(await f.pr()).not.toHaveProperty("ci_build");
      const [next] = await job.claim(reader.db, { limit: 1 });
      if (!next) throw Error("Fresh signed check is buried");
      expect(await executeMachine(job, next)).toEqual({ next: null });
      expect(await f.read()).toMatchObject({
        claimToken: null,
        inventoryStatus: "passed",
        coveredDemandRevision: before.demandRevision,
        generation: 1,
      });
      expect(await f.pr()).toMatchObject({ ci_build: "success" });
      const settled = await f.read();
      expect(await (await send()).json()).toMatchObject({ status: "duplicate" });
      await recoverMachineFacts(f.db);
      expect(await f.read()).toEqual(settled);
      expect(await job.claim(reader.db, { limit: 1 })).toEqual([]);
      expect(f.sends).toEqual(["readCommitChecks", "readCommitChecks"]);
    },
  );

  async function lockFixtureTask(f: Fixture) {
    await holder.query("select id from tasks where id=$1 for no key update", [f.taskId]);
  }

  it.each(["ci", "delivery"] as const)(
    "pinned %s dispatches with its task held, then retries locked settlement",
    async (lane) => {
      const f = await pinnedFixture();
      f.hooks.mergeable = true;
      const id = lane === "ci" ? f.id : await armFixtureRequest(f);
      await writer.query("update forge_ci_head_states set due_at=to_timestamp(1) where id=$1", [
        f.id,
      ]);
      const m = machine();
      const job = must(
        createForgeMachineJobs(reader.db, m).jobs.find((j) => j.name === "forge-pinned-" + lane),
        lane,
      );
      const [item] = await job.claim(reader.db, { limit: 1 });
      if (!item) throw Error("missing item");
      expect(item).toMatchObject({ id });
      const steps = FORGE_MEASURED_BACKOFFS;
      using backoffs = gateContentionBackoffs(steps + 1);
      const counter = createSqlStatementCounter();
      const trace = instrumentPostgresPool(reader.db.$client, { observe: counter.observe });
      const expected = lane === "ci" ? "readCommitChecks" : "getPullRequest";
      const hold = async () => {
        await holder.query("begin");
        await lockFixtureTask(f);
      };
      const run = m.ci.run;
      using ci = vi.spyOn(m.ci, "run").mockImplementationOnce(async (...args) => {
        expect((await f.read()).claimToken).toBe(args[0].fence.claimToken);
        await hold();
        return run(...args);
      });
      try {
        if (lane === "delivery") await hold();
        const pending = executeMachine(job, item);
        try {
          await backoffs.wait(1, pending);
          counter.reset();
          for (let step = 1; step <= steps; step++) {
            backoffs.release(step);
            await backoffs.wait(step + 1, pending);
          }
          expectForgeProbeBudget(counter, steps);
          expect(f.sends).toEqual([expected]);
          expect(await f.pr()).not.toHaveProperty(lane === "ci" ? "ci_build" : "merge_conflict");
          counter.reset();
        } finally {
          await holder.query("rollback");
          backoffs.releaseAll();
          await Promise.allSettled([pending]);
        }
        expect(await pending).toEqual({ next: null });
      } finally {
        trace.restore();
        await holder.query("rollback");
      }
      expect(backoffs.sleep).toHaveBeenCalledTimes(steps + 1);
      if (lane === "ci") expect(ci).toHaveBeenCalledOnce();
      expect(f.sends).toEqual([expected]);
      if (lane === "ci") {
        expect(await f.read()).toMatchObject({
          generation: 1,
          inventoryStatus: "passed",
          claimToken: null,
        });
        expect(await f.pr()).toMatchObject({ ci_build: "success" });
      } else {
        expect(
          counter.queries.filter((q) =>
            /^update "integration_inbox" set "access_target" = jsonb_set/i.test(q.sql),
          ),
        ).toHaveLength(1);
        expect(
          await writer.query(
            "select i.access_target#>>'{frozen,status}' as verdict, d.claim_token from integration_inbox_deliveries d join integration_inbox i on i.id=d.inbox_id where d.id=$1",
            [id],
          ),
        ).toEqual([{ verdict: "mergeable", claim_token: null }]);
        expect(await f.pr()).toMatchObject({ merge_conflict: "false" });
      }
      expect(await job.claim(reader.db, { limit: 1 })).toEqual([]);
    },
  );

  async function captureScheduledSettlement(
    f: Fixture,
    lane: "ci" | "delivery",
    hold: () => Promise<void>,
    dispatchFixture = f,
  ) {
    const id = lane === "ci" ? f.id : await armFixtureRequest(f);
    await writer.query("update forge_ci_head_states set due_at=to_timestamp(1) where id=$1", [
      f.id,
    ]);
    const api = createForgeMachineJobs(reader.db, machine());
    const job = must(
      api.jobs.find((j) => j.name === `forge-pinned-${lane}`),
      lane,
    );
    const [item] = await job.claim(reader.db, { limit: 1 });
    expect(item).toMatchObject({ id });
    dispatchFixture.hooks.after = async () => {
      dispatchFixture.hooks.after = undefined;
      await holder.query("begin");
      await hold();
    };
    return {
      id,
      run: (signal?: AbortSignal) =>
        signal ? job.run(must(item, lane), signal) : executeMachine(job, must(item, lane)),
    };
  }

  it.each([
    { lane: "ci", loss: "replacement" },
    { lane: "ci", loss: "expiry" },
    { lane: "delivery", loss: "replacement" },
    { lane: "delivery", loss: "expiry" },
  ] as const)(
    "pinned $lane stops at the full guard after lease $loss with its task held",
    async ({ lane, loss }) => {
      const f = await pinnedFixture();
      const { id, run } = await captureScheduledSettlement(f, lane, () => lockFixtureTask(f));
      const table = lane === "ci" ? "forge_ci_head_states" : "integration_inbox_deliveries";
      const snapshot = () =>
        writer.query(
          lane === "ci"
            ? "select * from forge_ci_head_states where id=$1"
            : "select to_jsonb(d) delivery, i.access_target from integration_inbox_deliveries d join integration_inbox i on i.id=d.inbox_id where d.id=$1",
          [id],
        );
      const counter = createSqlStatementCounter();
      const trace = instrumentPostgresPool(reader.db.$client, { observe: counter.observe });
      using backoffs = gateContentionBackoffs(2);
      const pending = run();
      try {
        await backoffs.wait(1, pending);
        const held = await snapshot();
        await writer.query(
          `update ${table} set ${
            loss === "expiry" ? "claim_until=to_timestamp(1)" : "claim_token='successor'"
          } where id=$1`,
          [id],
        );
        const invalid = await snapshot();
        expect(invalid).not.toEqual(held);
        counter.reset();
        backoffs.release(1);
        expect(await backoffs.finishBefore(2, pending)).toEqual({ next: null });
        expect(counter.queries.map((q) => q.sql).join("\n")).toMatch(
          new RegExp(`select "[^"]+" from "${table}" where [^\n]*"claim_token"`, "i"),
        );
        expect(counter.counts().rollbacks).toBeGreaterThanOrEqual(1);
        expect(counter.queries.some((q) => isTaskRowLock(q.sql) && /nowait/i.test(q.sql))).toBe(
          false,
        );
        expect(await snapshot()).toEqual(invalid);
        expect(await f.pr()).not.toHaveProperty(lane === "ci" ? "ci_build" : "merge_conflict");
        expect(f.sends).toEqual([lane === "ci" ? "readCommitChecks" : "getPullRequest"]);
      } finally {
        await holder.query("rollback");
        backoffs.releaseAll();
        await Promise.allSettled([pending]);
        trace.restore();
      }
    },
  );

  it.each([
    "cadence",
    "task table",
    "non-task row",
    "free task with shared project",
    "abort",
  ] as const)("pinned CI settlement retries safely under %s", async (scenario) => {
    const f = await pinnedFixture();
    const { run } = await captureScheduledSettlement(f, "ci", async () => {
      if (scenario === "non-task row") {
        await holder.query("select id from artifacts where id=$1 for update", [f.artifactId]);
      } else await lockFixtureTask(f);
    });
    const counter = createSqlStatementCounter();
    using backoffs = gateContentionBackoffs(4);
    const controller = new AbortController();
    let abortOnProbe = false;
    const trace = instrumentPostgresPool(reader.db.$client, {
      observe(event) {
        counter.observe(event);
        if (abortOnProbe && event.type === "query-end" && event.query?.kind === "commit")
          controller.abort(new Error("cancelled after probe"));
      },
    });
    const pending = run(scenario === "abort" ? controller.signal : undefined);
    try {
      await backoffs.wait(1, pending);
      if (scenario === "free task with shared project") {
        await holder.query("rollback");
        await holder.query("begin");
        await holder.query("select id from projects where id=$1 for share", [f.projectId]);
      }
      if (scenario === "task table")
        await holder.query("lock table tasks in access exclusive mode");
      if (scenario === "cadence") backoffs.advance(4_000);
      counter.reset();
      abortOnProbe = scenario === "abort";
      backoffs.release(1);
      if (scenario === "abort") {
        expect(await backoffs.finishBefore(2, pending)).toEqual({ next: null });
        expect(controller.signal.aborted).toBe(true);
        expectForgeProbeBudget(counter, 1);
        expect(await f.read()).toMatchObject({ generation: 0, inventoryStatus: null });
      } else if (scenario === "free task with shared project") {
        expect(await backoffs.finishBefore(2, pending)).toEqual({ next: null });
        expect(counter.queries[2]?.sql).toMatch(/skip locked/i);
      } else {
        await backoffs.wait(2, pending);
        if (scenario === "cadence") {
          expectForgeProbeBudget(counter, 1);
          counter.reset();
          backoffs.advance(1_000);
          backoffs.release(2);
          await backoffs.wait(3, pending);
          expect(counter.counts()).toMatchObject({ rollbacks: 1 });
          expect(counter.queries.some((q) => isTaskRowLock(q.sql) && /nowait/i.test(q.sql))).toBe(
            true,
          );
          counter.reset();
          backoffs.release(3);
          await backoffs.wait(4, pending);
          expectForgeProbeBudget(counter, 1);
        } else if (scenario === "task table") {
          expect(counter.queries[2]?.sql).toMatch(/skip locked/i);
          expect(counter.counts().rollbacks).toBeGreaterThanOrEqual(2);
        } else {
          expect(counter.counts()).toMatchObject({ commits: 0, rollbacks: 1 });
          expect(counter.queries.at(-2)?.sql).toMatch(/from "artifacts".*for update nowait/i);
        }
        expect(await f.read()).toMatchObject({ generation: 0, inventoryStatus: null });
      }
      expect(f.sends).toEqual(["readCommitChecks"]);
    } finally {
      await holder.query("rollback");
      backoffs.releaseAll();
      await Promise.allSettled([pending]);
      trace.restore();
    }
    if (scenario !== "abort") {
      expect(await pending).toEqual({ next: null });
      expect(await f.read()).toMatchObject({
        generation: 1,
        inventoryStatus: "passed",
        claimToken: null,
      });
      expect(f.sends).toEqual(["readCommitChecks"]);
    }
  });

  it.each(["deleting project", "near expiry"] as const)(
    "pinned CI rechecks a held peer on the next backoff (%s)",
    async (scenario) => {
      const f = await pinnedFixture();
      const auxiliary = await pinnedFixture("github", {
        skipDemand: true,
        otherToken: true,
        mr: 8,
      });
      if (scenario === "deleting project") {
        expect(await auxiliary.demand()).toBe(true);
        expect((await f.read()).projectIds).toEqual(
          expect.arrayContaining([f.projectId, auxiliary.projectId]),
        );
      } else {
        // The artifact projects the verdict, but the aggregate has demand only
        // from the original project.
        expect((await f.read()).projectIds).toEqual([f.projectId]);
      }
      const { run } = await captureScheduledSettlement(
        f,
        "ci",
        async () => {
          if (scenario === "deleting project") await lockFixtureTask(f);
          await lockFixtureTask(auxiliary);
        },
        auxiliary,
      );
      const counter = createSqlStatementCounter();
      const trace = instrumentPostgresPool(reader.db.$client, {
        observe: counter.observe,
        captureParameters: (statement) => isTaskRowLock(statement),
      });
      trace.start();
      using backoffs = gateContentionBackoffs(3);
      const pending = run();
      try {
        await backoffs.wait(1, pending);
        if (scenario === "near expiry") {
          const refusal = trace.queries.findLast(
            (q) => isTaskRowLock(q.sql) && /skip locked/i.test(q.sql),
          );
          expect(refusal?.parameters).toContain(auxiliary.taskId);
          expect(refusal?.parameters).toContain(f.taskId);
        }
        // Witness that both locked-task paths actually gate before changing anything.
        counter.reset();
        backoffs.release(1);
        await backoffs.wait(2, pending);
        expectForgeProbeBudget(counter, 1);
        if (scenario === "deleting project") {
          await writer.query(
            "update projects set canvas_deletion_started_at=clock_timestamp() where id=$1",
            [auxiliary.projectId],
          );
        } else {
          // Freeze only the worker's lease clock during this retry; a slow host
          // cannot turn the 4-second margin into actual lease expiry.
          await writer.query("create schema retry_clock");
          await writer.query("create table retry_clock.sample as select clock_timestamp() as at");
          await writer.query(`
            create function retry_clock.clock_timestamp() returns timestamptz language sql
            as $$ select at from retry_clock.sample $$
          `);
          await writer.query(`
            create function retry_clock.now() returns timestamptz language sql
            as $$ select at from retry_clock.sample $$
          `);
          await writer.query(
            "update forge_ci_head_states set claim_until=(select at+interval '4 seconds' from retry_clock.sample) where id=$1",
            [f.id],
          );
          await reader.query("set search_path to retry_clock, public, pg_catalog");
          await writer.query(
            "update artifacts set ref_data=jsonb_set(ref_data,'{headSha}',to_jsonb($2::text)) where id=$1",
            [auxiliary.artifactId, later],
          );
        }
        counter.reset();
        backoffs.release(2);
        expect(await backoffs.finishBefore(3, pending)).toEqual({ next: null });
        if (scenario === "deleting project") {
          expect(
            counter.queries.some((q) => /from "?projects"?[^]*for share nowait/i.test(q.sql)),
          ).toBe(true);
          expect(await f.read()).toMatchObject({ generation: 0, inventoryStatus: null });
        } else {
          expect(await f.read()).toMatchObject({
            generation: 1,
            inventoryStatus: "passed",
            claimToken: null,
          });
          expect(await f.pr()).toMatchObject({ ci_build: "success" });
          expect(
            await nowaitProbe(writer, "select id from tasks where id=$1 for no key update nowait", [
              auxiliary.taskId,
            ]),
          ).toBe("locked");
        }
        expect(auxiliary.sends).toEqual(["readCommitChecks"]);
      } finally {
        await holder.query("rollback");
        backoffs.releaseAll();
        await Promise.allSettled([pending]);
        trace.restore();
      }
    },
  );

  it("pinned CI records its unavailable runtime while the target task is held", async () => {
    const f = await pinnedFixture();
    const claim = await f.claim();
    await writer.query("update runtimes set status='disconnected' where account_id=$1", [
      accountId,
    ]);
    await holder.query("begin");
    try {
      await lockFixtureTask(f);
      const outcome = await withSpentContentionBudget(() => f.job.run(claim, true));
      expect(outcome).toMatchObject({ next: null, preserveRetry: true });
      expect(await f.read()).toMatchObject({
        runtimeUnplaceableSince: expect.any(Date) as Date,
        eligibleCheckedAt: null,
        claimToken: claim.fence.claimToken,
      });
      expect(f.sends).toEqual([]);
    } finally {
      await holder.query("rollback");
    }
  });

  it("pinned CI reads failed job details while its task is held", async () => {
    const f = await pinnedFixture();
    await f.attempt();
    const claim = await f.claim();
    f.replies.push(inventory("failure"));
    const log = makeGate();
    const remote = await import("@/server/git/remote-credentials");
    const prepare = remote.pinnedCiProvider;
    using inventoryRead = vi
      .spyOn(remote, "pinnedCiProvider")
      .mockImplementationOnce(async (...args) => {
        const client = await prepare(...args);
        const readChecks = client.readCommitChecks.bind(client);
        vi.spyOn(client, "readCommitChecks").mockImplementationOnce(async (input) => {
          const response = await readChecks(input);
          expect(f.sends).toEqual(["readCommitChecks"]);
          await holder.query("begin");
          await lockFixtureTask(f);
          return response;
        });
        return client;
      });
    f.hooks.after = async () => {
      if (f.sends.at(-1) !== "readFailedJobDetails") return;
      log.arrive();
      await log.released;
    };
    const pending = withSpentContentionBudget(() => f.job.run(claim, true));
    try {
      await awaitGateBeforeSettle(log, pending, "diagnostic dispatch");
      expect(f.sends).toContain("readFailedJobDetails");
      expect(await f.pr()).not.toHaveProperty("ci_build");
      expect(await f.db.select().from(uploads)).toHaveLength(0);
    } finally {
      await holder.query("rollback");
      log.release();
      await Promise.allSettled([pending]);
    }
    expect(inventoryRead).toHaveBeenCalled();
    await f.job.scheduledComplete(claim, await pending);
    expect(await f.pr()).toMatchObject({ ci_build: "failure" });
  });

  async function closePinnedTask(f: Fixture) {
    await writer.db.transaction(async (tx) => {
      await tx.execute(sql`select id from tasks where id=${f.taskId} for no key update nowait`);
      await tx
        .update(taskStates)
        .set({
          phase: "closed",
          outcome: "abandoned",
          closureCause: "user",
          finishedAt: sql`date_trunc('milliseconds', now())`,
        })
        .where(eq(taskStates.taskId, f.taskId));
    });
  }

  it.each(["before check", "after check before send", "after diagnostic send"] as const)(
    "pinned CI discards a closed task's evidence (%s)",
    async (stage) => {
      const remote = await import("@/server/git/remote-connection");
      const finish = remote.finishRemoteFence;
      using fence = vi.spyOn(remote, "finishRemoteFence");
      const f = await pinnedFixture();
      const attempt = await f.attempt();
      const claim = await f.claim();
      if (stage === "before check") await closePinnedTask(f);
      else if (stage === "after check before send") {
        f.hooks.before = () => {
          fence.mockImplementationOnce(async (...args) => {
            const result = await finish(...args);
            expect(f.sends).toEqual([]);
            await closePinnedTask(f);
            return result;
          });
          return Promise.resolve();
        };
      } else {
        f.replies.push(inventory("failure"));
        f.hooks.after = async () => {
          if (f.sends.at(-1) === "readFailedJobDetails") await closePinnedTask(f);
        };
      }

      await f.job.scheduledComplete(claim, await f.job.run(claim, true));
      if (stage === "before check") expect(f.sends).toEqual([]);
      else if (stage === "after check before send") expect(f.sends).toEqual(["readCommitChecks"]);
      else expect(f.sends).toContain("readFailedJobDetails");
      expect(await f.pr()).not.toHaveProperty("ci_build");
      expect(await f.read()).toMatchObject({ generation: 0, inventoryStatus: null });
      expect(await f.db.select().from(integrationInbox)).toHaveLength(0);
      expect(await f.db.select().from(uploads)).toHaveLength(0);
      expect(
        await f.db.select().from(resultAttempts).where(eq(resultAttempts.id, attempt.attemptId)),
      ).toMatchObject([{ state: "submitted" }]);
    },
  );

  async function observePinnedPollResponse(
    inspect: (status: import("@/server/git/provider-types").PullRequestStatus) => Promise<void>,
  ) {
    const remote = await import("@/server/git/remote-credentials");
    const prepare = remote.pinnedCiProvider;
    return vi.spyOn(remote, "pinnedCiProvider").mockImplementationOnce(async (...args) => {
      const client = await prepare(...args);
      const getStatus = client.getPullRequestStatus.bind(client);
      vi.spyOn(client, "getPullRequestStatus").mockImplementationOnce(async (input) => {
        const status = await getStatus(input);
        await inspect(status);
        return status;
      });
      return client;
    });
  }

  it.each(["task closes", "head moves"] as const)(
    "pinned MR retires its obsolete delivery when the %s after the response",
    async (change) => {
      const f = await pinnedFixture();
      const id = await armFixtureRequest(f);
      const response = makeGate();
      using read = await observePinnedPollResponse(async (status) => {
        expect(status).toMatchObject({ headSha: sha, state: "open", mergeable: true });
        response.arrive();
        await response.released;
      });
      f.hooks.mergeable = true;
      const { pollRequest } = await import("@/server/integrations/forge/request-work");
      const pending = pollRequest(reader.db, id, true);
      try {
        await awaitGateBeforeSettle(response, pending, "MR status");
        if (change === "task closes") await closePinnedTask(f);
        else
          await writer.db
            .update(artifacts)
            .set({ refData: { ...f.data, headSha: later } })
            .where(eq(artifacts.id, f.artifactId));
      } finally {
        response.release();
        await Promise.allSettled([pending]);
      }
      expect(read).toHaveBeenCalledOnce();
      expect(await pending).toBe(false);
      expect(f.sends).toEqual(["getPullRequest"]);
      expect(await pollState(id)).toMatchObject({ status: "settled", token: null, due: null });
      expect(await f.pr()).toMatchObject({ headSha: change === "head moves" ? later : sha });
      expect(await f.pr()).not.toHaveProperty("merge_conflict");
    },
  );

  it("pinned CI releases covered scheduled work at its safety deadline with the task held", async () => {
    const f = await pinnedFixture("github", { pushOnly: true });
    const claim = await f.claim();
    const outcome = await f.job.run(claim, true);
    if (!("next" in outcome)) throw Error("missing covered verdict");
    expect(outcome.next).toBeInstanceOf(Date);
    const covered = await f.read();
    expect(covered).toMatchObject({
      inventoryStatus: "passed",
      coveredDemandRevision: claim.row.demandRevision,
      claimToken: claim.fence.claimToken,
      dueAt: null,
    });

    await holder.query("begin");
    try {
      await lockFixtureTask(f);
      expect(await withSpentContentionBudget(() => f.job.scheduledComplete(claim, outcome))).toBe(
        true,
      );
      expect(await f.read()).toMatchObject({
        claimToken: null,
        claimUntil: null,
        dueAt: outcome.next,
        demandRevision: covered.demandRevision,
      });
    } finally {
      await holder.query("rollback");
    }
    expect(f.sends).toEqual(["readCommitChecks"]);
  });

  it.each(["closed owner", "new demand"] as const)(
    "pinned CI rechecks scheduled coverage with locks for %s",
    async (change) => {
      const f = await pinnedFixture("github", { pushOnly: true });
      const claim = await f.claim();
      const outcome = await f.job.run(claim, true);
      if (!("next" in outcome)) throw Error("missing covered verdict");
      expect(outcome.next).toBeInstanceOf(Date);
      const covered = await f.read();
      expect(covered.inventoryStatus).toBe("passed");
      if (change === "closed owner") await closePinnedTask(f);
      else expect(await f.demand()).toBe(true);
      const before = await f.read();
      if (change === "new demand") {
        expect(before.demandRevision).toBeGreaterThan(covered.demandRevision);
        expect(before.dueAt).toBeInstanceOf(Date);
        await holder.query("begin");
        try {
          await lockFixtureTask(f);
          await expect(
            withSpentContentionBudget(() => f.job.scheduledComplete(claim, outcome)),
          ).rejects.toMatchObject({ cause: { code: "55P03" } });
          expect(await f.read()).toEqual(before);
        } finally {
          await holder.query("rollback");
        }
      }
      await f.job.scheduledComplete(claim, outcome);
      expect(await f.read()).toMatchObject({
        claimToken: null,
        claimUntil: null,
        dueAt: change === "closed owner" ? null : before.dueAt,
        demandRevision: before.demandRevision,
      });
      expect(f.sends).toEqual(["readCommitChecks"]);
    },
  );

  it("bounded Forge reoffers a deferred CI read after claim outside both busy windows", async () => {
    const f = await pinnedFixture();
    await writer.query("update forge_ci_head_states set due_at=to_timestamp(5)");
    await writer.query(
      `insert into forge_ci_head_states(account_id,provider,host,forge_repo_id,head_sha,authority,project_ids,due_at)
      select account_id,provider,host,forge_repo_id,md5(n::text)||'12345678',authority,project_ids,to_timestamp(case when n<=50 then 1 else 9 end)
      from forge_ci_head_states cross join generate_series(1,100)n where id=$1`,
      [f.id],
    );
    const m = machine();
    const api = createForgeMachineJobs(reader.db, m);
    const job = api.jobs.find((j) => j.name === "forge-pinned-ci");
    if (!job) throw Error("ci job");
    api.committed("ci", f.id);
    const [item] = await job.claim(reader.db, { limit: 1 });
    if (!item) throw Error("hint");
    expect(item).toMatchObject({ id: f.id, source: "hint" });
    const run = m.ci.run;
    vi.spyOn(m.ci, "run").mockImplementationOnce(async (c, scheduled) => {
      expect((await f.read()).claimToken).toBeTruthy();
      await holder.query("begin");
      try {
        await holder.query("select id from account_integrations where id=$1 for update", [
          f.baseline.integrationId,
        ]);
        return await run(c, scheduled);
      } finally {
        await holder.query("rollback");
      }
    });
    expect(await withSpentContentionBudget(() => executeMachine(job, item))).toEqual({
      next: null,
    });
    expect(f.sends).toEqual([]);
    expect(await f.read()).toMatchObject({
      claimToken: null,
      dueAt: new Date(5000),
      retryAttempts: 0,
    });
    const [retry] = await job.claim(reader.db, { limit: 1 });
    if (!retry) throw Error("retry");
    expect(retry).toMatchObject({ id: f.id, source: "retry" });
    expect(await executeMachine(job, retry)).toEqual({ next: null });
    expect(f.sends).toEqual(["readCommitChecks"]);
    expect(await f.read()).toMatchObject({ claimToken: null, inventoryStatus: "passed" });
  });

  // Both ends of the raw lane must miss the poll, even at the first keyset page.
  async function surroundPoll(id: string, expired: boolean) {
    await writer.query(
      `with edges as (
        insert into integration_inbox(account_id,task_id,provider,connection_key,occurrence_id,payload_hash,event_class,event_type,actor,envelope,payload,access_target,received_at)
        select i.account_id,i.task_id,i.provider,i.connection_key,'edge-'||gen_random_uuid()::text,i.payload_hash,i.event_class,i.event_type,i.actor,i.envelope,i.payload,i.access_target,to_timestamp(case when n<=40 then 1 else extract(epoch from now()) end)
        from integration_inbox i join integration_inbox_deliveries d on d.inbox_id=i.id
        cross join generate_series(1,80)n where d.id=$1 returning id,account_id,task_id,received_at)
      insert into integration_inbox_deliveries(account_id,inbox_id,task_id,machine_kind,due_at,claim_token,claim_until)
      select account_id,id,task_id,'request',${expired ? "null,gen_random_uuid(),received_at" : "received_at,null,null"}
      from edges`,
      [id],
    );
  }

  it("bounded Forge request reoffers the exact contended rearm poll", async () => {
    const f = await pinnedFixture("gitlab");
    const id = await armFixtureRequest(f);
    const lane = "deliveryLease";
    await readyPoll(id, true);
    const before = await pollState(id);
    const send = await signedPipeline(f);
    await surroundPoll(id, true);
    const api = requestJobs();
    const job = api.job(lane);
    api.hint(lane, id);
    const [item] = await job.claim(reader.db, { limit: 1 });
    if (!item) throw Error("missing poll");
    expect(item).toMatchObject({ id, source: "hint" });
    const dispatch = makeGate();
    f.hooks.before = async () => {
      f.hooks.before = undefined;
      dispatch.arrive();
      await dispatch.released;
    };
    const pending = executeMachine(job, item);
    const armed = makeGate(),
      retry = makeGate();
    let handoff: Promise<void> | undefined;
    let urgent: string | null = null;
    try {
      await awaitGateBeforeSettle(dispatch, pending, "dispatch");
      const claimed = await pollState(id);
      expect(claimed.token).toBeTruthy();
      expect(claimed.token).not.toBe(before.token);
      expect(claimed.due).toBeNull();
      {
        expect((await send(15)).status).toBe(200);
        const work = await import("@/server/integrations/forge/request-work");
        const { recoverMachineFacts } =
          await import("@/server/integrations/forge/staged-repository-facts");
        const arm = work.armRequest;
        using rearm = vi.spyOn(work, "armRequest").mockImplementation(async (...args) => {
          const result = await arm(...args);
          if (result === id) {
            armed.arrive();
            await armed.released;
          }
          return result;
        });
        handoff = recoverMachineFacts(f.db);
        await awaitGateBeforeSettle(armed, handoff, "signed rearm");
        expect(rearm).toHaveBeenCalled();
      }
      await holder.query("update runtimes set status='disconnected'");
      using pause = vi.spyOn(contentionRetryClock, "sleep").mockImplementation(() => {
        retry.arrive();
        return retry.released;
      });
      dispatch.release();
      {
        await awaitGateBeforeSettle(retry, pending, "restore contention");
        expect(pause).toHaveBeenCalled();
        armed.release();
        await handoff;
        const current = await pollState(id);
        expect(current.token).toBe(claimed.token);
        urgent = current.due;
        expect(urgent).toBeTruthy();
      }
      retry.release();
      expect(await pending).toEqual({ next: null });
    } finally {
      dispatch.release();
      armed.release();
      retry.release();
      await Promise.allSettled([pending, handoff]);
    }
    expect(f.sends).toEqual([]);

    expect(await pollState(id)).toMatchObject({ token: null, lease: null, due: urgent });
    await surroundPoll(id, false);

    await f.connect();
    const { discover } = await import("@/server/integrations/forge/machine-discovery");
    const windows = await reader.db.execute(discover("delivery"));
    expect(windows.rows).toHaveLength(64);
    expect(windows.rows.some((row) => row.id === id)).toBe(false);
    const target = api.job("delivery");
    const [next] = await target.claim(reader.db, { limit: 1 });
    if (!next) throw Error("missed retry");
    expect(next).toMatchObject({ id, source: "retry" });
    expect(await executeMachine(target, next)).toEqual({ next: null });
    expect(await pollState(id)).toMatchObject({
      token: null,
      lease: null,
      future: true,
      status: "pending",
    });
    await writer.query("delete from integration_inbox where occurrence_id like 'edge-%'");
    expect(await target.claim(reader.db, { limit: 1 })).toEqual([]);
    expect(f.sends).toEqual(["getPullRequest"]);
  });

  async function pollState(id: string) {
    const [row] = await writer.query<{
      due: string | null;
      token: string | null;
      lease: string | null;
      verdict: string;
      observed: string | null;
      status: string;
      future: boolean;
    }>(
      `select d.due_at::text due,d.claim_token token,d.claim_until::text lease,d.status,
        d.due_at>now() as future,i.access_target#>>'{frozen,status}' verdict,
        i.access_target#>>'{frozen,observedAt}' observed
      from integration_inbox_deliveries d join integration_inbox i on i.id=d.inbox_id where d.id=$1`,
      [id],
    );
    if (!row) throw Error("missing poll");
    return row;
  }

  async function readyPoll(id: string, expired = false) {
    await writer.query(
      expired
        ? "update integration_inbox_deliveries set due_at=null,claim_token=gen_random_uuid(),claim_until=to_timestamp(5) where id=$1"
        : "update integration_inbox_deliveries set due_at=to_timestamp(5) where id=$1",
      [id],
    );
  }

  function requestJobs() {
    const api = createForgeMachineJobs(reader.db, machine());
    function job(lane: "delivery" | "deliveryLease") {
      const current = api.jobs.find((j) => j.name === "forge-pinned-" + lane);
      if (!current) throw Error(lane);
      return current;
    }
    return { job, hint: api.committed };
  }

  it.each(["discovery", "dispatch"])(
    "bounded Forge request reader loss at %s preserves the reviewed card",
    async (boundary) => {
      const f = await pinnedFixture("gitlab");
      await parkArtifactReview(f);
      const id = await armFixtureRequest(f);
      f.hooks.mergeable = true;
      expect(await machineTick("delivery")).toMatchObject([{ id }]);
      f.replies.push(pipeline(14));
      await f.run();
      const view = await watchCi(f);
      expect((await view.fresh())?.reviewChecksPending).toBe(false);
      f.sends.length = 0;
      const lane = "delivery";
      await readyPoll(id, false);
      const before = await pollState(id);
      expect(before.verdict).toBe("mergeable");
      const row = await integrationRow(f.baseline.integrationId);
      if (!row) throw Error("credential");
      const expire = async () => {
        await f.db
          .update(accountIntegrations)
          .set({
            config: {
              ...gitPatConfigSchema.parse(row.config),
              expiresAt: new Date(0).toISOString(),
            },
          })
          .where(eq(accountIntegrations.id, row.id));
      };
      const api = requestJobs();
      const job = api.job(lane);
      if (boundary === "discovery") await expire();
      else {
        const [item] = await job.claim(reader.db, { limit: 1 });
        if (!item) throw Error("missing reader");
        f.hooks.before = async () => {
          f.hooks.before = undefined;
          expect((await pollState(id)).token).not.toBe(before.token);
          await expire();
        };
        expect(await executeMachine(job, item)).toEqual({ next: null });
        expect(f.hooks.before).toBeUndefined();
      }
      api.hint(lane, id);
      const { instrumentPostgresPool } = await import("../helpers/postgres");
      const recorder = instrumentPostgresPool(reader.db.$client);
      try {
        recorder.start();
        expect(await job.claim(reader.db, { limit: 1 })).toEqual([]);
      } finally {
        recorder.stop();
        recorder.restore();
      }
      const released = boundary.endsWith("dispatch");
      expect(recorder.queries.map((q) => q.kind)).toEqual(
        released ? ["statement"] : ["statement", "statement"],
      );
      expect(await machineTick(lane)).toEqual([]);
      expect(f.sends).toEqual([]);
      expect(await pollState(id)).toEqual(
        released ? { ...before, due: null, token: null, lease: null, future: null } : before,
      );
      expect((await view.fresh())?.reviewChecksPending).toBe(false);
      await f.db
        .update(accountIntegrations)
        .set({ config: row.config })
        .where(eq(accountIntegrations.id, row.id));
      if (released) {
        const { consumeRemoteHookChanges } = await import("@/server/git/remote-hook-jobs");
        expect(await consumeRemoteHookChanges(writer.db, 100)).toBeGreaterThan(0);
      }
      expect(await machineTick(released ? "delivery" : lane)).toMatchObject([{ id }]);
      expect(f.sends).toEqual(["getPullRequest"]);
      expect(await pollState(id)).toMatchObject({
        token: null,
        lease: null,
        future: true,
        verdict: "mergeable",
      });
    },
  );

  async function mergeableAppPoll() {
    const f = await pinnedFixture("github", { appReader: true });
    mockAppMint();
    await writer.query("delete from account_integration_projects where account_integration_id=$1", [
      f.baseline.integrationId,
    ]);
    const id = await armFixtureRequest(f);
    f.hooks.mergeable = true;
    expect(await machineTick("delivery")).toMatchObject([{ id }]);
    f.sends.length = 0;
    await readyPoll(id);
    const before = await pollState(id);
    expect(before.verdict).toBe("mergeable");
    return { f, id, before };
  }

  function locksPolledTask(statement: string) {
    // The receipt fence has a task-liveness EXISTS, but its FOR UPDATE only locks receipt rows.
    return /\bfrom\s+"([^"]+)"/i.exec(statement)?.[1] === "tasks" && isTaskRowLock(statement);
  }

  async function pollCardCursor(projectId: string) {
    return writer.query<{ seq: string }>(
      "select seq::text from project_task_card_counters where project_id=$1",
      [projectId],
    );
  }

  it("pinned MR refreshes unchanged mergeability without touching a held task or its card", async () => {
    const { f, id, before } = await mergeableAppPoll();
    expect(before.observed).toBeTruthy();
    expect(await f.pr()).toMatchObject({ merge_conflict: "false" });
    const cursor = await pollCardCursor(f.projectId);
    expect(cursor).toHaveLength(1);
    const task = await installAttemptCounter(writer, "tasks", "UPDATE", `new.id = '${f.taskId}'`);
    const state = await installAttemptCounter(
      writer,
      "task_states",
      "UPDATE",
      `new.task_id = '${f.taskId}'`,
    );
    const { pollRequest } = await import("@/server/integrations/forge/request-work");
    const trace = instrumentPostgresPool(reader.db.$client);
    await holder.query("begin");
    try {
      await lockFixtureTask(f);
      await reader.query("SET lock_timeout = '1s'");
      trace.start();
      expect(await withSpentContentionBudget(() => pollRequest(reader.db, id, true))).toBe(true);
      trace.stop();
      expect(f.sends).toEqual(["getPullRequest"]);
      expect(
        trace.queries.filter(({ sql, errorCode }) => locksPolledTask(sql) || errorCode === "55P03"),
      ).toEqual([]);
      const updated = await pollState(id);
      expect(updated).toMatchObject({
        token: null,
        lease: null,
        status: "pending",
        verdict: "mergeable",
        future: true,
      });
      expect(updated.observed).not.toBe(before.observed);
      expect(await task.count()).toBe(0);
      expect(await state.count()).toBe(0);
      expect(await pollCardCursor(f.projectId)).toEqual(cursor);
    } finally {
      trace.restore();
      await holder.query("rollback");
      await reader.query("RESET lock_timeout");
      await state.drop();
      await task.drop();
    }
  });

  it("pinned MR rolls back the refreshed observation when the lease expires before release", async () => {
    const { f, id, before } = await mergeableAppPoll();
    expect(before.observed).toBeTruthy();
    const [clock] = await writer.query<{ now: Date }>("select clock_timestamp() as now");
    if (!clock) throw Error("missing database clock");
    const advanceClock = await installReadClock(clock.now.getTime());
    const remote = await import("@/server/git/remote-connection");
    const finish = remote.finishRemoteFence;
    using settle = vi.spyOn(remote, "finishRemoteFence");
    const expired = vi.fn(async (...args: Parameters<typeof finish>) => {
      const current = await pollState(id);
      expect(current.verdict).toBe("mergeable");
      const [staged] = await args[0]
        .select({ observed: sql<string>`${integrationInbox.accessTarget}#>>'{frozen,observedAt}'` })
        .from(integrationInbox)
        .innerJoin(
          integrationInboxDeliveries,
          eq(integrationInbox.id, integrationInboxDeliveries.inboxId),
        )
        .where(eq(integrationInboxDeliveries.id, id));
      expect(staged?.observed).toBeTruthy();
      expect(staged?.observed).not.toBe(before.observed);
      await advanceClock(Date.parse(must(current.lease, "poll lease")) + 1_000);
      return finish(...args);
    });
    f.hooks.after = () => {
      settle.mockImplementationOnce(expired);
      return Promise.resolve();
    };
    try {
      const { pollRequest } = await import("@/server/integrations/forge/request-work");
      expect(await pollRequest(reader.db, id, true)).toBe(false);
      expect(expired).toHaveBeenCalledOnce();
      expect(f.sends).toEqual(["getPullRequest"]);
      const updated = await pollState(id);
      expect(updated).toMatchObject({
        observed: before.observed,
        token: null,
        lease: null,
        status: "pending",
      });
      expect(Date.parse(must(updated.due, "retry deadline"))).toBeGreaterThan(clock.now.getTime());
    } finally {
      await reader.query("reset search_path");
    }
  });

  it("pinned MR keeps an urgent rearm committed during an otherwise unchanged read", async () => {
    const { f, id, before } = await mergeableAppPoll();
    const reply = makeGate();
    f.hooks.after = async () => {
      reply.arrive();
      await reply.released;
    };
    const { pollRequest } = await import("@/server/integrations/forge/request-work");
    const pending = pollRequest(reader.db, id, true);
    let urgent: string | null = null;
    let trace: ReturnType<typeof instrumentPostgresPool> | undefined;
    try {
      await awaitGateBeforeSettle(reply, pending, "poll response");
      expect(f.sends).toEqual(["getPullRequest"]);
      expect((await pollState(id)).verdict).toBe(before.verdict);
      expect(await armFixtureRequest(f)).toBe(id);
      const armed = await pollState(id);
      expect(armed.verdict).toBe("checking");
      urgent = must(armed.due, "urgent deadline");
      trace = instrumentPostgresPool(reader.db.$client);
      trace.start();
      reply.release();
      expect(await pending).toBe(true);
    } finally {
      reply.release();
      await Promise.allSettled([pending]);
      trace?.stop();
      trace?.restore();
    }
    expect(trace.queries.some(({ sql }) => locksPolledTask(sql))).toBe(true);
    expect(await pollState(id)).toMatchObject({ due: urgent, verdict: "mergeable", token: null });
  });

  it("pinned MR re-reads the artifact after its owner sample to preserve a confirmed conflict", async () => {
    const { f, id, before } = await mergeableAppPoll();
    const owners = await import("@/server/integrations/forge/ci-pinned-owners");
    const { pollRequest } = await import("@/server/integrations/forge/request-work");
    const { mergeabilityEpisode } = await import("@/server/engine/mergeability-state");
    const { applyMergeabilityStatus } = await import("../helpers/forge-state");
    const artifact = must(
      (await f.db.select().from(artifacts).where(eq(artifacts.id, f.artifactId)))[0],
      "poll artifact",
    );
    const observation = must(
      mergeabilityEpisode(artifact.refData),
      "mergeability episode",
    ).observation;
    const sampled = makeGate();
    const load = owners.lockedCiTask;
    using response = await observePinnedPollResponse(async (status) => {
      expect(status).toMatchObject({
        state: "open",
        mergeable: true,
        mergeabilityState: "settled",
        headSha: sha,
        targetBranch: "main",
      });
      expect(await pollState(id)).toMatchObject({
        verdict: "mergeable",
        observed: before.observed,
      });
      vi.spyOn(owners, "lockedCiTask").mockImplementationOnce(async (...params) => {
        const owner = must(await load(...params), "sampled owner");
        expect(owner.displaced).toBeFalsy();
        const pr = must(
          owner.prs.find((a) => a.id === f.artifactId),
          "sampled artifact",
        );
        expect(pr.adoptedFromHost).toBeUndefined();
        expect(pr.refData.merge_conflict).toBe("false");
        expect(mergeabilityEpisode(pr.refData)?.observation).toBe(observation);
        sampled.arrive();
        await sampled.released;
        return owner;
      });
    });
    const pending = pollRequest(reader.db, id, true);
    let confirmed: Awaited<ReturnType<Fixture["pr"]>>;
    try {
      await awaitGateBeforeSettle(sampled, pending, "pre-delivery owner sample");
      await writer.query("SET lock_timeout = '1s'");
      try {
        expect(
          await applyMergeabilityStatus(
            writer.db,
            {
              id: f.projectId,
              accountId,
              nudgeOnMergeConflict: true,
              repoUrl: REPO,
              gitProvider: "github",
              forgeRepoId: "41",
            },
            artifact,
            "conflict",
            { prNumber: 7, headSha: sha, targetBranch: "main", evidence: "git" },
          ),
        ).toBe("applied");
      } finally {
        await writer.query("RESET lock_timeout");
      }
      expect(await pollState(id)).toMatchObject({
        verdict: "mergeable",
        observed: before.observed,
      });
      confirmed = await f.pr();
      expect(confirmed).toMatchObject({
        merge_conflict: "true",
        mergeabilityEpisode: { verifiedConflict: true },
      });
    } finally {
      sampled.release();
      await Promise.allSettled([pending]);
    }
    expect(response).toHaveBeenCalledOnce();
    expect(await pending).toBe(false);
    expect(await f.pr()).toEqual(confirmed);
    expect(await pollState(id)).toMatchObject({
      observed: before.observed,
      token: null,
      lease: null,
      verdict: "checking",
    });
  });

  it.each(["first dispatch", "settlement"])(
    "bounded Forge request App receipt contention at %s",
    async (stage) => {
      const { f, id, before } = await mergeableAppPoll();
      const lockReceipt = async () => {
        await holder.query("select id from integration_inbox_deliveries where id=$1 for update", [
          id,
        ]);
      };

      let attempts = 0;
      f.hooks.before = async () => {
        attempts++;
        if (stage === "first dispatch") await lockReceipt();
      };
      if (stage === "settlement") f.hooks.after = lockReceipt;

      // Hold the real receipt until the DB-only disposition has encountered the lock.
      const retry = makeGate();
      using pause = vi.spyOn(contentionRetryClock, "sleep").mockImplementation(() => {
        retry.arrive();
        return retry.released;
      });
      const [start] = await writer.query<{ at: string }>("select clock_timestamp()::text as at");
      if (!start) throw Error("missing poll start");
      await holder.query("begin");
      const pending = withSpentContentionBudget(() => machineTick("delivery"));
      try {
        await awaitGateBeforeSettle(retry, pending, "receipt disposition");
        expect(pause).toHaveBeenCalledOnce();
        expect((await pollState(id)).token).toBeTruthy();
      } finally {
        await holder.query("rollback");
        retry.release();
        await pending;
      }
      expect(attempts).toBe(1);
      const state = await pollState(id);
      if (stage === "first dispatch") {
        expect(f.sends).toEqual([]);
        expect(state).toEqual(before);
        return;
      }
      expect(f.sends).toEqual(["getPullRequest"]);
      expect(state).toMatchObject({ token: null, lease: null, future: true, status: "pending" });

      expect(state.verdict).toBe("mergeable");
      expect(state.observed).not.toBe(before.observed);
    },
  );

  it("bounded Forge grant loss publishes the deferred release to a resident red PR", async () => {
    const f = await pinnedFixture();
    await f.db
      .update(artifacts)
      .set({ refData: { ...f.data, ci_build: "failure" } })
      .where(eq(artifacts.id, f.artifactId));
    await writer.query("update forge_ci_head_states set due_at=to_timestamp(1)");
    const view = await watchCi(f);
    expect(view.initial?.ciOutcomeHandoff?.stage).toBe("preparing");
    const { deferredRead } = await import("@/server/git/forge-retry");
    const { consumeRemoteHookChanges } = await import("@/server/git/remote-hook-jobs");
    const m = machine();
    const run = m.ci.run;
    vi.spyOn(m.ci, "run").mockImplementationOnce(async (claim, scheduled) => {
      await holder.query("begin");
      let response;
      try {
        await holder.query("select id from account_integrations where id=$1 for update", [
          f.baseline.integrationId,
        ]);
        response = await run(claim, scheduled);
      } finally {
        await holder.query("rollback");
      }
      expect(deferredRead.has(response)).toBe(true);
      await setGitPatAccess(writer.db, {
        ...f.baseline,
        access: { mode: "selected_projects", projectIds: [] },
      });
      expect(await consumeRemoteHookChanges(writer.db, 100)).toBeGreaterThan(0);
      expect((await f.read()).claimToken).toBe(claim.row.claimToken);
      expect((await view.fresh())?.ciOutcomeHandoff?.stage).toBe("preparing");
      return response;
    });
    const job = createForgeMachineJobs(reader.db, m).jobs.find((j) => j.name === "forge-pinned-ci");
    if (!job) throw Error("missing CI job");
    const [item] = await job.claim(reader.db, { limit: 1 });
    if (!item) throw Error("missing CI work");
    expect(await executeMachine(job, item)).toEqual({ next: null });
    expect(f.sends).toEqual([]);
    expect(await f.read()).toMatchObject({ claimToken: null, dueAt: null });
    expect(view.frames.at(-1)).toMatchObject({
      toVersion: (await view.fresh())?.version,
      entity: { ciOutcomeHandoff: null },
    });
  });

  it("bounded Forge isolates grant and activation on a shared repository: separate PAT", async () => {
    const { consumeRemoteHookChanges } = await import("@/server/git/remote-hook-jobs");
    const a = await pinnedFixture();
    const other = "d".repeat(40);
    const b = await pinnedFixture("github", { otherToken: true, head: other, mr: 8 });
    const change = async (f: Fixture, projectIds: string[]) => {
      const row = await integrationRow(f.baseline.integrationId);
      if (!row) throw Error("missing reader");
      await setGitPatAccess(writer.db, {
        ...f.baseline,
        accessRevision: row.accessRevision,
        access: { mode: "selected_projects", projectIds },
      });
    };

    const tick = () => consumeRemoteHookChanges(writer.db, 100);
    await tick();
    const poll = await armFixtureRequest(b, other);
    const aPoll = await armFixtureRequest(a);
    const due = async (id: string) =>
      (
        await writer.query(
          "select id from integration_inbox_deliveries where id=$1 and due_at is not null",
          [id],
        )
      ).length;
    expect(await due(aPoll)).toBe(1);
    await holder.query("begin");
    try {
      await holder.query("select id from forge_ci_head_states where id=$1 for update", [a.id]);
      await change(a, []);
      expect(await tick()).toBe(0);
      expect((await a.read()).dueAt).not.toBeNull();
    } finally {
      await holder.query("rollback");
    }
    await change(b, []);
    await holder.query("begin");
    try {
      await holder.query("select id from forge_ci_head_states where id=$1 for update", [b.id]);
      await holder.query("select id from integration_inbox_deliveries where id=$1 for update", [
        poll,
      ]);
      await holder.query("select id from project_git_remotes where id=$1 for no key update", [
        b.remoteId,
      ]);
      expect(await consumeRemoteHookChanges(reader.db, 100)).toBe(1);
      expect(
        await writer.query(
          "select integration_id from integration_change_events where consumed_at is null",
        ),
      ).toEqual([{ integration_id: b.baseline.integrationId }]);
      expect((await a.read()).dueAt).toBeNull();
      expect(await due(aPoll)).toBe(0);
      await change(a, [a.projectId]);
      const head = await a.read();
      await a.db.transaction((tx) =>
        accessChanged(tx, { ...head, projectId: a.projectId, remoteId: a.remoteId }),
      );
      expect((await a.read()).dueAt).not.toBeNull();
      expect(await due(aPoll)).toBe(1);
      expect(await tick()).toBe(1);
      expect(await due(poll)).toBe(1);
    } finally {
      await holder.query("rollback");
    }
    expect(await tick()).toBe(1);
  });

  it.each(["head", "account", "remote"])(
    "bounded Forge grant pages and placement bypass a locked tenant %s",
    async (lock) => {
      const f = await pinnedFixture();
      const { consumeRemoteHookChanges } = await import("@/server/git/remote-hook-jobs");
      await writer.query(
        "insert into accounts(id,slug,created_at) values ('another','another',now())",
      );
      await writer.query(
        "insert into integration_change_events(account_id,integration_id,provider,kind,lifecycle_revision) values('another','other','git_pat','access_changed',1)",
      );
      // Exercise the hook writer independently of CI's NOWAIT attachment fence.
      if (lock === "remote")
        await writer.query(
          "update forge_ci_head_states set retry_gave_up_at=now(), retry_last_error='retry_exhausted_24h',due_at=null",
        );
      await holder.query("begin");
      try {
        if (lock === "account")
          await holder.query("select id from accounts where id=$1 for update", [accountId]);
        else if (lock === "remote")
          await holder.query("select id from project_git_remotes where id=$1 for no key update", [
            f.remoteId,
          ]);
        else
          await holder.query("select id from forge_ci_head_states where id=$1 for update", [f.id]);
        expect(await consumeRemoteHookChanges(writer.db, 100)).toBe(1);
        expect(
          await writer.query(
            "select distinct account_id from integration_change_events where consumed_at is null",
          ),
        ).toEqual([{ account_id: accountId }]);
      } finally {
        await holder.query("rollback");
      }
      if (lock === "remote") {
        expect(await consumeRemoteHookChanges(writer.db, 100)).toBeGreaterThan(0);
        expect(
          await writer.query("select id from integration_change_events where consumed_at is null"),
        ).toEqual([]);
        return;
      }
      await writer.query(
        `insert into artifacts(id,task_id,project_id,type,seq,pr_url,pr_number,ref_data)
      select gen_random_uuid()::text,task_id,project_id,type,10+n,pr_url,pr_number,jsonb_set(ref_data,'{headSha}',to_jsonb(md5(n::text)||'12345678'))
      from artifacts cross join generate_series(1,33)n where id=$1`,
        [f.artifactId],
      );
      await writer.query(
        `insert into forge_ci_head_states(account_id,provider,host,forge_repo_id,head_sha,authority,project_ids,runtime_unplaceable_since)
      select account_id,provider,host,forge_repo_id,md5(n::text)||'12345678',authority,project_ids,now()
      from forge_ci_head_states cross join generate_series(1,33)n where id=$1`,
        [f.id],
      );
      await f.db.transaction((tx) => placeableAccount(tx, accountId));
      const due = () =>
        writer.query("select id from forge_ci_head_states where due_at is not null");
      expect(await due()).toHaveLength(34);
      await writer.query(
        "update forge_ci_head_states set due_at=null where runtime_unplaceable_since is not null",
      );
      expect(await consumeRemoteHookChanges(writer.db, 100)).toBeGreaterThan(0);
      expect(await due()).toHaveLength(34);
      expect(await machineTick("ci")).toHaveLength(4);
    },
    60000,
  );

  it("bounded Forge requests skip older sleeping GitLab work without hiding obsolete cleanup", async () => {
    const sleeping = await pinnedFixture("gitlab");
    const id = await armFixtureRequest(sleeping);
    await writer.query("update runtimes set status='idle'");
    await sleeping.connect([]);
    const ready = await pinnedFixture();
    const healthy = await armFixtureRequest(ready);
    await writer.query(
      `with held as (
      insert into integration_inbox(account_id,task_id,provider,connection_key,occurrence_id,payload_hash,event_class,event_type,actor,envelope,payload,access_target,received_at)
      select i.account_id,i.task_id,i.provider,i.connection_key,'sleep-'||n,i.payload_hash,i.event_class,i.event_type,i.actor,i.envelope,i.payload,i.access_target,i.received_at
      from integration_inbox i join integration_inbox_deliveries d on d.inbox_id=i.id
      cross join generate_series(1,6)n where d.id=$1 returning id,account_id,task_id)
      insert into integration_inbox_deliveries(inbox_id,account_id,task_id,due_at,machine_kind)
      select id,account_id,task_id,to_timestamp(1),'request' from held`,
      [id],
    );
    expect(await machineTick("delivery")).toMatchObject([{ id: healthy }]);
    expect(ready.sends).toEqual(["getPullRequest"]);
    await writer.query(
      "update task_states set phase='closed',outcome='abandoned',closure_cause='user',finished_at=now() where task_id=$1",
      [sleeping.taskId],
    );
    expect(await machineTick("delivery")).toHaveLength(4);
    expect(ready.sends).toEqual(["getPullRequest"]);
  });

  it("bounded Forge batches 96 held remotes across windows and shared readers", async () => {
    const f = await pinnedFixture();
    await writer.query("update forge_ci_head_states set due_at=now()+interval '1 hour'");
    const projects: string[] = [];
    for (let n = 1; n <= 96; n++) {
      const task = await scaffoldTask(f.db, {
        accountId,
        userId: actorUserId,
        withWorker: false,
        repository: false,
      });
      projects.push(task.projectId);
      const remote = randomUUID();
      await writer.query(
        `insert into project_git_remotes(id,account_id,project_id,name,repo_url,repo_url_key,default_branch,git_provider,origin,state,forge_repo_id)
        select $1,account_id,$2,name,repo_url,repo_url_key,default_branch,git_provider,origin,state,forge_repo_id from project_git_remotes where id=$3`,
        [remote, task.projectId, f.remoteId],
      );
      await writer.query("update tasks set remote_id=$1,base_branch='main' where id=$2", [
        remote,
        task.taskId,
      ]);
      const head = String(n).padStart(40, "0");
      await writer.query(
        `insert into artifacts(id,task_id,project_id,type,seq,pr_url,pr_number,ref_data)
        select $1,$2,$3,type,1,pr_url,pr_number,jsonb_set(ref_data,'{headSha}',to_jsonb($4::text)) from artifacts where id=$5`,
        [randomUUID(), task.taskId, task.projectId, head, f.artifactId],
      );
      await writer.query(
        `insert into forge_ci_head_states(account_id,provider,host,forge_repo_id,head_sha,authority,project_ids,due_at)
        select account_id,provider,host,forge_repo_id,$1,authority,array[$2::text],to_timestamp($3) from forge_ci_head_states where id=$4`,
        [head, task.projectId, n, f.id],
      );
    }
    await writer.query(
      "analyze tasks;analyze task_states;analyze projects;analyze secrets;analyze project_git_remotes;analyze artifacts;analyze forge_ci_head_states",
    );
    const { instrumentPostgresPool } = await import("../helpers/postgres");
    const { nodes } = await import("../helpers/postgres-plan");
    const newJob = () => {
      const job = createForgeMachineJobs(reader.db, machine()).jobs.find(
        (j) => j.name === "forge-pinned-ci",
      );
      if (!job) throw Error("ci job");
      return job;
    };
    async function probe(job: ReturnType<typeof newJob>, kind: string) {
      const recorder = instrumentPostgresPool(reader.db.$client, { captureParameters: () => true });
      recorder.start();
      const items = await job.claim(reader.db, { limit: 4 }).finally(() => {
        recorder.stop();
        recorder.restore();
      });
      expect(recorder.queries.map((q) => q.kind)).toEqual(["statement", "statement"]);
      const [batch] = recorder.queries.filter((q) => q.sql.includes("WITH targets AS"));
      const refs = batch?.parameters?.[0];
      if (typeof refs !== "string") throw Error("reader batch");
      const count = Number(
        (await writer.query<{ n: number }>("select jsonb_array_length($1::jsonb) n", [refs]))[0]?.n,
      );
      expect(count).toBe(kind === "sparse" ? 97 : 96);
      const plans = [];
      for (const q of recorder.queries) {
        const [p] = await writer.query<import("../helpers/postgres-plan").ExplainRow>(
          "explain (analyze,buffers,format json) " + q.sql,
          q.parameters,
        );
        const plan = p?.["QUERY PLAN"][0]?.Plan;
        if (!plan) throw Error("missing probe");
        const visits = nodes(plan)
          .filter((n) => n["Relation Name"] ?? n["Index Name"])
          .reduce(
            (sum, n) =>
              sum +
              (n["Actual Rows"] +
                (n["Rows Removed by Filter"] ?? 0) +
                (n["Rows Removed by Index Recheck"] ?? 0)) *
                n["Actual Loops"],
            0,
          );
        const repeated = nodes(plan)
          .filter(
            (n) =>
              n["Relation Name"] &&
              n["Actual Loops"] * (n["Actual Rows"] + (n["Rows Removed by Filter"] ?? 0)) >
                count * 2,
          )
          .map((n) => ({
            table: n["Relation Name"],
            index: n["Index Name"],
            loops: n["Actual Loops"],
            removed: n["Rows Removed by Filter"],
          }));
        plans.push({
          repeated,
          visits,
          rows: plan["Actual Rows"],
          buffers: plan["Shared Hit Blocks"] + plan["Shared Read Blocks"],
        });
      }
      console.info("Forge reader batch", JSON.stringify({ kind, count, plans }));
      return items;
    }
    const job = newJob();
    expect(await job.claim(reader.db, { limit: 4 })).toEqual([]);
    expect(await probe(job, "windows")).toEqual([]);
    await writer.query("update forge_ci_head_states set due_at=null where id<>$1", [f.id]);
    await writer.query(
      "update artifacts set ref_data=jsonb_set(ref_data,'{headSha}',to_jsonb($1::text)) where project_id<>$2",
      [sha, f.projectId],
    );
    await writer.query(
      "update forge_ci_head_states set due_at=to_timestamp(1),project_ids=array(select jsonb_array_elements_text($2::jsonb)) where id=$1",
      [f.id, JSON.stringify(projects)],
    );
    await writer.query("analyze artifacts; analyze forge_ci_head_states");
    expect(await probe(newJob(), "shared")).toEqual([]);
    await writer.query(
      "update forge_ci_head_states set project_ids=array_append(project_ids,$2) where id=$1",
      [f.id, f.projectId],
    );
    const fresh = newJob();
    const [item] = await probe(fresh, "sparse");
    if (!item || item.id !== f.id) throw Error("missing sparse reader");
    const locked = instrumentPostgresPool(reader.db.$client);
    try {
      locked.start();
      expect(await executeMachine(fresh, item)).toEqual({ next: null });
    } finally {
      locked.stop();
      locked.restore();
    }
    console.info(
      "Forge final readers",
      JSON.stringify({
        statements: locked.queries.filter((q) => q.kind === "statement").length,
        authority: locked.queries.filter((q) => q.sql.includes("WITH targets AS")).length,
      }),
    );
    expect(locked.queries.filter((q) => q.sql.includes("WITH targets AS")).length).toBeLessThan(16);
    expect(f.sends).toEqual(["readCommitChecks"]);
    expect(await f.read()).toMatchObject({ claimToken: null, inventoryStatus: "passed" });
  }, 120000);

  it.each([100, 10000])(
    "bounded Forge parked discovery ignores %i serving accounts without heads",
    async (size) => {
      const f = await pinnedFixture("gitlab");
      await writer.query(
        `insert into accounts(id,slug,created_at) select 'aaa-'||n,'aaa-'||n,now() from generate_series(1,$1::int)n`,
        [size],
      );
      await writer.query(
        `insert into runtimes(id,account_id,name,api_key_hash,status,capabilities)
      select 'rt-'||n,'aaa-'||n,'test','hash-'||n,'idle',capabilities from runtimes cross join generate_series(1,$1::int)n where id=$2`,
        [size, f.compatible],
      );
      await writer.query("analyze runtimes;analyze forge_ci_head_states");
      const idle = await machinePlans(reader, async () => {
        expect(await machineTick("parked")).toEqual([]);
      });
      await writer.query(
        "update forge_ci_head_states set due_at=null,runtime_unplaceable_since=now()",
      );
      const sample = await machinePlans(reader, async () => {
        const api = createForgeMachineJobs(reader.db, machine());
        api.reconnect(accountId);
        expect(
          await api.jobs
            .find((j) => j.name === "forge-pinned-parked")
            ?.claim(reader.db, { limit: 1 }),
        ).toMatchObject([{ id: f.id, source: "hint" }]);
      });
      const sparse = await machinePlans(reader, async () => {
        expect(await machineTick("parked")).toMatchObject([{ id: f.id }]);
      });
      console.info("Forge serving skew", JSON.stringify({ size, idle, sample, sparse }));
      expect(f.sends).toContain("readCommitChecks");
      if (size > 100)
        for (const visits of [idle, sample, sparse]) expect(visits.discovery).toBeLessThan(200);
      if (size === 10000) {
        // Both sides dense and disjoint: neither list is an ordinary wake.
        // Transition the sole matching account durably, drop all hints and
        // construct a new scheduler against the committed state.
        await writer.query(
          "update forge_ci_head_states set due_at=null,runtime_unplaceable_since=now()",
        );
        await writer.query(
          `insert into accounts(id,slug,created_at) select 'absent-'||n,'absent-'||n,now() from generate_series(1,10000)n`,
        );
        await writer.query(
          `insert into forge_ci_head_states(account_id,provider,host,forge_repo_id,head_sha,authority,project_ids,runtime_unplaceable_since)
        select 'absent-'||n,provider,host,forge_repo_id,md5(n::text)||'12345678',authority,project_ids,now()
        from forge_ci_head_states cross join generate_series(1,10000)n where id=$1`,
          [f.id],
        );
        await writer.query("update runtimes set status='disconnected' where account_id=$1", [
          accountId,
        ]);
        await writer.query("analyze forge_ci_head_states;analyze runtimes");
        const mixed = await machinePlans(reader, async () => {
          expect(await machineTick("parked")).toEqual([]);
          await reader.db.transaction(async (tx) => {
            await tx.execute(sql`update runtimes set status='connected' where id=${f.compatible}`);
            await placeableAccount(tx, accountId);
          });
        });
        console.info("Forge mixed placement", JSON.stringify(mixed));
        expect(mixed.placement).toBeLessThan(10);
        expect(mixed.discovery).toBeLessThan(200);
        expect((await f.read()).dueAt).not.toBeNull();
        expect(await machineTick("ci")).toMatchObject([{ id: f.id }]);
        expect(f.sends.filter((op) => op === "readCommitChecks")).toHaveLength(2);
      }
    },
  );

  it("bounded Forge parked CI finds the connected account among 10k unplaceable heads", async () => {
    const f = await pinnedFixture("gitlab");
    await writer.query(
      "update forge_ci_head_states set due_at=null,runtime_unplaceable_since=now()",
    );
    await writer.query(
      `insert into accounts(id,slug,created_at) select v,v,now() from (values('aaa'),('zzz')) a(v)`,
    );
    await writer.query(
      `insert into forge_ci_head_states(account_id,provider,host,forge_repo_id,head_sha,authority,project_ids,runtime_unplaceable_since)
      select case when n<=5000 then 'aaa' else 'zzz' end,provider,host,forge_repo_id,md5(n::text)||'12345678',authority,project_ids,now()
      from forge_ci_head_states cross join generate_series(1,10000)n where id=$1`,
      [f.id],
    );
    await writer.query("analyze forge_ci_head_states;analyze runtimes");
    const cost = await machinePlans(reader, async () => {
      expect(await machineTick("parked")).toMatchObject([{ id: f.id }]);
    });
    for (const owner of ["aaa", "zzz"]) {
      const { runtimeId } = await createTestRuntime(f.db, { accountId: owner });
      await writer.query("update runtimes set status='idle',capabilities='{}' where id=$1", [
        runtimeId,
      ]);
    }
    const idle = async () => {
      expect(await machineTick("parked")).toEqual([]);
    };
    const incompatible = await machinePlans(reader, idle);
    await writer.query(`create index probe_parked_github on forge_ci_head_states(account_id,id)
      where runtime_unplaceable_since is not null and due_at is null and claim_token is null and retry_gave_up_at is null and provider='github';
      analyze forge_ci_head_states;analyze runtimes`);
    const selective = await machinePlans(reader, idle);
    expect(selective.discovery).toBeLessThan(200);
    console.info("Forge parked", { cost, incompatible, selective });
    expect(cost.discovery).toBeLessThan(200);
    expect(f.sends).toContain("readCommitChecks");
  });

  it.each([100, 10000])(
    "bounded Forge GitLab proof and episode seeks with %i retained designations",
    async (size) => {
      const f = await pinnedFixture("gitlab");
      await f.activate();
      await f.attempt();
      await armFixtureRequest(f);
      const request = await linkDesignation(f);
      await seedGitlabHistory(writer, size, request);
      await writer.query(
        "update integration_inbox_deliveries set due_at=now()+interval '1 hour' where machine_kind='request'",
      );
      await writer.query("update forge_ci_head_states set due_at=to_timestamp(1)");
      f.hooks.failedMr = 7;
      const { instrumentPostgresPool } = await import("../helpers/postgres");
      const episode = (q: string) => q.includes("distinct on (f->>'mr'");
      const owner = (q: string) => q.includes("false linked");
      const handoff = (q: string) =>
        q.includes("SELECT DISTINCT i.task_id FROM") && q.includes("current_request.occurrence_id");
      const card = (q: string) => q.includes("handoff_head.stage") && !q.includes("review_anchor");
      let phase = "ci";
      const recorder = instrumentPostgresPool(reader.db.$client, {
        captureParameters: (q) => owner(q) || episode(q) || handoff(q) || card(q),
        label: () => phase,
      });
      try {
        recorder.start();
        expect(await machineTick("ci")).toHaveLength(1);
        phase = "card";
        const { recomputeTaskEntityFields } = await import("@/server/task-state/entity-recompute");
        const snapshot = await reader.db.transaction((tx) =>
          recomputeTaskEntityFields(tx, f.taskId, {
            entityFields: ["ciOutcomeHandoff"],
            internalFields: [],
          }),
        );
        expect(snapshot?.entity.ciOutcomeHandoff).toEqual({ headSha: sha, stage: "sending" });
        const linkedCard = must(
          recorder.queries.find((q) => q.label === "card" && card(q.sql)),
          "linked handoff card",
        );
        await probeLinkedHandoff(writer, size, linkedCard);
        phase = "delivery";
        const delivered = await machineTick("delivery");
        expect(delivered).toHaveLength(1);
        expect(
          await writer.query(
            `select i.payload->>'outcome' outcome,i.access_target#>>'{frozen,head}' head,i.access_target#>>'{frozen,mr}' mr,d.claim_token from integration_inbox i join integration_inbox_deliveries d on d.inbox_id=i.id where d.id=$1`,
            [must(delivered[0], "delivery").id],
          ),
        ).toEqual([{ outcome: "failed", head: f.id, mr: "7", claim_token: null }]);
      } finally {
        recorder.stop();
        recorder.restore();
      }
      const proof = recorder.queries.find((q) => q.label === "ci" && owner(q.sql));
      const prior = recorder.queries.find((q) => q.label === "ci" && episode(q.sql));
      const current = recorder.queries.find((q) => q.label === "delivery" && episode(q.sql));
      if (!proof || !prior || !current)
        throw Error("missing preflight, settlement or delivery read");
      const readers = must(
        recorder.queries.find((q) => handoff(q.sql)),
        "handoff",
      );
      await probeGitlabOwners(writer, size, request, proof, prior, current, readers, f.artifactId);
      // The linked head is now gone; the designated PR still reads the handoff.
      expect(await writer.query(readers.sql, readers.parameters)).toEqual([{ task_id: f.taskId }]);
    },
    60000,
  );

  async function machineTick(lane: string) {
    const api = createForgeMachineJobs(reader.db, machine());
    const job = api.jobs.find((j) => j.name === "forge-pinned-" + lane);
    if (!job) throw Error(lane);
    const items = await job.claim(reader.db, { limit: 4 });
    for (const item of items) expect(await executeMachine(job, item)).toEqual({ next: null });
    return items;
  }
  function machine() {
    return createForgeMachine(reader.db, { upgrade: () => Promise.reject(Error("no hooks")) });
  }
  it("pinned Retry rejects a stale shared claim and delivers via B during A deletion", async () => {
    const a = await pinnedFixture();
    const b = await pinnedFixture("github", { otherToken: true });
    await b.activate();
    await b.attempt();
    const stale = await b.claim();
    expect(stale.owners).toHaveLength(2);
    await writer.query(
      "update projects set canvas_deletion_started_at=clock_timestamp() where id=$1",
      [a.projectId],
    );
    await a.push(later);
    await holder.query("begin");
    try {
      await holder.query("select id from tasks where id=$1 for update", [a.taskId]);
      expect(await b.job.run(stale)).toMatchObject({ preserveRetry: true });
      expect(b.sends).toEqual([]);
      await writer.query(
        "update forge_ci_head_states set claim_token=null,claim_until=null,due_at=to_timestamp(1) where id=$1",
        [b.id],
      );
      const claim = await b.claim();
      expect(claim.owners.map((o) => o.pin.projectId)).toEqual([b.projectId]);
      const oldId = randomUUID();
      await b.db.insert(heads).values({
        ...claim.row,
        headSha: later,
        id: oldId,
        projectIds: [a.projectId],
        dueAt: new Date(1),
        claimToken: null,
        claimUntil: null,
        pendingAttempts: [],
      });
      const old = () => b.db.select().from(heads).where(eq(heads.id, oldId));
      const initial = await old();
      b.replies.push(denied);
      await b.job.complete(claim, await b.job.run(claim));
      expect(await old()).toEqual(initial);
      expect(await b.read()).toMatchObject({ retryLastError: "external_cause_blocked" });
      const { clearExternalFailureCauses } = await import("@/server/external-failure");
      const [cause] = await b.db
        .select()
        .from(externalFailureCauses)
        .where(eq(externalFailureCauses.workKind, "forge_ci_read:readCommitChecks"));
      if (!cause) throw Error("missing block");
      await writer.query(
        "insert into external_failure_blocked_work(cause_id,work_kind,work_id,blocked_at,unblock_pending_at,unblock_episode) values ($1,'forge_ci_head_states',$2,clock_timestamp(),clock_timestamp(),$3)",
        [cause.id, oldId, cause.episode],
      );
      await clearExternalFailureCauses(
        b.db,
        { accountId, credentialKey: cause.credentialKey },
        "resume B",
      );
      expect(await old()).toEqual(initial);
      b.replies.push(inventory("failure"));
      const live = await b.claim();
      const m = machine();
      await m.ci.complete(live, await m.ci.run(live));
      await m.drain();
      expect(
        (await b.db.select().from(pendingAgentInputs)).filter((r) => r.integrationDeliveryId),
      ).toMatchObject([{ taskId: b.taskId }]);
      expect(b.sends.filter((x) => x === "readCommitChecks")).toHaveLength(2);
    } finally {
      await holder.query("rollback");
    }
  });

  async function blockedFixture(shared = false) {
    const a = shared ? await pinnedFixture() : null;
    const f = await pinnedFixture("github", { otherToken: shared });
    if (a) {
      await writer.query(
        "delete from account_integration_projects where account_integration_id=$1",
        [a.baseline.integrationId],
      );
      expect((await f.read()).projectIds).toContain(a.projectId);
    }
    f.replies.push(denied);
    expect(await f.run()).toMatchObject({ retryLastError: "external_cause_blocked", dueAt: null });
    const [cause] = await f.db
      .select()
      .from(externalFailureCauses)
      .where(eq(externalFailureCauses.workKind, "forge_ci_read:readCommitChecks"));
    if (!cause?.blockedAt) throw Error("Expected blocked read");
    const { externalFailureRouter } = await import("@/server/trpc/routers/external-failure");
    const context = callerContext(f.db, actorUserId);
    const apiFor = (db: AppDb) =>
      externalFailureRouter.createCaller({
        ...context,
        db,
        session: {
          ...context.session,
          session: { ...context.session.session, activeOrganizationId: accountId },
        },
      });
    const api = apiFor(f.db);
    const status = () => apiFor(reader.db).listForProject({ projectId: f.projectId });
    const links = () =>
      writer.query(
        "select cause_id,unblock_pending_at from external_failure_blocked_work where work_id=$1",
        [f.id],
      );
    expect(await links()).toHaveLength(1);
    if (a) {
      await writer.query("delete from tasks where project_id=$1", [a.projectId]);
      await writer.query("delete from workflows where project_id=$1", [a.projectId]);
      await writer.query("delete from projects where id=$1", [a.projectId]);
      expect(await links()).toHaveLength(1);
    }
    const age = async () => {
      await writer.query(
        "update forge_ci_head_states set created_at=clock_timestamp()-interval '25 hours'",
      );
      await writer.query(
        "update external_failure_blocked_work set blocked_at=clock_timestamp()-interval '25 hours'",
      );
    };
    const expire = async (tables = ["forge_ci_head_states", "external_failure_blocked_work"]) => {
      const { runTasklessExpiry } = await import("@/server/scheduler/taskless-expiry");
      await runTasklessExpiry(f.db, { tables });
    };
    return { f, cause, links, age, expire, api, status };
  }

  it("pinned Retry stays visible under a held task", async () => {
    const { f, api, cause } = await blockedFixture();
    await holder.query("begin");
    try {
      await holder.query("select id from tasks where id=$1 for update", [f.taskId]);
      expect((await api.listForProject({ projectId: f.projectId })).failures).toMatchObject([
        { id: cause.id },
      ]);
      expect((await f.read()).retryLastError).toBe("external_cause_blocked");
    } finally {
      await holder.query("rollback");
    }
    await api.retry({ causeId: cause.id });
    expect((await f.read()).dueAt).not.toBeNull();
  });

  it("pinned Retry and claim ignore an obsolete designation under a held sibling task", async () => {
    const { f, api, cause, links } = await blockedFixture();
    const peer = await pinnedFixture("github", { otherToken: true, skipDemand: true });

    const { publication } = await peer.attempt();
    const id = await armFixtureRequest(peer);
    const [request] = await writer.query<{ designation: string }>(
      "select payload->>'designationId' as designation from integration_inbox where id=(select inbox_id from integration_inbox_deliveries where id=$1)",
      [id],
    );
    expect(request?.designation).toBe(publication.id);
    expect((await f.read()).projectIds).toContain(peer.projectId);
    await writer.query("update task_results set current_attempt_id=null where task_id=$1", [
      peer.taskId,
    ]);

    await peer.db
      .update(artifacts)
      .set({ refData: { ...peer.data, headSha: later } })
      .where(eq(artifacts.id, peer.artifactId));
    const { lockedCiTask } = await import("@/server/integrations/forge/ci-pinned-owners");
    expect(await peer.db.transaction((tx) => lockedCiTask(tx, peer.taskId, sha))).toBeNull();

    expect((await f.read()).dueAt).toBeNull();
    await holder.query("begin");
    try {
      await holder.query("select id from tasks where id=$1 for update", [peer.taskId]);
      await api.retry({ causeId: cause.id });
      expect(await links()).toHaveLength(0);
      expect((await f.read()).dueAt).not.toBeNull();
      const claim = await f.claim();
      expect(claim.owners.map((o) => o.taskId)).toEqual([f.taskId]);
    } finally {
      await holder.query("rollback");
    }
  });

  it("pinned restart defers busy inventory renewal without settling a partial read", async () => {
    const f = await pinnedFixture("gitlab", { pushOnly: false });
    await writer.query("update forge_ci_head_states set due_at=to_timestamp(1)");
    const scope = await import("@/server/git/remote-credentials");
    const spy = vi.spyOn(scope, "pinnedCiProvider");

    f.hooks.after = async () => {
      f.hooks.after = undefined;
      await holder.query("begin");
      await holder.query("select id from forge_ci_head_states where id=$1 for update", [f.id]);
    };

    try {
      await machine().restart();
      expect(spy).toHaveBeenCalled();
      expect(f.sends.filter((x) => x === "readCommitChecks")).toEqual([]);
      expect(await f.read()).toMatchObject({
        inventoryStatus: null,
        retryAttempts: 0,
        claimToken: expect.any(String) as string,
      });
      expect(f.sends[0]).toBe("getPullRequestTarget");
    } finally {
      spy.mockRestore();
      await holder.query("rollback");
    }
    await writer.query("update forge_ci_head_states set claim_until=to_timestamp(1)");
    await machine().restart();
    expect(f.sends.filter((x) => x === "readCommitChecks")).toHaveLength(1);
    expect(await f.read()).toMatchObject({ claimToken: null, retryAttempts: 0 });
  });

  it("pinned restart keeps a sent response through a cause lock", async () => {
    const f = await pinnedFixture("github", { pushOnly: true });
    for (const failure of [false, true]) {
      await f.demand();
      await writer.query("update forge_ci_head_states set due_at=to_timestamp(1)");
      if (failure) f.replies.push(denied);
      f.hooks.after = async () => {
        f.hooks.after = undefined;
        await holder.query("begin");
        await holder.query("select pg_advisory_xact_lock(hashtextextended($1,1163412307))", [
          JSON.stringify(accountId),
        ]);
      };
      const fake = useFakeContentionClock();
      const pause = fake.sleep.getMockImplementation();
      let released = false;
      fake.sleep.mockImplementation(async (ms) => {
        await pause?.(ms);
        if (fake.elapsed() > 2100 && !released) {
          released = true;
          await holder.query("rollback");
        }
      });
      try {
        await machine().restart();
        if (failure) expect(released).toBe(true);
        expect(f.sends).toHaveLength(failure ? 2 : 1);
        expect(await f.read()).toMatchObject(
          failure
            ? { retryLastError: "external_cause_blocked", claimToken: null }
            : { inventoryStatus: "passed", claimToken: null },
        );
      } finally {
        fake.restore();
        await holder.query("rollback");
      }
    }
  });

  it("pinned restart restores certified unsent ci without ingress", async () => {
    const f = await pinnedFixture("github", { pushOnly: true });
    await writer.query("update forge_ci_head_states set due_at=to_timestamp(1)");
    const table = "forge_ci_head_states";
    const read = () =>
      writer.query(`select claim_token,claim_until,due_at,retry_attempts from ${table}`);
    for (const block of ["account", "credential", "newer"]) {
      let captured: Awaited<ReturnType<typeof read>> = [];
      f.hooks.before = async () => {
        f.hooks.before = undefined;
        captured = await read();
        if (block === "newer") await writer.query(`update ${table} set due_at=to_timestamp(2)`);
        await holder.query("begin");
        if (block === "account")
          await holder.query("select id from accounts where id=$1 for update", [accountId]);
        else
          await holder.query("select id from account_integrations where id=$1 for update", [
            f.baseline.integrationId,
          ]);
      };
      try {
        await machine().restart();
        expect(f.sends).toEqual([]);
        expect(captured).toMatchObject([
          { claim_token: expect.any(String) as string, due_at: null },
        ]);
        if (block === "account") expect(await read()).toEqual(captured);
        else
          expect(await read()).toMatchObject([
            {
              claim_token: null,
              due_at: block === "newer" ? new Date(2000) : (expect.any(Date) as Date),
              retry_attempts: 0,
            },
          ]);
      } finally {
        await holder.query("rollback");
      }
      if (block === "account")
        await writer.query(`update ${table} set claim_until=to_timestamp(1)`);
    }
    await machine().restart();
    expect(f.sends).toEqual(["readCommitChecks"]);
  });

  it("pinned restart lets a later poll finish before adopt settlement", async () => {
    const a = await pinnedFixture();
    const b = await pinnedFixture("github", { otherToken: true });
    const firstId = await armFixtureRequest(a),
      secondId = await armFixtureRequest(b);
    await writer.query("update integration_inbox set created_at=to_timestamp(1) where task_id=$1", [
      a.taskId,
    ]);
    const poll = await import("@/server/integrations/forge/request-work");
    const actual = poll.pollRequest;
    const secondDone = makeGate(),
      retry = makeGate();
    const spy = vi.spyOn(poll, "pollRequest").mockImplementation(async (db, id) => {
      const result = await actual(db, id);
      if (id === secondId && result) secondDone.arrive();
      return result;
    });
    const pause = vi.spyOn(contentionRetryClock, "sleep").mockImplementation(() => {
      retry.arrive();
      return retry.released;
    });
    b.hooks.after = async () => {
      const initial = b.sends.length === 1;
      b.hooks.closed = false;
      b.hooks.advance = initial ? later : undefined;
      if (!initial) return;
      await holder.query("begin");
      await holder.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
        JSON.stringify(["forge-ci-head", accountId, "github", new URL(REPO).host, "41", later]),
      ]);
    };
    const pending = machine().restart();
    try {
      await awaitGateBeforeSettle(retry, pending, "first settlement yielded");
      await awaitGateBeforeSettle(secondDone, pending, "later poll committed");
      expect(b.sends).toEqual(["getPullRequest", "getPullRequest"]);
      const [old] = await b.db
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.id, firstId));

      expect(old?.status).toBe("settled");
      expect(await a.pr()).toMatchObject({ headSha: later });
    } finally {
      await holder.query("rollback");
      retry.release();
      await pending.finally(() => {
        spy.mockRestore();
        pause.mockRestore();
      });
    }
    expect(b.sends).toEqual(["getPullRequest", "getPullRequest"]);
    expect(await b.db.select().from(heads).where(eq(heads.headSha, later))).toHaveLength(1);
  });

  async function enableCiAutomation(
    {
      projectId,
      remoteId,
      host,
      provider,
      connectionKey,
    }: {
      projectId: string;
      remoteId: string;
      host: string;
      provider: "github" | "gitlab";
      connectionKey: string;
    },
    revise?: string,
    branch?: string,
  ) {
    const db = writer.db;
    const { CI_FOLLOWUP_TEMPLATE } = await import("@/server/integrations/forge/seed-definitions");
    ensureRoutingProviders();
    await db
      .delete(projectMembers)
      .where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.userId, actorUserId)));
    if (!revise)
      await db
        .update(projectGitRemotes)
        .set({
          forgeAutomation: {
            provider,
            host: host,
            repositoryId: "41",
            connectionKey,
            runtimeId: "r",
            runAsUserId: actorUserId,
            implementWorkflowId: "implement",
            converseWorkflowId: "converse",
          },
        })
        .where(eq(projectGitRemotes.id, remoteId));
    return db.transaction(async (tx) => {
      await lockRemoteCoverage(tx, accountId);
      const frozen = await prepareForgeRemoteAuthority(tx, {
        accountId,
        projectId,
        remoteId: remoteId,
      });
      if (!frozen) throw Error("missing authority");
      return withForgeRemotePublication(tx, frozen, async () => {
        const eventType = provider + ".ci";
        const definition = {
          name: "CI failures",
          action: "follow_up" as const,
          runAsUserId: actorUserId,
          trigger: {
            provider,
            eventTypes: [eventType],
            authorityConfig: {
              ...frozen.config,
              repository: { host: host, id: "41" },
            },
            ...(branch ? { filter: { subject: { branch } } } : {}),
            conditions: [{ path: "payload.outcome", op: "eq" as const, value: "failed" }],
          },
          config: {
            ownerResolver: "task_code",
            messages: { [eventType]: CI_FOLLOWUP_TEMPLATE },
            channelReplies: "{event.text}",
            attachAsChannel: false,
            afterClose: { mode: "stop" as const, ttlDays: 0 },
          },
        };
        if (revise) {
          const { prepareLoopRevision } =
            await import("@/server/integrations/routing/metadata-authority");
          const { publishLoopRevision } =
            await import("@/server/integrations/routing/loop-publication");
          definition.config.messages[eventType] = "Changed message";
          const authored = { ...definition, loopId: revise };
          await prepareLoopRevision(tx, revise, authored);
          await publishLoopRevision(tx, authored, actorUserId);
          return null;
        }
        const initial = { ...definition, projectId };
        await prepareLoopCreation(tx, initial);
        return createLoop(tx, initial, actorUserId, { enabled: true });
      });
    });
  }
  async function pinnedFixture(
    provider: "github" | "gitlab" = "github",
    opts: {
      legacy?: boolean;
      appReader?: boolean;
      pushOnly?: boolean;
      unsupported?: boolean;
      otherToken?: boolean;
      head?: string;
      skipDemand?: boolean;
      devHook?: "stopped" | "passed" | "pending" | "lagging" | "lagging-pass";
      queuedHook?: { status: "running" | "failed"; before: () => Promise<void> };
      mr?: number;
    } = {},
  ) {
    const sha = opts.head ?? defaultHead;
    const db = writer.db;
    const github = provider === "github";
    const origin = github ? ORIGIN : GITLAB_ORIGIN;
    const repoUrl = github ? REPO : GITLAB_REPO;
    const otherUrl = github ? OTHER_REPO : GITLAB_SIBLING;
    const task = await scaffoldTask(db, {
      accountId,
      userId: actorUserId,
      withWorker: false,
      repository: false,
    });
    const { projectId, taskId } = task;
    await putSealedSecret(db, {
      accountId,
      scope: "project",
      scopeId: projectId,
      name: SECRET_NAMES.gitToken,
      ...(await sign("synthetic-scalar", origin)),
    });
    const number = opts.mr ?? 7;
    const providerId = String(494 + number);
    const url = (n: number) => repoUrl + (github ? "/pull/" : "/-/merge_requests/") + n;
    const prUrl = url(number);
    const data = {
      headSha: sha,
      headBranch: "b1",
      providerTargetBranch: "main",
      providerId,
      repository: { provider, host: new URL(repoUrl).host, forgeRepoId: "41" },
    };
    const artifactId = randomUUID(),
      sibling = randomUUID();
    if (!opts.pushOnly)
      await db.insert(artifacts).values([
        {
          id: artifactId,
          taskId,
          ...(await allocateProjectArtifactSerial(db, taskId)),
          type: "pr",
          prUrl,
          prNumber: number,
          refData: data,
        },
        {
          id: sibling,
          taskId,
          ...(await allocateProjectArtifactSerial(db, taskId)),
          type: "pr",
          prUrl: prUrl.replace(repoUrl, otherUrl),
          prNumber: number,
          refData: { ...data, repository: { ...data.repository, forgeRepoId: "42" } },
        },
      ]);
    const { integrationId } = await createGitPat(db, {
      accountId,
      actorUserId,
      gitProvider: provider,
      repoUrls: [repoUrl, otherUrl],
      token: await sign(opts.otherToken ? REPLACEMENT : TOKEN, origin),
      access: { mode: "selected_projects", projectIds: [projectId] },
    });
    const pat = await integrationRow(integrationId);
    if (!pat) throw Error("missing reader");
    const baseline = {
      accountId,
      actorUserId,
      integrationId,
      lifecycleRevision: pat.lifecycleRevision,
      accessRevision: pat.accessRevision,
    };
    const attach = (url: string, forgeRepoId: string) =>
      db.transaction((tx) =>
        insertProjectRemote(tx, {
          accountId,
          projectId,
          repoUrl: url,
          name: forgeRepoId === "41" ? "tested" : "other",
          gitProvider: provider,
          origin,
          defaultBranch: "main",
          forgeRepoId,
          state: "attached",
        }),
      );
    const b = await attach(repoUrl, "41");
    if (opts.legacy) {
      const { legacyOriginId } = await import("@/server/git/legacy-authority");
      const original = legacyOriginId({ projectId, accountId });
      await db
        .update(projectGitRemotes)
        .set({ id: original })
        .where(eq(projectGitRemotes.id, b.id));
      b.id = original;
    }
    if ((opts.legacy || opts.appReader) && github) {
      await app("99");
      await writer.query(
        'update account_integrations set config=jsonb_set(config,\'{capabilities,permissions}\',(config#>\'{capabilities,permissions}\') || \'{"pull_requests":"write","statuses":"read","checks":"read","actions":"read"}\'::jsonb) where id=\'99\'',
      );
    }
    const a = await attach(otherUrl, "42");
    await db
      .update(tasks)
      .set({ remoteId: b.id, baseBranch: "main", deliveryCode: "required" })
      .where(eq(tasks.id, taskId));
    const push = (headSha: string) =>
      db.insert(gitPushRequests).values({
        id: randomUUID(),
        taskId,
        projectId,
        coordinatorAgentId: task.coordinator.id,
        runtimeId: "r",
        repoUrl,
        gitProvider: provider,
        forgeRepoId: "41",
        defaultBranch: "main",
        branch: "b1",
        origin: "manual",
        timeoutSeconds: 10,
        state: "succeeded",
        headSha,
        deadlineAt: new Date(),
        completedAt: new Date(),
        createdAt: new Date(headSha === sha ? 1000 : 2000),
      });
    if (opts.pushOnly) await push(sha);
    async function connect(capabilities: string[] = [...PINNED_GITLAB_CI]) {
      const { runtimeId } = await createTestRuntime(db, { accountId });
      await connectTestRuntime(db, runtimeId, {
        session: registerStubRuntimeSocket(runtimeId, capabilities),
      });
      await db.update(runtimes).set({ capabilities }).where(eq(runtimes.id, runtimeId));
      return runtimeId;
    }
    const compatible = !github && !opts.unsupported ? await connect() : null;
    const retainedDevHead = opts.devHook
      ? await (async () => {
          // Model a stopped scalar worker using only the persisted handoff fields.
          // Native CI owns the first read after this fixture is restored.
          if (github) throw Error("The retained pipeline fixture requires GitLab");
          const { ciInventoryFingerprint } =
            await import("@/server/integrations/forge/ci-aggregate");
          const { readCommitChecksValueSchema } = await import("@/server/runtime/protocol");
          expect(
            await reader.db.transaction((tx) => demandPinnedCi(tx, { taskId, sha, artifactId })),
          ).toBe(true);
          const initial = await read();
          const [clockRow] = await reader.query<{ at: Date }>("select clock_timestamp() as at");
          if (!clockRow) throw Error("Missing historical worker clock");
          const { at } = clockRow;
          const unread = opts.devHook === "stopped";
          const passed = opts.devHook === "passed" || opts.devHook === "lagging-pass";
          const lagging = opts.devHook === "lagging" || opts.devHook === "lagging-pass";
          const status = unread ? null : passed ? "passed" : lagging ? "unknown" : "pending";
          const inventory = readCommitChecksValueSchema.parse(devPending());
          if (inventory.status !== "ok") throw Error("Unexpected inventory fixture");
          const clock = unread
            ? null
            : lagging
              ? "lagging"
              : ciInventoryFingerprint(inventory.items);
          let dueAt = passed ? null : new Date(at.getTime() + (unread ? 0 : 30_000));
          if (opts.queuedHook) {
            await opts.queuedHook.before();
            const [observed] = await reader.query<{ at: Date }>("select clock_timestamp() as at");
            if (!observed) throw Error("Missing historical hook clock");
            dueAt = new Date(
              observed.at.getTime() + (opts.queuedHook.status === "running" ? 30_000 : 0),
            );
          }
          const green = readCommitChecksValueSchema.parse(pipeline(71, 502, "success", "tests"));
          if (green.status !== "ok") throw Error("Unexpected settled inventory fixture");
          if (!unread)
            await db
              .update(artifacts)
              .set({
                refData: {
                  ...data,
                  ci_tests: passed ? "success" : "running",
                  ciRun: {
                    pipelineId: 71,
                    jobs: {
                      tests: { id: 502, name: "tests", status: passed ? "success" : "running" },
                    },
                  },
                },
              })
              .where(eq(artifacts.id, artifactId));
          const [retained] = await db
            .update(heads)
            .set({
              prWitnesses: [{ prNumber: number, pipelineSha: "c".repeat(40) }],
              inventoryStatus: status,
              pendingSince: unread ? null : at,
              pendingFingerprint: clock,
              dueAt,
              coveredDemandRevision: unread ? 0 : initial.demandRevision,
              demandRevision: initial.demandRevision + Number(Boolean(opts.queuedHook)),
              terminalDemand: !passed || opts.queuedHook?.status === "failed",
              settledDemand: unread || opts.queuedHook?.status === "failed",
              generation: passed ? 1 : 0,
              lastOutcome: passed ? "passed" : null,
              lastFingerprint: passed ? ciInventoryFingerprint(green.items) : null,
            })
            .where(eq(heads.id, initial.id))
            .returning();
          if (!retained) throw Error("Missing retained CI head");
          return retained;
        })()
      : null;
    await db.transaction((tx) => setDefaultProjectRemote(tx, { accountId, projectId, id: a.id }));
    const notices: number[] = [];
    const receipt: PinnedCiReceiptWriter = async (
      tx,
      { accountId, provider, occurrenceId, payload, mr, requestId, revision, fingerprint, owners },
    ) => {
      if (owners.length && mr !== undefined) notices.push(mr);
      const actor = { providerUserId: "", isBot: true, machine: true };
      const receivedAt = new Date();
      await tx.insert(integrationInbox).values({
        accountId,
        provider,
        occurrenceId,
        payload,
        receivedAt,
        connectionKey: provider === "gitlab" ? "forge_machine:ci:v1" : projectId,
        payloadHash: "a".repeat(64),
        eventClass: "provider_state_fact",
        eventType: "ci",
        actor,
        envelope: {
          provider,
          type: "ci",
          actor,
          subject: {},
          receivedAt: receivedAt.toISOString(),
        },
        accessTarget: {
          kind: "forge",
          frozen: {
            ...(payload.settlement && { head: payload.settlement.headStateId }),
            ...(mr !== undefined && { mr }),
            ...(requestId && { requestId }),
            ...(revision && { revision }),
            ...(fingerprint && { fingerprint }),
          },
        },
      });
      return true;
    };
    const job = pinnedCiJob(reader.db, receipt);
    const input = { taskId, sha, ...(opts.pushOnly ? {} : { artifactId }) };
    const demand = () => db.transaction((tx) => demandPinnedCi(tx, input));
    if (!opts.skipDemand && !retainedDevHead) expect(await demand()).toBe(true);
    async function read() {
      const [row] = await db.select().from(heads).where(eq(heads.headSha, sha));
      if (!row) throw Error("no demand");
      return row;
    }
    if (retainedDevHead) expect(await read()).toEqual(retainedDevHead);
    const { id } = await read();
    const claim = async () => {
      const { id, dueAt, retryNotBefore } = await read();
      const deadline = Math.max(Date.now(), dueAt?.getTime() ?? 0, retryNotBefore?.getTime() ?? 0);
      const c = await job.claim(id, new Date(deadline + 1));
      if (!c) throw Error("head not claimed");
      return c;
    };
    const run = async () => {
      const c = await claim();
      const out = await job.run(c);
      await job.complete(c, out);
      return read();
    };
    const sends: string[] = [];
    const peers: string[] = [];
    const mrReads: number[] = [];
    const replies: object[] = [];
    const original = vi.mocked(sendRuntimeCommand).getMockImplementation();
    const hooks: {
      before?: () => Promise<void>;
      after?: () => Promise<void>;
      merged?: boolean;
      closed?: boolean;
      target?: string;
      advance?: string;
      readSha?: string;
      movedMr?: number;
      missingMr?: number;
      failedMr?: number;
      requestError?: "unauthorized" | "transient";
      denyMr?: boolean;
      mergeable?: boolean | null;
    } = {};
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      const cmd = args[1];
      if (
        cmd.type !== "ProviderOp" ||
        ![
          "resolveTagCommit",
          "readCommitChecks",
          "getPullRequestTarget",
          "getPullRequest",
          "readFailedJobDetails",
          "listCiJobArtifacts",
        ].includes(cmd.op.type)
      ) {
        if (!original) throw Error("no runtime");
        return original(...args);
      }
      await hooks.before?.();
      const ack = await acceptRuntimeCommand(...args);
      sends.push(cmd.op.type);
      peers.push(args[0]);
      expect(cmd.repoUrl).toBe(repoUrl);
      expect(cmd.op).toMatchObject({ expectedRepositoryId: "41" });
      await hooks.after?.();
      let value: object;
      if (cmd.op.type === "resolveTagCommit") {
        expect(args[7]).toBe("repository-bound-reads-v1");
        expect(cmd.op).toMatchObject({ tag: "build/v1" });
        value = { sha, annotated: true };
      } else if (cmd.op.type === "getPullRequest") {
        if (hooks.requestError)
          return {
            ...ack,
            result: {
              ok: false,
              error: {
                class: hooks.requestError,
                httpStatus: hooks.requestError === "unauthorized" ? 401 : 503,
                message: "failed",
              },
            },
          };
        if (hooks.denyMr) return { ...ack, result: denied };
        value = {
          id: providerId,
          number,
          state: hooks.merged ? "merged" : hooks.closed ? "closed" : "open",
          closedAt: hooks.closed ? new Date().toISOString() : null,
          webUrl: prUrl,
          mergeable: hooks.mergeable ?? null,
          mergeabilityState: hooks.mergeable === true ? "settled" : "checking",
          targetBranch: hooks.target ?? "main",
          headBranch: "b1",
          headSha: hooks.advance ?? sha,
          sourceRepositoryId: "41",
          targetRepositoryId: "41",
          mergeCommitSha: hooks.merged ? "c".repeat(40) : null,
          mergedAt: hooks.merged ? new Date().toISOString() : null,
        };
      } else if (cmd.op.type === "getPullRequestTarget") {
        expect(args[7]).toBe(SCOPED_GITLAB_CI);
        if (hooks.missingMr === cmd.op.number) return { ...ack, result: vanished };
        if (hooks.denyMr) return { ...ack, result: denied };
        value = {
          id: String(494 + cmd.op.number),
          number: cmd.op.number,
          state: "open",
          webUrl: url(cmd.op.number),
          mergeable: true,
          targetBranch: "main",
          headBranch: "b1",
          headSha: hooks.movedMr === cmd.op.number ? "d".repeat(40) : sha,
          mergeCommitSha: null,
          mergedAt: null,
          headRepository: { id: "41", fullPath: "team/subgroup/app" },
        };
      } else if (cmd.op.type === "readFailedJobDetails")
        value = { annotations: [], logText: "failed build output" };
      else if (cmd.op.type === "listCiJobArtifacts")
        value = { scope: "job:9", artifacts: [], truncated: false };
      else {
        expect(cmd.op).toMatchObject({
          sha: hooks.readSha ?? sha,
          ...(github ? {} : { verifyEmptyCommit: true }),
        });
        if (!github) {
          expect(runtimeHasCapability(args[0], SCOPED_GITLAB_CI)).toBe(true);
          expect(runtimeHasCapability(args[0], GITLAB_CI_PROOF)).toBe(true);
          if (cmd.op.type === "readCommitChecks" && cmd.op.pullRequestNumber) {
            mrReads.push(cmd.op.pullRequestNumber);
            expect(cmd.op.expectedPullRequestId).toBe(String(494 + cmd.op.pullRequestNumber));
          }
        }
        value =
          cmd.op.type === "readCommitChecks" &&
          hooks.failedMr &&
          cmd.op.pullRequestNumber === hooks.failedMr
            ? pipeline(10, 10, "failure")
            : (replies.shift() ??
              (cmd.op.type === "readCommitChecks" && cmd.op.expectedPullRequestId
                ? pipeline(9)
                : inventory()));
      }
      if (
        !github &&
        cmd.op.type === "readCommitChecks" &&
        "items" in value &&
        Array.isArray(value.items)
      ) {
        expect(cmd.op.separatePipelines).toBe(true);
        expect(cmd.op.proveTagExclusions).toBe(true);
        if ("commonPipelineIds" in value) return { ...ack, result: { ok: true, value } };
        const bound = "mrPipelineId" in value ? value.mrPipelineId : undefined;
        const items = (value.items as { kind: string; id: string }[]).map((i) => ({
          ...i,
          kind: "pipeline",
          pipelineId: i.id,
        }));
        value = {
          excludedTagPipelineIds: [],
          ...value,
          ...(!cmd.op.pullRequestNumber ? { settlements: [] } : {}),
          items: items.flatMap((i) => [
            i,
            ...("conclusion" in i && i.conclusion === "failure"
              ? [
                  {
                    ...i,
                    id:
                      ("failedJobs" in value && Array.isArray(value.failedJobs)
                        ? (value.failedJobs as { jobId: string }[])[0]?.jobId
                        : undefined) ?? "9",
                    kind: "job",
                  },
                ]
              : []),
          ]),
          commonPipelineIds: items.filter((i) => i.id !== bound).map((i) => i.id),
        };
      }
      return { ...ack, result: "ok" in value ? value : { ok: true, value } };
    });
    const pr = async (id = artifactId) =>
      (await db.select().from(artifacts).where(eq(artifacts.id, id)))[0]?.refData;
    async function snapshotAttempt() {
      const { resultId, attemptId } = await seedSubmittedResult(db, taskId, "ready");
      const primaryItemId = randomUUID();
      await db.insert(resultItems).values({
        id: primaryItemId,
        projectId,
        attemptId,
        position: 0,
        registeredType: "repository_snapshot",
        role: "primary",
        title: "code",
        displayMetadata: {},
        snapshotSourceTaskId: taskId,
        snapshotBranch: "b1",
        snapshotHeadSha: sha,
        snapshotProvider: provider,
      });
      return { resultId, attemptId, primaryItemId };
    }
    async function submit(previous?: string) {
      const { resultId, attemptId, primaryItemId } = previous
        ? await db.transaction(async (tx) => {
            const [old] = await tx
              .update(resultAttempts)
              .set({ state: "changes_requested" })
              .where(eq(resultAttempts.id, previous))
              .returning();
            if (!old) throw Error("missing previous Result");
            const id = randomUUID();
            await tx.insert(resultAttempts).values({
              ...old,
              id,
              attemptNumber: old.attemptNumber + 1,
              commandId: randomUUID(),
              state: "submitted",
            });
            await tx
              .update(taskResults)
              .set({ currentAttemptId: id })
              .where(eq(taskResults.id, old.resultId));
            const [item] = await tx
              .select()
              .from(resultItems)
              .where(eq(resultItems.attemptId, previous));
            if (!item) throw Error("missing item");
            const primaryItemId = randomUUID();
            await tx.insert(resultItems).values({ ...item, id: primaryItemId, attemptId: id });
            return { resultId: old.resultId, attemptId: id, primaryItemId };
          })
        : await snapshotAttempt();
      const publication = {
        id: randomUUID(),
        projectId,
        taskId,
        resultId,
        attemptId,
        primaryItemId,
        provider,
        providerPullRequestId: providerId,
        providerPullRequestNumber: number,
        providerPullRequestUrl: prUrl,
        baseBranch: "main",
        headBranch: "b1",
        submittedHeadSha: sha,
        publicationCommandId: randomUUID(),
      };

      const ready = () =>
        db.transaction((tx) =>
          readPinnedReviewReadiness(tx, {
            taskId,
            sha,
            attemptId,
            phaseChangedAt: new Date(0),
            now: clock,
          }),
        );
      const request = () => db.transaction((tx) => demandPinnedCi(tx, { taskId, sha, attemptId }));
      return { ready, attemptId, publication, request };
    }
    async function attempt(previous?: string) {
      const current = await submit(previous);
      if (!opts.pushOnly) await db.insert(resultAttemptPublications).values(current.publication);
      expect(await current.request()).toBe(true);
      return current;
    }
    async function publishing(previous?: string) {
      const { armResultPublicationRequested } =
        await import("@/server/engine/results/publication-request");
      const { readLifecycleOwnerIds } = await import("@/server/engine/task-owner-state");
      const current = await submit(previous);
      const { publication, attemptId } = current;
      const { headBranch, baseBranch, resultId } = publication;
      const coord = task.coordinator.id;
      await db.update(tasks).set({ deliveryCode: "required" }).where(eq(tasks.id, taskId));
      await db
        .update(agents)
        .set({
          branchName: headBranch,
          executionProjectId: projectId,
          turnIncarnationId: randomUUID(),
          executionRepo: {
            kind: "git",
            projectId,
            repoUrl,
            effectiveRepoUrl: repoUrl,
            gitProvider: provider,
            defaultBranch: baseBranch,
            readOnly: false,
            verifiedOwner: { provider, forgeOrigin: origin, repositoryId: "41" },
          },
        })
        .where(eq(agents.id, coord));
      await db.insert(artifacts).values({
        ...(await allocateProjectArtifactSerial(db, taskId)),
        id: ulid(),
        taskId,
        agentId: coord,
        title: "commit",
        type: "commit",
        refData: { branch: headBranch, sha },
      });
      await db.transaction(async (tx) => {
        const [state] = await tx.select().from(taskStates).where(eq(taskStates.taskId, taskId));
        if (!state?.lastLifecycleEventId) throw Error("missing submission");
        expect(
          await armResultPublicationRequested(tx, {
            taskId,
            resultId,
            attemptId,
            cycle: state.cycle,
            previousLifecycleEventId: state.lastLifecycleEventId,
            ownerSnapshot: await readLifecycleOwnerIds(tx, taskId, state.cycle),
          }),
        ).toBe(true);
      });
      const publish = () =>
        db.transaction(async (tx) => {
          const at = new Date().toISOString();
          await tx.insert(forgeSelfOperations).values({
            accountId,
            taskId,
            provider,
            host: new URL(repoUrl).host,
            repoId: "41",
            target: headBranch,
            kind: "pr_adopt",
            ownerKey: "pinned-pr-v1:adopt:" + randomUUID(),
            prEvidence: {
              projectId,
              cycle: 1,
              repoUrl,
              headBranch,
              baseBranch,
              completedAt: at,
              deadlineAt: at,
              request: {
                id: providerId,
                number,
                url: prUrl,
                sourceRepositoryId: "41",
                targetRepositoryId: "41",
              },
            },
          });
          await tx
            .update(taskEffects)
            .set({
              state: "succeeded",
              resultPublishStage: "finalize",
              resultPublishProviderPullRequestId: providerId,
              resultPublishProviderPullRequestNumber: number,
              resultPublishProviderPullRequestUrl: prUrl,
            })
            .where(
              and(
                eq(taskEffects.taskId, taskId),
                eq(taskEffects.effectKind, "result_publish"),
                eq(taskEffects.target, attemptId),
              ),
            );
          await tx
            .insert(resultAttemptPublications)
            .values({ ...publication, publicationCommandId: "result-publication:" + attemptId });
        });
      return { attemptId, publish, request: current.request };
    }
    const publishAutomation = (revise?: string, branch?: string) =>
      enableCiAutomation(
        {
          projectId,
          remoteId: b.id,
          host: data.repository.host,
          provider,
          connectionKey:
            (opts.legacy || opts.appReader) && github
              ? "github_app:99"
              : "git_pat:" + integrationId,
        },
        revise,
        branch,
      );
    return {
      db,
      job,
      taskId,
      coordinatorId: task.coordinator.id,
      workflowId: task.workflowId,
      snapshotAttempt,
      publishing,
      projectId,
      remoteId: b.id,
      id,
      revise: (id: string) => publishAutomation(id),
      async activate(branch?: string) {
        const loop = await publishAutomation(undefined, branch);
        if (!loop) throw Error("missing loop");
        return loop;
      },
      claim,
      run,
      demand,
      read,
      pr,
      attempt,
      sends,
      peers,
      compatible,
      mrReads,
      notices,
      replies,
      artifactId,
      sibling,
      hooks,
      push,
      connect,
      baseline,
      data,
      receipt,
    };
  }
  let env: PostgresTestEnv;
  let reader: PostgresSession;
  let writer: PostgresSession;
  let holder: PostgresSession;
  let expectedBranch: { repoUrl: string; branch: string };
  let probesSent: number;
  let probeReply: ReturnType<typeof makeGate> | undefined;
  let nextProof:
    | { repoUrl: string; resolve(reply: Verification): Promise<Verification> }
    | undefined;
  let expiresAt: string | null;
  let membershipExpiresAt: string | null;

  function sign(value: string, origin = ORIGIN) {
    return sealTestSecret(writer.db, accountId, value, gitTokenBinding(origin));
  }

  beforeEach(async () => {
    resetRuntimeConnectionsForTests();
    env = await createPostgresTestEnv({ label: "git_pat_races", schema: { kind: "app" } });
    reader = await env.session("PAT verifier / reader");
    writer = await env.session("concurrent PAT writer");
    holder = await env.session("lock holder");
    setTestDb(writer.db);
    await seedAccount(writer.db, { id: accountId, slug: accountId });
    await writer.db.insert(users).values({
      id: actorUserId,
      email: "pat-admin@fixtures.test",
      name: "PAT administrator",
    });
    await writer.db.insert(members).values({
      id: "pat-admin-membership",
      organizationId: accountId,
      userId: actorUserId,
      role: "admin",
      createdAt: new Date(),
    });
    await writer.db
      .insert(projects)
      .values([PROJECT, OTHER_PROJECT].map((id) => ({ id, slug: id, accountId })));

    const { runtimeId } = await createTestRuntime(writer.db, { accountId });
    await connectTestRuntime(writer.db, runtimeId);
    probesSent = 0;
    probeReply = undefined;
    nextProof = undefined;
    expiresAt = null;
    membershipExpiresAt = null;
    vi.mocked(sendRuntimeCommand).mockReset();
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      const command = args[1];
      if (command.type === "ProviderOp" && command.op.type === "probe") {
        const ack = await acceptRuntimeCommand(...args);
        probesSent++;
        if (probeReply) {
          probeReply.arrive();
          await probeReply.released;
        }
        return {
          ...ack,
          result: {
            ok: true,
            value: {
              gitProvider: command.provider,
              defaultBranch: "main",
              repoId: command.repoUrl === GITLAB_SIBLING ? "42" : "41",
              ...(command.op.expectedRepositoryId && { repoUrl: command.repoUrl }),
            },
          },
        };
      }
      if (command.type === "ProviderOp" && command.op.type === "checkBranch") {
        expect(command.repoUrl).toBe(expectedBranch.repoUrl);
        expect(command.op).toMatchObject({
          expectedRepositoryId: "41",
          branch: expectedBranch.branch,
        });
        const ack = await acceptRuntimeCommand(...args);
        if (probeReply) {
          probeReply.arrive();
          await probeReply.released;
        }
        return { ...ack, result: { ok: true, value: { exists: true } } };
      }
      if (command.type === "ProviderOp" && command.op.type === "branch_rules") {
        const ack = await acceptRuntimeCommand(...args);
        return {
          ...ack,
          result: {
            ok: true,
            value: { requiresSignedCommits: command.repoUrl !== GITLAB_SIBLING },
          },
        };
      }
      if (command.type !== "ProviderOp" || command.op.type !== "verifyGitPatRepository") {
        throw new Error(`Unexpected runtime command: ${command.type}`);
      }
      const ack = await acceptRuntimeCommand(...args);
      const primary = command.repoUrl === REPO || command.repoUrl === GITLAB_REPO;
      const sibling = command.repoUrl === OTHER_REPO || command.repoUrl === GITLAB_SIBLING;
      const repoId = primary ? "41" : sibling ? "42" : null;
      if (!repoId) throw new Error("No fixture for requested repository");
      if (command.op.expectedRepositoryId !== undefined)
        expect(command.op.expectedRepositoryId).toBe(repoId);
      const proof = {
        expiresAt,
        membershipExpiresAt: command.provider === "gitlab" && primary ? membershipExpiresAt : null,
      };
      const pause = nextProof?.repoUrl === command.repoUrl ? nextProof : undefined;
      if (pause) nextProof = undefined;
      const reply = pause ? await pause.resolve(proof) : proof;
      return {
        ...ack,
        result: {
          ok: true,
          value:
            "denied" in reply
              ? reply
              : {
                  gitProvider: command.provider,
                  repoId,
                  repoUrl: command.repoUrl,
                  owner: { userId: "100", login: "operator", email: null },
                  ...reply,
                },
        },
      };
    });
  }, 120_000);

  afterEach(async () => {
    vi.unstubAllEnvs();
    nextProof = undefined;
    resetRuntimeConnectionsForTests();
    setTestDb(null);
    await env.destroy();
  });

  function slot(integrationId: string) {
    return {
      accountId,
      scope: "account" as const,
      scopeId: integrationId,
      name: SECRET_NAMES.gitPatToken,
    };
  }

  async function integrationRow(id: string) {
    const [row] = await writer.db
      .select()
      .from(accountIntegrations)
      .where(eq(accountIntegrations.id, id));
    return row;
  }

  async function snapshot(id: string) {
    const row = await integrationRow(id);
    const [secret] = await writer.db.select().from(secrets).where(eq(secrets.scopeId, id));
    const grants = await writer.db
      .select({ projectId: accountIntegrationProjects.projectId })
      .from(accountIntegrationProjects)
      .where(eq(accountIntegrationProjects.accountIntegrationId, id))
      .orderBy(accountIntegrationProjects.projectId);
    return { row, secret, grants };
  }

  async function create(gitProvider: "github" | "gitlab" = "github") {
    const github = gitProvider === "github";
    const { integrationId } = await createGitPat(writer.db, {
      accountId,
      actorUserId,
      gitProvider,
      repoUrls: github ? [REPO] : [GITLAB_REPO, GITLAB_SIBLING],
      token: await sign(TOKEN, github ? ORIGIN : GITLAB_ORIGIN),
      access: { mode: "selected_projects", projectIds: [PROJECT] },
    });
    const row = await integrationRow(integrationId);
    if (!row) throw new Error("PAT creation did not publish an integration");
    expect(gitPatCoverageSchema.parse(row.coverage).map(({ forgeRepoId }) => forgeRepoId)).toEqual(
      github ? ["41"] : ["41", "42"],
    );
    return {
      accountId,
      actorUserId,
      integrationId,
      lifecycleRevision: row.lifecycleRevision,
      accessRevision: row.accessRevision,
    };
  }

  type Baseline = Awaited<ReturnType<typeof create>>;

  async function withPendingRefresh(
    baseline: Baseline,
    compete: (finishProof: () => void, refresh: ReturnType<typeof refreshGitPat>) => Promise<void>,
    denial?: Denial | Verification,
    repoUrl = REPO,
  ) {
    const gate = makeGate();
    nextProof = {
      repoUrl,
      async resolve(defaultReply) {
        gate.arrive();
        await gate.released;
        return typeof denial === "string" ? { denied: denial } : (denial ?? defaultReply);
      },
    };
    const refresh = refreshGitPat(reader.db, baseline);
    try {
      await awaitGateBeforeSettle(gate, refresh, "PAT proof");
      const command = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.findLast(
          ([, cmd]) => cmd.type === "ProviderOp" && cmd.repoUrl === repoUrl,
        )?.[1];
      expect(command).toMatchObject({
        op: { type: "verifyGitPatRepository", expectedRepositoryId: "41" },
      });
      await assertSessionConnectionFree(reader);
      await compete(gate.release, refresh);
    } finally {
      gate.release();
      await refresh.catch(() => undefined);
    }
  }

  it("rejects a late refresh (write_denied) after token replacement without altering the winner", async () => {
    const baseline = await create();
    const before = await snapshot(baseline.integrationId);
    await withPendingRefresh(
      baseline,
      async (finishProof, refresh) => {
        await replaceGitPat(writer.db, { ...baseline, token: await sign(REPLACEMENT) });
        const winner = await snapshot(baseline.integrationId);
        expect(winner.row).toMatchObject({
          lifecycleRevision: baseline.lifecycleRevision + 1,
          accessRevision: baseline.accessRevision,
          healthError: null,
        });
        expect(winner.secret?.updatedAt).not.toEqual(before.secret?.updatedAt);
        const stored = await getEnvelopeWithIdentity(writer.db, slot(baseline.integrationId));
        if (!stored) throw new Error("Replacement did not write the sealed slot");
        expect(await openTestSecret(writer.db, accountId, stored.envelope)).toBe(REPLACEMENT);
        expect(winner.grants).toEqual(before.grants);
        finishProof();
        await expect(refresh).rejects.toMatchObject(conflict);
        expect(await snapshot(baseline.integrationId)).toEqual(winner);
      },
      "write_denied",
    );
  });

  it("waits behind an uncommitted admin demotion before checking final publication authority", async () => {
    const baseline = await create();
    const before = await snapshot(baseline.integrationId);
    await withPendingRefresh(baseline, async (finishProof, refresh) => {
      await holder.query("BEGIN");
      try {
        await holder.query("UPDATE members SET role = 'member' WHERE user_id = $1", [actorUserId]);
        finishProof();
        expect(await env.waitUntilBlocked(reader, { operation: refresh })).toContain(holder.pid);
        await holder.query("COMMIT");
        await expect(refresh).rejects.toMatchObject(forbidden);
        expect(await snapshot(baseline.integrationId)).toEqual(before);
      } finally {
        await holder.query("ROLLBACK");
      }
    });
  });

  it("rechecks the grant revision after waiting on its integration row", async () => {
    const baseline = await create();
    const { integrationId } = baseline;
    await withPendingRefresh(
      baseline,
      async (finishProof, refresh) => {
        await holder.query("BEGIN");
        try {
          await holder.query(
            "UPDATE account_integrations SET access_revision = access_revision + 1 WHERE id = $1",
            [integrationId],
          );
          await holder.query(
            "DELETE FROM account_integration_projects WHERE account_integration_id = $1",
            [integrationId],
          );
          finishProof();
          expect(await env.waitUntilBlocked(reader, { operation: refresh })).toContain(holder.pid);
          await holder.query("COMMIT");
          await expect(refresh).rejects.toMatchObject(conflict);
          const current = await snapshot(integrationId);
          expect(current.grants).toEqual([]);
          expect(current.row).toMatchObject({
            accessRevision: baseline.accessRevision + 1,
            lifecycleRevision: baseline.lifecycleRevision,
            healthError: null,
          });
        } finally {
          await holder.query("ROLLBACK");
        }
      },
      "write_denied",
    );
  });

  it("rejects a proof from a rotated key (slot resealed: true)", async () => {
    const baseline = await create();
    const before = await snapshot(baseline.integrationId);
    await withPendingRefresh(baseline, async (finishProof, refresh) => {
      const key = await writer.db.transaction((tx) => rotateTestAccountKey(tx, accountId));
      expect(key.kid).not.toBe(before.secret?.kid);
      {
        const { envelope } = await sign(TOKEN);
        // Model rewrap: change only the sealing key and envelope, not logical token generation.
        await writer.db
          .update(secrets)
          .set({ kid: envelope.kid, ciphertext: `${envelope.enc}.${envelope.ct}` })
          .where(eq(secrets.scopeId, baseline.integrationId));
      }
      const rotated = await snapshot(baseline.integrationId);
      expect(rotated.secret?.updatedAt).toEqual(before.secret?.updatedAt);
      expect(await verifiedPatCoverage(writer.db, accountId, baseline.integrationId)).toEqual(
        rotated.row?.coverage,
      );
      finishProof();
      await expect(refresh).rejects.toMatchObject(conflict);
      expect(await snapshot(baseline.integrationId)).toEqual(rotated);
    });
  });

  async function installReadClock(now: number) {
    await writer.query("CREATE SCHEMA pat_test_clock");
    await writer.query("CREATE SEQUENCE pat_test_clock.millis");
    // Sequence state is observable even by an already-started transaction.
    await writer.query(`
      CREATE FUNCTION pat_test_clock.clock_timestamp() RETURNS timestamptz LANGUAGE SQL AS
      $$ SELECT pg_catalog.to_timestamp(last_value / 1000.0) FROM pat_test_clock.millis $$
    `);
    await writer.query(`
      CREATE FUNCTION pat_test_clock.statement_timestamp() RETURNS timestamptz LANGUAGE SQL AS
      $$ SELECT pat_test_clock.clock_timestamp() $$
    `);
    const moveClock = (ms: number) =>
      writer.query("SELECT setval('pat_test_clock.millis', $1::bigint)", [ms]);
    await moveClock(now);
    await reader.query("SET search_path TO pat_test_clock, public, pg_catalog");
    const [clock] = await reader.query<{ at: Date; statement: Date }>(
      "SELECT clock_timestamp() AS at, statement_timestamp() AS statement",
    );
    expect(clock?.at.getTime()).toBe(now);
    expect(clock?.statement.getTime()).toBe(now);
    return moveClock;
  }

  it.each(["stored", "learned"] as const)(
    "settles %s expiry against the database clock after waiting for the publication lock",
    async (source) => {
      const now = Date.now();
      const expiry = now + 60 * 60_000;
      const expiryIso = new Date(expiry).toISOString();
      const moveClock = await installReadClock(now);
      expiresAt = source === "stored" ? expiryIso : null;
      const baseline = await create();
      const before = await snapshot(baseline.integrationId);
      expect(gitPatConfigSchema.parse(before.row?.config).expiresAt).toBe(expiresAt);
      const eligibility = () =>
        readPatCoverage(writer.db, {
          accountId,
          projectId: PROJECT,
          provider: "github",
          origin: ORIGIN,
          forgeRepoId: "41",
        });
      expect(await eligibility()).toEqual([
        expect.objectContaining({ integrationId: baseline.integrationId }),
      ]);
      // The refresh learns an expiry for the first time, or cannot erase one it already knows.
      expiresAt = source === "learned" ? expiryIso : null;
      await withPendingRefresh(baseline, async (finishProof, refresh) => {
        await holder.query("BEGIN");
        try {
          await holder.query("SELECT id FROM account_integrations WHERE id = $1 FOR UPDATE", [
            baseline.integrationId,
          ]);
          finishProof();
          expect(await env.waitUntilBlocked(reader, { operation: refresh })).toContain(holder.pid);
          await moveClock(expiry + 1);
          await holder.query("COMMIT");
          await expect(refresh).rejects.toMatchObject({
            code: "PRECONDITION_FAILED",
            message: "git_pat_expired",
          });
          const current = await snapshot(baseline.integrationId);
          if (source === "stored") {
            expect(current).toEqual(before);
          } else {
            expect(current.row).toMatchObject({
              config: {
                expiresAt: expiryIso,
                refreshSeq: gitPatConfigSchema.parse(before.row?.config).refreshSeq + 1,
              },
              lifecycleRevision: baseline.lifecycleRevision + 1,
              accessRevision: baseline.accessRevision,
              healthError: "git_pat_expired",
              coverage: before.row?.coverage,
            });
            expect(current.secret).toEqual(before.secret);
            expect(current.grants).toEqual(before.grants);
            expect(await eligibility()).toEqual([]);
          }
        } finally {
          await holder.query("ROLLBACK");
        }
      });
    },
  );

  it("settles newly learned PAT expiry without marking a stale contradictory route", async () => {
    const now = Date.now();
    const expiry = now + 60 * 60_000;
    const moveClock = await installReadClock(now);
    const baseline = await create();
    const remote = await attachRemote(REPO, "43");
    expiresAt = new Date(expiry).toISOString();
    await withPendingRefresh(baseline, async (finishProof, refresh) => {
      await holder.query("BEGIN");
      try {
        await holder.query("SELECT id FROM project_git_remotes WHERE id = $1 FOR NO KEY UPDATE", [
          remote.remoteId,
        ]);
        finishProof();
        expect(await env.waitUntilBlocked(reader, { operation: refresh })).toContain(holder.pid);
        await moveClock(expiry + 1);
        await holder.query("COMMIT");
        await expect(refresh).rejects.toMatchObject({
          code: "PRECONDITION_FAILED",
          message: "git_pat_expired",
        });
        expect((await snapshot(baseline.integrationId)).row).toMatchObject({
          config: { expiresAt, refreshSeq: 1 },
          lifecycleRevision: baseline.lifecycleRevision + 1,
          healthError: "git_pat_expired",
        });
        const pinned = await readProjectRemote(writer.db, { ...remote, id: remote.remoteId });
        expect(pinned?.repositoryConflictRevision).toBeNull();
      } finally {
        await holder.query("ROLLBACK");
      }
    });
  });

  function gitlabCandidates(forgeRepoId: string) {
    return readPatCoverage(reader.db, {
      accountId,
      projectId: PROJECT,
      provider: "gitlab",
      origin: GITLAB_ORIGIN,
      forgeRepoId,
    });
  }

  it("settles a newly learned GitLab membership deadline without dropping live sibling coverage", async () => {
    const now = Date.now();
    const expiry = now + 60 * 60_000;
    const deadline = new Date(expiry).toISOString();
    const moveClock = await installReadClock(now);
    const tokenExpiry = new Date(expiry + 60 * 60_000).toISOString();
    expiresAt = tokenExpiry;
    const baseline = await create("gitlab");
    const before = await snapshot(baseline.integrationId);
    expect(await gitlabCandidates("41")).toEqual([
      expect.objectContaining({
        integrationId: baseline.integrationId,
        tokenExpiresAt: tokenExpiry,
      }),
    ]);

    membershipExpiresAt = deadline;
    await withPendingRefresh(
      baseline,
      async (finishProof, refresh) => {
        await holder.query("BEGIN");
        try {
          await holder.query("SELECT id FROM account_integrations WHERE id = $1 FOR UPDATE", [
            baseline.integrationId,
          ]);
          finishProof();
          expect(await env.waitUntilBlocked(reader, { operation: refresh })).toContain(holder.pid);
          await moveClock(expiry);
          await holder.query("COMMIT");
          await expect(refresh).rejects.toMatchObject({
            code: "PRECONDITION_FAILED",
            message: "git_pat_membership_expired",
          });
          const current = await snapshot(baseline.integrationId);
          expect(current.row).toMatchObject({
            config: {
              expiresAt: tokenExpiry,
              refreshSeq: gitPatConfigSchema.parse(before.row?.config).refreshSeq + 1,
            },
            lifecycleRevision: baseline.lifecycleRevision + 1,
            accessRevision: baseline.accessRevision,
            healthError: null,
            healthCheckedAt: before.row?.healthCheckedAt,
          });
          expect(current.row?.coverage).toEqual(
            gitPatCoverageSchema
              .parse(before.row?.coverage)
              .map((entry) =>
                entry.forgeRepoId === "41" ? { ...entry, membershipExpiresAt: deadline } : entry,
              ),
          );
          expect(current.secret).toEqual(before.secret);
          expect(current.grants).toEqual(before.grants);
          expect(await gitlabCandidates("41")).toEqual([]);
          expect(await gitlabCandidates("42")).toEqual([
            expect.objectContaining({
              integrationId: baseline.integrationId,
              tokenExpiresAt: tokenExpiry,
            }),
          ]);
        } finally {
          await holder.query("ROLLBACK");
        }
      },
      undefined,
      GITLAB_REPO,
    );
  });

  it("does not resurrect a removed integration, slot or grant after a late success", async () => {
    const baseline = await create();
    await withPendingRefresh(baseline, async (finishProof, refresh) => {
      await removeGitPat(writer.db, baseline);
      const removed = { row: undefined, secret: undefined, grants: [] };
      expect(await snapshot(baseline.integrationId)).toEqual(removed);
      finishProof();
      await expect(refresh).rejects.toThrow();
      expect(await snapshot(baseline.integrationId)).toEqual(removed);
    });
  });

  async function attach(projectId: string) {
    return writer.db.transaction((tx) =>
      insertProjectRemote(tx, {
        accountId,
        projectId,
        gitProvider: "github",
        origin: ORIGIN,
        repoUrl: REPO,
        forgeRepoId: "41",
        defaultBranch: "main",
        state: "attached",
      }),
    );
  }

  async function raceSnapshotRead<T>(
    read: () => Promise<T>,
    commitWhileReadIsBlocked: () => Promise<void>,
  ) {
    await holder.query("BEGIN");
    let operation: Promise<T> | undefined;
    try {
      // The projection reads account/actor first, then hits this relation.
      // Delay that second statement with a real relation lock; the same backend
      // can change integration data before allowing the reader to proceed.
      await holder.query("LOCK TABLE account_integrations IN ACCESS EXCLUSIVE MODE");
      operation = read();
      expect(await env.waitUntilBlocked(reader, { operation })).toContain(holder.pid);
      await commitWhileReadIsBlocked();
      await holder.query("COMMIT");
      return await operation;
    } finally {
      await holder.query("ROLLBACK");
      await operation?.catch(() => undefined);
    }
  }

  it("does not expose new private detail to a demoted admin using an older snapshot", async () => {
    const { integrationId } = await create();
    await attach(PROJECT);
    await attach(OTHER_PROJECT);
    const input = { accountId, actorUserId, integrationId };
    const read = async () => (await getAccountGitPat(reader.db, input)).impact;
    const impact = await raceSnapshotRead(read, async () => {
      await holder.query("UPDATE members SET role = 'member' WHERE user_id = $1", [actorUserId]);
      await holder.query(
        "UPDATE account_integrations SET access_mode = 'all_projects', access_revision = access_revision + 1 WHERE id = $1",
        [integrationId],
      );
      await holder.query(
        "DELETE FROM account_integration_projects WHERE account_integration_id = $1",
        [integrationId],
      );
    });
    expect(impact.map((row) => row.projectId)).toEqual([PROJECT]);
    await expect(read()).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  function lastRemoteDispatch() {
    const call = vi.mocked(sendRuntimeCommand).mock.lastCall;
    if (!call?.[3] || !call[6]?.policy) throw new Error("Missing dispatch fence");
    return { call, ctx: { db: reader.db, authority: call[3] }, descriptor: call[6].policy };
  }
  function remoteApi() {
    return settingsCaller(reader.db, actorUserId);
  }
  async function reviewed(ref: { accountId: string; projectId: string; remoteId: string }) {
    const { accountId, projectId, remoteId } = ref;
    const row = (await remoteApi().get({ accountId, projectId })).remotes.find(
      (r) => r.id === remoteId,
    );
    if (!row?.recoveryVersion) throw new Error("Missing recovery version");
    return { ...ref, recoveryVersion: row.recoveryVersion };
  }
  function apiContext(userId = actorUserId) {
    return callerContext(reader.db, userId);
  }

  it("rolls back project and origin when proof expires after initial confirmation during role seeding", async () => {
    const now = Date.now();
    expiresAt = new Date(now + 60000).toISOString();
    await createGitPat(writer.db, {
      accountId,
      actorUserId,
      gitProvider: "github",
      repoUrls: [REPO],
      token: await sign(TOKEN),
      access: { mode: "all_projects" },
    });
    const advance = await installReadClock(now);
    const api = remoteApi();
    const preview = await api.probe({ accountId, repoUrl: REPO });
    await holder.query("BEGIN");
    await holder.query("LOCK TABLE roles IN SHARE MODE");
    const operation = api.createForAccount({ accountId, slug: "expiring", preview });
    try {
      expect(await env.waitUntilBlocked(reader, { operation })).toContain(holder.pid);
      await advance(now + 60001);
    } finally {
      await holder.query("ROLLBACK");
    }
    await expect(operation).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await writer.query("select id from projects where slug='expiring'")).toEqual([]);
    expect(await writer.query("select id from project_git_remotes")).toEqual([]);
    await expect(api.probe({ accountId, repoUrl: REPO })).rejects.toThrow(/Integrations/);
  });

  async function setupAppProbe() {
    await writer.db.update(members).set({ role: "owner" });
    await app("82");
    await writer.db.insert(onboardingProgress).values({
      accountId,
      userId: actorUserId,
      step: "git",
      revision: 2,
      draft: onboardingDraftSchema.parse({
        source: "github",
        integrationId: "82",
        repoUrl: REPO,
      }),
      sources: { github: true, gitlab: false, pat: false },
    });
    const { runtimeId } = await createTestRuntime(writer.db, { accountId });
    await connectTestRuntime(writer.db, runtimeId, {
      session: registerStubRuntimeSocket(runtimeId, ["repository-bound-reads-v1"]),
    });
  }

  it("refuses a first-run GitLab PAT preview when membership expires waiting on final progress admission", async () => {
    vi.stubEnv("UNC_E2E_REAL_GIT", "1");
    await writer.db.update(members).set({ role: "owner" });
    await writer.db.insert(onboardingProgress).values({
      accountId,
      userId: actorUserId,
      step: "git",
      revision: 2,
      draft: onboardingDraftSchema.parse({ source: "pat", repoUrl: GITLAB_REPO }),
      sources: { github: false, gitlab: false, pat: true },
    });
    const now = Date.now();
    const advance = await installReadClock(now);
    membershipExpiresAt = new Date(now + 60000).toISOString();
    const gate = makeGate();
    nextProof = {
      repoUrl: GITLAB_REPO,
      async resolve(reply) {
        gate.arrive();
        await gate.released;
        return reply;
      },
    };
    const operation = remoteApi().probeOnboarding({
      accountId,
      repoUrl: GITLAB_REPO,
      revision: 2,
      step: "git",
      gitToken: await sign(TOKEN, GITLAB_ORIGIN),
    });
    try {
      await awaitGateBeforeSettle(gate, operation, "PAT evidence");
      await holder.query("BEGIN");
      await holder.query("select id from onboarding_progress for update");
      gate.release();
      expect(await env.waitUntilBlocked(reader, { operation })).toContain(holder.pid);
      await advance(now + 60001);
    } finally {
      gate.release();
      await holder.query("ROLLBACK");
      vi.unstubAllEnvs();
    }
    await expect(operation).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "git_pat_membership_expired",
    });
    expect((await writer.db.select().from(onboardingProgress))[0]).toMatchObject({
      step: "git",
      revision: 2,
    });
  });

  it("rejects an automatic git preview expiring at final admission", async () => {
    await setupAppProbe();
    const now = Date.now();
    const advance = await installReadClock(now);
    const mint = vi.spyOn(getForgeTokenMinter(), "mintInstallationToken").mockResolvedValue({
      token: "installation-test",
      expiresAt: new Date(now + 3600000),
      permissions: { metadata: "read", contents: "write", workflows: "write" },
      repositoryIds: [41],
      repositorySelection: "selected",
    });
    const gate = makeGate();
    probeReply = gate;
    const api = remoteApi();
    const request = { accountId, repoUrl: REPO };
    const operation = api.probeOnboarding({ ...request, revision: 2, step: "git" });
    try {
      await awaitGateBeforeSettle(gate, operation, "App probe");
      await holder.db.transaction(async (tx) => {
        await tx.select().from(onboardingProgress).for("update");
        gate.release();
        expect(await env.waitUntilBlocked(reader, { operation })).toContain(holder.pid);
        await advance(now + 120001);
      });
      await expect(operation).rejects.toMatchObject({ code: "CONFLICT" });
      expect(probesSent).toBe(1);
    } finally {
      gate.release();
      mint.mockRestore();
    }
  });

  it("advertises only the writable App, refuses a PAT substitution and completes the saved App choice", async () => {
    await writer.db.update(members).set({ role: "owner" });
    await createGitPat(writer.db, {
      accountId,
      actorUserId,
      gitProvider: "github",
      repoUrls: [REPO],
      token: await sign(TOKEN),
      access: { mode: "all_projects" },
    });
    await app("81", false);
    await app("82");
    const api = remoteApi();
    const request = { accountId, repoUrl: REPO };
    expect(await api.coverage(request)).toMatchObject({ integrationId: "82", kind: "github_app" });
    await writer.db.insert(onboardingProgress).values({
      accountId,
      userId: actorUserId,
      step: "project",
      revision: 9,
      draft: onboardingDraftSchema.parse({
        source: "github",
        integrationId: "82",
        repoUrl: REPO,
      }),
      sources: { github: true, gitlab: false, pat: false },
    });
    const { runtimeId } = await createTestRuntime(writer.db, { accountId });
    await connectTestRuntime(writer.db, runtimeId, {
      session: registerStubRuntimeSocket(runtimeId, ["repository-bound-reads-v1"]),
    });
    const mint = vi.spyOn(getForgeTokenMinter(), "mintInstallationToken").mockResolvedValue({
      token: "installation-test",
      expiresAt: new Date(Date.now() + 3600000),
      permissions: { metadata: "read", contents: "write", workflows: "write" },
      repositoryIds: [41],
      repositorySelection: "selected",
    });
    try {
      const probe = { ...request, step: "project" as const, revision: 9 };
      await expect(
        api.probeOnboarding({ ...probe, gitToken: await sign(TOKEN) }),
      ).rejects.toThrow();
      const preview = await api.probeOnboarding(probe);
      expect(mint).toHaveBeenCalledWith(82, expect.anything());
      const save = { accountId, slug: "app-project", preview, revision: 9 };
      await writer.db
        .update(accountIntegrations)
        .set({ disabledAt: new Date(), disabledReason: "uninstalled" })
        .where(eq(accountIntegrations.id, "82"));
      expect(await api.coverage(request)).toMatchObject({ kind: "pat" });
      await expect(api.createOnboarding(save)).rejects.toMatchObject({ code: "CONFLICT" });
      await writer.db
        .update(accountIntegrations)
        .set({ disabledAt: null, disabledReason: null })
        .where(eq(accountIntegrations.id, "82"));
      const created = await api.createOnboarding(save);
      expect((await api.get({ accountId, projectId: created.id })).remotes).toMatchObject([
        { connection: { integrationId: "82" } },
      ]);
      expect((await writer.db.select().from(onboardingProgress))[0]?.completedAt).toBeTruthy();
    } finally {
      mint.mockRestore();
    }
  });

  it("rechecks project admission under lock after preflight", async () => {
    const ref = await attachRemote();
    const api = remoteApi();
    const edit = { ...ref, version: (await api.get({ accountId, projectId: PROJECT })).version };
    expect(await api.removalPreflight(edit)).toEqual({ blockers: [], retirement: null });
    const operation = await holder.db.transaction(async (tx) => {
      await tx
        .update(projects)
        .set({ canvasDeletionStartedAt: new Date() })
        .where(eq(projects.id, PROJECT));

      const pending = api.remove(edit);
      expect(await env.waitUntilBlocked(reader, { operation: pending })).toContain(holder.pid);
      return { pending };
    });
    await expect(operation.pending).rejects.toThrow();
    expect(await writer.query("select state from project_git_remotes")).toEqual([
      { state: "attached" },
    ]);
  });

  it("rechecks a task claim committed behind an advisory removal preview", async () => {
    const ref = await attachRemote();
    const api = remoteApi();
    const edit = { ...ref, version: (await api.get({ accountId, projectId: PROJECT })).version };
    expect(await api.removalPreflight(edit)).toEqual({ blockers: [], retirement: null });
    await holder.query("BEGIN");
    await holder.query("select id from projects where id=$1 for share", [PROJECT]);
    const operation = api.remove(edit);
    try {
      expect(await env.waitUntilBlocked(reader, { operation })).toContain(holder.pid);
      await holder.query(
        "insert into tasks(id,project_id,slug,number,title,content,execution_policy,created_by,remote_id,base_branch) values ('new',$1,'new',1,'new','','{}',$2,$3,'main')",
        [PROJECT, actorUserId, ref.remoteId],
      );
    } finally {
      await holder.query("COMMIT");
    }
    await expect(operation).rejects.toThrow(/resumable tasks/);
    expect(await writer.query("select state from project_git_remotes")).toEqual([
      { state: "attached" },
    ]);
  });

  it("serializes stale removal behind a default change and rolls back an interrupted retirement", async () => {
    const a = await attachRemote();
    const b = await attachRemote(GITLAB_REPO, "42");
    const api = remoteApi();
    const view = () => api.get({ accountId, projectId: PROJECT });
    const { version } = await view();
    const race = await holder.db.transaction(async (tx) => {
      await setDefaultProjectRemote(tx, { accountId, projectId: PROJECT, id: b.remoteId });
      const operation = api.remove({ ...b, version });
      expect(await env.waitUntilBlocked(reader, { operation })).toContain(holder.pid);
      return { operation };
    });
    await expect(race.operation).rejects.toMatchObject({ code: "CONFLICT" });
    await writer.query(
      "alter table project_git_remotes add constraint interrupt_retire check(state <> 'retired')",
    );
    const edit = { ...a, version: (await view()).version };
    await expect(api.remove(edit)).rejects.toThrow();
    expect((await view()).remotes.find((r) => r.id === a.remoteId)?.state).toBe("attached");
    await writer.query("alter table project_git_remotes drop constraint interrupt_retire");
    await api.remove(edit);
    expect((await view()).remotes).toHaveLength(1);
  });

  const setup = { accountId, projectId: PROJECT, repoUrl: REPO };
  async function attachRemote(repoUrl = REPO, forgeRepoId = "41") {
    const github = repoUrl === REPO;
    const row = await writer.db.transaction((tx) =>
      insertProjectRemote(tx, {
        accountId,
        projectId: PROJECT,
        name: "second",
        repoUrl,
        gitProvider: github ? "github" : "gitlab",
        origin: github ? ORIGIN : GITLAB_ORIGIN,
        defaultBranch: "main",
        forgeRepoId,
        state: "attached",
      }),
    );
    return { accountId, projectId: PROJECT, remoteId: row.id };
  }

  describe("verifies a quarantined repository", () => {
    const owner = { accountId, projectId: PROJECT };
    const oldId = legacyOriginId(owner);
    /** The row the settings conversion writes when it cannot prove the repository. */
    async function quarantine(
      repoUrl = REPO,
      set: Partial<typeof projectGitRemotes.$inferInsert> = {},
    ) {
      let known;
      try {
        known = repositoryCoordinates(repoUrl);
      } catch {
        known = null;
      }
      await writer.db.insert(projectGitRemotes).values({
        ...owner,
        id: oldId,
        name: "origin",
        state: "quarantined",
        repoUrl,
        repoUrlKey: known?.repoUrlKey ?? oldId,
        origin: known?.origin ?? oldId,
        gitProvider: repoUrl.includes("gitlab") ? "gitlab" : "github",
        defaultBranch: "main",
        ...set,
      });
    }
    async function history(repoUrl = REPO) {
      const id = "11111111-1111-4111-8111-111111111111";
      await writer.db.insert(projectGitRemotes).values({
        ...owner,
        ...repositoryCoordinates(repoUrl),
        id,
        name: "history-" + id,
        state: "retired",
        forgeRepoId: "41",
        defaultBranch: "main",
      });
      return id;
    }
    /** An unpinned task records its repository as an address only. */
    async function task(id: string, number: number, remoteId: string | null, repoUrl?: string) {
      const roleId = "verify-role";
      const workflowId = "verify-workflow";
      await writer.query(
        `insert into roles (id, project_id, name, description, system_prompt, agent)
         values ($1, $2, 'Coordinator', '', '', '{"type":"claude","model":"sonnet"}') on conflict do nothing`,
        [roleId, PROJECT],
      );
      await writer.query(
        "insert into workflows (id, project_id, name, coordinator_role_id) values ($1, $2, $1, $3) on conflict do nothing",
        [workflowId, PROJECT, roleId],
      );
      const fixture = { accountId, userId: actorUserId, projectId: PROJECT, roleId, workflowId };
      await insertTaskWithBaselineState(writer, fixture, { taskId: id, number });
      await writer.query(
        "update tasks set remote_id=$2, base_branch=$3, code_target=$4 where id=$1",
        [
          id,
          remoteId,
          remoteId && "main",
          repoUrl ? JSON.stringify({ repository: { provider: "github", repoUrl } }) : null,
        ],
      );
    }
    const finish = (id: string) =>
      writer.query(
        "update task_states set phase='closed', outcome='success', closure_cause='user', finished_at=now() where task_id=$1",
        [id],
      );
    async function branchRuntime() {
      const { runtimeId } = await createTestRuntime(writer.db, { accountId });
      await connectTestRuntime(writer.db, runtimeId, {
        session: registerStubRuntimeSocket(runtimeId, [
          "repository-bound-reads-v1",
          "repository-bound-branches-v1",
          "settings-branch-proof-v1",
        ]),
      });
    }
    async function target(remoteId = oldId) {
      return { ...owner, remoteId, version: (await remoteApi().get(owner)).version };
    }
    const verify = async () => remoteApi().verify(await target());
    const old = () => readProjectRemote(writer.db, { ...owner, id: oldId });
    async function unchanged(operation: () => Promise<object>, refusal: object) {
      const before = { row: await old(), version: (await remoteApi().get(owner)).version };
      await expect(operation()).rejects.toMatchObject(refusal);
      const { version } = await remoteApi().get(owner);
      expect({ row: await old(), version }).toEqual(before);
    }
    /** Branch replies in this block; the shared stub always finds the branch. */
    function answerBranch(
      answer: { exists: boolean } | "fail",
      gate?: ReturnType<typeof makeGate>,
    ) {
      const send = vi.mocked(sendRuntimeCommand);
      const base = send.getMockImplementation();
      if (!base) throw new Error("Missing runtime stub");
      const checks: object[] = [];
      send.mockImplementation(async (...args) => {
        const command = args[1];
        if (command.type !== "ProviderOp" || command.op.type !== "checkBranch")
          return base(...args);
        checks.push(command.op);
        const ack = await acceptRuntimeCommand(...args);
        if (gate) {
          gate.arrive();
          await gate.released;
        }
        return {
          ...ack,
          result:
            answer === "fail"
              ? { ok: false, error: { class: "transient", message: "unavailable" } }
              : { ok: true, value: answer },
        };
      });
      return checks;
    }

    it("replaces the row for a plain member and leaves the old hook visible", async () => {
      await create();
      await task("finished", 1, null, REPO);
      await finish("finished");
      await quarantine(REPO, { webhookId: "77" });
      await writer.query("update project_git_remotes set forge_automation='{}'");
      await writer.db.update(members).set({ role: "member" });
      const result = await verify();
      expect(result).toEqual({
        remoteId: expect.any(String) as string,
        defaultBranch: "main",
        missingBranch: null,
      });
      expect(result.remoteId).not.toBe(oldId);
      expect(await old()).toMatchObject({
        state: "retired",
        forgeRepoId: null,
        webhookId: null,
        forgeAutomation: null,
      });
      const next = await readProjectRemote(writer.db, { ...owner, id: result.remoteId });
      expect(next).toMatchObject({
        name: "origin",
        state: "attached",
        isDefault: true,
        forgeRepoId: "41",
        repoUrl: REPO,
        webhookId: null,
        forgeAutomation: null,
      });
      expect(
        await writer.db
          .select({ dueAt: projectHookReconciles.dueAt })
          .from(projectHookReconciles)
          .where(eq(projectHookReconciles.remoteId, result.remoteId)),
      ).toEqual([{ dueAt: expect.any(Date) as Date }]);
      expect(await remoteApi().get(owner)).toMatchObject({
        orphanedHooks: ["origin (previous attachment)"],
        remotes: [{ id: result.remoteId }],
      });
    });

    it.each(["pat", "app", "gitlab group"] as const)(
      "keeps an existing saved branch (%s)",
      async (source) => {
        const repoUrl = source === "gitlab group" ? GITLAB_REPO : REPO;
        if (source === "pat") await create();
        else if (source === "app") {
          await app("90");
          await storeIssuer();
        } else await seedRecoveryGroupBot("gitlab.example");
        await branchRuntime();
        await quarantine(repoUrl, { defaultBranch: "develop" });
        const checks = answerBranch({ exists: true });
        const run = async () => {
          const result = await verify();
          expect(result).toMatchObject({ defaultBranch: "develop", missingBranch: null });
          expect(
            await readProjectRemote(writer.db, { ...owner, id: result.remoteId }),
          ).toMatchObject({ defaultBranch: "develop", forgeRepoId: "41", state: "attached" });
        };
        if (source === "app") await withMintServer(() => 200, run);
        else await run();
        expect(checks).toEqual([
          { type: "checkBranch", branch: "develop", expectedRepositoryId: "41" },
        ]);
      },
    );

    it("reports a deleted branch, and refuses when it cannot be checked", async () => {
      await create();
      await branchRuntime();
      await quarantine(REPO, { defaultBranch: "develop" });
      const send = vi.mocked(sendRuntimeCommand);
      const base = send.getMockImplementation();
      answerBranch("fail");
      await unchanged(verify, { code: "BAD_REQUEST" });
      if (base) send.mockImplementation(base);
      answerBranch({ exists: false });
      expect(await verify()).toMatchObject({ defaultBranch: "main", missingBranch: "develop" });
    });

    it("refuses a saved branch name that cannot be checked, and never calls it deleted", async () => {
      await create();
      await branchRuntime();
      await quarantine();
      const checks = answerBranch({ exists: false });
      for (const branch of ["feature/" + "a".repeat(250), "feature..x"]) {
        await writer.query("update project_git_remotes set default_branch=$1", [branch]);
        await unchanged(verify, {
          code: "PRECONDITION_FAILED",
          message: /branch name cannot be used\. Remove this repository/,
        });
      }
      expect(checks).toEqual([]);
      expect(await old()).toMatchObject({ state: "quarantined", defaultBranch: "feature..x" });
    });

    it("offers no temporary branch while the check is out, and goes stale on a settings change", async () => {
      await create();
      await branchRuntime();
      await quarantine(REPO, { defaultBranch: "develop" });
      const gate = makeGate();
      answerBranch({ exists: true }, gate);
      const operation = verify();
      try {
        await awaitGateBeforeSettle(gate, operation, "branch reply");
        await assertSessionConnectionFree(reader);
        expect(await writer.query("select state, default_branch from project_git_remotes")).toEqual(
          [{ state: "quarantined", default_branch: "develop" }],
        );
        await attachRemote(GITLAB_REPO, "41");
      } finally {
        gate.release();
      }
      await expect(operation).rejects.toMatchObject({ code: "CONFLICT" });
      expect(await old()).toMatchObject({ state: "quarantined", defaultBranch: "develop" });
    });

    it("refuses strangers, stale settings, missing access, duplicates and unusable URLs", async () => {
      await quarantine();
      await unchanged(verify, { code: "BAD_REQUEST" });
      await create();
      const edit = await target();
      await unchanged(() => remoteApi().verify({ ...edit, version: "stale" }), {
        code: "CONFLICT",
      });
      await writer.db.insert(users).values({
        id: "stranger",
        email: "stranger@fixtures.test",
        name: "Stranger",
      });
      const stranger = settingsCaller(reader.db, "stranger");
      await unchanged(() => stranger.verify(edit), { code: "FORBIDDEN" });
      await unchanged(() => stranger.remove(edit), { code: "FORBIDDEN" });

      // The same repository under another URL only shows once its ID is proven.
      await writer.db.insert(projectGitRemotes).values({
        ...owner,
        ...repositoryCoordinates(OTHER_REPO),
        id: "renamed",
        name: "renamed",
        state: "attached",
        forgeRepoId: "41",
        defaultBranch: "main",
      });
      await unchanged(verify, { code: "CONFLICT", message: /already in use/ });
      await expect(remoteApi().verify(await target("renamed"))).rejects.toMatchObject({
        code: "CONFLICT",
      });
      await writer.db.delete(projectGitRemotes).where(eq(projectGitRemotes.id, "renamed"));
      await writer.query("update project_git_remotes set repo_url=$1", [REPO + "/tree/main"]);
      await unchanged(verify, { code: "PRECONDITION_FAILED", message: /Remove it/ });
    });

    it("is held by open work on migrated history, as Add is, and never by finished work", async () => {
      await create();
      const pin = await history();
      await task("pinned", 1, pin);
      await quarantine("http://github.com/team/app");
      await unchanged(verify, { code: "PRECONDITION_FAILED", message: /resumable tasks/ });
      await finish("pinned");

      // A leftover worktree names the repository by its HTTPS address.
      await task("leftover", 4, null);
      await finish("leftover");
      await writer.db.insert(agents).values({
        taskId: "leftover",
        roleId: "verify-role",
        state: "unknown",
        agentConfig: { type: "claude", model: "sonnet" },
        worktreePath: "/worktree",
        branchName: "local",
        wireName: "worker",
        executionProjectId: PROJECT,
        executionRepo: {
          kind: "git",
          projectId: PROJECT,
          repoUrl: REPO,
          gitProvider: "github",
          defaultBranch: "main",
          readOnly: false,
        },
      });
      await unchanged(verify, { code: "PRECONDITION_FAILED", message: /workspace cleanup/ });
      await writer.query("update agents set worktree_path='' where task_id='leftover'");
      expect(await remoteApi().remove(await target())).toMatchObject({
        retirement: { kind: "settled" },
      });
      const add = async () => {
        const preview = await remoteApi().probe({ ...owner, repoUrl: REPO });
        const { version } = await remoteApi().get(owner);
        return remoteApi().add({ ...owner, version, preview, name: "origin" });
      };
      await task("late", 2, pin);
      await expect(add()).rejects.toMatchObject({ message: /resumable tasks/ });
      await finish("late");
      const { remoteId } = await add();

      // Once recovered, the repository follows the ordinary closed-task rule.
      await task("current", 3, remoteId);
      await finish("current");
      await expect(remoteApi().remove(await target(remoteId))).rejects.toThrow(/resumable tasks/);
    });

    it("keeps finished history binding for a repository that was never quarantined", async () => {
      await create();
      await task("pinned", 1, await history());
      await finish("pinned");
      const preview = await remoteApi().probe({ ...owner, repoUrl: REPO });
      const { version } = await remoteApi().get(owner);
      await expect(
        remoteApi().add({ ...owner, version, preview, name: "origin" }),
      ).rejects.toMatchObject({ message: /resumable tasks/ });
    });

    it("lets a corrected URL be added after an unusable one is removed", async () => {
      await create();
      await quarantine(REPO + "/tree/main");
      expect(await remoteApi().remove(await target())).toMatchObject({
        retirement: { kind: "settled" },
      });
      const preview = await remoteApi().probe({ ...owner, repoUrl: REPO });
      const { version } = await remoteApi().get(owner);
      const { remoteId } = await remoteApi().add({ ...owner, version, preview, name: "origin" });
      expect((await remoteApi().get(owner)).remotes).toMatchObject([
        { id: remoteId, name: "origin", state: "attached" },
      ]);
    });

    it("does not adopt Forge conversations from before the upgrade", async () => {
      await app("90");
      await storeIssuer();
      await branchRuntime();
      await quarantine();
      const owns = async (remoteId: string) => {
        const authority = await prepareForgeRemoteAuthority(writer.db, { ...owner, remoteId });
        if (!authority) throw new Error("Missing attachment authority");
        const { anchor } = authority;
        const frozen = {
          provider: authority.provider,
          accountId,
          config: authority.config,
          repository: authority.repository,
          lifecycleRevision: anchor.lifecycleRevision,
          accessRevision: anchor.accessRevision,
          secretId: null,
          secretUpdatedAt: null,
        };
        return writer.db.transaction((tx) =>
          verifyRetainedForgeRoutingOrigin(tx, authority, {
            accessTarget: { kind: "github_repository", frozen },
            connectionKey: forgeConnectionKey(authority.provider, authority.config),
            projectId: PROJECT,
          }),
        );
      };
      await withMintServer(
        () => 200,
        async () => {
          expect(await owns((await verify()).remoteId)).toBe(false);
        },
      );
      // The same evidence would match an attachment that kept the converted ID.
      await writer.query("update project_git_remotes set state='retired', is_default=false");
      await writer.query(
        "update project_git_remotes set state='attached', is_default=true, forge_repo_id='41' where id=$1",
        [oldId],
      );
      expect(await owns(oldId)).toBe(true);
    });
  });

  // Shared publication transitions need one authority each. Keep both when the
  // credential path or race changes, e.g. scalar rollover and goal promotion.
  it.each([
    ["github", "cleanup-late"],
    ["github", "archive-reserved"],
    ["gitlab", "archive-wins"],
    ["gitlab", "lineage"],
    ["github", "negative"],
    ["gitlab", "legacy-next"],
    ["gitlab", "rollover-archive"],
    ["gitlab", "review-lost"],
    ["github", "review-stale"],
    ["github", "review-reuse-same"],
    ["github", "rollover-scalar"],
    ["github", "converted-reset-before-late-manual"],
    ["github", "converted-unsent"],
    ["github", "converted-uncertain"],
    ["gitlab", "journey-ssh"],
    ["github", "journey-auto"],
    ["gitlab", "reached-blocked"],
    ["github", "reached-possible"],
    ["github", "linked-result"],
    ["gitlab", "linked-result-delivery"],
    ["gitlab", "linked-result-dropped"],
    ["gitlab", "pat-takeover"],
    ["gitlab", "retry-80"],
    ["gitlab", "linked-create-block"],
    ["github", "recover"],
    ["github", "terminal"],
    ["gitlab", "terminal"],
    ["github", "goal-at-push"],
    ["gitlab", "goal-at-result"],
    ["github", "goal-at-settlement"],
    ["github", "preflight-push"],
    ["github", "resumed"],
    ["github", "resumed-landed"],
    ["gitlab", "failure-busy-result"],
    ["gitlab", "journal-adopt-result"],
    ["gitlab", "journal-adopt-publishing"],
    ["gitlab", "journal-adopt-failure"],
    ["gitlab", "refusal"],
    ["github", "no-commits"],
    ["github", "mixed-validation"],
    ["github", "drain"],
    ["gitlab", "race"],
    ["gitlab", "expiry"],
  ] as const)(
    "pinned publication %s: %s",
    async (provider, journeyName) => {
      const designated = journeyName === "journal-adopt-result";
      const publishing = journeyName === "journal-adopt-publishing";
      const failedAdoption = journeyName === "journal-adopt-failure";
      const scenario = designated || publishing || failedAdoption ? "journal-adopt" : journeyName;
      const { db } = reader;
      const gh = provider === "github";
      const ancestry = scenario === "lineage" || scenario === "negative";
      const inspections: string[] = [];
      const rollover = scenario.startsWith("rollover-"),
        scalar = scenario === "rollover-scalar";
      const adopt = scenario === "legacy-next";
      const reviews = scenario.startsWith("review-");
      const linkedBlock = scenario === "linked-create-block";
      const portRetry = scenario === "retry-80";
      const port =
        scenario === "retry-80" ||
        adopt ||
        (!gh && (scenario === "terminal" || scenario === "journal-adopt"));
      const repoUrl = gh
        ? REPO
        : port || scalar
          ? "http://gitlab.example:80/team/subgroup/app"
          : scenario === "recover"
            ? "http://gitlab.example/team/subgroup/app"
            : GITLAB_REPO;
      const transport = effectiveGitRepoUrl(repoUrl);
      const { origin } = repositoryCoordinates(repoUrl);
      const resumed = scenario === "resumed" || scenario === "resumed-landed";
      const launches: Extract<ControlPlaneToRuntimeMessage["command"], { type: "SpawnAgent" }>[] =
        [];
      const checkoutUrl = resumed ? ORIGIN + "/Team/App.git" : transport;
      const journey = scenario.startsWith("journey-");
      const landed = scenario.startsWith("converted-");
      const resetBefore = scenario.startsWith("converted-reset-before");
      const late = scenario.startsWith("converted-reset-before-late-");
      const manual = landed && scenario.endsWith("-manual");
      const uncertain = scenario === "converted-uncertain";
      const frozen = uncertain;
      const reserved = (landed && scenario.endsWith("-unsent")) || frozen;
      const ssh = scenario === "review-lost" || scenario === "journey-ssh" || scenario === "race";
      const { runtimeId, apiKey } = await createTestRuntime(db, { accountId });
      const s = await scaffoldTask(db, {
        accountId,
        userId: actorUserId,
        withWorker: false,
        repository: false,
        withRuntime: { coordinatorRuntimeId: runtimeId },
      });
      const { projectId, taskId } = s;
      const coord = s.coordinator.id;
      const takeover = scenario === "pat-takeover";
      const retryAccess = takeover || portRetry;
      const survivingPush = scenario.startsWith("linked-result-")
        ? await scaffoldTask(db, {
            accountId,
            userId: actorUserId,
            repository: false,
            withWorker: false,
          })
        : null;
      let refusePublisher = retryAccess;
      let rolloverPat: Baseline | undefined;
      if (gh && !takeover && !linkedBlock) await app("99");
      else if (port) await seedRecoveryGroupBot(new URL(transport).host);
      else if (scalar) {
        const owner = { accountId, projectId };
        const root = validateRoot(
          {
            ...repositoryCoordinates(repoUrl),
            forgeRepoId: "41",
          },
          "main",
          projectId,
        );
        await seedMigratedPat(db, owner, repoUrl, await sign(TOKEN, new URL(transport).origin));
        await db.insert(projectGitRemotes).values({
          ...owner,
          ...root,
          id: legacyOriginId(owner),
          name: "origin",
          state: "attached",
          isDefault: true,
        });
        const remote = await originalWebhookRemote(db, { accountId, projectId });
        if (!remote) throw Error("No converted GitLab remote");
        const { anchor } = await requireRemoteSelection(db, {
          projectId,
          accountId,
          remoteId: remote.id,
        });
        expect(anchor.repoUrl).toBe(transport);
        rolloverPat = {
          accountId,
          actorUserId,
          integrationId: anchor.integrationId,
          lifecycleRevision: 0,
          accessRevision: 0,
        };
      } else {
        const pat = await create(provider);
        await setGitPatAccess(writer.db, {
          ...pat,
          access: {
            mode: "selected_projects",
            projectIds: survivingPush ? [projectId, survivingPush.projectId] : [projectId],
          },
        });
      }
      const repositoryIds = [41];
      const mint = vi.spyOn(getForgeTokenMinter(), "mintInstallationToken").mockResolvedValue({
        token: "synthetic-installation",
        expiresAt: new Date(Date.now() + 3600000),
        permissions: {
          metadata: "read",
          contents: "write",
          pull_requests: "write",
          actions: "read",
          statuses: "read",
          checks: "read",
          workflows: "write",
        },
        repositoryIds,
        repositorySelection: "selected",
      });
      if (scenario === "resumed-landed" || scenario.startsWith("linked-result") || (scalar && !gh))
        await writer.query("delete from runtimes where id<>$1", [runtimeId]);
      const socket = await env.session("publication socket");
      setTestDb(socket.db);
      const server = await startRuntimeWsTestServer();
      const sender = checkedSpyOn(connection, "sendCommandWithAck");
      let replicas: Awaited<ReturnType<typeof socketOwnerTestReplicas>> | undefined;
      const peers: WebSocket[] = [];
      const starts: string[] = [];
      let frames = 0;
      const preflight = scenario.startsWith("preflight-");
      const failedRead = scenario.startsWith("failure-");
      let holdRead = false;
      const readGate = makeGate();
      try {
        async function connect() {
          const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws/runtime`);
          peers.push(ws);
          await new Promise<void>((resolve, reject) => {
            ws.once("open", resolve);
            ws.once("error", reject);
          });
          ws.send(
            JSON.stringify(
              signalEnvelope({
                instanceId: TEST_RUNTIME_INSTANCE_ID,
                type: "Handshake",
                store: { encrypted: false, tokenKid: null },
                connectionId: randomUUID(),
                runtimeId,
                apiKey,
                version: "test",
                availableAdapters:
                  rollover || resumed
                    ? [
                        {
                          id: "claude",
                          name: "Claude",
                          models: [{ id: "opus", efforts: ["low", "medium", "high", "max"] }],
                        },
                      ]
                    : [],
                capabilities: [
                  "pinned-publication-v1",
                  "pinned_push_v1",
                  "repository-bound-reads-v1",
                  "pinned-merge-v1",
                  "pinned-lineage-v1",
                  ...PINNED_GITLAB_CI,
                ],
              }),
            ),
          );
          await ws.waitForAdmission();
          const authority = connection.authorityForRuntime(runtimeId);
          if (!authority) throw new Error("Missing session");
          connection.markRuntimeReady(
            runtimeId,
            authority.connectionId,
            authority.activeConnectionSeq,
          );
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
            if (
              landed &&
              (command.type === "GitPush" ||
                command.type === "GitPushSsh" ||
                command.type === "RenewGitPushCredential")
            ) {
              starts.push(command.type);
              return;
            }
            if (resumed && command.type === "SpawnAgent") {
              expect(command.gitConfig).toMatchObject({
                repoUrl: checkoutUrl,
                verifiedOwner,
                worktree: { type: "Branch", branch: "work", parentBranch: baseBranch },
              });
              launches.push(command);
              ws.send(
                JSON.stringify({
                  v: RUNTIME_PROTOCOL_VERSION,
                  kind: "commandAck",
                  commandId,
                  accepted: true,
                }),
              );
              return;
            }
            if (resumed && command.type === "WorktreeStatus") {
              ws.send(
                JSON.stringify({
                  v: RUNTIME_PROTOCOL_VERSION,
                  kind: "commandAck",
                  commandId,
                  accepted: true,
                  result: {
                    gitBacked: true,
                    assignedBranch: "work",
                    assignedBranchHead: source.headSha,
                    assignedBranchChangesBase: true,
                  },
                }),
              );
              return;
            }
            if (
              (journey || resumed) &&
              (command.type === "GitPush" || command.type === "GitPushSsh")
            ) {
              expect(command).toMatchObject({ branch: "work", repoUrl: checkoutUrl });
              if (command.type === "GitPush")
                expect(command.pinned).toMatchObject({
                  taskId,
                  expectedExecutionGeneration: resumed
                    ? launches[0]?.executionGeneration
                    : agent?.executionGeneration,
                });
              starts.push(command.pushId);
              ws.send(
                JSON.stringify({
                  v: RUNTIME_PROTOCOL_VERSION,
                  kind: "commandAck",
                  commandId,
                  accepted: true,
                  result: { started: true, pushId: command.pushId },
                }),
              );
              return;
            }
            if (ancestry && (command.type === "FetchRepo" || command.type === "InspectGitMerge")) {
              expect(command).toMatchObject({
                repoUrl: transport,
                verifiedOwner: { repositoryId: "41" },
              });
              const reply = {
                v: RUNTIME_PROTOCOL_VERSION,
                kind: "commandAck",
                commandId,
                accepted: true,
              };
              if (command.type === "FetchRepo") {
                expect(command.requestHead).toEqual({ number: 3, sha: "c".repeat(40) });
                ws.send(JSON.stringify(reply));
              } else {
                inspections.push(command.submittedSha);
                expect(command).toMatchObject({
                  acceptedHeadSha: "c".repeat(40),
                  mergeSha: "d".repeat(40),
                });
                ws.send(
                  JSON.stringify({
                    ...reply,
                    result: {
                      submittedSha: command.submittedSha,
                      acceptedHeadSha: command.acceptedHeadSha,
                      mergeCommitSha: command.mergeSha,
                      parentShas: [],
                      submittedIsAncestor: scenario === "lineage",
                      acceptedIsAncestorOfMerge: false,
                    },
                  }),
                );
              }
              return;
            }
            if (command.type !== "ProviderOp") return;
            frames++;
            const reply = respond(frame.data);
            if (reply && holdRead) {
              readGate.arrive();
              void readGate.released.then(() => {
                ws.send(JSON.stringify(reply));
              });
            } else if (reply) ws.send(JSON.stringify(reply));
            else if (scenario === "race") {
              lost.arrive();
              void lost.released.then(() => {
                connection.rejectPendingCommandsForRuntime(runtimeId);
              });
            } else connection.rejectPendingCommandsForRuntime(runtimeId);
          });
        }
        await connect();
        if (!gh) replicas = await socketOwnerTestReplicas(socket.db, runtimeId);
        const baseBranch = journey ? "stable/v2" : landed ? "maintenance/v1" : "main";
        const target = {
          projectId,
          accountId,
          gitProvider: provider,
          origin,
          repoUrl,
          defaultBranch: "main",
          forgeRepoId: "41",
          state: "attached" as const,
        };
        const setupRemotes = async () => {
          const b =
            (scalar && !gh) || landed || resumed
              ? await originalWebhookRemote(db, { accountId, projectId })
              : await db.transaction((tx) => insertProjectRemote(tx, target));
          if (!b) throw Error("Missing rollover owner");
          if (scalar && gh) {
            const { legacyOriginId } = await import("@/server/git/legacy-authority");
            const original = legacyOriginId({ projectId, accountId });
            await db
              .update(projectGitRemotes)
              .set({ id: original })
              .where(eq(projectGitRemotes.id, b.id));
            b.id = original;
          }
          const a = await db.transaction((tx) =>
            insertProjectRemote(tx, {
              ...target,
              name: "another",
              ...repositoryCoordinates(gh ? OTHER_REPO : GITLAB_SIBLING),
              forgeRepoId: "42",
            }),
          );
          if (!landed && !resumed)
            await db
              .update(tasks)
              .set({ runtimeId, remoteId: b.id, baseBranch, deliveryCode: "required" })
              .where(eq(tasks.id, taskId));

          return { a, b };
        };
        const initial = landed || resumed ? null : await setupRemotes();
        if (landed || resumed) {
          await db
            .update(tasks)
            .set({
              runtimeId,
              remoteId: null,
              baseBranch: baseBranch === "main" ? null : baseBranch,
              deliveryCode: "required",
              dirty: false,
            })
            .where(eq(tasks.id, taskId));
        }
        const verifiedOwner = {
          provider,
          forgeOrigin: new URL(transport).origin,
          repositoryId: "41",
        };
        if (rollover) {
          const { appendAndProjectAgentLifecycle } = await import("@/server/lifecycle/projector");
          const [current] = await db.select().from(agents).where(eq(agents.id, coord));
          if (!current) throw new Error("Missing coordinator");
          await db.transaction((tx) =>
            appendAndProjectAgentLifecycle(tx, {
              taskId,
              agentId: coord,
              previousLifecycleEventId: current.lastLifecycleEventId,
              dedupeKey: "initial:" + taskId,
              source: "system",
              payload: {
                type: "AgentLifecycleSpawnRequested",
                agentId: coord,
                runtimeId,
                executionGeneration: current.executionGeneration,
                spawnIncarnationId: randomUUID(),
              },
            }),
          );
        }
        const [agent] = await db
          .update(agents)
          .set({
            branchName: "work",
            ...(rollover ? {} : { turnIncarnationId: randomUUID() }),
            ...(resumed ? { pid: 123, lastSpawnAt: new Date() } : {}),
            executionProjectId: projectId,
            executionRepo: {
              kind: "git",
              projectId,
              repoUrl: resumed ? checkoutUrl : repoUrl,
              effectiveRepoUrl: checkoutUrl,
              gitProvider: provider,
              defaultBranch: "main",
              readOnly: false,
              verifiedOwner,
            },
          })
          .where(eq(agents.id, coord))
          .returning();
        if (!agent) throw new Error("no agent");
        let observeSpawn: (() => Promise<void>) | undefined;
        const reset = async () => {
          const { taskOrchestrationRouter } =
            await import("@/server/trpc/routers/task-orchestration");
          await taskOrchestrationRouter
            .createCaller(callerContext(db, actorUserId))
            .resetConversation({ taskId, projectId });
          const [current] = await db.select().from(agents).where(eq(agents.id, coord));
          if (!current) throw Error("Missing reset coordinator");
          expect(current.executionGeneration).toBe(agent.executionGeneration + 1);
          {
            const { appendAndProjectAgentLifecycle } = await import("@/server/lifecycle/projector");
            const identity = {
              agentId: coord,
              runtimeId,
              executionGeneration: current.executionGeneration,
              spawnIncarnationId: randomUUID(),
            };
            await db.transaction(async (tx) => {
              await appendAndProjectAgentLifecycle(tx, {
                taskId,
                agentId: coord,
                previousLifecycleEventId: current.lastLifecycleEventId,
                dedupeKey: "reset-spawn:" + taskId,
                source: "system",
                payload: { type: "AgentLifecycleSpawnRequested", ...identity },
              });
            });
            observeSpawn = () =>
              db.transaction(async (tx) => {
                const [requested] = await tx.select().from(agents).where(eq(agents.id, coord));
                if (!requested) throw Error("Missing spawn request");
                await appendAndProjectAgentLifecycle(tx, {
                  taskId,
                  agentId: coord,
                  previousLifecycleEventId: requested.lastLifecycleEventId,
                  dedupeKey: "reset-started:" + taskId,
                  source: "runtime",
                  payload: { type: "AgentLifecycleSpawned", ...identity, pid: 4242, turnEpoch: 0 },
                });
              });
            if (!late) await observeSpawn();
          }
          return current.executionGeneration;
        };
        const checkoutGeneration = resetBefore ? await reset() : agent.executionGeneration;
        const lifecycleEventId = await loadBaselineLifecycleEvent(reader, taskId);
        const source = {
          taskId,
          projectId,
          coordinatorAgentId: coord,
          executionGeneration: checkoutGeneration,
          cycle: 1,
          headBranch: "work",
          baseBranch,
          headSha: "a".repeat(40),
          pushRequestId: ulid(),
        };
        const initiator = "manual-initiator";
        if (manual)
          await db
            .insert(users)
            .values({ id: initiator, email: "initiator@example.org", name: "Initiator" });
        let reservedEffect: string | undefined;
        if (late) {
          if (!observeSpawn) throw Error("Missing delayed observation");
          await db.update(tasks).set({ dirty: true }).where(eq(tasks.id, taskId));
          const root = validateRoot(target, target.defaultBranch, projectId);
          const id = legacyOriginId({ accountId, projectId });
          await db
            .insert(projectGitRemotes)
            .values({ ...target, ...root, id, name: "origin", isDefault: true });
          await db.update(tasks).set({ remoteId: id, baseBranch }).where(eq(tasks.id, taskId));
          const started = await startCoordinatorPush(
            db,
            manual
              ? { taskId, origin: "manual", actorUserId: initiator }
              : { taskId, origin: "auto" },
          );
          if (!started.started) throw Error(started.reason);
          source.pushRequestId = started.pushId;
          reservedEffect = started.effectId;
          // Preserve the reservation identity and generation witnesses, but
          // persist the historical push shape consumed by conversion.
          await db
            .update(gitPushRequests)
            .set({ credentialFence: null, defaultBranch: "main" })
            .where(eq(gitPushRequests.id, started.pushId));
          await db.update(tasks).set({ dirty: false }).where(eq(tasks.id, taskId));
          await observeSpawn();
          if (!reserved)
            await db
              .update(gitPushRequests)
              .set({
                state: "succeeded",
                headSha: source.headSha,
                sendAttempts: 1,
                completedAt: new Date(),
              })
              .where(eq(gitPushRequests.id, started.pushId));
        }
        const effect = {
          id:
            reservedEffect ??
            (await insertPendingEffect(reader, {
              taskId,
              lifecycleEventId,
              kind: "git_push",
              target: source.pushRequestId,
            })),
          leaseToken: randomUUID(),
        };
        const lease = {
          state: "leased" as const,
          leaseToken: effect.leaseToken,
          leaseExpiresAt: new Date(Date.now() + 120000),
        };

        const launch = {
          pushId: source.pushRequestId,
          ...(ssh
            ? {
                sshExecution: {
                  expectedExecutionGeneration: agent.executionGeneration,
                  expectedSpawnIncarnationId: agent.turnIncarnationId,
                  worktreePath: agent.worktreePath,
                  verifiedOwner,
                },
              }
            : {}),
        };
        if (!late)
          await db
            .update(taskEffects)
            .set({ ...(landed ? {} : lease), payload: launch })
            .where(eq(taskEffects.id, effect.id));

        const pushReservation = {
          id: source.pushRequestId,
          taskId,
          projectId,
          coordinatorAgentId: coord,
          runtimeId,
          branch: "work",
          repoUrl,
          gitProvider: provider,
          forgeRepoId: "41",
          defaultBranch: "main",
          origin: ssh ? "ssh" : manual ? "manual" : "auto",
          actorUserId: manual ? initiator : null,
          sendAttempts: reserved && !uncertain ? 0 : 1,
          ownerEffectId: effect.id,
          timeoutSeconds: 20,
          deadlineAt: new Date(Date.now() + 120000),
        } as const;

        if (!late && !resumed)
          await db.insert(gitPushRequests).values({
            ...pushReservation,
            state: reserved ? "dispatching" : "succeeded",
            headSha: reserved ? null : source.headSha,
            completedAt: reserved ? null : new Date(),
            command: frozen
              ? {
                  type: "GitPush",
                  pushId: source.pushRequestId,
                  branch: "work",
                  repoUrl: transport,
                  verifiedOwner,
                  agentId: String(coord),
                  credentialExpiresAt: null,
                  authScheme: null,
                  prePushHookTimeoutSecs: 20,
                }
              : null,
          });
        if (frozen)
          await db.insert(forgeSelfOperations).values({
            accountId,
            taskId,
            provider,
            host: new URL(transport).host,
            repoId: "41",
            kind: "push",
            target: "work",
            pushRequestId: source.pushRequestId,
          });

        let resumeOwner: string | undefined;
        if (resumed) {
          await db.delete(taskEffects).where(eq(taskEffects.id, effect.id));
          const { updateTaskPolicy } = await import("../helpers/fixtures");
          await updateTaskPolicy(db, taskId, {
            deliveryCode: "required",
            resultRequirement: "required",
            validationEffort: "off",
          });
          const { taskOrchestrationRouter } =
            await import("@/server/trpc/routers/task-orchestration");
          const { provePauseFixtureStop } = await import("../helpers/pause-fixtures");
          const caller = taskOrchestrationRouter.createCaller(callerContext(db, actorUserId));
          vi.mocked(sendRuntimeCommand).mockImplementationOnce(acceptRuntimeCommand);
          await caller.pauseTask({ taskId, projectId, commandId: ulid() });
          const { flushBackgroundWork } = await import("@/server/engine/background");
          await flushBackgroundWork();
          resumeOwner = await provePauseFixtureStop(db, coord);
        }
        if (landed || resumed) {
          const root = validateRoot(target, target.defaultBranch, projectId);
          await db.transaction(async (tx) => {
            if (!late)
              await tx.insert(projectGitRemotes).values({
                ...target,
                ...root,
                id: legacyOriginId({ accountId, projectId }),
                name: "origin",
                isDefault: true,
              });
            await convertPins(tx, accountId, projectId, root);
          });
        }
        const { a, b } = initial ?? (await setupRemotes());
        await db.transaction((tx) => setDefaultProjectRemote(tx, a));
        await db
          .update(projectGitRemotes)
          .set({ defaultBranch: "changed" })
          .where(eq(projectGitRemotes.id, b.id));
        const input = { ...source, producer: { kind: "push" as const, effect } };
        const publish = () =>
          withProviderEffectDispatch(db, effect, () => continuePinnedPublication(db, input));
        const journal = () =>
          writer.db
            .select()
            .from(forgeSelfOperations)
            .where(eq(forgeSelfOperations.taskId, taskId));
        const repository = {
          host: new URL(transport).host,
          id: "41",
          fullPath: new URL(repoUrl).pathname.slice(1),
          url: transport,
        };
        const human = () =>
          db.transaction((tx) =>
            classifySelfActivity(tx, {
              provider,
              accountId,
              receivedAt: new Date(),
              payload: {
                kind: "pr",
                action: gh ? "opened" : "open",
                repository,
                headRepository: repository,
                headBranch: "work",
                baseBranch: "main",
                headSha: source.headSha,
                target: { kind: "pr", number: 3 },
                title: "work",
                body: "human",
                labels: [],
                confidential: false,
                command: null,
                url: status.webUrl,
              },
            }),
          );
        const status = {
          id: "500",
          number: 3,
          webUrl: transport + (gh ? "/pull/3" : "/-/merge_requests/3"),
          state: "open",
          headSha: source.headSha,
          headBranch: "work",
          targetBranch: baseBranch,
          mergeable: true,
          mergeCommitSha: null,
          mergedAt: null,
          sourceRepositoryId: "41",
          targetRepositoryId: "41",
        };
        const item = {
          targetKind: "pr",
          number: 3,
          title: "change",
          state: "open",
          url: status.webUrl,
          labels: [],
          updatedAt: "2024-01-01T00:00:00Z",
          author: { login: "unc", bot: true },
        };
        const reviewCalls: { number: number; login: string }[] = [];
        let staleDispatch = false;
        const secondUser = "second-pusher";

        const reuse = scenario.startsWith("review-reuse-");
        const actorLink = (userId: string, i: number) => ({
          id: randomUUID(),
          userId,
          providerId: gh ? "github" : "gitlab:linked-host",
          accountId: String(123 + i),
          forgeLogin: i ? "second" : "first",
        });
        if (reviews) {
          const { anchor } = await preparePinnedFence(db, input);
          const { encryptGitlabInstanceSecret } = await import("@/server/app-secrets");
          const { credentialAccounts } = await import("@/server/db/schema");
          await db
            .insert(users)
            .values({ id: secondUser, email: "second@fixtures.test", name: "Second" });
          await db.insert(members).values({
            id: randomUUID(),
            organizationId: accountId,
            userId: secondUser,
            role: "member",
            createdAt: new Date(),
          });
          if (!gh)
            await db.insert(accountIntegrations).values({
              id: "linked-host",
              accountId,
              provider: "gitlab_instance",
              displayName: "Linked",
              externalId: repository.host,
              config: {
                applicationId: "app",
                clientSecretCiphertext: encryptGitlabInstanceSecret("linked-host", "fixture"),
              },
            });
          await db.insert(credentialAccounts).values([actorUserId, secondUser].map(actorLink));
          await db
            .update(projectGitRemotes)
            .set({
              forgeAutomation: {
                provider,
                host: repository.host,
                repositoryId: "41",
                connectionKey: anchor.kind + ":" + anchor.integrationId,
                runtimeId,
                runAsUserId: actorUserId,
                implementWorkflowId: "implement",
                converseWorkflowId: "converse",
              },
            })
            .where(eq(projectGitRemotes.id, b.id));
        }
        let body = "",
          posts = 0,
          truncated = false,
          complete = true,
          available = true;
        const promotion = makeGate();
        const lost = makeGate();
        const rotate = () =>
          writer.query(
            "update account_integrations set access_revision=access_revision+1 where account_id=$1",
            [accountId],
          );
        let captured: RuntimeRelayRequest | undefined;
        const installReachedOwner = () =>
          insertPendingEffect(holder, {
            taskId,
            lifecycleEventId,
            kind: "goal_reached_publish",
            target: "goal",
          });
        async function queueReachedOwner<T>(
          gate: ReturnType<typeof gateBeforeCommit>,
          attempt: Promise<T>,
          blockerPid: number,
        ) {
          void attempt.catch(() => undefined);
          try {
            await Promise.race([gate.entered, attempt]);
            await holder.query("begin");
            const lock = holder.query("select id from tasks where id=$1 for no key update", [
              taskId,
            ]);
            expect(await env.waitUntilBlocked(holder)).toContain(blockerPid);
            gate.release();
            await lock;
            const goal = await installReachedOwner();
            await holder.query("commit");
            return goal;
          } finally {
            gate.release();
          }
        }
        const goalAtSocket = scenario === "goal-at-push" || scenario === "goal-at-result";
        const afterPromotion = gh === (scenario === "goal-at-push");
        let reservationId: string | undefined;
        function send(request: RuntimeRelayRequest) {
          return replicas
            ? replicas.caller.send(request)
            : connection.sendCommandWithAckLocal(
                request.runtimeId,
                request.message,
                request.timeoutMs,
                request.requiredCapabilities,
                request.authority,
                request.beforeDispatch,
                request.dispatchFence,
              );
        }
        async function checkAdmission(request: RuntimeRelayRequest) {
          const { message } = request;
          const { command } = message;
          if (command.type !== "ProviderOp" || command.op.type !== "createPullRequest")
            throw new Error("missing CREATE");
          const before = await journal();
          const writes = frames;
          const wrong = Object.assign(
            (dispatch: () => void) => {
              dispatch();
              return Promise.resolve();
            },
            { policy: { kind: "session", args: null } },
          );
          for (const bad of [
            { ...request, dispatchFence: undefined },
            { ...request, dispatchFence: wrong },
            {
              ...request,
              beforeDispatch: Object.assign(() => Promise.resolve(), { policy: wrong.policy }),
            },
            ...[
              { ...command, repoUrl: OTHER_REPO },
              { ...command, token: { ...command.token, kid: "another-key" } },
              { ...command, op: { ...command.op, baseBranch: "changed" } },
            ].map((changed) => ({ ...request, message: { ...message, command: changed } })),
          ]) {
            await expect(send(bad)).rejects.toThrow("Pinned publication policy mismatch");
            expect(frames).toBe(writes);
            expect(await journal()).toEqual(before);
          }
          // No caller capability hint: the socket must derive it from the command.
          const unsupported = registerStubRuntimeSocket(randomUUID());
          const other = gh
            ? undefined
            : await socketOwnerTestReplicas(socket.db, unsupported.runtimeId);
          try {
            const probe = { ...request, runtimeId: unsupported.runtimeId, authority: unsupported };
            await expect(other ? other.caller.send(probe) : send(probe)).rejects.toThrow(
              "required capability: pinned-publication-v1",
            );
            expect(frames).toBe(writes);
            expect(await journal()).toEqual(before);
          } finally {
            await other?.close();
          }
        }
        const actual = await vi.importActual<typeof import("@/server/runtime/commands")>(
          "@/server/runtime/commands",
        );
        vi.mocked(sendRuntimeCommand).mockImplementation(actual.sendRuntimeCommand);
        sender.mockImplementation(
          async (id, message, timeoutMs, _, authority, beforeDispatch, dispatchFence) => {
            const request: RuntimeRelayRequest = {
              runtimeId: id,
              message,
              timeoutMs: timeoutMs ?? 5000,
              authority,
              beforeDispatch,
              dispatchFence,
              requiredCapabilities: [],
            };
            const { command } = message;
            const capability =
              command.type === "FetchRepo" && command.requestHead
                ? "pinned-lineage-v1"
                : command.type === "ProviderOp" && command.op.type === "mergePullRequest"
                  ? "pinned-merge-v1"
                  : null;
            if (capability) {
              const unsupported = registerStubRuntimeSocket(randomUUID(), [
                "pinned-publication-v1",
                "repository-bound-reads-v1",
              ]);
              const other = gh
                ? undefined
                : await socketOwnerTestReplicas(socket.db, unsupported.runtimeId);
              try {
                const probe = {
                  ...request,
                  runtimeId: unsupported.runtimeId,
                  authority: unsupported,
                };
                await expect(other ? other.caller.send(probe) : send(probe)).rejects.toThrow(
                  "required capability: " + capability,
                );
              } finally {
                await other?.close();
              }
            }
            if (
              scenario === "recover" &&
              command.type === "ProviderOp" &&
              command.op.type === "getPullRequest"
            ) {
              await writer.db
                .update(projectGitRemotes)
                .set({ defaultBranch: "changed-before-read" })
                .where(eq(projectGitRemotes.id, b.id));
              const reply = await send(request);
              await writer.db
                .update(projectGitRemotes)
                .set({ defaultBranch: "changed-before-settle" })
                .where(eq(projectGitRemotes.id, b.id));
              return reply;
            }
            if (
              scenario === "review-stale" &&
              command.type === "ProviderOp" &&
              command.op.type === "request_reviewers"
            ) {
              // Leave only a URL-scoped claim between admission and the physical socket.
              const [claim] = await writer.query<{ repo_url: string }>(
                "select repo_url from git_review_requests where project_id=$1",
                [projectId],
              );
              if (!claim) throw Error("No claim before dispatch");
              const scope = (key: string) =>
                writer.query("update git_review_requests set repo_url=$1 where project_id=$2", [
                  key,
                  projectId,
                ]);
              await scope(transport);
              staleDispatch = true;
              try {
                return await send(request);
              } finally {
                await scope(claim.repo_url);
              }
            }
            if (command.type !== "ProviderOp" || command.op.type !== "createPullRequest")
              return send(request);
            const first = !captured;
            captured = request;
            if (scenario === "cleanup-late") {
              const ack = await send(request);
              promotion.arrive();
              await promotion.released;
              return ack;
            }
            if (scenario === "archive-reserved" || scenario === "archive-wins") {
              promotion.arrive();
              await promotion.released;
            }
            if (goalAtSocket && first) {
              const [row] = await journal();
              if (!row) throw new Error("Missing reservation");
              reservationId = row.id;
              expect(row.ownerKey).toBe("pinned-pr-v1:reserved:" + reservationId);
              if (!afterPromotion) {
                await installReachedOwner();
                return send(request);
              }
              // Queue the reached owner behind promotion and ahead of the
              // final physical send. No other session can send in this gap.
              const gate = gateBeforeCommit(socket);
              setTestDb(gate.db);
              const attempt = send(request);
              try {
                await queueReachedOwner(gate, attempt, socket.pid);
              } finally {
                setTestDb(socket.db);
              }
              return attempt;
            }
            if (scenario === "recover") {
              await checkAdmission(request);
              await writer.db
                .update(projectGitRemotes)
                .set({ defaultBranch: "changed-mid-create" })
                .where(eq(projectGitRemotes.id, b.id));
            }

            if (scenario === "drain" && first) {
              if (!authority) throw new Error("no authority");
              const gate = gateBeforeCommit(socket);
              setTestDb(gate.db);
              const attempt = send(request);
              try {
                await Promise.race([gate.entered, attempt]);
                connection.markRuntimeDraining(id, authority.connectionId);
              } finally {
                gate.release();
                setTestDb(socket.db);
              }
              return attempt;
            }
            if (scenario === "expiry") {
              await holder.query("begin");
              await holder.query("select id from tasks where id=$1 for no key update", [taskId]);
              const attempt = send(request);
              expect(await env.waitUntilBlocked(socket)).toContain(holder.pid);
              await holder.query(
                "update task_effects set lease_expires_at=clock_timestamp()-interval '1 second' where id=$1",
                [effect.id],
              );
              await holder.query("commit");
              return attempt;
            }
            return send(request);
          },
        );
        let creates = 0,
          closes = 0,
          merges = 0;
        function merged() {
          Object.assign(status, {
            state: "merged",
            mergedAt: new Date().toISOString(),
            mergeCommitSha: (status.number === 4 ? "e" : "d").repeat(40),
          });
        }
        let runningAdoption = false;
        let unconfirmedConflict = false;
        const siblingFailure = 19;
        let siblingPending = false;
        let siblingReads = 0;
        let linkedPipeline: number | null = 13,
          machineRead = false,
          tagOnly = false,
          withdrawn = false,
          red = false;
        function respond({ command, commandId }: ControlPlaneToRuntimeMessage) {
          if (
            scalar &&
            !gh &&
            command.type === "ProviderOp" &&
            (command.op.type === "probe" || command.op.type === "verifyGitPatRepository")
          ) {
            expect(command.repoUrl).toBe(transport);
            if (command.op.type === "verifyGitPatRepository")
              expect(command.op.expectedRepositoryId).toBe("41");
            const identity = { gitProvider: provider, repoId: "41" };
            return {
              v: RUNTIME_PROTOCOL_VERSION,
              kind: "commandAck" as const,
              commandId,
              accepted: true,
              result: {
                ok: true,
                value:
                  command.op.type === "probe"
                    ? { ...identity, defaultBranch: "main" }
                    : {
                        ...identity,
                        repoUrl: transport,
                        owner: { userId: "100", login: "operator", email: null },
                        expiresAt: null,
                        membershipExpiresAt: null,
                      },
              },
            };
          }
          if (machineRead && command.type === "ProviderOp") {
            expect(command.repoUrl).toBe(transport);
            const op = command.op;
            if (withdrawn) {
              // Restart can still discover independent branch evidence.
              expect(op.type).toBe("readCommitChecks");
              expect(op).not.toHaveProperty("pullRequestNumber");
              expect(op).not.toHaveProperty("expectedPullRequestId");
            }
            const ack = (value: object) => ({
              v: RUNTIME_PROTOCOL_VERSION,
              kind: "commandAck" as const,
              commandId,
              accepted: true,
              result: { ok: true, value },
            });
            if (
              (op.type === "getPullRequest" || op.type === "getPullRequestTarget") &&
              op.number === 4
            )
              return ack({
                ...status,
                id: "501",
                number: 4,
                targetBranch: baseBranch,
                mergeable: true,
                webUrl: transport + "/-/merge_requests/4",
                ...(op.type === "getPullRequest"
                  ? { mergeabilityState: "settled" }
                  : { headRepository: { id: "41", fullPath: "team/subgroup/app" } }),
              });
            if (op.type === "getPullRequest")
              return ack({
                ...status,
                mergeabilityState: status.mergeable || unconfirmedConflict ? "settled" : "checking",
              });
            if (op.type === "getPullRequestTarget")
              return ack({
                ...status,
                headRepository: { id: "41", fullPath: "team/subgroup/app" },
              });
            if (op.type === "readCommitChecks") {
              if (gh) return ack(scenario.startsWith("linked-result") ? empty : inventory());
              if (op.pullRequestNumber === 4) {
                const sample = withPush(failedPipeline(siblingFailure), pipeline(9));
                return ack({
                  ...sample,
                  failedJobs: [],
                  excludedTagPipelineIds: [],
                  commonPipelineIds: ["9"],
                  items: sample.items.map((i) => ({ ...i, pipelineId: i.id })),
                });
              }
              if (tagOnly) {
                expect(op.retainedPipelineIds).toEqual(["88"]);
                return ack({
                  ...empty,
                  commonPipelineIds: [],
                  mrPipelineId: null,
                  excludedTagPipelineIds: ["88"],
                });
              }
              if (
                scenario === "journal-adopt" &&
                !op.pullRequestNumber &&
                status.headSha !== source.headSha
              )
                return ack({ ...empty, commonPipelineIds: [], excludedTagPipelineIds: [] });
              if (survivingPush && !op.pullRequestNumber && !withdrawn) {
                siblingReads++;
                if (siblingPending) {
                  const sample = inventory(null);
                  return ack({
                    ...sample,
                    settlements: [],
                    items: sample.items.map((i) => ({ ...i, kind: "pipeline", pipelineId: i.id })),
                    commonPipelineIds: ["9"],
                    excludedTagPipelineIds: [],
                  });
                }
                return ack({ ...empty, commonPipelineIds: [], excludedTagPipelineIds: [] });
              }
              if (withdrawn) {
                expect(op.separatePipelines).toBe(true);
                return ack({ ...empty, excludedTagPipelineIds: [], commonPipelineIds: [] });
              }
              expect(op).toMatchObject({
                expectedPullRequestId: "500",
                pullRequestNumber: 3,
                separatePipelines: true,
              });
              if (linkedPipeline === null)
                return ack({
                  ...empty,
                  mrPipelineId: null,
                  commonPipelineIds: [],
                  excludedTagPipelineIds: [],
                });
              if (runningAdoption)
                return ack({
                  status: "ok",
                  mrPipelineId: "13",
                  commonPipelineIds: [],
                  excludedTagPipelineIds: [],
                  failedJobs: [],
                  items: [
                    { ...inventory(null).items[0], kind: "pipeline", id: "13", pipelineId: "13" },
                  ],
                  settlements: [
                    {
                      kind: "running",
                      running: ["build"],
                      progress: {
                        pipelineId: 13,
                        jobs: [{ key: "build", id: 13, name: "build", status: "running" }],
                      },
                    },
                  ],
                });
              const current = red ? (failedAdoption ? 14 : 12) : linkedPipeline;
              const sample = withPush(
                pipeline(current, current, red ? "failure" : "success"),
                pipeline(9),
              );
              return ack({
                ...sample,
                excludedTagPipelineIds: [],
                commonPipelineIds: ["9"],
                items: [
                  ...sample.items.map((i) => ({ ...i, pipelineId: i.id })),
                  ...(red
                    ? [{ ...sample.items[0], kind: "job", id: "9", pipelineId: String(current) }]
                    : []),
                ],
              });
            }
            if (op.type === "readFailedJobDetails")
              return ack({ annotations: [], logText: "failed build output" });
            if (op.type === "listCiJobArtifacts")
              return ack({ scope: "job:9", artifacts: [], truncated: false });
          }
          if (command.type !== "ProviderOp" || !command.pinnedPublication)
            throw new Error("Not pinned");
          expect(command.repoUrl).toBe(transport);
          const op = command.op;
          expect(op).toMatchObject({ expectedRepositoryId: status.targetRepositoryId });
          const ack = {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck" as const,
            commandId,
            accepted: true,
          };
          switch (op.type) {
            case "findPullRequests":
              return { ...ack, result: { ok: true, value: preflight ? [status] : [] } };
            case "createPullRequest":
              expect(op).toMatchObject({
                headBranch: status.headBranch,
                baseBranch,
                expectedHeadSha: status.headSha,
              });
              creates++;
              body = op.body ?? "";
              posts++;
              if ((scenario === "no-commits" || scenario === "mixed-validation") && posts === 1)
                return {
                  ...ack,
                  result: {
                    ok: false,
                    error: {
                      class: scenario === "no-commits" ? "create_refused" : "invalid",
                      message: "Validation Failed",
                      publicCode: "pr_no_commits",
                      httpStatus: 422,
                    },
                  },
                };
              if (scenario === "refusal" && posts === 1)
                return {
                  ...ack,
                  result: {
                    ok: false,
                    error: { class: "unauthorized", message: "unauthorized", httpStatus: 401 },
                  },
                };
              if (
                resumed ||
                scenario === "cleanup-late" ||
                reviews ||
                adopt ||
                rollover ||
                landed ||
                scenario === "reached-blocked" ||
                retryAccess ||
                scenario === "no-commits" ||
                scenario === "goal-at-settlement"
              ) {
                const { id, number, webUrl, headSha, sourceRepositoryId, targetRepositoryId } =
                  status;
                return {
                  ...ack,
                  result: {
                    ok: true,
                    value: { id, number, webUrl, headSha, sourceRepositoryId, targetRepositoryId },
                  },
                };
              }
              return null;
            case "listForgeItems":
              if (failedRead && !available)
                return {
                  ...ack,
                  result: {
                    ok: false,
                    error: { class: "forbidden", httpStatus: 403, message: "History denied" },
                  },
                };
              return {
                ...ack,
                result: {
                  ok: true,
                  value: { items: available ? [item] : [], recoveryComplete: complete },
                },
              };
            case "readForgeItem":
              return {
                ...ack,
                result: {
                  ok: true,
                  value: {
                    item: { ...item, body, confidential: false, createdAt: "2020-01-01T00:00:00Z" },
                    truncated,
                  },
                },
              };
            case "request_reviewers":
              reviewCalls.push({ number: op.number, login: op.login });
              if (scenario === "review-lost") return;
              return { ...ack, result: { ok: true, value: null } };
            case "updatePullRequest":
              expect(op).toMatchObject({ number: 3, state: "closed", expectedRepositoryId: "41" });
              closes++;
              Object.assign(status, { state: "closed", closedAt: new Date().toISOString() });
              return { ...ack, result: { ok: true, value: null } };
            case "mergePullRequest":
              expect(op).toMatchObject({
                expectedRepositoryId: "41",
                expectedHeadSha: status.headSha,
                expectedBaseBranch: "main",
                number: status.number,
              });
              merges++;
              merged();
              return { ...ack, result: { ok: true, value: status } };
            case "getPullRequest":
              if (refusePublisher)
                return {
                  ...ack,
                  result: {
                    ok: false,
                    error: { class: "forbidden", httpStatus: 403, message: "Access denied" },
                  },
                };
              return { ...ack, result: { ok: true, value: status } };
            default:
              throw new Error("unexpected " + op.type);
          }
        }
        if (resumed) {
          if (!resumeOwner) throw Error("Missing parked owner");
          const { taskOrchestrationRouter } =
            await import("@/server/trpc/routers/task-orchestration");
          const { reconcileAdmittedTaskResumeOwner } = await import("@/server/engine/task-pause");
          const { runEffectSweep } = await import("@/server/task-state/effects/dispatcher");
          const caller = taskOrchestrationRouter.createCaller(callerContext(db, actorUserId));
          expect(await caller.resumeTask({ taskId, projectId, commandId: ulid() })).toMatchObject({
            paused: false,
          });
          expect(await reconcileAdmittedTaskResumeOwner(db, resumeOwner)).toMatchObject({
            outcome: "succeeded",
          });
          const authority = connection.authorityForRuntime(runtimeId);
          if (!authority) throw Error("Missing session");
          await runEffectSweep(db, { kinds: ["runtime_spawn"], runtimeId });
          expect(launches).toHaveLength(1);
          const fresh = launches[0];
          if (!fresh) throw Error("Missing resume command");
          expect(fresh.executionGeneration).toBe(agent.executionGeneration + 1);
          expect(fresh.spawnIncarnationId).not.toBe(agent.turnIncarnationId);
          await setRuntimeStateStream(db, runtimeId, { epoch: TEST_STREAM_EPOCH, sequence: 0 });
          await handleRuntimeSignal(
            runtimeSignalSchema.parse({
              type: "AgentSpawned",
              agentId: fresh.agentId,
              executionGeneration: fresh.executionGeneration,
              streamEpoch: TEST_STREAM_EPOCH,
              stateSequence: 1,
              spawnIncarnationId: fresh.spawnIncarnationId,
              pid: 456,
              turnEpoch: 0,
              worktreePath: agent.worktreePath,
            }),
            testSignalContext({
              runtimeId,
              connectionId: authority.connectionId,
              sessionAuthority: authority,
              signalId: randomUUID(),
            }),
          );
          expect(await db.select().from(agents).where(eq(agents.id, coord))).toMatchObject([
            { pid: 456, turnIncarnationId: fresh.spawnIncarnationId },
          ]);
          await db.insert(artifacts).values({
            ...(await allocateProjectArtifactSerial(db, taskId)),
            id: ulid(),
            taskId,
            agentId: coord,
            type: "commit",
            title: "work",
            refData: { sha: source.headSha, branch: "work" },
          });
          const scheduledCheck = async () => {
            machineRead = true;
            await writer.query(
              "update forge_ci_head_states set due_at=to_timestamp(1) where due_at is not null",
            );
            expect(await machineTick("ci")).toHaveLength(1);
            machineRead = false;
          };
          if (scenario === "resumed-landed") {
            await enableCiReads();
            const started = await startCoordinatorPush(db, {
              taskId,
              origin: "manual",
              actorUserId,
              pushId: source.pushRequestId,
            });
            if (!started.started) throw Error(started.reason);
            await settleLanding(started.pushId, source.headSha);
            expect(await db.select().from(forgeCiHeadStates)).toMatchObject([
              { headSha: source.headSha, pendingAttempts: [] },
            ]);
            await scheduledCheck();
            expect(await db.select().from(forgeCiHeadStates)).toMatchObject([
              { inventoryStatus: "passed", claimToken: null },
            ]);
          }
          const { submitResult } = await import("@/server/engine/results/service");
          const { settleGitPush } = await import("@/server/engine/git-push-requests");
          const { useFakeContentionClock } = await import("../helpers/contention-clock");
          const clock = useFakeContentionClock();
          await holder.query("begin");
          await holder.query("select id from project_git_remotes where id=$1 for update", [b.id]);
          clock.sleep.mockImplementationOnce(async () => {
            await holder.query("commit");
          });
          try {
            await submitResult(
              db,
              {
                taskId,
                projectId,
                coordinatorAgentId: coord,
                executionGeneration: fresh.executionGeneration,
              },
              { commandId: randomUUID(), summary: "work", include: [] },
            );
            expect(clock.sleep).toHaveBeenCalledTimes(1);
          } finally {
            clock.restore();
            await holder.query("rollback");
          }
          const [queued] = await db
            .select()
            .from(taskEffects)
            .where(
              and(eq(taskEffects.taskId, taskId), eq(taskEffects.effectKind, "result_publish")),
            );
          if (!queued) throw Error("No publication");
          if (scenario === "resumed-landed") {
            expect(await db.select().from(forgeCiHeadStates)).toMatchObject([
              { pendingAttempts: [{ attemptId: queued.target, taskId }] },
            ]);
            await scheduledCheck();
            expect(await db.select().from(forgeCiHeadStates)).toMatchObject([
              { inventoryStatus: "passed", pendingAttempts: [] },
            ]);
            return;
          }
          expect(queued.payload).toMatchObject({ repoUrl, submittedHeadSha: source.headSha });
          const sweep = async () => {
            await db
              .update(taskEffects)
              .set({ availableAt: new Date(0) })
              .where(eq(taskEffects.id, queued.id));
            const { effectRetryClock } = await import("../helpers/effect-retry-clock");
            await runEffectSweep(db, {
              kinds: ["result_publish"],
              effectIds: [queued.id],
              now: await effectRetryClock(db, { effectIds: [queued.id] }),
            });
          };
          await sweep();
          expect(starts).toHaveLength(1);
          const [push] = await db
            .select()
            .from(gitPushRequests)
            .where(eq(gitPushRequests.taskId, taskId));
          if (!push) throw Error("No push");
          expect(push).toMatchObject({
            id: starts[0],
            repoUrl,
            forgeRepoId: "41",
            command: {
              repoUrl: checkoutUrl,
              pinned: {
                sourceSha: source.headSha,
                expectedSpawnIncarnationId: fresh.spawnIncarnationId,
              },
            },
          });
          expect(
            await settleGitPush(db, {
              pushId: push.id,
              runtimeId,
              authenticatedReport: { branch: "work" },
              outcome: { state: "succeeded", headSha: source.headSha },
            }),
          ).toMatchObject({ settled: true });
          await sweep();
          expect(posts).toBe(1);
          expect(
            await db
              .select()
              .from(resultAttemptPublications)
              .where(eq(resultAttemptPublications.taskId, taskId)),
          ).toMatchObject([
            { submittedHeadSha: source.headSha, providerPullRequestUrl: status.webUrl },
          ]);
          expect(
            await db.select().from(taskEffects).where(eq(taskEffects.id, queued.id)),
          ).toMatchObject([{ state: "succeeded" }]);
          return;
        }
        if (landed) {
          const { gitPushOwnerMatches, handleGitPushEffect } =
            await import("@/server/engine/git-push-requests");
          const [consumer] = await db
            .update(taskEffects)
            .set(lease)
            .where(eq(taskEffects.id, effect.id))
            .returning();
          if (!consumer) throw Error("Missing push effect");
          const restart = await env.session("resumed converted effect");
          const consume = () =>
            withProviderEffectDispatch(restart.db, effect, () =>
              handleGitPushEffect(restart.db, consumer),
            );
          expect(consumer.executionGeneration).toBeNull();

          if (reserved) {
            const dirty = async () =>
              (await db.select().from(tasks).where(eq(tasks.id, taskId)))[0]?.dirty;
            if (!uncertain) {
              await db.update(agents).set({ branchName: "other" }).where(eq(agents.id, coord));
              expect(await consume()).toMatchObject({ outcome: "compensated" });
              expect(await dirty()).toBe(false);
              await db.update(agents).set({ branchName: "work" }).where(eq(agents.id, coord));
              expect(
                await handleGitPushEffect(db, { ...consumer, leaseToken: randomUUID() }),
              ).toMatchObject({ outcome: "lost_lease" });
              expect(await dirty()).toBe(false);
              expect(await loadGitPushRequest(db, source.pushRequestId)).toMatchObject({
                state: "dispatching",
                sendAttempts: 0,
              });
            }
            expect(await consume()).toMatchObject({
              outcome: uncertain ? "retry_scheduled" : "compensated",
            });
            expect(await dirty()).toBe(!uncertain);
            const settled = await loadGitPushRequest(db, source.pushRequestId);
            expect(settled).toMatchObject({
              state: uncertain ? "awaiting_result" : "failed",
              sendAttempts: uncertain ? 1 : 0,
            });
            expect(starts).toEqual([]);
            expect(posts).toBe(0);
            expect(await db.$count(artifacts, eq(artifacts.taskId, taskId))).toBe(0);
            return;
          }
          const row = await loadGitPushRequest(db, source.pushRequestId);
          if (!row) throw Error("Missing landing");
          expect(await gitPushOwnerMatches(db, row, false)).toBe(true);
          expect(await gitPushOwnerMatches(db, { ...row, state: "dispatching" }, false)).toBe(
            false,
          );
          expect(await gitPushOwnerMatches(db, { ...row, forgeRepoId: "42" }, false)).toBe(false);
          expect(await gitPushOwnerMatches(db, { ...row, defaultBranch: "changed" }, false)).toBe(
            false,
          );
          if (manual) {
            const fence = await preparePinnedFence(db, input);
            expect((await db.transaction((tx) => lockPinnedPublication(tx, fence))).actor).toBe(
              initiator,
            );
          }

          const newer = ulid();
          await db.insert(gitPushRequests).values({
            ...pushReservation,
            id: newer,
            origin: "manual",
            ownerEffectId: null,
            state: "dispatching",
            sendAttempts: 0,
          });
          expect(await consume()).toMatchObject({ outcome: "compensated" });
          expect(await db.$count(artifacts, eq(artifacts.taskId, taskId))).toBe(0);
          const stale = await preparePinnedFence(db, input);
          await expect(db.transaction((tx) => lockPinnedPublication(tx, stale))).rejects.toThrow();
          await db.delete(gitPushRequests).where(eq(gitPushRequests.id, newer));
          await db.update(agents).set({ branchName: "replacement" }).where(eq(agents.id, coord));
          expect(await consume()).toMatchObject({ outcome: "compensated" });
          expect(await db.$count(artifacts, eq(artifacts.taskId, taskId))).toBe(0);
          await db.update(agents).set({ branchName: "work" }).where(eq(agents.id, coord));
          expect(await consume()).toMatchObject({ outcome: "succeeded" });
          expect(await consume()).toMatchObject({ outcome: "succeeded" });
          expect(
            await db
              .select()
              .from(artifacts)
              .where(and(eq(artifacts.taskId, taskId), eq(artifacts.type, "branch-pushed"))),
          ).toMatchObject([{ refData: { branch: "work", sha: source.headSha } }]);
          await expectOneArtifact();
          expect(await journal()).toHaveLength(1);
          expect(posts).toBe(1);
          expect(starts).toEqual([]);
          expect(await loadGitPushRequest(db, row.id)).toEqual(row);
          return;
        }
        const resultId = randomUUID(),
          attemptId = randomUUID(),
          primaryItemId = randomUUID();
        const resultOwner = { projectId, taskId, cycle: 1 };
        await db.insert(taskResults).values({ ...resultOwner, id: resultId, number: 1 });
        await db.insert(resultAttempts).values({
          ...resultOwner,
          id: attemptId,
          resultId,
          attemptNumber: ancestry ? 2 : 1,
          coordinatorAgentId: coord,
          commandId: randomUUID(),
          summary: "work",
          requestHash: "a".repeat(64),
          validationRequired: false,
        });
        await db
          .update(taskResults)
          .set({ currentAttemptId: attemptId })
          .where(eq(taskResults.id, resultId));
        await db.insert(resultItems).values({
          projectId,
          attemptId,
          id: primaryItemId,
          position: 0,
          registeredType: "repository_snapshot",
          role: "primary",
          title: "work",
          displayMetadata: {},
          snapshotSourceTaskId: taskId,
          snapshotBranch: "work",
          snapshotHeadSha: source.headSha,
          snapshotProvider: provider,
        });
        const resultRef = { id: randomUUID(), leaseToken: randomUUID() };
        await db.insert(taskEffects).values({
          ...lease,
          ...resultRef,
          taskId,
          originCycle: 1,
          originKey: "lifecycle:" + lifecycleEventId,
          effectKind: "result_publish",
          target: attemptId,
          resultPublishStage: "pr_lookup",
          resultPublishCallAttempts: 0,
          payload: {
            projectId,
            taskId,
            resultId,
            attemptId,
            primaryItemId,
            provider,
            repoUrl,
            baseBranch: "main",
            headBranch: "work",
            submittedHeadSha: source.headSha,
            coordinatorAgentId: coord,
            executionGeneration: agent.executionGeneration,
            spawnIncarnationId: agent.turnIncarnationId,
            publicationCommandId: "publish",
            runtimeCommandId: "runtime",
          },
        });
        const result = () =>
          withProviderEffectDispatch(writer.db, resultRef, () =>
            continuePinnedPublication(writer.db, {
              ...source,
              producer: { kind: "result", effect: resultRef },
            }),
          );
        const coverage = (enabled: boolean) =>
          writer.query(
            "update account_integrations set disabled_at=case when $2::boolean then null else clock_timestamp() end,disabled_reason=case when $2::boolean then null else 'disconnected'::account_integration_disabled_reason end,access_revision=access_revision+1 where account_id=$1",
            [accountId, enabled],
          );
        async function expectOneArtifact() {
          const saved = await db
            .select()
            .from(artifacts)
            .where(and(eq(artifacts.taskId, taskId), eq(artifacts.type, "pr")));
          expect(saved).toMatchObject([
            {
              refData: {
                providerId: "500",
                repository: { forgeRepoId: "41", host: new URL(transport).host },
              },
              ciNextCheckAt: null,
              ciClaimToken: null,
              ciReconcileHead: null,
              mergeabilityNextCheckAt: null,
              mergeabilityClaimToken: null,
            },
          ]);
          expect(await db.select().from(forgeCiHeadStates)).toContainEqual(
            expect.objectContaining({ headSha: saved[0]?.refData.headSha, forgeRepoId: "41" }),
          );
          const created = await db
            .select()
            .from(events)
            .where(
              and(
                eq(events.taskId, taskId),
                eq(events.eventType, "ArtifactCreated"),
                sql`${events.payload}->>'artifactType'='pr'`,
              ),
            );
          expect(created).toMatchObject([
            { payload: { artifactId: saved[0]?.id, url: status.webUrl } },
          ]);
        }
        async function enableCiReads() {
          if (gh)
            await writer.query(
              `update account_integrations set config=jsonb_set(config,'{capabilities,permissions}',(config#>'{capabilities,permissions}') || '{"pull_requests":"write","statuses":"read","checks":"read","actions":"read"}'::jsonb) where account_id=$1 and provider='github_app'`,
              [accountId],
            );
        }
        async function restartProducer(sha: string, designated: boolean) {
          await enableCiReads();
          const landings = () =>
            db
              .select()
              .from(gitPushRequests)
              .where(eq(gitPushRequests.taskId, taskId))
              .orderBy(gitPushRequests.id);
          const before = frames,
            pushes = await landings();
          const read = () => db.select().from(forgeCiHeadStates);
          const restart = () => reconcilePinnedCiDemand(db, taskId);
          const committed = await read();
          expect(committed.map((h) => h.headSha).sort()).toEqual(
            (designated ? [sha] : [source.headSha, sha]).sort(),
          );
          expect(committed.find((h) => h.headSha === sha)).toMatchObject({
            headSha: sha,
            pendingAttempts: designated ? [{ taskId, attemptId, projectId }] : [],
          });
          // Exercise isolated recovery independently of the real producer.
          await writer.query("delete from forge_ci_head_states");
          await coverage(false);
          await restart();
          expect(await read()).toHaveLength(0);
          await coverage(true);
          if (scenario.startsWith("linked-result")) {
            const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
            if (!task?.inboxDeliveryId) throw Error("Missing admission");
            await db.update(tasks).set({ inboxDeliveryId: null }).where(eq(tasks.id, taskId));
            await restart();
            expect(await read()).toHaveLength(0);
            await db
              .update(tasks)
              .set({
                inboxDeliveryId: task.inboxDeliveryId,
                codeTargetRemoteHeadSha: "a".repeat(40) === sha ? "b".repeat(40) : "a".repeat(40),
              })
              .where(eq(tasks.id, taskId));
            await restart();
            expect(await read()).toHaveLength(0);
            await db
              .update(tasks)
              .set({ codeTargetRemoteHeadSha: sha })
              .where(eq(tasks.id, taskId));
            await db
              .update(resultAttempts)
              .set({ validationStanding: "failed" })
              .where(eq(resultAttempts.id, attemptId));
            await restart();
            await db
              .update(resultAttempts)
              .set({ validationStanding: "unavailable" })
              .where(eq(resultAttempts.id, attemptId));
            expect(await read()).toHaveLength(0);
          }
          await restart();
          const heads = await read();
          expect(heads).toMatchObject([
            {
              forgeRepoId: "41",
              provider,
              headSha: sha,
              projectIds: [projectId],
              pendingAttempts: designated ? [{ taskId, attemptId, projectId }] : [],
              prWitnesses: [{ prNumber: 3, pipelineSha: null }],
            },
          ]);
          const [head] = heads;
          if (!head) throw Error("Missing pinned demand");
          const proof = [{ prNumber: 3, pipelineSha: "9".repeat(40) }];
          await db
            .update(forgeCiHeadStates)
            .set({ prWitnesses: proof })
            .where(eq(forgeCiHeadStates.id, head.id));
          await restart();
          expect(await read()).toEqual([{ ...head, prWitnesses: proof }]);
          expect(frames).toBe(before);
          expect(await landings()).toEqual(pushes);
        }
        async function settleLanding(pushId: string, headSha: string, branch = "work") {
          const { settleGitPush } = await import("@/server/engine/git-push-requests");
          await db
            .update(gitPushRequests)
            .set({ state: "running", sendAttempts: 1 })
            .where(eq(gitPushRequests.id, pushId));
          expect(
            await settleGitPush(db, {
              pushId,
              runtimeId,
              authenticatedReport: { branch },
              outcome: { state: "succeeded", headSha },
            }),
          ).toMatchObject({ settled: true });
        }
        async function landReviewPush(landing: typeof source, manualActor: string | null) {
          const { insertGitPushRequest } = await import("@/server/engine/git-push-requests");
          const [project] = await db.select().from(projects).where(eq(projects.id, projectId));
          if (!project) throw Error("No project");
          expect(
            await db.transaction((tx) =>
              insertGitPushRequest(tx, {
                taskId: landing.taskId,
                project,
                coordinator: { id: landing.coordinatorAgentId, branchName: landing.headBranch },
                runtimeId,
                pushId: landing.pushRequestId,
                ownerEffectId: manualActor ? null : effect.id,
                origin: manualActor ? "manual" : ssh ? "ssh" : "auto",
                actorUserId: manualActor ?? (ssh ? actorUserId : null),
              }),
            ),
          ).toBe("inserted");
          await settleLanding(landing.pushRequestId, landing.headSha);
        }
        const settleEffects = () =>
          writer.query(
            "update task_effects set state='succeeded',lease_token=null,lease_expires_at=null where task_id=$1",
            [taskId],
          );
        const drainMatchedReceipts = async () => {
          await writer.query(
            "update result_member_merge_commands set provider_dispatch_lease_until=null where task_id=$1 and state='committed'",
            [taskId],
          );
          await writer.query(
            "update provider_event_receipts set repair_due_at=null where task_id=$1 and resolution='matched'",
            [taskId],
          );
        };
        const clearResources = async () => {
          await writer.query("update agents set worktree_path='',pid=null where task_id=$1", [
            taskId,
          ]);
          await clearHookWork();
        };
        async function clearHookWork() {
          await db
            .delete(projectHookReconciles)
            .where(eq(projectHookReconciles.projectId, projectId));
          await writer.query("delete from project_webhook_reconciles where project_id=$1", [
            projectId,
          ]);
        }
        const removal = () =>
          writer.db.transaction(async (tx) => {
            await lockRemoteCoverage(tx, accountId);
            const settings = await lockRemoteSettings(tx, { projectId, accountId });
            const row = settings.rows.find((row) => row.id === b.id);
            if (!row) throw new Error("Missing attachment");
            return removalBlockers(tx, settings, row);
          });
        const mature = async () => {
          const { runTaskDataRetention } =
            await import("@/server/engine/retention/task-data-retention");
          const token = randomUUID();
          await db
            .update(tasks)
            .set({
              taskDataRetentionClaimToken: token,
              taskDataRetentionClaimUntil: new Date(Date.now() + 90000),
            })
            .where(eq(tasks.id, taskId));
          return runTaskDataRetention(db, {
            id: taskId,
            projectId,
            taskDataRetentionClaimToken: token,
          });
        };
        async function settlePublishedDemand() {
          await writer.query(
            "update integration_inbox_deliveries set status='settled',due_at=null where task_id=$1 and claim_token is null and inbox_id in(select id from integration_inbox where task_id=$1 and connection_key like 'forge_machine:%')",
            [taskId],
          );
          // The removal check needs both completed effects and a settled CI generation.
          await writer.query(
            "update forge_ci_head_states set covered_demand_revision=demand_revision,inventory_status='passed',pending_attempts='[]',terminal_demand=false,due_at=null where account_id=$1 and provider=$2 and forge_repo_id=$3 and $4=any(project_ids) and claim_token is null",
            [accountId, provider, b.forgeRepoId, projectId],
          );
        }
        const retire = async () => {
          await settleEffects();
          await settlePublishedDemand();
          const remove = async () => {
            expect(await removal()).toEqual([]);
            const api = settingsCaller(db, actorUserId);
            const version = (await api.get({ accountId, projectId })).version;
            await api.remove({ accountId, projectId, remoteId: b.id, version });
          };
          // Successful tasks retain their attachment until retention deletes the task.
          const retainFirst = scenario === "rollover-archive" || reuse;
          if (!retainFirst) await remove();
          await writer.query(
            "update agents set state='unknown',runtime_id=null,turn_incarnation_id=null,session_id=null where task_id=$1",
            [taskId],
          );
          await writer.query(
            "update task_effects set provider_dispatch_lease_until=null where task_id=$1",
            [taskId],
          );
          expect(await mature()).toBeNull();
          expect(await db.select().from(tasks).where(eq(tasks.id, taskId))).toHaveLength(0);
          if (retainFirst) await remove();
        };
        const cycle = async (n: number) => {
          const stamp = new Date(Date.UTC(2025, 0, n));
          await writer.query(
            "update task_states set phase='closed',cycle=$2,outcome='abandoned',closure_cause='user',phase_changed_at=$3,finished_at=$3 where task_id=$1",
            [taskId, n, stamp],
          );
          await db.transaction((tx) => armPrCleanup(tx, taskId));
        };
        const cleanup = async () =>
          db
            .select()
            .from(taskEffects)
            .where(and(eq(taskEffects.taskId, taskId), eq(taskEffects.effectKind, "pr_close")));
        const runCleanup = async (row: { id: string }) => {
          const [owner] = await db
            .update(taskEffects)
            .set({ ...lease, leaseToken: randomUUID() })
            .where(eq(taskEffects.id, row.id))
            .returning();
          if (!owner?.leaseToken) throw new Error("No closure lease");
          return withProviderEffectDispatch(
            db,
            { id: owner.id, leaseToken: owner.leaseToken },
            () => handlePrCloseEffect(db, owner),
          );
        };
        if (scenario.startsWith("review-")) {
          const { gitReviewRequests } = await import("@/server/db/schema");
          const claims = () =>
            db.select().from(gitReviewRequests).where(eq(gitReviewRequests.projectId, projectId));
          const expected = scenario === "review-stale" ? [] : [{ number: 3, login: "first" }];
          await db.delete(gitPushRequests).where(eq(gitPushRequests.id, source.pushRequestId));
          await landReviewPush(source, null);
          {
            const ready = await publish();
            expect(ready).toMatchObject({ kind: "ready" });

            const first = await claims();
            expect(first).toHaveLength(1);
            expect(await publish()).toEqual(ready);
            expect(await claims()).toEqual(first);
            expect(reviewCalls).toEqual(expected);
            if (scenario === "review-stale") {
              expect(staleDispatch).toBe(true);
              return;
            }
          }
          const next = { ...source, pushRequestId: ulid(), headSha: "b".repeat(40) };
          status.headSha = next.headSha;
          await landReviewPush(next, secondUser);
          const refresh = () =>
            continuePinnedPublication(db, { ...next, producer: { kind: "push", effect: null } });
          expect(await refresh()).toMatchObject({ kind: "ready" });
          expect(await refresh()).toMatchObject({ kind: "ready" });
          expect(
            await db
              .select()
              .from(artifacts)
              .where(and(eq(artifacts.taskId, taskId), eq(artifacts.type, "pr"))),
          ).toMatchObject([{ prNumber: 3, refData: { headSha: next.headSha } }]);

          expect(reviewCalls).toEqual(expected);
          expect(await claims()).toHaveLength(expected.length);
          expect(posts).toBe(1);
          if (!reuse) return;
          const history = await claims();
          const [original] = await journal();
          expect(history[0]?.repoUrl).toBe(
            JSON.stringify(["pinned-review", provider, repository.host, "41", "500", original?.id]),
          );
          await settleEffects();
          await writer.query("update task_results set state='cancelled' where task_id=$1", [
            taskId,
          ]);
          await cycle(1);
          const [close] = await cleanup();
          if (!close) throw Error("Missing cleanup");
          expect(await runCleanup(close)).toMatchObject({ outcome: "succeeded" });
          expect(await runCleanup(close)).toMatchObject({ outcome: "succeeded" });
          expect(closes).toBe(1);
          await clearResources();
          const [remote] = await db
            .select()
            .from(projectGitRemotes)
            .where(eq(projectGitRemotes.id, b.id));
          const automation = remote?.forgeAutomation;
          if (!automation) throw Error("No automation");
          await db
            .update(projectGitRemotes)
            .set({ forgeAutomation: null })
            .where(eq(projectGitRemotes.id, b.id));
          await retire();
          expect(await claims()).toEqual(history);

          // Verified replacement on the same origin and path; even the local request number repeats.
          repositoryIds[0] = 43;
          await writer.query(
            `update account_integrations set coverage=replace(coverage::text,'"41"','"43"')::jsonb,
              access_revision=access_revision+1 where account_id=$1 and provider=$2`,
            [accountId, gh ? "github_app" : "git_pat"],
          );
          const replacement = await db.transaction((tx) =>
            insertProjectRemote(tx, { ...target, name: "origin", forgeRepoId: "43" }),
          );
          await db
            .update(projectGitRemotes)
            .set({ forgeAutomation: { ...automation, repositoryId: "43" } })
            .where(eq(projectGitRemotes.id, replacement.id));
          const { installLegacyTaskStatusPreset } = await import("../helpers/task-state-preset");
          const same = scenario === "review-reuse-same";
          const userId = same ? actorUserId : secondUser;
          const fresh = await insertTaskWithBaselineState(
            reader,
            { ...s, userId, roleId: s.coordinatorRoleId },
            { number: 2 },
          );
          await installLegacyTaskStatusPreset(db, fresh, "running");
          await db
            .update(tasks)
            .set({ runtimeId, remoteId: replacement.id, baseBranch, deliveryCode: "required" })
            .where(eq(tasks.id, fresh));
          if (agent.executionRepo?.kind !== "git") throw Error("No checkout");
          const [coordinator] = await db
            .insert(agents)
            .values({
              taskId: fresh,
              roleId: s.coordinatorRoleId,
              runtimeId,
              wireName: "coordinator",
              instanceIndex: 1,
              state: "working",
              agentConfig: agent.agentConfig,
              worktreePath: agent.worktreePath,
              branchName: "work",
              turnIncarnationId: randomUUID(),
              executionProjectId: projectId,
              executionRepo: {
                ...agent.executionRepo,
                verifiedOwner: { ...verifiedOwner, repositoryId: "43" },
              },
            })
            .returning();
          if (!coordinator) throw Error("No second coordinator");
          const landing = {
            ...source,
            taskId: fresh,
            pushRequestId: ulid(),
            coordinatorAgentId: coordinator.id,
            executionGeneration: coordinator.executionGeneration,
          };
          Object.assign(status, {
            state: "open",
            mergedAt: null,
            mergeCommitSha: null,
            id: "501",
            headSha: landing.headSha,
            sourceRepositoryId: "43",
            targetRepositoryId: "43",
          });
          await landReviewPush(landing, userId);
          const again = () =>
            continuePinnedPublication(db, { ...landing, producer: { kind: "push", effect: null } });
          const ready = await again();
          if (ready.kind !== "ready") throw Error("No replacement publication");
          expect(await again()).toEqual(ready);
          expect(posts).toBe(2);
          expect(reviewCalls).toEqual([
            ...expected,
            { number: 3, login: same ? "first" : "second" },
          ]);
          const retained = await claims();
          expect(retained).toHaveLength(2);
          expect(retained).toContainEqual(history[0]);
          expect(retained).toContainEqual(
            expect.objectContaining({
              repoUrl: JSON.stringify([
                "pinned-review",
                provider,
                repository.host,
                "43",
                "501",
                ready.operationId,
              ]),
              prNumber: 3,
            }),
          );
          return;
        }
        if (scenario.startsWith("cleanup-")) {
          const pending = publish().catch(() => null);
          await Promise.race([promotion.reached, pending]);
          const [op] = await journal();
          if (!op) throw new Error("Reservation missing");
          await writer.query("update tasks set base_branch='stable/v2' where id=$1", [taskId]);
          await cycle(1);
          const [stale] = await cleanup();
          if (!stale) throw new Error("Cleanup not armed");
          await writer.query(
            "update task_states set phase='execute',outcome=null,closure_cause=null,finished_at=null,cycle=2 where task_id=$1",
            [taskId],
          );
          await cycle(2);
          const current = (await cleanup()).find((row) => row.originCycle === 2);
          if (!current) throw new Error("Current cleanup not armed");
          await settleEffects();
          await writer.query("update task_results set state='cancelled' where task_id=$1", [
            taskId,
          ]);
          await clearResources();
          const blocked = async () => {
            expect((await removal()).join(" ")).toContain("pending PR operation");
            expect(await mature()).toMatchObject({ retryable: "provider_receipt_work_pending" });
          };
          const calls = frames;
          await blocked();
          if (scenario === "cleanup-late") {
            promotion.release();
            await pending;
            expect((await journal())[0]?.prEvidence?.request?.id).toBe("500");
            expect((await cleanup()).filter((row) => row.state === "pending")).toHaveLength(1);
            await settleEffects();
            await blocked();
          }
          await coverage(false);
          expect(await runCleanup(stale)).toMatchObject({ outcome: "succeeded" });
          const revoked = await runCleanup(current);
          expect(frames).toBe(calls);
          promotion.release();
          await pending;

          expect(revoked).toMatchObject({ outcome: "retryable" });
          await coverage(true);

          expect(await runCleanup(current)).toMatchObject({ outcome: "succeeded" });
          expect((await journal()).find((row) => row.id === op.id)?.prEvidence).toMatchObject({
            cycle: 1,
            baseBranch: "main",
            request: { id: "500" },
            cleanup: { cycle: 2, disposition: "terminal" },
          });
          expect(await runCleanup(current)).toMatchObject({ outcome: "succeeded" });

          expect(posts).toBe(1);
          expect(closes).toBe(1);
          await retire();
          return;
        }
        if (scenario.startsWith("archive-")) {
          const terminal = await import("@/server/task-state/terminal-writers");
          const { taskOrchestrationRouter } =
            await import("@/server/trpc/routers/task-orchestration");
          const { abandonActionCredentials, taskActionsContext } =
            await import("../helpers/action-envelope");
          const caller = taskOrchestrationRouter.createCaller(
            taskActionsContext(db, actorUserId, accountId),
          );
          const cmd = { projectId, id: taskId, ...(await abandonActionCredentials(db, taskId)) };
          const pending = publish().catch(() => null);
          await Promise.race([promotion.reached, pending]);
          if (scenario === "archive-wins") {
            try {
              expect(await caller.updateStatus(cmd)).toMatchObject({ outcome: "abandoned" });
            } finally {
              promotion.release();
              await pending;
            }
            expect(posts).toBe(0);
            return;
          }
          const real = terminal.runGuardedTerminalCommand;
          const guarded = vi
            .spyOn(terminal, "runGuardedTerminalCommand")
            .mockImplementationOnce(async (...args) => {
              promotion.release();
              await pending;
              return real(...args);
            });
          try {
            await expect(caller.updateStatus(cmd)).rejects.toMatchObject({ code: "CONFLICT" });
          } finally {
            promotion.release();
            guarded.mockRestore();
          }
          expect(posts).toBe(1);
          available = false;
          await expect(caller.updateStatus(cmd)).rejects.toMatchObject({
            code: "PRECONDITION_FAILED",
          });
          available = true;
          merged();
          expect(await caller.updateStatus(cmd)).toMatchObject({ outcome: "success" });
          expect(await caller.updateStatus(cmd)).toMatchObject({ outcome: "success" });
          expect(posts).toBe(1);
          return;
        }
        if (
          journey ||
          retryAccess ||
          rollover ||
          ancestry ||
          scenario.startsWith("linked-") ||
          scenario.startsWith("reached-")
        ) {
          const reached = scenario.startsWith("reached-") ? await installReachedOwner() : null;
          if (reached) {
            await writer.query("update tasks set kind='goal',progress_pct=100 where id=$1", [
              taskId,
            ]);
            await writer.query("update task_states set phase='assess' where task_id=$1", [taskId]);
          }
          // Deny an ordinary publisher's CREATE on the same B credential.
          // Recheck the denial after link-only publication, without a second send.
          const deniedCreate = vi.fn(() => Promise.reject(new Error("Unexpected CREATE")));
          const ordinary = linkedBlock ? await preparePinnedFence(db, input) : null;
          const createOnB = async () => {
            if (!ordinary) throw new Error("Missing ordinary publisher");
            const { pinnedAction } = await import("@/server/engine/results/pinned-request");
            return pinnedAction(db, ordinary, {}, "createPullRequest", deniedCreate);
          };
          const deny = async () => {
            if (!ordinary) throw new Error("Missing ordinary publisher");
            const { GitProviderError } = await import("@/server/git/errors");
            expect(ordinary.anchor.kind).toBe("pat");
            deniedCreate.mockRejectedValueOnce(
              new GitProviderError("CREATE denied", 403, "forbidden"),
            );
            await expect(createOnB()).rejects.toThrow("CREATE denied");
            await expect(createOnB()).rejects.toThrow("External failure cause is blocked");
          };
          if (ordinary && gh) await deny();
          if (scenario.startsWith("linked-"))
            await linkTriggerRequest(db, {
              projectId,
              taskId,
              remoteId: b.id,
              repoUrl,
              number: 3,
              url: status.webUrl,
              branch: "work",
              sha: source.headSha,
            });
          const { insertGitPushRequest } = await import("@/server/engine/git-push-requests");
          const { armResultPublicationRequested } =
            await import("@/server/engine/results/publication-request");
          const { readLifecycleOwnerIds } = await import("@/server/engine/task-owner-state");
          const { handleResultPublishEffect } = await import("@/server/engine/results/publication");
          const { loadCurrentPushId } = await import("@/server/task-state/effects/current-push");
          await db.delete(taskEffects).where(eq(taskEffects.id, resultRef.id));
          const [landing] = await db
            .delete(gitPushRequests)
            .where(eq(gitPushRequests.id, source.pushRequestId))
            .returning();
          const { taskOrchestrationRouter } =
            await import("@/server/trpc/routers/task-orchestration");
          const { abandonActionCredentials, taskActionsContext } =
            await import("../helpers/action-envelope");
          const caller = taskOrchestrationRouter.createCaller(
            taskActionsContext(db, actorUserId, accountId),
          );

          await db.insert(artifacts).values({
            ...(await allocateProjectArtifactSerial(db, taskId)),
            id: ulid(),
            taskId,
            agentId: coord,
            title: "work",
            type: "commit",
            refData: { branch: "work", sha: source.headSha },
          });
          await db
            .update(resultAttempts)
            .set({ validationStanding: "unavailable" })
            .where(eq(resultAttempts.id, attemptId));
          const recordSubmission = async (item: { resultId: string; attemptId: string }) => {
            const projector = await import("@/server/lifecycle/projector");
            const submitted = await db.transaction((tx) =>
              projector.appendAndProjectTaskLifecycle(tx, {
                taskId,
                previousLifecycleEventId: projector.LOCKED_TASK_LIFECYCLE_HEAD,
                dedupeKey: "result-submit:1:" + item.attemptId,
                source: "agent",
                payload: { type: "ResultSubmitted", cycle: 1, ...item },
                lockOwners: (ownerTx) => readLifecycleOwnerIds(ownerTx, taskId, 1),
              }),
            );
            expect(submitted.applied).toBe(true);
            return submitted.event.id;
          };
          const initialOwner = rollover
            ? await recordSubmission({ resultId, attemptId })
            : lifecycleEventId;
          const arm = (item = { resultId, attemptId }, previousLifecycleEventId = initialOwner) =>
            db.transaction(async (tx) =>
              armResultPublicationRequested(tx, {
                taskId,
                ...item,
                cycle: 1,
                previousLifecycleEventId,
                ownerSnapshot: await readLifecycleOwnerIds(tx, taskId, 1),
              }),
            );
          if (scenario === "journey-auto") {
            const { validations, resultValidationLinks } = await import("@/server/db/schema");
            const { settleRoundIfTerminal } = await import("@/server/engine/validation-rounds");
            const validationId = ulid(),
              roundId = ulid();
            await db
              .update(resultAttempts)
              .set({ validationRequired: true, validationStanding: "running" })
              .where(eq(resultAttempts.id, attemptId));
            await db.insert(validationRounds).values({
              id: roundId,
              taskId,
              projectId,
              targetKind: "result",
              resultId,
              attemptId,
            });
            await db.insert(validations).values({
              id: validationId,
              taskId,
              projectId,
              kind: "result",
              roundId,
              number: 1,
              attemptId,
              commitSha: source.headSha,
            });
            await db.insert(resultValidationLinks).values({
              id: ulid(),
              taskId,
              projectId,
              validationTaskId: taskId,
              validationId,
              resultId,
              attemptId,
            });
            expect(await arm()).toBe(false);
            expect(
              await settleRoundIfTerminal(db, {
                validationId,
                status: "completed",
                summary: "PASS. No findings.",
              }),
            ).toMatchObject({ settled: true });
            expect(await arm()).toBe(false);
          } else {
            await db
              .update(resultAttempts)
              .set({ validationStanding: "failed" })
              .where(eq(resultAttempts.id, attemptId));
            expect(await arm()).toBe(false);
            await db
              .update(resultAttempts)
              .set({ validationStanding: "unavailable" })
              .where(eq(resultAttempts.id, attemptId));
            expect(await arm()).toBe(true);
          }
          if (ordinary && !gh) await deny();
          const claim = async () => {
            if (linkedBlock || retryAccess) {
              const { claimEffects } = await import("@/server/task-state/effects/claim");
              const [leased] = await claimEffects(db, { kinds: ["result_publish"], limit: 1 });
              if (!leased?.leaseToken) throw new Error("Result publication did not claim");
              return leased;
            }
            const [owner] = await db
              .update(taskEffects)
              .set({ ...lease, leaseToken: randomUUID() })
              .where(
                and(eq(taskEffects.taskId, taskId), eq(taskEffects.effectKind, "result_publish")),
              )
              .returning();
            if (!owner?.leaseToken) throw new Error("Missing publication lease");
            return owner;
          };
          let owner = await claim();
          const pushId = reached
            ? await loadCurrentPushId(db, reached, "goal_reached_publish")
            : await loadCurrentPushId(db, owner.id, "result_publish");
          const [project] = await db.select().from(projects).where(eq(projects.id, projectId));
          if (!project) throw new Error("Missing project");
          if (journey) {
            const { settleGitPush, handleGitPushEffect } =
              await import("@/server/engine/git-push-requests");
            const origin = ssh ? "ssh" : scenario === "journey-auto" ? "auto" : "manual";
            const id = source.pushRequestId;
            expect(
              await db.transaction((tx) =>
                insertGitPushRequest(tx, {
                  taskId,
                  project,
                  coordinator: { id: coord, branchName: "work" },
                  runtimeId,
                  pushId: id,
                  ownerEffectId: effect.id,
                  origin,
                  actorUserId: origin === "manual" ? actorUserId : null,
                }),
              ),
            ).toBe("inserted");
            const credential = ssh
              ? {
                  kind: "ssh" as const,
                  privateKey: (
                    await sealTestSecret(db, accountId, "synthetic-ssh-key", sshKeyBinding(repoUrl))
                  ).envelope,
                }
              : { kind: "token" as const };
            const dispatched = await withProviderEffectDispatch(db, effect, () =>
              driveGitPush(db, id, { credential, leaseToken: effect.leaseToken, nonWaiting: true }),
            );
            expect(dispatched).toMatchObject({
              state: "running",
              defaultBranch: baseBranch,
              sendAttempts: 1,
            });
            expect(starts).toEqual([id]);
            expect(
              await settleGitPush(db, {
                pushId: id,
                runtimeId,
                authenticatedReport: { branch: "work" },
                outcome: { state: "succeeded", headSha: source.headSha },
              }),
            ).toMatchObject({ settled: true });
            const [consumer] = await db
              .select()
              .from(taskEffects)
              .where(eq(taskEffects.id, effect.id));
            if (!consumer) throw Error("Missing push effect");
            const consume = () =>
              withProviderEffectDispatch(db, effect, () => handleGitPushEffect(db, consumer));
            expect(await consume()).toMatchObject({ outcome: "retryable" });
            expect(posts).toBe(1);
            await db
              .update(projectGitRemotes)
              .set({ defaultBranch: "changed-on-retry" })
              .where(eq(projectGitRemotes.id, b.id));
            expect(await consume()).toMatchObject({ outcome: "succeeded" });
            expect(await journal()).toHaveLength(1);
            await expectOneArtifact();
            await db
              .update(taskEffects)
              .set({ state: "succeeded", leaseToken: null, leaseExpiresAt: null })
              .where(eq(taskEffects.id, effect.id));
          }
          const run = (o: typeof owner) =>
            withProviderEffectDispatch(db, { id: o.id, leaseToken: o.leaseToken ?? "" }, () =>
              handleResultPublishEffect(db, o),
            );
          if (journey) {
            const { settleGitPush } = await import("@/server/engine/git-push-requests");
            expect(await run(owner)).toMatchObject({ outcome: "retry_scheduled" });
            expect(starts).toEqual([source.pushRequestId, pushId]);
            expect(
              await settleGitPush(db, {
                pushId,
                runtimeId,
                authenticatedReport: { branch: "work" },
                outcome: { state: "succeeded", headSha: source.headSha },
              }),
            ).toMatchObject({ settled: true });
            const stale = owner;
            owner = await claim();
            expect(await run(stale)).toMatchObject({ outcome: "lost_lease" });
          } else if (portRetry) {
            // Retained HTTP pins can resume publication from a landed checkout,
            // not reserve a fresh HTTP transport.
            if (!landing || !agent.worktreePath || !agent.turnIncarnationId)
              throw new Error("Missing retained checkout");
            await db.insert(gitPushRequests).values({
              ...landing,
              id: pushId,
              origin: "publication",
              ownerEffectId: owner.id,
              completedAt: new Date(),
              credentialFence: {
                actorId: actorUserId,
                sourceSha: source.headSha,
                checkout: {
                  expectedExecutionGeneration: agent.executionGeneration,
                  expectedSpawnIncarnationId: agent.turnIncarnationId,
                  worktreePath: agent.worktreePath,
                  verifiedOwner,
                },
              },
            });
          } else {
            expect(
              await db.transaction((tx) =>
                insertGitPushRequest(tx, {
                  taskId,
                  project,
                  coordinator: { id: coord, branchName: "work" },
                  runtimeId,
                  pushId,
                  ownerEffectId: reached ?? owner.id,
                  sourceSha: source.headSha,
                  origin: reached ? "goal" : "publication",
                }),
              ),
            ).toBe("inserted");
            if (reviews) await settleLanding(pushId, source.headSha);
            else
              await db
                .update(gitPushRequests)
                .set({
                  state: "succeeded",
                  headSha: source.headSha,
                  sendAttempts: 1,
                  completedAt: new Date(),
                })
                .where(eq(gitPushRequests.id, pushId));
          }
          const designations = () =>
            db
              .select()
              .from(resultAttemptPublications)
              .where(eq(resultAttemptPublications.taskId, taskId));
          if (reached) {
            const reachedRef = { id: reached, leaseToken: randomUUID() };
            const [reachedEffect] = await db
              .update(taskEffects)
              .set({ ...lease, leaseToken: reachedRef.leaseToken })
              .where(eq(taskEffects.id, reached))
              .returning();
            if (!reachedEffect) throw Error("No reached owner");
            const ambiguous = scenario === "reached-possible";
            const published = scenario === "reached-blocked" || ambiguous;

            if (published) {
              const { runGoalPush } = await import("@/server/engine/git-push-requests");
              const resume = () =>
                withProviderEffectDispatch(db, reachedRef, () =>
                  runGoalPush(db, reachedEffect, taskId),
                );
              if (scenario === "reached-blocked") {
                status.targetBranch = "retargeted";
                expect(await resume()).toMatchObject({
                  outcome: "retryable",
                  chatFailure: { stage: "push_pr", pushId },
                });
                expect(posts).toBe(1);
                expect(
                  await writer.query(
                    "select state,send_attempts from git_push_requests where id=$1",
                    [pushId],
                  ),
                ).toEqual([{ state: "succeeded", send_attempts: 1 }]);
                status.targetBranch = baseBranch;
              }
              expect(await resume()).toMatchObject({
                outcome: ambiguous ? "retryable" : "succeeded",
              });
              if (scenario === "reached-blocked") {
                expect(await resume()).toMatchObject({ outcome: "succeeded" });
                expect(starts).toEqual([]);
              }
            }
            await db
              .update(taskEffects)
              .set({ state: "succeeded", leaseToken: null, leaseExpiresAt: null })
              .where(eq(taskEffects.id, reached));
            const earlier = await journal();
            await run(owner);
            expect(await designations()).toHaveLength(published ? 1 : 0);
            expect(
              await db.select().from(gitPushRequests).where(eq(gitPushRequests.taskId, taskId)),
            ).toMatchObject([{ id: pushId, origin: "goal" }]);
            expect(posts).toBe(published ? 1 : 0);
            if (!published) {
              await run(await claim());
              expect(await journal()).toEqual(earlier);
              expect(posts).toBe(0);
            } else await expectOneArtifact();
            return;
          }
          const archive = async () => {
            const cmd = { projectId, id: taskId, ...(await abandonActionCredentials(db, taskId)) };
            merged();
            if (ancestry) status.headSha = "c".repeat(40);
            const closed = await caller.updateStatus(cmd);
            expect(closed).toMatchObject({ outcome: "success" });
            expect(await caller.updateStatus(cmd)).toEqual(closed);
            if (ancestry) {
              const { runEffectSweep } = await import("@/server/task-state/effects/dispatcher");
              const sweep = async (
                kind: "repository_lineage_probe" | "provider_merge_reconcile",
              ) => {
                const pending = await db
                  .select()
                  .from(taskEffects)
                  .where(
                    and(
                      eq(taskEffects.taskId, taskId),
                      eq(taskEffects.effectKind, kind),
                      eq(taskEffects.state, "pending"),
                    ),
                  );
                expect(pending).toHaveLength(1);
                const now =
                  kind === "repository_lineage_probe" ? undefined : new Date(Date.now() + 360000);
                const counts = await runEffectSweep(db, {
                  effectIds: pending.map((row) => row.id),
                  now,
                  limit: 1,
                  ...(kind === "repository_lineage_probe" ? { runtimeId } : {}),
                  kinds: [kind],
                });
                const state = await writer.query(
                  "select state,last_error,result from task_effects where effect_kind=$1",
                  [kind],
                );
                expect(counts).toMatchObject({ claimed: 1, lostLease: 0 });
                if (kind === "repository_lineage_probe")
                  expect(state).toContainEqual(expect.objectContaining({ state: "succeeded" }));
              };
              for (let i = 0; i < (scenario === "negative" ? 2 : 1); i++) {
                await sweep("repository_lineage_probe");
                await sweep("provider_merge_reconcile");
              }
              expect(inspections).toEqual(
                scenario === "negative" ? [source.headSha, "b".repeat(40)] : [source.headSha],
              );
              const replay = await caller.updateStatus(cmd);
              expect(replay).toMatchObject({ outcome: "success", id: closed.id });
              expect(await caller.updateStatus(cmd)).toEqual(replay);
            }
            const receipts = await writer.query(
              "select resolution from provider_event_receipts where task_id=$1",
              [taskId],
            );
            if (scenario === "negative") {
              expect(receipts).toEqual([{ resolution: "unmatched" }]);
              expect(await designations()).toHaveLength(1);
              return;
            }
            expect(receipts).toEqual([{ resolution: "matched" }]);
            expect(
              await writer.query(
                "select attempt_id from result_reviews where decision='provider_merge'",
              ),
            ).toEqual([{ attempt_id: attemptId }]);
          };
          const prior = randomUUID();
          if (ancestry) {
            const itemId = randomUUID(),
              head = "b".repeat(40);
            await db.insert(resultAttempts).values({
              ...resultOwner,
              id: prior,
              resultId,
              attemptNumber: 1,
              coordinatorAgentId: coord,
              commandId: randomUUID(),
              summary: "prior",
              requestHash: "b".repeat(64),
              validationRequired: false,
              state: "changes_requested",
            });
            await db.insert(resultItems).values({
              projectId,
              attemptId: prior,
              id: itemId,
              position: 0,
              registeredType: "repository_snapshot",
              role: "primary",
              title: "prior",
              displayMetadata: {},
              snapshotSourceTaskId: taskId,
              snapshotBranch: "work",
              snapshotHeadSha: head,
              snapshotProvider: provider,
            });
            await db.insert(resultAttemptPublications).values({
              id: ulid(),
              projectId,
              taskId,
              resultId,
              attemptId: prior,
              primaryItemId: itemId,
              provider,
              providerPullRequestId: "500",
              providerPullRequestNumber: 3,
              providerPullRequestUrl: status.webUrl,
              baseBranch: "main",
              headBranch: "work",
              submittedHeadSha: head,
              publicationCommandId: randomUUID(),
            });
          }

          if (ancestry) {
            await run(owner);
            expect(posts).toBe(1);
            expect((await journal())[0]?.prEvidence?.request).toBeUndefined();

            await db
              .update(taskEffects)
              .set({
                state: "dead",
                leaseToken: null,
                leaseExpiresAt: null,
                resultPublishStage: "pr_lookup",
              })
              .where(eq(taskEffects.id, owner.id));
            expect(await designations()).toHaveLength(1);
            await archive();
            if (scenario !== "negative")
              expect((await designations()).filter((d) => d.attemptId === attemptId)).toMatchObject(
                [{ attemptId, providerPullRequestId: "500" }],
              );
            expect(await journal()).toMatchObject([{ prEvidence: { request: { id: "500" } } }]);
            expect(posts).toBe(1);
            return;
          }
          if (journey) {
            expect(await run(owner)).toMatchObject({ outcome: "settled" });
            expect(await arm()).toBe(false);
            expect(await designations()).toMatchObject([
              { attemptId, baseBranch, providerPullRequestId: "500" },
            ]);
            await expectOneArtifact();
            await restartProducer(source.headSha, true);
            await archive();
            expect(starts).toEqual([source.pushRequestId, pushId]);
            expect(posts).toBe(1);
            return;
          }
          if (retryAccess) {
            const { retryResultPublication, loadResultPublicationView } =
              await import("@/server/engine/results/publication");
            const request = { taskId, projectId, attemptId, resultId };
            const publisher = async () =>
              (
                await requireRemoteSelection(
                  db,
                  { projectId, accountId, remoteId: b.id },
                  "publication",
                )
              ).anchor;
            const initial = await publisher();
            expect(initial.kind).toBe(port ? "gitlab_bot" : "pat");
            expect(initial.repoUrl).toBe(transport);
            if (portRetry)
              expect(transport).toBe(
                port ? "https://gitlab.example:80/team/subgroup/app" : GITLAB_REPO,
              );
            await run(owner);
            expect(posts).toBe(1);
            expect(await designations()).toHaveLength(0);
            const cause = () =>
              writer.query(
                "select c.integration_id,c.scope_key,c.blocked_at is not null as blocked, w.work_id from external_failure_causes c left join external_failure_blocked_work w on c.id=w.cause_id where c.work_kind='forge_publish:getPullRequest'",
              );
            expect(await cause()).toMatchObject([
              {
                integration_id: initial.integrationId,
                scope_key: JSON.stringify(["pinned-pr", projectId, b.id, transport, "41"]),
                blocked: true,
                work_id: owner.id,
              },
            ]);
            expect(await retryResultPublication(db, request)).toMatchObject({
              status: "blocked",
              publication: { state: "failed", retryable: false },
            });
            if (portRetry) {
              await coverage(false);
              await coverage(true);
              expect((await publisher()).accessRevision).not.toBe(initial.accessRevision);
            } else {
              if (gh) await app("99");
              else await seedRecoveryGroupBot("gitlab.example");
              expect((await publisher()).kind).toBe(gh ? "github_app" : "gitlab_bot");
              expect(
                await writer.query(
                  "select lifecycle_revision,access_revision from account_integrations where id=$1 and disabled_at is null",
                  [initial.integrationId],
                ),
              ).toEqual([
                {
                  lifecycle_revision: initial.lifecycleRevision,
                  access_revision: initial.accessRevision,
                },
              ]);
            }
            expect(await cause()).toMatchObject([
              {
                integration_id: initial.integrationId,
                scope_key: JSON.stringify(["pinned-pr", projectId, b.id, transport, "41"]),
                blocked: true,
                work_id: owner.id,
              },
            ]);
            expect(await loadResultPublicationView(db, request)).toMatchObject({
              state: "failed",
              retryable: true,
            });
            refusePublisher = false;
            expect(await retryResultPublication(db, request)).toMatchObject({
              status: "queued",
              replayed: false,
            });
            expect(await retryResultPublication(db, request)).toMatchObject({
              status: "queued",
              replayed: true,
            });
            expect(await run(await claim())).toMatchObject({ outcome: "settled" });
            expect(await designations()).toHaveLength(1);
            expect(await arm()).toBe(false);
            expect(posts).toBe(1);
            expect(starts).toEqual([]);
            await expectOneArtifact();
            return;
          }
          if (rollover) {
            expect(await run(owner)).toMatchObject({ outcome: "settled" });
            await writer.query(
              "update task_states set phase='assess',assess_mode='deliverable' where task_id=$1",
              [taskId],
            );
            await writer.query(
              'update tasks set execution_policy=execution_policy || \'{"retention":"conversation","resultRequirement":"optional"}\'::jsonb,result_requirement=\'optional\' where id=$1',
              [taskId],
            );
            const { acceptAndMergeResult } = await import("@/server/engine/results/member-merge");
            const cmd = { projectId, taskId, resultId, attemptId, actorUserId, commandId: ulid() };
            const { collectCommitEffects } =
              await import("@/server/task-state/effects/deferred-dispatch");
            const submit = async (command = cmd) => {
              const done = await collectCommitEffects("root", () =>
                acceptAndMergeResult(db, command),
              );
              if (!done.ok) return done.rethrow();
              for (const work of done.effects.work) await work.run(db);
              return done.value;
            };
            await submit();
            expect(
              await writer.query(
                "select state,last_error from task_effects where effect_kind='result_member_merge'",
              ),
            ).toMatchObject([{ state: "succeeded" }]);
            expect(merges).toBe(1);
            await submit();
            expect(merges).toBe(1);
            expect(
              await writer.query("select phase from task_states where task_id=$1", [taskId]),
            ).toEqual([{ phase: "execute" }]);
            expect(
              await writer.query(
                "select resolution from provider_event_receipts where task_id=$1",
                [taskId],
              ),
            ).toEqual([{ resolution: "matched" }]);

            const { claimEffects } = await import("@/server/task-state/effects/claim");
            const { handleConversationBranchRollover } =
              await import("@/server/engine/results/conversation-branch-rollover");
            const { conversationBranchRolloverPayloadSchema } =
              await import("@/server/engine/results/conversation-branch-rollover-contract");
            const { handleRuntimeWakeEffect } =
              await import("@/server/task-state/effects/runtime-spawn");
            const { appendAndProjectAgentLifecycle } = await import("@/server/lifecycle/projector");
            let claimedParent;
            if (scalar) {
              const { consumeRemoteHookChanges } = await import("@/server/git/remote-hook-jobs");
              const { ROLLOVER_REPOSITORY_ERROR } =
                await import("@/server/engine/results/conversation-branch-rollover-query");
              const { createFakeGithubApp, stubFakeGithubAppEnv } =
                await import("../helpers/fake-github-app");
              const { syncInstallation } =
                await import("@/server/git/github-app/installation-sync");
              const github = createFakeGithubApp();
              if (gh) stubFakeGithubAppEnv(vi.stubEnv);
              const grant = async (present: boolean) => {
                if (gh) {
                  github.install(99, {
                    login: "team",
                    type: "Organization",
                    selection: "selected",
                    repos: present
                      ? [{ id: 41, fullName: "team/app" }]
                      : [{ id: 123, fullName: "team/unrelated" }],
                  });
                  github.setIntercept(({ path }) =>
                    path === "/app/installations/99"
                      ? Response.json({
                          id: 99,
                          account: { login: "team", type: "Organization" },
                          target_type: "Organization",
                          repository_selection: "selected",
                          suspended_at: null,
                          permissions: {
                            metadata: "read",
                            contents: "write",
                            workflows: "write",
                            pull_requests: "write",
                          },
                        })
                      : undefined,
                  );
                  expect(
                    await syncInstallation(writer.db, {
                      installationId: 99,
                      trigger: "lifecycle",
                      github: github.deps,
                    }),
                  ).toMatchObject({ kind: "synced", changed: true });
                  if (present) {
                    const result = await snapshot("99");
                    expect(result.row).toMatchObject({
                      coverage: [{ repoId: "41" }],
                      config: { capabilities: { permissions: { contents: "write" } } },
                    });
                  }
                } else {
                  if (!rolloverPat) throw Error("Missing rollover PAT");
                  const row = await integrationRow(rolloverPat.integrationId);
                  if (!row) throw Error("Missing access owner");
                  await setGitPatAccess(writer.db, {
                    ...rolloverPat,
                    accessRevision: row.accessRevision,
                    lifecycleRevision: row.lifecycleRevision,
                    access: {
                      mode: "selected_projects",
                      projectIds: present ? [projectId] : [],
                    },
                  });
                }
              };
              // Conversion may recover task selection while preserving the frozen owner.
              const [saved] = await db
                .select()
                .from(taskEffects)
                .where(
                  and(
                    eq(taskEffects.taskId, taskId),
                    eq(taskEffects.effectKind, "conversation_branch_rollover"),
                  ),
                );
              const [unbound] = await db
                .update(taskEffects)
                .set({ payload: sql`payload-'pinned'` })
                .where(
                  and(
                    eq(taskEffects.taskId, taskId),
                    eq(taskEffects.effectKind, "conversation_branch_rollover"),
                  ),
                )
                .returning();
              if (!saved || !unbound) throw Error("Missing acceptance");
              await db.update(tasks).set({ remoteId: null }).where(eq(tasks.id, taskId));
              const migrate = () =>
                db.transaction((tx) =>
                  convertPins(
                    tx,
                    accountId,
                    projectId,
                    validateRoot(target, target.defaultBranch, projectId),
                  ),
                );
              // A dangling push lease is conflicting evidence; restore the matching request before conversion.
              await migrate();
              expect(
                await writer.query("select remote_id from tasks where id=$1", [taskId]),
              ).toEqual([{ remote_id: null }]);
              if (!landing) throw Error("Missing rollover push evidence");
              await db.insert(gitPushRequests).values(landing);
              await migrate();
              expect(
                await writer.query("select remote_id,base_branch from tasks where id=$1", [taskId]),
              ).toEqual([{ remote_id: b.id, base_branch: baseBranch }]);
              const read = async () =>
                (await writer.db.select().from(taskEffects).where(eq(taskEffects.id, saved.id)))[0];
              expect((await read())?.payload).toEqual(unbound.payload);
              // Only the exact original acceptance may resume on access recovery.
              await db
                .update(taskEffects)
                .set({ payload: saved.payload })
                .where(eq(taskEffects.id, saved.id));
              const claim = () => claimEffects(db, { effectIds: [saved.id], limit: 1 });
              await consumeRemoteHookChanges(writer.db, 100);
              if (!gh) {
                expect(
                  await writer.db.transaction((tx) =>
                    recordRepositoryObservationsInTransaction(tx, accountId, [
                      { gitProvider: provider, repoUrl: transport, repoId: "404" },
                    ]),
                  ),
                ).toBe(1);
              } else await grant(false);
              await consumeRemoteHookChanges(writer.db, 100);
              const [blocked] = await claim();
              if (!blocked) throw Error("Missing original effect");
              expect(await handleConversationBranchRollover(db, blocked)).toMatchObject({
                outcome: "settled",
              });
              expect(await read()).toMatchObject({
                state: "dead",
                payload: saved.payload,
                lastError: ROLLOVER_REPOSITORY_ERROR,
                retryGaveUpAt: null,
              });
              await writer.query(
                "update project_git_remotes set default_branch='changed' where id=$1",
                [b.id],
              );
              expect(await claim()).toEqual([]);
              if (!gh) await grant(false);
              await grant(true);
              await consumeRemoteHookChanges(holder.db, 100);
              if (!gh) {
                expect(await read()).toMatchObject({ state: "dead", payload: saved.payload });
                expect(await claim()).toEqual([]);
                const input = await reviewed({ accountId, projectId, remoteId: b.id });
                await expect(remoteApi().reverify(input)).resolves.toEqual(verified);
              }
              expect(await read()).toMatchObject({
                state: "pending",
                payload: saved.payload,
                lastError: null,
              });
              expect(await consumeRemoteHookChanges(writer.db, 100)).toBe(0);
              // The CI fence defers this account's change until the park commits.
              if (!gh) {
                await grant(false);
                await consumeRemoteHookChanges(writer.db, 100);
                const [current] = await claim();
                if (!current) throw Error("Missing rollover");
                const lease = await import("@/server/task-state/effects/lease");
                const original = lease.killEffect;
                const entered = Promise.withResolvers<null>();
                const release = Promise.withResolvers<null>();
                using interception = vi
                  .spyOn(lease, "killEffect")
                  .mockImplementationOnce(async (...args) => {
                    entered.resolve(null);
                    await release.promise;
                    return original(...args);
                  });
                const park = handleConversationBranchRollover(db, current);
                await Promise.race([
                  entered.promise,
                  park.then(() => {
                    throw Error("Rollover did not park");
                  }),
                ]);
                try {
                  await grant(true);
                  expect(await consumeRemoteHookChanges(holder.db, 100)).toBe(0);
                } finally {
                  release.resolve(null);
                  await park;
                }
                expect(await read()).toMatchObject({
                  state: "dead",
                  lastError: ROLLOVER_REPOSITORY_ERROR,
                });
                expect(await consumeRemoteHookChanges(holder.db, 100)).toBeGreaterThan(0);
                expect(interception).toHaveBeenCalledOnce();
                expect(await read()).toMatchObject({
                  state: "pending",
                  payload: saved.payload,
                  lastError: null,
                });
              }
              // A concurrent claim wins before the deferred change retries its task lock.
              await grant(false);
              await grant(true);
              await holder.query("begin");
              try {
                await holder.query("select id from tasks where id=$1 for no key update", [taskId]);
                expect(await consumeRemoteHookChanges(writer.db, 100)).toBe(0);
                const [raced] = await claim();
                if (!raced) throw Error("Missing concurrent claim");
                expect(raced.payload).toEqual(saved.payload);
                await holder.query("commit");
                expect(await consumeRemoteHookChanges(writer.db, 100)).toBeGreaterThan(0);
                expect(await read()).toMatchObject({
                  state: "leased",
                  leaseToken: raced.leaseToken,
                });
                expect(await claim()).toEqual([]);
                claimedParent = raced;
              } finally {
                await holder.query("rollback");
              }
            }
            const parent =
              claimedParent ??
              (await claimEffects(db, { kinds: ["conversation_branch_rollover"], limit: 1 }))[0];
            if (!parent) throw new Error("Missing rollover");
            const payload = conversationBranchRolloverPayloadSchema.parse(parent.payload);
            expect(payload).toMatchObject({
              attemptId,
              repoUrl,
              gitProvider: provider,
              baseBranch,
              pinned: { remoteId: b.id, verifiedOwner },
            });
            expect(payload.participants).toHaveLength(1);
            const [participant] = payload.participants;
            if (!participant?.incarnation) throw new Error("Missing rollover writer");
            const branch = participant.branch;
            expect(branch).not.toBe("work");
            const step = () => handleConversationBranchRollover(db, parent);
            await db
              .update(projectGitRemotes)
              .set({ defaultBranch: "changed-after-merge" })
              .where(eq(projectGitRemotes.id, b.id));
            const coordinator = async () => {
              const [row] = await db.select().from(agents).where(eq(agents.id, coord));
              if (!row) throw new Error("Missing writer");
              return row;
            };
            expect(await step()).toMatchObject({ outcome: "waiting" });
            const stopped = await coordinator();
            const incarnation = participant.incarnation;
            await db.transaction((tx) =>
              appendAndProjectAgentLifecycle(tx, {
                taskId,
                agentId: coord,
                previousLifecycleEventId: stopped.lastLifecycleEventId,
                dedupeKey: "exit:" + parent.id,
                source: "runtime",
                payload: {
                  type: "AgentLifecycleExited",
                  agentId: coord,
                  runtimeId,
                  executionGeneration: participant.generation,
                  spawnIncarnationId: incarnation,
                  exitCode: 0,
                  signal: null,
                  reason: "stopped",
                },
              }),
            );
            expect(await step()).toMatchObject({ outcome: "waiting" });
            const [wake] = await claimEffects(db, {
              kinds: ["runtime_wake"],
              effectIds: [participant.wakeEffectId],
              limit: 1,
            });
            if (!wake) throw new Error("Missing replacement");
            vi.mocked(sendRuntimeCommand).mockImplementationOnce(acceptRuntimeCommand);
            expect(await handleRuntimeWakeEffect(db, wake)).toMatchObject({
              outcome: "ambiguous",
            });
            const spawns = vi
              .mocked(sendRuntimeCommand)
              .mock.calls.filter(([, c]) => c.type === "SpawnAgent");
            expect(spawns.map(([, c]) => c)).toMatchObject([
              {
                gitConfig: {
                  repoUrl: transport,
                  verifiedOwner,
                  worktree: {
                    type: "Branch",
                    branch,
                    parentBranch: baseBranch,
                    localStartPoint: false,
                    preserveExistingBranch: false,
                  },
                },
              },
            ]);
            const replacement = await coordinator();
            expect(replacement).toMatchObject({
              branchName: branch,
              executionGeneration: participant.generation + 1,
              turnIncarnationId: participant.nextIncarnation,
              executionRepo: { repoUrl, verifiedOwner },
            });
            await db.transaction((tx) =>
              appendAndProjectAgentLifecycle(tx, {
                taskId,
                agentId: coord,
                previousLifecycleEventId: replacement.lastLifecycleEventId,
                dedupeKey: "spawn:" + wake.id,
                source: "runtime",
                payload: {
                  type: "AgentLifecycleSpawned",
                  agentId: coord,
                  runtimeId,
                  executionGeneration: participant.generation + 1,
                  spawnIncarnationId: participant.nextIncarnation,
                  pid: 4242,
                  turnEpoch: 0,
                },
              }),
            );
            expect(await handleRuntimeWakeEffect(db, wake)).toMatchObject({
              outcome: "already_settled",
            });
            expect(await step()).toMatchObject({ outcome: "settled" });
            expect(await step()).toMatchObject({ outcome: "lost_lease" });
            expect((await coordinator()).branchName).toBe(branch);
            await db
              .update(agents)
              .set({ worktreePath: "/work/second" })
              .where(eq(agents.id, coord));
            const next = { resultId: randomUUID(), attemptId: randomUUID() },
              head = "c".repeat(40);
            const second = { ...cmd, ...next, commandId: ulid() };
            const mergedX = { ...status };
            Object.assign(status, {
              headBranch: branch,
              headSha: head,
              state: "open",
              number: 4,
              id: "501",
              webUrl: transport + (gh ? "/pull/4" : "/-/merge_requests/4"),
              mergedAt: null,
              mergeCommitSha: null,
            });
            await db.insert(taskResults).values({ ...resultOwner, id: next.resultId, number: 2 });
            await db.insert(resultAttempts).values({
              ...resultOwner,
              id: next.attemptId,
              resultId: next.resultId,
              attemptNumber: 1,
              coordinatorAgentId: coord,
              commandId: randomUUID(),
              summary: "next",
              requestHash: "c".repeat(64),
              validationRequired: false,
              validationStanding: "unavailable",
            });
            await db
              .update(taskResults)
              .set({ currentAttemptId: next.attemptId })
              .where(eq(taskResults.id, next.resultId));
            await db.insert(resultItems).values({
              projectId,
              attemptId: next.attemptId,
              id: randomUUID(),
              position: 0,
              registeredType: "repository_snapshot",
              role: "primary",
              title: "next",
              displayMetadata: {},
              snapshotSourceTaskId: taskId,
              snapshotBranch: branch,
              snapshotHeadSha: head,
              snapshotProvider: provider,
            });
            await db.insert(artifacts).values({
              ...(await allocateProjectArtifactSerial(db, taskId)),
              id: ulid(),
              taskId,
              agentId: coord,
              title: "next",
              type: "commit",
              refData: { branch, sha: head },
            });
            expect(await arm(next, await recordSubmission(next))).toBe(true);
            const [published] = await claimEffects(db, { kinds: ["result_publish"], limit: 1 });
            if (!published) throw new Error("Second Result pending");
            const secondPush = await loadCurrentPushId(db, published.id, "result_publish");
            expect(
              await db.transaction((tx) =>
                insertGitPushRequest(tx, {
                  taskId,
                  project,
                  coordinator: { id: coord, branchName: branch },
                  runtimeId,
                  pushId: secondPush,
                  ownerEffectId: published.id,
                  sourceSha: head,
                  origin: "publication",
                }),
              ),
            ).toBe("inserted");
            if (reviews) await settleLanding(secondPush, head, branch);
            else
              await db
                .update(gitPushRequests)
                .set({
                  state: "succeeded",
                  headSha: head,
                  sendAttempts: 1,
                  completedAt: new Date(),
                })
                .where(eq(gitPushRequests.id, secondPush));
            const [firstRequest] = await journal();
            if (!firstRequest?.prEvidence?.request) throw new Error("Missing first request");
            const nextFence = await preparePinnedFence(db, {
              ...source,
              pushRequestId: secondPush,
              executionGeneration: replacement.executionGeneration,
              headBranch: branch,
              headSha: head,
              producer: {
                kind: "result",
                effect: { id: published.id, leaseToken: published.leaseToken },
              },
            });
            if (scenario === "rollover-archive") {
              expect(
                await db.transaction((tx) => pinnedEvidence(tx, nextFence, "reserve")),
              ).toMatchObject({ kind: "create" });

              const reservation = (await journal()).find((row) => row.target === branch);
              if (!reservation) throw new Error("Missing rollover reservation");
              expect(reservation.ownerKey).toBe("pinned-pr-v1:reserved:" + reservation.id);
              await clearHookWork();
              await drainMatchedReceipts();
              await settlePublishedDemand();
              expect((await removal()).join(" ")).toContain("pending PR operation");
              Object.assign(status, mergedX);
              const cmd = {
                projectId,
                id: taskId,
                ...(await abandonActionCredentials(db, taskId)),
              };

              const closed = await caller.updateStatus(cmd);
              expect(closed).toMatchObject({ outcome: "success" });
              expect(await caller.updateStatus(cmd)).toEqual(closed);
              expect(
                (await journal()).find((row) => row.id === reservation.id)?.prEvidence,
              ).toMatchObject({ knownUnsent: true });
              expect((await journal()).find((row) => row.id === firstRequest.id)).toEqual(
                firstRequest,
              );
              expect(posts).toBe(1);
              expect(closes).toBe(0);
              await writer.query(
                "update task_states set finished_at='2025-01-01',phase_changed_at='2025-01-01' where task_id=$1",
                [taskId],
              );
              await drainMatchedReceipts();
              await clearResources();
              await retire();
              return;
            }
            // A possible send on the old branch is not completed history.
            await expect(
              db.transaction(async (tx) => {
                await tx
                  .update(forgeSelfOperations)
                  .set({
                    prEvidence: sql`pr_evidence - 'request' - 'completedAt'`,
                  })
                  .where(eq(forgeSelfOperations.id, firstRequest.id));
                expect(await pinnedEvidence(tx, nextFence)).toMatchObject({ kind: "blocked" });
                throw new Error("restore completed fixture");
              }),
            ).rejects.toThrow("restore completed fixture");
            expect(await run(published)).toMatchObject({ outcome: "settled" });
            expect(await designations()).toHaveLength(2);
            await writer.query(
              "update task_states set phase='assess',assess_mode='deliverable' where task_id=$1",
              [taskId],
            );
            await submit(second);
            await submit(second);
            expect(posts).toBe(2);
            expect(merges).toBe(2);

            expect(
              await writer.query("select state from result_attempts where task_id=$1", [taskId]),
            ).toEqual([{ state: "accepted" }, { state: "accepted" }]);
            expect(
              await writer.query(
                "select target,pr_evidence#>>'{request,id}' as request from forge_self_operations where task_id=$1 and kind='pr_open' order by request",
                [taskId],
              ),
            ).toEqual([
              { target: "work", request: "500" },
              { target: branch, request: "501" },
            ]);
            expect(
              await writer.query(
                "select ref_data->>'headBranch' as branch,pr_number from artifacts where task_id=$1 and type='pr' order by pr_number",
                [taskId],
              ),
            ).toEqual([
              { branch: "work", pr_number: 3 },
              { branch, pr_number: 4 },
            ]);
            expect(
              await writer.query(
                "select state from task_effects where task_id=$1 and effect_kind='conversation_branch_rollover' order by created_at",
                [taskId],
              ),
            ).toEqual([{ state: "succeeded" }, { state: "pending" }]);
            return;
          }
          if (scenario.startsWith("linked-")) {
            const { exactDesignationCurrent } = await import("@/server/engine/results/publication");
            const { linkedRequestNumber } = await import("@/server/engine/results/linked-request");
            const [linked] = await db.select().from(tasks).where(eq(tasks.id, taskId));
            if (!linked) throw new Error("Missing linked task");
            expect(await linkedRequestNumber(db, linked, { ...target, provider })).toBe(3);
            expect(
              await linkedRequestNumber(
                db,
                { ...linked, inboxDeliveryId: null },
                { ...target, provider },
              ),
            ).toBeNull();
            status.number = 4;
            await run(owner);
            expect(await designations()).toHaveLength(0);
            status.number = 3;
            if (linkedBlock) {
              // Even a retained owner-wide link must not veto an unrelated GET.
              expect(
                await writer.query(
                  `insert into external_failure_blocked_work(cause_id,work_kind,work_id,task_id,project_id,blocked_at)
                 select id,'task_effects',$1,$2,$3,blocked_at from external_failure_causes
                 where work_kind='forge_publish:createPullRequest' and blocked_at is not null returning cause_id`,
                  [owner.id, taskId, projectId],
                ),
              ).toHaveLength(1);
              const { retryResultPublication, loadResultPublicationView } =
                await import("@/server/engine/results/publication");
              const request = { taskId, projectId, attemptId, resultId };
              expect(await loadResultPublicationView(db, request)).toMatchObject({
                state: "failed",
                retryable: true,
              });
              expect(await retryResultPublication(db, request)).toMatchObject({
                status: "queued",
                replayed: false,
              });
            }
            expect(await run(await claim())).toMatchObject({ outcome: "settled" });
            expect(await designations()).toMatchObject([
              { attemptId, providerPullRequestNumber: 3 },
            ]);
            expect(await exactDesignationCurrent(db, { taskId, attemptId })).toBe(true);
            if (linkedBlock) {
              await expect(createOnB()).rejects.toThrow("External failure cause is blocked");
              expect(deniedCreate).toHaveBeenCalledOnce();
              expect(await arm()).toBe(false);
              expect(await journal()).toHaveLength(0);
              expect(posts).toBe(0);
              expect(
                await db.select().from(artifacts).where(eq(artifacts.type, "pr")),
              ).toHaveLength(0);
              return;
            }
            await restartProducer(source.headSha, true);
            if (scenario.startsWith("linked-result")) {
              const { machineReviewReady } = await import("@/server/engine/review-readiness");
              const { ensureDeliverableReviewFixture } =
                await import("../helpers/task-review-state");
              const { recomputeTaskEntityFields } =
                await import("@/server/task-state/entity-recompute");
              const tick = (now: Date) => tickReview(db, taskId, now);
              machineRead = true;
              const future = new Date(Date.now() + 900000);
              const pending = () =>
                db.transaction(
                  async (tx) =>
                    (
                      await recomputeTaskEntityFields(tx, taskId, {
                        entityFields: ["reviewChecksPending"],
                        internalFields: [],
                      })
                    )?.entity.reviewChecksPending,
                );
              const ready = () =>
                db.transaction((tx) => machineReviewReady(tx, taskId, new Date(0), future));
              await ensureDeliverableReviewFixture(db, taskId);
              await db.update(tasks).set({ reviewNotifyDueAt: null }).where(eq(tasks.id, taskId));
              red = !gh;
              status.mergeable = false;
              const armSibling = async () => {
                if (!survivingPush) throw Error("missing sibling");
                await db.insert(gitPushRequests).values({
                  id: randomUUID(),
                  taskId: survivingPush.taskId,
                  projectId: survivingPush.projectId,
                  coordinatorAgentId: survivingPush.coordinator.id,
                  runtimeId,
                  repoUrl,
                  gitProvider: "gitlab",
                  forgeRepoId: "41",
                  defaultBranch: "main",
                  branch: "b1",
                  origin: "manual",
                  timeoutSeconds: 10,
                  state: "succeeded",
                  headSha: source.headSha,
                  deadlineAt: new Date(),
                  completedAt: new Date(),
                });
                expect(
                  await db.transaction((tx) =>
                    demandPinnedCi(tx, { taskId: survivingPush.taskId, sha: source.headSha }),
                  ),
                ).toBe(true);
              };
              const linkedRows = () =>
                writer.query<{ id: string; status: string; proof: string }>(
                  "select i.id,d.status,i.access_target#>>'{frozen,gitlabCiProof,status}' proof from integration_inbox i join integration_inbox_deliveries d on d.inbox_id=i.id where i.task_id=$1 and i.connection_key='forge_machine:request:v1'",
                  [taskId],
                );
              let registered: string | undefined;
              if (survivingPush) {
                const remote = await db.transaction((tx) =>
                  insertProjectRemote(tx, { ...target, projectId: survivingPush.projectId }),
                );
                await db
                  .update(tasks)
                  .set({ remoteId: remote.id, baseBranch, deliveryCode: "required" })
                  .where(eq(tasks.id, survivingPush.taskId));

                if (scenario === "linked-result-delivery" || scenario === "linked-result-dropped") {
                  const sibling = survivingPush;
                  const artifactId = randomUUID();
                  await db.insert(artifacts).values({
                    id: artifactId,
                    taskId: sibling.taskId,
                    projectId: sibling.projectId,
                    type: "pr",
                    seq: 1,
                    prUrl: transport + "/-/merge_requests/4",
                    prNumber: 4,
                    refData: {
                      providerId: "501",
                      headSha: source.headSha,
                      headBranch: status.headBranch,
                      providerTargetBranch: baseBranch,
                      repository: {
                        provider: "gitlab",
                        host: new URL(transport).host,
                        forgeRepoId: "41",
                      },
                    },
                  });
                  const { anchor } = await preparePinnedFence(db, input);
                  const config = {
                    host: new URL(transport).host,
                    provider: "gitlab" as const,
                    connectionKey: "git_pat:" + anchor.integrationId,
                  };
                  await enableCiAutomation({
                    ...config,
                    projectId: sibling.projectId,
                    remoteId: remote.id,
                  });
                  const refresh = () =>
                    db.transaction((tx) =>
                      demandPinnedCi(tx, {
                        taskId: sibling.taskId,
                        sha: source.headSha,
                        artifactId,
                      }),
                    );
                  await refresh();
                  const settle = async () => {
                    const { ci } = machine();
                    const [head] = await db.select().from(forgeCiHeadStates);
                    if (!head) throw Error("missing head");
                    const claim = await ci.claim(head.id, new Date(Date.now() + 90000));
                    if (!claim) throw Error("missing claim");
                    await ci.complete(claim, await ci.run(claim));
                  };
                  const receipts = () =>
                    writer.query<{ id: string; mr: string; status: string }>(
                      "select d.id,i.access_target#>>'{frozen,mr}' mr,d.status from integration_inbox i join integration_inbox_deliveries d on d.inbox_id=i.id where i.connection_key='forge_machine:ci:v1' and i.payload->>'outcome'='failed' order by i.created_at,mr",
                    );

                  status.mergeable = true;
                  const { observeCiView: observeLinked } = await import("../helpers/forge-state");
                  const view = await observeLinked(db, taskId, projectId, accountId, actorUserId);
                  await enableCiAutomation({ ...config, projectId, remoteId: b.id });
                  await writer.query(
                    "update forge_ci_head_states set due_at=now()+interval '1 day'",
                  );
                  await writer.query(
                    "update integration_inbox_deliveries set due_at=now() where task_id=$1 and status='pending'",
                    [taskId],
                  );
                  await machine().drain();
                  await refresh();
                  await settle();
                  const delivered = await receipts();
                  expect(delivered).toMatchObject([
                    { mr: "3", status: "pending" },
                    { mr: "4", status: "pending" },
                  ]);
                  expect((await view.fresh())?.ciOutcomeHandoff).toEqual({
                    stage: "sending",
                    headSha: source.headSha,
                  });
                  expect(view.frames.at(-1)?.entity?.ciOutcomeHandoff?.stage).toBe("sending");
                  if (scenario === "linked-result-dropped") {
                    const linkedWork = delivered.find((d) => d.mr === "3");
                    if (!linkedWork) throw Error("missing linked work");
                    const { deliverMachineCi } =
                      await import("@/server/integrations/forge/machine-receipts");
                    expect(await deliverMachineCi(db, linkedWork.id)).toBe(1);
                    expect(
                      await writer.query("select state from result_attempts where id=$1", [
                        attemptId,
                      ]),
                    ).toEqual([{ state: "changes_requested" }]);
                    const queued = () =>
                      db
                        .select()
                        .from(pendingAgentInputs)
                        .where(eq(pendingAgentInputs.integrationDeliveryId, linkedWork.id));
                    const [input] = await queued();
                    if (!input) throw Error("missing linked input");
                    expect((await view.fresh())?.ciOutcomeHandoff?.stage).toBe("sending");
                    await machine().restart();
                    expect(await queued()).toMatchObject([{ id: input.id }]);
                    expect((await view.fresh())?.ciOutcomeHandoff?.stage).toBe("sending");
                    const sent = await sendMachineInput(
                      {
                        db,
                        taskId,
                        connect: async () => {
                          const peer = await createTestRuntime(db, { accountId });
                          await connectTestRuntime(db, peer.runtimeId, {
                            session: registerStubRuntimeSocket(peer.runtimeId, [
                              ...PINNED_GITLAB_CI,
                            ]),
                          });
                          return peer.runtimeId;
                        },
                      },
                      input,
                    );
                    expect((await view.fresh())?.ciOutcomeHandoff?.stage).toBe("sending");
                    const { settleTransportReceipt } =
                      await import("@/server/engine/input-transport");
                    await db.transaction((tx) =>
                      settleTransportReceipt(tx, {
                        ...sent,
                        verdict: "dropped",
                      }),
                    );
                    expect(await queued()).toEqual([]);
                    expect((await view.fresh())?.ciOutcomeHandoff).toBeNull();
                    expect(view.frames.at(-1)?.entity?.ciOutcomeHandoff).toBeNull();
                    await machine().restart();
                    expect((await view.fresh())?.ciOutcomeHandoff).toBeNull();
                    return;
                  }
                  const siblingWork = delivered.find((d) => d.mr === "4");
                  if (!siblingWork) throw Error("missing work");
                  const { deliverMachineCi } =
                    await import("@/server/integrations/forge/machine-receipts");
                  await holder.query("begin");
                  try {
                    await holder.query("select id from tasks where id=$1 for update", [taskId]);
                    expect(await deliverMachineCi(db, siblingWork.id)).toBe(1);
                  } finally {
                    await holder.query("rollback");
                  }
                  await coverage(false);
                  await machine().restart();
                  expect((await view.fresh())?.ciOutcomeHandoff?.stage).toBe("sending");
                  await coverage(true);
                  red = false;
                  await refresh();
                  await settle();
                  expect((await view.fresh())?.ciOutcomeHandoff).toBeNull();
                  expect(view.frames.at(-1)?.entity?.ciOutcomeHandoff).toBeNull();
                  await machine().restart();
                  expect((await view.fresh())?.ciOutcomeHandoff).toBeNull();
                  return;
                }
                const [grant] = await writer.query<{ id: string }>(
                  "delete from account_integration_projects where project_id=$1 returning account_integration_id id",
                  [projectId],
                );
                if (!grant) throw Error("missing linked grant");
                expect(await linkedRows()).toMatchObject([{ status: "pending", proof: null }]);
                // Model a stopped dev database: the publication exists but native work does not.
                await writer.query(
                  "delete from integration_inbox_deliveries where inbox_id in (select id from integration_inbox where task_id=$1 and connection_key='forge_machine:request:v1')",
                  [taskId],
                );
                await writer.query(
                  "delete from integration_inbox where task_id=$1 and connection_key='forge_machine:request:v1'",
                  [taskId],
                );
                expect(await linkedRows()).toEqual([]);
                await armSibling();
                // Match the claim clock, including when both transactions start in one millisecond.
                for (const pending of [false, true]) {
                  siblingPending = pending;
                  await writer.query(
                    "update forge_ci_head_states set last_outcome=$2,last_fingerprint=$2,generation=2,inventory_status=$2,due_at=date_trunc('milliseconds',now()),pending_attempts='[]',project_ids=array[$1::text]",
                    [survivingPush.projectId, pending ? "failed" : "passed"],
                  );
                  await machine().drain();
                  expect(await linkedRows()).toEqual([]);
                  expect(siblingReads).toBe(1);
                  siblingReads = 0;
                }
                siblingPending = false;
                await writer.query(
                  "update forge_ci_head_states set generation=3,last_outcome='failed',last_fingerprint='failed:dev',inventory_status='failed',due_at=date_trunc('milliseconds',now()),pending_attempts='[]',project_ids=array[$1::text]",
                  [survivingPush.projectId],
                );

                await machine().drain();
                const held = await linkedRows();
                expect(held).toMatchObject([{ status: "settled", proof: "unknown" }]);

                registered = held[0]?.id;
                expect(siblingReads).toBe(1);
                await db
                  .delete(gitPushRequests)
                  .where(eq(gitPushRequests.taskId, survivingPush.taskId));
                const { drainMachine } =
                  await import("@/server/integrations/forge/machine-deletion");
                await db.transaction((tx) =>
                  drainMachine(tx, accountId, [survivingPush.projectId]),
                );
                await machine().restart();
                expect(await db.select().from(forgeCiHeadStates)).toMatchObject([
                  { projectIds: [] },
                ]);
                expect(await linkedRows()).toEqual(held);
                expect(siblingReads).toBe(1);
                siblingReads = 0;
                await writer.query(
                  "insert into account_integration_projects(account_id,account_integration_id,project_id) values ($1,$2,$3)",
                  [accountId, grant.id, projectId],
                );
                await machine().committed(taskId);
              }
              await writer.query(
                "update forge_ci_head_states set due_at=date_trunc('milliseconds',now())",
              );
              await machine().restart();
              if (survivingPush)
                expect(await linkedRows()).toMatchObject([
                  { id: registered, status: "pending", proof: "failed" },
                ]);
              expect(await ready()).toBe(false);
              expect(await pending()).toBe(true);
              const tomorrow = new Date(future.getTime() + 2 * 86400000);
              for (const now of [future, tomorrow]) {
                const outcome = await tick(now);
                expect(outcome).toHaveProperty("next");
                const [held] = await db.select().from(tasks).where(eq(tasks.id, taskId));
                expect(held?.reviewNotifyDueAt?.getTime()).toBeGreaterThan(now.getTime());
                expect(held).toMatchObject({
                  ciGreenNotifiedAt: null,
                  reviewNotifyRetryAttempts: 0,
                  reviewNotifyRetryGaveUpAt: null,
                });
              }
              if (!gh)
                expect(
                  (
                    await proofOwners(
                      db,
                      (await db.select().from(forgeCiHeadStates))[0] ??
                        (() => {
                          throw Error("missing head");
                        })(),
                    )
                  ).map((o) => o.proof),
                ).toMatchObject([{ mr: 3, status: "failed" }]);
              if (gh) {
                const [request] = await writer.query<{ id: string; artifact: string | null }>(
                  "select d.id, i.payload->>'artifactId' as artifact from integration_inbox i join integration_inbox_deliveries d on d.inbox_id=i.id where i.task_id=$1 and i.connection_key='forge_machine:request:v1'",
                  [taskId],
                );
                if (!request) throw Error("missing linked request");
                expect(request.artifact).toBeNull();
                expect(status.mergeable).toBe(false);
                await readyPoll(request.id);
                expect((await pollState(request.id)).verdict).toBe("checking");
                const { pollRequest } = await import("@/server/integrations/forge/request-work");
                const trace = instrumentPostgresPool(db.$client);
                using response = await observePinnedPollResponse((status) => {
                  expect(status).toMatchObject({
                    state: "open",
                    mergeabilityState: "checking",
                  });
                  trace.start();
                  return Promise.resolve();
                });
                try {
                  expect(await pollRequest(db, request.id, true)).toBe(true);
                } finally {
                  trace.stop();
                  trace.restore();
                }
                expect(response).toHaveBeenCalledOnce();
                expect(trace.queries.some(({ sql }) => locksPolledTask(sql))).toBe(true);
                expect(await pollState(request.id)).toMatchObject({
                  verdict: "checking",
                  observed: expect.any(String) as string,
                  token: null,
                  future: true,
                });
              }
              status.mergeable = true;
              await writer.query(
                "update integration_inbox_deliveries set due_at='2001-01-01' where status='pending'",
              );
              await machine().drain();
              expect(await ready()).toBe(gh);
              const { observeCiView } = await import("../helpers/forge-state");
              const view = await observeCiView(db, taskId, projectId, accountId, actorUserId);
              const refreshLinked = async (id?: string) => {
                const [head] = await db.select().from(forgeCiHeadStates);
                if (!head) throw Error("missing head");
                await exactRefresh({ db, projectId, read: () => Promise.resolve(head) }, id, {
                  terminalMrPipeline: !!id,
                  prNumber: 3,
                  signedRequestId: "500",
                });
                expect(view.frames.at(-1)?.entity?.reviewChecksPending).toBe(true);
                expect(await ready()).toBe(false);
              };
              if (!gh) {
                linkedPipeline = null;
                await refreshLinked();
                await machine().drain();
                const fresh = await view.fresh();
                expect(fresh?.ciReportDueBy).toBeTruthy();
                expect(view.frames.at(-1)).toMatchObject({
                  toVersion: fresh?.version,
                  entity: { reviewChecksPending: false, ciReportDueBy: fresh?.ciReportDueBy },
                });
                linkedPipeline = 14;
              }
              const [anchor] = await db
                .select({ at: resultAttemptPublications.createdAt })
                .from(resultAttemptPublications)
                .where(eq(resultAttemptPublications.taskId, taskId));
              if (!anchor) throw Error("missing publication");
              const { REVIEW_RELEASE_GRACE_MS } =
                await import("@/server/task-state/review-release-grace");
              const [phase] = await db
                .select()
                .from(taskStates)
                .where(eq(taskStates.taskId, taskId));
              if (!phase) throw Error("missing phase");
              const dwell = new Date(
                Math.max(anchor.at.getTime(), phase.phaseChangedAt.getTime()) +
                  REVIEW_RELEASE_GRACE_MS,
              );
              await db
                .update(tasks)
                .set({ reviewNotifyDueAt: anchor.at })
                .where(eq(tasks.id, taskId));
              expect(await tick(new Date(dwell.getTime() - 1))).toEqual({ next: dwell });
              if (!gh) await refreshLinked();
              red = false;
              await machine().refresh();
              await machine().drain();
              expect(await ready()).toBe(true);
              expect(await pending()).toBe(false);
              if (!gh) {
                await refreshLinked("15");
                linkedPipeline = 16;
                await machine().drain();
                expect(await ready()).toBe(true);
                const settled = await view.fresh();
                expect(view.frames.at(-1)?.toVersion).toBe(settled?.version);
                const resident = { ...view.initial };
                for (const frame of view.frames) Object.assign(resident, frame.entity);
                expect(resident).toMatchObject({ reviewChecksPending: false, ciReportDueBy: null });
                expect(settled).toMatchObject({ reviewChecksPending: false, ciReportDueBy: null });
              }
              expect(
                (await db.select().from(tasks).where(eq(tasks.id, taskId)))[0]?.reviewNotifyDueAt,
              ).not.toBeNull();
              const pollAgain = async () => {
                await writer.query(
                  "update integration_inbox_deliveries set due_at='2001-01-01' where status='pending'",
                );
                await machine().drain();
              };
              status.headSha = "e".repeat(40);
              await pollAgain();
              expect(await ready()).toBe(false);
              status.headSha = source.headSha;
              await pollAgain();
              if (!gh) {
                expect(await ready()).toBe(false);
                await machine().drain();
              }
              expect(await ready()).toBe(true);
              await tick(tomorrow);
              await db.update(tasks).set({ reviewNotifyDueAt: future }).where(eq(tasks.id, taskId));
              await tick(tomorrow);
              expect(
                await writer.query("select id from user_notifications where subject_ref=$1", [
                  "review:" + taskId,
                ]),
              ).toHaveLength(1);
              const requestWork = () =>
                writer.query<{
                  id: string;
                  status: string;
                  due_at: Date | null;
                  claim_token: string | null;
                }>(
                  "select d.id,d.status,d.due_at,d.claim_token from integration_inbox_deliveries d join integration_inbox i on i.id=d.inbox_id where i.task_id=$1 and i.connection_key='forge_machine:request:v1'",
                  [taskId],
                );
              const original = (await requestWork())[0];
              if (!original) throw Error("missing linked work");
              await coverage(false);
              await machine().committed(taskId);
              await pollAgain();
              expect(await requestWork()).toMatchObject([{ id: original.id, status: "pending" }]);
              await coverage(true);
              await pollAgain();
              expect(await ready()).toBe(true);
              const wake = async (mode: "candidate" | "exact" = "exact") =>
                (
                  await db.execute(
                    sql`select ${runtimeRepositoryDemandSql(runtimeId, new Date("2002-01-01"), mode)} as demand`,
                  )
                ).rows[0]?.demand;
              await writer.query(
                "update integration_inbox_deliveries set due_at='2001-01-01' where id=$1",
                [original.id],
              );
              expect(await wake()).toBe(true);
              expect(await wake("candidate")).toBe(true);
              await db
                .update(resultAttempts)
                .set({ state: "changes_requested" })
                .where(eq(resultAttempts.id, attemptId));
              expect(await wake()).toBe(false);
              withdrawn = true;
              if (gh) await machine().drain();
              else await machine().restart();
              expect(await requestWork()).toMatchObject([
                { id: original.id, status: "settled", due_at: null, claim_token: null },
              ]);
              await machine().restart();
              expect(await requestWork()).toMatchObject([{ id: original.id, status: "settled" }]);
              await db
                .update(resultAttempts)
                .set({ state: "submitted" })
                .where(eq(resultAttempts.id, attemptId));
              withdrawn = false;
              await machine().committed(taskId);
              expect(await requestWork()).toMatchObject([{ id: original.id, status: "pending" }]);
              await machine().restart();
              expect(await requestWork()).toMatchObject([
                { id: original.id, status: "pending", due_at: expect.any(Date) as Date },
              ]);
              expect(await ready()).toBe(true);
              if (!gh) {
                const linked = await observeCiView(db, taskId, projectId, accountId, actorUserId);
                const [head] = await db.select().from(forgeCiHeadStates);
                if (!head) throw Error("missing head");
                await exactRefresh({ db, projectId, read: () => Promise.resolve(head) });
                expect(await ready()).toBe(true);
                expect(await pending()).toBe(false);
                expect(linked.frames).toEqual([]);
                expect((await linked.fresh())?.version).toBe(linked.initial?.version);
                tagOnly = true;
                await stagedHint(head, "88");
                await db.update(forgeCiHeadStates).set({
                  dueAt: new Date(0),
                });
                await machine().drain();
                expect(await ready()).toBe(true);
                expect(await db.select().from(forgeCiHeadStates)).toMatchObject([
                  { inventoryStatus: "empty", terminalDemand: false },
                ]);
                tagOnly = false;
              }
              if (survivingPush) {
                // Only the sibling's push survives the linked MR moving during CI.
                await armSibling();
                await writer.query(
                  "update forge_ci_head_states set due_at=date_trunc('milliseconds',now())",
                );
                const head = (await db.select().from(forgeCiHeadStates))[0];
                if (!head) throw Error("missing shared head");
                const { ci } = machine();
                const stale = await ci.claim(head.id);
                if (!stale) throw Error("missing shared claim");
                expect(stale.owners).toHaveLength(2);
                status.targetBranch = "retargeted";
                await pollAgain();
                const [interrupted] = await db.select().from(forgeCiHeadStates);
                expect(interrupted).toMatchObject({
                  claimToken: null,
                  dueAt: expect.any(Date) as Date,
                  demandRevision: head.demandRevision,
                });
                const replacement = await ci.claim(head.id);
                if (!replacement) throw Error("interrupted sibling was not rearmed");
                await ci.complete(stale, await ci.run(stale));
                expect((await db.select().from(forgeCiHeadStates))[0]?.claimToken).toBe(
                  replacement.row.claimToken,
                );
                expect(replacement.owners.map((o) => o.taskId)).toEqual([survivingPush.taskId]);
                await ci.complete(replacement, await ci.run(replacement));
                expect(siblingReads).toBe(1);
                expect((await db.select().from(forgeCiHeadStates))[0]).toMatchObject({
                  inventoryStatus: "empty",
                  dueAt: null,
                });
                await db
                  .delete(gitPushRequests)
                  .where(eq(gitPushRequests.taskId, survivingPush.taskId));
              } else {
                status.targetBranch = "retargeted";
                await pollAgain();
              }
              expect(await ready()).toBe(false);
              await machine().restart();
              expect(await requestWork()).toMatchObject([
                { id: original.id, status: "settled", due_at: null, claim_token: null },
              ]);
              expect(await wake()).toBe(false);
              if (!gh) {
                expect(await linkedRows()).toMatchObject([{ proof: "displaced" }]);
                await db
                  .update(resultAttempts)
                  .set({ state: "changes_requested" })
                  .where(eq(resultAttempts.id, attemptId));
                withdrawn = true;
                await machine().restart();
                expect(await linkedRows()).toMatchObject([{ proof: null, status: "settled" }]);
              }
              status.targetBranch = baseBranch;
              machineRead = false;
            }
            await archive();
            expect(await journal()).toHaveLength(0);
            expect(posts).toBe(0);
            expect(await db.select().from(artifacts).where(eq(artifacts.type, "pr"))).toHaveLength(
              0,
            );
            return;
          }
          await writer.query(
            "alter table result_attempt_publications add constraint interrupt_designation check (false)",
          );
          try {
            await run(owner);
            expect(posts).toBe(1);
            expect(await designations()).toHaveLength(0);
            expect(await db.select().from(artifacts).where(eq(artifacts.type, "pr"))).toHaveLength(
              0,
            );
          } finally {
            await writer.query(
              "alter table result_attempt_publications drop constraint interrupt_designation",
            );
          }
          expect(await run(await claim())).toMatchObject({ outcome: "settled" });
          expect(await arm()).toBe(false);
          expect(await designations()).toMatchObject([
            { attemptId, primaryItemId, providerPullRequestId: "500" },
          ]);
          expect(posts).toBe(1);
          await expectOneArtifact();
          await restartProducer(source.headSha, true);
          return;
        }

        async function seedArtifact(host: string) {
          return db
            .insert(artifacts)
            .values({
              ...(await allocateProjectArtifactSerial(db, taskId)),
              id: ulid(),
              taskId,
              agentId: coord,
              type: "pr",
              prNumber: status.number,
              prUrl: status.webUrl,
              refData: {
                providerId: status.id,
                headBranch: source.headBranch,
                headSha: source.headSha,
                repository: { provider, host: host, forgeRepoId: "41" },
                ...(adopt && { gitlabCiScope: { status: "failure", failures: ["build"] } }),
                ...(port &&
                  scenario === "journal-adopt" && {
                    ci_build: "running",
                    ciRun: {
                      pipelineId: 13,
                      jobs: { build: { id: 13, name: "build", status: "running" } },
                    },
                  }),
              },
            })
            .returning();
        }
        if (scenario === "journal-adopt" || adopt) {
          const fence = await preparePinnedFence(db, input);
          const seedLegacy = async (id: string, number: number) => {
            const [operation] = await db
              .insert(forgeSelfOperations)
              .values({
                id: randomUUID(),
                accountId,
                taskId,
                provider,
                host: new URL(repoUrl).host,
                repoId: "41",
                target: source.headBranch,
                sha: source.headSha,
                kind: "pr_open",
                ownerKey: "push:" + randomUUID(),
                dispatchedAt: new Date(),
                prEvidence: {
                  projectId,
                  repoUrl,
                  cycle: 1,
                  headBranch: source.headBranch,
                  baseBranch: source.baseBranch,
                  deadlineAt: new Date().toISOString(),
                  completedAt: new Date().toISOString(),
                  request: {
                    id,
                    number,
                    url: transport + (gh ? "/pull/" : "/-/merge_requests/") + number,
                    sourceRepositoryId: "41",
                    targetRepositoryId: "41",
                  },
                },
              })
              .returning();
            if (!operation) throw new Error("Missing legacy operation");
            return operation;
          };
          const legacy = await seedLegacy(status.id, status.number);
          const saved = port ? await seedArtifact(legacy.host) : [];
          const sidebarArtifact = async () => {
            const { taskHeavySlicesRouter } =
              await import("@/server/trpc/routers/task-heavy-slices");
            const caller = taskHeavySlicesRouter.createCaller(callerContext(db, actorUserId));
            const slice = await caller.artifactSlice({ projectId, taskId });
            return slice.artifacts.find((row) => row.id === saved[0]?.id);
          };
          if (port) {
            expect(legacy.host).toBe("gitlab.example");
            expect(await sidebarArtifact()).toMatchObject({
              refData: { repository: { host: legacy.host } },
            });
            const change = (values: Partial<typeof legacy>) =>
              db
                .update(forgeSelfOperations)
                .set(values)
                .where(eq(forgeSelfOperations.id, legacy.id));
            await change({ host: "gitlab.example:81" });
            expect(await publish()).toEqual({ kind: "blocked" });
            await change({ host: legacy.host, repoId: "42" });
            expect(await result()).toEqual({ kind: "blocked" });
            await change({ repoId: "41" });
            status.sourceRepositoryId = "42";
            expect(await publish()).toEqual({ kind: "unresolved" });
            status.sourceRepositoryId = "41";
            expect(await journal()).toHaveLength(1);
          }
          const { observeCiView } = await import("../helpers/forge-state");
          const view = port
            ? await observeCiView(db, taskId, projectId, accountId, actorUserId)
            : null;
          const artifactFrames = () =>
            view?.frames.filter((frame) => frame.lazySlices.includes("artifacts"));
          const ready = await publish();
          if (adopt) {
            expect(view?.initial?.ciOutcomeHandoff).toBeNull();
            expect(view?.frames.at(-1)).toMatchObject({
              toVersion: (await view?.fresh())?.version,
              entity: { ciOutcomeHandoff: { stage: "preparing", headSha: source.headSha } },
            });
          }
          if (port) {
            expect(
              await writer.query(
                "select i.payload->>'artifactId' artifact, i.payload->>'sha' sha from integration_inbox i join integration_inbox_deliveries d on d.inbox_id=i.id where i.task_id=$1 and i.connection_key='forge_machine:request:v1' and d.status='pending' and d.due_at is not null",
                [taskId],
              ),
            ).toEqual([{ artifact: saved[0]?.id, sha: source.headSha }]);
            expect(await db.select().from(forgeCiHeadStates)).toMatchObject([
              { host: repository.host, headSha: source.headSha, dueAt: expect.any(Date) as Date },
            ]);
          }
          if (view) expect(artifactFrames()).toHaveLength(1);
          const staged = (await journal()).find((row) => row.kind === "pr_adopt");
          expect(staged?.ownerKey).toBe("pinned-pr-v1:adopt:" + staged?.id);
          expect(ready).toMatchObject({ kind: "ready", operationId: staged?.id });
          expect(await result()).toMatchObject({ kind: "ready", operationId: staged?.id });
          expect(await publish()).toMatchObject({ kind: "ready", operationId: staged?.id });
          expect(await journal()).toHaveLength(2);
          if (port) {
            expect(artifactFrames()).toHaveLength(1);
            expect(staged?.host).toBe(repository.host);
            expect(await sidebarArtifact()).toMatchObject({
              prUrl: status.webUrl,
              refData: { repository: { provider, host: repository.host, forgeRepoId: "41" } },
            });
            const original = saved[0];
            if (!original || !staged || !legacy.prEvidence)
              throw Error("Missing adoption evidence");
            await db
              .update(forgeSelfOperations)
              .set({ prEvidence: { ...legacy.prEvidence, baseBranch: "unrelated" } })
              .where(eq(forgeSelfOperations.id, legacy.id));
            const request = () =>
              db.transaction((tx) =>
                demandPinnedCi(tx, { taskId, sha: source.headSha, artifactId: original.id }),
              );
            expect(await request()).toBe(false);
            expect(await sidebarArtifact()).toMatchObject({
              refData: { repository: { host: legacy.host } },
            });
            await db
              .update(forgeSelfOperations)
              .set({ prEvidence: legacy.prEvidence })
              .where(eq(forgeSelfOperations.id, legacy.id));
            expect(await db.select().from(artifacts).where(eq(artifacts.taskId, taskId))).toEqual(
              saved,
            );
            expect(
              await db
                .select()
                .from(events)
                .where(and(eq(events.taskId, taskId), eq(events.eventType, "ArtifactCreated"))),
            ).toHaveLength(0);
            if (scenario === "journal-adopt") {
              const change = (values: Partial<typeof staged>) =>
                db
                  .update(forgeSelfOperations)
                  .set(values)
                  .where(eq(forgeSelfOperations.id, staged.id));
              const before = frames;
              await change({ host: "gitlab.example:81" });
              expect(await request()).toBe(false);
              await change({ host: staged.host, repoId: "42" });
              expect(await request()).toBe(false);
              await change({ repoId: staged.repoId });
              await coverage(false);
              expect(await request()).toBe(false);
              await coverage(true);
              expect(frames).toBe(before);
              // End the competing publication fixture so only CI can hold the review.
              const [publication] = await db
                .delete(taskEffects)
                .where(eq(taskEffects.id, resultRef.id))
                .returning();
              await writer.query(
                "update task_states set phase='assess',assess_mode='deliverable' where task_id=$1",
                [taskId],
              );
              const designate = () =>
                db.insert(resultAttemptPublications).values({
                  id: ulid(),
                  projectId,
                  taskId,
                  resultId,
                  attemptId,
                  primaryItemId,
                  provider,
                  providerPullRequestId: status.id,
                  providerPullRequestNumber: status.number,
                  providerPullRequestUrl: status.webUrl,
                  baseBranch,
                  headBranch: source.headBranch,
                  submittedHeadSha: source.headSha,
                  publicationCommandId: randomUUID(),
                });
              if (designated) await designate();
              await db
                .update(projects)
                .set({ nudgeOnMergeConflict: !failedAdoption })
                .where(eq(projects.id, projectId));
              const review = await observeCiView(db, taskId, projectId, accountId, actorUserId);
              expect(review.initial?.reviewChecksPending).toBe(true);
              const { recomputeTaskEntityFields } =
                await import("@/server/task-state/entity-recompute");
              const runningCard = () =>
                db.transaction(
                  async (tx) =>
                    (
                      await recomputeTaskEntityFields(tx, taskId, {
                        entityFields: ["ciRunning"],
                        internalFields: [],
                      })
                    )?.entity.ciRunning,
                );
              expect(await runningCard()).toBe(false);
              expect((await sidebarArtifact())?.refData).not.toHaveProperty("ciRun");
              if (designated) {
                const { retirePinnedRequests, admitEvidence } =
                  await import("@/server/integrations/forge/ci-demand");
                await db.transaction(async (tx) => {
                  await retirePinnedRequests(tx, taskId);
                  expect(await admitEvidence(tx, { taskId, attemptId, sha: source.headSha })).toBe(
                    true,
                  );
                });
              }
              machineRead = true;
              const { ci } = machine();
              const [head] = await db.select().from(forgeCiHeadStates);
              if (!head) throw Error("Missing adopted MR demand");
              const settle = async () => {
                const claim = await ci.claim(head.id, new Date(Date.now() + 90000));
                if (!claim) throw Error("Missing adopted MR claim");
                expect(claim.owners).toMatchObject([{ taskId, prs: [{ id: original.id }] }]);
                await ci.complete(claim, await ci.run(claim));
              };
              if (!designated && !failedAdoption) {
                runningAdoption = true;
                await settle();
                expect(await sidebarArtifact()).toMatchObject({
                  refData: {
                    ci_build: "running",
                    ciRun: { pipelineId: 13 },
                    gitlabCiProof: { status: "pending" },
                  },
                });
                expect((await review.fresh())?.reviewChecksPending).toBe(true);
                expect(await runningCard()).toBe(true);
                await coverage(false);
                expect((await sidebarArtifact())?.refData).not.toHaveProperty("ciRun");
                expect(await runningCard()).toBe(false);
                await coverage(true);
                runningAdoption = false;
                expect(await request()).toBe(true);
              }
              const count = artifactFrames()?.length ?? 0;
              await settle();
              expect(artifactFrames()?.length).toBeGreaterThan(count);
              expect((await review.fresh())?.reviewChecksPending).toBe(true);
              const pollMr = async () => {
                await writer.query(
                  "update integration_inbox_deliveries set due_at='2001-01-01' where status='pending' and task_id=$1",
                  [taskId],
                );
                await machine().drain();
              };
              const work = () =>
                writer.query(
                  "select payload->>'sha' sha,access_target#>>'{frozen,status}' status from integration_inbox where task_id=$1 and connection_key='forge_machine:request:v1' and (payload->>'designationId' is not null)=$2 order by created_at",
                  [taskId, designated],
                );
              const notices = () =>
                writer.query("select id from user_notifications where subject_ref=$1", [
                  "review:" + taskId,
                ]);
              const { maybeNotifyTaskReview } = await import("@/server/engine/review-notify");
              const future = new Date(Date.now() + 86400000);
              const direct = () => maybeNotifyTaskReview(db, taskId, future);
              const tick = async () => {
                await db
                  .update(tasks)
                  .set({ reviewNotifyDueAt: new Date(0) })
                  .where(eq(tasks.id, taskId));
                return tickReview(db, taskId, future);
              };
              status.mergeable = false;
              unconfirmedConflict = true;
              await pollMr();
              expect(await work()).toEqual([{ sha: source.headSha, status: "conflict" }]);
              expect(await direct()).toBe(false);
              expect(
                await db
                  .select()
                  .from(taskEffects)
                  .where(eq(taskEffects.effectKind, "repository_mergeability_probe")),
              ).toHaveLength(0);
              unconfirmedConflict = false;
              await pollMr();
              expect((await review.fresh())?.reviewChecksPending).toBe(true);
              expect(await work()).toEqual([{ sha: source.headSha, status: "checking" }]);
              const checking = await sidebarArtifact();
              expect(checking?.mergeabilityNextCheckAt).toBeNull();
              if (failedAdoption) {
                expect(checking?.refData).not.toHaveProperty("merge_conflict");
                expect(await runningCard()).toBe(false);
              } else expect(checking?.refData.merge_conflict).toBe("checking");
              expect(await direct()).toBe(false);
              expect(await tick()).toHaveProperty("next");
              expect(await notices()).toHaveLength(0);
              if (designated)
                await db
                  .update(projects)
                  .set({ nudgeOnMergeConflict: false })
                  .where(eq(projects.id, projectId));
              status.mergeable = true;
              await pollMr();
              expect(await work()).toEqual([{ sha: source.headSha, status: "mergeable" }]);
              expect(await review.fresh()).toMatchObject({
                reviewChecksPending: false,
                ciOutcomeHandoff: null,
              });
              if (!designated)
                expect(review.frames.some((f) => f.entity?.reviewChecksPending === false)).toBe(
                  true,
                );
              if (publishing) {
                // The retained MR is ready, but the current attempt still owes its push.
                if (!publication) throw Error("missing Result publication");
                await db.insert(taskEffects).values({
                  ...publication,
                  state: "pending",
                  resultPublishStage: "intent",
                  leaseToken: null,
                  leaseExpiresAt: null,
                });
                const held = async () => {
                  expect((await review.fresh())?.reviewChecksPending).toBe(true);
                  expect(await direct()).toBe(false);
                  expect(await notices()).toHaveLength(0);
                };
                await held();
                await db.update(taskEffects).set(lease).where(eq(taskEffects.id, publication.id));
                await held();
                await designate();
                await db
                  .update(taskEffects)
                  .set({ state: "succeeded", leaseToken: null, leaseExpiresAt: null })
                  .where(eq(taskEffects.id, publication.id));
                await machine().committed(taskId);
                await pollMr();
                expect((await review.fresh())?.reviewChecksPending).toBe(false);
                expect(await direct()).toBe(true);
                expect(await notices()).toHaveLength(1);
                return;
              }
              const hidden = async () => {
                const shown = await sidebarArtifact();
                expect(shown).toMatchObject({
                  id: original.id,
                  prUrl: original.prUrl,
                  refData: { headBranch: source.headBranch },
                });
                for (const key of ["ci_build", "ciRun", "gitlabCiScope"])
                  expect(shown?.refData).not.toHaveProperty(key);
                expect((await review.fresh())?.reviewChecksPending).toBe(true);
              };
              const { ciHandoffTaskIds, ciHandoffTaskIdsForDelivery } =
                await import("@/server/integrations/forge/ci-handoff");
              if (failedAdoption) {
                const { anchor } = await preparePinnedFence(db, input);
                await enableCiAutomation({
                  projectId,
                  remoteId: b.id,
                  host: repository.host,
                  provider,
                  connectionKey: "gitlab_bot:" + anchor.integrationId,
                });
                red = true;
                expect(await request()).toBe(true);
                await settle();
                const { deferredPendingInputTargets } =
                  await import("@/server/task-state/effects/deferred-dispatch");
                const drains = new Set<number>();
                await deferredPendingInputTargets.run(drains, () => machine().drain());
                expect([...drains]).toEqual([coord]);
                const queued = async () =>
                  (await db.select().from(pendingAgentInputs)).filter(
                    (i) => i.integrationDeliveryId,
                  );
                const inputs = await queued();
                expect(inputs).toHaveLength(1);
                const inputRow = inputs[0];
                if (!inputRow?.integrationDeliveryId) throw Error("missing handoff delivery");
                expect(
                  await ciHandoffTaskIdsForDelivery(db, inputRow.integrationDeliveryId),
                ).toEqual([taskId]);
                const sends: string[] = [];
                const sent = await dispatchMachineInput(
                  {
                    db,
                    taskId,
                    connect: async () => {
                      const peer = await createTestRuntime(db, { accountId });
                      await connectTestRuntime(db, peer.runtimeId, {
                        session: registerStubRuntimeSocket(peer.runtimeId, [...PINNED_GITLAB_CI]),
                      });
                      return peer.runtimeId;
                    },
                  },
                  inputRow,
                  undefined,
                  false,
                  sends,
                );
                const guard = sent?.dispatchGuard;
                if (guard?.kind !== "integration_input" || guard.attempt?.phase !== "possible_send")
                  throw Error("missing send");
                expect(sends).toHaveLength(1);
                await coverage(false);
                expect((await sidebarArtifact())?.refData).not.toHaveProperty("ciRun");
                expect((await review.fresh())?.ciOutcomeHandoff?.stage).toBe("sending");
                const { settleTransportReceipt } = await import("@/server/engine/input-transport");
                const attempt = guard.attempt;
                await db.transaction((tx) =>
                  settleTransportReceipt(tx, { ...attempt, verdict: "started" }),
                );
                expect(await queued()).toEqual([]);
                expect((await review.fresh())?.ciOutcomeHandoff).toBeNull();
                await machine().drain();
                expect(sends).toHaveLength(1);
                expect(await notices()).toHaveLength(0);
                return;
              }
              await coverage(false);
              await hidden();
              expect(await direct()).toBe(false);
              await coverage(true);
              await change({ repoId: "42" });
              await hidden();
              expect(await direct()).toBe(false);
              expect(await ciHandoffTaskIds(db, head)).toEqual([]);
              const [passed] = await db
                .select()
                .from(artifacts)
                .where(eq(artifacts.id, original.id));
              if (!passed) throw Error("missing historical MR");
              await db
                .update(artifacts)
                .set({
                  refData: {
                    ...passed.refData,
                    ci_build: "failure",
                    gitlabCiScope: { status: "failure", failures: ["build"] },
                  },
                })
                .where(eq(artifacts.id, original.id));
              const otherHead = {
                ...head,
                id: randomUUID(),
                host: legacy.host,
                dueAt: new Date(),
                terminalDemand: true,
              };
              await db.insert(forgeCiHeadStates).values(otherHead);
              const inert = async () => {
                expect(await ciHandoffTaskIds(db, otherHead)).toEqual([]);
                expect((await review.fresh())?.ciOutcomeHandoff).toBeNull();
                expect(await notices()).toHaveLength(0);
              };
              await inert();
              await db.update(tasks).set({ remoteId: null }).where(eq(tasks.id, taskId));
              await inert();
              expect(await sidebarArtifact()).toMatchObject({
                id: original.id,
                prUrl: original.prUrl,
              });
              expect((await sidebarArtifact())?.refData).not.toHaveProperty("ciRun");
              expect(await direct()).toBe(false);
              await db.update(tasks).set({ remoteId: b.id }).where(eq(tasks.id, taskId));
              await db.delete(forgeCiHeadStates).where(eq(forgeCiHeadStates.id, otherHead.id));
              await db
                .update(artifacts)
                .set({ refData: passed.refData })
                .where(eq(artifacts.id, original.id));
              await change({ repoId: staged.repoId });
              if (designated) await tick();
              else expect(await direct()).toBe(true);
              expect(await direct()).toBe(false);
              expect(await notices()).toHaveLength(1);
              expect(await sidebarArtifact()).toMatchObject({
                id: original.id,
                refData: {
                  repository: { host: repository.host },
                  gitlabCiScope: { status: "success" },
                  ciRun: { pipelineId: 13, jobs: { build: { status: "success" } } },
                },
              });
              expect(
                await db.select().from(artifacts).where(eq(artifacts.taskId, taskId)),
              ).toMatchObject([
                {
                  id: original.id,
                  refData: { repository: { host: legacy.host }, ci_build: "success" },
                },
              ]);
              expect(await ciHandoffTaskIds(db, head)).toEqual([taskId]);
              expect(await ciHandoffTaskIds(db, { ...head, host: legacy.host })).toEqual([]);
              if (designated) {
                status.targetBranch = "elsewhere";
                await pollMr();
                expect(await sidebarArtifact()).toMatchObject({
                  refData: { providerTargetBranch: "elsewhere" },
                });
                await hidden();
                return;
              }
              await db
                .update(artifacts)
                .set({
                  refData: sql`${artifacts.refData} || ${JSON.stringify({ gitlabCiScope: { status: "failure", failures: ["build"] } })}::jsonb`,
                })
                .where(eq(artifacts.id, original.id));
              expect(await request()).toBe(true);
              const handoff = { headSha: source.headSha, stage: "preparing" };
              expect((await review.fresh())?.ciOutcomeHandoff).toEqual(handoff);
              expect(review.frames.at(-1)?.entity?.ciOutcomeHandoff).toEqual(handoff);
              status.headSha = "d".repeat(40);
              await settle();
              expect(
                await db.select().from(artifacts).where(eq(artifacts.id, original.id)),
              ).toMatchObject([{ refData: { gitlabCiProof: { status: "displaced" } } }]);
              await hidden();
              const { mergeabilityEpisode } = await import("@/server/engine/mergeability-state");
              const generation = mergeabilityEpisode(
                (await sidebarArtifact())?.refData ?? {},
              )?.generation;
              await pollMr();
              const advanced = await sidebarArtifact();
              expect(advanced?.mergeabilityNextCheckAt).toBeNull();
              expect(mergeabilityEpisode(advanced?.refData ?? {})?.generation).not.toBe(generation);
              expect(
                await writer.query(
                  "select i.payload->>'sha' sha from integration_inbox i join integration_inbox_deliveries d on d.inbox_id=i.id where i.task_id=$1 and i.connection_key='forge_machine:request:v1' and d.status='pending' and d.due_at is not null",
                  [taskId],
                ),
              ).toEqual([{ sha: status.headSha }]);
              expect(await work()).toMatchObject([{ status: "advanced" }, { sha: status.headSha }]);
              expect(await sidebarArtifact()).toMatchObject({
                refData: { headSha: status.headSha },
              });
            }
          }
          if (adopt) {
            // Resume on the replacement branch from a retained landing; a logical
            // HTTP attachment is not authority for a new transport reservation.
            const [landing] = await db
              .select()
              .from(gitPushRequests)
              .where(eq(gitPushRequests.id, source.pushRequestId));
            if (!landing?.completedAt || !staged) throw new Error("Missing adopted landing");
            const next = {
              ...source,
              pushRequestId: randomUUID(),
              headBranch: "work-next",
              headSha: "c".repeat(40),
              executionGeneration: agent.executionGeneration + 1,
              producer: { kind: "push" as const, effect: null },
            };
            await db
              .update(agents)
              .set({
                branchName: next.headBranch,
                executionGeneration: next.executionGeneration,
                turnIncarnationId: randomUUID(),
              })
              .where(eq(agents.id, coord));
            await db.insert(gitPushRequests).values({
              ...landing,
              id: next.pushRequestId,
              branch: next.headBranch,
              headSha: next.headSha,
              origin: "manual",
              actorUserId,
              ownerEffectId: null,
              completedAt: new Date(),
            });
            Object.assign(status, {
              headBranch: next.headBranch,
              headSha: next.headSha,
              id: "501",
              number: 4,
              webUrl: transport + "/-/merge_requests/4",
            });
            // The staged adoption cannot by itself authorize an omitted-port stamp.
            const nextFence = await preparePinnedFence(db, next);
            await expect(
              db.transaction(async (tx) => {
                await tx.delete(forgeSelfOperations).where(eq(forgeSelfOperations.id, legacy.id));
                expect(await pinnedEvidence(tx, nextFence)).toMatchObject({ kind: "blocked" });
                throw new Error("restore legacy witness");
              }),
            ).rejects.toThrow("restore legacy witness");
            for (let i = 0; i < 2; i++)
              expect(await continuePinnedPublication(db, next)).toMatchObject({
                kind: "ready",
                status: { id: "501" },
              });
            expect(posts).toBe(1);
            expect(
              await db
                .select()
                .from(artifacts)
                .where(eq(artifacts.taskId, taskId))
                .orderBy(artifacts.prNumber),
            ).toMatchObject([
              ...saved,
              {
                prNumber: 4,
                refData: { headBranch: next.headBranch, repository: { host: "gitlab.example:80" } },
              },
            ]);
            expect(await journal()).toContainEqual(staged);
            return;
          }
          // The exact cleanup lane must not reuse a mismatched historical request.
          if (!staged) throw new Error("Missing adopted request");
          await seedLegacy("501", 4);
          const stamp = new Date();
          await writer.query(
            "update task_states set phase='closed', outcome='abandoned',closure_cause='user',phase_changed_at=$2,finished_at=$2 where task_id=$1",
            [taskId, stamp],
          );
          await db.transaction(async (tx) => {
            await armPrCleanup(tx, taskId);
            const locked = await lockPrTask(tx, taskId);
            if (!locked) throw new Error("Missing task");
            await armLatePrCleanup(tx, locked, legacy);
          });
          expect(
            await db.select().from(taskEffects).where(eq(taskEffects.effectKind, "pr_close")),
          ).toMatchObject([{ target: "operation:" + staged.id }]);
          const queuedId = await insertPendingEffect(reader, {
            taskId,
            lifecycleEventId,
            kind: "pr_close",
            target: "operation:" + legacy.id,
          });
          const [queued] = await db
            .update(taskEffects)
            .set({
              ...lease,
              leaseToken: randomUUID(),
              payload: {
                closure: { kind: "abandoned", stamp: stamp.toISOString() },
                repository: { ...fence.repository, host: legacy.host },
                request: { kind: "operation", id: legacy.id },
              },
            })
            .where(eq(taskEffects.id, queuedId))
            .returning();
          if (!queued) throw new Error("Missing queued cleanup");
          const calls = vi.mocked(sendRuntimeCommand).mock.calls.length;
          expect(await handlePrCloseEffect(db, queued)).toEqual({ outcome: "succeeded" });
          expect(sendRuntimeCommand).toHaveBeenCalledTimes(calls);
          expect(posts).toBe(0);
          return;
        }

        if (preflight || failedRead) {
          await writer.query("update tasks set kind='goal' where id=$1", [taskId]);
          await writer.query("update task_states set phase='assess' where task_id=$1", [taskId]);
          if (preflight) expect(await publish()).toEqual({ kind: "blocked" });
          else await expect(publish()).rejects.toThrow("outcome is unconfirmed");
          available = false;
          const prior = await journal();
          expect(prior).toHaveLength(preflight ? 0 : 1);
          const failures = () =>
            db
              .select()
              .from(externalFailureCauses)
              .where(eq(externalFailureCauses.workKind, "forge_publish:findPullRequests"));
          const before = await failures();
          const push = scenario.endsWith("-push");
          const busy = scenario.startsWith("failure-busy-");
          const start = frames;
          holdRead = true;
          const attempt = push ? publish() : result();
          let goal: string | undefined;
          try {
            await awaitGateBeforeSettle(readGate, attempt, "publication read");
            if (busy) {
              // Hold the account gate until the failed settlement rolls back.
              // Pause the retry so a competing owner can commit in the gap.
              const clock = useFakeContentionClock();
              const retry = makeGate();
              clock.sleep.mockImplementationOnce(() => {
                retry.arrive();
                return retry.released;
              });
              try {
                await holder.db.transaction(async (tx) => {
                  await lockExternalCauseMutation(tx, accountId);
                  holdRead = false;
                  readGate.release();
                  await awaitGateBeforeSettle(retry, attempt, "cause settlement retry");
                });
                expect(await failures()).toEqual(before);
                goal = await installReachedOwner();
                retry.release();
                await Promise.allSettled([attempt]);
              } finally {
                retry.release();
                clock.restore();
              }
            } else goal = await installReachedOwner();
          } finally {
            holdRead = false;
            readGate.release();
          }

          if (!goal) throw new Error("Missing reached owner");
          await expect(attempt).resolves.toEqual({
            kind: push ? "skip_goal_owner" : "defer_goal_owner",
          });
          expect(frames).toBe(start + 1);
          expect(await failures()).toEqual(before);
          expect(await journal()).toEqual(prior);
          expect(
            await db.select().from(artifacts).where(eq(artifacts.taskId, taskId)),
          ).toHaveLength(0);
          expect(
            await db
              .select()
              .from(events)
              .where(and(eq(events.taskId, taskId), eq(events.eventType, "ArtifactCreated"))),
          ).toHaveLength(0);
          await holder.query("update task_effects set state='succeeded' where id=$1", [goal]);
          await expect(publish()).resolves.toEqual({ kind: "skip_goal_owner" });
          if (preflight) expect(await result()).toEqual({ kind: "defer_goal_owner" });
          else {
            available = true;
            expect(await result()).toMatchObject({ kind: "ready", operationId: prior[0]?.id });
          }
          expect(posts).toBe(preflight ? 0 : 1);
          return;
        }
        if (scenario === "goal-at-settlement") {
          await writer.query("update tasks set kind='goal' where id=$1", [taskId]);
          await writer.query("update task_states set phase='assess' where task_id=$1", [taskId]);
          // The verified evidence transaction returns the shared operation ID.
          // Queue the reached owner behind it and ahead of artifact settlement.
          const gate = gateBeforeCommit(reader, [], "known");
          const attempt = withProviderEffectDispatch(gate.db, effect, () =>
            continuePinnedPublication(gate.db, input),
          );
          const goal = await queueReachedOwner(gate, attempt, reader.pid);
          await expect(attempt).resolves.toEqual({ kind: "skip_goal_owner" });
          expect(frames).toBe(3); // lookup, CREATE, verification; no reviewer request
          const rows = await journal();
          expect(rows).toMatchObject([{ prEvidence: { request: { id: status.id } } }]);
          expect(
            await db
              .select()
              .from(artifacts)
              .where(and(eq(artifacts.taskId, taskId), eq(artifacts.type, "pr"))),
          ).toHaveLength(0);
          expect(
            await db
              .select()
              .from(events)
              .where(and(eq(events.taskId, taskId), eq(events.eventType, "ArtifactCreated"))),
          ).toHaveLength(0);
          await expect(publish()).resolves.toEqual({ kind: "skip_goal_owner" });
          await expect(result()).resolves.toEqual({ kind: "defer_goal_owner" });
          await writer.query("update task_effects set state='succeeded' where id=$1", [goal]);
          // A read refused before the send proves nothing: the Result keeps its turn.
          const beforeBusyRead = frames;
          await holder.query("begin");
          try {
            await holder.query("select id from runtimes where id=$1 for update", [runtimeId]);
            await expect(result()).rejects.toMatchObject({ name: "UnsentDispatchContentionError" });
          } finally {
            await holder.query("rollback");
          }
          expect(frames).toBe(beforeBusyRead);
          expect(await result()).toMatchObject({ kind: "ready", operationId: rows[0]?.id });
          expect(await journal()).toEqual(rows);
          expect(posts).toBe(1);
          return;
        }
        if (goalAtSocket) {
          await writer.query("update tasks set kind='goal' where id=$1", [taskId]);
          await writer.query("update task_states set phase='assess' where task_id=$1", [taskId]);
          const push = scenario === "goal-at-push";
          await expect(push ? publish() : result()).resolves.toEqual({
            kind: push ? "skip_goal_owner" : "defer_goal_owner",
          });
          expect(reservationId).toBeDefined();
          const released = await journal();
          expect(released).toMatchObject([
            {
              id: reservationId,
              ownerKey:
                "pinned-pr-v1:" + (afterPromotion ? "possible" : "reserved") + ":" + reservationId,
              prEvidence: { knownUnsent: true },
            },
          ]);
          expect(released[0]?.prEvidence?.completedAt).toBeTypeOf("string");
          await expect(publish()).resolves.toEqual({ kind: "skip_goal_owner" });
          await expect(result()).resolves.toEqual({ kind: "defer_goal_owner" });
          expect(await journal()).toEqual(released);
          expect(creates).toBe(0);
          expect(posts).toBe(0);
          return;
        }

        if (scenario === "race") {
          const landings = () =>
            db.select().from(gitPushRequests).where(eq(gitPushRequests.taskId, taskId));
          const landed = await landings();
          expect(landed).toMatchObject([
            { origin: "ssh", state: "succeeded", headSha: source.headSha, sendAttempts: 1 },
          ]);
          await coverage(false);
          await expect(publish()).rejects.toThrow("Repository connection changed");
          expect(await journal()).toHaveLength(0);
          expect(await landings()).toEqual(landed);
          expect(frames).toBe(0);
          await coverage(true);
          const f = await preparePinnedFence(db, input);
          expect((await db.transaction((tx) => lockPinnedPublication(tx, f))).actor).toBeNull();
          const first = publish();
          await awaitGateBeforeSettle(lost, first, "promoted CREATE");
          try {
            expect(await result()).toMatchObject({ kind: "ready" });
          } finally {
            lost.release();
          }
          await expect(first).rejects.toThrow("outcome is unconfirmed");
          const rows = await journal();
          expect(rows).toHaveLength(1);
          expect(await publish()).toMatchObject({ kind: "ready", operationId: rows[0]?.id });
          expect(await publish()).toMatchObject({ kind: "ready", operationId: rows[0]?.id });
          await expectOneArtifact();
          expect(await landings()).toEqual(landed);
          expect(
            await db
              .select({ payload: taskEffects.payload })
              .from(taskEffects)
              .where(eq(taskEffects.id, effect.id)),
          ).toEqual([{ payload: launch }]);
          expect(
            sender.mock.calls.every(([, message]) => message.command.type === "ProviderOp"),
          ).toBe(true);
          expect(posts).toBe(1);
          return;
        }
        if (scenario === "no-commits" || scenario === "mixed-validation") {
          await expect(publish()).rejects.toThrow("Validation Failed");
          const [original] = await journal();
          if (!original) throw new Error("Missing attempt");
          expect(original.ownerKey).toBe("pinned-pr-v1:possible:" + original.id);
          expect(body).toContain(original.id);
          const [landing] = await db
            .select()
            .from(gitPushRequests)
            .where(eq(gitPushRequests.id, source.pushRequestId));
          if (!landing?.completedAt) throw new Error("Missing landing");
          source.headSha = status.headSha = "b".repeat(40);
          source.pushRequestId = randomUUID();
          await db.insert(gitPushRequests).values({
            ...landing,
            id: source.pushRequestId,
            origin: "manual",
            ownerEffectId: null,
            completedAt: new Date(landing.completedAt.getTime() + 1),
            headSha: source.headSha,
          });
          const next = () =>
            continuePinnedPublication(db, {
              ...source,
              producer: { kind: "push", effect: null },
            });
          if (scenario === "mixed-validation") {
            available = false;
            expect(await next()).toEqual({ kind: "unresolved" });
            expect(await journal()).toEqual([original]);
            expect(posts).toBe(1);
            return;
          }
          expect(original.prEvidence?.knownUnsent).toBe(true);
          const ready = await next();
          const rows = await journal();
          const fresh = rows.find((row) => row.id !== original.id);
          expect(rows).toHaveLength(2);
          expect(fresh).toMatchObject({
            sha: source.headSha,
            prEvidence: { request: { id: status.id } },
          });
          expect(ready).toMatchObject({ kind: "ready", operationId: fresh?.id });
          expect(body).toContain(fresh?.id);
          expect(
            await db.transaction((tx) => releasePinnedAttempt(tx, original.id, "possible")),
          ).toBe(false);
          expect(await next()).toEqual(ready);
          expect(await journal()).toEqual(rows);
          expect(posts).toBe(2);
          await expectOneArtifact();
          return;
        }

        if (scenario === "expiry") {
          await expect(publish()).rejects.toThrow();
          expect(posts).toBe(0);
          expect((await journal()).map((r) => r.ownerKey)).toEqual([
            expect.stringContaining("reserved"),
          ]);
          return;
        }
        if (scenario === "refusal" || scenario === "drain") {
          await expect(publish()).rejects.toThrow();
          const failed = await journal();
          expect(failed).toMatchObject([{ prEvidence: { knownUnsent: true } }]);
          expect(failed[0]?.ownerKey).toBe("pinned-pr-v1:possible:" + failed[0]?.id);
          expect(creates).toBe(scenario === "drain" ? 0 : 1);
          if (scenario === "drain") await connect();
          else await rotate();
          await expect(publish()).rejects.toThrow("outcome is unconfirmed");
          expect(posts).toBe(scenario === "refusal" ? 2 : 1);
          const retry = await journal();
          expect(retry).toHaveLength(2);
          const fresh = retry.find((r) => r.id !== failed[0]?.id);
          if (!fresh) throw new Error("missing fresh operation");
          expect(body).toContain(fresh.id);
          expect(await publish()).toMatchObject({ kind: "ready" });
          expect(posts).toBe(scenario === "refusal" ? 2 : 1);
          return;
        }
        await expect(
          continuePinnedPublication(db, { ...input, baseBranch: "changed" }),
        ).rejects.toThrow();
        await expect(
          continuePinnedPublication(db, { ...input, headSha: "c".repeat(40) }),
        ).rejects.toThrow();
        await db
          .update(projectGitRemotes)
          .set({ repositoryConflictRevision: randomUUID() })
          .where(eq(projectGitRemotes.id, b.id));
        await expect(publish()).rejects.toThrow();
        await db
          .update(projectGitRemotes)
          .set({ repositoryConflictRevision: null })
          .where(eq(projectGitRemotes.id, b.id));
        expect(posts).toBe(0);
        const fence = await preparePinnedFence(db, input);
        await holder.query("begin");
        await holder.query("select id from tasks where id=$1 for no key update", [taskId]);
        await db
          .delete(projectHookReconciles)
          .where(eq(projectHookReconciles.projectId, projectId));
        await writer.query("delete from project_webhook_reconciles where project_id=$1", [
          projectId,
        ]);
        const held = makeGate();
        const reservation = db.transaction(async (tx) => {
          const claim = await pinnedEvidence(tx, fence, "reserve");
          held.arrive();
          await held.released;
          return claim;
        });
        expect(await env.waitUntilBlocked(reader)).toContain(holder.pid);
        await holder.query("commit");
        await awaitGateBeforeSettle(held, reservation, "reservation");
        const checkRemoval = (row: typeof b) =>
          writer.db.transaction(async (tx) => {
            await lockRemoteCoverage(tx, accountId);
            const settings = await lockRemoteSettings(tx, { projectId: row.projectId, accountId });
            return removalBlockers(tx, settings, row);
          });
        const retirement = checkRemoval(b);
        try {
          expect(await env.waitUntilBlocked(writer)).toContain(reader.pid);
        } finally {
          held.release();
        }
        expect(await reservation).toMatchObject({ kind: "create" });
        expect((await retirement).join(" ")).toContain("pending PR operation");
        const sibling = await db.transaction((tx) =>
          insertProjectRemote(tx, { ...target, projectId: OTHER_PROJECT }),
        );
        const siblingBlockers = await checkRemoval(sibling);
        expect(siblingBlockers.join(" ")).not.toContain("pending PR operation");
        expect(await human()).toBe(false);
        await expect(publish()).rejects.toThrow("outcome is unconfirmed");
        expect(posts).toBe(1);
        const rows = await journal();
        expect(rows).toHaveLength(2);
        const row = rows.find((r) => !r.prEvidence?.knownUnsent);
        expect(await human()).toBe(false);
        if (!row || !captured) throw new Error("missing capture");
        expect(body).toContain(row.id);
        expect(row.ownerKey).toBe("pinned-pr-v1:possible:" + row.id);
        const sent = frames;
        await expect(send(captured)).rejects.toThrow();
        expect(frames).toBe(sent);
        expect(await journal()).toEqual(rows);
        const operationId = row.id;
        async function rejectAmbiguousBodies(
          read: typeof publish | (() => ReturnType<typeof recover>),
          expected: { kind: "unresolved" } | null,
        ) {
          const marked = body;
          const clipped = pinnedBody(operationId, "𐀀".repeat(65536));
          for (const duplicate of [marked + marked, clipped + marked]) {
            truncated = Buffer.byteLength(duplicate) > 65536;
            body = truncated ? clipped : duplicate;
            expect(await read()).toEqual(expected);
            expect(await journal()).toEqual(rows);
            expect(posts).toBe(1);
          }
          truncated = false;
          body = marked;
        }
        if (scenario === "terminal") {
          const stamp = new Date();
          await writer.query(
            "update task_states set phase='closed', outcome='abandoned',closure_cause='user',phase_changed_at=$2,finished_at=$2 where task_id=$1",
            [taskId, stamp],
          );
          await db.transaction(async (tx) => {
            await armPrCleanup(tx, taskId);
            const locked = await lockPrTask(tx, taskId);
            if (locked) await armLatePrCleanup(tx, locked, row);
          });
          const closeEffects = await db
            .select()
            .from(taskEffects)
            .where(eq(taskEffects.effectKind, "pr_close"));
          expect(closeEffects).toMatchObject([
            { taskId, target: "operation:" + row.id, state: "pending" },
          ]);
          const armed = closeEffects[0];
          if (!armed) throw Error("Missing terminal closure");
          const close = {
            id: armed.id,
            leaseToken: randomUUID(),
          };
          const [queued] = await db
            .update(taskEffects)
            .set({
              ...lease,
              leaseToken: close.leaseToken,
              payload: {
                closure: { kind: "abandoned", stamp: stamp.toISOString() },
                repository: fence.repository,
                request: { kind: "operation", id: row.id },
              },
            })
            .where(eq(taskEffects.id, close.id))
            .returning();
          if (!queued) throw new Error("missing effect");
          const calls = vi.mocked(sendRuntimeCommand).mock.calls.length;
          // An obsolete closure has no authority even on this exact operation.
          expect(
            await handlePrCloseEffect(db, { ...queued, originCycle: queued.originCycle + 1 }),
          ).toEqual({ outcome: "succeeded" });
          expect(sendRuntimeCommand).toHaveBeenCalledTimes(calls);
          const cleanup = () =>
            withProviderEffectDispatch(db, close, async () => {
              const cleanupFence = await preparePinnedFence(db, {
                taskId,
                projectId,
                cycle: 1,
                operationId: row.id,
                headBranch: "work",
                baseBranch: "main",
                producer: { kind: "cleanup", effect: close },
              });
              return recover(db, cleanupFence, row.id);
            });
          if (port) {
            const url = status.webUrl;
            status.webUrl = item.url = url.replace(":80/", "/");
            expect(await cleanup()).toBeNull();
            status.webUrl = item.url = url;
          }
          await rejectAmbiguousBodies(cleanup, null);
          const marked = body;
          body = "human";
          expect(await cleanup()).toBeNull();
          body = marked;
          status.targetBranch = "changed";
          for (const state of ["open", "merged", "closed"]) {
            status.state = state;
            expect(await cleanup()).toEqual(status);
          }
          expect(posts).toBe(1);
          return;
        }
        const clipped = pinnedBody(row.id, "𐀀".repeat(65536));
        expect(Buffer.byteLength(clipped)).toBeLessThanOrEqual(65536);
        expect(clipped.startsWith("<!-- unc:pr:" + row.id)).toBe(true);
        available = false;
        await expect(publish()).resolves.toEqual({ kind: "unresolved" });
        available = true;
        complete = false;
        await expect(publish()).resolves.toEqual({ kind: "unresolved" });
        complete = true;
        await rejectAmbiguousBodies(publish, { kind: "unresolved" });
        const marker = body;
        body = "human";
        await expect(publish()).resolves.toEqual({ kind: "unresolved" });
        body = marker;
        await expect(publish()).resolves.toMatchObject({ kind: "ready" });
        expect(await result()).toMatchObject({ kind: "ready" });
        expect(await human()).toBe(true);
        expect((await journal()).find((r) => r.id === row.id)?.prEvidence?.request).toMatchObject({
          number: 3,
          id: "500",
        });
        await expect(publish()).resolves.toMatchObject({ kind: "ready" });
        const { currentPinnedPublisher } = await import("@/server/task-state/effects/external");
        const { externalEffectRecoveryBlockedSql } =
          await import("@/server/task-state/effects/external-selection");
        const { hashTaskStatePayload } = await import("@/server/task-state/payload-hash");
        const anchor = fence.anchor;
        const blocked = async () =>
          (
            await db.execute<{ blocked: boolean }>(
              sql`select (${externalEffectRecoveryBlockedSql(sql`${resultRef.id}`, await currentPinnedPublisher(db, { taskId, effectKind: "result_publish" }))}) as blocked`,
            )
          ).rows[0]?.blocked;
        const key = {
          accountId,
          system: provider,
          projectId,
          integrationId: anchor.integrationId,
          credentialKey:
            "pinned-pr:" +
            hashTaskStatePayload([
              anchor.kind,
              anchor.integrationId,
              anchor.lifecycleRevision,
              anchor.accessRevision,
              anchor.slot,
            ]),
          workKind: "forge_publish:getPullRequest",
          blockedAt: new Date(),
          firstFailedAt: new Date(),
          episode: 1,
        };
        const scope = (remoteId: string) =>
          JSON.stringify(["pinned-pr", projectId, remoteId, anchor.repoUrl, anchor.forgeRepoId]);
        const causeId = ulid();
        await db
          .insert(externalFailureCauses)
          .values({ ...key, id: causeId, scopeKey: scope(a.id) });
        expect(await blocked()).toBe(false);
        await db
          .update(externalFailureCauses)
          .set({ scopeKey: scope(b.id) })
          .where(eq(externalFailureCauses.id, causeId));
        expect(await blocked()).toBe(true);
        const priorFrames = frames;
        await expect(result()).rejects.toThrow();
        expect(frames).toBe(priorFrames);
        const { clearExternalFailureCauses } = await import("@/server/external-failure");
        await clearExternalFailureCauses(
          db,
          { accountId, credentialKey: "user:transport" },
          "transport retry",
        );
        expect(await blocked()).toBe(true);
        await coverage(false);
        await coverage(true);
        expect(await blocked()).toBe(false);
        expect(await result()).toMatchObject({ kind: "ready" });
        const [initialPr] = await db
          .select()
          .from(artifacts)
          .where(and(eq(artifacts.taskId, taskId), eq(artifacts.type, "pr")));
        if (!initialPr) throw new Error("Missing first head");
        await db
          .update(artifacts)
          .set({
            refData: {
              ...initialPr.refData,
              excludedTagCi: { [source.headSha + ":20"]: { ci_release: "failure" } },
              ci_test: "success",
              merge_conflict: true,
            },
          })
          .where(eq(artifacts.id, initialPr.id));
        const [prior] = await db
          .select()
          .from(gitPushRequests)
          .where(eq(gitPushRequests.id, source.pushRequestId));
        if (!prior?.completedAt) throw new Error("Missing prior landing");
        const advanced = {
          ...source,
          pushRequestId: randomUUID(),
          headSha: "d".repeat(40),
          producer: { kind: "push" as const, effect: null },
        };
        status.headSha = advanced.headSha;
        await db.insert(gitPushRequests).values({
          ...prior,
          id: advanced.pushRequestId,
          origin: "manual",
          ownerEffectId: null,
          headSha: advanced.headSha,
          createdAt: new Date(prior.createdAt.getTime() + 1),
          completedAt: new Date(prior.completedAt.getTime() + 1),
        });
        const refresh = () => continuePinnedPublication(db, advanced);
        expect(await refresh()).toMatchObject({ kind: "ready" });
        expect(await refresh()).toMatchObject({ kind: "ready" });
        await expect(publish()).rejects.toThrow();
        const [updated] = await db.select().from(artifacts).where(eq(artifacts.id, initialPr.id));
        expect(updated?.refData.headSha).toBe(advanced.headSha);
        expect(updated?.refData.excludedTagCi).toEqual({
          [source.headSha + ":20"]: { ci_release: "failure" },
        });
        expect(updated?.refData.ci_test).toBeUndefined();
        expect(updated?.refData.merge_conflict).toBeUndefined();
        status.state = "merged";
        await expect(refresh()).resolves.toEqual({ kind: "terminal" });
        await expectOneArtifact();
        await restartProducer(advanced.headSha, false);
        expect(posts).toBe(1);
        if (gh) expect(mint).toHaveBeenCalled();
      } finally {
        sender.mockRestore();
        mint.mockRestore();
        await replicas?.close();
        for (const ws of peers) ws.terminate();
        await server.close();
      }
    },
    60000,
  );
  async function app(externalId: string, write = true, covered = true) {
    await seedApp(writer, accountId, externalId, write, covered);
  }

  it("rejects mismatched setup IDs and freshly denied PAT proofs", async () => {
    await create();
    vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => ({
      ...(await acceptRuntimeCommand(...args)),
      result: { ok: true, value: { gitProvider: "github", defaultBranch: "main", repoId: "42" } },
    }));
    await expect(probeRemote(reader.db, setup)).rejects.toThrow();
    nextProof = { repoUrl: REPO, resolve: () => Promise.resolve({ denied: "write_denied" }) };
    await expect(probeRemote(reader.db, setup)).rejects.toThrow();
  });

  it("does not promote a read-only App; a partial mint or a new rival never retries as PAT", async () => {
    const pat = await create();
    const ref = await attachRemote();
    await app("91", false);
    expect((await requireRemoteSelection(reader.db, ref)).anchor.integrationId).toBe(
      pat.integrationId,
    );
    await app("92");
    const { runtimeId } = await createTestRuntime(writer.db, { accountId });
    await connectTestRuntime(writer.db, runtimeId, {
      session: registerStubRuntimeSocket(runtimeId, ["repository-bound-reads-v1"]),
    });
    const mint = vi.spyOn(getForgeTokenMinter(), "mintInstallationToken").mockResolvedValue({
      token: "installation-test",
      expiresAt: new Date(Date.now() + 3600000),
      permissions: { metadata: "read", contents: "write" },
      repositoryIds: [41],
      repositorySelection: "selected",
    });
    try {
      await expect(probeRemote(reader.db, setup)).rejects.toThrow();
      expect(mint).toHaveBeenCalledWith(
        92,
        expect.objectContaining({
          repositoryIds: [41],
          fresh: true,
          permissions: { workflows: "write", contents: "write", metadata: "read" },
        }),
      );
      mint.mockResolvedValueOnce({
        token: "fresh-app",
        expiresAt: new Date(Date.now() + 3600000),
        permissions: { metadata: "read", contents: "write", workflows: "write" },
        repositoryIds: [41],
        repositorySelection: "selected",
      });
      const handle = await probeRemote(reader.db, setup);
      expect(lastRemoteDispatch().call[1]).toMatchObject({
        op: { type: "probe", expectedRepositoryId: "41" },
      });
      const prepared = await prepareRemoteCredential(reader.db, ref, "fetch");
      expect(prepared.credential.principal).toBe("github_app");
      expect(
        (await prepareRemoteCredential(reader.db, ref, "webhook_admin")).credential.principal,
      ).toBe("pat");
      await app("93");
      await expect(
        reader.db.transaction((tx) => confirmRemoteProbe(tx, setup, handle)),
      ).rejects.toThrow();
      await expect(renewRemoteCredential(reader.db, prepared)).rejects.toThrow();
    } finally {
      mint.mockRestore();
    }
  });

  it("holds existing nonmatches and excludes new competitors through commit", async () => {
    await create();
    await app("108", true, false);
    const handle = await probeRemote(reader.db, setup);
    const ref = await attachRemote();
    const { anchor } = await requireRemoteSelection(reader.db, ref);
    let insertion: Promise<void> | undefined;
    let edit: Promise<void> | undefined;
    await reader.db.transaction(async (tx) => {
      await lockRemoteCoverage(tx, accountId);
      await finishRemoteFence(tx, anchor);
      insertion = app("109");
      edit = holder
        .query(
          `UPDATE account_integrations SET coverage='[{"repoId":"41","key":"team/app","fullName":"team/app"}]' WHERE id='108'`,
        )
        .then(() => undefined);
      expect(await env.waitUntilBlocked(writer, { operation: insertion })).toContain(reader.pid);
      expect(await env.waitUntilBlocked(holder, { operation: edit })).toContain(reader.pid);
    });
    await Promise.all([insertion, edit]);
    await expect(
      reader.db.transaction((tx) => confirmRemoteProbe(tx, setup, handle)),
    ).rejects.toThrow();
    expect(await remoteConnections(reader.db, [ref])).toMatchObject([{ ready: false }]);
  });

  it("backs off a refresh owner before it needs its event FK; rechecks after atomic PAT to App switch", async () => {
    const pat = await create();
    const ref = await attachRemote();
    await app("121", true, false);
    await holder.query("BEGIN");
    try {
      await holder.query("SELECT id FROM account_integrations WHERE id='121' FOR UPDATE");
      await expect(
        reader.db.transaction((tx) => lockRemoteCoverage(tx, accountId)),
      ).rejects.toMatchObject({ cause: { code: "55P03" } });
      await holder.query(
        "INSERT INTO integration_change_events(account_id,integration_id,provider,kind,lifecycle_revision) VALUES ($1,'121','github_app','synced',1)",
        [accountId],
      );
      await holder.query(
        `UPDATE account_integrations SET coverage='[{"repoId":"41","key":"team/app","fullName":"team/app"}]' WHERE id='121'`,
      );
      await holder.query("UPDATE account_integrations SET health_error='invalid' WHERE id=$1", [
        pat.integrationId,
      ]);
      expect(await remoteConnections(reader.db, [ref])).toMatchObject([{ kind: "pat" }]);
      await holder.query("COMMIT");
      expect(await remoteConnections(reader.db, [ref])).toMatchObject([{ kind: "github_app" }]);
    } finally {
      await holder.query("ROLLBACK");
    }
  });

  it("refuses a replay after grant loss or during takeover before retaining keys", async () => {
    const pat = await create();
    await probeRemote(reader.db, setup);
    const { call, ctx, descriptor } = lastRemoteDispatch();
    const sent = vi.fn();
    if (
      !descriptor.args ||
      typeof descriptor.args !== "object" ||
      Array.isArray(descriptor.args) ||
      descriptor.args instanceof Date
    )
      throw new Error("Missing dispatch arguments");
    const immediate = { ...descriptor, args: { ...descriptor.args, nonWaiting: true } };
    const replay = () => executeDispatchPolicy(ctx, immediate, sent);
    await holder.query("BEGIN");
    try {
      await holder.query(
        "SELECT runtime_id FROM runtime_authority_gates WHERE runtime_id=$1 FOR UPDATE",
        [call[0]],
      );
      await expect(replay()).rejects.toThrow();
      await holder.query("SELECT id FROM account_keys WHERE account_id=$1 FOR UPDATE NOWAIT", [
        accountId,
      ]);
    } finally {
      await holder.query("ROLLBACK");
    }
    await writer.query("DELETE FROM account_integration_projects WHERE account_integration_id=$1", [
      pat.integrationId,
    ]);
    await expect(replay()).rejects.toThrow();
    expect(sent).not.toHaveBeenCalled();
  });
  async function setConflict(remoteId: string) {
    const revision = randomUUID();
    await writer.query(
      "UPDATE project_git_remotes SET repository_conflict_revision=$2 WHERE id=$1",
      [remoteId, revision],
    );
    return revision;
  }

  async function conflictRevision(remoteId: string) {
    const [row] = await writer.query<{ repository_conflict_revision: string | null }>(
      "SELECT repository_conflict_revision FROM project_git_remotes WHERE id=$1",
      [remoteId],
    );
    return row?.repository_conflict_revision;
  }

  function exactSetupMismatch(beforeAck?: () => Promise<void>) {
    vi.mocked(sendRuntimeCommand)
      .mockImplementationOnce(async (...args) => ({
        ...(await acceptRuntimeCommand(...args)),
        result: { ok: true, value: { gitProvider: "github", defaultBranch: "/", repoId: "42" } },
      }))
      .mockImplementationOnce(async (...args) => {
        expect(args[1]).toMatchObject({
          op: { type: "verifyGitPatRepository", expectedRepositoryId: "41" },
        });
        const ack = await acceptRuntimeCommand(...args);
        await beforeAck?.();
        return {
          ...ack,
          result: {
            ok: true,
            value: {
              denied: "repository_identity_mismatch",
              repositoryObservation: { gitProvider: "github", repoUrl: REPO, repoId: "42" },
            },
          },
        };
      });
  }

  it("settles an authenticated setup denial even when generic metadata disagrees (project setup)", async () => {
    await create();
    const ref = await attachRemote();
    exactSetupMismatch(async () => {
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM project_git_remotes WHERE id=$1 FOR SHARE", [
        ref.remoteId,
      ]);
    });
    const operation = remoteApi().probe(setup);
    const refused = expect(operation).rejects.toThrow();
    try {
      expect(await env.waitUntilBlocked(reader, { operation })).toContain(holder.pid);
      expect(await conflictRevision(ref.remoteId)).toBeNull();
    } finally {
      await holder.query("ROLLBACK");
    }
    await refused;
    expect(await conflictRevision(ref.remoteId)).toEqual(expect.any(String));
  });

  it("rejects foreign, missing, non-admin and deleting scopes without dispatch or disclosure", async () => {
    await create();
    const ref = await attachRemote();
    const revision = await setConflict(ref.remoteId);
    const input = await reviewed(ref);
    const api = remoteApi();
    const owner = { accountId, projectId: PROJECT };
    const signal = vi.spyOn(userSignals, "publishProjectChanged");
    vi.mocked(sendRuntimeCommand).mockClear();
    try {
      await expect(
        projectRemotesRouter.createCaller({ db: reader.db, session: null }).reverify(input),
      ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
      const forged = { ...input, actorUserId: "owner" };
      await expect(api.reverify(forged)).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
      await seedAccount(writer.db, { id: "foreign", slug: "foreign" });
      await writer.db.insert(users).values({
        id: "other-admin",
        email: "other-admin@fixtures.test",
        name: "Other administrator",
      });
      await writer.db.insert(members).values({
        id: "other-member",
        userId: "other-admin",
        organizationId: "foreign",
        role: "owner",
        createdAt: new Date(),
      });
      await expect(settingsCaller(reader.db, "other-admin").reverify(input)).rejects.toMatchObject(
        deniedRecovery,
      );
      await expect(api.reverify({ ...input, accountId: "foreign" })).rejects.toMatchObject(
        deniedRecovery,
      );
      await expect(api.reverify({ ...input, projectId: OTHER_PROJECT })).rejects.toMatchObject(
        deniedRecovery,
      );
      await expect(api.reverify({ ...input, remoteId: "missing" })).rejects.toMatchObject(
        deniedRecovery,
      );
      await writer.db.update(members).set({ role: "member" });
      await expect(api.reverify(input)).rejects.toMatchObject(deniedRecovery);
      const view = await api.get(owner);
      expect(view.remotes[0]).toMatchObject({
        conflicted: true,
        recoveryVersion: null,
        connection: { ready: false, sshReady: false },
      });
      for (const privateValue of [
        revision,
        input.recoveryVersion,
        TOKEN,
        "repositoryConflictRevision",
        "webhookSecret",
      ])
        expect(JSON.stringify(view)).not.toContain(privateValue);
      await writer.db.update(members).set({ role: "admin" });
      await writer.db.update(projects).set({ canvasDeletionStartedAt: new Date() });
      await expect(api.reverify(input)).rejects.toMatchObject(deniedRecovery);
      await writer.db.update(projects).set({ canvasDeletionStartedAt: null });
      await writer.db.update(accounts).set({ deletionStartedAt: new Date() });
      await expect(api.reverify(input)).rejects.toMatchObject(deniedRecovery);
      expect(await conflictRevision(ref.remoteId)).toBe(revision);
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
      expect(signal).not.toHaveBeenCalled();
    } finally {
      signal.mockRestore();
    }
  });

  async function appRecovery() {
    await app("90");
    const ref = await attachRemote();
    await setConflict(ref.remoteId);
    const input = await reviewed(ref);
    const { runtimeId } = await createTestRuntime(writer.db, { accountId });
    await connectTestRuntime(writer.db, runtimeId, {
      session: registerStubRuntimeSocket(runtimeId, ["repository-bound-reads-v1"]),
    });
    await storeIssuer();
    return { ref, input };
  }

  async function storeIssuer() {
    for (const key of GITHUB_APP_ENV_KEYS) vi.stubEnv(key, undefined);
    const issuer = FAKE_GITHUB_APP_CREDENTIALS;
    await storeGithubAppConversion(
      writer.db,
      {
        id: issuer.appId,
        slug: issuer.slug,
        name: issuer.slug,
        client_id: issuer.clientId,
        client_secret: issuer.clientSecret,
        webhook_secret: issuer.webhookSecret,
        pem: issuer.privateKey,
        html_url: "https://github.com/apps/unc-test",
        owner: { login: "team", type: "Organization" },
        permissions: {},
        events: [],
      },
      actorUserId,
    );
  }

  it.each(["demotion", "relay current"] as const)(
    "rechecks recovery after loading App credentials and before each token POST (%s)",
    async (race) => {
      const { ref, input } = await appRecovery();
      const loadCredentials = vi.fn(async () => {
        const credentials = await loadGithubAppCredentials(reader.db);

        if (race === "demotion") await writer.db.update(members).set({ role: "member" });
        return credentials;
      });
      const success = race === "relay current";
      const writes = vi.fn();
      if (success) {
        const send = vi.mocked(sendRuntimeCommand);
        const original = send.getMockImplementation();
        if (!original) throw new Error("Missing runtime mock");
        send.mockImplementationOnce(async (...args) => {
          const authority = args[3];
          const fence = args[6];
          if (!authority || !fence?.policy) throw new Error("Missing App probe dispatch fence");
          const descriptor = structuredClone(fence.policy);
          validateDispatchPolicy(descriptor);
          args[6] = async (dispatch) => {
            const write = () => {
              writes();
              dispatch();
            };
            await executeDispatchPolicy({ db: reader.db, authority }, descriptor, write);
          };
          return original(...args);
        });
      }
      const fetch = vi.fn((_url: string, init: RequestInit) => {
        if (typeof init.body !== "string") throw new Error("Missing token request body");
        expect(JSON.parse(init.body)).toMatchObject({ repository_ids: [41] });
        return Promise.resolve(
          Response.json(
            {
              token: "installation-test",
              expires_at: new Date(Date.now() + 3600000).toISOString(),
              permissions: { metadata: "read", contents: "write", workflows: "write" },
              repositories: [{ id: 41 }],
              repository_selection: "selected",
            },
            { status: 201 },
          ),
        );
      });
      const real = new InAppForgeTokenMinter({ loadCredentials, fetch });
      const mint = vi
        .spyOn(getForgeTokenMinter(), "mintInstallationToken")
        .mockImplementation(real.mintInstallationToken.bind(real));
      try {
        const operation = remoteApi().reverify(input);
        if (success) {
          await expect(operation).resolves.toEqual(verified);
          expect(await conflictRevision(ref.remoteId)).toBeNull();
          expect(sendRuntimeCommand).toHaveBeenCalledOnce();
          expect(writes).toHaveBeenCalledOnce();
        } else {
          await expect(operation).rejects.toMatchObject(deniedRecovery);
          expect(sendRuntimeCommand).not.toHaveBeenCalled();
          expect(await conflictRevision(ref.remoteId)).toEqual(expect.any(String));
        }
        expect(loadCredentials).toHaveBeenCalledOnce();
        expect(fetch).toHaveBeenCalledTimes(success ? 1 : 0);
      } finally {
        vi.unstubAllEnvs();
        mint.mockRestore();
      }
    },
  );

  const v35Id = ulid(),
    sshId = ulid(),
    legacyId = ulid(),
    prId = ulid();
  async function historicalBranch(branch = "unc/review/coordinator") {
    const ref = await attachRemote();
    const taskId = "historical";
    const artifactId = "branch-artifact";
    const sha = "a".repeat(40);
    const repository = { provider: "github" as const, host: "github.com", forgeRepoId: "41" };
    await writer.db.insert(tasks).values({
      id: taskId,
      slug: taskId,
      number: 1,
      projectId: PROJECT,
      remoteId: ref.remoteId,
      baseBranch: "main",
      createdBy: actorUserId,
      title: taskId,
      content: "",
      executionPolicy: {
        version: 1,
        startMode: "direct",
        planApproval: false,
        autonomous: false,
        deliveryCode: "required",
        resultRequirement: "required",
        retention: "standard",
        dormancy: "disabled",
      },
    });
    const agentConfig = { type: "claude" as const, model: "sonnet" as const };
    await writer.db.insert(roles).values({
      id: "coord",
      projectId: PROJECT,
      name: "coord",
      description: "",
      systemPrompt: "",
      agent: agentConfig,
    });
    const [agent] = await writer.db
      .insert(agents)
      .values({
        taskId,
        roleId: "coord",
        state: "idle",
        agentConfig,
        worktreePath: "test",
        branchName: branch,
        wireName: "coordinator",
      })
      .returning();
    if (!agent) throw new Error("Missing historical coordinator");
    const agentId = agent.id;
    const push = {
      id: "push-a",
      projectId: PROJECT,
      taskId,
      runtimeId: "historical-runtime",
      coordinatorAgentId: agentId,
      repoUrl: REPO,
      forgeRepoId: "41",
      gitProvider: "github" as const,
      defaultBranch: "main",
      branch,
      origin: "ssh" as const,
      state: "succeeded" as const,
      headSha: sha,
      timeoutSeconds: 60,
      deadlineAt: new Date(),
      completedAt: sql`now()`,
    };
    const v35ArtifactId = "manual-branch-artifact";
    const v35Sha = "b".repeat(40);
    await writer.db
      .insert(gitPushRequests)
      .values([{ ...push, id: "manual-push", origin: "manual", headSha: v35Sha }, push]);
    const artifact = {
      id: artifactId,
      taskId,
      projectId: PROJECT,
      agentId,
      type: "branch-pushed" as const,
      title: branch,
      refData: { branch, sha, repository },
    };
    await writer.db.insert(artifacts).values([
      {
        ...artifact,
        ...(await allocateProjectArtifactSerial(writer.db, taskId)),
        id: v35ArtifactId,
        refData: { branch, sha: v35Sha, repository },
      },
      { ...artifact, ...(await allocateProjectArtifactSerial(writer.db, taskId)) },
    ]);
    const event = { taskId, agentId, eventType: "ArtifactCreated", source: "system" as const };
    const payload = {
      type: "ArtifactCreated" as const,
      artifactType: "branch-pushed",
      title: branch,
      artifactId,
    };
    const stale = "https://stale.example/team/app/tree/not-the-branch";
    await writer.db.insert(events).values([
      { ...event, id: v35Id, payload: { ...payload, artifactId: v35ArtifactId, url: stale } },
      { ...event, id: sshId, payload },
      {
        ...event,
        id: legacyId,
        payload: {
          type: "ArtifactCreated",
          artifactType: "branch-pushed",
          title: branch,
          url: stale,
        },
      },
      {
        ...event,
        id: prId,
        payload: {
          type: "ArtifactCreated",
          artifactType: "pr",
          title: "PR",
          url: REPO + "/pull/1",
        },
      },
    ]);
    const api = taskRouter.createCaller(apiContext());
    const sidebar = { taskId, artifactId };
    const items = [sidebar, { taskId, eventId: v35Id }, { taskId, eventId: sshId }];
    const href = branchUrlFor("github", REPO, branch);
    const open = () => api.resolveHistoricalBranchLink(sidebar);
    async function checkAll(expected: string | null) {
      for (const item of items)
        expect(await api.resolveHistoricalBranchLink(item), JSON.stringify(item)).toBe(expected);
    }
    return { api, ref, sidebar, taskId, branch, href, open, checkAll, push, agentId };
  }

  async function commitHistory(source: "pat" | "app" = "pat") {
    const { api, ref, taskId, agentId, branch } = await historicalBranch();
    const { runtimeId } = await createTestRuntime(writer.db, { accountId });
    const spawnIncarnationId = randomUUID();
    const artifactId = "commit-history";
    const sha = "c".repeat(40);
    const verifiedOwner = { provider: "github" as const, forgeOrigin: ORIGIN, repositoryId: "41" };
    const snapshot = {
      kind: "git" as const,
      projectId: PROJECT,
      repoUrl: REPO,
      effectiveRepoUrl: REPO,
      verifiedOwner,
      gitProvider: "github" as const,
      defaultBranch: "main",
      readOnly: false,
    };
    await writer.db
      .update(agents)
      .set({
        runtimeId,
        turnIncarnationId: spawnIncarnationId,
        executionRepo: snapshot,
        executionProjectId: PROJECT,
      })
      .where(eq(agents.id, agentId));
    await writer.db.transaction(async (tx) => {
      await tx.insert(artifacts).values({
        ...(await allocateProjectArtifactSerial(tx, taskId)),
        id: artifactId,
        taskId,
        agentId,
        type: "commit",
        title: "history",
        refData: { sha, branch, message: "history" },
      });
      await tx.insert(events).values([
        {
          id: "000000000000000000000000K1",
          lifecycleSubjectKind: "agent",
          lifecycleAgentId: agentId,
          lifecycleTaskId: taskId,
          taskId,
          agentId,
          eventType: "CommitDetected",
          source: "runtime",
          payload: {
            type: "CommitDetected",
            agentId,
            runtimeId,
            executionGeneration: 0,
            spawnIncarnationId,
            sha,
            branch,
            message: "history",
            changedFileCount: 0,
          },
        },
        {
          id: "000000000000000000000000K2",
          taskId,
          agentId,
          eventType: "ArtifactCreated",
          source: "system",
          payload: {
            type: "ArtifactCreated",
            artifactType: "commit",
            artifactId,
            title: "history",
            url: OTHER_REPO + "/commit/" + sha,
          },
        },
      ]);
    });
    await writer.db.update(tasks).set({ cardChangeSeq: 1 }).where(eq(tasks.id, taskId));
    const input = { taskId, artifactId, projectId: PROJECT, remoteId: ref.remoteId, sha };
    const open = () => api.resolveHistoricalCommitLink(input);
    const { integrationId } = source === "app" ? await installHistoricalApp() : await create();
    return {
      api,
      input,
      agentId,
      open,
      integrationId,
      href: REPO + "/commit/" + sha,
      snapshot,
      spawnIncarnationId,
      runtimeId,
      branch,
    };
  }

  it("binds historical commit opens to the displayed SHA and exact retained launch", async () => {
    const { api, input, agentId, open, href, snapshot, spawnIncarnationId, runtimeId, branch } =
      await commitHistory();
    const sends = vi.mocked(sendRuntimeCommand);
    sends.mockClear();
    const eligible = async () =>
      (await api.artifactSlice({ projectId: PROJECT, taskId: input.taskId })).commitCandidates;
    expect(await eligible()).toEqual([input.artifactId]);
    const history = await api.loadPreviousSession({
      projectId: PROJECT,
      taskId: input.taskId,
      beforeEventId: "zzz",
      verbose: true,
    });
    const created = history.find((e) => e.id === "000000000000000000000000K2");
    expect(created?.payload).toMatchObject({ title: "history" });
    expect(created?.payload).not.toHaveProperty("url");
    expect(await api.resolveHistoricalCommitLink({ ...input, sha: "d".repeat(40) })).toBeNull();
    expect(sends).not.toHaveBeenCalled();
    expect(await open()).toBe(href);
    await writer.db
      .update(agents)
      .set({
        executionGeneration: 1,
        turnIncarnationId: randomUUID(),
        executionRepo: {
          ...snapshot,
          verifiedOwner: { ...snapshot.verifiedOwner, repositoryId: "42" },
        },
      })
      .where(eq(agents.id, agentId));
    sends.mockClear();
    expect(await open()).toBeNull();
    expect(await eligible()).toEqual([]);
    expect(sends).not.toHaveBeenCalled();
    await writer.db.insert(taskEffects).values({
      id: "historical-launch",
      effectKind: "runtime_spawn",
      target: String(agentId),
      originCycle: 1,
      taskId: input.taskId,
      agentId: String(agentId),
      executionGeneration: 0,
      spawnIncarnationId,
      runtimeId,
      state: "succeeded",
      payload: {
        requestId: "start",
        launch: {
          initialPrompt: "",
          adapterType: "claude",
          model: "sonnet",
          jwtRole: "coordinator",
          linkedRepos: [],
          gitConfig: {
            verifiedOwner: snapshot.verifiedOwner,
            repoUrl: REPO,
            worktree: { type: "Branch", branch, parentBranch: "main" },
            authScheme: null,
          },
        },
      },
    });
    expect(await eligible()).toEqual([input.artifactId]);
    expect(await open()).toBe(href);
    exactSetupMismatch();
    expect(await open()).toBeNull();
    expect(await conflictRevision(input.remoteId)).toEqual(expect.any(String));
    sends.mockClear();
    expect(await open()).toBeNull();
    expect(sends).not.toHaveBeenCalled();
  });

  it("holds the grant, original pin and reader throughout final historical commit evidence", async () => {
    const { open, href, input, integrationId } = await commitHistory();
    const authority = await import("@/server/git/source-authority");
    const read = authority.historicalCommitEvidence;
    const verify = vi.fn(async () => {
      for (const [table, column, id] of [
        ["account_integration_projects", "account_integration_id", integrationId],
        ["project_git_remotes", "id", input.remoteId],
        ["members", "id", "pat-admin-membership"],
        ["tasks", "id", input.taskId],
      ] as const) {
        await expect(
          writer.query(`SELECT 1 FROM ${table} WHERE ${column}=$1 FOR UPDATE NOWAIT`, [id]),
        ).rejects.toMatchObject({ code: "55P03" });
      }
    });
    const check = vi
      .spyOn(authority, "historicalCommitEvidence")
      .mockImplementationOnce(read)
      .mockImplementationOnce(async (...args) => {
        await verify();
        return read(...args);
      });
    try {
      expect(await open()).toBe(href);
      expect(verify).toHaveBeenCalledOnce();
    } finally {
      check.mockRestore();
    }
  });

  it("resolves historical sidebar and both event forms lazily, never from defaults or journal URLs", async () => {
    const { api, ref, taskId, branch, checkAll } = await historicalBranch("fix/retry+metrics");
    await checkAll(null);
    await create();
    const sibling = await writer.db.transaction((tx) =>
      insertProjectRemote(tx, {
        accountId,
        projectId: PROJECT,
        name: "sibling",
        repoUrl: OTHER_REPO,
        gitProvider: "github",
        origin: ORIGIN,
        defaultBranch: "main",
        forgeRepoId: "43",
        state: "attached",
      }),
    );
    await writer.db.transaction((tx) =>
      setDefaultProjectRemote(tx, { accountId, projectId: PROJECT, id: sibling.id }),
    );
    await writer.query(
      "INSERT INTO events(id,task_id,agent_id,event_type,source,payload) SELECT lpad(n::text,26,'0'),task_id,agent_id,event_type,source,payload FROM events CROSS JOIN generate_series(1,500) n WHERE id=$1",
      [v35Id],
    );
    const sends = vi.mocked(sendRuntimeCommand);
    sends.mockClear();
    const history = async () => {
      const rows = await api.loadPreviousSession({
        projectId: PROJECT,
        taskId,
        beforeEventId: "zzz",
        verbose: true,
      });
      expect(rows).toHaveLength(504);
      for (const row of rows) {
        if (row.id === prId) expect(row.payload).toMatchObject({ url: REPO + "/pull/1" });
        else {
          expect(row.payload).toMatchObject({ title: branch });
          expect(row.payload).not.toHaveProperty("url");
        }
      }
      expect(await api.listArtifacts({ taskId, projectId: PROJECT })).toMatchObject([
        { title: branch },
        { title: branch },
      ]);
    };
    await history();
    expect(await api.resolveHistoricalBranchLink({ taskId, eventId: legacyId })).toBeNull();
    expect(sends).not.toHaveBeenCalled();
    await checkAll(REPO + "/tree/fix/retry%2Bmetrics");
    expect(sends).toHaveBeenCalledTimes(6);
    exactSetupMismatch();
    expect(await api.resolveHistoricalBranchLink({ taskId, eventId: v35Id })).toBeNull();
    expect(await conflictRevision(ref.remoteId)).toEqual(expect.any(String));
    sends.mockClear();
    await checkAll(null);
    await history();
    expect(sends).not.toHaveBeenCalled();
    const [stored] = await writer.db.select().from(events).where(eq(events.id, v35Id));
    expect(stored?.payload).toMatchObject({
      url: "https://stale.example/team/app/tree/not-the-branch",
    });
    await writer.query(
      "UPDATE project_git_remotes SET state='retired',repository_conflict_revision=NULL WHERE id=$1",
      [ref.remoteId],
    );
    await writer.db.transaction((tx) =>
      insertProjectRemote(tx, {
        accountId,
        projectId: PROJECT,
        name: "origin",
        repoUrl: REPO,
        gitProvider: "github",
        origin: ORIGIN,
        defaultBranch: "main",
        forgeRepoId: "42",
        state: "attached",
      }),
    );
    await checkAll(null);
    expect(sends).not.toHaveBeenCalled();
  });

  it("limits the historical HTTP POST to one proof even with batched valid inputs", async () => {
    const { sidebar, href } = await historicalBranch();
    await create();
    const ctx = vi
      .spyOn(trpcContext, "createTRPCContext")
      .mockImplementation(() => Promise.resolve(apiContext()));
    const sends = vi.mocked(sendRuntimeCommand);
    sends.mockClear();
    const request = async (n: number) => {
      const paths = Array.from({ length: n }, () => "task.resolveHistoricalBranchLink");
      const res = await POST(
        new Request("http://localhost/api/trpc/" + paths.join(",") + "?batch=1", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(Object.fromEntries(paths.map((_, i) => [i, { json: sidebar }]))),
        }),
      );
      return jsonValueSchema.parse(await res.json());
    };
    try {
      expect(await request(8)).toEqual(
        Array.from({ length: 8 }, () => ({ result: { data: { json: null } } })),
      );
      expect(sends).not.toHaveBeenCalled();
      expect(await request(1)).toEqual([{ result: { data: { json: href } } }]);
      expect(sends).toHaveBeenCalledTimes(2);
    } finally {
      ctx.mockRestore();
    }
  });

  async function revokeReader() {
    await writer.db.delete(members).where(eq(members.userId, actorUserId));
  }

  function interceptRemoteSend(channel: "direct" | "relay", before?: () => Promise<void>) {
    const command = vi.mocked(sendRuntimeCommand);
    const original = command.getMockImplementation();
    if (!original) throw new Error("Missing provider fixture");
    const sent = vi.fn();
    command.mockImplementationOnce(async (...args) => {
      const authority = args[3],
        fence = args[6];
      if (!authority || !fence?.policy) throw new Error("Missing dispatch policy");
      const descriptor = structuredClone(fence.policy);
      args[6] = async (send) => {
        await before?.();
        const dispatch = () => {
          sent();
          send();
        };
        if (channel === "direct") await fence(dispatch);
        else {
          validateDispatchPolicy(descriptor);
          try {
            await executeDispatchPolicy({ db: reader.db, authority }, descriptor, dispatch);
          } catch (error) {
            if (!(error instanceof Error)) throw error;
            throw restoreRuntimeRelayError(error);
          }
        }
      };
      return original(...args);
    });
    return sent;
  }

  it.each([
    ["direct", "repository row held by a webhook"],
    ["relay", "repository row held by a webhook"],
    ["direct", "detach"],
    ["relay", "detach"],
    ["direct", "repository change"],
    ["relay", "repository change"],
  ] as const)("rechecks an ordinary repository read at %s send: %s", async (channel, change) => {
    const ref = await attachRemote();
    await create();
    const { runtimeId } = await createTestRuntime(writer.db, { accountId });
    await connectTestRuntime(writer.db, runtimeId, {
      session: registerStubRuntimeSocket(runtimeId, ["repository-bound-branches-v1"]),
    });
    expectedBranch = { repoUrl: REPO, branch: "main" };
    const provider = await createRemoteProvider(reader.db, ref);
    const held = change === "repository row held by a webhook";
    const before = vi.fn(async () => {
      await holder.query("begin");
      await holder.query("select id from projects where id=$1 for share", [PROJECT]);
      if (held) {
        // Stronger than every lock a delivery or a hook upgrade takes.
        await holder.query("select id from project_git_remotes where id=$1 for update", [
          ref.remoteId,
        ]);
        return;
      }
      await holder.query(
        change === "detach"
          ? "update project_git_remotes set state='retired', is_default=false where id=$1"
          : "update project_git_remotes set forge_repo_id='43' where id=$1",
        [ref.remoteId],
      );
      await holder.query("commit");
    });
    const sent = interceptRemoteSend(channel, before);
    try {
      const read = provider.checkBranch("main");
      if (held) await expect(read).resolves.toEqual({ exists: true });
      else await expect(read).rejects.toMatchObject({ name: "CoverageChangedError" });
    } finally {
      await holder.query("rollback");
    }
    expect(before).toHaveBeenCalledOnce();
    expect(sent).toHaveBeenCalledTimes(held ? 1 : 0);
  });

  it("checks historical reader at relay send and rejects a revoked viewer", async () => {
    const { open, ref } = await historicalBranch();
    await create();
    const before = vi.fn(revokeReader);
    const sent = interceptRemoteSend("relay", before);
    expect(await open()).toBeNull();
    expect(before).toHaveBeenCalledOnce();
    expect(sent).not.toHaveBeenCalled();
    const sends = vi.mocked(sendRuntimeCommand);
    sends.mockClear();
    await expect(open()).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(sends).not.toHaveBeenCalled();
    expect(await conflictRevision(ref.remoteId)).toBeNull();
  });

  async function appHistory() {
    const history = await historicalBranch();
    await installHistoricalApp();
    return history;
  }

  async function installHistoricalApp() {
    await app("90");
    await writer.db
      .update(accountIntegrations)
      .set({ accessMode: "selected_projects" })
      .where(eq(accountIntegrations.id, "90"));
    await writer.db
      .insert(accountIntegrationProjects)
      .values({ accountId, accountIntegrationId: "90", projectId: PROJECT });
    const { runtimeId } = await createTestRuntime(writer.db, { accountId });
    await connectTestRuntime(writer.db, runtimeId, {
      session: registerStubRuntimeSocket(runtimeId, ["repository-bound-reads-v1"]),
    });
    await writer.db.insert(instanceSettings).values({
      key: "github_app",
      value: {
        appId: 4242,
        slug: "unc-test",
        name: "App",
        clientId: "Iv1.test",
        ownerLogin: "team",
        ownerType: "Organization",
        htmlUrl: "https://github.com/apps/unc-test",
        permissions: {},
        events: [],
        createdByUserId: actorUserId,
        createdAt: new Date().toISOString(),
        clientSecretCiphertext: "as1.synthetic",
        privateKeyCiphertext: "as1.synthetic",
        webhookSecretCiphertext: null,
      },
    });
    return { integrationId: "90" };
  }

  // Keep the App signer, production DNS/body preparation, Undici and dispatch
  // guards. Substitute only fixture credentials and a local token endpoint.
  async function withMintServer(
    status: (count: number) => number,
    run: (posts: () => number) => Promise<void>,
    prepare?: (attempt: number) => Promise<void>,
    stored = false,
  ) {
    let posts = 0,
      attempts = 0;
    const server = createServer((req, res) => {
      req.resume();
      const code = status(++posts);
      res.writeHead(code, {
        "Content-Type": "application/json",
        Date: new Date(Date.now() + posts * 120_000).toUTCString(),
      });
      res.end(
        JSON.stringify({
          token: "installation-test",
          expires_at: new Date(Date.now() + 3600000).toISOString(),
          permissions: { metadata: "read", contents: "write", workflows: "write" },
          repository_selection: "selected",
          repositories: [{ id: 41 }],
        }),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Missing fixture server");
    const local = "mint.test";
    const original = network.publicFetch;
    const transport = vi.spyOn(network, "publicFetch").mockImplementation((input, init, options) =>
      original("http://" + local + ":" + String(addr.port) + new URL(input).pathname, init, {
        ...options,
        httpsOnly: false,
        privateHostAllowlist: [{ hostname: local, cidrs: ["127.0.0.0/8"] }],
      }),
    );
    const minter = new InAppForgeTokenMinter(
      stored
        ? { db: reader.db }
        : {
            loadCredentials: () => Promise.resolve(FAKE_GITHUB_APP_CREDENTIALS),
          },
    );
    const mint = vi
      .spyOn(getForgeTokenMinter(), "mintInstallationToken")
      .mockImplementation(minter.mintInstallationToken.bind(minter));
    mintLookup.mockImplementation(async () => {
      await prepare?.(++attempts);
      return [{ address: "127.0.0.1", family: 4 }];
    });
    try {
      await run(() => posts);
    } finally {
      mintLookup.mockReset();
      mint.mockRestore();
      transport.mockRestore();
      server.closeAllConnections();
      server.close();
    }
  }

  it("hosted App provider reports unsent contention at definition mint fence", async () => {
    const ref = await attachRemote();
    await app("90");
    const { runtimeId } = await createTestRuntime(writer.db, { accountId });
    await connectTestRuntime(writer.db, runtimeId, {
      session: registerStubRuntimeSocket(runtimeId, ["repository-bound-reads-v1"]),
    });
    const provider = await createRemoteProvider(reader.db, ref);
    const gate = makeGate();
    await withMintServer(
      () => 200,
      async (posts) => {
        const running = provider.branchRules("main");
        try {
          await awaitGateBeforeSettle(gate, running, "ordinary mint DNS");
          await holder.db.transaction(async (tx) => {
            await tx.execute(sql`select id from account_integrations where id='90' for update`);
            gate.release();
            await expect(running).rejects.toMatchObject({
              name: "UnsentDispatchContentionError",
              contentionKind: "55P03",
            });
          });
        } finally {
          gate.release();
        }
        expect(posts()).toBe(0);
        expect(sendRuntimeCommand).not.toHaveBeenCalled();
        expect(await writer.db.$count(externalFailureCauses)).toBe(0);
      },
      async (attempt) => {
        if (attempt !== 1) return;
        gate.arrive();
        await gate.released;
      },
    );
  });

  const reload = {
    code: "CONFLICT",
    message: "Repository setup changed. Reload and verify again.",
  };
  async function branchEdit(source: "pat" | "app" | "gitlab", branch = "stable/v2") {
    await attachRemote(GITLAB_SIBLING, "42");
    const repoUrl = source === "gitlab" ? GITLAB_REPO : REPO;
    expectedBranch = { repoUrl, branch };
    const ref = await attachRemote(repoUrl);
    if (source !== "app") await create(source === "gitlab" ? "gitlab" : "github");
    else {
      await app("90");
      await writer.db
        .update(accountIntegrations)
        .set({ accessMode: "selected_projects" })
        .where(eq(accountIntegrations.id, "90"));
      await writer.db
        .insert(accountIntegrationProjects)
        .values({ accountId, accountIntegrationId: "90", projectId: PROJECT });
      await storeIssuer();
    }
    const { runtimeId } = await createTestRuntime(writer.db, { accountId });
    await connectTestRuntime(writer.db, runtimeId, {
      session: registerStubRuntimeSocket(runtimeId, [
        "repository-bound-branches-v1",
        "repository-bound-reads-v1",
        "branch-rule-credentials-v1",
        GITHUB_BRANCH_POLICY_EVIDENCE_CAPABILITY,
        "settings-branch-proof-v1",
      ]),
    });
    const target = { accountId, projectId: PROJECT, id: ref.remoteId };
    const api = remoteApi();
    const { version } = await api.get({ accountId, projectId: PROJECT });
    const save = () => api.updateBranch({ ...ref, version, defaultBranch: branch });
    const switchDefault = () => writer.db.transaction((tx) => setDefaultProjectRemote(tx, target));
    const read = () => readProjectRemote(writer.db, target);
    vi.mocked(sendRuntimeCommand).mockClear();
    return { ref, target, read, save, switchDefault };
  }

  /** A Settings refresh of the default `main` and of `release/v2`, both saved as signed. */
  async function ruleRefresh(source: "pat" | "app") {
    const { ref } = await branchEdit(source);
    await writer.db.insert(projectBranchRules).values(
      ["main", "release/v2"].map((branch) => ({
        projectId: PROJECT,
        remoteId: ref.remoteId,
        repoUrl: REPO,
        gitProvider: "github" as const,
        branch,
        requiresSignedCommits: true,
        checkedAt: new Date("2026-01-01T00:00:00Z"),
      })),
    );
    return {
      refresh: () => remoteApi().refreshBranchRules(ref),
      rules: async () =>
        Object.fromEntries(
          (
            await writer.db
              .select()
              .from(projectBranchRules)
              .where(eq(projectBranchRules.remoteId, ref.remoteId))
          ).map((row) => [row.branch, row.requiresSignedCommits]),
        ),
    };
  }

  it.each([
    ["member", "the first token request", 1],
    ["member", "the evidence token request", 2],
    ["issuer", "the next branch's token request", 3],
  ] as const)("stops a rule refresh on %s loss before %s", async (loss, _boundary, lostAt) => {
    try {
      const f = await ruleRefresh("app");
      await withMintServer(
        // Tokens without Administration read leave each read undecided and unsent.
        () => 200,
        async (posts) => {
          await expect(f.refresh()).resolves.toEqual({
            unread: lostAt === 3 ? ["main"] : [],
            stopped: loss === "member" ? "member" : "changed",
          });
          expect(posts()).toBe(lostAt - 1);
          expect(sendRuntimeCommand).not.toHaveBeenCalled();
          expect(await f.rules()).toEqual({ main: true, "release/v2": true });
        },
        async (attempt) => {
          if (attempt !== lostAt) return;
          if (loss === "member") await revokeReader();
          else
            await writer.db.delete(instanceSettings).where(eq(instanceSettings.key, "github_app"));
        },
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(["accounts", "projects"] as const)(
    "refuses a rule refresh as busy while another writer holds its %s row",
    async (table) => {
      const f = await ruleRefresh("pat");
      await holder.query("begin");
      try {
        await holder.query(`select id from ${table} where id=$1 for update`, [
          table === "accounts" ? accountId : PROJECT,
        ]);
        await expect(f.refresh()).rejects.toMatchObject({
          code: "CONFLICT",
          message: "busy, try again",
        });
      } finally {
        await holder.query("rollback");
      }
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
      expect(await f.rules()).toEqual({ main: true, "release/v2": true });
    },
  );

  it.each(["direct", "relay"] as const)(
    "a rule refresh skips a branch whose %s send finds the account busy and reads the next",
    async (channel) => {
      const f = await ruleRefresh("pat");
      // The reservation shares the account; only the send needs it exclusively.
      const sent = interceptRemoteSend(channel, async () => {
        await holder.query("begin");
        await holder.query("select id from accounts where id=$1 for share", [accountId]);
      });
      vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
        await holder.query("rollback");
        return {
          ...(await acceptRuntimeCommand(...args)),
          result: { ok: true, value: { requiresSignedCommits: false } },
        };
      });
      try {
        await expect(f.refresh()).resolves.toEqual({ unread: ["main"], stopped: null });
      } finally {
        await holder.query("rollback");
      }
      expect(sent).not.toHaveBeenCalled();
      expect(vi.mocked(sendRuntimeCommand).mock.calls.map(([, command]) => command)).toMatchObject([
        { op: { type: "branch_rules", branch: "main" } },
        { op: { type: "branch_rules", branch: "release/v2" } },
      ]);
      expect(await f.rules()).toEqual({ main: true, "release/v2": false });
    },
  );

  it.each(["member", "project"] as const)(
    "keeps the cleared default and says why a relayed rule read was refused: %s",
    async (loss) => {
      const f = await ruleRefresh("pat");
      vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => ({
        ...(await acceptRuntimeCommand(...args)),
        result: { ok: true, value: { requiresSignedCommits: false } },
      }));
      const lose = vi.fn(async () => {
        if (loss === "member") await revokeReader();
        else
          await writer.db
            .update(projects)
            .set({ canvasDeletionStartedAt: new Date() })
            .where(eq(projects.id, PROJECT));
      });
      const sent = interceptRemoteSend("relay", lose);
      await expect(f.refresh()).resolves.toEqual({
        unread: [],
        stopped: loss === "member" ? "member" : "changed",
      });
      expect(lose).toHaveBeenCalledOnce();
      expect(sent).not.toHaveBeenCalled();
      expect(await f.rules()).toEqual({ main: false, "release/v2": true });
    },
  );

  it("prevents a stale settings token POST after admission: issuer", async () => {
    const signal = vi.spyOn(userSignals, "publishProjectChanged");
    try {
      const f = await branchEdit("app");
      const gate = makeGate();
      await withMintServer(
        () => 200,
        async (posts) => {
          const operation = f.save();
          try {
            await awaitGateBeforeSettle(gate, operation, "settings token DNS");

            await writer.db.delete(instanceSettings).where(eq(instanceSettings.key, "github_app"));
          } finally {
            gate.release();
          }
          await expect(operation).rejects.toThrow();
          expect(posts()).toBe(0);
          expect(sendRuntimeCommand).not.toHaveBeenCalled();
          expect(await f.read()).toMatchObject({ defaultBranch: "main" });
          expect(signal).not.toHaveBeenCalled();
        },
        async (attempt) => {
          if (attempt !== 1) return;
          gate.arrive();
          await gate.released;
        },
      );
    } finally {
      signal.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it.each([
    ["app", "grant", "send"],
    ["app", "issuer", "send"],
    ["gitlab", "grant", "reply"],
  ] as const)("fences %s settings proof on %s loss at %s", async (source, loss, boundary) => {
    const signal = vi.spyOn(userSignals, "publishProjectChanged");
    try {
      const f = await branchEdit(source);
      const revoke = vi.fn(async () => {
        if (loss === "issuer")
          await writer.db.delete(instanceSettings).where(eq(instanceSettings.key, "github_app"));
        else {
          const removed = await writer.db
            .delete(accountIntegrationProjects)
            .where(eq(accountIntegrationProjects.projectId, PROJECT))
            .returning();
          expect(removed).toHaveLength(1);
        }
      });
      const run = async () => {
        const gate = makeGate();
        if (boundary === "reply") probeReply = gate;
        const sent = interceptRemoteSend("relay", boundary === "send" ? revoke : undefined);
        const operation = f.save();
        if (boundary === "reply") {
          try {
            await awaitGateBeforeSettle(gate, operation, "positive branch reply");
            await revoke();
          } finally {
            gate.release();
          }
        }
        await expect(operation).rejects.toMatchObject(reload);
        expect(revoke).toHaveBeenCalledOnce();
        expect(sent).toHaveBeenCalledTimes(boundary === "send" ? 0 : 1);
        expect(await f.read()).toMatchObject({ defaultBranch: "main" });
        expect(signal).not.toHaveBeenCalled();
      };
      if (source === "app")
        await withMintServer(
          () => 200,
          async (posts) => {
            await run();
            expect(posts()).toBe(1);
          },
        );
      else await run();
    } finally {
      signal.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("rejects settings proof on deadline after physical dispatch", async () => {
    const f = await branchEdit("pat");
    const signal = vi.spyOn(userSignals, "publishProjectChanged");
    const now = Date.now();
    const advance = await installReadClock(now);
    const gate = makeGate();
    probeReply = gate;
    const sent = interceptRemoteSend("relay");
    const operation = f.save();
    try {
      try {
        await awaitGateBeforeSettle(gate, operation, "branch response");
        expect(sent).toHaveBeenCalledOnce();
        await advance(now + 120001);
        expect((await remoteConnections(reader.db, [f.ref]))[0]).toMatchObject({
          ready: true,
          kind: "pat",
        });
      } finally {
        gate.release();
      }
      await expect(operation).rejects.toMatchObject({
        code: "CONFLICT",
      });
      expect(await f.read()).toMatchObject({ defaultBranch: "main" });
      expect(signal).not.toHaveBeenCalled();
    } finally {
      signal.mockRestore();
    }
  });

  it("rechecks recovery after held token DNS (skew retry)", async () => {
    const { ref, input } = await appRecovery();
    const gate = makeGate();
    try {
      await withMintServer(
        (n) => (n === 1 ? 401 : 200),
        async (posts) => {
          const operation = remoteApi().reverify(input);
          try {
            await awaitGateBeforeSettle(gate, operation, "recovery token DNS");
            await writer.db.update(members).set({ role: "member" });
          } finally {
            gate.release();
          }
          await expect(operation).rejects.toMatchObject(deniedRecovery);
          expect(posts()).toBe(1);
          expect(sendRuntimeCommand).not.toHaveBeenCalled();
          expect(await conflictRevision(ref.remoteId)).toEqual(expect.any(String));
        },
        async (attempt) => {
          if (attempt !== 2) return;
          gate.arrive();
          await gate.released;
        },
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([200, 421])(
    "dispatches exactly one recovery token POST through publicFetch on HTTP %i",
    async (status) => {
      const { ref, input } = await appRecovery();
      try {
        await withMintServer(
          (n) => (n === 1 ? status : 200),
          async (posts) => {
            const operation = remoteApi().reverify(input);
            if (status === 200) {
              await expect(operation).resolves.toEqual(verified);
              expect(await conflictRevision(ref.remoteId)).toBeNull();
            } else {
              await expect(operation).rejects.toMatchObject(unresolved);
              expect(await conflictRevision(ref.remoteId)).toEqual(expect.any(String));
            }
            expect(posts()).toBe(1);
            expect(sendRuntimeCommand).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
          },
        );
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it("rechecks historical grant during held DNS before a token POST", async () => {
    const { open } = await appHistory();
    const gate = makeGate();
    await withMintServer(
      () => 200,
      async (posts) => {
        const pending = open();
        try {
          await awaitGateBeforeSettle(gate, pending, "token DNS");

          await writer.db
            .delete(accountIntegrationProjects)
            .where(eq(accountIntegrationProjects.accountIntegrationId, "90"));
        } finally {
          gate.release();
        }
        expect(await pending).toBeNull();
        expect(posts()).toBe(0);
      },
      async () => {
        gate.arrive();
        await gate.released;
      },
    );
  });

  it("bounds historical App proof at four physical POSTs and two probes with both retries", async () => {
    const { open, href } = await appHistory();
    const sends = vi.mocked(sendRuntimeCommand);
    sends.mockClear();
    sends.mockImplementationOnce(async (...args) => ({
      ...(await acceptRuntimeCommand(...args)),
      result: { ok: false, error: { class: "unauthorized", message: "retry" } },
    }));
    await withMintServer(
      (n) => (n % 2 ? 401 : 200),
      async (posts) => {
        expect(await open()).toBe(href);
        expect(posts()).toBe(4);
        expect(sends).toHaveBeenCalledTimes(2);
      },
    );
  });

  async function seedRecoveryGroupBot(host?: string) {
    const bot = await seedGitlabBot(writer.db, {
      host,
      accountId,
      botUserId: "100",
      memberships: [{ kind: "group", path: "team", accessLevel: 30, membershipExpiresAt: null }],
    });
    await proveBotWriteAccess(writer.db, bot);
    const { runtimeId } = await createTestRuntime(writer.db, { accountId });
    await connectTestRuntime(writer.db, runtimeId, {
      session: registerStubRuntimeSocket(runtimeId, ["repository-bound-reads-v1"]),
    });
  }

  it("requires request-local current link evidence and waits only to settle a contrary observation", async () => {
    const ref = await attachRemote();
    const taskId = "historical";
    await writer.db.insert(tasks).values({
      id: taskId,
      slug: taskId,
      number: 1,
      projectId: PROJECT,
      remoteId: ref.remoteId,
      baseBranch: "main",
      createdBy: actorUserId,
      title: taskId,
      content: "",
      executionPolicy: {
        version: 1,
        startMode: "direct",
        planApproval: false,
        autonomous: false,
        deliveryCode: "required",
        resultRequirement: "required",
        retention: "standard",
        dormancy: "disabled",
      },
    });
    const frozen = { gitProvider: "github" as const, repoUrl: REPO, repoId: "41" };
    const read = () =>
      currentHistoricalRepositorySource(
        reader.db,
        { ...ref, taskId, userId: actorUserId, membershipId: "pat-admin-membership" },
        frozen,
      );
    await expect(read()).resolves.toBeNull(); // no current proof
    await create();
    await expect(read()).resolves.toEqual(frozen);

    const sendCommand = vi.mocked(sendRuntimeCommand);
    for (const channel of ["direct", "relay"] as const) {
      const sent = interceptRemoteSend(channel);
      await expect(read(), channel).resolves.toEqual(frozen);
      expect(sent, channel).toHaveBeenCalledOnce();
      for (const query of [
        "SELECT id FROM accounts WHERE id=$1 FOR UPDATE",
        "SELECT id FROM account_keys WHERE account_id=$1 FOR UPDATE",
        "SELECT g.runtime_id FROM runtime_authority_gates g JOIN runtimes r ON r.id=g.runtime_id WHERE r.account_id=$1 FOR UPDATE OF g",
        "SELECT id FROM runtimes WHERE account_id=$1 FOR UPDATE",
      ]) {
        await holder.query("BEGIN");
        await holder.query(query, [accountId]);
        const blockedSend = interceptRemoteSend(channel);
        const commandCount = sendCommand.mock.calls.length;
        const operation = read();
        try {
          const outcome = await Promise.race([
            operation,
            env.waitUntilBlocked(reader, { operation }).then(
              () => "blocked",
              () => operation,
            ),
          ]);
          expect(outcome, `${channel}: ${query}`).toBeNull();
          expect(blockedSend, channel).not.toHaveBeenCalled();
          expect(sendCommand.mock.calls.length - commandCount, channel).toBe(1);
        } finally {
          await holder.query("ROLLBACK");
          await operation;
        }
      }
    }

    for (const [sql, id] of [
      ["SELECT id FROM tasks WHERE id=$1 FOR UPDATE", taskId],
      ["SELECT id FROM project_git_remotes WHERE id=$1 FOR SHARE", ref.remoteId],
      ["SELECT id FROM accounts WHERE id=$1 FOR UPDATE", accountId],
    ] as const) {
      let lockHeld = false;
      nextProof = {
        repoUrl: REPO,
        resolve: async (proof) => {
          await holder.query("BEGIN");
          await holder.query(sql, [id]);
          lockHeld = true;
          return proof;
        },
      };
      const operation = read();
      try {
        const outcome = await Promise.race([
          operation,
          env.waitUntilBlocked(reader, { operation }).then(
            () => "blocked",
            () => operation,
          ),
        ]);
        expect(lockHeld).toBe(true);
        expect(outcome).toBeNull();
      } finally {
        await holder.query("ROLLBACK");
        await operation;
      }
    }
    await expect(read()).resolves.toEqual(frozen);
    const sibling = await writer.db.transaction((tx) =>
      insertProjectRemote(tx, {
        accountId,
        projectId: OTHER_PROJECT,
        repoUrl: REPO,
        gitProvider: "github",
        origin: ORIGIN,
        defaultBranch: "main",
        forgeRepoId: "43",
        state: "attached",
      }),
    );
    nextProof = {
      repoUrl: REPO,
      resolve: async (proof) => {
        await holder.query("BEGIN");
        await holder.query("SELECT id FROM project_git_remotes WHERE id=$1 FOR SHARE", [
          sibling.id,
        ]);
        return proof;
      },
    };
    const exactA = read();
    try {
      expect(await env.waitUntilBlocked(reader, { operation: exactA })).toContain(holder.pid);
    } finally {
      await holder.query("ROLLBACK");
      await exactA;
    }
    await expect(exactA).resolves.toEqual(frozen);
    expect(await conflictRevision(sibling.id)).toEqual(expect.any(String));
    expect(await conflictRevision(ref.remoteId)).toBeNull();

    exactSetupMismatch(async () => {
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM project_git_remotes WHERE id=$1 FOR SHARE", [
        ref.remoteId,
      ]);
    });
    const exactB = read();
    try {
      expect(await env.waitUntilBlocked(reader, { operation: exactB })).toContain(holder.pid);
      expect(await conflictRevision(ref.remoteId)).toBeNull();
    } finally {
      await holder.query("ROLLBACK");
      await exactB;
    }
    await expect(exactB).resolves.toBeNull();
    expect(await conflictRevision(ref.remoteId)).toEqual(expect.any(String));
  });
});

describePostgres("starting a pinned task", () => {
  /** One task that `task.startTask` can start on the `starter` session. */
  async function startFixture() {
    const env = await createPostgresTestEnv({ label: "start_lock_waits", schema: { kind: "app" } });
    const holder = await env.session("start-holder");
    const starter = await env.session("starter");
    const s = await scaffoldTask(holder.db, {
      taskStatus: "created",
      coordinatorState: "unknown",
      withWorker: false,
    });
    await holder.db
      .update(agents)
      .set({ lastLifecycleEventId: null })
      .where(eq(agents.id, s.coordinator.id));
    await holder.db.delete(events).where(eq(events.lifecycleAgentId, s.coordinator.id));
    await holder.db.delete(agents).where(eq(agents.id, s.coordinator.id));
    const { runtimeId } = await createTestRuntime(holder.db, {
      accountId: s.accountId,
      availableAdapters: [{ id: "claude", name: "Claude", models: [{ efforts: [], id: "opus" }] }],
    });
    const capabilities = [...REPOSITORY_BOUND_PROVISION_CAPABILITIES];
    await holder.db.update(runtimes).set({ capabilities }).where(eq(runtimes.id, runtimeId));
    await connectTestRuntime(holder.db, runtimeId, {
      session: registerStubRuntimeSocket(runtimeId, capabilities),
    });
    const [task] = await holder.db.select().from(tasks).where(eq(tasks.id, s.taskId));
    const command = {
      projectId: s.projectId,
      taskId: s.taskId,
      adapterType: "claude" as const,
      model: "opus",
      runtimeId,
      expectedCardChangeSeq: must(task?.cardChangeSeq, "saved card"),
      ...(await actionCredentials(holder.db, s.taskId, "start_task")),
    };
    const caller = taskRouter.createCaller(taskActionsContext(starter.db, s.userId, s.accountId));
    const sent: string[] = [];
    vi.mocked(sendRuntimeCommand).mockImplementation((...args) => {
      const [, body] = args;
      sent.push(body.type === "ProviderOp" ? body.op.type : body.type);
      return acceptRuntimeCommand(...args);
    });
    return {
      env,
      holder,
      starter,
      sent,
      start: () => caller.startTask(command),
      agents: () => holder.db.$count(agents, eq(agents.taskId, s.taskId)),
      effects: async () => {
        const rows = await holder.db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.taskId, s.taskId));
        return rows.map((e) => e.effectKind);
      },
      holdTask: async () => {
        await holder.query("begin");
        await holder.query("select id from tasks where id=$1 for update", [s.taskId]);
      },
    };
  }

  describe("start with a busy row", () => {
    let f: Awaited<ReturnType<typeof startFixture>>;
    let clock: ReturnType<typeof useFakeContentionClock>;
    beforeEach(() => {
      vi.stubEnv("E2E_DB", "postgres");
      clock = useFakeContentionClock();
    });
    afterEach(async () => {
      await flushBackgroundWork();
      clock.restore();
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      await f.env.destroy();
    });

    it("gives up a wait for the task row and starts once it is released", async () => {
      f = await startFixture();
      await f.holdTask();
      clock.sleep.mockImplementationOnce(async () => {
        await f.holder.query("rollback");
      });
      // Only the start's own lock timeout can end the first wait.
      await f.start();
      expect(clock.sleep).toHaveBeenCalledOnce();
      expect(await f.effects()).toEqual(["runtime_spawn"]);
      expect(f.sent).not.toContain("checkBranch");
    });

    it("asks the user to try again while the task row stays held", async () => {
      f = await startFixture();
      await f.starter.query("set lock_timeout='50ms'");
      await f.holdTask();
      try {
        await expect(f.start()).rejects.toMatchObject({
          code: "CONFLICT",
          message: "busy, try again",
        });
      } finally {
        await f.holder.query("rollback");
      }
      expect(await f.effects()).toEqual([]);
      expect(await f.agents()).toBe(0);
      expect(f.sent).not.toContain("SpawnAgent");
      // The same browser command is still open.
      await f.start();
      expect(await f.effects()).toEqual(["runtime_spawn"]);
    });
  });
});
