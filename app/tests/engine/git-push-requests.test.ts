import { sshKeyBinding } from "@/lib/sealed-secret";
import { isDeepStrictEqual } from "node:util";
import { runtimeSignalReceiptIdentity } from "@/server/runtime/signal-receipt-identity";
import { canonicalVerifiedForgeOrigin } from "@/server/git/verified-repository-owner";
import { gitTokenBinding } from "@/lib/sealed-secret";
import { uiEventWireSchema } from "@/lib/ui-event-wire";
import { uiEventWireFromRow } from "@/server/ui/event-wire";
import { GitProviderError, GithubAppTokenRefusedError } from "@/server/git/errors";
import { RepoNotReadyError } from "@/server/engine/repo";
import { publicFailureReason } from "@/server/engine/chat-failure-copy";
import * as userCredentialFences from "@/server/git/user-credential-fence";
import { useFakeContentionClock, LOCK_TIMEOUT_POLICY_ATTEMPTS } from "../helpers/contention-clock";
import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import { defineDispatchOwnerPolicy, executeDispatchPolicy } from "@/server/runtime/dispatch-policy";
import { z } from "zod";
import { forgeCiHeadStates } from "@/server/db/schema";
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
import { updateTaskPolicy } from "../helpers/fixtures";
import { createFakeGithubApp } from "../helpers/fake-github-app";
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
import {
  seedPinnedGithubCredential,
  seedVerifiedGitCoordinator,
} from "../helpers/verified-git-execution";
import { resolveGitCredential, setGitCredentialResolverForTests } from "@/server/git/credentials";
import { handleRepoFetchDue, REPO_FETCH_DUE_DEADLINE_MS } from "@/server/engine/repo-fetch-due";
import { insertProjectRemote, retireProjectRemote } from "@/server/git/project-remotes";
import { createGitProviderForProject } from "@/server/git/provider";
import { buildSpawnGitConfig, projectGitRoute, projectRepoSelection } from "@/server/engine/repo";
import { sendTaskFetchRepo } from "@/server/engine/repo-fetch";
import { resolveRepoRuntimeTarget } from "@/server/engine/repo-runtime";
import { CONNECTION_CHANGED_MESSAGE } from "@/server/git/connection";
import {
  bumpFakeAccessRevision,
  coverRepository,
  installFakeCoverage,
  seedFakeIntegration,
  uninstallFakeCoverage,
} from "../helpers/fake-coverage";
import {
  seedProjectGitToken,
  sealTestSecret,
  seedTestUserCredentialFence,
  TEST_USER_CREDENTIAL_CLIENT_ID,
} from "../helpers/secrets";
import { effectRetryClock } from "../helpers/effect-retry-clock";
import { getDb } from "@/server/db/client";
import { flushBackgroundWork } from "@/server/engine/background";
/**
 * Runtime pushes as `git_push_requests` rows: start, settlement from the
 * runtime's `GitPushFinished` (or the deadline), and the owner effect's
 * follow-ups.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
  gitReviewRequests,
  projects,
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
  activeAgentsSignal,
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
  const mock = currentRuntimeConnectionMock(actual);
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

const mockCreatePullRequest = vi.fn(() =>
  Promise.resolve({
    id: "pr-1",
    number: 42,
    webUrl: "https://github.com/o/r/pull/42",
    sourceRepositoryId: "7",
    targetRepositoryId: "7",
    headSha: "x",
  }),
);
vi.mock("@/server/git/provider", () => ({
  prepareForgeRuntimeProvider: vi.fn(),
  createGitProviderForProject: vi.fn(() => ({
    createPullRequest: mockCreatePullRequest,
    getPullRequestStatus: vi.fn(({ number }: { number: number }) =>
      Promise.resolve({
        id: "pr-1",
        number,
        state: "open",
        webUrl: `https://github.com/o/r/pull/${String(number)}`,
        sourceRepositoryId: "7",
        targetRepositoryId: "7",
        headSha: "a".repeat(40),
        headBranch: "b1",
        targetBranch: "main",
        mergeable: true,
        mergeCommitSha: null,
        mergedAt: null,
      }),
    ),
    findPullRequests: vi.fn(() => Promise.resolve([])),
    checkUserPushAccess: vi.fn(() => Promise.resolve({ allowed: true })),
    admitRuntime: vi.fn(() => Promise.resolve()),
    requestReviewers: vi.fn(() => Promise.resolve()),
  })),
}));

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
  insertGitPushRequest,
  startCoordinatorPush,
  sweepGitPushDeadlines,
  claimGitPushDeadlines,
  runClaimedGitPushDeadline,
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
    (_runtimeId, capability) => capability === "mcp-stdio-v1",
  );
  process.env.VITEST = "true";
  process.env.UNC_PUBLIC_URL = "http://localhost:3000";
  vi.mocked(sendRuntimeCommand).mockReset();
  vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
  mockCreatePullRequest.mockClear();
  vi.mocked(createGitProviderForProject)
    .mockReset()
    .mockImplementation(() =>
      Promise.resolve({
        createPullRequest: mockCreatePullRequest,
        getPullRequestStatus: vi.fn(({ number }: { number: number }) =>
          Promise.resolve({
            id: "pr-1",
            number,
            state: "open",
            webUrl: `https://github.com/o/r/pull/${String(number)}`,
            sourceRepositoryId: "7",
            targetRepositoryId: "7",
            headSha: "a".repeat(40),
            headBranch: "b1",
            targetBranch: "main",
            mergeable: true,
            mergeCommitSha: null,
            mergedAt: null,
          }),
        ),
        findPullRequests: vi.fn(() => Promise.resolve([])),
        checkUserPushAccess: vi.fn(() => Promise.resolve({ allowed: true })),
        admitRuntime: vi.fn(() => Promise.resolve()),
        requestReviewers: vi.fn(() => Promise.resolve()),
      } as never),
    );
  // A real runtime reports later, over the signal stream.
  setMockGitPushOutcome(() => "no-report");
});

afterEach(() => {
  vi.mocked(gitCredentials.verifyGitTransportOwner).mockRestore();
  setMockGitPushOutcome(null);
  setGitCredentialResolverForTests(null);
});

async function setup(db: AppDb) {
  const s = await scaffoldTask(db, { coordinatorState: "idle", withWorker: false });
  await db.update(projects).set({ forgeRepoId: "7" }).where(eq(projects.id, s.projectId));
  const [project] = await db
    .select(projectRepoSelection())
    .from(projects)
    .where(eq(projects.id, s.projectId));
  if (!project) throw new Error("no project");
  const { runtimeId } = await createTestRuntime(db, {
    accountId: project.accountId,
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
      ...(project.repoUrl && project.defaultBranch && project.gitProvider
        ? {
            executionRepo: {
              kind: "git",
              projectId: project.id,
              repoUrl: project.repoUrl,
              defaultBranch: project.defaultBranch,
              gitProvider: project.gitProvider,
              readOnly: false,
              effectiveRepoUrl: project.repoUrl,
              verifiedOwner: {
                provider: project.gitProvider,
                forgeOrigin: new URL(project.repoUrl).origin,
                repositoryId: "7",
              },
            },
          }
        : {}),
    })
    .where(eq(agents.taskId, s.taskId));
  await db.update(tasks).set({ dirty: true }).where(eq(tasks.id, s.taskId));
  return { ...s, runtimeId };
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

describe("git push requests", () => {
  it.each([false, true])(
    "separates the linked GitLab writer through renewal and refuses a revoked probe (v35=%s)",
    async (legacy) => {
      const { db, pglite } = await createTestDatabase();
      const verify = vi.mocked(gitCredentials.verifyGitTransportOwner);
      try {
        const fixture = await setup(db);
        const repoUrl = "https://gitlab.example/o/r";
        const verifiedOwner = {
          provider: "gitlab",
          forgeOrigin: new URL(repoUrl).origin,
          repositoryId: "7",
        } as const;
        await db
          .update(projects)
          .set({ repoUrl, gitProvider: "gitlab" })
          .where(eq(projects.id, fixture.projectId));
        await db.delete(secrets).where(eq(secrets.scopeId, fixture.projectId));
        await seedProjectGitToken(db, {
          projectId: fixture.projectId,
          accountId: fixture.accountId,
        });
        const readCredential = await resolveGitCredential(db, {
          projectId: fixture.projectId,
          op: "provider_read",
          actor: null,
        });
        const userFence = await seedTestUserCredentialFence(db, fixture.userId);
        const writeCredential = {
          ...(await sealTestSecret(
            db,
            fixture.accountId,
            "linked-gitlab",
            gitTokenBinding(repoUrl),
          )),
          authScheme: "gitlab_oauth" as const,
          principal: "user:link" as const,
          expiresAt: new Date(Date.now() + 60_000),
          authority: null,
          coverageFence: null,
          userFence,
        };
        setGitCredentialResolverForTests((_db, input) =>
          Promise.resolve(input.op === "push" ? writeCredential : readCredential),
        );
        verify.mockResolvedValue(verifiedOwner);
        const started = await startCoordinatorPush(db, {
          taskId: fixture.taskId,
          origin: "manual",
          actorUserId: fixture.userId,
        });
        if (!started.started) throw new Error(started.reason);
        if (legacy) {
          const row = await onlyRow(db);
          const command = {
            type: "GitPush",
            pushId: row.id,
            agentId: String(row.coordinatorAgentId),
            repoUrl,
            branch: row.branch,
            prePushHookTimeoutSecs: row.timeoutSeconds,
            gitToken: writeCredential.envelope,
            authScheme: writeCredential.authScheme,
            credentialExpiresAt: writeCredential.expiresAt.toISOString(),
          };
          await db
            .update(gitPushRequests)
            .set({
              command: sql`${JSON.stringify(command)}::jsonb`,
              credentialPrincipal: writeCredential.principal,
              credentialUserFence: userFence,
              credentialExpiresAt: writeCredential.expiresAt,
            })
            .where(eq(gitPushRequests.id, row.id));
        }
        await driveGitPush(db, started.pushId, { credential: { kind: "token" } });
        expect(verify).toHaveBeenCalledWith(
          db,
          expect.objectContaining({ credential: readCredential }),
        );
        const start = gitPushCalls()[0]?.[1];
        expect(start).toMatchObject({
          gitToken: writeCredential.envelope,
          verifiedOwner,
          probeCredential: {
            gitToken: readCredential.envelope,
            authScheme: "gitlab_private_token",
          },
        });
        expect(start).not.toHaveProperty("probeAuthority");
        expect(await onlyRow(db)).toMatchObject({
          credentialUserFence: userFence,
          command: { probeAuthority: readCredential.authority },
        });
        const input = {
          runtimeId: fixture.runtimeId,
          pushId: started.pushId,
          renewalId: crypto.randomUUID(),
        };
        expect(await db.transaction((tx) => prepareGitPushCredentialRenewal(tx, input))).toBe(true);
        await sendGitPushCredentialRenewal(db, input);
        expect((await onlyRow(db)).renewalCommand?.body).toMatchObject({
          gitToken: writeCredential.envelope,
          probeCredential: {
            gitToken: readCredential.envelope,
            authScheme: "gitlab_private_token",
          },
        });
        // Replaying the same sealed renewal cannot reacquire an authority the project removed.
        await db.delete(secrets).where(eq(secrets.scopeId, fixture.projectId));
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

  it("lifts only the proven-unsent v35 body, preserving the existing command and owner IDs", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await setup(db);
      const started = await startCoordinatorPush(db, { taskId: fixture.taskId, origin: "manual" });
      if (!started.started) throw new Error(started.reason);
      const row = await onlyRow(db);
      const credential = await resolveGitCredential(db, {
        projectId: row.projectId,
        op: "push",
        actor: null,
      });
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
        sendAttempts: 1,
        command: {
          ...legacy,
          verifiedOwner: {
            provider: "github",
            forgeOrigin: "https://github.com",
            repositoryId: "7",
          },
        },
      });
      expect(gitPushCalls()).toHaveLength(1);
      expect(gitPushCalls()[0]?.[4]).toBe(row.id);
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
      const credential = await resolveGitCredential(db, {
        projectId: row.projectId,
        op: "push",
        actor: null,
      });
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
        state: "awaiting_result",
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
      await db
        .update(projects)
        .set({ forgeRepoId: null })
        .where(eq(projects.id, fixture.projectId));
      await db.delete(secrets).where(eq(secrets.scopeId, fixture.projectId));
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
      await sweepGitPushDeadlines(db);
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
      expect((await ownerEffect(db, row.ownerEffectId)).state).toBe("succeeded");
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
        const [project] = await db
          .select(projectRepoSelection())
          .from(projects)
          .where(eq(projects.id, s.projectId));
        if (!project?.repoUrl || !project.gitProvider) throw new Error("missing repository");
        await db
          .update(tasks)
          .set({
            codeTarget: {
              kind: "trigger_pr_head",
              repository: {
                forgeRepoId: null,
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
        const current = kind === "moved lease" ? "c".repeat(40) : HEAD;
        if (kind === "moved lease")
          await db
            .update(tasks)
            .set({ codeTargetRemoteHeadSha: current })
            .where(eq(tasks.id, s.taskId));
        await settleGitPush(db, {
          pushId: push.pushId,
          runtimeId: s.runtimeId,
          outcome: {
            state: "succeeded",
            headSha:
              kind === "invalid SHA" ? "abc1234" : kind === "lease no-op" ? HEAD : "b".repeat(40),
          },
        });
        const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
        expect(task?.codeTargetRemoteHeadSha).toBe(current);
        expect((await onlyRow(db)).state).toBe(kind === "lease no-op" ? "succeeded" : "failed");
        if (kind === "lease no-op") {
          expect(task?.codeTargetPushRefusedAt).toBeNull();
        } else {
          expect(task?.codeTargetPushRefusedAt).not.toBeNull();
          expect((await onlyRow(db)).errorClass).toBe("remote_head_moved");
          expect(await taskEvents(db, s.taskId, "SystemPushFailed")).toHaveLength(1);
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
      const [project] = await db
        .select(projectRepoSelection())
        .from(projects)
        .where(eq(projects.id, s.projectId));
      if (!project?.repoUrl || !project.gitProvider) throw new Error("missing repository");
      await db
        .update(tasks)
        .set({
          codeTarget: {
            kind: "trigger_pr_head",
            repository: {
              forgeRepoId: null,
              repoUrl: project.repoUrl,
              provider: project.gitProvider,
            },
            branch: "b1",
            baseBranch: "main",
            initialHeadSha: HEAD,
          },
        })
        .where(eq(tasks.id, s.taskId));
      const input = {
        pushId: newWireCommandId(),
        origin: "manual" as const,
        taskId: s.taskId,
        project,
        coordinator: { id: s.coordinator.id, branchName: "b1" },
        runtimeId: s.runtimeId,
        ownerEffectId: null,
      };
      expect(await db.transaction((tx) => insertGitPushRequest(tx, input))).toBe(
        "code_target_push_blocked",
      );
      expect(
        await db.transaction((tx) =>
          insertGitPushRequest(tx, {
            ...input,
            project: { ...project, repoUrl: "https://github.com/o/another" },
          }),
        ),
      ).toBe("code_target_repository_mismatch");
      await db
        .update(tasks)
        .set({
          codeTarget: {
            kind: "trigger_pr_head",
            repository: {
              forgeRepoId: null,
              repoUrl: webRepoSpelling(project.repoUrl),
              provider: project.gitProvider,
            },
            branch: "b1",
            baseBranch: "main",
            initialHeadSha: HEAD,
          },
        })
        .where(eq(tasks.id, s.taskId));
      expect(await db.transaction((tx) => insertGitPushRequest(tx, input))).toBe(
        "code_target_push_blocked",
      );
      expect(
        await db.transaction((tx) =>
          insertGitPushRequest(tx, {
            ...input,
            project: { ...project, repoUrl: "https://github.com/o/another.git" },
          }),
        ),
      ).toBe("code_target_repository_mismatch");
      expect(await db.select().from(gitPushRequests)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("settles a target remote refusal once with recovery attention and a guarded durable coordinator notice", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      const [project] = await db
        .select(projectRepoSelection())
        .from(projects)
        .where(eq(projects.id, s.projectId));
      if (!project?.repoUrl || !project.gitProvider) throw new Error("missing repository");
      await db
        .update(tasks)
        .set({
          codeTarget: {
            kind: "trigger_pr_head",
            repository: {
              forgeRepoId: null,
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

  it.each([true, false])(
    "calls the PR hook with created=%s after provider create or adoption",
    async (created) => {
      const { db, pglite } = await createTestDatabase();
      const hook = vi.spyOn(prHooks, "onPullRequestReady");
      try {
        const s = await setup(db);
        const pr = {
          id: "provider-ready",
          number: 42,
          webUrl: "https://github.com/o/r/pull/42",
          sourceRepositoryId: "7",
          targetRepositoryId: "7",
          headSha: HEAD,
        };
        const provider = {
          createPullRequest: vi.fn(() => Promise.resolve(pr)),
          findPullRequests: vi.fn(() =>
            Promise.resolve(
              created
                ? []
                : [
                    {
                      ...pr,
                      state: "open" as const,
                      headBranch: "b1",
                      targetBranch: "main",
                      mergeable: true,
                      mergeCommitSha: null,
                      mergedAt: null,
                    },
                  ],
            ),
          ),
        };
        vi.mocked(createGitProviderForProject).mockReturnValueOnce(provider as never);
        await pushCoordinatorIfDirty(db, s.taskId);
        const row = await onlyRow(db);
        await signal(s.runtimeId, {
          type: "GitPushFinished",
          pushId: row.id,
          branch: "b1",
          headSha: HEAD,
        });
        expect(hook).toHaveBeenCalledOnce();
        expect(hook.mock.calls[0]?.[1]).toMatchObject({
          projectId: s.projectId,
          taskId: s.taskId,
          actor: { userId: s.userId },
          pullRequest: pr,
          created,
        });
        expect(provider.createPullRequest).toHaveBeenCalledTimes(created ? 1 : 0);
      } finally {
        hook.mockRestore();
        await destroyTestDatabase(pglite);
      }
    },
  );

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
      await commitResultSubmission(db, {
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
      const [project] = await db
        .select(projectRepoSelection())
        .from(projects)
        .where(eq(projects.id, s.projectId));
      if (!project) throw new Error("project missing");
      await expect(
        recordBranchPushArtifact(db, {
          taskId: s.taskId,
          project,
          repository: { provider: "github", repoUrl: "https://github.com/o/r", forgeRepoId: "7" },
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

  it("fails a push past its deadline", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      await pushCoordinatorIfDirty(db, s.taskId);
      const row = await onlyRow(db);
      expect(row.deadlineAt.getTime() - row.createdAt.getTime()).toBeGreaterThanOrEqual(
        (600 + 600) * 1000 - 1000,
      );
      expect(await sweepGitPushDeadlines(db)).toEqual([]);
      await db
        .update(gitPushRequests)
        .set({ deadlineAt: new Date(Date.now() - 1_000) })
        .where(eq(gitPushRequests.id, row.id));
      const woken = await sweepGitPushDeadlines(db);
      expect(woken).toEqual([row.ownerEffectId]);
      expect(await onlyRow(db)).toMatchObject({
        state: "failed",
        error: GIT_PUSH_DEADLINE_REASON,
        failureCause: "runtime_no_report",
      });
      await runDueEffects(db, ["git_push"]);
      expect(await taskEvents(db, s.taskId, "SystemPushFailed")).toMatchObject([
        { payload: { reason: publicFailureReason("runtime_no_report") } },
      ]);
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

  it("replays the same stored command after token rotation and settles from the report", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      const bodies = new Map<string, RuntimeCommandBody>();
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        const ack = await acceptRuntimeCommand(...args);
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
      expect(row).toMatchObject({ state: "dispatching", sendAttempts: 1 });
      const [deferred] = await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.effectKind, "git_push"));
      expect(deferred).toMatchObject({ state: "pending", attempts: 1, retryAttempts: 1 });
      const resolver = vi.fn(() =>
        Promise.reject(new Error("Replay must not resolve credentials")),
      );
      setGitCredentialResolverForTests(resolver);
      await seedProjectGitToken(db, {
        accountId: s.accountId,
        projectId: s.projectId,
        plaintext: "rotated",
      });

      await runDueEffects(db, ["git_push"]);
      expect(await onlyRow(db)).toMatchObject({ state: "running", sendAttempts: 2 });
      await runDueEffects(db, ["git_push"]);
      expect(gitPushCalls()).toHaveLength(2);
      expect(resolver).not.toHaveBeenCalled();
      expect(gitPushCalls().map((call) => call[4])).toEqual([row.id, row.id]);
      expect(gitPushCalls().map((call) => call[1])).toEqual([row.command, row.command]);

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
      setGitCredentialResolverForTests(resolver);
      vi.mocked(sendRuntimeCommand).mockClear();
      await driveGitPush(db, row.id, { credential: { kind: "token" } });
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
      expect(resolver).not.toHaveBeenCalled();
      expect(await onlyRow(db)).toMatchObject({
        id: row.id,
        state: "awaiting_result",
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
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("ignores a completion after the repository is repointed", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      await pushCoordinatorIfDirty(db, s.taskId);
      const row = await onlyRow(db);
      await db.update(tasks).set({ dirty: true }).where(eq(tasks.id, s.taskId));
      await db
        .update(projects)
        .set({ repoUrl: "https://github.com/o/other" })
        .where(eq(projects.id, s.projectId));
      await signal(s.runtimeId, {
        type: "GitPushFinished",
        pushId: row.id,
        branch: "b1",
        headSha: HEAD,
      });
      expect(await branchPushed(db, s.taskId)).toHaveLength(0);
      expect(mockCreatePullRequest).not.toHaveBeenCalled();
      const failed = await taskEvents(db, s.taskId, "SystemPushFailed");
      expect(failed).toEqual([]);
      expect(await dirty(db, s.taskId)).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("records nothing when the repository is repointed after the first owner check", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      await pushCoordinator(db, s.taskId);
      const row = await onlyRow(db);
      // The artifact transaction takes the project artifact serial before its
      // owner recheck; a repoint that commits there lands between the two checks.
      await db.execute(sql`
        create function repoint_on_artifact_serial() returns trigger language plpgsql as $$
        begin
          update projects set repo_url = 'https://github.com/o/other' where id = new.project_id;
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

  it("records no PR when the repository is repointed during the provider call", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      await pushCoordinator(db, s.taskId);
      const row = await onlyRow(db);
      mockCreatePullRequest.mockImplementationOnce(async () => {
        await db
          .update(projects)
          .set({ repoUrl: "https://github.com/o/other" })
          .where(eq(projects.id, s.projectId));
        return {
          id: "pr-1",
          number: 42,
          webUrl: "https://github.com/o/r/pull/42",
          headSha: "x",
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
      const failed = await taskEvents(db, s.taskId, "SystemPushFailed");
      expect(failed.map((event) => event.payload)).toMatchObject([
        { reason: GIT_PUSH_IGNORED_REASON },
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("records no PR when the repository is repointed inside the PR artifact transaction", async () => {
    const { db, pglite } = await createTestDatabase();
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
            update projects set repo_url = 'https://github.com/o/other' where id = new.project_id;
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
      const failed = await taskEvents(db, s.taskId, "SystemPushFailed");
      expect(failed.map((event) => event.payload)).toMatchObject([
        { reason: GIT_PUSH_IGNORED_REASON },
      ]);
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

  it("sends nothing for a repository repointed before dispatch", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      const started = await startCoordinatorPush(db, { taskId: s.taskId, origin: "manual" });
      expect(started.started).toBe(true);
      await db
        .update(projects)
        .set({
          repoUrl: "https://gitlab.com/o/r",
          gitProvider: "gitlab",
        })
        .where(eq(projects.id, s.projectId));
      await seedProjectGitToken(db, {
        accountId: s.accountId,
        projectId: s.projectId,
        plaintext: "gitlab-token",
      });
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

  it("reports a goal push that fails after its start ACK before starting the next", async () => {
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
      expect(rows.map((row) => row.state).sort()).toEqual(["failed", "running"]);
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
          lastError: "runtime redaction registry is full",
        });
        expect(mockCreatePullRequest).not.toHaveBeenCalled();
        expect(await taskEvents(db, s.taskId, "SystemPushFailed")).toHaveLength(1);
      } finally {
        vi.mocked(isRuntimeConnected).mockReturnValue(true);
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["hook", "auth_rejected", "deadline"] as const)(
    "retries a goal %s failure with a new push until it lands",
    async (failure) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await setup(db);
        await updateTaskPolicy(db, s.taskId, { kind: "goal", baseBranch: "goals-1" });
        const credentials =
          failure === "auth_rejected" ? await expiringCredentials(db, s.projectId) : null;
        let pushes = 0;
        setMockGitPushOutcome(() => {
          pushes += 1;
          if (pushes === 1 && failure === "deadline") return "no-report";
          return pushes === 1
            ? {
                error: "push refused",
                errorClass: failure === "auth_rejected" ? "auth_rejected" : undefined,
              }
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
          await sweepGitPushDeadlines(db);
        }
        await runDueEffects(db, ["goal_reached_publish"]);
        const rows = await db
          .select()
          .from(gitPushRequests)
          .where(eq(gitPushRequests.taskId, s.taskId));
        expect(rows.map((row) => [row.origin, row.state]).sort()).toEqual([
          ["goal", "failed"],
          ["goal", "succeeded"],
        ]);
        expect(new Set(rows.map((row) => row.id)).size).toBe(2);
        if (credentials) {
          expect(rows.find((row) => row.state === "failed")?.errorClass).toBe("credential_expired");
          expect(rows.find((row) => row.state === "succeeded")?.command).toMatchObject({
            gitToken: credentials.next.envelope,
          });
          expect(credentials.resolver).toHaveBeenCalledTimes(2);
        }
        const [goalEffect] = await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.effectKind, "goal_reached_publish"));
        expect(goalEffect?.state).toBe("succeeded");
        expect(mockCreatePullRequest).toHaveBeenCalledWith(
          expect.objectContaining({ headBranch: "b1", baseBranch: "goals-1" }),
          expect.anything(),
        );
        expect(await taskEvents(db, s.taskId, "SystemPushFailed")).toHaveLength(1);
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
        const request = { projectId: s.projectId, op: "push", actor: null } as const;
        const valid = await resolveGitCredential(db, request);
        setGitCredentialResolverForTests(() => {
          if (cause === "access_missing") return Promise.reject(new RepoNotReadyError("p", []));
          if (cause === "permission_denied")
            return Promise.reject(new GithubAppTokenRefusedError());
          return Promise.resolve({
            ...valid,
            envelope: { ...valid.envelope, kid: "wrong-account-key" },
          });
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
        expect(await sweepGitPushDeadlines(db, { now: deadline })).toEqual([]);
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
      setGitCredentialResolverForTests((_db, request) =>
        request.op === "push"
          ? Promise.reject(new GithubAppTokenRefusedError())
          : Promise.resolve(null),
      );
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
          setGitCredentialResolverForTests(() => Promise.reject(new Error("issuer unavailable")));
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
          expect(await drive()).toMatchObject({ state: "dispatching", sendAttempts: 1 });
        }
        const cause =
          scenario === "issuer"
            ? "credential_preparation_failed"
            : scenario === "ack_lost"
              ? "runtime_no_report"
              : "push_not_started";
        await db.update(gitPushRequests).set({ deadlineAt: new Date(Date.now() - 1000) });
        await sweepGitPushDeadlines(db);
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
        expect(await taskEvents(db, s.taskId, "SystemPushFailed")).toMatchObject([
          { payload: { reason: publicFailureReason(cause) } },
        ]);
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

async function expiringCredentials(db: AppDb, projectId: string) {
  const original = await resolveGitCredential(db, { projectId, op: "push", actor: null });
  const [project] = await db.select().from(projects).where(eq(projects.id, projectId));
  if (!project) throw new Error("Credential project missing");
  const replacement = await sealTestSecret(
    db,
    project.accountId,
    "renewed-git-token",
    original.envelope.bind,
  );
  const first = { ...original, expiresAt: new Date(Date.now() + 60_000) };
  const next = {
    ...first,
    envelope: replacement.envelope,
    expiresAt: new Date(Date.now() + 120_000),
  };
  const resolver = vi
    .fn<NonNullable<Parameters<typeof setGitCredentialResolverForTests>[0]>>(() =>
      Promise.resolve(next),
    )
    .mockResolvedValueOnce(first);
  setGitCredentialResolverForTests(resolver);
  return { first, next, resolver };
}

describe("short-lived push credentials", () => {
  it.each([false, true])(
    "classifies auth rejection with expiring=%s and retries only an expiring auto push",
    async (expiring) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await setup(db);
        const credentials = expiring ? await expiringCredentials(db, s.projectId) : null;
        await pushCoordinatorIfDirty(db, s.taskId);
        const first = await onlyRow(db);
        await signal(s.runtimeId, {
          type: "GitPushFinished",
          pushId: first.id,
          branch: "b1",
          error: "forge rejected token",
          errorClass: "auth_rejected",
        });
        expect((await pushRows(db, s.taskId))[0]).toMatchObject({
          state: "failed",
          errorClass: expiring ? "credential_expired" : "credential_rejected",
        });
        await runDueEffects(db, ["git_push"]);
        await runDueEffects(db, ["git_push"]);
        const rows = await pushRows(db, s.taskId);
        expect(rows).toHaveLength(expiring ? 2 : 1);
        if (credentials) {
          const retry = rows[1];
          if (!retry) throw new Error("Missing credential retry row");
          expect(retry.id).not.toBe(first.id);
          expect(retry.command).toMatchObject({ gitToken: credentials.next.envelope });
          expect(credentials.resolver).toHaveBeenCalledTimes(2);
          // A fresh authenticated remote-head match arrives as normal success.
          await signal(s.runtimeId, {
            type: "GitPushFinished",
            pushId: retry.id,
            branch: "b1",
            headSha: HEAD,
          });
          expect(await branchPushed(db, s.taskId)).toHaveLength(1);
          expect((await ownerEffect(db, first.ownerEffectId)).state).toBe("succeeded");
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("keeps a classified redaction-cap rejection permanent with the fixed message", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      await expiringCredentials(db, s.projectId);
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
      vi.mocked(createGitProviderForProject).mockClear();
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
      expect(vi.mocked(createGitProviderForProject)).toHaveBeenCalledWith(
        db,
        expect.objectContaining({ actor: { userId: alice } }),
      );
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
        const { first, next, resolver } = await expiringCredentials(db, s.projectId);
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
          repoUrl: row.repoUrl,
          verifiedOwner: row.command?.verifiedOwner,
          gitToken: next.envelope,
          authScheme: next.authScheme,
          credentialExpiresAt: next.expiresAt.toISOString(),
        });
        expect(row.command).toMatchObject({ gitToken: first.envelope });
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
        expect(resolver).toHaveBeenCalledTimes(2);
        expect(resolver.mock.calls).toEqual([
          [db, expect.objectContaining({ op: "push", actor: { userId: s.userId } })],
          [expect.anything(), expect.objectContaining({ op: "push", actor: { userId: s.userId } })],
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
          await db
            .update(projects)
            .set({ repoUrl: "https://github.com/other/repo" })
            .where(eq(projects.id, s.projectId));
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
        ).resolves.toBe(false);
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
      const { next, resolver } = await expiringCredentials(db, s.projectId);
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
      expect(stored?.body).toMatchObject({ gitToken: next.envelope });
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
      expect(resolver).toHaveBeenCalledTimes(2);
      await settleGitPush(db, { pushId: row.id, outcome: { state: "succeeded", headSha: HEAD } });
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

async function fetchFixture(db: AppDb, existing?: Awaited<ReturnType<typeof setup>>) {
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
  const [project] = await db
    .select(projectRepoSelection())
    .from(projects)
    .where(eq(projects.id, s.projectId));
  if (!project?.repoUrl || !project.gitProvider || !project.defaultBranch)
    throw new Error("Fetch project missing repository");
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
    hint,
    executionRepo,
    source: sessionAuthority(s.runtimeId, `test:${s.runtimeId}`, 1),
  };
}

describe("supervisor fetch hints", () => {
  it.each(["default", "missing"] as const)(
    "does not substitute the %s scalar repository for a verified non-default execution",
    async (scalar) => {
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
          await insertProjectRemote(tx, {
            ...shared,
            repoUrl: s.executionRepo.repoUrl,
            forgeRepoId: s.executionRepo.verifiedOwner.repositoryId,
          });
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
        if (scalar === "missing")
          await db.update(projects).set({ repoUrl: null }).where(eq(projects.id, s.projectId));
        const resolver = vi.fn(() => Promise.reject(new Error("No fetch authority")));
        setGitCredentialResolverForTests(resolver);
        await handleRepoFetchDue(db, s.source, s.hint);
        expect(resolver).not.toHaveBeenCalled();
        expect(sendRuntimeCommand).not.toHaveBeenCalled();
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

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
        await db
          .update(projects)
          .set({ repoUrl: "https://github.com/other/repo" })
          .where(eq(projects.id, s.projectId));
      const resolver = vi.fn(() =>
        Promise.reject(new Error("Ineligible execution resolved credentials")),
      );
      setGitCredentialResolverForTests(resolver);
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
        const { first, next, resolver } = await expiringCredentials(db, s.projectId);
        const before = await db.select().from(taskEffects);
        const now = Date.now();
        clock.mockReturnValue(now);
        await handleRepoFetchDue(db, s.source, s.hint);
        clock.mockReturnValue(now + 54_999);
        await handleRepoFetchDue(db, s.source, s.hint);
        expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
        clock.mockReturnValue(now + 55_000);
        await handleRepoFetchDue(db, s.source, s.hint);
        expect(vi.mocked(sendRuntimeCommand).mock.calls.map(([, body]) => body)).toMatchObject([
          {
            type: "FetchRepo",
            agentId: s.hint.agentId,
            repoUrl: s.executionRepo.effectiveRepoUrl,
            verifiedOwner: s.executionRepo.verifiedOwner,
            gitToken: first.envelope,
            authScheme: first.authScheme,
          },
          {
            type: "FetchRepo",
            agentId: s.hint.agentId,
            repoUrl: s.executionRepo.effectiveRepoUrl,
            verifiedOwner: s.executionRepo.verifiedOwner,
            gitToken: next.envelope,
            authScheme: next.authScheme,
          },
        ]);
        const bodies = vi.mocked(sendRuntimeCommand).mock.calls.map(([, body]) => body);
        expect(bodies.map((body) => (body as { deadlineMs?: number }).deadlineMs)).toEqual([
          now + REPO_FETCH_DUE_DEADLINE_MS,
          now + 55_000 + REPO_FETCH_DUE_DEADLINE_MS,
        ]);
        for (const body of bodies) expect(body).not.toHaveProperty("branch");
        expect(resolver.mock.calls).toEqual([
          [db, { projectId: s.projectId, op: "fetch", actor: null }],
          [db, { projectId: s.projectId, op: "fetch", actor: null }],
        ]);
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
      const { next, resolver } = await expiringCredentials(db, s.projectId);
      vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
        await acceptRuntimeCommand(...args);
        throw new CommandAckRejectedError("test", "fetch failed");
      });
      await expect(handleRepoFetchDue(db, s.source, s.hint)).rejects.toThrow("fetch failed");
      await handleRepoFetchDue(db, s.source, s.hint);
      expect(sendRuntimeCommand).toHaveBeenCalledTimes(2);
      expect(resolver).toHaveBeenCalledTimes(2);
      expect(vi.mocked(sendRuntimeCommand).mock.lastCall?.[1]).toMatchObject({
        gitToken: next.envelope,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects a replaced legacy PAT at send and immediately retries with its successor", async () => {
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
      await expect(handleRepoFetchDue(db, s.source, s.hint)).rejects.toThrow("credential changed");
      expect(acceptedCommands("FetchRepo")).toHaveLength(0);
      await handleRepoFetchDue(db, s.source, s.hint);
      expect(acceptedCommands("FetchRepo")[0]?.[1]).toMatchObject({
        gitToken: replacement?.envelope,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    "pin",
    "retirement",
    "grant",
    "closed",
    "paused",
    "invalidation",
    "replacement",
    "read-only",
    "validator",
  ] as const)("rechecks pinned %s after preparation before actual dispatch", async (change) => {
    vi.stubEnv("UNC_TASK_REPOSITORY_EXECUTION", "1");
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await fetchFixture(db);
      const remote = await db.transaction((tx) =>
        insertProjectRemote(tx, {
          accountId: s.accountId,
          projectId: s.projectId,
          gitProvider: s.executionRepo.gitProvider,
          repoUrl: s.executionRepo.repoUrl,
          origin: s.executionRepo.verifiedOwner.forgeOrigin,
          defaultBranch: "main",
          state: "attached",
          forgeRepoId: s.executionRepo.verifiedOwner.repositoryId,
        }),
      );
      await db
        .update(tasks)
        .set({ remoteId: remote.id, baseBranch: "main" })
        .where(eq(tasks.id, s.taskId));
      const grant = await seedPinnedGithubCredential(db, s.accountId, [remote]);
      const scalar = vi.fn(() => Promise.reject(new Error("unexpected scalar resolution")));
      setGitCredentialResolverForTests(scalar);
      const sent = vi.fn();
      let reachedFence = false;
      vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
        if (change === "pin")
          await db.update(tasks).set({ baseBranch: "other" }).where(eq(tasks.id, s.taskId));
        if (change === "retirement")
          await db.transaction((tx) => retireProjectRemote(tx, remote, "retiring"));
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
        if (change === "invalidation")
          await db
            .update(agents)
            .set({ errorType: "execution_repo_invalidated" })
            .where(eq(agents.id, s.coordinator.id));
        if (change === "replacement")
          await db
            .update(agents)
            .set({ turnIncarnationId: crypto.randomUUID() })
            .where(eq(agents.id, s.coordinator.id));
        if (change === "read-only")
          await db
            .update(agents)
            .set({ executionRepo: { ...s.executionRepo, readOnly: true } })
            .where(eq(agents.id, s.coordinator.id));
        if (change === "validator")
          await db
            .update(roles)
            .set({ isValidator: true })
            .where(eq(roles.id, s.coordinatorRoleId));
        reachedFence = true;
        await runSendBoundary(args, sent);
        throw new Error("unexpected send");
      });
      await expect(handleRepoFetchDue(db, s.source, s.hint)).rejects.toThrow();
      expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
      expect(reachedFence).toBe(true);
      expect(sent).not.toHaveBeenCalled();
      expect(scalar).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      await destroyTestDatabase(pglite);
    }
  });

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
        if (failure === "credential")
          setGitCredentialResolverForTests(() =>
            Promise.reject(new Error("project credential rejected")),
          );
        if (failure === "execution") first.hint.executionGeneration += 1;
        if (failure === "credential")
          await expect(handleRepoFetchDue(db, first.source, first.hint)).rejects.toThrow(
            "project credential rejected",
          );
        else await handleRepoFetchDue(db, first.source, first.hint);
        setGitCredentialResolverForTests(null);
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

/** Drop the scaffold's PAT and cover its repository with the fake App instead. */
async function coverWithFake(db: AppDb, s: { accountId: string; projectId: string }) {
  await db.delete(secrets).where(eq(secrets.scopeId, s.projectId));
  const fake = await installFakeCoverage(db);
  const integrationId = await seedFakeIntegration(db, { accountId: s.accountId });
  const [project] = await db.select().from(projects).where(eq(projects.id, s.projectId));
  if (!project?.repoUrl) throw new Error("project missing repository");
  await coverRepository(db, { integrationId, accountId: s.accountId, repoUrl: project.repoUrl });
  return { fake, integrationId };
}

describe("coverage-backed pushes and fetches", () => {
  afterEach(() => {
    uninstallFakeCoverage();
  });

  it("spawns and pushes a no-PAT project with the source credential", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      const { fake, integrationId } = await coverWithFake(db, s);
      const [project] = await db
        .select(projectRepoSelection())
        .from(projects)
        .where(eq(projects.id, s.projectId));
      if (!project) throw new Error("project missing");
      expect(project).toMatchObject({ hasGitToken: false, connectionReady: true });
      const spawn = await buildSpawnGitConfig(db, project, {
        worktree: () => ({ type: "Detached", parentBranch: "main" }),
        user: undefined,
        wireName: "coordinator",
      });
      expect(spawn).toMatchObject({
        authScheme: "github_token",
        coverageFence: { integrationId, lifecycleRevision: 0, accessRevision: 0 },
      });

      await pushCoordinatorIfDirty(db, s.taskId);
      const row = await onlyRow(db);
      expect(row).toMatchObject({
        credentialPrincipal: "github_app",
        credentialFence: { integrationId, lifecycleRevision: 0, accessRevision: 0 },
      });
      expect(gitPushCalls()).toHaveLength(1);
      expect(gitPushCalls()[0]?.[1]).toMatchObject({ gitToken: row.command?.gitToken });
      expect(fake.issued.map((issue) => issue.op)).toEqual(["fetch", "push"]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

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
        expect(row.credentialFence).toEqual({
          integrationId,
          lifecycleRevision: 0,
          accessRevision: 0,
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
        if (shape === "fenced") {
          expect(acceptedCommands("GitPush")).toHaveLength(0);
          expect((await onlyRow(db)).state).not.toBe("running");
        } else {
          expect(acceptedCommands("GitPush")).toHaveLength(1);
          expect(acceptedCommands("GitPush")[0]?.[1]).toEqual(row.command);
        }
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
      await expect(sendGitPushCredentialRenewal(db, input)).rejects.toThrow(
        CONNECTION_CHANGED_MESSAGE,
      );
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
      const credential = await resolveGitCredential(db, {
        projectId: f.projectId,
        op: "fetch",
        actor: null,
      });
      const [task] = await db.select().from(tasks).where(eq(tasks.id, f.taskId));
      const [agent] = await db.select().from(agents).where(eq(agents.id, f.coordinator.id));
      if (!task || !agent) throw new Error("fixture rows missing");
      const resolution = await resolveRepoRuntimeTarget(db, task, agent);
      if (resolution.outcome !== "available") throw new Error(resolution.reason);
      await bumpFakeAccessRevision(db, integrationId);
      await expect(
        sendTaskFetchRepo(db, resolution.target, {
          agentId: f.hint.agentId,
          repository: {
            repoUrl: f.executionRepo.effectiveRepoUrl,
            verifiedOwner: f.executionRepo.verifiedOwner,
          },
          credential,
        }),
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
        permissions: {},
        repositorySelection: "selected" as const,
        repositoryIds: [17],
      }),
    );
    const mint = vi
      .spyOn(getForgeTokenMinter(), "mintInstallationToken")
      .mockImplementation((id, options) => cache.mint(id, options ?? {}, issue, () => now));
    try {
      const s = await setup(db);
      const [project] = await db.select().from(projects).where(eq(projects.id, s.projectId));
      if (!project) throw new Error("Project missing");
      await db
        .update(projects)
        .set({ repoUrl: "https://github.com/cache/repo", gitProvider: "github", forgeRepoId: "17" })
        .where(eq(projects.id, s.projectId));
      await db.insert(accountIntegrations).values({
        id: "push-app",
        accountId: project.accountId,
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
        },
      });
      await resolveGitCredential(db, { projectId: s.projectId, op: "push", actor: null });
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
      expect(mint.mock.calls.every(([, options]) => !options?.fresh)).toBe(true);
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

describe("task FetchRepo credential reissue", () => {
  it.each([
    { first: "fetch", afterReissue: "success", fetches: 2 },
    { first: "probe", afterReissue: "success", fetches: 1 },
    { first: "probe", afterReissue: "fetch", fetches: 1 },
    { first: "fetch", afterReissue: "probe", fetches: 1 },
    { first: "probe", afterReissue: "owner_changed", fetches: 0 },
  ] as const)(
    "reissues once after $first rejects an expired App token (then $afterReissue)",
    async ({ first, afterReissue, fetches }) => {
      const { db, pglite } = await createTestDatabase();
      let now = Date.now() - 3_600_000;
      const fake = createFakeGithubApp({ now: () => now });
      fake.install(4242, { repos: [{ id: 17, fullName: "expiry/repo" }] });
      const mint = vi
        .spyOn(getForgeTokenMinter(), "mintInstallationToken")
        .mockImplementation((id, options) => fake.minter.mintInstallationToken(id, options));
      try {
        const s = await setup(db);
        const repository = {
          repoUrl: "https://github.com/expiry/repo",
          verifiedOwner: {
            provider: "github",
            forgeOrigin: "https://github.com",
            repositoryId: "17",
          },
        } as const;
        await seedVerifiedGitCoordinator(db, s, repository);
        await db.insert(accountIntegrations).values({
          id: "fetch-expiry-app",
          accountId: s.accountId,
          provider: "github_app",
          externalId: "4242",
          displayName: "Expiry",
          accessMode: "all_projects",
          coverage: [{ repoId: "17", fullName: "expiry/repo", key: "expiry/repo" }],
          config: {
            targetLogin: "expiry",
            targetType: "Organization",
            repositorySelection: "selected",
            suspendedAt: null,
            boundByUserId: null,
            coverageSyncedAt: new Date().toISOString(),
          },
        });
        const credential = await resolveGitCredential(db, {
          projectId: s.projectId,
          op: "fetch",
          actor: null,
        });
        const bytes = JSON.stringify(credential.envelope);
        const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
        if (!task) throw new Error("Task missing");
        const resolution = await resolveRepoRuntimeTarget(db, task, {
          id: s.coordinator.id,
          taskId: s.taskId,
          runtimeId: s.runtimeId,
        });
        if (resolution.outcome !== "available") throw new Error(resolution.reason);
        const verify = vi.mocked(gitCredentials.verifyGitTransportOwner);
        let probeAttempt = 0;
        verify.mockImplementation((_db, proof) => {
          expect(proof).toMatchObject({
            accountId: s.accountId,
            provider: "github",
            repoUrl: repository.repoUrl,
            forgeRepoId: "17",
            taskId: s.taskId,
          });
          probeAttempt += 1;
          if (
            (probeAttempt === 1 && first === "probe") ||
            (probeAttempt === 2 && afterReissue === "probe")
          ) {
            if (afterReissue === "success") now = Date.now();
            return Promise.reject(
              new GitProviderError("expired probe credential", 401, "unauthorized", {
                wireProvider: "github",
                wireDetail: { providerClass: "unauthorized", httpStatus: 401 },
              }),
            );
          }
          return Promise.resolve({
            ...repository.verifiedOwner,
            repositoryId: probeAttempt === 2 && afterReissue === "owner_changed" ? "18" : "17",
          });
        });
        vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
          const ack = await acceptRuntimeCommand(...args);
          expect(args[1].type).toBe("FetchRepo");
          if (probeAttempt === 1 || afterReissue === "fetch") {
            if (afterReissue === "success") now = Date.now();
            throw new CommandAckRejectedError(
              args[4] ?? "",
              "expired fetch credential",
              undefined,
              "auth_rejected",
            );
          }
          return ack;
        });
        const lockOwners = vi.fn(() => Promise.resolve());
        const commandId = newWireCommandId();
        const result = sendTaskFetchRepo(
          db,
          resolution.target,
          { agentId: String(s.coordinator.id), repository, credential },
          { commandId, timeoutMs: 10_000, lockOwners },
        );
        if (afterReissue === "success") await result;
        else if (afterReissue === "owner_changed")
          await expect(result).rejects.toMatchObject({ name: "ProjectRepositoryMismatchError" });
        else await expect(result).rejects.toThrow(`expired ${afterReissue} credential`);
        const sends = vi
          .mocked(sendRuntimeCommand)
          .mock.calls.filter(([, command]) => command.type === "FetchRepo");
        expect(sends).toHaveLength(fetches);
        if (fetches > 0) expect(sends[0]?.[4]).toBe(commandId);
        if (fetches === 2) {
          expect(sends[1]?.[4]).not.toBe(commandId);
          expect(sends[1]?.[2]).toBeLessThanOrEqual(sends[0]?.[2] ?? 0);
        }
        expect(lockOwners).toHaveBeenCalledTimes(fetches);
        expect(verify).toHaveBeenCalledTimes(2);
        expect(verify.mock.calls[0]?.[1].credential.envelope).toEqual(credential.envelope);
        expect(verify.mock.calls[1]?.[1].credential.envelope).not.toEqual(credential.envelope);
        expect(verify.mock.calls[1]?.[1].credential.authority).toEqual(credential.authority);
        if (afterReissue === "success")
          expect(sends.at(-1)?.[1]).toMatchObject({
            gitToken: verify.mock.calls[1]?.[1].credential.envelope,
            repoUrl: repository.repoUrl,
            verifiedOwner: repository.verifiedOwner,
          });
        expect(mint.mock.calls.map(([, options]) => options?.fresh === true)).toEqual([
          false,
          true,
        ]);
        expect(
          [...fake.mintedTokens.values()].map((token) => ({
            repoIds: token.repositoryIds,
            permissions: token.permissions,
          })),
        ).toEqual([
          { repoIds: [17], permissions: { contents: "read", metadata: "read" } },
          { repoIds: [17], permissions: { contents: "read", metadata: "read" } },
        ]);
        expect(JSON.stringify(credential.envelope)).toBe(bytes);
      } finally {
        mint.mockRestore();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["second_rejection", "unexpired", "nonexpiring", "untyped", "ambiguous"] as const)(
    "bounds %s failures",
    async (reason) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await setup(db);
        const credential = await resolveGitCredential(db, {
          projectId: s.projectId,
          op: "fetch",
          actor: null,
        });
        credential.expiresAt =
          reason === "nonexpiring"
            ? null
            : new Date(Date.now() + (reason === "unexpired" ? 3600_000 : -1));
        setGitCredentialResolverForTests(() => Promise.resolve(credential));
        const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
        const [project] = await db.select().from(projects).where(eq(projects.id, s.projectId));
        if (!task || !project?.repoUrl) throw new Error("Fixture missing");
        const resolution = await resolveRepoRuntimeTarget(db, task, {
          id: s.coordinator.id,
          taskId: s.taskId,
          runtimeId: s.runtimeId,
        });
        if (resolution.outcome !== "available") throw new Error(resolution.reason);
        vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
          await acceptRuntimeCommand(...args);
          if (reason === "ambiguous")
            throw new CommandAckLostError({
              runtimeId: s.runtimeId,
              commandId: args[4] ?? newWireCommandId(),
              commandType: "FetchRepo",
              dispatchedAt: new Date(),
              message: "ACK lost",
            });
          throw new CommandAckRejectedError(
            args[4] ?? "",
            "rejected",
            undefined,
            reason === "untyped" ? undefined : "auth_rejected",
          );
        });
        await expect(
          sendTaskFetchRepo(db, resolution.target, {
            agentId: String(s.coordinator.id),
            repository: {
              repoUrl: project.repoUrl,
              verifiedOwner: {
                provider: "github",
                forgeOrigin: new URL(project.repoUrl).origin,
                repositoryId: "7",
              },
            },
            credential,
          }),
        ).rejects.toThrow();
        expect(
          vi
            .mocked(sendRuntimeCommand)
            .mock.calls.filter(([, command]) => command.type === "FetchRepo"),
        ).toHaveLength(reason === "second_rejection" ? 2 : 1);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});

describe("linked-user push terminal replacement", () => {
  it.each(["user:link", "pat"] as const)(
    "re-resolves user-first once and records %s on the new command",
    async (principal) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await setup(db);
        const credentials = await expiringCredentials(db, f.projectId);
        const userFence = await seedTestUserCredentialFence(db, f.userId);
        credentials.resolver
          .mockReset()
          .mockResolvedValueOnce({ ...credentials.first, principal: "user:link", userFence })
          .mockResolvedValue({
            ...credentials.next,
            principal,
            userFence: principal === "pat" ? null : userFence,
          });
        await pushCoordinatorIfDirty(db, f.taskId);
        const parent = await onlyRow(db);
        const frozen = JSON.stringify(parent.command);
        await settleGitPush(db, {
          pushId: parent.id,
          outcome: { state: "failed", error: "unauthorized", errorClass: "auth_rejected" },
        });
        const rows = await db.select().from(gitPushRequests);
        const child = rows.find((r) => r.credentialReissueOf === parent.id);
        if (!child) throw new Error("Expected replacement");
        expect(child.command).toBeNull();
        await driveGitPush(db, parent.id, { credential: { kind: "token" } });
        expect(credentials.resolver.mock.lastCall?.[1]).toMatchObject({
          actor: { userId: f.userId },
          fresh: true,
          rejectedUserCredential: userFence,
        });
        const [issued] = await db
          .select()
          .from(gitPushRequests)
          .where(eq(gitPushRequests.id, child.id));
        expect(issued?.credentialPrincipal).toBe(principal);
        expect(issued?.command).toMatchObject({
          pushId: child.id,
          gitToken: credentials.next.envelope,
        });
        const [old] = await db
          .select()
          .from(gitPushRequests)
          .where(eq(gitPushRequests.id, parent.id));
        expect(old?.state).toBe("failed");
        expect(JSON.stringify(old?.command)).toBe(frozen);
        await settleGitPush(db, {
          pushId: child.id,
          outcome: { state: "failed", error: "unauthorized again", errorClass: "auth_rejected" },
        });
        await settleGitPush(db, {
          pushId: parent.id,
          outcome: { state: "failed", error: "replayed rejection", errorClass: "auth_rejected" },
        });
        expect(await db.select().from(gitPushRequests)).toHaveLength(2);
        expect(
          (await db.select().from(gitPushRequests).where(eq(gitPushRequests.id, child.id)))[0]
            ?.errorClass,
        ).toBe("credential_reissue_exhausted");
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
  it.each(["replacement", "later root"] as const)(
    "runs the first replacement after a hook failure and stops auth rejection on the %s",
    async (rejection) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await setup(db);
        await updateTaskPolicy(db, f.taskId, { kind: "goal" });
        const credentials = await expiringCredentials(db, f.projectId);
        const userFence = await seedTestUserCredentialFence(db, f.userId);
        credentials.resolver.mockReset().mockResolvedValue({
          ...credentials.next,
          principal: "user:link",
          userFence,
        });
        const effectId = newWireCommandId();
        await db.insert(taskEffects).values({
          id: effectId,
          taskId: f.taskId,
          originCycle: 1,
          effectKind: "goal_reached_publish",
          target: f.taskId,
          payload: { goalTaskId: f.taskId },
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
          return runGoalPush(db, leased, f.taskId);
        };
        await run();
        const first = await onlyRow(db);
        await settleGitPush(db, {
          pushId: first.id,
          outcome: { state: "failed", error: "hook exited with 1", errorClass: "permanent" },
        });
        await run();
        const second = (await db.select().from(gitPushRequests)).find((r) => r.id !== first.id);
        if (!second) throw new Error("Missing second root");
        await settleGitPush(db, {
          pushId: second.id,
          outcome: { state: "failed", error: "unauthorized", errorClass: "auth_rejected" },
        });
        expect((await run()).outcome).toBe("retry_scheduled");
        let current = (await db.select().from(gitPushRequests)).find(
          (r) => r.credentialReissueOf === second.id,
        );
        if (!current) throw new Error("Missing replacement");
        expect(current).toMatchObject({ state: "running", sendAttempts: 1 });
        expect(credentials.resolver.mock.lastCall?.[1]).toMatchObject({ fresh: true });
        if (rejection === "later root") {
          await settleGitPush(db, {
            pushId: current.id,
            outcome: { state: "failed", error: "hook exited with 2", errorClass: "permanent" },
          });
          expect((await run()).outcome).toBe("retry_scheduled");
          current = (await db.select().from(gitPushRequests)).find((r) => r.state === "running");
          if (!current) throw new Error("Missing later root");
          expect(current.credentialReissueOf).toBeNull();
        }
        await settleGitPush(db, {
          pushId: current.id,
          outcome: { state: "failed", error: "unauthorized again", errorClass: "auth_rejected" },
        });
        expect((await run()).outcome).toBe("compensated");
        const rows = await db.select().from(gitPushRequests);
        expect(rows.filter((r) => r.credentialReissueOf !== null)).toHaveLength(1);
        expect(rows.find((r) => r.id === current.id)?.errorClass).toBe(
          "credential_reissue_exhausted",
        );
        expect(rows.every((r) => r.state === "failed")).toBe(true);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
  it.each(["dead", "succeeded", "ambiguous"] as const)(
    "releases the active slot when a %s owner receives user-auth rejection",
    async (state) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await setup(db);
        const credentials = await expiringCredentials(db, f.projectId);
        const userFence = await seedTestUserCredentialFence(db, f.userId);
        credentials.resolver.mockReset().mockResolvedValue({
          ...credentials.next,
          principal: "user:link",
          userFence,
        });
        await pushCoordinatorIfDirty(db, f.taskId);
        const parent = await onlyRow(db);
        if (!parent.ownerEffectId) throw new Error("Missing push owner");
        await db.update(taskEffects).set({ state }).where(eq(taskEffects.id, parent.ownerEffectId));
        await settleGitPush(db, {
          pushId: parent.id,
          outcome: { state: "failed", error: "unauthorized", errorClass: "auth_rejected" },
        });
        expect(await onlyRow(db)).toMatchObject({ state: "failed" });
        await pushCoordinator(db, f.taskId);
        expect(await db.select().from(gitPushRequests)).toHaveLength(2);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
  it.each(["initial", "auth replacement", "no fallback", "changed version"] as const)(
    "fences a removed link between persist and send for %s",
    async (scenario) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await setup(db);
        const credentials = await expiringCredentials(db, f.projectId);
        const userFence = await seedTestUserCredentialFence(db, f.userId);
        credentials.resolver
          .mockReset()
          .mockImplementation((_db, request) =>
            Promise.resolve(
              request.actor
                ? { ...credentials.first, principal: "user:link", userFence }
                : scenario === "no fallback"
                  ? null
                  : { ...credentials.next, principal: "pat", userFence: null },
            ),
          );
        const started = await startCoordinatorPush(db, {
          taskId: f.taskId,
          origin: "manual",
          actorUserId: f.userId,
        });
        if (!started.started) throw new Error(started.reason);
        let target = started.pushId;
        if (scenario === "auth replacement") {
          await driveGitPush(db, target, { credential: { kind: "token" } });
          await settleGitPush(db, {
            pushId: target,
            outcome: { state: "failed", error: "unauthorized", errorClass: "auth_rejected" },
          });
          const child = (await db.select().from(gitPushRequests)).find(
            (r) => r.credentialReissueOf === target,
          );
          if (!child) throw new Error("Missing auth replacement");
          target = child.id;
        }
        let delivered = 0;
        let frozen: Extract<RuntimeCommandBody, { type: "GitPush" }> | undefined;
        vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
          if (args[1].type === "GitPush" && args[1].pushId === target) {
            frozen = args[1];
            if (scenario === "changed version")
              await db
                .update(credentialAccounts)
                .set({ scope: "changed" })
                .where(eq(credentialAccounts.id, "link"));
            else await db.delete(credentialAccounts).where(eq(credentialAccounts.id, "link"));
          }
          const result = await acceptRuntimeCommand(...args);
          delivered++;
          return result;
        });
        await driveGitPush(db, target, { credential: { kind: "token" } });
        expect(delivered).toBe(0);
        const rows = await db.select().from(gitPushRequests);
        const rejected = rows.find((r) => r.id === target);
        expect(rejected?.state).toBe("failed");
        expect(frozen).toBeDefined();
        expect(rejected?.command).toEqual(frozen);
        const fallback = rows.find((r) => r.credentialReissueOf === target);
        expect(fallback).toMatchObject({ credentialReissueReason: "link_changed", command: null });
        if (!fallback) throw new Error("Missing consent fallback");
        await driveGitPush(db, started.pushId, { credential: { kind: "token" } });
        expect(credentials.resolver.mock.lastCall?.[1]).toMatchObject({
          actor: null,
          fresh: false,
        });
        const [issued] = await db
          .select()
          .from(gitPushRequests)
          .where(eq(gitPushRequests.id, fallback.id));
        expect(issued).toMatchObject(
          scenario === "no fallback"
            ? {
                state: "failed",
                error: "linked account removed, no fallback credential",
                errorClass: "credential_reissue_exhausted",
              }
            : { state: "running", credentialPrincipal: "pat" },
        );
        expect(delivered).toBe(scenario === "no fallback" ? 0 : 1);
        expect(
          (await db.select().from(gitPushRequests)).filter(
            (r) => r.credentialReissueReason === "link_changed",
          ),
        ).toHaveLength(1);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("refuses an obsolete user candidate before persistence and freezes no ciphertext", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await setup(db);
      const credentials = await expiringCredentials(db, f.projectId);
      const userFence = await seedTestUserCredentialFence(db, f.userId);
      credentials.resolver.mockReset().mockImplementation(async () => {
        await db.delete(credentialAccounts).where(eq(credentialAccounts.id, "link"));
        return { ...credentials.first, principal: "user:link", userFence };
      });
      const started = await startCoordinatorPush(db, {
        taskId: f.taskId,
        origin: "manual",
        actorUserId: f.userId,
      });
      if (!started.started) throw new Error(started.reason);
      await driveGitPush(db, started.pushId, { credential: { kind: "token" } });
      const rows = await db.select().from(gitPushRequests);
      expect(rows.find((r) => r.id === started.pushId)).toMatchObject({
        state: "failed",
        command: null,
        sendAttempts: 0,
      });
      expect(rows.find((r) => r.credentialReissueOf === started.pushId)).toMatchObject({
        credentialReissueReason: "link_changed",
      });
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps a lost-ACK user push active after unlink and honors its later success", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await setup(db);
      const credentials = await expiringCredentials(db, f.projectId);
      const userFence = await seedTestUserCredentialFence(db, f.userId);
      credentials.resolver.mockReset().mockResolvedValue({
        ...credentials.first,
        principal: "user:link",
        userFence,
      });
      const started = await startCoordinatorPush(db, {
        taskId: f.taskId,
        origin: "manual",
        actorUserId: f.userId,
      });
      if (!started.started) throw new Error(started.reason);
      vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
        await acceptRuntimeCommand(...args);
        throw new CommandAckLostError({
          runtimeId: args[0],
          commandId: args[4] ?? "",
          commandType: "GitPush",
          dispatchedAt: new Date(),
          message: "socket closed after accepting push",
        });
      });
      await driveGitPush(db, started.pushId, { credential: { kind: "token" } });
      const frozen = (await onlyRow(db)).command;
      expect(await onlyRow(db)).toMatchObject({ state: "dispatching", sendAttempts: 1 });
      await db
        .update(gitPushRequests)
        .set({ deadlineAt: new Date(Date.now() - 1000) })
        .where(eq(gitPushRequests.id, started.pushId));
      const [claim] = await claimGitPushDeadlines(db, { limit: 1 });
      if (!claim) throw new Error("Missing stale deadline claim");
      await db.delete(credentialAccounts).where(eq(credentialAccounts.id, "link"));
      vi.mocked(sendRuntimeCommand).mockClear();
      await driveGitPush(db, started.pushId, { credential: { kind: "token" } });
      expect(await onlyRow(db)).toMatchObject({
        state: "awaiting_result",
        linkChangePending: true,
        command: frozen,
        completedAt: null,
      });
      await runClaimedGitPushDeadline(db, claim);
      await driveGitPush(db, started.pushId, { credential: { kind: "token" } });
      expect(await onlyRow(db)).toMatchObject({ state: "awaiting_result", command: frozen });
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
      await signal(f.runtimeId, {
        type: "GitPushFinished",
        pushId: started.pushId,
        branch: "b1",
        headSha: HEAD,
      });
      expect(await onlyRow(db)).toMatchObject({
        state: "succeeded",
        headSha: HEAD,
        command: frozen,
      });
      await sweepGitPushDeadlines(db);
      expect(await branchPushed(db, f.taskId)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([true, false])(
    "waits for a refused renewal job to exit before its PAT replacement (host MCP stdio=%s)",
    async (capable) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await setup(db);
        vi.mocked(runtimeHasCapability).mockImplementation(
          (_id, cap) => capable && cap === "mcp-stdio-v1",
        );
        const credentials = await expiringCredentials(db, f.projectId);
        const userFence = await seedTestUserCredentialFence(db, f.userId);
        credentials.resolver
          .mockReset()
          .mockResolvedValueOnce(credentials.first)
          .mockImplementation((_db, request) =>
            Promise.resolve(
              request.actor
                ? { ...credentials.next, principal: "user:link", userFence }
                : { ...credentials.next, principal: "pat", userFence: null },
            ),
          );
        let runtimePush: string | null = null;
        vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
          const cmd = args[1];
          if (cmd.type === "GitPush" && runtimePush !== null && runtimePush !== cmd.pushId) {
            await args[6]?.(() => undefined);
            throw new CommandAckRejectedError(
              args[4] ?? "",
              `GitPush: push already running for ${cmd.branch}`,
            );
          }
          const result = await acceptRuntimeCommand(...args);
          if (cmd.type === "GitPush") runtimePush = cmd.pushId;
          return result;
        });
        const started = await startCoordinatorPush(db, {
          taskId: f.taskId,
          origin: "manual",
          actorUserId: f.userId,
        });
        if (!started.started) throw new Error(started.reason);
        await driveGitPush(db, started.pushId, { credential: { kind: "token" } });
        expect(runtimePush).toBe(started.pushId);
        const input = {
          runtimeId: f.runtimeId,
          pushId: started.pushId,
          renewalId: crypto.randomUUID(),
        };
        await db.transaction((tx) => prepareGitPushCredentialRenewal(tx, input));
        vi.mocked(sendRuntimeCommand).mockRejectedValueOnce(
          new CommandNotDispatchedError("socket dropped before renewal dispatch"),
        );
        await expect(sendGitPushCredentialRenewal(db, input)).rejects.toThrow(
          "Repository runtime is unavailable",
        );
        const frozen = await onlyRow(db);
        expect(frozen).toMatchObject({
          renewalCredentialPrincipal: "user:link",
          renewalCredentialUserFence: userFence,
        });
        await db.delete(credentialAccounts).where(eq(credentialAccounts.id, "link"));
        vi.mocked(sendRuntimeCommand).mockClear();
        await sendGitPushCredentialRenewal(db, input);
        await sendGitPushCredentialRenewal(db, input);
        await driveGitPush(db, started.pushId, { credential: { kind: "token" } });
        expect(await onlyRow(db)).toMatchObject({
          state: "awaiting_result",
          linkChangePending: true,
          command: frozen.command,
          renewalCommand: frozen.renewalCommand,
          completedAt: null,
        });
        expect(runtimePush).toBe(started.pushId);
        expect(gitPushCalls()).toHaveLength(0);
        const refusals = vi
          .mocked(sendRuntimeCommand)
          .mock.calls.filter(([, cmd]) => cmd.type === "RefuseGitPushCredentialRenewal");
        expect(refusals).toHaveLength(2);
        {
          expect(refusals[0]?.[1]).toEqual({
            type: "RefuseGitPushCredentialRenewal",
            pushId: input.pushId,
            renewalId: input.renewalId,
            repoUrl: frozen.repoUrl,
          });
          expect(refusals[0]?.[1]).toEqual(refusals[1]?.[1]);
          expect(refusals[0]?.[4]).toBe(refusals[1]?.[4]);
        }
        expect(
          vi
            .mocked(sendRuntimeCommand)
            .mock.calls.filter(([, cmd]) => cmd.type === "RenewGitPushCredential"),
        ).toHaveLength(1);
        // Runtime branch ownership ends before its durable terminal report.
        runtimePush = null;
        await signal(f.runtimeId, {
          type: "GitPushFinished",
          pushId: started.pushId,
          branch: "b1",
          error: "git credential renewal refused",
          errorClass: "transient",
        });
        const rows = await db.select().from(gitPushRequests);
        const fallback = rows.find((r) => r.credentialReissueOf === started.pushId);
        expect(fallback).toMatchObject({ credentialReissueReason: "link_changed" });
        if (!fallback) throw new Error("Missing consent fallback");
        await runDueEffects(db, ["git_push"]);
        expect(runtimePush).toBe(fallback.id);
        expect(credentials.resolver.mock.lastCall?.[1]).toMatchObject({ actor: null });
        const [issued] = await db
          .select()
          .from(gitPushRequests)
          .where(eq(gitPushRequests.id, fallback.id));
        expect(issued).toMatchObject({ state: "running", credentialPrincipal: "pat" });
        const renewal = { ...input, pushId: fallback.id, renewalId: crypto.randomUUID() };
        await db.transaction((tx) => prepareGitPushCredentialRenewal(tx, renewal));
        await sendGitPushCredentialRenewal(db, renewal);
        expect(credentials.resolver.mock.lastCall?.[1]).toMatchObject({ actor: null });
        runtimePush = null;
        await signal(f.runtimeId, {
          type: "GitPushFinished",
          pushId: fallback.id,
          branch: "b1",
          headSha: HEAD,
        });
        expect(await branchPushed(db, f.taskId)).toHaveLength(1);
        expect(
          (await db.select().from(gitPushRequests)).filter(
            (r) => r.credentialReissueReason === "link_changed",
          ),
        ).toHaveLength(1);
      } finally {
        vi.mocked(runtimeHasCapability).mockImplementation(() => true);
        await destroyTestDatabase(pglite);
      }
    },
  );
  async function pendingLinkJob(db: AppDb) {
    const f = await setup(db);
    const credentials = await expiringCredentials(db, f.projectId);
    const userFence = await seedTestUserCredentialFence(db, f.userId);
    credentials.resolver
      .mockReset()
      .mockResolvedValueOnce(credentials.first)
      .mockImplementation((_db, request) =>
        Promise.resolve(
          request.actor
            ? { ...credentials.next, principal: "user:link", userFence }
            : { ...credentials.next, principal: "pat", userFence: null },
        ),
      );
    const runtime = { pushId: null as string | null };
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      const cmd = args[1];
      if (cmd.type === "GetGitPushStatus") {
        const ack = await acceptRuntimeCommand(...args);
        return { ...ack, result: { pushId: cmd.pushId, running: runtime.pushId === cmd.pushId } };
      }
      if (cmd.type === "GitPush" && runtime.pushId && runtime.pushId !== cmd.pushId) {
        await runSendBoundary(args);
        throw new CommandAckRejectedError(args[4] ?? "", "GitPush: push already running");
      }
      const ack = await acceptRuntimeCommand(...args);
      if (cmd.type === "GitPush") runtime.pushId = cmd.pushId;
      return ack;
    });
    const started = await startCoordinatorPush(db, {
      taskId: f.taskId,
      origin: "manual",
      actorUserId: f.userId,
    });
    if (!started.started) throw new Error(started.reason);
    await driveGitPush(db, started.pushId, { credential: { kind: "token" } });
    const input = {
      runtimeId: f.runtimeId,
      pushId: started.pushId,
      renewalId: crypto.randomUUID(),
    };
    await db.transaction((tx) => prepareGitPushCredentialRenewal(tx, input));
    vi.mocked(sendRuntimeCommand).mockRejectedValueOnce(
      new CommandNotDispatchedError("socket dropped before renewal dispatch"),
    );
    await expect(sendGitPushCredentialRenewal(db, input)).rejects.toThrow(
      "Repository runtime is unavailable",
    );
    const frozen = await onlyRow(db);
    expect(frozen).toMatchObject({ dispatchInstanceId: TEST_RUNTIME_INSTANCE_ID });
    await db.delete(credentialAccounts).where(eq(credentialAccounts.id, "link"));
    await sendGitPushCredentialRenewal(db, input);
    expect(await onlyRow(db)).toMatchObject({
      state: "awaiting_result",
      linkChangePending: true,
      command: frozen.command,
      renewalCommand: frozen.renewalCommand,
    });
    expect(runtime.pushId).toBe(started.pushId);
    return { ...f, pushId: started.pushId, runtime, credentials, frozen };
  }

  it.each(["success", "failure", "deadline"] as const)(
    "keeps a partitioned original job pending after runtime takeover until %s",
    async (outcome) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await pendingLinkJob(db);
        await db
          .update(runtimes)
          .set({ activeInstanceId: crypto.randomUUID() })
          .where(eq(runtimes.id, f.runtimeId));
        await handleRuntimeSignal(
          activeAgentsSignal([]),
          testSignalContext({
            runtimeId: f.runtimeId,
            connectionId: TEST_CONNECTION_ID,
            signalId: crypto.randomUUID(),
            sessionAuthority: sessionAuthority(f.runtimeId, TEST_CONNECTION_ID, 1),
          }),
        );
        await runDueEffects(db, ["git_push"]);
        expect(await onlyRow(db)).toMatchObject({ state: "awaiting_result", completedAt: null });
        expect(f.runtime.pushId).toBe(f.pushId);
        expect(await startCoordinatorPush(db, { taskId: f.taskId, origin: "manual" })).toEqual({
          started: false,
          reason: "push-in-progress",
        });
        if (outcome === "deadline") {
          await db
            .update(gitPushRequests)
            .set({ deadlineAt: new Date(Date.now() - 1000) })
            .where(eq(gitPushRequests.id, f.pushId));
          await sweepGitPushDeadlines(db);
          await runDueEffects(db, ["git_push"]);
          expect(await onlyRow(db)).toMatchObject({
            state: "failed",
            error: GIT_PUSH_DEADLINE_REASON,
          });
          expect(
            await startCoordinatorPush(db, { taskId: f.taskId, origin: "manual" }),
          ).toMatchObject({ started: true });
        } else {
          await settleGitPush(db, {
            pushId: f.pushId,
            runtimeId: f.runtimeId,
            outcome:
              outcome === "success"
                ? { state: "succeeded", headSha: HEAD }
                : { state: "failed", error: "original terminal failure" },
          });
          const rows = await db.select().from(gitPushRequests);
          expect(rows.find((r) => r.id === f.pushId)).toMatchObject({
            state: outcome === "success" ? "succeeded" : "failed",
          });
          expect(rows).toHaveLength(outcome === "success" ? 1 : 2);
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["disconnected", "expired lease"] as const)(
    "frees a pending slot after the deadline when the runtime never returns: %s",
    async (presence) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await pendingLinkJob(db);
        await db
          .update(runtimes)
          .set(
            presence === "disconnected"
              ? { status: "disconnected", activeConnectionId: null }
              : { connectionLeaseAt: new Date(Date.now() - 1000 * 3600) },
          )
          .where(eq(runtimes.id, f.runtimeId));
        expect(await sweepGitPushDeadlines(db)).toEqual([]);
        expect(await onlyRow(db)).toMatchObject({ state: "awaiting_result" });
        await db
          .update(gitPushRequests)
          .set({ deadlineAt: new Date(Date.now() - 1000) })
          .where(eq(gitPushRequests.id, f.pushId));
        const [claim] = await claimGitPushDeadlines(db, { limit: 1 });
        if (!claim) throw new Error("Pending row excluded from deadlines");
        await runClaimedGitPushDeadline(db, claim);
        expect(await onlyRow(db)).toMatchObject({
          state: "failed",
          error: GIT_PUSH_DEADLINE_REASON,
          command: f.frozen.command,
        });
        const next = await startCoordinatorPush(db, {
          taskId: f.taskId,
          origin: "manual",
          actorUserId: f.userId,
        });
        expect(next.started).toBe(true);
        expect(
          (await db.select().from(gitPushRequests)).some((r) => r.credentialReissueOf === f.pushId),
        ).toBe(false);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each([true, false])(
    "releases a pending slot at its deadline without trusting the replacement job list, running=%s",
    async (running) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await pendingLinkJob(db);
        if (!running) f.runtime.pushId = null;
        await db
          .update(gitPushRequests)
          .set({ deadlineAt: new Date(Date.now() - 1000) })
          .where(eq(gitPushRequests.id, f.pushId));
        await sweepGitPushDeadlines(db);
        await runDueEffects(db, ["git_push"]);
        expect(await onlyRow(db)).toMatchObject({
          state: "failed",
          error: GIT_PUSH_DEADLINE_REASON,
          errorClass: "credential_reissue_exhausted",
          command: f.frozen.command,
        });
        expect(
          vi.mocked(sendRuntimeCommand).mock.calls.filter(([, c]) => c.type === "GetGitPushStatus"),
        ).toHaveLength(0);
        expect(
          await startCoordinatorPush(db, { taskId: f.taskId, origin: "manual" }),
        ).toMatchObject({ started: true });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["second human", "linked later"] as const)(
    "requests each newly eligible actor on the same existing PR: %s",
    async (scenario) => {
      const { db, pglite } = await createTestDatabase();
      const client = vi
        .spyOn(getForgeTokenMinter(), "resolveOAuthClient")
        .mockResolvedValue({ provider: "github", clientId: TEST_USER_CREDENTIAL_CLIENT_ID });
      try {
        const f = await setup(db);
        const provider = await createGitProviderForProject(db, {
          projectId: f.projectId,
          actor: null,
        });
        const request = vi.spyOn(provider, "requestReviewers");
        request.mockClear();
        vi.mocked(createGitProviderForProject).mockResolvedValue(provider);
        if (scenario === "second human") {
          await seedTestUserCredentialFence(db, f.userId, "alice-link");
          await db
            .update(credentialAccounts)
            .set({ forgeLogin: "alice" })
            .where(eq(credentialAccounts.id, "alice-link"));
        }
        setMockGitPushOutcome(() => ({ headSha: HEAD }));
        await pushCoordinator(db, f.taskId, f.userId);
        await runDueEffects(db, ["git_push"]);
        expect(mockCreatePullRequest).toHaveBeenCalledTimes(1);
        const actor = scenario === "second human" ? "bob-user" : f.userId;
        if (scenario === "second human")
          await db.insert(users).values({ id: actor, name: "Bob", email: "bob@example.test" });
        await seedTestUserCredentialFence(
          db,
          actor,
          "next-link",
          scenario === "second human" ? "43" : "42",
        );
        await db
          .update(credentialAccounts)
          .set({ forgeLogin: "next" })
          .where(eq(credentialAccounts.id, "next-link"));
        await pushCoordinator(db, f.taskId, actor);
        await runDueEffects(db, ["git_push"]);
        await pushCoordinator(db, f.taskId, actor);
        await runDueEffects(db, ["git_push"]);
        expect(mockCreatePullRequest).toHaveBeenCalledTimes(1);
        expect(request.mock.calls.map(([input]) => input.userId)).toEqual(
          scenario === "second human" ? ["42", "43"] : ["42"],
        );
        expect(await db.select().from(gitReviewRequests)).toHaveLength(
          scenario === "second human" ? 2 : 1,
        );
        const rows = await db.select().from(gitPushRequests);
        expect(rows.filter((r) => r.credentialPrincipal === "user:next-link")).toHaveLength(2);
      } finally {
        client.mockRestore();
        vi.mocked(createGitProviderForProject)
          .mockReset()
          .mockImplementation(() =>
            Promise.resolve({
              createPullRequest: mockCreatePullRequest,
              getPullRequestStatus: vi.fn(({ number }: { number: number }) =>
                Promise.resolve({
                  id: "pr-1",
                  number,
                  state: "open",
                  webUrl: `https://github.com/o/r/pull/${String(number)}`,
                  sourceRepositoryId: "7",
                  targetRepositoryId: "7",
                  headSha: "a".repeat(40),
                  headBranch: "b1",
                  targetBranch: "main",
                  mergeable: true,
                  mergeCommitSha: null,
                  mergedAt: null,
                }),
              ),
              findPullRequests: vi.fn(() => Promise.resolve([])),
              checkUserPushAccess: vi.fn(() => Promise.resolve({ allowed: true })),
              admitRuntime: vi.fn(() => Promise.resolve()),
              requestReviewers: vi.fn(() => Promise.resolve()),
            } as never),
          );
        await destroyTestDatabase(pglite);
      }
    },
  );
  it("records a renewal intent before post-commit resolution under the production transaction guard", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await setup(db);
      const credentials = await expiringCredentials(db, f.projectId);
      const userFence = await seedTestUserCredentialFence(db, f.userId);
      const { assertRuntimeIoOutsideTransaction } = await import("@/server/db/transaction-scope");
      credentials.resolver.mockImplementation(() => {
        assertRuntimeIoOutsideTransaction("ProviderOp");
        return Promise.resolve({ ...credentials.next, principal: "user:link", userFence });
      });
      await pushCoordinatorIfDirty(db, f.taskId);
      const row = await onlyRow(db);
      const input = { runtimeId: f.runtimeId, pushId: row.id, renewalId: crypto.randomUUID() };
      await db.transaction(async (tx) => {
        expect(await prepareGitPushCredentialRenewal(tx, input)).toBe(true);
        expect(() => {
          assertRuntimeIoOutsideTransaction("ProviderOp");
        }).toThrow("inside an open database transaction");
      });
      expect((await onlyRow(db)).renewalCommand).toBeNull();
      expect(credentials.resolver).toHaveBeenCalledTimes(1);
      await sendGitPushCredentialRenewal(db, input);
      const stored = await onlyRow(db);
      expect(stored.renewalCredentialPrincipal).toBe("user:link");
      expect(stored.credentialExpiresAt).toEqual(credentials.next.expiresAt);
      expect(stored.renewalCommand?.body).toMatchObject({ gitToken: credentials.next.envelope });
      await sendGitPushCredentialRenewal(db, input);
      expect((await onlyRow(db)).renewalCommand).toEqual(stored.renewalCommand);
      expect(credentials.resolver).toHaveBeenCalledTimes(2);
    } finally {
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
      if (!repoUrl || !defaultBranch || !gitProvider) throw new Error("missing repository");
      const webTask = {
        ...task,
        codeTarget: {
          ...codeTarget,
          repository: { ...codeTarget.repository, repoUrl: webRepoSpelling(repoUrl) },
        },
      };
      const execution = (url: string) => {
        const selected = { ...project, repoUrl: url };
        const route = projectGitRoute(selected);
        if (!route) throw new Error("Missing verified repository fixture");
        return {
          project: selected,
          snapshot: {
            kind: "git" as const,
            projectId: project.id,
            repoUrl: url,
            effectiveRepoUrl: route.repoUrl,
            verifiedOwner: route.verifiedOwner,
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
  it("refuses a push after the materialized project repository is repointed", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      await installTestCodeTarget(db, s.taskId);
      await db
        .update(projects)
        .set({ repoUrl: "https://github.com/other/repointed" })
        .where(eq(projects.id, s.projectId));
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
          await db.update(projects).set({ forgeRepoId: "8" }).where(eq(projects.id, s.projectId));
        expect(
          (
            await settleGitPush(db, {
              pushId: push.pushId,
              runtimeId: s.runtimeId,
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
        expect(await taskEvents(db, s.taskId, "SystemPushFailed")).toHaveLength(
          repositoryMoved ? 1 : 0,
        );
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

describe("trigger-head credential replacement and goal publication", () => {
  it("copies the frozen lease and epoch into a credential-reissued push", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      await installTestCodeTarget(db, s.taskId);
      const credentials = await expiringCredentials(db, s.projectId);
      const userFence = await seedTestUserCredentialFence(db, s.userId);
      credentials.resolver.mockReset().mockResolvedValue({
        ...credentials.next,
        principal: "user:link",
        userFence,
      });
      await pushCoordinatorIfDirty(db, s.taskId);
      const parent = await onlyRow(db);
      await settleGitPush(db, {
        pushId: parent.id,
        outcome: {
          state: "failed",
          error: "unauthorized",
          errorClass: "auth_rejected",
        },
      });
      const child = (await db.select().from(gitPushRequests)).find(
        (row) => row.credentialReissueOf === parent.id,
      );
      expect(child).toMatchObject({ expectedRemoteHeadSha: HEAD, codeTargetEpoch: 3 });
      if (!child) throw new Error("Missing credential replacement");
      await driveGitPush(db, parent.id, { credential: { kind: "token" } });
      expect(
        (await db.select().from(gitPushRequests).where(eq(gitPushRequests.id, child.id)))[0]
          ?.command,
      ).toMatchObject({ expectedRemoteHeadSha: HEAD });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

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
      expect(createGitProviderForProject).not.toHaveBeenCalled();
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

it.each(
  (["github", "gitlab"] as const).flatMap((provider) =>
    ["fork", "replacement"].flatMap((change) =>
      [true, false].map((historical) => ({ provider, change, historical })),
    ),
  ),
)(
  "refuses cached foreign PR reuse before mutation ($provider, $change, historical=$historical)",
  async ({ provider, change, historical }) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      const host = provider === "github" ? "github.com" : "gitlab.example";
      const repoUrl = `https://${host}/o/r`;
      await db
        .update(projects)
        .set({ gitProvider: provider, repoUrl })
        .where(eq(projects.id, s.projectId));
      await seedProjectGitToken(db, { accountId: s.accountId, projectId: s.projectId });
      const refData = {
        providerId: "123",
        headBranch: "b1",
        headSha: HEAD,
        ...(historical ? {} : { repository: { provider, host, forgeRepoId: "7" } }),
      };
      await db.insert(artifacts).values({
        id: "cached-source-a",
        taskId: s.taskId,
        type: "pr",
        title: "A",
        prNumber: 42,
        prUrl: `${repoUrl}/${provider === "github" ? "pull" : "-/merge_requests"}/42`,
        refData,
      });
      const { repointProjectRepository } = await import("@/server/git/webhook-setup");
      const { invalidateAgentExecutionTargets } =
        await import("@/server/engine/agent-execution-repo");
      const oldProject = (
        await db.select(projectRepoSelection()).from(projects).where(eq(projects.id, s.projectId))
      )[0];
      if (!oldProject) throw new Error("missing project");
      const url = `https://${host}/o/${change === "fork" ? "fork" : "r"}`;
      expect(
        await repointProjectRepository(db, oldProject, { repoUrl: url, forgeRepoId: "8" }, () =>
          invalidateAgentExecutionTargets(db, { executionProjectId: s.projectId }),
        ),
      ).toBe("ok");
      if (!historical)
        await db
          .update(tasks)
          .set({
            integrationOriginChannelKey: "dm-origin",
            automaticResultChannelKey: "dm-origin",
          })
          .where(eq(tasks.id, s.taskId));
      const project = (
        await db.select(projectRepoSelection()).from(projects).where(eq(projects.id, s.projectId))
      )[0];
      const task = (await db.select().from(tasks).where(eq(tasks.id, s.taskId)))[0];
      if (!project || !task) throw new Error("missing owner");
      expect(task.codeTarget).toBeNull();
      const updatePullRequest = vi.fn(() => Promise.resolve());
      const read = vi.fn(() =>
        Promise.resolve({
          id: "890",
          number: 42,
          state: "open",
          headSha: HEAD,
          headBranch: "b1",
          targetBranch: "main",
          webUrl: `${url}/${provider === "github" ? "pull" : "-/merge_requests"}/42`,
          sourceRepositoryId: "7",
          targetRepositoryId: "7",
          mergeable: true,
          mergeCommitSha: null,
          mergedAt: null,
        }),
      );
      vi.mocked(createGitProviderForProject).mockResolvedValue({
        getPullRequestStatus: read,
        updatePullRequest,
      } as never);
      const { recordSuccessfulPush } = await import("@/server/engine/push");
      await expect(
        recordSuccessfulPush(
          db,
          s.taskId,
          task,
          project,
          { id: s.coordinator.id, branchName: "b1" },
          HEAD,
          {
            publicationRepository: { provider, repoUrl: url, forgeRepoId: "8" },
            repositoryHeadAdvance: false,
          },
        ),
      ).rejects.toThrow("PR artifact repository changed");
      expect(updatePullRequest).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
      expect(
        (await db.select().from(artifacts).where(eq(artifacts.id, "cached-source-a")))[0]?.refData,
      ).toEqual(refData);
    } finally {
      await destroyTestDatabase(pglite);
    }
  },
);

it.each(["github", "gitlab"] as const)(
  "reuses a source-bound cached PR after independent provider verification: %s",
  async (provider) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      const host = provider === "github" ? "github.com" : "gitlab.example";
      const repoUrl = `https://${host}/o/r`;
      await db
        .update(projects)
        .set({ gitProvider: provider, repoUrl })
        .where(eq(projects.id, s.projectId));
      await seedProjectGitToken(db, { accountId: s.accountId, projectId: s.projectId });
      await db
        .update(tasks)
        .set({
          integrationOriginChannelKey: "dm-origin",
          automaticResultChannelKey: "dm-origin",
        })
        .where(eq(tasks.id, s.taskId));
      await db.insert(artifacts).values({
        id: "cached-matching",
        taskId: s.taskId,
        type: "pr",
        title: "PR",
        prNumber: 42,
        prUrl: `${repoUrl}/${provider === "github" ? "pull" : "-/merge_requests"}/42`,
        refData: {
          providerId: "123",
          headBranch: "b1",
          headSha: HEAD,
          repository: { provider, host, forgeRepoId: "7" },
        },
      });
      const updatePullRequest = vi.fn(() => Promise.resolve());
      const getPullRequestStatus = vi.fn(() =>
        Promise.resolve({
          id: "123",
          number: 42,
          state: "open",
          headSha: HEAD,
          headBranch: "b1",
          targetBranch: "main",
          webUrl: `${repoUrl}/${provider === "github" ? "pull" : "-/merge_requests"}/42`,
          sourceRepositoryId: "7",
          targetRepositoryId: "7",
          mergeable: true,
          mergeCommitSha: null,
          mergedAt: null,
        }),
      );
      vi.mocked(createGitProviderForProject).mockResolvedValue({
        getPullRequestStatus,
        updatePullRequest,
        requestReviewers: vi.fn(() => Promise.resolve()),
      } as never);
      const project = (
        await db.select(projectRepoSelection()).from(projects).where(eq(projects.id, s.projectId))
      )[0];
      const task = (await db.select().from(tasks).where(eq(tasks.id, s.taskId)))[0];
      if (!project || !task) throw new Error("missing owner");
      const { recordSuccessfulPush } = await import("@/server/engine/push");
      await recordSuccessfulPush(
        db,
        s.taskId,
        task,
        project,
        { id: s.coordinator.id, branchName: "b1" },
        HEAD,
        {
          publicationRepository: { provider, repoUrl, forgeRepoId: "7" },
          repositoryHeadAdvance: false,
        },
      );
      expect(getPullRequestStatus).toHaveBeenCalledWith({ number: 42 });
      expect(updatePullRequest).not.toHaveBeenCalled();
      expect(
        (await db.select().from(artifacts).where(eq(artifacts.id, "cached-matching")))[0]?.refData
          .repository,
      ).toEqual({ provider, host, forgeRepoId: "7" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  },
);

it.each(
  (["github", "gitlab"] as const).flatMap((provider) =>
    (["create", "adopt"] as const).map((mode) => ({ provider, mode })),
  ),
)(
  "$provider $mode: real push-created artifacts retain source authority for base conflict and source-head ingress",
  async ({ provider, mode }) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db);
      const host = provider === "github" ? "github.com" : "gitlab.example";
      const repoUrl = `https://${host}/o/r`;
      await db
        .update(projects)
        .set({ repoUrl, gitProvider: provider })
        .where(eq(projects.id, s.projectId));
      await seedProjectGitToken(db, { accountId: s.accountId, projectId: s.projectId });
      const pr = {
        id: "123",
        number: 42,
        state: "open" as const,
        webUrl: `${repoUrl}/${provider === "github" ? "pull" : "-/merge_requests"}/42`,
        sourceRepositoryId: "7",
        targetRepositoryId: "7",
        headBranch: "b1",
        headSha: HEAD,
        targetBranch: "main",
        mergeable: true,
        mergeCommitSha: null,
        mergedAt: null,
      };
      const createPullRequest = vi.fn(() => Promise.resolve(pr));
      const findPullRequests = vi.fn(() => Promise.resolve(mode === "adopt" ? [pr] : []));
      const getPullRequestStatus = vi
        .fn<() => Promise<PullRequestStatus>>()
        .mockResolvedValue({ ...pr, mergeable: false, mergeabilityState: "settled" });
      const { prepareForgeRuntimeProvider } = await import("@/server/git/provider");
      vi.mocked(prepareForgeRuntimeProvider).mockReturnValue({ getPullRequestStatus } as never);
      vi.mocked(createGitProviderForProject).mockResolvedValue({
        createPullRequest,
        findPullRequests,
        getPullRequestStatus,
        requestReviewers: vi.fn(() => Promise.resolve()),
      } as never);
      const started = await startCoordinatorPush(db, { taskId: s.taskId, origin: "manual" });
      if (!started.started) throw new Error(`push refused: ${started.reason}`);
      await settleGitPush(db, {
        pushId: started.pushId,
        outcome: { state: "succeeded", headSha: HEAD },
      });
      await runDueEffects(db, ["git_push"]);
      const created = await db.select().from(artifacts).where(eq(artifacts.taskId, s.taskId));
      expect(created.map((row) => row.type).sort()).toEqual(["branch-pushed", "pr"]);
      for (const row of created)
        expect(row.refData.repository).toEqual({ provider, host, forgeRepoId: "7" });
      expect(
        (await db.select().from(tasks).where(eq(tasks.id, s.taskId)))[0]?.codeTarget,
      ).toBeNull();
      expect(createPullRequest).toHaveBeenCalledTimes(mode === "create" ? 1 : 0);
      expect(findPullRequests).toHaveBeenCalledTimes(1);
      const artifactId = created.find((row) => row.type === "pr")?.id;
      if (!artifactId) throw new Error("missing created PR");
      const [project] = await db
        .select(projectRepoSelection())
        .from(projects)
        .where(eq(projects.id, s.projectId));
      if (!project?.repoUrl || !project.gitProvider) throw new Error("missing project");
      const { ingestAndDrainForgeFacts } = await import("../helpers/forge-routing");
      const { createMergeabilityRecheckJob, createPrReconcileJob } =
        await import("@/server/scheduler/due-work-jobs");
      const { executeDueWorkItem } = await import("@/server/scheduler/due-work");
      const projectSnapshot = project;
      async function push(branch: string, sha: string) {
        expect(
          await ingestAndDrainForgeFacts(db, {
            project: { ...projectSnapshot, repoUrl, gitProvider: provider },
            route: "project",
            event: provider === "github" ? "push" : "Push Hook",
            deliveryId: crypto.randomUUID(),
            payloadHash: "d".repeat(64),
            payload: {
              ref: `refs/heads/${branch}`,
              before: HEAD,
              after: sha,
              ...(provider === "gitlab"
                ? {
                    object_kind: "push",
                    project: { id: 7, web_url: repoUrl, path_with_namespace: "o/r" },
                  }
                : { repository: { id: 7, full_name: "o/r", html_url: repoUrl } }),
            },
          }),
        ).toMatchObject({ outcome: "done" });
      }
      getPullRequestStatus.mockResolvedValueOnce(pr);
      await push("b1", HEAD);
      const initialHeadJob = createPrReconcileJob(db);
      const [initialHeadClaim] = await initialHeadJob.claim(db, { limit: 1 });
      if (!initialHeadClaim) throw new Error("initial source push failed to arm PR read");
      await executeDueWorkItem(initialHeadJob, initialHeadClaim);
      expect(
        (await db.select().from(artifacts).where(eq(artifacts.id, artifactId)))[0]?.refData
          .merge_conflict,
      ).not.toBe("true");
      expect(getPullRequestStatus).toHaveBeenCalledTimes(1);
      await push("main", "c".repeat(40));
      getPullRequestStatus.mockResolvedValueOnce({
        ...pr,
        mergeable: null,
        mergeabilityState: "checking",
      });
      const [demand] = await db.select().from(artifacts).where(eq(artifacts.id, artifactId));
      expect(demand?.mergeabilityNextCheckAt).not.toBeNull();
      const conflictJob = createMergeabilityRecheckJob(db);
      const [claim] = await conflictJob.claim(db, {
        now: new Date(demand?.mergeabilityNextCheckAt?.getTime() ?? Date.now()),
        limit: 1,
      });
      if (!claim) throw new Error("base push failed to arm conflict read");
      await executeDueWorkItem(conflictJob, claim);
      const [checking] = await db.select().from(artifacts).where(eq(artifacts.id, artifactId));
      expect(checking?.refData.merge_conflict).toBe("checking");
      const [settledClaim] = await conflictJob.claim(db, {
        now: new Date(checking?.mergeabilityNextCheckAt?.getTime() ?? Date.now()),
        limit: 1,
      });
      if (!settledClaim) throw new Error("checking observation failed to retain polling");
      await executeDueWorkItem(conflictJob, settledClaim);
      expect(
        (await db.select().from(artifacts).where(eq(artifacts.id, artifactId)))[0]?.refData
          .merge_conflict,
      ).toBe("true");
      const h2 = "b".repeat(40);
      getPullRequestStatus.mockResolvedValue({ ...pr, headSha: h2, mergeable: true });
      await push("b1", h2);
      const headJob = createPrReconcileJob(db);
      const [headClaim] = await headJob.claim(db, { now: new Date(), limit: 1 });
      if (!headClaim) throw new Error("source push failed to arm PR read");
      await executeDueWorkItem(headJob, headClaim);
      const [newHead] = await db.select().from(artifacts).where(eq(artifacts.id, artifactId));
      expect(newHead?.refData.merge_conflict).toBe("checking");
      const [cleanClaim] = await conflictJob.claim(db, {
        now: new Date(newHead?.mergeabilityNextCheckAt?.getTime() ?? Date.now()),
        limit: 1,
      });
      if (!cleanClaim) throw new Error("new head failed to retain fresh verification demand");
      await executeDueWorkItem(conflictJob, cleanClaim);
      const [reconciled] = await db.select().from(artifacts).where(eq(artifacts.id, artifactId));
      expect(reconciled?.refData).toMatchObject({
        headSha: h2,
        repository: { provider, host, forgeRepoId: "7" },
        merge_conflict: "false",
      });
      expect(reconciled?.ciReconcileHead).toBeNull();
      {
        const heads = await db
          .select()
          .from(forgeCiHeadStates)
          .where(eq(forgeCiHeadStates.headSha, h2));
        expect(heads).toHaveLength(1);
        expect(heads[0]?.dueAt).toBeInstanceOf(Date);
      }
      expect(getPullRequestStatus).toHaveBeenCalledTimes(5);
    } finally {
      await destroyTestDatabase(pglite);
    }
  },
);
