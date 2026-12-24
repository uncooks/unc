import { browserCommandContext } from "@/server/task-state/browser-command-context";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { agents, pendingAgentInputs, taskEffects, taskStates, tasks } from "@/server/db/schema";
import { requestBrowserAgentRespawn } from "@/server/engine/browser-agent-actions";
import { insertTaskEventRowIfAbsent } from "@/server/engine/events";
import { reopenConversationalTaskForAgent } from "@/server/engine/review";
import { appendAndProjectTaskLifecycle } from "@/server/lifecycle/projector";
import { resolveTaskState } from "@/server/task-state/resolve";
import { runGuardedReopenCommand } from "@/server/task-state/terminal-writers";
import { ulid } from "ulid";
import { scaffoldTask, seedCoveringUserChat, updateTaskPolicy } from "../helpers/fixtures";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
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
