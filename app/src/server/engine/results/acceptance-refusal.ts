import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  events,
  pendingAgentInputs,
  resultAttempts,
  taskStates,
  tasks,
  type PendingAgentInputKind,
} from "@/server/db/schema";
import {
  resultAcceptanceRefusalReason,
  resultAcceptanceRefusalWarning,
  type ResultAcceptanceRefusalCause,
  type ResultAcceptanceRefusalDisposition,
} from "@/lib/result-acceptance-refusal";
import { runInBackground } from "@/server/engine/background";
import { getCoordinatorAgentForTask } from "@/server/engine/coordinator";
import { deliverOrQueueToAgent } from "@/server/engine/delivery";
import { insertTaskEventRowIfAbsent, publishInsertedTaskEvent } from "@/server/engine/events";
import { loadGoalCompletionBlockers } from "@/server/engine/goal-blockers";
import {
  formatResultAcceptGoalChildrenNudge,
  formatResultAcceptWorkersUnstoppedNudge,
  formatResultAcceptWorkUnintegratedNudge,
} from "@/server/engine/messages";
import { insertPendingAgentInput } from "@/server/engine/pending-input-insert";
import {
  assessModeAdmitsResultDecision,
  readDeliverableReviewOwnerId,
} from "@/server/engine/task-owner-state";
import { outsideCommitCollector } from "@/server/task-state/effects/deferred-dispatch";
import { lockTaskCardRow, recordTaskCardUpsert } from "@/server/task-state/card-publication";
import { browserCommandContext } from "@/server/task-state/browser-command-context";
import { CommandWarningRefusedError } from "@/server/task-state/command-refused-error";
import type { Tx } from "@/server/task-state/tx";
import { ResultAcceptanceRefusedError } from "./acceptance-refusal-error";
import { listLiveUnstoppedTaskWorkers, loadWorkerIntegrationGap } from "./assessment-safety";
import {
  flushFrozenResultInvalidationPostcommit,
  invalidateChangedFrozenResultInputs,
  type FrozenResultInvalidationPostcommitCollector,
} from "./invalidation";

export interface ResultAcceptanceRefusalOutcome {
  cause: ResultAcceptanceRefusalCause;
  disposition: ResultAcceptanceRefusalDisposition;
}

type NudgeCause = "workers_unstopped" | "work_unintegrated" | "goal_children_open";

const NUDGE_KIND: Record<NudgeCause, PendingAgentInputKind> = {
  workers_unstopped: "result_accept_workers_unstopped_nudge",
  work_unintegrated: "result_accept_work_unintegrated_nudge",
  goal_children_open: "result_accept_goal_children_nudge",
};

/** Test seam: runs as the handler starts, after the accept transaction rolled back. */
export const resultAcceptanceRefusalTestHooks: {
  beforeHandle?: (error: ResultAcceptanceRefusedError) => Promise<void>;
} = {};

/**
 * Turn a member's refused Result acceptance into what fixes it, after the
 * accept transaction rolled back: a nudge to the coordinator (or goalie), an
 * invalidation of a stale attempt, or nothing when only time fixes it.
 *
 * `nudgeIdentity` names one press. Its receipt makes a replay of the same press
 * answer with the recorded outcome; a new press acts again, and a nudge still
 * undelivered for the same attempt and cause is not duplicated. Never throws:
 * a failure answers `unconfirmed`.
 */
export async function handleResultAcceptanceRefusal(
  db: AppDb,
  error: ResultAcceptanceRefusedError,
  input: { nudgeIdentity: string },
): Promise<ResultAcceptanceRefusalOutcome> {
  try {
    // The refused command's collector and browser context must not own this
    // work: it commits on its own, after that command rolled back.
    return await browserCommandContext.exit(() =>
      outsideCommitCollector(async () => {
        await resultAcceptanceRefusalTestHooks.beforeHandle?.(error);
        return await handleRefusal(db, error, input.nudgeIdentity);
      }),
    );
  } catch (err) {
    console.warn(
      `[result-acceptance] refusal handling for attempt ${error.attemptId} failed:`,
      err,
    );
    return { cause: error.refusalCause, disposition: "unconfirmed" };
  }
}

async function handleRefusal(
  db: AppDb,
  error: ResultAcceptanceRefusedError,
  nudgeIdentity: string,
): Promise<ResultAcceptanceRefusalOutcome> {
  const cause = error.refusalCause;
  switch (cause) {
    case "worker_review_running":
      return { cause, disposition: "wait" };
    case "snapshot_stale":
    case "inputs_changed":
      return invalidateRefusedAttempt(db, error, cause);
    case "workers_unstopped":
    case "work_unintegrated":
    case "goal_children_open":
      return nudgeForRefusal(db, error, cause, nudgeIdentity);
  }
}

/** True when `attemptId` still owns the Result decision; call under the task-state lock. */
async function lockedDecisionOwnerHolds(
  tx: Tx,
  taskId: string,
  attemptId: string,
): Promise<{ cycle: number } | null> {
  const [state] = await tx
    .select({ phase: taskStates.phase, cycle: taskStates.cycle, assessMode: taskStates.assessMode })
    .from(taskStates)
    .where(eq(taskStates.taskId, taskId))
    .for("update")
    .limit(1);
  if (
    state?.phase !== "assess" ||
    !(await assessModeAdmitsResultDecision(tx, taskId, state.assessMode)) ||
    (await readDeliverableReviewOwnerId(tx, taskId, state.cycle)) !== attemptId
  )
    return null;
  return { cycle: state.cycle };
}

async function invalidateRefusedAttempt(
  db: AppDb,
  error: ResultAcceptanceRefusedError,
  cause: "snapshot_stale" | "inputs_changed",
): Promise<ResultAcceptanceRefusalOutcome> {
  // The invalidation and its coordinator notice commit before the warning; the
  // notice's publication and runtime delivery run detached from the reply.
  const postcommit: FrozenResultInvalidationPostcommitCollector = [];
  const invalidated = await db.transaction((tx) =>
    invalidateChangedFrozenResultInputs(tx, {
      taskId: error.taskId,
      attemptId: error.attemptId,
      postcommit,
    }),
  );
  if (invalidated) {
    runInBackground(`result acceptance refusal invalidation ${error.attemptId}`, () =>
      flushFrozenResultInvalidationPostcommit(db, postcommit),
    );
    return { cause, disposition: "invalidated" };
  }
  const owns = await db.transaction((tx) =>
    lockedDecisionOwnerHolds(tx, error.taskId, error.attemptId),
  );
  return { cause, disposition: owns ? "cleared" : "not_current" };
}

interface CommittedNudge {
  coordinatorId: number;
  executionGeneration: number;
  kind: PendingAgentInputKind;
  text: string;
  event: typeof events.$inferSelect;
  pendingInputId: string;
  notificationId: string;
}

async function nudgeForRefusal(
  db: AppDb,
  error: ResultAcceptanceRefusedError,
  cause: NudgeCause,
  nudgeIdentity: string,
): Promise<ResultAcceptanceRefusalOutcome> {
  const { taskId, attemptId } = error;
  const [task] = await db
    .select({ projectId: tasks.projectId })
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .limit(1);
  if (!task) return { cause, disposition: "not_current" };
  const receiptKey = `result-accept-refused:${attemptId}:${nudgeIdentity}`;
  const { outcome, nudge } = await db.transaction(async (tx) => {
    const card = { projectId: task.projectId, taskId, writerKind: "task" as const };
    await lockTaskCardRow(tx, card);
    const [receipt] = await tx
      .select({ payload: events.payload })
      .from(events)
      .where(and(eq(events.taskId, taskId), eq(events.dedupeKey, receiptKey)))
      .limit(1);
    if (receipt?.payload.type === "ResultAcceptanceRefusalRecorded") {
      return {
        outcome: { ...receipt.payload.refusal },
        nudge: null,
      };
    }
    const decided = await decideNudge(tx, { taskId, attemptId, cause, receiptKey, card });
    await insertTaskEventRowIfAbsent(tx, {
      taskId,
      agentId: null,
      dedupeKey: receiptKey,
      source: "system",
      eventType: "ResultAcceptanceRefusalRecorded",
      payload: {
        type: "ResultAcceptanceRefusalRecorded",
        attemptId,
        refusal: decided.outcome,
      },
    });
    return decided;
  });
  if (nudge) {
    runInBackground(`result acceptance refusal nudge ${nudge.event.id}`, () =>
      publishAndDeliverNudge(db, taskId, nudge),
    );
  }
  return outcome;
}

async function decideNudge(
  tx: Tx,
  input: {
    taskId: string;
    attemptId: string;
    cause: NudgeCause;
    receiptKey: string;
    card: { projectId: string; taskId: string; writerKind: "task" };
  },
): Promise<{ outcome: ResultAcceptanceRefusalOutcome; nudge: CommittedNudge | null }> {
  const { taskId, attemptId, cause } = input;
  const answer = (
    disposition: ResultAcceptanceRefusalDisposition,
    answeredCause: ResultAcceptanceRefusalCause = cause,
  ) => ({ outcome: { cause: answeredCause, disposition }, nudge: null });
  const owner = await lockedDecisionOwnerHolds(tx, taskId, attemptId);
  if (!owner) return answer("not_current");
  const expected = await getCoordinatorAgentForTask(tx, taskId);
  if (!expected) return answer("not_current");
  const [coordinator] = await tx
    .select()
    .from(agents)
    .where(and(eq(agents.id, expected.id), eq(agents.taskId, taskId)))
    .for("update")
    .limit(1);
  if (!coordinator) return answer("not_current");
  const [attempt] = await tx
    .select({ coordinatorAgentId: resultAttempts.coordinatorAgentId })
    .from(resultAttempts)
    .where(eq(resultAttempts.id, attemptId))
    .limit(1);
  const gateCoordinatorId = attempt?.coordinatorAgentId ?? coordinator.id;

  // The wording is built from rows read under these locks; a blocker that
  // cleared since the refusal is reported as cleared, not nudged about.
  let text: string;
  switch (cause) {
    case "workers_unstopped": {
      const workers = await listLiveUnstoppedTaskWorkers(tx, taskId, gateCoordinatorId);
      if (workers.length === 0) return answer("cleared");
      const stoppable = workers.filter((worker) => worker.phase !== "shutting_down");
      if (stoppable.length === 0) return answer("wait", "workers_exiting");
      text = formatResultAcceptWorkersUnstoppedNudge({
        stoppable: stoppable.map((worker) => ({
          wireName: worker.wireName,
          working: worker.phase === "working",
        })),
        exiting: workers
          .filter((worker) => worker.phase === "shutting_down")
          .map((worker) => worker.wireName),
      });
      break;
    }
    case "work_unintegrated": {
      const gap = await loadWorkerIntegrationGap(tx, taskId, gateCoordinatorId);
      if (!gap) return answer("cleared");
      text = formatResultAcceptWorkUnintegratedNudge({
        count: gap.count,
        oldestSha: gap.oldestSha,
      });
      break;
    }
    case "goal_children_open": {
      const blockers = await loadGoalCompletionBlockers(tx, input.card.projectId, taskId);
      if (blockers.length === 0) return answer("cleared");
      text = formatResultAcceptGoalChildrenNudge(blockers.map((blocker) => blocker.number));
      break;
    }
  }

  const kind = NUDGE_KIND[cause];
  const [undelivered] = await tx
    .select({ id: pendingAgentInputs.id })
    .from(pendingAgentInputs)
    .where(
      and(
        eq(pendingAgentInputs.taskId, taskId),
        eq(pendingAgentInputs.targetAgentId, coordinator.id),
        eq(pendingAgentInputs.kind, kind),
        eq(pendingAgentInputs.refId, attemptId),
      ),
    )
    .limit(1);
  if (undelivered) return answer("already_notified");

  const notificationId = `result-accept-nudge:${input.receiptKey}`;
  const inserted = await insertTaskEventRowIfAbsent(tx, {
    taskId,
    agentId: coordinator.id,
    dedupeKey: notificationId,
    source: "system",
    eventType: "SystemInput",
    // The detached tail after commit owns the publication.
    publication: "caller",
    payload: { type: "SystemInput", kind, text },
  });
  if (!inserted.row) return answer("already_notified");
  const pendingInputId = ulid();
  await insertPendingAgentInput(
    tx,
    {
      id: pendingInputId,
      taskId,
      targetAgentId: coordinator.id,
      payload: text,
      kind,
      refId: attemptId,
      triggeringEventId: inserted.row.id,
      notificationId,
      dispatchGuard: {
        kind: "result_acceptance_refusal",
        cycle: owner.cycle,
        attemptId,
      },
    },
    // The SystemInput above, in this transaction, is the transcript row.
    { coveredByEventId: inserted.row.id },
  );
  await recordTaskCardUpsert(tx, input.card);
  return {
    outcome: { cause, disposition: "nudged" },
    nudge: {
      coordinatorId: coordinator.id,
      executionGeneration: coordinator.executionGeneration,
      kind,
      text,
      event: inserted.row,
      pendingInputId,
      notificationId,
    },
  };
}

async function publishAndDeliverNudge(
  db: AppDb,
  taskId: string,
  nudge: CommittedNudge,
): Promise<void> {
  await publishInsertedTaskEvent(db, nudge.event);
  // The committed pending row is the durable copy; a failed send leaves it to
  // the pending-input drain.
  await deliverOrQueueToAgent(db, {
    taskId,
    targetAgentId: nudge.coordinatorId,
    payload: nudge.text,
    interruptAfterInput: false,
    kind: nudge.kind,
    recordSystemInput: false,
    triggeringEventId: nudge.event.id,
    pendingInputId: nudge.pendingInputId,
    reservedNotificationId: nudge.notificationId,
    assessmentOwnershipPrepared: true,
    expectedExecutionGeneration: nudge.executionGeneration,
  });
}

/**
 * Run a member acceptance; a refusal the coordinator can fix becomes its nudge
 * plus a browser warning naming what happened.
 */
export async function rethrowResultAcceptanceRefusalAsWarning<T>(
  db: AppDb,
  nudgeIdentity: string,
  accept: () => Promise<T>,
): Promise<T> {
  try {
    return await accept();
  } catch (error) {
    if (!(error instanceof ResultAcceptanceRefusedError)) throw error;
    const outcome = await handleResultAcceptanceRefusal(db, error, { nudgeIdentity });
    throw new CommandWarningRefusedError(
      resultAcceptanceRefusalWarning(outcome.cause, outcome.disposition),
      { cause: error },
    );
  }
}

/**
 * The Slack refusal reason for a refused Result acceptance press, after its
 * nudge or invalidation ran. One press is one occurrence: a redelivery of it
 * replays the receipt, a second press acts again.
 */
export async function slackResultAcceptanceRefusalReason(
  db: AppDb,
  error: ResultAcceptanceRefusedError,
  occurrence: { accountId: string; provider: string; occurrenceId: string },
): Promise<string> {
  const press = createHash("sha256")
    .update(JSON.stringify([occurrence.accountId, occurrence.provider, occurrence.occurrenceId]))
    .digest("hex");
  const outcome = await handleResultAcceptanceRefusal(db, error, {
    nudgeIdentity: `slack:${press}`,
  });
  return resultAcceptanceRefusalReason(outcome.cause, outcome.disposition);
}
