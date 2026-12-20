import {
  registerStubRuntimeSocket,
  resetRuntimeConnectionsForTests,
} from "@/server/runtime/connection";
import { createRepositoryDeletion } from "@/server/engine/repository-deletion";
import { getRepositoryRoot } from "@/server/trpc/repository-root";
import type { PullRequestStatus } from "@/server/git/schemas";
import { pinnedKey, prMarker } from "@/server/engine/results/pinned-pr-key";
import { submitResult } from "@/server/engine/results/service";
import { settleGitPush } from "@/server/engine/git-push-requests";
import "@/server/engine/repo-runtime";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { deferredPostCommitWork } from "@/server/task-state/effects/deferred-dispatch";
import {
  artifacts,
  agents,
  tasks,
  runtimes,
  taskEffects,
  members,
  forgeSelfOperations,
} from "@/server/db/schema";
import { updateTaskPolicy, scaffoldTask, hostExecutionTarget } from "../helpers/fixtures";
import { useFakeContentionClock } from "../helpers/contention-clock";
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
import { ulid } from "ulid";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setTestDb, type AppDb } from "@/server/db/client";
import { type ProviderDispatchOwner } from "@/server/db/provider-dispatch-contract";
import {
  beginProviderDispatchLease,
  prepareProviderDispatchAccount,
} from "@/server/db/provider-dispatch-lease";
import { lockNormalWorkProjects } from "@/server/db/normal-work-authority";
import { createRemoteProvider } from "@/server/git/remote-credentials";
import { type RemoteRef } from "@/server/git/remote-connection";
import { defaultProjectRemote } from "@/server/git/project-remotes";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { withProviderEffectDispatch } from "@/server/task-state/effects/provider-dispatch";
import { drainDueJob } from "../helpers/drain-due-job";
import { runSendBoundary } from "../helpers/runtime-command-mocks";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { seedTestGitPat } from "../helpers/secrets";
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

vi.mock("@/server/runtime/commands", async (original) => {
  const actual = await original<typeof import("@/server/runtime/commands")>();
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  return { ...actual, sendRuntimeCommand: checkedRuntimeCommandMock() };
});

const GITHUB_REPO = "https://github.com/o/deletion-lease";
const LATER = 3_600_000;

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
    resetRuntimeConnectionsForTests();
    vi.mocked(sendRuntimeCommand).mockReset();
  }, 120_000);

  afterEach(async () => {
    setTestDb(null);
    vi.unstubAllEnvs();
    await env.destroy();
  });

  async function fixture() {
    const s = await scaffoldTask(seed.db, {
      withWorker: false,
      coordinatorState: "idle",
      repository: { repoUrl: GITHUB_REPO, forgeRepoId: "7" },
    });
    await seed.db.update(members).set({ role: "owner" }).where(eq(members.id, s.membershipId));
    // This suite exercises provider leases, not deletion of a runtime workspace.
    await seed.db
      .update(agents)
      .set({
        runtimeId: null,
        worktreePath: "",
        pid: null,
        sessionId: null,
        turnIncarnationId: null,
      })
      .where(eq(agents.id, s.coordinator.id));
    const repository = await defaultProjectRemote(seed.db, s);
    if (!repository) throw new Error("Missing test attachment");
    const ref = { accountId: s.accountId, projectId: s.projectId, remoteId: repository.id };
    const integrationId = await seedTestGitPat(seed.db, {
      accountId: s.accountId,
      gitProvider: "github",
      origin: repository.origin,
      projectIds: [s.projectId],
      repositories: [repository],
    });
    const { runtimeId } = await createTestRuntime(seed.db, { accountId: s.accountId });
    const session = registerStubRuntimeSocket(runtimeId, [
      "repository-bound-reads-v1",
      "repository-editor-reads-v1",
      "repository-bound-branches-v1",
      "repository-bound-hooks-v1",
      "pinned-publication-v1",
      "pinned-merge-v1",
    ]);
    await connectTestRuntime(seed.db, runtimeId, { session });
    return { ...s, ref, integrationId, runtimeId };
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
    const caller = getRepositoryRoot(worker.db).router.createCaller({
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
        remoteId: s.ref.remoteId,
        baseBranch: "main",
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
      const checkout = await hostExecutionTarget(seed.db, s.projectId);
      await seed.db
        .update(agents)
        .set({
          runtimeId: runtime.id,
          executionRepo: checkout.snapshot,
          worktreePath: "/tmp/result-publication",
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
      const operationId = crypto.randomUUID();
      const older = new Date("2026-01-01T00:00:00Z");
      const contendedOperation =
        phase === "create"
          ? "createPullRequest"
          : phase === "older create evidence"
            ? "listForgeItems"
            : "findPullRequests";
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
        if (command.type === "ProviderOp" && command.op.type === contendedOperation && !locked) {
          await second.query("BEGIN");
          await second.query("SELECT id FROM runtimes WHERE id=$1 FOR UPDATE", [runtime.id]);
          locked = true;
        }
        await runSendBoundary(args);
        if (command.type === "GitPush") {
          await expect(
            settleGitPush(seed.db, {
              pushId: command.pushId,
              runtimeId: args[0],
              authenticatedReport: { branch: command.branch },
              outcome: { state: "succeeded", headSha },
            }),
          ).resolves.toMatchObject({ settled: true });
          if (phase === "older create evidence") {
            await seed.db.insert(forgeSelfOperations).values({
              id: operationId,
              accountId: s.accountId,
              taskId: s.taskId,
              provider: "github",
              host: "github.com",
              repoId: "7",
              target: "b1",
              sha: headSha,
              kind: "pr_open",
              ownerKey: pinnedKey("possible", operationId),
              dispatchedAt: older,
              prEvidence: {
                projectId: s.projectId,
                repoUrl: GITHUB_REPO,
                firstPushId: command.pushId,
                cycle: 1,
                headBranch: "b1",
                baseBranch: "main",
                deadlineAt: older.toISOString(),
              },
            });
          }
        }
        if (command.type === "ProviderOp") sent.push(command.op.type);
        const summary = {
          targetKind: "pr",
          number: pr.number,
          title: "Exact contention head",
          state: "open",
          author: { login: "reviewer", bot: false },
          labels: [],
          updatedAt: older.toISOString(),
          url: pr.webUrl,
        };
        let value: object | null = null;
        if (command.type === "ProviderOp") {
          switch (command.op.type) {
            case "findPullRequests":
              value = [];
              break;
            case "createPullRequest":
              value = {
                id: pr.id,
                number: pr.number,
                webUrl: pr.webUrl,
                headSha: pr.headSha,
                sourceRepositoryId: pr.sourceRepositoryId,
                targetRepositoryId: pr.targetRepositoryId,
              };
              break;
            case "getPullRequest":
              value = pr;
              break;
            case "listForgeItems":
              value = { recoveryComplete: true, items: [summary] };
              break;
            case "readForgeItem":
              value = {
                item: {
                  ...summary,
                  body: prMarker(operationId),
                  confidential: false,
                  createdAt: older.toISOString(),
                },
                truncated: false,
              };
              break;
          }
        }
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
        const result = await sweep;
        const [diagnostic] = await seed.db
          .select({ lastError: taskEffects.lastError, stage: taskEffects.resultPublishStage })
          .from(taskEffects)
          .where(eq(taskEffects.id, initial.id));
        expect(result, JSON.stringify({ diagnostic, sent })).toMatchObject({
          claimed: 1,
          failed: 0,
        });
        await drained;
        expectRolledBackSkip(observed.queries, "runtimes");
        const [pending] = await seed.db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.id, initial.id));
        expect(pending).toMatchObject({ state: "pending", dispatchedAt: null });
        expect(pending?.availableAt.getTime()).toBeGreaterThan(initial.availableAt.getTime());
        expect(await contentionAccounting(seed, initial.id, s.coordinator.id)).toEqual(baseline);
        expect(sent.filter((op) => op === contendedOperation)).toEqual([]);
        if (phase === "older create evidence")
          expect(pending).toMatchObject({
            resultPublishCallAttempts: 2,
            resultPublishCallStartedAt: older,
          });
        else expect(pending?.resultPublishStage).not.toBe("ambiguous_reconciliation");
        await audit.assertClean(env);
        await second.query("ROLLBACK");
        await runEffectSweep(worker.db, {
          effectIds: [initial.id],
          now: await contentionRetryTime(seed, initial.id),
        });
        const [done] = await seed.db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.id, initial.id));
        expect(done, JSON.stringify({ lastError: done?.lastError, sent })).toMatchObject({
          state: "succeeded",
        });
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

  function holdProviderRead(hold = true, leaseId?: string) {
    const entered = barrier();
    const release = barrier();
    const sent: string[] = [];
    const leases: (string | null)[] = [];
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      const command = args[1];
      if (command.type !== "ProviderOp") throw new Error("Expected an exact provider read");
      await runSendBoundary(args);
      sent.push(command.op.type);
      if (leaseId) {
        const [row] = await env.readCommitted<{ until: string | null }>(
          "SELECT provider_dispatch_lease_until::text AS until FROM task_effects WHERE id = $1",
          [leaseId],
        );
        leases.push(row?.until ?? null);
      }
      entered.release();
      if (hold) await release.wait;
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: args[4] ?? "test",
        accepted: true,
        result: { ok: true, value: { allowed: true } },
      };
    });
    return {
      entered: entered.wait,
      release: () => {
        release.release();
      },
      sent,
      leases,
    };
  }

  const deleteProject = (db: AppDb, s: { accountId: string; projectId: string; userId: string }) =>
    createRepositoryDeletion(db).remove({
      target: { kind: "project", accountId: s.accountId, projectId: s.projectId },
      actorUserId: s.userId,
      forceAbandonSlackCanvases: false,
      forceAbandonSlackTokens: false,
    });

  async function projectExists(projectId: string) {
    return (
      (await env.readCommitted("SELECT id FROM projects WHERE id = $1", [projectId])).length === 1
    );
  }

  async function storedPat(integrationId: string) {
    return env.readCommitted("SELECT id FROM secrets WHERE scope = 'account' AND scope_id = $1", [
      integrationId,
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
  const effectRead = (db: AppDb, remote: RemoteRef, ref: { id: string; leaseToken: string }) =>
    withProviderEffectDispatch(db, ref, async () =>
      (await createRemoteProvider(db, remote)).checkUserPushAccess({
        userId: "123",
        login: "reviewer",
      }),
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
    const outcome = await deleteProject(second.db, s);
    const pending = await env.readCommitted(
      "SELECT retry_last_error FROM hard_deletion_requests WHERE id = $1",
      [s.projectId],
    );
    expect(outcome, JSON.stringify(pending)).toEqual({ status: "deleted" });
    expect(await projectExists(s.projectId)).toBe(false);
  });

  it("defers behind a live Forge effect lease, keeps credentials, and the job completes after expiry", async () => {
    const s = await fixture();
    const ref = await leasedEffect(s.taskId);
    await beginLease(s, { kind: "effect", ...ref }, 200_000, "task_effects");
    const runtime = holdProviderRead(true, ref.id);
    const read = effectRead(first.db, s.ref, ref);
    await Promise.race([runtime.entered, read]);
    // The lease committed before the op reached the runtime.
    expect(runtime.leases).toEqual([expect.any(String)]);

    await expect(deleteProject(second.db, s)).resolves.toEqual({ status: "deleting" });
    expect(await projectExists(s.projectId)).toBe(true);
    expect(await storedPat(s.integrationId)).toHaveLength(1);

    runtime.release();
    await expect(read).resolves.toEqual({ allowed: true });
    // The call returned, but its high-water still covers it.
    expect(
      await drainDueJob(seed.db, "hard-deletion-completion", new Date(Date.now() + LATER), {
        maxBatches: 1,
      }),
    ).toMatchObject({ claimed: 1, failed: 0 });
    expect(await projectExists(s.projectId)).toBe(true);
    expect(await storedPat(s.integrationId)).toHaveLength(1);

    await seed.query(
      "UPDATE task_effects SET provider_dispatch_lease_until = clock_timestamp() - interval '1 second' WHERE id = $1",
      [ref.id],
    );
    await drainDueJob(seed.db, "hard-deletion-completion", new Date(Date.now() + 2 * LATER));
    expect(await projectExists(s.projectId)).toBe(false);
    expect(await storedPat(s.integrationId)).toHaveLength(1);
    expect(
      await env.readCommitted(
        "SELECT project_id FROM account_integration_projects WHERE account_integration_id=$1",
        [s.integrationId],
      ),
    ).toEqual([]);
  });

  it("rejects member replay and keeps the owner's accepted request and consent on admin replay", async () => {
    const s = await fixture();
    const ref = await leasedEffect(s.taskId);
    const runtime = holdProviderRead();
    const read = effectRead(first.db, s.ref, ref);
    await Promise.race([runtime.entered, read]);
    await expect(
      createRepositoryDeletion(second.db).remove({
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
    const memberId = ulid();
    const replay = () =>
      createRepositoryDeletion(second.db).remove({
        target: { kind: "project", accountId: s.accountId, projectId: s.projectId },
        actorUserId: `member-${s.projectId}`,
        forceAbandonSlackCanvases: false,
        forceAbandonSlackTokens: false,
      });
    await seed.db.insert(members).values({
      id: memberId,
      organizationId: s.accountId,
      userId: `member-${s.projectId}`,
      role: "member",
      createdAt: new Date(),
    });
    await expect(replay()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await seed.db.update(members).set({ role: "admin" }).where(eq(members.id, memberId));
    await expect(replay()).resolves.toEqual({ status: "deleting" });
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
    const runtime = holdProviderRead();
    const read = effectRead(first.db, s.ref, held);
    await Promise.race([runtime.entered, read]);
    await expect(deleteProject(second.db, s)).resolves.toEqual({ status: "deleting" });

    const late = await leasedEffect(s.taskId);
    await expect(effectRead(seed.db, s.ref, late)).rejects.toThrow(
      /Connection changed|Project is being deleted/i,
    );
    expect(runtime.sent).toEqual(["checkUserPushAccess"]);
    expect(
      await env.readCommitted(
        "SELECT provider_dispatch_lease_until FROM task_effects WHERE id = $1 AND provider_dispatch_lease_until IS NOT NULL",
        [late.id],
      ),
    ).toEqual([]);
    runtime.release();
    await read;
  });

  it("never shortens an earlier live effect dispatch lease on a retry", async () => {
    const s = await fixture();
    const effect = await leasedEffect(s.taskId);
    const owner = { kind: "effect", id: effect.id, leaseToken: effect.leaseToken } as const;
    const long = await beginLease(s, owner, 200_000, "task_effects");
    const retry = await beginLease(s, owner, 1_000, "task_effects");
    expect(retry.getTime()).toBe(long.getTime());
  });

  it("refuses provider I/O on a nested transaction", async () => {
    const s = await fixture();
    const runtime = holdProviderRead(false);
    const ref = await leasedEffect(s.taskId);
    await expect(seed.db.transaction((tx) => effectRead(tx as never, s.ref, ref))).rejects.toThrow(
      "Provider dispatch requires its standalone database root",
    );
    expect(runtime.sent).toEqual([]);
  });

  it("retires the owning account PAT when account deletion completes", async () => {
    const s = await fixture();
    await expect(
      createRepositoryDeletion(second.db).remove({
        target: { kind: "account", accountId: s.accountId },
        actorUserId: s.userId,
        forceAbandonSlackCanvases: false,
        forceAbandonSlackTokens: false,
      }),
    ).resolves.toEqual({ status: "deleted" });
    expect(await projectExists(s.projectId)).toBe(false);
    expect(await storedPat(s.integrationId)).toEqual([]);
  });
});
