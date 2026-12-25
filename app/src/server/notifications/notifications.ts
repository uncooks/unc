import { taskVisibleToUserSql } from "@/server/db/task-visibility";
import { projectAccessSql } from "@/server/db/normal-work-authority";
import { externalAcceptanceFindingGuard } from "@/server/engine/results/provider-merge-reconciliation";
import { resultReviewAdmitsSql } from "@/server/engine/task-owner-state";
import { publishUserSignalToUser } from "@/server/ui/user-hub";
import { appendPublicationTail } from "@/server/replica/publication-batch";
import { withTaskTerminalLeaseRetry } from "@/server/db/retry";
import { pendingNotificationSubjectSql } from "@/server/db/notification-keys";
import {
  sanitizeOrDeferOutboxBearingFailure,
  withOutboxRetryBoundary,
} from "@/server/integrations/outbound/errors";
import { mergeDueDemandForColumn } from "@/server/scheduler/retry-demand";
import { and, asc, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import type { PgTransactionConfig } from "drizzle-orm/pg-core";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import {
  accounts,
  members,
  plans,
  projects,
  providerEventReceipts,
  resultAttemptPublications,
  resultAttempts,
  taskResults,
  taskStates,
  tasks,
  todos,
  userNotifications,
} from "@/server/db/schema";
import { dbNow, dbNowPlus } from "@/server/db/sql-clock";
import {
  isErroredWithoutEnabledRetrySql,
  quotaAutoResumeForProjectSql,
} from "@/server/db/agent-retry";
import { NOTIFICATION_SEVERITY, type NotificationCategory } from "@/lib/notification-categories";
import {
  parseChildFailedSubjectRef,
  type NotificationCard,
  type NotificationSnapshot,
} from "@/lib/notifications";
import { deferPublication } from "@/server/task-state/effects/deferred-dispatch";
import { collectPostcommitPublication } from "@/server/scheduler/dispatch-collection";

type NotificationDb = AppDb | Tx;
export interface NotificationPublicationKey {
  userId: string;
  accountId: string;
}
export interface RaiseNotificationInput {
  userId: string;
  taskId: string;
  category: NotificationCategory;
  subjectRef: string;
  title: string;
  body: string;
  url: string;
}

/** Callers hold the task row before changing its notification episodes. */
export async function raiseNotification(
  tx: Tx,
  input: RaiseNotificationInput,
): Promise<NotificationPublicationKey[]> {
  const [owner] = await tx
    .select({ accountId: projects.accountId, visible: taskVisibleToUserSql(input.userId) })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, input.taskId))
    .limit(1);
  if (!owner) throw new Error("notification task is missing");
  if (!owner.visible) return [];
  await tx
    .insert(userNotifications)
    .values({
      ...input,
      id: ulid(),
      accountId: owner.accountId,
      severity: NOTIFICATION_SEVERITY[input.category],
      pushDueAt: dbNowPlus(sql`interval '300 seconds'`),
      conditionCheckAt: dbNow(),
    })
    .onConflictDoUpdate({
      target: [userNotifications.userId, userNotifications.taskId, userNotifications.severity],
      targetWhere: sql`${userNotifications.state} = 'pending'`,
      set: {
        category: input.category,
        subjectRef: input.subjectRef,
        conditionCheckAt: mergeDueDemandForColumn(userNotifications.conditionCheckAt, dbNow()),
        title: input.title,
        body: input.body,
        url: input.url,
        updatedAt: dbNow(),
      },
    });
  return [{ userId: input.userId, accountId: owner.accountId }];
}

/** Lock every matching row in id order before the batched closure. No task locks. */
async function closeNotifications(
  tx: Tx,
  predicate: SQL,
  state: "acked" | "resolved",
): Promise<NotificationPublicationKey[]> {
  const rows = await tx
    .select({ id: userNotifications.id })
    .from(userNotifications)
    .where(and(eq(userNotifications.state, "pending"), predicate))
    .orderBy(asc(userNotifications.id))
    .for("update");
  if (rows.length === 0) return [];
  return tx
    .update(userNotifications)
    .set({
      state,
      closedAt: dbNow(),
      updatedAt: dbNow(),
      pushClaimToken: null,
      pushClaimedUntil: null,
      conditionCheckAt: null,
      conditionCheckClaimToken: null,
      conditionCheckClaimUntil: null,
    })
    .where(
      and(
        inArray(
          userNotifications.id,
          rows.map((r) => r.id),
        ),
        eq(userNotifications.state, "pending"),
      ),
    )
    .returning({ userId: userNotifications.userId, accountId: userNotifications.accountId });
}
export function ackTaskNotifications(
  tx: Tx,
  userId: string,
  taskId: string,
): Promise<NotificationPublicationKey[]> {
  return closeNotifications(
    tx,
    and(eq(userNotifications.userId, userId), eq(userNotifications.taskId, taskId)) ?? sql`false`,
    "acked",
  );
}
export async function ackNotificationById(
  tx: Tx,
  userId: string,
  id: string,
): Promise<NotificationPublicationKey[]> {
  const [row] = await tx
    .select({ taskId: userNotifications.taskId })
    .from(userNotifications)
    .where(and(eq(userNotifications.id, id), eq(userNotifications.userId, userId)))
    .limit(1);
  return row ? ackTaskNotifications(tx, userId, row.taskId) : [];
}
export function ackAllNotifications(tx: Tx, userId: string): Promise<NotificationPublicationKey[]> {
  return closeNotifications(tx, eq(userNotifications.userId, userId), "acked");
}
export function resolveNotificationSubjects(
  tx: Tx,
  refs: readonly string[],
): Promise<NotificationPublicationKey[]> {
  return refs.length
    ? closeNotifications(
        tx,
        inArray(
          pendingNotificationSubjectSql(userNotifications.state, userNotifications.subjectRef),
          [...refs],
        ),
        "resolved",
      )
    : Promise.resolve([]);
}
/** A sender resolves only its owned row, without locking other claimed notifications. */
export function resolveNotificationById(
  tx: Tx,
  id: string,
  claimToken?: string,
  now?: Date,
): Promise<NotificationPublicationKey[]> {
  return closeNotifications(
    tx,
    and(
      eq(userNotifications.id, id),
      claimToken === undefined
        ? undefined
        : and(
            eq(userNotifications.pushClaimToken, claimToken),
            sql`${userNotifications.pushClaimedUntil} > ${now ? sql`${now}::timestamptz` : dbNow()}`,
          ),
    ) ?? sql`false`,
    "resolved",
  );
}

/** Same archive-aware error/degraded predicate as the task-card owner reads. */
/** Open-task red is the entity's `degraded` health; see `entity-recompute.ts`. */
export const notificationTaskDegradedSql = sql<boolean>`(task_states.phase <> 'closed' AND EXISTS (
  SELECT 1 FROM agents WHERE agents.task_id = tasks.id
    AND ${isErroredWithoutEnabledRetrySql("agents", quotaAutoResumeForProjectSql(sql`tasks.project_id`))}
))`;

export const notificationTaskRedSql = sql<boolean>`(
  ${notificationTaskDegradedSql}
  OR (task_states.phase = 'closed' AND task_states.outcome = 'error' AND tasks.error_archived_at IS NULL)
)`;

export async function subjectHolds(
  db: NotificationDb,
  subjectRef: string,
  recipientUserId?: string,
  /** The owning notification's task; subjects bound to a parent relation need it. */
  notificationTaskId?: string | null,
): Promise<boolean> {
  const failedChildId = parseChildFailedSubjectRef(subjectRef);
  if (failedChildId !== null) {
    if (!notificationTaskId) return false;
    const [row] = await db
      .select({ id: tasks.id })
      .from(tasks)
      .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
      .where(
        and(
          eq(tasks.id, failedChildId),
          eq(tasks.parentTaskId, notificationTaskId),
          eq(taskStates.phase, "closed"),
          eq(taskStates.outcome, "error"),
          isNull(tasks.errorArchivedAt),
        ),
      )
      .limit(1);
    return row !== undefined;
  }
  const separator = subjectRef.indexOf(":");
  const kind = subjectRef.slice(0, separator);
  const id = subjectRef.slice(separator + 1);
  if (separator < 1 || !id) return false;
  if (kind === "mention") {
    const [row] = await db
      .select({ id: tasks.id })
      .from(tasks)
      .innerJoin(projects, eq(projects.id, tasks.projectId))
      .where(
        and(
          eq(tasks.id, id),
          recipientUserId === undefined
            ? undefined
            : and(
                projectAccessSql(projects.id),
                sql`EXISTS (SELECT 1 FROM ${members} WHERE ${members.organizationId} = ${projects.accountId} AND ${members.userId} = ${recipientUserId})`,
              ),
        ),
      )
      .limit(1);
    return row !== undefined;
  }
  if (kind === "todo") {
    const [row] = await db
      .select({ id: todos.id })
      .from(todos)
      .where(and(eq(todos.id, id), eq(todos.completed, false)))
      .limit(1);
    return row !== undefined;
  }
  if (kind === "plan") {
    const [row] = await db
      .select({ id: plans.id })
      .from(plans)
      .innerJoin(taskStates, eq(taskStates.taskId, plans.taskId))
      .where(
        and(
          eq(plans.id, id),
          eq(plans.isCurrent, true),
          eq(plans.approvalStatus, "pending"),
          eq(taskStates.phase, "plan"),
          eq(plans.cycle, taskStates.cycle),
        ),
      )
      .limit(1);
    return row !== undefined;
  }
  if (kind === "goal-progress") {
    const [row] = await db.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, id)).limit(1);
    return row !== undefined;
  }
  if (kind === "red" || kind === "review") {
    const [row] = await db
      .select({ id: tasks.id })
      .from(tasks)
      .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
      .where(
        and(eq(tasks.id, id), kind === "review" ? resultReviewAdmitsSql() : notificationTaskRedSql),
      )
      .limit(1);
    return row !== undefined;
  }
  if (kind === "merge-blocked") {
    const [bound] = await db
      .select({ receipt: providerEventReceipts, attempt: resultAttempts, result: taskResults })
      .from(providerEventReceipts)
      .innerJoin(
        resultAttemptPublications,
        eq(resultAttemptPublications.id, providerEventReceipts.resultPublicationId),
      )
      .innerJoin(resultAttempts, eq(resultAttempts.id, resultAttemptPublications.attemptId))
      .innerJoin(taskResults, eq(taskResults.id, resultAttemptPublications.resultId))
      .where(eq(providerEventReceipts.id, id))
      .limit(1);
    if (
      !bound?.receipt.taskId ||
      bound.receipt.resolution === "ignored" ||
      bound.receipt.eventKind !== "pull_request_merged" ||
      bound.attempt.state !== "submitted" ||
      bound.result.state !== "open" ||
      bound.result.currentAttemptId !== bound.attempt.id
    )
      return false;
    const receipt = bound.receipt;
    const later = await db.execute(sql`
      WITH RECURSIVE later_events AS (
        SELECT id FROM events WHERE previous_lifecycle_event_id = ${receipt.ingressLifecycleEventId} AND lifecycle_task_id = ${receipt.taskId}
        UNION ALL SELECT e.id FROM events e JOIN later_events p ON e.previous_lifecycle_event_id = p.id WHERE e.lifecycle_task_id = ${receipt.taskId}
      ) SELECT 1 FROM later_events le JOIN events e ON e.id = le.id
      LEFT JOIN result_reviews rr ON rr.action_event_id = le.id AND rr.attempt_id = ${bound.attempt.id} AND rr.state = 'committed'
      LEFT JOIN provider_event_receipts per ON per.ingress_lifecycle_event_id = le.id AND per.task_id = ${receipt.taskId} AND per.provider = ${receipt.provider} AND per.provider_subject_id = ${receipt.providerSubjectId} AND per.resolution <> 'ignored'
      WHERE rr.id IS NOT NULL OR per.id IS NOT NULL OR (e.payload->>'type' IN ('ResultAccepted','ResultRejected','ResultChangesRequested','ResultInvalidated') AND e.payload->>'attemptId' = ${bound.attempt.id}) LIMIT 1
    `);
    if (later.rows.length) return false;

    return !(
      await externalAcceptanceFindingGuard(db, {
        taskId: bound.receipt.taskId,
        attemptId: bound.attempt.id,
      })
    ).allowed;
  }
  return false;
}

export async function listPendingCards(
  db: NotificationDb,
  userId: string,
  accountId: string,
): Promise<NotificationCard[]> {
  return db
    .select({
      id: userNotifications.id,
      taskId: userNotifications.taskId,
      taskNumber: tasks.number,
      taskTitle: tasks.title,
      accountSlug: accounts.slug,
      category: userNotifications.category,
      severity: userNotifications.severity,
      title: userNotifications.title,
      body: userNotifications.body,
      url: userNotifications.url,
      createdAt: userNotifications.createdAt,
    })
    .from(userNotifications)
    .innerJoin(tasks, eq(tasks.id, userNotifications.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .innerJoin(accounts, eq(accounts.id, projects.accountId))
    .innerJoin(
      members,
      and(
        eq(members.organizationId, userNotifications.accountId),
        eq(members.userId, userNotifications.userId),
      ),
    )
    .where(
      and(
        eq(userNotifications.userId, userId),
        eq(userNotifications.accountId, accountId),
        eq(userNotifications.state, "pending"),
        taskVisibleToUserSql(userId),
      ),
    )
    .orderBy(asc(userNotifications.createdAt), asc(userNotifications.id));
}
export async function readNotificationSnapshot(
  db: NotificationDb,
  userId: string,
  accountId: string,
): Promise<NotificationSnapshot> {
  // Taken before the read so a slow snapshot cannot outrank a newer committed read.
  const issuedAt = new Date();
  return { accountId, issuedAt, cards: await listPendingCards(db, userId, accountId) };
}
export async function listNotificationSnapshots(
  db: NotificationDb,
  userId: string,
): Promise<NotificationSnapshot[]> {
  const memberships = await db
    .select({ accountId: members.organizationId })
    .from(members)
    .where(eq(members.userId, userId))
    .orderBy(asc(members.organizationId));
  const snapshots: NotificationSnapshot[] = [];
  for (const membership of memberships)
    snapshots.push(await readNotificationSnapshot(db, userId, membership.accountId));
  return snapshots;
}
export async function publishNotificationSnapshots(
  db: AppDb,
  keys: Iterable<NotificationPublicationKey>,
): Promise<void> {
  const unique = new Map([...keys].map((key) => [`${key.userId}:${key.accountId}`, key]));
  if (!unique.size) return;
  if (
    deferPublication("notification snapshots", (root) =>
      publishNotificationSnapshots(root, unique.values()),
    )
  )
    return;
  if (
    appendPublicationTail(
      "notification-snapshots",
      () => unique,
      (merged) => {
        for (const [key, value] of unique) merged.set(key, value);
      },
      (merged) => publishNotificationSnapshots(db, merged.values()),
    )
  )
    return;

  for (const key of unique.values()) {
    const snapshot = await readNotificationSnapshot(db, key.userId, key.accountId);
    await publishUserSignalToUser(db, key.accountId, key.userId, {
      type: "notificationsChanged",
      ...snapshot,
    });
  }
}
export class NotificationPublicationAccumulator {
  readonly #keys = new Map<string, NotificationPublicationKey>();
  add(keys: Iterable<NotificationPublicationKey>): void {
    for (const key of keys) this.#keys.set(`${key.userId}:${key.accountId}`, key);
  }
  keys(): NotificationPublicationKey[] {
    return [...this.#keys.values()];
  }
  flush(db: AppDb): Promise<void> {
    return publishNotificationSnapshots(db, this.keys());
  }
}

// Drizzle's PgAsyncTransaction savepoints reuse their root transaction's session.
// Pool-backed node-postgres/PGlite root transactions allocate a fresh session object.
// This key therefore joins nested handles without joining separate transactions.
function notificationTransactionKey(tx: object): object {
  if ("session" in tx && typeof tx.session === "object" && tx.session !== null) return tx.session;
  throw new Error("notification publication requires a Drizzle transaction");
}
const transactionPublications = new WeakMap<object, NotificationPublicationAccumulator>();

/** Writing callers collect keys; successful root settlements alone flush them. */
export function collectNotificationPublicationKeys(
  tx: Tx,
  keys: Iterable<NotificationPublicationKey>,
): void {
  const key = notificationTransactionKey(tx);
  let accumulator = transactionPublications.get(key);
  if (!accumulator) {
    accumulator = new NotificationPublicationAccumulator();
    transactionPublications.set(key, accumulator);
  }
  accumulator.add(keys);
}

/** Read after successful writes. A rollback path must never flush this set. */
export function notificationPublicationKeys(tx: Tx): NotificationPublicationKey[] {
  return transactionPublications.get(notificationTransactionKey(tx))?.keys() ?? [];
}

/** Retry only DB-only terminal owner callbacks; notification I/O follows the committed attempt. */
export function withTerminalLeaseNotificationTransaction<T>(
  db: AppDb,
  run: (tx: Tx) => Promise<T>,
  options?: { retryLockContention?: true },
): Promise<T> {
  return settleNotificationTransaction(db, run, true, options);
}

/** Root transaction adapter. Publication is deferred again when this is a savepoint in a fence. */
export function withNotificationPublicationTransaction<T>(
  db: AppDb,
  run: (tx: Tx) => Promise<T>,
  transaction?: PgTransactionConfig,
): Promise<T> {
  return settleNotificationTransaction(db, run, false, { transaction });
}

let notificationPublicationSeq = 0;

async function settleNotificationTransaction<T>(
  db: AppDb,
  run: (tx: Tx) => Promise<T>,
  retryTerminalLease: boolean,
  options?: { retryLockContention?: true; transaction?: PgTransactionConfig },
): Promise<T> {
  return withOutboxRetryBoundary(async () => {
    let keys: NotificationPublicationKey[] = [];
    let collected = false as boolean;
    const transact = async () => {
      let ownerTx: Tx | undefined;
      try {
        return await db.transaction(async (tx) => {
          ownerTx = tx;
          const result = await run(tx);
          keys = notificationPublicationKeys(tx);
          const committedKeys = keys;
          // Joins this commit's publication group; a rolled-back attempt drops it.
          collected =
            committedKeys.length > 0 &&
            collectPostcommitPublication(
              tx,
              `notification-snapshots:${String((notificationPublicationSeq += 1)).padStart(12, "0")}`,
              (root) => publishNotificationSnapshots(root, committedKeys),
            );
          return result;
        }, options?.transaction);
      } catch (error) {
        if (ownerTx) throw sanitizeOrDeferOutboxBearingFailure(ownerTx, error);
        throw error;
      }
    };
    const value = retryTerminalLease
      ? await withTaskTerminalLeaseRetry(db, transact, options)
      : await transact();
    if (!collected) await publishNotificationSnapshots(db, keys);
    return value;
  });
}

export function resolveUserAccountNotifications(
  tx: Tx,
  userId: string,
  accountId: string,
): Promise<NotificationPublicationKey[]> {
  return closeNotifications(
    tx,
    and(eq(userNotifications.userId, userId), eq(userNotifications.accountId, accountId)) ??
      sql`false`,
    "resolved",
  );
}

/** All plan subjects on a closed/reopened task have lost their authoring owner. */
export async function resolveTaskPlanNotifications(tx: Tx, taskId: string): Promise<void> {
  const rows = await tx
    .select({ subject: userNotifications.subjectRef })
    .from(userNotifications)
    .where(
      and(
        eq(userNotifications.taskId, taskId),
        eq(userNotifications.state, "pending"),
        sql`${userNotifications.subjectRef} LIKE 'plan:%'`,
      ),
    );
  collectNotificationPublicationKeys(
    tx,
    await resolveNotificationSubjects(
      tx,
      rows.map((row) => row.subject),
    ),
  );
}

/** Finding/result writers hold the task; only subjects whose current guard cleared close. */
export async function resolveStaleMergeNotificationsForTask(tx: Tx, taskId: string): Promise<void> {
  const rows = await tx
    .select({ subject: userNotifications.subjectRef, taskId: userNotifications.taskId })
    .from(userNotifications)
    .where(
      and(
        eq(userNotifications.taskId, taskId),
        eq(userNotifications.state, "pending"),
        sql`${userNotifications.subjectRef} LIKE 'merge-blocked:%'`,
      ),
    );
  const refs: string[] = [];
  for (const row of rows)
    if (!(await subjectHolds(tx, row.subject, undefined, row.taskId))) refs.push(row.subject);
  collectNotificationPublicationKeys(tx, await resolveNotificationSubjects(tx, refs));
}

/** Read under the deletion's task locks, before cascading away the rows. */
export async function collectDeletedTaskNotificationKeys(
  tx: Tx,
  taskIds: readonly string[],
): Promise<void> {
  if (!taskIds.length) return;
  const keys = await tx
    .select({ userId: userNotifications.userId, accountId: userNotifications.accountId })
    .from(userNotifications)
    .where(
      and(inArray(userNotifications.taskId, [...taskIds]), eq(userNotifications.state, "pending")),
    );
  collectNotificationPublicationKeys(tx, keys);
}
