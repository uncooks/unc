import {
  assertSpawnRepositoryCredentials,
  spawnRepoExpiry,
} from "@/server/engine/spawn-repository-credentials";
import {
  lockExecutionCredentialCoverage,
  prepareExecutionFetchCredential,
} from "@/server/git/remote-credentials";
import { readTaskRepositoryIdentity } from "@/server/git/task-repository";
import type { AppDb } from "@/server/db/client";
import { lockAccountDeletionAuthority } from "@/server/db/account-deletion-authority";
import { lockGitCoverageChange } from "@/server/git/coverage-gates";
import { setGitPatAccess } from "@/server/git/pat-lifecycle";
import { CoverageChangedError } from "@/server/git/coverage-changed-error";
import { ExecutionRepoUnavailableError } from "@/server/engine/agent-execution-repo";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import {
  accountIntegrations,
  agents,
  events,
  forkSpawnAttempts,
  projectGitRemotes,
  projects,
  runtimes,
  spawnCredentialWitnesses,
  taskEffects,
  taskStates,
  tasks,
} from "@/server/db/schema";
import {
  appendAndProjectAgentLifecycle,
  appendAndProjectTaskLifecycle,
} from "@/server/lifecycle/projector";
import { rearmSpawnAfterCredentialExpiry } from "@/server/runtime/signals/spawn-failure";
import { rearmForkAfterCredentialExpiry } from "@/server/engine/fork-spawn-reissue";
import { derivedWireCommandId } from "@/server/runtime/derived-command-id";
import { seedProjectGitToken } from "../helpers/secrets";
import { scaffoldTask } from "../helpers/fixtures";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import {
  scaffoldVerifiedGitTask,
  seedVerifiedGitCoordinator,
} from "../helpers/verified-git-execution";
import { installTestCodeTarget } from "../helpers/code-target";
import { expectRowLockWait } from "../helpers/postgres-lock-probes";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

describePostgres("spawn credential reissue CAS", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let first: PostgresSession;
  let second: PostgresSession;
  beforeEach(async () => {
    env = await createPostgresTestEnv({ label: "spawn_reissue", schema: { kind: "app" } });
    seed = await env.session("seed");
    first = await env.session("first failure receipt");
    second = await env.session("duplicate failure receipt");
  }, 120_000);
  afterEach(async () => {
    vi.unstubAllEnvs();
    await env.destroy();
  });

  it.each(["start", "fork", "review"] as const)(
    "commits only one %s replacement while a duplicate waits on the root",
    async (kind) => {
      const s = await scaffoldTask(seed.db, { coordinatorState: "unknown", withWorker: false });
      const { runtimeId } = await createTestRuntime(seed.db, {
        accountId: s.accountId,
      });
      const incarnation = crypto.randomUUID();
      await seed.db.update(agents).set({ runtimeId }).where(eq(agents.id, s.coordinator.id));
      const identity = {
        agentId: s.coordinator.id,
        runtimeId,
        executionGeneration: 0,
        spawnIncarnationId: incarnation,
      };
      const failed = await seed.db.transaction(async (tx) => {
        const [current] = await tx.select().from(agents).where(eq(agents.id, s.coordinator.id));
        const requested = await appendAndProjectAgentLifecycle(tx, {
          previousLifecycleEventId: current?.lastLifecycleEventId ?? null,
          taskId: s.taskId,
          agentId: s.coordinator.id,
          dedupeKey: ulid(),
          source: "system",
          payload: { type: "AgentLifecycleSpawnRequested", ...identity },
        });
        return appendAndProjectAgentLifecycle(tx, {
          previousLifecycleEventId: requested.event.id,
          taskId: s.taskId,
          agentId: s.coordinator.id,
          dedupeKey: ulid(),
          source: "runtime",
          payload: { type: "AgentLifecycleSpawnFailed", ...identity, error: "expired" },
        });
      });
      const repoExpiries = [
        { repoUrl: "https://github.com/o/r", expiresAt: new Date(Date.now() - 1).toISOString() },
      ];
      const commandId = derivedWireCommandId(crypto.randomUUID());
      const effectId = ulid();
      const [effect] = await seed.db
        .insert(taskEffects)
        .values({
          id: effectId,
          taskId: s.taskId,
          effectKind: "runtime_wake",
          target: String(s.coordinator.id),
          agentId: String(s.coordinator.id),
          runtimeId,
          executionGeneration: 0,
          spawnIncarnationId: incarnation,
          originCycle: 0,
          state: "ambiguous",
          attemptState: "dispatched",
          payload: { reason: "test" },
        })
        .returning();
      if (!effect) throw new Error("effect missing");
      const [witness] = await seed.db
        .insert(spawnCredentialWitnesses)
        .values({
          commandId,
          rootCommandId: commandId,
          effectId,
          taskId: s.taskId,
          agentId: s.coordinator.id,
          runtimeId,
          generation: 0,
          incarnation,
          kind: "wake",
          repoExpiries,
        })
        .returning();
      const attemptId = crypto.randomUUID();
      const [attempt] = await seed.db
        .insert(forkSpawnAttempts)
        .values({
          attemptId,
          rootAttemptId: attemptId,
          taskId: s.taskId,
          agentId: s.coordinator.id,
          runtimeId,
          generation: 0,
          incarnation,
          sourceSessionId: crypto.randomUUID(),
          sourceAgentId: s.coordinator.id,
          captureId: attemptId,
          runtimeCommandId: commandId,
          repoExpiries,
          state: "captured",
        })
        .returning();
      if (!witness || !attempt) throw new Error("witness missing");
      const hold = barrier();
      const entered = barrier();
      const rearm = async (session: PostgresSession, pause: boolean) =>
        session.db.transaction(async (tx) => {
          if (kind !== "fork")
            await rearmSpawnAfterCredentialExpiry(tx, {
              effect,
              witness,
              spawnFailed: failed.event,
              signalId: "failure",
              error: "expired",
              now: new Date(),
            });
          else
            await rearmForkAfterCredentialExpiry(tx, {
              attempt,
              spawnFailed: failed.event,
              signalId: "failure",
              now: new Date(),
            });
          if (pause) {
            entered.release();
            await hold.wait;
          }
        });
      const winner = rearm(first, true);
      await entered.wait;
      const loser = rearm(second, false).then(
        () => "unexpected success",
        () => "refused",
      );
      try {
        expect(await env.waitUntilBlocked(second)).toContain(first.pid);
        const committed = await env.readCommitted<{ reissued: boolean }>(
          kind === "fork"
            ? "SELECT reissued FROM fork_spawn_attempts WHERE attempt_id=$1"
            : "SELECT reissued FROM spawn_credential_witnesses WHERE command_id=$1",
          [kind === "fork" ? attemptId : commandId],
        );
        expect(committed[0]?.reissued).toBe(false);
      } finally {
        hold.release();
      }
      await winner;
      expect(await loser).toBe("refused");
      if (kind !== "fork") {
        const [row] = await seed.db.select().from(taskEffects).where(eq(taskEffects.id, effectId));
        expect(row?.state).toBe("pending");
        expect(row?.spawnIncarnationId).not.toBe(incarnation);
      } else {
        const rows = await seed.db
          .select()
          .from(forkSpawnAttempts)
          .where(eq(forkSpawnAttempts.state, "reissue_pending"));
        expect(rows).toHaveLength(1);
        expect(rows[0]?.rootAttemptId).toBe(attemptId);
        expect(rows[0]?.captureId).toBe(attemptId);
      }
    },
  );
  it.each([
    ["wake", "repository replaced"],
    ["first start", "repository replaced"],
    ["first start", "credential disabled"],
    ["first start", "project grant removed"],
  ] as const)("holds the credential of a %s through dispatch: %s", async (launch, change) => {
    const s = await scaffoldVerifiedGitTask(seed.db, {
      coordinatorState: "unknown",
      withWorker: false,
    });
    const [task] = await seed.db.select().from(tasks).where(eq(tasks.id, s.taskId));
    const [agent] = await seed.db.select().from(agents).where(eq(agents.id, s.coordinator.id));
    if (!task || !agent?.executionRepo || !task.remoteId) throw new Error("Missing Git fixture");
    const remoteId = task.remoteId;
    const repository = await readTaskRepositoryIdentity(seed.db, task);
    const credential = await prepareExecutionFetchCredential(seed.db, repository);
    const { integrationId } = credential.anchor;
    if (!integrationId) throw new Error("Missing credential integration");
    const expiry = spawnRepoExpiry({
      repoUrl: repository.repoUrl,
      verifiedOwner: repository.verifiedOwner,
      gitToken: credential.envelope,
      authScheme: credential.authScheme,
      expiresAt: credential.expiresAt,
      worktree: { type: "Detached", parentBranch: repository.baseBranch },
      remoteCredential: credential.witness,
    });
    const verify = async (tx: Parameters<Parameters<AppDb["transaction"]>[0]>[0]) => {
      await lockExecutionCredentialCoverage(
        tx,
        s.accountId,
        [credential],
        () => Promise.resolve(),
        // Only a first start narrows its locks to the credential's project.
        launch === "first start" ? [task.projectId] : undefined,
        { batchSpawnCredentialLocks: true },
      );
      await assertSpawnRepositoryCredentials(tx, task, agent.executionRepo, [expiry]);
    };
    const [saved] = await seed.db
      .select()
      .from(accountIntegrations)
      .where(eq(accountIntegrations.id, integrationId));
    if (!saved) throw new Error("Missing credential row");
    const apply = async (db: AppDb) => {
      if (change === "project grant removed")
        return void (await setGitPatAccess(db, {
          accountId: s.accountId,
          actorUserId: s.userId,
          integrationId,
          lifecycleRevision: saved.lifecycleRevision,
          accessRevision: saved.accessRevision,
          access: { mode: "selected_projects", projectIds: [] },
        }));
      await db.transaction(async (tx) => {
        if (change === "credential disabled") {
          await lockAccountDeletionAuthority(tx, s.accountId);
          await lockGitCoverageChange(tx, s.accountId);
          await tx
            .update(accountIntegrations)
            .set({ disabledAt: new Date(), disabledReason: "revoked" })
            .where(eq(accountIntegrations.id, integrationId));
          return;
        }
        // Every production writer of a repository pin owns its project first.
        await tx
          .select({ id: projects.id })
          .from(projects)
          .where(eq(projects.id, task.projectId))
          .for("no key update");
        await tx
          .update(projectGitRemotes)
          .set({ forgeRepoId: "456" })
          .where(eq(projectGitRemotes.id, remoteId));
      });
    };
    const entered = barrier(),
      hold = barrier();
    const dispatch = first.db.transaction(async (tx) => {
      await verify(tx);
      entered.release();
      await hold.wait;
    });
    await Promise.race([entered.wait, dispatch]);
    const waiting = apply(second.db);
    try {
      expect(await env.waitUntilBlocked(second, { operation: waiting })).toContain(first.pid);
    } finally {
      hold.release();
    }
    await dispatch;
    await waiting;
    await expect(seed.db.transaction(verify)).rejects.toThrow(
      change === "repository replaced" ? ExecutionRepoUnavailableError : CoverageChangedError,
    );
  });

  it.each(["same owner", "replaced owner"] as const)(
    "rechecks the frozen checkout after closed PR follow-up preflight: %s",
    async (change) => {
      const { reopenCompletedTaskForAgent } = await import("@/server/engine/review");
      const { CodeTargetRepositoryMismatchError } =
        await import("@/server/engine/code-target-launch");
      const { registerStubRuntimeSocket } = await import("@/server/runtime/connection");
      const { HOST_RUNTIME_CAPABILITIES } = await import("@/server/runtime/protocol");
      const repoUrl = "https://github.com/test/origin";
      const f = await scaffoldTask(seed.db, {
        taskStatus: "running",
        coordinatorState: "unknown",
        withWorker: false,
        repository: { repoUrl, forgeRepoId: "42" },
      });
      const verifiedOwner = {
        provider: "github",
        forgeOrigin: "https://github.com",
        repositoryId: "42",
      } as const;
      await seedVerifiedGitCoordinator(seed.db, f, { repoUrl, verifiedOwner });
      await seedProjectGitToken(seed.db, f);
      const { runtimeId } = await createTestRuntime(seed.db, { accountId: f.accountId });
      await seed.db
        .update(runtimes)
        .set({
          availableAdapters: [
            { id: "claude", name: "Claude", models: [{ id: "sonnet", efforts: [] }] },
          ],
        })
        .where(eq(runtimes.id, runtimeId));
      const session = registerStubRuntimeSocket(runtimeId, HOST_RUNTIME_CAPABILITIES);
      await connectTestRuntime(seed.db, runtimeId, { session });
      const { target, task } = await installTestCodeTarget(seed.db, f.taskId);
      await seed.db.update(tasks).set({ runtimeId }).where(eq(tasks.id, f.taskId));
      const [coordinator] = await seed.db
        .update(agents)
        .set({
          runtimeId: null,
          pid: null,
          worktreePath: "",
          branchName: target.branch,
          sessionId: "saved-session",
          agentConfig: { type: "claude", model: "sonnet" },
        })
        .where(eq(agents.id, f.coordinator.id))
        .returning();
      const snapshot = coordinator?.executionRepo;
      if (!coordinator || snapshot?.kind !== "git") throw new Error("Missing frozen checkout");
      const [state] = await seed.db
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, f.taskId));
      if (!state) throw new Error("Missing task lifecycle");
      await seed.db.transaction((tx) =>
        appendAndProjectTaskLifecycle(tx, {
          taskId: f.taskId,
          previousLifecycleEventId: state.lastLifecycleEventId,
          dedupeKey: `test-close:${f.taskId}`,
          source: "system",
          payload: { type: "TaskCompleted", cycle: state.cycle, cause: "user" },
        }),
      );
      const replacement = {
        ...snapshot,
        verifiedOwner: { ...verifiedOwner, repositoryId: change === "same owner" ? "42" : "456" },
      };
      let witnessed = false;
      await first.query("BEGIN");
      let reopen: ReturnType<typeof reopenCompletedTaskForAgent> | undefined;
      let settled:
        | Promise<PromiseSettledResult<Awaited<ReturnType<typeof reopenCompletedTaskForAgent>>>[]>
        | undefined;
      try {
        // The preliminary SELECT sees the committed checkout. The locked
        // agent read must wait and re-read after the competing owner commits.
        await first.db
          .update(agents)
          .set({ executionRepo: replacement })
          .where(eq(agents.id, coordinator.id));
        reopen = reopenCompletedTaskForAgent(second.db, f.taskId, coordinator, {
          source: "user",
          userId: f.userId,
        });
        settled = Promise.allSettled([reopen]);
        await expectRowLockWait(
          env,
          second,
          first,
          { table: "agents", ids: [coordinator.id] },
          {
            operation: reopen,
          },
        );
        expect(
          await env.readCommitted("SELECT phase, cycle FROM task_states WHERE task_id=$1", [
            f.taskId,
          ]),
        ).toEqual([{ phase: "closed", cycle: state.cycle }]);
        witnessed = true;
      } finally {
        try {
          await first.query(witnessed ? "COMMIT" : "ROLLBACK");
        } finally {
          await settled;
        }
      }
      if (change === "same owner")
        await expect(reopen).resolves.toMatchObject({ outcome: "reopened" });
      else await expect(reopen).rejects.toThrow(CodeTargetRepositoryMismatchError);
      const [after] = await seed.db.select().from(tasks).where(eq(tasks.id, f.taskId));
      const [ownerAfter] = await seed.db.select().from(agents).where(eq(agents.id, coordinator.id));
      const count = change === "same owner" ? 1 : 0;
      expect(after).toMatchObject({
        remoteId: task.remoteId,
        codeTargetEpoch: 3 + count,
        codeTargetAdoptFromSha: count ? target.initialHeadSha : null,
      });
      expect(ownerAfter?.executionGeneration).toBe(coordinator.executionGeneration + count);
      if (!count) expect(ownerAfter?.turnIncarnationId).toBe(coordinator.turnIncarnationId);
      expect(
        await seed.db
          .select()
          .from(events)
          .where(and(eq(events.taskId, f.taskId), eq(events.eventType, "TaskReopened"))),
      ).toHaveLength(count);
      expect(
        await seed.db
          .select()
          .from(taskEffects)
          .where(and(eq(taskEffects.taskId, f.taskId), eq(taskEffects.effectKind, "runtime_wake"))),
      ).toHaveLength(count);
    },
  );
});
