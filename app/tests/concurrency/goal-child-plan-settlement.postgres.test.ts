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
import type { AppDb } from "@/server/db/client";
import {
  agents,
  pendingAgentInputs,
  runtimes,
  taskEffects,
  taskStates,
  tasks,
  userNotifications,
  validations,
} from "@/server/db/schema";
import * as connection from "@/server/runtime/connection";
import * as commands from "@/server/runtime/commands";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { dispatchPendingInputsForAgent } from "@/server/engine/delivery";
import { reportGoalPlanReview } from "@/server/engine/goal-plan-review";
import { cancelRound, openRound, settleRoundIfTerminal } from "@/server/engine/validation-rounds";
import { acceptRuntimeCommand, checkedSpyOn } from "../helpers/runtime-command-mocks";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { mcpSubmitPlan } from "@/server/engine/plan";
import { completeValidationPass, failRunningValidationsForAgent } from "@/server/engine/validation";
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
  gateBeforeCommit,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

vi.mock("@/server/runtime/connection", { spy: true });
vi.mock("@/server/runtime/commands", { spy: true });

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
      { commandId: `core-plan:${child.taskId}` },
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

  it.each([
    { ending: "completes", planGate: "awaiting_goalie" },
    { ending: "is cancelled by a lost reviewer", planGate: "awaiting_user" },
  ])(
    "$ending while a goalie command holds the parent prefix",
    async ({ ending, planGate }) => {
      const seed = await env.session(`seed ${ending}`);
      const goalie = await env.session(`goalie-command ${ending}`);
      const validator = await env.session(`validator ${ending}`);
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
        await tx
          .select()
          .from(taskStates)
          .where(eq(taskStates.taskId, f.child.taskId))
          .for("update");
      });
      await parentHeld.wait;

      const settlement =
        ending === "completes"
          ? completeValidationPass(validator.db, {
              validationId: pass.id,
              todoId: pass.assignmentTodoId,
              summary: "Automatic child pass complete",
              senderAgentId: pass.validatorAgentId,
              senderWire: "validator",
              commandId: `automatic-plan-complete:${pass.id}`,
            })
          : settleRoundIfTerminal(validator.db, {
              validationId: pass.id,
              status: "unavailable",
              unavailableCode: "validator_session_lost",
              unavailableReason: "The reviewer became unavailable.",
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
            ).toEqual([{ plan_gate: planGate }]);
            expect(
              await env.readCommitted<{ state: string }>(
                `SELECT state FROM task_effects
              WHERE task_id = $1 AND effect_kind = 'db_repair'
                AND payload->>'repairKey' = $2`,
                [f.child.taskId, `goal_plan_review:${f.child.taskId}:${f.planId}`],
              ),
            ).toHaveLength(1);
          },
          { timeout: 20_000, interval: 50 },
        );
        expect(
          await env.readCommitted(
            "SELECT id FROM pending_agent_inputs WHERE target_agent_id = $1",
            [f.goal.coordinator.id],
          ),
        ).toEqual([]);

        // Only the post-commit delivery joins the goal chain, and it waits its turn.
        expect(await env.waitUntilBlocked(validator)).toContain(goalie.pid);
        releaseParent.release();
        await goalieCommand;
        await settlement;
        await flushBackgroundWork();

        expect(
          await env.readCommitted<{ notification_id: string }>(
            "SELECT notification_id FROM pending_agent_inputs WHERE target_agent_id = $1",
            [f.goal.coordinator.id],
          ),
        ).toEqual([{ notification_id: `goal-plan-review:${f.planId}` }]);
      } finally {
        releaseParent.release();
        await Promise.allSettled([goalieCommand, settlement]);
      }
    },
    120_000,
  );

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

  const goalieInputs = (goalieAgentId: number) =>
    env.readCommitted<{ notification_id: string }>(
      "SELECT notification_id FROM pending_agent_inputs WHERE target_agent_id = $1",
      [goalieAgentId],
    );

  /** A child Plan at a no-round hold whose notice nobody has sent yet. */
  async function heldPlan(seed: PostgresSession) {
    const f = await fixture(seed);
    const open = async (count: number) => {
      const topology = await createValidatorTopology(seed.db, f.child, {
        freezeExecution: true,
        count,
      });
      const requester = { kind: "system" as const, validatorOwnerTaskId: f.child.taskId };
      const round = await openRound(seed.db, {
        target: { kind: "plan", taskId: f.child.taskId, planId: f.planId },
        requester,
        passes: topology.validators.map((reviewer) => ({
          roleSlug: reviewer.roleName.toLowerCase().replace(/[^a-z0-9]+/g, "_"),
          assignment: "Review the Plan",
          requester,
        })),
      });
      return { roundId: round.roundId, reviewers: topology.validators.map(({ agent }) => agent) };
    };
    const lose = async (db: AppDb) => {
      if (f.pass.validatorAgentId === null) throw new Error("pass validator missing");
      await failRunningValidationsForAgent(
        db,
        f.pass.validatorAgentId,
        f.pass.validatorExecutionGeneration,
      );
    };
    return { ...f, open, lose };
  }

  it("keeps a queued notice when a cancellation commits between the drain's stale read and its removal", async () => {
    const seed = await env.session("drain seed");
    const canceller = await env.session("drain canceller");
    const drainer = await env.session("drainer");
    const f = await heldPlan(seed);
    await f.lose(seed.db);
    await flushBackgroundWork();
    const notice = [{ notification_id: `goal-plan-review:${f.planId}` }];
    expect(await goalieInputs(f.goal.coordinator.id)).toEqual(notice);

    const { runtimeId } = await createTestRuntime(seed.db, { accountId: f.goal.accountId });
    const connectionId = crypto.randomUUID();
    await seed.db
      .update(runtimes)
      .set({
        status: "connected",
        activeConnectionId: connectionId,
        activeConnectionSeq: 1,
        connectionLeaseAt: new Date(),
      })
      .where(eq(runtimes.id, runtimeId));
    await seed.db
      .update(agents)
      .set({
        ...(await fixtureExecution(seed.db, f.goal.taskId)),
        runtimeId,
        pid: 42,
        turnIncarnationId: crypto.randomUUID(),
      })
      .where(eq(agents.id, f.goal.coordinator.id));
    vi.mocked(connection.authorityForRuntime).mockReturnValue(
      sessionAuthority(runtimeId, connectionId, 1),
    );
    vi.mocked(connection.isRuntimeConnected).mockReturnValue(true);
    const sent: string[] = [];
    checkedSpyOn(commands, "sendRuntimeCommand").mockImplementation((...args) => {
      sent.push(args[1].type);
      return acceptRuntimeCommand(...args);
    });

    const next = await f.open(1);
    const commit = gateBeforeCommit(canceller);
    const cancellation = cancelRound(commit.db, {
      roundId: next.roundId,
      reason: "validation turned off",
    });
    await commit.entered;
    // The drain still reads the running round, so it takes the notice for stale.
    const drain = dispatchPendingInputsForAgent(drainer.db, f.goal.coordinator.id);
    try {
      expect(await env.waitUntilBlocked(drainer, { operation: drain })).toContain(canceller.pid);
      expect(sent).toEqual([]);
    } finally {
      commit.release();
      await Promise.allSettled([cancellation, drain]);
    }
    await cancellation;
    await drain;
    expect(await goalieInputs(f.goal.coordinator.id)).toEqual(notice);

    await dispatchPendingInputsForAgent(seed.db, f.goal.coordinator.id);
    expect(sent).toEqual(["SendInput"]);
    vi.mocked(connection.authorityForRuntime).mockReturnValue(null);
  }, 120_000);

  it("sends nothing for a repair paused while a newer round is cancelled and its notice read", async () => {
    const seed = await env.session("repair seed");
    const repairer = await env.session("paused repair");
    const f = await heldPlan(seed);
    const roundId = f.pass.roundId ?? "missing round";
    await f.lose(seed.db);
    await flushBackgroundWork();
    const [effect] = await seed.db
      .select()
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.taskId, f.child.taskId),
          eq(taskEffects.originKey, `goal_plan_review:${roundId}`),
        ),
      );
    if (!effect) throw new Error("Plan notice repair missing");
    // The repair as armed, before any delivery.
    await seed.db.update(taskEffects).set({ result: null }).where(eq(taskEffects.id, effect.id));
    await seed.db
      .delete(pendingAgentInputs)
      .where(eq(pendingAgentInputs.targetAgentId, f.goal.coordinator.id));

    const reached = barrier();
    const resume = barrier();
    const transaction = repairer.db.transaction.bind(repairer.db);
    const gate = vi.spyOn(repairer.db, "transaction").mockImplementationOnce(async (...args) => {
      reached.release();
      await resume.wait;
      return transaction(...args);
    });
    const repair = reportGoalPlanReview(repairer.db, {
      effectId: effect.id,
      hold: { kind: "round", roundId },
      childTaskId: f.child.taskId,
      goalTaskId: f.goal.taskId,
      planId: f.planId,
    });
    try {
      await reached.wait;
      const next = await f.open(1);
      const reviewer = next.reviewers[0];
      if (!reviewer) throw new Error("reviewer missing");
      await failRunningValidationsForAgent(seed.db, reviewer.id, reviewer.executionGeneration);
      await flushBackgroundWork();
      await runEffectSweep(seed.db, { kinds: ["db_repair"] });
      expect(await goalieInputs(f.goal.coordinator.id)).toEqual([
        { notification_id: `goal-plan-review:${f.planId}` },
      ]);
      await seed.db
        .delete(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, f.goal.coordinator.id));
    } finally {
      resume.release();
      await Promise.allSettled([repair]);
      gate.mockRestore();
    }
    expect(await repair).toEqual({
      outcome: "stale",
      reason: "a later round on this Plan revision has ended",
    });
    expect(await goalieInputs(f.goal.coordinator.id)).toEqual([]);
  }, 120_000);

  it("ends a round once when both of its passes are lost at the same time", async () => {
    const seed = await env.session("two-pass seed");
    const holder = await env.session("two-pass holder");
    const first = await env.session("first loss");
    const second = await env.session("second loss");
    const f = await heldPlan(seed);
    await f.lose(seed.db);
    await flushBackgroundWork();
    await seed.db.delete(userNotifications).where(eq(userNotifications.taskId, f.child.taskId));
    const round = await f.open(2);
    const [one, two] = round.reviewers;
    if (!one || !two) throw new Error("reviewers missing");

    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [f.child.taskId]);
    const losses = [
      failRunningValidationsForAgent(first.db, one.id, one.executionGeneration),
      failRunningValidationsForAgent(second.db, two.id, two.executionGeneration),
    ];
    try {
      await env.waitUntilBlocked(first);
      await env.waitUntilBlocked(second);
    } finally {
      await holder.query("COMMIT");
      await Promise.allSettled(losses);
    }
    await Promise.all(losses);
    await flushBackgroundWork();

    expect(
      await env.readCommitted("SELECT status FROM validations WHERE round_id = $1", [
        round.roundId,
      ]),
    ).toEqual([{ status: "unavailable" }, { status: "unavailable" }]);
    expect(
      await env.readCommitted("SELECT status FROM validation_rounds WHERE id = $1", [
        round.roundId,
      ]),
    ).toEqual([{ status: "cancelled" }]);
    expect(
      await env.readCommitted("SELECT plan_gate FROM task_states WHERE task_id = $1", [
        f.child.taskId,
      ]),
    ).toEqual([{ plan_gate: "awaiting_user" }]);
    expect(
      await env.readCommitted(
        "SELECT event_type FROM events WHERE task_id = $1 AND payload->>'roundId' = $2 AND event_type IN ('PlanValidationErrored', 'ValidationUnavailable') ORDER BY event_type",
        [f.child.taskId, round.roundId],
      ),
    ).toEqual([
      { event_type: "PlanValidationErrored" },
      // The last pass and its round each record the ending once.
      { event_type: "ValidationUnavailable" },
      { event_type: "ValidationUnavailable" },
    ]);
    expect(
      await env.readCommitted(
        "SELECT subject_ref FROM user_notifications WHERE task_id = $1 AND category = 'planApproval'",
        [f.child.taskId],
      ),
    ).toEqual([{ subject_ref: `plan:${f.planId}` }]);
    expect(await goalieInputs(f.goal.coordinator.id)).toEqual([
      { notification_id: `goal-plan-review:${f.planId}` },
    ]);
  }, 120_000);
});
