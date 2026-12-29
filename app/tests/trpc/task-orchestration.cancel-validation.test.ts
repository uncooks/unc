import { createParticipationPeer, expectTaskParticipation } from "../helpers/task-participation";
import { seedTaskOwners } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { actionCredentials, validationCredentials } from "../helpers/action-envelope";
import { resolveTaskState } from "@/server/task-state/resolve";
import { seedSubmittedResultV2 } from "../helpers/result-fixtures";
import { and, eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { beforeEach, describe, expect, it } from "vitest";

import {
  events,
  pendingAgentInputs,
  plans,
  roles,
  resultAttempts,
  taskStates,
  tasks,
  todos,
  validationRounds,
  validations,
} from "@/server/db/schema";
import { requestValidation } from "@/server/engine/validation";
import { loadTaskResultViews } from "@/server/engine/results/task-view";
import { resolveValidationState, resolveValidations } from "@/server/engine/task-views";
import { loadResultCardStatus } from "@/server/integrations/slack/result-card-view";
import { taskLifecycleEventPayloadSchema } from "@/lib/lifecycle-events";
import { resultAttemptChip } from "@/lib/result-status";
import { installExactCurrentPlanSnapshot } from "../helpers/current-plan-snapshot";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import { taskRouter } from "@/server/trpc/routers/task";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";

beforeEach(() => {
  process.env.VITEST = "true";
});

type Database = Awaited<ReturnType<typeof createTestDatabase>>;
type Scaffold = Awaited<ReturnType<typeof scaffoldTask>>;

function ctx(db: Database["db"], scaffold: Scaffold) {
  const now = new Date();
  return {
    db,
    session: {
      session: {
        id: ulid(),
        userId: scaffold.userId,
        expiresAt: new Date(now.getTime() + 86_400_000),
        token: "cancel-validation-test",
        createdAt: now,
        updatedAt: now,
        activeOrganizationId: scaffold.accountId,
      },
      user: {
        id: scaffold.userId,
        name: "test",
        email: `${scaffold.userId}@test.local`,
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      },
    },
  };
}

async function livePlanRound(db: Database["db"], scaffold: Scaffold) {
  await db.update(roles).set({ isValidator: true }).where(eq(roles.id, scaffold.workerRoleId));
  const planId = ulid();
  await installExactCurrentPlanSnapshot(db, {
    planId,
    taskId: scaffold.taskId,
    content: "Validate this exact Plan.",
  });
  const requested = await requestValidation(db, {
    taskId: scaffold.taskId,
    kind: "plan",
  });
  const [pass] = await db
    .select()
    .from(validations)
    .where(eq(validations.id, requested.validationId))
    .limit(1);
  if (!pass?.roundId) throw new Error("live Plan validation round missing");
  return { planId, validationId: pass.id, validationNumber: pass.number, roundId: pass.roundId };
}

function cancelInput(scaffold: Scaffold, round: Awaited<ReturnType<typeof livePlanRound>>) {
  return {
    projectId: scaffold.projectId,
    taskId: scaffold.taskId,
    roundId: round.roundId,
    target: { targetKind: "plan" as const, planId: round.planId },
    commandId: ulid(),
  };
}

async function seedSiblingProjectValidation(
  db: Database["db"],
  scaffold: Scaffold,
  number: number,
): Promise<void> {
  const siblingTaskId = ulid();
  await db.insert(tasks).values(
    withTaskExecutionPolicy({
      id: siblingTaskId,
      projectId: scaffold.projectId,
      number: scaffold.taskNumber + 10_000,
      workflowId: scaffold.workflowId,
      slug: `cancel-${siblingTaskId.slice(-10).toLowerCase()}`,
      title: "Sibling validation owner",
      content: "Own the project-wide validation watermark.",
      deliveryCode: "required",
      resultRequirement: "required",
      createdBy: scaffold.userId,
    }),
  );
  await seedTaskOwners(db);
  await db.insert(validations).values({
    id: ulid(),
    projectId: scaffold.projectId,
    number,
    taskId: siblingTaskId,
    kind: "result",
    status: "completed",
    result: "Sibling review complete.",
    completedAt: new Date(),
  });
}

describe("task.cancelValidation", () => {
  it("cancels the exact live witness, advances the off watermark, and publishes one settlement", async () => {
    const database = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(database.db, {
        freezeGitExecution: true,
        taskStatus: "planning",
        requirePlanApproval: true,
      });
      const round = await livePlanRound(database.db, scaffold);
      const projectWatermark = round.validationNumber + 500;
      await seedSiblingProjectValidation(database.db, scaffold, projectWatermark);
      const peerId = await createParticipationPeer(database.db, scaffold.accountId);
      const caller = taskOrchestrationRouter.createCaller(
        ctx(database.db, { ...scaffold, userId: peerId }),
      );
      const input = cancelInput(scaffold, round);

      await expect(caller.cancelValidation(input)).resolves.toMatchObject({
        ok: true,
        roundId: round.roundId,
        replayed: false,
      });
      await expectTaskParticipation(database.db, scaffold.taskId, scaffold.userId, [peerId]);
      expect(await resolveTaskState(database.db, scaffold.taskId)).toMatchObject({
        phase: "plan",
        planGate: "awaiting_user",
        activePlanValidationRoundId: null,
      });
      const approval = await actionCredentials(database.db, scaffold.taskId, "approve_plan");
      expect(approval.action).toMatchObject({ kind: "approve_plan", ownerId: round.planId });
      expect(
        (
          await database.db
            .select()
            .from(validationRounds)
            .where(eq(validationRounds.id, round.roundId))
        )[0],
      ).toMatchObject({ status: "cancelled", cancellationCommandId: input.commandId });
      expect(
        (
          await database.db.select().from(validations).where(eq(validations.id, round.validationId))
        )[0],
      ).toMatchObject({ status: "cancelled" });
      expect(
        (await database.db.select().from(tasks).where(eq(tasks.id, scaffold.taskId)))[0],
      ).toMatchObject({
        validationEffort: "off",
        automaticReverificationCutoffValidationNumber: projectWatermark,
      });

      const notificationId = `validation-round:${round.roundId}:settlement`;
      expect(
        await database.db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.notificationId, notificationId)),
      ).toHaveLength(1);
      expect(
        await database.db
          .select()
          .from(events)
          .where(eq(events.taskId, scaffold.taskId))
          .then((rows) =>
            rows.filter(
              (row) =>
                row.payload.type === "SystemInput" && row.payload.kind === "validation_settlement",
            ),
          ),
      ).toHaveLength(1);

      const [notice] = await database.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.notificationId, notificationId));
      expect(notice?.payload).toContain("Automatic validation is off");
      expect(notice?.payload).toContain("re-verification cutoff advanced");
      expect(notice?.payload).toContain("findings owned by the cancelled round were closed");
      expect(notice?.payload).toContain(round.roundId);
      expect(notice?.payload).toContain("Validation cancelled by a project member.");
      await expect(caller.cancelValidation(input)).resolves.toMatchObject({ replayed: true });
      expect(
        await database.db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.notificationId, notificationId)),
      ).toHaveLength(1);
      expect(
        await database.db
          .select()
          .from(events)
          .where(eq(events.taskId, scaffold.taskId))
          .then((rows) =>
            rows.filter(
              (row) =>
                row.payload.type === "SystemInput" && row.payload.kind === "validation_settlement",
            ),
          ),
      ).toHaveLength(1);

      // A member's cancel is no validation outcome: the pass reads as a
      // member-ended round and the Plan shows no unavailable notice. The same
      // fact with a validator's reason still does.
      const passRow = (await resolveValidations(database.db, scaffold.taskId)).find(
        (row) => row.id === round.validationId,
      );
      expect(passRow).toMatchObject({ roundStatus: "cancelled", roundCancelledByMember: true });
      const planUnavailable = async () => {
        const [task] = await database.db.select().from(tasks).where(eq(tasks.id, scaffold.taskId));
        if (!task) throw new Error("task missing");
        return (await resolveValidationState(database.db, task)).planValidationUnavailable;
      };
      expect(await planUnavailable()).toBeNull();
      const [planFact] = await database.db
        .select({ id: events.id, payload: events.payload })
        .from(events)
        .where(
          and(
            eq(events.taskId, scaffold.taskId),
            sql`${events.payload}->>'type' = 'ValidationUnavailable'`,
          ),
        );
      if (!planFact) throw new Error("Plan ValidationUnavailable fact missing");
      const storedPlanFact = taskLifecycleEventPayloadSchema.parse(planFact.payload);
      if (storedPlanFact.type !== "ValidationUnavailable") throw new Error("unexpected fact");
      expect(storedPlanFact).toMatchObject({ owner: { kind: "plan" }, cause: "member" });
      const validatorLoss = { ...storedPlanFact, reason: "No eligible validator is available." };
      delete validatorLoss.cause;
      await database.db
        .update(events)
        .set({ payload: validatorLoss as never })
        .where(eq(events.id, planFact.id));
      expect(await planUnavailable()).toMatchObject({
        planId: round.planId,
        reason: "No eligible validator is available.",
      });
    } finally {
      await destroyTestDatabase(database.pglite);
    }
  });

  it("projects a cancelled Result round to unavailable standing without ending member review", async () => {
    const database = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(database.db, {
        freezeGitExecution: true,
        taskStatus: "running",
      });
      await database.db
        .update(roles)
        .set({ isValidator: true })
        .where(eq(roles.id, scaffold.workerRoleId));
      const result = await seedSubmittedResultV2(database.db, scaffold.taskId);
      const caller = taskOrchestrationRouter.createCaller(ctx(database.db, scaffold));
      const request = {
        taskId: scaffold.taskId,
        projectId: scaffold.projectId,
        kind: "result" as const,
        ...(await validationCredentials(database.db, scaffold.taskId, {
          kind: "result_attempt",
          resultId: result.resultId,
          attemptId: result.attemptId,
        })),
      };
      const requested = await caller.requestValidation(request);
      expect(requested.deduped).toBe(false);
      await expect(caller.requestValidation(request)).resolves.toMatchObject({
        validationId: requested.validationId,
        deduped: true,
      });
      const passes = await database.db
        .select()
        .from(validations)
        .where(eq(validations.taskId, scaffold.taskId));
      expect(passes.map((item) => item.id)).toEqual([requested.validationId]);
      const [pass] = passes;
      if (!pass?.roundId || !pass.assignmentTodoId) throw new Error("Result assignment missing");
      const assignments = await database.db
        .select({ id: todos.id })
        .from(todos)
        .where(eq(todos.taskId, scaffold.taskId));
      expect(assignments).toEqual([{ id: pass.assignmentTodoId }]);
      await caller.cancelValidation({
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        roundId: pass.roundId,
        target: { targetKind: "result", resultId: result.resultId, attemptId: result.attemptId },
        commandId: ulid(),
      });
      expect(await resolveTaskState(database.db, scaffold.taskId)).toMatchObject({
        phase: "assess",
        assessMode: "deliverable",
        activeResultValidationRoundId: null,
      });
      const [attempt] = await database.db
        .select()
        .from(resultAttempts)
        .where(eq(resultAttempts.id, result.attemptId));
      expect(attempt).toMatchObject({ state: "submitted", validationStanding: "unavailable" });
      if (!attempt) throw new Error("Result attempt missing");
      // The drawer's Code review section reads the pass with no summary: the
      // cancel reason stored as its result is no validator report.
      const findingsTarget = await taskRouter
        .createCaller(ctx(database.db, scaffold))
        .getValidationTarget({
          projectId: scaffold.projectId,
          taskId: scaffold.taskId,
          selector: { kind: "result", attemptId: result.attemptId },
        });
      expect(findingsTarget?.passes).toEqual([
        expect.objectContaining({ id: requested.validationId, status: "cancelled", summary: null }),
      ]);
      // The fact records a member's cancel; the browser card reads the Result
      // as awaiting review, amber.
      const facts = await database.db
        .select({ payload: events.payload })
        .from(events)
        .where(eq(events.taskId, scaffold.taskId));
      expect(facts.map((row) => row.payload)).toContainEqual(
        expect.objectContaining({ type: "ValidationUnavailable", cause: "member" }),
      );
      const views = await loadTaskResultViews(database.db, scaffold.taskId);
      const current = views.currentResult?.attempts.find((row) => row.id === result.attemptId);
      expect(current?.validation).toMatchObject({ status: "unavailable", cancelledByMember: true });
      if (!current) throw new Error("current attempt missing");
      expect(resultAttemptChip(current)).toMatchObject({
        label: "Ready for review",
        tone: "attention",
      });
      // The Slack card and review embed read the same status.
      const cardStatus = () =>
        loadResultCardStatus(database.db, {
          taskId: scaffold.taskId,
          attemptId: result.attemptId,
          attemptState: attempt.state,
          validationStanding: attempt.validationStanding,
          validationRequired: attempt.validationRequired,
        });
      expect(await cardStatus()).toBe("validation_cancelled");
      // A fact persisted without `cause` reads from its exact member reason.
      // A validator that could not run carries another reason.
      const [fact] = await database.db
        .select({ id: events.id, payload: events.payload })
        .from(events)
        .where(
          and(
            eq(events.taskId, scaffold.taskId),
            sql`${events.payload}->>'type' = 'ValidationUnavailable'`,
          ),
        );
      if (!fact) throw new Error("ValidationUnavailable fact missing");
      const stored = taskLifecycleEventPayloadSchema.parse(fact.payload);
      if (stored.type !== "ValidationUnavailable") throw new Error("unexpected fact");
      const legacy = { ...stored };
      delete legacy.cause;
      const projected = async (payload: typeof legacy) => {
        await database.db
          .update(events)
          .set({ payload: payload as never })
          .where(eq(events.id, fact.id));
        return (
          await loadTaskResultViews(database.db, scaffold.taskId)
        ).currentResult?.attempts.find((row) => row.id === result.attemptId)?.validation
          .cancelledByMember;
      };
      expect(await projected(legacy)).toBe(true);
      expect(await projected({ ...legacy, reason: "No eligible validator is available." })).toBe(
        false,
      );
      expect(await cardStatus()).toBe("validation_unavailable");
    } finally {
      await destroyTestDatabase(database.pglite);
    }
  });

  it("rejects a command replay whose payload changed", async () => {
    const database = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(database.db, {
        freezeGitExecution: true,
        taskStatus: "planning",
        requirePlanApproval: true,
      });
      const round = await livePlanRound(database.db, scaffold);
      const caller = taskOrchestrationRouter.createCaller(ctx(database.db, scaffold));
      const input = cancelInput(scaffold, round);
      await caller.cancelValidation(input);

      await expect(
        caller.cancelValidation({
          ...input,
          target: { targetKind: "plan", planId: ulid() },
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
    } finally {
      await destroyTestDatabase(database.pglite);
    }
  });

  it("rejects a stale witness for a round that already settled", async () => {
    const database = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(database.db, {
        freezeGitExecution: true,
        taskStatus: "planning",
        requirePlanApproval: true,
      });
      const round = await livePlanRound(database.db, scaffold);
      await database.db
        .update(validations)
        .set({ status: "completed", completedAt: new Date(), result: "Already settled." })
        .where(eq(validations.id, round.validationId));
      await database.db
        .update(validationRounds)
        .set({ status: "settled", settledAt: new Date() })
        .where(eq(validationRounds.id, round.roundId));

      const caller = taskOrchestrationRouter.createCaller(ctx(database.db, scaffold));
      await expect(caller.cancelValidation(cancelInput(scaffold, round))).rejects.toThrow(
        /is already settled/,
      );
      expect(
        (
          await database.db
            .select()
            .from(validationRounds)
            .where(eq(validationRounds.id, round.roundId))
        )[0]?.status,
      ).toBe("settled");
    } finally {
      await destroyTestDatabase(database.pglite);
    }
  });

  it("rejects foreign, replaced, and terminal witnesses without settling them", async () => {
    const database = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(database.db, {
        freezeGitExecution: true,
        taskStatus: "planning",
        requirePlanApproval: true,
      });
      const foreign = await scaffoldTask(database.db, {
        freezeGitExecution: true,
        taskStatus: "planning",
        requirePlanApproval: true,
      });
      const round = await livePlanRound(database.db, scaffold);
      const foreignRound = await livePlanRound(database.db, foreign);
      const caller = taskOrchestrationRouter.createCaller(ctx(database.db, scaffold));

      await expect(
        caller.cancelValidation({
          ...cancelInput(scaffold, round),
          roundId: foreignRound.roundId,
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });

      await database.db
        .update(plans)
        .set({ isCurrent: false, approvalStatus: "rejected" })
        .where(eq(plans.id, round.planId));
      await expect(caller.cancelValidation(cancelInput(scaffold, round))).rejects.toThrow(
        `Plan ${round.planId} is no longer current; its validation cannot be cancelled`,
      );

      await database.db
        .update(plans)
        .set({ isCurrent: true, approvalStatus: "pending" })
        .where(eq(plans.id, round.planId));
      await database.db
        .update(taskStates)
        .set({
          phase: "closed",
          outcome: "success",
          closureCause: "user",
          planGate: "none",
          finishedAt: new Date(),
        })
        .where(eq(taskStates.taskId, scaffold.taskId));
      await expect(caller.cancelValidation(cancelInput(scaffold, round))).rejects.toThrow(
        "Task is closed; nothing to cancel",
      );
      expect(
        (
          await database.db
            .select()
            .from(validationRounds)
            .where(eq(validationRounds.id, round.roundId))
        )[0]?.status,
      ).toBe("running");
    } finally {
      await destroyTestDatabase(database.pglite);
    }
  });

  it("does not let an authenticated outsider cancel a project round", async () => {
    const database = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(database.db, {
        freezeGitExecution: true,
        taskStatus: "planning",
        requirePlanApproval: true,
      });
      const outsider = await scaffoldTask(database.db);
      const round = await livePlanRound(database.db, scaffold);
      const caller = taskOrchestrationRouter.createCaller(ctx(database.db, outsider));

      await expect(caller.cancelValidation(cancelInput(scaffold, round))).rejects.toThrow();
      expect(
        (
          await database.db
            .select()
            .from(validationRounds)
            .where(eq(validationRounds.id, round.roundId))
        )[0]?.status,
      ).toBe("running");
    } finally {
      await destroyTestDatabase(database.pglite);
    }
  });
});
