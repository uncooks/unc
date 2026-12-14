import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { formatTaskRef } from "@/lib/unc-ref";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { taskCreationPolicy } from "@/lib/task-policy";
import { agents, tasks, taskStates } from "@/server/db/schema";
import {
  mcpCancelGoalChild,
  mcpPromoteTaskToBacklog,
  mcpSetTaskProgress,
} from "@/server/engine/goal-tools";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import { appendAndProjectTaskLifecycle } from "@/server/lifecycle/projector";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import {
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import {
  buildTaskInsert,
  seedProjectFixture,
  type ProjectFixture,
} from "../helpers/postgres-task-state";
import { mcpTaskState } from "../helpers/fixtures";

vi.mock("@/server/task-state/effects/dispatcher", () => ({
  runEffectSweep: vi.fn(() => Promise.reject(new Error("simulated process exit after commit"))),
}));

interface GoalFixture {
  fixture: ProjectFixture;
  goalTaskId: string;

  session: ResolvedMcpSession;
}

describePostgres("goal topology and progress ownership", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;
  let nextTaskNumber = 1;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "goal-topology", schema: { kind: "app" } });
    seeder = await env.session("goal topology seeder");
  }, 180_000);

  afterAll(async () => {
    await env.destroy();
  });

  async function createGoal(): Promise<GoalFixture> {
    const fixture = await seedProjectFixture(seeder);
    await seeder.query(
      "INSERT INTO members (id, organization_id, user_id, role, created_at) VALUES ($1, $2, $3, 'owner', now())",
      [`member:${fixture.accountId}`, fixture.accountId, fixture.userId],
    );
    const goalTaskId = ulid();
    const number = nextTaskNumber++;
    await createTaskWithLifecycle(seeder.db, {
      task: withTaskExecutionPolicy({
        ...buildTaskInsert(fixture, { taskId: goalTaskId, number, slug: `goal-${String(number)}` }),
        ...taskCreationPolicy({ product: "code" }),
        kind: "goal",
        requirePlanApproval: false,
      }),
      commandId: `seed-goal-${goalTaskId}`,
      ingress: "scheduler",
      receipt: { scope: "task", scopeId: goalTaskId },
    });
    await seeder.db.transaction(async (tx) => {
      const [state] = await tx
        .select({ lastLifecycleEventId: taskStates.lastLifecycleEventId })
        .from(taskStates)
        .where(eq(taskStates.taskId, goalTaskId))
        .limit(1);
      if (!state?.lastLifecycleEventId) throw new Error("goal lifecycle head missing");
      await appendAndProjectTaskLifecycle(tx, {
        taskId: goalTaskId,
        dedupeKey: `seed-goal-execute-${goalTaskId}`,
        previousLifecycleEventId: state.lastLifecycleEventId,
        source: "system",
        payload: { type: "TaskExecutionStarted", cycle: 1, planId: null },
        lockOwners: () =>
          Promise.resolve({
            currentPlanId: null,
            activePlanValidationRoundId: null,
            currentResultId: null,
            currentResultAttemptId: null,
            activeResultValidationRoundId: null,
            currentRepositoryHead: null,
          }),
      });
    });
    const [agent] = await seeder.db
      .insert(agents)
      .values({
        taskId: goalTaskId,
        roleId: fixture.roleId,
        state: "working",
        agentConfig: { type: "claude", model: "sonnet" },
        worktreePath: `/tmp/${goalTaskId}`,
        branchName: `goal-${goalTaskId}`,
        wireName: "coordinator",
        executionGeneration: 0,
      })
      .returning({ id: agents.id });
    if (!agent) throw new Error("goalie insert failed");

    return {
      fixture,
      goalTaskId,

      session: {
        agentId: agent.id,
        roleId: fixture.roleId,
        agentWire: "coordinator",
        taskId: goalTaskId,
        taskNumber: number,
        taskWire: `task_${String(number)}`,
        projectId: fixture.projectId,
        projectSlug: fixture.projectId,
        projectWire: `project_${fixture.projectId}`,
        accountId: fixture.accountId,
        role: "coordinator",
        isValidator: false,
        agentState: "working",
        agentRuntimeId: null,
        executionGeneration: 0,
        taskKind: "goal",
        taskOrigin: "ui",
        taskDeliveryCode: "required",
        taskState: mcpTaskState("running"),
        requirePlanApproval: false,
        validationEffort: "off",
        workflowId: fixture.workflowId,
        solo: true,
        source: "runtime",
        isGoalie: true,
        scopeTaskId: goalTaskId,
        scopeProjectId: null,
        goalEscalationTaskId: goalTaskId,
        memoryEnabled: false,
        memoryLinkedProjectAvailable: false,
        invocationScope: {
          runtimeCallId: null,
          mcpSessionId: `goal-session-${String(agent.id)}`,
          credentialNonce: `goal-generation-${String(agent.id)}`,
        },
      },
    };
  }

  async function createQueuedChild(goal: GoalFixture): Promise<{ id: string; number: number }> {
    const id = ulid();
    const number = nextTaskNumber++;
    await createTaskWithLifecycle(seeder.db, {
      task: withTaskExecutionPolicy({
        ...buildTaskInsert(goal.fixture, { taskId: id, number }),
        ...taskCreationPolicy({ product: "code", directGoalChild: true }),
        goalTaskId: goal.goalTaskId,
        parentTaskId: goal.goalTaskId,
        relatedTaskId: goal.goalTaskId,
      }),
      commandId: `seed-child-${id}`,
      ingress: "scheduler",
      receipt: { scope: "task", scopeId: id },
    });
    return { id, number };
  }

  async function cardCount(taskId: string): Promise<number> {
    const rows = await env.readCommitted<{ count: string }>(
      "SELECT count(*)::text AS count FROM task_card_changes WHERE task_id = $1",
      [taskId],
    );
    return Number(rows[0]?.count ?? "0");
  }

  async function expectGoalNotification(
    goal: GoalFixture,
    category: "goalMilestone" | "goalReached",
    subjectRef: string,
  ) {
    expect(
      await env.readCommitted(
        "SELECT user_id, task_id, category, subject_ref, state FROM user_notifications WHERE task_id = $1",
        [goal.goalTaskId],
      ),
    ).toEqual([
      {
        user_id: goal.fixture.userId,
        task_id: goal.goalTaskId,
        category,
        subject_ref: subjectRef,
        state: "pending",
      },
    ]);
    expect(
      await env.readCommitted(
        "SELECT id FROM task_effects WHERE task_id = $1 AND effect_kind = 'web_push'",
        [goal.goalTaskId],
      ),
    ).toEqual([]);
  }

  it("replays concurrent partial progress after the owner commit", async () => {
    const goal = await createGoal();
    const first = await env.session("partial progress first");
    const duplicate = await env.session("partial progress duplicate");
    const beforeCards = await cardCount(goal.goalTaskId);
    const identity = { commandId: `pg-progress-${goal.goalTaskId}` };
    const results = await Promise.all([
      mcpSetTaskProgress(first.db, goal.session, { pct: 40, note: "wave complete" }, identity),
      mcpSetTaskProgress(duplicate.db, goal.session, { pct: 40, note: "wave complete" }, identity),
    ]);
    expect(results).toEqual([
      { ok: true, progress_pct: 40, reached: false },
      { ok: true, progress_pct: 40, reached: false },
    ]);
    const [owner] = await env.readCommitted<{ progress_pct: number; phase: string }>(
      `SELECT t.progress_pct, s.phase
         FROM tasks t JOIN task_states s ON s.task_id = t.id
        WHERE t.id = $1`,
      [goal.goalTaskId],
    );
    expect(owner).toEqual({ progress_pct: 40, phase: "execute" });
    expect(await cardCount(goal.goalTaskId)).toBe(beforeCards + 1);
    const [counts] = await env.readCommitted<{ origins: string; effects: string }>(
      `SELECT
         (SELECT count(*) FROM task_effect_origins WHERE task_id = $1 AND origin_key = 'projection:' || $2)::text AS origins,
         (SELECT count(*) FROM task_effects WHERE task_id = $1 AND origin_key IS NOT NULL)::text AS effects`,
      [goal.goalTaskId, identity.commandId],
    );
    expect(counts).toEqual({ origins: "1", effects: "0" });
    await expectGoalNotification(goal, "goalMilestone", `goal-progress:${goal.goalTaskId}`);

    await expect(
      mcpSetTaskProgress(
        duplicate.db,
        goal.session,
        { pct: 100, note: "different command payload" },
        identity,
      ),
    ).rejects.toThrow(/command id conflicts/i);
    const [afterConflict] = await env.readCommitted<{ progress_pct: number; phase: string }>(
      `SELECT t.progress_pct, s.phase
         FROM tasks t JOIN task_states s ON s.task_id = t.id
        WHERE t.id = $1`,
      [goal.goalTaskId],
    );
    expect(afterConflict).toEqual({ progress_pct: 40, phase: "execute" });
    expect(await cardCount(goal.goalTaskId)).toBe(beforeCards + 1);
  });

  it("recovers duplicate completion after a process exit without another fact or effect", async () => {
    const goal = await createGoal();
    const first = await env.session("completion first");
    const duplicate = await env.session("completion duplicate");
    const beforeCards = await cardCount(goal.goalTaskId);
    const identity = { commandId: `pg-completion-${goal.goalTaskId}` };
    const results = await Promise.all([
      mcpSetTaskProgress(first.db, goal.session, { pct: 100, note: "done" }, identity),
      mcpSetTaskProgress(duplicate.db, goal.session, { pct: 100, note: "done" }, identity),
    ]);
    expect(results.every((result) => result.reached)).toBe(true);
    const [counts] = await env.readCommitted<{
      assessments: string;
      reached_effects: string;
      push_effects: string;
    }>(
      `SELECT
         (SELECT count(*) FROM events WHERE task_id = $1 AND event_type = 'TaskAssessmentStarted')::text AS assessments,
         (SELECT count(*) FROM task_effects WHERE task_id = $1 AND effect_kind = 'goal_reached_publish')::text AS reached_effects,
         (SELECT count(*) FROM task_effects WHERE task_id = $1 AND effect_kind = 'web_push')::text AS push_effects`,
      [goal.goalTaskId],
    );
    expect(counts).toEqual({
      assessments: "1",
      reached_effects: "1",
      push_effects: "0",
    });
    const [owner] = await env.readCommitted<{ progress_pct: number; phase: string }>(
      `SELECT t.progress_pct, s.phase
         FROM tasks t JOIN task_states s ON s.task_id = t.id
        WHERE t.id = $1`,
      [goal.goalTaskId],
    );
    expect(owner).toEqual({ progress_pct: 100, phase: "assess" });
    await expectGoalNotification(goal, "goalReached", `review:${goal.goalTaskId}`);
    expect(await cardCount(goal.goalTaskId)).toBe(beforeCards + 1);

    await expect(
      mcpSetTaskProgress(
        duplicate.db,
        goal.session,
        { pct: 100, note: "different completion note" },
        identity,
      ),
    ).rejects.toThrow(/command id conflicts/i);
    const [stored] = await env.readCommitted<{ progress_note: string | null }>(
      "SELECT progress_note FROM tasks WHERE id = $1",
      [goal.goalTaskId],
    );
    expect(stored?.progress_note).toBe("done");
  });

  it("scopes cancellation command identity to the goal and preserves its target child", async () => {
    const goal = await createGoal();
    const originalChild = await createQueuedChild(goal);
    const otherChild = await createQueuedChild(goal);
    const identity = { commandId: `pg-cancel-${goal.goalTaskId}` };
    const originalInput = {
      task_id: formatTaskRef(goal.session.projectSlug, originalChild.number),
    };

    const first = await mcpCancelGoalChild(seeder.db, goal.session, originalInput, identity);
    const replay = await mcpCancelGoalChild(seeder.db, goal.session, originalInput, identity);
    expect(replay).toEqual(first);

    await expect(
      mcpCancelGoalChild(
        seeder.db,
        goal.session,
        { task_id: formatTaskRef(goal.session.projectSlug, otherChild.number) },
        identity,
      ),
    ).rejects.toThrow(/another child/i);

    const owners = await seeder.db
      .select({ id: tasks.id, phase: taskStates.phase, outcome: taskStates.outcome })
      .from(tasks)
      .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
      .where(eq(tasks.goalTaskId, goal.goalTaskId));
    expect(owners.find((row) => row.id === originalChild.id)).toMatchObject({
      phase: "closed",
      outcome: "abandoned",
    });
    expect(owners.find((row) => row.id === otherChild.id)).toMatchObject({
      phase: "setup",
      outcome: null,
    });
  });

  it("replays one promotion and rolls back when goal relationship changes while blocked", async () => {
    const goal = await createGoal();
    const replayChild = await createQueuedChild(goal);
    const first = await env.session("promotion first");
    const duplicate = await env.session("promotion duplicate");
    const goalCards = await cardCount(goal.goalTaskId);
    const childCards = await cardCount(replayChild.id);
    const identity = { commandId: `pg-promotion-${replayChild.id}` };
    const input = {
      task_id: formatTaskRef(goal.session.projectSlug, replayChild.number),
      reason: "outside goal",
    };
    const results = await Promise.all([
      mcpPromoteTaskToBacklog(first.db, goal.session, input, identity),
      mcpPromoteTaskToBacklog(duplicate.db, goal.session, input, identity),
    ]);
    expect(results[0]).toEqual(results[1]);
    expect(await cardCount(goal.goalTaskId)).toBe(goalCards + 1);
    expect(await cardCount(replayChild.id)).toBe(childCards + 1);

    const staleChild = await createQueuedChild(goal);
    const holder = await env.session("queue owner holder");
    const promoter = await env.session("stale queue promoter");
    const staleGoalCards = await cardCount(goal.goalTaskId);
    const staleChildCards = await cardCount(staleChild.id);
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [staleChild.id]);
    const pending = mcpPromoteTaskToBacklog(
      promoter.db,
      goal.session,
      { task_id: formatTaskRef(goal.session.projectSlug, staleChild.number), reason: "raced" },
      { commandId: `pg-stale-promotion-${staleChild.id}` },
    );
    expect(await env.waitUntilBlocked(promoter, { timeoutMs: 10_000 })).toContain(holder.pid);
    await holder.query("UPDATE tasks SET related_task_id = NULL WHERE id = $1", [staleChild.id]);
    await holder.query("COMMIT");
    await expect(pending).rejects.toThrow(/ownership changed before promotion/i);
    const [staleOwner] = await env.readCommitted<{
      goal_task_id: string | null;
      promoted_to_backlog_at: Date | null;
      related_task_id: string | null;
    }>(
      `SELECT goal_task_id, promoted_to_backlog_at, related_task_id
         FROM tasks WHERE id = $1`,
      [staleChild.id],
    );
    expect(staleOwner).toMatchObject({
      goal_task_id: goal.goalTaskId,
      promoted_to_backlog_at: null,
      related_task_id: null,
    });
    expect(await cardCount(goal.goalTaskId)).toBe(staleGoalCards);
    expect(await cardCount(staleChild.id)).toBe(staleChildCards);
  });
});
