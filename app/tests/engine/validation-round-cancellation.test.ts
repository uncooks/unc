import { normalizeValidatorRoleSlug } from "@/server/engine/validator-selection";
import { updateTaskPolicy } from "../helpers/fixtures";
import { and, asc, eq, inArray } from "drizzle-orm";
import { ulid } from "ulid";
import type { WebSocket } from "ws";
import { registerUiTaskSubscriber } from "@/server/ui/hub";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { resolveTaskState } from "@/server/task-state/resolve";
import { describe, expect, it } from "vitest";
import {
  agents,
  events,
  findingDecisions,
  ownerNotificationIntents,
  pendingAgentInputs,
  pendingInputCancellations,
  plans,
  runtimes,
  resultAttempts,
  taskEffects,
  taskResults,
  tasks,
  taskStates,
  todos,
  validationFindings,
  validationRounds,
  validations,
} from "@/server/db/schema";
import { openRound, settleRoundIfTerminal } from "@/server/engine/validation-rounds";
import { applyValidationCancellation } from "../helpers/validation-cancellation";
import { runValidationCancellation } from "../helpers/validation-cancellation";
import { sweepObsoleteValidationRounds } from "@/server/engine/validation-cancellation-repair";
import {
  dispatchValidationCancellationNotices,
  reportValidationCancellation,
} from "@/server/engine/validation-cancellation-notice";
import { withNotificationPublicationTransaction } from "@/server/notifications/notifications";
import { terminallyRemovePendingInputs } from "@/server/engine/pending-input-outbox";
import { commitResultSubmission } from "@/server/engine/results/submission";
import { installExactCurrentPlanSnapshot } from "../helpers/current-plan-snapshot";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { createValidatorTopology, scaffoldTask } from "../helpers/fixtures";
import { seedSubmittedResultV2 } from "../helpers/result-fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import {
  seedPendingDecisionFinding,
  seedSupersededPendingDecisionFinding,
  seedValidationFinding,
  seedValidationRound,
} from "../helpers/validation-v2-schema";

async function cancellationFixture() {
  const database = await createTestDatabase();
  const scaffold = await scaffoldTask(database.db);
  const topology = await createValidatorTopology(database.db, scaffold, {
    count: 2,
    executionGenerations: [7, 11],
  });
  const result = await seedSubmittedResultV2(database.db, scaffold.taskId);
  const runtime = await createTestRuntime(database.db, {
    accountId: scaffold.accountId,
  });
  await database.db
    .update(runtimes)
    .set({ status: "connected" })
    .where(eq(runtimes.id, runtime.runtimeId));
  for (const [index, validator] of topology.validators.entries()) {
    await database.db
      .update(agents)
      .set({
        runtimeId: runtime.runtimeId,
        state: "working",
        pid: 400 + index,
        sessionId: `cancel-session-${String(index)}`,
        promptSnapshot: `cancel prompt ${String(index)}`,
        promptSnapshotFingerprint: {
          version: 1,
          audience: "validator",
          agentConfig: { type: "claude", model: "opus", effort: null },
        },
        executionGeneration: validator.agent.executionGeneration,
        turnIncarnationId: `50000000-0000-4000-8000-0000000000${String(index + 10)}`,
      })
      .where(eq(agents.id, validator.agent.id));
  }
  const round = await seedValidationRound(database.db, scaffold, {
    target: {
      targetKind: "result",
      resultId: result.resultId,
      attemptId: result.attemptId,
    },
    passes: topology.validators.map((validator) => ({
      kind: "result" as const,
      status: "running" as const,
      validatorAgentId: validator.agent.id,
      validatorExecutionGeneration: validator.agent.executionGeneration,
      requestedRoleId: validator.roleId,
      requestedRoleSlug: validator.roleName,
      purpose: "fresh" as const,
      isReverification: false,
      requesterKind: "system" as const,
    })),
  });
  await database.db
    .update(validations)
    .set({ reservedRuntimeId: runtime.runtimeId })
    .where(
      inArray(
        validations.id,
        round.passes.map((pass) => pass.id),
      ),
    );
  return { ...database, scaffold, topology, result, round, runtime };
}

async function addAssignmentOwners(
  value: Awaited<ReturnType<typeof cancellationFixture>>,
): Promise<void> {
  for (const [index, pass] of value.round.passes.entries()) {
    const validator = value.topology.validators[index];
    if (!validator) throw new Error("validator fixture missing");
    const todoId = `cancel-assignment-${String(index)}`;
    await value.db.insert(todos).values({
      id: todoId,
      taskId: value.scaffold.taskId,
      seq: 100 + index,
      content: `Cancellation assignment ${String(index)}`,
      kind: "question",
      targetType: "agent",
      targetAgentId: validator.agent.id,
      completed: false,
    });
    await value.db
      .update(validations)
      .set({ assignmentTodoId: todoId })
      .where(eq(validations.id, pass.id));
    await value.db.insert(pendingAgentInputs).values({
      id: `cancel-input-${String(index)}`,
      taskId: value.scaffold.taskId,
      targetAgentId: validator.agent.id,
      payload: `Review pass ${String(index)}`,
      kind: "question",
      refId: todoId,
      notificationId: `validation:${pass.id}:assignment`,
    });
  }
}

async function addPendingOwnerNotice(
  value: Awaited<ReturnType<typeof cancellationFixture>>,
  findingId: string,
  decisionId: string,
  suffix: string,
): Promise<void> {
  const payload = {
    projectId: value.scaffold.projectId,
    taskId: value.scaffold.taskId,
    findingId,
    decisionId,
    decision: "needs_decision" as const,
    actorAgentId: value.scaffold.coordinator.id,
  };
  await value.db.insert(ownerNotificationIntents).values({
    id: `owner-intent-${suffix}`,
    ...payload,
    payload,
  });
  await value.db.insert(pendingAgentInputs).values({
    id: `owner-input-${suffix}`,
    taskId: value.scaffold.taskId,
    targetAgentId: value.scaffold.coordinator.id,
    payload: `Decide ${findingId}`,
    kind: "review_notice",
    refId: `finding-decision:${decisionId}`,
    notificationId: `finding-decision:${decisionId}`,
  });
}

async function findingRows(value: Awaited<ReturnType<typeof cancellationFixture>>, ids: string[]) {
  return value.db
    .select()
    .from(validationFindings)
    .where(inArray(validationFindings.id, ids))
    .orderBy(asc(validationFindings.id));
}

function cancellationTarget(value: Awaited<ReturnType<typeof cancellationFixture>>) {
  return {
    kind: "result" as const,
    taskId: value.scaffold.taskId,
    resultId: value.result.resultId,
    attemptId: value.result.attemptId,
  };
}

describe("validation round cancellation persistence", () => {
  it("reports an obsolete goalie round once to its requester, including its reason and target", async () => {
    const value = await cancellationFixture();
    try {
      const goal = await scaffoldTask(value.db, {
        accountId: value.scaffold.accountId,
        userId: value.scaffold.userId,
        taskNumber: 90,
        withWorker: false,
        coordinatorState: "working",
      });
      await updateTaskPolicy(value.db, goal.taskId, {
        kind: "goal",
        projectId: value.scaffold.projectId,
      });
      await updateTaskPolicy(value.db, value.scaffold.taskId, {
        goalTaskId: goal.taskId,
        relatedTaskId: goal.taskId,
      });
      await value.db
        .update(validations)
        .set({
          requesterKind: "goalie",
          requestedByAgentId: goal.coordinator.id,
          requesterTaskId: goal.taskId,
        })
        .where(eq(validations.roundId, value.round.roundId));
      await value.db
        .update(taskStates)
        .set({ phase: "execute", assessMode: "none" })
        .where(eq(taskStates.taskId, value.scaffold.taskId));
      expect(await sweepObsoleteValidationRounds(value.db)).toEqual({
        repairedRoundIds: [value.round.roundId],
      });
      const notificationId = `validation-round:${value.round.roundId}:settlement`;
      const [notice] = await value.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.notificationId, notificationId));
      expect(notice).toMatchObject({ targetAgentId: goal.coordinator.id, taskId: goal.taskId });
      expect(notice?.payload).toContain(value.round.roundId);
      expect(notice?.payload).toContain("target is no longer current");
      expect(notice?.payload).toContain("/result/");
      expect(
        (
          await value.db
            .select()
            .from(validationRounds)
            .where(eq(validationRounds.id, value.round.roundId))
        )[0]?.noticeSentAt,
      ).not.toBeNull();
      await value.db
        .delete(pendingAgentInputs)
        .where(eq(pendingAgentInputs.notificationId, notificationId));
      expect(await sweepObsoleteValidationRounds(value.db)).toEqual({ repairedRoundIds: [] });
      expect(
        await value.db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.notificationId, notificationId)),
      ).toHaveLength(0);
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });

  it("repairs an obsolete legacy Plan round exactly once", async () => {
    const database = await createTestDatabase();
    const scaffold = await scaffoldTask(database.db, { taskStatus: "planning" });
    const topology = await createValidatorTopology(database.db, scaffold, { count: 1 });
    const validator = topology.validators[0];
    if (!validator) throw new Error("legacy Plan validator missing");
    const planId = ulid();
    await installExactCurrentPlanSnapshot(database.db, {
      planId,
      taskId: scaffold.taskId,
      content: "Legacy Plan whose decision already committed.",
    });
    const round = await seedValidationRound(database.db, scaffold, {
      target: { targetKind: "plan", planId },
      passes: [
        {
          kind: "plan",
          status: "running",
          validatorAgentId: validator.agent.id,
          validatorExecutionGeneration: validator.agent.executionGeneration,
          requestedRoleId: validator.roleId,
          requestedRoleSlug: validator.roleName,
          purpose: "fresh",
          isReverification: false,
          requesterKind: "system",
        },
      ],
    });
    const pass = round.passes[0];
    if (!pass) throw new Error("legacy Plan pass missing");
    const todoId = "legacy-plan-assignment";
    await database.db.insert(todos).values({
      id: todoId,
      taskId: scaffold.taskId,
      seq: 91_001,
      content: "Review obsolete Plan",
      kind: "question",
      targetType: "agent",
      targetAgentId: validator.agent.id,
    });
    await database.db
      .update(validations)
      .set({ assignmentTodoId: todoId })
      .where(eq(validations.id, pass.id));
    await database.db.insert(pendingAgentInputs).values({
      id: "legacy-plan-input",
      taskId: scaffold.taskId,
      targetAgentId: validator.agent.id,
      payload: "Review obsolete Plan",
      kind: "question",
      refId: todoId,
      notificationId: `validation:${pass.id}:assignment`,
    });
    await database.db
      .update(plans)
      .set({ isCurrent: false, approvalStatus: "approved" })
      .where(eq(plans.id, planId));
    await database.db
      .update(taskStates)
      .set({ phase: "execute", planGate: "none" })
      .where(eq(taskStates.taskId, scaffold.taskId));

    try {
      await expect(sweepObsoleteValidationRounds(database.db)).resolves.toEqual({
        repairedRoundIds: [round.roundId],
      });
      await expect(sweepObsoleteValidationRounds(database.db)).resolves.toEqual({
        repairedRoundIds: [],
      });
      expect(
        (
          await database.db
            .select()
            .from(validationRounds)
            .where(eq(validationRounds.id, round.roundId))
        )[0],
      ).toMatchObject({ status: "cancelled" });
      expect(
        (await database.db.select().from(validations).where(eq(validations.id, pass.id)))[0],
      ).toMatchObject({ status: "cancelled" });
      expect((await database.db.select().from(todos).where(eq(todos.id, todoId)))[0]).toMatchObject(
        {
          completed: true,
        },
      );
      expect(
        await database.db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.id, "legacy-plan-input")),
      ).toHaveLength(0);
    } finally {
      await destroyTestDatabase(database.pglite);
    }
  });

  it("repairs an obsolete Result round after the invalidation fact already committed", async () => {
    const value = await cancellationFixture();
    try {
      await addAssignmentOwners(value);
      const invalidationFactId = ulid();
      await value.db.insert(events).values({
        id: invalidationFactId,
        taskId: value.scaffold.taskId,
        eventType: "ResultInvalidated",
        source: "system",
        dedupeKey: `legacy-result-invalidated:${value.result.attemptId}`,
        payload: {
          type: "ResultInvalidated",
          cycle: 1,
          resultId: value.result.resultId,
          attemptId: value.result.attemptId,
        },
      });
      await value.db
        .update(resultAttempts)
        .set({ state: "invalidated" })
        .where(eq(resultAttempts.id, value.result.attemptId));
      await value.db
        .update(taskStates)
        .set({ phase: "execute", assessMode: "none" })
        .where(eq(taskStates.taskId, value.scaffold.taskId));
      await updateTaskPolicy(value.db, value.scaffold.taskId, {
        deliveryCode: "not_required",
        resultRequirement: "required",
        validationEffort: "off",
      });

      await expect(sweepObsoleteValidationRounds(value.db)).resolves.toEqual({
        repairedRoundIds: [value.round.roundId],
      });
      await expect(sweepObsoleteValidationRounds(value.db)).resolves.toEqual({
        repairedRoundIds: [],
      });

      expect(
        (
          await value.db
            .select()
            .from(validationRounds)
            .where(eq(validationRounds.id, value.round.roundId))
        )[0],
      ).toMatchObject({
        status: "cancelled",
        settlementReason: "Validation cancelled because its target is no longer current.",
      });
      expect(
        await value.db
          .select({ status: validations.status, reservedRuntimeId: validations.reservedRuntimeId })
          .from(validations)
          .where(eq(validations.roundId, value.round.roundId)),
      ).toEqual([
        { status: "cancelled", reservedRuntimeId: null },
        { status: "cancelled", reservedRuntimeId: null },
      ]);
      expect(
        await value.db
          .select({ completed: todos.completed })
          .from(todos)
          .where(inArray(todos.id, ["cancel-assignment-0", "cancel-assignment-1"])),
      ).toEqual([{ completed: true }, { completed: true }]);
      expect(await value.db.select().from(pendingAgentInputs)).toMatchObject([
        {
          notificationId: `validation-round:${value.round.roundId}:settlement`,
          targetAgentId: value.scaffold.coordinator.id,
        },
      ]);
      expect(
        await value.db
          .select()
          .from(events)
          .where(eq(events.dedupeKey, `legacy-result-invalidated:${value.result.attemptId}`)),
      ).toHaveLength(1);

      const replacement = await commitResultSubmission(value.db, {
        taskId: value.scaffold.taskId,
        projectId: value.scaffold.projectId,
        coordinatorAgentId: value.scaffold.coordinator.id,
        executionGeneration: 0,
        expectedCycle: 1,
        request: {
          commandId: "replacement-after-legacy-round-repair",
          summary: "Fresh Result after cleanup",
          include: [],
        },
        repository: null,
      });
      expect(replacement.attemptId).not.toBe(value.result.attemptId);
      expect(
        (
          await value.db
            .select()
            .from(resultAttempts)
            .where(eq(resultAttempts.id, replacement.attemptId))
        )[0],
      ).toMatchObject({ state: "submitted", attemptNumber: 2 });
      expect(
        (
          await value.db.select().from(taskResults).where(eq(taskResults.id, value.result.resultId))
        )[0]?.currentAttemptId,
      ).toBe(replacement.attemptId);
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });

  it("uses target-wide finding closure when the target becomes obsolete", async () => {
    const value = await cancellationFixture();
    try {
      const validator = value.topology.validators[0];
      const activePass = value.round.passes[0];
      if (!validator || !activePass) throw new Error("validation fixture missing");
      const historical = await seedValidationRound(value.db, value.scaffold, {
        target: {
          targetKind: "result",
          resultId: value.result.resultId,
          attemptId: value.result.attemptId,
        },
        status: "settled",
        passes: [
          {
            kind: "result",
            status: "completed",
            validatorAgentId: validator.agent.id,
            validatorExecutionGeneration: validator.agent.executionGeneration,
            requestedRoleId: validator.roleId,
            requestedRoleSlug: validator.roleName,
            purpose: "fresh",
            isReverification: false,
            requesterKind: "system",
          },
        ],
      });
      const historicalPass = historical.passes[0];
      if (!historicalPass) throw new Error("historical pass missing");
      const oldFinding = await seedValidationFinding(value.db, value.scaffold, {
        validationId: historicalPass.id,
        title: "Finding on an earlier pass over the obsolete attempt",
      });
      const activeFinding = await seedValidationFinding(value.db, value.scaffold, {
        validationId: activePass.id,
        title: "Finding on the active pass over the obsolete attempt",
      });

      await runValidationCancellation(value.db, {
        roundId: value.round.roundId,
        target: cancellationTarget(value),
        policy: "obsolete_target_wide",
        reason: "The exact Result attempt became obsolete.",
      });

      expect(await findingRows(value, [oldFinding.findingId, activeFinding.findingId])).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: oldFinding.findingId,
            status: "closed",
            closedReason: "cancelled",
          }),
          expect.objectContaining({
            id: activeFinding.findingId,
            status: "closed",
            closedReason: "cancelled",
          }),
        ]),
      );
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });

  it("uses exact-round finding closure for a Plan decision", async () => {
    const database = await createTestDatabase();
    const scaffold = await scaffoldTask(database.db, { taskStatus: "planning" });
    const topology = await createValidatorTopology(database.db, scaffold, { count: 1 });
    const validator = topology.validators[0];
    if (!validator) throw new Error("validator fixture missing");
    const planId = ulid();
    await installExactCurrentPlanSnapshot(database.db, {
      planId,
      taskId: scaffold.taskId,
      content: "Review this exact Plan revision.",
    });
    const passInput = {
      kind: "plan" as const,
      validatorAgentId: validator.agent.id,
      validatorExecutionGeneration: validator.agent.executionGeneration,
      requestedRoleId: validator.roleId,
      requestedRoleSlug: validator.roleName,
      purpose: "fresh" as const,
      isReverification: false,
      requesterKind: "system" as const,
    };
    const historical = await seedValidationRound(database.db, scaffold, {
      target: { targetKind: "plan", planId },
      status: "settled",
      passes: [{ ...passInput, status: "completed" }],
    });
    const active = await seedValidationRound(database.db, scaffold, {
      target: { targetKind: "plan", planId },
      passes: [{ ...passInput, status: "running" }],
    });
    const historicalPass = historical.passes[0];
    const activePass = active.passes[0];
    if (!historicalPass || !activePass) throw new Error("Plan pass fixture missing");
    const oldFinding = await seedValidationFinding(database.db, scaffold, {
      validationId: historicalPass.id,
      title: "Finding from a different Plan round",
    });
    const activeFinding = await seedValidationFinding(database.db, scaffold, {
      validationId: activePass.id,
      title: "Finding in the decided Plan round",
    });

    try {
      await runValidationCancellation(database.db, {
        roundId: active.roundId,
        target: { kind: "plan", taskId: scaffold.taskId, planId },
        policy: "plan_decision_exact_round",
        reason: "The current Plan was decided.",
      });

      expect(
        (
          await database.db
            .select()
            .from(validationFindings)
            .where(eq(validationFindings.id, activeFinding.findingId))
        )[0],
      ).toMatchObject({ status: "closed", closedReason: "cancelled" });
      expect(
        (
          await database.db
            .select()
            .from(validationFindings)
            .where(eq(validationFindings.id, oldFinding.findingId))
        )[0],
      ).toMatchObject({ status: "open", closedReason: null });
    } finally {
      await destroyTestDatabase(database.pglite);
    }
  });

  it("closes direct and assigned re-verification findings from every pass while preserving unrelated owners", async () => {
    const value = await cancellationFixture();
    try {
      await addAssignmentOwners(value);
      const firstPass = value.round.passes[0];
      const secondPass = value.round.passes[1];
      const firstValidator = value.topology.validators[0];
      const secondValidator = value.topology.validators[1];
      if (!firstPass || !secondPass || !firstValidator || !secondValidator) {
        throw new Error("multi-pass fixture missing");
      }
      const direct = await seedPendingDecisionFinding(value.db, value.scaffold, {
        validationId: firstPass.id,
        validatorAgentId: firstValidator.agent.id,
        title: "Direct finding in the cancelled round",
        proposal: "Pick a contract",
      });
      const secondDirect = await seedValidationFinding(value.db, value.scaffold, {
        validationId: secondPass.id,
        title: "Finding from the other pass",
        decision: "fix",
      });
      const historical = await seedValidationRound(value.db, value.scaffold, {
        target: {
          targetKind: "result",
          resultId: value.result.resultId,
          attemptId: value.result.attemptId,
        },
        status: "settled",
        passes: [
          {
            kind: "result",
            status: "completed",
            validatorAgentId: firstValidator.agent.id,
            validatorExecutionGeneration: firstValidator.agent.executionGeneration,
            requestedRoleId: firstValidator.roleId,
            requestedRoleSlug: firstValidator.roleName,
            purpose: "fresh",
            isReverification: false,
            requesterKind: "system",
          },
        ],
      });
      const historicalPass = historical.passes[0];
      if (!historicalPass) throw new Error("historical pass missing");
      const assigned = await seedPendingDecisionFinding(value.db, value.scaffold, {
        validationId: historicalPass.id,
        validatorAgentId: firstValidator.agent.id,
        title: "Older finding assigned to the cancelled pass",
      });
      await value.db
        .update(validationFindings)
        .set({ reverifyValidationId: secondPass.id })
        .where(eq(validationFindings.id, assigned.findingId));
      const unrelated = await seedPendingDecisionFinding(value.db, value.scaffold, {
        validationId: historicalPass.id,
        validatorAgentId: firstValidator.agent.id,
        title: "Older unassigned finding",
      });
      const directDecisionId = direct.decisionIds[0];
      const assignedDecisionId = assigned.decisionIds[0];
      const unrelatedDecisionId = unrelated.decisionIds[0];
      if (!directDecisionId || !assignedDecisionId || !unrelatedDecisionId) {
        throw new Error("decision fixture missing");
      }
      await addPendingOwnerNotice(value, direct.findingId, directDecisionId, "direct");
      await addPendingOwnerNotice(value, assigned.findingId, assignedDecisionId, "assigned");
      await addPendingOwnerNotice(value, unrelated.findingId, unrelatedDecisionId, "unrelated");
      await value.db.insert(pendingAgentInputs).values({
        id: "unrelated-input",
        taskId: value.scaffold.taskId,
        targetAgentId: value.scaffold.coordinator.id,
        payload: "Keep this question",
        kind: "question",
        notificationId: "unrelated-input",
      });
      const [unrelatedBefore] = await findingRows(value, [unrelated.findingId]);
      const [unrelatedIntentBefore] = await value.db
        .select()
        .from(ownerNotificationIntents)
        .where(eq(ownerNotificationIntents.findingId, unrelated.findingId));
      const [unrelatedInputBefore] = await value.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.id, "unrelated-input"));

      await runValidationCancellation(value.db, {
        roundId: value.round.roundId,
        target: cancellationTarget(value),
        policy: "standalone_exact_round",
        reason: "The displayed validation was cancelled.",
        replay: { commandId: "cancel-exact-round", requestHash: "a".repeat(64) },
      });

      expect(
        await value.db
          .select({
            id: validations.id,
            status: validations.status,
            result: validations.result,
            reservedRuntimeId: validations.reservedRuntimeId,
          })
          .from(validations)
          .where(inArray(validations.id, [firstPass.id, secondPass.id]))
          .orderBy(asc(validations.id)),
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: firstPass.id,
            status: "cancelled",
            result: "The displayed validation was cancelled.",
            reservedRuntimeId: null,
          }),
          expect.objectContaining({
            id: secondPass.id,
            status: "cancelled",
            result: "The displayed validation was cancelled.",
            reservedRuntimeId: null,
          }),
        ]),
      );
      expect(
        await value.db
          .select({ completed: todos.completed, resolution: todos.resolution })
          .from(todos)
          .where(inArray(todos.id, ["cancel-assignment-0", "cancel-assignment-1"])),
      ).toEqual([
        { completed: true, resolution: "The displayed validation was cancelled." },
        { completed: true, resolution: "The displayed validation was cancelled." },
      ]);

      const cancelledAgents = await value.db
        .select()
        .from(agents)
        .where(
          inArray(
            agents.id,
            value.topology.validators.map((validator) => validator.agent.id),
          ),
        )
        .orderBy(asc(agents.id));
      for (const agent of cancelledAgents) {
        expect(agent).toMatchObject({
          runtimeId: value.runtime.runtimeId,
          validatorRecycleToken: `validator:${String(agent.id)}:recycle:${String(agent.executionGeneration)}`,
          validatorRecycleStopConfirmedAt: null,
        });
      }
      const stopEffects = await value.db
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, value.scaffold.taskId),
            eq(taskEffects.effectKind, "runtime_stop"),
          ),
        );
      expect(stopEffects).toHaveLength(2);
      for (const effect of stopEffects) {
        const agent = cancelledAgents.find((candidate) => String(candidate.id) === effect.agentId);
        expect(agent).toBeDefined();
        expect(effect).toMatchObject({
          effectKind: "runtime_stop",
          state: "pending",
          runtimeId: value.runtime.runtimeId,
          agentId: String(agent?.id),
          executionGeneration: agent?.executionGeneration,
          spawnIncarnationId: agent?.turnIncarnationId,
          payload: {
            reason: "The displayed validation was cancelled.",
            validatorRecycleToken: agent?.validatorRecycleToken,
          },
        });
      }

      expect(
        await findingRows(value, [direct.findingId, secondDirect.findingId, assigned.findingId]),
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: direct.findingId,
            status: "closed",
            closedReason: "cancelled",
            decisionStatus: "resolved",
          }),
          expect.objectContaining({
            id: secondDirect.findingId,
            status: "closed",
            closedReason: "cancelled",
          }),
          expect.objectContaining({
            id: assigned.findingId,
            status: "closed",
            closedReason: "cancelled",
            decisionStatus: "resolved",
          }),
        ]),
      );
      expect((await findingRows(value, [unrelated.findingId]))[0]).toEqual(unrelatedBefore);

      const intents = await value.db
        .select()
        .from(ownerNotificationIntents)
        .orderBy(asc(ownerNotificationIntents.id));
      expect(intents.find((row) => row.findingId === direct.findingId)?.consumedAt).not.toBeNull();
      expect(
        intents.find((row) => row.findingId === assigned.findingId)?.consumedAt,
      ).not.toBeNull();
      expect(intents.find((row) => row.findingId === unrelated.findingId)).toEqual(
        unrelatedIntentBefore,
      );
      expect(
        (await value.db.select().from(pendingAgentInputs)).map((row) => row.id).sort(),
      ).toEqual(
        [
          "owner-input-unrelated",
          "unrelated-input",
          `validation-round:${value.round.roundId}:settlement`,
        ].sort(),
      );
      expect(
        (
          await value.db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.id, "unrelated-input"))
        )[0],
      ).toEqual(unrelatedInputBefore);
      expect(
        await value.db
          .select()
          .from(findingDecisions)
          .where(inArray(findingDecisions.id, [directDecisionId, assignedDecisionId])),
      ).toHaveLength(2);
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });

  it("resolves the lineage root and exact owner prompt when cancelling a re-verification successor", async () => {
    const value = await cancellationFixture();
    try {
      const reverifyPass = value.round.passes[0];
      const validator = value.topology.validators[0];
      if (!reverifyPass || !validator) throw new Error("re-verification fixture missing");
      const historical = await seedValidationRound(value.db, value.scaffold, {
        target: {
          targetKind: "result",
          resultId: value.result.resultId,
          attemptId: value.result.attemptId,
        },
        status: "settled",
        passes: [
          {
            kind: "result",
            status: "completed",
            validatorAgentId: validator.agent.id,
            validatorExecutionGeneration: validator.agent.executionGeneration,
            requestedRoleId: validator.roleId,
            requestedRoleSlug: validator.roleName,
            purpose: "fresh",
            isReverification: false,
            requesterKind: "system",
          },
        ],
      });
      const historicalPass = historical.passes[0];
      if (!historicalPass) throw new Error("historical pass missing");
      const lineage = await seedSupersededPendingDecisionFinding(value.db, value.scaffold, {
        originalValidationId: historicalPass.id,
        successorValidationId: reverifyPass.id,
        validatorAgentId: validator.agent.id,
        title: "Successor waiting on the owner",
        proposal: "Choose the supported behavior.",
      });
      // The lineage root carries the coordinator's escalation the owner still owes.
      const successorDecision = { id: lineage.decisionId };
      // Cancellation also drains an existing standalone owner intent.
      const intentPayload = {
        projectId: value.scaffold.projectId,
        taskId: value.scaffold.taskId,
        findingId: lineage.successorFindingId,
        decisionId: successorDecision.id,
        decision: "needs_decision" as const,
        actorAgentId: value.scaffold.coordinator.id,
      };
      await value.db.insert(ownerNotificationIntents).values({
        id: "successor-owner-intent",
        ...intentPayload,
        payload: intentPayload,
      });
      await value.db.insert(pendingAgentInputs).values({
        id: "owner-input-successor",
        taskId: value.scaffold.taskId,
        targetAgentId: value.scaffold.coordinator.id,
        payload: `Decide ${lineage.successorFindingId}`,
        kind: "review_notice",
        refId: `finding-decision:${successorDecision.id}`,
        notificationId: `finding-decision:${successorDecision.id}`,
      });

      const unrelated = await seedPendingDecisionFinding(value.db, value.scaffold, {
        validationId: historicalPass.id,
        validatorAgentId: validator.agent.id,
        title: "Unrelated owner decision",
      });
      const unrelatedDecisionId = unrelated.decisionIds[0];
      if (!unrelatedDecisionId) throw new Error("unrelated decision missing");
      await addPendingOwnerNotice(
        value,
        unrelated.findingId,
        unrelatedDecisionId,
        "successor-unrelated",
      );
      await value.db.insert(pendingAgentInputs).values({
        id: "successor-unrelated-input",
        taskId: value.scaffold.taskId,
        targetAgentId: value.scaffold.coordinator.id,
        payload: "Preserve this unrelated input",
        kind: "question",
        notificationId: "successor-unrelated-input",
      });

      await runValidationCancellation(value.db, {
        roundId: value.round.roundId,
        target: cancellationTarget(value),
        policy: "standalone_exact_round",
        reason: "Cancel the exact re-verification round.",
        replay: { commandId: "cancel-successor-lineage", requestHash: "d".repeat(64) },
      });

      const findings = await findingRows(value, [
        lineage.lineageRootFindingId,
        lineage.successorFindingId,
        unrelated.findingId,
      ]);
      expect(findings.find((row) => row.id === lineage.successorFindingId)).toMatchObject({
        status: "closed",
        closedReason: "cancelled",
      });
      expect(findings.find((row) => row.id === lineage.lineageRootFindingId)).toMatchObject({
        status: "closed",
        closedReason: "superseded",
        decisionStatus: "resolved",
      });
      expect(findings.find((row) => row.id === unrelated.findingId)).toMatchObject({
        status: "open",
        decisionStatus: "pending",
      });
      const intents = await value.db.select().from(ownerNotificationIntents);
      expect(
        intents.find((intent) => intent.findingId === lineage.successorFindingId)?.consumedAt,
      ).not.toBeNull();
      expect(
        intents.find((intent) => intent.findingId === unrelated.findingId)?.consumedAt,
      ).toBeNull();
      expect(
        await value.db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.notificationId, `finding-decision:${successorDecision.id}`)),
      ).toHaveLength(0);
      expect((await value.db.select().from(pendingAgentInputs)).map((input) => input.id)).toEqual(
        expect.arrayContaining(["owner-input-successor-unrelated", "successor-unrelated-input"]),
      );
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });

  it("replays cancellation without changing closed timestamps or duplicating stop and settlement effects", async () => {
    const value = await cancellationFixture();
    try {
      await addAssignmentOwners(value);
      const pass = value.round.passes[0];
      if (!pass) throw new Error("pass fixture missing");
      const finding = await seedValidationFinding(value.db, value.scaffold, {
        validationId: pass.id,
        title: "Close once",
      });

      await runValidationCancellation(value.db, {
        roundId: value.round.roundId,
        target: cancellationTarget(value),
        policy: "standalone_exact_round",
        reason: "Cancel once",
        replay: { commandId: "standalone-cancel-command", requestHash: "a".repeat(64) },
      });
      const [first] = await findingRows(value, [finding.findingId]);
      const firstEffects = await value.db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.taskId, value.scaffold.taskId));
      const firstInputs = await value.db.select().from(pendingAgentInputs);

      await runValidationCancellation(value.db, {
        roundId: value.round.roundId,
        target: cancellationTarget(value),
        policy: "standalone_exact_round",
        reason: "Cancel once",
        replay: { commandId: "standalone-cancel-command", requestHash: "a".repeat(64) },
      });

      const [replayed] = await findingRows(value, [finding.findingId]);
      expect(replayed?.closedAt).toEqual(first?.closedAt);
      expect(replayed?.updatedAt).toEqual(first?.updatedAt);
      expect(await value.db.select().from(taskEffects)).toHaveLength(firstEffects.length);
      expect(await value.db.select().from(pendingAgentInputs)).toHaveLength(firstInputs.length);
      await expect(
        runValidationCancellation(value.db, {
          roundId: value.round.roundId,
          target: cancellationTarget(value),
          policy: "standalone_exact_round",
          reason: "A changed cancellation request",
          replay: { commandId: "standalone-cancel-command", requestHash: "b".repeat(64) },
        }),
      ).rejects.toThrow(/conflict/);
      await expect(
        runValidationCancellation(value.db, {
          roundId: value.round.roundId,
          target: cancellationTarget(value),
          policy: "standalone_exact_round",
          reason: "Cancel once",
          replay: { commandId: "different-cancel-command", requestHash: "a".repeat(64) },
        }),
      ).rejects.toThrow(/stale|terminal|conflict/);
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });

  it("binds a replacement round to fresh instances while the cancelled ones recycle", async () => {
    const value = await cancellationFixture();
    try {
      await runValidationCancellation(value.db, {
        roundId: value.round.roundId,
        target: cancellationTarget(value),
        policy: "standalone_exact_round",
        reason: "Start the replacement validators in fresh sessions.",
        replay: { commandId: "cancel-before-replacement", requestHash: "a".repeat(64) },
      });
      // An idle runtime is placeable: the new instances' assignments wake it.
      await value.db
        .update(runtimes)
        .set({
          status: "idle",
          availableAdapters: [
            {
              id: "claude",
              name: "Claude",
              models: [
                { efforts: [], id: "opus" },
                { efforts: [], id: "sonnet" },
              ],
            },
          ],
        })
        .where(eq(runtimes.id, value.runtime.runtimeId));
      await value.db
        .update(tasks)
        .set({ runtimeId: value.runtime.runtimeId })
        .where(eq(tasks.id, value.scaffold.taskId));

      const replacement = await openRound(value.db, {
        target: {
          kind: "result",
          taskId: value.scaffold.taskId,
          resultId: value.result.resultId,
          attemptId: value.result.attemptId,
        },
        requester: { kind: "system", validatorOwnerTaskId: value.scaffold.taskId },
        passes: value.topology.validators.map((validator) => ({
          roleSlug: validator.roleName.toLowerCase().replaceAll(" ", "_"),
          assignment: `Re-review as ${validator.roleName}`,
        })),
      });

      const passes = await value.db
        .select()
        .from(validations)
        .where(eq(validations.roundId, replacement.roundId));
      expect(passes).toHaveLength(2);
      const cancelledIds = new Set(
        value.topology.validators.map((validator) => validator.agent.id),
      );
      for (const pass of passes) {
        expect(pass.status).toBe("running");
        expect(cancelledIds.has(pass.validatorAgentId ?? -1)).toBe(false);
      }
      const minted = await value.db
        .select()
        .from(agents)
        .where(
          inArray(
            agents.id,
            passes.map((pass) => pass.validatorAgentId ?? -1),
          ),
        );
      expect(minted.map((agent) => agent.wireName).toSorted()).toEqual(
        value.topology.validators
          .map((validator) => `${normalizeValidatorRoleSlug(validator.roleName)}_2`)
          .toSorted(),
      );
      expect(minted.every((agent) => agent.sessionId === null)).toBe(true);
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });

  it("leaves a completed finding owner's armed recycle alone when a sibling is cancelled", async () => {
    const value = await cancellationFixture();
    try {
      const completedPass = value.round.passes[0];
      const livePass = value.round.passes[1];
      const completedValidator = value.topology.validators[0]?.agent;
      if (!completedPass || !livePass || !completedValidator) {
        throw new Error("completion race fixture missing");
      }
      const finding = await seedPendingDecisionFinding(value.db, value.scaffold, {
        validationId: completedPass.id,
        validatorAgentId: completedValidator.id,
        title: "Finding that parked the completed validator",
        proposal: "Choose the safe completion-race behavior.",
      });
      const decisionId = finding.decisionIds[0];
      if (!decisionId) throw new Error("completed finding decision missing");
      await addPendingOwnerNotice(value, finding.findingId, decisionId, "completed-pass");
      await settleRoundIfTerminal(value.db, {
        validationId: completedPass.id,
        status: "completed",
        summary: "Reported one finding before the sibling finished.",
      });
      const recycleToken = `validator:${String(completedValidator.id)}:recycle:${String(completedValidator.executionGeneration)}`;
      await value.db
        .update(agents)
        .set({
          validatorRecycleToken: recycleToken,
          validatorRecycleStopConfirmedAt: null,
        })
        .where(eq(agents.id, completedValidator.id));

      await runValidationCancellation(value.db, {
        roundId: value.round.roundId,
        target: cancellationTarget(value),
        policy: "standalone_exact_round",
        reason: "Cancel after one pass completed.",
        replay: { commandId: "cancel-completion-race", requestHash: "a".repeat(64) },
      });

      expect(
        (await value.db.select().from(validations).where(eq(validations.id, completedPass.id)))[0],
      ).toMatchObject({
        status: "completed",
        result: "Reported one finding before the sibling finished.",
      });
      expect(
        (await value.db.select().from(validations).where(eq(validations.id, livePass.id)))[0],
      ).toMatchObject({ status: "cancelled", result: "Cancel after one pass completed." });
      expect((await findingRows(value, [finding.findingId]))[0]).toMatchObject({
        status: "closed",
        closedReason: "cancelled",
        decisionStatus: "resolved",
      });
      expect(
        (
          await value.db
            .select()
            .from(ownerNotificationIntents)
            .where(eq(ownerNotificationIntents.findingId, finding.findingId))
        )[0]?.consumedAt,
      ).not.toBeNull();
      expect(
        await value.db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.notificationId, `finding-decision:${decisionId}`)),
      ).toHaveLength(0);
      expect(
        (await value.db.select().from(agents).where(eq(agents.id, completedValidator.id)))[0],
      ).toMatchObject({
        validatorRecycleToken: recycleToken,
        validatorRecycleStopConfirmedAt: null,
        executionGeneration: completedValidator.executionGeneration,
      });
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });

  it("cannot revive cancelled owners when a stale completion arrives", async () => {
    const value = await cancellationFixture();
    try {
      await addAssignmentOwners(value);
      const pass = value.round.passes[0];
      if (!pass) throw new Error("pass fixture missing");
      const finding = await seedValidationFinding(value.db, value.scaffold, {
        validationId: pass.id,
        title: "Cancellation wins",
      });

      await runValidationCancellation(value.db, {
        roundId: value.round.roundId,
        target: cancellationTarget(value),
        policy: "standalone_exact_round",
        reason: "Cancellation wins",
        replay: { commandId: "cancel-wins", requestHash: "a".repeat(64) },
      });
      await expect(
        settleRoundIfTerminal(value.db, {
          validationId: pass.id,
          status: "completed",
          summary: "Late clean completion",
        }),
      ).rejects.toThrow(/already cancelled/);

      expect(
        (await value.db.select().from(validations).where(eq(validations.id, pass.id)))[0],
      ).toMatchObject({
        status: "cancelled",
        result: "Cancellation wins",
      });
      expect(
        (
          await value.db
            .select()
            .from(validationRounds)
            .where(eq(validationRounds.id, value.round.roundId))
        )[0],
      ).toMatchObject({ status: "cancelled", settlementReason: "Cancellation wins" });
      expect((await findingRows(value, [finding.findingId]))[0]).toMatchObject({
        status: "closed",
        closedReason: "cancelled",
      });
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });
});

/**
 * A settlement notice whose recipient task already closed with a
 * success/abandoned outcome resolves at its producer, since that close removed
 * the recipient's pending inputs and nothing would ever send it.
 */
describe("validation cancellation notice to a closed recipient", () => {
  type Value = Awaited<ReturnType<typeof cancellationFixture>>;
  const noticeId = (value: Value) => `validation-round:${value.round.roundId}:settlement`;

  /** Cancel the round in a transaction that arms its notice effect without dispatching it. */
  async function cancelWithoutDispatch(value: Value): Promise<void> {
    await withNotificationPublicationTransaction(value.db, (tx) =>
      applyValidationCancellation(tx, {
        roundId: value.round.roundId,
        target: cancellationTarget(value),
        policy: "standalone_exact_round",
        reason: "Result accepted",
        replay: { commandId: `cancel-${value.round.roundId}`, requestHash: "c".repeat(64) },
      }),
    );
  }

  async function close(value: Value, taskId: string, outcome: "success" | "abandoned" | "error") {
    await value.db
      .update(taskStates)
      .set({
        phase: "closed",
        outcome,
        closureCause: outcome === "error" ? "runtime" : "user",
        finishedAt: new Date(),
      })
      .where(eq(taskStates.taskId, taskId));
  }

  async function noticeState(value: Value) {
    const [round] = await value.db
      .select({ noticeSentAt: validationRounds.noticeSentAt })
      .from(validationRounds)
      .where(eq(validationRounds.id, value.round.roundId));
    const notices = await value.db
      .select({ taskId: pendingAgentInputs.taskId, target: pendingAgentInputs.targetAgentId })
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.notificationId, noticeId(value)));
    const effects = await value.db
      .select({ state: taskEffects.state })
      .from(taskEffects)
      .where(
        and(eq(taskEffects.taskId, value.scaffold.taskId), eq(taskEffects.effectKind, "db_repair")),
      );
    return { sent: round?.noticeSentAt != null, notices, effects: effects.map((e) => e.state) };
  }

  it.each(["success", "abandoned"] as const)(
    "resolves the armed notice without a pending input when the task closed %s first",
    async (outcome) => {
      const value = await cancellationFixture();
      try {
        await cancelWithoutDispatch(value);
        await close(value, value.scaffold.taskId, outcome);
        await dispatchValidationCancellationNotices(value.db, value.scaffold.taskId);
        expect(await noticeState(value)).toEqual({
          sent: true,
          notices: [],
          effects: ["succeeded"],
        });
      } finally {
        await destroyTestDatabase(value.pglite);
      }
    },
  );

  it.each(["completed", "cancelled"] as const)(
    "a close %s with a running round commits and queues no settlement input",
    async (status) => {
      const value = await cancellationFixture();
      try {
        const state = await resolveTaskState(value.db, value.scaffold.taskId);
        if (!state) throw new Error("task lifecycle state missing");
        await claimTaskCloseTransition(value.db, value.scaffold.taskId, {
          status,
          cause: "user",
          commandId: `close-running-round:${status}`,
          ingress: "browser",
          expectedRevision: state.revision,
        });
        expect(await resolveTaskState(value.db, value.scaffold.taskId)).toMatchObject({
          phase: "closed",
        });
        const [round] = await value.db
          .select({ status: validationRounds.status })
          .from(validationRounds)
          .where(eq(validationRounds.id, value.round.roundId));
        expect(round?.status).toBe("cancelled");
        expect(
          await value.db
            .select({ id: pendingAgentInputs.id })
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.taskId, value.scaffold.taskId)),
        ).toEqual([]);
      } finally {
        await destroyTestDatabase(value.pglite);
      }
    },
  );

  it("keeps the notice for a task closed with error, whose close retains inputs", async () => {
    const value = await cancellationFixture();
    try {
      await cancelWithoutDispatch(value);
      await close(value, value.scaffold.taskId, "error");
      await dispatchValidationCancellationNotices(value.db, value.scaffold.taskId);
      expect(await noticeState(value)).toEqual({
        sent: true,
        notices: [{ taskId: value.scaffold.taskId, target: value.scaffold.coordinator.id }],
        effects: ["succeeded"],
      });
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });

  it("delivers to the live coordinator of an open task", async () => {
    const value = await cancellationFixture();
    try {
      await cancelWithoutDispatch(value);
      await dispatchValidationCancellationNotices(value.db, value.scaffold.taskId);
      expect(await noticeState(value)).toEqual({
        sent: true,
        notices: [{ taskId: value.scaffold.taskId, target: value.scaffold.coordinator.id }],
        effects: ["succeeded"],
      });
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });

  it("resolves a closed success task without a coordinator and refuses an open one", async () => {
    const value = await cancellationFixture();
    try {
      await cancelWithoutDispatch(value);
      await value.db
        .update(tasks)
        .set({ workflowId: null })
        .where(eq(tasks.id, value.scaffold.taskId));
      const identity = { roundId: value.round.roundId, standalone: true };
      await expect(
        reportValidationCancellation(value.db, value.scaffold.taskId, identity),
      ).rejects.toThrow(/delivery owner missing/);
      await close(value, value.scaffold.taskId, "success");
      await reportValidationCancellation(value.db, value.scaffold.taskId, identity);
      expect(await noticeState(value)).toMatchObject({ sent: true, notices: [] });
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });

  it("delivers a goalie-owned round to the live goal after the child closed", async () => {
    const value = await cancellationFixture();
    try {
      const goal = await scaffoldTask(value.db, {
        accountId: value.scaffold.accountId,
        userId: value.scaffold.userId,
        taskNumber: 91,
        withWorker: false,
        coordinatorState: "working",
      });
      await updateTaskPolicy(value.db, goal.taskId, {
        kind: "goal",
        projectId: value.scaffold.projectId,
      });
      await updateTaskPolicy(value.db, value.scaffold.taskId, {
        goalTaskId: goal.taskId,
        relatedTaskId: goal.taskId,
      });
      await value.db
        .update(validations)
        .set({
          requesterKind: "goalie",
          requestedByAgentId: goal.coordinator.id,
          requesterTaskId: goal.taskId,
        })
        .where(eq(validations.roundId, value.round.roundId));
      await cancelWithoutDispatch(value);
      await close(value, value.scaffold.taskId, "success");
      const messages: string[] = [];
      const socket = { readyState: 1, send: (data: string) => messages.push(data) };
      const unregister = registerUiTaskSubscriber(
        goal.taskId,
        // eslint-disable-next-line @typescript-eslint/no-restricted-types
        socket as unknown as WebSocket,
        "concise",
        {
          accountId: goal.accountId,
          membershipId: goal.membershipId,
          projectId: value.scaffold.projectId,
          userId: goal.userId,
        },
      );
      try {
        await dispatchValidationCancellationNotices(value.db, value.scaffold.taskId);
      } finally {
        unregister();
      }
      const milestones = await value.db
        .select({ payload: events.payload })
        .from(events)
        .where(and(eq(events.taskId, goal.taskId), eq(events.eventType, "ChildTaskTransition")));
      expect(milestones).toEqual([
        {
          payload: {
            type: "ChildTaskTransition",
            childTaskId: value.scaffold.taskId,
            transition: "validation_stopped",
          },
        },
      ]);
      expect(
        messages.filter((data) => data.includes('"transition":"validation_stopped"')),
      ).toHaveLength(1);
      expect(await noticeState(value)).toEqual({
        sent: true,
        notices: [{ taskId: goal.taskId, target: goal.coordinator.id }],
        effects: ["succeeded"],
      });
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });
});

/** Cancellation removes owner prompts as one set: exact identities, events, retractions. */
describe("validation cancellation bulk pending-input removal", () => {
  type Value = Awaited<ReturnType<typeof cancellationFixture>>;

  /** Claim `cancel-input-0` on its validator's current incarnation; cover both inputs with SystemInput events. */
  async function claimFirstAssignment(value: Value) {
    const validator = value.topology.validators[0];
    if (!validator) throw new Error("validator fixture missing");
    const [agent] = await value.db.select().from(agents).where(eq(agents.id, validator.agent.id));
    const claim = {
      dispatchClaimedAt: new Date(),
      deliveryAttemptId: crypto.randomUUID(),
      sentSpawnIncarnationId: agent?.turnIncarnationId ?? "missing",
    };
    await value.db
      .update(pendingAgentInputs)
      .set(claim)
      .where(eq(pendingAgentInputs.id, "cancel-input-0"));
    for (const id of ["cancel-input-0", "cancel-input-1"])
      await value.db.insert(events).values({
        id: ulid(),
        taskId: value.scaffold.taskId,
        agentId: null,
        eventType: "SystemInput",
        source: "system",
        payload: { type: "SystemInput", kind: "question", text: id, pendingInputId: id },
      });
    return { claim, runtimeId: agent?.runtimeId };
  }

  it("deletes claimed and unclaimed assignment notices with their suppression and retraction", async () => {
    const value = await cancellationFixture();
    try {
      await addAssignmentOwners(value);
      const { claim, runtimeId } = await claimFirstAssignment(value);
      await runValidationCancellation(value.db, {
        roundId: value.round.roundId,
        target: cancellationTarget(value),
        policy: "standalone_exact_round",
        reason: "Bulk removal",
        replay: { commandId: "bulk-removal", requestHash: "b".repeat(64) },
      });
      expect(
        await value.db
          .select({ id: pendingAgentInputs.id })
          .from(pendingAgentInputs)
          .where(inArray(pendingAgentInputs.id, ["cancel-input-0", "cancel-input-1"])),
      ).toEqual([]);
      const suppressed = await value.db
        .select({ payload: events.payload, dedupeKey: events.dedupeKey })
        .from(events)
        .where(
          and(
            eq(events.taskId, value.scaffold.taskId),
            eq(events.eventType, "SystemInputSuppressed"),
          ),
        )
        .orderBy(asc(events.id));
      expect(suppressed).toMatchObject([
        {
          dedupeKey: "system-input-terminal:cancel-input-0",
          payload: {
            pendingInputId: "cancel-input-0",
            reason: "dropped",
            status: "cancellation_unconfirmed",
          },
        },
        {
          dedupeKey: "system-input-terminal:cancel-input-1",
          payload: {
            pendingInputId: "cancel-input-1",
            reason: "dropped",
            status: "not_delivered",
          },
        },
      ]);
      expect(suppressed).toHaveLength(2);
      expect(
        await value.db
          .select({
            runtimeId: pendingInputCancellations.runtimeId,
            deliveryAttemptId: pendingInputCancellations.deliveryAttemptId,
          })
          .from(pendingInputCancellations),
      ).toEqual([{ runtimeId, deliveryAttemptId: claim.deliveryAttemptId }]);
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });

  it("keeps a row whose claim changed after its identity was read", async () => {
    const value = await cancellationFixture();
    try {
      await addAssignmentOwners(value);
      const { claim } = await claimFirstAssignment(value);
      const removed = await value.db.transaction((tx) =>
        terminallyRemovePendingInputs(tx, {
          identities: [
            // Read before the claim: no longer the row's identity.
            { id: "cancel-input-0", deliveryAttemptId: null, sentSpawnIncarnationId: null },
            { id: "cancel-input-1", deliveryAttemptId: null, sentSpawnIncarnationId: null },
          ],
          reason: "dropped",
          cause: "refused",
        }),
      );
      expect(removed).toEqual(["cancel-input-1"]);
      expect(
        await value.db
          .select({ id: pendingAgentInputs.id, attempt: pendingAgentInputs.deliveryAttemptId })
          .from(pendingAgentInputs)
          .where(inArray(pendingAgentInputs.id, ["cancel-input-0", "cancel-input-1"])),
      ).toEqual([{ id: "cancel-input-0", attempt: claim.deliveryAttemptId }]);
      expect(await value.db.select().from(pendingInputCancellations)).toEqual([]);
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });
});
