import { encryptPushAuth } from "@/server/app-secrets";
import { createHash } from "node:crypto";
import { ulid } from "ulid";
import type WebSocket from "ws";
import { type UserSignal } from "@/lib/user-event-wire";
import { parseUserSignalJson } from "./user-signals";
import { registerUserSubscriber } from "@/server/ui/user-hub";
import { NOTIFICATION_SEVERITY } from "@/lib/notification-categories";
import { expect } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  tasks,
  taskEffects,
  userNotifications,
  userPushSubscriptions,
  resultItems,
  resultAttemptPublications,
  providerEventReceipts,
  taskStates,
} from "@/server/db/schema";
import { dbNowMinus } from "@/server/db/sql-clock";
import {
  raiseNotification,
  subjectHolds,
  type RaiseNotificationInput,
} from "@/server/notifications/notifications";
import { must } from "./assert";
import { scaffoldTask } from "./fixtures";

export type NotificationFixture = Awaited<ReturnType<typeof scaffoldTask>>;
export function notificationInput(
  f: Pick<NotificationFixture, "taskId" | "userId">,
): RaiseNotificationInput {
  return {
    userId: f.userId,
    taskId: f.taskId,
    category: "goalMilestone",
    subjectRef: `goal-progress:${f.taskId}`,
    title: "Progress",
    body: "A milestone",
    url: "/tasks/1?view=result",
  };
}
export async function raiseTestNotification(
  db: AppDb,
  f: Pick<NotificationFixture, "taskId" | "userId">,
  changes: Partial<RaiseNotificationInput> = {},
) {
  const input = { ...notificationInput(f), ...changes };
  await db.transaction(async (tx) => {
    await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, input.taskId)).for("update");
    await raiseNotification(tx, input);
  });
  const [row] = await db
    .select()
    .from(userNotifications)
    .where(
      and(
        eq(userNotifications.taskId, input.taskId),
        eq(userNotifications.userId, input.userId),
        eq(userNotifications.state, "pending"),
        eq(userNotifications.category, input.category),
      ),
    );
  return must(row, "raised notification");
}
export async function notificationRow(db: AppDb, id: string) {
  return must(
    (await db.select().from(userNotifications).where(eq(userNotifications.id, id)))[0],
    "notification row",
  );
}
export async function makeNotificationDue(db: AppDb, id: string) {
  await db
    .update(userNotifications)
    .set({ pushDueAt: dbNowMinus(sql`interval '1 second'`) })
    .where(eq(userNotifications.id, id));
}
export async function addNotificationSubscription(db: AppDb, userId: string, id = "device-a") {
  await db.insert(userPushSubscriptions).values({
    id,
    userId,
    endpoint: `https://push.example.test/${id}`,
    p256dh: "test-key",
    auth: encryptPushAuth(`https://push.example.test/${id}`, "test-auth"),
  });
}

/** Shared assertions for the named producer cases in the engine suites. */
export async function expectProducedNotification(
  db: AppDb,
  f: Pick<NotificationFixture, "taskId" | "accountId" | "userId">,
  category: RaiseNotificationInput["category"],
  subjectRef: string,
) {
  const rows = await db
    .select()
    .from(userNotifications)
    .where(
      and(
        eq(userNotifications.taskId, f.taskId),
        eq(userNotifications.category, category),
        eq(userNotifications.state, "pending"),
      ),
    );
  expect(rows).toHaveLength(1);
  const row = must(rows[0], "producer notification");
  expect(row).toMatchObject({
    category,
    severity: NOTIFICATION_SEVERITY[category],
    userId: f.userId,
    taskId: f.taskId,
    accountId: f.accountId,
    subjectRef,
    state: "pending",
    pushStatus: "queued",
    pushAttempts: 0,
  });
  expect(must(row.pushDueAt, "push due").getTime() - row.createdAt.getTime()).toBe(300_000);
  expect(await db.select().from(taskEffects).where(eq(taskEffects.effectKind, "web_push"))).toEqual(
    [],
  );
  return row;
}

/** Two open clients for the recipient, without any task-scoped subscription. */
export function subscribeTestNotifications(
  f: Pick<NotificationFixture, "userId" | "accountId" | "membershipId">,
) {
  const clients = [[], []] as Extract<UserSignal, { type: "notificationsChanged" }>[][];
  const cleanups = clients.map((frames) => {
    const ws = {
      readyState: 1,
      send: (data: string) => {
        const frame = parseUserSignalJson(data);
        if (frame?.type === "notificationsChanged") frames.push(frame);
      },
    } as never as WebSocket;
    return registerUserSubscriber(f, ws);
  });
  return {
    clients,
    clear: () => {
      for (const frames of clients) frames.length = 0;
    },
    close: () => {
      for (const cleanup of cleanups) cleanup();
    },
  };
}

/** A matched merge receipt whose submitted attempt still has a finding guard. */
export async function raiseTestMergeBlockedNotification(
  db: AppDb,
  f: Pick<NotificationFixture, "projectId" | "taskId" | "userId">,
  attempt: { resultId: string; attemptId: string },
) {
  const item = must(
    (
      await db
        .select()
        .from(resultItems)
        .where(and(eq(resultItems.attemptId, attempt.attemptId), eq(resultItems.role, "primary")))
        .limit(1)
    )[0],
    "primary Result item",
  );
  const state = must(
    (await db.select().from(taskStates).where(eq(taskStates.taskId, f.taskId)))[0],
    "task state",
  );
  const publicationId = ulid();
  const receiptId = ulid();
  await db.insert(resultAttemptPublications).values({
    id: publicationId,
    projectId: f.projectId,
    taskId: f.taskId,
    ...attempt,
    primaryItemId: item.id,
    provider: "github",
    providerPullRequestId: receiptId,
    providerPullRequestNumber: 1,
    providerPullRequestUrl: "https://github.com/o/r/pull/1",
    baseBranch: "main",
    headBranch: item.snapshotBranch ?? "fixture-branch",
    submittedHeadSha: item.snapshotHeadSha ?? "b".repeat(40),
    publicationCommandId: `notification-fixture:${publicationId}`,
  });
  const payload = {
    providerPullRequestId: receiptId,
    number: 1,
    headBranch: item.snapshotBranch ?? "fixture-branch",
    terminalHeadSha: item.snapshotHeadSha ?? "b".repeat(40),
    mergeCommitSha: "c".repeat(40),
    occurredAt: new Date().toISOString(),
  };
  await db.insert(providerEventReceipts).values({
    id: receiptId,
    projectId: f.projectId,
    taskId: f.taskId,
    provider: "github",
    deliveryId: receiptId,
    payloadHash: createHash("sha256").update(JSON.stringify(payload)).digest("hex"),
    eventKind: "pull_request_merged",
    subjectKind: "pull_request",
    providerSubjectId: receiptId,
    resultPublicationId: publicationId,
    eventPayload: payload,
    resolution: "matched",
    resolvedAt: new Date(),
    ingressLifecycleSubjectKind: "task",
    ingressLifecycleEventId: must(state.lastLifecycleEventId, "Result lifecycle event"),
  });
  const subjectRef = `merge-blocked:${receiptId}`;
  expect(await subjectHolds(db, subjectRef)).toBe(true);
  return raiseTestNotification(db, f, { category: "taskReview", subjectRef });
}
