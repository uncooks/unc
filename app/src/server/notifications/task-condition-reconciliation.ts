import { childFailedSubjectRef } from "@/lib/notifications";
import { pendingNotificationSubjectSql } from "@/server/db/notification-keys";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { tasks, taskStates, userNotifications } from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import type { TaskEntity } from "@/lib/task-state/entity";
import type { Tx } from "@/server/task-state/tx";
import { buildTaskPath } from "@/server/routing/task-url";
import {
  assessModeAdmitsResultDecision,
  resultReviewAdmitsSql,
} from "@/server/engine/task-owner-state";
import type { DueWorkOutcome } from "@/server/scheduler/due-work";
import {
  NotificationPublicationAccumulator,
  notificationTaskDegradedSql,
  raiseNotification,
  resolveNotificationById,
  resolveNotificationSubjects,
  subjectHolds,
  type NotificationPublicationKey,
} from "./notifications";

export type TaskNotificationConditionEntity = Readonly<
  Pick<
    TaskEntity,
    "id" | "createdBy" | "title" | "degraded" | "phase" | "outcome" | "errorArchived" | "assessMode"
  > & { redNotifiedAt: Date | null }
>;

function notificationHealthIsRed(
  owner: Pick<TaskNotificationConditionEntity, "degraded" | "phase" | "outcome" | "errorArchived">,
): boolean {
  return (
    owner.degraded ||
    (owner.phase === "closed" && owner.outcome === "error" && !owner.errorArchived)
  );
}

function notificationRefsToResolve(
  owner: TaskNotificationConditionEntity,
  red: boolean,
  reviewAdmits: boolean,
): string[] {
  const refs = red ? [] : [`red:${owner.id}`, childFailedSubjectRef(owner.id)];
  if (!reviewAdmits) refs.push(`review:${owner.id}`);
  return refs;
}

/** The caller owns the task lock and supplies its complete post-image. */
export async function reconcileTaskNotificationConditions(
  tx: Tx,
  entity: TaskNotificationConditionEntity,
): Promise<NotificationPublicationKey[]> {
  const keys: NotificationPublicationKey[] = [];
  const red = notificationHealthIsRed(entity);
  if (red) {
    // eslint-disable-next-line unc/no-owner-write-outside-task-boundary -- Notification marker maintenance runs under the caller's task lock and changes no entity field.
    const claimed = await tx
      .update(tasks)
      .set({ redNotifiedAt: dbNow() })
      .where(and(eq(tasks.id, entity.id), isNull(tasks.redNotifiedAt)))
      .returning({ id: tasks.id });
    if (claimed.length) {
      const url = await buildTaskPath(tx, entity.id);
      if (url === null) throw new Error("notification task route is missing");
      keys.push(
        ...(await raiseNotification(tx, {
          userId: entity.createdBy,
          taskId: entity.id,
          category: "taskErrored",
          subjectRef: `red:${entity.id}`,
          title: "Task errored",
          body: entity.title,
          url,
        })),
      );
    }
  } else {
    if (entity.redNotifiedAt !== null) {
      // eslint-disable-next-line unc/no-owner-write-outside-task-boundary -- Notification marker maintenance runs under the caller's task lock and changes no entity field.
      await tx
        .update(tasks)
        .set({ redNotifiedAt: null })
        .where(and(eq(tasks.id, entity.id), isNotNull(tasks.redNotifiedAt)));
    }
  }
  // A Result review parked on an episode returning to `assess` keeps its notification.
  const reviewAdmits =
    entity.phase === "assess" &&
    (await assessModeAdmitsResultDecision(tx, entity.id, entity.assessMode, { lock: false }));
  keys.push(
    ...(await resolveNotificationSubjects(
      tx,
      notificationRefsToResolve(entity, red, reviewAdmits),
    )),
  );
  return keys;
}

export interface NotificationReconcileCandidate {
  taskId: string;
  cursor: string;
  notificationId: string | null;
}

function markersMatchHealth(owner: TaskNotificationConditionEntity): boolean {
  return notificationHealthIsRed(owner) === (owner.redNotifiedAt !== null);
}

// Read the notification predicate after the shared task-state modules initialize.
const conditionOwnerColumns = () => ({
  id: tasks.id,
  createdBy: tasks.createdBy,
  title: tasks.title,
  redNotifiedAt: tasks.redNotifiedAt,
  phase: taskStates.phase,
  outcome: taskStates.outcome,
  assessMode: taskStates.assessMode,
  errorArchived: sql<boolean>`${tasks.errorArchivedAt} IS NOT NULL`,
  degraded: notificationTaskDegradedSql,
  taskClaimToken: tasks.conditionCheckClaimToken,
});

function conditionOwner(db: AppDb | Tx, taskId: string) {
  return db
    .select(conditionOwnerColumns())
    .from(tasks)
    .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .where(eq(tasks.id, taskId))
    .limit(1);
}

async function taskConditionsChanged(db: AppDb, taskId: string, token?: string) {
  const review = `review:${taskId}`;
  const red = `red:${taskId}`;
  const childFailed = childFailedSubjectRef(taskId);
  const subject = pendingNotificationSubjectSql(
    userNotifications.state,
    userNotifications.subjectRef,
  );
  const pending = (ref: string) =>
    sql<boolean>`(SELECT true FROM ${userNotifications} WHERE ${subject} = ${ref} LIMIT 1) IS TRUE`;
  const [current] = await db
    .select({
      ...conditionOwnerColumns(),
      pendingRed: sql<boolean>`${pending(red)} OR ${pending(childFailed)}`,
      pendingReview: pending(review),
      reviewAdmits: sql<boolean>`${resultReviewAdmitsSql()}`,
    })
    .from(tasks)
    .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .where(
      and(
        eq(tasks.id, taskId),
        token === undefined ? undefined : eq(tasks.conditionCheckClaimToken, token),
      ),
    );
  if (!current) return false;
  return (
    !markersMatchHealth(current) ||
    (current.pendingRed && !notificationHealthIsRed(current)) ||
    (current.pendingReview && !current.reviewAdmits)
  );
}

async function notificationNeedsRepair(
  db: AppDb | Tx,
  candidate: NotificationReconcileCandidate,
  precheck = false,
) {
  if (candidate.notificationId === null) return false;
  const [row] = await db
    .select({
      subjectRef: userNotifications.subjectRef,
      userId: userNotifications.userId,
      taskId: userNotifications.taskId,
    })
    .from(userNotifications)
    .where(
      and(
        eq(userNotifications.id, candidate.notificationId),
        eq(userNotifications.taskId, candidate.taskId),
        eq(userNotifications.state, "pending"),
      ),
    )
    .limit(1);
  if (!row) return false;
  // The merge guard spans several statements. Evaluate it under the task lock.
  if (precheck && row.subjectRef.startsWith("merge-blocked:")) return true;
  return !(await subjectHolds(db, row.subjectRef, row.userId, row.taskId));
}

/** Repair one candidate under its task lock; publication belongs to the root commit. */
export async function repairTaskNotificationCandidate(
  db: AppDb,
  candidate: NotificationReconcileCandidate,
  options: { taskClaimToken?: string } = {},
): Promise<DueWorkOutcome | null> {
  const { taskClaimToken } = options;
  if (
    !(await notificationNeedsRepair(db, candidate, true)) &&
    !(await taskConditionsChanged(db, candidate.taskId, taskClaimToken))
  )
    return null;
  const keys = await db.transaction(async (tx) => {
    const publications = new NotificationPublicationAccumulator();
    const of = [tasks, taskStates];
    const [locked] = await conditionOwner(tx, candidate.taskId).for(
      TASK_ROW_LOCK,
      taskClaimToken === undefined ? { of } : { of, skipLocked: true },
    );
    if (!locked) return taskClaimToken === undefined ? [] : null;
    if (taskClaimToken !== undefined && locked.taskClaimToken !== taskClaimToken) return [];
    // A locking read that waited rechecks the latest committed versions of
    // the rows it locks: the task row (markers) and its state row (phase,
    // assess mode, outcome). The agent rows behind `degraded` keep the
    // pre-wait snapshot. Committed writers leave markers matching health, so
    // a mismatch is the only sign of a stale health read: re-read in a fresh
    // statement.
    const owner = markersMatchHealth(locked)
      ? locked
      : (await conditionOwner(tx, candidate.taskId))[0];
    if (!owner) return [];
    publications.add(await reconcileTaskNotificationConditions(tx, owner));
    if (candidate.notificationId !== null && (await notificationNeedsRepair(tx, candidate)))
      publications.add(await resolveNotificationById(tx, candidate.notificationId));
    return publications.keys();
  });
  if (keys === null) return { retryable: "task_owner_busy" };
  const publications = new NotificationPublicationAccumulator();
  publications.add(keys);
  await publications.flush(db);
  return null;
}
