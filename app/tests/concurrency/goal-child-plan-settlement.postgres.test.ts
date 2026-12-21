import { updateTaskPolicy } from "../helpers/fixtures";
/**
 * A goal child's own Plan round settles under child locks. Goal-child writers
 * lock the parent first (`goal-child-locks.ts`), so settlement must not reach
 * for goal-side rows: it arms a child-owned effect, and the goalie notice is
 * delivered afterwards in its own transaction.
 *
 * A child submission that opens no round runs under the MCP mutation fence,
 * which PGlite bypasses. Its goalie notice must reach the root handle after the
 * fence commits: the fence transaction is gone by then.
 */
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { agents, taskStates, tasks, validations } from "@/server/db/schema";
import { mcpSubmitPlan } from "@/server/engine/plan";
import { completeValidationPass } from "@/server/engine/validation";
import { lockGoalChildParentRows } from "@/server/engine/goal-child-locks";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { flushBackgroundWork } from "@/server/engine/background";
import { submissionValidatorPrelock } from "@/server/engine/validator-selection";
import { withRuntimeMcpMutationFence } from "@/server/mcp/mutation-authority";
import {
  buildMcpSession,
  createValidatorTopology,
  fixtureExecution,
  makeWorkerValidator,
  scaffoldTask,
} from "../helpers/fixtures";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  settleState,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

describePostgres("goal child Plan settlement lock order", () => {
  let env: PostgresTestEnv;
  beforeAll(async () => {
    process.env.VITEST = "true";
    env = await createPostgresTestEnv({ label: "goal_child_plan", schema: { kind: "app" } });
  }, 180_000);
  afterAll(async () => {
    await env.destroy();
  });

  async function fixture(seed: PostgresSession) {
    const goal = await scaffoldTask(seed.db, {
      withWorker: false,
      taskNumber: 1,
      taskSlug: "goal-1",
      taskStatus: "running",
      coordinatorState: "working",
    });
    await seed.db
      .update(taskStates)
      .set({ phase: "execute" })
      .where(eq(taskStates.taskId, goal.taskId));
    await updateTaskPolicy(seed.db, goal.taskId, { kind: "goal" });
    await createValidatorTopology(seed.db, goal, { freezeExecution: true, count: 1 });
    const child = await scaffoldTask(seed.db, {
      accountId: goal.accountId,
      userId: goal.userId,
      taskNumber: 2,
      taskSlug: "core-child",
      taskStatus: "planning",
      requirePlanApproval: true,
      coordinatorState: "idle",
      workerState: "idle",
    });
    await updateTaskPolicy(seed.db, child.taskId, {
      projectId: goal.projectId,
      goalTaskId: goal.taskId,
      relatedTaskId: goal.taskId,
      validationEffort: "light",
    });
    child.projectId = goal.projectId;
    await seed.db
      .update(agents)
      .set(await fixtureExecution(seed.db, child.taskId))
      .where(eq(agents.taskId, child.taskId));
    await makeWorkerValidator(seed.db, child.workerRoleId);
    const submitted = await mcpSubmitPlan(
      seed.db,
      buildMcpSession(child, "coordinator", {
        taskKind: "regular",
        requirePlanApproval: true,
        validationEffort: "light",
      }),
      "Implement the core dependency",
      { commandId: "core-plan" },
    );
    await runEffectSweep(seed.db, { kinds: ["automatic_validation_kick"] });
    const [pass] = await seed.db
      .select()
      .from(validations)
      .where(and(eq(validations.taskId, child.taskId), eq(validations.status, "running")));
    if (!pass?.assignmentTodoId || !pass.validatorAgentId) {
      throw new Error("automatic Plan pass missing");
    }
    return { goal, child, planId: submitted.planId, pass };
  }

  it("settles the child's round while a goalie command holds the parent prefix", async () => {
    const seed = await env.session("seed");
    const goalie = await env.session("goalie-command");
    const validator = await env.session("validator");
    const f = await fixture(seed);
    const { pass } = f;
    if (!pass.assignmentTodoId || !pass.validatorAgentId) throw new Error("pass owners missing");

    const parentHeld = barrier();
    const releaseParent = barrier();
    const goalieCommand = goalie.db.transaction(async (tx) => {
      await lockGoalChildParentRows(tx, {
        goalTaskId: f.goal.taskId,
        goalieAgentId: f.goal.coordinator.id,
      });
      parentHeld.release();
      await releaseParent.wait;
      await tx.select().from(tasks).where(eq(tasks.id, f.child.taskId)).for("update");
      await tx.select().from(taskStates).where(eq(taskStates.taskId, f.child.taskId)).for("update");
    });
    await parentHeld.wait;

    const completion = completeValidationPass(validator.db, {
      validationId: pass.id,
      todoId: pass.assignmentTodoId,
      summary: "Automatic child pass complete",
      senderAgentId: pass.validatorAgentId,
      senderWire: "validator",
      commandId: "automatic-plan-complete",
    });

    try {
      // The settlement commits without waiting for any goal-side row.
      await vi.waitFor(
        async () => {
          expect(
            await env.readCommitted<{ plan_gate: string }>(
              "SELECT plan_gate FROM task_states WHERE task_id = $1",
              [f.child.taskId],
            ),
          ).toEqual([{ plan_gate: "awaiting_goalie" }]);
        },
        { timeout: 20_000, interval: 50 },
      );
      expect(
        await env.readCommitted<{ state: string }>(
          `SELECT state FROM task_effects
          WHERE task_id = $1 AND effect_kind = 'db_repair'
            AND payload->>'repairKey' = $2`,
          [f.child.taskId, `goal_plan_review:${f.child.taskId}:${f.planId}`],
        ),
      ).toHaveLength(1);
      expect(
        await env.readCommitted("SELECT id FROM pending_agent_inputs WHERE target_agent_id = $1", [
          f.goal.coordinator.id,
        ]),
      ).toEqual([]);

      // Only the post-commit delivery joins the goal chain, and it waits its turn.
      await env.waitUntilBlocked(validator);
      expect(await settleState(completion)).toBe("pending");
      releaseParent.release();
      await goalieCommand;
      await completion;

      expect(
        await env.readCommitted<{ notification_id: string }>(
          "SELECT notification_id FROM pending_agent_inputs WHERE target_agent_id = $1",
          [f.goal.coordinator.id],
        ),
      ).toEqual([{ notification_id: `goal-plan-review:${f.planId}` }]);
    } finally {
      releaseParent.release();
      await Promise.allSettled([goalieCommand, completion]);
    }
  }, 120_000);

  it("delivers a fenced no-round submission's notice after the fence commits", async () => {
    const seed = await env.session("no-round seed");
    const actor = await env.session("fenced submit_plan");
    const goal = await scaffoldTask(seed.db, {
      withWorker: false,
      taskNumber: 11,
      taskSlug: "goal-11",
      taskStatus: "running",
      coordinatorState: "working",
    });
    await seed.db
      .update(taskStates)
      .set({ phase: "execute" })
      .where(eq(taskStates.taskId, goal.taskId));
    await updateTaskPolicy(seed.db, goal.taskId, { kind: "goal" });
    const child = await scaffoldTask(seed.db, {
      accountId: goal.accountId,
      userId: goal.userId,
      withWorker: false,
      taskNumber: 12,
      taskSlug: "no-round-child",
      taskStatus: "planning",
      requirePlanApproval: true,
      coordinatorState: "idle",
    });
    await updateTaskPolicy(seed.db, child.taskId, {
      projectId: goal.projectId,
      goalTaskId: goal.taskId,
      relatedTaskId: goal.taskId,
      validationEffort: "off",
    });
    child.projectId = goal.projectId;
    const session = buildMcpSession(child, "coordinator", {
      taskKind: "regular",
      requirePlanApproval: true,
      validationEffort: "off",
    });
    const errors = vi.spyOn(console, "error");

    try {
      const { planId } = await withRuntimeMcpMutationFence(
        actor.db,
        session,
        "submit_plan",
        (tx) => mcpSubmitPlan(tx, session, "Implement without a round", { commandId: "no-round" }),
        submissionValidatorPrelock(child.taskId),
      );
      await flushBackgroundWork();

      expect(
        await env.readCommitted<{ plan_gate: string }>(
          "SELECT plan_gate FROM task_states WHERE task_id = $1",
          [child.taskId],
        ),
      ).toEqual([{ plan_gate: "awaiting_user" }]);
      expect(
        await env.readCommitted<{ state: string; origin_key: string }>(
          `SELECT state, origin_key FROM task_effects
            WHERE task_id = $1 AND effect_kind = 'db_repair'
              AND payload->>'repairKey' = $2`,
          [child.taskId, `goal_plan_review:${child.taskId}:${planId}`],
        ),
      ).toEqual([{ state: "succeeded", origin_key: `goal_plan_submit:${planId}` }]);
      expect(
        await env.readCommitted<{ notification_id: string }>(
          "SELECT notification_id FROM pending_agent_inputs WHERE target_agent_id = $1",
          [goal.coordinator.id],
        ),
      ).toEqual([{ notification_id: `goal-plan-review:${planId}` }]);
      expect(
        errors.mock.calls.filter((call) => String(call[0]).startsWith("[background]")),
      ).toEqual([]);
    } finally {
      errors.mockRestore();
    }
  }, 120_000);
});
