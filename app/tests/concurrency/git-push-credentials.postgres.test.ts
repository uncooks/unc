import { credentialAccountTokenRef } from "@/server/app-secrets/credential-accounts";
import { encryptAppSecret } from "@/server/app-secrets";
import { getForgeUserToken } from "@/server/auth/forge-user-token";
import { getForgeTokenMinter } from "@/server/git/forge-token-minter";
import { userCredentialFence } from "@/server/git/user-credential-fence";
import { ulid } from "ulid";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setTestDb } from "@/server/db/client";
import { LOCK_TIMEOUT_CONTENTION_RETRY } from "@/server/db/retry";
import { RowLockBusyError } from "@/server/db/row-lock-busy";
import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import {
  agents,
  accountIntegrations,
  events,
  pendingAgentInputs,
  gitPushRequests,
  projects,
  runtimes,
  taskEffects,
  tasks,
  credentialAccounts,
} from "@/server/db/schema";
import { projectRepoSelection } from "@/server/engine/repo";
import {
  driveGitPush,
  insertGitPushRequest,
  prepareGitPushCredentialRenewal,
  sendGitPushCredentialRenewal,
  settleGitPush,
} from "@/server/engine/git-push-requests";
import {
  resolveGitCredential,
  setGitCredentialResolverForTests,
  type ResolvedGitCredential,
} from "@/server/git/credentials";
import { gitPushCommand, sendRuntimeCommand } from "@/server/runtime/commands";
import { RUNTIME_PROTOCOL_VERSION, serializeControlPlaneMessage } from "@/server/runtime/protocol";
import { requestGitFetch } from "@/server/trpc/routers/task-orchestration";
import { must } from "../helpers/assert";
import { useFakeContentionClock } from "../helpers/contention-clock";
import { lockAccountKeyGenerations } from "@/server/kbs/account-custody";
import { lockRuntimeAuthorityGates } from "@/server/runtime/authority-gate";
import { claimRuntimeAdmissionRow } from "@/server/runtime/runtime-row-lock";
import { taskRouter } from "@/server/trpc/routers/task";
import * as runtimePinning from "@/server/engine/runtime-pinning";
import * as spawnRepair from "@/server/engine/spawn-repair";
import { insertProjectRemote } from "@/server/git/project-remotes";
import {
  scaffoldVerifiedGitTask,
  seedPinnedGithubCredential,
  FIXTURE_GIT_ROUTE,
} from "../helpers/verified-git-execution";
import { scaffoldTask, updateTaskPolicy } from "../helpers/fixtures";
import { createTestRuntime, connectTestRuntime } from "../helpers/runtime-fixtures";
import {
  sealTestSecret,
  seedTestUserCredentialFence,
  TEST_USER_CREDENTIAL_CLIENT_ID,
} from "../helpers/secrets";
import {
  acceptRuntimeCommand,
  runSendBoundary,
  wireEnvelopeOf,
} from "../helpers/runtime-command-mocks";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  instrumentPostgresPool,
  rolledBackSkip,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

vi.mock("@/server/runtime/connection", async (original) => {
  const actual = await original<typeof import("@/server/runtime/connection")>();
  const { currentRuntimeConnectionMock } = await import("../helpers/runtime-connection-mocks");
  return currentRuntimeConnectionMock(actual);
});
vi.mock("@/server/runtime/commands", async (original) => {
  const actual = await original<typeof import("@/server/runtime/commands")>();
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  return { ...actual, sendRuntimeCommand: checkedRuntimeCommandMock() };
});

describePostgres("Git push credential row locking", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let first: PostgresSession;
  let second: PostgresSession;
  let holder: PostgresSession;

  beforeEach(async () => {
    env = await createPostgresTestEnv({ label: "git_push_credentials", schema: { kind: "app" } });
    seed = await env.session("fixture");
    first = await env.session("first credential writer");
    second = await env.session("second credential writer");
    holder = await env.session("push row holder");
    setTestDb(seed.db);
    vi.mocked(sendRuntimeCommand).mockReset();
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      const { assertRuntimeIoOutsideTransaction } = await import("@/server/db/transaction-scope");
      assertRuntimeIoOutsideTransaction(args[1].type);
      await runSendBoundary(args);
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: args[4] ?? "test",
        accepted: true,
      };
    });
  }, 120_000);
  afterEach(async () => {
    setGitCredentialResolverForTests(null);
    setTestDb(null);
    await holder.query("ROLLBACK");
    await env.destroy();
  });

  it.each([
    ["rebase", "release"],
    ["amend", "release"],
    ["rebase", "revoke"],
    ["amend", "revoke"],
    ["rebase", "exhaust"],
    ["amend", "exhaust"],
  ] as const)(
    "retries only %s settlement behind a sibling runtime reconnect (%s)",
    async (operation, outcome) => {
      const { db } = seed;
      const s = await scaffoldVerifiedGitTask(db, { withWorker: false, taskStatus: "running" });
      const { accountId, projectId, taskId, userId } = s;
      const { runtimeId } = await createTestRuntime(db, { accountId });
      const sibling = await createTestRuntime(db, { accountId });
      await connectTestRuntime(db, runtimeId);
      await connectTestRuntime(db, sibling.runtimeId);
      const remote = await db.transaction((tx) =>
        insertProjectRemote(tx, {
          accountId,
          projectId,
          repoUrl: FIXTURE_GIT_ROUTE.repoUrl,
          gitProvider: "github",
          origin: "https://github.com",
          state: "attached",
          forgeRepoId: FIXTURE_GIT_ROUTE.verifiedOwner.repositoryId,
          defaultBranch: "stable/v2",
        }),
      );
      const patId = await seedPinnedGithubCredential(db, accountId, [remote]);
      await updateTaskPolicy(db, taskId, {
        runtimeId,
        kind: operation === "amend" ? "goal" : "regular",
        baseBranch: "main",
      });
      await db.update(tasks).set({ remoteId: remote.id }).where(eq(tasks.id, taskId));
      await db.update(agents).set({ runtimeId }).where(eq(agents.id, s.coordinator.id));
      const caller = taskRouter.createCaller({
        db: first.db,
        session: { user: { id: userId }, session: {} },
      } as never);
      const input = { taskId, projectId, requestId: crypto.randomUUID() };
      const invoke = () =>
        operation === "amend"
          ? caller.amendGoalBase({ ...input, baseBranch: "" })
          : caller.gitRebase(input);
      vi.stubEnv("UNC_TASK_REPOSITORY_EXECUTION", "1");
      const check = vi
        .spyOn(runtimePinning, "checkSelectedBaseBranch")
        .mockResolvedValue({ exists: true });
      const drain = vi
        .spyOn(spawnRepair, "dispatchQueuedInputAfterCommit")
        .mockResolvedValue(undefined);
      const clock = useFakeContentionClock();
      const locked = barrier();
      const release = barrier();
      let handshake: Promise<void> | undefined;
      const accepted: string[] = [];
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        const ack = await acceptRuntimeCommand(...args);
        const command = args[1];
        if (command.type !== "FetchRepo" || !command.branch)
          throw new Error("Expected pinned fetch");
        accepted.push(command.branch);
        handshake = holder.db.transaction(async (tx) => {
          await lockRuntimeAuthorityGates(tx, [sibling.runtimeId], "update", { noWait: true });
          const peer = must(
            await claimRuntimeAdmissionRow(tx, sibling.runtimeId),
            "sibling runtime",
          );
          await lockAccountKeyGenerations(tx, peer.accountId, "update");
          locked.release();
          await release.wait;
        });
        await Promise.race([locked.wait, handshake]);
        return ack;
      });
      if (outcome !== "exhaust")
        clock.sleep.mockImplementationOnce(async () => {
          release.release();
          await handshake;
          if (outcome === "revoke")
            await second.db
              .update(accountIntegrations)
              .set({ coverage: [] })
              .where(eq(accountIntegrations.id, patId));
        });
      try {
        const expected = operation === "amend" ? "stable/v2" : "main";
        if (outcome === "release") {
          await expect(invoke()).resolves.toMatchObject({
            baseBranch: expected,
            rebaseRequested: true,
          });
          await expect(invoke()).resolves.toMatchObject({
            baseBranch: expected,
            rebaseRequested: true,
          });
        } else if (outcome === "exhaust") {
          await expect(invoke()).rejects.toMatchObject({
            code: "CONFLICT",
            message: "busy, try again",
          });
          expect(clock.elapsed()).toBe(LOCK_TIMEOUT_CONTENTION_RETRY.budgetMs);
        } else {
          await expect(invoke()).rejects.toMatchObject({
            code: "PRECONDITION_FAILED",
            message: "Repository access changed; retry the request.",
          });
        }
        expect(clock.sleep).toHaveBeenCalled();
        expect(accepted).toEqual([expected]);
        expect(check).toHaveBeenCalledOnce();
        const count = outcome === "release" ? 1 : 0;
        expect(drain).toHaveBeenCalledTimes(count);
        expect(
          (await db.select().from(events).where(eq(events.taskId, taskId))).filter(
            (row) => row.eventType === "UserChat",
          ),
        ).toHaveLength(count);
        expect(
          await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, taskId)),
        ).toHaveLength(count);
        expect((await db.select().from(tasks).where(eq(tasks.id, taskId)))[0]?.baseBranch).toBe(
          count ? expected : "main",
        );
      } finally {
        release.release();
        await handshake;
        clock.restore();
        check.mockRestore();
        drain.mockRestore();
        vi.unstubAllEnvs();
      }
    },
  );

  async function fixture(frozen: boolean) {
    const s = await scaffoldTask(seed.db, { withWorker: false, coordinatorState: "idle" });
    const instanceId = crypto.randomUUID();
    const { runtimeId } = await createTestRuntime(seed.db, {
      accountId: s.accountId,
    });
    await seed.db
      .update(runtimes)
      .set({
        status: "connected",
        activeConnectionId: `test:${runtimeId}`,
        activeConnectionSeq: 1,
        activeInstanceId: instanceId,
        connectionLeaseAt: new Date(),
      })
      .where(eq(runtimes.id, runtimeId));
    await seed.db.update(projects).set({ forgeRepoId: "7" }).where(eq(projects.id, s.projectId));
    const [project] = await seed.db
      .select(projectRepoSelection())
      .from(projects)
      .where(eq(projects.id, s.projectId));
    if (!project?.repoUrl || !project.defaultBranch) throw new Error("Missing repository");
    const verifiedOwner = {
      provider: "github",
      forgeOrigin: new URL(project.repoUrl).origin,
      repositoryId: "7",
    } as const;
    await seed.db
      .update(agents)
      .set({
        runtimeId,
        executionProjectId: project.id,
        executionRepo: {
          kind: "git",
          projectId: project.id,
          repoUrl: project.repoUrl,
          defaultBranch: project.defaultBranch,
          gitProvider: "github",
          readOnly: false,
          effectiveRepoUrl: project.repoUrl,
          verifiedOwner,
        },
      })
      .where(eq(agents.id, s.coordinator.id));
    const credential = await resolveGitCredential(seed.db, {
      projectId: s.projectId,
      op: "push",
      actor: null,
    });
    const pushId = ulid();
    await seed.db.transaction((tx) =>
      insertGitPushRequest(tx, {
        pushId,
        origin: "auto",
        taskId: s.taskId,
        project,
        coordinator: { id: s.coordinator.id, branchName: "b1" },
        runtimeId,
        ownerEffectId: null,
      }),
    );
    if (frozen)
      await seed.db
        .update(gitPushRequests)
        .set({
          state: "running",
          sendAttempts: 1,
          dispatchInstanceId: instanceId,
          command: gitPushCommand(String(s.coordinator.id), project.repoUrl, credential, "b1", {
            pushId,
            prePushHookTimeoutSecs: 600,
            verifiedOwner,
          }),
        })
        .where(eq(gitPushRequests.id, pushId));
    return { ...s, runtimeId, pushId, credential, renewalId: crypto.randomUUID() };
  }

  it("admits one link replacement under concurrent original terminal reports after takeover", async () => {
    const f = await fixture(true);
    const effectId = ulid();
    await seed.db.insert(taskEffects).values({
      id: effectId,
      taskId: f.taskId,
      originCycle: 1,
      effectKind: "git_push",
      target: f.pushId,
      payload: { pushId: f.pushId },
    });
    await seed.db
      .update(gitPushRequests)
      .set({
        ownerEffectId: effectId,
        linkChangePending: true,
        state: "awaiting_result",
        dispatchInstanceId: "original-process",
      })
      .where(eq(gitPushRequests.id, f.pushId));
    await seed.db
      .update(runtimes)
      .set({ activeInstanceId: "new-process" })
      .where(eq(runtimes.id, f.runtimeId));
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM git_push_requests WHERE id=$1 FOR UPDATE", [f.pushId]);
    const a = settleGitPush(first.db, {
      pushId: f.pushId,
      runtimeId: f.runtimeId,
      outcome: { state: "failed", error: "original terminal failure" },
    });
    expect(await env.waitUntilBlocked(first)).toContain(holder.pid);
    const b = settleGitPush(second.db, {
      pushId: f.pushId,
      runtimeId: f.runtimeId,
      outcome: { state: "failed", error: "original terminal failure" },
    });
    expect(await env.waitUntilBlocked(second)).toContain(first.pid);
    await holder.query("COMMIT");
    const results = await Promise.all([a, b]);
    expect(results.filter((result) => result.settled)).toHaveLength(1);
    const rows = await seed.db.select().from(gitPushRequests);
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.id === f.pushId)).toMatchObject({
      state: "failed",
      error: "original terminal failure",
    });
    expect(rows.find((r) => r.credentialReissueOf === f.pushId)).toMatchObject({
      state: "dispatching",
      credentialReissueReason: "link_changed",
    });
  });

  it("honors the original terminal report ahead of a queued deadline release", async () => {
    const f = await fixture(true);
    const token = ulid();
    await seed.db
      .update(gitPushRequests)
      .set({
        state: "awaiting_result",
        linkChangePending: true,
        dispatchInstanceId: "original-process",
        deadlineClaimToken: token,
        deadlineAt: new Date(Date.now() - 1000),
      })
      .where(eq(gitPushRequests.id, f.pushId));
    await seed.db
      .update(runtimes)
      .set({ activeInstanceId: "replacement-process" })
      .where(eq(runtimes.id, f.runtimeId));
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM git_push_requests WHERE id=$1 FOR UPDATE", [f.pushId]);
    const terminal = settleGitPush(first.db, {
      pushId: f.pushId,
      runtimeId: f.runtimeId,
      outcome: { state: "succeeded", headSha: "a".repeat(40) },
    });
    expect(await env.waitUntilBlocked(first)).toContain(holder.pid);
    const deadline = settleGitPush(second.db, {
      pushId: f.pushId,
      deadlineClaimToken: token,
      outcome: { state: "failed", error: "deadline" },
    });
    expect(await env.waitUntilBlocked(second)).toContain(first.pid);
    await holder.query("COMMIT");
    expect(await terminal).toMatchObject({ settled: true });
    expect(await deadline).toMatchObject({ settled: false });
    expect(await seed.db.select().from(gitPushRequests)).toMatchObject([
      { state: "succeeded", headSha: "a".repeat(40) },
    ]);
  });

  it("consumes one replacement budget under concurrent terminal user-auth reports", async () => {
    const f = await fixture(true);
    const effectId = ulid();
    await seed.db.insert(taskEffects).values({
      id: effectId,
      taskId: f.taskId,
      originCycle: 1,
      effectKind: "git_push",
      target: f.pushId,
      payload: { pushId: f.pushId },
    });
    await seed.db
      .update(gitPushRequests)
      .set({ ownerEffectId: effectId, credentialPrincipal: "user:link" })
      .where(eq(gitPushRequests.id, f.pushId));
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM git_push_requests WHERE id=$1 FOR UPDATE", [f.pushId]);
    const input = {
      pushId: f.pushId,
      outcome: {
        state: "failed" as const,
        error: "unauthorized",
        errorClass: "auth_rejected" as const,
      },
    };
    const a = settleGitPush(first.db, input);
    expect(await env.waitUntilBlocked(first)).toContain(holder.pid);
    const b = settleGitPush(second.db, input);
    expect(await env.waitUntilBlocked(second)).toContain(first.pid);
    await holder.query("COMMIT");
    const results = await Promise.all([a, b]);
    expect(results.filter((r) => r.settled)).toHaveLength(1);
    const rows = await env.readCommitted<{ id: string; credential_reissue_of: string | null }>(
      "SELECT id, credential_reissue_of FROM git_push_requests WHERE task_id=$1",
      [f.taskId],
    );
    expect(rows).toHaveLength(2);
    expect(rows.filter((row) => row.credential_reissue_of === f.pushId)).toHaveLength(1);
  });

  it("waits for owner retirement and releases the active slot without a replacement", async () => {
    const f = await fixture(true);
    const effectId = ulid();
    await seed.db.insert(taskEffects).values({
      id: effectId,
      taskId: f.taskId,
      originCycle: 1,
      effectKind: "git_push",
      target: f.pushId,
      payload: { pushId: f.pushId },
    });
    await seed.db
      .update(gitPushRequests)
      .set({ ownerEffectId: effectId, credentialPrincipal: "user:link" })
      .where(eq(gitPushRequests.id, f.pushId));
    await holder.query("BEGIN");
    await holder.query("UPDATE task_effects SET state='dead' WHERE id=$1", [effectId]);
    const settlement = settleGitPush(first.db, {
      pushId: f.pushId,
      outcome: { state: "failed", error: "unauthorized", errorClass: "auth_rejected" },
    });
    expect(await env.waitUntilBlocked(first)).toContain(holder.pid);
    await holder.query("COMMIT");
    expect(await settlement).toMatchObject({ settled: true });
    const rows = await seed.db.select().from(gitPushRequests);
    expect(rows).toMatchObject([{ id: f.pushId, state: "failed" }]);
    const row = rows[0];
    if (!row) throw new Error("Missing terminal push");
    const [project] = await seed.db
      .select(projectRepoSelection())
      .from(projects)
      .where(eq(projects.id, f.projectId));
    if (!project) throw new Error("Missing project");
    expect(
      await seed.db.transaction((tx) =>
        insertGitPushRequest(tx, {
          pushId: ulid(),
          origin: "manual",
          taskId: f.taskId,
          project,
          coordinator: { id: f.coordinator.id, branchName: row.branch },
          runtimeId: f.runtimeId,
          ownerEffectId: null,
        }),
      ),
    ).toBe("inserted");
  });

  it("refuses a frozen credential after a concurrent unlink commits", async () => {
    const f = await fixture(true);
    const userFence = await seedTestUserCredentialFence(seed.db, f.userId);
    await seed.db
      .update(gitPushRequests)
      .set({
        state: "dispatching",
        credentialPrincipal: "user:link",
        credentialUserFence: userFence,
      })
      .where(eq(gitPushRequests.id, f.pushId));
    const [before] = await seed.db
      .select()
      .from(gitPushRequests)
      .where(eq(gitPushRequests.id, f.pushId));
    await holder.query("BEGIN");
    await holder.query("DELETE FROM credential_accounts WHERE id='link'");
    const drive = driveGitPush(first.db, f.pushId, { credential: { kind: "token" } });
    try {
      expect(await env.waitUntilBlocked(first)).toContain(holder.pid);
    } finally {
      await holder.query("COMMIT");
    }
    await drive;
    const [after] = await seed.db
      .select()
      .from(gitPushRequests)
      .where(eq(gitPushRequests.id, f.pushId));
    expect(after).toMatchObject({
      state: "awaiting_result",
      linkChangePending: true,
      command: before?.command,
    });
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
    expect(await seed.db.select().from(credentialAccounts)).toEqual([]);
  });

  it("coalesces rejected-version refresh for concurrent candidates of one auth replacement", async () => {
    const f = await fixture(true);
    await seedTestUserCredentialFence(seed.db, f.userId);
    await seed.db
      .update(credentialAccounts)
      .set({
        refreshToken: encryptAppSecret(
          credentialAccountTokenRef("refresh_token_ciphertext", {
            userId: f.userId,
            providerId: "github",
            accountId: "42",
          }),
          "R0",
        ),
        accessTokenExpiresAt: new Date(Date.now() + 3600_000),
      })
      .where(eq(credentialAccounts.id, "link"));
    const [link] = await seed.db
      .select()
      .from(credentialAccounts)
      .where(eq(credentialAccounts.id, "link"));
    if (!link) throw new Error("Missing rejected link");
    const rejected = userCredentialFence(link);
    const effectId = ulid();
    await seed.db.insert(taskEffects).values({
      id: effectId,
      taskId: f.taskId,
      originCycle: 1,
      effectKind: "git_push",
      target: f.pushId,
      payload: { pushId: f.pushId },
    });
    await seed.db
      .update(gitPushRequests)
      .set({
        ownerEffectId: effectId,
        credentialPrincipal: "user:link",
        credentialUserFence: rejected,
      })
      .where(eq(gitPushRequests.id, f.pushId));
    await settleGitPush(seed.db, {
      pushId: f.pushId,
      outcome: { state: "failed", error: "unauthorized", errorClass: "auth_rejected" },
    });
    const [child] = await seed.db
      .select()
      .from(gitPushRequests)
      .where(eq(gitPushRequests.credentialReissueOf, f.pushId));
    if (!child) throw new Error("Missing auth replacement");
    const requested = barrier();
    const mayReply = barrier();
    const minter = getForgeTokenMinter();
    const client = vi
      .spyOn(minter, "resolveOAuthClient")
      .mockResolvedValue({ provider: "github", clientId: TEST_USER_CREDENTIAL_CLIENT_ID });
    const refresh = vi
      .spyOn(minter, "refreshOAuthToken")
      .mockImplementation(async ({ refreshToken }) => {
        expect(refreshToken).toBe("R0");
        requested.release();
        await mayReply.wait;
        return {
          clientId: TEST_USER_CREDENTIAL_CLIENT_ID,
          accessToken: "coalesced-user-access-A1",
          refreshToken: "R1",
          accessTokenExpiresAt: new Date(Date.now() + 3600_000),
          refreshTokenExpiresAt: null,
          scope: null,
        };
      });
    setGitCredentialResolverForTests(async (db, request) => {
      expect(request).toMatchObject({ fresh: true, rejectedUserCredential: rejected });
      const token = await getForgeUserToken(db, f.userId, "github", {
        fresh: request.fresh,
        replaces: request.rejectedUserCredential,
        minter,
      });
      const envelope = await sealTestSecret(
        db,
        f.accountId,
        token.accessToken,
        f.credential.envelope.bind,
      );
      return {
        ...f.credential,
        envelope: envelope.envelope,
        principal: "user:link",
        userFence: token.userFence,
        expiresAt: token.expiresAt,
      };
    });
    try {
      const a = driveGitPush(first.db, child.id, { credential: { kind: "token" } });
      await requested.wait;
      const b = driveGitPush(second.db, child.id, { credential: { kind: "token" } });
      try {
        expect(await env.waitUntilBlocked(second)).toContain(first.pid);
      } finally {
        mayReply.release();
      }
      await Promise.all([a, b]);
      expect(refresh).toHaveBeenCalledTimes(1);
      const [stored] = await seed.db
        .select()
        .from(gitPushRequests)
        .where(eq(gitPushRequests.id, child.id));
      const [current] = await seed.db
        .select()
        .from(credentialAccounts)
        .where(eq(credentialAccounts.id, "link"));
      if (!current) throw new Error("Missing refreshed link");
      expect(stored?.credentialUserFence).toEqual(userCredentialFence(current));
      expect(stored?.credentialUserFence).not.toEqual(rejected);
      const sends = vi.mocked(sendRuntimeCommand).mock.calls;
      expect(sends.length).toBeGreaterThan(0);
      for (const [, command] of sends) expect(command).toEqual(stored?.command);
      expect(JSON.stringify(stored)).not.toContain("coalesced-user-access-A1");
    } finally {
      mayReply.release();
      client.mockRestore();
      refresh.mockRestore();
    }
  });

  it("serializes concurrent copies of one renewal id and stores one reply", async () => {
    const f = await fixture(true);
    const replacement = await sealTestSecret(
      seed.db,
      f.accountId,
      "renewal-winner",
      f.credential.envelope.bind,
    );
    const resolver = vi.fn(() =>
      Promise.resolve({
        ...f.credential,
        envelope: replacement.envelope,
        expiresAt: new Date(Date.now() + 60_000),
      }),
    );
    setGitCredentialResolverForTests(resolver);
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM git_push_requests WHERE id = $1 FOR UPDATE", [f.pushId]);
    const a = first.db.transaction((tx) => prepareGitPushCredentialRenewal(tx, f));
    await env.waitUntilBlocked(first);
    const b = second.db.transaction((tx) => prepareGitPushCredentialRenewal(tx, f));
    await env.waitUntilBlockedBy([first, second], holder);
    await holder.query("COMMIT");
    const [one, two] = await Promise.all([a, b]);
    expect(one).toBe(true);
    expect(two).toEqual(one);
    expect(resolver).not.toHaveBeenCalled();
    await sendGitPushCredentialRenewal(first.db, f);
    await sendGitPushCredentialRenewal(second.db, f);
    expect(resolver).toHaveBeenCalledTimes(1);
    const [stored] = await env.readCommitted<{
      renewal_command: typeof gitPushRequests.$inferSelect.renewalCommand;
      renewal_request_id: string;
    }>("SELECT renewal_command, renewal_request_id FROM git_push_requests WHERE id = $1", [
      f.pushId,
    ]);
    expect(stored?.renewal_request_id).toBe(f.renewalId);
    expect(stored?.renewal_command?.body).toMatchObject({ gitToken: replacement.envelope });
  });

  it("stores one winning reply when two post-commit resolutions wait on the intent row", async () => {
    const f = await fixture(true);
    await seed.db.transaction((tx) => prepareGitPushCredentialRenewal(tx, f));
    const aToken = await sealTestSecret(
      seed.db,
      f.accountId,
      "candidate-a",
      f.credential.envelope.bind,
    );
    const bToken = await sealTestSecret(
      seed.db,
      f.accountId,
      "candidate-b",
      f.credential.envelope.bind,
    );
    const resolver = vi
      .fn()
      .mockResolvedValueOnce({ ...f.credential, envelope: aToken.envelope })
      .mockResolvedValueOnce({ ...f.credential, envelope: bToken.envelope });
    setGitCredentialResolverForTests(resolver);
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM git_push_requests WHERE id = $1 FOR UPDATE", [f.pushId]);
    const a = sendGitPushCredentialRenewal(first.db, f);
    await env.waitUntilBlocked(first);
    const b = sendGitPushCredentialRenewal(second.db, f);
    await env.waitUntilBlockedBy([first, second], holder);
    await holder.query("COMMIT");
    await Promise.all([a, b]);
    expect(resolver).toHaveBeenCalledTimes(2);
    const commands = vi.mocked(sendRuntimeCommand).mock.calls.map((args) => args[1]);
    expect(commands).toHaveLength(2);
    expect(commands[0]).toEqual(commands[1]);
    const [stored] = await env.readCommitted<{
      renewal_command: typeof gitPushRequests.$inferSelect.renewalCommand;
    }>("SELECT renewal_command FROM git_push_requests WHERE id=$1", [f.pushId]);
    expect(commands[0]).toEqual(stored?.renewal_command?.body);
  });

  it("does not prepare or send a renewal that loses to settlement", async () => {
    const f = await fixture(true);
    const entered = barrier();
    const commit = barrier();
    const settlement = holder.db.transaction(async (tx) => {
      await settleGitPush(
        holder.db,
        { pushId: f.pushId, outcome: { state: "succeeded", headSha: "a".repeat(40) } },
        tx,
      );
      entered.release();
      await commit.wait;
    });
    try {
      await entered.wait;
      const renewal = first.db.transaction((tx) => prepareGitPushCredentialRenewal(tx, f));
      expect(await env.waitUntilBlocked(first)).toContain(holder.pid);
      commit.release();
      await settlement;
      await expect(renewal).resolves.toBe(false);
      await sendGitPushCredentialRenewal(second.db, f);
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
      const [stored] = await env.readCommitted<{
        state: string;
        renewal_command: typeof gitPushRequests.$inferSelect.renewalCommand;
      }>("SELECT state, renewal_command FROM git_push_requests WHERE id = $1", [f.pushId]);
      expect(stored).toEqual({ state: "succeeded", renewal_command: null });
    } finally {
      commit.release();
      await settlement;
    }
  });

  it("rechecks settlement under the dispatch lock for an already prepared reply", async () => {
    const f = await fixture(true);
    await first.db.transaction((tx) => prepareGitPushCredentialRenewal(tx, f));
    await sendGitPushCredentialRenewal(first.db, f);
    vi.mocked(sendRuntimeCommand).mockClear();
    const entered = barrier();
    const commit = barrier();
    const retrying = barrier();
    const retry = barrier();
    const clock = useFakeContentionClock();
    clock.sleep.mockImplementationOnce(() => {
      retrying.release();
      return retry.wait;
    });
    const observed = instrumentPostgresPool(second.db.$client);
    const settlement = holder.db.transaction(async (tx) => {
      await settleGitPush(
        holder.db,
        { pushId: f.pushId, outcome: { state: "succeeded", headSha: "a".repeat(40) } },
        tx,
      );
      entered.release();
      await commit.wait;
    });
    let delivery: Promise<void> | undefined;
    let dispatches = 0;
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      await runSendBoundary(args, () => {
        dispatches += 1;
      });
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: args[4] ?? "test",
        accepted: true,
      };
    });
    try {
      await entered.wait;
      observed.start();
      const pending = (delivery = sendGitPushCredentialRenewal(second.db, f));
      await Promise.race([
        retrying.wait,
        pending.then(() => {
          throw new Error("renewal completed before the fence retried");
        }),
      ]);
      expect(
        rolledBackSkip(observed.queries, (sql) => /from "tasks".*for no key update/i.test(sql)),
      ).toBeDefined();
      expect(observed.queries.filter((q) => q.errorCode !== undefined)).toEqual([]);
      commit.release();
      await settlement;
      retry.release();
      await expect(pending).rejects.toThrow("push is no longer awaiting this credential");
      expect(dispatches).toBe(0);
      expect(observed.queries.filter((q) => q.errorCode !== undefined)).toEqual([]);
    } finally {
      commit.release();
      retry.release();
      await settlement;
      await Promise.allSettled([delivery]);
      clock.restore();
      observed.restore();
    }
  });

  it("freezes one candidate under two first drives and sends identical bytes", async () => {
    const f = await fixture(false);
    const replacement = await sealTestSecret(
      seed.db,
      f.accountId,
      "competing-token",
      f.credential.envelope.bind,
    );
    const other = {
      ...f.credential,
      envelope: replacement.envelope,
      expiresAt: new Date(Date.now() + 60_000),
    };
    const resolver = vi
      .fn<() => Promise<ResolvedGitCredential>>(() => Promise.resolve(other))
      .mockResolvedValueOnce(f.credential);
    setGitCredentialResolverForTests(resolver);
    const ack = barrier();
    const sent: Parameters<typeof sendRuntimeCommand>[1][] = [];
    const ids: (string | undefined)[] = [];
    const wireBytes: string[] = [];
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      await runSendBoundary(args, () => {
        sent.push(args[1]);
        ids.push(args[4]);
        wireBytes.push(serializeControlPlaneMessage(wireEnvelopeOf(args)));
      });
      if (sent.length === 2) ack.release();
      await ack.wait;
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: args[4] ?? "test",
        accepted: true,
        result: { pushId: f.pushId, started: true },
      };
    });
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM git_push_requests WHERE id = $1 FOR UPDATE", [f.pushId]);
    const a = driveGitPush(first.db, f.pushId, { credential: { kind: "token" } });
    await env.waitUntilBlocked(first);
    const b = driveGitPush(second.db, f.pushId, { credential: { kind: "token" } });
    try {
      await env.waitUntilBlockedBy([first, second], holder);
      expect(resolver).toHaveBeenCalledTimes(2);
      await holder.query("COMMIT");
      await Promise.all([a, b]);
      expect(sent).toHaveLength(2);
      expect(wireBytes[0]).toBe(wireBytes[1]);
      expect(sent[0]).toEqual(sent[1]);
      expect(ids).toEqual([f.pushId, f.pushId]);
      const [stored] = await env.readCommitted<{
        command: typeof gitPushRequests.$inferSelect.command;
        send_attempts: number;
        credential_expires_at: Date | null;
      }>(
        "SELECT command, send_attempts, credential_expires_at FROM git_push_requests WHERE id = $1",
        [f.pushId],
      );
      expect(stored?.command).toEqual(sent[0]);
      expect(stored?.send_attempts).toBe(2);
      expect(stored?.credential_expires_at).toBeNull();
    } finally {
      ack.release();
      await holder.query("ROLLBACK");
      await Promise.allSettled([a, b]);
    }
  });

  it.each(["releases before retry", "outlasts the budget"] as const)(
    "fetches through a fresh repo fence or reports busy without driver errors when the project holder %s",
    async (mode) => {
      const f = await fixture(false);
      const [project] = await seed.db
        .select(projectRepoSelection())
        .from(projects)
        .where(eq(projects.id, f.projectId));
      const [task] = await seed.db.select().from(tasks).where(eq(tasks.id, f.taskId));
      const context = {
        project: must(project, "missing project"),
        task: must(task, "missing task"),
      };
      // Load the provider after the runtime connection mock resolves its module graph.
      const { RuntimeGitProvider } = await import("@/server/git/provider");
      const probe = vi
        .spyOn(RuntimeGitProvider.prototype, "probe")
        .mockResolvedValue({ gitProvider: "github", defaultBranch: "main", repoId: "7" });
      const retrying = barrier();
      const retry = barrier();
      const clock = useFakeContentionClock();
      if (mode === "releases before retry") {
        clock.sleep.mockImplementationOnce(() => {
          retrying.release();
          return retry.wait;
        });
      }
      const observed = instrumentPostgresPool(first.db.$client);
      let fetches = 0;
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        expect(args[1].type).toBe("FetchRepo");
        await runSendBoundary(args, () => {
          fetches += 1;
        });
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: args[4] ?? "test",
          accepted: true,
        };
      });
      let fetching: Promise<void> | undefined;
      try {
        await holder.query("BEGIN");
        await holder.query("SELECT id FROM projects WHERE id = $1 FOR NO KEY UPDATE", [
          f.projectId,
        ]);
        observed.start();
        const request = (fetching = requestGitFetch(first.db, context));
        const drained = Promise.allSettled([request]);
        if (mode === "releases before retry") {
          await Promise.race([
            retrying.wait,
            request.then(() => {
              throw new Error("fetch completed before the fence retried");
            }),
          ]);
        } else {
          await expect(request).rejects.toBeInstanceOf(UnsentDispatchContentionError);
          await expect(request).rejects.toMatchObject({
            message: "busy, try again",
            site: "project row",
            contentionKind: "55P03",
            cause: { name: RowLockBusyError.name, code: "55P03" },
          });
          expect(clock.elapsed()).toBe(LOCK_TIMEOUT_CONTENTION_RETRY.budgetMs);
        }
        const projectClaim = (sql: string) => /from "projects".*for share skip locked/i.test(sql);
        const failed = must(
          rolledBackSkip(observed.queries, projectClaim),
          "missing repo rollback",
        );
        expect(observed.queries.filter((q) => q.errorCode !== undefined)).toEqual([]);
        expect(fetches).toBe(0);
        await holder.query("ROLLBACK");
        retry.release();
        await drained;
        if (mode === "releases before retry") {
          await request;
          expect(fetches).toBe(1);
          const next = must(
            observed.queries.find((q) => projectClaim(q.sql) && q.rowCount === 1),
            "missing successful repo claim",
          );
          expect(next.transaction).not.toBe(failed.transaction);
          expect(
            observed.queries.some((q) => q.kind === "commit" && q.transaction === next.transaction),
          ).toBe(true);
        } else {
          expect(fetches).toBe(0);
        }
        expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
        expect(observed.queries.filter((q) => q.errorCode !== undefined)).toEqual([]);
      } finally {
        await holder.query("ROLLBACK");
        retry.release();
        await Promise.allSettled([fetching]);
        clock.restore();
        observed.restore();
        probe.mockRestore();
      }
    },
  );
});
