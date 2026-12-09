import { readTaskExecutionPaused } from "@/server/task-state/pause-policy";
import type { PendingInputDispatchFence } from "./delivery";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { and, inArray, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { events, tasks, taskStates, type NudgeIdleBinding } from "@/server/db/schema";
import type { AppDbOrTx, SessionAuthority } from "@/server/runtime/session-authority";

/** Planning permits consultation and cleanup, not execution-completion reminders. */
export const EXECUTION_NUDGE_KINDS = new Set<string>([
  "incomplete_todos_nudge",
  "worker_work_unintegrated_nudge",
  "long_idle_workers_nudge",
  "workers_idle_unstopped_nudge",
  "unsubmitted_result_nudge",
  "ci_failure_unfixed_nudge",
  "goal_idle_nudge",
  "goal_pending_decision_nudge",
  "result_validation_findings_nudge",
  "result_accept_workers_unstopped_nudge",
  "result_accept_work_unintegrated_nudge",
  "result_accept_goal_children_nudge",
]);

/**
 * Reminders whose queued `pending_agent_inputs` row is covered by a SystemInput
 * event of the same kind. The drain re-reads that event and drops the row
 * terminally when its phase no longer admits the kind, e.g. a reminder queued
 * in `assess` that drains after `request_replanning` moved the task to `plan`.
 * `incomplete_todos_nudge` stays out: its consultation exemption is not
 * recorded on the event.
 */
export const DEFERRED_PHASE_CHECKED_NUDGE_KINDS = new Set<string>([
  "long_idle_workers_nudge",
  "unsubmitted_result_nudge",
  "ci_failure_unfixed_nudge",
]);

/**
 * Eligibility options for a nudge whose subject decides which side of the
 * consultation/execution line it falls on.
 */
export interface NudgePhaseOptions {
  assessMode?: (typeof taskStates.$inferSelect)["assessMode"];
  /**
   * Every open todo behind this nudge is a consultation one — an unanswered
   * question or an open blocker. Planning permits consultation, and only the
   * owning agent can clear such a todo: holding the reminder parks the agent
   * with nothing left to move it.
   */
  consultationOnly?: boolean;
  /**
   * The task returned to planning through `request_replanning`. Its worktree
   * holds execution edits the coordinator was told to keep, so a nudge that
   * reads a dirty tree as a pre-approval violation is reading work.
   */
  afterReplanning?: boolean;
  /**
   * The plan is held for a user approval. `setRequirePlanApproval` writes this
   * flag without moving the task out of `plan`, so a dispatch that read it
   * earlier has to prove it still holds. Omitted leaves it unchecked.
   *
   * Validation is deliberately not a gate here: plan submission is what opens
   * a validation round, so a task waiting on one has already submitted.
   */
  awaitingPlanApproval?: boolean;
  /**
   * The task's Run dev server flag. `setRunDevServer` writes it without a phase
   * change, so a preview reminder claimed earlier has to prove it still holds.
   * Omitted leaves it unchecked.
   */
  runDevServer?: boolean;
}

export function nudgePhaseAllows(kind: string, phase: string, opts?: NudgePhaseOptions): boolean {
  // A closed task owes no reminder: closure purged its inputs and dispatch never claims them.
  if (phase === "closed") return false;
  if (kind === "pre_plan_changes_nudge") {
    if (phase !== "plan" || opts?.afterReplanning === true) return false;
    return opts?.awaitingPlanApproval !== false;
  }
  if (kind === "run_dev_server_nudge") return phase === "assess" && opts?.runDevServer !== false;
  if (kind === "incomplete_todos_nudge") {
    if (phase === "assess" && opts?.assessMode === "dormant") return false;
    if (opts?.consultationOnly === true) return true;
  }
  return phase !== "plan" || !EXECUTION_NUDGE_KINDS.has(kind);
}

/**
 * The agent still rests on the Idle a bound reminder answers. A later turn,
 * exit or respawn means the agent moved on and the reminder is moot.
 */
export function nudgeIdleIsCurrent(
  agent: {
    executionGeneration: number;
    turnIncarnationId: string | null;
    observedState: string | null;
    observedIncarnationId: string | null;
    observedTurnEpoch: number | null;
  },
  idle: NudgeIdleBinding,
): boolean {
  return (
    agent.observedState === "idle" &&
    agent.executionGeneration === idle.executionGeneration &&
    agent.turnIncarnationId === idle.spawnIncarnationId &&
    agent.observedIncarnationId === idle.spawnIncarnationId &&
    agent.observedTurnEpoch === idle.turnEpoch
  );
}

/** Phase plus replanning history, read together so two gates cannot disagree. */
export interface NudgePhaseFacts {
  phase: string;
  assessMode: (typeof taskStates.$inferSelect)["assessMode"];
  afterReplanning: boolean;
  /** The plan is held for a user approval. */
  awaitingPlanApproval: boolean;
  runDevServer: boolean;
}

/**
 * Takes the task row under `FOR NO KEY UPDATE` and answers both facts eligibility
 * needs. The replanning probe has no index carrying `eventType`;
 * `events_lifecycle_kind_task_event_uidx` serves the two equality columns and
 * the type filters over one task's lifecycle chain.
 */
export async function readNudgePhaseFacts(
  tx: AppDbOrTx,
  taskId: string,
): Promise<NudgePhaseFacts | null> {
  const [state] = await tx
    .select({
      phase: taskStates.phase,
      assessMode: taskStates.assessMode,
      requirePlanApproval: tasks.requirePlanApproval,
      runDevServer: tasks.runDevServer,
    })
    .from(tasks)
    .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .where(eq(tasks.id, taskId))
    .for(TASK_ROW_LOCK)
    .limit(1);
  if (!state) return null;
  const [replanned] = await tx
    .select({ id: events.id })
    .from(events)
    .where(
      and(
        eq(events.lifecycleSubjectKind, "task"),
        eq(events.lifecycleTaskId, taskId),
        inArray(events.eventType, ["TaskReplanningRequested", "TaskFollowupPlanningRequested"]),
      ),
    )
    .limit(1);
  return {
    phase: state.phase,
    assessMode: state.assessMode,
    afterReplanning: replanned !== undefined,
    awaitingPlanApproval: state.requirePlanApproval,
    runDevServer: state.runDevServer,
  };
}

/** Keep the last phase check and synchronous socket send on the same side of replanning. */
export function planningNudgeDispatchFence(
  db: AppDb,
  taskId: string,
  kind: string,
  authority?: SessionAuthority,
  opts?: NudgePhaseOptions,
  /**
   * Durable evidence this dispatch owes, written in the fence's own
   * transaction. It commits with an accepted send and rolls back with a
   * refused one, so an agent cannot receive an input the journal never saw.
   * Returning false refuses the dispatch.
   */
  beforeDispatch?: (tx: AppDbOrTx) => Promise<boolean>,
): PendingInputDispatchFence {
  const fence: PendingInputDispatchFence = async (dispatch, _deliveryAttemptId, writer) => {
    const send = async (tx: AppDbOrTx) => {
      const facts = await readNudgePhaseFacts(tx, taskId);
      if (await readTaskExecutionPaused(tx, { taskId })) return false;
      if (!facts) return false;
      if (
        !nudgePhaseAllows(kind, facts.phase, {
          ...opts,
          assessMode: facts.assessMode,
          afterReplanning: facts.afterReplanning,
          awaitingPlanApproval: facts.awaitingPlanApproval,
          runDevServer: facts.runDevServer,
        })
      )
        return false;
      if (beforeDispatch && !(await beforeDispatch(tx))) return false;
      dispatch();
      return true;
    };
    const sent = writer
      ? await send(writer)
      : authority
        ? await authority.runFenced(db, send)
        : await db.transaction(send);
    if (sent !== true) throw new Error("Nudge is no longer eligible for the current task phase");
  };
  return fence;
}
