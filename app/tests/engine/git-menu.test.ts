import { sshKeyBinding } from "@/lib/sealed-secret";
import { RepoNotReadyError } from "@/server/git/repo-not-ready";
import { GithubAppTokenRefusedError } from "@/server/git/errors";
import { setGitCredentialResolverForTests } from "@/server/git/credentials";
import {
  createParticipationPeer,
  expectTaskParticipation,
  participationContext,
} from "../helpers/task-participation";
import { sealTestSecret } from "../helpers/secrets";
import { seedProjectGitToken } from "../helpers/secrets";
import { connectTestRuntime } from "../helpers/runtime-fixtures";
import {
  identifiedRuntimeSignal,
  TEST_SPAWN_INCARNATION_ID,
  testSignalContext,
} from "../helpers/runtime-signal";
/**
 * Tests for the right-sidebar GIT menu changes:
 *
 * 1. pushCoordinator — unconditional push (works even when tasks.dirty=false).
 * 2. gitRebase tRPC mutation — FetchRepo + interrupting coordinator delivery.
 * 3. BranchStatus signal handler — sets agents.branchStatus, publishes agentChanged.
 * 4. buildCoordinatorInitialPrompt — gitStatus block with branch + rebase target.
 * 5. task.snapshot — branchStatus field present on coordinator agent.
 */
import { afterAll, beforeAll, beforeEach, afterEach, describe, it, expect, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { agents, artifacts, events, pendingAgentInputs, projects, tasks } from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask, hostExecutionTarget } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { seedAcceptedResult, seedSubmittedResult } from "../helpers/result-fixtures";
import type { RuntimeSignalContext } from "@/server/runtime/connection";
import * as runtimeConnection from "@/server/runtime/connection";
import * as runtimeCommands from "@/server/runtime/commands";
import * as userSignals from "@/server/engine/user-signals";
import * as gitProvider from "@/server/git/provider";
import * as spawnRepair from "@/server/engine/spawn-repair";
import { acceptRuntimeCommand, checkedSpyOn } from "../helpers/runtime-command-mocks";
import { readTaskStatus } from "../helpers/task-lifecycle";
import { seedAgentLifecycleProjection } from "../helpers/lifecycle";
import {
  FIXTURE_GIT_ROUTE,
  scaffoldVerifiedGitTask,
  seedVerifiedGitCoordinator,
} from "../helpers/verified-git-execution";
import { insertProjectRemote } from "@/server/git/project-remotes";

let deliveryModule: typeof import("@/server/engine/delivery");

beforeAll(async () => {
  deliveryModule = await import("@/server/engine/delivery");
  vi.spyOn(deliveryModule, "deliverOrQueueToAgent");
  vi.spyOn(spawnRepair, "dispatchQueuedInputAfterCommit").mockResolvedValue(undefined);
  vi.spyOn(runtimeConnection, "isRuntimeConnected");
  vi.spyOn(runtimeConnection, "authorityForRuntime");
  checkedSpyOn(runtimeCommands, "sendRuntimeCommand");
  vi.spyOn(userSignals, "publishCommittedTaskMutationWithoutPreImage");
  vi.spyOn(gitProvider, "createGitProviderForProject");
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function fakeCtx(runtimeId: string): RuntimeSignalContext {
  return testSignalContext({
    runtimeId,
    signalId: crypto.randomUUID(),
    acceptHandshake: () => {
      throw new Error("unexpected acceptHandshake");
    },
  });
}

beforeEach(() => {
  process.env.VITEST = "true";
  runtimeConnection.resetRuntimeConnectionsForTests();
  vi.mocked(runtimeConnection.isRuntimeConnected).mockReturnValue(true);
  vi.mocked(runtimeConnection.authorityForRuntime).mockImplementation((runtimeId) => ({
    runtimeId,
    connectionId: `test:${runtimeId}`,
    activeConnectionSeq: 1,
    assertHeld: () => Promise.resolve(),
    runFenced: (db, mutate) => db.transaction(mutate),
  }));
  vi.mocked(runtimeCommands.sendRuntimeCommand).mockReset();
  vi.mocked(runtimeCommands.sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
  vi.mocked(deliveryModule.deliverOrQueueToAgent).mockReset();
  vi.mocked(deliveryModule.deliverOrQueueToAgent).mockResolvedValue({ outcome: "sent" });
  vi.mocked(userSignals.publishCommittedTaskMutationWithoutPreImage).mockReset();
  vi.mocked(userSignals.publishCommittedTaskMutationWithoutPreImage).mockResolvedValue(undefined);
  vi.mocked(gitProvider.createGitProviderForProject).mockReset();
  vi.mocked(gitProvider.createGitProviderForProject).mockReturnValue({
    findPullRequests: vi.fn(() => Promise.resolve([])),
    createPullRequest: vi.fn(() =>
      Promise.resolve({
        id: "pr-1",
        number: 1,
        webUrl: "https://example.com/pr/1",
        headSha: "c".repeat(40),
        sourceRepositoryId: "7",
        targetRepositoryId: "7",
      }),
    ),
  } as never);
});

afterEach(() => {
  vi.clearAllMocks();
});

// ---------------------------------------------------------------------------
// 1. pushCoordinator — unconditional push ignores dirty flag
// ---------------------------------------------------------------------------

describe("pushCoordinator — unconditional push", () => {
  async function markAdvisory(
    db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
    agentId: number,
    projectId: string,
  ) {
    await db.execute(sql`alter table agents add column if not exists execution_repo jsonb`);
    await db.execute(sql`alter table agents add column if not exists execution_project_id text`);
    await db.execute(sql`
      update agents set execution_repo = ${JSON.stringify({
        kind: "git",
        projectId,
        repoUrl: "https://github.com/target/read-only",
        defaultBranch: "target-main",
        gitProvider: "github",
        readOnly: true,
      })}::jsonb, execution_project_id = ${projectId}
      where id = ${agentId}
    `);
  }

  it("refuses manual and automatic push/PR for advisory coordinators before runtime/provider/artifact side effects", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const manual = await scaffoldTask(db, { coordinatorState: "idle", withWorker: false });
      const automatic = await scaffoldTask(db, {
        coordinatorState: "idle",
        withWorker: false,
        taskNumber: 2,
        taskSlug: "auto-advisory",
      });
      const rt = await createTestRuntime(db, { accountId: manual.accountId });
      await connectTestRuntime(db, rt.runtimeId);
      for (const s of [manual, automatic]) {
        await db
          .update(agents)
          .set({ runtimeId: rt.runtimeId })
          .where(eq(agents.id, s.coordinator.id));
        await markAdvisory(db, s.coordinator.id, s.projectId);
      }
      await db.update(tasks).set({ dirty: true }).where(eq(tasks.id, automatic.taskId));
      const provider = vi.mocked(gitProvider.createGitProviderForProject);
      provider.mockClear();
      vi.mocked(runtimeCommands.sendRuntimeCommand).mockClear();
      const automaticEventsBefore = await db
        .select()
        .from(events)
        .where(eq(events.taskId, automatic.taskId));

      const { pushCoordinator, pushCoordinatorIfDirty } = await import("@/server/engine/push");
      await expect(pushCoordinator(db, manual.taskId)).rejects.toThrow(
        /separate development task created by a project member/i,
      );
      await expect(pushCoordinatorIfDirty(db, automatic.taskId)).rejects.toThrow(
        /separate development task created by a project member/i,
      );

      expect(vi.mocked(runtimeCommands.sendRuntimeCommand)).not.toHaveBeenCalled();
      expect(provider).not.toHaveBeenCalled();
      expect(await db.select().from(artifacts).where(eq(artifacts.taskId, manual.taskId))).toEqual(
        [],
      );
      expect(
        await db.select().from(artifacts).where(eq(artifacts.taskId, automatic.taskId)),
      ).toEqual([]);
      expect(await db.select().from(events).where(eq(events.taskId, automatic.taskId))).toEqual(
        automaticEventsBefore,
      );
      const manualFailures = await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, manual.taskId), eq(events.eventType, "SystemPushFailed")));
      expect(manualFailures).toMatchObject([
        {
          agentId: manual.coordinator.id,
          payload: {
            type: "SystemPushFailed",
            reason:
              "This agent is an advisory read-only agent and cannot push code. Ask a project member to create a separate development task for code changes",
          },
        },
      ]);
      const [automaticTask] = await db
        .select({ dirty: tasks.dirty })
        .from(tasks)
        .where(eq(tasks.id, automatic.taskId));
      expect(automaticTask?.dirty).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("issues GitPush even when tasks.dirty=false and sets dirty=false on success", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "idle", withWorker: false });
      const rt = await createTestRuntime(db, { accountId: s.accountId });
      await connectTestRuntime(db, rt.runtimeId);
      await db.update(projects).set({ forgeRepoId: "7" }).where(eq(projects.id, s.projectId));

      // Connect coordinator to a runtime.
      await db
        .update(agents)
        .set({ runtimeId: rt.runtimeId })
        .where(eq(agents.id, s.coordinator.id));
      // Ensure dirty=false (the conditional path would short-circuit here).
      await db.update(tasks).set({ dirty: false }).where(eq(tasks.id, s.taskId));

      const { pushCoordinator } = await import("@/server/engine/push");
      await pushCoordinator(db, s.taskId);

      // sendRuntimeCommand was called with a GitPush command for the coordinator branch.
      expect(vi.mocked(runtimeCommands.sendRuntimeCommand)).toHaveBeenCalledTimes(1);
      const [, cmd] = vi.mocked(runtimeCommands.sendRuntimeCommand).mock.calls[0] ?? [];
      expect(cmd).toMatchObject({
        credentialExpiresAt: null,
        type: "GitPush",
        agentId: String(s.coordinator.id),
        // Branch is computed from task slug + number: "b1" from scaffold's branchName="b1"
        branch: "b1",
      });

      // dirty stays false after an explicit push.
      const taskRow = (await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1))[0];
      expect(taskRow?.dirty).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses an empty coordinator branch before dispatch", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        coordinatorState: "idle",
        withWorker: false,
        taskSlug: "my-task",
        taskNumber: 7,
      });
      const rt = await createTestRuntime(db, { accountId: s.accountId });
      await connectTestRuntime(db, rt.runtimeId);
      await db.update(projects).set({ forgeRepoId: "7" }).where(eq(projects.id, s.projectId));
      await db
        .update(agents)
        .set({ runtimeId: rt.runtimeId, branchName: "" })
        .where(eq(agents.id, s.coordinator.id));

      const { pushCoordinator } = await import("@/server/engine/push");
      await expect(pushCoordinator(db, s.taskId)).rejects.toThrow("coordinator-no-branch");

      expect(runtimeCommands.sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["manual", "auto", "ssh", "ssh-foreign"] as const)(
    "enforces the retained checkout runtime while its coordinator is stopped: %s",
    async (mode) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const ssh = mode === "ssh" || mode === "ssh-foreign";
        const s = await scaffoldTask(db, { coordinatorState: "idle", withWorker: false });
        const binding = {
          ...FIXTURE_GIT_ROUTE,
          verifiedOwner: { ...FIXTURE_GIT_ROUTE.verifiedOwner, repositoryId: "7" },
        };
        const pinnedRemote = ssh
          ? await db.transaction((tx) =>
              insertProjectRemote(tx, {
                accountId: s.accountId,
                projectId: s.projectId,
                state: "attached",
                gitProvider: binding.verifiedOwner.provider,
                origin: binding.verifiedOwner.forgeOrigin,
                repoUrl: binding.repoUrl,
                forgeRepoId: binding.verifiedOwner.repositoryId,
                defaultBranch: "main",
              }),
            )
          : null;
        if (pinnedRemote) await seedVerifiedGitCoordinator(db, s, binding);
        const pinned = await createTestRuntime(db, { accountId: s.accountId });
        await connectTestRuntime(db, pinned.runtimeId);
        if (!ssh)
          await db.update(projects).set({ forgeRepoId: "7" }).where(eq(projects.id, s.projectId));
        const foreign = await createTestRuntime(db, {
          accountId: "another-account",
        });
        await connectTestRuntime(db, foreign.runtimeId);
        await db
          .update(tasks)
          .set({
            runtimeId: pinned.runtimeId,
            dirty: true,
            ...(pinnedRemote ? { remoteId: pinnedRemote.id, baseBranch: "main" } : {}),
          })
          .where(eq(tasks.id, s.taskId));
        await db
          .update(agents)
          .set({
            runtimeId: mode === "ssh" ? pinned.runtimeId : foreign.runtimeId,
            ...(ssh ? { executionGeneration: 8 } : {}),
            turnIncarnationId: TEST_SPAWN_INCARNATION_ID,
            state: "unknown",
            pid: null,
            intentionalStopAt: new Date(),
            stopReason: "dormancy_park",
          })
          .where(eq(agents.id, s.coordinator.id));
        const { pushCoordinator, pushCoordinatorIfDirty, pushCoordinatorWithSshKey } =
          await import("@/server/engine/push");
        if (mode === "manual") await pushCoordinator(db, s.taskId);
        else if (ssh) {
          const key = await sealTestSecret(
            db,
            s.accountId,
            "TEST-SSH-KEY",
            sshKeyBinding(binding.repoUrl),
          );
          const pushing = pushCoordinatorWithSshKey(db, s.taskId, key.envelope);
          if (mode === "ssh-foreign") {
            await expect(pushing).rejects.toThrow("code_target_repository_mismatch");
            expect(runtimeCommands.sendRuntimeCommand).not.toHaveBeenCalled();
            return;
          }
          await pushing;
        } else expect(await pushCoordinatorIfDirty(db, s.taskId)).toEqual({ started: true });
        expect(vi.mocked(runtimeCommands.sendRuntimeCommand).mock.calls[0]?.[0]).toBe(
          pinned.runtimeId,
        );
        expect(vi.mocked(runtimeCommands.sendRuntimeCommand).mock.calls[0]?.[1]).toMatchObject({
          type: mode === "ssh" ? "GitPushSsh" : "GitPush",
          branch: "b1",
          repoUrl: binding.repoUrl,
          ...(mode === "ssh"
            ? {
                expectedExecutionGeneration: 8,
                expectedSpawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
                taskId: s.taskId,
                verifiedOwner: binding.verifiedOwner,
                worktreePath: "/w1",
              }
            : {}),
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("throws 'coordinator-no-runtime' when coordinator has no runtime", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "idle", withWorker: false });
      // runtimeId left null from scaffold
      const { pushCoordinator } = await import("@/server/engine/push");
      await expect(pushCoordinator(db, s.taskId)).rejects.toThrow(/coordinator-no-runtime/);
      expect(vi.mocked(runtimeCommands.sendRuntimeCommand)).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("throws 'runtime-disconnected' when runtime is not connected", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "idle", withWorker: false });
      const rt = await createTestRuntime(db, { accountId: s.accountId });
      await connectTestRuntime(db, rt.runtimeId);
      await db.update(projects).set({ forgeRepoId: "7" }).where(eq(projects.id, s.projectId));
      await db
        .update(agents)
        .set({ runtimeId: rt.runtimeId })
        .where(eq(agents.id, s.coordinator.id));
      vi.mocked(runtimeConnection.isRuntimeConnected).mockReturnValue(false);

      const { pushCoordinator } = await import("@/server/engine/push");
      await expect(pushCoordinator(db, s.taskId)).rejects.toThrow(/runtime-disconnected/);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

// ---------------------------------------------------------------------------
// 2. gitRebase tRPC mutation
// ---------------------------------------------------------------------------

interface GitMenuIdentity {
  headers: Headers;
  organizationId: string;
  userId: string;
}
const gitMenuIdentities = new WeakMap<
  Awaited<ReturnType<typeof createTestDatabase>>["db"],
  GitMenuIdentity
>();

async function acceptGitMenuCommand(
  ...args: Parameters<typeof runtimeCommands.sendRuntimeCommand>
) {
  const ack = await acceptRuntimeCommand(...args);
  const command = args[1];
  if (command.type !== "ProviderOp" || command.op.type !== "probe") return ack;
  expect(command).toMatchObject({
    provider: FIXTURE_GIT_ROUTE.verifiedOwner.provider,
    repoUrl: FIXTURE_GIT_ROUTE.repoUrl,
  });
  return {
    ...ack,
    result: {
      ok: true,
      value: {
        gitProvider: FIXTURE_GIT_ROUTE.verifiedOwner.provider,
        defaultBranch: "main",
        repoId: FIXTURE_GIT_ROUTE.verifiedOwner.repositoryId,
      },
    },
  };
}

async function setupGitMenuCaller(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  freshIdentity = false,
) {
  const { getAuth } = await import("@/server/auth/auth");
  const { signUpAndCreateOrganization } = await import("../helpers/fixtures");
  const { createTRPCContext } = await import("@/server/trpc/context");
  const { appRouter } = await import("@/server/trpc/router");

  const auth = await getAuth();
  let identity = freshIdentity ? undefined : gitMenuIdentities.get(db);
  if (!identity) {
    identity = await signUpAndCreateOrganization({
      auth,
      email: `git-rebase-${crypto.randomUUID()}@test.local`,
      password: "testpass123",
      handle: `user-gr-${crypto.randomUUID().slice(0, 6)}`,
      organizationHandle: `org-gr-${crypto.randomUUID().slice(0, 6)}`,
    });
    if (!freshIdentity) gitMenuIdentities.set(db, identity);
  }
  const { headers, organizationId, userId } = identity;

  const s = await scaffoldVerifiedGitTask(db, {
    accountId: organizationId,
    userId,
    coordinatorState: "idle",
    withWorker: false,
  });

  const rt = await createTestRuntime(db, { accountId: s.accountId });
  await connectTestRuntime(db, rt.runtimeId);
  await db.update(agents).set({ runtimeId: rt.runtimeId }).where(eq(agents.id, s.coordinator.id));
  vi.mocked(runtimeCommands.sendRuntimeCommand).mockImplementation(acceptGitMenuCommand);

  const ctx = await createTRPCContext(headers);
  ctx.db = db;
  const caller = appRouter.createCaller(ctx);

  return { s, rt, caller };
}

describe("gitRebase tRPC mutation", () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>["db"];
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  beforeAll(async () => {
    ({ db, pglite } = await createTestDatabase());
  });
  afterAll(async () => {
    await destroyTestDatabase(pglite);
  });

  const REBASE_TEXT = "rebase onto local origin/main, linearize, combine on conflict, verify.";

  it("refuses advisory rebase before fetch, interrupt, or coordinator delivery", async () => {
    const { s, caller } = await setupGitMenuCaller(db);
    await db.execute(sql`alter table agents add column if not exists execution_repo jsonb`);
    await db.execute(sql`alter table agents add column if not exists execution_project_id text`);
    await db.execute(sql`
        update agents set execution_repo = ${JSON.stringify({
          kind: "git",
          projectId: s.projectId,
          repoUrl: "https://github.com/target/read-only",
          defaultBranch: "target-main",
          gitProvider: "github",
          readOnly: true,
        })}::jsonb, execution_project_id = ${s.projectId}
        where id = ${s.coordinator.id}
      `);
    vi.mocked(runtimeCommands.sendRuntimeCommand).mockClear();
    vi.mocked(deliveryModule.deliverOrQueueToAgent).mockClear();

    await expect(
      caller.task.gitRebase({ projectId: s.projectId, taskId: s.taskId }),
    ).rejects.toThrow(/separate development task created by a project member/i);

    expect(vi.mocked(runtimeCommands.sendRuntimeCommand)).not.toHaveBeenCalled();
    expect(vi.mocked(deliveryModule.deliverOrQueueToAgent)).not.toHaveBeenCalled();
  });

  it("sends FetchRepo as a plain pre-fetch (no defaultBranch / base-SHA resolution)", async () => {
    const { s } = await setupGitMenuCaller(db);

    const peerId = await createParticipationPeer(db, s.accountId);
    const { appRouter } = await import("@/server/trpc/router");
    const caller = appRouter.createCaller(participationContext(db, peerId, s.accountId));
    await caller.task.gitRebase({ projectId: s.projectId, taskId: s.taskId });

    await expectTaskParticipation(db, s.taskId, s.userId, [peerId]);
    const calls = vi.mocked(runtimeCommands.sendRuntimeCommand).mock.calls;
    expect(calls.map(([, command]) => command.type)).toEqual(["ProviderOp", "FetchRepo"]);
    expect(calls[0]?.[1]).toMatchObject({ op: { type: "probe" } });
    const fetchCmd = calls[1]?.[1];
    expect(fetchCmd).toMatchObject({
      type: "FetchRepo",
      agentId: String(s.coordinator.id),
      ...FIXTURE_GIT_ROUTE,
    });
    expect((fetchCmd as { defaultBranch?: string }).defaultBranch).toBeUndefined();
  }, 30_000);

  it("delivers the plain rebase prompt as a standard user message with interruptAfterInput:true", async () => {
    const { s, caller } = await setupGitMenuCaller(db);

    await caller.task.gitRebase({ projectId: s.projectId, taskId: s.taskId });

    const [queued] = await db
      .select()
      .from(pendingAgentInputs)
      .where(
        and(
          eq(pendingAgentInputs.taskId, s.taskId),
          eq(pendingAgentInputs.kind, "git_sync_request"),
        ),
      );
    const [chat] = await db
      .select()
      .from(events)
      .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "UserChat")));
    expect(queued).toMatchObject({
      targetAgentId: s.coordinator.id,
      payload: REBASE_TEXT,
      interruptAfterInput: true,
      triggeringEventId: chat?.id,
    });
  }, 30_000);

  it("appends a UserChat event for the coordinator with the rebase text", async () => {
    const { s, caller } = await setupGitMenuCaller(db);

    await caller.task.gitRebase({ projectId: s.projectId, taskId: s.taskId });

    const rows = await db.select().from(events).where(eq(events.taskId, s.taskId));
    const userChat = rows.find((e) => e.eventType === "UserChat");
    expect(userChat).toBeDefined();
    expect(userChat?.agentId).toBe(s.coordinator.id);
    expect(userChat?.source).toBe("user");
    expect((userChat?.payload as { type?: string; text?: string }).type).toBe("UserChat");
    expect((userChat?.payload as { type?: string; text?: string }).text).toBe(REBASE_TEXT);
  }, 30_000);

  it("delegates interruption to delivery without a second process command", async () => {
    const { s, caller } = await setupGitMenuCaller(db);

    await caller.task.gitRebase({ projectId: s.projectId, taskId: s.taskId });

    const calls = vi.mocked(runtimeCommands.sendRuntimeCommand).mock.calls;
    expect(calls.map(([, command]) => command.type)).toEqual(["ProviderOp", "FetchRepo"]);
  }, 30_000);

  it.each(["git-comment", "result-invalidated"] as const)(
    "leaves a queued %s input with its purpose owner",
    async (notificationKind) => {
      const { s, caller } = await setupGitMenuCaller(db);
      const notificationId =
        notificationKind === "git-comment"
          ? `git-comment:${ulid()}`
          : `result-invalidated:${ulid()}`;
      await db.insert(pendingAgentInputs).values({
        id: ulid(),
        taskId: s.taskId,
        targetAgentId: s.coordinator.id,
        payload: "purpose-owned input",
        kind: "review_notice",
        notificationId,
      });

      await expect(
        caller.task.gitRebase({ projectId: s.projectId, taskId: s.taskId }),
      ).resolves.toMatchObject({ rebaseRequested: true });

      const commandTypes = vi
        .mocked(runtimeCommands.sendRuntimeCommand)
        .mock.calls.map(([, command]) => command.type);
      expect(commandTypes).toEqual(["ProviderOp", "FetchRepo"]);
      const [pending] = await db
        .select({
          notificationId: pendingAgentInputs.notificationId,
          dispatchClaimedAt: pendingAgentInputs.dispatchClaimedAt,
        })
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.targetAgentId, s.coordinator.id),
            eq(pendingAgentInputs.notificationId, notificationId),
          ),
        );
      expect(pending).toEqual({ notificationId, dispatchClaimedAt: null });
    },
    30_000,
  );

  it("rebases onto the task's custom baseBranch, not the project default", async () => {
    const { s, caller } = await setupGitMenuCaller(db);
    const { tasks } = await import("@/server/db/schema");
    await db.update(tasks).set({ baseBranch: "feature-base" }).where(eq(tasks.id, s.taskId));

    const result = await caller.task.gitRebase({ projectId: s.projectId, taskId: s.taskId });
    expect(result).toMatchObject({ rebaseRequested: true, baseBranch: "feature-base" });

    const rows = await db.select().from(events).where(eq(events.taskId, s.taskId));
    const userChat = rows.find((e) => e.eventType === "UserChat");
    expect((userChat?.payload as { text?: string }).text).toBe(
      "rebase onto local origin/feature-base, linearize, combine on conflict, verify.",
    );
  }, 30_000);
});

// ---------------------------------------------------------------------------
// 2b. gitFetch / gitMerge tRPC mutations
// ---------------------------------------------------------------------------

describe("gitFetch tRPC mutation", () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>["db"];
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  beforeAll(async () => {
    ({ db, pglite } = await createTestDatabase());
  });
  afterAll(async () => {
    await destroyTestDatabase(pglite);
  });

  it("sends one FetchRepo and touches the agent in no other way", async () => {
    const { s, caller } = await setupGitMenuCaller(db);

    const result = await caller.task.gitFetch({ projectId: s.projectId, taskId: s.taskId });
    expect(result).toMatchObject({ fetched: true });

    // The whole point of Fetch: refresh origin, say nothing to the agent.
    const calls = vi.mocked(runtimeCommands.sendRuntimeCommand).mock.calls;
    expect(calls.map(([, command]) => command.type)).toEqual(["ProviderOp", "FetchRepo"]);
    expect(calls[1]?.[1]).toMatchObject({
      type: "FetchRepo",
      agentId: String(s.coordinator.id),
      ...FIXTURE_GIT_ROUTE,
    });
    expect(vi.mocked(deliveryModule.deliverOrQueueToAgent)).not.toHaveBeenCalled();

    const rows = await db.select().from(events).where(eq(events.taskId, s.taskId));
    expect(rows.find((e) => e.eventType === "UserChat")).toBeUndefined();
  }, 30_000);

  it.each(["gitFetch", "gitRebase", "gitMerge", "amendGoalBase"] as const)(
    "%s records a FetchRepo refusal only once for a request",
    async (action) => {
      const { s, caller } = await setupGitMenuCaller(db);
      if (action === "amendGoalBase")
        await db.update(tasks).set({ kind: "goal" }).where(eq(tasks.id, s.taskId));
      const input = { projectId: s.projectId, taskId: s.taskId, requestId: crypto.randomUUID() };
      vi.mocked(runtimeCommands.sendRuntimeCommand).mockImplementation((...args) =>
        args[1].type === "FetchRepo"
          ? Promise.reject(
              new runtimeCommands.CommandAckRejectedError(
                "fetch-ack",
                "private fetch diagnostic",
                undefined,
                "auth_rejected",
              ),
            )
          : acceptGitMenuCommand(...args),
      );
      const run = () =>
        action === "amendGoalBase"
          ? caller.task.amendGoalBase({ ...input, baseBranch: "main" })
          : caller.task[action](input);
      await expect(run()).rejects.toThrow();
      await expect(run()).rejects.toThrow();
      expect(await fetchNotices(s.taskId)).toEqual([
        {
          agentId: s.coordinator.id,
          payload: {
            type: "SystemExternalFailed",
            operation: "fetch",
            reason:
              "Repository access is missing or was revoked. Reconnect the credential in Project settings › Repository & Git, then retry",
          },
        },
      ]);
    },
  );

  const fetchNotices = (taskId: string) =>
    db
      .select({ payload: events.payload, agentId: events.agentId })
      .from(events)
      .where(eq(events.taskId, taskId))
      .then((rows) => rows.filter((row) => row.payload.type === "SystemExternalFailed"));

  it.each([
    ["rejected", "repointed"],
    ["warning", "repointed"],
    ["rejected", "new generation"],
    ["rejected", "unchanged"],
    ["warning", "unchanged"],
  ] as const)("fences a delayed %s FetchRepo ACK when the target is %s", async (reply, change) => {
    const { s, caller } = await setupGitMenuCaller(db);
    const sent = Promise.withResolvers<undefined>();
    const releaseAck = Promise.withResolvers<undefined>();
    const refusal = new runtimeCommands.CommandAckRejectedError("fetch-ack", "private diagnostic");
    vi.mocked(runtimeCommands.sendRuntimeCommand).mockImplementation(async (...args) => {
      if (args[1].type !== "FetchRepo") return acceptGitMenuCommand(...args);
      const ack = await acceptRuntimeCommand(...args);
      sent.resolve(undefined);
      await releaseAck.promise;
      if (reply === "rejected") throw refusal;
      return {
        ...ack,
        result: { warnings: [{ substep: "origin_head", cause: "git_command_failed" }] },
      };
    });
    const request = caller.task.gitFetch({
      projectId: s.projectId,
      taskId: s.taskId,
      requestId: crypto.randomUUID(),
    });
    const outcome =
      reply === "rejected"
        ? expect(request).rejects.toThrow(refusal.message)
        : expect(request).resolves.toEqual({ fetched: true });
    try {
      await Promise.race([sent.promise, outcome]);
      if (change === "repointed") {
        // The project update commits before execution invalidation advances the generation.
        await db
          .update(projects)
          .set({ repoUrl: "https://github.com/o/repointed", forgeRepoId: "97531" })
          .where(eq(projects.id, s.projectId));
      } else if (change === "new generation") {
        await db
          .update(agents)
          .set({ executionGeneration: sql`${agents.executionGeneration} + 1` })
          .where(eq(agents.id, s.coordinator.id));
      }
    } finally {
      releaseAck.resolve(undefined);
    }
    await outcome;
    expect(runtimeCommands.sendRuntimeCommand).toHaveBeenCalledTimes(2);
    expect(await fetchNotices(s.taskId)).toEqual(
      change === "unchanged"
        ? [
            {
              agentId: s.coordinator.id,
              payload: {
                type: "SystemExternalFailed",
                operation: reply === "rejected" ? "fetch" : "git_setup",
                reason:
                  "A git command failed on the runtime. Check the runtime logs for the failing command, then retry",
              },
            },
          ]
        : [],
    );
  });

  it("reports offline admission without sending a command", async () => {
    const { s, caller } = await setupGitMenuCaller(db);
    vi.mocked(runtimeConnection.isRuntimeConnected).mockReturnValue(false);
    await expect(
      caller.task.gitFetch({
        projectId: s.projectId,
        taskId: s.taskId,
        requestId: crypto.randomUUID(),
      }),
    ).rejects.toThrow();
    expect(runtimeCommands.sendRuntimeCommand).not.toHaveBeenCalled();
    expect(await fetchNotices(s.taskId)).toEqual([
      {
        agentId: s.coordinator.id,
        payload: {
          type: "SystemExternalFailed",
          operation: "fetch",
          reason:
            "The runtime is offline or unreachable. Start or reconnect the runtime, then retry",
        },
      },
    ]);
  });

  it("reports credential admission without sending a command", async () => {
    const { s, caller } = await setupGitMenuCaller(db);
    setGitCredentialResolverForTests(() => Promise.reject(new RepoNotReadyError("test-repo", [])));
    try {
      await expect(
        caller.task.gitFetch({
          projectId: s.projectId,
          taskId: s.taskId,
          requestId: crypto.randomUUID(),
        }),
      ).rejects.toThrow();
      expect(runtimeCommands.sendRuntimeCommand).not.toHaveBeenCalled();
      expect(await fetchNotices(s.taskId)).toEqual([
        {
          agentId: s.coordinator.id,
          payload: {
            type: "SystemExternalFailed",
            operation: "fetch",
            reason:
              "Repository access is missing or was revoked. Reconnect the credential in Project settings › Repository & Git, then retry",
          },
        },
      ]);
    } finally {
      setGitCredentialResolverForTests(null);
    }
  });

  it("reports a GitHub App token mint refusal once without sending FetchRepo", async () => {
    const { s, caller } = await setupGitMenuCaller(db);
    const input = { projectId: s.projectId, taskId: s.taskId, requestId: crypto.randomUUID() };
    const refusal = new GithubAppTokenRefusedError();
    setGitCredentialResolverForTests(() => Promise.reject(refusal));
    try {
      await expect(caller.task.gitFetch(input)).rejects.toThrow(refusal.message);
      await expect(caller.task.gitFetch(input)).rejects.toThrow(refusal.message);
      expect(runtimeCommands.sendRuntimeCommand).not.toHaveBeenCalled();
      expect(await fetchNotices(s.taskId)).toEqual([
        {
          agentId: s.coordinator.id,
          payload: {
            type: "SystemExternalFailed",
            operation: "fetch",
            reason:
              "The credential lacks permission for this operation. Grant write access (or approve the GitHub App's updated permissions), then retry",
          },
        },
      ]);
    } finally {
      setGitCredentialResolverForTests(null);
    }
  });

  it("replays merge without another fetch, input or git_setup warning", async () => {
    const { s, caller } = await setupGitMenuCaller(db);
    const input = { projectId: s.projectId, taskId: s.taskId, requestId: crypto.randomUUID() };
    vi.mocked(runtimeCommands.sendRuntimeCommand).mockImplementation(async (...args) => {
      if (args[1].type !== "FetchRepo") return acceptGitMenuCommand(...args);
      return {
        ...(await acceptRuntimeCommand(...args)),
        result: {
          warnings: [
            { substep: "local_default", cause: "git_command_failed" },
            { substep: "origin_head", cause: "git_command_failed" },
          ],
        },
      };
    });
    const first = await caller.task.gitMerge(input);
    await expect(caller.task.gitMerge(input)).resolves.toEqual(first);
    expect(
      vi.mocked(runtimeCommands.sendRuntimeCommand).mock.calls.map(([, command]) => command.type),
    ).toEqual(["ProviderOp", "FetchRepo"]);
    expect(
      await db
        .select()
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.taskId, s.taskId),
            eq(pendingAgentInputs.kind, "git_sync_request"),
          ),
        ),
    ).toHaveLength(1);
    expect(await fetchNotices(s.taskId)).toEqual([
      {
        agentId: s.coordinator.id,
        payload: {
          type: "SystemExternalFailed",
          operation: "git_setup",
          reason:
            "A git command failed on the runtime. Check the runtime logs for the failing command, then retry",
        },
      },
    ]);
  });

  it("rejects a taskId from another project without fetching", async () => {
    const { s, caller } = await setupGitMenuCaller(db);
    const other = await setupGitMenuCaller(db, true);
    vi.mocked(runtimeCommands.sendRuntimeCommand).mockClear();

    await expect(
      caller.task.gitFetch({ projectId: s.projectId, taskId: other.s.taskId }),
    ).rejects.toThrow(/Task not found/i);
    expect(vi.mocked(runtimeCommands.sendRuntimeCommand)).not.toHaveBeenCalled();
    expect(await fetchNotices(other.s.taskId)).toEqual([]);
  }, 30_000);
});

describe("gitMerge tRPC mutation", () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>["db"];
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  beforeAll(async () => {
    ({ db, pglite } = await createTestDatabase());
  });
  afterAll(async () => {
    await destroyTestDatabase(pglite);
  });

  const MERGE_TEXT = "merge local origin/main into this branch, resolve conflicts, verify.";

  it("runs the rebase sequence with the merge verb", async () => {
    const { s, caller } = await setupGitMenuCaller(db);

    const result = await caller.task.gitMerge({ projectId: s.projectId, taskId: s.taskId });
    expect(result).toMatchObject({ mergeRequested: true, baseBranch: "main" });

    const calls = vi.mocked(runtimeCommands.sendRuntimeCommand).mock.calls;
    expect(calls.map(([, command]) => command.type)).toEqual(["ProviderOp", "FetchRepo"]);

    const [queued] = await db
      .select()
      .from(pendingAgentInputs)
      .where(
        and(
          eq(pendingAgentInputs.taskId, s.taskId),
          eq(pendingAgentInputs.kind, "git_sync_request"),
        ),
      );
    expect(queued).toMatchObject({
      targetAgentId: s.coordinator.id,
      payload: MERGE_TEXT,
      interruptAfterInput: true,
    });

    const rows = await db.select().from(events).where(eq(events.taskId, s.taskId));
    const userChat = rows.find((e) => e.eventType === "UserChat");
    expect((userChat?.payload as { text?: string }).text).toBe(MERGE_TEXT);
  }, 30_000);

  it("merges the task's custom baseBranch, not the project default", async () => {
    const { s, caller } = await setupGitMenuCaller(db);
    await db.update(tasks).set({ baseBranch: "feature-base" }).where(eq(tasks.id, s.taskId));

    const result = await caller.task.gitMerge({ projectId: s.projectId, taskId: s.taskId });
    expect(result).toMatchObject({ baseBranch: "feature-base" });

    const rows = await db.select().from(events).where(eq(events.taskId, s.taskId));
    const userChat = rows.find((e) => e.eventType === "UserChat");
    expect((userChat?.payload as { text?: string }).text).toBe(
      "merge local origin/feature-base into this branch, resolve conflicts, verify.",
    );
  }, 30_000);

  it("rejects a taskId from another project without delivering anything", async () => {
    const { s, caller } = await setupGitMenuCaller(db);
    const other = await setupGitMenuCaller(db, true);
    vi.mocked(runtimeCommands.sendRuntimeCommand).mockClear();
    vi.mocked(deliveryModule.deliverOrQueueToAgent).mockClear();

    await expect(
      caller.task.gitMerge({ projectId: s.projectId, taskId: other.s.taskId }),
    ).rejects.toThrow(/Task not found/i);
    expect(vi.mocked(runtimeCommands.sendRuntimeCommand)).not.toHaveBeenCalled();
    expect(vi.mocked(deliveryModule.deliverOrQueueToAgent)).not.toHaveBeenCalled();
  }, 30_000);
});

// ---------------------------------------------------------------------------
// 3. BranchStatus signal handler
// ---------------------------------------------------------------------------

describe("BranchStatus signal handler", () => {
  it("isolates scoped-worker commit and branch signals from a mixed host task and quiescence", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        taskStatus: "running",
        coordinatorState: "idle",
        workerState: "idle",
      });
      if (!s.worker) throw new Error("expected worker");
      const rt = await createTestRuntime(db, { accountId: s.accountId });
      await connectTestRuntime(db, rt.runtimeId);
      await db.update(projects).set({ forgeRepoId: "7" }).where(eq(projects.id, s.projectId));
      await db
        .update(agents)
        .set({ runtimeId: rt.runtimeId, turnIncarnationId: TEST_SPAWN_INCARNATION_ID })
        .where(eq(agents.taskId, s.taskId));
      await seedAgentLifecycleProjection(db, s.coordinator.id);
      await seedAgentLifecycleProjection(db, s.worker.id);
      await db.update(tasks).set({ dirty: false }).where(eq(tasks.id, s.taskId));
      await seedAcceptedResult(db, s.taskId, "host work complete");
      const targetId = crypto.randomUUID();
      await db.insert(projects).values({
        id: targetId,
        slug: `signal-target-${targetId.slice(0, 8)}`,
        accountId: s.accountId,
        repoUrl: "https://github.com/o/advisory",
        defaultBranch: "target-main",
        gitProvider: "github",
      });
      await seedProjectGitToken(db, {
        accountId: s.accountId,
        projectId: targetId,
        plaintext: "target-token",
      });
      await db.execute(sql`alter table agents add column if not exists execution_repo jsonb`);
      await db.execute(sql`alter table agents add column if not exists execution_project_id text`);
      await db.execute(sql`
        update agents set execution_repo = ${JSON.stringify({
          kind: "git",
          projectId: targetId,
          repoUrl: "https://github.com/o/advisory",
          defaultBranch: "target-main",
          gitProvider: "github",
          readOnly: true,
        })}::jsonb, execution_project_id = ${targetId} where id = ${s.worker.id}
      `);

      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      await handleRuntimeSignal(
        identifiedRuntimeSignal({
          type: "CommitDetected",
          executionGeneration: 0,
          spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
          agentId: String(s.worker.id),
          sha: "a".repeat(40),
          branch: "target-main",
          message: "read-only observation",
          changedFiles: [{ path: "foreign.ts", kind: "modified", additions: 1, deletions: 1 }],
        }),
        fakeCtx(rt.runtimeId),
      );
      await handleRuntimeSignal(
        identifiedRuntimeSignal({
          type: "BranchStatus",
          executionGeneration: 0,
          spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
          agentId: String(s.worker.id),
          branch: "target-main",
          baseBranch: "target-main",
          ahead: 1,
          behind: 0,
        }),
        fakeCtx(rt.runtimeId),
      );

      expect(await db.select().from(artifacts).where(eq(artifacts.taskId, s.taskId))).toHaveLength(
        0,
      );
      expect((await db.select().from(tasks).where(eq(tasks.id, s.taskId)))[0]).toMatchObject({
        dirty: false,
      });
      expect(
        (await db.select().from(agents).where(eq(agents.id, s.worker.id)))[0]?.branchStatus,
      ).toBeNull();

      const { handleTaskQuiescence } = await import("@/server/engine/review");
      await seedSubmittedResult(db, s.taskId, "Host task output");
      await handleTaskQuiescence(db, s.taskId);
      expect(
        await readTaskStatus(
          db,
          (await db.select().from(tasks).where(eq(tasks.id, s.taskId)))[0]?.id,
        ),
      ).toBe("review");
      expect(
        vi
          .mocked(runtimeCommands.sendRuntimeCommand)
          .mock.calls.some(([, command]) => command.type === "GitPush"),
      ).toBe(false);
      expect(gitProvider.createGitProviderForProject).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("sets agents.branchStatus to { ahead, behind, base } and triggers agentChanged publish", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "idle", withWorker: false });
      const rt = await createTestRuntime(db, { accountId: s.accountId });
      await connectTestRuntime(db, rt.runtimeId);
      await db.update(projects).set({ forgeRepoId: "7" }).where(eq(projects.id, s.projectId));
      await db
        .update(agents)
        .set({ runtimeId: rt.runtimeId, turnIncarnationId: TEST_SPAWN_INCARNATION_ID })
        .where(eq(agents.id, s.coordinator.id));

      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      await handleRuntimeSignal(
        identifiedRuntimeSignal({
          type: "BranchStatus",
          executionGeneration: 0,
          spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
          agentId: String(s.coordinator.id),
          branch: "b1",
          baseBranch: "main",
          ahead: 3,
          behind: 1,
        }),
        fakeCtx(rt.runtimeId),
      );

      const agentRow = (
        await db.select().from(agents).where(eq(agents.id, s.coordinator.id)).limit(1)
      )[0];
      expect(agentRow?.branchStatus).toMatchObject({ ahead: 3, behind: 1, base: "main" });

      const publishCalls = vi.mocked(userSignals.publishCommittedTaskMutationWithoutPreImage).mock
        .calls;
      expect(publishCalls.length).toBeGreaterThan(0);
      const lastCall = publishCalls[publishCalls.length - 1];
      expect(lastCall?.[1]).toMatchObject({
        taskId: s.taskId,
        signals: [{ tag: "agentChanged" }],
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does NOT write any timeline event for BranchStatus", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "idle", withWorker: false });
      const rt = await createTestRuntime(db, { accountId: s.accountId });
      await connectTestRuntime(db, rt.runtimeId);
      await db.update(projects).set({ forgeRepoId: "7" }).where(eq(projects.id, s.projectId));
      await db
        .update(agents)
        .set({ runtimeId: rt.runtimeId, turnIncarnationId: TEST_SPAWN_INCARNATION_ID })
        .where(eq(agents.id, s.coordinator.id));

      const eventsBefore = await db.select().from(events).where(eq(events.taskId, s.taskId));

      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      await handleRuntimeSignal(
        identifiedRuntimeSignal({
          type: "BranchStatus",
          executionGeneration: 0,
          spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
          agentId: String(s.coordinator.id),
          branch: "b1",
          baseBranch: "main",
          ahead: 0,
          behind: 2,
        }),
        fakeCtx(rt.runtimeId),
      );

      const eventsAfter = await db.select().from(events).where(eq(events.taskId, s.taskId));
      expect(
        (await db.select().from(agents).where(eq(agents.id, s.coordinator.id)))[0]?.branchStatus,
      ).toEqual({ ahead: 0, behind: 2, base: "main" });
      // No new events should have been inserted.
      expect(eventsAfter).toHaveLength(eventsBefore.length);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

// ---------------------------------------------------------------------------
// 4. buildCoordinatorInitialPrompt — gitStatus block
// ---------------------------------------------------------------------------

describe("buildCoordinatorInitialPrompt — gitStatus block", () => {
  it("contains coordinator branch and origin/<defaultBranch> rebase target", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        coordinatorState: "idle",
        withWorker: false,
        taskSlug: "my-feature",
        taskNumber: 42,
      });

      const { buildCoordinatorInitialPrompt } = await import("@/server/engine/lifecycle");
      const prompt = await buildCoordinatorInitialPrompt(db, {
        taskId: s.taskId,
        projectId: s.projectId,
        executionTarget: await hostExecutionTarget(db, s.projectId),
        roleId: s.coordinatorRoleId,
        adapterType: "claude",
      });

      // The stored coordinator branch owns the checkout identity.
      expect(prompt).toContain("Current branch: b1");
      // Rebase target uses origin/<defaultBranch>
      expect(prompt).toContain("origin/main");
      // The gitStatus block label is present
      expect(prompt).toContain("gitStatus:");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rebase target uses the task's custom baseBranch over the project default", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        coordinatorState: "idle",
        withWorker: false,
        taskSlug: "my-feature",
        taskNumber: 42,
      });
      await db.update(tasks).set({ baseBranch: "release-xyz" }).where(eq(tasks.id, s.taskId));

      const { buildCoordinatorInitialPrompt } = await import("@/server/engine/lifecycle");
      const prompt = await buildCoordinatorInitialPrompt(db, {
        taskId: s.taskId,
        projectId: s.projectId,
        executionTarget: await hostExecutionTarget(db, s.projectId),
        roleId: s.coordinatorRoleId,
        adapterType: "claude",
      });

      expect(prompt).toContain("origin/release-xyz");
      expect(prompt).not.toContain("origin/main");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

// ---------------------------------------------------------------------------
// 5. task.snapshot — branchStatus on coordinator agent
// ---------------------------------------------------------------------------

describe("task.snapshot — branchStatus on coordinator agent", () => {
  it("exposes branchStatus on the coordinator agent row after BranchStatus signal", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "idle", withWorker: false });
      const rt = await createTestRuntime(db, { accountId: s.accountId });
      await connectTestRuntime(db, rt.runtimeId);
      await db.update(projects).set({ forgeRepoId: "7" }).where(eq(projects.id, s.projectId));
      await db
        .update(agents)
        .set({ runtimeId: rt.runtimeId })
        .where(eq(agents.id, s.coordinator.id));

      // Write branchStatus directly (mirrors what the BranchStatus signal handler does).
      await db
        .update(agents)
        .set({ branchStatus: { ahead: 2, behind: 0, base: "main" } })
        .where(eq(agents.id, s.coordinator.id));

      const { resolveAgents } = await import("@/server/engine/task-views");
      const agentRows = await resolveAgents(db, s.taskId);
      const coord = agentRows.find((a) => a.wireName === "coordinator");
      expect(coord).toBeDefined();
      expect(coord?.branchStatus).toMatchObject({ ahead: 2, behind: 0, base: "main" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
