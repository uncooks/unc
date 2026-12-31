import { updateTaskPolicy } from "../helpers/fixtures";
import { eq, and, sql } from "drizzle-orm";
import { describe, expect, it, afterEach, beforeEach } from "vitest";
import {
  agents,
  plans,
  roles,
  taskStates,
  tasks,
  validations,
  type ValidationEffort,
  ownerNotificationIntents,
  pendingAgentInputs,
  resultValidationLinks,
  validationFindings,
  validationRounds,
  events,
} from "@/server/db/schema";
import { ensureTaskPlanCycleClaimTx } from "@/server/engine/plan-serial";
import { resolveValidationState } from "@/server/engine/task-views";
import { planPassesForTarget, failRunningValidationsForAgent } from "@/server/engine/validation";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import {
  createValidatorTopology,
  makeWorkerValidator,
  scaffoldTask,
  type ScaffoldResult,
} from "../helpers/fixtures";
import { seedSubmittedResultV2 } from "../helpers/result-fixtures";
import {
  seedValidationFinding,
  seedValidationRound,
  type SeedValidationPassInput,
} from "../helpers/validation-v2-schema";
import { ulid } from "ulid";
import { decideFinding, reportFinding } from "@/server/engine/findings";
import { flushGoalieOwnerNotificationIntents } from "@/server/engine/goal-bridge";
import { runValidationLifecycleMutation } from "@/server/engine/validation-lifecycle";

describe("validation-outlook", () => {
  // The sidebar's "N to go" is derived here, by the rules `planPassesForTarget`
  // schedules with: a re-verification is owed while an open `fix`-rooted finding
  // exists and the re-verification chain is under the effort's bound; fresh
  // passes come from the budget.

  async function outlook(db: TestDb, taskId: string) {
    const [row] = await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
    if (!row) throw new Error("task not found");
    return (await resolveValidationState(db, row)).validationOutlook;
  }

  async function setEffort(db: TestDb, taskId: string, effort: ValidationEffort) {
    await db.update(tasks).set({ validationEffort: effort }).where(eq(tasks.id, taskId));
  }

  /**
   * A submitted Result with completed passes on it. With a validator, the passes
   * ran under a validator topology (which is what makes `hasValidator` true);
   * without one, they are historical rows under the plain worker role.
   */
  async function reviewedResult(
    db: TestDb,
    scaffold: ScaffoldResult,
    passes: Pick<SeedValidationPassInput, "purpose" | "isReverification">[],
    options: { validator: boolean } = { validator: true },
  ) {
    let reviewer: { agentId: number | null; roleId: string; roleSlug: string };
    if (options.validator) {
      const topology = await createValidatorTopology(db, scaffold, { count: 1 });
      const validator = topology.validators[0];
      if (!validator) throw new Error("validator fixture missing");
      reviewer = {
        agentId: validator.agent.id,
        roleId: validator.roleId,
        roleSlug: validator.roleName,
      };
    } else {
      const [worker] = await db
        .select({ name: roles.name })
        .from(roles)
        .where(eq(roles.id, scaffold.workerRoleId))
        .limit(1);
      if (!worker) throw new Error("worker role missing");
      reviewer = {
        agentId: scaffold.worker?.id ?? null,
        roleId: scaffold.workerRoleId,
        roleSlug: worker.name,
      };
    }
    const result = await seedSubmittedResultV2(db, scaffold.taskId);
    // Each pass is a review of its own, so each settles its own round.
    const rounds = [];
    for (const pass of passes)
      rounds.push(
        await seedValidationRound(db, scaffold, {
          target: { targetKind: "result", resultId: result.resultId, attemptId: result.attemptId },
          status: "settled",
          passes: [
            {
              kind: "result",
              status: "completed",
              validatorAgentId: reviewer.agentId,
              requestedRoleId: reviewer.roleId,
              requestedRoleSlug: reviewer.roleSlug,
              requesterKind: "system",
              ...pass,
            },
          ],
        }),
      );
    const last = rounds.at(-1);
    if (!last) throw new Error("reviewed result needs a pass");
    return { result, round: { ...last, passes: rounds.flatMap((round) => round.passes) } };
  }

  describe("validationOutlook", () => {
    it("owes a re-verification for an open fix finding, then the budget's fresh remainder", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db, { taskStatus: "running" });
        await setEffort(db, scaffold.taskId, "medium");
        const { result, round } = await reviewedResult(db, scaffold, [
          { purpose: "fresh", isReverification: false },
        ]);
        const pass = round.passes[0];
        if (!pass) throw new Error("pass fixture missing");
        await seedValidationFinding(db, scaffold, {
          validationId: pass.id,
          attemptId: result.attemptId,
          decision: "fix",
        });

        expect((await outlook(db, scaffold.taskId)).result).toEqual({
          target: { kind: "result", attemptId: result.attemptId },
          reverifyDue: 1,
          next: "reverify",
          freshRemaining: 1,
          toGo: 2,
          effort: "medium",
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("stops re-verifying at the effort's bound and spends a fresh pass instead", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db, { taskStatus: "running" });
        await setEffort(db, scaffold.taskId, "medium");
        // One fresh pass, then two re-verifications: the chain is at medium's bound of 2.
        const { result, round } = await reviewedResult(db, scaffold, [
          { purpose: "fresh", isReverification: false },
          { purpose: "reverify", isReverification: true },
          { purpose: "reverify", isReverification: true },
        ]);
        const pass = round.passes[0];
        if (!pass) throw new Error("pass fixture missing");
        await seedValidationFinding(db, scaffold, {
          validationId: pass.id,
          attemptId: result.attemptId,
          decision: "fix",
        });

        expect((await outlook(db, scaffold.taskId)).result).toMatchObject({
          reverifyDue: 1,
          next: "fresh",
          freshRemaining: 1,
          toGo: 1,
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("still owes an owner-answered finding its re-verification at the chain bound", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db, { taskStatus: "running" });
        await setEffort(db, scaffold.taskId, "light");
        // One fresh pass, then one re-verification: light's chain bound of 1 is spent.
        const { result, round } = await reviewedResult(db, scaffold, [
          { purpose: "fresh", isReverification: false },
          { purpose: "reverify", isReverification: true },
        ]);
        const pass = round.passes[1];
        if (!pass) throw new Error("pass fixture missing");
        const answered = await seedValidationFinding(db, scaffold, {
          validationId: pass.id,
          attemptId: result.attemptId,
          severity: "MINOR",
          decision: "answer",
          decisionStatus: "resolved",
          authorizedChange: "Rename the flag",
        });

        const planned = await planPassesForTarget(db, {
          kind: "result",
          taskId: scaffold.taskId,
          resultId: result.resultId,
          attemptId: result.attemptId,
        });
        expect(planned.flatMap((item) => item.lineageRootFindingIds)).toEqual([answered.findingId]);
        expect((await outlook(db, scaffold.taskId)).result).toMatchObject({
          reverifyDue: 1,
          next: "reverify",
          freshRemaining: 0,
          toGo: 1,
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("with effort off, an open fix finding still gets its re-verification and nothing else", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db, { taskStatus: "running" });
        await setEffort(db, scaffold.taskId, "off");
        const { result, round } = await reviewedResult(db, scaffold, [
          { purpose: "fresh", isReverification: false },
        ]);
        const pass = round.passes[0];
        if (!pass) throw new Error("pass fixture missing");
        await seedValidationFinding(db, scaffold, {
          validationId: pass.id,
          attemptId: result.attemptId,
          decision: "fix",
        });

        expect((await outlook(db, scaffold.taskId)).result).toMatchObject({
          reverifyDue: 1,
          next: "reverify",
          freshRemaining: 0,
          toGo: 1,
          effort: "off",
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("uses the same strict watermark population for execution and outlook", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db, { taskStatus: "running" });
        await setEffort(db, scaffold.taskId, "off");
        const { result, round } = await reviewedResult(db, scaffold, [
          { purpose: "fresh", isReverification: false },
          { purpose: "fresh", isReverification: false },
          { purpose: "fresh", isReverification: false },
        ]);
        const [automaticBefore, manualAtBoundary, manualAfter] = round.passes;
        if (!automaticBefore || !manualAtBoundary || !manualAfter) {
          throw new Error("watermark finding passes missing");
        }
        await db
          .update(validations)
          .set({ automatic: true, requesterKind: "system" })
          .where(eq(validations.id, automaticBefore.id));
        await db
          .update(validations)
          .set({ automatic: false, requesterKind: "user" })
          .where(eq(validations.id, manualAtBoundary.id));
        await db
          .update(validations)
          .set({ automatic: false, requesterKind: "user" })
          .where(eq(validations.id, manualAfter.id));
        await db
          .update(tasks)
          .set({ automaticReverificationCutoffValidationNumber: manualAtBoundary.number })
          .where(eq(tasks.id, scaffold.taskId));

        const preAutomatic = await seedValidationFinding(db, scaffold, {
          validationId: automaticBefore.id,
          attemptId: result.attemptId,
          decision: "fix",
          title: "Automatic finding before off",
        });
        const boundaryManual = await seedValidationFinding(db, scaffold, {
          validationId: manualAtBoundary.id,
          attemptId: result.attemptId,
          decision: "fix",
          title: "Manual finding at the cutoff",
        });
        const postManual = await seedValidationFinding(db, scaffold, {
          validationId: manualAfter.id,
          attemptId: result.attemptId,
          decision: "fix",
          title: "Manual finding allocated after off",
        });

        const planned = await planPassesForTarget(db, {
          kind: "result",
          taskId: scaffold.taskId,
          resultId: result.resultId,
          attemptId: result.attemptId,
        });
        const roots = planned.flatMap((pass) => pass.lineageRootFindingIds);
        expect(roots).toEqual([postManual.findingId]);
        expect(roots).not.toContain(preAutomatic.findingId);
        expect(roots).not.toContain(boundaryManual.findingId);
        expect((await outlook(db, scaffold.taskId)).result).toMatchObject({
          reverifyDue: 1,
          next: "reverify",
          freshRemaining: 0,
          toGo: 1,
          effort: "off",
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("has nothing to go once the budget is spent and the target is clean", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db, { taskStatus: "running" });
        await setEffort(db, scaffold.taskId, "light");
        await reviewedResult(db, scaffold, [{ purpose: "fresh", isReverification: false }]);

        expect((await outlook(db, scaffold.taskId)).result).toMatchObject({
          reverifyDue: 0,
          next: null,
          freshRemaining: 0,
          toGo: 0,
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("re-verifies a MINOR finding the owner answered after the budget is spent", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db, { taskStatus: "running" });
        await setEffort(db, scaffold.taskId, "light");
        const { result, round } = await reviewedResult(db, scaffold, [
          { purpose: "fresh", isReverification: false },
        ]);
        const pass = round.passes[0];
        if (!pass) throw new Error("pass fixture missing");
        const answered = await seedValidationFinding(db, scaffold, {
          validationId: pass.id,
          attemptId: result.attemptId,
          severity: "MINOR",
          title: "Owner-answered advice",
          decision: "answer",
          decisionStatus: "resolved",
          authorizedChange: "Rename the flag",
        });
        const advice = await seedValidationFinding(db, scaffold, {
          validationId: pass.id,
          attemptId: result.attemptId,
          severity: "MINOR",
          title: "Ordinary advice",
          decision: "fix",
        });

        const planned = await planPassesForTarget(db, {
          kind: "result",
          taskId: scaffold.taskId,
          resultId: result.resultId,
          attemptId: result.attemptId,
        });
        const roots = planned.flatMap((item) => item.lineageRootFindingIds);
        expect(roots).toEqual([answered.findingId]);
        expect(roots).not.toContain(advice.findingId);
        expect((await outlook(db, scaffold.taskId)).result).toMatchObject({
          reverifyDue: 1,
          next: "reverify",
          freshRemaining: 0,
          toGo: 1,
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("is null for both kinds without a validator", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db, { taskStatus: "running" });
        await setEffort(db, scaffold.taskId, "medium");
        await reviewedResult(db, scaffold, [{ purpose: "fresh", isReverification: false }], {
          validator: false,
        });

        expect(await outlook(db, scaffold.taskId)).toEqual({ plan: null, result: null });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("targets the current plan only while the task is in its plan phase", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db, { taskStatus: "planning" });
        await makeWorkerValidator(db, scaffold.workerRoleId);
        await setEffort(db, scaffold.taskId, "medium");
        const [state] = await db
          .select({ cycle: taskStates.cycle, phase: taskStates.phase })
          .from(taskStates)
          .where(eq(taskStates.taskId, scaffold.taskId))
          .limit(1);
        if (!state) throw new Error("task state missing");
        expect(state.phase).toBe("plan");
        await ensureTaskPlanCycleClaimTx(db, scaffold.taskId, state.cycle);
        await db.insert(plans).values({
          id: "plan-1",
          taskId: scaffold.taskId,
          content: "Plan",
          approvalStatus: "pending",
          revision: 1,
          cycle: state.cycle,
          isCurrent: true,
        });

        expect((await outlook(db, scaffold.taskId)).plan).toEqual({
          target: { kind: "plan", planId: "plan-1" },
          reverifyDue: 0,
          next: "fresh",
          freshRemaining: 2,
          toGo: 2,
          effort: "medium",
        });

        // An approved plan moves the task on; there is nothing more to run on it.
        await db
          .update(taskStates)
          .set({ phase: "execute" })
          .where(eq(taskStates.taskId, scaffold.taskId));
        expect((await outlook(db, scaffold.taskId)).plan).toBeNull();
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});

describe("validation-loss-notice", () => {
  describe("validator loss cancellation notices", () => {
    it.each(["system", "goalie"] as const)(
      "retains findings and decision suggestions after %s reviewer loss",
      async (requesterKind) => {
        const { db, pglite } = await createTestDatabase();
        try {
          const goal = await scaffoldTask(db, {
            withWorker: false,
            taskNumber: 1,
            coordinatorState: "working",
          });
          await updateTaskPolicy(db, goal.taskId, { kind: "goal" });
          const child = await scaffoldTask(db, {
            accountId: goal.accountId,
            userId: goal.userId,
            withWorker: false,
            taskNumber: 2,
            coordinatorState: "working",
          });
          await updateTaskPolicy(db, child.taskId, {
            projectId: goal.projectId,
            goalTaskId: goal.taskId,
            relatedTaskId: goal.taskId,
          });
          child.projectId = goal.projectId;
          const topology = await createValidatorTopology(db, child, {
            count: 1,
            executionGenerations: [3],
          });
          const validator = topology.validators[0];
          if (!validator) throw new Error("validator missing");
          const result = await seedSubmittedResultV2(db, child.taskId);
          const round = await seedValidationRound(db, child, {
            target: {
              targetKind: "result",
              resultId: result.resultId,
              attemptId: result.attemptId,
            },
            passes: [
              {
                kind: "result",
                status: "running",
                requestedRoleId: validator.roleId,
                requestedRoleSlug: validator.roleName,
                validatorAgentId: validator.agent.id,
                validatorExecutionGeneration: 3,
                requesterKind,
                requestedByAgentId:
                  requesterKind === "goalie" ? goal.coordinator.id : child.coordinator.id,
                requesterTaskId: requesterKind === "goalie" ? goal.taskId : child.taskId,
                purpose: "fresh",
                isReverification: false,
              },
            ],
          });
          const pass = round.passes[0];
          if (!pass) throw new Error("pass missing");
          await db.insert(resultValidationLinks).values({
            id: ulid(),
            projectId: child.projectId,
            taskId: child.taskId,
            resultId: result.resultId,
            attemptId: result.attemptId,
            validationId: pass.id,
            validationTaskId: child.taskId,
          });
          const major = await reportFinding(db, {
            validationId: pass.id,
            callerAgentId: validator.agent.id,
            commandId: "major",
            severity: "MAJOR",
            title: "Data loss in the proposed repair",
            detail: "The repair drops retained rows.",
          });
          const pending = await reportFinding(db, {
            validationId: pass.id,
            callerAgentId: validator.agent.id,
            commandId: "owner",
            severity: "MAJOR",
            title: "Public contract decision",
            needsDecision: true,
            proposal: "Approve the explicit contract change",
          });
          await db
            .update(validations)
            .set({
              unavailableCode: "validator_session_lost",
              unavailableReason: "Reviewer session disappeared",
            })
            .where(eq(validations.id, pass.id));
          await failRunningValidationsForAgent(db, validator.agent.id, 3);
          expect(
            (
              await db.select().from(validationRounds).where(eq(validationRounds.id, round.roundId))
            )[0],
          ).toMatchObject({ status: "cancelled" });
          expect(
            (
              await db.select().from(validationFindings).where(eq(validationFindings.id, major.id))
            )[0],
          ).toMatchObject({ status: "open" });
          expect(
            (
              await db
                .select()
                .from(validationFindings)
                .where(eq(validationFindings.id, pending.id))
            )[0],
          ).toMatchObject({ status: "open", decisionStatus: "suggested" });
          const targetId = requesterKind === "goalie" ? goal.coordinator.id : child.coordinator.id;
          const [notice] = await db
            .select()
            .from(pendingAgentInputs)
            .where(
              and(
                eq(pendingAgentInputs.targetAgentId, targetId),
                eq(
                  pendingAgentInputs.notificationId,
                  `validation-round:${round.roundId}:settlement`,
                ),
              ),
            );
          expect(notice?.payload).toContain(round.roundId);
          expect(notice?.payload).toContain("cancelled for");
          expect(notice?.payload).toContain("Data loss in the proposed repair");
          expect(notice?.payload).toContain("Public contract decision");
          expect(notice?.payload).toContain("validator_session_lost");
          expect(notice?.payload).toContain("Reviewer session disappeared");
          expect(notice?.payload).toContain(`/validation/${pass.number}/1`);
          expect(
            (await db.select().from(taskStates).where(eq(taskStates.taskId, child.taskId)))[0],
          ).toMatchObject({ phase: "assess" });
          if (requesterKind === "system") {
            // A validator suggestion reaches nobody but the child coordinator.
            expect(
              await db
                .select()
                .from(ownerNotificationIntents)
                .where(eq(ownerNotificationIntents.findingId, pending.id)),
            ).toEqual([]);
            // With the reviewer gone, the coordinator escalates it to the goalie.
            await decideFinding(db, {
              findingId: pending.id,
              commandId: "escalate-contract",
              actor: { kind: "coordinator", agentId: child.coordinator.id },
              decision: "needs_decision",
              comment: "Approve the explicit contract change?",
              options: ["Approve the contract change.", "Keep the current contract."],
            });
            const intents = await db
              .select()
              .from(ownerNotificationIntents)
              .where(eq(ownerNotificationIntents.findingId, pending.id));
            expect(intents).toHaveLength(1);
            expect(intents[0]).toMatchObject({ consumedAt: null });
            expect(await flushGoalieOwnerNotificationIntents(db, { taskId: child.taskId })).toBe(1);
            const [decisionNotice] = await db
              .select()
              .from(pendingAgentInputs)
              .where(
                eq(
                  pendingAgentInputs.notificationId,
                  `finding-decision:${intents[0]?.decisionId ?? ""}`,
                ),
              );
            expect(decisionNotice).toMatchObject({ targetAgentId: goal.coordinator.id });
            expect(decisionNotice?.payload).toContain("Public contract decision");
          }
        } finally {
          await destroyTestDatabase(pglite);
        }
      },
    );

    it.each([
      {
        name: "the coordinator stopped it",
        validator: { shutdownRequestedAt: new Date("2026-01-01T00:00:00Z") },
        code: "validator_stopped",
        reason: "Validation could not complete because the coordinator stopped the validator.",
      },
      {
        name: "its session was lost",
        validator: { shutdownRequestedAt: null },
        code: "validator_session_lost",
        reason: "Validation could not complete because the validator agent became unavailable.",
      },
    ])("records why a re-verification pass ended when $name", async (scenario) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "working" });
        const topology = await createValidatorTopology(db, s, {
          count: 1,
          executionGenerations: [3],
        });
        const validator = topology.validators[0];
        if (!validator) throw new Error("validator missing");
        const result = await seedSubmittedResultV2(db, s.taskId);
        const round = await seedValidationRound(db, s, {
          target: {
            targetKind: "result",
            resultId: result.resultId,
            attemptId: result.attemptId,
          },
          passes: [
            {
              kind: "result",
              requestedRoleId: validator.roleId,
              requestedRoleSlug: validator.roleName,
              validatorAgentId: validator.agent.id,
              validatorExecutionGeneration: 3,
              requesterKind: "system",
              purpose: "reverify",
              isReverification: true,
            },
          ],
        });
        await db.update(agents).set(scenario.validator).where(eq(agents.id, validator.agent.id));

        await failRunningValidationsForAgent(db, validator.agent.id, 3);

        expect(
          (await db.select().from(validations).where(eq(validations.roundId, round.roundId)))[0],
        ).toMatchObject({
          status: "unavailable",
          unavailableCode: scenario.code,
          unavailableReason: scenario.reason,
        });
        const [notice] = await db
          .select()
          .from(pendingAgentInputs)
          .where(
            eq(pendingAgentInputs.notificationId, `validation-round:${round.roundId}:settlement`),
          );
        expect(notice?.targetAgentId).toBe(s.coordinator.id);
        expect(notice?.payload).toContain(scenario.code);
        expect(notice?.payload).toContain(scenario.reason);
        expect(notice?.payload).not.toContain("could not be restarted");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});

describe("validation-lifecycle-helper", () => {
  describe("validation lifecycle transaction helper", () => {
    let db: TestDb;
    let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"] | undefined;

    beforeEach(async () => {
      ({ db, pglite } = await createTestDatabase());
    });

    afterEach(async () => {
      await destroyTestDatabase(pglite);
    });

    it("commits the exact validation owner, lifecycle fact, projection, and card cursor once", async () => {
      const fixture = await scaffoldTask(db, {
        taskStatus: "planning",
        requirePlanApproval: true,
        taskSlug: "validation-lifecycle-helper",
      });
      const planId = "plan-helper-1";
      const roundId = "validation-helper-1";
      await ensureTaskPlanCycleClaimTx(db, fixture.taskId, 1);
      await db.insert(plans).values({
        id: planId,
        taskId: fixture.taskId,
        content: "Inspect the exact lifecycle owner.",
        approvalStatus: "pending",
        revision: 1,
        cycle: 1,
        isCurrent: true,
      });
      await db
        .update(taskStates)
        .set({ planGate: "awaiting_user" })
        .where(eq(taskStates.taskId, fixture.taskId));
      const before = (
        await db
          .select({ cardChangeSeq: tasks.cardChangeSeq })
          .from(tasks)
          .where(eq(tasks.id, fixture.taskId))
      )[0]?.cardChangeSeq;

      const command = () =>
        runValidationLifecycleMutation<{ plan: typeof plans.$inferSelect; cycle: number }, string>(
          db,
          {
            taskId: fixture.taskId,
            commandId: "request-helper-validation",
            dedupeKey: "validation-request:helper-1",
            source: "system",
            payload: (state) => ({
              type: "PlanValidationStarted",
              cycle: state.cycle,
              planId,
              roundId,
            }),
            lockOwners: async (tx, context) => {
              const [plan] = await tx
                .select()
                .from(plans)
                .where(and(eq(plans.taskId, fixture.taskId), eq(plans.id, planId)))
                .for("update")
                .limit(1);
              if (!plan) throw new Error("plan missing");
              return {
                snapshot: {
                  currentPlanId: plan.id,
                  activePlanValidationRoundId: null,
                  currentResultId: null,
                  currentResultAttemptId: null,
                  activeResultValidationRoundId: null,
                  currentRepositoryHead: null,
                },
                locked: { plan, cycle: context.state.cycle },
              };
            },
            onApplied: async (tx, _event, context) => {
              await tx.insert(validations).values({
                id: roundId,
                taskId: fixture.taskId,
                projectId: sql`(SELECT project_id FROM tasks WHERE id = ${fixture.taskId})`,
                number: 20001,
                planId: context.locked.plan.id,
                kind: "plan",
                status: "running",
                attempt: 1,
                automatic: true,
              });
              return {
                value: roundId,
                compatibilityPatch: { activePlanValidationRoundId: roundId },
              };
            },
          },
        );

      const first = await command();
      const replay = await command();
      expect(first.replayed).toBe(false);
      expect(replay.replayed).toBe(true);
      expect(
        await db
          .select()
          .from(events)
          .where(
            and(eq(events.taskId, fixture.taskId), eq(events.eventType, "PlanValidationStarted")),
          ),
      ).toHaveLength(1);
      expect(await db.select().from(validations).where(eq(validations.id, roundId))).toEqual([
        expect.objectContaining({ id: roundId, status: "running" }),
      ]);
      const [state] = await db
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, fixture.taskId));
      expect(state).toMatchObject({
        planGate: "validating",
      });
      const after = (
        await db
          .select({ cardChangeSeq: tasks.cardChangeSeq })
          .from(tasks)
          .where(eq(tasks.id, fixture.taskId))
      )[0]?.cardChangeSeq;
      expect(after).toBe((before ?? 0) + 1);
    });
  });
});
