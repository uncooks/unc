import { describe, expect, it } from "vitest";
import { ulid } from "ulid";
import {
  taskLifecycleEventPayloadSchema,
  type AgentLifecycleEventPayload,
  type TaskLifecycleEventPayload,
} from "@/lib/lifecycle-events";
import type { EventPayloadJson } from "@/server/db/json-types";
import {
  reduceAgentLifecycleEvent,
  reduceTaskLifecycleEvent,
  replayAgentLifecycleChain,
  replayTaskLifecycleChain,
  taskLifecycleProjectionOf,
  type AgentLifecycleProjection,
  type LifecycleEventRecord,
  type TaskLifecycleReducerState,
} from "@/server/lifecycle/reducer";

const taskId = "task-lifecycle";
const agentId = 17;
const incarnation = "1fe21bf0-a3b6-4557-b719-5c04a19bd1f0";

function at(second: number): Date {
  return new Date(Date.UTC(2026, 8, 4, 12, 0, second));
}

function taskRow(
  id: string,
  previousLifecycleEventId: string | null,
  payload: TaskLifecycleEventPayload,
  second: number,
  source: "system" | "user" | "runtime" | "agent" = "system",
): LifecycleEventRecord {
  return {
    id,
    taskId,
    agentId: null,
    eventType: payload.type,
    source,
    payload,
    lifecycleSubjectKind: "task",
    lifecycleTaskId: taskId,
    lifecycleAgentId: null,
    previousLifecycleEventId,
    createdAt: at(second),
  };
}

function agentRow(
  id: string,
  previousLifecycleEventId: string | null,
  payload: AgentLifecycleEventPayload,
  second: number,
): LifecycleEventRecord {
  return {
    id,
    taskId,
    agentId,
    eventType: payload.type,
    source: "runtime",
    payload,
    lifecycleSubjectKind: "agent",
    lifecycleTaskId: taskId,
    lifecycleAgentId: agentId,
    previousLifecycleEventId,
    createdAt: at(second),
  };
}

function taskState(): TaskLifecycleReducerState {
  return replayTaskLifecycleChain(
    [taskRow("t0", null, { type: "TaskCreated", cycle: 1 }, 0)],
    taskId,
  ).state;
}

function agentState(): AgentLifecycleProjection {
  return replayAgentLifecycleChain(
    [agentRow("a0", null, { type: "AgentLifecycleCreated", agentId, executionGeneration: 0 }, 0)],
    taskId,
    agentId,
  ).state;
}

describe("task lifecycle reducer", () => {
  it("covers phase, Plan, validation, Result, publication, terminal, and reopen facts", () => {
    let state = taskState();
    const apply = (payload: TaskLifecycleEventPayload, second: number, eventId = ulid()) => {
      const result = reduceTaskLifecycleEvent(state, payload, at(second), {
        source: "system",
        eventId,
      });
      expect(result.applied, payload.type).toBe(true);
      state = result.state;
    };

    apply({ type: "TaskPlanningStarted", cycle: 1 }, 1);
    apply({ type: "PlanSubmitted", cycle: 1, planId: "plan-1" }, 2);
    apply({ type: "PlanValidationStarted", cycle: 1, planId: "plan-1", roundId: "pv-1" }, 3);
    apply(
      {
        type: "PlanValidationCompleted",
        cycle: 1,
        planId: "plan-1",
        roundId: "pv-1",
      },
      4,
    );
    apply(
      {
        type: "RoundSettled",
        cycle: 1,
        roundId: "pv-1",
        target: { kind: "plan", planId: "plan-1" },
        planApprovalOwner: "user",
        reason: "complete",
      },
      4,
    );
    apply({ type: "PlanApproved", cycle: 1, planId: "plan-1" }, 5);
    apply({ type: "TaskExecutionStarted", cycle: 1, planId: "plan-1" }, 6);
    state = { ...state, currentRepositoryHead: "0123456" };
    apply(
      {
        type: "ValidationUnavailable",
        cycle: 1,
        roundId: null,
        owner: { kind: "repository_head", headSha: "0123456" },
        reason: "validator offline",
      },
      7,
    );
    apply({ type: "ResultSubmitted", cycle: 1, resultId: "result-1", attemptId: "a-1" }, 8);
    apply(
      {
        type: "ResultValidationStarted",
        cycle: 1,
        owner: { kind: "result", resultId: "result-1", attemptId: "a-1" },
        roundId: "rv-1",
      },
      9,
    );
    apply(
      {
        type: "ResultValidationCompleted",
        cycle: 1,
        owner: { kind: "result", resultId: "result-1", attemptId: "a-1" },
        roundId: "rv-1",
      },
      10,
    );
    apply(
      {
        type: "ResultPublicationRequested",
        cycle: 1,
        resultId: "result-1",
        attemptId: "a-1",
        itemId: "item-1",
      },
      11,
    );
    apply(
      {
        type: "ResultPublicationFailed",
        cycle: 1,
        resultId: "result-1",
        attemptId: "a-1",
        itemId: "item-1",
        reason: "provider offline",
      },
      12,
    );
    apply(
      {
        type: "ResultPublished",
        cycle: 1,
        resultId: "result-1",
        attemptId: "a-1",
        itemId: "item-1",
        publicationId: "publication-1",
      },
      13,
    );
    apply({ type: "TaskAssessmentStarted", cycle: 1, resultId: "result-1" }, 14);
    apply({ type: "ResultReadyForReview", cycle: 1, resultId: "result-1", attemptId: "a-1" }, 15);
    apply(
      {
        type: "ResultAccepted",
        cycle: 1,
        resultId: "result-1",
        attemptId: "a-1",
        reviewId: "review-1",
      },
      16,
    );
    apply({ type: "TaskCompleted", cycle: 1, cause: "user" }, 17);
    apply({ type: "TaskReopened", previousCycle: 1, cycle: 2 }, 18);

    expect(state).toMatchObject({
      cycle: 2,
      phase: "execute",
      outcome: null,
      planGate: "none",
      assessMode: "none",
      currentResultAttemptId: null,
    });
  });

  it("covers rejection, cancellation, dormant, invalidation, changes, and stale ownership", () => {
    let state = taskState();
    const apply = (payload: TaskLifecycleEventPayload, second: number, eventId = ulid()) => {
      const result = reduceTaskLifecycleEvent(state, payload, at(second), {
        source: "system",
        eventId,
      });
      expect(result.applied, payload.type).toBe(true);
      state = result.state;
    };
    apply({ type: "TaskPlanningStarted", cycle: 1 }, 1);
    apply({ type: "PlanSubmitted", cycle: 1, planId: "plan-1" }, 2);
    apply({ type: "PlanValidationStarted", cycle: 1, planId: "plan-1", roundId: "pv-fail" }, 3);
    apply(
      {
        type: "PlanValidationCompleted",
        cycle: 1,
        planId: "plan-1",
        roundId: "pv-fail",
      },
      4,
    );
    apply(
      {
        type: "RoundSettled",
        cycle: 1,
        roundId: "pv-fail",
        target: { kind: "plan", planId: "plan-1" },
        planApprovalOwner: "user",
        reason: "complete",
      },
      4,
    );
    apply({ type: "PlanValidationStarted", cycle: 1, planId: "plan-1", roundId: "pv-1" }, 3);
    apply({ type: "PlanValidationErrored", cycle: 1, planId: "plan-1", roundId: "pv-1" }, 4);
    apply(
      {
        type: "ValidationUnavailable",
        cycle: 1,
        roundId: "pv-1",
        owner: { kind: "plan", planId: "plan-1" },
        reason: "errored",
      },
      4,
    );
    apply({ type: "PlanValidationStarted", cycle: 1, planId: "plan-1", roundId: "pv-2" }, 5);
    apply({ type: "PlanValidationCancelled", cycle: 1, planId: "plan-1", roundId: "pv-2" }, 6);
    apply(
      {
        type: "ValidationUnavailable",
        cycle: 1,
        roundId: "pv-2",
        owner: { kind: "plan", planId: "plan-1" },
        reason: "cancelled",
      },
      6,
    );
    apply(
      {
        type: "ValidationUnavailable",
        cycle: 1,
        roundId: null,
        owner: { kind: "plan", planId: "plan-1" },
        reason: "no validator",
      },
      7,
    );
    apply({ type: "PlanRejected", cycle: 1, planId: "plan-1" }, 8);
    apply({ type: "PlanSubmitted", cycle: 1, planId: "plan-2" }, 9);
    apply({ type: "PlanApproved", cycle: 1, planId: "plan-2" }, 10);
    apply({ type: "TaskExecutionStarted", cycle: 1, planId: "plan-2" }, 11);
    apply({ type: "ResultSubmitted", cycle: 1, resultId: "result-1", attemptId: "a-1" }, 12);
    apply(
      {
        type: "ResultValidationStarted",
        cycle: 1,
        owner: { kind: "result", resultId: "result-1", attemptId: "a-1" },
        roundId: "rv-error",
      },
      13,
    );
    apply(
      {
        type: "ResultValidationErrored",
        cycle: 1,
        owner: { kind: "result", resultId: "result-1", attemptId: "a-1" },
        roundId: "rv-error",
      },
      14,
    );
    apply(
      {
        type: "RoundSettled",
        cycle: 1,
        roundId: "rv-error",
        target: { kind: "result", resultId: "result-1", attemptId: "a-1" },
        planApprovalOwner: null,
        reason: "validator errored",
      },
      141,
    );
    apply(
      {
        type: "ResultValidationStarted",
        cycle: 1,
        owner: { kind: "result", resultId: "result-1", attemptId: "a-1" },
        roundId: "rv-cancel",
      },
      15,
    );
    apply(
      {
        type: "ResultValidationCancelled",
        cycle: 1,
        owner: { kind: "result", resultId: "result-1", attemptId: "a-1" },
        roundId: "rv-cancel",
      },
      16,
    );
    apply(
      {
        type: "ValidationUnavailable",
        cycle: 1,
        roundId: "rv-cancel",
        owner: { kind: "result", resultId: "result-1", attemptId: "a-1" },
        reason: "no validator",
      },
      17,
    );
    apply({ type: "TaskAssessmentStarted", cycle: 1, resultId: "result-1" }, 18);
    const dormantEventId = ulid();
    apply({ type: "TaskBecameDormant", cycle: 1, phase: "assess" }, 19, dormantEventId);
    apply({ type: "TaskResumed", cycle: 1, dormantEventId, phase: "assess" }, 20);
    apply({ type: "ResultInvalidated", cycle: 1, resultId: "result-1", attemptId: "a-1" }, 21);
    apply({ type: "ResultSubmitted", cycle: 1, resultId: "result-1", attemptId: "a-2" }, 22);
    apply(
      {
        type: "ResultChangesRequested",
        cycle: 1,
        resultId: "result-1",
        attemptId: "a-2",
        reviewId: "review-2",
      },
      23,
    );
    apply({ type: "ResultSubmitted", cycle: 1, resultId: "result-1", attemptId: "a-3" }, 24);
    apply(
      {
        type: "ResultRejected",
        cycle: 1,
        resultId: "result-1",
        attemptId: "a-3",
        decision: { kind: "validation", validationId: "rv-3" },
      },
      25,
    );

    const stale = reduceTaskLifecycleEvent(
      state,
      { type: "ResultAccepted", cycle: 1, resultId: "result-1", attemptId: "a-2", reviewId: "r" },
      at(26),
    );
    expect(stale.applied).toBe(false);
    expect(stale.state).toBe(state);
  });

  it.each(["execute", "assess"] as const)(
    "restores the exact %s dormant episode and rejects stale or mismatched resumes",
    (ownedPhase) => {
      let state = reduceTaskLifecycleEvent(
        taskState(),
        { type: "TaskExecutionStarted", cycle: 1, planId: null },
        at(1),
      ).state;
      if (ownedPhase === "assess") {
        state = reduceTaskLifecycleEvent(
          state,
          { type: "TaskAssessmentStarted", cycle: 1, resultId: null },
          at(2),
        ).state;
      }

      const dormantEventId = ulid();
      const dormant = reduceTaskLifecycleEvent(
        state,
        { type: "TaskBecameDormant", cycle: 1, phase: ownedPhase },
        at(3),
        { source: "system", eventId: dormantEventId },
      );
      expect(dormant).toMatchObject({
        applied: true,
        state: {
          phase: "assess",
          assessMode: "dormant",
          dormantEpisode: { eventId: dormantEventId, phase: ownedPhase },
        },
      });

      const wrongPhase = ownedPhase === "execute" ? "assess" : "execute";
      expect(
        reduceTaskLifecycleEvent(
          dormant.state,
          { type: "TaskResumed", cycle: 1, dormantEventId, phase: wrongPhase },
          at(4),
        ),
      ).toMatchObject({ applied: false, state: dormant.state });
      expect(
        reduceTaskLifecycleEvent(
          dormant.state,
          { type: "TaskResumed", cycle: 1, dormantEventId: ulid(), phase: ownedPhase },
          at(5),
        ),
      ).toMatchObject({ applied: false, state: dormant.state });

      const resumed = reduceTaskLifecycleEvent(
        dormant.state,
        { type: "TaskResumed", cycle: 1, dormantEventId, phase: ownedPhase },
        at(6),
      );
      expect(resumed).toMatchObject({
        applied: true,
        state: {
          phase: ownedPhase,
          assessMode: ownedPhase === "assess" ? "deliverable" : "none",
          dormantEpisode: null,
        },
      });
    },
  );

  it("reopens an error from the phase owned by its exact failure fact", () => {
    const planning = reduceTaskLifecycleEvent(
      taskState(),
      { type: "TaskPlanningStarted", cycle: 1 },
      at(1),
    ).state;
    const terminal = reduceTaskLifecycleEvent(
      planning,
      { type: "TaskFailed", cycle: 1, cause: "runtime" },
      at(2),
      { source: "system", eventId: "failure-owner" },
    );
    expect(terminal.state).toMatchObject({ phase: "closed", outcome: "error" });
    const reopened = reduceTaskLifecycleEvent(
      terminal.state,
      { type: "TaskReopened", previousCycle: 1, cycle: 2 },
      at(3),
    );
    expect(reopened).toMatchObject({ applied: true, state: { phase: "plan" } });
  });

  it("does not reopen an abandoned terminal fact", () => {
    const terminal = reduceTaskLifecycleEvent(
      taskState(),
      { type: "TaskCancelled", cycle: 1, cause: "user" },
      at(2),
      { source: "user", eventId: "cancelled-owner" },
    );
    const reopened = reduceTaskLifecycleEvent(
      terminal.state,
      { type: "TaskReopened", previousCycle: 1, cycle: 2 },
      at(3),
    );
    expect(reopened.applied).toBe(false);
  });

  it("lets later user and provider terminal authority replace an earlier decision", () => {
    const executing = reduceTaskLifecycleEvent(
      taskState(),
      { type: "TaskExecutionStarted", cycle: 1, planId: null },
      at(1),
    ).state;
    const accepted = reduceTaskLifecycleEvent(
      executing,
      { type: "TaskCompleted", cycle: 1, cause: "user" },
      at(2),
      { source: "user" },
    );
    const providerClosed = reduceTaskLifecycleEvent(
      accepted.state,
      { type: "TaskCancelled", cycle: 1, cause: "pr_closed" },
      at(3),
      { source: "system" },
    );
    expect(providerClosed).toMatchObject({ applied: true });
    expect(providerClosed.state).toMatchObject({ outcome: "abandoned", closureCause: "pr_closed" });

    const providerMerged = reduceTaskLifecycleEvent(
      providerClosed.state,
      { type: "TaskCompleted", cycle: 1, cause: "pr_merged" },
      at(4),
      { source: "system" },
    );
    expect(providerMerged).toMatchObject({ applied: true });
    expect(providerMerged.state).toMatchObject({ outcome: "success", closureCause: "pr_merged" });

    const delayedOwnerFailure = reduceTaskLifecycleEvent(
      providerMerged.state,
      { type: "TaskFailed", cycle: 1, cause: "runtime" },
      at(5),
      { source: "runtime" },
    );
    expect(delayedOwnerFailure.applied).toBe(false);
    expect(delayedOwnerFailure.state).toBe(providerMerged.state);
    expect(taskLifecycleProjectionOf(providerMerged.state)).not.toHaveProperty("closedFromPhase");
  });

  it("scopes validation unavailability and completion to the exact active request", () => {
    let state = reduceTaskLifecycleEvent(
      taskState(),
      { type: "TaskPlanningStarted", cycle: 1 },
      at(1),
    ).state;
    state = reduceTaskLifecycleEvent(
      state,
      { type: "PlanSubmitted", cycle: 1, planId: "plan-1" },
      at(2),
    ).state;
    state = reduceTaskLifecycleEvent(
      state,
      { type: "PlanValidationStarted", cycle: 1, planId: "plan-1", roundId: "pv-1" },
      at(3),
    ).state;
    state = reduceTaskLifecycleEvent(
      state,
      {
        type: "ValidationUnavailable",
        cycle: 1,
        roundId: "pv-1",
        owner: { kind: "plan", planId: "plan-1" },
        reason: "offline",
      },
      at(4),
    ).state;
    expect(state.activePlanValidationRoundId).toBeNull();

    state = reduceTaskLifecycleEvent(
      state,
      { type: "PlanValidationStarted", cycle: 1, planId: "plan-1", roundId: "pv-2" },
      at(5),
    ).state;
    const delayedUnavailable = reduceTaskLifecycleEvent(
      state,
      {
        type: "ValidationUnavailable",
        cycle: 1,
        roundId: "pv-1",
        owner: { kind: "plan", planId: "plan-1" },
        reason: "late",
      },
      at(6),
    );
    const delayedCompletion = reduceTaskLifecycleEvent(
      state,
      {
        type: "PlanValidationCompleted",
        cycle: 1,
        planId: "plan-1",
        roundId: "pv-1",
      },
      at(7),
    );
    expect(delayedUnavailable.applied).toBe(false);
    expect(delayedCompletion.applied).toBe(false);
    expect(state.activePlanValidationRoundId).toBe("pv-2");

    let resultState = reduceTaskLifecycleEvent(
      taskState(),
      { type: "TaskExecutionStarted", cycle: 1, planId: null },
      at(1),
    ).state;
    resultState = reduceTaskLifecycleEvent(
      resultState,
      { type: "ResultSubmitted", cycle: 1, resultId: "result-1", attemptId: "a-1" },
      at(2),
    ).state;
    resultState = reduceTaskLifecycleEvent(
      resultState,
      {
        type: "ResultValidationStarted",
        cycle: 1,
        owner: { kind: "result", resultId: "result-1", attemptId: "a-1" },
        roundId: "rv-1",
      },
      at(3),
    ).state;
    resultState = reduceTaskLifecycleEvent(
      resultState,
      {
        type: "ValidationUnavailable",
        cycle: 1,
        roundId: "rv-1",
        owner: { kind: "result", resultId: "result-1", attemptId: "a-1" },
        reason: "offline",
      },
      at(4),
    ).state;
    resultState = reduceTaskLifecycleEvent(
      resultState,
      {
        type: "ResultValidationStarted",
        cycle: 1,
        owner: { kind: "result", resultId: "result-1", attemptId: "a-1" },
        roundId: "rv-2",
      },
      at(5),
    ).state;
    const oldResultUnavailable = reduceTaskLifecycleEvent(
      resultState,
      {
        type: "ValidationUnavailable",
        cycle: 1,
        roundId: "rv-1",
        owner: { kind: "result", resultId: "result-1", attemptId: "a-1" },
        reason: "late",
      },
      at(6),
    );
    expect(oldResultUnavailable.applied).toBe(false);
    expect(resultState.activeResultValidationRoundId).toBe("rv-2");
  });

  it("binds every optional-Result validation outcome to the exact repository head", () => {
    const context = { source: "system" as const, ownerSnapshotAuthoritative: true };
    let state = reduceTaskLifecycleEvent(
      taskState(),
      { type: "TaskExecutionStarted", cycle: 1, planId: null },
      at(1),
      context,
    ).state;
    state = { ...state, currentRepositoryHead: "aaaaaaa" };

    const start = (roundId: string, second: number) => {
      const result = reduceTaskLifecycleEvent(
        state,
        {
          type: "ResultValidationStarted",
          cycle: 1,
          roundId,
          owner: { kind: "repository_head", headSha: "aaaaaaa" },
        },
        at(second),
        context,
      );
      expect(result.applied).toBe(true);
      state = result.state;
    };
    const finish = (payload: TaskLifecycleEventPayload, second: number) => {
      const result = reduceTaskLifecycleEvent(state, payload, at(second), context);
      expect(result.applied, payload.type).toBe(true);
      state = result.state;
      expect(state.activeResultValidationRoundId).toBeNull();
    };

    start("v-pass", 2);
    finish(
      {
        type: "ResultValidationCompleted",
        cycle: 1,
        roundId: "v-pass",
        owner: { kind: "repository_head", headSha: "aaaaaaa" },
      },
      3,
    );
    start("v-fail", 4);
    finish(
      {
        type: "ResultValidationCompleted",
        cycle: 1,
        roundId: "v-fail",
        owner: { kind: "repository_head", headSha: "aaaaaaa" },
      },
      5,
    );
    start("v-error", 6);
    finish(
      {
        type: "ResultValidationErrored",
        cycle: 1,
        roundId: "v-error",
        owner: { kind: "repository_head", headSha: "aaaaaaa" },
      },
      7,
    );
    start("v-cancel", 8);
    finish(
      {
        type: "ResultValidationCancelled",
        cycle: 1,
        roundId: "v-cancel",
        owner: { kind: "repository_head", headSha: "aaaaaaa" },
      },
      9,
    );
    start("v-unavailable", 10);
    finish(
      {
        type: "ValidationUnavailable",
        cycle: 1,
        roundId: "v-unavailable",
        owner: { kind: "repository_head", headSha: "aaaaaaa" },
        reason: "offline",
      },
      11,
    );

    start("v-old", 12);
    state = { ...state, currentRepositoryHead: "bbbbbbb" };
    for (const payload of [
      {
        type: "ResultValidationCompleted" as const,
        cycle: 1,
        roundId: "v-old",
        owner: { kind: "repository_head" as const, headSha: "aaaaaaa" },
      },
      {
        type: "ResultValidationErrored" as const,
        cycle: 1,
        roundId: "v-old",
        owner: { kind: "repository_head" as const, headSha: "aaaaaaa" },
      },
      {
        type: "ResultValidationCancelled" as const,
        cycle: 1,
        roundId: "v-old",
        owner: { kind: "repository_head" as const, headSha: "aaaaaaa" },
      },
      {
        type: "ValidationUnavailable" as const,
        cycle: 1,
        roundId: "v-old",
        owner: { kind: "repository_head" as const, headSha: "aaaaaaa" },
        reason: "late",
      },
    ]) {
      const delayed = reduceTaskLifecycleEvent(state, payload, at(13), context);
      expect(delayed.applied, payload.type).toBe(false);
      expect(delayed.state).toBe(state);
    }
    const delayedStart = reduceTaskLifecycleEvent(
      { ...state, activeResultValidationRoundId: null },
      {
        type: "ResultValidationStarted",
        cycle: 1,
        roundId: "v-delayed-start",
        owner: { kind: "repository_head", headSha: "aaaaaaa" },
      },
      at(14),
      context,
    );
    expect(delayedStart.applied).toBe(false);
  });

  it.each(["ResultInvalidated", "ResultChangesRequested", "ResultRejected"] as const)(
    "%s retires the attempt until a new submission",
    (type) => {
      let state = reduceTaskLifecycleEvent(
        taskState(),
        { type: "TaskExecutionStarted", cycle: 1, planId: null },
        at(1),
      ).state;
      state = reduceTaskLifecycleEvent(
        state,
        { type: "ResultSubmitted", cycle: 1, resultId: "result-1", attemptId: "a-1" },
        at(2),
      ).state;
      const retiringPayload =
        type === "ResultInvalidated"
          ? { type, cycle: 1, resultId: "result-1", attemptId: "a-1" }
          : type === "ResultChangesRequested"
            ? { type, cycle: 1, resultId: "result-1", attemptId: "a-1", reviewId: "review-1" }
            : {
                type,
                cycle: 1,
                resultId: "result-1",
                attemptId: "a-1",
                decision: { kind: "review" as const, reviewId: "review-1" },
              };
      state = reduceTaskLifecycleEvent(state, retiringPayload, at(3)).state;
      expect(state).toMatchObject({ currentResultId: null, currentResultAttemptId: null });

      for (const payload of [
        { type: "ResultReadyForReview" as const, cycle: 1, resultId: "result-1", attemptId: "a-1" },
        {
          type: "ResultAccepted" as const,
          cycle: 1,
          resultId: "result-1",
          attemptId: "a-1",
          reviewId: "late-review",
        },
      ]) {
        const delayed = reduceTaskLifecycleEvent(state, payload, at(4));
        expect(delayed.applied).toBe(false);
        expect(delayed.state).toBe(state);
      }

      const next = reduceTaskLifecycleEvent(
        state,
        { type: "ResultSubmitted", cycle: 1, resultId: "result-1", attemptId: "a-2" },
        at(5),
      );
      expect(next).toMatchObject({ applied: true });
      expect(next.state).toMatchObject({
        currentResultId: "result-1",
        currentResultAttemptId: "a-2",
      });
    },
  );
});

describe("agent lifecycle reducer", () => {
  function live(): AgentLifecycleProjection {
    const requested = reduceAgentLifecycleEvent(
      agentState(),
      {
        type: "AgentLifecycleSpawnRequested",
        agentId,
        runtimeId: "runtime-1",
        executionGeneration: 1,
        spawnIncarnationId: incarnation,
      },
      at(1),
    ).state;
    return reduceAgentLifecycleEvent(
      requested,
      {
        type: "AgentLifecycleSpawned",
        agentId,
        runtimeId: "runtime-1",
        executionGeneration: 1,
        spawnIncarnationId: incarnation,
        pid: 42,
        turnEpoch: 0,
      },
      at(2),
    ).state;
  }

  it("retains predecessor occupancy through disconnect, replacement intent and Starting", () => {
    const identity = {
      agentId,
      runtimeId: "runtime-1",
      executionGeneration: 1,
      spawnIncarnationId: incarnation,
    };
    const disconnected = reduceAgentLifecycleEvent(
      live(),
      {
        type: "AgentLifecycleDisconnected",
        ...identity,
      },
      at(3),
    ).state;
    expect(disconnected).toMatchObject({
      pid: null,
      processUnconfirmedAt: at(3),
      processUnconfirmedIncarnationId: incarnation,
    });
    const replacementIdentity = { ...identity, spawnIncarnationId: crypto.randomUUID() };
    const requested = reduceAgentLifecycleEvent(
      disconnected,
      {
        type: "AgentLifecycleSpawnRequested",
        ...replacementIdentity,
      },
      at(4),
    ).state;
    const starting = reduceAgentLifecycleEvent(
      requested,
      {
        type: "AgentLifecycleReconciled",
        ...replacementIdentity,
        state: "unknown",
        pid: null,
        turnEpoch: null,
        runtimeObservedState: "unknown",
        runtimeObservedTurnEpoch: null,
        runtimeObservedAt: at(5).toISOString(),
        processAbsent: false,
      },
      at(5),
    ).state;
    expect(starting.processUnconfirmedIncarnationId).toBe(incarnation);
    const materialized = reduceAgentLifecycleEvent(
      starting,
      {
        type: "AgentLifecycleSpawned",
        ...replacementIdentity,
        pid: 43,
        turnEpoch: 0,
      },
      at(6),
    ).state;
    expect(materialized.processUnconfirmedAt).toBeNull();
    const absent = reduceAgentLifecycleEvent(
      starting,
      {
        type: "AgentLifecycleReconciled",
        ...replacementIdentity,
        state: "unknown",
        pid: null,
        turnEpoch: null,
        runtimeObservedState: "unknown",
        runtimeObservedTurnEpoch: null,
        runtimeObservedAt: at(6).toISOString(),
        processAbsent: true,
      },
      at(6),
    ).state;
    expect(absent.processUnconfirmedAt).toBeNull();
    const existing = reduceAgentLifecycleEvent(
      starting,
      {
        type: "AgentLifecycleSpawnFailed",
        ...identity,
        error: "agent already exists",
      },
      at(6),
      { preclassifiedObsoleteReason: "stale_incarnation" },
    );
    expect(existing.applied).toBe(false);
    expect(existing.state.processUnconfirmedAt).toEqual(at(3));
    const terminalFacts = [
      { type: "AgentLifecycleExited", ...identity, exitCode: 0, signal: null, reason: "stopped" },
      { type: "AgentLifecycleSpawnFailed", ...identity, error: "spawn cancelled" },
    ] satisfies AgentLifecycleEventPayload[];
    for (const terminal of terminalFacts) {
      const released = reduceAgentLifecycleEvent(
        starting,
        {
          ...terminal,
        },
        at(6),
        { preclassifiedObsoleteReason: "stale_incarnation" },
      );
      expect(released.applied).toBe(true);
      expect(released.state).toEqual({
        ...starting,
        processUnconfirmedAt: null,
        processUnconfirmedIncarnationId: null,
      });
      const foreign = reduceAgentLifecycleEvent(
        starting,
        {
          ...terminal,
          spawnIncarnationId: crypto.randomUUID(),
        },
        at(6),
      );
      expect(foreign.applied).toBe(false);
      expect(foreign.state.processUnconfirmedAt).toEqual(at(3));
    }
  });

  it("keeps spawn intent unknown until runtime evidence arrives", () => {
    const requested = reduceAgentLifecycleEvent(
      agentState(),
      {
        type: "AgentLifecycleSpawnRequested",
        agentId,
        runtimeId: "runtime-1",
        executionGeneration: 1,
        spawnIncarnationId: incarnation,
      },
      at(1),
    );
    expect(requested).toMatchObject({
      applied: true,
      state: {
        state: "unknown",
        pid: null,
        runtimeId: "runtime-1",
        executionGeneration: 1,
        turnIncarnationId: incarnation,
      },
    });
  });

  it("records a control-plane stop request without inventing runtime state", () => {
    const state = live();
    const stop = reduceAgentLifecycleEvent(
      state,
      {
        type: "AgentLifecycleStopRequested",
        agentId,
        runtimeId: "runtime-1",
        executionGeneration: 1,
        spawnIncarnationId: incarnation,
        reason: "user_stop",
      },
      at(3),
    );
    expect(stop).toEqual({ applied: true, state });
    expect(
      reduceAgentLifecycleEvent(
        state,
        {
          type: "AgentLifecycleStopRequested",
          agentId,
          runtimeId: "runtime-2",
          executionGeneration: 1,
          spawnIncarnationId: incarnation,
          reason: "stale_stop",
        },
        at(3),
      ),
    ).toMatchObject({ applied: false, state });

    const exited = reduceAgentLifecycleEvent(
      stop.state,
      {
        type: "AgentLifecycleExited",
        agentId,
        runtimeId: "runtime-1",
        executionGeneration: 1,
        spawnIncarnationId: incarnation,
        exitCode: 0,
        signal: null,
        reason: "stopped",
      },
      at(4),
    );
    expect(exited).toMatchObject({
      applied: true,
      state: { state: "unknown", pid: null, runtimeObservedState: "unknown" },
    });
  });

  it("applies exact process and turn facts and rejects older identities", () => {
    let state = live();
    const changed = reduceAgentLifecycleEvent(
      state,
      {
        type: "AgentLifecycleStateChanged",
        agentId,
        runtimeId: "runtime-1",
        executionGeneration: 1,
        spawnIncarnationId: incarnation,
        turnEpoch: 4,
        state: "dreaming",
      },
      at(4),
    );
    expect(changed.applied).toBe(true);
    state = changed.state;
    expect(state).toMatchObject({ state: "dreaming", turnEpoch: 4, pid: 42 });

    const olderTurn = reduceAgentLifecycleEvent(
      state,
      {
        type: "AgentLifecycleStateChanged",
        agentId,
        runtimeId: "runtime-1",
        executionGeneration: 1,
        spawnIncarnationId: incarnation,
        turnEpoch: 3,
        state: "idle",
      },
      at(5),
    );
    expect(olderTurn.applied).toBe(false);

    const reconciled = reduceAgentLifecycleEvent(
      state,
      {
        type: "AgentLifecycleReconciled",
        agentId,
        runtimeId: "runtime-1",
        executionGeneration: 1,
        spawnIncarnationId: incarnation,
        state: "idle",
        pid: 42,
        turnEpoch: 0,
        runtimeObservedState: "idle",
        runtimeObservedTurnEpoch: 0,
        runtimeObservedAt: at(6).toISOString(),
      },
      at(6),
    );
    expect(reconciled.state.state).toBe("idle");

    const staleProcess = reduceAgentLifecycleEvent(
      reconciled.state,
      {
        type: "AgentLifecycleDisconnected",
        agentId,
        runtimeId: "runtime-old",
        executionGeneration: 0,
        spawnIncarnationId: crypto.randomUUID(),
      },
      at(7),
    );
    expect(staleProcess.applied).toBe(false);
  });

  it.each([
    ["AgentLifecycleExited", "unknown"],
    ["AgentLifecycleDisconnected", "unknown"],
    ["AgentLifecycleSpawnFailed", "errored"],
  ] as const)("projects %s for the current process", (type, expectedState) => {
    const common = {
      type,
      agentId,
      runtimeId: "runtime-1",
      executionGeneration: 1,
      spawnIncarnationId: incarnation,
    };
    const payload =
      type === "AgentLifecycleExited"
        ? { ...common, exitCode: 0, signal: null, reason: "clean" as const }
        : type === "AgentLifecycleSpawnFailed"
          ? { ...common, error: "spawn failed" }
          : common;
    const result = reduceAgentLifecycleEvent(live(), payload as AgentLifecycleEventPayload, at(4));
    expect(result.applied).toBe(true);
    expect(result.state).toMatchObject({ state: expectedState, pid: null });
  });

  it("projects an exact user-action nudge reset to unknown", () => {
    const current = live();
    const reset = reduceAgentLifecycleEvent(
      current,
      {
        type: "AgentLifecycleUserReset",
        agentId,
        runtimeId: current.runtimeId,
        executionGeneration: current.executionGeneration,
        spawnIncarnationId: current.turnIncarnationId,
        reason: "nudge_loop",
      },
      at(4),
    );
    expect(reset).toMatchObject({ applied: true, state: { state: "unknown", pid: null } });

    const stale = reduceAgentLifecycleEvent(
      current,
      {
        type: "AgentLifecycleUserReset",
        agentId,
        runtimeId: current.runtimeId,
        executionGeneration: current.executionGeneration + 1,
        spawnIncarnationId: crypto.randomUUID(),
        reason: "nudge_loop",
      },
      at(4),
    );
    expect(stale.applied).toBe(false);
  });

  it.each(["AgentLifecycleHeartbeatTimedOut", "AgentLifecycleInactivityObserved"] as const)(
    "journals %s without inferring process state",
    (type) => {
      const state = live();
      const before = structuredClone(state);
      const result = reduceAgentLifecycleEvent(
        state,
        {
          type,
          agentId,
          runtimeId: "runtime-1",
          executionGeneration: 1,
          spawnIncarnationId: incarnation,
          lastActivityAt: at(3).toISOString(),
        },
        at(4),
      );
      expect(result).toEqual({ applied: true, state: before });
    },
  );

  it("replays a chain containing historical and current inactivity lifecycle facts", () => {
    const identity = {
      agentId,
      runtimeId: "runtime-1",
      executionGeneration: 1,
      spawnIncarnationId: incarnation,
    };
    const baseline = [
      agentRow("a0", null, { type: "AgentLifecycleCreated", agentId, executionGeneration: 0 }, 0),
      agentRow("a1", "a0", { type: "AgentLifecycleSpawnRequested", ...identity }, 1),
      agentRow(
        "a2",
        "a1",
        { type: "AgentLifecycleSpawned", ...identity, pid: 42, turnEpoch: 0 },
        2,
      ),
    ];
    const historical = agentRow(
      "a3",
      "a2",
      {
        type: "AgentLifecycleHeartbeatTimedOut",
        ...identity,
        lastActivityAt: at(2).toISOString(),
      },
      3,
    );
    const current = agentRow(
      "a4",
      "a3",
      {
        type: "AgentLifecycleInactivityObserved",
        ...identity,
        lastActivityAt: at(2).toISOString(),
      },
      4,
    );
    expect(
      replayAgentLifecycleChain([...baseline, historical, current], taskId, agentId).state,
    ).toEqual(replayAgentLifecycleChain(baseline, taskId, agentId).state);
    expect(historical.eventType).toBe("AgentLifecycleHeartbeatTimedOut");
    expect(historical.payload.type).toBe("AgentLifecycleHeartbeatTimedOut");
  });

  it("keeps a repository-invalidated process errored on disconnect", () => {
    const result = reduceAgentLifecycleEvent(
      live(),
      {
        type: "AgentLifecycleDisconnected",
        agentId,
        runtimeId: "runtime-1",
        executionGeneration: 1,
        spawnIncarnationId: incarnation,
        state: "errored",
      },
      at(4),
    );
    expect(result.state).toMatchObject({ state: "errored", pid: null });
  });

  it("honors an authority-preclassified obsolete runtime fact", () => {
    const state = live();
    const stale = reduceAgentLifecycleEvent(
      state,
      {
        type: "AgentLifecycleDisconnected",
        agentId,
        runtimeId: "runtime-1",
        executionGeneration: 1,
        spawnIncarnationId: incarnation,
      },
      at(4),
      { preclassifiedObsoleteReason: "older runtime stream sequence" },
    );
    expect(stale.applied).toBe(false);
    expect(stale.state).toBe(state);
  });

  it.each([
    {
      type: "WorktreeChanged" as const,
      dirty: true,
      changedFileCount: 0,
      uncommittedOnly: true as const,
    },
    {
      type: "CommitDetected" as const,
      sha: "0123456",
      branch: "feature/runtime-events",
      message: "Record runtime lifecycle facts",
      changedFileCount: 0,
    },
  ])("journals $type without changing process projection", (fact) => {
    const state = live();
    const result = reduceAgentLifecycleEvent(
      state,
      {
        ...fact,
        agentId,
        runtimeId: "runtime-1",
        executionGeneration: 1,
        spawnIncarnationId: incarnation,
      },
      at(4),
    );
    expect(result).toEqual({ applied: true, state });
  });
});

describe("linked lifecycle replay", () => {
  it("follows predecessors instead of input or ULID order", () => {
    const rows = [
      taskRow("z-head", "a-middle", { type: "TaskExecutionStarted", cycle: 1, planId: null }, 2),
      taskRow("m-base", null, { type: "TaskCreated", cycle: 1 }, 0),
      taskRow("a-middle", "m-base", { type: "TaskPlanningStarted", cycle: 1 }, 1),
    ];
    const forward = replayTaskLifecycleChain(rows, taskId, "z-head");
    const shuffled = replayTaskLifecycleChain([...rows].reverse(), taskId, "z-head");
    expect(shuffled.state).toEqual(forward.state);
    expect(shuffled.orderedEvents.map((row) => row.id)).toEqual(["m-base", "a-middle", "z-head"]);
  });

  it("replays authoritative terminal decisions in journal order", () => {
    const rows = [
      taskRow("t0", null, { type: "TaskCreated", cycle: 1 }, 0),
      taskRow("t1", "t0", { type: "TaskExecutionStarted", cycle: 1, planId: null }, 1),
      taskRow("t2", "t1", { type: "TaskCompleted", cycle: 1, cause: "user" }, 2, "user"),
      taskRow("t3", "t2", { type: "TaskCancelled", cycle: 1, cause: "pr_closed" }, 3),
      taskRow("t4", "t3", { type: "TaskCompleted", cycle: 1, cause: "pr_merged" }, 4),
    ];
    expect(replayTaskLifecycleChain(rows.slice(0, 4), taskId, "t3").state).toMatchObject({
      outcome: "abandoned",
      closureCause: "pr_closed",
    });
    expect(replayTaskLifecycleChain(rows, taskId, "t4").state).toMatchObject({
      outcome: "success",
      closureCause: "pr_merged",
    });
  });

  it("replays repository-head validation ownership and rejects obsolete completions", () => {
    const rows = [
      taskRow("rh0", null, { type: "TaskCreated", cycle: 1 }, 0),
      taskRow("rh1", "rh0", { type: "TaskExecutionStarted", cycle: 1, planId: null }, 1),
      taskRow(
        "rh2",
        "rh1",
        {
          type: "ResultValidationStarted",
          cycle: 1,
          roundId: "validation-a",
          owner: { kind: "repository_head", headSha: "aaaaaaa" },
        },
        2,
      ),
      taskRow(
        "rh3",
        "rh2",
        {
          type: "ResultValidationCompleted",
          cycle: 1,
          roundId: "validation-a",
          owner: { kind: "repository_head", headSha: "aaaaaaa" },
        },
        3,
      ),
      taskRow(
        "rh4",
        "rh3",
        {
          type: "ResultValidationStarted",
          cycle: 1,
          roundId: "validation-b",
          owner: { kind: "repository_head", headSha: "bbbbbbb" },
        },
        4,
      ),
      taskRow(
        "rh5",
        "rh4",
        {
          type: "ResultValidationErrored",
          cycle: 1,
          roundId: "validation-a",
          owner: { kind: "repository_head", headSha: "aaaaaaa" },
        },
        5,
      ),
      taskRow(
        "rh6",
        "rh5",
        {
          type: "ResultValidationCompleted",
          cycle: 1,
          roundId: "validation-b",
          owner: { kind: "repository_head", headSha: "bbbbbbb" },
        },
        6,
      ),
      taskRow("rh7", "rh6", { type: "TaskAssessmentStarted", cycle: 1, resultId: null }, 7),
      taskRow(
        "rh8",
        "rh7",
        {
          type: "ResultValidationCompleted",
          cycle: 1,
          roundId: "validation-c",
          owner: { kind: "repository_head", headSha: "bbbbbbb" },
        },
        8,
      ),
    ];
    const replay = replayTaskLifecycleChain(rows, taskId, "rh8");
    expect(replay.state).toMatchObject({
      phase: "assess",
      currentRepositoryHead: "bbbbbbb",
      activeResultValidationRoundId: null,
    });
    expect(replay.appliedEventIds.has("rh5")).toBe(false);
    expect(replay.appliedEventIds.has("rh6")).toBe(true);
    expect(replay.appliedEventIds.has("rh8")).toBe(false);
  });

  it("replays exact Result-attempt validation ownership", () => {
    const rows = [
      taskRow("rv0", null, { type: "TaskCreated", cycle: 1 }, 0),
      taskRow("rv1", "rv0", { type: "TaskExecutionStarted", cycle: 1, planId: null }, 1),
      taskRow(
        "rv2",
        "rv1",
        { type: "ResultSubmitted", cycle: 1, resultId: "result-1", attemptId: "attempt-1" },
        2,
      ),
      taskRow(
        "rv3",
        "rv2",
        {
          type: "ResultValidationStarted",
          cycle: 1,
          roundId: "validation-1",
          owner: { kind: "result", resultId: "result-1", attemptId: "attempt-1" },
        },
        3,
      ),
      taskRow(
        "rv4",
        "rv3",
        {
          type: "ResultValidationCompleted",
          cycle: 1,
          roundId: "validation-1",
          owner: { kind: "result", resultId: "result-1", attemptId: "attempt-1" },
        },
        4,
      ),
      taskRow(
        "rv5",
        "rv4",
        {
          type: "RoundSettled",
          cycle: 1,
          roundId: "validation-1",
          target: { kind: "result", resultId: "result-1", attemptId: "attempt-1" },
          planApprovalOwner: null,
          reason: "complete",
        },
        5,
      ),
    ];
    const replay = replayTaskLifecycleChain(rows, taskId, "rv5");
    expect(replay.state.activeResultValidationRoundId).toBeNull();
    expect(replay.appliedEventIds.has("rv3")).toBe(true);
    expect(replay.appliedEventIds.has("rv4")).toBe(true);
  });

  it.each([
    {
      name: "missing baseline",
      rows: [taskRow("one", "missing", { type: "TaskPlanningStarted", cycle: 1 }, 1)],
      message: "expected one baseline",
    },
    {
      name: "duplicate baseline",
      rows: [
        taskRow("one", null, { type: "TaskCreated", cycle: 1 }, 0),
        taskRow("two", null, { type: "TaskCreated", cycle: 1 }, 1),
      ],
      message: "expected one baseline",
    },
    {
      name: "fork",
      rows: [
        taskRow("one", null, { type: "TaskCreated", cycle: 1 }, 0),
        taskRow("two", "one", { type: "TaskPlanningStarted", cycle: 1 }, 1),
        taskRow("three", "one", { type: "TaskExecutionStarted", cycle: 1, planId: null }, 2),
      ],
      message: "2 successors",
    },
    {
      name: "cross subject",
      rows: [
        {
          ...taskRow("one", null, { type: "TaskCreated", cycle: 1 }, 0),
          lifecycleTaskId: "another-task",
        },
      ],
      message: "cross-subject",
    },
    {
      name: "type mismatch",
      rows: [
        {
          ...taskRow("one", null, { type: "TaskCreated", cycle: 1 }, 0),
          eventType: "TaskPlanningStarted",
        },
      ],
      message: "type does not match payload",
    },
  ])("rejects $name corruption", ({ rows, message }) => {
    expect(() => replayTaskLifecycleChain(rows, taskId)).toThrow(message);
  });

  it("rejects an unreachable cursor", () => {
    const rows = [taskRow("one", null, { type: "TaskCreated", cycle: 1 }, 0)];
    expect(() => replayTaskLifecycleChain(rows, taskId, "foreign-head")).toThrow(
      "does not name this subject",
    );
  });

  it("rejects a payload from the other lifecycle union", () => {
    const row = {
      ...taskRow("one", null, { type: "TaskCreated", cycle: 1 }, 0),
      eventType: "AgentLifecycleCreated",
      payload: {
        type: "AgentLifecycleCreated",
        agentId,
        executionGeneration: 0,
      } satisfies EventPayloadJson,
    };
    expect(() => replayTaskLifecycleChain([row], taskId)).toThrow("is not TaskCreated");
  });
});

describe("TaskReplanningRequested", () => {
  it.each(["execute", "assess"] as const)(
    "replays the exact user transition from %s without changing cycle or Plan identity",
    (phase) => {
      const state = { ...taskState(), phase, currentPlanId: "plan-1" };
      const payload = {
        type: "TaskReplanningRequested" as const,
        cycle: 1,
        planId: "plan-1",
        userId: "user-1",
        instructions: "Cover retries",
      };
      const reduced = reduceTaskLifecycleEvent(state, payload, at(5), { source: "user" });
      expect(reduced.applied).toBe(true);
      expect(reduced.state).toMatchObject({
        phase: "plan",
        planGate: "authoring",
        cycle: 1,
        currentPlanId: "plan-1",
        phaseChangedAt: at(5),
      });
      expect(
        reduceTaskLifecycleEvent(state, { ...payload, planId: "stale" }, at(5), { source: "user" })
          .applied,
      ).toBe(false);
      expect(reduceTaskLifecycleEvent(state, payload, at(5), { source: "agent" }).applied).toBe(
        false,
      );
      expect(
        reduceTaskLifecycleEvent(reduced.state, payload, at(6), { source: "user" }).applied,
      ).toBe(false);
    },
  );

  it("applies a parent coordinator's request only as an agent fact", () => {
    const state = { ...taskState(), phase: "execute" as const, currentPlanId: "plan-1" };
    const payload = {
      type: "TaskReplanningRequested" as const,
      cycle: 1,
      planId: "plan-1",
      parentRequest: { parentTaskId: "goal", agentId: 7, questionTodoId: "mirror" },
    };
    const reduced = reduceTaskLifecycleEvent(state, payload, at(5), { source: "agent" });
    expect(reduced.applied).toBe(true);
    expect(reduced.state).toMatchObject({ phase: "plan", planGate: "authoring" });
    expect(reduceTaskLifecycleEvent(state, payload, at(5), { source: "user" }).applied).toBe(false);
  });
});

describe("replanning requester schema", () => {
  const parentRequest = { parentTaskId: "goal", agentId: 7, questionTodoId: "mirror" };
  it.each([
    { type: "TaskReplanningRequested", cycle: 1, planId: "plan-1" },
    { type: "TaskFollowupPlanningRequested", cycle: 2, reopenedEventId: "reopen" },
  ])("accepts exactly one requester shape for $type", (base) => {
    const parse = (fields: object) =>
      taskLifecycleEventPayloadSchema.safeParse({ ...base, ...fields }).success;
    expect(parse({ userId: "user", instructions: "Replan" })).toBe(true);
    expect(parse({ parentRequest })).toBe(true);
    for (const mixture of [
      {},
      { userId: "user" },
      { instructions: "Replan" },
      { parentRequest, userId: "user" },
      { parentRequest, instructions: "Replan" },
      { parentRequest, userId: "user", instructions: "Replan" },
    ])
      expect(parse(mixture), JSON.stringify(mixture)).toBe(false);
  });
});

describe("TaskAssessmentWoken", () => {
  it("applies only in deliverable assessment and leaves the review state unchanged", () => {
    const review = { ...taskState(), phase: "assess" as const, assessMode: "deliverable" as const };
    const payload = { type: "TaskAssessmentWoken" as const, cycle: 1 };
    expect(reduceTaskLifecycleEvent(review, payload, at(5), { source: "user" })).toEqual({
      applied: true,
      state: review,
    });
    for (const state of [
      { ...taskState(), phase: "execute" as const },
      { ...review, assessMode: "dormant" as const },
    ]) {
      expect(reduceTaskLifecycleEvent(state, payload, at(5), { source: "user" })).toMatchObject({
        applied: false,
        state,
      });
    }
  });
});

describe("continuous runtime idle clock", () => {
  const identity = {
    agentId,
    runtimeId: "runtime-idle-clock",
    executionGeneration: 0,
    spawnIncarnationId: incarnation,
  };
  function spawned() {
    const requested = reduceAgentLifecycleEvent(
      agentState(),
      { type: "AgentLifecycleSpawnRequested", ...identity },
      at(1),
    );
    expect(requested.applied).toBe(true);
    return reduceAgentLifecycleEvent(
      requested.state,
      { type: "AgentLifecycleSpawned", ...identity, pid: 42, turnEpoch: 1 },
      at(2),
    ).state;
  }
  function changed(
    state: AgentLifecycleProjection,
    second: number,
    next: "idle" | "working",
    turnEpoch = 1,
  ) {
    return reduceAgentLifecycleEvent(
      state,
      { type: "AgentLifecycleStateChanged", ...identity, state: next, turnEpoch },
      at(second),
    );
  }

  it("stamps first authoritative Idle and preserves it across repeated observations and stop intent", () => {
    const first = changed(spawned(), 3, "idle").state;
    expect(first.runtimeIdleSince).toEqual(at(3));
    const repeated = changed(first, 23, "idle").state;
    expect(repeated.runtimeObservedAt).toEqual(at(23));
    expect(repeated.runtimeIdleSince).toEqual(at(3));
    const stop = reduceAgentLifecycleEvent(
      repeated,
      { type: "AgentLifecycleStopRequested", ...identity, reason: "idle_ttl" },
      at(24),
    );
    expect(stop.applied).toBe(true);
    expect(stop.state.runtimeIdleSince).toEqual(at(3));
  });

  it("uses observation time and clears the interval when working resumes or a new turn arrives", () => {
    const first = reduceAgentLifecycleEvent(
      spawned(),
      {
        type: "AgentLifecycleStateChanged",
        ...identity,
        state: "idle",
        turnEpoch: 1,
        runtimeObservedAt: at(3).toISOString(),
      },
      at(10),
    ).state;
    expect(first.runtimeIdleSince).toEqual(at(3));
    const working = changed(first, 11, "working").state;
    expect(working.runtimeIdleSince).toBeNull();
    expect(changed(working, 12, "idle").state.runtimeIdleSince).toEqual(at(12));
    const nextTurn = changed(first, 13, "idle", 2);
    expect(nextTurn.applied).toBe(true);
    expect(nextTurn.state.runtimeIdleSince).toEqual(at(13));
    const stale = changed(nextTurn.state, 14, "idle", 1);
    expect(stale.applied).toBe(false);
    expect(stale.state.runtimeIdleSince).toEqual(at(13));
  });

  it.each(["AgentLifecycleExited", "AgentLifecycleDisconnected"] as const)(
    "clears idle time on %s and restarts on reconnect Idle",
    (type) => {
      const first = changed(spawned(), 3, "idle").state;
      const stopped = reduceAgentLifecycleEvent(
        first,
        type === "AgentLifecycleExited"
          ? { type, ...identity, exitCode: 0, signal: null, reason: "stopped" }
          : { type, ...identity },
        at(4),
      );
      expect(stopped.applied).toBe(true);
      expect(stopped.state.runtimeIdleSince).toBeNull();
      const reconnected = reduceAgentLifecycleEvent(
        stopped.state,
        {
          type: "AgentLifecycleReconciled",
          ...identity,
          state: "idle",
          pid: 42,
          turnEpoch: 1,
          runtimeObservedState: "idle",
          runtimeObservedAt: at(8).toISOString(),
          runtimeObservedTurnEpoch: 1,
        },
        at(9),
      );
      expect(reconnected.applied).toBe(true);
      expect(reconnected.state.runtimeIdleSince).toEqual(at(8));
    },
  );

  it("clears idle time for a replacement spawn and ignores facts from the old incarnation", () => {
    const first = changed(spawned(), 3, "idle").state;
    const exited = reduceAgentLifecycleEvent(
      first,
      { type: "AgentLifecycleExited", ...identity, exitCode: 0, signal: null, reason: "stopped" },
      at(4),
    ).state;
    const replacement = { ...identity, spawnIncarnationId: crypto.randomUUID() };
    const requested = reduceAgentLifecycleEvent(
      exited,
      { type: "AgentLifecycleSpawnRequested", ...replacement },
      at(5),
    );
    expect(requested.applied).toBe(true);
    expect(requested.state.runtimeIdleSince).toBeNull();
    const stale = changed(requested.state, 6, "idle");
    expect(stale.applied).toBe(false);
    expect(stale.state.runtimeIdleSince).toBeNull();
    const fresh = reduceAgentLifecycleEvent(
      requested.state,
      { type: "AgentLifecycleStateChanged", ...replacement, state: "idle", turnEpoch: 0 },
      at(7),
    );
    expect(fresh.applied).toBe(true);
    expect(fresh.state.runtimeIdleSince).toEqual(at(7));
  });
});

it("control-plane state facts preserve the runtime observation tuple", () => {
  const state = {
    ...agentState(),
    runtimeId: "runtime",
    runtimeObservedState: "working" as const,
    runtimeObservedAt: at(2),
    runtimeObservedSpawnIncarnationId: incarnation,
    runtimeObservedTurnEpoch: 3,
    turnEpoch: 3,
    turnIncarnationId: incarnation,
    state: "working" as const,
    runningSince: at(1),
  };
  const result = reduceAgentLifecycleEvent(
    state,
    {
      type: "AgentLifecycleStateChanged",
      agentId,
      executionGeneration: 0,
      runtimeId: "runtime",
      spawnIncarnationId: incarnation,
      turnEpoch: 3,
      state: "errored",
      stateSource: "control_plane",
    },
    at(5),
  );
  expect(result.applied).toBe(true);
  expect(result.state).toMatchObject({
    state: "errored",
    stoppedAt: at(5),
    runningSince: null,
    runtimeObservedState: "working",
    runtimeObservedAt: at(2),
    runtimeObservedSpawnIncarnationId: incarnation,
    runtimeObservedTurnEpoch: 3,
  });
});

describe("TaskFollowupPlanningRequested", () => {
  it("requires the exact successful reopen fact on replay and live admission", () => {
    const payload = {
      type: "TaskFollowupPlanningRequested" as const,
      cycle: 2,
      reopenedEventId: "reopen",
      userId: "user",
      instructions: "Plan this follow-up",
    };
    const rows = [
      taskRow("create", null, { type: "TaskCreated", cycle: 1 }, 0),
      taskRow("execute", "create", { type: "TaskExecutionStarted", cycle: 1, planId: null }, 1),
      taskRow("complete", "execute", { type: "TaskCompleted", cycle: 1, cause: "user" }, 2),
      taskRow(
        "reopen",
        "complete",
        { type: "TaskReopened", cycle: 2, previousCycle: 1 },
        3,
        "user",
      ),
    ];
    const before = replayTaskLifecycleChain(rows, taskId).state;
    for (const change of [{ reopenedEventId: "foreign" }, { cycle: 3 }]) {
      expect(
        reduceTaskLifecycleEvent(before, { ...payload, ...change }, at(4), { source: "user" })
          .applied,
      ).toBe(false);
    }
    expect(
      reduceTaskLifecycleEvent({ ...before, currentPlanId: "current" }, payload, at(4), {
        source: "user",
      }).applied,
    ).toBe(false);
    expect(reduceTaskLifecycleEvent(before, payload, at(4), { source: "agent" }).applied).toBe(
      false,
    );
    expect(
      reduceTaskLifecycleEvent({ ...before, followupReopenedEventId: null }, payload, at(4), {
        source: "user",
      }).applied,
    ).toBe(false);
    const parentPayload = {
      type: "TaskFollowupPlanningRequested" as const,
      cycle: 2,
      reopenedEventId: "reopen",
      parentRequest: { parentTaskId: "goal", agentId: 7, questionTodoId: "mirror" },
    };
    expect(
      reduceTaskLifecycleEvent(before, parentPayload, at(4), { source: "agent" }).state,
    ).toMatchObject({ phase: "plan", planGate: "authoring" });
    expect(reduceTaskLifecycleEvent(before, parentPayload, at(4), { source: "user" }).applied).toBe(
      false,
    );
    const replay = replayTaskLifecycleChain(
      [...rows, taskRow("replan", "reopen", payload, 4, "user")],
      taskId,
    );
    expect(replay.state).toMatchObject({
      phase: "plan",
      cycle: 2,
      currentPlanId: null,
      planGate: "authoring",
    });
  });
});

describe("orthogonal execution pause facts", () => {
  it("replays pause and resume without replacing phase, validation or dormant ownership", () => {
    const rows = [
      taskRow("p0", null, { type: "TaskCreated", cycle: 1 }, 0),
      taskRow("p1", "p0", { type: "TaskPlanningStarted", cycle: 1 }, 1),
      taskRow(
        "p2",
        "p1",
        { type: "TaskExecutionPaused", cycle: 1, userId: "user-pause" },
        2,
        "user",
      ),
    ];
    const paused = replayTaskLifecycleChain(rows, taskId).state;
    expect(paused).toMatchObject({
      phase: "plan",
      pausedAt: at(2),
      pausedBy: "user-pause",
      phaseChangedAt: at(1),
    });
    const resumed = replayTaskLifecycleChain(
      [
        ...rows,
        taskRow(
          "p3",
          "p2",
          { type: "TaskExecutionResumed", cycle: 1, userId: "user-pause" },
          3,
          "user",
        ),
      ],
      taskId,
    ).state;
    expect(resumed).toMatchObject({
      phase: "plan",
      planGate: "authoring",
      pausedAt: null,
      pausedBy: null,
      phaseChangedAt: at(1),
    });
    const dormant = {
      ...resumed,
      phase: "assess" as const,
      planGate: "none" as const,
      assessMode: "dormant" as const,
      dormantEpisode: { eventId: "dormant-owner", phase: "execute" as const },
      activeResultValidationRoundId: "round",
    };
    const result = reduceTaskLifecycleEvent(
      dormant,
      { type: "TaskExecutionPaused", cycle: 1, userId: "user-pause" },
      at(4),
    );
    expect(result.state).toEqual({ ...dormant, pausedAt: at(4), pausedBy: "user-pause" });
  });

  it("keeps duplicate pause attribution and clears pause on terminal winners", () => {
    const first = reduceTaskLifecycleEvent(
      taskState(),
      { type: "TaskExecutionPaused", cycle: 1, userId: "u1" },
      at(1),
    );
    const duplicate = reduceTaskLifecycleEvent(
      first.state,
      { type: "TaskExecutionPaused", cycle: 1, userId: "u2" },
      at(2),
    );
    expect(duplicate.applied).toBe(false);
    expect(duplicate.state.pausedBy).toBe("u1");
    const terminal = reduceTaskLifecycleEvent(
      first.state,
      { type: "TaskCancelled", cycle: 1, cause: "user" },
      at(3),
      { source: "user" },
    );
    expect(terminal.state).toMatchObject({ phase: "closed", pausedAt: null, pausedBy: null });
    expect(
      reduceTaskLifecycleEvent(
        terminal.state,
        { type: "TaskExecutionResumed", cycle: 1, userId: "u1" },
        at(4),
      ).applied,
    ).toBe(false);
  });
});
