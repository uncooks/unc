import { updateTaskPolicy } from "../helpers/fixtures";
/**
 * A goalie's finding decision and the child coordinator's own decision on the
 * same finding, both through the MCP mutation fence on independent sessions.
 * The goalie body takes the goal-child prefix and then the child rows; the
 * coordinator's fence holds the child task. Whichever commits first, the other
 * waits for it and then sees its committed verdict. In this pairing the owning
 * task lock inside `lockFindingContext` also serializes the two, so the spec
 * proves outcomes and the absence of a deadlock.
 *
 * The goalie's decision is also the goal-first contender for a mixed round's
 * settlement. A child round holding a goalie repair pass addresses its notice
 * to the goalie, so settling the child's own pass last locks the goal. That
 * settlement must lock the goal before the child, both on the root loss path
 * and under the registered `complete_validation` fence. The deadlock counter
 * proves it, because a retried 40P01 still fulfils both writers.
 */
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { formatValidationFindingRef } from "@/lib/unc-ref";
import { agents, taskStates, validations } from "@/server/db/schema";
import { mcpSubmitPlan } from "@/server/engine/plan";
import { allocateTaskOwnedProjectSerial } from "@/server/engine/serials";
import { settleRoundIfTerminal } from "@/server/engine/validation-rounds";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { flushBackgroundWork } from "@/server/engine/background";
import { decideFinding } from "@/server/engine/findings";
import { mcpFindingDecision } from "@/server/engine/goal-tools";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { JsonValue } from "@/lib/json-value";
import { withRuntimeMcpMutationFence } from "@/server/mcp/mutation-authority";
import { okJson, type RunMutationTool, type RunTool } from "@/server/mcp/register-tools";
import { registerValidatorTools } from "@/server/mcp/tools/validator";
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
  pgErrorInfo,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { seedSubmittedResultV2 } from "../helpers/result-fixtures";
import {
  seedPendingDecisionFinding,
  seedValidationFinding,
  seedValidationRound,
} from "../helpers/validation-v2-schema";

function expectNotDeadlock(result: { status: "fulfilled" } | PromiseRejectedResult): void {
  if (result.status === "fulfilled") return;
  const error = result.reason instanceof Error ? result.reason : new Error(String(result.reason));
  expect(pgErrorInfo(error).code).not.toBe("40P01");
}

describePostgres("goalie finding decision against the child coordinator", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;
  let taskNumber = 100;

  beforeAll(async () => {
    process.env.VITEST = "true";
    env = await createPostgresTestEnv({
      label: "goalie_finding_decision",
      schema: { kind: "app" },
    });
    seeder = await env.session("goalie finding decision seeder");
  }, 180_000);

  afterAll(async () => {
    await env.destroy();
  });

  /** `pending`: the child coordinator already escalated; otherwise the finding is open and undecided. */
  async function fixture(pending: boolean) {
    taskNumber += 2;
    const goal = await scaffoldTask(seeder.db, {
      withWorker: false,
      taskNumber,
      taskSlug: `goal-${String(taskNumber)}`,
      taskStatus: "running",
      coordinatorState: "working",
    });
    await seeder.db
      .update(taskStates)
      .set({ phase: "execute" })
      .where(eq(taskStates.taskId, goal.taskId));
    await updateTaskPolicy(seeder.db, goal.taskId, { kind: "goal" });
    const child = await scaffoldTask(seeder.db, {
      accountId: goal.accountId,
      userId: goal.userId,
      taskNumber: taskNumber + 1,
      taskSlug: `child-${String(taskNumber)}`,
      taskStatus: "running",
      coordinatorState: "idle",
      workerState: "idle",
    });
    await updateTaskPolicy(seeder.db, child.taskId, {
      projectId: goal.projectId,
      goalTaskId: goal.taskId,
      relatedTaskId: goal.taskId,
    });
    child.projectId = goal.projectId;
    if (!child.worker) throw new Error("child validator missing");
    await makeWorkerValidator(seeder.db, child.workerRoleId);
    const result = await seedSubmittedResultV2(seeder.db, child.taskId);
    const round = await seedValidationRound(seeder.db, child, {
      target: { targetKind: "result", resultId: result.resultId, attemptId: result.attemptId },
      status: "settled",
      settlementReason: "fixture settled",
      passes: [
        {
          kind: "result",
          status: "completed",
          requestedRoleId: child.workerRoleId,
          requestedRoleSlug: "worker",
          purpose: "fresh",
          isReverification: false,
          requesterKind: "system",
          validatorAgentId: child.worker.id,
          result: "Validation complete",
        },
      ],
    });
    const pass = round.passes[0];
    if (!pass) throw new Error("child validation pass missing");
    const seeded = pending
      ? await seedPendingDecisionFinding(seeder.db, child, {
          validationId: pass.id,
          validatorAgentId: child.worker.id,
          title: "Authorize the rule-1 selection changes",
          proposal: "Extend rule 1 to the new selection",
        })
      : await seedValidationFinding(seeder.db, child, {
          validationId: pass.id,
          title: "Authorize the rule-1 selection changes",
        });
    return {
      goal,
      child,
      findingId: seeded.findingId,
      ref: formatValidationFindingRef(goal.projectSlug, pass.number, 1),
      goalieSession: buildMcpSession(goal, "coordinator", {
        taskKind: "goal",
        isGoalie: true,
        scopeTaskId: goal.taskId,
      }),
      childSession: buildMcpSession(child, "coordinator"),
    };
  }

  type Fixture = Awaited<ReturnType<typeof fixture>>;

  function goalieAnswers(session: PostgresSession, f: Fixture, commandId: string, hold?: Hold) {
    return withRuntimeMcpMutationFence(
      session.db,
      f.goalieSession,
      "finding_decision",
      async (tx) => {
        const decided = await mcpFindingDecision(
          tx,
          f.goalieSession,
          { ref: f.ref, decision: "answer", option: 1 },
          { commandId },
        );
        if (hold) {
          hold.decided.release();
          await hold.mayCommit.wait;
        }
        return decided;
      },
    );
  }

  function coordinatorEscalates(session: PostgresSession, f: Fixture, hold?: Hold) {
    return withRuntimeMcpMutationFence(
      session.db,
      f.childSession,
      "finding_decision",
      async (tx) => {
        const decided = await decideFinding(tx, {
          findingId: f.findingId,
          commandId: `coordinator-escalates-${ulid()}`,
          actor: { kind: "coordinator", agentId: f.child.coordinator.id },
          decision: "needs_decision",
          comment: "Authorize the rule-1 selection changes?",
          options: ["Extend rule 1 to the new selection", "Keep the current scope."],
        });
        if (hold) {
          hold.decided.release();
          await hold.mayCommit.wait;
        }
        return decided;
      },
    );
  }

  interface Hold {
    decided: ReturnType<typeof barrier>;
    mayCommit: ReturnType<typeof barrier>;
  }

  async function committedState(f: Fixture, commandId: string) {
    const [root] = await env.readCommitted<{
      decision: string | null;
      decision_status: string | null;
      authorized_change: string | null;
    }>(
      "SELECT decision, decision_status, authorized_change FROM validation_findings WHERE id = $1",
      [f.findingId],
    );
    const intents = await env.readCommitted<{ id: string }>(
      "SELECT id FROM owner_notification_intents WHERE finding_id = $1",
      [f.findingId],
    );
    const inputs = await env.readCommitted<{ task_id: string; target_agent_id: number }>(
      `SELECT task_id, target_agent_id FROM pending_agent_inputs
        WHERE notification_id LIKE 'finding-decision:%' AND task_id IN ($1, $2)`,
      [f.child.taskId, f.goal.taskId],
    );
    const notices = await env.readCommitted<{ id: string }>(
      "SELECT id FROM pending_agent_inputs WHERE notification_id = $1",
      [`finding-decision:${commandId}`],
    );
    return { root, intents: intents.length, inputs, notices: notices.length };
  }

  it("lets the goalie answer after the coordinator's concurrent escalation commits", async () => {
    const f = await fixture(false);
    const coordinator = await env.session("child coordinator escalation");
    const goalie = await env.session("goalie answer behind escalation");
    const errors = vi.spyOn(console, "error");
    const hold: Hold = { decided: barrier(), mayCommit: barrier() };
    try {
      const escalation = coordinatorEscalates(coordinator, f, hold);
      await hold.decided.wait;
      const commandId = `goalie-answers-${ulid()}`;
      const approval = goalieAnswers(goalie, f, commandId);
      expect(await env.waitUntilBlocked(goalie)).toContain(coordinator.pid);
      hold.mayCommit.release();

      const [escalated, approved] = await Promise.allSettled([escalation, approval]);
      expectNotDeadlock(escalated);
      expectNotDeadlock(approved);
      expect(escalated.status).toBe("fulfilled");
      expect(approved.status).toBe("fulfilled");
      await flushBackgroundWork();
      const state = await committedState(f, commandId);
      expect(state.root).toEqual({
        decision: "answer",
        decision_status: "resolved",
        authorized_change: "Extend rule 1 to the new selection",
      });
      expect(state.intents).toBe(1);
      expect(state.notices).toBe(1);
      expect(state.inputs).toEqual([
        { task_id: f.child.taskId, target_agent_id: f.child.coordinator.id },
      ]);
      expect(errors.mock.calls.filter((call) => String(call[0]).includes("[background]"))).toEqual(
        [],
      );
    } finally {
      hold.mayCommit.release();
      errors.mockRestore();
    }
  });

  it("refuses the coordinator's escalation that waited behind the goalie's answer", async () => {
    const f = await fixture(true);
    const goalie = await env.session("goalie answer first");
    const coordinator = await env.session("child coordinator escalation behind answer");
    const errors = vi.spyOn(console, "error");
    const hold: Hold = { decided: barrier(), mayCommit: barrier() };
    try {
      const commandId = `goalie-answers-first-${ulid()}`;
      const approval = goalieAnswers(goalie, f, commandId, hold);
      await hold.decided.wait;
      const escalation = coordinatorEscalates(coordinator, f);
      expect(await env.waitUntilBlocked(coordinator)).toContain(goalie.pid);
      hold.mayCommit.release();

      const [approved, escalated] = await Promise.allSettled([approval, escalation]);
      expect(approved.status).toBe("fulfilled");
      expect(escalated.status).toBe("rejected");
      if (escalated.status !== "rejected") throw new Error("expected the escalation to lose");
      expectNotDeadlock(escalated);
      expect(String(escalated.reason)).toContain(
        "already has an owner decision (answer by goalie)",
      );
      await flushBackgroundWork();
      const state = await committedState(f, commandId);
      expect(state.root).toEqual({
        decision: "answer",
        decision_status: "resolved",
        authorized_change: "Extend rule 1 to the new selection",
      });
      expect(state.intents).toBe(0);
      expect(state.notices).toBe(1);
      expect(state.inputs).toEqual([
        { task_id: f.child.taskId, target_agent_id: f.child.coordinator.id },
      ]);
      expect(errors.mock.calls.filter((call) => String(call[0]).includes("[background]"))).toEqual(
        [],
      );
    } finally {
      hold.mayCommit.release();
      errors.mockRestore();
    }
  });
  /**
   * A goal child's Plan round mixing a completed goalie repair pass (reviewer in
   * the goal) with the child's own running automatic pass. Settling the local
   * pass last addresses the round notice to the goalie, so it locks the goal:
   * that lock must come before the child's. The goalie's pending decision on its
   * own pass's finding is the goal-first contender.
   */
  async function mixedRoundFixture() {
    taskNumber += 2;
    const goal = await scaffoldTask(seeder.db, {
      withWorker: false,
      taskNumber,
      taskSlug: `mixed-goal-${String(taskNumber)}`,
      taskStatus: "running",
      coordinatorState: "working",
    });
    await seeder.db
      .update(taskStates)
      .set({ phase: "execute" })
      .where(eq(taskStates.taskId, goal.taskId));
    await updateTaskPolicy(seeder.db, goal.taskId, { kind: "goal" });
    const topology = await createValidatorTopology(seeder.db, goal, {
      freezeExecution: true,
      count: 1,
    });
    const reviewer = topology.validators[0]?.agent;
    if (!reviewer) throw new Error("goal reviewer missing");
    const child = await scaffoldTask(seeder.db, {
      accountId: goal.accountId,
      userId: goal.userId,
      taskNumber: taskNumber + 1,
      taskSlug: `mixed-child-${String(taskNumber)}`,
      taskStatus: "planning",
      requirePlanApproval: true,
      coordinatorState: "idle",
      workerState: "idle",
    });
    await updateTaskPolicy(seeder.db, child.taskId, {
      projectId: goal.projectId,
      goalTaskId: goal.taskId,
      relatedTaskId: goal.taskId,
      validationEffort: "light",
    });
    child.projectId = goal.projectId;
    await seeder.db
      .update(agents)
      .set(await fixtureExecution(seeder.db, child.taskId))
      .where(eq(agents.taskId, child.taskId));
    await makeWorkerValidator(seeder.db, child.workerRoleId);
    await mcpSubmitPlan(
      seeder.db,
      buildMcpSession(child, "coordinator", {
        taskKind: "regular",
        requirePlanApproval: true,
        validationEffort: "light",
      }),
      "Implement the mixed-round child",
      { commandId: `mixed-plan-${String(taskNumber)}` },
    );
    await runEffectSweep(seeder.db, { kinds: ["automatic_validation_kick"] });
    const [local] = await seeder.db
      .select()
      .from(validations)
      .where(and(eq(validations.taskId, child.taskId), eq(validations.status, "running")));
    if (!local?.roundId || !local.planId || local.validatorAgentId === null)
      throw new Error("automatic Plan pass missing");
    const goaliePass = await seeder.db.transaction(async (tx) => {
      const serial = await allocateTaskOwnedProjectSerial(tx, child.taskId, "validation");
      const [row] = await tx
        .insert(validations)
        .values({
          id: ulid(),
          projectId: child.projectId,
          number: serial.number,
          taskId: child.taskId,
          planId: local.planId,
          roundId: local.roundId,
          kind: "plan",
          status: "completed",
          result: "Goal review complete",
          validatorAgentId: reviewer.id,
          validatorExecutionGeneration: reviewer.executionGeneration,
          requestedRoleId: reviewer.roleId,
          requestedRoleSlug: reviewer.roleName,
          isReverification: false,
          purpose: "fresh",
          commandId: `mixed-goalie-pass-${String(taskNumber)}`,
          requesterKind: "goalie",
          requestedByAgentId: goal.coordinator.id,
          requesterTaskId: goal.taskId,
          completedAt: new Date(),
        })
        .returning();
      if (!row) throw new Error("goalie pass insert failed");
      return row;
    });
    const finding = await seedPendingDecisionFinding(seeder.db, child, {
      validationId: goaliePass.id,
      validatorAgentId: reviewer.id,
      title: "Authorize the mixed-round scope",
      proposal: "Extend the scope to the mixed round",
    });
    return {
      goal,
      child,
      local,
      roundId: local.roundId,
      findingId: finding.findingId,
      ref: formatValidationFindingRef(goal.projectSlug, goaliePass.number, 1),
      goalieSession: buildMcpSession(goal, "coordinator", {
        taskKind: "goal",
        isGoalie: true,
        scopeTaskId: goal.taskId,
      }),
      childSession: buildMcpSession(child, "coordinator"),
    };
  }

  async function deadlockCount(sessions: readonly PostgresSession[]): Promise<number> {
    for (const session of sessions) {
      await session.query("SELECT pg_stat_force_next_flush()");
      await session.query("SELECT 1");
    }
    const [row] = await env.readCommitted<{ deadlocks: string }>(
      "SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()",
    );
    return Number(row?.deadlocks ?? 0);
  }

  type MixedRound = Awaited<ReturnType<typeof mixedRoundFixture>>;

  async function mixedRoundOutcome(f: MixedRound) {
    const [local] = await env.readCommitted<{ status: string }>(
      "SELECT status FROM validations WHERE id = $1",
      [f.local.id],
    );
    const [round] = await env.readCommitted<{ status: string }>(
      "SELECT status FROM validation_rounds WHERE id = $1",
      [f.roundId],
    );
    const notices = await env.readCommitted<{ target_agent_id: number }>(
      `SELECT target_agent_id FROM pending_agent_inputs
        WHERE notification_id = $1`,
      [`validation-round:${f.roundId}:settlement`],
    );
    const [finding] = await env.readCommitted<{ decision: string | null }>(
      "SELECT decision FROM validation_findings WHERE id = $1",
      [f.findingId],
    );
    return {
      local: local?.status,
      round: round?.status,
      notices: notices.map((notice) => notice.target_agent_id),
      decision: finding?.decision ?? null,
    };
  }

  for (const order of ["settlement first", "goalie first"] as const) {
    it(`settles a mixed round's local loss against the goalie's decision (${order})`, async () => {
      const f = await mixedRoundFixture();
      const settler = await env.session(`mixed loss settler ${order}`);
      const goalie = await env.session(`mixed goalie ${order}`);
      const gate = await env.session(`mixed gate ${order}`);
      const before = await deadlockCount([settler, goalie]);
      const commandId = `mixed-goalie-answers-${ulid()}`;
      const settle = () =>
        settleRoundIfTerminal(settler.db, {
          validationId: f.local.id,
          status: "errored",
          unavailableCode: "validator_session_lost",
          unavailableReason: "The child validator was lost.",
          expectedValidatorExecutionGeneration: f.local.validatorExecutionGeneration,
          commandId: `validation:${f.local.id}:lost`,
        });
      let settlement: ReturnType<typeof settle> | undefined;
      let decision: ReturnType<typeof goalieAnswers> | undefined;
      await gate.query("BEGIN");
      try {
        if (order === "settlement first") {
          // The settler holds its task locks and waits for the round row.
          await gate.query("SELECT id FROM validation_rounds WHERE id = $1 FOR UPDATE", [
            f.roundId,
          ]);
          settlement = settle();
          void settlement.catch(() => undefined);
          await env.waitUntilBlockedBy([settler], gate);
          decision = goalieAnswers(goalie, f, commandId);
          void decision.catch(() => undefined);
          await env.waitUntilBlockedBy([goalie], settler);
        } else {
          // The goalie holds the goal prefix and the child and waits for the finding.
          await gate.query("SELECT id FROM validation_findings WHERE id = $1 FOR UPDATE", [
            f.findingId,
          ]);
          decision = goalieAnswers(goalie, f, commandId);
          void decision.catch(() => undefined);
          await env.waitUntilBlockedBy([goalie], gate);
          settlement = settle();
          void settlement.catch(() => undefined);
          await env.waitUntilBlockedBy([settler], goalie);
        }
      } finally {
        await gate.query("ROLLBACK");
      }
      const [settled, decided] = await Promise.allSettled([settlement, decision]);
      expect(settled).toMatchObject({ status: "fulfilled" });
      expect(decided).toMatchObject({ status: "fulfilled" });
      await flushBackgroundWork();
      expect(await mixedRoundOutcome(f)).toEqual({
        local: "errored",
        round: "settled",
        notices: [f.goal.coordinator.id],
        decision: "answer",
      });
      expect(await deadlockCount([settler, goalie])).toBe(before);
    }, 120_000);
  }
  /** The registered `complete_validation` handler under the production fence; errors propagate. */
  function registeredCompletion(session: PostgresSession, f: MixedRound) {
    type Handler = (
      input: Record<string, JsonValue>,
      extra: { requestId: string },
    ) => Promise<{ content: { type: "text"; text: string }[]; isError?: true }>;
    const handlers = new Map<string, Handler>();
    const server = {
      registerTool(name: string, _config: object, handler: Handler) {
        handlers.set(name, handler);
        return {};
      },
      // eslint-disable-next-line @typescript-eslint/no-restricted-types -- the fake server narrows SDK callback internals at the registration boundary
    } as unknown as McpServer;
    const validator = {
      ...buildMcpSession(f.child, "worker"),
      isValidator: true,
      executionGeneration: f.local.validatorExecutionGeneration,
    };
    const passthrough: RunTool = async (_name, _input, fn) => okJson((await fn()) as JsonValue);
    const fenced: RunMutationTool = async (name, _input, fn, options) =>
      okJson(
        (await withRuntimeMcpMutationFence(session.db, validator, name, fn, options)) as JsonValue,
      );
    registerValidatorTools(server, session.db, validator, passthrough, fenced);
    const handler = handlers.get("complete_validation");
    if (!handler) throw new Error("complete_validation was not registered");
    return handler({ summary: "Local review complete" }, { requestId: ulid() });
  }

  for (const order of ["completion first", "goalie first"] as const) {
    it(`completes a mixed round's local pass through the registered tool against the goalie's decision (${order})`, async () => {
      const f = await mixedRoundFixture();
      expect(f.local.validatorAgentId).toBe(f.child.worker?.id);
      const validator = await env.session(`mixed completion ${order}`);
      const goalie = await env.session(`mixed completion goalie ${order}`);
      const gate = await env.session(`mixed completion gate ${order}`);
      const before = await deadlockCount([validator, goalie]);
      const commandId = `mixed-completion-goalie-answers-${ulid()}`;
      let completion: ReturnType<typeof registeredCompletion> | undefined;
      let decision: ReturnType<typeof goalieAnswers> | undefined;
      await gate.query("BEGIN");
      try {
        if (order === "completion first") {
          await gate.query("SELECT id FROM validation_rounds WHERE id = $1 FOR UPDATE", [
            f.roundId,
          ]);
          completion = registeredCompletion(validator, f);
          void completion.catch(() => undefined);
          await env.waitUntilBlockedBy([validator], gate);
          decision = goalieAnswers(goalie, f, commandId);
          void decision.catch(() => undefined);
          await env.waitUntilBlockedBy([goalie], validator);
        } else {
          await gate.query("SELECT id FROM validation_findings WHERE id = $1 FOR UPDATE", [
            f.findingId,
          ]);
          decision = goalieAnswers(goalie, f, commandId);
          void decision.catch(() => undefined);
          await env.waitUntilBlockedBy([goalie], gate);
          completion = registeredCompletion(validator, f);
          void completion.catch(() => undefined);
          await env.waitUntilBlockedBy([validator], goalie);
        }
      } finally {
        await gate.query("ROLLBACK");
      }
      const [completed, decided] = await Promise.allSettled([completion, decision]);
      expect(completed).toMatchObject({ status: "fulfilled" });
      expect(decided).toMatchObject({ status: "fulfilled" });
      await flushBackgroundWork();
      expect(await mixedRoundOutcome(f)).toEqual({
        local: "completed",
        round: "settled",
        notices: [f.goal.coordinator.id],
        decision: "answer",
      });
      expect(await deadlockCount([validator, goalie])).toBe(before);
    }, 120_000);
  }
});
