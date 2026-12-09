import { flushBackgroundWork } from "@/server/engine/background";
import { updateTaskPolicy } from "../helpers/fixtures";
import * as lifecycle from "@/server/engine/lifecycle";
import { ulid } from "ulid";
import { requestGoalPlanValidation } from "@/server/engine/goal-plan-validation";
import { installExactCurrentPlanSnapshot } from "@/server/task-state/plan-cycle";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { agents, plans, todos, validations } from "@/server/db/schema";
import { resolveNewAgentExecutionTarget } from "@/server/engine/agent-execution-repo";
import {
  liveGoalAgentIds,
  type PreparedValidatorInstance,
} from "@/server/engine/goal-validator-instances";
import { formatGoalAgentCapRefusal } from "@/server/engine/messages";
import { openRound, promoteDeferredValidationPasses } from "@/server/engine/validation-rounds";
import { normalizeValidatorRoleSlug } from "@/server/engine/validator-selection";
import { createValidatorTopology, scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import { seedSubmittedResultV2 } from "../helpers/result-fixtures";
import { seedValidationRound } from "../helpers/validation-v2-schema";
import {
  createPostgresTestEnv,
  runPostgresCleanup,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

describePostgres("goal validator provisioning under the goal cap", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;
  beforeAll(async () => {
    env = await createPostgresTestEnv({
      label: "goal_validator_provisioning",
      schema: { kind: "app" },
    });
    seeder = await env.session("seeder", { eager: true });
    // Connect the independent lock inspector before any holder transaction.
    await env.readCommitted("SELECT 1");
    vi.spyOn(lifecycle, "assertForkConfigAvailable").mockResolvedValue(undefined);
  }, 180_000);
  afterEach(async () => {
    await runPostgresCleanup([() => flushBackgroundWork(), () => env.retireBackends([seeder])]);
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    await env.destroy();
  });

  /** A goal with the goalie and `liveValidators` live, already-reviewed validators of one role. */
  async function goalWith(liveValidators: number) {
    const goal = await scaffoldTask(seeder.db, {
      taskNumber: 1,
      taskSlug: "goal",
      withWorker: false,
    });
    await updateTaskPolicy(seeder.db, goal.taskId, { kind: "goal" });
    const topology = await createValidatorTopology(seeder.db, goal, { count: 1 });
    const reviewer = topology.validators[0];
    if (!reviewer) throw new Error("missing reviewer");
    const [row] = await seeder.db.select().from(agents).where(eq(agents.id, reviewer.agent.id));
    if (!row) throw new Error("missing reviewer row");
    for (let index = 2; index <= liveValidators; index += 1)
      await seeder.db.insert(agents).values({
        ...row,
        id: undefined,
        lastLifecycleEventId: null,
        projectionUpdatedAt: null,
        wireName: `reviewer_${String(index)}`,
        instanceIndex: index,
        sessionId: `review-session-${String(index)}`,
      });
    // Every live validator has reviewed before, so a new pass births an instance.
    const live = await seeder.db.select().from(agents).where(eq(agents.roleId, reviewer.roleId));
    for (const [index, agent] of live.entries())
      await seeder.db.insert(validations).values({
        id: ulid(),
        projectId: goal.projectId,
        number: 9000 + index,
        taskId: goal.taskId,
        kind: "result",
        status: "completed",
        validatorAgentId: agent.id,
        purpose: "fresh",
        completedAt: new Date(),
      });
    const target = await resolveNewAgentExecutionTarget(
      seeder.db,
      goal.projectId,
      reviewer.roleId,
      "required",
    );
    const prepared: PreparedValidatorInstance = {
      role: {
        id: reviewer.roleId,
        name: reviewer.roleName,
        slug: normalizeValidatorRoleSlug(reviewer.roleName),
      },
      agentConfig: { type: "claude", model: "sonnet" },
      executionRepo: target.snapshot,
    };
    const requester = {
      kind: "goalie" as const,
      validatorOwnerTaskId: goal.taskId,
      requesterTaskId: goal.taskId,
      requestedByAgentId: goal.coordinator.id,
    };
    return { goal, reviewer, prepared, requester };
  }

  async function child(goal: ScaffoldResult, taskNumber: number) {
    const scaffold = await scaffoldTask(seeder.db, {
      accountId: goal.accountId,
      userId: goal.userId,
      taskNumber,
      taskSlug: `child-${String(taskNumber)}`,
      withWorker: false,
    });
    await updateTaskPolicy(seeder.db, scaffold.taskId, {
      projectId: goal.projectId,
      goalTaskId: goal.taskId,
      relatedTaskId: goal.taskId,
    });
    scaffold.projectId = goal.projectId;
    const result = await seedSubmittedResultV2(seeder.db, scaffold.taskId);
    return { scaffold, result };
  }

  const settle = <T>(promise: Promise<T>) =>
    promise.then(
      (value) => ({ ok: true as const, value }),
      (error: Error) => ({ ok: false as const, error }),
    );

  it("admits exactly one of two concurrent requests for the last goal slot", async () => {
    // Goalie + 2 live validators: one slot left.
    const { goal, prepared, requester } = await goalWith(2);
    const one = await child(goal, 2);
    const two = await child(goal, 3);
    const holder = await env.session("goal holder", { eager: true });
    const first = await env.session("first request", { eager: true });
    const second = await env.session("second request", { eager: true });
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [goal.taskId]);
    const a = settle(
      openRound(first.db, {
        target: { kind: "result", taskId: one.scaffold.taskId, ...one.result },
        requester,
        passes: [{ assignment: "First child", provision: prepared }],
      }),
    );
    let b: typeof a | undefined;
    try {
      expect(await env.waitUntilBlocked(first)).toContain(holder.pid);
      b = settle(
        openRound(second.db, {
          target: { kind: "result", taskId: two.scaffold.taskId, ...two.result },
          requester,
          passes: [{ assignment: "Second child", provision: prepared }],
        }),
      );
      expect(await env.waitUntilBlocked(second)).not.toHaveLength(0);
    } finally {
      await holder.query("COMMIT");
      await Promise.all([a, b]);
    }
    const results = await Promise.all([a, b]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    const refused = results.find((result) => !result.ok);
    expect(refused?.ok === false ? refused.error.message : "").toBe(
      formatGoalAgentCapRefusal({ live: 4, requested: 1, cap: 4 }),
    );
    const goalAgents = await env.readCommitted<{ id: number }>(
      "SELECT id FROM agents WHERE task_id = $1",
      [goal.taskId],
    );
    expect(goalAgents).toHaveLength(4);
    expect(await liveGoalAgentIds(seeder.db, goal.taskId)).toHaveLength(4);
  });

  it("never lets a fresh request and a reviewer revival share the last slot", async () => {
    // Goalie + reviewer + 2 more validators, with the reviewer stopped: one slot left.
    const { goal, reviewer, prepared, requester } = await goalWith(3);
    await seeder.db
      .update(agents)
      .set({ state: "unknown" })
      .where(eq(agents.id, reviewer.agent.id));
    const repaired = await child(goal, 2);
    const queued = await seedValidationRound(seeder.db, repaired.scaffold, {
      target: { targetKind: "result", ...repaired.result },
      passes: [
        {
          kind: "result",
          status: "queued",
          validatorAgentId: reviewer.agent.id,
          validatorExecutionGeneration: 0,
          requestedRoleId: reviewer.roleId,
          requestedRoleSlug: reviewer.roleName,
          purpose: "reverify",
          isReverification: true,
          requesterKind: "goalie",
          requestedByAgentId: goal.coordinator.id,
          requesterTaskId: goal.taskId,
        },
      ],
    });
    const repairId = queued.passes[0]?.id ?? "";
    const todoId = `todo-${repairId}`;
    await seeder.db.insert(todos).values({
      id: todoId,
      taskId: repaired.scaffold.taskId,
      seq: 1,
      content: "Re-verify the repair",
      kind: "question",
      targetType: "agent",
      targetAgentId: reviewer.agent.id,
    });
    await seeder.db
      .update(validations)
      .set({ assignmentTodoId: todoId })
      .where(eq(validations.id, repairId));
    const fresh = await child(goal, 3);

    const holder = await env.session("goal holder", { eager: true });
    const request = await env.session("fresh request", { eager: true });
    const promoter = await env.session("promoter", { eager: true });
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [goal.taskId]);
    const opened = settle(
      openRound(request.db, {
        target: { kind: "result", taskId: fresh.scaffold.taskId, ...fresh.result },
        requester,
        passes: [{ assignment: "Fresh child", provision: prepared }],
      }),
    );
    let whileHeld: Awaited<ReturnType<typeof promoteDeferredValidationPasses>>;
    try {
      expect(await env.waitUntilBlocked(request)).toContain(holder.pid);
      // The promoter skips a locked goal row and waits for the next sweep.
      whileHeld = await promoteDeferredValidationPasses(promoter.db, reviewer.agent.id);
    } finally {
      await holder.query("COMMIT");
      await opened;
    }
    expect(whileHeld.promoted).toEqual([]);
    expect((await opened).ok).toBe(true);
    // The fresh validator took the slot, so the revival keeps waiting.
    const after = await promoteDeferredValidationPasses(promoter.db, reviewer.agent.id);
    expect(after.promoted).toEqual([]);
    const [repair] = await env.readCommitted<{ status: string }>(
      "SELECT status FROM validations WHERE id = $1",
      [repairId],
    );
    expect(repair?.status).toBe("queued");
    expect(await liveGoalAgentIds(seeder.db, goal.taskId)).toHaveLength(4);
  });

  async function ownPlan(liveValidators = 1) {
    const goal = await scaffoldTask(seeder.db, {
      taskStatus: "planning",
      requirePlanApproval: true,
      coordinatorState: "idle",
      withWorker: false,
    });
    await updateTaskPolicy(seeder.db, goal.taskId, { kind: "goal" });
    const topology = await createValidatorTopology(seeder.db, goal, { count: 1, defaultIndex: 0 });
    const reviewer = topology.validators[0];
    if (!reviewer) throw new Error("missing reviewer");
    if (liveValidators === 2) {
      const [row] = await seeder.db.select().from(agents).where(eq(agents.id, reviewer.agent.id));
      if (!row) throw new Error("missing reviewer agent");
      await seeder.db.insert(agents).values({
        ...row,
        id: undefined,
        lastLifecycleEventId: null,
        projectionUpdatedAt: null,
        wireName: "own_reviewer_2",
        instanceIndex: 2,
        sessionId: "own-reviewer-2",
      });
    }
    const planId = ulid();
    await installExactCurrentPlanSnapshot(seeder.db, {
      taskId: goal.taskId,
      planId,
      content: "Own goal Plan",
    });
    const authority = {
      origin: "browser" as const,
      goalTaskId: goal.taskId,
      planId,
      coordinator: { id: goal.coordinator.id, executionGeneration: 0 },
      validatorRoleId: reviewer.roleId,
    };
    return {
      goal,
      planId,
      input: {
        authority,
        commandId: ulid(),
        requesterUserId: goal.userId,
        passes: [{ assignment: "Own Plan review" }],
      },
    };
  }

  it.each(["generation", "approval", "supersession"])(
    "rechecks %s after own-goal admission blocks on the goal",
    async (change) => {
      const f = await ownPlan();
      const holder = await env.session(`own-plan-${change}-holder`, { eager: true });
      const requester = await env.session(`own-plan-${change}-requester`, { eager: true });
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [f.goal.taskId]);
      const operation = settle(requestGoalPlanValidation(requester.db, f.input));
      try {
        expect(await env.waitUntilBlocked(requester)).toContain(holder.pid);
        if (change === "generation")
          await holder.db
            .update(agents)
            .set({ executionGeneration: 1 })
            .where(eq(agents.id, f.goal.coordinator.id));
        if (change === "approval")
          await holder.db
            .update(plans)
            .set({ approvalStatus: "approved" })
            .where(eq(plans.id, f.planId));
        if (change === "supersession")
          await holder.db.update(plans).set({ isCurrent: false }).where(eq(plans.id, f.planId));
      } finally {
        await holder.query("COMMIT");
        await operation;
      }
      const refused = await operation;
      expect(refused.ok).toBe(false);
      expect(!refused.ok && refused.error.message).toMatch(/stale|current|pending/i);
      expect(
        await env.readCommitted("SELECT id FROM validation_rounds WHERE task_id = $1", [
          f.goal.taskId,
        ]),
      ).toEqual([]);
      expect(
        await env.readCommitted("SELECT id FROM validations WHERE task_id = $1", [f.goal.taskId]),
      ).toEqual([]);
      expect(await liveGoalAgentIds(seeder.db, f.goal.taskId)).toHaveLength(2);
    },
  );

  it("serializes a browser and goalie request on the same pending own Plan", async () => {
    const f = await ownPlan(2);
    const holder = await env.session("own-plan-holder", { eager: true });
    const browser = await env.session("own-plan-browser", { eager: true });
    const goalie = await env.session("own-plan-goalie", { eager: true });
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [f.goal.taskId]);
    const a = settle(requestGoalPlanValidation(browser.db, f.input));
    let b: typeof a | undefined;
    try {
      expect(await env.waitUntilBlocked(browser)).toContain(holder.pid);
      b = settle(
        requestGoalPlanValidation(goalie.db, {
          ...f.input,
          commandId: ulid(),
          requesterUserId: undefined,
          authority: { ...f.input.authority, origin: "goalie" },
        }),
      );
      expect(await env.waitUntilBlocked(goalie)).not.toHaveLength(0);
    } finally {
      await holder.query("COMMIT");
      await Promise.all([a, b]);
    }
    const results = await Promise.all([a, b]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(
      await env.readCommitted("SELECT id FROM validation_rounds WHERE task_id = $1", [
        f.goal.taskId,
      ]),
    ).toHaveLength(1);
    // The winner runs on a never-reviewed reviewer, so no instance is born.
    expect(await liveGoalAgentIds(seeder.db, f.goal.taskId)).toHaveLength(3);
  });
});
