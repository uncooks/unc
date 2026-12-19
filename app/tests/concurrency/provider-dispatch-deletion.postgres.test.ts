import type { PullRequestStatus } from "@/server/git/schemas";
import { appRouter } from "@/server/trpc/router";
import { submitResult } from "@/server/engine/results/service";
import { settleGitPush } from "@/server/engine/git-push-requests";
import "@/server/engine/repo-runtime";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { deferredPostCommitWork } from "@/server/task-state/effects/deferred-dispatch";
import { artifacts, agents, tasks } from "@/server/db/schema";
import { updateTaskPolicy } from "../helpers/fixtures";
import { useFakeContentionClock } from "../helpers/contention-clock";
import { LOCK_TIMEOUT_CONTENTION_RETRY } from "@/server/db/retry";
import * as rowLocks from "@/server/db/row-lock-busy";
import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import {
  installAgentErrorAudit,
  contentionAccounting,
  contentionRetryTime,
} from "../helpers/postgres-task-state";
import { executeDispatchPolicy } from "@/server/runtime/dispatch-policy";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { lockRuntimeCapacity } from "@/server/task-state/runtime-capacity";
import { freezeForgeProjectConnection } from "@/server/integrations/forge/authority";
import { seedGitlabBot } from "../helpers/fake-gitlab-bot";
import { clearExternalFailureCauses } from "@/server/external-failure/cause";
import { randomUUID } from "node:crypto";
import { ulid } from "ulid";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setTestDb, type AppDb } from "@/server/db/client";
import {
  accountIntegrations,
  accountIntegrationProjects,
  members,
  projectHookCleanups,
  projects,
  projectWebhookRegistrations,
  runtimes,
  taskEffects,
} from "@/server/db/schema";
import { hasRuntimeDueWork } from "@/server/runtime/idle";
import { CommandNotDispatchedError } from "@/server/runtime/command-errors";
import type { WebSocket } from "ws";
import { registerUserSubscriber, resetUserHubForTests } from "@/server/ui/user-hub";
import type { ProviderDispatchOwner } from "@/server/db/provider-dispatch-contract";
import {
  beginProviderDispatchLease,
  prepareProviderDispatchAccount,
} from "@/server/db/provider-dispatch-lease";
import { lockNormalWorkProjects } from "@/server/db/normal-work-authority";
import { startProjectHardDeletion } from "@/server/engine/hard-delete";
import {
  deleteOrAcceptHardDeletion,
  loadAccountDeletionOutcomes,
  loadProjectDeletionOutcomes,
  requestHardDeletion,
} from "@/server/engine/hard-deletion";
import { projectRepoSelection } from "@/server/engine/repo";
import {
  completeHookCleanup,
  deleteHookThroughCleanup,
  recordHookCleanupTarget,
} from "@/server/git/hook-cleanup";
import { armProjectHookReconcile } from "@/server/git/github-app/project-cutover";
import { createGitProviderForProject } from "@/server/git/provider";
import {
  claimWebhookRegistration,
  restoreDeniedWebhook,
  purgeRetiredWebhookRegistrations,
  retireWebhookRegistration,
} from "@/server/git/webhook-registration";
import { repointProjectRepository, setupProjectWebhook } from "@/server/git/webhook-setup";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { RUNTIME_PROTOCOL_VERSION, type ProviderOperation } from "@/server/runtime/protocol";
import { withProviderEffectDispatch } from "@/server/task-state/effects/provider-dispatch";
import type { Tx } from "@/server/task-state/tx";
import { drainDueJob } from "../helpers/drain-due-job";
import { scaffoldTask } from "../helpers/fixtures";
import { runSendBoundary } from "../helpers/runtime-command-mocks";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { seedProjectGitToken } from "../helpers/secrets";
import {
  barrier,
  pgErrorInfo,
  createPostgresTestEnv,
  describePostgres,
  instrumentPostgresPool,
  type ObservedPostgresQuery,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { allocateProjectArtifactSerial } from "@/server/artifacts/project-serial";

vi.mock("@/server/runtime/connection", async (original) => {
  const actual = await original<typeof import("@/server/runtime/connection")>();
  const { currentRuntimeConnectionMock } = await import("../helpers/runtime-connection-mocks");
  return currentRuntimeConnectionMock(actual, {
    runtimeHasCapability: vi.fn(() => false),
  });
});
vi.mock("@/server/runtime/commands", async (original) => {
  const actual = await original<typeof import("@/server/runtime/commands")>();
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  return { ...actual, sendRuntimeCommand: checkedRuntimeCommandMock() };
});

const GITHUB_REPO = "https://github.com/o/deletion-lease";
const GITLAB_REPO = "https://gitlab.com/o/deletion-lease";
const LATER = 3_600_000;

type ProviderAnswer =
  | { ok: true; value: { id: string | null } | null }
  | {
      ok: false;
      error: {
        class: "transient" | "forbidden" | "unauthorized" | "not_found" | "ambiguous";
        message: string;
        httpStatus?: number;
      };
    };

/** GitLab DeleteWebhook's ProviderError serialized with the runtime's camelCase fields. */
const GITLAB_DELETE_404: ProviderAnswer = {
  ok: false,
  error: {
    class: "ambiguous",
    message: "GitLab hook deletion returned 404; hook visibility is unknown",
    httpStatus: 404,
  },
};

/**
 * Hard deletion waits for every provider call a dispatch lease records: the
 * request is accepted as `deleting`, credentials stay until the lease high-water
 * passes, and the `hard-deletion-completion` job finishes it without the user.
 */
describePostgres("provider dispatch leases and hard deletion", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let first: PostgresSession;
  let second: PostgresSession;

  beforeEach(async () => {
    env = await createPostgresTestEnv({
      label: "provider_dispatch_deletion",
      schema: { kind: "app" },
    });
    seed = await env.session("fixture");
    first = await env.session("provider caller");
    second = await env.session("deleter");
    setTestDb(seed.db);
    vi.mocked(sendRuntimeCommand).mockReset();
  }, 120_000);

  afterEach(async () => {
    setTestDb(null);
    resetUserHubForTests();
    vi.unstubAllEnvs();
    await env.destroy();
  });

  /** A GitHub (or GitLab) PAT project with a connected account runtime. */
  async function fixture(
    webhookId: string | null = null,
    provider: "github" | "gitlab" = "github",
  ) {
    const s = await scaffoldTask(seed.db, { withWorker: false, coordinatorState: "idle" });
    await seed.db
      .update(projects)
      .set({
        repoUrl: provider === "github" ? GITHUB_REPO : GITLAB_REPO,
        gitProvider: provider,
        forgeRepoId: "7",
        webhookId,
        webhookSecret: null,
      })
      .where(eq(projects.id, s.projectId));
    await seedProjectGitToken(seed.db, { accountId: s.accountId, projectId: s.projectId });
    const { runtimeId } = await createTestRuntime(seed.db, {
      accountId: s.accountId,
    });
    await connectTestRuntime(seed.db, runtimeId);
    return s;
  }

  function expectRolledBackSkip(queries: readonly ObservedPostgresQuery[], table: string) {
    const skips = queries.filter(
      (q) => q.sql.includes(`from "${table}"`) && /skip locked/i.test(q.sql) && q.rowCount === 0,
    );
    expect(skips.length).toBeGreaterThan(0);
    for (const skip of skips) {
      expect(
        queries.some(
          (q) =>
            q.kind === "rollback" &&
            q.transaction === skip.transaction &&
            q.completedAt !== undefined,
        ),
      ).toBe(true);
    }
    expect(queries.filter((q) => q.errorCode !== undefined)).toEqual([]);
  }

  async function expectUnsent(operation: ReturnType<typeof executeDispatchPolicy>, site: string) {
    await expect(operation).rejects.toBeInstanceOf(UnsentDispatchContentionError);
    await expect(operation).rejects.toHaveProperty("site", site);
    await expect(operation).rejects.toHaveProperty("cause", expect.any(rowLocks.RowLockBusyError));
    await expect(operation).rejects.toHaveProperty("cause.code", "55P03");
  }

  it("returns CONFLICT for listRepoFiles after real provider-fence contention without a ProviderOp send", async () => {
    const s = await fixture();
    const worker = await env.session("list files contention");
    const observed = instrumentPostgresPool(worker.db.$client);
    observed.start();
    const clock = useFakeContentionClock();
    let locked = false;
    let sends = 0;
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      if (!locked) {
        await second.query("BEGIN");
        const [runtime] = await seed.db
          .select()
          .from(runtimes)
          .where(eq(runtimes.accountId, s.accountId));
        if (!runtime) throw new Error("missing list runtime");
        await second.query("SELECT id FROM runtimes WHERE id=$1 FOR UPDATE", [runtime.id]);
        locked = true;
      }
      await runSendBoundary(args);
      sends += 1;
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: args[4] ?? "files",
        accepted: true,
        result: { ok: true, value: { files: [], truncated: false } },
      };
    });
    const now = new Date();
    const caller = appRouter.createCaller({
      db: worker.db,
      session: {
        session: {
          id: ulid(),
          userId: s.userId,
          expiresAt: new Date(now.getTime() + 86_400_000),
          token: "test-token",
          createdAt: now,
          updatedAt: now,
          activeOrganizationId: s.accountId,
        },
        user: {
          id: s.userId,
          name: "contention",
          email: "files-contention@test.local",
          emailVerified: true,
          image: null,
          createdAt: now,
          updatedAt: now,
        },
      },
    });
    const request = caller.project.listRepoFiles({ projectId: s.projectId });
    const drained = Promise.allSettled([request]);
    try {
      await expect(request).rejects.toMatchObject({ code: "CONFLICT", message: "busy, try again" });
      expectRolledBackSkip(observed.queries, "runtimes");
      expect(sends).toBe(0);
      await second.query("ROLLBACK");
      await expect(caller.project.listRepoFiles({ projectId: s.projectId })).resolves.toEqual({
        files: [],
        truncated: false,
      });
      expect(sends).toBe(1);
    } finally {
      await second.query("ROLLBACK");
      await drained;
      clock.restore();
      observed.restore();
      await worker.end();
    }
  }, 30_000);

  it.each(["releases before retry", "outlasts the budget"] as const)(
    "retries synchronous hook setup without driver errors when the runtime holder %s",
    async (mode) => {
      vi.stubEnv("UNC_PUBLIC_URL", "https://unc.test");
      const s = await fixture();
      const project = await captured(s.projectId);
      const [runtime] = await seed.db
        .select()
        .from(runtimes)
        .where(eq(runtimes.accountId, s.accountId));
      if (!runtime) throw new Error("missing hook administration runtime");
      const observed = instrumentPostgresPool(first.db.$client);
      const clock = useFakeContentionClock();
      const retrying = barrier(),
        retry = barrier();
      if (mode === "releases before retry") {
        clock.sleep.mockImplementationOnce(() => {
          retrying.release();
          return retry.wait;
        });
      }
      const sent = vi.fn();
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        expect(args[1]).toMatchObject({ type: "ProviderOp", op: { type: "registerWebhook" } });
        await runSendBoundary(args, sent);
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: args[4] ?? "hook",
          accepted: true,
          result: { ok: true, value: { id: "41" } },
        };
      });
      let setup: ReturnType<typeof setupProjectWebhook> | undefined;
      try {
        await second.query("BEGIN");
        await second.query("SELECT id FROM runtimes WHERE id = $1 FOR NO KEY UPDATE", [runtime.id]);
        observed.start();
        const request = (setup = setupProjectWebhook(first.db, project));
        const drained = Promise.allSettled([request]);
        if (mode === "releases before retry") {
          await Promise.race([
            retrying.wait,
            request.then(() => {
              throw new Error("hook setup finished before its fence retried");
            }),
          ]);
        } else {
          await expectUnsent(request, "provider dispatch runtime");
          await expect(request).rejects.toHaveProperty("message", "busy, try again");
          expect(clock.elapsed()).toBe(LOCK_TIMEOUT_CONTENTION_RETRY.budgetMs);
        }
        expectRolledBackSkip(observed.queries, "runtimes");
        expect(sent).not.toHaveBeenCalled();
        expect((await captured(s.projectId)).webhookId).toBeNull();
        await second.query("ROLLBACK");
        retry.release();
        await drained;
        if (mode === "releases before retry") {
          await expect(request).resolves.toBe("registered");
          expect(sent).toHaveBeenCalledTimes(1);
          expect((await captured(s.projectId)).webhookId).toBe("41");
        } else {
          expect(sent).not.toHaveBeenCalled();
        }
        expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
        expect(observed.queries.filter((q) => q.errorCode !== undefined)).toEqual([]);
      } finally {
        await second.query("ROLLBACK");
        retry.release();
        await Promise.allSettled([setup]);
        clock.restore();
        observed.restore();
      }
    },
  );

  it.each(["lookup", "create", "older create evidence"] as const)(
    "retries Result publication %s contention through the real provider fence without losing evidence",
    async (phase) => {
      const s = await fixture();
      const [runtime] = await seed.db
        .select()
        .from(runtimes)
        .where(eq(runtimes.accountId, s.accountId));
      if (!runtime) throw new Error("missing publication runtime");
      const headSha = "a".repeat(40);
      await updateTaskPolicy(seed.db, s.taskId, {
        deliveryCode: "required",
        resultRequirement: "required",
        validationEffort: "off",
      });
      await seed.db
        .update(agents)
        .set({
          runtimeId: runtime.id,
          turnIncarnationId: crypto.randomUUID(),
          state: "working",
        })
        .where(eq(agents.id, s.coordinator.id));
      await seed.db.insert(artifacts).values({
        ...(await allocateProjectArtifactSerial(seed.db, s.taskId)),
        id: ulid(),
        taskId: s.taskId,
        agentId: s.coordinator.id,
        type: "commit",
        title: "Exact contention head",
        refData: { sha: headSha, branch: "b1", message: "Exact contention head" },
      });
      let locked = false;
      let released = false;
      const sent: string[] = [];
      const pr: PullRequestStatus = {
        id: "91",
        number: 91,
        state: "open",
        webUrl: "https://github.com/o/deletion-lease/pull/91",
        sourceRepositoryId: "7",
        targetRepositoryId: "7",
        mergeable: null,
        headBranch: "b1",
        headSha,
        mergeCommitSha: null,
        targetBranch: "main",
        mergedAt: null,
      };
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        const command = args[1];
        if (
          command.type === "ProviderOp" &&
          command.op.type === (phase === "create" ? "createPullRequest" : "findPullRequests") &&
          !locked
        ) {
          await second.query("BEGIN");
          await second.query("SELECT id FROM runtimes WHERE id=$1 FOR UPDATE", [runtime.id]);
          locked = true;
        }
        await runSendBoundary(args);
        if (command.type === "GitPush") {
          await settleGitPush(seed.db, {
            pushId: String(args[4]),
            outcome: { state: "succeeded", headSha },
          });
        }
        if (command.type === "ProviderOp") sent.push(command.op.type);
        const value =
          command.type === "ProviderOp"
            ? command.op.type === "findPullRequests"
              ? phase === "older create evidence" && released
                ? [pr]
                : []
              : {
                  id: pr.id,
                  number: pr.number,
                  webUrl: pr.webUrl,
                  headSha: pr.headSha,
                  sourceRepositoryId: pr.sourceRepositoryId,
                  targetRepositoryId: pr.targetRepositoryId,
                }
            : null;
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: args[4] ?? "publication",
          accepted: true,
          result:
            command.type === "ProviderOp"
              ? { ok: true, value }
              : command.type === "WorktreeStatus"
                ? {
                    gitBacked: true,
                    head: headSha,
                    branch: "b1",
                    dirty: false,
                    assignedBranch: "b1",
                    assignedBranchHead: headSha,
                  }
                : command.type === "GitPush"
                  ? { pushId: args[4], started: true }
                  : { branch: "b1", headSha },
        };
      });
      await deferredPostCommitWork.run([], () =>
        submitResult(
          seed.db,
          {
            taskId: s.taskId,
            projectId: s.projectId,
            coordinatorAgentId: s.coordinator.id,
            executionGeneration: 0,
          },
          { commandId: ulid(), summary: "Contended provider publication", include: [] },
        ),
      );
      const [initial] = await seed.db
        .select()
        .from(taskEffects)
        .where(
          sql`${taskEffects.taskId}=${s.taskId} AND ${taskEffects.effectKind}='result_publish'`,
        );
      if (!initial) throw new Error("missing publication effect");
      const older = new Date("2026-01-01T00:00:00Z");
      if (phase === "older create evidence")
        await seed.db
          .update(taskEffects)
          .set({
            resultPublishStage: "create_dispatched",
            resultPublishCallAttempts: 2,
            resultPublishCallStartedAt: older,
          })
          .where(eq(taskEffects.id, initial.id));
      const worker = await env.session("contended publication worker");
      const observed = instrumentPostgresPool(worker.db.$client);
      observed.start();
      const audit = await installAgentErrorAudit(seed, s.taskId, s.coordinator.id);
      const baseline = await contentionAccounting(seed, initial.id, s.coordinator.id);
      let sweep: ReturnType<typeof runEffectSweep> | undefined;
      try {
        sweep = runEffectSweep(worker.db, { effectIds: [initial.id] });
        const drained = Promise.allSettled([sweep]);
        expect(await sweep).toMatchObject({ claimed: 1, failed: 0 });
        await drained;
        expectRolledBackSkip(observed.queries, "runtimes");
        const [pending] = await seed.db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.id, initial.id));
        expect(pending).toMatchObject({ state: "pending", dispatchedAt: null });
        expect(pending?.availableAt.getTime()).toBeGreaterThan(initial.availableAt.getTime());
        expect(await contentionAccounting(seed, initial.id, s.coordinator.id)).toEqual(baseline);
        expect(
          sent.filter(
            (op) => op === (phase === "create" ? "createPullRequest" : "findPullRequests"),
          ),
        ).toEqual([]);
        if (phase === "older create evidence")
          expect(pending).toMatchObject({
            resultPublishCallAttempts: 2,
            resultPublishCallStartedAt: older,
          });
        else expect(pending?.resultPublishStage).not.toBe("ambiguous_reconciliation");
        await audit.assertClean(env);
        await second.query("ROLLBACK");
        released = true;
        await runEffectSweep(worker.db, {
          effectIds: [initial.id],
          now: await contentionRetryTime(seed, initial.id),
        });
        const [done] = await seed.db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.id, initial.id));
        expect(done?.state).toBe("succeeded");
        expect(sent.filter((op) => op === "createPullRequest")).toHaveLength(
          phase === "older create evidence" ? 0 : 1,
        );
        await audit.assertClean(env);
      } finally {
        await second.query("ROLLBACK");
        await Promise.allSettled([sweep]);
        observed.restore();
        await audit.drop();
        await worker.end();
      }
    },
  );

  it.each([
    ["pat", false, "none"],
    ["pat", true, "none"],
    ["github_app", false, "none"],
    ["github_app", true, "none"],
    ["gitlab_bot", false, "none"],
    ["gitlab_bot", true, "none"],
    ["pat", true, "secret"],
    ["gitlab_bot", true, "secret"],
    ["pat", false, "repository"],
    ["github_app", true, "repository"],
  ] as const)(
    "frozen %s dispatch (projectless=%s, mutation=%s) admits runtime before queued project readers",
    async (kind, projectless, mutation) => {
      const s = await fixture(null, kind === "gitlab_bot" ? "gitlab" : "github");
      if (kind === "github_app")
        await seed.db.insert(accountIntegrations).values({
          id: "order-app",
          accountId: s.accountId,
          provider: "github_app",
          externalId: "4242",
          displayName: "Order",
          accessMode: "selected_projects",
          config: {
            targetLogin: "o",
            targetType: "Organization",
            repositorySelection: "selected",
            suspendedAt: null,
            boundByUserId: null,
            coverageSyncedAt: new Date().toISOString(),
          },
          coverage: [{ repoId: "7", fullName: "o/deletion-lease", key: "o/deletion-lease" }],
        });
      if (kind === "github_app")
        await seed.db.insert(accountIntegrationProjects).values({
          accountId: s.accountId,
          accountIntegrationId: "order-app",
          projectId: s.projectId,
        });
      if (kind === "gitlab_bot")
        await seedGitlabBot(seed.db, {
          accountId: s.accountId,
          host: "gitlab.com",
          grants: [s.projectId],
          memberships: [{ kind: "group", path: "o", accessLevel: 40 }],
        });
      const project = await captured(s.projectId);
      const frozen = await freezeForgeProjectConnection(seed.db, project);
      if (!frozen) throw new Error("missing frozen authority");
      expect(frozen.config.via).toBe(kind === "pat" ? "pat" : "installation");
      const [runtime] = await seed.db
        .select()
        .from(runtimes)
        .where(eq(runtimes.accountId, s.accountId));
      if (!runtime?.activeConnectionId || runtime.activeConnectionSeq === null)
        throw new Error("missing runtime session");
      const cleanupProjectId = `000-cleanup-${s.projectId}`;
      const cleanupId = randomUUID();
      if (projectless) {
        await seed.db
          .insert(projects)
          .values({ id: cleanupProjectId, accountId: s.accountId, slug: "cleanup-owner" });
        await seed.db.insert(projectHookCleanups).values({
          id: cleanupId,
          accountId: s.accountId,
          projectId: cleanupProjectId,
          provider: frozen.provider,
          repoUrl: frozen.repository.url,
          hookId: "retained-hook",
          claimToken: "cleanup-claim",
          claimUntil: new Date(Date.now() + LATER),
        });
      }
      const authority = sessionAuthority(
        runtime.id,
        runtime.activeConnectionId,
        runtime.activeConnectionSeq,
      );
      const writer = await env.session("project writer");
      const runtimeHeld = barrier(),
        requestProject = barrier(),
        releaseRuntime = barrier();
      // This actor represents capacity-owned work. Its project read must queue
      // behind the project writer without closing a cycle through dispatch.
      const capacity = second.db.transaction(async (tx) => {
        await lockRuntimeCapacity(tx, runtime.id);
        runtimeHeld.release();
        await requestProject.wait;
        await tx.execute(sql`SELECT id FROM projects WHERE id = ${s.projectId} FOR SHARE`);
        await releaseRuntime.wait;
      });
      const capacitySettled = Promise.allSettled([capacity]);
      await runtimeHeld.wait;
      const sent = vi.fn();
      const dispatch = (retainFrozen = true) =>
        executeDispatchPolicy(
          { db: first.db, authority },
          {
            kind: "git-provider",
            args: {
              runtime: { id: runtime.id },
              snapshot: {
                accountId: s.accountId,
                provider: project.gitProvider,
                repoUrl: project.repoUrl,
                ...(retainFrozen ? { frozenForgeAuthority: frozen } : {}),
                ...(projectless
                  ? {
                      hookCleanup: {
                        id: cleanupId,
                        projectId: cleanupProjectId,
                        claimToken: "cleanup-claim",
                      },
                    }
                  : { projectId: s.projectId }),
                forgeRepoId: "7",
              },
              op: { type: "getPostingIdentity", expectedRepositoryId: "7" },
              deadlineAt: Date.now() + 60_000,
              callBudgetMs: 10_000,
              nonWaiting: true,
            },
          },
          sent,
        );
      const revoker = await env.session("installation revoker");
      const atRuntime = barrier();
      const releaseWorker = barrier();
      const acquire = rowLocks.acquireRowLocks;
      const park = vi.spyOn(rowLocks, "acquireRowLocks").mockImplementation(async (...args) => {
        if (args[1].site === "provider dispatch runtime") {
          atRuntime.release();
          await releaseWorker.wait;
        }
        return acquire(...args);
      });
      const observed = instrumentPostgresPool(first.db.$client);
      observed.start();
      const busyDispatch = dispatch();
      const dispatched = Promise.allSettled([busyDispatch]);
      let revoked: ReturnType<PostgresSession["query"]> | undefined;
      let revocationSettled:
        | Promise<PromiseSettledResult<Awaited<ReturnType<PostgresSession["query"]>>>[]>
        | undefined;
      let revokerOpen = false;
      try {
        await Promise.race([
          atRuntime.wait,
          busyDispatch.then(() => {
            throw new Error("Dispatch missed the runtime barrier");
          }),
        ]);
        if (frozen.config.via === "installation") {
          await revoker.query("BEGIN");
          revokerOpen = true;
          revoked = revoker.query(
            kind === "github_app"
              ? "DELETE FROM account_integration_projects WHERE account_integration_id = $1"
              : "UPDATE account_integrations SET access_revision = access_revision + 1 WHERE id = $1",
            [frozen.config.integrationId],
          );
          revocationSettled = Promise.allSettled([revoked]);
          expect(await env.waitUntilBlocked(revoker, { operation: revoked })).toContain(first.pid);
        }
        await writer.query("BEGIN");
        await writer.query("SET LOCAL lock_timeout = '2s'");
        // A premature frozen project/secret fence makes these NOWAIT probes fail.
        await writer.query("SELECT id FROM projects WHERE id = $1 FOR NO KEY UPDATE NOWAIT", [
          s.projectId,
        ]);
        await writer.query(
          "SELECT id FROM secrets WHERE account_id = $1 FOR NO KEY UPDATE NOWAIT",
          [s.accountId],
        );
        if (mutation === "secret")
          await writer.query(
            "UPDATE secrets SET updated_at = updated_at + interval '1 second' WHERE account_id = $1",
            [s.accountId],
          );
        if (mutation === "repository")
          await writer.query("UPDATE projects SET forge_repo_id = '999' WHERE id = $1", [
            s.projectId,
          ]);
        if (projectless)
          await writer.query("SELECT id FROM projects WHERE id = $1 FOR NO KEY UPDATE NOWAIT", [
            cleanupProjectId,
          ]);
        requestProject.release();
        expect(await env.waitUntilBlocked(second, { operation: capacity })).toContain(writer.pid);
        expect(sent).not.toHaveBeenCalled();
        releaseWorker.release();
        await expectUnsent(busyDispatch, "provider dispatch runtime");
        expectRolledBackSkip(observed.queries, "runtimes");
        expect(sent).not.toHaveBeenCalled();
        await revoked;
        if (revokerOpen) {
          await revoker.query("ROLLBACK");
          revokerOpen = false;
        }
        await writer.query("COMMIT");
        releaseRuntime.release();
        await capacity;
        if (mutation === "none") {
          await dispatch();
          expect(sent).toHaveBeenCalledTimes(1);
          sent.mockClear();
          observed.start();
          await writer.query("BEGIN");
          await writer.query("SELECT id FROM projects WHERE id = $1 FOR NO KEY UPDATE", [
            projectless ? cleanupProjectId : s.projectId,
          ]);
          const busyProject = dispatch();
          await expectUnsent(busyProject, "forge project owner");
          expectRolledBackSkip(observed.queries, "projects");
          expect(sent).not.toHaveBeenCalled();
          if (kind === "pat" && !projectless) {
            observed.start();
            await expectUnsent(dispatch(false), "provider dispatch project");
            expectRolledBackSkip(observed.queries, "projects");
            expect(sent).not.toHaveBeenCalled();
          }
          await writer.query("ROLLBACK");
          await dispatch();
          expect(sent).toHaveBeenCalledTimes(1);
        } else {
          await expect(dispatch()).rejects.toMatchObject({
            name: "FrozenForgeAuthorityStaleError",
          });
          expect(sent).not.toHaveBeenCalled();
        }
      } finally {
        requestProject.release();
        releaseRuntime.release();
        releaseWorker.release();
        await writer.query("ROLLBACK");
        await capacitySettled;
        await dispatched;
        await revocationSettled;
        if (revokerOpen) await revoker.query("ROLLBACK");
        park.mockRestore();
        observed.restore();
      }
    },
  );

  it.each([
    ["runtimes", "repository runtime reachability"],
    ["projects", "project row"],
    ["tasks", "repository runtime task"],
    ["agents", "repository runtime fallback agent"],
  ] as const)("certifies an unsent repository command when %s is held", async (table, site) => {
    const s = await fixture();
    const [runtime] = await seed.db
      .select()
      .from(runtimes)
      .where(eq(runtimes.accountId, s.accountId));
    if (!runtime?.activeConnectionId || runtime.activeConnectionSeq === null)
      throw new Error("missing runtime session");
    await seed.db.update(tasks).set({ runtimeId: null }).where(eq(tasks.id, s.taskId));
    await seed.db
      .update(agents)
      .set({ runtimeId: runtime.id })
      .where(eq(agents.id, s.coordinator.id));
    const authority = sessionAuthority(
      runtime.id,
      runtime.activeConnectionId,
      runtime.activeConnectionSeq,
    );
    const target = {
      taskId: s.taskId,
      projectId: s.projectId,
      runtimeId: runtime.id,
      taskRuntimeId: null,
      fallbackAgentId: s.coordinator.id,
    };
    const sent = vi.fn();
    const send = () =>
      executeDispatchPolicy(
        { db: first.db, authority },
        { kind: "repo-runtime", args: { target, nonWaiting: true } },
        sent,
      );
    const observed = instrumentPostgresPool(first.db.$client);
    await second.query("BEGIN");
    try {
      const ids = {
        runtimes: runtime.id,
        projects: s.projectId,
        tasks: s.taskId,
        agents: s.coordinator.id,
      };
      await second.query(`SELECT id FROM ${table} WHERE id = $1 FOR NO KEY UPDATE`, [ids[table]]);
      observed.start();
      await expectUnsent(send(), site);
      expectRolledBackSkip(observed.queries, table);
      expect(sent).not.toHaveBeenCalled();
      await second.query("ROLLBACK");
      await send();
      expect(sent).toHaveBeenCalledTimes(1);
    } finally {
      await second.query("ROLLBACK");
      observed.restore();
    }
  });

  it("reproduces the observed three-backend cycle with a queued project writer", async () => {
    const s = await fixture();
    const [runtime] = await seed.db
      .select()
      .from(runtimes)
      .where(eq(runtimes.accountId, s.accountId));
    if (!runtime) throw new Error("runtime missing");
    const writer = await env.session("queued project writer");
    const projectHeld = barrier(),
      runtimeHeld = barrier(),
      readProject = barrier(),
      takeCapacity = barrier();
    // Seed the tuple wait queue before releasing the first SHARE reader.
    // A fresh SHARE reader can otherwise bypass a writer waiting on a SHARE
    // multixact, which does not reproduce the observed queued-reader edge.
    await seed.query("BEGIN");
    await seed.query("SELECT id FROM projects WHERE id = $1 FOR NO KEY UPDATE", [s.projectId]);
    const projectFirst = first.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM projects WHERE id = ${s.projectId} FOR SHARE`);
      projectHeld.release();
      await takeCapacity.wait;
      await lockRuntimeCapacity(tx, runtime.id);
    });
    const firstSettled = Promise.allSettled([projectFirst]);
    expect(await env.waitUntilBlocked(first, { operation: projectFirst })).toContain(seed.pid);
    const runtimeFirst = second.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM runtimes WHERE id = ${runtime.id} FOR SHARE`);
      runtimeHeld.release();
      await readProject.wait;
      await tx.execute(sql`SELECT id FROM projects WHERE id = ${s.projectId} FOR SHARE`);
    });
    const secondSettled = Promise.allSettled([runtimeFirst]);
    await runtimeHeld.wait;
    const writing = writer.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM projects WHERE id = ${s.projectId} FOR NO KEY UPDATE`);
    });
    const thirdSettled = Promise.allSettled([writing]);
    try {
      expect(await env.waitUntilBlocked(writer, { operation: writing })).toContain(first.pid);
      readProject.release();
      expect(await env.waitUntilBlocked(second, { operation: runtimeFirst })).toContain(writer.pid);
      await seed.query("COMMIT");
      await projectHeld.wait;
      takeCapacity.release();
      const results = (await Promise.all([firstSettled, secondSettled, thirdSettled])).flat();
      expect(
        results
          .filter((r) => r.status === "rejected")
          .map((r) => (r.reason instanceof Error ? pgErrorInfo(r.reason).code : null)),
      ).toContain("40P01");
    } finally {
      await seed.query("ROLLBACK");
      readProject.release();
      takeCapacity.release();
      await Promise.all([firstSettled, secondSettled, thirdSettled]);
    }
  });

  async function captured(projectId: string) {
    const [row] = await seed.db
      .select(projectRepoSelection())
      .from(projects)
      .where(eq(projects.id, projectId));
    if (!row) throw new Error("project missing");
    return row;
  }

  /**
   * A runtime that answers provider ops; the first op of `hold` stays in flight
   * until released. `leaseAtSend` records the committed lease columns of the
   * named table as the op is sent; `answer` overrides an op's result.
   */
  function remote(
    hold?: string,
    leaseAtSend?: { table: string; id: () => string },
    answer?: (op: ProviderOperation) => ProviderAnswer | undefined,
  ) {
    const ops: ProviderOperation[] = [];
    const sent: string[] = [];
    const deleted: string[] = [];
    const entered = barrier();
    const release = barrier();
    let held = false;
    const leases: (string | null)[] = [];
    let nextId = 41;
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      const command = args[1];
      await runSendBoundary(args);
      if (command.type !== "ProviderOp") throw new Error("Expected a provider operation");
      const op = command.op;
      ops.push(op);
      sent.push(op.type);
      if (op.type === "deleteWebhook") deleted.push(op.webhookId);
      if (leaseAtSend) {
        const [row] = await env.readCommitted<{ until: string | null }>(
          `SELECT provider_dispatch_lease_until::text AS until FROM ${leaseAtSend.table} WHERE id = $1`,
          [leaseAtSend.id()],
        );
        leases.push(row?.until ?? null);
      }
      if (op.type === hold && !held) {
        held = true;
        entered.release();
        await release.wait;
      }
      const value =
        op.type === "registerWebhook"
          ? { id: String(nextId++), signed: true, pendingActivation: false }
          : op.type === "checkBranch"
            ? { exists: true }
            : null;
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: args[4] ?? "test",
        accepted: true,
        result: answer?.(op) ?? { ok: true, value },
      };
    });
    return {
      ops,
      sent,
      deleted,
      leases,
      entered: entered.wait,
      release: () => {
        release.release();
      },
    };
  }

  const deleteProject = (db: AppDb, s: { accountId: string; projectId: string; userId: string }) =>
    deleteOrAcceptHardDeletion(db, {
      target: { kind: "project", accountId: s.accountId, projectId: s.projectId },
      actorUserId: s.userId,
      forceAbandonSlackCanvases: false,
      forceAbandonSlackTokens: false,
    });

  const deleteAccount = (db: AppDb, s: { accountId: string; userId: string }) =>
    deleteOrAcceptHardDeletion(db, {
      target: { kind: "account", accountId: s.accountId },
      actorUserId: s.userId,
      forceAbandonSlackCanvases: false,
      forceAbandonSlackTokens: false,
    });

  async function accountExists(accountId: string) {
    return (
      (await env.readCommitted("SELECT id FROM accounts WHERE id = $1", [accountId])).length === 1
    );
  }

  async function projectExists(projectId: string) {
    return (
      (await env.readCommitted("SELECT id FROM projects WHERE id = $1", [projectId])).length === 1
    );
  }

  async function storedPat(projectId: string) {
    return env.readCommitted("SELECT id FROM secrets WHERE scope = 'project' AND scope_id = $1", [
      projectId,
    ]);
  }

  async function leasedEffect(taskId: string) {
    const [effect] = await seed.db
      .insert(taskEffects)
      .values({
        id: ulid(),
        taskId,
        effectKind: "webhook_ci_completion",
        target: `artifact-${ulid()}`,
        payload: {},
        originCycle: 1,
        state: "leased",
        attemptState: "claimed",
        leaseToken: `lease-${ulid()}`,
        leaseExpiresAt: new Date(Date.now() + LATER),
      })
      .returning();
    if (!effect?.leaseToken) throw new Error("effect missing");
    return { id: effect.id, leaseToken: effect.leaseToken };
  }

  /** One provider read under a Forge effect's identity, as an effect handler makes it. */
  const effectRead = (db: AppDb, projectId: string, ref: { id: string; leaseToken: string }) =>
    withProviderEffectDispatch(db, ref, async () =>
      (await createGitProviderForProject(db, { projectId, actor: null })).checkBranch("main"),
    );

  /** Begin one lease the way a provider dispatch prelude does, then read its high-water. */
  async function beginLease(
    s: { accountId: string; projectId: string },
    owner: ProviderDispatchOwner,
    maxCallMs: number,
    table: string,
  ) {
    await seed.db.transaction(async (tx) => {
      await prepareProviderDispatchAccount(tx, s.accountId);
      await lockNormalWorkProjects(tx, [s.projectId]);
      await beginProviderDispatchLease(tx, owner, maxCallMs);
    });
    const [row] = await env.readCommitted<{ until: Date }>(
      `SELECT provider_dispatch_lease_until AS until FROM ${table} WHERE id = $1`,
      [owner.id],
    );
    if (!row) throw new Error(`${table} lease missing`);
    return row.until;
  }

  it("deletes at once when no provider call holds a lease", async () => {
    const s = await fixture();
    await expect(deleteProject(second.db, s)).resolves.toEqual({ status: "deleted" });
    expect(await projectExists(s.projectId)).toBe(false);
  });

  it("defers behind a live Forge effect lease, keeps credentials, and the job completes after expiry", async () => {
    const s = await fixture();
    const ref = await leasedEffect(s.taskId);
    const runtime = remote("checkBranch", { table: "task_effects", id: () => ref.id });
    const read = effectRead(first.db, s.projectId, ref);
    await runtime.entered;
    // The lease committed before the op reached the runtime.
    expect(runtime.leases).toEqual([expect.any(String)]);

    await expect(deleteProject(second.db, s)).resolves.toEqual({ status: "deleting" });
    expect(await projectExists(s.projectId)).toBe(true);
    expect(await storedPat(s.projectId)).toHaveLength(1);

    runtime.release();
    await expect(read).resolves.toEqual({ exists: true });
    // The call returned, but its high-water still covers it.
    await drainDueJob(seed.db, "hard-deletion-completion", new Date(Date.now() + LATER));
    expect(await projectExists(s.projectId)).toBe(true);
    expect(await storedPat(s.projectId)).toHaveLength(1);

    await seed.query(
      "UPDATE task_effects SET provider_dispatch_lease_until = clock_timestamp() - interval '1 second' WHERE id = $1",
      [ref.id],
    );
    await drainDueJob(seed.db, "hard-deletion-completion", new Date(Date.now() + 2 * LATER));
    expect(await projectExists(s.projectId)).toBe(false);
    expect(await storedPat(s.projectId)).toEqual([]);
  });

  it("a member's replay keeps the owner's accepted request and its consent", async () => {
    const s = await fixture();
    const ref = await leasedEffect(s.taskId);
    const runtime = remote("checkBranch");
    const read = effectRead(first.db, s.projectId, ref);
    await runtime.entered;
    await expect(
      deleteOrAcceptHardDeletion(second.db, {
        target: { kind: "project", accountId: s.accountId, projectId: s.projectId },
        actorUserId: s.userId,
        forceAbandonSlackCanvases: true,
        forceAbandonSlackTokens: false,
      }),
    ).resolves.toEqual({ status: "deleting" });
    await seed.query("INSERT INTO users (id, name, email) VALUES ($1, 'Member', $2)", [
      `member-${s.projectId}`,
      `member-${s.projectId}@example.test`,
    ]);
    await expect(
      deleteOrAcceptHardDeletion(second.db, {
        target: { kind: "project", accountId: s.accountId, projectId: s.projectId },
        actorUserId: `member-${s.projectId}`,
        forceAbandonSlackCanvases: false,
        forceAbandonSlackTokens: false,
      }),
    ).resolves.toEqual({ status: "deleting" });
    expect(
      await env.readCommitted(
        "SELECT requested_by_user_id, force_abandon_slack_canvases, blocked_reason FROM hard_deletion_requests WHERE id = $1",
        [s.projectId],
      ),
    ).toEqual([
      {
        requested_by_user_id: s.userId,
        force_abandon_slack_canvases: true,
        blocked_reason: null,
      },
    ]);

    runtime.release();
    await read;
    await seed.query(
      "UPDATE task_effects SET provider_dispatch_lease_until = clock_timestamp() - interval '1 second' WHERE id = $1",
      [ref.id],
    );
    await drainDueJob(seed.db, "hard-deletion-completion", new Date(Date.now() + LATER));
    expect(await projectExists(s.projectId)).toBe(false);
  });

  it("refuses a lease that starts after the deletion clock", async () => {
    const s = await fixture();
    const held = await leasedEffect(s.taskId);
    const runtime = remote("checkBranch");
    const read = effectRead(first.db, s.projectId, held);
    await runtime.entered;
    await expect(deleteProject(second.db, s)).resolves.toEqual({ status: "deleting" });

    const late = await leasedEffect(s.taskId);
    await expect(effectRead(seed.db, s.projectId, late)).rejects.toThrow(
      "Project is being deleted",
    );
    expect(runtime.sent).toEqual(["checkBranch"]);
    expect(
      await env.readCommitted(
        "SELECT provider_dispatch_lease_until FROM task_effects WHERE id = $1 AND provider_dispatch_lease_until IS NOT NULL",
        [late.id],
      ),
    ).toEqual([]);
    runtime.release();
    await read;
  });

  it("never shortens an earlier live lease on a retry", async () => {
    const s = await fixture();
    const effect = await leasedEffect(s.taskId);
    const registrationId = randomUUID();
    await seed.db.insert(projectWebhookRegistrations).values({
      id: registrationId,
      projectId: s.projectId,
      repoUrl: GITHUB_REPO,
      provider: "github",
      purpose: "register",
      state: "creating",
    });
    const cleanupId = randomUUID();
    await seed.db.insert(projectHookCleanups).values({
      id: cleanupId,
      accountId: s.accountId,
      projectId: s.projectId,
      repoUrl: GITHUB_REPO,
      provider: "github",
      hookId: "hook-retry",
      claimToken: "claim",
      claimUntil: new Date(Date.now() + LATER),
    });
    const owners: [ProviderDispatchOwner, string][] = [
      [{ kind: "effect", id: effect.id, leaseToken: effect.leaseToken }, "task_effects"],
      [{ kind: "webhook_registration", id: registrationId }, "project_webhook_registrations"],
      [{ kind: "hook_cleanup", id: cleanupId, claimToken: "claim" }, "project_hook_cleanups"],
    ];
    for (const [owner, table] of owners) {
      const long = await beginLease(s, owner, 200_000, table);
      const retry = await beginLease(s, owner, 1_000, table);
      expect(retry.getTime(), owner.kind).toBe(long.getTime());
    }
  });

  it.each(["registerWebhook", "deleteWebhook"] as const)(
    "a GitHub %s holds a lease that deletion waits on",
    async (op) => {
      vi.stubEnv("UNC_PUBLIC_URL", "https://unc.test");
      const s = await fixture(op === "deleteWebhook" ? "hook-old" : null);
      const runtime = remote(op);
      const setup = setupProjectWebhook(first.db, await captured(s.projectId)).catch(
        (error: Error) => error,
      );
      await runtime.entered;
      const table =
        op === "registerWebhook" ? "project_webhook_registrations" : "project_hook_cleanups";
      expect(
        await env.readCommitted(
          `SELECT id FROM ${table} WHERE project_id = $1 AND provider_dispatch_lease_until > clock_timestamp()`,
          [s.projectId],
        ),
      ).toHaveLength(1);

      await expect(deleteProject(second.db, s)).resolves.toEqual({ status: "deleting" });
      expect(await storedPat(s.projectId)).toHaveLength(1);
      runtime.release();
      await setup;

      await seed.query(
        `UPDATE ${table} SET provider_dispatch_lease_until = clock_timestamp() - interval '1 second' WHERE project_id = $1`,
        [s.projectId],
      );
      await drainDueJob(seed.db, "hard-deletion-completion", new Date(Date.now() + LATER));
      expect(await projectExists(s.projectId)).toBe(false);
      // The hook registration installed during deletion is removed before its owner goes.
      expect(runtime.sent).toEqual(
        op === "registerWebhook" ? ["registerWebhook", "deleteWebhook"] : ["deleteWebhook"],
      );
      expect(runtime.deleted).toEqual(op === "registerWebhook" ? ["41"] : ["hook-old"]);
    },
  );

  it("removes an installed project hook before the project goes", async () => {
    const s = await fixture("hook-installed");
    const runtime = remote();
    await expect(deleteProject(second.db, s)).resolves.toEqual({ status: "deleted" });
    expect(await projectExists(s.projectId)).toBe(false);
    expect(runtime.sent).toEqual(["deleteWebhook"]);
    expect(runtime.deleted).toEqual(["hook-installed"]);
  });

  it("removes every installed hook before the account goes", async () => {
    const s = await fixture("hook-account");
    const runtime = remote();
    await expect(deleteAccount(second.db, s)).resolves.toEqual({ status: "deleted" });
    expect(await accountExists(s.accountId)).toBe(false);
    expect(runtime.deleted).toEqual(["hook-account"]);
    expect(
      await env.readCommitted("SELECT id FROM project_hook_cleanups WHERE hook_id = $1", [
        "hook-account",
      ]),
    ).toEqual([]);
  });

  /** An interrupted registration attempt: its create never reported an id. */
  async function interruptedRegistration(projectId: string, provider: "github" | "gitlab") {
    const id = randomUUID();
    await seed.db.insert(projectWebhookRegistrations).values({
      id,
      projectId,
      repoUrl: provider === "github" ? GITHUB_REPO : GITLAB_REPO,
      provider,
      purpose: "register",
      state: "unknown",
    });
    return id;
  }

  const cleanupRows = (projectId: string) =>
    env.readCommitted<{
      completed: boolean;
      outcome: string | null;
      waiting: boolean;
      claimed: boolean;
    }>(
      `SELECT completed_at IS NOT NULL AS completed, outcome,
         coalesce(retry_not_before > clock_timestamp(), false) AS waiting,
         coalesce(claim_until > clock_timestamp(), false) AS claimed
       FROM project_hook_cleanups WHERE project_id = $1 ORDER BY id`,
      [projectId],
    );

  it("recovers a GitLab registration whose create never answered, then deletes the hook it finds", async () => {
    vi.stubEnv("UNC_PUBLIC_URL", "https://unc.test");
    const s = await fixture(null, "gitlab");
    const registrationId = await interruptedRegistration(s.projectId, "gitlab");
    const runtime = remote(undefined, undefined, (op) =>
      op.type === "findWebhookRegistration" ? { ok: true, value: { id: "66" } } : undefined,
    );
    await expect(deleteProject(second.db, s)).resolves.toEqual({ status: "deleted" });
    expect(await projectExists(s.projectId)).toBe(false);
    expect(runtime.sent).toEqual(["findWebhookRegistration", "deleteWebhook"]);
    expect(runtime.ops[0]).toMatchObject({
      registrationId,
      webhookUrl: `https://unc.test/api/webhooks/${s.projectId}`,
    });
    expect(runtime.deleted).toEqual(["66"]);
    expect(await env.readCommitted("SELECT id FROM hard_deletion_outcomes")).toEqual([]);
  });

  it("a GitLab registration the lookup finds no hook for completes without a delete", async () => {
    vi.stubEnv("UNC_PUBLIC_URL", "https://unc.test");
    const s = await fixture(null, "gitlab");
    await interruptedRegistration(s.projectId, "gitlab");
    const runtime = remote(undefined, undefined, (op) =>
      op.type === "findWebhookRegistration" ? { ok: true, value: { id: null } } : undefined,
    );
    await expect(deleteProject(second.db, s)).resolves.toEqual({ status: "deleted" });
    expect(await projectExists(s.projectId)).toBe(false);
    expect(runtime.sent).toEqual(["findWebhookRegistration"]);
    expect(await env.readCommitted("SELECT id FROM hard_deletion_outcomes")).toEqual([]);
  });

  it("a GitHub registration nothing can look up is abandoned on the request, and the outcome outlives the project", async () => {
    const s = await fixture();
    const registrationId = await interruptedRegistration(s.projectId, "github");
    const runtime = remote();
    await expect(deleteProject(second.db, s)).resolves.toEqual({ status: "deleted" });
    expect(await projectExists(s.projectId)).toBe(false);
    expect(runtime.sent).toEqual([]);
    expect(await loadProjectDeletionOutcomes(seed.db, s.accountId)).toEqual([
      {
        id: s.projectId,
        kind: "project",
        name: expect.any(String) as string,
        completedAt: expect.any(Date) as Date,
        abandonedHooks: [
          {
            projectId: s.projectId,
            repoUrl: GITHUB_REPO,
            hookId: `unknown, registration attempt ${registrationId}`,
            reason: "The registration's outcome is unknown and GitHub cannot look it up",
            at: expect.any(String) as string,
          },
        ],
      },
    ]);
  });

  const accountRuntime = async (accountId: string) => {
    const [row] = await seed.db
      .select({ id: runtimes.id })
      .from(runtimes)
      .where(eq(runtimes.accountId, accountId));
    if (!row) throw new Error("account runtime missing");
    return row.id;
  };
  const sleepRuntime = (runtimeId: string) =>
    seed.db
      .update(runtimes)
      .set({
        status: "idle",
        activeConnectionId: null,
        activeConnectionSeq: null,
        connectionLeaseAt: null,
      })
      .where(eq(runtimes.id, runtimeId));
  const hookWait = (projectId: string) =>
    env.readCommitted<{
      completed: boolean;
      outcome: string | null;
      attempts: number;
      failed: boolean;
      claimed: boolean;
      due: boolean;
    }>(
      `SELECT completed_at IS NOT NULL AS completed, outcome, retry_attempts AS attempts,
         (retry_first_failed_at IS NOT NULL OR retry_not_before IS NOT NULL) AS failed,
         claim_token IS NOT NULL AS claimed, due_at IS NOT NULL AS due
       FROM project_hook_cleanups WHERE project_id = $1`,
      [projectId],
    );

  it("a sleeping runtime holds the deletion's hook teardown uncharged and it completes after the handshake", async () => {
    const s = await fixture("hook-sleeping");
    const runtimeId = await accountRuntime(s.accountId);
    await sleepRuntime(runtimeId);
    const runtime = remote();
    await expect(deleteProject(second.db, s)).resolves.toEqual({ status: "deleting" });
    expect(runtime.sent).toEqual([]);
    expect(await hookWait(s.projectId)).toEqual([
      { completed: false, outcome: null, attempts: 0, failed: false, claimed: false, due: true },
    ]);
    expect(
      await env.readCommitted(
        "SELECT retry_attempts AS attempts, coalesce(retry_not_before <= clock_timestamp() + interval '10 seconds', true) AS short FROM hard_deletion_requests WHERE id = $1",
        [s.projectId],
      ),
    ).toEqual([{ attempts: 0, short: true }]);
    expect(await hasRuntimeDueWork(seed.db, runtimeId)).toBe(true);
    await connectTestRuntime(seed.db, runtimeId);
    await seed.query(
      "UPDATE hard_deletion_requests SET due_at = clock_timestamp() - interval '1 second' WHERE id = $1",
      [s.projectId],
    );
    await drainDueJob(seed.db, "hard-deletion-completion", new Date(Date.now() + LATER));
    expect(runtime.deleted).toEqual(["hook-sleeping"]);
    expect(await projectExists(s.projectId)).toBe(false);
    expect(await loadProjectDeletionOutcomes(seed.db, s.accountId)).toEqual([]);
  });

  it("a deletion without hooks completes while its only runtime sleeps", async () => {
    const s = await fixture();
    await sleepRuntime(await accountRuntime(s.accountId));
    const runtime = remote();
    await expect(deleteProject(second.db, s)).resolves.toEqual({ status: "deleted" });
    expect(runtime.sent).toEqual([]);
    expect(await projectExists(s.projectId)).toBe(false);
  });

  it("a claimed hook teardown that finds no socket re-arms uncharged and deletes the hook on the next run", async () => {
    const s = await fixture("hook-race");
    const runtime = remote();
    vi.mocked(sendRuntimeCommand).mockRejectedValueOnce(
      new CommandNotDispatchedError("runtime socket closed"),
    );
    await expect(deleteProject(second.db, s)).resolves.toEqual({ status: "deleting" });
    expect(await hookWait(s.projectId)).toEqual([
      { completed: false, outcome: null, attempts: 0, failed: false, claimed: false, due: true },
    ]);
    expect(
      await env.readCommitted("SELECT webhook_id FROM projects WHERE id = $1", [s.projectId]),
    ).toEqual([{ webhook_id: "hook-race" }]);
    expect(runtime.deleted).toEqual([]);
    await seed.query(
      "UPDATE hard_deletion_requests SET due_at = clock_timestamp() - interval '1 second' WHERE id = $1",
      [s.projectId],
    );
    await seed.query(
      "UPDATE project_hook_cleanups SET due_at = clock_timestamp() - interval '1 second' WHERE project_id = $1",
      [s.projectId],
    );
    await drainDueJob(seed.db, "hard-deletion-completion", new Date(Date.now() + LATER));
    expect(runtime.deleted).toEqual(["hook-race"]);
    expect(await projectExists(s.projectId)).toBe(false);
    expect(await loadProjectDeletionOutcomes(seed.db, s.accountId)).toEqual([]);
  });

  it("a transient hook failure waits out its backoff for every caller, keeps the credentials, and gives up only after 24 hours", async () => {
    const s = await fixture("hook-flaky");
    const runtime = remote(undefined, undefined, (op) =>
      op.type === "deleteWebhook"
        ? { ok: false, error: { class: "transient", message: "GitHub is unavailable" } }
        : undefined,
    );
    await expect(deleteAccount(second.db, s)).resolves.toEqual({ status: "deleting" });
    expect(runtime.sent).toEqual(["deleteWebhook"]);
    // The request waits for the hook's backoff, whoever attempts next.
    expect(
      await env.readCommitted(
        `SELECT c.completed_at IS NULL AS pending, c.retry_attempts AS attempts,
           r.retry_not_before = c.retry_not_before AS aligned
         FROM project_hook_cleanups c JOIN hard_deletion_requests r ON r.id = $2
         WHERE c.project_id = $1`,
        [s.projectId, s.accountId],
      ),
    ).toEqual([{ pending: true, attempts: 1, aligned: true }]);
    await seed.query(
      "UPDATE project_hook_cleanups SET retry_not_before = clock_timestamp() + interval '1 hour' WHERE project_id = $1",
      [s.projectId],
    );
    await seed.query(
      "UPDATE hard_deletion_requests SET retry_not_before = clock_timestamp() + interval '1 hour' WHERE id = $1",
      [s.accountId],
    );

    // A replayed Delete inside the backoff reports the status without an attempt,
    // and the job's attempt leaves the hook to its backoff.
    await expect(deleteAccount(first.db, s)).resolves.toEqual({ status: "deleting" });
    expect(runtime.sent).toEqual(["deleteWebhook"]);
    await seed.query(
      "UPDATE hard_deletion_requests SET retry_not_before = NULL, due_at = clock_timestamp() - interval '1 second' WHERE id = $1",
      [s.accountId],
    );
    await drainDueJob(seed.db, "hard-deletion-completion");
    expect(runtime.sent).toEqual(["deleteWebhook"]);
    expect(await accountExists(s.accountId)).toBe(true);
    expect(await storedPat(s.projectId)).toHaveLength(1);
    expect(
      await env.readCommitted("SELECT webhook_id FROM projects WHERE id = $1", [s.projectId]),
    ).toEqual([{ webhook_id: "hook-flaky" }]);

    // Backdate eligible demand so sub-millisecond timestamps cannot exceed the drain clock.
    // Many failures inside the 24 hours never give up.
    const due = async (failingFor: string) => {
      await seed.query(
        `UPDATE project_hook_cleanups SET retry_attempts = 40,
           retry_first_failed_at = clock_timestamp() - $2::interval,
           retry_not_before = clock_timestamp() - interval '1 second'
         WHERE project_id = $1`,
        [s.projectId, failingFor],
      );
      await seed.query(
        "UPDATE hard_deletion_requests SET retry_not_before = NULL, due_at = clock_timestamp() - interval '1 second' WHERE id = $1",
        [s.accountId],
      );
      const drained = await drainDueJob(seed.db, "hard-deletion-completion");
      expect(drained.claimed).toBe(1);
      expect(drained.errors).toEqual([]);
    };
    await due("23 hours");
    expect(runtime.sent).toEqual(["deleteWebhook", "deleteWebhook"]);
    expect(await accountExists(s.accountId)).toBe(true);
    expect(await cleanupRows(s.projectId)).toEqual([
      { completed: false, outcome: null, waiting: true, claimed: false },
    ]);

    // The 24-hour deadline abandons the hook without another provider call.
    await due("24 hours 1 minute");
    expect(runtime.sent).toEqual(["deleteWebhook", "deleteWebhook"]);
    expect(await accountExists(s.accountId)).toBe(false);
    const outcomes = await loadAccountDeletionOutcomes(seed.db, s.userId);
    expect(outcomes).toEqual([
      {
        id: s.accountId,
        kind: "account",
        name: expect.any(String) as string,
        completedAt: expect.any(Date) as Date,
        abandonedHooks: [
          {
            projectId: s.projectId,
            repoUrl: GITHUB_REPO,
            hookId: "hook-flaky",
            reason: expect.any(String) as string,
            at: expect.any(String) as string,
          },
        ],
      },
    ]);
  });

  it("App restoration cannot take deletion's seventh-failure backoff, and deletion records permanent abandonment", async () => {
    vi.stubEnv("UNC_PUBLIC_URL", "https://unc.test");
    const s = await fixture("hook-restore");
    await seed.db
      .update(projects)
      .set({ webhookCutoverIntegrationId: "former-app" })
      .where(eq(projects.id, s.projectId));
    await armProjectHookReconcile(seed.db, [s.projectId]);
    let permanent = false;
    const runtime = remote(undefined, undefined, (op) =>
      op.type === "deleteWebhook"
        ? {
            ok: false,
            error: { class: permanent ? "forbidden" : "transient", message: "Hook delete refused" },
          }
        : undefined,
    );
    await expect(deleteAccount(second.db, s)).resolves.toEqual({ status: "deleting" });
    await seed.query(
      `UPDATE project_hook_cleanups SET retry_attempts = 7,
      retry_not_before = clock_timestamp() + interval '1 hour' WHERE project_id = $1`,
      [s.projectId],
    );
    const before = await seed.db
      .select()
      .from(projectHookCleanups)
      .where(eq(projectHookCleanups.projectId, s.projectId));
    expect(before[0]?.deletionRequestId).toBe(s.accountId);
    const reconcile = await drainDueJob(first.db, "project-hook-reconcile");
    expect(reconcile.claimed).toBe(1);
    expect(
      await seed.db
        .select()
        .from(projectHookCleanups)
        .where(eq(projectHookCleanups.projectId, s.projectId)),
    ).toEqual(before);
    expect((await drainDueJob(first.db, "project-hook-cleanup")).claimed).toBe(0);
    await seed.query(
      "UPDATE hard_deletion_requests SET retry_not_before = NULL, due_at = clock_timestamp() - interval '1 second' WHERE id = $1",
      [s.accountId],
    );
    await drainDueJob(second.db, "hard-deletion-completion");
    expect(runtime.deleted).toEqual(["hook-restore"]);
    expect(await accountExists(s.accountId)).toBe(true);
    expect(await storedPat(s.projectId)).toHaveLength(1);
    expect(
      await env.readCommitted("SELECT webhook_id FROM projects WHERE id = $1", [s.projectId]),
    ).toEqual([{ webhook_id: "hook-restore" }]);
    expect(await loadAccountDeletionOutcomes(seed.db, s.userId)).toEqual([]);

    permanent = true;
    await seed.query(
      "UPDATE project_hook_cleanups SET retry_not_before = NULL WHERE project_id = $1",
      [s.projectId],
    );
    await seed.query(
      "UPDATE hard_deletion_requests SET retry_not_before = NULL, due_at = clock_timestamp() - interval '1 second' WHERE id = $1",
      [s.accountId],
    );
    await drainDueJob(second.db, "hard-deletion-completion");
    expect(runtime.deleted).toEqual(["hook-restore", "hook-restore"]);
    expect(await accountExists(s.accountId)).toBe(false);
    expect(await loadAccountDeletionOutcomes(seed.db, s.userId)).toMatchObject([
      {
        id: s.accountId,
        abandonedHooks: [{ hookId: "hook-restore", reason: expect.any(String) as string }],
      },
    ]);
  });

  it("late ordinary settlement cannot alter a live claim adopted by deletion", async () => {
    const s = await fixture("hook-adopted");
    const [ordinary] = await seed.db
      .insert(projectHookCleanups)
      .values({
        id: randomUUID(),
        accountId: s.accountId,
        projectId: s.projectId,
        repoUrl: GITHUB_REPO,
        provider: "github",
        hookId: "hook-adopted",
        retryAttempts: 7,
        claimToken: randomUUID(),
        claimUntil: new Date(Date.now() + LATER),
      })
      .returning();
    if (!ordinary) throw new Error("Cleanup fixture missing");
    const runtime = remote(undefined, undefined, (op) =>
      op.type === "deleteWebhook"
        ? { ok: false, error: { class: "forbidden", message: "Hook admin denied" } }
        : undefined,
    );
    await requestHardDeletion(second.db, {
      target: { kind: "project", accountId: s.accountId, projectId: s.projectId },
      actorUserId: s.userId,
      forceAbandonSlackCanvases: false,
      forceAbandonSlackTokens: false,
    });
    await completeHookCleanup(first.db, ordinary, { retryable: "Failure before adoption" });
    expect(
      await seed.db
        .select()
        .from(projectHookCleanups)
        .where(eq(projectHookCleanups.id, ordinary.id)),
    ).toEqual([ordinary]);
    await expect(deleteProject(second.db, s)).resolves.toEqual({ status: "deleting" });
    const before = await seed.db
      .select()
      .from(projectHookCleanups)
      .where(eq(projectHookCleanups.id, ordinary.id));
    expect(before[0]?.deletionRequestId).toBe(s.projectId);
    expect(before[0]?.claimToken).toBe(ordinary.claimToken);
    await completeHookCleanup(first.db, ordinary, { next: null });
    await completeHookCleanup(first.db, ordinary, { retryable: "Late failure" });
    expect(
      await seed.db
        .select()
        .from(projectHookCleanups)
        .where(eq(projectHookCleanups.id, ordinary.id)),
    ).toEqual(before);
    expect(runtime.deleted).toEqual([]);
    expect(await storedPat(s.projectId)).toHaveLength(1);
    await seed.query(
      "UPDATE project_hook_cleanups SET claim_until = clock_timestamp() - interval '1 second' WHERE id = $1",
      [ordinary.id],
    );
    await seed.query(
      "UPDATE hard_deletion_requests SET retry_not_before = NULL, due_at = clock_timestamp() - interval '1 second' WHERE id = $1",
      [s.projectId],
    );
    await drainDueJob(second.db, "hard-deletion-completion");
    expect(await projectExists(s.projectId)).toBe(false);
    expect(await loadProjectDeletionOutcomes(seed.db, s.accountId)).toMatchObject([
      { id: s.projectId, abandonedHooks: [{ hookId: "hook-adopted" }] },
    ]);
  });

  it("persisted ownership selects 24-hour retries and abandonment without a caller destination", async () => {
    const s = await fixture("hook-policy");
    remote(undefined, undefined, (op) =>
      op.type === "deleteWebhook"
        ? { ok: false, error: { class: "transient", message: "Unavailable" } }
        : undefined,
    );
    await expect(deleteProject(second.db, s)).resolves.toEqual({ status: "deleting" });
    const claim = async () => {
      const [row] = await seed.db
        .update(projectHookCleanups)
        .set({
          retryAttempts: 7,
          claimToken: randomUUID(),
          claimUntil: new Date(Date.now() + LATER),
        })
        .where(eq(projectHookCleanups.projectId, s.projectId))
        .returning();
      if (!row) throw new Error("Cleanup fixture missing");
      return row;
    };
    expect(
      await completeHookCleanup(
        first.db,
        await claim(),
        { retryable: "Still unavailable" },
        new Date(Date.now() + 25 * LATER),
      ),
    ).toBe(false);
    const [pending] = await seed.db
      .select()
      .from(projectHookCleanups)
      .where(eq(projectHookCleanups.projectId, s.projectId));
    expect(pending).toMatchObject({ retryAttempts: 8, completedAt: null, outcome: null });
    expect(pending?.retryNotBefore).toBeInstanceOf(Date);
    expect(
      await completeHookCleanup(first.db, await claim(), { retryable: "Denied" }, undefined, {
        permanent: true,
      }),
    ).toBe(true);
    expect(
      await env.readCommitted("SELECT abandoned_hooks FROM hard_deletion_requests WHERE id = $1", [
        s.projectId,
      ]),
    ).toMatchObject([{ abandoned_hooks: [{ hookId: "hook-policy", reason: "Denied" }] }]);
  });

  it("ordinary cleanup respects backoff and preserves GitLab DELETE 404 ambiguity", async () => {
    const s = await fixture("hook-ordinary", "gitlab");
    const runtime = remote(undefined, undefined, (op) =>
      op.type === "deleteWebhook" ? GITLAB_DELETE_404 : undefined,
    );
    const target = {
      accountId: s.accountId,
      projectId: s.projectId,
      repoUrl: GITLAB_REPO,
      provider: "gitlab" as const,
      hookId: "hook-ordinary",
    };
    await expect(deleteHookThroughCleanup(first.db, target, "pat", null)).rejects.toMatchObject({
      name: "GitProviderError",
      errorClass: "ambiguous",
      statusCode: 404,
    });
    await seed.query(
      "UPDATE project_hook_cleanups SET retry_not_before = clock_timestamp() + interval '1 hour' WHERE project_id = $1",
      [s.projectId],
    );
    const before = await seed.db
      .select()
      .from(projectHookCleanups)
      .where(eq(projectHookCleanups.projectId, s.projectId));
    expect(before[0]).toMatchObject({
      completedAt: null,
      outcome: null,
      deletionRequestId: null,
      retryAttempts: 1,
    });
    await expect(deleteHookThroughCleanup(second.db, target, "pat", null)).resolves.toBe(
      "in_progress",
    );
    expect(
      await seed.db
        .select()
        .from(projectHookCleanups)
        .where(eq(projectHookCleanups.projectId, s.projectId)),
    ).toEqual(before);
    expect(runtime.deleted).toEqual(["hook-ordinary"]);
  });

  it.each(["project", "account"] as const)(
    "GitLab DELETE 404 settles %s deletion without abandonment",
    async (kind) => {
      const s = await fixture("hook-already-gone", "gitlab");
      const runtime = remote(undefined, undefined, (op) =>
        op.type === "deleteWebhook" ? GITLAB_DELETE_404 : undefined,
      );
      await expect(
        kind === "project" ? deleteProject(second.db, s) : deleteAccount(second.db, s),
      ).resolves.toEqual({ status: "deleted" });
      expect(runtime.deleted).toEqual(["hook-already-gone"]);
      expect(await projectExists(s.projectId)).toBe(false);
      expect(await storedPat(s.projectId)).toEqual([]);
      expect(
        kind === "project"
          ? await loadProjectDeletionOutcomes(seed.db, s.accountId)
          : await loadAccountDeletionOutcomes(seed.db, s.userId),
      ).toEqual([]);
    },
  );

  it("GitLab registration recovery deletes an already-gone hook without abandonment", async () => {
    vi.stubEnv("UNC_PUBLIC_URL", "https://unc.test");
    const s = await fixture(null, "gitlab");
    await interruptedRegistration(s.projectId, "gitlab");
    const runtime = remote(undefined, undefined, (op) =>
      op.type === "findWebhookRegistration"
        ? { ok: true, value: { id: "hook-recovered-gone" } }
        : op.type === "deleteWebhook"
          ? GITLAB_DELETE_404
          : undefined,
    );
    await expect(deleteProject(second.db, s)).resolves.toEqual({ status: "deleted" });
    expect(runtime.sent).toEqual(["findWebhookRegistration", "deleteWebhook"]);
    expect(runtime.deleted).toEqual(["hook-recovered-gone"]);
    expect(await loadProjectDeletionOutcomes(seed.db, s.accountId)).toEqual([]);
  });

  it.each([
    ["not_found", false],
    ["not_found", true],
    ["ambiguous", false],
    ["ambiguous", true],
  ] as const)(
    "a GitLab recovery lookup 404 stays unconfirmed (%s, elapsed backoff: %s)",
    async (errorClass, elapsed) => {
      vi.stubEnv("UNC_PUBLIC_URL", "https://unc.test");
      const s = await fixture(null, "gitlab");
      await interruptedRegistration(s.projectId, "gitlab");
      const runtime = remote(undefined, undefined, (op) =>
        op.type === "findWebhookRegistration"
          ? {
              ok: false,
              error: { class: errorClass, message: "Lookup visibility unknown", httpStatus: 404 },
            }
          : undefined,
      );
      await expect(deleteProject(second.db, s)).resolves.toEqual({ status: "deleting" });
      // Awaited deletion settles the failed lookup. Its 1s retry gate can expire
      // before a reader runs; the persisted failure episode proves settlement.
      const settled = await seed.db
        .select()
        .from(projectHookCleanups)
        .where(eq(projectHookCleanups.projectId, s.projectId));
      expect(settled).toHaveLength(1);
      const row = settled[0];
      if (!row?.retryNotBefore || !row.retryFirstFailedAt)
        throw new Error("Lookup failure did not persist a retry episode");
      expect(row.retryFirstFailedAt).toBeInstanceOf(Date);
      expect(row.retryNotBefore).toBeInstanceOf(Date);
      expect(row.retryNotBefore.getTime() - row.retryFirstFailedAt.getTime()).toBe(1000);
      expect(row.dueAt).toEqual(row.retryNotBefore);
      expect(row.updatedAt).toEqual(row.retryFirstFailedAt);

      if (elapsed) {
        // Model the reader running after the retry gate, without sleeping or
        // changing the policy: shift the whole settled episode into the past.
        await seed.query(
          `UPDATE project_hook_cleanups
           SET retry_first_failed_at = retry_first_failed_at - interval '1 hour',
               retry_not_before = retry_not_before - interval '1 hour',
               due_at = due_at - interval '1 hour',
               updated_at = updated_at - interval '1 hour'
           WHERE project_id = $1`,
          [s.projectId],
        );
        expect(await cleanupRows(s.projectId)).toEqual([
          { completed: false, outcome: null, waiting: false, claimed: false },
        ]);
      }

      expect(
        await seed.db
          .select({
            completedAt: projectHookCleanups.completedAt,
            outcome: projectHookCleanups.outcome,
            claimToken: projectHookCleanups.claimToken,
            claimUntil: projectHookCleanups.claimUntil,
            retryAttempts: projectHookCleanups.retryAttempts,
            retryLastError: projectHookCleanups.retryLastError,
            retryGaveUpAt: projectHookCleanups.retryGaveUpAt,
            deletionRequestId: projectHookCleanups.deletionRequestId,
          })
          .from(projectHookCleanups)
          .where(eq(projectHookCleanups.projectId, s.projectId)),
      ).toEqual([
        {
          completedAt: null,
          outcome: null,
          claimToken: null,
          claimUntil: null,
          retryAttempts: 1,
          retryLastError: "external_failure",
          retryGaveUpAt: null,
          deletionRequestId: s.projectId,
        },
      ]);
      expect(runtime.sent).toEqual(["findWebhookRegistration"]);
      expect(runtime.deleted).toEqual([]);
      expect(await projectExists(s.projectId)).toBe(true);
      expect(await storedPat(s.projectId)).toHaveLength(1);
      expect(await loadProjectDeletionOutcomes(seed.db, s.accountId)).toEqual([]);

      if (elapsed) {
        // Make the request worker due too: replaying the accepted DELETE does
        // not bypass its separate persisted retry gate.
        const resumeDeletion = async () => {
          await seed.query(
            "UPDATE hard_deletion_requests SET retry_not_before = NULL, due_at = clock_timestamp() - interval '1 second' WHERE id = $1",
            [s.projectId],
          );
          await drainDueJob(second.db, "hard-deletion-completion");
        };
        // The expired gate admits a real retry, still only a recovery lookup.
        await resumeDeletion();
        const [retried] = await seed.db
          .select()
          .from(projectHookCleanups)
          .where(eq(projectHookCleanups.projectId, s.projectId));
        if (!retried?.retryNotBefore) throw new Error("Missing lookup retry");
        expect(retried).toMatchObject({
          retryAttempts: 2,
          completedAt: null,
          outcome: null,
          claimToken: null,
          claimUntil: null,
          retryGaveUpAt: null,
          retryFirstFailedAt: new Date(row.retryFirstFailedAt.getTime() - LATER),
        });
        expect(retried.retryNotBefore.getTime() - retried.updatedAt.getTime()).toBe(2000);
        expect(retried.dueAt).toEqual(retried.retryNotBefore);
        expect(runtime.sent).toEqual(["findWebhookRegistration", "findWebhookRegistration"]);
        expect(runtime.deleted).toEqual([]);
        expect(await projectExists(s.projectId)).toBe(true);
        expect(await storedPat(s.projectId)).toHaveLength(1);
        expect(await loadProjectDeletionOutcomes(seed.db, s.accountId)).toEqual([]);

        // Unconfirmed recovery remains bounded by the shared 24h deadline.
        await seed.query(
          `UPDATE project_hook_cleanups
           SET retry_first_failed_at = clock_timestamp() - interval '25 hours',
               retry_not_before = clock_timestamp() - interval '1 second',
               due_at = clock_timestamp() - interval '1 second'
           WHERE project_id = $1`,
          [s.projectId],
        );
        await resumeDeletion();
        expect(runtime.sent).toEqual(Array(2).fill("findWebhookRegistration"));
        expect(runtime.deleted).toEqual([]);
        expect(await projectExists(s.projectId)).toBe(false);
        expect(await storedPat(s.projectId)).toEqual([]);
        expect(await loadProjectDeletionOutcomes(seed.db, s.accountId)).toMatchObject([
          { id: s.projectId, abandonedHooks: [{ hookId: row.hookId }] },
        ]);
      }
    },
  );

  it.each(["unauthorized", "forbidden"] as const)(
    "a permanent GitLab recovery lookup %s still abandons cleanup",
    async (errorClass) => {
      vi.stubEnv("UNC_PUBLIC_URL", "https://unc.test");
      const s = await fixture(null, "gitlab");
      await interruptedRegistration(s.projectId, "gitlab");
      const runtime = remote(undefined, undefined, (op) =>
        op.type === "findWebhookRegistration"
          ? { ok: false, error: { class: errorClass, message: "Credential denied" } }
          : undefined,
      );
      await expect(deleteProject(second.db, s)).resolves.toEqual({ status: "deleted" });
      expect(runtime.sent).toEqual(["findWebhookRegistration"]);
      expect(runtime.deleted).toEqual([]);
      expect(await storedPat(s.projectId)).toEqual([]);
      expect(await loadProjectDeletionOutcomes(seed.db, s.accountId)).toMatchObject([
        { id: s.projectId, abandonedHooks: [expect.anything()] },
      ]);
    },
  );

  it("a permanent hook failure abandons the hook at once and the deletion completes", async () => {
    const s = await fixture("hook-forbidden");
    const runtime = remote(undefined, undefined, (op) =>
      op.type === "deleteWebhook"
        ? { ok: false, error: { class: "forbidden", message: "Hook admin denied" } }
        : undefined,
    );
    await expect(deleteProject(second.db, s)).resolves.toEqual({ status: "deleted" });
    expect(runtime.sent).toEqual(["deleteWebhook"]);
    expect(await loadProjectDeletionOutcomes(seed.db, s.accountId)).toMatchObject([
      { id: s.projectId, abandonedHooks: [{ hookId: "hook-forbidden" }] },
    ]);
  });

  it("the cascade waits while the deletion's own cleanup claim is live and runs once it settles", async () => {
    const s = await fixture("hook-held");
    const runtime = remote("deleteWebhook");
    const running = deleteProject(first.db, s);
    await runtime.entered;
    // The teardown sends under its cleanup claim, with no dispatch lease.
    expect(await cleanupRows(s.projectId)).toEqual([
      { completed: false, outcome: null, waiting: false, claimed: true },
    ]);
    expect(
      await env.readCommitted(
        "SELECT provider_dispatch_lease_until FROM project_hook_cleanups WHERE project_id = $1",
        [s.projectId],
      ),
    ).toEqual([{ provider_dispatch_lease_until: null }]);
    await expect(deleteProject(second.db, s)).resolves.toEqual({ status: "deleting" });
    expect(await projectExists(s.projectId)).toBe(true);
    expect(await storedPat(s.projectId)).toHaveLength(1);
    runtime.release();
    await expect(running).resolves.toEqual({ status: "deleted" });
    expect(await projectExists(s.projectId)).toBe(false);
    expect(runtime.deleted).toEqual(["hook-held"]);
  });

  it.each([
    ["github", "account", false],
    ["github", "account", true],
    ["github", "project", false],
    ["github", "project", true],
    ["gitlab", "account", false],
    ["gitlab", "account", true],
    ["gitlab", "project", false],
    ["gitlab", "project", true],
  ] as const)(
    "retains a losing create for deletion after repository repoint (%s / %s / permanent=%s)",
    async (provider, kind, permanent) => {
      vi.stubEnv("UNC_PUBLIC_URL", "https://unc.test");
      const s = await fixture(null, provider);
      const repoUrl = provider === "github" ? GITHUB_REPO : GITLAB_REPO;
      const runtime = remote("registerWebhook", undefined, (op) =>
        permanent && op.type === "deleteWebhook"
          ? { ok: false, error: { class: "forbidden", message: "Hook admin denied" } }
          : undefined,
      );
      const setup = setupProjectWebhook(first.db, await captured(s.projectId)).catch(
        (error: Error) => error,
      );
      await runtime.entered;
      await seed.db
        .update(projects)
        .set({ repoUrl: repoUrl + "-repointed" })
        .where(eq(projects.id, s.projectId));
      await expect(
        kind === "account" ? deleteAccount(second.db, s) : deleteProject(second.db, s),
      ).resolves.toEqual({ status: "deleting" });
      runtime.release();
      await setup;
      expect(
        await env.readCommitted(
          "SELECT hook_id, repo_url, deletion_request_id, claim_token, provider_dispatch_lease_until FROM project_hook_cleanups WHERE project_id = $1",
          [s.projectId],
        ),
      ).toEqual([
        {
          hook_id: "41",
          repo_url: repoUrl,
          deletion_request_id: kind === "account" ? s.accountId : s.projectId,
          claim_token: null,
          provider_dispatch_lease_until: null,
        },
      ]);
      expect(runtime.sent).toEqual(["registerWebhook"]);
      expect(await storedPat(s.projectId)).toHaveLength(1);
      await seed.query(
        "UPDATE project_webhook_registrations SET provider_dispatch_lease_until = clock_timestamp() - interval '1 second' WHERE project_id = $1",
        [s.projectId],
      );
      await drainDueJob(seed.db, "hard-deletion-completion", new Date(Date.now() + LATER));
      expect(runtime.deleted).toEqual(["41"]);
      expect(await projectExists(s.projectId)).toBe(false);
      expect(await storedPat(s.projectId)).toEqual([]);
      const outcomes =
        kind === "account"
          ? await loadAccountDeletionOutcomes(seed.db, s.userId)
          : await loadProjectDeletionOutcomes(seed.db, s.accountId);
      if (permanent)
        expect(outcomes).toMatchObject([{ abandonedHooks: [{ hookId: "41", repoUrl }] }]);
      else expect(outcomes).toEqual([]);
    },
  );

  it("App restoration compensation retains its returned hook through deletion", async () => {
    vi.stubEnv("UNC_PUBLIC_URL", "https://unc.test");
    const s = await fixture();
    await seed.db
      .update(projects)
      .set({ webhookCutoverIntegrationId: "former-app" })
      .where(eq(projects.id, s.projectId));
    await armProjectHookReconcile(seed.db, [s.projectId]);
    const runtime = remote("registerWebhook");
    const reconcile = drainDueJob(first.db, "project-hook-reconcile");
    const settled = Promise.allSettled([reconcile]);
    await runtime.entered;
    await seed.db
      .update(projects)
      .set({ repoUrl: GITHUB_REPO + "-repointed" })
      .where(eq(projects.id, s.projectId));
    await expect(deleteAccount(second.db, s)).resolves.toEqual({ status: "deleting" });
    runtime.release();
    await settled;
    expect(
      await env.readCommitted(
        "SELECT hook_id, deletion_request_id, claim_token FROM project_hook_cleanups WHERE project_id = $1",
        [s.projectId],
      ),
    ).toEqual([{ hook_id: "41", deletion_request_id: s.accountId, claim_token: null }]);
    await seed.query(
      "UPDATE project_webhook_registrations SET provider_dispatch_lease_until = clock_timestamp() - interval '1 second' WHERE project_id = $1",
      [s.projectId],
    );
    await drainDueJob(seed.db, "hard-deletion-completion", new Date(Date.now() + LATER));
    expect(runtime.deleted).toEqual(["41"]);
    expect(await accountExists(s.accountId)).toBe(false);
    expect(await loadAccountDeletionOutcomes(seed.db, s.userId)).toEqual([]);
  });

  it.each(["cancelled", "deleted", "gave_up"] as const)(
    "repoint re-arms a completed ordinary %s hook before postcommit deletion",
    async (outcome) => {
      const s = await fixture("hook-restored", "gitlab");
      await seed.db.insert(projectHookCleanups).values({
        id: randomUUID(),
        accountId: s.accountId,
        projectId: s.projectId,
        repoUrl: GITLAB_REPO,
        provider: "gitlab",
        hookId: "hook-restored",
        completedAt: new Date(),
        outcome,
        dueAt: null,
        retryAttempts: 8,
        retryFirstFailedAt: new Date(Date.now() - LATER),
        retryLastError: "Previous episode",
        retryGaveUpAt: new Date(),
      });
      const runtime = remote();
      await expect(
        repointProjectRepository(
          first.db,
          await captured(s.projectId),
          { repoUrl: GITLAB_REPO + "-repointed" },
          async () => {
            const [row] = await seed.db
              .select()
              .from(projectHookCleanups)
              .where(eq(projectHookCleanups.projectId, s.projectId));
            expect(row).toMatchObject({
              hookId: "hook-restored",
              completedAt: null,
              outcome: null,
              retryAttempts: 0,
              retryFirstFailedAt: null,
              retryLastError: null,
              retryGaveUpAt: null,
            });
            expect(row?.dueAt).toBeInstanceOf(Date);
            await expect(deleteAccount(second.db, s)).resolves.toEqual({ status: "deleted" });
          },
        ),
      ).resolves.toBe("ok");
      expect(runtime.deleted).toEqual(["hook-restored"]);
      expect(await accountExists(s.accountId)).toBe(false);
      expect(await loadAccountDeletionOutcomes(seed.db, s.userId)).toEqual([]);
    },
  );

  it.each([
    "ordinary pending",
    "ordinary claimed",
    "deletion pending",
    "deletion completed",
  ] as const)("recording a target preserves all %s retry and lease state", async (state) => {
    const s = await fixture();
    const deletion = state.startsWith("deletion");
    if (deletion)
      await requestHardDeletion(seed.db, {
        target: { kind: "project", accountId: s.accountId, projectId: s.projectId },
        actorUserId: s.userId,
        forceAbandonSlackCanvases: false,
        forceAbandonSlackTokens: false,
      });
    const target = {
      accountId: s.accountId,
      projectId: s.projectId,
      repoUrl: GITHUB_REPO,
      provider: "github" as const,
      hookId: "hook-preserved",
    };
    const [before] = await seed.db
      .insert(projectHookCleanups)
      .values({
        id: randomUUID(),
        ...target,
        deletionRequestId: deletion ? s.projectId : null,
        completedAt: state === "deletion completed" ? new Date() : null,
        outcome: state === "deletion completed" ? "gave_up" : null,
        retryAttempts: 7,
        retryFirstFailedAt: new Date(Date.now() - LATER),
        retryNotBefore: state === "ordinary claimed" ? null : new Date(Date.now() + LATER),
        retryLastError: "Backoff",
        dueAt: new Date(Date.now() + LATER),
        claimToken: state === "ordinary pending" ? null : randomUUID(),
        claimUntil: state === "ordinary pending" ? null : new Date(Date.now() + LATER),
        providerDispatchStartedAt: new Date(),
        providerDispatchLeaseUntil: new Date(Date.now() + LATER),
      })
      .returning();
    await seed.db.transaction(async (tx) => {
      await tx
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.id, s.projectId))
        .for("no key update");
      await recordHookCleanupTarget(tx, target);
    });
    expect(
      await seed.db
        .select()
        .from(projectHookCleanups)
        .where(eq(projectHookCleanups.projectId, s.projectId)),
    ).toEqual([before]);
  });

  it("re-arming a completed hook preserves a live dispatch lease until deletion can drain it", async () => {
    const s = await fixture("hook-leased", "gitlab");
    const [before] = await seed.db
      .insert(projectHookCleanups)
      .values({
        id: randomUUID(),
        accountId: s.accountId,
        projectId: s.projectId,
        repoUrl: GITLAB_REPO,
        provider: "gitlab",
        hookId: "hook-leased",
        completedAt: new Date(),
        outcome: "cancelled",
        retryAttempts: 8,
        providerDispatchStartedAt: new Date(),
        providerDispatchLeaseUntil: new Date(Date.now() + LATER),
      })
      .returning();
    const runtime = remote();
    await expect(
      repointProjectRepository(
        first.db,
        await captured(s.projectId),
        { repoUrl: GITLAB_REPO + "-repointed" },
        async () => {
          const [after] = await seed.db
            .select()
            .from(projectHookCleanups)
            .where(eq(projectHookCleanups.projectId, s.projectId));
          expect(after).toMatchObject({
            completedAt: null,
            outcome: null,
            retryAttempts: 0,
            providerDispatchStartedAt: before?.providerDispatchStartedAt,
            providerDispatchLeaseUntil: before?.providerDispatchLeaseUntil,
          });
          await expect(deleteAccount(second.db, s)).resolves.toEqual({ status: "deleting" });
        },
      ),
    ).resolves.toBe("ok");
    expect(runtime.deleted).toEqual([]);
    expect(await storedPat(s.projectId)).toHaveLength(1);
    await seed.query(
      "UPDATE project_hook_cleanups SET provider_dispatch_lease_until = clock_timestamp() - interval '1 second' WHERE project_id = $1",
      [s.projectId],
    );
    await drainDueJob(seed.db, "hard-deletion-completion", new Date(Date.now() + 2 * LATER));
    expect(runtime.deleted).toEqual(["hook-leased"]);
    expect(await accountExists(s.accountId)).toBe(false);
  });

  async function deniedReplacement() {
    vi.stubEnv("UNC_PUBLIC_URL", "https://unc.test");
    const s = await fixture(null, "gitlab");
    let denied = true;
    const runtime = remote(undefined, undefined, (op) =>
      denied && op.type === "deleteWebhook"
        ? { ok: false, error: { class: "forbidden", message: "Hook admin denied" } }
        : op.type === "findWebhookRegistration"
          ? { ok: true, value: { id: null } }
          : undefined,
    );
    await setupProjectWebhook(seed.db, await captured(s.projectId));
    const installed = await captured(s.projectId);
    const registration = await claimWebhookRegistration(first.db, installed);
    if (registration.kind !== "create") throw new Error("Expected a replacement attempt");
    await expect(
      deleteHookThroughCleanup(
        first.db,
        {
          accountId: s.accountId,
          projectId: s.projectId,
          repoUrl: GITLAB_REPO,
          provider: "gitlab",
          hookId: "41",
        },
        "pat",
        null,
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
    await seed.query(
      "UPDATE project_webhook_registrations SET provider_dispatch_lease_until = clock_timestamp() - interval '1 second' WHERE project_id = $1",
      [s.projectId],
    );
    await seed.query(
      "UPDATE project_hook_cleanups SET provider_dispatch_lease_until = clock_timestamp() - interval '1 second' WHERE project_id = $1",
      [s.projectId],
    );
    return {
      s,
      installed,
      attemptId: registration.attemptId,
      runtime,
      allowDelete: async () => {
        denied = false;
        // A remote permission edit needs an explicit Retry to clear its access block.
        await clearExternalFailureCauses(
          seed.db,
          { accountId: s.accountId, projectId: s.projectId },
          "user_retry",
        );
      },
    };
  }

  it("actual denied restoration transfers ownership back to the pointer, then repoint transfers it to cleanup", async () => {
    const { s, installed, attemptId, runtime, allowDelete } = await deniedReplacement();
    expect(await restoreDeniedWebhook(first.db, installed, attemptId)).toMatchObject({
      webhookId: "41",
    });
    expect(await cleanupRows(s.projectId)).toEqual([
      { completed: true, outcome: "cancelled", waiting: false, claimed: false },
    ]);
    expect(
      await env.readCommitted(
        "SELECT state FROM project_webhook_registrations WHERE project_id = $1 AND state <> 'retired'",
        [s.projectId],
      ),
    ).toEqual([]);
    await allowDelete();
    await expect(
      repointProjectRepository(
        first.db,
        await captured(s.projectId),
        { repoUrl: GITLAB_REPO + "-repointed" },
        async () => {
          expect(await cleanupRows(s.projectId)).toEqual([
            { completed: false, outcome: null, waiting: false, claimed: false },
          ]);
          await expect(deleteAccount(second.db, s)).resolves.toEqual({ status: "deleted" });
        },
      ),
    ).resolves.toBe("ok");
    expect(runtime.deleted).toEqual(["41", "41"]);
    expect(await accountExists(s.accountId)).toBe(false);
    expect(await loadAccountDeletionOutcomes(seed.db, s.userId)).toEqual([]);
  });

  it("a restored hook can transfer through replacement cleanup to a new installed registration", async () => {
    const { s, installed, attemptId, runtime, allowDelete } = await deniedReplacement();
    expect(await restoreDeniedWebhook(first.db, installed, attemptId)).not.toBeNull();
    await allowDelete();
    await setupProjectWebhook(first.db, await captured(s.projectId));
    expect((await captured(s.projectId)).webhookId).toBe("42");
    expect(await cleanupRows(s.projectId)).toEqual([
      { completed: true, outcome: "deleted", waiting: false, claimed: false },
    ]);
    expect(
      await env.readCommitted(
        "SELECT state FROM project_webhook_registrations WHERE project_id = $1 AND state <> 'retired'",
        [s.projectId],
      ),
    ).toEqual([]);
    await seed.query(
      "UPDATE project_webhook_registrations SET provider_dispatch_lease_until = clock_timestamp() - interval '1 second' WHERE project_id = $1",
      [s.projectId],
    );
    await seed.query(
      "UPDATE project_hook_cleanups SET provider_dispatch_lease_until = clock_timestamp() - interval '1 second' WHERE project_id = $1",
      [s.projectId],
    );
    await expect(deleteAccount(second.db, s)).resolves.toEqual({ status: "deleted" });
    expect(runtime.deleted).toEqual(["41", "41", "42"]);
    expect(await loadAccountDeletionOutcomes(seed.db, s.userId)).toEqual([]);
  });

  it.each(["project", "account"] as const)(
    "deletion teardown re-arms the installed hook's completed ordinary cleanup for %s deletion",
    async (kind) => {
      const s = await fixture("hook-installed-complete", "gitlab");
      await seed.db.insert(projectHookCleanups).values({
        id: randomUUID(),
        accountId: s.accountId,
        projectId: s.projectId,
        repoUrl: GITLAB_REPO,
        provider: "gitlab",
        hookId: "hook-installed-complete",
        completedAt: new Date(),
        outcome: "cancelled",
        retryAttempts: 8,
      });
      const runtime = remote();
      await expect(
        kind === "account" ? deleteAccount(second.db, s) : deleteProject(second.db, s),
      ).resolves.toEqual({ status: "deleted" });
      expect(runtime.deleted).toEqual(["hook-installed-complete"]);
      expect(await projectExists(s.projectId)).toBe(false);
      expect(
        kind === "account"
          ? await loadAccountDeletionOutcomes(seed.db, s.userId)
          : await loadProjectDeletionOutcomes(seed.db, s.accountId),
      ).toEqual([]);
    },
  );

  it.each(["project", "account"] as const)(
    "denied restoration cannot move an owned hook out of cleanup after the %s deletion clock",
    async (kind) => {
      const { s, installed, attemptId, runtime, allowDelete } = await deniedReplacement();
      await requestHardDeletion(second.db, {
        target:
          kind === "account"
            ? { kind: "account", accountId: s.accountId }
            : { kind: "project", accountId: s.accountId, projectId: s.projectId },
        actorUserId: s.userId,
        forceAbandonSlackCanvases: false,
        forceAbandonSlackTokens: false,
      });
      const before = await seed.db
        .select()
        .from(projectHookCleanups)
        .where(eq(projectHookCleanups.projectId, s.projectId));
      await expect(restoreDeniedWebhook(first.db, installed, attemptId)).resolves.toBeNull();
      expect((await captured(s.projectId)).webhookId).toBeNull();
      expect(
        await seed.db
          .select()
          .from(projectHookCleanups)
          .where(eq(projectHookCleanups.projectId, s.projectId)),
      ).toEqual(before);
      expect(
        await env.readCommitted(
          "SELECT webhook_id FROM project_webhook_registrations WHERE project_id = $1 AND state = 'failed'",
          [s.projectId],
        ),
      ).toEqual([{ webhook_id: "41" }]);
      await allowDelete();
      await seed.query(
        "UPDATE project_hook_cleanups SET retry_not_before = NULL WHERE project_id = $1",
        [s.projectId],
      );
      await expect(
        kind === "account" ? deleteAccount(second.db, s) : deleteProject(second.db, s),
      ).resolves.toEqual({ status: "deleted" });
      expect(runtime.deleted).toEqual(["41", "41"]);
      expect(await projectExists(s.projectId)).toBe(false);
    },
  );

  it("repoint journals the preceding hook before its postcommit callback can delete the account", async () => {
    const s = await fixture("hook-repoint");
    const runtime = remote();
    await expect(
      repointProjectRepository(
        first.db,
        await captured(s.projectId),
        { repoUrl: GITHUB_REPO + "-repointed" },
        async () => {
          expect(
            await env.readCommitted(
              "SELECT hook_id, repo_url FROM project_hook_cleanups WHERE project_id = $1",
              [s.projectId],
            ),
          ).toEqual([{ hook_id: "hook-repoint", repo_url: GITHUB_REPO }]);
          await expect(deleteAccount(second.db, s)).resolves.toEqual({ status: "deleted" });
        },
      ),
    ).resolves.toBe("ok");
    expect(runtime.deleted).toEqual(["hook-repoint"]);
    expect(await accountExists(s.accountId)).toBe(false);
    expect(await loadAccountDeletionOutcomes(seed.db, s.userId)).toEqual([]);
  });

  it("an account deleted during registerWebhook removes the new hook, then tells its sole member", async () => {
    vi.stubEnv("UNC_PUBLIC_URL", "https://unc.test");
    const s = await fixture();
    const [membership] = await seed.db
      .select({ id: members.id })
      .from(members)
      .where(eq(members.userId, s.userId));
    expect(
      await seed.db.select({ id: members.id }).from(members).where(eq(members.userId, s.userId)),
    ).toHaveLength(1);
    const socket = {
      readyState: 1,
      sent: [] as string[],
      send(text: string) {
        this.sent.push(text);
      },
      close() {
        this.readyState = 3;
      },
    };
    registerUserSubscriber(
      { membershipId: membership?.id ?? "", accountId: s.accountId, userId: s.userId },
      // eslint-disable-next-line @typescript-eslint/no-restricted-types
      socket as unknown as WebSocket,
    );
    const runtime = remote("registerWebhook");
    const setup = setupProjectWebhook(first.db, await captured(s.projectId)).catch(
      (error: Error) => error,
    );
    await runtime.entered;
    await expect(deleteAccount(second.db, s)).resolves.toEqual({ status: "deleting" });
    runtime.release();
    await setup;
    socket.sent.length = 0;

    await seed.query(
      "UPDATE project_webhook_registrations SET provider_dispatch_lease_until = clock_timestamp() - interval '1 second' WHERE project_id = $1",
      [s.projectId],
    );
    await drainDueJob(seed.db, "hard-deletion-completion", new Date(Date.now() + LATER));
    expect(await accountExists(s.accountId)).toBe(false);
    expect(runtime.sent).toEqual(["registerWebhook", "deleteWebhook"]);
    expect(runtime.deleted).toEqual(["41"]);
    // No account remains to admit the signal, so it reaches the former member directly.
    expect(socket.sent.map((text) => JSON.parse(text) as { type: string })).toContainEqual({
      type: "projectListChanged",
    });
  });

  it("still defers after a faster call retires the registration an earlier call holds", async () => {
    const s = await fixture();
    const registrationId = randomUUID();
    await seed.db.insert(projectWebhookRegistrations).values({
      id: registrationId,
      projectId: s.projectId,
      repoUrl: GITHUB_REPO,
      provider: "github",
      purpose: "register",
      state: "creating",
    });
    const owner = { kind: "webhook_registration" as const, id: registrationId };
    // The earlier call is still blocked in the provider under its long budget.
    await beginLease(s, owner, 200_000, "project_webhook_registrations");
    // The faster call settles first and retires the shared row.
    await beginLease(s, owner, 1_000, "project_webhook_registrations");
    await retireWebhookRegistration(seed.db, registrationId);
    await purgeRetiredWebhookRegistrations(seed.db, s.projectId);
    expect(
      await env.readCommitted("SELECT state FROM project_webhook_registrations WHERE id = $1", [
        registrationId,
      ]),
    ).toEqual([{ state: "retired" }]);

    await expect(deleteProject(second.db, s)).resolves.toEqual({ status: "deleting" });
    await drainDueJob(seed.db, "hard-deletion-completion", new Date(Date.now() + LATER));
    expect(await projectExists(s.projectId)).toBe(true);

    await seed.query(
      "UPDATE project_webhook_registrations SET provider_dispatch_lease_until = clock_timestamp() - interval '1 second' WHERE id = $1",
      [registrationId],
    );
    await drainDueJob(seed.db, "hard-deletion-completion", new Date(Date.now() + 2 * LATER));
    expect(await projectExists(s.projectId)).toBe(false);
  });

  it("a concurrent delete of the same hook reports in_progress without dispatching", async () => {
    const s = await fixture("hook-shared");
    const runtime = remote("deleteWebhook");
    const target = {
      accountId: s.accountId,
      projectId: s.projectId,
      repoUrl: GITHUB_REPO,
      provider: "github" as const,
      hookId: "hook-shared",
    };
    const winner = deleteHookThroughCleanup(first.db, target, "pat", null);
    await runtime.entered;
    await expect(deleteHookThroughCleanup(second.db, target, "pat", null)).resolves.toBe(
      "in_progress",
    );
    expect(runtime.sent).toEqual(["deleteWebhook"]);
    runtime.release();
    await expect(winner).resolves.toBe("deleted");
    expect(
      await env.readCommitted("SELECT outcome FROM project_hook_cleanups WHERE project_id = $1", [
        s.projectId,
      ]),
    ).toEqual([{ outcome: "deleted" }]);
  });

  it("a duplicate delete claiming during the first send's transaction reports in_progress", async () => {
    const s = await fixture("hook-send-overlap");
    const holder = await env.session("project holder");
    const target = {
      accountId: s.accountId,
      projectId: s.projectId,
      repoUrl: GITHUB_REPO,
      provider: "github" as const,
      hookId: "hook-send-overlap",
    };
    const sent: string[] = [];
    let duplicate: Promise<string> | null = null;
    try {
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        const command = args[1];
        if (command.type === "ProviderOp" && !duplicate) {
          // The duplicate's claim queues on the project before the first send's
          // transaction asks for it, so a send that locks its cleanup row first
          // would close a cycle with the claim.
          await holder.query("BEGIN");
          await holder.query("SELECT id FROM projects WHERE id = $1 FOR UPDATE", [s.projectId]);
          duplicate = deleteHookThroughCleanup(second.db, target, "pat", null);
          void Promise.allSettled([duplicate]);
          expect(await env.waitUntilBlocked(second)).toEqual([holder.pid]);
          const send = runSendBoundary(args);
          void Promise.allSettled([send]);
          // The send queues on the project behind the duplicate's claim.
          expect(await env.waitUntilBlocked(first)).toEqual([second.pid]);
          await holder.query("COMMIT");
          await send;
        } else await runSendBoundary(args);
        if (command.type === "ProviderOp") sent.push(command.op.type);
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: args[4] ?? "test",
          accepted: true,
          result: { ok: true, value: null },
        };
      });
      await expect(deleteHookThroughCleanup(first.db, target, "pat", null)).resolves.toBe(
        "deleted",
      );
      await expect(duplicate).resolves.toBe("in_progress");
      expect(sent).toEqual(["deleteWebhook"]);
    } finally {
      await holder.end();
    }
  });

  it("refuses a leased hook cleanup whose project deletion starts before the send", async () => {
    const s = await fixture("hook-late-clock");
    const sent: string[] = [];
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      const command = args[1];
      // The cleanup lease is admitted; deletion commits its clock just before dispatch.
      if (command.type === "ProviderOp") await startProjectHardDeletion(seed.db, [s.projectId]);
      await runSendBoundary(args);
      if (command.type === "ProviderOp") sent.push(command.op.type);
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: args[4] ?? "test",
        accepted: true,
        result: { ok: true, value: null },
      };
    });
    const outcome = deleteHookThroughCleanup(
      first.db,
      {
        accountId: s.accountId,
        projectId: s.projectId,
        repoUrl: GITHUB_REPO,
        provider: "github",
        hookId: "hook-late-clock",
      },
      "pat",
      null,
    );
    await expect(outcome).rejects.toThrow("Project is being deleted");
    expect(sent).toEqual([]);
  });

  it("refuses provider I/O on a transaction, so leases commit on their own root", async () => {
    const s = await fixture("hook-tx");
    const runtime = remote();
    const cleanupId = randomUUID();
    await seed.db.insert(projectHookCleanups).values({
      id: cleanupId,
      accountId: s.accountId,
      projectId: s.projectId,
      repoUrl: GITHUB_REPO,
      provider: "github",
      hookId: "hook-tx",
      claimToken: "claim",
      claimUntil: new Date(Date.now() + LATER),
    });
    await expect(
      seed.db.transaction(async (tx: Tx) =>
        (
          await createGitProviderForProject(tx as never, {
            projectId: s.projectId,
            actor: null,
            hookCleanup: { id: cleanupId, claimToken: "claim", projectId: s.projectId },
          })
        ).deleteWebhook("hook-tx"),
      ),
    ).rejects.toThrow("Provider dispatch requires its standalone database root");
    const ref = await leasedEffect(s.taskId);
    await expect(
      seed.db.transaction((tx: Tx) => effectRead(tx as never, s.projectId, ref)),
    ).rejects.toThrow("Provider dispatch requires its standalone database root");
    expect(runtime.sent).toEqual([]);
  });
});
