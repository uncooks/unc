import { fixtureExecution } from "../helpers/fixtures";
import { updateTaskPolicy } from "../helpers/fixtures";
import { commitResultSubmission } from "@/server/engine/results/submission";
import { decideFinding, updateFinding } from "@/server/engine/findings";
/* oxlint-disable typescript/no-non-null-assertion */
import { eq, inArray } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  agents,
  pendingAgentInputs,
  tasks,
  todos,
  validationFindings,
  validations,
} from "@/server/db/schema";
import { openRound, settleRoundIfTerminal } from "@/server/engine/validation-rounds";
import { maybeNotifyGoalieOfResultAttempt } from "@/server/engine/results/review";
import {
  mcpFindingDecision,
  mcpRequestChanges,
  mcpRequestValidation,
} from "@/server/engine/goal-tools";
import { completeValidationPass } from "@/server/engine/validation";
import { reportFinding } from "@/server/engine/findings";
import { formatValidationFindingRef } from "@/lib/unc-ref";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import {
  buildMcpSession,
  createValidatorTopology,
  scaffoldTask,
  type ScaffoldResult,
} from "../helpers/fixtures";
import { seedSubmittedGoalChildResult, seedSubmittedResultV2 } from "../helpers/result-fixtures";
import { decideOpenFindingsAsCoordinator } from "../helpers/validation-v2-schema";

// A goalie request adds a validator; no runtime is connected to resolve its config against.
vi.mock("@/server/engine/lifecycle", { spy: true });
import { assertForkConfigAvailable } from "@/server/engine/lifecycle";
beforeEach(() => {
  vi.mocked(assertForkConfigAvailable).mockResolvedValue(undefined);
});
import copy from "../fixtures/finding-decision-copy.json";

function roleSlug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "_");
}

async function setupGoalWithChild(db: TestDb): Promise<{
  goal: ScaffoldResult;
  child: ScaffoldResult;
}> {
  const goal = await scaffoldTask(db, {
    withWorker: false,
    taskNumber: 1,
    taskSlug: "goal",
  });
  await updateTaskPolicy(db, goal.taskId, { kind: "goal" });
  const child = await scaffoldTask(db, {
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
    .where(eq(agents.id, child.coordinator.id));
  return { goal, child };
}

describe("goal child unified validation loop", () => {
  it("reviews a child Result through one atomic multi-role round", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { goal, child } = await setupGoalWithChild(db);
      const topology = await createValidatorTopology(db, goal, {
        freezeExecution: true,
        count: 2,
        state: "unknown",
      });
      const result = await seedSubmittedGoalChildResult(db, child.taskId);
      const goalieSession = buildMcpSession(goal, "coordinator", {
        taskKind: "goal",
        isGoalie: true,
        scopeTaskId: goal.taskId,
      });

      expect(
        await maybeNotifyGoalieOfResultAttempt(db, {
          taskId: child.taskId,
          attemptId: result.attempt_id,
        }),
      ).toBe("deferred");
      const [reviewNotice] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.notificationId, `goal-result-review:${result.attempt_id}`));
      expect(reviewNotice?.targetAgentId).toBe(goal.coordinator.id);
      expect(reviewNotice?.payload).toContain(result.attempt_ref);
      expect(reviewNotice?.payload).toContain("Call `read` on its exact attempt");
      expect(reviewNotice?.payload).toContain(roleSlug(topology.validators[0]!.roleName));
      expect(reviewNotice?.payload).toContain(roleSlug(topology.validators[1]!.roleName));

      const passes = topology.validators.map((member, index) => ({
        role: roleSlug(member.roleName),
        assignment: `Inspect Result area ${String(index + 1)}`,
      }));
      const opened = await mcpRequestValidation(
        db,
        goalieSession,
        { ref: result.attempt_ref, validations: passes },
        { commandId: "goalie-result-round" },
      );
      await expect(
        mcpRequestValidation(
          db,
          goalieSession,
          { ref: result.attempt_ref, validations: passes },
          { commandId: "goalie-result-round-duplicate" },
        ),
      ).rejects.toThrow(/validation round .* already running/);

      const openedPasses = await db
        .select()
        .from(validations)
        .where(eq(validations.roundId, opened.round_id))
        .orderBy(validations.number);
      expect(openedPasses).toHaveLength(2);
      const assignments = await db
        .select({ content: todos.content })
        .from(todos)
        .where(
          inArray(
            todos.id,
            openedPasses.flatMap((pass) => (pass.assignmentTodoId ? [pass.assignmentTodoId] : [])),
          ),
        )
        .orderBy(todos.content);
      for (const pass of passes)
        expect(assignments.some((assignment) => assignment.content.includes(pass.assignment))).toBe(
          true,
        );

      for (const [index, pass] of openedPasses.entries()) {
        if (!pass.assignmentTodoId || !pass.validatorAgentId) {
          throw new Error("goalie Result pass assignment missing");
        }
        await reportFinding(db, {
          validationId: pass.id,
          callerAgentId: pass.validatorAgentId,
          commandId: `goalie-result-finding-${String(index)}`,
          severity: "MAJOR",
          title: index === 0 ? "Repair the Result contract" : "Approve the Result wording",
          detail: `Finding detail ${String(index + 1)}`,
          needsDecision: index === 1,
          ...(index === 1 ? { proposal: "Approve this wording change" } : {}),
        });
        const completed = await completeValidationPass(db, {
          validationId: pass.id,
          todoId: pass.assignmentTodoId,
          summary: `Validator summary ${String(index + 1)}`,
          senderAgentId: pass.validatorAgentId,
          senderWire: opened.validations[index]!.validator!,
          commandId: `goalie-result-complete-${String(index)}`,
        });
        expect(completed.settled).toBe(index === openedPasses.length - 1);
      }

      const settlements = await db
        .select()
        .from(pendingAgentInputs)
        .where(
          eq(pendingAgentInputs.notificationId, `validation-round:${opened.round_id}:settlement`),
        );
      expect(settlements).toHaveLength(1);
      expect(settlements[0]?.targetAgentId).toBe(goal.coordinator.id);
      expect(settlements[0]?.payload).toContain("Validator summary 1");
      expect(settlements[0]?.payload).toContain("Validator summary 2");
      expect(settlements[0]?.payload).toContain("Repair the Result contract");
      expect(settlements[0]?.payload).toContain("Approve the Result wording");
      expect(settlements[0]?.payload).toContain(
        "Approve the Result wording (validator suggests an owner decision)",
      );
      // A validator suggestion is the child coordinator's to triage, so the
      // goalie gets no owner guidance for it yet.
      expect(settlements[0]?.payload).not.toContain(copy.goalie);

      // Only the escalated one is the goalie's to answer. The first finding is
      // an ordinary repair obligation: it carries the `fix` the column
      // defaults to and re-verifies without anyone deciding anything.
      const pendingPass = openedPasses[1];
      if (!pendingPass) throw new Error("goalie Result pass fixture missing");
      const [suggested] = await db
        .select({ id: validationFindings.id })
        .from(validationFindings)
        .where(eq(validationFindings.validationId, pendingPass.id));
      if (!suggested) throw new Error("suggested finding missing");
      await decideFinding(db, {
        findingId: suggested.id,
        commandId: "child-escalates-wording",
        actor: { kind: "coordinator", agentId: child.coordinator.id },
        decision: "needs_decision",
        comment: "Approve the wording?",
        options: ["Approved wording", "Keep the old wording"],
      });
      await mcpFindingDecision(
        db,
        goalieSession,
        {
          ref: formatValidationFindingRef(goal.projectSlug, pendingPass.number, 1),
          decision: "answer",
          option: 1,
        },
        { commandId: "goalie-result-decision-1" },
      );
      const decisions = await db
        .select({ decision: validationFindings.decision })
        .from(validationFindings)
        .where(eq(validationFindings.attemptId, result.attempt_id));
      expect(decisions.map((row) => row.decision).sort()).toEqual(["answer", "fix"]);

      await expect(
        mcpRequestChanges(
          db,
          goalieSession,
          { ref: result.attempt_ref, assignment: "Repair the approved findings and resubmit" },
          { commandId: "goalie-result-request-changes" },
        ),
      ).resolves.toMatchObject({ ok: true, taskDbId: child.taskId });
      const repairInputs = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, child.coordinator.id));
      expect(repairInputs.some((input) => input.payload.includes("Approved wording"))).toBe(true);
      await db.update(tasks).set({ validationEffort: "off" }).where(eq(tasks.id, child.taskId));
      const [coordinator] = await db
        .select()
        .from(agents)
        .where(eq(agents.id, child.coordinator.id));
      if (!coordinator?.branchName) throw new Error("missing coordinator branch");
      await decideOpenFindingsAsCoordinator(db, {
        taskId: child.taskId,
        kind: "result",
        coordinatorAgentId: child.coordinator.id,
      });
      const repaired = await commitResultSubmission(db, {
        taskId: child.taskId,
        projectId: child.projectId,
        coordinatorAgentId: child.coordinator.id,
        executionGeneration: 0,
        expectedCycle: 1,
        request: { commandId: "repair-both", summary: "Both findings fixed", include: [] },
        repository: {
          kind: "goal_child_snapshot",
          branch: coordinator.branchName,
          headSha: "b".repeat(40),
          provider: "github",
          prNumber: null,
          prUrl: null,
          mergeCommitSha: null,
          providerReceipt: { source: "test" },
        },
      });
      const checks = await db
        .select()
        .from(validations)
        .where(eq(validations.attemptId, repaired.attemptId));
      expect(checks).toHaveLength(2);
      expect(checks.map((pass) => pass.validatorAgentId).sort()).toEqual(
        openedPasses.map((pass) => pass.validatorAgentId).sort(),
      );
      expect(new Set(checks.map((pass) => pass.roundId)).size).toBe(1);
      for (const [index, check] of checks.entries()) {
        const [finding] = await db
          .select()
          .from(validationFindings)
          .where(eq(validationFindings.reverifyValidationId, check.id));
        if (!finding || !check.validatorAgentId || !check.assignmentTodoId)
          throw new Error("missing repair assignment");
        await updateFinding(db, {
          findingId: finding.id,
          callerAgentId: check.validatorAgentId,
          commandId: `repair-outcome-${index}`,
          outcome: "resolved",
          detail: "Fixed",
        });
        const completed = await completeValidationPass(db, {
          validationId: check.id,
          todoId: check.assignmentTodoId,
          senderAgentId: check.validatorAgentId,
          senderWire: "reviewer",
          commandId: `repair-complete-${index}`,
          summary: "Repair verified",
        });
        expect(completed.settled).toBe(index === checks.length - 1);
      }
      expect(
        (await db.select({ decision: validationFindings.decision }).from(validationFindings))
          .map((row) => row.decision)
          .sort(),
        // The coordinator's `fixed` lands on the ordinary finding and leaves
        // the goalie's authorization exactly where it was.
      ).toEqual(["answer", "fixed"]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("delivers a mixed goalie and system round once to the goalie alone", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { goal, child } = await setupGoalWithChild(db);
      const topology = await createValidatorTopology(db, goal, { freezeExecution: true, count: 2 });
      const result = await seedSubmittedResultV2(db, child.taskId);
      const goalieRequester = {
        kind: "goalie" as const,
        validatorOwnerTaskId: goal.taskId,
        requestedByAgentId: goal.coordinator.id,
        requesterTaskId: goal.taskId,
      };
      const opened = await openRound(db, {
        target: { kind: "result", taskId: child.taskId, ...result },
        requester: goalieRequester,
        passes: [
          {
            roleSlug: roleSlug(topology.validators[0]!.roleName),
            assignment: "Goalie pass",
          },
          {
            roleSlug: roleSlug(topology.validators[1]!.roleName),
            assignment: "System reverification",
            purpose: "reverify",
            requester: { kind: "system", validatorOwnerTaskId: goal.taskId },
          },
        ],
      });

      await settleRoundIfTerminal(db, {
        validationId: opened.validations[0]!.validationId,
        status: "completed",
        summary: "Goalie pass complete",
      });
      await settleRoundIfTerminal(db, {
        validationId: opened.validations[1]!.validationId,
        status: "completed",
        summary: "System pass complete",
      });
      const deliveries = await db
        .select()
        .from(pendingAgentInputs)
        .where(
          eq(pendingAgentInputs.notificationId, `validation-round:${opened.roundId}:settlement`),
        );
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0]?.targetAgentId).toBe(goal.coordinator.id);
      expect(deliveries[0]?.targetAgentId).not.toBe(child.coordinator.id);
      expect(deliveries[0]?.payload).toContain("Goalie pass complete");
      expect(deliveries[0]?.payload).toContain("System pass complete");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
