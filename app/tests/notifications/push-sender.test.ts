import * as dueWorkModule from "@/server/scheduler/due-work";
import { registerSchedulerDueWorkJobs } from "@/server/scheduler/due-work-jobs";
import { createParticipationPeer } from "../helpers/task-participation";
import { ulid } from "ulid";
import { createSqlStatementCounter } from "../helpers/sql-budget";
import { pushFailureKey } from "@/server/notifications/push-failure-policy";
import {
  externalCauseGate,
  externalFailureReport,
  recordExternalFailure,
  clearExternalFailureCauses,
} from "@/server/external-failure";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import {
  externalFailureCauses,
  externalFailureBlockedWork,
  members,
  tasks,
  projects,
  userNotifications,
  userPushSubscriptions,
} from "@/server/db/schema";
import { dbNowMinus } from "@/server/db/sql-clock";
import {
  ackTaskNotifications,
  subjectHolds,
  resolveNotificationSubjects,
} from "@/server/notifications/notifications";
import {
  claimDueNotificationPushes,
  runNotificationPushSender,
  sendClaimedNotificationPush,
  type NotificationPushTransport,
} from "@/server/notifications/push-sender";
import {
  createTestDatabase,
  destroyTestDatabase,
  instrumentPgliteStatements,
  type TestDb,
} from "../helpers/db";
import { scaffoldTask, updateTaskPolicy } from "../helpers/fixtures";
import {
  addNotificationSubscription,
  makeNotificationDue,
  notificationRow,
  raiseTestNotification,
  type NotificationFixture,
} from "../helpers/notifications";
import { barrier } from "../helpers/postgres";
import { must } from "../helpers/assert";

let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
let f: NotificationFixture;
beforeEach(async () => {
  ({ db, pglite } = await createTestDatabase());
  f = await scaffoldTask(db, { withWorker: false });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await destroyTestDatabase(pglite);
});

describe("notification sender delivery boundaries", () => {
  it.each(["manager-nonowner", "pat-owner"] as const)(
    "suppresses persisted private task pushes: %s",
    async (kind) => {
      const recipient =
        kind === "manager-nonowner" ? await createParticipationPeer(db, f.accountId) : f.userId;
      const n = await raiseTestNotification(db, { ...f, userId: recipient });
      await addNotificationSubscription(db, recipient);
      await makeNotificationDue(db, n.id);
      await updateTaskPolicy(db, f.taskId, {
        kind: "manager",
        ...(kind === "pat-owner" ? { workflowId: null } : {}),
      });
      const send = vi.fn<NotificationPushTransport>(() => Promise.resolve());
      await runNotificationPushSender(db, { getTransport: () => send });
      expect(send).not.toHaveBeenCalled();
    },
  );

  it.each(["absent", "reset"] as const)(
    "folds the healthy %s push admission into its final row read",
    async (state) => {
      const n = await raiseTestNotification(db, f);
      await addNotificationSubscription(db, f.userId);
      await makeNotificationDue(db, n.id);
      const [subscription] = await db.select().from(userPushSubscriptions);
      if (!subscription) throw new Error("subscription missing");
      const key = pushFailureKey(subscription.endpoint);
      if (state === "reset") {
        const admission = await externalCauseGate(db, key);
        await recordExternalFailure(db, externalFailureReport(admission, { statusCode: 503 }));
        if (!admission.causeId) {
          const observed = await externalCauseGate(db, key);
          if (!observed.causeId) throw new Error("cause missing");
          await clearExternalFailureCauses(
            db,
            { accountId: null, causeId: observed.causeId },
            "operator_retry",
          );
        }
      }
      const counter = createSqlStatementCounter();
      const restore = instrumentPgliteStatements(pglite, counter);
      const send = vi.fn<NotificationPushTransport>(() => Promise.resolve());
      try {
        const claim = must(
          (
            await counter.run({ key: JSON.stringify(key), lease: "claim:new" }, () =>
              claimDueNotificationPushes(db),
            )
          )[0],
          "claim",
        );
        expect(counter.counts()).toMatchObject({
          statements: 5,
          reads: 2,
          writes: 1,
          locks: 1,
          transactions: 1,
          commits: 1,
          savepoints: 0,
        });
        counter.reset();
        await counter.run({ key: JSON.stringify(key), lease: claim.token }, () =>
          sendClaimedNotificationPush(db, claim, { getTransport: () => send }),
        );
        expect(send).toHaveBeenCalledOnce();
        // Baseline business delivery:13 statements; admission adds zero statements.
        expect(counter.counts()).toMatchObject({
          statements: 13,
          reads: 10,
          writes: 3,
          locks: 0,
          transactions: 0,
          savepoints: 0,
        });
        // Existing notification/pref/subject reads and business writes remain; ledger
        // observation is part of readAuthorizedOwned and adds no statement or lock.
        expect(counter.queries.filter((q) => q.sql.includes("external_failure"))).toHaveLength(1);
        expect(counter.counts()).toMatchObject({ transactions: 0, savepoints: 0, locks: 0 });
        expect(
          counter.queries
            .filter((q) => q.sql.includes("external_failure"))
            .every((q) => /^select/i.test(q.sql.trim())),
        ).toBe(true);
      } finally {
        restore();
      }
    },
  );
  it("does not claim a pending-unblock push owner", async () => {
    const n = await raiseTestNotification(db, f);
    await addNotificationSubscription(db, f.userId);
    await makeNotificationDue(db, n.id);
    const [subscription] = await db.select().from(userPushSubscriptions);
    if (!subscription) throw new Error("subscription missing");
    const causeId = ulid();
    await db.insert(externalFailureCauses).values({
      id: causeId,
      ...pushFailureKey(subscription.endpoint),
      episode: 2,
      resetAt: new Date(),
    });
    await db.insert(externalFailureBlockedWork).values({
      blockedAt: new Date(),
      causeId,
      workKind: "user_notifications",
      workId: n.id,
      unblockEpisode: 2,
      unblockPendingAt: new Date(),
    });
    const send = vi.fn<NotificationPushTransport>(() => Promise.resolve());
    await runNotificationPushSender(db, { getTransport: () => send });
    expect(send).not.toHaveBeenCalled();
    expect(await notificationRow(db, n.id)).toMatchObject({
      pushStatus: "queued",
      pushClaimToken: null,
    });
  });
  it("settles a forbidden push origin without contacting it for a new notification", async () => {
    const first = await raiseTestNotification(db, f);
    await addNotificationSubscription(db, f.userId);
    await makeNotificationDue(db, first.id);
    const send = vi.fn<NotificationPushTransport>(() =>
      Promise.reject(Object.assign(new Error("Push forbidden"), { statusCode: 403 })),
    );
    await runNotificationPushSender(db, { getTransport: () => send });
    expect((await notificationRow(db, first.id)).pushStatus).toBe("failed");
    await db
      .update(userNotifications)
      .set({ state: "acked" })
      .where(eq(userNotifications.id, first.id));
    const second = await raiseTestNotification(db, f);
    await makeNotificationDue(db, second.id);
    await runNotificationPushSender(db, { getTransport: () => send });
    expect(send).toHaveBeenCalledOnce();
    expect((await notificationRow(db, second.id)).pushStatus).toBe("failed");
  });
  it.each(["acked", "resolved"] as const)("never claims a due %s row", async (state) => {
    const n = await raiseTestNotification(db, f);
    await makeNotificationDue(db, n.id);
    await db.transaction((tx) =>
      state === "acked"
        ? ackTaskNotifications(tx, f.userId, f.taskId)
        : resolveNotificationSubjects(tx, [n.subjectRef]),
    );
    expect(await claimDueNotificationPushes(db)).toEqual([]);
    expect(await notificationRow(db, n.id)).toMatchObject({ state, pushAttempts: 0 });
  });

  it("resolves a missing subject with membership still valid", async () => {
    const n = await raiseTestNotification(db, f, {
      category: "question",
      subjectRef: "todo:missing",
    });
    await makeNotificationDue(db, n.id);
    await addNotificationSubscription(db, f.userId);
    const send = vi.fn<NotificationPushTransport>(() => Promise.resolve());
    await runNotificationPushSender(db, { getTransport: () => send });
    expect(send).not.toHaveBeenCalled();
    expect((await notificationRow(db, n.id)).state).toBe("resolved");
    expect(await db.select().from(members).where(eq(members.userId, f.userId))).not.toEqual([]);
  });

  it("resolves membership removed between raise and due time", async () => {
    const n = await raiseTestNotification(db, f);
    await addNotificationSubscription(db, f.userId);
    await db.delete(members).where(eq(members.userId, f.userId));
    await makeNotificationDue(db, n.id);
    const send = vi.fn<NotificationPushTransport>(() => Promise.resolve());
    await runNotificationPushSender(db, { getTransport: () => send });
    expect(send).not.toHaveBeenCalled();
    expect((await notificationRow(db, n.id)).state).toBe("resolved");
  });

  it("sends nothing when subscription loading resumes after a committed ack", async () => {
    const n = await raiseTestNotification(db, f);
    await makeNotificationDue(db, n.id);
    await addNotificationSubscription(db, f.userId);
    const claim = must((await claimDueNotificationPushes(db))[0], "claim");
    const loaded = barrier();
    const resume = barrier();
    const query = pglite.query.bind(pglite);
    vi.spyOn(pglite, "query").mockImplementation(async (...args) => {
      const result = await query(...args);
      if (args[0].startsWith("select") && args[0].includes('from "user_push_subscriptions"')) {
        loaded.release();
        await resume.wait;
      }
      return result;
    });
    const send = vi.fn<NotificationPushTransport>(() => Promise.resolve());
    const sending = sendClaimedNotificationPush(db, claim, { getTransport: () => send });
    try {
      await loaded.wait;
      await db.transaction((tx) => ackTaskNotifications(tx, f.userId, f.taskId));
    } finally {
      resume.release();
    }
    await sending;
    expect(send).not.toHaveBeenCalled();
    expect(await notificationRow(db, n.id)).toMatchObject({
      state: "acked",
      pushedAt: null,
      pushClaimToken: null,
    });
  });

  it("backs off a partial failure, retries both devices and clears its diagnostic on success", async () => {
    const n = await raiseTestNotification(db, f);
    await makeNotificationDue(db, n.id);
    await addNotificationSubscription(db, f.userId, "a-success");
    await addNotificationSubscription(db, f.userId, "b-transient");
    const send = vi.fn<NotificationPushTransport>((sub) =>
      sub.endpoint.endsWith("b-transient")
        ? Promise.reject(Object.assign(new Error(`private ${sub.endpoint}`), { statusCode: 503 }))
        : Promise.resolve(),
    );
    await runNotificationPushSender(db, { getTransport: () => send });
    const retry = await notificationRow(db, n.id);
    expect(retry).toMatchObject({
      pushStatus: "queued",
      pushLastError: "http:503",
      pushAttempts: 1,
      pushedAt: null,
      pushClaimToken: null,
    });
    expect(must(retry.pushDueAt, "push due").getTime() - retry.updatedAt.getTime()).toBe(1000);
    expect(await claimDueNotificationPushes(db)).toEqual([]);
    send.mockImplementation(() => Promise.resolve());
    await runNotificationPushSender(db, {
      now: must(retry.pushDueAt, "push due"),
      getTransport: () => send,
    });
    expect((await notificationRow(db, n.id)).pushedAt).toBeInstanceOf(Date);
    expect(send.mock.calls.map(([sub]) => sub.endpoint)).toEqual([
      "https://push.example.test/a-success",
      "https://push.example.test/b-transient",
      "https://push.example.test/a-success",
      "https://push.example.test/b-transient",
    ]);
    expect(await notificationRow(db, n.id)).toMatchObject({
      pushStatus: "sent",
      pushAttempts: 2,
      pushLastError: null,
      pushRetryAttempts: 0,
      pushRetryFirstFailedAt: null,
      pushRetryNotBefore: null,
      pushRetryGaveUpAt: null,
      pushRetryLastError: null,
    });
  });

  it("returns an expired unstarted push without charging an attempt or touching a new token", async () => {
    const n = await raiseTestNotification(db, f);
    await makeNotificationDue(db, n.id);
    await addNotificationSubscription(db, f.userId);
    const before = await notificationRow(db, n.id);
    const first = must((await claimDueNotificationPushes(db, { limit: 1 }))[0], "first claim");
    const register = vi.spyOn(dueWorkModule, "registerDueWorkJob");
    const stop = registerSchedulerDueWorkJobs(db);
    onTestFinished(stop);
    const capture = must(
      register.mock.calls.find(([job]) => job.name === "web-push"),
      "web push job",
    );
    register.mockRestore();
    const entry = must(capture[0].release?.(first)[0], "push release");
    const release = () => db.transaction(entry);
    await db
      .update(userNotifications)
      .set({ pushClaimedUntil: new Date(0) })
      .where(eq(userNotifications.id, n.id));
    await release();
    expect(await notificationRow(db, n.id)).toMatchObject({
      pushDueAt: before.pushDueAt,
      pushClaimToken: null,
      pushClaimedUntil: null,
      pushAttempts: before.pushAttempts,
      pushRetryAttempts: before.pushRetryAttempts,
      pushRetryNotBefore: before.pushRetryNotBefore,
    });
    const second = must((await claimDueNotificationPushes(db, { limit: 1 }))[0], "second claim");
    expect(second.token).not.toBe(first.token);
    const replaced = await notificationRow(db, n.id);
    await release();
    expect(await notificationRow(db, n.id)).toEqual(replaced);
  });

  it("a stale in-flight token cannot settle or replace the reclaimed lease", async () => {
    const n = await raiseTestNotification(db, f);
    await makeNotificationDue(db, n.id);
    await addNotificationSubscription(db, f.userId);
    const old = must((await claimDueNotificationPushes(db))[0], "first claim");
    const started = barrier();
    const finish = barrier();
    const send = vi.fn<NotificationPushTransport>(async () => {
      started.release();
      await finish.wait;
    });
    const sending = sendClaimedNotificationPush(db, old, { getTransport: () => send });
    await started.wait;
    await db
      .update(userNotifications)
      .set({ pushClaimedUntil: dbNowMinus(sql`interval '1 second'`) })
      .where(eq(userNotifications.id, n.id));
    expect(await claimDueNotificationPushes(db)).toEqual([]);
    const recovered = await notificationRow(db, n.id);
    const current = must(
      (
        await claimDueNotificationPushes(db, {
          now: must(recovered.pushRetryNotBefore, "retry deadline"),
        })
      )[0],
      "reclaimed lease",
    );
    finish.release();
    await sending;
    expect(current.token).not.toBe(old.token);
    expect(await notificationRow(db, n.id)).toMatchObject({
      pushStatus: "queued",
      pushAttempts: 2,
      pushedAt: null,
      pushClaimToken: current.token,
    });
  });
});

it("gates push retries and settles 24h exhaustion before another delivery", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const n = await raiseTestNotification(db, f);
  await makeNotificationDue(db, n.id);
  await addNotificationSubscription(db, f.userId);
  const start = new Date("2030-01-02T10:00:00Z");
  const send = vi.fn<NotificationPushTransport>(() => Promise.reject(new Error("network")));
  let now = start;
  for (const [index, delay] of [
    1000, 2000, 4000, 8000, 16000, 32000, 64000, 128000, 256000, 300000, 300000,
  ].entries()) {
    await runNotificationPushSender(db, { now, getTransport: () => send });
    const next = new Date(now.getTime() + delay);
    expect(await notificationRow(db, n.id)).toMatchObject({
      pushStatus: "queued",
      pushRetryAttempts: index + 1,
      pushRetryFirstFailedAt: start,
      pushRetryNotBefore: next,
      pushDueAt: next,
    });
    await makeNotificationDue(db, n.id);
    expect(await claimDueNotificationPushes(db, { now })).toEqual([]);
    now = next;
  }
  const deadline = new Date(start.getTime() + 24 * 60 * 60 * 1000);
  await runNotificationPushSender(db, { now: deadline, getTransport: () => send });
  expect(send).toHaveBeenCalledTimes(11);
  expect(await notificationRow(db, n.id)).toMatchObject({
    pushStatus: "failed",
    pushDueAt: null,
    pushRetryNotBefore: null,
    pushRetryGaveUpAt: deadline,
    pushClaimToken: null,
    pushClaimedUntil: null,
    pushLastError: "network",
    pushRetryLastError: "network",
  });
  await runNotificationPushSender(db, { now: deadline, getTransport: () => send });
  expect(
    warn.mock.calls.filter(([message]) => message === "[notification-push] retry_exhausted_24h"),
  ).toHaveLength(1);
  await db.update(userNotifications).set({ state: "acked" }).where(eq(userNotifications.id, n.id));
  const fresh = await raiseTestNotification(db, f);
  await makeNotificationDue(db, fresh.id);
  await runNotificationPushSender(db, { now: deadline, getTransport: () => send });
  expect(send).toHaveBeenCalledTimes(11);
  expect((await notificationRow(db, fresh.id)).pushStatus).toBe("failed");
});

it("gives up on a retryable push completion and on expired-lease recovery at 24h", async () => {
  const n = await raiseTestNotification(db, f);
  await makeNotificationDue(db, n.id);
  await addNotificationSubscription(db, f.userId);
  const now = new Date("2030-01-02T10:00:00Z");
  const first = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const claim = must((await claimDueNotificationPushes(db, { now }))[0], "claim");
  await db
    .update(userNotifications)
    .set({ pushRetryAttempts: 3, pushRetryFirstFailedAt: first })
    .where(eq(userNotifications.id, n.id));
  await sendClaimedNotificationPush(db, claim, {
    getTransport: () => () =>
      Promise.reject(Object.assign(new Error("provider unavailable"), { statusCode: 503 })),
  });
  expect(await notificationRow(db, n.id)).toMatchObject({
    pushStatus: "failed",
    pushDueAt: null,
    pushRetryGaveUpAt: now,
    pushRetryAttempts: 4,
  });
  await db
    .update(userNotifications)
    .set({
      pushStatus: "queued",
      pushDueAt: now,
      pushRetryGaveUpAt: null,
      pushClaimToken: "expired",
      pushClaimedUntil: first,
    })
    .where(eq(userNotifications.id, n.id));
  expect(await claimDueNotificationPushes(db, { now })).toEqual([]);
  expect(await notificationRow(db, n.id)).toMatchObject({
    pushStatus: "failed",
    pushDueAt: null,
    pushClaimToken: null,
    pushRetryGaveUpAt: now,
    pushRetryAttempts: 5,
  });
});

it("passes decrypted auth to the push transport and keeps only ciphertext in storage", async () => {
  const n = await raiseTestNotification(db, f);
  await addNotificationSubscription(db, f.userId);
  await makeNotificationDue(db, n.id);
  const send = vi.fn<NotificationPushTransport>(() => Promise.resolve());
  await runNotificationPushSender(db, { getTransport: () => send });
  expect(send).toHaveBeenCalledOnce();
  expect(send.mock.calls[0]?.[0]).toEqual({
    endpoint: "https://push.example.test/device-a",
    keys: { p256dh: "test-key", auth: "test-auth" },
  });
  expect((await db.select().from(userPushSubscriptions))[0]?.auth).toMatch(/^as1\.test\./);
  expect((await notificationRow(db, n.id)).pushStatus).toBe("sent");
});

it("refuses a transplanted push auth before transport I/O and records a safe retry", async () => {
  const n = await raiseTestNotification(db, f);
  await addNotificationSubscription(db, f.userId);
  await db
    .update(userPushSubscriptions)
    .set({ endpoint: "https://push.example.test/transplanted" });
  await makeNotificationDue(db, n.id);
  const send = vi.fn<NotificationPushTransport>(() => Promise.resolve());
  await runNotificationPushSender(db, { getTransport: () => send });
  expect(send).not.toHaveBeenCalled();
  const notification = await notificationRow(db, n.id);
  expect(notification.pushStatus).toBe("queued");
  expect(notification.pushRetryLastError).toBe("network");
});

describe("mention push lifetime", () => {
  it("delays push by 300 seconds and ack cancels before claiming", async () => {
    const n = await raiseTestNotification(db, f, {
      category: "mentioned",
      subjectRef: `mention:${f.taskId}`,
    });
    expect(must(n.pushDueAt, "mention push due").getTime() - n.createdAt.getTime()).toBe(300000);
    expect(await claimDueNotificationPushes(db)).toEqual([]);
    await db.transaction((tx) => ackTaskNotifications(tx, f.userId, f.taskId));
    await makeNotificationDue(db, n.id);
    expect(await claimDueNotificationPushes(db)).toEqual([]);
    expect((await notificationRow(db, n.id)).pushAttempts).toBe(0);
  });

  it("retains an archived task's mention and delivers it after the delay", async () => {
    const f = await scaffoldTask(db, { withWorker: false, taskStatus: "completed" });
    const n = await raiseTestNotification(db, f, {
      category: "mentioned",
      subjectRef: `mention:${f.taskId}`,
    });
    expect(await subjectHolds(db, n.subjectRef, f.userId)).toBe(true);
    await makeNotificationDue(db, n.id);
    await addNotificationSubscription(db, f.userId);
    const send = vi.fn<NotificationPushTransport>(() => Promise.resolve());
    await runNotificationPushSender(db, { getTransport: () => send });
    expect(send).toHaveBeenCalledTimes(1);
    expect(await notificationRow(db, n.id)).toMatchObject({ state: "pending", pushStatus: "sent" });
  });

  it.each(["membership", "project", "task"] as const)(
    "resolves mention subjects on %s access loss",
    async (loss) => {
      const n = await raiseTestNotification(db, f, {
        category: "mentioned",
        subjectRef: `mention:${f.taskId}`,
      });
      if (loss === "membership") await db.delete(members).where(eq(members.userId, f.userId));
      if (loss === "project")
        await db
          .update(projects)
          .set({ canvasDeletionStartedAt: new Date() })
          .where(eq(projects.id, f.projectId));
      // A missing subject is exercised directly; notification FK deletion removes its row too.
      if (loss === "task") {
        expect(await subjectHolds(db, "mention:missing", f.userId)).toBe(false);
        await db.delete(tasks).where(eq(tasks.id, f.taskId));
        expect(await subjectHolds(db, n.subjectRef, f.userId)).toBe(false);
        return;
      }
      expect(await subjectHolds(db, n.subjectRef, f.userId)).toBe(false);
      await makeNotificationDue(db, n.id);
      await addNotificationSubscription(db, f.userId);
      const send = vi.fn<NotificationPushTransport>(() => Promise.resolve());
      await runNotificationPushSender(db, { getTransport: () => send });
      expect(send).not.toHaveBeenCalled();
      expect((await notificationRow(db, n.id)).state).toBe("resolved");
    },
  );
});
