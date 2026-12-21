import {
  agentLifecycleEventPayloadSchema,
  taskLifecycleEventPayloadSchema,
  type AgentLifecycleEventPayload,
  type LifecycleSubjectKind,
  type TaskLifecycleEventPayload,
} from "@/lib/lifecycle-events";
import type {
  AssessMode,
  PlanGate,
  TaskClosureCause,
  TaskOutcome,
  TaskPhase,
} from "@/lib/task-state/axes";
import type { AgentState, EventSource } from "@/server/db/schema";
import type { EventPayloadJson } from "@/server/db/json-types";

export interface LifecycleEventRecord {
  id: string;
  taskId: string;
  agentId: number | null;
  eventType: string;
  source: EventSource;
  payload: EventPayloadJson;
  lifecycleSubjectKind: LifecycleSubjectKind | null;
  lifecycleTaskId: string | null;
  lifecycleAgentId: number | null;
  previousLifecycleEventId: string | null;
  createdAt: Date;
}

export interface TaskLifecycleProjection {
  cycle: number;
  phase: TaskPhase;
  outcome: TaskOutcome | null;
  closureCause: TaskClosureCause | null;
  planGate: PlanGate;
  assessMode: AssessMode;
  phaseChangedAt: Date;
  finishedAt: Date | null;
  pausedAt: Date | null;
  pausedBy: string | null;
}

export interface TaskLifecycleReducerState extends TaskLifecycleProjection {
  /** Applied successful reopen of this cycle; replay never infers it from cycle alone. */
  followupReopenedEventId?: string | null;
  currentPlanId: string | null;
  activePlanValidationRoundId: string | null;
  currentResultId: string | null;
  currentResultAttemptId: string | null;
  activeResultValidationRoundId: string | null;
  currentRepositoryHead: string | null;
  dormantEpisode: {
    eventId: string;
    phase: "execute" | "assess";
  } | null;
  /** Ordering clock for the applied terminal owner. Not a TaskViews projection column. */
  terminalAuthorityAt: Date | null;
  /** Exact applied terminal fact. Reopen admission never derives authority from the row shape. */
  terminalOwner: {
    eventId: string | null;
    type: "TaskCompleted" | "TaskCancelled" | "TaskFailed";
    codeTargetRecoveryReopen?: true;
    fromPhase: Exclude<TaskPhase, "closed">;
  } | null;
}

export interface TaskLifecycleReductionContext {
  source: EventSource;
  eventId?: string;
  /** Live append owns an exact relational owner snapshot; replay derives repository-head owners. */
  ownerSnapshotAuthoritative?: boolean;
}

export interface AgentLifecycleReductionContext {
  preclassifiedObsoleteReason?: string;
}

export interface AgentLifecycleProjection {
  state: AgentState;
  runtimeId: string | null;
  executionGeneration: number;
  pid: number | null;
  processUnconfirmedAt: Date | null;
  processUnconfirmedIncarnationId: string | null;
  turnIncarnationId: string | null;
  turnEpoch: number;
  runtimeObservedState: AgentState | null;
  runtimeObservedAt: Date | null;
  runtimeIdleSince: Date | null;
  runtimeObservedSpawnIncarnationId: string | null;
  runtimeObservedTurnEpoch: number | null;
  stoppedAt: Date | null;
  lastSpawnAt: Date | null;
  runningMs: number;
  runningSince: Date | null;
}

export type LifecycleReduction<T> =
  | { applied: true; state: T }
  | { applied: false; state: T; reason: string };

export interface LifecycleReplay<T> {
  state: T;
  head: LifecycleEventRecord;
  orderedEvents: readonly LifecycleEventRecord[];
  appliedEventIds: ReadonlySet<string>;
}

export class LifecycleCorruptionError extends Error {
  constructor(
    readonly subject: string,
    message: string,
  ) {
    super(`Lifecycle chain ${subject}: ${message}`);
    this.name = "LifecycleCorruptionError";
  }
}

function obsolete<T>(state: T, reason: string): LifecycleReduction<T> {
  return { applied: false, state, reason };
}

function taskProjectionChanged(
  current: TaskLifecycleProjection,
  next: TaskLifecycleProjection,
): boolean {
  return (
    current.cycle !== next.cycle ||
    current.phase !== next.phase ||
    current.outcome !== next.outcome ||
    current.closureCause !== next.closureCause ||
    current.planGate !== next.planGate ||
    current.assessMode !== next.assessMode ||
    current.pausedAt?.getTime() !== next.pausedAt?.getTime() ||
    current.pausedBy !== next.pausedBy ||
    current.phaseChangedAt.getTime() !== next.phaseChangedAt.getTime() ||
    current.finishedAt?.getTime() !== next.finishedAt?.getTime()
  );
}

export function taskLifecycleProjectionOf(
  state: TaskLifecycleReducerState,
): TaskLifecycleProjection {
  return {
    cycle: state.cycle,
    phase: state.phase,
    outcome: state.outcome,
    closureCause: state.closureCause,
    planGate: state.planGate,
    assessMode: state.assessMode,
    phaseChangedAt: state.phaseChangedAt,
    finishedAt: state.finishedAt,
    pausedAt: state.pausedAt,
    pausedBy: state.pausedBy,
  };
}

export function taskLifecycleBaselineState(
  payload: TaskLifecycleEventPayload,
  at: Date,
): TaskLifecycleReducerState | null {
  if (payload.type !== "TaskCreated") return null;
  return {
    cycle: payload.cycle,
    phase: "setup",
    outcome: null,
    closureCause: null,
    planGate: "none",
    assessMode: "none",
    phaseChangedAt: at,
    finishedAt: null,
    pausedAt: null,
    pausedBy: null,
    currentPlanId: null,
    activePlanValidationRoundId: null,
    currentResultId: null,
    currentResultAttemptId: null,
    activeResultValidationRoundId: null,
    currentRepositoryHead: null,
    dormantEpisode: null,
    terminalAuthorityAt: null,
    terminalOwner: null,
  };
}

export function agentLifecycleBaselineState(
  payload: AgentLifecycleEventPayload,
  at: Date,
): AgentLifecycleProjection | null {
  if (payload.type !== "AgentLifecycleCreated") return null;
  return {
    state: "unknown",
    runtimeId: null,
    executionGeneration: payload.executionGeneration,
    pid: null,
    processUnconfirmedAt: null,
    processUnconfirmedIncarnationId: null,
    turnIncarnationId: null,
    turnEpoch: 0,
    runtimeObservedState: null,
    runtimeObservedAt: null,
    runtimeIdleSince: null,
    runtimeObservedSpawnIncarnationId: null,
    runtimeObservedTurnEpoch: null,
    stoppedAt: at,
    lastSpawnAt: null,
    runningMs: 0,
    runningSince: null,
  };
}

function taskPhase(
  state: TaskLifecycleReducerState,
  phase: Exclude<TaskPhase, "closed">,
  at: Date,
  extras: Partial<TaskLifecycleReducerState> = {},
): TaskLifecycleReducerState {
  return {
    ...state,
    phase,
    outcome: null,
    closureCause: null,
    planGate: phase === "plan" ? "authoring" : "none",
    assessMode: phase === "assess" ? "deliverable" : "none",
    phaseChangedAt: state.phase === phase ? state.phaseChangedAt : at,
    finishedAt: null,
    dormantEpisode: null,
    terminalAuthorityAt: null,
    terminalOwner: null,
    ...extras,
  };
}

function exactResultOwner(
  state: TaskLifecycleReducerState,
  payload: { resultId: string; attemptId: string },
): boolean {
  return (
    state.currentResultId === payload.resultId && state.currentResultAttemptId === payload.attemptId
  );
}

/** A user replans from the browser; a parent coordinator replans its direct child through `ask_child`. */
function replanningRequestSource(
  payload: Extract<
    TaskLifecycleEventPayload,
    { type: "TaskReplanningRequested" | "TaskFollowupPlanningRequested" }
  >,
): EventSource {
  return payload.parentRequest === undefined ? "user" : "agent";
}

type ResultValidationOwner = Extract<
  TaskLifecycleEventPayload,
  { type: "ResultValidationStarted" }
>["owner"];

function resultValidationOwnerMatches(
  state: TaskLifecycleReducerState,
  owner: ResultValidationOwner,
): boolean {
  return owner.kind === "result"
    ? exactResultOwner(state, owner)
    : state.phase === "execute" && state.currentRepositoryHead === owner.headSha;
}

export function reduceTaskLifecycleEvent(
  state: TaskLifecycleReducerState,
  payload: TaskLifecycleEventPayload,
  at: Date,
  context: TaskLifecycleReductionContext = { source: "system" },
): LifecycleReduction<TaskLifecycleReducerState> {
  if (payload.type === "TaskReopened") {
    if (
      state.phase !== "closed" ||
      state.cycle !== payload.previousCycle ||
      payload.cycle !== state.cycle + 1
    ) {
      return obsolete(state, "reopen does not match the current closed cycle");
    }
    const terminalOwner = state.terminalOwner;
    if (!terminalOwner?.eventId) {
      return obsolete(state, "reopen has no exact applied terminal owner");
    }
    const phase =
      terminalOwner.type === "TaskCompleted" ||
      (terminalOwner.type === "TaskCancelled" &&
        terminalOwner.codeTargetRecoveryReopen === true &&
        context.source === "user" &&
        payload.codeTargetRecoveryClosedEventId === terminalOwner.eventId)
        ? "execute"
        : terminalOwner.type === "TaskFailed" &&
            (terminalOwner.fromPhase === "setup" || terminalOwner.fromPhase === "plan")
          ? terminalOwner.fromPhase
          : terminalOwner.type === "TaskFailed" &&
              (terminalOwner.fromPhase === "execute" || terminalOwner.fromPhase === "assess")
            ? "execute"
            : null;
    if (phase === null) {
      return obsolete(state, "terminal owner does not authorize a reopen");
    }
    return {
      applied: true,
      state: taskPhase(
        {
          ...state,
          cycle: payload.cycle,
          pausedAt: null,
          pausedBy: null,
          followupReopenedEventId:
            terminalOwner.type === "TaskCompleted" ? (context.eventId ?? null) : null,
          currentPlanId: null,
          activePlanValidationRoundId: null,
          currentResultId: null,
          currentResultAttemptId: null,
          activeResultValidationRoundId: null,
          terminalAuthorityAt: null,
          terminalOwner: null,
        },
        phase,
        at,
      ),
    };
  }

  if (payload.cycle !== state.cycle) {
    return obsolete(
      state,
      `fact cycle ${String(payload.cycle)} is not current cycle ${String(state.cycle)}`,
    );
  }

  switch (payload.type) {
    case "TaskCreated":
      return obsolete(state, "creation is valid only as the baseline");
    case "TaskExecutionPaused":
      if (state.phase === "closed") return obsolete(state, "closed tasks cannot pause");
      if (state.pausedAt !== null) return obsolete(state, "task is already paused");
      return { applied: true, state: { ...state, pausedAt: at, pausedBy: payload.userId } };
    case "TaskExecutionResumed":
      if (state.phase === "closed" || state.pausedAt === null)
        return obsolete(state, "task has no open pause owner");
      return { applied: true, state: { ...state, pausedAt: null, pausedBy: null } };
    case "TaskPlanningStarted":
      if (state.phase !== "setup" && state.phase !== "plan") {
        return obsolete(state, `planning cannot replace phase ${state.phase}`);
      }
      if (state.phase === "plan" && state.currentPlanId !== null) {
        return obsolete(state, "planning start is older than the current Plan owner");
      }
      return { applied: true, state: taskPhase(state, "plan", at) };
    case "TaskFollowupPlanningRequested":
      if (
        context.source !== replanningRequestSource(payload) ||
        (state.phase !== "execute" && state.phase !== "assess") ||
        state.currentPlanId !== null ||
        state.followupReopenedEventId !== payload.reopenedEventId
      )
        return obsolete(state, "follow-up planning requires the exact successful reopen owner");
      return {
        applied: true,
        state: taskPhase(state, "plan", at, {
          planGate: "authoring",
          activePlanValidationRoundId: null,
          activeResultValidationRoundId: null,
          currentResultId: null,
          currentResultAttemptId: null,
        }),
      };
    case "TaskReplanningRequested":
      if (
        context.source !== replanningRequestSource(payload) ||
        (state.phase !== "execute" && state.phase !== "assess") ||
        state.currentPlanId !== payload.planId
      ) {
        return obsolete(state, "replanning requires the executing current Plan");
      }
      return {
        applied: true,
        state: taskPhase(state, "plan", at, {
          planGate: "authoring",
          activePlanValidationRoundId: null,
          activeResultValidationRoundId: null,
          currentResultId: null,
          currentResultAttemptId: null,
        }),
      };
    case "TaskExecutionStarted":
      if (state.phase === "assess" || state.phase === "closed") {
        return obsolete(state, `execution start cannot replace phase ${state.phase}`);
      }
      if (payload.planId !== state.currentPlanId) {
        return obsolete(state, "execution start names a superseded plan");
      }
      return {
        applied: true,
        state: taskPhase(state, "execute", at, {
          currentPlanId: payload.planId,
          activePlanValidationRoundId: null,
        }),
      };
    case "TaskAssessmentStarted":
      if (state.phase !== "execute" && state.phase !== "assess") {
        return obsolete(state, `assessment cannot replace phase ${state.phase}`);
      }
      if (payload.resultId !== state.currentResultId) {
        return obsolete(state, "assessment start names a superseded Result");
      }
      if (state.phase === "assess" && state.assessMode === "dormant") {
        return obsolete(state, "assessment start is older than the dormant boundary");
      }
      return {
        applied: true,
        state: taskPhase(state, "assess", at, {
          currentResultId: payload.resultId,
        }),
      };
    case "TaskRepositoryMergeObserved":
      return state.phase === "execute" || state.phase === "assess"
        ? { applied: true, state }
        : obsolete(state, "repository merge observation requires an open execution");
    case "GoalChildCancellationRecorded":
      return state.phase === "execute"
        ? { applied: true, state }
        : obsolete(state, "goal child cancellation requires goal execution");
    case "TaskBecameDormant":
      if (state.phase !== payload.phase) {
        return obsolete(state, "dormancy does not own the current phase");
      }
      if (state.phase === "assess" && state.assessMode !== "deliverable") {
        return obsolete(state, "assessment dormancy requires deliverable assessment");
      }
      if (!context.eventId) return obsolete(state, "dormancy requires its lifecycle event id");
      return {
        applied: true,
        state: taskPhase(state, "assess", at, {
          assessMode: "dormant",
          dormantEpisode: { eventId: context.eventId, phase: payload.phase },
        }),
      };
    case "TaskResumed":
      if (payload.dormantEventId === null) {
        if (state.phase !== "assess" || state.assessMode !== "deliverable") {
          return obsolete(state, "assessment resume requires deliverable review");
        }
        if (payload.phase !== "execute") {
          return obsolete(state, "deliverable assessment resumes execution");
        }
        return { applied: true, state: taskPhase(state, "execute", at) };
      }
      if (
        state.phase !== "assess" ||
        state.assessMode !== "dormant" ||
        state.dormantEpisode === null
      ) {
        return obsolete(state, "resume requires the current dormant assessment");
      }
      if (state.dormantEpisode.eventId !== payload.dormantEventId) {
        return obsolete(state, "resume names a stale dormant episode");
      }
      const resultReviewWake =
        state.dormantEpisode.phase === "execute" &&
        payload.phase === "assess" &&
        state.currentResultId !== null &&
        state.currentResultAttemptId !== null;
      if (state.dormantEpisode.phase !== payload.phase && !resultReviewWake) {
        return obsolete(state, "resume phase does not match the dormant episode");
      }
      return { applied: true, state: taskPhase(state, payload.phase, at) };
    case "TaskAssessmentWoken":
      return state.phase === "assess" && state.assessMode === "deliverable"
        ? { applied: true, state }
        : obsolete(state, "in-place assessment wake requires deliverable review");
    case "TaskCompleted":
    case "TaskCancelled":
    case "TaskFailed": {
      const providerAuthority =
        (payload.type === "TaskCompleted" && payload.cause === "pr_merged") ||
        (payload.type === "TaskCancelled" && payload.cause === "pr_closed");
      const terminalAuthorityAt =
        providerAuthority && payload.providerOccurredAt ? new Date(payload.providerOccurredAt) : at;
      if (
        providerAuthority &&
        state.phase === "closed" &&
        state.terminalAuthorityAt !== null &&
        terminalAuthorityAt <= state.terminalAuthorityAt
      ) {
        return obsolete(state, "provider terminal fact does not supersede the applied owner");
      }
      const arrivalOrderedAuthority = context.source === "user" || providerAuthority;
      if (state.phase === "closed" && !arrivalOrderedAuthority) {
        return obsolete(state, "closed state rejects an owner-scoped terminal fact");
      }
      const outcome =
        payload.type === "TaskCompleted"
          ? "success"
          : payload.type === "TaskCancelled"
            ? "abandoned"
            : "error";
      return {
        applied: true,
        state: {
          ...state,
          phase: "closed",
          outcome,
          closureCause: payload.cause,
          planGate: "none",
          assessMode: "none",
          activePlanValidationRoundId: null,
          activeResultValidationRoundId: null,
          dormantEpisode: null,
          terminalAuthorityAt,
          terminalOwner: {
            eventId: context.eventId ?? null,
            type: payload.type,
            ...(payload.type === "TaskCancelled" &&
            payload.cause === "user" &&
            context.source === "user" &&
            payload.codeTargetRecoveryReopen === true
              ? { codeTargetRecoveryReopen: true as const }
              : {}),
            fromPhase:
              state.phase === "closed"
                ? (state.terminalOwner?.fromPhase ?? "execute")
                : state.phase,
          },
          phaseChangedAt: at,
          finishedAt: at,
          pausedAt: null,
          pausedBy: null,
        },
      };
    }
    case "PlanSubmitted":
      if (state.phase !== "plan") return obsolete(state, "Plan submission requires plan phase");
      return {
        applied: true,
        state: {
          ...state,
          currentPlanId: payload.planId,
          activePlanValidationRoundId: null,
          planGate: "awaiting_user",
        },
      };
    case "PlanApproved":
      if (state.phase !== "plan" || state.currentPlanId !== payload.planId) {
        return obsolete(state, "Plan approval does not name the current Plan");
      }
      return {
        applied: true,
        state: {
          ...state,
          activePlanValidationRoundId: null,
          planGate: "approved_release_pending",
        },
      };
    case "PlanRejected":
      if (state.phase !== "plan" || state.currentPlanId !== payload.planId) {
        return obsolete(state, "Plan rejection does not name the current Plan");
      }
      return {
        applied: true,
        state: { ...state, activePlanValidationRoundId: null, planGate: "authoring" },
      };
    case "PlanValidationStarted":
      if (state.phase !== "plan" || state.currentPlanId !== payload.planId) {
        return obsolete(state, "Plan validation does not name the current Plan");
      }
      if (
        state.activePlanValidationRoundId !== null &&
        state.activePlanValidationRoundId !== payload.roundId
      ) {
        return obsolete(state, "another Plan validation is already active");
      }
      return {
        applied: true,
        state: { ...state, activePlanValidationRoundId: payload.roundId, planGate: "validating" },
      };
    case "PlanValidationCompleted":
      if (
        state.phase !== "plan" ||
        state.currentPlanId !== payload.planId ||
        state.activePlanValidationRoundId !== payload.roundId
      ) {
        return obsolete(state, "Plan validation completion does not name the active validation");
      }
      return { applied: true, state };
    case "PlanValidationErrored":
    case "PlanValidationCancelled":
      if (
        state.phase !== "plan" ||
        state.currentPlanId !== payload.planId ||
        state.activePlanValidationRoundId !== payload.roundId
      ) {
        return obsolete(state, "Plan validation fact does not name the active validation");
      }
      return { applied: true, state };
    case "ValidationUnavailable":
      if (payload.owner.kind === "plan") {
        if (state.phase !== "plan" || state.currentPlanId !== payload.owner.planId) {
          return obsolete(state, "unavailable validation does not name the current Plan");
        }
        if (payload.roundId !== state.activePlanValidationRoundId) {
          return obsolete(state, "unavailable validation does not name the active Plan request");
        }
        return {
          applied: true,
          state: { ...state, activePlanValidationRoundId: null, planGate: "awaiting_user" },
        };
      }
      if (payload.owner.kind === "result") {
        if (!exactResultOwner(state, payload.owner)) {
          return obsolete(state, "unavailable validation does not name the current Result attempt");
        }
        if (payload.roundId !== state.activeResultValidationRoundId) {
          return obsolete(state, "unavailable validation does not name the active Result request");
        }
        return { applied: true, state: { ...state, activeResultValidationRoundId: null } };
      }
      if (state.phase !== "execute" || state.currentRepositoryHead !== payload.owner.headSha) {
        return obsolete(state, "repository-head validation is not current in this phase");
      }
      if (payload.roundId !== state.activeResultValidationRoundId) {
        return obsolete(
          state,
          "unavailable validation does not name the active repository request",
        );
      }
      return { applied: true, state: { ...state, activeResultValidationRoundId: null } };
    case "ResultSubmitted":
      if (state.phase !== "execute" && state.phase !== "assess") {
        return obsolete(state, "Result submission requires execute or assess phase");
      }
      return {
        applied: true,
        state: {
          ...state,
          currentResultId: payload.resultId,
          currentResultAttemptId: payload.attemptId,
          activeResultValidationRoundId: null,
        },
      };
    case "ResultInvalidated":
    case "ResultChangesRequested":
    case "ResultRejected":
      if (!exactResultOwner(state, payload)) {
        return obsolete(state, "Result fact does not name the current attempt");
      }
      return {
        applied: true,
        state: taskPhase(state, "execute", at, {
          currentResultId: null,
          currentResultAttemptId: null,
          activeResultValidationRoundId: null,
        }),
      };
    case "ResultReadyForReview":
      if (!exactResultOwner(state, payload)) {
        return obsolete(state, "review-ready fact does not name the current Result attempt");
      }
      return { applied: true, state: taskPhase(state, "assess", at) };
    case "ResultAccepted":
      return exactResultOwner(state, payload)
        ? { applied: true, state }
        : obsolete(state, "acceptance does not name the current Result attempt");
    case "ResultValidationStarted":
      if (
        payload.owner.kind === "repository_head" &&
        !context.ownerSnapshotAuthoritative &&
        state.phase === "execute" &&
        state.activeResultValidationRoundId === null
      ) {
        return {
          applied: true,
          state: {
            ...state,
            currentRepositoryHead: payload.owner.headSha,
            activeResultValidationRoundId: payload.roundId,
          },
        };
      }
      if (!resultValidationOwnerMatches(state, payload.owner)) {
        return obsolete(state, "code validation does not name the current owner");
      }
      if (
        state.activeResultValidationRoundId !== null &&
        state.activeResultValidationRoundId !== payload.roundId
      ) {
        return obsolete(state, "another Result validation is already active");
      }
      return {
        applied: true,
        state: { ...state, activeResultValidationRoundId: payload.roundId },
      };
    case "ResultValidationCompleted":
    case "ResultValidationErrored":
    case "ResultValidationCancelled":
      if (
        !resultValidationOwnerMatches(state, payload.owner) ||
        state.activeResultValidationRoundId !== payload.roundId
      ) {
        return obsolete(state, "code validation fact does not name the active validation");
      }
      return payload.owner.kind === "repository_head"
        ? { applied: true, state: { ...state, activeResultValidationRoundId: null } }
        : { applied: true, state };
    case "RoundSettled": {
      if (payload.target.kind === "plan") {
        if (
          state.phase !== "plan" ||
          state.currentPlanId !== payload.target.planId ||
          state.activePlanValidationRoundId !== payload.roundId
        ) {
          return obsolete(state, "settled round does not name the active Plan round");
        }
        return {
          applied: true,
          state: {
            ...state,
            activePlanValidationRoundId: null,
            planGate:
              payload.planApprovalOwner === "goalie" || payload.planApprovalOwner === "parent"
                ? "awaiting_goalie"
                : payload.planApprovalOwner === "automatic"
                  ? "approved_release_pending"
                  : "awaiting_user",
          },
        };
      }
      if (
        !exactResultOwner(state, payload.target) ||
        state.activeResultValidationRoundId !== payload.roundId
      ) {
        return obsolete(state, "settled round does not name the active Result round");
      }
      return { applied: true, state: { ...state, activeResultValidationRoundId: null } };
    }
    case "ResultPublicationRequested":
    case "ResultPublished":
    case "ResultPublicationFailed":
      return exactResultOwner(state, payload)
        ? { applied: true, state }
        : obsolete(state, "publication fact does not name the current Result attempt");
  }
}

function agentProcessMatches(
  state: AgentLifecycleProjection,
  payload: {
    runtimeId: string | null;
    executionGeneration: number;
    spawnIncarnationId: string | null;
  },
): boolean {
  return (
    state.runtimeId === payload.runtimeId &&
    state.executionGeneration === payload.executionGeneration &&
    state.turnIncarnationId === payload.spawnIncarnationId
  );
}

function moveAgentState(
  state: AgentLifecycleProjection,
  nextState: AgentState,
  at: Date,
): AgentLifecycleProjection {
  let runningMs = state.runningMs;
  let runningSince = state.runningSince;
  if (state.state === "working" && nextState !== "working" && runningSince !== null) {
    runningMs += Math.max(0, at.getTime() - runningSince.getTime());
    runningSince = null;
  } else if (state.state !== "working" && nextState === "working") {
    runningSince = at;
  }
  return {
    ...state,
    state: nextState,
    runtimeIdleSince: nextState === "idle" ? state.runtimeIdleSince : null,
    runningMs,
    runningSince,
    stoppedAt: nextState === "unknown" || nextState === "errored" ? at : null,
  };
}

export function reduceAgentLifecycleEvent(
  state: AgentLifecycleProjection,
  payload: AgentLifecycleEventPayload,
  at: Date,
  context: AgentLifecycleReductionContext = {},
): LifecycleReduction<AgentLifecycleProjection> {
  const streamObsoleteReason =
    context.preclassifiedObsoleteReason ??
    ("streamObsoleteReason" in payload ? payload.streamObsoleteReason : undefined);
  const releasesUnconfirmedProcess =
    (payload.type === "AgentLifecycleExited" ||
      (payload.type === "AgentLifecycleSpawnFailed" &&
        !payload.error.includes("agent already exists")) ||
      (payload.type === "AgentLifecycleReconciled" && payload.processAbsent === true)) &&
    state.processUnconfirmedAt !== null &&
    state.runtimeId === payload.runtimeId &&
    (payload.type === "AgentLifecycleReconciled"
      ? payload.processAbsent === true &&
        !streamObsoleteReason &&
        agentProcessMatches(state, payload)
      : state.processUnconfirmedIncarnationId === payload.spawnIncarnationId);
  // A predecessor's death releases its slot without changing its replacement.
  if (
    releasesUnconfirmedProcess &&
    (streamObsoleteReason || !agentProcessMatches(state, payload))
  ) {
    return {
      applied: true,
      state: { ...state, processUnconfirmedAt: null, processUnconfirmedIncarnationId: null },
    };
  }
  if (streamObsoleteReason) {
    return obsolete(state, streamObsoleteReason);
  }
  if (payload.type === "AgentLifecycleCreated") {
    return obsolete(state, "creation is valid only as the baseline");
  }
  if (payload.type === "AgentLifecycleUserReset") {
    if (
      payload.executionGeneration !== state.executionGeneration ||
      payload.runtimeId !== state.runtimeId ||
      payload.spawnIncarnationId !== state.turnIncarnationId
    ) {
      return obsolete(state, "user reset does not match the current process identity");
    }
    return {
      applied: true,
      state: {
        ...moveAgentState(state, "unknown", at),
        pid: null,
      },
    };
  }
  if (payload.agentId <= 0) return obsolete(state, "agent identity is invalid");
  if (payload.type === "AgentLifecycleSpawnRequested") {
    if (
      payload.replacesStoppedIncarnationId !== undefined &&
      (payload.replacesStoppedIncarnationId !== state.turnIncarnationId ||
        payload.runtimeId !== state.runtimeId ||
        payload.executionGeneration !== state.executionGeneration)
    ) {
      return obsolete(state, "replacement stop proof belongs to another process incarnation");
    }
    if (payload.executionGeneration < state.executionGeneration) {
      return obsolete(state, "spawn request belongs to an older execution generation");
    }
    if (
      payload.executionGeneration === state.executionGeneration &&
      state.turnIncarnationId === payload.spawnIncarnationId
    ) {
      return obsolete(state, "spawn request already names the current process incarnation");
    }
    if (
      payload.executionGeneration === state.executionGeneration &&
      state.turnIncarnationId !== null &&
      state.turnIncarnationId !== payload.spawnIncarnationId &&
      state.state !== "unknown" &&
      state.state !== "errored" &&
      payload.replacesStoppedIncarnationId !== state.turnIncarnationId
    ) {
      return obsolete(state, "spawn request cannot replace a live process incarnation");
    }
    return {
      applied: true,
      state: moveAgentState(
        {
          ...state,
          runtimeId: payload.runtimeId,
          executionGeneration: payload.executionGeneration,
          pid: null,
          turnIncarnationId: payload.spawnIncarnationId,
          turnEpoch: 0,
          runtimeObservedState: null,
          runtimeObservedAt: null,
          runtimeIdleSince: null,
          runtimeObservedSpawnIncarnationId: null,
          runtimeObservedTurnEpoch: null,
        },
        "unknown",
        at,
      ),
    };
  }
  if (payload.type === "AgentLifecycleWakeRequested") {
    return agentProcessMatches(state, payload)
      ? { applied: true, state: moveAgentState(state, "working", at) }
      : obsolete(state, "wake request does not match the current runtime process identity");
  }
  if (payload.type === "AgentLifecycleStopRequested") {
    return agentProcessMatches(state, payload)
      ? {
          applied: true,
          state:
            payload.state === "unknown"
              ? { ...moveAgentState(state, "unknown", at), pid: null }
              : state,
        }
      : obsolete(state, "stop request does not match the current runtime process identity");
  }
  const legacyGenerationZeroMatch =
    payload.executionGeneration === 0 &&
    payload.spawnIncarnationId === null &&
    state.executionGeneration === 0 &&
    state.turnIncarnationId === null &&
    (state.runtimeId === null || state.runtimeId === payload.runtimeId);
  if (!agentProcessMatches(state, payload) && !legacyGenerationZeroMatch) {
    return obsolete(state, "fact does not match the current runtime process identity");
  }
  const processState =
    legacyGenerationZeroMatch && state.runtimeId === null
      ? { ...state, runtimeId: payload.runtimeId }
      : state;
  switch (payload.type) {
    case "AgentLifecycleSpawned":
      return {
        applied: true,
        state: {
          ...(processState.runtimeObservedAt === null
            ? moveAgentState(processState, "working", at)
            : processState),
          runtimeIdleSince:
            payload.turnEpoch === processState.turnEpoch ? processState.runtimeIdleSince : null,
          pid: payload.pid,
          processUnconfirmedAt: null,
          processUnconfirmedIncarnationId: null,
          turnEpoch: payload.turnEpoch,
          lastSpawnAt: at,
        },
      };
    case "AgentLifecycleStateChanged":
      if (payload.turnEpoch < processState.turnEpoch) {
        return obsolete(processState, "state fact belongs to an older turn epoch");
      }
      if (payload.stateSource === "control_plane") {
        return { applied: true, state: moveAgentState(processState, payload.state, at) };
      }
      return {
        applied: true,
        state: {
          ...moveAgentState(
            processState,
            payload.state,
            payload.runtimeObservedAt ? new Date(payload.runtimeObservedAt) : at,
          ),
          runtimeIdleSince:
            payload.state === "idle"
              ? processState.runtimeObservedState === "idle" &&
                processState.turnEpoch === payload.turnEpoch &&
                (processState.runtimeObservedTurnEpoch === null ||
                  processState.runtimeObservedTurnEpoch === payload.turnEpoch)
                ? (processState.runtimeIdleSince ??
                  (payload.runtimeObservedAt ? new Date(payload.runtimeObservedAt) : at))
                : payload.runtimeObservedAt
                  ? new Date(payload.runtimeObservedAt)
                  : at
              : null,
          turnEpoch: payload.turnEpoch,
          runtimeObservedState: payload.state,
          runtimeObservedAt: payload.runtimeObservedAt ? new Date(payload.runtimeObservedAt) : at,
          runtimeObservedSpawnIncarnationId: payload.spawnIncarnationId,
          runtimeObservedTurnEpoch: payload.turnEpoch,
        },
      };
    case "AgentLifecycleReconciled":
      return {
        applied: true,
        state: {
          ...moveAgentState(processState, payload.state, new Date(payload.runtimeObservedAt)),
          runtimeIdleSince:
            payload.runtimeObservedState === "idle" && payload.state === "idle"
              ? new Date(payload.runtimeObservedAt)
              : null,
          pid: payload.pid,
          ...(payload.pid !== null || releasesUnconfirmedProcess
            ? { processUnconfirmedAt: null, processUnconfirmedIncarnationId: null }
            : {}),
          turnEpoch: payload.turnEpoch ?? processState.turnEpoch,
          runtimeObservedState: payload.runtimeObservedState,
          runtimeObservedAt: new Date(payload.runtimeObservedAt),
          runtimeObservedSpawnIncarnationId: payload.spawnIncarnationId,
          runtimeObservedTurnEpoch: payload.runtimeObservedTurnEpoch,
        },
      };
    case "WorktreeChanged":
    case "CommitDetected":
      return { applied: true, state: processState };
    case "AgentLifecycleExited":
    case "AgentLifecycleDisconnected":
      return {
        applied: true,
        state: {
          ...moveAgentState(
            processState,
            payload.state ?? "unknown",
            payload.runtimeObservedAt ? new Date(payload.runtimeObservedAt) : at,
          ),
          pid: null,
          ...(payload.type === "AgentLifecycleDisconnected"
            ? {
                processUnconfirmedAt: processState.processUnconfirmedAt ?? at,
                processUnconfirmedIncarnationId:
                  processState.processUnconfirmedAt !== null
                    ? processState.processUnconfirmedIncarnationId
                    : payload.spawnIncarnationId,
              }
            : releasesUnconfirmedProcess
              ? { processUnconfirmedAt: null, processUnconfirmedIncarnationId: null }
              : {}),
          runtimeObservedState: "unknown",
          runtimeObservedAt: payload.runtimeObservedAt ? new Date(payload.runtimeObservedAt) : at,
          runtimeObservedSpawnIncarnationId: payload.spawnIncarnationId,
          runtimeObservedTurnEpoch: null,
        },
      };
    case "AgentLifecycleHeartbeatTimedOut":
    case "AgentLifecycleInactivityObserved":
      return { applied: true, state: processState };
    case "AgentLifecycleSpawnFailed":
      return {
        applied: true,
        state: {
          ...moveAgentState(processState, "errored", at),
          pid: null,
          ...(releasesUnconfirmedProcess
            ? { processUnconfirmedAt: null, processUnconfirmedIncarnationId: null }
            : {}),
        },
      };
  }
}

function orderedChain(
  rows: readonly LifecycleEventRecord[],
  subject: { kind: "task"; taskId: string } | { kind: "agent"; taskId: string; agentId: number },
  headId?: string,
): LifecycleEventRecord[] {
  const label =
    subject.kind === "task"
      ? `task ${subject.taskId}`
      : `agent ${String(subject.agentId)} in task ${subject.taskId}`;
  if (rows.length === 0) throw new LifecycleCorruptionError(label, "missing baseline");
  const byId = new Map<string, LifecycleEventRecord>();
  const children = new Map<string, LifecycleEventRecord[]>();
  const baselines: LifecycleEventRecord[] = [];
  for (const row of rows) {
    if (byId.has(row.id)) throw new LifecycleCorruptionError(label, `duplicate event id ${row.id}`);
    if (
      row.lifecycleSubjectKind !== subject.kind ||
      row.taskId !== subject.taskId ||
      row.lifecycleTaskId !== subject.taskId ||
      (subject.kind === "task"
        ? row.agentId !== null || row.lifecycleAgentId !== null
        : row.agentId !== subject.agentId || row.lifecycleAgentId !== subject.agentId)
    ) {
      throw new LifecycleCorruptionError(label, `event ${row.id} has cross-subject ownership`);
    }
    byId.set(row.id, row);
    if (row.previousLifecycleEventId === null) baselines.push(row);
    else {
      const current = children.get(row.previousLifecycleEventId) ?? [];
      current.push(row);
      children.set(row.previousLifecycleEventId, current);
    }
  }
  if (baselines.length !== 1) {
    throw new LifecycleCorruptionError(
      label,
      `expected one baseline, found ${String(baselines.length)}`,
    );
  }
  for (const [previous, successors] of children) {
    if (!byId.has(previous)) {
      throw new LifecycleCorruptionError(
        label,
        `event ${successors[0]?.id ?? "unknown"} has missing predecessor ${previous}`,
      );
    }
    if (successors.length !== 1) {
      throw new LifecycleCorruptionError(
        label,
        `predecessor ${previous} has ${String(successors.length)} successors`,
      );
    }
  }
  const ordered: LifecycleEventRecord[] = [];
  const visited = new Set<string>();
  let current: LifecycleEventRecord | undefined = baselines[0];
  while (current) {
    if (visited.has(current.id)) {
      throw new LifecycleCorruptionError(label, `cycle reaches event ${current.id}`);
    }
    ordered.push(current);
    visited.add(current.id);
    current = children.get(current.id)?.[0];
  }
  if (visited.size !== rows.length) {
    const unreachable = rows.find((row) => !visited.has(row.id));
    throw new LifecycleCorruptionError(
      label,
      `event ${unreachable?.id ?? "unknown"} is unreachable from the baseline`,
    );
  }
  const actualHead = ordered.at(-1);
  if (!actualHead) throw new LifecycleCorruptionError(label, "missing head");
  if (headId !== undefined && actualHead.id !== headId) {
    if (!byId.has(headId)) {
      throw new LifecycleCorruptionError(label, `cursor ${headId} does not name this subject`);
    }
    throw new LifecycleCorruptionError(
      label,
      `cursor ${headId} is not the chain head ${actualHead.id}`,
    );
  }
  return ordered;
}

export function replayTaskLifecycleChain(
  rows: readonly LifecycleEventRecord[],
  taskId: string,
  headId?: string,
): LifecycleReplay<TaskLifecycleReducerState> {
  const ordered = orderedChain(rows, { kind: "task", taskId }, headId);
  const baseline = ordered[0];
  if (!baseline) throw new LifecycleCorruptionError(`task ${taskId}`, "missing baseline");
  const parsedBaseline = taskLifecycleEventPayloadSchema.safeParse(baseline.payload);
  if (!parsedBaseline.success || parsedBaseline.data.type !== "TaskCreated") {
    throw new LifecycleCorruptionError(
      `task ${taskId}`,
      `baseline ${baseline.id} is not TaskCreated`,
    );
  }
  if (baseline.eventType !== parsedBaseline.data.type) {
    throw new LifecycleCorruptionError(
      `task ${taskId}`,
      `event ${baseline.id} type does not match payload`,
    );
  }
  const applied = new Set<string>([baseline.id]);
  const baselineState = taskLifecycleBaselineState(parsedBaseline.data, baseline.createdAt);
  if (!baselineState) throw new LifecycleCorruptionError(`task ${taskId}`, "missing baseline");
  let state = baselineState;
  for (const row of ordered.slice(1)) {
    const parsed = taskLifecycleEventPayloadSchema.safeParse(row.payload);
    if (!parsed.success) {
      throw new LifecycleCorruptionError(
        `task ${taskId}`,
        `event ${row.id} has an invalid task payload`,
      );
    }
    if (row.eventType !== parsed.data.type) {
      throw new LifecycleCorruptionError(
        `task ${taskId}`,
        `event ${row.id} type does not match payload`,
      );
    }
    const reduced = reduceTaskLifecycleEvent(state, parsed.data, row.createdAt, {
      source: row.source,
      eventId: row.id,
    });
    state = reduced.state;
    if (reduced.applied) applied.add(row.id);
  }
  const head = ordered.at(-1);
  if (!head) throw new LifecycleCorruptionError(`task ${taskId}`, "missing head");
  return { state, head, orderedEvents: ordered, appliedEventIds: applied };
}

export function replayAgentLifecycleChain(
  rows: readonly LifecycleEventRecord[],
  taskId: string,
  agentId: number,
  headId?: string,
): LifecycleReplay<AgentLifecycleProjection> {
  const label = `agent ${String(agentId)} in task ${taskId}`;
  const ordered = orderedChain(rows, { kind: "agent", taskId, agentId }, headId);
  const baseline = ordered[0];
  if (!baseline) throw new LifecycleCorruptionError(label, "missing baseline");
  const parsedBaseline = agentLifecycleEventPayloadSchema.safeParse(baseline.payload);
  if (
    !parsedBaseline.success ||
    parsedBaseline.data.type !== "AgentLifecycleCreated" ||
    parsedBaseline.data.agentId !== agentId
  ) {
    throw new LifecycleCorruptionError(
      label,
      `baseline ${baseline.id} is not AgentLifecycleCreated`,
    );
  }
  if (baseline.eventType !== parsedBaseline.data.type) {
    throw new LifecycleCorruptionError(label, `event ${baseline.id} type does not match payload`);
  }
  const applied = new Set<string>([baseline.id]);
  const baselineState = agentLifecycleBaselineState(parsedBaseline.data, baseline.createdAt);
  if (!baselineState) throw new LifecycleCorruptionError(label, "missing baseline");
  let state = baselineState;
  for (const row of ordered.slice(1)) {
    const parsed = agentLifecycleEventPayloadSchema.safeParse(row.payload);
    if (!parsed.success || parsed.data.agentId !== agentId) {
      throw new LifecycleCorruptionError(label, `event ${row.id} has an invalid agent payload`);
    }
    if (row.eventType !== parsed.data.type) {
      throw new LifecycleCorruptionError(label, `event ${row.id} type does not match payload`);
    }
    const reduced = reduceAgentLifecycleEvent(state, parsed.data, row.createdAt);
    state = reduced.state;
    if (reduced.applied) applied.add(row.id);
  }
  const head = ordered.at(-1);
  if (!head) throw new LifecycleCorruptionError(label, "missing head");
  return { state, head, orderedEvents: ordered, appliedEventIds: applied };
}

export function taskLifecycleProjectionsEqual(
  left: TaskLifecycleProjection,
  right: TaskLifecycleProjection,
): boolean {
  return !taskProjectionChanged(left, right);
}

export type AgentLifecycleProjectionField = keyof AgentLifecycleProjection;

/** Every projection field, with how to compare it. Dates compare by instant. */
const AGENT_PROJECTION_FIELD_COMPARATORS = {
  state: (a, b) => a.state === b.state,
  runtimeId: (a, b) => a.runtimeId === b.runtimeId,
  executionGeneration: (a, b) => a.executionGeneration === b.executionGeneration,
  pid: (a, b) => a.pid === b.pid,
  processUnconfirmedAt: (a, b) =>
    a.processUnconfirmedAt?.getTime() === b.processUnconfirmedAt?.getTime(),
  processUnconfirmedIncarnationId: (a, b) =>
    a.processUnconfirmedIncarnationId === b.processUnconfirmedIncarnationId,
  turnIncarnationId: (a, b) => a.turnIncarnationId === b.turnIncarnationId,
  turnEpoch: (a, b) => a.turnEpoch === b.turnEpoch,
  runtimeObservedState: (a, b) => a.runtimeObservedState === b.runtimeObservedState,
  runtimeIdleSince: (a, b) => a.runtimeIdleSince?.getTime() === b.runtimeIdleSince?.getTime(),
  runtimeObservedAt: (a, b) => a.runtimeObservedAt?.getTime() === b.runtimeObservedAt?.getTime(),
  runtimeObservedSpawnIncarnationId: (a, b) =>
    a.runtimeObservedSpawnIncarnationId === b.runtimeObservedSpawnIncarnationId,
  runtimeObservedTurnEpoch: (a, b) => a.runtimeObservedTurnEpoch === b.runtimeObservedTurnEpoch,
  stoppedAt: (a, b) => a.stoppedAt?.getTime() === b.stoppedAt?.getTime(),
  lastSpawnAt: (a, b) => a.lastSpawnAt?.getTime() === b.lastSpawnAt?.getTime(),
  runningMs: (a, b) => a.runningMs === b.runningMs,
  runningSince: (a, b) => a.runningSince?.getTime() === b.runningSince?.getTime(),
} as const satisfies Record<
  AgentLifecycleProjectionField,
  (left: AgentLifecycleProjection, right: AgentLifecycleProjection) => boolean
>;

const AGENT_PROJECTION_FIELDS = Object.keys(
  AGENT_PROJECTION_FIELD_COMPARATORS,
) as AgentLifecycleProjectionField[];

/**
 * Which projection fields differ. `agentLifecycleProjectionsEqual` is defined in
 * terms of this so the "did anything move" answer and the "what moved" answer
 * cannot drift apart: the publication decision reads the field list, the row
 * write and `verifyAgentLifecycleProjection` read the boolean.
 */
export function changedAgentProjectionFields(
  left: AgentLifecycleProjection,
  right: AgentLifecycleProjection,
): AgentLifecycleProjectionField[] {
  return AGENT_PROJECTION_FIELDS.filter(
    (field) => !AGENT_PROJECTION_FIELD_COMPARATORS[field](left, right),
  );
}

export function agentLifecycleProjectionsEqual(
  left: AgentLifecycleProjection,
  right: AgentLifecycleProjection,
): boolean {
  return AGENT_PROJECTION_FIELDS.every((field) =>
    AGENT_PROJECTION_FIELD_COMPARATORS[field](left, right),
  );
}
