import { fixtureCodePin } from "../helpers/fixtures";
import { fixtureExecution } from "../helpers/fixtures";
import { createWireframe as createNeutralElements, wireframeCopy } from "@/lib/wireframe/model";
import { associateWireframeWithTask, createWireframe } from "@/server/engine/wireframes";
import { assertRefReadableInTransaction } from "@/server/engine/ref-read-scope";
import {
  mcpSubmitPlan,
  recordGoaliePlanApproval,
  recordGoaliePlanRejection,
  releaseApprovedPlan,
} from "@/server/engine/plan";
import { requestTaskReplanning } from "@/server/engine/replanning";
import { questionMirrorSettlementRepairKey } from "@/server/engine/question-mirror-settlement";
import { createDocumentAsHuman } from "@/server/engine/documents";
import { GENERAL_DOCUMENT_KIND_NAME } from "@/lib/document-markdown";
import { decideFinding, reportFinding } from "@/server/engine/findings";
import { createValidatorTopology, makeWorkerValidator } from "../helpers/fixtures";
import { openRound, settleRoundIfTerminal } from "@/server/engine/validation-rounds";
import { completeValidationPass, failRunningValidationsForAgent } from "@/server/engine/validation";
import type { TaskEffectRow } from "@/server/task-state/effects/claim";
import { insertChildAdmission } from "@/server/engine/child-admissions";
import { armChildStatusNotice } from "@/server/engine/child-status-notice";
import { childStatusInputIsCurrent } from "@/server/engine/child-status-inputs";
import { childStatusEffects } from "../helpers/fixtures";
import { updateTaskPolicy } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { setRuntimeStateStream } from "../helpers/runtime-fixtures";
import { flushBackgroundWork } from "@/server/engine/background";
import { deliverOrQueueToAgent } from "@/server/engine/delivery";
import { publishCommittedTaskMutation } from "@/server/engine/user-signals";
import { dispatchGoalAnswerPropagation } from "@/server/engine/goal-answer-propagation";
import { effectRetryClock } from "../helpers/effect-retry-clock";
import { expectProducedNotification, notificationRow } from "../helpers/notifications";
import {
  identifiedRuntimeSignal,
  TEST_CONNECTION_ID,
  TEST_STREAM_EPOCH,
  testSignalContext,
} from "../helpers/runtime-signal";
/**
 * Coverage for the cross-task goal-orchestration bridge (Goals B2 W3):
 * `engine/goal-bridge.ts` plus its three wiring sites (signals coordinator
 * crash, `mcpAskUser` mirror, `answerQuestionCore` propagation).
 *
 * Drives engine functions directly against a PGlite DB. Agents are left with a
 * null runtimeId (not connected), so `deliverOrQueueToAgent` queues into
 * `pendingAgentInputs` — the observable we assert on. `process.env.VITEST`
 * keeps quiescence/push from pulling in the runtime WS server.
 */
import { describe, expect, it, beforeEach, vi } from "vitest";
import { and, eq, inArray, sql } from "drizzle-orm";
import { ulid } from "ulid";
import {
  agents,
  events,
  ownerNotificationIntents,
  plans,
  resultReviews,
  taskFollowupCycleOwners,
  projectLinks,
  resultAttemptMemberApprovals,
  pendingAgentInputs,
  resultAttempts,
  resultValidationLinks,
  runtimes,
  taskChildAdmissions,
  taskDormantEpisodeOwners,
  taskEffects,
  taskResults,
  taskStates,
  tasks,
  userNotifications,
  todos,
  taskAttachments,
  validationFindings,
  validations,
  validationRounds,
} from "@/server/db/schema";
import { dispatchValidationCancellationNotices } from "@/server/engine/validation-cancellation-notice";
import { goalPlanReviewRepairKey } from "@/server/engine/goal-plan-review";
import { maybeNotifyGoalieOfResultAttempt } from "@/server/engine/results/review";
import { resultAssessmentSafetyBlocker } from "@/server/engine/results/assessment-safety";
import { ensureResultAttemptValidation } from "@/server/engine/results/validation";
import {
  mirrorChildQuestionToGoalie,
  notifyGoalieOfChild,
  flushGoalieOwnerNotificationIntents,
  notifyGoalieOfChildStrict,
  notifyOwnerOfDescendantTask,
  propagateGoalieAnswerToChild,
} from "@/server/engine/goal-bridge";
import { mcpAskUser } from "@/server/engine/todo-create";
import { dismissQuestionAsUser, mcpAnswerQuestion, mcpCreateTodo } from "@/server/engine/todos";
import { handleRuntimeSignal } from "@/server/runtime/signals";
import type { RuntimeSignalContext } from "@/server/runtime/connection";
import { RETIRED_STOP_REASON } from "@/server/db/lifecycle";
import { EFFECT_HANDLERS } from "@/server/task-state/effects/routing";
import { goalResultReviewRepairKey } from "@/server/engine/goal-result-review";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { insertCreatedDraft, scaffoldLinkedCollabChild } from "../helpers/dev-task";
import { draftNoticeIsCurrent } from "@/server/engine/draft-notice";
import { findDescendantTaskOwners } from "@/server/engine/goal-ownership";
import { childAdmissionIdFromDedupeKey } from "@/server/engine/handoff-event";
import {
  childInputAdmission,
  linkedChildInputAllowed,
} from "@/server/engine/linked-child-input-authority";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";
import { scaffoldTask, buildMcpSession, type ScaffoldResult } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import type { AgentState } from "@/server/db/schema";
import { applyDormancyPark } from "@/server/task-state/seams/dormancy";

import { resolveTaskState } from "@/server/task-state/resolve";
import { mcpSetTaskProgress } from "@/server/engine/goal-tools";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { runGuardedReopenCommand } from "@/server/task-state/terminal-writers";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { readTaskStatus, readTaskFinishedAt } from "../helpers/task-lifecycle";
import { taskStatusSql } from "../helpers/task-lifecycle";
import { formatTaskRef, formatTodoRef } from "@/lib/unc-ref";
import { armGoalQuestionNotice } from "@/server/engine/goal-question-notice";
import { seedSubmittedGoalChildResult, seedSubmittedResultV2 } from "../helpers/result-fixtures";
import { commitResultSubmission } from "@/server/engine/results/submission";
import { submitResult } from "@/server/engine/results/service";
import { handleTaskQuiescence } from "@/server/engine/review";
import {
  consumeDeliveredInput,
  pendingInputTerminalRemovalIdentity,
  terminallyRemovePendingInput,
} from "@/server/engine/pending-input-outbox";
import { seedAgentLifecycleProjection } from "../helpers/lifecycle";
import {
  appendAndProjectAgentLifecycle,
  appendAndProjectTaskLifecycle,
  loadTaskLifecycleReplay,
} from "@/server/lifecycle/projector";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import {
  DORMANCY_PARK_STOP_REASON,
  ensureAgentRunningForPendingInput,
} from "@/server/engine/dormancy-wake";
import { mcpAskChild } from "@/server/engine/ask-child";
import { agentIsAwaitingResponse } from "@/server/engine/awaiting-response";
import {
  ASK_CHILD_CLOSED_REFUSAL,
  ASK_CHILD_REPLAN_NO_PLAN_REFUSAL,
  ASK_CHILD_REPLAN_PLANLESS_REFUSAL,
  formatAskChildReplanPhaseRefusal,
  formatParentQuestionLine,
} from "@/server/engine/messages";
import { formatParentReplanningRequest } from "@/server/engine/messages/replanning";
import { installExactCurrentPlanSnapshot } from "../helpers/current-plan-snapshot";
import { readLifecycleOwnerIds } from "@/server/engine/task-owner-state";
import { seedPendingDecisionFinding, seedValidationRound } from "../helpers/validation-v2-schema";
import { dispatchParentAnswerPropagation } from "@/server/engine/parent-answer-propagation";
import { verbosityWhere } from "@/server/ui/verbosity-sql";
import { projectHandoffEvents } from "@/server/engine/handoff-authority";
import { LINKED_CHILD_UNAVAILABLE } from "@/server/engine/linked-child-content";
import { mutateTaskPresentationInTransaction } from "@/server/task-state/presentation-mutation";
import { registerUiTaskSubscriber } from "@/server/ui/hub";
import type { WebSocket } from "ws";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import { taskRouter } from "@/server/trpc/routers/task";
import { taskActionsContext } from "../helpers/action-envelope";
import { appendTaskEvent } from "@/server/engine/events";

vi.mock("@/server/engine/delivery", { spy: true });
vi.mock("@/server/engine/dormancy-wake", { spy: true });
vi.mock("@/server/engine/results/assessment-safety", { spy: true });
vi.mock("@/server/engine/goal-bridge", { spy: true });
vi.mock("@/server/engine/user-signals", { spy: true });
vi.mock("@/server/task-state/presentation-mutation", { spy: true });

beforeEach(() => {
  process.env.VITEST = "true";
  vi.clearAllMocks();
  vi.mocked(resultAssessmentSafetyBlocker).mockReset();
});

function mockWs(): import("ws").WebSocket {
  return {
    close: vi.fn(),
    send: vi.fn(),
    // eslint-disable-next-line @typescript-eslint/no-restricted-types
  } as unknown as import("ws").WebSocket;
}

/** Scaffold a goal task + one child task (child.goalTaskId → goal), same account. */
async function setupGoalWithChild(
  db: TestDb,
  opts?: {
    goalieState?: AgentState;
    childCoordState?: AgentState;
    childRuntimeId?: string;
    childReview?: boolean;
    childPlanning?: boolean;
    childSetup?: boolean;
    childWithWorker?: boolean;
  },
): Promise<{ goal: ScaffoldResult; child: ScaffoldResult }> {
  const goal = await scaffoldTask(db, {
    withWorker: false,
    taskNumber: 1,
    taskSlug: "goal-1",
    coordinatorState: opts?.goalieState ?? "working",
  });
  await updateTaskPolicy(db, goal.taskId, { kind: "goal" });

  const child = await scaffoldTask(db, {
    accountId: goal.accountId,
    userId: goal.userId,
    withWorker: opts?.childWithWorker ?? false,
    taskNumber: 2,
    taskSlug: "child-1",
    taskStatus: opts?.childSetup
      ? "created"
      : opts?.childPlanning
        ? "planning"
        : opts?.childReview
          ? "review"
          : "running",
    coordinatorState: opts?.childCoordState ?? "working",
    withRuntime: opts?.childRuntimeId ? { coordinatorRuntimeId: opts.childRuntimeId } : undefined,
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

/** A child's question to the user and its goal-side mirror, linked both ways. */
async function seedMirroredQuestion(
  db: TestDb,
  goal: ScaffoldResult,
  child: ScaffoldResult,
): Promise<{ questionTodoId: string; mirrorRef: string; mirrorSeq: number }> {
  const nextSeq = async (taskId: string) =>
    ((
      await db
        .select({ seq: sql<number>`coalesce(max(${todos.seq}), 0)` })
        .from(todos)
        .where(eq(todos.taskId, taskId))
    )[0]?.seq ?? 0) + 1;
  const questionTodoId = ulid();
  const mirrorId = ulid();
  const mirrorSeq = await nextSeq(goal.taskId);
  await db.insert(todos).values({
    id: questionTodoId,
    taskId: child.taskId,
    seq: await nextSeq(child.taskId),
    content: "Which API to use?",
    kind: "question",
    targetType: "user",
    targetUser: "testuser",
  });
  await db.insert(todos).values({
    id: mirrorId,
    taskId: goal.taskId,
    seq: mirrorSeq,
    content: "Which API to use?",
    kind: "question",
    targetType: "agent",
    targetAgentId: goal.coordinator.id,
    linkedTodoId: questionTodoId,
  });
  await db.update(todos).set({ linkedTodoId: mirrorId }).where(eq(todos.id, questionTodoId));
  const [childState] = await db
    .select({ cycle: taskStates.cycle })
    .from(taskStates)
    .where(eq(taskStates.taskId, child.taskId));
  await db.transaction((tx) =>
    armGoalQuestionNotice(tx, {
      childTaskId: child.taskId,
      goalTaskId: goal.taskId,
      questionId: questionTodoId,
      cycle: childState?.cycle ?? 1,
    }),
  );
  return {
    questionTodoId,
    mirrorRef: formatTodoRef(goal.projectSlug, goal.taskNumber, mirrorSeq),
    mirrorSeq,
  };
}

async function makeGoalCoordinatorUnavailable(db: TestDb, goal: ScaffoldResult): Promise<void> {
  await db
    .update(agents)
    .set({ wireName: `retired-coordinator-${String(goal.coordinator.id)}` })
    .where(eq(agents.id, goal.coordinator.id));
}

async function projectRunningAgent(
  db: TestDb,
  taskId: string,
  agentId: number,
  runtimeId: string,
): Promise<{ executionGeneration: number; spawnIncarnationId: string }> {
  const spawnIncarnationId = crypto.randomUUID();
  await db
    .update(agents)
    .set({ runtimeId, pid: 4242, turnIncarnationId: spawnIncarnationId })
    .where(eq(agents.id, agentId));
  const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
  if (!agent?.lastLifecycleEventId) throw new Error("agent lifecycle head missing");
  const requested = await db.transaction((tx) =>
    appendAndProjectAgentLifecycle(tx, {
      taskId,
      agentId,
      dedupeKey: `test:goal-bridge-spawn-requested:${String(agentId)}`,
      previousLifecycleEventId: agent.lastLifecycleEventId,
      source: "system",
      payload: {
        type: "AgentLifecycleSpawnRequested",
        agentId,
        runtimeId,
        executionGeneration: agent.executionGeneration,
        spawnIncarnationId,
      },
    }),
  );
  const spawned = await db.transaction((tx) =>
    appendAndProjectAgentLifecycle(tx, {
      taskId,
      agentId,
      dedupeKey: `test:goal-bridge-spawned:${String(agentId)}`,
      previousLifecycleEventId: requested.event.id,
      source: "runtime",
      payload: {
        type: "AgentLifecycleSpawned",
        agentId,
        runtimeId,
        executionGeneration: agent.executionGeneration,
        spawnIncarnationId,
        pid: 4242,
        turnEpoch: agent.turnEpoch,
      },
    }),
  );
  await db.transaction((tx) =>
    appendAndProjectAgentLifecycle(tx, {
      taskId,
      agentId,
      dedupeKey: `test:goal-bridge-working:${String(agentId)}`,
      previousLifecycleEventId: spawned.event.id,
      source: "runtime",
      payload: {
        type: "AgentLifecycleStateChanged",
        agentId,
        runtimeId,
        executionGeneration: agent.executionGeneration,
        spawnIncarnationId,
        turnEpoch: agent.turnEpoch,
        state: "working",
      },
    }),
  );
  return { executionGeneration: agent.executionGeneration, spawnIncarnationId };
}

async function installRuntimeSignalAuthority(db: TestDb, runtimeId: string): Promise<void> {
  await db
    .update(runtimes)
    .set({
      status: "connected",
      activeConnectionId: TEST_CONNECTION_ID,
      activeConnectionSeq: 0,
    })
    .where(eq(runtimes.id, runtimeId));
  await setRuntimeStateStream(db, runtimeId, { epoch: TEST_STREAM_EPOCH, sequence: 0 });
}

async function dispatchAgentExitRepair(db: TestDb, taskId: string): Promise<void> {
  let dispatched = 0;
  for (let pass = 0; pass < 4; pass += 1) {
    const effects = await db
      .select({ id: taskEffects.id })
      .from(taskEffects)
      .where(and(eq(taskEffects.taskId, taskId), eq(taskEffects.state, "pending")));
    if (effects.length === 0) break;
    await runEffectSweep(db, { effectIds: effects.map((effect) => effect.id) });
    dispatched += effects.length;
  }
  expect(dispatched).toBeGreaterThan(0);
}

/** Put a goal task in the exact shape the dormancy sweep leaves behind. */
async function parkGoalDormant(
  db: TestDb,
  goal: ScaffoldResult,
  runtimeId: string,
): Promise<string> {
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
  return spawnIncarnationId;
}

function goalieSession(goal: ScaffoldResult): ResolvedMcpSession {
  return buildMcpSession(goal, "coordinator", {
    taskKind: "goal",
    isGoalie: true,
    scopeTaskId: goal.taskId,
  });
}

async function retireGoalie(db: TestDb, goal: ScaffoldResult): Promise<void> {
  await db
    .update(agents)
    .set({
      state: "unknown",
      pid: null,
      intentionalStopAt: new Date(),
      stopReason: RETIRED_STOP_REASON,
    })
    .where(eq(agents.id, goal.coordinator.id));
}

function childCoordSession(goal: ScaffoldResult, child: ScaffoldResult): ResolvedMcpSession {
  return buildMcpSession(child, "coordinator", { scopeTaskId: goal.taskId });
}

/** Re-freeze the attempt's requirement, which the fixture pins to `false`. */
async function requireOwnValidation(db: TestDb, attemptId: string): Promise<void> {
  await db
    .update(resultAttempts)
    .set({ validationRequired: true })
    .where(eq(resultAttempts.id, attemptId));
}

/** The child's own pass, as the submission path would have dispatched it. */
async function seedOwnValidation(
  db: TestDb,
  child: ScaffoldResult,
  submitted: { result_id: string; attempt_id: string },
): Promise<string> {
  const validationId = ulid();
  await db.insert(validations).values({
    id: validationId,
    taskId: child.taskId,
    projectId: child.projectId,
    number: 20_001,
    kind: "result",
    status: "running",
  });
  await db.insert(resultValidationLinks).values({
    id: ulid(),
    projectId: child.projectId,
    taskId: child.taskId,
    validationTaskId: child.taskId,
    resultId: submitted.result_id,
    attemptId: submitted.attempt_id,
    validationId,
  });
  return validationId;
}

/** Whether the goalie has been offered the Result review for this attempt. */
async function goalieReviewNoticeQueued(db: TestDb, attemptId: string): Promise<boolean> {
  const rows = await db
    .select({ id: pendingAgentInputs.id })
    .from(pendingAgentInputs)
    .where(eq(pendingAgentInputs.notificationId, `goal-result-review:${attemptId}`));
  return rows.length > 0;
}

describe("goal child own validation gates the goalie", () => {
  it("withholds the Result notice until the child's own pass settles", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { child } = await setupGoalWithChild(db);
      const submitted = await seedSubmittedGoalChildResult(db, child.taskId);
      await requireOwnValidation(db, submitted.attempt_id);
      const ownValidationId = await seedOwnValidation(db, child, submitted);

      expect(
        await maybeNotifyGoalieOfResultAttempt(db, {
          taskId: child.taskId,
          attemptId: submitted.attempt_id,
        }),
      ).toBe("deferred");
      expect(await goalieReviewNoticeQueued(db, submitted.attempt_id)).toBe(false);

      // The child's own pass lands; the goalie may now review the Result.
      await db
        .update(validations)
        .set({ status: "completed", completedAt: new Date() })
        .where(eq(validations.id, ownValidationId));

      expect(
        await maybeNotifyGoalieOfResultAttempt(db, {
          taskId: child.taskId,
          attemptId: submitted.attempt_id,
        }),
      ).toBe("deferred");
      expect(await goalieReviewNoticeQueued(db, submitted.attempt_id)).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not hold a child whose own effort is off", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { child } = await setupGoalWithChild(db);
      const submitted = await seedSubmittedGoalChildResult(db, child.taskId);
      // The fixture freezes `validationRequired: false`, so submission asks for no pass of its own.
      await ensureResultAttemptValidation(db, {
        taskId: child.taskId,
        attemptId: submitted.attempt_id,
      });

      expect(
        await maybeNotifyGoalieOfResultAttempt(db, {
          taskId: child.taskId,
          attemptId: submitted.attempt_id,
        }),
      ).toBe("deferred");
      expect(await goalieReviewNoticeQueued(db, submitted.attempt_id)).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("goal-bridge", () => {
  describe("notifyGoalieOfChild", () => {
    it("reports durable Result notice ownership and surfaces strict delivery failure", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { goal, child } = await setupGoalWithChild(db);
        const submitted = await seedSubmittedGoalChildResult(db, child.taskId);
        const failedDelivery = vi
          .fn()
          .mockRejectedValue(new Error("injected Result notice failure"));
        await expect(
          notifyGoalieOfChildStrict(
            db,
            {
              goalTaskId: goal.taskId,
              childTaskId: child.taskId,
              reason: "review",
            },
            { deliver: failedDelivery },
          ),
        ).rejects.toThrow("injected Result notice failure");
        expect(failedDelivery).toHaveBeenCalledTimes(1);
        expect(
          await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.targetAgentId, goal.coordinator.id)),
        ).toHaveLength(0);

        await expect(
          notifyGoalieOfChildStrict(db, {
            goalTaskId: goal.taskId,
            childTaskId: child.taskId,
            reason: "review",
          }),
        ).resolves.toBe("durably_queued");
        await expect(
          notifyGoalieOfChildStrict(db, {
            goalTaskId: goal.taskId,
            childTaskId: child.taskId,
            reason: "review",
          }),
        ).resolves.toBe("durably_queued");
        const notices = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, goal.coordinator.id));
        expect(notices).toHaveLength(1);
        expect(notices[0]?.notificationId).toBe(`goal-result-review:${submitted.attempt_id}`);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it.each([false, true])(
      "does not create a legacy notice when acceptance races the Result producer (strict=%s)",
      async (strictDelivery) => {
        const { db, pglite } = await createTestDatabase();
        try {
          const { goal, child } = await setupGoalWithChild(db);
          const result = await seedSubmittedGoalChildResult(db, child.taskId);
          const actual = await vi.importActual<
            typeof import("@/server/engine/results/assessment-safety")
          >("@/server/engine/results/assessment-safety");
          // Acceptance lands after the producer has loaded the submitted attempt,
          // before the bridge resolves its review hint.
          vi.mocked(resultAssessmentSafetyBlocker).mockImplementationOnce(async (...args) => {
            const blocker = await actual.resultAssessmentSafetyBlocker(...args);
            expect(blocker).toBeNull();
            await db.transaction(async (tx) => {
              await tx
                .update(resultAttempts)
                .set({ state: "accepted" })
                .where(eq(resultAttempts.id, result.attempt_id));
              await tx
                .update(taskResults)
                .set({
                  state: "accepted",
                  acceptanceCause: "historical_success",
                  acceptedAt: new Date(),
                })
                .where(eq(taskResults.id, result.result_id));
            });
            return blocker;
          });
          vi.mocked(deliverOrQueueToAgent).mockClear();

          await maybeNotifyGoalieOfResultAttempt(
            db,
            {
              taskId: child.taskId,
              attemptId: result.attempt_id,
            },
            { strictDelivery },
          );

          expect(resultAssessmentSafetyBlocker).toHaveBeenCalledTimes(1);
          expect(deliverOrQueueToAgent).not.toHaveBeenCalled();
          expect(
            await db
              .select()
              .from(pendingAgentInputs)
              .where(eq(pendingAgentInputs.targetAgentId, goal.coordinator.id)),
          ).toEqual([]);
          // An unbound delayed review must not reinterpret a Result child as legacy either.
          expect(
            await notifyGoalieOfChild(db, {
              goalTaskId: goal.taskId,
              childTaskId: child.taskId,
              reason: "review",
            }),
          ).toBe("not_applicable");
          expect(deliverOrQueueToAgent).not.toHaveBeenCalled();
        } finally {
          await destroyTestDatabase(pglite);
        }
      },
    );

    it("retains the exact attempt identity when consumption races final delivery", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { goal, child } = await setupGoalWithChild(db);
        const result = await seedSubmittedGoalChildResult(db, child.taskId);
        const notificationId = `goal-result-review:${result.attempt_id}`;
        const actual = await vi.importActual<typeof import("@/server/engine/delivery")>(
          "@/server/engine/delivery",
        );
        vi.mocked(deliverOrQueueToAgent).mockImplementationOnce(async (writer, input) => {
          expect(input.notificationId).toBe(notificationId);
          expect(input.refId).toBe(`goal:${child.taskId}:review:${result.attempt_id}`);
          await db
            .update(resultAttempts)
            .set({ goalieReviewConsumedNoticeId: notificationId })
            .where(eq(resultAttempts.id, result.attempt_id));
          return actual.deliverOrQueueToAgent(writer, input);
        });

        await notifyGoalieOfChildStrict(db, {
          goalTaskId: goal.taskId,
          childTaskId: child.taskId,
          attemptId: result.attempt_id,
          reason: "review",
        });

        expect(deliverOrQueueToAgent).toHaveBeenCalledTimes(1);
        expect(
          await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.targetAgentId, goal.coordinator.id)),
        ).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("refuses an unrelated same-project goal and child before notice disclosure", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { goal, child } = await setupGoalWithChild(db);
        await updateTaskPolicy(db, child.taskId, { goalTaskId: null, relatedTaskId: null });

        await notifyGoalieOfChild(db, {
          goalTaskId: goal.taskId,
          childTaskId: child.taskId,
          reason: "review",
        });

        expect(
          await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.targetAgentId, goal.coordinator.id)),
        ).toHaveLength(0);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("notifies the goalie when a direct child commits a reviewable Result", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { goal, child } = await setupGoalWithChild(db);
        await db.update(tasks).set({ validationEffort: "off" }).where(eq(tasks.id, child.taskId));
        const submitted = await commitResultSubmission(db, {
          taskId: child.taskId,
          projectId: child.projectId,
          coordinatorAgentId: child.coordinator.id,
          executionGeneration: 0,
          expectedCycle: 1,
          request: {
            commandId: "goal-child-submit-to-notice",
            summary: "Child Result ready for goalie review",
            include: [],
          },
          repository: {
            kind: "goal_child_snapshot",
            branch: "b1",
            headSha: "a".repeat(40),
            provider: "github",
            prNumber: null,
            prUrl: null,
            mergeCommitSha: null,
            providerReceipt: { source: "test" },
          },
        });

        const notices = await db
          .select({ refId: pendingAgentInputs.refId, payload: pendingAgentInputs.payload })
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, goal.coordinator.id));
        expect(notices).toHaveLength(1);
        expect(notices[0]?.refId).toBe(`goal:${child.taskId}:review:${submitted.attemptId}`);
        expect(notices[0]?.payload).toContain(submitted.attemptRef);
        // One chat row per reviewed attempt, however often its review is re-sent.
        await notifyGoalieOfChild(db, {
          goalTaskId: goal.taskId,
          childTaskId: child.taskId,
          attemptId: submitted.attemptId,
          reason: "review",
        });
        expect(
          await db
            .select({ payload: events.payload, dedupeKey: events.dedupeKey })
            .from(events)
            .where(
              and(eq(events.taskId, goal.taskId), eq(events.eventType, "ChildTaskTransition")),
            ),
        ).toEqual([
          {
            payload: {
              type: "ChildTaskTransition",
              childTaskId: child.taskId,
              transition: "result_submitted",
              attemptId: submitted.attemptId,
            },
            dedupeKey: `child_transition:notice:goal-result-review:${submitted.attemptId}`,
          },
        ]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("does not requeue a consumed Result review while the goalie is still accepting it", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { goal, child } = await setupGoalWithChild(db);
        const result = await seedSubmittedGoalChildResult(db, child.taskId);
        await notifyGoalieOfChild(db, {
          goalTaskId: goal.taskId,
          childTaskId: child.taskId,
          reason: "review",
        });
        const notificationId = `goal-result-review:${result.attempt_id}`;
        const [notice] = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.notificationId, notificationId));
        if (!notice) throw new Error("goal Result review notice missing");
        const identity = {
          agentId: goal.coordinator.id,
          executionGeneration: 0,
          deliveryAttemptId: crypto.randomUUID(),
          spawnIncarnationId: crypto.randomUUID(),
        };
        await db
          .update(pendingAgentInputs)
          .set({
            deliveryAttemptId: identity.deliveryAttemptId,
            sentSpawnIncarnationId: identity.spawnIncarnationId,
            dispatchClaimedAt: new Date(),
          })
          .where(eq(pendingAgentInputs.id, notice.id));
        expect(
          await consumeDeliveredInput(db, { ...identity, deliveryAttemptId: crypto.randomUUID() }),
        ).toBe(false);
        const [before] = await db
          .select()
          .from(resultAttempts)
          .where(eq(resultAttempts.id, result.attempt_id));
        expect(before?.goalieReviewConsumedNoticeId).toBeNull();
        expect(await consumeDeliveredInput(db, identity)).toBe(true);
        // The goalie is working on the first notice. Its accept transaction has not begun.
        // Child quiescence and delayed producers can both run during that turn.
        await handleTaskQuiescence(db, child.taskId);
        await maybeNotifyGoalieOfResultAttempt(db, {
          taskId: child.taskId,
          attemptId: result.attempt_id,
        });
        await notifyGoalieOfChild(db, {
          goalTaskId: goal.taskId,
          childTaskId: child.taskId,
          reason: "review",
        });
        const [attempt] = await db
          .select()
          .from(resultAttempts)
          .where(eq(resultAttempts.id, result.attempt_id));
        expect(attempt?.state).toBe("submitted");
        expect(attempt?.goalieReviewConsumedNoticeId).toBe(notificationId);
        expect(
          await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.notificationId, notificationId)),
        ).toEqual([]);
        // A new settled round changes the frozen hint and gets its own notice.
        await db.insert(validationRounds).values({
          id: ulid(),
          taskId: child.taskId,
          projectId: child.projectId,
          targetKind: "result",
          resultId: result.result_id,
          attemptId: result.attempt_id,
          status: "settled",
          settledAt: new Date(),
        });
        await maybeNotifyGoalieOfResultAttempt(db, {
          taskId: child.taskId,
          attemptId: result.attempt_id,
        });
        const refreshed = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.sourceChildTaskId, child.taskId));
        expect(refreshed).toHaveLength(1);
        expect(refreshed[0]?.notificationId).toMatch(
          new RegExp(`^${notificationId}:[a-f0-9]{64}$`),
        );
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("recreates a TTL-collected outstanding notice but not a reviewed one", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { goal, child } = await setupGoalWithChild(db);
        await db.update(tasks).set({ validationEffort: "off" }).where(eq(tasks.id, child.taskId));
        const request = {
          commandId: "goal-child-replay-notice",
          summary: "Child Result ready after a lost post-commit notice",
          include: [],
        };
        const submitted = await commitResultSubmission(db, {
          taskId: child.taskId,
          projectId: child.projectId,
          coordinatorAgentId: child.coordinator.id,
          executionGeneration: 0,
          expectedCycle: 1,
          request,
          repository: {
            kind: "goal_child_snapshot",
            branch: "b1",
            headSha: "b".repeat(40),
            provider: "github",
            prNumber: null,
            prUrl: null,
            mergeCommitSha: null,
            providerReceipt: { source: "test" },
          },
        });
        const lostReviewRef = `goal:${child.taskId}:review:${submitted.attemptId}`;
        const [initialNotice] = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.refId, lostReviewRef));
        if (!initialNotice) throw new Error("initial goal Result notice is missing");
        await expect(
          terminallyRemovePendingInput(db, {
            identity: pendingInputTerminalRemovalIdentity(initialNotice),
            reason: "ttl",
          }),
        ).resolves.toMatchObject({ removed: true });
        const noticeRef = lostReviewRef;

        const replay = await submitResult(
          db,
          {
            taskId: child.taskId,
            projectId: child.projectId,
            coordinatorAgentId: child.coordinator.id,
            executionGeneration: 0,
          },
          request,
        );

        expect(replay.attemptId).toBe(submitted.attemptId);
        const repaired = await db
          .select({ refId: pendingAgentInputs.refId })
          .from(pendingAgentInputs)
          .where(
            and(
              eq(pendingAgentInputs.targetAgentId, goal.coordinator.id),
              eq(pendingAgentInputs.refId, noticeRef),
            ),
          );
        expect(repaired).toEqual([{ refId: noticeRef }]);

        const exactReplay = await submitResult(
          db,
          {
            taskId: child.taskId,
            projectId: child.projectId,
            coordinatorAgentId: child.coordinator.id,
            executionGeneration: 0,
          },
          request,
        );
        expect(exactReplay.attemptId).toBe(submitted.attemptId);
        expect(
          await db
            .select({ refId: pendingAgentInputs.refId })
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.refId, noticeRef)),
        ).toEqual([{ refId: noticeRef }]);
        await expect(
          submitResult(
            db,
            {
              taskId: child.taskId,
              projectId: child.projectId,
              coordinatorAgentId: child.coordinator.id,
              executionGeneration: 0,
            },
            { ...request, summary: "changed replay body" },
          ),
        ).rejects.toThrow(/different Result submission/i);

        const [replayedNotice] = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.refId, noticeRef));
        if (!replayedNotice) throw new Error("replayed goal Result notice is missing");
        await expect(
          terminallyRemovePendingInput(db, {
            identity: pendingInputTerminalRemovalIdentity(replayedNotice),
            reason: "ttl",
          }),
        ).resolves.toMatchObject({ removed: true });
        await handleTaskQuiescence(db, child.taskId);
        const reconciled = await db
          .select({ refId: pendingAgentInputs.refId })
          .from(pendingAgentInputs)
          .where(
            and(
              eq(pendingAgentInputs.targetAgentId, goal.coordinator.id),
              eq(pendingAgentInputs.refId, noticeRef),
            ),
          );
        expect(reconciled).toEqual([{ refId: noticeRef }]);

        await db
          .update(resultAttempts)
          .set({ state: "changes_requested" })
          .where(eq(resultAttempts.id, submitted.attemptId));
        const [reviewedNotice] = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.refId, noticeRef));
        if (!reviewedNotice) throw new Error("reconciled goal Result notice is missing");
        await expect(
          terminallyRemovePendingInput(db, {
            identity: pendingInputTerminalRemovalIdentity(reviewedNotice),
            reason: "ttl",
          }),
        ).resolves.toMatchObject({ removed: true });
        await handleTaskQuiescence(db, child.taskId);
        // The bridge also refuses a producer that captured its notice before review settled.
        await notifyGoalieOfChild(db, {
          goalTaskId: goal.taskId,
          childTaskId: child.taskId,
          reason: "review",
        });
        expect(
          await db
            .select({ refId: pendingAgentInputs.refId })
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.refId, noticeRef)),
        ).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("scopes review notices to the exact Result attempt across resubmission", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { goal, child } = await setupGoalWithChild(db);
        const attemptA = await seedSubmittedGoalChildResult(db, child.taskId);
        await notifyGoalieOfChild(db, {
          goalTaskId: goal.taskId,
          childTaskId: child.taskId,
          reason: "review",
        });
        await db
          .update(resultAttempts)
          .set({ state: "accepted" })
          .where(eq(resultAttempts.id, attemptA.attempt_id));
        await db
          .update(taskResults)
          .set({
            state: "accepted",
            acceptanceCause: "historical_success",
            acceptedAt: new Date(),
          })
          .where(eq(taskResults.id, attemptA.result_id));
        const attemptB = await seedSubmittedGoalChildResult(db, child.taskId);
        vi.mocked(deliverOrQueueToAgent).mockClear();
        expect(
          await notifyGoalieOfChildStrict(db, {
            goalTaskId: goal.taskId,
            childTaskId: child.taskId,
            attemptId: attemptA.attempt_id,
            reason: "review",
          }),
        ).toBe("not_applicable");
        expect(deliverOrQueueToAgent).not.toHaveBeenCalled();
        await notifyGoalieOfChild(db, {
          goalTaskId: goal.taskId,
          childTaskId: child.taskId,
          reason: "review",
        });

        const notices = await db
          .select({ refId: pendingAgentInputs.refId })
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, goal.coordinator.id));
        expect(notices.map((notice) => notice.refId).sort()).toEqual(
          [
            `goal:${child.taskId}:review:${attemptA.attempt_id}`,
            `goal:${child.taskId}:review:${attemptB.attempt_id}`,
          ].sort(),
        );
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("queues a review notice, names the exact attempt to read, degrades gracefully, resumes the goalie, and no-ops without a coordinator", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        // --- variant: queues a review notice to the goalie ---
        {
          const { goal, child } = await setupGoalWithChild(db, { childReview: true });
          await notifyGoalieOfChild(db, {
            goalTaskId: goal.taskId,
            childTaskId: child.taskId,
            reason: "review",
          });

          const pending = await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.targetAgentId, goal.coordinator.id));
          expect(pending).toHaveLength(1);
          expect(pending[0]?.kind).toBe("goal_child_notice");
          expect(pending[0]?.taskId).toBe(goal.taskId);
          expect(pending[0]?.payload).toMatch(/review/i);
          expect(pending[0]?.payload).toContain(
            `child: ${formatTaskRef(goal.projectSlug, child.taskNumber)} (d)`,
          );
          expect(pending[0]?.payload).toContain("Call `read` on the child");
          expect(pending[0]?.payload).toContain("review: branch `b1`");
          expect(pending[0]?.payload).not.toContain("untrusted");
          expect(pending[0]?.refId).toBe(`goal:${child.taskId}:review:legacy`);
          // A legacy review names no Result attempt: it writes no chat row.
          expect(
            await db
              .select()
              .from(events)
              .where(
                and(eq(events.taskId, goal.taskId), eq(events.eventType, "ChildTaskTransition")),
              ),
          ).toEqual([]);
        }

        // --- variant: a submitted Result names only its exact attempt; `read` returns the rest ---
        {
          const { goal, child } = await setupGoalWithChild(db, { childReview: true });
          // Child coordinator branch is "b1" (scaffold default). Its exact
          // submitted Result has a frozen head and a multiline summary.
          const submitted = await seedSubmittedGoalChildResult(db, child.taskId);
          await db
            .update(resultAttempts)
            .set({ summary: "Added --color-bg and --color-fg.\nMore detail below." })
            .where(eq(resultAttempts.id, submitted.attempt_id));

          await notifyGoalieOfChild(db, {
            goalTaskId: goal.taskId,
            childTaskId: child.taskId,
            reason: "review",
          });

          const pending = await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.targetAgentId, goal.coordinator.id));
          const payload = pending[0]?.payload ?? "";
          expect(payload).toContain("Call `read` on its exact attempt");
          expect(payload).toMatch(/^review: unc:\/\/[^/]+\/result\/\d+-\d+$/m);
          expect(payload).not.toContain("branch `b1`");
          expect(payload).not.toContain("a".repeat(7));
          expect(payload).not.toContain("Added --color-bg");
        }

        // --- variant: degrades gracefully when the child has no commits or summary ---
        {
          const { goal, child } = await setupGoalWithChild(db, { childReview: true });
          // No commit artifact, no summary — the hint must omit sha/summary but
          // still name the (resolvable) coordinator branch, and never throw.
          await notifyGoalieOfChild(db, {
            goalTaskId: goal.taskId,
            childTaskId: child.taskId,
            reason: "review",
          });

          const pending = await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.targetAgentId, goal.coordinator.id));
          expect(pending).toHaveLength(1);
          const payload = pending[0]?.payload ?? "";
          expect(payload).toMatch(/review/i);
          expect(payload).not.toContain("@ "); // no sha
          expect(payload).not.toContain("summary:"); // no summary
        }

        // Review preserves assessment; a child question resumes work.
        {
          const { goal, child } = await setupGoalWithChild(db, { goalieState: "idle" });
          const { runtimeId } = await createTestRuntime(db, {
            accountId: goal.accountId,
          });

          await db
            .update(tasks)
            .set({
              dormantReleasedAt: null,
            })
            .where(eq(tasks.id, goal.taskId));
          const spawnIncarnationId = crypto.randomUUID();
          const executing = await resolveTaskState(db, goal.taskId);
          if (!executing) throw new Error("goal task state missing");
          const childState = await resolveTaskState(db, child.taskId);
          if (!childState) throw new Error("child task state missing");
          await claimTaskCloseTransition(db, child.taskId, {
            commandId: `test:released-goal-child:${child.taskId}`,
            expectedRevision: childState.revision,
            ingress: "browser",
            status: "cancelled",
            cause: "user",
          });
          await expect(readTaskStatus(db, child.taskId)).resolves.toBe("cancelled");
          await expect(
            mcpSetTaskProgress(db, goalieSession(goal), {
              pct: 100,
              note: "fixture goal ready for released review",
            }),
          ).resolves.toMatchObject({ reached: true });
          const assessing = await resolveTaskState(db, goal.taskId);
          if (!assessing) throw new Error("goal assessment missing");
          expect(assessing).toMatchObject({
            revision: executing.revision + 1,
            phase: "assess",
            assessMode: "deliverable",
            activity: [],
          });

          await db
            .update(agents)
            .set({
              runtimeId,
              state: "idle",
              pid: 4242,
              executionGeneration: 3,
              turnIncarnationId: spawnIncarnationId,
            })
            .where(eq(agents.id, goal.coordinator.id));
          await seedAgentLifecycleProjection(db, goal.coordinator.id);
          expect(await resolveTaskState(db, goal.taskId)).toMatchObject({
            revision: assessing.revision,
            phase: "assess",
            assessMode: "deliverable",
          });
          expect(
            await db
              .select({ status: taskStatusSql, dormantReleasedAt: tasks.dormantReleasedAt })
              .from(tasks)
              .where(eq(tasks.id, goal.taskId)),
          ).toEqual([{ status: "review", dormantReleasedAt: null }]);

          await notifyGoalieOfChild(db, {
            goalTaskId: goal.taskId,
            childTaskId: child.taskId,
            reason: "review",
          });
          expect(await resolveTaskState(db, goal.taskId)).toMatchObject({
            revision: assessing.revision,
            phase: "assess",
            assessMode: "deliverable",
          });
          expect(
            await db
              .select({ dormantReleasedAt: tasks.dormantReleasedAt })
              .from(tasks)
              .where(eq(tasks.id, goal.taskId)),
          ).toEqual([{ dormantReleasedAt: null }]);

          const { questionTodoId } = await seedMirroredQuestion(db, goal, child);
          await notifyGoalieOfChild(db, {
            goalTaskId: goal.taskId,
            childTaskId: child.taskId,
            reason: "escalation",
            questionTodoId,
          });

          const goalRow = (await db.select().from(tasks).where(eq(tasks.id, goal.taskId)))[0];
          expect(await readTaskStatus(db, goalRow?.id)).toBe("running");
          expect(goalRow?.dormantReleasedAt).toBeNull();
        }

        // --- variant: no-ops when the goal task has no coordinator ---
        {
          const { goal, child } = await setupGoalWithChild(db, { childReview: true });
          await makeGoalCoordinatorUnavailable(db, goal);

          await expect(
            notifyGoalieOfChild(db, {
              goalTaskId: goal.taskId,
              childTaskId: child.taskId,
              reason: "review",
            }),
          ).resolves.toBe("not_applicable");

          const pending = await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.targetAgentId, goal.coordinator.id));
          expect(pending).toHaveLength(0);
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("holds a goal-child notice behind the parked incarnation, and refuses another goal's child", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        // A goalie is the only coordinator whose work arrives from another task,
        // so the sweep's member/provider wake rule would strand it: parked in
        // `assess`/`dormant` with its slot released, the notice queues against a
        // stopped agent that nothing respawns and the goal never finishes.
        const { goal, child } = await setupGoalWithChild(db, {
          goalieState: "idle",
          childReview: true,
        });
        const { runtimeId } = await createTestRuntime(db, {
          accountId: goal.accountId,
        });
        const retiringIncarnationId = await parkGoalDormant(db, goal, runtimeId);

        await notifyGoalieOfChild(db, {
          goalTaskId: goal.taskId,
          childTaskId: child.taskId,
          reason: "review",
        });

        const goalRow = (await db.select().from(tasks).where(eq(tasks.id, goal.taskId)))[0];
        expect(await readTaskStatus(db, goalRow?.id)).toBe("review");
        expect(goalRow?.dormantReleasedAt).not.toBeNull();
        expect(await resolveTaskState(db, goal.taskId)).toMatchObject({
          phase: "assess",
          assessMode: "dormant",
        });
        const parkedAgent = (
          await db.select().from(agents).where(eq(agents.id, goal.coordinator.id))
        )[0];
        expect(parkedAgent).toMatchObject({
          state: "idle",
          turnIncarnationId: retiringIncarnationId,
        });
        const pending = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, goal.coordinator.id));
        expect(pending).toHaveLength(1);
        expect(pending[0]).toMatchObject({
          taskId: goal.taskId,
          kind: "goal_child_notice",
          sourceChildTaskId: child.taskId,
          dispatchClaimedAt: null,
          deliveryAttemptId: null,
          sentSpawnIncarnationId: null,
        });
        expect(pending[0]?.payload).toContain(
          `child: ${formatTaskRef(goal.projectSlug, child.taskNumber)} (d)`,
        );
        expect(
          await db
            .select()
            .from(taskEffects)
            .where(
              and(
                eq(taskEffects.taskId, goal.taskId),
                eq(taskEffects.effectKind, "runtime_wake"),
                eq(taskEffects.target, String(goal.coordinator.id)),
              ),
            ),
        ).toHaveLength(0);
        expect(
          await db
            .select()
            .from(taskEffects)
            .where(
              and(eq(taskEffects.taskId, goal.taskId), eq(taskEffects.effectKind, "db_repair")),
            ),
        ).toHaveLength(1);
        if (!parkedAgent) throw new Error("parked goalie missing");
        expect(
          await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.targetAgentId, goal.coordinator.id)),
        ).toEqual([
          expect.objectContaining({
            dispatchClaimedAt: null,
            deliveryAttemptId: null,
            sentSpawnIncarnationId: null,
          }),
        ]);

        // --- variant: a foreign goal's child cannot wake this goal ---
        const foreign = await setupGoalWithChild(db, { goalieState: "idle" });
        await parkGoalDormant(db, foreign.goal, runtimeId);
        await notifyGoalieOfChild(db, {
          goalTaskId: foreign.goal.taskId,
          childTaskId: child.taskId,
          reason: "review",
        });
        const foreignRow = (
          await db.select().from(tasks).where(eq(tasks.id, foreign.goal.taskId))
        )[0];
        expect(foreignRow?.dormantReleasedAt).not.toBeNull();
        expect(await resolveTaskState(db, foreign.goal.taskId)).toMatchObject({
          phase: "assess",
          assessMode: "dormant",
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("drops a stamped notice when its child relation disappears before wake ownership", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { goal, child } = await setupGoalWithChild(db, { goalieState: "idle" });
        const { runtimeId } = await createTestRuntime(db, {
          accountId: goal.accountId,
        });
        await parkGoalDormant(db, goal, runtimeId);
        const [episode] = await db
          .select()
          .from(taskDormantEpisodeOwners)
          .where(eq(taskDormantEpisodeOwners.taskId, goal.taskId));
        if (!episode) throw new Error("goal dormant episode missing");
        const pendingInputId = ulid();
        await db.insert(pendingAgentInputs).values({
          id: pendingInputId,
          taskId: goal.taskId,
          targetAgentId: goal.coordinator.id,
          payload: "stale child notice",
          kind: "goal_child_notice",
          sourceChildTaskId: child.taskId,
        });
        await updateTaskPolicy(db, child.taskId, { goalTaskId: null, relatedTaskId: null });

        await expect(ensureAgentRunningForPendingInput(db, pendingInputId)).resolves.toMatchObject({
          verdict: "refused",
          resumed: false,
        });
        await expect(
          db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, pendingInputId)),
        ).resolves.toEqual([]);
        await expect(resolveTaskState(db, goal.taskId)).resolves.toMatchObject({
          phase: "assess",
          assessMode: "dormant",
        });
        expect(
          await db
            .select()
            .from(taskEffects)
            .where(
              and(eq(taskEffects.taskId, goal.taskId), eq(taskEffects.effectKind, "db_repair")),
            ),
        ).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  describe("notifyOwnerOfDescendantTask", () => {
    /** Insert a backlog task created by `creatorTaskId` (relatedTaskId link). */
    async function insertBacklogTask(
      db: TestDb,
      s: ScaffoldResult,
      creatorTaskId: string,
      number: number,
    ): Promise<string> {
      const id = await insertCreatedDraft(db, {
        projectId: s.projectId,
        creatorTaskId,
        userId: s.userId,
        number,
      });
      await db
        .update(tasks)
        .set({ slug: `backlog-${String(number)}`, title: `backlog ${String(number)}` })
        .where(eq(tasks.id, id));
      return id;
    }

    it("queues a triage notice when running, no-ops when not running, and no-ops without a live goalie", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        // --- variant: queues a triage notice to the goalie when the goal is running ---
        {
          const { goal, child } = await setupGoalWithChild(db);
          const newTaskId = await insertBacklogTask(db, goal, child.taskId, 42);

          await notifyOwnerOfDescendantTask(db, {
            ownerTaskId: goal.taskId,
            creatorTaskId: child.taskId,
            newTaskId,
          });

          const pending = await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.targetAgentId, goal.coordinator.id));
          expect(pending).toHaveLength(1);
          expect(pending[0]?.kind).toBe("goal_relation_notice");
          expect(pending[0]?.taskId).toBe(goal.taskId);
          expect(pending[0]?.payload).toMatch(/triage/i);
          expect(pending[0]?.payload).toContain(`creator task id: ${child.taskId}`);
          expect(pending[0]?.payload).toContain("creator: #2 (d)");
          expect(pending[0]?.payload).toContain(`created task id: ${newTaskId}`);
          expect(pending[0]?.payload).toContain("created task: #42 (backlog 42)");
          expect(pending[0]?.payload).toMatch(/created task ref: unc:\/\/[^/]+\/task\/42/);
          // One known task is read by ref, without listing the whole subtree.
          expect(pending[0]?.payload).toContain("cancellation");
          expect(pending[0]?.payload).toContain("`read`");
          expect(pending[0]?.payload).not.toContain("list_tasks");
          expect(pending[0]?.refId).toBe(`goal:descendant-task:${newTaskId}`);
          const [companion] = await db
            .select({ payload: events.payload })
            .from(events)
            .where(
              and(eq(events.taskId, goal.taskId), eq(events.eventType, "ChildTaskTransition")),
            );
          expect(companion?.payload).toEqual({
            type: "ChildTaskTransition",
            childTaskId: newTaskId,
            relatedTaskId: child.taskId,
            transition: "backlog_added",
          });
        }

        // --- variant: no-ops when the goal is not running (e.g. already in review) ---
        {
          const { goal, child } = await setupGoalWithChild(db);
          await claimTaskCloseTransition(db, goal.taskId, {
            status: "cancelled",
            cause: "agent",
            commandId: `test:goal-not-running:${goal.taskId}`,
            ingress: "scheduler",
          });
          const newTaskId = await insertBacklogTask(db, goal, child.taskId, 43);

          await notifyOwnerOfDescendantTask(db, {
            ownerTaskId: goal.taskId,
            creatorTaskId: child.taskId,
            newTaskId,
          });

          // Scoped to this variant's own goal coordinator — earlier variants in
          // this merged it() left unrelated pendingAgentInputs rows behind, so an
          // unfiltered select would no longer read as "nothing happened".
          const pending = await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.targetAgentId, goal.coordinator.id));
          expect(pending).toHaveLength(0);
        }

        // --- variant: no-ops when the goal has no live goalie ---
        {
          const { goal, child } = await setupGoalWithChild(db);
          await makeGoalCoordinatorUnavailable(db, goal);
          const newTaskId = await insertBacklogTask(db, goal, child.taskId, 44);

          await expect(
            notifyOwnerOfDescendantTask(db, {
              ownerTaskId: goal.taskId,
              creatorTaskId: child.taskId,
              newTaskId,
            }),
          ).resolves.toBeUndefined();

          // Goalie agent was deleted, so scope by taskId instead of targetAgentId.
          const pending = await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.taskId, goal.taskId));
          expect(pending).toHaveLength(0);
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("notifies a collab of a linked user-managed child's draft until it is triaged", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await scaffoldLinkedCollabChild(db);
        await updateTaskPolicy(db, f.child.taskId, { userManaged: true });
        const draft = await insertCreatedDraft(db, {
          projectId: f.child.projectId,
          creatorTaskId: f.child.taskId,
          userId: f.parent.userId,
          number: 800,
        });
        await notifyOwnerOfDescendantTask(db, {
          ownerTaskId: f.parent.taskId,
          creatorTaskId: f.child.taskId,
          newTaskId: draft,
        });
        const pending = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, f.parent.coordinator.id));
        expect(pending).toHaveLength(1);
        const [notice] = pending;
        if (!notice) throw new Error("collab draft notice missing");
        expect(notice.kind).toBe("goal_relation_notice");
        expect(notice.payload).toContain("A collab descendant created a backlog task");
        expect(notice.payload).toContain("promote_task_to_backlog");
        // Linked drafts are bound to their creator's admission.
        expect(childAdmissionIdFromDedupeKey(notice.notificationId)).toBe(f.admission.id);
        expect(
          await db
            .select({ id: events.id })
            .from(events)
            .where(
              and(eq(events.taskId, f.parent.taskId), eq(events.eventType, "ChildTaskTransition")),
            ),
        ).toHaveLength(1);
        // Repeat passes collapse onto the same notice.
        await notifyOwnerOfDescendantTask(db, {
          ownerTaskId: f.parent.taskId,
          creatorTaskId: f.child.taskId,
          newTaskId: draft,
        });
        expect(
          await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.targetAgentId, f.parent.coordinator.id)),
        ).toHaveLength(1);

        const current = () => draftNoticeIsCurrent(db, notice);
        expect(await current()).toBe(true);
        const allowed = () =>
          db.transaction(async (tx) =>
            linkedChildInputAllowed(tx, await childInputAdmission(tx, notice)),
          );
        expect(await allowed()).toBe(true);
        await db
          .update(taskChildAdmissions)
          .set({ childTaskId: null })
          .where(eq(taskChildAdmissions.id, f.admission.id));
        expect(await allowed()).toBe(false);
        await installLegacyTaskStatusPreset(db, draft, "running");
        expect(await current()).toBe(false);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("queues one notice per overlapping owner: a goal and the collab inside it", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { goal, child: collab } = await setupGoalWithChild(db);
        await updateTaskPolicy(db, collab.taskId, { kind: "collab" });
        await db
          .update(tasks)
          .set({ parentTaskId: goal.taskId })
          .where(eq(tasks.id, collab.taskId));
        const creator = await scaffoldTask(db, {
          accountId: goal.accountId,
          userId: goal.userId,
          withWorker: false,
          taskNumber: 3,
        });
        await updateTaskPolicy(db, creator.taskId, { projectId: goal.projectId });
        await db
          .update(tasks)
          .set({ parentTaskId: collab.taskId })
          .where(eq(tasks.id, creator.taskId));
        const draft = await insertBacklogTask(db, goal, creator.taskId, 44);
        const owners = await findDescendantTaskOwners(db, draft);
        expect(owners.map((owner) => owner.id).sort()).toEqual([goal.taskId, collab.taskId].sort());
        // Both coordinators are busy, so each notice stays pending.
        for (const owner of owners)
          await notifyOwnerOfDescendantTask(db, {
            ownerTaskId: owner.id,
            creatorTaskId: creator.taskId,
            newTaskId: draft,
          });
        const pending = await db
          .select({
            target: pendingAgentInputs.targetAgentId,
            refId: pendingAgentInputs.refId,
            notificationId: pendingAgentInputs.notificationId,
          })
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.kind, "goal_relation_notice"));
        expect(pending.map((row) => row.target).sort()).toEqual(
          [goal.coordinator.id, collab.coordinator.id].sort(),
        );
        expect(new Set(pending.map((row) => row.notificationId)).size).toBe(2);
        expect(pending.every((row) => row.refId === `goal:descendant-task:${draft}`)).toBe(true);
        for (const owner of [goal, collab]) {
          const [row] = await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.taskId, owner.taskId));
          if (!row) throw new Error("notice missing");
          expect(await draftNoticeIsCurrent(db, row)).toBe(true);
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("notifies an assessing collab but not a closed one", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const collab = await scaffoldTask(db, {
          withWorker: false,
          taskNumber: 810,
          taskStatus: "review",
        });
        await updateTaskPolicy(db, collab.taskId, { kind: "collab" });
        const child = await scaffoldTask(db, {
          accountId: collab.accountId,
          userId: collab.userId,
          withWorker: false,
          taskNumber: 811,
        });
        await updateTaskPolicy(db, child.taskId, {
          projectId: collab.projectId,
          userManaged: true,
        });
        await db
          .update(tasks)
          .set({ parentTaskId: collab.taskId })
          .where(eq(tasks.id, child.taskId));
        const notify = async (number: number) => {
          const draft = await insertCreatedDraft(db, {
            projectId: collab.projectId,
            creatorTaskId: child.taskId,
            userId: collab.userId,
            number,
          });
          await notifyOwnerOfDescendantTask(db, {
            ownerTaskId: collab.taskId,
            creatorTaskId: child.taskId,
            newTaskId: draft,
          });
          return db
            .select()
            .from(pendingAgentInputs)
            .where(
              and(
                eq(pendingAgentInputs.taskId, collab.taskId),
                eq(pendingAgentInputs.refId, `goal:descendant-task:${draft}`),
              ),
            );
        };
        expect(await notify(812)).toHaveLength(1);
        await claimTaskCloseTransition(db, collab.taskId, {
          status: "cancelled",
          cause: "user",
          commandId: "test:collab-closed",
          ingress: "browser",
        });
        expect(await notify(813)).toHaveLength(0);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("does not notify a foreign goalie through a preexisting cross-project relation", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { goal: foreignGoal } = await setupGoalWithChild(db);
        const local = await scaffoldTask(db, {
          withWorker: false,
          taskNumber: 70,
          coordinatorState: "working",
        });
        const newTaskId = await insertBacklogTask(db, local, local.taskId, 71);
        await updateTaskPolicy(db, local.taskId, {
          relatedTaskId: foreignGoal.taskId,
          goalTaskId: foreignGoal.taskId,
        });

        await notifyOwnerOfDescendantTask(db, {
          ownerTaskId: foreignGoal.taskId,
          creatorTaskId: local.taskId,
          newTaskId,
        });

        expect(
          await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.targetAgentId, foreignGoal.coordinator.id)),
        ).toHaveLength(0);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  describe("closed child notices", () => {
    const failChild = (db: TestDb, childId: string) =>
      claimTaskCloseTransition(db, childId, {
        status: "failed",
        cause: "agent_exit",
        commandId: ulid(),
        ingress: "scheduler",
      });
    const cancelChild = (db: TestDb, childId: string) =>
      claimTaskCloseTransition(db, childId, {
        status: "cancelled",
        cause: "user",
        commandId: ulid(),
        ingress: "browser",
      });
    /** A provider fact, ordered by when the provider says it happened. */
    const providerClose = (
      db: TestDb,
      childId: string,
      fact: "pr_merged" | "pr_closed",
      providerOccurredAt: Date,
    ) =>
      fact === "pr_merged"
        ? claimTaskCloseTransition(db, childId, {
            status: "completed",
            cause: "pr_merged",
            commandId: ulid(),
            ingress: "git_webhook",
            providerOccurredAt,
          })
        : claimTaskCloseTransition(db, childId, {
            status: "cancelled",
            cause: "pr_closed",
            commandId: ulid(),
            ingress: "git_webhook",
            providerOccurredAt,
          });
    const later = (minutes: number) => new Date(Date.now() + minutes * 60_000);

    async function retryChild(db: TestDb, childId: string): Promise<void> {
      const state = await resolveTaskState(db, childId);
      if (!state?.transitionId) throw new Error("closed child state missing");
      await runGuardedReopenCommand(db, {
        taskId: childId,
        terminalEventId: state.transitionId,
        commandId: ulid(),
        ingress: "browser",
        actionOwner: { ownerKind: "task", ownerId: null },
        proposal: { type: "retry_error", toPhase: "execute" },
      });
    }

    async function closedNotices(db: TestDb, childId: string) {
      return (await childStatusEffects(db, childId)).filter((row) => row.status === "closed");
    }

    /** The notice armed by the child's applied terminal fact. */
    async function currentCloseNotice(db: TestDb, childId: string) {
      const owner = (await loadTaskLifecycleReplay(db, childId)).state.terminalOwner;
      const notice = (await closedNotices(db, childId)).find(
        (row) => owner !== null && row.discriminator === owner.eventId,
      );
      if (!notice) throw new Error("closed notice was not armed");
      return notice;
    }

    const deliver = (db: TestDb, notice: { effect: TaskEffectRow }) =>
      EFFECT_HANDLERS.db_repair(notice.effect, { db });

    async function effectResult(db: TestDb, notice: { effect: TaskEffectRow }) {
      return (await db.select().from(taskEffects).where(eq(taskEffects.id, notice.effect.id)))[0]
        ?.result;
    }

    async function closedInputs(db: TestDb, goal: ScaffoldResult) {
      return db
        .select({
          id: pendingAgentInputs.id,
          refId: pendingAgentInputs.refId,
          payload: pendingAgentInputs.payload,
        })
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.targetAgentId, goal.coordinator.id),
            eq(pendingAgentInputs.kind, "child_status_notice"),
          ),
        );
    }

    async function inputFor(db: TestDb, notice: { refId: string }) {
      const [input] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.refId, notice.refId));
      return input;
    }

    /** The parent's chat rows for its children, by transition and dedupe key. */
    async function transitionRows(db: TestDb, parentTaskId: string) {
      const rows = await db
        .select({ payload: events.payload, dedupeKey: events.dedupeKey })
        .from(events)
        .where(and(eq(events.taskId, parentTaskId), eq(events.eventType, "ChildTaskTransition")));
      return rows
        .map((row) => ({
          transition: row.payload.type === "ChildTaskTransition" ? row.payload.transition : null,
          dedupeKey: row.dedupeKey,
        }))
        .sort((a, b) => (a.dedupeKey ?? "").localeCompare(b.dedupeKey ?? ""));
    }

    const companionKey = (refId: string) => `child_transition:notice:${refId}`;

    async function goalInputPushes(db: TestDb, goal: ScaffoldResult) {
      return db
        .select()
        .from(userNotifications)
        .where(
          and(
            eq(userNotifications.taskId, goal.taskId),
            eq(userNotifications.category, "goalInput"),
            eq(userNotifications.state, "pending"),
          ),
        );
    }

    it("tells the goalie a child failed once, with recovery steps and one chat row, per applied fact", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { goal, child } = await setupGoalWithChild(db);
        await failChild(db, child.taskId);
        const first = await currentCloseNotice(db, child.taskId);
        expect(first.parentTaskId).toBe(goal.taskId);
        expect(await deliver(db, first)).toMatchObject({ outcome: "succeeded" });
        const [input] = await closedInputs(db, goal);
        expect(input?.refId).toBe(first.refId);
        expect(input?.payload).toMatch(/^failed unc:\/\/[^/]+\/task\/2\n/);
        expect(input?.payload).toContain("create a replacement child for the rest or ask_user");
        expect(await transitionRows(db, goal.taskId)).toEqual([
          { transition: "failed", dedupeKey: companionKey(first.refId) },
        ]);
        // The goal is untouched: no terminal transition, no cascade.
        expect(await readTaskStatus(db, goal.taskId)).toBe("running");
        expect(await readTaskFinishedAt(db, goal.taskId)).toBeNull();

        // Replay of the reserved effect admits nothing more.
        expect(await deliver(db, first)).toMatchObject({ outcome: "succeeded" });
        expect(await closedInputs(db, goal)).toHaveLength(1);
        expect(await transitionRows(db, goal.taskId)).toHaveLength(1);

        // A revived child that fails again is a new applied fact with its own notice.
        await retryChild(db, child.taskId);
        await failChild(db, child.taskId);
        expect((await resolveTaskState(db, child.taskId))?.cycle).toBe(2);
        const second = await currentCloseNotice(db, child.taskId);
        expect(second.refId).not.toBe(first.refId);
        expect(await deliver(db, second)).toMatchObject({ outcome: "succeeded" });
        expect((await closedInputs(db, goal)).map((row) => row.refId)).toContain(second.refId);
        expect(await transitionRows(db, goal.taskId)).toHaveLength(2);
        expect(await goalInputPushes(db, goal)).toEqual([]);
      } finally {
        await flushBackgroundWork();
        await destroyTestDatabase(pglite);
      }
    });

    it.each(["no coordinator", "retired coordinator"] as const)(
      "pushes the goal owner when a failed child has %s to tell",
      async (absence) => {
        const { db, pglite } = await createTestDatabase();
        try {
          const { goal, child } = await setupGoalWithChild(db);
          if (absence === "no coordinator") await makeGoalCoordinatorUnavailable(db, goal);
          else await retireGoalie(db, goal);
          await failChild(db, child.taskId);
          const notice = await currentCloseNotice(db, child.taskId);
          expect(await deliver(db, notice)).toMatchObject({ outcome: "succeeded" });
          expect(await effectResult(db, notice)).toEqual({
            childStatusNoticeDelivery: { refId: notice.refId, via: "push" },
          });
          const card = await expectProducedNotification(
            db,
            goal,
            "goalInput",
            `child-status:${child.taskId}:failed`,
          );
          expect(card.body).toContain("failed and nobody is running the goal");
          expect(await closedInputs(db, goal)).toEqual([]);
          expect(await transitionRows(db, goal.taskId)).toEqual([]);

          // A replay pushes nothing more.
          expect(await deliver(db, notice)).toMatchObject({ outcome: "succeeded" });
          expect(await goalInputPushes(db, goal)).toHaveLength(1);

          // The goalie retries the child: the push's subject no longer holds.
          await retryChild(db, child.taskId);
          expect((await notificationRow(db, card.id)).state).toBe("resolved");
        } finally {
          await flushBackgroundWork();
          await destroyTestDatabase(pglite);
        }
      },
    );

    it("arms no notice for a child of nobody's goal", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { goal: foreignGoal } = await setupGoalWithChild(db);
        const local = await scaffoldTask(db, {
          withWorker: false,
          taskNumber: 90,
          coordinatorState: "working",
        });
        await failChild(db, local.taskId);
        expect(await closedNotices(db, local.taskId)).toEqual([]);
        expect(await closedInputs(db, foreignGoal)).toEqual([]);
        expect(await goalInputPushes(db, foreignGoal)).toEqual([]);
      } finally {
        await flushBackgroundWork();
        await destroyTestDatabase(pglite);
      }
    });

    it("delivers a notice the close armed through the effect sweep after a death before dispatch", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { goal, child } = await setupGoalWithChild(db);
        await failChild(db, child.taskId);
        expect(await closedInputs(db, goal)).toEqual([]);
        const notice = await currentCloseNotice(db, child.taskId);
        expect(notice.effect.state).toBe("pending");

        await runEffectSweep(db, { effectIds: [notice.effect.id] });
        expect((await closedInputs(db, goal)).map((row) => row.refId)).toEqual([notice.refId]);
        expect(
          (await db.select().from(taskEffects).where(eq(taskEffects.id, notice.effect.id)))[0]
            ?.state,
        ).toBe("succeeded");
        expect(await transitionRows(db, goal.taskId)).toEqual([
          { transition: "failed", dedupeKey: companionKey(notice.refId) },
        ]);
      } finally {
        await flushBackgroundWork();
        await destroyTestDatabase(pglite);
      }
    });

    it("gives each applied terminal fact of one cycle its own notice and row, and a rejected fact none", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { goal, child } = await setupGoalWithChild(db);
        await cancelChild(db, child.taskId);
        const cancelled = await currentCloseNotice(db, child.taskId);
        expect(await deliver(db, cancelled)).toMatchObject({ outcome: "succeeded" });
        expect((await inputFor(db, cancelled))?.payload).toMatch(
          /^cancelled unc:\/\/[^/]+\/task\/2$/,
        );

        // The provider merged the branch after the member cancelled: the merge owns the close.
        const mergedAt = later(1);
        expect(await providerClose(db, child.taskId, "pr_merged", mergedAt)).not.toBeNull();
        const merged = await currentCloseNotice(db, child.taskId);
        expect(merged.refId).not.toBe(cancelled.refId);
        expect(merged.effect.originCycle).toBe(cancelled.effect.originCycle);
        expect(await deliver(db, merged)).toMatchObject({ outcome: "succeeded" });
        expect((await inputFor(db, merged))?.payload).toMatch(/^completed unc:\/\/[^/]+\/task\/2$/);
        expect(await transitionRows(db, goal.taskId)).toEqual(
          [
            { transition: "cancelled", dedupeKey: companionKey(cancelled.refId) },
            { transition: "completed", dedupeKey: companionKey(merged.refId) },
          ].sort((a, b) => a.dedupeKey.localeCompare(b.dedupeKey)),
        );

        // The queued cancel copy no longer names the applied owner: dispatch retracts it.
        const queued = await inputFor(db, cancelled);
        if (!queued) throw new Error("cancelled input missing");
        expect(await childStatusInputIsCurrent(db, queued)).toBe(false);
        expect((await ensureAgentRunningForPendingInput(db, queued.id)).verdict).toBe("refused");
        expect(await inputFor(db, cancelled)).toBeUndefined();
        expect(await inputFor(db, merged)).toBeDefined();

        // A provider close that happened before the merge does not apply and arms nothing.
        const before = await closedNotices(db, child.taskId);
        await providerClose(db, child.taskId, "pr_closed", new Date(mergedAt.getTime() - 1_000));
        expect(await closedNotices(db, child.taskId)).toEqual(before);
        expect((await currentCloseNotice(db, child.taskId)).refId).toBe(merged.refId);
        const mergedInput = await inputFor(db, merged);
        if (!mergedInput) throw new Error("merged input missing");
        expect(await childStatusInputIsCurrent(db, mergedInput)).toBe(true);
      } finally {
        await flushBackgroundWork();
        await destroyTestDatabase(pglite);
      }
    });

    it.each(["delayed effect", "queued copy"] as const)(
      "drops a user cancel's %s superseded by a newer pr_closed and delivers only the provider's notice",
      async (timing) => {
        const { db, pglite } = await createTestDatabase();
        try {
          const { goal, child } = await setupGoalWithChild(db);
          await cancelChild(db, child.taskId);
          const userCancel = await currentCloseNotice(db, child.taskId);
          if (timing === "queued copy") await deliver(db, userCancel);
          await providerClose(db, child.taskId, "pr_closed", later(1));
          const providerCancel = await currentCloseNotice(db, child.taskId);
          expect(providerCancel.refId).not.toBe(userCancel.refId);

          if (timing === "delayed effect") {
            expect(await deliver(db, userCancel)).toMatchObject({ outcome: "succeeded" });
            expect(await effectResult(db, userCancel)).toEqual({
              childStatusNoticeDropped: { refId: userCancel.refId, reason: "superseded" },
            });
          } else {
            const queued = await inputFor(db, userCancel);
            if (!queued) throw new Error("user cancel input missing");
            expect((await ensureAgentRunningForPendingInput(db, queued.id)).verdict).toBe(
              "refused",
            );
          }
          expect(await inputFor(db, userCancel)).toBeUndefined();

          expect(await deliver(db, providerCancel)).toMatchObject({ outcome: "succeeded" });
          expect((await closedInputs(db, goal)).map((row) => row.refId)).toEqual([
            providerCancel.refId,
          ]);
          expect((await inputFor(db, providerCancel))?.payload).toMatch(
            /^cancelled unc:\/\/[^/]+\/task\/2$/,
          );
          const rows = await transitionRows(db, goal.taskId);
          expect(rows).toContainEqual({
            transition: "cancelled",
            dedupeKey: companionKey(providerCancel.refId),
          });
          // The queued copy's own row stays: it mirrored an input that was admitted.
          expect(rows).toHaveLength(timing === "queued copy" ? 2 : 1);
        } finally {
          await flushBackgroundWork();
          await destroyTestDatabase(pglite);
        }
      },
    );

    it("drops a predecessor retried while the goalie starts once its successor was admitted", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { goal, child } = await setupGoalWithChild(db);
        const spawnId = ulid();
        await db.insert(taskEffects).values({
          id: spawnId,
          taskId: goal.taskId,
          effectKind: "agent_spawn_request",
          target: `${String(goal.coordinator.id)}:0`,
          originCycle: 1,
          payload: { restartBudget: "charge" },
        });
        await db.update(agents).set({ pid: null }).where(eq(agents.id, goal.coordinator.id));
        await cancelChild(db, child.taskId);
        const predecessor = await currentCloseNotice(db, child.taskId);
        expect(await deliver(db, predecessor)).toEqual({
          outcome: "retryable",
          error: "parent coordinator is starting",
        });

        await providerClose(db, child.taskId, "pr_merged", later(1));
        const successor = await currentCloseNotice(db, child.taskId);
        await db.update(taskEffects).set({ state: "succeeded" }).where(eq(taskEffects.id, spawnId));
        expect(await deliver(db, successor)).toMatchObject({ outcome: "succeeded" });
        expect(await deliver(db, predecessor)).toMatchObject({ outcome: "succeeded" });
        expect(await effectResult(db, predecessor)).toEqual({
          childStatusNoticeDropped: { refId: predecessor.refId, reason: "superseded" },
        });
        expect((await closedInputs(db, goal)).map((row) => row.refId)).toEqual([successor.refId]);
        expect(await transitionRows(db, goal.taskId)).toEqual([
          { transition: "completed", dedupeKey: companionKey(successor.refId) },
        ]);
      } finally {
        await flushBackgroundWork();
        await destroyTestDatabase(pglite);
      }
    });

    it("keeps the applied owner's notice even when its event was created before the one it superseded", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { goal, child } = await setupGoalWithChild(db);
        await cancelChild(db, child.taskId);
        const userCancel = await currentCloseNotice(db, child.taskId);
        await providerClose(db, child.taskId, "pr_closed", later(1));
        const providerCancel = await currentCloseNotice(db, child.taskId);
        const [superseded] = await db
          .select({ createdAt: events.createdAt })
          .from(events)
          .where(eq(events.id, userCancel.discriminator ?? ""));
        if (!superseded) throw new Error("user cancel event missing");
        await db
          .update(events)
          .set({ createdAt: new Date(superseded.createdAt.getTime() - 60_000) })
          .where(eq(events.id, providerCancel.discriminator ?? ""));

        expect(await deliver(db, providerCancel)).toMatchObject({ outcome: "succeeded" });
        const input = await inputFor(db, providerCancel);
        if (!input) throw new Error("provider cancel input missing");
        expect(await childStatusInputIsCurrent(db, input)).toBe(true);
        expect(await deliver(db, userCancel)).toMatchObject({ outcome: "succeeded" });
        expect((await closedInputs(db, goal)).map((row) => row.refId)).toEqual([
          providerCancel.refId,
        ]);
      } finally {
        await flushBackgroundWork();
        await destroyTestDatabase(pglite);
      }
    });

    it("drops a prior cycle's failed notice after the child was retried, and after it was cancelled in the new cycle", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { goal, child } = await setupGoalWithChild(db);
        await failChild(db, child.taskId);
        const failed = await currentCloseNotice(db, child.taskId);
        await retryChild(db, child.taskId);
        // Reopened and open: the failure is no longer the child's state.
        expect(await deliver(db, failed)).toMatchObject({ outcome: "succeeded" });
        expect(await effectResult(db, failed)).toEqual({
          childStatusNoticeDropped: { refId: failed.refId, reason: "superseded" },
        });

        await cancelChild(db, child.taskId);
        const cancelled = await currentCloseNotice(db, child.taskId);
        expect(cancelled.effect.originCycle).toBe(2);
        expect(await deliver(db, cancelled)).toMatchObject({ outcome: "succeeded" });
        const inputs = await closedInputs(db, goal);
        expect(inputs.map((row) => row.refId)).toEqual([cancelled.refId]);
        expect(inputs[0]?.payload).toMatch(/^cancelled unc:\/\/[^/]+\/task\/2$/);
        expect(await transitionRows(db, goal.taskId)).toEqual([
          { transition: "cancelled", dedupeKey: companionKey(cancelled.refId) },
        ]);
      } finally {
        await flushBackgroundWork();
        await destroyTestDatabase(pglite);
      }
    });

    it("drops a delayed prior-cycle failed notice that is redelivered after a new-cycle cancel", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { goal, child } = await setupGoalWithChild(db);
        await failChild(db, child.taskId);
        const failed = await currentCloseNotice(db, child.taskId);
        await retryChild(db, child.taskId);
        await cancelChild(db, child.taskId);
        const cancelled = await currentCloseNotice(db, child.taskId);
        expect(await deliver(db, failed)).toMatchObject({ outcome: "succeeded" });
        expect(await effectResult(db, failed)).toEqual({
          childStatusNoticeDropped: { refId: failed.refId, reason: "superseded" },
        });
        expect(await deliver(db, cancelled)).toMatchObject({ outcome: "succeeded" });
        expect((await closedInputs(db, goal)).map((row) => row.payload)).toEqual([
          expect.stringMatching(/^cancelled unc:\/\/[^/]+\/task\/2$/),
        ]);
        expect(await goalInputPushes(db, goal)).toEqual([]);
      } finally {
        await flushBackgroundWork();
        await destroyTestDatabase(pglite);
      }
    });

    it("follows a consumed predecessor with its successor's notice", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { goal, child } = await setupGoalWithChild(db);
        await cancelChild(db, child.taskId);
        const userCancel = await currentCloseNotice(db, child.taskId);
        await deliver(db, userCancel);
        const consumed = await inputFor(db, userCancel);
        if (!consumed) throw new Error("user cancel input missing");
        await terminallyRemovePendingInput(db, {
          identity: pendingInputTerminalRemovalIdentity(consumed),
          reason: "consumed",
        });

        await providerClose(db, child.taskId, "pr_closed", later(1));
        const providerCancel = await currentCloseNotice(db, child.taskId);
        // Replay of the consumed predecessor admits nothing; the successor is delivered.
        expect(await deliver(db, userCancel)).toMatchObject({ outcome: "succeeded" });
        expect(await deliver(db, providerCancel)).toMatchObject({ outcome: "succeeded" });
        expect((await closedInputs(db, goal)).map((row) => row.refId)).toEqual([
          providerCancel.refId,
        ]);
        expect((await transitionRows(db, goal.taskId)).map((row) => row.dedupeKey).sort()).toEqual(
          [companionKey(userCancel.refId), companionKey(providerCancel.refId)].sort(),
        );
      } finally {
        await flushBackgroundWork();
        await destroyTestDatabase(pglite);
      }
    });

    it("rejects a cycle-1 effect left pending across a retry and cancel by the sweep's cycle fence, and retracts its queued copy", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { goal, child } = await setupGoalWithChild(db);
        await failChild(db, child.taskId);
        const pending = await currentCloseNotice(db, child.taskId);
        await retryChild(db, child.taskId);
        await cancelChild(db, child.taskId);
        const cancelled = await currentCloseNotice(db, child.taskId);
        await runEffectSweep(db, { effectIds: [pending.effect.id, cancelled.effect.id] });
        const [rejected] = await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.id, pending.effect.id));
        expect(rejected).toMatchObject({
          state: "dead",
          lastError: "pre-execution cycle fence rejected the armed effect",
          result: null,
        });
        expect((await closedInputs(db, goal)).map((row) => row.refId)).toEqual([cancelled.refId]);

        // A cycle-1 copy that was queued before the retry is retracted at dispatch.
        const second = await setupGoalWithChild(db);
        await failChild(db, second.child.taskId);
        const queuedNotice = await currentCloseNotice(db, second.child.taskId);
        await deliver(db, queuedNotice);
        await retryChild(db, second.child.taskId);
        await cancelChild(db, second.child.taskId);
        const queued = await inputFor(db, queuedNotice);
        if (!queued) throw new Error("cycle-1 input was not queued");
        expect((await ensureAgentRunningForPendingInput(db, queued.id)).verdict).toBe("refused");
        expect(await inputFor(db, queuedNotice)).toBeUndefined();
      } finally {
        await flushBackgroundWork();
        await destroyTestDatabase(pglite);
      }
    });

    it("writes no validation chat row for a settlement that lands after the goal closed", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { goal, child } = await setupGoalWithChild(db);
        const topology = await createValidatorTopology(db, goal, {
          freezeExecution: true,
          count: 1,
        });
        const result = await seedSubmittedResultV2(db, child.taskId);
        const validator = topology.validators[0];
        if (!validator) throw new Error("goal validator missing");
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
              roleSlug: validator.roleName.toLowerCase().replace(/[^a-z0-9]+/g, "_"),
              assignment: "Review the child",
            },
          ],
        });
        const [pass] = await db
          .select()
          .from(validations)
          .where(eq(validations.id, round.validations[0]?.validationId ?? "missing"));
        if (!pass?.assignmentTodoId || !pass.validatorAgentId) throw new Error("pass missing");
        // The goal closes while its pass is still running; the child stays open.
        await db
          .update(taskStates)
          .set({
            phase: "closed",
            outcome: "abandoned",
            closureCause: "user",
            finishedAt: new Date(),
          })
          .where(eq(taskStates.taskId, goal.taskId));
        await completeValidationPass(db, {
          validationId: pass.id,
          todoId: pass.assignmentTodoId,
          summary: "Pass settled after the goal closed",
          senderAgentId: pass.validatorAgentId,
          senderWire: validator.agent.wireName,
          commandId: "late-goalie-pass-complete",
        });
        const settlement = (
          await db
            .select({ payload: events.payload })
            .from(events)
            .where(and(eq(events.taskId, goal.taskId), eq(events.eventType, "SystemInput")))
        ).filter(
          (row) =>
            row.payload.type === "SystemInput" && row.payload.kind === "validation_settlement",
        );
        expect(settlement).toHaveLength(1);
        expect(
          await db
            .select()
            .from(pendingAgentInputs)
            .where(
              eq(pendingAgentInputs.notificationId, `validation-round:${round.roundId}:settlement`),
            ),
        ).toEqual([]);
        expect(await transitionRows(db, goal.taskId)).toEqual([]);
      } finally {
        await flushBackgroundWork();
        await destroyTestDatabase(pglite);
      }
    });
  });

  describe("retained goalie notices", () => {
    it("names the goal-side question mirror in an escalation and skips one without a mirror", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { goal, child } = await setupGoalWithChild(db);
        const pending = () =>
          db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.targetAgentId, goal.coordinator.id));
        await expect(
          notifyGoalieOfChild(db, {
            goalTaskId: goal.taskId,
            childTaskId: child.taskId,
            reason: "escalation",
            questionTodoId: ulid(),
          }),
        ).resolves.toBe("not_applicable");
        expect(await pending()).toEqual([]);

        const { questionTodoId, mirrorRef, mirrorSeq } = await seedMirroredQuestion(
          db,
          goal,
          child,
        );
        await notifyGoalieOfChild(db, {
          goalTaskId: goal.taskId,
          childTaskId: child.taskId,
          reason: "escalation",
          questionTodoId,
        });
        const [notice] = await pending();
        expect(notice?.payload).toMatch(
          new RegExp(
            `^A goal child escalated a question\\. Read ${mirrorRef} and use \`todos answer ${mirrorSeq} --content TEXT\` to unblock it\\.\\nchild: ${formatTaskRef(goal.projectSlug, child.taskNumber)} \\(`,
          ),
        );
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("keeps a strict Result notice retryable while the goalie is retired", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { goal, child } = await setupGoalWithChild(db);
        const { questionTodoId } = await seedMirroredQuestion(db, goal, child);
        await retireGoalie(db, goal);
        await expect(
          notifyGoalieOfChildStrict(db, {
            goalTaskId: goal.taskId,
            childTaskId: child.taskId,
            reason: "escalation",
            questionTodoId,
          }),
        ).rejects.toThrow(/Result notice not delivered: .* is retired/);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
    it.each(["delivery throws", "relation disappears"])(
      "keeps a retryable notice or falls back on lost ownership: %s",
      async (failure) => {
        const { db, pglite } = await createTestDatabase();
        const actual = await vi.importActual<typeof import("@/server/engine/user-signals")>(
          "@/server/engine/user-signals",
        );
        try {
          const { goal, child } = await setupGoalWithChild(db);
          if (failure === "delivery throws") {
            vi.mocked(deliverOrQueueToAgent).mockRejectedValueOnce(
              new Error("delivery unavailable"),
            );
          } else {
            vi.mocked(publishCommittedTaskMutation).mockImplementation(async (database, input) => {
              await actual.publishCommittedTaskMutation(database, input);
              if (input.taskId === goal.taskId) {
                await updateTaskPolicy(db, child.taskId, { goalTaskId: null });
              }
            });
          }
          await mcpAskUser(db, childCoordSession(goal, child), {
            user: "testuser",
            questions: [{ content: "Which API to use?" }],
          });
          const [childTodo] = await db.select().from(todos).where(eq(todos.taskId, child.taskId));
          const [mirror] = await db.select().from(todos).where(eq(todos.taskId, goal.taskId));
          if (failure === "delivery throws") {
            expect(childTodo).toMatchObject({ completed: false, linkedTodoId: mirror?.id });
            expect(mirror).toMatchObject({ completed: false, linkedTodoId: childTodo?.id });
            expect(
              await db
                .select()
                .from(taskEffects)
                .where(
                  and(
                    eq(taskEffects.taskId, child.taskId),
                    eq(taskEffects.effectKind, "db_repair"),
                  ),
                ),
            ).toEqual([
              expect.objectContaining({
                state: "pending",
                payload: {
                  repairKey: `goal_question_notice:${child.taskId}:${childTodo?.id ?? ""}`,
                },
              }),
            ]);
            expect(
              await db
                .select()
                .from(userNotifications)
                .where(eq(userNotifications.taskId, child.taskId)),
            ).toEqual([]);
            return;
          }
          expect(childTodo).toMatchObject({ completed: false, linkedTodoId: null });
          expect(mirror).toMatchObject({ completed: true });
          expect(mirror?.resolution).toMatch(/^cancelled: the goalie cannot receive it/);
          expect(
            await db
              .select()
              .from(userNotifications)
              .where(
                and(
                  eq(userNotifications.taskId, child.taskId),
                  eq(userNotifications.severity, "amber"),
                  eq(userNotifications.state, "pending"),
                ),
              ),
          ).toHaveLength(1);
        } finally {
          vi.mocked(publishCommittedTaskMutation).mockImplementation(
            actual.publishCommittedTaskMutation,
          );
          await destroyTestDatabase(pglite);
        }
      },
    );

    it("routes a question to the user without mirroring to a retired goalie", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        vi.clearAllMocks();
        const { goal, child } = await setupGoalWithChild(db);
        await retireGoalie(db, goal);

        await mcpAskUser(db, childCoordSession(goal, child), {
          user: "testuser",
          questions: [{ content: "Which API to use?" }],
        });

        const [childTodo] = await db
          .select()
          .from(todos)
          .where(and(eq(todos.taskId, child.taskId), eq(todos.kind, "question")));
        expect(childTodo).toMatchObject({ completed: false, linkedTodoId: null });
        const [mirror] = await db
          .select()
          .from(todos)
          .where(and(eq(todos.taskId, goal.taskId), eq(todos.kind, "question")));
        expect(mirror).toBeUndefined();
        expect(
          await db
            .select()
            .from(taskEffects)
            .where(
              and(eq(taskEffects.taskId, child.taskId), eq(taskEffects.effectKind, "db_repair")),
            ),
        ).toEqual([]);
        expect(
          await db
            .select()
            .from(userNotifications)
            .where(
              and(
                eq(userNotifications.taskId, child.taskId),
                eq(userNotifications.severity, "amber"),
                eq(userNotifications.state, "pending"),
              ),
            ),
        ).toHaveLength(1);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("retries a dropped child Result notice from an effect until the goalie can read it", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { goal, child } = await setupGoalWithChild(db);
        await db.update(tasks).set({ validationEffort: "off" }).where(eq(tasks.id, child.taskId));
        await retireGoalie(db, goal);
        const submitted = await commitResultSubmission(db, {
          taskId: child.taskId,
          projectId: child.projectId,
          coordinatorAgentId: child.coordinator.id,
          executionGeneration: 0,
          expectedCycle: 1,
          request: {
            commandId: "goal-child-submit-retired-goalie",
            summary: "Child Result ready for goalie review",
            include: [],
          },
          repository: {
            kind: "goal_child_snapshot",
            branch: "b1",
            headSha: "a".repeat(40),
            provider: "github",
            prNumber: null,
            prUrl: null,
            mergeCommitSha: null,
            providerReceipt: { source: "test" },
          },
        });
        const goalieInputs = () =>
          db
            .select({ notificationId: pendingAgentInputs.notificationId })
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.targetAgentId, goal.coordinator.id));
        expect(await goalieInputs()).toEqual([]);
        const [retry] = await db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, child.taskId),
              eq(taskEffects.effectKind, "db_repair"),
              sql`${taskEffects.payload}->>'repairKey' = ${goalResultReviewRepairKey(child.taskId, submitted.attemptId)}`,
            ),
          );
        if (!retry) throw new Error("no retry effect armed");
        expect(retry.target).toBe(goal.taskId);

        const blocked = await EFFECT_HANDLERS.db_repair(retry, { db });
        expect(blocked.outcome).toBe("retryable");
        expect("error" in blocked ? blocked.error : "").toBe("Internal server error");
        await db
          .update(agents)
          .set({ intentionalStopAt: null, stopReason: null })
          .where(eq(agents.id, goal.coordinator.id));
        expect(await EFFECT_HANDLERS.db_repair(retry, { db })).toMatchObject({
          outcome: "succeeded",
        });
        expect(await goalieInputs()).toEqual([
          { notificationId: `goal-result-review:${submitted.attemptId}` },
        ]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  describe("mirrorChildQuestionToGoalie / mcpAskUser wiring", () => {
    // Each variant below asserts on the `notifyUser` spy's call count, and the
    // per-test `beforeEach(() => vi.clearAllMocks())` only runs BETWEEN it()s —
    // not between these sequential variants. Re-clear manually at the top of
    // every variant so each sees the exact mock state it would standalone.
    it("mirrors to the goalie, falls back to human push without one, reports the boolean contract, skips a goalie's own question, and skips non-goal tasks", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        // --- variant: mirrors a goal child's ask_user question to the goalie and links both todos ---
        {
          vi.clearAllMocks();
          const { goal, child } = await setupGoalWithChild(db);
          const session = childCoordSession(goal, child);

          await mcpAskUser(db, session, {
            user: "testuser",
            questions: [{ content: "Which API to use?" }],
          });

          // Child-side (user-target) question kept.
          const childTodos = await db
            .select()
            .from(todos)
            .where(and(eq(todos.taskId, child.taskId), eq(todos.kind, "question")));
          expect(childTodos).toHaveLength(1);
          const childTodo = childTodos[0];
          expect(childTodo?.targetType).toBe("user");
          expect(childTodo?.completed).toBe(false);

          // Goal-side mirror: agent-target question aimed at the goalie.
          const goalTodos = await db
            .select()
            .from(todos)
            .where(and(eq(todos.taskId, goal.taskId), eq(todos.kind, "question")));
          expect(goalTodos).toHaveLength(1);
          const goalTodo = goalTodos[0];
          expect(goalTodo?.targetType).toBe("agent");
          expect(goalTodo?.targetAgentId).toBe(goal.coordinator.id);
          expect(goalTodo?.createdByAgentId).toBeNull();
          expect(goalTodo?.content).toContain("Which API to use?");

          // Bidirectional link.
          expect(goalTodo?.linkedTodoId).toBe(childTodo?.id);
          expect(childTodo?.linkedTodoId).toBe(goalTodo?.id);

          // Goalie nudged.
          const pending = await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.targetAgentId, goal.coordinator.id));
          expect(pending).toHaveLength(1);
          expect(pending[0]?.payload).toContain(
            `Read ${formatTodoRef(goal.projectSlug, goal.taskNumber, goalTodo?.seq ?? 0)} and use \`todos answer ${goalTodo?.seq} --content TEXT\``,
          );

          // Human web-push suppressed — the goalie is the sole active responder.
          expect(
            await db
              .select()
              .from(userNotifications)
              .where(
                and(
                  eq(userNotifications.taskId, child.taskId),
                  eq(userNotifications.severity, "amber"),
                ),
              ),
          ).toEqual([]);
        }

        // With no live goalie to route to, the child question must not
        // be silently swallowed: the mirror returns false and the human web-push
        // fires as the fallback responder.
        // --- variant: falls back to the human push when the goal has no live goalie ---
        {
          vi.clearAllMocks();
          const { goal, child } = await setupGoalWithChild(db);
          const session = childCoordSession(goal, child);
          // Remove the goalie so getCoordinatorAgentForTask returns null.
          await makeGoalCoordinatorUnavailable(db, goal);

          await mcpAskUser(db, session, {
            user: "testuser",
            questions: [{ content: "Which API to use?" }],
          });

          // No goal-side agent-target mirror was created.
          const goalAgentTodos = await db
            .select()
            .from(todos)
            .where(
              and(
                eq(todos.taskId, goal.taskId),
                eq(todos.kind, "question"),
                eq(todos.targetType, "agent"),
              ),
            );
          expect(goalAgentTodos).toHaveLength(0);

          // The child-side question is kept and the human is pinged as fallback.
          expect(
            await db
              .select()
              .from(userNotifications)
              .where(
                and(
                  eq(userNotifications.taskId, child.taskId),
                  eq(userNotifications.severity, "amber"),
                  eq(userNotifications.state, "pending"),
                ),
              ),
          ).toHaveLength(1);
        }

        // --- variant: mirrorChildQuestionToGoalie returns false when the goal has no live goalie ---
        {
          vi.clearAllMocks();
          const { goal, child } = await setupGoalWithChild(db);
          const session = childCoordSession(goal, child);
          const { todoId } = await mcpAskUser(db, session, {
            user: "testuser",
            questions: [{ content: "?" }],
          });
          // The initial ask mirrored to the live goalie; now drop the goalie and
          // re-run the mirror directly to assert the boolean contract.
          await makeGoalCoordinatorUnavailable(db, goal);
          const row = (await db.select().from(todos).where(eq(todos.id, todoId)))[0];
          if (!row) throw new Error("todo missing");
          expect(await mirrorChildQuestionToGoalie(db, row)).toBe(false);
        }

        // --- variant: does NOT mirror a goalie's own ask_user (reaches the human) ---
        {
          vi.clearAllMocks();
          const { goal } = await setupGoalWithChild(db);
          const session = goalieSession(goal);

          await mcpAskUser(db, session, { user: "testuser", questions: [{ content: "Ship it?" }] });

          // The goalie's ask_user creates a user-target question on the goal task,
          // but NO agent-target mirror.
          const agentQuestions = await db
            .select()
            .from(todos)
            .where(
              and(
                eq(todos.taskId, goal.taskId),
                eq(todos.kind, "question"),
                eq(todos.targetType, "agent"),
              ),
            );
          expect(agentQuestions).toHaveLength(0);

          const userQuestions = await db
            .select()
            .from(todos)
            .where(
              and(
                eq(todos.taskId, goal.taskId),
                eq(todos.kind, "question"),
                eq(todos.targetType, "user"),
              ),
            );
          expect(userQuestions).toHaveLength(1);

          // A goalie's own ask_user is a genuine human escalation — push fired.
          // Fire-and-forget IIFE, so wait for it (see the non-goal test's note).
          expect(
            await db
              .select()
              .from(userNotifications)
              .where(
                and(
                  eq(userNotifications.taskId, goal.taskId),
                  eq(userNotifications.severity, "amber"),
                  eq(userNotifications.state, "pending"),
                ),
              ),
          ).toHaveLength(1);
        }

        // --- variant: no-ops for a non-goal child's question todo ---
        {
          vi.clearAllMocks();
          // Regular task (no goalTaskId) with a user-target question todo.
          const s = await scaffoldTask(db, { withWorker: false });
          const { todoId } = await mcpAskUser(db, buildMcpSession(s, "coordinator"), {
            user: "testuser",
            questions: [{ content: "?" }],
          });
          // A non-goal task's ask_user still pushes to the human. The push is
          // fire-and-forget (a `void (async …)()` IIFE), so wait for it rather
          // than asserting synchronously — a sync assert both races the IIFE and,
          // on failure, tears down PGlite while its `db.select` is still in flight
          // (which deadlocks PGlite close).
          expect(
            await db
              .select()
              .from(userNotifications)
              .where(
                and(
                  eq(userNotifications.taskId, s.taskId),
                  eq(userNotifications.severity, "amber"),
                  eq(userNotifications.state, "pending"),
                ),
              ),
          ).toHaveLength(1);
          const before = await db.select().from(todos);

          const row = (await db.select().from(todos).where(eq(todos.id, todoId)))[0];
          if (!row) throw new Error("todo missing");
          await mirrorChildQuestionToGoalie(db, row);

          const after = await db.select().from(todos);
          expect(after).toHaveLength(before.length); // nothing mirrored
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  describe("propagateGoalieAnswerToChild / answerQuestionCore hook", () => {
    it("retains a failed goalie answer propagation and retries the child answer exactly once", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { goal, child } = await setupGoalWithChild(db);
        await mcpAskUser(db, childCoordSession(goal, child), {
          user: "testuser",
          questions: [{ content: "Which API?" }],
        });
        const [source] = await db.select().from(todos).where(eq(todos.taskId, goal.taskId));
        const [childTodo] = await db.select().from(todos).where(eq(todos.taskId, child.taskId));
        if (!source || !childTodo) throw new Error("missing mirror");
        vi.mocked(propagateGoalieAnswerToChild).mockRejectedValueOnce(
          new Error("child write unavailable"),
        );
        await mcpAnswerQuestion(db, goalieSession(goal), { id: source.seq, answer: "Use REST" });
        await flushBackgroundWork();
        expect((await db.select().from(todos).where(eq(todos.id, source.id)))[0]).toMatchObject({
          completed: true,
          resolution: "Use REST",
        });
        expect(
          (await db.select().from(todos).where(eq(todos.id, childTodo.id)))[0]?.completed,
        ).toBe(false);
        const [effect] = (await db.select().from(taskEffects)).filter((row) =>
          JSON.stringify(row.payload).includes(`goal_answer_propagation:${source.id}`),
        );
        expect(effect).toMatchObject({ state: "pending", lastError: "Internal server error" });
        if (!effect) throw new Error("missing answer effect");
        await runEffectSweep(db, {
          effectIds: [effect.id],
          now: await effectRetryClock(db, { effectIds: [effect.id] }),
        });
        expect((await db.select().from(todos).where(eq(todos.id, childTodo.id)))[0]).toMatchObject({
          completed: true,
          resolution: "Use REST",
        });
        const inputs = await db
          .select()
          .from(pendingAgentInputs)
          .where(
            and(
              eq(pendingAgentInputs.taskId, child.taskId),
              eq(pendingAgentInputs.kind, "question_answered"),
            ),
          );
        expect(inputs).toHaveLength(1);
        const before = await db.select().from(todos);
        // Exercise the handler's idempotence as well as the dispatcher's settled-row fence.
        await EFFECT_HANDLERS.db_repair(effect, { db });
        await dispatchGoalAnswerPropagation(db, goal.taskId, source.id);
        expect(await db.select().from(todos)).toEqual(before);
        expect(
          await db
            .select()
            .from(pendingAgentInputs)
            .where(
              and(
                eq(pendingAgentInputs.taskId, child.taskId),
                eq(pendingAgentInputs.kind, "question_answered"),
              ),
            ),
        ).toEqual(inputs);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("wakes a parked child when the goalie answers its question over MCP", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { goal, child } = await setupGoalWithChild(db, { childCoordState: "idle" });
        const { runtimeId } = await createTestRuntime(db, {
          accountId: goal.accountId,
        });
        await mcpAskUser(db, childCoordSession(goal, child), {
          user: "testuser",
          questions: [{ content: "Which API to use?" }],
        });
        await parkGoalDormant(db, child, runtimeId);
        expect(await resolveTaskState(db, child.taskId)).toMatchObject({
          phase: "assess",
          assessMode: "dormant",
        });
        const [goalTodo] = await db
          .select()
          .from(todos)
          .where(and(eq(todos.taskId, goal.taskId), eq(todos.kind, "question")));
        if (!goalTodo) throw new Error("goal-side todo missing");

        await mcpAnswerQuestion(db, goalieSession(goal), { id: goalTodo.seq, answer: "Use REST" });

        await flushBackgroundWork();
        const answers = await db
          .select()
          .from(pendingAgentInputs)
          .where(
            and(
              eq(pendingAgentInputs.targetAgentId, child.coordinator.id),
              eq(pendingAgentInputs.kind, "question_answered"),
            ),
          );
        expect(answers).toEqual([
          expect.objectContaining({ taskId: child.taskId, dispatchClaimedAt: null }),
        ]);
        expect(answers[0]?.payload).toContain("Use REST");
        // The parked coordinator still owns its dormancy stop, so the wake is
        // deferred to the stable conversation_wake owner backed by this row.
        const wakeOwners = (
          await db
            .select()
            .from(taskEffects)
            .where(
              and(eq(taskEffects.taskId, child.taskId), eq(taskEffects.effectKind, "db_repair")),
            )
        ).filter((effect) =>
          JSON.stringify(effect.payload).includes(
            `conversation_wake:${String(child.coordinator.id)}:`,
          ),
        );
        expect(wakeOwners).toEqual([
          expect.objectContaining({ conversationWakeRequiresPendingInput: true }),
        ]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("propagates a goalie answer down to unblock the child, and is idempotent once already answered", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        // --- variant: propagates a goalie answer down to and unblocks the child ---
        {
          const { goal, child } = await setupGoalWithChild(db);
          // Mirror via the real ask_user path.
          await mcpAskUser(db, childCoordSession(goal, child), {
            user: "testuser",
            questions: [{ content: "Which API to use?" }],
          });

          const goalTodo = (
            await db
              .select()
              .from(todos)
              .where(and(eq(todos.taskId, goal.taskId), eq(todos.kind, "question")))
          )[0];
          if (!goalTodo) throw new Error("goal-side todo missing");

          // Goalie answers its mirrored question.
          await mcpAnswerQuestion(db, goalieSession(goal), {
            id: goalTodo.seq,
            answer: "Use REST",
          });

          await flushBackgroundWork();
          // Goal-side completed.
          const goalAfter = (await db.select().from(todos).where(eq(todos.id, goalTodo.id)))[0];
          expect(goalAfter?.completed).toBe(true);

          // Child-side completed with the propagated answer.
          const childTodo = (
            await db
              .select()
              .from(todos)
              .where(and(eq(todos.taskId, child.taskId), eq(todos.kind, "question")))
          )[0];
          expect(childTodo?.completed).toBe(true);
          expect(childTodo?.resolution).toContain("Use REST");

          // Child coordinator (the asker) received the answer.
          const pending = await db
            .select()
            .from(pendingAgentInputs)
            .where(
              and(
                eq(pendingAgentInputs.targetAgentId, child.coordinator.id),
                eq(pendingAgentInputs.kind, "question_answered"),
              ),
            );
          expect(pending).toHaveLength(1);
          expect(pending[0]?.payload).toContain("Use REST");
        }

        // --- variant: is idempotent when the linked child question is already answered ---
        {
          const { goal, child } = await setupGoalWithChild(db);
          await mcpAskUser(db, childCoordSession(goal, child), {
            user: "testuser",
            questions: [{ content: "Which API?" }],
          });

          const childTodo = (
            await db
              .select()
              .from(todos)
              .where(and(eq(todos.taskId, child.taskId), eq(todos.kind, "question")))
          )[0];
          const goalTodo = (
            await db
              .select()
              .from(todos)
              .where(and(eq(todos.taskId, goal.taskId), eq(todos.kind, "question")))
          )[0];
          if (!childTodo || !goalTodo) throw new Error("mirror todos missing");

          // Pre-complete the child-side todo (e.g. a human answered first).
          await db
            .update(todos)
            .set({ completed: true, completedAt: new Date() })
            .where(eq(todos.id, childTodo.id));

          // Direct call must not throw and must leave the child untouched.
          await expect(
            propagateGoalieAnswerToChild(db, goalTodo, ["late answer"]),
          ).resolves.toBeUndefined();

          const childAfter = (await db.select().from(todos).where(eq(todos.id, childTodo.id)))[0];
          expect(childAfter?.completed).toBe(true);
          // No answer delivered — the child was already resolved.
          const pending = await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.targetAgentId, child.coordinator.id));
          expect(pending).toHaveLength(0);
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  describe("signals coordinator-crash wiring", () => {
    it("reports a child coordinator crash to the goalie without touching the goal or its queue, and still cascades when the GOALIE's own coordinator crashes", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        // --- variant: fails the owning goal when a goal child coordinator crashes ---
        {
          const goal = await scaffoldTask(db, {
            withWorker: false,
            taskNumber: 1,
            taskSlug: "goal-x",
            coordinatorState: "working",
          });
          await updateTaskPolicy(db, goal.taskId, { kind: "goal" });

          const { runtimeId } = await createTestRuntime(db, {
            accountId: goal.accountId,
          });
          await installRuntimeSignalAuthority(db, runtimeId);
          const child = await scaffoldTask(db, {
            accountId: goal.accountId,
            userId: goal.userId,
            withWorker: false,
            taskNumber: 2,
            taskSlug: "child-x",
            coordinatorState: "working",
            withRuntime: { coordinatorRuntimeId: runtimeId },
          });

          await updateTaskPolicy(db, child.taskId, {
            projectId: goal.projectId,
            goalTaskId: goal.taskId,
            relatedTaskId: goal.taskId,
          });
          child.projectId = goal.projectId;
          const childIdentity = await projectRunningAgent(
            db,
            child.taskId,
            child.coordinator.id,
            runtimeId,
          );

          const ctx: RuntimeSignalContext = testSignalContext({ runtimeId, ws: mockWs() });
          await handleRuntimeSignal(
            identifiedRuntimeSignal({
              type: "AgentExited",
              agentId: String(child.coordinator.id),
              exitCode: 1,
              signal: null,
              exitReason: "error",
              ...childIdentity,
            }),
            ctx,
          );
          await dispatchAgentExitRepair(db, child.taskId);

          const childRow = (await db.select().from(tasks).where(eq(tasks.id, child.taskId)))[0];
          const goalRow = (await db.select().from(tasks).where(eq(tasks.id, goal.taskId)))[0];
          expect(await readTaskStatus(db, childRow?.id)).toBe("failed"); // child's own crash cascade
          // The goal keeps running: the goalie decides what a dead child means.
          expect(await readTaskStatus(db, goalRow?.id)).toBe("running");

          const closed = (await childStatusEffects(db, child.taskId)).filter(
            (row) => row.status === "closed",
          );
          expect(closed).toHaveLength(1);
          expect(closed[0]?.discriminator).toBe(
            (await resolveTaskState(db, child.taskId))?.transitionId,
          );
          const notices = await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.refId, closed[0]?.refId ?? ""));
          expect(notices).toHaveLength(1);
          expect(notices[0]?.targetAgentId).toBe(goal.coordinator.id);
          expect(notices[0]?.payload).toMatch(/^failed unc:\/\/[^/]+\/task\/2\n/);

          // The goal remains executing so the goalie can start a replacement child.
        }

        // A goalie crash closes its owned children; it is not a child crash notice.
        // --- variant: cascades onto children when the goalie's coordinator crashes ---
        {
          const goal = await scaffoldTask(db, {
            withWorker: false,
            taskNumber: 1,
            taskSlug: "goal-y",
            coordinatorState: "working",
          });
          const { runtimeId } = await createTestRuntime(db, {
            accountId: goal.accountId,
          });
          await installRuntimeSignalAuthority(db, runtimeId);
          await updateTaskPolicy(db, goal.taskId, { kind: "goal" });
          const goalIdentity = await projectRunningAgent(
            db,
            goal.taskId,
            goal.coordinator.id,
            runtimeId,
          );

          const childId = ulid();
          await createTaskWithLifecycle(db, {
            task: withTaskExecutionPolicy({
              ...(await fixtureCodePin(db, goal.projectId)),
              id: childId,
              projectId: goal.projectId,
              number: 2,
              slug: "child-y",
              title: "child",
              content: "child",
              kind: "regular",
              goalTaskId: goal.taskId,
              parentTaskId: goal.taskId,

              createdBy: goal.userId,

              deliveryCode: "required",
              resultRequirement: "required",
            }),
            commandId: `test:goalie-crash-child:${childId}`,
            ingress: "browser",

            receipt: { scope: "project", scopeId: goal.projectId },
          });

          const ctx: RuntimeSignalContext = testSignalContext({ runtimeId, ws: mockWs() });
          await handleRuntimeSignal(
            identifiedRuntimeSignal({
              type: "AgentExited",
              agentId: String(goal.coordinator.id),
              exitCode: 1,
              signal: null,
              exitReason: "error",
              ...goalIdentity,
            }),
            ctx,
          );
          await dispatchAgentExitRepair(db, goal.taskId);

          expect(
            await readTaskStatus(
              db,
              (await db.select().from(tasks).where(eq(tasks.id, goal.taskId)))[0]?.id,
            ),
          ).toBe("failed");
          const childRow = (await db.select().from(tasks).where(eq(tasks.id, childId)))[0];
          expect(await readTaskStatus(db, childRow?.id)).toBe("cancelled");
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});
it("fails closed for a legacy foreign goal relation before review or question disclosure", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const { goal: foreignGoal } = await setupGoalWithChild(db);
    const local = await scaffoldTask(db, {
      withWorker: false,
      taskNumber: 80,
      coordinatorState: "working",
    });
    await updateTaskPolicy(db, local.taskId, { goalTaskId: foreignGoal.taskId });

    await notifyGoalieOfChild(db, {
      goalTaskId: foreignGoal.taskId,
      childTaskId: local.taskId,
      reason: "review",
    });
    await mcpAskUser(db, buildMcpSession(local, "coordinator"), {
      user: "testuser",
      questions: [{ content: "private local question" }],
    });

    expect(
      await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, foreignGoal.coordinator.id)),
    ).toHaveLength(0);
    const foreignTodos = await db.select().from(todos).where(eq(todos.taskId, foreignGoal.taskId));
    expect(foreignTodos.some((todo) => todo.content.includes("private local question"))).toBe(
      false,
    );
  } finally {
    await destroyTestDatabase(pglite);
  }
});

describe("member-managed child status notices", () => {
  async function armStatus(
    db: TestDb,
    childId: string,
    status: "member_approved",
    attemptId: string,
  ) {
    const armed = await db.transaction((tx) =>
      armChildStatusNotice(tx, { childId, status, discriminator: attemptId }),
    );
    if (!armed) throw new Error("status effect was not armed");
    const armedStatus = (await childStatusEffects(db, childId)).find(
      (row) => row.status === status && row.discriminator === attemptId,
    );
    if (!armedStatus) throw new Error("status effect was not armed");
    return { refId: armedStatus.refId, effect: armedStatus.effect };
  }

  /** A member cancel: the terminal transaction arms the `closed` notice keyed by its event. */
  async function cancelAndReadNotice(db: TestDb, childId: string) {
    await claimTaskCloseTransition(db, childId, {
      status: "cancelled",
      cause: "user",
      commandId: ulid(),
      ingress: "browser",
    });
    const eventId = (await resolveTaskState(db, childId))?.transitionId;
    const armed = (await childStatusEffects(db, childId)).find(
      (row) => row.status === "closed" && row.discriminator === eventId,
    );
    if (!armed || !eventId) throw new Error("closed status effect was not armed");
    return { refId: armed.refId, effect: armed.effect, eventId };
  }

  async function approve(
    db: TestDb,
    goal: ScaffoldResult,
    child: ScaffoldResult,
    attempt: { result_id: string; attempt_id: string },
  ) {
    await db.insert(resultAttemptMemberApprovals).values({
      id: ulid(),
      projectId: child.projectId,
      taskId: child.taskId,
      resultId: attempt.result_id,
      attemptId: attempt.attempt_id,
      parentTaskId: goal.taskId,
      actorUserId: goal.userId,
      commandId: ulid(),
      requestHash: "a".repeat(64),
    });
  }

  it("queues only status and task ref once, including replay after consumption", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { goal, child } = await setupGoalWithChild(db);
      await updateTaskPolicy(db, child.taskId, { userManaged: true });
      const { refId, effect, eventId } = await cancelAndReadNotice(db, child.taskId);
      expect(
        await db.transaction((tx) =>
          armChildStatusNotice(tx, {
            childId: child.taskId,
            status: "closed",
            discriminator: eventId,
          }),
        ),
      ).toBe(false);
      expect(await EFFECT_HANDLERS.db_repair(effect, { db })).toMatchObject({
        outcome: "succeeded",
      });
      const [input] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.refId, refId));
      expect(input).toMatchObject({
        taskId: goal.taskId,
        sourceChildTaskId: child.taskId,
        kind: "child_status_notice",
      });
      expect(input?.payload).toMatch(/^cancelled unc:\/\/[^/]+\/task\/2$/);
      expect(
        (await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id)))[0]?.result,
      ).toEqual({ childStatusNoticeDelivery: { refId } });
      if (!input) throw new Error("status input missing");
      await terminallyRemovePendingInput(db, {
        identity: pendingInputTerminalRemovalIdentity(input),
        reason: "consumed",
      });
      await EFFECT_HANDLERS.db_repair(effect, { db });
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.refId, refId)),
      ).toEqual([]);
    } finally {
      await flushBackgroundWork();
      await destroyTestDatabase(pglite);
    }
  });

  it("admits status-only input through delivery for a non-goal parent", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { goal, child } = await setupGoalWithChild(db);
      await updateTaskPolicy(db, goal.taskId, { kind: "collab" });
      await updateTaskPolicy(db, child.taskId, {
        goalTaskId: null,
        parentTaskId: goal.taskId,
        userManaged: true,
      });
      const { refId } = await cancelAndReadNotice(db, child.taskId);
      expect(
        await deliverOrQueueToAgent(db, {
          taskId: goal.taskId,
          targetAgentId: goal.coordinator.id,
          sourceChildTaskId: child.taskId,
          kind: "child_status_notice",
          refId: refId,
          notificationId: refId,
          payload: "cancelled unc://test/task/2",
          interruptAfterInput: false,
          forceQueue: true,
        }),
      ).not.toMatchObject({ outcome: "dropped" });
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.refId, refId)),
      ).toHaveLength(1);
    } finally {
      await flushBackgroundWork();
      await destroyTestDatabase(pglite);
    }
  });

  it("retries transient coordinator absence, but succeeds on retirement without fallback", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { goal, child } = await setupGoalWithChild(db);
      await updateTaskPolicy(db, child.taskId, { userManaged: true });
      await makeGoalCoordinatorUnavailable(db, goal);
      const { refId, effect } = await cancelAndReadNotice(db, child.taskId);
      expect(await EFFECT_HANDLERS.db_repair(effect, { db })).toMatchObject({
        outcome: "retryable",
      });
      await db
        .update(agents)
        .set({ stopReason: RETIRED_STOP_REASON, intentionalStopAt: new Date() })
        .where(eq(agents.id, goal.coordinator.id));
      expect(await EFFECT_HANDLERS.db_repair(effect, { db })).toMatchObject({
        outcome: "succeeded",
      });
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.refId, refId)),
      ).toEqual([]);
      expect(
        (await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id)))[0]?.result,
      ).toEqual({ childStatusNoticeDropped: { refId, reason: "recipient_unavailable" } });
    } finally {
      await flushBackgroundWork();
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["closed_parent", "cleared_relation"] as const)(
    "settles %s without fallback",
    async (reason) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { goal, child } = await setupGoalWithChild(db);
        await updateTaskPolicy(db, child.taskId, { userManaged: true });
        const { refId, effect } = await cancelAndReadNotice(db, child.taskId);
        if (reason === "closed_parent")
          await claimTaskCloseTransition(db, goal.taskId, {
            status: "cancelled",
            cause: "user",
            commandId: ulid(),
            ingress: "browser",
          });
        else await updateTaskPolicy(db, child.taskId, { parentTaskId: null });
        expect(await EFFECT_HANDLERS.db_repair(effect, { db })).toMatchObject({
          outcome: "succeeded",
        });
        expect(
          (await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id)))[0]?.result,
        ).toEqual({
          childStatusNoticeDropped: {
            refId,
            reason: reason === "closed_parent" ? "parent_closed" : "not_parent",
          },
        });
        expect(
          await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.refId, refId)),
        ).toEqual([]);
      } finally {
        await flushBackgroundWork();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("arms no status notice for a Result submission or its command replay", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { child } = await setupGoalWithChild(db);
      await updateTaskPolicy(db, child.taskId, { userManaged: true });
      await db.update(tasks).set({ validationEffort: "off" }).where(eq(tasks.id, child.taskId));
      const input = {
        taskId: child.taskId,
        projectId: child.projectId,
        coordinatorAgentId: child.coordinator.id,
        executionGeneration: 0,
        expectedCycle: 1,
        request: { commandId: ulid(), summary: "Private child summary", include: [] },
        repository: {
          kind: "goal_child_snapshot" as const,
          branch: "b1",
          headSha: "a".repeat(40),
          provider: "github" as const,
          prNumber: null,
          prUrl: null,
          mergeCommitSha: null,
          providerReceipt: { source: "test" },
        },
      };
      await commitResultSubmission(db, input);
      await commitResultSubmission(db, input);
      expect(await childStatusEffects(db, child.taskId)).toEqual([]);
    } finally {
      await flushBackgroundWork();
      await destroyTestDatabase(pglite);
    }
  });

  it("arms a closed ref-only notice from the terminal winner and admits closed children", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { child } = await setupGoalWithChild(db);
      await updateTaskPolicy(db, child.taskId, { userManaged: true });
      await claimTaskCloseTransition(db, child.taskId, {
        status: "failed",
        cause: "agent_exit",
        commandId: ulid(),
        ingress: "scheduler",
      });
      const marker = (await childStatusEffects(db, child.taskId)).find(
        (row) => row.status === "closed",
      );
      if (!marker) throw new Error("terminal status effect missing");
      const { effect } = marker;
      await EFFECT_HANDLERS.db_repair(effect, { db });
      const [input] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.refId, marker.refId));
      // A member-routed child discloses only its outcome: no recovery steps.
      expect(input?.payload).toMatch(/^failed unc:\/\/[^/]+\/task\/2$/);
      if (!input) throw new Error("closed status input missing");
      expect(await childStatusInputIsCurrent(db, input)).toBe(true);
    } finally {
      await flushBackgroundWork();
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["before_materialization", "queued_for_wake", "superseded_attempt"] as const)(
    "fences stale exact-attempt approval %s",
    async (timing) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { goal, child } = await setupGoalWithChild(db);
        await updateTaskPolicy(db, child.taskId, { userManaged: true });
        const attempt = await seedSubmittedGoalChildResult(db, child.taskId);
        await approve(db, goal, child, attempt);
        const { refId, effect } = await armStatus(
          db,
          child.taskId,
          "member_approved",
          attempt.attempt_id,
        );
        if (timing !== "before_materialization") {
          await EFFECT_HANDLERS.db_repair(effect, { db });
          const [input] = await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.refId, refId));
          if (!input) throw new Error("approval input missing");
          expect(await childStatusInputIsCurrent(db, input)).toBe(true);
        }
        if (timing === "superseded_attempt") {
          const [prior] = await db
            .select()
            .from(resultAttempts)
            .where(eq(resultAttempts.id, attempt.attempt_id));
          if (!prior) throw new Error("approved attempt missing");
          const nextId = ulid();
          await db
            .insert(resultAttempts)
            .values({ ...prior, id: nextId, commandId: ulid(), attemptNumber: 2 });
          await db
            .update(taskResults)
            .set({ currentAttemptId: nextId })
            .where(eq(taskResults.id, attempt.result_id));
        } else {
          await db
            .update(resultAttempts)
            .set({ state: "invalidated" })
            .where(eq(resultAttempts.id, attempt.attempt_id));
        }
        if (timing !== "before_materialization") {
          const [input] = await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.refId, refId));
          if (!input) throw new Error("queued approval input missing");
          expect((await ensureAgentRunningForPendingInput(db, input.id)).verdict).toBe("refused");
        } else {
          await EFFECT_HANDLERS.db_repair(effect, { db });
          expect(
            (await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id)))[0]?.result,
          ).toEqual({ childStatusNoticeDropped: { refId, reason: "stale_attempt" } });
        }
        expect(
          await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.refId, refId)),
        ).toEqual([]);
      } finally {
        await flushBackgroundWork();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("does not materialize member approval without exact approval evidence", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { child } = await setupGoalWithChild(db);
      await updateTaskPolicy(db, child.taskId, { userManaged: true });
      const attempt = await seedSubmittedGoalChildResult(db, child.taskId);
      const { refId, effect } = await armStatus(
        db,
        child.taskId,
        "member_approved",
        attempt.attempt_id,
      );
      await EFFECT_HANDLERS.db_repair(effect, { db });
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.refId, refId)),
      ).toEqual([]);
      expect(
        (await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id)))[0]?.result,
      ).toEqual({ childStatusNoticeDropped: { refId, reason: "stale_attempt" } });
    } finally {
      await flushBackgroundWork();
      await destroyTestDatabase(pglite);
    }
  });
});

/** A collab parent with a direct child in a linked project and its retained admission. */
async function linkedFixture(
  db: TestDb,
  userManaged = false,
  planning = false,
  withWorker = false,
) {
  const parent = await scaffoldTask(db, { withWorker: false });
  await updateTaskPolicy(db, parent.taskId, { kind: "collab", deliveryCode: "not_required" });
  const child = await scaffoldTask(db, {
    accountId: parent.accountId,
    userId: parent.userId,
    taskSlug: "linked-child",
    withWorker,
    taskStatus: planning ? "planning" : "running",
  });
  await updateTaskPolicy(db, child.taskId, {
    parentTaskId: parent.taskId,
    userManaged,
    deliveryCode: "not_required",
  });
  const linkId = ulid();
  await db.insert(projectLinks).values({
    id: linkId,
    accountId: parent.accountId,
    sourceProjectId: parent.projectId,
    targetProjectId: child.projectId,
  });
  const admission = await db.transaction((tx) =>
    insertChildAdmission(tx, {
      id: ulid(),
      accountId: parent.accountId,
      parentTaskId: parent.taskId,
      parentTaskIdentity: parent.taskId,
      childTaskId: child.taskId,
      childTaskIdentity: child.taskId,
      sourceProjectId: parent.projectId,
      sourceProjectIdentity: parent.projectId,
      targetProjectId: child.projectId,
      targetProjectIdentity: child.projectId,
      childNumber: child.taskNumber,
      principalUserId: parent.userId,
      admissionSource: {
        kind: "collab_parent",
        parentTaskId: parent.taskId,
        principalSource: { sourceTaskId: parent.taskId, loopRevisionId: null },
        createCommandId: "collab:create",
        requestHash: "collab:hash",
      },
    }),
  );
  return { parent, child, linkId, admission };
}

describe("collab linked child content transport", () => {
  it("mirrors an Other child's question with retained provenance and propagates the parent's answer", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { parent, child, admission } = await linkedFixture(db);
      await mcpAskUser(
        db,
        buildMcpSession(child, "coordinator", { contentParentTaskId: parent.taskId }),
        {
          user: "testuser",
          questions: [{ content: "Which linked API?" }],
        },
      );
      const [mirror] = await db.select().from(todos).where(eq(todos.taskId, parent.taskId));
      expect(mirror).toMatchObject({
        childAdmissionId: admission.id,
        targetType: "agent",
        completed: false,
      });
      if (!mirror) throw new Error("linked question mirror missing");
      const [upward] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, parent.taskId));
      expect(upward?.notificationId).toMatch(new RegExp(`^child-admission:${admission.id}:`));
      expect(upward?.payload).toContain(
        `A child escalated a question. Read ${formatTodoRef(parent.projectSlug, parent.taskNumber, mirror.seq)} and use \`todos answer ${mirror.seq} --content TEXT\` to unblock it.\nchild: ${formatTaskRef(child.projectSlug, child.taskNumber)} (`,
      );
      const transcript = await db.select().from(events).where(eq(events.taskId, parent.taskId));
      expect(
        transcript.some(
          (row) =>
            row.dedupeKey?.startsWith(`child-admission:${admission.id}:`) &&
            row.payload.type === "SystemInput" &&
            row.payload.data?.childAdmissionId === admission.id,
        ),
      ).toBe(true);
      await mcpAnswerQuestion(
        db,
        buildMcpSession(parent, "coordinator", { taskKind: "collab", childParent: "collab" }),
        { id: mirror.seq, answer: "Use the documented API" },
      );
      await flushBackgroundWork();
      await dispatchGoalAnswerPropagation(db, parent.taskId, mirror.id);
      const [question] = await db
        .select()
        .from(todos)
        .where(eq(todos.id, mirror.linkedTodoId ?? ""));
      expect(question).toMatchObject({ completed: true, resolution: "Use the documented API" });
      const [answer] = await db
        .select()
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.taskId, child.taskId),
            eq(pendingAgentInputs.kind, "question_answered"),
          ),
        );
      expect(answer?.notificationId).toMatch(new RegExp(`^child-admission:${admission.id}:`));
      expect(
        (await db.select().from(todos).where(eq(todos.id, mirror.id)))[0]?.childAdmissionId,
      ).toBe(admission.id);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([false, true])(
    "attaches documents a collab's answer cites to the asking child (stale=%s)",
    async (stale) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { parent, child } = await linkedFixture(db);
        const spec = await createDocumentAsHuman(
          db,
          { projectId: parent.projectId, userId: parent.userId },
          {
            placement: "library",
            title: "API spec",
            kind: GENERAL_DOCUMENT_KIND_NAME,
            body: "# API",
            rationale: "Cited by the collab's answer.",
          },
        );
        const makeWireframe = async (host: ScaffoldResult) => {
          const wireframe = await createWireframe({
            db,
            actor: { kind: "human", projectId: host.projectId, userId: host.userId },
            document: wireframeCopy(createNeutralElements()),
            command: { id: `mirror-wireframe:${host.taskId}`, requestHash: "0".repeat(64) },
            rationale: "Cited in the answer",
            sourceTaskId: host.taskId,
          });
          await db.transaction((tx) =>
            associateWireframeWithTask(tx, {
              projectId: host.projectId,
              taskId: host.taskId,
              ref: wireframe.ref,
            }),
          );
          return wireframe;
        };
        const foreign = await makeWireframe(parent);
        const local = await makeWireframe(child);
        const missing = `unc://${child.projectSlug}/wireframe/99999`;
        await mcpAskUser(
          db,
          buildMcpSession(child, "coordinator", { contentParentTaskId: parent.taskId }),
          { user: "testuser", questions: [{ content: "Which linked API?" }] },
        );
        const [mirror] = await db.select().from(todos).where(eq(todos.taskId, parent.taskId));
        if (!mirror?.linkedTodoId) throw new Error("linked question mirror missing");
        if (stale)
          await db
            .update(todos)
            .set({ completed: true, resolution: "Answered elsewhere" })
            .where(eq(todos.id, mirror.linkedTodoId));
        const text = `Use ${spec.resultRef.replace(/-\d+$/, "")}, ${foreign.ref}, and ${local.ref}. Replace ${missing}.`;
        const session = buildMcpSession(parent, "coordinator", {
          taskKind: "collab",
          childParent: "collab",
        });
        if (!stale) {
          await expect(
            mcpAnswerQuestion(db, session, {
              id: mirror.seq,
              answer: `${text} Also use unc://${parent.projectSlug}/wireframe/99999.`,
            }),
          ).rejects.toThrow("not readable");
          const [open] = await db.select().from(todos).where(eq(todos.id, mirror.id));
          expect(open?.completed).toBe(false);
          expect(
            await db
              .select()
              .from(taskAttachments)
              .where(
                and(
                  eq(taskAttachments.taskId, child.taskId),
                  eq(taskAttachments.kind, "wireframeRevision"),
                ),
              ),
          ).toEqual([]);
        }
        await mcpAnswerQuestion(db, session, { id: mirror.seq, answer: text });
        await flushBackgroundWork();
        await dispatchGoalAnswerPropagation(db, parent.taskId, mirror.id);
        const attached = await db
          .select()
          .from(taskAttachments)
          .where(eq(taskAttachments.taskId, child.taskId));
        expect(
          attached
            .filter((row) => row.kind === "document")
            .map((row) => [row.documentId, row.agentAccess]),
        ).toEqual(stale ? [] : [[spec.id, "read"]]);
        expect(
          attached
            .filter((row) => row.kind === "wireframeRevision")
            .map((row) => row.wireframeRevisionId)
            .sort(),
        ).toEqual(stale ? [] : [foreign.id, local.id].sort());
        const [question] = await db.select().from(todos).where(eq(todos.id, mirror.linkedTodoId));
        expect(question).toMatchObject({
          completed: true,
          resolution: stale ? "Answered elsewhere" : text,
        });
        if (!stale) {
          expect(
            await assertRefReadableInTransaction(
              db,
              buildMcpSession(child, "coordinator"),
              foreign.ref,
            ),
          ).toMatchObject({ branch: "attachment" });
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("routes Other Result review and closed notices without goal integration instructions", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { parent, child, admission } = await linkedFixture(db);
      const result = await seedSubmittedGoalChildResult(db, child.taskId);
      vi.mocked(resultAssessmentSafetyBlocker).mockResolvedValue(null);
      const review = {
        goalTaskId: parent.taskId,
        childTaskId: child.taskId,
        attemptId: result.attempt_id,
        reason: "review" as const,
      };
      expect(await notifyGoalieOfChildStrict(db, review)).toBe("durably_queued");
      const [notice] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, parent.taskId));
      expect(notice?.notificationId).toMatch(
        new RegExp(`^child-admission:${admission.id}:goal-result-review:`),
      );
      expect(notice?.payload).toContain("Consult members before accepting");
      expect(notice?.payload).not.toContain("request_validation");
      expect(notice?.payload).not.toContain("merge into the goal");
      // A re-sent review of the same attempt keeps its one chat row.
      await notifyGoalieOfChildStrict(db, review);
      const reviewRows = await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, parent.taskId), eq(events.eventType, "ChildTaskTransition")));
      expect(reviewRows.map((row) => row.payload)).toEqual([
        {
          type: "ChildTaskTransition",
          childTaskId: child.taskId,
          transition: "result_submitted",
          attemptId: result.attempt_id,
        },
      ]);
      expect(reviewRows[0]?.dedupeKey).toMatch(new RegExp(`^child-admission:${admission.id}:`));

      await claimTaskCloseTransition(db, child.taskId, {
        status: "failed",
        cause: "runtime",
        commandId: ulid(),
        ingress: "scheduler",
        eagerDevNotification: false,
      });
      const closed = (await childStatusEffects(db, child.taskId)).find(
        (row) => row.status === "closed",
      );
      if (!closed) throw new Error("closed notice was not armed");
      expect(closed.parentTaskId).toBe(parent.taskId);
      expect(await EFFECT_HANDLERS.db_repair(closed.effect, { db })).toMatchObject({
        outcome: "succeeded",
      });
      const [failed] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.refId, closed.refId));
      expect(failed?.notificationId).toMatch(new RegExp(`^child-admission:${admission.id}:`));
      expect(failed?.payload).toContain("consult members");
      expect(failed?.payload).not.toContain("goal");
      const failedRows = (
        await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, parent.taskId), eq(events.eventType, "ChildTaskTransition")))
      ).filter(
        (row) => row.payload.type === "ChildTaskTransition" && row.payload.transition === "failed",
      );
      expect(failedRows).toHaveLength(1);
      expect(failedRows[0]?.dedupeKey).toMatch(new RegExp(`^child-admission:${admission.id}:`));
    } finally {
      await flushBackgroundWork();
      await destroyTestDatabase(pglite);
    }
  });

  it("settles the parent mirror when a member dismisses an Other child's question", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { parent, child } = await linkedFixture(db);
      const { todoId, id: todoSeq } = await mcpAskUser(
        db,
        buildMcpSession(child, "coordinator", { contentParentTaskId: parent.taskId }),
        { user: "testuser", questions: [{ content: "Which linked API?" }] },
      );
      expect(child.projectId).not.toBe(parent.projectId);
      const parentCardSeq = async () => {
        const [row] = await db
          .select({ seq: tasks.cardChangeSeq })
          .from(tasks)
          .where(eq(tasks.id, parent.taskId));
        return row?.seq ?? 0;
      };
      const before = await parentCardSeq();
      await dismissQuestionAsUser(db, {
        todoSeq,
        message: "not needed",
        userWire: "user_testuser",
        taskId: child.taskId,
      });
      const [mirror] = await db.select().from(todos).where(eq(todos.taskId, parent.taskId));
      expect(mirror).toMatchObject({ linkedTodoId: todoId, completed: true });
      // The parent's card publishes in the parent's project.
      expect(await parentCardSeq()).toBeGreaterThan(before);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("resends a collab child's Result notice deferred by a live worker once quiescence runs", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { goal: parent, child } = await setupGoalWithChild(db);
      await updateTaskPolicy(db, parent.taskId, { kind: "collab" });
      await updateTaskPolicy(db, child.taskId, {
        goalTaskId: null,
        parentTaskId: parent.taskId,
        userManaged: false,
      });
      const submitted = await seedSubmittedGoalChildResult(db, child.taskId);
      vi.mocked(resultAssessmentSafetyBlocker).mockResolvedValue("worker_not_stopped");
      expect(
        await maybeNotifyGoalieOfResultAttempt(db, {
          taskId: child.taskId,
          attemptId: submitted.attempt_id,
        }),
      ).toBe("deferred");
      expect(await goalieReviewNoticeQueued(db, submitted.attempt_id)).toBe(false);

      // The worker stops; its settlement runs the child's quiescence.
      vi.mocked(resultAssessmentSafetyBlocker).mockResolvedValue(null);
      await handleTaskQuiescence(db, child.taskId, { propagateErrors: true });
      const [notice] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.notificationId, `goal-result-review:${submitted.attempt_id}`));
      expect(notice).toMatchObject({
        taskId: parent.taskId,
        targetAgentId: parent.coordinator.id,
        sourceChildTaskId: child.taskId,
      });

      // Changes requested: attempt 2 of the same Result is deferred the same way.
      const [first] = await db
        .select()
        .from(resultAttempts)
        .where(eq(resultAttempts.id, submitted.attempt_id));
      if (!first) throw new Error("first attempt missing");
      await db
        .update(resultAttempts)
        .set({ state: "changes_requested" })
        .where(eq(resultAttempts.id, submitted.attempt_id));
      const resubmitted = { attempt_id: ulid() };
      await db.insert(resultAttempts).values({
        id: resubmitted.attempt_id,
        projectId: first.projectId,
        taskId: child.taskId,
        resultId: submitted.result_id,
        cycle: first.cycle,
        attemptNumber: 2,
        coordinatorAgentId: first.coordinatorAgentId,
        commandId: `resubmit:${resubmitted.attempt_id}`,
        summary: "Resubmitted after changes",
        requestHash: "2".repeat(64),
        validationRequired: false,
      });
      await db
        .update(taskResults)
        .set({ currentAttemptId: resubmitted.attempt_id })
        .where(eq(taskResults.id, submitted.result_id));
      vi.mocked(resultAssessmentSafetyBlocker).mockResolvedValue("worker_not_stopped");
      expect(
        await maybeNotifyGoalieOfResultAttempt(db, {
          taskId: child.taskId,
          attemptId: resubmitted.attempt_id,
        }),
      ).toBe("deferred");
      expect(await goalieReviewNoticeQueued(db, resubmitted.attempt_id)).toBe(false);
      vi.mocked(resultAssessmentSafetyBlocker).mockResolvedValue(null);
      await handleTaskQuiescence(db, child.taskId, { propagateErrors: true });
      const notices = await db
        .select({ notificationId: pendingAgentInputs.notificationId })
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, parent.coordinator.id));
      expect(notices.map((row) => row.notificationId)).toEqual(
        expect.arrayContaining([
          `goal-result-review:${submitted.attempt_id}`,
          `goal-result-review:${resubmitted.attempt_id}`,
        ]),
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("routes Plan approval and finding escalation to the collab parent", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { parent, child, admission } = await linkedFixture(db, false, true, true);
      await updateTaskPolicy(db, child.taskId, { requirePlanApproval: true });
      const submitted = await mcpSubmitPlan(
        db,
        buildMcpSession(child, "coordinator", { contentParentTaskId: parent.taskId }),
        "A linked child Plan.",
      );
      expect(submitted.approval_status).toBe("pending");
      await flushBackgroundWork();
      const planNotices = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, parent.taskId));
      expect(
        planNotices.some(
          (row) =>
            row.refId === `goal-plan-review:${submitted.planId}` &&
            row.notificationId?.startsWith(`child-admission:${admission.id}:`),
        ),
      ).toBe(true);
      expect(
        planNotices.find((row) => row.refId === `goal-plan-review:${submitted.planId}`)?.payload,
      ).not.toContain("request_validation");
      const planRows = await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, parent.taskId), eq(events.eventType, "ChildTaskTransition")));
      expect(planRows.map((row) => row.payload)).toEqual([
        {
          type: "ChildTaskTransition",
          childTaskId: child.taskId,
          transition: "plan_submitted",
          planId: submitted.planId,
        },
      ]);
      expect(planRows[0]?.dedupeKey).toMatch(new RegExp(`^child-admission:${admission.id}:`));
      if (!child.worker) throw new Error("linked validator missing");
      await makeWorkerValidator(db, child.workerRoleId);
      const validationId = ulid();
      await db.insert(validations).values({
        id: validationId,
        projectId: child.projectId,
        number: 81001,
        taskId: child.taskId,
        kind: "result",
        status: "running",
        validatorAgentId: child.worker.id,
      });
      const finding = await reportFinding(db, {
        validationId,
        callerAgentId: child.worker.id,
        commandId: "linked-finding",
        severity: "MAJOR",
        title: "Choose the target API",
        needsDecision: true,
        proposal: "Which API should the child use?",
      });
      await db
        .update(validations)
        .set({ status: "completed", completedAt: new Date() })
        .where(eq(validations.id, validationId));
      await decideFinding(db, {
        findingId: finding.id,
        commandId: "linked-escalation",
        actor: { kind: "coordinator", agentId: child.coordinator.id },
        decision: "needs_decision",
        comment: "Which API?",
        options: ["Use A.", "Use B."],
      });
      await flushGoalieOwnerNotificationIntents(db, { taskId: child.taskId });
      const [intent] = await db
        .select()
        .from(ownerNotificationIntents)
        .where(eq(ownerNotificationIntents.taskId, child.taskId));
      expect(intent?.consumedAt).not.toBeNull();
      const [notice] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.refId, `finding-decision:${intent?.decisionId ?? ""}`));
      expect(notice?.notificationId).toMatch(new RegExp(`^child-admission:${admission.id}:`));
      expect(notice?.payload).toContain("Consult members");
      expect(notice?.payload).not.toContain("approved goal");
      const companion = (
        await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, parent.taskId), eq(events.eventType, "ChildTaskTransition")))
      ).find((row) => row.id !== planRows[0]?.id);
      expect(companion?.dedupeKey).toMatch(new RegExp(`^child-admission:${admission.id}:`));
      expect(companion?.payload).toEqual({
        type: "ChildTaskTransition",
        childTaskId: child.taskId,
        transition: "escalated_finding",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps user-managed Code children on the members' content route", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { parent, child } = await linkedFixture(db, true);
      await updateTaskPolicy(db, child.taskId, { deliveryCode: "required" });
      await mcpAskUser(db, buildMcpSession(child, "coordinator"), {
        user: "testuser",
        questions: [{ content: "Member decision?" }],
      });
      expect(await db.select().from(todos).where(eq(todos.taskId, parent.taskId))).toHaveLength(0);
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.taskId, parent.taskId)),
      ).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["is cancelled", "loses its original reviewer", "is cancelled by a member"] as const)(
    "tells the Collab parent its child's Plan waits when the round %s",
    async (ending) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { parent, child, admission } = await linkedFixture(db, false, true);
        await updateTaskPolicy(db, child.taskId, { requirePlanApproval: true });
        const planId = ulid();
        await installExactCurrentPlanSnapshot(db, {
          planId,
          taskId: child.taskId,
          content: "Implement the linked change",
        });
        const reverified = ending === "loses its original reviewer";
        const topology = await createValidatorTopology(db, child, {
          freezeExecution: true,
          count: reverified ? 2 : 1,
        });
        const requester = { kind: "system" as const, validatorOwnerTaskId: child.taskId };
        const round = await openRound(db, {
          target: { kind: "plan", taskId: child.taskId, planId },
          requester,
          passes: topology.validators.map((validator, index) => ({
            roleSlug: validator.roleName.toLowerCase().replace(/[^a-z0-9]+/g, "_"),
            assignment: "Review the Plan",
            requester,
            ...(reverified && index === 0 ? { purpose: "reverify" as const } : {}),
          })),
        });
        if (ending === "is cancelled by a member") {
          await taskOrchestrationRouter
            .createCaller(taskActionsContext(db, parent.userId, parent.accountId))
            .cancelValidation({
              projectId: child.projectId,
              taskId: child.taskId,
              roundId: round.roundId,
              target: { targetKind: "plan", planId },
              commandId: "member-cancels-linked-plan",
            });
        } else {
          const [first] = topology.validators;
          if (!first) throw new Error("reviewer missing");
          await failRunningValidationsForAgent(db, first.agent.id, first.agent.executionGeneration);
          const other = round.validations[1];
          if (other)
            await settleRoundIfTerminal(db, {
              validationId: other.validationId,
              status: "completed",
              summary: "No findings",
            });
        }
        await flushBackgroundWork();

        expect((await resolveTaskState(db, child.taskId))?.planGate).toBe("awaiting_user");
        const notices = await db
          .select({
            notificationId: pendingAgentInputs.notificationId,
            sourceChildTaskId: pendingAgentInputs.sourceChildTaskId,
          })
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, parent.coordinator.id));
        expect(notices).toEqual([
          {
            notificationId: `child-admission:${admission.id}:goal-plan-review:${planId}`,
            sourceChildTaskId: child.taskId,
          },
        ]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});

describe("ask_child parent-to-child questions", () => {
  async function goalWithDirectChild(db: TestDb, opts?: Parameters<typeof setupGoalWithChild>[1]) {
    const pair = await setupGoalWithChild(db, opts);
    await updateTaskPolicy(db, pair.child.taskId, { parentTaskId: pair.goal.taskId });
    return pair;
  }

  async function answerChildAndPropagate(
    db: TestDb,
    session: ResolvedMcpSession,
    childTaskId: string,
    mirror: { id: string; seq: number },
    answer: string,
  ) {
    await mcpAnswerQuestion(db, session, { id: mirror.seq, answer });
    await flushBackgroundWork();
    await dispatchParentAnswerPropagation(db, childTaskId, mirror.id);
    await flushBackgroundWork();
  }

  function collabSession(parent: ScaffoldResult): ResolvedMcpSession {
    return buildMcpSession(parent, "coordinator", { taskKind: "collab", childParent: "collab" });
  }

  async function askChildPair(db: TestDb, parentTaskId: string, sourceSeq: number) {
    const [source] = await db
      .select()
      .from(todos)
      .where(and(eq(todos.taskId, parentTaskId), eq(todos.seq, sourceSeq)));
    if (!source?.linkedTodoId) throw new Error("ask_child source missing");
    const [mirror] = await db.select().from(todos).where(eq(todos.id, source.linkedTodoId));
    if (!mirror) throw new Error("ask_child mirror missing");
    return { source, mirror };
  }

  it("delivers a goalie question to the child coordinator and returns its answer, closing both todos", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { goal, child } = await goalWithDirectChild(db);
      const childRef = `unc://${goal.projectSlug}/task/${String(child.taskNumber)}`;
      const asked = await mcpAskChild(db, goalieSession(goal), {
        ref: childRef,
        content: "Which schema version did you target?",
      });
      await flushBackgroundWork();
      const { source, mirror } = await askChildPair(db, goal.taskId, asked.id);
      expect(source).toMatchObject({
        kind: "question",
        targetType: "agent",
        createdByAgentId: goal.coordinator.id,
        targetAgentId: goal.coordinator.id,
        linkedTodoId: mirror.id,
        completed: false,
        childAdmissionId: null,
      });
      expect(mirror).toMatchObject({
        taskId: child.taskId,
        kind: "question",
        targetType: "agent",
        createdByAgentId: null,
        targetAgentId: child.coordinator.id,
        content: "Which schema version did you target?",
        completed: false,
      });
      const [question] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.notificationId, `ask-child:${mirror.id}`));
      expect(question).toMatchObject({
        taskId: child.taskId,
        targetAgentId: child.coordinator.id,
        kind: "question",
      });
      expect(question?.payload).toContain(
        `[question #${String(mirror.seq)}] from parent task (unc://${goal.projectSlug}/task/${String(goal.taskNumber)}) coordinator: `,
      );

      await answerChildAndPropagate(
        db,
        childCoordSession(goal, child),
        child.taskId,
        mirror,
        "Version 7.",
      );
      const settled = await askChildPair(db, goal.taskId, asked.id);
      expect(settled.mirror).toMatchObject({ completed: true, resolution: "Version 7." });
      expect(settled.source).toMatchObject({ completed: true, resolution: "Version 7." });
      const [answer] = await db
        .select()
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.taskId, goal.taskId),
            eq(pendingAgentInputs.kind, "question_answered"),
          ),
        );
      expect(answer?.targetAgentId).toBe(goal.coordinator.id);
      expect(answer?.payload).toContain(`by child task (${childRef}) coordinator`);
      expect(answer?.payload).toContain("Version 7.");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    ["an Other child", false],
    ["a user-managed child", true],
  ] as const)(
    "asks %s in a linked project with retained admission provenance",
    async (_label, userManaged) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { parent, child, admission } = await linkedFixture(db, userManaged);
        const childRef = `unc://${child.projectSlug}/task/${String(child.taskNumber)}`;
        const asked = await mcpAskChild(db, collabSession(parent), {
          ref: childRef,
          content: "Is the linked API stable?",
        });
        await flushBackgroundWork();
        const { source, mirror } = await askChildPair(db, parent.taskId, asked.id);
        expect(source.childAdmissionId).toBe(admission.id);
        expect(mirror).toMatchObject({
          taskId: child.taskId,
          childAdmissionId: admission.id,
          targetAgentId: child.coordinator.id,
        });
        const [question] = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.refId, mirror.id));
        expect(question?.notificationId).toBe(
          `child-admission:${admission.id}:ask-child:${mirror.id}`,
        );
        await answerChildAndPropagate(
          db,
          buildMcpSession(child, "coordinator", { contentParentTaskId: parent.taskId }),
          child.taskId,
          mirror,
          "Stable since v2.",
        );
        const settled = await askChildPair(db, parent.taskId, asked.id);
        expect(settled.mirror.completed).toBe(true);
        expect(settled.source).toMatchObject({ completed: true, resolution: "Stable since v2." });
        const [answer] = await db
          .select()
          .from(pendingAgentInputs)
          .where(
            and(
              eq(pendingAgentInputs.taskId, parent.taskId),
              eq(pendingAgentInputs.kind, "question_answered"),
            ),
          );
        expect(answer?.targetAgentId).toBe(parent.coordinator.id);
        expect(answer?.notificationId).toMatch(new RegExp(`^child-admission:${admission.id}:`));
        expect(answer?.payload).toContain("Stable since v2.");
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("refuses a closed child and a task that is not a direct child", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { goal, child } = await goalWithDirectChild(db);
      const stranger = await scaffoldTask(db, {
        accountId: goal.accountId,
        userId: goal.userId,
        withWorker: false,
        taskNumber: 3,
        taskSlug: "not-a-child",
      });
      await updateTaskPolicy(db, stranger.taskId, { projectId: goal.projectId });
      await expect(
        mcpAskChild(db, goalieSession(goal), {
          ref: `unc://${goal.projectSlug}/task/${String(stranger.taskNumber)}`,
          content: "Hello?",
        }),
      ).rejects.toThrow("child task not found");
      await claimTaskCloseTransition(db, child.taskId, {
        status: "cancelled",
        cause: "user",
        commandId: ulid(),
        ingress: "scheduler",
        eagerDevNotification: false,
      });
      await expect(
        mcpAskChild(db, goalieSession(goal), {
          ref: `unc://${goal.projectSlug}/task/${String(child.taskNumber)}`,
          content: "Still there?",
        }),
      ).rejects.toThrow(ASK_CHILD_CLOSED_REFUSAL);
      expect(await db.select().from(todos).where(eq(todos.taskId, goal.taskId))).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("closes both todos when the child reaches a terminal state", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { goal, child } = await goalWithDirectChild(db);
      const asked = await mcpAskChild(db, goalieSession(goal), {
        ref: `unc://${goal.projectSlug}/task/${String(child.taskNumber)}`,
        content: "Any blockers?",
      });
      await flushBackgroundWork();
      await claimTaskCloseTransition(db, child.taskId, {
        status: "cancelled",
        cause: "user",
        commandId: ulid(),
        ingress: "scheduler",
        eagerDevNotification: false,
      });
      await flushBackgroundWork();
      const settled = await askChildPair(db, goal.taskId, asked.id);
      expect(settled.mirror.completed).toBe(true);
      expect(settled.source.completed).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    ["user Stop", { stopReason: "user_stop", intentionalStopAt: new Date() }],
    ["a completed shutdown", { shutdownRequestedAt: new Date() }],
  ] as const)(
    "revives a child coordinator stopped by %s and keeps its Result in review",
    async (_label, stop) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { goal, child } = await goalWithDirectChild(db, { childReview: true });
        const result = await seedSubmittedGoalChildResult(db, child.taskId);
        await db
          .update(agents)
          .set({ state: "unknown", pid: null, ...stop })
          .where(eq(agents.id, child.coordinator.id));
        const asked = await mcpAskChild(db, goalieSession(goal), {
          ref: `unc://${goal.projectSlug}/task/${String(child.taskNumber)}`,
          content: "Can you confirm the migration order?",
        });
        await flushBackgroundWork();
        const { mirror } = await askChildPair(db, goal.taskId, asked.id);
        const [coordinator] = await db
          .select()
          .from(agents)
          .where(eq(agents.id, child.coordinator.id));
        expect(coordinator).toMatchObject({
          intentionalStopAt: null,
          stopReason: null,
          shutdownRequestedAt: null,
        });
        expect(
          await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.refId, mirror.id)),
        ).toHaveLength(1);
        expect((await resolveTaskState(db, child.taskId))?.phase).toBe("assess");
        const [attempt] = await db
          .select()
          .from(resultAttempts)
          .where(eq(resultAttempts.id, result.attempt_id));
        expect(attempt?.state).toBe("submitted");
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("revives a stopped asker to deliver the child's answer", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { goal, child } = await goalWithDirectChild(db);
      const asked = await mcpAskChild(db, goalieSession(goal), {
        ref: `unc://${goal.projectSlug}/task/${String(child.taskNumber)}`,
        content: "Done yet?",
      });
      await flushBackgroundWork();
      const { mirror } = await askChildPair(db, goal.taskId, asked.id);
      await db
        .update(agents)
        .set({
          state: "unknown",
          pid: null,
          stopReason: "user_stop",
          intentionalStopAt: new Date(),
        })
        .where(eq(agents.id, goal.coordinator.id));
      await answerChildAndPropagate(
        db,
        childCoordSession(goal, child),
        child.taskId,
        mirror,
        "Yes.",
      );
      const [goalie] = await db.select().from(agents).where(eq(agents.id, goal.coordinator.id));
      expect(goalie).toMatchObject({ intentionalStopAt: null, stopReason: null });
      const answers = await db
        .select()
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.taskId, goal.taskId),
            eq(pendingAgentInputs.kind, "question_answered"),
          ),
        );
      expect(answers).toHaveLength(1);
      expect((await askChildPair(db, goal.taskId, asked.id)).source.completed).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps a question to a dormant child queued for its wake without leaving review", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { goal, child } = await goalWithDirectChild(db, {
        childCoordState: "idle",
        childReview: true,
      });
      const { runtimeId } = await createTestRuntime(db, {
        accountId: goal.accountId,
      });
      await seedSubmittedGoalChildResult(db, child.taskId);
      await parkGoalDormant(db, child, runtimeId);
      const asked = await mcpAskChild(db, goalieSession(goal), {
        ref: `unc://${goal.projectSlug}/task/${String(child.taskNumber)}`,
        content: "Wake up?",
      });
      await flushBackgroundWork();
      const { mirror } = await askChildPair(db, goal.taskId, asked.id);
      const pending = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.refId, mirror.id));
      expect(pending).toHaveLength(1);
      expect(await resolveTaskState(db, child.taskId)).toMatchObject({ phase: "assess" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("leaves a dropped question open on the child coordinator for the idle reminder", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { goal, child } = await goalWithDirectChild(db);
      const asked = await mcpAskChild(db, goalieSession(goal), {
        ref: `unc://${goal.projectSlug}/task/${String(child.taskNumber)}`,
        content: "Status?",
      });
      await flushBackgroundWork();
      const { mirror } = await askChildPair(db, goal.taskId, asked.id);
      // A final stop after the question queued drops the pending row.
      await db.delete(pendingAgentInputs).where(eq(pendingAgentInputs.refId, mirror.id));
      const open = await db
        .select({ id: todos.id })
        .from(todos)
        .where(and(eq(todos.targetAgentId, child.coordinator.id), eq(todos.completed, false)));
      expect(open.map((row) => row.id)).toEqual([mirror.id]);
      expect(await agentIsAwaitingResponse(db, child.coordinator.id)).toBe(false);
      expect(await agentIsAwaitingResponse(db, goal.coordinator.id)).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  describe("return_to_planning", () => {
    /** Approve and release an exact Plan on a child authoring its first one. */
    async function executeApprovedPlan(db: TestDb, taskId: string): Promise<string> {
      const planId = ulid();
      await installExactCurrentPlanSnapshot(db, {
        taskId,
        planId,
        content: "Original plan",
        approvalStatus: "approved",
      });
      await releaseApprovedPlan(db, { taskId });
      expect(await resolveTaskState(db, taskId)).toMatchObject({
        phase: "execute",
        currentPlanId: planId,
      });
      return planId;
    }

    /** A goalie's direct child, or a collab's admitted linked child, with a worker. */
    async function parentWithChild(db: TestDb, parentKind: "goalie" | "collab") {
      if (parentKind === "goalie") {
        const { goal, child } = await goalWithDirectChild(db, {
          childPlanning: true,
          childCoordState: "idle",
          childWithWorker: true,
        });
        return {
          parent: goal,
          child,
          admission: null,
          parentSession: goalieSession(goal),
          childSession: childCoordSession(goal, child),
          childRef: formatTaskRef(goal.projectSlug, child.taskNumber),
        };
      }
      const { parent, child, admission } = await linkedFixture(db, false, true, true);
      return {
        parent,
        child,
        admission,
        parentSession: collabSession(parent),
        childSession: buildMcpSession(child, "coordinator", {
          contentParentTaskId: parent.taskId,
        }),
        childRef: formatTaskRef(child.projectSlug, child.taskNumber),
      };
    }

    /**
     * A child executing its Plan with open work, in Result review under a live round
     * with a decided finding, or parked dormant in review. Its replacement Plan needs
     * approval.
     */
    async function childWithPlan(
      db: TestDb,
      parentKind: "goalie" | "collab",
      fixture: "executing" | "review" | "dormant",
    ) {
      const pair = await parentWithChild(db, parentKind);
      const { child } = pair;
      const worker = child.worker;
      if (!worker) throw new Error("child worker missing");
      const planId = await executeApprovedPlan(db, child.taskId);
      await updateTaskPolicy(db, child.taskId, { requirePlanApproval: true });
      const open =
        fixture === "executing"
          ? await seedExecutingWork(db, pair.childSession, child, worker.id, planId)
          : null;
      const submitted =
        fixture === "executing" ? null : await seedSubmittedGoalChildResult(db, child.taskId);
      const round =
        fixture === "review" && submitted
          ? await seedValidationRound(db, child, {
              target: {
                targetKind: "result",
                resultId: submitted.result_id,
                attemptId: submitted.attempt_id,
              },
              passes: [
                {
                  kind: "result",
                  status: "running",
                  requestedRoleId: child.workerRoleId,
                  requestedRoleSlug: "worker",
                  purpose: "fresh",
                  isReverification: false,
                  requesterKind: "user",
                  requesterUserId: child.userId,
                },
              ],
            })
          : null;
      if (fixture === "dormant") {
        const [state] = await db
          .select()
          .from(taskStates)
          .where(eq(taskStates.taskId, child.taskId));
        const park = await db.transaction((tx) =>
          appendAndProjectTaskLifecycle(tx, {
            taskId: child.taskId,
            dedupeKey: ulid(),
            previousLifecycleEventId: state?.lastLifecycleEventId ?? null,
            source: "system",
            payload: { type: "TaskBecameDormant", cycle: 1, phase: "assess" },
            lockOwners: (tx) => readLifecycleOwnerIds(tx, child.taskId, 1),
          }),
        );
        expect(park.applied).toBe(true);
        await db
          .update(tasks)
          .set({ dormantReleasedAt: new Date(), dormancyStartedAt: new Date() })
          .where(eq(tasks.id, child.taskId));
        await db
          .update(agents)
          .set({ intentionalStopAt: new Date(), stopReason: DORMANCY_PARK_STOP_REASON })
          .where(eq(agents.id, child.coordinator.id));
      }
      const finding =
        round?.passes[0] && fixture === "review"
          ? await seedPendingDecisionFinding(db, child, {
              validationId: round.passes[0].id,
              validatorAgentId: worker.id,
              proposal: "Keep the owner choice open",
            })
          : null;
      return { ...pair, planId, submitted, round, finding, open };
    }

    /** An open user question, coordinator todo and worker assignment on an executing child. */
    async function seedExecutingWork(
      db: TestDb,
      session: ResolvedMcpSession,
      child: ScaffoldResult,
      workerId: number,
      planId: string,
    ) {
      const question = await mcpAskUser(db, session, {
        user: "testuser",
        questions: [{ content: "Which index?" }],
      });
      await flushBackgroundWork();
      // The parent holds an open mirror and its notice of the child's question.
      expect(
        await db
          .select({ kind: pendingAgentInputs.kind })
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.refId, `goal-child-question:${question.todoId}`)),
      ).toEqual([{ kind: "goal_child_notice" }]);
      const step = await mcpCreateTodo(db, session, { content: "Old plan step" });
      const assignmentId = ulid();
      await db.insert(todos).values({
        id: assignmentId,
        taskId: child.taskId,
        seq: 101,
        kind: "assignment",
        content: "Build the index",
        targetType: "agent",
        targetAgentId: workerId,
        createdByAgentId: child.coordinator.id,
      });
      expect(
        await db
          .select({ id: pendingAgentInputs.id })
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.notificationId, `plan-approval:${planId}`)),
      ).toHaveLength(1);
      const [worker] = await db.select().from(agents).where(eq(agents.id, workerId));
      return { questionId: question.todoId, stepId: step.todoId, assignmentId, worker };
    }

    /** The child's question and replanning notice, in drain order. */
    async function childInputs(db: TestDb, coordinatorId: number) {
      return db
        .select()
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.targetAgentId, coordinatorId),
            inArray(pendingAgentInputs.kind, ["question", "replanning_notice"]),
          ),
        )
        .orderBy(pendingAgentInputs.createdAt, pendingAgentInputs.id);
    }

    /** The replacement Plan waits for the parent coordinator, never a member notification. */
    async function expectHeldForParentApproval(
      db: TestDb,
      childTaskId: string,
      replacement: { approval_status: string; planId: string },
      parentTaskId: string,
    ) {
      expect(replacement.approval_status).toBe("pending");
      expect(await resolveTaskState(db, childTaskId)).toMatchObject({
        phase: "plan",
        currentPlanId: replacement.planId,
      });
      expect(
        (await db.select().from(plans).where(eq(plans.id, replacement.planId)))[0]?.approvalStatus,
      ).toBe("pending");
      expect(
        (await db.select().from(taskEffects).where(eq(taskEffects.taskId, childTaskId))).filter(
          (effect) => effect.originKey.startsWith("goal_plan_submit"),
        ),
      ).toEqual([
        expect.objectContaining({
          effectKind: "db_repair",
          target: parentTaskId,
          payload: { repairKey: goalPlanReviewRepairKey(childTaskId, replacement.planId) },
        }),
      ]);
      expect(
        await db
          .select()
          .from(userNotifications)
          .where(
            and(
              eq(userNotifications.taskId, childTaskId),
              eq(userNotifications.category, "planApproval"),
            ),
          ),
      ).toEqual([]);
    }

    async function replanningNoticeRows(db: TestDb, taskId: string) {
      const rows = await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, taskId), eq(events.eventType, "SystemInput")));
      return rows.flatMap((row) =>
        row.payload.type === "SystemInput" && row.payload.kind === "replanning_notice"
          ? [row.payload.text]
          : [],
      );
    }

    it.each(
      (["goalie", "collab"] as const).flatMap((parentKind) =>
        (["executing", "review", "dormant"] as const).map(
          (fixture) => [parentKind, fixture] as const,
        ),
      ),
    )(
      "returns a %s parent's %s child to planning and delivers the question in one call",
      async (parentKind, fixture) => {
        const { db, pglite } = await createTestDatabase();
        try {
          const {
            parent,
            child,
            admission,
            parentSession,
            childSession,
            childRef,
            planId,
            submitted,
            round,
            finding,
            open,
          } = await childWithPlan(db, parentKind, fixture);
          const parentRef = formatTaskRef(parent.projectSlug, parent.taskNumber);
          const content = "Split the migration into two steps before the backfill.";
          const asked = await mcpAskChild(db, parentSession, {
            ref: childRef,
            content,
            return_to_planning: true,
          });
          await flushBackgroundWork();
          const { source, mirror } = await askChildPair(db, parent.taskId, asked.id);
          expect(source.childAdmissionId).toBe(admission?.id ?? null);
          expect(mirror.childAdmissionId).toBe(admission?.id ?? null);
          expect(await resolveTaskState(db, child.taskId)).toMatchObject({
            phase: "plan",
            currentPlanId: planId,
          });
          expect((await db.select().from(plans).where(eq(plans.id, planId)))[0]).toMatchObject({
            approvalStatus: "rejected",
          });
          const [requested] = await db
            .select()
            .from(events)
            .where(
              and(
                eq(events.taskId, child.taskId),
                eq(events.dedupeKey, `ask-child-replanning:${mirror.id}`),
              ),
            );
          expect(requested).toMatchObject({
            source: "agent",
            payload: {
              type: "TaskReplanningRequested",
              planId,
              parentRequest: {
                parentTaskId: parent.taskId,
                agentId: parent.coordinator.id,
                questionTodoId: mirror.id,
              },
            },
          });
          expect(requested?.payload).not.toHaveProperty("userId");
          const notice = formatParentReplanningRequest(
            parentRef,
            mirror.seq,
            open ? 1 : 0,
            open ? 1 : 0,
            false,
          );
          await dispatchValidationCancellationNotices(db, child.taskId);
          // The coordinator's whole queue: no superseded Plan approval, no standalone
          // validation cancellation notice.
          const queued = await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.targetAgentId, child.coordinator.id))
            .orderBy(pendingAgentInputs.createdAt, pendingAgentInputs.id);
          expect(queued[0]?.notificationId).toBe(
            admission
              ? `child-admission:${admission.id}:ask-child:${mirror.id}`
              : `ask-child:${mirror.id}`,
          );
          expect(queued.map((row) => [row.kind, row.payload])).toEqual([
            [
              "question",
              formatParentQuestionLine({
                parentRef,
                content,
                seq: mirror.seq,
                returnedToPlanning: true,
              }),
            ],
            ["replanning_notice", notice],
          ]);
          expect(await replanningNoticeRows(db, child.taskId)).toEqual([notice]);
          if (open) {
            const cancelled = "cancelled: The parent task requested a replacement Plan.";
            for (const id of [open.questionId, open.stepId]) {
              expect((await db.select().from(todos).where(eq(todos.id, id)))[0]).toMatchObject({
                completed: true,
                resolution: cancelled,
              });
            }
            expect(
              (await db.select().from(todos).where(eq(todos.id, open.assignmentId)))[0],
            ).toMatchObject({ completed: false, resolution: null });
            // The parent's mirror of the cancelled user question closes with it.
            expect(
              await db
                .select({ completed: todos.completed, resolution: todos.resolution })
                .from(todos)
                .where(
                  and(eq(todos.taskId, parent.taskId), eq(todos.linkedTodoId, open.questionId)),
                ),
            ).toEqual([{ completed: true, resolution: "cancelled: source question completed" }]);
            expect(
              await db
                .select({ id: pendingAgentInputs.id })
                .from(pendingAgentInputs)
                .where(eq(pendingAgentInputs.refId, `goal-child-question:${open.questionId}`)),
            ).toEqual([]);
            // Settled in the same transaction: nothing is left for a post-commit settlement.
            expect(
              await db
                .select({ id: taskEffects.id })
                .from(taskEffects)
                .where(
                  sql`${taskEffects.payload}->>'repairKey' = ${questionMirrorSettlementRepairKey(open.questionId)}`,
                ),
            ).toEqual([]);
            expect(
              (
                await db
                  .select()
                  .from(agents)
                  .where(eq(agents.id, open.worker?.id ?? -1))
              )[0],
            ).toEqual(open.worker);
          }
          if (submitted) {
            expect(
              (
                await db
                  .select()
                  .from(resultAttempts)
                  .where(eq(resultAttempts.id, submitted.attempt_id))
              )[0]?.state,
            ).toBe("changes_requested");
            expect(
              await db
                .select()
                .from(resultReviews)
                .where(eq(resultReviews.attemptId, submitted.attempt_id)),
            ).toEqual([
              expect.objectContaining({
                decision: "changes_requested",
                actorUserId: null,
                goalieAgentId: parent.coordinator.id,
                feedback: content,
                actionEventId: requested?.id,
              }),
            ]);
          }
          if (round) {
            expect(
              (
                await db
                  .select()
                  .from(validationRounds)
                  .where(eq(validationRounds.id, round.roundId))
              )[0]?.status,
            ).toBe("cancelled");
          }
          if (finding) {
            expect(
              (
                await db
                  .select()
                  .from(validationFindings)
                  .where(eq(validationFindings.id, finding.findingId))
              )[0],
            ).toMatchObject({ status: "open", decisionStatus: "pending" });
          }
          if (fixture === "dormant") {
            expect(
              (await db.select().from(tasks).where(eq(tasks.id, child.taskId)))[0],
            ).toMatchObject({ dormancyStartedAt: null, dormantReleasedAt: null });
            expect(
              (await db.select().from(agents).where(eq(agents.id, child.coordinator.id)))[0],
            ).toMatchObject({ intentionalStopAt: null, stopReason: null });
          }

          const session = childSession;
          await answerChildAndPropagate(db, session, child.taskId, mirror, "Will do.");
          expect((await askChildPair(db, parent.taskId, asked.id)).source).toMatchObject({
            completed: true,
            resolution: "Will do.",
          });
          const replacement = await mcpSubmitPlan(db, session, "Two-step migration", {
            commandId: ulid(),
            currentPlanId: planId,
          });
          await expectHeldForParentApproval(db, child.taskId, replacement, parent.taskId);
        } finally {
          await destroyTestDatabase(pglite);
        }
      },
    );

    it("returns a reopened follow-up child to planning its first Plan in the same cycle", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { goal, child } = await goalWithDirectChild(db, {
          childPlanning: true,
          childCoordState: "idle",
        });
        const historicalPlan = await executeApprovedPlan(db, child.taskId);
        const [executing] = await db
          .select()
          .from(taskStates)
          .where(eq(taskStates.taskId, child.taskId));
        await db.transaction((tx) =>
          appendAndProjectTaskLifecycle(tx, {
            taskId: child.taskId,
            dedupeKey: ulid(),
            previousLifecycleEventId: executing?.lastLifecycleEventId ?? null,
            source: "user",
            payload: { type: "TaskCompleted", cycle: 1, cause: "user" },
            lockOwners: (tx) => readLifecycleOwnerIds(tx, child.taskId, 1),
          }),
        );
        await db.update(plans).set({ isCurrent: false }).where(eq(plans.id, historicalPlan));
        const [closed] = await db
          .select()
          .from(taskStates)
          .where(eq(taskStates.taskId, child.taskId));
        const reopened = await db.transaction((tx) =>
          appendAndProjectTaskLifecycle(tx, {
            taskId: child.taskId,
            dedupeKey: ulid(),
            previousLifecycleEventId: closed?.lastLifecycleEventId ?? null,
            source: "user",
            payload: { type: "TaskReopened", cycle: 2, previousCycle: 1 },
          }),
        );
        expect(reopened.applied).toBe(true);
        await db.insert(taskFollowupCycleOwners).values({
          taskId: child.taskId,
          cycle: 2,
          reopenedEventId: reopened.event.id,
          agentId: child.coordinator.id,
          executionGeneration: 0,
          branchName: "followup",
          closedEventId: closed?.lastLifecycleEventId ?? "",
        });
        const asked = await mcpAskChild(db, goalieSession(goal), {
          ref: formatTaskRef(goal.projectSlug, child.taskNumber),
          content: "Plan the follow-up around the new index.",
          return_to_planning: true,
        });
        const { mirror } = await askChildPair(db, goal.taskId, asked.id);
        expect(await resolveTaskState(db, child.taskId)).toMatchObject({
          phase: "plan",
          cycle: 2,
          currentPlanId: null,
        });
        const [requested] = await db
          .select()
          .from(events)
          .where(
            and(
              eq(events.taskId, child.taskId),
              eq(events.dedupeKey, `ask-child-replanning:${mirror.id}`),
            ),
          );
        expect(requested).toMatchObject({
          source: "agent",
          payload: {
            type: "TaskFollowupPlanningRequested",
            cycle: 2,
            reopenedEventId: reopened.event.id,
            parentRequest: { parentTaskId: goal.taskId, questionTodoId: mirror.id },
          },
        });
        expect((await childInputs(db, child.coordinator.id)).map((row) => row.payload)).toContain(
          formatParentReplanningRequest(
            formatTaskRef(goal.projectSlug, goal.taskNumber),
            mirror.seq,
            0,
            0,
            true,
          ),
        );
        expect(
          (await db.select().from(plans).where(eq(plans.id, historicalPlan)))[0],
        ).toMatchObject({ approvalStatus: "approved", isCurrent: false });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it.each([
      "browser Return to planning",
      "submit_plan",
      "goalie Plan rejection",
      "goalie Plan approval",
    ] as const)(
      "settles the parent's mirror and notice when %s cancels a child's user question",
      async (writer) => {
        const { db, pglite } = await createTestDatabase();
        try {
          const { goal, child } = await goalWithDirectChild(db, {
            childPlanning: true,
            childCoordState: "idle",
          });
          await updateTaskPolicy(db, child.taskId, { requirePlanApproval: true });
          const session = childCoordSession(goal, child);
          const planId =
            writer === "browser Return to planning"
              ? await executeApprovedPlan(db, child.taskId)
              : writer === "submit_plan"
                ? null
                : (await mcpSubmitPlan(db, session, "Plan A", { commandId: ulid() })).planId;
          const question = await mcpAskUser(db, session, {
            user: "testuser",
            questions: [{ content: "Which index?" }],
          });
          await flushBackgroundWork();
          const mirrorState = () =>
            db
              .select({ completed: todos.completed, resolution: todos.resolution })
              .from(todos)
              .where(and(eq(todos.taskId, goal.taskId), eq(todos.linkedTodoId, question.todoId)));
          const notices = () =>
            db
              .select({ id: pendingAgentInputs.id })
              .from(pendingAgentInputs)
              .where(eq(pendingAgentInputs.refId, `goal-child-question:${question.todoId}`));
          expect(await mirrorState()).toEqual([{ completed: false, resolution: null }]);
          expect(await notices()).toHaveLength(1);

          const [goalie] = await db.select().from(agents).where(eq(agents.id, goal.coordinator.id));
          if (!goalie) throw new Error("goalie missing");
          const actor = {
            goalTaskId: goal.taskId,
            goalieAgentId: goalie.id,
            goalieExecutionGeneration: goalie.executionGeneration,
          };
          if (writer === "browser Return to planning" && planId)
            await requestTaskReplanning(db, {
              taskId: child.taskId,
              projectId: child.projectId,
              planId,
              userId: child.userId,
              commandId: ulid(),
              instructions: "Plan around the new index.",
            });
          else if (writer === "submit_plan")
            await mcpSubmitPlan(db, session, "Plan A", { commandId: ulid() });
          else if (writer === "goalie Plan rejection" && planId)
            await recordGoaliePlanRejection(db, {
              taskId: child.taskId,
              planId,
              commandId: ulid(),
              actor,
              feedback: "Plan around the new index.",
            });
          else if (planId)
            await recordGoaliePlanApproval(db, {
              taskId: child.taskId,
              planId,
              commandId: ulid(),
              actor,
            });
          await flushBackgroundWork();
          expect(
            (await db.select().from(todos).where(eq(todos.id, question.todoId)))[0]?.completed,
          ).toBe(true);
          const settlements = await db
            .select()
            .from(taskEffects)
            .where(
              and(
                eq(taskEffects.taskId, child.taskId),
                eq(taskEffects.effectKind, "db_repair"),
                eq(taskEffects.target, goal.taskId),
                sql`${taskEffects.payload}->>'repairKey' = ${questionMirrorSettlementRepairKey(question.todoId)}`,
              ),
            );
          expect(settlements).toHaveLength(1);
          await runEffectSweep(db, { effectIds: settlements.map((effect) => effect.id) });
          expect(await mirrorState()).toEqual([
            { completed: true, resolution: "cancelled: source question completed" },
          ]);
          expect(await notices()).toEqual([]);
          expect(
            (
              await db
                .select()
                .from(taskEffects)
                .where(eq(taskEffects.id, settlements[0]?.id ?? ""))
            )[0]?.state,
          ).toBe("succeeded");
        } finally {
          await destroyTestDatabase(pglite);
        }
      },
    );

    it("withdraws the parent's notice when a Plan submission overtakes the parent's answer", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { goal, child } = await goalWithDirectChild(db, {
          childPlanning: true,
          childCoordState: "idle",
        });
        const session = childCoordSession(goal, child);
        const question = await mcpAskUser(db, session, {
          user: "testuser",
          questions: [{ content: "Which index?" }],
        });
        await flushBackgroundWork();
        const [mirror] = await db
          .select()
          .from(todos)
          .where(and(eq(todos.taskId, goal.taskId), eq(todos.linkedTodoId, question.todoId)));
        if (!mirror) throw new Error("missing mirror");
        const notices = () =>
          db
            .select({ id: pendingAgentInputs.id })
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.refId, `goal-child-question:${question.todoId}`));
        // The answer commits on the parent; its propagation to the child has not run yet.
        vi.mocked(propagateGoalieAnswerToChild).mockRejectedValueOnce(
          new Error("child write unavailable"),
        );
        await mcpAnswerQuestion(db, goalieSession(goal), { id: mirror.seq, answer: "Use btree" });
        await flushBackgroundWork();
        expect(await notices()).toHaveLength(1);

        await mcpSubmitPlan(db, session, "Plan A", { commandId: ulid() });
        await flushBackgroundWork();
        const settlements = await db
          .select({ id: taskEffects.id })
          .from(taskEffects)
          .where(
            sql`${taskEffects.payload}->>'repairKey' = ${questionMirrorSettlementRepairKey(question.todoId)}`,
          );
        expect(settlements).toHaveLength(1);
        await runEffectSweep(db, { effectIds: settlements.map((effect) => effect.id) });
        expect(await notices()).toEqual([]);
        expect((await db.select().from(todos).where(eq(todos.id, mirror.id)))[0]).toMatchObject({
          completed: true,
          resolution: "Use btree",
        });
        expect(
          (await db.select().from(todos).where(eq(todos.id, question.todoId)))[0]?.resolution,
        ).not.toBe("Use btree");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    /** Every row a refused return_to_planning could have written, on both tasks. */
    async function replanSnapshot(db: TestDb, parentTaskId: string, childTaskId: string) {
      const taskIds = [parentTaskId, childTaskId];
      return {
        state: await resolveTaskState(db, childTaskId),
        plans: await db.select().from(plans).where(eq(plans.taskId, childTaskId)),
        attempts: await db
          .select()
          .from(resultAttempts)
          .where(eq(resultAttempts.taskId, childTaskId)),
        rounds: await db
          .select()
          .from(validationRounds)
          .where(eq(validationRounds.taskId, childTaskId)),
        todos: await db
          .select()
          .from(todos)
          .where(inArray(todos.taskId, taskIds))
          .orderBy(todos.id),
        inputs: await db
          .select()
          .from(pendingAgentInputs)
          .where(inArray(pendingAgentInputs.taskId, taskIds))
          .orderBy(pendingAgentInputs.id),
        events: (
          await db.select().from(events).where(inArray(events.taskId, taskIds)).orderBy(events.id)
        ).map((row) => row.id),
        effects: (
          await db
            .select()
            .from(taskEffects)
            .where(inArray(taskEffects.taskId, taskIds))
            .orderBy(taskEffects.id)
        ).map((row) => row.id),
      };
    }

    it.each([
      ["a planless child", "planless", ASK_CHILD_REPLAN_PLANLESS_REFUSAL],
      ["a child in setup", "setup", formatAskChildReplanPhaseRefusal("setup")],
      ["an executing child without a Plan", "no-plan", ASK_CHILD_REPLAN_NO_PLAN_REFUSAL],
      ["a child authoring its Plan", "planning", formatAskChildReplanPhaseRefusal("plan")],
      [
        "a child whose Result review is reserved",
        "reserved",
        "A reserved Result review must finish before replanning",
      ],
    ] as const)("refuses %s and sends no question", async (_label, fixture, refusal) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { goal, child } =
          fixture === "reserved"
            ? await childWithPlan(db, "goalie", "review").then(async (seeded) => {
                if (!seeded.submitted) throw new Error("submitted attempt missing");
                await db.insert(resultReviews).values({
                  id: ulid(),
                  resultId: seeded.submitted.result_id,
                  attemptId: seeded.submitted.attempt_id,
                  taskId: seeded.child.taskId,
                  projectId: seeded.child.projectId,
                  decision: "accept",
                  goalieAgentId: seeded.parent.coordinator.id,
                  ingress: "mcp_agent",
                  commandId: "reserved-review",
                  requestHash: "a".repeat(64),
                  actionRevision: 1,
                  state: "pending",
                });
                return { goal: seeded.parent, child: seeded.child };
              })
            : await goalWithDirectChild(db, {
                childPlanning: fixture === "planning",
                childSetup: fixture === "setup",
              });
        if (fixture === "planless") {
          const [row] = await db.select().from(tasks).where(eq(tasks.id, child.taskId));
          if (!row) throw new Error("child task missing");
          await db
            .update(tasks)
            .set({ executionPolicy: { ...row.executionPolicy, startMode: "direct" } })
            .where(eq(tasks.id, child.taskId));
        }
        const before = await replanSnapshot(db, goal.taskId, child.taskId);
        await expect(
          mcpAskChild(db, goalieSession(goal), {
            ref: formatTaskRef(goal.projectSlug, child.taskNumber),
            content: "Rethink the approach.",
            return_to_planning: true,
          }),
        ).rejects.toThrow(refusal);
        await flushBackgroundWork();
        expect(await replanSnapshot(db, goal.taskId, child.taskId)).toEqual(before);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});

describe("cross-task chat rows", () => {
  type ChatInput = Extract<(typeof events.$inferSelect)["payload"], { type: "SystemInput" }> & {
    id: string;
    agentId: number | null;
    dedupeKey: string | null;
  };
  /** Keys every reader understood before the cross-task kinds existed. */
  const PRE_CROSS_TASK_KEYS = new Set([
    "type",
    "data",
    "pendingInputId",
    "commandId",
    "kind",
    "text",
    "senderAgentId",
    "senderWire",
    "senderUserId",
    "todoSeq",
    "body",
    "integration",
  ]);

  async function chatInputs(db: TestDb, taskId: string, concise = false): Promise<ChatInput[]> {
    const rows = await db
      .select()
      .from(events)
      .where(
        and(
          eq(events.taskId, taskId),
          eq(events.eventType, "SystemInput"),
          concise ? verbosityWhere("concise") : undefined,
        ),
      )
      .orderBy(events.id);
    return rows.flatMap((row) =>
      row.payload.type === "SystemInput"
        ? [{ ...row.payload, id: row.id, agentId: row.agentId, dedupeKey: row.dedupeKey }]
        : [],
    );
  }

  const ofKind = (rows: ChatInput[], kind: string) => rows.filter((row) => row.kind === kind);

  /** Concise live viewers of `task`, with and without the cross-task capability. */
  function conciseViewers(task: ScaffoldResult) {
    const viewer = (crossTaskKinds: boolean) => {
      const socket = {
        readyState: 1,
        messages: [] as string[],
        send(data: string) {
          this.messages.push(data);
        },
      };
      const off = registerUiTaskSubscriber(
        task.taskId,
        // eslint-disable-next-line @typescript-eslint/no-restricted-types
        socket as unknown as WebSocket,
        "concise",
        {
          accountId: task.accountId,
          membershipId: task.membershipId,
          projectId: task.projectId,
          userId: task.userId,
        },
        { capabilities: { boundFeedback: true, crossTaskKinds, rowTargets: true } },
      );
      return { socket, off };
    };
    const current = viewer(true);
    const legacy = viewer(false);
    const kinds = (socket: { messages: string[] }) =>
      socket.messages.flatMap((data) => {
        const kind = /"kind":"(cross_task_[a-z]+)"/.exec(data)?.[1];
        return kind ? [kind] : [];
      });
    return {
      current: () => kinds(current.socket),
      legacy: () => kinds(legacy.socket),
      off: () => {
        current.off();
        legacy.off();
      },
    };
  }

  async function directChild(db: TestDb, goal: ScaffoldResult, taskNumber: number) {
    const child = await scaffoldTask(db, {
      accountId: goal.accountId,
      userId: goal.userId,
      withWorker: false,
      taskNumber,
      taskSlug: `child-${String(taskNumber)}`,
      taskStatus: "running",
      coordinatorState: "working",
    });
    await updateTaskPolicy(db, child.taskId, {
      projectId: goal.projectId,
      goalTaskId: goal.taskId,
      relatedTaskId: goal.taskId,
      parentTaskId: goal.taskId,
    });
    child.projectId = goal.projectId;
    return child;
  }

  async function goalAnswersChild(
    db: TestDb,
    goal: ScaffoldResult,
    session: ResolvedMcpSession,
    mirror: { id: string; seq: number },
    answer: string,
  ) {
    await mcpAnswerQuestion(db, session, { id: mirror.seq, answer });
    await flushBackgroundWork();
    await dispatchGoalAnswerPropagation(db, goal.taskId, mirror.id);
    await flushBackgroundWork();
  }

  async function goalMirrorOf(db: TestDb, goalTaskId: string, childQuestionId: string) {
    const [mirror] = await db
      .select()
      .from(todos)
      .where(and(eq(todos.taskId, goalTaskId), eq(todos.linkedTodoId, childQuestionId)));
    if (!mirror) throw new Error("goal-side mirror missing");
    return mirror;
  }

  it("records an ask_child exchange as directed rows in both chats", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { goal, child } = await setupGoalWithChild(db);
      await updateTaskPolicy(db, child.taskId, { parentTaskId: goal.taskId });
      const goalViewers = conciseViewers(goal);
      const childViewers = conciseViewers(child);
      const childRef = `unc://${goal.projectSlug}/task/${String(child.taskNumber)}`;
      const asked = await mcpAskChild(db, goalieSession(goal), {
        ref: childRef,
        content: "Which schema version?",
      });
      await flushBackgroundWork();
      const [source] = await db
        .select()
        .from(todos)
        .where(and(eq(todos.taskId, goal.taskId), eq(todos.seq, asked.id)));
      const [mirror] = await db
        .select()
        .from(todos)
        .where(eq(todos.id, source?.linkedTodoId ?? ""));
      if (!source || !mirror) throw new Error("ask_child pair missing");

      const [question] = ofKind(await chatInputs(db, child.taskId), "question");
      expect(question).toMatchObject({
        agentId: child.coordinator.id,
        senderWire: "parent",
        todoSeq: mirror.seq,
        body: "Which schema version?",
      });
      expect(question?.senderAgentId).toBeUndefined();
      expect(question?.text).toContain(`[question #${String(mirror.seq)}] from parent task (`);
      expect(Object.keys(question ?? {}).filter((key) => !PRE_CROSS_TASK_KEYS.has(key))).toEqual([
        "id",
        "agentId",
        "dedupeKey",
      ]);

      const childSession = childCoordSession(goal, child);
      await mcpAnswerQuestion(db, childSession, { id: mirror.seq, answer: "Version 7." });
      await expect(
        mcpAnswerQuestion(db, childSession, { id: mirror.seq, answer: "Version 8." }),
      ).rejects.toThrow("todo already completed");
      await flushBackgroundWork();
      await dispatchParentAnswerPropagation(db, child.taskId, mirror.id);
      await flushBackgroundWork();

      const childRows = await chatInputs(db, child.taskId);
      expect(ofKind(childRows, "cross_task_answer")).toEqual([
        expect.objectContaining({
          agentId: null,
          senderAgentId: child.coordinator.id,
          senderWire: child.coordinator.wireName,
          recipientWire: "parent",
          todoSeq: mirror.seq,
          body: "Version 7.",
          dedupeKey: `cross-task-answer:${mirror.id}`,
        }),
      ]);
      const goalRows = await chatInputs(db, goal.taskId);
      expect(ofKind(goalRows, "question_answered")).toEqual([]);
      const [reply] = ofKind(goalRows, "cross_task_answer");
      expect(reply).toMatchObject({
        agentId: goal.coordinator.id,
        senderWire: `child #${String(child.taskNumber)}`,
        todoSeq: source.seq,
        body: "Version 7.",
      });
      expect(reply?.senderAgentId).toBeUndefined();
      expect(reply?.peerProjectId).toBeUndefined();
      const [delivered] = await db
        .select()
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.taskId, goal.taskId),
            eq(pendingAgentInputs.kind, "question_answered"),
          ),
        );
      expect(delivered?.payload).toContain(`by child task (${childRef}) coordinator`);

      expect((await chatInputs(db, child.taskId, true)).map((row) => row.kind)).toEqual([
        "question",
        "cross_task_answer",
      ]);
      expect((await chatInputs(db, goal.taskId, true)).map((row) => row.kind)).toEqual([
        "cross_task_answer",
      ]);
      expect([goalViewers.current(), childViewers.current()]).toEqual([
        ["cross_task_answer"],
        ["cross_task_answer"],
      ]);
      expect([goalViewers.legacy(), childViewers.legacy()]).toEqual([[], []]);
      goalViewers.off();
      childViewers.off();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("records a routed child question with its mirror and the parent's answer in both chats", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { goal, child } = await setupGoalWithChild(db);
      const { todoId } = await mcpAskUser(db, childCoordSession(goal, child), {
        user: "testuser",
        questions: [{ content: "Which API?" }, { content: "Which region?" }],
      });
      const [childQuestion] = await db.select().from(todos).where(eq(todos.id, todoId));
      const mirror = await goalMirrorOf(db, goal.taskId, todoId);
      if (!childQuestion) throw new Error("child question missing");

      expect(ofKind(await chatInputs(db, child.taskId), "cross_task_question")).toEqual([
        expect.objectContaining({
          agentId: null,
          senderAgentId: child.coordinator.id,
          senderWire: child.coordinator.wireName,
          recipientWire: "parent",
          todoSeq: childQuestion.seq,
          body: "1. Which API?\n2. Which region?",
        }),
      ]);
      const [asked] = ofKind(await chatInputs(db, goal.taskId), "cross_task_question");
      expect(asked).toMatchObject({
        agentId: goal.coordinator.id,
        senderWire: `child #${String(child.taskNumber)}`,
        todoSeq: mirror.seq,
        body: "1. Which API?\n2. Which region?",
      });
      expect(asked?.senderAgentId).toBeUndefined();
      expect(
        (await db.select().from(events).where(eq(events.eventType, "ChildTaskTransition"))).filter(
          (row) =>
            row.payload.type === "ChildTaskTransition" &&
            row.payload.transition === "asked_question",
        ),
      ).toEqual([]);

      await goalAnswersChild(db, goal, goalieSession(goal), mirror, "REST in eu-west.");
      const goalRows = await chatInputs(db, goal.taskId);
      expect(ofKind(goalRows, "cross_task_answer")).toEqual([
        expect.objectContaining({
          agentId: null,
          senderAgentId: goal.coordinator.id,
          senderWire: goal.coordinator.wireName,
          recipientWire: `child #${String(child.taskNumber)}`,
          todoSeq: mirror.seq,
          body: "REST in eu-west.",
        }),
      ]);
      const [settled] = await db.select().from(todos).where(eq(todos.id, todoId));
      const [answered] = ofKind(await chatInputs(db, child.taskId), "question_answered");
      expect(answered).toMatchObject({
        agentId: child.coordinator.id,
        senderWire: "parent",
        todoSeq: childQuestion.seq,
        body: "REST in eu-west.",
      });
      expect(settled?.resolution).not.toBe("REST in eu-west.");
      expect(settled?.resolution).toContain("REST in eu-west.");
      expect(
        Object.keys(answered ?? {}).every(
          (key) => PRE_CROSS_TASK_KEYS.has(key) || ["id", "agentId", "dedupeKey"].includes(key),
        ),
      ).toBe(true);

      expect((await chatInputs(db, child.taskId, true)).map((row) => row.kind)).toEqual([
        "cross_task_question",
        "question_answered",
      ]);
      expect((await chatInputs(db, goal.taskId, true)).map((row) => row.kind)).toEqual([
        "cross_task_question",
        "cross_task_answer",
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps the parent's row when the goalie answers before the notice is delivered", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { goal, child } = await setupGoalWithChild(db);
      vi.mocked(deliverOrQueueToAgent).mockRejectedValueOnce(new Error("delivery unavailable"));
      const { todoId } = await mcpAskUser(db, childCoordSession(goal, child), {
        user: "testuser",
        questions: [{ content: "Which API?" }],
      });
      const mirror = await goalMirrorOf(db, goal.taskId, todoId);
      expect(ofKind(await chatInputs(db, goal.taskId), "goal_child_notice")).toEqual([]);
      await goalAnswersChild(db, goal, goalieSession(goal), mirror, "REST.");
      expect(
        (await chatInputs(db, goal.taskId)).flatMap((row) =>
          row.kind === "goal_child_notice" ? [] : [[row.kind, row.todoSeq]],
        ),
      ).toEqual([
        ["cross_task_question", mirror.seq],
        ["cross_task_answer", mirror.seq],
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("writes no cross-task rows for an ordinary question or a human fallback", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const solo = await scaffoldTask(db, { withWorker: false });
      await mcpAskUser(db, buildMcpSession(solo, "coordinator"), {
        user: "testuser",
        questions: [{ content: "Proceed?" }],
      });
      expect(ofKind(await chatInputs(db, solo.taskId), "cross_task_question")).toEqual([]);

      const { goal, child } = await setupGoalWithChild(db);
      await makeGoalCoordinatorUnavailable(db, goal);
      await mcpAskUser(db, childCoordSession(goal, child), {
        user: "testuser",
        questions: [{ content: "Which API?" }],
      });
      expect(ofKind(await chatInputs(db, child.taskId), "cross_task_question")).toEqual([]);
      expect(ofKind(await chatInputs(db, goal.taskId), "cross_task_question")).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("names each child the goalie answers", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { goal, child } = await setupGoalWithChild(db);
      const second = await directChild(db, goal, 3);
      const replies: [ScaffoldResult, string][] = [
        [child, "Use REST."],
        [second, "Use gRPC."],
      ];
      for (const [asker, reply] of replies) {
        const { todoId } = await mcpAskUser(db, childCoordSession(goal, asker), {
          user: "testuser",
          questions: [{ content: "Which transport?" }],
        });
        await goalAnswersChild(
          db,
          goal,
          goalieSession(goal),
          await goalMirrorOf(db, goal.taskId, todoId),
          reply,
        );
      }
      expect(
        ofKind(await chatInputs(db, goal.taskId), "cross_task_answer").map((row) => [
          row.recipientWire,
          row.body,
        ]),
      ).toEqual([
        [`child #${String(child.taskNumber)}`, "Use REST."],
        [`child #${String(second.taskNumber)}`, "Use gRPC."],
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rolls the outbound record back with an aborted answer", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { goal, child } = await setupGoalWithChild(db);
      const { todoId } = await mcpAskUser(db, childCoordSession(goal, child), {
        user: "testuser",
        questions: [{ content: "Which API?" }],
      });
      const mirror = await goalMirrorOf(db, goal.taskId, todoId);
      vi.mocked(mutateTaskPresentationInTransaction).mockRejectedValueOnce(
        new Error("presentation unavailable"),
      );
      await expect(
        mcpAnswerQuestion(db, goalieSession(goal), { id: mirror.seq, answer: "REST." }),
      ).rejects.toThrow();
      expect(vi.mocked(mutateTaskPresentationInTransaction)).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({ commandId: `answer-question:${mirror.id}` }),
        expect.anything(),
      );
      expect((await db.select().from(todos).where(eq(todos.id, mirror.id)))[0]?.completed).toBe(
        false,
      );
      expect(ofKind(await chatInputs(db, goal.taskId), "cross_task_answer")).toEqual([]);

      await mcpAnswerQuestion(db, goalieSession(goal), { id: mirror.seq, answer: "REST." });
      expect(ofKind(await chatInputs(db, goal.taskId), "cross_task_answer")).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("marks a linked child's rows with its project and admission and redacts them after deletion", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { parent, child, admission } = await linkedFixture(db);
      const viewers = conciseViewers(parent);
      const { todoId } = await mcpAskUser(
        db,
        buildMcpSession(child, "coordinator", { contentParentTaskId: parent.taskId }),
        { user: "testuser", questions: [{ content: "Which linked API?" }] },
      );
      const mirror = await goalMirrorOf(db, parent.taskId, todoId);
      await mcpAnswerQuestion(
        db,
        buildMcpSession(parent, "coordinator", { taskKind: "collab", childParent: "collab" }),
        { id: mirror.seq, answer: "The documented one." },
      );
      await flushBackgroundWork();
      await dispatchGoalAnswerPropagation(db, parent.taskId, mirror.id);
      await flushBackgroundWork();

      const rows = await chatInputs(db, parent.taskId);
      const [asked] = ofKind(rows, "cross_task_question");
      const [reply] = ofKind(rows, "cross_task_answer");
      expect(asked).toMatchObject({
        senderWire: `child #${String(child.taskNumber)}`,
        peerProjectId: child.projectId,
        data: { childAdmissionId: admission.id },
      });
      expect(reply).toMatchObject({
        recipientWire: `child #${String(child.taskNumber)}`,
        peerProjectId: child.projectId,
        data: { childAdmissionId: admission.id },
        dedupeKey: `child-admission:${admission.id}:cross-task-answer:${mirror.id}`,
      });
      expect(ofKind(await chatInputs(db, child.taskId), "question_answered")).toEqual([
        expect.objectContaining({ senderWire: "parent", body: "The documented one." }),
      ]);
      expect(viewers.current()).toEqual(["cross_task_question", "cross_task_answer"]);
      expect(viewers.legacy()).toEqual([]);
      viewers.off();

      const history = await db
        .select()
        .from(events)
        .where(inArray(events.id, [asked?.id ?? "", reply?.id ?? ""]))
        .orderBy(events.id);
      expect(
        (await projectHandoffEvents(db, history, parent.userId)).map((row) => row.payload.type),
      ).toEqual(["SystemInput", "SystemInput"]);
      await db
        .update(taskChildAdmissions)
        .set({ childTaskId: null })
        .where(eq(taskChildAdmissions.childTaskIdentity, child.taskId));
      expect(
        (await projectHandoffEvents(db, history, parent.userId)).map((row) => row.payload),
      ).toEqual([
        { type: "SystemInput", kind: "task_notice", text: LINKED_CHILD_UNAVAILABLE },
        { type: "SystemInput", kind: "task_notice", text: LINKED_CHILD_UNAVAILABLE },
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("labels a linked child's ask_child answer with its project", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { parent, child } = await linkedFixture(db);
      const viewers = conciseViewers(parent);
      const asked = await mcpAskChild(
        db,
        buildMcpSession(parent, "coordinator", { taskKind: "collab", childParent: "collab" }),
        {
          ref: `unc://${child.projectSlug}/task/${String(child.taskNumber)}`,
          content: "Is it stable?",
        },
      );
      await flushBackgroundWork();
      const [source] = await db
        .select()
        .from(todos)
        .where(and(eq(todos.taskId, parent.taskId), eq(todos.seq, asked.id)));
      const [mirror] = await db
        .select()
        .from(todos)
        .where(eq(todos.id, source?.linkedTodoId ?? ""));
      if (!mirror) throw new Error("ask_child mirror missing");
      await mcpAnswerQuestion(
        db,
        buildMcpSession(child, "coordinator", { contentParentTaskId: parent.taskId }),
        { id: mirror.seq, answer: "Yes." },
      );
      await flushBackgroundWork();
      await dispatchParentAnswerPropagation(db, child.taskId, mirror.id);
      await flushBackgroundWork();
      expect(ofKind(await chatInputs(db, parent.taskId), "cross_task_answer")).toEqual([
        expect.objectContaining({
          agentId: parent.coordinator.id,
          senderWire: `child #${String(child.taskNumber)}`,
          peerProjectId: child.projectId,
          body: "Yes.",
        }),
      ]);
      expect(viewers.current()).toEqual(["cross_task_answer"]);
      expect(viewers.legacy()).toEqual([]);
      viewers.off();

      const reset = await appendTaskEvent(db, {
        taskId: parent.taskId,
        agentId: null,
        eventType: "ConversationReset",
        source: "system",
        payload: { type: "ConversationReset" },
      });
      const previous = await taskRouter
        .createCaller(taskActionsContext(db, parent.userId, parent.accountId))
        .loadPreviousSession({
          projectId: parent.projectId,
          taskId: parent.taskId,
          beforeEventId: reset?.id ?? "",
          verbose: false,
        });
      expect(
        previous.flatMap((row) =>
          row.payload.type === "SystemInput" && row.payload.kind === "cross_task_answer"
            ? [row.payload]
            : [],
        ),
      ).toEqual([
        expect.objectContaining({
          senderWire: `child #${String(child.taskNumber)}`,
          peerProjectId: child.projectId,
          body: "Yes.",
        }),
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
