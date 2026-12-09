import { browserCommandContext } from "@/server/task-state/browser-command-context";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { agents, taskEffects, taskStates, tasks } from "@/server/db/schema";
import { requestBrowserAgentRespawn } from "@/server/engine/browser-agent-actions";
import { insertTaskEventRowIfAbsent } from "@/server/engine/events";
import { appendAndProjectTaskLifecycle } from "@/server/lifecycle/projector";
import { resolveTaskState } from "@/server/task-state/resolve";
import { scaffoldTask } from "../helpers/fixtures";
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
