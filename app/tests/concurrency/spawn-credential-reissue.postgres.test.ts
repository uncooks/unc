import { projects } from "@/server/db/schema";
import { afterEach, beforeEach, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import {
  agents,
  forkSpawnAttempts,
  spawnCredentialWitnesses,
  taskEffects,
} from "@/server/db/schema";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import { rearmSpawnAfterCredentialExpiry } from "@/server/runtime/signals/spawn-failure";
import { rearmForkAfterCredentialExpiry } from "@/server/engine/fork-spawn-reissue";
import { derivedWireCommandId } from "@/server/runtime/derived-command-id";
import { scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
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
  it("holds a durable launch repository through dispatch and rejects a repoint on the next check", async () => {
    const { assertDurableSpawnRepositories } = await import("@/server/engine/durable-spawn");
    const s = await scaffoldTask(seed.db, { coordinatorState: "unknown", withWorker: false });
    const [project] = await seed.db.select().from(projects).where(eq(projects.id, s.projectId));
    if (!project?.repoUrl) throw new Error("Repository missing");
    const attempt: import("@/server/task-state/effects/runtime-spawn-contract").RuntimeSpawnAttempt =
      {
        effectId: ulid(),
        taskId: s.taskId,
        agentId: s.coordinator.id,
        runtimeId: ulid(),
        executionGeneration: 0,
        spawnIncarnationId: crypto.randomUUID(),
        commandId: derivedWireCommandId(crypto.randomUUID()),
        originKey: `durable_spawn:${ulid()}`,
        originCycle: 0,
        restartBudget: "none",
        launch: {
          initialPrompt: "coordinator",
          adapterType: "claude",
          model: "opus",
          jwtRole: "coordinator",
          linkedRepos: [],
          gitConfig: {
            repoUrl: project.repoUrl,
            authScheme: null,
            credentialProjectId: project.id,
            worktree: { type: "Branch", branch: "unc/task/coordinator", parentBranch: "main" },
          },
        },
      };
    const entered = barrier(),
      hold = barrier();
    const dispatch = first.db.transaction(async (tx) => {
      await assertDurableSpawnRepositories(tx, attempt);
      entered.release();
      await hold.wait;
    });
    await entered.wait;
    const repoint = second.db
      .update(projects)
      .set({ repoUrl: "https://github.com/o/repointed" })
      .where(eq(projects.id, project.id));
    const waiting = Promise.resolve(repoint);
    try {
      expect(await env.waitUntilBlocked(second)).toContain(first.pid);
      const committed = await env.readCommitted<{ repo_url: string }>(
        "SELECT repo_url FROM projects WHERE id=$1",
        [project.id],
      );
      expect(committed[0]?.repo_url).toBe(project.repoUrl);
    } finally {
      hold.release();
    }
    await dispatch;
    await waiting;
    await expect(
      seed.db.transaction((tx) => assertDurableSpawnRepositories(tx, attempt)),
    ).rejects.toThrow("Durable spawn repository changed");
  });
});
