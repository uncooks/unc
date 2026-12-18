import { retainedGitlabMrSql } from "./results/pinned-pr-key";
import { taskChildRouting } from "@/server/engine/child-routing";
import { isManagerTask } from "@/lib/manager-task";
import {
  admitRunDevServerNudge,
  dispatchRunDevServerNudge,
  type RunDevServerNudgeHandle,
} from "@/server/engine/quiescence-nudges";
import { assessModeAdmitsResultDecision } from "@/server/engine/task-owner-state";
import type { DueWorkOutcome } from "@/server/scheduler/due-work";
import {
  collectNotificationPublicationKeys,
  raiseNotification,
  type RaiseNotificationInput,
} from "@/server/notifications/notifications";
import { and, desc, eq, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { resultAttemptPublications, taskResults, taskStates, tasks } from "@/server/db/schema";
import { buildTaskPath } from "@/server/routing/task-url";
import { REVIEW_RELEASE_GRACE_MS } from "@/server/task-state/review-release-grace";
import { mutateTaskPresentation } from "@/server/task-state/presentation-mutation";
import { readTaskLifecycleState } from "@/server/engine/task-lifecycle-state";
import { serializeProjectionMutationInput } from "@/server/task-state/transition-input";
import { classifyTaskConsumer } from "@/lib/task-policy";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { readReviewReadiness, machineReviewReady } from "./review-readiness";

export { readReviewReadiness } from "./review-readiness";

/**
 * Notify a task's creator that it's ready for review once its Result is fully
 * checked: no live Result validation round, a published PR when publication
 * applies, and settled CI on that PR's published head.
 *
 * Gates, in order:
 *   - task must be in a Result review, live (`deliverable`) or parked on an
 *     episode returning to `assess`;
 *   - non-Manager provider conversations, goals and goalie-owned children claim `ciGreenNotifiedAt`
 *     silently and never notify;
 *   - `readReviewReadiness` (validation round, publication, CI on the published
 *     head, no-CI dwell) decides whether the notification may be raised.
 *
 * The readiness check runs once here and again inside the task-locked claim
 * transaction, so a validation round, publication or CI write committed in
 * between cannot slip past it. Returns true only for the claim winner. Push
 * delivery runs after the notification due time.
 *
 * The winning claim also commits the Run dev server reminder when the task has
 * preview on, so the coordinator gets it exactly when the review notification
 * is issued.
 */
// Routing only: even broken journal evidence must reach the locked request
// gate rather than release a notification from historical badges.
const retainedMr = sql<boolean>`EXISTS (
  SELECT FROM artifacts a
  LEFT JOIN task_results tr ON tr.task_id=a.task_id AND tr.state='open'
  LEFT JOIN result_attempt_publications rp ON rp.attempt_id=tr.current_attempt_id
  WHERE a.task_id=tasks.id AND ${retainedGitlabMrSql(sql`a`)}
    AND CASE WHEN rp.id IS NOT NULL THEN a.pr_number=rp.provider_pull_request_number
      ELSE a.id=(SELECT id FROM artifacts WHERE task_id=tasks.id AND type='pr'
        ORDER BY created_at DESC,id DESC LIMIT 1) END
)`;

const reviewNotifyTaskSelect = {
  retainedMr,
  id: tasks.id,
  kind: tasks.kind,
  workflowId: tasks.workflowId,
  executionPolicy: tasks.executionPolicy,
  parentTaskId: tasks.parentTaskId,
  goalTaskId: tasks.goalTaskId,
  userManaged: tasks.userManaged,
  requirePlanApproval: tasks.requirePlanApproval,
  ciGreenNotifiedAt: tasks.ciGreenNotifiedAt,
  createdBy: tasks.createdBy,
  title: tasks.title,
};
type ReviewNotifyTask = Pick<
  typeof tasks.$inferSelect,
  Exclude<keyof typeof reviewNotifyTaskSelect, "retainedMr">
> & { retainedMr: boolean };

export async function maybeNotifyTaskReview(
  db: AppDb,
  taskId: string,
  now: Date,
  options: { claimToken?: string; machine?: boolean } = {},
): Promise<boolean> {
  const [taskRows, state] = await Promise.all([
    db.select(reviewNotifyTaskSelect).from(tasks).where(eq(tasks.id, taskId)).limit(1),
    readTaskLifecycleState(db, taskId),
  ]);
  const task = taskRows[0];
  if (!task || state === null) return false;
  if (
    state.phase !== "assess" ||
    !(await assessModeAdmitsResultDecision(db, taskId, state.assessMode, { lock: false }))
  )
    return false;

  // A non-Manager provider conversation never fires this push, and never
  // gets the run-dev-server nudge with it. "Ready for review" is meaningless for a
  // chat thread — on a conversation it would fire on essentially every reply.
  // Claim `ciGreenNotifiedAt` the way the goal branch does, so the scheduler's
  // catch-up pass (which pre-filters `status='review' AND ciGreenNotifiedAt IS
  // NULL`) stops re-selecting the row every tick. That claim is inert TODAY —
  // nothing puts a conversation in `review` any more (the quiescence flip is
  // suppressed in review.ts) — and starts mattering once the dormancy TTL sweep
  // parks conversations there. The shared task classifier owns this gate.
  if (classifyTaskConsumer(task) !== "ordinary" && !isManagerTask(task)) {
    if (task.ciGreenNotifiedAt === null) {
      await claimReviewNotification(
        db,
        task,
        state.revision,
        state.cycle,
        now,
        undefined,
        options.claimToken,
      );
    }
    return false;
  }

  // Goal tasks and parent-routed children (goal or collab) never fire the generic
  // per-task review push: the goal progress lifecycle transaction arms the
  // reached push, and a parent-routed child's review goes to its parent
  // coordinator. Claim `ciGreenNotifiedAt` so the scheduler catch-up pass stops
  // re-selecting the row every tick; the silent claim carries no preview nudge.
  if (task.kind === "goal" || taskChildRouting(task).contentRecipient === "parent") {
    if (task.ciGreenNotifiedAt === null) {
      await claimReviewNotification(
        db,
        task,
        state.revision,
        state.cycle,
        now,
        undefined,
        options.claimToken,
      );
    }
    return false;
  }

  // Push claim: at most once per task. `ciGreenNotifiedAt` survives a
  // review→running bounce (`resumeTaskFromReview` no longer clears it), so the
  // same ready state is never re-announced. Only the caller that wins the
  // null→now flip actually sends.
  const machine = options.machine === true || task.retainedMr;
  let sentPush = false;
  if (
    task.ciGreenNotifiedAt == null &&
    (machine || (await readReviewReadiness(db, taskId, state.phaseChangedAt, now)))
  ) {
    const url = (await buildTaskPath(db, taskId)) ?? "/";
    sentPush = await claimReviewNotification(
      db,
      task,
      state.revision,
      state.cycle,
      now,
      {
        userId: task.createdBy,
        taskId,
        category: "taskReview",
        subjectRef: `review:${taskId}`,
        title: "Task ready for review",
        body: task.title,
        url,
      },
      options.claimToken,
      machine ? state.phaseChangedAt : undefined,
    );
  }

  return sentPush;
}

/** Thrown inside the claim transaction to roll it back when readiness changed. */
class ReviewNotReadyError extends Error {
  constructor(taskId: string) {
    super(`task ${taskId} is no longer ready for review notification`);
    this.name = "ReviewNotReadyError";
  }
}

class ReviewNotificationTaskBusy extends Error {}

async function claimReviewNotification(
  db: AppDb,
  task: ReviewNotifyTask,
  expectedRevision: number,
  cycle: number,
  now: Date,
  notification?: RaiseNotificationInput,
  claimToken?: string,
  machinePhase?: Date,
): Promise<boolean> {
  // Written by `onApplied`; the last applied attempt owns the committed nudge.
  const admitted: { nudge: RunDevServerNudgeHandle | null } = { nudge: null };
  try {
    const transition = await mutateTaskPresentation(
      db,
      {
        taskId: task.id,
        commandId: `review-notification:${task.id}:cycle:${String(cycle)}`,
        kind: "recompute_projections",
        ingress: "scheduler",
        expectedRevision,
        payloadHash: hashTaskStatePayload({ cycle, notification }),
        beforeTaskLock:
          claimToken || machinePhase
            ? async (tx) => {
                if (machinePhase && !(await machineReviewReady(tx, task.id, machinePhase, now)))
                  throw new ReviewNotReadyError(task.id);
                // This must precede the entity boundary's own task acquisition.
                const [owner] = await tx
                  .select({ id: tasks.id })
                  .from(tasks)
                  .where(eq(tasks.id, task.id))
                  .for(TASK_ROW_LOCK, { skipLocked: true });
                if (!owner) throw new ReviewNotificationTaskBusy();
              }
            : undefined,
        onApplied: async (tx) => {
          admitted.nudge = null;
          if (claimToken) {
            const [owner] = await tx
              .select({ token: tasks.reviewNotifyClaimToken })
              .from(tasks)
              .where(eq(tasks.id, task.id));
            if (owner?.token !== claimToken) throw new ReviewNotReadyError(task.id);
          }
          // The presentation mutation holds `tasks` and `task_states` here,
          // the same rows `openRound`, publication and CI
          // artifact writers lock. Recheck readiness against their
          // committed state before raising.
          const [locked] = await tx
            .select({
              phase: taskStates.phase,
              assessMode: taskStates.assessMode,
              cycle: taskStates.cycle,
              phaseChangedAt: taskStates.phaseChangedAt,
              retainedMr,
            })
            .from(taskStates)
            .innerJoin(tasks, eq(tasks.id, taskStates.taskId))
            .where(eq(taskStates.taskId, task.id))
            .limit(1);
          if (
            locked?.phase !== "assess" ||
            !(await assessModeAdmitsResultDecision(tx, task.id, locked.assessMode)) ||
            locked.cycle !== cycle ||
            locked.retainedMr !== task.retainedMr ||
            (notification !== undefined &&
              (machinePhase
                ? locked.phaseChangedAt.getTime() !== machinePhase.getTime()
                : !(await readReviewReadiness(tx, task.id, locked.phaseChangedAt, now))))
          ) {
            throw new ReviewNotReadyError(task.id);
          }
          if (notification) {
            collectNotificationPublicationKeys(tx, await raiseNotification(tx, notification));
            admitted.nudge = await admitRunDevServerNudge(tx, task.id);
          }
        },
      },
      serializeProjectionMutationInput({
        ownerMutations: [
          {
            ownerKind: "task",
            ownerId: null,
            expected: { ciGreenNotifiedAt: null },
            changes: { ciGreenNotifiedAt: now },
          },
        ],
        effects: [],
      }),
    );
    if (transition.replayed) return false;
    if (admitted.nudge) await dispatchRunDevServerNudge(db, admitted.nudge);
    return true;
  } catch (error) {
    if (machinePhase && error instanceof ReviewNotReadyError) return false;
    if (claimToken) throw error;
    // A competing resume, CI projection, notifier, or a readiness change seen
    // under the lock (`ReviewNotReadyError`) rolled the claim back. The caller's
    // scheduler/webhook pass is best-effort; persisted truth decides whether a
    // later pass is still eligible.
    return false;
  }
}

/** No-CI dwell is a future due time; changes to readiness facts arm another check. */
export async function runReviewNotificationJob(
  db: AppDb,
  task: Pick<typeof tasks.$inferSelect, "id" | "reviewNotifyClaimToken">,
  injectedNow?: Date,
  machine = false,
): Promise<Date | null | DueWorkOutcome> {
  if (!task.reviewNotifyClaimToken) return null;
  const now = await dueWorkTime(db, injectedNow);
  try {
    await maybeNotifyTaskReview(db, task.id, now, {
      claimToken: task.reviewNotifyClaimToken,
      machine,
    });
  } catch (error) {
    if (error instanceof ReviewNotificationTaskBusy) return { retryable: "task_owner_busy" };
    throw error;
  }
  const [current] = await db
    .select({
      retainedMr,
      notifiedAt: tasks.ciGreenNotifiedAt,
      phase: taskStates.phase,
      mode: taskStates.assessMode,
      changedAt: taskStates.phaseChangedAt,
    })
    .from(tasks)
    .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .where(eq(tasks.id, task.id));
  if (
    !current ||
    current.notifiedAt ||
    current.phase !== "assess" ||
    !(await assessModeAdmitsResultDecision(db, task.id, current.mode, { lock: false }))
  )
    return null;
  const [publication] = await db
    .select({ createdAt: resultAttemptPublications.createdAt })
    .from(resultAttemptPublications)
    .innerJoin(
      taskResults,
      and(
        eq(taskResults.taskId, task.id),
        eq(taskResults.currentAttemptId, resultAttemptPublications.attemptId),
      ),
    )
    .where(eq(resultAttemptPublications.taskId, task.id))
    .orderBy(desc(resultAttemptPublications.createdAt))
    .limit(1);
  const anchor = Math.max(current.changedAt.getTime(), publication?.createdAt.getTime() ?? 0);
  const dwell = new Date(anchor + REVIEW_RELEASE_GRACE_MS);
  if (dwell > now) return dwell;
  if (machine || current.retainedMr) return new Date(now.getTime() + REVIEW_RELEASE_GRACE_MS);
  return (await readReviewReadiness(db, task.id, current.changedAt, now))
    ? { retryable: "review_notification_no_progress" }
    : null;
}
