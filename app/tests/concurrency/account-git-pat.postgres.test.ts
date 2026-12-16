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
  assertRemoteCredential,
  renewRemoteCredential,
  createRemoteProvider,
  checkRemoteBranch,
  confirmRemoteProbe,
  probeRemote,
} from "@/server/git/remote-credentials";
import { currentHistoricalRepositorySource } from "@/server/git/source-authority";
import { getForgeTokenMinter, InAppForgeTokenMinter } from "@/server/git/forge-token-minter";
import { executeDispatchPolicy, validateDispatchPolicy } from "@/server/runtime/dispatch-policy";
import { registerStubRuntimeSocket } from "@/server/runtime/connection";
import { seedGitlabBot } from "../helpers/fake-gitlab-bot";
import { and, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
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
  remoteBranchRules,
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
import { refreshRemoteBranchRules } from "@/server/git/remote-branch-rules";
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
import { digest, originalPatAuthority, originalWebhookRemote } from "@/server/git/legacy-authority";
import { offlineBackfill } from "@/server/git/offline-backfill";
import { patSecretTimestamp, verifiedPatCoverage } from "@/server/git/pat-storage";
import {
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
      if (command.type === "SetGitPushSshPermission" || command.type === "SpawnAgent") return ack;
      if (command.type !== "ProviderOp")
        throw new Error(`Unexpected SSH fixture command: ${command.type}`);
      if (command.op.type === "checkUserPushAccess") {
        expect(command.repoUrl).toBe(command.provider === "github" ? REPO : PINNED_GITLAB);
        return { ...ack, result: { ok: true, value: { allowed: allowLinked } } };
      }
      if (command.op.type === "checkBranch") {
        expect(command.repoUrl).toBe(command.provider === "github" ? REPO : PINNED_GITLAB);
        expect(command.op).toMatchObject({ branch: "stable/v2", expectedRepositoryId: "41" });
        return { ...ack, result: { ok: true, value: { exists: true } } };
      }
      if (command.op.type === "branch_rules") {
        expect(command.repoUrl).toBe(REPO);
        if (command.op.branch === "maintenance/v1") {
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
    options: { pinUrl?: string; gitProvider?: "github" | "gitlab"; convert?: true } = {},
  ) {
    const gitProvider = options.gitProvider ?? "github";
    const s = await scaffoldTask(seed.db, {
      withWorker: false,
      coordinatorState: options.convert ? "unknown" : "idle",
    });
    const instanceId = crypto.randomUUID();
    const { runtimeId } = await createTestRuntime(seed.db, { accountId: s.accountId });
    const authority = registerStubRuntimeSocket(runtimeId, [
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
    await seed.db
      .update(projects)
      .set({ repoUrl: REPO, gitProvider, forgeRepoId: "41", defaultBranch: "main" })
      .where(eq(projects.id, s.projectId));
    await seed.db.delete(secrets).where(eq(secrets.scopeId, s.projectId));
    const repoUrl = options.pinUrl ?? REPO;
    await seed.db
      .update(agents)
      .set({
        runtimeId,
        turnIncarnationId: crypto.randomUUID(),
        executionProjectId: s.projectId,
        executionRepo: {
          kind: "git",
          projectId: s.projectId,
          repoUrl,
          effectiveRepoUrl: effectiveGitRepoUrl(repoUrl),
          defaultBranch: "main",
          gitProvider,
          readOnly: false,
          verifiedOwner: {
            provider: gitProvider,
            forgeOrigin: new URL(repoUrl).origin,
            repositoryId: "41",
          },
        },
      })
      .where(eq(agents.id, s.coordinator.id));
    const owner = { accountId: s.accountId, projectId: s.projectId };
    const repo = { repoUrl, origin: new URL(repoUrl).origin, gitProvider, forgeRepoId: "41" };
    const remote = options.convert
      ? await convertCheckout(owner, s.taskId, runtimeId, repo)
      : await seed.db.transaction((tx) =>
          insertProjectRemote(tx, { ...owner, ...repo, state: "attached", defaultBranch: "main" }),
        );
    if (!options.convert)
      await seed.db
        .update(tasks)
        .set({ runtimeId, remoteId: remote.id, baseBranch: "main", dirty: true })
        .where(eq(tasks.id, s.taskId));
    const key = await sealTestSecret(
      seed.db,
      s.accountId,
      "synthetic-ssh-key",
      sshKeyBinding(repoUrl),
    );
    return { ...s, runtimeId, authority, instanceId, remote, key };
  }

  async function convertCheckout(
    owner: { accountId: string; projectId: string },
    taskId: string,
    runtimeId: string,
    repo: { repoUrl: string; origin: string; gitProvider: string; forgeRepoId: string },
  ) {
    await seed.db
      .update(tasks)
      .set({ runtimeId, baseBranch: "maintenance/v1", dirty: true })
      .where(eq(tasks.id, taskId));
    await seed.db
      .delete(projectHookReconciles)
      .where(eq(projectHookReconciles.projectId, owner.projectId));
    const verifiedAt = new Date().toISOString();
    const manifest = {
      snapshotId: "retained",
      snapshotAt: verifiedAt,
      projects: [
        {
          ...owner,
          current: { ...repo, verifiedAt, webhookId: null, pat: null },
          code: [{ ...repo, taskId, defaultBranch: "main", settled: false }],
        },
      ],
    };
    const { baseline } = await offlineBackfill(seed.db, manifest, { mode: "preflight" });
    await offlineBackfill(seed.db, manifest, { mode: "apply", baseline, cutoverReady: true });
    await offlineBackfill(seed.db, manifest, { mode: "verify", baseline });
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
      await seed.db.insert(remoteBranchRules).values({
        projectId: f.projectId,
        remoteId: f.remote.id,
        forgeRepoId: "41",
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
      `SELECT requires_signed_commits FROM remote_branch_rules
       WHERE project_id = $1 AND remote_id = $2 AND forge_repo_id = '41' AND branch = 'main'`,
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

  it.each(["unlink", "link", "sibling", "checkout"])(
    "pinned token keeps the automatic writer across idle wakes (%s)",
    async (mode) => {
      const f = await pinnedFixture();
      const { pushCoordinatorIfDirty, pushCoordinator } = await import("@/server/engine/push");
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
      const wake = async () => {
        expect(await pushCoordinatorIfDirty(seed.db, f.taskId)).toEqual({ started: true });
        const [latest] = await writer.db
          .select()
          .from(gitPushRequests)
          .where(eq(gitPushRequests.taskId, f.taskId))
          .orderBy(sql`created_at desc, id desc`)
          .limit(1);
        return latest;
      };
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
        if (!failed) throw new Error("Missing failed push");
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
        expect(retry?.ownerEffectId).not.toBe(failed.ownerEffectId);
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
      await tx
        .update(projects)
        .set({ repoUrl: OTHER_REPO, forgeRepoId: "42" })
        .where(eq(projects.id, f.projectId));
    });
    return { ...f, observer };
  }

  it("pinned token resumes a converted custom-base checkout through renewal and landing", async () => {
    const f = await sshFixture({ convert: true });
    await createObserver(f, true);
    vi.stubEnv("UNC_TASK_REPOSITORY_EXECUTION", "1");
    const { respawnAgent } = await import("@/server/engine/lifecycle");
    const { pushCoordinator } = await import("@/server/engine/push");
    const { flushBackgroundWork } = await import("@/server/engine/background");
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
      executionRepo: { defaultBranch: "main" },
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
      repoUrl: REPO,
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
    expect(landed).toMatchObject({ state: "succeeded", defaultBranch: "maintenance/v1", headSha });
    await applyGitPushOutcome(seed.db, landed);
    expect(
      await env.readCommitted(
        "SELECT ref_data FROM artifacts WHERE task_id=$1 AND type='branch-pushed'",
        [f.taskId],
      ),
    ).toMatchObject([
      { ref_data: { branch: "b1", sha: headSha, repository: { forgeRepoId: "41" } } },
    ]);
  });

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
      const start = await startCoordinatorPush(seed.db, { taskId: f.taskId, origin: "auto" });
      if (!start.started) throw new Error(start.reason);
      atStartBoundary = async (args) => {
        await writer.db.insert(remoteBranchRules).values({
          projectId: f.projectId,
          remoteId: f.remote.id,
          forgeRepoId: "41",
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
            "UPDATE remote_branch_rules SET requires_signed_commits=true WHERE remote_id=$1",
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

  it("refreshes migrated coverage without widening grants and fences legacy witnesses on replacement", async () => {
    const { db } = writer;
    const projectId = PROJECT;
    const repository = { repoUrl: GITLAB_REPO, gitProvider: "gitlab" as const, forgeRepoId: "41" };
    await db
      .update(projects)
      .set({ ...repository, defaultBranch: "main" })
      .where(eq(projects.id, projectId));
    await putSealedSecret(db, {
      accountId,
      scope: "project",
      scopeId: projectId,
      name: SECRET_NAMES.gitToken,
      ...(await sign(TOKEN, GITLAB_ORIGIN)),
    });
    await writer.query(
      "update secrets set updated_at='2025-01-01 01:02:03.123456Z' where scope_id=$1",
      [projectId],
    );
    await db.delete(projectHookReconciles).where(eq(projectHookReconciles.projectId, projectId));
    const [stored] = await db
      .select({ secret: secrets, stamp: patSecretTimestamp() })
      .from(secrets)
      .where(eq(secrets.scopeId, projectId));
    if (!stored) throw new Error("Missing legacy PAT");
    const { id, kid, bindPurpose, bindTarget, bindLabel, ciphertext, last4 } = stored.secret;
    const verifiedAt = new Date().toISOString();
    const pat = {
      slot: "project/git_token",
      secretId: id,
      updatedAt: stored.stamp,
      sealedDigest: digest([kid, bindPurpose, bindTarget, bindLabel, ciphertext, last4]),
      owner: { login: "operator", email: null },
      expiresAt: null,
      membershipExpiresAt: new Date(Date.now() + 86400000).toISOString(),
      tokenRepository: true,
      tokenWrite: true,
      principalPush: true,
    };
    const current = { ...repository, origin: GITLAB_ORIGIN, verifiedAt, webhookId: null, pat };
    const manifest = {
      snapshotId: "backup",
      snapshotAt: verifiedAt,
      projects: [
        { accountId, projectId, current, code: [] },
        { accountId, projectId: OTHER_PROJECT, current: null, code: [] },
      ],
    };
    const { baseline } = await offlineBackfill(db, manifest, { mode: "preflight" });
    await offlineBackfill(db, manifest, { mode: "apply", baseline, cutoverReady: true });
    const witness = {
      accountId,
      projectId,
      provider: repository.gitProvider,
      repoUrl: repository.repoUrl,
      forgeRepoId: repository.forgeRepoId,
      secretId: id,
      secretUpdatedAt: new Date(stored.stamp).toISOString(),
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
      expect(await api.removalPreflight(edit)).toEqual({ blockers: [] });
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
    expect(await api.removalPreflight(edit)).toEqual({ blockers: [] });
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
    expect(await api.removalPreflight(edit)).toEqual({ blockers: [] });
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
    await writer.db
      .insert(artifacts)
      .values([
        { ...artifact, id: v35ArtifactId, refData: { branch, sha: v35Sha, repository } },
        artifact,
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
    return { api, ref, sidebar, taskId, branch, href, open, checkAll, push };
  }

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
    return history;
  }

  // Keep the App signer, production DNS/body preparation, Undici and dispatch
  // guards. Substitute only fixture credentials and a local token endpoint.
  async function withMintServer(
    status: (count: number) => number,
    run: (posts: () => number) => Promise<void>,
    prepare?: (attempt: number) => Promise<void>,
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
    const minter = new InAppForgeTokenMinter({
      loadCredentials: () => Promise.resolve(FAKE_GITHUB_APP_CREDENTIALS),
    });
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
      await writer.db.insert(remoteBranchRules).values({
        projectId: PROJECT,
        remoteId: f.ref.remoteId,
        forgeRepoId: "41",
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
            await writer.db.insert(remoteBranchRules).values({
              projectId: PROJECT,
              remoteId: f.ref.remoteId,
              forgeRepoId: "41",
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
