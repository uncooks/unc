import { seedTaskOwners } from "../helpers/fixtures";
import { updateTaskPolicy } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { actionCredentials } from "../helpers/action-envelope";
import { resolveTaskState } from "@/server/task-state/resolve";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { beforeEach, describe, expect, it } from "vitest";

import {
  events,
  pendingAgentInputs,
  plans,
  resultAttempts,
  roles,
  taskEffects,
  taskStates,
  tasks,
  validationFindings,
  validationRounds,
  validations,
} from "@/server/db/schema";
import { installExactCurrentPlanSnapshot } from "../helpers/current-plan-snapshot";
import { openRound, settleRoundIfTerminal } from "@/server/engine/validation-rounds";
import { planPassesForTarget, requestValidation } from "@/server/engine/validation";
import { flushBackgroundWork } from "@/server/engine/background";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { createValidatorTopology, makeWorkerValidator, scaffoldTask } from "../helpers/fixtures";
import { seedSubmittedResultV2 } from "../helpers/result-fixtures";
import { loadTaskResultViews } from "@/server/engine/results/task-view";
import { seedValidationRound } from "../helpers/validation-v2-schema";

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
        token: "validation-watermark-test",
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

async function task(db: Database["db"], taskId: string) {
  return (await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1))[0];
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
      slug: `watermark-${siblingTaskId.slice(-10).toLowerCase()}`,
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

async function seedResultRound(
  db: Database["db"],
  scaffold: Scaffold,
  options: {
    automatic: boolean;
    status?: "running" | "settled";
    result?: Awaited<ReturnType<typeof seedSubmittedResultV2>>;
  },
) {
  const result = options.result ?? (await seedSubmittedResultV2(db, scaffold.taskId));
  return seedValidationRound(db, scaffold, {
    target: {
      targetKind: "result",
      resultId: result.resultId,
      attemptId: result.attemptId,
    },
    status: options.status,
    passes: [
      {
        kind: "result",
        status: options.status === "settled" ? "completed" : "running",
        requestedRoleId: scaffold.workerRoleId,
        requestedRoleSlug: "worker",
        purpose: "fresh",
        isReverification: false,
        requesterKind: options.automatic ? "system" : "user",
        automatic: options.automatic,
      },
    ],
  });
}

async function seedSourceTask(db: Database["db"], scaffold: Scaffold) {
  const sourceTaskId = ulid();
  await db.insert(tasks).values(
    withTaskExecutionPolicy({
      id: sourceTaskId,
      projectId: scaffold.projectId,
      number: 2,
      workflowId: scaffold.workflowId,
      slug: `watermark-source-${sourceTaskId.slice(-8).toLowerCase()}`,
      title: "Source task for a carried finding",
      content: "The replacement task owns this validation obligation.",
      deliveryCode: "required",
      resultRequirement: "required",
      requirePlanApproval: false,
      createdBy: scaffold.userId,
    }),
  );
  await seedTaskOwners(db);
  return sourceTaskId;
}

async function seedCarriedFinding(
  db: Database["db"],
  scaffold: Scaffold,
  sourceTaskId: string,
  input: { number: number; requesterKind: "goalie" | "user"; title: string },
) {
  const validationId = ulid();
  const findingId = ulid();
  await db.insert(validations).values({
    id: validationId,
    projectId: scaffold.projectId,
    number: input.number,
    taskId: sourceTaskId,
    kind: "result",
    status: "completed",
    result: "The source review found replacement work.",
    completedAt: new Date(),
    validatorAgentId: scaffold.worker?.id ?? null,
    validatorExecutionGeneration: 0,
    requestedRoleId: scaffold.workerRoleId,
    requestedRoleSlug: "dev",
    purpose: "fresh",
    isReverification: false,
    requesterKind: input.requesterKind,
    requesterTaskId: sourceTaskId,
    automatic: false,
    commandId: `watermark-validation-${String(input.number)}`,
  });
  await db.insert(validationFindings).values({
    id: findingId,
    projectId: scaffold.projectId,
    validationId,
    position: 0,
    severity: "MAJOR",
    title: input.title,
    status: "open",
    decision: "fix",
    decisionStatus: "none",
    lineageRootFindingId: findingId,
    carriedToTaskId: scaffold.taskId,
    updatedAt: new Date(),
    commandId: `watermark-finding-${String(input.number)}`,
  });
  return { validationId, findingId };
}

describe("validation effort watermark", () => {
  it("returns an approval-off Plan to user decision when effort off cancels its automatic round", async () => {
    const database = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(database.db, {
        freezeGitExecution: true,
        taskStatus: "planning",
        requirePlanApproval: false,
        coordinatorState: "idle",
      });
      await makeWorkerValidator(database.db, scaffold.workerRoleId);
      await database.db
        .update(tasks)
        .set({ validationEffort: "light" })
        .where(eq(tasks.id, scaffold.taskId));
      const planId = ulid();
      await installExactCurrentPlanSnapshot(database.db, {
        planId,
        taskId: scaffold.taskId,
        content: "Review this Plan before execution.",
      });
      const requested = await requestValidation(database.db, {
        taskId: scaffold.taskId,
        kind: "plan",
        automatic: true,
      });
      expect(await resolveTaskState(database.db, scaffold.taskId)).toMatchObject({
        phase: "plan",
        planGate: "validating",
      });
      const caller = taskOrchestrationRouter.createCaller(ctx(database.db, scaffold));
      await caller.setValidationEffort({
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        effort: "off",
      });
      expect(await resolveTaskState(database.db, scaffold.taskId)).toMatchObject({
        phase: "plan",
        planGate: "awaiting_user",
        activePlanValidationRoundId: null,
      });
      expect(
        (await database.db.select().from(plans).where(eq(plans.id, planId)))[0]?.approvalStatus,
      ).toBe("pending");
      expect(
        (
          await database.db
            .select()
            .from(validations)
            .where(eq(validations.id, requested.validationId))
        )[0]?.status,
      ).toBe("cancelled");
      const credentials = await actionCredentials(database.db, scaffold.taskId, "approve_plan");
      await caller.approvePlan({
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        ...credentials,
      });
      expect(await resolveTaskState(database.db, scaffold.taskId)).toMatchObject({
        phase: "execute",
      });
    } finally {
      await destroyTestDatabase(database.pglite);
    }
  });

  it("clears the Result round and marks standing unavailable when effort off cancels automatic validation", async () => {
    const database = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(database.db, {
        freezeGitExecution: true,
        taskStatus: "running",
      });
      await makeWorkerValidator(database.db, scaffold.workerRoleId);
      await database.db
        .update(tasks)
        .set({ validationEffort: "light" })
        .where(eq(tasks.id, scaffold.taskId));
      const result = await seedSubmittedResultV2(database.db, scaffold.taskId);
      const round = await openRound(database.db, {
        target: {
          kind: "result",
          taskId: scaffold.taskId,
          resultId: result.resultId,
          attemptId: result.attemptId,
        },
        requester: { kind: "system", validatorOwnerTaskId: scaffold.taskId },
        passes: [{ assignment: "Automatically validate the Result." }],
      });
      const requested = round.validations[0];
      if (!requested) throw new Error("Automatic Result pass missing");
      expect(
        (await resolveTaskState(database.db, scaffold.taskId))?.activeResultValidationRoundId,
      ).not.toBeNull();
      await taskOrchestrationRouter.createCaller(ctx(database.db, scaffold)).setValidationEffort({
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        effort: "off",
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
      expect(attempt).toMatchObject({
        state: "submitted",
        validationStanding: "unavailable",
      });
      // Turning automatic validation off records a member's cancellation.
      const facts = await database.db
        .select({ payload: events.payload })
        .from(events)
        .where(eq(events.taskId, scaffold.taskId));
      expect(facts.map((row) => row.payload)).toContainEqual(
        expect.objectContaining({ type: "ValidationUnavailable", cause: "member" }),
      );
      const views = await loadTaskResultViews(database.db, scaffold.taskId);
      expect(
        views.currentResult?.attempts.find((row) => row.id === result.attemptId)?.validation,
      ).toMatchObject({ status: "unavailable", cancelledByMember: true });
      expect(
        (
          await database.db
            .select()
            .from(validations)
            .where(eq(validations.id, requested.validationId))
        )[0]?.status,
      ).toBe("cancelled");
    } finally {
      await destroyTestDatabase(database.pglite);
    }
  });

  it("captures a project-wide cutoff for effort off and admits a later manual carried finding", async () => {
    const database = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(database.db, {
        freezeGitExecution: true,
        taskStatus: "running",
      });
      if (!scaffold.worker) throw new Error("watermark validator missing");
      await makeWorkerValidator(database.db, scaffold.workerRoleId);
      await database.db
        .update(tasks)
        .set({ validationEffort: "full" })
        .where(eq(tasks.id, scaffold.taskId));
      const result = await seedSubmittedResultV2(database.db, scaffold.taskId);
      await database.db.insert(validations).values({
        id: ulid(),
        projectId: scaffold.projectId,
        number: 10,
        taskId: scaffold.taskId,
        kind: "result",
        status: "completed",
        result: "A lower local validation.",
        completedAt: new Date(),
        requestedRoleId: scaffold.workerRoleId,
        requestedRoleSlug: "dev",
        purpose: "fresh",
        isReverification: false,
        requesterKind: "system",
        automatic: true,
      });
      const sourceTaskId = await seedSourceTask(database.db, scaffold);
      const carried = await seedCarriedFinding(database.db, scaffold, sourceTaskId, {
        number: 20,
        requesterKind: "goalie",
        title: "A carried finding above every local validation",
      });

      await taskOrchestrationRouter.createCaller(ctx(database.db, scaffold)).setValidationEffort({
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        effort: "off",
      });

      expect(await task(database.db, scaffold.taskId)).toMatchObject({
        validationEffort: "off",
        automaticReverificationCutoffValidationNumber: 20,
      });
      expect(
        await planPassesForTarget(database.db, {
          kind: "result",
          taskId: scaffold.taskId,
          resultId: result.resultId,
          attemptId: result.attemptId,
        }),
      ).toEqual([]);
      expect(
        (
          await database.db
            .select()
            .from(validationFindings)
            .where(eq(validationFindings.id, carried.findingId))
        )[0],
      ).toMatchObject({ status: "open", carriedToTaskId: scaffold.taskId });

      const manual = await seedCarriedFinding(database.db, scaffold, sourceTaskId, {
        number: 21,
        requesterKind: "user",
        title: "A later manual finding remains eligible",
      });
      const planned = await planPassesForTarget(database.db, {
        kind: "result",
        taskId: scaffold.taskId,
        resultId: result.resultId,
        attemptId: result.attemptId,
      });
      expect(planned).toHaveLength(1);
      expect(planned[0]).toMatchObject({
        purpose: "reverify",
        requester: { kind: "user", validatorOwnerTaskId: scaffold.taskId },
        lineageRootFindingIds: [manual.findingId],
      });
    } finally {
      await destroyTestDatabase(database.pglite);
    }
  });

  it("captures the same project-wide cutoff for standalone cancellation", async () => {
    const database = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(database.db, {
        freezeGitExecution: true,
        taskStatus: "running",
      });
      if (!scaffold.worker) throw new Error("watermark validator missing");
      await makeWorkerValidator(database.db, scaffold.workerRoleId);
      await database.db
        .update(tasks)
        .set({ validationEffort: "full" })
        .where(eq(tasks.id, scaffold.taskId));
      const result = await seedSubmittedResultV2(database.db, scaffold.taskId);
      const localRound = await seedResultRound(database.db, scaffold, {
        automatic: false,
        result,
      });
      const localPass = localRound.passes[0];
      if (!localPass) throw new Error("standalone cancellation pass missing");
      const sourceTaskId = await seedSourceTask(database.db, scaffold);
      await seedCarriedFinding(database.db, scaffold, sourceTaskId, {
        number: 20,
        requesterKind: "goalie",
        title: "A carried finding above the cancelled local round",
      });

      await taskOrchestrationRouter.createCaller(ctx(database.db, scaffold)).cancelValidation({
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        roundId: localRound.roundId,
        target: {
          targetKind: "result",
          resultId: result.resultId,
          attemptId: result.attemptId,
        },
        commandId: "cancel-with-project-wide-cutoff",
      });

      expect(localPass.number).toBeLessThan(20);
      expect(await task(database.db, scaffold.taskId)).toMatchObject({
        validationEffort: "off",
        automaticReverificationCutoffValidationNumber: 20,
      });
      expect(
        await planPassesForTarget(database.db, {
          kind: "result",
          taskId: scaffold.taskId,
          resultId: result.resultId,
          attemptId: result.attemptId,
        }),
      ).toEqual([]);

      const manual = await seedCarriedFinding(database.db, scaffold, sourceTaskId, {
        number: 21,
        requesterKind: "user",
        title: "A post-cancellation manual finding remains eligible",
      });
      const planned = await planPassesForTarget(database.db, {
        kind: "result",
        taskId: scaffold.taskId,
        resultId: result.resultId,
        attemptId: result.attemptId,
      });
      expect(planned).toHaveLength(1);
      expect(planned[0]?.purpose).toBe("reverify");
      expect(planned[0]?.requester).toMatchObject({
        kind: "user",
        validatorOwnerTaskId: scaffold.taskId,
      });
      expect(planned[0]?.lineageRootFindingIds).toEqual([manual.findingId]);
    } finally {
      await destroyTestDatabase(database.pglite);
    }
  });

  it("non-off to off captures the highest number and cancels only the automatic live round", async () => {
    const database = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(database.db, {
        freezeGitExecution: true,
        taskStatus: "planning",
      });
      await database.db
        .update(roles)
        .set({ isValidator: true })
        .where(eq(roles.id, scaffold.workerRoleId));
      await database.db
        .update(tasks)
        .set({ validationEffort: "full" })
        .where(eq(tasks.id, scaffold.taskId));
      const planId = ulid();
      await installExactCurrentPlanSnapshot(database.db, {
        planId,
        taskId: scaffold.taskId,
        content: "Automatic validation is cancelled.",
      });
      const automatic = await seedValidationRound(database.db, scaffold, {
        target: { targetKind: "plan", planId },
        passes: [
          {
            kind: "plan",
            status: "running",
            requestedRoleId: scaffold.workerRoleId,
            requestedRoleSlug: "worker",
            purpose: "fresh",
            isReverification: false,
            requesterKind: "system",
            automatic: true,
          },
        ],
      });
      await database.db
        .update(plans)
        .set({ approvalStatus: "approved" })
        .where(eq(plans.id, planId));
      await database.db
        .update(taskStates)
        .set({ phase: "execute", planGate: "none" })
        .where(eq(taskStates.taskId, scaffold.taskId));
      const result = await seedSubmittedResultV2(database.db, scaffold.taskId);
      const manual = await seedResultRound(database.db, scaffold, { automatic: false, result });
      const automaticPass = automatic.passes[0];
      const manualPass = manual.passes[0];
      if (!automaticPass || !manualPass) throw new Error("watermark passes missing");
      const projectWatermark = manualPass.number + 500;
      await seedSiblingProjectValidation(database.db, scaffold, projectWatermark);

      const caller = taskOrchestrationRouter.createCaller(ctx(database.db, scaffold));
      await caller.setValidationEffort({
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        effort: "off",
      });

      expect(await task(database.db, scaffold.taskId)).toMatchObject({
        validationEffort: "off",
        automaticReverificationCutoffValidationNumber: projectWatermark,
      });
      expect(
        (
          await database.db
            .select()
            .from(validationRounds)
            .where(eq(validationRounds.id, automatic.roundId))
        )[0]?.status,
      ).toBe("cancelled");
      expect(
        (
          await database.db.select().from(validations).where(eq(validations.id, automaticPass.id))
        )[0]?.status,
      ).toBe("cancelled");
      expect(
        (
          await database.db
            .select()
            .from(validationRounds)
            .where(eq(validationRounds.id, manual.roundId))
        )[0]?.status,
      ).toBe("running");
      expect(
        (await database.db.select().from(validations).where(eq(validations.id, manualPass.id)))[0]
          ?.status,
      ).toBe("running");
      await expect(
        settleRoundIfTerminal(database.db, {
          validationId: manualPass.id,
          status: "completed",
          summary: "The manual pass finishes after effort turns off.",
        }),
      ).resolves.toMatchObject({ settled: true });
      expect(
        (
          await database.db
            .select()
            .from(validationRounds)
            .where(eq(validationRounds.id, manual.roundId))
        )[0]?.status,
      ).toBe("settled");
    } finally {
      await destroyTestDatabase(database.pglite);
    }
  });

  it("off to off retains the cutoff after later allocation, while off to non-off clears it", async () => {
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
      const before = await seedResultRound(database.db, scaffold, {
        automatic: false,
        status: "settled",
        result,
      });
      const cutoff = before.passes[0]?.number;
      if (cutoff === undefined) throw new Error("cutoff pass missing");
      await database.db
        .update(tasks)
        .set({
          validationEffort: "off",
          automaticReverificationCutoffValidationNumber: cutoff,
        })
        .where(eq(tasks.id, scaffold.taskId));
      const after = await seedResultRound(database.db, scaffold, {
        automatic: false,
        status: "settled",
        result,
      });
      expect(after.passes[0]?.number).toBeGreaterThan(cutoff);
      const caller = taskOrchestrationRouter.createCaller(ctx(database.db, scaffold));

      await caller.setValidationEffort({
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        effort: "off",
      });
      expect(
        (await task(database.db, scaffold.taskId))?.automaticReverificationCutoffValidationNumber,
      ).toBe(cutoff);

      await caller.setValidationEffort({
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        effort: "light",
      });
      expect(await task(database.db, scaffold.taskId)).toMatchObject({
        validationEffort: "light",
        automaticReverificationCutoffValidationNumber: null,
      });
    } finally {
      await destroyTestDatabase(database.pglite);
    }
  });

  it("changing a goal child effort leaves the goal's per-workflow policy owned by the goal", async () => {
    const database = await createTestDatabase();
    try {
      const goal = await scaffoldTask(database.db, {
        freezeGitExecution: true,
        taskStatus: "running",
      });
      const child = await scaffoldTask(database.db, {
        freezeGitExecution: true,
        taskStatus: "running",
      });
      await updateTaskPolicy(database.db, goal.taskId, {
        kind: "goal",
        goalChildValidationEffort: { [child.workflowId]: "full" },
      });
      await updateTaskPolicy(database.db, child.taskId, {
        goalTaskId: goal.taskId,
        validationEffort: "light",
      });
      const caller = taskOrchestrationRouter.createCaller(ctx(database.db, child));

      await caller.setValidationEffort({
        projectId: child.projectId,
        taskId: child.taskId,
        effort: "off",
      });

      expect((await task(database.db, child.taskId))?.validationEffort).toBe("off");
      expect((await task(database.db, goal.taskId))?.goalChildValidationEffort).toEqual({
        [child.workflowId]: "full",
      });
    } finally {
      await destroyTestDatabase(database.pglite);
    }
  });

  it.each([{ action: "cancels the round" as const }, { action: "turns validation off" as const }])(
    "tells the goalie its child's Plan waits when a member $action",
    async ({ action }) => {
      const database = await createTestDatabase();
      const { db } = database;
      try {
        const goal = await scaffoldTask(db, {
          withWorker: false,
          taskStatus: "running",
          coordinatorState: "working",
        });
        await updateTaskPolicy(db, goal.taskId, { kind: "goal" });
        const child = await scaffoldTask(db, {
          accountId: goal.accountId,
          userId: goal.userId,
          taskNumber: 2,
          taskSlug: "member-cancelled-child",
          freezeGitExecution: true,
          taskStatus: "planning",
          requirePlanApproval: true,
          coordinatorState: "idle",
        });
        await updateTaskPolicy(db, child.taskId, {
          projectId: goal.projectId,
          goalTaskId: goal.taskId,
          relatedTaskId: goal.taskId,
          validationEffort: "light",
        });
        child.projectId = goal.projectId;
        const topology = await createValidatorTopology(db, child, {
          freezeExecution: true,
          count: 1,
        });
        const reviewer = topology.validators[0];
        if (!reviewer) throw new Error("reviewer missing");
        const planId = ulid();
        await installExactCurrentPlanSnapshot(db, {
          planId,
          taskId: child.taskId,
          content: "Review this child Plan before execution.",
        });
        const round = await openRound(db, {
          target: { kind: "plan", taskId: child.taskId, planId },
          requester: { kind: "system", validatorOwnerTaskId: child.taskId },
          passes: [
            {
              roleSlug: reviewer.roleName.toLowerCase().replace(/[^a-z0-9]+/g, "_"),
              assignment: "Automatically validate the Plan.",
            },
          ],
        });

        const caller = taskOrchestrationRouter.createCaller(ctx(db, child));
        if (action === "cancels the round")
          await caller.cancelValidation({
            projectId: child.projectId,
            taskId: child.taskId,
            roundId: round.roundId,
            target: { targetKind: "plan", planId },
            commandId: "member-cancels-child-plan",
          });
        else
          await caller.setValidationEffort({
            projectId: child.projectId,
            taskId: child.taskId,
            effort: "off",
          });
        await flushBackgroundWork();

        expect(await resolveTaskState(db, child.taskId)).toMatchObject({
          planGate: "awaiting_user",
          activePlanValidationRoundId: null,
        });
        const armed = await db
          .select({ target: taskEffects.target, state: taskEffects.state })
          .from(taskEffects)
          .where(eq(taskEffects.originKey, `goal_plan_review:${round.roundId}`));
        expect(armed).toEqual([{ target: goal.taskId, state: "succeeded" }]);
        const notices = await db
          .select({ notificationId: pendingAgentInputs.notificationId })
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, goal.coordinator.id));
        expect(notices).toEqual([{ notificationId: `goal-plan-review:${planId}` }]);
      } finally {
        await destroyTestDatabase(database.pglite);
      }
    },
  );
});
