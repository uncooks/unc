import { wakeDueWorkJobs } from "@/server/scheduler/due-work-poke";
import { idleClaimProbe } from "@/server/scheduler/idle-claim-probe";
import { BlockedDestinationError } from "@/server/network/public-fetch";
import { pendingNotificationDeadlineSql } from "@/server/db/effective-due";
import { taskVisibleToUserSql } from "@/server/db/task-visibility";
import { pushFailureKey } from "./push-failure-policy";
import {
  externalCauseGate,
  externalAdmissionObservationSql,
  admitExternalObservation,
  externalBlockedWorkSql,
  externalCauseBlockedSql,
  ExternalAdmissionSupersededError,
  type ExternalAdmissionObservation,
  externalFailureReport,
  recordExternalFailure,
  externalRetryDecision,
  clearExternalFailureCause,
  type ExternalFailureReport,
} from "@/server/external-failure";
import { decryptPushAuth } from "@/server/app-secrets";
import { and, asc, eq, getColumns, or, sql, type SQL } from "drizzle-orm";
import { ulid } from "ulid";
import { z } from "zod";
import { RETRY_GIVE_UP_MS, retryAfterFailure } from "@/server/retry-policy";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import type { AppDb } from "@/server/db/client";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import {
  members,
  tasks,
  userNotifications,
  userPushSubscriptions,
  users,
} from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { dbNow, dbNowPlus } from "@/server/db/sql-clock";
import { DEFAULT_NOTIFICATION_PREFS, type NotificationPrefs } from "@/lib/notification-categories";
import { buildTaskTarget } from "@/server/routing/task-url";
import { getUrlPolicy } from "@/server/routing/url-policy";
import { buildPushPayload, getWebPush, resolvePushUrl, sendPublicPush } from "./web-push";
import {
  publishNotificationSnapshots,
  resolveNotificationById,
  subjectHolds,
} from "./notifications";

type NotificationRow = typeof userNotifications.$inferSelect;
export interface NotificationPushClaim {
  id: string;
  token: string;
  now?: Date;
}
export type NotificationPushTransport = (
  subscription: { endpoint: string; keys: { p256dh: string; auth: string } },
  payload: string,
) => Promise<void>;
export interface NotificationPushSenderOptions {
  now?: Date;
  getTransport?: () => NotificationPushTransport | null;
}

const pushRetryReset = {
  pushRetryAttempts: 0,
  pushRetryFirstFailedAt: null,
  pushRetryNotBefore: null,
  pushRetryGaveUpAt: null,
  pushRetryLastError: null,
} as const;

async function retryPush(
  tx: Tx,
  row: NotificationRow,
  now: Date,
  diagnostic: string,
  fence: SQL,
  external?: ExternalFailureReport,
) {
  const cause = external
    ? await recordExternalFailure(tx, external, {
        now,
        firstFailedAt: row.pushRetryFirstFailedAt,
        owner: { workKind: "user_notifications", workId: row.id },
      })
    : null;
  const retry = external
    ? externalRetryDecision(
        { attempts: row.pushRetryAttempts, firstFailedAt: row.pushRetryFirstFailedAt },
        external,
        cause,
        now,
      )
    : retryAfterFailure(
        { attempts: row.pushRetryAttempts, firstFailedAt: row.pushRetryFirstFailedAt },
        now,
      );
  if (cause?.blockedAt) diagnostic = "external_cause_blocked";
  const [settled] = await tx
    .update(userNotifications)
    .set({
      pushStatus: retry.gaveUpAt ? "failed" : "queued",
      pushDueAt: retry.gaveUpAt
        ? null
        : sql`greatest(${userNotifications.pushDueAt}, ${retry.notBefore}::timestamptz)`,
      pushRetryAttempts: retry.attempts,
      pushRetryFirstFailedAt: retry.firstFailedAt,
      pushRetryNotBefore: retry.notBefore,
      pushRetryGaveUpAt: retry.gaveUpAt,
      pushRetryLastError: diagnostic,
      pushLastError: diagnostic,
      pushClaimToken: null,
      pushClaimedUntil: null,
      updatedAt: now,
    })
    .where(fence)
    .returning({ id: userNotifications.id });
  if (settled && retry.gaveUpAt)
    console.warn("[notification-push] retry_exhausted_24h", { ownerId: settled.id });
}

async function failClaimedPush(
  db: AppDb,
  claim: NotificationPushClaim,
  diagnostic: string,
  external?: ExternalFailureReport,
) {
  await db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(userNotifications)
      .where(owned(claim))
      .limit(1)
      .for("update");
    if (!row) return;
    await retryPush(
      tx,
      row,
      await dueWorkTime(tx, claim.now),
      diagnostic,
      sql`${owned(claim)}`,
      external,
    );
  });
}

const owned = (claim: NotificationPushClaim) =>
  and(
    eq(userNotifications.id, claim.id),
    eq(userNotifications.state, "pending"),
    eq(userNotifications.pushStatus, "queued"),
    eq(userNotifications.pushClaimToken, claim.token),
    sql`${userNotifications.pushClaimedUntil} > ${claim.now ? sql`${claim.now}::timestamptz` : sql`now()`}`,
  );

const freshPushDeadline = pendingNotificationDeadlineSql(
  userNotifications.state,
  sql`greatest(${userNotifications.pushDueAt}, ${userNotifications.pushRetryNotBefore})`,
);
const expiredPushDeadline = pendingNotificationDeadlineSql(
  userNotifications.state,
  userNotifications.pushClaimedUntil,
);

function pushCandidateArms(now: Date | SQL) {
  return {
    leaseExpired: and(
      sql`${userNotifications.pushClaimToken} IS NOT NULL`,
      sql`(${expiredPushDeadline}) < ${now}::timestamptz`,
    ),
    freshDue: and(
      sql`${userNotifications.pushClaimToken} IS NULL`,
      sql`${userNotifications.pushDueAt} IS NOT NULL`,
      sql`(${freshPushDeadline}) <= ${now}::timestamptz`,
    ),
  };
}

export function notificationPushCandidatesQuery(
  db: AppDbOrTx,
  now: Date | SQL,
  limit: number,
  lock = true,
) {
  const { leaseExpired, freshDue } = pushCandidateArms(now);
  const base = sql`${userNotifications.pushStatus} = 'queued'
    AND ${userNotifications.pushRetryGaveUpAt} IS NULL`;
  const candidateIds = { id: userNotifications.id, due: userNotifications.pushDueAt };
  const fresh = db
    .select(candidateIds)
    .from(userNotifications)
    .where(and(base, freshDue))
    .orderBy(freshPushDeadline, userNotifications.id);
  const expired = db
    .select(candidateIds)
    .from(userNotifications)
    .where(and(base, leaseExpired))
    .orderBy(expiredPushDeadline);
  const due = fresh.unionAll(expired).as("push_due");
  const notification = db
    .select()
    .from(userNotifications)
    .where(
      and(
        eq(userNotifications.id, due.id),
        // Recheck after seeking the candidate key, including on a concurrent row version.
        sql`(SELECT ${base} AND (${or(leaseExpired, freshDue)})) IS TRUE`,
      ),
    )
    .limit(1)
    .as("user_notifications");
  const query = db
    .select({
      ...getColumns(userNotifications),
      externalSuppressed: sql<boolean>`${externalBlockedWorkSql("user_notifications", sql`${userNotifications.id}`)} OR (SELECT true FROM ${userPushSubscriptions}
        WHERE ${userPushSubscriptions.userId} = ${userNotifications.userId}
          AND (SELECT ${externalCauseBlockedSql({ accountId: null, system: "web_push", credentialKey: "none", workKind: "web_push:sendNotification", scopeKey: sql`'push:' || substring(${userPushSubscriptions.endpoint} from '^https?://[^/]+')` }, now)}) IS TRUE
        LIMIT 1) IS TRUE`,
    })
    .from(due)
    .innerJoinLateral(notification, sql`true`)
    .orderBy(asc(due.due), asc(due.id))
    .limit(limit);
  return lock ? query.for("update", { of: userNotifications, skipLocked: true }) : query;
}

/** Notification locks only. A committed lease survives process death. */
export async function claimDueNotificationPushes(
  db: AppDb,
  options: { limit?: number; now?: Date } = {},
): Promise<NotificationPushClaim[]> {
  if (
    idleClaimProbe(db) &&
    !(await notificationPushCandidatesQuery(db, options.now ?? dbNow(), 1, false)).length
  )
    return [];
  return db.transaction(async (tx) => {
    const now = await dueWorkTime(tx, options.now);
    const rows = await notificationPushCandidatesQuery(tx, now, options.limit ?? 10);
    const claims: NotificationPushClaim[] = [];
    for (const row of rows) {
      if (
        row.pushClaimToken ||
        (row.pushRetryFirstFailedAt &&
          now.getTime() >= row.pushRetryFirstFailedAt.getTime() + RETRY_GIVE_UP_MS)
      ) {
        await retryPush(
          tx,
          row,
          now,
          row.pushClaimToken
            ? "push lease expired before completion"
            : (row.pushRetryLastError ?? "retry_exhausted_24h"),
          sql`${and(
            eq(userNotifications.id, row.id),
            row.pushClaimToken
              ? eq(userNotifications.pushClaimToken, row.pushClaimToken)
              : sql`${userNotifications.pushClaimToken} IS NULL`,
          )}`,
        );
        if (
          row.pushRetryFirstFailedAt &&
          now.getTime() >= row.pushRetryFirstFailedAt.getTime() + RETRY_GIVE_UP_MS
        ) {
          const subscriptions = await tx
            .select({ endpoint: userPushSubscriptions.endpoint })
            .from(userPushSubscriptions)
            .where(eq(userPushSubscriptions.userId, row.userId));
          for (const sub of subscriptions)
            await externalCauseGate(tx, pushFailureKey(sub.endpoint), {
              now,
              firstFailedAt: row.pushRetryFirstFailedAt,
              owner: { workKind: "user_notifications", workId: row.id },
            });
        }
        continue;
      }
      if (row.externalSuppressed) {
        const subscriptions = await tx
          .select({ endpoint: userPushSubscriptions.endpoint })
          .from(userPushSubscriptions)
          .where(eq(userPushSubscriptions.userId, row.userId));
        for (const sub of subscriptions) {
          const admission = await externalCauseGate(tx, pushFailureKey(sub.endpoint), {
            now,
            firstFailedAt: row.pushRetryFirstFailedAt,
            owner: { workKind: "user_notifications", workId: row.id },
          });
          if (admission.blocked) {
            await retryPush(
              tx,
              row,
              now,
              "external_cause_blocked",
              sql`${eq(userNotifications.id, row.id)}`,
              externalFailureReport(admission, { errorClass: "forbidden" }),
            );
            break;
          }
        }
        continue;
      }
      const token = ulid();
      await tx
        .update(userNotifications)
        .set({
          pushClaimToken: token,
          pushClaimedUntil: new Date(now.getTime() + 60_000),
          pushAttempts: sql`${userNotifications.pushAttempts} + 1`,
          updatedAt: now,
        })
        .where(eq(userNotifications.id, row.id));
      claims.push({ id: row.id, token, now: options.now });
    }
    return claims;
  });
}

export async function releaseUnstartedNotificationPush(
  tx: Tx,
  claim: NotificationPushClaim,
): Promise<void> {
  await tx
    .update(userNotifications)
    .set({
      pushClaimToken: null,
      pushClaimedUntil: null,
      pushAttempts: sql`greatest(0, ${userNotifications.pushAttempts} - 1)`,
    })
    .where(
      and(eq(userNotifications.id, claim.id), eq(userNotifications.pushClaimToken, claim.token)),
    );
  wakeDueWorkJobs(["web-push"]);
}

async function readOwned(
  db: AppDb,
  claim: NotificationPushClaim,
): Promise<NotificationRow | undefined> {
  const [row] = await db.select().from(userNotifications).where(owned(claim)).limit(1);
  return row;
}
async function readAuthorizedOwned(
  db: AppDb,
  claim: NotificationPushClaim,
  endpoint: string,
): Promise<
  | {
      row: NotificationRow;
      prefs: Partial<NotificationPrefs>;
      observation: ExternalAdmissionObservation;
    }
  | undefined
> {
  const [entry] = await db
    .select({
      row: userNotifications,
      prefs: users.notificationPrefs,
      observation: externalAdmissionObservationSql(pushFailureKey(endpoint), {
        now: claim.now,
        firstFailedAt: sql`${userNotifications.pushRetryFirstFailedAt}`,
        owner: { workKind: "user_notifications", workId: claim.id },
      }),
    })
    .from(userNotifications)
    .innerJoin(users, eq(users.id, userNotifications.userId))
    .innerJoin(
      members,
      and(
        eq(members.userId, userNotifications.userId),
        eq(members.organizationId, userNotifications.accountId),
      ),
    )
    .innerJoin(tasks, eq(tasks.id, userNotifications.taskId))
    .where(and(owned(claim), taskVisibleToUserSql(userNotifications.userId)))
    .limit(1);
  return entry;
}
async function resolveOwned(db: AppDb, claim: NotificationPushClaim): Promise<void> {
  const keys = await db.transaction((tx) =>
    resolveNotificationById(tx, claim.id, claim.token, claim.now),
  );
  await publishNotificationSnapshots(db, keys);
}
async function membershipHolds(db: AppDb, row: NotificationRow): Promise<boolean> {
  const [member] = await db
    .select({ id: members.id })
    .from(members)
    .innerJoin(tasks, eq(tasks.id, row.taskId))
    .where(
      and(
        eq(members.userId, row.userId),
        eq(members.organizationId, row.accountId),
        taskVisibleToUserSql(row.userId),
      ),
    )
    .limit(1);
  return member !== undefined;
}
async function pushEnabled(db: AppDb, row: NotificationRow): Promise<boolean> {
  const [user] = await db
    .select({ prefs: users.notificationPrefs })
    .from(users)
    .where(eq(users.id, row.userId))
    .limit(1);
  return user?.prefs[row.category] ?? DEFAULT_NOTIFICATION_PREFS[row.category];
}
async function suppress(db: AppDb, claim: NotificationPushClaim): Promise<void> {
  await db
    .update(userNotifications)
    .set({
      pushStatus: "suppressed",
      pushDueAt: null,
      ...pushRetryReset,
      pushClaimToken: null,
      pushClaimedUntil: null,
      updatedAt: dbNow(),
    })
    .where(owned(claim));
}

const statusSchema = z.object({ statusCode: z.number().int().optional() });
function classifyFailure(code: number | undefined): {
  retry: boolean;
  diagnostic: string;
} {
  if (code === undefined) return { retry: true, diagnostic: "network" };
  return { retry: code === 429 || (code >= 500 && code < 600), diagnostic: `http:${code}` };
}
function defaultTransport(): NotificationPushTransport | null {
  const webPush = getWebPush();
  return webPush ? (subscription, payload) => sendPublicPush(webPush, subscription, payload) : null;
}

/** Public for deterministic lease/race tests; every request rechecks its ownership. */
export async function sendClaimedNotificationPush(
  db: AppDb,
  claim: NotificationPushClaim,
  options: NotificationPushSenderOptions = {},
): Promise<void> {
  let row = await readOwned(db, claim);
  if (!row) return;
  if (
    !(await subjectHolds(db, row.subjectRef, row.userId, row.taskId)) ||
    !(await membershipHolds(db, row))
  ) {
    await resolveOwned(db, claim);
    return;
  }
  const transport = (options.getTransport ?? defaultTransport)();
  if (!transport || !(await pushEnabled(db, row))) {
    await suppress(db, claim);
    return;
  }
  const subscriptions = await db
    .select()
    .from(userPushSubscriptions)
    .where(eq(userPushSubscriptions.userId, row.userId))
    .orderBy(asc(userPushSubscriptions.id));
  if (!subscriptions.length) {
    await suppress(db, claim);
    return;
  }
  const target = getUrlPolicy().subdomains ? await buildTaskTarget(db, row.taskId) : null;
  let failure: { retry: boolean; diagnostic: string; external?: ExternalFailureReport } | undefined;
  for (const sub of subscriptions) {
    // Renew only a live lease. Each request is bounded to 10s, below this lease.
    const renewed = await db
      .update(userNotifications)
      .set({
        pushClaimedUntil: claim.now
          ? new Date(claim.now.getTime() + 60_000)
          : dbNowPlus(sql`interval '60 seconds'`),
      })
      .where(owned(claim))
      .returning({ id: userNotifications.id });
    if (!renewed.length) return;
    row = await readOwned(db, claim);
    if (!row) return;
    if (
      !(await membershipHolds(db, row)) ||
      !(await subjectHolds(db, row.subjectRef, row.userId, row.taskId))
    ) {
      await resolveOwned(db, claim);
      return;
    }
    if (!(await pushEnabled(db, row))) {
      await suppress(db, claim);
      return;
    }
    // Read text and ownership again after the subject/pref reads, just before I/O.
    const boundary = await readAuthorizedOwned(db, claim, sub.endpoint);
    if (!boundary) {
      await resolveOwned(db, claim);
      return;
    }
    row = boundary.row;
    if (!(boundary.prefs[row.category] ?? DEFAULT_NOTIFICATION_PREFS[row.category])) {
      await suppress(db, claim);
      return;
    }
    const admission = await admitExternalObservation(db, boundary.observation, {
      now: claim.now,
      firstFailedAt: row.pushRetryFirstFailedAt,
      owner: { workKind: "user_notifications", workId: row.id },
      slow: {
        lockOwner: async (tx) => {
          const [current] = await tx
            .select({ id: userNotifications.id })
            .from(userNotifications)
            .where(owned(claim))
            .for("update");
          if (!current) throw new ExternalAdmissionSupersededError("owner");
        },
      },
    });
    if (admission.pendingUnblock && !admission.blocked) return;
    if (admission.blocked) {
      await failClaimedPush(db, claim, "external_cause_blocked", {
        admission,
        failure: {
          disposition: "access",
          errorClass: "external_cause_blocked",
          httpStatus: null,
          message: "Push provider cause blocked",
          hint: null,
        },
      });
      return;
    }
    try {
      await transport(
        {
          endpoint: sub.endpoint,
          keys: { p256dh: sub.p256dh, auth: decryptPushAuth(sub.endpoint, sub.auth) },
        },
        JSON.stringify(
          buildPushPayload({ ...row, url: resolvePushUrl(target, row.url, sub.origin) }),
        ),
      );
      if (admission.observedFailure) {
        const accepted = await db.transaction(async (tx) => {
          const [current] = await tx
            .select({ id: userNotifications.id })
            .from(userNotifications)
            .where(owned(claim))
            .for("update");
          if (!current) return false;
          await clearExternalFailureCause(tx, admission, claim.now);
          return true;
        });
        if (!accepted) return;
      }
      await db
        .update(userPushSubscriptions)
        .set({ lastUsedAt: dbNow() })
        .where(eq(userPushSubscriptions.id, sub.id));
    } catch (error) {
      const parsed = statusSchema.safeParse(error);
      const code = parsed.success ? parsed.data.statusCode : undefined;
      if (error instanceof BlockedDestinationError || code === 404 || code === 410) {
        await db.delete(userPushSubscriptions).where(eq(userPushSubscriptions.id, sub.id));
      } else {
        const current = {
          ...classifyFailure(code),
          external: externalFailureReport(
            admission,
            code === undefined ? { errorClass: "transient" } : { statusCode: code },
          ),
        };
        if (!failure || !current.retry) failure = current;
      }
    }
  }
  if (!failure) {
    await db
      .update(userNotifications)
      .set({
        pushStatus: "sent",
        pushDueAt: null,
        ...pushRetryReset,
        pushedAt: dbNow(),
        pushLastError: null,
        pushClaimToken: null,
        pushClaimedUntil: null,
        updatedAt: dbNow(),
      })
      .where(owned(claim));
  } else if (failure.retry) {
    await failClaimedPush(db, claim, failure.diagnostic, failure.external);
  } else if (failure.external) {
    await failClaimedPush(db, claim, failure.diagnostic, failure.external);
  } else {
    await db
      .update(userNotifications)
      .set({
        pushStatus: "failed",
        pushDueAt: null,
        pushLastError: failure.diagnostic,
        pushClaimToken: null,
        pushClaimedUntil: null,
        updatedAt: dbNow(),
      })
      .where(owned(claim));
  }
}

/** Rows run concurrently so a batch cannot consume its leases waiting for I/O. */
export async function runNotificationPushSender(
  db: AppDb,
  options: NotificationPushSenderOptions = {},
): Promise<void> {
  const claims = await claimDueNotificationPushes(db, { now: options.now });
  await Promise.all(
    claims.map(async (claim) => {
      try {
        await sendClaimedNotificationPush(db, claim, options);
      } catch {
        console.warn("[notification-push] claimed row failed");
        await failClaimedPush(db, claim, "notification push execution failed");
      }
    }),
  );
}
