import { fixtureExecution } from "../helpers/fixtures";
import { seedValidationFinding, seedValidationRound } from "../helpers/validation-v2-schema";
import { appendAndProjectTaskLifecycle } from "@/server/lifecycle/projector";
import { updateTaskPolicy } from "../helpers/fixtures";
import { and, eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { describe, expect, it, beforeEach } from "vitest";
import {
  artifacts,
  events,
  pendingAgentInputs,
  plans,
  roles,
  tasks,
  validationRounds,
  validationFindings,
  validations,
  workflowRoles,
  workflows,
  agents,
  ownerNotificationIntents,
  taskEffects,
  taskStates,
  type AgentState,
} from "@/server/db/schema";
import { runQuiescenceForTask } from "../helpers/quiescence-job";
import { openRound, settleRoundIfTerminal } from "@/server/engine/validation-rounds";
import {
  completeValidationPass,
  failRunningValidationsForAgent,
  planPassesForTarget,
  requestValidation,
} from "@/server/engine/validation";
import { resolveHasValidator, resolveValidationState } from "@/server/engine/task-views";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import {
  createValidatorTopology,
  makeWorkerValidator,
  scaffoldTask,
  buildMcpSession,
  type ScaffoldResult,
} from "../helpers/fixtures";
import { seedSubmittedResultV2 } from "../helpers/result-fixtures";
import { effectRetryClock } from "../helpers/effect-retry-clock";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import {
  mcpSubmitPlan,
  recordGoaliePlanRejection,
  recordGoaliePlanApproval,
} from "@/server/engine/plan";
import { decideFinding, reportFinding } from "@/server/engine/findings";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { resolveTaskState } from "@/server/task-state/resolve";
import { flushGoalieOwnerNotificationIntents } from "@/server/engine/goal-bridge";
import {
  armGoalChildPlanHold,
  goalPlanReviewRepairKey,
  reportGoalPlanReview,
} from "@/server/engine/goal-plan-review";
import { validationEffortBudget } from "@/lib/validation-effort";
import { installExactCurrentPlanSnapshot } from "../helpers/current-plan-snapshot";
import { applyDormancyPark } from "@/server/task-state/seams/dormancy";
import { flushBackgroundWork } from "@/server/engine/background";
import { RECYCLE_STOP_REFUSED_REASON, RETIRED_STOP_REASON } from "@/server/db/lifecycle";

describe("goal-validation-path", () => {
  function roleSlug(name: string): string {
    return name.toLowerCase().replace(/[^a-z0-9]+/g, "_");
  }

  describe("unified validation path", () => {
    it.each(["goal", "child"] as const)(
      "refuses a paused %s before provisioning a goal reviewer",
      async (pausedOwner) => {
        const { db, pglite } = await createTestDatabase();
        try {
          const goal = await scaffoldTask(db, {
            freezeGitExecution: true,
            withWorker: false,
            taskNumber: 1,
            taskSlug: "pause-goal",
          });
          await updateTaskPolicy(db, goal.taskId, { kind: "goal" });
          const child = await scaffoldTask(db, {
            freezeGitExecution: true,
            accountId: goal.accountId,
            userId: goal.userId,
            withWorker: false,
            taskNumber: 2,
            taskSlug: "pause-child",
          });
          await updateTaskPolicy(db, child.taskId, {
            projectId: goal.projectId,
            goalTaskId: goal.taskId,
            relatedTaskId: goal.taskId,
          });
          child.projectId = goal.projectId;
          await db
            .update(agents)
            .set(await fixtureExecution(db, child.taskId))
            .where(eq(agents.taskId, child.taskId));
          const topology = await createValidatorTopology(db, goal, {
            freezeExecution: true,
            count: 1,
          });
          const result = await seedSubmittedResultV2(db, child.taskId);
          const targetId = pausedOwner === "goal" ? goal.taskId : child.taskId;
          const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, targetId));
          if (!state) throw new Error("state missing");
          await db.transaction((tx) =>
            appendAndProjectTaskLifecycle(tx, {
              taskId: targetId,
              previousLifecycleEventId: state.lastLifecycleEventId,
              dedupeKey: "pause-validation-owner",
              source: "user",
              payload: { type: "TaskExecutionPaused", cycle: state.cycle, userId: goal.userId },
            }),
          );
          const before = await db.select().from(agents);
          await expect(
            openRound(db, {
              target: { kind: "result", taskId: child.taskId, ...result },
              requester: {
                kind: "goalie",
                validatorOwnerTaskId: goal.taskId,
                requesterTaskId: goal.taskId,
                requestedByAgentId: goal.coordinator.id,
              },
              passes: [
                {
                  roleSlug: roleSlug(topology.validators[0]?.roleName ?? "missing"),
                  assignment: "Review after unpause",
                },
              ],
            }),
          ).rejects.toThrow();
          expect(await db.select().from(agents)).toEqual(before);
          expect(await db.select().from(validations)).toHaveLength(0);
          expect(await db.select().from(validationRounds)).toHaveLength(0);
          expect(await db.select().from(pendingAgentInputs)).toHaveLength(0);
        } finally {
          await destroyTestDatabase(pglite);
        }
      },
    );

    it("records a buried exact goal reviewer as unavailable and keeps the finding open", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const goal = await scaffoldTask(db, {
          freezeGitExecution: true,
          withWorker: false,
          taskNumber: 1,
          taskSlug: "buried-goal",
        });
        await updateTaskPolicy(db, goal.taskId, { kind: "goal" });
        const child = await scaffoldTask(db, {
          freezeGitExecution: true,
          accountId: goal.accountId,
          userId: goal.userId,
          withWorker: false,
          taskNumber: 2,
          taskSlug: "buried-child",
        });
        await updateTaskPolicy(db, child.taskId, {
          projectId: goal.projectId,
          goalTaskId: goal.taskId,
          relatedTaskId: goal.taskId,
        });
        child.projectId = goal.projectId;
        await db
          .update(agents)
          .set(await fixtureExecution(db, child.taskId))
          .where(eq(agents.taskId, child.taskId));
        const {
          validators: [reviewer],
        } = await createValidatorTopology(db, goal, { freezeExecution: true, count: 1 });
        if (!reviewer) throw new Error("goal reviewer fixture missing");
        const result = await seedSubmittedResultV2(db, child.taskId);
        const original = await seedValidationRound(db, child, {
          target: { targetKind: "result", ...result },
          status: "settled",
          passes: [
            {
              kind: "result",
              status: "completed",
              validatorAgentId: reviewer.agent.id,
              requestedRoleId: reviewer.roleId,
              requestedRoleSlug: reviewer.roleName,
              requesterKind: "goalie",
              requesterTaskId: goal.taskId,
              requestedByAgentId: goal.coordinator.id,
              purpose: "fresh",
              isReverification: false,
            },
          ],
        });
        const report = original.passes[0];
        if (!report) throw new Error("original goal review missing");
        const finding = await seedValidationFinding(db, child, {
          validationId: report.id,
          attemptId: result.attemptId,
          decision: "fix",
        });
        await db
          .update(agents)
          .set({
            state: "unknown",
            pid: null,
            intentionalStopAt: new Date(),
            stopReason: RECYCLE_STOP_REFUSED_REASON,
          })
          .where(eq(agents.id, reviewer.agent.id));
        const target = { kind: "result" as const, taskId: child.taskId, ...result };
        const passes = await planPassesForTarget(db, target);
        const repair = passes[0];
        if (!repair) throw new Error("goal repair missing");
        expect(repair).toMatchObject({
          reverifyValidationId: report.id,
          lineageRootFindingIds: [finding.findingId],
        });
        const round = await openRound(db, { target, requester: repair.requester, passes });
        const [reverify] = await db
          .select()
          .from(validations)
          .where(eq(validations.roundId, round.roundId));
        if (!reverify) throw new Error("unavailable pass missing");
        expect(reverify).toMatchObject({
          validatorAgentId: reviewer.agent.id,
          status: "unavailable",
          unavailableReason: "validator recovery unavailable: retired",
          assignmentTodoId: null,
        });
        expect(
          await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.targetAgentId, reviewer.agent.id)),
        ).toEqual([]);
        const [lineage] = await db
          .select()
          .from(validationFindings)
          .where(eq(validationFindings.id, finding.findingId));
        expect(lineage).toMatchObject({
          status: "open",
          validationId: report.id,
          lineageRootFindingId: finding.findingId,
          reverifyValidationId: reverify.id,
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("admits a goal-child pass through the same round and validation rows", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const goal = await scaffoldTask(db, {
          freezeGitExecution: true,
          withWorker: false,
          taskNumber: 1,
          taskSlug: "goal",
        });
        await updateTaskPolicy(db, goal.taskId, { kind: "goal" });
        const child = await scaffoldTask(db, {
          freezeGitExecution: true,
          accountId: goal.accountId,
          userId: goal.userId,
          withWorker: false,
          taskNumber: 2,
          taskSlug: "child",
        });
        await updateTaskPolicy(db, child.taskId, {
          projectId: goal.projectId,
          goalTaskId: goal.taskId,
          relatedTaskId: goal.taskId,
        });
        child.projectId = goal.projectId;
        await db
          .update(agents)
          .set(await fixtureExecution(db, child.taskId))
          .where(eq(agents.taskId, child.taskId));
        const topology = await createValidatorTopology(db, goal, {
          freezeExecution: true,
          count: 1,
        });
        const result = await seedSubmittedResultV2(db, child.taskId);

        const round = await openRound(db, {
          target: { kind: "result", taskId: child.taskId, ...result },
          requester: {
            kind: "goalie",
            validatorOwnerTaskId: goal.taskId,
            requestedByAgentId: goal.coordinator.id,
            requesterTaskId: goal.taskId,
          },
          passes: [
            {
              roleSlug: roleSlug(topology.validators[0]?.roleName ?? "missing"),
              assignment: "Trace the child flow end to end",
            },
          ],
        });

        const [pass] = await db
          .select()
          .from(validations)
          .where(eq(validations.id, round.validations[0]?.validationId ?? "missing"));
        expect(pass?.taskId).toBe(child.taskId);
        expect(pass?.requesterKind).toBe("goalie");
        expect(pass?.requesterTaskId).toBe(goal.taskId);
        expect(pass?.validatorAgentId).toBe(topology.validators[0]?.agent.id);
        if (!pass?.assignmentTodoId || !pass.validatorAgentId) {
          throw new Error("goalie pass assignment missing");
        }
        await completeValidationPass(db, {
          validationId: pass.id,
          todoId: pass.assignmentTodoId,
          summary: "Goalie pass settled",
          senderAgentId: pass.validatorAgentId,
          senderWire: topology.validators[0]?.agent.wireName ?? "validator",
          commandId: "goalie-pass-complete",
        });
        expect(
          await db.select().from(validationRounds).where(eq(validationRounds.id, round.roundId)),
        ).toEqual([expect.objectContaining({ status: "settled", targetKind: "result" })]);
        expect(
          await db
            .select()
            .from(pendingAgentInputs)
            .where(
              eq(pendingAgentInputs.notificationId, `validation-round:${round.roundId}:settlement`),
            ),
        ).toEqual([expect.objectContaining({ targetAgentId: goal.coordinator.id })]);
        expect(await runQuiescenceForTask(db, { taskId: child.taskId })).toMatchObject({
          claimed: 1,
          failed: 0,
        });
        // Both queued deliveries on this route are prose an agent reads, and the
        // lifecycle rows behind them render nothing, so each owes the chat a row.
        const childNotices = await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, child.taskId), eq(events.eventType, "SystemInput")))
          .orderBy(events.id);
        const childKinds = childNotices.map((row) =>
          row.payload.type === "SystemInput" ? row.payload.kind : row.eventType,
        );
        expect(childKinds).toContain("validation_assignment");
        const assignment = childNotices.find(
          (row) =>
            row.payload.type === "SystemInput" && row.payload.kind === "validation_assignment",
        );
        expect(assignment?.agentId).toBe(topology.validators[0]?.agent.id);
        const goalNotices = await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, goal.taskId), eq(events.eventType, "SystemInput")));
        expect(
          goalNotices
            .map((row) => (row.payload.type === "SystemInput" ? row.payload.kind : row.eventType))
            .sort(),
        ).toEqual(["goal_child_notice", "validation_settlement"]);
        expect(goalNotices.every((row) => row.agentId === goal.coordinator.id)).toBe(true);
        const milestones = await db
          .select({ payload: events.payload })
          .from(events)
          .where(and(eq(events.taskId, goal.taskId), eq(events.eventType, "ChildTaskTransition")));
        expect(milestones.map((row) => row.payload)).toContainEqual({
          type: "ChildTaskTransition",
          childTaskId: child.taskId,
          transition: "validation_completed",
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  async function makeTaskAGoal(db: TestDb, taskId: string): Promise<void> {
    await updateTaskPolicy(db, taskId, { kind: "goal" });
  }

  async function loadTask(db: TestDb, taskId: string) {
    const rows = await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
    const row = rows[0];
    if (!row) throw new Error("task not found");
    return row;
  }

  describe("goal tasks: no control-plane validation path", () => {
    it("resolveHasValidator is false for a goal task whose workflow HAS a validator", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        await makeWorkerValidator(db, s.workerRoleId);

        // Same workflow, same validator role — only the task kind differs.
        const task = { id: s.taskId, workflowId: s.workflowId };
        expect(await resolveHasValidator(db, { ...task, kind: "regular" })).toBe(true);
        expect(await resolveHasValidator(db, { ...task, kind: "goal" })).toBe(false);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("the validation snapshot slice reports hasValidator=false once the task is a goal", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        await makeWorkerValidator(db, s.workerRoleId);

        const before = await resolveValidationState(db, await loadTask(db, s.taskId));
        expect(before.hasValidator).toBe(true);

        await makeTaskAGoal(db, s.taskId);
        const after = await resolveValidationState(db, await loadTask(db, s.taskId));
        expect(after.hasValidator).toBe(false);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("requestValidation throws on a goal task, for both kinds", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        await makeWorkerValidator(db, s.workerRoleId);
        await makeTaskAGoal(db, s.taskId);

        await expect(requestValidation(db, { taskId: s.taskId, kind: "plan" })).rejects.toThrow(
          /goal tasks do not use the control-plane validation path/,
        );
        await expect(requestValidation(db, { taskId: s.taskId, kind: "result" })).rejects.toThrow(
          /goal tasks do not use the control-plane validation path/,
        );
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("rejects a goal task before reaching the multi-validator ambiguity", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        await makeWorkerValidator(db, s.workerRoleId);

        // A goal workflow carrying a SECOND validator — exactly the shape that
        // has no well-defined single validator to dispatch to.
        const v2 = ulid();
        await db.insert(roles).values({
          id: v2,
          projectId: s.projectId,
          name: "val2",
          description: "V2",
          systemPrompt: "x",
          agent: { type: "claude", model: "sonnet" },
          isValidator: true,
        });
        await db.insert(workflowRoles).values({ workflowId: s.workflowId, roleId: v2 });
        await db
          .update(workflows)
          .set({ isGoalWorkflow: true })
          .where(eq(workflows.id, s.workflowId));
        await makeTaskAGoal(db, s.taskId);

        await expect(requestValidation(db, { taskId: s.taskId, kind: "result" })).rejects.toThrow(
          /goal tasks do not use the control-plane validation path/,
        );
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("refuses to guess when a REGULAR task is bound to a multi-validator workflow", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        await makeWorkerValidator(db, s.workerRoleId);
        const v2 = ulid();
        await db.insert(roles).values({
          id: v2,
          projectId: s.projectId,
          name: "val2",
          description: "V2",
          systemPrompt: "x",
          agent: { type: "claude", model: "sonnet" },
          isValidator: true,
        });
        await db.insert(workflowRoles).values({ workflowId: s.workflowId, roleId: v2 });
        await db
          .update(workflows)
          .set({ isGoalWorkflow: true })
          .where(eq(workflows.id, s.workflowId));

        // `kind='goal'` and `isGoalWorkflow` are NOT welded together: task.duplicate
        // copies `workflowId` without `kind`, and both MCP create_task tools resolve
        // a workflow by name with no goal filter. So a regular task can reach a
        // multi-validator goal workflow, where no validator choice is defensible.
        // Silently picking one (the old `LIMIT 1`, unordered) is the bug.
        await expect(requestValidation(db, { taskId: s.taskId, kind: "result" })).rejects.toThrow(
          /several validator roles and no default/,
        );
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("leaves the regular-task validator path intact", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { freezeGitExecution: true });
        await makeWorkerValidator(db, s.workerRoleId);
        await db.insert(artifacts).values({
          seq: 1,
          id: ulid(),
          taskId: s.taskId,
          agentId: s.coordinator.id,
          type: "commit",
          title: "Current repository head",
          refData: {
            sha: "a".repeat(40),
            branch: "unc/goal-validation-path",
            message: "test head",
          },
        });

        const result = await seedSubmittedResultV2(db, s.taskId);
        const round = await openRound(db, {
          target: {
            kind: "result",
            taskId: s.taskId,
            resultId: result.resultId,
            attemptId: result.attemptId,
          },
          requester: { kind: "system", validatorOwnerTaskId: s.taskId },
          passes: [{ assignment: "Validate the Result." }],
        });
        const res = round.validations[0];
        if (!res) throw new Error("Result pass missing");
        const [pass] = await db
          .select()
          .from(validations)
          .where(eq(validations.id, res.validationId));
        expect(pass?.roundId).toBeTruthy();
        expect(pass?.requesterKind).toBe("system");
        if (!pass?.roundId || !pass.assignmentTodoId || !pass.validatorAgentId) {
          throw new Error("system pass assignment missing");
        }
        await completeValidationPass(db, {
          validationId: pass.id,
          todoId: pass.assignmentTodoId,
          summary: "System pass settled",
          senderAgentId: pass.validatorAgentId,
          senderWire: s.worker?.wireName ?? "worker",
          commandId: "system-pass-complete",
        });
        expect(
          await db.select().from(validationRounds).where(eq(validationRounds.id, pass.roundId)),
        ).toEqual([expect.objectContaining({ status: "settled", targetKind: "result" })]);
        expect(
          await db
            .select()
            .from(pendingAgentInputs)
            .where(
              eq(pendingAgentInputs.notificationId, `validation-round:${pass.roundId}:settlement`),
            ),
        ).toEqual([expect.objectContaining({ targetAgentId: s.coordinator.id })]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});

describe("goal-child-plan-review", () => {
  /**
   * A goal child's own automatic Plan round reports to the child's coordinator.
   * The goalie acts as the user for the child: it hears about the Plan hold and
   * about pending decisions, each through its own durable path.
   */

  beforeEach(() => {
    process.env.VITEST = "true";
  });

  async function parkGoalDormant(db: TestDb, goal: ScaffoldResult): Promise<void> {
    const { runtimeId } = await createTestRuntime(db, {
      accountId: goal.accountId,
    });
    await connectTestRuntime(db, runtimeId);
    const anchor = new Date(Date.now() - 120_000);
    const spawnIncarnationId = crypto.randomUUID();
    await db.update(tasks).set({ dormancyStartedAt: anchor }).where(eq(tasks.id, goal.taskId));
    await db
      .update(agents)
      .set({ state: "idle", pid: 4242, runtimeId, turnIncarnationId: spawnIncarnationId })
      .where(eq(agents.id, goal.coordinator.id));
    const state = await resolveTaskState(db, goal.taskId);
    const [owner] = await db.select().from(agents).where(eq(agents.id, goal.coordinator.id));
    if (!state || !owner) throw new Error("goal task owner missing");
    await db.insert(taskEffects).values({
      id: ulid(),
      originKey: `test:goal-running-incarnation:${goal.taskId}`,
      taskId: goal.taskId,
      effectKind: "runtime_spawn",
      target: String(goal.coordinator.id),
      state: "succeeded",
      runtimeId,
      agentId: String(goal.coordinator.id),
      executionGeneration: owner.executionGeneration,
      spawnIncarnationId,
      originCycle: state.cycle,
      payload: {},
    });
    const parked = await applyDormancyPark(db, {
      taskId: goal.taskId,
      now: new Date(),
      anchor,
      agents: await db.select().from(agents).where(eq(agents.taskId, goal.taskId)),
    });
    expect(parked.parked).toBe(true);
  }

  async function setupChildPlanRound(
    db: TestDb,
    opts: { goalieState?: AgentState; dormantGoal?: boolean } = {},
  ) {
    const goal = await scaffoldTask(db, {
      freezeGitExecution: true,
      withWorker: false,
      taskNumber: 1,
      taskSlug: "goal-1",
      taskStatus: "running",
      coordinatorState: opts.goalieState ?? "working",
    });
    await db.update(taskStates).set({ phase: "execute" }).where(eq(taskStates.taskId, goal.taskId));
    await updateTaskPolicy(db, goal.taskId, { kind: "goal" });
    await createValidatorTopology(db, goal, { freezeExecution: true, count: 1 });
    if (opts.dormantGoal) await parkGoalDormant(db, goal);

    const child = await scaffoldTask(db, {
      freezeGitExecution: true,
      accountId: goal.accountId,
      userId: goal.userId,
      taskNumber: 2,
      taskSlug: "core-child",
      taskStatus: "planning",
      requirePlanApproval: true,
      coordinatorState: "idle",
      workerState: "idle",
    });
    await updateTaskPolicy(db, child.taskId, {
      projectId: goal.projectId,
      goalTaskId: goal.taskId,
      relatedTaskId: goal.taskId,
      validationEffort: "light",
    });
    child.projectId = goal.projectId;
    await db
      .update(agents)
      .set(await fixtureExecution(db, child.taskId))
      .where(eq(agents.taskId, child.taskId));
    await makeWorkerValidator(db, child.workerRoleId);
    const childSession = buildMcpSession(child, "coordinator", {
      taskKind: "regular",
      requirePlanApproval: true,
      validationEffort: "light",
    });
    const submitted = await mcpSubmitPlan(db, childSession, "Implement the core dependency", {
      commandId: "core-plan",
    });
    await runEffectSweep(db, { kinds: ["automatic_validation_kick"] });
    const [pass] = await db
      .select()
      .from(validations)
      .where(
        and(
          eq(validations.taskId, child.taskId),
          eq(validations.kind, "plan"),
          eq(validations.status, "running"),
        ),
      );
    if (!pass?.assignmentTodoId || !pass.validatorAgentId) {
      throw new Error("automatic Plan pass missing");
    }
    const validatorAgentId = pass.validatorAgentId;
    const todoId = pass.assignmentTodoId;
    const complete = async () => {
      await completeValidationPass(db, {
        validationId: pass.id,
        todoId,
        summary: "Automatic child pass complete",
        senderAgentId: validatorAgentId,
        senderWire: "validator",
        commandId: "automatic-plan-complete",
      });
      await flushBackgroundWork();
    };
    return { goal, child, planId: submitted.planId, pass, validatorAgentId, complete };
  }

  /** A direct goal child with no validator: its submission opens no round. */
  async function setupChildWithoutRound(
    db: TestDb,
    options: { requirePlanApproval?: boolean; userManaged?: boolean } = {},
  ) {
    const requirePlanApproval = options.requirePlanApproval ?? true;
    const goal = await scaffoldTask(db, {
      freezeGitExecution: true,
      withWorker: false,
      taskNumber: 1,
      taskSlug: "goal-1",
      taskStatus: "running",
      coordinatorState: "working",
    });
    await db.update(taskStates).set({ phase: "execute" }).where(eq(taskStates.taskId, goal.taskId));
    await updateTaskPolicy(db, goal.taskId, { kind: "goal" });
    const child = await scaffoldTask(db, {
      freezeGitExecution: true,
      accountId: goal.accountId,
      userId: goal.userId,
      withWorker: false,
      taskNumber: 2,
      taskSlug: "core-child",
      taskStatus: "planning",
      requirePlanApproval,
      coordinatorState: "idle",
    });
    await updateTaskPolicy(db, child.taskId, {
      projectId: goal.projectId,
      goalTaskId: goal.taskId,
      relatedTaskId: goal.taskId,
      validationEffort: "off",
      ...(options.userManaged === undefined ? {} : { userManaged: options.userManaged }),
    });
    child.projectId = goal.projectId;
    await db
      .update(agents)
      .set(await fixtureExecution(db, child.taskId))
      .where(eq(agents.taskId, child.taskId));
    const session = buildMcpSession(child, "coordinator", {
      taskKind: "regular",
      requirePlanApproval,
      validationEffort: "off",
    });
    const submit = (content: string, commandId: string) =>
      mcpSubmitPlan(db, session, content, { commandId });
    return { goal, child, submit };
  }

  async function inputsFor(db: TestDb, agentId: number) {
    return db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.targetAgentId, agentId));
  }

  async function planReviewEffects(db: TestDb, childTaskId: string, planId: string) {
    return db
      .select()
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.taskId, childTaskId),
          eq(taskEffects.effectKind, "db_repair"),
          sql`${taskEffects.payload}->>'repairKey' = ${goalPlanReviewRepairKey(childTaskId, planId)}`,
        ),
      );
  }

  describe("goal child's own Plan round", () => {
    it("reports findings to the child and tells the goalie only that the Plan waits", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await setupChildPlanRound(db);
        const advice = await reportFinding(db, {
          validationId: f.pass.id,
          callerAgentId: f.validatorAgentId,
          commandId: "minor-advice",
          severity: "MINOR",
          title: "Name the rollback step",
        });
        await decideFinding(db, {
          findingId: advice.id,
          commandId: "dispute-advice",
          actor: { kind: "coordinator", agentId: f.child.coordinator.id },
          decision: "wont_fix",
          comment: "Rollback is covered by the release runbook.",
        });
        await f.complete();

        expect((await resolveTaskState(db, f.child.taskId))?.planGate).toBe("awaiting_goalie");
        const settlement = `validation-round:${f.pass.roundId}:settlement`;
        const childInputs = await inputsFor(db, f.child.coordinator.id);
        expect(childInputs.find((row) => row.notificationId === settlement)?.payload).toContain(
          "Name the rollback step",
        );

        const goalieInputs = await inputsFor(db, f.goal.coordinator.id);
        expect(goalieInputs.map((row) => row.notificationId)).toEqual([
          `goal-plan-review:${f.planId}`,
        ]);
        expect(goalieInputs[0]).toMatchObject({
          taskId: f.goal.taskId,
          kind: "goal_child_notice",
          sourceChildTaskId: f.child.taskId,
        });
        expect(goalieInputs[0]?.payload).not.toContain("Name the rollback step");
        expect(await planReviewEffects(db, f.child.taskId, f.planId)).toEqual([
          expect.objectContaining({ target: f.goal.taskId, state: "succeeded" }),
        ]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("rejects the child's Plan on undecided advice without telling the goalie", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await setupChildPlanRound(db);
        await reportFinding(db, {
          validationId: f.pass.id,
          callerAgentId: f.validatorAgentId,
          commandId: "minor-advice",
          severity: "MINOR",
          title: "Name the rollback step",
        });
        await f.complete();

        expect((await resolveTaskState(db, f.child.taskId))?.planGate).toBe("authoring");
        const settlement = `validation-round:${f.pass.roundId}:settlement`;
        const childInputs = await inputsFor(db, f.child.coordinator.id);
        expect(childInputs.find((row) => row.notificationId === settlement)?.payload).toContain(
          "Name the rollback step",
        );
        expect(await inputsFor(db, f.goal.coordinator.id)).toEqual([]);
        expect(await planReviewEffects(db, f.child.taskId, f.planId)).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("holds a clean Plan for the goalie, then permits explicit rejection after a second review", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await setupChildPlanRound(db);
        const verdicts = () =>
          db
            .select()
            .from(events)
            .where(and(eq(events.taskId, f.child.taskId), eq(events.eventType, "PlanRejected")));
        await f.complete();
        expect((await resolveTaskState(db, f.child.taskId))?.planGate).toBe("awaiting_goalie");
        expect(await verdicts()).toEqual([]);
        expect(await db.select().from(plans).where(eq(plans.id, f.planId))).toEqual([
          expect.objectContaining({ approvalStatus: "pending", revision: 1 }),
        ]);

        const topology = await createValidatorTopology(db, f.goal, {
          freezeExecution: true,
          count: 1,
          roleNamePrefix: "Additional reviewer",
          wireNamePrefix: "additional_reviewer",
        });
        const validator = topology.validators[0];
        if (!validator) throw new Error("goal reviewer missing");
        const round = await openRound(db, {
          target: { kind: "plan", taskId: f.child.taskId, planId: f.planId },
          requester: {
            kind: "goalie",
            validatorOwnerTaskId: f.goal.taskId,
            requesterTaskId: f.goal.taskId,
            requestedByAgentId: f.goal.coordinator.id,
          },
          passes: [
            {
              roleSlug: validator.roleName.toLowerCase().replace(/[^a-z0-9]+/g, "_"),
              assignment: "Review the Plan's security boundaries",
            },
          ],
        });
        const pass = round.validations[0];
        if (!pass?.validatorAgentId) throw new Error("goal review pass missing");
        await reportFinding(db, {
          validationId: pass.validationId,
          callerAgentId: pass.validatorAgentId,
          commandId: "additional-plan-issue",
          severity: "MAJOR",
          title: "The Plan omits an authorization check",
        });
        await settleRoundIfTerminal(db, {
          validationId: pass.validationId,
          status: "completed",
          summary: "One major finding",
        });
        expect((await resolveTaskState(db, f.child.taskId))?.planGate).toBe("awaiting_goalie");
        expect(await verdicts()).toEqual([]);
        const [goalie] = await db.select().from(agents).where(eq(agents.id, f.goal.coordinator.id));
        if (!goalie) throw new Error("goalie missing");
        const actor = {
          goalTaskId: f.goal.taskId,
          goalieAgentId: goalie.id,
          goalieExecutionGeneration: goalie.executionGeneration,
        };
        await recordGoaliePlanRejection(db, {
          taskId: f.child.taskId,
          planId: f.planId,
          actor,
          commandId: "goalie-rejects-additional-finding",
          feedback: "Address the authorization finding.",
        });
        expect(await verdicts()).toMatchObject([
          {
            dedupeKey: "plan-reject:goalie-rejects-additional-finding",
            payload: { planId: f.planId },
          },
        ]);
        expect(await db.select().from(plans).where(eq(plans.id, f.planId))).toEqual([
          expect.objectContaining({ approvalStatus: "rejected", revision: 1 }),
        ]);
        await expect(
          recordGoaliePlanApproval(db, {
            taskId: f.child.taskId,
            planId: f.planId,
            actor,
            commandId: "cannot-approve-rejected-plan",
          }),
        ).rejects.toThrow("goalie Plan approval authority is stale");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("keeps blocking findings with the child and tells the goalie nothing", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await setupChildPlanRound(db);
        await reportFinding(db, {
          validationId: f.pass.id,
          callerAgentId: f.validatorAgentId,
          commandId: "blocker",
          severity: "BLOCKER",
          title: "The migration drops user data",
        });
        await f.complete();

        expect((await resolveTaskState(db, f.child.taskId))?.planGate).toBe("authoring");
        const childInputs = await inputsFor(db, f.child.coordinator.id);
        expect(
          childInputs.find(
            (row) => row.notificationId === `validation-round:${f.pass.roundId}:settlement`,
          )?.payload,
        ).toContain("The migration drops user data");
        expect(await inputsFor(db, f.goal.coordinator.id)).toEqual([]);
        expect(await planReviewEffects(db, f.child.taskId, f.planId)).toEqual([]);
        expect(
          await db
            .select()
            .from(ownerNotificationIntents)
            .where(eq(ownerNotificationIntents.taskId, f.child.taskId)),
        ).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("keeps a validator's suggestion with the child and sends the goalie the coordinator's escalation", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await setupChildPlanRound(db);
        const finding = await reportFinding(db, {
          validationId: f.pass.id,
          callerAgentId: f.validatorAgentId,
          commandId: "scope-question",
          severity: "MAJOR",
          title: "The Plan changes a public contract",
          needsDecision: true,
          proposal: "Approve the documented contract change",
        });
        await f.complete();

        const settlement = `validation-round:${f.pass.roundId}:settlement`;
        expect(
          (await inputsFor(db, f.child.coordinator.id)).some(
            (row) => row.notificationId === settlement,
          ),
        ).toBe(true);
        expect(await inputsFor(db, f.goal.coordinator.id)).toEqual([]);
        const intentsFor = () =>
          db
            .select()
            .from(ownerNotificationIntents)
            .where(eq(ownerNotificationIntents.findingId, finding.id));
        // A validator's needs_decision is the child coordinator's to triage.
        expect(await intentsFor()).toEqual([]);

        await decideFinding(db, {
          findingId: finding.id,
          commandId: "escalate-contract",
          actor: { kind: "coordinator", agentId: f.child.coordinator.id },
          decision: "needs_decision",
          comment: "Should the Plan change the public contract?",
          options: ["Approve the documented contract change.", "Keep the current contract."],
        });
        const intents = await intentsFor();
        expect(intents).toEqual([
          expect.objectContaining({ taskId: f.child.taskId, consumedAt: null }),
        ]);

        expect(await flushGoalieOwnerNotificationIntents(db, { taskId: f.child.taskId })).toBe(1);
        const goalieInputs = await inputsFor(db, f.goal.coordinator.id);
        expect(goalieInputs.map((row) => row.notificationId)).toEqual([
          `finding-decision:${intents[0]?.decisionId ?? ""}`,
        ]);
        expect(goalieInputs[0]?.payload).toContain("The Plan changes a public contract");
        expect(goalieInputs[0]?.payload).toContain(
          "option 1: Approve the documented contract change.",
        );
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("sends nothing for a hold that no longer names the current Plan", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await setupChildPlanRound(db);
        await f.complete();
        await db
          .delete(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, f.goal.coordinator.id));

        await expect(
          reportGoalPlanReview(db, {
            effectId: ulid(),
            hold: { kind: "round", roundId: f.pass.roundId ?? "missing-round" },
            childTaskId: f.child.taskId,
            goalTaskId: f.goal.taskId,
            planId: ulid(),
          }),
        ).resolves.toMatchObject({ outcome: "stale" });
        expect(await inputsFor(db, f.goal.coordinator.id)).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("wakes a dormant goal conversation for the Plan hold", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await setupChildPlanRound(db, { goalieState: "idle", dormantGoal: true });
        expect(await resolveTaskState(db, f.goal.taskId)).toMatchObject({
          phase: "assess",
          assessMode: "dormant",
        });
        await f.complete();

        const goalieInputs = await inputsFor(db, f.goal.coordinator.id);
        expect(goalieInputs).toEqual([
          expect.objectContaining({
            notificationId: `goal-plan-review:${f.planId}`,
            kind: "goal_child_notice",
            sourceChildTaskId: f.child.taskId,
          }),
        ]);
        expect(
          await db
            .select()
            .from(taskEffects)
            .where(
              and(eq(taskEffects.taskId, f.goal.taskId), eq(taskEffects.effectKind, "db_repair")),
            ),
        ).toHaveLength(1);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    async function retireGoalie(db: TestDb, goalieId: number): Promise<void> {
      await db
        .update(agents)
        .set({ intentionalStopAt: new Date(), stopReason: RETIRED_STOP_REASON })
        .where(eq(agents.id, goalieId));
    }

    it("keeps the Plan notice owed while the goalie drops input", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await setupChildPlanRound(db, { goalieState: "unknown" });
        await retireGoalie(db, f.goal.coordinator.id);
        await f.complete();

        const [owed] = await planReviewEffects(db, f.child.taskId, f.planId);
        await expect(
          reportGoalPlanReview(db, {
            effectId: owed?.id ?? "missing-effect",
            hold: { kind: "round", roundId: f.pass.roundId ?? "missing-round" },
            childTaskId: f.child.taskId,
            goalTaskId: f.goal.taskId,
            planId: f.planId,
          }),
        ).rejects.toThrow(/Plan notice not delivered: .* is retired/);
        const [effect] = await db
          .select({ state: taskEffects.state })
          .from(taskEffects)
          .where(
            sql`${taskEffects.payload}->>'repairKey' = ${goalPlanReviewRepairKey(f.child.taskId, f.planId)}`,
          );
        expect(effect?.state).not.toBe("succeeded");
        expect(await inputsFor(db, f.goal.coordinator.id)).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("keeps a finding decision unconsumed while the goalie drops input", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await setupChildPlanRound(db, { goalieState: "unknown" });
        await retireGoalie(db, f.goal.coordinator.id);
        const finding = await reportFinding(db, {
          validationId: f.pass.id,
          callerAgentId: f.validatorAgentId,
          commandId: "retired-goalie-question",
          severity: "MAJOR",
          title: "The Plan changes a public contract",
          needsDecision: true,
          proposal: "Approve the documented contract change",
        });
        await f.complete();
        await decideFinding(db, {
          findingId: finding.id,
          commandId: "escalate-contract",
          actor: { kind: "coordinator", agentId: f.child.coordinator.id },
          decision: "needs_decision",
          comment: "Should the Plan change the public contract?",
          options: ["Approve the documented contract change.", "Keep the current contract."],
        });

        expect(await flushGoalieOwnerNotificationIntents(db, { taskId: f.child.taskId })).toBe(0);
        const intents = await db
          .select({ consumedAt: ownerNotificationIntents.consumedAt })
          .from(ownerNotificationIntents)
          .where(eq(ownerNotificationIntents.findingId, finding.id));
        expect(intents).toEqual([{ consumedAt: null }]);
        expect(await inputsFor(db, f.goal.coordinator.id)).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("arms a spawn owner for a goalie with no live process", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await setupChildPlanRound(db, { goalieState: "unknown" });
        await f.complete();

        expect(
          (await inputsFor(db, f.goal.coordinator.id)).map((row) => row.notificationId),
        ).toEqual([`goal-plan-review:${f.planId}`]);
        const goalEffects = await db
          .select({ kind: taskEffects.effectKind, target: taskEffects.target })
          .from(taskEffects)
          .where(eq(taskEffects.taskId, f.goal.taskId));
        const [goalie] = await db.select().from(agents).where(eq(agents.id, f.goal.coordinator.id));
        expect(goalEffects).toContainEqual({
          kind: "agent_spawn_request",
          target: `${String(f.goal.coordinator.id)}:${String(goalie?.executionGeneration)}`,
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  describe("goal child Plan submitted with no round", () => {
    it("arms the goalie's notice with the submission and delivers it", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await setupChildWithoutRound(db);
        const submitted = await f.submit("Implement the core dependency", "core-plan");
        expect(submitted).toMatchObject({ approval_status: "pending" });
        expect(await resolveTaskState(db, f.child.taskId)).toMatchObject({
          planGate: "awaiting_user",
          activePlanValidationRoundId: null,
        });
        await flushBackgroundWork();

        expect(await planReviewEffects(db, f.child.taskId, submitted.planId)).toEqual([
          expect.objectContaining({
            target: f.goal.taskId,
            state: "succeeded",
            originKey: `goal_plan_submit:${submitted.planId}`,
          }),
        ]);
        expect(await inputsFor(db, f.goal.coordinator.id)).toEqual([
          expect.objectContaining({
            notificationId: `goal-plan-review:${submitted.planId}`,
            kind: "goal_child_notice",
            sourceChildTaskId: f.child.taskId,
          }),
        ]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("retries a notice whose delivery failed from the armed effect", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await setupChildWithoutRound(db);
        // No goalie: delivery throws, and the effect stays armed.
        await db
          .update(agents)
          .set({ wireName: "parked" })
          .where(eq(agents.id, f.goal.coordinator.id));
        const submitted = await f.submit("Implement the core dependency", "core-plan");
        await flushBackgroundWork();
        const [armed] = await planReviewEffects(db, f.child.taskId, submitted.planId);
        expect(armed?.state).toBe("pending");
        expect(armed?.attempts).toBeGreaterThan(0);

        await db
          .update(agents)
          .set({ wireName: "coordinator" })
          .where(eq(agents.id, f.goal.coordinator.id));
        await db
          .update(taskEffects)
          .set({ availableAt: new Date(Date.now() - 1_000) })
          .where(eq(taskEffects.id, armed?.id ?? ""));
        await runEffectSweep(db, {
          now: await effectRetryClock(db),
          effectIds: [armed?.id ?? ""],
          limit: 1,
        });
        expect(
          (await inputsFor(db, f.goal.coordinator.id)).map((row) => row.notificationId),
        ).toEqual([`goal-plan-review:${submitted.planId}`]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("sends nothing for a superseded no-round Plan", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await setupChildWithoutRound(db);
        const first = await f.submit("First Plan", "first-plan");
        await flushBackgroundWork();
        await db
          .delete(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, f.goal.coordinator.id));
        const second = await f.submit("Second Plan", "second-plan");
        await flushBackgroundWork();

        await expect(
          reportGoalPlanReview(db, {
            effectId: ulid(),
            hold: { kind: "submission", planId: first.planId },
            childTaskId: f.child.taskId,
            goalTaskId: f.goal.taskId,
            planId: first.planId,
          }),
        ).resolves.toMatchObject({ outcome: "stale" });
        expect(
          (await inputsFor(db, f.goal.coordinator.id)).map((row) => row.notificationId),
        ).toEqual([`goal-plan-review:${second.planId}`]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  describe("goal child Plan round that gives no verdict", () => {
    interface PassSpec {
      requester?: "goalie";
      purpose?: "reverify";
    }

    /** A current Plan whose submission notice is already read, ready for exact rounds. */
    async function setupHeldPlan(
      db: TestDb,
      options: { requirePlanApproval?: boolean; userManaged?: boolean } = {},
    ) {
      const f = await setupChildWithoutRound(db, options);
      const planId = ulid();
      await installExactCurrentPlanSnapshot(db, {
        planId,
        taskId: f.child.taskId,
        content: "Implement the core dependency",
      });
      let rounds = 0;
      const open = async (specs: PassSpec[]) => {
        rounds += 1;
        const passes = [];
        for (const [index, spec] of specs.entries()) {
          const owner = spec.requester === "goalie" ? f.goal : f.child;
          const [validator] = (
            await createValidatorTopology(db, owner, {
              freezeExecution: true,
              count: 1,
              roleNamePrefix: `Reviewer ${String(rounds)} ${String(index)}`,
              wireNamePrefix: `reviewer_${String(rounds)}_${String(index)}`,
            })
          ).validators;
          if (!validator) throw new Error("reviewer fixture missing");
          passes.push({
            roleSlug: validator.roleName.toLowerCase().replace(/[^a-z0-9]+/g, "_"),
            assignment: "Review the Plan",
            ...(spec.purpose === undefined ? {} : { purpose: spec.purpose }),
            requester:
              spec.requester === "goalie"
                ? {
                    kind: "goalie" as const,
                    validatorOwnerTaskId: f.goal.taskId,
                    requesterTaskId: f.goal.taskId,
                    requestedByAgentId: f.goal.coordinator.id,
                  }
                : { kind: "system" as const, validatorOwnerTaskId: f.child.taskId },
          });
        }
        const requester = passes[0]?.requester;
        if (!requester) throw new Error("round needs a pass");
        const round = await openRound(db, {
          target: { kind: "plan", taskId: f.child.taskId, planId },
          requester,
          passes,
        });
        return { roundId: round.roundId, passIds: round.validations.map((v) => v.validationId) };
      };
      const lose = async (validationId: string | undefined) => {
        const [pass] = await db
          .select()
          .from(validations)
          .where(eq(validations.id, validationId ?? "missing"));
        if (!pass?.validatorAgentId) throw new Error("running pass missing");
        await failRunningValidationsForAgent(
          db,
          pass.validatorAgentId,
          pass.validatorExecutionGeneration,
        );
        await flushBackgroundWork();
      };
      const notices = async () =>
        (await inputsFor(db, f.goal.coordinator.id)).filter(
          (row) => row.notificationId === `goal-plan-review:${planId}`,
        );
      const consume = () =>
        db
          .delete(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, f.goal.coordinator.id));
      return { ...f, planId, open, lose, notices, consume };
    }

    it.each([
      { name: "is cancelled", passes: [{}], requirePlanApproval: true, status: "cancelled" },
      {
        name: "is cancelled without required approval",
        passes: [{}],
        requirePlanApproval: false,
        status: "cancelled",
      },
      {
        name: "loses its original reviewer",
        passes: [{ purpose: "reverify" as const }, {}],
        requirePlanApproval: true,
        status: "settled",
      },
    ])("tells the goalie when the round $name", async (scenario) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await setupHeldPlan(db, { requirePlanApproval: scenario.requirePlanApproval });
        const round = await f.open(scenario.passes);
        await f.lose(round.passIds[0]);
        for (const validationId of round.passIds.slice(1))
          await settleRoundIfTerminal(db, {
            validationId,
            status: "completed",
            summary: "No findings",
          });
        await flushBackgroundWork();

        expect(
          (
            await db.select().from(validationRounds).where(eq(validationRounds.id, round.roundId))
          )[0]?.status,
        ).toBe(scenario.status);
        expect((await resolveTaskState(db, f.child.taskId))?.planGate).toBe("awaiting_user");
        expect(await planReviewEffects(db, f.child.taskId, f.planId)).toEqual([
          expect.objectContaining({
            target: f.goal.taskId,
            state: "succeeded",
            originKey: `goal_plan_review:${round.roundId}`,
            result: { goalPlanReviewDelivery: { refId: `goal-plan-review:${f.planId}` } },
          }),
        ]);
        expect(await f.notices()).toHaveLength(1);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it.each([
      {
        name: "a round the goalie requested",
        passes: [{ requester: "goalie" as const }],
        userManaged: false,
      },
      { name: "a user-managed child", passes: [{}], userManaged: true },
    ])("arms no Plan notice for $name", async (scenario) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await setupHeldPlan(db, { userManaged: scenario.userManaged });
        const round = await f.open(scenario.passes);
        await f.lose(round.passIds[0]);

        expect((await resolveTaskState(db, f.child.taskId))?.planGate).toBe("awaiting_user");
        expect(await planReviewEffects(db, f.child.taskId, f.planId)).toEqual([]);
        expect(await f.notices()).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("arms no Plan notice when a new submission cancels the round", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await setupHeldPlan(db);
        const round = await f.open([{}]);
        const next = await f.submit("Implement it differently", "replacement-plan");
        await flushBackgroundWork();

        expect(
          (
            await db.select().from(validationRounds).where(eq(validationRounds.id, round.roundId))
          )[0]?.status,
        ).toBe("cancelled");
        expect(await planReviewEffects(db, f.child.taskId, f.planId)).toEqual([]);
        expect(await f.notices()).toEqual([]);
        expect(
          (await inputsFor(db, f.goal.coordinator.id)).map((row) => row.notificationId),
        ).toEqual([`goal-plan-review:${next.planId}`]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it.each(["settled", "reviewers_unavailable"] as const)(
      "arms no Plan notice when a %s round spends the full budget on an open finding",
      async (ending) => {
        const { db, pglite } = await createTestDatabase();
        try {
          const f = await setupHeldPlan(db);
          await updateTaskPolicy(db, f.child.taskId, { validationEffort: "full" });
          const earlierPlanId = ulid();
          await db.insert(plans).values({
            id: earlierPlanId,
            taskId: f.child.taskId,
            content: "Earlier revision",
            approvalStatus: "rejected",
            revision: 90,
            cycle: 1,
            isCurrent: false,
          });
          const earlier = await seedValidationRound(db, f.child, {
            target: { targetKind: "plan", planId: earlierPlanId },
            status: "settled",
            passes: Array.from({ length: validationEffortBudget("full") }, () => ({
              kind: "plan" as const,
              status: "completed" as const,
              requestedRoleId: f.child.coordinatorRoleId,
              requestedRoleSlug: "reviewer",
              requesterKind: "system" as const,
              purpose: "fresh" as const,
              isReverification: false,
            })),
          });
          const source = earlier.passes[0];
          if (!source) throw new Error("earlier review missing");
          const findingId = ulid();
          await db.insert(validationFindings).values({
            id: findingId,
            projectId: f.child.projectId,
            validationId: source.id,
            position: 0,
            severity: "MAJOR",
            title: "The Plan drops retained rows",
            status: "open",
            decision: "fix",
            decisionStatus: "none",
            lineageRootFindingId: findingId,
            updatedAt: new Date(),
            commandId: "earlier-major",
          });

          const round = await f.open(ending === "settled" ? [{}] : [{ purpose: "reverify" }, {}]);
          if (ending === "reviewers_unavailable") await f.lose(round.passIds[0]);
          await settleRoundIfTerminal(db, {
            validationId: round.passIds.at(-1) ?? "missing",
            status: "completed",
            summary: "No findings",
          });
          await flushBackgroundWork();

          const armed = await db
            .select({ originKey: taskEffects.originKey })
            .from(taskEffects)
            .where(eq(taskEffects.taskId, f.child.taskId));
          expect(armed).toContainEqual({ originKey: `validation_budget_failure:${round.roundId}` });
          expect(await planReviewEffects(db, f.child.taskId, f.planId)).toEqual([]);
          expect(await f.notices()).toEqual([]);
        } finally {
          await destroyTestDatabase(pglite);
        }
      },
    );

    it("notifies again for each hold and keeps a queued notice single", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await setupHeldPlan(db);
        const first = await f.open([{}]);
        await f.lose(first.passIds[0]);
        expect(await f.notices()).toHaveLength(1);

        // Still queued when the next hold begins: it covers that one too.
        const second = await f.open([{}]);
        await f.lose(second.passIds[0]);
        expect(await f.notices()).toHaveLength(1);

        // Read, or dropped while the Plan was validating: the next hold tells the goalie again.
        const third = await f.open([{}]);
        await f.consume();
        await f.lose(third.passIds[0]);
        expect(await f.notices()).toHaveLength(1);
        expect(
          (await planReviewEffects(db, f.child.taskId, f.planId)).map((effect) => effect.state),
        ).toEqual(["succeeded", "succeeded", "succeeded"]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it.each(["round", "submission"] as const)(
      "sends nothing for a delayed %s repair once a later round has ended",
      async (kind) => {
        const { db, pglite } = await createTestDatabase();
        try {
          const f = await setupHeldPlan(db);
          const first = kind === "round" ? await f.open([{}]) : null;
          if (first) await f.lose(first.passIds[0]);
          await db
            .update(taskEffects)
            .set({ result: null })
            .where(eq(taskEffects.taskId, f.child.taskId));
          const [armed] = await planReviewEffects(db, f.child.taskId, f.planId);
          const effectId = armed?.id ?? (await insertSubmissionRepair(db, f));
          await f.consume();
          const later = await f.open([{ requester: "goalie" }]);
          await f.lose(later.passIds[0]);
          await f.consume();

          await expect(
            reportGoalPlanReview(db, {
              effectId,
              hold: first
                ? { kind: "round", roundId: first.roundId }
                : { kind: "submission", planId: f.planId },
              childTaskId: f.child.taskId,
              goalTaskId: f.goal.taskId,
              planId: f.planId,
            }),
          ).resolves.toEqual({
            outcome: "stale",
            reason: "a later round on this Plan revision has ended",
          });
          expect(await f.notices()).toEqual([]);
        } finally {
          await destroyTestDatabase(pglite);
        }
      },
    );

    async function insertSubmissionRepair(
      db: TestDb,
      f: { goal: ScaffoldResult; child: ScaffoldResult; planId: string },
    ): Promise<string> {
      const armed = await db.transaction((tx) =>
        armGoalChildPlanHold(tx, {
          childTaskId: f.child.taskId,
          planId: f.planId,
          cycle: 1,
          hold: { kind: "submission", planId: f.planId },
        }),
      );
      expect(armed).toEqual({ childTaskId: f.child.taskId, planId: f.planId });
      const [effect] = await planReviewEffects(db, f.child.taskId, f.planId);
      if (!effect) throw new Error("submission repair missing");
      return effect.id;
    }

    it("sends nothing when a repair runs again after its notice was read", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await setupHeldPlan(db);
        const round = await f.open([{}]);
        await f.lose(round.passIds[0]);
        const [effect] = await planReviewEffects(db, f.child.taskId, f.planId);
        if (!effect) throw new Error("Plan notice repair missing");
        await f.consume();

        await expect(
          reportGoalPlanReview(db, {
            effectId: effect.id,
            hold: { kind: "round", roundId: round.roundId },
            childTaskId: f.child.taskId,
            goalTaskId: f.goal.taskId,
            planId: f.planId,
          }),
        ).resolves.toEqual({ outcome: "delivered" });
        expect(await f.notices()).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it.each(["child", "goalie"] as const)(
      "keeps validating when the %s's pass is lost beside the other one, then tells the goalie once",
      async (lost) => {
        const { db, pglite } = await createTestDatabase();
        try {
          const f = await setupHeldPlan(db);
          const round = await f.open([{ requester: "goalie" }, {}]);
          const [goaliePass, childPass] = round.passIds;
          await f.lose(lost === "child" ? childPass : goaliePass);
          expect((await resolveTaskState(db, f.child.taskId))?.planGate).toBe("validating");
          expect(await inputsFor(db, f.goal.coordinator.id)).toEqual([]);

          await settleRoundIfTerminal(db, {
            validationId: (lost === "child" ? goaliePass : childPass) ?? "missing",
            status: "completed",
            summary: "The other review is complete",
          });
          await flushBackgroundWork();
          expect((await resolveTaskState(db, f.child.taskId))?.planGate).toBe("awaiting_goalie");
          const inputs = await inputsFor(db, f.goal.coordinator.id);
          expect(inputs.map((row) => row.notificationId)).toEqual([
            `validation-round:${round.roundId}:settlement`,
          ]);
          expect(inputs[0]?.payload).toContain("The other review is complete");
          expect(inputs[0]?.payload).toContain("the validator agent became unavailable");
        } finally {
          await destroyTestDatabase(pglite);
        }
      },
    );
  });
});
