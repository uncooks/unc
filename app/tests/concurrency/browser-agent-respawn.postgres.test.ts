import { browserCommandContext } from "@/server/task-state/browser-command-context";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  agentDataRemovals,
  agents,
  pendingAgentInputs,
  taskEffects,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { requestBrowserAgentRespawn } from "@/server/engine/browser-agent-actions";
import { insertTaskEventRowIfAbsent } from "@/server/engine/events";
import { reopenConversationalTaskForAgent } from "@/server/engine/review";
import { dispatchManualAgentSpawnEffect } from "@/server/engine/spawn-repair";
import {
  registerStubRuntimeSocket,
  resetRuntimeConnectionsForTests,
} from "@/server/runtime/connection";
import { collectCommitEffects } from "@/server/task-state/effects/deferred-dispatch";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { appendAndProjectTaskLifecycle } from "@/server/lifecycle/projector";
import { resolveTaskState } from "@/server/task-state/resolve";
import { runGuardedReopenCommand } from "@/server/task-state/terminal-writers";
import { ulid } from "ulid";
import { scaffoldTask, seedCoveringUserChat, updateTaskPolicy } from "../helpers/fixtures";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import {
  FIXTURE_GIT_ROUTE,
  scaffoldVerifiedGitTask,
  verifiedGitExecution,
} from "../helpers/verified-git-execution";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  type PostgresTestEnv,
} from "../helpers/postgres";

describePostgres("browser agent respawn replay ordering", () => {
  let env: PostgresTestEnv;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "browser_respawn", schema: { kind: "app" } });
  }, 180_000);

  afterAll(async () => {
    await env.destroy();
  });

  it("does not invalidate a manual Restart when a live process wins the owner lock", async () => {
    const writer = await env.session("process owner");
    const browser = await env.session("manual restart");
    const f = await scaffoldTask(writer.db, { withWorker: false, coordinatorState: "errored" });
    const { runtimeId } = await createTestRuntime(writer.db, { accountId: f.accountId });
    const turnIncarnationId = crypto.randomUUID();
    await writer.db.update(tasks).set({ runtimeId }).where(eq(tasks.id, f.taskId));
    await writer.db
      .update(agents)
      .set({ runtimeId, turnIncarnationId, sessionId: "keep-this-session" })
      .where(eq(agents.id, f.coordinator.id));
    const held = barrier();
    const release = barrier();
    const process = writer.db.transaction(async (tx) => {
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, f.taskId))
        .for(TASK_ROW_LOCK);
      await tx.update(agents).set({ pid: 421 }).where(eq(agents.id, f.coordinator.id));
      held.release();
      await release.wait;
    });
    await held.wait;
    const start = requestBrowserAgentRespawn(browser.db, {
      ...f,
      agentId: f.coordinator.id,
      commandId: ulid(),
    });
    const refused = expect(start).rejects.toThrow(
      "Execution cleanup requires the exact stopped owner",
    );
    try {
      expect(await env.waitUntilBlocked(browser, { operation: start })).toContain(writer.pid);
    } finally {
      release.release();
      await process;
      await refused;
    }
    const [agent] = await writer.db.select().from(agents).where(eq(agents.id, f.coordinator.id));
    expect(agent).toMatchObject({
      pid: 421,
      turnIncarnationId,
      errorType: null,
      sessionId: "keep-this-session",
    });
    expect(
      await writer.db.$count(agentDataRemovals, eq(agentDataRemovals.agentId, f.coordinator.id)),
    ).toBe(0);
  });

  it("marks a repository mismatch that appeared after manual Restart admission but before dispatch", async () => {
    const writer = await env.session("repository writer");
    const worker = await env.session("manual start dispatcher");
    const f = await scaffoldVerifiedGitTask(writer.db, {
      withWorker: false,
      coordinatorState: "errored",
    });
    const { runtimeId } = await createTestRuntime(writer.db, { accountId: f.accountId });
    try {
      const session = registerStubRuntimeSocket(runtimeId);
      await connectTestRuntime(writer.db, runtimeId, { session });
      await writer.db.update(tasks).set({ runtimeId }).where(eq(tasks.id, f.taskId));
      await writer.db
        .update(agents)
        .set({ runtimeId, sessionId: "old-session" })
        .where(eq(agents.id, f.coordinator.id));
      const admitted = await collectCommitEffects("scope", () =>
        requestBrowserAgentRespawn(writer.db, {
          ...f,
          agentId: f.coordinator.id,
          commandId: ulid(),
        }),
      );
      if (!admitted.ok) admitted.rethrow();
      const [request] = await writer.db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.taskId, f.taskId));
      if (!request) throw new Error("manual spawn request missing");
      expect(request).toMatchObject({ effectKind: "agent_spawn_request", state: "pending" });
      await writer.db
        .update(agents)
        .set(
          verifiedGitExecution(f.projectId, {
            repoUrl: "https://github.com/o/replaced",
            verifiedOwner: { ...FIXTURE_GIT_ROUTE.verifiedOwner, repositoryId: "456" },
          }),
        )
        .where(eq(agents.id, f.coordinator.id));

      await dispatchManualAgentSpawnEffect(
        worker.db,
        {
          taskId: f.taskId,
          agentId: f.coordinator.id,
          executionGeneration: 0,
        },
        request.id,
      );

      const [agent] = await writer.db.select().from(agents).where(eq(agents.id, f.coordinator.id));
      expect(agent).toMatchObject({
        state: "errored",
        errorType: "execution_repo_invalidated",
        executionGeneration: 1,
        sessionId: "old-session",
      });
      const rows = await writer.db
        .select()
        .from(agentDataRemovals)
        .where(eq(agentDataRemovals.agentId, f.coordinator.id));
      expect(rows).toMatchObject([{ runtimeId, scope: "agent", attemptedAt: null }]);
      const [child] = (
        await writer.db.select().from(taskEffects).where(eq(taskEffects.taskId, f.taskId))
      ).filter((e) => e.effectKind === "runtime_spawn");
      expect(child).toMatchObject({ executionGeneration: 0, dispatchedAt: null });
    } finally {
      resetRuntimeConnectionsForTests();
    }
  });

  it("keeps conversation input queued when a newer failure wins before the reopen lock", async () => {
    const writer = await env.session("conversation error writer");
    const reader = await env.session("conversation follow-up reader");
    const fixture = await scaffoldTask(writer.db, {
      withWorker: false,
      coordinatorState: "unknown",
      taskStatus: "failed",
      repository: false,
    });
    const { taskId, userId } = fixture;
    const { runtimeId } = await createTestRuntime(writer.db, { accountId: fixture.accountId });
    await connectTestRuntime(writer.db, runtimeId, { localReady: false });
    await updateTaskPolicy(writer.db, taskId, { runtimeId, kind: "collab", origin: "channel" });
    const [agent] = await writer.db
      .update(agents)
      .set({ runtimeId })
      .where(eq(agents.id, fixture.coordinator.id))
      .returning();
    const [original] = await writer.db
      .select()
      .from(taskStates)
      .where(eq(taskStates.taskId, taskId));
    if (!agent || !original?.lastLifecycleEventId) throw new Error("closed owner missing");
    const terminalEventId = original.lastLifecycleEventId;
    const message = "Keep this conversation input queued.";
    const chatId = await seedCoveringUserChat(writer.db, taskId, message);
    const inputId = ulid();
    await writer.db.insert(pendingAgentInputs).values({
      id: inputId,
      kind: "user_chat",
      taskId,
      targetAgentId: agent.id,
      triggeringEventId: chatId,
      payload: message,
    });

    const observed = barrier();
    const mayReopen = barrier();
    const followup = reopenConversationalTaskForAgent(reader.db, taskId, agent, {
      source: "user",
      userId,
      beforeTaskLock: async () => {
        observed.release();
        await mayReopen.wait;
      },
    });
    try {
      await Promise.race([
        observed.wait,
        followup.then(() => {
          throw new Error("conversation follow-up did not reach the lock");
        }),
      ]);
      await writer.db.transaction(async (tx) => {
        const competing = await runGuardedReopenCommand(tx, {
          taskId,
          terminalEventId,
          commandId: ulid(),
          ingress: "browser",
          actionOwner: { ownerKind: "task", ownerId: null },
          proposal: { type: "retry_error", toPhase: "execute" },
        });
        const next = await appendAndProjectTaskLifecycle(tx, {
          taskId,
          dedupeKey: `later-conversation-failure:${taskId}`,
          previousLifecycleEventId: competing.eventId,
          source: "runtime",
          payload: { type: "TaskFailed", cycle: competing.state.cycle, cause: "agent_exit" },
        });
        expect(next.applied).toBe(true);
      });
    } finally {
      mayReopen.release();
    }
    await expect(followup).resolves.toEqual({ reopened: false, respawned: false });
    expect(await resolveTaskState(writer.db, taskId)).toMatchObject({
      phase: "closed",
      outcome: "error",
      cycle: original.cycle + 1,
    });
    const [input] = await writer.db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.id, inputId));
    expect(input).toMatchObject({
      payload: message,
      dispatchClaimedAt: null,
      deliveryAttemptId: null,
    });
    expect(
      await writer.db.select().from(taskEffects).where(eq(taskEffects.taskId, taskId)),
    ).toEqual([]);
  });

  it.each(["historical", "current"] as const)(
    "keeps a %s retry inert when the original Start and a later failure win the task lock",
    async (identity) => {
      const seed = await env.session("respawn seed");
      const original = await env.session("original respawn and failure");
      const retrySession = await env.session("respawn retry");
      const fixture = await scaffoldTask(seed.db, {
        withWorker: false,
        coordinatorState: "unknown",
        taskNumber: 1_901,
        taskSlug: "browser-respawn-replay",
      });
      const commandId = crypto.randomUUID();
      const originalLocked = barrier();
      const mayCommitOriginal = barrier();

      const originalAndFailure = original.db.transaction(async (tx) => {
        await tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.id, fixture.taskId))
          .for("update");
        await tx.execute(sql`LOCK TABLE ${taskStates} IN ACCESS EXCLUSIVE MODE`);
        originalLocked.release();
        await mayCommitOriginal.wait;

        await insertTaskEventRowIfAbsent(tx, {
          taskId: fixture.taskId,
          agentId: fixture.coordinator.id,
          dedupeKey: `browser-agent-respawn:${commandId}`,
          eventType: "UserRespawnAgent",
          source: "user",
          payload: {
            type: "UserRespawnAgent",
            userId: fixture.userId,
            agentId: fixture.coordinator.wireName,
            ...(identity === "current"
              ? {
                  command: {
                    actorId: fixture.userId,
                    requestHash: hashTaskStatePayload({
                      projectId: fixture.projectId,
                      taskId: fixture.taskId,
                      agentId: fixture.coordinator.id,
                    }),
                  },
                }
              : {}),
          },
        });
        const [state] = await tx
          .select()
          .from(taskStates)
          .where(eq(taskStates.taskId, fixture.taskId))
          .limit(1);
        if (!state) throw new Error("task state missing");
        await appendAndProjectTaskLifecycle(tx, {
          taskId: fixture.taskId,
          dedupeKey: `test:browser-respawn-failure:${fixture.taskId}`,
          previousLifecycleEventId: state.lastLifecycleEventId,
          source: "runtime",
          payload: { type: "TaskFailed", cycle: state.cycle, cause: "agent_exit" },
        });
      });

      await originalLocked.wait;
      const retry = requestBrowserAgentRespawn(retrySession.db, {
        projectId: fixture.projectId,
        taskId: fixture.taskId,
        agentId: fixture.coordinator.id,
        commandId,
        userId: fixture.userId,
      });
      expect(await env.waitUntilBlocked(retrySession)).toContain(original.pid);

      mayCommitOriginal.release();
      await originalAndFailure;
      await expect(retry).resolves.toEqual({ ok: true });
      await expect(
        requestBrowserAgentRespawn(retrySession.db, {
          projectId: fixture.projectId,
          taskId: fixture.taskId,
          agentId: fixture.coordinator.id,
          commandId,
          userId: "another-actor",
        }),
      ).rejects.toThrow("Agent action command was reused");

      await expect(
        browserCommandContext.run(
          {
            commandId,
            taskId: fixture.taskId,
            actorId: fixture.userId,
            requestHash: "changed-request-hash",
            committedVersion: null,
          },
          () =>
            requestBrowserAgentRespawn(retrySession.db, {
              projectId: fixture.projectId,
              taskId: fixture.taskId,
              agentId: fixture.coordinator.id,
              commandId,
              userId: fixture.userId,
            }),
        ),
      ).rejects.toThrow("Agent action command was reused");

      expect(await resolveTaskState(seed.db, fixture.taskId)).toMatchObject({
        phase: "closed",
        outcome: "error",
      });
      expect(
        await seed.db.select().from(taskEffects).where(eq(taskEffects.taskId, fixture.taskId)),
      ).toHaveLength(0);
      expect(
        await seed.db
          .select({ state: agents.state, pid: agents.pid })
          .from(agents)
          .where(eq(agents.id, fixture.coordinator.id)),
      ).toEqual([{ state: "unknown", pid: null }]);
    },
  );
});
