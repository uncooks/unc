import { allocateProjectArtifactSerial } from "@/server/artifacts/project-serial";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool, type PoolClient, type QueryConfig, type QueryResult } from "pg";
import { lockAccountDeletionAuthority } from "@/server/db/account-deletion-authority";
import { lockGitCoverageChange } from "@/server/git/coverage-gates";
import { seedGithubAppInstallationFixture } from "@/server/integrations/github-app-e2e-fixtures";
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
import { createForgeMachineJobs } from "@/server/integrations/forge/machine-jobs";
import { executeDueWorkItem as executeMachine } from "@/server/scheduler/due-work";
import { derivedWireCommandId } from "@/server/runtime/derived-command-id";
import { retryPushId } from "@/server/engine/persisted-push";
import { proofOwners, signedHints } from "@/server/integrations/forge/ci-gitlab";
import { accountGithubAppRouter } from "@/server/trpc/routers/account-github-app";
import { registerUserSubscriber } from "@/server/ui/user-hub";
import { parseUserSignalJson } from "@/lib/user-event-wire";
import {
  cancelHistoricalBranchOpensForProject,
  setHistoricalCommitSocket,
  startHistoricalBranchOpen,
} from "@/lib/historical-branch-open";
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
import { recoverTerminalRequest, pinnedBody } from "@/server/engine/results/pinned-request";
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
import { continuePinnedPublication } from "@/server/engine/push";
import { insertPendingEffect, loadBaselineLifecycleEvent } from "../helpers/postgres-task-state";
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
import { recordRepositoryObservations } from "@/server/git/repository-conflict";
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
import { readPinnedArtifactCi } from "@/server/integrations/forge/ci-readiness";
import { readPinnedReviewReadiness } from "@/server/engine/review-readiness";
import {
  GITLAB_CI_PROOF,
  SCOPED_GITLAB_CI,
  PINNED_GITLAB_CI,
  PINNED_START_BRANCH_CHECK_CAPABILITY,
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
import { withForgeRemotePublication } from "@/server/integrations/forge/remote-publication";
import { createLoop } from "@/server/integrations/routing/loop-publication";
import { prepareLoopCreation } from "@/server/integrations/routing/metadata-authority";
import { projectMembers, taskInputMailbox } from "@/server/db/schema";
import { seedSubmittedResult } from "../helpers/result-fixtures";
import { projectRemotesRouter } from "@/server/trpc/routers/project-remotes";
import { onboardingDraftSchema } from "@/lib/onboarding";
import {
  remoteConnections,
  readRemoteCredentialConnectionAndAnchor,
  requireRemoteSelection,
  lockRemoteCoverage,
  finishRemoteFence,
} from "@/server/git/remote-connection";
import {
  prepareRemoteCredential,
  assertRemoteCredential,
  renewRemoteCredential,
  createRemoteProvider,
  checkRemoteBranch,
  type SelectedBranchProvider,
  readSelectedStartBranch,
  confirmRemoteProbe,
  probeRemote,
} from "@/server/git/remote-credentials";
import { readTaskRepositoryIdentity } from "@/server/git/task-repository";
import { currentHistoricalRepositorySource } from "@/server/git/source-authority";
import { getForgeTokenMinter, InAppForgeTokenMinter } from "@/server/git/forge-token-minter";
import { executeDispatchPolicy, validateDispatchPolicy } from "@/server/runtime/dispatch-policy";
import { registerStubRuntimeSocket, runtimeHasCapability } from "@/server/runtime/connection";
import { seedGitlabBot } from "../helpers/fake-gitlab-bot";
import { and, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { gitTokenBinding, sshKeyBinding } from "@/lib/sealed-secret";
import { setTestDb, type AppDb } from "@/server/db/client";
import { gitPatConfigSchema, gitPatCoverageSchema } from "@/server/db/json-types";
import {
  appRelations,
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
  sweepGitPushDeadlines,
  pushOutcomeCredentialIdentity,
  applyGitPushOutcome,
  loadGitPushRequest,
  REMOTE_HEAD_MOVED_NOTICE,
  runOwnerEffects,
  sendGitPushSshPermission,
  startCoordinatorPush,
} from "@/server/engine/git-push-requests";
import { refreshRemoteBranchRules, settleFirstStartBranch } from "@/server/git/remote-branch-rules";
import { effectiveGitRepoUrl, repositoryCoordinates } from "@/server/git/repo-url";
import { readEligibleAccountPats } from "@/server/git/pat-eligibility";
import {
  createGitPat,
  editGitPatRepositories,
  refreshGitPat,
  removeGitPat,
  replaceGitPat,
  setGitPatAccess,
} from "@/server/git/pat-lifecycle";
import { getAccountGitPat, previewAccountGitPatImpact } from "@/server/git/pat-projections";
import {
  legacyOriginId,
  legacyPatId,
  originalPatAuthority,
  originalWebhookRemote,
} from "@/server/git/legacy-authority";
import { convertPins, validateRoot } from "../../scripts/convert-pins";
import { verifiedPatCoverage } from "@/server/git/pat-storage";
import {
  defaultProjectRemote,
  insertProjectRemote,
  readProjectRemote,
  setDefaultProjectRemote,
  retireProjectRemote,
} from "@/server/git/project-remotes";
import { LocalKbsBroker } from "@/server/kbs/key-broker";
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
import { useFakeContentionClock } from "../helpers/contention-clock";
import { awaitGateBeforeSettle, makeGate } from "../helpers/db-gate";
import {
  assertSessionConnectionFree,
  createPostgresTestEnv,
  describePostgres,
  gateBeforeCommit,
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
const staleRecovery = {
  code: "CONFLICT",
  message: "This conflict changed. Reload the project before verifying again.",
};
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
  let beforeLinkedProbe: (() => Promise<void>) | undefined;
  let atStartAck: (() => Promise<void>) | undefined;
  let atRuleAck: (() => Promise<void>) | undefined;
  let atReplacementAck: (() => Promise<void>) | undefined;
  let allowLinked = false;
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
    beforeLinkedProbe = undefined;
    atStartAck = undefined;
    atRuleAck = undefined;
    atReplacementAck = undefined;
    allowLinked = false;
    patReplacement = false;
    vi.mocked(sendRuntimeCommand).mockReset();
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      const command = args[1];
      if (command.type === "ProviderOp" && command.op.type === "checkUserPushAccess")
        await beforeLinkedProbe?.();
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
      if (command.op.type === "checkUserPushAccess") {
        expect(command.repoUrl).toBe(command.provider === "github" ? REPO : PINNED_GITLAB);
        return { ...ack, result: { ok: true, value: { allowed: allowLinked } } };
      }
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
          targetBranch: "maintenance/v1",
          mergeable: true,
          mergeCommitSha: null,
          mergedAt: null,
          sourceRepositoryId: "41",
          targetRepositoryId: "41",
        };
        if (command.op.type === "createPullRequest") {
          expect(command.op).toMatchObject({
            headBranch: "b1",
            baseBranch: "maintenance/v1",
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

  it.each([false, true])(
    "reopens only fresh SSH admission on the reviewed non-default pin (signed=%s)",
    async (signed) => {
      const f = await sshFixture();
      const owner = { accountId: f.accountId, projectId: f.projectId };
      const sibling = await seed.db.transaction(async (tx) => {
        const row = await insertProjectRemote(tx, {
          ...owner,
          name: "other",
          repoUrl: OTHER_REPO,
          origin: ORIGIN,
          gitProvider: "github",
          forgeRepoId: "43",
          state: "attached",
          defaultBranch: "main",
        });
        await setDefaultProjectRemote(tx, { ...owner, id: row.id });
        return row;
      });
      const siblingVersion = randomUUID();
      await seed.query(
        "UPDATE project_git_remotes SET repository_conflict_revision=$2 WHERE id=$1",
        [sibling.id, siblingVersion],
      );
      const observer = await createObserver(f, true);
      patReplacement = true;
      await expect(
        refreshGitPat(writer.db, { ...observer, ...(await readObserver(observer.integrationId)) }),
      ).rejects.toMatchObject({ message: "repository_identity_mismatch" });
      await expectConflict(f);
      await expectNoSecondPush(f);
      const api = settingsCaller(request.db, f.userId);
      const row = (await api.get(owner)).remotes.find((r) => r.id === f.remote.id);
      expect(row).toMatchObject({
        isDefault: false,
        conflicted: true,
        connection: { ready: false, sshReady: false },
      });
      if (!row?.recoveryVersion) throw new Error("Missing admin action");
      const input = { ...owner, remoteId: row.id, recoveryVersion: row.recoveryVersion };
      patReplacement = false;
      await refreshGitPat(writer.db, {
        ...observer,
        ...(await readObserver(observer.integrationId)),
      });
      await api.probe({ ...owner, repoUrl: REPO });
      await expectConflict(f);
      if (signed) await expect(publishRule(f)).resolves.toBe(true);
      const signal = vi.spyOn(userSignals, "publishProjectChanged");
      try {
        await expect(api.reverify(input)).resolves.toEqual(verified);
        expect(signal).toHaveBeenCalledWith(request.db, f.projectId);
      } finally {
        signal.mockRestore();
      }
      const view = await api.get(owner);
      expect(view.defaultRemoteId).toBe(sibling.id);
      expect(view.remotes.find((r) => r.id === row.id)).toMatchObject({
        conflicted: false,
        recoveryVersion: null,
        connection: { sshReady: !signed },
      });
      expect(
        (await readProjectRemote(seed.db, { ...owner, id: sibling.id }))
          ?.repositoryConflictRevision,
      ).toBe(siblingVersion);
      expect(sent).toEqual([]);
      expect(await seed.db.select().from(gitPushRequests)).toEqual([]);
      expect(
        await seed.db.select().from(taskEffects).where(eq(taskEffects.effectKind, "git_push")),
      ).toEqual([]);
      if (signed)
        await expect(
          startCoordinatorPush(seed.db, { taskId: f.taskId, origin: "ssh" }),
        ).rejects.toMatchObject({ name: "RepoNotReadyError" });
      else await admit(f);
    },
  );

  it.each([
    { ownership: "current", failure: "permission refused" },
    { ownership: "stale checkout", failure: "permission refused" },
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

  it("blocks admission from a preexisting ungranted observation at a valid alias", async () => {
    const f = await sshFixture({ pinUrl: "https://github.com/Team/App.git" });
    const observer = await createObserver(f, false);
    const original = await readObserver(observer.integrationId);
    patReplacement = true;
    await expect(refreshGitPat(writer.db, { ...original, ...observer })).rejects.toMatchObject({
      message: "repository_identity_mismatch",
    });
    await expectConflict(f);
    await expectNoSecondPush(f);
    const [task] = await seed.db
      .select({ dirty: tasks.dirty })
      .from(tasks)
      .where(eq(tasks.id, f.taskId));
    expect(task?.dirty).toBe(true);
  });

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
    return refreshRemoteBranchRules(
      writer.db,
      {
        accountId: f.accountId,
        projectId: f.projectId,
        remoteId: f.remote.id,
      },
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

  it.each([false, true])(
    "pinned token does not fall back on linked denial or rejection (allowed %s)",
    async (allowed) => {
      const f = await pinnedFixture();
      const { seedTestUserCredentialFence, TEST_USER_CREDENTIAL_CLIENT_ID } =
        await import("../helpers/secrets");
      await seedTestUserCredentialFence(writer.db, f.userId);
      await writer.query("UPDATE credential_accounts SET forge_login='writer' WHERE id='link'");
      allowLinked = allowed;
      const client = vi
        .spyOn(getForgeTokenMinter(), "resolveOAuthClient")
        .mockResolvedValue({ provider: "github", clientId: TEST_USER_CREDENTIAL_CLIENT_ID });
      try {
        const start = await startCoordinatorPush(seed.db, { taskId: f.taskId, origin: "auto" });
        if (!start.started) throw new Error(start.reason);
        const row = await driveGitPush(seed.db, start.pushId, { credential: { kind: "token" } });
        expect(
          vi
            .mocked(sendRuntimeCommand)
            .mock.calls.some(
              ([, cmd]) => cmd.type === "ProviderOp" && cmd.op.type === "checkUserPushAccess",
            ),
        ).toBe(true);
        if (allowed) {
          expect(row).toMatchObject({ state: "running", credentialPrincipal: "user:link" });
          await signal(f, {
            type: "GitPushFinished",
            branch: "b1",
            pushId: start.pushId,
            error: "access denied",
            errorClass: "auth_rejected",
          });
        }
        expect(await loadGitPushRequest(seed.db, start.pushId)).toMatchObject({
          id: start.pushId,
          state: "failed",
          errorClass: "credential_rejected",
        });
        await runOwnerEffects(seed.db, [start.effectId]);
        expect(sent).toHaveLength(allowed ? 1 : 0);
      } finally {
        client.mockRestore();
      }
    },
  );

  async function automaticWake(f: SshFixture) {
    const { pushCoordinatorIfDirty } = await import("@/server/engine/push");
    expect(await pushCoordinatorIfDirty(seed.db, f.taskId)).toEqual({ started: true });
    const [latest] = await writer.db
      .select()
      .from(gitPushRequests)
      .where(eq(gitPushRequests.taskId, f.taskId))
      .orderBy(sql`created_at desc, id desc`)
      .limit(1);
    if (!latest) throw new Error("Missing automatic push");
    return latest;
  }

  it.each(
    ["same", "unlink", "grant"].flatMap((mode) =>
      [true, false].map((amendFirst) => ({ mode, amendFirst })),
    ),
  )(
    "pinned token keeps the automatic writer through a goal base amendment ($mode, amend first $amendFirst)",
    async ({ mode, amendFirst }) => {
      const f = await pinnedFixture();
      const { updateTaskPolicy } = await import("../helpers/fixtures");
      const { taskRouter } = await import("@/server/trpc/routers/task");
      const spawnRepair = await import("@/server/engine/spawn-repair");
      const { seedTestUserCredentialFence, TEST_USER_CREDENTIAL_CLIENT_ID } =
        await import("../helpers/secrets");
      await updateTaskPolicy(seed.db, f.taskId, { kind: "goal", dirty: true });
      await seedTestUserCredentialFence(writer.db, f.userId);
      await writer.query("UPDATE credential_accounts SET forge_login='writer' WHERE id='link'");
      allowLinked = true;
      const client = vi
        .spyOn(getForgeTokenMinter(), "resolveOAuthClient")
        .mockResolvedValue({ provider: "github", clientId: TEST_USER_CREDENTIAL_CLIENT_ID });
      const drain = vi
        .spyOn(spawnRepair, "dispatchQueuedInputAfterCommit")
        .mockResolvedValue(undefined);
      try {
        const first = await automaticWake(f);
        expect(first).toMatchObject({
          state: "running",
          defaultBranch: "main",
          credentialPrincipal: "user:link",
        });
        const caller = taskRouter.createCaller(callerContext(seed.db, f.userId));
        const amend = () =>
          caller.amendGoalBase({
            projectId: f.projectId,
            taskId: f.taskId,
            baseBranch: "stable/v2",
          });
        if (amendFirst) await amend();
        await signal(f, {
          type: "GitPushFinished",
          pushId: first.id,
          branch: "b1",
          error: "pre-push hook rejected the push (exit 1)",
          errorClass: "permanent",
        });
        expect(await loadGitPushRequest(seed.db, first.id)).toMatchObject({ state: "failed" });
        if (!amendFirst) await amend();
        if (mode === "unlink")
          await writer.query("DELETE FROM credential_accounts WHERE id='link'");
        if (mode === "grant")
          await writer.db
            .update(accountIntegrations)
            .set({ accessRevision: sql`access_revision+1` })
            .where(eq(accountIntegrations.id, f.observer.integrationId));
        const next = await automaticWake(f);
        expect(next.ownerEffectId).not.toBe(first.ownerEffectId);
        expect(next).toMatchObject({
          defaultBranch: "stable/v2",
          credentialFence: { generation: { defaultBranch: "stable/v2" } },
        });
        if (mode === "same") {
          expect(next).toMatchObject({
            state: "running",
            credentialIdentity: first.credentialIdentity,
          });
          expect(sent).toHaveLength(2);
          expect(sent[1]).toMatchObject({
            type: "GitPush",
            pushId: next.id,
            branch: "b1",
            repoUrl: REPO,
          });
        } else {
          expect(next).toMatchObject({ state: "failed", sendAttempts: 0 });
          expect(sent).toHaveLength(1);
        }
      } finally {
        drain.mockRestore();
        client.mockRestore();
      }
    },
  );

  it.each(["unlink", "link", "sibling", "checkout"])(
    "pinned token keeps the automatic writer across idle wakes (%s)",
    async (mode) => {
      const f = await pinnedFixture();
      const { pushCoordinator } = await import("@/server/engine/push");
      const { seedTestUserCredentialFence, TEST_USER_CREDENTIAL_CLIENT_ID } =
        await import("../helpers/secrets");
      const link = async () => {
        await seedTestUserCredentialFence(writer.db, f.userId);
        await writer.query("UPDATE credential_accounts SET forge_login='writer' WHERE id='link'");
      };
      if (mode !== "link") await link();
      allowLinked = true;
      const client = vi
        .spyOn(getForgeTokenMinter(), "resolveOAuthClient")
        .mockResolvedValue({ provider: "github", clientId: TEST_USER_CREDENTIAL_CLIENT_ID });
      const wake = () => automaticWake(f);
      const observe = async (sha: string) => {
        await writer.query(
          "INSERT INTO events(id,task_id,agent_id,event_type,source,payload) VALUES ($1,$2,$3,'WorktreeChanged','system',$4)",
          [
            ulid(),
            f.taskId,
            f.coordinator.id,
            JSON.stringify({
              type: "WorktreeChanged",
              assignedBranch: "b1",
              assignedBranchHead: sha,
            }),
          ],
        );
      };
      try {
        atStartBoundary = async (args) => {
          if (mode === "link") await link();
          else await writer.query("DELETE FROM credential_accounts WHERE id='link'");
          await physicalBoundary(args, request.db, false);
        };
        const failed = await wake();
        expect(failed).toMatchObject({
          state: "failed",
          repoUrl: f.remote.repoUrl,
          sendAttempts: 1,
        });
        if (mode === "link") expect(failed.credentialIdentity?.key).toMatch(/^pat:/);
        else expect(failed.credentialIdentity?.key).toBe("user:link");
        expect(sent).toEqual([]);
        atStartBoundary = undefined;
        if (mode === "sibling" || mode === "checkout") {
          await writer.db
            .update(agents)
            .set(mode === "sibling" ? { branchName: "other" } : { worktreePath: "/other/checkout" })
            .where(eq(agents.id, f.coordinator.id));
          expect(await wake()).toMatchObject({ state: "running" });
          expect(sent).toHaveLength(1);
          return;
        }
        const retry = await wake();
        expect(retry).toMatchObject({ state: "failed", sendAttempts: 0 });
        expect(retry.ownerEffectId).not.toBe(failed.ownerEffectId);
        expect(sent).toEqual([]);
        if (mode === "link") return;
        // A delayed observation and an append both leave the first commit unpublished.
        await observe("a".repeat(40));
        expect(await wake()).toMatchObject({ state: "failed", sendAttempts: 0 });
        await observe("b".repeat(40));
        const [before] = await writer.db
          .select()
          .from(agents)
          .where(eq(agents.id, f.coordinator.id));
        if (!before) throw new Error("Missing coordinator");
        const { taskOrchestrationRouter } =
          await import("@/server/trpc/routers/task-orchestration");
        await taskOrchestrationRouter
          .createCaller(callerContext(seed.db, f.userId))
          .resetConversation({ taskId: f.taskId, projectId: f.projectId });
        const [resumed] = await writer.db
          .update(agents)
          .set({ state: "idle", turnIncarnationId: randomUUID() })
          .where(eq(agents.id, f.coordinator.id))
          .returning();
        expect(resumed?.executionGeneration).toBe(before.executionGeneration + 1);
        expect(await wake()).toMatchObject({ state: "failed", sendAttempts: 0 });
        expect(sent).toEqual([]);
        const teammate = randomUUID();
        await writer.db
          .insert(users)
          .values({ id: teammate, name: "Member", email: "member@fixtures.test" });
        await writer.db.insert(members).values({
          id: ulid(),
          organizationId: f.accountId,
          userId: teammate,
          role: "member",
          createdAt: new Date(),
        });
        await pushCoordinator(seed.db, f.taskId, teammate);
        expect(sent).toHaveLength(1);
        const manual = sent[0];
        if (manual?.type !== "GitPush") throw new Error("Missing manual recovery");
        expect(await loadGitPushRequest(seed.db, manual.pushId)).toMatchObject({
          actorUserId: teammate,
          origin: "manual",
        });
        await signal(f, {
          type: "GitPushFinished",
          branch: "b1",
          pushId: manual.pushId,
          headSha: "b".repeat(40),
        });
        expect(await loadGitPushRequest(seed.db, failed.id)).toMatchObject({
          state: "failed",
          credentialFence: { publishedByPushId: manual.pushId },
        });
        await applyGitPushOutcome(seed.db, retry);
        const [afterReplay] = await writer.db
          .select({ dirty: tasks.dirty })
          .from(tasks)
          .where(eq(tasks.id, f.taskId));
        expect(afterReplay?.dirty).toBe(false);
        await observe("c".repeat(40));
        await writer.db.update(tasks).set({ dirty: true }).where(eq(tasks.id, f.taskId));
        expect(await wake()).toMatchObject({ state: "running", origin: "auto" });
        expect(sent).toHaveLength(2);
      } finally {
        client.mockRestore();
      }
    },
  );

  it("pinned token remints only the same App after a hook", async () => {
    const f = await pinnedFixture();
    await seedApp(writer, f.accountId, "82");
    const mint = vi.spyOn(getForgeTokenMinter(), "mintInstallationToken").mockResolvedValue({
      token: "installation-test",
      expiresAt: new Date(Date.now() + 3600000),
      permissions: { metadata: "read", contents: "write", workflows: "write" },
      repositoryIds: [41],
      repositorySelection: "selected",
    });
    try {
      const start = await startCoordinatorPush(seed.db, { taskId: f.taskId, origin: "auto" });
      if (!start.started) throw new Error(start.reason);
      const row = await driveGitPush(seed.db, start.pushId, { credential: { kind: "token" } });
      expect(row).toMatchObject({ state: "running", credentialPrincipal: "github_app" });
      await writer.query("UPDATE project_git_remotes SET default_branch='stable/v2' WHERE id=$1", [
        f.remote.id,
      ]);
      const input = { pushId: start.pushId, runtimeId: f.runtimeId, renewalId: randomUUID() };
      expect(await seed.db.transaction((tx) => prepareGitPushCredentialRenewal(tx, input))).toBe(
        true,
      );
      await sendGitPushCredentialRenewal(seed.db, input);
      expect(mint).toHaveBeenLastCalledWith(
        82,
        expect.objectContaining({ repositoryIds: [41], fresh: true }),
      );
      expect(vi.mocked(sendRuntimeCommand).mock.calls.at(-1)?.[1]).toMatchObject({
        type: "RenewGitPushCredential",
        pinned: true,
        repoUrl: REPO,
      });
    } finally {
      mint.mockRestore();
    }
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

  const sessionLossModes = [
    "local",
    "relay",
    "no socket",
    "no route",
    "lost ACK",
    "foreign session",
    "foreign lost ACK",
    "closing",
    "draining",
    "relay closing",
    "relay draining",
  ];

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
      const { WebSocket } = await import("ws");
      const withdraw = mode.endsWith("closing") || mode.endsWith("draining");
      const socket = stubRuntimeSocketForTests(f.runtimeId);
      if (!socket) throw new Error("Missing selected socket");
      const writes = vi.spyOn(socket, "send");
      const beforeWrite = () => {
        if (mode.endsWith("closing")) Object.assign(socket, { readyState: WebSocket.CLOSING });
        if (mode.endsWith("draining")) markRuntimeDraining(f.runtimeId, f.authority.connectionId);
      };
      const pair =
        mode.startsWith("relay") || mode === "no route"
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
            if (mode === "foreign lost ACK") Object.setPrototypeOf(lostAck, Error.prototype);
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
            const router = mode === "no route" ? pair.owner : pair.caller;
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
          } else if (mode === "no socket") {
            resetRuntimeConnectionsForTests();
            await sendCommandWithAckLocal(
              runtimeId,
              message,
              10000,
              [],
              authority,
              undefined,
              dispatchFence,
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
        if (mode.endsWith("closing")) expect(socket.readyState).toBe(WebSocket.CLOSING);
        if (mode.endsWith("draining")) expect(isRuntimeSocketDraining(socket)).toBe(true);
        const captureRetry = withdraw || mode === "foreign session";
        if (captureRetry || pair || mode === "no socket") await replaceSession(f);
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

  it.each(["current", "displaced", "manual", "takeover", "takeover-lost"])(
    "pinned token reached goal holds the same no-report reservation (%s)",
    async (mode) => {
      const f = await pinnedFixture();
      if (mode === "current")
        await seed.db
          .update(tasks)
          .set({ baseBranch: "maintenance/v1" })
          .where(eq(tasks.id, f.taskId));
      const { mcpSetTaskProgress } = await import("@/server/engine/goal-tools");
      const { buildMcpSession, mcpTaskState, updateTaskPolicy } =
        await import("../helpers/fixtures");
      const { flushBackgroundWork } = await import("@/server/engine/background");
      const { resolveTaskState } = await import("@/server/task-state/resolve");
      await updateTaskPolicy(seed.db, f.taskId, { kind: "goal", dirty: true });
      const session = buildMcpSession(f, "coordinator", {
        taskKind: "goal",
        taskState: mcpTaskState("running"),
        isGoalie: true,
        scopeTaskId: f.taskId,
      });
      const current = await resolveTaskState(seed.db, f.taskId);
      if (!current) throw new Error("Missing lifecycle state");
      if (mode.startsWith("takeover")) {
        atStartBoundary = async (args) => {
          await replaceSession(f);
          await physicalBoundary(args, request.db, false);
        };
      }
      await mcpSetTaskProgress(
        seed.db,
        session,
        {
          pct: 100,
          note: "Done",
          expected_revision: current.revision,
          expected_cycle: current.cycle,
        },
        { commandId: "goal-" + f.taskId },
      );
      await flushBackgroundWork();
      const [effect] = await seed.db
        .select()
        .from(taskEffects)
        .where(
          and(eq(taskEffects.taskId, f.taskId), eq(taskEffects.effectKind, "goal_reached_publish")),
        );
      if (!effect) throw new Error("Missing goal effect");
      const { runEffectSweep } = await import("@/server/task-state/effects/dispatcher");
      const { effectRetryClock } = await import("../helpers/effect-retry-clock");
      const sweep = async () => {
        await flushBackgroundWork();
        const effectIds = [effect.id];
        await runEffectSweep(seed.db, {
          effectIds,
          kinds: ["goal_reached_publish"],
          limit: 1,
          now: await effectRetryClock(seed.db, { effectIds }),
        });
      };
      await sweep();
      const [row] = await seed.db
        .select()
        .from(gitPushRequests)
        .where(eq(gitPushRequests.ownerEffectId, effect.id));
      if (!row) throw new Error("Missing goal push");
      if (mode === "current") expect(row.defaultBranch).toBe("maintenance/v1");
      if (mode.startsWith("takeover")) {
        expect(row).toMatchObject({ state: "dispatching", sendAttempts: 0 });
        expect(sent).toEqual([]);
        if (mode === "takeover-lost") {
          const capture = await capturePushWithoutAck(f.runtimeId);
          atStartBoundary = async (args) => {
            await capture.send(...args);
          };
          await sweep();
          await sweep();
          expect(await loadGitPushRequest(seed.db, row.id)).toMatchObject({
            state: "awaiting_result",
            sendAttempts: 1,
          });
          expect(capture.frames).toHaveLength(1);
          expectFrozenPush(capture.frames[0], row);
          return;
        }
        atStartBoundary = undefined;
        await sweep();
        const retry = vi.mocked(sendRuntimeCommand).mock.calls.at(-1);
        if (!retry) throw new Error("Missing goal retry");
        expectFrozenPush(wireEnvelopeOf(retry), row);
        expect(await loadGitPushRequest(seed.db, row.id)).toMatchObject({
          state: "running",
          sendAttempts: 1,
          command: row.command,
        });
        expect(sent).toMatchObject([{ type: "GitPush", pushId: row.id }]);
      } else {
        expect(row).toMatchObject({ state: "running", repoUrl: REPO });
      }
      await writer.db
        .update(gitPushRequests)
        .set({ deadlineAt: new Date(0) })
        .where(eq(gitPushRequests.id, row.id));
      await sweepGitPushDeadlines(seed.db);
      await sweep();
      expect(await loadGitPushRequest(seed.db, row.id)).toMatchObject({
        failureCause: "runtime_no_report",
      });
      if (mode === "displaced")
        await writer.db.update(tasks).set({ progressPct: 99 }).where(eq(tasks.id, f.taskId));
      if (mode === "manual") {
        const manual = await startCoordinatorPush(seed.db, {
          taskId: f.taskId,
          origin: "manual",
          actorUserId: f.userId,
        });
        if (!manual.started) throw new Error(manual.reason);
        await driveGitPush(seed.db, manual.pushId, { credential: { kind: "token" } });
        await signal(f, {
          type: "GitPushFinished",
          branch: "b1",
          pushId: manual.pushId,
          headSha: "a".repeat(40),
        });
        await runOwnerEffects(seed.db, [effect.id, manual.effectId]);
      }
      await signal(f, {
        type: "GitPushFinished",
        branch: "b1",
        pushId: row.id,
        headSha: "b".repeat(40),
      });
      await sweep();
      expect(await loadGitPushRequest(seed.db, row.id)).toMatchObject({ state: "succeeded" });
      if (mode === "current") {
        const [owner] = await seed.db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.id, effect.id));
        expect({ state: owner?.state, error: owner?.lastError }).toMatchObject({
          state: "succeeded",
        });
      }
      const recorded = await seed.db
        .select()
        .from(artifacts)
        .where(and(eq(artifacts.taskId, f.taskId), eq(artifacts.type, "branch-pushed")));
      expect(recorded).toMatchObject(
        mode === "displaced"
          ? []
          : [{ refData: { sha: (mode === "manual" ? "a" : "b").repeat(40) } }],
      );
      expect(sent).toHaveLength(mode === "manual" ? 2 : 1);
    },
  );

  it.each(["link", "revocation", "checkout", "effect"])(
    "pinned token renewal rechecks %s after freeze",
    async (change) => {
      const f = await pinnedFixture();
      const start = await startCoordinatorPush(seed.db, { taskId: f.taskId, origin: "auto" });
      if (!start.started) throw new Error(start.reason);
      await driveGitPush(seed.db, start.pushId, { credential: { kind: "token" } });
      const input = { pushId: start.pushId, runtimeId: f.runtimeId, renewalId: randomUUID() };
      expect(await seed.db.transaction((tx) => prepareGitPushCredentialRenewal(tx, input))).toBe(
        true,
      );
      atRenewalBoundary = async (args) => {
        if (change === "link") {
          const { seedTestUserCredentialFence } = await import("../helpers/secrets");
          await seedTestUserCredentialFence(writer.db, f.userId);
          await writer.query("UPDATE credential_accounts SET forge_login='writer' WHERE id='link'");
        } else if (change === "revocation")
          await writer.db
            .update(accountIntegrations)
            .set({ accessRevision: sql`access_revision+1` })
            .where(eq(accountIntegrations.id, f.observer.integrationId));
        else if (change === "checkout")
          await writer.db
            .update(agents)
            .set({ executionGeneration: sql`execution_generation+1` })
            .where(eq(agents.id, f.coordinator.id));
        else
          await writer.db
            .update(taskEffects)
            .set({ payload: { pushId: "another" } })
            .where(eq(taskEffects.id, start.effectId));
        await physicalBoundary(args, request.db, change === "link" || change === "effect");
      };
      await sendGitPushCredentialRenewal(seed.db, input);
      expect(
        vi
          .mocked(sendRuntimeCommand)
          .mock.calls.slice(-2)
          .map((args) => args[1].type),
      ).toEqual(["RenewGitPushCredential", "RefuseGitPushCredentialRenewal"]);
      expect(await loadGitPushRequest(seed.db, start.pushId)).toMatchObject({
        renewalDeliveredAt: null,
      });
    },
  );

  it("pinned token refuses same-branch relaunch before credential freeze", async () => {
    const f = await pinnedFixture();
    const start = await startCoordinatorPush(seed.db, { taskId: f.taskId, origin: "auto" });
    if (!start.started) throw new Error(start.reason);
    await writer.db
      .update(agents)
      .set({ executionGeneration: sql`execution_generation+1` })
      .where(eq(agents.id, f.coordinator.id));
    expect(
      await driveGitPush(seed.db, start.pushId, { credential: { kind: "token" } }),
    ).toMatchObject({ state: "failed", sendAttempts: 0 });
    expect(sent).toHaveLength(0);
  });

  it.each([false, true])(
    "pinned token uses the same GitLab probe and linked user through renewal (unlink %s)",
    async (unlink) => {
      const f = await pinnedFixture(true);
      const { credentialAccounts } = await import("@/server/db/schema");
      const { encryptAppSecret } = await import("@/server/app-secrets");
      const { credentialAccountTokenRef } =
        await import("@/server/app-secrets/credential-accounts");
      const link = { providerId: "gitlab", accountId: "1234", userId: f.userId };
      if (!unlink) beforeLinkedProbe = () => savePinnedDefault(f);
      await writer.db.insert(credentialAccounts).values({
        ...link,
        id: "gl",
        forgeLogin: "writer",
        oauthClientId: "client",
        accessToken: encryptAppSecret(
          credentialAccountTokenRef("access_token_ciphertext", link),
          "linked-gl",
        ),
        accessTokenExpiresAt: new Date(Date.now() + 3600000),
      });
      allowLinked = true;
      const client = vi
        .spyOn(getForgeTokenMinter(), "resolveOAuthClient")
        .mockResolvedValue({ provider: "gitlab", clientId: "client" });
      try {
        const start = await startCoordinatorPush(seed.db, { taskId: f.taskId, origin: "auto" });
        if (!start.started) throw new Error(start.reason);
        const row = await driveGitPush(seed.db, start.pushId, { credential: { kind: "token" } });
        expect(row).toMatchObject({
          state: "running",
          credentialPrincipal: "user:gl",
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
        if (unlink)
          await writer.db.delete(credentialAccounts).where(eq(credentialAccounts.id, "gl"));
        await sendGitPushCredentialRenewal(seed.db, input);
        const reply = vi.mocked(sendRuntimeCommand).mock.calls.at(-1)?.[1];
        if (unlink) expect(reply?.type).toBe("RefuseGitPushCredentialRenewal");
        else {
          expect(reply).toMatchObject({
            type: "RenewGitPushCredential",
            pinned: true,
            repoUrl: PINNED_GITLAB,
            gitToken: row?.command?.gitToken,
            probeCredential: row?.command?.probeCredential,
          });
          await signal(f, {
            type: "GitPushFinished",
            branch: "b1",
            pushId: start.pushId,
            headSha: "b".repeat(40),
          });
          expect(await loadGitPushRequest(seed.db, start.pushId)).toMatchObject({
            state: "succeeded",
          });
        }
        expect(sent).toHaveLength(1);
      } finally {
        client.mockRestore();
      }
    },
  );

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

  it("bounded Forge keeps converted GitLab HTTP :80 push-only demand through preflight", async () => {
    const f = await sshFixture({ convert: true, gitProvider: "gitlab", inherited: true });
    const { db } = seed;
    const [push] = await db
      .select()
      .from(gitPushRequests)
      .where(eq(gitPushRequests.taskId, f.taskId));
    if (!push?.headSha) throw Error("missing inherited push");
    expect(push.repoUrl).toEqual(LOGICAL_GITLAB);
    expect(f.remote.repoUrl).toEqual(LOGICAL_GITLAB);
    const machine = createForgeMachine(db, { upgrade: () => Promise.reject(Error("no hooks")) });
    const api = createForgeMachineJobs(db, machine);
    const evidence = { pushId: push.id, taskId: f.taskId, sha: push.headSha };
    await seed.query(
      "update account_integrations set disabled_at=now(),disabled_reason='disconnected' where account_id=$1",
      [f.accountId],
    );
    expect(await db.transaction((tx) => api.evidence(tx, evidence))).toBe(true);
    expect(
      await seed.query(
        "select host, due_at, authority#>>'{repository,url}' url from forge_ci_head_states",
      ),
    ).toEqual([
      { host: "gitlab.example:80", due_at: null, url: effectiveGitRepoUrl(LOGICAL_GITLAB) },
    ]);
    await seed.query(
      "update account_integrations set disabled_at=null,disabled_reason=null where account_id=$1",
      [f.accountId],
    );
    await db.transaction((tx) =>
      api.accessChanged(tx, {
        accountId: f.accountId,
        projectId: f.projectId,
        remoteId: f.remote.id,
        provider: "gitlab",
        host: "gitlab.example:80",
        forgeRepoId: "41",
      }),
    );
    const [head] = await seed.query<{ id: string; host: string }>(
      "select id,host from forge_ci_head_states where due_at is not null",
    );
    if (!head) throw Error("missing CI head");
    expect(head.host).toEqual("gitlab.example:80");
    expect(await machine.ci.scheduledClaim(head.id)).toMatchObject({
      owners: [{ pushId: push.id }],
    });
  });

  it.each(["retired", "unbound"] as const)(
    "isolates %s checkout without reserving the new default",
    async (mode) => {
      const f = await sshFixture({
        convert: true,
        pinUrl: OTHER_REPO,
        ...(mode === "unbound" ? { missingBase: true as const } : {}),
      });
      const { db } = seed;
      const [task] = await db.select().from(tasks).where(eq(tasks.id, f.taskId));
      if (!task) throw Error("Missing retained task");
      const history = await db
        .select()
        .from(projectGitRemotes)
        .where(eq(projectGitRemotes.state, "retired"));
      if (mode === "retired") {
        expect(history).toMatchObject([
          { repoUrl: OTHER_REPO, forgeRepoId: "41", isDefault: false },
        ]);
        expect(task).toMatchObject({ remoteId: history[0]?.id, baseBranch: "maintenance/v1" });
      } else {
        expect(history).toEqual([]);
        expect(task.remoteId).toBeNull();
      }
      const { readTaskExecutionRepository } = await import("@/server/git/task-repository");
      await expect(readTaskExecutionRepository(db, task)).rejects.toThrow(
        "Task repository or base branch is unavailable",
      );
      expect(
        await db.transaction(async (tx) => {
          await lockRemoteCoverage(tx, f.accountId);
          return removalBlockers(tx, await lockRemoteSettings(tx, f), f.remote);
        }),
      ).toEqual([]);
      expect(await db.$count(projectGitRemotes, eq(projectGitRemotes.state, "attached"))).toBe(1);
    },
  );

  it.each([
    ["github", false],
    ["gitlab", false],
    ["gitlab", true],
  ] as const)(
    "pinned token resumes a converted custom-base checkout through renewal and landing on %s (inherited=%s)",
    async (gitProvider, inherited) => {
      const f = await sshFixture({ convert: true, gitProvider, inherited });
      if (gitProvider === "github") await createObserver(f, true);
      const { respawnAgent } = await import("@/server/engine/lifecycle");
      const { pushCoordinator } = await import("@/server/engine/push");
      const { flushBackgroundWork } = await import("@/server/engine/background");
      const { readTaskExecutionRepository, assertPinnedRepositoryReady } =
        await import("@/server/git/task-repository");
      const { checkSelectedBaseBranch } = await import("@/server/engine/runtime-pinning");
      const [task] = await seed.db.select().from(tasks).where(eq(tasks.id, f.taskId));
      if (!task) throw Error("Missing task");
      const selected = await readTaskExecutionRepository(seed.db, task);
      if (selected.kind !== "pinned") throw Error("Missing pin");
      expect(selected.baseBranch).toBe("maintenance/v1");
      await assertPinnedRepositoryReady(seed.db, selected);
      expect(await checkSelectedBaseBranch(seed.db, selected)).toEqual({ exists: true });
      expect(
        await env.readCommitted(
          "select requires_signed_commits from project_branch_rules r join project_git_remotes g on g.id=r.remote_id where remote_id=$1 and branch='maintenance/v1' and g.forge_repo_id='41'",
          [f.remote.id],
        ),
      ).toEqual([{ requires_signed_commits: false }]);
      await respawnAgent(seed.db, f.coordinator.id);
      await flushBackgroundWork();
      const spawn = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.map(([, cmd]) => cmd)
        .find((cmd) => cmd.type === "SpawnAgent");
      expect(spawn?.gitConfig?.worktree).toMatchObject({
        type: "Branch",
        branch: "b1",
        parentBranch: "maintenance/v1",
      });
      if (!spawn) throw new Error("Missing resumed coordinator");
      await setRuntimeStateStream(seed.db, f.runtimeId, { epoch: TEST_STREAM_EPOCH, sequence: 0 });
      await signal(
        f,
        runtimeSignalSchema.parse({
          type: "AgentSpawned",
          agentId: spawn.agentId,
          executionGeneration: spawn.executionGeneration,
          streamEpoch: TEST_STREAM_EPOCH,
          stateSequence: 1,
          spawnIncarnationId: spawn.spawnIncarnationId,
          pid: 1234,
          turnEpoch: 0,
          worktreePath: "/w1",
        }),
      );
      const [agent] = await seed.db.select().from(agents).where(eq(agents.id, f.coordinator.id));
      expect(agent).toMatchObject({
        pid: 1234,
        executionRepo: { defaultBranch: inherited ? "maintenance/v1" : "main" },
        worktreePath: "/w1",
        turnIncarnationId: spawn.spawnIncarnationId,
      });
      await pushCoordinator(seed.db, f.taskId, f.userId);
      expect(sent).toHaveLength(1);
      const command = sent[0];
      if (command?.type !== "GitPush") throw new Error("Missing manual push");
      const { pushId } = command;
      expect(command).toMatchObject({
        branch: "b1",
        repoUrl: effectiveGitRepoUrl(f.remote.repoUrl),
        pinned: { expectedSpawnIncarnationId: spawn.spawnIncarnationId },
      });
      const input = { pushId, runtimeId: f.runtimeId, renewalId: randomUUID() };
      expect(await seed.db.transaction((tx) => prepareGitPushCredentialRenewal(tx, input))).toBe(
        true,
      );
      await sendGitPushCredentialRenewal(seed.db, input);
      const row = await loadGitPushRequest(seed.db, pushId);
      expect(row).toMatchObject({
        defaultBranch: "maintenance/v1",
        credentialFence: { generation: { defaultBranch: "maintenance/v1" } },
        state: "running",
        renewalCommand: { body: { gitToken: command.gitToken } },
      });
      expect(row?.renewalDeliveredAt).toBeInstanceOf(Date);
      const headSha = "c".repeat(40);
      await signal(f, { type: "GitPushFinished", branch: "b1", pushId, headSha });
      const landed = await loadGitPushRequest(seed.db, pushId);
      if (!landed) throw new Error("Missing push");
      expect(landed).toMatchObject({
        state: "succeeded",
        defaultBranch: "maintenance/v1",
        headSha,
      });
      await applyGitPushOutcome(seed.db, landed);
      expect(
        await env.readCommitted(
          "SELECT ref_data FROM artifacts WHERE task_id=$1 AND type='branch-pushed'",
          [f.taskId],
        ),
      ).toMatchObject([
        { ref_data: { branch: "b1", sha: headSha, repository: { forgeRepoId: "41" } } },
      ]);
    },
  );

  it("pinned SSH uses the custom task base through one-shot permission without a grant", async () => {
    const f = await sshFixture();
    await seed.db.update(tasks).set({ baseBranch: "maintenance/v1" }).where(eq(tasks.id, f.taskId));
    const { pushId } = await admit(f);
    expect(await drive(f, pushId)).toMatchObject({
      state: "running",
      defaultBranch: "maintenance/v1",
    });
    await startPermission(f, pushId).send();
    expect(physicalPermissions()).toMatchObject([{ pushId, allowed: true }]);
  });

  it.each([null, " maintenance/v1", "bad..ref"])(
    "pinned token rejects an invalid saved task base (%s)",
    async (baseBranch) => {
      const f = await pinnedFixture();
      await seed.db.update(tasks).set({ baseBranch }).where(eq(tasks.id, f.taskId));
      expect(await startCoordinatorPush(seed.db, { taskId: f.taskId, origin: "auto" })).toEqual({
        started: false,
        reason: "code_target_repository_mismatch",
      });
      expect(sent).toEqual([]);
    },
  );

  it("pinned token refuses a task base change after reserving a retained checkout", async () => {
    const f = await pinnedFixture();
    await seed.db.update(tasks).set({ baseBranch: "maintenance/v1" }).where(eq(tasks.id, f.taskId));
    const start = await startCoordinatorPush(seed.db, { taskId: f.taskId, origin: "auto" });
    if (!start.started) throw new Error(start.reason);
    expect(await loadGitPushRequest(seed.db, start.pushId)).toMatchObject({
      defaultBranch: "maintenance/v1",
    });
    await writer.db.update(tasks).set({ baseBranch: "main" }).where(eq(tasks.id, f.taskId));
    expect(
      await driveGitPush(seed.db, start.pushId, { credential: { kind: "token" } }),
    ).toMatchObject({ state: "failed" });
    expect(sent).toEqual([]);
  });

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

  it.each(["admission", "queued", "dispatch", "renewal", "landing"])(
    "pinned token keeps the original B checkout across a default save at %s",
    async (stage) => {
      const f = await pinnedFixture();
      if (stage === "admission") await savePinnedDefault(f);
      const start = await startCoordinatorPush(seed.db, {
        taskId: f.taskId,
        origin: "manual",
        actorUserId: f.userId,
      });
      if (!start.started) throw new Error(start.reason);
      if (stage === "queued") await savePinnedDefault(f);
      if (stage === "dispatch")
        atStartBoundary = async (args) => {
          await savePinnedDefault(f);
          await physicalBoundary(args, request.db, true);
        };
      const row = await driveGitPush(seed.db, start.pushId, { credential: { kind: "token" } });
      expect(row).toMatchObject({
        state: "running",
        defaultBranch: "main",
        forgeRepoId: "41",
        sendAttempts: 1,
      });
      expect(sent).toMatchObject([
        {
          type: "GitPush",
          pushId: start.pushId,
          repoUrl: f.remote.repoUrl,
          branch: "b1",
          verifiedOwner: { repositoryId: "41" },
          pinned: { taskId: f.taskId },
        },
      ]);
      const input = { pushId: start.pushId, runtimeId: f.runtimeId, renewalId: randomUUID() };
      expect(await seed.db.transaction((tx) => prepareGitPushCredentialRenewal(tx, input))).toBe(
        true,
      );
      if (stage === "renewal")
        atRenewalBoundary = async (args) => {
          await savePinnedDefault(f);
          await runSendBoundary(args, () => undefined);
        };
      await sendGitPushCredentialRenewal(seed.db, input);
      const renewed = await loadGitPushRequest(seed.db, start.pushId);
      expect(renewed?.renewalDeliveredAt).toBeInstanceOf(Date);
      expect(renewed?.renewalCommand?.body.gitToken).toEqual(row?.command?.gitToken);
      if (stage === "landing") await savePinnedDefault(f);
      const headSha = "c".repeat(40);
      await signal(f, { type: "GitPushFinished", branch: "b1", pushId: start.pushId, headSha });
      const landed = await loadGitPushRequest(seed.db, start.pushId);
      if (!landed) throw new Error("Missing landing");
      expect(landed).toMatchObject({ state: "succeeded", defaultBranch: "main", headSha });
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
    },
  );

  it.each(["main", "stable/v2"])(
    "pinned token checks signing on %s after a default save",
    async (branch) => {
      const f = await pinnedFixture();
      await savePinnedDefault(f);
      // Signing follows the saved checkout base across default changes.
      await seed.db.update(tasks).set({ baseBranch: branch }).where(eq(tasks.id, f.taskId));
      const start = await startCoordinatorPush(seed.db, { taskId: f.taskId, origin: "auto" });
      if (!start.started) throw new Error(start.reason);
      atStartBoundary = async (args) => {
        await writer.db.insert(projectBranchRules).values({
          projectId: f.projectId,
          remoteId: f.remote.id,
          repoUrl: sql`(select repo_url from project_git_remotes where id=${f.remote.id})`,
          gitProvider: sql`(select git_provider from project_git_remotes where id=${f.remote.id})`,
          branch,
          requiresSignedCommits: true,
          checkedAt: new Date(),
        });
        await physicalBoundary(args, request.db, false);
      };
      expect(
        await driveGitPush(seed.db, start.pushId, { credential: { kind: "token" } }),
      ).toMatchObject({ state: "failed" });
      expect(sent).toEqual([]);
    },
  );

  it.each([false, true])(
    "pinned token driver keeps B through count, concurrent observer and landing (relay %s)",
    async (relay) => {
      const f = await pinnedFixture(relay);
      const push = await startCoordinatorPush(seed.db, {
        taskId: f.taskId,
        origin: relay ? "manual" : "auto",
        actorUserId: f.userId,
      });
      if (!push.started) throw new Error(push.reason);
      const gate = makeGate();
      atStartBoundary = async (args) => {
        gate.arrive();
        await gate.released;
        await physicalBoundary(args, request.db, relay);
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
    },
  );

  it.each([false, true])(
    "pinned token renewal preserves writer or explicitly refuses revocation (%s)",
    async (revoked) => {
      const f = await pinnedFixture();
      const start = await startCoordinatorPush(seed.db, { taskId: f.taskId, origin: "auto" });
      if (!start.started) throw new Error(start.reason);
      const row = await driveGitPush(seed.db, start.pushId, { credential: { kind: "token" } });
      if (!row?.command) throw new Error("Missing token command");
      const input = { pushId: start.pushId, runtimeId: f.runtimeId, renewalId: randomUUID() };
      expect(await seed.db.transaction((tx) => prepareGitPushCredentialRenewal(tx, input))).toBe(
        true,
      );
      if (revoked)
        await writer.db
          .update(accountIntegrations)
          .set({ accessRevision: sql`access_revision+1` })
          .where(eq(accountIntegrations.id, f.observer.integrationId));
      await sendGitPushCredentialRenewal(seed.db, input);
      const reply = vi.mocked(sendRuntimeCommand).mock.calls.at(-1)?.[1];
      if (revoked) {
        expect(reply?.type).toBe("RefuseGitPushCredentialRenewal");
        return;
      }
      expect(reply).toMatchObject({
        type: "RenewGitPushCredential",
        pinned: true,
        gitToken: row.command.gitToken,
      });
      const renewed = await loadGitPushRequest(seed.db, row.id);
      if (!renewed) throw new Error("Missing renewal");
      expect(
        pushOutcomeCredentialIdentity({ ...renewed, state: "succeeded", renewalDeliveredAt: null }),
      ).toEqual(row.credentialIdentity);
      expect(
        pushOutcomeCredentialIdentity({ ...renewed, state: "failed", renewalDeliveredAt: null }),
      ).toBeNull();
      expect(
        pushOutcomeCredentialIdentity({
          ...renewed,
          state: "succeeded",
          renewalCredentialIdentity: null,
        }),
      ).toBeNull();
    },
  );

  it.each([false, true, "displaced"])(
    "pinned token deadline keeps one reservation and late history (manual %s)",
    async (manual) => {
      const f = await pinnedFixture();
      const start = await startCoordinatorPush(seed.db, { taskId: f.taskId, origin: "auto" });
      if (!start.started) throw new Error(start.reason);
      await driveGitPush(seed.db, start.pushId, { credential: { kind: "token" } });
      await writer.db
        .update(gitPushRequests)
        .set({ deadlineAt: new Date(0) })
        .where(eq(gitPushRequests.id, start.pushId));
      await sweepGitPushDeadlines(seed.db);
      await runOwnerEffects(seed.db, [start.effectId]);
      expect(await loadGitPushRequest(seed.db, start.pushId)).toMatchObject({
        failureCause: "runtime_no_report",
      });
      expect(
        await startCoordinatorPush(seed.db, { taskId: f.taskId, origin: "auto" }),
      ).toMatchObject({ started: false });
      if (manual) {
        const recovery = await startCoordinatorPush(seed.db, {
          taskId: f.taskId,
          origin: "manual",
          actorUserId: f.userId,
        });
        if (!recovery.started) throw new Error(recovery.reason);
        await driveGitPush(seed.db, recovery.pushId, { credential: { kind: "token" } });
        if (manual === "displaced")
          await writer.db
            .update(agents)
            .set({ turnIncarnationId: randomUUID() })
            .where(eq(agents.id, f.coordinator.id));
        await signal(f, {
          type: "GitPushFinished",
          branch: "b1",
          pushId: recovery.pushId,
          headSha: "b".repeat(40),
        });
        if (manual === "displaced") {
          expect(await loadGitPushRequest(seed.db, recovery.pushId)).toMatchObject({
            state: "succeeded",
          });
          await seed.db.update(tasks).set({ dirty: true }).where(eq(tasks.id, f.taskId));
          expect(
            await startCoordinatorPush(seed.db, { taskId: f.taskId, origin: "auto" }),
          ).toMatchObject({ started: false, reason: "push-in-progress" });
          await seed.db
            .update(taskEffects)
            .set({ availableAt: new Date(0) })
            .where(eq(taskEffects.id, start.effectId));
          await runOwnerEffects(seed.db, [start.effectId]);
          expect(
            (await seed.db.select().from(taskEffects).where(eq(taskEffects.id, start.effectId)))[0]
              ?.state,
          ).toBe("pending");
          expect(sent).toHaveLength(2);
          return;
        }
        await runOwnerEffects(seed.db, [recovery.effectId, start.effectId]);
      }
      const report = {
        type: "GitPushFinished" as const,
        branch: "b1",
        pushId: start.pushId,
        headSha: "c".repeat(40),
      };
      await signal(f, report);
      await signal(f, report);
      await runOwnerEffects(seed.db, [start.effectId]);
      expect(await loadGitPushRequest(seed.db, start.pushId)).toMatchObject({
        state: "succeeded",
        headSha: report.headSha,
      });
      expect(
        await env.readCommitted(
          "SELECT ref_data FROM artifacts WHERE task_id=$1 AND type='branch-pushed'",
          [f.taskId],
        ),
      ).toMatchObject([{ ref_data: { sha: manual ? "b".repeat(40) : report.headSha } }]);
      expect(sent).toHaveLength(manual ? 2 : 1);
      await seed.db.update(tasks).set({ dirty: true }).where(eq(tasks.id, f.taskId));
      expect(
        await startCoordinatorPush(seed.db, { taskId: f.taskId, origin: "auto" }),
      ).toMatchObject({ started: true });
    },
  );

  it.each(["generation", "incarnation", "revoke", "signed", "conflict", "link"])(
    "pinned token blocks %s after count",
    async (change) => {
      const f = await pinnedFixture();
      const push = await startCoordinatorPush(seed.db, { taskId: f.taskId, origin: "auto" });
      if (!push.started) throw new Error(push.reason);
      atStartBoundary = async (args) => {
        if (change === "link") {
          const { seedTestUserCredentialFence } = await import("../helpers/secrets");
          await seedTestUserCredentialFence(writer.db, f.userId);
          await writer.query("UPDATE credential_accounts SET forge_login='writer' WHERE id='link'");
        }
        if (change === "incarnation")
          await writer.db
            .update(agents)
            .set({ turnIncarnationId: randomUUID() })
            .where(eq(agents.id, f.coordinator.id));
        if (change === "generation")
          await writer.db
            .update(agents)
            .set({ executionGeneration: sql`execution_generation+1` })
            .where(eq(agents.id, f.coordinator.id));
        if (change === "revoke")
          await writer.db
            .update(accountIntegrations)
            .set({ accessRevision: sql`access_revision+1` })
            .where(eq(accountIntegrations.id, f.observer.integrationId));
        if (change === "conflict")
          await writer.query(
            "UPDATE project_git_remotes SET repository_conflict_revision=$1 WHERE id=$2",
            [randomUUID(), f.remote.id],
          );
        if (change === "signed") {
          await seedRule(f, "false");
          await writer.query(
            "UPDATE project_branch_rules SET requires_signed_commits=true WHERE remote_id=$1",
            [f.remote.id],
          );
        }
        await physicalBoundary(args, request.db, change === "revoke" || change === "conflict");
      };
      expect(
        await driveGitPush(seed.db, push.pushId, { credential: { kind: "token" } }),
      ).toMatchObject({ state: "failed" });
      expect(sent).toEqual([]);
    },
  );

  const policyRaces = [
    { existing: "false", relay: false },
    { existing: "absent", relay: false },
    { existing: "false", relay: true },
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

  it.each([
    ...policyRaces.map((race) => ({ ...race, ownership: "current" as const })),
    { existing: "false", relay: false, ownership: "stale checkout" },
    { existing: "absent", relay: true, ownership: "changed lease" },
  ] as const)(
    "orders policy publication after the allow and settles a landed push (initial $existing, relay=$relay, $ownership)",
    async ({ existing, relay, ownership }) => {
      const f = await sshFixture();
      const initialHeadSha = "a".repeat(40);
      const landedHeadSha = "b".repeat(40);
      const newerHeadSha = "c".repeat(40);
      await installTestCodeTarget(seed.db, f.taskId, { initialHeadSha });
      await createObserver(f, true);
      await seedRule(f, existing);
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
      const ackGate = makeGate();
      const replyGate = gateBeforeCommit(request);
      if (relay)
        atPermissionBoundary = (boundary) => physicalBoundary(boundary, replyGate.db, true);

      let allow: Promise<void> | undefined;
      let refresh: ReturnType<typeof publishRule> | undefined;
      try {
        if (existing === "false") {
          atRuleAck = async () => {
            ackGate.arrive();
            await ackGate.released;
          };
          refresh = publishRule(f);
          // Reservation and socket send have completed. Only settlement can refuse.
          await awaitGateBeforeSettle(ackGate, refresh, "rule observation before settlement");
        }
        allow = sendGitPushSshPermission(relay ? request.db : replyGate.db, args);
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

        if (refresh) ackGate.release();
        else refresh = publishRule(f); // With no row, reservation itself must refuse.
        const denied = await settleWithoutLockWait(
          writer,
          refresh.then(
            () => {
              throw new Error("Publisher committed before the socket transaction released");
            },
            (error: Error) => pgErrorInfo(error),
          ),
        );
        expect(denied.code).toBe("55P03");
        expect(await readRule(f)).toBe(existing === "false" ? false : undefined);
        replyGate.release();
        await allow;
        atRuleAck = undefined;
        await expect(publishRule(f)).resolves.toBe(true);
        expect(await readRule(f)).toBe(true);

        const readLease = async () => {
          const [task] = await env.readCommitted<{ code_target_remote_head_sha: string | null }>(
            "SELECT code_target_remote_head_sha FROM tasks WHERE id = $1",
            [f.taskId],
          );
          return task?.code_target_remote_head_sha;
        };
        expect(await readLease()).toBe(initialHeadSha);
        if (ownership === "stale checkout")
          await writer.db
            .update(agents)
            .set({ turnIncarnationId: randomUUID() })
            .where(eq(agents.id, f.coordinator.id));
        if (ownership === "changed lease")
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
        expect(await readLease()).toBe(
          ownership === "current"
            ? landedHeadSha
            : ownership === "changed lease"
              ? newerHeadSha
              : initialHeadSha,
        );
      } finally {
        ackGate.release();
        replyGate.release();
        await Promise.allSettled([allow, refresh]);
      }
    },
  );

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

  it.each(["current", "stale"] as const)(
    "settles a certified-unsent SSH start under publisher contention for a %s checkout",
    async (ownership) => {
      const f = await sshFixture();
      const push = await admit(f);
      const held = makeGate();
      // This is the project's lock mode in both reservation and settlement.
      // Hold only that lock so contention cannot come from credential or runtime rows.
      const holding = writer.db.transaction(async (tx) => {
        await tx.execute(sql`SELECT id FROM projects WHERE id = ${f.projectId} FOR SHARE`);
        held.arrive();
        await held.released;
      });
      let driving: ReturnType<typeof drive> | undefined;
      let effects: ReturnType<typeof runOwnerEffects> | undefined;
      try {
        await awaitGateBeforeSettle(held, holding, "publisher's project SHARE");
        atStartBoundary = async (args) => {
          try {
            await physicalBoundary(args, seed.db, ownership === "stale");
          } catch (error) {
            if (ownership === "stale")
              await request.db
                .update(agents)
                .set({ turnIncarnationId: randomUUID() })
                .where(eq(agents.id, f.coordinator.id));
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
        expect(task?.dirty).toBe(ownership === "current");

        held.release();
        await holding;
        atStartBoundary = undefined;
        const fresh = await admit(f);
        expect(fresh.pushId).not.toBe(push.pushId);
        expect(await drive(f, fresh.pushId)).toMatchObject({ state: "running" });
        expect(sent).toEqual([
          expect.objectContaining({ type: "GitPushSsh", pushId: fresh.pushId }),
        ]);
      } finally {
        held.release();
        await Promise.allSettled([holding, driving, effects]);
      }
    },
  );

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

  it("rejects a stale dispatch instance even on an otherwise current socket", async () => {
    const f = await sshFixture();
    const push = await admit(f);
    expect(await drive(f, push.pushId)).toMatchObject({ state: "running" });
    await writer.db
      .update(runtimes)
      .set({ activeInstanceId: crypto.randomUUID() })
      .where(eq(runtimes.id, f.runtimeId));
    await startPermission(f, push.pushId).send();
    expectNoAllow();
  });
});

describePostgres("account Git PAT authority races", () => {
  it("pinned CI never stages diagnostic uploads for ambiguous owners", async () => {
    await pinnedFixture();
    const f = await pinnedFixture("github", { otherToken: true });
    f.replies.push(inventory("failure"));
    expect(await f.run()).toMatchObject({ inventoryStatus: "failed" });
    expect(f.sends).toEqual(["readCommitChecks"]);
    expect(await f.db.select().from(uploads)).toHaveLength(0);
    expect((await f.db.select().from(integrationInbox))[0]?.payload).toMatchObject({
      uploadRefs: "",
      failureSummary: `CI failed on ${sha}: build`,
      failureSummaryFormat: "markdown",
    });
  });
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

  it.each([empty, vanished])(
    "pinned CI retries vanished children after a bound diagnostic %j",
    async (diagnostic) => {
      const f = await pinnedFixture("gitlab");
      const a = await f.attempt();
      f.replies.push(vanished, diagnostic);
      const retry = await f.run();
      expect(retry.retryGaveUpAt).toBeNull();
      expect(await f.db.select().from(externalFailureCauses)).toContainEqual(
        expect.objectContaining({ disposition: "transient", blockedAt: null }),
      );
      expect(retry.dueAt).toBeInstanceOf(Date);
      expect(retry.coveredDemandRevision).toBeNull();
      expect(retry.pendingAttempts).toHaveLength(1);
      expect(await a.ready()).toBe(false);
      expect(await f.run()).toMatchObject({ inventoryStatus: "passed", dueAt: null });
      expect(f.sends).toEqual([
        "getPullRequestTarget",
        "readCommitChecks",
        "readCommitChecks",
        "getPullRequestTarget",
        "readCommitChecks",
      ]);
      expect(await a.ready()).toBe(true);
    },
  );

  it("pinned CI distinguishes missing, unknown, verified empty and grace", async () => {
    const f = await pinnedFixture("gitlab");
    const a = await f.attempt();
    f.replies.push(
      { status: "missing_commit" },
      { status: "unknown" },
      { ...empty, mrPipelineId: null },
    );
    expect(await f.run()).toMatchObject({
      dueAt: null,
      inventoryStatus: null,
      coveredDemandRevision: null,
      pendingAttempts: [],
    });
    expect(await a.ready()).toBe(false);
    await a.request();
    expect(await f.run()).toMatchObject({
      coveredDemandRevision: null,
      inventoryStatus: "unknown",
      dueAt: expect.any(Date) as Date,
    });
    expect(await a.ready()).toBe(false);
    expect(await f.run()).toMatchObject({ inventoryStatus: "empty", dueAt: null });
    expect(
      await f.db.transaction((tx) =>
        readPinnedReviewReadiness(tx, {
          taskId: f.taskId,
          sha,
          attemptId: a.attemptId,
          phaseChangedAt: clock,
          now: clock,
        }),
      ),
    ).toBe(false);
    expect(await a.ready()).toBe(true);
  });

  it("pinned CI consumes a standalone branch replacement and stays settled after restart", async () => {
    const f = await pinnedFixture("gitlab", { pushOnly: true });
    await stagedHint(await f.read(), "11");
    const sample = inventory();
    const current = { ...sample, items: sample.items.map((i) => ({ ...i, id: "12" })) };
    f.replies.push(
      { ...current, commonReplacements: [{ previous: "11", current: "12" }] },
      current,
    );
    expect(await f.run()).toMatchObject({
      inventoryStatus: "passed",
      terminalDemand: false,
      dueAt: null,
    });
    await machine().restart();
    expect(await f.read()).toMatchObject({
      inventoryStatus: "passed",
      terminalDemand: false,
      dueAt: null,
    });
    expect(
      await f.db.select().from(integrationInbox).where(eq(integrationInbox.eventType, "ci")),
    ).toHaveLength(1);
  });

  it.each([
    [true, false],
    [false, false],
    [true, true],
    [false, true],
  ] as const)(
    "pinned CI releases committed green under a task lock (push only: %s, new demand: %s)",
    async (pushOnly, renew) => {
      const f = await pinnedFixture("github", { pushOnly });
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
      if (renew) expect(await f.demand()).toBe(true);
      const before = await f.read();
      if (renew) {
        expect(before.demandRevision).toBeGreaterThan(green.demandRevision);
        expect(before.dueAt).toBeInstanceOf(Date);
      }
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
      if (renew) {
        if (!fresh) throw Error("lost fresh demand");
        await f.job.complete(fresh, await f.job.run(fresh));
        expect(f.sends).toEqual(["readCommitChecks", "readCommitChecks"]);
        expect(await f.job.claim(f.id, pastLease)).toBeNull();
      } else expect(fresh).toBeNull();
      expect(await f.read()).toMatchObject({
        inventoryStatus: "passed",
        coveredDemandRevision: before.demandRevision,
        retryAttempts: 0,
        claimToken: null,
        dueAt: null,
      });
      expect(await f.db.select().from(integrationInbox)).toHaveLength(1);
    },
  );

  it.each([
    ["project", false, "live"],
    ["project", true, "live"],
    ["head", false, "live"],
    ["account", false, "live"],
    ["credential", false, "live"],
    ["project", false, "expired"],
    ["project", false, "replaced"],
    ["project", false, "deleting"],
    ["account", false, "account deletion"],
    ["project", false, "survivor"],
    ["project", true, "survivor"],
    ["project", false, "rollback"],
    ["project", true, "rollback"],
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
      const survivor = state === "survivor" || state === "shared retry";
      const shared = survivor || state === "rollback";
      const deleting = survivor || state === "deleting";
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
        } else if (state === "account deletion") {
          await holder.query(
            "update accounts set deletion_started_at=clock_timestamp() where id=$1",
            [accountId],
          );
        } else if (state !== "live") {
          await writer.query(
            state === "expired"
              ? "update forge_ci_head_states set claim_until=to_timestamp(1) where id=$1"
              : "update forge_ci_head_states set claim_token='successor' where id=$1",
            [f.id],
          );
          before = await f.read();
        }
      } finally {
        await holder.query(deleting || state === "account deletion" ? "commit" : "rollback");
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

  it("pinned CI rearms the survivor instead of accepting a departed reader's pending poll", async () => {
    const b = await pinnedFixture("github", { pushOnly: true });
    const a = await pinnedFixture("github", { pushOnly: true, otherToken: true });
    const claim = await a.claim();
    expect(claim.reader.projectId).toBe(a.projectId);
    a.replies.push(inventory(null));
    const pending = await a.job.run(claim);
    if (!("next" in pending) || !pending.next) throw Error("missing safety poll");
    expect((await a.read()).inventoryStatus).toBe("pending");
    await writer.query(
      "update projects set canvas_deletion_started_at=clock_timestamp() where id=$1",
      [a.projectId],
    );
    await a.job.complete(claim, pending);
    const after = await b.read();
    expect(after.dueAt).toBeInstanceOf(Date);
    expect(after.dueAt).not.toEqual(pending.next);
    const fresh = await b.job.claim(b.id);
    expect(fresh?.reader.projectId).toBe(b.projectId);
    if (!fresh) throw Error("missing survivor");
    await b.job.complete(fresh, await b.job.run(fresh));
    expect(await b.read()).toMatchObject({
      inventoryStatus: "passed",
      retryAttempts: 0,
      claimToken: null,
    });
  });

  it("pinned CI keeps push-only pending recovery until a newer landing", async () => {
    const f = await pinnedFixture("github", { pushOnly: true });
    f.replies.push(inventory(null));
    expect(await f.run()).toMatchObject({
      inventoryStatus: "pending",
      dueAt: expect.any(Date) as Date,
    });
    expect(await f.run()).toMatchObject({ inventoryStatus: "passed", dueAt: null });
    await f.demand();
    f.replies.push(inventory(null));
    await f.run();
    await f.push(later);
    expect(await f.job.claim(f.id, clock)).toBeNull();
    expect((await f.read()).dueAt).toBeNull();
    expect(await f.demand()).toBe(false);
    expect(f.sends).toHaveLength(3);
    const a = await f.attempt();
    expect(await f.run()).toMatchObject({ inventoryStatus: "passed" });
    expect(await a.ready()).toBe(false);
  });

  it.each([true, false])(
    "pinned CI parks without proof support and recovers only live owners (advanced: %s)",
    async (advanced) => {
      const f = await pinnedFixture("gitlab", { pushOnly: true, unsupported: true });
      await f.connect([GITLAB_CI_PROOF, "gitlab-ci-proof-v5"]);
      const parked = await f.run();
      expect(parked).toMatchObject({
        dueAt: null,
        runtimeUnplaceableSince: expect.any(Date) as Date,
      });
      expect(f.sends).toHaveLength(0);
      if (advanced) await f.push(later);
      await f.connect();
      await f.job.rearm(f.id);
      if (advanced) {
        expect(await f.job.claim(f.id, clock)).toBeNull();
        expect((await f.read()).dueAt).toBeNull();
      } else
        expect(await f.run()).toMatchObject({
          demandRevision: parked.demandRevision,
          inventoryStatus: "passed",
        });
    },
  );

  it("pinned CI retains independent PR ownership after a newer branch landing", async () => {
    const f = await pinnedFixture();
    await f.push(sha);
    await f.push(later);
    expect(await f.db.transaction((tx) => demandPinnedCi(tx, { taskId: f.taskId, sha }))).toBe(
      false,
    );
    expect(await f.run()).toMatchObject({ inventoryStatus: "passed" });
    expect(await f.pr()).toMatchObject({ ci_build: "success" });
  });

  it("pinned CI ignores closed MR hints while recovering a shared push", async () => {
    const stale = await pinnedFixture("gitlab");
    const live = await pinnedFixture("gitlab", { pushOnly: true, otherToken: true });
    live.hooks.failedMr = 7;
    await stale.db
      .update(taskStates)
      .set({ phase: "closed", outcome: "success", closureCause: "user", finishedAt: new Date() })
      .where(eq(taskStates.taskId, stale.taskId));
    expect(await live.run()).toMatchObject({ inventoryStatus: "passed" });
    expect(live.sends).toEqual(["readCommitChecks"]);
    expect(await stale.pr()).not.toHaveProperty("ci_build");
  });

  it.each(["claim", "head", "attempt", "revision", "lease", "closed"] as const)(
    "pinned CI rejects stale %s at settlement",
    async (change) => {
      const f = await pinnedFixture();
      await f.attempt();
      f.hooks.after = async () => {
        if (change === "revision") await f.demand();
        if (change === "claim") await f.db.update(heads).set({ claimToken: "other" });
        if (change === "lease") await f.db.update(heads).set({ claimUntil: new Date(0) });
        if (change === "head")
          await f.db
            .update(artifacts)
            .set({ refData: { ...f.data, headSha: later } })
            .where(eq(artifacts.id, f.artifactId));
        if (change === "attempt")
          await f.db.update(resultAttempts).set({ state: "changes_requested" });
        if (change === "closed")
          await f.db
            .update(taskStates)
            .set({
              phase: "closed",
              outcome: "success",
              closureCause: "user",
              finishedAt: new Date(),
            })
            .where(eq(taskStates.taskId, f.taskId));
      };
      expect(await f.run()).toMatchObject({ generation: 0, inventoryStatus: null });
      expect(await f.pr()).not.toHaveProperty("ci_build");
      expect(await f.db.select().from(integrationInbox)).toHaveLength(0);
    },
  );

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

  it("pinned CI retains current demand through expiry until verified PAT replacement", async () => {
    const f = await pinnedFixture();
    const a = await f.attempt();
    const demand = await f.read();
    const { row } = await snapshot(f.baseline.integrationId);
    await f.db
      .update(accountIntegrations)
      .set({
        config: { ...gitPatConfigSchema.parse(row?.config), expiresAt: new Date(0).toISOString() },
      })
      .where(eq(accountIntegrations.id, f.baseline.integrationId));
    expect(await f.job.claim(f.id, clock)).toBeNull();
    expect(await f.read()).toMatchObject({
      demandRevision: demand.demandRevision,
      pendingAttempts: demand.pendingAttempts,
      dueAt: demand.dueAt,
      claimToken: null,
      eligibleCheckedAt: null,
    });
    expect(f.sends).toHaveLength(0);
    expect(await f.db.select().from(externalFailureCauses)).toHaveLength(0);
    await replaceGitPat(f.db, { ...f.baseline, token: await sign(REPLACEMENT) });
    expect(await f.run()).toMatchObject({
      demandRevision: demand.demandRevision,
      inventoryStatus: "passed",
    });
    expect(await a.ready()).toBe(true);
  });

  it("pinned CI cannot use an MR number without its immutable identity", async () => {
    const f = await pinnedFixture("gitlab");
    const original = await f.attempt();
    const data: Partial<typeof f.data> = { ...f.data };
    delete data.providerId;
    await f.db.update(artifacts).set({ refData: data }).where(eq(artifacts.id, f.artifactId));
    expect(await f.job.claim(f.id, clock)).toBeNull();
    expect(await f.read()).toMatchObject({
      generation: 0,
      inventoryStatus: null,
      coveredDemandRevision: null,
      dueAt: expect.any(Date) as Date,
    });
    expect(f.sends).toHaveLength(0);

    const live = await pinnedFixture("gitlab", { otherToken: true, mr: 8 });
    const attempt = await live.attempt();
    expect(await live.run()).toMatchObject({ inventoryStatus: "passed", dueAt: null });
    expect(live.mrReads).toEqual([8]);
    expect(await original.ready()).toBe(false);
    expect(await original.request()).toBe(false);
    expect((await f.read()).pendingAttempts.map((p) => p.attemptId)).toEqual([original.attemptId]);
    expect(live.sends).toEqual(["getPullRequestTarget", "readCommitChecks"]);
    expect(await attempt.ready()).toBe(true);
    expect(await f.pr()).not.toHaveProperty("ci_build");
    expect(
      await f.db.transaction((tx) =>
        readPinnedArtifactCi(tx, {
          taskId: f.taskId,
          artifactId: f.artifactId,
          sha,
          anchor: new Date(0),
          now: clock,
        }),
      ),
    ).toBe(false);
    await f.db.update(artifacts).set({ refData: f.data }).where(eq(artifacts.id, f.artifactId));
    await f.job.rearm(f.id);
    expect(await live.run()).toMatchObject({ inventoryStatus: "passed", dueAt: null });
    expect(live.mrReads).toEqual([8, 7, 8]);
    expect(await original.ready()).toBe(true);
    expect(await f.read()).toMatchObject({ generation: 2, pendingAttempts: [] });
    expect((await f.db.select().from(integrationInbox)).map((r) => r.payload)).toContainEqual(
      expect.objectContaining({
        settlement: {
          headStateId: f.id,
          generation: 2,
          attempts: [{ taskId: f.taskId, attemptId: original.attemptId }],
        },
      }),
    );
    await original.request();
    expect(await live.run()).toMatchObject({ generation: 2, pendingAttempts: [] });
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

  it.each([false, true])(
    "pinned CI switches only on fresh work after reader denial (in flight: %s)",
    async (race) => {
      const other = await pinnedFixture();
      const f = await pinnedFixture("github", { otherToken: true });
      const c = await f.claim();
      expect(c.reader.projectId).toBe(f.projectId);
      if (race)
        f.hooks.after = async () => {
          await other.demand();
        };
      f.replies.push(denied);
      await f.job.complete(c, await f.job.run(c));
      expect(f.sends).toHaveLength(1);
      if (race) expect((await f.read()).dueAt).toBeInstanceOf(Date);
      expect(
        (await f.db.select().from(externalFailureCauses)).some((r) => r.blockedAt !== null),
      ).toBe(true);
      const second = await f.claim();
      expect(second.reader.projectId).toBe(other.projectId);
      f.hooks.after = undefined;
      await f.job.complete(second, await f.job.run(second));
      expect(await f.pr()).toMatchObject({ ci_build: "success" });
      expect(await other.pr()).toMatchObject({ ci_build: "success" });
    },
  );

  it.each([false, true])(
    "pinned CI rejects a denial after the original reader starts deletion (new demand: %s)",
    async (renew) => {
      const b = await pinnedFixture();
      const a = await pinnedFixture("github", { otherToken: true });
      const claim = await a.claim();
      expect(claim.reader.projectId).toBe(a.projectId);
      expect(claim.owners).toHaveLength(2);
      a.replies.push(denied);
      const denial = await a.job.run(claim);
      expect(denial).toMatchObject({ external: { failure: { disposition: "access" } } });
      const before = await a.read();
      await writer.query(
        "update projects set canvas_deletion_started_at=clock_timestamp() where id=$1",
        [a.projectId],
      );
      if (renew) await b.demand();
      await a.job.complete(claim, denial);
      expect(await a.db.select().from(externalFailureCauses)).toEqual([]);
      expect(await writer.query("select work_id from external_failure_blocked_work")).toEqual([]);
      const current = await b.read();
      expect(current).toMatchObject({
        id: before.id,
        claimToken: null,
        retryAttempts: before.retryAttempts,
        retryLastError: before.retryLastError,
        retryNotBefore: before.retryNotBefore,
      });
      expect(current.dueAt).toBeInstanceOf(Date);
      const next = await b.claim();
      expect(next.reader.projectId).toBe(b.projectId);
      expect(next.owners.map((o) => o.taskId)).toEqual([b.taskId]);
      await b.job.complete(next, await b.job.run(next));
      expect(await b.pr()).toMatchObject({ ci_build: "success" });
      expect(a.sends).toEqual(["readCommitChecks", "readCommitChecks"]);
    },
  );

  it.each([
    ["ordinary", false],
    ["ordinary", true],
    ["restart", false],
    ["restart", true],
    ["committed", false],
    ["external only", false],
  ] as const)(
    "pinned CI preserves shared retry after reader loss (%s, new demand: %s)",
    async (path, renew) => {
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
      if (path === "external only") {
        // A clean head can share an existing credential/operation failure.
        await a.db
          .update(heads)
          .set({
            retryAttempts: 0,
            retryNotBefore: null,
            retryFirstFailedAt: null,
            retryLastError: null,
            dueAt: new Date(1000),
          })
          .where(eq(heads.id, a.id));
      } else
        await writer.query(
          "update forge_ci_head_states set retry_not_before=to_timestamp(1), due_at=to_timestamp(1) where id=$1",
          [a.id],
        );
      const claimForRead = async () => {
        if (path !== "external only") return a.claim();
        // Seed the shared failure between claim and send: preflight would
        // otherwise copy its first-failure clock into the local head.
        await a.db.delete(externalFailureCauses);
        const clean = await a.claim();
        expect(clean.row).toMatchObject({
          retryAttempts: 0,
          retryNotBefore: null,
          retryFirstFailedAt: null,
          retryLastError: null,
          retryGaveUpAt: null,
        });
        await a.db.insert(externalFailureCauses).values(episode);
        return clean;
      };
      const before = await a.read();
      expect(before.retryAttempts).toBe(path === "external only" ? 0 : 1);
      const remove = async () => {
        await writer.query(
          "update projects set canvas_deletion_started_at=clock_timestamp() where id=$1",
          [a.projectId],
        );
        if (renew) await b.demand();
        return a.read();
      };
      let captured: Awaited<ReturnType<typeof a.read>> | undefined;
      a.hooks.after = async () => {
        a.hooks.after = undefined;
        if (path !== "committed" && path !== "external only") captured = await remove();
      };
      if (path === "restart") await machine().restart();
      else {
        const claim = await claimForRead();
        expect(claim.reader.projectId).toBe(a.projectId);
        const response = await a.job.run(claim);
        if (path === "committed") captured = await remove();
        if (path === "external only") {
          expect(response.externalSuccesses?.some((s) => s.observedFailure)).toBe(true);
          await a.db
            .update(taskStates)
            .set({
              phase: "closed",
              outcome: "success",
              closureCause: "user",
              finishedAt: new Date(),
            })
            .where(eq(taskStates.taskId, a.taskId));
          captured = await a.read();
        }
        expect(await causes()).toEqual(episode);
        await a.job.complete(claim, response);
      }
      if (!captured) throw Error("missing reader loss barrier");
      expect(a.sends).toEqual(["readCommitChecks", "readCommitChecks"]);
      expect(await causes()).toEqual(episode);
      const after = await b.read();
      expect(after).toMatchObject({
        inventoryStatus: path === "committed" || path === "external only" ? "passed" : null,
        generation: captured.generation,
        demandRevision: captured.demandRevision,
        retryAttempts: before.retryAttempts,
        retryNotBefore: before.retryNotBefore,
        retryFirstFailedAt: before.retryFirstFailedAt,
        retryLastError: before.retryLastError,
      });
      if (renew) {
        expect(captured.dueAt).toBeInstanceOf(Date);
        expect(after.dueAt).toEqual(captured.dueAt);
      }
      if (path === "restart") {
        // Advance the abandoned lease and any fresh demand past its trailing edge.
        await writer.query(
          "update forge_ci_head_states set claim_until=case when claim_token is not null then to_timestamp(1) end, due_at=case when due_at is not null then to_timestamp(1) end where id=$1",
          [a.id],
        );
        await machine().restart();
      } else {
        const next = await claimForRead();
        expect(next.reader.projectId).toBe(b.projectId);
        await b.job.complete(next, await b.job.run(next));
      }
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
    },
  );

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
  it.each([
    ["github", false],
    ["gitlab", false],
    ["github", true],
  ] as const)(
    "pinned CI resumes only the retained current attempt on covered %s inventory (stale: %s)",
    async (provider, stale) => {
      const first = await pinnedFixture(provider);
      const a = await first.attempt();
      const other = await pinnedFixture(provider, { otherToken: true });
      const b = await other.attempt();
      const { row } = await snapshot(first.baseline.integrationId);
      await first.db
        .update(accountIntegrations)
        .set({
          config: {
            ...gitPatConfigSchema.parse(row?.config),
            expiresAt: new Date(0).toISOString(),
          },
        })
        .where(eq(accountIntegrations.id, first.baseline.integrationId));
      const pass = await other.run();
      expect(pass).toMatchObject({ generation: 1, inventoryStatus: "passed", dueAt: null });
      expect(pass.pendingAttempts.map((p) => p.attemptId)).toEqual([a.attemptId]);
      expect(await b.ready()).toBe(true);
      if (stale)
        await first.db
          .update(resultAttempts)
          .set({ state: "changes_requested" })
          .where(eq(resultAttempts.id, a.attemptId));
      await replaceGitPat(first.db, {
        ...first.baseline,
        token: await sign("fresh-pat", provider === "github" ? ORIGIN : GITLAB_ORIGIN),
      });
      await first.job.rearm(first.id);
      if (stale) {
        expect(await first.job.claim(first.id, clock)).toBeNull();
        expect(await first.db.select().from(integrationInbox)).toHaveLength(1);
        expect(await a.ready()).toBe(false);
        return;
      }
      expect(await first.run()).toMatchObject({
        generation: 2,
        inventoryStatus: "passed",
        pendingAttempts: [],
        dueAt: null,
        demandRevision: pass.demandRevision,
      });
      expect(await a.ready()).toBe(true);
      await first.job.rearm(first.id);
      expect(await first.job.claim(first.id, clock)).toBeNull();
      const receipts = await first.db.select().from(integrationInbox);
      expect(receipts).toHaveLength(2);
      expect(receipts.map((r) => r.payload)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            settlement: {
              headStateId: first.id,
              generation: 1,
              attempts: [{ taskId: other.taskId, attemptId: b.attemptId }],
            },
          }),
          expect.objectContaining({
            settlement: {
              headStateId: first.id,
              generation: 2,
              episodeStart: 1,
              attempts: [{ taskId: first.taskId, attemptId: a.attemptId }],
            },
          }),
        ]),
      );
      await a.request();
      await b.request();
      expect(await other.run()).toMatchObject({ generation: 2, pendingAttempts: [], dueAt: null });
      expect(await first.db.select().from(integrationInbox)).toHaveLength(2);
    },
  );

  it.each(["pass", "same failure after pass", "different failure"])(
    "pinned CI gives a restored GitHub attempt only its missing failure after %s",
    async (history) => {
      const first = await pinnedFixture();
      const a = await first.attempt();
      const other = await pinnedFixture("github", { otherToken: true });
      const b = await other.attempt();
      const failed = inventory("failure");
      let generation = 0;
      if (history !== "pass") {
        other.replies.push(
          history === "different failure"
            ? { ...failed, items: failed.items.map((item) => ({ ...item, id: "8" })) }
            : failed,
        );
        expect(await other.run()).toMatchObject({
          generation: ++generation,
          inventoryStatus: "failed",
        });
        await b.request();
      }
      if (history !== "different failure") {
        expect(await other.run()).toMatchObject({
          generation: ++generation,
          inventoryStatus: "passed",
        });
        await b.request();
      }
      const { row } = await snapshot(first.baseline.integrationId);
      await first.db
        .update(accountIntegrations)
        .set({
          config: {
            ...gitPatConfigSchema.parse(row?.config),
            expiresAt: new Date(0).toISOString(),
          },
        })
        .where(eq(accountIntegrations.id, first.baseline.integrationId));
      other.replies.push(failed, failed, failed);
      expect(await other.run()).toMatchObject({
        generation: ++generation,
        inventoryStatus: "failed",
        pendingAttempts: [],
      });
      const episodeStart = generation;
      await replaceGitPat(first.db, { ...first.baseline, token: await sign("fresh-pat", ORIGIN) });
      expect(await a.request()).toBe(true);
      expect(await other.run()).toMatchObject({
        generation: ++generation,
        inventoryStatus: "failed",
        pendingAttempts: [],
      });
      expect(await a.ready()).toBe(false);
      await a.request();
      await b.request();
      expect(await other.run()).toMatchObject({ generation, pendingAttempts: [] });
      const receipts = await first.db.select().from(integrationInbox);
      expect(receipts).toHaveLength(generation);
      expect(receipts.map((r) => r.payload)).toContainEqual(
        expect.objectContaining({
          outcome: "failed",
          settlement: {
            headStateId: first.id,
            generation,
            episodeStart,
            attempts: [{ taskId: first.taskId, attemptId: a.attemptId }],
          },
        }),
      );
    },
  );

  it("pinned CI isolates a missing MR after positive commit proof", async () => {
    const a = await pinnedFixture("gitlab");
    const healthy = await a.attempt();
    const b = await pinnedFixture("gitlab", { otherToken: true, mr: 8 });
    const held = await b.attempt();
    b.replies.push(pipeline(11, 11, "failure"), pipeline(12));
    await b.run();
    expect(await healthy.ready()).toBe(false);
    expect(await held.ready()).toBe(true);
    const original = await b.pr();
    b.hooks.missingMr = 8;
    await healthy.request();
    b.replies.push(empty, pipeline(13));
    expect(await b.run()).toMatchObject({ inventoryStatus: "passed" });
    expect(await healthy.ready()).toBe(true);
    expect(await held.ready()).toBe(false);
    expect(await b.pr()).toEqual({
      ...original,
      gitlabCiProof: {
        head: b.id,
        mr: 8,
        requestId: "502",
        revision: (await b.read()).demandRevision,
        status: "displaced",
        clockId: "12",
      },
    });
  });
  it.each([11, 13])(
    "pinned CI reconciles retained common progress with no MR pipeline at branch pipeline %i",
    async (current) => {
      const f = await pinnedFixture("gitlab");
      const a = await f.attempt();
      await f.db
        .update(artifacts)
        .set({
          ciReconcileHead: sha,
          refData: {
            ...f.data,
            ci_obsolete: "failure",
            ci_obsolete_err: "superseded",
            ci_build: "running",
            ciRun: {
              pipelineId: 11,
              jobs: { build: { id: 99, name: "build", status: "running" } },
            },
          },
        })
        .where(eq(artifacts.id, f.artifactId));
      await stagedHint(await f.read(), "11");
      f.replies.push({
        ...pipeline(current, 99),
        mrPipelineId: null,
        ...(current === 11
          ? {}
          : { commonReplacements: [{ previous: "11", current: String(current) }] }),
      });
      expect(await f.run()).toMatchObject({
        inventoryStatus: "passed",
        terminalDemand: false,
        dueAt: null,
      });
      expect(await f.pr()).toMatchObject({ ci_build: "success", ciRun: { pipelineId: current } });
      const { derivePrStatus } = await import("@/lib/pr-status");
      expect(derivePrStatus((await f.pr()) ?? {}, undefined)).toMatchObject({
        mark: "green",
        errorLines: [],
      });
      expect(await a.ready()).toBe(true);
    },
  );
  it.each(["false", "true"])(
    "pinned CI clears scoped failure only on verified empty, preserving conflict %s",
    async (merge_conflict) => {
      const f = await pinnedFixture("gitlab");
      const a = await f.attempt();
      const { deriveCiState } = await import("@/lib/ci-status");
      await f.db
        .update(artifacts)
        .set({
          refData: {
            ...f.data,
            merge_conflict,
            ci_obsolete: "failure",
            ci_obsolete_err: "obsolete",
          },
        })
        .where(eq(artifacts.id, f.artifactId));
      f.replies.push(
        { ...pipeline(11, 11, "failure"), mrPipelineId: null },
        { status: "unknown" },
        { ...empty, mrPipelineId: null },
      );
      expect(await f.run()).toMatchObject({ inventoryStatus: "failed" });
      expect(await f.pr()).toMatchObject({ gitlabCiScope: { status: "failure" } });
      expect(deriveCiState((await f.pr()) ?? {}).errorLines).toEqual(["build"]);
      await a.request();
      expect(await f.run()).toMatchObject({ inventoryStatus: "unknown" });
      expect(await f.pr()).toMatchObject({ gitlabCiScope: { status: "failure" } });
      expect(await f.run()).toMatchObject({ inventoryStatus: "empty" });
      const pr = await f.pr();
      expect(pr).toMatchObject({ merge_conflict });
      expect(deriveCiState(pr ?? {})).toMatchObject({
        hasCiData: false,
        hasFailure: merge_conflict === "true",
      });
      if (merge_conflict === "false") expect(await a.ready()).toBe(true);
    },
  );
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
  const red = { gitlabCiScope: { status: "failure", failures: ["build"] } };
  it.each(["park", "reconnect"])("bounded Forge placement commits first: %s", async (first) => {
    const f = await pinnedFixture("gitlab", { unsupported: true });
    await f.db
      .update(artifacts)
      .set({ refData: { ...f.data, ...red } })
      .where(eq(artifacts.id, f.artifactId));
    const view = await watchCi(f);
    const claim = await f.claim();
    const outcome = await f.job.run(claim, true);
    const release = () => f.job.scheduledComplete(claim, outcome);
    const { completeTestHandshake } = await import("../helpers/runtime-admission");
    const { trace, INVALID_SPAN_CONTEXT } = await import("@opentelemetry/api");
    const { markRuntimeReady } = await import("@/server/runtime/connection");
    const runtime = await createTestRuntime(f.db, { accountId });
    async function admit(capabilities: readonly string[]) {
      const session = registerStubRuntimeSocket(runtime.runtimeId, capabilities);
      const acceptHandshake = vi.fn(() => true);
      await completeTestHandshake(
        f.db,
        {
          type: "Handshake",
          ...runtime,
          connectionId: session.connectionId,
          instanceId: TEST_RUNTIME_INSTANCE_ID,
          version: "test",
          availableAdapters: [],
          capabilities,
          store: { encrypted: false, tokenKid: null },
        },
        testSignalContext({ acceptHandshake }),
        trace.wrapSpanContext(INVALID_SPAN_CONTEXT),
      );
      expect(acceptHandshake).toHaveBeenCalledOnce();
      markRuntimeReady(runtime.runtimeId, session.connectionId, session.activeConnectionSeq);
    }
    await admit([]);
    if (first === "park") {
      await release();
      expect(await f.read()).toMatchObject({
        dueAt: null,
        runtimeUnplaceableSince: expect.any(Date) as Date,
      });
    }
    await admit(PINNED_GITLAB_CI);
    if (first === "reconnect") await release();
    expect((await f.read()).dueAt).not.toBeNull();
    expect((await view.fresh())?.ciOutcomeHandoff).toBeNull();
    let seen = false;
    f.hooks.after = () => {
      seen = view.frames.at(-1)?.entity?.ciOutcomeHandoff?.stage === "preparing";
      return Promise.resolve();
    };
    expect(await machineTick("ci")).toHaveLength(1);
    expect(seen).toBe(true);
    expect((await f.read()).runtimeUnplaceableSince).toBeNull();
  });

  it("pinned CI publishes park, refresh and settlement to an open task", async () => {
    const f = await pinnedFixture("gitlab", { unsupported: true });
    await f.db
      .update(artifacts)
      .set({ refData: { ...f.data, ...red } })
      .where(eq(artifacts.id, f.artifactId));
    const view = await watchCi(f);
    expect(view.initial?.ciOutcomeHandoff?.stage).toBe("preparing");
    expect((await f.run()).dueAt).toBeNull();
    expect(view.frames.at(-1)?.entity).toMatchObject({ ciOutcomeHandoff: null });
    await f.connect();
    await f.job.refresh(f.id);
    expect(view.frames.at(-1)).toMatchObject({
      toVersion: (await view.fresh())?.version,
      entity: { ciOutcomeHandoff: { stage: "preparing" } },
    });
    await f.run();
    expect(view.frames.at(-1)).toMatchObject({
      toVersion: (await view.fresh())?.version,
      entity: { ciOutcomeHandoff: null },
    });
  });

  it("pinned CI publishes settlement to a task without its own reader", async () => {
    const a = await pinnedFixture("gitlab");
    const b = await pinnedFixture("gitlab", { otherToken: true });
    b.replies.push(pipeline(11, 11, "failure"));
    await b.run();
    const view = await watchCi(a);
    await exactRefresh(a);
    expect(view.frames.at(-1)?.entity?.ciOutcomeHandoff?.stage).toBe("preparing");
    await writer.query(
      "update account_integrations set config=jsonb_set(config,'{expiresAt}',to_jsonb('2000-01-01T00:00:00.000Z'::text)) where id=$1",
      [a.baseline.integrationId],
    );
    b.replies.push(pipeline(12));
    await b.run();
    expect(await a.pr()).toMatchObject({ gitlabCiScope: { status: "failure" } });
    expect(await b.pr()).toMatchObject({ gitlabCiScope: { status: "success" } });
    expect(view.frames.at(-1)).toMatchObject({
      toVersion: (await view.fresh())?.version,
      entity: { ciOutcomeHandoff: null },
    });
  });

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
    return (id: number, head = sha, branchOnly = false) => {
      const delivery = "pipeline-" + id;
      const body = JSON.stringify({
        project_id: 41,
        project: { id: 41, web_url: GITLAB_REPO },
        object_kind: "pipeline",
        merge_request: branchOnly ? undefined : { iid: 7, id: 501, target_project_id: 41 },
        object_attributes: {
          id,
          source: branchOnly ? "push" : "merge_request_event",
          status: id === 15 ? "failed" : "success",
          sha: head,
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

  it.each([true, false])(
    "pinned CI shared MR retains both clocks through jobless restart (15 first: %s)",
    async (first) => {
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
          clock: (f === earlier) === first ? 15 : 14,
        });
      }
      b.replies.push(pipeline(14));
      await b.run();
      for (const o of owners) {
        expect(await o.attempt.ready()).toBe(true);
        await retainPipeline(o.f, o.clock);
      }
      for (const id of [15, 17]) {
        if (id === 17 && first) {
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
    },
  );

  it.each([true, false])(
    "pinned CI shared MR holds readerless proof (absent before first demand: %s)",
    async (absent) => {
      const a = await pinnedFixture("gitlab");
      const b = await pinnedFixture("gitlab", { otherToken: true, skipDemand: absent });
      const { row } = await snapshot(b.baseline.integrationId);
      if (!row) throw Error("missing peer");
      const access = (ok: boolean) =>
        b.db
          .update(accountIntegrations)
          .set({
            config: ok
              ? row.config
              : { ...gitPatConfigSchema.parse(row.config), expiresAt: new Date(0).toISOString() },
          })
          .where(eq(accountIntegrations.id, row.id));
      if (absent) await access(false);
      await retainPipeline(b, 14);
      b.replies.push(pipeline(14));
      await a.run();
      if (!absent) await access(false);
      await retainPipeline(a, 15);
      await exactRefresh(a, "15", { terminalMrPipeline: true });
      b.replies.push(jobless(16));
      const settled = await a.run();
      expect(await pipelineIds(settled)).toEqual(["14", "15", "16"]);
      expect(settled.projectIds.includes(b.projectId)).toBe(!absent);
      if (absent) expect((await b.pr())?.gitlabCiScope).toBeUndefined();
      const close = (f: Fixture) =>
        writer.query(
          "update task_states set phase='closed', outcome='abandoned',closure_cause='user',finished_at=now() where task_id=$1",
          [f.taskId],
        );
      const { sql } = await import("drizzle-orm");
      const expire = async () => {
        await writer.query("update forge_ci_head_states set created_at='2001-01-01'");
        return a.db.transaction((tx) =>
          machine().expireHead(
            tx,
            { keys: [a.id], created: "2001-01-01" },
            {
              now: sql`clock_timestamp()`,
              lock: () => Promise.resolve(true),
              delete: async () => {
                await tx.delete(heads).where(eq(heads.id, a.id));
                return true;
              },
            },
          ),
        );
      };
      if (absent) {
        const { drainMachine } = await import("@/server/integrations/forge/machine-deletion");
        await writer.query("update projects set canvas_deletion_started_at=now() where id=$1", [
          a.projectId,
        ]);
        await b.db.transaction((tx) => drainMachine(tx, accountId, [a.projectId]));
        expect((await b.read()).projectIds).toEqual([]);
        expect((await b.pr())?.gitlabCiProof).toMatchObject({ clockId: "14", pipelineId: "16" });
      } else await close(a);
      expect(await expire()).toBe(false);
      await machine().restart();
      await access(true);
      await b.demand();
      b.replies.push(pipeline(17));
      expect(await pipelineIds(await b.run())).toEqual(["17"]);
      expect(await b.pr()).toMatchObject({
        ciRun: { pipelineId: 17 },
        gitlabCiScope: { status: "success" },
      });
      await close(b);
      expect(await expire()).toBe(true);
    },
  );

  it("pinned CI shared MR keeps exact clock evidence even on the first held read", async () => {
    const a = await pinnedFixture("gitlab");
    const b = await pinnedFixture("gitlab", { otherToken: true });
    await retainPipeline(a, 14);
    await retainPipeline(b, 15);
    b.replies.push(pipeline(14));
    expect(await pipelineIds(await b.run())).toEqual(["14"]);
    await exactRefresh(a, "15", { terminalMrPipeline: true });
    b.replies.push(jobless(16));
    expect(await pipelineIds(await b.run())).toEqual(["14", "15", "16"]);
  });

  it.each(["common", "legacy"])(
    "pinned CI shared MR rejects %s head pointer as exact proof",
    async (mode) => {
      const f = await pinnedFixture("gitlab");
      const read = pipeline(14);
      f.replies.push({
        ...read,
        commonPipelineIds: ["14"],
        excludedTagPipelineIds: [],
        items: read.items.map((i) => ({ ...i, pipelineId: "14" })),
      });
      expect(await f.run()).toMatchObject({ inventoryStatus: "passed" });
      if (mode === "legacy")
        await writer.query(
          `update forge_ci_head_states set pr_witnesses='[{"prNumber":7,"coveredMrId":"501","pipelineSha":null,"pipelineId":"14","retainedMrPipelineId":"14"}]'`,
        );
      await exactRefresh(f, "14");
      f.replies.push(pipeline(17));
      expect(await f.run()).toMatchObject({ inventoryStatus: "unknown" });
      expect(await signedHints(f.db, await f.read())).toHaveLength(1);
      expect(await f.pr()).toMatchObject({ ciRun: { pipelineId: 14 } });
      await f.db.update(artifacts).set({ refData: f.data }).where(eq(artifacts.id, f.artifactId));
      f.replies.push(pipeline(17));
      expect(await signedHints(f.db, await f.run())).toHaveLength(1);
    },
  );

  it.each(["with jobs", "jobless"] as const)(
    "pinned CI advances a migrated pipeline clock on signed same-MR successor proof: %s",
    async (mode) => {
      const f = await pinnedFixture("gitlab");
      const a = await parkArtifactReview(f);
      const { pollRequest } = await import("@/server/integrations/forge/request-work");
      const { recoverMachineFacts } =
        await import("@/server/integrations/forge/staged-repository-facts");
      f.hooks.mergeable = true;
      const poll = await armFixtureRequest(f);
      expect(await pollRequest(reader.db, poll)).toBe(true);
      f.replies.push(pipeline(14));
      await f.run();
      expect(await a.ready()).toBe(true);
      await retainPipeline(f, 15);
      const { db } = f;
      const send = await signedPipeline(f);
      const view = await watchCi(f);
      expect((await send(15)).status).toBe(200);
      await recoverMachineFacts(db);
      expect(await pollRequest(reader.db, poll)).toBe(true);
      expect(view.frames.at(-1)?.entity?.reviewChecksPending).toBe(true);
      expect(await a.ready()).toBe(false);
      f.replies.push(mode === "jobless" ? jobless(16) : pipeline(16));
      const result = await f.run();
      expect(result.terminalDemand).toBe(false);
      expect(result.prWitnesses).toEqual([{ prNumber: 7, pipelineSha: null }]);
      expect((await f.pr())?.gitlabCiProof).toMatchObject({
        mr: 7,
        requestId: "501",
        pipelineId: "16",
        status: "passed",
      });
      expect(await f.pr()).toMatchObject({ ciRun: { pipelineId: mode === "jobless" ? 15 : 16 } });
      expect(await a.ready()).toBe(true);
      expect(view.frames.at(-1)).toMatchObject({
        toVersion: (await view.fresh())?.version,
        entity: { reviewChecksPending: false },
      });
      expect((await send(15)).status).toBe(200);
      await recoverMachineFacts(db);
      expect((await f.read()).demandRevision).toBe(result.demandRevision);
      await tickReview(db, f.taskId, clock);
      const notifications = () =>
        writer.query("select id from user_notifications where subject_ref=$1", [
          "review:" + f.taskId,
        ]);
      const delivered = await notifications();
      expect(delivered).toHaveLength(1);
      if (mode === "jobless") {
        await machine().restart();
        expect(await pipelineIds(await f.read())).toEqual(["15", "16"]);
        expect((await send(17)).status).toBe(200);
        await recoverMachineFacts(db);
        expect(await pollRequest(reader.db, poll)).toBe(true);
        expect(view.frames.at(-1)?.entity?.reviewChecksPending).toBe(true);
        expect(await a.ready()).toBe(false);
        f.replies.push(pipeline(17));
        expect(await f.run()).toMatchObject({
          terminalDemand: false,
          inventoryStatus: "passed",
          prWitnesses: [{ prNumber: 7, pipelineSha: null }],
        });
        expect(await f.pr()).toMatchObject({ ciRun: { pipelineId: 17 } });
        expect(await a.ready()).toBe(true);
        expect(view.frames.at(-1)).toMatchObject({
          toVersion: (await view.fresh())?.version,
          entity: { reviewChecksPending: false },
        });
        await machine().restart();
        const { maybeNotifyTaskReview } = await import("@/server/engine/review-notify");
        expect(await maybeNotifyTaskReview(db, f.taskId, clock, { machine: true })).toBe(false);
        expect(await notifications()).toEqual(delivered);
      }
    },
  );

  it.each(["failure", "success", "skipped", "no-proof", "common-head"] as const)(
    "pinned CI holds exact review through signed pipeline replacement: %s",
    async (mode) => {
      const conclusion = mode === "failure" ? "failure" : "success";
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
      if (mode === "no-proof" || mode === "common-head") await retainPipeline(a, 15);
      const view = await watchCi(a);
      await exactRefresh(a, "15", { terminalMrPipeline: mode !== "no-proof" });
      expect(view.frames.at(-1)?.entity?.reviewChecksPending).toBe(true);
      const future = new Date(Date.now() + 900000);
      if (mode !== "skipped") {
        const current =
          mode === "common-head"
            ? { ...pipeline(16), mrPipelineId: null }
            : pipeline(mode === "no-proof" ? 16 : 14);
        b.replies.push(
          current,
          mode === "common-head" ? withPush(pipeline(21), pipeline(16)) : pipeline(21),
        );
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

        if (mode === "no-proof") await exactRefresh(a, "15", { terminalMrPipeline: true });
        if (mode === "common-head") await exactRefresh(a, "16", { terminalMrPipeline: true });
      } else {
        expect(await ready()).toBe(false);
        expect(await notifications()).toHaveLength(0);
      }
      const next = mode === "failure" || mode === "success" ? 15 : 16;
      b.replies.push(pipeline(next, next, conclusion), pipeline(21));
      expect(await signedHints(a.db, await b.run())).toHaveLength(0);
      expect((await view.fresh())?.reviewChecksPending).toBe(false);
      expect(view.frames.at(-1)?.entity?.reviewChecksPending).toBe(false);
      expect(await attempt.ready()).toBe(conclusion === "success");
      expect(await ready()).toBe(conclusion === "success");
      await tickReview(a.db, a.taskId, new Date(future.getTime() + 86400000));
      expect(await notifications()).toHaveLength(conclusion === "success" ? 1 : 0);
    },
  );

  const refreshVariants = [
    "no-reader",
    "moved",
    "missing",
    "missing-commit",
    "held",
    "common",
  ] as const;
  it.each(refreshVariants)(
    "pinned CI scopes a running refresh across shared-head siblings: %s",
    async (variant) => {
      const mode = variant;
      const a = await pinnedFixture("gitlab");
      const b = await pinnedFixture("gitlab", { otherToken: true, mr: 8 });
      const attempt = await parkArtifactReview(b);
      b.replies.push(pipeline(11, 11, "failure"), { ...empty, mrPipelineId: null });
      await b.run();
      expect(await attempt.ready()).toBe(true);
      const view = await watchCi(a);
      const peer = await watchCi(b);
      expect(peer.initial?.ciReportDueBy).toBeTruthy();
      await exactRefresh(a);
      expect((await peer.fresh())?.ciReportDueBy).toEqual(peer.initial?.ciReportDueBy);
      expect(view.frames.at(-1)?.entity?.ciOutcomeHandoff?.stage).toBe("preparing");
      expect(await attempt.ready()).toBe(true);
      if (mode === "common") {
        await a.demand();
        expect(await attempt.ready()).toBe(false);
        return;
      }
      if (mode === "no-reader")
        await writer.query(
          "update account_integrations set config=jsonb_set(config,'{expiresAt}',to_jsonb('2000-01-01T00:00:00.000Z'::text)) where id=$1",
          [b.baseline.integrationId],
        );
      if (mode === "moved") b.hooks.movedMr = 8;
      if (mode === "missing") {
        b.hooks.missingMr = 8;
        b.replies.push(empty); // commit verification for the target 404
      }
      const c = await b.claim();
      if (mode !== "no-reader") {
        const { reconcilePinnedCiDemand } = await import("@/server/integrations/forge/ci-demand");
        await reconcilePinnedCiDemand(b.db, b.taskId);
        expect(await b.read()).toMatchObject({
          demandRevision: c.row.demandRevision,
          pendingAttempts: [],
        });
      }
      expect(peer.frames).toEqual([]);
      b.replies.push(
        mode === "missing-commit"
          ? { status: "missing_commit" }
          : pipeline(mode === "held" ? 10 : 12),
        { ...empty, mrPipelineId: null },
      );
      await b.job.complete(c, await b.job.run(c));
      if (mode === "no-reader") {
        expect(
          (await proofOwners(b.db, await b.read())).find((o) => o.mr === 8)?.proof?.status,
        ).toBe("empty");
        expect(peer.frames).toEqual([]);
      } else expect(await attempt.ready()).toBe(mode === "held");
      if (mode === "held") {
        expect((await view.fresh())?.ciOutcomeHandoff?.stage).toBe("preparing");
        expect(view.frames.at(-1)?.entity?.ciOutcomeHandoff?.stage).toBe("preparing");
        await writer.query(
          "update account_integrations set config=jsonb_set(config,'{expiresAt}',to_jsonb('2000-01-01T00:00:00.000Z'::text)) where id=$1",
          [b.baseline.integrationId],
        );
        b.replies.push(pipeline(12));
        const settled = await b.run();
        expect((await proofOwners(b.db, settled)).find((o) => o.mr === 8)?.proof?.status).toBe(
          "empty",
        );
      }
      if (mode === "held" || mode === "no-reader") {
        expect(await peer.fresh()).toMatchObject({
          reviewChecksPending: false,
          ciReportDueBy: peer.initial?.ciReportDueBy,
          version: peer.initial?.version,
        });
        expect(peer.frames).toEqual([]);
      } else {
        expect(await peer.fresh()).toMatchObject({
          reviewChecksPending: true,
          ciReportDueBy: null,
        });
        expect(peer.frames.at(-1)?.entity).toMatchObject({
          reviewChecksPending: true,
          ciReportDueBy: null,
        });
      }
      expect((await view.fresh())?.ciOutcomeHandoff).toBeNull();
    },
  );

  it("pinned CI delivers a covered peer once while the other MR is preparing", async () => {
    const a = await pinnedFixture("gitlab");
    const b = await pinnedFixture("gitlab", { otherToken: true, mr: 8 });
    await b.activate("b1");
    await b.attempt();
    b.replies.push(
      {
        ...empty,
        mrPipelineId: "11",
        commonPipelineIds: [],
        excludedTagPipelineIds: [],
        items: [failedItem("11", "target")],
      },
      pipeline(12, 12, "failure", "peer"),
    );
    const { ci } = machine();
    const c = await b.claim();
    await ci.complete(c, await ci.run(c));
    const delivery = (await b.read()).outcomeDeliveryId;
    if (!delivery) throw Error("missing peer delivery");
    const view = await watchCi(a);
    await exactRefresh(a);
    const held = await b.claim();
    expect(view.frames.at(-1)?.entity?.ciOutcomeHandoff?.stage).toBe("preparing");
    const { deliverMachineCi } = await import("@/server/integrations/forge/machine-receipts");
    expect(await deliverMachineCi(b.db, delivery)).toBe(1);
    expect(await deliverMachineCi(b.db, delivery)).toBe(0);
    expect(
      (await b.db.select().from(pendingAgentInputs)).filter(
        (r) => r.integrationDeliveryId === delivery,
      ),
    ).toHaveLength(1);
    expect((await view.fresh())?.ciOutcomeHandoff?.stage).toBe("preparing");
    await ci.complete(held, await ci.run(held));
  });

  const failedItem = (id: string, name: string, pipelineId = id, kind = "pipeline") => ({
    kind,
    id,
    name,
    pipelineId,
    attempt: null,
    status: "completed",
    conclusion: "failure",
  });
  it.each([false, true])(
    "pinned CI prepares a rearmed jobless failure despite stale running=%s",
    async (stale) => {
      const f = await pinnedFixture("gitlab");
      await f.attempt();
      if (stale)
        await f.db
          .update(artifacts)
          .set({ refData: { ...f.data, ci_old: "running" } })
          .where(eq(artifacts.id, f.artifactId));
      const inventory = {
        ...empty,
        items: [failedItem("12", "invalid-config")],
        mrPipelineId: "12",
        commonPipelineIds: [],
        excludedTagPipelineIds: [],
      };
      f.replies.push(inventory, inventory);
      await f.run();
      const { derivePrStatus } = await import("@/lib/pr-status");
      expect(derivePrStatus((await f.pr()) ?? {}, undefined)).toMatchObject({
        mark: "red",
        errorLines: ["invalid-config"],
      });
      const { recomputeTaskEntityFields } = await import("@/server/task-state/entity-recompute");
      const handoff = () =>
        f.db.transaction(
          async (tx) =>
            (
              await recomputeTaskEntityFields(tx, f.taskId, {
                entityFields: ["ciOutcomeHandoff"],
                internalFields: [],
              })
            )?.entity.ciOutcomeHandoff,
        );
      expect(await handoff()).toBeNull();
      const { mergeCiHeadDemand } = await import("@/server/integrations/forge/ci-demand");
      const { authority } = await f.read();
      await f.db.transaction((tx) =>
        mergeCiHeadDemand(tx, {
          authority,
          sha,
          projectIds: [f.projectId],
          prNumber: 7,
          terminal: true,
          terminalPipelineId: "12",
          observation: true,
          settled: true,
        }),
      );
      expect(await handoff()).toEqual({ headSha: sha, stage: "preparing" });
      await f.run();
      expect(await handoff()).toBeNull();
      expect(await f.db.select().from(integrationInbox)).toHaveLength(1);
    },
  );

  it("pinned CI keeps mixed failed jobs, bridges and independent jobless parents through replay", async () => {
    const f = await pinnedFixture("gitlab");
    await f.activate("b1");
    const a = await f.attempt();
    const mr = pipeline(12, 9, "failure", "build");
    const initial = {
      ...mr,
      commonPipelineIds: [],
      excludedTagPipelineIds: [],
      items: [
        failedItem("12", "mr-parent"),
        failedItem("9", "build", "12", "job"),
        failedItem("8", "bridge", "12", "bridge"),
      ],
      settlements: mr.settlements.map((s) => ({
        ...s,
        failed: ["build", "bridge"],
        errorByCheck: { build: "build error", bridge: "bridge error" },
      })),
    };
    const mixed = {
      ...initial,
      commonPipelineIds: ["15"],
      items: [...initial.items, failedItem("15", "invalid-config")],
    };
    f.replies.push(initial, mixed, mixed);
    const { ci } = machine();
    const { derivePrStatus } = await import("@/lib/pr-status");
    for (const n of [1, 2, 2]) {
      if (n === 2) await f.demand();
      const c = await f.claim();
      await ci.complete(c, await ci.run(c));
      expect(await a.ready()).toBe(false);
      expect(derivePrStatus((await f.pr()) ?? {}, undefined)?.errorLines).toEqual([
        "bridge error",
        "build error",
        ...(n === 2 ? ["invalid-config"] : []),
      ]);
      expect(await f.db.select().from(integrationInbox)).toHaveLength(n);
    }
    await machine().drain();
    const inputs = (await f.db.select().from(pendingAgentInputs)).filter(
      (i) => i.integrationDeliveryId,
    );
    expect(inputs).toHaveLength(1);
    const delivered = inputs[0]?.payload;
    for (const name of ["invalid-config", "bridge", "build"]) expect(delivered).toContain(name);
    expect(delivered).not.toContain("mr-parent");
  });

  it("pinned CI machine presents a failed branch alongside a green exact MR", async () => {
    const f = await pinnedFixture("gitlab");
    await f.activate("b1");
    await f.db.update(heads).set({ observedBranches: ["v1"] });
    const a = await f.attempt();
    const { deriveCiState } = await import("@/lib/ci-status");
    f.replies.push(withPush(pipeline(12), pipeline(15, 15, "failure", "branch-deploy")));
    const c = await f.claim();
    const { ci } = machine();
    await ci.complete(c, await ci.run(c));
    expect(await a.ready()).toBe(false);
    expect(deriveCiState((await f.pr()) ?? {}).hasFailure).toBe(true);
    await machine().drain();
    expect(
      (await f.db.select().from(pendingAgentInputs)).find((r) => r.integrationDeliveryId)?.payload,
    ).toContain("branch-deploy");
    expect(await f.db.select().from(resultAttempts)).toMatchObject([
      { state: "changes_requested" },
    ]);
  });
  it.each(["success", "failure"] as const)(
    "pinned CI independently delivers %s after excluding an older scope's high tag clock",
    async (conclusion) => {
      const held = await pinnedFixture("gitlab");
      const a = await held.attempt();
      const peer = await pinnedFixture("gitlab", { otherToken: true, mr: 8 });
      await peer.activate("b1");
      const b = await peer.attempt();
      await peer.db.update(heads).set({ observedBranches: ["v1"] });
      for (const [f, id] of [
        [held, 9],
        [peer, 20],
      ] as const)
        await f.db
          .update(artifacts)
          .set({ refData: { ...f.data, ciRun: { pipelineId: id, jobs: {} }, ci_old: "running" } })
          .where(eq(artifacts.id, f.artifactId));
      const branch = pipeline(10);
      peer.replies.push(
        { ...branch, mrPipelineId: null },
        {
          ...withPush(pipeline(12, 12, conclusion, "exact"), branch),
          excludedTagPipelineIds: ["20"],
        },
      );
      const c = await peer.claim();
      const { ci } = machine();
      await ci.complete(c, await ci.run(c));
      expect(await a.ready()).toBe(false);
      expect(await b.ready()).toBe(conclusion === "success");
      expect(await peer.pr()).toMatchObject({
        gitlabCiScope: { status: conclusion },
        ciRun: { pipelineId: 12 },
      });
      expect(await peer.pr()).not.toHaveProperty("ci_old");
      await machine().drain();
      const inputs = (await peer.db.select().from(pendingAgentInputs)).filter(
        (r) => r.integrationDeliveryId,
      );
      expect(inputs).toHaveLength(conclusion === "failure" ? 1 : 0);
      if (conclusion === "failure") expect(inputs[0]?.payload).toContain("exact");
    },
  );

  it.each([null, 11, 15])(
    "pinned CI holds only the missing retained lane against MR %s",
    async (current) => {
      const first = await pinnedFixture("gitlab");
      const a = await first.attempt();
      const other = await pinnedFixture("gitlab", { otherToken: true, mr: 8 });
      const b = await other.attempt();
      await other.db
        .update(artifacts)
        .set({
          refData: {
            ...other.data,
            ci_obsolete: "failure",
            ci_obsolete_err: "obsolete",
            ci_old: "running",
          },
        })
        .where(eq(artifacts.id, other.artifactId));
      const data = { ...first.data, ci_build: "running", ciRun: { pipelineId: 12, jobs: {} } };
      await first.db
        .update(artifacts)
        .set({ refData: data })
        .where(eq(artifacts.id, first.artifactId));
      await stagedHint(await first.read(), "12", 7);
      other.replies.push(
        current
          ? withPush(pipeline(current), pipeline(13))
          : { ...pipeline(13), mrPipelineId: null },
        withPush(pipeline(14), pipeline(13)),
        withPush(pipeline(12), pipeline(13)),
        withPush(pipeline(14), pipeline(13)),
      );
      const lag = await other.run();
      expect(lag.coveredDemandRevision).toBe(lag.demandRevision);
      expect((await first.pr())?.gitlabCiProof).toBeUndefined();
      expect(lag.dueAt).not.toBeNull();
      expect(lag.pendingAttempts).toMatchObject([{ attemptId: a.attemptId }]);
      expect(await first.pr()).toEqual(data);
      expect(await a.ready()).toBe(false);
      expect(await b.ready()).toBe(true);
      expect(await other.pr()).toMatchObject({ gitlabCiScope: { status: "success" } });
      expect(await signedHints(first.db, lag)).toHaveLength(1);
      const { recomputeTaskEntityFields } = await import("@/server/task-state/entity-recompute");
      const projection = () =>
        other.db.transaction((tx) =>
          recomputeTaskEntityFields(tx, other.taskId, {
            entityFields: ["ciOutcomeHandoff", "ciRunning"],
            internalFields: [],
          }),
        );
      expect((await projection())?.entity).toMatchObject({
        ciOutcomeHandoff: null,
        ciRunning: false,
      });
      await other.db
        .update(artifacts)
        .set({ refData: { ...(await other.pr()), ci_old: "success" } })
        .where(eq(artifacts.id, other.artifactId));
      expect((await projection())?.entity).toMatchObject({
        ciOutcomeHandoff: null,
        ciRunning: false,
      });
      expect(
        await first.db.select().from(integrationInbox).where(eq(integrationInbox.eventType, "ci")),
      ).toMatchObject([{ payload: { settlement: { attempts: [{ attemptId: b.attemptId }] } } }]);
      expect(await other.run()).toMatchObject({ generation: 2, pendingAttempts: [], dueAt: null });
      expect(await a.ready()).toBe(true);
      expect(await b.ready()).toBe(true);
    },
  );

  it.each([10, 11])(
    "pinned CI holds only push evidence across branch change to %i",
    async (next) => {
      const push = await pinnedFixture("gitlab", { pushOnly: true });
      const p = await push.attempt();
      const first = await pinnedFixture("gitlab", { otherToken: true });
      const a = await first.attempt();
      const other = await pinnedFixture("gitlab", { mr: 8 });
      const b = await other.attempt();
      other.replies.push(
        withPush(pipeline(12), pipeline(10, 10, "failure")),
        withPush(pipeline(13), pipeline(next)),
      );
      const row = await other.run();
      expect(row.pendingAttempts).toMatchObject([{ attemptId: p.attemptId }]);
      expect(row.dueAt).not.toBeNull();
      expect(await a.ready()).toBe(false);
      expect(await b.ready()).toBe(true);
      expect(await other.db.select().from(integrationInbox)).toHaveLength(2);
    },
  );

  it("pinned CI projects each repeated branch rerun without an MR clock", async () => {
    const f = await pinnedFixture("gitlab");
    const a = await f.attempt();
    const { derivePrStatus } = await import("@/lib/pr-status");
    for (const [id, running] of [
      [11, false],
      [12, true],
      [12, false],
      [13, true],
    ] as const) {
      await a.request();
      const sample = inventory(running ? null : "success");
      f.replies.push({
        ...sample,
        items: sample.items.map((i) => ({ ...i, id: String(id) })),
        settlements: [],
        mrPipelineId: null,
      });
      expect((await f.run()).inventoryStatus).toBe(running ? "pending" : "passed");
      const data = (await f.pr()) ?? {};
      expect(data).not.toHaveProperty("ciRun");
      expect(derivePrStatus(data, undefined)?.mark).toBe(running ? "green-pulse" : "green");
      expect(await a.ready()).toBe(!running);
    }
  });
  it("pinned CI preserves tag history across branch and exact MR transition", async () => {
    const f = await pinnedFixture("gitlab");
    const a = await f.attempt();
    const evidence = { ciRun: { pipelineId: 20, jobs: {} }, ci_release: "failure" };
    await f.db
      .update(artifacts)
      .set({ refData: { ...f.data, ...evidence } })
      .where(eq(artifacts.id, f.artifactId));
    const exact = withPush(pipeline(12), pipeline(10));
    f.replies.push(
      { ...pipeline(10), mrPipelineId: null, excludedTagPipelineIds: ["20"] },
      exact,
      exact,
    );
    for (const id of [10, 12, 12]) {
      await a.request();
      await f.run();
      const data = await f.pr();
      expect(data).toMatchObject({
        excludedTagCi: { [sha + ":20"]: evidence },
        gitlabCiScope: { status: "success" },
      });
      expect(data).not.toHaveProperty("ci_release");
      expect(await a.ready()).toBe(true);
      expect(data).toMatchObject({ ciRun: { pipelineId: id } });
    }
    f.hooks.advance = later;
    await machine().committed(f.taskId);
    await machine().drain();
    expect(await f.pr()).toMatchObject({
      headSha: later,
      excludedTagCi: { [sha + ":20"]: evidence },
    });
    expect(await f.pr()).not.toHaveProperty("ciRun");
    expect(await f.pr()).not.toHaveProperty("gitlabCiScope");
  });

  it.each(["tag", "legacy", "additional"])(
    "pinned CI reconciles terminal tag proof against %s demand",
    async (mode) => {
      const f = await pinnedFixture("gitlab");
      const a = await f.attempt();
      const hint = async (id: string) => stagedHint(await f.read(), id);
      await f.db
        .update(artifacts)
        .set({ refData: { ...f.data, ciRun: { pipelineId: 20, jobs: {} }, ci_release: "failure" } })
        .where(eq(artifacts.id, f.artifactId));
      if (mode === "legacy") await f.db.update(heads).set({ terminalDemand: true });
      else await hint("20");
      if (mode === "additional") await hint("21");
      f.replies.push({ ...empty, mrPipelineId: null, excludedTagPipelineIds: ["20"] });
      const row = await f.run();
      expect(row.terminalDemand || (await signedHints(f.db, row)).length > 0).toBe(mode !== "tag");
      expect(await a.ready()).toBe(mode === "tag");
      if (mode === "tag") {
        expect(row.inventoryStatus).toBe("empty");
        expect(await f.pr()).not.toHaveProperty("ci_release");
      }
    },
  );

  it.each(["moved", "missing-commit"])(
    "pinned CI retires a %s pointer after the last clock leaves an unsampled MR",
    async (mode) => {
      const a = await pinnedFixture("gitlab");
      const b = await pinnedFixture("gitlab", { otherToken: true, mr: 8 });
      b.replies.push(pipeline(14), pipeline(20));
      const initial = await b.run();
      expect(await pipelineIds(initial)).toContain("14");
      await exactRefresh(a);
      if (mode === "moved") b.hooks.movedMr = 7;
      b.replies.push(mode === "moved" ? pipeline(21) : { status: "missing_commit" });
      const invalid = await b.run();
      expect((await proofOwners(a.db, invalid)).find((o) => o.mr === 7)?.proof).toMatchObject({
        clockId: "14",
        status: "displaced",
      });
      expect((await a.pr())?.gitlabCiProof).not.toHaveProperty("pipelineId");
      await a.db.delete(artifacts).where(eq(artifacts.id, a.artifactId));
      b.hooks.movedMr = undefined;
      await exactRefresh(b, undefined, { prNumber: 8, signedRequestId: "502" });
      b.mrReads.length = 0;
      b.replies.push(pipeline(22));
      const refreshed = await b.run();
      expect(b.mrReads).toEqual([8]);
      expect(await pipelineIds(refreshed)).not.toContain("14");
    },
  );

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

  it.each(["empty", "advanced"])(
    "pinned CI retires an unsent exact failure before its same-task sibling (%s)",
    async (end) => {
      const f = await pinnedFixture("gitlab");
      await f.activate();
      await f.db.insert(artifacts).values({
        id: randomUUID(),
        type: "pr",
        taskId: f.taskId,
        projectId: f.projectId,
        seq: 3,
        prUrl: GITLAB_REPO + "/-/merge_requests/8",
        prNumber: 8,
        refData: { ...f.data, providerId: "502" },
      });
      const { ci } = machine();
      async function settle() {
        const c = await f.claim();
        await ci.complete(c, await ci.run(c));
      }
      f.replies.push({ ...failedPipeline(12), settlements: [] }, pipeline(13));
      await settle();
      const receipts = () =>
        writer.query(
          `select i.access_target#>>'{frozen,mr}' mr, i.access_target#>>'{frozen,recipients,0,disposition}' state from integration_inbox i where connection_key='forge_machine:ci:v1' and payload->>'outcome'='failed' order by mr`,
        );
      expect(await receipts()).toEqual([{ mr: "7", state: "pending" }]);
      if (end === "advanced")
        await writer.query(
          "update artifacts set ref_data=jsonb_set(ref_data,'{headSha}',to_jsonb($1::text)) where id=$2",
          ["e".repeat(40), f.artifactId],
        );
      else f.replies.push({ ...empty, mrPipelineId: null });
      await exactRefresh(f, undefined, { prNumber: 8, signedRequestId: "502" });
      f.replies.push(failedPipeline(15));
      await settle();
      await machine().drain();
      expect(await receipts()).toEqual([
        { mr: "7", state: "stale" },
        { mr: "8", state: "pending" },
      ]);
      expect(
        (await f.db.select().from(pendingAgentInputs)).filter((i) => i.integrationDeliveryId),
      ).toHaveLength(1);
    },
  );

  it.each([false, true])(
    "pinned CI invalidation preserves Sending only for admitted work across restart (%s)",
    async (admitted) => {
      const a = await pinnedFixture("gitlab");
      await a.activate();
      const view = await watchCi(a);
      const settle = async (sample: ReturnType<typeof pipeline>) => {
        a.replies.push(sample);
        const c = await a.claim();
        const { ci } = machine();
        await ci.complete(c, await ci.run(c));
      };
      await settle(failedPipeline(12));
      expect((await view.fresh())?.ciOutcomeHandoff?.stage).toBe("sending");
      if (admitted) await machine().drain();
      await a.demand();
      await settle(pipeline(14));
      const expected = admitted ? { headSha: sha, stage: "sending" } : null;
      expect((await view.fresh())?.ciOutcomeHandoff).toEqual(expected);
      if (!admitted) expect(view.frames.at(-1)?.entity?.ciOutcomeHandoff).toBeNull();
      await machine().restart();
      expect((await view.fresh())?.ciOutcomeHandoff).toEqual(expected);
      const inputs = (await a.db.select().from(pendingAgentInputs)).filter(
        (i) => i.integrationDeliveryId,
      );
      expect(inputs).toHaveLength(admitted ? 1 : 0);
      if (inputs[0]) {
        const { settleTransportReceipt } = await import("@/server/engine/input-transport");
        const sent = await sendMachineInput(a, inputs[0]);
        await a.db.transaction((tx) => settleTransportReceipt(tx, { ...sent, verdict: "started" }));
        expect((await view.fresh())?.ciOutcomeHandoff).toBeNull();
      }
    },
  );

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

  it("pinned CI refreshes branch coverage without reopening a served failure through expiry", async () => {
    const f = await pinnedFixture("gitlab", { pushOnly: true });
    await f.activate();
    const settle = async (sample: object) => {
      await f.demand();
      f.replies.push(sample);
      const c = await f.claim();
      const { ci } = machine();
      await ci.complete(c, await ci.run(c));
      return f.read();
    };
    const inputs = async () =>
      (await f.db.select().from(pendingAgentInputs)).filter((i) => i.integrationDeliveryId);
    const failed = inventory("failure");
    const initial = await settle(failed);
    await f.demand();
    await machine().drain();
    expect(await inputs()).toEqual([]);
    const refreshed = await settle(failed);
    expect(refreshed.generation).toBe(initial.generation);
    await machine().drain();
    const [queued] = await inputs();
    if (!queued) throw Error("missing branch input");
    const sent = await sendMachineInput(f, queued);
    const { settleTransportReceipt } = await import("@/server/engine/input-transport");
    await f.db.transaction((tx) => settleTransportReceipt(tx, { ...sent, verdict: "started" }));
    await writer.query("update integration_inbox set created_at='2001-01-01'");
    const { routingTasklessExpiryEntries } =
      await import("@/server/integrations/routing/taskless-expiry");
    const expiry = routingTasklessExpiryEntries.find(
      (e) => e.table === integrationInbox,
    )?.discoveryPredicate;
    if (!expiry) throw Error("missing expiry guard");
    expect(
      await f.db
        .select()
        .from(integrationInbox)
        .where(expiry(sql`now()`)),
    ).toHaveLength(0);
    expect((await settle(failed)).generation).toBe(initial.generation);
    await machine().drain();
    expect(await inputs()).toEqual([]);
    expect((await settle(empty)).inventoryStatus).toBe("empty");
    expect((await settle(failed)).generation).toBe(initial.generation + 1);
    await machine().drain();
    expect(await inputs()).toHaveLength(1);
  });

  it.each(["empty", "failure"])(
    "pinned CI closes the dev common baseline only on convergence (%s)",
    async (first) => {
      await pinnedFixture("gitlab", { pushOnly: true });
      await pinnedFixture("gitlab", { mr: 7, otherToken: true });
      const b = await pinnedFixture("gitlab", { mr: 8 });
      await writer.query(
        "update forge_ci_head_states set generation=3,last_outcome='failed',last_fingerprint='failed:dev',inventory_status='failed'",
      );
      b.replies.push(
        withPush(failedPipeline(12), pipeline(10)),
        withPush(failedPipeline(13), pipeline(11)),
      );
      expect(await b.run()).toMatchObject({ inventoryStatus: "unknown", lastOutcome: "failed" });
      expect(b.notices).toEqual([]);
      const push = await pinnedFixture("gitlab", { pushOnly: true });
      const sample = async (branch: "empty" | "pending" | number) => {
        await push.demand();
        for (const id of [12, 13]) {
          const mr = failedPipeline(id);
          const common = pipeline(typeof branch === "number" ? branch : 14);
          const result = withPush(mr, common);
          const items = result.items.map((i) =>
            i.id === common.mrPipelineId
              ? {
                  ...i,
                  status: branch === "pending" ? "in_progress" : "completed",
                  conclusion: branch === "pending" ? null : "failure",
                }
              : i,
          );
          push.replies.push(
            branch === "empty"
              ? mr
              : {
                  ...result,
                  items: items.map((i) => ({ ...i, pipelineId: i.id })),
                  commonPipelineIds: [common.mrPipelineId],
                  excludedTagPipelineIds: [],
                  failedJobs: [],
                },
          );
        }
        return push.run();
      };
      const firstRead = await sample(first === "empty" ? "empty" : 14);
      expect(firstRead.inventoryStatus).toBe(first === "empty" ? "empty" : "failed");
      // A new common failure changes both exact failed sets, but the first branch verdict stays silent.
      expect(push.notices.sort()).toEqual(first === "empty" ? [] : [7, 8]);
      expect(firstRead.prWitnesses.map((w) => w.prNumber).sort()).toEqual([7, 8]);
      const pending = await sample("pending");
      if (first === "empty")
        expect(pending).toMatchObject({ inventoryStatus: "empty", coveredDemandRevision: null });
      await sample(14);
      expect(push.notices.filter((n) => !n)).toHaveLength(first === "empty" ? 1 : 0);
      await sample(15);
      expect(push.notices.filter((n) => !n)).toHaveLength(first === "empty" ? 2 : 1);
      expect(push.mrReads).toEqual([7, 8, 7, 8, 7, 8, 7, 8]);
    },
  );

  it.each(["pending MR", "empty union"])(
    "pinned CI closes the dev common baseline on verified empty with %s",
    async (mode) => {
      await pinnedFixture("gitlab", { pushOnly: true });
      const f = await pinnedFixture("gitlab", { otherToken: true });
      await writer.query(
        "update forge_ci_head_states set generation=3,last_outcome='failed',last_fingerprint='failed:dev',inventory_status='failed',terminal_demand=true",
      );
      const mr = pipeline(12);
      f.replies.push(
        mode === "empty union"
          ? { ...empty, mrPipelineId: null }
          : {
              ...mr,
              items: mr.items.map((i) => ({ ...i, status: "in_progress", conclusion: null })),
              settlements: [],
            },
      );
      const partial = await f.run();
      expect(partial).toMatchObject({
        terminalDemand: true,
        inventoryStatus: "empty",
        lastOutcome: null,
        lastFingerprint: null,
      });
      expect(partial.dueAt).not.toBeNull();
      expect(f.notices).toEqual([]);
      await machine().restart();
      expect((await f.read()).terminalDemand).toBe(true);
      f.replies.push(withPush(mr, failedPipeline(14)));
      expect(await f.run()).toMatchObject({
        terminalDemand: false,
        inventoryStatus: "failed",
        dueAt: null,
      });
      expect(f.notices).toEqual([0]);
      expect(f.mrReads).toEqual([7, 7]);
    },
  );

  it("pinned CI closes common silence before a push joins an MR-only head", async () => {
    const a = await pinnedFixture("gitlab");
    await writer.query(
      "update forge_ci_head_states set generation=3,last_outcome='failed',last_fingerprint='failed:dev',inventory_status='failed'",
    );
    a.replies.push(failedPipeline(12));
    expect(await a.run()).toMatchObject({
      lastOutcome: null,
      lastFingerprint: null,
      inventoryStatus: "failed",
    });
    expect(a.notices).toEqual([]);
    a.replies.push(failedPipeline(12));
    await machine().restart();
    const b = await pinnedFixture("gitlab", { pushOnly: true, otherToken: true });
    b.replies.push(withPush(pipeline(13), failedPipeline(14)));
    await b.run();
    expect(b.notices.filter((n) => !n)).toEqual([0]);
  });

  it.each([true, false])(
    "pinned CI does not reopen receipt-free membership after all proofs move (divergent %s)",
    async (divergent) => {
      const a = await pinnedFixture("gitlab");
      const c = await pinnedFixture("gitlab", { mr: 8, otherToken: true });
      await writer.query(
        "update forge_ci_head_states set generation=3,last_outcome='failed',last_fingerprint='failed:dev',inventory_status='failed'",
      );
      const sample = pipeline(17);
      c.replies.push(
        { ...empty, mrPipelineId: null },
        {
          ...sample,
          mrPipelineId: divergent ? null : "17",
          items: sample.items.map((i) => ({ ...i, status: "in_progress", conclusion: null })),
          settlements: [],
        },
      );
      const first = await c.run();
      expect(first.lastOutcome).toBeNull();
      if (divergent) expect(first.coveredDemandRevision).toBeNull();
      expect((await c.pr())?.gitlabCiProof).toMatchObject({ status: "unknown" });
      expect(
        await writer.query(
          "select id from integration_inbox where connection_key='forge_machine:ci:v1'",
        ),
      ).toEqual([]);
      await writer.query(
        "update artifacts set ref_data=jsonb_set(ref_data #- '{gitlabCiProof}','{headSha}',to_jsonb($1::text)) where id in ($2,$3)",
        ["e".repeat(40), a.artifactId, c.artifactId],
      );
      const b = await pinnedFixture("gitlab", { mr: 9 });
      await machine().restart();
      b.replies.push(failedPipeline(19));
      await b.run();
      expect(b.notices).toEqual([9]);
    },
  );

  it("pinned CI displacement alone does not initialize dev membership on restart", async () => {
    const a = await pinnedFixture("gitlab");
    const b = await pinnedFixture("gitlab", { mr: 8, otherToken: true });
    await writer.query(
      "update forge_ci_head_states set generation=3,last_outcome='failed',last_fingerprint='failed:dev',inventory_status='failed'",
    );
    await writer.query(
      "update artifacts set ref_data=jsonb_set(ref_data,'{gitlabCiProof}',$1::jsonb) where id=$2",
      [JSON.stringify({ head: a.id, mr: 7, requestId: "501", status: "displaced" }), a.artifactId],
    );
    b.hooks.movedMr = 7;
    await machine().restart();
    b.replies.push(failedPipeline(18));
    await b.run();
    expect(b.notices).toEqual([]);
    b.replies.push(failedPipeline(19));
    await b.run();
    expect(b.notices).toEqual([8]);
  });

  it.each([7, 8])(
    "pinned CI counts participating identities, not grants, for the dev terminal union (readerless MR %i)",
    async (mr) => {
      const a = await pinnedFixture("gitlab");
      const b = await pinnedFixture("gitlab", { otherToken: true, mr });
      const { row } = await snapshot(b.baseline.integrationId);
      if (!row) throw Error("missing peer");
      await writer.query("update forge_ci_head_states set terminal_demand=true");
      await b.db
        .update(accountIntegrations)
        .set({
          config: { ...gitPatConfigSchema.parse(row.config), expiresAt: new Date(0).toISOString() },
        })
        .where(eq(accountIntegrations.id, row.id));
      b.replies.push(pipeline(14));
      const partial = await b.run();
      expect(partial.terminalDemand).toBe(mr !== 7);
      expect(b.mrReads).toEqual([7]);
      expect(b.notices).toEqual([7]);
      expect((await a.pr())?.gitlabCiProof).toMatchObject({
        status: "passed",
        revision: partial.demandRevision,
      });
      if (mr === 7) {
        expect(partial.dueAt).toBeNull();
        return;
      }
      expect(partial.dueAt).not.toBeNull();
      expect((await b.pr())?.gitlabCiProof).toBeUndefined();
      await b.db
        .update(accountIntegrations)
        .set({ config: row.config })
        .where(eq(accountIntegrations.id, row.id));
      b.replies.push(pipeline(14), pipeline(16));
      expect(await b.run()).toMatchObject({ terminalDemand: false, dueAt: null });
      expect(b.mrReads).toEqual([7, 7, 8]);
      expect(b.notices).toEqual([7, 8]);
    },
  );

  it("pinned CI preserves each original signed obligation when its project is deleted", async () => {
    const a = await pinnedFixture("gitlab");
    const b = await pinnedFixture("gitlab", { mr: 8, otherToken: true });
    await exactRefresh(a, "14", { terminalMrPipeline: true });
    await writer.query(
      "update integration_inbox set access_target=jsonb_set(access_target,'{frozen,target}',jsonb_build_object('projectId',$1::text)) where connection_key='forge_staged_fact:v1'",
      [a.projectId],
    );
    await exactRefresh(b, "16", { terminalMrPipeline: true, prNumber: 8, signedRequestId: "502" });
    await writer.query("update projects set canvas_deletion_started_at=now() where id=$1", [
      a.projectId,
    ]);
    const { drainMachine, machineSettled } =
      await import("@/server/integrations/forge/machine-deletion");
    await b.db.transaction(async (tx) => {
      await drainMachine(tx, accountId, [a.projectId]);
      expect(await machineSettled(tx, accountId, [a.projectId])).toBe(true);
    });
    b.replies.push(pipeline(16));
    const partial = await b.run();
    expect(partial.projectIds).toEqual([b.projectId]);
    expect(b.mrReads).toEqual([8]);
    expect(b.notices).toEqual([8]);
    expect(partial.dueAt).not.toBeNull();
    expect(await signedHints(b.db, partial)).toMatchObject([{ id: "14", mr: 7, requestId: "501" }]);
    const c = await pinnedFixture("gitlab");
    c.replies.push(pipeline(14), pipeline(16));
    const finished = await c.run();
    expect(c.mrReads).toEqual([7, 8]);
    expect(c.notices).toEqual([7]);
    expect(await signedHints(c.db, finished)).toEqual([]);
    expect(finished.dueAt).toBeNull();
  });

  it("pinned CI stops a signed missing commit through restart until new demand", async () => {
    const f = await pinnedFixture("gitlab", { pushOnly: true });
    await stagedHint(await f.read(), "14");
    f.replies.push({ status: "missing_commit" });
    expect(await f.run()).toMatchObject({ dueAt: null, inventoryStatus: null });
    await machine().drain();
    await machine().restart();
    await machine().drain();
    expect(f.sends).toEqual(["readCommitChecks"]);
    expect(await signedHints(f.db, await f.read())).toHaveLength(1);
    await f.demand();
    const sample = pipeline(14);
    f.replies.push({
      ...empty,
      commonPipelineIds: ["14"],
      excludedTagPipelineIds: [],
      items: sample.items.map((i) => ({ ...i, pipelineId: i.id })),
    });
    expect(await f.run()).toMatchObject({ dueAt: null, inventoryStatus: "passed" });
    expect(f.sends).toEqual(["readCommitChecks", "readCommitChecks"]);
    expect(await signedHints(f.db, await f.read())).toEqual([]);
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

  it.each(["unknown", "failed", "transient-first", "transient-last"])(
    "pinned CI settles a signed failure independently of a busy %s sibling",
    async (mode) => {
      const reversed = mode === "transient-first";
      const prNumber = reversed ? 8 : 7;
      const a = await pinnedFixture("gitlab", { mr: prNumber });
      const b = await pinnedFixture("gitlab", { mr: reversed ? 7 : 8, otherToken: true });
      await a.activate();
      const { attemptId } = await a.attempt();
      if (mode === "failed") await b.activate();
      await b.attempt();
      await machine().committed(b.taskId);
      await writer.query("update forge_ci_head_states set terminal_demand=true");
      await exactRefresh(a, "14", {
        terminalMrPipeline: true,
        prNumber,
        signedRequestId: a.data.providerId,
      });
      const reply =
        mode === "unknown"
          ? { status: "unknown" }
          : mode === "failed"
            ? failedPipeline(15)
            : {
                ok: false,
                error: { class: "transient", httpStatus: 502, message: "jobs unavailable" },
              };
      const pair = (other: object) =>
        reversed ? [other, failedPipeline(14)] : [failedPipeline(14), other];
      b.replies.push(...pair(reply));
      const { ci } = machine();
      const c = await b.claim();
      await ci.complete(c, await ci.run(c));
      const partial = await a.read();
      expect(partial.terminalDemand).toBe(mode !== "failed");
      if (mode !== "failed") expect(partial.dueAt).not.toBeNull();
      if (mode.startsWith("transient")) {
        expect(partial.retryAttempts).toBe(1);
        expect(partial.retryNotBefore).not.toBeNull();
        expect(b.mrReads).toEqual([7, 8]);
      }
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
      if (mode.startsWith("transient")) await restartBeforeRetry(partial.retryNotBefore);
      else await machine().restart();
      expect(await inputs()).toHaveLength(1);
      expect(await deliverMachineCi(a.db, delivery.id)).toBe(0);
      if (mode !== "failed") {
        expect((await a.read()).terminalDemand).toBe(true);
        if (mode.startsWith("transient"))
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
    },
  );

  it.each(["authority", "identity"])(
    "pinned CI does not settle a signed peer on %s loss",
    async (mode) => {
      const a = await pinnedFixture("gitlab");
      const b = await pinnedFixture("gitlab", { otherToken: true, mr: 8 });
      await exactRefresh(a, "14", { terminalMrPipeline: true });
      if (mode === "identity")
        await b.db
          .update(artifacts)
          .set({ refData: { ...b.data, providerId: "999" } })
          .where(eq(artifacts.id, b.artifactId));
      b.replies.push(failedPipeline(14), denied);
      const after = await b.run();
      expect(b.mrReads).toEqual(mode === "authority" ? [7, 8] : []);
      expect(b.notices).toEqual([]);
      expect(await signedHints(a.db, after)).toHaveLength(1);
      expect((await a.pr())?.gitlabCiProof).toBeUndefined();
    },
  );

  it.each([true, false])(
    "pinned CI stops immediately on GitLab rate limit and resumes after cooldown (first: %s)",
    async (first) => {
      const a = await pinnedFixture("gitlab", { mr: first ? 8 : 7 });
      await pinnedFixture("gitlab", { mr: first ? 7 : 8, otherToken: true });
      const f = await pinnedFixture("gitlab", { mr: 9 });
      await a.activate();
      const { attemptId } = await a.attempt();
      await writer.query("update forge_ci_head_states set terminal_demand=true");
      await exactRefresh(a, "14", {
        terminalMrPipeline: true,
        prNumber: first ? 8 : 7,
        signedRequestId: a.data.providerId,
      });
      if (!first) f.replies.push(failedPipeline(14));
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
      expect(f.mrReads).toEqual(first ? [7] : [7, 8]);
      expect(f.sends).not.toContain("readFailedJobDetails");
      expect(await signedHints(a.db, partial)).toHaveLength(first ? 1 : 0);
      if (first) expect((await a.pr())?.gitlabCiProof).toBeUndefined();
      else
        expect(await a.pr()).toMatchObject({
          gitlabCiScope: { status: "failure" },
          gitlabCiProof: { status: "failed" },
        });
      const reads = [...f.mrReads];
      const inputs = () =>
        writer.query(
          "select id from pending_agent_inputs where integration_delivery_id is not null and task_id=$1",
          [a.taskId],
        );
      await restartBeforeRetry(partial.retryNotBefore);
      expect(f.mrReads).toEqual(reads);
      expect((await f.read()).retryNotBefore).toEqual(partial.retryNotBefore);
      expect(await inputs()).toHaveLength(first ? 0 : 1);
      f.replies.push(
        ...(first ? [pipeline(15), failedPipeline(14)] : [failedPipeline(14), pipeline(15)]),
        pipeline(16),
      );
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
    },
  );

  it("pinned CI carries stopped dev Pipeline Hook demand across the pin handoff without safety polling", async () => {
    const f = await pinnedFixture("gitlab", { legacy: true, devHook: "stopped" });
    const before = await f.read();
    expect(before).toMatchObject({
      terminalDemand: true,
      settledDemand: true,
      inventoryStatus: null,
      generation: 0,
      outcomeDeliveryId: null,
      prWitnesses: [{ prNumber: 7, pipelineSha: "c".repeat(40) }],
    });
    const native = () =>
      writer.query("select id from integration_inbox where connection_key='forge_machine:ci:v1'");
    expect(await native()).toEqual([]);
    f.replies.push(pipeline(70, 501, "failure", "tests"));
    const c = await f.claim();
    const { ci } = machine();
    await ci.complete(c, await ci.run(c));
    const after = await f.read();
    expect(after).toMatchObject({
      id: before.id,
      terminalDemand: false,
      dueAt: null,
      inventoryStatus: "failed",
      generation: 1,
    });
    expect((await f.pr())?.gitlabCiProof).toMatchObject({
      status: "failed",
      pipelineId: "70",
      mr: 7,
    });
    const results = await native();
    expect(results).toHaveLength(1);
    await machine().restart();
    await machine().drain();
    expect(await f.read()).toMatchObject({ terminalDemand: false, dueAt: null, generation: 1 });
    expect(await ci.claim(f.id)).toBeNull();
    expect(await native()).toEqual(results);
    expect(f.mrReads).toEqual([7]);
  });

  it("pinned CI sends an unchanged failure to a same-MR Result submitted after first acceptance", async () => {
    const a = await pinnedFixture("gitlab");
    await a.activate();
    const first = await a.attempt();
    await writer.query(
      "update forge_ci_head_states set last_outcome='failed',last_fingerprint='failed:dev',generation=3,inventory_status='failed'",
    );
    const { ci } = machine();
    async function fail(f: Fixture) {
      f.replies.push(failedPipeline(12));
      const claim = await f.claim();
      await ci.complete(claim, await ci.run(claim));
    }
    await fail(a);
    const b = await pinnedFixture("gitlab", { otherToken: true });
    await b.activate();
    const later = await b.attempt();
    await fail(b);
    await machine().restart();
    const state = async (id: string) =>
      (await a.db.select().from(resultAttempts).where(eq(resultAttempts.id, id)))[0]?.state;
    expect(await state(first.attemptId)).toBe("submitted");
    expect(await state(later.attemptId)).toBe("changes_requested");
    expect(
      (await a.db.select().from(pendingAgentInputs))
        .filter((i) => i.integrationDeliveryId)
        .map((i) => i.taskId),
    ).toEqual([b.taskId]);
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

  it.each(["restart", "refresh", "reconnect"] as const)(
    "pinned CI %s recovers a missed retry on a settled scalar head",
    async (recover) => {
      const now = Date.now();
      const start = now - 25 * 60 * 60_000;
      const advance = await installRecoveryClock(start);
      try {
        const f = await pinnedFixture("gitlab", { legacy: true, devHook: "passed" });
        const before = await f.read();
        expect(before).toMatchObject({
          inventoryStatus: "passed",
          coveredDemandRevision: before.demandRevision,
          terminalDemand: false,
          settledDemand: false,
          dueAt: null,
          claimToken: null,
          pendingAttempts: [],
          pendingSince: new Date(start),
          prWitnesses: [{ prNumber: 7, pipelineSha: "c".repeat(40) }],
        });
        expect(before.pendingFingerprint).toMatch(/^[a-f0-9]{64}$/);
        expect(await f.pr()).toMatchObject({ ci_tests: "success" });
        expect((await f.pr())?.gitlabCiProof).toBeUndefined();
        await f.activate();
        await advance(now);
        const m = machine();
        for (const action of [recover, "refresh"] as const) {
          f.replies.push(pipeline(71, 503, "failure", "tests"));
          await m[action]();
          if (action !== "restart") await m.drain();
          expect(f.replies).toHaveLength(0);
          expect(await f.read()).toMatchObject({
            id: before.id,
            demandRevision: before.demandRevision,
            dueAt: null,
            pendingSince: null,
            pendingFingerprint: null,
          });
          expect(await f.pr()).toMatchObject({
            ci_tests: "failure",
            ciRun: { pipelineId: 71, jobs: { tests: { id: 503 } } },
            gitlabCiProof: { status: "failed", mr: 7 },
          });
          expect(
            (await f.db.select().from(pendingAgentInputs))
              .filter((i) => i.integrationDeliveryId)
              .map((i) => i.taskId),
          ).toEqual([f.taskId]);
        }
        expect(f.mrReads).toEqual([7, 7]);
      } finally {
        await reader.query("RESET search_path");
      }
    },
  );

  it.each([
    ["pending", false],
    ["pending", true],
    ["passed", false],
  ] as const)(
    "pinned CI inherits only unresolved scalar clocks on repeated inventory (%s, fresh demand: %s)",
    async (devHook, fresh) => {
      const now = Date.now();
      const start = now - 24 * 60 * 60_000;
      const advance = await installRecoveryClock(start);
      try {
        const f = await pinnedFixture("gitlab", { legacy: true, devHook });
        const before = await f.read();
        if (fresh) {
          expect(await f.demand()).toBe(true);
          expect(await f.read()).toMatchObject({
            pendingSince: before.pendingSince,
            pendingFingerprint: before.pendingFingerprint,
          });
        }
        if (devHook === "pending")
          await writer.query("update forge_ci_head_states set due_at=$1", [new Date(now)]);
        await advance(now);
        f.replies.push(devPending(503));
        await machine().restart();
        expect(f.mrReads).toEqual([7]);
        expect(await f.read()).toMatchObject({
          inventoryStatus: "pending",
          pendingSince: new Date(devHook === "pending" ? start : now),
          pendingFingerprint: "exact:" + before.pendingFingerprint,
          dueAt: devHook === "pending" ? null : new Date(now + 120_000),
        });
        await machine().refresh();
        await machine().drain();
        expect(f.mrReads).toEqual([7]);
      } finally {
        await reader.query("RESET search_path");
      }
    },
  );

  async function verifyRecoveredFailure(f: Fixture, m: ReturnType<typeof machine>) {
    f.replies.push(pipeline(71, 503, "failure", "tests"));
    await m.drain();
    expect(f.mrReads).toEqual([7, 7]);
    expect(await f.read()).toMatchObject({
      pendingFingerprint: null,
      pendingSince: null,
      dueAt: null,
    });
    expect(await f.pr()).toMatchObject({
      ci_tests: "failure",
      gitlabCiProof: { status: "failed" },
    });
    await consumeMachineInput(f);
    await m.restart();
    expect(
      (await f.db.select().from(integrationInbox))
        .filter((i) => i.connectionKey === "forge_machine:ci:v1")
        .map((i) => i.accessTarget.frozen),
    ).toMatchObject([{ recipients: [{ disposition: "served" }] }]);
    expect(
      (await f.db.select().from(pendingAgentInputs)).filter((i) => i.integrationDeliveryId),
    ).toHaveLength(0);
  }

  it.each(["artifact", "observation", "result"] as const)(
    "pinned CI fresh %s demand retires a settled scalar lagging clock before the first exact read",
    async (source) => {
      const first = Date.now() - 120_000;
      const start = first - 25 * 60 * 60_000;
      const advance = await installRecoveryClock(start);
      try {
        const f = await pinnedFixture("gitlab", { legacy: true, devHook: "lagging-pass" });
        const before = await f.read();
        expect(before).toMatchObject({
          inventoryStatus: "passed",
          coveredDemandRevision: before.demandRevision,
          dueAt: null,
          pendingSince: new Date(start),
          pendingFingerprint: "lagging",
        });
        expect(await f.pr()).toMatchObject({ ci_tests: "success", ciRun: { pipelineId: 71 } });
        await f.activate();
        const m = machine();
        await advance(first);
        if (source === "artifact") expect(await f.demand()).toBe(true);
        else if (source === "observation") await exactRefresh(f);
        else await f.attempt();
        const armed = await f.read();
        expect(armed.demandRevision).toBeGreaterThan(before.demandRevision);
        f.replies.push(pipeline(70));
        const c = await f.claim();
        await m.ci.complete(c, await m.ci.run(c));
        const poll = await f.read();
        expect(poll).toMatchObject({
          pendingFingerprint: "exact:lagging",
          pendingSince: new Date(first),
          dueAt: new Date(first + 120_000),
        });
        expect(armed).toMatchObject({ pendingFingerprint: null, pendingSince: null });
        await m.restart();
        expect(f.mrReads).toEqual([7]);
        expect((await f.read()).dueAt).toEqual(poll.dueAt);
        await advance(first + 120_000);
        await verifyRecoveredFailure(f, m);
      } finally {
        await reader.query("RESET search_path");
      }
    },
  );

  it.each([
    ["lagging-pass", "running"],
    ["lagging-pass", "failed"],
    ["lagging", "running"],
  ] as const)(
    "pinned CI carries queued scalar hook demand through restart (%s, %s)",
    async (devHook, status) => {
      const settled = devHook === "lagging-pass";
      const delay = status === "running" ? 30_000 : 0;
      const safety = status === "running" ? 120_000 : 30_000;
      const first = Date.now() - safety;
      const start = first - 25 * 60 * 60_000;
      const advance = await installRecoveryClock(start);
      try {
        const f = await pinnedFixture("gitlab", {
          legacy: true,
          devHook,
          queuedHook: {
            status,
            before: async () => {
              await advance(first - delay);
            },
          },
        });
        const queued = await f.read();
        expect(queued).toMatchObject({
          inventoryStatus: settled ? "passed" : "unknown",
          dueAt: new Date(first),
          pendingSince: new Date(start),
          pendingFingerprint: "lagging",
        });
        await f.activate();
        const m = machine();
        if (delay) {
          await advance(first - 1);
          await m.restart();
          expect(f.mrReads).toEqual([]);
          expect((await f.read()).dueAt).toEqual(queued.dueAt);
        }
        await advance(first);
        f.replies.push(pipeline(70));
        await m.restart();
        expect(f.mrReads).toEqual([7]);
        expect(await f.read()).toMatchObject({
          demandRevision: queued.demandRevision,
          pendingFingerprint: "exact:lagging",
          pendingSince: new Date(settled ? first : start),
          dueAt: settled ? new Date(first + safety) : null,
        });
        await m.restart();
        expect(f.mrReads).toEqual([7]);
        await advance(first + safety);
        if (!settled) {
          await m.refresh();
          await m.drain();
          expect(f.mrReads).toEqual([7]);
          return;
        }
        await verifyRecoveredFailure(f, m);
      } finally {
        await reader.query("RESET search_path");
      }
    },
  );

  it("pinned CI restart recovers settled scalar push-only inventory once", async () => {
    const f = await pinnedFixture("gitlab", { pushOnly: true });
    const before = await f.read();
    const now = Date.now();
    await installRecoveryClock(now);
    try {
      await writer.query(
        `update forge_ci_head_states set due_at=null,inventory_status='passed',covered_demand_revision=demand_revision,
        last_outcome='passed',generation=1,last_fingerprint=repeat('a',64), pending_fingerprint=repeat('b',64), pending_since=$1`,
        [new Date(now - 25 * 60 * 60_000)],
      );
      expect(await f.read()).toMatchObject({ prWitnesses: [], pendingAttempts: [] });
      await machine().restart();
      expect(f.sends).toEqual(["readCommitChecks"]);
      expect(await f.read()).toMatchObject({
        demandRevision: before.demandRevision,
        pendingSince: null,
        pendingFingerprint: null,
        dueAt: null,
      });
      await machine().restart();
      expect(f.sends).toEqual(["readCommitChecks"]);
    } finally {
      await reader.query("RESET search_path");
    }
  });

  it.each(["refresh", "reconnect"] as const)(
    "pinned CI %s catches a missed retry beyond a completed pending window",
    async (recover) => {
      const f = await pinnedFixture("gitlab");
      await f.activate();
      const m = machine();
      const inputs = async () =>
        (await f.db.select().from(pendingAgentInputs))
          .filter((r) => r.integrationDeliveryId)
          .map((r) => r.taskId);
      // End at the connected runtime's current time, inside its live lease.
      const now = Date.now();
      const start = now - 25 * 60 * 60_000;
      await writer.query("update forge_ci_head_states set due_at=$1", [new Date(start)]);
      const advance = await installRecoveryClock(start);
      try {
        const sample = pipeline(12);
        f.replies.push({
          ...sample,
          items: sample.items.map((i) => ({ ...i, conclusion: null, status: "in_progress" })),
          settlements: [],
        });
        await m.drain();
        const pending = await f.read();
        expect(pending.pendingSince).toEqual(new Date(start));
        if (!pending.dueAt) throw Error("missing safety poll");
        await advance(pending.dueAt.getTime() + 1);
        f.replies.push(sample);
        await m.drain();
        expect(await f.pr()).toMatchObject({ ci_build: "success" });
        expect(await f.read()).toMatchObject({
          inventoryStatus: "passed",
          pendingSince: null,
          pendingFingerprint: null,
          dueAt: null,
        });
        expect(await inputs()).toEqual([]);
        await advance(now);
        for (let i = 0; i < 2; i++) {
          f.replies.push(failedPipeline(13));
          await m[recover]();
          await m.drain();
          expect(await f.pr()).toMatchObject({ ci_build: "failure", ciRun: { pipelineId: 13 } });
          expect(await inputs()).toEqual([f.taskId]);
        }
        expect(f.mrReads).toEqual([7, 7, 7, 7]);
      } finally {
        await reader.query("RESET search_path");
      }
    },
  );

  it.each([false, true])(
    "pinned CI honors the safety stop for a stale sibling after partial settlement (terminal demand: %s)",
    async (terminal) => {
      const a = await pinnedFixture("gitlab");
      const b = await pinnedFixture("gitlab", { otherToken: true, mr: 8 });
      await retainPipeline(b, 19);
      if (terminal) await writer.query("update forge_ci_head_states set terminal_demand=true");
      const stale = async () => {
        b.replies.push(pipeline(14), pipeline(18));
        return b.run();
      };
      const partial = await stale();
      expect(partial.pendingFingerprint).toBe("exact:lagging");
      expect(partial.dueAt).not.toBeNull();
      expect(b.notices).toEqual([7]);
      await writer.query(
        "update forge_ci_head_states set pending_since=now()-interval '25 hours',due_at=now()",
      );
      const stopped = await stale();
      expect(stopped).toMatchObject({
        dueAt: null,
        terminalDemand: terminal,
        inventoryStatus: "passed",
        coveredDemandRevision: stopped.demandRevision,
      });
      expect((await a.pr())?.gitlabCiProof).toMatchObject({ status: "passed" });
      const held = await b.pr();
      expect(held?.ciRun).toMatchObject({ pipelineId: 19 });
      const m = machine();
      await m.drain();
      await m.restart();
      await m.refresh();
      await m.reconnect();
      await m.ci.rearm(b.id);
      await m.drain();
      expect(b.mrReads).toEqual([7, 8, 7, 8]);
      expect(b.sends.filter((op) => op === "getPullRequestTarget")).toHaveLength(4);
      const after = await b.pr();
      expect(after?.ciRun).toEqual(held?.ciRun);
      expect(after?.gitlabCiProof).toEqual(held?.gitlabCiProof);
      expect(await b.read()).toMatchObject({ dueAt: null, terminalDemand: terminal });
      expect(await b.demand()).toBe(true);
      expect(await b.read()).toMatchObject({
        pendingSince: stopped.pendingSince,
        pendingFingerprint: stopped.pendingFingerprint,
      });
      b.replies.push(pipeline(14), pipeline(19));
      expect(await b.run()).toMatchObject({ dueAt: null, terminalDemand: false });
      expect((await b.pr())?.gitlabCiProof).toMatchObject({ status: "passed" });
      expect(b.notices).toEqual([7, 8]);
      expect(b.mrReads).toEqual([7, 8, 7, 8, 7, 8]);
    },
  );

  it("pinned CI verifies a dev MR-only terminal bit independently of an exact signed hint", async () => {
    const f = await pinnedFixture("gitlab");
    const b = await pinnedFixture("gitlab", { otherToken: true, mr: 8 });
    await retainPipeline(b, 19);
    await writer.query(
      `update forge_ci_head_states set terminal_demand=true,pr_witnesses=pr_witnesses || '[{"prNumber":0},{"prNumber":9,"pipelineSha":null,"status":"failed"}]'::jsonb`,
    );
    await exactRefresh(f, "14", { terminalMrPipeline: true });
    b.replies.push(pipeline(14), pipeline(18));
    const partial = await b.run();
    expect(partial.terminalDemand).toBe(true);
    expect(await signedHints(b.db, partial)).toEqual([]);
    expect(b.notices).toEqual([7]);
    expect(partial.dueAt).not.toBeNull();
    b.replies.push(pipeline(14), pipeline(19));
    await writer.query("update forge_ci_head_states set due_at=now()");
    await machine().restart();
    expect(await b.read()).toMatchObject({ terminalDemand: false, dueAt: null });
    expect(await b.job.claim(b.id)).toBeNull();
    expect(b.notices).toEqual([7]);
    expect(
      await writer.query(
        "select access_target#>>'{frozen,mr}' mr from integration_inbox where connection_key='forge_machine:ci:v1' order by mr",
      ),
    ).toEqual([{ mr: "7" }, { mr: "8" }]);
    await b.demand();
    const [raw] = await writer.query("select pr_witnesses from forge_ci_head_states");
    expect(raw?.pr_witnesses).toEqual(
      [9, 7, 8].map((prNumber) => ({ prNumber, pipelineSha: null })),
    );
    b.replies.push(pipeline(14), pipeline(19));
    expect((await b.run()).dueAt).toBeNull();
    expect(b.notices).toEqual([7]);
    expect(b.mrReads).toEqual([7, 8, 7, 8, 7, 8]);
  });

  it("pinned CI preserves delayed dev membership through receipt-free empty without silencing arrivals", async () => {
    const a = await pinnedFixture("gitlab");
    const c = await pinnedFixture("gitlab", { otherToken: true, mr: 8 });
    await writer.query(
      "update forge_ci_head_states set generation=3,last_outcome='failed',last_fingerprint='failed:dev',inventory_status='failed',covered_demand_revision=demand_revision",
    );
    await retainPipeline(c, 18);
    c.replies.push({ ...empty, mrPipelineId: null }, pipeline(17));
    await c.run();
    expect(c.notices).toEqual([]);
    expect((await a.pr())?.gitlabCiProof).toMatchObject({ status: "empty" });
    expect((await c.pr())?.gitlabCiProof).toMatchObject({ status: "unknown" });
    const b = await pinnedFixture("gitlab", { mr: 9 });
    b.replies.push({ ...empty, mrPipelineId: null }, failedPipeline(18), failedPipeline(20));
    await b.run();
    expect({ notices: b.notices, reads: b.mrReads, pr: await b.pr() }).toMatchObject({
      notices: [9],
      reads: [7, 8, 9],
      pr: { gitlabCiProof: { status: "failed" } },
    });
    await c.demand();
    b.replies.push(failedPipeline(22), failedPipeline(23), failedPipeline(24));
    await b.run();
    expect(b.notices).toEqual([9, 7, 8, 9]);
  });

  it("pinned CI keeps new MR diagnostics while closing an ownerless divergent common baseline", async () => {
    const a = await pinnedFixture("gitlab");
    const b = await pinnedFixture("gitlab", { otherToken: true, mr: 8 });
    await writer.query(
      "update forge_ci_head_states set last_outcome='failed',last_fingerprint='failed:dev',generation=3,inventory_status='failed'",
    );
    b.replies.push(
      withPush(failedPipeline(12), pipeline(10)),
      withPush(failedPipeline(13), pipeline(11)),
    );
    expect((await b.run()).lastOutcome).toBe("failed");
    expect(b.notices).toEqual([]);
    await writer.query("delete from artifacts where id in ($1,$2)", [a.artifactId, b.artifactId]);
    const c = await pinnedFixture("gitlab", { mr: 9 });
    for (const pass of [1, 2]) {
      if (pass === 2) await c.demand();
      c.replies.push(pipeline(15, 15, "failure"));
      await c.run();
      expect(c.sends.filter((s) => s === "readFailedJobDetails")).toHaveLength(1);
    }
    expect(c.notices).toEqual([9]);
    expect(c.mrReads).toEqual([9, 9]);
  });

  it.each(["empty", "pass"])(
    "pinned CI ends a common failure through MR-only %s while the push owner is absent",
    async (mode) => {
      const push = await pinnedFixture("gitlab", { pushOnly: true });
      const a = await pinnedFixture("gitlab", { otherToken: true });
      const fail = () => withPush(pipeline(11), failedPipeline(12));
      a.replies.push(fail());
      await a.run();
      expect(a.notices.filter((n) => !n)).toEqual([0]);
      await push.push("e".repeat(40));
      await a.demand();
      a.replies.push(mode === "empty" ? pipeline(11) : withPush(pipeline(11), pipeline(13)));
      await a.run();
      expect(
        await writer.query(
          "select access_target#>>'{frozen,fingerprint}' fp from integration_inbox where connection_key='forge_machine:ci:v1' and access_target#>>'{frozen,mr}'='0'",
        ),
      ).toEqual([{ fp: null }]);
      const b = await pinnedFixture("gitlab", { pushOnly: true });
      b.replies.push(fail());
      await b.run();
      expect(b.notices.filter((n) => !n)).toEqual([0]);
      expect(b.mrReads).toEqual([7]);
    },
  );

  it.each(["sweep", "restart"] as const)(
    "pinned CI %s retires only obsolete proof on a settled pre-poll request",
    async (recover) => {
      await pinnedFixture("gitlab");
      const peer = await pinnedFixture("gitlab", { mr: 9, otherToken: true });
      const c = await pinnedFixture("gitlab", { mr: 8, otherToken: true });
      const { publication } = await c.attempt();
      for (const owner of [c, peer]) {
        const { row } = await snapshot(owner.baseline.integrationId);
        if (!row) throw Error("missing peer");
        await owner.db
          .update(accountIntegrations)
          .set({
            config: {
              ...gitPatConfigSchema.parse(row.config),
              expiresAt: new Date(0).toISOString(),
            },
          })
          .where(eq(accountIntegrations.id, row.id));
      }
      await writer.query(
        "update forge_ci_head_states set last_outcome='failed',last_fingerprint='failed:dev',generation=3,inventory_status='failed'",
      );
      c.replies.push(pipeline(11));
      await c.run();
      const request = () =>
        writer.query(
          `select i.id, i.payload, i.access_target#>'{frozen,gitlabCiProof}' proof,
          d.id delivery,d.status,d.decision,d.due_at,d.claim_token,d.settled_at
         from integration_inbox i join integration_inbox_deliveries d on d.inbox_id=i.id
         where i.task_id=$1 and i.connection_key='forge_machine:request:v1'`,
          [c.taskId],
        );
      const held = await request();
      const pr = await c.pr();
      const other = await peer.pr();
      expect(pr?.gitlabCiProof).toMatchObject({ status: "unknown", mr: 8 });
      expect(other?.gitlabCiProof).toMatchObject({ status: "unknown", mr: 9 });
      expect(held).toMatchObject([
        {
          payload: { designationId: publication.id, artifactId: c.artifactId },
          proof: { status: "unknown", mr: 8 },
          status: "settled",
          decision: "ignored",
          due_at: null,
          claim_token: null,
        },
      ]);
      await machine()[recover]();
      expect(await request()).toEqual(held);
      expect(await c.pr()).toEqual(pr);
      const close = async (taskId: string) => {
        await writer.query(
          "update task_states set phase='closed', outcome='abandoned',closure_cause='user',finished_at=now() where task_id=$1",
          [taskId],
        );
        await machine()[recover]();
      };
      await close(c.taskId);
      expect(await request()).toEqual([{ ...held[0], proof: null }]);
      const history = { ...pr };
      delete history.gitlabCiProof;
      expect(await c.pr()).toStrictEqual(history);
      expect(await peer.pr()).toEqual(other);
      await close(peer.taskId);
      expect(await peer.pr()).not.toHaveProperty("gitlabCiProof");
      expect(c.mrReads).toEqual([7]);
    },
  );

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

  it.each(
    ["first", "replacement", "peer", "superseded"].flatMap((mode) =>
      [false, true].map((reverse) => ({ mode, reverse })),
    ),
  )(
    "pinned CI catches up after publication on a held PR ($mode, reverse $reverse)",
    async ({ mode, reverse }) => {
      const mr = reverse ? 7 : 8;
      await pinnedFixture("gitlab", { mr: reverse ? 8 : 7 });
      const held = await pinnedFixture("gitlab", { mr, otherToken: true });
      const old = mode === "replacement" || mode === "peer" ? await held.attempt() : null;
      await writer.query(
        "update forge_ci_head_states set last_outcome='failed',last_fingerprint='failed:dev',generation=3,inventory_status='failed'",
      );
      const m = machine();
      await settleHeldPair(held, reverse, true);
      expect((await held.pr())?.gitlabCiProof).toMatchObject({ status: "unknown" });
      const f = mode === "peer" ? await pinnedFixture("gitlab", { mr }) : held;
      await f.activate();
      const later = await f.publishing(f === held ? old?.attemptId : undefined);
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
        links: mode === "peer" ? [{ taskId: held.taskId, attemptId: old?.attemptId }] : [],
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
      if (mode === "peer" && old) expect(await state(old.attemptId)).toBe("submitted");
      const delivered = await receipts();
      expect(delivered).toMatchObject([baseline, { links: [link] }]);
      await f.demand();
      await settleHeldPair(f, reverse);
      await m.restart();
      expect(await receipts()).toEqual(delivered);
      expect(await inputs()).toEqual([f.taskId]);
    },
  );

  it.each(
    ["first", "replacement", "original"].flatMap((mode) =>
      [false, true].map((reverse) => ({ mode, reverse })),
    ),
  )(
    "pinned CI binds silence to the held submission on the same PR ($mode, reverse $reverse)",
    async ({ mode, reverse }) => {
      const mr = reverse ? 7 : 8;
      await pinnedFixture("gitlab", { mr: reverse ? 8 : 7 });
      const c = await pinnedFixture("gitlab", { mr, otherToken: true });
      await c.activate();
      const old = mode === "first" ? null : await c.attempt();
      await writer.query(
        "update forge_ci_head_states set last_outcome='failed',last_fingerprint='failed:dev',generation=3,inventory_status='failed'",
      );
      await settleHeldPair(c, reverse, true);
      expect((await c.pr())?.gitlabCiProof).toMatchObject({ status: "unknown" });
      const current = mode === "original" && old ? old : await c.attempt(old?.attemptId);
      await machine().restart();
      await settleHeldPair(c, reverse);
      await machine().restart();
      await machine().drain();
      const inputs = (await c.db.select().from(pendingAgentInputs)).filter(
        (i) => i.integrationDeliveryId,
      );
      expect(inputs.map((i) => i.taskId)).toEqual(mode === "original" ? [] : [c.taskId]);
      expect(
        await writer.query("select state from result_attempts where id=$1", [current.attemptId]),
      ).toEqual([{ state: mode === "original" ? "submitted" : "changes_requested" }]);
      expect(
        await writer.query(
          "select payload#>'{settlement,attempts}' links from integration_inbox where connection_key='forge_machine:ci:v1' and access_target#>>'{frozen,mr}'=$1",
          [String(mr)],
        ),
      ).toEqual([{ links: [{ taskId: c.taskId, attemptId: current.attemptId }] }]);
    },
  );

  it.each([false, true])(
    "pinned CI routes the new Result while the same MR's original Result silently settles (reverse %s)",
    async (reverse) => {
      const mr = reverse ? 7 : 8;
      const a = await pinnedFixture("gitlab", { mr: reverse ? 8 : 7 });
      const c = await pinnedFixture("gitlab", { mr, otherToken: true });
      await c.activate();
      const old = await c.attempt();
      const { row } = await snapshot(c.baseline.integrationId);
      if (!row) throw Error("missing peer");
      await c.db
        .update(accountIntegrations)
        .set({
          config: { ...gitPatConfigSchema.parse(row.config), expiresAt: new Date(0).toISOString() },
        })
        .where(eq(accountIntegrations.id, row.id));
      await writer.query(
        "update forge_ci_head_states set last_outcome='failed',last_fingerprint='failed:dev',generation=3,inventory_status='failed'",
      );
      c.replies.push(pipeline(11));
      await c.run();
      expect((await c.pr())?.gitlabCiProof).toMatchObject({ status: "unknown" });
      const b = await pinnedFixture("gitlab", { mr });
      await b.activate();
      const later = await b.attempt();
      const { ci } = machine();
      const sample = async () => {
        const pair = [pipeline(11), failedPipeline(13)];
        b.replies.push(...(reverse ? pair.reverse() : pair));
        const claim = await b.claim();
        await ci.complete(claim, await ci.run(claim));
      };
      await sample();
      await machine().restart();
      await c.db
        .update(accountIntegrations)
        .set({ config: row.config })
        .where(eq(accountIntegrations.id, row.id));
      await old.request();
      await sample();
      await machine().restart();
      const state = async (id: string) =>
        (await a.db.select().from(resultAttempts).where(eq(resultAttempts.id, id)))[0]?.state;
      expect(await state(old.attemptId)).toBe("submitted");
      expect(await state(later.attemptId)).toBe("changes_requested");
      expect(
        (await b.db.select().from(pendingAgentInputs))
          .filter((i) => i.integrationDeliveryId)
          .map((i) => i.taskId),
      ).toEqual([b.taskId]);
      const receipts = await writer.query<{ links: { taskId: string; attemptId: string }[] }>(
        "select payload#>'{settlement,attempts}' links from integration_inbox where connection_key='forge_machine:ci:v1' and access_target#>>'{frozen,mr}'=$1",
        [String(mr)],
      );
      expect(receipts).toHaveLength(1);
      expect(receipts[0]?.links).toHaveLength(2);
      expect(receipts[0]?.links).toEqual(
        expect.arrayContaining([
          { taskId: c.taskId, attemptId: old.attemptId },
          { taskId: b.taskId, attemptId: later.attemptId },
        ]),
      );
      expect(b.mrReads).toEqual([7, 8, 7, 8]);
    },
  );

  it("pinned CI reads logs only for a newly notifyable exact failure despite a readerless sibling", async () => {
    const f = await pinnedFixture("gitlab");
    const b = await pinnedFixture("gitlab", { otherToken: true, mr: 8 });
    const { row } = await snapshot(b.baseline.integrationId);
    await b.db
      .update(accountIntegrations)
      .set({
        config: { ...gitPatConfigSchema.parse(row?.config), expiresAt: new Date(0).toISOString() },
      })
      .where(eq(accountIntegrations.id, b.baseline.integrationId));
    await writer.query(
      "update forge_ci_head_states set generation=1,last_outcome='passed',last_fingerprint='pass'",
    );
    for (const id of [14, 14, 15]) {
      await f.demand();
      b.replies.push(pipeline(id, id, "failure"));
      expect((await b.run()).lastOutcome).toBe("passed");
      expect(b.sends.filter((s) => s === "readFailedJobDetails")).toHaveLength(id === 14 ? 1 : 2);
    }
    expect(b.notices).toEqual([7, 7]);
    expect(b.mrReads).toEqual([7, 7, 7]);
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

  it("pinned CI retires the superseded MR job set on the same SHA and replays the pass", async () => {
    const first = await pinnedFixture("gitlab");
    const a = await first.attempt();
    const other = await pinnedFixture("gitlab", { otherToken: true, mr: 8 });
    const b = await other.attempt();
    const peer = pipeline(14, 14, "success", "legacy-test");
    const where = eq(artifacts.id, first.artifactId);
    await first.db
      .update(artifacts)
      .set({ refData: { ...first.data, ci_external: "success" } })
      .where(where);
    other.replies.push(pipeline(12, 99, "failure", "legacy-test"), peer);
    expect(await other.run()).toMatchObject({ generation: 1, inventoryStatus: "failed" });
    expect(await first.pr()).toMatchObject({
      ciRun: { pipelineId: 12 },
      ci_legacy_test: "failure",
      ci_legacy_test_err: "legacy-test",
    });
    expect(await a.ready()).toBe(false);
    expect(await b.ready()).toBe(true);
    const sibling = await other.pr();
    expect(sibling).toMatchObject({ ciRun: { pipelineId: 14 }, ci_legacy_test: "success" });
    await first.db.update(artifacts).set({ ciReconcileHead: sha }).where(where);
    for (const replay of [false, true]) {
      await a.request();
      other.replies.push(pipeline(13), peer);
      expect(await other.run()).toMatchObject({
        generation: 2,
        inventoryStatus: "passed",
        pendingAttempts: [],
      });
      const [artifact] = await first.db.select().from(artifacts).where(where);
      expect(artifact?.ciReconcileHead).toBeNull();
      expect(artifact?.refData).toMatchObject({
        ciRun: { pipelineId: 13, jobs: { build: { status: "success" } } },
        ci_build: "success",
        ci_external: "success",
      });
      expect(artifact?.refData).not.toHaveProperty("ci_legacy_test");
      expect(artifact?.refData).not.toHaveProperty("ci_legacy_test_err");
      expect(await other.pr()).toEqual({
        ...sibling,
        gitlabCiProof: {
          head: other.id,
          mr: 8,
          requestId: "502",
          revision: (await other.read()).demandRevision,
          status: "passed",
          clockId: "14",
          pipelineId: "14",
        },
      });
      expect(await a.ready()).toBe(true);
      expect(await b.ready()).toBe(true);
      const receipts = await first.db.select().from(integrationInbox);
      expect(receipts, replay ? "replay" : "transition").toHaveLength(3);
      expect(receipts.map((r) => r.payload)).toContainEqual(
        expect.objectContaining({
          outcome: "failed",
          settlement: {
            generation: 1,
            headStateId: first.id,
            attempts: [{ taskId: first.taskId, attemptId: a.attemptId }],
          },
        }),
      );
      expect(receipts.map((r) => r.payload)).toContainEqual(
        expect.objectContaining({
          outcome: "passed",
          settlement: {
            generation: 1,
            headStateId: first.id,
            attempts: [{ taskId: other.taskId, attemptId: b.attemptId }],
          },
        }),
      );
      expect(receipts.map((r) => r.payload)).toContainEqual(
        expect.objectContaining({
          outcome: "passed",
          settlement: {
            generation: 2,
            headStateId: first.id,
            attempts: expect.arrayContaining([
              { taskId: first.taskId, attemptId: a.attemptId },
            ]) as { taskId: string; attemptId: string }[],
          },
        }),
      );
    }
  });

  it("pinned CI holds missing MR proof and absent claimed pipeline without accepting push progress", async () => {
    const f = await pinnedFixture("gitlab");
    const a = await f.attempt();
    const push = pipeline(13);
    const { items, settlements } = push;
    f.replies.push(
      { ...empty, items, settlements },
      { ...push, mrPipelineId: "11" },
      { ...push, mrPipelineId: null },
    );
    for (const count of [1, 2]) {
      expect(await f.run()).toMatchObject({
        generation: 0,
        inventoryStatus: "unknown",
        coveredDemandRevision: null,
        prWitnesses: [{ prNumber: 7, pipelineSha: null }],
      });
      expect(f.mrReads).toHaveLength(count);
      expect(await a.ready()).toBe(false);
    }
    expect(await f.run()).toMatchObject({ generation: 1, inventoryStatus: "passed" });
    expect(await f.pr()).not.toHaveProperty("ciRun");
    expect(await a.ready()).toBe(true);
  });

  it("pinned CI keeps MR reconciliation armed for backward job evidence and accepts a fresh replay or retry", async () => {
    const f = await pinnedFixture("gitlab");
    const a = await f.attempt();
    const where = eq(artifacts.id, f.artifactId);
    const arm = () => f.db.update(artifacts).set({ ciReconcileHead: sha }).where(where);
    const active = (id: number, status: "queued" | "running") => ({
      status: "ok",
      mrPipelineId: "12",
      items: [
        {
          kind: "pipeline",
          id: "12",
          attempt: null,
          name: "build",
          status: status === "queued" ? "queued" : "in_progress",
          conclusion: null,
        },
      ],
      settlements: [
        {
          kind: "running",
          running: ["build"],
          progress: { pipelineId: 12, jobs: [{ key: "build", name: "build", id, status }] },
        },
      ],
      failedJobs: [],
    });
    const check = async (id: number, status: string, marker: string | null) => {
      const [artifact] = await f.db.select().from(artifacts).where(where);
      expect(artifact).toMatchObject({
        ciReconcileHead: marker,
        refData: { ciRun: { pipelineId: 12, jobs: { build: { id, status } } } },
      });
    };
    await f.db
      .update(artifacts)
      .set({
        ciReconcileHead: sha,
        refData: {
          ...f.data,
          ci_build: "running",
          ciRun: { pipelineId: 12, jobs: { build: { id: 99, name: "build", status: "running" } } },
        },
      })
      .where(where);
    f.replies.push(active(99, "queued"), active(99, "running"), pipeline(12, 99));
    expect(await f.run()).toMatchObject({
      inventoryStatus: "unknown",
      coveredDemandRevision: null,
    });
    await check(99, "running", sha);
    expect(await f.run()).toMatchObject({ inventoryStatus: "pending" });
    await check(99, "running", null);
    await arm();
    expect(await f.run()).toMatchObject({ inventoryStatus: "passed" });
    await check(99, "success", null);
    expect(await a.ready()).toBe(true);

    await arm();
    await a.request();
    f.replies.push(
      active(99, "running"),
      active(100, "queued"),
      pipeline(12, 99),
      active(100, "running"),
    );
    expect(await f.run()).toMatchObject({
      inventoryStatus: "unknown",
      coveredDemandRevision: null,
    });
    await check(99, "success", sha);
    expect(await a.ready()).toBe(false);
    expect(await f.run()).toMatchObject({ inventoryStatus: "pending" });
    await check(100, "queued", null);
    await arm();
    expect(await f.run()).toMatchObject({
      inventoryStatus: "unknown",
      coveredDemandRevision: null,
    });
    await check(100, "queued", sha);
    expect(await f.run()).toMatchObject({ inventoryStatus: "pending" });
    await check(100, "running", null);
    expect(await f.db.select().from(integrationInbox)).toHaveLength(1);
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

  it("pinned CI restores missing MR coverage after another project settles the SHA", async () => {
    const first = await pinnedFixture("gitlab");
    const a = await first.attempt();
    const other = await pinnedFixture("gitlab", { otherToken: true, mr: 8 });
    const b = await other.attempt();
    const { row } = await snapshot(first.baseline.integrationId);
    await first.db
      .update(accountIntegrations)
      .set({
        config: { ...gitPatConfigSchema.parse(row?.config), expiresAt: new Date(0).toISOString() },
      })
      .where(eq(accountIntegrations.id, first.baseline.integrationId));
    const pass = await other.run();
    expect(pass.inventoryStatus).toBe("passed");
    expect(other.mrReads).toEqual([8]);
    expect(pass.pendingAttempts.map((p) => p.attemptId)).toEqual([a.attemptId]);
    expect(await b.ready()).toBe(true);
    await replaceGitPat(first.db, {
      ...first.baseline,
      token: await sign("fresh-gitlab-pat", GITLAB_ORIGIN),
    });
    expect(await a.ready()).toBe(false);
    other.hooks.failedMr = 7;
    await first.job.rearm(first.id);
    expect(await first.run()).toMatchObject({
      inventoryStatus: "failed",
      pendingAttempts: [],
      demandRevision: pass.demandRevision,
    });
    expect(other.mrReads).toEqual([8, 7, 8]);
    expect(await a.ready()).toBe(false);
    other.hooks.failedMr = undefined;
    other.replies.push(pipeline(11), pipeline(9));
    await a.request();
    expect(await other.run()).toMatchObject({ inventoryStatus: "passed" });
    expect(await a.ready()).toBe(true);
  });

  it("pinned CI sends MR prerequisites only to a compatible peer and recovers after capability loss", async () => {
    const f = await pinnedFixture("gitlab");
    const peer = f.compatible;
    if (!peer) throw Error("missing peer");
    f.hooks.before = async () => {
      await connectTestRuntime(f.db, peer, {
        session: registerStubRuntimeSocket(peer, ["gitlab-ci-empty-proof-v1"]),
      });
      await f.db
        .update(runtimes)
        .set({ capabilities: ["gitlab-ci-empty-proof-v1"] })
        .where(eq(runtimes.id, peer));
    };
    const waiting = await f.run();
    expect(waiting.coveredDemandRevision).toBeNull();
    expect(f.sends).toEqual([]);
    f.hooks.before = undefined;
    const next = await f.connect();
    await f.job.rearm(f.id);
    expect(await f.run()).toMatchObject({
      inventoryStatus: "passed",
      demandRevision: waiting.demandRevision,
    });
    expect(f.sends).toEqual(["getPullRequestTarget", "readCommitChecks"]);
    expect(f.peers).toEqual([next, next]);
  });

  it("pinned CI skips logs behind a known pipeline watermark and recovers on fresh inventory", async () => {
    const f = await pinnedFixture("gitlab");
    await f.db
      .update(artifacts)
      .set({ refData: { ...f.data, ciRun: { pipelineId: 12, jobs: {} } } })
      .where(eq(artifacts.id, f.artifactId));
    f.replies.push(
      withPush(pipeline(11, 11, "failure"), pipeline(13)),
      pipeline(12, 12, "failure"),
    );
    expect(await f.run()).toMatchObject({
      generation: 0,
      inventoryStatus: "unknown",
      dueAt: expect.any(Date) as Date,
    });
    expect(f.sends).toEqual(["getPullRequestTarget", "readCommitChecks"]);
    expect(await f.db.select().from(fileBlobs)).toHaveLength(0);
    expect(await f.run()).toMatchObject({ generation: 1, inventoryStatus: "failed" });
    expect(f.sends).toContain("readFailedJobDetails");
  });

  it("pinned CI retires an obsolete MR block only for push-only work on the same credential", async () => {
    const f = await pinnedFixture("gitlab");
    await f.push(sha);
    f.hooks.denyMr = true;
    expect(await f.run()).toMatchObject({ retryLastError: "external_cause_blocked", dueAt: null });
    expect(await f.job.claim(f.id, clock)).toBeNull();
    await f.db
      .update(artifacts)
      .set({ refData: { ...f.data, headSha: later } })
      .where(eq(artifacts.id, f.artifactId));
    await f.job.rearm(f.id);
    expect(await f.run()).toMatchObject({ inventoryStatus: "passed", dueAt: null });
    expect(f.sends).toEqual(["getPullRequestTarget", "readCommitChecks"]);
    expect(
      (await f.db.select().from(externalFailureCauses)).some(
        (c) => c.workKind === "forge_ci_read:getPullRequestTarget" && c.blockedAt !== null,
      ),
    ).toBe(true);
  });

  it.each(["github", "gitlab"] as const)(
    "pinned CI %s repolls B until the exact request is mergeable",
    async (provider) => {
      const f = await pinnedFixture(provider);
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
    },
  );
  it.each(["github", "gitlab"] as const)(
    "pinned CI machine %s continuously discovers inaccessible push and refreshes settled heads",
    async (provider) => {
      const f = await pinnedFixture(provider, { pushOnly: true });
      await f.db.delete(heads).where(eq(heads.id, f.id));
      const { row } = await snapshot(f.baseline.integrationId);
      if (!row) throw Error("missing reader");
      const access = (live: boolean) =>
        f.db
          .update(accountIntegrations)
          .set({
            config: live
              ? row.config
              : { ...gitPatConfigSchema.parse(row.config), expiresAt: new Date(0).toISOString() },
          })
          .where(eq(accountIntegrations.id, row.id));
      const boot = machine();
      await access(false);
      await boot.restart();
      expect(await f.db.select().from(heads)).toHaveLength(0);
      await access(true);
      await boot.refresh();
      await writer.query("update forge_ci_head_states set due_at='2001-01-01'");
      f.replies.push(inventory("failure"), inventory());
      await boot.drain();
      const observed = await f.read();
      expect(
        observed,
        JSON.stringify({
          sends: f.sends,
          error: observed.retryLastError,
          due: observed.dueAt,
          park: observed.runtimeUnplaceableSince,
        }),
      ).toMatchObject({ inventoryStatus: "failed" });
      await boot.refresh();
      await boot.drain();
      expect(await f.read()).toMatchObject({ inventoryStatus: "passed" });
      await access(false);
      const sends = f.sends.length;
      await boot.accessChanged();
      await boot.drain();
      expect(f.sends).toHaveLength(sends);
    },
  );
  it.each(["github", "gitlab"] as const)(
    "pinned CI %s requires fresh provider base evidence and retires closed polls",
    async (provider) => {
      const f = await pinnedFixture(provider);
      const peers = await f.db
        .update(runtimes)
        .set({ status: "idle" })
        .where(eq(runtimes.accountId, accountId))
        .returning({ id: runtimes.id });
      const wake = async () => {
        for (const peer of peers) {
          const query = machine().demand(peer.id, new Date("2002-01-01"), "exact");
          if ((await f.db.execute(sql`select ${query} as demand`)).rows[0]?.demand) return true;
        }
        return false;
      };
      const demand = () =>
        writer.query(
          "update integration_inbox_deliveries set due_at='2001-01-01' where status='pending' and task_id=$1",
          [f.taskId],
        );
      const rows = () =>
        f.db
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.taskId, f.taskId));
      await machine().committed(f.taskId);
      await demand();
      expect(await wake()).toBe(true);
      await f.db.update(tasks).set({ baseBranch: "release" }).where(eq(tasks.id, f.taskId));
      expect(await wake()).toBe(false);
      await machine().restart();
      expect(await rows()).toMatchObject([{ status: "settled", dueAt: null, claimToken: null }]);
      expect(f.sends).not.toContain("getPullRequest");
      await f.db
        .update(artifacts)
        .set({ refData: { ...f.data, providerTargetBranch: "release" } })
        .where(eq(artifacts.id, f.artifactId));
      await machine().committed(f.taskId);
      expect(await rows()).toHaveLength(2);
      await demand();
      expect(await wake()).toBe(true);
      await f.db
        .update(taskStates)
        .set({
          phase: "closed",
          outcome: "abandoned",
          closureCause: "user",
          finishedAt: new Date(),
        })
        .where(eq(taskStates.taskId, f.taskId));
      expect(await wake()).toBe(false);
      await machine().restart();
      expect(await rows()).toMatchObject([
        { status: "settled", dueAt: null },
        { status: "settled", dueAt: null },
      ]);
      expect(f.sends).not.toContain("getPullRequest");
    },
  );

  it.each(["github", "gitlab"] as const)(
    "pinned CI %s retires only the designated adoption without a reader",
    async (provider) => {
      const f = await pinnedFixture(provider);
      const [artifact] = await f.db.select().from(artifacts).where(eq(artifacts.id, f.artifactId));
      if (!artifact?.prUrl) throw Error("missing artifact");
      const prUrl = artifact.prUrl.replace(/7$/, "8");
      const { providerTargetBranch: baseBranch, ...legacy } = f.data;
      await f.db
        .update(artifacts)
        .set({ prNumber: 8, prUrl, refData: { ...legacy, providerId: "502" } })
        .where(eq(artifacts.id, f.sibling));
      const repoUrl = provider === "github" ? REPO : GITLAB_REPO;
      const at = new Date().toISOString();
      await f.db.insert(forgeSelfOperations).values({
        accountId,
        taskId: f.taskId,
        provider,
        host: new URL(repoUrl).host,
        repoId: "41",
        target: legacy.headBranch,
        kind: "pr_adopt",
        ownerKey: "push:" + randomUUID(),
        prEvidence: {
          projectId: f.projectId,
          cycle: 1,
          repoUrl,
          headBranch: legacy.headBranch,
          baseBranch,
          completedAt: at,
          deadlineAt: at,
          request: {
            id: "502",
            number: 8,
            url: prUrl,
            sourceRepositoryId: "41",
            targetRepositoryId: "41",
          },
        },
      });
      await machine().committed(f.taskId);
      const polls = () =>
        writer.query<{
          id: string;
          status: string;
          number: string;
          designation: string | null;
          claim_token: string | null;
        }>(
          "select d.id,d.status,i.payload->>'number' as number,i.payload->>'designationId' as designation,d.claim_token from integration_inbox_deliveries d join integration_inbox i on i.id=d.inbox_id where i.task_id=$1 and i.connection_key='forge_machine:request:v1' order by number, designation nulls first",
          [f.taskId],
        );
      const [old, peer] = await polls();
      if (!old || !peer) throw Error("missing adopted polls");
      const { publication } = await f.attempt();
      await writer.query(
        "update integration_inbox_deliveries set claim_token=$1,claim_until=now()+interval '1 day',due_at=null where id=$2",
        [randomUUID(), old.id],
      );
      const { row } = await snapshot(f.baseline.integrationId);
      if (!row) throw Error("missing grant");
      await f.db
        .update(accountIntegrations)
        .set({
          config: { ...gitPatConfigSchema.parse(row.config), expiresAt: new Date(0).toISOString() },
        })
        .where(eq(accountIntegrations.id, row.id));
      await machine().restart();
      expect(await polls()).toMatchObject([
        { id: old.id, status: "settled", claim_token: null },
        { id: peer.id, status: "pending" },
      ]);
      expect(f.sends).not.toContain("getPullRequest");
      await f.db
        .update(accountIntegrations)
        .set({ config: row.config })
        .where(eq(accountIntegrations.id, row.id));
      await machine().committed(f.taskId);
      expect(await polls()).toMatchObject([
        { id: old.id, status: "settled" },
        { designation: publication.id, status: "pending" },
        { id: peer.id, status: "pending" },
      ]);
    },
  );

  it.each(["github", "gitlab"] as const)(
    "pinned CI %s retires a verified provider retarget until readoption",
    async (provider) => {
      const f = await pinnedFixture(provider);
      const polls = () =>
        f.db
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.taskId, f.taskId));
      await machine().committed(f.taskId);
      const [original] = await polls();
      if (!original) throw Error("missing poll");
      for (const count of [1, 2]) {
        f.hooks.target = "release";
        await machine().drain();
        expect(await f.pr()).toMatchObject({ headSha: sha, providerTargetBranch: "release" });
        await machine().restart();
        expect(await polls()).toMatchObject([{ id: original.id, status: "settled", dueAt: null }]);
        expect(f.sends.filter((x) => x === "getPullRequest")).toHaveLength(count);
        if (count === 1) {
          // Same-head adoption changes only the confirmed provider target.
          await f.db
            .update(artifacts)
            .set({ refData: { ...(await f.pr()), providerTargetBranch: "main" } })
            .where(eq(artifacts.id, f.artifactId));
          await machine().committed(f.taskId);
          expect(await polls()).toMatchObject([{ id: original.id, status: "pending" }]);
        }
      }
    },
  );
  it("held tag read uses only a repository-bound runtime and the pinned repository ID", async () => {
    const f = await pinnedFixture("github", { pushOnly: true });
    const old = await f.connect([]);
    const exact = await f.connect(["repository-bound-reads-v1"]);
    const ref = { accountId, projectId: f.projectId, remoteId: f.remoteId };
    const provider = await createRemoteProvider(
      f.db,
      ref,
      (await requireRemoteSelection(f.db, ref)).anchor,
      { branchIndependent: true },
    );
    expect(await provider.resolveTagCommit({ tag: "build/v1" })).toEqual({ sha, annotated: true });
    expect(f.peers).toContain(exact);
    expect(f.peers).not.toContain(old);
    expect(f.sends).toEqual(["resolveTagCommit"]);
  });

  it("pinned CI machine wakes an idle compatible peer for request work while CI is blocked", async () => {
    const f = await pinnedFixture("gitlab");
    await f.attempt();
    f.hooks.denyMr = true;
    expect(await f.run()).toMatchObject({ retryLastError: "external_cause_blocked", dueAt: null });
    const runtime = f.compatible;
    if (!runtime) throw Error("missing peer");
    const wake = async (id: string, mode: "exact" | "candidate" = "exact") =>
      (await f.db.execute(sql`select ${machine().demand(id, clock, mode)} as demand`)).rows[0]
        ?.demand;
    const other = await createTestRuntime(f.db, { accountId });
    await f.db.update(runtimes).set({ status: "idle" }).where(eq(runtimes.accountId, accountId));
    expect(await wake(runtime)).toBe(false);
    await machine().committed(f.taskId);
    expect(await wake(runtime, "candidate")).toBe(true);
    expect(await wake(runtime)).toBe(true);
    expect(await wake(other.runtimeId)).toBe(false);
    await f.db.update(runtimes).set({ status: "connected" }).where(eq(runtimes.id, runtime));
    f.hooks.denyMr = false;
    f.hooks.merged = true;
    await machine().drain();
    expect(
      await writer.query("select id from provider_event_receipts where task_id=$1", [f.taskId]),
    ).toHaveLength(1);
  });
  it("pinned CI machine retires a replaced revision before same-episode catch-up", async () => {
    const f = await pinnedFixture();
    const loop = await f.activate();
    const [box] = await f.db
      .insert(taskInputMailbox)
      .values({
        taskId: f.taskId,
        deliveryId: randomUUID(),
        payload: "older",
        sender: { userId: actorUserId },
      })
      .returning();
    if (!box) throw Error("missing backlog");
    const fail = async () => {
      const claim = await f.claim();
      const { ci } = machine();
      f.replies.push(inventory("failure"));
      await ci.complete(claim, await ci.run(claim));
    };
    await fail();
    await machine().drain();
    await f.revise(loop.id);
    await f.attempt();
    await fail();
    await f.db
      .update(taskInputMailbox)
      .set({ drainedAt: new Date() })
      .where(eq(taskInputMailbox.id, box.id));
    await machine().drain();
    await machine().drain();
    const inputs = (await f.db.select().from(pendingAgentInputs)).filter(
      (r) => r.integrationDeliveryId,
    );
    expect(inputs).toMatchObject([{ payload: "Changed message" }]);
    expect(await f.db.select().from(resultAttempts)).toMatchObject([
      { state: "changes_requested" },
    ]);
    expect((await f.db.select().from(integrationInbox)).map((i) => i.accessTarget.frozen)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          recipients: [expect.objectContaining({ disposition: "stale" })],
        }),
      ]),
    );
  });
  it("pinned CI machine retires a superseded push before delivering the next failure", async () => {
    const f = await pinnedFixture("github", { pushOnly: true });
    await f.activate();
    const { ci } = machine();
    const original = await f.claim();
    f.replies.push(inventory("failure", "old"));
    await ci.complete(original, await ci.run(original));
    await f.push(later);
    f.hooks.readSha = later;
    expect(
      await f.db.transaction((tx) => demandPinnedCi(tx, { taskId: f.taskId, sha: later })),
    ).toBe(true);
    const [head] = await f.db.select().from(heads).where(eq(heads.headSha, later));
    if (!head) throw Error("missing second push");
    const next = await ci.claim(head.id, clock);
    if (!next) throw Error("missing second claim");
    f.replies.push(inventory("failure", "new"));
    await ci.complete(next, await ci.run(next));
    await machine().drain();
    const inputs = (await f.db.select().from(pendingAgentInputs)).filter(
      (r) => r.integrationDeliveryId,
    );
    expect(inputs).toHaveLength(1);
    expect(inputs[0]?.payload).toContain("new");
    await consumeMachineInput(f);
    const rows = await f.db.select().from(integrationInbox).orderBy(integrationInbox.createdAt);
    expect(rows.map((r) => r.accessTarget.frozen)).toMatchObject([
      { recipients: [{ disposition: "stale" }] },
      { recipients: [{ disposition: "served" }] },
    ]);
  });
  it("pinned CI machine rejects an ended episode before serving the identical failure", async () => {
    const f = await pinnedFixture();
    await f.activate();
    const a = await f.attempt();
    const { ci } = machine();
    for (const outcome of ["failure", "success", "failure"] as const) {
      await a.request();
      const c = await f.claim();
      f.replies.push(inventory(outcome));
      await ci.complete(c, await ci.run(c));
    }
    await machine().drain();
    await consumeMachineInput(f);
    const rows = await f.db.select().from(integrationInbox).orderBy(integrationInbox.createdAt);
    expect(rows.map((r) => r.accessTarget.frozen)).toMatchObject([
      { recipients: [{ disposition: "stale" }] },
      { recipients: [] },
      { recipients: [{ disposition: "served" }] },
    ]);
    expect(
      (await f.db.select().from(pendingAgentInputs)).filter((r) => r.integrationDeliveryId),
    ).toHaveLength(0);
  });
  it("pinned CI machine separates green and failed MR receipts on one SHA", async () => {
    const a = await pinnedFixture("gitlab");
    await a.activate();
    const green = await a.attempt();
    const b = await pinnedFixture("gitlab", { otherToken: true, mr: 8 });
    await b.activate();
    const red = await b.attempt();
    const { ci } = machine();
    const c = await b.claim();
    b.replies.push(
      withPush(pipeline(12, 12, "success", "sibling"), pipeline(5)),
      withPush(pipeline(13, 13, "failure", "red-test"), pipeline(5)),
    );
    await ci.complete(c, await ci.run(c));
    expect(await green.ready()).toBe(true);
    expect(await red.ready()).toBe(false);
    const rows = await b.db.select().from(integrationInbox).orderBy(integrationInbox.occurrenceId);
    expect(rows.map((r) => r.accessTarget.frozen)).toMatchObject([
      { mr: 7, recipients: [] },
      { mr: 8, recipients: [{ taskId: b.taskId }] },
    ]);
    await machine().drain();
    const inputs = (await b.db.select().from(pendingAgentInputs)).filter(
      (r) => r.integrationDeliveryId,
    );
    expect(inputs).toMatchObject([{ taskId: b.taskId }]);
    expect(inputs[0]?.payload).toMatch(/<<<external-data[\s\S]*red-test[\s\S]*external-data>>>/);
    expect(inputs[0]?.payload).not.toContain("sibling");
  });
  it("pinned CI machine follows an owned PR advance without moving the submitted snapshot", async () => {
    const f = await pinnedFixture();
    const a = await f.attempt();
    const next = later;
    f.hooks.advance = next;
    await machine().committed(f.taskId);
    const requests = () =>
      writer.query(
        `select d.id, d.status, i.payload->>'sha' sha from integration_inbox i
      join integration_inbox_deliveries d on d.inbox_id=i.id
      where i.connection_key='forge_machine:request:v1' and i.task_id=$1`,
        [f.taskId],
      );
    const original = await requests();
    expect(original).toMatchObject([{ status: "pending", sha }]);
    // A sequence witnesses the attempted demand even when the transaction aborts.
    await writer.query(`create sequence demand_attempt;
      create function reject_demand() returns trigger language plpgsql as $$
      begin perform nextval('demand_attempt'); raise exception 'reject CI demand'; end $$;
      create trigger reject_demand before insert on forge_ci_head_states
      for each row when (new.head_sha='${next}') execute function reject_demand()`);
    const job = createForgeMachineJobs(reader.db, machine()).jobs.find(
      (j) => j.name === "forge-pinned-delivery",
    );
    if (!job) throw Error("missing delivery job");
    const [item] = await job.claim(reader.db, { limit: 1 });
    if (!item) throw Error("missing request");
    expect(await executeMachine(job, item)).toHaveProperty("retryable");
    expect(await writer.query("select is_called from demand_attempt")).toEqual([
      { is_called: true },
    ]);
    expect(await f.pr()).toMatchObject({ headSha: sha });
    expect(await requests()).toEqual(original);
    expect((await f.db.select().from(heads)).map((r) => r.headSha)).not.toContain(next);
    await writer.query(
      "drop trigger reject_demand on forge_ci_head_states;drop function reject_demand();drop sequence demand_attempt",
    );
    await writer.query(
      "update integration_inbox_deliveries set due_at=to_timestamp(1) where id=$1",
      [item.id],
    );
    expect(await machineTick("delivery")).toHaveLength(1);
    expect(await f.pr()).toMatchObject({ headSha: next });
    expect(await f.pr(f.sibling)).toMatchObject({ headSha: sha });
    expect(await f.db.select().from(resultAttemptPublications)).toMatchObject([
      { attemptId: a.attemptId, submittedHeadSha: sha },
    ]);
    expect((await f.db.select().from(heads)).map((r) => r.headSha)).toContain(next);
    f.hooks.advance = sha;
    f.hooks.readSha = later;
    await machine().drain();
    expect(await f.pr()).toMatchObject({ headSha: sha });
    f.hooks.readSha = sha;
    f.hooks.merged = true;
    await machine().drain();
    expect(
      await writer.query(
        "select event_payload->>'terminalHeadSha' as sha from provider_event_receipts where task_id=$1",
        [f.taskId],
      ),
    ).toEqual([{ sha }]);
  });

  it("pinned CI machine repolls after an ignored close, same-head reopen and merge", async () => {
    const f = await pinnedFixture();
    const { attemptId } = await f.attempt();
    const { providerEventReceipts } = await import("@/server/db/schema");
    const id = randomUUID();
    await f.db.insert(taskEffects).values({
      id,
      taskId: f.taskId,
      originCycle: 1,
      effectKind: "result_document_apply",
      target: attemptId,
    });
    f.hooks.closed = true;
    await machine().committed(f.taskId);
    await machine().drain();
    expect(await f.db.select().from(providerEventReceipts)).toMatchObject([
      { eventKind: "pull_request_closed", resolution: "ignored" },
    ]);
    const polls = await f.db.select().from(integrationInboxDeliveries);
    expect(polls).toMatchObject([{ status: "pending" }]);
    expect(polls[0]?.dueAt).toBeInstanceOf(Date);
    await f.db.update(taskEffects).set({ state: "succeeded" }).where(eq(taskEffects.id, id));
    const repoll = async () => {
      await writer.query(
        "update integration_inbox_deliveries set due_at='2001-01-01' where status='pending'",
      );
      await machine().drain();
    };
    f.hooks.closed = false;
    f.hooks.mergeable = true;
    await repoll();
    expect(await f.db.select().from(integrationInbox)).toMatchObject([
      { accessTarget: { frozen: { status: "mergeable" } } },
    ]);
    f.hooks.merged = true;
    await repoll();
    expect(
      await f.db
        .select()
        .from(providerEventReceipts)
        .where(eq(providerEventReceipts.eventKind, "pull_request_merged")),
    ).toMatchObject([{ taskId: f.taskId, eventPayload: { terminalHeadSha: sha } }]);
    expect(
      await f.db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.effectKind, "provider_merge_reconcile")),
    ).toMatchObject([{ state: "succeeded" }]);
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

  it.each(["uninstalled", "suspended", "sync_failed"] as const)(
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
          stubFakeGithubAppEnv(vi.stubEnv);
          const github = createFakeGithubApp();
          expect(
            await syncInstallation(db, {
              installationId: 99,
              trigger: "lifecycle",
              github: github.deps,
            }),
          ).toMatchObject({ kind: "uninstalled" });
        } else if (state === "suspended") {
          await writer.query(
            "update account_integrations set config=jsonb_set(config,'{suspendedAt}',to_jsonb(now())) where id='99'",
          );
        } else
          await writer.query(
            "update account_integrations set health_error='sync_failed' where id='99'",
          );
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
        expect(await dispatchMachineInput(f, item)).toBeUndefined();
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
      else await machine().drain();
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
  it.each(["refresh", "reconnect", "remove"] as const)(
    "native CI App grant after %s",
    async (change) => {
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
        if (change === "remove")
          await writer.query("delete from account_integrations where id='99'");
        else {
          const { bumpCredentialEpoch } = await import("@/server/external-failure");
          await f.db.transaction((tx) => bumpCredentialEpoch(tx, accountId, "app:99"));
        }
        expect(await dispatchMachineInput(f, item)).toBeUndefined();
      }
      expect(await f.db.select().from(integrationInboxDeliveries)).toMatchObject([
        { status: "settled", decision: change === "refresh" ? "followup" : "ignored" },
      ]);
    },
  );
  it.each(["before claim", "before socket", "after send"] as const)(
    "native CI replacement %s cannot adopt a queued grant",
    async (timing) => {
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
      if (timing === "after send") {
        const attempt = await sendMachineInput(f, item);
        await replace();
        await machine().drain();
        expect(await read()).toMatchObject([{ status: "pending" }]);
        const { settleTransportReceipt } = await import("@/server/engine/input-transport");
        await f.db.transaction((tx) =>
          settleTransportReceipt(tx, { ...attempt, verdict: "started" }),
        );
      } else {
        if (timing === "before claim") await replace();
        const gate = vi.fn(async () => {
          expect(
            (
              await f.db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, item.id))
            )[0]?.dispatchGuard,
          ).toMatchObject({ attempt: { phase: "pre_frame" } });
          if (timing === "before socket") await replace();
        });
        expect(
          await dispatchMachineInput(f, item, gate, timing === "before socket"),
        ).toBeUndefined();
        expect(gate).toHaveBeenCalledTimes(timing === "before socket" ? 1 : 0);
      }
      expect(replace).toHaveBeenCalledOnce();
      expect(await read()).toMatchObject([
        { status: "settled", decision: timing === "after send" ? "followup" : "ignored" },
      ]);
      expect((await f.db.select().from(integrationInbox))[0]?.accessTarget.frozen).toMatchObject({
        recipients: [{ disposition: timing === "after send" ? "served" : "stale" }],
      });
    },
  );
  it.each([false, true])(
    "native shared CI clears resident sending only on committed final verdict (replace before drain: %s)",
    async (replace) => {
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
      if (replace)
        await replaceGitPat(a.db, { ...a.baseline, token: await sign("fresh-pat", ORIGIN) });
      await machine().drain();
      const inputs = (await a.db.select().from(pendingAgentInputs)).filter(
        (i) => i.integrationDeliveryId,
      );
      expect(inputs).toHaveLength(replace ? 1 : 2);
      const { settleTransportReceipt } = await import("@/server/engine/input-transport");
      const attempts = [];
      for (const f of replace ? [b] : [b, a]) {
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
    },
  );
  it.each([
    ["closed", "drain", "started"],
    ["closed", "restart", "started"],
    ["deleting", "drain", "started"],
    ["deleting", "restart", "started"],
    ["closed", "drain", "dropped"],
  ] as const)(
    "shared CI verdict bypasses a %s first recipient during %s (%s)",
    async (state, path, verdict) => {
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
      if (state === "closed")
        await writer.query(
          "update task_states set phase='closed', outcome='abandoned', closure_cause='user', finished_at=now() where task_id=$1",
          [a.taskId],
        );
      else
        await writer.query(
          "update projects set canvas_deletion_started_at=clock_timestamp() where id=$1",
          [a.projectId],
        );
      await holder.query("begin");
      try {
        await holder.query("select id from tasks where id=$1 for update", [a.taskId]);
        // Restart refreshes inventory before draining the committed verdict.
        if (path === "restart") second.replies.push(inventory("failure"));
        await m[path]();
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
      if (state === "deleting") {
        const { drainMachine } = await import("@/server/integrations/forge/machine-deletion");
        await b.db.transaction((tx) => drainMachine(tx, accountId, [a.projectId]));
      }
      await m.drain();
      second.replies.push(inventory("failure"));
      await m.restart();
      expect(await inputs()).toEqual([]);
      expect(await delivery()).toMatchObject([
        { status: "settled", decision: verdict === "started" ? "followup" : "ignored" },
      ]);
    },
  );

  it.each(["unsent", "started", "dropped", "served-first"] as const)(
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
      const { createRemoteAutomation } = await import("@/server/git/remote-automation");
      const remove = () =>
        createRemoteAutomation(a.db)
          .deletion.procedures.project.createCaller(callerContext(a.db, actorUserId))
          .deleteForAccount({ accountId, id: a.projectId });
      const uncertain = mode === "started" || mode === "dropped";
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
        decision: mode === "dropped" ? "ignored" : "followup",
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
  it.each(["github", "gitlab"] as const)("repository deletion native CI %s", async (provider) => {
    const f = await pinnedFixture(provider);
    await f.activate();
    const { ci } = machine();
    const job = await f.claim();
    if (provider === "github") f.replies.push(inventory("failure", "diagnostic"));
    else f.hooks.failedMr = 7;
    await ci.complete(job, await ci.run(job));
    await machine().drain();
    const [item] = (await f.db.select().from(pendingAgentInputs)).filter(
      (i) => i.integrationDeliveryId,
    );
    if (!item) throw Error("missing machine input");
    const [original] = await f.db
      .select()
      .from(integrationInbox)
      .where(eq(integrationInbox.connectionKey, "forge_machine:ci:v1"));
    if (!original || (original.provider !== "github" && original.provider !== "gitlab"))
      throw Error("missing frozen CI");
    const providerKey = original.provider;
    const { createRemoteAutomation } = await import("@/server/git/remote-automation");
    await noWorkspace(f.taskId);
    const remove = createRemoteAutomation(f.db).deletion.procedures.project.createCaller(
      callerContext(f.db, actorUserId),
    );
    expect(await remove.deleteForAccount({ accountId, id: f.projectId })).toEqual({
      status: "deleted",
    });
    await machine().restart();
    const { runTasklessExpiry } = await import("@/server/scheduler/taskless-expiry");
    await runTasklessExpiry(f.db, {
      tables: ["integration_inbox"],
      now: new Date(Date.now() + 7 * 86400000),
    });
    const { insertMachineWork } = await import("@/server/integrations/forge/machine-inbox");
    const replay = await f.db.transaction((tx) =>
      insertMachineWork(tx, {
        accountId,
        provider: providerKey,
        connectionKey: original.connectionKey,
        occurrenceId: original.occurrenceId,
        payload: original.payload,
        evidence: {},
      }),
    );
    expect(replay.created).toBe(false);
    const [receipt] = await writer.query(
      "select payload,access_target,decision from integration_inbox i join integration_inbox_deliveries d on i.id=d.inbox_id where d.id=$1",
      [item.integrationDeliveryId],
    );
    expect(receipt).toMatchObject({
      payload: {},
      decision: "ignored",
      access_target: { frozen: { recipients: [] } },
    });
    expect(JSON.stringify(receipt)).not.toContain(f.taskId);
    expect(
      await writer.query("select id from pending_agent_inputs where integration_delivery_id=$1", [
        item.integrationDeliveryId,
      ]),
    ).toEqual([]);
  });
  it("pinned CI machine rearms an owned request merged at an advanced head", async () => {
    const f = await pinnedFixture();
    await f.attempt();
    f.hooks.advance = later;
    f.hooks.merged = true;
    await machine().committed(f.taskId);
    await machine().drain();
    expect(await f.pr()).toMatchObject({ headSha: later });
    f.hooks.readSha = later;
    await machine().drain();
    expect(
      await writer.query(
        "select event_payload->>'terminalHeadSha' as sha from provider_event_receipts where task_id=$1",
        [f.taskId],
      ),
    ).toEqual([{ sha: later }]);
    expect(await f.db.select().from(resultAttemptPublications)).toMatchObject([
      { submittedHeadSha: sha },
    ]);
    expect(
      await writer.query("select id from result_reviews where decision='provider_merge'"),
    ).toEqual([]);
  });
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

  it("hosted pinned CI retries an observed failure alongside another project's coverage read", async () => {
    const f = await pinnedFixture("github", { pushOnly: true });
    f.replies.push({
      ok: false,
      error: { class: "transient", httpStatus: 503, message: "unavailable" },
    });
    await f.run();
    const causes = () => f.db.select().from(externalFailureCauses);
    expect(await causes()).toMatchObject([{ failureCount: 1, disposition: "transient" }]);
    await writer.query(
      "update forge_ci_head_states set retry_not_before=to_timestamp(1),due_at=to_timestamp(1) where id=$1",
      [f.id],
    );
    const sibling = randomUUID();
    await f.db.insert(projects).values({ id: sibling, slug: sibling, accountId });
    await f.db
      .insert(accountIntegrationProjects)
      .values({ accountId, projectId: sibling, accountIntegrationId: f.baseline.integrationId });
    const { lockProjectCoverage } = await import("@/server/git/remote-connection");
    const held = await env.session("sibling reader");
    await held.db.transaction(async (tx) => {
      await lockProjectCoverage(tx, accountId, [sibling]);
      const claim = await f.claim();
      const response = await f.job.run(claim);
      expect(response.externalSuccesses?.some((s) => s.observedFailure)).toBe(true);
      await f.job.complete(claim, response);
      expect(await causes()).toMatchObject([{ failureCount: 0 }]);
    });
  });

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

  it("hosted pinned poll refuses a merged response after revocation", async () => {
    const f = await pinnedFixture();
    await f.attempt();
    const poll = await armFixtureRequest(f);
    const { pollRequest } = await import("@/server/integrations/forge/request-work");
    f.hooks.merged = true;
    let revoked = false;
    f.hooks.after = async () => {
      f.hooks.after = undefined;
      await setGitPatAccess(writer.db, {
        ...f.baseline,
        access: { mode: "selected_projects", projectIds: [] },
      });
      revoked = true;
    };
    await pollRequest(reader.db, poll);
    expect(revoked).toBe(true);
    const { providerEventReceipts } = await import("@/server/db/schema");
    expect(await f.db.$count(providerEventReceipts)).toBe(0);
    expect(
      await f.db.$count(taskEffects, eq(taskEffects.effectKind, "provider_merge_reconcile")),
    ).toBe(0);
  });

  it.each(["github", "gitlab"] as const)(
    "pinned CI machine %s binds a terminal poll to one receipt and effect",
    async (provider) => {
      const f = await pinnedFixture(provider);
      await f.attempt();
      f.hooks.merged = true;
      await machine().committed(f.taskId);
      await underSiblingGrant(f, () =>
        machine()
          .drain()
          .then(() => undefined),
      );
      await machine().committed(f.taskId);
      await machine().drain();
      const { providerEventReceipts } = await import("@/server/db/schema");
      const rows = await f.db.select().from(providerEventReceipts);
      expect(rows).toMatchObject([
        { projectId: f.projectId, provider, eventKind: "pull_request_merged" },
      ]);
      expect(
        await f.db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.effectKind, "provider_merge_reconcile")),
      ).toMatchObject([
        {
          taskId: f.taskId,
          state: "succeeded",
          payload: {
            receiptId: rows[0]?.id,
            pinnedArchive: { poll: { artifactId: f.artifactId } },
          },
        },
      ]);
    },
  );
  it.each([true, false])(
    "pinned CI machine drains original and catch-up (catch-up first: %s)",
    async (reverse) => {
      const a = await pinnedFixture();
      await a.activate();
      const original = await a.attempt();
      const b = await pinnedFixture("github", { otherToken: true });
      await b.activate();
      await b.attempt();
      const { row } = await snapshot(a.baseline.integrationId);
      if (!row) throw Error("missing access");
      const access = (ok: boolean) =>
        b.db
          .update(accountIntegrations)
          .set({
            config: ok
              ? row.config
              : { ...gitPatConfigSchema.parse(row.config), expiresAt: new Date(0).toISOString() },
          })
          .where(eq(accountIntegrations.id, row.id));
      const { ci } = machine();
      const settle = async () => {
        b.replies.push(inventory("failure"));
        const claim = await b.claim();
        await ci.complete(claim, await ci.run(claim));
      };
      await access(false);
      await settle();
      await access(true);
      await original.request();
      await settle();
      const rows = await b.db
        .select()
        .from(integrationInbox)
        .orderBy(integrationInbox.occurrenceId);
      expect(rows.map((r) => r.accessTarget.frozen)).toMatchObject([
        { recipients: [{ taskId: b.taskId }] },
        { recipients: [{ taskId: a.taskId }] },
      ]);
      if (reverse)
        await b.db
          .update(integrationInbox)
          .set({ createdAt: new Date(0) })
          .where(eq(integrationInbox.id, rows[1]?.id ?? ""));
      if (!reverse) await access(false);
      await machine().drain();
      const inputs = async () =>
        (await b.db.select().from(pendingAgentInputs)).filter((r) => r.integrationDeliveryId);
      if (!reverse) {
        expect(await inputs()).toMatchObject([{ taskId: b.taskId }]);
        const { sql } = await import("drizzle-orm");
        await writer.query("update forge_ci_head_states set created_at='2001-01-01'");
        expect(
          await b.db.transaction((tx) =>
            machine().expireHead(
              tx,
              { keys: [b.id], created: "2001-01-01" },
              {
                now: sql`clock_timestamp()`,
                lock: () => Promise.resolve(true),
                delete: () => Promise.resolve(true),
              },
            ),
          ),
        ).toBe(false);
        await access(true);
      }
      await machine().drain();
      await machine().drain();
      for (const input of await inputs()) expect(input.payload).toContain("build");
      expect((await inputs()).map((i) => i.taskId).sort()).toEqual([a.taskId, b.taskId].sort());
      expect(await b.db.select().from(resultAttempts)).toMatchObject([
        { state: "changes_requested" },
        { state: "changes_requested" },
      ]);
    },
  );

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
      const { row } = await snapshot(b.baseline.integrationId);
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
      const api = createForgeMachineJobs(b.db, machine());
      const cost = await machinePlans(writer, () =>
        b.db.transaction(async (tx) => {
          await tx
            .update(accountIntegrations)
            .set({ config: row.config })
            .where(eq(accountIntegrations.id, row.id));
          await api.accessChanged(tx, { ...blocked, projectId: b.projectId, remoteId: b.remoteId });
        }),
      );
      expect(cost.blocked).toBeLessThan(200);
      expect((await b.read()).dueAt).not.toBeNull();
      expect(await machineTick("ci")).toHaveLength(1);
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

  it.each(["live", "replaced", "expired"] as const)(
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
          refireExecutionInvalidationFence: () => Promise.resolve(),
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
      const pending = executeMachine(job, item);
      let before: Awaited<ReturnType<typeof f.read>>;
      try {
        await awaitGateBeforeSettle(retry, pending, "unfinished CI release");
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
            lease === "expired"
              ? "update forge_ci_head_states set claim_until=to_timestamp(1) where id=$1"
              : "update forge_ci_head_states set claim_token='successor' where id=$1",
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
      expect(f.sends).toEqual([]);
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
    expect(await executeMachine(job, item)).toEqual({ next: null });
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

  it.each(["due", "expired", "rearmed", "contended rearm"])(
    "bounded Forge request reoffers the exact %s poll",
    async (mode) => {
      const f = await pinnedFixture("gitlab");
      const id = await armFixtureRequest(f);
      const expired = mode !== "due";
      const rearmed = mode === "rearmed" || mode === "contended rearm";
      const lane = expired ? "deliveryLease" : "delivery";
      await readyPoll(id, expired);
      const before = await pollState(id);
      const send = await signedPipeline(f);
      await surroundPoll(id, expired);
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
        if (rearmed) {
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
          if (mode === "rearmed") {
            armed.release();
            await handoff;
            urgent = (await pollState(id)).due;
            expect(urgent).toBeTruthy();
          }
        }
        await holder.query("update runtimes set status='disconnected'");
        using pause = vi.spyOn(contentionRetryClock, "sleep").mockImplementation(() => {
          retry.arrive();
          return retry.released;
        });
        dispatch.release();
        if (mode === "contended rearm") {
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
      if (rearmed) {
        expect(await pollState(id)).toMatchObject({ token: null, lease: null, due: urgent });
        await surroundPoll(id, false);
      } else expect(await pollState(id)).toEqual(before);
      await f.connect();
      const { discover } = await import("@/server/integrations/forge/machine-discovery");
      const windows = await reader.db.execute(discover(rearmed ? "delivery" : lane));
      expect(windows.rows).toHaveLength(64);
      expect(windows.rows.some((row) => row.id === id)).toBe(false);
      const target = rearmed ? api.job("delivery") : job;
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
    },
  );

  it.each([false, true])(
    "bounded Forge request sent failure preserves signed demand: %s",
    async (rearm) => {
      const f = await pinnedFixture("gitlab");
      const id = await armFixtureRequest(f);
      const send = await signedPipeline(f);
      f.hooks.mergeable = true;
      expect(await machineTick("delivery")).toMatchObject([{ id }]);
      expect((await pollState(id)).verdict).toBe("mergeable");
      await readyPoll(id);
      f.sends.length = 0;
      f.hooks.requestError = "transient";
      let urgent: string | null = null;
      if (rearm)
        f.hooks.after = async () => {
          expect((await send(15)).status).toBe(200);
          const { recoverMachineFacts } =
            await import("@/server/integrations/forge/staged-repository-facts");
          await recoverMachineFacts(f.db);
          urgent = (await pollState(id)).due;
        };
      const job = requestJobs().job("delivery");
      const [item] = await job.claim(reader.db, { limit: 1 });
      if (!item) throw Error("missing poll");
      expect(await executeMachine(job, item)).toHaveProperty("retryable");
      expect(f.sends).toEqual(["getPullRequest"]);
      const state = await pollState(id);
      expect(state).toMatchObject({
        token: null,
        lease: null,
        verdict: "checking",
        future: !rearm,
      });
      if (rearm) {
        expect(urgent).toBeTruthy();
        expect(state.due).toBe(urgent);
      }
    },
  );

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

  it.each(["discovery", "claim", "dispatch", "expired dispatch"])(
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
      const expired = boundary === "expired dispatch";
      const lane = expired ? "deliveryLease" : "delivery";
      await readyPoll(id, expired);
      const before = await pollState(id);
      expect(before.verdict).toBe("mergeable");
      const { row } = await snapshot(f.baseline.integrationId);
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
        if (boundary === "claim") await expire();
        else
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

  it("bounded Forge rechecks stale request type and clocks before claim or offline retirement", async () => {
    const f = await pinnedFixture();
    const id = await armFixtureRequest(f);
    const select = async () => {
      const job = requestJobs().job("delivery");
      const [item] = await job.claim(reader.db, { limit: 1 });
      if (!item) throw Error("missing poll");
      return () => executeMachine(job, item);
    };
    const wrongMode = await select(),
      moved = await select(),
      obsolete = await select();
    await writer.query(
      `update integration_inbox set access_target=jsonb_set(access_target,'{frozen,mode}','"other"')`,
    );
    expect(await wrongMode()).toEqual({ next: null });
    expect(f.sends).toEqual([]);
    await writer.query(
      `update integration_inbox set access_target=jsonb_set(access_target,'{frozen,mode}','"pinned_machine"')`,
    );
    await readyPoll(id, true);
    expect(await moved()).toEqual({ next: null });
    expect(f.sends).toEqual(["getPullRequest"]);
    await writer.query("update tasks set base_branch='other' where id=$1", [f.taskId]);
    await writer.query("update runtimes set status='disconnected'");
    expect(await obsolete()).toEqual({ next: null });
    expect(await pollState(id)).toMatchObject({ status: "pending", future: true });
    await readyPoll(id, true);
    expect(await machineTick("deliveryLease")).toMatchObject([{ id }]);
    expect(await pollState(id)).toMatchObject({ status: "settled", token: null, lease: null });
  });

  it("bounded Forge request reader hold admits a sibling and still retires obsolete ownership offline", async () => {
    const a = await pinnedFixture("gitlab");
    const id = await armFixtureRequest(a);
    await readyPoll(id);
    const b = await pinnedFixture("gitlab", { otherToken: true });
    const sibling = await armFixtureRequest(b);
    await writer.query("delete from account_integration_projects where account_integration_id=$1", [
      a.baseline.integrationId,
    ]);
    const api = requestJobs();
    api.hint("delivery", id);
    const job = api.job("delivery");
    const [item] = await job.claim(reader.db, { limit: 1 });
    if (!item) throw Error("ready sibling");
    expect(item.id).toBe(sibling);
    expect(await executeMachine(job, item)).toEqual({ next: null });
    expect(await machineTick("delivery")).toEqual([]);
    await writer.query("update runtimes set status='disconnected'");
    await writer.query("update tasks set base_branch='other' where id=$1", [a.taskId]);
    expect(await machineTick("delivery")).toMatchObject([{ id }]);
    expect(await pollState(id)).toMatchObject({ status: "settled", due: null });
    expect(b.sends).toEqual(["getPullRequest"]);
  });

  it("bounded Forge request retires a changed binding at the send fence", async () => {
    const f = await pinnedFixture("gitlab");
    const id = await armFixtureRequest(f);
    f.hooks.before = async () => {
      await writer.query("update tasks set base_branch='other' where id=$1", [f.taskId]);
    };
    expect(await machineTick("delivery")).toMatchObject([{ id }]);
    expect(f.sends).toEqual([]);
    expect(await pollState(id)).toMatchObject({ status: "settled", due: null, token: null });
  });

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

  it.each(["first dispatch", "401 refresh", "settlement"])(
    "bounded Forge request App receipt contention at %s",
    async (stage) => {
      const { f, id, before } = await mergeableAppPoll();
      const lockReceipt = async () => {
        await holder.query("select id from integration_inbox_deliveries where id=$1 for update", [
          id,
        ]);
      };
      if (stage === "401 refresh") f.hooks.requestError = "unauthorized";
      let attempts = 0;
      f.hooks.before = async () => {
        attempts++;
        if (stage === "first dispatch" || (stage === "401 refresh" && attempts === 2))
          await lockReceipt();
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
      const pending = machineTick("delivery");
      try {
        await awaitGateBeforeSettle(retry, pending, "receipt disposition");
        expect(pause).toHaveBeenCalledOnce();
        expect((await pollState(id)).token).toBeTruthy();
      } finally {
        await holder.query("rollback");
        retry.release();
        await pending;
      }
      expect(attempts).toBe(stage === "401 refresh" ? 2 : 1);
      const state = await pollState(id);
      if (stage === "first dispatch") {
        expect(f.sends).toEqual([]);
        expect(state).toEqual(before);
        return;
      }
      expect(f.sends).toEqual(["getPullRequest"]);
      expect(state).toMatchObject({ token: null, lease: null, future: true, status: "pending" });
      if (stage === "401 refresh") {
        expect(state.verdict).toBe("checking");
        expect(state.observed).toBe(before.observed);
        expect(
          await writer.query(
            `select due_at - interval '30 seconds' between $2::timestamptz and clock_timestamp() as retried
           from integration_inbox_deliveries where id=$1`,
            [id, start.at],
          ),
        ).toEqual([{ retried: true }]);
      } else {
        expect(state.verdict).toBe("mergeable");
        expect(state.observed).not.toBe(before.observed);
      }
    },
  );

  it.each(["retirement", "401"])(
    "bounded Forge request App %s at the credential boundary",
    async (mode) => {
      const { f, id, before } = await mergeableAppPoll();
      const credentials = await import("@/server/git/credentials");
      const validate = credentials.validateGitCredentialEnvelope;
      using check = vi.spyOn(credentials, "validateGitCredentialEnvelope");
      if (mode === "retirement") {
        check.mockImplementationOnce(async (db, input) => {
          await writer.query("update account_keys set retire_requested_at=now() where id=$1", [
            input.envelope.kid,
          ]);
          await validate(db, input);
        });
      } else {
        f.hooks.requestError = "unauthorized";
        f.hooks.after = async () => {
          await writer.query(
            "update account_integrations set access_revision=access_revision+1 where id='99'",
          );
        };
      }
      expect(await machineTick("delivery")).toMatchObject([{ id }]);
      expect(check).toHaveBeenCalledOnce();
      if (mode === "retirement") {
        expect(f.sends).toEqual([]);
        expect(await pollState(id)).toEqual(before);
      } else {
        expect(f.sends).toEqual(["getPullRequest"]);
        expect(await pollState(id)).toMatchObject({
          token: null,
          future: true,
          verdict: "checking",
        });
      }
    },
  );

  it.each(["incompatible", "idle", "offline", "dispatch", "expired dispatch"])(
    "bounded Forge live request yields without a capable runtime: %s",
    async (boundary) => {
      const f = await pinnedFixture("gitlab", { unsupported: boundary === "incompatible" });
      const id = await armFixtureRequest(f);
      const expired = boundary === "expired dispatch";
      const lane = expired ? "deliveryLease" : "delivery";
      await writer.query(
        `update integration_inbox set access_target=jsonb_set(access_target,'{frozen,status}','"mergeable"')`,
      );
      if (expired)
        await writer.query(
          "update integration_inbox_deliveries set due_at=null,claim_token=gen_random_uuid(),claim_until=to_timestamp(1) where id=$1",
          [id],
        );
      const read = () =>
        writer.query(
          `select d.due_at::text,d.claim_token,d.claim_until::text,i.access_target from integration_inbox_deliveries d join integration_inbox i on i.id=d.inbox_id where d.id=$1`,
          [id],
        );
      const before = await read();
      const api = createForgeMachineJobs(reader.db, machine());
      api.committed(lane, id);
      const job = api.jobs.find((j) => j.name === "forge-pinned-" + lane);
      if (!job) throw Error(lane);
      if (boundary === "incompatible") {
        await f.connect([]);
      } else {
        const [item] = await job.claim(reader.db, { limit: 1 });
        if (!item) throw Error("missing live request");
        const disconnect = async () => {
          await writer.query("update runtimes set status=$1", [
            boundary === "idle" ? "idle" : "disconnected",
          ]);
        };
        if (boundary.endsWith("dispatch")) {
          f.hooks.before = async () => {
            f.hooks.before = undefined;
            expect(await read()).not.toEqual(before);
            await disconnect();
          };
        } else await disconnect();
        expect(await executeMachine(job, item)).toEqual({ next: null });
        expect(f.hooks.before).toBeUndefined();
      }
      expect(await job.claim(reader.db, { limit: 1 })).toEqual([]);
      expect(await read()).toEqual(before);
      expect(f.sends).toEqual([]);
      await f.connect();
      expect(await machineTick(lane)).toMatchObject([{ id }]);
      expect(f.sends).toEqual(["getPullRequest"]);
      expect(await read()).not.toEqual(before);
    },
  );

  it("bounded Forge sleepy CI preflight arms exact runtime demand and retires offline", async () => {
    const f = await pinnedFixture("gitlab");
    if (!f.compatible) throw Error("missing runtime");
    const wake = async () =>
      (
        await reader.db.execute(
          sql`select ${machine().demand(f.compatible ?? "", undefined, "exact")} as wake`,
        )
      ).rows[0]?.wake;
    await writer.query("update runtimes set status='idle'");
    await writer.query("update forge_ci_head_states set due_at=to_timestamp(1)");
    expect(await wake()).not.toBe(true);
    expect(await machineTick("ci")).toEqual([]);
    expect(await machineTick("ciWake")).toHaveLength(1);
    expect(await wake()).toBe(true);
    expect(await machineTick("ciWake")).toEqual([]);
    expect(await machineTick("ci")).toEqual([]);
    expect(f.sends).toEqual([]);
    await writer.query(
      "update task_states set phase='closed',outcome='abandoned',closure_cause='user',finished_at=now() where task_id=$1",
      [f.taskId],
    );
    expect(await machineTick("ciWake")).toHaveLength(1);
    expect((await f.read()).dueAt).toBeNull();
    expect(await wake()).not.toBe(true);
  });

  it("bounded Forge superseded signed push retires offline while a live push stays held", async () => {
    const f = await pinnedFixture("gitlab", { pushOnly: true });
    const send = await signedPipeline(f);
    expect((await send(15, sha, true)).status).toBe(200);
    const { hasPendingForgeRepositoryFacts } =
      await import("@/server/integrations/forge/staged-repository-facts");
    const pending = () =>
      f.db.transaction((tx) =>
        hasPendingForgeRepositoryFacts(tx, {
          accountId,
          remoteId: f.remoteId,
          projectId: f.projectId,
        }),
      );
    const snapshotFact = () =>
      writer.query(`select access_target#>>'{frozen,machine,state}' as state,
      access_target#>>'{frozen,machine,recipients,0,sha}' as sha,
      access_target#>>'{frozen,completion,kind}' as completion
      from integration_inbox where connection_key='forge_staged_fact:v1'`);
    expect(await snapshotFact()).toEqual([{ state: "admitted", sha, completion: null }]);
    const { row } = await snapshot(f.baseline.integrationId);
    if (!row) throw Error("reader");
    await f.db
      .update(accountIntegrations)
      .set({
        config: { ...gitPatConfigSchema.parse(row.config), expiresAt: new Date(0).toISOString() },
      })
      .where(eq(accountIntegrations.id, row.id));
    expect(await machineTick("facts")).toEqual([]);
    expect(await pending()).toBe(true);
    await f.push(later);
    expect(await machineTick("facts")).toHaveLength(1);
    expect(await snapshotFact()).toMatchObject([{ sha, completion: "handed_off" }]);
    expect(await pending()).toBe(false);
    expect(await machineTick("facts")).toEqual([]);
    expect(f.sends).toEqual([]);
  });

  it("bounded Forge leaves an admitted fact idle until the original reader returns", async () => {
    const f = await pinnedFixture("gitlab");
    const send = await signedPipeline(f);
    expect((await send(15)).status).toBe(200);
    const { row } = await snapshot(f.baseline.integrationId);
    if (!row) throw Error("missing reader");
    await f.db
      .update(accountIntegrations)
      .set({
        config: { ...gitPatConfigSchema.parse(row.config), expiresAt: new Date(0).toISOString() },
      })
      .where(eq(accountIntegrations.id, row.id));
    expect(await machineTick("facts")).toEqual([]);
    await f.db
      .update(accountIntegrations)
      .set({ config: row.config })
      .where(eq(accountIntegrations.id, row.id));
    expect(await machineTick("facts")).toHaveLength(1);
    expect(await machineTick("facts")).toEqual([]);
  });

  it.each(["new", "reopen", "before", "ci", "superseded", "delivery", "parked"] as const)(
    "bounded Forge grant handoff %s",
    async (boundary) => {
      const f = await pinnedFixture();
      const { consumeRemoteHookChanges } = await import("@/server/git/remote-hook-jobs");
      const { admitEvidence, reopenPinnedCi } =
        await import("@/server/integrations/forge/ci-demand");
      const change = async (enabled: boolean) => {
        const { row } = await snapshot(f.baseline.integrationId);
        if (!row) throw Error("missing reader");
        await setGitPatAccess(writer.db, {
          ...f.baseline,
          accessRevision: row.accessRevision,
          access: { mode: "selected_projects", projectIds: enabled ? [f.projectId] : [] },
        });
        expect(await consumeRemoteHookChanges(writer.db, 100)).toBeGreaterThan(0);
      };
      const pending = async () =>
        writer.query<{ id: string; due: boolean; leased: boolean }>(
          "select d.id,d.due_at is not null due,d.claim_token is not null leased from integration_inbox_deliveries d join integration_inbox i on i.id=d.inbox_id where i.connection_key='forge_machine:request:v1' and d.status='pending'",
        );
      if (boundary === "new" || boundary === "reopen") {
        if (boundary === "new") await writer.query("delete from forge_ci_head_states");
        await change(false);
        if (boundary === "new")
          await f.db.transaction((tx) =>
            admitEvidence(tx, { taskId: f.taskId, sha, artifactId: f.artifactId }),
          );
        else await f.db.transaction((tx) => reopenPinnedCi(tx, f.taskId));
      } else {
        await armFixtureRequest(f);
        await writer.query("update forge_ci_head_states set due_at=to_timestamp(1)");
        if (boundary === "ci" || boundary === "superseded" || boundary === "delivery") {
          f.hooks.after = async () => {
            f.hooks.after = undefined;
            if (boundary === "superseded") expect(await f.demand()).toBe(true);
            await change(false);
            if (boundary !== "delivery") expect((await f.read()).claimToken).not.toBeNull();
            else expect(await pending()).toMatchObject([{ leased: true }]);
          };
          expect(await machineTick(boundary === "superseded" ? "ci" : boundary)).toHaveLength(1);
          expect(f.hooks.after).toBeUndefined();
        } else {
          if (boundary === "parked")
            await writer.query(
              "update forge_ci_head_states set runtime_unplaceable_since=now(),due_at=null",
            );
          await change(false);
          if (boundary === "parked") {
            const api = createForgeMachineJobs(f.db, machine());
            await f.db.transaction((tx) => api.placeable(tx, accountId));
            expect(await machineTick("ci")).toHaveLength(1);
          }
        }
      }
      expect(await f.read()).toMatchObject({ dueAt: null, claimToken: null, retryGaveUpAt: null });
      expect(await pending()).toMatchObject([{ due: false, leased: false }]);
      expect(await machineTick("ci")).toEqual([]);
      expect(await machineTick("delivery")).toEqual([]);
      await change(true);
      expect(await pending()).toMatchObject([{ due: true, leased: false }]);
      expect((await f.read()).dueAt).not.toBeNull();
      expect(await machineTick("ci")).toHaveLength(1);
      expect(await machineTick("delivery")).toHaveLength(1);
      expect(await f.read()).toMatchObject({ inventoryStatus: "passed", claimToken: null });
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

  it.each(["response", "refused"])(
    "bounded Forge grant keeps a project joining during a %s lease",
    async (mode) => {
      const a = await pinnedFixture();
      const b = await pinnedFixture("github", { otherToken: true, skipDemand: true });
      const { consumeRemoteHookChanges } = await import("@/server/git/remote-hook-jobs");
      const claim = await a.claim();
      expect(claim.row.projectIds).toEqual([a.projectId]);
      const join = async () => {
        b.hooks.after = undefined;
        expect(await b.demand()).toBe(true);
        await setGitPatAccess(writer.db, {
          ...a.baseline,
          access: { mode: "selected_projects", projectIds: [] },
        });
        expect(await consumeRemoteHookChanges(writer.db, 100)).toBeGreaterThan(0);
        expect((await b.read()).claimToken).toBe(claim.row.claimToken);
      };
      if (mode === "response") {
        b.hooks.after = join;
        await a.job.complete(claim, await a.job.run(claim));
        expect(b.hooks.after).toBeUndefined();
      } else {
        const { restartBatch, restartItem } = await import("@/server/git/forge-recovery");
        const { deferredRead } = await import("@/server/git/forge-retry");
        await restartBatch(() =>
          restartItem(async () => {
            await holder.query("begin");
            const response = await (async () => {
              try {
                await holder.query("select id from account_integrations where id=$1 for update", [
                  a.baseline.integrationId,
                ]);
                return await a.job.run(claim);
              } finally {
                await holder.query("rollback");
              }
            })();
            expect(deferredRead.has(response)).toBe(true);
            await join();
            await a.job.complete(claim, response);
          }),
        );
      }
      expect(await b.read()).toMatchObject({
        claimToken: null,
        dueAt: expect.any(Date) as Date,
        retryAttempts: 0,
      });
      const fresh = await b.claim();
      expect(fresh.reader.projectId).toBe(b.projectId);
      await b.job.complete(fresh, await b.job.run(fresh));
      expect((await b.read()).inventoryStatus).toBe("passed");
    },
  );

  it("bounded Forge grant loss between committed green and release holds renewed work", async () => {
    const f = await pinnedFixture();
    const claim = await f.claim();
    const response = await f.job.run(claim);
    expect(await f.read()).toMatchObject({
      inventoryStatus: "passed",
      claimToken: claim.row.claimToken,
    });
    expect(await f.demand()).toBe(true);
    await setGitPatAccess(writer.db, {
      ...f.baseline,
      access: { mode: "selected_projects", projectIds: [] },
    });
    const { consumeRemoteHookChanges } = await import("@/server/git/remote-hook-jobs");
    expect(await consumeRemoteHookChanges(writer.db, 100)).toBeGreaterThan(0);
    await f.job.complete(claim, response);
    expect(await f.read()).toMatchObject({
      dueAt: null,
      claimToken: null,
      inventoryStatus: "passed",
    });
  });

  it("bounded Forge grant removal idles the last PAT's armed checks and request", async () => {
    const f = await pinnedFixture();
    const id = await armFixtureRequest(f);
    const { consumeRemoteHookChanges } = await import("@/server/git/remote-hook-jobs");
    await consumeRemoteHookChanges(writer.db, 100);
    expect((await f.read()).dueAt).not.toBeNull();
    expect((await pollState(id)).due).not.toBeNull();
    await removeGitPat(writer.db, f.baseline);
    expect(await consumeRemoteHookChanges(writer.db, 100)).toBe(1);
    expect(await f.read()).toMatchObject({ dueAt: null, claimToken: null });
    expect(await pollState(id)).toMatchObject({ due: null, token: null, status: "pending" });
    expect(await machineTick("ci")).toEqual([]);
    expect(await machineTick("delivery")).toEqual([]);
  });

  it("bounded Forge grant restoration keeps the GitHub safety poll after pending settles", async () => {
    const f = await pinnedFixture();
    f.replies.push(inventory(null));
    expect((await f.run()).inventoryStatus).toBe("pending");
    await writer.query(
      "update forge_ci_head_states set pending_since=now()-interval '25 hours',due_at=now()",
    );
    expect(await machineTick("ci")).toHaveLength(1);
    expect(await f.read()).toMatchObject({
      inventoryStatus: "passed",
      pendingSince: null,
      pendingFingerprint: null,
      dueAt: expect.any(Date) as Date,
    });
    const { consumeRemoteHookChanges } = await import("@/server/git/remote-hook-jobs");
    for (const enabled of [false, true]) {
      const { row } = await snapshot(f.baseline.integrationId);
      if (!row) throw Error("missing reader");
      await setGitPatAccess(writer.db, {
        ...f.baseline,
        accessRevision: row.accessRevision,
        access: { mode: "selected_projects", projectIds: enabled ? [f.projectId] : [] },
      });
      expect(await consumeRemoteHookChanges(writer.db, 100)).toBeGreaterThan(0);
      expect(!!(await f.read()).dueAt).toBe(enabled);
    }
    expect(await machineTick("ci")).toHaveLength(1);
  });

  it("bounded Forge grant refresh respects a stalled GitHub poll", async () => {
    const f = await pinnedFixture();
    f.replies.push(inventory(null), inventory(null));
    expect((await f.run()).dueAt).not.toBeNull();
    await writer.query(
      "update forge_ci_head_states set pending_since=now()-interval '25 hours',due_at=now()",
    );
    const stopped = await f.run();
    expect(stopped).toMatchObject({ inventoryStatus: "pending", dueAt: null });
    const { consumeRemoteHookChanges } = await import("@/server/git/remote-hook-jobs");
    expect(await consumeRemoteHookChanges(writer.db, 100)).toBeGreaterThan(0);
    expect(await f.read()).toEqual(stopped);
    expect(await machineTick("ci")).toEqual([]);
  });

  it.each(["same PAT", "separate PAT"])(
    "bounded Forge isolates grant and activation on a shared repository: %s",
    async (mode) => {
      const { consumeRemoteHookChanges } = await import("@/server/git/remote-hook-jobs");
      const a = await pinnedFixture();
      const other = "d".repeat(40);
      const b = await pinnedFixture("github", { otherToken: true, head: other, mr: 8 });
      const same = mode === "same PAT";
      const change = async (f: Fixture, projectIds: string[]) => {
        const { row } = await snapshot(f.baseline.integrationId);
        if (!row) throw Error("missing reader");
        await setGitPatAccess(writer.db, {
          ...f.baseline,
          accessRevision: row.accessRevision,
          access: { mode: "selected_projects", projectIds },
        });
      };
      const keep = same ? [b.projectId] : [];
      if (same) {
        await removeGitPat(writer.db, b.baseline);
        await change(a, [a.projectId, b.projectId]);
      }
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
        await change(a, keep);
        expect(await tick()).toBe(0);
        expect((await a.read()).dueAt).not.toBeNull();
      } finally {
        await holder.query("rollback");
      }
      if (!same) await change(b, []);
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
        ).toEqual(same ? [] : [{ integration_id: b.baseline.integrationId }]);
        expect((await a.read()).dueAt).toBeNull();
        expect(await due(aPoll)).toBe(0);
        await change(a, [a.projectId, ...keep]);
        const api = createForgeMachineJobs(a.db, machine());
        const head = await a.read();
        await a.db.transaction((tx) =>
          api.accessChanged(tx, { ...head, projectId: a.projectId, remoteId: a.remoteId }),
        );
        expect((await a.read()).dueAt).not.toBeNull();
        expect(await due(aPoll)).toBe(1);
        expect(await tick()).toBe(1);
        expect(await due(poll)).toBe(1);
      } finally {
        await holder.query("rollback");
      }
      if (!same) expect(await tick()).toBe(1);
    },
  );

  it("bounded Forge retains the shared head on a sibling grant", async () => {
    const { consumeRemoteHookChanges } = await import("@/server/git/remote-hook-jobs");
    const a = await pinnedFixture();
    const b = await pinnedFixture("github", { otherToken: true });
    await consumeRemoteHookChanges(writer.db, 100);
    await setGitPatAccess(writer.db, {
      ...a.baseline,
      access: { mode: "selected_projects", projectIds: [] },
    });
    expect(await consumeRemoteHookChanges(writer.db, 100)).toBe(1);
    expect((await a.read()).dueAt).not.toBeNull();
    expect((await b.claim()).owners.map((o) => o.pin.projectId)).toEqual([b.projectId]);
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
      const api = createForgeMachineJobs(f.db, machine());
      await f.db.transaction((tx) => api.placeable(tx, accountId));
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

  it("bounded Forge keeps readerless due heads idle until grant restoration", async () => {
    const f = await pinnedFixture();
    const { row } = await snapshot(f.baseline.integrationId);
    if (!row) throw Error("missing credential");
    await writer.query("update forge_ci_head_states set due_at=to_timestamp(1)");
    const due = await f.read();
    await f.db
      .update(accountIntegrations)
      .set({
        config: { ...gitPatConfigSchema.parse(row.config), expiresAt: new Date(0).toISOString() },
      })
      .where(eq(accountIntegrations.id, row.id));
    expect(await machineTick("ci")).toEqual([]);
    expect(await machineTick("ciWake")).toEqual([]);
    expect(await f.read()).toEqual(due);
    await f.db
      .update(accountIntegrations)
      .set({ config: row.config })
      .where(eq(accountIntegrations.id, row.id));
    expect(await machineTick("ci")).toHaveLength(1);
    expect(f.sends).toEqual(["readCommitChecks"]);
  });

  it.each([false, true])(
    "bounded Forge sleeping request yields including hints (expired: %s)",
    async (expired) => {
      const f = await pinnedFixture("gitlab");
      const id = await armFixtureRequest(f);
      if (expired)
        await writer.query(
          "update integration_inbox_deliveries set due_at=null,claim_token=gen_random_uuid(),claim_until=to_timestamp(1) where id=$1",
          [id],
        );
      const read = () =>
        writer.query(
          "select d.*,i.access_target from integration_inbox_deliveries d join integration_inbox i on i.id=d.inbox_id where d.id=$1",
          [id],
        );
      const before = await read();
      await writer.query("update runtimes set status='idle'");
      const lane = expired ? "deliveryLease" : "delivery";
      const api = createForgeMachineJobs(reader.db, machine());
      api.committed(lane, id);
      expect(
        await api.jobs
          .find((j) => j.name === "forge-pinned-" + lane)
          ?.claim(reader.db, { limit: 4 }),
      ).toEqual([]);
      expect(await read()).toEqual(before);
      expect(f.sends).toEqual([]);
      await writer.query("update runtimes set status='connected' where id=$1", [f.compatible]);
      expect(await machineTick(lane)).toHaveLength(1);
      expect(f.sends).toEqual(["getPullRequest"]);
    },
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
        const api = createForgeMachineJobs(reader.db, machine());
        const mixed = await machinePlans(reader, async () => {
          expect(await machineTick("parked")).toEqual([]);
          await reader.db.transaction(async (tx) => {
            await tx.execute(sql`update runtimes set status='connected' where id=${f.compatible}`);
            await api.placeable(tx, accountId);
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

  it("bounded Forge stale delivery selection respects FIFO deferral and leases", async () => {
    const f = await pinnedFixture();
    await f.activate();
    await f.attempt();
    await writer.query("update forge_ci_head_states set due_at=to_timestamp(1)");
    f.replies.push(inventory("failure"));
    expect(await machineTick("ci")).toHaveLength(1);
    const select = async () => {
      const job = createForgeMachineJobs(reader.db, machine()).jobs.find(
        (j) => j.name === "forge-pinned-delivery",
      );
      if (!job) throw Error("job");
      const [item] = await job.claim(reader.db, { limit: 1 });
      if (!item) throw Error("missing selection");
      return () => executeMachine(job, item);
    };
    const firstRun = await select(),
      secondRun = await select(),
      leased = await select(),
      floored = await select();
    await writer.query(
      `insert into integration_inbox(account_id,provider,connection_key,occurrence_id,payload_hash,event_class,event_type,actor,envelope,payload,access_target,received_at,created_at)
      select $1,'github','forge_machine:ci:v1','ahead','hash','provider_state_fact','forge_machine:ci:v1','{}','{}','{}',
      jsonb_build_object('frozen',jsonb_build_object('recipients',jsonb_build_array(jsonb_build_object('taskId',$2::text,'inputId','queued','disposition','pending')))),now(),to_timestamp(1)`,
      [accountId, f.taskId],
    );
    const state = () =>
      writer.query(`select due_at::text, due_at>now() as deferred,access_target#>>'{frozen,recipients,0,inputId}' as input
      from integration_inbox_deliveries d join integration_inbox i on d.inbox_id=i.id where connection_key='forge_machine:ci:v1'`);
    expect(await firstRun()).toEqual({ next: null });
    const held = await state();
    expect(held).toMatchObject([{ deferred: true, input: null }]);
    await writer.query("delete from integration_inbox where occurrence_id='ahead'");
    expect(await secondRun()).toEqual({ next: null });
    expect(await state()).toEqual(held);
    await writer.query(
      "update integration_inbox_deliveries set due_at=to_timestamp(1),retry_not_before=now()+interval '1 hour'",
    );
    await floored();
    expect(await state()).toMatchObject([{ input: null }]);
    await writer.query(
      "update integration_inbox_deliveries set retry_not_before=null,claim_token=gen_random_uuid(),claim_until=now()+interval '1 hour'",
    );
    await leased();
    expect(await state()).toMatchObject([{ input: null }]);
    await writer.query("update integration_inbox_deliveries set claim_token=null,claim_until=null");
    expect(await machineTick("delivery")).toHaveLength(1);
    expect(await state()).toMatchObject([{ due_at: null, input: expect.any(String) as string }]);
  });

  async function machineTick(lane: string) {
    const api = createForgeMachineJobs(reader.db, machine());
    const job = api.jobs.find((j) => j.name === "forge-pinned-" + lane);
    if (!job) throw Error(lane);
    const items = await job.claim(reader.db, { limit: 4 });
    for (const item of items) expect(await executeMachine(job, item)).toEqual({ next: null });
    return items;
  }
  it("bounded Forge exact demand survives dropped wakes, retires, and resumes on reopen", async () => {
    const f = await pinnedFixture();
    await writer.query("delete from forge_ci_head_states");
    const arm = () =>
      f.db.transaction((tx) =>
        createForgeMachineJobs(f.db, machine()).evidence(tx, {
          taskId: f.taskId,
          sha,
          artifactId: f.artifactId,
        }),
      );
    const api = createForgeMachineJobs(f.db, machine());
    await expect(
      f.db.transaction(async (tx) => {
        expect(await api.evidence(tx, { taskId: f.taskId, sha, artifactId: f.artifactId })).toBe(
          true,
        );
        throw Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect(await f.db.select().from(heads)).toHaveLength(0);
    expect(await arm()).toBe(true);
    const poll = async () => {
      await writer.query(
        "update forge_ci_head_states set due_at=to_timestamp(1) where due_at is not null",
      );
      expect(await machineTick("ci")).toHaveLength(1);
      return f.read();
    };
    const first = await poll();
    expect(first.dueAt).not.toBeNull();
    expect((await poll()).generation).toBe(first.generation);
    f.replies.push(inventory("failure"));
    expect((await poll()).inventoryStatus).toBe("failed");
    const { seedAgentLifecycleProjection } = await import("../helpers/lifecycle");
    const { resolveTaskState } = await import("@/server/task-state/resolve");
    const { claimTaskCloseTransition } = await import("@/server/engine/close-transition");
    const { reopenCompletedTaskForAgent } = await import("@/server/engine/review");
    const { deferredPostCommitWork } =
      await import("@/server/task-state/effects/deferred-dispatch");
    await f.push(later);
    await f.db
      .update(agents)
      .set({
        executionProjectId: f.projectId,
        executionRepo: {
          kind: "git",
          projectId: f.projectId,
          repoUrl: REPO,
          effectiveRepoUrl: REPO,
          gitProvider: "github",
          defaultBranch: "main",
          readOnly: false,
          verifiedOwner: { provider: "github", forgeOrigin: ORIGIN, repositoryId: "41" },
        },
      })
      .where(eq(agents.id, f.coordinatorId));
    await seedAgentLifecycleProjection(f.db, f.coordinatorId);
    const open = await resolveTaskState(f.db, f.taskId);
    if (!open) throw Error("missing task");
    await deferredPostCommitWork.run([], () =>
      claimTaskCloseTransition(f.db, f.taskId, {
        status: "completed",
        cause: "user",
        commandId: randomUUID(),
        ingress: "browser",
        expectedRevision: open.revision,
        eagerDevNotification: false,
      }),
    );
    expect(await resolveTaskState(f.db, f.taskId)).toMatchObject({
      phase: "closed",
      outcome: "success",
    });
    await writer.query(
      "update task_effects set state='succeeded' where task_id=$1 and effect_kind in ('runtime_stop','worktree_cleanup')",
      [f.taskId],
    );
    const [closed] = await f.db
      .update(agents)
      .set({ state: "unknown", runtimeId: null, pid: null, worktreePath: "" })
      .where(eq(agents.id, f.coordinatorId))
      .returning();
    if (!closed) throw Error("missing coordinator");
    expect(closed.branchName).toBe("b1");
    expect((await poll()).dueAt).toBeNull();
    await machineTick("delivery");
    const dueRequests = () =>
      writer.query(
        `select i.payload->>'sha' sha, i.payload->>'repoId' repo from integration_inbox_deliveries d
          join integration_inbox i on i.id=d.inbox_id
          where i.task_id=$1 and i.connection_key='forge_machine:request:v1'
            and d.status='pending' and d.due_at is not null`,
        [f.taskId],
      );
    expect(await dueRequests()).toEqual([]);
    expect(
      await deferredPostCommitWork.run([], () =>
        reopenCompletedTaskForAgent(f.db, f.taskId, closed, {
          userId: actorUserId,
          source: "user",
        }),
      ),
    ).toMatchObject({ reopened: true });
    const [replacement] = await f.db.select().from(agents).where(eq(agents.id, f.coordinatorId));
    expect(replacement?.branchName).toBeTruthy();
    expect(replacement?.branchName).not.toBe(closed.branchName);
    expect(await f.db.select({ sha: heads.headSha }).from(heads)).toEqual([{ sha }]);
    expect((await f.read()).dueAt).not.toBeNull();
    expect(await dueRequests()).toEqual([{ sha, repo: "41" }]);
    f.hooks.mergeable = true;
    expect(await machineTick("delivery")).not.toHaveLength(0);
    expect(
      await writer.query(
        `select i.access_target#>>'{frozen,status}' verdict, d.claim_token from integration_inbox i join integration_inbox_deliveries d on d.inbox_id=i.id
      where i.task_id=$1 and i.connection_key='forge_machine:request:v1' and i.payload->>'sha'=$2`,
        [f.taskId, sha],
      ),
    ).toEqual([{ verdict: "mergeable", claim_token: null }]);
    expect(await poll()).toMatchObject({ inventoryStatus: "passed", claimToken: null });
    expect(f.sends).toContain("getPullRequest");
  });
  function machine() {
    return createForgeMachine(reader.db, { upgrade: () => Promise.reject(Error("no hooks")) });
  }
  it.each(["github", "gitlab"] as const)(
    "pinned CI machine %s drains queued decision only once after restart",
    async (provider) => {
      const f = await pinnedFixture(provider);
      await f.activate();
      const { attemptId } = await f.attempt();
      const c = await f.claim();
      if (provider === "github") f.replies.push(inventory("failure"));
      else f.hooks.failedMr = 7;
      const { ci } = machine();
      await ci.complete(c, await ci.run(c));
      const [row] = await f.db.select().from(integrationInbox);
      expect(row?.accessTarget.frozen).toMatchObject({
        recipients: [{ taskId: f.taskId, attemptId, disposition: "pending" }],
      });
      expect(await machineTick("delivery")).not.toHaveLength(0);
      await machine().drain();
      expect(await f.db.select().from(resultAttempts)).toMatchObject([
        { id: attemptId, state: "changes_requested" },
      ]);
      expect(
        (await f.db.select().from(pendingAgentInputs)).filter((r) => r.integrationDeliveryId),
      ).toHaveLength(1);
    },
  );
  it.each(["b1", "unrelated"])(
    "pinned CI machine filters on subject.branch = %s for account-only Run-as",
    async (branch) => {
      const f = await pinnedFixture();
      await f.activate(branch);
      await f.attempt();
      const c = await f.claim();
      f.replies.push(inventory("failure"));
      const { ci } = machine();
      await ci.complete(c, await ci.run(c));
      await machine().drain();
      const matches = branch === "b1";
      expect(
        (await f.db.select().from(pendingAgentInputs)).filter((r) => r.integrationDeliveryId),
      ).toHaveLength(matches ? 1 : 0);
      expect(await f.db.select().from(resultAttempts)).toMatchObject([
        { state: matches ? "changes_requested" : "submitted" },
      ]);
    },
  );
  it.each([false, true])(
    "pinned CI machine shares one receipt and waits behind mailbox backlog (close first: %s)",
    async (close) => {
      const a = await pinnedFixture();
      await a.activate();
      const b = await pinnedFixture("github", { otherToken: true });
      await b.activate();
      await a.attempt();
      await b.attempt();
      const c = await b.claim();
      b.replies.push(inventory("failure"));
      const { ci } = machine();
      await ci.complete(c, await ci.run(c));
      const [backlog] = await b.db
        .insert(taskInputMailbox)
        .values({
          taskId: b.taskId,
          deliveryId: randomUUID(),
          payload: "older",
          sender: { userId: actorUserId },
        })
        .returning();
      if (!backlog) throw Error("no backlog");
      const inputs = async () =>
        (await b.db.select().from(pendingAgentInputs)).filter((r) => r.integrationDeliveryId);
      await machine().drain();
      const first = await inputs();
      expect(first).toMatchObject([{ taskId: a.taskId }]);
      if (close) {
        const { rearmIntegrationInputsOnTerminal } =
          await import("@/server/integrations/routing/claim-lifecycle");
        await a.db.transaction(async (tx) => {
          await tx.select().from(tasks).where(eq(tasks.id, a.taskId)).for("update");
          await rearmIntegrationInputsOnTerminal(tx, a.taskId);
        });
        expect(await inputs()).toEqual([]);
        expect(await a.db.select().from(integrationInboxDeliveries)).toMatchObject([
          { status: "pending" },
        ]);
      }
      await b.db
        .update(taskInputMailbox)
        .set({ drainedAt: new Date() })
        .where(eq(taskInputMailbox.id, backlog.id));
      await machine().drain();
      await machine().drain();
      const rows = [...(close ? first : []), ...(await inputs())];
      expect(rows).toHaveLength(2);
      expect(new Set(rows.map((r) => r.taskId))).toEqual(new Set([a.taskId, b.taskId]));
      expect(new Set(rows.map((r) => r.notificationId)).size).toBe(2);
      expect(new Set(rows.map((r) => r.integrationDeliveryId)).size).toBe(1);
    },
  );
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

  it("pinned Retry publishes the sibling head to a credential-less card before resumed reads", async () => {
    const f = await pinnedFixture("gitlab");
    const g = await pinnedFixture("gitlab", { otherToken: true, skipDemand: true, mr: 8 });
    await g.db
      .update(artifacts)
      .set({ refData: { ...g.data, ...red, headSha: later } })
      .where(eq(artifacts.id, g.artifactId));
    await writer.query("delete from account_integration_projects where account_integration_id=$1", [
      g.baseline.integrationId,
    ]);
    await f.push(later);
    const id = randomUUID();
    await f.db.insert(heads).values({
      ...(await f.read()),
      id,
      headSha: later,
      projectIds: [f.projectId],
      dueAt: new Date(1),
    });
    const view = await watchCi(g);
    expect(view.initial?.ciOutcomeHandoff?.stage).toBe("preparing");
    g.replies.push(denied);
    expect(await f.run()).toMatchObject({ retryLastError: "external_cause_blocked" });
    expect(view.frames.at(-1)?.entity).toMatchObject({ ciOutcomeHandoff: null });
    const { clearExternalFailureCauses } = await import("@/server/external-failure");
    const [cause] = await f.db
      .select()
      .from(externalFailureCauses)
      .where(eq(externalFailureCauses.workKind, "forge_ci_read:readCommitChecks"));
    if (!cause) throw Error("missing block");
    const sent = [...g.sends];
    await clearExternalFailureCauses(
      f.db,
      { accountId, credentialKey: cause.credentialKey },
      "resume sibling",
    );
    expect(view.frames.at(-1)?.entity?.ciOutcomeHandoff?.stage).toBe("preparing");
    expect(g.sends).toEqual(sent);
    expect(g.mrReads).not.toContain(8);
    expect(await g.db.select().from(integrationInboxDeliveries)).toEqual([]);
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

  it.each(["before discovery", "after discovery", "projection lock"])(
    "pinned Retry delivers during closed sibling cleanup (%s)",
    async (timing) => {
      const { f: b, api, cause, links } = await blockedFixture();
      await b.activate();
      await b.attempt();
      const projection = timing === "projection lock";
      const a = await pinnedFixture("github", { otherToken: true, skipDemand: projection });
      if (projection)
        await writer.query(
          "delete from account_integration_projects where account_integration_id=$1",
          [a.baseline.integrationId],
        );
      expect((await b.read()).projectIds.includes(a.projectId)).toBe(!projection);
      expect((await b.read()).dueAt).toBeNull();
      const retained = await a.pr();
      const closeAndLock = async () => {
        await holder.query(
          "update task_states set phase='closed', outcome='abandoned', closure_cause='user', finished_at=now() where task_id=$1",
          [a.taskId],
        );
        await holder.query("begin");
        await holder.query("select id from tasks where id=$1 for update", [a.taskId]);
      };
      const recovery = await import("@/server/git/forge-recovery");
      const batch = await import("@/server/task-state/task-batch-locks");
      const lockProjects = recovery.lockLiveProjects;
      const lockTasks = batch.lockTaskBatch;
      const projectsSpy = vi.spyOn(recovery, "lockLiveProjects");
      const tasksSpy = vi.spyOn(batch, "lockTaskBatch");
      try {
        if (timing === "before discovery") await closeAndLock();
        if (timing === "after discovery")
          projectsSpy.mockImplementationOnce(async (...args) => {
            expect(args[2]).toContain(a.projectId);
            await closeAndLock();
            return lockProjects(...args);
          });
        await api.retry({ causeId: cause.id });
        if (timing === "before discovery")
          expect(projectsSpy.mock.calls[0]?.[2]).toEqual([b.projectId]);
        expect(await links()).toHaveLength(0);
        const rearmed = await b.read();
        expect(rearmed.dueAt).toBeInstanceOf(Date);
        expect(rearmed.authority.config).toMatchObject({ projectId: b.projectId });
        if (projection)
          tasksSpy.mockImplementationOnce(async (...args) => {
            expect(args[1]).toContain(a.taskId);
            await closeAndLock();
            return lockTasks(...args);
          });
        const claim = await b.claim();
        expect(claim.owners.map((o) => o.taskId)).toEqual([b.taskId]);
        expect(
          await writer.query("select phase from task_states where task_id=$1", [a.taskId]),
        ).toEqual([{ phase: "closed" }]);
        // The last fixture installs the shared runtime transport.
        a.replies.push(inventory("failure"));
        const m = machine();
        await m.ci.complete(claim, await m.ci.run(claim));
        await m.drain();
        expect(a.sends.filter((op) => op === "readCommitChecks")).toHaveLength(1);
        expect(await a.pr()).toEqual(retained);
        expect(
          (await b.db.select().from(pendingAgentInputs)).filter((r) => r.integrationDeliveryId),
        ).toMatchObject([{ taskId: b.taskId }]);
      } finally {
        projectsSpy.mockRestore();
        tasksSpy.mockRestore();
        await holder.query("rollback");
      }
    },
  );

  it.each(["head", "task"])("pinned Retry stays visible under a held %s", async (kind) => {
    const { f, api, cause } = await blockedFixture();
    await holder.query("begin");
    try {
      if (kind === "head")
        await holder.query("select id from forge_ci_head_states where id=$1 for update", [f.id]);
      else await holder.query("select id from tasks where id=$1 for update", [f.taskId]);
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

  it.each(["off-list", "deletion race"])(
    "pinned Retry preserves a surviving GitHub PR (%s)",
    async (mode) => {
      const { f, api, cause, age, links, expire } = await blockedFixture();
      const peer = await pinnedFixture("github", { otherToken: true, skipDemand: true });
      const off = mode === "off-list";
      if (off)
        await writer.query(
          "delete from account_integration_projects where account_integration_id=$1",
          [peer.baseline.integrationId],
        );
      await reconcilePinnedCiDemand(peer.db, peer.taskId);
      expect((await f.read()).projectIds.includes(peer.projectId)).toBe(!off);
      await age();
      const remove = () =>
        holder.query(
          "update projects set canvas_deletion_started_at=clock_timestamp() where id=$1",
          [f.projectId],
        );
      const recovery = await import("@/server/git/forge-recovery");
      const lock = recovery.lockLiveProjects;
      if (off) await remove();
      else {
        const spy = vi
          .spyOn(recovery, "lockLiveProjects")
          .mockImplementationOnce(async (...args) => {
            await remove();
            return lock(...args);
          });
        try {
          await expire(["external_failure_blocked_work"]);
          expect(spy).toHaveBeenCalled();
          expect(await links()).toHaveLength(1);
        } finally {
          spy.mockRestore();
        }
      }
      await expire();
      expect((await f.read()).id).toBe(f.id);
      expect(await links()).toHaveLength(1);
      await api.retry({ causeId: cause.id });
      if (off) {
        expect((await links())[0]?.unblock_pending_at).toBeInstanceOf(Date);
        expect((await f.read()).dueAt).toBeNull();
        expect(peer.sends).toHaveLength(0);
      } else {
        expect((await f.read()).dueAt).not.toBeNull();
        expect(await links()).toHaveLength(0);
      }
    },
  );

  it("pinned Retry and claim skip a locked unpublished snapshot on the same project and pin", async () => {
    const { f, api, cause, links } = await blockedFixture();
    const { createTaskWithLifecycle } = await import("@/server/task-state/create");
    const { taskCreationPolicy, withTaskExecutionPolicy } = await import("@/lib/task-policy");
    const owner = ulid();
    await createTaskWithLifecycle(f.db, {
      task: withTaskExecutionPolicy({
        id: owner,
        projectId: f.projectId,
        number: 2,
        slug: "published-pr",
        title: "Published PR",
        content: "Published PR",
        kind: "regular",
        workflowId: f.workflowId,
        remoteId: f.remoteId,
        baseBranch: "main",
        createdBy: actorUserId,
        ...taskCreationPolicy({ product: "code" }),
      }),
      commandId: "fixture:published:" + owner,
      ingress: "browser",
      receipt: { scope: "project", scopeId: f.projectId },
    });
    const [pr] = await f.db.delete(artifacts).where(eq(artifacts.id, f.artifactId)).returning();
    if (!pr) throw Error("missing PR");
    await f.db.insert(artifacts).values({ ...pr, id: randomUUID(), taskId: owner, seq: 3 });
    await f.snapshotAttempt();
    await holder.query("begin");
    try {
      await holder.query("select id from tasks where id=$1 for update", [f.taskId]);
      await api.retry({ causeId: cause.id });
      expect(await links()).toHaveLength(0);
      expect((await f.read()).dueAt).not.toBeNull();
      const claim = await f.claim();
      expect(claim.owners.map((o) => o.taskId)).toEqual([owner]);
    } finally {
      await holder.query("rollback");
    }
  });

  it("pinned Retry retains a published PR and expiry independently protects a live pending attempt", async () => {
    const { f, age, links, expire } = await blockedFixture();
    const { attemptId } = await f.attempt();
    await age();
    await expire();
    expect(await links()).toHaveLength(1);
    expect((await f.read()).pendingAttempts).toMatchObject([{ attemptId }]);
    await f.db.delete(artifacts).where(eq(artifacts.id, f.artifactId));
    await expire();
    expect(await links()).toHaveLength(0);
    expect((await f.read()).pendingAttempts).toMatchObject([{ attemptId }]);
    await writer.query("update task_results set current_attempt_id=null where task_id=$1", [
      f.taskId,
    ]);
    await expire();
    expect(await f.db.select().from(heads)).toHaveLength(0);
  });

  it.each(["designation", "push", "branch artifact"])(
    "pinned Retry and claim ignore an obsolete %s under a held sibling task",
    async (mode) => {
      const { f, api, cause, links } = await blockedFixture();
      const peer = await pinnedFixture("github", { otherToken: true, skipDemand: true });
      const branchArtifact = (head: string, seq: number) =>
        peer.db.insert(artifacts).values({
          id: randomUUID(),
          taskId: peer.taskId,
          projectId: peer.projectId,
          agentId: peer.coordinatorId,
          type: "branch-pushed",
          seq,
          refData: { branch: "b1", sha: head, repository: peer.data.repository },
        });
      if (mode === "push") await peer.push(sha);
      if (mode !== "designation") await branchArtifact(sha, 3);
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
      if (mode === "push") await peer.push(later);
      if (mode === "branch artifact") await branchArtifact(later, 4);
      await peer.db
        .update(artifacts)
        .set({ refData: { ...peer.data, headSha: later } })
        .where(eq(artifacts.id, peer.artifactId));
      const { lockedCiTask } = await import("@/server/integrations/forge/ci-pinned-owners");
      expect(await peer.db.transaction((tx) => lockedCiTask(tx, peer.taskId, sha))).toBeNull();
      const advanced = await peer.db.transaction((tx) => lockedCiTask(tx, peer.taskId, later));
      if (mode === "push") expect(advanced?.pushBranch).toBe("b1");
      if (mode === "branch artifact") expect(advanced?.branches).toHaveLength(1);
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
    },
  );

  it.each(["busy", "missing", "advanced", "retried", "relinked"] as const)(
    "pinned Retry through registered expiry (%s)",
    async (mode) => {
      const { f, cause, links, age, expire, api, status } = await blockedFixture(
        mode === "busy" || mode === "missing" || mode === "relinked",
      );
      const retry = () => api.retry({ causeId: cause.id });
      await age();
      if (mode === "advanced") {
        const a = await f.attempt();
        await writer.query("update task_results set current_attempt_id=null where task_id=$1", [
          f.taskId,
        ]);
        await f.db
          .update(artifacts)
          .set({ refData: { ...f.data, headSha: later } })
          .where(eq(artifacts.id, f.artifactId));
        expect((await f.read()).pendingAttempts).toMatchObject([{ attemptId: a.attemptId }]);
        await expire();
        expect(await links()).toHaveLength(0);
        expect(await f.db.select().from(heads)).toHaveLength(0);
        return;
      }
      if (mode === "relinked") {
        const { forgeAuthorityFailureKey } = await import("@/server/git/forge-retry");
        const appId = randomUUID();
        const lane = await import("@/server/integrations/forge/ci-pinned-links");
        const eligible = lane.pinnedProjectCauses;
        const relink = vi
          .spyOn(lane, "pinnedProjectCauses")
          .mockImplementationOnce(async (...args) => {
            const ids = await eligible(...args);
            expect(ids).toEqual([cause.id]);
            await app("99");
            await writer.query(
              `update account_integrations set config=jsonb_set(config,'{capabilities,permissions}',(config#>'{capabilities,permissions}') || '{"pull_requests":"write","statuses":"read","checks":"read","actions":"read"}'::jsonb) where id='99'`,
            );
            await writer.query(
              "delete from account_integration_projects where account_integration_id=$1",
              [f.baseline.integrationId],
            );
            const key = forgeAuthorityFailureKey(
              (await f.read()).authority,
              "forge_ci_read",
              "readCommitChecks",
            );
            await f.db.insert(externalFailureCauses).values({
              ...cause,
              ...key,
              id: appId,
              credentialKey: "app:99",
              integrationId: "99",
              projectId: null,
            });
            await retry();
            return ids;
          });
        try {
          expect((await status()).failures).toMatchObject([{ id: cause.id }]);
          expect(relink).toHaveBeenCalledOnce();
        } finally {
          relink.mockRestore();
        }
        expect(await links()).toMatchObject([{ cause_id: appId }]);
        expect(f.sends).toEqual(["readCommitChecks"]);
        await age();
        await expire(["external_failure_blocked_work", "forge_ci_head_states"]);
        expect((await status()).failures).toMatchObject([{ id: appId }]);
        expect((await api.listForProject({ projectId: OTHER_PROJECT })).failures).toHaveLength(0);
        await api.retry({ causeId: appId });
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
      } else if (mode === "busy" || mode === "missing") {
        await holder.query("begin");
        try {
          if (mode === "busy")
            await holder.query("select id from tasks where id=$1 for update", [f.taskId]);
          else
            await writer.query(
              "delete from account_integration_projects where account_integration_id=$1",
              [f.baseline.integrationId],
            );
          await retry();
          const obsolete = randomUUID();
          if (mode === "busy") {
            await f.db.insert(heads).values({
              ...(await f.read()),
              id: obsolete,
              headSha: later,
              createdAt: new Date(Date.now() - 24 * 3600000),
            });
            await writer.query(
              "insert into external_failure_blocked_work(cause_id,work_kind,work_id,blocked_at) values ($1,'forge_ci_head_states',$2,clock_timestamp()-interval '24 hours')",
              [cause.id, obsolete],
            );
          }
          await expire(
            mode === "busy" ? undefined : ["external_failure_blocked_work", "forge_ci_head_states"],
          );
          expect(
            await writer.query(
              "select id::text from forge_ci_head_states where id::text=$1 union all select work_id from external_failure_blocked_work where work_id=$1",
              [obsolete],
            ),
          ).toEqual([]);
          const pending = await links();
          expect(pending).toMatchObject([{ cause_id: cause.id }]);
          expect(pending[0]?.unblock_pending_at).toBeTruthy();
          expect(await f.read()).toMatchObject({ id: f.id, dueAt: null });
          if (mode === "missing")
            await writer.query(
              "insert into account_integration_projects(account_id,account_integration_id,project_id) values ($1,$2,$3)",
              [accountId, f.baseline.integrationId, f.projectId],
            );
        } finally {
          await holder.query("rollback");
        }
        const { createExternalFailureUnblockSweepJob } =
          await import("@/server/external-failure/unblock-sweep");
        const job = createExternalFailureUnblockSweepJob(f.db);
        const [item] = await job.claim(f.db, { now: clock, limit: 10 });
        if (!item) throw Error("Missing pending recovery");
        await job.run(item);
      } else await retry();
      const resumed = await f.read();
      expect(resumed).toMatchObject({
        id: f.id,
        dueAt: expect.any(Date) as Date,
        claimToken: null,
        pendingAttempts: [],
      });
      expect(await links()).toEqual([]);
      await expire(["forge_ci_head_states"]);
      expect(await f.read()).toEqual(resumed);
      expect(await f.run()).toMatchObject({ id: f.id, inventoryStatus: "passed" });
      expect(f.sends).toEqual(["readCommitChecks", "readCommitChecks"]);
    },
  );

  it.each(["renewal", "admission"] as const)(
    "pinned restart defers busy inventory %s without settling a partial read",
    async (mode) => {
      const renewal = mode === "renewal";
      const f = await pinnedFixture(renewal ? "gitlab" : "github", { pushOnly: !renewal });
      await writer.query("update forge_ci_head_states set due_at=to_timestamp(1)");
      const scope = await import("@/server/git/remote-credentials");
      const provider = scope.pinnedCiProvider;
      const spy = vi.spyOn(scope, "pinnedCiProvider");
      if (renewal) {
        f.hooks.after = async () => {
          f.hooks.after = undefined;
          await holder.query("begin");
          await holder.query("select id from forge_ci_head_states where id=$1 for update", [f.id]);
        };
      } else {
        const { forgeAuthorityFailureKey } = await import("@/server/git/forge-retry");
        await f.db.insert(externalFailureCauses).values({
          ...forgeAuthorityFailureKey(
            (await f.read()).authority,
            "forge_ci_read",
            "readCommitChecks",
          ),
          id: randomUUID(),
          failureCount: 1,
          firstFailedAt: new Date(),
        });
        spy.mockImplementationOnce(async (...args) => {
          const client = await provider(...args);
          await holder.query("begin");
          await holder.query("select pg_advisory_xact_lock(hashtextextended($1,1163412307))", [
            JSON.stringify(accountId),
          ]);
          return client;
        });
      }
      try {
        await machine().restart();
        expect(spy).toHaveBeenCalled();
        expect(f.sends.filter((x) => x === "readCommitChecks")).toEqual([]);
        expect(await f.read()).toMatchObject({
          inventoryStatus: null,
          retryAttempts: 0,
          claimToken: renewal ? (expect.any(String) as string) : null,
        });
        if (renewal) expect(f.sends[0]).toBe("getPullRequestTarget");
      } finally {
        spy.mockRestore();
        await holder.query("rollback");
      }
      if (renewal)
        await writer.query("update forge_ci_head_states set claim_until=to_timestamp(1)");
      await machine().restart();
      expect(f.sends.filter((x) => x === "readCommitChecks")).toHaveLength(1);
      expect(await f.read()).toMatchObject({ claimToken: null, retryAttempts: 0 });
    },
  );

  it.each(["head", "account", "cause"] as const)(
    "pinned restart keeps a sent response through a %s lock",
    async (lock) => {
      const f = await pinnedFixture("github", { pushOnly: true });
      for (const failure of [false, true]) {
        await f.demand();
        await writer.query("update forge_ci_head_states set due_at=to_timestamp(1)");
        if (failure) f.replies.push(denied);
        f.hooks.after = async () => {
          f.hooks.after = undefined;
          await holder.query("begin");
          if (lock === "head")
            await holder.query("select id from forge_ci_head_states where id=$1 for update", [
              f.id,
            ]);
          else if (lock === "account")
            await holder.query("select id from accounts where id=$1 for update", [accountId]);
          else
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
          if (lock !== "cause" || failure) expect(released).toBe(true);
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
    },
  );

  it.each(["ci", "poll"] as const)(
    "pinned restart restores certified unsent %s without ingress",
    async (lane) => {
      const ci = lane === "ci";
      const f = await pinnedFixture("github", { pushOnly: ci });
      if (ci) await writer.query("update forge_ci_head_states set due_at=to_timestamp(1)");
      else await armFixtureRequest(f);
      const table = ci ? "forge_ci_head_states" : "integration_inbox_deliveries";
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
      expect(f.sends).toEqual([ci ? "readCommitChecks" : "getPullRequest"]);
    },
  );

  it.each(["terminal", "adopt", "displace"] as const)(
    "pinned restart lets a later poll finish before %s settlement",
    async (mode) => {
      const a = await pinnedFixture();
      const b = await pinnedFixture("github", { otherToken: true });
      const firstId = await armFixtureRequest(a),
        secondId = await armFixtureRequest(b);
      await writer.query(
        "update integration_inbox set created_at=to_timestamp(1) where task_id=$1",
        [a.taskId],
      );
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
        b.hooks.closed = initial && mode === "terminal";
        b.hooks.advance = initial && mode !== "terminal" ? later : undefined;
        if (!initial) return;
        await holder.query("begin");
        if (mode === "terminal")
          await holder.query("select id from projects where id=$1 for update", [a.projectId]);
        else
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
        if (mode !== "terminal") {
          expect(old?.status).toBe("settled");
          expect(await a.pr()).toMatchObject({ headSha: later });
          if (mode === "displace")
            await b.db
              .update(artifacts)
              .set({ refData: { ...a.data, headSha: "e".repeat(40) } })
              .where(eq(artifacts.id, a.artifactId));
        } else expect(old?.claimToken).not.toBeNull();
      } finally {
        await holder.query("rollback");
        retry.release();
        await pending.finally(() => {
          spy.mockRestore();
          pause.mockRestore();
        });
      }
      expect(b.sends).toEqual(["getPullRequest", "getPullRequest"]);
      expect(await b.db.select().from(heads).where(eq(heads.headSha, later))).toHaveLength(
        mode === "adopt" ? 1 : 0,
      );
      if (mode === "terminal")
        expect(
          await writer.query("select id from provider_event_receipts where task_id=$1", [a.taskId]),
        ).toHaveLength(1);
    },
  );

  it.each(["ci", "poll"] as const)(
    "pinned restart never reclaims %s across a committed deletion clock",
    async (lane) => {
      const ci = lane === "ci";
      const f = await pinnedFixture("github", { pushOnly: ci });
      if (ci) await writer.query("update forge_ci_head_states set due_at=to_timestamp(1)");
      else await armFixtureRequest(f);
      const table = ci ? "forge_ci_head_states" : "integration_inbox_deliveries";
      const read = () =>
        writer.query(`select claim_token,claim_until,due_at,retry_attempts from ${table}`);
      const scope = await import("@/server/git/remote-credentials");
      const actual = scope.pinnedCiProvider;
      for (const account of [false, true]) {
        for (const phase of ["authority", "unsent", "sent"]) {
          await writer.query("update projects set canvas_deletion_started_at=null where id=$1", [
            f.projectId,
          ]);
          await writer.query("update accounts set deletion_started_at=null where id=$1", [
            accountId,
          ]);
          let captured: Awaited<ReturnType<typeof read>> = [];
          const remove = async () => {
            captured = await read();
            if (account)
              await writer.query(
                "update accounts set deletion_started_at=clock_timestamp() where id=$1",
                [accountId],
              );
            else
              await writer.query(
                "update projects set canvas_deletion_started_at=clock_timestamp() where id=$1",
                [f.projectId],
              );
          };
          const before = f.sends.length;
          const spy = vi.spyOn(scope, "pinnedCiProvider").mockImplementation(async (...args) => {
            if (phase === "authority") await remove();
            return actual(...args);
          });
          f.hooks.before = phase === "unsent" ? remove : undefined;
          f.hooks.after = phase === "sent" ? remove : undefined;
          try {
            await machine().restart();
          } finally {
            spy.mockRestore();
          }
          expect(captured, phase).toMatchObject([
            { claim_token: expect.any(String) as string, due_at: null },
          ]);
          expect(await read()).toEqual(captured);
          await writer.query(`update ${table} set claim_until=to_timestamp(1)`);
          const expired = await read();
          await machine().restart();
          expect(await read()).toEqual(expired);
          expect(f.sends).toHaveLength(before + Number(phase === "sent"));
        }
      }
    },
  );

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
    const { row: pat } = await snapshot(integrationId);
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
      const { dueAt, retryNotBefore } = await read();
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

  it.each(["github", "gitlab"] as const)(
    "pinned CI %s recovers missing hooks on B after switching to A",
    async (provider) => {
      const f = await pinnedFixture(provider);
      const a = await f.attempt();
      expect(await a.ready()).toBe(false);
      expect(await f.run()).toMatchObject({
        inventoryStatus: "passed",
        generation: 1,
        dueAt: null,
      });
      expect(await f.pr()).toMatchObject({ ci_build: "success" });
      expect(await f.pr(f.sibling)).not.toHaveProperty("ci_build");
      expect(
        await f.db.transaction((tx) =>
          demandPinnedCi(tx, { taskId: f.taskId, sha, artifactId: f.sibling }),
        ),
      ).toBe(false);
      expect(await a.ready()).toBe(true);
      expect(
        await f.db.transaction((tx) =>
          readPinnedArtifactCi(tx, {
            taskId: f.taskId,
            artifactId: f.artifactId,
            sha,
            anchor: new Date(0),
            now: clock,
          }),
        ),
      ).toBe(true);
      expect(await f.db.select().from(integrationInboxDeliveries)).toHaveLength(0);
      await f.db.update(resultAttemptPublications).set({ providerPullRequestId: "502" });
      expect(await a.ready()).toBe(false);
      await f.db.delete(resultAttemptPublications);
      expect(await a.ready()).toBe(false);
    },
  );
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

  async function snapshot(id: string) {
    const [row] = await writer.db
      .select()
      .from(accountIntegrations)
      .where(eq(accountIntegrations.id, id));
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
    const { row } = await snapshot(integrationId);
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

  it.each([undefined, "write_denied", "public_write_unverified"] as const)(
    "rejects a late refresh (%s) after token replacement without altering the winner",
    async (denial) => {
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
        denial,
      );
    },
  );

  it.each(["refresh", "edit", "grants"] as const)(
    "rejects a refresh overtaken by a committed %s",
    async (winnerKind) => {
      const baseline = await create();
      const before = await snapshot(baseline.integrationId);
      await withPendingRefresh(baseline, async (finishProof, refresh) => {
        if (winnerKind === "refresh") {
          await refreshGitPat(writer.db, baseline);
        } else if (winnerKind === "edit") {
          await editGitPatRepositories(writer.db, { ...baseline, repoUrls: [REPO, OTHER_REPO] });
        } else {
          await setGitPatAccess(writer.db, {
            ...baseline,
            access: { mode: "selected_projects", projectIds: [] },
          });
        }
        const winner = await snapshot(baseline.integrationId);
        if (winnerKind === "grants") {
          expect(winner.grants).toEqual([]);
          expect(winner.row?.accessRevision).toBe(baseline.accessRevision + 1);
        } else if (winnerKind === "edit") {
          expect(winner.row?.coverage).toEqual([
            expect.objectContaining({ forgeRepoId: "41" }),
            expect.objectContaining({ forgeRepoId: "42" }),
          ]);
        } else {
          expect(gitPatConfigSchema.parse(winner.row?.config).refreshSeq).toBe(
            gitPatConfigSchema.parse(before.row?.config).refreshSeq + 1,
          );
        }
        finishProof();
        await expect(refresh).rejects.toMatchObject(conflict);
        expect(await snapshot(baseline.integrationId)).toEqual(winner);
      });
    },
  );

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

  it("does not settle a definitive denial after account deletion starts", async () => {
    const baseline = await create();
    await withPendingRefresh(
      baseline,
      async (finishProof, refresh) => {
        await writer.db
          .update(accounts)
          .set({ deletionStartedAt: new Date() })
          .where(eq(accounts.id, accountId));
        const deleting = await snapshot(baseline.integrationId);
        finishProof();
        await expect(refresh).rejects.toThrow();
        expect(await snapshot(baseline.integrationId)).toEqual(deleting);
      },
      "write_denied",
    );
  });

  it.each([false, true])(
    "rejects a proof from a rotated key (slot resealed: %s)",
    async (reseal) => {
      const baseline = await create();
      const before = await snapshot(baseline.integrationId);
      await withPendingRefresh(baseline, async (finishProof, refresh) => {
        const broker = new LocalKbsBroker(writer.db);
        const key = await writer.db.transaction((tx) => broker.rotateAccountKey(tx, accountId));
        expect(key.kid).not.toBe(before.secret?.kid);
        if (reseal) {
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
    },
  );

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
        readEligibleAccountPats(writer.db, {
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
    return readEligibleAccountPats(reader.db, {
      accountId,
      projectId: PROJECT,
      provider: "gitlab",
      origin: GITLAB_ORIGIN,
      forgeRepoId,
    });
  }

  async function migratedPat(projectId: string) {
    const { db } = writer;
    const owner = { accountId, projectId };
    const repository = repositoryCoordinates(GITLAB_REPO);
    await db.insert(projectGitRemotes).values({
      ...owner,
      ...repository,
      id: legacyOriginId(owner),
      name: "origin",
      isDefault: true,
      state: "attached",
      defaultBranch: "main",
      forgeRepoId: "41",
    });
    const stored = await seedMigratedPat(db, owner, GITLAB_REPO, await sign(TOKEN, GITLAB_ORIGIN));
    const witness = {
      ...owner,
      provider: repository.gitProvider,
      repoUrl: repository.repoUrl,
      forgeRepoId: "41",
      secretId: stored.secretId,
      secretUpdatedAt: stored.secretUpdatedAt,
    };
    const original = await originalPatAuthority(db, witness);
    if (!original) throw new Error("Missing migrated PAT");
    const { integrationId } = original;
    const admin = {
      accountId,
      actorUserId,
      integrationId,
      lifecycleRevision: 0,
      accessRevision: 0,
    };
    return { admin, witness, original, stored };
  }

  async function migratedPatPollFixture(coverage: "undated" | "refreshed") {
    const { db } = writer;
    const { taskId, projectId } = await scaffoldTask(db, {
      accountId,
      userId: actorUserId,
      withWorker: false,
      repository: false,
    });
    const { admin, original } = await migratedPat(projectId);
    if (coverage === "refreshed") {
      await refreshGitPat(db, admin);
      const { row } = await snapshot(admin.integrationId);
      if (!row) throw Error("missing original PAT");
      expect(gitPatCoverageSchema.parse(row.coverage)[0]?.verifiedAt).toEqual(expect.any(String));
      admin.lifecycleRevision = row.lifecycleRevision;
      await setGitPatAccess(db, { ...admin, access: { mode: "all_projects" } });
    }
    const { remoteId } = original;
    const { consumeRemoteHookChanges } = await import("@/server/git/remote-hook-jobs");
    const { observeRemoteAutomationAnchor } = await import("@/server/git/remote-connection");
    const { admitEvidence } = await import("@/server/integrations/forge/ci-demand");
    const readerFor = () => observeRemoteAutomationAnchor(db, { accountId, projectId, remoteId });
    await db.update(tasks).set({ remoteId, baseBranch: "main" }).where(eq(tasks.id, taskId));
    const artifactId = randomUUID();
    await db.insert(artifacts).values({
      id: artifactId,
      taskId,
      projectId,
      type: "pr",
      seq: 1,
      prUrl: GITLAB_REPO + "/-/merge_requests/7",
      prNumber: 7,
      refData: {
        headSha: sha,
        headBranch: "b1",
        providerTargetBranch: "main",
        providerId: "501",
        repository: { provider: "gitlab", host: new URL(GITLAB_REPO).host, forgeRepoId: "41" },
      },
    });
    expect(await readerFor()).toMatchObject({ integrationId: admin.integrationId });
    expect(await db.transaction((tx) => admitEvidence(tx, { taskId, artifactId, sha }))).toBe(true);
    const deadlines = () =>
      writer.query(
        `select h.due_at is not null ci,d.due_at is not null poll
       from integration_inbox i join integration_inbox_deliveries d on d.inbox_id=i.id
       join forge_ci_head_states h on h.head_sha=i.payload->>'sha' and h.account_id=i.account_id
       where i.task_id=$1 and i.connection_key='forge_machine:request:v1' and d.status='pending'`,
        [taskId],
      );
    const consume = () => consumeRemoteHookChanges(db, 100);
    return { admin, db, projectId, remoteId, readerFor, deadlines, consume };
  }

  it("bounded Forge restores refreshed original PAT priority after All leaves two ambiguous readers", async () => {
    const { admin, db, projectId, remoteId, readerFor, deadlines, consume } =
      await migratedPatPollFixture("refreshed");
    await consume();
    expect(await deadlines()).toEqual([{ ci: true, poll: true }]);
    await createGitPat(db, {
      accountId,
      actorUserId,
      gitProvider: "gitlab",
      repoUrls: [GITLAB_REPO],
      token: await sign(REPLACEMENT, GITLAB_ORIGIN),
      access: { mode: "selected_projects", projectIds: [projectId] },
    });
    expect(await readerFor()).toBeNull();
    expect(await consume()).toBe(1);
    expect(await deadlines()).toEqual([{ ci: false, poll: false }]);
    await setGitPatAccess(db, {
      ...admin,
      accessRevision: 1,
      access: { mode: "selected_projects", projectIds: [projectId] },
    });
    expect(
      await writer.query(
        "select kind from integration_change_events where integration_id=$1 and consumed_at is null",
        [admin.integrationId],
      ),
    ).toEqual([{ kind: "access_changed:v1:" + JSON.stringify([remoteId]) }]);
    expect(await consume()).toBe(1);
    expect(await readerFor()).toMatchObject({ integrationId: admin.integrationId });
    expect(await deadlines()).toEqual([{ ci: true, poll: true }]);
  });

  it("bounded Forge restores only the original undated PAT attachment on All to Selected", async () => {
    const { admin, db, projectId, readerFor, deadlines, consume } =
      await migratedPatPollFixture("undated");
    const sibling = await pinnedFixture("gitlab", { otherToken: true, head: later, mr: 8 });
    const siblingPoll = await armFixtureRequest(sibling, later);
    await consume();
    expect(await deadlines()).toEqual([{ ci: true, poll: true }]);
    await holder.query("begin");
    try {
      await holder.query("select id from forge_ci_head_states where id=$1 for update", [
        sibling.id,
      ]);
      await holder.query("select id from integration_inbox_deliveries where id=$1 for update", [
        siblingPoll,
      ]);
      await setGitPatAccess(db, { ...admin, access: { mode: "all_projects" } });
      expect(await readerFor()).toBeNull();
      expect(await consume()).toBe(1);
      expect(await deadlines()).toEqual([{ ci: false, poll: false }]);
      await setGitPatAccess(db, {
        ...admin,
        accessRevision: 1,
        access: { mode: "selected_projects", projectIds: [projectId] },
      });
      expect(await consume()).toBe(1);
      expect(await deadlines()).toEqual([{ ci: true, poll: true }]);
      expect(await readerFor()).toMatchObject({ integrationId: admin.integrationId });
      expect((await snapshot(admin.integrationId)).grants).toEqual([{ projectId }]);
    } finally {
      await holder.query("rollback");
    }
  });

  it("refreshes migrated coverage without widening grants and fences legacy witnesses on replacement", async () => {
    const { db } = writer;
    const projectId = PROJECT;
    const { admin, witness, original, stored } = await migratedPat(projectId);
    const { integrationId } = original;
    await refreshGitPat(db, admin);
    expect(await originalPatAuthority(db, witness)).toEqual(original);
    expect(await gitlabCandidates("41")).toMatchObject([
      { secretUpdatedAt: stored.stamp, expiresAt: null },
    ]);
    await replaceGitPat(db, {
      ...admin,
      lifecycleRevision: 1,
      token: await sign(REPLACEMENT, GITLAB_ORIGIN),
    });
    expect(await originalPatAuthority(db, witness)).toBeNull();
    expect(await gitlabCandidates("41")).toHaveLength(1);
    expect((await snapshot(integrationId)).grants).toEqual([{ projectId }]);
  });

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
      expect.objectContaining({ integrationId: baseline.integrationId, expiresAt: tokenExpiry }),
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
              expiresAt: tokenExpiry,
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

  it("cannot use stale GitLab renewal evidence to reinstate expired membership coverage", async () => {
    const now = Date.now();
    const expiry = now + 60 * 60_000;
    const deadline = new Date(expiry).toISOString();
    const tokenExpiry = new Date(expiry + 60 * 60_000).toISOString();
    const moveClock = await installReadClock(now);
    expiresAt = tokenExpiry;
    const baseline = await create("gitlab");
    // The parked response attests no deadline; a fresher refresh learns a deadline.
    await withPendingRefresh(
      baseline,
      async (finishProof, refresh) => {
        membershipExpiresAt = deadline;
        await refreshGitPat(writer.db, baseline);
        const winner = await snapshot(baseline.integrationId);
        expect(winner.row?.coverage).toEqual([
          expect.objectContaining({ forgeRepoId: "41", membershipExpiresAt: deadline }),
          expect.objectContaining({ forgeRepoId: "42", membershipExpiresAt: null }),
        ]);
        expect(await gitlabCandidates("41")).toEqual([
          expect.objectContaining({ integrationId: baseline.integrationId, expiresAt: deadline }),
        ]);
        await moveClock(expiry);
        expect(await gitlabCandidates("41")).toEqual([]);
        finishProof();
        await expect(refresh).rejects.toMatchObject(conflict);
        expect(await snapshot(baseline.integrationId)).toEqual(winner);
        expect(await gitlabCandidates("41")).toEqual([]);
        expect(await gitlabCandidates("42")).toEqual([
          expect.objectContaining({
            integrationId: baseline.integrationId,
            expiresAt: tokenExpiry,
          }),
        ]);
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

  it("returns old grants and old revisions together and refuses a stale save", async () => {
    const baseline = await create();
    const { integrationId } = baseline;
    await attach(PROJECT);
    const detail = await raceSnapshotRead(
      () => getAccountGitPat(reader.db, { accountId, actorUserId, integrationId }),
      async () => {
        await holder.query(
          "DELETE FROM account_integration_projects WHERE account_integration_id = $1",
          [integrationId],
        );
        await holder.query(
          "UPDATE account_integrations SET access_revision = access_revision + 1 WHERE id = $1",
          [integrationId],
        );
      },
    );
    expect(detail).toMatchObject({
      accessMode: "selected_projects",
      grantedProjectIds: [PROJECT],
      lifecycleRevision: baseline.lifecycleRevision,
      accessRevision: baseline.accessRevision,
      impact: [expect.objectContaining({ projectId: PROJECT })],
    });
    await expect(
      setGitPatAccess(reader.db, {
        accountId,
        actorUserId,
        integrationId,
        lifecycleRevision: detail.lifecycleRevision,
        accessRevision: detail.accessRevision,
        access: { mode: "selected_projects", projectIds: detail.grantedProjectIds },
      }),
    ).rejects.toMatchObject(conflict);
    expect(
      await getAccountGitPat(reader.db, { accountId, actorUserId, integrationId }),
    ).toMatchObject({
      grantedProjectIds: [],
      impact: [],
      accessRevision: baseline.accessRevision + 1,
    });
  });

  it.each(["detail", "impact"] as const)(
    "does not expose new private %s to a demoted admin using an older snapshot",
    async (projection) => {
      const { integrationId } = await create();
      await attach(PROJECT);
      await attach(OTHER_PROJECT);
      const input = { accountId, actorUserId, integrationId };
      const read =
        projection === "detail"
          ? async () => (await getAccountGitPat(reader.db, input)).impact
          : async () => (await previewAccountGitPatImpact(reader.db, input)).current;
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
    },
  );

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

  it.each(["member", "progress"] as const)(
    "refuses socket dispatch when %s changes during App mint",
    async (fence) => {
      await setupAppProbe();
      const mint = vi
        .spyOn(getForgeTokenMinter(), "mintInstallationToken")
        .mockImplementation(async () => {
          if (fence === "member")
            await writer.db.delete(members).where(eq(members.userId, actorUserId));
          else await writer.db.update(onboardingProgress).set({ revision: 3 });
          return {
            token: "installation-test",
            expiresAt: new Date(Date.now() + 3600000),
            permissions: { metadata: "read", contents: "write", workflows: "write" },
            repositoryIds: [41],
            repositorySelection: "selected" as const,
          };
        });
      try {
        const api = remoteApi();
        const request = { accountId, repoUrl: REPO };
        await expect(
          fence === "member"
            ? api.probe(request)
            : api.probeOnboarding({ ...request, revision: 2, step: "git" }),
        ).rejects.toThrow();
        expect(mint).toHaveBeenCalled();
        expect(probesSent).toBe(0);
      } finally {
        mint.mockRestore();
      }
    },
  );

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

  it.each(["git", "ordinary"] as const)(
    "rejects an automatic %s preview expiring at final admission",
    async (stage) => {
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
      const operation =
        stage === "git"
          ? api.probeOnboarding({ ...request, revision: 2, step: "git" })
          : api.probe(request);
      try {
        await awaitGateBeforeSettle(gate, operation, "App probe");
        await holder.db.transaction(async (tx) => {
          if (stage === "git") await tx.select().from(onboardingProgress).for("update");
          else await tx.select().from(members).for("update");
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
    },
  );

  it("publishes the chosen first-run PAT under a unique App but rolls back a native tie", async () => {
    vi.stubEnv("UNC_E2E_REAL_GIT", "1");
    try {
      await writer.db.update(members).set({ role: "owner" });
      await app("82");
      const api = remoteApi();
      const draft = onboardingDraftSchema.parse({ source: "pat", repoUrl: REPO });
      await writer.db.insert(onboardingProgress).values({
        accountId,
        userId: actorUserId,
        step: "git",
        revision: 2,
        draft,
        sources: { github: true, gitlab: false, pat: true },
      });
      const gitToken = await sign(TOKEN);
      const request = { accountId, repoUrl: REPO, gitToken };
      const git = await api.probeOnboarding({ ...request, step: "git", revision: 2 });
      await writer.db.update(onboardingProgress).set({ step: "project", revision: 3 });
      const preview = await api.probeOnboarding({ ...request, step: "project", revision: 3 });
      expect(preview).toEqual(git);
      const save = { accountId, gitToken, preview, revision: 3, slug: "chosen-pat" };
      await app("83");
      await expect(api.createOnboarding(save)).rejects.toMatchObject({ code: "CONFLICT" });
      expect(
        await writer.query("select id from account_integrations where provider='git_pat'"),
      ).toEqual([]);
      expect(await writer.query("select id from projects where slug='chosen-pat'")).toEqual([]);
      expect((await writer.db.select().from(onboardingProgress))[0]?.completedAt).toBeNull();
      await writer.db.delete(accountIntegrations).where(eq(accountIntegrations.id, "83"));
      const { id } = await api.createOnboarding(save);
      const [pat] = await writer.db
        .select()
        .from(accountIntegrations)
        .where(eq(accountIntegrations.provider, "git_pat"));
      if (!pat) throw new Error("Missing first-run PAT");
      expect(pat).toMatchObject({
        accessMode: "selected_projects",
        coverage: [{ repoUrl: REPO, forgeRepoId: "41" }],
      });
      const published = await snapshot(pat.id);
      expect(published.grants).toEqual([{ projectId: id }]);
      expect(published.secret).toBeDefined();
      expect((await api.get({ accountId, projectId: id })).remotes).toMatchObject([
        { connection: { kind: "github_app", integrationId: "82" } },
      ]);
      expect((await writer.db.select().from(onboardingProgress))[0]?.completedAt).toBeTruthy();
    } finally {
      vi.unstubAllEnvs();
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

  it.each(["member", "project", "account"] as const)(
    "rechecks %s admission under lock after preflight",
    async (fence) => {
      const ref = await attachRemote();
      const api = remoteApi();
      const edit = { ...ref, version: (await api.get({ accountId, projectId: PROJECT })).version };
      expect(await api.removalPreflight(edit)).toEqual({ blockers: [], retirement: null });
      const operation = await holder.db.transaction(async (tx) => {
        if (fence === "member") await tx.delete(members).where(eq(members.userId, actorUserId));
        if (fence === "project")
          await tx
            .update(projects)
            .set({ canvasDeletionStartedAt: new Date() })
            .where(eq(projects.id, PROJECT));
        if (fence === "account")
          await tx
            .update(accounts)
            .set({ deletionStartedAt: new Date() })
            .where(eq(accounts.id, accountId));
        const pending = api.remove(edit);
        expect(await env.waitUntilBlocked(reader, { operation: pending })).toContain(holder.pid);
        return { pending };
      });
      await expect(operation.pending).rejects.toThrow();
      expect(await writer.query("select state from project_git_remotes")).toEqual([
        { state: "attached" },
      ]);
    },
  );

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

  it("blocks retirement and identity reuse on a retained Slack root without a subscription", async () => {
    await createGitPat(writer.db, {
      accountId,
      actorUserId,
      gitProvider: "github",
      repoUrls: [REPO],
      token: await sign(TOKEN),
      access: { mode: "all_projects" },
    });
    const api = remoteApi();
    const preview = await api.probe({ accountId, repoUrl: REPO });
    const { id: projectId } = await api.createForAccount({ accountId, slug: "root", preview });
    const target = { accountId, projectId };
    const { defaultRemoteId: remoteId, version } = await api.get(target);
    if (!remoteId) throw new Error("Missing origin");
    const edit = { ...target, version, remoteId };
    await writer.query(
      `update task_states set phase='closed', outcome='abandoned', closure_cause='user', finished_at=now()
       where task_id in (select id from tasks where remote_id=$1)`,
      [remoteId],
    );
    expect(await api.removalPreflight(edit)).toEqual({ blockers: [], retirement: null });
    await writer.query(
      `with channel as (
        insert into task_channels(task_id, provider, kind, logical_key, coordinates)
        select id, 'slack', 'thread', 'thread', '{}' from tasks where remote_id=$1 limit 1
        returning id, task_id
      )
      insert into integration_outbox(account_id,project_id,task_id,channel_id,destination,op,payload,
        idempotency_key,marker,root_generation,status)
      select $2,$3,task_id,id,'{"provider":"slack"}','create_root','{}','root','root',0,'unconfirmed' from channel`,
      [remoteId, accountId, projectId],
    );
    expect((await api.removalPreflight(edit)).blockers).toContainEqual(
      expect.stringMatching(/pending task/),
    );
    await expect(api.remove(edit)).rejects.toThrow(/pending task/);
    await writer.query("update integration_outbox set status='sent' where idempotency_key='root'");
    await api.remove(edit);
    const add = { ...target, version: (await api.get(target)).version, preview };
    await writer.query(
      `insert into integration_outbox(account_id,project_id,task_id,channel_id,destination,op,payload,
        idempotency_key,marker,root_generation,status)
       select account_id,project_id,task_id,channel_id,destination,op,payload,'retry','retry',1,'unconfirmed'
       from integration_outbox where idempotency_key='root'`,
    );
    await expect(api.add(add)).rejects.toThrow(/pending task/);
    await writer.query(
      "update integration_outbox set resolution='dismissed' where idempotency_key='retry'",
    );
    expect((await api.add(add)).remoteId).not.toBe(remoteId);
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
  it.each(["grants", "slot", "actor", "wrong-route"] as const)(
    "fences PAT replacement observations independently: %s",
    async (change) => {
      const pat = await create();
      const remote = await attachRemote();
      await withPendingRefresh(
        pat,
        async (finish, running) => {
          if (change === "grants")
            await setGitPatAccess(writer.db, {
              ...pat,
              access: { mode: "selected_projects", projectIds: [] },
            });
          if (change === "slot")
            await replaceGitPat(writer.db, { ...pat, token: await sign(REPLACEMENT) });
          if (change === "actor")
            await writer.db
              .update(members)
              .set({ role: "member" })
              .where(eq(members.userId, actorUserId));
          finish();
          await expect(running).rejects.toMatchObject(
            change === "actor"
              ? forbidden
              : change === "wrong-route"
                ? { message: "repository_identity_mismatch" }
                : conflict,
          );
          if (change === "grants") {
            const current = await snapshot(pat.integrationId);
            if (!current.row) throw new Error("Missing PAT");
            await removeGitPat(writer.db, {
              ...pat,
              accessRevision: current.row.accessRevision,
            });
          }
          const row = await readProjectRemote(writer.db, { ...remote, id: remote.remoteId });
          expect(row?.repositoryConflictRevision).toEqual(
            change === "grants" ? expect.any(String) : null,
          );
        },
        {
          denied: "repository_identity_mismatch",
          repositoryObservation: {
            gitProvider: "github",
            repoUrl: change === "wrong-route" ? OTHER_REPO : REPO,
            repoId: "43",
          },
        },
      );
    },
  );
  it.each([
    ["github", "cleanup-unsent"],
    ["gitlab", "cleanup-unsent"],
    ["github", "cleanup-possible"],
    ["gitlab", "cleanup-possible"],
    ["github", "cleanup-late"],
    ["gitlab", "cleanup-late"],
    ["github", "archive-absent"],
    ["gitlab", "archive-absent"],
    ["github", "archive-reserved"],
    ["gitlab", "archive-reserved"],
    ["github", "archive-wins"],
    ["gitlab", "archive-wins"],
    ["github", "older-archive"],
    ["gitlab", "older-archive"],
    ["github", "lineage"],
    ["gitlab", "lineage"],
    ["github", "negative"],
    ["gitlab", "negative"],
    ["github", "poll-repair"],
    ["github", "poll-binding"],
    ["gitlab", "poll-repair"],
    ["github", "journal-archive"],
    ["gitlab", "journal-archive"],
    ["github", "linked-archive"],
    ["gitlab", "linked-archive"],
    ["github", "linked-other"],
    ["gitlab", "linked-other"],
    ["github", "member"],
    ["gitlab", "member"],
    ["gitlab", "legacy-next"],
    ["github", "rollover-possible"],
    ["gitlab", "rollover-possible"],
    ["github", "rollover-archive"],
    ["gitlab", "rollover-archive"],
    ["github", "review-adopt"],
    ["gitlab", "review-adopt"],
    ["github", "review-lookup"],
    ["gitlab", "review-lookup"],
    ["github", "review-unsent"],
    ["gitlab", "review-unsent"],
    ["github", "review-lost"],
    ["gitlab", "review-lost"],
    ["github", "review-stale"],
    ["gitlab", "review-stale"],
    ["github", "review-reuse-same"],
    ["gitlab", "review-reuse-same"],
    ["github", "review-reuse-other"],
    ["gitlab", "review-reuse-other"],
    ["github", "review-unlinked"],
    ["gitlab", "review-unlinked"],
    ["github", "review-refresh"],
    ["gitlab", "review-refresh"],
    ["github", "rollover-only"],
    ["gitlab", "rollover-only"],
    ["github", "rollover-scalar"],
    ["gitlab", "rollover-scalar"],
    ["github", "converted-landing"],
    ["github", "converted-retry"],
    ["github", "converted-manual"],
    ["github", "converted-reset-before-manual"],
    ["github", "converted-reset-before-late-manual"],
    ["github", "converted-reset-before-late-auto"],
    ["github", "converted-reset-before-late-unsent"],
    ["github", "converted-reset-before-retry"],
    ["github", "converted-reset-before-unsent"],
    ["github", "converted-reset-after-manual"],
    ["github", "converted-reset-after-retry"],
    ["github", "converted-reset-after-unsent"],
    ["github", "converted-reset-unproved"],
    ["github", "converted-reissue"],
    ["github", "converted-unsent"],
    ["github", "converted-refunded"],
    ["github", "converted-uncertain"],
    ["github", "converted-backoff"],
    ["github", "journey-ssh"],
    ["gitlab", "journey-ssh"],
    ["github", "journey-auto"],
    ["gitlab", "journey-auto"],
    ["github", "journey-manual"],
    ["gitlab", "journey-manual"],
    ["github", "reached-release"],
    ["gitlab", "reached-release"],
    ["github", "reached-blocked"],
    ["gitlab", "reached-blocked"],
    ["github", "reached-possible"],
    ["gitlab", "reached-possible"],
    ["github", "reached-reserved"],
    ["gitlab", "reached-reserved"],
    ["github", "reached-stale"],
    ["gitlab", "reached-stale"],
    ["github", "reached-empty"],
    ["gitlab", "reached-empty"],
    ["github", "linked-result"],
    ["gitlab", "linked-result"],
    ["gitlab", "linked-result-migrated"],
    ["gitlab", "linked-result-shared"],
    ["gitlab", "linked-result-delivery"],
    ["gitlab", "linked-result-started"],
    ["gitlab", "linked-result-dropped"],
    ["gitlab", "linked-result-movement"],
    ["gitlab", "linked-result-replaced"],
    ["github", "result-first"],
    ["gitlab", "result-first"],
    ["github", "pat-takeover"],
    ["gitlab", "pat-takeover"],
    ["gitlab", "retry-443"],
    ["gitlab", "retry-80"],
    ["github", "linked-create-block"],
    ["gitlab", "linked-create-block"],
    ["github", "recover"],
    ["gitlab", "recover"],
    ["github", "terminal"],
    ["gitlab", "terminal"],
    ["github", "goal"],
    ["gitlab", "goal-lost"],
    ["github", "goal-at-push"],
    ["gitlab", "goal-at-push"],
    ["github", "goal-at-result"],
    ["gitlab", "goal-at-result"],
    ["github", "goal-at-settlement"],
    ["github", "preflight-push"],
    ["gitlab", "preflight-result"],
    ["github", "resumed"],
    ["github", "resumed-landed"],
    ["github", "empty-push"],
    ["gitlab", "empty-result"],
    ["gitlab", "empty-settled"],
    ["github", "failure-push"],
    ["gitlab", "failure-result"],
    ["github", "failure-settled"],
    ["github", "failure-control"],
    ["github", "failure-busy-control"],
    ["github", "failure-busy-push"],
    ["gitlab", "failure-busy-result"],
    ["github", "ssh-stale"],
    ["github", "adopt"],
    ["github", "journal-adopt"],
    ["gitlab", "journal-adopt"],
    ["gitlab", "journal-adopt-result"],
    ["gitlab", "journal-adopt-publishing"],
    ["gitlab", "journal-adopt-failure"],
    ["github", "legacy"],
    ["gitlab", "http-ack"],
    ["gitlab", "refusal"],
    ["github", "no-commits"],
    ["github", "mixed-validation"],
    ["github", "secret_unavailable"],
    ["gitlab", "redaction_capacity_exceeded"],
    ["github", "drain"],
    ["gitlab", "revoked"],
    ["github", "moved"],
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
      const binding = scenario === "poll-binding";
      const poll = binding || scenario === "poll-repair";
      const older = ancestry || scenario === "older-archive" || binding;
      const inspections: string[] = [];
      const rollover = scenario.startsWith("rollover-"),
        scalar = scenario === "rollover-scalar";
      const adopt = scenario === "legacy-next";
      const reviews = scenario === "rollover-only" || scenario.startsWith("review-");
      const linkedBlock = scenario === "linked-create-block";
      const portRetry = scenario === "retry-443" || scenario === "retry-80";
      const port =
        scenario === "retry-80" ||
        scenario === "http-ack" ||
        adopt ||
        (!gh && (scenario === "terminal" || scenario === "journal-adopt"));
      const repoUrl = gh
        ? REPO
        : port || scalar
          ? "http://gitlab.example:80/team/subgroup/app"
          : scenario === "retry-443"
            ? "http://gitlab.example:443/team/subgroup/app"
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
      const resetAfter = scenario.startsWith("converted-reset-after");
      const unproved = scenario === "converted-reset-unproved";
      const manual = landed && scenario.endsWith("-manual");
      const backoff = scenario === "converted-backoff";
      const retryLanding = (landed && scenario.endsWith("-retry")) || backoff;
      const uncertain = scenario === "converted-uncertain";
      const frozen = scenario === "converted-refunded" || uncertain;
      const reserved = (landed && scenario.endsWith("-unsent")) || frozen;
      const ssh =
        scenario === "review-lost" ||
        scenario === "journey-ssh" ||
        scenario === "race" ||
        scenario === "ssh-stale" ||
        scenario === "goal-lost";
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
      if (
        scenario === "resumed-landed" ||
        scenario.startsWith("linked-result") ||
        poll ||
        (scalar && !gh)
      )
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
        const baseBranch = journey
          ? "stable/v2"
          : landed && scenario !== "converted-landing"
            ? "maintenance/v1"
            : "main";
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
          if (!unproved) {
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
        const checkoutGeneration =
          resetBefore || unproved ? await reset() : agent.executionGeneration;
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
        const firstId = source.pushRequestId;
        if (retryLanding) source.pushRequestId = retryPushId(effect.id, 1);
        const launch = {
          pushId: source.pushRequestId,
          ...(retryLanding ? { autoRetry: 1, retryOf: firstId } : {}),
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
        const reissued = scenario === "converted-reissue";
        if (reissued)
          source.pushRequestId = derivedWireCommandId(`git-push-user-reissue:${firstId}`);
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
        if (retryLanding || reissued)
          await db.insert(gitPushRequests).values({
            ...pushReservation,
            id: firstId,
            state: "failed",
            completedAt: new Date(),
            errorClass: reissued ? "credential_expired" : "transient",
          });
        if (resetAfter && retryLanding) await reset();
        if (!backoff && !late && !resumed)
          await db.insert(gitPushRequests).values({
            ...pushReservation,
            ...(reissued
              ? { credentialReissueOf: firstId, credentialReissueReason: "auth" as const }
              : {}),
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
        if (resetAfter && !retryLanding) await reset();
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
        const unlinked = [
          "review-unlinked",
          "review-adopt",
          "review-lookup",
          "review-unsent",
        ].includes(scenario);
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
          await db
            .insert(credentialAccounts)
            .values(
              [actorUserId, secondUser]
                .map(actorLink)
                .filter((row) => !unlinked || row.userId === secondUser),
            );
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
            if (
              scenario === "cleanup-unsent" ||
              scenario === "archive-reserved" ||
              scenario === "archive-wins"
            ) {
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
            if (scenario === "revoked") await rotate();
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
        let siblingFailure = 19;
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
              if (scenario === "review-lookup" && frames === 1) return;
              return { ...ack, result: { ok: true, value: preflight ? [status] : [] } };
            case "createPullRequest":
              expect(op).toMatchObject({
                headBranch: status.headBranch,
                baseBranch,
                expectedHeadSha: status.headSha,
              });
              creates++;
              if (scenario === "review-unsent" && creates === 1)
                return { ...ack, accepted: false, error: "secret_unavailable" };
              if (
                creates === 1 &&
                (scenario === "secret_unavailable" || scenario === "redaction_capacity_exceeded")
              )
                return {
                  ...ack,
                  accepted: false,
                  error: scenario,
                  errorCode: scenario === "secret_unavailable" ? undefined : scenario,
                };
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
                (rollover && !(scenario === "rollover-possible" && status.number === 4)) ||
                landed ||
                scenario === "member" ||
                scenario === "reached-release" ||
                scenario === "reached-blocked" ||
                retryAccess ||
                scenario === "result-first" ||
                scenario === "no-commits" ||
                scenario === "moved" ||
                scenario === "http-ack" ||
                scenario === "goal-at-settlement"
              ) {
                if (scenario === "moved") status.headSha = "b".repeat(40);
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
          if (resetAfter || unproved) {
            const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
            expect(task).toMatchObject({ remoteId: b.id, baseBranch, dirty: false });
            expect(await consume()).toMatchObject({ outcome: "compensated" });
            expect((await db.select().from(tasks).where(eq(tasks.id, taskId)))[0]?.dirty).toBe(
              false,
            );
            expect(await db.$count(artifacts, eq(artifacts.taskId, taskId))).toBe(0);
            expect(starts).toEqual([]);
            expect(posts).toBe(0);
            return;
          }
          if (reserved || backoff) {
            const dirty = async () =>
              (await db.select().from(tasks).where(eq(tasks.id, taskId)))[0]?.dirty;
            if (reserved && !uncertain) {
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
            expect(await dirty()).toBe(!uncertain && !backoff);
            const settled = await loadGitPushRequest(db, source.pushRequestId);
            if (backoff) expect(settled).toBeNull();
            else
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
          if (retryLanding) {
            await db
              .update(taskEffects)
              .set({ payload: { ...launch, retryOf: "other" } })
              .where(eq(taskEffects.id, effect.id));
            expect(await gitPushOwnerMatches(db, row, false)).toBe(false);
            await db
              .update(taskEffects)
              .set({ payload: launch })
              .where(eq(taskEffects.id, effect.id));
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
          attemptNumber: older ? 2 : 1,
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
          const { credentialAccounts, gitReviewRequests } = await import("@/server/db/schema");
          const claims = () =>
            db.select().from(gitReviewRequests).where(eq(gitReviewRequests.projectId, projectId));
          const legacy = scenario === "review-adopt";
          const expected =
            unlinked || scenario === "review-stale" ? [] : [{ number: 3, login: "first" }];
          await db.delete(gitPushRequests).where(eq(gitPushRequests.id, source.pushRequestId));
          await landReviewPush(source, null);
          if (legacy) {
            await seedArtifact(repository.host);
            expect(await claims()).toHaveLength(0);
          } else {
            if (scenario === "review-lookup" || scenario === "review-unsent") {
              await expect(publish()).rejects.toThrow();
              if (scenario === "review-lookup") expect(await journal()).toHaveLength(0);
              else
                expect(await journal()).toMatchObject([
                  { prEvidence: { knownUnsent: true, firstPushId: source.pushRequestId } },
                ]);
              await db.insert(credentialAccounts).values(actorLink(actorUserId, 0));
              const { settleGitPush } = await import("@/server/engine/git-push-requests");
              expect(
                await settleGitPush(db, {
                  pushId: source.pushRequestId,
                  runtimeId,
                  authenticatedReport: { branch: "work" },
                  outcome: { state: "succeeded", headSha: source.headSha },
                }),
              ).toMatchObject({ settled: false });
              await rotate();
            }
            const ready = await publish();
            expect(ready).toMatchObject({ kind: "ready" });
            if (scenario === "review-unsent") {
              const reservations = await journal();
              expect(reservations).toHaveLength(2);
              expect(
                reservations.every((row) => row.prEvidence?.firstPushId === source.pushRequestId),
              ).toBe(true);
              expect(creates).toBe(2);
            }
            const first = await claims();
            expect(first).toHaveLength(unlinked ? 0 : 1);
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
          if (legacy) {
            expect(await journal()).toMatchObject([
              { kind: "pr_adopt", prEvidence: { request: { id: status.id } } },
            ]);
            expect((await journal())[0]?.prEvidence).not.toHaveProperty("firstPushId");
          }
          expect(reviewCalls).toEqual(expected);
          expect(await claims()).toHaveLength(expected.length);
          expect(posts).toBe(legacy ? 0 : 1);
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
          const { insertTaskWithBaselineState } = await import("../helpers/postgres-task-state");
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
          const unsent = scenario === "cleanup-unsent";
          const pending = publish().catch(() => null);
          if (scenario === "cleanup-possible") await pending;
          else await Promise.race([promotion.reached, pending]);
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
          if (unsent) {
            expect(revoked).toMatchObject({ outcome: "succeeded" });
            expect((await journal())[0]?.prEvidence?.knownUnsent).toBe(true);
          } else {
            expect(revoked).toMatchObject({ outcome: "retryable" });
            await coverage(true);
            if (scenario === "cleanup-possible") {
              available = false;
              expect(await runCleanup(current)).toMatchObject({ outcome: "retryable" });
              expect(closes).toBe(0);
              available = true;
            }
            expect(await runCleanup(current)).toMatchObject({ outcome: "succeeded" });
            expect((await journal()).find((row) => row.id === op.id)?.prEvidence).toMatchObject({
              cycle: 1,
              baseBranch: "main",
              request: { id: "500" },
              cleanup: { cycle: 2, disposition: "terminal" },
            });
            expect(await runCleanup(current)).toMatchObject({ outcome: "succeeded" });
          }
          expect(posts).toBe(unsent ? 0 : 1);
          expect(closes).toBe(unsent ? 0 : 1);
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
          const pending = scenario === "archive-absent" ? null : publish().catch(() => null);
          if (pending) await Promise.race([promotion.reached, pending]);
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
              await (pending ?? publish().catch(() => null));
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
          scenario === "result-first" ||
          retryAccess ||
          rollover ||
          scenario === "member" ||
          poll ||
          scenario === "journal-archive" ||
          older ||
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
          if (scenario.startsWith("linked-")) {
            const inboxId = randomUUID(),
              deliveryId = randomUUID(),
              receivedAt = new Date();
            const actor = { providerUserId: "7", isBot: false, machine: false };
            const { prepareForgeRemoteAuthority } =
              await import("@/server/integrations/forge/remote-authority");
            const { forgeAuthorityKind, forgeConnectionKey } =
              await import("@/server/integrations/forge/contracts");
            const authority = await prepareForgeRemoteAuthority(db, {
              accountId,
              projectId,
              remoteId: b.id,
            });
            if (!authority) throw new Error("Missing linked inbox authority");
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
                target: { kind: "pr", number: 3 },
                action: "opened",
                title: "work",
                body: "",
                labels: [],
                confidential: false,
                command: null,
                repository,
                headRepository: repository,
                url: status.webUrl,
                headBranch: "work",
                baseBranch: "main",
                headSha: source.headSha,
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
                codeTargetRemoteHeadSha: source.headSha,
                codeTarget: taskCodeTargetSchema.parse({
                  kind: "trigger_pr_head",
                  repository: { forgeRepoId: "41", provider, repoUrl },
                  branch: "work",
                  baseBranch: "main",
                  initialHeadSha: source.headSha,
                }),
              })
              .where(eq(tasks.id, taskId));
          }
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
          if (scenario === "linked-other") {
            await db
              .update(tasks)
              .set({ deliveryCode: "not_required" })
              .where(eq(tasks.id, taskId));
            const cmd = { projectId, id: taskId, ...(await abandonActionCredentials(db, taskId)) };
            const before = frames;
            const closed = await caller.updateStatus(cmd);
            expect(closed).toMatchObject({ outcome: "abandoned" });
            expect(await caller.updateStatus(cmd)).toEqual(closed);
            expect(await journal()).toHaveLength(0);
            expect(frames).toBe(before);
            return;
          }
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
            const published =
              scenario === "reached-release" || scenario === "reached-blocked" || ambiguous;
            if (scenario === "reached-reserved") {
              const fence = await preparePinnedFence(db, {
                ...source,
                pushRequestId: pushId,
                producer: { kind: "push", effect: reachedRef },
              });
              expect(
                await db.transaction((tx) => pinnedEvidence(tx, fence, "reserve")),
              ).toMatchObject({ kind: "create" });
            }
            if (scenario === "reached-stale") {
              await db
                .update(gitPushRequests)
                .set({ headSha: "c".repeat(40) })
                .where(eq(gitPushRequests.id, pushId));
            }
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
          if (older) {
            const itemId = randomUUID(),
              head = binding ? source.headSha : "b".repeat(40);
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
          if (poll) {
            const artifactId = randomUUID();
            await db.insert(artifacts).values({
              ...(await allocateProjectArtifactSerial(db, taskId)),
              id: artifactId,
              taskId,
              agentId: coord,
              type: "pr",
              prNumber: status.number,
              prUrl: status.webUrl,
              refData: {
                providerId: status.id,
                headBranch: status.headBranch,
                headSha: status.headSha,
                providerTargetBranch: status.targetBranch,
                repository: { provider, host: new URL(transport).host, forgeRepoId: "41" },
              },
            });
            await db
              .update(taskEffects)
              .set({
                state: "dead",
                leaseToken: null,
                leaseExpiresAt: null,
                resultPublishStage: "pr_lookup",
              })
              .where(eq(taskEffects.id, owner.id));
            await enableCiReads();
            if (binding) {
              // Restore a historical matched receipt whose original designation is stale.
              await db
                .update(resultAttempts)
                .set({ state: "changes_requested" })
                .where(eq(resultAttempts.id, attemptId));
              await db
                .update(resultAttempts)
                .set({ state: "submitted" })
                .where(eq(resultAttempts.id, prior));
              await db
                .update(taskResults)
                .set({ currentAttemptId: prior })
                .where(eq(taskResults.id, resultId));
            } else expect(await designations()).toEqual([]);
            merged();
            machineRead = true;
            await machine().committed(taskId);
            await machine().drain();
            await machine().drain();
            expect(
              await writer.query(
                "select resolution from provider_event_receipts where task_id=$1",
                [taskId],
              ),
              JSON.stringify(
                await writer.query(
                  "select state,last_error from task_effects where effect_kind='provider_merge_reconcile'",
                ),
              ),
            ).toEqual([{ resolution: "matched" }]);
            if (binding) {
              const { providerEventReceipts } = await import("@/server/db/schema");
              const { runProviderMergeBindingRepair } =
                await import("@/server/engine/results/provider-merge-binding-repair");
              const { runEffectSweep } = await import("@/server/task-state/effects/dispatcher");
              const [receipt] = await db
                .select()
                .from(providerEventReceipts)
                .where(eq(providerEventReceipts.taskId, taskId));
              if (!receipt) throw Error("missing polled source");
              await db
                .update(resultAttempts)
                .set({ state: "submitted" })
                .where(eq(resultAttempts.id, attemptId));
              await db
                .update(taskResults)
                .set({
                  currentAttemptId: attemptId,
                  state: "open",
                  acceptanceCause: null,
                  acceptedAt: null,
                  acceptanceActorKind: null,
                  acceptanceActorId: null,
                })
                .where(eq(taskResults.id, resultId));
              const before = frames;
              for (let i = 0; i < 2; i++)
                expect(await runProviderMergeBindingRepair(db, receipt.id)).toMatchObject({
                  next: null,
                });
              expect(
                await runEffectSweep(db, { limit: 1, kinds: ["provider_merge_reconcile"] }),
              ).toMatchObject({ claimed: 1, lostLease: 0 });
              expect(frames).toBe(before);
              expect(
                await designations(),
                JSON.stringify(
                  await writer.query(
                    "select state,last_error from task_effects where effect_kind='provider_merge_reconcile'",
                  ),
                ),
              ).toHaveLength(2);
            }
            expect((await designations()).filter((d) => d.attemptId === attemptId)).toMatchObject([
              { attemptId, providerPullRequestId: "500" },
            ]);
            expect(
              await writer.query(
                "select attempt_id from result_reviews where decision='provider_merge' and attempt_id=$1",
                [attemptId],
              ),
            ).toEqual([{ attempt_id: attemptId }]);
            expect(posts).toBe(0);
            return;
          }
          if (scenario === "journal-archive" || scenario === "linked-archive" || older) {
            if (scenario !== "linked-archive") {
              await run(owner);
              expect(posts).toBe(1);
              expect((await journal())[0]?.prEvidence?.request).toBeUndefined();
            }
            await db
              .update(taskEffects)
              .set({
                state: "dead",
                leaseToken: null,
                leaseExpiresAt: null,
                resultPublishStage: "pr_lookup",
              })
              .where(eq(taskEffects.id, owner.id));
            expect(await designations()).toHaveLength(older ? 1 : 0);
            await archive();
            if (scenario !== "negative")
              expect((await designations()).filter((d) => d.attemptId === attemptId)).toMatchObject(
                [{ attemptId, providerPullRequestId: "500" }],
              );
            if (scenario !== "linked-archive")
              expect(await journal()).toMatchObject([{ prEvidence: { request: { id: "500" } } }]);
            else expect(await journal()).toHaveLength(0);
            expect(posts).toBe(scenario === "linked-archive" ? 0 : 1);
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
          if (rollover || scenario === "member") {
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
            if (scenario === "member") {
              const { remoteWorkBlockers } = await import("@/server/git/remote-settings");
              await writer.db.transaction(async (tx) => {
                await lockRemoteCoverage(tx, accountId);
                await tx.execute(sql`savepoint isolated_task`);
                await tx.execute(
                  sql`update integration_inbox_deliveries set status='settled',due_at=null where task_id=${taskId} and claim_token is null`,
                );
                await tx.execute(
                  sql`update forge_ci_head_states set covered_demand_revision=demand_revision,inventory_status='passed',pending_attempts='[]',terminal_demand=false,due_at=null where account_id=${accountId} and claim_token is null`,
                );
                await tx.execute(sql`update tasks set remote_id=null where id=${taskId}`);
                await tx.execute(
                  sql`update provider_event_receipts set repair_due_at=null where task_id=${taskId} and resolution='matched'`,
                );

                await tx.execute(
                  sql`insert into provider_event_receipts(id,project_id,provider,delivery_id,payload_hash,event_kind,subject_kind,provider_subject_id,provider_subject_number,event_payload)
                  select 'pending-merge',project_id,provider,'pending-merge',payload_hash,event_kind,subject_kind,provider_subject_id,provider_subject_number,event_payload
                  from provider_event_receipts where task_id=${taskId}`,
                );
                const settings = await lockRemoteSettings(tx, { accountId, projectId });
                expect(await removalBlockers(tx, settings, a)).toEqual([]);
                expect(await remoteWorkBlockers(tx, b)).toContainEqual(
                  expect.stringMatching(/provider receipt/),
                );
                await tx.execute(sql`delete from provider_event_receipts where id='pending-merge'`);
                await tx.execute(
                  sql`update result_member_merge_commands set provider_dispatch_lease_until=date_trunc('milliseconds',now())+interval '1 hour' where task_id=${taskId}`,
                );
                expect(await removalBlockers(tx, settings, a)).toEqual([]);
                expect(await remoteWorkBlockers(tx, b)).toContainEqual(
                  expect.stringMatching(/member merge/),
                );
                await tx.execute(sql`rollback to isolated_task`);
              });
            }
            if (rollover) {
              const { claimEffects } = await import("@/server/task-state/effects/claim");
              const { handleConversationBranchRollover } =
                await import("@/server/engine/results/conversation-branch-rollover");
              const { conversationBranchRolloverPayloadSchema } =
                await import("@/server/engine/results/conversation-branch-rollover-contract");
              const { handleRuntimeWakeEffect } =
                await import("@/server/task-state/effects/runtime-spawn");
              const { appendAndProjectAgentLifecycle } =
                await import("@/server/lifecycle/projector");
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
                    const { row } = await snapshot(rolloverPat.integrationId);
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
                  await writer.query("select remote_id,base_branch from tasks where id=$1", [
                    taskId,
                  ]),
                ).toEqual([{ remote_id: b.id, base_branch: baseBranch }]);
                const read = async () =>
                  (
                    await writer.db.select().from(taskEffects).where(eq(taskEffects.id, saved.id))
                  )[0];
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
                    await recordRepositoryObservations(writer.db, accountId, [
                      { gitProvider: provider, repoUrl: transport, repoId: "404" },
                    ]),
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
                  await holder.query("select id from tasks where id=$1 for no key update", [
                    taskId,
                  ]);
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
              if (scenario === "rollover-archive" || scenario === "rollover-possible") {
                const possible = scenario === "rollover-possible";
                if (possible) {
                  await run(published);
                  available = false;
                } else {
                  expect(
                    await db.transaction((tx) => pinnedEvidence(tx, nextFence, "reserve")),
                  ).toMatchObject({ kind: "create" });
                }
                const reservation = (await journal()).find((row) => row.target === branch);
                if (!reservation) throw new Error("Missing rollover reservation");
                expect(reservation.ownerKey).toBe(
                  "pinned-pr-v1:" + (possible ? "possible" : "reserved") + ":" + reservation.id,
                );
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
                if (possible) {
                  await expect(caller.updateStatus(cmd)).rejects.toMatchObject({
                    code: "PRECONDITION_FAILED",
                  });
                  expect((await journal()).find((row) => row.id === reservation.id)).toEqual(
                    reservation,
                  );
                  expect((await removal()).join(" ")).toContain("pending PR operation");
                  expect(posts).toBe(2);
                  return;
                }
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
              if (reviews)
                expect(reviewCalls).toEqual([
                  { number: 3, login: "first" },
                  { number: 4, login: "first" },
                ]);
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
            const archiveCmd = {
              projectId,
              id: taskId,
              ...(await abandonActionCredentials(db, taskId)),
            };
            const closed = await caller.updateStatus(archiveCmd);
            expect(closed).toMatchObject({ outcome: "success" });
            expect(await caller.updateStatus(archiveCmd)).toEqual(closed);
            expect(merges).toBe(1);
            expect(
              await writer.query(
                "select e.event_type,r.resolution from provider_event_receipts r join events e on r.ingress_lifecycle_event_id=e.id where r.task_id=$1 order by e.event_type",
                [taskId],
              ),
            ).toEqual([
              { event_type: "TaskCompleted", resolution: "matched" },
              { event_type: "TaskRepositoryMergeObserved", resolution: "matched" },
            ]);
            expect(
              await writer.query("select attempt_id from result_reviews where attempt_id=$1", [
                attemptId,
              ]),
            ).toHaveLength(1);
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

                if (
                  scenario === "linked-result-delivery" ||
                  scenario === "linked-result-started" ||
                  scenario === "linked-result-dropped" ||
                  scenario === "linked-result-movement"
                ) {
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
                  if (scenario === "linked-result-movement") {
                    await writer.query(
                      "update forge_ci_head_states set last_outcome='failed',last_fingerprint='failed:dev',generation=3,inventory_status='failed',due_at=now()+interval '1 day'",
                    );
                    status.targetBranch = "moved";
                    await writer.query(
                      "update integration_inbox_deliveries set due_at=now() where task_id=$1 and status='pending'",
                      [taskId],
                    );
                    await machine().drain();
                    expect(await linkedRows()).toMatchObject([{ proof: "displaced" }]);
                    await machine().restart();
                    expect(await receipts()).toEqual([]);
                    await refresh();
                    await settle();
                    expect(await receipts()).toMatchObject([{ mr: "4", status: "settled" }]);
                    siblingFailure = 20;
                    await refresh();
                    await settle();
                    expect(await receipts()).toMatchObject([
                      { mr: "4", status: "settled" },
                      { mr: "4", status: "pending" },
                    ]);
                    return;
                  }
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
                  if (
                    scenario === "linked-result-started" ||
                    scenario === "linked-result-dropped"
                  ) {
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
                        verdict: scenario === "linked-result-started" ? "started" : "dropped",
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
                if (scenario === "linked-result-shared") {
                  await db.insert(artifacts).values({
                    id: randomUUID(),
                    taskId: survivingPush.taskId,
                    projectId: survivingPush.projectId,
                    type: "pr",
                    seq: 1,
                    prUrl: status.webUrl,
                    prNumber: 3,
                    refData: {
                      providerId: "500",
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
                  await machine().drain();
                  const receipts = () =>
                    writer.query(
                      "select payload#>'{settlement,attempts}' attempts,access_target#>'{frozen,recipients}' recipients from integration_inbox where connection_key='forge_machine:ci:v1' and access_target#>>'{frozen,mr}'='3'",
                    );
                  expect(await receipts()).toEqual([
                    { attempts: [{ taskId, attemptId }], recipients: [] },
                  ]);
                  await machine().restart();
                  await writer.query(
                    "insert into account_integration_projects(account_id,account_integration_id,project_id) values ($1,$2,$3)",
                    [accountId, grant.id, projectId],
                  );
                  await machine().reconnect();
                  await writer.query(
                    "update forge_ci_head_states set due_at=date_trunc('milliseconds',now())",
                  );
                  await machine().restart();
                  expect(await receipts()).toHaveLength(1);
                  expect(await linkedRows()).toMatchObject([{ proof: "failed" }]);
                  expect(
                    await writer.query("select state from result_attempts where id=$1", [
                      attemptId,
                    ]),
                  ).toEqual([{ state: "submitted" }]);
                  return;
                }
                await machine().drain();
                const held = await linkedRows();
                expect(held).toMatchObject([{ status: "settled", proof: "unknown" }]);
                if (scenario === "linked-result-replaced") {
                  await machine().restart();
                  expect(await linkedRows()).toEqual(held);
                  await writer.query(
                    "update result_attempt_publications set id=$1 where attempt_id=$2",
                    [randomUUID(), attemptId],
                  );
                  await machine().restart();
                  expect(await linkedRows()).toEqual([
                    { id: held[0]?.id, status: "settled", proof: null },
                  ]);
                  return;
                }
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
                    sql`select ${machine().demand(runtimeId, new Date("2002-01-01"), mode)} as demand`,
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
        if (scenario === "http-ack") {
          const foreign = await scaffoldTask(db, {
            accountId,
            userId: actorUserId,
            withWorker: false,
          });
          const id = randomUUID();
          const evidence = {
            projectId: foreign.projectId,
            repoUrl,
            cycle: 1,
            headBranch: source.headBranch,
            baseBranch: source.baseBranch,
            deadlineAt: new Date().toISOString(),
          };
          await db.insert(forgeSelfOperations).values({
            id,
            accountId,
            taskId: foreign.taskId,
            provider,
            host: new URL(repoUrl).host,
            repoId: "41",
            target: source.headBranch,
            kind: "pr_open",
            ownerKey: "push:" + randomUUID(),
            prEvidence: evidence,
          });
          expect(await publish()).toEqual({ kind: "blocked" });
          expect(await result()).toEqual({ kind: "blocked" });
          expect(await journal()).toHaveLength(0);
          expect(frames).toBe(0);
          expect(posts).toBe(0);
          await db
            .update(forgeSelfOperations)
            .set({
              prEvidence: { ...evidence, repoUrl: repoUrl.replace(":80/", "/") },
            })
            .where(eq(forgeSelfOperations.id, id));
          expect(transport).toBe("https://gitlab.example:80/team/subgroup/app");
          expect(await publish()).toMatchObject({ kind: "ready" });
          expect(await journal()).toMatchObject([
            { host: "gitlab.example:80", prEvidence: { repoUrl, request: { url: status.webUrl } } },
          ]);
          expect(await result()).toMatchObject({ kind: "ready" });
          expect(posts).toBe(1);
          await expectOneArtifact();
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
              const { ciHandoffTaskIds, ciHandoffTaskIdsForHeads } =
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
                if (!inputRow) throw Error("missing handoff");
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
              expect(await ciHandoffTaskIdsForHeads(db, [head.id])).toEqual([]);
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
                expect(await ciHandoffTaskIdsForHeads(db, [otherHead.id])).toEqual([]);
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
              expect(await ciHandoffTaskIdsForHeads(db, [head.id])).toEqual([taskId]);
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
        if (scenario === "adopt" || scenario === "legacy") {
          await seedArtifact(repository.host);
          if (scenario === "adopt") {
            const ready = await publish();
            const rows = await journal();
            expect(rows).toMatchObject([
              { kind: "pr_adopt", prEvidence: { request: { id: status.id, url: status.webUrl } } },
            ]);
            const id = rows[0]?.id;
            expect(rows[0]?.ownerKey).toBe("pinned-pr-v1:adopt:" + id);
            expect(ready).toMatchObject({ kind: "ready", operationId: id });
            expect(await result()).toMatchObject({ kind: "ready", operationId: id });
            expect(await journal()).toEqual(rows);
          }
          await writer.query(
            "update task_states set phase='closed', outcome='abandoned',closure_cause='user',phase_changed_at=now(),finished_at=now() where task_id=$1",
            [taskId],
          );
          await db.transaction((tx) => armPrCleanup(tx, taskId));
          const closesForTask = await db
            .select()
            .from(taskEffects)
            .where(eq(taskEffects.effectKind, "pr_close"));
          if (scenario === "legacy") expect(closesForTask).toEqual([]);
          else
            expect(closesForTask).toMatchObject([
              { taskId, target: "operation:" + (await journal())[0]?.id, state: "pending" },
            ]);
          expect(posts).toBe(0);
          return;
        }
        if (scenario === "ssh-stale") {
          const generation = agent.executionGeneration + 1;
          await db
            .update(agents)
            .set({ executionGeneration: generation })
            .where(eq(agents.id, coord));
          await expect(
            withProviderEffectDispatch(db, effect, () =>
              continuePinnedPublication(db, { ...input, executionGeneration: generation }),
            ),
          ).rejects.toThrow("Repository connection changed");
          expect(await journal()).toHaveLength(0);
          expect(frames).toBe(0);
          return;
        }
        if (preflight || failedRead || scenario.startsWith("empty-")) {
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
          const settled = scenario.endsWith("-settled");
          const control = scenario.endsWith("-control");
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
                if (!control) goal = await installReachedOwner();
                retry.release();
                await Promise.allSettled([attempt]);
              } finally {
                retry.release();
                clock.restore();
              }
            } else if (!control) goal = await installReachedOwner();
            if (goal && settled)
              await holder.query("update task_effects set state='succeeded' where id=$1", [goal]);
          } finally {
            holdRead = false;
            readGate.release();
          }
          if (control) {
            await expect(attempt).rejects.toThrow("History denied");
            expect(frames).toBe(start + 1);
            expect(await journal()).toEqual(prior);
            expect(await failures()).toMatchObject([{ httpStatus: 403, failureCount: 1 }]);
            return;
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
          if (!settled)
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
        if (scenario === "goal" || scenario === "goal-lost") {
          await writer.query("update tasks set kind='goal' where id=$1", [taskId]);
          await writer.query("update task_states set phase='assess' where task_id=$1", [taskId]);
          if (scenario === "goal-lost") {
            await expect(publish()).rejects.toThrow("outcome is unconfirmed");
            available = false;
          }
          const prior = await journal();
          const goal = await insertPendingEffect(reader, {
            taskId,
            lifecycleEventId,
            kind: "goal_reached_publish",
            target: "goal",
          });
          await coverage(false);
          const before = frames;
          await expect(publish()).resolves.toEqual({ kind: "skip_goal_owner" });
          await expect(result()).resolves.toEqual({ kind: "defer_goal_owner" });
          await writer.query("update task_effects set state='succeeded' where id=$1", [goal]);
          await expect(result()).resolves.toEqual({ kind: "defer_goal_owner" });
          expect(frames).toBe(before);
          await coverage(true);
          await expect(publish()).resolves.toEqual({ kind: "skip_goal_owner" });
          await expect(result()).resolves.toEqual({ kind: "defer_goal_owner" });
          await expect(result()).resolves.toEqual({ kind: "defer_goal_owner" });
          expect(await journal()).toEqual(prior);
          if (scenario === "goal-lost") {
            available = true;
            expect(await result()).toMatchObject({ kind: "ready", operationId: prior[0]?.id });
          }
          expect(posts).toBe(scenario === "goal" ? 0 : 1);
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
        if (scenario === "moved") {
          await expect(publish()).resolves.toEqual({ kind: "blocked" });
          await expect(result()).resolves.toEqual({ kind: "blocked" });
          expect(await journal()).toMatchObject([{ prEvidence: { request: { id: "500" } } }]);
          expect(posts).toBe(1);
          return;
        }
        if (scenario === "revoked" || scenario === "expiry") {
          await expect(publish()).rejects.toThrow();
          expect(posts).toBe(0);
          expect((await journal()).map((r) => r.ownerKey)).toEqual([
            expect.stringContaining("reserved"),
          ]);
          return;
        }
        if (
          scenario === "refusal" ||
          scenario === "secret_unavailable" ||
          scenario === "redaction_capacity_exceeded" ||
          scenario === "drain"
        ) {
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
          read: typeof publish | (() => ReturnType<typeof recoverTerminalRequest>),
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
            withProviderEffectDispatch(db, close, () =>
              recoverTerminalRequest(db, {
                taskId,
                projectId,
                cycle: 1,
                operationId: row.id,
                headBranch: "work",
                baseBranch: "main",
                producer: { kind: "cleanup", effect: close },
              }),
            );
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

  it("Selected-only attach probes and commits the same proof; a slot change invalidates both commit and relay", async () => {
    const pat = await create();
    expect(
      await remoteConnections(reader.db, [
        { ...setup, projectId: null },
        setup,
        { ...setup, projectId: OTHER_PROJECT },
        { ...setup, accountId: "wrong" },
      ]),
    ).toMatchObject([{ ready: false }, { kind: "pat", ready: true }, { ready: false }, null]);
    const handle = await probeRemote(reader.db, setup);
    expect(
      await reader.db.transaction((tx) => confirmRemoteProbe(tx, setup, handle)),
    ).toMatchObject({ forgeRepoId: "41" });
    const { ctx, descriptor } = lastRemoteDispatch();
    expect(descriptor.kind).toBe("git-remote-read-v1");
    expect(() => {
      validateDispatchPolicy({ ...descriptor, kind: "unknown-owner-policy" });
    }).toThrow();
    expect(() => {
      validateDispatchPolicy({ ...descriptor, args: {} });
    }).toThrow();
    const sent = vi.fn();
    await executeDispatchPolicy(ctx, descriptor, sent);
    expect(sent).toHaveBeenCalledOnce();
    const ref = await attachRemote();
    const prepared = await prepareRemoteCredential(reader.db, ref, "fetch");
    await replaceGitPat(writer.db, { ...pat, token: await sign(REPLACEMENT) });
    await expect(renewRemoteCredential(reader.db, prepared)).rejects.toThrow();
    await expect(
      reader.db.transaction((tx) => assertRemoteCredential(tx, prepared)),
    ).rejects.toThrow();
    await expect(
      reader.db.transaction((tx) => confirmRemoteProbe(tx, setup, handle)),
    ).rejects.toThrow();
    await expect(executeDispatchPolicy(ctx, descriptor, sent)).rejects.toThrow();
    expect(sent).toHaveBeenCalledOnce();
  });

  it("takes the attachment lock before accepting a proof and keeps read dispatch compatible with KEY SHARE", async () => {
    await create();
    const now = Date.now();
    const advance = await installReadClock(now);
    const handle = await probeRemote(reader.db, setup);
    const { ctx, descriptor } = lastRemoteDispatch();
    const attach = (proof: typeof handle) =>
      reader.db.transaction(async (tx) => {
        const verified = await confirmRemoteProbe(tx, setup, proof);
        return insertProjectRemote(tx, { ...setup, ...verified, state: "attached" });
      });

    await holder.query("BEGIN");
    try {
      await holder.query("SELECT id FROM projects WHERE id=$1 FOR KEY SHARE", [PROJECT]);
      const send = vi.fn();
      await executeDispatchPolicy(ctx, descriptor, send);
      expect(send).toHaveBeenCalledOnce();
      await expect(attach(handle)).rejects.toMatchObject({ cause: { code: "55P03" } });
      await advance(now + 120_000);
    } finally {
      await holder.query("ROLLBACK");
    }
    await expect(attach(handle)).rejects.toMatchObject({ name: "CoverageChangedError" });
    expect(
      await writer.query("SELECT id FROM project_git_remotes WHERE project_id=$1", [PROJECT]),
    ).toEqual([]);
    await expect(attach(await probeRemote(reader.db, setup))).resolves.toMatchObject({
      projectId: PROJECT,
      forgeRepoId: "41",
      isDefault: true,
    });
  });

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

  it("isolates same-named branches across attached remotes and checks non-default relay against its own ID", async () => {
    await create("gitlab");
    const first = await attachRemote(GITLAB_REPO);
    const second = await attachRemote(GITLAB_SIBLING, "42");
    const provider = await createRemoteProvider(reader.db, second);
    await expect(provider.branchRules("main")).rejects.toThrow();
    const { runtimeId } = await createTestRuntime(writer.db, { accountId });
    await connectTestRuntime(writer.db, runtimeId, {
      session: registerStubRuntimeSocket(runtimeId, ["repository-bound-reads-v1"]),
    });
    const rules = [
      await checkRemoteBranch(reader.db, first),
      await checkRemoteBranch(reader.db, second),
    ];
    const { call, ctx, descriptor } = lastRemoteDispatch();
    expect(call[0]).toBe(runtimeId);
    expect(call[1]).toMatchObject({ repoUrl: GITLAB_SIBLING, op: { expectedRepositoryId: "42" } });
    const sent = vi.fn();
    await executeDispatchPolicy(ctx, descriptor, sent);
    expect(sent).toHaveBeenCalledOnce();
    const views = await remoteConnections(reader.db, [first, second], rules);
    expect(views).toMatchObject([
      { ready: false, sshReady: false },
      { ready: true, sshReady: true },
    ]);
    expect(views[1]).toEqual((await remoteConnections(reader.db, [second], rules))[0]);
    expect(JSON.stringify(views)).not.toMatch(/secret|ciphertext|slot|envelope|synthetic-pat/i);
  });

  it("uses pinned SSH without automation, and never hides an ambiguous winner", async () => {
    const ref = await attachRemote();
    expect(await remoteConnections(reader.db, [ref])).toMatchObject([
      { ready: false, sshReady: true },
    ]);
    await create();
    await create();
    expect(await remoteConnections(reader.db, [ref])).toMatchObject([
      { ready: false, sshReady: false, problems: [{ code: "ambiguous_coverage" }] },
    ]);
    await app("81", false);
    expect(await remoteConnections(reader.db, [ref])).toMatchObject([{ ready: false }]);
    await app("82");
    expect(await remoteConnections(reader.db, [ref])).toMatchObject([
      { kind: "github_app", integrationId: "82" },
    ]);
    await app("83");
    expect(await remoteConnections(reader.db, [ref])).toMatchObject([
      { ready: false, sshReady: false },
    ]);
  });

  it("diagnoses missing App push permissions only for a fresh covered setup URL", async () => {
    await app("90", false);
    const request = { ...setup, projectId: null };
    const [covered, other] = await remoteConnections(reader.db, [
      request,
      { ...request, repoUrl: "https://github.com/team/other" },
    ]);
    expect(covered).toMatchObject({
      ready: false,
      kind: null,
      integrationId: null,
      missingAppPermissions: ["Workflows write"],
      appRefreshIntegrationId: "90",
    });
    expect(other).toMatchObject({ ready: false });
    expect(other).not.toHaveProperty("missingAppPermissions");
    expect(other).not.toHaveProperty("appRefreshIntegrationId");
    await writer.query(
      `UPDATE account_integrations SET config=jsonb_set(config,'{capabilities,checkedAt}','"2001-01-01T00:00:00Z"') WHERE id='90'`,
    );
    const [stale] = await remoteConnections(reader.db, [request]);
    expect(stale).toMatchObject({ ready: false });
    expect(stale).not.toHaveProperty("missingAppPermissions");
    expect(stale).not.toHaveProperty("appRefreshIntegrationId");
  });

  it("excludes stale App push permissions before ranking and at the final fence", async () => {
    const pat = await create();
    const ref = await attachRemote();
    await app("90");
    const { anchor } = await requireRemoteSelection(reader.db, ref);
    expect(anchor.integrationId).toBe("90");
    await writer.query(
      `UPDATE account_integrations SET config=jsonb_set(config,'{capabilities,checkedAt}','"2001-01-01T00:00:00Z"') WHERE id='90'`,
    );
    expect(await remoteConnections(reader.db, [ref, setup])).toMatchObject([
      { kind: "pat", integrationId: pat.integrationId, ready: true },
      { kind: "pat", integrationId: pat.integrationId, ready: true },
    ]);
    await expect(
      reader.db.transaction(async (tx) => {
        await lockRemoteCoverage(tx, accountId);
        await finishRemoteFence(tx, anchor);
      }),
    ).rejects.toThrow();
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

  it("filters bot evidence and direct expiry or ID before ranking the surviving ancestor", async () => {
    const pat = await create("gitlab");
    const ref = await attachRemote(GITLAB_REPO);
    const bot = await seedGitlabBot(writer.db, {
      accountId,
      memberships: [
        {
          kind: "project",
          projectId: "41",
          path: "team/subgroup/app",
          accessLevel: 40,
          membershipExpiresAt: "2000-01-01T00:00:00Z",
        },
        { kind: "group", path: "team", accessLevel: 30, membershipExpiresAt: null },
      ],
    });
    async function evidence(id: string, canPush: boolean) {
      await writer.query(
        `UPDATE account_integrations i SET config=i.config||jsonb_build_object('writeEvidence',
 jsonb_build_object('canPush',$2::boolean,'secretId',s.id,'updatedAt',to_char(s.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')))
 FROM secrets s WHERE i.id=$1 AND s.scope_id=i.id`,
        [id, canPush],
      );
    }
    await evidence(bot, false);
    expect((await requireRemoteSelection(reader.db, ref)).anchor.integrationId).toBe(
      pat.integrationId,
    );
    await evidence(bot, true);
    const initial = await prepareRemoteCredential(reader.db, ref, "fetch");
    expect(initial.anchor.grant?.path).toBe("team");
    const rival = await seedGitlabBot(writer.db, {
      accountId,
      botUserId: "902",
      memberships: [
        { kind: "group", path: "team/subgroup", accessLevel: 30, membershipExpiresAt: null },
      ],
    });
    await evidence(rival, true);
    expect((await requireRemoteSelection(reader.db, ref)).anchor.integrationId).toBe(rival);
    await expect(
      reader.db.transaction((tx) => assertRemoteCredential(tx, initial)),
    ).rejects.toThrow();
    await writer.query(
      `UPDATE account_integrations SET coverage=jsonb_set(jsonb_set(coverage,'{0,membershipExpiresAt}','null'),'{0,projectId}','"42"') WHERE id=$1`,
      [bot],
    );
    expect((await requireRemoteSelection(reader.db, ref)).anchor.integrationId).toBe(rival);
    await writer.query(
      `UPDATE account_integrations SET coverage=jsonb_set(coverage,'{0,projectId}','"41"') WHERE id=$1`,
      [bot],
    );
    expect((await requireRemoteSelection(reader.db, ref)).anchor.grant?.kind).toBe("project");
    const mixedCase = { accountId, projectId: PROJECT, repoUrl: `${GITLAB_REPO}.GiT` };
    expect((await requireRemoteSelection(reader.db, mixedCase)).anchor).toMatchObject({
      integrationId: bot,
      grant: { kind: "project", path: "team/subgroup/app" },
    });
    await writer.query(
      "UPDATE secrets SET updated_at=updated_at+interval '1 microsecond' WHERE scope_id=$1",
      [bot],
    );
    expect((await requireRemoteSelection(reader.db, ref)).anchor.integrationId).toBe(rival);
  });

  it("requires PAT refresh before attaching a permanent grant with a new deadline", async () => {
    const now = Date.now();
    const expiry = now + 3_600_000;
    const moveClock = await installReadClock(now);
    expiresAt = new Date(expiry + 3_600_000).toISOString();
    const pat = await create("gitlab");
    const target = { accountId, projectId: PROJECT, repoUrl: GITLAB_REPO };
    const before = await snapshot(pat.integrationId);
    membershipExpiresAt = new Date(expiry).toISOString();
    vi.mocked(sendRuntimeCommand).mockClear();
    await expect(probeRemote(reader.db, target)).rejects.toMatchObject({
      errorClass: "git_pat_refresh_required",
    });
    expect(sendRuntimeCommand).toHaveBeenCalledTimes(2);
    expect(await snapshot(pat.integrationId)).toEqual(before);

    await refreshGitPat(writer.db, pat);
    const handle = await probeRemote(reader.db, target);
    await reader.db.transaction((tx) => confirmRemoteProbe(tx, target, handle));
    const ref = await attachRemote(GITLAB_REPO);
    const sibling = await attachRemote(GITLAB_SIBLING, "42");
    const prepared = await prepareRemoteCredential(reader.db, ref, "fetch");
    expect(prepared.credential.expiresAt?.getTime()).toBe(expiry);
    expect(
      await remoteConnections(reader.db, [
        ref,
        sibling,
        { ...target, projectId: null },
        { ...target, projectId: OTHER_PROJECT },
      ]),
    ).toMatchObject([
      { ready: true, integrationId: pat.integrationId },
      { ready: true, integrationId: pat.integrationId },
      { ready: false },
      { ready: false },
    ]);
    await reader.db.transaction((tx) => assertRemoteCredential(tx, prepared));

    await moveClock(expiry);
    const batch = await remoteConnections(reader.db, [ref, sibling]);
    expect(batch).toMatchObject([
      { ready: false },
      { ready: true, integrationId: pat.integrationId },
    ]);
    expect(await remoteConnections(reader.db, [ref])).toEqual([batch[0]]);
    await expect(prepareRemoteCredential(reader.db, ref, "fetch")).rejects.toThrow();
    await expect(
      reader.db.transaction((tx) => assertRemoteCredential(tx, prepared)),
    ).rejects.toThrow();
    expect(
      (
        await prepareRemoteCredential(reader.db, sibling, "fetch")
      ).credential.expiresAt?.toISOString(),
    ).toBe(expiresAt);
  });

  it("compares the matched grant even when the PAT token expires first", async () => {
    const now = Date.now();
    expiresAt = new Date(now + 3_600_000).toISOString();
    membershipExpiresAt = new Date(now + 10_800_000).toISOString();
    await create("gitlab");
    const target = { accountId, projectId: PROJECT, repoUrl: GITLAB_REPO };
    membershipExpiresAt = new Date(now + 7_200_000).toISOString();
    const refresh = { errorClass: "git_pat_refresh_required" };
    await expect(probeRemote(reader.db, target)).rejects.toMatchObject(refresh);
    nextProof = {
      repoUrl: GITLAB_REPO,
      resolve: () =>
        Promise.resolve({
          denied: "membership_expired",
          repoId: "41",
          membershipExpiresAt: "2001-01-01T00:00:00Z",
        }),
    };
    await expect(probeRemote(reader.db, target)).rejects.toMatchObject(refresh);
    membershipExpiresAt = null;
    await expect(probeRemote(reader.db, target)).resolves.toMatchObject({ forgeRepoId: "41" });
  });

  it("keeps matched PAT membership expiry independent from token and sibling", async () => {
    const pat = await create("gitlab");
    const first = await attachRemote(GITLAB_REPO);
    const second = await attachRemote(GITLAB_SIBLING, "42");
    const prepared = await prepareRemoteCredential(reader.db, first, "fetch");
    await writer.query(
      `UPDATE account_integrations SET coverage=jsonb_set(coverage,'{0,membershipExpiresAt}','"2001-01-01T00:00:00Z"') WHERE id=$1`,
      [pat.integrationId],
    );
    expect(await remoteConnections(reader.db, [first, second])).toMatchObject([
      { ready: false },
      { ready: true },
    ]);
    await expect(
      reader.db.transaction((tx) => assertRemoteCredential(tx, prepared)),
    ).rejects.toThrow();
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

  it("limits All-grant pre-project proof to its exact URL and short lifetime", async () => {
    const pat = await create();
    await writer.query("UPDATE account_integrations SET access_mode='all_projects' WHERE id=$1", [
      pat.integrationId,
    ]);
    const req = { ...setup, projectId: null };
    const now = Date.now();
    const advance = await installReadClock(now);
    const handle = await probeRemote(reader.db, req);
    await expect(
      reader.db.transaction((tx) =>
        confirmRemoteProbe(tx, { ...req, repoUrl: OTHER_REPO }, handle),
      ),
    ).rejects.toThrow();
    await advance(now + 120000);
    await expect(
      reader.db.transaction((tx) => confirmRemoteProbe(tx, req, handle)),
    ).rejects.toThrow();
  });

  it("publishes only marked bot replies for the verified slot and checks the exact selected group at setup", async () => {
    const { createGitlabBot, refreshGitlabBot } = await import("@/server/git/gitlab-bot/lifecycle");
    const { runtimeId } = await createTestRuntime(writer.db, { accountId });
    await connectTestRuntime(writer.db, runtimeId, {
      session: registerStubRuntimeSocket(runtimeId, ["repository-bound-reads-v1"]),
    });
    function sync(marked: boolean, canPush = true) {
      const mock = vi.mocked(sendRuntimeCommand);
      mock.mockImplementationOnce(async (...args) => ({
        ...(await acceptRuntimeCommand(...args)),
        result: {
          ok: true,
          value: { userId: "100", username: "group_100_bot_test", bot: true, tokenExpiresAt: null },
        },
      }));
      mock.mockImplementationOnce(async (...args) => {
        expect(args[1]).toMatchObject({ op: { type: "gitlabBotCoverage", includeEvidence: true } });
        return {
          ...(await acceptRuntimeCommand(...args)),
          result: {
            ok: true,
            value: {
              ...(marked ? { writeEvidence: { canPush, tokenExpiresAt: null } } : {}),
              memberships: [
                { kind: "group", path: "team", accessLevel: 30, membershipExpiresAt: null },
              ],
            },
          },
        };
      });
    }
    sync(true);
    const { integrationId } = await createGitlabBot(writer.db, {
      accountId,
      userId: actorUserId,
      host: "gitlab.example",
      token: await sign(TOKEN, GITLAB_ORIGIN),
      access: { mode: "all_projects", projectIds: [] },
    });
    const req = { accountId, projectId: null, repoUrl: GITLAB_REPO };
    const handle = await probeRemote(reader.db, req);
    expect(vi.mocked(sendRuntimeCommand).mock.lastCall?.[1]).toMatchObject({
      op: {
        type: "verifyGitPatRepository",
        expectedRepositoryId: "41",
        bot: { kind: "group", path: "team", userId: "100" },
      },
    });
    sync(false);
    await expect(refreshGitlabBot(writer.db, { integrationId })).rejects.toThrow();
    expect((await requireRemoteSelection(reader.db, req)).anchor.integrationId).toBe(integrationId);
    sync(true, false);
    await refreshGitlabBot(writer.db, { integrationId });
    await expect(
      reader.db.transaction((tx) => confirmRemoteProbe(tx, req, handle)),
    ).rejects.toThrow();
    expect(await remoteConnections(reader.db, [req])).toMatchObject([{ ready: false }]);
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

  it.each(["internal", "project setup"] as const)(
    "settles an authenticated setup denial even when generic metadata disagrees (%s)",
    async (entry) => {
      await create();
      const ref = await attachRemote();
      exactSetupMismatch(async () => {
        await holder.query("BEGIN");
        await holder.query("SELECT id FROM project_git_remotes WHERE id=$1 FOR SHARE", [
          ref.remoteId,
        ]);
      });
      const operation =
        entry === "internal" ? probeRemote(reader.db, setup) : remoteApi().probe(setup);
      const refused = expect(operation).rejects.toThrow();
      try {
        expect(await env.waitUntilBlocked(reader, { operation })).toContain(holder.pid);
        expect(await conflictRevision(ref.remoteId)).toBeNull();
      } finally {
        await holder.query("ROLLBACK");
      }
      await refused;
      expect(await conflictRevision(ref.remoteId)).toEqual(expect.any(String));
    },
  );

  it("refuses to record a setup denial after its credential generation changed", async () => {
    const pat = await create();
    const ref = await attachRemote();
    exactSetupMismatch(async () => {
      await writer.query(
        "UPDATE secrets SET updated_at=updated_at+interval '1 second' WHERE scope_id=$1",
        [pat.integrationId],
      );
    });
    await expect(probeRemote(reader.db, setup)).rejects.toThrow();
    expect(await conflictRevision(ref.remoteId)).toBeNull();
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

  it("refuses stale clicks and uncovered recovery without dispatch", async () => {
    const ref = await attachRemote();
    await setConflict(ref.remoteId);
    const old = await reviewed(ref);
    const revision = await setConflict(ref.remoteId);
    await expect(remoteApi().reverify(old)).rejects.toMatchObject(staleRecovery);
    await expect(remoteApi().reverify(await reviewed(ref))).rejects.toMatchObject(unresolved);
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
    expect(await conflictRevision(ref.remoteId)).toBe(revision);
  });

  it("excludes App inventory for the replacement before ranking PAT coverage for the original", async () => {
    await create();
    await app("90");
    await writer.db
      .update(accountIntegrations)
      .set({ coverage: [{ repoId: "42", key: "team/app", fullName: "team/app" }] })
      .where(eq(accountIntegrations.id, "90"));
    const ref = await attachRemote();
    await setConflict(ref.remoteId);
    expect((await requireRemoteSelection(reader.db, setup)).anchor).toMatchObject({
      kind: "github_app",
      forgeRepoId: "42",
    });
    const mint = vi
      .spyOn(getForgeTokenMinter(), "mintInstallationToken")
      .mockRejectedValue(new Error("Unexpected mint"));
    try {
      await expect(remoteApi().reverify(await reviewed(ref))).resolves.toEqual(verified);
      expect(mint).not.toHaveBeenCalled();
      expect(await conflictRevision(ref.remoteId)).toBeNull();
    } finally {
      mint.mockRestore();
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

  it.each([
    "current",
    "demotion",
    "revision",
    "issuer removal",
    "clock skew",
    "direct removal",
    "relay removal",
    "relay current",
  ] as const)(
    "rechecks recovery after loading App credentials and before each token POST (%s)",
    async (race) => {
      const { ref, input } = await appRecovery();
      const loadCredentials = vi.fn(async () => {
        const credentials = await loadGithubAppCredentials(reader.db);
        if (race === "issuer removal")
          await writer.db.delete(instanceSettings).where(eq(instanceSettings.key, "github_app"));
        if (race === "revision") await setConflict(ref.remoteId);
        if (race === "demotion") await writer.db.update(members).set({ role: "member" });
        return credentials;
      });
      const atSocket =
        race === "direct removal" || race === "relay removal" || race === "relay current";
      const success = race === "current" || race === "relay current";
      const writes = vi.fn();
      if (atSocket) {
        const send = vi.mocked(sendRuntimeCommand);
        const original = send.getMockImplementation();
        if (!original) throw new Error("Missing runtime mock");
        send.mockImplementationOnce(async (...args) => {
          const authority = args[3];
          const fence = args[6];
          if (!authority || !fence?.policy) throw new Error("Missing App probe dispatch fence");
          const descriptor = structuredClone(fence.policy);
          validateDispatchPolicy(descriptor);
          if (!success)
            await writer.db.delete(instanceSettings).where(eq(instanceSettings.key, "github_app"));
          args[6] = async (dispatch) => {
            const write = () => {
              writes();
              dispatch();
            };
            if (race === "direct removal") await fence(write);
            else await executeDispatchPolicy({ db: reader.db, authority }, descriptor, write);
          };
          return original(...args);
        });
      }
      const fetch = vi.fn(async (_url: string, init: RequestInit) => {
        if (success || atSocket) {
          if (typeof init.body !== "string") throw new Error("Missing token request body");
          expect(JSON.parse(init.body)).toMatchObject({ repository_ids: [41] });
          return Response.json(
            {
              token: "installation-test",
              expires_at: new Date(Date.now() + 3600000).toISOString(),
              permissions: { metadata: "read", contents: "write", workflows: "write" },
              repositories: [{ id: 41 }],
              repository_selection: "selected",
            },
            { status: 201 },
          );
        }
        await setConflict(ref.remoteId);
        return new Response(null, {
          status: 401,
          headers: { date: new Date(Date.now() + 120000).toUTCString() },
        });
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
        } else {
          await expect(operation).rejects.toMatchObject(
            race === "demotion"
              ? deniedRecovery
              : race === "issuer removal" || atSocket
                ? unresolved
                : staleRecovery,
          );
          if (!atSocket) expect(sendRuntimeCommand).not.toHaveBeenCalled();
          expect(await conflictRevision(ref.remoteId)).toEqual(expect.any(String));
        }
        if (atSocket) {
          expect(sendRuntimeCommand).toHaveBeenCalledOnce();
          expect(writes).toHaveBeenCalledTimes(success ? 1 : 0);
        }
        expect(loadCredentials).toHaveBeenCalledOnce();
        expect(fetch).toHaveBeenCalledTimes(race === "clock skew" || success || atSocket ? 1 : 0);
      } finally {
        vi.unstubAllEnvs();
        mint.mockRestore();
      }
    },
  );

  it.each(["current", "demotion", "revision"] as const)(
    "checks recovery authority at the relay socket (%s)",
    async (race) => {
      await create();
      const ref = await attachRemote();
      await setConflict(ref.remoteId);
      const input = await reviewed(ref);
      const send = vi.mocked(sendRuntimeCommand);
      const original = send.getMockImplementation();
      if (!original) throw new Error("Missing runtime mock");
      const writes = vi.fn();
      const relay = vi.fn(async (...args: Parameters<typeof sendRuntimeCommand>) => {
        const authority = args[3];
        if (!authority || !args[6]?.policy) throw new Error("Missing dispatch fence");
        const descriptor = structuredClone(args[6].policy);
        validateDispatchPolicy(descriptor);
        if (race === "revision") await setConflict(ref.remoteId);
        if (race === "demotion") await writer.db.update(members).set({ role: "member" });
        args[6] = async (dispatch) => {
          await executeDispatchPolicy({ db: reader.db, authority }, descriptor, () => {
            writes();
            dispatch();
          });
        };
        return original(...args);
      });
      send.mockImplementation(relay);
      const operation = remoteApi().reverify(input);
      if (race === "current") await expect(operation).resolves.toEqual(verified);
      else
        await expect(operation).rejects.toMatchObject(
          race === "revision" ? staleRecovery : deniedRecovery,
        );
      expect(relay).toHaveBeenCalled();
      expect(writes).toHaveBeenCalledTimes(race === "current" ? 2 : 0);
    },
  );

  it("only explicit PAT recovery clears an exact conflict", async () => {
    await create();
    const ref = await attachRemote();
    const revision = await setConflict(ref.remoteId);
    await probeRemote(reader.db, setup);
    expect(await conflictRevision(ref.remoteId)).toBe(revision);
    await expect(remoteApi().reverify(await reviewed(ref))).resolves.toEqual(verified);
    expect(await conflictRevision(ref.remoteId)).toBeNull();
  });

  it.each(["demotion", "new conflict", "grant loss", "expiry", "deletion"] as const)(
    "refuses otherwise valid repository recovery after %s",
    async (race) => {
      const pat = await create();
      const ref = await attachRemote();
      let revision = await setConflict(ref.remoteId);
      await writer.db.update(members).set({ role: "owner" });
      nextProof = {
        repoUrl: REPO,
        resolve: async (proof) => {
          if (race === "expiry") return { ...proof, expiresAt: new Date(0).toISOString() };
          if (race === "deletion")
            await writer.db.update(projects).set({ canvasDeletionStartedAt: new Date() });
          else if (race === "demotion")
            await writer.query("UPDATE members SET role='member' WHERE user_id=$1", [actorUserId]);
          else if (race === "grant loss")
            await writer.query(
              "DELETE FROM account_integration_projects WHERE account_integration_id=$1",
              [pat.integrationId],
            );
          else revision = await setConflict(ref.remoteId);
          return proof;
        },
      };
      await expect(remoteApi().reverify(await reviewed(ref))).rejects.toMatchObject(
        race === "new conflict"
          ? staleRecovery
          : race === "demotion" || race === "deletion"
            ? deniedRecovery
            : unresolved,
      );
      expect(await conflictRevision(ref.remoteId)).toBe(revision);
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

  it.each(["retained", "revoked"] as const)(
    "rechecks the %s historical commit grant after unsent account lock contention",
    async (grant) => {
      const { open, href, integrationId } = await commitHistory();
      const sends = vi.mocked(sendRuntimeCommand);
      sends.mockClear();
      probesSent = 0;
      const verified = vi.fn((proof: Verification) => Promise.resolve(proof));
      nextProof = { repoUrl: REPO, resolve: verified };
      await holder.query("BEGIN");
      try {
        await holder.query("SELECT id FROM accounts WHERE id=$1 FOR UPDATE", [accountId]);
        using retry = vi.spyOn(contentionRetryClock, "sleep").mockImplementationOnce(async () => {
          expect(probesSent).toBe(0);
          expect(verified).not.toHaveBeenCalled();
          if (grant === "revoked") {
            await holder.query(
              "DELETE FROM account_integration_projects WHERE account_integration_id=$1 AND project_id=$2",
              [integrationId, PROJECT],
            );
          }
          await holder.query("COMMIT");
        });
        expect(await open()).toBe(grant === "revoked" ? null : href);
        expect(retry).toHaveBeenCalledOnce();
        expect(probesSent).toBe(grant === "revoked" ? 0 : 1);
        expect(verified).toHaveBeenCalledTimes(grant === "revoked" ? 0 : 1);
      } finally {
        await holder.query("ROLLBACK");
      }
    },
  );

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

  it.each(["grant", "retirement", "conflict"] as const)(
    "refuses historical commit on %s at final admission",
    async (change) => {
      const { open, input, integrationId } = await commitHistory();
      const coverage = await import("@/server/git/remote-connection");
      const lock = coverage.lockRemoteCoverage;
      const mutate = vi.fn(async () => {
        if (change === "grant")
          await writer.query(
            "DELETE FROM account_integration_projects WHERE account_integration_id=$1",
            [integrationId],
          );
        else if (change === "retirement")
          await writer.query(
            "UPDATE project_git_remotes SET state='retired',is_default=false WHERE id=$1",
            [input.remoteId],
          );
        else
          await writer.query(
            "UPDATE project_git_remotes SET repository_conflict_revision=$1 WHERE id=$2",
            [randomUUID(), input.remoteId],
          );
      });
      // The forge has given a valid answer. Change the DB as final confirmation
      // starts, independently of dispatch, browser caches and notifications.
      nextProof = {
        repoUrl: REPO,
        resolve: (proof) => {
          vi.spyOn(coverage, "lockRemoteCoverage").mockImplementationOnce(async (...args) => {
            await mutate();
            return lock(...args);
          });
          return Promise.resolve(proof);
        },
      };
      try {
        expect(await open()).toBeNull();
        expect(mutate).toHaveBeenCalledOnce();
        await mutate.mock.results[0]?.value;
      } finally {
        vi.mocked(coverage.lockRemoteCoverage).mockRestore();
      }
    },
  );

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

  it("rejects historical commit re-pointing during proof and refuses to borrow the original fact", async () => {
    const { api, input, open } = await commitHistory();
    const sha = "d".repeat(40);
    nextProof = {
      repoUrl: REPO,
      resolve: async (proof) => {
        await writer.query(
          "UPDATE artifacts SET ref_data=jsonb_set(ref_data,'{sha}',to_jsonb($1::text)) WHERE id=$2",
          [sha, input.artifactId],
        );
        return proof;
      },
    };
    expect(await open()).toBeNull();
    expect(nextProof).toBeUndefined();
    expect(await open()).toBeNull();
    expect(await api.resolveHistoricalCommitLink({ ...input, sha })).toBeNull();
  });

  it("rejects a revoked historical commit reader before send", async () => {
    const { open } = await commitHistory();
    const before = vi.fn(revokeReader);
    const sent = interceptRemoteSend("direct", before);
    expect(await open()).toBeNull();
    expect(before).toHaveBeenCalledOnce();
    expect(sent).not.toHaveBeenCalled();
  });

  it("rejects unpinned historical commits without a probe", async () => {
    const { input, open } = await commitHistory();
    await writer.db.update(tasks).set({ remoteId: null }).where(eq(tasks.id, input.taskId));
    const sends = vi.mocked(sendRuntimeCommand);
    sends.mockClear();
    expect(await open()).toBeNull();
    expect(sends).not.toHaveBeenCalled();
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

  it.each(["fix/../metrics", " fix/retry+metrics", "fix/retry+metrics "])(
    "rejects invalid or inexact historical branch %j before provider work",
    async (branch) => {
      const { checkAll } = await historicalBranch(branch);
      await create();
      const sends = vi.mocked(sendRuntimeCommand);
      sends.mockClear();
      await checkAll(null);
      expect(sends).not.toHaveBeenCalled();
    },
  );

  it("reveals no historical destination to an authenticated member of another account", async () => {
    const { sidebar, taskId } = await historicalBranch();
    await create();
    const id = "other-account";
    await seedAccount(writer.db, { id, slug: id });
    await writer.db.insert(users).values({ id, email: "outsider@fixtures.test", name: "outsider" });
    await writer.db
      .insert(members)
      .values({ id, organizationId: id, userId: id, role: "owner", createdAt: new Date() });
    const outsider = taskRouter.createCaller(apiContext(id));
    const sends = vi.mocked(sendRuntimeCommand);
    sends.mockClear();
    for (const item of [sidebar, { taskId, eventId: v35Id }, { taskId, eventId: sshId }])
      await expect(outsider.resolveHistoricalBranchLink(item)).rejects.toMatchObject({
        code: "NOT_FOUND",
        message: "Task not found",
      });
    expect(sends).not.toHaveBeenCalled();
  });

  it("rejects ambiguous or conflicting historical branch evidence before dispatch", async () => {
    const { api, taskId, checkAll, push, sidebar } = await historicalBranch();
    await create();
    const sends = vi.mocked(sendRuntimeCommand);
    sends.mockClear();
    await expect(
      api.resolveHistoricalBranchLink({ ...sidebar, repoUrl: OTHER_REPO } as typeof sidebar),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      taskRouter
        .createCaller({ ...apiContext(), session: null })
        .resolveHistoricalBranchLink(sidebar),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await writer.query("UPDATE events SET payload=payload-'artifactId' WHERE id=$1", [v35Id]);
    expect(await api.resolveHistoricalBranchLink({ taskId, eventId: v35Id })).toBeNull();
    await writer.query("UPDATE git_push_requests SET forge_repo_id='42'");
    await checkAll(null);
    await writer.db.insert(gitPushRequests).values({
      ...push,
      id: "other",
      completedAt: sql`(SELECT created_at FROM artifacts WHERE id = ${sidebar.artifactId})`,
    });
    await checkAll(null);
    await writer.query("UPDATE git_push_requests SET forge_repo_id='41'");
    await checkAll(null);
    await writer.query("DELETE FROM git_push_requests");
    await checkAll(null);
    expect(sends).not.toHaveBeenCalled();
  });

  it("returns no historical link on contention or failed proof and refreshes on next open", async () => {
    const { open, href } = await historicalBranch();
    await create();
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM members WHERE user_id=$1 FOR UPDATE", [actorUserId]);
    try {
      expect(await open()).toBeNull();
    } finally {
      await holder.query("ROLLBACK");
    }
    vi.mocked(sendRuntimeCommand)
      .mockRejectedValueOnce(new Error(TOKEN))
      .mockRejectedValueOnce(new Error(TOKEN));
    expect(await open()).toBeNull();
    expect(await open()).toBe(href);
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

  it.each(["direct", "relay"] as const)(
    "checks historical reader at %s send and rejects a revoked viewer",
    async (channel) => {
      const { open, ref } = await historicalBranch();
      await create();
      const before = vi.fn(revokeReader);
      const sent = interceptRemoteSend(channel, before);
      expect(await open()).toBeNull();
      expect(before).toHaveBeenCalledOnce();
      expect(sent).not.toHaveBeenCalled();
      const sends = vi.mocked(sendRuntimeCommand);
      sends.mockClear();
      await expect(open()).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(sends).not.toHaveBeenCalled();
      expect(await conflictRevision(ref.remoteId)).toBeNull();
    },
  );

  it("settles a contrary observation received after historical reader removal", async () => {
    const { open, ref } = await historicalBranch();
    await create();
    exactSetupMismatch(revokeReader);
    expect(await open()).toBeNull();
    expect(await conflictRevision(ref.remoteId)).toEqual(expect.any(String));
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

  it("cancels a held historical commit success on removal of its only GitHub App grant", async () => {
    const { open, input, href, integrationId } = await commitHistory("app");
    const tab = {
      opener: null,
      closed: false,
      document: { URL: "about:blank" } as Document,
      close() {
        this.closed = true;
      },
    };
    const navigate = vi.fn();
    const socket = {
      readyState: 1 as const,
      send(text: string) {
        const signal = parseUserSignalJson(text);
        if (signal?.type === "projectChanged")
          cancelHistoricalBranchOpensForProject(signal.projectId);
      },
    };
    const off = registerUserSubscriber(
      { accountId, userId: actorUserId, membershipId: "pat-admin-membership" },
      socket as import("ws").WebSocket,
    );
    const release = Promise.withResolvers<string>();
    setHistoricalCommitSocket(socket);
    try {
      await withMintServer(
        () => 200,
        async () => {
          const success = Promise.withResolvers<string | null>();
          const pending = startHistoricalBranchOpen(input, PROJECT, {
            reserve: () => tab,
            resolve: async () => {
              success.resolve(open());
              return release.promise;
            },
            isCurrent: () => true,
            navigate,
          });
          expect(await success.promise).toBe(href);
          await accountGithubAppRouter.createCaller(apiContext()).remove({ integrationId });
          expect(tab.closed).toBe(true);
          release.resolve(href);
          expect(await pending.outcome).toBe("stale");
          expect(navigate).not.toHaveBeenCalled();
        },
      );
    } finally {
      off();
      setHistoricalCommitSocket(null);
      release.resolve(href);
    }
  });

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

  it.each(["remove", "rotate", "replace", "skew"])("hosted stored issuer %s", async (mode) => {
    const ref = await attachRemote();
    await app("90");
    await storeIssuer();
    await withMintServer(
      (n) => (mode === "skew" && n === 1 ? 401 : 200),
      async (posts) => {
        const prepare = () => prepareRemoteCredential(reader.db, ref, "fetch");
        await expect(prepare()).rejects.toThrow();
        expect(posts()).toBe(mode === "skew" ? 1 : 0);
        if (mode === "rotate") {
          await prepare();
          await prepare();
          expect(posts()).toBe(1);
        }
      },
      async (attempt) => {
        if (attempt !== (mode === "skew" ? 2 : 1)) return;
        await writer.db.delete(instanceSettings).where(eq(instanceSettings.key, "github_app"));
        if (mode === "rotate" || mode === "replace") await storeIssuer();
        if (mode === "replace")
          await writer.query(
            "update instance_settings set value=jsonb_set(value,'{appId}','12345') where key='github_app'",
          );
      },
      true,
    );
  });

  it("hosted App credentials coalesce a scoped mint and cache the skew retry", async () => {
    const ref = await attachRemote();
    await app("90");
    await withMintServer(
      (n) => (n === 1 ? 401 : 200),
      async (posts) => {
        const prepare = (db: AppDb) => prepareRemoteCredential(db, ref, "fetch");
        const [initial] = await Promise.all([prepare(reader.db), prepare(writer.db)]);
        expect(posts()).toBe(2);
        await prepare(reader.db);
        expect(posts()).toBe(2);
        await renewRemoteCredential(reader.db, initial);
        await prepare(reader.db);
        expect(posts()).toBe(3);
      },
    );
  });

  it.each(["project", "definition", "skew retry"])(
    "hosted App provider reports unsent contention at %s mint fence",
    async (mode) => {
      const ref = await attachRemote();
      await app("90");
      const { runtimeId } = await createTestRuntime(writer.db, { accountId });
      await connectTestRuntime(writer.db, runtimeId, {
        session: registerStubRuntimeSocket(runtimeId, ["repository-bound-reads-v1"]),
      });
      const provider = await createRemoteProvider(reader.db, ref);
      const retry = mode === "skew retry";
      const { lockGitCoverageChange } = await import("@/server/git/coverage-gates");
      const gate = makeGate();
      await withMintServer(
        (n) => (retry && n === 1 ? 401 : 200),
        async (posts) => {
          const running = provider.branchRules("main");
          try {
            await awaitGateBeforeSettle(gate, running, "ordinary mint DNS");
            await holder.db.transaction(async (tx) => {
              if (mode === "definition")
                await tx.execute(sql`select id from account_integrations where id='90' for update`);
              else await lockGitCoverageChange(tx, accountId, PROJECT);
              gate.release();
              await expect(running).rejects.toMatchObject({
                name: "UnsentDispatchContentionError",
                contentionKind: "55P03",
              });
            });
          } finally {
            gate.release();
          }
          expect(posts()).toBe(retry ? 1 : 0);
          expect(sendRuntimeCommand).not.toHaveBeenCalled();
          expect(await writer.db.$count(externalFailureCauses)).toBe(0);
        },
        async (attempt) => {
          if (attempt !== (retry ? 2 : 1)) return;
          gate.arrive();
          await gate.released;
        },
      );
    },
  );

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

  it.each(["default", "retry", "issuer", "member", "conflict"] as const)(
    "prevents a stale settings token POST after admission: %s",
    async (race) => {
      const signal = vi.spyOn(userSignals, "publishProjectChanged");
      try {
        const f = await branchEdit("app");
        const gate = makeGate();
        const retry = race === "retry";
        await withMintServer(
          (n) => (retry && n === 1 ? 401 : 200),
          async (posts) => {
            const operation = f.save();
            try {
              await awaitGateBeforeSettle(gate, operation, "settings token DNS");
              if (race === "default" || retry) await f.switchDefault();
              if (race === "issuer")
                await writer.db
                  .delete(instanceSettings)
                  .where(eq(instanceSettings.key, "github_app"));
              if (race === "member") await revokeReader();
              if (race === "conflict") await setConflict(f.ref.remoteId);
            } finally {
              gate.release();
            }
            if (race === "default" || retry) await expect(operation).rejects.toMatchObject(reload);
            else await expect(operation).rejects.toThrow();
            expect(posts()).toBe(retry ? 1 : 0);
            expect(sendRuntimeCommand).not.toHaveBeenCalled();
            expect(await f.read()).toMatchObject({ defaultBranch: "main" });
            expect(signal).not.toHaveBeenCalled();
          },
          async (attempt) => {
            if (attempt !== (retry ? 2 : 1)) return;
            gate.arrive();
            await gate.released;
          },
        );
      } finally {
        signal.mockRestore();
        vi.unstubAllEnvs();
      }
    },
  );

  it.each(["direct", "relay"] as const)(
    "fences the settings version at the %s socket after App mint",
    async (channel) => {
      const signal = vi.spyOn(userSignals, "publishProjectChanged");
      try {
        const f = await branchEdit("app");
        await withMintServer(
          () => 200,
          async (posts) => {
            const before = vi.fn(f.switchDefault);
            const sent = interceptRemoteSend(channel, before);
            await expect(f.save()).rejects.toMatchObject(reload);
            expect(posts()).toBe(1);
            expect(before).toHaveBeenCalledOnce();
            expect(sent).not.toHaveBeenCalled();
            expect(await f.read()).toMatchObject({ isDefault: true, defaultBranch: "main" });
            expect(signal).not.toHaveBeenCalled();
            const current = interceptRemoteSend(channel);
            const { version } = await remoteApi().get({ accountId, projectId: PROJECT });
            await remoteApi().updateBranch({ ...f.ref, version, defaultBranch: "stable/v2" });
            expect(current).toHaveBeenCalledOnce();
            expect(signal).toHaveBeenCalledExactlyOnceWith(reader.db, PROJECT);
            expect(await f.read()).toMatchObject({ defaultBranch: "stable/v2" });
          },
        );
      } finally {
        signal.mockRestore();
        vi.unstubAllEnvs();
      }
    },
  );

  it.each([
    ["app", "grant", "send"],
    ["app", "issuer", "send"],
    ["gitlab", "grant", "send"],
    ["app", "grant", "reply"],
    ["app", "issuer", "reply"],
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

  it("checks readiness without writing or publishing an unchanged settings branch", async () => {
    const f = await branchEdit("gitlab", "main");
    const before = await f.read();
    const signal = vi.spyOn(userSignals, "publishProjectChanged");
    try {
      await expect(f.save()).resolves.toEqual({ blockers: [] });
      expect(await f.read()).toEqual(before);
      await writer.db.insert(projectBranchRules).values({
        projectId: PROJECT,
        remoteId: f.ref.remoteId,
        repoUrl: sql`(select repo_url from project_git_remotes where id=${f.ref.remoteId})`,
        gitProvider: sql`(select git_provider from project_git_remotes where id=${f.ref.remoteId})`,
        branch: "main",
        requiresSignedCommits: true,
        checkedAt: new Date(),
      });
      await expect(f.save()).rejects.toMatchObject(reload);
      expect(await f.read()).toEqual(before);
      expect(signal).not.toHaveBeenCalled();
    } finally {
      signal.mockRestore();
    }
  });

  it.each([
    "default",
    "retirement",
    "winner",
    "conflict",
    "member",
    "deletion",
    "deadline",
    "signed",
  ] as const)("rejects settings proof on %s after physical dispatch", async (race) => {
    const f = await branchEdit("pat");
    const signal = vi.spyOn(userSignals, "publishProjectChanged");
    const now = Date.now();
    const advance = race === "deadline" ? await installReadClock(now) : null;
    const gate = makeGate();
    probeReply = gate;
    const sent = interceptRemoteSend("relay");
    const operation = f.save();
    try {
      try {
        await awaitGateBeforeSettle(gate, operation, "branch response");
        expect(sent).toHaveBeenCalledOnce();
        switch (race) {
          case "default":
            await f.switchDefault();
            break;
          case "retirement":
            await writer.db.transaction((tx) => retireProjectRemote(tx, f.target, "retiring"));
            break;
          case "winner":
            await app("90");
            expect((await remoteConnections(reader.db, [f.ref]))[0]).toMatchObject({
              ready: true,
              kind: "github_app",
              integrationId: "90",
            });
            break;
          case "conflict":
            await setConflict(f.ref.remoteId);
            break;
          case "member":
            await revokeReader();
            break;
          case "deletion":
            await writer.db
              .update(projects)
              .set({ canvasDeletionStartedAt: new Date() })
              .where(eq(projects.id, PROJECT));
            break;
          case "deadline":
            if (!advance) throw new Error("Missing test clock");
            await advance(now + 120001);
            expect((await remoteConnections(reader.db, [f.ref]))[0]).toMatchObject({
              ready: true,
              kind: "pat",
            });
            break;
          case "signed":
            await writer.db.insert(projectBranchRules).values({
              projectId: PROJECT,
              remoteId: f.ref.remoteId,
              repoUrl: sql`(select repo_url from project_git_remotes where id=${f.ref.remoteId})`,
              gitProvider: sql`(select git_provider from project_git_remotes where id=${f.ref.remoteId})`,
              branch: "stable/v2",
              requiresSignedCommits: true,
              checkedAt: new Date(),
            });
            break;
        }
      } finally {
        gate.release();
      }
      await expect(operation).rejects.toMatchObject({
        code: race === "member" ? "FORBIDDEN" : race === "deletion" ? "NOT_FOUND" : "CONFLICT",
      });
      expect(await f.read()).toMatchObject({ defaultBranch: "main" });
      expect(signal).not.toHaveBeenCalled();
    } finally {
      signal.mockRestore();
    }
  });

  it.each(["demotion", "marker", "issuer", "coverage", "skew retry"] as const)(
    "rechecks recovery after held token DNS (%s)",
    async (race) => {
      const { ref, input } = await appRecovery();
      const gate = makeGate();
      const skew = race === "skew retry";
      try {
        await withMintServer(
          (n) => (skew && n === 1 ? 401 : 200),
          async (posts) => {
            const operation = remoteApi().reverify(input);
            try {
              await awaitGateBeforeSettle(gate, operation, "recovery token DNS");
              if (race === "demotion" || skew)
                await writer.db.update(members).set({ role: "member" });
              if (race === "marker") await setConflict(ref.remoteId);
              if (race === "issuer")
                await writer.db
                  .delete(instanceSettings)
                  .where(eq(instanceSettings.key, "github_app"));
              if (race === "coverage")
                await writer.db
                  .update(accountIntegrations)
                  .set({ coverage: [] })
                  .where(eq(accountIntegrations.id, "90"));
            } finally {
              gate.release();
            }
            await expect(operation).rejects.toMatchObject(
              race === "demotion" || skew
                ? deniedRecovery
                : race === "marker"
                  ? staleRecovery
                  : unresolved,
            );
            expect(posts()).toBe(skew ? 1 : 0);
            expect(sendRuntimeCommand).not.toHaveBeenCalled();
            expect(await conflictRevision(ref.remoteId)).toEqual(expect.any(String));
          },
          async (attempt) => {
            if (attempt !== (skew ? 2 : 1)) return;
            gate.arrive();
            await gate.released;
          },
        );
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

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

  it.each(["reader", "grant", "marker"] as const)(
    "rechecks historical %s during held DNS before a token POST",
    async (race) => {
      const { open, ref } = await appHistory();
      const gate = makeGate();
      await withMintServer(
        () => 200,
        async (posts) => {
          const pending = open();
          try {
            await awaitGateBeforeSettle(gate, pending, "token DNS");
            if (race === "reader") await revokeReader();
            if (race === "grant")
              await writer.db
                .delete(accountIntegrationProjects)
                .where(eq(accountIntegrationProjects.accountIntegrationId, "90"));
            if (race === "marker") await setConflict(ref.remoteId);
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
    },
  );

  it("refuses a second historical token POST on 421", async () => {
    const { open } = await appHistory();
    await withMintServer(
      (n) => (n === 1 ? 421 : 200),
      async (posts) => {
        expect(await open()).toBeNull();
        expect(posts()).toBe(1);
      },
    );
  });

  it("rechecks the historical reader between clock skew attempts", async () => {
    const { open } = await appHistory();
    let revoked = false;
    await withMintServer(
      (n) => (n === 1 ? 401 : 200),
      async (posts) => {
        expect(await open()).toBeNull();
        expect(revoked).toBe(true);
        expect(posts()).toBe(1);
      },
      async (n) => {
        if (n === 2) {
          await revokeReader();
          revoked = true;
        }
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

  it.each(["direct", "relay"] as const)(
    "blocks historical %s probe after App removal following mint",
    async (channel) => {
      const { open } = await appHistory();
      const remove = vi.fn(async () => {
        await writer.db.delete(instanceSettings).where(eq(instanceSettings.key, "github_app"));
      });
      const sent = interceptRemoteSend(channel, remove);
      await withMintServer(
        () => 200,
        async (posts) => {
          expect(await open()).toBeNull();
          expect(posts()).toBe(1);
          expect(remove).toHaveBeenCalledOnce();
          expect(sent).not.toHaveBeenCalled();
        },
      );
    },
  );

  it("stops historical work on a new marker before runtime send", async () => {
    const { open, ref } = await historicalBranch();
    await create();
    const sent = interceptRemoteSend("relay", async () => {
      await setConflict(ref.remoteId);
    });
    expect(await open()).toBeNull();
    expect(await conflictRevision(ref.remoteId)).toEqual(expect.any(String));
    expect(sent).not.toHaveBeenCalled();
  });

  async function seedRecoveryGroupBot(host?: string) {
    const bot = await seedGitlabBot(writer.db, {
      host,
      accountId,
      botUserId: "100",
      memberships: [{ kind: "group", path: "team", accessLevel: 30, membershipExpiresAt: null }],
    });
    await writer.query(
      `UPDATE account_integrations i SET config=i.config||jsonb_build_object('writeEvidence',
 jsonb_build_object('canPush',true,'secretId',s.id,'updatedAt',to_char(s.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')))
 FROM secrets s WHERE i.id=$1 AND s.scope_id=i.id`,
      [bot],
    );
    const { runtimeId } = await createTestRuntime(writer.db, { accountId });
    await connectTestRuntime(writer.db, runtimeId, {
      session: registerStubRuntimeSocket(runtimeId, ["repository-bound-reads-v1"]),
    });
  }

  it.each(["bot", "pat"] as const)(
    "reverifies a legacy GitLab pin over exact HTTPS with %s",
    async (kind) => {
      const host = kind === "bot" ? "gitlab.example:80" : "gitlab.example";
      const repoUrl = "http://" + host + "/team/subgroup/app";
      const transport = "https://" + host + "/team/subgroup/app";
      if (kind === "bot") await seedRecoveryGroupBot(host);
      else await create("gitlab");
      const remote = await writer.db.transaction((tx) =>
        insertProjectRemote(tx, {
          accountId,
          projectId: PROJECT,
          ...repositoryCoordinates(repoUrl),
          forgeRepoId: "41",
          defaultBranch: "main",
          state: "attached",
        }),
      );
      const ref = { accountId, projectId: PROJECT, remoteId: remote.id };
      expect(
        await recordRepositoryObservations(writer.db, accountId, [
          { gitProvider: "gitlab", repoUrl: transport, repoId: "42" },
        ]),
      ).toBe(1);
      const input = await reviewed(ref);
      const send = vi.mocked(sendRuntimeCommand);
      send.mockClear();
      send
        .mockImplementationOnce(async (...args) => ({
          ...(await acceptRuntimeCommand(...args)),
          result: {
            ok: true,
            value: { gitProvider: "gitlab", defaultBranch: "main", repoId: "41" },
          },
        }))
        .mockImplementationOnce(async (...args) => ({
          ...(await acceptRuntimeCommand(...args)),
          result: {
            ok: true,
            value: {
              gitProvider: "gitlab",
              repoUrl: transport,
              repoId: "41",
              owner: { userId: "100", login: "operator", email: null },
              expiresAt: null,
              membershipExpiresAt: null,
            },
          },
        }));
      await expect(remoteApi().reverify(input)).resolves.toEqual(verified);
      expect(send.mock.calls.map((call) => call[1])).toMatchObject([
        { repoUrl: transport, op: { type: "probe" } },
        { repoUrl: transport, op: { type: "verifyGitPatRepository", expectedRepositoryId: "41" } },
      ]);
      expect(
        await readProjectRemote(writer.db, { accountId, projectId: PROJECT, id: remote.id }),
      ).toMatchObject({ ...remote, repositoryConflictRevision: null });
    },
  );

  it.each(["history", "recovery"] as const)(
    "uses the frozen repository ID for group-only GitLab verification on %s",
    async (entry) => {
      await seedRecoveryGroupBot();
      const repoUrl = `${GITLAB_REPO}.git`;
      const ref = await attachRemote(repoUrl);
      const taskId = "historical-group-bot";
      if (entry === "history")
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
      const frozen = { gitProvider: "gitlab" as const, repoUrl: GITLAB_REPO, repoId: "41" };
      const invoke = async () =>
        entry === "history"
          ? currentHistoricalRepositorySource(
              reader.db,
              { ...ref, taskId, userId: actorUserId, membershipId: "pat-admin-membership" },
              frozen,
            )
          : remoteApi().reverify(await reviewed(ref));

      expect((await requireRemoteSelection(reader.db, { ...setup, repoUrl })).anchor).toMatchObject(
        {
          kind: "gitlab_bot",
          forgeRepoId: null,
          grant: { kind: "group", path: "team", userId: "100" },
        },
      );

      function mockSetup(branchlessReplacement: boolean) {
        vi.mocked(sendRuntimeCommand)
          .mockImplementationOnce(async (...args) => {
            expect(args[1]).toMatchObject({ repoUrl, op: { type: "probe" } });
            return {
              ...(await acceptRuntimeCommand(...args)),
              // GitLab's generic metadata probe cannot decode an empty
              // repository's null default branch and returns no ID.
              result: branchlessReplacement
                ? { ok: false, error: { class: "invalid", message: "Invalid default branch" } }
                : {
                    ok: true,
                    value: { gitProvider: "gitlab", defaultBranch: "main", repoId: "41" },
                  },
            };
          })
          .mockImplementationOnce(async (...args) => {
            expect(args[1]).toMatchObject({
              repoUrl,
              op: {
                type: "verifyGitPatRepository",
                expectedRepositoryId: "41",
                bot: { kind: "group", path: "team", userId: "100" },
              },
            });
            return {
              ...(await acceptRuntimeCommand(...args)),
              result: {
                ok: true,
                value: branchlessReplacement
                  ? {
                      denied: "repository_identity_mismatch",
                      repositoryObservation: { ...frozen, repoId: "42" },
                    }
                  : {
                      ...frozen,
                      owner: { userId: "100", login: "group_100_bot", email: null },
                      expiresAt: null,
                      membershipExpiresAt: null,
                    },
              },
            };
          });
      }

      if (entry === "recovery") await setConflict(ref.remoteId);
      mockSetup(false);
      await expect(invoke()).resolves.toEqual(entry === "history" ? frozen : verified);
      expect(await conflictRevision(ref.remoteId)).toBeNull();

      const previous = entry === "recovery" ? await setConflict(ref.remoteId) : null;
      mockSetup(true);
      if (entry === "history") await expect(invoke()).resolves.toBeNull();
      else await expect(invoke()).rejects.toMatchObject(unresolved);
      const revision = await conflictRevision(ref.remoteId);
      expect(revision).toEqual(expect.any(String));
      expect(revision).not.toBe(previous);
    },
  );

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

describePostgres("pinned Start signing settlement", () => {
  it.each([
    ["direct", "unrelated"],
    ["relay", "unrelated"],
    ["direct", "reactivated"],
    ["relay", "reactivated"],
  ] as const)("reproves Start at %s send with %s App competition", async (channel, mode) => {
    const env = await createPostgresTestEnv({
      label: "start_signing_send",
      schema: { kind: "app" },
    });
    const writer = await env.session("start-signing-writer");
    const sender = await env.session("start-signing-sender");
    const sent = vi.fn();
    const { instrumentPostgresPool } = await import("../helpers/postgres");
    const { sqlCounts } = await import("../helpers/sql-budget");
    const trace = instrumentPostgresPool(sender.db.$client);
    vi.stubEnv("E2E_DB", "postgres");
    try {
      const fixture = await scaffoldTask(writer.db);
      const { accountId, taskId, userId } = fixture;
      const { runtimeId } = await createTestRuntime(writer.db, { accountId });
      await connectTestRuntime(writer.db, runtimeId, {
        session: registerStubRuntimeSocket(runtimeId, [PINNED_START_BRANCH_CHECK_CAPABILITY]),
      });
      const [row] = await writer.db.select().from(tasks).where(eq(tasks.id, taskId));
      const selected = await readTaskRepositoryIdentity(writer.db, must(row, "saved task pin"));
      const install = await seedGithubAppInstallationFixture(writer.db, userId, {
        accountId,
        installationId: 870,
        targetLogin: "fixture",
        targetType: "User",
        repositorySelection: "selected",
        repositories: [{ fullName: "unrelated/remote", repoId: "870" }],
        state: mode === "reactivated" ? "uninstalled" : "active",
        pushReady: true,
      });
      const selectedBranch = (await readSelectedStartBranch(sender.db, selected)).provider(
        sender.db,
      );
      expect(selectedBranch.tryStaticStartPat).toBe(true);
      const inputs = { branch: selected.baseBranch, taskId, runtimeId };
      const send = async (...args: Parameters<typeof sendRuntimeCommand>) => {
        const [, command, , authority, , , fence] = args;
        if (command.type !== "ProviderOp" || command.op.type !== "checkStartBranch")
          throw new Error("Expected one combined Start probe");
        if (!authority || !fence?.policy) throw new Error("Missing dispatch policy");
        expect(fence.policy.args).toMatchObject({ tryStaticStartPat: true });
        expect(command.op).toEqual({
          type: "checkStartBranch",
          branch: selected.baseBranch,
          expectedRepositoryId: selected.verifiedOwner.repositoryId,
        });
        expect(command).not.toHaveProperty("tryStaticStartPat");
        if (mode === "reactivated")
          await writer.db.transaction(async (tx) => {
            await lockAccountDeletionAuthority(tx, accountId);
            await lockGitCoverageChange(tx, accountId);
            const fullName = new URL(selected.savedUrl).pathname.slice(1);
            await tx
              .update(accountIntegrations)
              .set({
                disabledAt: null,
                disabledReason: null,
                coverage: [
                  {
                    fullName,
                    key: fullName.toLowerCase(),
                    repoId: selected.verifiedOwner.repositoryId,
                  },
                ],
              })
              .where(eq(accountIntegrations.id, install.integrationId));
          });
        if (channel === "direct") await runSendBoundary(args, sent);
        else {
          const descriptor = structuredClone(fence.policy);
          validateDispatchPolicy(descriptor);
          try {
            await executeDispatchPolicy({ db: sender.db, authority, command }, descriptor, sent);
          } catch (error) {
            if (!(error instanceof Error)) throw error;
            throw restoreRuntimeRelayError(error);
          }
        }
        // The authorized synchronous send is over before either result arrives.
        return {
          ...(await acceptRuntimeCommand(runtimeId, command, undefined, authority)),
          result: {
            ok: true,
            value: {
              signing: { ok: true, value: { requiresSignedCommits: false } },
              existence: { ok: true, value: { exists: true } },
            },
          },
        };
      };
      const sendCommand = vi.mocked(sendRuntimeCommand);
      sendCommand.mockClear();
      trace.start();
      await sendCommand.withImplementation(send, async () => {
        const operation = settleFirstStartBranch(sender.db, selectedBranch, inputs);
        if (mode === "reactivated") await expect(operation).rejects.toThrow();
        else await expect(operation).resolves.toEqual({ exists: true });
      });
      expect(sendCommand).toHaveBeenCalledOnce();
      expect(sent).toHaveBeenCalledTimes(mode === "reactivated" ? 0 : 1);
      const acquisitions = trace.queries.filter((q) =>
        q.sql.startsWith("WITH start_pat_competitors AS"),
      );
      expect(acquisitions).toHaveLength(2);
      expect(acquisitions.every((q) => q.sql.includes("ORDER BY i.id FOR SHARE NOWAIT"))).toBe(
        true,
      );
      if (mode === "unrelated")
        expect(sqlCounts(trace.queries, trace.checkouts)).toMatchObject({
          statements: 29,
          transactions: 2,
          commits: 2,
          rollbacks: 0,
          checkouts: 5,
        });
    } finally {
      trace.restore();
      vi.unstubAllEnvs();
      await env.destroy();
    }
  });

  it.each([
    "selected",
    "all",
    "competitor before CAS",
    "competitor after gate",
    "retained competitor reactivated",
    "retained competitor contended",
    "temporarily ineligible competitor",
    "replaced grant",
    "changed access mode",
    "retired key",
    "expired PAT",
    "superseded rule",
    "contended key",
    "unknown unlock",
    "unknown write",
  ] as const)("reproves independent signing settlement: %s", async (mode) => {
    const env = await createPostgresTestEnv({
      label: "start_signing_cas",
      schema: { kind: "app" },
    });
    const seed = await env.session("signing-seed");
    const writer = await env.session("signing-writer", { eager: true });
    const pool = new Pool({ connectionString: env.url, max: 1 });
    const db = drizzle({ client: pool, relations: appRelations });
    const providerReply = makeGate();
    const settlementGate = makeGate();
    let settlementPid = 0;
    let roots = 0;
    let rollbacks = 0;
    let staticCoverageLocks = 0;
    let dmlCompleted = false;

    pool.on("connect", (client: PoolClient) => {
      // Driver fault and hold injection only at the two new autocommit cuts.
      const query = client.query.bind(client);
      const intercept = (statement: string | QueryConfig, ...args: never[]) => {
        const name = typeof statement === "string" ? statement : statement.text;
        const forward = () =>
          Reflect.apply(query, client, [statement, ...args]) as Promise<QueryResult>;
        if (name === "begin") roots++;
        if (name === "rollback") rollbacks++;
        if (name.startsWith("WITH start_pat_competitors AS")) staticCoverageLocks++;
        if (name.startsWith("WITH start_pat_account AS")) {
          settlementPid =
            "processID" in client && typeof client.processID === "number" ? client.processID : 0;
          settlementGate.arrive();
          if (
            mode === "competitor after gate" ||
            mode === "contended key" ||
            mode === "retained competitor contended"
          )
            return settlementGate.released.then(forward);
          if (mode === "unknown write")
            return forward().then(() => {
              dmlCompleted = true;
              throw new Error("Injected loss of signing write result");
            });
        }
        if (mode === "unknown unlock" && name.startsWith("SELECT pg_advisory_unlock_shared"))
          throw new Error("Injected loss of signing unlock result");
        return forward();
      };
      Object.defineProperty(client, "query", { value: intercept, configurable: true });
    });

    try {
      const fixture = await scaffoldTask(seed.db);
      const remote = must(await defaultProjectRemote(seed.db, fixture), "fixture remote");
      const { accountId, projectId, taskId, userId } = fixture;
      const ref = { accountId, projectId, remoteId: remote.id };
      if (mode === "all")
        await writer.query(
          "update account_integrations set access_mode='all_projects' where account_id=$1",
          [accountId],
        );
      vi.stubEnv("E2E_DB", "postgres");
      const exactRepository = {
        fullName: new URL(remote.repoUrl).pathname.slice(1),
        repoId: must(remote.forgeRepoId, "fixture repository identity"),
      };
      const insert = (state: "active" | "uninstalled" = "active", sameTarget = false) =>
        seedGithubAppInstallationFixture(writer.db, userId, {
          accountId,
          installationId: 870,
          targetLogin: "fixture",
          targetType: "User",
          repositorySelection: "selected",
          repositories: [
            sameTarget ? exactRepository : { fullName: "unrelated/remote", repoId: "870" },
          ],
          state,
          pushReady: true,
        });
      const knownUnproved = mode === "temporarily ineligible competitor";
      const competitorId =
        mode === "retained competitor reactivated" || mode === "retained competitor contended"
          ? (await insert("uninstalled", true)).integrationId
          : knownUnproved
            ? (await insert("active", true)).integrationId
            : null;
      if (knownUnproved)
        await writer.query(
          "update account_integrations set config=jsonb_set(config,'{capabilities,checkedAt}',to_jsonb('2099-01-01T00:00:00.000Z'::text)) where id=$1",
          [competitorId],
        );
      const { anchor } = await requireRemoteSelection(seed.db, ref);
      const advisory = await readRemoteCredentialConnectionAndAnchor(seed.db, ref, true);
      expect(advisory?.tryStaticStartPat).toBe(!knownUnproved);
      const slot = must(anchor.slot, "fixture credential slot");
      const unused = () => {
        throw new Error("Start must use the single checkStartBranch operation");
      };
      const checkStartBranch = vi.fn<SelectedBranchProvider["provider"]["checkStartBranch"]>(
        async () => {
          providerReply.arrive();
          await providerReply.released;
          return {
            signing: { ok: true, value: { requiresSignedCommits: false } },
            existence: { ok: true, value: { exists: true } },
          };
        },
      );
      const operation = settleFirstStartBranch(
        db,
        {
          anchor,
          ...(advisory?.tryStaticStartPat ? { tryStaticStartPat: true as const } : {}),
          provider: {
            checkStartBranch,
            branchPolicyEvidence: unused,
            branchRules: unused,
            checkBranch: unused,
            pushBranch: unused,
          },
        },
        { branch: "main", taskId, runtimeId: "provider-response" },
      );
      const outcome = operation.then(
        () => "started",
        () => "refused",
      );
      const accountCoverageKey = JSON.stringify(["git-coverage-v1", accountId, null]);
      const expectKeyFree = async () => {
        expect(
          await writer.query("select pg_try_advisory_xact_lock(hashtextextended($1,0)) AS free", [
            accountCoverageKey,
          ]),
        ).toEqual([{ free: true }]);
      };
      try {
        await awaitGateBeforeSettle(providerReply, operation, "provider response");
        expect(pool.idleCount).toBe(1);
        expect(roots).toBe(1);
        expect(rollbacks).toBe(0);
        expect(staticCoverageLocks).toBe(knownUnproved ? 0 : 1);
        await expectKeyFree();
        if (mode === "competitor before CAS") await insert();
        if (mode === "retained competitor reactivated")
          await writer.db.transaction(async (tx) => {
            await lockAccountDeletionAuthority(tx, accountId);
            await lockGitCoverageChange(tx, accountId);
            await tx
              .update(accountIntegrations)
              .set({
                disabledAt: null,
                disabledReason: null,
                coverage: [{ ...exactRepository, key: exactRepository.fullName.toLowerCase() }],
              })
              .where(eq(accountIntegrations.id, must(competitorId, "retained rival")));
          });
        if (mode === "replaced grant")
          await writer.db.transaction(async (tx) => {
            await lockAccountDeletionAuthority(tx, accountId);
            await lockGitCoverageChange(tx, accountId, projectId);
            await tx
              .delete(accountIntegrationProjects)
              .where(
                and(
                  eq(accountIntegrationProjects.accountIntegrationId, anchor.integrationId),
                  eq(accountIntegrationProjects.projectId, projectId),
                ),
              );
            await tx.insert(accountIntegrationProjects).values({
              accountId,
              accountIntegrationId: anchor.integrationId,
              projectId,
            });
          });
        if (mode === "changed access mode")
          await setGitPatAccess(writer.db, {
            accountId,
            actorUserId: userId,
            integrationId: anchor.integrationId,
            lifecycleRevision: anchor.lifecycleRevision,
            accessRevision: anchor.accessRevision,
            access: { mode: "all_projects" },
          });
        if (mode === "retired key")
          await writer.query("update account_keys set retire_requested_at=now() where id=$1", [
            slot.kid,
          ]);
        if (mode === "expired PAT")
          await writer.query(
            "update account_integrations set config=jsonb_set(config,'{expiresAt}',to_jsonb('2020-01-01T00:00:00.000Z'::text)) where id=$1",
            [anchor.integrationId],
          );
        if (mode === "superseded rule")
          await writer.query(
            "update project_branch_rules set checked_at=checked_at+interval '1 second', requires_signed_commits=true where remote_id=$1",
            [remote.id],
          );

        const beforeSettlement = roots;
        providerReply.release();
        if (mode === "competitor after gate") {
          await awaitGateBeforeSettle(settlementGate, operation, "CAS owns the competitor barrier");
          const mutation = insert();
          try {
            expect(await env.waitUntilBlocked(writer, { operation: mutation })).toContain(
              settlementPid,
            );
          } finally {
            settlementGate.release();
            await mutation;
          }
        }
        if (mode === "contended key" || mode === "retained competitor contended") {
          await awaitGateBeforeSettle(settlementGate, operation, "CAS before ordered locks");
          await writer.query("begin");
          try {
            if (mode === "contended key")
              await writer.query("select id from account_keys where id=$1 for update", [slot.kid]);
            else
              await writer.query("select id from account_integrations where id=$1 for update", [
                competitorId,
              ]);
            settlementGate.release();
            expect(await outcome).toBe("refused");
          } finally {
            await writer.query("rollback");
          }
        }
        const committedNoReply = mode === "unknown unlock" || mode === "unknown write";
        const refused = [
          "retained competitor reactivated",
          "retained competitor contended",
          "changed access mode",
          "retired key",
          "expired PAT",
          "superseded rule",
          "contended key",
          "unknown unlock",
          "unknown write",
        ].includes(mode);
        expect(await outcome).toBe(refused ? "refused" : "started");
        expect(settlementGate.wasReached()).toBe(!knownUnproved);
        expect(checkStartBranch).toHaveBeenCalledTimes(1);
        const fast = mode === "selected" || mode === "all" || mode === "competitor after gate";
        expect(roots - beforeSettlement).toBe(fast || committedNoReply ? 0 : 1);
        if (committedNoReply) {
          const next = await pool.query<{ pid: number }>("select pg_backend_pid() AS pid");
          expect(next.rows[0]?.pid).not.toBe(settlementPid);
          if (mode === "unknown write") expect(dmlCompleted).toBe(true);
        }
        await expectKeyFree();
        expect(
          await env.readCommitted(
            "select requires_signed_commits from project_branch_rules where remote_id=$1",
            [remote.id],
          ),
        ).toEqual([
          {
            requires_signed_commits:
              mode === "superseded rule" ? true : refused && !committedNoReply ? null : false,
          },
        ]);
      } finally {
        providerReply.release();
        settlementGate.release();
        await outcome;
      }
    } finally {
      vi.unstubAllEnvs();
      try {
        await pool.end();
      } finally {
        await env.destroy();
      }
    }
  });
});
