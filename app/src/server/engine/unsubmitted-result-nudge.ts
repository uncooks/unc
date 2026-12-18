import { projectPresenceSql, mountedMetadataMode } from "@/server/git/project-repository-metadata";
import { readTaskExecutionPaused } from "@/server/task-state/pause-policy";
import { loadGoalCompletionBlockers } from "@/server/engine/goal-blockers";

import { terminalMemoryRepairOnlySql } from "./memory/terminal-repair-owner";
import type { QuiescenceOptions } from "./review";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { taskEventIdSql } from "@/server/engine/event-id";
import { deriveCiState, failingCiCheckNames } from "@/lib/ci-status";
import { UNSUBMITTED_RESULT_NUDGE_THROTTLE_MS } from "@/lib/nudge-timings";
import { hasConversationRetention } from "@/lib/task-policy";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  artifacts,
  events,
  pendingAgentInputs,
  projects,
  taskStates,
  resultAttempts,
  resultAttemptPublications,
  taskResults,
  todos,
  tasks,
  validations,
} from "@/server/db/schema";
import { failingCheckNames } from "@/server/engine/ci-failing-check-names";
import { taskWorkersEngaged } from "@/server/engine/delegated-work";
import { deliverOrQueueToAgent } from "@/server/engine/delivery";
import {
  findingsAwaitingCoordinatorDecision,
  pendingDecisionsForKind,
} from "@/server/engine/findings";
import {
  formatUnsubmittedResultNudge,
  type UnsubmittedResultReason,
  type UnsubmittedResultSubject,
} from "@/server/engine/messages";
import { publishInsertedTaskEvent } from "@/server/engine/events";
import { restedIdleSince } from "@/server/engine/idle-agent-park";
import { isReversibleIdleRest, publicAgentState } from "@/server/engine/idle-agent-rest";
import { insertPendingAgentInput } from "@/server/engine/pending-input-insert";
import { planningNudgeDispatchFence } from "@/server/engine/planning-nudges";
import { latestRuntimeIdleSince, runtimeIdleEvidenceSql } from "@/server/engine/quiescence-nudges";
import { readTaskBinding, matchesTaskPr } from "@/server/git/task-repository-metadata";
import { hasCoordinatorCommitEvidence } from "@/server/engine/results/coordinator-commit-evidence";
import {
  restOwnsIgnoredReminders,
  preRestReminderIgnoredSql,
  preRestReminderMode,
} from "@/server/engine/rest-reminders";
import { resolveResultPolicySubject } from "@/server/engine/results/policy";
import {
  RESUBMITTABLE_ATTEMPT_STATES,
  attemptAdmitsResubmission,
} from "@/server/engine/results/submission";
import { taskLifecycleStateFromRow } from "@/server/engine/task-lifecycle-state";
import { notReconcileRecordedArtifact } from "@/server/artifacts/reconcile-recorded";
import { isRuntimeConnected } from "@/server/runtime/connection";
import type { Tx } from "@/server/task-state/tx";

/**
 * Which shape of "this coordinator owes a Result" the caller believes it has.
 *
 * Named by the call site rather than inferred, because the three do not share a
 * phase and `taskPhaseAcceptsResultSubmission` is only the authority for two of
 * them:
 *
 * - `ordinary_task` — a non-goal task that requires a Result in
 *   `execute`. Goal children live here too; they differ only in wording.
 * - `goal_ready` — a goal at `progress_pct = 100` sitting in `assess`, which is
 *   where a goal parent submits.
 * - `goal_needs_reassessment` — a goal at 100 knocked back to `execute` by a
 *   rejected or invalidated attempt. The helper deliberately refuses this phase, so the
 *   reminder asks for `set_task_progress(100)` before the submission. Nothing
 *   else covers the state.
 */
export type UnsubmittedResultArm = "ordinary_task" | "goal_ready" | "goal_needs_reassessment";

/** Advisory policy snapshot only; the writer repeats every guard under its own locks. */
export interface UnsubmittedResultPrecheck {
  task: typeof tasks.$inferSelect;
  memoryRepairOnly: boolean;
  runtimeIdle: boolean;
  awaiting: boolean;
}

function owesResultByPolicy(task: typeof tasks.$inferSelect): boolean {
  return !hasConversationRetention(task) && task.executionPolicy.resultRequirement === "required";
}

/**
 * Remind an idle coordinator that it owes a Result.
 *
 * Fired from `handleTaskQuiescence`, which runs on every `AgentStateChanged`
 * for the task. There is no minimum-idle threshold and no scheduler pass: an
 * idle coordinator whose workers are also idle and whose Result was never
 * submitted is the red flag itself, and every state change that can make that
 * true is already a quiescence trigger. There is no reconciliation pass:
 * an idle coordinator that already owes a Result waits for its next state
 * change; nothing polls for it.
 *
 * Every guard is re-read inside the receipt transaction under the task row
 * lock, so what the pre-checks saw is what the insert commits against.
 */
export async function maybeFireUnsubmittedResultNudge(
  db: AppDb,
  taskId: string,
  coordinator: typeof agents.$inferSelect,
  arm: UnsubmittedResultArm,
  options: QuiescenceOptions = {},
  precheck?: UnsubmittedResultPrecheck,
): Promise<boolean> {
  if (publicAgentState(coordinator) !== "idle" || coordinator.dreamingRequestedAt != null)
    return false;

  const [snapshot] = precheck
    ? [precheck]
    : await db
        .select({
          task: tasks,
          memoryRepairOnly: terminalMemoryRepairOnlySql(db, taskId),
          runtimeIdle: runtimeIdleEvidenceSql(coordinator.id),
          awaiting: sql<boolean>`exists (${db
            .select({ id: todos.id })
            .from(todos)
            .where(
              and(
                eq(todos.createdByAgentId, coordinator.id),
                inArray(todos.kind, ["question", "blocker"]),
                eq(todos.completed, false),
              ),
            )})`,
        })
        .from(tasks)
        .where(eq(tasks.id, taskId))
        .limit(1);
  const task = snapshot?.task;
  if (!task || snapshot.memoryRepairOnly || !owesResultByPolicy(task)) return false;
  if (coordinator.taskId !== task.id) return false;
  if (!(await coordinatorProvablyIdle(db, coordinator, snapshot.runtimeIdle))) return false;

  // `incomplete_todos_nudge` owns an agent with work assigned to it, and an
  // agent holding its own open question or blocker is waiting on someone else.
  if (snapshot.awaiting) return false;

  const insertedEvent = await db.transaction(async (tx) => {
    const [locked] = await tx
      .select()
      .from(tasks)
      .where(eq(tasks.id, taskId))
      .for(TASK_ROW_LOCK)
      .limit(1);
    if (
      !locked ||
      !owesResultByPolicy(locked) ||
      (await readTaskExecutionPaused(tx, { taskId, agentId: coordinator.id }))
    )
      return null;
    // Read joined guards only after acquiring the owner lock: its wait must
    // finish before READ COMMITTED establishes the guard snapshot.
    const [lockedRows] = await tx
      .select({
        state: taskStates,
        projectHasRepository: projectPresenceSql(mountedMetadataMode),
        ignoredReminder: preRestReminderIgnoredSql(taskId, preRestReminderMode(locked)),
        memoryRepairOnly: terminalMemoryRepairOnlySql(tx, taskId),
      })
      .from(taskStates)
      .innerJoin(projects, eq(projects.id, locked.projectId))
      .where(eq(taskStates.taskId, taskId))
      .limit(1);
    if (!lockedRows || lockedRows.memoryRepairOnly) return null;
    const state = taskLifecycleStateFromRow(lockedRows.state);
    if (!armMatchesTask(arm, locked, state.phase)) return null;
    if (await restOwnsIgnoredReminders(tx, locked, lockedRows.ignoredReminder)) return null;

    const binding = await readTaskBinding(tx, locked);
    const policy = resolveResultPolicySubject(locked, binding);
    if (binding.kind === "unbound" && (policy.primaryKind !== "itemless" || policy.goalParent))
      return null;
    const subject = resultSubjectFor(policy.goalParent, policy.primaryKind);
    if (subject === null) return null;

    const [agent] = await tx
      .select()
      .from(agents)
      .where(eq(agents.id, coordinator.id))
      .for("update")
      .limit(1);
    if (!agent || agent.taskId !== taskId) return null;
    // All plain guards share one fresh statement under the existing owner locks.
    // Pending input has priority over synthetic reminders, including claimed rows.
    const [guards] = await tx
      .select({
        runtimeIdle: runtimeIdleEvidenceSql(agent.id),
        queued: sql<boolean>`exists (${tx.select({ id: pendingAgentInputs.id }).from(pendingAgentInputs).where(eq(pendingAgentInputs.targetAgentId, agent.id))})`,
        openTodo: sql<boolean>`exists (${tx
          .select({ id: todos.id })
          .from(todos)
          .where(and(eq(todos.targetAgentId, agent.id), eq(todos.completed, false)))})`,
        runningValidation: sql<boolean>`exists (${tx
          .select({ id: validations.id })
          .from(validations)
          .where(and(eq(validations.taskId, taskId), eq(validations.status, "running")))})`,
      })
      .from(sql`(select 1) as guards`);
    if (!guards || !(await coordinatorProvablyIdle(tx, agent, guards.runtimeIdle))) return null;
    if (guards.queued || guards.openTodo || guards.runningValidation) return null;

    if (await taskWorkersEngaged(tx, { taskId, coordinatorAgentId: agent.id })) return null;
    if (locked.kind === "goal" && (await goalHasLiveChild(tx, locked.projectId, taskId))) {
      return null;
    }

    // Submission's own gate. Anything open here and `submit_result` would
    // refuse, so asking for one would be asking for a refusal. An owner-wait
    // finding is not something the coordinator can move, and one it still owes
    // a decision on belongs to `maybeFireUnaddressedValidationFindingsNudge`.
    if ((await pendingDecisionsForKind(tx, { taskId, kind: "result" })).length > 0) return null;
    if ((await findingsAwaitingCoordinatorDecision(tx, { taskId, kind: "result" })).length > 0) {
      return null;
    }

    const owed = await owedResult(tx, taskId, state.cycle);
    if (owed === null) return null;

    // The same predicate `freezeResultRepositoryEvidence` refuses on. A
    // coordinator with nothing committed on its branch cannot build a
    // repository primary, so there is no submission to ask for. An `itemless`
    // primary skips the freeze and has no such precondition.
    let recordedCommitsSinceAttempt = 0;
    if (subject !== "itemless") {
      if (!agent.branchName) return null;
      if (
        !(await hasCoordinatorCommitEvidence(tx, {
          taskId,
          agentId: agent.id,
          branch: agent.branchName,
        }))
      ) {
        return null;
      }
      recordedCommitsSinceAttempt = await countCommitsSince(
        tx,
        taskId,
        agent.id,
        agent.branchName,
        owed.since,
      );
    }

    const lastNudge = await newestNudgeAt(tx, taskId);
    if (lastNudge && Date.now() - lastNudge.getTime() < UNSUBMITTED_RESULT_NUDGE_THROTTLE_MS) {
      return null;
    }

    const ci =
      subject === "itemless" || owed.attemptId === null
        ? null
        : await failingCi(tx, taskId, owed.attemptId, binding);
    const nudgeText = formatUnsubmittedResultNudge({
      subject,
      projectHasRepository: lockedRows.projectHasRepository,
      reason: reasonFor(arm, owed.attemptState),
      recordedCommitsSinceAttempt,
      failingChecks: ci?.failingChecks,
      firstCiError: ci?.firstError,
    });

    const dedupeKey = `unsubmitted-result-nudge:${String(state.cycle)}:${ulid()}`;
    const [event] = await tx
      .insert(events)
      .values({
        id: taskEventIdSql(taskId),
        taskId,
        agentId: agent.id,
        eventType: "SystemInput",
        source: "system",
        dedupeKey,
        payload: { type: "SystemInput", kind: "unsubmitted_result_nudge", text: nudgeText },
      })
      .returning();
    if (!event) return null;

    // The durable row is the point. A coordinator that disconnects or starts a
    // turn between this commit and the send still reads the reminder off the
    // drain, so the throttle record and the delivered text cannot diverge. The
    // event is written here rather than through `insertPendingAgentInput`'s
    // `emit` variant because that variant writes an undeduped transcript row,
    // and the throttle needs the dedupe key on the event.
    const pendingInputId = ulid();
    const queued = await insertPendingAgentInput(
      tx,
      {
        id: pendingInputId,
        taskId,
        targetAgentId: agent.id,
        payload: nudgeText,
        kind: "unsubmitted_result_nudge",
        triggeringEventId: event.id,
        notificationId: event.id,
      },
      { coveredByEventId: event.id },
      { reserveForOwner: true },
    );
    return {
      event,
      nudgeText,
      pendingInputId,
      executionGeneration: agent.executionGeneration,
      reservation: queued.reservation,
    };
  });
  if (!insertedEvent) return false;

  // The full post-commit tail, not a bare UI publish: `eventToUserSignals` maps
  // every `SystemInput` to `taskChanged`, and a consumer watching task signals
  // rather than the event stream would otherwise hold a stale transcript until
  // some unrelated mutation landed.
  await publishInsertedTaskEvent(db, insertedEvent.event);

  try {
    await deliverOrQueueToAgent(db, {
      taskId,
      targetAgentId: coordinator.id,
      payload: insertedEvent.nudgeText,
      interruptAfterInput: false,
      kind: "unsubmitted_result_nudge",
      recordSystemInput: false,
      triggeringEventId: insertedEvent.event.id,
      pendingInputId: insertedEvent.pendingInputId,
      reservedNotificationId: insertedEvent.event.id,
      reservation: insertedEvent.reservation,
      // Arm 2 delivers into `assess`. Without this the shared choke point runs
      // `resumeTaskFromReviewInTransaction` and drops the goal back to
      // `execute`, where `submit_result` refuses the very call this asks for.
      // The nudge observes; it never owns a lifecycle edge.
      assessmentOwnershipPrepared: true,
      expectedExecutionGeneration: insertedEvent.executionGeneration,
      dispatchFence: planningNudgeDispatchFence(db, taskId, "unsubmitted_result_nudge"),
    });
  } catch (err) {
    if (options.propagateErrors) throw err;
    console.warn(
      `[quiescence] unsubmitted-result nudge to coordinator ${String(coordinator.id)}:`,
      err,
    );
    // The pending row survives the failure, so the drain still delivers it.
  }
  // The reminder is recorded and owned by the outbox either way, so the caller
  // hears "spoken" whether the send went out live or waits for the drain.
  return true;
}

/**
 * Idle by the agent-facing state, with proof. A coordinator the idle timeout
 * stopped (`publicAgentState` maps it to `idle`) proves it with the idle
 * instant frozen in its exact TTL stop; delivery then queues the reminder and
 * wakes it. A live one needs a connected runtime whose own last word was Idle:
 * `agents.state` can read `idle` without the runtime ever having reported it,
 * because plan release, the reject path and blocker resolution force-write the
 * column to reach the live-send branch of `deliverOrQueueToAgent`. Only the
 * proof matters here; no elapsed-idle threshold gets in through the side door.
 */
export async function coordinatorProvablyIdle(
  db: AppDb | Tx,
  agent: typeof agents.$inferSelect,
  runtimeIdle?: boolean,
): Promise<boolean> {
  if (publicAgentState(agent) !== "idle" || agent.dreamingRequestedAt != null) return false;
  if (isReversibleIdleRest(agent)) return (await restedIdleSince(db, agent)) !== null;
  const rid = agent.runtimeId;
  if (!rid || !isRuntimeConnected(rid)) return false;
  return runtimeIdle ?? (await latestRuntimeIdleSince(db, agent.id)).idle;
}

function resultSubjectFor(
  goalParent: boolean,
  primaryKind: string,
): UnsubmittedResultSubject | null {
  if (goalParent) return "goal";
  if (primaryKind === "goal_child") return "goal_child";
  if (primaryKind === "repository") return "repository";
  if (primaryKind === "itemless") return "itemless";
  return null;
}

/** `attemptState` is the newest attempt's state, null when none was submitted this cycle. */
function reasonFor(
  arm: UnsubmittedResultArm,
  attemptState: OwedAttemptState | null,
): UnsubmittedResultReason {
  if (arm === "goal_ready") return "goal_reached_unsubmitted";
  if (arm === "goal_needs_reassessment") {
    return attemptState === "invalidated" ? "goal_invalidated" : "goal_needs_reassessment";
  }
  if (attemptState === null) return "never_submitted";
  return attemptState === "invalidated" ? "invalidated" : "changes_requested";
}

function armMatchesTask(
  arm: UnsubmittedResultArm,
  task: typeof tasks.$inferSelect,
  phase: string,
): boolean {
  if (arm === "ordinary_task") {
    return task.kind !== "goal" && phase === "execute";
  }
  if ((task.progressPct ?? 0) < 100 || task.kind !== "goal") return false;
  return arm === "goal_ready" ? phase === "assess" : phase === "execute";
}

async function goalHasLiveChild(tx: Tx, projectId: string, goalTaskId: string): Promise<boolean> {
  const loadBlockers = loadGoalCompletionBlockers;
  return (await loadBlockers(tx, projectId, goalTaskId)).some((blocker) => blocker.isChild);
}

type OwedAttemptState = (typeof RESUBMITTABLE_ATTEMPT_STATES)[number];

/**
 * Whether a Result is owed for the current cycle, and since when.
 *
 * Attempt state only. A ref that moved off a frozen head is already turned into
 * `invalidated` by `invalidateChangedFrozenResultInputs`, which this read then
 * sees, so nothing here compares an artifact sha to a frozen one.
 */
async function owedResult(
  tx: Tx,
  taskId: string,
  cycle: number,
): Promise<{
  attemptId: string | null;
  attemptState: OwedAttemptState | null;
  since: Date | null;
} | null> {
  const [result] = await tx
    .select({ id: taskResults.id })
    .from(taskResults)
    .where(and(eq(taskResults.taskId, taskId), eq(taskResults.cycle, cycle)))
    .limit(1);
  if (!result) return { attemptId: null, attemptState: null, since: null };
  const [newest] = await tx
    .select({
      id: resultAttempts.id,
      state: resultAttempts.state,
      submittedAt: resultAttempts.submittedAt,
    })
    .from(resultAttempts)
    .where(and(eq(resultAttempts.resultId, result.id), eq(resultAttempts.cycle, cycle)))
    .orderBy(desc(resultAttempts.attemptNumber))
    .limit(1);
  if (!newest) return { attemptId: null, attemptState: null, since: null };
  if (!attemptAdmitsResubmission(newest.state)) return null;
  return {
    attemptId: newest.id,
    attemptState: newest.state,
    since: newest.submittedAt,
  };
}

/** Commit ARTIFACTS on the coordinator's branch. Never described as a head. */
async function countCommitsSince(
  tx: Tx,
  taskId: string,
  agentId: number,
  branch: string,
  since: Date | null,
): Promise<number> {
  const rows = await tx
    .select({ id: artifacts.id })
    .from(artifacts)
    .where(
      and(
        eq(artifacts.taskId, taskId),
        eq(artifacts.agentId, agentId),
        eq(artifacts.type, "commit"),
        sql`${artifacts.refData}->>'branch' = ${branch}`,
        since === null ? undefined : sql`${artifacts.createdAt} > ${since}`,
        since === null ? undefined : notReconcileRecordedArtifact(),
      ),
    );
  return rows.length;
}

async function newestNudgeAt(tx: Tx, taskId: string): Promise<Date | null> {
  const [prior] = await tx
    .select({ createdAt: events.createdAt })
    .from(events)
    .where(
      and(
        eq(events.taskId, taskId),
        eq(events.eventType, "SystemInput"),
        sql`${events.payload}->>'kind' = 'unsubmitted_result_nudge'`,
      ),
    )
    .orderBy(desc(events.id))
    .limit(1);
  return prior?.createdAt ?? null;
}

/**
 * Failing checks off the newest PR artifact, when it still derives a failure.
 *
 * The artifact decides whether to mention CI at all, since a follow-up webhook
 * can clear it, and its current refData names the failing checks
 * (`failingCheckNames`). A failure that is only a merge conflict names none.
 */
async function failingCi(
  tx: Tx,
  taskId: string,
  attemptId: string,
  binding: Awaited<ReturnType<typeof readTaskBinding>>,
): Promise<{ failingChecks: readonly string[]; firstError: string | undefined } | null> {
  if (binding.kind === "unbound") return null;
  const [publication] =
    binding.kind === "pinned"
      ? await tx
          .select()
          .from(resultAttemptPublications)
          .where(
            and(
              eq(resultAttemptPublications.attemptId, attemptId),
              eq(resultAttemptPublications.taskId, taskId),
              eq(resultAttemptPublications.projectId, binding.ref.projectId),
              eq(resultAttemptPublications.provider, binding.verifiedOwner.provider),
              eq(resultAttemptPublications.baseBranch, binding.baseBranch),
            ),
          )
      : [];
  if (binding.kind === "pinned" && !publication) return null;
  const [pr] = await tx
    .select({ refData: artifacts.refData, prNumber: artifacts.prNumber, prUrl: artifacts.prUrl })
    .from(artifacts)
    .where(
      and(
        eq(artifacts.taskId, taskId),
        eq(artifacts.type, "pr"),
        publication
          ? and(
              eq(artifacts.prNumber, publication.providerPullRequestNumber),
              eq(artifacts.prUrl, publication.providerPullRequestUrl),
            )
          : undefined,
      ),
    )
    .orderBy(desc(artifacts.createdAt), desc(artifacts.id))
    .limit(1);
  if (!pr) return null;
  if (
    binding.kind === "pinned" &&
    (!publication ||
      !matchesTaskPr(binding, pr) ||
      publication.providerPullRequestId !== pr.refData.providerId ||
      publication.submittedHeadSha !== pr.refData.headSha)
  )
    return null;
  const ci = deriveCiState(pr.refData);
  if (!ci.hasFailure) return null;
  const failingChecks = publication
    ? failingCiCheckNames(pr.refData)
    : await failingCheckNames(tx, taskId, pr.refData);
  return { failingChecks, firstError: ci.errorLines[0] };
}
