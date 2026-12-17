import {
  readActionableRoundReminder,
  readCyclePlanOwnerId,
  readReviewReminderOwner,
} from "./review-reminder-owners";
import {
  assessModeAdmitsResultDecision,
  readCurrentPlanOwnerId,
  readDeliverableReviewOwnerId,
} from "./task-owner-state";
import { loadChildRouting } from "@/server/engine/child-routing";
import { readTaskExecutionPaused } from "@/server/task-state/pause-policy";
import type { PendingInputReservation } from "@/server/engine/pending-input-drain-lanes";
import type { QuiescenceOptions } from "./review";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { isReversibleIdleRest, publicAgentState } from "./idle-agent-rest";
import { planningNudgeDispatchFence } from "@/server/engine/planning-nudges";
import { and, desc, eq, exists, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { ulid } from "ulid";
import { taskEventIdSql } from "@/server/engine/event-id";
import { insertPendingAgentInput } from "@/server/engine/pending-input-insert";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  events,
  findingDecisions,
  ownerNotificationIntents,
  pendingAgentInputs,
  projects,
  plans,
  taskResults,
  taskFollowupCycleOwners,
  taskStates,
  tasks,
  validationFindings,
  type ReviewReminderOwner,
  validationRounds,
  validations,
} from "@/server/db/schema";
import {
  insertTaskEventRow,
  insertTaskEventRowIfAbsent,
  publishInsertedTaskEvent,
} from "@/server/engine/events";
import { publishUiTaskEvent } from "@/server/ui/hub";
import { publishCommittedTaskMutationWithoutPreImage } from "@/server/engine/user-signals";
import { isRuntimeConnectedDb } from "@/server/runtime/presence";
import {
  formatWorkerWorkUnintegratedNudge,
  formatWorkersIdleUnstoppedNudge,
  formatRunDevServerNudge,
  formatGoalIdleNudge,
  formatGoalPendingDecisionNudge,
  formatOpenValidationFindingsNudge,
} from "@/server/engine/messages";
import type { GoalPendingDecisionNudgeItem } from "@/server/engine/messages";
import { GOAL_NUDGE_THROTTLE_MS } from "@/lib/nudge-timings";
import { formatTaskRef } from "@/lib/unc-ref";
import { agentIsAwaitingResponse } from "@/server/engine/awaiting-response";
import { readTaskLifecycleState } from "@/server/engine/task-lifecycle-state";
import { runningResultValidationRoundId } from "@/server/engine/result-validation-running";
import { collabReviewRemindersApply, hasConversationRetention } from "@/lib/task-policy";
import { devServerNudgeTaskAllows } from "@/server/engine/review-readiness";
import { loadWorkerIntegrationGap } from "@/server/engine/results/assessment-safety";
import {
  findingsAwaitingCoordinatorDecision,
  owedOrdinaryFindings,
  partitionFindingsByOwnerWait,
} from "@/server/engine/findings";
import {
  coordinatorHasOpenAssignmentSince,
  listIdleTaskWorkers,
  taskWorkersEngaged,
} from "@/server/engine/delegated-work";
import { taskLifecycleEventPayloadSchema } from "@/lib/lifecycle-events";
import { deliverOrQueueToAgent } from "@/server/engine/delivery";
import { lockTaskCardRow, recordTaskCardUpsert } from "@/server/task-state/card-publication";
import { resultAcceptOutcomeInFlight } from "./result-accept-outcome-notice";
import { childClosedNoticeInFlight } from "@/server/engine/child-status-notice";
import { formatValidationFindingIds } from "@/server/engine/validation-artifacts";
import { getLatestPlan } from "@/server/engine/plan";
import { loadGoalCompletionBlockers } from "@/server/engine/goal-blockers";
type NudgeTx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];

interface ReviewEpisodeAnchor {
  id: string;
  resultId: string | null;
  attemptId: string;
  assessMode: "deliverable" | "dormant";
  resultValidationRunning: boolean;
}

/**
 * The canonical execute→assess transition starts a review episode. Its attempt
 * is the open Result's current attempt, which stays the same from submission
 * through validation settlement, so a nudge keyed on it fires once per attempt.
 */
async function canonicalReviewEpisodeAnchor(
  tx: NudgeTx,
  taskId: string,
): Promise<ReviewEpisodeAnchor | null> {
  const [state] = await tx
    .select({
      phase: taskStates.phase,
      assessMode: taskStates.assessMode,
      cycle: taskStates.cycle,
      eventId: taskStates.lastLifecycleEventId,
    })
    .from(taskStates)
    .where(eq(taskStates.taskId, taskId))
    .for("update")
    .limit(1);
  if (await readTaskExecutionPaused(tx, { taskId })) return null;
  if (
    state?.phase !== "assess" ||
    (state.assessMode !== "deliverable" && state.assessMode !== "dormant")
  )
    return null;
  const [openResult] = await tx
    .select({ id: taskResults.id, attemptId: taskResults.currentAttemptId })
    .from(taskResults)
    .where(and(eq(taskResults.taskId, taskId), eq(taskResults.state, "open")))
    .limit(1);
  let eventId = state.eventId;
  const visited = new Set<string>();
  while (eventId && !visited.has(eventId)) {
    visited.add(eventId);
    const [event] = await tx
      .select({
        id: events.id,
        payload: events.payload,
        previousLifecycleEventId: events.previousLifecycleEventId,
      })
      .from(events)
      .where(
        and(
          eq(events.id, eventId),
          eq(events.taskId, taskId),
          eq(events.lifecycleSubjectKind, "task"),
        ),
      )
      .limit(1);
    if (!event) return null;
    const parsed = taskLifecycleEventPayloadSchema.safeParse(event.payload);
    if (!parsed.success) return null;
    if (parsed.data.type === "TaskAssessmentStarted" && parsed.data.cycle === state.cycle) {
      if (
        openResult !== undefined &&
        parsed.data.resultId !== null &&
        parsed.data.resultId !== openResult.id
      ) {
        return null;
      }
      return {
        id: event.id,
        resultId: openResult?.id ?? parsed.data.resultId,
        attemptId: openResult?.attemptId ?? `assessment:${event.id}`,
        assessMode: state.assessMode,
        resultValidationRunning: (await runningResultValidationRoundId(tx, taskId)) !== null,
      };
    }
    if (event.previousLifecycleEventId === null) return null;
    eventId = event.previousLifecycleEventId;
  }
  return null;
}

async function lockCurrentReviewCoordinator(
  tx: NudgeTx,
  taskId: string,
  expected: typeof agents.$inferSelect,
): Promise<typeof agents.$inferSelect | null> {
  const [coordinator] = await tx
    .select()
    .from(agents)
    .where(and(eq(agents.id, expected.id), eq(agents.taskId, taskId)))
    .for("update")
    .limit(1);
  if (
    coordinator?.wireName !== "coordinator" ||
    coordinator.runtimeId !== expected.runtimeId ||
    coordinator.executionGeneration !== expected.executionGeneration ||
    coordinator.turnIncarnationId !== expected.turnIncarnationId
  ) {
    return null;
  }
  if (await readTaskExecutionPaused(tx, { taskId, agentId: coordinator.id })) return null;
  return coordinator;
}

/** Exact lifecycle owner for the current follow-up cycle. */
async function canonicalFollowupCycleAnchor(
  tx: NudgeTx,
  taskId: string,
  coordinatorId: number,
): Promise<string | null> {
  await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .for(TASK_ROW_LOCK)
    .limit(1);
  const [state] = await tx
    .select({ cycle: taskStates.cycle, phase: taskStates.phase })
    .from(taskStates)
    .where(eq(taskStates.taskId, taskId))
    .for("key share")
    .limit(1);
  if (!state || state.phase === "plan") return null;
  if (state.cycle === 1) return "initial-cycle:1";

  const [owner] = await tx
    .select({
      agentId: taskFollowupCycleOwners.agentId,
      closedEventId: taskFollowupCycleOwners.closedEventId,
      reopenedEventId: taskFollowupCycleOwners.reopenedEventId,
    })
    .from(taskFollowupCycleOwners)
    .where(
      and(
        eq(taskFollowupCycleOwners.taskId, taskId),
        eq(taskFollowupCycleOwners.cycle, state.cycle),
      ),
    )
    .limit(1);
  if (!owner || owner.agentId !== coordinatorId) {
    return null;
  }

  const [reopened] = await tx
    .select({ id: events.id, payload: events.payload })
    .from(events)
    .where(
      and(
        eq(events.id, owner.reopenedEventId),
        eq(events.lifecycleSubjectKind, "task"),
        eq(events.lifecycleTaskId, taskId),
        eq(events.eventType, "TaskReopened"),
      ),
    )
    .limit(1);
  const [closed] = await tx
    .select({ payload: events.payload })
    .from(events)
    .where(
      and(
        eq(events.id, owner.closedEventId),
        eq(events.lifecycleSubjectKind, "task"),
        eq(events.lifecycleTaskId, taskId),
      ),
    )
    .limit(1);
  if (!reopened || !closed) return null;

  const reopenPayload = taskLifecycleEventPayloadSchema.safeParse(reopened.payload);
  const closePayload = taskLifecycleEventPayloadSchema.safeParse(closed.payload);
  if (
    !reopenPayload.success ||
    reopenPayload.data.type !== "TaskReopened" ||
    reopenPayload.data.cycle !== state.cycle ||
    reopenPayload.data.previousCycle !== state.cycle - 1 ||
    !closePayload.success ||
    !["TaskCompleted", "TaskCancelled", "TaskFailed"].includes(closePayload.data.type) ||
    closePayload.data.cycle !== reopenPayload.data.previousCycle
  ) {
    return null;
  }
  return reopened.id;
}

function followupNudgeReceiptKey(anchor: string, coordinatorId: number): string {
  return `nudge:worker_work_unintegrated_nudge:agent:${String(coordinatorId)}:episode:${anchor}`;
}

/**
 * Coord-idle quiescence nudges. The helpers run from `handleTaskQuiescence`
 * only if the coordinator is reachable on a connected runtime — they're not
 * part of the execute→assess state machine, just visibility/safety reminders.
 */

/**
 * Whether the agent's `idle` column is corroborated by the runtime.
 *
 * `agents.state` can read `idle` without the runtime ever reporting it:
 * `releaseApprovedPlan`, the `approvePlan` reject path and `mcpResolveBlocker`
 * force-write `idle` on a working agent purely to reach the live-send branch of
 * `deliverOrQueueToAgent`. A settle-driven nudge that trusts the column alone
 * therefore fires at an agent that is mid-turn — a coordinator can be
 * told "the task has settled but your branch has no commits" 1.5s after being
 * handed its freshly approved plan.
 *
 * The last `AgentStateChanged` with `source = "runtime"` is the agent's real
 * reported state; the partial `events_agent_state_changed_latest_idx` covers
 * the lookup. Synthetic state events are written with `source = "system"`
 * (`system-input-counter.ts`) and are excluded. An agent that has never emitted
 * a runtime state event falls back to trusting the column, so a missing history
 * cannot suppress the nudge forever.
 *
 * Temporary: delete once delivery stops force-writing `idle` to reach a live
 * agent (once `pendingAgentInputs` is the outbox).
 */
/**
 * Read whether the runtime last reported the agent idle, plus when it did so.
 *
 * `since` is the timestamp of that newest runtime-sourced `AgentStateChanged`,
 * which is how long the agent has been reporting `idle` (an agent that goes
 * working and back writes a newer row). It is null when the agent has never
 * emitted a runtime state event: `idle` is then trusted (see above) but there
 * is no clock, so a duration-based caller must skip that agent rather than
 * invent one.
 */
/** The latest runtime state, including the no-report-yet idle default. */
export function runtimeIdleEvidenceSql(agentId: number | typeof agents.id) {
  return sql<boolean>`coalesce((select coalesce(${events.payload}->'state'->>'newState' = 'idle', false)
    from ${events} where ${events.agentId} = ${agentId}
      and ${events.eventType} = 'AgentStateChanged' and ${events.source} = 'runtime'
    order by ${events.createdAt} desc, ${events.id} desc limit 1), true)`;
}

export async function latestRuntimeIdleSince(
  dbOrTx: AppDb | NudgeTx,
  agentId: number,
): Promise<{ idle: boolean; since: Date | null }> {
  // The pool handle and a transaction handle expose the same `select` builder,
  // and callers that must re-check inside their serialized section pass the
  // latter. One implementation beats two copies of the same index lookup.
  const handle = dbOrTx as NudgeTx;
  const rows = await handle
    .select({
      newState: sql<string | null>`${events.payload}->'state'->>'newState'`,
      createdAt: events.createdAt,
    })
    .from(events)
    .where(
      and(
        eq(events.agentId, agentId),
        eq(events.eventType, "AgentStateChanged"),
        eq(events.source, "runtime"),
      ),
    )
    .orderBy(desc(events.createdAt), desc(events.id))
    .limit(1);
  const row = rows[0];
  if (!row) return { idle: true, since: null };
  return { idle: row.newState === "idle", since: row.createdAt };
}

/**
 * Remind a coordinator that a delivered finding still needs a response.
 *
 * At most one delivery. The round path checks the current Plan and Result's
 * rounds independently. The carried path covers findings carried in
 * from another task, which the round path structurally cannot see: a carried
 * finding keeps the SOURCE task's validation and is reached only through
 * `carriedToTaskId`. A replacement goal child owns no round at all, so without
 * the second path it hears nothing — and since an undecided finding also
 * suppresses `unsubmitted_result_nudge`, nothing else would speak either.
 */
export async function maybeFireUnaddressedValidationFindingsNudge(
  db: AppDb,
  taskId: string,
  coordinator: typeof agents.$inferSelect,
  options: QuiescenceOptions & { retainedReview?: boolean } = {},
): Promise<boolean> {
  const rid = coordinator.runtimeId;
  if (!rid || !(await isRuntimeConnectedDb(db, rid)) || coordinator.state !== "idle") return false;
  if (await agentIsAwaitingResponse(db, coordinator.id)) return false;
  for (const round of await readFindingsRoundCandidates(
    db,
    taskId,
    options.retainedReview === true,
  )) {
    if (await fireRoundFindingsNudge(db, taskId, coordinator, round, options)) return true;
  }
  if (options.retainedReview) return false;
  return fireCarriedFindingsNudge(db, taskId, coordinator, options);
}

/** One candidate per current target: a clean Plan cannot eclipse the Result. */
function readFindingsRoundCandidates(db: AppDb, taskId: string, retainedReview: boolean) {
  const latest = db
    .selectDistinctOn([validationRounds.targetKind], {
      id: validationRounds.id,
      targetKind: validationRounds.targetKind,
      planId: validationRounds.planId,
      resultId: validationRounds.resultId,
      attemptId: validationRounds.attemptId,
      status: validationRounds.status,
      settledAt: validationRounds.settledAt,
      noticeSentAt: validationRounds.noticeSentAt,
    })
    .from(validationRounds)
    .where(
      and(
        eq(validationRounds.taskId, taskId),
        // In retained conversations the newest non-cancelled round owns the
        // target, even before settlement. Do not fall back to an older round
        // on that same target; the locked verifier uses this order as well.
        retainedReview
          ? ne(validationRounds.status, "cancelled")
          : and(eq(validationRounds.status, "settled"), isNotNull(validationRounds.noticeSentAt)),
        or(
          exists(
            db
              .select({ id: plans.id })
              .from(plans)
              .where(
                and(
                  eq(plans.taskId, taskId),
                  eq(plans.isCurrent, true),
                  eq(plans.id, validationRounds.planId),
                ),
              ),
          ),
          exists(
            db
              .select({ id: taskResults.id })
              .from(taskResults)
              .where(
                and(
                  eq(taskResults.taskId, taskId),
                  eq(taskResults.state, "open"),
                  eq(taskResults.id, validationRounds.resultId),
                  eq(taskResults.currentAttemptId, validationRounds.attemptId),
                ),
              ),
          ),
        ),
      ),
    )
    .orderBy(
      validationRounds.targetKind,
      desc(retainedReview ? validationRounds.openedAt : validationRounds.settledAt),
      desc(validationRounds.id),
    )
    .as("latest_finding_round_per_target");
  return db
    .select()
    .from(latest)
    .where(
      and(
        eq(latest.status, "settled"),
        isNotNull(latest.settledAt),
        isNotNull(latest.noticeSentAt),
      ),
    )
    .orderBy(desc(latest.settledAt), desc(latest.id));
}

type FindingsRoundCandidate = Awaited<ReturnType<typeof readFindingsRoundCandidates>>[number];

async function fireRoundFindingsNudge(
  db: AppDb,
  taskId: string,
  coordinator: typeof agents.$inferSelect,
  round: FindingsRoundCandidate,
  options: QuiescenceOptions & { retainedReview?: boolean },
): Promise<boolean> {
  if (round.targetKind === "result" && (await readTaskLifecycleState(db, taskId))?.phase === "plan")
    return false;
  const passIds = await db
    .select({ id: validations.id, requesterKind: validations.requesterKind })
    .from(validations)
    .where(eq(validations.roundId, round.id));
  if (passIds.length === 0) return false;
  // A goalie-requested round settles to the goalie, which owns the next move:
  // it forwards the findings it authorizes through `request_changes`. The
  // coordinator never received this round's findings, so it has nothing to act on.
  if (passIds.some((pass) => pass.requesterKind === "goalie")) return false;
  const validationIds = passIds.map((pass) => pass.id);
  // Cheap pre-check: skip the transaction for a round with nothing open and no
  // earlier finding still owed a decision that could have held it. The
  // decisive reads happen again under the task row lock below.
  const [anyOpen] = await db
    .select({ id: validationFindings.id })
    .from(validationFindings)
    .where(
      and(
        inArray(validationFindings.validationId, validationIds),
        eq(validationFindings.status, "open"),
      ),
    )
    .limit(1);
  if (
    !anyOpen &&
    !(await owedOrdinaryFindings(db, { taskId, kind: round.targetKind })).some(
      (finding) => finding.carriedToTaskId !== taskId,
    )
  )
    return false;

  const dedupeKey = `validation-findings-nudge:${round.id}`;
  const fenceKind =
    round.targetKind === "result"
      ? "result_validation_findings_nudge"
      : "plan_validation_findings_nudge";
  const inserted = await db.transaction(async (tx) => {
    const [locked] = await tx
      .select({ task: tasks })
      .from(tasks)
      .where(eq(tasks.id, taskId))
      .for(TASK_ROW_LOCK)
      .limit(1);
    if (!locked || (await readTaskExecutionPaused(tx, { taskId }))) return null;
    if (hasConversationRetention(locked.task) !== (options.retainedReview === true)) return null;
    const state = await readTaskLifecycleState(tx, taskId);
    if (!state) return null;
    const owner: ReviewReminderOwner | undefined = !options.retainedReview
      ? undefined
      : round.targetKind === "plan" && round.planId
        ? { type: "plan_round", cycle: state.cycle, planId: round.planId, roundId: round.id }
        : round.targetKind === "result" && round.resultId && round.attemptId
          ? {
              type: "result_round",
              cycle: state.cycle,
              resultId: round.resultId,
              attemptId: round.attemptId,
              roundId: round.id,
            }
          : undefined;
    if (options.retainedReview && !owner) return null;
    if (round.targetKind === "result" && state.phase === "plan") return null;
    const [pendingSettlement] = await tx
      .select({ id: pendingAgentInputs.id })
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.notificationId, `validation-round:${round.id}:settlement`))
      .limit(1);
    // The settlement carries the finding bodies. Do not let this contentless
    // reminder jump ahead of it on the direct-send path. No receipt is written,
    // so quiescence can try again after the outbox row is gone.
    if (pendingSettlement) return null;
    if (owner) {
      const recipient = await lockCurrentReviewCoordinator(tx, taskId, coordinator);
      if (recipient?.state !== "idle" || (await agentIsAwaitingResponse(tx, recipient.id)))
        return null;
    } else if (round.targetKind === "plan") {
      if ((await readCurrentPlanOwnerId(tx, taskId)) !== round.planId) return null;
    } else {
      const [result] = await tx
        .select({ id: taskResults.id })
        .from(taskResults)
        .where(
          and(
            eq(taskResults.taskId, taskId),
            eq(taskResults.id, round.resultId ?? ""),
            eq(taskResults.currentAttemptId, round.attemptId ?? ""),
            eq(taskResults.state, "open"),
          ),
        )
        .limit(1);
      if (!result) return null;
    }
    const verdict = owner ? await readReviewReminderOwner(tx, taskId, coordinator.id, owner) : null;
    const findings = !owner
      ? await readActionableRoundReminder(tx, {
          taskId,
          coordinatorId: coordinator.id,
          roundId: round.id,
          kind: round.targetKind,
        })
      : verdict?.type === "findings"
        ? verdict.findings
        : null;
    if (!findings) return null;
    const text = formatOpenValidationFindingsNudge(findings.outlook);
    const reserved = await reserveFindingsReminder(tx, {
      taskId,
      agentId: coordinator.id,
      text,
      dedupeKey,
      fenceKind,
      owner,
    });
    return { text, reserved };
  });
  if (!inserted) return false;
  return deliverFindingsReminder(
    db,
    {
      taskId,
      coordinator,
      text: inserted.text,
      reserved: inserted.reserved,
      fenceKind,
    },
    options,
  );
}

/**
 * Findings carried into this task from another one.
 *
 * `findingsAwaitingCoordinatorDecision` already matches `carriedToTaskId`, and
 * it is the same read `submit_result` refuses on, so what it returns here is
 * exactly what would block a submission.
 */
async function fireCarriedFindingsNudge(
  db: AppDb,
  taskId: string,
  coordinator: typeof agents.$inferSelect,
  options: QuiescenceOptions = {},
): Promise<boolean> {
  if ((await readTaskLifecycleState(db, taskId))?.phase === "plan") return false;
  const carried = (
    await findingsAwaitingCoordinatorDecision(db, { taskId, kind: "result" })
  ).filter((finding) => finding.carriedToTaskId === taskId);
  if (carried.length === 0) return false;

  const text = formatOpenValidationFindingsNudge();
  const reserved = await db.transaction(async (tx) => {
    const [task] = await tx
      .select({ kind: tasks.kind, executionPolicy: tasks.executionPolicy })
      .from(tasks)
      .where(eq(tasks.id, taskId))
      .for(TASK_ROW_LOCK)
      .limit(1);
    if (
      !task ||
      hasConversationRetention(task) ||
      (await readTaskExecutionPaused(tx, { taskId })) ||
      (await readTaskLifecycleState(tx, taskId))?.phase === "plan"
    )
      return null;
    const live = (await findingsAwaitingCoordinatorDecision(tx, { taskId, kind: "result" })).filter(
      (finding) => finding.carriedToTaskId === taskId,
    );
    if (live.length === 0) return null;
    const { actionable } = await partitionFindingsByOwnerWait(
      tx,
      live.map((finding) => finding.id),
    );
    // Every carried finding is escalated or disputed: the owner owns the next
    // move and the coordinator has nothing it can do.
    const earliestActionable = actionable[0]?.createdAt;
    if (!earliestActionable) return null;
    if (await coordinatorHasOpenAssignmentSince(tx, coordinator.id, earliestActionable)) {
      return null;
    }
    // Keyed on the newest actionable finding, so a finding carried in later
    // re-fires while the same set stays quiet.
    const newest = actionable[actionable.length - 1];
    if (!newest) return null;
    return reserveFindingsReminder(tx, {
      taskId,
      agentId: coordinator.id,
      text,
      dedupeKey: `validation-findings-nudge:carried:${newest.id}`,
      fenceKind: "result_validation_findings_nudge",
    });
  });
  return deliverFindingsReminder(
    db,
    {
      taskId,
      coordinator,
      text,
      reserved,
      fenceKind: "result_validation_findings_nudge",
    },
    options,
  );
}

interface ReservedFindingsReminder {
  owner?: ReviewReminderOwner;
  event: typeof events.$inferSelect;
  pendingInputId: string;
  reservation: PendingInputReservation | undefined;
}

/**
 * Write the dedupe event and its outbox row together.
 *
 * The row is the point. A direct send that throws after the event committed
 * would consume the dedupe key and deliver nothing, and on the carried path
 * that silences a replacement child for good.
 */
async function reserveFindingsReminder(
  tx: NudgeTx,
  input: {
    taskId: string;
    agentId: number;
    text: string;
    dedupeKey: string;
    owner?: ReviewReminderOwner;
    fenceKind: "plan_validation_findings_nudge" | "result_validation_findings_nudge";
  },
): Promise<ReservedFindingsReminder | null> {
  const inserted = await insertTaskEventRowIfAbsent(tx, {
    taskId: input.taskId,
    agentId: input.agentId,
    eventType: "SystemInput",
    source: "system",
    payload: { type: "SystemInput", kind: input.fenceKind, text: input.text },
    dedupeKey: input.dedupeKey,
  });
  if (!inserted.inserted) return null;
  const pendingInputId = ulid();
  const queued = await insertPendingAgentInput(
    tx,
    {
      id: pendingInputId,
      taskId: input.taskId,
      targetAgentId: input.agentId,
      payload: input.text,
      kind: input.fenceKind,
      triggeringEventId: inserted.row.id,
      notificationId: inserted.row.id,
      dispatchGuard: {
        kind: "nudge",
        nudgeKind: input.fenceKind,
        ...(input.owner ? { owner: input.owner } : {}),
      },
    },
    { coveredByEventId: inserted.row.id },
    { reserveForOwner: true },
  );
  return {
    event: inserted.row,
    pendingInputId,
    reservation: queued.reservation,
    owner: input.owner,
  };
}

async function deliverFindingsReminder(
  db: AppDb,
  input: {
    taskId: string;
    coordinator: typeof agents.$inferSelect;
    text: string;
    reserved: ReservedFindingsReminder | null;
    fenceKind: "plan_validation_findings_nudge" | "result_validation_findings_nudge";
  },
  options: QuiescenceOptions = {},
): Promise<boolean> {
  if (!input.reserved) return false;
  const { owner } = input.reserved;
  // `SystemInput` carries a `taskChanged` signal, so this takes the full
  // post-commit tail rather than a bare UI publish.
  await publishInsertedTaskEvent(db, input.reserved.event);
  // The reservation is the answer to "did this pass speak?", which is what
  // `handleTaskQuiescence` branches on. A queued row is still a reminder the
  // coordinator will read, so reporting it as a miss would let the next nudge
  // in the same pass pile on top of it.
  try {
    await deliverOrQueueToAgent(db, {
      taskId: input.taskId,
      targetAgentId: input.coordinator.id,
      payload: input.text,
      interruptAfterInput: false,
      kind: input.fenceKind,
      recordSystemInput: false,
      triggeringEventId: input.reserved.event.id,
      pendingInputId: input.reserved.pendingInputId,
      reservedNotificationId: input.reserved.event.id,
      reservation: input.reserved.reservation,
      assessmentOwnershipPrepared: true,
      expectedExecutionGeneration: input.coordinator.executionGeneration,
      dispatchFence: planningNudgeDispatchFence(
        db,
        input.taskId,
        input.fenceKind,
        undefined,
        owner &&
          (async (tx) =>
            (await readReviewReminderOwner(tx, input.taskId, input.coordinator.id, owner)) !==
            null),
      ),
    });
  } catch (error) {
    if (options.propagateErrors) throw error;
    console.warn(`[quiescence] validation-findings nudge task ${input.taskId}:`, error);
    // The outbox row survives; the drain still delivers it.
  }
  return true;
}

export async function maybeFireWorkerWorkUnintegratedNudge(
  db: AppDb,
  taskId: string,
  coordinator: typeof agents.$inferSelect,
  options: QuiescenceOptions & { retainedReview?: boolean } = {},
): Promise<boolean> {
  if ((await readTaskLifecycleState(db, taskId))?.phase === "plan") return false;
  const rid = coordinator.runtimeId;
  if (!rid || !(await isRuntimeConnectedDb(db, rid))) return false;

  // Suppress while coord is awaiting an answer (open ask_user / ask_agent;
  // coord cannot raise_blocker). Don't pile a nudge into the same chat the
  // user is replying to, and don't burn the budget for a non-stuck agent.
  // Run before any DB work so we don't leave behind a half-baked dedup row.
  if (await agentIsAwaitingResponse(db, coordinator.id)) return false;

  // Cheap pre-check; the gap is reloaded under the task row lock below.
  if (!(await loadWorkerIntegrationGap(db, taskId, coordinator.id))) return false;

  // The unique receipt names the exact lifecycle-owned cycle and coordinator.
  // Competing quiescence passes race the conditional insert, not a task lock.
  const committed = await db.transaction(async (tx) => {
    // `canonicalFollowupCycleAnchor` opens by locking the task row, which is
    // also what an `assign` and every live agent transition pass through.
    const reopenAnchor = await canonicalFollowupCycleAnchor(tx, taskId, coordinator.id);
    if (!reopenAnchor) return null;
    const state = await readTaskLifecycleState(tx, taskId);
    if (state?.phase !== "execute" && state?.phase !== "assess") return null;
    const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
    if (!task || hasConversationRetention(task) !== (options.retainedReview === true)) return null;
    let owner: ReviewReminderOwner | undefined;
    let ownerId: string | undefined;
    if (options.retainedReview) {
      if (!collabReviewRemindersApply(task)) return null;
      if (state.phase === "assess" && state.assessMode !== "deliverable") return null;
      const subject = state.phase === "execute" ? "plan" : "result";
      ownerId =
        (subject === "plan"
          ? await readCyclePlanOwnerId(tx, taskId, state.cycle)
          : await readDeliverableReviewOwnerId(tx, taskId, state.cycle)) ?? undefined;
      if (!ownerId) return null;
      owner = {
        type: "worker_integration",
        cycle: state.cycle,
        reopenedEventId: state.cycle === 1 ? null : reopenAnchor,
        subject:
          subject === "plan"
            ? { type: "plan", planId: ownerId }
            : { type: "result", attemptId: ownerId },
      };
    }
    const current = await lockCurrentReviewCoordinator(tx, taskId, coordinator);
    if (
      !current ||
      publicAgentState(current) !== "idle" ||
      current.dreamingRequestedAt !== null ||
      current.shutdownRequestedAt !== null ||
      !current.runtimeId ||
      !(await isRuntimeConnectedDb(tx, current.runtimeId)) ||
      (await agentIsAwaitingResponse(tx, current.id))
    )
      return null;
    const runtimeIdle = await latestRuntimeIdleSince(tx, current.id);
    if (!runtimeIdle.idle || runtimeIdle.since === null) return null;
    let gap;
    if (owner) {
      const verdict = await readReviewReminderOwner(tx, taskId, coordinator.id, owner);
      if (verdict?.type !== "worker_integration") return null;
      gap = verdict.gap;
    } else {
      gap = await loadWorkerIntegrationGap(tx, taskId, coordinator.id);
    }
    if (!gap) return null;
    // The authors of THESE commits, not the task at large: an unrelated busy
    // worker must not silence a reminder about someone else's work.
    if (
      await taskWorkersEngaged(tx, {
        taskId,
        coordinatorAgentId: coordinator.id,
        agentIds: gap.workerAgentIds,
      })
    ) {
      return null;
    }
    const nudgeText = formatWorkerWorkUnintegratedNudge(
      gap.workerAgentIds.length,
      gap.count,
      gap.oldestSha,
      owner !== undefined,
    );
    const inserted = await insertTaskEventRowIfAbsent(tx, {
      taskId,
      agentId: coordinator.id,
      eventType: "SystemInput",
      source: "system",
      payload: { type: "SystemInput", kind: "worker_work_unintegrated_nudge", text: nudgeText },
      dedupeKey:
        ownerId === undefined
          ? followupNudgeReceiptKey(reopenAnchor, coordinator.id)
          : `${followupNudgeReceiptKey(reopenAnchor, coordinator.id)}:owner:${ownerId}`,
    });
    if (!inserted.inserted) return null;
    const pendingInputId = ulid();
    const queued = await insertPendingAgentInput(
      tx,
      {
        id: pendingInputId,
        taskId,
        targetAgentId: coordinator.id,
        payload: nudgeText,
        kind: "worker_work_unintegrated_nudge",
        notificationId: inserted.row.id,
        triggeringEventId: inserted.row.id,
        dispatchGuard: {
          kind: "nudge",
          nudgeKind: "worker_work_unintegrated_nudge",
          ...(owner ? { owner } : {}),
        },
      },
      { coveredByEventId: inserted.row.id },
      { reserveForOwner: true },
    );
    return {
      event: inserted.row,
      owner,
      nudgeText,
      pendingInputId,
      coordinator: current,
      reservation: queued.reservation,
    };
  });
  if (!committed) return false;
  const { event: insertedEvent, owner } = committed;
  await publishUiTaskEvent(db, insertedEvent);
  try {
    await publishCommittedTaskMutationWithoutPreImage(db, {
      taskId,
      signals: [{ tag: "taskChanged" }],
    });
  } catch (err) {
    if (options.propagateErrors) throw err;
    console.warn("[quiescence] worker-unintegrated nudge user-signal publish failed:", err);
  }

  try {
    await deliverOrQueueToAgent(db, {
      taskId,
      targetAgentId: committed.coordinator.id,
      payload: committed.nudgeText,
      interruptAfterInput: false,
      kind: "worker_work_unintegrated_nudge",
      recordSystemInput: false,
      triggeringEventId: insertedEvent.id,
      pendingInputId: committed.pendingInputId,
      reservedNotificationId: insertedEvent.id,
      reservation: committed.reservation,
      expectedExecutionGeneration: committed.coordinator.executionGeneration,
      assessmentIntent: "preserve",
      assessmentOwnershipPrepared: true,
      dispatchFence: planningNudgeDispatchFence(
        db,
        taskId,
        "worker_work_unintegrated_nudge",
        undefined,
        owner &&
          (async (tx) =>
            (await readReviewReminderOwner(tx, taskId, coordinator.id, owner)) !== null),
      ),
    });
  } catch (error) {
    if (options.propagateErrors) throw error;
    console.warn(`[quiescence] worker-unintegrated nudge delivery task ${taskId}:`, error);
  }
  return true;
}

/**
 * Fire a once-per-review-episode nudge when the task has settled at review (all
 * agents idle) but at least one worker is still live and was never stopped.
 * Such a worker will never get its memory-review dream, and the coordinator's
 * dream is held (in `handleTaskQuiescence`) while it exists — so without this
 * nudge the task would sit in review with the coordinator never dreaming. The
 * nudge asks the coordinator to either `stop_agent` the finished workers (which
 * triggers their sequential dreams, after which the coordinator dreams last)
 * or keep working.
 *
 * `idleWorkerCount` is the caller's count of IDLE non-validator workers with no
 * shutdown request and no dream marker, and it is a pre-check only: zero means
 * there is nobody this reminder could be about, so nothing is written. The
 * workers named in the chat come from `listIdleTaskWorkers` under the task row
 * lock, so a worker that picked up work or was stopped in between is never
 * reported. Callers must have already
 * confirmed the coordinator is idle and the task is in `review`.
 *
 * Dedup is scoped per-review-episode: only prior `workers_idle_unstopped_nudge`
 * events that occurred after the most recent canonical `park_for_review` transition count, so
 * a fresh running→review flip re-arms the nudge. NOT in
 * `COUNTED_SYSTEM_INPUT_KINDS` — one fire per episode makes the budget
 * irrelevant, and a well-behaved coordinator should not be errored for leaving
 * finished workers alive.
 */
export async function maybeFireWorkersIdleUnstoppedNudge(
  db: AppDb,
  taskId: string,
  coordinator: typeof agents.$inferSelect,
  idleWorkerCount: number,
  options: QuiescenceOptions = {},
): Promise<boolean> {
  const rid = coordinator.runtimeId;
  if ((!rid || !(await isRuntimeConnectedDb(db, rid))) && !isReversibleIdleRest(coordinator))
    return false;
  if (idleWorkerCount <= 0) return false;

  // Suppress while coord is awaiting an answer (open ask_user / ask_agent).
  // Run before any DB work so a suppressed dispatch leaves no dedup row.
  if (await agentIsAwaitingResponse(db, coordinator.id)) return false;

  const [task] = await db
    .select({ projectId: tasks.projectId })
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .limit(1);
  if (!task) return false;

  // Card, task projection, and exact coordinator locks serialize dedup with
  // dormancy parking. Dedup follows the lifecycle assessment episode.
  const insertedEvent = await db.transaction(async (tx) => {
    const card = {
      projectId: task.projectId,
      taskId,
      writerKind: "task" as const,
    };
    await lockTaskCardRow(tx, card);
    const reviewEpisode = await canonicalReviewEpisodeAnchor(tx, taskId);
    if (reviewEpisode === null) return null;
    const lockedCoordinator = await lockCurrentReviewCoordinator(tx, taskId, coordinator);
    if (lockedCoordinator === null) return null;
    // The wording is built here, from rows locked here. A worker that started
    // working or was stopped since the caller counted is not named.
    const lockedIdleWorkers = await listIdleTaskWorkers(tx, {
      taskId,
      coordinatorAgentId: lockedCoordinator.id,
    });
    if (lockedIdleWorkers.length === 0) return null;
    const nudgeText = formatWorkersIdleUnstoppedNudge(
      lockedIdleWorkers.map((worker) => worker.wireName),
    );

    const dedupeKey = `review-nudge:workers-idle:${reviewEpisode.attemptId}:${reviewEpisode.id}`;
    const prior = await tx
      .select({ id: events.id })
      .from(events)
      .where(and(eq(events.taskId, taskId), eq(events.dedupeKey, dedupeKey)))
      .limit(1);
    if (prior[0]) return null;
    const inserted = await tx
      .insert(events)
      .values({
        id: taskEventIdSql(taskId),
        taskId,
        agentId: lockedCoordinator.id,
        eventType: "SystemInput",
        source: "system",
        dedupeKey,
        payload: { type: "SystemInput", kind: "workers_idle_unstopped_nudge", text: nudgeText },
      })
      .returning();
    const event = inserted[0];
    if (!event) return null;
    const pendingInputId = ulid();
    const notificationId = dedupeKey;
    await insertPendingAgentInput(
      tx,
      {
        id: pendingInputId,
        taskId,
        targetAgentId: lockedCoordinator.id,
        payload: nudgeText,
        kind: "workers_idle_unstopped_nudge",
        refId: reviewEpisode.id,
        triggeringEventId: event.id,
        notificationId,
      },
      // The nudge wrote its own `SystemInput` above, in this transaction.
      { coveredByEventId: event.id },
    );
    await recordTaskCardUpsert(tx, card);
    return {
      event,
      nudgeText,
      pendingInputId,
      notificationId,
      executionGeneration: lockedCoordinator.executionGeneration,
    };
  });
  if (!insertedEvent) return false;
  const nudgeText = insertedEvent.nudgeText;
  await publishUiTaskEvent(db, insertedEvent.event);
  try {
    await publishCommittedTaskMutationWithoutPreImage(db, {
      taskId,
      projectId: task.projectId,
      signals: [{ tag: "taskChanged" }],
      slices: ["task", "taskState", "agents"],
    });
  } catch (err) {
    if (options.propagateErrors) throw err;
    console.warn("[quiescence] workers-idle-unstopped nudge user-signal publish failed:", err);
  }

  try {
    const delivery = await deliverOrQueueToAgent(db, {
      taskId,
      targetAgentId: coordinator.id,
      payload: nudgeText,
      interruptAfterInput: false,
      kind: "workers_idle_unstopped_nudge",
      recordSystemInput: false,
      triggeringEventId: insertedEvent.event.id,
      pendingInputId: insertedEvent.pendingInputId,
      reservedNotificationId: insertedEvent.notificationId,
      assessmentOwnershipPrepared: true,
      expectedExecutionGeneration: insertedEvent.executionGeneration,
    });
    return delivery.outcome === "sent";
  } catch (err) {
    if (options.propagateErrors) throw err;
    console.warn(
      `[quiescence] workers-idle-unstopped nudge to coordinator ${String(coordinator.id)}:`,
      err,
    );
    // Event row already committed as the dedup record; don't roll back on send
    // failure to avoid double-warning in chat history on next quiescence.
    return false;
  }
}

/**
 * Re-read the goalie under the goal row lock and require it still idle. The
 * caller's snapshot predates slow quiescence work (the goal-branch push), and a
 * user message can start a turn, or that turn can open `ask_user`, before the
 * reminder transaction runs. The agent row lock serializes with runtime state
 * writes; `ask_user` writes its todo under the task row lock the caller holds.
 *
 * Input still owed to the goalie (unclaimed, or claimed and not yet consumed)
 * also suppresses it: `PLAN_APPROVED` commits with the plan release, so the
 * first pass after approval sees an idle goalie with nothing running whose next
 * turn is already queued. The turn that consumes it ends in Idle, and drop and
 * TTL arm quiescence themselves, so a later pass reconsiders.
 *
 * So does a child's `closed` status notice that is armed and not yet settled:
 * the child reads closed before that notice queues the goalie's input, and a
 * nudge in that gap would claim nothing changed ahead of the close.
 */
async function lockIdleGoalieForNudge(
  tx: NudgeTx,
  goalTaskId: string,
  snapshot: typeof agents.$inferSelect,
): Promise<typeof agents.$inferSelect | null> {
  const goalie = await lockCurrentReviewCoordinator(tx, goalTaskId, snapshot);
  if (goalie?.state !== "idle" || goalie.dreamingRequestedAt != null) return null;
  if (!goalie.runtimeId || !(await isRuntimeConnectedDb(tx, goalie.runtimeId))) return null;
  if (await agentIsAwaitingResponse(tx, goalie.id)) return null;
  const [owed] = await tx
    .select({ id: pendingAgentInputs.id })
    .from(pendingAgentInputs)
    .where(eq(pendingAgentInputs.targetAgentId, goalie.id))
    .limit(1);
  if (owed) return null;

  if (await childClosedNoticeInFlight(tx, goalTaskId)) return null;
  if (await resultAcceptOutcomeInFlight(tx, goalTaskId)) return null;
  return goalie;
}

/** SystemInput of `kind` on the task newer than the goal-nudge throttle. */
async function goalNudgeThrottled(tx: NudgeTx, goalTaskId: string, kind: string): Promise<boolean> {
  const prior = await tx
    .select({ createdAt: events.createdAt })
    .from(events)
    .where(
      and(
        eq(events.taskId, goalTaskId),
        eq(events.eventType, "SystemInput"),
        sql`${events.payload}->>'kind' = ${kind}`,
      ),
    )
    .orderBy(desc(events.id))
    .limit(1);
  const last = prior[0]?.createdAt;
  return last !== undefined && Date.now() - last.getTime() < GOAL_NUDGE_THROTTLE_MS;
}

/**
 * Nudge a goalie that has gone idle with NOTHING running toward its goal.
 *
 * The goalie is exempt from every other quiescence nudge and from the
 * running→review flip (an idle goalie between waves is normal working state),
 * which leaves exactly one hole: a goal whose last child finished and whose
 * goalie then simply stopped. Nothing in the system says
 * anything, and the goal sits at 60% forever. This is that signal.
 *
 * Guards (each leaves no side effect when it short-circuits):
 *   - the task is a `kind='goal'` task still `running`;
 *   - progress is under 100 (at 100 the goal is in `review`, not our business);
 *   - the target is set: goal `content` populated and, when the goal requires
 *     plan approval, an approved plan — the same gate `create_child`
 *     applies, since that is what we are nudging it to call;
 *   - NO live direct child. `created` backlog leftovers deliberately do NOT
 *     suppress it — they are what the nudge asks the goalie to triage;
 *   - the coordinator is idle on a connected runtime, not mid-dream, not
 *     awaiting a user answer, and owed no pending input;
 *   - no `goal_idle_nudge` in the last `GOAL_NUDGE_THROTTLE_MS`.
 *
 * The goalie's eligibility is rechecked under the goal row lock
 * (`lockIdleGoalieForNudge`), so a turn or `ask_user` that starts after the
 * caller's snapshot suppresses the reminder.
 *
 * NOT in `COUNTED_SYSTEM_INPUT_KINDS`, unlike the finish-task nudge: the loop
 * breaker errors the agent, and an errored goalie coordinator fails the whole
 * goal (cascading its children). "Has been idle a while" must never cost a
 * day-long goal its work, so this is throttled instead of counted.
 */
export async function maybeFireGoalIdleNudge(
  db: AppDb,
  goalTaskId: string,
  coordinator: typeof agents.$inferSelect,
  options: QuiescenceOptions = {},
): Promise<boolean> {
  const rid = coordinator.runtimeId;
  if (!rid || !(await isRuntimeConnectedDb(db, rid))) return false;
  if (coordinator.state !== "idle" || coordinator.dreamingRequestedAt != null) return false;

  const goalRows = await db
    .select({
      id: tasks.id,
      kind: tasks.kind,
      projectId: tasks.projectId,
      content: tasks.content,
      requirePlanApproval: tasks.requirePlanApproval,
      progressPct: tasks.progressPct,
    })
    .from(tasks)
    .where(eq(tasks.id, goalTaskId))
    .limit(1);
  const goal = goalRows[0];
  if (goal?.kind !== "goal") return false;
  const goalState = await readTaskLifecycleState(db, goalTaskId);
  if (goalState?.phase !== "execute") return false;
  if ((goal.progressPct ?? 0) >= 100) return false;
  if (goal.content.trim() === "") return false;
  if (goal.requirePlanApproval) {
    const plan = await getLatestPlan(db, goalTaskId);
    if (plan?.approvalStatus !== "approved") return false;
  }

  // A live child means work IS running (or queued and about to) — nothing to
  // say. Cheap pre-check; re-run under the goal task lock below.
  if ((await loadGoalCompletionBlockers(db, goal.projectId, goalTaskId)).some((b) => b.isChild))
    return false;

  // Suppress while the goalie is waiting on the user (open ask_user): the goal
  // is stalled on THEM, and a nudge into that same chat is noise. Run before
  // any event write so a suppressed pass leaves no trace.
  if (await agentIsAwaitingResponse(db, coordinator.id)) return false;

  // The goal task row serializes the throttle decision with concurrent passes.
  const insertedEvent = await db.transaction(async (tx) => {
    const locked = await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, goalTaskId))
      .for(TASK_ROW_LOCK)
      .limit(1);
    if (
      !locked[0] ||
      (await readTaskExecutionPaused(tx, { taskId: goalTaskId })) ||
      (await readTaskLifecycleState(tx, goalTaskId))?.phase !== "execute"
    )
      return null;
    const goalie = await lockIdleGoalieForNudge(tx, goalTaskId, coordinator);
    if (!goalie) return null;
    // `mcpCreateGoalChild` holds this same row for its whole insert, so a child
    // that won the race is visible here rather than after the event is written.
    const blockers = await loadGoalCompletionBlockers(tx, goal.projectId, goalTaskId);
    if (blockers.some((b) => b.isChild)) return null;
    // The goalie's own workers are the other way work can be in flight.
    if (await taskWorkersEngaged(tx, { taskId: goalTaskId, coordinatorAgentId: goalie.id })) {
      return null;
    }
    const nudgeText = formatGoalIdleNudge({
      pct: goal.progressPct,
      backlogLeftovers: blockers.length,
    });
    if (await goalNudgeThrottled(tx, goalTaskId, "goal_idle_nudge")) return null;
    const inserted = await tx
      .insert(events)
      .values({
        id: taskEventIdSql(goalTaskId),
        taskId: goalTaskId,
        agentId: goalie.id,
        eventType: "SystemInput",
        source: "system",
        payload: { type: "SystemInput", kind: "goal_idle_nudge", text: nudgeText },
      })
      .returning();
    const event = inserted[0];
    if (!event) return null;
    await insertPendingAgentInput(
      tx,
      {
        id: ulid(),
        taskId: goalTaskId,
        targetAgentId: goalie.id,
        payload: nudgeText,
        kind: "goal_idle_nudge",
        notificationId: event.id,
        dispatchGuard: { kind: "nudge", nudgeKind: "goal_idle_nudge" },
      },
      { coveredByEventId: event.id },
    );
    return { event, nudgeText };
  });
  if (!insertedEvent) return false;
  const { event: goalIdleEvent } = insertedEvent;
  await publishUiTaskEvent(db, goalIdleEvent);
  try {
    await publishCommittedTaskMutationWithoutPreImage(db, {
      taskId: goalTaskId,
      signals: [{ tag: "taskChanged" }],
    });
  } catch (err) {
    if (options.propagateErrors) throw err;
    console.warn("[quiescence] goal-idle nudge user-signal publish failed:", err);
  }

  return true;
}

/** A child finding escalated to the goalie, delivered, and still undecided. */
interface GoaliePendingDecision {
  decisionId: string;
  findingId: string;
  title: string;
  childNumber: number;
  projectSlug: string;
  childTaskId: string;
}

/**
 * Child findings the goalie knows it owes a decision on. The owner intent was
 * delivered (consumed without a settlement reason) and its notice has left the
 * goalie's queue; the child is still a live direct child; the finding is open;
 * its lineage root is still `pending`; and the escalation is still the root's
 * newest non-comment decision, so nobody answered or rejected it since.
 */
async function loadGoaliePendingDecisions(
  db: AppDb | NudgeTx,
  goalTaskId: string,
): Promise<GoaliePendingDecision[]> {
  const root = alias(validationFindings, "pending_decision_root");
  const candidates = await db
    .select({
      childTaskId: tasks.id,
      carriedToTaskId: validationFindings.carriedToTaskId,
      decisionId: ownerNotificationIntents.decisionId,
      findingId: validationFindings.id,
      title: validationFindings.title,
      childNumber: tasks.number,
      projectSlug: projects.slug,
    })
    .from(ownerNotificationIntents)
    .innerJoin(tasks, eq(tasks.id, ownerNotificationIntents.taskId))
    .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .innerJoin(validationFindings, eq(validationFindings.id, ownerNotificationIntents.findingId))
    .innerJoin(root, eq(root.id, validationFindings.lineageRootFindingId))
    .where(
      and(
        isNotNull(ownerNotificationIntents.consumedAt),
        isNull(ownerNotificationIntents.settlementReason),
        eq(tasks.goalTaskId, goalTaskId),
        eq(tasks.relatedTaskId, goalTaskId),
        ne(taskStates.phase, "closed"),
        eq(validationFindings.status, "open"),
        eq(root.decisionStatus, "pending"),
        eq(
          ownerNotificationIntents.decisionId,
          sql`(SELECT ${findingDecisions.id} FROM ${findingDecisions}
                WHERE ${findingDecisions.findingId} = ${root.id}
                  AND ${findingDecisions.decision} <> 'comment'
                ORDER BY ${findingDecisions.seq} DESC LIMIT 1)`,
        ),
        sql`NOT EXISTS (SELECT 1 FROM ${pendingAgentInputs}
              WHERE ${pendingAgentInputs.notificationId} = 'finding-decision:' || ${ownerNotificationIntents.decisionId})`,
      ),
    )
    .orderBy(tasks.number, ownerNotificationIntents.createdAt, ownerNotificationIntents.id);
  const routed: typeof candidates = [];
  for (const row of candidates) {
    if (
      (await loadChildRouting(db, row.carriedToTaskId ?? row.childTaskId)).contentRecipient ===
      "parent"
    )
      routed.push(row);
  }
  return routed;
}

/**
 * Nudge a goalie that went idle owing a decision on a child finding escalated
 * to it. The child is blocked on that decision and live, so
 * `maybeFireGoalIdleNudge` (which needs no live child) never speaks.
 *
 * Guards (each leaves no side effect when it short-circuits):
 *   - the task is a `kind='goal'` task in `execute`;
 *   - the goalie is idle on a connected runtime, not dreaming, not awaiting a
 *     user answer (an open `ask_user` is the escalation path for a decision
 *     beyond the goal), and owed no pending input, rechecked under the goal
 *     row lock;
 *   - at least one decision from `loadGoaliePendingDecisions`, re-read under
 *     the goal row lock;
 *   - no `goal_pending_decision_nudge` in the last `GOAL_NUDGE_THROTTLE_MS`.
 *
 * NOT in `COUNTED_SYSTEM_INPUT_KINDS`, like `goal_idle_nudge`: an errored
 * goalie fails the whole goal.
 */
export async function maybeFireGoalPendingDecisionNudge(
  db: AppDb,
  goalTaskId: string,
  coordinator: typeof agents.$inferSelect,
): Promise<boolean> {
  const rid = coordinator.runtimeId;
  if (!rid || !(await isRuntimeConnectedDb(db, rid))) return false;
  if (coordinator.state !== "idle" || coordinator.dreamingRequestedAt != null) return false;
  const [goal] = await db
    .select({ kind: tasks.kind })
    .from(tasks)
    .where(eq(tasks.id, goalTaskId))
    .limit(1);
  if (goal?.kind !== "goal") return false;
  if ((await readTaskLifecycleState(db, goalTaskId))?.phase !== "execute") return false;
  if ((await loadGoaliePendingDecisions(db, goalTaskId)).length === 0) return false;
  if (await agentIsAwaitingResponse(db, coordinator.id)) return false;

  const insertedEvent = await db.transaction(async (tx) => {
    const locked = await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, goalTaskId))
      .for(TASK_ROW_LOCK)
      .limit(1);
    if (
      !locked[0] ||
      (await readTaskExecutionPaused(tx, { taskId: goalTaskId })) ||
      (await readTaskLifecycleState(tx, goalTaskId))?.phase !== "execute"
    )
      return null;
    const goalie = await lockIdleGoalieForNudge(tx, goalTaskId, coordinator);
    if (!goalie) return null;
    const pending = await loadGoaliePendingDecisions(tx, goalTaskId);
    if (pending.length === 0) return null;
    if (await goalNudgeThrottled(tx, goalTaskId, "goal_pending_decision_nudge")) return null;
    const findingRefs = await formatValidationFindingIds(
      tx,
      pending.map((row) => row.findingId),
    );
    const items: GoalPendingDecisionNudgeItem[] = pending.map((row) => ({
      childRef: formatTaskRef(row.projectSlug, row.childNumber),
      findingRef: findingRefs.get(row.findingId) ?? row.findingId,
      title: row.title,
    }));
    const nudgeText = formatGoalPendingDecisionNudge({ items });
    const [event] = await tx
      .insert(events)
      .values({
        id: taskEventIdSql(goalTaskId),
        taskId: goalTaskId,
        agentId: goalie.id,
        eventType: "SystemInput",
        source: "system",
        payload: { type: "SystemInput", kind: "goal_pending_decision_nudge", text: nudgeText },
      })
      .returning();
    if (!event) return null;
    await insertPendingAgentInput(
      tx,
      {
        id: ulid(),
        taskId: goalTaskId,
        targetAgentId: goalie.id,
        payload: nudgeText,
        kind: "goal_pending_decision_nudge",
        notificationId: event.id,
        dispatchGuard: { kind: "nudge", nudgeKind: "goal_pending_decision_nudge" },
      },
      { coveredByEventId: event.id },
    );
    return event;
  });
  if (!insertedEvent) return false;
  await publishInsertedTaskEvent(db, insertedEvent);
  return true;
}

/** Committed preview reminder awaiting post-commit delivery. */
export interface RunDevServerNudgeHandle {
  taskId: string;
  coordinatorId: number;
  projectId: string;
  eventId: string;
  pendingInputId: string;
  notificationId: string;
  executionGeneration: number;
  text: string;
}

/**
 * Commit the Run dev server reminder for a Result review, live or parked, inside
 * a caller that already holds the task row. Lock order: task (caller), task
 * state, dormant episode, coordinator. Returns the handle the caller dispatches
 * after commit, or null when the review, flag or coordinator does not admit it.
 */
export async function admitRunDevServerNudge(
  tx: NudgeTx,
  taskId: string,
): Promise<RunDevServerNudgeHandle | null> {
  const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
  if (!task || !devServerNudgeTaskAllows(task)) return null;
  const reviewEpisode = await canonicalReviewEpisodeAnchor(tx, taskId);
  if (
    reviewEpisode === null ||
    !(await assessModeAdmitsResultDecision(tx, taskId, reviewEpisode.assessMode))
  )
    return null;
  const [coordinator] = await tx
    .select()
    .from(agents)
    .where(and(eq(agents.taskId, taskId), eq(agents.wireName, "coordinator")))
    .for("update")
    .limit(1);
  if (coordinator?.devServerUrl !== null) return null;
  if (await readTaskExecutionPaused(tx, { taskId, agentId: coordinator.id })) return null;

  const text = formatRunDevServerNudge();
  const event = await insertTaskEventRow(tx, {
    taskId,
    agentId: coordinator.id,
    eventType: "SystemInput",
    source: "system",
    payload: { type: "SystemInput", kind: "run_dev_server_nudge", text },
  });
  if (!event) return null;
  const pendingInputId = ulid();
  const notificationId = `run-dev-server:${event.id}`;
  await insertPendingAgentInput(
    tx,
    {
      id: pendingInputId,
      taskId,
      targetAgentId: coordinator.id,
      payload: text,
      kind: "run_dev_server_nudge",
      refId: reviewEpisode.id,
      triggeringEventId: event.id,
      notificationId,
    },
    // The reminder wrote its own `SystemInput` above, in this transaction.
    { coveredByEventId: event.id },
  );
  const card = { projectId: task.projectId, taskId, writerKind: "task" as const };
  await lockTaskCardRow(tx, card);
  await recordTaskCardUpsert(tx, card);
  return {
    taskId,
    coordinatorId: coordinator.id,
    projectId: task.projectId,
    eventId: event.id,
    pendingInputId,
    notificationId,
    executionGeneration: coordinator.executionGeneration,
    text,
  };
}

/**
 * Deliver a committed preview reminder. The pending row is durable, so a failed
 * send leaves it to the drain; this never throws to the committing caller.
 */
export async function dispatchRunDevServerNudge(
  db: AppDb,
  handle: RunDevServerNudgeHandle,
): Promise<void> {
  try {
    await publishCommittedTaskMutationWithoutPreImage(db, {
      taskId: handle.taskId,
      projectId: handle.projectId,
      signals: [{ tag: "taskChanged" }],
      slices: ["task", "taskState", "agents"],
    });
  } catch (err) {
    console.warn("[review] run-dev-server nudge user-signal publish failed:", err);
  }
  try {
    await deliverOrQueueToAgent(db, {
      taskId: handle.taskId,
      targetAgentId: handle.coordinatorId,
      payload: handle.text,
      interruptAfterInput: false,
      kind: "run_dev_server_nudge",
      recordSystemInput: false,
      triggeringEventId: handle.eventId,
      pendingInputId: handle.pendingInputId,
      reservedNotificationId: handle.notificationId,
      assessmentOwnershipPrepared: true,
      expectedExecutionGeneration: handle.executionGeneration,
    });
  } catch (err) {
    console.warn(
      `[review] run-dev-server nudge to coordinator ${String(handle.coordinatorId)}:`,
      err,
    );
  }
}
