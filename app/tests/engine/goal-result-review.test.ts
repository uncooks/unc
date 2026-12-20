import {
  projects,
  agents,
  tasks,
  taskStates,
  resultAttempts,
  resultItems,
  resultAttemptMemberApprovals,
  findingDecisions,
  taskResults,
  resultReviews,
  pendingAgentInputs,
  events,
  taskEffects,
  resultValidationLinks,
  validationFindings,
  validations,
  validationRounds,
} from "@/server/db/schema";
import { acceptResultAttempt } from "@/server/engine/results/review";
import { recordGoalChildBranchHead } from "@/server/engine/results/goal-branch-head";
import { EFFECT_HANDLERS } from "@/server/task-state/effects/routing";
import { submitResult } from "@/server/engine/results/service";
import { freezeResultRepositoryEvidence } from "@/server/engine/results/publication-intent";
import { resolveRepoRuntimeTarget, sendRepoRuntimeCommand } from "@/server/engine/repo-runtime";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { childStatusEffects, updateTaskPolicy } from "../helpers/fixtures";
import { asc, eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";

import {
  acceptResultAsMember,
  requestResultChangesAsMember,
} from "@/server/engine/results/member-decision";
import { assertGoalChildMemberApproval } from "@/server/engine/results/member-approval";
import { resolveTaskState } from "@/server/task-state/resolve";
import { loadTaskResultViews } from "@/server/engine/results/task-view";
import { loadResultAttemptView } from "@/server/engine/results/view";
import { formatValidationFindingRef } from "@/lib/unc-ref";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { createValidatorTopology, scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import {
  seedSubmittedGoalChildResult,
  seedSubmittedResultV2,
  seedGoalChildResultAtAttemptFive,
} from "../helpers/result-fixtures";
import { seedValidationFinding, seedValidationRound } from "../helpers/validation-v2-schema";
import { goalChildReviewBudget } from "@/server/engine/results/goal-review-budget";
import { loadGoalResultValidationHint } from "@/server/engine/results/goal-validation-hint";
import { formatGoalChildStatusNotice } from "@/server/engine/messages/notices";
import { seedVerifiedGitCoordinator } from "../helpers/verified-git-execution";

describe("goal-review-audit", () => {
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
      taskSlug: "audit-goal",
    });
    await updateTaskPolicy(db, goal.taskId, { kind: "goal" });
    const child = await scaffoldTask(db, {
      accountId: goal.accountId,
      userId: goal.userId,
      withWorker: false,
      taskNumber: 2,
      repository: false,
      taskSlug: "audit-child",
    });
    const [goalTask] = await db.select().from(tasks).where(eq(tasks.id, goal.taskId));
    if (!goalTask?.remoteId || !goalTask.baseBranch) throw new Error("Missing goal task pin");
    await updateTaskPolicy(db, child.taskId, {
      projectId: goal.projectId,
      remoteId: goalTask.remoteId,
      baseBranch: goalTask.baseBranch,
      goalTaskId: goal.taskId,
      parentTaskId: goal.taskId,
      relatedTaskId: goal.taskId,
    });
    child.projectId = goal.projectId;
    await seedVerifiedGitCoordinator(db, goal);
    await seedVerifiedGitCoordinator(db, child);
    return { goal, child };
  }

  it("approves only the exact attempt, arms one notice, and leaves acceptance and the writer untouched", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { goal, child } = await setupGoalWithChild(db);
      await updateTaskPolicy(db, child.taskId, { userManaged: true });
      const result = await seedSubmittedGoalChildResult(db, child.taskId);
      const [task] = await db.select().from(tasks).where(eq(tasks.id, child.taskId));
      if (!task) throw new Error("missing child");
      await expect(assertGoalChildMemberApproval(db, task, result.attempt_id)).rejects.toThrow(
        "user-managed child: waiting for member approval of attempt 1",
      );
      const state = await resolveTaskState(db, child.taskId);
      expect(state?.availableActions.map((action) => action.kind)).toContain("approve_deliverable");
      expect(state?.availableActions.map((action) => action.kind)).not.toContain(
        "accept_deliverable",
      );
      const input = {
        taskId: child.taskId,
        resultId: result.result_id,
        attemptId: result.attempt_id,
        actorUserId: child.userId,
        commandId: "approve-exact-attempt",
        action: {
          kind: "approve_deliverable" as const,
          ownerKind: "result" as const,
          ownerId: result.attempt_id,
        },
      };
      const outsider = await scaffoldTask(db, { withWorker: false });
      await expect(
        acceptResultAsMember(db, {
          ...input,
          actorUserId: outsider.userId,
          commandId: "outsider-approval",
        }),
      ).rejects.toThrow("project membership is no longer active");
      expect(await db.select().from(resultAttemptMemberApprovals)).toEqual([]);
      const beforeEffects = await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.taskId, child.taskId));
      const approved = await acceptResultAsMember(db, input);
      expect(approved).toMatchObject({
        approved: true,
        attemptId: result.attempt_id,
        replayed: false,
      });
      expect(await acceptResultAsMember(db, input)).toMatchObject({
        approved: true,
        replayed: true,
      });
      await expect(
        assertGoalChildMemberApproval(db, task, result.attempt_id),
      ).resolves.toBeUndefined();
      const approvals = await db
        .select()
        .from(resultAttemptMemberApprovals)
        .where(eq(resultAttemptMemberApprovals.taskId, child.taskId));
      expect(approvals).toHaveLength(1);
      expect(approvals[0]).toMatchObject({
        parentTaskId: goal.taskId,
        attemptId: result.attempt_id,
        actorUserId: child.userId,
      });
      expect(await childStatusEffects(db, child.taskId)).toEqual([
        expect.objectContaining({ status: "member_approved", discriminator: result.attempt_id }),
      ]);
      const [attempt] = await db
        .select()
        .from(resultAttempts)
        .where(eq(resultAttempts.id, result.attempt_id));
      const [open] = await db
        .select()
        .from(taskResults)
        .where(eq(taskResults.id, result.result_id));
      expect(attempt?.state).toBe("submitted");
      expect(open).toMatchObject({ state: "open", acceptedAt: null });
      expect(
        await db.select().from(resultReviews).where(eq(resultReviews.taskId, child.taskId)),
      ).toHaveLength(0);
      const facts = await db.select().from(events).where(eq(events.taskId, child.taskId));
      expect(facts.some((fact) => fact.eventType === "ResultAccepted")).toBe(false);
      const effects = await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.taskId, child.taskId));
      expect(
        effects
          .filter((effect) => !beforeEffects.some((before) => before.id === effect.id))
          .every((effect) => effect.effectKind === "db_repair"),
      ).toBe(true);
      const views = await loadTaskResultViews(db, child.taskId);
      expect(views.currentResult).toMatchObject({
        canMemberAccept: false,
        canMemberApprove: false,
        state: "open",
      });
      expect(views.winningAcceptedResult).toBeNull();
      expect(views.currentResult?.attempts[0]?.memberApproval?.actorUserId).toBe(child.userId);
      expect(views.currentResult?.attempts[0]?.memberApproval?.createdAt).toBeInstanceOf(Date);
      await expect(
        acceptResultAsMember(db, {
          ...input,
          attemptId: "different-attempt",
          action: { ...input.action, ownerId: "different-attempt" },
        }),
      ).rejects.toThrow("command_id");
      await requestResultChangesAsMember(db, {
        ...input,
        commandId: "changes-after-approval",
        action: { kind: "reject_deliverable", ownerKind: "result", ownerId: result.attempt_id },
        feedback: "Please adjust the result",
      });
      const [changed] = await db
        .select()
        .from(resultAttempts)
        .where(eq(resultAttempts.id, result.attempt_id));
      expect(changed?.state).toBe("changes_requested");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("never applies an older approval to a newer child attempt", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { goal, child } = await setupGoalWithChild(db);
      await updateTaskPolicy(db, child.taskId, { userManaged: true });
      const result = await seedGoalChildResultAtAttemptFive(db, child.taskId);
      const priorAttemptId = result.attempt_ids[0];
      if (!priorAttemptId) throw new Error("missing first attempt");
      await db.insert(resultAttemptMemberApprovals).values({
        id: crypto.randomUUID(),
        projectId: child.projectId,
        taskId: child.taskId,
        resultId: result.result_id,
        attemptId: priorAttemptId,
        parentTaskId: goal.taskId,
        actorUserId: child.userId,
        commandId: "older-approval",
        requestHash: "a".repeat(64),
      });
      const [task] = await db.select().from(tasks).where(eq(tasks.id, child.taskId));
      if (!task) throw new Error("missing child");
      await expect(assertGoalChildMemberApproval(db, task, result.attempt_id)).rejects.toThrow(
        "user-managed child: waiting for member approval of attempt 5",
      );
      const views = await loadTaskResultViews(db, child.taskId);
      expect(views.currentResult?.canMemberApprove).toBe(true);
      expect(
        views.currentResult?.attempts.find((attempt) => attempt.id === result.attempt_id)
          ?.memberApproval,
      ).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  describe("goal review finding audit", () => {
    it("reports exact lineage dispositions, comments, authorized changes, and decision actors", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { goal, child } = await setupGoalWithChild(db);
        const topology = await createValidatorTopology(db, goal, { count: 1 });
        const validator = topology.validators[0];
        if (!validator) throw new Error("validator fixture missing");
        const result = await seedSubmittedGoalChildResult(db, child.taskId);
        const round = await seedValidationRound(db, child, {
          target: {
            targetKind: "result",
            resultId: result.result_id,
            attemptId: result.attempt_id,
          },
          status: "settled",
          noticeSentAt: new Date("2026-09-12T12:00:00.000Z"),
          passes: [
            {
              kind: "result",
              status: "completed",
              requestedRoleId: validator.roleId,
              requestedRoleSlug: roleSlug(validator.roleName),
              purpose: "fresh",
              isReverification: false,
              requesterKind: "goalie",
              requestedByAgentId: goal.coordinator.id,
              requesterTaskId: goal.taskId,
              validatorAgentId: validator.agent.id,
              validatorExecutionGeneration: validator.agent.executionGeneration,
              result: "Initial review",
            },
            {
              kind: "result",
              status: "completed",
              requestedRoleId: validator.roleId,
              requestedRoleSlug: roleSlug(validator.roleName),
              purpose: "reverify",
              isReverification: true,
              requesterKind: "goalie",
              requestedByAgentId: goal.coordinator.id,
              requesterTaskId: goal.taskId,
              validatorAgentId: validator.agent.id,
              validatorExecutionGeneration: validator.agent.executionGeneration,
              result: "Follow-up review",
            },
          ],
        });
        const [initialPass, followUpPass] = round.passes;
        if (!initialPass || !followUpPass) throw new Error("validation pass fixtures missing");
        await db
          .update(validations)
          .set({ commitSha: "a".repeat(40) })
          .where(eq(validations.roundId, round.roundId));
        await db.insert(resultValidationLinks).values(
          round.passes.map((pass) => ({
            id: crypto.randomUUID(),
            projectId: child.projectId,
            taskId: child.taskId,
            validationTaskId: child.taskId,
            resultId: result.result_id,
            attemptId: result.attempt_id,
            validationId: pass.id,
          })),
        );

        const approved = await seedValidationFinding(db, child, {
          validationId: initialPass.id,
          attemptId: result.attempt_id,
          submittedHeadSha: "a".repeat(40),
          position: 0,
          severity: "MAJOR",
          title: "Change the retry contract",
          detail: "The new retry changes externally visible behavior.",
          path: "src/retry.ts",
          decision: "answer",
          decisionStatus: "resolved",
          authorizedChange: "Retry failed requests once",
          decisions: [
            {
              decision: "needs_decision",
              actorKind: "validator",
              actorAgentId: validator.agent.id,
              comment: "The goal does not authorize a retry policy.",
            },
            {
              decision: "answer",
              actorKind: "goalie",
              actorAgentId: goal.coordinator.id,
              comment: "Approved because the provider can fail transiently.",
              authorizedChange: "Retry failed requests once",
            },
          ],
        });
        const pendingRoot = await seedValidationFinding(db, child, {
          validationId: initialPass.id,
          attemptId: result.attempt_id,
          submittedHeadSha: "a".repeat(40),
          position: 1,
          severity: "MINOR",
          title: "Choose the fallback response",
          status: "closed",
          closedReason: "superseded",
          decision: "fix",
          decisionStatus: "pending",
          proposal: "Return an empty response on timeout.",
          reverifyValidationId: followUpPass.id,
          decisions: [
            {
              decision: "needs_decision",
              actorKind: "validator",
              actorAgentId: validator.agent.id,
              comment: "The fallback changes API behavior.",
            },
          ],
        });
        const successor = await seedValidationFinding(db, child, {
          validationId: followUpPass.id,
          attemptId: result.attempt_id,
          submittedHeadSha: "a".repeat(40),
          position: 0,
          severity: "MINOR",
          title: "Choose the fallback response",
          detail: "Still present after the follow-up pass.",
          supersedesFindingId: pendingRoot.findingId,
          lineageRootFindingId: pendingRoot.findingId,
        });

        const storedDecisions = await db
          .select({
            findingId: findingDecisions.findingId,
            seq: findingDecisions.seq,
            decision: findingDecisions.decision,
            comment: findingDecisions.comment,
            authorizedChange: findingDecisions.authorizedChange,
            actorKind: findingDecisions.actorKind,
            actorAgentId: findingDecisions.actorAgentId,
          })
          .from(findingDecisions)
          .orderBy(asc(findingDecisions.findingId), asc(findingDecisions.seq));
        expect(storedDecisions).toEqual(
          expect.arrayContaining([
            {
              findingId: approved.findingId,
              seq: 1,
              decision: "needs_decision",
              comment: "The goal does not authorize a retry policy.",
              authorizedChange: null,
              actorKind: "validator",
              actorAgentId: validator.agent.id,
            },
            {
              findingId: approved.findingId,
              seq: 2,
              decision: "answer",
              comment: "Approved because the provider can fail transiently.",
              authorizedChange: "Retry failed requests once",
              actorKind: "goalie",
              actorAgentId: goal.coordinator.id,
            },
            {
              findingId: pendingRoot.findingId,
              seq: 1,
              decision: "needs_decision",
              comment: "The fallback changes API behavior.",
              authorizedChange: null,
              actorKind: "validator",
              actorAgentId: validator.agent.id,
            },
          ]),
        );

        const view = await loadResultAttemptView(db, {
          taskId: child.taskId,
          attemptId: result.attempt_id,
          validationRequired: true,
          auditAuthority: { goalTaskId: goal.taskId, goalieAgentId: goal.coordinator.id },
        });
        const audit = view.goalReviewAudit;
        expect(audit).not.toBeNull();
        if (!audit) throw new Error("goal review audit missing");
        const approvedRef = formatValidationFindingRef(goal.projectSlug, initialPass.number, 1);
        const successorRef = formatValidationFindingRef(goal.projectSlug, followUpPass.number, 1);
        const pendingRootRef = formatValidationFindingRef(goal.projectSlug, initialPass.number, 2);
        expect(audit.findings).toHaveLength(3);
        expect(audit.findings.find((finding) => finding.ref === approvedRef)).toMatchObject({
          severity: "MAJOR",
          title: "Change the retry contract",
          detail: "The new retry changes externally visible behavior.",
          path: "src/retry.ts",
          status: "open",
          closedReason: null,
          decisionOwnerRef: approvedRef,
          disposition: "answer",
          decisionStatus: "resolved",
          rationale: "Approved because the provider can fail transiently.",
          authorizedChange: "Retry failed requests once",
          decisionHistory: [
            {
              seq: 1,
              decision: "needs_decision",
              comment: "The goal does not authorize a retry policy.",
              actor: {
                kind: "validator",
                agentId: validator.agent.id,
                identity: `@${validator.agent.wireName}`,
              },
            },
            {
              seq: 2,
              decision: "answer",
              comment: "Approved because the provider can fail transiently.",
              authorizedChange: "Retry failed requests once",
              actor: {
                kind: "goalie",
                agentId: goal.coordinator.id,
                identity: "@coordinator",
              },
            },
          ],
        });
        expect(audit.findings.find((finding) => finding.ref === successorRef)).toMatchObject({
          status: "open",
          closedReason: null,
          decisionOwnerRef: pendingRootRef,
          disposition: "fix",
          decisionStatus: "pending",
          rationale: null,
          decisionHistory: [
            {
              decision: "needs_decision",
              comment: "The fallback changes API behavior.",
              actor: {
                kind: "validator",
                agentId: validator.agent.id,
                identity: `@${validator.agent.wireName}`,
              },
            },
          ],
        });
        expect(audit.findings.find((finding) => finding.ref === pendingRootRef)).toMatchObject({
          status: "closed",
          closedReason: "superseded",
          decisionOwnerRef: pendingRootRef,
          disposition: "fix",
          decisionStatus: "pending",
          rationale: null,
          decisionHistory: [
            {
              decision: "needs_decision",
              comment: "The fallback changes API behavior.",
            },
          ],
        });
        expect(audit.authorizedChanges).toEqual([
          {
            findingRef: approvedRef,
            change: "Retry failed requests once",
            decision: "answer",
            actor: {
              kind: "goalie",
              userId: null,
              agentId: goal.coordinator.id,
              identity: "@coordinator",
            },
          },
        ]);
        expect(
          await db
            .select({
              id: validationFindings.id,
              lineageRootFindingId: validationFindings.lineageRootFindingId,
            })
            .from(validationFindings)
            .where(eq(validationFindings.id, successor.findingId)),
        ).toEqual([{ id: successor.findingId, lineageRootFindingId: pendingRoot.findingId }]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});

describe("goal-review-budget", () => {
  it("counts distinct reviewed attempts and permits cancelled-only recovery at the cap", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const result = await seedSubmittedResultV2(db, s.taskId, { attemptNumber: 8 });
      expect(await goalChildReviewBudget(db, result.resultId, result.attemptId)).toMatchObject({
        reviewedAttempts: 0,
        capped: false,
        cancelledOnly: false,
        requestChangesAllowed: true,
      });
      const pass = {
        kind: "result" as const,
        requestedRoleId: s.workerRoleId,
        requestedRoleSlug: "worker",
        purpose: "fresh" as const,
        isReverification: false,
        requesterKind: "system" as const,
      };
      for (const attemptId of result.attemptIds.slice(0, 4)) {
        await seedValidationRound(db, s, {
          target: { targetKind: "result", resultId: result.resultId, attemptId },
          status: "settled",
          passes: [
            { ...pass, status: "completed" },
            { ...pass, status: "completed" },
          ],
        });
      }
      const current = await seedValidationRound(db, s, {
        target: { targetKind: "result", resultId: result.resultId, attemptId: result.attemptId },
        status: "cancelled",
        passes: [
          { ...pass, status: "cancelled" },
          { ...pass, status: "errored" },
          { ...pass, status: "unavailable" },
        ],
      });
      expect(await goalChildReviewBudget(db, result.resultId, result.attemptId)).toMatchObject({
        reviewedAttempts: 4,
        cancelledOnly: true,
        requestChangesAllowed: true,
      });
      await db
        .update(validations)
        .set({ status: "completed" })
        .where(eq(validations.id, current.passes[0]?.id ?? "missing-pass"));
      expect(await goalChildReviewBudget(db, result.resultId, result.attemptId)).toMatchObject({
        reviewedAttempts: 5,
        capped: true,
        cancelledOnly: true,
        requestChangesAllowed: true,
      });
      await db
        .update(validationRounds)
        .set({ status: "settled" })
        .where(eq(validationRounds.id, current.roundId));
      expect(await goalChildReviewBudget(db, result.resultId, result.attemptId)).toMatchObject({
        reviewedAttempts: 5,
        capped: true,
        cancelledOnly: false,
        requestChangesAllowed: false,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("carries exact-attempt state and requester provenance into review guidance", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const result = await seedSubmittedResultV2(db, s.taskId);
      const hint = async () =>
        loadGoalResultValidationHint(db, { taskId: s.taskId, attemptId: result.attemptId });
      const notice = async () =>
        formatGoalChildStatusNotice({
          projectSlug: "unc",
          childNumber: 2,
          childTitle: "Reviewed child",
          reason: "review",
          reviewHint: {
            kind: "result",
            attemptRef: "unc://unc/result/1-1",
            context: { changes: [] },
            validation: await hint(),
          },
        });
      const requestValidation = "request validation for its exact Result attempt";
      expect(await hint()).toMatchObject({ round: null, hasSettledGoalieRound: false });
      expect(await notice()).toContain(requestValidation);
      const target = {
        targetKind: "result" as const,
        resultId: result.resultId,
        attemptId: result.attemptId,
      };
      const pass = {
        kind: "result" as const,
        requestedRoleId: s.workerRoleId,
        requestedRoleSlug: "worker",
        purpose: "fresh" as const,
        isReverification: false,
        requesterKind: "system" as const,
        automatic: true,
      };
      const automatic = await seedValidationRound(db, s, {
        target,
        status: "settled",
        openedAt: new Date(1000),
        passes: [{ ...pass, status: "completed" }],
      });
      expect(await hint()).toMatchObject({
        hasSettledGoalieRound: false,
        round: { status: "settled", requesters: ["system"] },
      });
      expect(await notice()).toContain(requestValidation);
      expect(await notice()).toContain(
        "Child-owned settlement alone does not authorize goalie acceptance",
      );
      expect(await hint()).toMatchObject({
        round: { passRefs: [`unc://${s.projectSlug}/validation/${automatic.passes[0]?.number}`] },
      });
      const goalie = await seedValidationRound(db, s, {
        target,
        status: "running",
        openedAt: new Date(2000),
        passes: [
          {
            ...pass,
            requesterKind: "goalie",
            requestedByAgentId: s.coordinator.id,
            requesterTaskId: s.taskId,
            automatic: false,
            status: "running",
          },
        ],
      });
      expect(await notice()).toContain("Wait for its terminal notice");
      await db
        .update(validationRounds)
        .set({ status: "cancelled", settlementReason: "validator lost" })
        .where(eq(validationRounds.id, goalie.roundId));
      expect(await hint()).toMatchObject({
        round: { status: "cancelled", reason: "validator lost" },
      });
      expect(await notice()).toContain(requestValidation);
      await db
        .update(validationRounds)
        .set({ status: "settled" })
        .where(eq(validationRounds.id, goalie.roundId));
      await db
        .update(validations)
        .set({ status: "completed" })
        .where(eq(validations.roundId, goalie.roundId));
      expect(await notice()).toContain("review its settled goalie validation");
      await seedValidationRound(db, s, {
        target,
        status: "settled",
        openedAt: new Date(3000),
        passes: [{ ...pass, status: "completed" }],
      });
      expect(await hint()).toMatchObject({
        hasSettledGoalieRound: true,
        round: { requesters: ["system"] },
      });
      expect(await notice()).toContain("review its settled goalie validation");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

vi.mock("@/server/engine/results/publication-intent", async (original) => ({
  ...(await original<typeof import("@/server/engine/results/publication-intent")>()),
  freezeResultRepositoryEvidence: vi.fn(),
}));

// These doubles exercise the repository-only ancestry protocol without a live child process.
vi.mock("@/server/engine/repo-runtime", async (original) => ({
  ...(await original<typeof import("@/server/engine/repo-runtime")>()),
  resolveRepoRuntimeTarget: vi.fn(),
  sendRepoRuntimeCommand: vi.fn(),
}));

describe("user-managed goal child member approval", () => {
  const A = "1".repeat(40),
    H = "3".repeat(40);
  async function fixture() {
    const database = await createTestDatabase();
    const { db } = database;
    const goal = await scaffoldTask(db, {
      withWorker: false,
      taskNumber: 1,
      taskSlug: "guard-goal",
    });
    await updateTaskPolicy(db, goal.taskId, { kind: "goal" });
    const child = await scaffoldTask(db, {
      withWorker: false,
      repository: false,
      accountId: goal.accountId,
      userId: goal.userId,
      taskNumber: 2,
      taskSlug: "guard-child",
    });
    const [goalTask] = await db.select().from(tasks).where(eq(tasks.id, goal.taskId));
    if (!goalTask?.remoteId || !goalTask.baseBranch) throw new Error("Missing goal task pin");
    await updateTaskPolicy(db, child.taskId, {
      projectId: goal.projectId,
      remoteId: goalTask.remoteId,
      baseBranch: goalTask.baseBranch,
      goalTaskId: goal.taskId,
      parentTaskId: goal.taskId,
      relatedTaskId: goal.taskId,
      userManaged: true,
    });
    child.projectId = goal.projectId;
    await seedVerifiedGitCoordinator(db, goal);
    await seedVerifiedGitCoordinator(db, child);
    const [coordinator] = await db.select().from(agents).where(eq(agents.id, child.coordinator.id));
    if (!coordinator) throw new Error("child coordinator missing");

    const [project] = await db.select().from(projects).where(eq(projects.id, goal.projectId));
    if (!project) throw new Error("goal project missing");
    vi.mocked(resolveRepoRuntimeTarget).mockResolvedValue({
      outcome: "available",
      target: {
        taskId: goal.taskId,
        projectId: goal.projectId,
        runtimeId: "guard-runtime",
        taskRuntimeId: "guard-runtime",
        fallbackAgentId: null,
        authority: {} as never,
      },
    });
    const ancestors = new Map([[H, new Set([A])]]);
    vi.mocked(sendRepoRuntimeCommand).mockImplementation((_db, _target, command) => {
      let result;
      if (command.type === "InspectGitMerge") {
        const target = command.acceptedHeadSha ?? "";
        result = {
          submittedSha: command.submittedSha,
          acceptedHeadSha: target,
          mergeCommitSha: command.mergeSha,
          parentShas: [],
          submittedIsAncestor: ancestors.get(target)?.has(command.submittedSha) ?? false,
          acceptedIsAncestorOfMerge: true,
        };
      } else throw new Error(`unexpected ${command.type}`);
      return Promise.resolve({
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: "guard",
        accepted: true,
        result,
      });
    });
    async function attempt(head = A) {
      const receipt = await seedSubmittedGoalChildResult(db, child.taskId);
      await db
        .update(resultItems)
        .set({ snapshotHeadSha: head })
        .where(eq(resultItems.attemptId, receipt.attempt_id));
      return receipt;
    }
    return {
      ...database,
      goal,
      child: { ...child, coordinator },
      project,
      attempt,
    };
  }

  it("delivers member approval before goalie integration and permits the completed goal submission", async () => {
    const f = await fixture();
    try {
      const receipt = await f.attempt();
      const [childTask] = await f.db.select().from(tasks).where(eq(tasks.id, f.child.taskId));
      if (!childTask) throw new Error("child missing");
      await expect(
        assertGoalChildMemberApproval(f.db, childTask, receipt.attempt_id),
      ).rejects.toThrow("user-managed child: waiting for member approval of attempt 1");
      expect(
        await f.db.select().from(resultReviews).where(eq(resultReviews.taskId, f.child.taskId)),
      ).toEqual([]);
      expect(f.child.coordinator.goalAcceptanceFreezeToken).toBeNull();

      await acceptResultAsMember(f.db, {
        taskId: f.child.taskId,
        resultId: receipt.result_id,
        attemptId: receipt.attempt_id,
        actorUserId: f.goal.userId,
        commandId: "journey-member-approve",
        action: { kind: "approve_deliverable", ownerKind: "result", ownerId: receipt.attempt_id },
      });
      const notice = (await childStatusEffects(f.db, f.child.taskId)).find(
        (row) => row.status === "member_approved" && row.discriminator === receipt.attempt_id,
      );
      if (!notice) throw new Error("approval effect missing");
      const { effect } = notice;
      expect(await EFFECT_HANDLERS.db_repair(effect, { db: f.db })).toMatchObject({
        outcome: "succeeded",
      });
      const [input] = await f.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.refId, notice.refId));
      expect(input).toMatchObject({
        taskId: f.goal.taskId,
        targetAgentId: f.goal.coordinator.id,
        kind: "child_status_notice",
        payload: `member_approved unc://${f.project.slug}/task/2`,
      });
      expect(
        (
          await f.db.select().from(resultAttempts).where(eq(resultAttempts.id, receipt.attempt_id))
        )[0]?.state,
      ).toBe("submitted");

      // The runtime boundary supplies a stopped-writer fence and the merge evidence.
      const freezeToken = crypto.randomUUID();
      await f.db
        .update(agents)
        .set({
          state: "unknown",
          pid: null,
          goalAcceptanceFreezeToken: freezeToken,
          goalAcceptanceFreezeStopConfirmedAt: new Date(),
        })
        .where(eq(agents.id, f.child.coordinator.id));
      const [goalie] = await f.db
        .update(agents)
        .set({ state: "working", pid: 123 })
        .where(eq(agents.id, f.goal.coordinator.id))
        .returning();
      if (!goalie) throw new Error("goalie missing");
      const branchFence = await recordGoalChildBranchHead(f.db, {
        taskId: f.child.taskId,
        projectId: f.goal.projectId,
        coordinatorAgentId: f.child.coordinator.id,
        executionGeneration: f.child.coordinator.executionGeneration,
        branch: f.child.coordinator.branchName,
        headSha: A,
        freezeToken,
        goalReviewAuthority: {
          goalTaskId: f.goal.taskId,
          goalieAgentId: goalie.id,
          executionGeneration: goalie.executionGeneration,
          spawnIncarnationId: goalie.turnIncarnationId,
          resultId: receipt.result_id,
          attemptId: receipt.attempt_id,
        },
      });
      await expect(
        acceptResultAttempt(f.db, {
          taskId: f.child.taskId,
          resultId: receipt.result_id,
          attemptId: receipt.attempt_id,
          actor: { kind: "agent", id: goalie.id },
          decision: "accept",
          commandId: "journey-goalie-accept",
          goalAcceptance: {
            goalTaskId: f.goal.taskId,
            goalieProcess: {
              executionGeneration: goalie.executionGeneration,
              spawnIncarnationId: goalie.turnIncarnationId,
            },
            acceptedHeadSha: A,
            mergeSha: H,
            branchFence: { ...branchFence, freezeToken },
          },
        }),
      ).resolves.toMatchObject({ replayed: false });
      expect(
        (
          await f.db.select().from(resultReviews).where(eq(resultReviews.taskId, f.child.taskId))
        )[0],
      ).toMatchObject({
        state: "committed",
        acceptedHeadSha: A,
        goalMergeSha: H,
      });
      await f.db
        .update(taskStates)
        .set({ phase: "assess" })
        .where(eq(taskStates.taskId, f.goal.taskId));
      vi.mocked(freezeResultRepositoryEvidence).mockResolvedValue({
        kind: "repository_snapshot",
        branch: "b1",
        headSha: H,
        provider: "github",
        prNumber: null,
        prUrl: null,
        mergeCommitSha: null,
        providerReceipt: null,
        runtimeStreamBarrier: null,
      });
      await expect(
        submitResult(
          f.db,
          {
            taskId: f.goal.taskId,
            projectId: f.goal.projectId,
            coordinatorAgentId: goalie.id,
            executionGeneration: goalie.executionGeneration,
          },
          { commandId: "journey-goal-submit", summary: "Integrated approved child", include: [] },
        ),
      ).resolves.toHaveProperty("attemptId");
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });
});
