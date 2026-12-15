import { projects } from "@/server/db/schema";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import {
  agents,
  events,
  forkSpawnAttempts,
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
import { scaffoldTask } from "../helpers/fixtures";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { seedVerifiedGitCoordinator } from "../helpers/verified-git-execution";
import { installTestCodeTarget } from "../helpers/code-target";
import { attachTestRemote } from "../helpers/postgres-task-state";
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
  it("holds the verified repository through dispatch and rejects a same-route replacement", async () => {
    const { assertSpawnGitProject } = await import("@/server/engine/linked-repos");
    const s = await scaffoldTask(seed.db, { coordinatorState: "unknown", withWorker: false });
    const [project] = await seed.db.select().from(projects).where(eq(projects.id, s.projectId));
    if (!project?.repoUrl) throw new Error("Repository missing");
    await seed.db.update(projects).set({ forgeRepoId: "123" }).where(eq(projects.id, project.id));
    const owner = {
      credentialProjectId: project.id,
      repoUrl: project.repoUrl,
      verifiedOwner: { provider: "github", forgeOrigin: "https://github.com", repositoryId: "123" },
    } as const;
    const entered = barrier(),
      hold = barrier();
    const dispatch = first.db.transaction(async (tx) => {
      await assertSpawnGitProject(tx, project.id, owner);
      entered.release();
      await hold.wait;
    });
    await entered.wait;
    const replacement = second.db
      .update(projects)
      .set({ forgeRepoId: "456" })
      .where(eq(projects.id, project.id));
    const waiting = Promise.resolve(replacement);
    try {
      expect(await env.waitUntilBlocked(second)).toContain(first.pid);
      const committed = await env.readCommitted<{ forge_repo_id: string }>(
        "SELECT forge_repo_id FROM projects WHERE id=$1",
        [project.id],
      );
      expect(committed[0]?.forge_repo_id).toBe("123");
    } finally {
      hold.release();
    }
    await dispatch;
    await waiting;
    await expect(
      seed.db.transaction((tx) => assertSpawnGitProject(tx, project.id, owner)),
    ).rejects.toThrow("Spawn project repository owner changed");
  });

  it.each(["same owner", "replaced owner"] as const)(
    "rechecks the frozen checkout after closed PR follow-up preflight: %s",
    async (change) => {
      vi.stubEnv("UNC_TASK_REPOSITORY_EXECUTION", "1");
      const { reopenCompletedTaskForAgent } = await import("@/server/engine/review");
      const { CodeTargetRepositoryMismatchError } =
        await import("@/server/engine/code-target-launch");
      const { registerStubRuntimeSocket } = await import("@/server/runtime/connection");
      const { HOST_RUNTIME_CAPABILITIES } = await import("@/server/runtime/protocol");
      const f = await scaffoldTask(seed.db, {
        taskStatus: "running",
        coordinatorState: "unknown",
        withWorker: false,
      });
      const remote = await attachTestRemote(seed, f, "origin", "main");
      const verifiedOwner = {
        provider: "github",
        forgeOrigin: remote.origin,
        repositoryId: "42",
      } as const;
      await seedVerifiedGitCoordinator(seed.db, f, { repoUrl: remote.repoUrl, verifiedOwner });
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
      const { target } = await installTestCodeTarget(seed.db, f.taskId);
      await seed.db
        .update(tasks)
        .set({
          runtimeId,
          remoteId: remote.id,
          codeTarget: { ...target, repository: { ...target.repository, forgeRepoId: "42" } },
        })
        .where(eq(tasks.id, f.taskId));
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
        remoteId: remote.id,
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
