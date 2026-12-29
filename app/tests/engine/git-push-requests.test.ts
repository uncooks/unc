import { drainGitPushDeadlines } from "../helpers/git-push-deadlines";
import { hasLimitedLockWaits } from "@/server/runtime/authority-gate";
import { withoutSchedulerAdmission } from "@/server/scheduler/admission-context";
import { ulid } from "ulid";
import { claimEffects } from "@/server/task-state/effects/claim";
import { sshKeyBinding } from "@/lib/sealed-secret";
import { pinnedRepository } from "@/server/git/task-repository";
import { isDeepStrictEqual } from "node:util";
import { runtimeSignalReceiptIdentity } from "@/server/runtime/signal-receipt-identity";
import { canonicalVerifiedForgeOrigin } from "@/server/git/verified-repository-owner";
import { uiEventWireSchema } from "@/lib/ui-event-wire";
import { uiEventWireFromRow } from "@/server/ui/event-wire";
import { GithubAppTokenRefusedError } from "@/server/git/errors";
import { RepoNotReadyError } from "@/server/engine/repo";
import { publicFailureReason } from "@/server/engine/chat-failure-copy";
import * as userCredentialFences from "@/server/git/user-credential-fence";
import { useFakeContentionClock, LOCK_TIMEOUT_POLICY_ATTEMPTS } from "../helpers/contention-clock";
import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import { defineDispatchOwnerPolicy, executeDispatchPolicy } from "@/server/runtime/dispatch-policy";
import { z } from "zod";
import type { PullRequestStatus } from "@/server/git/provider-types";
import { rollbackBeforeCommit } from "../helpers/rollback-before-commit";
import { assertRuntimeIoOutsideTransaction } from "@/server/db/transaction-scope";
import { setTestDb } from "@/server/db/client";
import { installTestCodeTarget } from "../helpers/code-target";
import {
  assertCodeTargetRepository,
  CodeTargetRepositoryMismatchError,
} from "@/server/engine/code-target-launch";
import { fullGitShaSchema } from "@/server/db/json-types";
import { attachFixtureRepository, updateTaskPolicy } from "../helpers/fixtures";
import {
  compositeTaskEntitySelect,
  materializeSelectedTaskEntity,
} from "@/server/task-state/card-projection";
import { taskStateBadges, CODE_TARGET_PUSH_REFUSED_DETAIL } from "@/lib/task-state/presentation";
import { newWireCommandId } from "@/server/runtime/command-id";
import * as prHooks from "@/server/git/pr-hooks";
import { getForgeTokenMinter } from "@/server/git/forge-token-minter";
import { InstallationTokenCache } from "@/server/git/github-app/installation-token-cache";
import * as gitCredentials from "@/server/git/credentials";
import { seedVerifiedGitCoordinator } from "../helpers/verified-git-execution";
import * as remoteCredentials from "@/server/git/remote-credentials";
import { requireRemoteSelection } from "@/server/git/remote-connection";
import { readTaskRepositoryIdentity } from "@/server/git/task-repository";
import { sendPinnedTaskFetchRepo } from "@/server/engine/repo-fetch";
import { effectiveGitRepoUrl } from "@/server/git/repo-url";
import { patSecretTimestamp } from "@/server/git/pat-storage";
import { handleRepoFetchDue, REPO_FETCH_DUE_DEADLINE_MS } from "@/server/engine/repo-fetch-due";
import {
  defaultProjectRemote,
  insertProjectRemote,
  retireProjectRemote,
  setDefaultProjectRemote,
} from "@/server/git/project-remotes";
import { resolveRepoRuntimeTarget } from "@/server/engine/repo-runtime";
import { CONNECTION_CHANGED_MESSAGE } from "@/server/git/coverage-changed-error";
import { bumpFakeAccessRevision } from "../helpers/fake-coverage";
import { seedGitlabBot } from "../helpers/fake-gitlab-bot";
import {
  freezeLinkedPush,
  projectGitEnvelope,
  seedProjectGitToken,
  sealTestSecret,
  seedTestUserCredentialFence,
  seedTestGitPat,
} from "../helpers/secrets";
import {
  effectLeaseRemainingMs,
  effectRetryClock,
  shortenEffectLease,
} from "../helpers/effect-retry-clock";
import { getDb } from "@/server/db/client";
import { flushBackgroundWork } from "@/server/engine/background";
/**
 * Runtime pushes as `git_push_requests` rows: start, settlement from the
 * runtime's `GitPushFinished` (or the deadline), and the owner effect's
 * follow-ups.
 */
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import {
  agents,
  accountIntegrations,
  roles,
  users,
  artifacts,
  events,
  gitPushRequests,
  runtimeSignalReceipts,
  pendingAgentInputs,
  taskStates,
  credentialAccounts,
  runtimes,
  resultAttempts,
  secrets,
  taskEffects,
  tasks,
} from "@/server/db/schema";
import type { AppDb } from "@/server/db/client";
import {
  RUNTIME_PROTOCOL_VERSION,
  runtimeCommandBodySchema,
  type RuntimeCommandBody,
  type RuntimeSignal,
} from "@/server/runtime/protocol";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { buildMcpSession, mcpTaskState, scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import {
  TEST_RUNTIME_INSTANCE_ID,
  TEST_CONNECTION_ID,
  testSignalContext,
} from "../helpers/runtime-signal";

const { readySessions } = vi.hoisted(() => ({
  readySessions: new Map<
    string,
    { runtimeId: string; connectionId: string; activeConnectionSeq: number }
  >(),
}));

vi.mock("@/server/runtime/connection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/runtime/connection")>();
  const { currentRuntimeConnectionMock } = await import("../helpers/runtime-connection-mocks");
  const mock = currentRuntimeConnectionMock(actual, {
    authorityForRuntime: (runtimeId) => {
      const session = readySessions.get(runtimeId);
      return session
        ? {
            ...session,
            assertHeld: () => Promise.resolve(),
            runFenced: (db, mutate) => db.transaction(mutate),
          }
        : null;
    },
  });
  return {
    ...mock,
    authorityForRuntime: vi
      .spyOn(actual, "authorityForRuntime")
      .mockImplementation(mock.authorityForRuntime),
    isRuntimeConnected: vi
      .spyOn(actual, "isRuntimeConnected")
      .mockImplementation(mock.isRuntimeConnected),
    runtimeHasCapability: vi
      .spyOn(actual, "runtimeHasCapability")
      .mockImplementation(mock.runtimeHasCapability),
    readyRuntimeSessions: vi
      .spyOn(actual, "readyRuntimeSessions")
      .mockImplementation(() => [...readySessions.values()]),
    localReadySessions: vi
      .spyOn(actual, "localReadySessions")
      .mockImplementation(() => [...readySessions.values()]),
  };
});

vi.mock("@/server/runtime/commands", async () => {
  const { acceptRuntimeCommand, checkedSpyOn } = await import("../helpers/runtime-command-mocks");
  const actual = await vi.importActual<typeof import("@/server/runtime/commands")>(
    "@/server/runtime/commands",
  );
  checkedSpyOn(actual, "sendRuntimeCommand").mockImplementation(acceptRuntimeCommand);
  return actual;
});

const mockCreatePullRequest = vi.fn(
  (
    _operation: Extract<
      import("@/server/runtime/protocol").ProviderOperation,
      { type: "createPullRequest" }
    >,
  ) =>
    Promise.resolve({
      id: "pr-1",
      number: 42,
      webUrl: "https://github.com/o/r/pull/42",
      sourceRepositoryId: "7",
      targetRepositoryId: "7",
      headSha: HEAD,
    }),
);

const mockFindPullRequests = vi.fn<() => Promise<PullRequestStatus[]>>();

async function acceptPushRuntimeCommand(...args: Parameters<typeof sendRuntimeCommand>) {
  const cmd = args[1];
  const ack = await acceptRuntimeCommand(...args);
  if (cmd.type !== "ProviderOp") return ack;
  const { op } = cmd;
  switch (op.type) {
    case "findPullRequests":
      return { ...ack, result: { ok: true, value: await mockFindPullRequests() } };
    case "createPullRequest":
      return { ...ack, result: { ok: true, value: await mockCreatePullRequest(op) } };
    case "getPullRequest": {
      const pr = await mockCreatePullRequestResult();
      return { ...ack, result: { ok: true, value: pr } };
    }
    default:
      throw new Error(`Unexpected fixture provider operation: ${op.type}`);
  }
}

function mockCreatePullRequestResult(): Promise<PullRequestStatus> {
  return Promise.resolve({
    id: "pr-1",
    number: 42,
    webUrl: "https://github.com/o/r/pull/42",
    sourceRepositoryId: "7",
    targetRepositoryId: "7",
    headSha: HEAD,
    state: "open",
    headBranch: "b1",
    targetBranch: "main",
    mergeable: true,
    mergeCommitSha: null,
    mergedAt: null,
  });
}

import { CommandAckRejectedError, sendRuntimeCommand } from "@/server/runtime/commands";
import {
  CommandNotDispatchedError,
  CommandAckLostError,
  isRuntimeConnected,
  runtimeHasCapability,
} from "@/server/runtime/connection";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { handleRuntimeSignal } from "@/server/runtime/signals";
import {
  AUTO_PUSH_RETRY_LIMIT,
  GIT_PUSH_DEADLINE_REASON,
  GIT_PUSH_IGNORED_REASON,
  GIT_PUSH_OBSOLETE_REASON,
  driveGitPush,
  runGoalPush,
  prepareGitPushCredentialRenewal,
  sendGitPushCredentialRenewal,
  settleGitPush,
  startCoordinatorPush,
} from "@/server/engine/git-push-requests";
import {
  pushCoordinatorWithSshKey,
  pushCoordinator,
  pushCoordinatorIfDirty,
  recordBranchPushArtifact,
} from "@/server/engine/push";
import { registerUiTaskSubscriber } from "@/server/ui/hub";
import { taskEntityChangeFrameSchema, type TaskEntityChangeFrame } from "@/lib/task-entity-frame";
import { mcpSetTaskProgress } from "@/server/engine/goal-tools";
import { resolveTaskState } from "@/server/task-state/resolve";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import {
  acceptRuntimeCommand,
  runSendBoundary,
  setMockGitPushOutcome,
} from "../helpers/runtime-command-mocks";

const HEAD = fullGitShaSchema.parse("a".repeat(40));

beforeEach(() => {
  vi.spyOn(gitCredentials, "verifyGitTransportOwner").mockImplementation((_db, proof) => {
    const forgeOrigin = canonicalVerifiedForgeOrigin(proof.repoUrl, proof.provider);
    if (!forgeOrigin || !proof.forgeRepoId) throw new Error("Missing verified owner fixture");
    return Promise.resolve({
      provider: proof.provider,
      forgeOrigin,
      repositoryId: proof.forgeRepoId,
    });
  });
  readySessions.clear();
  vi.mocked(runtimeHasCapability).mockImplementation(
    (_runtimeId, capability) =>
      capability === "mcp-stdio-v1" || capability === "pinned-publication-v1",
  );
  process.env.VITEST = "true";
  process.env.UNC_PUBLIC_URL = "http://localhost:3000";
  vi.mocked(isRuntimeConnected).mockReturnValue(true);
  vi.mocked(sendRuntimeCommand).mockReset();
  vi.mocked(sendRuntimeCommand).mockImplementation(acceptPushRuntimeCommand);
  mockCreatePullRequest.mockClear();
  mockFindPullRequests.mockReset().mockResolvedValue([]);
  // A real runtime reports later, over the signal stream.
  setMockGitPushOutcome(() => "no-report");
});

afterEach(() => {
  vi.mocked(gitCredentials.verifyGitTransportOwner).mockRestore();
  setMockGitPushOutcome(null);
});

const PUSH_REPOSITORY = { repoUrl: "https://github.com/o/r", forgeRepoId: "7" };

function remoteRef(remote: { id: string; accountId: string; projectId: string }) {
  return { accountId: remote.accountId, projectId: remote.projectId, remoteId: remote.id };
}

async function setup(db: AppDb, repository = PUSH_REPOSITORY) {
  const s = await scaffoldTask(db, {
    coordinatorState: "idle",
    withWorker: false,
    repository,
  });
  const remote = await defaultProjectRemote(db, s);
  if (!remote?.forgeRepoId) throw new Error("Missing attached push repository");
  const credentialId = await seedTestGitPat(db, {
    accountId: s.accountId,
    gitProvider: remote.gitProvider,
    origin: remote.origin,
    projectIds: [s.projectId],
    repositories: [remote],
  });
  await seedVerifiedGitCoordinator(db, s, {
    repoUrl: remote.repoUrl,
    verifiedOwner: {
      provider: remote.gitProvider,
      forgeOrigin: remote.origin,
      repositoryId: remote.forgeRepoId,
    },
  });
  const { runtimeId } = await createTestRuntime(db, {
    accountId: s.accountId,
    name: "rt",
  });
  await db
    .update(runtimes)
    .set({
      status: "connected",
      activeConnectionId: TEST_CONNECTION_ID,
      activeConnectionSeq: 1,
      activeInstanceId: TEST_RUNTIME_INSTANCE_ID,
      connectionLeaseAt: new Date(),
    })
    .where(eq(runtimes.id, runtimeId));
  readySessions.set(runtimeId, {
    runtimeId,
    connectionId: TEST_CONNECTION_ID,
    activeConnectionSeq: 1,
  });
  await db
    .update(agents)
    .set({
      runtimeId,
      turnIncarnationId: crypto.randomUUID(),
      worktreePath: "/worktrees/b1",
      pid: 1234,
    })
    .where(eq(agents.taskId, s.taskId));
  await db.update(tasks).set({ dirty: true }).where(eq(tasks.id, s.taskId));
  return { ...s, runtimeId, remote, credentialId };
}

async function signal(runtimeId: string, payload: RuntimeSignal): Promise<void> {
  await handleRuntimeSignal(
    payload,
    testSignalContext({ runtimeId, signalId: crypto.randomUUID() }),
  );
  if (payload.type === "GitPushFinished")
    await runDueEffects(getDb(), ["git_push", "goal_reached_publish"]);
}

async function onlyRow(db: AppDb) {
  const rows = await db.select().from(gitPushRequests);
  expect(rows).toHaveLength(1);
  const [row] = rows;
  if (!row) throw new Error("push row missing");
  return row;
}

async function taskEvents(db: AppDb, taskId: string, eventType: string) {
  return db
    .select()
    .from(events)
    .where(and(eq(events.taskId, taskId), eq(events.eventType, eventType)));
}

async function branchPushed(db: AppDb, taskId: string) {
  return db
    .select()
    .from(artifacts)
    .where(and(eq(artifacts.taskId, taskId), eq(artifacts.type, "branch-pushed")));
}

async function prArtifacts(db: AppDb, taskId: string) {
  return db
    .select()
    .from(artifacts)
    .where(and(eq(artifacts.taskId, taskId), eq(artifacts.type, "pr")));
}

async function dirty(db: AppDb, taskId: string): Promise<boolean | undefined> {
  const [task] = await db.select({ dirty: tasks.dirty }).from(tasks).where(eq(tasks.id, taskId));
  return task?.dirty;
}

/** Run pending push follow-ups once their persisted retry gate opens. */
async function runDueEffects(
  db: AppDb,
  kinds: ("git_push" | "goal_reached_publish")[],
  limit = 10,
) {
  // The post-commit eager sweep must release its lease before the retry sweep.
  await flushBackgroundWork();
  await db
    .update(taskEffects)
    .set({ availableAt: new Date(Date.now() - 1_000) })
    .where(eq(taskEffects.state, "pending"));
  return runEffectSweep(db, { kinds, limit, now: await effectRetryClock(db, { kinds }) });
}

function gitPushCalls() {
  return vi
    .mocked(sendRuntimeCommand)
    .mock.calls.filter(([, command]) => command.type === "GitPush");
}

/** The forge web URL spells the project's repository with or without `.git`. */
function webRepoSpelling(url: string): string {
  return url.endsWith(".git") ? url.slice(0, -4) : `${url}.git`;
}

/** A group bot whose stored token is proven to push. */
async function seedPushBot(db: AppDb, accountId: string) {
  const bot = await seedGitlabBot(db, {
    accountId,
    host: "gitlab.com",
    memberships: [{ kind: "group", path: "o", accessLevel: 40, membershipExpiresAt: null }],
  });
  const [witness] = await db
    .select({ secretId: secrets.id, updatedAt: patSecretTimestamp() })
    .from(secrets)
    .where(eq(secrets.scopeId, bot));
  if (!witness) throw new Error("Missing GitLab bot slot");
  await db
    .update(accountIntegrations)
    .set({
      config: sql`jsonb_set(${accountIntegrations.config}, '{writeEvidence}',
        ${JSON.stringify({ ...witness, canPush: true })}::jsonb)`,
    })
    .where(eq(accountIntegrations.id, bot));
}

/** Link the actor's personal forge account, which never writes a new push. */
async function linkActor(db: AppDb, userId: string, providerId: "github" | "gitlab") {
  await seedTestUserCredentialFence(db, userId);
  await db
    .update(credentialAccounts)
    .set({ providerId, forgeLogin: "creator" })
    .where(eq(credentialAccounts.id, "link"));
}

describe("git push requests", () => {
  it.each(["live", "revoked"] as const)(
    "fences a pinned GitPush with a %s effect lease",
    async (owner) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const fixture = await setup(db);
        const started = await startCoordinatorPush(db, {
          taskId: fixture.taskId,
          origin: "manual",
        });
        if (!started.started) throw new Error(started.reason);
        const row = await onlyRow(db);
        if (!row.ownerEffectId) throw new Error("Missing durable push effect");
        const [claimed] = await claimEffects(db, { effectIds: [row.ownerEffectId], limit: 1 });
        if (!claimed) throw new Error("Missing claimed push effect");

        const wire = vi.fn();
        const ackMargins: number[] = [];
        let prepared = false;
        vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
          if (args[1].type !== "GitPush") return acceptRuntimeCommand(...args);
          if (!args[1].pinned || !args[6] || args[2] === undefined)
            throw new Error("Missing pinned push data");
          const timeoutMs = args[2];
          if (owner === "revoked") {
            await db
              .update(taskEffects)
              .set({ leaseToken: ulid() })
              .where(eq(taskEffects.id, claimed.id));
          } else await shortenEffectLease(db, claimed.id);
          prepared = true;
          await runSendBoundary(args, wire);
          ackMargins.push((await effectLeaseRemainingMs(db, claimed.id)) - timeoutMs);
          return {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: row.id,
            accepted: true,
            result: { pushId: row.id, started: true },
          };
        });
        await driveGitPush(db, started.pushId, {
          credential: { kind: "token" },
          leaseToken: claimed.leaseToken,
        });
        expect(prepared).toBe(true);
        expect(wire).toHaveBeenCalledTimes(owner === "live" ? 1 : 0);
        if (owner === "live") {
          expect(ackMargins).toHaveLength(1);
          expect(ackMargins[0]).toBeGreaterThan(2_000);
          expect(await onlyRow(db)).toMatchObject({ state: "running" });
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each([
    "live",
    "unlink before send",
    "relink before send",
    "auth rejection",
    "lost ACK then unlink",
  ] as const)(
    "fences a frozen linked GitLab writer and its independent exact probe (%s)",
    async (mode) => {
      const { db, pglite } = await createTestDatabase();
      const verify = vi.mocked(gitCredentials.verifyGitTransportOwner);
      try {
        const fixture = await setup(db, { repoUrl: "https://gitlab.com/o/r", forgeRepoId: "7" });
        await seedTestUserCredentialFence(db, fixture.userId);
        const link = eq(credentialAccounts.id, "link");
        await db
          .update(credentialAccounts)
          .set({ providerId: "gitlab", forgeLogin: "writer" })
          .where(link);
        const started = await startCoordinatorPush(db, {
          taskId: fixture.taskId,
          origin: "manual",
          actorUserId: fixture.userId,
        });
        if (!started.started) throw new Error(started.reason);
        const frozen = await freezeLinkedPush(db, started.pushId);
        expect(frozen).toMatchObject({
          sendAttempts: 0,
          credentialPrincipal: "user:link",
          command: { authScheme: "gitlab_oauth", probeAuthority: { kind: "pat" } },
        });
        const prepare = vi.spyOn(remoteCredentials, "prepareRemoteCredential");
        onTestFinished(() => {
          prepare.mockRestore();
        });
        const physicalSend = vi.fn();
        vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
          await runSendBoundary(args, physicalSend);
          if (mode === "lost ACK then unlink")
            throw new CommandAckLostError({
              runtimeId: args[0],
              commandId: started.pushId,
              commandType: "GitPush",
              dispatchedAt: new Date(),
              message: "lost initial push acknowledgement",
            });
          return acceptRuntimeCommand(...args);
        });
        if (mode === "unlink before send") await db.delete(credentialAccounts).where(link);
        if (mode === "relink before send")
          await db.update(credentialAccounts).set({ scope: "relinked" }).where(link);
        await driveGitPush(db, started.pushId, { credential: { kind: "token" } });
        expect(verify).not.toHaveBeenCalled();
        expect(prepare).not.toHaveBeenCalled();
        if (mode === "unlink before send" || mode === "relink before send") {
          await runDueEffects(db, ["git_push"]);
          expect(physicalSend).not.toHaveBeenCalled();
          expect(prepare).not.toHaveBeenCalled();
          expect(await onlyRow(db)).toMatchObject({
            id: started.pushId,
            state: "failed",
            sendAttempts: 0,
            credentialPrincipal: "user:link",
            credentialReissueOf: null,
            command: frozen.command,
          });
          expect(await prArtifacts(db, fixture.taskId)).toEqual([]);
          return;
        }
        expect(physicalSend).toHaveBeenCalledOnce();
        const start = gitPushCalls()[0]?.[1];
        expect(start).toMatchObject({
          gitToken: frozen.command?.gitToken,
          probeCredential: frozen.command?.probeCredential,
          verifiedOwner: { provider: "gitlab", repositoryId: "7" },
        });
        expect(start).not.toHaveProperty("probeAuthority");
        expect((await onlyRow(db)).command).toEqual(frozen.command);
        if (mode === "auth rejection") {
          await signal(fixture.runtimeId, {
            type: "GitPushFinished",
            pushId: started.pushId,
            branch: "b1",
            error: "linked writer refused",
            errorClass: "auth_rejected",
          });
          expect(await onlyRow(db)).toMatchObject({
            id: frozen.id,
            state: "failed",
            errorClass: "credential_rejected",
            credentialPrincipal: "user:link",
            credentialReissueOf: null,
            command: frozen.command,
          });
          expect(gitPushCalls()).toHaveLength(1);
          expect(prepare).not.toHaveBeenCalled();
          expect(await prArtifacts(db, fixture.taskId)).toEqual([]);
          return;
        }
        if (mode === "lost ACK then unlink") {
          expect(await onlyRow(db)).toMatchObject({ state: "awaiting_result", sendAttempts: 1 });
          await db.delete(credentialAccounts).where(link);
          await driveGitPush(db, started.pushId, { credential: { kind: "token" } });
          await runDueEffects(db, ["git_push"]);
          expect(await onlyRow(db)).toMatchObject({
            id: frozen.id,
            state: "awaiting_result",
            sendAttempts: 1,
            command: frozen.command,
          });
          expect(prepare).not.toHaveBeenCalled();
          await signal(fixture.runtimeId, {
            type: "GitPushFinished",
            pushId: started.pushId,
            branch: "b1",
            headSha: HEAD,
          });
          expect(await onlyRow(db)).toMatchObject({
            id: frozen.id,
            state: "succeeded",
            headSha: HEAD,
            command: frozen.command,
          });
          expect(await branchPushed(db, fixture.taskId)).toHaveLength(1);
          expect(gitPushCalls()).toHaveLength(1);
          return;
        }
        const input = {
          runtimeId: fixture.runtimeId,
          pushId: started.pushId,
          renewalId: crypto.randomUUID(),
        };
        expect(await db.transaction((tx) => prepareGitPushCredentialRenewal(tx, input))).toBe(true);
        await sendGitPushCredentialRenewal(db, input);
        expect((await onlyRow(db)).renewalCommand?.body).toMatchObject({
          gitToken: frozen.command?.gitToken,
          probeCredential: frozen.command?.probeCredential,
        });
        // Replaying the same sealed renewal cannot reacquire an authority the project removed.
        await db.delete(secrets).where(eq(secrets.scopeId, fixture.credentialId));
        const wire = vi.fn();
        vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
          await runSendBoundary(args, () => {
            wire(args[1]);
          });
          return {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: "test",
            accepted: true,
          };
        });
        await sendGitPushCredentialRenewal(db, input);
        expect(wire).not.toHaveBeenCalled();
        expect((await onlyRow(db)).credentialPrincipal).toBe("user:link");
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("does not promote proven-unsent v35 bytes into a pinned command or replace their owner", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await setup(db);
      const started = await startCoordinatorPush(db, { taskId: fixture.taskId, origin: "manual" });
      if (!started.started) throw new Error(started.reason);
      const row = await onlyRow(db);
      const credential = (
        await remoteCredentials.prepareRemoteCredential(db, remoteRef(fixture.remote), "push")
      ).credential;
      const legacy = {
        type: "GitPush",
        pushId: row.id,
        agentId: String(row.coordinatorAgentId),
        repoUrl: row.repoUrl,
        branch: row.branch,
        prePushHookTimeoutSecs: row.timeoutSeconds,
        credentialExpiresAt: null,
        gitToken: credential.envelope,
        authScheme: credential.authScheme,
      };
      await db
        .update(gitPushRequests)
        .set({
          command: sql`${JSON.stringify(legacy)}::jsonb`,
          credentialPrincipal: credential.principal,
        })
        .where(eq(gitPushRequests.id, row.id));
      await driveGitPush(db, row.id, { credential: { kind: "token" } });
      expect(await onlyRow(db)).toMatchObject({
        id: row.id,
        ownerEffectId: row.ownerEffectId,
        sendAttempts: 0,
        command: legacy,
      });
      expect(gitPushCalls()).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("never rewrites or resends a counted v35 body with a missing dispatch stamp", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await setup(db);
      const started = await startCoordinatorPush(db, { taskId: fixture.taskId, origin: "manual" });
      if (!started.started) throw new Error(started.reason);
      const row = await onlyRow(db);
      const credential = (
        await remoteCredentials.prepareRemoteCredential(db, remoteRef(fixture.remote), "push")
      ).credential;
      const legacy = {
        type: "GitPush",
        pushId: row.id,
        agentId: String(row.coordinatorAgentId),
        repoUrl: row.repoUrl,
        branch: row.branch,
        prePushHookTimeoutSecs: row.timeoutSeconds,
        gitToken: credential.envelope,
        authScheme: credential.authScheme,
        credentialExpiresAt: credential.expiresAt?.toISOString() ?? null,
      };
      await db
        .update(gitPushRequests)
        .set({ sendAttempts: 1, command: sql`${JSON.stringify(legacy)}::jsonb` })
        .where(eq(gitPushRequests.id, row.id));
      await driveGitPush(db, row.id, { credential: { kind: "token" } });
      expect(await onlyRow(db)).toMatchObject({
        id: row.id,
        state: "dispatching",
        sendAttempts: 1,
        dispatchInstanceId: null,
      });
      expect((await onlyRow(db)).command).toEqual(legacy);
      expect(gitPushCalls()).toHaveLength(0);
      await signal(fixture.runtimeId, {
        type: "GitPushFinished",
        pushId: row.id,
        branch: row.branch,
        headSha: HEAD,
      });
      const settled = await onlyRow(db);
      expect(settled).toMatchObject({
        id: row.id,
        state: "succeeded",
        headSha: HEAD,
        sendAttempts: 1,
        dispatchInstanceId: null,
      });
      expect(settled.command).toEqual(legacy);
      expect(await branchPushed(db, fixture.taskId)).toHaveLength(1);
      expect(gitPushCalls()).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("fences an SSH send after same-path execution replacement at the socket", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await setup(db);
      const started = await startCoordinatorPush(db, { taskId: fixture.taskId, origin: "ssh" });
      if (!started.started) throw new Error(started.reason);
      const wire = vi.fn();
      vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
        await db
          .update(agents)
          .set({ turnIncarnationId: crypto.randomUUID() })
          .where(eq(agents.id, fixture.coordinator.id));
        await runSendBoundary(args, () => {
          wire(args[1]);
        });
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: "test",
          accepted: true,
        };
      });
      const row = await driveGitPush(db, started.pushId, {
        credential: {
          kind: "ssh",
          privateKey: (
            await sealTestSecret(
              db,
              fixture.accountId,
              "ssh-key",
              sshKeyBinding("https://github.com/o/r"),
            )
          ).envelope,
        },
      });
      expect(wire).not.toHaveBeenCalled();
      expect(row).toMatchObject({
        state: "failed",
        error: GIT_PUSH_OBSOLETE_REASON,
        command: null,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("records late exact SSH results after a deadline without coverage or a reusable artifact URL", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await setup(db);
      await db.delete(secrets).where(eq(secrets.scopeId, fixture.credentialId));
      await pushCoordinatorWithSshKey(
        db,
        fixture.taskId,
        (
          await sealTestSecret(
            db,
            fixture.accountId,
            "ssh-key",
            sshKeyBinding("https://github.com/o/r"),
          )
        ).envelope,
      );
      const row = await onlyRow(db);
      expect(row).toMatchObject({
        state: "running",
        origin: "ssh",
        forgeRepoId: "7",
        command: null,
      });
      await db
        .update(gitPushRequests)
        .set({ deadlineAt: new Date(0), dispatchInstanceId: null })
        .where(eq(gitPushRequests.id, row.id));
      await drainGitPushDeadlines(db);
      await runDueEffects(db, ["git_push"]);
      expect(await onlyRow(db)).toMatchObject({
        state: "failed",
        failureCause: "runtime_no_report",
      });
      await signal(fixture.runtimeId, {
        type: "GitPushFinished",
        pushId: row.id,
        branch: "not-b1",
        headSha: HEAD,
      });
      expect((await onlyRow(db)).state).toBe("failed");
      const exact = {
        type: "GitPushFinished",
        pushId: row.id,
        branch: "b1",
        headSha: HEAD,
      } as const;
      const signalId = crypto.randomUUID();
      await db.insert(runtimeSignalReceipts).values({
        signalId,
        runtimeId: fixture.runtimeId,
        ...runtimeSignalReceiptIdentity(exact),
        result: "completed",
        completedAt: new Date(),
      });
      await handleRuntimeSignal(
        exact,
        testSignalContext({ runtimeId: fixture.runtimeId, signalId }),
      );
      await runDueEffects(db, ["git_push"]);
      expect(await onlyRow(db)).toMatchObject({
        state: "succeeded",
        headSha: HEAD,
        failureCause: null,
      });
      expect(await branchPushed(db, fixture.taskId)).toMatchObject([
        {
          refData: {
            branch: "b1",
            sha: HEAD,
            repository: { provider: "github", host: "github.com", forgeRepoId: "7" },
          },
        },
      ]);
      const history = await taskEvents(db, fixture.taskId, "ArtifactCreated");
      expect(history).toHaveLength(1);
      expect(history[0]?.payload).not.toHaveProperty("url");
      expect(await prArtifacts(db, fixture.taskId)).toEqual([]);
      expect((await ownerEffect(db, row.ownerEffectId)).state).toBe("pending");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["local", "descriptor"] as const)(
    "refunds only the unsent invocation through the %s owner fence and reuses frozen bytes",
    async (mode) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const seeded = await setup(db);
        const push = await startCoordinatorPush(db, { taskId: seeded.taskId, origin: "auto" });
        if (!push.started) throw new Error(push.reason);
        const initial = await onlyRow(db);
        const contention = Object.assign(new Error("lock timeout"), { code: "55P03" });
        let blocked = true;
        const check = vi.fn(() => (blocked ? Promise.reject(contention) : Promise.resolve()));
        const policy = defineDispatchOwnerPolicy(
          `test-git-push-contention-${mode}`,
          z.null(),
          check,
        );
        const lockOwners = mode === "local" ? check : policy.bind(null);
        let sends = 0;
        const wire: Parameters<typeof sendRuntimeCommand>[1][] = [];
        vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
          const fence = args[6];
          if (!fence) throw new Error("fence missing");
          const send = () => {
            sends += 1;
            wire.push(args[1]);
          };
          if (mode === "descriptor") {
            if (!fence.policy || !args[3]) throw new Error("descriptor missing");
            await executeDispatchPolicy({ db, authority: args[3] }, fence.policy, send);
          } else await runSendBoundary(args, send);
          return {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: initial.id,
            accepted: true,
            result: { pushId: initial.id, started: true },
          };
        });
        await expect(
          driveGitPush(db, initial.id, { credential: { kind: "token" }, lockOwners }),
        ).rejects.toBeInstanceOf(UnsentDispatchContentionError);
        const deferred = await onlyRow(db);
        expect(deferred).toMatchObject({
          id: initial.id,
          state: "dispatching",
          sendAttempts: 0,
          error: null,
          errorClass: null,
        });
        expect(deferred.command).not.toBeNull();
        expect(sends).toBe(0);
        blocked = false;
        await driveGitPush(db, initial.id, { credential: { kind: "token" }, lockOwners });
        expect(await onlyRow(db)).toMatchObject({
          id: initial.id,
          state: "running",
          sendAttempts: 1,
          command: deferred.command,
        });
        expect(sends).toBe(1);
        expect(wire).toEqual([deferred.command]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("certifies pre-count GitPush preparation contention without freezing or charging a send", async () => {
    const { db, pglite } = await createTestDatabase();
    let restoreFence: (() => void) | undefined;
    try {
      const seeded = await setup(db);
      const push = await startCoordinatorPush(db, { taskId: seeded.taskId, origin: "auto" });
      if (!push.started) throw new Error(push.reason);
      const row = await onlyRow(db);
      const fence = vi
        .spyOn(userCredentialFences, "assertUserCredentialFence")
        .mockRejectedValueOnce(Object.assign(new Error("lock timeout"), { code: "55P03" }));
      restoreFence = () => {
        fence.mockRestore();
      };
      await expect(
        driveGitPush(db, row.id, { credential: { kind: "token" } }),
      ).rejects.toMatchObject({
        name: "UnsentDispatchContentionError",
        site: "GitPush preparation",
        contentionKind: "55P03",
      });
      expect(await onlyRow(db)).toMatchObject({
        state: "dispatching",
        sendAttempts: 0,
        command: null,
      });
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
      await driveGitPush(db, row.id, { credential: { kind: "token" } });
      expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
    } finally {
      restoreFence?.();
      await destroyTestDatabase(pglite);
    }
  });

  it("preserves the original no-send proof when send-attempt refund contention exhausts", async () => {
    const { db, pglite } = await createTestDatabase();
    const clock = useFakeContentionClock();
    let restoreRefund: (() => void) | undefined;
    try {
      const seeded = await setup(db);
      const push = await startCoordinatorPush(db, { taskId: seeded.taskId, origin: "auto" });
      if (!push.started) throw new Error(push.reason);
      const row = await onlyRow(db);
      const proof = new UnsentDispatchContentionError("runtime authority gate", "55P03");
      vi.mocked(sendRuntimeCommand).mockImplementationOnce(() => {
        const refund = vi.spyOn(db, "transaction");
        for (let i = 0; i < LOCK_TIMEOUT_POLICY_ATTEMPTS; i += 1)
          refund.mockRejectedValueOnce(
            Object.assign(new Error("refund timeout"), { code: "55P03" }),
          );
        restoreRefund = () => {
          refund.mockRestore();
        };
        return Promise.reject(proof);
      });
      await expect(driveGitPush(db, row.id, { credential: { kind: "token" } })).rejects.toBe(proof);
      expect(clock.elapsed()).toBe(8500);
      expect(await onlyRow(db)).toMatchObject({
        state: "dispatching",
        sendAttempts: 1,
        error: null,
      });
      expect(
        await db.select().from(events).where(eq(events.eventType, "SystemPushFailed")),
      ).toHaveLength(0);
    } finally {
      restoreRefund?.();
      clock.restore();
      await destroyTestDatabase(pglite);
    }
  });

  it("does not refund a push whose state or count progressed after unsent proof", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await setup(db);
      const push = await startCoordinatorPush(db, { taskId: seeded.taskId, origin: "auto" });
      if (!push.started) throw new Error(push.reason);
      const initial = await onlyRow(db);
      const proof = new UnsentDispatchContentionError("repository runtime dispatch fence", "55P03");
      vi.mocked(sendRuntimeCommand).mockImplementation(async () => {
        await db
          .update(gitPushRequests)
          .set({ state: "running", sendAttempts: 2 })
          .where(eq(gitPushRequests.id, initial.id));
        throw proof;
      });
      await expect(driveGitPush(db, initial.id, { credential: { kind: "token" } })).rejects.toBe(
        proof,
      );
      expect(await onlyRow(db)).toMatchObject({ state: "running", sendAttempts: 2 });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    ["the project URL", false],
    ["the forge web URL", true],
  ])(
    "freezes a target lease and advances it only on settled success, without creating a PR (target spelled as %s)",
    async (_spelling, webSpelling) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await setup(db);
        const project = await defaultProjectRemote(db, s);
        if (!project?.repoUrl) throw new Error("missing repository");
        await db
          .update(tasks)
          .set({
            codeTarget: {
              kind: "trigger_pr_head",
              repository: {
                forgeRepoId: project.forgeRepoId,
                repoUrl: webSpelling ? webRepoSpelling(project.repoUrl) : project.repoUrl,
                provider: project.gitProvider,
              },
              branch: "b1",
              baseBranch: "main",
              initialHeadSha: HEAD,
            },
            codeTargetRemoteHeadSha: HEAD,
            codeTargetEpoch: 3,
          })
          .where(eq(tasks.id, s.taskId));
        const push = await startCoordinatorPush(db, { taskId: s.taskId, origin: "auto" });
        if (!push.started) throw new Error(push.reason);
        const row = await onlyRow(db);
        expect(row).toMatchObject({ expectedRemoteHeadSha: HEAD, codeTargetEpoch: 3 });
        await driveGitPush(db, row.id, { credential: { kind: "token" } });
        expect((await onlyRow(db)).command).toMatchObject({
          type: "GitPush",
          expectedRemoteHeadSha: HEAD,
        });
        const next = "b".repeat(40);
        await signal(s.runtimeId, {
          type: "GitPushFinished",
          pushId: row.id,
          branch: "b1",
          headSha: next,
        });
        const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
        expect(task?.codeTargetRemoteHeadSha).toBe(next);
        expect(mockCreatePullRequest).not.toHaveBeenCalled();
        expect(await branchPushed(db, s.taskId)).toHaveLength(1);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("blocks the second push after a no-op attempt at an external head is refused", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      await installTestCodeTarget(db, s.taskId);
      const push = await startCoordinatorPush(db, { taskId: s.taskId, origin: "manual" });
      if (!push.started) throw new Error(push.reason);
      await driveGitPush(db, push.pushId, { credential: { kind: "token" } });
      expect((await onlyRow(db)).command?.alreadyLandedProofSha).toBeUndefined();
      await signal(s.runtimeId, {
        type: "GitPushFinished",
        pushId: push.pushId,
        branch: "b1",
        error: "ExpectedRemoteRefMoved: external head equals local head",
        errorClass: "remote_head_moved",
      });
      const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
      expect(task?.codeTargetRemoteHeadSha).toBe(HEAD);
      expect(task?.codeTargetPushRefusedAt).not.toBeNull();
      expect((await onlyRow(db)).errorClass).toBe("remote_head_moved");
      expect(await taskEvents(db, s.taskId, "SystemPushFailed")).toMatchObject([
        {
          payload: {
            reason:
              "PR branch moved externally; push refused. Details: ExpectedRemoteRefMoved: external head equals local head",
          },
        },
      ]);
      expect(await startCoordinatorPush(db, { taskId: s.taskId, origin: "manual" })).toEqual({
        started: false,
        reason: "code_target_push_blocked",
      });
      expect(gitPushCalls()).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["token", "ssh"] as const)(
    "reconciles an ambiguous authorized send using durable proof over %s",
    async (transport) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await setup(db);
        await installTestCodeTarget(db, s.taskId);
        const first = await startCoordinatorPush(db, { taskId: s.taskId, origin: "manual" });
        if (!first.started) throw new Error(first.reason);
        await driveGitPush(db, first.pushId, { credential: { kind: "token" } });
        const attempted = "b".repeat(40);
        await signal(s.runtimeId, {
          type: "GitPushFinished",
          pushId: first.pushId,
          branch: "b1",
          error: "Connection lost after authorized negotiation",
          errorClass: "permanent",
          attemptedHeadSha: attempted,
        });
        expect((await onlyRow(db)).attemptedHeadSha).toBe(attempted);
        const retry = await startCoordinatorPush(db, {
          taskId: s.taskId,
          origin: transport === "ssh" ? "ssh" : "manual",
        });
        if (!retry.started) throw new Error(retry.reason);
        await driveGitPush(db, retry.pushId, {
          credential:
            transport === "ssh"
              ? {
                  kind: "ssh",
                  privateKey: (
                    await sealTestSecret(
                      db,
                      s.accountId,
                      "ssh-key",
                      sshKeyBinding("https://github.com/o/r"),
                    )
                  ).envelope,
                }
              : { kind: "token" },
        });
        const call = vi
          .mocked(sendRuntimeCommand)
          .mock.calls.find(
            ([, command]) =>
              (command.type === "GitPush" || command.type === "GitPushSsh") &&
              command.pushId === retry.pushId,
          );
        expect(call?.[1]).toMatchObject({
          type: transport === "ssh" ? "GitPushSsh" : "GitPush",
          expectedRemoteHeadSha: HEAD,
          alreadyLandedProofSha: attempted,
        });
        await signal(s.runtimeId, {
          type: "GitPushFinished",
          pushId: retry.pushId,
          branch: "b1",
          headSha: attempted,
        });
        expect(
          (await db.select().from(tasks).where(eq(tasks.id, s.taskId)))[0]?.codeTargetRemoteHeadSha,
        ).toBe(attempted);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["lease", "epoch", "refusal", "no dispatch", "no runtime"] as const)(
    "does not grant already-landed proof with %s evidence",
    async (invalid) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await setup(db);
        await installTestCodeTarget(db, s.taskId);
        const first = await startCoordinatorPush(db, { taskId: s.taskId, origin: "manual" });
        if (!first.started) throw new Error(first.reason);
        if (invalid !== "no dispatch")
          await driveGitPush(db, first.pushId, { credential: { kind: "token" } });
        await settleGitPush(db, {
          pushId: first.pushId,
          runtimeId: invalid === "no runtime" ? undefined : s.runtimeId,
          outcome: {
            state: "failed",
            error: "Unconfirmed push",
            errorClass: invalid === "refusal" ? "remote_head_moved" : "transient",
            attemptedHeadSha: "b".repeat(40),
          },
        });
        if (invalid === "lease")
          await db
            .update(tasks)
            .set({ codeTargetRemoteHeadSha: "c".repeat(40) })
            .where(eq(tasks.id, s.taskId));
        if (invalid === "epoch")
          await db.update(tasks).set({ codeTargetEpoch: 4 }).where(eq(tasks.id, s.taskId));
        if (invalid === "refusal") {
          expect((await onlyRow(db)).attemptedHeadSha).toBeNull();
          return;
        }
        const retry = await startCoordinatorPush(db, { taskId: s.taskId, origin: "manual" });
        if (!retry.started) throw new Error(retry.reason);
        await driveGitPush(db, retry.pushId, { credential: { kind: "token" } });
        const [row] = await db
          .select()
          .from(gitPushRequests)
          .where(eq(gitPushRequests.id, retry.pushId));
        expect(row?.command?.alreadyLandedProofSha).toBeUndefined();
      } finally {
        await flushBackgroundWork();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["moved lease", "invalid SHA", "lease no-op"] as const)(
    "does not advance a target lease for a %s success",
    async (kind) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await setup(db);
        await installTestCodeTarget(db, s.taskId);
        const push = await startCoordinatorPush(db, { taskId: s.taskId, origin: "manual" });
        if (!push.started) throw new Error(push.reason);
        await driveGitPush(db, push.pushId, { credential: { kind: "token" } });
        expect((await onlyRow(db)).sendAttempts).toBe(1);
        const current = kind === "moved lease" ? "c".repeat(40) : HEAD;
        if (kind === "moved lease")
          await db
            .update(tasks)
            .set({ codeTargetRemoteHeadSha: current })
            .where(eq(tasks.id, s.taskId));
        await settleGitPush(db, {
          pushId: push.pushId,
          runtimeId: s.runtimeId,
          authenticatedReport: { branch: "b1" },
          outcome: {
            state: "succeeded",
            headSha:
              kind === "invalid SHA" ? "abc1234" : kind === "lease no-op" ? HEAD : "b".repeat(40),
          },
        });
        const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
        expect(task?.codeTargetRemoteHeadSha).toBe(current);
        expect((await onlyRow(db)).state).toBe(kind === "invalid SHA" ? "running" : "succeeded");
        expect(task?.codeTargetPushRefusedAt).toBeNull();
        if (kind === "moved lease") {
          await runDueEffects(db, ["git_push"]);
          expect(await branchPushed(db, s.taskId)).toEqual([]);
          expect(mockCreatePullRequest).not.toHaveBeenCalled();
        }
      } finally {
        await flushBackgroundWork();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("refuses a target push without a confirmed lease or with a different selected repository", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      const { target } = await installTestCodeTarget(db, s.taskId, { remoteHeadSha: null });
      const start = () => startCoordinatorPush(db, { taskId: s.taskId, origin: "manual" });
      expect(await start()).toEqual({ started: false, reason: "code_target_push_blocked" });
      await db
        .update(tasks)
        .set({
          codeTargetRemoteHeadSha: HEAD,
          codeTarget: {
            ...target,
            repository: { ...target.repository, repoUrl: "https://github.com/o/another" },
          },
        })
        .where(eq(tasks.id, s.taskId));
      expect(await start()).toEqual({ started: false, reason: "code_target_repository_mismatch" });
      expect(await db.select().from(gitPushRequests)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("settles a target remote refusal once with recovery attention and a guarded durable coordinator notice", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      const project = await defaultProjectRemote(db, s);
      if (!project?.repoUrl) throw new Error("missing repository");
      await db
        .update(tasks)
        .set({
          codeTarget: {
            kind: "trigger_pr_head",
            repository: {
              forgeRepoId: project.forgeRepoId,
              repoUrl: project.repoUrl,
              provider: project.gitProvider,
            },
            branch: "b1",
            baseBranch: "main",
            initialHeadSha: HEAD,
          },
          codeTargetRemoteHeadSha: HEAD,
          codeTargetEpoch: 2,
        })
        .where(eq(tasks.id, s.taskId));
      const push = await startCoordinatorPush(db, { taskId: s.taskId, origin: "manual" });
      if (!push.started) throw new Error(push.reason);
      const report = {
        pushId: push.pushId,
        runtimeId: s.runtimeId,
        outcome: {
          state: "failed" as const,
          error: "ExpectedRemoteRefMoved: external head",
          errorClass: "remote_head_moved" as const,
        },
      };
      expect((await settleGitPush(db, report)).settled).toBe(true);
      expect((await settleGitPush(db, report)).settled).toBe(false);
      await flushBackgroundWork();
      const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
      expect(task?.codeTargetPushRefusedAt).not.toBeNull();
      expect(task?.codeTargetRemoteHeadSha).toBe(HEAD);
      const [selected] = await db
        .select(compositeTaskEntitySelect)
        .from(tasks)
        .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
        .where(eq(tasks.id, s.taskId));
      if (!selected) throw new Error("missing task entity");
      const entity = materializeSelectedTaskEntity(selected);
      expect(entity.codeTargetPushRefused).toBe(true);
      expect(taskStateBadges(entity)).toContainEqual({
        group: "attention",
        key: "recovery",
        label: CODE_TARGET_PUSH_REFUSED_DETAIL,
      });
      const failures = await taskEvents(db, s.taskId, "SystemPushFailed");
      expect(failures.map((event) => event.payload)).toEqual([
        {
          type: "SystemPushFailed",
          reason:
            "PR branch moved externally; push refused. Details: ExpectedRemoteRefMoved: external head",
        },
      ]);
      const pending = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.notificationId, `git-push-remote-head-moved:${push.pushId}`));
      expect(pending).toHaveLength(1);
      expect(pending[0]?.dispatchGuard).toMatchObject({
        kind: "git_push_remote_head_moved",
        coordinatorAgentId: s.coordinator.id,
        epoch: 2,
      });
      const [event] = await db
        .select()
        .from(events)
        .where(eq(events.id, pending[0]?.triggeringEventId ?? ""));
      expect(event?.payload.type).toBe("SystemInput");
      expect(await startCoordinatorPush(db, { taskId: s.taskId, origin: "auto" })).toEqual({
        started: false,
        reason: "code_target_push_blocked",
      });
    } finally {
      await flushBackgroundWork();
      await destroyTestDatabase(pglite);
    }
  });

  it("calls the exact PR hook after the provider creates a request", async () => {
    const { db, pglite } = await createTestDatabase();
    const hook = vi.spyOn(prHooks, "onPinnedRequestReady");
    try {
      const s = await setup(db);
      const pr = await mockCreatePullRequestResult();
      await pushCoordinatorIfDirty(db, s.taskId);
      const row = await onlyRow(db);
      await signal(s.runtimeId, {
        type: "GitPushFinished",
        pushId: row.id,
        branch: "b1",
        headSha: HEAD,
      });
      expect(hook).toHaveBeenCalledOnce();
      const call = hook.mock.calls[0];
      if (!call) throw new Error("Missing exact PR hook call");
      const [hookDb, fence, operationId, number] = call;
      expect(withoutSchedulerAdmission(hookDb)).toBe(db);
      expect(hasLimitedLockWaits(hookDb)).toBe(true);
      expect(fence).toMatchObject({
        owner: { taskId: s.taskId, projectId: s.projectId },
        repository: { forgeRepoId: "7" },
      });
      expect(operationId).toBeTruthy();
      expect(number).toBe(pr.number);
      expect(await prArtifacts(db, s.taskId)).toHaveLength(1);
      expect(mockCreatePullRequest).toHaveBeenCalledOnce();
    } finally {
      hook.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });

  it("acknowledges a report at commit and publishes it after its postcommit run is lost", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      await pushCoordinatorIfDirty(db, s.taskId);
      const row = await onlyRow(db);
      const parked = await ownerEffect(db, row.ownerEffectId);
      expect(row.state).toBe("running");
      expect(parked.state).toBe("pending");
      const commandsBefore = vi.mocked(sendRuntimeCommand).mock.calls.length;
      const signalId = crypto.randomUUID();
      const report = () =>
        handleRuntimeSignal(
          { type: "GitPushFinished", pushId: row.id, branch: "b1", headSha: HEAD },
          testSignalContext({ runtimeId: s.runtimeId, signalId, deferReceiptEffects: true }),
        );

      // The returned effects are never run, as when the process stops after the ACK.
      expect(await report()).toMatchObject({ ack: "completed", ackAt: "commit" });
      expect(await onlyRow(db)).toMatchObject({ state: "succeeded", headSha: HEAD });
      expect(vi.mocked(sendRuntimeCommand).mock.calls).toHaveLength(commandsBefore);
      expect(await branchPushed(db, s.taskId)).toEqual([]);

      const owner = await ownerEffect(db, row.ownerEffectId);
      expect(owner.state).toBe("pending");
      expect(owner.availableAt.getTime()).toBeLessThanOrEqual(
        Math.max(parked.availableAt.getTime(), Date.now()),
      );
      const published = async () => {
        expect(await ownerEffect(db, row.ownerEffectId)).toMatchObject({ state: "succeeded" });
        expect(await branchPushed(db, s.taskId)).toHaveLength(1);
        expect(await prArtifacts(db, s.taskId)).toHaveLength(1);
        expect(mockCreatePullRequest).toHaveBeenCalledOnce();
      };
      // The due time has microseconds that a Date drops.
      const due = new Date(owner.availableAt.getTime() + 1);
      expect(
        await runEffectSweep(db, { kinds: ["git_push"], effectIds: [owner.id], now: due }),
      ).toMatchObject({ claimed: 1, completed: 1 });
      await published();

      expect(await report()).toMatchObject({ ack: "replayed", ackAt: "commit" });
      await flushBackgroundWork();
      await published();
      expect(await db.select().from(runtimeSignalReceipts)).toMatchObject([
        { signalType: "GitPushFinished", result: "completed" },
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("records the hook start and a reported success once", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      expect(await pushCoordinatorIfDirty(db, s.taskId)).toEqual({ started: true });
      const row = await onlyRow(db);
      expect(row).toMatchObject({ origin: "auto", state: "running", sendAttempts: 1 });
      expect(gitPushCalls()[0]?.[1]).toMatchObject({
        pushId: row.id,
        prePushHookTimeoutSecs: 600,
        branch: "b1",
      });
      expect(await dirty(db, s.taskId)).toBe(false);

      const hook = {
        type: "PrePushHookStarted",
        pushId: row.id,
        branch: "b1",
        timeoutSecs: 600,
      } as const;
      await signal(s.runtimeId, hook);
      await signal(s.runtimeId, hook);
      expect(await taskEvents(db, s.taskId, "PrePushHookStarted")).toMatchObject([
        { payload: { type: "PrePushHookStarted", branch: "b1", timeoutSeconds: 600 } },
      ]);

      // Work committed during the push stays dirty.
      await db.update(tasks).set({ dirty: true }).where(eq(tasks.id, s.taskId));

      const finished = {
        type: "GitPushFinished",
        pushId: row.id,
        branch: "b1",
        headSha: HEAD,
      } as const;
      await signal(s.runtimeId, finished);
      await signal(s.runtimeId, finished);
      expect(await onlyRow(db)).toMatchObject({ state: "succeeded", headSha: HEAD });
      expect(await branchPushed(db, s.taskId)).toHaveLength(1);
      expect(mockCreatePullRequest).toHaveBeenCalledTimes(1);
      expect(await dirty(db, s.taskId)).toBe(true);
      const [effect] = await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.effectKind, "git_push"));
      expect(effect?.state).toBe("succeeded");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("ignores a report from another runtime", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      await pushCoordinatorIfDirty(db, s.taskId);
      const row = await onlyRow(db);
      const other = await createTestRuntime(db, {
        accountId: s.accountId,
        name: "other",
      });
      await signal(other.runtimeId, {
        type: "GitPushFinished",
        pushId: row.id,
        branch: "b1",
        headSha: HEAD,
      });
      expect(await onlyRow(db)).toMatchObject({ state: "running" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("reports a redacted remote refusal for a manual push with no code target", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      const [task] = await db
        .select({ target: tasks.codeTarget })
        .from(tasks)
        .where(eq(tasks.id, s.taskId));
      expect(task?.target).toBeNull();
      await pushCoordinator(db, s.taskId);
      const row = await onlyRow(db);
      await signal(s.runtimeId, {
        type: "GitPushFinished",
        pushId: row.id,
        branch: "b1",
        errorClass: "permanent",
        error: "Remote refused push to https://user:secret@example.test/a.\nUse a pull request",
      });
      const notices = await taskEvents(db, s.taskId, "SystemPushFailed");
      expect(
        notices.map((event) => uiEventWireSchema.parse(uiEventWireFromRow(event)).payload),
      ).toEqual([
        {
          type: "SystemPushFailed",
          reason: `${publicFailureReason("push_refused")}. Details: Remote refused push to Use a pull request`,
        },
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("reports a failing hook in chat and restores dirty", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      await pushCoordinator(db, s.taskId);
      const row = await onlyRow(db);
      const finished = {
        type: "GitPushFinished",
        pushId: row.id,
        branch: "b1",
        error:
          "pre-push hook exited with 1\n./check-mr --token glpat-synthetic-test-token\ncurl --user gitlab+deploy-token-1:gldt-synthetic-deploy-token",
      } as const;
      await signal(s.runtimeId, finished);
      await signal(s.runtimeId, finished);
      const failed = await taskEvents(db, s.taskId, "SystemPushFailed");
      expect(failed).toHaveLength(1);
      expect(
        failed.map((event) => uiEventWireSchema.parse(uiEventWireFromRow(event)).payload),
      ).toEqual([
        {
          type: "SystemPushFailed",
          reason: `${publicFailureReason("push_refused")}. Details: pre-push hook exited with 1 ./check-mr --token [redacted] curl --user [redacted]`,
        },
      ]);
      expect(await dirty(db, s.taskId)).toBe(true);
      expect(await branchPushed(db, s.taskId)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    [
      "PAT",
      "the personal access token cannot update .github/workflows: grant workflow scope for a classic PAT or Workflows write for a fine-grained PAT, reconnect it, then retry the push.",
    ],
    [
      "GitHub App",
      "the GitHub App cannot update .github/workflows: grant Workflows write and approve the updated installation permissions, then retry the push.",
    ],
    [
      "OAuth token",
      "the OAuth token cannot update .github/workflows: grant the workflow scope, reconnect it, then retry the push.",
    ],
  ])(
    "shows the workflow-permission fix for a rejected %s push",
    async (_credential, diagnostic) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await setup(db);
        await pushCoordinator(db, s.taskId);
        const row = await onlyRow(db);
        const error = `git command failed: ${diagnostic}`;
        await signal(s.runtimeId, {
          type: "GitPushFinished",
          pushId: row.id,
          branch: "b1",
          error,
          errorClass: "permission_denied",
        });
        expect(await onlyRow(db)).toMatchObject({
          state: "failed",
          errorClass: "permission_denied",
          error,
        });
        expect((await taskEvents(db, s.taskId, "SystemPushFailed"))[0]?.payload).toMatchObject({
          reason: `${publicFailureReason("permission_denied")}. Details: ${error}`,
        });
        await runDueEffects(db, ["git_push"]);
        expect(await db.select().from(gitPushRequests)).toHaveLength(1);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("sends no merge check outside publication and stores a reported conflict as its own class", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      await pushCoordinatorIfDirty(db, s.taskId);
      const row = await onlyRow(db);
      expect(row.mergeCheckBase).toBeNull();
      expect(gitPushCalls()[0]?.[1]).not.toHaveProperty("mergeCheckBase");

      const error = "branch b1 conflicts with origin/main in 1 path: README; push refused";
      await signal(s.runtimeId, {
        type: "GitPushFinished",
        pushId: row.id,
        branch: "b1",
        error,
        errorClass: "permanent",
        mergeConflict: true,
      });
      expect(await onlyRow(db)).toMatchObject({ state: "failed", errorClass: "conflict", error });
      const failed = await taskEvents(db, s.taskId, "SystemPushFailed");
      expect(failed[0]?.payload).toMatchObject({
        reason: `${publicFailureReason("merge_conflict")}. Details: ${error}`,
      });
      // Merge conflicts end the auto retry.
      const [effect] = await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.effectKind, "git_push"));
      expect(effect?.state).toBe("succeeded");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("records a settled push whose artifact invalidates a submitted Result", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      // A trigger head keeps its verified checkout even for an itemless Result.
      await installTestCodeTarget(db, s.taskId, { initialHeadSha: "b".repeat(40) });
      await updateTaskPolicy(db, s.taskId, {
        deliveryCode: "not_required",
        resultRequirement: "required",
        validationEffort: "off",
      });
      await pushCoordinator(db, s.taskId);
      const row = await onlyRow(db);
      // An itemless Result submitted while the hook runs; the new branch head
      // invalidates it inside the artifact transaction.
      const { commitResultSubmission } = await import("@/server/engine/results/submission");
      const result = await commitResultSubmission(db, {
        taskId: s.taskId,
        projectId: s.projectId,
        coordinatorAgentId: s.coordinator.id,
        executionGeneration: 0,
        expectedCycle: 1,
        request: { commandId: "result-during-push", summary: "Submitted package", include: [] },
        repository: null,
      });
      await signal(s.runtimeId, {
        type: "GitPushFinished",
        pushId: row.id,
        branch: "b1",
        headSha: HEAD,
      });
      expect(await onlyRow(db)).toMatchObject({ state: "succeeded", headSha: HEAD });
      expect(await db.select().from(runtimeSignalReceipts)).toMatchObject([
        { runtimeId: s.runtimeId, signalType: "GitPushFinished", result: "completed" },
      ]);
      const [attempt] = await db
        .select()
        .from(resultAttempts)
        .where(eq(resultAttempts.id, result.attemptId));
      expect(attempt?.state).toBe("invalidated");
      expect(await branchPushed(db, s.taskId)).toHaveLength(1);
      const [effect] = await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.id, row.ownerEffectId ?? ""));
      expect(effect?.state).toBe("succeeded");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("publishes Result invalidation with the pushed artifact cursor", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      await updateTaskPolicy(db, s.taskId, {
        deliveryCode: "not_required",
        resultRequirement: "required",
        validationEffort: "off",
      });
      const { commitResultSubmission } = await import("@/server/engine/results/submission");
      const result = await commitResultSubmission(db, {
        taskId: s.taskId,
        projectId: s.projectId,
        coordinatorAgentId: s.coordinator.id,
        executionGeneration: 0,
        expectedCycle: 1,
        request: {
          commandId: "result-before-pushed-head",
          summary: "Submitted package",
          include: [],
        },
        repository: null,
      });
      const frames: TaskEntityChangeFrame[] = [];
      const socket = {
        readyState: 1,
        send(data: string) {
          const frame = taskEntityChangeFrameSchema.safeParse(JSON.parse(data));
          if (frame.success) frames.push(frame.data);
        },
      };
      registerUiTaskSubscriber(s.taskId, socket as never, "verbose", {
        membershipId: s.membershipId,
        accountId: s.accountId,
        userId: s.userId,
        projectId: s.projectId,
      });
      const [before] = await db
        .select({ seq: tasks.cardChangeSeq })
        .from(tasks)
        .where(eq(tasks.id, s.taskId));
      const project = await defaultProjectRemote(db, s);
      if (!project) throw new Error("project missing");
      await expect(
        recordBranchPushArtifact(db, {
          taskId: s.taskId,
          project: { id: s.projectId },
          repository: {
            provider: "github",
            repoUrl: project.repoUrl,
            forgeRepoId: project.forgeRepoId,
          },
          stillOwned: () => Promise.resolve(true),
          agentId: s.coordinator.id,
          branch: "b1",
          headSha: HEAD,
        }),
      ).resolves.toBe("recorded");
      const [attempt] = await db
        .select()
        .from(resultAttempts)
        .where(eq(resultAttempts.id, result.attemptId));
      expect(attempt?.state).toBe("invalidated");
      const [after] = await db
        .select({ seq: tasks.cardChangeSeq })
        .from(tasks)
        .where(eq(tasks.id, s.taskId));
      expect(after?.seq).toBe((before?.seq ?? 0) + 1);
      await expect.poll(() => frames.find((frame) => frame.toVersion === after?.seq)).toBeDefined();
      expect(frames.find((frame) => frame.toVersion === after?.seq)?.lazySlices).toEqual(
        expect.arrayContaining(["results", "validation", "artifacts"]),
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    ["closed", "coordinator-no-worktree", "no_worktree"],
    ["open", "coordinator-worktree-pending", "worktree_pending"],
  ] as const)(
    "refuses a push on a %s task whose coordinator has no worktree",
    async (phase, reason, cause) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await setup(db);
        await db.update(agents).set({ worktreePath: "" }).where(eq(agents.id, s.coordinator.id));
        if (phase === "closed")
          await db
            .update(taskStates)
            .set({
              phase: "closed",
              outcome: "success",
              closureCause: "user",
              finishedAt: new Date(),
            })
            .where(eq(taskStates.taskId, s.taskId));
        // Automatic pushes treat it as a precondition: no chat row, dirty kept.
        expect(await pushCoordinatorIfDirty(db, s.taskId)).toEqual({ started: false, reason });
        expect(await taskEvents(db, s.taskId, "SystemPushFailed")).toHaveLength(0);
        expect(await dirty(db, s.taskId)).toBe(true);
        // A manual push names the actionable cause instead of an internal error.
        await expect(pushCoordinator(db, s.taskId)).rejects.toThrow(reason);
        expect(await taskEvents(db, s.taskId, "SystemPushFailed")).toMatchObject([
          { payload: { reason: publicFailureReason(cause) } },
        ]);
        expect(await db.select().from(gitPushRequests)).toHaveLength(0);
        // The worktree is the blocker whatever the runtime: the refusal holds offline.
        vi.mocked(isRuntimeConnected).mockReturnValue(false);
        try {
          expect(await pushCoordinatorIfDirty(db, s.taskId)).toEqual({ started: false, reason });
        } finally {
          vi.mocked(isRuntimeConnected).mockReturnValue(true);
        }
        // ...and before the coordinator has a runtime or a branch.
        await db
          .update(agents)
          .set({ runtimeId: null, branchName: "" })
          .where(eq(agents.id, s.coordinator.id));
        await db.update(tasks).set({ runtimeId: null }).where(eq(tasks.id, s.taskId));
        expect(await pushCoordinatorIfDirty(db, s.taskId)).toEqual({ started: false, reason });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("refuses a second push while one is active", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      await pushCoordinatorIfDirty(db, s.taskId);
      await db.update(tasks).set({ dirty: true }).where(eq(tasks.id, s.taskId));
      expect(await pushCoordinatorIfDirty(db, s.taskId)).toEqual({
        started: false,
        reason: "push-in-progress",
      });
      await expect(pushCoordinator(db, s.taskId)).rejects.toThrow("push-in-progress");
      // The refused auto push left its dirty claim alone.
      expect(await dirty(db, s.taskId)).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("records the no-report deadline without starting another push or releasing its owner", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      await pushCoordinatorIfDirty(db, s.taskId);
      const row = await onlyRow(db);
      expect(row.deadlineAt.getTime() - row.createdAt.getTime()).toBeGreaterThanOrEqual(
        (600 + 600) * 1000 - 1000,
      );
      expect(await drainGitPushDeadlines(db)).toEqual([]);
      await db
        .update(gitPushRequests)
        .set({ deadlineAt: new Date(Date.now() - 1_000) })
        .where(eq(gitPushRequests.id, row.id));
      expect(await drainGitPushDeadlines(db)).toEqual([row.id]);
      expect(await ownerEffect(db, row.ownerEffectId)).toMatchObject({ state: "pending" });
      expect(await onlyRow(db)).toMatchObject({
        state: "failed",
        error: GIT_PUSH_DEADLINE_REASON,
        failureCause: "runtime_no_report",
      });
      await runDueEffects(db, ["git_push"]);
      expect(await taskEvents(db, s.taskId, "SystemPushFailed")).toEqual([]);
      expect(await ownerEffect(db, row.ownerEffectId)).toMatchObject({ state: "pending" });
      expect(gitPushCalls()).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("applies follow-ups once when the process dies after settlement", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      await pushCoordinatorIfDirty(db, s.taskId);
      const row = await onlyRow(db);
      // Settlement committed, then the process died before the owner ran.
      await settleGitPush(db, {
        pushId: row.id,
        runtimeId: s.runtimeId,
        authenticatedReport: { branch: row.branch },
        outcome: { state: "succeeded", headSha: HEAD },
      });
      expect(await branchPushed(db, s.taskId)).toHaveLength(0);
      await runDueEffects(db, ["git_push"]);
      await runDueEffects(db, ["git_push"]);
      expect(await branchPushed(db, s.taskId)).toHaveLength(1);
      expect(mockCreatePullRequest).toHaveBeenCalledTimes(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("never replays a counted push after token rotation but accepts its exact report", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      const bodies = new Map<string, RuntimeCommandBody>();
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        const ack = await acceptRuntimeCommand(...args);
        if (args[1].type !== "GitPush") return ack;
        const id = args[4] ?? "";
        // The runtime compares parsed wire meaning, not JSON object key order.
        const body = runtimeCommandBodySchema.parse(JSON.parse(JSON.stringify(args[1])));
        const first = bodies.get(id);
        if (first === undefined) {
          bodies.set(id, body);
          throw new CommandAckLostError({
            runtimeId: args[0],
            commandId: id,
            commandType: "GitPush",
            dispatchedAt: new Date(),
            message: "socket closed",
          });
        }
        if (!isDeepStrictEqual(first, body))
          throw new CommandAckRejectedError(id, "command id body collision");
        return ack;
      });
      await pushCoordinatorIfDirty(db, s.taskId);
      const row = await onlyRow(db);
      expect(row).toMatchObject({ state: "awaiting_result", sendAttempts: 1 });
      const [deferred] = await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.effectKind, "git_push"));
      expect(deferred).toMatchObject({ state: "pending" });
      const resolver = vi.fn(() =>
        Promise.reject(new Error("Replay must not resolve credentials")),
      );
      const preparation = vi
        .spyOn(remoteCredentials, "prepareRemoteCredential")
        .mockImplementation(resolver);
      onTestFinished(() => {
        preparation.mockRestore();
      });
      await seedProjectGitToken(db, {
        accountId: s.accountId,
        projectId: s.projectId,
        plaintext: "rotated",
      });

      await runDueEffects(db, ["git_push"]);
      expect(await onlyRow(db)).toMatchObject({
        state: "awaiting_result",
        sendAttempts: 1,
        command: row.command,
      });
      expect(gitPushCalls()).toHaveLength(1);
      expect(resolver).not.toHaveBeenCalled();
      expect(gitPushCalls()[0]?.[4]).toBe(row.id);

      await signal(s.runtimeId, {
        type: "GitPushFinished",
        pushId: row.id,
        branch: "b1",
        headSha: HEAD,
      });
      expect(await onlyRow(db)).toMatchObject({ state: "succeeded" });
      expect(await branchPushed(db, s.taskId)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not resend a legacy uncertain push without frozen command bytes", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      await pushCoordinatorIfDirty(db, s.taskId);
      const row = await onlyRow(db);
      await db
        .update(gitPushRequests)
        .set({ state: "dispatching", command: null })
        .where(eq(gitPushRequests.id, row.id));
      const resolver = vi.fn(() =>
        Promise.reject(new Error("Legacy replay must not resolve credentials")),
      );
      const preparation = vi
        .spyOn(remoteCredentials, "prepareRemoteCredential")
        .mockImplementation(resolver);
      onTestFinished(() => {
        preparation.mockRestore();
      });
      vi.mocked(sendRuntimeCommand).mockClear();
      await driveGitPush(db, row.id, { credential: { kind: "token" } });
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
      expect(resolver).not.toHaveBeenCalled();
      expect(await onlyRow(db)).toMatchObject({
        id: row.id,
        state: "dispatching",
        sendAttempts: 1,
        command: null,
      });
      await signal(s.runtimeId, {
        type: "GitPushFinished",
        pushId: row.id,
        branch: "b1",
        headSha: HEAD,
      });
      expect(await onlyRow(db)).toMatchObject({
        id: row.id,
        state: "succeeded",
        headSha: HEAD,
        sendAttempts: 1,
        command: null,
      });
      expect(await branchPushed(db, s.taskId)).toHaveLength(1);
      expect(gitPushCalls()).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps a sent push on its task repository when the project default changes", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      const alternate = await attachFixtureRepository(db, s, {
        name: "new-default",
        repoUrl: "https://github.com/o/elsewhere",
        forgeRepoId: "8",
        defaultBranch: "next",
      });
      // Give both attachments credentials so an accidental fallback could send.
      await seedTestGitPat(db, {
        accountId: s.accountId,
        gitProvider: alternate.gitProvider,
        origin: alternate.origin,
        projectIds: [s.projectId],
        repositories: [alternate],
      });

      await pushCoordinatorIfDirty(db, s.taskId);
      const row = await onlyRow(db);
      expect(row).toMatchObject({
        state: "running",
        repoUrl: s.remote.repoUrl,
        forgeRepoId: s.remote.forgeRepoId,
        defaultBranch: "main",
      });
      await db.transaction((tx) => setDefaultProjectRemote(tx, alternate));

      await signal(s.runtimeId, {
        type: "GitPushFinished",
        pushId: row.id,
        branch: "b1",
        headSha: HEAD,
      });
      expect(await onlyRow(db)).toMatchObject({ state: "succeeded", headSha: HEAD });
      expect(await branchPushed(db, s.taskId)).toMatchObject([
        { refData: { repository: { forgeRepoId: "7" }, sha: HEAD } },
      ]);
      expect(await prArtifacts(db, s.taskId)).toMatchObject([
        { refData: { repository: { forgeRepoId: "7" }, headSha: HEAD } },
      ]);
      const reached = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.map(([, body]) => body)
        .filter((body) => body.type === "ProviderOp");
      expect(reached).not.toEqual([]);
      expect(reached.every((body) => body.repoUrl === s.remote.repoUrl)).toBe(true);
      expect(await taskEvents(db, s.taskId, "SystemPushFailed")).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("records nothing when the attachment retires after the first owner check", async () => {
    const { db, pglite } = await createTestDatabase({ fresh: true });
    try {
      const s = await setup(db);
      await pushCoordinator(db, s.taskId);
      const row = await onlyRow(db);
      // The artifact transaction takes the project artifact serial before its
      // owner recheck; a repoint that commits there lands between the two checks.
      await db.execute(sql`
        create function repoint_on_artifact_serial() returns trigger language plpgsql as $$
        begin
          update project_git_remotes set state = 'retiring', is_default = false where project_id = new.project_id;
          return new;
        end $$`);
      await db.execute(sql`
        create trigger repoint_on_artifact_serial before insert on project_artifact_serials
        for each row execute function repoint_on_artifact_serial()`);
      await signal(s.runtimeId, {
        type: "GitPushFinished",
        pushId: row.id,
        branch: "b1",
        headSha: HEAD,
      });
      expect(await branchPushed(db, s.taskId)).toHaveLength(0);
      expect(mockCreatePullRequest).not.toHaveBeenCalled();
      const failed = await taskEvents(db, s.taskId, "SystemPushFailed");
      expect(failed.map((event) => event.payload)).toMatchObject([
        { reason: GIT_PUSH_IGNORED_REASON },
      ]);
    } finally {
      await db.execute(
        sql`drop trigger if exists repoint_on_artifact_serial on project_artifact_serials`,
      );
      await db.execute(sql`drop function if exists repoint_on_artifact_serial()`);
      await destroyTestDatabase(pglite);
    }
  });

  it("records no PR when the attachment retires during the provider call", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      await pushCoordinator(db, s.taskId);
      const row = await onlyRow(db);
      mockCreatePullRequest.mockImplementationOnce(async () => {
        await db.transaction((tx) => retireProjectRemote(tx, s.remote, "retiring"));
        return {
          id: "pr-1",
          number: 42,
          webUrl: "https://github.com/o/r/pull/42",
          headSha: HEAD,
          sourceRepositoryId: "7",
          targetRepositoryId: "7",
        };
      });
      await signal(s.runtimeId, {
        type: "GitPushFinished",
        pushId: row.id,
        branch: "b1",
        headSha: HEAD,
      });
      await runDueEffects(db, ["git_push"]);
      expect(mockCreatePullRequest).toHaveBeenCalledTimes(1);
      expect(await prArtifacts(db, s.taskId)).toHaveLength(0);
      expect(await taskEvents(db, s.taskId, "SystemPushFailed")).toEqual([]);
      expect(await branchPushed(db, s.taskId)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("records no PR when the attachment retires inside the PR artifact transaction", async () => {
    const { db, pglite } = await createTestDatabase({ fresh: true });
    try {
      const s = await setup(db);
      await pushCoordinator(db, s.taskId);
      const row = await onlyRow(db);
      // Fires in the PR artifact transaction only: by then the branch-pushed
      // row exists. It lands between the pre-call check and the locked one.
      await db.execute(sql`
        create function repoint_on_pr_serial() returns trigger language plpgsql as $$
        begin
          if exists (
            select 1 from artifacts
            where project_id = new.project_id and type = 'branch-pushed'
          ) then
            update project_git_remotes set state = 'retiring', is_default = false where project_id = new.project_id;
          end if;
          return new;
        end $$`);
      await db.execute(sql`
        create trigger repoint_on_pr_serial before insert on project_artifact_serials
        for each row execute function repoint_on_pr_serial()`);
      await signal(s.runtimeId, {
        type: "GitPushFinished",
        pushId: row.id,
        branch: "b1",
        headSha: HEAD,
      });
      expect(await branchPushed(db, s.taskId)).toHaveLength(1);
      expect(mockCreatePullRequest).toHaveBeenCalledTimes(1);
      expect(await prArtifacts(db, s.taskId)).toHaveLength(0);
      expect(await taskEvents(db, s.taskId, "SystemPushFailed")).toEqual([]);
      expect(await branchPushed(db, s.taskId)).toHaveLength(1);
    } finally {
      await db.execute(
        sql`drop trigger if exists repoint_on_pr_serial on project_artifact_serials`,
      );
      await db.execute(sql`drop function if exists repoint_on_pr_serial()`);
      await destroyTestDatabase(pglite);
    }
  });

  it("ignores a completion after the coordinator is replaced", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      await pushCoordinator(db, s.taskId);
      const row = await onlyRow(db);
      await db.update(agents).set({ branchName: "b2" }).where(eq(agents.id, s.coordinator.id));
      await signal(s.runtimeId, {
        type: "GitPushFinished",
        pushId: row.id,
        branch: "b1",
        error: "hook failed",
      });
      expect(await branchPushed(db, s.taskId)).toHaveLength(0);
      const failed = await taskEvents(db, s.taskId, "SystemPushFailed");
      expect(failed.map((event) => event.payload)).toMatchObject([
        { reason: GIT_PUSH_IGNORED_REASON },
      ]);
      expect(await dirty(db, s.taskId)).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("sends nothing when the pinned attachment retires before dispatch", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      const started = await startCoordinatorPush(db, { taskId: s.taskId, origin: "manual" });
      expect(started.started).toBe(true);
      await db.transaction((tx) => retireProjectRemote(tx, s.remote, "retiring"));
      await runDueEffects(db, ["git_push"]);
      expect(gitPushCalls()).toHaveLength(0);
      expect(await onlyRow(db)).toMatchObject({
        state: "failed",
        sendAttempts: 0,
        error: GIT_PUSH_OBSOLETE_REASON,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("reports a goal push that fails after its start ACK without starting another", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      await updateTaskPolicy(db, s.taskId, { kind: "goal", baseBranch: "goals-1" });
      const executing = await resolveTaskState(db, s.taskId);
      if (!executing) throw new Error("goal task state missing");
      await mcpSetTaskProgress(
        db,
        buildMcpSession(s, "coordinator", {
          taskKind: "goal",
          taskState: mcpTaskState("running"),
          isGoalie: true,
          scopeTaskId: s.taskId,
        }),
        {
          pct: 100,
          note: "Goal complete",
          expected_revision: executing.revision,
          expected_cycle: executing.cycle,
        },
        { commandId: `goal-progress-${s.taskId}` },
      );
      await runDueEffects(db, ["goal_reached_publish"]);
      const first = await onlyRow(db);
      expect(first).toMatchObject({ origin: "goal", state: "running" });

      await signal(s.runtimeId, {
        type: "GitPushFinished",
        pushId: first.id,
        branch: "b1",
        error: "pre-push hook exited with 1\ntests failed",
      });
      await runDueEffects(db, ["goal_reached_publish"]);
      const failed = await taskEvents(db, s.taskId, "SystemPushFailed");
      expect(failed.map((event) => event.payload)).toMatchObject([
        {
          reason: `${publicFailureReason("push_refused")}. Details: pre-push hook exited with 1 tests failed`,
        },
      ]);
      const rows = await db
        .select()
        .from(gitPushRequests)
        .where(eq(gitPushRequests.taskId, s.taskId));
      expect(rows.map((row) => row.state)).toEqual(["failed"]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["admission rejection", "settled row"] as const)(
    "stops goal publication after a redaction-cap %s",
    async (failure) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await setup(db);
        await updateTaskPolicy(db, s.taskId, { kind: "goal", baseBranch: "goals-1" });
        if (failure === "admission rejection") {
          vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
            await args[6]?.(() => undefined);
            throw new CommandAckRejectedError(
              args[4] ?? "test",
              "provider detail",
              "redaction_capacity_exceeded",
            );
          });
        }
        const executing = await resolveTaskState(db, s.taskId);
        if (!executing) throw new Error("goal task state missing");
        await mcpSetTaskProgress(
          db,
          buildMcpSession(s, "coordinator", {
            taskKind: "goal",
            taskState: mcpTaskState("running"),
            isGoalie: true,
            scopeTaskId: s.taskId,
          }),
          {
            pct: 100,
            note: "Goal complete",
            expected_revision: executing.revision,
            expected_cycle: executing.cycle,
          },
          { commandId: `goal-progress-${s.taskId}` },
        );
        await runDueEffects(db, ["goal_reached_publish"]);
        if (failure === "settled row") {
          const first = await onlyRow(db);
          await settleGitPush(db, {
            pushId: first.id,
            outcome: {
              state: "failed",
              error: "runtime redaction registry is full",
              errorClass: "redaction_capacity_exceeded",
            },
          });
          vi.mocked(isRuntimeConnected).mockReturnValue(false);
          readySessions.clear();
        }
        await runDueEffects(db, ["goal_reached_publish"]);
        await runDueEffects(db, ["goal_reached_publish"]);
        expect(await onlyRow(db)).toMatchObject({
          origin: "goal",
          state: "failed",
          errorClass: "redaction_capacity_exceeded",
          error: "runtime redaction registry is full",
        });
        expect(gitPushCalls()).toHaveLength(1);
        const [owner] = await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.effectKind, "goal_reached_publish"));
        expect(owner).toMatchObject({
          state: "dead",
          lastError: expect.stringContaining("runtime redaction registry is full") as string,
        });
        expect(mockCreatePullRequest).not.toHaveBeenCalled();
        expect(await taskEvents(db, s.taskId, "SystemPushFailed")).toHaveLength(1);
      } finally {
        vi.mocked(isRuntimeConnected).mockReturnValue(true);
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["auth_rejected", "deadline"] as const)(
    "keeps the original exact goal push owner after a %s failure",
    async (failure) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await setup(db);
        await updateTaskPolicy(db, s.taskId, { kind: "goal", baseBranch: "goals-1" });
        if (failure === "auth_rejected") await coverWithFake(db, s);
        let pushes = 0;
        setMockGitPushOutcome(() => {
          pushes += 1;
          if (pushes === 1 && failure === "deadline") return "no-report";
          return pushes === 1
            ? { error: "push refused", errorClass: "auth_rejected" }
            : { headSha: HEAD };
        });
        const executing = await resolveTaskState(db, s.taskId);
        if (!executing) throw new Error("goal task state missing");
        await mcpSetTaskProgress(
          db,
          buildMcpSession(s, "coordinator", {
            taskKind: "goal",
            taskState: mcpTaskState("running"),
            isGoalie: true,
            scopeTaskId: s.taskId,
          }),
          {
            pct: 100,
            note: "Goal complete",
            expected_revision: executing.revision,
            expected_cycle: executing.cycle,
          },
          { commandId: `goal-progress-${s.taskId}` },
        );

        await runDueEffects(db, ["goal_reached_publish"]);
        if (failure === "deadline") {
          const first = await onlyRow(db);
          await db
            .update(gitPushRequests)
            .set({ deadlineAt: new Date(Date.now() - 1_000) })
            .where(eq(gitPushRequests.id, first.id));
          await drainGitPushDeadlines(db);
        }
        await runDueEffects(db, ["goal_reached_publish"]);
        const rows = await db
          .select()
          .from(gitPushRequests)
          .where(eq(gitPushRequests.taskId, s.taskId));
        expect(rows.map((row) => [row.origin, row.state])).toEqual([["goal", "failed"]]);
        expect(pushes).toBe(1);
        expect(mockCreatePullRequest).not.toHaveBeenCalled();
        expect(await branchPushed(db, s.taskId)).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});

const TRANSIENT_PUSH_ERROR = "git push failed: unexpected http status code: 503";

async function ownerEffect(db: AppDb, effectId: string | null) {
  const [effect] = await db
    .select()
    .from(taskEffects)
    .where(eq(taskEffects.id, effectId ?? ""));
  if (!effect) throw new Error("git_push effect missing");
  return effect;
}

async function pushRows(db: AppDb, taskId: string) {
  return db
    .select()
    .from(gitPushRequests)
    .where(eq(gitPushRequests.taskId, taskId))
    .orderBy(gitPushRequests.createdAt, gitPushRequests.id);
}

/** Start an auto push and report a transient failure for it. */
async function failFirstAutoPush(db: AppDb, s: { taskId: string; runtimeId: string }) {
  expect(await pushCoordinatorIfDirty(db, s.taskId)).toEqual({ started: true });
  const first = await onlyRow(db);
  await signal(s.runtimeId, {
    type: "GitPushFinished",
    pushId: first.id,
    branch: "b1",
    error: TRANSIENT_PUSH_ERROR,
    errorClass: "transient",
  });
  return first;
}

describe("terminal push preparation", () => {
  it.each(["access_missing", "permission_denied", "credential_mismatch"] as const)(
    "settles a proven local %s refusal before sending",
    async (cause) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await setup(db);
        const pushed = await startCoordinatorPush(db, { taskId: s.taskId, origin: "manual" });
        if (!pushed.started) throw new Error(pushed.reason);
        const valid = await remoteCredentials.prepareRemoteCredential(
          db,
          remoteRef(s.remote),
          "push",
        );
        const preparation = vi
          .spyOn(remoteCredentials, "prepareRemoteCredential")
          .mockImplementation(() => {
            if (cause === "access_missing") return Promise.reject(new RepoNotReadyError("p", []));
            if (cause === "permission_denied")
              return Promise.reject(new GithubAppTokenRefusedError());
            return Promise.resolve({
              ...valid,
              credential: {
                ...valid.credential,
                envelope: { ...valid.credential.envelope, kid: "wrong-account-key" },
              },
            });
          });
        onTestFinished(() => {
          preparation.mockRestore();
        });
        await driveGitPush(db, pushed.pushId, { credential: { kind: "token" } });
        expect(await onlyRow(db)).toMatchObject({
          state: "failed",
          sendAttempts: 0,
          errorClass: "credential_rejected",
          error: publicFailureReason(cause),
        });
        expect(gitPushCalls()).toHaveLength(0);
        await runDueEffects(db, ["git_push"]);
        expect(await dirty(db, s.taskId)).toBe(true);
        const deadline = new Date(Date.now() + 3600_000);
        expect(await drainGitPushDeadlines(db, deadline)).toEqual([]);
        const notices = await taskEvents(db, s.taskId, "SystemPushFailed");
        expect(
          notices.map((event) => uiEventWireSchema.parse(uiEventWireFromRow(event))),
        ).toMatchObject([
          { agentId: s.coordinator.id, payload: { reason: publicFailureReason(cause) } },
        ]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("reports missing access when the project token is replaced after the reservation", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      const pushed = await startCoordinatorPush(db, { taskId: s.taskId, origin: "manual" });
      if (!pushed.started) throw new Error(pushed.reason);
      await seedProjectGitToken(db, { ...s, plaintext: "replacement-token" });
      await driveGitPush(db, pushed.pushId, { credential: { kind: "token" } });
      expect(await onlyRow(db)).toMatchObject({
        state: "failed",
        sendAttempts: 0,
        errorClass: "credential_rejected",
        error: publicFailureReason("access_missing"),
      });
      expect(gitPushCalls()).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("leaves a Result publication's unsent credential failure to its publication owner", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      await updateTaskPolicy(db, s.taskId, {
        deliveryCode: "required",
        resultRequirement: "required",
        validationEffort: "off",
      });
      await db.insert(artifacts).values({
        seq: 1,
        id: newWireCommandId(),
        taskId: s.taskId,
        projectId: s.projectId,
        agentId: s.coordinator.id,
        type: "commit",
        title: "Result head",
        refData: { sha: HEAD, branch: "b1" },
      });
      const { commitResultSubmission } = await import("@/server/engine/results/submission");
      await commitResultSubmission(db, {
        taskId: s.taskId,
        projectId: s.projectId,
        coordinatorAgentId: s.coordinator.id,
        executionGeneration: 0,
        expectedCycle: 1,
        publicationDelaySeconds: 3600,
        request: {
          commandId: "publication-credential-preparation",
          summary: "Published Result",
          include: [],
        },
        repository: {
          kind: "repository_snapshot",
          branch: "b1",
          headSha: HEAD,
          provider: "github",
          prNumber: null,
          prUrl: null,
          mergeCommitSha: null,
          providerReceipt: null,
        },
      });
      await flushBackgroundWork();
      const [owner] = await db
        .select()
        .from(taskEffects)
        .where(and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "result_publish")));
      if (!owner) throw new Error("missing Result publication owner");
      const preparation = vi
        .spyOn(remoteCredentials, "prepareRemoteCredential")
        .mockRejectedValue(new GithubAppTokenRefusedError());
      onTestFinished(() => {
        preparation.mockRestore();
      });
      await db
        .update(taskEffects)
        .set({ availableAt: new Date(0) })
        .where(eq(taskEffects.id, owner.id));
      await runEffectSweep(db, { kinds: ["result_publish"], effectIds: [owner.id] });
      expect(await onlyRow(db)).toMatchObject({
        origin: "publication",
        state: "failed",
        sendAttempts: 0,
        errorClass: "credential_rejected",
      });
      expect(await taskEvents(db, s.taskId, "SystemPushFailed")).toEqual([]);
      expect(await taskEvents(db, s.taskId, "SystemPublicationFailed")).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["issuer", "undispatched", "paused_at_send", "contended_at_send", "ack_lost"] as const)(
    "uses terminal CAS evidence at the deadline (%s)",
    async (scenario) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await setup(db);
        const pushed = await startCoordinatorPush(db, { taskId: s.taskId, origin: "auto" });
        if (!pushed.started) throw new Error(pushed.reason);
        const drive = () => driveGitPush(db, pushed.pushId, { credential: { kind: "token" } });
        if (scenario === "issuer") {
          const preparation = vi
            .spyOn(remoteCredentials, "prepareRemoteCredential")
            .mockRejectedValue(new Error("issuer unavailable"));
          onTestFinished(() => {
            preparation.mockRestore();
          });
          await expect(drive()).rejects.toThrow("issuer unavailable");
          expect((await onlyRow(db)).preparationFailure).toBe("credential");
        } else if (scenario === "paused_at_send") {
          const socketSend = vi.fn();
          vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
            expect((await onlyRow(db)).sendAttempts).toBe(1);
            await db
              .update(taskStates)
              .set({ pausedAt: new Date(), pausedBy: s.userId })
              .where(eq(taskStates.taskId, s.taskId));
            await runSendBoundary(args, socketSend);
            throw new Error("paused send fence did not refuse the push");
          });
          const frozen = await drive();
          expect(frozen?.sendAttempts).toBe(0);
          expect(frozen?.command?.type).toBe("GitPush");
          expect(socketSend).not.toHaveBeenCalled();
        } else if (scenario === "contended_at_send") {
          vi.mocked(sendRuntimeCommand).mockRejectedValueOnce(
            new UnsentDispatchContentionError("test dispatch gate", "55P03"),
          );
          await expect(drive()).rejects.toBeInstanceOf(UnsentDispatchContentionError);
          const frozen = await onlyRow(db);
          expect(frozen.sendAttempts).toBe(0);
          expect(frozen.command?.type).toBe("GitPush");
        } else if (scenario === "ack_lost") {
          vi.mocked(sendRuntimeCommand).mockRejectedValueOnce(
            new CommandAckLostError({
              runtimeId: s.runtimeId,
              commandId: pushed.pushId,
              commandType: "GitPush",
              dispatchedAt: new Date(),
              message: "lost ACK",
            }),
          );
          expect(await drive()).toMatchObject({ state: "awaiting_result", sendAttempts: 1 });
        }
        const cause =
          scenario === "issuer"
            ? "credential_preparation_failed"
            : scenario === "ack_lost"
              ? "runtime_no_report"
              : "push_not_started";
        await db.update(gitPushRequests).set({ deadlineAt: new Date(Date.now() - 1000) });
        await drainGitPushDeadlines(db);
        expect(await onlyRow(db)).toMatchObject({
          state: "failed",
          failureCause: cause,
          error: publicFailureReason(cause),
        });
        if (scenario === "paused_at_send")
          await db
            .update(taskStates)
            .set({ pausedAt: null, pausedBy: null })
            .where(eq(taskStates.taskId, s.taskId));
        await runDueEffects(db, ["git_push"]);
        if (scenario === "ack_lost") {
          expect(await taskEvents(db, s.taskId, "SystemPushFailed")).toEqual([]);
          expect(await ownerEffect(db, (await onlyRow(db)).ownerEffectId)).toMatchObject({
            state: "pending",
          });
        } else {
          expect(await taskEvents(db, s.taskId, "SystemPushFailed")).toMatchObject([
            { payload: { reason: publicFailureReason(cause) } },
          ]);
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});

describe("auto push retry", () => {
  afterEach(() => {
    vi.mocked(isRuntimeConnected).mockReturnValue(true);
  });

  it("retries a transient failure after the backoff with no other activity", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      const first = await failFirstAutoPush(db, s);
      expect(await onlyRow(db)).toMatchObject({ state: "failed", errorClass: "transient" });

      // Admission rewrites the payload only: no request row while it waits.
      const waiting = await ownerEffect(db, first.ownerEffectId);
      expect(waiting).toMatchObject({
        state: "pending",
        payload: { autoRetry: 1, retryOf: first.id },
      });
      expect((waiting.payload as { pushId: string }).pushId).not.toBe(first.id);
      expect(waiting.availableAt.getTime() - waiting.updatedAt.getTime()).toBe(30_000);
      expect(await taskEvents(db, s.taskId, "SystemPushFailed")).toEqual([]);
      expect(await dirty(db, s.taskId)).toBe(true);

      await runEffectSweep(db, {
        kinds: ["git_push"],
        now: new Date(waiting.availableAt.getTime() - 1),
      });
      expect(await pushRows(db, s.taskId)).toHaveLength(1);
      expect((await ownerEffect(db, first.ownerEffectId)).availableAt).toEqual(waiting.availableAt);

      setMockGitPushOutcome(() => ({ headSha: HEAD }));
      await runEffectSweep(db, { kinds: ["git_push"], now: waiting.availableAt });
      const started = await pushRows(db, s.taskId);
      expect(started.map((row) => [row.origin, row.state])).toEqual([
        ["auto", "failed"],
        ["auto", "dispatching"],
      ]);
      expect(started[1]?.id).toBe((waiting.payload as { pushId: string }).pushId);
      expect(started[1]?.ownerEffectId).toBe(first.ownerEffectId);
      expect(await dirty(db, s.taskId)).toBe(false);

      await runDueEffects(db, ["git_push"]);
      expect((await pushRows(db, s.taskId)).map((row) => row.state)).toEqual([
        "failed",
        "succeeded",
      ]);
      expect(await branchPushed(db, s.taskId)).toHaveLength(1);
      expect((await ownerEffect(db, first.ownerEffectId)).state).toBe("succeeded");
      expect(gitPushCalls()).toHaveLength(2);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["project token kept", "project token replaced", "rejected token"] as const)(
    "succeeds a failed linked writer only with the project's reserved credential (%s)",
    async (mode) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await setup(db);
        await linkActor(db, s.userId, "github");
        const started = await startCoordinatorPush(db, { taskId: s.taskId, origin: "auto" });
        if (!started.started) throw new Error(started.reason);
        const linked = await freezeLinkedPush(db, started.pushId);
        await driveGitPush(db, linked.id, { credential: { kind: "token" } });
        expect(await onlyRow(db)).toMatchObject({
          state: "running",
          credentialPrincipal: "user:link",
        });
        await signal(s.runtimeId, {
          type: "GitPushFinished",
          pushId: linked.id,
          branch: "b1",
          error: TRANSIENT_PUSH_ERROR,
          errorClass: mode === "rejected token" ? "auth_rejected" : "transient",
        });
        const effect = await ownerEffect(db, linked.ownerEffectId);
        if (mode === "rejected token") {
          expect(await onlyRow(db)).toMatchObject({
            state: "failed",
            errorClass: "credential_rejected",
          });
          expect(effect.state).not.toBe("pending");
          expect(effect.payload).not.toHaveProperty("autoRetry");
          expect(gitPushCalls()).toHaveLength(1);
          return;
        }
        expect(effect).toMatchObject({
          state: "pending",
          payload: { autoRetry: 1, retryOf: linked.id },
        });
        if (mode === "project token replaced")
          await seedProjectGitToken(db, { ...s, plaintext: "replacement-token" });
        await runEffectSweep(db, { kinds: ["git_push"], now: effect.availableAt });
        const retry = (await pushRows(db, s.taskId)).find((row) => row.id !== linked.id);
        if (mode === "project token replaced") {
          expect(retry?.sendAttempts ?? 0).toBe(0);
          expect(gitPushCalls()).toHaveLength(1);
          return;
        }
        expect(retry).toMatchObject({
          state: "running",
          sendAttempts: 1,
          credentialPrincipal: "pat",
          credentialUserFence: null,
        });
        expect(gitPushCalls()).toHaveLength(2);
        expect(acceptedCommands("ProviderOp")).toHaveLength(0);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("does not block a manual push during the wait, and the manual push ends the retry", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      const first = await failFirstAutoPush(db, s);
      expect((await ownerEffect(db, first.ownerEffectId)).payload).toMatchObject({ autoRetry: 1 });

      setMockGitPushOutcome(() => ({ headSha: HEAD }));
      await pushCoordinator(db, s.taskId);
      // New work lands after the manual push; the retry still yields to it.
      await db.update(tasks).set({ dirty: true }).where(eq(tasks.id, s.taskId));

      await runDueEffects(db, ["git_push"]);
      expect((await pushRows(db, s.taskId)).map((row) => [row.origin, row.state])).toEqual([
        ["auto", "failed"],
        ["manual", "succeeded"],
      ]);
      expect((await ownerEffect(db, first.ownerEffectId)).state).toBe("succeeded");
      expect(await dirty(db, s.taskId)).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not retry a permanent failure", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      await pushCoordinatorIfDirty(db, s.taskId);
      const first = await onlyRow(db);
      await signal(s.runtimeId, {
        type: "GitPushFinished",
        pushId: first.id,
        branch: "b1",
        error: "git push failed: authentication required",
        errorClass: "permanent",
      });
      expect(await onlyRow(db)).toMatchObject({ state: "failed", errorClass: "permanent" });
      expect(await ownerEffect(db, first.ownerEffectId)).toMatchObject({
        state: "succeeded",
        payload: { pushId: first.id },
      });
      const notices = await taskEvents(db, s.taskId, "SystemPushFailed");
      expect(
        notices.map((event) => uiEventWireSchema.parse(uiEventWireFromRow(event)).payload),
      ).toEqual([
        {
          type: "SystemPushFailed",
          reason: `${publicFailureReason("push_refused")}. Details: git push failed: authentication required`,
        },
      ]);
      await runDueEffects(db, ["git_push"]);
      expect(await pushRows(db, s.taskId)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("ends after the third retry fails", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      setMockGitPushOutcome((command) =>
        gitPushCalls().length === 1
          ? "no-report"
          : { error: `${TRANSIENT_PUSH_ERROR} (${command.pushId})`, errorClass: "transient" },
      );
      const first = await failFirstAutoPush(db, s);
      for (let retry = 1; retry <= AUTO_PUSH_RETRY_LIMIT; retry += 1) {
        expect(await ownerEffect(db, first.ownerEffectId)).toMatchObject({
          state: "pending",
          payload: { autoRetry: retry },
        });
        await runDueEffects(db, ["git_push"]);
        await runDueEffects(db, ["git_push"]);
      }
      const rows = await pushRows(db, s.taskId);
      expect(rows.map((row) => row.state)).toEqual(["failed", "failed", "failed", "failed"]);
      expect(new Set(rows.map((row) => row.id)).size).toBe(4);
      expect(await ownerEffect(db, first.ownerEffectId)).toMatchObject({
        state: "succeeded",
        payload: { autoRetry: AUTO_PUSH_RETRY_LIMIT },
      });
      expect(await taskEvents(db, s.taskId, "SystemPushFailed")).toMatchObject([
        {
          payload: {
            reason: `${publicFailureReason("push_transient_exhausted")}. Details: ${rows.at(-1)?.error}`,
          },
        },
      ]);
      await runDueEffects(db, ["git_push"]);
      expect(await pushRows(db, s.taskId)).toHaveLength(4);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("reports once when the last retry cannot start", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      const first = await failFirstAutoPush(db, s);
      vi.mocked(isRuntimeConnected).mockReturnValue(false);
      for (let retry = 1; retry <= AUTO_PUSH_RETRY_LIMIT; retry += 1) {
        expect(await taskEvents(db, s.taskId, "SystemPushFailed")).toEqual([]);
        await runDueEffects(db, ["git_push"]);
      }
      expect(await ownerEffect(db, first.ownerEffectId)).toMatchObject({ state: "succeeded" });
      expect(await taskEvents(db, s.taskId, "SystemPushFailed")).toMatchObject([
        { payload: { reason: publicFailureReason("runtime_unavailable") } },
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("retries again when the runtime is offline at the retry run, then lands after reconnect", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      const first = await failFirstAutoPush(db, s);

      vi.mocked(isRuntimeConnected).mockReturnValue(false);
      await runDueEffects(db, ["git_push"]);
      expect(await pushRows(db, s.taskId)).toHaveLength(1);
      const waiting = await ownerEffect(db, first.ownerEffectId);
      expect(waiting).toMatchObject({
        state: "pending",
        payload: { autoRetry: 2, retryOf: first.id },
      });
      expect(waiting.availableAt.getTime() - waiting.updatedAt.getTime()).toBe(120_000);

      vi.mocked(isRuntimeConnected).mockReturnValue(true);
      setMockGitPushOutcome(() => ({ headSha: HEAD }));
      await runDueEffects(db, ["git_push"]);
      await runDueEffects(db, ["git_push"]);
      expect((await pushRows(db, s.taskId)).map((row) => row.state)).toEqual([
        "failed",
        "succeeded",
      ]);
      expect((await ownerEffect(db, first.ownerEffectId)).state).toBe("succeeded");
      expect(await branchPushed(db, s.taskId)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("retries a retry row that the runtime dropped before its send, then lands after reconnect", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      const first = await failFirstAutoPush(db, s);
      await runDueEffects(db, ["git_push"], 1);
      const inserted = await pushRows(db, s.taskId);
      expect(inserted.map((row) => row.state)).toEqual(["failed", "dispatching"]);

      vi.mocked(isRuntimeConnected).mockReturnValue(false);
      await runDueEffects(db, ["git_push"]);
      expect((await pushRows(db, s.taskId))[1]).toMatchObject({
        state: "failed",
        sendAttempts: 0,
        error: "runtime-disconnected",
        errorClass: "transient",
      });
      expect(await ownerEffect(db, first.ownerEffectId)).toMatchObject({
        state: "pending",
        payload: { autoRetry: 2, retryOf: inserted[1]?.id },
      });
      // A benign auto reason restores dirty without reporting a pending retry.
      expect(await taskEvents(db, s.taskId, "SystemPushFailed")).toEqual([]);
      expect(await dirty(db, s.taskId)).toBe(true);

      vi.mocked(isRuntimeConnected).mockReturnValue(true);
      setMockGitPushOutcome(() => ({ headSha: HEAD }));
      await runDueEffects(db, ["git_push"]);
      await runDueEffects(db, ["git_push"]);
      expect((await pushRows(db, s.taskId)).map((row) => row.state)).toEqual([
        "failed",
        "failed",
        "succeeded",
      ]);
      expect((await ownerEffect(db, first.ownerEffectId)).state).toBe("succeeded");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("short-lived push credentials", () => {
  it("keeps a classified redaction-cap rejection permanent with the fixed message", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
        await acceptRuntimeCommand(...args);
        throw new CommandAckRejectedError(
          args[4] ?? "test",
          "provider detail",
          "redaction_capacity_exceeded",
        );
      });
      await pushCoordinatorIfDirty(db, s.taskId);
      await runDueEffects(db, ["git_push"]);
      expect(await onlyRow(db)).toMatchObject({
        state: "failed",
        errorClass: "redaction_capacity_exceeded",
        error: "runtime redaction registry is full",
      });
      expect(gitPushCalls()).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("records the SSH initiator and uses that actor for PR creation", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      await db.update(users).set({ name: "Bob" }).where(eq(users.id, s.userId));
      const alice = `alice-${s.taskId}`;
      await db.insert(users).values({ id: alice, name: "Alice", email: `${alice}@example.test` });
      setMockGitPushOutcome(() => ({ headSha: HEAD }));
      await pushCoordinatorWithSshKey(
        db,
        s.taskId,
        (await sealTestSecret(db, s.accountId, "ssh-key", sshKeyBinding("https://github.com/o/r")))
          .envelope,
        alice,
      );
      await runDueEffects(db, ["git_push"]);
      expect(await onlyRow(db)).toMatchObject({
        origin: "ssh",
        actorUserId: alice,
        state: "succeeded",
        command: null,
      });
      expect(await prArtifacts(db, s.taskId)).toHaveLength(1);
      expect((await prArtifacts(db, s.taskId))[0]?.refData.repository).toEqual({
        provider: "github",
        host: "github.com",
        forgeRepoId: "7",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("push credential renewal", () => {
  it.each([false, true])(
    "freezes the renewed credential and reply id across duplicate requests: target=%s",
    async (target) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await setup(db);
        if (target) await installTestCodeTarget(db, s.taskId);
        await pushCoordinatorIfDirty(db, s.taskId);
        const row = await onlyRow(db);
        const input = { runtimeId: s.runtimeId, pushId: row.id, renewalId: crypto.randomUUID() };
        expect(await db.transaction((tx) => prepareGitPushCredentialRenewal(tx, input))).toBe(true);
        expect((await onlyRow(db)).renewalCommand).toBeNull();
        await sendGitPushCredentialRenewal(db, input);
        const reply = (await onlyRow(db)).renewalCommand;
        expect(reply?.body).toEqual({
          type: "RenewGitPushCredential",
          pushId: row.id,
          renewalId: input.renewalId,
          pinned: true,
          repoUrl: row.repoUrl,
          verifiedOwner: row.command?.verifiedOwner,
          gitToken: row.command?.gitToken,
          authScheme: row.command?.authScheme,
          credentialExpiresAt: null,
        });
        if (target) {
          expect(row).toMatchObject({ expectedRemoteHeadSha: HEAD, codeTargetEpoch: 3 });
          expect(row.command).toMatchObject({ expectedRemoteHeadSha: HEAD });
          expect(await onlyRow(db)).toMatchObject({
            expectedRemoteHeadSha: HEAD,
            codeTargetEpoch: 3,
          });
        } else expect(row.command).not.toHaveProperty("expectedRemoteHeadSha");
        await expect(
          db.transaction((tx) => prepareGitPushCredentialRenewal(tx, input)),
        ).resolves.toBe(true);
        await expect(
          db.transaction((tx) =>
            prepareGitPushCredentialRenewal(tx, { ...input, renewalId: crypto.randomUUID() }),
          ),
        ).resolves.toBe(false);
        await sendGitPushCredentialRenewal(db, input);
        const calls = vi
          .mocked(sendRuntimeCommand)
          .mock.calls.filter(([, command]) => command.type === "RenewGitPushCredential");
        expect(calls).toHaveLength(2);
        expect(calls.map((call) => [call[1], call[4]])).toEqual([
          [reply?.body, reply?.commandId],
          [reply?.body, reply?.commandId],
        ]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each([
    ["dispatching", 1, true],
    ["dispatching", 0, false],
    ["awaiting_result", 1, true],
    ["running", 1, true],
    ["succeeded", 1, false],
    ["failed", 1, false],
  ] as const)(
    "answers state %s with %i sends only when eligible=%s",
    async (state, sendAttempts, eligible) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await setup(db);
        await pushCoordinatorIfDirty(db, s.taskId);
        const row = await onlyRow(db);
        await db
          .update(gitPushRequests)
          .set({
            state,
            sendAttempts,
            completedAt: state === "succeeded" || state === "failed" ? new Date() : null,
          })
          .where(eq(gitPushRequests.id, row.id));
        const input = { runtimeId: s.runtimeId, pushId: row.id, renewalId: crypto.randomUUID() };
        const reply = await db.transaction((tx) => prepareGitPushCredentialRenewal(tx, input));
        expect(reply).toBe(eligible);
        vi.mocked(sendRuntimeCommand).mockClear();
        await sendGitPushCredentialRenewal(db, input);
        expect(sendRuntimeCommand).toHaveBeenCalledTimes(eligible ? 1 : 0);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["runtime", "repository", "coordinator", "ssh"] as const)(
    "does not renew a push with changed %s ownership",
    async (change) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await setup(db);
        await pushCoordinatorIfDirty(db, s.taskId);
        const row = await onlyRow(db);
        if (change === "repository")
          await db.transaction((tx) => retireProjectRemote(tx, s.remote, "retiring"));
        if (change === "coordinator")
          await db
            .update(agents)
            .set({ branchName: "other" })
            .where(eq(agents.id, s.coordinator.id));
        if (change === "ssh")
          await db
            .update(gitPushRequests)
            .set({ origin: "ssh" })
            .where(eq(gitPushRequests.id, row.id));
        const input = {
          runtimeId: change === "runtime" ? "other-runtime" : s.runtimeId,
          pushId: row.id,
          renewalId: crypto.randomUUID(),
        };
        await expect(
          db.transaction((tx) => prepareGitPushCredentialRenewal(tx, input)),
        ).resolves.toBe(change === "repository" || change === "coordinator");
        await sendGitPushCredentialRenewal(db, input);
        expect(acceptedCommands("RenewGitPushCredential")).toHaveLength(0);
        expect((await onlyRow(db)).renewalCommand).toBeNull();
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("resends a committed reply only for a new signal id after failed post-commit delivery", async () => {
    const { db, pglite } = await createTestDatabase();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const s = await setup(db);
      await pushCoordinatorIfDirty(db, s.taskId);
      const row = await onlyRow(db);
      const payload = {
        type: "GitPushCredentialRenewalRequested",
        pushId: row.id,
        renewalId: crypto.randomUUID(),
      } as const;
      const signalId = crypto.randomUUID();
      vi.mocked(sendRuntimeCommand).mockImplementationOnce(() =>
        Promise.reject(new Error("socket unavailable")),
      );
      await handleRuntimeSignal(payload, testSignalContext({ runtimeId: s.runtimeId, signalId }));
      const stored = (await onlyRow(db)).renewalCommand;
      expect(stored?.body).toMatchObject({ gitToken: row.command?.gitToken });
      const count = vi.mocked(sendRuntimeCommand).mock.calls.length;
      await handleRuntimeSignal(payload, testSignalContext({ runtimeId: s.runtimeId, signalId }));
      expect(sendRuntimeCommand).toHaveBeenCalledTimes(count);
      await handleRuntimeSignal(
        payload,
        testSignalContext({ runtimeId: s.runtimeId, signalId: crypto.randomUUID() }),
      );
      expect(sendRuntimeCommand).toHaveBeenCalledTimes(count + 1);
      expect(vi.mocked(sendRuntimeCommand).mock.lastCall?.[1]).toEqual(stored?.body);
      expect(vi.mocked(sendRuntimeCommand).mock.lastCall?.[4]).toBe(stored?.commandId);
      expect(
        (
          await settleGitPush(db, {
            pushId: row.id,
            runtimeId: s.runtimeId,
            authenticatedReport: { branch: row.branch },
            outcome: { state: "succeeded", headSha: HEAD },
          })
        ).settled,
      ).toBe(true);
      await sendGitPushCredentialRenewal(db, {
        runtimeId: s.runtimeId,
        pushId: row.id,
        renewalId: payload.renewalId,
      });
      expect(sendRuntimeCommand).toHaveBeenCalledTimes(count + 1);
    } finally {
      warn.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });
});

async function fetchFixture(
  db: AppDb,
  existing?: { accountId: string; userId: string; runtimeId: string },
) {
  const s = existing
    ? {
        ...(await scaffoldTask(db, {
          accountId: existing.accountId,
          userId: existing.userId,
          withWorker: false,
          withRuntime: { coordinatorRuntimeId: existing.runtimeId },
        })),
        runtimeId: existing.runtimeId,
      }
    : await setup(db);
  const project = await defaultProjectRemote(db, s);
  if (!project?.repoUrl) throw new Error("Fetch project missing repository");
  const executionRepo = {
    kind: "git" as const,
    projectId: s.projectId,
    repoUrl: project.repoUrl,
    gitProvider: project.gitProvider,
    defaultBranch: project.defaultBranch,
    readOnly: false,
    effectiveRepoUrl: project.repoUrl,
    verifiedOwner: {
      provider: project.gitProvider,
      forgeOrigin: new URL(project.repoUrl).origin,
      repositoryId: project.forgeRepoId ?? "7",
    },
  };
  const hint = {
    type: "RepoFetchDue" as const,
    agentId: String(s.coordinator.id),
    executionGeneration: 2,
    spawnIncarnationId: crypto.randomUUID(),
  };
  await db
    .update(agents)
    .set({
      pid: 1234,
      executionGeneration: hint.executionGeneration,
      turnIncarnationId: hint.spawnIncarnationId,
      executionRepo,
      executionProjectId: s.projectId,
    })
    .where(eq(agents.id, s.coordinator.id));
  return {
    ...s,
    remote: project,
    hint,
    executionRepo,
    source: sessionAuthority(s.runtimeId, TEST_CONNECTION_ID, 1),
  };
}

describe("supervisor fetch hints", () => {
  it("does not fall back for an ungranted attachment with a default sibling", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await fetchFixture(db);
      const remote = await db.transaction(async (tx) => {
        const shared = {
          accountId: s.accountId,
          projectId: s.projectId,
          origin: s.executionRepo.verifiedOwner.forgeOrigin,
          gitProvider: s.executionRepo.gitProvider,
          defaultBranch: "main",
          state: "attached" as const,
        };
        return insertProjectRemote(tx, {
          ...shared,
          name: "other",
          repoUrl: "https://github.com/o/non-default",
          forgeRepoId: "923",
        });
      });
      expect(remote.isDefault).toBe(false);
      await db.update(tasks).set({ remoteId: remote.id }).where(eq(tasks.id, s.taskId));
      await db
        .update(agents)
        .set({
          executionRepo: {
            ...s.executionRepo,
            repoUrl: remote.repoUrl,
            effectiveRepoUrl: remote.repoUrl,
            verifiedOwner: { ...s.executionRepo.verifiedOwner, repositoryId: "923" },
          },
        })
        .where(eq(agents.id, s.coordinator.id));
      const resolver = vi.spyOn(remoteCredentials, "prepareRemoteCredential");
      onTestFinished(() => {
        resolver.mockRestore();
      });
      await expect(handleRepoFetchDue(db, s.source, s.hint)).rejects.toThrow(
        CONNECTION_CHANGED_MESSAGE,
      );
      expect(resolver).not.toHaveBeenCalled();
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    "session",
    "generation",
    "incarnation",
    "runtime",
    "no-pid",
    "stopped",
    "stopping",
    "intentional-stop",
    "invalidated",
    "unknown",
    "errored",
    "validator",
    "blank-branch",
    "read-only",
    "scratch",
    "repoint",
    "execution-project",
  ] as const)("rejects an execution with %s before resolving or sending", async (reason) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await fetchFixture(db);
      const patch: Partial<typeof agents.$inferInsert> = {};
      if (reason === "generation") s.hint.executionGeneration += 1;
      if (reason === "incarnation") s.hint.spawnIncarnationId = crypto.randomUUID();
      if (reason === "no-pid") patch.pid = null;
      if (reason === "stopped") patch.stoppedAt = new Date();
      if (reason === "stopping") patch.shutdownRequestedAt = new Date();
      if (reason === "intentional-stop") patch.intentionalStopAt = new Date();
      if (reason === "invalidated") patch.errorType = "execution_repo_invalidated";
      if (reason === "unknown" || reason === "errored") patch.state = reason;
      if (reason === "blank-branch") patch.branchName = " ";
      if (reason === "read-only") patch.executionRepo = { ...s.executionRepo, readOnly: true };
      if (reason === "scratch")
        patch.executionRepo = { kind: "scratch", projectId: s.projectId, readOnly: false };
      if (reason === "execution-project") patch.executionProjectId = null;
      if (Object.keys(patch).length)
        await db.update(agents).set(patch).where(eq(agents.id, s.coordinator.id));
      if (reason === "validator")
        await db.update(roles).set({ isValidator: true }).where(eq(roles.id, s.coordinatorRoleId));
      if (reason === "repoint")
        await db.transaction((tx) => retireProjectRemote(tx, s.remote, "retiring"));
      const resolver = vi.spyOn(remoteCredentials, "prepareExecutionFetchCredential");
      onTestFinished(() => {
        resolver.mockRestore();
      });
      const source =
        reason === "runtime"
          ? sessionAuthority("other-runtime", "wrong", 1)
          : reason === "session"
            ? sessionAuthority(s.runtimeId, s.source.connectionId, 2)
            : s.source;
      await handleRepoFetchDue(db, source, s.hint);
      expect(resolver).not.toHaveBeenCalled();
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["coordinator", "manager"] as const)(
    "%s dedupes only successful fetches for 55 seconds and resolves the next credential without rearming reconciliation",
    async (wireName) => {
      const { db, pglite } = await createTestDatabase();
      const clock = vi.spyOn(Date, "now");
      try {
        const s = await fetchFixture(db);
        await db.update(agents).set({ wireName }).where(eq(agents.id, s.coordinator.id));
        if (wireName === "manager") await updateTaskPolicy(db, s.taskId, { kind: "manager" });
        const first = await projectGitEnvelope(db, s.projectId);
        if (!first) throw new Error("Missing exact fetch credential");
        const resolver = vi.spyOn(remoteCredentials, "prepareExecutionFetchCredential");
        onTestFinished(() => {
          resolver.mockRestore();
        });
        const before = await db.select().from(taskEffects);
        const now = Date.now();
        clock.mockReturnValue(now);
        await handleRepoFetchDue(db, s.source, s.hint);
        clock.mockReturnValue(now + 54_999);
        await handleRepoFetchDue(db, s.source, s.hint);
        expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
        const next = await seedProjectGitToken(db, { ...s, plaintext: "next-fetch-token" });
        clock.mockReturnValue(now + 55_000);
        await handleRepoFetchDue(db, s.source, s.hint);
        expect(vi.mocked(sendRuntimeCommand).mock.calls.map(([, body]) => body)).toMatchObject([
          {
            type: "FetchRepo",
            agentId: s.hint.agentId,
            repoUrl: s.executionRepo.effectiveRepoUrl,
            verifiedOwner: s.executionRepo.verifiedOwner,
            gitToken: first,
            authScheme: "github_token",
          },
          {
            type: "FetchRepo",
            agentId: s.hint.agentId,
            repoUrl: s.executionRepo.effectiveRepoUrl,
            verifiedOwner: s.executionRepo.verifiedOwner,
            gitToken: next.envelope,
            authScheme: "github_token",
          },
        ]);
        const bodies = vi.mocked(sendRuntimeCommand).mock.calls.map(([, body]) => body);
        expect(bodies.map((body) => (body as { deadlineMs?: number }).deadlineMs)).toEqual([
          now + REPO_FETCH_DUE_DEADLINE_MS,
          now + 55_000 + REPO_FETCH_DUE_DEADLINE_MS,
        ]);
        for (const body of bodies) expect(body).not.toHaveProperty("branch");
        expect(resolver).toHaveBeenCalledTimes(2);
        for (const [, selected] of resolver.mock.calls)
          expect(selected.ref).toEqual(remoteRef(s.remote));
        expect(await db.select().from(taskEffects)).toEqual(before);
      } finally {
        clock.mockRestore();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("does not suppress the next hint after a failed fetch", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await fetchFixture(db);
      const resolver = vi.spyOn(remoteCredentials, "prepareExecutionFetchCredential");
      onTestFinished(() => {
        resolver.mockRestore();
      });
      const next = await projectGitEnvelope(db, s.projectId);
      if (!next) throw new Error("Missing exact fetch credential");
      vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
        await acceptRuntimeCommand(...args);
        throw new CommandAckRejectedError("test", "fetch failed");
      });
      await expect(handleRepoFetchDue(db, s.source, s.hint)).rejects.toThrow("fetch failed");
      await handleRepoFetchDue(db, s.source, s.hint);
      expect(sendRuntimeCommand).toHaveBeenCalledTimes(2);
      expect(resolver).toHaveBeenCalledTimes(2);
      expect(vi.mocked(sendRuntimeCommand).mock.lastCall?.[1]).toMatchObject({
        gitToken: next,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects a replaced attachment PAT at send and immediately retries with its successor", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await fetchFixture(db);
      let replacement: Awaited<ReturnType<typeof seedProjectGitToken>> | undefined;
      vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
        replacement = await seedProjectGitToken(db, {
          accountId: s.accountId,
          projectId: s.projectId,
          plaintext: "fixture-replacement",
        });
        return acceptRuntimeCommand(...args);
      });
      await expect(handleRepoFetchDue(db, s.source, s.hint)).rejects.toThrow(
        CONNECTION_CHANGED_MESSAGE,
      );
      expect(acceptedCommands("FetchRepo")).toHaveLength(0);
      await handleRepoFetchDue(db, s.source, s.hint);
      expect(acceptedCommands("FetchRepo")[0]?.[1]).toMatchObject({
        gitToken: replacement?.envelope,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["pin", "grant", "closed", "paused"] as const)(
    "rechecks pinned %s after preparation before actual dispatch",
    async (change) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await fetchFixture(db);
        const remote = s.remote;
        const selection = await requireRemoteSelection(db, remoteRef(remote));
        const grant = selection.anchor.integrationId;
        const sent = vi.fn();
        let reachedFence = false;
        vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
          if (change === "pin")
            await db.update(tasks).set({ baseBranch: "other" }).where(eq(tasks.id, s.taskId));
          if (change === "grant")
            await db
              .update(accountIntegrations)
              .set({ coverage: [] })
              .where(eq(accountIntegrations.id, grant));
          if (change === "closed")
            await db
              .update(taskStates)
              .set({
                phase: "closed",
                outcome: "success",
                closureCause: "user",
                finishedAt: new Date(),
              })
              .where(eq(taskStates.taskId, s.taskId));
          if (change === "paused")
            await db
              .update(taskStates)
              .set({ pausedAt: new Date(), pausedBy: s.userId })
              .where(eq(taskStates.taskId, s.taskId));
          reachedFence = true;
          await runSendBoundary(args, sent);
          throw new Error("unexpected send");
        });
        await expect(handleRepoFetchDue(db, s.source, s.hint)).rejects.toThrow();
        expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
        expect(reachedFence).toBe(true);
        expect(sent).not.toHaveBeenCalled();
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("rechecks execution identity inside the synchronous send fence", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await fetchFixture(db);
      vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
        await db
          .update(agents)
          .set({ executionGeneration: 3 })
          .where(eq(agents.id, s.coordinator.id));
        return acceptRuntimeCommand(...args);
      });
      await expect(handleRepoFetchDue(db, s.source, s.hint)).rejects.toThrow(
        "Repository fetch execution changed before dispatch",
      );
      await db
        .update(agents)
        .set({ executionGeneration: 2 })
        .where(eq(agents.id, s.coordinator.id));
      await handleRepoFetchDue(db, s.source, s.hint);
      expect(sendRuntimeCommand).toHaveBeenCalledTimes(2);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["credential", "execution"] as const)(
    "keeps same-URL projects independent after one project's %s rejection",
    async (failure) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const first = await fetchFixture(db);
        const second = await fetchFixture(db, first);
        expect(second.executionRepo.repoUrl).toBe(first.executionRepo.repoUrl);
        const resolver = remoteCredentials.prepareExecutionFetchCredential;
        const preparation = vi
          .spyOn(remoteCredentials, "prepareExecutionFetchCredential")
          .mockImplementation((...args) =>
            failure === "credential" && args[1].ref.projectId === first.projectId
              ? Promise.reject(new Error("project credential rejected"))
              : resolver(...args),
          );
        onTestFinished(() => {
          preparation.mockRestore();
        });
        if (failure === "execution") first.hint.executionGeneration += 1;
        if (failure === "credential")
          await expect(handleRepoFetchDue(db, first.source, first.hint)).rejects.toThrow(
            "project credential rejected",
          );
        else await handleRepoFetchDue(db, first.source, first.hint);
        preparation.mockRestore();
        await handleRepoFetchDue(db, second.source, second.hint);
        expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
        expect(vi.mocked(sendRuntimeCommand).mock.lastCall?.[1]).toMatchObject({
          type: "FetchRepo",
          agentId: second.hint.agentId,
        });
        first.hint.executionGeneration = 2;
        await handleRepoFetchDue(db, first.source, first.hint);
        expect(sendRuntimeCommand).toHaveBeenCalledTimes(2);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});

/** Commands the dispatch fence let through: the mock records refused calls too. */
function acceptedCommands(type: string) {
  const mock = vi.mocked(sendRuntimeCommand).mock;
  return mock.calls.filter(
    ([, command], index) =>
      command.type === type && mock.settledResults[index]?.type === "fulfilled",
  );
}

/** Seed a real installation attachment; only token mint I/O is fake. */
async function coverWithFake(db: AppDb, s: { accountId: string; projectId: string }) {
  const remote = await defaultProjectRemote(db, s);
  if (!remote?.forgeRepoId) throw new Error("Missing App repository fixture");
  const integrationId = crypto.randomUUID();
  const fullName = new URL(remote.repoUrl).pathname.slice(1);
  const permissions = { contents: "write", workflows: "write", metadata: "read" } as const;
  await db.insert(accountIntegrations).values({
    id: integrationId,
    accountId: s.accountId,
    provider: "github_app",
    externalId: "4242",
    displayName: "Push App",
    accessMode: "all_projects",
    coverage: [{ repoId: remote.forgeRepoId, fullName, key: fullName.toLowerCase() }],
    config: {
      targetLogin: "o",
      targetType: "Organization",
      repositorySelection: "selected",
      suspendedAt: null,
      boundByUserId: null,
      coverageSyncedAt: new Date().toISOString(),
      capabilities: {
        checkedAt: new Date().toISOString(),
        events: null,
        appPermissions: null,
        permissions,
      },
    },
  });
  const fake = {
    afterIssue: null as (() => Promise<void>) | null,
    issued: [] as string[],
  };
  const mint = vi
    .spyOn(getForgeTokenMinter(), "mintInstallationToken")
    .mockImplementation(async () => {
      await fake.afterIssue?.();
      const token = `fixture-installation-token-${String(fake.issued.length)}`;
      fake.issued.push(token);
      return {
        token,
        expiresAt: new Date(Date.now() + 60 * 60_000),
        permissions,
        repositorySelection: "selected",
        repositoryIds: [Number(remote.forgeRepoId)],
      };
    });
  onTestFinished(() => {
    mint.mockRestore();
  });
  return { fake, integrationId };
}

describe("coverage-backed pushes and fetches", () => {
  it("prepares fetch and push on the same App attachment without a PAT", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      const { fake, integrationId } = await coverWithFake(db, s);
      await db.delete(secrets).where(eq(secrets.scopeId, s.credentialId));
      const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
      if (!task) throw new Error("Missing fetch task");
      const selection = await readTaskRepositoryIdentity(db, task);
      const fetch = await remoteCredentials.prepareExecutionFetchCredential(db, selection);
      expect(fetch).toMatchObject({
        authScheme: "github_token",
        witness: { anchor: { integrationId, lifecycleRevision: 0, accessRevision: 0 } },
      });

      await pushCoordinatorIfDirty(db, s.taskId);
      const row = await onlyRow(db);
      expect(row).toMatchObject({
        credentialPrincipal: "github_app",
        credentialFence: { generation: { integrationId, lifecycleRevision: 0, accessRevision: 0 } },
      });
      expect(gitPushCalls()).toHaveLength(1);
      expect(gitPushCalls()[0]?.[1]).toMatchObject({ gitToken: row.command?.gitToken });
      expect(fake.issued).toHaveLength(2);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["github_app", "gitlab_bot"] as const)(
    "pushes a linked creator's work as the project's %s",
    async (principal) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const bot = principal === "gitlab_bot";
        const s = await setup(
          db,
          bot ? { repoUrl: "https://gitlab.com/o/r", forgeRepoId: "7" } : undefined,
        );
        if (bot) await seedPushBot(db, s.accountId);
        else await coverWithFake(db, s);
        await db.delete(secrets).where(eq(secrets.scopeId, s.credentialId));
        await linkActor(db, s.userId, bot ? "gitlab" : "github");
        const started = await startCoordinatorPush(db, {
          taskId: s.taskId,
          origin: "manual",
          actorUserId: s.userId,
        });
        if (!started.started) throw new Error(started.reason);
        await driveGitPush(db, started.pushId, { credential: { kind: "token" } });
        expect(await onlyRow(db)).toMatchObject({
          state: "running",
          credentialPrincipal: principal,
          credentialUserFence: null,
        });
        expect(gitPushCalls()).toHaveLength(1);
        expect(acceptedCommands("ProviderOp")).toHaveLength(0);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["fenced", "legacy"] as const)(
    "a recovered %s push send after a revocation resolves no fresh credential",
    async (shape) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await setup(db);
        const { fake, integrationId } = await coverWithFake(db, s);
        vi.mocked(sendRuntimeCommand).mockImplementationOnce((...args) =>
          Promise.reject(
            new CommandAckLostError({
              runtimeId: args[0],
              commandId: args[4] ?? "",
              commandType: "GitPush",
              dispatchedAt: new Date(),
              message: "socket closed",
            }),
          ),
        );
        await pushCoordinatorIfDirty(db, s.taskId);
        const row = await onlyRow(db);
        // Command and fence are written by one statement.
        expect(row.command).not.toBeNull();
        expect(row.credentialFence).toMatchObject({
          generation: { integrationId, lifecycleRevision: 0, accessRevision: 0 },
        });
        if (shape === "legacy")
          await db
            .update(gitPushRequests)
            .set({ credentialFence: null })
            .where(eq(gitPushRequests.id, row.id));
        // "Restart": nothing in memory carries over; the grant is then revoked.
        await bumpFakeAccessRevision(db, integrationId);
        const issuedBefore = fake.issued.length;
        await runDueEffects(db, ["git_push"]);
        await runDueEffects(db, ["git_push"]);
        expect(fake.issued).toHaveLength(issuedBefore);
        expect(acceptedCommands("GitPush")).toHaveLength(0);
        expect((await onlyRow(db)).state).not.toBe("running");
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("refuses a frozen credential renewal after the grant changes", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      const { integrationId } = await coverWithFake(db, s);
      await pushCoordinatorIfDirty(db, s.taskId);
      const row = await onlyRow(db);
      const input = { runtimeId: s.runtimeId, pushId: row.id, renewalId: crypto.randomUUID() };
      await db.transaction((tx) => prepareGitPushCredentialRenewal(tx, input));
      vi.mocked(sendRuntimeCommand).mockRejectedValueOnce(new Error("no-send"));
      await expect(sendGitPushCredentialRenewal(db, input)).rejects.toThrow("no-send");
      const [renewed] = await db
        .select({ fence: gitPushRequests.renewalCredentialFence })
        .from(gitPushRequests)
        .where(eq(gitPushRequests.id, row.id));
      expect(renewed?.fence).toEqual({ integrationId, lifecycleRevision: 0, accessRevision: 0 });
      await bumpFakeAccessRevision(db, integrationId);
      await sendGitPushCredentialRenewal(db, input);
      expect(acceptedCommands("RenewGitPushCredential")).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("fails the supervisor fetch when coverage changes between resolution and send", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await fetchFixture(db);
      const { fake, integrationId } = await coverWithFake(db, f);
      fake.afterIssue = () => bumpFakeAccessRevision(db, integrationId);
      await expect(handleRepoFetchDue(db, f.source, f.hint)).rejects.toThrow(
        CONNECTION_CHANGED_MESSAGE,
      );
      expect(acceptedCommands("FetchRepo")).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("fails a task FetchRepo send when coverage changes after resolution", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await fetchFixture(db);
      const { integrationId } = await coverWithFake(db, f);
      const [task] = await db.select().from(tasks).where(eq(tasks.id, f.taskId));
      const [agent] = await db.select().from(agents).where(eq(agents.id, f.coordinator.id));
      if (!task || !agent) throw new Error("fixture rows missing");
      const selected = await readTaskRepositoryIdentity(db, task);
      const credential = await remoteCredentials.prepareExecutionFetchCredential(db, selected);
      const resolution = await resolveRepoRuntimeTarget(db, task, agent);
      if (resolution.outcome !== "available") throw new Error(resolution.reason);
      await bumpFakeAccessRevision(db, integrationId);
      await expect(
        sendPinnedTaskFetchRepo(
          db,
          resolution.target,
          {
            agentId: f.hint.agentId,
            selected,
            repository: {
              repoUrl: f.executionRepo.effectiveRepoUrl,
              verifiedOwner: f.executionRepo.verifiedOwner,
            },
            credential,
          },
          {},
        ),
      ).rejects.toThrow(CONNECTION_CHANGED_MESSAGE);
      expect(acceptedCommands("FetchRepo")).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("installation push renewal cache", () => {
  it("reuses a live token, renews below the reuse threshold and replays frozen reply bytes", async () => {
    const { db, pglite } = await createTestDatabase();
    const cache = new InstallationTokenCache();
    let now = Date.now();
    const issue = vi.fn(() =>
      Promise.resolve({
        token: `ghs_cached_${String(now)}`,
        expiresAt: new Date(now + 3600_000),
        permissions: { contents: "write", workflows: "write", metadata: "read" },
        repositorySelection: "selected" as const,
        repositoryIds: [17],
      }),
    );
    const mint = vi
      .spyOn(getForgeTokenMinter(), "mintInstallationToken")
      .mockImplementation((id, options) => cache.mint(id, options ?? {}, issue, () => now));
    try {
      const s = await setup(db, { repoUrl: "https://github.com/cache/repo", forgeRepoId: "17" });
      await db.insert(accountIntegrations).values({
        id: "push-app",
        accountId: s.accountId,
        provider: "github_app",
        externalId: "4242",
        displayName: "Cache",
        accessMode: "all_projects",
        coverage: [{ repoId: "17", fullName: "cache/repo", key: "cache/repo" }],
        config: {
          targetLogin: "cache",
          targetType: "Organization",
          repositorySelection: "selected",
          suspendedAt: null,
          boundByUserId: null,
          coverageSyncedAt: new Date().toISOString(),
          capabilities: {
            checkedAt: new Date().toISOString(),
            events: null,
            appPermissions: null,
            permissions: { contents: "write", workflows: "write", metadata: "read" },
          },
        },
      });
      await remoteCredentials.prepareRemoteCredential(db, remoteRef(s.remote), "push");
      await pushCoordinatorIfDirty(db, s.taskId);
      expect(issue).toHaveBeenCalledTimes(1);
      const row = await onlyRow(db);
      now += 45 * 60_000;
      const input = { runtimeId: s.runtimeId, pushId: row.id, renewalId: crypto.randomUUID() };
      await db.transaction((tx) => prepareGitPushCredentialRenewal(tx, input));
      await sendGitPushCredentialRenewal(db, input);
      const reply = (await onlyRow(db)).renewalCommand;
      expect(reply?.body.credentialExpiresAt).toBe(new Date(now + 3600_000).toISOString());
      expect(issue).toHaveBeenCalledTimes(2);
      expect(mint.mock.calls.map(([, options]) => options?.fresh === true)).toEqual([
        false,
        false,
        true,
      ]);
      await expect(
        db.transaction((tx) => prepareGitPushCredentialRenewal(tx, input)),
      ).resolves.toBe(true);
      expect(issue).toHaveBeenCalledTimes(2);
    } finally {
      mint.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });
});

describe("trigger-head push ownership fences", () => {
  it("launches a target spelled as the forge web URL and refuses another repository", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      const { project, task, target: codeTarget } = await installTestCodeTarget(db, s.taskId);
      const { repoUrl, defaultBranch, gitProvider } = project;
      if (!repoUrl || !defaultBranch) throw new Error("missing repository");
      const webTask = {
        ...task,
        codeTarget: {
          ...codeTarget,
          repository: { ...codeTarget.repository, repoUrl: webRepoSpelling(repoUrl) },
        },
      };
      const execution = (url: string) => {
        const selected = { ...project, repoUrl: url };
        return {
          project: selected,
          pinnedRepository: pinnedRepository(s.remote, defaultBranch),
          snapshot: {
            kind: "git" as const,
            remoteId: s.remote.id,
            projectId: project.id,
            repoUrl: url,
            effectiveRepoUrl: effectiveGitRepoUrl(url),
            verifiedOwner: {
              provider: gitProvider,
              forgeOrigin: new URL(url).origin,
              repositoryId: "7",
            },
            defaultBranch,
            gitProvider,
            readOnly: false,
          },
        };
      };
      expect(() => {
        assertCodeTargetRepository(webTask, execution(repoUrl));
      }).not.toThrow();
      expect(() => {
        assertCodeTargetRepository(webTask, execution("https://github.com/o/another.git"));
      }).toThrow(CodeTargetRepositoryMismatchError);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it("refuses a push after the trigger-head attachment retires", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      await installTestCodeTarget(db, s.taskId);
      await db.transaction((tx) => retireProjectRemote(tx, s.remote, "retiring"));
      const owners = [{ origin: "manual" }, { origin: "auto" }, { origin: "ssh" }] as const;
      for (const owner of owners)
        expect(await startCoordinatorPush(db, { taskId: s.taskId, ...owner })).toEqual({
          started: false,
          reason: "code_target_repository_mismatch",
        });
      expect(await db.select().from(gitPushRequests)).toEqual([]);
      expect(await db.select().from(taskEffects)).toEqual([]);
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["adopt pending", "refused"] as const)(
    "blocks every new push while %s",
    async (blocked) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await setup(db);
        await installTestCodeTarget(
          db,
          s.taskId,
          blocked === "adopt pending" ? { adoptFromSha: HEAD } : { refusedAt: new Date() },
        );
        for (const origin of ["auto", "manual"] as const)
          expect(await startCoordinatorPush(db, { taskId: s.taskId, origin })).toEqual({
            started: false,
            reason: "code_target_push_blocked",
          });
        expect(await db.select().from(gitPushRequests)).toEqual([]);
        expect(gitPushCalls()).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(
    (["success", "refusal"] as const).flatMap((outcome) =>
      [false, true].map((repositoryMoved) => ({ outcome, repositoryMoved })),
    ),
  )(
    "settles old-epoch $outcome without changing the reopened lease (repository moved=$repositoryMoved)",
    async ({ outcome, repositoryMoved }) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await setup(db);
        await installTestCodeTarget(db, s.taskId, { epoch: 3 });
        const push = await startCoordinatorPush(db, { taskId: s.taskId, origin: "manual" });
        if (!push.started) throw new Error(push.reason);
        await driveGitPush(db, push.pushId, { credential: { kind: "token" } });
        expect((await onlyRow(db)).sendAttempts).toBe(1);
        const current = "c".repeat(40);
        await db
          .update(tasks)
          .set({
            codeTargetEpoch: 4,
            codeTargetRemoteHeadSha: current,
            codeTargetAdoptFromSha: HEAD,
          })
          .where(eq(tasks.id, s.taskId));
        if (repositoryMoved)
          await db.transaction((tx) => retireProjectRemote(tx, s.remote, "retiring"));
        expect(
          (
            await settleGitPush(db, {
              pushId: push.pushId,
              runtimeId: s.runtimeId,
              authenticatedReport: { branch: "b1" },
              outcome:
                outcome === "success"
                  ? { state: "succeeded", headSha: "b".repeat(40) }
                  : {
                      state: "failed",
                      error: "ExpectedRemoteRefMoved: external move",
                      errorClass: "remote_head_moved",
                    },
            })
          ).settled,
        ).toBe(true);
        const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
        expect(task).toMatchObject({
          codeTargetEpoch: 4,
          codeTargetRemoteHeadSha: current,
          codeTargetAdoptFromSha: HEAD,
          codeTargetPushRefusedAt: null,
        });
        await runDueEffects(db, ["git_push"]);
        expect(await taskEvents(db, s.taskId, "SystemPushFailed")).toHaveLength(1);
        expect(await branchPushed(db, s.taskId)).toHaveLength(0);
        expect(
          await db
            .select()
            .from(pendingAgentInputs)
            .where(
              eq(pendingAgentInputs.notificationId, `git-push-remote-head-moved:${push.pushId}`),
            ),
        ).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("freezes the lease across dispatch rather than adopting later task state", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      await installTestCodeTarget(db, s.taskId);
      const push = await startCoordinatorPush(db, { taskId: s.taskId, origin: "manual" });
      if (!push.started) throw new Error(push.reason);
      await db
        .update(tasks)
        .set({ codeTargetRemoteHeadSha: "c".repeat(40) })
        .where(eq(tasks.id, s.taskId));
      await driveGitPush(db, push.pushId, { credential: { kind: "token" } });
      expect((await onlyRow(db)).command).toMatchObject({
        type: "GitPush",
        expectedRemoteHeadSha: HEAD,
      });
      expect((await onlyRow(db)).expectedRemoteHeadSha).toBe(HEAD);
      await settleGitPush(db, {
        pushId: push.pushId,
        outcome: { state: "succeeded", headSha: "b".repeat(40) },
      });
      expect(
        (await db.select().from(tasks).where(eq(tasks.id, s.taskId)))[0]?.codeTargetRemoteHeadSha,
      ).toBe("c".repeat(40));
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("retains transient classification for an ordinary disconnected push transport", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      await installTestCodeTarget(db, s.taskId);
      vi.mocked(sendRuntimeCommand).mockRejectedValue(
        new CommandNotDispatchedError("Runtime disconnected"),
      );
      const push = await startCoordinatorPush(db, { taskId: s.taskId, origin: "manual" });
      if (!push.started) throw new Error(push.reason);
      await driveGitPush(db, push.pushId, { credential: { kind: "token" } });
      expect(await onlyRow(db)).toMatchObject({ state: "failed", errorClass: "transient" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not retry an auto push after a typed remote-head refusal", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      await installTestCodeTarget(db, s.taskId);
      await pushCoordinatorIfDirty(db, s.taskId);
      const row = await onlyRow(db);
      await settleGitPush(db, {
        pushId: row.id,
        outcome: {
          state: "failed",
          error: "ExpectedRemoteRefMoved: moved",
          errorClass: "remote_head_moved",
        },
      });
      await runDueEffects(db, ["git_push"]);
      await runDueEffects(db, ["git_push"]);
      expect(await db.select().from(gitPushRequests)).toHaveLength(1);
      expect((await onlyRow(db)).errorClass).toBe("remote_head_moved");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("trigger-head goal publication", () => {
  it("does not create a second goal push after a typed remote-head refusal", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      await updateTaskPolicy(db, s.taskId, { kind: "goal" });
      await installTestCodeTarget(db, s.taskId);
      const effectId = newWireCommandId();
      await db.insert(taskEffects).values({
        id: effectId,
        taskId: s.taskId,
        originCycle: 1,
        effectKind: "goal_reached_publish",
        target: s.taskId,
        payload: { goalTaskId: s.taskId },
      });
      const run = async () => {
        const [leased] = await db
          .update(taskEffects)
          .set({
            state: "leased",
            leaseToken: "test-goal-lease",
            leaseExpiresAt: new Date(Date.now() + 60_000),
          })
          .where(eq(taskEffects.id, effectId))
          .returning();
        if (!leased) throw new Error("Missing goal effect");
        return runGoalPush(db, leased, s.taskId);
      };
      await run();
      const push = await onlyRow(db);
      await settleGitPush(db, {
        pushId: push.id,
        outcome: {
          state: "failed",
          error: "ExpectedRemoteRefMoved: external move",
          errorClass: "remote_head_moved",
        },
      });
      expect((await run()).outcome).toBe("compensated");
      expect((await run()).outcome).toBe("compensated");
      expect(await db.select().from(gitPushRequests)).toHaveLength(1);
      expect(mockFindPullRequests).not.toHaveBeenCalled();
      expect(mockCreatePullRequest).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("trigger-head durable receipt publication", () => {
  it.each([false, true])(
    "publishes refusal only after the outer receipt commits: rollback=%s",
    async (rollback) => {
      const { db, pglite } = await createTestDatabase();
      const guards: (() => void)[] = [];
      try {
        const s = await setup(db);
        await installTestCodeTarget(db, s.taskId);
        await pushCoordinatorIfDirty(db, s.taskId);
        const push = await onlyRow(db);
        const frames: TaskEntityChangeFrame[] = [];
        let receiptBodyActive = false;
        const transaction = db.transaction.bind(db);
        const receiptGuard = vi
          .spyOn(db, "transaction")
          .mockImplementationOnce(async (body, config) =>
            transaction(async (tx) => {
              receiptBodyActive = true;
              try {
                const result = await body(tx);
                expect(() => {
                  socket.send("{}");
                }).toThrow("socket frame inside outer receipt");
                expect(frames).toEqual([]);
                return result;
              } finally {
                receiptBodyActive = false;
              }
            }, config),
          );
        guards.push(() => {
          receiptGuard.mockRestore();
        });
        const socket = {
          readyState: 1,
          send(data: string) {
            if (receiptBodyActive) throw new Error("socket frame inside outer receipt");
            const frame = taskEntityChangeFrameSchema.safeParse(JSON.parse(data));
            if (frame.success) frames.push(frame.data);
          },
        };
        registerUiTaskSubscriber(s.taskId, socket as never, "verbose", {
          membershipId: s.membershipId,
          accountId: s.accountId,
          userId: s.userId,
          projectId: s.projectId,
        });
        const originalSelect = db.select.bind(db);
        const guard = vi.spyOn(db, "select").mockImplementation((fields) => {
          assertRuntimeIoOutsideTransaction("root select during refusal");
          return originalSelect(fields);
        });
        guards.push(() => {
          guard.mockRestore();
        });
        if (rollback)
          setTestDb(
            rollbackBeforeCommit(db, async (tx) => {
              expect(frames).toEqual([]);
              const [refused] = await tx.select().from(tasks).where(eq(tasks.id, s.taskId));
              expect(refused?.codeTargetPushRefusedAt).not.toBeNull();
            }),
          );
        const process = handleRuntimeSignal(
          {
            type: "GitPushFinished",
            pushId: push.id,
            branch: push.branch,
            error: "ExpectedRemoteRefMoved: external move",
            errorClass: "remote_head_moved",
          },
          testSignalContext({ runtimeId: s.runtimeId, signalId: crypto.randomUUID() }),
        );
        if (rollback) {
          await expect(process).rejects.toThrow("producer rollback");
          expect(frames).toEqual([]);
          expect((await onlyRow(db)).state).toBe(push.state);
          expect(
            (await db.select().from(tasks).where(eq(tasks.id, s.taskId)))[0]
              ?.codeTargetPushRefusedAt,
          ).toBeNull();
        } else {
          await process;
          expect((await onlyRow(db)).state).toBe("failed");
          await expect.poll(() => frames.length).toBeGreaterThan(0);
          expect(await resolveTaskState(db, s.taskId)).toMatchObject({
            codeTargetRecoveryRef: { kind: "code_target_push_refused", taskId: s.taskId },
          });
        }
      } finally {
        for (const restore of guards) restore();
        setTestDb(db);
        await destroyTestDatabase(pglite);
      }
    },
  );
});
