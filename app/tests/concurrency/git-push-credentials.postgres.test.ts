import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { removalPending, requestAgentDataRemoval } from "@/server/engine/agent-data-removal";
import { removalHeld } from "@/server/engine/agent-data-removal-dispatch";
import { ulid } from "ulid";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { setTestDb } from "@/server/db/client";
import { LOCK_TIMEOUT_CONTENTION_RETRY } from "@/server/db/retry";
import { RowLockBusyError } from "@/server/db/row-lock-busy";
import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import {
  agents,
  artifacts,
  accountIntegrations,
  events,
  pendingAgentInputs,
  gitPushRequests,
  projectBranchRules,
  projects,
  runtimes,
  taskEffects,
  tasks,
  credentialAccounts,
} from "@/server/db/schema";
import {
  deferUntilGitPushSettles,
  driveGitPush,
  insertGitPushRequest,
  pinnedFence,
  prepareGitPushCredentialRenewal,
  sendGitPushCredentialRenewal,
  settleGitPush,
} from "@/server/engine/git-push-requests";
import { commitResultSubmission } from "@/server/engine/results/submission";
import { gitPushCommand, sendRuntimeCommand } from "@/server/runtime/commands";
import * as commands from "@/server/runtime/commands";
import { registerStubRuntimeSocket } from "@/server/runtime/connection";
import * as remoteCredentials from "@/server/git/remote-credentials";
import * as dispatchLease from "@/server/db/provider-dispatch-lease";
import { resolvedCredentialIdentity } from "@/server/git/credential-identity";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { requestGitFetch } from "@/server/trpc/routers/task-orchestration";
import type { TaskEffectRow } from "@/server/task-state/effects/claim";
import type { Tx } from "@/server/task-state/tx";
import { must } from "../helpers/assert";
import { heldDelivery, holdLocks } from "../helpers/postgres-lock-probes";
import { publicationCommandKind, publicationForge } from "../helpers/publication-forge";
import {
  contentionAccounting,
  contentionRetryTime,
  observeShortLockTimeout,
} from "../helpers/postgres-task-state";
import { useFakeContentionClock } from "../helpers/contention-clock";
import { lockAccountKeyGenerations } from "@/server/kbs/account-custody";
import { lockRuntimeAuthorityGates } from "@/server/runtime/authority-gate";
import { claimRuntimeAdmissionRow } from "@/server/runtime/runtime-row-lock";
import { taskRouter } from "@/server/trpc/routers/task";
import * as runtimePinning from "@/server/engine/runtime-pinning";
import * as spawnRepair from "@/server/engine/spawn-repair";
import { lockRemoteCoverage, requireRemoteSelection } from "@/server/git/remote-connection";
import { assertSelectedRemoteBranchRules } from "@/server/git/remote-branch-rules";
import { GitProviderError, SignedCommitsRequiredError } from "@/server/git/errors";
import { replaceVerifiedPatSlot, setGitPatAccess } from "@/server/git/pat-lifecycle";
import { RepoNotReadyError } from "@/server/git/repo-not-ready";
import { lockAccountDeletionAuthority } from "@/server/db/account-deletion-authority";
import { insertProjectRemote } from "@/server/git/project-remotes";
import {
  scaffoldVerifiedGitTask,
  seedPinnedGithubCredential,
  seedVerifiedGitCoordinator,
  FIXTURE_GIT_ROUTE,
} from "../helpers/verified-git-execution";
import { buildMcpSession, mcpTaskState, scaffoldTask, updateTaskPolicy } from "../helpers/fixtures";
import { mcpSetTaskProgress } from "@/server/engine/goal-tools";
import { resolveTaskState } from "@/server/task-state/resolve";
import { deferredPostCommitWork } from "@/server/task-state/effects/deferred-dispatch";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { executeDispatchPolicy } from "@/server/runtime/dispatch-policy-registry";
import { authorityForRuntime } from "@/server/runtime/connection";
import { createTestRuntime, connectTestRuntime } from "../helpers/runtime-fixtures";
import { sealTestSecret, seedTestUserCredentialFence } from "../helpers/secrets";
import {
  acceptRuntimeCommand,
  checkedSpyOn,
  runSendBoundary,
} from "../helpers/runtime-command-mocks";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  gateBeforeCommit,
  instrumentPostgresPool,
  rolledBackSkip,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

vi.mock("@/server/runtime/commands", { spy: true });

describePostgres("Git push credential row locking", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let first: PostgresSession;
  let second: PostgresSession;
  let holder: PostgresSession;

  async function connect(runtimeId: string) {
    const session = registerStubRuntimeSocket(runtimeId, [
      "pinned-lineage-v1",
      "pinned-publication-v1",
      "repository-bound-reads-v1",
    ]);
    await connectTestRuntime(seed.db, runtimeId, { session });
  }

  beforeEach(async () => {
    env = await createPostgresTestEnv({ label: "git_push_credentials", schema: { kind: "app" } });
    seed = await env.session("fixture");
    first = await env.session("first credential writer");
    second = await env.session("second credential writer");
    holder = await env.session("push row holder");
    setTestDb(seed.db);
    checkedSpyOn(commands, "sendRuntimeCommand")
      .mockReset()
      .mockImplementation(async (...args) => {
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
    vi.restoreAllMocks();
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
      const s = await scaffoldTask(db, {
        repository: false,
        withWorker: false,
        taskStatus: "running",
      });
      const { accountId, projectId, taskId, userId } = s;
      const { runtimeId } = await createTestRuntime(db, { accountId });
      const sibling = await createTestRuntime(db, { accountId });
      await connect(runtimeId);
      await connect(sibling.runtimeId);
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
      await seedVerifiedGitCoordinator(db, s);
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
      }
    },
  );

  async function fixture(
    frozen: boolean,
    withPushOwner = false,
    options: { accountId?: string; userId?: string; branch?: string } = {},
  ) {
    const { branch = "b1", ...owner } = options;
    const s = await scaffoldVerifiedGitTask(seed.db, {
      withWorker: false,
      coordinatorState: "idle",
      ...owner,
    });
    const instanceId = crypto.randomUUID();
    const { runtimeId } = await createTestRuntime(seed.db, {
      accountId: s.accountId,
    });
    await connect(runtimeId);
    await seed.db
      .update(runtimes)
      .set({ activeInstanceId: instanceId })
      .where(eq(runtimes.id, runtimeId));
    await seed.db
      .update(agents)
      .set({ runtimeId, turnIncarnationId: crypto.randomUUID(), branchName: branch })
      .where(eq(agents.id, s.coordinator.id));
    await updateTaskPolicy(seed.db, s.taskId, { runtimeId });
    const [project] = await seed.db.select().from(projects).where(eq(projects.id, s.projectId));
    if (!project) throw new Error("Missing project");
    const [task] = await seed.db.select().from(tasks).where(eq(tasks.id, s.taskId));
    if (!task?.remoteId) throw new Error("Missing exact task pin");
    const ref = {
      accountId: s.accountId,
      projectId: s.projectId,
      remoteId: task.remoteId,
    };
    const { credential } = await remoteCredentials.prepareRemoteCredential(seed.db, ref, "push");
    const pushId = ulid();
    const ownerEffectId = withPushOwner ? ulid() : null;
    if (ownerEffectId) {
      await seed.db.insert(taskEffects).values({
        id: ownerEffectId,
        taskId: s.taskId,
        originCycle: 1,
        effectKind: "git_push",
        target: pushId,
        payload: { pushId },
      });
    }
    expect(
      await seed.db.transaction((tx) =>
        insertGitPushRequest(tx, {
          pushId,
          origin: "auto",
          taskId: s.taskId,
          project,
          coordinator: { id: s.coordinator.id, branchName: branch },
          runtimeId,
          ownerEffectId,
        }),
      ),
    ).toBe("inserted");
    if (frozen) {
      const [row] = await seed.db
        .select()
        .from(gitPushRequests)
        .where(eq(gitPushRequests.id, pushId));
      const pin = must(pinnedFence(must(row, "missing push row")), "missing push fence");
      await seed.db
        .update(gitPushRequests)
        .set({
          state: "running",
          sendAttempts: 1,
          dispatchInstanceId: instanceId,
          credentialPrincipal: credential.principal,
          credentialIdentity: resolvedCredentialIdentity(credential),
          command: gitPushCommand(
            String(s.coordinator.id),
            FIXTURE_GIT_ROUTE.repoUrl,
            credential,
            branch,
            {
              pushId,
              prePushHookTimeoutSecs: 600,
              verifiedOwner: pin.checkout.verifiedOwner,
              pinned: {
                taskId: s.taskId,
                worktreePath: pin.checkout.worktreePath,
                expectedExecutionGeneration: pin.checkout.expectedExecutionGeneration,
                expectedSpawnIncarnationId: pin.checkout.expectedSpawnIncarnationId,
              },
            },
          ),
        })
        .where(eq(gitPushRequests.id, pushId));
    }
    return {
      ...s,
      ...ref,
      project,
      branch,
      runtimeId,
      pushId,
      credential,
      report: {
        runtimeId,
        authenticatedReport: { branch },
      },
      renewalId: crypto.randomUUID(),
    };
  }

  function recordSends() {
    const sent: string[] = [];
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      const command = args[1];
      if (command.type !== "GitPush") throw new Error("Expected a push");
      await runSendBoundary(args, () => {
        sent.push(command.pushId);
      });
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: args[4] ?? "test",
        accepted: true,
        result: { pushId: command.pushId, started: true },
      };
    });
    return sent;
  }

  /** Start this push and stop inside its send fence, with every owner lock taken. */
  function pushHeldInFence(session: PostgresSession, pushId: string) {
    const reached = barrier();
    const release = barrier();
    const pushing = driveGitPush(session.db, pushId, {
      credential: { kind: "token" },
      lockOwners: async () => {
        reached.release();
        await release.wait;
      },
    });
    const drained = Promise.allSettled([pushing]);
    return {
      ready: Promise.race([
        reached.wait,
        pushing.then((row) => {
          throw new Error(`push settled before its fence: ${row?.state}/${row?.error}`);
        }),
      ]),
      end: async () => {
        release.release();
        await drained;
        return pushing;
      },
    };
  }

  const ruleRows = (remoteId: string) =>
    env.readCommitted<{ branch: string; requires_signed_commits: boolean | null }>(
      "SELECT branch, requires_signed_commits FROM project_branch_rules WHERE remote_id = $1",
      [remoteId],
    );

  it("counts and sends a push while deliveries of its repository overlap", async () => {
    const f = await fixture(false, true);
    const sent = recordSends();
    const delivery = heldDelivery(holder, f);
    try {
      await delivery.ready;
      expect(
        await driveGitPush(first.db, f.pushId, { credential: { kind: "token" } }),
      ).toMatchObject({ state: "running", sendAttempts: 1 });
      expect(sent).toEqual([f.pushId]);
    } finally {
      await delivery.end();
    }
    expect(await ruleRows(f.remoteId)).toEqual([]);
  });

  it.each([
    ["reservation", "no row"],
    ["reservation", "a row"],
    ["settlement", "a row"],
  ] as const)(
    "a signing rule %s waits for an in-flight push with %s, and the next push is refused",
    async (stage, existing) => {
      const f = await fixture(false, true);
      const sent = recordSends();
      if (existing === "a row" && stage === "reservation")
        await seed.db.insert(projectBranchRules).values({
          remoteId: f.remoteId,
          projectId: f.projectId,
          repoUrl: FIXTURE_GIT_ROUTE.repoUrl,
          gitProvider: "github",
          branch: "main",
          requiresSignedCommits: false,
          checkedAt: new Date(),
        });
      const { anchor } = await requireRemoteSelection(seed.db, f);
      const reading = barrier();
      const answer = barrier();
      const writeRule = () =>
        assertSelectedRemoteBranchRules(
          second.db,
          {
            anchor,
            provider: {
              branchRules: async () => {
                reading.release();
                await answer.wait;
                return { requiresSignedCommits: true };
              },
            },
          } as never,
          "main",
        );
      const push = pushHeldInFence(first, f.pushId);
      let rule: Promise<void> | undefined;
      let settled: Promise<PromiseSettledResult<void>[]> | undefined;
      const start = () => {
        rule = writeRule();
        settled = Promise.allSettled([rule]);
        return rule;
      };
      try {
        if (stage === "settlement") {
          // The reservation commits and its forge read is open before the push enters its fence.
          const writing = start();
          await Promise.race([reading.wait, writing]);
          await push.ready;
          answer.release();
          await env.waitUntilBlocked(second, { operation: writing });
        } else {
          await push.ready;
          answer.release();
          await env.waitUntilBlocked(second, { operation: start() });
        }
        expect(await push.end()).toMatchObject({ state: "running" });
        await expect(rule).rejects.toBeInstanceOf(SignedCommitsRequiredError);
      } finally {
        answer.release();
        await push.end();
        await settled;
      }
      expect(sent).toEqual([f.pushId]);
      expect(await ruleRows(f.remoteId)).toEqual([
        { branch: "main", requires_signed_commits: true },
      ]);
      await expect(
        seed.db.transaction((tx) =>
          insertGitPushRequest(tx, {
            pushId: ulid(),
            origin: "auto",
            taskId: f.taskId,
            project: f.project,
            coordinator: { id: f.coordinator.id, branchName: f.branch },
            runtimeId: f.runtimeId,
            ownerEffectId: null,
          }),
        ),
      ).rejects.toBeInstanceOf(RepoNotReadyError);
    },
  );

  it.each(["account deletion", "credential replacement", "access change"] as const)(
    "%s waits for an in-flight push",
    async (writer) => {
      const f = await fixture(false, true);
      const sent = recordSends();
      const { anchor } = await requireRemoteSelection(seed.db, f);
      const { integrationId, lifecycleRevision, accessRevision } = anchor;
      const replacement = await sealTestSecret(
        seed.db,
        f.accountId,
        "replaced-token",
        f.credential.envelope.bind,
      );
      const push = pushHeldInFence(first, f.pushId);
      const write = async () => {
        if (writer === "access change")
          await setGitPatAccess(second.db, {
            accountId: f.accountId,
            actorUserId: f.userId,
            integrationId,
            lifecycleRevision,
            accessRevision,
            access: { mode: "all_projects" },
          });
        else
          await second.db.transaction(async (tx) => {
            if (writer === "account deletion")
              await lockAccountDeletionAuthority(tx, f.accountId, "update");
            else await replaceVerifiedPatSlot(tx, f.accountId, integrationId, replacement);
          });
      };
      let writing: Promise<void> | undefined;
      let settled: Promise<PromiseSettledResult<void>[]> | undefined;
      try {
        await push.ready;
        writing = write();
        settled = Promise.allSettled([writing]);
        await env.waitUntilBlocked(second, { operation: writing });
        expect(await push.end()).toMatchObject({ state: "running" });
        await writing;
      } finally {
        await push.end();
        await settled;
      }
      expect(sent).toEqual([f.pushId]);
    },
  );

  it("two projects of one account never push the same branch at once", async () => {
    const one = await fixture(false, true);
    const owner = { accountId: one.accountId, userId: one.userId };
    const two = await fixture(false, true, owner);
    const other = await fixture(false, true, { ...owner, branch: "b2" });
    expect(new Set([one.projectId, two.projectId, other.projectId]).size).toBe(3);
    const sent = recordSends();
    const token = { credential: { kind: "token" as const }, nonWaiting: true as const };
    const push = pushHeldInFence(first, one.pushId);
    try {
      await push.ready;
      await expect(driveGitPush(second.db, two.pushId, token)).rejects.toMatchObject({
        name: "UnsentDispatchContentionError",
        site: "forge.branch",
      });
      expect(await driveGitPush(second.db, other.pushId, token)).toMatchObject({
        state: "running",
      });
      expect(sent).toEqual([other.pushId]);
    } finally {
      await push.end();
    }
    expect(await driveGitPush(second.db, two.pushId, token)).toMatchObject({ state: "running" });
    expect(sent).toEqual([other.pushId, one.pushId, two.pushId]);
  });

  const heldAccount = (session: PostgresSession, accountId: string) =>
    holdLocks(session, (tx) => lockAccountDeletionAuthority(tx, accountId, "update"));
  const pushRow = async (id: string) =>
    must(
      (await seed.db.select().from(gitPushRequests).where(eq(gitPushRequests.id, id)))[0],
      "push",
    );
  const pullRequests = async (taskId: string) =>
    (await seed.db.select().from(artifacts).where(eq(artifacts.taskId, taskId)))
      .filter(({ type }) => type === "pr")
      .map(({ prNumber }) => prNumber);
  const effectRow = async (id: string) =>
    must((await seed.db.select().from(taskEffects).where(eq(taskEffects.id, id)))[0], "effect");
  const pushFailures = async (taskId: string) =>
    (await seed.db.select().from(events).where(eq(events.taskId, taskId))).filter(
      ({ eventType }) => eventType === "SystemPushFailed",
    );
  type SendArgs = Parameters<typeof sendRuntimeCommand>;

  /**
   * Accept every push and pull request command of this branch. `sent` lists what left its fence.
   * `around` wraps a send: it may take locks before and after, or run the fence itself.
   */
  function acceptBranch(
    source: { branch: string; baseBranch?: string },
    around: (args: SendArgs, dispatch: () => void) => Promise<void> = runSendBoundary,
  ) {
    const headSha = "a".repeat(40);
    const forge = publicationForge({ ...source, headSha });
    const sent: string[] = [];
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      await around(args, () => {
        sent.push(publicationCommandKind(args));
      });
      const [runtimeId, command] = args;
      if (command.type === "GitPush")
        await settleGitPush(seed.db, {
          pushId: command.pushId,
          runtimeId,
          authenticatedReport: { branch: command.branch },
          outcome: { state: "succeeded", headSha },
        });
      return forge(args);
    });
    return sent;
  }
  const count = (sent: string[], kind: string) => sent.filter((one) => one === kind).length;

  it.each(["its journal entry", "the read of the new pull request"] as const)(
    "adopts the pull request of a push after the account blocked %s",
    async (blocked) => {
      const f = await fixture(false, true);
      const effectId = must((await pushRow(f.pushId)).ownerEffectId, "push owner");
      let held: ReturnType<typeof holdLocks> | undefined;
      const sent = acceptBranch(f, async (args, dispatch) => {
        const kind = publicationCommandKind(args);
        if (kind === "getPullRequest" && !held)
          await (held = heldAccount(holder, f.accountId)).ready;
        await runSendBoundary(args, dispatch);
        if (kind === "createPullRequest" && blocked === "its journal entry")
          await (held = heldAccount(holder, f.accountId)).ready;
      });
      const waits = await observeShortLockTimeout(first.db.$client, "20ms");
      const clock = useFakeContentionClock();
      const baseline = await contentionAccounting(seed, effectId, f.coordinator.id);
      try {
        expect(await runEffectSweep(first.db, { effectIds: [effectId] })).toMatchObject({
          claimed: 1,
          failed: 0,
        });
        expect(waits.timeouts()).not.toEqual([]);
        expect(count(sent, "createPullRequest")).toBe(1);
        expect(await effectRow(effectId)).toMatchObject({ state: "pending", lastError: null });
        expect(await contentionAccounting(seed, effectId, f.coordinator.id)).toEqual(baseline);
        expect(await pushFailures(f.taskId)).toEqual([]);
        await held?.end();

        await runEffectSweep(first.db, {
          effectIds: [effectId],
          now: await contentionRetryTime(seed, effectId),
        });
        expect(await effectRow(effectId)).toMatchObject({ state: "succeeded", lastError: null });
        expect(count(sent, "GitPush")).toBe(1);
        expect(count(sent, "createPullRequest")).toBe(1);
        expect(await pullRequests(f.taskId)).toEqual([91]);
      } finally {
        await held?.end();
        clock.restore();
        await waits.restore();
      }
    },
  );

  it("a pull request waits for a push of its branch from another project", async () => {
    const one = await fixture(false, true);
    const two = await fixture(false, true, { accountId: one.accountId, userId: one.userId });
    const effectId = must((await pushRow(two.pushId)).ownerEffectId, "push owner");
    const sent = acceptBranch(two);
    // The push of the second project has landed; its pull request is still to open.
    expect(
      await driveGitPush(second.db, two.pushId, { credential: { kind: "token" } }),
    ).toMatchObject({ state: "succeeded" });
    const baseline = await contentionAccounting(seed, effectId, two.coordinator.id);
    const push = pushHeldInFence(first, one.pushId);
    try {
      await push.ready;
      await runEffectSweep(second.db, { effectIds: [effectId] });
      expect(sent).toEqual(["GitPush"]);
      expect(await effectRow(effectId)).toMatchObject({ state: "pending", lastError: null });
      expect(await contentionAccounting(seed, effectId, two.coordinator.id)).toEqual(baseline);
    } finally {
      await push.end();
    }
    await runEffectSweep(second.db, {
      effectIds: [effectId],
      now: await contentionRetryTime(seed, effectId),
    });
    expect(await effectRow(effectId)).toMatchObject({ state: "succeeded" });
    expect(count(sent, "createPullRequest")).toBe(1);
  });

  /** A finished goal whose publication effect is due on a connected coordinator. */
  async function reachedGoal() {
    const s = await scaffoldVerifiedGitTask(seed.db, {
      withWorker: false,
      coordinatorState: "idle",
    });
    const { runtimeId } = await createTestRuntime(seed.db, { accountId: s.accountId });
    await connect(runtimeId);
    await seed.db
      .update(agents)
      .set({ runtimeId, turnIncarnationId: crypto.randomUUID() })
      .where(eq(agents.id, s.coordinator.id));
    await updateTaskPolicy(seed.db, s.taskId, {
      runtimeId,
      kind: "goal",
      baseBranch: "goals-487",
      dirty: true,
    });
    const executing = must(await resolveTaskState(seed.db, s.taskId), "goal state");
    await deferredPostCommitWork.run([], () =>
      mcpSetTaskProgress(
        seed.db,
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
      ),
    );
    const [effect] = (
      await seed.db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId))
    ).filter(({ effectKind }) => effectKind === "goal_reached_publish");
    const [coordinator] = await seed.db
      .select()
      .from(agents)
      .where(eq(agents.id, s.coordinator.id));
    const [task] = await seed.db.select().from(tasks).where(eq(tasks.id, s.taskId));
    return {
      ...s,
      effectId: must(effect, "goal publication").id,
      branch: must(coordinator?.branchName, "goal branch"),
      baseBranch: "goals-487",
      remoteId: must(task?.remoteId, "goal remote"),
    };
  }

  it.each(
    (["push", "pull request"] as const).flatMap((stage) =>
      (
        [
          "reservation",
          "dispatch lease",
          "socket fence",
          "socket fence on another replica",
          "settlement",
        ] as const
      ).map((busy) => ({ stage, busy })),
    ),
  )(
    "a goal $stage waits uncharged while the account blocks the $busy of a lifted rule",
    async ({ stage, busy }) => {
      const goal = await reachedGoal();
      const replica = await env.session("other replica");
      const bounded = busy === "socket fence on another replica" ? replica : first;
      let held: ReturnType<typeof holdLocks> | undefined;
      const hold = () => (held ??= heldAccount(holder, goal.accountId)).ready;
      let refuseLookup = stage === "pull request";
      const sent = acceptBranch(goal, async (args, dispatch) => {
        const [runtimeId, command, , , , before, fence] = args;
        const kind = publicationCommandKind(args);
        if (kind === "findPullRequests" && refuseLookup) {
          refuseLookup = false;
          throw new GitProviderError("GitHub API error: Service Unavailable", 503, "transient");
        }
        if (kind !== "branch_rules") return runSendBoundary(args, dispatch);
        if (busy === "socket fence" || busy === "socket fence on another replica") await hold();
        if (busy === "socket fence on another replica") {
          await before?.();
          await executeDispatchPolicy(
            {
              db: replica.db,
              authority: must(authorityForRuntime(runtimeId), "runtime authority"),
              command,
            },
            must(fence?.policy, "rule read policy"),
            dispatch,
          );
          return;
        }
        await runSendBoundary(args, dispatch);
        if (busy === "settlement") await hold();
      });
      const sweep = async () => {
        await runEffectSweep(first.db, {
          effectIds: [goal.effectId],
          now: await contentionRetryTime(seed, goal.effectId),
        });
        return effectRow(goal.effectId);
      };
      if (stage === "pull request") {
        expect(await sweep()).toMatchObject({ state: "pending" });
        expect(sent).toEqual(["GitPush"]);
      }
      await seed.db.insert(projectBranchRules).values({
        remoteId: goal.remoteId,
        projectId: goal.projectId,
        repoUrl: FIXTURE_GIT_ROUTE.repoUrl,
        gitProvider: "github",
        branch: goal.baseBranch,
        requiresSignedCommits: true,
        checkedAt: new Date(),
      });
      const before = await effectRow(goal.effectId);
      const baseline = await contentionAccounting(seed, goal.effectId, goal.coordinator.id);
      const failures = await pushFailures(goal.taskId);
      const pushes = count(sent, "GitPush");
      const observed = instrumentPostgresPool(bounded.db.$client);
      try {
        if (busy === "reservation") await hold();
        if (busy === "dispatch lease") {
          const prepare = dispatchLease.prepareProviderDispatchAccount;
          const lease = vi
            .spyOn(dispatchLease, "prepareProviderDispatchAccount")
            .mockImplementationOnce(async (...args) => {
              await hold();
              return prepare(...args);
            });
          onTestFinished(() => {
            lease.mockRestore();
          });
        }
        observed.start();
        // The holder outlives the whole run: only a bounded wait lets it return.
        expect(await sweep()).toMatchObject({ state: "pending", lastError: before.lastError });
        expect(held).toBeDefined();
        expect(observed.queries.flatMap((q) => q.errorCode ?? [])).toEqual(["55P03"]);
        expect(await contentionAccounting(seed, goal.effectId, goal.coordinator.id)).toEqual(
          baseline,
        );
        expect(await pushFailures(goal.taskId)).toEqual(failures);
        expect(count(sent, "GitPush")).toBe(pushes);
        expect(count(sent, "createPullRequest")).toBe(0);
        if (busy === "dispatch lease") expect(count(sent, "branch_rules")).toBe(0);
        await held?.end();

        expect(await sweep()).toMatchObject({ state: "succeeded" });
        expect(count(sent, "GitPush")).toBe(1);
        expect(count(sent, "createPullRequest")).toBe(1);
        expect(await ruleRows(goal.remoteId)).toEqual([
          { branch: goal.baseBranch, requires_signed_commits: false },
        ]);
      } finally {
        await held?.end();
        observed.restore();
      }
    },
  );

  it.each(["push first", "removal first"] as const)(
    "fences a checkout push against removal: %s",
    async (order) => {
      const f = await fixture(false, true);
      const reached = barrier();
      const release = barrier();
      const framed = vi.fn();
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        if (order === "removal first") {
          reached.release();
          await release.wait;
        }
        await runSendBoundary(args, framed);
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: args[4] ?? "test",
          accepted: true,
          result: { pushId: f.pushId, started: true },
        };
      });
      const sending = driveGitPush(first.db, f.pushId, {
        credential: { kind: "token" },
        ...(order === "push first"
          ? {
              lockOwners: async () => {
                reached.release();
                await release.wait;
              },
            }
          : {}),
      });
      const sent = Promise.allSettled([sending]);
      const removalGate = gateBeforeCommit(second);
      let removalSettled: Promise<PromiseSettledResult<void>[]> | undefined;
      try {
        await Promise.race([
          reached.wait,
          sending.then((row) => {
            throw new Error(`push settled before admission: ${row?.state}/${row?.errorClass}`);
          }),
        ]);
        const mark = (order === "push first" ? second.db : removalGate.db).transaction(
          async (tx) => {
            await tx
              .select({ id: tasks.id })
              .from(tasks)
              .where(eq(tasks.id, f.taskId))
              .for(TASK_ROW_LOCK);
            await tx
              .select({ id: agents.id })
              .from(agents)
              .where(eq(agents.id, f.coordinator.id))
              .for("update");
            await requestAgentDataRemoval(tx, [
              { agentId: f.coordinator.id, runtimeId: f.runtimeId, scope: "checkout" },
            ]);
          },
        );
        removalSettled = Promise.allSettled([mark]);
        if (order === "push first") {
          await env.waitUntilBlocked(second, { operation: mark });
          expect(await removalPending(seed.db, f.runtimeId, f.coordinator.id)).toBeUndefined();
        } else {
          await removalGate.entered;
          // This send fence uses NOWAIT. Commit the removal before letting the
          // already prepared command enter the fence.
          removalGate.release();
          await mark;
          release.release();
        }
      } finally {
        release.release();
        removalGate.release();
        await Promise.all([sent, removalSettled]);
      }
      expect((await removalSettled)[0]).toMatchObject({ status: "fulfilled" });
      const row = await sending;
      expect(framed).toHaveBeenCalledTimes(order === "push first" ? 1 : 0);
      expect(row).toMatchObject(
        order === "push first"
          ? { state: "running" }
          : { state: "failed", error: "Agent data removal is pending for this checkout" },
      );
      const removal = must(
        await removalPending(seed.db, f.runtimeId, f.coordinator.id),
        "removal not saved",
      );
      expect(await removalHeld(seed.db, removal)).toBe(order === "push first");
    },
  );

  it("settles one pinned terminal failure under concurrent original reports after takeover, without replacement", async () => {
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
      ...f.report,
      outcome: { state: "failed", error: "original terminal failure" },
    });
    expect(await env.waitUntilBlocked(first)).toContain(holder.pid);
    const b = settleGitPush(second.db, {
      pushId: f.pushId,
      ...f.report,
      outcome: { state: "failed", error: "original terminal failure" },
    });
    expect(await env.waitUntilBlocked(second)).toContain(first.pid);
    await holder.query("COMMIT");
    const results = await Promise.all([a, b]);
    expect(results.filter((result) => result.settled)).toHaveLength(1);
    const rows = await seed.db.select().from(gitPushRequests);
    expect(rows).toHaveLength(1);
    expect(rows.find((r) => r.id === f.pushId)).toMatchObject({
      state: "failed",
      error: "original terminal failure",
    });
    expect(rows.find((r) => r.credentialReissueOf === f.pushId)).toBeUndefined();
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
      ...f.report,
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

  function cancelTask(session: PostgresSession, f: Awaited<ReturnType<typeof fixture>>) {
    return taskRouter
      .createCaller({ db: session.db, session: { user: { id: f.userId }, session: {} } } as never)
      .updateStatus({
        projectId: f.projectId,
        id: f.taskId,
        commandId: `cancel-${ulid()}`,
        action: { kind: "abandon", ownerKind: "task", ownerId: null },
      });
  }

  it("settles a finished push and a concurrent cancel of its task without a deadlock", async () => {
    const f = await fixture(true, true);
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM git_push_requests WHERE id=$1 FOR UPDATE", [f.pushId]);
    // The report parks on its push row, after the task.
    const report = settleGitPush(first.db, {
      pushId: f.pushId,
      ...f.report,
      outcome: { state: "succeeded", headSha: "a".repeat(40) },
    });
    expect(await env.waitUntilBlocked(first)).toContain(holder.pid);
    const settled = Promise.allSettled([report, cancelTask(second, f)]);
    expect(await env.waitUntilBlocked(second)).toContain(first.pid);
    await holder.query("COMMIT");
    expect(await settled).toMatchObject([
      { status: "fulfilled", value: { settled: true } },
      { status: "fulfilled", value: { outcome: "abandoned" } },
    ]);
    expect(await seed.db.select().from(gitPushRequests)).toMatchObject([
      { state: "succeeded", headSha: "a".repeat(40) },
    ]);
  });

  it("commits a Result submission and a concurrent cancel of its task without a deadlock", async () => {
    const f = await fixture(false);
    await holder.query("BEGIN");
    await holder.query("SELECT task_id FROM task_states WHERE task_id=$1 FOR UPDATE", [f.taskId]);
    // The submission parks on the task state, after the task.
    const submission = commitResultSubmission(first.db, {
      taskId: f.taskId,
      projectId: f.projectId,
      coordinatorAgentId: f.coordinator.id,
      executionGeneration: 0,
      expectedCycle: 1,
      request: { commandId: ulid(), summary: "Submitted while cancelled", include: [] },
      repository: {
        kind: "repository_snapshot",
        branch: "b1",
        headSha: "a".repeat(40),
        provider: "github",
        prNumber: null,
        prUrl: null,
        mergeCommitSha: null,
        providerReceipt: { state: "open" },
      },
    });
    expect(await env.waitUntilBlocked(first)).toContain(holder.pid);
    const settled = Promise.allSettled([submission, cancelTask(second, f)]);
    expect(await env.waitUntilBlocked(second)).toContain(first.pid);
    await holder.query("COMMIT");
    expect(await settled).toMatchObject([
      { status: "fulfilled" },
      // The submission moved the task into review, so the offered cancel is stale.
      {
        status: "rejected",
        reason: {
          code: "CONFLICT",
          message: expect.stringContaining("task left its phase") as string,
        },
      },
    ]);
  });

  it("rechecks an owner after a renewal-ordered push holder and never waits for the task row", async () => {
    const f = await fixture(true, true);
    const [push] = await seed.db
      .select({ ownerEffectId: gitPushRequests.ownerEffectId })
      .from(gitPushRequests)
      .where(eq(gitPushRequests.id, f.pushId));
    const effectId = must(push?.ownerEffectId, "missing push owner");
    const [leased] = await seed.db
      .update(taskEffects)
      .set({ state: "leased", leaseToken: ulid(), leaseExpiresAt: new Date(Date.now() + 300_000) })
      .where(eq(taskEffects.id, effectId))
      .returning();
    const effect = must(leased, "missing leased owner");
    class OwnerTookWait extends Error {}
    // Stands in for a validation round that marks its owner under the task row.
    const ownerWait = async (tx: Tx, locked: TaskEffectRow) => {
      const [task] = await tx
        .select({ baseBranch: tasks.baseBranch })
        .from(tasks)
        .where(eq(tasks.id, locked.taskId));
      if (task?.baseBranch === "validation-owner") throw new OwnerTookWait();
    };
    const charged = async () =>
      (
        await seed.db
          .select({ state: taskEffects.state, retryAttempts: taskEffects.retryAttempts })
          .from(taskEffects)
          .where(eq(taskEffects.id, effectId))
      )[0];

    await holder.query("BEGIN");
    await holder.query("UPDATE tasks SET base_branch = 'validation-owner' WHERE id = $1", [
      f.taskId,
    ]);
    await expect(
      deferUntilGitPushSettles(first.db, effect, f.pushId, ownerWait),
    ).rejects.toMatchObject({ name: "UnsentDispatchContentionError", contentionKind: "55P03" });
    await holder.query("ROLLBACK");
    expect(await charged()).toMatchObject({ state: "leased", retryAttempts: 0 });

    await holder.query("BEGIN");
    await holder.query("SELECT id FROM git_push_requests WHERE id = $1 FOR UPDATE", [f.pushId]);
    const crossing = deferUntilGitPushSettles(first.db, effect, f.pushId, ownerWait);
    const crossed = Promise.allSettled([crossing]);
    expect(await env.waitUntilBlocked(first, { operation: crossing })).toContain(holder.pid);
    // Renewal order: the push holder takes the task row while the waiter queues on the push.
    await holder.query("UPDATE tasks SET base_branch = 'validation-owner' WHERE id = $1", [
      f.taskId,
    ]);
    await holder.query("COMMIT");
    await crossed;
    await expect(crossing).rejects.toBeInstanceOf(OwnerTookWait);
    expect(await charged()).toMatchObject({ state: "leased", retryAttempts: 0 });

    await seed.db.update(tasks).set({ baseBranch: "main" }).where(eq(tasks.id, f.taskId));
    expect(await deferUntilGitPushSettles(first.db, effect, f.pushId, ownerWait)).toBe(
      "retry_scheduled",
    );
    expect(await charged()).toMatchObject({ state: "pending", retryAttempts: 1 });
  });

  it("settles one pinned user-auth refusal under concurrent terminal reports without handing the push to another writer", async () => {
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
      ...f.report,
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
    expect(rows).toEqual([{ id: f.pushId, credential_reissue_of: null }]);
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
      ...f.report,
      outcome: { state: "failed", error: "unauthorized", errorClass: "auth_rejected" },
    });
    expect(await env.waitUntilBlocked(first)).toContain(holder.pid);
    await holder.query("COMMIT");
    expect(await settlement).toMatchObject({ settled: true });
    const rows = await seed.db.select().from(gitPushRequests);
    expect(rows).toMatchObject([{ id: f.pushId, state: "failed" }]);
    const row = rows[0];
    if (!row) throw new Error("Missing terminal push");
    const [project] = await seed.db.select().from(projects).where(eq(projects.id, f.projectId));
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
        sendAttempts: 0,
        credentialPrincipal: "user:link",
        credentialUserFence: userFence,
        credentialIdentity: resolvedCredentialIdentity({ ...f.credential, userFence }),
      })
      .where(eq(gitPushRequests.id, f.pushId));
    const [before] = await seed.db
      .select()
      .from(gitPushRequests)
      .where(eq(gitPushRequests.id, f.pushId));
    await holder.db.transaction(async (tx) => {
      await lockRemoteCoverage(tx, f.accountId);
      await tx.delete(credentialAccounts).where(eq(credentialAccounts.id, userFence.linkId));
      await expect(
        driveGitPush(first.db, f.pushId, { credential: { kind: "token" } }),
      ).rejects.toBeInstanceOf(UnsentDispatchContentionError);
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    });
    await driveGitPush(first.db, f.pushId, { credential: { kind: "token" } });
    const [after] = await seed.db
      .select()
      .from(gitPushRequests)
      .where(eq(gitPushRequests.id, f.pushId));
    expect(after).toMatchObject({
      state: "failed",
      command: before?.command,
      sendAttempts: 0,
    });
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
    expect(await seed.db.select().from(credentialAccounts)).toEqual([]);
  });

  it("does not refresh or replace a pinned writer after its authenticated auth refusal", async () => {
    const f = await fixture(true);
    const userFence = await seedTestUserCredentialFence(seed.db, f.userId);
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
        credentialUserFence: userFence,
        credentialIdentity: resolvedCredentialIdentity({ ...f.credential, userFence }),
      })
      .where(eq(gitPushRequests.id, f.pushId));
    const prepare = vi.spyOn(remoteCredentials, "prepareRemoteCredential");
    const refusal = {
      pushId: f.pushId,
      ...f.report,
      outcome: { state: "failed", error: "unauthorized", errorClass: "auth_rejected" },
    } as const;

    await expect(
      settleGitPush(first.db, {
        ...refusal,
        authenticatedReport: { branch: "another-branch" },
      }),
    ).resolves.toMatchObject({ settled: false });
    await expect(settleGitPush(first.db, refusal)).resolves.toMatchObject({ settled: true });
    await expect(settleGitPush(second.db, refusal)).resolves.toMatchObject({ settled: false });

    expect(await seed.db.select().from(gitPushRequests)).toMatchObject([
      { id: f.pushId, state: "failed", credentialReissueOf: null, credentialUserFence: userFence },
    ]);
    const links = await seed.db.select().from(credentialAccounts);
    expect(links).toHaveLength(1);
    expect(prepare).not.toHaveBeenCalled();
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
  });

  it("serializes concurrent copies of one renewal id and stores one reply", async () => {
    const f = await fixture(true, true);
    const renew = vi.spyOn(remoteCredentials, "renewRemoteCredential");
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
    expect(renew).not.toHaveBeenCalled();
    await sendGitPushCredentialRenewal(first.db, f);
    await sendGitPushCredentialRenewal(second.db, f);
    expect(renew).not.toHaveBeenCalled();
    const [stored] = await env.readCommitted<{
      renewal_command: typeof gitPushRequests.$inferSelect.renewalCommand;
      renewal_request_id: string;
    }>("SELECT renewal_command, renewal_request_id FROM git_push_requests WHERE id = $1", [
      f.pushId,
    ]);
    expect(stored?.renewal_request_id).toBe(f.renewalId);
    expect(stored?.renewal_command?.body).toMatchObject({ gitToken: f.credential.envelope });
    expect(
      (await seed.db.select().from(gitPushRequests).where(eq(gitPushRequests.id, f.pushId)))[0]
        ?.renewalDeliveredAt,
    ).toBeInstanceOf(Date);
  });

  it("replays the one pinned renewal reply to a competing admission that waited for the push row", async () => {
    const f = await fixture(true, true);
    await seed.db.transaction((tx) => prepareGitPushCredentialRenewal(tx, f));
    const renew = vi.spyOn(remoteCredentials, "renewRemoteCredential");
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM git_push_requests WHERE id = $1 FOR UPDATE", [f.pushId]);
    const a = sendGitPushCredentialRenewal(first.db, f);
    await env.waitUntilBlocked(first);
    const b = sendGitPushCredentialRenewal(second.db, f);
    try {
      await env.waitUntilBlocked(second);
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
      await holder.query("COMMIT");
      await Promise.all([a, b]);
    } finally {
      await holder.query("ROLLBACK");
      await Promise.allSettled([a, b]);
    }
    expect(renew).not.toHaveBeenCalled();
    const commands = vi.mocked(sendRuntimeCommand).mock.calls.map((args) => args[1]);
    expect(commands).toHaveLength(2);
    expect(commands[0]).toEqual(commands[1]);
    expect(commands[0]).toMatchObject({ pinned: true, gitToken: f.credential.envelope });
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
        { pushId: f.pushId, ...f.report, outcome: { state: "succeeded", headSha: "a".repeat(40) } },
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
    const f = await fixture(true, true);
    await first.db.transaction((tx) => prepareGitPushCredentialRenewal(tx, f));
    await sendGitPushCredentialRenewal(first.db, f);
    vi.mocked(sendRuntimeCommand).mockClear();

    const prepared = barrier();
    const dispatch = barrier();
    const sent: Parameters<typeof sendRuntimeCommand>[1][] = [];
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      if (args[1].type === "RenewGitPushCredential") {
        prepared.release();
        await dispatch.wait;
      }
      await runSendBoundary(args, () => {
        sent.push(args[1]);
      });
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: args[4] ?? "test",
        accepted: true,
      };
    });

    const delivery = sendGitPushCredentialRenewal(second.db, f);
    try {
      await Promise.race([
        prepared.wait,
        delivery.then(() => {
          throw new Error("Renewal completed before reaching its dispatch fence");
        }),
      ]);
      await expect(
        settleGitPush(holder.db, {
          pushId: f.pushId,
          ...f.report,
          outcome: { state: "succeeded", headSha: "a".repeat(40) },
        }),
      ).resolves.toMatchObject({ settled: true });
      dispatch.release();
      await delivery;
      expect(vi.mocked(sendRuntimeCommand).mock.calls.map((args) => args[1].type)).toEqual([
        "RenewGitPushCredential",
      ]);
      expect(sent).toEqual([]);
      const [stored] = await env.readCommitted<{ state: string }>(
        "SELECT state FROM git_push_requests WHERE id = $1",
        [f.pushId],
      );
      expect(stored?.state).toBe("succeeded");
    } finally {
      dispatch.release();
      await Promise.allSettled([delivery]);
    }
  });

  it("counts one pinned send after a busy competing writer and does not send again", async () => {
    const f = await fixture(false, true);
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
    const prepared = await remoteCredentials.prepareRemoteCredential(seed.db, f, "push");
    const resolver = vi
      .spyOn(remoteCredentials, "prepareRemoteCredential")
      .mockResolvedValueOnce(prepared)
      .mockResolvedValueOnce({ ...prepared, credential: other });
    const ack = barrier();
    const firstSent = barrier();
    const sent: Parameters<typeof sendRuntimeCommand>[1][] = [];
    const ids: (string | undefined)[] = [];
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      await runSendBoundary(args, () => {
        sent.push(args[1]);
        ids.push(args[4]);
      });
      firstSent.release();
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
    let replay: ReturnType<typeof driveGitPush> | undefined;
    try {
      await expect(b).rejects.toBeInstanceOf(UnsentDispatchContentionError);
      expect(resolver).toHaveBeenCalledTimes(2);
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
      await holder.query("COMMIT");
      await Promise.race([
        firstSent.wait,
        a.then((row) => {
          throw new Error(
            `First writer completed without sending: ${row?.state}/${row?.errorClass}/${row?.failureCause}/${row?.sendAttempts}`,
          );
        }),
      ]);
      replay = driveGitPush(second.db, f.pushId, { credential: { kind: "token" } });
      await replay;
      ack.release();
      await a;
      expect(resolver).toHaveBeenCalledTimes(2);
      expect(sent).toHaveLength(1);
      expect(ids).toEqual([f.pushId]);
      expect(sent[0]).toMatchObject({ type: "GitPush", gitToken: f.credential.envelope });
      const [stored] = await env.readCommitted<{
        command: typeof gitPushRequests.$inferSelect.command;
        send_attempts: number;
        credential_expires_at: Date | null;
      }>(
        "SELECT command, send_attempts, credential_expires_at FROM git_push_requests WHERE id = $1",
        [f.pushId],
      );
      expect(stored?.command).toEqual(sent[0]);
      expect(stored?.send_attempts).toBe(1);
      expect(stored?.credential_expires_at).toBeNull();
    } finally {
      ack.release();
      await holder.query("ROLLBACK");
      await Promise.allSettled([a, b, replay]);
    }
  });

  it.each(["releases before retry", "outlasts the budget"] as const)(
    "fetches through a fresh repo fence or reports busy without driver errors when the project holder %s",
    async (mode) => {
      const f = await fixture(false);
      const [project] = await seed.db.select().from(projects).where(eq(projects.id, f.projectId));
      const [task] = await seed.db.select().from(tasks).where(eq(tasks.id, f.taskId));
      const context = {
        project: must(project, "missing project"),
        task: must(task, "missing task"),
      };
      // Load the provider after the runtime connection mock resolves its module graph.
      const { RuntimeGitProvider } = await import("@/server/git/provider");
      const probe = vi.spyOn(RuntimeGitProvider.prototype, "probe").mockResolvedValue({
        gitProvider: "github",
        defaultBranch: "main",
        repoId: FIXTURE_GIT_ROUTE.verifiedOwner.repositoryId,
      });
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
